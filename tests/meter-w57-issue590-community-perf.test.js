'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const { CdpClient, findBrowserExecutable, waitForPageReady } = require('./host-settings-browser-fixture');
const communitySubmit = require('../lib/meter-community-submit');

const ROOT = path.resolve(__dirname, '..');
const MAIN_SRC_PATH = path.join(ROOT, 'src', 'renderer', 'main.js');
const COMMUNITY_SRC_PATH = path.join(ROOT, 'src', 'renderer', 'community-lounge.js');
const SUBMIT_SRC_PATH = path.join(ROOT, 'lib', 'meter-community-submit.js');
const SELF_TEST_PATH = path.join(ROOT, 'tests', 'meter-w57-issue590-community-perf.test.js');

const WHITELIST_FILES = [
  'src/renderer/main.js',
  'src/renderer/community-lounge.js',
  'lib/meter-community-submit.js',
  'tests/meter-w57-issue590-community-perf.test.js'
];

const COMPILER_ANCHOR_COMMENT_RE = new RegExp(
  '^' + String.fromCharCode(92, 47, 92, 42) + '\\s*@(?:INSERT_[A-Z0-9_]+|ag-ide-exclude-[A-Za-z0-9_-]+)\\s*' + String.fromCharCode(92, 42, 92, 47) + '$'
);
const COMPILER_LINE_ANCHOR_RE = new RegExp(
  '^' + String.fromCharCode(92, 47, 92, 47) + '\\s*@ag-ide-exclude-(?:start|end):[A-Za-z0-9_-]+\\s*$'
);

function scanOrdinaryCommentsLexical(src, allowCompilerAnchors = false) {
  const SLASH = 47;
  const STAR = 42;
  const BACKSLASH = 92;
  const NEWLINE = 10;
  const SQUOTE = 39;
  const DQUOTE = 34;
  const BACKTICK = 96;
  const DOLLAR = 36;
  const LBRACE = 123;
  const RBRACE = 125;

  const htmlOpen = String.fromCharCode(60, 33, 45, 45);
  const htmlClose = String.fromCharCode(45, 45, 62);
  const blockOpen = String.fromCharCode(47, 42);
  const blockClose = String.fromCharCode(42, 47);

  const hits = [];
  let i = 0;
  let line = 1;
  const len = src.length;
  let prevTokenType = 'start';
  let prevWord = '';
  const templateBraceStack = [];

  const regexPrefixWords = new Set([
    'return', 'throw', 'case', 'delete', 'void', 'typeof',
    'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do'
  ]);

  const canStartRegex = () => (
    prevTokenType === 'start'
    || prevTokenType === 'punct'
    || (prevTokenType === 'word' && regexPrefixWords.has(prevWord))
  );

  const envPayloadRe = new RegExp('^' + htmlOpen + '\\s*Environment:\\s*Antigravity Context Viewer\\b');

  const scanTemplateChunk = (chunk, startLine) => {
    let pos = 0;
    while (pos < chunk.length) {
      const hIdx = chunk.indexOf(htmlOpen, pos);
      if (hIdx === -1) break;
      const hEnd = chunk.indexOf(htmlClose, hIdx + 4);
      const raw = hEnd >= 0 ? chunk.slice(hIdx, hEnd + 3) : chunk.slice(hIdx, hIdx + 48);
      const nlCount = (chunk.slice(0, hIdx).match(/\n/g) || []).length;
      if (!envPayloadRe.test(raw)) {
        hits.push({ line: startLine + nlCount, kind: 'template_html', text: raw.slice(0, 80) });
      }
      pos = hEnd >= 0 ? hEnd + 3 : chunk.length;
    }
    pos = 0;
    while (pos < chunk.length) {
      const cIdx = chunk.indexOf(blockOpen, pos);
      if (cIdx === -1) break;
      const cEnd = chunk.indexOf(blockClose, cIdx + 2);
      const raw = cEnd >= 0 ? chunk.slice(cIdx, cEnd + 2) : chunk.slice(cIdx, cIdx + 48);
      const nlCount = (chunk.slice(0, cIdx).match(/\n/g) || []).length;
      if (!(allowCompilerAnchors && COMPILER_ANCHOR_COMMENT_RE.test(raw.trim()))) {
        hits.push({ line: startLine + nlCount, kind: 'template_css', text: raw.slice(0, 80) });
      }
      pos = cEnd >= 0 ? cEnd + 2 : chunk.length;
    }
  };

  const readTemplateSegment = () => {
    const chunkStart = i;
    const chunkStartLine = line;
    while (i < len) {
      const code = src.charCodeAt(i);
      if (code === BACKSLASH) {
        if (i + 1 < len && src.charCodeAt(i + 1) === NEWLINE) line += 1;
        i += 2;
        continue;
      }
      if (code === NEWLINE) {
        line += 1;
        i += 1;
        continue;
      }
      if (code === BACKTICK) {
        scanTemplateChunk(src.slice(chunkStart, i), chunkStartLine);
        i += 1;
        prevTokenType = 'value';
        prevWord = '';
        return;
      }
      if (code === DOLLAR && i + 1 < len && src.charCodeAt(i + 1) === LBRACE) {
        scanTemplateChunk(src.slice(chunkStart, i), chunkStartLine);
        i += 2;
        templateBraceStack.push(0);
        prevTokenType = 'punct';
        prevWord = '';
        return;
      }
      i += 1;
    }
  };

  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === NEWLINE) { line += 1; i += 1; continue; }
    if (c === 32 || c === 9 || c === 13) { i += 1; continue; }
    if (c === SQUOTE || c === DQUOTE) {
      const q = c;
      i += 1;
      while (i < len) {
        const sc = src.charCodeAt(i);
        if (sc === BACKSLASH) {
          if (i + 1 < len && src.charCodeAt(i + 1) === NEWLINE) line += 1;
          i += 2;
          continue;
        }
        if (sc === NEWLINE) line += 1;
        i += 1;
        if (sc === q) break;
      }
      prevTokenType = 'value';
      prevWord = '';
      continue;
    }
    if (c === BACKTICK) {
      i += 1;
      readTemplateSegment();
      continue;
    }
    if (c === LBRACE) {
      if (templateBraceStack.length > 0) templateBraceStack[templateBraceStack.length - 1] += 1;
      i += 1;
      prevTokenType = 'punct';
      prevWord = '';
      continue;
    }
    if (c === RBRACE) {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        i += 1;
        readTemplateSegment();
        continue;
      }
      if (templateBraceStack.length > 0) templateBraceStack[templateBraceStack.length - 1] -= 1;
      i += 1;
      prevTokenType = 'close';
      prevWord = '';
      continue;
    }
    if (c === SLASH && i + 1 < len) {
      const next = src.charCodeAt(i + 1);
      if (next === SLASH) {
        const nl = src.indexOf('\n', i + 2);
        const raw = nl >= 0 ? src.slice(i, nl) : src.slice(i);
        if (!(allowCompilerAnchors && COMPILER_LINE_ANCHOR_RE.test(raw.trim()))) {
          hits.push({ line, kind: 'line', text: raw.slice(0, 80) });
        }
        i = nl >= 0 ? nl : len;
        continue;
      }
      if (next === STAR) {
        const startLine = line;
        const end = src.indexOf(blockClose, i + 2);
        const raw = end >= 0 ? src.slice(i, end + 2) : src.slice(i);
        if (!(allowCompilerAnchors && COMPILER_ANCHOR_COMMENT_RE.test(raw.trim()))) {
          hits.push({ line: startLine, kind: 'block', text: raw.slice(0, 80) });
        }
        for (const ch of raw) if (ch === '\n') line += 1;
        i = end >= 0 ? end + 2 : len;
        continue;
      }
      if (canStartRegex()) {
        i += 1;
        let inClass = false;
        while (i < len) {
          const rc = src.charCodeAt(i);
          if (rc === BACKSLASH) { i += 2; continue; }
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === SLASH && !inClass) {
            i += 1;
            while (i < len && /[a-z]/i.test(src[i])) i += 1;
            break;
          }
          if (rc === NEWLINE) { line += 1; break; }
          i += 1;
        }
        prevTokenType = 'value';
        prevWord = '';
        continue;
      }
    }
    if (/[A-Za-z0-9_$]/.test(src[i])) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      prevWord = src.slice(start, i);
      prevTokenType = 'word';
      continue;
    }
    const ch = src[i];
    i += 1;
    prevTokenType = (ch === ')' || ch === ']') ? 'close' : 'punct';
    prevWord = '';
  }
  return hits;
}

function resolveBrowserPath() {
  const info = findBrowserExecutable();
  if (typeof info === 'string') return info;
  return info && typeof info.path === 'string' ? info.path : null;
}

async function withHeadlessChromium(routes, runFn, opts = {}) {
  const browserPath = resolveBrowserPath();
  assert.ok(browserPath, 'Expected local Chrome/Edge executable for real Chromium E2E');

  const width = opts.width || 1440;
  const height = opts.height || 900;
  const dpr = opts.dpr || 1;
  const server = http.createServer((req, res) => {
    const reqUrl = String(req.url || '/').split('?')[0];
    if (Object.prototype.hasOwnProperty.call(routes, reqUrl)) {
      const route = routes[reqUrl];
      res.writeHead(200, { 'Content-Type': route.contentType || 'text/plain; charset=utf-8' });
      res.end(route.body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w57-i590-'));
  let proc = null;
  let cdp = null;

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const chromeEnv = { ...process.env };
    if (process.platform === 'win32' && process.env.HOMEDRIVE && process.env.HOMEPATH) {
      const sysHome = `${process.env.HOMEDRIVE}${process.env.HOMEPATH}`;
      chromeEnv.USERPROFILE = sysHome;
      chromeEnv.HOME = sysHome;
    }

    proc = spawn(browserPath, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-sync',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${width},${height}`,
      `${baseUrl}/`
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: chromeEnv });

    const wsUrl = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => reject(new Error(`CDP startup timeout: ${stderrBuf}`)), 15000);
      const onData = (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      proc.stderr.on('data', onData);
      proc.stdout.on('data', onData);
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chromium exited early (${code}): ${stderrBuf}`));
      });
    });

    const listUrl = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '/json/list');
    let pageTarget = null;
    const deadline = Date.now() + 10000;
    while (!pageTarget && Date.now() < deadline) {
      try {
        const tabs = await (await fetch(listUrl, { signal: AbortSignal.timeout(1500) })).json();
        pageTarget = tabs.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl);
      } catch { }
      if (!pageTarget) await delay(50);
    }
    assert.ok(pageTarget, 'Expected DevTools page target');

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: false
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
    });
    await waitForPageReady(cdp, opts.readyExpr || 'document.readyState === "complete"', 12000);

    return await runFn({
      cdp,
      evaluate: (expr) => cdp.evaluate(expr)
    });
  } finally {
    if (cdp) {
      try { await Promise.race([delay(800), cdp.send('Browser.close').catch(() => {})]); } catch { }
      try { cdp.close(); } catch { }
    }
    if (proc && proc.pid && proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill(); } catch { }
    }
    if (proc) {
      try { proc.unref(); } catch { }
    }
    try { server.closeAllConnections?.(); } catch { }
    await new Promise((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    });
    await delay(80);
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { }
  }
}

function buildMainObserverHarnessScript() {
  const mainSrc = fs.readFileSync(MAIN_SRC_PATH, 'utf8');
  const helperStart = mainSrc.indexOf('const PLUGIN_OWNED_EXTERNAL_IDS = new Set([');
  const helperEnd = mainSrc.indexOf('function extractShortNodeTextForCompaction(', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart, 'Expected observer helper section in src/renderer/main.js');

  const obsStart = mainSrc.indexOf('hostTargetedAttrObserver = new MutationObserver(', helperEnd);
  const obsEnd = mainSrc.indexOf('syncTargetedClassStyleObservers();', obsStart);
  assert.ok(obsStart > 0 && obsEnd > obsStart, 'Expected MutationObserver setup in src/renderer/main.js');

  const helperSlice = mainSrc.slice(helperStart, helperEnd);
  const obsSlice = mainSrc.slice(obsStart, obsEnd + 'syncTargetedClassStyleObservers();'.length);

  return `(() => {
    const host = document.getElementById('ag-context-meter');
    const state = { disposed: false, pluginSuspended: false, compacting: false, lastDomCompactingActive: false, lastDomCompactedBannerCount: 0 };
    const pluginToggleGate = { isSuspended: () => false };
    const wsActiveDragging = false;
    const isThemeTransitionActive = false;
    const trackedAuxSizedNodes = new Set();
    const trackedWorkspaceAuxChains = new Set();
    const trackedHiddenNativeSplitters = new Set();
    const observedTargetedAttrNodes = new Set();
    let cachedMaximizedCheckValid = true;
    let cachedConvViewEl = null;
    let layoutMeasurementDirty = false;
    let compactionSignalUrgentPending = false;
    let turnFooterDomMutated = false;
    let dockPosition = 'aux';
    let dockFallbackReason = '';
    let auxViewTab = 'plugin';
    let hostTargetedAttrObserver = null;
    let hostDomObserver = null;

    const metrics = {
      urgentScheduleCount: 0,
      totalScheduleCount: 0,
      externalChildListCount: 0,
      settingsModalMutationCount: 0,
      marketplaceRecheckForcedCount: 0,
      hostLayoutDomDirtyCount: 0,
      targetedObservedCount: 0,
      targetedDialogNodesObserved: 0
    };

    let _hostLayoutDomDirty = false;
    let _hostSettingsModalMutated = false;
    let _marketplaceRecheckForced = false;
    let _hostTargetedResyncNeeded = false;

    const counters = {};
    Object.defineProperties(counters, {
      hostLayoutDomDirty: {
        get: () => _hostLayoutDomDirty,
        set: (v) => { if (v) metrics.hostLayoutDomDirtyCount += 1; _hostLayoutDomDirty = Boolean(v); }
      },
      hostSettingsModalMutated: {
        get: () => _hostSettingsModalMutated,
        set: (v) => { if (v) metrics.settingsModalMutationCount += 1; _hostSettingsModalMutated = Boolean(v); }
      },
      marketplaceRecheckForced: {
        get: () => _marketplaceRecheckForced,
        set: (v) => { if (v) metrics.marketplaceRecheckForcedCount += 1; _marketplaceRecheckForced = Boolean(v); }
      },
      hostTargetedResyncNeeded: {
        get: () => _hostTargetedResyncNeeded,
        set: (v) => { if (v) metrics.externalChildListCount += 1; _hostTargetedResyncNeeded = Boolean(v); }
      }
    });

    const isWindowMinimizedOrHidden = () => false;
    const isHostSidePanelMaximized = () => false;
    const isHostStreamingOrGeneratingActive = () => false;
    const markHiddenVisualSyncPending = () => {};
    const invalidateHostLayoutSignature = () => {};
    const restoreAllHostInlineLayoutStyles = () => {};
    const findAuxSidebarContainer = () => null;
    const ensureHostDocked = () => {};
    const scheduleAuxSelfHealIfNeeded = () => {};
    const hasCompactionRelatedMutation = () => false;
    const seedConvViewCacheIfEmpty = () => {};
    const containsInCachedConvViewEls = () => false;
    const touchCachedConvViewEl = (el) => { cachedConvViewEl = el; };
    const cmdPaletteNavUiCtrl = null;
    const scheduleHostDomMutationFlush = (opts = {}) => {
      metrics.totalScheduleCount += 1;
      if (opts && opts.urgent) metrics.urgentScheduleCount += 1;
      syncTargetedClassStyleObservers();
    };

    const _origBody = ${JSON.stringify(helperSlice + '\n' + obsSlice)};
    const instrumented = _origBody
      .replace(/\\bhostLayoutDomDirty\\b/g, 'counters.hostLayoutDomDirty')
      .replace(/\\bhostSettingsModalMutated\\b/g, 'counters.hostSettingsModalMutated')
      .replace(/\\bmarketplaceRecheckForced\\b/g, 'counters.marketplaceRecheckForced')
      .replace(/\\bhostTargetedResyncNeeded\\b/g, 'counters.hostTargetedResyncNeeded');

    const runFn = new Function(
      'host', 'state', 'pluginToggleGate', 'wsActiveDragging', 'isThemeTransitionActive',
      'trackedAuxSizedNodes', 'trackedWorkspaceAuxChains', 'trackedHiddenNativeSplitters',
      'observedTargetedAttrNodes', 'cachedMaximizedCheckValid', 'cachedConvViewEl',
      'layoutMeasurementDirty', 'compactionSignalUrgentPending', 'turnFooterDomMutated',
      'dockPosition', 'dockFallbackReason', 'auxViewTab', 'counters',
      'isWindowMinimizedOrHidden', 'isHostSidePanelMaximized', 'isHostStreamingOrGeneratingActive',
      'markHiddenVisualSyncPending', 'invalidateHostLayoutSignature', 'restoreAllHostInlineLayoutStyles',
      'findAuxSidebarContainer', 'ensureHostDocked', 'scheduleAuxSelfHealIfNeeded',
      'hasCompactionRelatedMutation', 'seedConvViewCacheIfEmpty', 'containsInCachedConvViewEls',
      'touchCachedConvViewEl', 'cmdPaletteNavUiCtrl', 'scheduleHostDomMutationFlush',
      instrumented + '\\nreturn { isPluginOwnedExternalDomNode, collectTargetedClassStyleNodes, syncTargetedClassStyleObservers, getObservedNodes: () => Array.from(observedTargetedAttrNodes) };'
    );

    const api = runFn(
      host, state, pluginToggleGate, wsActiveDragging, isThemeTransitionActive,
      trackedAuxSizedNodes, trackedWorkspaceAuxChains, trackedHiddenNativeSplitters,
      observedTargetedAttrNodes, cachedMaximizedCheckValid, cachedConvViewEl,
      layoutMeasurementDirty, compactionSignalUrgentPending, turnFooterDomMutated,
      dockPosition, dockFallbackReason, auxViewTab, counters,
      isWindowMinimizedOrHidden, isHostSidePanelMaximized, isHostStreamingOrGeneratingActive,
      markHiddenVisualSyncPending, invalidateHostLayoutSignature, restoreAllHostInlineLayoutStyles,
      findAuxSidebarContainer, ensureHostDocked, scheduleAuxSelfHealIfNeeded,
      hasCompactionRelatedMutation, seedConvViewCacheIfEmpty, containsInCachedConvViewEls,
      touchCachedConvViewEl, cmdPaletteNavUiCtrl, scheduleHostDomMutationFlush
    );

    window.__w57ObserverHarness = {
      metrics,
      resetMetrics: () => {
        for (const k of Object.keys(metrics)) metrics[k] = 0;
      },
      resyncTargeted: () => {
        api.syncTargetedClassStyleObservers();
        const list = api.getObservedNodes();
        metrics.targetedObservedCount = list.length;
        metrics.targetedDialogNodesObserved = list.filter((n) => n.getAttribute?.('role') === 'dialog' || n.classList?.contains?.('settings-modal-container')).length;
        return { observed: list.length, dialogs: metrics.targetedDialogNodesObserved };
      },
      isPluginOwnedExternalDomNode: api.isPluginOwnedExternalDomNode
    };
  })();`;
}

function build588ThreadsFixture(nowMs = Date.now(), opts = {}) {
  const threads = [];
  const prefix = opts.titlePrefix || 'Topic';
  const longBody161 = Array.from({ length: 120 }, (_, i) => `Section ${i + 1}: ` + 'Detailed lounge specification line with code and discussions. '.repeat(2)).join('\n');
  const heavyBody = 'Detailed multi-section issue reproduction log and stacktrace context for benchmark. '.repeat(145);
  const mediumBody = 'Reproduction notes and context details for community performance benchmark. '.repeat(30);
  const shortBody = 'Short report describing UI polish suggestion and verification steps. '.repeat(4);
  const labelPool = [
    [{ name: 'bug', color: 'd73a4a' }],
    [{ name: 'enhancement', color: 'a2eeef' }],
    [{ name: 'performance', color: '5f8de8' }],
    [{ name: 'ui', color: '7057ff' }]
  ];

  threads.push({
    number: 161,
    kind: 'issue',
    state: 'open',
    rawState: 'open',
    draft: false,
    merged: false,
    title: opts.loungeTitle || 'Community Lounge #161 Main Hub',
    body: longBody161,
    author: 'elvisc06',
    authorAssociation: 'OWNER',
    labels: [{ name: 'pinned', color: '34d399' }],
    comments: 150,
    commentsCount: 150,
    reactions: { '+1': 42, heart: 12, rocket: 9, total_count: 63 },
    created_at: new Date(nowMs - 86400000 * 90).toISOString(),
    updated_at: new Date(nowMs - 1000).toISOString(),
    html_url: 'https://github.com/elvisc06/antigravity-context-viewer/issues/161',
    isPinned: true
  });

  let num = 1;
  while (threads.length < 588) {
    if (num === 161) { num += 1; continue; }
    const isPr = num % 4 === 0;
    const closed = num % 5 === 0;
    const author = `contributor_${num % 37}`;
    const bodyChunk = (num % 10 === 2) ? heavyBody : ((num % 5 === 1) ? mediumBody : shortBody);
    threads.push({
      number: num,
      kind: isPr ? 'pr' : 'issue',
      state: closed ? 'closed' : 'open',
      rawState: closed ? 'closed' : 'open',
      draft: false,
      merged: isPr && closed,
      title: `${prefix} #${num} ${isPr ? 'PR fix' : 'Issue report'} alpha_${num % 19}`,
      body: `Issue #${num} body start. ${bodyChunk}`,
      author,
      authorAssociation: 'CONTRIBUTOR',
      labels: labelPool[num % labelPool.length],
      comments: num % 12,
      commentsCount: num % 12,
      reactions: { '+1': num % 7, total_count: num % 7 },
      created_at: new Date(nowMs - (num + 1) * 3600000).toISOString(),
      updated_at: new Date(nowMs - (num + 2) * 60000).toISOString(),
      html_url: `https://github.com/elvisc06/antigravity-context-viewer/${isPr ? 'pull' : 'issues'}/${num}`,
      headLabel: isPr ? `${author}:feat/branch-${num}` : '',
      baseRef: isPr ? 'main' : ''
    });
    num += 1;
  }

  const recentComments = Array.from({ length: 35 }, (_, idx) => ({
    id: 880000 + idx,
    commentId: 880000 + idx,
    threadNumber: 161,
    user: { login: `dev_${idx % 10}` },
    author: `dev_${idx % 10}`,
    author_association: 'CONTRIBUTOR',
    created_at: new Date(nowMs - (idx + 1) * 45000).toISOString(),
    body: `Recent live chatter message ${idx + 1} referencing #161`,
    html_url: `https://github.com/elvisc06/antigravity-context-viewer/issues/161#issuecomment-${880000 + idx}`,
    reactions: { '+1': idx % 5, total_count: idx % 5 }
  }));

  return { threads, recentComments, longBody161 };
}

function buildComplexGfmComments(count, nowMs = Date.now(), startId = 950000) {
  return Array.from({ length: count }, (_, idx) => {
    const floor = idx + 1;
    const cid = startId + floor;
    const body = [
      `### Floor ${floor} perf report on #161`,
      `> Quoted observation from @user_${(idx % 9) + 1} regarding frame budget`,
      '',
      '```js',
      `function sampleFloor_${floor}(items) {`,
      `  return items.filter((x) => x.id === ${cid}).length;`,
      '}',
      '```',
      '',
      '| Metric | Value |',
      '| --- | --- |',
      `| Floor | #L${floor} |`,
      `| Latency | ${(idx % 17) + 2}ms |`,
      '',
      '- [x] Verified chunk slice behavior',
      `- [ ] Follow up on thread #${(floor % 50) + 1}`
    ].join('\n');
    return {
      id: `gh-${cid}`,
      commentId: cid,
      threadNumber: 161,
      floor,
      author: idx % 11 === 0 ? 'elvisc06' : `member_${(idx % 15) + 1}`,
      authorAssociation: idx % 11 === 0 ? 'OWNER' : 'CONTRIBUTOR',
      createdMs: nowMs - (count - idx) * 60000,
      createdAt: new Date(nowMs - (count - idx) * 60000).toISOString(),
      body,
      markdownBody: body,
      htmlUrl: `https://github.com/elvisc06/antigravity-context-viewer/issues/161#issuecomment-${cid}`,
      reactions: {
        '+1': (idx % 4) + 1,
        heart: idx % 3,
        hooray: idx % 2,
        rocket: idx % 2,
        eyes: idx % 3
      },
      reactionsCount: (idx % 4) + 1 + (idx % 3) + (idx % 2) + (idx % 2) + (idx % 3)
    };
  });
}

test('W57-I590-00: 4 个白名单文件词法级 0 普通注释与 5 个 main.js 自建 body 浮层属性硬断言', () => {
  for (const relPath of WHITELIST_FILES) {
    const absPath = path.join(ROOT, relPath);
    const src = fs.readFileSync(absPath, 'utf8');
    const allowAnchors = relPath === 'src/renderer/main.js';
    const hits = scanOrdinaryCommentsLexical(src, allowAnchors);
    assert.deepEqual(
      hits,
      [],
      `${relPath} 存在普通注释: ${hits.slice(0, 5).map((h) => `L${h.line}[${h.kind}] ${h.text}`).join(' | ')}`
    );
  }

  const mainSrc = fs.readFileSync(MAIN_SRC_PATH, 'utf8');
  const overlayChecks = [
    /card\.id\s*=\s*TURN_FOOTER_HOVER_CARD_ID;[\s\S]{0,160}data-ag-ws-owned/,
    /menu\.id\s*=\s*AG_AUTOGUARD_FALLBACK_MENU_ID;[\s\S]{0,160}data-ag-ws-owned/,
    /container\.id\s*=\s*'ag-account-switch-overlay-host';[\s\S]{0,160}data-ag-ws-owned/,
    /bar\.id\s*=\s*'ag-compact-full-overlay-bar';[\s\S]{0,160}data-ag-ws-owned/,
    /box\.id\s*=\s*'ag-cm-autoswitch-toast';[\s\S]{0,160}data-ag-ws-owned/
  ];
  for (const re of overlayChecks) {
    assert.match(mainSrc, re, `Expected data-ag-ws-owned="true" on body overlay matching ${re}`);
  }
});

test('W57-I590-AC1: 观察器隔离与 role="dialog" 静默压测（无头 Chromium）', { timeout: 90000 }, async (t) => {
  const communitySrc = fs.readFileSync(COMMUNITY_SRC_PATH, 'utf8');
  const observerHarnessSrc = buildMainObserverHarnessScript();
  const nowMs = Date.now();
  const fixture = build588ThreadsFixture(nowMs);
  const comments135 = buildComplexGfmComments(135, nowMs);

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W57 Issue 590 AC-1 Observer Isolation</title>
<style>
  html, body { margin: 0; padding: 0; width: 1440px; height: 900px; background: #18181c; color: #ececef; font-family: system-ui, sans-serif; }
  aside[data-testid="left-sidebar"] { width: 240px; height: 900px; }
</style>
</head>
<body data-theme="dark">
  <div id="ag-context-meter" data-theme="dark"></div>
  <aside data-testid="left-sidebar">
    <div class="sidebar-row"><button type="button" data-testid="new-conversation-button" aria-current="page" aria-selected="true">Chat</button></div>
    <div class="sidebar-row"><button type="button" data-testid="plugins-button"><span>Plugins</span></button></div>
  </aside>
  <main data-testid="conversation-view"></main>
  <script src="/observer-harness.js"></script>
  <script src="/community-lounge.js"></script>
</body>
</html>`;

  const report = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/observer-harness.js': { contentType: 'application/javascript; charset=utf-8', body: observerHarnessSrc },
      '/community-lounge.js': { contentType: 'application/javascript; charset=utf-8', body: communitySrc }
    },
    async ({ evaluate }) => {
      await evaluate(`(() => {
        window.__ac1Threads = ${JSON.stringify(fixture.threads.slice(0, 60))};
        window.__ac1Recent = ${JSON.stringify(fixture.recentComments)};
        window.__ac1Comments = ${JSON.stringify(comments135)};
        window.__waitFrames = (n = 3) => new Promise((resolve) => {
          let left = n;
          const step = () => { if (--left <= 0) resolve(); else requestAnimationFrame(step); };
          requestAnimationFrame(step);
        });
      })()`);

      const res = await evaluate(`(async () => {
        const h = window.__w57ObserverHarness;
        h.resetMetrics();

        const ctrl = window.AGCommunityLounge.createCommunityLoungeController({
          document,
          window,
          lang: 'en',
          resolveTheme: () => 'dark',
          fetchLoungeFeed: async (payload) => {
            if (payload.mode === 'thread') {
              return {
                ok: true,
                status: 200,
                authReady: true,
                thread: window.__ac1Threads[0],
                comments: window.__ac1Comments,
                totalComments: window.__ac1Comments.length,
                syncedAt: Date.now()
              };
            }
            return {
              ok: true,
              status: 200,
              authReady: true,
              threads: window.__ac1Threads,
              recentComments: window.__ac1Recent,
              openIssuesCount: 40,
              openPrsCount: 15,
              syncedAt: Date.now()
            };
          }
        });

        ctrl.syncMount();
        ctrl.openFullPage();
        await ctrl.syncHubIndex({ force: true });
        await ctrl.loadThread(161, { force: true });
        await window.__waitFrames(4);

        const opToggle = document.querySelector('#ag-community-lounge-page [data-action="toggle-op-expand"]');
        if (opToggle) { opToggle.click(); opToggle.click(); }
        const tabBtns = document.querySelectorAll('#ag-community-lounge-page .ag-cl-seg-btn');
        if (tabBtns.length > 1) { tabBtns[1].click(); tabBtns[0].click(); }
        ctrl.openMediaLightbox('https://github.com/user-attachments/assets/sample.png', 'sample');
        await window.__waitFrames(2);
        ctrl.closeMediaLightbox({ restoreFocus: false });
        await window.__waitFrames(2);

        const pageEl = document.getElementById('ag-community-lounge-page');
        const lightboxEl = pageEl.querySelector('.ag-cl-lightbox');
        const sidebarBtn = document.getElementById('ag-sidebar-community-btn');

        const targetedDuringFull = h.resyncTargeted();

        ctrl.detachToFloatingCard({ collapsed: false });
        await window.__waitFrames(3);
        const floatingEl = document.getElementById('ag-community-floating-card');
        const targetedDuringFloat = h.resyncTargeted();

        floatingEl.classList.add('is-dragging');
        for (let frame = 0; frame < 30; frame += 1) {
          floatingEl.style.transform = 'translate3d(' + (frame * 3) + 'px, ' + (frame * 2) + 'px, 0px)';
          await new Promise((r) => requestAnimationFrame(r));
        }
        floatingEl.style.transform = '';
        floatingEl.classList.remove('is-dragging');
        await window.__waitFrames(2);

        const colBtn = floatingEl.querySelector('[data-action="toggle-floating-collapse"]');
        if (colBtn) colBtn.click();
        await window.__waitFrames(2);

        const ownedAttrs = {
          page: {
            ws: pageEl.getAttribute('data-ag-ws-owned'),
            meter: pageEl.getAttribute('data-ag-meter-ui'),
            i18n: pageEl.getAttribute('data-ag-plugin-i18n')
          },
          lightbox: {
            ws: lightboxEl.getAttribute('data-ag-ws-owned'),
            meter: lightboxEl.getAttribute('data-ag-meter-ui'),
            i18n: lightboxEl.getAttribute('data-ag-plugin-i18n')
          },
          floating: {
            ws: floatingEl.getAttribute('data-ag-ws-owned'),
            meter: floatingEl.getAttribute('data-ag-meter-ui'),
            i18n: floatingEl.getAttribute('data-ag-plugin-i18n')
          },
          sidebarBtn: {
            ws: sidebarBtn.getAttribute('data-ag-ws-owned'),
            meter: sidebarBtn.getAttribute('data-ag-meter-ui'),
            i18n: sidebarBtn.getAttribute('data-ag-plugin-i18n')
          }
        };

        ctrl.closeFloatingCard({ restoreFocus: false });
        ctrl.closeFullPage({ viaNativeNav: false });
        await window.__waitFrames(3);

        const orphanWrap = document.createElement('div');
        orphanWrap.id = 'ag-community-lounge-page';
        const orphanText = document.createTextNode('old');
        orphanWrap.appendChild(orphanText);
        document.body.appendChild(orphanWrap);
        orphanText.data = 'changed-before-detach';
        orphanWrap.replaceChildren();
        orphanWrap.remove();
        await window.__waitFrames(2);

        const metricsAfterCommunity = { ...h.metrics };

        const extPanels = [
          Object.assign(document.createElement('section'), { id: 'ag-context-insights-page' }),
          Object.assign(document.createElement('section'), { id: 'ag-profile-home-page' }),
          Object.assign(document.createElement('div'), { id: 'ag-sidebar-quota-portal-host' }),
          (() => { const d = document.createElement('div'); d.setAttribute('data-spd-model-picker', 'true'); d.setAttribute('role', 'dialog'); return d; })(),
          (() => { const d = document.createElement('div'); d.id = 'acv-quick-submit-modal'; d.setAttribute('role', 'dialog'); return d; })()
        ];
        for (const p of extPanels) {
          document.body.appendChild(p);
          p.hidden = true;
          p.hidden = false;
        }
        const targetedDuringExtPanels = h.resyncTargeted();
        for (const p of extPanels) p.remove();
        await window.__waitFrames(3);
        const metricsAfterExtPanels = { ...h.metrics };

        const nativeDialog = document.createElement('div');
        nativeDialog.setAttribute('role', 'dialog');
        nativeDialog.className = 'settings-modal-container';
        document.body.appendChild(nativeDialog);
        await window.__waitFrames(2);
        const targetedDuringNativeDialog = h.resyncTargeted();
        nativeDialog.hidden = true;
        nativeDialog.hidden = false;
        await window.__waitFrames(2);
        const metricsAfterNativeDialog = { ...h.metrics };
        nativeDialog.remove();
        ctrl.destroy();

        return {
          ownedAttrs,
          targetedDuringFull,
          targetedDuringFloat,
          targetedDuringExtPanels,
          targetedDuringNativeDialog,
          metricsAfterCommunity,
          metricsAfterExtPanels,
          metricsAfterNativeDialog
        };
      })()`);

      return res;
    },
    { readyExpr: 'Boolean(window.__w57ObserverHarness && window.AGCommunityLounge)' }
  );

  t.diagnostic(JSON.stringify(report));

  for (const key of ['page', 'lightbox', 'floating', 'sidebarBtn']) {
    assert.equal(report.ownedAttrs[key].ws, 'true', `${key} must have data-ag-ws-owned="true"`);
    assert.equal(report.ownedAttrs[key].meter, 'true', `${key} must have data-ag-meter-ui="true"`);
    assert.equal(report.ownedAttrs[key].i18n, 'true', `${key} must have data-ag-plugin-i18n="true"`);
  }

  assert.equal(report.targetedDuringFull.dialogs, 0, 'Fullpage lightbox dialog must not be observed by hostTargetedAttrObserver');
  assert.equal(report.targetedDuringFloat.dialogs, 0, 'Floating card dialog must not be observed by hostTargetedAttrObserver');
  assert.equal(report.targetedDuringExtPanels.dialogs, 0, 'Plugin external dialogs must not be observed by hostTargetedAttrObserver');

  assert.equal(report.metricsAfterCommunity.externalChildListCount, 0, 'Community lifecycle must produce 0 external childList resyncs');
  assert.equal(report.metricsAfterCommunity.settingsModalMutationCount, 0, 'Community lifecycle must produce 0 settings modal mutations');
  assert.equal(report.metricsAfterCommunity.urgentScheduleCount, 0, 'Community lifecycle + 30-frame drag must produce 0 urgent flushes');
  assert.equal(report.metricsAfterCommunity.marketplaceRecheckForcedCount, 0, 'Community lifecycle must produce 0 marketplace forced rechecks');

  assert.equal(report.metricsAfterExtPanels.externalChildListCount, 0, 'External plugin panels must produce 0 external childList resyncs');
  assert.equal(report.metricsAfterExtPanels.settingsModalMutationCount, 0, 'External plugin panels must produce 0 settings modal mutations');
  assert.equal(report.metricsAfterExtPanels.urgentScheduleCount, 0, 'External plugin panels must produce 0 urgent flushes');

  assert.ok(report.metricsAfterNativeDialog.settingsModalMutationCount >= 1, 'Native host settings dialog must trigger settings modal mutation');
  assert.ok(report.metricsAfterNativeDialog.urgentScheduleCount >= 1, 'Native host settings dialog must trigger urgent flush');
  assert.ok(report.targetedDuringNativeDialog.dialogs >= 1, 'Native host settings dialog must be observed by hostTargetedAttrObserver');
});

test('W57-I590-AC2: 588 帖磁盘快照去重、多账号隔离、旧版兼容、异步单飞落盘与 localStorage <= 240 KB 压测', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w57-ac2-'));
  const cachePath = path.join(tmpDir, communitySubmit.COMMUNITY_HUB_THREADS_CACHE_FILENAME);
  const nowMs = Date.now();

  try {
    communitySubmit.clearCommunityLoungeFeedCache();
    const { threads, recentComments, longBody161 } = build588ThreadsFixture(nowMs);

    const makeSnapshot = (fp, list, syncedAt) => {
      const threadsMap = new Map();
      const prMetaMap = new Map();
      for (const raw of list) {
        const norm = communitySubmit.normalizeLoungeThreadRecord(raw, raw.kind === 'pr' ? {
          isPr: true,
          draft: false,
          merged: Boolean(raw.merged),
          headLabel: raw.headLabel,
          baseRef: raw.baseRef
        } : null);
        threadsMap.set(norm.number, norm);
        if (norm.kind === 'pr') {
          prMetaMap.set(norm.number, {
            isPr: true,
            draft: false,
            merged: norm.merged,
            headLabel: norm.headLabel,
            baseRef: norm.baseRef
          });
        }
      }
      return {
        version: 1,
        repo: communitySubmit.COMMUNITY_REPO_FULL,
        authCacheFingerprint: fp,
        lastFullSyncIso: new Date(syncedAt - 60000).toISOString(),
        lastSyncedAt: syncedAt,
        issuesEtag: `"etag-issues-${fp}"`,
        issuesEtagUrl: 'https://api.github.com/repos/elvisc06/antigravity-context-viewer/issues',
        pullsEtag: `"etag-pulls-${fp}"`,
        pullsEtagUrl: 'https://api.github.com/repos/elvisc06/antigravity-context-viewer/pulls',
        recentCommentsEtag: `"etag-rc-${fp}"`,
        recentComments: recentComments.map((c) => communitySubmit.normalizeLoungeCommentRecord(c)).filter(Boolean),
        threadsMap,
        prMetaMap
      };
    };

    const snapA = makeSnapshot('tok_a', threads, nowMs - 4000);
    const snapAnon = makeSnapshot('anon', threads, nowMs - 3000);
    const snapB = makeSnapshot('tok_b', threads, nowMs - 2000);
    const snapC = makeSnapshot('tok_c', threads, nowMs - 1000);

    const sampleNonPinnedBeforeLen = snapC.threadsMap.get(2).body.length;
    assert.ok(sampleNonPinnedBeforeLen > 1200, 'Fixture non-161 thread body should exceed 1200 chars');

    assert.equal(await communitySubmit.writeHubThreadsDiskSnapshotAsync(cachePath, snapA), true);
    assert.equal(await communitySubmit.writeHubThreadsDiskSnapshotAsync(cachePath, snapAnon), true);
    assert.equal(await communitySubmit.writeHubThreadsDiskSnapshotAsync(cachePath, snapB), true);
    assert.equal(await communitySubmit.writeHubThreadsDiskSnapshotAsync(cachePath, snapC), true);

    assert.equal(
      snapC.threadsMap.get(2).body.length,
      sampleNonPinnedBeforeLen,
      'Disk compaction must not mutate in-memory thread body'
    );

    const fileStat = fs.statSync(cachePath);
    assert.ok(
      fileStat.size <= 1.2 * 1024 * 1024,
      `4-slot deduplicated disk cache (${fileStat.size} bytes) must be <= 1.2 MB`
    );

    const persisted = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(persisted.threads.length, 588, 'Top-level persisted.threads must retain all 588 entries');
    const persisted161 = persisted.threads.find((x) => x.number === 161);
    const persisted2 = persisted.threads.find((x) => x.number === 2);
    assert.equal(persisted161.body.length, longBody161.length, '#161 body must remain untruncated on disk');
    assert.ok(persisted2.body.length <= 1200, 'Non-#161 persisted body must be capped at 1200 chars');
    assert.equal(persisted.snapshotsByAuth.tok_c.useTopThreads, true, 'Active slot should reference top threads');
    assert.equal(Array.isArray(persisted.snapshotsByAuth.tok_a.sharedThreadNumbers), true, 'Historical slot should store sharedThreadNumbers');
    assert.equal(persisted.snapshotsByAuth.tok_a.overrideThreads.length, 0, 'Identical historical slot should have 0 overrides');

    communitySubmit.clearCommunityLoungeFeedCache();
    for (const fp of ['tok_a', 'anon', 'tok_b', 'tok_c']) {
      const hydrated = communitySubmit.readHubThreadsDiskSnapshot(cachePath, fp);
      assert.ok(hydrated && hydrated.threadsMap.size === 588, `Slot ${fp} must restore all 588 threads`);
      assert.equal(hydrated.threadsMap.get(161).body.length, longBody161.length);
    }

    const isoPath = path.join(tmpDir, 'isolation_cache.json');
    const authThreads = [
      { ...threads[0], title: 'Authed Lounge 161' },
      { ...threads[1], number: 700, title: 'Private Authed Thread 700' }
    ];
    const anonThreads = [
      { ...threads[0], title: 'Anon Lounge 161' }
    ];
    const isoSnapAuth = makeSnapshot('tok_iso_a', authThreads, nowMs - 2000);
    const isoSnapAnon = makeSnapshot('anon', anonThreads, nowMs - 1000);
    assert.equal(await communitySubmit.writeHubThreadsDiskSnapshotAsync(isoPath, isoSnapAuth), true);
    assert.equal(await communitySubmit.writeHubThreadsDiskSnapshotAsync(isoPath, isoSnapAnon), true);

    communitySubmit.clearCommunityLoungeFeedCache();
    const readIsoAuth = communitySubmit.readHubThreadsDiskSnapshot(isoPath, 'tok_iso_a');
    const readIsoAnon = communitySubmit.readHubThreadsDiskSnapshot(isoPath, 'anon');
    const readIsoMissing = communitySubmit.readHubThreadsDiskSnapshot(isoPath, 'tok_missing');
    assert.equal(readIsoAuth.threadsMap.size, 2);
    assert.equal(readIsoAuth.threadsMap.get(161).title, 'Authed Lounge 161');
    assert.equal(readIsoAuth.threadsMap.get(700).title, 'Private Authed Thread 700');
    assert.equal(readIsoAnon.threadsMap.size, 1);
    assert.equal(readIsoAnon.threadsMap.get(161).title, 'Anon Lounge 161');
    assert.equal(readIsoMissing, null);

    const legacyPath = path.join(tmpDir, 'legacy_v1192.json');
    const legacyBucket = {
      version: 1,
      repo: communitySubmit.COMMUNITY_REPO_FULL,
      authCacheFingerprint: 'tok_legacy',
      lastFullSyncIso: new Date(nowMs - 60000).toISOString(),
      lastSyncedAt: nowMs - 5000,
      issuesEtag: '"legacy-etag"',
      issuesEtagUrl: '',
      pullsEtag: '',
      pullsEtagUrl: '',
      recentCommentsEtag: '',
      recentComments: [],
      threads: [communitySubmit.normalizeLoungeThreadRecord({ ...threads[0], title: 'Legacy v1.1.92 Thread 161' })]
    };
    fs.writeFileSync(legacyPath, JSON.stringify({
      ...legacyBucket,
      snapshotsByAuth: { tok_legacy: legacyBucket }
    }), 'utf8');
    const hydratedLegacy = communitySubmit.readHubThreadsDiskSnapshot(legacyPath, 'tok_legacy');
    assert.ok(hydratedLegacy && hydratedLegacy.threadsMap.get(161)?.title === 'Legacy v1.1.92 Thread 161');

    const coalescedPath = path.join(tmpDir, 'singleflight_cache.json');
    const concurrentWrites = [];
    for (let i = 1; i <= 5; i += 1) {
      const s = makeSnapshot('tok_sf', [{ ...threads[0], title: `Coalesced Write #${i}` }], nowMs + i * 10);
      concurrentWrites.push(communitySubmit.writeHubThreadsDiskSnapshotAsync(coalescedPath, s));
    }
    const writeResults = await Promise.all(concurrentWrites);
    assert.ok(writeResults.every((r) => r === true), 'All coalesced async writes must succeed');
    const finalSf = communitySubmit.readHubThreadsDiskSnapshot(coalescedPath, 'tok_sf');
    assert.equal(finalSf.threadsMap.get(161).title, 'Coalesced Write #5', 'Coalesced single-flight write must persist latest snapshot');
    const leftoverTmps = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftoverTmps, [], 'No stale .tmp files should remain after async writes');

    const communityMod = require('../src/renderer/community-lounge.js');
    const memStore = new Map();
    const mockStorage = {
      getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
      setItem: (k, v) => { memStore.set(k, String(v)); },
      removeItem: (k) => { memStore.delete(k); }
    };

    const baselineNorm = threads.map((item) => communityMod.normalizeThreadItem(item));
    const ctrl = communityMod.createCommunityLoungeController({
      document: null,
      window: null,
      storage: mockStorage,
      lang: 'en',
      fetchLoungeFeed: async (payload) => {
        if (payload.mode === 'thread') {
          return { ok: true, status: 200, thread: threads[0], comments: [], totalComments: 0, syncedAt: nowMs };
        }
        return {
          ok: true,
          status: 200,
          threads,
          recentComments,
          openIssuesCount: 350,
          openPrsCount: 120,
          syncedAt: nowMs
        };
      }
    });

    const syncRes = await ctrl.syncHubIndex({ force: true });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.threadsCount, 588);

    const rawIndexCache = mockStorage.getItem('ag_community_hub_index_cache_v4') || '';
    const cacheBytes = Buffer.byteLength(rawIndexCache, 'utf8');
    assert.ok(
      cacheBytes <= 240 * 1024,
      `localStorage index cache (${cacheBytes} bytes) must be <= 240 KB`
    );

    const parsedIndexCache = JSON.parse(rawIndexCache);
    assert.equal(parsedIndexCache.threads.length, 120);
    const hydratedFromCache = parsedIndexCache.threads.map((item) => communityMod.normalizeThreadItem(item, null, { indexLite: true, activeThreadNumber: 161 }));
    const baselineFirst120 = baselineNorm
      .slice()
      .sort((a, b) => (a.isPinned !== b.isPinned ? (a.isPinned ? -1 : 1) : (b.updatedMs - a.updatedMs) || (b.number - a.number)))
      .slice(0, 120);

    const searchQueries = ['#161', '#12', 'alpha_7', '@contributor_5', 'performance', 'feat/branch-'];
    for (const q of searchQueries) {
      const ql = q.toLowerCase();
      const expectedNums = baselineFirst120.filter((x) => x._searchText.includes(ql)).map((x) => x.number);
      const actualNums = hydratedFromCache.filter((x) => x._searchText.includes(ql)).map((x) => x.number);
      assert.deepEqual(actualNums, expectedNums, `Search hit parity mismatch for query "${q}"`);
    }

    ctrl.destroy();
    t.diagnostic(JSON.stringify({ diskCacheBytes: fileStat.size, localStorageIndexBytes: cacheBytes }));
  } finally {
    communitySubmit.clearCommunityLoungeFeedCache();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
  }
});

test('W57-I590-AC3: 150 条复杂 GFM 评论首屏 40 楼同步窗口、rAF 增量切片、滚底瞬时补齐与行节点复用压测', { timeout: 90000 }, async (t) => {
  const communitySrc = fs.readFileSync(COMMUNITY_SRC_PATH, 'utf8');
  const nowMs = Date.now();
  const threads = [
    {
      number: 161,
      kind: 'issue',
      state: 'open',
      rawState: 'open',
      title: 'Community Lounge #161 Benchmark',
      body: 'Pinned lounge thread body for 150-comment chunking verification.',
      author: 'elvisc06',
      authorAssociation: 'OWNER',
      commentsCount: 150,
      reactionsCount: 18,
      createdMs: nowMs - 86400000 * 30,
      updatedMs: nowMs - 1000,
      htmlUrl: 'https://github.com/elvisc06/antigravity-context-viewer/issues/161',
      isPinned: true
    },
    {
      number: 200,
      kind: 'issue',
      state: 'open',
      rawState: 'open',
      title: 'Secondary Short Thread #200',
      body: 'Short thread body.',
      author: 'dev_two',
      authorAssociation: 'CONTRIBUTOR',
      commentsCount: 2,
      reactionsCount: 1,
      createdMs: nowMs - 86400000,
      updatedMs: nowMs - 5000,
      htmlUrl: 'https://github.com/elvisc06/antigravity-context-viewer/issues/200',
      isPinned: false
    }
  ];
  const comments150 = buildComplexGfmComments(150, nowMs);
  const comments200 = buildComplexGfmComments(2, nowMs, 990000).map((c) => ({ ...c, threadNumber: 200 }));
  const comment151 = buildComplexGfmComments(1, nowMs + 5000, 950150)[0];
  comment151.floor = 151;

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W57 Issue 590 AC-3 150 GFM Comments</title>
<style>
  html, body { margin: 0; padding: 0; width: 1440px; height: 900px; background: #18181c; color: #ececef; font-family: system-ui, sans-serif; overflow: hidden; }
  aside[data-testid="left-sidebar"] { width: 240px; height: 900px; }
</style>
</head>
<body data-theme="dark">
  <div id="ag-context-meter" data-theme="dark"></div>
  <aside data-testid="left-sidebar">
    <button type="button" data-testid="plugins-button"><span>Plugins</span></button>
  </aside>
  <script src="/community-lounge.js"></script>
</body>
</html>`;

  const report = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/community-lounge.js': { contentType: 'application/javascript; charset=utf-8', body: communitySrc }
    },
    async ({ evaluate }) => {
      return await evaluate(`(async () => {
        const threads = ${JSON.stringify(threads)};
        let comments161 = ${JSON.stringify(comments150)};
        const comments200 = ${JSON.stringify(comments200)};
        const comment151 = ${JSON.stringify(comment151)};

        const ctrl = window.AGCommunityLounge.createCommunityLoungeController({
          document,
          window,
          lang: 'en',
          resolveTheme: () => 'dark',
          fetchLoungeFeed: async (payload) => {
            if (payload.mode === 'thread') {
              const num = Number(payload.number || 161);
              const list = num === 200 ? comments200 : comments161;
              const th = threads.find((x) => x.number === num) || threads[0];
              return {
                ok: true,
                status: 200,
                authReady: true,
                thread: { ...th, commentsCount: list.length },
                comments: list,
                totalComments: list.length,
                syncedAt: Date.now()
              };
            }
            return {
              ok: true,
              status: 200,
              authReady: true,
              threads,
              recentComments: comments161.slice(-10),
              openIssuesCount: 2,
              openPrsCount: 0,
              syncedAt: Date.now()
            };
          }
        });

        ctrl.syncMount();
        ctrl.openFullPage();
        await ctrl.syncHubIndex({ force: true });

        const t0 = performance.now();
        await ctrl.loadThread(161, { force: true });
        const detailScroll = document.querySelector('#ag-community-lounge-page [data-ag-detail-scroll="true"]');
        const firstFrameRows = document.querySelectorAll('#ag-community-lounge-page .ag-cl-msg-row').length;
        const _forcedLayoutHeight = detailScroll ? detailScroll.scrollHeight : 0;
        const firstFrameMs = performance.now() - t0;

        let rafFrames = 0;
        while (document.querySelectorAll('#ag-community-lounge-page .ag-cl-msg-row').length < 150 && rafFrames < 80) {
          await new Promise((r) => requestAnimationFrame(r));
          rafFrames += 1;
        }
        await new Promise((r) => requestAnimationFrame(r));
        const _settled150Height = detailScroll ? detailScroll.scrollHeight : 0;
        const afterProgressiveRows = document.querySelectorAll('#ag-community-lounge-page .ag-cl-msg-row').length;
        const scrollTopAtTop = detailScroll ? detailScroll.scrollTop : -1;

        const origRowNodes = Array.from(document.querySelectorAll('#ag-community-lounge-page .ag-cl-msg-row'));
        comments161 = [...comments161, comment151];
        const tInc0 = performance.now();
        await ctrl.loadThread(161, { force: true });
        const _incHeight = detailScroll ? detailScroll.scrollHeight : 0;
        const incrementalMs = performance.now() - tInc0;
        const afterIncNodes = Array.from(document.querySelectorAll('#ag-community-lounge-page .ag-cl-msg-row'));
        let reusedSameNodeCount = 0;
        for (let i = 0; i < origRowNodes.length; i += 1) {
          if (afterIncNodes[i] === origRowNodes[i]) reusedSameNodeCount += 1;
        }

        comments161 = comments161.slice(0, 150);
        ctrl.selectThread(200, { force: true });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        ctrl.selectThread(161, { force: true });
        await ctrl.loadThread(161, { force: true });
        const beforeJumpRows = document.querySelectorAll('#ag-community-lounge-page .ag-cl-msg-row').length;
        const jumpBtn = document.querySelector('#ag-community-lounge-page [data-testid="ag-cl-jump-bottom-btn"]');
        const origScrollTo = detailScroll.scrollTo;
        detailScroll.scrollTo = (opt) => {
          detailScroll.scrollTop = typeof opt === 'object' ? Number(opt.top || 0) : Number(opt || 0);
        };
        jumpBtn.click();
        detailScroll.scrollTo = origScrollTo;
        const afterJumpRows = document.querySelectorAll('#ag-community-lounge-page .ag-cl-msg-row').length;
        const distToBottomAfterJump = Math.max(0, detailScroll.scrollHeight - detailScroll.scrollTop - detailScroll.clientHeight);

        ctrl.destroy();
        return {
          firstFrameRows,
          firstFrameMs: Number(firstFrameMs.toFixed(2)),
          rafFrames,
          afterProgressiveRows,
          scrollTopAtTop,
          afterIncCount: afterIncNodes.length,
          reusedSameNodeCount,
          incrementalMs: Number(incrementalMs.toFixed(2)),
          beforeJumpRows,
          afterJumpRows,
          distToBottomAfterJump,
          layoutHeights: [_forcedLayoutHeight, _incHeight]
        };
      })()`);
    },
    { readyExpr: 'Boolean(window.AGCommunityLounge)' }
  );

  t.diagnostic(JSON.stringify(report));

  assert.equal(report.firstFrameRows, 40, 'First frame must synchronously render 40 comments');
  assert.ok(report.firstFrameMs <= 40, `First frame render+layout (${report.firstFrameMs} ms) must be <= 40 ms`);
  assert.equal(report.afterProgressiveRows, 150, 'rAF chunking must complete all 150 comments');
  assert.equal(report.scrollTopAtTop, 0, 'Detail scrollTop must remain 0 while progressive chunks append');
  assert.equal(report.afterIncCount, 151, 'Incremental refresh must render 151 comments');
  assert.equal(report.reusedSameNodeCount, 150, 'All 150 existing comment row DOM instances must be reused');
  assert.ok(report.incrementalMs <= 10, `Incremental refresh (${report.incrementalMs} ms) must be <= 10 ms`);
  assert.equal(report.beforeJumpRows, 40, 'Returning to #161 should initially mount 40 rows before jump');
  assert.equal(report.afterJumpRows, 150, 'Clicking jump-to-bottom must synchronously flush all 150 rows');
  assert.ok(report.distToBottomAfterJump <= 64, `Jump-to-bottom remaining distance (${report.distToBottomAfterJump}px) must be <= 64px`);
});

test('W57-I590-AC4: 双轨弹幕 .ag-cl-marquee-track GPU 合成层释放实测（无头 Chromium CDP LayerTree）', { timeout: 90000 }, async (t) => {
  const communitySrc = fs.readFileSync(COMMUNITY_SRC_PATH, 'utf8');
  const nowMs = Date.now();
  const fixture = build588ThreadsFixture(nowMs);
  const sampleThreads = fixture.threads.slice(0, 16);
  const sampleRecent = fixture.recentComments.slice(0, 12);

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W57 Issue 590 AC-4 Marquee Compositing Layer Release</title>
<style>
  html, body { margin: 0; padding: 0; width: 1440px; height: 900px; background: #18181c; color: #ececef; font-family: system-ui, sans-serif; overflow: hidden; }
  aside[data-testid="left-sidebar"] { width: 240px; height: 900px; }
</style>
</head>
<body data-theme="dark">
  <div id="ag-context-meter" data-theme="dark"></div>
  <aside data-testid="left-sidebar">
    <button type="button" data-testid="plugins-button"><span>Plugins</span></button>
  </aside>
  <script src="/community-lounge.js"></script>
</body>
</html>`;

  const report = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/community-lounge.js': { contentType: 'application/javascript; charset=utf-8', body: communitySrc }
    },
    async ({ cdp, evaluate }) => {
      await cdp.send('DOM.enable');
      await cdp.send('LayerTree.enable');

      let latestLayers = [];
      cdp.ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || ''));
          if (msg.method === 'LayerTree.layerTreeDidChange' && Array.isArray(msg.params?.layers)) {
            latestLayers = msg.params.layers;
          }
        } catch { }
      });

      const inspectTracks = async (selector) => {
        await evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
        await delay(60);
        const evalRes = await cdp.send('Runtime.evaluate', {
          expression: `Array.from(document.querySelectorAll(${JSON.stringify(selector)}))`,
          objectGroup: 'w57-layers'
        });
        const props = await cdp.send('Runtime.getProperties', {
          objectId: evalRes.result.objectId,
          ownProperties: true
        });
        const nodeIds = [];
        for (const p of (props.result || [])) {
          if (!/^\d+$/.test(p.name) || !p.value?.objectId) continue;
          const desc = await cdp.send('DOM.describeNode', { objectId: p.value.objectId });
          if (desc?.node?.backendNodeId) nodeIds.push(desc.node.backendNodeId);
        }
        await cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'w57-layers' }).catch(() => {});

        const layersInfo = [];
        for (const bid of nodeIds) {
          const matched = latestLayers.filter((l) => l.backendNodeId === bid);
          const reasons = [];
          for (const layer of matched) {
            try {
              const r = await cdp.send('LayerTree.compositingReasons', { layerId: layer.layerId });
              if (Array.isArray(r?.compositingReasonIds)) reasons.push(...r.compositingReasonIds);
              if (Array.isArray(r?.compositingReasons)) reasons.push(...r.compositingReasons);
            } catch { }
          }
          layersInfo.push({ backendNodeId: bid, layerCount: matched.length, reasons });
        }

        const domInfo = await evaluate(`(() => {
          const tracks = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
          const styles = tracks.map((tr) => {
            const cs = getComputedStyle(tr);
            return { transform: cs.transform, backface: cs.backfaceVisibility, willChange: cs.willChange, anim: cs.animationName };
          });
          const running = tracks.reduce((acc, tr) => {
            const anims = typeof tr.getAnimations === 'function' ? tr.getAnimations() : [];
            return acc + anims.filter((a) => a.playState === 'running' && a.effect && a.effect.getTiming().iterations === Infinity).length;
          }, 0);
          return { trackCount: tracks.length, runningInfinite: running, styles };
        })()`);

        return { ...domInfo, layersInfo };
      };

      await evaluate(`(async () => {
        window.__ac4Threads = ${JSON.stringify(sampleThreads)};
        window.__ac4Recent = ${JSON.stringify(sampleRecent)};
        window.__ac4Empty = false;
        window.__ac4Ctrl = window.AGCommunityLounge.createCommunityLoungeController({
          document,
          window,
          lang: 'en',
          resolveTheme: () => 'dark',
          fetchLoungeFeed: async (payload) => {
            if (window.__ac4Empty) {
              return { ok: true, status: 200, threads: [], recentComments: [], openIssuesCount: 0, openPrsCount: 0, syncedAt: Date.now() };
            }
            if (payload.mode === 'thread') {
              return { ok: true, status: 200, thread: window.__ac4Threads[0], comments: window.__ac4Recent, totalComments: window.__ac4Recent.length, syncedAt: Date.now() };
            }
            return { ok: true, status: 200, threads: window.__ac4Threads, recentComments: window.__ac4Recent, openIssuesCount: 10, openPrsCount: 6, syncedAt: Date.now() };
          }
        });
        window.__ac4Ctrl.syncMount();
        window.__ac4Ctrl.openFullPage();
        await window.__ac4Ctrl.syncHubIndex({ force: true });
      })()`);

      const activeState = await inspectTracks('#ag-community-lounge-page .ag-cl-marquee-track');

      await evaluate(`(() => {
        const pauseBtn = document.querySelector('#ag-community-lounge-page [data-action="toggle-pause"]');
        if (pauseBtn) pauseBtn.click();
      })()`);
      const pausedState = await inspectTracks('#ag-community-lounge-page .ag-cl-marquee-track');

      await evaluate(`(() => {
        const pauseBtn = document.querySelector('#ag-community-lounge-page [data-action="toggle-pause"]');
        if (pauseBtn) pauseBtn.click();
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      })()`);
      const hiddenState = await inspectTracks('#ag-community-lounge-page .ag-cl-marquee-track');

      await evaluate(`(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        document.dispatchEvent(new Event('visibilitychange'));
        document.documentElement.setAttribute('data-ag-idle-sleep', 'true');
      })()`);
      const idleSleepState = await inspectTracks('#ag-community-lounge-page .ag-cl-marquee-track');

      await evaluate(`(() => {
        document.documentElement.removeAttribute('data-ag-idle-sleep');
        document.documentElement.setAttribute('data-ag-lite-mode', 'true');
        document.body.setAttribute('data-ag-lite-mode', 'true');
        window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: true } }));
      })()`);
      const liteModeState = await inspectTracks('#ag-community-lounge-page .ag-cl-marquee-track');

      await evaluate(`(() => {
        document.documentElement.removeAttribute('data-ag-lite-mode');
        document.body.removeAttribute('data-ag-lite-mode');
        window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: false } }));
        window.__ac4Ctrl.detachToFloatingCard({ collapsed: true });
      })()`);
      const floatCollapsedState = await inspectTracks('#ag-community-floating-card .ag-cl-marquee-track');

      await evaluate(`(async () => {
        window.__ac4Ctrl.destroy();
        try { localStorage.clear(); } catch { }
        window.__ac4Empty = true;
        window.__ac4Ctrl = window.AGCommunityLounge.createCommunityLoungeController({
          document,
          window,
          lang: 'en',
          resolveTheme: () => 'dark',
          fetchLoungeFeed: async () => ({ ok: false, status: 0, reason: 'offline', threads: [], recentComments: [] })
        });
        window.__ac4Ctrl.syncMount();
        window.__ac4Ctrl.detachToFloatingCard({ collapsed: true });
      })()`);
      const floatCollapsedEmpty = await evaluate(`({
        marqueeTracks: document.querySelectorAll('#ag-community-floating-card .ag-cl-marquee-track').length,
        staticPulseNodes: document.querySelectorAll('#ag-community-floating-card .ag-cl-pulse-static .ag-cl-pulse-text').length
      })`);
      await evaluate('window.__ac4Ctrl.destroy();');

      return {
        activeState,
        pausedState,
        hiddenState,
        idleSleepState,
        liteModeState,
        floatCollapsedState,
        floatCollapsedEmpty
      };
    },
    { readyExpr: 'Boolean(window.AGCommunityLounge)' }
  );

  t.diagnostic(JSON.stringify(report));

  assert.ok(report.activeState.runningInfinite >= 2, 'Active fullpage must run >= 2 infinite marquee tracks');

  const forbiddenReasons = ['ActiveTransformAnimation', 'WillChangeTransform', 'Trivial3DTransform', 'BackfaceVisibilityHidden'];
  const assertInactiveTracksReleased = (stateObj, label) => {
    assert.equal(stateObj.runningInfinite, 0, `${label}: running infinite animations must be 0`);
    for (const st of stateObj.styles) {
      assert.equal(st.transform, 'none', `${label}: computed transform must be none`);
      assert.equal(st.backface, 'visible', `${label}: computed backface-visibility must be visible`);
    }
    for (const info of stateObj.layersInfo) {
      assert.equal(info.layerCount, 0, `${label}: composited layer count must be 0, got ${JSON.stringify(info)}`);
      for (const r of forbiddenReasons) {
        assert.equal(
          info.reasons.some((x) => String(x).toLowerCase().includes(r.toLowerCase())),
          false,
          `${label}: must not carry compositing reason ${r}`
        );
      }
    }
  };

  assertInactiveTracksReleased(report.pausedState, 'paused');
  assertInactiveTracksReleased(report.hiddenState, 'page-hidden');
  assertInactiveTracksReleased(report.idleSleepState, 'idle-sleep');
  assertInactiveTracksReleased(report.liteModeState, 'lite-mode');
  assertInactiveTracksReleased(report.floatCollapsedState, 'floating-collapsed');
  assert.equal(report.floatCollapsedEmpty.marqueeTracks, 0, 'Empty collapsed floating card must not create .ag-cl-marquee-track');
  assert.equal(report.floatCollapsedEmpty.staticPulseNodes, 1, 'Empty collapsed floating card should render static pulse text');
});
