'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

const ROOT_DIR = path.resolve(__dirname, '..');
const MAIN_MJS_URL = pathToFileURL(path.join(ROOT_DIR, 'sidecars', 'panel', 'main.mjs')).href;
const liveI18n = require('../lib/live-i18n');
const { createLiveRequestHandler } = require('../lib/live-host');
const modulesConfig = require('../lib/modules-config');

function createInteractiveDomSandbox(opts = {}) {
  const isHostPage = opts.isHostPage !== false;
  const observers = [];
  const pendingRaf = [];
  const attrsMapOf = new WeakMap();

  const emitMutation = (record) => {
    for (const obs of observers) {
      if (obs.connected) {
        obs.callback([record], obs);
      }
    }
  };

  const mkNode = (nodeType, tagName, init = {}) => {
    const attrs = new Map(Object.entries(init.attrs || {}));
    const el = {
      nodeType,
      tagName: tagName ? tagName.toUpperCase() : null,
      id: init.id || '',
      className: init.className || '',
      _nodeValue: init.nodeValue ?? '',
      children: [],
      childNodes: [],
      firstChild: null,
      lastChild: null,
      nextSibling: null,
      previousSibling: null,
      parentElement: null,
      parentNode: null,
      isConnected: true,
      isContentEditable: Boolean(init.isContentEditable),
      style: {},
      get nodeValue() {
        return this._nodeValue;
      },
      set nodeValue(v) {
        this._nodeValue = String(v);
      },
      get textContent() {
        if (this.nodeType === 3) return this._nodeValue;
        return this.childNodes.map((c) => (c.nodeType === 3 ? c._nodeValue : c.textContent)).join('');
      },
      get childElementCount() {
        return this.children.length;
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getBoundingClientRect() {
        return init.rect || { top: 8, left: 16, width: 120, height: 24 };
      },
      matches(sel) {
        return String(sel || '').split(',').some((s) => {
          const t = s.trim();
          if (!t) return false;
          if (t.startsWith('#')) return this.id === t.slice(1);
          if (t.startsWith('.')) return this.className.split(/\s+/).includes(t.slice(1));
          const am = t.match(/^([a-z]+)?\[([^=\]]+)(?:="([^"]*)")?\]$/i);
          if (am) {
            const [, tg, at, vl] = am;
            if ((!tg || this.tagName === tg.toUpperCase()) && this.hasAttribute(at)) {
              return vl === undefined || this.getAttribute(at) === vl;
            }
            return false;
          }
          return this.tagName === t.toUpperCase();
        });
      },
      closest(selList) {
        const sels = String(selList || '').split(',').map((s) => s.trim()).filter(Boolean);
        let cur = this.nodeType === 1 ? this : this.parentElement;
        while (cur && cur.nodeType === 1) {
          for (const s of sels) {
            if (cur.matches(s)) return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      appendChild(c) {
        c.parentElement = this;
        c.parentNode = this;
        c.previousSibling = this.lastChild;
        c.nextSibling = null;
        if (this.lastChild) this.lastChild.nextSibling = c;
        else this.firstChild = c;
        this.lastChild = c;
        this.childNodes.push(c);
        if (c.nodeType === 1) this.children.push(c);
        emitMutation({ type: 'childList', target: this, addedNodes: [c] });
        return c;
      }
    };
    attrsMapOf.set(el, attrs);
    return el;
  };

  const body = mkNode(1, 'BODY');
  const el = (tag, init = {}) => mkNode(1, tag, init);
  const text = (val) => mkNode(3, null, { nodeValue: val });

  const settingsBtn = el('button');
  const settingsText = text('Settings');
  settingsBtn.appendChild(settingsText);

  const attrTarget = el('input', {
    attrs: {
      title: 'Settings',
      placeholder: 'Search settings',
      'aria-label': 'New Conversation',
      'data-tooltip': 'Split Right',
      alt: 'Settings',
      'aria-description': 'New Conversation'
    }
  });

  const multiJoinSpan = el('span');
  const joinPart1 = el('span');
  const joinText1 = text('No ');
  joinPart1.appendChild(joinText1);
  const joinPart2 = el('span');
  const joinText2 = text('automations');
  joinPart2.appendChild(joinText2);
  const joinPart3 = el('span');
  const joinText3 = text(' yet');
  joinPart3.appendChild(joinText3);
  multiJoinSpan.appendChild(joinPart1);
  multiJoinSpan.appendChild(joinPart2);
  multiJoinSpan.appendChild(joinPart3);

  const allTextSpan = el('span');
  const allText1 = text('Split ');
  const allText2 = text('Right');
  allTextSpan.appendChild(allText1);
  allTextSpan.appendChild(allText2);

  const effortWrap = el('div', { attrs: { 'data-testid': 'model-selector-effort-option' } });
  const effortText = text('High');
  effortWrap.appendChild(effortText);

  const brandWrap = el('div', { attrs: { 'data-testid': 'title-menu-bar-item' } });
  const brandText = text('Antigravity');
  brandWrap.appendChild(brandText);

  const hostMutatedBtn = el('button');
  const hostMutatedText = text('Settings');
  hostMutatedBtn.appendChild(hostMutatedText);

  const hostMutatedAttrEl = el('button', { attrs: { 'aria-label': 'New Conversation' } });

  body.appendChild(settingsBtn);
  body.appendChild(attrTarget);
  body.appendChild(multiJoinSpan);
  body.appendChild(allTextSpan);
  body.appendChild(effortWrap);
  body.appendChild(brandWrap);
  body.appendChild(hostMutatedBtn);
  body.appendChild(hostMutatedAttrEl);

  const findBySelector = (rootNode, selList) => {
    const sels = String(selList || '').split(',').map((s) => s.trim()).filter(Boolean);
    const stack = [rootNode];
    while (stack.length) {
      const cur = stack.shift();
      if (!cur || cur.nodeType !== 1) continue;
      if (sels.some((s) => cur.matches(s))) return cur;
      for (const c of cur.children) stack.push(c);
    }
    return null;
  };

  const listeners = new Map();
  const nodeFilterObj = { SHOW_ALL: 0xFFFFFFFF, SHOW_ELEMENT: 1, SHOW_TEXT: 4 };
  const doc = {
    documentElement: body,
    body,
    readyState: 'complete',
    title: 'Antigravity',
    activeElement: null,
    getElementById: () => null,
    querySelector: (sel) => findBySelector(body, sel),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    createTreeWalker(rootNode, whatToShow = nodeFilterObj.SHOW_ALL) {
      const list = [];
      const walk = (n) => {
        if (!n) return;
        const mask = n.nodeType === 1 ? nodeFilterObj.SHOW_ELEMENT : (n.nodeType === 3 ? nodeFilterObj.SHOW_TEXT : 0);
        if ((whatToShow & mask) !== 0) list.push(n);
        if (Array.isArray(n.childNodes)) {
          for (const c of n.childNodes) walk(c);
        }
      };
      walk(rootNode);
      let idx = -1;
      return {
        currentNode: rootNode,
        nextNode() {
          idx += 1;
          if (idx >= list.length) return null;
          this.currentNode = list[idx];
          return this.currentNode;
        }
      };
    }
  };

  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.connected = false;
      observers.push(this);
    }
    observe() {
      this.connected = true;
    }
    disconnect() {
      this.connected = false;
    }
  }

  const win = {
    ...(isHostPage ? { __APP_CONFIG__: { csrfToken: 'tok' }, __AGContextMeter: { version: '1.1.91' } } : {}),
    document: doc,
    MutationObserver: MockMutationObserver,
    requestAnimationFrame(cb) {
      pendingRaf.push(cb);
      return pendingRaf.length;
    },
    setTimeout,
    clearTimeout
  };
  win.window = win;
  const ctx = vm.createContext({
    window: win,
    globalThis: win,
    document: doc,
    NodeFilter: nodeFilterObj,
    MutationObserver: MockMutationObserver,
    performance,
    setTimeout,
    clearTimeout,
    console
  });

  const flushRaf = () => {
    let guard = 0;
    while (pendingRaf.length > 0 && guard < 20) {
      const batch = pendingRaf.splice(0, pendingRaf.length);
      for (const fn of batch) fn();
      guard += 1;
    }
  };

  const hostUpdateText = (textNode, nextValue) => {
    textNode.nodeValue = nextValue;
    emitMutation({ type: 'characterData', target: textNode });
    flushRaf();
  };

  const mountButton = (label) => {
    const btn = el('button');
    const tn = text(label);
    btn.appendChild(tn);
    body.appendChild(btn);
    flushRaf();
    return tn;
  };

  return {
    ctx,
    win,
    body,
    observers,
    flushRaf,
    hostUpdateText,
    mountButton,
    isAnyObserverConnected: () => observers.some((o) => o.connected),
    evalExpr(expr) {
      return vm.runInContext(expr, ctx);
    },
    nodes: {
      settingsText,
      attrTarget,
      multiJoinSpan,
      joinText1,
      joinText2,
      joinText3,
      allTextSpan,
      allText1,
      allText2,
      effortText,
      brandText,
      hostMutatedText,
      hostMutatedAttrEl
    }
  };
}

function createCdpClientFactoryForDomMap(domByWs, delayByWs = null) {
  return async (wsUrl) => {
    const entry = domByWs.get(wsUrl);
    if (!entry) throw new Error(`unknown ws: ${wsUrl}`);
    const delayMs = typeof delayByWs === 'function' ? Number(delayByWs(wsUrl) || 0) : 0;
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    return {
      async evaluateValue(expression) {
        return entry.evalExpr(expression);
      },
      close() {}
    };
  };
}

function postJson(port, routePath, payload, secret) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: routePath,
      method: 'POST',
      headers: {
        Origin: 'vscode-file://vscode-app',
        'X-AG-Context-Token': secret,
        'Content-Type': 'application/json',
        Connection: 'close'
      }
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(payload || {}));
  });
}

test('W56-2 修复2A: 免改盘热汉化启用后取消全链路 10/10 原地无损还原（主窗口 + plugin:// 子框架、6类属性/拼接句/思考档位/宿主改写保护/观察器启停）', async () => {
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  const mainMod = await import(MAIN_MJS_URL);

  try {
    for (let round = 0; round < 10; round++) {
      liveI18n.clearRuntimeI18nCacheForTest();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ag-w56-i18n-r${round}-`));
      const stateDir = path.join(tmpDir, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      const fakeAsar = path.join(tmpDir, 'app.asar');
      fs.writeFileSync(fakeAsar, 'clean-stock-asar');
      process.env.AG_METER_STATE_DIR = stateDir;

      const wsMain = `ws://127.0.0.1:59101/devtools/page/main-${round}`;
      const wsSwarm = `ws://127.0.0.1:59101/devtools/page/swarm-${round}`;
      const mainDom = createInteractiveDomSandbox({ isHostPage: true });
      const swarmDom = createInteractiveDomSandbox({ isHostPage: true });
      const domMap = new Map([[wsMain, mainDom], [wsSwarm, swarmDom]]);
      const clientFactory = createCdpClientFactoryForDomMap(domMap);

      const pageTarget = { id: `main-${round}`, type: 'page', url: 'http://127.0.0.1:41000/c/s1', webSocketDebuggerUrl: wsMain };
      const swarmTarget = { id: `swarm-${round}`, type: 'iframe', url: 'plugin://swarm--board-1/', webSocketDebuggerUrl: wsSwarm };
      const discoverFn = async () => ({
        port: 59101,
        pages: [pageTarget],
        allPages: [pageTarget, swarmTarget]
      });

      const useSidecarPath = round % 2 === 1;

      try {
        if (!useSidecarPath) {
          const secret = `live-i18n-${round}`;
          const handler = createLiveRequestHandler({
            api: { origin: 'vscode-file://vscode-app' },
            secret,
            cdpPort: 59101,
            _injectRuntimeI18n: (opts) => liveI18n.injectRuntimeI18nIntoTargets({
              ...opts,
              _discoverCdp: discoverFn,
              _createCdpClient: clientFactory
            }),
            _probeRuntimeI18n: (opts) => liveI18n.probeRuntimeI18nTargets({
              ...opts,
              _discoverCdp: discoverFn,
              _createCdpClient: clientFactory
            })
          });
          const srv = http.createServer(handler);
          await new Promise((r) => srv.listen(0, '127.0.0.1', r));
          const port = srv.address().port;

          try {
            const onRes = await postJson(port, '/toggle-module', {
              name: 'chinese',
              enable: true,
              opts: { language: 'zh-CN', brandTitle: 'translated', asarPath: fakeAsar }
            }, secret);
            assert.equal(onRes.ok, true);
            assert.equal(onRes.restartRequired, false);

            for (const dom of [mainDom, swarmDom]) {
              assert.equal(dom.nodes.settingsText.nodeValue, '设置');
              assert.equal(dom.nodes.attrTarget.getAttribute('title'), '设置');
              assert.equal(dom.nodes.attrTarget.getAttribute('placeholder'), '搜索设置');
              assert.equal(dom.nodes.attrTarget.getAttribute('aria-label'), '新建会话');
              assert.equal(dom.nodes.attrTarget.getAttribute('data-tooltip'), '向右分屏');
              assert.equal(dom.nodes.attrTarget.getAttribute('alt'), '设置');
              assert.equal(dom.nodes.attrTarget.getAttribute('aria-description'), '新建会话');
              assert.equal(dom.nodes.multiJoinSpan.textContent, '暂无自动化');
              assert.equal(dom.nodes.allTextSpan.textContent, '向右分屏');
              assert.equal(dom.nodes.effortText.nodeValue, '高思考');
              assert.equal(dom.nodes.brandText.nodeValue, '反重力');
              assert.equal(dom.isAnyObserverConnected(), true);

              dom.hostUpdateText(dom.nodes.hostMutatedText, 'Host Custom Runtime Label');
              dom.nodes.hostMutatedAttrEl.setAttribute('aria-label', 'Host Dynamic Aria');
            }

            const offRes = await postJson(port, '/toggle-module', {
              name: 'chinese',
              enable: false,
              opts: { language: 'en', brandTitle: 'english', asarPath: fakeAsar }
            }, secret);
            assert.equal(offRes.ok, true);
            assert.equal(offRes.restartRequired, false);
            assert.equal(offRes.runtime.chineseActive, false);

            for (const dom of [mainDom, swarmDom]) {
              assert.equal(dom.nodes.settingsText.nodeValue, 'Settings');
              assert.equal(dom.nodes.attrTarget.getAttribute('title'), 'Settings');
              assert.equal(dom.nodes.attrTarget.getAttribute('placeholder'), 'Search settings');
              assert.equal(dom.nodes.attrTarget.getAttribute('aria-label'), 'New Conversation');
              assert.equal(dom.nodes.attrTarget.getAttribute('data-tooltip'), 'Split Right');
              assert.equal(dom.nodes.attrTarget.getAttribute('alt'), 'Settings');
              assert.equal(dom.nodes.attrTarget.getAttribute('aria-description'), 'New Conversation');
              assert.equal(dom.nodes.multiJoinSpan.textContent, 'No automations yet');
              assert.equal(dom.nodes.allTextSpan.textContent, 'Split Right');
              assert.equal(dom.nodes.effortText.nodeValue, 'High');
              assert.equal(dom.nodes.brandText.nodeValue, 'Antigravity');
              assert.equal(dom.nodes.hostMutatedText.nodeValue, 'Host Custom Runtime Label');
              assert.equal(dom.nodes.hostMutatedAttrEl.getAttribute('aria-label'), 'Host Dynamic Aria');
              assert.equal(dom.isAnyObserverConnected(), false);

              const mountedAfterOff = dom.mountButton('Cancel');
              assert.equal(mountedAfterOff.nodeValue, 'Cancel');
            }

            const reOnRes = await postJson(port, '/toggle-module', {
              name: 'chinese',
              enable: true,
              opts: { language: 'zh-CN', brandTitle: 'translated', asarPath: fakeAsar }
            }, secret);
            assert.equal(reOnRes.ok, true);
            assert.equal(mainDom.nodes.settingsText.nodeValue, '设置');
            assert.equal(mainDom.isAnyObserverConnected(), true);
            const mountedAfterReOn = mainDom.mountButton('Cancel');
            assert.equal(mountedAfterReOn.nodeValue, '取消');
          } finally {
            await new Promise((r) => {
              try { srv.closeAllConnections?.(); } catch {}
              srv.close(() => r());
            });
          }
        } else {
          const cfg = modulesConfig.loadModulesConfig({ stateDir });
          cfg.modules.chinese.enabled = true;
          cfg.modules.chinese.language = 'zh-CN';
          cfg.modules.chinese.brandTitle = 'translated';
          modulesConfig.saveModulesConfig(cfg, { stateDir });

          let injectCallCount = 0;
          const rt = await mainMod.bootNativeSidecarRuntime({
            testMode: true,
            forceStandalone: true,
            standalonePort: 0,
            skipAutoLauncherSync: true,
            lsAddress: '127.0.0.1:41000',
            stateDir,
            embeddedHost: {
              port: 49123,
              setWindowCount() {},
              registerOrigin() {},
              cdpBridgeMgr: { async syncPages() {} },
              getLiveInfo(extra = {}) { return { port: 49123, token: 't', version: '1.1.91', origins: [], ...extra }; },
              async invokeLocal() { return { ok: true }; },
              async stop() {}
            },
            i18nReverifyIntervalMs: 60000,
            i18nRetryBaseMs: 0,
            _inspectLiveCdpState: async () => ({
              cdpPortAlive: true,
              port: 59101,
              pages: [pageTarget],
              allTargets: [pageTarget, swarmTarget]
            }),
            _reinjectMissingCdpPages: async (ownedSnap, _liveInfo, opts) => {
              for (const p of ownedSnap.pages) {
                const prev = opts.verifiedPageMap.get(p.id) || { url: p.url, verifiedAt: Date.now(), ownedByAnother: false, ownerPort: 49123 };
                opts.verifiedPageMap.set(p.id, prev);
              }
              return { checked: 1, reinjected: false, ownedByAnother: false };
            },
            _injectRuntimeI18n: async (opts) => {
              injectCallCount += 1;
              return liveI18n.injectRuntimeI18nIntoTargets({
                ...opts,
                _discoverCdp: discoverFn,
                _createCdpClient: clientFactory
              });
            },
            _probeRuntimeI18n: async (opts) => liveI18n.probeRuntimeI18nTargets({
              ...opts,
              _discoverCdp: discoverFn,
              _createCdpClient: clientFactory
            })
          });

          try {
            await rt.runDualModePollCycle();
            assert.equal(injectCallCount, 1);
            assert.equal(mainDom.nodes.settingsText.nodeValue, '设置');
            assert.equal(swarmDom.nodes.effortText.nodeValue, '高思考');
            assert.equal(mainDom.nodes.brandText.nodeValue, '反重力');

            mainDom.hostUpdateText(mainDom.nodes.hostMutatedText, 'Sidecar Host Text');
            swarmDom.hostUpdateText(swarmDom.nodes.hostMutatedText, 'Swarm Host Text');

            await modulesConfig.updateModulesConfig({
              chinese: { enabled: false, language: 'en', brandTitle: 'english' }
            }, { stateDir });

            await rt.runDualModePollCycle();
            assert.equal(injectCallCount, 2, 'Sidecar 轮询检测到关闭后必须主动热推停用');
            assert.equal(mainDom.nodes.settingsText.nodeValue, 'Settings');
            assert.equal(mainDom.nodes.attrTarget.getAttribute('aria-label'), 'New Conversation');
            assert.equal(mainDom.nodes.multiJoinSpan.textContent, 'No automations yet');
            assert.equal(mainDom.nodes.effortText.nodeValue, 'High');
            assert.equal(mainDom.nodes.brandText.nodeValue, 'Antigravity');
            assert.equal(mainDom.nodes.hostMutatedText.nodeValue, 'Sidecar Host Text');
            assert.equal(swarmDom.nodes.settingsText.nodeValue, 'Settings');
            assert.equal(swarmDom.nodes.effortText.nodeValue, 'High');
            assert.equal(swarmDom.nodes.hostMutatedText.nodeValue, 'Swarm Host Text');
            assert.equal(mainDom.isAnyObserverConnected(), false);
            assert.equal(swarmDom.isAnyObserverConnected(), false);
            assert.equal(mainDom.mountButton('Cancel').nodeValue, 'Cancel');

            await rt.runDualModePollCycle();
            assert.equal(injectCallCount, 2, '停用完成后稳态轮询不得重复触发停用注入');
          } finally {
            await rt.shutdown({ disposeWindows: false });
          }
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
  }
});

test('W56-2 修复2B: 多目标快慢通道正反向并发交错（各 10 轮）与 W46 空闲缓存清空共存零反写零污染', async () => {
  for (const reverseOrder of [false, true]) {
    for (let round = 0; round < 10; round++) {
      liveI18n.clearRuntimeI18nCacheForTest();
      const wsMain = `ws://127.0.0.1:59202/devtools/page/main-${reverseOrder ? 'rev' : 'fwd'}-${round}`;
      const wsSwarm = `ws://127.0.0.1:59202/devtools/page/swarm-${reverseOrder ? 'rev' : 'fwd'}-${round}`;
      const mainDom = createInteractiveDomSandbox({ isHostPage: true });
      const swarmDom = createInteractiveDomSandbox({ isHostPage: true });
      const domMap = new Map([[wsMain, mainDom], [wsSwarm, swarmDom]]);

      const pageTarget = { id: `main-${round}`, type: 'page', url: 'http://127.0.0.1:41000/c/race', webSocketDebuggerUrl: wsMain };
      const swarmTarget = { id: `swarm-${round}`, type: 'iframe', url: 'plugin://swarm--board-race/', webSocketDebuggerUrl: wsSwarm };
      const discoverFn = async () => ({
        port: 59202,
        pages: [pageTarget],
        allPages: [pageTarget, swarmTarget]
      });

      if (reverseOrder) {
        const seedClient = createCdpClientFactoryForDomMap(domMap);
        const seedRes = await liveI18n.injectRuntimeI18nIntoTargets({
          chineseConfig: { enabled: true, language: 'zh-CN', brandTitle: 'english', shouldInject: true },
          force: true,
          _discoverCdp: discoverFn,
          _createCdpClient: seedClient
        });
        assert.equal(seedRes.ok, true);
      }

      const baselineHash = liveI18n.buildRuntimeI18nBundle({
        chineseConfig: { enabled: true, language: 'zh-CN', brandTitle: 'english', shouldInject: true }
      }).buildHash;

      let swarmConnectCalls = 0;
      const slowThenFastClient = createCdpClientFactoryForDomMap(domMap, (wsUrl) => {
        if (wsUrl === wsMain) return 2;
        swarmConnectCalls += 1;
        return swarmConnectCalls === 1 ? 45 : 1;
      });

      const firstCfg = reverseOrder
        ? { enabled: false, language: 'en', brandTitle: 'english', shouldInject: false }
        : { enabled: true, language: 'zh-CN', brandTitle: 'english', shouldInject: true };
      const secondCfg = reverseOrder
        ? { enabled: true, language: 'zh-CN', brandTitle: 'english', shouldInject: true }
        : { enabled: false, language: 'en', brandTitle: 'english', shouldInject: false };
      const expectedEnabled = secondCfg.enabled;
      const expectedSig = liveI18n.buildConfigSignature(secondCfg);

      const p1 = liveI18n.injectRuntimeI18nIntoTargets({
        chineseConfig: firstCfg,
        force: true,
        idleReleaseMs: 12,
        _discoverCdp: discoverFn,
        _createCdpClient: slowThenFastClient
      });

      await new Promise((r) => setTimeout(r, 10));
      liveI18n.trimRuntimeI18nCaches();

      const p2 = liveI18n.injectRuntimeI18nIntoTargets({
        chineseConfig: secondCfg,
        force: true,
        idleReleaseMs: 12,
        _discoverCdp: discoverFn,
        _createCdpClient: slowThenFastClient
      });

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);

      const rebuiltHash = liveI18n.buildRuntimeI18nBundle({
        chineseConfig: { enabled: true, language: 'zh-CN', brandTitle: 'english', shouldInject: true }
      }).buildHash;
      assert.equal(rebuiltHash, baselineHash, 'trimRuntimeI18nCaches 后二次构建 buildHash 不得漂移');

      const probeCached = await liveI18n.probeRuntimeI18nTargets({
        chineseConfig: secondCfg,
        useVerifiedTargetCache: true,
        _discoverCdp: discoverFn,
        _createCdpClient: createCdpClientFactoryForDomMap(domMap)
      });
      const probeFresh = await liveI18n.probeRuntimeI18nTargets({
        chineseConfig: secondCfg,
        force: true,
        _discoverCdp: discoverFn,
        _createCdpClient: createCdpClientFactoryForDomMap(domMap)
      });

      for (const probe of [probeCached, probeFresh]) {
        assert.equal(probe.totalTargets, 2);
        assert.equal(probe.chineseActiveTargets, expectedEnabled ? 2 : 0);
        for (const t of probe.targets) {
          assert.equal(t.chineseActive, expectedEnabled, `target ${t.id} chineseActive must converge`);
          if (t.configSig) {
            assert.equal(t.configSig, expectedSig, `target ${t.id} configSig must converge`);
          }
        }
      }

      for (const dom of [mainDom, swarmDom]) {
        assert.equal(dom.nodes.settingsText.nodeValue, expectedEnabled ? '设置' : 'Settings');
        assert.equal(dom.nodes.effortText.nodeValue, expectedEnabled ? '高思考' : 'High');
        assert.equal(dom.isAnyObserverConnected(), expectedEnabled);
        const btn = dom.mountButton('Cancel');
        assert.equal(btn.nodeValue, expectedEnabled ? '取消' : 'Cancel');
      }
    }
  }
});

test('W56-2 修复2C: 旧版无热更新能力的外部注入目标仍准确回报 reloadRequired/restartRequired 与双份 runtime SHA-256 校验', async () => {
  const bufA = fs.readFileSync(path.join(ROOT_DIR, 'i18n', 'i18n-runtime.js'));
  const bufB = fs.readFileSync(path.join(ROOT_DIR, 'src', 'i18n', 'i18n-runtime.js'));
  assert.equal(
    crypto.createHash('sha256').update(bufA).digest('hex'),
    crypto.createHash('sha256').update(bufB).digest('hex')
  );

  liveI18n.clearRuntimeI18nCacheForTest();
  const wsLegacy = 'ws://127.0.0.1:59203/devtools/page/legacy';
  const legacyDom = createInteractiveDomSandbox({ isHostPage: true });
  legacyDom.win.__AGY_I18N_INITIALIZED__ = true;
  legacyDom.win.__AGY_I18N_CONFIG__ = { enabled: true, language: 'zh-CN', brandTitle: 'english' };
  const target = { id: 'legacy', type: 'page', url: 'http://127.0.0.1:41000/', webSocketDebuggerUrl: wsLegacy };
  const discoverFn = async () => ({ port: 59203, pages: [target], allPages: [target] });
  const factory = createCdpClientFactoryForDomMap(new Map([[wsLegacy, legacyDom]]));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w56-legacy-i18n-'));
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const fakeAsar = path.join(tmpDir, 'app.asar');
  fs.writeFileSync(fakeAsar, 'clean-stock-asar');
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  process.env.AG_METER_STATE_DIR = stateDir;

  const secret = 'legacy-secret';
  const handler = createLiveRequestHandler({
    api: { origin: 'vscode-file://vscode-app' },
    secret,
    cdpPort: 59203,
    _injectRuntimeI18n: (opts) => liveI18n.injectRuntimeI18nIntoTargets({ ...opts, _discoverCdp: discoverFn, _createCdpClient: factory }),
    _probeRuntimeI18n: (opts) => liveI18n.probeRuntimeI18nTargets({ ...opts, _discoverCdp: discoverFn, _createCdpClient: factory })
  });
  const srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));

  try {
    const res = await postJson(srv.address().port, '/toggle-module', {
      name: 'chinese',
      enable: false,
      opts: { language: 'en', brandTitle: 'english', asarPath: fakeAsar }
    }, secret);
    assert.equal(res.ok, true);
    assert.equal(res.restartRequired, true);
    assert.equal(res.reloadRequired, true);
  } finally {
    await new Promise((r) => {
      try { srv.closeAllConnections?.(); } catch {}
      srv.close(() => r());
    });
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
