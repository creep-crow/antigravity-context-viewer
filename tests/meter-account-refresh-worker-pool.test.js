'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const accountsMod = require('../lib/meter-accounts');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(predicate, label = 'condition', maxTicks = 500) {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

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

function loadHostSettingsContext({ windowObj = {}, onSetTimeout = null } = {}) {
  const hostSettingsSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'host-settings.js'),
    'utf8'
  );
  const trackedSetTimeout = (fn, delay, ...args) => {
    if (typeof onSetTimeout === 'function') onSetTimeout(delay);
    return setTimeout(fn, delay, ...args);
  };
  const ctx = {
    console,
    setTimeout: trackedSetTimeout,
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
    window: windowObj,
    document: undefined
  };
  vm.createContext(ctx);
  vm.runInContext(hostSettingsSrc, ctx, { filename: 'host-settings.js' });
  return ctx;
}

test('runBoundedWorkerPool caps concurrency and preserves deterministic output order', async () => {
  assert.equal(accountsMod.DEFAULT_ACCOUNT_REFRESH_CONCURRENCY, 4);
  const items = Array.from({ length: 8 }, (_, i) => i);
  const gates = items.map(() => createDeferred());
  const started = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const poolPromise = accountsMod.runBoundedWorkerPool(items, async (_val, idx) => {
    started.push(idx);
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    await gates[idx].promise;
    inFlight -= 1;
    return `item-${idx}`;
  });

  await waitForCondition(() => started.length === 4, 'initial 4 workers started');
  assert.equal(inFlight, 4, 'default worker pool concurrency must cap at 4');
  assert.equal(maxInFlight, 4, 'default worker pool concurrency must be 4');

  gates[3].resolve();
  gates[1].resolve();
  await waitForCondition(() => started.length === 6, 'next 2 items dispatched after 2 complete');
  assert.equal(maxInFlight, 4, 'in-flight workers must never exceed 4');

  for (const idx of [5, 0, 4, 2, 7, 6]) {
    gates[idx].resolve();
  }
  const out = await poolPromise;

  assert.equal(inFlight, 0);
  assert.equal(maxInFlight, 4, 'default worker pool concurrency must be 4');
  assert.deepEqual(out, items.map((i) => `item-${i}`), 'results must preserve input order');

  const customGates = items.map(() => createDeferred());
  const customStarted = [];
  let customInFlight = 0;
  let customMaxInFlight = 0;
  const customPromise = accountsMod.runBoundedWorkerPool(items, async (_val, idx) => {
    customStarted.push(idx);
    customInFlight += 1;
    if (customInFlight > customMaxInFlight) customMaxInFlight = customInFlight;
    await customGates[idx].promise;
    customInFlight -= 1;
    return idx * 2;
  }, { concurrency: 2 });

  await waitForCondition(() => customStarted.length === 2, 'initial 2 custom workers started');
  assert.equal(customInFlight, 2);
  assert.equal(customMaxInFlight, 2, 'custom concurrency option must be respected');

  for (let i = 0; i < customGates.length; i++) {
    customGates[i].resolve();
  }
  const customOut = await customPromise;
  assert.equal(customMaxInFlight, 2, 'custom concurrency option must never exceed 2');
  assert.deepEqual(customOut, items.map((i) => i * 2));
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

  const gatesByEmail = new Map();
  for (const acc of accounts) {
    gatesByEmail.set(acc.email, createDeferred());
  }

  let inFlight = 0;
  let maxInFlight = 0;
  const startedEmails = [];
  const mockMgr = {
    getOverviewState: () => ({ accounts }),
    refreshAccountQuota: async (email) => {
      startedEmails.push(email);
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await gatesByEmail.get(email).promise;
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

  const actionPromise = accountsMod.dispatchAccountsAction(mockMgr, { action: 'refresh_quota', force: true });

  await waitForCondition(() => startedEmails.length === 4, 'first 4 eligible accounts started');
  assert.equal(inFlight, 4);
  assert.equal(maxInFlight, 4);

  gatesByEmail.get('acct3-fail-fast@example.com').resolve();
  gatesByEmail.get('acct2-ok@example.com').resolve();
  await waitForCondition(() => startedEmails.length === 6, 'remaining 2 eligible accounts dispatched');
  assert.equal(maxInFlight, 4, 'batch refresh_quota must never exceed 4 concurrent workers');

  gatesByEmail.get('acct4-ok@example.com').resolve();
  gatesByEmail.get('acct5-ok@example.com').resolve();
  gatesByEmail.get('acct0@example.com').resolve();
  gatesByEmail.get('acct1-fail-slow@example.com').resolve();

  const res = await actionPromise;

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

test('20-account batch refresh avoids head-of-line blocking under bounded concurrency and persists 20/20 accounts', async () => {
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

  fs.writeFileSync(path.join(stateDir, 'plugin_settings.json'), JSON.stringify({
    directBackupAccountQuotaQueryEnabled: true
  }, null, 2), 'utf8');

  const slowGate = createDeferred();
  const initialNormalGates = [];
  let activeLoadCalls = 0;
  let maxConcurrentLoadCalls = 0;
  let slowReleased = false;
  let completedNormalBeforeSlow = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
    const email = auth.replace(/^Bearer access-token-/, '');
    const isSlow = email === slowEmail;

    if (u.includes(':loadCodeAssist')) {
      activeLoadCalls += 1;
      if (activeLoadCalls > maxConcurrentLoadCalls) maxConcurrentLoadCalls = activeLoadCalls;
      if (isSlow) {
        await slowGate.promise;
      } else if (initialNormalGates.length < 3) {
        const g = createDeferred();
        initialNormalGates.push(g);
        await g.promise;
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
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
      if (!isSlow && !slowReleased) {
        completedNormalBeforeSlow += 1;
      }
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

    const actionPromise = accountsMod.dispatchAccountsAction(mgr, {
      action: 'refresh_quota',
      force: true,
      directBackupAccountQuotaQueryEnabled: true
    });

    await waitForCondition(() => activeLoadCalls === 4 && initialNormalGates.length === 3, '4 concurrent workers in flight');
    assert.equal(maxConcurrentLoadCalls, 4, 'must saturate default concurrency bound of 4');

    for (const g of initialNormalGates) g.resolve();
    await waitForCondition(() => completedNormalBeforeSlow === accountCount - 1, 'all 19 normal accounts complete while slow account is blocked');
    assert.equal(completedNormalBeforeSlow, accountCount - 1, 'all 19 normal accounts must complete without head-of-line blocking from slow account');
    assert.equal(maxConcurrentLoadCalls, 4, 'worker pool must never exceed 4 concurrent calls');

    slowReleased = true;
    slowGate.resolve();
    const res = await actionPromise;

    assert.equal(res.ok, true, `20-account batch refresh must succeed: ${res.error || ''}`);
    assert.equal(res.successCount, accountCount);
    assert.equal(res.failCount, 0);
    assert.equal(res.results.length, accountCount);
    assert.equal(maxConcurrentLoadCalls, 4, 'must run 4 concurrent workers');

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

  const pngBuf = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  );

  let activeReqs = 0;
  let maxActiveReqs = 0;
  let totalReqs = 0;
  const firstWaveResponses = [];

  const sendPng = (res) => {
    activeReqs -= 1;
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': pngBuf.length });
    res.end(pngBuf);
  };

  const imgServer = http.createServer((_req, res) => {
    activeReqs += 1;
    totalReqs += 1;
    if (activeReqs > maxActiveReqs) maxActiveReqs = activeReqs;
    if (totalReqs <= 4) {
      firstWaveResponses.push(res);
      if (firstWaveResponses.length === 4) {
        while (firstWaveResponses.length) sendPng(firstWaveResponses.shift());
      }
      return;
    }
    sendPng(res);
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

test('renderer refreshAllAccounts runs bounded concurrent workers without throttle timers, updates live progress, and cancels cleanly', async () => {
  const scheduledDelays = [];
  const ctx = loadHostSettingsContext({
    onSetTimeout: (delay) => scheduledDelays.push(delay)
  });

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

  const gatesByEmail = new Map(accountsFixture.map((a) => [a.email, createDeferred()]));
  let inFlight = 0;
  let maxInFlight = 0;
  const startedEmails = [];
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
      startedEmails.push(acc.email);
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      if (ctrl) {
        const st = ctrl.getRefreshAllStateForTest();
        if (st.running) observedDoneCounts.push(st.done);
      }
      await gatesByEmail.get(acc.email).promise;
      inFlight -= 1;
      if (acc.email === 'acct3@example.com') {
        return { ok: false, error: 'HTTP 429' };
      }
      return { ok: true };
    }
  });

  const refreshPromise = ctrl.refreshAllAccounts();
  await waitForCondition(() => startedEmails.length === 4, 'first 4 renderer workers started');
  assert.equal(inFlight, 4);
  assert.equal(maxInFlight, 4, 'refreshAllAccounts must run up to 4 concurrent workers (fails if reverted to sequential)');

  gatesByEmail.get('acct0@example.com').resolve();
  await waitForCondition(() => startedEmails.length === 5, '5th account dispatched immediately without throttle');
  assert.equal(scheduledDelays.filter((d) => Number(d) >= 100 && Number(d) <= 1000).length, 0, 'refreshAllAccounts must not schedule inter-account throttle timers');

  for (const email of ['acct3@example.com', 'acct2@example.com', 'acct4@example.com', 'acct5@example.com', 'acct6@example.com', 'acct1@example.com']) {
    gatesByEmail.get(email).resolve();
  }
  const res = await refreshPromise;

  assert.equal(inFlight, 0);
  assert.equal(maxInFlight, 4, 'refreshAllAccounts must cap concurrency at 4');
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

  const cancelAccounts = Array.from({ length: 10 }, (_, i) => ({
    email: `cancel${i}@example.com`,
    isActive: i === 0,
    hasRefreshToken: true,
    suspended: false
  }));
  const cancelGates = new Map(cancelAccounts.map((a) => [a.email, createDeferred()]));
  let startedCount = 0;
  let cancelMaxInFlight = 0;
  let cancelInFlight = 0;
  const ctrlCancel = ctx.createHostSettingsController({
    getAccountsPageSnapshot: () => ({
      lang: 'en',
      accounts: cancelAccounts
    }),
    refreshSingleAccountForAll: async (acc) => {
      startedCount += 1;
      cancelInFlight += 1;
      if (cancelInFlight > cancelMaxInFlight) cancelMaxInFlight = cancelInFlight;
      await cancelGates.get(acc.email).promise;
      cancelInFlight -= 1;
      return { ok: true };
    }
  });

  const cancelPromise = ctrlCancel.refreshAllAccounts();
  await waitForCondition(() => startedCount === 4, 'initial 4 cancel workers started');
  assert.equal(cancelMaxInFlight, 4, 'initial batch should start 4 concurrent workers');
  ctrlCancel.cancelRefreshAllAccounts();
  for (let i = 0; i < 4; i++) {
    cancelGates.get(`cancel${i}@example.com`).resolve();
  }
  const cancelRes = await cancelPromise;
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelMaxInFlight, 4, 'initial batch should start 4 concurrent workers');
  assert.equal(startedCount, 4, 'cancelling must stop dispatching queued accounts 4..9');
  assert.equal(cancelRes.done, 4, 'done count must reflect completed in-flight accounts');
});

test('renderer refreshAllAccounts serializes no-IPC onAccountsPageAction fallback without busyBlocked drops and keeps bounded parallelism over IPC', async () => {
  const sixAccounts = Array.from({ length: 6 }, (_, i) => ({
    email: `fallback${i}@example.com`,
    isActive: i === 2,
    hasRefreshToken: true,
    suspended: false,
    quotaSnapshot: makeMockQuotaSnapshot(60, 60, 60, 60)
  }));

  const noIpcCtx = loadHostSettingsContext({ windowObj: {} });
  let mainBusy = false;
  let fallbackInFlight = 0;
  let fallbackMaxInFlight = 0;
  let busyBlockedCount = 0;
  const refreshedOrder = [];

  const noIpcCtrl = noIpcCtx.createHostSettingsController({
    getAccountsPageSnapshot: () => ({
      lang: 'en',
      hideEmail: false,
      busy: mainBusy,
      accounts: sixAccounts
    }),
    onAccountsPageAction: async (actionName, payload) => {
      assert.equal(actionName, 'refreshAccount');
      if (mainBusy) {
        busyBlockedCount += 1;
        return { ok: false, busy: true, error: 'busyBlocked' };
      }
      mainBusy = true;
      fallbackInFlight += 1;
      if (fallbackInFlight > fallbackMaxInFlight) fallbackMaxInFlight = fallbackInFlight;
      try {
        await new Promise((resolve) => setImmediate(resolve));
        refreshedOrder.push(payload.email);
        return { ok: true };
      } finally {
        fallbackInFlight -= 1;
        mainBusy = false;
      }
    }
  });

  const fallbackRes = await noIpcCtrl.refreshAllAccounts();
  assert.equal(fallbackMaxInFlight, 1, 'no-IPC onAccountsPageAction fallback must serialize to 1 in-flight request');
  assert.equal(busyBlockedCount, 0, 'no-IPC fallback must not trigger busyBlocked rejections');
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.total, 6);
  assert.equal(fallbackRes.done, 6);
  assert.equal(fallbackRes.okCount, 6);
  assert.equal(fallbackRes.failCount, 0);
  assert.deepEqual(
    refreshedOrder,
    [
      'fallback2@example.com',
      'fallback0@example.com',
      'fallback1@example.com',
      'fallback3@example.com',
      'fallback4@example.com',
      'fallback5@example.com'
    ],
    'all 6 accounts must refresh in active-first order in the no-IPC fallback'
  );

  const ipcGates = new Map(sixAccounts.map((a) => [a.email, createDeferred()]));
  let ipcInFlight = 0;
  let ipcMaxInFlight = 0;
  const ipcStarted = [];
  const ipcCtx = loadHostSettingsContext({
    windowObj: {
      contextMeterAPI: {
        accountsAction: async (payload) => {
          assert.equal(payload.action, 'refresh_quota');
          ipcStarted.push(payload.email);
          ipcInFlight += 1;
          if (ipcInFlight > ipcMaxInFlight) ipcMaxInFlight = ipcInFlight;
          await ipcGates.get(payload.email).promise;
          ipcInFlight -= 1;
          return { ok: true };
        }
      }
    }
  });

  const ipcCtrl = ipcCtx.createHostSettingsController({
    getAccountsPageSnapshot: () => ({
      lang: 'en',
      hideEmail: false,
      busy: false,
      accounts: sixAccounts
    }),
    onAccountsPageAction: () => {
      throw new Error('onAccountsPageAction fallback must not be used when IPC accountsAction is available');
    }
  });

  const ipcPromise = ipcCtrl.refreshAllAccounts();
  await waitForCondition(() => ipcStarted.length === 4, 'IPC transport starts 4 concurrent workers');
  assert.equal(ipcMaxInFlight, 4, 'IPC transport must retain bounded parallelism of 4');
  for (const acc of sixAccounts) {
    ipcGates.get(acc.email).resolve();
  }
  const ipcRes = await ipcPromise;
  assert.equal(ipcMaxInFlight, 4, 'IPC transport must cap concurrency at 4');
  assert.equal(ipcRes.ok, true);
  assert.equal(ipcRes.okCount, 6);
  assert.equal(ipcRes.failCount, 0);
});

function createAutoSwitchPoolFixture({
  candidateCount = 8,
  freshCandidates = false,
  fetchImpl = null,
  nowMs = Date.now()
} = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-autoswitch-pool-'));
  const stateDir = path.join(tmpRoot, 'state');
  const agDir = path.join(tmpRoot, 'ag');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });

  const futureExpIso = new Date(nowMs + 3600 * 1000).toISOString();
  const activeEmail = 'active@example.com';
  const candidateEmails = [];
  const accountsObj = {
    [activeEmail]: {
      email: activeEmail,
      accountScopeKey: accountsMod.buildAccountScopeKey(activeEmail),
      name: 'Active User',
      projectId: 'proj-active',
      tierId: 'g1-pro-tier',
      tierName: 'Google AI Pro',
      credential: {
        accessToken: `access-token-${activeEmail}`,
        refreshToken: `refresh-token-${activeEmail}`,
        expiresAt: futureExpIso
      },
      quotaSnapshot: {
        fetchedAtMs: nowMs,
        pools: [
          {
            poolKey: 'shared_gemini_main',
            buckets: [
              {
                windowKey: '5h',
                remainingFraction: 0.02,
                resetTime: new Date(nowMs + 3600 * 1000).toISOString()
              }
            ]
          }
        ]
      },
      lastQuotaUpdatedAtMs: nowMs
    }
  };

  for (let i = 0; i < candidateCount; i++) {
    const email = `cand${String(i).padStart(2, '0')}@example.com`;
    candidateEmails.push(email);
    const snapTs = freshCandidates ? nowMs - 10 * 1000 : nowMs - 10 * 60 * 1000;
    const remFrac = Math.min(0.95, 0.5 + i * 0.05);
    accountsObj[email] = {
      email,
      accountScopeKey: accountsMod.buildAccountScopeKey(email),
      name: `Candidate ${i}`,
      projectId: `proj-${i}`,
      tierId: 'g1-pro-tier',
      tierName: 'Google AI Pro',
      credential: {
        accessToken: `access-token-${email}`,
        refreshToken: `refresh-token-${email}`,
        expiresAt: futureExpIso
      },
      quotaSnapshot: freshCandidates
        ? {
            fetchedAtMs: snapTs,
            pools: [
              {
                poolKey: 'shared_gemini_main',
                buckets: [
                  {
                    windowKey: '5h',
                    remainingFraction: remFrac,
                    resetTime: new Date(nowMs + 4 * 3600 * 1000).toISOString()
                  }
                ]
              }
            ]
          }
        : null,
      lastQuotaUpdatedAtMs: freshCandidates ? snapTs : null
    };
  }

  const storePath = path.join(stateDir, 'accounts_v1.json');
  fs.writeFileSync(
    storePath,
    JSON.stringify(
      {
        version: 1,
        activeAccountEmail: activeEmail,
        accounts: accountsObj,
        autoSwitch: {
          enabled: true,
          poolKey: 'shared_gemini_main',
          windowKey: '5h',
          targets: ['shared_gemini_main:5h'],
          metricMode: 'remaining_pct',
          thresholdPct: 10,
          debounceSec: 0,
          cooldownSec: 0,
          waitUntilIdle: false,
          candidates: candidateEmails
        },
        keepalive: {}
      },
      null,
      2
    ),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stateDir, 'plugin_settings.json'),
    JSON.stringify({ directBackupAccountQuotaQueryEnabled: true }, null, 2),
    'utf8'
  );

  let credState = {
    email: activeEmail,
    accessToken: `access-token-${activeEmail}`,
    refreshToken: `refresh-token-${activeEmail}`,
    expiresAt: futureExpIso
  };
  const credentialStore = {
    getPaths: () => ({}),
    captureSnapshot: () => ({ ...credState }),
    applyCredential: (next) => {
      credState = { ...next };
      return { ok: true, stage: 'done' };
    },
    restoreSnapshot: (snap) => {
      if (snap) credState = { ...snap };
      return { ok: true };
    },
    readActiveCredential: () => ({ ...credState })
  };

  const mgr = accountsMod.createAccountsManager({
    agDir,
    stateDir,
    credentialStore,
    directBackupAccountQuotaQueryEnabled: true,
    oauthClientId: 'test-client-id',
    oauthClientSecret: 'test-client-secret',
    getHostUserStatus: async () => ({ email: credState.email }),
    restartLanguageServers: async () => ({ ok: true }),
    fetch: fetchImpl
  });

  return {
    tmpRoot,
    storePath,
    activeEmail,
    candidateEmails,
    mgr,
    cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true })
  };
}

function makeQuotaSummaryResponse(nowMs, remainingFraction = 0.85) {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        groups: [
          {
            groupId: 'gemini-main',
            displayName: 'Gemini Models',
            buckets: [
              {
                bucketId: '5h',
                window: '5h',
                remainingFraction,
                resetTime: new Date(nowMs + 4 * 3600 * 1000).toISOString()
              }
            ]
          }
        ]
      })
  };
}

test('evaluateAutoSwitch dispatches stale candidate refreshes in parallel capped at 4 in-flight requests', async () => {
  const nowMs = Date.now();
  const gatesByEmail = new Map();
  const startedEmails = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
    const email = auth.replace(/^Bearer access-token-/, '');
    if (u.includes(':loadCodeAssist')) {
      startedEmails.push(email);
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      if (!gatesByEmail.has(email)) gatesByEmail.set(email, createDeferred());
      await gatesByEmail.get(email).promise;
      inFlight -= 1;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            cloudaicompanionProject: `proj-${email}`,
            paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' }
          })
      };
    }
    if (u.includes(':fetchAvailableModels')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ models: {} }) };
    }
    if (u.includes(':retrieveUserQuotaSummary')) {
      const rem = email === 'cand06@example.com' ? 0.96 : 0.7;
      return makeQuotaSummaryResponse(nowMs, rem);
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  const fixture = createAutoSwitchPoolFixture({
    candidateCount: 8,
    freshCandidates: false,
    fetchImpl: mockFetch,
    nowMs
  });

  try {
    const evalPromise = fixture.mgr.evaluateAutoSwitch({
      activeEmail: fixture.activeEmail,
      syncState: 'fresh',
      allowLiveCandidateRefresh: true,
      directBackupAccountQuotaQueryEnabled: true,
      autoQuotaGate: () => ({ allowed: true }),
      nowMs
    });

    await waitForCondition(
      () => startedEmails.length === 4,
      'first 4 stale candidates dispatched concurrently'
    );
    assert.equal(inFlight, 4, 'must dispatch 4 candidate refreshes concurrently');
    assert.equal(maxInFlight, 4, 'must cap concurrency at DEFAULT_ACCOUNT_REFRESH_CONCURRENCY (4)');

    gatesByEmail.get(startedEmails[0]).resolve();
    gatesByEmail.get(startedEmails[1]).resolve();
    await waitForCondition(
      () => startedEmails.length === 6,
      'next 2 stale candidates dispatched after 2 finish'
    );
    assert.equal(maxInFlight, 4, 'in-flight candidate refreshes must never exceed 4');

    for (const email of fixture.candidateEmails) {
      if (!gatesByEmail.has(email)) gatesByEmail.set(email, createDeferred());
      gatesByEmail.get(email).resolve();
    }

    const res = await evalPromise;
    assert.equal(res.ok, true);
    assert.equal(res.action, 'switched');
    assert.equal(res.toEmail, 'cand06@example.com');
    assert.equal(startedEmails.length, 8, 'all 8 stale candidates must be refreshed');
    assert.equal(maxInFlight, 4, 'candidate refresh concurrency must remain capped at 4');
  } finally {
    fixture.cleanup();
  }
});

test('evaluateAutoSwitch pre-filters fresh candidates with a single loadStore() read and zero quota RPCs', async () => {
  const nowMs = Date.now();
  const runFreshEval = async (candidateCount) => {
    let fetchCalls = 0;
    const fixture = createAutoSwitchPoolFixture({
      candidateCount,
      freshCandidates: true,
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: false, status: 500, text: async () => 'unexpected rpc' };
      },
      nowMs
    });

    let storeReadCount = 0;
    const origReadFileSync = fs.readFileSync;
    fs.readFileSync = function patchedReadFileSync(filePath, ...rest) {
      if (String(filePath) === fixture.storePath) {
        storeReadCount += 1;
      }
      return origReadFileSync.call(this, filePath, ...rest);
    };

    try {
      const res = await fixture.mgr.evaluateAutoSwitch({
        activeEmail: fixture.activeEmail,
        syncState: 'fresh',
        allowLiveCandidateRefresh: true,
        directBackupAccountQuotaQueryEnabled: true,
        autoQuotaGate: () => ({ allowed: true }),
        switchFn: async (target) => ({ ok: true, email: target }),
        nowMs
      });
      assert.equal(res.ok, true);
      assert.equal(res.action, 'switched');
      assert.equal(fetchCalls, 0, 'fresh candidates must trigger zero quota RPCs');
      return storeReadCount;
    } finally {
      fs.readFileSync = origReadFileSync;
      fixture.cleanup();
    }
  };

  const readsFor2 = await runFreshEval(2);
  const readsFor12 = await runFreshEval(12);
  assert.equal(
    readsFor12,
    readsFor2,
    `fresh candidate pre-filtering must perform O(1) hoisted loadStore() reads regardless of candidate count (2 candidates: ${readsFor2}, 12 candidates: ${readsFor12})`
  );
});

test('evaluateAutoSwitch cancels queued candidate refreshes immediately when switchCommitEpoch changes', async () => {
  const nowMs = Date.now();
  const gatesByEmail = new Map();
  const startedEmails = [];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
    const email = auth.replace(/^Bearer access-token-/, '');
    if (u.includes(':loadCodeAssist')) {
      startedEmails.push(email);
      if (!gatesByEmail.has(email)) gatesByEmail.set(email, createDeferred());
      await gatesByEmail.get(email).promise;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            cloudaicompanionProject: `proj-${email}`,
            paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' }
          })
      };
    }
    if (u.includes(':fetchAvailableModels')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ models: {} }) };
    }
    if (u.includes(':retrieveUserQuotaSummary')) {
      return makeQuotaSummaryResponse(nowMs, 0.85);
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  const fixture = createAutoSwitchPoolFixture({
    candidateCount: 8,
    freshCandidates: false,
    fetchImpl: mockFetch,
    nowMs
  });

  try {
    const evalPromise = fixture.mgr.evaluateAutoSwitch({
      activeEmail: fixture.activeEmail,
      syncState: 'fresh',
      allowLiveCandidateRefresh: true,
      directBackupAccountQuotaQueryEnabled: true,
      autoQuotaGate: () => ({ allowed: true }),
      nowMs
    });

    await waitForCondition(() => startedEmails.length === 4, 'initial 4 candidates in flight');
    const epochBefore = fixture.mgr.getSwitchCommitEpoch();

    const manualSwitchRes = await fixture.mgr.switchActiveAccount('cand07@example.com', {
      skipTokenRefresh: true,
      nowMs
    });
    assert.equal(manualSwitchRes.ok, true);
    assert.ok(
      fixture.mgr.getSwitchCommitEpoch() > epochBefore,
      'manual switch must advance switchCommitEpoch'
    );

    for (const email of [...startedEmails]) {
      gatesByEmail.get(email).resolve();
    }

    const evalRes = await evalPromise;
    assert.equal(evalRes.ok, true);
    assert.equal(evalRes.action, 'aborted_active_changed');
    assert.equal(
      startedEmails.length,
      4,
      'queued candidate refreshes must be cancelled immediately once switchCommitEpoch changes'
    );
  } finally {
    fixture.cleanup();
  }
});

test('evaluateAutoSwitch stops dispatching queued candidate refreshes when autoSwitch is disabled via loadStore/saveStore while first batch is pending', async () => {
  const nowMs = Date.now();
  const gatesByEmail = new Map();
  const startedEmails = [];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
    const email = auth.replace(/^Bearer access-token-/, '');
    if (u.includes(':loadCodeAssist')) {
      startedEmails.push(email);
      if (!gatesByEmail.has(email)) gatesByEmail.set(email, createDeferred());
      await gatesByEmail.get(email).promise;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            cloudaicompanionProject: `proj-${email}`,
            paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' }
          })
      };
    }
    if (u.includes(':fetchAvailableModels')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ models: {} }) };
    }
    if (u.includes(':retrieveUserQuotaSummary')) {
      return makeQuotaSummaryResponse(nowMs, 0.85);
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  const fixture = createAutoSwitchPoolFixture({
    candidateCount: 8,
    freshCandidates: false,
    fetchImpl: mockFetch,
    nowMs
  });

  try {
    const evalPromise = fixture.mgr.evaluateAutoSwitch({
      activeEmail: fixture.activeEmail,
      syncState: 'fresh',
      allowLiveCandidateRefresh: true,
      directBackupAccountQuotaQueryEnabled: true,
      autoQuotaGate: () => ({ allowed: true }),
      nowMs
    });

    await waitForCondition(() => startedEmails.length === 4, 'initial 4 candidates in flight');

    const persisted = fixture.mgr.loadStore();
    persisted.autoSwitch.enabled = false;
    fixture.mgr.saveStore(persisted);

    for (const email of [...startedEmails]) {
      gatesByEmail.get(email).resolve();
    }

    const evalRes = await evalPromise;
    assert.equal(evalRes.ok, true);
    assert.equal(evalRes.action, 'noop');
    assert.equal(evalRes.state, 'disabled');
    assert.equal(evalRes.reason, 'auto_switch_disabled');
    assert.equal(
      startedEmails.length,
      4,
      'remaining 4 queued candidate refreshes must not start after autoSwitch.enabled is disabled'
    );
  } finally {
    fixture.cleanup();
  }
});

test('evaluateAutoSwitch stops dispatching queued candidate refreshes on external persisted activeAccountEmail change while first batch is pending', async () => {
  const nowMs = Date.now();
  const gatesByEmail = new Map();
  const startedEmails = [];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
    const email = auth.replace(/^Bearer access-token-/, '');
    if (u.includes(':loadCodeAssist')) {
      startedEmails.push(email);
      if (!gatesByEmail.has(email)) gatesByEmail.set(email, createDeferred());
      await gatesByEmail.get(email).promise;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            cloudaicompanionProject: `proj-${email}`,
            paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' }
          })
      };
    }
    if (u.includes(':fetchAvailableModels')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ models: {} }) };
    }
    if (u.includes(':retrieveUserQuotaSummary')) {
      return makeQuotaSummaryResponse(nowMs, 0.85);
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  const fixture = createAutoSwitchPoolFixture({
    candidateCount: 8,
    freshCandidates: false,
    fetchImpl: mockFetch,
    nowMs
  });

  try {
    const evalPromise = fixture.mgr.evaluateAutoSwitch({
      activeEmail: fixture.activeEmail,
      syncState: 'fresh',
      allowLiveCandidateRefresh: true,
      directBackupAccountQuotaQueryEnabled: true,
      autoQuotaGate: () => ({ allowed: true }),
      nowMs
    });

    await waitForCondition(() => startedEmails.length === 4, 'initial 4 candidates in flight');
    const epochBefore = fixture.mgr.getSwitchCommitEpoch();

    const persisted = fixture.mgr.loadStore();
    persisted.activeAccountEmail = 'cand07@example.com';
    fixture.mgr.saveStore(persisted);
    assert.equal(
      fixture.mgr.getSwitchCommitEpoch(),
      epochBefore,
      'external persisted account change must not advance switchCommitEpoch'
    );

    for (const email of [...startedEmails]) {
      gatesByEmail.get(email).resolve();
    }

    const evalRes = await evalPromise;
    assert.equal(evalRes.ok, true);
    assert.equal(evalRes.action, 'aborted_active_changed');
    assert.equal(evalRes.reason, 'active_account_changed_during_eval');
    assert.equal(evalRes.activeAccountEmail, 'cand07@example.com');
    assert.equal(
      startedEmails.length,
      4,
      'remaining 4 queued candidate refreshes must not start after an external activeAccountEmail change'
    );
  } finally {
    fixture.cleanup();
  }
});

test('evaluateAutoSwitch isolates single-candidate refresh errors without aborting failover', async () => {
  const nowMs = Date.now();
  const attemptedEmails = new Set();

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
    const email = auth.replace(/^Bearer access-token-/, '');
    if (u.includes(':loadCodeAssist')) {
      attemptedEmails.add(email);
      if (email === 'cand00@example.com') {
        throw new Error('ECONNRESET simulated candidate failure');
      }
      if (email === 'cand02@example.com') {
        return { ok: false, status: 503, text: async () => 'service unavailable' };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            cloudaicompanionProject: `proj-${email}`,
            paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' }
          })
      };
    }
    if (u.includes(':fetchAvailableModels')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ models: {} }) };
    }
    if (u.includes(':retrieveUserQuotaSummary')) {
      const rem = email === 'cand04@example.com' ? 0.92 : 0.6;
      return makeQuotaSummaryResponse(nowMs, rem);
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  const fixture = createAutoSwitchPoolFixture({
    candidateCount: 6,
    freshCandidates: false,
    fetchImpl: mockFetch,
    nowMs
  });

  try {
    const res = await fixture.mgr.evaluateAutoSwitch({
      activeEmail: fixture.activeEmail,
      syncState: 'fresh',
      allowLiveCandidateRefresh: true,
      directBackupAccountQuotaQueryEnabled: true,
      autoQuotaGate: () => ({ allowed: true }),
      nowMs
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, 'switched');
    assert.equal(res.toEmail, 'cand04@example.com');
    assert.equal(
      attemptedEmails.size,
      6,
      'all 6 candidates must be attempted despite single-candidate errors'
    );
  } finally {
    fixture.cleanup();
  }
});

test('single-account refresh_quota catches fetchActiveHostSnapshot rejections, sets error status, and clears inFlightAccountRefresh for retry', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-host-reject-single-'));
  const stateDir = path.join(tmpRoot, 'state');
  const agDir = path.join(tmpRoot, 'ag');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });

  const nowMs = Date.now();
  const futureExpIso = new Date(nowMs + 3600 * 1000).toISOString();
  const activeEmail = 'alice@example.com';
  const activeScopeKey = accountsMod.buildAccountScopeKey(activeEmail);
  const storePath = path.join(stateDir, 'accounts_v1.json');

  fs.writeFileSync(
    storePath,
    JSON.stringify(
      {
        version: 1,
        activeAccountEmail: activeEmail,
        accounts: {
          [activeEmail]: {
            email: activeEmail,
            accountScopeKey: activeScopeKey,
            name: 'Alice',
            projectId: 'proj-alice',
            tierId: 'g1-pro-tier',
            tierName: 'Google AI Pro',
            lastQuotaUpdatedAtMs: nowMs - 60000,
            quotaSnapshot: makeMockQuotaSnapshot(60, 70, 80, 90),
            credential: {
              accessToken: 'access-token-alice',
              refreshToken: 'refresh-token-alice',
              expiresAt: futureExpIso
            }
          }
        },
        autoSwitch: {},
        keepalive: {}
      },
      null,
      2
    ),
    'utf8'
  );

  let hostCalls = 0;
  const fetchActiveHostSnapshot = async () => {
    hostCalls += 1;
    if (hostCalls === 1) {
      throw new Error('connect ECONNREFUSED 127.0.0.1:4242');
    }
    return {
      ok: true,
      email: activeEmail,
      accountScopeKey: activeScopeKey,
      fetchedAtMs: nowMs + 1000,
      snapshot: makeMockQuotaSnapshot(95, 95, 95, 95)
    };
  };

  try {
    const mgr = accountsMod.createAccountsManager({
      agDir,
      stateDir,
      credentialStore: makeMockCredStore(),
      oauthClientId: 'test-client-id',
      oauthClientSecret: 'test-client-secret'
    });

    const firstRes = await accountsMod.dispatchAccountsAction(
      mgr,
      {
        action: 'refresh_quota',
        email: activeEmail,
        force: true
      },
      { fetchActiveHostSnapshot }
    );

    assert.equal(hostCalls, 1);
    assert.equal(firstRes.ok, false);
    assert.equal(firstRes.status, 'error');
    assert.equal(firstRes.reason, 'host_snapshot_failed');
    assert.match(firstRes.error, /ECONNREFUSED/);
    assert.equal(firstRes.lastSuccessAtMs, nowMs - 60000);
    assert.ok(firstRes.account && firstRes.account.email === activeEmail);

    const statusAfterReject = mgr.getAccountRefreshStatus(activeEmail);
    assert.equal(
      statusAfterReject.state,
      'error',
      'active account must transition from refreshing to error on hostFetcher rejection'
    );
    assert.equal(statusAfterReject.reason, 'host_snapshot_failed');
    assert.match(statusAfterReject.error, /ECONNREFUSED/);

    const retryRes = await accountsMod.dispatchAccountsAction(
      mgr,
      {
        action: 'refresh_quota',
        email: activeEmail,
        force: true
      },
      { fetchActiveHostSnapshot }
    );

    assert.equal(
      hostCalls,
      2,
      'inFlightAccountRefresh must be cleared so subsequent retry invokes hostFetcher again'
    );
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.status, 'updated');
    assert.equal(mgr.getAccountRefreshStatus(activeEmail).state, 'updated');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('multi-account batch refresh_quota preserves backup results and returns partialOk when fetchActiveHostSnapshot rejects', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-host-reject-batch-'));
  const stateDir = path.join(tmpRoot, 'state');
  const agDir = path.join(tmpRoot, 'ag');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });

  const nowMs = Date.now();
  const futureExpIso = new Date(nowMs + 3600 * 1000).toISOString();
  const activeEmail = 'alice@example.com';
  const backupCount = 5;
  const accountsObj = {
    [activeEmail]: {
      email: activeEmail,
      accountScopeKey: accountsMod.buildAccountScopeKey(activeEmail),
      name: 'Alice Active',
      projectId: 'proj-alice',
      tierId: 'g1-pro-tier',
      tierName: 'Google AI Pro',
      credential: {
        accessToken: `access-token-${activeEmail}`,
        refreshToken: `refresh-token-${activeEmail}`,
        expiresAt: futureExpIso
      }
    }
  };
  for (let i = 0; i < backupCount; i++) {
    const email = `backup${i}@example.com`;
    accountsObj[email] = {
      email,
      accountScopeKey: accountsMod.buildAccountScopeKey(email),
      name: `Backup ${i}`,
      projectId: `proj-backup-${i}`,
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
  fs.writeFileSync(
    storePath,
    JSON.stringify(
      {
        version: 1,
        activeAccountEmail: activeEmail,
        accounts: accountsObj,
        autoSwitch: {},
        keepalive: {}
      },
      null,
      2
    ),
    'utf8'
  );
  fs.writeFileSync(
    path.join(stateDir, 'plugin_settings.json'),
    JSON.stringify({ directBackupAccountQuotaQueryEnabled: true }, null, 2),
    'utf8'
  );

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
    const email = auth.replace(/^Bearer access-token-/, '');
    if (u.includes(':loadCodeAssist')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            cloudaicompanionProject: `proj-${email}`,
            paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' }
          })
      };
    }
    if (u.includes(':fetchAvailableModels')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ models: {} })
      };
    }
    if (u.includes(':retrieveUserQuotaSummary')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            groups: [
              {
                groupId: 'gemini-main',
                displayName: 'Gemini',
                buckets: [
                  {
                    bucketId: '5h',
                    window: '5h',
                    remainingFraction: 0.88,
                    resetTime: new Date(nowMs + 4 * 3600 * 1000).toISOString()
                  }
                ]
              }
            ]
          })
      };
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  let hostCalls = 0;
  const fetchActiveHostSnapshot = async () => {
    hostCalls += 1;
    throw new Error('connect ECONNREFUSED 127.0.0.1:4242');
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

    const res = await accountsMod.dispatchAccountsAction(
      mgr,
      {
        action: 'refresh_quota',
        force: true,
        directBackupAccountQuotaQueryEnabled: true
      },
      { fetchActiveHostSnapshot }
    );

    assert.equal(hostCalls, 1);
    assert.equal(res.ok, false);
    assert.equal(res.partialOk, true, 'backup account successes must yield partialOk: true');
    assert.equal(res.successCount, backupCount);
    assert.equal(res.failCount, 1);
    assert.equal(res.results.length, backupCount + 1);

    const activeResult = res.results.find((r) => r.email === activeEmail);
    assert.ok(activeResult);
    assert.equal(activeResult.ok, false);
    assert.equal(activeResult.status, 'error');
    assert.equal(activeResult.reason, 'host_snapshot_failed');
    assert.match(activeResult.error, /ECONNREFUSED/);

    const activeStatus = mgr.getAccountRefreshStatus(activeEmail);
    assert.equal(activeStatus.state, 'error');
    assert.equal(activeStatus.reason, 'host_snapshot_failed');

    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    for (let i = 0; i < backupCount; i++) {
      const email = `backup${i}@example.com`;
      const backupRes = res.results.find((r) => r.email === email);
      assert.equal(backupRes?.ok, true, `backup ${email} result must be preserved`);
      const rec = persisted.accounts[email];
      assert.ok(
        rec && rec.quotaSnapshot && rec.lastQuotaUpdatedAtMs >= nowMs,
        `backup ${email} quota snapshot must be persisted`
      );
    }

    const retryRes = await mgr.refreshAccountQuota(activeEmail, {
      force: true,
      fetchActiveHostSnapshot: async () => ({
        ok: true,
        email: activeEmail,
        accountScopeKey: accountsMod.buildAccountScopeKey(activeEmail),
        fetchedAtMs: nowMs + 2000,
        snapshot: makeMockQuotaSnapshot(90, 90, 90, 90)
      })
    });
    assert.equal(retryRes.ok, true);
    assert.equal(mgr.getAccountRefreshStatus(activeEmail).state, 'updated');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('refreshAccountQuota handles active account switch or deletion before fetchActiveHostSnapshot rejects', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-host-reject-edge-'));
  const stateDir = path.join(tmpRoot, 'state');
  const agDir = path.join(tmpRoot, 'ag');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });

  const nowMs = Date.now();
  const futureExpIso = new Date(nowMs + 3600 * 1000).toISOString();
  const alice = 'alice@example.com';
  const bob = 'bob@example.com';
  const storePath = path.join(stateDir, 'accounts_v1.json');

  fs.writeFileSync(
    storePath,
    JSON.stringify(
      {
        version: 1,
        activeAccountEmail: alice,
        accounts: {
          [alice]: {
            email: alice,
            accountScopeKey: accountsMod.buildAccountScopeKey(alice),
            name: 'Alice',
            credential: {
              accessToken: 'at-alice',
              refreshToken: 'rt-alice',
              expiresAt: futureExpIso
            }
          },
          [bob]: {
            email: bob,
            accountScopeKey: accountsMod.buildAccountScopeKey(bob),
            name: 'Bob',
            credential: {
              accessToken: 'at-bob',
              refreshToken: 'rt-bob',
              expiresAt: futureExpIso
            }
          }
        },
        autoSwitch: {},
        keepalive: {}
      },
      null,
      2
    ),
    'utf8'
  );

  try {
    const mgr = accountsMod.createAccountsManager({
      agDir,
      stateDir,
      credentialStore: makeMockCredStore()
    });

    const switchGate = createDeferred();
    const switchPromise = mgr.refreshAccountQuota(alice, {
      force: true,
      fetchActiveHostSnapshot: () => switchGate.promise
    });

    const storeForSwitch = mgr.loadStore();
    storeForSwitch.activeAccountEmail = bob;
    mgr.saveStore(storeForSwitch);

    switchGate.reject(new Error('ECONNREFUSED after switch'));
    const switchRes = await switchPromise;
    assert.equal(switchRes.ok, false);
    assert.equal(switchRes.status, 'stale_discarded');
    assert.equal(switchRes.reason, 'active_account_switched_during_refresh');
    assert.equal(switchRes.currentActiveEmail, bob);

    const deleteGate = createDeferred();
    const deletePromise = mgr.refreshAccountQuota(bob, {
      force: true,
      fetchActiveHostSnapshot: () => deleteGate.promise
    });

    const storeForDelete = mgr.loadStore();
    delete storeForDelete.accounts[bob];
    mgr.saveStore(storeForDelete);

    deleteGate.reject(new Error('ECONNREFUSED after delete'));
    const deleteRes = await deletePromise;
    assert.equal(deleteRes.ok, false);
    assert.equal(deleteRes.status, 'error');
    assert.equal(deleteRes.error, '账号已被移除');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('dispatchAccountsAction batch refresh_quota isolates unexpected worker rejections without aborting sibling accounts', async () => {
  const accounts = [
    { email: 'active@example.com', isActive: true, hasRefreshToken: true, suspended: false },
    { email: 'backup1@example.com', isActive: false, hasRefreshToken: true, suspended: false },
    { email: 'backup2@example.com', isActive: false, hasRefreshToken: true, suspended: false }
  ];

  const mockMgr = {
    getOverviewState: () => ({ accounts }),
    refreshAccountQuota: async (email) => {
      if (email === 'active@example.com') {
        throw new Error('UNEXPECTED_WORKER_BOOM');
      }
      return { ok: true, status: 'updated' };
    }
  };

  const res = await accountsMod.dispatchAccountsAction(mockMgr, {
    action: 'refresh_quota',
    force: true
  });

  assert.equal(res.ok, false);
  assert.equal(res.partialOk, true);
  assert.equal(res.successCount, 2);
  assert.equal(res.failCount, 1);
  assert.equal(res.results.length, 3);
  assert.equal(res.results[0].email, 'active@example.com');
  assert.equal(res.results[0].ok, false);
  assert.equal(res.results[0].status, 'error');
  assert.equal(res.results[0].error, 'UNEXPECTED_WORKER_BOOM');
  assert.equal(res.results[1].ok, true);
  assert.equal(res.results[2].ok, true);
});

function makeLoadCodeAssistResponse(email) {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        cloudaicompanionProject: `proj-${email}`,
        paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' }
      })
  };
}

function makeFetchAvailableModelsResponse(nowMs, remainingFraction = 0.85) {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        models: {
          'gemini-3-pro-high': {
            displayName: 'Gemini 3 Pro (High)',
            quotaInfo: {
              remainingFraction,
              resetTime: new Date(nowMs + 4 * 3600 * 1000).toISOString()
            }
          }
        }
      })
  };
}

test('P1-1 candidate refresh revalidates authInvalid, candidate removal, and disabled flags after queueing and async gate', async () => {
  const scenarios = [
    {
      name: 'authInvalid toggled during first gate',
      mutate: (mgr, targetEmail) => {
        const st = mgr.loadStore();
        st.accounts[targetEmail].authInvalid = true;
        st.accounts[targetEmail].authError = 'revoked_while_queued';
        mgr.saveStore(st);
      },
      verifyAfter: (mgr, targetEmail) => {
        assert.equal(mgr.loadStore().accounts[targetEmail].authInvalid, true);
      }
    },
    {
      name: 'candidate removed from autoSwitch.candidates during first gate',
      mutate: (mgr, targetEmail) => {
        const st = mgr.loadStore();
        st.autoSwitch.candidates = st.autoSwitch.candidates.filter((e) => e !== targetEmail);
        mgr.saveStore(st);
      },
      verifyAfter: () => {}
    },
    {
      name: 'disabled flag persisted during first gate',
      mutate: (mgr, targetEmail) => {
        const st = mgr.loadStore();
        st.accounts[targetEmail].disabled = true;
        mgr.saveStore(st);
      },
      verifyAfter: () => {}
    },
    {
      name: 'proxy_disabled flag persisted during first gate',
      mutate: (mgr, targetEmail) => {
        const st = mgr.loadStore();
        st.accounts[targetEmail].proxy_disabled = true;
        mgr.saveStore(st);
      },
      verifyAfter: () => {}
    },
    {
      name: 'proxyDisabled flag persisted during first gate',
      mutate: (mgr, targetEmail) => {
        const st = mgr.loadStore();
        st.accounts[targetEmail].proxyDisabled = true;
        mgr.saveStore(st);
      },
      verifyAfter: () => {}
    }
  ];

  for (const sc of scenarios) {
    const nowMs = Date.now();
    const targetEmail = 'cand04@example.com';
    const queriedEmails = new Set();
    let mutated = false;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
      const email = auth.replace(/^Bearer access-token-/, '');
      queriedEmails.add(email);
      if (u.includes(':loadCodeAssist')) return makeLoadCodeAssistResponse(email);
      if (u.includes(':fetchAvailableModels')) return makeFetchAvailableModelsResponse(nowMs, 0.72);
      if (u.includes(':retrieveUserQuotaSummary')) return makeQuotaSummaryResponse(nowMs, 0.72);
      return { ok: false, status: 404, text: async () => 'not found' };
    };

    const fixture = createAutoSwitchPoolFixture({
      candidateCount: 8,
      freshCandidates: false,
      fetchImpl: mockFetch,
      nowMs
    });

    try {
      await fixture.mgr.evaluateAutoSwitch({
        activeEmail: fixture.activeEmail,
        syncState: 'fresh',
        allowLiveCandidateRefresh: true,
        directBackupAccountQuotaQueryEnabled: true,
        candidateRefreshConcurrency: 2,
        autoQuotaGate: async () => {
          if (!mutated) {
            mutated = true;
            sc.mutate(fixture.mgr, targetEmail);
          }
          await new Promise((r) => setTimeout(r, 8));
          return { allowed: true };
        },
        nowMs
      });

      assert.equal(
        queriedEmails.has(targetEmail),
        false,
        `${sc.name}: target candidate must receive 0 network requests`
      );
      assert.equal(queriedEmails.size, 7, `${sc.name}: remaining 7 candidates should still refresh`);
      sc.verifyAfter(fixture.mgr, targetEmail);
    } finally {
      fixture.cleanup();
    }
  }
});

test('P2-2 direct CloudCode quota refresh rejects out-of-order older timestamps without rolling back snapshot or comparison intervals', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-direct-monotonic-'));
  const stateDir = path.join(tmpRoot, 'state');
  const agDir = path.join(tmpRoot, 'ag');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agDir, { recursive: true });

  const tNew = 1798321718559;
  const tOld = 1798321658559;
  const targetEmail = 'direct-mono@example.com';
  const futureExpIso = new Date(Date.now() + 3600 * 1000).toISOString();

  let currentRem = 0.85;
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes(':loadCodeAssist')) return makeLoadCodeAssistResponse(targetEmail);
    if (u.includes(':fetchAvailableModels')) return makeFetchAvailableModelsResponse(tNew, currentRem);
    if (u.includes(':retrieveUserQuotaSummary')) return makeQuotaSummaryResponse(tNew, currentRem);
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  try {
    const mgr = accountsMod.createAccountsManager({
      agDir,
      stateDir,
      credentialStore: makeMockCredStore(),
      fetch: mockFetch,
      directBackupAccountQuotaQueryEnabled: true
    });
    mgr.addAccountWithCredential({
      email: targetEmail,
      accessToken: 'at-mono',
      refreshToken: 'rt-mono',
      expiresAt: futureExpIso
    });

    const firstRes = await mgr.refreshAccountQuota(targetEmail, {
      nowMs: tNew,
      directBackupAccountQuotaQueryEnabled: true
    });
    assert.equal(firstRes.ok, true);
    assert.equal(mgr.loadStore().accounts[targetEmail].lastQuotaUpdatedAtMs, tNew);
    const intervalsAfterFirst = (mgr.loadStore().quotaIntervals || []).length;

    currentRem = 0.25;
    const olderRes = await mgr.refreshAccountQuota(targetEmail, {
      nowMs: tOld,
      directBackupAccountQuotaQueryEnabled: true
    });
    assert.equal(olderRes.ok, false);
    assert.equal(olderRes.status, 'stale_discarded');
    assert.equal(olderRes.reason, 'older_quota_snapshot');
    assert.equal(olderRes.lastSuccessAtMs, tNew);

    const storeAfterOlder = mgr.loadStore();
    assert.equal(storeAfterOlder.accounts[targetEmail].lastQuotaUpdatedAtMs, tNew);
    const mainPool = storeAfterOlder.accounts[targetEmail].quotaSnapshot.pools.find(
      (p) => p.poolKey === 'shared_gemini_main'
    );
    assert.ok(mainPool && Math.abs(mainPool.remainingFraction - 0.85) < 1e-6);
    assert.equal((storeAfterOlder.quotaIntervals || []).length, intervalsAfterFirst);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P2-3 candidate refresh concurrency is hard-clamped to [1, 4] for 1, 4, 99, and NaN', async () => {
  const cases = [
    { input: 1, expectedMax: 1 },
    { input: 4, expectedMax: 4 },
    { input: 99, expectedMax: 4 },
    { input: Number.NaN, expectedMax: 4 }
  ];

  for (const tc of cases) {
    const nowMs = Date.now();
    let inFlight = 0;
    let peak = 0;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      const auth = String(init.headers?.Authorization || init.headers?.authorization || '');
      const email = auth.replace(/^Bearer access-token-/, '');
      if (u.includes(':loadCodeAssist')) {
        inFlight += 1;
        if (inFlight > peak) peak = inFlight;
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return makeLoadCodeAssistResponse(email);
      }
      if (u.includes(':fetchAvailableModels')) return makeFetchAvailableModelsResponse(nowMs, 0.7);
      if (u.includes(':retrieveUserQuotaSummary')) return makeQuotaSummaryResponse(nowMs, 0.7);
      return { ok: false, status: 404, text: async () => 'not found' };
    };

    const fixture = createAutoSwitchPoolFixture({
      candidateCount: 8,
      freshCandidates: false,
      fetchImpl: mockFetch,
      nowMs
    });

    try {
      await fixture.mgr.evaluateAutoSwitch({
        activeEmail: fixture.activeEmail,
        syncState: 'fresh',
        allowLiveCandidateRefresh: true,
        directBackupAccountQuotaQueryEnabled: true,
        candidateRefreshConcurrency: tc.input,
        autoQuotaGate: () => ({ allowed: true }),
        nowMs
      });

      assert.equal(
        peak,
        tc.expectedMax,
        `candidateRefreshConcurrency=${String(tc.input)} must produce peak=${tc.expectedMax}`
      );
    } finally {
      fixture.cleanup();
    }
  }
});
