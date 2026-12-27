'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ledgerFilter = require('../lib/meter-ledger-filter');
const storage = require('../lib/meter-storage');
const ledgerExport = require('../lib/meter-ledger-export');
const requestsTable = require('../src/renderer/requests-table');
const reqSortDropdown = require('../src/renderer/req-sort-dropdown');

function makeTempLedgerPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ledger-filter-test-'));
  return {
    dir,
    ledgerPath: path.join(dir, 'token-ledger.json')
  };
}

function makeMockElement(tagName, doc) {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const el = {
    nodeType: 1,
    tagName: String(tagName || 'div').toUpperCase(),
    style: {},
    children: [],
    parentNode: null,
    parentElement: null,
    hidden: false,
    disabled: false,
    value: '',
    placeholder: '',
    title: '',
    type: '',
    tabIndex: 0,
    scrollTop: 0,
    clientHeight: 580,
    _text: '',
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent || '').join('');
    },
    set textContent(v) {
      this._text = String(v == null ? '' : v);
      this.children = [];
    },
    get className() {
      return Array.from(classSet).join(' ');
    },
    set className(v) {
      classSet.clear();
      String(v || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((c) => classSet.add(c));
    },
    classList: {
      add: (...cls) => cls.forEach((c) => classSet.add(c)),
      remove: (...cls) => cls.forEach((c) => classSet.delete(c)),
      toggle: (c, force) => {
        const has = classSet.has(c);
        const next = force === undefined ? !has : Boolean(force);
        if (next) classSet.add(c);
        else classSet.delete(c);
        return next;
      },
      contains: (c) => classSet.has(c)
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === 'class') this.className = String(v);
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      child.parentElement = this;
      this.children.push(child);
      return child;
    },
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    },
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.children)) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
      this.parentNode = null;
      this.parentElement = null;
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      listeners.get(ev)?.delete(fn);
    },
    dispatchEvent(evObj) {
      const type = typeof evObj === 'string' ? evObj : evObj.type;
      const evt =
        typeof evObj === 'string'
          ? {
              type,
              target: this,
              currentTarget: this,
              preventDefault() {},
              stopPropagation() {},
              stopImmediatePropagation() {}
            }
          : {
              target: this,
              currentTarget: this,
              preventDefault() {},
              stopPropagation() {},
              stopImmediatePropagation() {},
              ...evObj
            };
      const set = listeners.get(type);
      if (set) {
        for (const fn of Array.from(set)) fn(evt);
      }
      return true;
    },
    click() {
      if (this.disabled) return;
      this.dispatchEvent('click');
    },
    focus() {
      doc.activeElement = this;
    },
    getBoundingClientRect() {
      return { width: 1200, height: 600, top: 0, left: 0, right: 1200, bottom: 600 };
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode || cur.host || null;
      }
      return false;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const matchSingle = (node, s) => {
        const attrMatch = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attrMatch) {
          const val = node.getAttribute(attrMatch[1]);
          return attrMatch[2] === undefined ? val !== null : val === attrMatch[2];
        }
        if (s.startsWith('.')) return node.classList.contains(s.slice(1));
        return node.tagName === s.toUpperCase();
      };
      const walk = (node) => {
        for (const c of node.children || []) {
          if (matchSingle(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  };
  el.attachShadow = () => {
    const sh = makeMockElement('shadow-root', doc);
    sh.host = el;
    el.shadowRoot = sh;
    return sh;
  };
  return el;
}

function makeMockDocument() {
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    body: null,
    createElement(tag) {
      return makeMockElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return makeMockElement(tag, doc);
    },
    createDocumentFragment() {
      return makeMockElement('fragment', doc);
    },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      docListeners.get(ev)?.delete(fn);
    }
  };
  doc.body = makeMockElement('body', doc);
  return doc;
}

test('meter-ledger-filter: normalizes, allowlists, and evaluates all filter facets', () => {
  const picked = ledgerFilter.pickLedgerQueryRequest({
    query: '  timeout  ',
    models: ['claude-sonnet-4', 'gpt-4o'],
    startMs: 1700000000000,
    endMs: 1700009999999,
    minCostUsd: '0.05',
    maxCostUsd: 2.5,
    minDurationMs: 1500,
    maxDurationMs: 30000,
    minTokens: 500,
    maxTokens: 100000,
    maxCacheHitPct: 40,
    status: 'error',
    source: 'ide',
    accountScopeKey: 'acct-1',
    sortBy: 'cost_desc',
    offset: 50,
    limit: 25,
    ledgerPath: '/etc/passwd',
    outputPath: '/tmp/evil.csv'
  });

  assert.equal(picked.query, 'timeout');
  assert.deepEqual(picked.models, ['claude-sonnet-4', 'gpt-4o']);
  assert.equal(picked.minCostUsd, 0.05);
  assert.equal(picked.minDurationMs, 1500);
  assert.equal(picked.maxCacheHitPct, 40);
  assert.equal(picked.status, 'error');
  assert.equal(picked.source, 'ide');
  assert.equal(picked.offset, 50);
  assert.equal(picked.limit, 25);
  assert.equal('ledgerPath' in picked, false);
  assert.equal('outputPath' in picked, false);
  assert.equal(ledgerFilter.hasActiveLedgerFacets(picked), true);

  const matchingRec = {
    callId: 'call-err-1',
    cascadeId: 'cas-alpha',
    sessionTitle: 'Fix payment retry',
    modelExactId: 'claude-sonnet-4',
    timestamp: 1700005000000,
    inputTokens: 800,
    cacheReadTokens: 200,
    outputTokens: 300,
    costUSD: 0.12,
    durationSec: 3.2,
    status: 'error',
    error: 'Upstream timeout 504',
    source: 'ide',
    accountScopeKey: 'acct-1'
  };
  assert.equal(ledgerFilter.matchesLedgerFilter(matchingRec, picked), true);

  // Fails cache hit ceiling (cache = 900 / 1000 = 90% > 40%)
  const highCacheRec = { ...matchingRec, inputTokens: 100, cacheReadTokens: 900 };
  assert.equal(ledgerFilter.matchesLedgerFilter(highCacheRec, picked), false);

  // Fails cost floor
  const cheapRec = { ...matchingRec, costUSD: 0.01 };
  assert.equal(ledgerFilter.matchesLedgerFilter(cheapRec, picked), false);

  // Fails query
  const otherErrRec = { ...matchingRec, error: 'Rate limit 429' };
  assert.equal(ledgerFilter.matchesLedgerFilter(otherErrRec, picked), false);
});

test('SQLite querySqliteLedgerPageSync: idx_calls_model, >300 rows, hot+cold dedup, pagination & full-match summary parity', async () => {
  const { dir, ledgerPath } = makeTempLedgerPath();
  try {
    const baseTs = Date.UTC(2026, 5, 1, 10, 0, 0);
    const coldCalls = [];
    for (let i = 0; i < 200; i++) {
      const isClaude = i % 2 === 0;
      coldCalls.push({
        callId: `cold-${String(i).padStart(4, '0')}`,
        cascadeId: `cas-${i % 10}`,
        sessionTitle: isClaude ? `Refactor billing #${i}` : `Docs cleanup #${i}`,
        modelExactId: isClaude ? 'claude-sonnet-4' : 'gemini-2.5-pro',
        timestamp: baseTs + i * 1000,
        inputTokens: 1000,
        cacheReadTokens: isClaude ? 200 : 8000,
        outputTokens: 200,
        costUSD: isClaude ? 0.15 : 0.01,
        durationSec: isClaude ? 4.5 : 0.8,
        status: i % 10 === 0 ? 'error' : 'completed',
        error: i % 10 === 0 ? 'timeout while streaming' : '',
        source: 'desktop',
        accountScopeKey: 'acct-main',
        accountEmail: 'alice@example.com'
      });
    }
    const hotCalls = [];
    // Include 20 overlapping callIds from coldCalls to verify deduplication
    for (let i = 180; i < 360; i++) {
      const isClaude = i % 2 === 0;
      const callId =
        i < 200 ? `cold-${String(i).padStart(4, '0')}` : `hot-${String(i).padStart(4, '0')}`;
      hotCalls.push({
        callId,
        cascadeId: `cas-${i % 10}`,
        sessionTitle: isClaude ? `Refactor billing #${i}` : `Docs cleanup #${i}`,
        modelExactId: isClaude ? 'claude-sonnet-4' : 'gemini-2.5-pro',
        timestamp: baseTs + i * 1000,
        inputTokens: 1000,
        cacheReadTokens: isClaude ? 200 : 8000,
        outputTokens: 200,
        costUSD: isClaude ? 0.15 : 0.01,
        durationSec: isClaude ? 4.5 : 0.8,
        status: i % 10 === 0 ? 'error' : 'completed',
        error: i % 10 === 0 ? 'timeout while streaming' : '',
        source: 'desktop',
        accountScopeKey: 'acct-main',
        accountEmail: 'alice@example.com'
      });
    }

    const coldSeedPath = path.join(dir, 'cold-seed.json');
    const coldSeedRes = storage.upsertSqliteLedgerCallsSync(coldSeedPath, {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
      upserts: coldCalls.map((c) => ({ key: c.callId, value: c }))
    });
    assert.equal(coldSeedRes.ok, true);
    const coldDbPath = storage.getPricingLedgerColdArchivePath(ledgerPath);
    fs.renameSync(storage.getPricingLedgerSqlitePath(coldSeedPath), coldDbPath);

    const hotSeedRes = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
      upserts: hotCalls.map((c) => ({ key: c.callId, value: c }))
    });
    assert.equal(hotSeedRes.ok, true);
    const hotDbPath = storage.getPricingLedgerSqlitePath(ledgerPath);

    // Verify idx_calls_model index exists
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(hotDbPath, { readOnly: true });
    try {
      const idxRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_calls_model'")
        .get();
      assert.equal(idxRow?.name, 'idx_calls_model');
    } finally {
      db.close();
    }

    // Total unique rows = 360 (180 claude, 180 gemini)
    const unfiltered = storage.querySqliteLedgerPageSync(ledgerPath, { offset: 0, limit: 10 });
    assert.equal(unfiltered.ok, true);
    assert.equal(unfiltered.totalCount, 360);
    assert.ok(unfiltered.availableModels.includes('claude-sonnet-4'));
    assert.ok(unfiltered.availableModels.includes('gemini-2.5-pro'));

    const t0 = Date.now();
    const page1 = storage.querySqliteLedgerPageSync(ledgerPath, {
      models: ['claude-sonnet-4'],
      minCostUsd: 0.1,
      maxCacheHitPct: 30,
      sortBy: 'time_desc',
      offset: 0,
      limit: 50
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(page1.ok, true);
    assert.equal(page1.totalCount, 180);
    assert.equal(page1.records.length, 50);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.offset, 0);
    assert.ok(elapsedMs < 250, `Expected SQLite query <250ms, got ${elapsedMs}ms`);
    assert.ok(page1.availableModels.includes('claude-sonnet-4'));

    const page2 = storage.querySqliteLedgerPageSync(ledgerPath, {
      models: ['claude-sonnet-4'],
      minCostUsd: 0.1,
      maxCacheHitPct: 30,
      sortBy: 'time_desc',
      offset: 50,
      limit: 50
    });
    assert.equal(page2.ok, true);
    assert.equal(page2.totalCount, 180);
    assert.equal(page2.records.length, 50);
    assert.equal(page2.hasMore, true);
    assert.notEqual(page1.records[0].callId, page2.records[0].callId);

    // Full-match summary must be identical across pages and computed over all 180 matched rows
    assert.equal(page1.summary.count, 180);
    assert.equal(page2.summary.count, 180);
    assert.equal(page1.summary.totalTokens, page2.summary.totalTokens);
    assert.ok(Math.abs(page1.summary.totalCostUsd - 180 * 0.15) < 1e-6);

    // Export parity: CSV & JSON export with the same filter must match exact row count + preserve security invariants
    const formulaCall = {
      callId: 'hot-formula-1',
      cascadeId: 'cas-formula',
      sessionTitle: '=SUM(A1:A5)',
      modelExactId: 'claude-sonnet-4',
      timestamp: baseTs + 999999,
      inputTokens: 1000,
      cacheReadTokens: 100,
      outputTokens: 200,
      costUSD: 0.25,
      durationSec: 5.0,
      status: 'error',
      error: '+cmd|calc',
      source: 'desktop',
      accountScopeKey: 'acct-main',
      accountEmail: 'alice@example.com'
    };
    const fRes = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
      upserts: [{ key: formulaCall.callId, value: formulaCall }]
    });
    assert.equal(fRes.ok, true);

    const filterPayload = {
      models: ['claude-sonnet-4'],
      minCostUsd: 0.1,
      maxCacheHitPct: 30,
      status: 'error',
      sortBy: 'time_desc'
    };
    const queriedErrs = storage.querySqliteLedgerPageSync(ledgerPath, {
      ...filterPayload,
      offset: 0,
      limit: 200
    });
    const csvExport = await ledgerExport.exportLedgerContentAsync(
      { ...filterPayload, format: 'csv' },
      { ledgerJsonPath: ledgerPath }
    );
    const jsonExport = await ledgerExport.exportLedgerContentAsync(
      { ...filterPayload, format: 'json' },
      { ledgerJsonPath: ledgerPath }
    );

    assert.equal(csvExport.ok, true);
    assert.equal(jsonExport.ok, true);
    assert.equal(csvExport.count, queriedErrs.totalCount);
    assert.equal(jsonExport.count, queriedErrs.totalCount);

    // CSV formula neutralization & account masking
    assert.match(csvExport.content, /'=SUM\(A1:A5\)/);
    assert.match(csvExport.content, /acc\*\*\*ain/);
    assert.doesNotMatch(csvExport.content, /alice@example\.com/);

    // JSON active filter metadata & account masking
    const parsedJson = JSON.parse(jsonExport.content);
    assert.equal(parsedJson.count, queriedErrs.totalCount);
    assert.deepEqual(parsedJson.filters.models, ['claude-sonnet-4']);
    assert.equal(parsedJson.filters.minCostUsd, 0.1);
    assert.equal(parsedJson.filters.maxCacheHitPct, 30);
    assert.equal(parsedJson.filters.status, 'error');
    assert.doesNotMatch(jsonExport.content, /alice@example\.com/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('requests-table UI: 200ms debounce, stale-request cancellation, chips, Clear All, SQLite pagination, export forwarding & fallback', async () => {
  const doc = makeMockDocument();
  const win = {
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id)
  };
  const hostBox = doc.createElement('div');
  doc.body.appendChild(hostBox);

  const resolvers = [];
  const queryCalls = [];
  const exportCalls = [];

  const samplePage1 = [
    {
      callId: 'c-1',
      cascadeId: 's-1',
      modelExactId: 'claude-sonnet-4',
      timestamp: Date.UTC(2026, 5, 2, 12, 0, 0),
      inputTokens: 1000,
      cacheReadTokens: 100,
      outputTokens: 200,
      costUSD: 0.2,
      durationSec: 3.0,
      status: 'completed',
      source: 'desktop'
    },
    {
      callId: 'c-2',
      cascadeId: 's-2',
      modelExactId: 'claude-sonnet-4',
      timestamp: Date.UTC(2026, 5, 2, 11, 59, 0),
      inputTokens: 1000,
      cacheReadTokens: 100,
      outputTokens: 200,
      costUSD: 0.3,
      durationSec: 4.0,
      status: 'error',
      error: 'timeout',
      source: 'desktop'
    }
  ];

  const tbl = requestsTable.createRequestsTable(hostBox, {
    document: doc,
    window: win,
    lang: 'en',
    sortDropdownMod: reqSortDropdown,
    ledgerFilterMod: ledgerFilter,
    initialWidth: 1200,
    queryOnMount: false,
    initialRecords: samplePage1,
    onQueryLedger: (payload) => {
      queryCalls.push(payload);
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    },
    onExport: async (opts) => {
      exportCalls.push(opts);
      return { ok: true, rowCount: 5 };
    }
  });

  // Trigger two overlapping queries to verify stale-request cancellation
  tbl.setFilters(
    { query: 'first', models: ['claude-sonnet-4'], minCostUsd: 0.1 },
    { immediate: true }
  );
  tbl.setFilters(
    { query: 'second', models: ['claude-sonnet-4'], minCostUsd: 0.1 },
    { immediate: true }
  );
  assert.equal(queryCalls.length, 2);

  // Resolve the SECOND (latest) query first, then the FIRST (stale) query
  resolvers[1]({
    ok: true,
    records: [samplePage1[1]],
    totalCount: 5,
    offset: 0,
    limit: 2,
    hasMore: true,
    availableModels: ['claude-sonnet-4', 'gpt-4o'],
    summary: {
      count: 5,
      totalTokens: 6500,
      totalInputAll: 5500,
      totalCacheReadAll: 500,
      avgCacheHitPct: 9.1,
      totalCostUsd: 1.5,
      totalCacheSavedUsd: 0.05
    }
  });
  await new Promise((r) => setTimeout(r, 10));

  resolvers[0]({
    ok: true,
    records: [samplePage1[0]],
    totalCount: 99,
    offset: 0,
    limit: 2,
    hasMore: true,
    summary: { count: 99, totalTokens: 99999, totalCostUsd: 99 }
  });
  await new Promise((r) => setTimeout(r, 10));

  // Stale response must be ignored: totalFilteredCount stays 5, not 99!
  assert.equal(tbl.getState().totalFilteredCount, 5);
  const pagerText = tbl.shadow.querySelector('[data-rt-pager="true"]').textContent;
  assert.match(pagerText, /1–1 of 5/);

  // Active filter chips should render and be removable
  const chips = tbl.shadow.querySelectorAll('.rt-filter-chip');
  assert.ok(chips.length >= 3);

  // Export forwards all active filter fields
  await tbl.triggerExport('json');
  assert.equal(exportCalls.length, 1);
  assert.equal(exportCalls[0].query, 'second');
  assert.deepEqual(exportCalls[0].models, ['claude-sonnet-4']);
  assert.equal(exportCalls[0].minCostUsd, 0.1);
  assert.equal(exportCalls[0].format, 'json');

  // Pagination Next advances offset
  const nextBtn = tbl.shadow.querySelector('[data-rt-page="next"]');
  nextBtn.click();
  assert.equal(queryCalls.length, 3);
  assert.equal(queryCalls[2].offset, 2);

  // Clear All resets all facets
  tbl.clearFilters();
  assert.equal(tbl.getActiveFilters().query || '', '');
  assert.deepEqual(tbl.getActiveFilters().models || [], []);
  assert.equal(tbl.getActiveFilters().minCostUsd ?? null, null);

  tbl.destroy();
});

test('regression: SQLite model prefilter aligns with modelKey dropdown candidates across list and export', () => {
  const { dir, ledgerPath } = makeTempLedgerPath();
  try {
    const baseTs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const ledger = {
      version: 1,
      updatedAt: baseTs,
      calls: {
        'call-gpt4o': {
          callId: 'call-gpt4o',
          cascadeId: 'cas-m1',
          sessionTitle: 'GPT-4o dated snapshot',
          modelKey: 'gpt-4o',
          modelExactId: 'gpt-4o-2024-11-20',
          timestamp: baseTs,
          inputTokens: 1000,
          cacheReadTokens: 200,
          outputTokens: 300,
          isPriced: true,
          costUSD: 0.015,
          durationSec: 1.5,
          status: 'success',
          source: 'desktop'
        },
        'call-claude-alias': {
          callId: 'call-claude-alias',
          cascadeId: 'cas-m2',
          sessionTitle: 'Claude aliased exact id',
          modelKey: 'claude-sonnet-4',
          modelExactId: 'MODEL_CLAUDE_4_SONNET',
          timestamp: baseTs + 1000,
          inputTokens: 1200,
          cacheReadTokens: 300,
          outputTokens: 400,
          isPriced: true,
          costUSD: 0.02,
          durationSec: 2.0,
          status: 'success',
          source: 'desktop'
        },
        'call-gemini': {
          callId: 'call-gemini',
          cascadeId: 'cas-m3',
          sessionTitle: 'Gemini preview',
          modelKey: 'gemini-2.5-pro',
          modelExactId: 'gemini-2.5-pro-preview-05-06',
          timestamp: baseTs + 2000,
          inputTokens: 900,
          cacheReadTokens: 100,
          outputTokens: 250,
          isPriced: true,
          costUSD: 0.01,
          durationSec: 1.1,
          status: 'success',
          source: 'desktop'
        }
      }
    };
    const writeRes = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(baseTs).toISOString(),
      upserts: Object.entries(ledger.calls).map(([key, value]) => ({ key, value }))
    });
    assert.equal(writeRes.ok, true);

    const unfiltered = storage.querySqliteLedgerPageSync(ledgerPath, { limit: 50 });
    assert.equal(unfiltered.ok, true);
    assert.equal(unfiltered.totalCount, 3);
    assert.deepEqual(unfiltered.availableModels, ['claude-sonnet-4', 'gemini-2.5-pro', 'gpt-4o']);

    // Selecting displayed modelKey 'gpt-4o' must match row with modelExactId 'gpt-4o-2024-11-20'
    const gptList = storage.querySqliteLedgerPageSync(ledgerPath, {
      models: ['gpt-4o'],
      limit: 50
    });
    const gptExport = ledgerExport.queryFilteredLedgerRecords(
      { models: ['gpt-4o'] },
      { ledgerJsonPath: ledgerPath }
    );
    assert.equal(gptList.totalCount, 1);
    assert.equal(gptList.records[0].callId, 'call-gpt4o');
    assert.equal(gptExport.records.length, 1);
    assert.equal(gptExport.records[0].callId, 'call-gpt4o');

    // Selecting displayed modelKey 'claude-sonnet-4' must match even when modelExactId does not contain modelKey
    const claudeList = storage.querySqliteLedgerPageSync(ledgerPath, {
      models: ['claude-sonnet-4'],
      limit: 50
    });
    const claudeExport = ledgerExport.queryFilteredLedgerRecords(
      { models: ['claude-sonnet-4'] },
      { ledgerJsonPath: ledgerPath }
    );
    assert.equal(claudeList.totalCount, 1);
    assert.equal(claudeList.records[0].callId, 'call-claude-alias');
    assert.equal(claudeExport.records.length, 1);
    assert.equal(claudeExport.records[0].callId, 'call-claude-alias');

    // Exact modelExactId still matches both list and export
    const exactList = storage.querySqliteLedgerPageSync(ledgerPath, {
      models: ['gpt-4o-2024-11-20'],
      limit: 50
    });
    const exactExport = ledgerExport.queryFilteredLedgerRecords(
      { models: ['gpt-4o-2024-11-20'] },
      { ledgerJsonPath: ledgerPath }
    );
    assert.equal(exactList.totalCount, 1);
    assert.equal(exactExport.records.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: ledger export filters cost at full precision before formatting to 6 decimals', () => {
  const { dir, ledgerPath } = makeTempLedgerPath();
  try {
    const baseTs = Date.UTC(2026, 4, 15, 13, 0, 0);
    const ledger = {
      version: 1,
      updatedAt: baseTs,
      calls: {
        'call-below-threshold': {
          callId: 'call-below-threshold',
          cascadeId: 'cas-c1',
          sessionTitle: 'Just below minCostUsd',
          modelKey: 'custom-unpriced-model',
          modelExactId: 'custom-unpriced-model',
          timestamp: baseTs,
          inputTokens: 100,
          cacheReadTokens: 0,
          outputTokens: 50,
          isPriced: true,
          costUSD: 0.0000998,
          durationSec: 0.5,
          status: 'success',
          source: 'desktop'
        },
        'call-above-threshold': {
          callId: 'call-above-threshold',
          cascadeId: 'cas-c2',
          sessionTitle: 'Just above minCostUsd',
          modelKey: 'custom-unpriced-model',
          modelExactId: 'custom-unpriced-model',
          timestamp: baseTs + 1000,
          inputTokens: 100,
          cacheReadTokens: 0,
          outputTokens: 50,
          isPriced: true,
          costUSD: 0.0001004,
          durationSec: 0.5,
          status: 'success',
          source: 'desktop'
        }
      }
    };
    const writeRes = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(baseTs).toISOString(),
      upserts: Object.entries(ledger.calls).map(([key, value]) => ({ key, value }))
    });
    assert.equal(writeRes.ok, true);

    const noAutoCalc = () => ({ isPriced: false });

    // minCostUsd=0.0001 must exclude 0.0000998 and include 0.0001004 in BOTH list and export
    const minList = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { minCostUsd: 0.0001, limit: 50 },
      { calculateCost: noAutoCalc }
    );
    const minExport = ledgerExport.queryFilteredLedgerRecords(
      { minCostUsd: 0.0001 },
      { ledgerJsonPath: ledgerPath, calculateCost: noAutoCalc }
    );
    assert.equal(minList.totalCount, 1);
    assert.equal(minList.records[0].callId, 'call-above-threshold');
    assert.equal(minExport.records.length, 1);
    assert.equal(minExport.records[0].callId, 'call-above-threshold');
    // Presentation formatting rounds to 6 decimals after filtering
    assert.equal(minExport.records[0].costUsd, 0.0001);

    // maxCostUsd=0.0001 must include 0.0000998 and exclude 0.0001004 in BOTH list and export
    const maxList = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { maxCostUsd: 0.0001, limit: 50 },
      { calculateCost: noAutoCalc }
    );
    const maxExport = ledgerExport.queryFilteredLedgerRecords(
      { maxCostUsd: 0.0001 },
      { ledgerJsonPath: ledgerPath, calculateCost: noAutoCalc }
    );
    assert.equal(maxList.totalCount, 1);
    assert.equal(maxList.records[0].callId, 'call-below-threshold');
    assert.equal(maxExport.records.length, 1);
    assert.equal(maxExport.records[0].callId, 'call-below-threshold');
    assert.equal(maxExport.records[0].costUsd, 0.0001);

    // Also verify when calculateCost itself returns high-precision costUSD=0.0000998
    const calcPrecise = (rec) => ({
      isPriced: true,
      costUSD: rec.callId === 'call-below-threshold' ? 0.0000998 : 0.0001004,
      cacheSavingsUSD: 0
    });
    const calcList = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { minCostUsd: 0.0001, limit: 50 },
      { calculateCost: calcPrecise }
    );
    const calcExport = ledgerExport.queryFilteredLedgerRecords(
      { minCostUsd: 0.0001 },
      { ledgerJsonPath: ledgerPath, calculateCost: calcPrecise }
    );
    assert.equal(calcList.totalCount, 1);
    assert.equal(calcList.records[0].callId, 'call-above-threshold');
    assert.equal(calcExport.records.length, 1);
    assert.equal(calcExport.records[0].callId, 'call-above-threshold');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: shared token normalization (#63) yields identical totals for filtered and exported rows', async () => {
  const { dir, ledgerPath } = makeTempLedgerPath();
  try {
    const baseTs = Date.UTC(2026, 4, 15, 14, 0, 0);
    const calls = {
      // OpenAI nested cached_tokens + inputIncludesCache=true
      'call-openai-nested': {
        callId: 'call-openai-nested',
        cascadeId: 'cas-norm-1',
        sessionTitle: 'OpenAI nested cached tokens',
        modelKey: 'gpt-4o',
        modelExactId: 'gpt-4o-2024-11-20',
        timestamp: baseTs,
        inputTokens: 1000,
        inputIncludesCache: true,
        prompt_tokens_details: { cached_tokens: 400 },
        outputTokens: 200,
        isPriced: true,
        costUSD: 0.0123456,
        cacheSavingsUSD: 0.0023454,
        durationSec: 1.8,
        status: 'success',
        source: 'desktop'
      },
      // Anthropic cache_creation object sum + numeric cacheCreationTokensIncluded
      'call-anthropic-obj': {
        callId: 'call-anthropic-obj',
        cascadeId: 'cas-norm-2',
        sessionTitle: 'Anthropic tiered cache creation',
        modelKey: 'claude-sonnet-4',
        modelExactId: 'claude-sonnet-4-20250514',
        timestamp: baseTs + 1000,
        inputTokens: 900,
        cache_creation: {
          ephemeral_5m_input_tokens: 200,
          ephemeral_1h_input_tokens: 100
        },
        cacheCreationTokensIncluded: 200,
        cache_read_input_tokens: 300,
        outputTokens: 250,
        isPriced: true,
        costUSD: 0.0234567,
        cacheSavingsUSD: 0.0034562,
        durationSec: 2.2,
        status: 'success',
        source: 'desktop'
      },
      // Gemini cachedContentTokenCount (high cache hit -> excluded by maxCacheHitPct=50)
      'call-gemini-high-cache': {
        callId: 'call-gemini-high-cache',
        cascadeId: 'cas-norm-3',
        sessionTitle: 'Gemini high cache hit',
        modelKey: 'gemini-2.5-pro',
        modelExactId: 'gemini-2.5-pro-preview-05-06',
        timestamp: baseTs + 2000,
        inputTokens: 200,
        cachedContentTokenCount: 800,
        outputTokens: 100,
        isPriced: true,
        costUSD: 0.005,
        cacheSavingsUSD: 0.004,
        durationSec: 1.0,
        status: 'success',
        source: 'desktop'
      }
    };

    // Direct token normalization parity between ledger-filter and ledger-export
    for (const rec of Object.values(calls)) {
      assert.deepEqual(
        ledgerFilter.resolveNormalizedTokens(rec),
        ledgerExport.resolveNormalizedLedgerTokens(rec)
      );
    }

    const writeRes = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(baseTs).toISOString(),
      upserts: Object.entries(calls).map(([key, value]) => ({ key, value }))
    });
    assert.equal(writeRes.ok, true);

    const noAutoCalc = () => ({ isPriced: false });
    const filter = {
      minTokens: 1100,
      maxCacheHitPct: 50,
      sortBy: 'tokens_desc'
    };

    const queried = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { ...filter, limit: 50 },
      { calculateCost: noAutoCalc }
    );
    const exported = ledgerExport.queryFilteredLedgerRecords(filter, {
      ledgerJsonPath: ledgerPath,
      calculateCost: noAutoCalc
    });
    const exportedJson = await ledgerExport.exportLedgerContentAsync(
      { ...filter, format: 'json' },
      { ledgerJsonPath: ledgerPath, calculateCost: noAutoCalc }
    );
    const parsedJson = JSON.parse(exportedJson.content);

    // call-anthropic-obj: netUncached=700, cacheWrite=300, cacheRead=300, out=250 => totalInput=1300, total=1550, hit=23.1%
    // call-openai-nested: netUncached=600, cacheWrite=0, cacheRead=400, out=200 => totalInput=1000, total=1200, hit=40.0%
    // call-gemini-high-cache: hit=80.0% => excluded by maxCacheHitPct=50
    assert.deepEqual(
      queried.records.map((r) => r.callId),
      ['call-anthropic-obj', 'call-openai-nested']
    );
    assert.deepEqual(
      exported.records.map((r) => r.callId),
      ['call-anthropic-obj', 'call-openai-nested']
    );

    // Identical summary totals across filtered query, export query, and serialized JSON export
    assert.equal(queried.summary.count, 2);
    assert.equal(exported.summary.count, queried.summary.count);
    assert.equal(parsedJson.summary.count, queried.summary.count);

    assert.equal(queried.summary.totalTokens, 1550 + 1200);
    assert.equal(exported.summary.totalTokens, queried.summary.totalTokens);
    assert.equal(parsedJson.summary.totalTokens, queried.summary.totalTokens);

    assert.equal(exported.summary.avgCacheHitPct, queried.summary.avgCacheHitPct);
    assert.equal(parsedJson.summary.avgCacheHitPct, queried.summary.avgCacheHitPct);

    assert.equal(exported.summary.totalCostUsd, queried.summary.totalCostUsd);
    assert.equal(parsedJson.summary.totalCostUsd, queried.summary.totalCostUsd);

    assert.equal(exported.summary.totalCacheSavedUsd, queried.summary.totalCacheSavedUsd);
    assert.equal(parsedJson.summary.totalCacheSavedUsd, queried.summary.totalCacheSavedUsd);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: today date preset resolves local midnight bounds and excludes older records', () => {
  assert.ok(ledgerFilter.DATE_RANGE_PRESETS.includes('today'));
  assert.equal(ledgerFilter.normalizeDatePreset('today'), 'today');
  assert.equal(ledgerFilter.normalizeDatePreset(' TODAY '), 'today');

  const localMidnight = new Date(2026, 4, 15, 0, 0, 0, 0).getTime();
  const midday = new Date(2026, 4, 15, 14, 32, 10, 500).getTime();
  const endOfDay = new Date(2026, 4, 15, 23, 59, 59, 999).getTime();
  const nextMidnight = new Date(2026, 4, 16, 0, 0, 0, 0).getTime();
  const beforeMidnight = localMidnight - 1;
  const fiftyFiveDaysAgo = midday - 55 * 24 * 60 * 60 * 1000;

  assert.deepEqual(ledgerFilter.resolveDatePresetBounds('today', midday), {
    startMs: localMidnight,
    endMs: null
  });
  assert.deepEqual(ledgerFilter.resolveDatePresetBounds('today', localMidnight), {
    startMs: localMidnight,
    endMs: null
  });
  assert.deepEqual(ledgerFilter.resolveDatePresetBounds('today', endOfDay), {
    startMs: localMidnight,
    endMs: null
  });
  assert.deepEqual(ledgerFilter.resolveDatePresetBounds('today', nextMidnight), {
    startMs: nextMidnight,
    endMs: null
  });

  const bounds = ledgerFilter.resolveDatePresetBounds('today', midday);
  const makeRec = (callId, timestamp) => ({
    callId,
    cascadeId: `cas-${callId}`,
    modelKey: 'gemini-2.5-pro',
    timestamp,
    inputTokens: 100,
    outputTokens: 50,
    status: 'success',
    source: 'desktop'
  });

  const recOld = makeRec('call-55d-old', fiftyFiveDaysAgo);
  const recBeforeMidnight = makeRec('call-before-midnight', beforeMidnight);
  const recAtMidnight = makeRec('call-at-midnight', localMidnight);
  const recMidday = makeRec('call-midday', midday);

  assert.equal(ledgerFilter.matchesLedgerFilter(recOld, bounds), false);
  assert.equal(ledgerFilter.matchesLedgerFilter(recBeforeMidnight, bounds), false);
  assert.equal(ledgerFilter.matchesLedgerFilter(recAtMidnight, bounds), true);
  assert.equal(ledgerFilter.matchesLedgerFilter(recMidday, bounds), true);

  const { dir, ledgerPath } = makeTempLedgerPath();
  try {
    const writeRes = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(midday).toISOString(),
      upserts: [recOld, recBeforeMidnight, recAtMidnight, recMidday].map((rec) => ({
        key: rec.callId,
        value: rec
      }))
    });
    assert.equal(writeRes.ok, true);

    const noAutoCalc = () => ({ isPriced: false });
    const page = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { ...bounds, sortBy: 'time_asc', limit: 50 },
      { calculateCost: noAutoCalc }
    );
    const exported = ledgerExport.queryFilteredLedgerRecords(
      { ...bounds, sortBy: 'time_asc' },
      { ledgerJsonPath: ledgerPath, calculateCost: noAutoCalc }
    );

    assert.deepEqual(
      page.records.map((r) => r.callId),
      ['call-at-midnight', 'call-midday']
    );
    assert.deepEqual(
      exported.records.map((r) => r.callId),
      ['call-at-midnight', 'call-midday']
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: case-insensitive SQLite accountScopeKey pushdown matches mixed-case rows across queries, exports, and legacy cold archives', () => {
  const { DatabaseSync } = require('node:sqlite');
  const { dir, ledgerPath } = makeTempLedgerPath();
  try {
    const baseTs = Date.UTC(2026, 4, 15, 10, 0, 0);
    const records = [
      {
        callId: 'alice-mixed',
        cascadeId: 'cas-a1',
        modelKey: 'claude-sonnet-4',
        accountScopeKey: 'Alice@Example.com',
        timestamp: baseTs,
        inputTokens: 100,
        outputTokens: 50,
        status: 'success',
        source: 'desktop'
      },
      {
        callId: 'alice-upper-local',
        cascadeId: 'cas-a2',
        modelKey: 'claude-sonnet-4',
        accountScopeKey: 'ALICE@example.com',
        timestamp: baseTs + 1000,
        inputTokens: 120,
        outputTokens: 60,
        status: 'success',
        source: 'desktop'
      },
      {
        callId: 'alice-lower',
        cascadeId: 'cas-a3',
        modelKey: 'claude-sonnet-4',
        accountScopeKey: 'alice@example.com',
        timestamp: baseTs + 2000,
        inputTokens: 140,
        outputTokens: 70,
        status: 'success',
        source: 'desktop'
      },
      {
        callId: 'bob-mixed',
        cascadeId: 'cas-b1',
        modelKey: 'claude-sonnet-4',
        accountScopeKey: 'Bob@Example.com',
        timestamp: baseTs + 3000,
        inputTokens: 160,
        outputTokens: 80,
        status: 'success',
        source: 'desktop'
      },
      {
        callId: 'unattributed-call',
        cascadeId: 'cas-u1',
        modelKey: 'claude-sonnet-4',
        timestamp: baseTs + 4000,
        inputTokens: 180,
        outputTokens: 90,
        status: 'success',
        source: 'desktop'
      }
    ];

    const writeRes = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(baseTs).toISOString(),
      upserts: records.map((rec) => ({ key: rec.callId, value: rec }))
    });
    assert.equal(writeRes.ok, true);

    const noAutoCalc = () => ({ isPriced: false });
    const expectedAliceIds = ['alice-lower', 'alice-mixed', 'alice-upper-local'];

    for (const queryScope of ['alice@example.com', 'ALICE@EXAMPLE.COM', 'aLiCe@eXaMpLe.CoM']) {
      const memIds = records
        .filter((rec) => ledgerFilter.matchesLedgerFilter(rec, { accountScopeKey: queryScope }))
        .map((rec) => rec.callId)
        .sort();
      assert.deepEqual(memIds, expectedAliceIds);

      const streamedIds = [];
      const streamRes = storage.forEachSqliteLedgerCallsInWindowSync(
        ledgerPath,
        {
          accountScopeKey: queryScope,
          startMs: baseTs - 1000,
          endMs: baseTs + 10000,
          includeColdArchive: false
        },
        (_call, key) => streamedIds.push(key)
      );
      assert.equal(streamRes.ok, true);
      assert.deepEqual(streamedIds.sort(), expectedAliceIds);

      const page = storage.querySqliteLedgerPageSync(
        ledgerPath,
        { accountScopeKey: queryScope, limit: 50 },
        { calculateCost: noAutoCalc }
      );
      assert.deepEqual(page.records.map((r) => r.callId).sort(), expectedAliceIds);

      const exported = ledgerExport.queryFilteredLedgerRecords(
        { accountScopeKey: queryScope },
        { ledgerJsonPath: ledgerPath, calculateCost: noAutoCalc }
      );
      assert.deepEqual(exported.records.map((r) => r.callId).sort(), expectedAliceIds);
    }

    // Verify unattributed filter remains unaffected
    const unattrPage = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { accountScopeKey: 'unattributed', limit: 50 },
      { calculateCost: noAutoCalc }
    );
    assert.deepEqual(
      unattrPage.records.map((r) => r.callId),
      ['unattributed-call']
    );

    // Verify SQLite uses idx_calls_account_lower_ts for case-insensitive pushdown
    const sqlitePath = storage.getPricingLedgerSqlitePath(ledgerPath);
    const db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const plan = db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT call_key, payload FROM calls WHERE LOWER(account_scope_key) = ? AND timestamp >= ? AND timestamp <= ?'
        )
        .all('alice@example.com', baseTs - 1000, baseTs + 10000);
      const details = plan.map((r) => String(r.detail || '')).join(' | ');
      assert.match(details, /idx_calls_account_lower_ts/i);
    } finally {
      db.close();
    }

    // Verify legacy DBs lacking idx_calls_account_lower_ts still return mixed-case rows in read-only mode
    const rwDb = new DatabaseSync(sqlitePath);
    try {
      rwDb.exec('DROP INDEX IF EXISTS idx_calls_account_lower_ts');
    } finally {
      rwDb.close();
    }
    const legacyPage = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { accountScopeKey: 'alice@example.com', limit: 50 },
      { calculateCost: noAutoCalc }
    );
    assert.deepEqual(legacyPage.records.map((r) => r.callId).sort(), expectedAliceIds);
    const verifyRoDb = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const droppedIdx = verifyRoDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_calls_account_lower_ts'"
        )
        .get();
      assert.equal(droppedIdx, undefined);
    } finally {
      verifyRoDb.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: non-ASCII accountScopeKey matches Unicode case variants identically across JS filter, SQLite window/page queries, and exports', () => {
  const { dir, ledgerPath } = makeTempLedgerPath();
  try {
    const baseTs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const records = [
      {
        callId: 'unicode-upper-e',
        cascadeId: 'cas-u1',
        modelKey: 'claude-sonnet-4',
        accountScopeKey: 'É@Example.com',
        timestamp: baseTs,
        inputTokens: 100,
        outputTokens: 50,
        status: 'success',
        source: 'desktop'
      },
      {
        callId: 'unicode-lower-e',
        cascadeId: 'cas-u2',
        modelKey: 'claude-sonnet-4',
        accountScopeKey: 'é@example.com',
        timestamp: baseTs + 1000,
        inputTokens: 120,
        outputTokens: 60,
        status: 'success',
        source: 'desktop'
      },
      {
        callId: 'unicode-other',
        cascadeId: 'cas-u3',
        modelKey: 'claude-sonnet-4',
        accountScopeKey: 'Üser@example.com',
        timestamp: baseTs + 2000,
        inputTokens: 140,
        outputTokens: 70,
        status: 'success',
        source: 'desktop'
      },
      {
        callId: 'ascii-other',
        cascadeId: 'cas-a1',
        modelKey: 'claude-sonnet-4',
        accountScopeKey: 'e@example.com',
        timestamp: baseTs + 3000,
        inputTokens: 150,
        outputTokens: 75,
        status: 'success',
        source: 'desktop'
      },
      {
        callId: 'unattributed-u',
        cascadeId: 'cas-none',
        modelKey: 'claude-sonnet-4',
        timestamp: baseTs + 4000,
        inputTokens: 160,
        outputTokens: 80,
        status: 'success',
        source: 'desktop'
      }
    ];

    const writeRes = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(baseTs).toISOString(),
      upserts: records.map((rec) => ({ key: rec.callId, value: rec }))
    });
    assert.equal(writeRes.ok, true);

    const noAutoCalc = () => ({ isPriced: false });
    const expectedIds = ['unicode-lower-e', 'unicode-upper-e'];

    for (const queryScope of ['é@example.com', 'É@example.com', 'É@EXAMPLE.COM']) {
      const memIds = records
        .filter((rec) => ledgerFilter.matchesLedgerFilter(rec, { accountScopeKey: queryScope }))
        .map((rec) => rec.callId)
        .sort();
      assert.deepEqual(memIds, expectedIds);

      const streamedIds = [];
      const streamRes = storage.forEachSqliteLedgerCallsInWindowSync(
        ledgerPath,
        {
          accountScopeKey: queryScope,
          startMs: baseTs - 1000,
          endMs: baseTs + 10000,
          includeColdArchive: false
        },
        (_call, key) => streamedIds.push(key)
      );
      assert.equal(streamRes.ok, true);
      assert.deepEqual(streamedIds.sort(), expectedIds);
      assert.equal(streamRes.scanned, expectedIds.length);

      const page = storage.querySqliteLedgerPageSync(
        ledgerPath,
        { accountScopeKey: queryScope, limit: 50 },
        { calculateCost: noAutoCalc }
      );
      assert.deepEqual(page.records.map((r) => r.callId).sort(), expectedIds);

      const exported = ledgerExport.queryFilteredLedgerRecords(
        { accountScopeKey: queryScope },
        { ledgerJsonPath: ledgerPath, calculateCost: noAutoCalc }
      );
      assert.deepEqual(exported.records.map((r) => r.callId).sort(), expectedIds);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
