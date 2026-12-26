'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const batchUi = require(path.join(ROOT, 'src/renderer/session-batch-manager.js'));

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createMockElement(tagName, doc) {
  const attrs = new Map();
  const listeners = new Map();
  let _innerHTML = '';
  let _textContent = '';

  const el = {
    nodeType: 1,
    tagName: String(tagName || 'DIV').toUpperCase(),
    ownerDocument: doc,
    parentElement: null,
    children: [],
    style: {},
    hidden: false,
    disabled: false,
    value: '',
    placeholder: '',
    type: '',
    className: '',
    id: '',
    isConnected: false,
    get firstChild() {
      return this.children[0] || null;
    },
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(val) {
      _innerHTML = String(val || '');
      _textContent = _innerHTML.replace(/<[^>]+>/g, '');
      for (const ch of this.children) {
        ch.parentElement = null;
        ch.isConnected = false;
      }
      this.children = [];
    },
    get textContent() {
      if (this.children.length > 0) {
        return this.children.map((c) => c.textContent).join('');
      }
      return _textContent;
    },
    set textContent(val) {
      _textContent = String(val ?? '');
      _innerHTML = '';
      for (const ch of this.children) {
        ch.parentElement = null;
        ch.isConnected = false;
      }
      this.children = [];
    },
    setAttribute(k, v) {
      const sv = String(v);
      attrs.set(k, sv);
      if (k === 'id') this.id = sv;
      if (k === 'class') this.className = sv;
    },
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id;
      if (k === 'class' && this.className) return this.className;
      return attrs.has(k) ? attrs.get(k) : null;
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = this;
      this.children.push(child);
      const setConn = (node, connected) => {
        node.isConnected = connected;
        for (const c of node.children || []) setConn(c, connected);
      };
      setConn(child, this.isConnected);
      return child;
    },
    insertBefore(child, ref) {
      if (!child) return child;
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      const setConn = (node, connected) => {
        node.isConnected = connected;
        for (const c of node.children || []) setConn(c, connected);
      };
      setConn(child, this.isConnected);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentElement = null;
      child.isConnected = false;
      return child;
    },
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const event = {
        type: ev?.type || '',
        key: ev?.key || '',
        shiftKey: Boolean(ev?.shiftKey),
        target: ev?.target || this,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        ...ev
      };
      const set = listeners.get(event.type);
      if (set) {
        for (const fn of Array.from(set)) fn(event);
      }
      return event;
    },
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', target: this });
    },
    focus() {
      doc.activeElement = this;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 280, height: 32, right: 280, bottom: 32 };
    },
    matches(selector) {
      return matchesSimpleSelector(this, selector);
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (matchesSimpleSelector(ch, selector)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  };
  return el;
}

function matchesSingleSelector(el, sel) {
  const s = sel.trim();
  if (!s) return false;
  if (s.startsWith('#')) return el.id === s.slice(1);
  if (s.startsWith('.')) {
    const cls = String(el.className || '').split(/\s+/);
    return cls.includes(s.slice(1));
  }
  const attrEq = s.match(/^\[([^=\]]+)="([^"]*)"\]$/);
  if (attrEq) return el.getAttribute(attrEq[1]) === attrEq[2];
  const attrHas = s.match(/^\[([^=\]]+)\]$/);
  if (attrHas) return el.hasAttribute(attrHas[1]);
  return el.tagName === s.toUpperCase();
}

function matchesSimpleSelector(el, selector) {
  return String(selector || '')
    .split(',')
    .some((part) => matchesSingleSelector(el, part));
}

function createMockDomEnv() {
  const docListeners = new Map();
  const winListeners = new Map();
  const doc = {
    activeElement: null,
    hidden: false,
    visibilityState: 'visible',
    head: null,
    body: null,
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    createElement(tag) {
      return createMockElement(tag, doc);
    },
    getElementById(id) {
      return this.head.querySelector(`#${id}`) || this.body.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return this.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return this.body.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = docListeners.get(ev.type);
      if (set) {
        for (const fn of Array.from(set)) fn(ev);
      }
    }
  };
  doc.head = createMockElement('head', doc);
  doc.body = createMockElement('body', doc);
  doc.head.isConnected = true;
  doc.body.isConnected = true;

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    document: doc,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };
  doc.defaultView = win;

  const list = doc.createElement('div');
  list.setAttribute('data-testid', 'conversation-list-sidebar');
  for (const sid of ['sess-1', 'sess-2', 'sess-3']) {
    const row = doc.createElement('div');
    row.setAttribute('data-testid', 'conversation-row-sidebar');
    row.setAttribute('data-cascade-id', sid);
    row.textContent = `Session ${sid}`;
    list.appendChild(row);
  }
  doc.body.appendChild(list);

  return { doc, win, winListeners };
}

test('confirm modal clears stale impact metrics and disables submit until new preview resolves', async () => {
  const env = createMockDomEnv();
  const preview2 = createDeferred();
  let previewCalls = 0;

  const ctrl = batchUi.createSessionBatchController({
    document: env.doc,
    window: env.win,
    lang: 'en',
    invokeBatchAction: async (payload) => {
      if (payload.action === 'preview') {
        previewCalls += 1;
        if (previewCalls === 1) {
          return {
            ok: true,
            sessionCount: 2,
            totalFiles: 7,
            humanSize: '4.2 MB',
            confirmToken: 'tok-selection-1',
            backupPathPromise: '/bak/selection-1'
          };
        }
        return preview2.promise;
      }
      return { ok: true };
    }
  });

  ctrl.start();
  ctrl.enterSelectionMode();
  ctrl.selectSession('sess-1');
  ctrl.selectSession('sess-2');

  const firstRes = await ctrl.openConfirmDialog('delete');
  assert.equal(firstRes.ok, true);
  assert.equal(firstRes.previewState, 'ready');

  const modal = env.doc.querySelector('[data-testid="ag-batch-confirm-dialog"]');
  const sessionsEl = env.doc.querySelector('[data-testid="ag-batch-impact-sessions"]');
  const sizeEl = env.doc.querySelector('[data-testid="ag-batch-impact-size"]');
  const backupEl = env.doc.querySelector('[data-testid="ag-batch-impact-backup"]');
  const submitBtn = env.doc.querySelector('[data-testid="ag-batch-confirm-submit"]');

  assert.equal(sessionsEl.textContent, '2 (7 files)');
  assert.equal(sizeEl.textContent, '4.2 MB');
  assert.equal(backupEl.textContent, '/bak/selection-1');
  assert.equal(submitBtn.disabled, false);

  ctrl.closeConfirmDialog({ restoreFocus: false });
  ctrl.clearSelection();
  ctrl.selectSession('sess-3');

  const secondOpenPromise = ctrl.openConfirmDialog('delete');
  assert.equal(modal.getAttribute('data-preview-state'), 'loading');
  assert.equal(submitBtn.disabled, true);
  assert.equal(sessionsEl.textContent, '—');
  assert.equal(sizeEl.textContent, '—');
  assert.equal(backupEl.textContent, '—');
  assert.equal(sessionsEl.getAttribute('data-loading'), 'true');

  const paletteListeners = env.winListeners.get('ag-host-theme-palette-change');
  assert.equal(paletteListeners.size, 1);
  for (const isLight of [true, false, true]) {
    for (const listener of paletteListeners) listener({ detail: { isLight } });
    assert.equal(modal.getAttribute('data-theme'), isLight ? 'light' : 'dark');
    assert.equal(modal.getAttribute('data-preview-state'), 'loading');
    assert.equal(submitBtn.disabled, true);
    assert.equal(previewCalls, 2);
  }

  preview2.resolve({
    ok: true,
    sessionCount: 1,
    totalFiles: 3,
    humanSize: '128 KB',
    confirmToken: 'tok-selection-2',
    backupPathPromise: '/bak/selection-2'
  });
  const secondRes = await secondOpenPromise;
  assert.equal(secondRes.ok, true);
  assert.equal(modal.getAttribute('data-preview-state'), 'ready');
  assert.equal(submitBtn.disabled, false);
  assert.equal(sessionsEl.textContent, '1 (3 files)');
  assert.equal(sizeEl.textContent, '128 KB');
  assert.equal(backupEl.textContent, '/bak/selection-2');
  assert.equal(sessionsEl.getAttribute('data-loading'), null);

  ctrl.dispose();
  assert.equal(paletteListeners.size, 0);
});

test('migration target change resets preview state and disables submit until refreshed preview resolves', async () => {
  const env = createMockDomEnv();
  const targetChangePreview = createDeferred();
  let previewCalls = 0;

  const ctrl = batchUi.createSessionBatchController({
    document: env.doc,
    window: env.win,
    lang: 'en',
    invokeBatchAction: async (payload) => {
      if (payload.action === 'preview') {
        previewCalls += 1;
        if (previewCalls === 1) {
          return {
            ok: true,
            sessionCount: 1,
            totalFiles: 2,
            humanSize: '512 KB',
            confirmToken: 'tok-orig',
            backupPathPromise: '/bak/orig'
          };
        }
        return targetChangePreview.promise;
      }
      return { ok: true };
    }
  });

  ctrl.start();
  ctrl.enterSelectionMode();
  ctrl.selectSession('sess-1');
  await ctrl.openConfirmDialog('migrate', 'D:/Projects/Alpha');

  const modal = env.doc.querySelector('[data-testid="ag-batch-confirm-dialog"]');
  const targetInput = env.doc.querySelector('[data-testid="ag-batch-migrate-target-input"]');
  const submitBtn = env.doc.querySelector('[data-testid="ag-batch-confirm-submit"]');
  const backupEl = env.doc.querySelector('[data-testid="ag-batch-impact-backup"]');

  assert.equal(submitBtn.disabled, false);
  assert.equal(backupEl.textContent, '/bak/orig');

  targetInput.value = 'D:/Projects/Beta';
  targetInput.dispatchEvent({ type: 'change' });

  assert.equal(modal.getAttribute('data-preview-state'), 'loading');
  assert.equal(submitBtn.disabled, true);
  assert.equal(backupEl.textContent, '—');

  targetChangePreview.resolve({
    ok: true,
    sessionCount: 1,
    totalFiles: 2,
    humanSize: '512 KB',
    confirmToken: 'tok-beta',
    backupPathPromise: '/bak/beta'
  });
  await flushAsync();

  assert.equal(modal.getAttribute('data-preview-state'), 'ready');
  assert.equal(submitBtn.disabled, false);
  assert.equal(backupEl.textContent, '/bak/beta');

  ctrl.dispose();
});

test('preview failure (non-ok and rejected) keeps submit disabled, shows localized error + retry, and blocks empty-token submission', async () => {
  const env = createMockDomEnv();
  const destructiveCalls = [];
  let previewMode = 'non-ok';

  const ctrl = batchUi.createSessionBatchController({
    document: env.doc,
    window: env.win,
    lang: 'en',
    invokeBatchAction: async (payload) => {
      if (payload.action === 'preview') {
        if (previewMode === 'non-ok') {
          return { ok: false };
        }
        if (previewMode === 'reject') {
          throw new Error('Disk access denied');
        }
        if (previewMode === 'empty-token') {
          return { ok: true, sessionCount: 1, totalFiles: 1, humanSize: '1 KB', confirmToken: '' };
        }
        return {
          ok: true,
          sessionCount: 1,
          totalFiles: 4,
          humanSize: '1.5 MB',
          confirmToken: 'tok-recovered',
          backupPathPromise: '/bak/recovered'
        };
      }
      if (payload.action === 'delete' || payload.action === 'migrate_project') {
        destructiveCalls.push(payload);
      }
      return { ok: true };
    }
  });

  ctrl.start();
  ctrl.enterSelectionMode();
  ctrl.selectSession('sess-1');

  const res1 = await ctrl.openConfirmDialog('delete');
  assert.equal(res1.ok, false);
  assert.equal(res1.previewState, 'error');

  const modal = env.doc.querySelector('[data-testid="ag-batch-confirm-dialog"]');
  const submitBtn = env.doc.querySelector('[data-testid="ag-batch-confirm-submit"]');
  const errEl = env.doc.querySelector('[data-testid="ag-batch-confirm-error"]');
  const retryBtn = env.doc.querySelector('[data-testid="ag-batch-confirm-retry-preview"]');

  assert.equal(modal.getAttribute('data-preview-state'), 'error');
  assert.equal(submitBtn.disabled, true);
  assert.equal(errEl.hidden, false);
  assert.ok(errEl.textContent.includes('Could not verify batch impact preview'));
  assert.ok(retryBtn);
  assert.equal(retryBtn.textContent, 'Retry preview');

  // Programmatic submit while confirmToken is empty must abort and never invoke delete
  previewMode = 'empty-token';
  const blockedRes = await ctrl.submitConfirmedAction();
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.code, 'CONFIRM_TOKEN_REQUIRED');
  assert.equal(destructiveCalls.length, 0);
  assert.equal(submitBtn.disabled, true);

  // Rejected promise on retry keeps submit disabled and displays rejection error
  previewMode = 'reject';
  env.doc.querySelector('[data-testid="ag-batch-confirm-retry-preview"]').click();
  await flushAsync();
  assert.equal(modal.getAttribute('data-preview-state'), 'error');
  assert.equal(submitBtn.disabled, true);
  assert.ok(errEl.textContent.includes('Disk access denied'));

  // Successful retry recovers modal to ready state and enables submit
  previewMode = 'ok';
  env.doc.querySelector('[data-testid="ag-batch-confirm-retry-preview"]').click();
  await flushAsync();
  assert.equal(modal.getAttribute('data-preview-state'), 'ready');
  assert.equal(submitBtn.disabled, false);
  assert.equal(errEl.hidden, true);
  assert.equal(
    env.doc.querySelector('[data-testid="ag-batch-impact-sessions"]').textContent,
    '1 (4 files)'
  );

  ctrl.dispose();
});

test('history drawer shows loading state, renders localized error + retry on failures instead of historyEmpty, and recovers on retry', async () => {
  const env = createMockDomEnv();
  const pendingTx = createDeferred();
  let txMode = 'pending';

  const ctrl = batchUi.createSessionBatchController({
    document: env.doc,
    window: env.win,
    lang: 'en',
    invokeBatchAction: async (payload) => {
      if (payload.action === 'set_pinned') {
        return { ok: true, txId: 'tx-1', backupDir: '/bak/tx-1' };
      }
      if (payload.action === 'transactions') {
        if (txMode === 'pending') return pendingTx.promise;
        if (txMode === 'non-ok') return { ok: false };
        if (txMode === 'reject') throw new Error('Storage offline');
        if (txMode === 'empty') return { ok: true, transactions: [] };
        return {
          ok: true,
          transactions: [
            { txId: 'tx-1', action: 'set_pinned', sessionCount: 1, summary: 'Pinned 1 session' }
          ]
        };
      }
      return { ok: true };
    }
  });

  ctrl.start();
  ctrl.enterSelectionMode();
  ctrl.selectSession('sess-1');
  await ctrl.executeQuickPinBatch();

  const historyBtn = env.doc.querySelector('[data-testid="ag-batch-history-btn"]');
  const historyDrawer = env.doc.querySelector('[data-testid="ag-batch-history-list"]');

  // Opening drawer while pending shows loading row, not empty text
  historyBtn.click();
  assert.equal(historyDrawer.hidden, false);
  assert.equal(historyDrawer.getAttribute('data-history-state'), 'loading');
  const loadingRow = env.doc.querySelector('[data-testid="ag-batch-history-loading"]');
  assert.ok(loadingRow);
  assert.equal(loadingRow.textContent, 'Loading backup history...');
  assert.equal(env.doc.querySelector('[data-testid="ag-batch-history-empty"]'), null);

  // Resolve initial pending with non-ok response -> error row with Retry button
  pendingTx.resolve({ ok: false });
  await flushAsync();
  assert.equal(historyDrawer.getAttribute('data-history-state'), 'error');
  const errRow = env.doc.querySelector('[data-testid="ag-batch-history-error"]');
  const retryBtn = env.doc.querySelector('[data-testid="ag-batch-history-retry"]');
  assert.ok(errRow && retryBtn);
  assert.ok(errRow.textContent.includes('Could not load backup history'));
  assert.equal(retryBtn.textContent, 'Retry');
  assert.equal(errRow.textContent.includes('No batch backup transactions yet'), false);

  // Retry triggers rejected promise -> error row with rejection message
  txMode = 'reject';
  retryBtn.click();
  await flushAsync();
  assert.equal(historyDrawer.getAttribute('data-history-state'), 'error');
  assert.ok(
    env.doc
      .querySelector('[data-testid="ag-batch-history-error"]')
      .textContent.includes('Storage offline')
  );

  // Retry succeeds with transactions -> ready state with restore row
  txMode = 'ok';
  env.doc.querySelector('[data-testid="ag-batch-history-retry"]').click();
  await flushAsync();
  assert.equal(historyDrawer.getAttribute('data-history-state'), 'ready');
  assert.ok(env.doc.querySelector('[data-testid="ag-batch-restore-tx-1"]'));

  // Refresh with valid empty transactions -> shows historyEmpty only when ready & empty
  txMode = 'empty';
  await ctrl.refreshHistoryList();
  assert.equal(historyDrawer.getAttribute('data-history-state'), 'ready');
  const emptyRow = env.doc.querySelector('[data-testid="ag-batch-history-empty"]');
  assert.ok(emptyRow);
  assert.equal(emptyRow.textContent, 'No batch backup transactions yet');

  ctrl.dispose();
});

test('localized copy renders in zh-CN, zh-TW, and en with zero hardcoded English fallbacks', async () => {
  const locales = [
    {
      lang: 'zh-CN',
      expectedImpact: '1（5 个文件）',
      expectedPreviewErr: '无法验证批量影响预览',
      expectedRetry: '重试预览',
      expectedActionErr: '操作失败',
      expectedExportErr: '导出失败',
      expectedUndoErr: '撤销失败',
      expectedHistoryErr: '无法加载备份历史记录'
    },
    {
      lang: 'zh-TW',
      expectedImpact: '1（5 個檔案）',
      expectedPreviewErr: '無法驗證批次影響預覽',
      expectedRetry: '重試預覽',
      expectedActionErr: '操作失敗',
      expectedExportErr: '匯出失敗',
      expectedUndoErr: '復原失敗',
      expectedHistoryErr: '無法載入備份歷史紀錄'
    },
    {
      lang: 'en',
      expectedImpact: '1 (5 files)',
      expectedPreviewErr: 'Could not verify batch impact preview',
      expectedRetry: 'Retry preview',
      expectedActionErr: 'Action failed',
      expectedExportErr: 'Export failed',
      expectedUndoErr: 'Undo failed',
      expectedHistoryErr: 'Could not load backup history'
    }
  ];

  for (const spec of locales) {
    const env = createMockDomEnv();
    const toasts = [];
    let previewShouldFail = false;

    const ctrl = batchUi.createSessionBatchController({
      document: env.doc,
      window: env.win,
      lang: spec.lang,
      onToast: (msg, tone) => toasts.push({ msg, tone }),
      invokeBatchAction: async (payload) => {
        if (payload.action === 'preview') {
          if (previewShouldFail) return { ok: false };
          return {
            ok: true,
            sessionCount: 1,
            totalFiles: 5,
            humanSize: '2 MB',
            confirmToken: 'tok-i18n',
            backupPathPromise: '/bak/i18n'
          };
        }
        if (payload.action === 'delete') return { ok: false };
        if (payload.action === 'export') return { ok: false };
        if (payload.action === 'undo') return { ok: false };
        if (payload.action === 'transactions') return { ok: false };
        return { ok: true };
      }
    });

    ctrl.start();
    ctrl.enterSelectionMode();
    ctrl.selectSession('sess-1');

    // 1. Impact file count + submit action error fallback
    await ctrl.openConfirmDialog('delete');
    assert.equal(
      env.doc.querySelector('[data-testid="ag-batch-impact-sessions"]').textContent,
      spec.expectedImpact
    );

    await ctrl.submitConfirmedAction();
    assert.ok(
      env.doc
        .querySelector('[data-testid="ag-batch-confirm-error"]')
        .textContent.includes(spec.expectedActionErr)
    );

    // 2. Preview error + retry button
    ctrl.closeConfirmDialog({ restoreFocus: false });
    previewShouldFail = true;
    await ctrl.openConfirmDialog('delete');
    assert.ok(
      env.doc
        .querySelector('[data-testid="ag-batch-confirm-error"]')
        .textContent.includes(spec.expectedPreviewErr)
    );
    assert.equal(
      env.doc.querySelector('[data-testid="ag-batch-confirm-retry-preview"]').textContent,
      spec.expectedRetry
    );
    ctrl.closeConfirmDialog({ restoreFocus: false });

    // 3. Export error fallback
    await ctrl.executeExportBatch('md');
    assert.ok(toasts[toasts.length - 1].msg.includes(spec.expectedExportErr));

    // 4. Undo error fallback
    await ctrl.triggerUndo('tx-missing');
    assert.ok(toasts[toasts.length - 1].msg.includes(spec.expectedUndoErr));

    // 5. History error fallback
    const histRes = await ctrl.refreshHistoryList();
    assert.equal(histRes.ok, false);
    const copy = batchUi.resolveBatchCopy(spec.lang);
    assert.equal(copy.historyLoadError, spec.expectedHistoryErr);

    ctrl.dispose();
  }
});

test('migration confirm Enter key returns after preview refresh and requires explicit confirmation for loading, error, and changed-target paths', async () => {
  // 1. Loading preview keyboard path
  {
    const env = createMockDomEnv();
    const initialPreview = createDeferred();
    const refreshedPreview = createDeferred();
    let previewCalls = 0;
    const migrateCalls = [];

    const ctrl = batchUi.createSessionBatchController({
      document: env.doc,
      window: env.win,
      lang: 'en',
      invokeBatchAction: async (payload) => {
        if (payload.action === 'preview') {
          previewCalls += 1;
          if (previewCalls === 1) return initialPreview.promise;
          return refreshedPreview.promise;
        }
        if (payload.action === 'migrate_project') {
          migrateCalls.push(payload);
          return {
            ok: true,
            count: 1,
            txId: 'tx-mig-loading',
            backupDir: '/bak/loading',
            targetProject: { projectName: 'Alpha' }
          };
        }
        return { ok: true };
      }
    });

    ctrl.start();
    ctrl.enterSelectionMode();
    ctrl.selectSession('sess-1');

    const openPromise = ctrl.openConfirmDialog('migrate', 'D:/Projects/Alpha');
    const modal = env.doc.querySelector('[data-testid="ag-batch-confirm-dialog"]');
    const targetInput = env.doc.querySelector('[data-testid="ag-batch-migrate-target-input"]');
    const submitBtn = env.doc.querySelector('[data-testid="ag-batch-confirm-submit"]');

    assert.equal(modal.getAttribute('data-preview-state'), 'loading');
    assert.equal(submitBtn.disabled, true);

    // Press Enter while first preview is still loading
    targetInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    refreshedPreview.resolve({
      ok: true,
      sessionCount: 1,
      totalFiles: 3,
      humanSize: '256 KB',
      confirmToken: 'tok-loading-refreshed',
      backupPathPromise: '/bak/alpha-refreshed'
    });
    initialPreview.resolve({
      ok: true,
      sessionCount: 1,
      totalFiles: 1,
      humanSize: '64 KB',
      confirmToken: 'tok-loading-stale',
      backupPathPromise: '/bak/alpha-stale'
    });
    await openPromise;
    await flushAsync();

    // Preview became ready, but migrate_project must NOT have executed in the same Enter invocation
    assert.equal(modal.getAttribute('data-preview-state'), 'ready');
    assert.equal(submitBtn.disabled, false);
    assert.equal(migrateCalls.length, 0);

    // Subsequent explicit Enter executes migrate_project with the refreshed token
    targetInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await flushAsync();
    assert.equal(migrateCalls.length, 1);
    assert.equal(migrateCalls[0].confirmToken, 'tok-loading-refreshed');
    assert.equal(migrateCalls[0].targetProject, 'D:/Projects/Alpha');

    ctrl.dispose();
  }

  // 2. Error preview keyboard path
  {
    const env = createMockDomEnv();
    let previewMode = 'error';
    const migrateCalls = [];

    const ctrl = batchUi.createSessionBatchController({
      document: env.doc,
      window: env.win,
      lang: 'en',
      invokeBatchAction: async (payload) => {
        if (payload.action === 'preview') {
          if (previewMode === 'error') {
            return { ok: false, error: 'Temporary storage lock' };
          }
          return {
            ok: true,
            sessionCount: 1,
            totalFiles: 2,
            humanSize: '512 KB',
            confirmToken: 'tok-error-recovered',
            backupPathPromise: '/bak/recovered'
          };
        }
        if (payload.action === 'migrate_project') {
          migrateCalls.push(payload);
          return {
            ok: true,
            count: 1,
            txId: 'tx-mig-err',
            backupDir: '/bak/recovered',
            targetProject: { projectName: 'Alpha' }
          };
        }
        return { ok: true };
      }
    });

    ctrl.start();
    ctrl.enterSelectionMode();
    ctrl.selectSession('sess-1');

    const openRes = await ctrl.openConfirmDialog('migrate', 'D:/Projects/Alpha');
    assert.equal(openRes.ok, false);
    assert.equal(openRes.previewState, 'error');

    const modal = env.doc.querySelector('[data-testid="ag-batch-confirm-dialog"]');
    const targetInput = env.doc.querySelector('[data-testid="ag-batch-migrate-target-input"]');
    const submitBtn = env.doc.querySelector('[data-testid="ag-batch-confirm-submit"]');

    // Pressing Enter while preview still fails keeps modal in error and never migrates
    targetInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await flushAsync();
    assert.equal(modal.getAttribute('data-preview-state'), 'error');
    assert.equal(submitBtn.disabled, true);
    assert.equal(migrateCalls.length, 0);

    // Pressing Enter when preview recovers transitions to ready WITHOUT migrating in the same invocation
    previewMode = 'ok';
    targetInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await flushAsync();
    assert.equal(modal.getAttribute('data-preview-state'), 'ready');
    assert.equal(submitBtn.disabled, false);
    assert.equal(migrateCalls.length, 0);

    // Subsequent explicit Enter executes migrate_project
    targetInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await flushAsync();
    assert.equal(migrateCalls.length, 1);
    assert.equal(migrateCalls[0].confirmToken, 'tok-error-recovered');
    assert.equal(migrateCalls[0].targetProject, 'D:/Projects/Alpha');

    ctrl.dispose();
  }

  // 3. Changed-target keyboard path
  {
    const env = createMockDomEnv();
    const previewTargets = [];
    const migrateCalls = [];

    const ctrl = batchUi.createSessionBatchController({
      document: env.doc,
      window: env.win,
      lang: 'en',
      invokeBatchAction: async (payload) => {
        if (payload.action === 'preview') {
          previewTargets.push(payload.targetProject);
          const suffix = payload.targetProject.includes('Beta') ? 'beta' : 'alpha';
          return {
            ok: true,
            sessionCount: 1,
            totalFiles: suffix === 'beta' ? 6 : 2,
            humanSize: suffix === 'beta' ? '1.2 MB' : '512 KB',
            confirmToken: `tok-${suffix}`,
            backupPathPromise: `/bak/${suffix}`
          };
        }
        if (payload.action === 'migrate_project') {
          migrateCalls.push(payload);
          return {
            ok: true,
            count: 1,
            txId: 'tx-mig-changed',
            backupDir: '/bak/beta',
            targetProject: { projectName: 'Beta' }
          };
        }
        return { ok: true };
      }
    });

    ctrl.start();
    ctrl.enterSelectionMode();
    ctrl.selectSession('sess-1');

    const openRes = await ctrl.openConfirmDialog('migrate', 'D:/Projects/Alpha');
    assert.equal(openRes.ok, true);

    const modal = env.doc.querySelector('[data-testid="ag-batch-confirm-dialog"]');
    const targetInput = env.doc.querySelector('[data-testid="ag-batch-migrate-target-input"]');
    const submitBtn = env.doc.querySelector('[data-testid="ag-batch-confirm-submit"]');
    const backupEl = env.doc.querySelector('[data-testid="ag-batch-impact-backup"]');

    assert.equal(backupEl.textContent, '/bak/alpha');

    // User edits target input and presses Enter without firing change first
    targetInput.value = 'D:/Projects/Beta';
    targetInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await flushAsync();

    // First Enter refreshes preview for Beta and returns without executing migrate_project
    assert.deepEqual(previewTargets, ['D:/Projects/Alpha', 'D:/Projects/Beta']);
    assert.equal(modal.getAttribute('data-preview-state'), 'ready');
    assert.equal(submitBtn.disabled, false);
    assert.equal(backupEl.textContent, '/bak/beta');
    assert.equal(migrateCalls.length, 0);

    // Second explicit Enter executes migrate_project with Beta's refreshed token
    targetInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
    await flushAsync();
    assert.equal(migrateCalls.length, 1);
    assert.equal(migrateCalls[0].targetProject, 'D:/Projects/Beta');
    assert.equal(migrateCalls[0].confirmToken, 'tok-beta');

    ctrl.dispose();
  }
});

test('CSS reserves explicit impact line-heights and disables loading animation under prefers-reduced-motion', () => {
  const css = batchUi.buildSessionBatchCss();
  assert.match(css, /\.ag-sbm-impact-row[\s\S]*?min-height:\s*20px;[\s\S]*?line-height:\s*20px;/);
  assert.match(css, /\.ag-sbm-impact-val[\s\S]*?line-height:\s*20px;[\s\S]*?min-height:\s*20px;/);
  assert.match(
    css,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.ag-sbm-impact-val\.is-loading[\s\S]*?\.ag-sbm-history-item\.is-loading[\s\S]*?animation:\s*none\s*!important;/
  );
});
