'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  LEDGER_EXPORT_ERROR_CODES,
  classifyLedgerExportError,
  buildLedgerExportErrorResponse
} = require('../lib/meter-ledger-export');
const { createLiveRequestHandler } = require('../lib/live-host');
const { getPricingLedgerSqlitePath } = require('../lib/meter-storage');
const exportControllerMod = require('../src/renderer/ledger-export-controller.js');
const requestsTableMod = require('../src/renderer/requests-table.js');
const reqSortDropdownMod = require('../src/renderer/req-sort-dropdown.js');

const ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'ag-ledger-export-ux-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { fn, runAt: now + Number(delay || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += Number(ms || 0);
      for (const [id, entry] of Array.from(timers.entries())) {
        if (entry.runAt <= now) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
    pendingCount() {
      return timers.size;
    }
  };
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

  function matchSimple(el, sel) {
    let rem = sel;
    const attrRe = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
    let m;
    while ((m = attrRe.exec(sel)) !== null) {
      const [, attr, expected] = m;
      const actual = el.getAttribute(attr);
      if (actual == null) return false;
      if (expected !== undefined && actual !== expected) return false;
      rem = rem.replace(m[0], '');
    }
    const idM = rem.match(/#([\w-]+)/);
    if (idM) {
      if (el.id !== idM[1]) return false;
      rem = rem.replace(idM[0], '');
    }
    for (const cm of rem.matchAll(/\.([\w-]+)/g)) {
      if (!el.classList.contains(cm[1])) return false;
      rem = rem.replace(cm[0], '');
    }
    const tag = rem.trim();
    if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    return true;
  }

  function matchSingle(el, sel) {
    if (!sel) return false;
    const parts = sel.split(/\s+/).filter(Boolean);
    if (parts.length > 1) {
      if (!matchSimple(el, parts[parts.length - 1])) return false;
      let cur = el.parentNode;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchSimple(cur, parts[i])) cur = cur.parentNode;
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    }
    return matchSimple(el, sel);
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
      this.style = {};
      this._className = '';
      this.classList = new MockClassList(this);
      this._textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.title = '';
      this.scrollTop = 0;
      this.scrollHeight = 1000;
      this.clientHeight = 500;
      this.clientWidth = 1200;
      this.shadowRoot = null;
      this.host = null;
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
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      newNode.parentNode = this;
      newNode.parentElement = this.nodeType === 1 ? this : null;
      this.children.splice(idx, 0, newNode);
      return newNode;
    }
    replaceChildren(...nodes) {
      for (const ch of this.children) {
        ch.parentNode = null;
        ch.parentElement = null;
      }
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
      this.parentElement = null;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      const event = {
        type: ev.type,
        key: ev.key,
        target: ev.target || this,
        stopped: false,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.stopped = true;
        },
        composedPath() {
          const p = [];
          let cur = this.target;
          while (cur) {
            p.push(cur);
            cur = cur.parentNode || cur.host || null;
          }
          return p;
        }
      };
      let cur = this;
      while (cur && !event.stopped) {
        for (const fn of Array.from(cur.listeners.get(event.type) || [])) fn(event);
        cur = cur.parentNode;
      }
      return !event.defaultPrevented;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', target: this });
    }
    matches(selector) {
      return String(selector)
        .split(',')
        .map((s) => s.trim())
        .some((sel) => matchSingle(this, sel));
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children) {
          if (ch.matches(selector)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const docListeners = new Map();
  const doc = {
    nodeType: 9,
    activeElement: null,
    head: null,
    body: null,
    createElement(tag) {
      return new MockNode(tag, doc, 1);
    },
    createElementNS(_ns, tag) {
      return new MockNode(tag, doc, 1);
    },
    createDocumentFragment() {
      return new MockNode('#fragment', doc, 11);
    },
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t).add(fn);
    },
    removeEventListener(t, fn) {
      docListeners.get(t)?.delete(fn);
    }
  };
  doc.head = new MockNode('head', doc, 1);
  doc.body = new MockNode('body', doc, 1);
  return { doc, win: { navigator: { clipboard: { writeText: async () => {} } } } };
}

test('1. structured error classifier maps backend, SQLite, OS filesystem, and unknown errors into closed set', () => {
  assert.deepEqual(LEDGER_EXPORT_ERROR_CODES, [
    'export_unavailable',
    'save_dialog_unavailable',
    'invalid_save_path',
    'archive_read_failed',
    'storage_write_failed',
    'blob_download_failed',
    'unknown'
  ]);

  assert.deepEqual(classifyLedgerExportError('export_api_unavailable'), {
    errorCode: 'export_unavailable',
    retryable: false
  });
  assert.deepEqual(classifyLedgerExportError('save_dialog_required'), {
    errorCode: 'save_dialog_unavailable',
    retryable: false
  });
  assert.deepEqual(classifyLedgerExportError('save_dialog_unavailable'), {
    errorCode: 'save_dialog_unavailable',
    retryable: false
  });
  assert.deepEqual(classifyLedgerExportError('invalid_save_path'), {
    errorCode: 'invalid_save_path',
    retryable: false
  });
  assert.deepEqual(classifyLedgerExportError(new Error('sqlite_cold_archive_read_failed')), {
    errorCode: 'archive_read_failed',
    retryable: true
  });
  assert.deepEqual(classifyLedgerExportError(new Error('sqlite_hot_stream_failed')), {
    errorCode: 'archive_read_failed',
    retryable: true
  });

  const eacces = Object.assign(new Error('EACCES: permission denied, open /secret/path.csv'), {
    code: 'EACCES',
    syscall: 'open'
  });
  assert.deepEqual(classifyLedgerExportError(eacces), {
    errorCode: 'storage_write_failed',
    retryable: true
  });

  const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  assert.deepEqual(classifyLedgerExportError(enospc), {
    errorCode: 'storage_write_failed',
    retryable: true
  });

  assert.deepEqual(classifyLedgerExportError('blob_download_failed'), {
    errorCode: 'blob_download_failed',
    retryable: true
  });

  const unknownErr = new Error('totally unexpected internal boom at /private/file.js:99');
  const unknownRes = buildLedgerExportErrorResponse(unknownErr);
  assert.deepEqual(unknownRes, {
    ok: false,
    canceled: false,
    empty: false,
    errorCode: 'unknown',
    retryable: true
  });
  assert.equal('error' in unknownRes, false, 'structured response must not leak raw error string');
});

test('2. live-host /export-ledger returns structured archive_read_failed without leaking raw SQLite message', async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
  fs.writeFileSync(getPricingLedgerSqlitePath(ledgerJsonPath), 'corrupted'.repeat(128));

  const prevAgDir = process.env.AG_DIR;
  process.env.AG_DIR = tmpDir;
  t.after(() => {
    if (prevAgDir === undefined) delete process.env.AG_DIR;
    else process.env.AG_DIR = prevAgDir;
  });

  const secret = 'test-export-token';
  const origin = 'http://127.0.0.1:43211';
  const handler = createLiveRequestHandler({
    secret,
    getAllowedOrigins: () => new Set([origin])
  });

  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/export-ledger`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      'X-AG-Context-Token': secret
    },
    body: JSON.stringify({ format: 'csv' })
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.errorCode, 'archive_read_failed');
  assert.equal(body.retryable, true);
  assert.equal(JSON.stringify(body).includes('sqlite_hot_stream_failed'), false);
});

test('3. shared export controller enforces single-flight lock, silent cancel, retry replay, dismiss, and persistent errors vs 3000ms success auto-dismiss', async () => {
  const timers = createFakeTimers();
  const states = [];
  let resolveRun = null;
  let calls = [];

  const ctrl = exportControllerMod.createLedgerExportController({
    successAutoDismissMs: 3000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    translate: (k) =>
      ({
        'ledgerExport.errArchiveReadFailed': 'Could not read local usage records. Try again.',
        'ledgerExport.errUnknown': 'An unexpected error occurred during export. Try again.'
      })[k] || k,
    formatOkMessage: (res, req) => `Exported ${res.count} (${req.format})`,
    formatFailMessage: (reason) => `Export failed: ${reason}`,
    getEmptyMessage: () => 'No data',
    onStateChange: (st) => states.push(st)
  });

  const runner = async (req) => {
    calls.push({ ...req });
    return await new Promise((resolve) => {
      resolveRun = resolve;
    });
  };

  const p1 = ctrl.run({ format: 'json', filter: 'error' }, runner);
  assert.equal(ctrl.isBusy(), true);

  const dup = await ctrl.run({ format: 'csv' }, runner);
  assert.equal(dup.ignored, true);
  assert.equal(calls.length, 1, 'duplicate click during in-flight export must be ignored');

  resolveRun({ ok: true, canceled: true });
  await p1;
  assert.equal(ctrl.isBusy(), false);
  assert.equal(
    ctrl.getState().notice,
    null,
    'canceled dialog must clear busy silently without notice'
  );

  const p2 = ctrl.run({ format: 'json', filter: 'error' }, async (req) => {
    calls.push({ ...req });
    return { ok: false, errorCode: 'archive_read_failed', retryable: true };
  });
  await p2;
  const errState = ctrl.getState();
  assert.equal(errState.notice.kind, 'err');
  assert.equal(errState.notice.persistent, true);
  assert.equal(errState.notice.retryable, true);
  assert.equal(
    errState.notice.message,
    'Export failed: Could not read local usage records. Try again.'
  );

  timers.advance(10000);
  assert.ok(ctrl.getState().notice, 'error banner must persist beyond 5 seconds');

  let retryPayload = null;
  const p3 = ctrl.run({ format: 'csv', filter: 'cli' }, async (req) => {
    retryPayload = req;
    throw new Error('SECRET_INTERNAL_STACK /home/user/boom.bin');
  });
  await p3;
  assert.equal(
    ctrl.getState().notice.message,
    'Export failed: An unexpected error occurred during export. Try again.'
  );
  assert.equal(ctrl.getState().notice.message.includes('SECRET_INTERNAL_STACK'), false);
  assert.deepEqual(retryPayload, { format: 'csv', filter: 'cli' });

  ctrl.dismiss();
  assert.equal(ctrl.getState().notice, null, 'dismiss must clear persistent error');

  await ctrl.run({ format: 'csv' }, async () => ({ ok: true, count: 5, format: 'csv' }));
  assert.equal(ctrl.getState().notice.kind, 'ok');
  timers.advance(2999);
  assert.ok(ctrl.getState().notice, 'success notice still visible before 3000ms');
  timers.advance(1);
  assert.equal(ctrl.getState().notice, null, 'success notice auto-dismisses at 3000ms');

  ctrl.dispose();
});

test('4. Requests Table shows persistent role="alert" banner with Retry & Dismiss and never leaks raw errors', async () => {
  const { doc, win } = createMockDom();
  const box = doc.createElement('div');
  doc.body.appendChild(box);

  let exportCalls = [];
  let shouldFail = true;
  let pendingResolve = null;

  const table = requestsTableMod.createRequestsTable(box, {
    document: doc,
    window: win,
    lang: 'en',
    sortDropdownMod: reqSortDropdownMod,
    initialWidth: 1200,
    getRecords: () => [
      {
        callId: 'c1',
        cascadeId: 's1',
        sessionTitle: 'Test session',
        timestamp: Date.UTC(2026, 9, 10, 12, 0, 0),
        source: 'desktop',
        model: 'claude-sonnet-4-5',
        accountScopeKey: 'user@example.com',
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        durationSec: 1.2,
        status: 'final',
        outcomeStatus: 'success'
      }
    ],
    calculateCost: () => ({ isPriced: true, costUSD: 0.01 }),
    onExport: async (opts) => {
      exportCalls.push(opts);
      if (pendingResolve) {
        return await new Promise((resolve) => {
          pendingResolve = resolve;
        });
      }
      if (shouldFail) {
        throw new Error('EACCES: permission denied /var/private/ledger.csv');
      }
      return { ok: true, canceled: false, empty: false, count: 1, format: opts.format };
    }
  });

  try {
    const exportBtn = table.shadow.querySelector('[data-rt-action="export"]');
    const toastEl = table.shadow.querySelector('[data-rt-toast="true"]');

    await table.triggerExport('json');
    assert.equal(exportCalls.length, 1);
    assert.equal(exportCalls[0].format, 'json');
    assert.equal(toastEl.getAttribute('role'), 'alert');
    assert.equal(toastEl.getAttribute('aria-live'), 'assertive');
    assert.equal(toastEl.classList.contains('is-err'), true);
    assert.equal(toastEl.textContent.includes('EACCES'), false, 'must not leak raw EACCES message');
    assert.equal(
      toastEl.textContent.includes('/var/private'),
      false,
      'must not leak internal path'
    );
    assert.ok(
      toastEl.textContent.includes('Could not write the export file'),
      'must show localized storage_write_failed copy'
    );

    const retryBtn = toastEl.querySelector('[data-rt-toast-action="retry"]');
    const dismissBtn = toastEl.querySelector('[data-rt-toast-action="dismiss"]');
    assert.ok(retryBtn, 'retryable error must show Retry button');
    assert.ok(dismissBtn, 'error must show Dismiss button');

    shouldFail = false;
    retryBtn.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(exportCalls.length, 2, 'Retry must re-invoke export');
    assert.equal(exportCalls[1].format, 'json', 'Retry must preserve original format');
    assert.equal(toastEl.getAttribute('role'), 'status');
    assert.equal(toastEl.getAttribute('aria-live'), 'polite');
    assert.equal(toastEl.classList.contains('is-ok'), true);

    shouldFail = true;
    await table.triggerExport('csv');
    assert.equal(toastEl.classList.contains('is-visible'), true);
    toastEl.querySelector('[data-rt-toast-action="dismiss"]').click();
    assert.equal(
      toastEl.classList.contains('is-visible'),
      false,
      'Dismiss must clear alert banner'
    );
  } finally {
    table.destroy();
  }
});

test('5. Usage and Billing Center guards busy exports, preserves alert banner across render(), and supports Retry & Dismiss', async () => {
  const ubSrc = fs.readFileSync(
    path.join(ROOT, 'src', 'renderer', 'usage-billing-center.js'),
    'utf8'
  );
  const i18nMap = {
    'usageBilling.exportMenu': 'Export',
    'usageBilling.exporting': 'Exporting…',
    'usageBilling.exportCsv': 'Export CSV',
    'usageBilling.exportJson': 'Export JSON',
    'usageBilling.exportOk': 'Exported {n} rows ({format})',
    'usageBilling.exportEmpty': 'No usage data in the active range',
    'usageBilling.exportFail': 'Export failed: {err}',
    'ledgerExport.retry': 'Retry',
    'ledgerExport.dismiss': 'Dismiss',
    'ledgerExport.errArchiveReadFailed': 'Could not read local usage records. Try again.',
    'ledgerExport.errUnknown': 'An unexpected error occurred during export. Try again.'
  };

  let createUsageBillingCenter;
  const sandbox = {
    AGLedgerExportController: exportControllerMod,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Promise,
    JSON,
    Intl,
    Error
  };
  vm.runInNewContext(
    `${ubSrc}\nthis.createUsageBillingCenter = createUsageBillingCenter;`,
    sandbox
  );
  createUsageBillingCenter = sandbox.createUsageBillingCenter;
  assert.equal(typeof createUsageBillingCenter, 'function');

  // Verify the exported HTML structure and state persistence via lightweight DOM harness
  const nowMs = Date.UTC(2026, 9, 15, 12, 0, 0);
  const rawLedger = {
    usageBilling: {
      labels: ['alice@example.com', 'sess-1', 'claude-sonnet-4-5', 'desktop'],
      calls: [[nowMs - 3600 * 1000, 0, 1, 2, 0, 0, 3, 200, 1000, 500, 0.05, 0, 1, 0, 50, 'chat']]
    }
  };

  let exportCalls = [];
  let pendingResolve = null;
  let nextMode = 'pending';

  const ub = createUsageBillingCenter({
    t: (k) => i18nMap[k] || k,
    now: () => nowMs,
    read: () => ({
      scope: 'alice@example.com',
      accounts: [
        { isActive: true, accountScopeKey: 'alice@example.com', email: 'alice@example.com' }
      ],
      raw: rawLedger,
      snapshot: { pools: [] }
    }),
    preferences: () => ({}),
    exportUsageHistory: async (payload) => {
      exportCalls.push(payload);
      if (nextMode === 'pending') {
        return await new Promise((resolve) => {
          pendingResolve = resolve;
        });
      }
      if (nextMode === 'fail') {
        return {
          ok: false,
          canceled: false,
          empty: false,
          errorCode: 'archive_read_failed',
          retryable: true
        };
      }
      if (nextMode === 'throw') {
        throw new Error('raw_internal_unexpected_boom_do_not_show');
      }
      return {
        ok: true,
        canceled: false,
        empty: false,
        count: payload.count,
        format: payload.format
      };
    }
  });

  // Verify rendered HTML includes busy lock, aria-busy, and persistent alert banner with Retry/Dismiss
  const { doc } = createMockDom();
  let lastInnerHtml = '';
  const listeners = new Map();
  const fakeRoot = {
    classList: { toggle() {} },
    firstElementChild: null,
    get innerHTML() {
      return lastInnerHtml;
    },
    set innerHTML(html) {
      lastInnerHtml = String(html || '');
      this.firstElementChild = {};
    },
    querySelectorAll() {
      return [];
    },
    querySelector(sel) {
      if (sel === '[data-ub-export-toast]') return fakeToast;
      if (sel === '[data-dd-toggle="usageExport"]') return fakeTrigger;
      return null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    }
  };
  const fakeDdText = { textContent: 'Export' };
  const fakeTrigger = {
    disabled: false,
    title: '',
    attrs: new Map(),
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    },
    getAttribute(k) {
      return this.attrs.get(k) || null;
    },
    removeAttribute(k) {
      this.attrs.delete(k);
    },
    querySelector(sel) {
      return sel === '.dd-text' ? fakeDdText : null;
    }
  };
  const fakeToast = {
    hidden: true,
    dataset: {},
    innerHTML: '',
    attrs: new Map(),
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    },
    getAttribute(k) {
      return this.attrs.get(k) || null;
    },
    removeAttribute(k) {
      this.attrs.delete(k);
    }
  };
  const fakeShadow = {
    activeElement: null,
    set innerHTML(_v) {},
    querySelector(sel) {
      return sel === '.ub' ? fakeRoot : null;
    }
  };
  const fakeHost = {
    ownerDocument: doc,
    isConnected: true,
    clientWidth: 960,
    shadowRoot: fakeShadow,
    closest() {
      return null;
    }
  };
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };

  const mounted = ub.mount(fakeHost, {});
  mounted.state.tab = 'analytics';
  mounted.render({ force: true });
  try {
    const dispatchAction = async (action) => {
      const btn = {
        dataset: { action },
        closest(sel) {
          return sel === '[data-action]' || sel === 'button' ? btn : null;
        }
      };
      for (const fn of listeners.get('click') || []) {
        await fn({ target: btn });
      }
    };

    // Start in-flight export
    nextMode = 'pending';
    const p1 = dispatchAction('exportUsage:csv');
    assert.equal(fakeTrigger.disabled, true, 'Export trigger must disable while busy');
    assert.equal(
      fakeTrigger.getAttribute('aria-busy'),
      'true',
      'Export trigger must set aria-busy="true"'
    );
    assert.equal(
      fakeDdText.textContent,
      'Exporting…',
      'Export trigger must show usageBilling.exporting'
    );

    // Duplicate click while busy is ignored
    await dispatchAction('exportUsage:json');
    assert.equal(exportCalls.length, 1, 'duplicate click must not spawn overlapping export');

    // Background render() during busy preserves aria-busy and Exporting label
    mounted.render({ force: true });
    assert.ok(
      lastInnerHtml.includes('aria-busy="true"'),
      'render() must preserve aria-busy="true" while busy'
    );
    assert.ok(
      lastInnerHtml.includes('Exporting…'),
      'render() must preserve Exporting label while busy'
    );

    // Cancel clears busy silently with no error banner
    pendingResolve({ ok: true, canceled: true });
    await p1;
    assert.equal(fakeTrigger.disabled, false);
    assert.equal(fakeTrigger.getAttribute('aria-busy'), null);
    assert.equal(fakeDdText.textContent, 'Export');
    assert.equal(fakeToast.hidden, true, 'cancel must not show error banner');

    // Mapped failure shows persistent role="alert" banner with Retry and Dismiss
    nextMode = 'fail';
    await dispatchAction('exportUsage:json');
    assert.equal(fakeToast.hidden, false);
    assert.equal(fakeToast.getAttribute('role'), 'alert');
    assert.equal(fakeToast.getAttribute('aria-live'), 'assertive');
    assert.ok(fakeToast.innerHTML.includes('Could not read local usage records. Try again.'));
    assert.ok(fakeToast.innerHTML.includes('data-action="exportUsageRetry"'));
    assert.ok(fakeToast.innerHTML.includes('data-action="exportUsageDismiss"'));

    // Background render() preserves persistent error alert banner
    mounted.render({ force: true });
    assert.ok(
      lastInnerHtml.includes('role="alert"'),
      'render() must preserve persistent alert banner'
    );
    assert.ok(lastInnerHtml.includes('Could not read local usage records. Try again.'));

    // Retry re-runs with original format ('json')
    nextMode = 'ok';
    await dispatchAction('exportUsageRetry');
    assert.equal(exportCalls.length, 3);
    assert.equal(exportCalls[2].format, 'json');
    assert.equal(fakeToast.getAttribute('role'), 'status');
    assert.equal(fakeToast.getAttribute('aria-live'), 'polite');

    // Unrecognized thrown error maps to localized generic fallback, never raw message
    nextMode = 'throw';
    await dispatchAction('exportUsage:csv');
    assert.equal(fakeToast.getAttribute('role'), 'alert');
    assert.equal(fakeToast.innerHTML.includes('raw_internal_unexpected_boom_do_not_show'), false);
    assert.ok(
      fakeToast.innerHTML.includes('An unexpected error occurred during export. Try again.')
    );

    // Dismiss clears persistent error banner
    await dispatchAction('exportUsageDismiss');
    assert.equal(fakeToast.hidden, true);
  } finally {
    mounted.destroy();
    ub.dispose();
  }
});

test('6. locale key parity across src/renderer/i18n.js and all 29 locale files under src/renderer/locales/', () => {
  const REQUIRED_KEYS = [
    'usageBilling.exporting',
    'ledgerExport.retry',
    'ledgerExport.dismiss',
    'ledgerExport.errUnavailable',
    'ledgerExport.errSaveDialogUnavailable',
    'ledgerExport.errInvalidSavePath',
    'ledgerExport.errArchiveReadFailed',
    'ledgerExport.errStorageWriteFailed',
    'ledgerExport.errBlobDownloadFailed',
    'ledgerExport.errUnknown'
  ];

  const i18nSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'i18n.js'), 'utf8');
  for (const key of REQUIRED_KEYS) {
    assert.ok(i18nSrc.includes(`'${key}':`), `src/renderer/i18n.js missing key ${key}`);
  }

  const localesDir = path.join(ROOT, 'src', 'renderer', 'locales');
  const files = fs
    .readdirSync(localesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  assert.equal(files.length, 29, 'expected 29 locale JSON files');

  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(localesDir, file), 'utf8'));
    for (const key of REQUIRED_KEYS) {
      assert.equal(typeof data[key], 'string', `${file} missing key ${key}`);
      assert.ok(data[key].trim().length > 0, `${file} has empty value for ${key}`);
      assert.equal(
        /\b(export_api_unavailable|save_dialog_required|sqlite_hot_stream_failed|sqlite_cold_archive_read_failed|blob_download_failed)\b/.test(
          data[key]
        ),
        false,
        `${file} key ${key} must not contain raw snake_case code`
      );
    }
  }
});
