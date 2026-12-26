'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const taskQuota = require('../lib/meter-task-quota');
const accounts = require('../lib/meter-accounts');
const collector = require('../lib/meter-collector');

const ROOT = path.resolve(__dirname, '..');

function makeQuotaResult(remainingFraction, fetchedAtMs, extra = {}) {
  return {
    ok: true,
    identityVerified: true,
    accountScopeKey: 'acct_test_1',
    fetchedAtMs,
    snapshot: {
      fetchedAtMs,
      pools: [
        {
          poolKey: 'shared_gemini_main',
          title: 'Gemini',
          sourceType: 'quota_summary_and_configs',
          buckets: [
            {
              bucketId: 'shared_gemini_main:5h',
              windowKey: '5h',
              remainingFraction,
              resetAtMs: fetchedAtMs + 5 * 3600 * 1000,
              fractionSource: 'fraction'
            }
          ]
        }
      ]
    },
    ...extra
  };
}

test('isNonLiveQuotaCacheResult classifies all non-live flags and dataFreshness values canonically', () => {
  assert.equal(typeof taskQuota.isNonLiveQuotaCacheResult, 'function');
  assert.ok(taskQuota.NON_LIVE_QUOTA_FRESHNESS_SET instanceof Set);
  assert.equal(
    accounts.isNonLiveQuotaCacheResult,
    taskQuota.isNonLiveQuotaCacheResult,
    'lib/meter-accounts.js must reuse the canonical helper from lib/meter-task-quota.js'
  );

  // Null / non-object inputs return false
  assert.equal(taskQuota.isNonLiveQuotaCacheResult(null), false);
  assert.equal(taskQuota.isNonLiveQuotaCacheResult(undefined), false);
  assert.equal(taskQuota.isNonLiveQuotaCacheResult('auto_quota_gated_cache'), false);

  // All non-live boolean flags
  const nonLiveFlags = [
    { fromCacheOnly: true },
    { cacheHit: true },
    { backoffActive: true },
    { gated: true },
    { staleDiscarded: true },
    { forceRefreshFallback: true },
    { accountIdentityMismatch: true },
    { identityVerified: false },
    { ok: false }
  ];
  for (const sample of nonLiveFlags) {
    assert.equal(
      taskQuota.isNonLiveQuotaCacheResult(sample),
      true,
      `expected non-live for ${JSON.stringify(sample)}`
    );
  }

  // All 8 non-live dataFreshness strings
  const nonLiveFreshness = [
    'auto_quota_gated_cache',
    'collector_ttl_cache',
    'backoff_cached',
    'host_cache_fallback',
    'error_fallback',
    'stale_discarded',
    'account_mismatch',
    'unverified_identity'
  ];
  for (const freshness of nonLiveFreshness) {
    assert.equal(
      taskQuota.isNonLiveQuotaCacheResult({ ok: true, dataFreshness: freshness }),
      true,
      `expected non-live for dataFreshness=${freshness}`
    );
    assert.equal(
      taskQuota.isNonLiveQuotaCacheResult({ ok: true, dataFreshness: `  ${freshness}  ` }),
      true,
      `expected non-live for trimmed dataFreshness=${freshness}`
    );
  }

  // Live payloads (including callers omitting dataFreshness / ok / identityVerified)
  assert.equal(taskQuota.isNonLiveQuotaCacheResult({ pools: [], fetchedAtMs: Date.now() }), false);
  assert.equal(taskQuota.isNonLiveQuotaCacheResult({ ok: true, identityVerified: true }), false);
  assert.equal(
    taskQuota.isNonLiveQuotaCacheResult({ ok: true, dataFreshness: 'host_default' }),
    false
  );
  assert.equal(
    taskQuota.isNonLiveQuotaCacheResult({ ok: true, dataFreshness: 'live_refresh' }),
    false
  );
});

test('normalizeHostQuotaSnapshot marks gated, TTL, and backoff cache snapshots isFresh: false within 180s', () => {
  assert.equal(taskQuota.DEFAULT_STALE_SNAPSHOT_MS, 180000);
  const nowMs = 1_770_000_000_000;
  const recentMs = nowMs - 5_000;

  const gated = taskQuota.normalizeHostQuotaSnapshot(
    makeQuotaResult(0.8, recentMs, {
      ok: true,
      gated: true,
      fromCacheOnly: true,
      dataFreshness: 'auto_quota_gated_cache'
    }),
    { nowMs }
  );
  assert.equal(gated.isFresh, false);

  const ttl = taskQuota.normalizeHostQuotaSnapshot(
    makeQuotaResult(0.8, recentMs, {
      ok: true,
      cacheHit: true,
      dataFreshness: 'collector_ttl_cache'
    }),
    { nowMs }
  );
  assert.equal(ttl.isFresh, false);

  const backoff = taskQuota.normalizeHostQuotaSnapshot(
    makeQuotaResult(0.8, recentMs, {
      ok: false,
      backoffActive: true,
      cacheHit: true,
      dataFreshness: 'backoff_cached'
    }),
    { nowMs }
  );
  assert.equal(backoff.isFresh, false);

  // Backward compatibility: live payload without dataFreshness
  const liveNoFreshness = taskQuota.normalizeHostQuotaSnapshot(
    {
      pools: makeQuotaResult(0.8, recentMs).snapshot.pools,
      fetchedAtMs: recentMs,
      accountScopeKey: 'acct_test_1'
    },
    { nowMs }
  );
  assert.equal(liveNoFreshness.isFresh, true);

  // Stale threshold (180s) preserved
  const staleLive = taskQuota.normalizeHostQuotaSnapshot(makeQuotaResult(0.8, nowMs - 180_001), {
    nowMs
  });
  assert.equal(staleLive.isFresh, false);
});

test('createTaskQuotaTracker keeps completed task pending_sync on cached snapshots and settles to observed 5pp on live snapshot', () => {
  const t0 = 1_770_000_000_000;
  const tracker = taskQuota.createTaskQuotaTracker();

  // Live baseline at 0.80
  const baseSnap = tracker.recordSnapshot(makeQuotaResult(0.8, t0), { nowMs: t0 });
  assert.equal(baseSnap.isFresh, true);

  // Task runs and finishes
  tracker.beginTask({
    taskId: 'task-1',
    sessionId: 'sess-1',
    accountScopeKey: 'acct_test_1',
    poolKey: 'shared_gemini_main',
    nowMs: t0 + 1000
  });
  tracker.finishTask('task-1', {
    taskStatus: 'completed',
    nowMs: t0 + 5000
  });

  // auto_quota_gated_cache at 0.80 arrives -> must NOT settle to observed_zero
  const gatedSnap = tracker.recordSnapshot(
    makeQuotaResult(0.8, t0 + 6000, {
      ok: true,
      gated: true,
      fromCacheOnly: true,
      dataFreshness: 'auto_quota_gated_cache'
    }),
    { nowMs: t0 + 6000 }
  );
  assert.equal(gatedSnap.isFresh, false);

  let taskState = tracker.getTaskObservation('task-1', t0 + 6500);
  assert.equal(taskState.windows['5h'].settled, false);
  assert.equal(taskState.windows['5h'].status, 'pending_sync');

  // collector_ttl_cache and backoff_cached at 0.80 also must NOT settle
  tracker.recordSnapshot(
    makeQuotaResult(0.8, t0 + 7000, {
      ok: true,
      cacheHit: true,
      dataFreshness: 'collector_ttl_cache'
    }),
    { nowMs: t0 + 7000 }
  );
  tracker.recordSnapshot(
    makeQuotaResult(0.8, t0 + 8000, {
      ok: false,
      backoffActive: true,
      cacheHit: true,
      dataFreshness: 'backoff_cached'
    }),
    { nowMs: t0 + 8000 }
  );
  taskState = tracker.getTaskObservation('task-1', t0 + 8500);
  assert.equal(taskState.windows['5h'].settled, false);
  assert.equal(taskState.windows['5h'].status, 'pending_sync');

  // Subsequent live snapshot at 0.75 settles task as observed with deltaPp: 5
  const liveSnap = tracker.recordSnapshot(makeQuotaResult(0.75, t0 + 10000), { nowMs: t0 + 10000 });
  assert.equal(liveSnap.isFresh, true);

  taskState = tracker.getTaskObservation('task-1', t0 + 10500);
  assert.equal(taskState.windows['5h'].settled, true);
  assert.equal(taskState.windows['5h'].status, 'observed');
  assert.equal(taskState.windows['5h'].deltaPp, 5);
});

test('renderer updates quota bar on gated/TTL-cached payloads without calling ingestRendererQuotaSnapshot', async () => {
  const vm = require('node:vm');
  const core = require('../lib/meter-core');
  const builtRendererSrc = fs.readFileSync(path.join(ROOT, 'lib', 'meter-renderer.js'), 'utf8');

  const elements = new Map();
  const makeEl = (tagName = 'div', id = '') => {
    const attrs = new Map();
    const evs = new Map();
    const clsSet = new Set();
    let innerHtmlStr = '';
    const node = {
      tagName: String(tagName || 'div').toUpperCase(),
      nodeType: 1,
      id: id || '',
      style: {
        setProperty() {},
        removeProperty() {},
        getPropertyValue() {
          return '';
        },
        getPropertyPriority() {
          return '';
        },
        display: ''
      },
      children: [],
      options: [],
      selectedOptions: [],
      hidden: false,
      disabled: false,
      textContent: '',
      value: '',
      title: '',
      className: '',
      dataset: {},
      parentElement: null,
      nextElementSibling: null,
      isConnected: true,
      classList: {
        add(c) {
          clsSet.add(c);
          node.className = Array.from(clsSet).join(' ');
        },
        remove(c) {
          clsSet.delete(c);
          node.className = Array.from(clsSet).join(' ');
        },
        toggle(c, f) {
          if (f === undefined ? !clsSet.has(c) : f) clsSet.add(c);
          else clsSet.delete(c);
          node.className = Array.from(clsSet).join(' ');
        },
        contains(c) {
          return clsSet.has(c);
        }
      },
      addEventListener(k, fn) {
        if (!evs.has(k)) evs.set(k, []);
        evs.get(k).push(fn);
      },
      removeEventListener() {},
      dispatchEvent() {},
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') {
          node.id = String(v);
          elements.set(node.id, node);
        }
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(c) {
        if (c) {
          c.parentElement = node;
          c.isConnected = node.isConnected;
          if (!node.children.includes(c)) node.children.push(c);
          node.firstChild = node.children[0] || null;
          if (node.options && !node.options.includes(c)) node.options.push(c);
        }
        return c;
      },
      insertBefore(c, ref) {
        if (!c) return c;
        c.parentElement = node;
        c.isConnected = node.isConnected;
        const idx = ref ? node.children.indexOf(ref) : -1;
        if (idx >= 0) node.children.splice(idx, 0, c);
        else node.children.push(c);
        node.firstChild = node.children[0] || null;
        return c;
      },
      replaceChildren(...items) {
        node.children = items.filter(Boolean);
        if (node.options) node.options = items.filter(Boolean);
      },
      remove() {
        node.isConnected = false;
      },
      contains(other) {
        return other === node || node.children.includes(other);
      },
      matches() {
        return false;
      },
      closest() {
        return null;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 100, height: 24, right: 100, bottom: 24 };
      }
    };
    Object.defineProperty(node, 'innerHTML', {
      get() {
        return innerHtmlStr;
      },
      set(val) {
        innerHtmlStr = String(val || '');
        const ids = Array.from(innerHtmlStr.matchAll(/id=["']([^"']+)["']/g)).map((m) => m[1]);
        for (const childId of ids) {
          if (!elements.has(childId)) {
            node.appendChild(makeEl('div', childId));
          }
        }
      }
    });
    if (id) elements.set(id, node);
    return node;
  };

  const host = makeEl('div', 'ag-host');
  const attachMockShadow = (targetNode) => ({
    getElementById(id) {
      return elements.get(id) || makeEl('div', id);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    appendChild(c) {
      return targetNode.appendChild(c);
    }
  });
  host.attachShadow = () => attachMockShadow(host);
  const bodyNode = makeEl('body', 'body');
  let firstEl = true;

  let nextGetQuotaPayload = null;
  const t0 = 1_770_000_000_000;
  const sandbox = {
    location: {
      protocol: 'https:',
      hostname: '127.0.0.1',
      pathname: '/c/33333333-3333-3333-3333-333333333333'
    },
    document: {
      body: bodyNode,
      createElement: (tag) => {
        if (firstEl) {
          firstEl = false;
          return host;
        }
        const n = makeEl(tag);
        n.ownerDocument = sandbox.document;
        n.attachShadow = () => attachMockShadow(n);
        return n;
      },
      createElementNS: (_ns, tag) => {
        const n = makeEl(tag);
        n.ownerDocument = sandbox.document;
        return n;
      },
      getElementById: (id) => elements.get(id) || null,
      documentElement: {
        appendChild() {},
        classList: {
          add() {},
          remove() {},
          contains() {
            return false;
          }
        }
      },
      addEventListener() {},
      removeEventListener() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      hidden: false
    },
    window: {
      __APP_CONFIG__: { csrfToken: 'qs-csrf' },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      contextMeterAPI: {
        getSettings: async () => ({
          ok: true,
          autoQuotaRefreshEnabled: true,
          uiPreferences: { autoQuotaRefreshEnabled: true }
        }),
        getQuota: async () => ({ ok: true, data: nextGetQuotaPayload }),
        getTokenHistory: async () => ({ ok: true, data: { totalTokens: 0, dailyMap: {} } }),
        getAccountsOverview: async () => ({ ok: true, accounts: [] }),
        accountsAction: async () => ({ ok: true })
      }
    },
    matchMedia: () => ({ matches: false }),
    __AGContextMeterCore: core,
    AbortController,
    Date,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail || null;
      }
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval() {},
    fetch: async () => ({ ok: true, json: async () => ({ generatorMetadata: [] }) })
  };

  vm.createContext(sandbox);
  vm.runInContext(builtRendererSrc, sandbox);
  const api = sandbox.__AGContextMeter;
  assert.ok(api, 'renderer API must mount');

  try {
    // 1. Live snapshot at 0.80 seeds tracker and displayed quota bar
    nextGetQuotaPayload = makeQuotaResult(0.8, t0, { dataFreshness: 'host_default' });
    await api.refreshQuotaForTest(false, {
      source: 'auto_poll',
      isBackground: false,
      _legacyTestBypass: true
    });
    let qState = api.getQuotaGenerationStateForTest();
    assert.equal(qState.snapshot.pools[0].buckets[0].remainingFraction, 0.8);
    const snapEventsAfterLive = api
      .getTaskQuotaDebugForTest()
      .events.filter((e) => e?.kind === 'snapshot');
    assert.equal(
      snapEventsAfterLive.length,
      1,
      'live snapshot must invoke ingestRendererQuotaSnapshot'
    );

    // 2. Gated cache payload at 0.78 updates displayed quota bar but skips ingestRendererQuotaSnapshot
    nextGetQuotaPayload = makeQuotaResult(0.78, t0 + 2000, {
      ok: true,
      gated: true,
      fromCacheOnly: true,
      dataFreshness: 'auto_quota_gated_cache'
    });
    await api.refreshQuotaForTest(false, {
      source: 'auto_poll',
      isBackground: false,
      _legacyTestBypass: true
    });
    qState = api.getQuotaGenerationStateForTest();
    assert.equal(
      qState.snapshot.pools[0].buckets[0].remainingFraction,
      0.78,
      'gated cache still updates displayed quota bar'
    );
    assert.equal(qState.error, null, 'gated cache must not show error banner');
    const snapEventsAfterGated = api
      .getTaskQuotaDebugForTest()
      .events.filter((e) => e?.kind === 'snapshot');
    assert.equal(
      snapEventsAfterGated.length,
      snapEventsAfterLive.length,
      'gated cache must not call ingestRendererQuotaSnapshot'
    );

    // 3. Sidecar TTL-cached payload updates displayed quota bar but skips ingestRendererQuotaSnapshot
    api.applySidecarQuotaSnapshot(
      makeQuotaResult(0.77, t0 + 3000, {
        ok: true,
        cacheHit: true,
        dataFreshness: 'collector_ttl_cache'
      }),
      t0 + 3000
    );
    qState = api.getQuotaGenerationStateForTest();
    assert.equal(
      qState.snapshot.pools[0].buckets[0].remainingFraction,
      0.77,
      'sidecar TTL cache updates displayed quota bar'
    );
    const snapEventsAfterSidecar = api
      .getTaskQuotaDebugForTest()
      .events.filter((e) => e?.kind === 'snapshot');
    assert.equal(
      snapEventsAfterSidecar.length,
      snapEventsAfterLive.length,
      'sidecar TTL cache must not call ingestRendererQuotaSnapshot'
    );
  } finally {
    api.dispose();
  }
});

test('single canonical non-live cache predicate across accounts, collector, and renderer', () => {
  const accountsSrc = fs.readFileSync(path.join(ROOT, 'lib', 'meter-accounts.js'), 'utf8');
  const collectorSrc = fs.readFileSync(path.join(ROOT, 'lib', 'meter-collector.js'), 'utf8');
  const rendererMainSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'main.js'), 'utf8');
  const builtRendererSrc = fs.readFileSync(path.join(ROOT, 'lib', 'meter-renderer.js'), 'utf8');

  // lib/meter-accounts.js imports shared helper and has no duplicate definition
  assert.ok(
    accountsSrc.includes("const { isNonLiveQuotaCacheResult } = require('./meter-task-quota');")
  );
  assert.equal(accountsSrc.includes('function isNonLiveQuotaCacheResult('), false);

  // lib/meter-collector.js guards recordFreshQuotaForLedger with isNonLiveQuotaCacheResult
  assert.ok(
    collectorSrc.includes(
      'if (!out?.identityVerified || !out.ok || isNonLiveQuotaCacheResult(out)) return;'
    ),
    'recordFreshQuotaForLedger must reject non-live payloads via isNonLiveQuotaCacheResult'
  );
  // Preserves ok: Boolean(cachedSnap) for auto_quota_gated_cache
  assert.ok(collectorSrc.includes('ok: Boolean(cachedSnap),'));

  // src/renderer/main.js delegates to window.__AGTaskQuota.isNonLiveQuotaCacheResult and guards all 3 sites
  assert.ok(rendererMainSrc.includes('function isRendererNonLiveQuotaPayload(payload)'));
  assert.ok(rendererMainSrc.includes('tq.isNonLiveQuotaCacheResult(payload)'));
  assert.ok(rendererMainSrc.includes('if (isRendererNonLiveQuotaPayload(payload)) return null;'));
  assert.ok(
    rendererMainSrc.includes(
      'const isNonLiveCachePayload = (p) => isRendererNonLiveQuotaPayload(p);'
    )
  );
  assert.ok(
    rendererMainSrc.includes(
      "if (!isNonLiveCachePayload(payload) && typeof ingestRendererQuotaSnapshot === 'function')"
    )
  );
  assert.ok(
    rendererMainSrc.includes(
      "if (!isRendererNonLiveQuotaPayload(payload) && typeof ingestRendererQuotaSnapshot === 'function')"
    )
  );

  // Built lib/meter-renderer.js includes the updated shared helper and guards
  assert.ok(builtRendererSrc.includes('isNonLiveQuotaCacheResult'));
  assert.ok(builtRendererSrc.includes('function isRendererNonLiveQuotaPayload(payload)'));
  assert.ok(
    builtRendererSrc.includes(
      "if (!isNonLiveCachePayload(payload) && typeof ingestRendererQuotaSnapshot === 'function')"
    )
  );
  assert.ok(
    builtRendererSrc.includes(
      "if (!isRendererNonLiveQuotaPayload(payload) && typeof ingestRendererQuotaSnapshot === 'function')"
    )
  );

  assert.equal(typeof collector.fetchQuotaSnapshotFromHost, 'function');
});
