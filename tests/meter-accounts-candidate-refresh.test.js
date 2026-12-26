'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const accountsMod = require('../lib/meter-accounts');

function makeTempDir(prefix = 'acm-acct-cand-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockCredStore() {
  let activePayload = {
    email: 'a@example.com',
    accessToken: 'tok-init',
    refreshToken: 'ref-init',
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  };
  let failWrite = false;
  let snapshotRestoreCount = 0;
  return {
    getPaths: () => ({
      desktopDbPath: '',
      ideDbPath: '',
      googleAccountsPath: '',
      oauthCredsPath: ''
    }),
    readWindowsSystemCredential: () => null,
    readMacKeychainCredential: () => null,
    captureSnapshot: () => ({ ...activePayload }),
    applyCredential: (cred) => {
      if (failWrite) return { ok: false, stage: 'mock_write', error: 'mock write blocked' };
      activePayload = { ...cred };
      return { ok: true };
    },
    restoreSnapshot: (snap) => {
      snapshotRestoreCount++;
      activePayload = { ...snap };
      return { ok: true };
    },
    setFailWrite: (v) => {
      failWrite = Boolean(v);
    },
    getApplied: () => activePayload,
    getRestoreCount: () => snapshotRestoreCount
  };
}

function buildMockQuotaSnapshot(
  mainFrac,
  thirdPartyFrac = 0.9,
  argonFrac = 0.95,
  extraMainBuckets = null
) {
  return {
    pools: [
      {
        poolKey: 'shared_gemini_main',
        title: 'Gemini 4 Hydrogen / 3.8 Flash',
        remainingFraction: mainFrac,
        percentText: `${Number((mainFrac * 100).toFixed(1))}%`,
        primaryBucket: { windowKey: '5h', windowShort: '5h', remainingFraction: mainFrac },
        buckets: extraMainBuckets || [
          { bucketId: 'b5h', windowKey: '5h', windowShort: '5h', remainingFraction: mainFrac },
          { bucketId: 'b7d', windowKey: 'weekly', windowShort: '7d', remainingFraction: 0.92 }
        ]
      },
      {
        poolKey: 'shared_3p_pool',
        title: 'Claude / GPT-OSS',
        remainingFraction: thirdPartyFrac,
        percentText: `${Number((thirdPartyFrac * 100).toFixed(1))}%`,
        primaryBucket: { windowKey: '5h', windowShort: '5h', remainingFraction: thirdPartyFrac },
        buckets: [
          {
            bucketId: 'b3p',
            windowKey: '5h',
            windowShort: '5h',
            remainingFraction: thirdPartyFrac
          }
        ]
      },
      {
        poolKey: 'shared_gemini_argon',
        title: 'Gemini 4 Argon',
        remainingFraction: argonFrac,
        percentText: `${Number((argonFrac * 100).toFixed(1))}%`,
        primaryBucket: { windowKey: 'weekly', windowShort: '7d', remainingFraction: argonFrac },
        buckets: [
          { bucketId: 'barg', windowKey: 'weekly', windowShort: '7d', remainingFraction: argonFrac }
        ]
      }
    ]
  };
}

test('evaluateAutoSwitch forwards per-call directBackupAccountQuotaQueryEnabled to refresh stale backup candidates', async () => {
  const tmpDir = makeTempDir('acm-autoswitch-direct-flag-');
  try {
    const nowMs = Date.now();
    const credStore = makeMockCredStore();
    let currentHostEmail = 'active@example.com';
    const fetchedUrls = [];
    const mockCloudFetch = async (url) => {
      const u = String(url || '');
      fetchedUrls.push(u);
      const makeResp = (status, body) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body)
      });
      if (u.includes('loadCodeAssist')) {
        return makeResp(200, {
          cloudaicompanionProject: 'proj-backup',
          currentTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' }
        });
      }
      if (u.includes('fetchAvailableModels')) {
        return makeResp(200, {
          models: {
            'gemini-3-pro-high': {
              displayName: 'Gemini 3 Pro (High)',
              quotaInfo: {
                remainingFraction: 0.88,
                resetTime: new Date(nowMs + 4 * 3600 * 1000).toISOString()
              }
            }
          }
        });
      }
      if (u.includes('retrieveUserQuotaSummary')) {
        return makeResp(200, {
          groups: [
            {
              groupId: 'gemini-main',
              displayName: 'Gemini 4 Hydrogen / Neon',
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
        });
      }
      return makeResp(404, {});
    };

    const mgr = accountsMod.createAccountsManager({
      stateDir: path.join(tmpDir, 'state'),
      homeDir: tmpDir,
      ignoreEnvToolsDir: true,
      credentialStore: credStore,
      directBackupAccountQuotaQueryEnabled: false,
      fetch: mockCloudFetch,
      getHostUserStatus: async () => ({ email: currentHostEmail }),
      restartLanguageServers: async () => {
        currentHostEmail = 'backup@example.com';
        return { ok: true };
      }
    });

    const futureExp = new Date(nowMs + 3600000).toISOString();
    mgr.addAccountWithCredential({
      email: 'active@example.com',
      accessToken: 'tok-active',
      refreshToken: 'ref-active',
      expiresAt: futureExp
    });
    mgr.addAccountWithCredential({
      email: 'backup@example.com',
      accessToken: 'tok-backup',
      refreshToken: 'ref-backup',
      expiresAt: futureExp
    });
    const st = mgr.loadStore();
    st.activeAccountEmail = 'active@example.com';
    mgr.saveStore(st);

    mgr.updateAutoSwitchConfig({
      enabled: true,
      poolKey: 'shared_gemini_main',
      metricMode: 'remaining_pct',
      windowKey: '5h',
      thresholdPct: 10,
      debounceSec: 0,
      cooldownSec: 120,
      waitUntilIdle: false,
      candidates: ['backup@example.com']
    });

    const res = await mgr.evaluateAutoSwitch({
      activeEmail: 'active@example.com',
      activeSnapshot: buildMockQuotaSnapshot(0.05),
      syncState: 'fresh',
      nowMs,
      skipTokenRefresh: true,
      directBackupAccountQuotaQueryEnabled: true
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, 'switched');
    assert.equal(res.toEmail, 'backup@example.com');
    assert.ok(
      fetchedUrls.length >= 2,
      'stale backup candidate should be refreshed via direct CloudCode fetch'
    );
    assert.ok(
      fetchedUrls.some((u) => u.includes('fetchAvailableModels')),
      'candidate refresh should fetch available models'
    );
    const updatedBackup = mgr.loadStore().accounts['backup@example.com'];
    assert.ok(
      updatedBackup.quotaSnapshot,
      'backup candidate quota snapshot should be persisted after refresh'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('evaluateAutoSwitch and candidate refresh keep blocking with direct_query_disabled when direct queries stay disabled', async () => {
  const tmpDir = makeTempDir('acm-autoswitch-direct-disabled-');
  try {
    const credStore = makeMockCredStore();
    let fetchCount = 0;
    const mockCloudFetch = async () => {
      fetchCount++;
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '{}'
      };
    };

    const mgr = accountsMod.createAccountsManager({
      stateDir: path.join(tmpDir, 'state'),
      homeDir: tmpDir,
      ignoreEnvToolsDir: true,
      credentialStore: credStore,
      directBackupAccountQuotaQueryEnabled: false,
      fetch: mockCloudFetch,
      getHostUserStatus: async () => ({ email: 'active@example.com' }),
      restartLanguageServers: async () => ({ ok: true })
    });

    const futureExp = new Date(Date.now() + 3600000).toISOString();
    mgr.addAccountWithCredential({
      email: 'active@example.com',
      accessToken: 'tok-active',
      refreshToken: 'ref-active',
      expiresAt: futureExp
    });
    mgr.addAccountWithCredential({
      email: 'backup@example.com',
      accessToken: 'tok-backup',
      refreshToken: 'ref-backup',
      expiresAt: futureExp
    });
    const st = mgr.loadStore();
    st.activeAccountEmail = 'active@example.com';
    mgr.saveStore(st);

    mgr.updateAutoSwitchConfig({
      enabled: true,
      poolKey: 'shared_gemini_main',
      metricMode: 'remaining_pct',
      windowKey: '5h',
      thresholdPct: 10,
      debounceSec: 0,
      cooldownSec: 120,
      waitUntilIdle: false,
      candidates: ['backup@example.com']
    });

    const evalRes = await mgr.evaluateAutoSwitch({
      activeEmail: 'active@example.com',
      activeSnapshot: buildMockQuotaSnapshot(0.05),
      syncState: 'fresh',
      nowMs: 1700000000000,
      skipTokenRefresh: true
    });

    assert.equal(
      fetchCount,
      0,
      'no direct fetch should execute when direct queries remain disabled'
    );
    assert.equal(evalRes.action, 'all_candidates_exhausted');
    assert.equal(mgr.loadStore().accounts['backup@example.com'].quotaSnapshot, null);

    const directRefreshRes = await mgr.refreshAccountQuota('backup@example.com', {
      nowMs: 1700000001000,
      source: 'autoswitch_candidate_backfill',
      manual: false
    });
    assert.equal(directRefreshRes.ok, false);
    assert.equal(directRefreshRes.blockedByPolicy, true);
    assert.equal(directRefreshRes.reason, 'direct_query_disabled');
    assert.equal(fetchCount, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
