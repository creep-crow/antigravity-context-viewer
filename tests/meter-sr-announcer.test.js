'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const uiFeedback = require('../src/renderer/ui-feedback');
const sidecarSrAnnouncer = require('../sidecars/panel/sr-announcer');
const { CdpClient, findBrowserExecutable, createHostFixtureHtml, waitForPageReady } = require('./host-settings-browser-fixture');

const ROOT = path.resolve(__dirname, '..');

function createMockDocument() {
  const byId = new Map();
  const rafQueue = [];
  let nextRafId = 1;

  function makeElement(tagName) {
    const attrs = new Map();
    const classes = new Set();
    const children = [];
    let _id = '';
    let _textContent = '';
    let _innerHTML = '';
    let _hidden = false;
    const style = {
      cssText: '',
      setProperty(k, v) { this[k] = String(v); }
    };
    const dataset = new Proxy({}, {
      get(_t, prop) {
        if (typeof prop !== 'string') return undefined;
        const attrName = 'data-' + prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        return attrs.has(attrName) ? attrs.get(attrName) : undefined;
      },
      set(_t, prop, val) {
        if (typeof prop === 'string') {
          const attrName = 'data-' + prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          attrs.set(attrName, String(val));
        }
        return true;
      },
      deleteProperty(_t, prop) {
        if (typeof prop === 'string') {
          const attrName = 'data-' + prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          attrs.delete(attrName);
        }
        return true;
      }
    });

    const node = {
      nodeType: 1,
      tagName: String(tagName || 'div').toUpperCase(),
      ownerDocument: null,
      children,
      style,
      dataset,
      get id() { return _id; },
      set id(val) {
        if (_id && byId.get(_id) === node) byId.delete(_id);
        _id = String(val || '');
        if (_id) byId.set(_id, node);
      },
      get hidden() { return _hidden; },
      set hidden(val) { _hidden = Boolean(val); },
      get textContent() { return _textContent; },
      set textContent(val) { _textContent = String(val ?? ''); },
      get innerHTML() { return _innerHTML; },
      set innerHTML(val) {
        _innerHTML = String(val ?? '');
        _textContent = _innerHTML.replace(/<[^>]+>/g, '');
      },
      get className() { return Array.from(classes).join(' '); },
      set className(val) {
        classes.clear();
        for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c);
      },
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); }
      },
      setAttribute(k, v) {
        if (k === 'id') { node.id = v; return; }
        if (k === 'hidden') { _hidden = true; }
        attrs.set(String(k), String(v));
      },
      getAttribute(k) {
        if (k === 'id') return _id || null;
        return attrs.has(String(k)) ? attrs.get(String(k)) : null;
      },
      removeAttribute(k) {
        if (k === 'hidden') _hidden = false;
        attrs.delete(String(k));
      },
      appendChild(child) {
        if (child && !children.includes(child)) children.push(child);
        if (child && child.id) byId.set(child.id, child);
        return child;
      },
      querySelector(sel) {
        if (sel.startsWith('.')) {
          const cls = sel.slice(1);
          return children.find((c) => c.classList.contains(cls)) || null;
        }
        return null;
      },
      addEventListener() { },
      removeEventListener() { }
    };
    return node;
  }

  const head = makeElement('head');
  const body = makeElement('body');
  const documentElement = makeElement('html');

  const defaultView = {
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.push({ id, cb, cancelled: false });
      return id;
    },
    cancelAnimationFrame(id) {
      for (const item of rafQueue) {
        if (item.id === id) item.cancelled = true;
      }
    }
  };

  const doc = {
    nodeType: 9,
    head,
    body,
    documentElement,
    defaultView,
    createElement(tag) {
      const el = makeElement(tag);
      el.ownerDocument = doc;
      return el;
    },
    getElementById(id) {
      return byId.get(String(id)) || null;
    },
    querySelectorAll() { return []; },
    addEventListener() { },
    removeEventListener() { },
    flushRaf() {
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const item of batch) {
        if (!item.cancelled) item.cb();
      }
    }
  };
  head.ownerDocument = doc;
  body.ownerDocument = doc;
  documentElement.ownerDocument = doc;
  return doc;
}

test('ui-feedback ensureLiveRegions mounts persistent polite and assertive sr-only containers without hidden/display:none', () => {
  const doc = createMockDocument();
  const { polite, assertive } = uiFeedback.ensureLiveRegions(doc);

  assert.ok(polite, 'polite live region must be mounted');
  assert.ok(assertive, 'assertive live region must be mounted');
  assert.equal(polite.id, uiFeedback.AG_LIVE_REGION_POLITE_ID);
  assert.equal(assertive.id, uiFeedback.AG_LIVE_REGION_ASSERTIVE_ID);

  assert.equal(polite.getAttribute('role'), 'status');
  assert.equal(polite.getAttribute('aria-live'), 'polite');
  assert.equal(polite.getAttribute('aria-atomic'), 'true');
  assert.equal(polite.hidden, false);
  assert.equal(polite.getAttribute('hidden'), null);
  assert.doesNotMatch(polite.style.cssText, /display\s*:\s*none|visibility\s*:\s*hidden/i);

  assert.equal(assertive.getAttribute('role'), 'alert');
  assert.equal(assertive.getAttribute('aria-live'), 'assertive');
  assert.equal(assertive.getAttribute('aria-atomic'), 'true');
  assert.equal(assertive.hidden, false);
  assert.equal(assertive.getAttribute('hidden'), null);
  assert.doesNotMatch(assertive.style.cssText, /display\s*:\s*none|visibility\s*:\s*hidden/i);

  // Idempotent on repeat calls
  const second = uiFeedback.ensureLiveRegions(doc);
  assert.equal(second.polite, polite);
  assert.equal(second.assertive, assertive);
});

test('announceStatus routes tones to polite vs assertive channels and re-injects repeated identical messages on next animation frame', () => {
  const doc = createMockDocument();
  const { polite, assertive } = uiFeedback.ensureLiveRegions(doc);

  assert.equal(uiFeedback.announceStatus('Saved settings', { tone: 'ok', document: doc }), true);
  assert.equal(polite.textContent, 'Saved settings');
  assert.equal(assertive.textContent, '');

  assert.equal(uiFeedback.announceStatus('Warning: proxy bypassed', { tone: 'warn', document: doc }), true);
  assert.equal(polite.textContent, 'Warning: proxy bypassed');
  assert.equal(assertive.textContent, '');

  assert.equal(uiFeedback.announceStatus('Restart failed: EACCES', { tone: 'error', document: doc }), true);
  assert.equal(assertive.textContent, 'Restart failed: EACCES');

  // Repeating identical message clears first and re-injects on next animation frame
  assert.equal(uiFeedback.announceStatus('Restart failed: EACCES', { tone: 'err', document: doc }), true);
  assert.equal(assertive.textContent, '', 'repeated identical message must clear textContent before next RAF');
  doc.flushRaf();
  assert.equal(assertive.textContent, 'Restart failed: EACCES', 'repeated identical message must re-inject on next RAF');

  // Newer message cancels pending repeat RAF
  uiFeedback.announceStatus('Restart failed: EACCES', { tone: 'error', document: doc });
  assert.equal(assertive.textContent, '');
  uiFeedback.announceStatus('Restart timed out', { tone: 'error', document: doc });
  assert.equal(assertive.textContent, 'Restart timed out');
  doc.flushRaf();
  assert.equal(assertive.textContent, 'Restart timed out', 'stale repeat RAF must not overwrite newer message');
});

test('showFeedbackToast keeps #ag-global-feedback-toast visual-only and delegates screen-reader delivery to announceStatus', () => {
  const doc = createMockDocument();
  const toastEl = uiFeedback.showFeedbackToast('Proxy saved', { tone: 'ok', document: doc, durationMs: 0, persistent: true });

  assert.ok(toastEl);
  assert.equal(toastEl.getAttribute('role'), null, 'visual toast must not mutate role attribute');
  assert.equal(toastEl.getAttribute('aria-live'), null, 'visual toast must not mutate aria-live attribute');
  assert.equal(doc.getElementById(uiFeedback.AG_LIVE_REGION_POLITE_ID).textContent, 'Proxy saved');

  uiFeedback.showFeedbackToast('Network error', { tone: 'err', document: doc, durationMs: 0, persistent: true });
  assert.equal(toastEl.getAttribute('role'), null);
  assert.equal(toastEl.getAttribute('aria-live'), null);
  assert.equal(doc.getElementById(uiFeedback.AG_LIVE_REGION_ASSERTIVE_ID).textContent, 'Network error');
});

test('setFeedbackMessage deduplicates unchanged messages and skips redundant announcements on native role="status" containers', () => {
  const doc = createMockDocument();
  const { polite, assertive } = uiFeedback.ensureLiveRegions(doc);

  // Silent container gets announced
  const modalFb = doc.createElement('div');
  modalFb.hidden = true;
  assert.equal(uiFeedback.setFeedbackMessage(modalFb, 'Remove failed', { tone: 'error', dedupe: true }), true);
  assert.equal(modalFb.hidden, false);
  assert.equal(modalFb.textContent, 'Remove failed');
  assert.equal(assertive.textContent, 'Remove failed');

  // Unchanged call with dedupe: true is skipped
  assert.equal(uiFeedback.setFeedbackMessage(modalFb, 'Remove failed', { tone: 'error', dedupe: true }), false);
  assert.equal(assertive.textContent, 'Remove failed', 'unchanged deduped message must not trigger clear/re-inject');

  // Clearing hides container and resets signature so a new failure re-announces
  assert.equal(uiFeedback.setFeedbackMessage(modalFb, '', { tone: 'error', dedupe: true }), false);
  assert.equal(modalFb.hidden, true);
  assert.equal(uiFeedback.setFeedbackMessage(modalFb, 'Remove failed', { tone: 'error', dedupe: true }), true);
  assert.equal(assertive.textContent, '', 're-appearing after clear triggers repeat RAF');
  doc.flushRaf();
  assert.equal(assertive.textContent, 'Remove failed');

  // Native role="status" container skips shared announcer to avoid double announcements
  const nativeStatusEl = doc.createElement('div');
  nativeStatusEl.setAttribute('role', 'status');
  nativeStatusEl.setAttribute('aria-live', 'polite');
  assert.equal(uiFeedback.setFeedbackMessage(nativeStatusEl, 'Auto-switch saved', { tone: 'ok' }), false);
  assert.equal(nativeStatusEl.textContent, 'Auto-switch saved');
  assert.equal(polite.textContent, '', 'must not double-announce containers with native role="status"');
});

test('shared sidecar sr-announcer.js matches ui-feedback announcer contract and is wired in sidecar-ui.html and main.mjs', () => {
  const doc = createMockDocument();
  const { polite, assertive } = sidecarSrAnnouncer.ensureLiveRegions(doc);
  assert.equal(polite.getAttribute('role'), 'status');
  assert.equal(polite.getAttribute('aria-live'), 'polite');
  assert.equal(polite.getAttribute('aria-atomic'), 'true');
  assert.equal(assertive.getAttribute('role'), 'alert');
  assert.equal(assertive.getAttribute('aria-live'), 'assertive');
  assert.equal(assertive.getAttribute('aria-atomic'), 'true');

  assert.equal(sidecarSrAnnouncer.announceStatus('Sidecar warning', { tone: 'warn', document: doc }), true);
  assert.equal(polite.textContent, 'Sidecar warning');
  assert.equal(sidecarSrAnnouncer.announceStatus('Sidecar error', { tone: 'error', document: doc }), true);
  assert.equal(assertive.textContent, 'Sidecar error');

  const sidecarHtml = fs.readFileSync(path.join(ROOT, 'sidecars', 'panel', 'sidecar-ui.html'), 'utf8');
  const srIdx = sidecarHtml.indexOf('<script src="/sr-announcer.js"></script>');
  const uiIdx = sidecarHtml.indexOf('<script src="/sidecar-ui.js"></script>');
  assert.ok(srIdx !== -1 && uiIdx !== -1 && srIdx < uiIdx, 'sidecar-ui.html must load /sr-announcer.js before /sidecar-ui.js');

  const sidecarMain = fs.readFileSync(path.join(ROOT, 'sidecars', 'panel', 'main.mjs'), 'utf8');
  assert.match(sidecarMain, /sidecarApp\.page\(['"]\/sr-announcer\.js['"]/, 'SidecarApp mode must serve /sr-announcer.js');
  assert.match(sidecarMain, /parsed\.pathname === ['"]\/sr-announcer\.js['"]/, 'Standalone HTTP mode must serve /sr-announcer.js');
});

test('browser E2E: sidecar panel mounts persistent live regions, announces toasts & deduplicated banners without moving focus', { timeout: 60000 }, async (t) => {
  const browserPath = findBrowserExecutable()?.path;
  if (!browserPath) {
    t.skip('No Chrome/Edge browser executable available');
    return;
  }

  const panelDir = path.join(ROOT, 'sidecars', 'panel');
  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (urlPath === '/' || urlPath === '/full') {
      const html = fs.readFileSync(path.join(panelDir, 'sidecar-ui.html'), 'utf8')
        .replace('__AG_SIDECAR_VIEW_MODE__', 'aux');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (urlPath === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('window.__AG_SIDECAR_TEST__ = true;');
      return;
    }
    if (urlPath === '/sr-announcer.js' || urlPath === '/sidecar-ui.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(fs.readFileSync(path.join(panelDir, urlPath.slice(1)), 'utf8'));
      return;
    }
    if (urlPath === '/sidecar-ui.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(fs.readFileSync(path.join(panelDir, 'sidecar-ui.css'), 'utf8'));
      return;
    }
    if (urlPath === '/api/snapshot') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        language: 'en',
        i18n: {
          'sidecar.noDebugBanner': 'Debug port unavailable. Restart client to attach main UI.',
          'sidecar.relaunch': 'Restart Client',
          'sidecar.relaunching': 'Restarting client...',
          'sidecar.opFailed': 'Operation failed: {err}',
          'sidecar.limitRangeErr': 'Invalid context limit range',
          'sidecar.subtitle': 'Context & quota monitor',
          'sidecar.pendingRestart': 'Restart required',
          'sidecar.switchSidebarOnly': 'Sidebar only',
          'sidecar.shortcutReadyDesc': 'Restart required to attach main UI'
        },
        nativeBridgeState: { mountMode: 'dual', cdpConnected: false, windowCount: 0 },
        migration: { legacyAsarPatched: false },
        modules: { data: { modules: { proxy: { enabled: false, proxyUrl: '' } } } },
        cloudCodeContext: { enabled: false, overrides: {}, customModels: [] },
        quota: { pools: [] },
        accounts: { accounts: [] }
      }));
      return;
    }
    if (urlPath === '/api/custom-models') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, enabled: false, providers: [], models: [] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Simulated RPC failure' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sr-sidecar-chrome-'));
  let chrome = null;
  let client = null;
  try {
    chrome = spawn(browserPath, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--window-size=960,800',
      `http://127.0.0.1:${port}/`
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let wsUrl = '';
    const stderrChunks = [];
    chrome.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      stderrChunks.push(s);
      const m = s.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) wsUrl = m[1];
    });

    const deadline = Date.now() + 15000;
    while (!wsUrl && Date.now() < deadline) await delay(80);
    assert.ok(wsUrl, `Chrome DevTools WS URL not found: ${stderrChunks.join('')}`);

    const listRes = await fetch(`http://127.0.0.1:${new URL(wsUrl).port}/json/list`);
    const targets = await listRes.json();
    const pageTarget = targets.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
    assert.ok(pageTarget, 'No page target found');

    client = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await waitForPageReady(client, "document.readyState === 'complete' && Boolean(document.getElementById('ag-sr-live-polite'))", 10000);

    // Wait for initial snapshot banner to render
    let state = null;
    for (let i = 0; i < 40; i++) {
      const ev = await client.send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const polite = document.getElementById('ag-sr-live-polite');
          const assertive = document.getElementById('ag-sr-live-assertive');
          const banner = document.getElementById('ag-sc-banner');
          if (!polite || !assertive || !banner || banner.hidden) return null;
          const ps = getComputedStyle(polite);
          const as = getComputedStyle(assertive);
          return {
            politeRole: polite.getAttribute('role'),
            politeLive: polite.getAttribute('aria-live'),
            politeAtomic: polite.getAttribute('aria-atomic'),
            politeHidden: polite.hidden,
            politeDisplay: ps.display,
            politeVisibility: ps.visibility,
            politeText: polite.textContent,
            assertiveRole: assertive.getAttribute('role'),
            assertiveLive: assertive.getAttribute('aria-live'),
            assertiveAtomic: assertive.getAttribute('aria-atomic'),
            assertiveHidden: assertive.hidden,
            assertiveDisplay: as.display,
            assertiveVisibility: as.visibility,
            bannerSig: banner.dataset.agBannerSig || ''
          };
        })()`
      });
      if (ev.result?.value) {
        state = ev.result.value;
        break;
      }
      await delay(100);
    }

    assert.ok(state, 'Sidecar live regions and initial banner did not initialize');
    assert.equal(state.politeRole, 'status');
    assert.equal(state.politeLive, 'polite');
    assert.equal(state.politeAtomic, 'true');
    assert.equal(state.politeHidden, false);
    assert.notEqual(state.politeDisplay, 'none');
    assert.notEqual(state.politeVisibility, 'hidden');
    assert.equal(state.assertiveRole, 'alert');
    assert.equal(state.assertiveLive, 'assertive');
    assert.equal(state.assertiveAtomic, 'true');
    assert.equal(state.assertiveHidden, false);
    assert.notEqual(state.assertiveDisplay, 'none');
    assert.notEqual(state.assertiveVisibility, 'hidden');
    assert.equal(state.politeText, 'Debug port unavailable. Restart client to attach main UI.');
    assert.doesNotMatch(state.politeText, /Restart Client/, 'banner announcement must not speak action button chrome');

    // Verify unchanged polling refresh does not re-announce the same banner
    const dedupeCheck = await client.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const polite = document.getElementById('ag-sr-live-polite');
        let mutations = 0;
        const obs = new MutationObserver(() => { mutations += 1; });
        obs.observe(polite, { childList: true, characterData: true, subtree: true });
        document.getElementById('ag-sc-refresh-btn').click();
        await new Promise((r) => setTimeout(r, 350));
        obs.disconnect();
        return { mutations, politeText: polite.textContent };
      })()`
    });
    assert.equal(dedupeCheck.result?.value?.mutations, 0, 'unchanged banner signature on refresh must not re-announce');

    // Trigger invalid context limit toast while focusing save button; verify assertive announcement & focus preserved
    const toastCheck = await client.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const inp = document.getElementById('ag-sc-cc-limit');
        const btn = document.getElementById('ag-sc-save-cc');
        inp.value = 'invalid-limit';
        btn.focus();
        btn.click();
        await new Promise((r) => setTimeout(r, 150));
        return {
          activeId: document.activeElement?.id || '',
          toastHidden: document.getElementById('ag-sc-toast')?.hidden,
          toastText: document.getElementById('ag-sc-toast')?.textContent || '',
          assertiveText: document.getElementById('ag-sr-live-assertive')?.textContent || ''
        };
      })()`
    });
    const tv = toastCheck.result?.value;
    assert.equal(tv.activeId, 'ag-sc-save-cc', 'error toast must not move keyboard focus');
    assert.equal(tv.toastHidden, false);
    assert.equal(tv.toastText, 'Invalid context limit range');
    assert.equal(tv.assertiveText, 'Invalid context limit range');

    const shot = await client.send('Page.captureScreenshot', { format: 'png' });
    if (shot?.data) {
      fs.writeFileSync('/tmp/sidecar-sr-announcer.png', Buffer.from(shot.data, 'base64'));
    }
  } finally {
    try { client?.close(); } catch { }
    try { chrome?.kill('SIGKILL'); } catch { }
    try { server.closeAllConnections?.(); } catch { }
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { }
  }
});

test('browser E2E: main dashboard mounts persistent live regions, decouples global toast, and announces modal errors assertively without moving focus', { timeout: 60000 }, async (t) => {
  const browserPath = findBrowserExecutable()?.path;
  if (!browserPath) {
    t.skip('No Chrome/Edge browser executable available');
    return;
  }

  const coreCode = fs.readFileSync(path.join(ROOT, 'lib', 'meter-core.js'), 'utf8');
  const rendererCode = fs.readFileSync(path.join(ROOT, 'lib', 'meter-renderer.js'), 'utf8');
  const html = createHostFixtureHtml();

  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (urlPath === '/meter-core.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(coreCode);
      return;
    }
    if (urlPath === '/meter-renderer.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(rendererCode);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sr-dashboard-chrome-'));
  let chrome = null;
  let client = null;
  try {
    chrome = spawn(browserPath, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1280,800',
      `http://127.0.0.1:${port}/`
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let wsUrl = '';
    chrome.stderr.on('data', (d) => {
      const m = d.toString('utf8').match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) wsUrl = m[1];
    });

    const deadline = Date.now() + 15000;
    while (!wsUrl && Date.now() < deadline) await delay(80);
    assert.ok(wsUrl, 'Chrome DevTools WS URL not found');

    const listRes = await fetch(`http://127.0.0.1:${new URL(wsUrl).port}/json/list`);
    const targets = await listRes.json();
    const pageTarget = targets.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
    assert.ok(pageTarget, 'No page target found');

    client = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await waitForPageReady(client, "Boolean(window.__AGContextMeter && document.getElementById('ag-sr-live-polite'))", 10000);

    const check = await client.evaluate(`(async () => {
      const polite = document.getElementById('ag-sr-live-polite');
      const assertive = document.getElementById('ag-sr-live-assertive');
      const ps = getComputedStyle(polite);
      const as = getComputedStyle(assertive);

      // Show polite toast and assertive toast via __AGContextMeter.showFeedbackToast
      const toastOk = window.__AGContextMeter.showFeedbackToast('Dashboard settings saved', { tone: 'ok', durationMs: 0, persistent: true });
      const okRole = toastOk.getAttribute('role');
      const okLive = toastOk.getAttribute('aria-live');
      const politeAfterToast = polite.textContent;

      const toastErr = window.__AGContextMeter.showFeedbackToast('Host connection failed', { tone: 'err', durationMs: 0, persistent: true });
      const errRole = toastErr.getAttribute('role');
      const errLive = toastErr.getAttribute('aria-live');
      const assertiveAfterToast = assertive.textContent;

      // Verify setFeedbackMessage on modal error box announces assertively without moving focus
      const host = document.getElementById('ag-context-meter');
      const shadow = host?.shadowRoot;
      const modalFeedback = shadow?.getElementById('modal-restart-feedback');
      const focusTarget = document.querySelector('button');
      focusTarget?.focus();
      window.__AGContextMeter.setFeedbackMessage(modalFeedback, 'Restart timed out after 15s', { tone: 'error' });

      return {
        politeRole: polite.getAttribute('role'),
        politeLive: polite.getAttribute('aria-live'),
        politeAtomic: polite.getAttribute('aria-atomic'),
        politeDisplay: ps.display,
        politeVisibility: ps.visibility,
        assertiveRole: assertive.getAttribute('role'),
        assertiveLive: assertive.getAttribute('aria-live'),
        assertiveAtomic: assertive.getAttribute('aria-atomic'),
        assertiveDisplay: as.display,
        assertiveVisibility: as.visibility,
        okRole,
        okLive,
        politeAfterToast,
        errRole,
        errLive,
        assertiveAfterToast,
        modalHidden: modalFeedback?.hidden,
        modalText: modalFeedback?.textContent,
        assertiveAfterModal: assertive.textContent,
        focusPreserved: document.activeElement === focusTarget
      };
    })()`);

    assert.equal(check.politeRole, 'status');
    assert.equal(check.politeLive, 'polite');
    assert.equal(check.politeAtomic, 'true');
    assert.notEqual(check.politeDisplay, 'none');
    assert.notEqual(check.politeVisibility, 'hidden');
    assert.equal(check.assertiveRole, 'alert');
    assert.equal(check.assertiveLive, 'assertive');
    assert.equal(check.assertiveAtomic, 'true');
    assert.notEqual(check.assertiveDisplay, 'none');
    assert.notEqual(check.assertiveVisibility, 'hidden');

    assert.equal(check.okRole, null, 'visual toast must not set role');
    assert.equal(check.okLive, null, 'visual toast must not set aria-live');
    assert.equal(check.politeAfterToast, 'Dashboard settings saved');
    assert.equal(check.errRole, null);
    assert.equal(check.errLive, null);
    assert.equal(check.assertiveAfterToast, 'Host connection failed');

    assert.equal(check.modalHidden, false);
    assert.equal(check.modalText, 'Restart timed out after 15s');
    assert.equal(check.assertiveAfterModal, 'Restart timed out after 15s');
    assert.equal(check.focusPreserved, true, 'modal error announcement must not move keyboard focus');

    const shot = await client.send('Page.captureScreenshot', { format: 'png' });
    if (shot?.data) {
      fs.writeFileSync('/tmp/dashboard-sr-announcer.png', Buffer.from(shot.data, 'base64'));
    }
  } finally {
    try { client?.close(); } catch { }
    try { chrome?.kill('SIGKILL'); } catch { }
    try { server.closeAllConnections?.(); } catch { }
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { }
  }
});
