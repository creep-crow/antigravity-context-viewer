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

function runReferenceLedgerQueryOracle(allCallsWithKeys, rawQuery, annotationsIndex) {
  const { calculateRequestApiCost } = require('../lib/meter-core');
  const { makeCascadeStepKey } = require('../lib/meter-annotations');
  const safeQuery = ledgerFilter.pickLedgerQueryRequest(rawQuery);
  const normalizedFilter = { ...safeQuery, __normalized: true };
  const resolveCost = (rec, tokens) =>
    ledgerFilter.resolveLedgerRecordCost(rec, tokens, { calculateCost: calculateRequestApiCost });

  const matched = [];
  const seenCallIds = new Set();
  const modelSet = new Set();

  for (const { key: callKey, value: call } of allCallsWithKeys) {
    const metrics = ledgerFilter.extractLedgerRecordMetrics(call, { resolveCost, callKey });
    const dedupKey = String(
      call.callId ||
        callKey ||
        `${metrics.source}:${metrics.cascadeId}:${call.stepIndex ?? ''}:${metrics.timestampMs}`
    );
    if (seenCallIds.has(dedupKey)) continue;

    // Window prefilter mirrors SQLite window semantics for availableModels
    const scopeNorm = String(safeQuery.accountScopeKey || 'all')
      .trim()
      .toLowerCase();
    if (scopeNorm && scopeNorm !== 'all' && scopeNorm !== 'unattributed') {
      if (
        String(call.accountScopeKey || '')
          .trim()
          .toLowerCase() !== scopeNorm
      )
        continue;
    }
    if (
      safeQuery.source === 'cli' &&
      String(call.source || '')
        .trim()
        .toLowerCase() !== 'cli'
    ) {
      continue;
    }
    if (
      (safeQuery.source === 'desktop' || safeQuery.source === 'ide') &&
      String(call.source || '')
        .trim()
        .toLowerCase() === 'cli'
    ) {
      continue;
    }
    if (
      safeQuery.startMs !== null &&
      metrics.timestampMs > 0 &&
      metrics.timestampMs < safeQuery.startMs
    ) {
      continue;
    }
    if (
      safeQuery.endMs !== null &&
      metrics.timestampMs > 0 &&
      metrics.timestampMs > safeQuery.endMs
    ) {
      continue;
    }

    if (metrics.primaryModel) modelSet.add(metrics.primaryModel);

    if (
      !ledgerFilter.matchesLedgerFilter(call, normalizedFilter, {
        metrics,
        requirePositiveTokensOrError: true
      })
    ) {
      continue;
    }
    seenCallIds.add(dedupKey);
    const rawTps = Number(call.tps);
    const durSec =
      metrics.durationMs !== null && metrics.durationMs > 0 ? metrics.durationMs / 1000 : null;
    const tps =
      Number.isFinite(rawTps) && rawTps > 0
        ? rawTps
        : metrics.tokens.outputTokens > 0 && durSec !== null && durSec >= 0.25
          ? metrics.tokens.outputTokens / durSec
          : null;
    matched.push({
      record: call.callId ? call : { ...call, callId: String(callKey || dedupKey) },
      callKey: String(callKey || ''),
      timestampMs: metrics.timestampMs,
      totalTokens: metrics.tokens.totalTokens,
      totalInput: metrics.tokens.totalInput,
      cacheRead: metrics.tokens.cacheRead,
      costUsd: metrics.costUsd ?? 0,
      rawCostUsd: metrics.costUsd,
      cacheSavedUsd: metrics.cacheSavedUsd || 0,
      durationMs: metrics.durationMs ?? 0,
      tps,
      cacheHitPct: metrics.cacheHitPct,
      isInFlight: metrics.status.isStreaming,
      callId: metrics.callId || String(callKey || dedupKey)
    });
  }

  let filteredMatched = matched;
  if (safeQuery.annotationFilter && safeQuery.annotationFilter !== 'all' && annotationsIndex) {
    const resolveSummary = (item) => {
      const ck = String(item.callKey || '').trim();
      const cid = String(item.record?.callId || '').trim();
      if (ck && annotationsIndex.byCallKey[ck]) return annotationsIndex.byCallKey[ck];
      if (cid && annotationsIndex.byCallKey[cid]) return annotationsIndex.byCallKey[cid];
      const stepKey = makeCascadeStepKey(
        item.record?.cascadeId || item.record?.sessionId || '',
        item.record?.stepIndex
      );
      if (!stepKey) return null;
      if (ck || cid) return annotationsIndex.byUnboundCascadeStep?.[stepKey] || null;
      return annotationsIndex.byCascadeStep?.[stepKey] || null;
    };
    const af = safeQuery.annotationFilter;
    filteredMatched = matched.filter((item) => {
      const sum = resolveSummary(item);
      if (af === 'annotated') return Boolean(sum && sum.count > 0);
      if (af === 'positive') return sum?.sentiment === 'positive';
      if (af === 'negative') return sum?.sentiment === 'negative';
      return true;
    });
  }

  let totalTokens = 0;
  let totalInputAll = 0;
  let totalCacheReadAll = 0;
  let totalCostUsd = 0;
  let totalCacheSavedUsd = 0;
  for (const item of filteredMatched) {
    totalTokens += item.totalTokens;
    totalInputAll += item.totalInput;
    totalCacheReadAll += item.cacheRead;
    if (item.rawCostUsd !== null && Number.isFinite(item.rawCostUsd)) {
      totalCostUsd += item.rawCostUsd;
    }
    totalCacheSavedUsd += item.cacheSavedUsd || 0;
  }

  const sortKey = safeQuery.sortBy;
  filteredMatched.sort((a, b) => {
    const fa = a.isInFlight ? 1 : 0;
    const fb = b.isInFlight ? 1 : 0;
    if (fa !== fb) return fb - fa;
    if (sortKey === 'time_asc') {
      const diff = a.timestampMs - b.timestampMs;
      return diff !== 0 ? diff : a.callId.localeCompare(b.callId);
    }
    if (sortKey === 'cost_desc') {
      const diff = b.costUsd - a.costUsd;
      return Math.abs(diff) > 1e-12 ? (diff > 0 ? 1 : -1) : b.timestampMs - a.timestampMs;
    }
    const tDiff = b.timestampMs - a.timestampMs;
    return tDiff !== 0 ? tDiff : b.callId.localeCompare(a.callId);
  });

  const totalCount = filteredMatched.length;
  const records = filteredMatched
    .slice(safeQuery.offset, safeQuery.offset + safeQuery.limit)
    .map((m) => (m.callKey ? { ...m.record, callKey: m.callKey } : m.record));
  const avgCacheHitPct =
    totalInputAll > 0 ? Number(((totalCacheReadAll / totalInputAll) * 100).toFixed(1)) : null;

  return {
    records,
    totalCount,
    hasMore: safeQuery.offset + records.length < totalCount,
    availableModels: Array.from(modelSet).sort((a, b) => a.localeCompare(b)),
    summary: {
      count: totalCount,
      totalTokens,
      totalInputAll,
      totalCacheReadAll,
      avgCacheHitPct,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      totalCacheSavedUsd: Number(totalCacheSavedUsd.toFixed(6))
    }
  };
}

test('differential parity: indexed pagination and annotation-first lookup match baseline across hot, cold, overlap, ties, in-flight, and cache invalidation', () => {
  const annotations = require('../lib/meter-annotations');
  const { dir, ledgerPath } = makeTempLedgerPath();
  try {
    const baseTs = Date.UTC(2026, 6, 10, 12, 0, 0);
    const coldEntries = [];
    const hotEntries = [];

    // 40 cold rows with equal-timestamp tie groups
    for (let i = 0; i < 40; i++) {
      const callId = `call-${String(i).padStart(3, '0')}`;
      const ts = baseTs + Math.floor(i / 4) * 5000;
      coldEntries.push({
        key: callId,
        value: {
          callId,
          cascadeId: `cas-${i % 8}`,
          stepIndex: i % 5,
          sessionTitle: `Session ${i}`,
          modelKey: i % 3 === 0 ? 'claude-sonnet-4' : i % 3 === 1 ? 'gemini-2.5-pro' : 'gpt-4o',
          modelExactId: i % 3 === 0 ? 'claude-sonnet-4' : i % 3 === 1 ? 'gemini-2.5-pro' : 'gpt-4o',
          timestamp: ts,
          inputTokens: 1000 + i * 10,
          cacheReadTokens: 200,
          outputTokens: 150,
          isPriced: true,
          costUSD: 0.01 + (i % 5) * 0.01,
          cacheSavingsUSD: 0.001,
          durationSec: 1.2,
          status: 'completed',
          source: i % 5 === 0 ? 'cli' : 'desktop',
          accountScopeKey: i % 2 === 0 ? 'acct-alpha' : 'acct-beta'
        }
      });
    }

    // 45 hot rows: overlap 10 keys from cold (30..39 with updated tokens & cost), plus 35 new rows
    // Include 2 in-flight rows and 1 zero-token non-error row (excluded by requirePositiveTokensOrError)
    for (let i = 30; i < 75; i++) {
      const callId = `call-${String(i).padStart(3, '0')}`;
      const ts = baseTs + Math.floor(i / 4) * 5000;
      const isZeroToken = i === 55;
      const isInFlight = i === 42 || i === 60;
      hotEntries.push({
        key: callId,
        value: {
          callId,
          cascadeId: `cas-${i % 8}`,
          stepIndex: i % 5,
          sessionTitle: `Session ${i}`,
          modelKey: i % 3 === 0 ? 'claude-sonnet-4' : i % 3 === 1 ? 'gemini-2.5-pro' : 'gpt-4o',
          modelExactId: i % 3 === 0 ? 'claude-sonnet-4' : i % 3 === 1 ? 'gemini-2.5-pro' : 'gpt-4o',
          timestamp: ts,
          inputTokens: isZeroToken ? 0 : 1200 + i * 10,
          cacheReadTokens: isZeroToken ? 0 : 300,
          outputTokens: isZeroToken ? 0 : 200,
          isPriced: true,
          costUSD: isZeroToken ? 0 : 0.02 + (i % 5) * 0.01,
          cacheSavingsUSD: isZeroToken ? 0 : 0.002,
          durationSec: 1.5,
          status: isInFlight ? 'streaming' : 'completed',
          isInFlight,
          source: i % 5 === 0 ? 'cli' : 'desktop',
          accountScopeKey: i % 2 === 0 ? 'acct-alpha' : 'acct-beta'
        }
      });
    }

    const coldSeedPath = path.join(dir, 'cold-seed.json');
    assert.equal(
      storage.upsertSqliteLedgerCallsSync(coldSeedPath, {
        version: '1.0.0',
        updatedAt: new Date(baseTs).toISOString(),
        upserts: coldEntries
      }).ok,
      true
    );
    fs.renameSync(
      storage.getPricingLedgerSqlitePath(coldSeedPath),
      storage.getPricingLedgerColdArchivePath(ledgerPath)
    );
    assert.equal(
      storage.upsertSqliteLedgerCallsSync(ledgerPath, {
        version: '1.0.0',
        updatedAt: new Date(baseTs + 300000).toISOString(),
        upserts: hotEntries
      }).ok,
      true
    );

    // Seed annotations: explicit positive on cold, explicit negative on hot, unbound positive on a step
    // where another call has an explicit negative override.
    assert.equal(
      annotations.upsertRequestAnnotation(
        { callKey: 'call-005', cascadeId: 'cas-5', stepIndex: 0, scoreBoolean: true },
        { ledgerJsonPath: ledgerPath }
      ).ok,
      true
    );
    assert.equal(
      annotations.upsertRequestAnnotation(
        { callKey: 'call-044', cascadeId: 'cas-4', stepIndex: 4, scoreBoolean: false },
        { ledgerJsonPath: ledgerPath }
      ).ok,
      true
    );
    // Unbound step annotation on (cas-4, step 4) positive -> call-044 must stay negative via explicit callKey!
    assert.equal(
      annotations.upsertRequestAnnotation(
        { callKey: '', cascadeId: 'cas-4', stepIndex: 4, scoreBoolean: true },
        { ledgerJsonPath: ledgerPath }
      ).ok,
      true
    );

    const annIndex = annotations.loadAnnotationsIndexSync(ledgerPath);
    const mergedHotOverCold = [
      ...hotEntries,
      ...coldEntries.filter((c) => !hotEntries.some((h) => h.key === c.key))
    ];

    const assertParity = (datasetEntries, query) => {
      const expected = runReferenceLedgerQueryOracle(datasetEntries, query, annIndex);
      const actual = storage.querySqliteLedgerPageSync(ledgerPath, query);
      assert.equal(actual.ok, true);
      assert.deepEqual(
        {
          records: actual.records,
          totalCount: actual.totalCount,
          hasMore: actual.hasMore,
          availableModels: actual.availableModels,
          summary: actual.summary
        },
        expected,
        `Parity mismatch for query ${JSON.stringify(query)}`
      );
    };

    // Run each query twice to verify both cold-cache and warm-cache (indexed cursor) paths!
    const queries = [
      { offset: 0, limit: 12, sortBy: 'time_desc' },
      { offset: 12, limit: 12, sortBy: 'time_desc' },
      { offset: 60, limit: 20, sortBy: 'time_desc' },
      { offset: 0, limit: 12, sortBy: 'time_asc' },
      { offset: 12, limit: 12, sortBy: 'time_asc' },
      { offset: 0, limit: 10, sortBy: 'time_desc', accountScopeKey: 'acct-alpha' },
      { offset: 10, limit: 10, sortBy: 'time_asc', accountScopeKey: 'acct-beta' },
      { offset: 0, limit: 10, sortBy: 'time_desc', source: 'cli' },
      {
        offset: 0,
        limit: 10,
        sortBy: 'time_desc',
        startMs: baseTs + 20000,
        endMs: baseTs + 80000
      },
      { offset: 0, limit: 10, sortBy: 'time_desc', annotationFilter: 'annotated' },
      { offset: 0, limit: 10, sortBy: 'time_desc', annotationFilter: 'positive' },
      { offset: 0, limit: 10, sortBy: 'time_desc', annotationFilter: 'negative' },
      { offset: 0, limit: 10, sortBy: 'cost_desc', annotationFilter: 'annotated', minTokens: 1000 },
      { offset: 999, limit: 10, sortBy: 'time_desc' }
    ];

    for (const q of queries) {
      assertParity(mergedHotOverCold, q);
      assertParity(mergedHotOverCold, q);
    }

    // Hot-only and cold-only parity
    assertParity(hotEntries, {
      offset: 0,
      limit: 15,
      sortBy: 'time_desc',
      includeColdArchive: false
    });
    assertParity(hotEntries, {
      offset: 15,
      limit: 15,
      sortBy: 'time_desc',
      includeColdArchive: false
    });
    assertParity(coldEntries, { offset: 0, limit: 15, sortBy: 'time_desc', includeHot: false });
    assertParity(coldEntries, { offset: 15, limit: 15, sortBy: 'time_desc', includeHot: false });

    // Cache invalidation after ledger write
    const newCall = {
      callId: 'call-999-new',
      cascadeId: 'cas-new',
      stepIndex: 0,
      sessionTitle: 'Brand new call',
      modelKey: 'o3-mini',
      modelExactId: 'o3-mini',
      timestamp: baseTs + 900000,
      inputTokens: 500,
      cacheReadTokens: 0,
      outputTokens: 100,
      isPriced: true,
      costUSD: 0.05,
      cacheSavingsUSD: 0,
      durationSec: 1.0,
      status: 'completed',
      source: 'desktop',
      accountScopeKey: 'acct-alpha'
    };
    assert.equal(
      storage.upsertSqliteLedgerCallsSync(ledgerPath, {
        version: '1.0.0',
        updatedAt: new Date(baseTs + 900000).toISOString(),
        upserts: [{ key: newCall.callId, value: newCall }]
      }).ok,
      true
    );
    const afterWrite = storage.querySqliteLedgerPageSync(ledgerPath, {
      offset: 0,
      limit: 5,
      sortBy: 'time_desc'
    });
    assert.equal(afterWrite.totalCount, 75);
    assert.ok(afterWrite.availableModels.includes('o3-mini'));
    assert.ok(afterWrite.records.some((r) => r.callId === 'call-999-new'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: indexed SQL pagination uses idx_calls_ts/idx_calls_account_lower_ts with bounded scans and annotation-first uses <5 queries', () => {
  const { DatabaseSync } = require('node:sqlite');
  const annotations = require('../lib/meter-annotations');
  const { dir, ledgerPath } = makeTempLedgerPath();
  try {
    const baseTs = Date.UTC(2026, 7, 1, 0, 0, 0);
    const coldUpserts = [];
    const hotUpserts = [];
    for (let i = 0; i < 650; i++) {
      const callId = `reg-call-${String(i).padStart(4, '0')}`;
      coldUpserts.push({
        key: callId,
        value: {
          callId,
          cascadeId: `cas-${i}`,
          stepIndex: 0,
          modelKey: i % 2 === 0 ? 'claude-sonnet-4' : 'gemini-2.5-pro',
          modelExactId: i % 2 === 0 ? 'claude-sonnet-4' : 'gemini-2.5-pro',
          timestamp: baseTs + i * 1000,
          inputTokens: 1000,
          cacheReadTokens: 200,
          outputTokens: 100,
          isPriced: true,
          costUSD: 0.01,
          durationSec: 1.0,
          status: 'completed',
          source: 'desktop',
          accountScopeKey: i % 2 === 0 ? 'acct-a' : 'acct-b'
        }
      });
    }
    for (let i = 550; i < 1200; i++) {
      const callId = `reg-call-${String(i).padStart(4, '0')}`;
      hotUpserts.push({
        key: callId,
        value: {
          callId,
          cascadeId: `cas-${i}`,
          stepIndex: 0,
          modelKey: i % 2 === 0 ? 'claude-sonnet-4' : 'gemini-2.5-pro',
          modelExactId: i % 2 === 0 ? 'claude-sonnet-4' : 'gemini-2.5-pro',
          timestamp: baseTs + i * 1000,
          inputTokens: 1000,
          cacheReadTokens: 200,
          outputTokens: 100,
          isPriced: true,
          costUSD: 0.01,
          durationSec: 1.0,
          status: 'completed',
          source: 'desktop',
          accountScopeKey: i % 2 === 0 ? 'acct-a' : 'acct-b'
        }
      });
    }

    const coldSeedPath = path.join(dir, 'cold-seed.json');
    assert.equal(
      storage.upsertSqliteLedgerCallsSync(coldSeedPath, {
        version: '1.0.0',
        updatedAt: new Date(baseTs).toISOString(),
        upserts: coldUpserts
      }).ok,
      true
    );
    fs.renameSync(
      storage.getPricingLedgerSqlitePath(coldSeedPath),
      storage.getPricingLedgerColdArchivePath(ledgerPath)
    );
    assert.equal(
      storage.upsertSqliteLedgerCallsSync(ledgerPath, {
        version: '1.0.0',
        updatedAt: new Date(baseTs + 1200000).toISOString(),
        upserts: hotUpserts
      }).ok,
      true
    );

    // Seed 20 annotated calls across hot and cold
    for (let a = 0; a < 20; a++) {
      const idx = a * 60;
      const callId = `reg-call-${String(idx).padStart(4, '0')}`;
      assert.equal(
        annotations.upsertRequestAnnotation(
          { callKey: callId, cascadeId: `cas-${idx}`, stepIndex: 0, scoreBoolean: a % 2 === 0 },
          { ledgerJsonPath: ledgerPath }
        ).ok,
        true
      );
    }

    const makeSpyDb = (log) =>
      class SpyDatabaseSync extends DatabaseSync {
        prepare(sql) {
          const stmt = super.prepare(sql);
          const isSelect = /^\s*(SELECT|WITH)\b/i.test(sql);
          for (const method of ['all', 'get', 'iterate']) {
            if (typeof stmt[method] !== 'function') continue;
            const orig = stmt[method].bind(stmt);
            stmt[method] = (...args) => {
              if (isSelect && !/sqlite_master|ledger_meta/i.test(sql)) {
                log.push(sql);
              }
              return orig(...args);
            };
          }
          return stmt;
        }
      };

    // 1. Warm default summary cache, then verify bounded scan & idx_calls_ts plan on page 2 and page 5
    storage.querySqliteLedgerPageSync(ledgerPath, { offset: 0, limit: 25, sortBy: 'time_desc' });
    const defaultSqls = [];
    const page2 = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { offset: 25, limit: 25, sortBy: 'time_desc' },
      { DatabaseSync: makeSpyDb(defaultSqls) }
    );
    assert.equal(page2.ok, true);
    assert.equal(page2.totalCount, 1200);
    assert.equal(page2.records.length, 25);
    assert.ok(
      page2.scanned <= 80,
      `Expected bounded scan (<=80) on indexed page 2 turn, got ${page2.scanned}`
    );

    const hotDb = new DatabaseSync(storage.getPricingLedgerSqlitePath(ledgerPath), {
      readOnly: true
    });
    try {
      const orderSql = defaultSqls.find((s) => /ORDER BY timestamp/i.test(s));
      assert.ok(orderSql, 'Expected ORDER BY timestamp indexed query');
      const planText = hotDb
        .prepare(`EXPLAIN QUERY PLAN ${orderSql}`)
        .all()
        .map((r) => r.detail)
        .join('\n');
      assert.match(planText, /USING INDEX idx_calls_ts/i);
      assert.doesNotMatch(planText, /USE TEMP B-TREE FOR ORDER BY/i);

      // 2. Warm account-scoped summary cache, then verify bounded scan & idx_calls_account_lower_ts plan
      storage.querySqliteLedgerPageSync(ledgerPath, {
        offset: 0,
        limit: 25,
        sortBy: 'time_desc',
        accountScopeKey: 'acct-a'
      });
      const acctSqls = [];
      const acctPage2 = storage.querySqliteLedgerPageSync(
        ledgerPath,
        { offset: 25, limit: 25, sortBy: 'time_desc', accountScopeKey: 'acct-a' },
        { DatabaseSync: makeSpyDb(acctSqls) }
      );
      assert.equal(acctPage2.ok, true);
      assert.equal(acctPage2.totalCount, 600);
      assert.ok(
        acctPage2.scanned <= 80,
        `Expected bounded scan (<=80) on account-scoped page turn, got ${acctPage2.scanned}`
      );
      const acctOrderSql = acctSqls.find((s) => /ORDER BY timestamp/i.test(s));
      assert.ok(acctOrderSql, 'Expected account-scoped ORDER BY timestamp indexed query');
      const acctPlanText = hotDb
        .prepare(`EXPLAIN QUERY PLAN ${acctOrderSql}`)
        .all()
        .map((r) => r.detail)
        .join('\n');
      assert.match(acctPlanText, /USING INDEX idx_calls_account_lower_ts/i);
      assert.doesNotMatch(acctPlanText, /USE TEMP B-TREE FOR ORDER BY/i);
    } finally {
      hotDb.close();
    }

    // 3. Annotation-first lookup: <5 SQL queries and bounded scanned rows
    const annSqls = [];
    const annRes = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { offset: 0, limit: 25, sortBy: 'time_desc', annotationFilter: 'annotated' },
      { DatabaseSync: makeSpyDb(annSqls) }
    );
    assert.equal(annRes.ok, true);
    assert.equal(annRes.totalCount, 20);
    assert.equal(annRes.records.length, 20);
    assert.ok(
      annSqls.length < 5,
      `Expected <5 SQL queries for annotationFilter, got ${annSqls.length}`
    );
    assert.ok(
      annRes.scanned <= 40,
      `Expected bounded scan (<=40) for 20 annotated rows, got ${annRes.scanned}`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: review fixes for NULL cursors, pricing invalidation, TOCTOU single-open, annotation callId/model folding, and mixed-case accountScopeKey', () => {
  const { DatabaseSync } = require('node:sqlite');
  const annotations = require('../lib/meter-annotations');
  const meterCore = require('../lib/meter-core');
  const { dir, ledgerPath } = makeTempLedgerPath();
  const prevCatalog = meterCore.getDynamicPricingCatalog();
  try {
    const baseTs = Date.UTC(2026, 6, 12, 10, 0, 0);

    // Seed cold archive with mixed-case account and a cold-only model that will be shadowed by hot
    const coldSeedPath = path.join(dir, 'cold-review.json');
    assert.equal(
      storage.upsertSqliteLedgerCallsSync(coldSeedPath, {
        version: '1.0.0',
        updatedAt: new Date(baseTs).toISOString(),
        upserts: [
          {
            key: 'shadowed-cold-key',
            value: {
              callId: 'shadowed-cold-key',
              modelExactId: 'stale-cold-only-model',
              modelKey: 'stale-cold-only-model',
              timestamp: baseTs + 1000,
              inputTokens: 500,
              outputTokens: 100,
              accountScopeKey: 'Alice@Example.com'
            }
          },
          {
            key: 'cold-mixed-key',
            value: {
              callId: 'cold-mixed-key',
              modelExactId: 'cold-surviving-model',
              modelKey: 'cold-surviving-model',
              timestamp: baseTs + 2000,
              inputTokens: 500,
              outputTokens: 100,
              accountScopeKey: 'Alice@Example.com'
            }
          }
        ]
      }).ok,
      true
    );
    fs.renameSync(
      storage.getPricingLedgerSqlitePath(coldSeedPath),
      storage.getPricingLedgerColdArchivePath(ledgerPath)
    );

    // Seed hot DB with:
    // - shadowed-cold-key updated to fresh-hot-model
    // - 45 NULL-timestamp rows (exceeding initial cursor batch size 32 to test NULL keyset continuation)
    // - 5 normal timestamped rows with mixed-case accountScopeKey
    // - 3 placeholder/null/empty model_exact_id rows with distinct payload models
    // - 1 row where SQLite call_key !== payload.callId
    const hotUpserts = [
      {
        key: 'shadowed-cold-key',
        value: {
          callId: 'shadowed-cold-key',
          modelExactId: 'fresh-hot-model',
          modelKey: 'fresh-hot-model',
          timestamp: baseTs + 3000,
          inputTokens: 500,
          outputTokens: 100,
          accountScopeKey: 'Alice@Example.com'
        }
      },
      {
        key: 'sqlite-pk-diff-1',
        value: {
          callId: 'payload-cid-diff-1',
          modelExactId: 'custom-price-model',
          modelKey: 'custom-price-model',
          timestamp: baseTs + 4000,
          inputTokens: 1_000_000,
          outputTokens: 0,
          accountScopeKey: 'Alice@Example.com'
        }
      },
      {
        key: 'placeholder-row-1',
        value: {
          callId: 'placeholder-row-1',
          modelExactId: 'MODEL_PLACEHOLDER_1',
          modelLabel: 'hidden-model-a',
          timestamp: baseTs + 5000,
          inputTokens: 200,
          outputTokens: 50,
          accountScopeKey: 'Alice@Example.com'
        }
      },
      {
        key: 'placeholder-row-2',
        value: {
          callId: 'placeholder-row-2',
          modelExactId: 'MODEL_PLACEHOLDER_1',
          modelLabel: 'hidden-model-b',
          timestamp: baseTs + 6000,
          inputTokens: 200,
          outputTokens: 50,
          accountScopeKey: 'Alice@Example.com'
        }
      },
      {
        key: 'empty-model-row-3',
        value: {
          callId: 'empty-model-row-3',
          modelExactId: '',
          modelLabel: 'hidden-model-c',
          timestamp: baseTs + 7000,
          inputTokens: 200,
          outputTokens: 50,
          accountScopeKey: 'Alice@Example.com'
        }
      }
    ];
    for (let i = 0; i < 45; i++) {
      const k = `null-ts-${String(i).padStart(2, '0')}`;
      hotUpserts.push({
        key: k,
        value: {
          callId: k,
          modelExactId: 'fresh-hot-model',
          modelKey: 'fresh-hot-model',
          inputTokens: 100,
          outputTokens: 50,
          accountScopeKey: 'Alice@Example.com'
        }
      });
    }
    assert.equal(
      storage.upsertSqliteLedgerCallsSync(ledgerPath, {
        version: '1.0.0',
        updatedAt: new Date(baseTs + 10000).toISOString(),
        upserts: hotUpserts
      }).ok,
      true
    );

    // Force SQLite timestamp = NULL on the 45 null-ts rows to exercise NULL cursor continuation
    const rwDb = new DatabaseSync(storage.getPricingLedgerSqlitePath(ledgerPath));
    try {
      rwDb.prepare("UPDATE calls SET timestamp = NULL WHERE call_key LIKE 'null-ts-%'").run();
      rwDb
        .prepare("UPDATE calls SET model_exact_id = NULL WHERE call_key = 'empty-model-row-3'")
        .run();
    } finally {
      rwDb.close();
    }

    // 1. Mixed-case accountScopeKey & NULL timestamp pagination across batch boundaries (DESC + ASC)
    const descPage1 = storage.querySqliteLedgerPageSync(ledgerPath, {
      offset: 0,
      limit: 10,
      sortBy: 'time_desc',
      accountScopeKey: 'alice@example.com'
    });
    assert.equal(descPage1.ok, true);
    assert.equal(descPage1.totalCount, 51);
    assert.equal(descPage1.records[0].callKey, 'empty-model-row-3');

    // Warm-cache indexed pagination deep into NULL rows (DESC)
    const descNullTail = storage.querySqliteLedgerPageSync(ledgerPath, {
      offset: 40,
      limit: 15,
      sortBy: 'time_desc',
      accountScopeKey: 'alice@example.com'
    });
    assert.equal(descNullTail.ok, true);
    assert.equal(descNullTail.totalCount, 51);
    assert.equal(descNullTail.records.length, 11);
    assert.equal(descNullTail.hasMore, false);
    assert.ok(descNullTail.records.every((r) => String(r.callKey).startsWith('null-ts-')));

    // Warm-cache indexed pagination starting at NULL rows and continuing into non-NULL rows (ASC)
    const ascAll = [];
    for (let off = 0; off < 51; off += 12) {
      const p = storage.querySqliteLedgerPageSync(ledgerPath, {
        offset: off,
        limit: 12,
        sortBy: 'time_asc',
        accountScopeKey: 'alice@example.com'
      });
      assert.equal(p.ok, true);
      assert.equal(p.totalCount, 51);
      ascAll.push(...p.records.map((r) => r.callKey));
    }
    assert.equal(ascAll.length, 51);
    assert.equal(new Set(ascAll).size, 51);
    assert.equal(ascAll[50], 'empty-model-row-3');

    // 2. Pricing catalog update invalidates LRU summary cache without options.calculateCost
    meterCore.setCustomPricingCatalog({
      'custom-price-model': { inputPerMillion: 10, outputPerMillion: 20, cacheReadPerMillion: 1 }
    });
    const priceWarm1 = storage.querySqliteLedgerPageSync(ledgerPath, {
      offset: 0,
      limit: 10,
      sortBy: 'time_desc',
      accountScopeKey: 'alice@example.com'
    });
    assert.equal(priceWarm1.ok, true);
    assert.ok(
      priceWarm1.summary.totalCostUsd >= 10,
      `Expected >= $10 with custom pricing, got ${priceWarm1.summary.totalCostUsd}`
    );

    meterCore.setCustomPricingCatalog({
      'custom-price-model': { inputPerMillion: 25, outputPerMillion: 50, cacheReadPerMillion: 2 }
    });
    const priceAfterUpdate = storage.querySqliteLedgerPageSync(ledgerPath, {
      offset: 0,
      limit: 10,
      sortBy: 'time_desc',
      accountScopeKey: 'alice@example.com'
    });
    assert.equal(priceAfterUpdate.ok, true);
    assert.ok(
      priceAfterUpdate.summary.totalCostUsd >= 25,
      `Expected >= $25 after pricing update, got ${priceAfterUpdate.summary.totalCostUsd}`
    );

    // 3. Single-open on cache miss (1 hot + 1 cold = 2 opens, no PRAGMA data_version) & TOCTOU safety
    let openCount = 0;
    let sawDataVersionPragma = false;
    let concurrentWriteDone = false;
    class CountingToctouDb extends DatabaseSync {
      constructor(...args) {
        super(...args);
        openCount += 1;
      }
      prepare(sql) {
        if (/PRAGMA\s+data_version/i.test(sql)) sawDataVersionPragma = true;
        const stmt = super.prepare(sql);
        if (!concurrentWriteDone && /SELECT call_key, timestamp, payload FROM calls/i.test(sql)) {
          for (const m of ['iterate', 'all']) {
            if (typeof stmt[m] !== 'function') continue;
            const orig = stmt[m].bind(stmt);
            stmt[m] = (...a) => {
              const res = orig(...a);
              if (!concurrentWriteDone) {
                concurrentWriteDone = true;
                storage.upsertSqliteLedgerCallsSync(ledgerPath, {
                  version: '1.0.0',
                  updatedAt: new Date(baseTs + 20000).toISOString(),
                  upserts: [
                    {
                      key: 'concurrent-write-call',
                      value: {
                        callId: 'concurrent-write-call',
                        modelExactId: 'fresh-hot-model',
                        modelKey: 'fresh-hot-model',
                        timestamp: baseTs + 9000,
                        inputTokens: 300,
                        outputTokens: 50,
                        accountScopeKey: 'Alice@Example.com'
                      }
                    }
                  ]
                });
              }
              return res;
            };
          }
        }
        return stmt;
      }
    }
    const missWithConcurrentWrite = storage.querySqliteLedgerPageSync(
      ledgerPath,
      { offset: 0, limit: 10, sortBy: 'time_desc', source: 'desktop' },
      { DatabaseSync: CountingToctouDb }
    );
    assert.equal(missWithConcurrentWrite.ok, true);
    assert.equal(openCount, 2, `Expected exactly 2 DB opens on cache miss, got ${openCount}`);
    assert.equal(sawDataVersionPragma, false, 'Expected no PRAGMA data_version on fresh handles');
    assert.equal(missWithConcurrentWrite.totalCount, 51);

    // Subsequent query must NOT serve the pre-write snapshot (TOCTOU prevented)
    const afterConcurrentWrite = storage.querySqliteLedgerPageSync(ledgerPath, {
      offset: 0,
      limit: 10,
      sortBy: 'time_desc',
      source: 'desktop'
    });
    assert.equal(afterConcurrentWrite.ok, true);
    assert.equal(afterConcurrentWrite.totalCount, 52);
    assert.equal(afterConcurrentWrite.records[0].callKey, 'concurrent-write-call');

    // 4. Annotation-first payload.callId fallback & model sampling without folding or cold-shadow leak
    assert.equal(
      annotations.upsertRequestAnnotation(
        { callKey: 'payload-cid-diff-1', scoreBoolean: true },
        { ledgerJsonPath: ledgerPath }
      ).ok,
      true
    );
    const annRes = storage.querySqliteLedgerPageSync(ledgerPath, {
      offset: 0,
      limit: 20,
      sortBy: 'time_desc',
      annotationFilter: 'annotated'
    });
    assert.equal(annRes.ok, true);
    assert.equal(annRes.totalCount, 1);
    assert.equal(annRes.records[0].callKey, 'sqlite-pk-diff-1');
    assert.equal(annRes.records[0].callId, 'payload-cid-diff-1');
    assert.ok(annRes.availableModels.includes('hidden-model-a'));
    assert.ok(annRes.availableModels.includes('hidden-model-b'));
    assert.ok(annRes.availableModels.includes('hidden-model-c'));
    assert.ok(annRes.availableModels.includes('cold-surviving-model'));
    assert.ok(annRes.availableModels.includes('fresh-hot-model'));
    assert.ok(
      !annRes.availableModels.includes('stale-cold-only-model'),
      `Expected shadowed cold model to be excluded, got ${JSON.stringify(annRes.availableModels)}`
    );

    // 5. Legacy row with SQLite timestamp=NULL but positive payload timestamp inside date range
    const legacyDb = new DatabaseSync(storage.getPricingLedgerSqlitePath(ledgerPath));
    try {
      legacyDb
        .prepare("UPDATE calls SET timestamp = NULL WHERE call_key = 'concurrent-write-call'")
        .run();
    } finally {
      legacyDb.close();
    }
    const rangeQuery = {
      offset: 0,
      limit: 10,
      sortBy: 'time_desc',
      startMs: baseTs + 8000,
      endMs: baseTs + 10000
    };
    const rangeP1 = storage.querySqliteLedgerPageSync(ledgerPath, rangeQuery);
    const rangeP2 = storage.querySqliteLedgerPageSync(ledgerPath, rangeQuery);
    assert.equal(rangeP1.totalCount, 1);
    assert.equal(rangeP1.records[0].callKey, 'concurrent-write-call');
    assert.equal(rangeP2.totalCount, 1);
    assert.equal(rangeP2.records[0].callKey, 'concurrent-write-call');
  } finally {
    meterCore.setCustomPricingCatalog(prevCatalog?.customModels || {});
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
