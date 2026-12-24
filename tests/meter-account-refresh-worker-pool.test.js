'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const accountsMod = require('../lib/meter-accounts');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeMockCredStore() {
  const mem = new Map();
  return {
    get: (k) => mem.get(k) || null,
    set: (k, v) => { mem.set(k, v); return true; },
    delete: (k) => mem.delete(k)
  };
}

function makeMockQuotaSnapshot(g5h, gWk, p5h, pWk) {
  const now = Date.now();
  return {
    pools: [
      {
        poolKey: 'shared_gemini_main',
        buckets: [
          { windowKey: '5h', remainingFraction: g5h / 100, resetTime: new Date(now + 3600000).toISOString() },
          { windowKey: 'weekly', remainingFraction: gWk / 100, resetTime: new Date(now + 86400000).toISOString() }
        ]
      },
      {
        poolKey: 'shared_3p_pool',
        buckets: [
          { windowKey: '5h', remainingFraction: p5h / 100, resetTime: new Date(now + 3600000).toISOString() },
          { windowKey: 'weekly', remainingFraction: pWk / 100, resetTime: new Date(now + 86400000).toISOString() }
        ]
      }
    ]
  };
}

test('runBoundedWorkerPool caps concurrency and preserves deterministic output order', async () => {
  assert.equal(accountsMod.DEFAULT_ACCOUNT_REFRESH_CONCURRENCY, 4);
  const delays = [60, 10, 45, 5, 35, 15, 25, 20];
  let inFlight = 0;
  let maxInFlight = 0;

  const out = await accountsMod.runBoundedWorkerPool(delays, async (ms, idx) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    await sleep(ms);
    inFlight -= 1;
    return `item-${idx}`;
  });

  assert.equal(maxInFlight, 4, 'default worker pool concurrency must be 4');
  assert.deepEqual(out, delays.map((_, i) => `item-${i}`), 'results must preserve input order');

  let customInFlight = 0;
  let customMaxInFlight = 0;
  const customOut = await accountsMod.runBoundedWorkerPool(delays, async (ms, idx) => {
    customInFlight += 1;
    if (customInFlight > customMaxInFlight) customMaxInFlight = customInFlight;
    await sleep(Math.min(ms, 15));
    customInFlight -= 1;
    return idx * 2;
  }, { concurrency: 2 });

  assert.equal(customMaxInFlight, 2, 'custom concurrency option must be respected');
  assert.deepEqual(customOut, delays.map((_, i) => i * 2));
});

test('dispatchAccountsAction batch refresh_quota uses bounded worker pool and preserves st.accounts order and firstError', async () => {
  const accounts = [
    { email: 'acct0@example.com', isActive: true, hasRefreshToken: true, suspended: false },
    { email: 'suspended@example.com', isActive: false, hasRefreshToken: true, suspended: true },
    { email: 'missing@example.com', isActive: false, hasRefreshToken: false, hasAccessToken: false, suspended: false },
    { email: 'acct1-fail-slow@example.com', isActive: false, hasRefreshToken: true, suspended: false },
    { email: 'acct2-ok@example.com', isActive: false, hasRefreshToken: true, suspended: false },
    { email: 'acct3-fail-fast@example.com', isActive: false, hasRefreshToken: true, suspended: false },
    { email: 'acct4-ok@example.com', isActive: false, hasRefreshToken: true, suspended: false },
    { email: 'acct5-ok@example.com', isActive: false, hasRefreshToken: true, suspended: false }
  ];

  const delayByEmail = {
    'acct0@example.com': 55,
    'acct1-fail-slow@example.com': 70,
    'acct2-ok@example.com': 20,
    'acct3-fail-fast@example.com': 10,
    'acct4-ok@example.com': 30,
    'acct5-ok@example.com': 15
  };

  let inFlight = 0;
  let maxInFlight = 0;
  const mockMgr = {
    getOverviewState: () => ({ accounts }),
    refreshAccountQuota: async (email) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await sleep(delayByEmail[email] || 15);
      inFlight -= 1;
      if (email === 'acct1-fail-slow@example.com') {
        return { ok: false, error: 'FIRST_ORDER_ERROR' };
      }
      if (email === 'acct3-fail-fast@example.com') {
        return { ok: false, error: 'LATER_FAST_ERROR' };
      }
      return { ok: true, status: 'updated' };
    }
  };

  const res = await accountsMod.dispatchAccountsAction(mockMgr, { action: 'refresh_quota', force: true });

  assert.equal(maxInFlight, 4, 'batch refresh_quota must execute up to 4 concurrent workers (fails if sequential)');
  assert.equal(res.ok, false);
  assert.equal(res.partialOk, true);
  assert.equal(res.successCount, 4);
  assert.equal(res.failCount, 2);
  assert.equal(res.skippedSuspended, 1);
  assert.equal(res.skippedMissingCred, 1);
  assert.match(res.error, /FIRST_ORDER_ERROR/, 'firstError must match the first failing account in st.accounts order');
  assert.deepEqual(
    res.results.map((r) => r.email),
    [
      'acct0@example.com',
      'missing@example.com',
      'acct1-fail-slow@example.com',
      'acct2-ok@example.com',
      'acct3-fail-fast@example.com',
      'acct4-ok@example.com',
      'acct5-ok@example.com'
    ],
    'results must match exact st.accounts order excluding suspended accounts'
  );
  assert.equal(res.results[1].skipped, true);
  assert.equal(res.results[1].reason, 'missing_refresh_token');
});

test('20-account benchmark with 300ms RTT and one 2000ms slow account cuts latency by >65% with 20/20 persisted', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-pool-bench-'));
  const stateDir = path.join(tmpRoot, 'state');
  const agDir = path.join(tmpRoot, 'ag');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });

  const nowMs = Date.now();
  const futureExpIso = new Date(nowMs + 3600 * 1000).toISOString();
  const accountCount = 20;
  const slowEmail = 'user00@example.com';
  const accountsObj = {};
  for (let i = 0; i < accountCount; i++) {
    const email = `user${String(i).padStart(2, '0')}@example.com`;
    accountsObj[email] = {
      email,
      accountScopeKey: accountsMod.buildAccountScopeKey(email),
      name: `User ${i}`,
      projectId: `proj-${i}`,
      tierId: 'g1-pro-tier',
      tierName: 'Google AI Pro',
      credential: {
        accessToken: `access-token-${email}`,
        refreshToken: `refresh-token-${email}`,
        expiresAt: futureExpIso
      }
    };
  }

  const storePath = path.join(stateDir, 'accounts_v1.json');
  fs.writeFileSync(storePath, JSON.stringify({
    version: 1,
    activeAccountEmail: null,
    accounts: accountsObj,
    autoSwitch: {},
    keepalive: {}
  }, null, 2), 'utf8');

  // Direct Cloud Code query enabled so standby accounts hit mocked fetch directly.
  fs.writeFileSync(path.join(stateDir, 'plugin_settings.json'), JSON.stringify({
    directBackupAccountQuotaQueryEnabled: true
  }, null, 2), 'utf8');

  let activeLoadCalls = 0;
  let maxConcurrentLoadCalls = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
    const email = auth.replace(/^Bearer access-token-/, '');
    const isSlow = email === slowEmail;

    if (u.includes(':loadCodeAssist')) {
      activeLoadCalls += 1;
      if (activeLoadCalls > maxConcurrentLoadCalls) maxConcurrentLoadCalls = activeLoadCalls;
      // 19 normal accounts: 300ms RTT; 1 slow account: 2000ms RTT.
      await sleep(isSlow ? 2000 : 300);
      activeLoadCalls -= 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          cloudaicompanionProject: `proj-${email}`,
          paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' }
        })
      };
    }
    if (u.includes(':fetchAvailableModels')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          models: {
            'gemini-4-neon-high': { displayName: 'Gemini Neon', model: 'gemini-4-neon-high', quotaInfo: { remainingFraction: 0.85 } }
          }
        })
      };
    }
    if (u.includes(':retrieveUserQuotaSummary')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          groups: [
            {
              groupId: 'gemini-main',
              displayName: 'Gemini',
              buckets: [
                { bucketId: '5h', window: '5h', remainingFraction: 0.85, resetTime: new Date(nowMs + 4 * 3600 * 1000).toISOString() }
              ]
            }
          ]
        })
      };
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  try {
    const mgr = accountsMod.createAccountsManager({
      agDir,
      stateDir,
      credentialStore: makeMockCredStore(),
      oauthClientId: 'test-client-id',
      oauthClientSecret: 'test-client-secret',
      fetch: mockFetch
    });

    const t0 = Date.now();
    const res = await accountsMod.dispatchAccountsAction(mgr, {
      action: 'refresh_quota',
      force: true,
      directBackupAccountQuotaQueryEnabled: true
    });
    const elapsedMs = Date.now() - t0;

    // Sequential theoretical baseline: 19 * 300ms + 2000ms = 7700ms.
    // >65% reduction => < 2695ms (target < 2500ms).
    const sequentialBaselineMs = 19 * 300 + 2000;
    const reductionPct = ((sequentialBaselineMs - elapsedMs) / sequentialBaselineMs) * 100;

    assert.equal(res.ok, true, `20-account batch refresh must succeed: ${res.error || ''}`);
    assert.equal(res.successCount, accountCount);
    assert.equal(res.failCount, 0);
    assert.equal(res.results.length, accountCount);
    assert.equal(maxConcurrentLoadCalls, 4, 'must run 4 concurrent workers');
    assert.ok(
      reductionPct >= 65,
      `expected >=65% latency reduction vs ${sequentialBaselineMs}ms sequential baseline, got ${elapsedMs}ms (${reductionPct.toFixed(1)}%)`
    );

    // Verify 20/20 accounts persisted cleanly to accounts_v1.json with zero lost updates.
    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    let persistedCount = 0;
    for (let i = 0; i < accountCount; i++) {
      const email = `user${String(i).padStart(2, '0')}@example.com`;
      const rec = persisted.accounts[email];
      assert.ok(rec && rec.quotaSnapshot && rec.lastQuotaUpdatedAtMs >= nowMs, `account ${email} must be persisted`);
      persistedCount += 1;
    }
    assert.equal(persistedCount, accountCount);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('hydrateMissingAvatars fetches remote avatars concurrently up to worker limit and respects maxCount', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-avatar-pool-'));
  const stateDir = path.join(tmpRoot, 'state');
  const agDir = path.join(tmpRoot, 'ag');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });

  // 1x1 transparent PNG
  const pngBuf = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  );

  let activeReqs = 0;
  let maxActiveReqs = 0;
  let totalReqs = 0;

  const imgServer = http.createServer((_req, res) => {
    activeReqs += 1;
    totalReqs += 1;
    if (activeReqs > maxActiveReqs) maxActiveReqs = activeReqs;
    setTimeout(() => {
      activeReqs -= 1;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': pngBuf.length });
      res.end(pngBuf);
    }, 60);
  });
  await new Promise((resolve) => imgServer.listen(0, '127.0.0.1', resolve));
  const imgPort = imgServer.address().port;

  try {
    const mgr = accountsMod.createAccountsManager({
      stateDir,
      appDataDir: agDir,
      hostEnv: 'prod'
    });
    const storePath = mgr.getPaths().storePath;
    const accountsObj = {};
    for (let i = 0; i < 8; i++) {
      const email = `avatar${i}@example.com`;
      accountsObj[email] = {
        email,
        name: `Avatar ${i}`,
        profilePictureUrl: `http://127.0.0.1:${imgPort}/photo-${i}.png`
      };
    }
    fs.writeFileSync(storePath, JSON.stringify({
      version: 2,
      accounts: accountsObj,
      autoSwitch: {},
      keepalive: {}
    }, null, 2), 'utf8');

    const hydrated = await mgr.hydrateMissingAvatars({ force: true, limit: 6, allowRemoteFetch: true });
    assert.equal(hydrated.ok, true);
    assert.equal(hydrated.tried, 6, 'must respect maxCount limit=6');
    assert.equal(hydrated.updated, 6, 'all 6 remote avatars must persist without lost store writes');
    assert.equal(totalReqs, 6);
    assert.equal(maxActiveReqs, 4, 'must fetch remote avatars concurrently up to default worker limit 4');

    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    const dataUriCount = Object.values(persisted.accounts)
      .filter((a) => typeof a.profilePictureUrl === 'string' && a.profilePictureUrl.startsWith('data:image/png;base64,'))
      .length;
    assert.equal(dataUriCount, 6);
  } finally {
    imgServer.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('renderer refreshAllAccounts runs bounded concurrent workers without 260ms throttle, updates live progress, and cancels cleanly', async () => {
  const hostSettingsSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'host-settings.js'),
    'utf8'
  );

  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    RegExp,
    Object,
    Array,
    Map,
    Set,
    WeakSet,
    Symbol,
    Promise,
    Number,
    String,
    Boolean,
    window: {},
    document: undefined
  };
  vm.createContext(ctx);
  vm.runInContext(hostSettingsSrc, ctx, { filename: 'host-settings.js' });

  const accountsFixture = [];
  for (let i = 0; i < 8; i++) {
    accountsFixture.push({
      email: `acct${i}@example.com`,
      isActive: i === 0,
      hasRefreshToken: i !== 7,
      suspended: false,
      quotaSnapshot: makeMockQuotaSnapshot(50, 50, 50, 50)
    });
  }

  let inFlight = 0;
  let maxInFlight = 0;
  const observedDoneCounts = [];
  let ctrl = null;
  ctrl = ctx.createHostSettingsController({
    getAccountsPageSnapshot: () => ({
      lang: 'en',
      hideEmail: false,
      busy: false,
      accounts: accountsFixture
    }),
    refreshSingleAccountForAll: async (acc) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      if (ctrl) {
        const st = ctrl.getRefreshAllStateForTest();
        if (st.running) observedDoneCounts.push(st.done);
      }
      await sleep(acc.email === 'acct1@example.com' ? 80 : 40);
      inFlight -= 1;
      if (acc.email === 'acct3@example.com') {
        return { ok: false, error: 'HTTP 429' };
      }
      return { ok: true };
    }
  });

  const t0 = Date.now();
  const res = await ctrl.refreshAllAccounts();
  const elapsedMs = Date.now() - t0;

  assert.equal(maxInFlight, 4, 'refreshAllAccounts must run up to 4 concurrent workers (fails if reverted to sequential)');
  // With 7 eligible accounts (40-80ms each) and 4 workers, no 260ms throttle => completes well under 300ms.
  // If the old 260ms inter-account sleep existed, 7 accounts would take > 1800ms.
  assert.ok(elapsedMs < 500, `refreshAllAccounts must not sleep 260ms between accounts, elapsed=${elapsedMs}ms`);
  assert.ok(observedDoneCounts.some((d) => d > 0 && d < 8), 'live done/total progress must advance while workers are running');
  assert.equal(res.total, 8);
  assert.equal(res.done, 8);
  assert.equal(res.okCount, 6);
  assert.equal(res.failCount, 2);
  assert.equal(res.partialOk, true);
  assert.deepEqual(
    res.errors.map((e) => e.email),
    ['acct3@example.com', 'acct7@example.com'],
    'errors must preserve deterministic account order'
  );

  // Cancellation test: 10 accounts, 4 workers; cancel as soon as 4 have started and first finishes.
  const cancelAccounts = Array.from({ length: 10 }, (_, i) => ({
    email: `cancel${i}@example.com`,
    isActive: i === 0,
    hasRefreshToken: true,
    suspended: false
  }));
  let startedCount = 0;
  let cancelMaxInFlight = 0;
  let cancelInFlight = 0;
  const ctrlCancel = ctx.createHostSettingsController({
    getAccountsPageSnapshot: () => ({
      lang: 'en',
      accounts: cancelAccounts
    }),
    refreshSingleAccountForAll: async () => {
      startedCount += 1;
      cancelInFlight += 1;
      if (cancelInFlight > cancelMaxInFlight) cancelMaxInFlight = cancelInFlight;
      await sleep(35);
      cancelInFlight -= 1;
      if (startedCount >= 4) {
        ctrlCancel.cancelRefreshAllAccounts();
      }
      return { ok: true };
    }
  });

  const cancelRes = await ctrlCancel.refreshAllAccounts();
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelMaxInFlight, 4, 'initial batch should start 4 concurrent workers');
  assert.equal(startedCount, 4, 'cancelling must stop dispatching queued accounts 4..9');
  assert.equal(cancelRes.done, 4, 'done count must reflect completed in-flight accounts');
});
