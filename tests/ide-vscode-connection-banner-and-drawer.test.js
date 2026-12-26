'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { SUPPORTED_VSCODE_LOCALES, getWebviewLocaleStrings, t } = require('../ide/vscode/i18n');
const { buildWebviewHtml } = require('../ide/vscode/webview-html');
const { createExtensionController } = require('../ide/vscode/extension');
const ideBridge = require('../lib/ide-bridge');

const BOOTSTRAP_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'ide', 'vscode', 'webview-bootstrap.js'),
  'utf8'
);

function createBootstrapDomHarness(bootConfig = {}) {
  const elementsById = new Map();
  const windowListeners = new Map();
  const docListeners = new Map();
  const postedToHost = [];
  const intervals = [];
  const timeouts = [];

  function makeEl(tagName = 'div') {
    const attrs = new Map();
    const listeners = new Map();
    let _textContent = '';
    const el = {
      tagName: String(tagName).toUpperCase(),
      children: [],
      dataset: {},
      hidden: false,
      tabIndex: 0,
      value: '',
      selected: false,
      parentElement: null,
      get id() {
        return attrs.get('id') || '';
      },
      set id(v) {
        attrs.set('id', String(v));
        if (v) elementsById.set(String(v), el);
      },
      get className() {
        return attrs.get('class') || '';
      },
      set className(v) {
        attrs.set('class', String(v || ''));
      },
      get textContent() {
        if (this.children.length > 0 && !_textContent) {
          return this.children.map((c) => c.textContent).join(' ');
        }
        return _textContent;
      },
      set textContent(v) {
        _textContent = String(v ?? '');
        this.children = [];
      },
      classList: {
        add(c) {
          const cur = (attrs.get('class') || '').split(/\s+/).filter(Boolean);
          if (!cur.includes(c)) cur.push(c);
          attrs.set('class', cur.join(' '));
        },
        remove(c) {
          attrs.set(
            'class',
            (attrs.get('class') || '')
              .split(/\s+/)
              .filter((x) => x && x !== c)
              .join(' ')
          );
        },
        toggle(c, force) {
          const has = this.contains(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.add(c);
          else this.remove(c);
          return next;
        },
        contains(c) {
          return (attrs.get('class') || '').split(/\s+/).includes(c);
        }
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id' && v) elementsById.set(String(v), el);
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        if (child) {
          child.parentElement = this;
          this.children.push(child);
          if (child.id) elementsById.set(child.id, child);
        }
        return child;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, ev = {}) {
        const list = listeners.get(type) || [];
        for (const fn of list) {
          await fn(ev);
        }
      },
      focus() {}
    };
    return el;
  }

  const registerEl = (id, tag = 'div', hidden = false) => {
    const el = makeEl(tag);
    el.id = id;
    el.hidden = hidden;
    return el;
  };

  const bootEl = registerEl('ag-ide-boot-config', 'script');
  bootEl.textContent = JSON.stringify({
    lang: 'en',
    viewMode: 'sidebar',
    defaultPanel: 'context',
    connected: false,
    initialSessions: [],
    activeSessionId: null,
    pinnedSessionId: null,
    workspaceUnmatched: false,
    noWorkspaceFolder: false,
    i18n: getWebviewLocaleStrings('en'),
    ...bootConfig
  });

  registerEl('ag-ide-status-dot', 'span');
  registerEl('ag-ide-session-bar', 'div');
  registerEl('ag-ide-session-select', 'select');
  registerEl('ag-ide-view-tabs', 'div');
  registerEl('ag-ide-conn-banner', 'div', Boolean(bootConfig.connected));
  registerEl('ag-ide-conn-banner-title', 'span');
  registerEl('ag-ide-conn-banner-desc', 'span');
  registerEl('ag-ide-conn-retry', 'button');
  registerEl('ag-ide-conn-logs', 'button');
  registerEl('ag-ide-btn-files', 'button');
  registerEl('ag-ide-btn-export', 'button');
  registerEl('ag-ide-btn-refresh', 'button');
  registerEl('ag-ide-btn-tab', 'button');
  registerEl('ag-ide-files-drawer', 'div', true);
  registerEl('ag-ide-files-count', 'span');
  registerEl('ag-ide-files-open-error', 'div', true);
  registerEl('ag-ide-files-open-error-text', 'span');
  registerEl('ag-ide-files-open-error-dismiss', 'button');
  registerEl('ag-ide-files-list', 'div');
  registerEl('ag-ide-mount', 'div');
  registerEl('ag-ide-boot-overlay', 'div');
  registerEl('ag-ide-boot-text', 'div');
  registerEl('ag-ide-boot-retry', 'button', true);

  const bodyEl = makeEl('body');
  const rootEl = makeEl('html');
  rootEl.dir = 'ltr';
  const rootStyleMap = new Map();
  rootEl.style = {
    setProperty(k, v) { rootStyleMap.set(k, String(v)); },
    getPropertyValue(k) { return rootStyleMap.get(k) || ''; }
  };
  const documentObj = {
    body: bodyEl,
    documentElement: rootEl,
    hidden: false,
    getElementById: (id) => elementsById.get(id) || null,
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };

  const windowObj = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      const list = windowListeners.get(ev?.type) || [];
      for (const fn of list) fn(ev);
    }
  };

  const sandbox = {
    window: windowObj,
    document: documentObj,
    acquireVsCodeApi: () => ({
      postMessage: (msg) => postedToHost.push(msg)
    }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setInterval: (fn) => {
      const id = intervals.length + 1;
      intervals.push({ id, fn });
      return id;
    },
    clearInterval: () => {},
    setTimeout: (fn) => {
      const id = timeouts.length + 1;
      timeouts.push({ id, fn });
      return id;
    },
    clearTimeout: () => {},
    Date,
    Promise,
    Error,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(BOOTSTRAP_SRC, sandbox);

  return {
    sandbox,
    elementsById,
    postedToHost,
    el: (id) => elementsById.get(id),
    async fireDomContentLoaded() {
      for (const fn of docListeners.get('DOMContentLoaded') || []) {
        await fn();
      }
    },
    async fireHostMessage(data) {
      for (const fn of windowListeners.get('message') || []) {
        await fn({ data });
      }
    }
  };
}

test('webview-html and i18n: renders #ag-ide-conn-banner below tabs across states and all supported locales', () => {
  const requiredKeys = [
    'webview.connBannerWaitingTitle',
    'webview.connBannerWaitingDesc',
    'webview.connBannerUnmatchedTitle',
    'webview.connBannerUnmatchedDesc',
    'webview.connBannerNoFolderTitle',
    'webview.connBannerNoFolderDesc',
    'webview.openLogsBtn',
    'webview.filesLoading',
    'webview.filesLoadError',
    'webview.filesOfflineError',
    'webview.filesStatusOffline',
    'webview.filesStatusError',
    'webview.filesOpenError',
    'webview.dismissBtn'
  ];

  for (const code of SUPPORTED_VSCODE_LOCALES) {
    const strings = getWebviewLocaleStrings(code);
    for (const key of requiredKeys) {
      assert.equal(typeof strings[key], 'string', `${code} missing ${key}`);
      assert.ok(strings[key].trim().length > 0, `${code}.${key} must be non-empty`);
    }
    assert.ok(
      strings['webview.filesOpenError'].includes('{name}'),
      `${code}.webview.filesOpenError must keep {name}`
    );
  }

  const disconnectedHtml = buildWebviewHtml({
    cspSource: 'vscode-webview://unit',
    coreUri: 'vscode-webview://unit/core.js',
    bootstrapUri: 'vscode-webview://unit/bootstrap.js',
    rendererUri: 'vscode-webview://unit/renderer.js',
    nonce: 'nonce123',
    lang: 'en',
    bootConfig: { connected: false }
  });

  const tabsIdx = disconnectedHtml.indexOf('id="ag-ide-view-tabs"');
  const bannerIdx = disconnectedHtml.indexOf('id="ag-ide-conn-banner"');
  const drawerIdx = disconnectedHtml.indexOf('id="ag-ide-files-drawer"');
  assert.ok(
    tabsIdx > 0 && bannerIdx > tabsIdx && drawerIdx > bannerIdx,
    '#ag-ide-conn-banner must sit below tabs and above drawer'
  );
  assert.match(disconnectedHtml, /id="ag-ide-conn-banner"[^>]*data-state="waiting">/);
  assert.equal(/id="ag-ide-conn-banner"[^>]*hidden/.test(disconnectedHtml), false);
  assert.match(disconnectedHtml, /id="ag-ide-conn-retry"/);
  assert.match(disconnectedHtml, /id="ag-ide-conn-logs"/);
  assert.match(disconnectedHtml, /id="ag-ide-files-open-error"/);
  assert.match(disconnectedHtml, /--vscode-inputValidation-warningBackground/);
  assert.match(disconnectedHtml, /--vscode-errorForeground/);
  assert.equal(disconnectedHtml.includes('/ide-sessions'), false);

  const connectedHtml = buildWebviewHtml({
    cspSource: 'vscode-webview://unit',
    coreUri: 'vscode-webview://unit/core.js',
    bootstrapUri: 'vscode-webview://unit/bootstrap.js',
    rendererUri: 'vscode-webview://unit/renderer.js',
    nonce: 'nonce123',
    lang: 'en',
    bootConfig: { connected: true, activeSessionId: 'sess-1' }
  });
  assert.match(connectedHtml, /id="ag-ide-conn-banner"[^>]*data-state="connected" hidden>/);

  const noFolderHtml = buildWebviewHtml({
    cspSource: 'vscode-webview://unit',
    coreUri: 'vscode-webview://unit/core.js',
    bootstrapUri: 'vscode-webview://unit/bootstrap.js',
    rendererUri: 'vscode-webview://unit/renderer.js',
    nonce: 'nonce123',
    lang: 'en',
    bootConfig: { connected: true, noWorkspaceFolder: true, activeSessionId: null }
  });
  assert.match(noFolderHtml, /id="ag-ide-conn-banner"[^>]*data-state="unmatched">/);
  assert.ok(noFolderHtml.includes(t('en', 'webview.connBannerNoFolderTitle')));
});

test('extension host: /ide-sessions errors update connected=false and notify webviews; open-diagnostics reveals outputChannel', async () => {
  const outputLines = [];
  const outputShowCalls = [];
  let registeredProvider = null;
  let shouldFailSessions = false;

  const posted = [];
  let msgHandler = null;
  const sidebarWv = {
    cspSource: 'vscode-webview://unit',
    options: null,
    html: '',
    asWebviewUri: (uri) => ({
      toString: () => `vscode-webview://unit/${path.basename(uri.fsPath)}`
    }),
    postMessage: async (msg) => {
      posted.push(msg);
      return true;
    },
    onDidReceiveMessage: (fn) => {
      msgHandler = fn;
      return { dispose() {} };
    }
  };

  const mockVscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: 1, Beside: 2 },
    Uri: {
      file: (p) => ({ fsPath: p, toString: () => `file://${p}` }),
      parse: (u) => ({ toString: () => u })
    },
    env: { language: 'en' },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: '/work/demo' } }],
      getConfiguration: () => ({ get: (_k, def) => def })
    },
    window: {
      createOutputChannel: () => ({
        appendLine: (line) => outputLines.push(line),
        show: (preserveFocus) => outputShowCalls.push(preserveFocus),
        dispose() {}
      }),
      createStatusBarItem: () => ({ text: '', tooltip: '', show() {}, hide() {}, dispose() {} }),
      registerWebviewViewProvider: (_id, provider) => {
        registeredProvider = provider;
        return { dispose() {} };
      }
    },
    commands: { registerCommand: () => ({ dispose() {} }) }
  };

  const ctrl = createExtensionController(mockVscode, {
    ideBridgeModule: {
      IDE_BRIDGE_CAPABILITIES: ideBridge.IDE_BRIDGE_CAPABILITIES,
      createIdeBridge: () => ({
        capabilities: ideBridge.IDE_BRIDGE_CAPABILITIES,
        async dispatch(route) {
          if (route === '/ide-sessions') {
            if (shouldFailSessions) {
              throw new Error('ECONNREFUSED 127.0.0.1:51234\n    at Object.connect');
            }
            return {
              ok: true,
              connected: true,
              sessions: [{ id: 'sess-live-1', title: 'Live Session', workspaceMatched: true }],
              activeSessionId: 'sess-live-1',
              workspaceUnmatched: false,
              noWorkspaceFolder: false
            };
          }
          if (route === '/ide-status-summary') {
            return { ok: true, connected: !shouldFailSessions };
          }
          return { ok: true };
        },
        dispose() {}
      })
    }
  });

  ctrl.register({ subscriptions: [] });
  registeredProvider.resolveWebviewView({
    visible: true,
    webview: sidebarWv,
    onDidChangeVisibility: () => ({ dispose() {} }),
    onDidDispose: () => {}
  });

  await ctrl.refreshAll({ force: true });
  assert.equal(ctrl.getStateForTest().connected, true);
  assert.equal(ctrl.getStateForTest().activeSessionId, 'sess-live-1');
  assert.equal(ctrl.getStateForTest().lastSessionsError, null);

  posted.length = 0;
  shouldFailSessions = true;
  await ctrl.refreshAll({ force: true });

  assert.equal(ctrl.getStateForTest().connected, false);
  assert.equal(ctrl.getStateForTest().activeSessionId, null);
  assert.equal(ctrl.getStateForTest().sessionsCount, 0);
  assert.equal(ctrl.getStateForTest().lastSessionsError, 'ECONNREFUSED 127.0.0.1:51234');

  const disconnectMsg = posted.find((m) => m.type === 'sessions-update');
  assert.ok(disconnectMsg, 'must post sessions-update to visible webview on /ide-sessions failure');
  assert.equal(disconnectMsg.connected, false);
  assert.equal(disconnectMsg.activeSessionId, null);
  assert.deepEqual(disconnectMsg.sessions, []);

  await msgHandler({ type: 'open-diagnostics' });
  assert.deepEqual(outputShowCalls, [true], 'open-diagnostics must reveal the OutputChannel');

  posted.length = 0;
  shouldFailSessions = false;
  await ctrl.refreshAll({ force: true });
  assert.equal(ctrl.getStateForTest().connected, true);
  assert.equal(ctrl.getStateForTest().lastSessionsError, null);
  const reconnectMsg = posted.find((m) => m.type === 'sessions-update');
  assert.equal(reconnectMsg?.connected, true);

  ctrl.dispose();
});

test('webview-bootstrap: connection banner transitions, Retry/Open Logs actions, and drawer loading/error/open-error flows', async () => {
  const harness = createBootstrapDomHarness({ connected: false });
  await harness.fireDomContentLoaded();

  const banner = harness.el('ag-ide-conn-banner');
  const bannerTitle = harness.el('ag-ide-conn-banner-title');
  const bannerDesc = harness.el('ag-ide-conn-banner-desc');
  assert.equal(banner.hidden, false);
  assert.equal(banner.getAttribute('data-state'), 'waiting');
  assert.equal(bannerTitle.textContent, t('en', 'webview.connBannerWaitingTitle'));
  assert.equal(bannerDesc.textContent, t('en', 'webview.connBannerWaitingDesc'));

  harness.postedToHost.length = 0;
  await harness.el('ag-ide-conn-retry').trigger('click');
  assert.equal(
    harness.postedToHost.some((m) => m.type === 'refresh-all'),
    true
  );

  await harness.el('ag-ide-conn-logs').trigger('click');
  assert.equal(
    harness.postedToHost.some((m) => m.type === 'open-diagnostics'),
    true
  );

  await harness.fireHostMessage({
    type: 'sessions-update',
    connected: true,
    sessions: [{ id: 'other-1', title: 'Other Workspace', workspaceMatched: false }],
    activeSessionId: null,
    pinnedSessionId: null,
    workspaceUnmatched: true,
    noWorkspaceFolder: false
  });
  assert.equal(banner.hidden, false);
  assert.equal(banner.getAttribute('data-state'), 'unmatched');
  assert.equal(bannerTitle.textContent, t('en', 'webview.connBannerUnmatchedTitle'));

  await harness.fireHostMessage({
    type: 'sessions-update',
    connected: true,
    sessions: [],
    activeSessionId: null,
    pinnedSessionId: null,
    workspaceUnmatched: false,
    noWorkspaceFolder: true
  });
  assert.equal(banner.hidden, false);
  assert.equal(bannerTitle.textContent, t('en', 'webview.connBannerNoFolderTitle'));

  await harness.fireHostMessage({
    type: 'sessions-update',
    connected: true,
    sessions: [{ id: 'sess-1', title: 'Matched', workspaceMatched: true }],
    activeSessionId: 'sess-1',
    pinnedSessionId: null,
    workspaceUnmatched: false,
    noWorkspaceFolder: false
  });
  assert.equal(banner.hidden, true);
  assert.equal(banner.getAttribute('data-state'), 'connected');

  await harness.fireHostMessage({
    type: 'sessions-update',
    connected: false,
    sessions: [],
    activeSessionId: null,
    pinnedSessionId: null,
    workspaceUnmatched: false,
    noWorkspaceFolder: false,
    error: 'ECONNREFUSED /ide-sessions'
  });
  assert.equal(banner.hidden, false);
  assert.equal(banner.getAttribute('data-state'), 'waiting');
  assert.equal(bannerTitle.textContent.includes('/ide-sessions'), false);
  assert.equal(bannerDesc.textContent.includes('/ide-sessions'), false);

  const pendingInvResolvers = [];
  let openItemMode = 'reject';
  harness.sandbox.window.__AGContextMeterHostTransport.invoke = (route) => {
    if (route === '/context-env-inventory') {
      return new Promise((resolve, reject) => {
        pendingInvResolvers.push({ resolve, reject });
      });
    }
    if (route === '/open-context-item') {
      if (openItemMode === 'reject') return Promise.reject(new Error('ENOENT'));
      if (openItemMode === 'not-ok') return Promise.resolve({ ok: false, error: 'Missing file' });
      return Promise.resolve({ ok: true });
    }
    return Promise.resolve({ ok: true });
  };

  const filesBtn = harness.el('ag-ide-btn-files');
  const filesDrawer = harness.el('ag-ide-files-drawer');
  const filesList = harness.el('ag-ide-files-list');

  await filesBtn.trigger('click');
  assert.equal(filesDrawer.hidden, false);
  assert.equal(filesList.children.length, 1);
  assert.equal(filesList.children[0].className, 'ag-ide-files-loading');
  assert.ok(filesList.textContent.includes(t('en', 'webview.filesLoading')));

  pendingInvResolvers.shift().reject(new Error('Bridge offline'));
  await new Promise((r) => setImmediate(r));

  assert.equal(filesList.children[0].className, 'ag-ide-files-error');
  assert.ok(filesList.textContent.includes(t('en', 'webview.filesOfflineError')));
  const retryBtn = filesList.children[0].children.find((c) =>
    c.className.includes('ag-ide-files-retry')
  );
  assert.ok(retryBtn, 'drawer error state must include Retry button');

  await retryBtn.trigger('click');
  assert.equal(filesList.children[0].className, 'ag-ide-files-loading');
  pendingInvResolvers.shift().resolve({ ok: false });
  await new Promise((r) => setImmediate(r));
  assert.equal(filesList.children[0].className, 'ag-ide-files-error');

  const retryBtn2 = filesList.children[0].children.find((c) =>
    c.className.includes('ag-ide-files-retry')
  );
  await retryBtn2.trigger('click');
  const staleReq = pendingInvResolvers.shift();
  await harness.el('ag-ide-btn-refresh').trigger('click');
  const freshReq = pendingInvResolvers.shift();

  freshReq.resolve({
    ok: true,
    inventory: {
      memoryFiles: [{ itemId: 'mem-1', name: 'AGENTS.md', scopeLabel: 'Workspace' }]
    }
  });
  await new Promise((r) => setImmediate(r));
  staleReq.reject(new Error('Stale failure'));
  await new Promise((r) => setImmediate(r));

  assert.equal(filesList.children.length, 1);
  assert.equal(filesList.children[0].className, 'ag-ide-file-item');
  assert.ok(filesList.textContent.includes('AGENTS.md'));

  const fileBtn = filesList.children[0];
  const openErr = harness.el('ag-ide-files-open-error');
  const openErrText = harness.el('ag-ide-files-open-error-text');
  assert.equal(openErr.hidden, true);

  openItemMode = 'reject';
  await fileBtn.trigger('click');
  assert.equal(openErr.hidden, false);
  assert.ok(openErrText.textContent.includes('AGENTS.md'));

  await harness.el('ag-ide-files-open-error-dismiss').trigger('click');
  assert.equal(openErr.hidden, true);

  openItemMode = 'not-ok';
  await fileBtn.trigger('click');
  assert.equal(openErr.hidden, false);
  assert.ok(openErrText.textContent.includes('AGENTS.md'));
});

test('P2-5 Webview banner and drawer tokens guarantee WCAG >= 4.5:1 across dark/light themes and disable animations in lite/reduced-motion/hidden states', async () => {
  const html = buildWebviewHtml({
    cspSource: 'vscode-webview://test',
    coreUri: 'vscode-webview://test/core.js',
    bootstrapUri: 'vscode-webview://test/bootstrap.js',
    rendererUri: 'vscode-webview://test/renderer.js',
    nonce: 'nonce-p25',
    lang: 'en',
    bootConfig: { connected: false }
  });

  assert.ok(html.includes('body.vscode-light'));
  assert.ok(html.includes(':root[data-theme="light"]'));
  assert.ok(html.includes('@media (prefers-reduced-motion: reduce)'));
  assert.ok(html.includes(':root[data-ag-lite-mode="1"]'));
  assert.ok(html.includes(':root[data-ag-hidden="1"]'));
  assert.ok(html.includes('var(--ag-ide-warn-desc-fg)'));
  assert.ok(html.includes('var(--ag-ide-err-fg)'));

  const parseHex = (hex) => {
    const clean = String(hex).trim().replace(/^#/, '');
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16)
    };
  };
  const lum = ({ r, g, b }) => {
    const f = (c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (fgHex, bgHex) => {
    const l1 = lum(parseHex(fgHex));
    const l2 = lum(parseHex(bgHex));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  const harness = createBootstrapDomHarness({ connected: false, lang: 'en', liteMode: false });
  await harness.fireDomContentLoaded();
  const rootProps = harness.sandbox.document.documentElement.style;

  let simulatedCssVars = { '--vscode-sideBar-background': '#ffffff' };
  harness.sandbox.getComputedStyle = () => ({
    getPropertyValue(name) {
      return simulatedCssVars[name] || '';
    }
  });
  harness.sandbox.document.body.classList.add('vscode-light');
  harness.sandbox.window.dispatchEvent({ type: 'ag-host-theme-palette-change' });

  const lightBannerDesc = rootProps.getPropertyValue('--ag-ide-banner-desc-fg');
  const lightBannerTitle = rootProps.getPropertyValue('--ag-ide-banner-fg');
  const lightErrFg = rootProps.getPropertyValue('--ag-ide-error-fg');
  assert.ok(lightBannerDesc && ratio(lightBannerDesc, '#fef3e2') >= 4.5, `light banner desc contrast must be >= 4.5:1, got ${lightBannerDesc}`);
  assert.ok(lightBannerTitle && ratio(lightBannerTitle, '#fef3e2') >= 4.5, `light banner title contrast must be >= 4.5:1, got ${lightBannerTitle}`);
  assert.ok(lightErrFg && ratio(lightErrFg, '#fdecec') >= 4.5, `light error contrast must be >= 4.5:1, got ${lightErrFg}`);

  simulatedCssVars = { '--vscode-sideBar-background': '#141416' };
  harness.sandbox.document.body.classList.remove('vscode-light');
  harness.sandbox.document.body.classList.add('vscode-dark');
  harness.sandbox.window.dispatchEvent({ type: 'ag-host-theme-palette-change' });

  const darkBannerDesc = rootProps.getPropertyValue('--ag-ide-banner-desc-fg');
  const darkBannerTitle = rootProps.getPropertyValue('--ag-ide-banner-fg');
  const darkErrFg = rootProps.getPropertyValue('--ag-ide-error-fg');
  assert.ok(darkBannerDesc && ratio(darkBannerDesc, '#2f2515') >= 4.5, `dark banner desc contrast must be >= 4.5:1, got ${darkBannerDesc}`);
  assert.ok(darkBannerTitle && ratio(darkBannerTitle, '#2f2515') >= 4.5, `dark banner title contrast must be >= 4.5:1, got ${darkBannerTitle}`);
  assert.ok(darkErrFg && ratio(darkErrFg, '#2e191a') >= 4.5, `dark error contrast must be >= 4.5:1, got ${darkErrFg}`);

  harness.sandbox.window.__AGContextMeterSettings = { liteMode: true };
  harness.sandbox.window.dispatchEvent({ type: 'ag-lite-mode-change' });
  assert.equal(harness.sandbox.document.documentElement.getAttribute('data-ag-lite-mode'), '1');
  await harness.el('ag-ide-btn-refresh').trigger('click');
  assert.equal(
    harness.el('ag-ide-btn-refresh').classList.contains('is-spinning'),
    false,
    'lite mode must not add spinning animation class on refresh'
  );
});
