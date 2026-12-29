'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  withPricingDatabaseSync,
  upsertSqliteLedgerCallsSync,
  getPricingLedgerSqlitePath
} = require('../lib/meter-storage');
const {
  DEFAULT_RUBRIC_KEY,
  MAX_NOTE_LENGTH,
  listAnnotationConfigs,
  upsertAnnotationConfig,
  upsertRequestAnnotation,
  deleteRequestAnnotation,
  listRequestAnnotations,
  loadAnnotationsIndexSync,
  submitHttpRequestScores
} = require('../lib/meter-annotations');
const { LEDGER_CSV_COLUMNS, exportLedgerContentAsync } = require('../lib/meter-ledger-export');
const { resolveNormalizedLedgerTokens } = require('../lib/meter-metrics-spec');
const { createLiveRequestHandler } = require('../lib/live-host');
const requestsTable = require('../src/renderer/requests-table');
const core = require('../lib/meter-core');

function parseCsvRows(csvText) {
  const text = csvText.startsWith('\uFEFF') ? csvText.slice(1) : csvText;
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function seedSqliteLedger(ledgerJsonPath, callsArray) {
  const upserts = callsArray.map((call) => ({ key: call.callId, value: call }));
  const res = upsertSqliteLedgerCallsSync(ledgerJsonPath, {
    version: '1.0.0',
    updatedAt: new Date().toISOString(),
    upserts
  });
  assert.equal(res.ok, true, 'SQLite ledger seed should succeed');
  assert.equal(res.upserted, callsArray.length);
}

function stripAnnotationTablesToSimulateLegacyDb(sqlitePath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('DROP TABLE IF EXISTS request_annotations; DROP TABLE IF EXISTS annotation_configs;');
  } finally {
    db.close();
  }
}

function createMockDom() {
  class MockClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    add(...cls) {
      cls.forEach((c) => c && this.set.add(c));
      this.sync();
    }
    remove(...cls) {
      cls.forEach((c) => this.set.delete(c));
      this.sync();
    }
    toggle(c, force) {
      if (force === true) this.set.add(c);
      else if (force === false) this.set.delete(c);
      else if (this.set.has(c)) this.set.delete(c);
      else this.set.add(c);
      this.sync();
      return this.set.has(c);
    }
    contains(c) {
      return this.set.has(c);
    }
    sync() {
      this.el._className = Array.from(this.set).join(' ');
    }
    setFromString(s) {
      this.set = new Set(
        String(s || '')
          .split(/\s+/)
          .filter(Boolean)
      );
      this.el._className = Array.from(this.set).join(' ');
    }
  }

  class MockNode {
    constructor(tag, doc, nodeType = 1) {
      this.tagName = String(tag || '').toUpperCase();
      this.nodeType = nodeType;
      this.ownerDocument = doc;
      this.parentElement = null;
      this.parentNode = null;
      this.children = [];
      this.attrs = new Map();
      this.listeners = new Map();
      this.style = {
        setProperty() {},
        removeProperty() {},
        getPropertyValue() {
          return '';
        }
      };
      this._className = '';
      this.classList = new MockClassList(this);
      this._textContent = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.title = '';
      this.isConnected = true;
      this.scrollTop = 0;
      this.scrollHeight = 1000;
      this.clientHeight = 500;
      this.clientWidth = 1200;
      this.shadowRoot = null;
      this.host = null;
    }
    get childNodes() {
      return this.children;
    }
    get id() {
      return this.attrs.get('id') || '';
    }
    set id(v) {
      this.attrs.set('id', String(v || ''));
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this.classList.setFromString(v);
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = v == null ? '' : String(v);
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get lastElementChild() {
      return this.children[this.children.length - 1] || null;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    attachShadow() {
      const sh = new MockNode('#shadow-root', this.ownerDocument, 11);
      sh.host = this;
      this.shadowRoot = sh;
      return sh;
    }
    getRootNode() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur;
    }
    getBoundingClientRect() {
      return { width: this.clientWidth, height: this.clientHeight, top: 0, left: 0 };
    }
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11 && !child.host) {
        for (const ch of child.children.slice()) this.appendChild(ch);
        child.children = [];
        return child;
      }
      if (child.parentNode && child.parentNode !== this) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      child.parentElement = this.nodeType === 1 ? this : null;
      this.children.push(child);
      return child;
    }
    append(...kids) {
      for (const k of kids) this.appendChild(k);
    }
    replaceChildren(...kids) {
      this.children = [];
      for (const k of kids) this.appendChild(k);
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      newNode.parentNode = this;
      newNode.parentElement = this.nodeType === 1 ? this : null;
      this.children.splice(idx, 0, newNode);
      return newNode;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
        child.parentElement = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    dispatchEvent(ev) {
      const eventObj = Object.assign(
        {
          target: this,
          currentTarget: this,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            this._stopped = true;
          }
        },
        ev
      );
      let cur = this;
      while (cur) {
        eventObj.currentTarget = cur;
        const arr = cur.listeners.get(eventObj.type) || [];
        for (const fn of arr.slice()) fn(eventObj);
        if (eventObj._stopped || !eventObj.bubbles) break;
        cur = cur.parentNode;
      }
      return !eventObj.defaultPrevented;
    }
    click() {
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {}
    cloneNode(deep) {
      const copy = new MockNode(this.tagName, this.ownerDocument, this.nodeType);
      copy.className = this.className;
      copy._textContent = this._textContent;
      copy.title = this.title;
      copy.value = this.value;
      for (const [k, v] of this.attrs) copy.attrs.set(k, v);
      if (deep) {
        for (const ch of this.children) {
          copy.appendChild(ch && ch.cloneNode ? ch.cloneNode(true) : ch);
        }
      }
      return copy;
    }
    matches(sel) {
      if (!sel) return false;
      return sel.split(',').some((part) => {
        const s = part.trim();
        if (!s) return false;
        const attrMatch = s.match(/^([a-zA-Z0-9_-]*)\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attrMatch) {
          const [, tag, attr, val] = attrMatch;
          if (tag && this.tagName !== tag.toUpperCase()) return false;
          if (!this.attrs.has(attr)) return false;
          return val === undefined ? true : this.attrs.get(attr) === val;
        }
        if (s.startsWith('.')) {
          const classes = s.slice(1).split('.').filter(Boolean);
          return classes.every((c) => this.classList.contains(c));
        }
        if (s.startsWith('#')) return this.id === s.slice(1);
        return this.tagName === s.toUpperCase();
      });
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (ch.nodeType === 1) {
            if (ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const winListeners = new Map();
  const win = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const arr = winListeners.get(ev.type) || [];
      for (const fn of arr.slice()) fn(ev);
      return true;
    },
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id)
  };

  const doc = new MockNode('#document', null, 9);
  doc.ownerDocument = doc;
  doc.defaultView = win;
  doc.head = new MockNode('head', doc);
  doc.body = new MockNode('body', doc);
  doc.appendChild(doc.head);
  doc.appendChild(doc.body);
  doc.createElement = (tag) => new MockNode(tag, doc, 1);
  doc.createElementNS = (_ns, tag) => new MockNode(tag, doc, 1);
  doc.createDocumentFragment = () => new MockNode('#fragment', doc, 11);
  doc.createTextNode = (txt) => {
    const n = new MockNode('#text', doc, 3);
    n._textContent = String(txt ?? '');
    return n;
  };
  doc.getElementById = (id) => doc.querySelector(`#${id}`);
  return { doc, win };
}

test('1. Existing SQLite ledger auto-migrates annotation tables, seeds user_feedback, and preserves calls untouched', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-migrate-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const sqlitePath = getPricingLedgerSqlitePath(ledgerJsonPath);

    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'legacy-call-1',
        cascadeId: 'Cascade-Alpha-01',
        stepIndex: 2,
        model: 'claude-sonnet-4-5',
        inputTokens: 1200,
        outputTokens: 300,
        timestamp: Date.UTC(2026, 9, 1, 10, 0, 0)
      }
    ]);
    stripAnnotationTablesToSimulateLegacyDb(sqlitePath);

    const res = withPricingDatabaseSync(ledgerJsonPath, false, (db) => {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((r) => r.name);
      const callRow = db
        .prepare('SELECT call_key, cascade_id_lower, payload FROM calls WHERE call_key = ?')
        .get('legacy-call-1');
      const rubric = db
        .prepare(
          'SELECT config_key, name, kind, is_builtin FROM annotation_configs WHERE config_key = ?'
        )
        .get(DEFAULT_RUBRIC_KEY);
      return { tables, callRow, rubric };
    });

    assert.ok(res.tables.includes('annotation_configs'), 'annotation_configs table must exist');
    assert.ok(res.tables.includes('request_annotations'), 'request_annotations table must exist');
    assert.equal(res.callRow.call_key, 'legacy-call-1');
    assert.equal(res.callRow.cascade_id_lower, 'cascade-alpha-01');
    assert.equal(JSON.parse(res.callRow.payload).inputTokens, 1200);
    assert.equal(res.rubric.config_key, DEFAULT_RUBRIC_KEY);
    assert.equal(res.rubric.is_builtin, 1);

    // Calling listAnnotationConfigs on the migrated DB returns the built-in rubric idempotently
    const cfgRes = listAnnotationConfigs({ ledgerJsonPath });
    assert.equal(cfgRes.ok, true);
    assert.ok(cfgRes.configs.some((c) => c.configKey === DEFAULT_RUBRIC_KEY && c.isBuiltin));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. Annotation CRUD, 4000-char note bound, call_key <-> (cascade_id, step_index) cross-linking, and persistence across reopen', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-crud-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');

    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'call-step-7',
        cascadeId: 'Sess-Cross-Link',
        stepIndex: 7,
        model: 'claude-sonnet-4-5',
        inputTokens: 500,
        outputTokens: 150,
        timestamp: Date.UTC(2026, 9, 2, 12, 0, 0)
      }
    ]);

    // Save custom rubric
    const rubricRes = upsertAnnotationConfig(
      {
        configKey: 'hallucination_audit',
        name: 'Hallucination Audit',
        kind: 'boolean',
        description: 'Marks unsupported claims'
      },
      { ledgerJsonPath }
    );
    assert.equal(rubricRes.ok, true);
    assert.equal(rubricRes.config.configKey, 'hallucination_audit');

    // Upsert annotation using only (cascadeId, stepIndex) -> auto-resolves call_key from calls table
    const oversizedNote = 'A'.repeat(MAX_NOTE_LENGTH + 250) + '\0trailing';
    const saved = upsertRequestAnnotation(
      {
        cascadeId: 'SESS-CROSS-LINK',
        stepIndex: 7,
        scoreBoolean: false,
        scoreNumeric: 2,
        labels: ['hallucination', 'slow', 'HALLUCINATION'],
        note: oversizedNote
      },
      { ledgerJsonPath }
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.annotation.callKey, 'call-step-7', 'must resolve call_key from calls table');
    assert.equal(saved.annotation.cascadeIdLower, 'sess-cross-link');
    assert.equal(saved.annotation.stepIndex, 7);
    assert.equal(
      saved.annotation.note.length,
      MAX_NOTE_LENGTH,
      'note must be bounded to 4000 chars'
    );
    assert.ok(!saved.annotation.note.includes('\0'), 'NUL bytes must be stripped');
    assert.deepEqual(saved.annotation.labels, ['hallucination', 'slow']);

    // Query by callKey -> finds annotation written via (cascadeId, stepIndex)
    const byCall = listRequestAnnotations({ callKey: 'call-step-7' }, { ledgerJsonPath });
    assert.equal(byCall.ok, true);
    assert.equal(byCall.count, 1);
    assert.equal(byCall.byCallKey['call-step-7'].sentiment, 'negative');
    assert.equal(byCall.byCallKey['call-step-7'].numericValue, 2);

    // Update same annotation to positive
    const updated = upsertRequestAnnotation(
      {
        callKey: 'call-step-7',
        scoreBoolean: true,
        scoreNumeric: 5,
        labels: ['helpful'],
        note: 'Verified after fix'
      },
      { ledgerJsonPath }
    );
    assert.equal(updated.ok, true);
    assert.equal(
      updated.annotation.annotationId,
      saved.annotation.annotationId,
      'upsert should update existing row'
    );
    assert.equal(updated.annotation.booleanValue, true);
    assert.equal(updated.annotation.numericValue, 5);
    assert.equal(updated.annotation.note, 'Verified after fix');

    // Re-query by (cascadeId, stepIndex) -> reflects update
    const byStep = listRequestAnnotations(
      { cascadeId: 'sess-cross-link', stepIndex: 7 },
      { ledgerJsonPath }
    );
    assert.equal(byStep.count, 1);
    assert.equal(byStep.byCascadeStep['sess-cross-link#7'].sentiment, 'positive');

    // Delete and verify persistence
    const delRes = deleteRequestAnnotation({ callKey: 'call-step-7' }, { ledgerJsonPath });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, 1);

    const afterDel = listRequestAnnotations({ callKey: 'call-step-7' }, { ledgerJsonPath });
    assert.equal(afterDel.count, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. Ledger CSV and JSON export includes annotation fields, supports annotationFilter, and neutralizes CSV formula injection', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-export-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');

    const seedCalls = [
      {
        callId: 'exp-pos',
        cascadeId: 'sess-exp',
        stepIndex: 1,
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 1000,
        cacheReadTokens: 400,
        cacheCreationInputTokens: 100,
        inputIncludesCache: true,
        outputTokens: 200,
        timestamp: Date.UTC(2026, 9, 3, 10, 0, 0)
      },
      {
        callId: 'exp-neg',
        cascadeId: 'sess-exp',
        stepIndex: 2,
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 800,
        cacheReadTokens: 200,
        cacheWriteTokens: 50,
        inputIncludesCacheWrite: true,
        outputTokens: 150,
        timestamp: Date.UTC(2026, 9, 3, 10, 1, 0)
      },
      {
        callId: 'exp-none',
        cascadeId: 'sess-exp',
        stepIndex: 3,
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 1000,
        outputTokens: 200,
        timestamp: Date.UTC(2026, 9, 3, 10, 2, 0)
      }
    ];
    const expectedTokPos = resolveNormalizedLedgerTokens(seedCalls[0]);
    const expectedTokNeg = resolveNormalizedLedgerTokens(seedCalls[1]);
    const expectedTokNone = resolveNormalizedLedgerTokens(seedCalls[2]);

    seedSqliteLedger(ledgerJsonPath, seedCalls);

    upsertRequestAnnotation(
      {
        callKey: 'exp-pos',
        scoreBoolean: true,
        scoreNumeric: 5,
        labels: ['=HYPERLINK("http://evil")', 'helpful'],
        note: '=CMD("calc")'
      },
      { ledgerJsonPath }
    );
    upsertRequestAnnotation(
      {
        callKey: 'exp-neg',
        scoreBoolean: false,
        scoreNumeric: 1,
        labels: ['hallucination'],
        note: '@SUM(A1:A2)'
      },
      { ledgerJsonPath }
    );

    const csvAll = await exportLedgerContentAsync(
      { format: 'csv', annotationFilter: 'all' },
      { ledgerJsonPath }
    );
    assert.equal(csvAll.ok, true);
    assert.equal(csvAll.count, 3);
    assert.equal(
      csvAll.summary.totalTokens,
      expectedTokPos.totalTokens + expectedTokNeg.totalTokens + expectedTokNone.totalTokens,
      'unfiltered export totalTokens must match shared metrics-spec normalization'
    );
    const rows = parseCsvRows(csvAll.content);
    assert.deepEqual(rows[0], [...LEDGER_CSV_COLUMNS]);
    const idxScore = rows[0].indexOf('annotationScore');
    const idxSent = rows[0].indexOf('annotationSentiment');
    const idxLabels = rows[0].indexOf('annotationLabels');
    const idxNote = rows[0].indexOf('annotationNote');
    const idxCallId = rows[0].indexOf('callId');
    assert.ok(idxScore >= 0 && idxSent >= 0 && idxLabels >= 0 && idxNote >= 0);

    const posRow = rows.find((r) => r[idxCallId] === 'exp-pos');
    assert.ok(posRow);
    assert.equal(posRow[idxSent], 'positive');
    assert.ok(posRow[idxLabels].startsWith("'="), 'formula-prefixed label must be neutralized');
    assert.equal(posRow[idxNote], '\'=CMD("calc")', 'formula-prefixed note must be neutralized');

    const negRow = rows.find((r) => r[idxCallId] === 'exp-neg');
    assert.ok(negRow);
    assert.equal(negRow[idxSent], 'negative');
    assert.equal(negRow[idxNote], "'@SUM(A1:A2)", '@-prefixed note must be neutralized');

    // annotationFilter = 'annotated' -> 2 rows
    const jsonAnnotated = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    assert.equal(jsonAnnotated.count, 2);
    const parsedAnnotated = JSON.parse(jsonAnnotated.content);
    assert.equal(parsedAnnotated.filters.annotationFilter, 'annotated');
    assert.equal(parsedAnnotated.records.length, 2);
    assert.equal(
      parsedAnnotated.summary.totalTokens,
      expectedTokPos.totalTokens + expectedTokNeg.totalTokens,
      'annotated export summary.totalTokens must match shared metrics-spec normalization'
    );

    // annotationFilter = 'positive' -> 1 row
    const jsonPos = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'positive' },
      { ledgerJsonPath }
    );
    assert.equal(jsonPos.count, 1);
    const parsedPos = JSON.parse(jsonPos.content);
    assert.equal(parsedPos.records[0].callId, 'exp-pos');
    assert.equal(parsedPos.records[0].inputTokens, expectedTokPos.netUncachedInput);
    assert.equal(parsedPos.records[0].cacheReadTokens, expectedTokPos.cacheRead);
    assert.equal(parsedPos.records[0].cacheWriteTokens, expectedTokPos.cacheWrite);
    assert.equal(parsedPos.records[0].outputTokens, expectedTokPos.outputTokens);
    assert.equal(parsedPos.summary.totalTokens, expectedTokPos.totalTokens);

    // annotationFilter = 'negative' -> 1 row
    const jsonNeg = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'negative' },
      { ledgerJsonPath }
    );
    assert.equal(jsonNeg.count, 1);
    const parsedNeg = JSON.parse(jsonNeg.content);
    assert.equal(parsedNeg.records[0].callId, 'exp-neg');
    assert.equal(parsedNeg.records[0].inputTokens, expectedTokNeg.netUncachedInput);
    assert.equal(parsedNeg.records[0].cacheReadTokens, expectedTokNeg.cacheRead);
    assert.equal(parsedNeg.records[0].cacheWriteTokens, expectedTokNeg.cacheWrite);
    assert.equal(parsedNeg.records[0].outputTokens, expectedTokNeg.outputTokens);
    assert.equal(parsedNeg.summary.totalTokens, expectedTokNeg.totalTokens);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Live-host HTTP API supports POST /v1/request/:callKey/score (loopback script without Origin) and /request-annotations with token guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-http-'));
  const prevAgDir = process.env.AG_DIR;
  let server = null;
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'http-call-42',
        cascadeId: 'sess-http',
        stepIndex: 4,
        model: 'claude-sonnet-4-5',
        timestamp: Date.UTC(2026, 9, 4, 9, 0, 0)
      }
    ]);
    process.env.AG_DIR = tmpDir;

    const secret = 'ann-http-secret-123';
    const origin = 'http://127.0.0.1:43219';
    const handler = createLiveRequestHandler({
      secret,
      getAllowedOrigins: () => new Set([origin])
    });
    server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    // Missing token -> 403
    const unauthRes = await fetch(`http://127.0.0.1:${port}/v1/request/http-call-42/score`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scores: { accuracy: 5 } })
    });
    assert.equal(unauthRes.status, 403);

    // Untrusted Origin -> 403
    const badOriginRes = await fetch(`http://127.0.0.1:${port}/v1/request/http-call-42/score`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example.com',
        'Content-Type': 'application/json',
        'X-AG-Context-Token': secret
      },
      body: JSON.stringify({ scores: { accuracy: 5 } })
    });
    assert.equal(badOriginRes.status, 403);

    // Valid token without Origin (Helicone-style local eval script) -> 200
    const scoreRes = await fetch(`http://127.0.0.1:${port}/v1/request/http-call-42/score`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AG-Context-Token': secret
      },
      body: JSON.stringify({
        scores: {
          user_feedback: true,
          quality_rating: 4,
          tag: 'accurate'
        },
        note: 'Automated eval passed'
      })
    });
    assert.equal(scoreRes.status, 200);
    const scoreJson = await scoreRes.json();
    assert.equal(scoreJson.ok, true);
    assert.equal(scoreJson.callKey, 'http-call-42');
    assert.equal(scoreJson.count, 3);

    // GET /request-annotations?callKey=http-call-42 -> returns stored scores
    const listRes = await fetch(
      `http://127.0.0.1:${port}/request-annotations?callKey=http-call-42`,
      {
        headers: {
          Origin: origin,
          'X-AG-Context-Token': secret
        }
      }
    );
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    assert.equal(listJson.count, 3);
    assert.equal(listJson.byCallKey['http-call-42'].sentiment, 'positive');
    assert.equal(listJson.byCallKey['http-call-42'].booleanValue, true);
    assert.equal(listJson.byCallKey['http-call-42'].numericValue, null);
    assert.equal(listJson.byCallKey['http-call-42'].scores.quality_rating, 4);
    assert.ok(listJson.byCallKey['http-call-42'].labels.includes('accurate'));
  } finally {
    if (prevAgDir === undefined) delete process.env.AG_DIR;
    else process.env.AG_DIR = prevAgDir;
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. Request Ledger UI: collapsed score badges, annotation filter updates rows & summary, inline editor saves & syncs with Execution Trace drawer', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-ui-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const now = Date.UTC(2026, 9, 5, 14, 0, 0);

    const records = [
      {
        callId: 'ui-call-1',
        cascadeId: 'sess-ui-1',
        stepIndex: 0,
        sessionTitle: 'Alpha Session',
        model: 'claude-sonnet-4-5',
        inputTokens: 1000,
        outputTokens: 300,
        totalTokens: 1300,
        durationSec: 1.2,
        outcomeStatus: 'final',
        timestamp: now
      },
      {
        callId: 'ui-call-2',
        cascadeId: 'sess-ui-1',
        stepIndex: 1,
        sessionTitle: 'Alpha Session',
        model: 'claude-sonnet-4-5',
        inputTokens: 2000,
        outputTokens: 500,
        totalTokens: 2500,
        durationSec: 2.0,
        outcomeStatus: 'final',
        timestamp: now - 1000
      },
      {
        callId: 'ui-call-3',
        cascadeId: 'sess-ui-2',
        stepIndex: 0,
        sessionTitle: 'Beta Session',
        model: 'claude-sonnet-4-5',
        inputTokens: 500,
        outputTokens: 100,
        totalTokens: 600,
        durationSec: 0.8,
        outcomeStatus: 'final',
        timestamp: now - 2000
      }
    ];
    seedSqliteLedger(ledgerJsonPath, records);

    // Pre-seed one negative annotation on ui-call-2
    upsertRequestAnnotation(
      {
        callKey: 'ui-call-2',
        cascadeId: 'sess-ui-1',
        stepIndex: 1,
        scoreBoolean: false,
        scoreNumeric: 2,
        labels: ['wrong_tool'],
        note: 'Picked grep instead of view_file'
      },
      { ledgerJsonPath }
    );

    const { dispatchRequestAnnotationsAction } = require('../lib/meter-annotations');
    const annotationsApi = {
      list: (q) =>
        dispatchRequestAnnotationsAction({ action: 'list', ...(q || {}) }, { ledgerJsonPath }),
      upsert: (ann) =>
        dispatchRequestAnnotationsAction({ action: 'upsert', annotation: ann }, { ledgerJsonPath }),
      delete: (q) =>
        dispatchRequestAnnotationsAction({ action: 'delete', ...(q || {}) }, { ledgerJsonPath })
    };

    const { doc, win } = createMockDom();
    const mount = doc.createElement('div');
    doc.body.appendChild(mount);

    let lastExportPayload = null;
    const initialList = listRequestAnnotations({}, { ledgerJsonPath });
    const tableCtrl = requestsTable.createRequestsTable(mount, {
      document: doc,
      window: win,
      initialWidth: 1200,
      getRecords: () => records,
      resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
      annotationsApi,
      initialAnnotations: initialList,
      onExport: async (payload) => {
        lastExportPayload = payload;
        return { ok: true, count: records.length };
      }
    });

    const tableRoot = tableCtrl.shadow;
    // Collapsed row for ui-call-2 should display a negative annotation badge
    const initialRows = tableRoot.querySelectorAll('.rt-row');
    assert.equal(initialRows.length, 3);
    const badged = tableRoot.querySelectorAll('.rt-ann-badge');
    assert.equal(badged.length, 1, 'only ui-call-2 should show collapsed badge initially');
    assert.ok(badged[0].classList.contains('is-neg'));

    // Filter by negative -> 1 visible row & summary reflects 1 request
    tableCtrl.setAnnotationFilter('negative');
    assert.equal(tableRoot.querySelectorAll('.rt-row').length, 1);
    const sumNeg = tableRoot.querySelector('.rt-summary');
    assert.ok(sumNeg.textContent.includes('1'), 'summary must reflect 1 filtered row');

    // Filter by positive -> 0 visible rows
    tableCtrl.setAnnotationFilter('positive');
    assert.equal(tableRoot.querySelectorAll('.rt-row').length, 0);

    // Filter back to all -> 3 visible rows
    tableCtrl.setAnnotationFilter('all');
    assert.equal(tableRoot.querySelectorAll('.rt-row').length, 3);

    // Mount Execution Trace in a VM context sharing the same window & annotationsApi
    const annControllerSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
      'utf8'
    );
    const traceSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
      'utf8'
    );
    const sandbox = {
      window: win,
      document: doc,
      CustomEvent: win.CustomEvent,
      console,
      Math,
      Date,
      JSON,
      Map,
      Set,
      Array,
      Object,
      Number,
      String,
      Promise,
      setTimeout,
      clearTimeout
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(annControllerSrc, sandbox);
    vm.runInNewContext(traceSrc, sandbox);

    const traceMount = doc.createElement('div');
    doc.body.appendChild(traceMount);
    const traceCtrl = sandbox.window.renderExecutionTraceInto(
      traceMount,
      {
        cascadeId: 'sess-ui-1',
        executionTrace: {
          totalSpanSec: 4,
          nodes: [
            {
              id: 'node-0',
              callId: 'ui-call-1',
              cascadeId: 'sess-ui-1',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: now,
              endMs: now + 1200,
              durationSec: 1.2,
              inputTokens: 1000,
              outputTokens: 300,
              status: 'ok',
              turnIndex: 1,
              stepIndex: 0
            },
            {
              id: 'node-1',
              callId: 'ui-call-2',
              cascadeId: 'sess-ui-1',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: now + 1500,
              endMs: now + 3500,
              durationSec: 2.0,
              inputTokens: 2000,
              outputTokens: 500,
              status: 'ok',
              turnIndex: 1,
              stepIndex: 1
            }
          ]
        }
      },
      {
        lang: 'en',
        active: true,
        annotationsApi,
        initialAnnotations: initialList
      }
    );

    // Open event drawer for node-0 (ui-call-1) and save a positive annotation from Execution Trace
    traceCtrl.openEventDrawer('node-0');
    const posBtn = traceMount.querySelector('[data-om-tl-ann-bool="true"]');
    const numBtn = traceMount.querySelector('[data-om-tl-ann-num="5"]');
    const noteEl = traceMount.querySelector('.om-tl-ann-note');
    const saveBtn = traceMount.querySelector('[data-om-tl-ann-save="true"]');
    assert.ok(posBtn && numBtn && noteEl && saveBtn, 'drawer annotation controls must render');

    posBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    numBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    noteEl.value = 'Great plan from trace drawer';
    noteEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await new Promise((r) => setTimeout(r, 40));

    // Verify SQLite persisted the annotation from Execution Trace
    const afterTraceSave = listRequestAnnotations({ callKey: 'ui-call-1' }, { ledgerJsonPath });
    assert.equal(afterTraceSave.count, 1);
    assert.equal(afterTraceSave.byCallKey['ui-call-1'].sentiment, 'positive');
    assert.equal(afterTraceSave.byCallKey['ui-call-1'].note, 'Great plan from trace drawer');

    // Verify Request Ledger automatically synced via ag:annotations-updated
    tableCtrl.setAnnotationFilter('positive');
    assert.equal(
      tableRoot.querySelectorAll('.rt-row').length,
      1,
      'annotation added in Execution Trace must immediately appear in Request Ledger'
    );
    const posBadge = tableRoot.querySelector('.rt-ann-badge');
    assert.ok(posBadge && posBadge.classList.contains('is-pos'));

    // Trigger export button -> onExport receives active annotationFilter='positive'
    const expBtn = tableRoot.querySelector('[data-rt-export="csv"]');
    assert.ok(expBtn);
    expBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(lastExportPayload.annotationFilter, 'positive');

    tableCtrl.destroy();
    traceCtrl.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. runtime-manifest registers meter-annotations.js and a staged runtime assembled from INSTALL_ADDITIONS / LIVE_RUNTIME_FILES loads and executes it', () => {
  const runtimeManifest = require('../lib/runtime-manifest');
  for (const listName of [
    'CORE_SHARED_RUNTIME_FILES',
    'INSTALL_ADDITIONS',
    'RESTORE_ADDITIONS',
    'LIVE_RUNTIME_FILES',
    'NATIVE_PLUGIN_FILES',
    'COMMON_FILES',
    'VSCODE_RUNTIME_FILES'
  ]) {
    assert.equal(
      runtimeManifest[listName].includes('meter-annotations.js'),
      true,
      `${listName} must include meter-annotations.js`
    );
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-staged-annotations-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-staged-annotations-data-'));
  const repoRoot = path.resolve(__dirname, '..');
  const libDir = path.join(repoRoot, 'lib');
  const resolveSource = (rel) => {
    const candidates = [path.join(repoRoot, rel), path.join(libDir, rel)];
    return candidates.find((p) => fs.existsSync(p)) || candidates[0];
  };

  try {
    // Stage a complete live runtime copy strictly from LIVE_RUNTIME_FILES (which is a superset of INSTALL_ADDITIONS)
    for (const rel of runtimeManifest.LIVE_RUNTIME_FILES) {
      const src = resolveSource(rel);
      const dest = path.join(stageDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }

    const stagedAnnotations = require(path.join(stageDir, 'meter-annotations.js'));
    const stagedExport = require(path.join(stageDir, 'meter-ledger-export.js'));
    const stagedLiveHost = require(path.join(stageDir, 'live-host.js'));

    assert.equal(typeof stagedAnnotations.listAnnotationConfigs, 'function');
    assert.equal(typeof stagedAnnotations.upsertRequestAnnotation, 'function');
    assert.equal(typeof stagedAnnotations.listRequestAnnotations, 'function');
    assert.equal(typeof stagedAnnotations.submitHttpRequestScores, 'function');
    assert.equal(typeof stagedAnnotations.dispatchRequestAnnotationsAction, 'function');
    assert.equal(typeof stagedExport.exportLedgerContentAsync, 'function');
    assert.equal(typeof stagedLiveHost.createLiveRequestHandler, 'function');

    // Verify staged meter-annotations.js can initialize SQLite schema and persist/read annotations
    const ledgerJsonPath = path.join(dataDir, 'staged-ledger.json');
    const cfgRes = stagedAnnotations.listAnnotationConfigs({ ledgerJsonPath });
    assert.equal(cfgRes.ok, true);
    assert.ok(cfgRes.configs.some((c) => c.configKey === DEFAULT_RUBRIC_KEY));

    const saveRes = stagedAnnotations.upsertRequestAnnotation(
      {
        callKey: 'staged-call-1',
        booleanValue: true,
        numericValue: 5,
        labels: ['accurate'],
        note: 'Verified from staged runtime'
      },
      { ledgerJsonPath }
    );
    assert.equal(saveRes.ok, true);

    const listRes = stagedAnnotations.listRequestAnnotations(
      { callKey: 'staged-call-1' },
      { ledgerJsonPath }
    );
    assert.equal(listRes.ok, true);
    assert.equal(listRes.count, 1);
    assert.equal(listRes.byCallKey['staged-call-1'].sentiment, 'positive');
    assert.equal(listRes.byCallKey['staged-call-1'].note, 'Verified from staged runtime');
  } finally {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(stageDir)) {
        delete require.cache[key];
      }
    }
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('7. Shared (cascadeId, stepIndex) across distinct call keys prioritizes exact call_key for saves, deletes, queries, and export', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-shared-step-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const sharedCascade = 'Sess-Shared-Step';
    const sharedStep = 5;

    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'reqA',
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 1000,
        outputTokens: 200,
        timestamp: Date.UTC(2026, 9, 6, 10, 0, 0)
      },
      {
        callId: 'reqB',
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 1100,
        outputTokens: 250,
        timestamp: Date.UTC(2026, 9, 6, 10, 1, 0)
      },
      {
        callId: 'reqC-unbound-step',
        cascadeId: 'Sess-Unbound-Only',
        stepIndex: 9,
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 500,
        outputTokens: 100,
        timestamp: Date.UTC(2026, 9, 6, 10, 2, 0)
      }
    ]);

    // Save note "first" for reqA, then "second" for reqB
    const saveA = upsertRequestAnnotation(
      {
        callKey: 'reqA',
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        scoreBoolean: true,
        scoreNumeric: 5,
        labels: ['helpful'],
        note: 'first'
      },
      { ledgerJsonPath }
    );
    const saveB = upsertRequestAnnotation(
      {
        callKey: 'reqB',
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        scoreBoolean: false,
        scoreNumeric: 2,
        labels: ['wrong_tool'],
        note: 'second'
      },
      { ledgerJsonPath }
    );

    assert.equal(saveA.ok, true);
    assert.equal(saveB.ok, true);
    assert.notEqual(
      saveA.annotation.annotationId,
      saveB.annotation.annotationId,
      'reqA and reqB must not reuse the same annotation ID'
    );
    assert.equal(saveA.annotation.callKey, 'reqA');
    assert.equal(saveB.annotation.callKey, 'reqB');
    assert.equal(saveA.summary.note, 'first');
    assert.equal(saveB.summary.note, 'second');

    // Direct and combined queries must isolate reqA and reqB
    const listA = listRequestAnnotations(
      { callKey: 'reqA', cascadeId: sharedCascade, stepIndex: sharedStep },
      { ledgerJsonPath }
    );
    const listB = listRequestAnnotations(
      { callKey: 'reqB', cascadeId: sharedCascade, stepIndex: sharedStep },
      { ledgerJsonPath }
    );
    assert.equal(listA.count, 1);
    assert.equal(listA.byCallKey.reqA.note, 'first');
    assert.equal(listB.count, 1);
    assert.equal(listB.byCallKey.reqB.note, 'second');

    // Export must show "first" for reqA and "second" for reqB
    const expBoth = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    assert.equal(expBoth.ok, true);
    assert.equal(expBoth.count, 2);
    const bothRecords = JSON.parse(expBoth.content).records;
    const recA = bothRecords.find((r) => r.callId === 'reqA');
    const recB = bothRecords.find((r) => r.callId === 'reqB');
    assert.ok(recA && recB);
    assert.equal(recA.annotationNote, 'first');
    assert.equal(recA.annotationSentiment, 'positive');
    assert.equal(recB.annotationNote, 'second');
    assert.equal(recB.annotationSentiment, 'negative');

    // Delete by reqA must delete ONLY reqA and leave reqB untouched
    const delA = deleteRequestAnnotation({ callKey: 'reqA' }, { ledgerJsonPath });
    assert.equal(delA.ok, true);
    assert.equal(delA.deleted, 1);

    // Deleting reqA again must not fall back to deleting reqB
    const delA2 = deleteRequestAnnotation({ callKey: 'reqA' }, { ledgerJsonPath });
    assert.equal(delA2.ok, true);
    assert.equal(delA2.deleted, 0);

    const afterDelA = listRequestAnnotations({ callKey: 'reqA' }, { ledgerJsonPath });
    const afterDelB = listRequestAnnotations({ callKey: 'reqB' }, { ledgerJsonPath });
    assert.equal(afterDelA.count, 0);
    assert.equal(afterDelB.count, 1);
    assert.equal(afterDelB.byCallKey.reqB.note, 'second');

    // Export after deleting reqA must NOT fall back to reqB's annotation for reqA
    const expAllAfterDel = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'all' },
      { ledgerJsonPath }
    );
    const allAfterDelRecords = JSON.parse(expAllAfterDel.content).records;
    const recAAfterDel = allAfterDelRecords.find((r) => r.callId === 'reqA');
    const recBAfterDel = allAfterDelRecords.find((r) => r.callId === 'reqB');
    assert.equal(
      recAAfterDel.annotationNote,
      '',
      'reqA must not inherit reqB note via step fallback'
    );
    assert.equal(recAAfterDel.annotationSentiment, '');
    assert.equal(recBAfterDel.annotationNote, 'second');
    assert.equal(recBAfterDel.annotationSentiment, 'negative');

    const expAnnotatedAfterDel = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    assert.equal(expAnnotatedAfterDel.count, 1);
    assert.equal(JSON.parse(expAnnotatedAfterDel.content).records[0].callId, 'reqB');

    // Verify an unbound step-only annotation (call_key = '') still falls back cleanly for its step
    withPricingDatabaseSync(ledgerJsonPath, false, (db) => {
      const nowMs = Date.now();
      db.prepare(
        `INSERT INTO request_annotations (
          annotation_id, call_key, cascade_id_lower, step_index,
          config_key, score_name, score_type,
          boolean_value, numeric_value, string_value,
          labels_json, note, source, created_at_ms, updated_at_ms
        ) VALUES (?, '', ?, ?, ?, ?, 'note', 1, 4, NULL, '[]', ?, 'ui', ?, ?)`
      ).run(
        'ann_unbound_step_9',
        'sess-unbound-only',
        9,
        DEFAULT_RUBRIC_KEY,
        DEFAULT_RUBRIC_KEY,
        'unbound step note',
        nowMs,
        nowMs
      );
    });

    const expWithUnbound = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    const unboundRecords = JSON.parse(expWithUnbound.content).records;
    const recC = unboundRecords.find((r) => r.callId === 'reqC-unbound-step');
    assert.ok(recC, 'unbound step-only annotation must still attach via step fallback');
    assert.equal(recC.annotationNote, 'unbound step note');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. Annotated export and loadAnnotationsIndexSync do not truncate older annotated calls beyond 5,000 newer annotations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-cutoff-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const oldTs = Date.UTC(2026, 8, 1, 10, 0, 0);

    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'older-annotated-call',
        cascadeId: 'sess-older',
        stepIndex: 1,
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 900,
        outputTokens: 180,
        timestamp: oldTs
      },
      {
        callId: 'unannotated-call',
        cascadeId: 'sess-older',
        stepIndex: 2,
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 400,
        outputTokens: 80,
        timestamp: oldTs + 60_000
      }
    ]);

    // Save an annotation for the older call with an older updated_at_ms
    const oldSave = upsertRequestAnnotation(
      {
        callKey: 'older-annotated-call',
        scoreBoolean: true,
        scoreNumeric: 5,
        labels: ['accurate'],
        note: 'older preserved note'
      },
      { ledgerJsonPath }
    );
    assert.equal(oldSave.ok, true);

    // Insert 5,050 newer annotations in a single SQLite transaction so older-annotated-call falls past the 5,000 newest
    const newerCount = 5050;
    withPricingDatabaseSync(ledgerJsonPath, false, (db) => {
      db.prepare(
        'UPDATE request_annotations SET created_at_ms = ?, updated_at_ms = ? WHERE annotation_id = ?'
      ).run(oldTs, oldTs, oldSave.annotation.annotationId);
      const insertStmt = db.prepare(
        `INSERT INTO request_annotations (
          annotation_id, call_key, cascade_id_lower, step_index,
          config_key, score_name, score_type,
          boolean_value, numeric_value, string_value,
          labels_json, note, source, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'note', 1, 4, NULL, '[]', ?, 'api', ?, ?)`
      );
      const baseNewMs = oldTs + 100_000;
      for (let i = 0; i < newerCount; i++) {
        const ts = baseNewMs + i;
        insertStmt.run(
          `ann_bulk_${i}`,
          `bulk-call-${i}`,
          `sess-bulk-${i % 20}`,
          i,
          DEFAULT_RUBRIC_KEY,
          DEFAULT_RUBRIC_KEY,
          `bulk note ${i}`,
          ts,
          ts
        );
      }
    });

    // Direct query finds the older annotated call
    const directRes = listRequestAnnotations(
      { callKey: 'older-annotated-call' },
      { ledgerJsonPath }
    );
    assert.equal(directRes.ok, true);
    assert.equal(directRes.count, 1);

    // Full paged loadAnnotationsIndexSync must include the older call beyond 5,000 newer rows
    const fullIndex = loadAnnotationsIndexSync(ledgerJsonPath);
    assert.ok(
      fullIndex.byCallKey['older-annotated-call'],
      'paged loadAnnotationsIndexSync must not truncate older annotations beyond 5,000 rows'
    );
    assert.equal(fullIndex.byCallKey['older-annotated-call'].note, 'older preserved note');

    // Annotated JSON export must still include the older annotated call
    const jsonExport = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    assert.equal(jsonExport.ok, true);
    assert.equal(jsonExport.count, 1, 'annotated export must return the older annotated call');
    const exported = JSON.parse(jsonExport.content);
    assert.equal(exported.records[0].callId, 'older-annotated-call');
    assert.equal(exported.records[0].annotationNote, 'older preserved note');
    assert.equal(exported.records[0].annotationSentiment, 'positive');

    // Annotated CSV export must also include the older annotated call
    const csvExport = await exportLedgerContentAsync(
      { format: 'csv', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    assert.equal(csvExport.ok, true);
    assert.equal(csvExport.count, 1);
    const csvRows = parseCsvRows(csvExport.content);
    assert.equal(csvRows.length, 2);
    const idxCallId = csvRows[0].indexOf('callId');
    const idxNote = csvRows[0].indexOf('annotationNote');
    assert.equal(csvRows[1][idxCallId], 'older-annotated-call');
    assert.equal(csvRows[1][idxNote], 'older preserved note');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. Execution Trace drawer and Request Ledger isolate explicit callId annotations on shared stepIndex and limit fallback to unbound annotations (including ag:annotations-updated)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-trace-shared-step-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const now = Date.UTC(2026, 9, 7, 14, 0, 0);

    const records = [
      {
        callId: 'ui-call-1',
        cascadeId: 'sess-ui-1',
        stepIndex: 1,
        sessionTitle: 'Alpha Session',
        model: 'claude-sonnet-4-5',
        inputTokens: 1000,
        outputTokens: 300,
        totalTokens: 1300,
        durationSec: 1.2,
        outcomeStatus: 'final',
        timestamp: now
      },
      {
        callId: 'ui-call-2',
        cascadeId: 'sess-ui-1',
        stepIndex: 1,
        sessionTitle: 'Alpha Session',
        model: 'claude-sonnet-4-5',
        inputTokens: 2000,
        outputTokens: 500,
        totalTokens: 2500,
        durationSec: 2.0,
        outcomeStatus: 'final',
        timestamp: now - 1000
      },
      {
        callId: 'ui-call-3',
        cascadeId: 'sess-ui-1',
        stepIndex: 2,
        sessionTitle: 'Alpha Session',
        model: 'claude-sonnet-4-5',
        inputTokens: 500,
        outputTokens: 100,
        totalTokens: 600,
        durationSec: 0.8,
        outcomeStatus: 'final',
        timestamp: now - 2000
      }
    ];
    seedSqliteLedger(ledgerJsonPath, records);

    // Leave only ui-call-2 annotated on stepIndex 1
    upsertRequestAnnotation(
      {
        callKey: 'ui-call-2',
        cascadeId: 'sess-ui-1',
        stepIndex: 1,
        scoreBoolean: false,
        scoreNumeric: 2,
        labels: ['wrong_tool'],
        note: 'Picked grep instead of view_file'
      },
      { ledgerJsonPath }
    );

    const { dispatchRequestAnnotationsAction } = require('../lib/meter-annotations');
    const annotationsApi = {
      list: (q) =>
        dispatchRequestAnnotationsAction({ action: 'list', ...(q || {}) }, { ledgerJsonPath }),
      upsert: (ann) =>
        dispatchRequestAnnotationsAction({ action: 'upsert', annotation: ann }, { ledgerJsonPath }),
      delete: (q) =>
        dispatchRequestAnnotationsAction({ action: 'delete', ...(q || {}) }, { ledgerJsonPath })
    };

    const { doc, win } = createMockDom();
    const mount = doc.createElement('div');
    doc.body.appendChild(mount);

    const initialList = listRequestAnnotations({}, { ledgerJsonPath });
    const tableCtrl = requestsTable.createRequestsTable(mount, {
      document: doc,
      window: win,
      initialWidth: 1200,
      getRecords: () => records,
      resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
      annotationsApi,
      initialAnnotations: initialList
    });

    const tableRoot = tableCtrl.shadow;
    assert.equal(
      tableRoot.querySelectorAll('.rt-ann-badge').length,
      1,
      'only ui-call-2 should show a collapsed badge on shared stepIndex 1'
    );

    const annControllerSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
      'utf8'
    );
    const traceSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
      'utf8'
    );
    const sandbox = {
      window: win,
      document: doc,
      CustomEvent: win.CustomEvent,
      console,
      Math,
      Date,
      JSON,
      Map,
      Set,
      Array,
      Object,
      Number,
      String,
      Promise,
      setTimeout,
      clearTimeout
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(annControllerSrc, sandbox);
    vm.runInNewContext(traceSrc, sandbox);

    const traceMount = doc.createElement('div');
    doc.body.appendChild(traceMount);
    const traceCtrl = sandbox.window.renderExecutionTraceInto(
      traceMount,
      {
        cascadeId: 'sess-ui-1',
        executionTrace: {
          totalSpanSec: 4,
          nodes: [
            {
              id: 'node-0',
              callId: 'ui-call-1',
              cascadeId: 'sess-ui-1',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: now,
              endMs: now + 1200,
              durationSec: 1.2,
              inputTokens: 1000,
              outputTokens: 300,
              status: 'ok',
              turnIndex: 1,
              stepIndex: 1
            },
            {
              id: 'node-1',
              callId: 'ui-call-2',
              cascadeId: 'sess-ui-1',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: now + 1500,
              endMs: now + 3500,
              durationSec: 2.0,
              inputTokens: 2000,
              outputTokens: 500,
              status: 'ok',
              turnIndex: 1,
              stepIndex: 1
            },
            {
              id: 'node-2',
              callId: 'ui-call-3',
              cascadeId: 'sess-ui-1',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: now + 3600,
              endMs: now + 4000,
              durationSec: 0.4,
              inputTokens: 500,
              outputTokens: 100,
              status: 'ok',
              turnIndex: 2,
              stepIndex: 2
            }
          ]
        }
      },
      {
        lang: 'en',
        active: true,
        annotationsApi,
        initialAnnotations: initialList
      }
    );

    // Wait for initial async loadTraceAnnotationsFromBackend() to settle
    await new Promise((r) => setTimeout(r, 30));

    // Open node-0 (unannotated ui-call-1 sharing stepIndex 1 with annotated ui-call-2)
    traceCtrl.openEventDrawer('node-0');
    const noteEl0 = traceMount.querySelector('.om-tl-ann-note');
    const posBtn0 = traceMount.querySelector('[data-om-tl-ann-bool="true"]');
    const negBtn0 = traceMount.querySelector('[data-om-tl-ann-bool="false"]');
    assert.ok(noteEl0 && posBtn0 && negBtn0);
    assert.equal(
      noteEl0.value,
      '',
      'unannotated ui-call-1 drawer note must be empty and not inherit ui-call-2 note'
    );
    assert.equal(negBtn0.classList.contains('is-active'), false);

    // Changing rating on node-0 must NOT write ui-call-2's note onto ui-call-1
    posBtn0.click();
    await new Promise((r) => setTimeout(r, 40));

    const call1After = listRequestAnnotations({ callKey: 'ui-call-1' }, { ledgerJsonPath });
    const call2After = listRequestAnnotations({ callKey: 'ui-call-2' }, { ledgerJsonPath });
    assert.equal(call1After.count, 1);
    assert.equal(call1After.byCallKey['ui-call-1'].booleanValue, true);
    assert.equal(
      call1After.byCallKey['ui-call-1'].note,
      '',
      'rating ui-call-1 must not copy ui-call-2 note onto ui-call-1'
    );
    assert.equal(call2After.count, 1);
    assert.equal(call2After.byCallKey['ui-call-2'].booleanValue, false);
    assert.equal(call2After.byCallKey['ui-call-2'].note, 'Picked grep instead of view_file');

    // Clear ui-call-1 so it is unannotated again, then broadcast a bound update for ui-call-2 via ag:annotations-updated
    const clearBtn0 = traceMount.querySelector('[data-om-tl-ann-delete="true"]');
    assert.ok(clearBtn0);
    clearBtn0.click();
    await new Promise((r) => setTimeout(r, 40));

    win.dispatchEvent(
      new win.CustomEvent('ag:annotations-updated', {
        detail: {
          sourceId: 'external-panel',
          callKey: 'ui-call-2',
          cascadeId: 'sess-ui-1',
          stepIndex: 1,
          summary: {
            count: 1,
            booleanValue: false,
            numericValue: 1,
            labels: ['wrong_tool'],
            note: 'Updated note on ui-call-2',
            sentiment: 'negative',
            updatedAtMs: Date.now()
          }
        }
      })
    );

    // node-0 (still open, unannotated ui-call-1) must remain empty after ui-call-2's bound ag:annotations-updated
    assert.equal(
      traceMount.querySelector('.om-tl-ann-note').value,
      '',
      'bound ag:annotations-updated for ui-call-2 must not leak into ui-call-1 drawer'
    );
    tableCtrl.setAnnotationFilter('annotated');
    assert.equal(
      tableRoot.querySelectorAll('.rt-row').length,
      1,
      'bound ag:annotations-updated for ui-call-2 must not annotate ui-call-1 in Request Ledger'
    );

    // node-1 (ui-call-2) must show the updated exact callKey summary
    traceCtrl.openEventDrawer('node-1');
    assert.equal(
      traceMount.querySelector('.om-tl-ann-note').value,
      'Updated note on ui-call-2',
      'ui-call-2 drawer must show its own updated annotation'
    );

    // Genuinely unbound step annotation via ag:annotations-updated (empty callKey) should still fall back on stepIndex 2
    win.dispatchEvent(
      new win.CustomEvent('ag:annotations-updated', {
        detail: {
          sourceId: 'external-panel',
          callKey: '',
          cascadeId: 'sess-ui-1',
          stepIndex: 2,
          summary: {
            count: 1,
            booleanValue: true,
            numericValue: 4,
            labels: ['helpful'],
            note: 'Genuinely unbound step note',
            sentiment: 'positive',
            updatedAtMs: Date.now()
          }
        }
      })
    );
    traceCtrl.openEventDrawer('node-2');
    assert.equal(
      traceMount.querySelector('.om-tl-ann-note').value,
      'Genuinely unbound step note',
      'event with no exact callKey annotation should fall back to genuinely unbound step annotation'
    );

    tableCtrl.destroy();
    traceCtrl.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. Server-side pagination + RequestsTable remoteState + export parity when only annotated match is outside first unfiltered page', async () => {
  const { querySqliteLedgerPageSync } = require('../lib/meter-storage');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-remote-page-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const now = Date.UTC(2026, 9, 6, 12, 0, 0);
    const records = [];
    for (let i = 1; i <= 15; i++) {
      records.push({
        callId: `remote-call-${String(i).padStart(2, '0')}`,
        cascadeId: `sess-remote-${i <= 8 ? 'a' : 'b'}`,
        stepIndex: i - 1,
        sessionTitle: `Remote Session ${i}`,
        model: 'claude-sonnet-4-5',
        inputTokens: 1000 + i * 100,
        outputTokens: 200 + i * 10,
        totalTokens: 1200 + i * 110,
        durationSec: 1.5,
        outcomeStatus: 'final',
        timestamp: now - i * 1000
      });
    }
    seedSqliteLedger(ledgerJsonPath, records);

    // Annotate ONLY remote-call-13 (13th newest -> outside the first unfiltered page of 10)
    const saved = upsertRequestAnnotation(
      {
        callKey: 'remote-call-13',
        cascadeId: 'sess-remote-b',
        stepIndex: 12,
        scoreBoolean: true,
        scoreNumeric: 5,
        labels: ['helpful'],
        note: 'Only annotated match on a later unfiltered page'
      },
      { ledgerJsonPath }
    );
    assert.equal(saved.ok, true);

    // 1) Direct SQLite server-side query check
    const unfilteredPage1 = querySqliteLedgerPageSync(ledgerJsonPath, {
      offset: 0,
      limit: 10,
      sortBy: 'time_desc'
    });
    assert.equal(unfilteredPage1.ok, true);
    assert.equal(unfilteredPage1.totalCount, 15);
    assert.equal(unfilteredPage1.records.length, 10);
    assert.equal(unfilteredPage1.hasMore, true);
    assert.ok(
      !unfilteredPage1.records.some((r) => r.callId === 'remote-call-13'),
      'remote-call-13 must be outside the first unfiltered page'
    );

    const filteredPage1 = querySqliteLedgerPageSync(ledgerJsonPath, {
      offset: 0,
      limit: 10,
      sortBy: 'time_desc',
      annotationFilter: 'annotated'
    });
    assert.equal(filteredPage1.ok, true);
    assert.equal(filteredPage1.totalCount, 1);
    assert.equal(filteredPage1.summary.count, 1);
    assert.equal(filteredPage1.hasMore, false);
    assert.equal(filteredPage1.filters.annotationFilter, 'annotated');
    assert.deepEqual(
      filteredPage1.records.map((r) => r.callId),
      ['remote-call-13']
    );

    const positivePage1 = querySqliteLedgerPageSync(ledgerJsonPath, {
      offset: 0,
      limit: 10,
      sortBy: 'time_desc',
      annotationFilter: 'positive'
    });
    assert.equal(positivePage1.totalCount, 1);
    assert.deepEqual(
      positivePage1.records.map((r) => r.callId),
      ['remote-call-13']
    );

    const negativePage1 = querySqliteLedgerPageSync(ledgerJsonPath, {
      offset: 0,
      limit: 10,
      sortBy: 'time_desc',
      annotationFilter: 'negative'
    });
    assert.equal(negativePage1.totalCount, 0);
    assert.equal(negativePage1.records.length, 0);
    assert.equal(negativePage1.summary.count, 0);

    // 2) RequestsTable mounted in remote pagination mode (remoteState.records)
    const { doc, win } = createMockDom();
    const mount = doc.createElement('div');
    doc.body.appendChild(mount);

    const queryCalls = [];
    let lastExportOut = null;
    const initialAnnotations = listRequestAnnotations({}, { ledgerJsonPath });

    const tableCtrl = requestsTable.createRequestsTable(mount, {
      document: doc,
      window: win,
      initialWidth: 1200,
      pageSize: 10,
      debounceMs: 0,
      getRecords: () => records.slice(0, 10),
      resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
      initialAnnotations,
      onQueryLedger: async (payload) => {
        queryCalls.push(payload);
        return querySqliteLedgerPageSync(ledgerJsonPath, payload);
      },
      onExport: async (payload) => {
        lastExportOut = await exportLedgerContentAsync(payload, { ledgerJsonPath });
        return lastExportOut;
      }
    });

    await new Promise((r) => setTimeout(r, 20));
    const initState = tableCtrl.getState();
    assert.equal(initState.remotePagination?.totalCount, 15);
    assert.equal(initState.renderedCount, 10);
    assert.equal(initState.remotePagination?.hasMore, true);

    // Click the "Annotated" filter button -> must re-query server with annotationFilter='annotated'
    const annBtn = tableCtrl.shadow.querySelector('[data-rt-ann-filter="annotated"]');
    assert.ok(annBtn, 'annotated filter button should exist');
    annBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const lastQuery = queryCalls[queryCalls.length - 1];
    assert.equal(lastQuery.annotationFilter, 'annotated');
    assert.equal(lastQuery.offset, 0);

    const filteredState = tableCtrl.getState();
    assert.equal(filteredState.remotePagination?.totalCount, 1);
    assert.equal(filteredState.totalFilteredCount, 1);
    assert.equal(filteredState.renderedCount, 1);
    assert.equal(filteredState.remotePagination?.hasMore, false);

    const renderedCallIds = Array.from(tableCtrl.shadow.querySelectorAll('.rt-row')).map((row) =>
      row.getAttribute('data-rt-row-key')
    );
    assert.deepEqual(renderedCallIds, ['remote-call-13']);

    // 3) Export from the filtered table state -> call keys, count, and tokens must agree
    await tableCtrl.triggerExport('json');
    assert.ok(lastExportOut && lastExportOut.ok, 'export should succeed');
    const exportedJson = JSON.parse(lastExportOut.content);
    const exportedCallIds = exportedJson.records.map((r) => r.callId);

    assert.deepEqual(exportedCallIds, ['remote-call-13']);
    assert.equal(exportedJson.summary.count, filteredPage1.totalCount);
    assert.equal(exportedJson.summary.totalTokens, filteredPage1.summary.totalTokens);
    assert.deepEqual(exportedCallIds, renderedCallIds);

    tableCtrl.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11. RequestsTable loads visible-page annotations past 2,000 global rows, rejects stale list responses, and preserves untouched fields in SQLite on rating-only edits', async () => {
  const { querySqliteLedgerPageSync, withPricingDatabaseSync } = require('../lib/meter-storage');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-2001-table-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const now = Date.UTC(2026, 9, 6, 12, 0, 0);
    const records = [];
    for (let i = 1; i <= 15; i++) {
      records.push({
        callId: `remote-call-${String(i).padStart(2, '0')}`,
        cascadeId: `sess-remote-${i <= 8 ? 'a' : 'b'}`,
        stepIndex: i - 1,
        sessionTitle: `Remote Session ${i}`,
        model: 'claude-sonnet-4-5',
        inputTokens: 1000 + i * 100,
        outputTokens: 200 + i * 10,
        totalTokens: 1200 + i * 110,
        durationSec: 1.5,
        outcomeStatus: 'final',
        timestamp: now - i * 1000
      });
    }
    seedSqliteLedger(ledgerJsonPath, records);

    // Annotate remote-call-13 (older)
    const saved = upsertRequestAnnotation(
      {
        callKey: 'remote-call-13',
        cascadeId: 'sess-remote-b',
        stepIndex: 12,
        scoreBoolean: true,
        scoreNumeric: 5,
        labels: ['helpful'],
        note: 'Only annotated match on a later unfiltered page'
      },
      { ledgerJsonPath }
    );
    assert.equal(saved.ok, true);

    // Insert 2,001 newer unrelated annotations so remote-call-13 falls past the newest 2,000 globally
    const bulkRes = withPricingDatabaseSync(ledgerJsonPath, false, (db) => {
      const insertStmt = db.prepare(`
        INSERT INTO request_annotations (
          annotation_id, call_key, cascade_id_lower, step_index,
          config_key, score_name, score_type,
          boolean_value, numeric_value, string_value,
          labels_json, note, source, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const baseTs = Date.now() + 100000;
      for (let i = 1; i <= 2001; i++) {
        insertStmt.run(
          `ann_unrelated_${i}`,
          `unrelated-call-${i}`,
          'sess-unrelated',
          i,
          DEFAULT_RUBRIC_KEY,
          DEFAULT_RUBRIC_KEY,
          'numeric',
          1,
          5,
          null,
          '["accurate"]',
          `unrelated note ${i}`,
          'api',
          baseTs + i,
          baseTs + i
        );
      }
      return { ok: true };
    });
    assert.equal(bulkRes.ok, true);

    // Sanity check: an unfiltered global list({ limit: 2000 }) does NOT contain remote-call-13
    const global2000 = listRequestAnnotations({ limit: 2000 }, { ledgerJsonPath });
    assert.equal(
      Object.hasOwn(global2000.byCallKey, 'remote-call-13'),
      false,
      'remote-call-13 must be outside the newest 2,000 global annotations'
    );

    // Mount RequestsTable with SQLite-backed annotationsApi + delayed stale initial response
    const { doc, win } = createMockDom();
    const mount = doc.createElement('div');
    doc.body.appendChild(mount);

    let releaseStaleFirstList = null;
    let listCallCount = 0;
    const annotationsApi = {
      list: async (q) => {
        listCallCount += 1;
        const callNum = listCallCount;
        if (callNum === 1) {
          // Hold the initial list response so it resolves AFTER the Annotated filter query
          await new Promise((resolve) => {
            releaseStaleFirstList = resolve;
          });
          // Return an empty/stale payload that would wipe remote-call-13 if not rejected
          return {
            ok: true,
            count: 0,
            annotations: [],
            byCallKey: {},
            byCascadeStep: {},
            byUnboundCascadeStep: {}
          };
        }
        return listRequestAnnotations(q || {}, { ledgerJsonPath });
      },
      upsert: async (payload) => upsertRequestAnnotation(payload, { ledgerJsonPath }),
      delete: async (payload) => deleteRequestAnnotation(payload, { ledgerJsonPath })
    };

    const tableCtrl = requestsTable.createRequestsTable(mount, {
      document: doc,
      window: win,
      initialWidth: 1200,
      pageSize: 10,
      debounceMs: 0,
      getRecords: () => records.slice(0, 10),
      resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
      annotationsApi,
      onQueryLedger: async (payload) => querySqliteLedgerPageSync(ledgerJsonPath, payload)
    });

    await new Promise((r) => setTimeout(r, 25));

    // Click "Annotated" filter -> returns remote-call-13 and loads visible-page annotations
    const annBtn = tableCtrl.shadow.querySelector('[data-rt-ann-filter="annotated"]');
    assert.ok(annBtn, 'annotated filter button should exist');
    annBtn.click();
    await new Promise((r) => setTimeout(r, 30));

    // Now release the stale first list response -> must be rejected and MUST NOT clear remote-call-13's badge
    if (typeof releaseStaleFirstList === 'function') releaseStaleFirstList();
    await new Promise((r) => setTimeout(r, 25));

    const rows = tableCtrl.shadow.querySelectorAll('.rt-row');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].getAttribute('data-rt-row-key'), 'remote-call-13');

    // Badge must be present on the collapsed row
    const badge = rows[0].querySelector('.rt-ann-badge');
    assert.ok(badge, 'collapsed row badge for remote-call-13 must be rendered');
    assert.ok(badge.classList.contains('is-pos'), 'badge must reflect positive sentiment');

    // Expand the row -> editor must NOT start blank
    rows[0].click();
    await new Promise((r) => setTimeout(r, 20));
    const noteArea = tableCtrl.shadow.querySelector('[data-rt-ann-note="true"]');
    assert.ok(noteArea, 'inline note textarea must render');
    assert.equal(
      noteArea.value,
      'Only annotated match on a later unfiltered page',
      'editor must pre-populate the stored note'
    );
    const helpfulChip = tableCtrl.shadow.querySelector('[data-rt-ann-chip="helpful"]');
    assert.ok(
      helpfulChip && helpfulChip.classList.contains('is-active'),
      'helpful label chip must be active'
    );

    // Click rating 4 (rating-only edit) -> must update numericValue to 4 while preserving note, labels, and booleanValue in SQLite
    const rating4Btn = tableCtrl.shadow.querySelector('[data-rt-ann-num="4"]');
    assert.ok(rating4Btn, 'rating 4 button must exist');
    rating4Btn.click();
    await new Promise((r) => setTimeout(r, 35));

    const afterRating4 = listRequestAnnotations({ callKey: 'remote-call-13' }, { ledgerJsonPath });
    assert.equal(afterRating4.ok, true);
    assert.equal(afterRating4.count, 1);
    assert.equal(afterRating4.byCallKey['remote-call-13'].numericValue, 4);
    assert.equal(afterRating4.byCallKey['remote-call-13'].booleanValue, true);
    assert.deepEqual(afterRating4.byCallKey['remote-call-13'].labels, ['helpful']);
    assert.equal(
      afterRating4.byCallKey['remote-call-13'].note,
      'Only annotated match on a later unfiltered page',
      'SQLite must preserve the stored note after a rating-only edit'
    );

    tableCtrl.destroy();

    // Also verify pre-edit hydration / untouched-field preservation when expanding & clicking rating 3 BEFORE page list completes
    const mount2 = doc.createElement('div');
    doc.body.appendChild(mount2);
    const tableCtrl2 = requestsTable.createRequestsTable(mount2, {
      document: doc,
      window: win,
      initialWidth: 1200,
      pageSize: 10,
      debounceMs: 0,
      getRecords: () => [records[12]], // remote-call-13 directly
      resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
      annotationsApi: {
        list: async (q) => {
          // Delay page-level callKeys fetch so the user clicks rating 3 before cache hydrates
          if (Array.isArray(q?.callKeys)) {
            await new Promise((r) => setTimeout(r, 60));
          }
          return listRequestAnnotations(q || {}, { ledgerJsonPath });
        },
        upsert: async (payload) => upsertRequestAnnotation(payload, { ledgerJsonPath }),
        delete: async (payload) => deleteRequestAnnotation(payload, { ledgerJsonPath })
      }
    });

    // Immediately expand and click rating 3 without waiting for mount list
    const rowImmediate = tableCtrl2.shadow.querySelector('.rt-row');
    assert.ok(rowImmediate);
    rowImmediate.click();
    const rating3Btn = tableCtrl2.shadow.querySelector('[data-rt-ann-num="3"]');
    assert.ok(rating3Btn);
    rating3Btn.click();
    await new Promise((r) => setTimeout(r, 90));

    const afterRating3 = listRequestAnnotations({ callKey: 'remote-call-13' }, { ledgerJsonPath });
    assert.equal(afterRating3.byCallKey['remote-call-13'].numericValue, 3);
    assert.equal(afterRating3.byCallKey['remote-call-13'].booleanValue, true);
    assert.deepEqual(afterRating3.byCallKey['remote-call-13'].labels, ['helpful']);
    assert.equal(
      afterRating3.byCallKey['remote-call-13'].note,
      'Only annotated match on a later unfiltered page',
      'SQLite must preserve untouched note & labels even when clicking rating before page list hydrates'
    );

    tableCtrl2.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12. ExecutionTrace loads event annotations past 1,000 cascade rows, rejects stale responses, and preserves untouched fields in SQLite on rating-only edits', async () => {
  const { withPricingDatabaseSync } = require('../lib/meter-storage');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-1001-trace-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const now = Date.UTC(2026, 9, 6, 12, 0, 0);
    const cascadeId = 'sess-trace-1000';

    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'trace-old-call-1',
        cascadeId,
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        inputTokens: 1000,
        outputTokens: 300,
        totalTokens: 1300,
        timestamp: now
      }
    ]);

    const saved = upsertRequestAnnotation(
      {
        callKey: 'trace-old-call-1',
        cascadeId,
        stepIndex: 0,
        scoreBoolean: true,
        scoreNumeric: 5,
        labels: ['accurate'],
        note: 'Older trace note past 1000 limit'
      },
      { ledgerJsonPath }
    );
    assert.equal(saved.ok, true);

    // Insert 1,005 newer annotations in the SAME cascade so trace-old-call-1 falls past the newest 1,000 rows for this cascade
    const bulkRes = withPricingDatabaseSync(ledgerJsonPath, false, (db) => {
      const insertStmt = db.prepare(`
        INSERT INTO request_annotations (
          annotation_id, call_key, cascade_id_lower, step_index,
          config_key, score_name, score_type,
          boolean_value, numeric_value, string_value,
          labels_json, note, source, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const baseTs = Date.now() + 100000;
      for (let i = 1; i <= 1005; i++) {
        insertStmt.run(
          `ann_trace_newer_${i}`,
          `trace-newer-call-${i}`,
          cascadeId.toLowerCase(),
          i + 10,
          DEFAULT_RUBRIC_KEY,
          DEFAULT_RUBRIC_KEY,
          'numeric',
          1,
          5,
          null,
          '["helpful"]',
          `newer trace note ${i}`,
          'api',
          baseTs + i,
          baseTs + i
        );
      }
      return { ok: true };
    });
    assert.equal(bulkRes.ok, true);

    // Sanity check: cascadeId list({ cascadeId, limit: 1000 }) does NOT contain trace-old-call-1
    const cascade1000 = listRequestAnnotations({ cascadeId, limit: 1000 }, { ledgerJsonPath });
    assert.equal(
      Object.hasOwn(cascade1000.byCallKey, 'trace-old-call-1'),
      false,
      'trace-old-call-1 must be outside the newest 1,000 annotations for this cascade'
    );

    const { doc, win } = createMockDom();
    const annControllerSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
      'utf8'
    );
    const traceSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
      'utf8'
    );
    const sandbox = {
      window: win,
      document: doc,
      CustomEvent: win.CustomEvent,
      console,
      Math,
      Date,
      JSON,
      Map,
      Set,
      Array,
      Object,
      Number,
      String,
      Promise,
      setTimeout,
      clearTimeout
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(annControllerSrc, sandbox);
    vm.runInNewContext(traceSrc, sandbox);

    let releaseStaleMountList = null;
    let traceListCalls = 0;
    const annotationsApi = {
      list: async (q) => {
        traceListCalls += 1;
        const n = traceListCalls;
        if (n === 1) {
          await new Promise((resolve) => {
            releaseStaleMountList = resolve;
          });
          return {
            ok: true,
            count: 0,
            annotations: [],
            byCallKey: {},
            byCascadeStep: {},
            byUnboundCascadeStep: {}
          };
        }
        return listRequestAnnotations(q || {}, { ledgerJsonPath });
      },
      upsert: async (payload) => upsertRequestAnnotation(payload, { ledgerJsonPath }),
      delete: async (payload) => deleteRequestAnnotation(payload, { ledgerJsonPath })
    };

    const traceData = {
      cascadeId,
      executionTrace: {
        totalSpanSec: 2,
        nodes: [
          {
            id: 'node-old',
            callId: 'trace-old-call-1',
            cascadeId,
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now,
            endMs: now + 1200,
            durationSec: 1.2,
            inputTokens: 1000,
            outputTokens: 300,
            status: 'ok',
            turnIndex: 1,
            stepIndex: 0
          }
        ]
      }
    };

    const traceMount = doc.createElement('div');
    doc.body.appendChild(traceMount);
    const traceCtrl = sandbox.window.renderExecutionTraceInto(traceMount, traceData, {
      lang: 'en',
      active: true,
      annotationsApi
    });

    // Trigger an update() so a newer targeted list runs while the first mount list is still in flight
    traceCtrl.update(traceData, { force: true });
    await new Promise((r) => setTimeout(r, 25));

    // Release stale first list response -> must be rejected
    if (typeof releaseStaleMountList === 'function') releaseStaleMountList();
    await new Promise((r) => setTimeout(r, 25));

    // Open event drawer -> must show the older stored note and active label
    traceCtrl.openEventDrawer('node-old');
    await new Promise((r) => setTimeout(r, 20));
    const noteEl = traceMount.querySelector('.om-tl-ann-note');
    assert.ok(noteEl, 'trace drawer note textarea must render');
    assert.equal(
      noteEl.value,
      'Older trace note past 1000 limit',
      'trace drawer must load older note beyond 1,000-row cascade limit'
    );
    const accChip = traceMount.querySelector('[data-om-tl-ann-chip="accurate"]');
    assert.ok(accChip && accChip.classList.contains('is-active'), 'accurate chip must be active');

    // Click rating 4 (rating-only edit) -> verify SQLite preserves note, labels, and booleanValue
    const num4Btn = traceMount.querySelector('[data-om-tl-ann-num="4"]');
    assert.ok(num4Btn, 'trace rating 4 button must exist');
    num4Btn.click();
    await new Promise((r) => setTimeout(r, 35));

    const afterTraceRating4 = listRequestAnnotations(
      { callKey: 'trace-old-call-1' },
      { ledgerJsonPath }
    );
    assert.equal(afterTraceRating4.ok, true);
    assert.equal(afterTraceRating4.count, 1);
    assert.equal(afterTraceRating4.byCallKey['trace-old-call-1'].numericValue, 4);
    assert.equal(afterTraceRating4.byCallKey['trace-old-call-1'].booleanValue, true);
    assert.deepEqual(afterTraceRating4.byCallKey['trace-old-call-1'].labels, ['accurate']);
    assert.equal(
      afterTraceRating4.byCallKey['trace-old-call-1'].note,
      'Older trace note past 1000 limit',
      'SQLite must preserve trace note after rating-only edit'
    );

    traceCtrl.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('13. Custom rubric scores stay in scores/scoreSummary without overriding user_feedback sentiment or UI drafts', async () => {
  const { querySqliteLedgerPageSync } = require('../lib/meter-storage');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-sentiment-scope-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const now = Date.UTC(2026, 9, 10, 10, 0, 0);
    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'call-rated-5',
        cascadeId: 'sess-scope',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        inputTokens: 1000,
        outputTokens: 200,
        timestamp: now
      },
      {
        callId: 'call-custom-only',
        cascadeId: 'sess-scope',
        stepIndex: 1,
        model: 'claude-sonnet-4-5',
        inputTokens: 800,
        outputTokens: 150,
        timestamp: now - 1000
      }
    ]);

    // Human rates call-rated-5 as 5/5 under user_feedback
    const ufRes = upsertRequestAnnotation(
      {
        callKey: 'call-rated-5',
        scoreNumeric: 5,
        labels: ['helpful'],
        note: 'Great answer'
      },
      { ledgerJsonPath }
    );
    assert.equal(ufRes.ok, true);
    assert.equal(ufRes.summary.sentiment, 'positive');
    assert.equal(ufRes.summary.numericValue, 5);

    // Automated evaluator posts accuracy: 0.95 after the human rating
    const scoreRes = submitHttpRequestScores(
      'call-rated-5',
      { scores: { accuracy: 0.95 } },
      { ledgerJsonPath }
    );
    assert.equal(scoreRes.ok, true);
    assert.equal(scoreRes.summary.sentiment, 'positive');
    assert.equal(scoreRes.summary.numericValue, 5);
    assert.equal(scoreRes.summary.scores.accuracy, 0.95);
    assert.ok(scoreRes.summary.scoreSummary.includes('5/5'));
    assert.ok(scoreRes.summary.scoreSummary.includes('accuracy:0.95'));

    // Automated evaluator posts accuracy: 0.95 on a request with NO user_feedback -> neutral, numericValue null
    const customOnlyRes = submitHttpRequestScores(
      'call-custom-only',
      { scores: { accuracy: 0.95 } },
      { ledgerJsonPath }
    );
    assert.equal(customOnlyRes.ok, true);
    assert.equal(customOnlyRes.summary.sentiment, 'neutral');
    assert.equal(customOnlyRes.summary.numericValue, null);
    assert.equal(customOnlyRes.summary.booleanValue, null);
    assert.equal(customOnlyRes.summary.scores.accuracy, 0.95);
    assert.equal(customOnlyRes.summary.scoreSummary, 'accuracy:0.95');

    // SQLite queries keep positiveFilterCount === 1 and negativeFilterCount === 0
    const posPage = querySqliteLedgerPageSync(ledgerJsonPath, {
      offset: 0,
      limit: 20,
      annotationFilter: 'positive'
    });
    const negPage = querySqliteLedgerPageSync(ledgerJsonPath, {
      offset: 0,
      limit: 20,
      annotationFilter: 'negative'
    });
    const annPage = querySqliteLedgerPageSync(ledgerJsonPath, {
      offset: 0,
      limit: 20,
      annotationFilter: 'annotated'
    });
    assert.equal(posPage.totalCount, 1);
    assert.equal(posPage.records[0].callId, 'call-rated-5');
    assert.equal(negPage.totalCount, 0);
    assert.equal(annPage.totalCount, 2);

    // Ledger exports match SQLite query counts
    const expPos = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'positive' },
      { ledgerJsonPath }
    );
    const expNeg = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'negative' },
      { ledgerJsonPath }
    );
    assert.equal(expPos.count, 1);
    assert.equal(expNeg.count, 0);

    // UI drafts in RequestsTable must not inherit custom rubric score 0.95 into numeric buttons
    const { doc, win } = createMockDom();
    const mount = doc.createElement('div');
    doc.body.appendChild(mount);
    const uiRecords = [
      {
        callId: 'call-custom-only',
        cascadeId: 'sess-scope',
        stepIndex: 1,
        model: 'claude-sonnet-4-5',
        inputTokens: 800,
        outputTokens: 150,
        totalTokens: 950,
        timestamp: now - 1000
      }
    ];
    const tbl = requestsTable.createRequestsTable(mount, {
      document: doc,
      window: win,
      initialWidth: 1200,
      getRecords: () => uiRecords,
      resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
      initialAnnotations: listRequestAnnotations({}, { ledgerJsonPath }),
      annotationsApi: {
        list: async (q) => listRequestAnnotations(q, { ledgerJsonPath }),
        upsert: async (p) => upsertRequestAnnotation(p, { ledgerJsonPath }),
        delete: async (p) => deleteRequestAnnotation(p, { ledgerJsonPath })
      }
    });
    const tableRoot = tbl.shadow;
    const row = tableRoot.querySelector('.rt-row');
    assert.ok(row);
    row.click();
    await new Promise((r) => setTimeout(r, 20));
    const activeNumBtns = tableRoot.querySelectorAll('[data-rt-ann-num].is-active');
    assert.equal(activeNumBtns.length, 0, 'custom rubric 0.95 must not activate any 1-5 button');
    tbl.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('14. Partial HTTP score updates preserve existing booleanValue, labels, and note', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-http-patch-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'call-patch-1',
        cascadeId: 'sess-patch',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        timestamp: Date.UTC(2026, 9, 11, 10, 0, 0)
      }
    ]);

    const initial = upsertRequestAnnotation(
      {
        callKey: 'call-patch-1',
        booleanValue: true,
        labels: ['helpful', 'accurate'],
        note: 'Initial human review'
      },
      { ledgerJsonPath }
    );
    assert.equal(initial.ok, true);

    const patchRes = submitHttpRequestScores(
      'call-patch-1',
      { name: 'user_feedback', value: 5 },
      { ledgerJsonPath }
    );
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.count, 1);
    assert.equal(patchRes.annotations[0].booleanValue, true);
    assert.equal(patchRes.annotations[0].numericValue, 5);
    assert.deepEqual(patchRes.annotations[0].labels, ['helpful', 'accurate']);
    assert.equal(patchRes.annotations[0].note, 'Initial human review');
    assert.equal(patchRes.annotations[0].scoreType, 'composite');
    assert.equal(patchRes.summary.sentiment, 'positive');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('15. Mid-batch error in submitHttpRequestScores rolls back the entire SQLite transaction', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-tx-rollback-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'call-tx-1',
        cascadeId: 'sess-tx',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        timestamp: Date.UTC(2026, 9, 12, 10, 0, 0)
      }
    ]);

    // Install a SQLite trigger that aborts on the 2nd score entry
    withPricingDatabaseSync(ledgerJsonPath, false, (db) => {
      db.exec(`
        CREATE TRIGGER fail_second_score
        BEFORE INSERT ON request_annotations
        WHEN NEW.score_name = 'fail_me'
        BEGIN
          SELECT RAISE(ABORT, 'injected_mid_batch_failure');
        END;
      `);
    });

    const batchRes = submitHttpRequestScores(
      'call-tx-1',
      {
        scores: {
          accuracy: 0.92,
          fail_me: 0.5,
          completeness: 0.8
        }
      },
      { ledgerJsonPath }
    );
    assert.equal(batchRes.ok, false);
    assert.equal(batchRes.statusCode, 500);
    assert.match(String(batchRes.error), /injected_mid_batch_failure/);

    // Zero partial rows must be committed in request_annotations
    const rawCount = withPricingDatabaseSync(ledgerJsonPath, true, (db) => {
      return db
        .prepare('SELECT COUNT(*) AS cnt FROM request_annotations WHERE call_key = ?')
        .get('call-tx-1').cnt;
    });
    assert.equal(rawCount, 0, 'failed multi-entry batch must leave zero partial rows');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('16. Toggling off the only rating in RequestsTable and ExecutionTrace deletes the empty row and clears filters/badges', async () => {
  const { querySqliteLedgerPageSync } = require('../lib/meter-storage');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-toggle-prune-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const now = Date.UTC(2026, 9, 13, 10, 0, 0);
    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'call-toggle-rt',
        cascadeId: 'sess-toggle',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        inputTokens: 500,
        outputTokens: 100,
        timestamp: now
      },
      {
        callId: 'call-toggle-trace',
        cascadeId: 'sess-toggle',
        stepIndex: 1,
        model: 'claude-sonnet-4-5',
        inputTokens: 600,
        outputTokens: 120,
        timestamp: now - 1000
      }
    ]);

    upsertRequestAnnotation({ callKey: 'call-toggle-rt', booleanValue: true }, { ledgerJsonPath });
    upsertRequestAnnotation({ callKey: 'call-toggle-trace', numericValue: 5 }, { ledgerJsonPath });

    const annotationsApi = {
      list: async (q) => listRequestAnnotations(q, { ledgerJsonPath }),
      upsert: async (p) => upsertRequestAnnotation(p, { ledgerJsonPath }),
      delete: async (p) => deleteRequestAnnotation(p, { ledgerJsonPath })
    };

    // 1) Toggle off thumbs-up in RequestsTable
    const { doc, win } = createMockDom();
    const mount = doc.createElement('div');
    doc.body.appendChild(mount);
    const rtRecords = [
      {
        callId: 'call-toggle-rt',
        cascadeId: 'sess-toggle',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        inputTokens: 500,
        outputTokens: 100,
        totalTokens: 600,
        timestamp: now
      }
    ];
    const tbl = requestsTable.createRequestsTable(mount, {
      document: doc,
      window: win,
      initialWidth: 1200,
      getRecords: () => rtRecords,
      resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
      initialAnnotations: listRequestAnnotations({}, { ledgerJsonPath }),
      annotationsApi
    });
    const tableRoot = tbl.shadow;
    assert.ok(tableRoot.querySelector('.rt-ann-badge'), 'badge must exist before toggle-off');
    const row = tableRoot.querySelector('.rt-row');
    assert.ok(row);
    row.click();
    await new Promise((r) => setTimeout(r, 20));
    const upBtn = tableRoot.querySelector('[data-rt-ann-bool="true"]');
    assert.ok(upBtn && upBtn.classList.contains('is-active'));
    upBtn.click();
    await new Promise((r) => setTimeout(r, 30));

    const rtDbCount = withPricingDatabaseSync(ledgerJsonPath, true, (db) => {
      return db
        .prepare('SELECT COUNT(*) AS cnt FROM request_annotations WHERE call_key = ?')
        .get('call-toggle-rt').cnt;
    });
    assert.equal(rtDbCount, 0, 'toggling off the only rating in RequestsTable must delete the row');
    assert.equal(
      tableRoot.querySelector('.rt-ann-badge'),
      null,
      'badge must be cleared after toggle-off'
    );
    tbl.destroy();

    // 2) Toggle off star rating in ExecutionTrace
    const traceCode = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
      'utf8'
    );
    const traceDom = createMockDom();
    const sandbox = {
      window: traceDom.win,
      document: traceDom.doc,
      console,
      setTimeout,
      clearTimeout,
      Map,
      Set,
      Promise,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Error
    };
    sandbox.window.document = traceDom.doc;
    const annCtrlCode = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
      'utf8'
    );
    sandbox.globalThis = sandbox;
    vm.runInNewContext(annCtrlCode, sandbox);
    vm.runInNewContext(traceCode, sandbox);

    const traceMount = traceDom.doc.createElement('div');
    traceDom.doc.body.appendChild(traceMount);
    const traceCtrl = sandbox.window.renderExecutionTraceInto(
      traceMount,
      {
        cascadeId: 'sess-toggle',
        executionTrace: {
          totalSpanSec: 2,
          nodes: [
            {
              id: 'node-toggle',
              callId: 'call-toggle-trace',
              cascadeId: 'sess-toggle',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: now - 1000,
              endMs: now,
              durationSec: 1,
              inputTokens: 600,
              outputTokens: 120,
              status: 'ok',
              turnIndex: 1,
              stepIndex: 1
            }
          ]
        }
      },
      {
        lang: 'en',
        active: true,
        annotationsApi
      }
    );
    await new Promise((r) => setTimeout(r, 25));
    traceCtrl.openEventDrawer('node-toggle');
    await new Promise((r) => setTimeout(r, 20));
    const num5Btn = traceMount.querySelector('[data-om-tl-ann-num="5"]');
    assert.ok(num5Btn && num5Btn.classList.contains('is-active'));
    num5Btn.click();
    await new Promise((r) => setTimeout(r, 30));
    traceCtrl.destroy();

    const traceDbCount = withPricingDatabaseSync(ledgerJsonPath, true, (db) => {
      return db
        .prepare('SELECT COUNT(*) AS cnt FROM request_annotations WHERE call_key = ?')
        .get('call-toggle-trace').cnt;
    });
    assert.equal(
      traceDbCount,
      0,
      'toggling off the only rating in ExecutionTrace must delete the row'
    );

    // SQLite annotated filter and export must yield count: 0
    const annPage = querySqliteLedgerPageSync(ledgerJsonPath, {
      offset: 0,
      limit: 20,
      annotationFilter: 'annotated'
    });
    assert.equal(annPage.totalCount, 0);
    assert.equal(annPage.summary.count, 0);

    const expAnn = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    assert.equal(expAnn.count, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('17. Legacy pre-existing empty ghost rows in SQLite are excluded from annotated filters and exports', async () => {
  const { querySqliteLedgerPageSync } = require('../lib/meter-storage');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-legacy-ghost-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const now = Date.UTC(2026, 9, 14, 10, 0, 0);
    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'call-ghost-1',
        cascadeId: 'sess-ghost',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        inputTokens: 400,
        outputTokens: 80,
        timestamp: now
      }
    ]);

    // Insert a legacy empty ghost row directly into request_annotations
    withPricingDatabaseSync(ledgerJsonPath, false, (db) => {
      db.prepare(
        `
        INSERT INTO request_annotations (
          annotation_id, call_key, cascade_id_lower, step_index,
          config_key, score_name, score_type,
          boolean_value, numeric_value, string_value,
          labels_json, note, source, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, '[]', '', 'ui', ?, ?)
      `
      ).run(
        'ann_legacy_ghost',
        'call-ghost-1',
        'sess-ghost',
        0,
        'user_feedback',
        'user_feedback',
        'note',
        now,
        now
      );
    });

    const listRes = listRequestAnnotations({ status: 'annotated' }, { ledgerJsonPath });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.count, 0);
    assert.equal(listRes.byCallKey['call-ghost-1'], undefined);

    const annPage = querySqliteLedgerPageSync(ledgerJsonPath, {
      offset: 0,
      limit: 20,
      annotationFilter: 'annotated'
    });
    assert.equal(annPage.ok, true);
    assert.equal(annPage.totalCount, 0);
    assert.equal(annPage.summary.count, 0);

    const expAnn = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    assert.equal(expAnn.ok, true);
    assert.equal(expAnn.count, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('18. upsertRequestAnnotation keeps explicit callKey writes call-scoped without hijacking unbound step annotations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-scope-upsert-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const sharedCascade = 'Cascade-Shared-Step-13';
    const sharedStep = 4;

    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'call-a',
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        model: 'claude-sonnet-4-5',
        inputTokens: 400,
        outputTokens: 120,
        timestamp: Date.UTC(2026, 9, 10, 10, 0, 0)
      },
      {
        callId: 'call-b',
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        model: 'claude-sonnet-4-5',
        inputTokens: 450,
        outputTokens: 130,
        timestamp: Date.UTC(2026, 9, 10, 10, 0, 5)
      }
    ]);

    // Save an unbound step-level annotation (no callKey; multi-call step stays unbound)
    const unboundRes = upsertRequestAnnotation(
      {
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        booleanValue: true,
        note: 'Shared step note'
      },
      { ledgerJsonPath }
    );
    assert.equal(unboundRes.ok, true);
    assert.equal(unboundRes.annotation.callKey, '');
    const unboundId = unboundRes.annotation.annotationId;

    // Save a call-specific annotation for call-a -> must create a new row, NOT hijack unboundId
    const callARes = upsertRequestAnnotation(
      {
        callKey: 'call-a',
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        booleanValue: false,
        note: 'Call A specific note'
      },
      { ledgerJsonPath }
    );
    assert.equal(callARes.ok, true);
    assert.equal(callARes.annotation.callKey, 'call-a');
    assert.notEqual(
      callARes.annotation.annotationId,
      unboundId,
      'explicit callKey write must not overwrite the unbound step row in place'
    );

    // call-b must still resolve the shared unbound step note in queries and exports
    const listB = listRequestAnnotations(
      { callKey: 'call-b', cascadeId: sharedCascade, stepIndex: sharedStep },
      { ledgerJsonPath }
    );
    assert.equal(listB.ok, true);
    assert.equal(listB.count, 1);
    assert.equal(listB.annotations[0].annotationId, unboundId);
    assert.equal(listB.annotations[0].callKey, '');
    assert.equal(listB.annotations[0].note, 'Shared step note');

    const expRes = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    assert.equal(expRes.ok, true);
    assert.equal(expRes.count, 2);
    const recs = JSON.parse(expRes.content).records;
    const recA = recs.find((r) => r.callId === 'call-a');
    const recB = recs.find((r) => r.callId === 'call-b');
    assert.equal(recA.annotationNote, 'Call A specific note');
    assert.equal(recA.annotationSentiment, 'negative');
    assert.equal(recB.annotationNote, 'Shared step note');
    assert.equal(recB.annotationSentiment, 'positive');

    // Updating with omitted callKey updates the unbound row in place
    const updateUnboundByStep = upsertRequestAnnotation(
      {
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        note: 'Shared step note v2'
      },
      { ledgerJsonPath }
    );
    assert.equal(updateUnboundByStep.ok, true);
    assert.equal(updateUnboundByStep.annotation.annotationId, unboundId);
    assert.equal(updateUnboundByStep.annotation.callKey, '');
    assert.equal(updateUnboundByStep.annotation.note, 'Shared step note v2');

    // Updating by explicit annotationId updates the targeted unbound row
    const updateUnboundById = upsertRequestAnnotation(
      {
        annotationId: unboundId,
        cascadeId: sharedCascade,
        stepIndex: sharedStep,
        note: 'Shared step note v3'
      },
      { ledgerJsonPath }
    );
    assert.equal(updateUnboundById.ok, true);
    assert.equal(updateUnboundById.annotation.annotationId, unboundId);
    assert.equal(updateUnboundById.annotation.note, 'Shared step note v3');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('19. deleteRequestAnnotation clears archived & multi-call steps matching listRequestAnnotations; ExecutionTrace passes clearStep and surfaces clear errors', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-step-clear-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const archivedCascade = 'Cascade-Archived-14';
    const multiCascade = 'Cascade-Multi-14';

    // Seed multi-call step in hot calls; archivedCascade has NO hot calls (simulates cold-archived call)
    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'multi-call-1',
        cascadeId: multiCascade,
        stepIndex: 2,
        model: 'claude-sonnet-4-5',
        inputTokens: 200,
        outputTokens: 60,
        timestamp: Date.UTC(2026, 9, 11, 10, 0, 0)
      },
      {
        callId: 'multi-call-2',
        cascadeId: multiCascade,
        stepIndex: 2,
        model: 'claude-sonnet-4-5',
        inputTokens: 220,
        outputTokens: 70,
        timestamp: Date.UTC(2026, 9, 11, 10, 0, 5)
      }
    ]);

    // Bound annotation on a cold-archived call (not in hot `calls`)
    const archUp = upsertRequestAnnotation(
      {
        callKey: 'archived-call-1',
        cascadeId: archivedCascade,
        stepIndex: 9,
        booleanValue: true,
        note: 'Archived call note'
      },
      { ledgerJsonPath }
    );
    assert.equal(archUp.ok, true);

    // Step-scoped list finds it, and step-scoped delete (no callKey) must delete it and report deleted: 1
    assert.equal(
      listRequestAnnotations({ cascadeId: archivedCascade, stepIndex: 9 }, { ledgerJsonPath })
        .count,
      1
    );
    const delArchived = deleteRequestAnnotation(
      { cascadeId: archivedCascade, stepIndex: 9 },
      { ledgerJsonPath }
    );
    assert.equal(delArchived.ok, true);
    assert.equal(delArchived.deleted, 1, 'cold-archived step delete must delete bound row');
    assert.equal(
      listRequestAnnotations({ cascadeId: archivedCascade, stepIndex: 9 }, { ledgerJsonPath })
        .count,
      0
    );

    // Multi-call step with 2 bound annotations + 1 unbound step annotation
    assert.equal(
      upsertRequestAnnotation(
        { cascadeId: multiCascade, stepIndex: 2, note: 'Unbound step note' },
        { ledgerJsonPath }
      ).ok,
      true
    );
    assert.equal(
      upsertRequestAnnotation(
        { callKey: 'multi-call-1', cascadeId: multiCascade, stepIndex: 2, note: 'Bound 1' },
        { ledgerJsonPath }
      ).ok,
      true
    );
    assert.equal(
      upsertRequestAnnotation(
        { callKey: 'multi-call-2', cascadeId: multiCascade, stepIndex: 2, note: 'Bound 2' },
        { ledgerJsonPath }
      ).ok,
      true
    );
    assert.equal(
      listRequestAnnotations({ cascadeId: multiCascade, stepIndex: 2 }, { ledgerJsonPath }).count,
      3
    );

    // ExecutionTrace drawer on a trace event without callId:
    // 1) Backend error on clear must surface error state and preserve draft
    // 2) Successful clear must pass clearStep: true and remove all 3 rows
    const { doc, win } = createMockDom();
    const traceCode = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
      'utf8'
    );
    const sandbox = {
      window: win,
      document: doc,
      console,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (fn) => setTimeout(fn, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      Intl,
      Date,
      Math,
      Number,
      String,
      Array,
      Object,
      Map,
      Set,
      Promise
    };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    const annCtrlCode = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
      'utf8'
    );
    sandbox.globalThis = sandbox;
    vm.runInNewContext(annCtrlCode, sandbox, { filename: 'annotation-state-controller.js' });
    vm.runInNewContext(traceCode, sandbox, { filename: 'execution-trace.js' });

    let failNextDelete = true;
    const capturedDeletePayloads = [];
    const annotationsApi = {
      list: async (query) => listRequestAnnotations(query, { ledgerJsonPath }),
      upsert: async (payload) => upsertRequestAnnotation(payload, { ledgerJsonPath }),
      delete: async (payload) => {
        capturedDeletePayloads.push(payload);
        if (failNextDelete) {
          failNextDelete = false;
          return { ok: false, error: 'sqlite_busy' };
        }
        return deleteRequestAnnotation(payload, { ledgerJsonPath });
      }
    };

    const nowMs = Date.UTC(2026, 9, 11, 10, 0, 0);
    const traceData = {
      cascadeId: multiCascade,
      executionTrace: {
        totalSpanSec: 2,
        nodes: [
          {
            id: 'ev-step-2',
            cascadeId: multiCascade,
            lane: 'model',
            category: 'assistant',
            label: 'Step 2',
            startMs: nowMs,
            endMs: nowMs + 1000,
            durationSec: 1.0,
            inputTokens: 200,
            outputTokens: 60,
            status: 'ok',
            turnIndex: 1,
            stepIndex: 2
          }
        ]
      }
    };

    const mount = doc.createElement('div');
    doc.body.appendChild(mount);
    const traceCtrl = sandbox.window.renderExecutionTraceInto(mount, traceData, {
      lang: 'en',
      active: true,
      annotationsApi
    });
    await new Promise((r) => setTimeout(r, 25));

    traceCtrl.openEventDrawer('ev-step-2');
    await new Promise((r) => setTimeout(r, 25));

    const clearBtn = mount.querySelector('[data-om-tl-ann-delete="true"]');
    const statusEl = mount.querySelector('[data-om-tl-ann-status="true"]');
    const noteEl = mount.querySelector('.om-tl-ann-note');
    assert.ok(clearBtn && statusEl && noteEl);
    assert.ok(noteEl.value.length > 0, 'drawer should display hydrated step note before clear');

    // First click fails with sqlite_busy -> must surface error and NOT wipe noteEl
    clearBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(capturedDeletePayloads.length, 1);
    assert.equal(capturedDeletePayloads[0].clearStep, true);
    assert.equal(statusEl.classList.contains('is-err'), true);
    assert.equal(statusEl.getAttribute('data-om-tl-ann-error'), 'sqlite_busy');
    assert.ok(noteEl.value.length > 0, 'note draft must remain intact on clear failure');
    assert.equal(
      listRequestAnnotations({ cascadeId: multiCascade, stepIndex: 2 }, { ledgerJsonPath }).count,
      3
    );

    // Second click succeeds -> must delete all 3 rows and clear UI
    clearBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(capturedDeletePayloads.length, 2);
    assert.equal(capturedDeletePayloads[1].clearStep, true);
    assert.equal(statusEl.classList.contains('is-err'), false);
    assert.equal(noteEl.value, '');
    assert.equal(
      listRequestAnnotations({ cascadeId: multiCascade, stepIndex: 2 }, { ledgerJsonPath }).count,
      0,
      'all bound and unbound rows for the multi-call step must be deleted'
    );

    traceCtrl.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('20. querySqliteLedgerPageSync attaches canonical callKey and requests-table never saves synthetic DOM keys for legacy rows', async () => {
  const { querySqliteLedgerPageSync } = require('../lib/meter-storage');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-legacy-key-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const ts = Date.UTC(2026, 9, 12, 12, 0, 0);

    // Seed a legacy SQLite row whose payload omits `callId` (only SQLite `call_key` exists)
    const seedRes = upsertSqliteLedgerCallsSync(ledgerJsonPath, {
      version: '1.0.0',
      updatedAt: new Date(ts).toISOString(),
      upserts: [
        {
          key: 'canonical-legacy-key-1',
          value: {
            cascadeId: 'Cascade-Legacy-15',
            stepIndex: 3,
            model: 'claude-sonnet-4-5',
            inputTokens: 600,
            outputTokens: 200,
            timestamp: ts
          }
        }
      ]
    });
    assert.equal(seedRes.ok, true);

    // querySqliteLedgerPageSync must attach canonical callKey onto returned record
    const pageRes = querySqliteLedgerPageSync(ledgerJsonPath, { limit: 10, offset: 0 });
    assert.equal(pageRes.ok, true);
    assert.equal(pageRes.records.length, 1);
    assert.equal(pageRes.records[0].callKey, 'canonical-legacy-key-1');

    // Now test RequestsTable with a legacy record that has NO callKey and NO callId (in-memory)
    const { doc, win } = createMockDom();
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const savedPayloads = [];
    const legacyRec = {
      source: 'ide',
      cascadeId: 'Cascade-Legacy-15',
      stepIndex: 3,
      model: 'claude-sonnet-4-5',
      inputTokens: 600,
      outputTokens: 200,
      timestamp: ts
    };
    const table = requestsTable.createRequestsTable(host, {
      document: doc,
      window: win,
      lang: 'en',
      initialWidth: 1200,
      debounceMs: 0,
      getRecords: () => [legacyRec],
      resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
      annotationsApi: {
        list: async (q) => listRequestAnnotations(q, { ledgerJsonPath }),
        upsert: async (payload) => {
          savedPayloads.push(payload);
          return upsertRequestAnnotation(payload, { ledgerJsonPath });
        },
        delete: async (payload) => deleteRequestAnnotation(payload, { ledgerJsonPath })
      }
    });
    await new Promise((r) => setTimeout(r, 25));

    // Expand the legacy row and save a note
    const rowEl = table.shadow.querySelector('.rt-row');
    assert.ok(rowEl, 'legacy row must render');
    rowEl.click();
    await new Promise((r) => setTimeout(r, 25));

    const noteArea = table.shadow.querySelector('[data-rt-ann-note="true"]');
    const saveBtn = table.shadow.querySelector('[data-rt-ann-save="true"]');
    assert.ok(noteArea && saveBtn);
    noteArea.value = 'Legacy row feedback';
    noteArea.dispatchEvent({ type: 'input' });
    saveBtn.click();
    await new Promise((r) => setTimeout(r, 35));

    assert.equal(savedPayloads.length, 1);
    assert.equal(
      savedPayloads[0].callKey,
      '',
      'legacy record without callKey/callId must save with empty callKey, never synthetic DOM key'
    );
    assert.equal(savedPayloads[0].cascadeId, 'Cascade-Legacy-15');
    assert.equal(savedPayloads[0].stepIndex, 3);

    // SQLite annotationFilter and ledger export must both find the annotated legacy row
    const filteredPage = querySqliteLedgerPageSync(ledgerJsonPath, {
      annotationFilter: 'annotated',
      limit: 10,
      offset: 0
    });
    assert.equal(filteredPage.ok, true);
    assert.equal(filteredPage.totalCount, 1);
    assert.equal(filteredPage.records[0].callKey, 'canonical-legacy-key-1');

    const expRes = await exportLedgerContentAsync(
      { format: 'json', annotationFilter: 'annotated' },
      { ledgerJsonPath }
    );
    assert.equal(expRes.ok, true);
    assert.equal(expRes.count, 1);
    const exported = JSON.parse(expRes.content).records[0];
    assert.equal(exported.annotationNote, 'Legacy row feedback');

    table.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('21. exportSqliteLedgerToJsonSync streams annotationConfigs and requestAnnotations and ensureSqliteLedgerMigratedSync restores them', () => {
  const {
    exportSqliteLedgerToJsonSync,
    ensureSqliteLedgerMigratedSync
  } = require('../lib/meter-storage');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-backup-restore-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const backupJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json.bak-repair');
    const ts = Date.UTC(2026, 9, 13, 14, 0, 0);

    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'backup-call-1',
        cascadeId: 'Cascade-Backup-16',
        stepIndex: 1,
        model: 'claude-sonnet-4-5',
        inputTokens: 900,
        outputTokens: 300,
        timestamp: ts
      }
    ]);

    // Add a custom rubric and two annotations (one bound, one unbound)
    const cfgRes = upsertAnnotationConfig(
      {
        configKey: 'safety_rubric',
        name: 'Safety Rubric',
        kind: 'categorical',
        description: 'Checks policy adherence',
        spec: { categorical: { enabled: true, options: ['safe', 'unsafe'] } }
      },
      { ledgerJsonPath }
    );
    assert.equal(cfgRes.ok, true);

    const ann1 = upsertRequestAnnotation(
      {
        callKey: 'backup-call-1',
        cascadeId: 'Cascade-Backup-16',
        stepIndex: 1,
        booleanValue: true,
        numericValue: 5,
        labels: ['helpful', 'accurate'],
        note: 'Bound backup note'
      },
      { ledgerJsonPath }
    );
    assert.equal(ann1.ok, true);

    const ann2 = upsertRequestAnnotation(
      {
        cascadeId: 'Cascade-Backup-16',
        stepIndex: 8,
        configKey: 'safety_rubric',
        scoreName: 'safety_rubric',
        stringValue: 'safe',
        labels: ['safe'],
        note: 'Unbound backup note'
      },
      { ledgerJsonPath }
    );
    assert.equal(ann2.ok, true);

    // Export repair backup JSON
    const expRes = exportSqliteLedgerToJsonSync(ledgerJsonPath, backupJsonPath);
    assert.equal(expRes.ok, true);
    assert.equal(expRes.written, 1);
    assert.ok(expRes.annotationConfigsWritten >= 2);
    assert.equal(expRes.requestAnnotationsWritten, 2);

    const backupObj = JSON.parse(fs.readFileSync(backupJsonPath, 'utf8'));
    assert.equal(backupObj.version, '1.0.0');
    assert.ok(backupObj.calls['backup-call-1']);
    assert.ok(Array.isArray(backupObj.annotationConfigs));
    assert.ok(Array.isArray(backupObj.requestAnnotations));
    assert.ok(backupObj.annotationConfigs.some((c) => c.configKey === 'safety_rubric'));
    assert.equal(backupObj.requestAnnotations.length, 2);

    // Restore into a brand-new directory via ensureSqliteLedgerMigratedSync
    const restoreDir = path.join(tmpDir, 'restored');
    fs.mkdirSync(restoreDir, { recursive: true });
    const restoredJsonPath = path.join(restoreDir, 'pricing_ledger_v1.json');
    fs.copyFileSync(backupJsonPath, restoredJsonPath);

    const migRes = ensureSqliteLedgerMigratedSync(restoredJsonPath, { force: true, minBytes: 0 });
    assert.equal(migRes.ok, true);
    assert.equal(migRes.migrated, true);
    assert.equal(migRes.totalCalls, 1);
    assert.ok(migRes.restoredAnnotationConfigs >= 2);
    assert.equal(migRes.restoredRequestAnnotations, 2);

    // Verify 100% of custom rubrics and annotations were restored
    const restoredConfigs = listAnnotationConfigs({ ledgerJsonPath: restoredJsonPath });
    assert.equal(restoredConfigs.ok, true);
    const safetyCfg = restoredConfigs.configs.find((c) => c.configKey === 'safety_rubric');
    assert.ok(safetyCfg, 'custom rubric must be restored from backup JSON');
    assert.equal(safetyCfg.name, 'Safety Rubric');
    assert.deepEqual(safetyCfg.spec.categorical.options, ['safe', 'unsafe']);

    const restoredAnns = listRequestAnnotations({}, { ledgerJsonPath: restoredJsonPath });
    assert.equal(restoredAnns.ok, true);
    assert.equal(restoredAnns.count, 2);
    const r1 = restoredAnns.annotations.find(
      (a) => a.annotationId === ann1.annotation.annotationId
    );
    const r2 = restoredAnns.annotations.find(
      (a) => a.annotationId === ann2.annotation.annotationId
    );
    assert.ok(r1 && r2);
    assert.equal(r1.callKey, 'backup-call-1');
    assert.equal(r1.booleanValue, true);
    assert.equal(r1.numericValue, 5);
    assert.deepEqual(r1.labels, ['helpful', 'accurate']);
    assert.equal(r1.note, 'Bound backup note');
    assert.equal(r2.callKey, '');
    assert.equal(r2.configKey, 'safety_rubric');
    assert.equal(r2.stringValue, 'safe');
    assert.equal(r2.note, 'Unbound backup note');

    // Verify backward compatibility with older JSON files omitting annotation keys
    const legacyDir = path.join(tmpDir, 'legacy-json');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyJsonPath = path.join(legacyDir, 'pricing_ledger_v1.json');
    fs.writeFileSync(
      legacyJsonPath,
      JSON.stringify({
        version: '1.0.0',
        updatedAt: new Date(ts).toISOString(),
        calls: backupObj.calls
      }),
      'utf8'
    );
    const legacyMig = ensureSqliteLedgerMigratedSync(legacyJsonPath, { force: true, minBytes: 0 });
    assert.equal(legacyMig.ok, true);
    assert.equal(legacyMig.totalCalls, 1);
    assert.equal(legacyMig.restoredAnnotationConfigs, 0);
    assert.equal(legacyMig.restoredRequestAnnotations, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('22. Cross-view clearStep contract: unbound null update preserves bound cache, explicit clearStep clears requests-table badges without matching null/empty stepIndex to step 0', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-clearstep-17-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const ts = Date.UTC(2026, 9, 12, 10, 0, 0);
    const records = [
      {
        callKey: 'call-step0-bound',
        callId: 'call-step0-bound',
        cascadeId: 'Cascade-Step0-Test',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        inputTokens: 800,
        outputTokens: 200,
        totalTokens: 1000,
        durationSec: 1.0,
        outcomeStatus: 'final',
        timestamp: ts
      },
      {
        callKey: 'call-null-step',
        callId: 'call-null-step',
        cascadeId: 'Cascade-Step0-Test',
        stepIndex: null,
        model: 'claude-sonnet-4-5',
        inputTokens: 600,
        outputTokens: 150,
        totalTokens: 750,
        durationSec: 0.9,
        outcomeStatus: 'final',
        timestamp: ts - 1000
      },
      {
        callKey: 'call-empty-step',
        callId: 'call-empty-step',
        cascadeId: 'Cascade-Step0-Test',
        stepIndex: '',
        model: 'claude-sonnet-4-5',
        inputTokens: 500,
        outputTokens: 100,
        totalTokens: 600,
        durationSec: 0.8,
        outcomeStatus: 'final',
        timestamp: ts - 2000
      }
    ];
    seedSqliteLedger(ledgerJsonPath, [records[0]]);

    const initialAnnotations = {
      ok: true,
      byCallKey: {
        'call-step0-bound': {
          count: 1,
          booleanValue: true,
          numericValue: 5,
          labels: ['helpful'],
          note: 'Bound step 0 note',
          sentiment: 'positive',
          updatedAtMs: ts,
          annotations: [
            {
              annotationId: 'ann-step0-bound',
              callKey: 'call-step0-bound',
              cascadeIdLower: 'cascade-step0-test',
              stepIndex: 0,
              booleanValue: true,
              numericValue: 5,
              labels: ['helpful'],
              note: 'Bound step 0 note'
            }
          ]
        },
        'call-null-step': {
          count: 1,
          booleanValue: true,
          numericValue: 4,
          labels: ['accurate'],
          note: 'Null stepIndex annotation',
          sentiment: 'positive',
          updatedAtMs: ts,
          annotations: [
            {
              annotationId: 'ann-null-step',
              callKey: 'call-null-step',
              cascadeIdLower: 'cascade-step0-test',
              stepIndex: null,
              booleanValue: true,
              numericValue: 4,
              labels: ['accurate'],
              note: 'Null stepIndex annotation'
            }
          ]
        },
        'call-empty-step': {
          count: 1,
          booleanValue: false,
          numericValue: 2,
          labels: ['slow'],
          note: 'Empty stepIndex annotation',
          sentiment: 'negative',
          updatedAtMs: ts,
          annotations: [
            {
              annotationId: 'ann-empty-step',
              callKey: 'call-empty-step',
              cascadeIdLower: 'cascade-step0-test',
              stepIndex: '',
              booleanValue: false,
              numericValue: 2,
              labels: ['slow'],
              note: 'Empty stepIndex annotation'
            }
          ]
        }
      },
      byUnboundCascadeStep: {
        'cascade-step0-test#0': {
          count: 1,
          booleanValue: true,
          numericValue: 4,
          labels: ['helpful'],
          note: 'Unbound step 0 note',
          sentiment: 'positive',
          updatedAtMs: ts,
          annotations: [
            {
              annotationId: 'ann-step0-unbound',
              callKey: '',
              cascadeIdLower: 'cascade-step0-test',
              stepIndex: 0,
              booleanValue: true,
              numericValue: 4,
              labels: ['helpful'],
              note: 'Unbound step 0 note'
            }
          ]
        }
      },
      byCascadeStep: {
        'cascade-step0-test#0': {
          count: 2,
          booleanValue: true,
          numericValue: 5,
          labels: ['helpful'],
          note: 'Step 0 summary',
          sentiment: 'positive',
          updatedAtMs: ts,
          annotations: []
        }
      }
    };

    const { doc, win } = createMockDom();
    const tableMount = doc.createElement('div');
    doc.body.appendChild(tableMount);
    const tableCtrl = requestsTable.createRequestsTable(tableMount, {
      document: doc,
      window: win,
      initialWidth: 1200,
      getRecords: () => records,
      resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
      initialAnnotations
    });
    const tableRoot = tableCtrl.shadow;
    assert.equal(tableRoot.querySelectorAll('.rt-ann-badge').length, 3);

    const traceSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
      'utf8'
    );
    const sandbox = {
      window: win,
      document: doc,
      CustomEvent: win.CustomEvent,
      console,
      Math,
      Date,
      JSON,
      Map,
      Set,
      Array,
      Object,
      Number,
      String,
      Promise,
      setTimeout,
      clearTimeout
    };
    const annCtrlSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
      'utf8'
    );
    sandbox.globalThis = sandbox;
    vm.runInNewContext(annCtrlSrc, sandbox);
    vm.runInNewContext(traceSrc, sandbox);

    const observedEvents = [];
    win.addEventListener('ag:annotations-updated', (ev) => {
      if (ev?.detail) observedEvents.push(ev.detail);
    });

    const traceMount = doc.createElement('div');
    doc.body.appendChild(traceMount);
    const traceCtrl = sandbox.window.renderExecutionTraceInto(
      traceMount,
      {
        cascadeId: 'Cascade-Step0-Test',
        executionTrace: {
          totalSpanSec: 2,
          nodes: [
            {
              id: 'node-unbound-0',
              callId: '',
              cascadeId: 'Cascade-Step0-Test',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: ts,
              endMs: ts + 1000,
              durationSec: 1.0,
              inputTokens: 800,
              outputTokens: 200,
              status: 'ok',
              turnIndex: 1,
              stepIndex: 0
            },
            {
              id: 'node-bound-0',
              callId: 'call-step0-bound',
              cascadeId: 'Cascade-Step0-Test',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: ts,
              endMs: ts + 1000,
              durationSec: 1.0,
              inputTokens: 800,
              outputTokens: 200,
              status: 'ok',
              turnIndex: 1,
              stepIndex: 0
            },
            {
              id: 'node-null-step',
              callId: 'call-null-step',
              cascadeId: 'Cascade-Step0-Test',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: ts - 1000,
              endMs: ts - 100,
              durationSec: 0.9,
              inputTokens: 600,
              outputTokens: 150,
              status: 'ok',
              turnIndex: 1,
              stepIndex: null
            }
          ]
        }
      },
      {
        lang: 'en',
        active: true,
        initialAnnotations,
        onDeleteAnnotation: async () => ({ ok: true, deleted: 2 })
      }
    );

    // 1) Simulate non-clearStep null update for unbound step 0 (e.g. toggling off last rating in #89):
    //    must NOT evict bound call-step0-bound cache in requests-table or execution-trace.
    win.dispatchEvent(
      new win.CustomEvent('ag:annotations-updated', {
        detail: {
          sourceId: 'external-test',
          callKey: '',
          cascadeId: 'Cascade-Step0-Test',
          stepIndex: 0,
          summary: null
        }
      })
    );
    assert.equal(
      tableRoot.querySelectorAll('.rt-ann-badge').length,
      3,
      'non-clearStep unbound null update must preserve bound call badges in requests-table'
    );
    traceCtrl.openEventDrawer('node-bound-0');
    assert.equal(
      traceMount.querySelector('.om-tl-ann-note')?.value,
      'Bound step 0 note',
      'non-clearStep unbound null update must preserve bound call cache in execution-trace'
    );

    // 2) Explicit step-wide clear from execution-trace on unbound step 0:
    //    must dispatch clearStep: true, clear call-step0-bound in both views,
    //    and NOT falsely match stepIndex: null or stepIndex: '' to step 0.
    traceCtrl.openEventDrawer('node-unbound-0');
    const clearBtn = traceMount.querySelector('[data-om-tl-ann-delete="true"]');
    assert.ok(clearBtn);
    clearBtn.click();
    await new Promise((r) => setTimeout(r, 30));

    const lastEvt = observedEvents[observedEvents.length - 1];
    assert.equal(lastEvt?.clearStep, true, 'step-wide clear must propagate clearStep: true');
    assert.equal(
      tableRoot.querySelectorAll('.rt-ann-badge').length,
      2,
      'requests-table must remove stale step-0 bound badge while preserving null/empty stepIndex badges'
    );

    traceCtrl.openEventDrawer('node-bound-0');
    assert.equal(
      traceMount.querySelector('.om-tl-ann-note')?.value,
      '',
      'bound step-0 annotation must be evicted in execution-trace after clearStep'
    );
    traceCtrl.openEventDrawer('node-null-step');
    assert.equal(
      traceMount.querySelector('.om-tl-ann-note')?.value,
      'Null stepIndex annotation',
      'null stepIndex annotation must NOT be evicted when clearing step 0'
    );

    tableCtrl.destroy();
    traceCtrl.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('23. Extended JSON backup restore validates/sanitizes columns and skips unchanged rows on file touch', () => {
  const { ensureSqliteLedgerMigratedSync } = require('../lib/meter-storage');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-restore-validate-18-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const ts = Date.UTC(2026, 9, 13, 12, 0, 0);
    const longNote = `${'A'.repeat(4500)}\0tail`;
    const backupPayload = {
      version: '1.0.0',
      updatedAt: new Date(ts).toISOString(),
      calls: {
        'valid-call-1': {
          callId: 'valid-call-1',
          cascadeId: 'Cascade-Val-18',
          stepIndex: 1,
          model: 'claude-sonnet-4-5',
          inputTokens: 100,
          outputTokens: 50,
          timestamp: ts
        }
      },
      annotationConfigs: [
        {
          configKey: 'clean_rubric',
          name: 'Clean\0Name',
          kind: 'invalid_kind',
          description: `${'D'.repeat(600)}\0extra`,
          specJson: '{broken-json',
          isBuiltin: false,
          createdAtMs: ts,
          updatedAtMs: ts
        },
        {
          configKey: { bad: true },
          name: 'Should skip'
        }
      ],
      requestAnnotations: [
        {
          annotationId: 'ann-bad-callkey-obj',
          callKey: { bad: true },
          cascadeIdLower: 'cascade-val-18',
          stepIndex: 1,
          note: 'Must be rejected',
          createdAtMs: ts,
          updatedAtMs: ts
        },
        {
          annotationId: 'ann-bad-callkey-len',
          callKey: 'k'.repeat(600),
          cascadeIdLower: 'cascade-val-18',
          stepIndex: 1,
          note: 'Too long callKey must be rejected',
          createdAtMs: ts,
          updatedAtMs: ts
        },
        {
          annotationId: 'ann-sanitized-1',
          callKey: 'valid-call-1\0',
          cascadeIdLower: 'Cascade-Val-18',
          stepIndex: 1,
          configKey: 'clean_rubric',
          scoreName: 'clean_rubric',
          scoreType: 'not_a_type',
          labelsJson: 'not-valid-json',
          note: longNote,
          source: 'ui\0',
          createdAtMs: ts,
          updatedAtMs: ts
        },
        {
          annotationId: 'ann-sanitized-labels',
          callKey: '',
          cascadeIdLower: 'cascade-val-18',
          stepIndex: 2,
          labels: ['good\0lbl', { bad: 1 }, 'GOODlbl', 'b'.repeat(100)],
          note: 'Has\0null',
          createdAtMs: ts,
          updatedAtMs: ts
        }
      ]
    };
    fs.writeFileSync(ledgerJsonPath, JSON.stringify(backupPayload), 'utf8');

    const migRes = ensureSqliteLedgerMigratedSync(ledgerJsonPath, { force: true, minBytes: 0 });
    assert.equal(migRes.ok, true);
    assert.equal(migRes.migrated, true);
    assert.equal(migRes.restoredAnnotationConfigs, 1);
    assert.equal(migRes.restoredRequestAnnotations, 2);

    const cfgList = listAnnotationConfigs({ ledgerJsonPath });
    const cleanCfg = cfgList.configs.find((c) => c.configKey === 'clean_rubric');
    assert.ok(cleanCfg);
    assert.equal(cleanCfg.name, 'CleanName');
    assert.equal(cleanCfg.kind, 'composite');
    assert.equal(cleanCfg.description.length, 500);
    assert.ok(!cleanCfg.description.includes('\0'));
    assert.deepEqual(cleanCfg.spec, {});

    const annList = listRequestAnnotations({}, { ledgerJsonPath });
    assert.equal(annList.count, 2);
    assert.equal(
      annList.annotations.some((a) => a.annotationId === 'ann-bad-callkey-obj'),
      false,
      'non-string object callKey must be rejected'
    );
    assert.equal(
      annList.annotations.some((a) => a.annotationId === 'ann-bad-callkey-len'),
      false,
      'overly long callKey must be rejected'
    );
    const san1 = annList.annotations.find((a) => a.annotationId === 'ann-sanitized-1');
    assert.ok(san1);
    assert.equal(san1.callKey, 'valid-call-1');
    assert.equal(san1.scoreType, 'categorical');
    assert.deepEqual(san1.labels, []);
    assert.equal(san1.note.length, 4000);
    assert.ok(!san1.note.includes('\0'));
    assert.equal(san1.source, 'ui');

    const san2 = annList.annotations.find((a) => a.annotationId === 'ann-sanitized-labels');
    assert.ok(san2);
    assert.equal(san2.note, 'Hasnull');
    assert.deepEqual(san2.labels, ['goodlbl', 'b'.repeat(64)]);

    // Touch JSON file mtime without changing updatedAtMs -> must NOT rewrite identical rows
    const futureSec = Math.floor(Date.now() / 1000) + 60;
    fs.utimesSync(ledgerJsonPath, futureSec, futureSec);
    const touchRes = ensureSqliteLedgerMigratedSync(ledgerJsonPath, { minBytes: 0 });
    assert.equal(touchRes.ok, true);
    assert.equal(touchRes.syncedExternalJson, true);
    assert.equal(touchRes.mergedAnnotationConfigs, 0);
    assert.equal(touchRes.mergedRequestAnnotations, 0);

    // Bump updatedAtMs by +1 -> MUST update the changed annotation row
    backupPayload.requestAnnotations[2].updatedAtMs = ts + 1;
    backupPayload.requestAnnotations[2].note = 'Updated note';
    fs.writeFileSync(ledgerJsonPath, JSON.stringify(backupPayload), 'utf8');
    fs.utimesSync(ledgerJsonPath, futureSec + 10, futureSec + 10);
    const updateRes = ensureSqliteLedgerMigratedSync(ledgerJsonPath, { minBytes: 0 });
    assert.equal(updateRes.ok, true);
    assert.equal(updateRes.syncedExternalJson, true);
    assert.equal(updateRes.mergedRequestAnnotations, 1);
    const afterUpdate = listRequestAnnotations({ callKey: 'valid-call-1' }, { ledgerJsonPath });
    assert.equal(afterUpdate.annotations[0].note, 'Updated note');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('24. Shared AGAnnotationStateController rolls back failed saves/deletes, preserves explicit unsaved note edits, and guards concurrent writes with a busy lock', async () => {
  const annControllerMod = require('../src/renderer/annotation-state-controller');
  assert.equal(typeof annControllerMod.createAnnotationStateController, 'function');

  let releaseSave = null;
  let saveCalls = 0;
  let saveMode = 'fail_res';
  let deleteCalls = 0;
  let deleteMode = 'fail_throw';
  const saveErrors = [];
  const deleteErrors = [];
  const busyTransitions = [];

  const ctrl = annControllerMod.createAnnotationStateController({
    callKey: 'ctrl-call-1',
    cascadeId: 'sess-ctrl-1',
    stepIndex: 3,
    source: 'ui',
    hydrated: true,
    initialSummary: {
      booleanValue: true,
      numericValue: 4,
      labels: ['helpful'],
      note: 'Committed note'
    },
    save: async (payload) => {
      saveCalls += 1;
      if (saveMode === 'pending_fail') {
        await new Promise((resolve) => {
          releaseSave = resolve;
        });
        return { ok: false, error: 'disk_full' };
      }
      if (saveMode === 'fail_throw') {
        throw new Error('network_down');
      }
      if (saveMode === 'fail_res') {
        return { ok: false, error: 'write_denied' };
      }
      return {
        ok: true,
        summary: {
          count: 1,
          booleanValue: payload.booleanValue ?? true,
          numericValue: payload.numericValue ?? 4,
          labels: payload.labels || ['helpful'],
          note: payload.note ?? 'Committed note'
        }
      };
    },
    delete: async () => {
      deleteCalls += 1;
      if (deleteMode === 'fail_throw') {
        throw new Error('delete_locked');
      }
      return { ok: false, error: 'delete_denied' };
    },
    onStateChange: (snap) => {
      busyTransitions.push({ busy: snap.busy, action: snap.busyAction });
    },
    onSaveError: (msg) => saveErrors.push(msg),
    onDeleteError: (msg) => deleteErrors.push(msg)
  });

  // 1) Busy lock prevents duplicate concurrent writes while a save is pending
  saveMode = 'pending_fail';
  const p1 = ctrl.toggleNumeric(2);
  assert.equal(ctrl.isBusy(), true, 'controller must enter busy state immediately');
  assert.equal(ctrl.getState().draft.numericValue, 2, 'optimistic draft updates while pending');

  const dupBool = await ctrl.toggleBoolean(false);
  const dupLabel = await ctrl.toggleLabel('slow');
  const dupDel = await ctrl.remove();
  assert.equal(dupBool.ignored, true);
  assert.equal(dupLabel.ignored, true);
  assert.equal(dupDel.ignored, true);
  assert.equal(saveCalls, 1, 'duplicate save clicks must not fire extra save calls');
  assert.equal(deleteCalls, 0, 'delete click while saving must be ignored');

  releaseSave();
  const r1 = await p1;
  assert.equal(r1.ok, false);
  assert.equal(ctrl.isBusy(), false, 'busy lock must release in finally after failure');
  assert.equal(
    ctrl.getState().draft.numericValue,
    4,
    'failed save must revert numericValue to last committed snapshot'
  );
  assert.equal(ctrl.getState().draft.note, 'Committed note');
  assert.deepEqual(saveErrors, ['disk_full']);

  // 2) Explicitly edited unsaved note is preserved when a rating save fails (rejected promise)
  saveMode = 'fail_throw';
  ctrl.setNoteDraft('Unsaved user draft note');
  const r2 = await ctrl.toggleBoolean(false);
  assert.equal(r2.ok, false);
  assert.equal(ctrl.isBusy(), false);
  assert.equal(ctrl.getState().draft.booleanValue, true, 'booleanValue must revert to committed');
  assert.equal(
    ctrl.getState().draft.note,
    'Unsaved user draft note',
    'explicitly edited unsaved note must be preserved on save failure'
  );
  assert.equal(ctrl.getState().dirty.note, true);
  assert.deepEqual(saveErrors, ['disk_full', 'network_down']);

  // 3) Failed delete keeps committed annotation intact and preserves explicit unsaved note
  deleteMode = 'fail_throw';
  const d1 = await ctrl.remove();
  assert.equal(d1.ok, false);
  assert.equal(ctrl.isBusy(), false);
  assert.equal(ctrl.getState().committed.booleanValue, true);
  assert.equal(ctrl.getState().committed.numericValue, 4);
  assert.deepEqual(ctrl.getState().committed.labels, ['helpful']);
  assert.equal(ctrl.getState().draft.note, 'Unsaved user draft note');
  assert.deepEqual(deleteErrors, ['delete_locked']);
  assert.ok(busyTransitions.some((t) => t.busy === true && t.action === 'save'));
  assert.ok(busyTransitions.some((t) => t.busy === true && t.action === 'delete'));
});

test('25. Execution Trace reverts optimistic controls on save failure, preserves state on delete failure, locks controls while busy, and localizes errors', async () => {
  const annControllerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
    'utf8'
  );
  const traceSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
    'utf8'
  );

  for (const langCase of [
    {
      lang: 'en',
      savePrefix: 'Failed to save annotation',
      delPrefix: 'Clear failed',
      saving: 'Saving…',
      clearing: 'Clearing…'
    },
    {
      lang: 'zh-CN',
      savePrefix: '保存标注失败',
      delPrefix: '清除失败',
      saving: '保存中…',
      clearing: '清除中…'
    },
    {
      lang: 'zh-TW',
      savePrefix: '儲存標註失敗',
      delPrefix: '清除失敗',
      saving: '儲存中…',
      clearing: '清除中…'
    }
  ]) {
    const { doc, win } = createMockDom();
    const sandbox = {
      window: win,
      document: doc,
      CustomEvent: win.CustomEvent,
      console,
      Math,
      Date,
      JSON,
      Map,
      Set,
      Array,
      Object,
      Number,
      String,
      Promise,
      setTimeout,
      clearTimeout
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(annControllerSrc, sandbox);
    vm.runInNewContext(traceSrc, sandbox);

    const broadcasted = [];
    win.addEventListener('ag:annotations-updated', (ev) => broadcasted.push(ev.detail));

    let saveCallCount = 0;
    let deleteCallCount = 0;
    let releasePendingSave = null;
    let releasePendingDelete = null;
    let nextSaveBehavior = 'pending_fail_res';
    let nextDeleteBehavior = 'pending_fail_throw';

    const now = Date.UTC(2026, 9, 7, 10, 0, 0);
    const traceMount = doc.createElement('div');
    doc.body.appendChild(traceMount);

    const traceCtrl = sandbox.window.renderExecutionTraceInto(
      traceMount,
      {
        cascadeId: 'sess-trace-err',
        executionTrace: {
          totalSpanSec: 2,
          nodes: [
            {
              id: 'node-err-1',
              callId: 'trace-err-call-1',
              cascadeId: 'sess-trace-err',
              lane: 'model',
              category: 'assistant',
              label: 'claude-sonnet-4-5',
              startMs: now,
              endMs: now + 1000,
              durationSec: 1.0,
              inputTokens: 500,
              outputTokens: 100,
              status: 'ok',
              turnIndex: 1,
              stepIndex: 1
            }
          ]
        }
      },
      {
        lang: langCase.lang,
        active: true,
        initialAnnotations: {
          byCallKey: {
            'trace-err-call-1': {
              count: 1,
              booleanValue: true,
              numericValue: 5,
              labels: ['accurate'],
              note: 'Saved trace note'
            }
          }
        },
        onSaveAnnotation: async () => {
          saveCallCount += 1;
          if (nextSaveBehavior === 'pending_fail_res') {
            await new Promise((resolve) => {
              releasePendingSave = resolve;
            });
            return { ok: false, error: 'sqlite_readonly' };
          }
          if (nextSaveBehavior === 'fail_throw') {
            throw new Error('ipc_disconnected');
          }
          return { ok: true };
        },
        onDeleteAnnotation: async () => {
          deleteCallCount += 1;
          if (nextDeleteBehavior === 'pending_fail_throw') {
            await new Promise((resolve) => {
              releasePendingDelete = resolve;
            });
            throw new Error('delete_io_error');
          }
          return { ok: false, error: 'delete_rejected' };
        }
      }
    );

    traceCtrl.openEventDrawer('node-err-1');
    const annSec = traceMount.querySelector('[data-om-tl-ann-sec="true"]');
    const statusEl = traceMount.querySelector('[data-om-tl-ann-status="true"]');
    const upBtn = traceMount.querySelector('[data-om-tl-ann-bool="true"]');
    const downBtn = traceMount.querySelector('[data-om-tl-ann-bool="false"]');
    const num2Btn = traceMount.querySelector('[data-om-tl-ann-num="2"]');
    const num5Btn = traceMount.querySelector('[data-om-tl-ann-num="5"]');
    const slowChip = traceMount.querySelector('[data-om-tl-ann-chip="slow"]');
    const accChip = traceMount.querySelector('[data-om-tl-ann-chip="accurate"]');
    const customIn = traceMount.querySelector('[data-om-tl-ann-custom-label="true"]');
    const addLblBtn = traceMount.querySelector('[data-om-tl-ann-add-label="true"]');
    const noteEl = traceMount.querySelector('[data-om-tl-ann-note="true"]');
    const saveBtn = traceMount.querySelector('[data-om-tl-ann-save="true"]');
    const clearBtn = traceMount.querySelector('[data-om-tl-ann-delete="true"]');

    assert.equal(upBtn.classList.contains('is-active'), true);
    assert.equal(num5Btn.classList.contains('is-active'), true);
    assert.equal(accChip.classList.contains('is-active'), true);
    assert.equal(noteEl.value, 'Saved trace note');

    // Trigger save failure (ok: false) with pending busy check
    num2Btn.click();
    assert.equal(annSec.getAttribute('aria-busy'), 'true');
    assert.equal(num2Btn.disabled, true);
    assert.equal(upBtn.disabled, true);
    assert.equal(slowChip.disabled, true);
    assert.equal(customIn.disabled, true);
    assert.equal(addLblBtn.disabled, true);
    assert.equal(noteEl.disabled, true);
    assert.equal(saveBtn.disabled, true);
    assert.equal(clearBtn.disabled, true);
    assert.equal(statusEl.textContent, langCase.saving);

    // Duplicate click while busy must be ignored
    downBtn.click();
    slowChip.click();
    clearBtn.click();
    assert.equal(saveCallCount, 1);
    assert.equal(deleteCallCount, 0);

    releasePendingSave();
    await new Promise((r) => setTimeout(r, 15));

    // Controls re-enabled & reverted to committed state
    assert.equal(annSec.getAttribute('aria-busy'), 'false');
    assert.equal(num2Btn.disabled, false);
    assert.equal(saveBtn.disabled, false);
    assert.equal(clearBtn.disabled, false);
    assert.equal(
      num2Btn.classList.contains('is-active'),
      false,
      'failed numeric toggle must revert'
    );
    assert.equal(
      num5Btn.classList.contains('is-active'),
      true,
      'committed numeric score must stay active'
    );
    assert.equal(upBtn.classList.contains('is-active'), true);
    assert.equal(statusEl.classList.contains('is-error'), true);
    assert.ok(
      statusEl.textContent.includes(langCase.savePrefix),
      `expected "${langCase.savePrefix}" in "${statusEl.textContent}"`
    );
    assert.equal(broadcasted.length, 0, 'failed save must not broadcast ag:annotations-updated');

    // Explicit unsaved note edit preserved when chip save throws
    nextSaveBehavior = 'fail_throw';
    noteEl.value = 'Draft note kept on error';
    noteEl.dispatchEvent({ type: 'input' });
    slowChip.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(slowChip.classList.contains('is-active'), false, 'failed chip toggle must revert');
    assert.equal(accChip.classList.contains('is-active'), true, 'committed chip must stay active');
    assert.equal(
      noteEl.value,
      'Draft note kept on error',
      'explicit unsaved note must be preserved'
    );
    assert.equal(statusEl.classList.contains('is-error'), true);
    assert.ok(statusEl.textContent.includes(langCase.savePrefix));

    // Failed delete (rejected promise) keeps annotation intact, does NOT broadcast null, shows delete error
    clearBtn.click();
    assert.equal(annSec.getAttribute('aria-busy'), 'true');
    assert.equal(clearBtn.disabled, true);
    assert.equal(statusEl.textContent, langCase.clearing);
    // Duplicate delete click ignored
    clearBtn.click();
    assert.equal(deleteCallCount, 1);

    releasePendingDelete();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(annSec.getAttribute('aria-busy'), 'false');
    assert.equal(clearBtn.disabled, false);
    assert.equal(
      upBtn.classList.contains('is-active'),
      true,
      'failed delete must keep thumbs active'
    );
    assert.equal(
      num5Btn.classList.contains('is-active'),
      true,
      'failed delete must keep rating active'
    );
    assert.equal(
      accChip.classList.contains('is-active'),
      true,
      'failed delete must keep chip active'
    );
    assert.equal(statusEl.classList.contains('is-error'), true);
    assert.ok(
      statusEl.textContent.includes(langCase.delPrefix),
      `expected "${langCase.delPrefix}" in "${statusEl.textContent}"`
    );
    assert.equal(broadcasted.length, 0, 'failed delete must not broadcast null');

    traceCtrl.destroy();
  }
});

test('26. Request Ledger reverts optimistic controls on save failure, shows distinct delete-failure toast on delete error, and locks controls while busy', async () => {
  for (const langCase of [
    {
      lang: 'en',
      saveFailPrefix: 'Failed to save annotation:',
      delFailPrefix: 'Failed to clear annotation:',
      saving: 'Saving…',
      deleting: 'Clearing…'
    },
    {
      lang: 'zh-CN',
      saveFailPrefix: '保存标注失败：',
      delFailPrefix: '清除标注失败：',
      saving: '保存中…',
      deleting: '清除中…'
    },
    {
      lang: 'zh-TW',
      saveFailPrefix: '儲存標註失敗：',
      delFailPrefix: '清除標註失敗：',
      saving: '儲存中…',
      deleting: '清除中…'
    }
  ]) {
    const { doc, win } = createMockDom();
    const mount = doc.createElement('div');
    doc.body.appendChild(mount);

    const broadcasted = [];
    win.addEventListener('ag:annotations-updated', (ev) => broadcasted.push(ev.detail));

    let saveCalls = 0;
    let deleteCalls = 0;
    let releaseSave = null;
    let releaseDelete = null;
    let saveMode = 'pending_fail_res';
    let deleteMode = 'pending_fail_res';

    const rec = {
      callId: 'rt-err-call-1',
      cascadeId: 'sess-rt-err',
      stepIndex: 2,
      sessionTitle: 'Error Handling Session',
      model: 'claude-sonnet-4-5',
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200,
      durationSec: 1.2,
      outcomeStatus: 'final',
      timestamp: Date.UTC(2026, 9, 7, 11, 0, 0)
    };

    const tableCtrl = requestsTable.createRequestsTable(mount, {
      document: doc,
      window: win,
      lang: langCase.lang,
      initialWidth: 1200,
      pageSize: 10,
      debounceMs: 0,
      getRecords: () => [rec],
      resolveUnifiedSpeed: (r, opts) => core.computeUnifiedDisplaySpeed(r, opts),
      initialAnnotations: {
        byCallKey: {
          'rt-err-call-1': {
            count: 1,
            booleanValue: true,
            numericValue: 4,
            labels: ['helpful'],
            note: 'Committed ledger note',
            sentiment: 'positive'
          }
        }
      },
      onSaveAnnotation: async () => {
        saveCalls += 1;
        if (saveMode === 'pending_fail_res') {
          await new Promise((resolve) => {
            releaseSave = resolve;
          });
          return { ok: false, error: 'db_busy' };
        }
        if (saveMode === 'fail_throw') {
          throw new Error('save_crashed');
        }
        return { ok: true };
      },
      onDeleteAnnotation: async () => {
        deleteCalls += 1;
        if (deleteMode === 'pending_fail_res') {
          await new Promise((resolve) => {
            releaseDelete = resolve;
          });
          return { ok: false, error: 'delete_blocked' };
        }
        throw new Error('delete_crashed');
      }
    });

    // Expand row to render inline annotation panel
    const row = tableCtrl.shadow.querySelector('.rt-row');
    assert.ok(row);
    row.click();

    const annPanel = tableCtrl.shadow.querySelector('[data-rt-ann-panel="true"]');
    const upBtn = tableCtrl.shadow.querySelector('[data-rt-ann-bool="true"]');
    const downBtn = tableCtrl.shadow.querySelector('[data-rt-ann-bool="false"]');
    const num1Btn = tableCtrl.shadow.querySelector('[data-rt-ann-num="1"]');
    const num4Btn = tableCtrl.shadow.querySelector('[data-rt-ann-num="4"]');
    const helpfulChip = tableCtrl.shadow.querySelector('[data-rt-ann-chip="helpful"]');
    const slowChip = tableCtrl.shadow.querySelector('[data-rt-ann-chip="slow"]');
    const customIn = tableCtrl.shadow.querySelector('[data-rt-ann-custom-label="true"]');
    const addLblBtn = tableCtrl.shadow.querySelector('[data-rt-ann-add-label="true"]');
    const noteArea = tableCtrl.shadow.querySelector('[data-rt-ann-note="true"]');
    const saveBtn = tableCtrl.shadow.querySelector('[data-rt-ann-save="true"]');
    const delBtn = tableCtrl.shadow.querySelector('[data-rt-ann-delete="true"]');

    assert.equal(upBtn.classList.contains('is-active'), true);
    assert.equal(num4Btn.classList.contains('is-active'), true);
    assert.equal(helpfulChip.classList.contains('is-active'), true);
    assert.equal(noteArea.value, 'Committed ledger note');

    // Click thumbs down -> enters busy state and disables all annotation controls
    downBtn.click();
    assert.equal(annPanel.getAttribute('aria-busy'), 'true');
    assert.equal(upBtn.disabled, true);
    assert.equal(downBtn.disabled, true);
    assert.equal(num1Btn.disabled, true);
    assert.equal(slowChip.disabled, true);
    assert.equal(customIn.disabled, true);
    assert.equal(addLblBtn.disabled, true);
    assert.equal(noteArea.disabled, true);
    assert.equal(saveBtn.disabled, true);
    assert.equal(delBtn.disabled, true);
    assert.equal(saveBtn.textContent, langCase.saving);

    // Duplicate clicks while pending are ignored
    num1Btn.click();
    delBtn.click();
    assert.equal(saveCalls, 1);
    assert.equal(deleteCalls, 0);

    releaseSave();
    await new Promise((r) => setTimeout(r, 15));

    // Re-enabled, reverted to committed state, and shows save-failure toast
    assert.equal(annPanel.getAttribute('aria-busy'), 'false');
    assert.equal(downBtn.disabled, false);
    assert.equal(saveBtn.disabled, false);
    assert.equal(downBtn.classList.contains('is-active'), false, 'failed thumbs down must revert');
    assert.equal(
      upBtn.classList.contains('is-active'),
      true,
      'committed thumbs up must remain active'
    );
    assert.equal(num4Btn.classList.contains('is-active'), true);
    const toastAfterSaveFail = tableCtrl.shadow.querySelector('.rt-toast-bar.is-err');
    assert.ok(toastAfterSaveFail, 'error toast must appear on save failure');
    assert.ok(
      toastAfterSaveFail.textContent.includes(langCase.saveFailPrefix),
      `expected "${langCase.saveFailPrefix}" in "${toastAfterSaveFail.textContent}"`
    );
    assert.equal(broadcasted.length, 0);

    // Explicit unsaved note edit preserved when label chip save rejects
    saveMode = 'fail_throw';
    noteArea.value = 'Unsaved ledger note';
    noteArea.dispatchEvent({ type: 'input' });
    slowChip.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(slowChip.classList.contains('is-active'), false, 'failed chip toggle must revert');
    assert.equal(helpfulChip.classList.contains('is-active'), true);
    assert.equal(noteArea.value, 'Unsaved ledger note');

    // Failed delete keeps state intact, shows distinct delete-failure toast (NOT save-failure toast)
    delBtn.click();
    assert.equal(annPanel.getAttribute('aria-busy'), 'true');
    assert.equal(delBtn.disabled, true);
    assert.equal(delBtn.textContent, langCase.deleting);
    delBtn.click();
    assert.equal(deleteCalls, 1);

    releaseDelete();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(annPanel.getAttribute('aria-busy'), 'false');
    assert.equal(delBtn.disabled, false);
    assert.equal(
      upBtn.classList.contains('is-active'),
      true,
      'failed delete must keep thumbs active'
    );
    assert.equal(
      num4Btn.classList.contains('is-active'),
      true,
      'failed delete must keep rating active'
    );
    assert.equal(
      helpfulChip.classList.contains('is-active'),
      true,
      'failed delete must keep chip active'
    );
    const toastAfterDelFail = tableCtrl.shadow.querySelector('.rt-toast-bar.is-err');
    assert.ok(toastAfterDelFail, 'error toast must appear on delete failure');
    assert.ok(
      toastAfterDelFail.textContent.includes(langCase.delFailPrefix),
      `expected "${langCase.delFailPrefix}" in "${toastAfterDelFail.textContent}"`
    );
    assert.ok(
      !toastAfterDelFail.textContent.includes(langCase.saveFailPrefix),
      'delete failure toast must not use save failure copy'
    );
    assert.equal(broadcasted.length, 0, 'failed delete must not broadcast null');

    tableCtrl.destroy();
  }
});

test('27. Empty summary pruning (#89 contract): toggling off sole rating broadcasts null with count 0 and clears ghost badges', async () => {
  const annControllerMod = require('../src/renderer/annotation-state-controller');
  const savedSummaries = [];
  const ctrl = annControllerMod.createAnnotationStateController({
    callKey: 'empty-prune-call',
    initialSummary: { count: 1, booleanValue: true, numericValue: null, labels: [], note: '' },
    hydrated: true,
    onSaveSuccess: (_res, summary) => savedSummaries.push(summary)
  });

  // Toggle off the sole thumbs-up rating (local fallback path)
  const res = await ctrl.toggleBoolean(true);
  assert.equal(res.ok, true);
  assert.equal(res.summary, null, 'controller must normalize empty summary to null');
  assert.deepEqual(
    savedSummaries,
    [null],
    'onSaveSuccess must receive null when all fields are empty'
  );

  // Requests Table: toggling off sole rating broadcasts summary: null and removes collapsed badge
  const { doc, win } = createMockDom();
  const rtBroadcasts = [];
  win.addEventListener('ag:annotations-updated', (ev) => rtBroadcasts.push(ev.detail));
  const tableMount = doc.createElement('div');
  doc.body.appendChild(tableMount);
  const now = Date.UTC(2026, 9, 7, 12, 0, 0);
  const tableCtrl = requestsTable.createRequestsTable(tableMount, {
    document: doc,
    window: win,
    lang: 'en',
    initialWidth: 1200,
    pageSize: 10,
    debounceMs: 0,
    getRecords: () => [
      {
        callId: 'empty-rt-call-1',
        cascadeId: 'sess-empty-1',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        timestamp: now,
        inputTokens: 100,
        outputTokens: 50,
        outcomeStatus: 'final'
      }
    ],
    initialAnnotations: {
      byCallKey: {
        'empty-rt-call-1': {
          count: 1,
          booleanValue: true,
          numericValue: null,
          labels: [],
          note: ''
        }
      }
    },
    onSaveAnnotation: async () => ({
      ok: true,
      summary: { count: 0, booleanValue: null, numericValue: null, labels: [], note: '' }
    })
  });
  assert.equal(tableCtrl.shadow.querySelectorAll('.rt-ann-badge').length, 1);
  tableCtrl.shadow.querySelector('.rt-row').click();
  const upBtn = tableCtrl.shadow.querySelector('[data-rt-ann-bool="true"]');
  upBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rtBroadcasts.length, 1);
  assert.equal(
    rtBroadcasts[0].summary,
    null,
    'Requests Table must broadcast null on empty summary'
  );
  assert.equal(
    tableCtrl.shadow.querySelectorAll('.rt-ann-badge').length,
    0,
    'collapsed badge must disappear when sole rating is toggled off'
  );
  tableCtrl.destroy();

  // Execution Trace: ag:annotations-updated with empty summary object must clear cached state
  const annControllerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
    'utf8'
  );
  const traceSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
    'utf8'
  );
  const { doc: tDoc, win: tWin } = createMockDom();
  const sandbox = {
    window: tWin,
    document: tDoc,
    CustomEvent: tWin.CustomEvent,
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Promise,
    setTimeout,
    clearTimeout
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(annControllerSrc, sandbox);
  vm.runInNewContext(traceSrc, sandbox);
  const traceMount = tDoc.createElement('div');
  tDoc.body.appendChild(traceMount);
  const traceCtrl = sandbox.window.renderExecutionTraceInto(
    traceMount,
    {
      cascadeId: 'sess-empty-trace',
      executionTrace: {
        totalSpanSec: 1,
        nodes: [
          {
            id: 'node-e1',
            callId: 'empty-trace-call-1',
            cascadeId: 'sess-empty-trace',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now,
            endMs: now + 500,
            durationSec: 0.5,
            inputTokens: 100,
            outputTokens: 50,
            status: 'ok',
            turnIndex: 1,
            stepIndex: 0
          }
        ]
      }
    },
    {
      lang: 'en',
      active: true,
      initialAnnotations: {
        byCallKey: {
          'empty-trace-call-1': {
            count: 1,
            booleanValue: true,
            numericValue: null,
            labels: [],
            note: ''
          }
        }
      }
    }
  );
  traceCtrl.openEventDrawer('node-e1');
  assert.equal(
    traceMount.querySelector('[data-om-tl-ann-bool="true"]').classList.contains('is-active'),
    true
  );
  // Dispatch an external update with an empty summary object (count: 0)
  tWin.dispatchEvent(
    new tWin.CustomEvent('ag:annotations-updated', {
      detail: {
        sourceId: {},
        callKey: 'empty-trace-call-1',
        cascadeId: 'sess-empty-trace',
        stepIndex: 0,
        summary: { count: 0, booleanValue: null, numericValue: null, labels: [], note: '' }
      }
    })
  );
  assert.equal(
    traceMount.querySelector('[data-om-tl-ann-bool="true"]').classList.contains('is-active'),
    false,
    'Execution Trace must clear ghost state when receiving empty summary object'
  );
  traceCtrl.destroy();
});

test('28. Canonical callKey & step-wide clear (#90 contract): legacy records never persist synthetic DOM keys and step clear sends clearStep/scope and evicts step-bound call summaries', async () => {
  const { doc, win } = createMockDom();
  const savedPayloads = [];
  const deletedPayloads = [];
  const now = Date.UTC(2026, 9, 7, 13, 0, 0);
  const tableMount = doc.createElement('div');
  doc.body.appendChild(tableMount);
  const tableCtrl = requestsTable.createRequestsTable(tableMount, {
    document: doc,
    window: win,
    lang: 'en',
    initialWidth: 1200,
    pageSize: 10,
    debounceMs: 0,
    getRecords: () => [
      {
        // Legacy record with no callId and no callKey — only cascadeId + stepIndex
        cascadeId: 'sess-legacy-90',
        stepIndex: 3,
        model: 'claude-sonnet-4-5',
        timestamp: now,
        inputTokens: 200,
        outputTokens: 60,
        outcomeStatus: 'final'
      }
    ],
    onSaveAnnotation: async (payload) => {
      savedPayloads.push(payload);
      return {
        ok: true,
        summary: {
          count: 1,
          booleanValue: payload.booleanValue,
          numericValue: null,
          labels: [],
          note: ''
        }
      };
    },
    onDeleteAnnotation: async (payload) => {
      deletedPayloads.push(payload);
      return { ok: true, deleted: 1 };
    }
  });

  tableCtrl.shadow.querySelector('.rt-row').click();
  tableCtrl.shadow.querySelector('[data-rt-ann-bool="true"]').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(savedPayloads.length, 1);
  assert.equal(
    savedPayloads[0].callKey,
    '',
    'legacy record without callKey/callId must not persist synthetic DOM rowKey as callKey'
  );
  assert.equal(savedPayloads[0].cascadeId, 'sess-legacy-90');
  assert.equal(savedPayloads[0].stepIndex, 3);

  tableCtrl.shadow.querySelector('[data-rt-ann-delete="true"]').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(deletedPayloads.length, 1);
  assert.equal(deletedPayloads[0].callKey, '');
  assert.equal(deletedPayloads[0].clearStep, true, 'step-wide delete must include clearStep: true');
  assert.equal(deletedPayloads[0].scope, 'step', 'step-wide delete must include scope: "step"');
  tableCtrl.destroy();

  // Execution Trace: step-wide clear without callId sends clearStep/scope and evicts step-bound call summaries
  const annControllerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
    'utf8'
  );
  const traceSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
    'utf8'
  );
  const { doc: tDoc, win: tWin } = createMockDom();
  const sandbox = {
    window: tWin,
    document: tDoc,
    CustomEvent: tWin.CustomEvent,
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Promise,
    setTimeout,
    clearTimeout
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(annControllerSrc, sandbox);
  vm.runInNewContext(traceSrc, sandbox);

  const traceDelPayloads = [];
  const traceMount = tDoc.createElement('div');
  tDoc.body.appendChild(traceMount);
  const traceCtrl = sandbox.window.renderExecutionTraceInto(
    traceMount,
    {
      cascadeId: 'sess-step-clear',
      executionTrace: {
        totalSpanSec: 2,
        nodes: [
          {
            id: 'node-unbound',
            cascadeId: 'sess-step-clear',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now,
            endMs: now + 500,
            durationSec: 0.5,
            inputTokens: 100,
            outputTokens: 20,
            status: 'ok',
            turnIndex: 1,
            stepIndex: 4
          },
          {
            id: 'node-bound',
            callId: 'bound-call-step-4',
            cascadeId: 'sess-step-clear',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now + 600,
            endMs: now + 1000,
            durationSec: 0.4,
            inputTokens: 100,
            outputTokens: 20,
            status: 'ok',
            turnIndex: 1,
            stepIndex: 4
          }
        ]
      }
    },
    {
      lang: 'en',
      active: true,
      initialAnnotations: {
        byCallKey: {
          'bound-call-step-4': {
            count: 1,
            booleanValue: true,
            numericValue: 5,
            labels: ['accurate'],
            note: 'Bound note',
            annotations: [{ cascadeId: 'sess-step-clear', stepIndex: 4 }]
          }
        },
        byCascadeStep: {
          'sess-step-clear#4': {
            count: 1,
            booleanValue: true,
            numericValue: 5,
            labels: ['accurate'],
            note: 'Bound note'
          }
        }
      },
      onDeleteAnnotation: async (payload) => {
        traceDelPayloads.push(payload);
        return { ok: true, deleted: 1 };
      }
    }
  );

  traceCtrl.openEventDrawer('node-unbound');
  traceMount.querySelector('[data-om-tl-ann-delete="true"]').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(traceDelPayloads.length, 1);
  assert.equal(traceDelPayloads[0].clearStep, true);
  assert.equal(traceDelPayloads[0].scope, 'step');

  // Opening the bound node on the same step must see its cached summary evicted
  traceCtrl.openEventDrawer('node-bound');
  assert.equal(
    traceMount.querySelector('[data-om-tl-ann-bool="true"]').classList.contains('is-active'),
    false,
    'step-wide clear must evict matching step-bound entries from annotationsByCallKey'
  );
  traceCtrl.destroy();
});

test('29. Detached controller dispose() race: collapsing and re-expanding same row or reopening same trace event ignores stale in-flight requests', async () => {
  const { doc, win } = createMockDom();
  const broadcasts = [];
  win.addEventListener('ag:annotations-updated', (ev) => broadcasts.push(ev.detail));

  let releaseStaleSave = null;
  let saveCalls = 0;
  const now = Date.UTC(2026, 9, 7, 14, 0, 0);
  const tableMount = doc.createElement('div');
  doc.body.appendChild(tableMount);
  const tableCtrl = requestsTable.createRequestsTable(tableMount, {
    document: doc,
    window: win,
    lang: 'en',
    initialWidth: 1200,
    pageSize: 10,
    debounceMs: 0,
    getRecords: () => [
      {
        callId: 'race-row-1',
        cascadeId: 'sess-race-1',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        timestamp: now,
        inputTokens: 100,
        outputTokens: 50,
        outcomeStatus: 'final'
      }
    ],
    onSaveAnnotation: async () => {
      saveCalls += 1;
      await new Promise((resolve) => {
        releaseStaleSave = resolve;
      });
      return { ok: false, error: 'stale_save_should_be_ignored' };
    }
  });

  // Expand row, start save, then collapse and immediately re-expand the SAME row
  tableCtrl.shadow.querySelector('.rt-row').click();
  tableCtrl.shadow.querySelector('[data-rt-ann-bool="true"]').click();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(saveCalls, 1);
  // Collapse
  tableCtrl.shadow.querySelector('.rt-row').click();
  // Re-expand same row (expandedCallId matches detailRecKey again!)
  tableCtrl.shadow.querySelector('.rt-row').click();

  // Now resolve the old detached controller's in-flight save failure
  releaseStaleSave();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(
    tableCtrl.shadow.querySelector('.rt-toast-bar.is-err'),
    null,
    'disposed old detail controller must not show error toast after row collapse & re-expand'
  );
  assert.equal(broadcasts.length, 0);
  tableCtrl.destroy();

  // Execution Trace: close and reopen same event while stale save is in flight
  const annControllerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
    'utf8'
  );
  const traceSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
    'utf8'
  );
  const { doc: tDoc, win: tWin } = createMockDom();
  const traceBroadcasts = [];
  tWin.addEventListener('ag:annotations-updated', (ev) => traceBroadcasts.push(ev.detail));
  const sandbox = {
    window: tWin,
    document: tDoc,
    CustomEvent: tWin.CustomEvent,
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Promise,
    setTimeout,
    clearTimeout
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(annControllerSrc, sandbox);
  vm.runInNewContext(traceSrc, sandbox);

  let releaseStaleTraceSave = null;
  const traceMount = tDoc.createElement('div');
  tDoc.body.appendChild(traceMount);
  const traceCtrl = sandbox.window.renderExecutionTraceInto(
    traceMount,
    {
      cascadeId: 'sess-trace-race',
      executionTrace: {
        totalSpanSec: 1,
        nodes: [
          {
            id: 'node-race-1',
            callId: 'trace-race-call-1',
            cascadeId: 'sess-trace-race',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now,
            endMs: now + 500,
            durationSec: 0.5,
            inputTokens: 100,
            outputTokens: 50,
            status: 'ok',
            turnIndex: 1,
            stepIndex: 0
          }
        ]
      }
    },
    {
      lang: 'en',
      active: true,
      onSaveAnnotation: async () => {
        await new Promise((resolve) => {
          releaseStaleTraceSave = resolve;
        });
        return {
          ok: true,
          summary: { count: 1, booleanValue: true, numericValue: null, labels: [], note: 'stale' }
        };
      }
    }
  );

  traceCtrl.openEventDrawer('node-race-1');
  traceMount.querySelector('[data-om-tl-ann-bool="true"]').click();
  await new Promise((r) => setTimeout(r, 5));
  // Reopen same event drawer (disposes previous controller)
  traceCtrl.openEventDrawer('node-race-1');
  assert.equal(typeof releaseStaleTraceSave, 'function');
  releaseStaleTraceSave();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    traceBroadcasts.length,
    0,
    'disposed trace controller must not broadcast stale save after reopening same event'
  );
  assert.equal(
    traceMount.querySelector('[data-om-tl-ann-bool="true"]').classList.contains('is-active'),
    false,
    'disposed trace controller must not pollute reopened event UI'
  );
  traceCtrl.destroy();
});

test('30. hydrate() vs remove() resurrection race & setNoteDraft() busy guard', async () => {
  const annControllerMod = require('../src/renderer/annotation-state-controller');
  let releaseHydrate = null;
  let releaseDelete = null;
  let hydratedCalls = 0;

  const ctrl = annControllerMod.createAnnotationStateController({
    callKey: 'resurrect-call-1',
    initialSummary: {
      count: 1,
      booleanValue: true,
      numericValue: 4,
      labels: ['helpful'],
      note: 'Old note'
    },
    hydrated: false,
    hydrate: async () => {
      await new Promise((resolve) => {
        releaseHydrate = resolve;
      });
      return {
        summary: {
          count: 1,
          booleanValue: true,
          numericValue: 5,
          labels: ['accurate'],
          note: 'Stale hydrated note'
        }
      };
    },
    delete: async () => {
      await new Promise((resolve) => {
        releaseDelete = resolve;
      });
      return { ok: true, deleted: 1 };
    },
    onHydrated: () => {
      hydratedCalls += 1;
    }
  });

  // Start initial hydrate, then before it resolves, user clicks remove()
  const hydratePromise = ctrl.hydrate();
  const removePromise = ctrl.remove();

  // While remove() is busy, setNoteDraft() must be ignored
  assert.equal(ctrl.isBusy(), true);
  ctrl.setNoteDraft('Typed while busy');
  assert.equal(
    ctrl.getState().draft.note,
    'Old note',
    'setNoteDraft must be ignored while controller is busy'
  );

  // Finish remove() first, then resolve the stale hydrate()
  releaseDelete();
  const delRes = await removePromise;
  assert.equal(delRes.ok, true);
  assert.equal(ctrl.getState().committed.booleanValue, null);
  assert.equal(ctrl.getState().draft.note, '');

  releaseHydrate();
  const hydRes = await hydratePromise;
  assert.equal(hydRes, null, 'stale hydrate resolving after remove must be ignored');
  assert.equal(hydratedCalls, 0, 'onHydrated must not fire for invalidated hydrate');
  assert.equal(
    ctrl.getState().committed.booleanValue,
    null,
    'deleted annotation must not be resurrected'
  );
  assert.equal(ctrl.getState().committed.numericValue, null);
  assert.deepEqual(ctrl.getState().committed.labels, []);
  assert.equal(ctrl.getState().draft.note, '');
});

test('31. Null-safe annCtrlMod: isolated VM without AGAnnotationStateController does not throw TypeError', async () => {
  const { doc, win } = createMockDom();
  const now = Date.UTC(2026, 9, 7, 15, 0, 0);

  // Isolated VM for requests-table.js without AGAnnotationStateController or require
  const rtSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'requests-table.js'),
    'utf8'
  );
  const rtSandbox = {
    window: win,
    document: doc,
    CustomEvent: win.CustomEvent,
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Promise,
    setTimeout,
    clearTimeout
  };
  rtSandbox.globalThis = rtSandbox;
  vm.runInNewContext(rtSrc, rtSandbox);

  const tableMount = doc.createElement('div');
  doc.body.appendChild(tableMount);
  const tableCtrl = rtSandbox.AGRequestsTable.createRequestsTable(tableMount, {
    document: doc,
    window: win,
    lang: 'en',
    initialWidth: 1200,
    pageSize: 10,
    debounceMs: 0,
    getRecords: () => [
      {
        callId: 'iso-call-1',
        cascadeId: 'sess-iso',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        timestamp: now,
        inputTokens: 100,
        outputTokens: 50,
        outcomeStatus: 'final'
      }
    ]
  });
  assert.doesNotThrow(() => {
    tableCtrl.shadow.querySelector('.rt-row').click();
    tableCtrl.shadow.querySelector('[data-rt-ann-bool="true"]').click();
    tableCtrl.shadow.querySelector('[data-rt-ann-save="true"]').click();
    tableCtrl.shadow.querySelector('[data-rt-ann-delete="true"]').click();
  });
  tableCtrl.destroy();

  // Isolated VM for execution-trace.js without AGAnnotationStateController
  const traceSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
    'utf8'
  );
  const { doc: tDoc, win: tWin } = createMockDom();
  const traceSandbox = {
    window: tWin,
    document: tDoc,
    CustomEvent: tWin.CustomEvent,
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Promise,
    setTimeout,
    clearTimeout
  };
  traceSandbox.globalThis = traceSandbox;
  vm.runInNewContext(traceSrc, traceSandbox);

  const traceMount = tDoc.createElement('div');
  tDoc.body.appendChild(traceMount);
  const traceCtrl = traceSandbox.window.renderExecutionTraceInto(
    traceMount,
    {
      cascadeId: 'sess-iso-trace',
      executionTrace: {
        totalSpanSec: 1,
        nodes: [
          {
            id: 'node-iso-1',
            callId: 'iso-trace-call-1',
            cascadeId: 'sess-iso-trace',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now,
            endMs: now + 500,
            durationSec: 0.5,
            inputTokens: 100,
            outputTokens: 50,
            status: 'ok',
            turnIndex: 1,
            stepIndex: 0
          }
        ]
      }
    },
    { lang: 'en', active: true }
  );
  assert.doesNotThrow(() => {
    traceCtrl.openEventDrawer('node-iso-1');
    traceMount.querySelector('[data-om-tl-ann-bool="true"]').click();
    traceMount.querySelector('[data-om-tl-ann-save="true"]').click();
    traceMount.querySelector('[data-om-tl-ann-delete="true"]').click();
  });
  traceCtrl.destroy();
});

test('32. Unbound empty summary does not evict bound call summaries without clearStep === true, and stepIndex 0 eviction ignores null/empty/boolean stepIndex', async () => {
  const annControllerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'annotation-state-controller.js'),
    'utf8'
  );
  const traceSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
    'utf8'
  );
  const now = Date.UTC(2026, 9, 15, 10, 0, 0);

  // --- Part A: Execution Trace ---
  const { doc: tDoc, win: tWin } = createMockDom();
  const traceSandbox = {
    window: tWin,
    document: tDoc,
    CustomEvent: tWin.CustomEvent,
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Promise,
    setTimeout,
    clearTimeout
  };
  traceSandbox.globalThis = traceSandbox;
  vm.runInNewContext(annControllerSrc, traceSandbox);
  vm.runInNewContext(traceSrc, traceSandbox);

  const traceBroadcasts = [];
  const traceMount = tDoc.createElement('div');
  tDoc.body.appendChild(traceMount);
  tWin.addEventListener('ag:annotations-updated', (ev) => {
    if (ev.detail && ev.detail.sourceId === traceMount) {
      traceBroadcasts.push(ev.detail);
    }
  });
  const traceCtrl = traceSandbox.window.renderExecutionTraceInto(
    traceMount,
    {
      cascadeId: 'sess-gate',
      executionTrace: {
        totalSpanSec: 3,
        nodes: [
          {
            id: 'node-unbound-0',
            cascadeId: 'sess-gate',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now,
            endMs: now + 500,
            durationSec: 0.5,
            status: 'ok',
            turnIndex: 1,
            stepIndex: 0
          },
          {
            id: 'node-bound-0',
            callId: 'call-step0',
            cascadeId: 'sess-gate',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now + 500,
            endMs: now + 1000,
            durationSec: 0.5,
            status: 'ok',
            turnIndex: 1,
            stepIndex: 0
          },
          {
            id: 'node-bound-null',
            callId: 'call-step-null',
            cascadeId: 'sess-gate',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now + 1000,
            endMs: now + 1500,
            durationSec: 0.5,
            status: 'ok',
            turnIndex: 1
          },
          {
            id: 'node-bound-empty',
            callId: 'call-step-empty',
            cascadeId: 'sess-gate',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now + 1500,
            endMs: now + 2000,
            durationSec: 0.5,
            status: 'ok',
            turnIndex: 1
          },
          {
            id: 'node-bound-bool',
            callId: 'call-step-bool',
            cascadeId: 'sess-gate',
            lane: 'model',
            category: 'assistant',
            label: 'claude-sonnet-4-5',
            startMs: now + 2000,
            endMs: now + 2500,
            durationSec: 0.5,
            status: 'ok',
            turnIndex: 1
          }
        ]
      }
    },
    {
      lang: 'en',
      active: true,
      initialAnnotations: {
        byCallKey: {
          'call-step0': {
            count: 1,
            booleanValue: true,
            numericValue: 5,
            labels: [],
            note: 'step 0 bound',
            annotations: [{ cascadeIdLower: 'sess-gate', stepIndex: 0 }]
          },
          'call-step-null': {
            count: 1,
            booleanValue: true,
            numericValue: 4,
            labels: [],
            note: 'null step',
            annotations: [{ cascadeIdLower: 'sess-gate', stepIndex: null }]
          },
          'call-step-empty': {
            count: 1,
            booleanValue: true,
            numericValue: 3,
            labels: [],
            note: 'empty step',
            annotations: [{ cascadeIdLower: 'sess-gate', stepIndex: '' }]
          },
          'call-step-bool': {
            count: 1,
            booleanValue: true,
            numericValue: 2,
            labels: [],
            note: 'bool step',
            annotations: [{ cascadeIdLower: 'sess-gate', stepIndex: false }]
          }
        },
        byUnboundCascadeStep: {
          'sess-gate#0': {
            count: 1,
            booleanValue: true,
            numericValue: null,
            labels: [],
            note: ''
          }
        }
      },
      annotationsApi: {
        upsert: async () => ({ ok: true, summary: null }),
        delete: async () => ({ ok: true, deleted: 1 })
      }
    }
  );

  // 1) Toggling off sole rating on unbound step 0 broadcasts summary: null WITHOUT clearStep: true
  traceCtrl.openEventDrawer('node-unbound-0');
  const tUpBtn = traceMount.querySelector('[data-om-tl-ann-bool="true"]');
  assert.ok(tUpBtn && tUpBtn.classList.contains('is-active'));
  tUpBtn.click();
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(traceBroadcasts.length, 1);
  assert.equal(traceBroadcasts[0].summary, null);
  assert.notEqual(traceBroadcasts[0].clearStep, true, 'toggle-off must not set clearStep: true');

  // Bound call on step 0 MUST still be intact
  traceCtrl.openEventDrawer('node-bound-0');
  assert.ok(
    traceMount.querySelector('[data-om-tl-ann-num="5"]').classList.contains('is-active'),
    'unbound empty save must not evict step-bound call summary in Execution Trace'
  );

  // 2) External event with summary: null and NO clearStep: true must NOT evict step-bound call summary
  tWin.dispatchEvent(
    new tWin.CustomEvent('ag:annotations-updated', {
      detail: {
        sourceId: 'other-panel',
        callKey: '',
        cascadeId: 'sess-gate',
        stepIndex: 0,
        summary: null
      }
    })
  );
  traceCtrl.openEventDrawer('node-bound-0');
  assert.ok(
    traceMount.querySelector('[data-om-tl-ann-num="5"]').classList.contains('is-active'),
    'external unbound null summary without clearStep must not evict bound call summary'
  );

  // 3) Explicit Clear on unbound step 0 MUST broadcast clearStep: true and evict stepIndex === 0 ONLY
  traceCtrl.openEventDrawer('node-unbound-0');
  traceMount.querySelector('[data-om-tl-ann-delete="true"]').click();
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(traceBroadcasts.length, 2);
  assert.equal(traceBroadcasts[1].clearStep, true, 'explicit step clear must pass clearStep: true');
  assert.equal(traceBroadcasts[1].summary, null);

  traceCtrl.openEventDrawer('node-bound-0');
  assert.equal(
    traceMount.querySelector('[data-om-tl-ann-num="5"]').classList.contains('is-active'),
    false,
    'explicit clearStep: true must evict bound call summary with stepIndex === 0'
  );
  traceCtrl.openEventDrawer('node-bound-null');
  assert.equal(
    traceMount.querySelector('[data-om-tl-ann-num="4"]').classList.contains('is-active'),
    true,
    'stepIndex: null must not be coerced to 0 and evicted'
  );
  traceCtrl.openEventDrawer('node-bound-empty');
  assert.equal(
    traceMount.querySelector('[data-om-tl-ann-num="3"]').classList.contains('is-active'),
    true,
    'stepIndex: "" must not be coerced to 0 and evicted'
  );
  traceCtrl.openEventDrawer('node-bound-bool');
  assert.equal(
    traceMount.querySelector('[data-om-tl-ann-num="2"]').classList.contains('is-active'),
    true,
    'stepIndex: false must not be coerced to 0 and evicted'
  );
  traceCtrl.destroy();

  // --- Part B: Request Ledger ---
  const { doc: rDoc, win: rWin } = createMockDom();
  const rMount = rDoc.createElement('div');
  rDoc.body.appendChild(rMount);
  const rtRecords = [
    {
      callId: 'call-step0',
      callKey: 'call-step0',
      cascadeId: 'sess-gate',
      stepIndex: 0,
      model: 'claude-sonnet-4-5',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      timestamp: now
    },
    {
      callId: 'call-step-null',
      callKey: 'call-step-null',
      cascadeId: 'sess-gate',
      model: 'claude-sonnet-4-5',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      timestamp: now - 1000
    },
    {
      callId: 'call-step-empty',
      callKey: 'call-step-empty',
      cascadeId: 'sess-gate',
      model: 'claude-sonnet-4-5',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      timestamp: now - 2000
    },
    {
      callId: 'call-step-bool',
      callKey: 'call-step-bool',
      cascadeId: 'sess-gate',
      model: 'claude-sonnet-4-5',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      timestamp: now - 3000
    }
  ];
  const tbl = requestsTable.createRequestsTable(rMount, {
    document: rDoc,
    window: rWin,
    initialWidth: 1200,
    getRecords: () => rtRecords,
    resolveUnifiedSpeed: (rec, opts) => core.computeUnifiedDisplaySpeed(rec, opts),
    initialAnnotations: {
      byCallKey: {
        'call-step0': {
          count: 1,
          booleanValue: true,
          numericValue: 5,
          labels: [],
          note: 'step 0 bound',
          annotations: [{ cascadeIdLower: 'sess-gate', stepIndex: 0 }]
        },
        'call-step-null': {
          count: 1,
          booleanValue: true,
          numericValue: 4,
          labels: [],
          note: 'null step',
          annotations: [{ cascadeIdLower: 'sess-gate', stepIndex: null }]
        },
        'call-step-empty': {
          count: 1,
          booleanValue: true,
          numericValue: 3,
          labels: [],
          note: 'empty step',
          annotations: [{ cascadeIdLower: 'sess-gate', stepIndex: '' }]
        },
        'call-step-bool': {
          count: 1,
          booleanValue: true,
          numericValue: 2,
          labels: [],
          note: 'bool step',
          annotations: [{ cascadeIdLower: 'sess-gate', stepIndex: false }]
        }
      },
      byUnboundCascadeStep: {
        'sess-gate#0': {
          count: 1,
          booleanValue: true,
          numericValue: null,
          labels: [],
          note: ''
        }
      }
    }
  });

  // External unbound null summary WITHOUT clearStep: true must NOT evict call-step0
  rWin.dispatchEvent(
    new rWin.CustomEvent('ag:annotations-updated', {
      detail: {
        sourceId: 'other-panel',
        callKey: '',
        cascadeId: 'sess-gate',
        stepIndex: 0,
        summary: null
      }
    })
  );
  assert.equal(
    tbl.shadow.querySelectorAll('.rt-ann-badge').length,
    4,
    'unbound empty summary without clearStep must preserve all 4 bound badges in RequestsTable'
  );

  // External unbound null summary WITH clearStep: true must evict ONLY call-step0 (not null/""/false)
  rWin.dispatchEvent(
    new rWin.CustomEvent('ag:annotations-updated', {
      detail: {
        sourceId: 'other-panel',
        callKey: '',
        cascadeId: 'sess-gate',
        stepIndex: 0,
        summary: null,
        clearStep: true
      }
    })
  );
  assert.equal(
    tbl.shadow.querySelectorAll('.rt-ann-badge').length,
    3,
    'clearStep: true on step 0 must evict only stepIndex === 0 and preserve null/""/false stepIndex entries'
  );
  tbl.destroy();
});

test('33. loadAnnotationsIndexSync falls back to single paginated scan above threshold and preserves exact summaries', () => {
  const { DatabaseSync } = require('node:sqlite');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ann-single-scan-test-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const baseTs = Date.UTC(2026, 10, 5, 8, 0, 0);

    const calls = [];
    for (let i = 0; i < 2500; i++) {
      calls.push({
        callId: `scan-call-${String(i).padStart(4, '0')}`,
        cascadeId: `sess-scan-${i}`,
        stepIndex: i % 5,
        source: 'desktop',
        model: 'gemini-2.5-pro',
        outcomeStatus: 'final',
        inputTokens: 500,
        outputTokens: 100,
        durationSec: 1.0,
        timestamp: baseTs + i * 1000
      });
    }
    seedSqliteLedger(ledgerJsonPath, calls);

    for (let i = 0; i < 25; i++) {
      upsertRequestAnnotation(
        {
          callKey: `scan-call-${String(i * 100).padStart(4, '0')}`,
          booleanValue: i % 2 === 0,
          note: `note-${i}`
        },
        { ledgerJsonPath }
      );
    }
    for (let i = 0; i < 5; i++) {
      upsertRequestAnnotation(
        {
          callKey: '',
          cascadeId: `sess-unbound-step-${i}`,
          stepIndex: i,
          booleanValue: true,
          note: `unbound-${i}`
        },
        { ledgerJsonPath }
      );
    }

    const makeCountingDbClass = () => {
      const queries = [];
      class CountingDatabaseSync extends DatabaseSync {
        prepare(sql) {
          const stmt = super.prepare(sql);
          const text = String(sql || '');
          if (/^\s*SELECT\b/i.test(text)) {
            const origAll = stmt.all.bind(stmt);
            stmt.all = (...args) => {
              queries.push(text);
              return origAll(...args);
            };
          }
          return stmt;
        }
      }
      return { CountingDatabaseSync, queries };
    };

    // Empty explicit targeted arrays must return empty index with 0 SQL SELECTs
    {
      const { CountingDatabaseSync, queries } = makeCountingDbClass();
      const emptyIdx = loadAnnotationsIndexSync(ledgerJsonPath, {
        DatabaseSync: CountingDatabaseSync,
        callKeys: [],
        cascadeSteps: []
      });
      assert.deepEqual(emptyIdx, { byCallKey: {}, byCascadeStep: {}, byUnboundCascadeStep: {} });
      assert.equal(queries.length, 0);
    }

    // Small targeted request stays in targeted IN / OR mode
    {
      const { CountingDatabaseSync, queries } = makeCountingDbClass();
      const smallIdx = loadAnnotationsIndexSync(ledgerJsonPath, {
        DatabaseSync: CountingDatabaseSync,
        callKeys: ['scan-call-0000', 'scan-call-0100'],
        cascadeSteps: ['sess-unbound-step-0#0']
      });
      assert.equal(queries.length, 2, 'small targeted lookup should run 1 IN + 1 step query');
      assert.match(queries[0], /\bcall_key\s+IN\b/i);
      assert.match(queries[1], /\bcascade_id_lower\s*=\s*\?\s+AND\s+step_index\s*=\s*\?/i);
      assert.equal(smallIdx.byCallKey['scan-call-0000'].note, 'note-0');
      assert.equal(smallIdx.byCallKey['scan-call-0100'].note, 'note-1');
      assert.equal(smallIdx.byUnboundCascadeStep['sess-unbound-step-0#0'].note, 'unbound-0');
    }

    // Large targeted request (2,500 keys + 2,500 steps) falls back to 1 paginated scan
    const allCallKeys = calls.map((c) => c.callId);
    const allSteps = calls.map((c) => `${c.cascadeId}#${c.stepIndex}`);
    const { CountingDatabaseSync: LargeCountingDb, queries: largeQueries } = makeCountingDbClass();
    const largeIdx = loadAnnotationsIndexSync(ledgerJsonPath, {
      DatabaseSync: LargeCountingDb,
      callKeys: allCallKeys,
      cascadeSteps: allSteps
    });
    assert.equal(
      largeQueries.length,
      1,
      `large targeted request must fall back to 1 paginated scan, got ${largeQueries.length}`
    );
    assert.match(largeQueries[0], /\bORDER\s+BY\s+rowid\s+ASC\s+LIMIT\s+\?/i);

    const untargetedIdx = loadAnnotationsIndexSync(ledgerJsonPath);
    assert.deepEqual(
      largeIdx,
      untargetedIdx,
      'single-scan fallback index must match untargeted loadAnnotationsIndexSync exactly'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
