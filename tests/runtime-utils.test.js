'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const {
  sha256Buffer,
  yieldEventLoop,
  loadMeterProxySafe,
  isTestRuntimeEnv,
  sleepSyncMs,
  sleepSyncBrief,
  isLoopbackHost,
  previewConfigBundleNonBlocking,
  resolveRecordCallsAttributionOptions
} = require('../lib/runtime-utils');
const customModels = require('../lib/custom-models');
const meterProxy = require('../lib/meter-proxy');
const liveHost = require('../lib/live-host');
const meterMain = require('../lib/meter-main');

test('sha256Buffer computes lowercase hex SHA-256 for Buffers and strings', () => {
  const input = Buffer.from('antigravity-runtime-utils', 'utf8');
  const expected = crypto.createHash('sha256').update(input).digest('hex');
  assert.equal(sha256Buffer(input), expected);
  assert.equal(sha256Buffer('antigravity-runtime-utils'), expected);
  assert.equal(
    sha256Buffer(Buffer.alloc(0)),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  );
});

test('yieldEventLoop yields asynchronously to the next check phase', async () => {
  const order = [];
  const p = yieldEventLoop().then(() => {
    order.push('after-yield');
  });
  order.push('sync');
  await p;
  assert.deepEqual(order, ['sync', 'after-yield']);
});

test('loadMeterProxySafe lazily loads lib/meter-proxy without circular init breakage', () => {
  const loaded = loadMeterProxySafe();
  assert.ok(loaded && typeof loaded === 'object');
  assert.equal(typeof loaded.isLoopbackHost, 'function');
  assert.equal(loaded, meterProxy);
});

test('isTestRuntimeEnv detects AG_METER_TEST_MODE, NODE_ENV, NODE_TEST_CONTEXT, and --test execArgv', () => {
  // Spawn a clean node process without --test so we can test false and each env trigger in isolation.
  const probeScript = `
    const { isTestRuntimeEnv } = require('./lib/runtime-utils');
    const out = {
      clean: isTestRuntimeEnv({}),
      meterMode: isTestRuntimeEnv({ AG_METER_TEST_MODE: '1' }),
      meterModeZero: isTestRuntimeEnv({ AG_METER_TEST_MODE: '0' }),
      nodeEnvTest: isTestRuntimeEnv({ NODE_ENV: 'test' }),
      nodeEnvProd: isTestRuntimeEnv({ NODE_ENV: 'production' }),
      nodeTestContext: isTestRuntimeEnv({ NODE_TEST_CONTEXT: 'child-v8' })
    };
    process.stdout.write(JSON.stringify(out));
  `;
  const cleanRes = spawnSync(process.execPath, ['-e', probeScript], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH || '' },
    encoding: 'utf8'
  });
  assert.equal(cleanRes.status, 0, cleanRes.stderr);
  const parsed = JSON.parse(cleanRes.stdout);
  assert.deepEqual(parsed, {
    clean: false,
    meterMode: true,
    meterModeZero: false,
    nodeEnvTest: true,
    nodeEnvProd: false,
    nodeTestContext: true
  });

  // Verify --test in process.execArgv triggers true even when env is empty.
  const origExecArgv = process.execArgv;
  try {
    process.execArgv = ['--test'];
    assert.equal(isTestRuntimeEnv({}), true);
  } finally {
    process.execArgv = origExecArgv;
  }
});

test('sleepSyncMs validates positive finite ms and supports optional busyWaitFallback', () => {
  const startNoop = Date.now();
  sleepSyncMs(0);
  sleepSyncMs(-10);
  sleepSyncMs(NaN);
  sleepSyncMs(Infinity);
  sleepSyncMs(undefined);
  assert.ok(
    Date.now() - startNoop < 100,
    'non-positive/non-finite delays should return immediately'
  );

  const startSleep = Date.now();
  sleepSyncMs(12);
  assert.ok(Date.now() - startSleep >= 5, 'positive delay should block via Atomics.wait');

  // Verify busyWaitFallback executes when Atomics.wait throws
  const origWait = Atomics.wait;
  let waitCalls = 0;
  Atomics.wait = () => {
    waitCalls += 1;
    throw new Error('simulated Atomics.wait failure');
  };
  try {
    sleepSyncMs(10); // default: no busy-wait fallback, should not throw
    assert.equal(waitCalls, 1);

    const t0 = Date.now();
    sleepSyncMs(12, { busyWaitFallback: true });
    assert.equal(waitCalls, 2);
    assert.ok(Date.now() - t0 >= 8, 'busyWaitFallback should block when Atomics.wait throws');
  } finally {
    Atomics.wait = origWait;
  }
});

test('sleepSyncBrief clamps delay to 1-500ms and defaults invalid values to 15ms', () => {
  const origWait = Atomics.wait;
  const recorded = [];
  Atomics.wait = (_buf, _idx, _val, timeout) => {
    recorded.push(timeout);
    return 'timed-out';
  };
  try {
    sleepSyncBrief(undefined);
    sleepSyncBrief(0);
    sleepSyncBrief(-5);
    sleepSyncBrief(25.9);
    sleepSyncBrief(9999);
    assert.deepEqual(recorded, [15, 15, 1, 25, 500]);
  } finally {
    Atomics.wait = origWait;
  }
});

test('isLoopbackHost default strict policy accepts base literals and rejects extended forms', () => {
  for (const host of ['localhost', 'LOCALHOST', ' 127.0.0.1 ', '::1', '[::1]']) {
    assert.equal(isLoopbackHost(host), true, `expected default loopback: ${host}`);
  }
  for (const host of [
    '',
    '   ',
    null,
    undefined,
    123,
    '0.0.0.0',
    'api.localhost',
    '127.0.0.2',
    '0:0:0:0:0:0:0:1',
    '::1%lo0',
    '[::1%25lo0]',
    '::ffff:127.0.0.1',
    '::ffff:0.0.0.0',
    '[::1',
    '::1]',
    '[::1].evil.com',
    'localhost.evil.com',
    '192.168.1.1',
    'example.com'
  ]) {
    assert.equal(isLoopbackHost(host), false, `expected default non-loopback: ${String(host)}`);
  }
});

test('isLoopbackHost honors each individual policy option flag', () => {
  assert.equal(isLoopbackHost('0.0.0.0', { allowZeroAddress: true }), true);
  assert.equal(isLoopbackHost('0.0.0.0', { allowZeroAddress: false }), false);

  assert.equal(isLoopbackHost('sub.localhost', { allowSubdomainLocalhost: true }), true);
  assert.equal(isLoopbackHost('sub.localhost', { allowSubdomainLocalhost: false }), false);

  assert.equal(isLoopbackHost('127.42.99.7', { allowIpv4Range: true }), true);
  assert.equal(isLoopbackHost('127.999.0.1', { allowIpv4Range: true }), false);
  assert.equal(isLoopbackHost('127.42.99.7', { allowIpv4Range: false }), false);

  assert.equal(isLoopbackHost('0:0:0:0:0:0:0:1', { allowFullIpv6Loopback: true }), true);
  assert.equal(
    isLoopbackHost('0000:0000:0000:0000:0000:0000:0000:0001', { allowFullIpv6Loopback: true }),
    true
  );
  assert.equal(isLoopbackHost('0:0:0:0:0:0:0:1', { allowFullIpv6Loopback: false }), false);

  assert.equal(isLoopbackHost('::1%lo0', { stripZoneId: true }), true);
  assert.equal(isLoopbackHost('[::1%25eth0]', { stripZoneId: true }), true);
  assert.equal(isLoopbackHost('::1%lo0', { stripZoneId: false }), false);

  assert.equal(isLoopbackHost('::ffff:127.0.0.1', { allowMappedIpv4: true }), true);
  assert.equal(isLoopbackHost('[::ffff:7f00:1]', { allowMappedIpv4: true }), true);
  assert.equal(isLoopbackHost('::ffff:127.255.255.254', { allowMappedIpv4: true }), true);
  assert.equal(isLoopbackHost('::ffff:192.168.1.1', { allowMappedIpv4: true }), false);
  assert.equal(isLoopbackHost('::ffff:0.0.0.0', { allowMappedIpv4: true }), false);

  assert.equal(isLoopbackHost('::ffff:0.0.0.0', { allowMappedZero: true }), true);
  assert.equal(isLoopbackHost('::ffff:0:0', { allowMappedZero: true }), true);
  assert.equal(isLoopbackHost('::ffff:0.0.0.0', { allowMappedZero: false }), false);
});

test('delegated public exports preserve exact module policies', () => {
  // custom-models: strips zone IDs and allows ::ffff:0.0.0.0
  assert.equal(customModels.isLoopbackHost('::1%lo0'), true);
  assert.equal(customModels.isLoopbackHost('::ffff:0.0.0.0'), true);

  // meter-proxy: allows mapped 127/8, rejects zone IDs and ::ffff:0.0.0.0
  assert.equal(meterProxy.isLoopbackHost('::ffff:127.0.0.1'), true);
  assert.equal(meterProxy.isLoopbackHost('::1%lo0'), false);
  assert.equal(meterProxy.isLoopbackHost('::ffff:0.0.0.0'), false);

  // live-host: allows 127.0.0.0/8 and ::1, rejects 0.0.0.0, *.localhost, and mapped IPv4
  assert.equal(liveHost.isLoopbackHostname('127.2.3.4'), true);
  assert.equal(liveHost.isLoopbackHostname('[::1]'), true);
  assert.equal(liveHost.isLoopbackHostname('0.0.0.0'), false);
  assert.equal(liveHost.isLoopbackHostname('api.localhost'), false);
  assert.equal(liveHost.isLoopbackHostname('::ffff:127.0.0.1'), false);
});

test('meter-main isLocalMainFrameSender preserves strict localhost/127.0.0.1 IPC allowlist', () => {
  const makeEvent = (url, { subframe = false } = {}) => {
    const mainFrame = { url };
    const senderFrame = subframe ? { url } : mainFrame;
    return {
      senderFrame,
      sender: {
        mainFrame,
        getURL: () => url
      }
    };
  };

  for (const allowedUrl of [
    'http://localhost:58321/index.html',
    'https://localhost:44321/',
    'http://127.0.0.1:58321/app',
    'https://127.0.0.1/'
  ]) {
    const parsed = meterMain.isLocalMainFrameSender(makeEvent(allowedUrl));
    assert.ok(parsed instanceof URL, `expected desktop IPC sender accepted: ${allowedUrl}`);
    assert.equal(parsed.href, allowedUrl);
  }

  for (const rejectedUrl of [
    'http://[::1]:58321/index.html',
    'https://[::1]:44321/',
    'http://[0:0:0:0:0:0:0:1]:58321/',
    'http://[::ffff:127.0.0.1]:58321/',
    'http://0.0.0.0:58321/',
    'http://127.0.0.2:58321/',
    'http://sub.localhost:58321/',
    'http://example.com:58321/',
    'file:///tmp/index.html'
  ]) {
    assert.equal(
      meterMain.isLocalMainFrameSender(makeEvent(rejectedUrl)),
      null,
      `expected desktop IPC sender rejected: ${rejectedUrl}`
    );
  }

  assert.equal(
    meterMain.isLocalMainFrameSender(makeEvent('http://127.0.0.1:58321/', { subframe: true })),
    null,
    'expected non-main subframe rejected even on 127.0.0.1'
  );
});

test('host entrypoints re-export shared runtime-utils helpers by reference', () => {
  assert.equal(liveHost.resolveRecordCallsAttributionOptions, resolveRecordCallsAttributionOptions);
  assert.equal(
    meterMain.resolveRecordCallsAttributionOptions,
    resolveRecordCallsAttributionOptions
  );
  assert.equal(liveHost.previewConfigBundleNonBlocking, previewConfigBundleNonBlocking);
});

test('resolveRecordCallsAttributionOptions handles invalid mgr, heartbeat cooldown, timeout, and switch-in-flight', async () => {
  assert.deepEqual(await resolveRecordCallsAttributionOptions(null), {});
  assert.deepEqual(await resolveRecordCallsAttributionOptions({}), {});

  const email = 'user@example.com';
  const t0 = 1_700_000_000_000;
  let currentNowMs = t0 + 180_000;
  let detectCalls = 0;
  const state = {
    activeAccountEmail: email,
    switchInProgress: false,
    accountSessions: [{ email, startAtMs: t0, lastVerifiedAtMs: t0, endAtMs: null }]
  };
  const mgr = {
    isSwitchInFlight: () => state.switchInProgress,
    getOverviewState: () => ({
      activeAccountEmail: state.activeAccountEmail,
      switchInProgress: state.switchInProgress,
      accountSessions: state.accountSessions.map((s) => ({ ...s }))
    }),
    detectCurrentActiveAccount: async () => {
      detectCalls += 1;
      state.accountSessions[0].lastVerifiedAtMs = currentNowMs;
      return { email };
    }
  };

  // First call: session is stale -> triggers heartbeat
  const first = await resolveRecordCallsAttributionOptions(mgr, { nowFn: () => currentNowMs });
  assert.equal(detectCalls, 1);
  assert.equal(first.confirmedAccountEmail, email);
  assert.equal(first.liveConfirmedAccount.verifiedAtMs, currentNowMs);
  assert.equal(first.liveConfirmedAccount.sessionStartMs, t0);

  // Second call within cooldown: does not re-trigger heartbeat
  currentNowMs += 20_000;
  const second = await resolveRecordCallsAttributionOptions(mgr, { nowFn: () => currentNowMs });
  assert.equal(detectCalls, 1);
  assert.equal(second.liveConfirmedAccount.verifiedAtMs, currentNowMs);

  // Third call after stale + cooldown: triggers heartbeat again
  currentNowMs += 130_000;
  const third = await resolveRecordCallsAttributionOptions(mgr, { nowFn: () => currentNowMs });
  assert.equal(detectCalls, 2);
  assert.equal(third.liveConfirmedAccount.verifiedAtMs, currentNowMs);

  // Switch in progress suppresses confirmedAccountEmail and heartbeat
  const switchingMgr = {
    isSwitchInFlight: () => true,
    getOverviewState: () => ({
      activeAccountEmail: email,
      switchInProgress: true,
      accountSessions: state.accountSessions
    }),
    detectCurrentActiveAccount: async () => {
      throw new Error('should not be called while switch is in flight');
    }
  };
  const switchingRes = await resolveRecordCallsAttributionOptions(switchingMgr, {
    nowFn: () => currentNowMs
  });
  assert.equal(switchingRes.confirmedAccountEmail, undefined);
  assert.equal(switchingRes.liveConfirmedAccount, undefined);

  // Hanging detectCurrentActiveAccount respects timeoutMs
  const hangingMgr = {
    getOverviewState: () => ({
      activeAccountEmail: email,
      switchInProgress: false,
      accountSessions: [{ email, startAtMs: t0, lastVerifiedAtMs: t0, endAtMs: null }]
    }),
    detectCurrentActiveAccount: () => new Promise(() => {})
  };
  const tStart = Date.now();
  const timeoutRes = await resolveRecordCallsAttributionOptions(hangingMgr, {
    nowFn: () => currentNowMs,
    timeoutMs: 30
  });
  assert.ok(Date.now() - tStart < 1000);
  assert.equal(timeoutRes.confirmedAccountEmail, email);
});

test('previewConfigBundleNonBlocking delegates to previewConfigBundleAsync and supports sync+decrypt fallback', async () => {
  const configSyncPath = require.resolve('../lib/meter-config-sync');
  const origModule = require.cache[configSyncPath];
  try {
    // 1. Direct delegation when previewConfigBundleAsync exists
    const calls = [];
    require.cache[configSyncPath] = {
      id: configSyncPath,
      filename: configSyncPath,
      loaded: true,
      exports: {
        previewConfigBundleAsync: async (raw, opts) => {
          calls.push({ raw, opts });
          return { ok: true, delegated: true };
        }
      }
    };
    const delegated = await previewConfigBundleNonBlocking({ a: 1 }, { passphrase: 'secret' });
    assert.deepEqual(delegated, { ok: true, delegated: true });
    assert.deepEqual(calls, [{ raw: { a: 1 }, opts: { passphrase: 'secret' } }]);

    // 2. Fallback path when previewConfigBundleAsync is absent
    require.cache[configSyncPath] = {
      id: configSyncPath,
      filename: configSyncPath,
      loaded: true,
      exports: {
        previewConfigBundle: (raw) => {
          if (raw && raw.plain) {
            return { ok: true, requiresPassphrase: false, meta: { version: 1 } };
          }
          return { ok: true, requiresPassphrase: true, meta: { version: 1 } };
        },
        decryptConfigBundleAsync: async (envObj, passphrase) => {
          if (passphrase !== 'good-pass') {
            return { ok: false, code: 'ERR_BAD_PASSPHRASE', error: 'bad pass' };
          }
          return { ok: true, bundle: { plain: true, fromEnv: envObj } };
        }
      }
    };

    // Invalid JSON string returns ERR_INVALID_BUNDLE
    const invalidJson = await previewConfigBundleNonBlocking('{not-json', {
      passphrase: 'good-pass'
    });
    assert.equal(invalidJson.ok, false);
    assert.equal(invalidJson.code, 'ERR_INVALID_BUNDLE');

    // Wrong passphrase returns decrypt error
    const badPass = await previewConfigBundleNonBlocking('{"enc":true}', {
      passphrase: 'wrong-pass'
    });
    assert.equal(badPass.ok, false);
    assert.equal(badPass.code, 'ERR_BAD_PASSPHRASE');

    // Valid passphrase decrypts and marks meta.encrypted = true
    const decrypted = await previewConfigBundleNonBlocking('{"enc":true}', {
      passphrase: 'good-pass'
    });
    assert.deepEqual(decrypted, {
      ok: true,
      requiresPassphrase: false,
      meta: { version: 1, encrypted: true }
    });
  } finally {
    if (origModule) {
      require.cache[configSyncPath] = origModule;
    } else {
      delete require.cache[configSyncPath];
    }
  }
});
