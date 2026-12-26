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

const ROOT = path.resolve(__dirname, '..');
const { CdpClient, findBrowserExecutable } = require(path.join(ROOT, 'tests', 'host-settings-browser-fixture.js'));

const TOUCHED_FILES_ZERO_COMMENT = [
  'src/renderer/compact-right-pane.js',
  'src/renderer/context-settings-ui.js',
  'src/renderer/full-session-panel.js',
  'src/renderer/fsp-proto/proto-pack-b.js',
  'src/renderer/fsp-proto/proto-pack-c.js',
  'src/renderer/styles.css',
  'src/renderer/external-models-ui.js',
  'tests/meter-w56-settings-panels-polarity-lite-focus.test.js'
];

function scanJsOrdinaryComments(src) {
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

  const isAllowedDirective = (txt) => (
    /@(?:ag-ide-exclude-(?:start|end)|INSERT_[A-Z0-9_]+)|(?:BEGIN|END)\s+FSP_PROTO|MIT License|Copyright\s*\(c\)/i.test(txt)
  );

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

  const scanTemplateChunk = (chunk, startLine) => {
    let pos = 0;
    while (pos < chunk.length) {
      const hIdx = chunk.indexOf(htmlOpen, pos);
      if (hIdx === -1) break;
      const hEnd = chunk.indexOf(htmlClose, hIdx + 4);
      const raw = hEnd >= 0 ? chunk.slice(hIdx, hEnd + 3) : chunk.slice(hIdx, hIdx + 48);
      if (!isAllowedDirective(raw)) {
        const nlCount = (chunk.slice(0, hIdx).match(/\n/g) || []).length;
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
      if (!isAllowedDirective(raw)) {
        const nlCount = (chunk.slice(0, cIdx).match(/\n/g) || []).length;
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
        if (!isAllowedDirective(raw)) hits.push({ line, kind: 'line', text: raw.slice(0, 80) });
        i = nl >= 0 ? nl : len;
        continue;
      }
      if (next === STAR) {
        const startLine = line;
        const end = src.indexOf(blockClose, i + 2);
        const raw = end >= 0 ? src.slice(i, end + 2) : src.slice(i);
        if (!isAllowedDirective(raw)) hits.push({ line: startLine, kind: 'block', text: raw.slice(0, 80) });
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

function scanCssOrdinaryComments(src) {
  const blockOpen = String.fromCharCode(47, 42);
  const blockClose = String.fromCharCode(42, 47);
  const isAllowedAnchor = (txt) => (
    /@(?:ag-ide-exclude-(?:start|end)|INSERT_[A-Z0-9_]+|CSB_FLOAT_TOP_LAYER_CSS_[AB]_(?:START|END)|RADIAL_TOP_LAYER_CSS_(?:START|END))|(?:BEGIN|END)\s+FSP_PROTO|MIT License|Copyright\s*\(c\)/i.test(txt)
  );
  const hits = [];
  let i = 0;
  let line = 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < src.length && src[i] !== q) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (src[i] === '\n') line += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (src.slice(i, i + 2) === blockOpen) {
      const startLine = line;
      const end = src.indexOf(blockClose, i + 2);
      const raw = end >= 0 ? src.slice(i, end + 2) : src.slice(i);
      for (const c of raw) if (c === '\n') line += 1;
      if (!isAllowedAnchor(raw)) hits.push({ line: startLine, kind: 'css_block', text: raw.slice(0, 80) });
      i = end >= 0 ? end + 2 : src.length;
      continue;
    }
    i += 1;
  }
  return hits;
}

async function withHeadlessChromium(html, routes, fn) {
  const { path: browserPath } = findBrowserExecutable();
  if (!browserPath) return { skipped: true };

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(routes, reqPath)) {
      const entry = routes[reqPath];
      res.writeHead(200, { 'Content-Type': entry.contentType || 'application/javascript; charset=utf-8' });
      res.end(entry.body);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w56-chrome-'));
  let proc = null;
  let cdp = null;
  try {
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1440,960',
      '--remote-debugging-port=0',
      `http://127.0.0.1:${port}/`
    ];
    proc = spawn(browserPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let wsUrl = '';
    const deadline = Date.now() + 20000;
    await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const onData = (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          wsUrl = m[1];
          cleanup();
          resolve();
        }
      };
      const onExit = (code) => {
        cleanup();
        reject(new Error(`Browser exited early (${code}): ${stderrBuf.slice(0, 400)}`));
      };
      const timer = setInterval(() => {
        if (Date.now() > deadline) {
          cleanup();
          reject(new Error(`Timed out waiting for DevTools URL: ${stderrBuf.slice(0, 400)}`));
        }
      }, 100);
      const cleanup = () => {
        clearInterval(timer);
        proc.stderr?.off('data', onData);
        proc.off('exit', onExit);
      };
      proc.stderr?.on('data', onData);
      proc.on('exit', onExit);
    });

    const dbgPort = new URL(wsUrl).port;
    let pageTarget = null;
    for (let i = 0; i < 60; i += 1) {
      const list = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${dbgPort}/json`, (r) => {
          let buf = '';
          r.on('data', (d) => { buf += d.toString('utf8'); });
          r.on('end', () => {
            try { resolve(JSON.parse(buf)); } catch (e) { reject(e); }
          });
        }).on('error', reject);
      });
      pageTarget = (Array.isArray(list) ? list : []).find((x) => x.type === 'page' && String(x.url || '').includes(`127.0.0.1:${port}`));
      if (pageTarget?.webSocketDebuggerUrl) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected headless Chromium page target');

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    const exceptions = [];
    cdp.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (msg.method === 'Runtime.exceptionThrown') {
          exceptions.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'exception');
        }
      } catch { }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    let ready = false;
    for (let i = 0; i < 160; i += 1) {
      ready = await cdp.evaluate('document.readyState === "complete" && Boolean(window.__W56_READY__)');
      if (ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const bootErr = await cdp.evaluate('window.__W56_BOOT_ERR__ || null');
    assert.equal(bootErr, null, `Boot error: ${bootErr}`);
    assert.equal(ready, true, `Page did not reach ready state; exceptions=${JSON.stringify(exceptions)}`);
    const result = await fn(cdp);
    return { skipped: false, result };
  } finally {
    if (cdp) {
      try { cdp.close(); } catch { }
    }
    if (proc) {
      try { proc.kill('SIGKILL'); } catch { }
    }
    await new Promise((resolve) => server.close(resolve));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { }
  }
}

async function dispatchShiftArrowLeft(cdp) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    modifiers: 8,
    key: 'ArrowLeft',
    code: 'ArrowLeft',
    windowsVirtualKeyCode: 37,
    nativeVirtualKeyCode: 37
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    modifiers: 8,
    key: 'ArrowLeft',
    code: 'ArrowLeft',
    windowsVirtualKeyCode: 37,
    nativeVirtualKeyCode: 37
  });
}

function buildSharedRoutes() {
  return {
    '/meter-core.js': { body: fs.readFileSync(path.join(ROOT, 'lib/meter-core.js'), 'utf8') },
    '/kernel-xray.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/kernel-xray.js'), 'utf8') },
    '/composer-glow.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/composer-glow.js'), 'utf8') },
    '/compact-right-pane.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/compact-right-pane.js'), 'utf8') },
    '/context-settings-ui.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/context-settings-ui.js'), 'utf8') },
    '/external-models-ui.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/external-models-ui.js'), 'utf8') },
    '/full-session-panel.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/full-session-panel.js'), 'utf8') },
    '/styles.css': {
      body: fs.readFileSync(path.join(ROOT, 'src/renderer/styles.css'), 'utf8'),
      contentType: 'text/css; charset=utf-8'
    }
  };
}

test('W56-1 1/4: 全部触碰文件词法级 0 普通注释硬断言与 proto-pack-b/c 同步门禁', () => {
  for (const rel of TOUCHED_FILES_ZERO_COMMENT) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Missing file: ${rel}`);
    const src = fs.readFileSync(abs, 'utf8');
    const hits = rel.endsWith('.css') ? scanCssOrdinaryComments(src) : scanJsOrdinaryComments(src);
    assert.deepEqual(hits, [], `${rel} must contain 0 ordinary comments, found: ${JSON.stringify(hits.slice(0, 5))}`);
  }

  const fspSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/full-session-panel.js'), 'utf8');
  const packBSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/fsp-proto/proto-pack-b.js'), 'utf8');
  const packCSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/fsp-proto/proto-pack-c.js'), 'utf8');
  const embedded = fspSrc.slice(fspSrc.indexOf('BEGIN FSP_PROTO_JS'), fspSrc.indexOf('END FSP_PROTO_JS'));

  for (const marker of [
    "root.host.getAttribute('data-panel-tone')",
    'selDir: at === \'data-q\' ? (a.selectionDirection || \'none\') : \'none\'',
    'e.setSelectionRange(startIdx, fk.selEnd ?? startIdx, fk.selDir || \'none\')'
  ]) {
    assert.equal(packBSrc.includes(marker), true, `proto-pack-b.js missing ${marker}`);
    assert.equal(embedded.includes(marker), true, `full-session-panel.js embedded copy missing ${marker}`);
  }
  assert.equal(packCSrc.includes("root.host.getAttribute('data-panel-tone')"), true);
  assert.equal(embedded.includes("el.closest('.th-light, .fsp-light, [data-theme=\"light\"]:not([data-panel-tone=\"dark\"])')"), true);
  assert.equal(packCSrc.includes("el.closest('.th-light, .fsp-light, [data-theme=\"light\"]:not([data-panel-tone=\"dark\"])')"), true);

  const settingsMod = require(path.join(ROOT, 'src/renderer/context-settings-ui.js'));
  assert.equal(typeof settingsMod.detectSettingsThemeMode, 'function');
});

test('W56-1 2/4: 无头 Chromium 验证 AC-1.1 ~ AC-1.3 跨极性自定义面板双向 WCAG 对比度 (>= 4.5:1) 与 detectTheme/detectSettingsThemeMode', async (t) => {
  const routes = buildSharedRoutes();
  const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <title>W56-1 Cross-Polarity Contrast Audit</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 1440px;
      min-height: 960px;
      font-family: "Segoe UI", system-ui, sans-serif;
    }
    #workbench {
      display: grid;
      grid-template-columns: 340px 520px 560px;
      gap: 10px;
      padding: 10px;
      width: 1440px;
    }
    [data-testid="overview-panel"] {
      width: 340px;
      min-height: 760px;
      background: transparent;
      overflow-y: auto;
    }
    #overview-scroll {
      width: 100%;
      min-height: 740px;
      background: transparent;
    }
    #settings-column {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .panel-host {
      display: block;
      width: 100%;
      background: var(--ag-custom-panel-bg);
      border-radius: 12px;
      overflow: hidden;
    }
    #fsp-host {
      width: 560px;
      min-height: 760px;
      background: var(--ag-custom-panel-bg);
      border-radius: 12px;
      overflow: visible;
    }
  </style>
</head>
<body>
  <div id="workbench">
    <section data-testid="overview-panel">
      <div id="overview-scroll" class="overflow-y-auto">
        <div id="native-child-stub" style="height:10px;"></div>
      </div>
    </section>
    <div id="settings-column">
      <div id="ns-host" class="panel-host"></div>
      <div id="ac-host" class="panel-host"></div>
      <div id="cg-host" class="panel-host"></div>
    </div>
    <div id="fsp-host" class="panel-host"></div>
  </div>
  <script>window.module = undefined; window.exports = undefined;</script>
  <script src="/meter-core.js"></script>
  <script src="/kernel-xray.js"></script>
  <script src="/composer-glow.js"></script>
  <script src="/compact-right-pane.js"></script>
  <script src="/context-settings-ui.js"></script>
  <script src="/full-session-panel.js"></script>
  <script>
    (async function () {
      try {
        const cssText = await (await fetch('/styles.css')).text();
        window.__W56_STYLES_CSS__ = cssText;

        const cv = document.createElement('canvas');
        cv.width = 1;
        cv.height = 1;
        const cctx = cv.getContext('2d', { willReadFrequently: true });

        function parseRgba(cssColor) {
          cctx.clearRect(0, 0, 1, 1);
          cctx.fillStyle = 'rgba(0,0,0,0)';
          cctx.fillStyle = cssColor || 'rgba(0,0,0,0)';
          cctx.fillRect(0, 0, 1, 1);
          const d = cctx.getImageData(0, 0, 1, 1).data;
          return [d[0], d[1], d[2], d[3] / 255];
        }

        function blendOver(fg, bg) {
          const a = fg[3];
          return [
            fg[0] * a + bg[0] * (1 - a),
            fg[1] * a + bg[1] * (1 - a),
            fg[2] * a + bg[2] * (1 - a),
            1
          ];
        }

        function relLum(rgb) {
          const toLin = (c) => {
            const v = c / 255;
            return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * toLin(rgb[0]) + 0.7152 * toLin(rgb[1]) + 0.0722 * toLin(rgb[2]);
        }

        function contrastRatio(rgbA, rgbB) {
          const la = relLum(rgbA);
          const lb = relLum(rgbB);
          const hi = Math.max(la, lb);
          const lo = Math.min(la, lb);
          return Number(((hi + 0.05) / (lo + 0.05)).toFixed(3));
        }

        function resolveEffectiveBg(el, fallbackHostRgb) {
          const chain = [];
          let cur = el;
          while (cur) {
            if (cur.nodeType === 1) chain.push(cur);
            if (cur.parentElement) cur = cur.parentElement;
            else if (cur.parentNode && cur.parentNode.host) cur = cur.parentNode.host;
            else cur = null;
          }
          let acc = fallbackHostRgb.slice();
          for (let i = chain.length - 1; i >= 0; i -= 1) {
            const node = chain[i];
            const cs = getComputedStyle(node);
            const bg = parseRgba(cs.backgroundColor);
            if (bg[3] > 0) {
              const effAlpha = bg[3] * Math.max(0, Math.min(1, parseFloat(cs.opacity || '1') || 1));
              acc = blendOver([bg[0], bg[1], bg[2], effAlpha], acc);
            }
          }
          return acc;
        }

        function measureElContrast(el, fallbackHostRgb) {
          if (!el) return { found: false, ratio: 0 };
          const cs = getComputedStyle(el);
          const bg = resolveEffectiveBg(el, fallbackHostRgb);
          const rawFg = parseRgba(cs.color);
          const op = Math.max(0, Math.min(1, parseFloat(cs.opacity || '1') || 1));
          const fg = blendOver([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * op], bg);
          return {
            found: true,
            text: (el.textContent || '').trim().slice(0, 40),
            color: cs.color,
            opacity: cs.opacity,
            fg: fg.slice(0, 3).map((x) => Math.round(x)),
            bg: bg.slice(0, 3).map((x) => Math.round(x)),
            ratio: contrastRatio(fg, bg)
          };
        }

        const nsHost = document.getElementById('ns-host');
        const nsShadow = nsHost.attachShadow({ mode: 'open' });
        const nsStyle = document.createElement('style');
        nsStyle.textContent = window.AGContextSettingsUI.buildNativeSettingsPageCss();
        nsShadow.appendChild(nsStyle);
        const nsWrap = document.createElement('div');
        nsWrap.innerHTML = window.AGContextSettingsUI.buildNativeSettingsPageHtml();
        nsShadow.appendChild(nsWrap);
        window.AGContextSettingsUI.initContextSettingsUI(nsShadow, {});

        const acHost = document.getElementById('ac-host');
        const acShadow = acHost.attachShadow({ mode: 'open' });
        const acStyle = document.createElement('style');
        acStyle.textContent = window.AGContextSettingsUI.buildNativeSettingsPageCss();
        acShadow.appendChild(acStyle);
        const acWrap = document.createElement('div');
        acWrap.innerHTML = window.AGContextSettingsUI.buildHostAccountsPageHtml();
        acShadow.appendChild(acWrap);
        window.AGContextSettingsUI.initHostAccountsPage(acShadow, {});

        const cgHost = document.getElementById('cg-host');
        const cgShadow = cgHost.attachShadow({ mode: 'open' });
        const cgStyle = document.createElement('style');
        cgStyle.textContent = window.AGContextSettingsUI.buildNativeSettingsPageCss();
        cgShadow.appendChild(cgStyle);
        const cgWrap = document.createElement('div');
        cgWrap.innerHTML = window.AGContextSettingsUI.buildComposerGlowPageHtml();
        cgShadow.appendChild(cgWrap);
        window.AGContextSettingsUI.initComposerGlowPage(cgShadow, {});

        const fspHost = document.getElementById('fsp-host');
        const fspShadow = fspHost.attachShadow({ mode: 'open' });
        const fspStyle = document.createElement('style');
        fspStyle.textContent = cssText;
        fspShadow.appendChild(fspStyle);
        const fspContainer = document.createElement('div');
        fspContainer.innerHTML = '<div id="panel" style="width:560px;height:760px;overflow:auto;"><div id="pane-ctx-session"><div id="fsp-root" class="fsp-root"><div id="fsp-pbar"></div><input id="fsp-q" type="text"/><div id="fsp-qpop"></div><div id="fsp-grid"></div><div id="fsp-drawer-backdrop"></div><div id="fsp-drawer"></div><div id="fsp-custpop" class="fsp-custpop"></div></div></div></div>';
        fspShadow.appendChild(fspContainer);

        const compactCtrl = window.__AGCompactRightPane.createCompactRightPaneController({
          document,
          window,
          autoOpenOverview: false
        });
        const showcaseCtrl = window.__AGCompactRightPane.createDualModeShowcaseController({
          document,
          window
        });

        let currentFspLight = false;
        const fspCtrl = window.__AGFullSessionPanel.createFullSessionPanelController({
          getShadowRoot: () => fspShadow,
          getPanelEl: () => fspShadow.getElementById('panel'),
          getHostEl: () => fspHost,
          getLang: () => 'zh-CN',
          isLightTheme: () => currentFspLight,
          getCore: () => window.AGMeterCore
        });
        fspCtrl.mount();

        const sampleCompactCtx = {
          sessionId: 'sess-w56-1',
          usedTokens: 78000,
          limitTokens: 200000,
          usedPct: 39,
          usedSource: 'reported',
          denomTokens: 200000,
          denomKind: 'window',
          forecast: {
            hasCompactionLine: true,
            compactionLineTokens: 170000,
            compactionLinePctOfWindow: 85,
            compactionLineSource: 'host',
            distanceToCompactionTokens: 92000,
            distanceToCompactionPctOfWindow: 46,
            windowRemainingTokens: 122000,
            windowRemainingPct: 61,
            isNearCompaction: false,
            isNearWindowHardCap: false,
            estimatedTurnsLeft: 6
          },
          rows: [
            { key: 'system', label: '系统提示词', tokens: 24000, pctOfDenom: 12, barWidthPct: 12, color: '#6F7C91', count: 2, source: 'reported', children: [] },
            { key: 'messages', label: '对话消息', tokens: 54000, pctOfDenom: 27, barWidthPct: 27, color: '#338CED', count: 8, source: 'reported', children: [] }
          ],
          kernelXray: {
            hasAnyData: true,
            isRunning: true,
            activeLayerId: 'l6_tools',
            activeLayerCode: 'L6',
            elapsedMs: 1240,
            totalLayerMs: 1240,
            bottleneckLayerCode: 'L6',
            layers: [
              { id: 'l6_tools', code: 'L6', name: '工具执行', headline: 'grep_search', detailLine: 'src/', durationMs: 1240, sharePct: 100, color: '#2fbf71' }
            ],
            atomicSteps: []
          },
          controls: {
            autoCompact: { enabled: true, threshold: 85, busy: false },
            manualCompact: { available: true, busy: false }
          }
        };

        const sampleQuota = {
          poolTheme: 'gemini',
          statusTone: 'normal',
          statusText: '已同步',
          accountDisplay: 'alice@example.com',
          windows: [
            {
              windowKey: '5h',
              label: 'Gemini 4 · 5h',
              hasData: true,
              remainingPct: 42,
              pctText: '42%',
              tone: 'warn',
              resetText: '3 小时后重置',
              forecast: {
                kind: 'over_pace',
                hasDetail: true,
                inlineText: '比重置早 2 小时 05 分耗尽',
                detailTitle: '速率预测',
                detailSummary: '比重置早 2 小时 05 分耗尽',
                detailRows: [{ label: '当前速率', value: '18%/h' }]
              }
            }
          ]
        };

        window.__W56_RUN_POLARITY__ = function (mode) {
          const isPolarityA = mode === 'A';
          const hostTheme = isPolarityA ? 'dark' : 'light';
          const panelTone = isPolarityA ? 'light' : 'dark';
          const hostBgHex = isPolarityA ? '#18181c' : '#ffffff';
          const hostFgHex = isPolarityA ? '#efefef' : '#18181b';
          const hostRgb = isPolarityA ? [24, 24, 28, 1] : [255, 255, 255, 1];
          const panelVars = isPolarityA ? {
            '--ag-custom-panel-bg': '#ffffff',
            '--ag-panel-card': '#f7f7f9',
            '--ag-panel-surface': '#f2f3f6',
            '--ag-panel-elevated': '#ffffff',
            '--ag-panel-inset': '#f3f4f7',
            '--ag-panel-popover-bg': '#ffffff',
            '--ag-panel-popover-fg': '#18181b',
            '--ag-panel-popover-fg-secondary': '#3f3f46',
            '--ag-panel-popover-fg-muted': '#52525b',
            '--ag-panel-row-bg': '#f4f5f8',
            '--ag-host-bg': '#18181c',
            '--ag-host-theme-bg': '#ffffff',
            '--ag-host-fg': '#18181b',
            '--ag-host-fg-secondary': '#3f3f46',
            '--ag-host-fg-muted': '#52525b',
            '--ag-host-border': 'rgba(24, 24, 27, 0.14)',
            '--ag-host-control-border': 'rgba(24, 24, 27, 0.18)'
          } : {
            '--ag-custom-panel-bg': '#18181c',
            '--ag-panel-card': '#222226',
            '--ag-panel-surface': '#26262b',
            '--ag-panel-elevated': '#2a2a2f',
            '--ag-panel-inset': '#141418',
            '--ag-panel-popover-bg': '#313134',
            '--ag-panel-popover-fg': '#ececef',
            '--ag-panel-popover-fg-secondary': '#c5c5c8',
            '--ag-panel-popover-fg-muted': '#a1a1aa',
            '--ag-panel-row-bg': '#242429',
            '--ag-host-bg': '#ffffff',
            '--ag-host-theme-bg': '#18181c',
            '--ag-host-fg': '#ececef',
            '--ag-host-fg-secondary': '#c5c5c8',
            '--ag-host-fg-muted': '#a1a1aa',
            '--ag-host-border': 'rgba(255, 255, 255, 0.14)',
            '--ag-host-control-border': 'rgba(255, 255, 255, 0.18)'
          };

          const htmlEl = document.documentElement;
          htmlEl.setAttribute('data-theme', hostTheme);
          htmlEl.setAttribute('data-ag-popover-tone', panelTone);
          htmlEl.style.setProperty('--background', hostBgHex);
          htmlEl.style.setProperty('--foreground', hostFgHex);
          htmlEl.style.backgroundColor = hostBgHex;
          document.body.style.backgroundColor = hostBgHex;
          for (const [k, v] of Object.entries(panelVars)) {
            htmlEl.style.setProperty(k, v);
          }

          for (const h of [nsHost, acHost, cgHost, fspHost]) {
            h.setAttribute('data-theme', hostTheme);
            h.setAttribute('data-panel-tone', panelTone);
            for (const [k, v] of Object.entries(panelVars)) {
              h.style.setProperty(k, v);
            }
          }
          const nsPage = nsShadow.querySelector('.ag-ns-page');
          const acPage = acShadow.querySelector('#ag-ac-root');
          const cgPage = cgShadow.querySelector('#ag-cg-root');
          if (nsPage) nsPage.setAttribute('data-theme', hostTheme);
          if (acPage) acPage.setAttribute('data-theme', hostTheme);
          if (cgPage) cgPage.setAttribute('data-theme', hostTheme);

          compactCtrl.render(
            { ...sampleCompactCtx, theme: hostTheme, lang: 'zh-CN' },
            sampleQuota,
            { force: true }
          );
          const cpRoot = document.getElementById('ag-compact-right-pane-root');
          const qRow = cpRoot?.querySelector('[data-testid="ag-compact-quota-5h"]');
          if (qRow) qRow.classList.add('is-tip-open');

          showcaseCtrl.open({ lang: 'zh-CN', theme: hostTheme, displayMode: 'compact' });

          window.AGContextSettingsUI.renderContextSettingsUI(nsShadow, {
            settings: { panelLanguage: 'zh-CN', litePerformanceMode: true },
            litePerformanceMode: true
          });
          const liteHint = nsShadow.querySelector('.ag-ns-lite-active-hint');
          if (liteHint) liteHint.hidden = false;

          window.AGContextSettingsUI.renderHostAccountsPage(acShadow, {
            lang: 'zh-CN',
            activeAccountEmail: 'alice@example.com',
            accounts: [
              { email: 'alice@example.com', isActive: true, hasRefreshToken: true, quotaSnapshot: { pools: [] } }
            ]
          });

          window.AGContextSettingsUI.renderComposerGlowPage(cgShadow, {
            lang: 'zh-CN',
            isLightTheme: hostTheme === 'light',
            litePerformanceMode: true,
            previewActive: false,
            config: { enabled: true, style: 'comet', trigger: 'always', colorPreset: 'video' }
          });

          currentFspLight = panelTone === 'light';
          fspCtrl.renderFullSessionPanel({
            conversationId: 's-w56',
            sessionId: 's-w56',
            route: 's-w56',
            contextUsed: 48000,
            contextBudget: 200000,
            calls: [
              { callId: 'c1', stepIndex: 1, model: 'gemini-3-pro', inputTokens: 20000, cacheReadTokens: 24000, outputTokens: 1200, status: 'done' }
            ],
            contextItems: [
              { kind: 'system', name: 'system-prompt.md', tokens: 12000 },
              { kind: 'file', name: 'src/index.js', tokens: 18000 }
            ]
          });
          fspCtrl.refreshI18nAndTheme();

          const fspPbar = fspShadow.getElementById('fsp-pbar');
          let fspPxEl = fspPbar?.querySelector('.fsp-px') || null;
          if (!fspPxEl && fspPbar) {
            const pbtn = document.createElement('button');
            pbtn.className = 'fsp-pbtn fsp-on';
            pbtn.innerHTML = '<span>自定义</span><span class="fsp-px" data-testid="w56-px">×</span>';
            fspPbar.appendChild(pbtn);
            fspPxEl = pbtn.querySelector('.fsp-px');
          }

          const c07Host = document.createElement('div');
          c07Host.id = 'fsp-card-context-inspector';
          c07Host.style.width = '520px';
          c07Host.style.height = '340px';
          fspShadow.getElementById('fsp-grid').appendChild(c07Host);
          const c07Handle = window.__AGProtoPackC.mountCard07(c07Host, {
            used: 48000,
            limit: 200000,
            items: [
              { id: 'i1', kind: 'system', name: 'system-prompt.md', tokens: 12000 },
              { id: 'i2', kind: 'file', name: 'src/index.js', tokens: 18000 }
            ]
          }, { width: 520, height: 340, tier: 'XL', disableResizeObserver: true });
          c07Handle.setView?.('treemap');

          const c04Host = document.createElement('div');
          c04Host.id = 'fsp-card-execution-trace-probe';
          c04Host.style.width = '520px';
          c04Host.style.height = '320px';
          fspShadow.getElementById('fsp-grid').appendChild(c04Host);
          const c04Handle = window.__AGProtoPackB.mountCard04(c04Host, {
            steps: [{ id: 's1', name: 'read_file', layer: 'tool', durMs: 120, startMs: 0, endMs: 120, status: 'ok' }]
          }, { width: 520, height: 320, tier: 'XL', disableResizeObserver: true });

          let pcTipEl = fspShadow.querySelector('.fsp-pc-tip');
          if (!pcTipEl) {
            pcTipEl = document.createElement('div');
            pcTipEl.className = 'fsp-pc-tip show th-' + panelTone;
            pcTipEl.innerHTML = '<div class="tp-h"><em>src/index.js</em><span>18K</span></div><div class="tp-m">Context item</div>';
            fspShadow.appendChild(pcTipEl);
          } else {
            pcTipEl.hidden = false;
            pcTipEl.className = 'fsp-pc-tip show th-' + panelTone;
            pcTipEl.innerHTML = '<div class="tp-h"><em>src/index.js</em><span>18K</span></div><div class="tp-m">Context item</div>';
          }

          const out = {
            mode,
            detectSettingsTheme: window.AGContextSettingsUI.detectSettingsThemeMode(nsPage, document),
            c04HasDark: c04Host.classList.contains('th-dark'),
            c04HasLight: c04Host.classList.contains('th-light'),
            c07HasDark: c07Host.classList.contains('th-dark'),
            c07HasLight: c07Host.classList.contains('th-light'),
            showcaseThemeAttr: document.getElementById('ag-dual-mode-showcase-overlay')?.getAttribute('data-theme'),
            metrics: {
              cpAcTitle: measureElContrast(cpRoot?.querySelector('.ag-cp-ac-title'), hostRgb),
              cpUsedPct: measureElContrast(cpRoot?.querySelector('[data-testid="ag-compact-used-pct"]'), hostRgb),
              cpNameText: measureElContrast(cpRoot?.querySelector('.ag-cp-name-text'), hostRgb),
              cpManualBtn: measureElContrast(cpRoot?.querySelector('[data-testid="ag-compact-manual-btn"]'), hostRgb),
              cpKxBadge: measureElContrast(cpRoot?.querySelector('.ag-cp-kx-badge'), hostRgb),
              cpQTipOverPace: measureElContrast(cpRoot?.querySelector('.ag-cp-q-tip-summary.is-over-pace'), hostRgb),
              dmsCurrentBadge: measureElContrast(document.querySelector('[data-testid="ag-dual-mode-badge-current"]'), hostRgb),
              nsLiteBadge: measureElContrast(nsShadow.querySelector('.ag-ns-lite-badge'), hostRgb),
              nsLiteHint: measureElContrast(nsShadow.querySelector('.ag-ns-lite-active-hint'), hostRgb),
              cgLiteBanner: measureElContrast(cgShadow.querySelector('.ag-ns-lite-paused-banner'), hostRgb),
              acActiveEmail: measureElContrast(acShadow.querySelector('.ag-ac-item.is-active .ag-ac-id-email-btn'), hostRgb),
              cgPreviewBadge: measureElContrast(cgShadow.querySelector('.ag-cg-preview-badge'), hostRgb),
              cgPreviewPlaceholder: measureElContrast(cgShadow.querySelector('#ag-cg-preview-placeholder'), hostRgb),
              cgPreviewMeta: measureElContrast(cgShadow.querySelector('.ag-cg-preview-meta'), hostRgb),
              fspPx: measureElContrast(fspPxEl, hostRgb),
              wiztreeCrumb: measureElContrast(c07Host.querySelector('[data-testid="fsp-wiztree-crumb"] .tm-node'), hostRgb),
              pcTipTitle: measureElContrast(pcTipEl.querySelector('.tp-h em'), hostRgb),
              pcTipMeta: measureElContrast(pcTipEl.querySelector('.tp-m'), hostRgb)
            }
          };

          c04Handle?.destroy?.();
          c04Host.remove();
          c07Handle?.destroy?.();
          c07Host.remove();
          showcaseCtrl.close('test');
          return out;
        };

        window.__W56_TEST_SHOWCASE_PALETTE_SYNC__ = function () {
          document.documentElement.setAttribute('data-theme', 'dark');
          document.documentElement.setAttribute('data-ag-popover-tone', 'light');
          showcaseCtrl.open({ lang: 'zh-CN', theme: 'dark', displayMode: 'compact' });
          const before = document.getElementById('ag-dual-mode-showcase-overlay')?.getAttribute('data-theme');
          document.documentElement.setAttribute('data-ag-popover-tone', 'dark');
          window.dispatchEvent(new CustomEvent('ag-host-theme-palette-change', { detail: { activeTheme: 'dark' } }));
          const after = document.getElementById('ag-dual-mode-showcase-overlay')?.getAttribute('data-theme');
          showcaseCtrl.dispose();
          const listenersAfterDispose = showcaseCtrl.getListenerStats().listenerCount;
          return { before, after, listenersAfterDispose };
        };

        window.__W56_READY__ = true;
      } catch (err) {
        window.__W56_BOOT_ERR__ = (err && err.stack) || String(err);
        window.__W56_READY__ = true;
      }
    })();
  </script>
</body>
</html>`;

  const res = await withHeadlessChromium(html, routes, async (cdp) => {
    const polA = await cdp.evaluate('window.__W56_RUN_POLARITY__("A")');
    const polB = await cdp.evaluate('window.__W56_RUN_POLARITY__("B")');
    const paletteSync = await cdp.evaluate('window.__W56_TEST_SHOWCASE_PALETTE_SYNC__()');
    return { polA, polB, paletteSync };
  });

  if (res.skipped) {
    t.skip('No local Chromium/Edge executable available');
    return;
  }

  const { polA, polB, paletteSync } = res.result;

  assert.equal(polA.detectSettingsTheme, 'light', 'AC-1.2: detectSettingsThemeMode in polarity A must return light');
  assert.equal(polB.detectSettingsTheme, 'dark', 'AC-1.2: detectSettingsThemeMode in polarity B must return dark');
  assert.equal(polA.showcaseThemeAttr, 'light', 'AC-1.1: showcase overlay must align with light panel in polarity A');
  assert.equal(polB.showcaseThemeAttr, 'dark', 'AC-1.1: showcase overlay must align with dark panel in polarity B');
  assert.equal(polB.c04HasDark, true, 'AC-1.3: C04 detectTheme must return dark in polarity B');
  assert.equal(polB.c04HasLight, false, 'AC-1.3: C04 must not get th-light in polarity B');
  assert.equal(polB.c07HasDark, true, 'AC-1.3: C07 WizTree detectTheme must return dark in polarity B');
  assert.equal(polB.c07HasLight, false, 'AC-1.3: C07 WizTree must not get th-light in polarity B');
  assert.equal(paletteSync.before, 'light');
  assert.equal(paletteSync.after, 'dark');
  assert.equal(paletteSync.listenersAfterDispose, 0);

  for (const [label, report] of [['Polarity A', polA], ['Polarity B', polB]]) {
    for (const [k, m] of Object.entries(report.metrics)) {
      assert.equal(m.found, true, `${label} missing element for ${k}`);
      const minRatio = (label === 'Polarity B' && k === 'cpKxBadge') ? 4.8 : 4.5;
      assert.ok(
        m.ratio >= minRatio,
        `${label} ${k} contrast must be >= ${minRatio}:1, got ${m.ratio}:1 (fg=${JSON.stringify(m.fg)}, bg=${JSON.stringify(m.bg)}, color=${m.color})`
      );
    }
    assert.equal(report.metrics.fspPx.opacity, '1', `${label} fspPx opacity must be 1`);
  }
});

test('W56-1 3/4: 无头 Chromium 验证 AC-2.1 ~ AC-2.2 轻量模式真停用流光 WebGL、卸载模糊与 4 类无限动画、消除弹窗 BackdropFilter 合成层', async (t) => {
  const routes = buildSharedRoutes();
  const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <title>W56-1 Lite Mode GPU & Animation Audit</title>
  <style>
    html, body { margin: 0; padding: 0; width: 1440px; height: 960px; background: #141418; color: #ececef; }
  </style>
</head>
<body>
  <div id="host-settings"></div>
  <div id="host-accounts"></div>
  <div id="host-compaction"></div>
  <div id="host-glow"></div>
  <script>window.module = undefined; window.exports = undefined;</script>
  <script src="/composer-glow.js"></script>
  <script src="/compact-right-pane.js"></script>
  <script src="/context-settings-ui.js"></script>
  <script>
    (function () {
      try {
        const css = window.AGContextSettingsUI.buildNativeSettingsPageCss();
        function mountShadow(id, bodyHtml) {
          const host = document.getElementById(id);
          const sr = host.attachShadow({ mode: 'open' });
          const st = document.createElement('style');
          st.textContent = css;
          sr.appendChild(st);
          const wrap = document.createElement('div');
          wrap.innerHTML = bodyHtml;
          sr.appendChild(wrap);
          return { host, sr };
        }

        const ns = mountShadow('host-settings', window.AGContextSettingsUI.buildNativeSettingsPageHtml());
        const ac = mountShadow('host-accounts', window.AGContextSettingsUI.buildHostAccountsPageHtml());
        const cp = mountShadow('host-compaction', window.AGContextSettingsUI.buildCompactionProgressPageHtml());
        const cg = mountShadow('host-glow', window.AGContextSettingsUI.buildComposerGlowPageHtml());

        window.AGContextSettingsUI.initContextSettingsUI(ns.sr, {});
        window.AGContextSettingsUI.initHostAccountsPage(ac.sr, {});
        window.AGContextSettingsUI.initComposerGlowPage(cg.sr, {});

        const resetCard = ns.sr.querySelector('.ag-gemini-reset-card') || (() => {
          const d = document.createElement('div');
          d.className = 'ag-gemini-reset-card';
          ns.sr.querySelector('.ag-ns-page').appendChild(d);
          return d;
        })();
        resetCard.classList.add('is-refreshing');

        const moveBtn = ns.sr.getElementById('ag-ns-btn-move-composer-drafts');
        if (moveBtn) moveBtn.setAttribute('aria-busy', 'true');

        const busyBtn = document.createElement('button');
        busyBtn.className = 'ag-ns-btn is-busy';
        busyBtn.innerHTML = '<span class="ag-ns-icon">*</span>';
        ns.sr.querySelector('.ag-ns-page').appendChild(busyBtn);

        const acRefBtn = ac.sr.getElementById('ag-ac-btn-refresh');
        if (acRefBtn) {
          acRefBtn.classList.add('is-running');
          if (!acRefBtn.querySelector('svg')) acRefBtn.innerHTML = '<svg width="14" height="14"><circle cx="7" cy="7" r="5"/></svg>';
        }
        const poolCap = document.createElement('div');
        poolCap.className = 'ag-ac-pool-capsule is-refreshing-shimmer';
        ac.sr.querySelector('#ag-ac-root').appendChild(poolCap);

        const cpTrack = cp.sr.querySelector('.ag-cp-bar-track') || (() => {
          const tr = document.createElement('div');
          tr.className = 'ag-cp-bar-track';
          tr.innerHTML = '<div class="ag-cp-bar-fill"></div>';
          cp.sr.querySelector('.ag-ns-page').appendChild(tr);
          return tr;
        })();
        cpTrack.setAttribute('data-indeterminate', 'true');

        const cgRoot = cg.sr.getElementById('ag-cg-root');
        const previewStage = cg.sr.getElementById('ag-cg-preview-stage');
        const fallbackWrap = document.createElement('div');
        fallbackWrap.className = 'ag-cg-preview-fallback';
        fallbackWrap.setAttribute('data-theme', 'dark');
        fallbackWrap.setAttribute('data-anim-state', 'running');
        const fallbackHalo = document.createElement('div');
        fallbackHalo.className = 'ag-composer-glow-fallback-halo';
        fallbackWrap.appendChild(fallbackHalo);
        previewStage.appendChild(fallbackWrap);

        function countRunningInfiniteAnimations() {
          const roots = [ns.sr, ac.sr, cp.sr, cg.sr];
          const found = [];
          for (let idx = 0; idx < roots.length; idx += 1) {
            const anims = typeof roots[idx].getAnimations === 'function' ? roots[idx].getAnimations({ subtree: true }) : [];
            for (const a of anims) {
              const timing = a.effect && typeof a.effect.getTiming === 'function' ? a.effect.getTiming() : null;
              if (a.playState === 'running' && timing && timing.iterations === Infinity) {
                found.push({ rootIdx: idx, name: a.animationName || 'anim' });
              }
            }
          }
          return found;
        }

        const showcaseCtrl = window.__AGCompactRightPane.createDualModeShowcaseController({
          document,
          window
        });

        window.__W56_LITE_API__ = {
          async runColdStartLiteCheck() {
            document.documentElement.setAttribute('data-ag-lite-mode', 'true');
            window.AGContextSettingsUI.renderComposerGlowPage(cg.sr, {
              lang: 'zh-CN',
              litePerformanceMode: true,
              previewActive: true,
              config: { enabled: true, style: 'comet', trigger: 'always', colorPreset: 'video' }
            });
            const ctrl = cgRoot.__agCgPreviewCtrl;
            ctrl?.setActive?.(true);
            const m0 = ctrl ? ctrl.getMetrics() : null;
            await new Promise((r) => setTimeout(r, 260));
            const m1 = ctrl ? ctrl.getMetrics() : null;
            const haloFilter = getComputedStyle(fallbackHalo).filter;
            const runningInf = countRunningInfiniteAnimations();
            return {
              m0,
              m1,
              haloFilter,
              bannerHidden: Boolean(cg.sr.getElementById('ag-cg-lite-pause-banner')?.hidden),
              runningInf
            };
          },
          async runHotToggleLiteCheck() {
            document.documentElement.removeAttribute('data-ag-lite-mode');
            window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: false } }));
            window.AGContextSettingsUI.renderComposerGlowPage(cg.sr, {
              lang: 'zh-CN',
              litePerformanceMode: false,
              previewActive: true,
              config: { enabled: true, style: 'comet', trigger: 'always', colorPreset: 'video' }
            });
            const ctrl = cgRoot.__agCgPreviewCtrl;
            const beforeToggleActive = ctrl ? ctrl.getMetrics().active : false;

            document.documentElement.setAttribute('data-ag-lite-mode', 'true');
            window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: true } }));
            const m0 = ctrl ? ctrl.getMetrics() : null;
            await new Promise((r) => setTimeout(r, 260));
            const m1 = ctrl ? ctrl.getMetrics() : null;
            const haloFilter = getComputedStyle(fallbackHalo).filter;
            const runningInf = countRunningInfiniteAnimations();
            return {
              beforeToggleActive,
              m0,
              m1,
              haloFilter,
              bannerHidden: Boolean(cg.sr.getElementById('ag-cg-lite-pause-banner')?.hidden),
              runningInf
            };
          },
          openShowcaseWithLightboxNormal() {
            document.documentElement.removeAttribute('data-ag-lite-mode');
            window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: false } }));
            showcaseCtrl.open({ lang: 'zh-CN', theme: 'dark', displayMode: 'compact' });
            const overlay = document.getElementById('ag-dual-mode-showcase-overlay');
            let lb = overlay.querySelector('.ag-dms-lightbox');
            if (!lb) {
              lb = document.createElement('div');
              lb.className = 'ag-dms-lightbox';
              lb.setAttribute('data-testid', 'ag-dual-mode-lightbox');
              overlay.appendChild(lb);
            }
            return {
              overlayBlurBefore: getComputedStyle(overlay).backdropFilter,
              lightboxBlurBefore: getComputedStyle(lb).backdropFilter
            };
          },
          hotToggleShowcaseToLite() {
            document.documentElement.setAttribute('data-ag-lite-mode', 'true');
            window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: true } }));
            const overlay = document.getElementById('ag-dual-mode-showcase-overlay');
            const lb = overlay?.querySelector('.ag-dms-lightbox');
            return {
              overlayAttr: overlay?.getAttribute('data-ag-lite-mode'),
              overlayBlurAfter: overlay ? getComputedStyle(overlay).backdropFilter : '',
              lightboxBlurAfter: lb ? getComputedStyle(lb).backdropFilter : ''
            };
          },
          cleanup() {
            showcaseCtrl.dispose();
            cgRoot.__agCgPreviewCtrl?.dispose?.();
            return { showcaseListeners: showcaseCtrl.getListenerStats().listenerCount };
          }
        };

        window.__W56_READY__ = true;
      } catch (err) {
        window.__W56_BOOT_ERR__ = (err && err.stack) || String(err);
        window.__W56_READY__ = true;
      }
    })();
  </script>
</body>
</html>`;

  const res = await withHeadlessChromium(html, routes, async (cdp) => {
    const cold = await cdp.evaluate('window.__W56_LITE_API__.runColdStartLiteCheck()');
    const hot = await cdp.evaluate('window.__W56_LITE_API__.runHotToggleLiteCheck()');

    await cdp.send('LayerTree.enable');
    const beforeShowcase = await cdp.evaluate('window.__W56_LITE_API__.openShowcaseWithLightboxNormal()');
    const afterShowcase = await cdp.evaluate('window.__W56_LITE_API__.hotToggleShowcaseToLite()');
    await cdp.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

    let layers = [];
    const onLayerEvent = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (msg.method === 'LayerTree.layerTreeDidChange' && Array.isArray(msg.params?.layers)) {
          layers = msg.params.layers;
        }
      } catch { }
    };
    cdp.ws.addEventListener('message', onLayerEvent);
    await cdp.evaluate('document.body.style.transform = "translateZ(0)"; void document.body.offsetHeight; document.body.style.transform = "";');
    await new Promise((r) => setTimeout(r, 150));
    cdp.ws.removeEventListener('message', onLayerEvent);

    const backdropFilterLayers = [];
    for (const ly of layers) {
      if (!ly?.layerId) continue;
      try {
        const r = await cdp.send('LayerTree.compositingReasons', { layerId: ly.layerId });
        const ids = Array.isArray(r?.compositingReasonIds) ? r.compositingReasonIds : [];
        if (ids.includes('backdropFilter') || (Array.isArray(r?.compositingReasons) && r.compositingReasons.some((x) => /backdrop/i.test(String(x))))) {
          backdropFilterLayers.push({ layerId: ly.layerId, reasons: r });
        }
      } catch { }
    }

    const cleanup = await cdp.evaluate('window.__W56_LITE_API__.cleanup()');
    return { cold, hot, beforeShowcase, afterShowcase, backdropFilterLayers, cleanup };
  });

  if (res.skipped) {
    t.skip('No local Chromium/Edge executable available');
    return;
  }

  const { cold, hot, beforeShowcase, afterShowcase, backdropFilterLayers, cleanup } = res.result;

  for (const [label, snap] of [['cold-start', cold], ['hot-toggle', hot]]) {
    assert.ok(snap.m0 && snap.m1, `${label}: preview controller metrics must exist`);
    assert.equal(snap.m0.active, false, `${label}: preview active must be false in lite mode`);
    assert.equal(snap.m0.rafRunning, false, `${label}: preview rafRunning must be false in lite mode`);
    assert.equal(snap.m1.active, false, `${label}: preview active after 260ms must stay false`);
    assert.equal(snap.m1.rafRunning, false, `${label}: preview rafRunning after 260ms must stay false`);
    assert.equal(snap.m1.rafCallbackCount - snap.m0.rafCallbackCount, 0, `${label}: rafCallbackCount delta must be 0`);
    assert.equal(snap.m1.drawCount - snap.m0.drawCount, 0, `${label}: drawCount delta must be 0`);
    assert.equal(snap.bannerHidden, false, `${label}: lite pause banner must be visible`);
    assert.equal(snap.haloFilter, 'none', `${label}: fallback halo blur filter must be unloaded`);
    assert.deepEqual(snap.runningInf, [], `${label}: 4 shadow roots must have 0 running infinite animations`);
  }
  assert.equal(hot.beforeToggleActive, true, 'hot-toggle: preview should be active before enabling lite mode');

  assert.match(String(beforeShowcase.overlayBlurBefore), /blur/i);
  assert.match(String(beforeShowcase.lightboxBlurBefore), /blur/i);
  assert.equal(afterShowcase.overlayAttr, 'true');
  assert.equal(afterShowcase.overlayBlurAfter, 'none', 'AC-2.2: showcase overlay backdropFilter must be none');
  assert.equal(afterShowcase.lightboxBlurAfter, 'none', 'AC-2.2: lightbox backdropFilter must be none');
  assert.deepEqual(backdropFilterLayers, [], 'AC-2.2: LayerTree must contain 0 BackdropFilter compositing layers');
  assert.equal(cleanup.showcaseListeners, 0);
});

test('W56-1 4/4: 无头 Chromium + CDP 真实硬件 Shift+ArrowLeft 验证 AC-3.1 ~ AC-3.3 焦点保持、草稿保留、backward 选区与 scrollLeft 无损恢复', async (t) => {
  const routes = buildSharedRoutes();
  const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <title>W56-1 Focus, Draft, Backward Selection & ScrollLeft Audit</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; width: 1440px; height: 960px; background: #141418; color: #ececef; font-family: "Segoe UI", sans-serif; }
    #layout { display: grid; grid-template-columns: 340px 520px 560px; gap: 10px; padding: 10px; }
    [data-testid="overview-panel"] { width: 340px; height: 820px; overflow-y: auto; }
    #overview-scroll { width: 100%; height: 800px; }
    #ext-host { width: 520px; height: 820px; overflow: auto; }
    #fsp-host { width: 560px; height: 820px; }
  </style>
</head>
<body>
  <div id="layout">
    <section data-testid="overview-panel">
      <div id="overview-scroll" class="overflow-y-auto"><div style="height:4px;"></div></div>
    </section>
    <div id="ext-host"></div>
    <div id="fsp-host"></div>
  </div>
  <script>window.module = undefined; window.exports = undefined;</script>
  <script src="/meter-core.js"></script>
  <script src="/compact-right-pane.js"></script>
  <script src="/external-models-ui.js"></script>
  <script src="/full-session-panel.js"></script>
  <script>
    (async function () {
      try {
        const cssText = await (await fetch('/styles.css')).text();

        const compactCtrl = window.__AGCompactRightPane.createCompactRightPaneController({
          document,
          window,
          autoOpenOverview: false
        });
        const baseCtx = {
          sessionId: 'sess-focus-1',
          theme: 'dark',
          lang: 'zh-CN',
          usedTokens: 64000,
          limitTokens: 200000,
          usedPct: 32,
          usedSource: 'reported',
          denomTokens: 200000,
          denomKind: 'window',
          forecast: { hasCompactionLine: false, windowRemainingTokens: 136000, windowRemainingPct: 68, isNearCompaction: false, isNearWindowHardCap: false },
          rows: [{ key: 'messages', label: '对话消息', tokens: 64000, pctOfDenom: 32, barWidthPct: 32, color: '#338CED', count: 5, source: 'reported', children: [] }],
          controls: {
            autoCompact: { enabled: true, threshold: 85, busy: false },
            contextLength: {
              scope: 'per_model',
              activeMode: 'default',
              activeLimit: null,
              summaryBadge: '默认',
              targetLabel: 'Gemini',
              modelMaxTokens: 1000000,
              busy: false
            },
            manualCompact: { available: true, busy: false }
          }
        };
        const baseQuota = {
          poolTheme: 'gemini',
          statusTone: 'normal',
          statusText: '已同步',
          cooldownRemainSec: 30,
          windows: [{ windowKey: '5h', label: 'Gemini 4 · 5h', hasData: true, remainingPct: 65, pctText: '65%', tone: 'ok', resetText: '3h 后重置' }]
        };
        compactCtrl.render(baseCtx, baseQuota, { force: true });

        const extHost = document.getElementById('ext-host');
        const extShadow = extHost.attachShadow({ mode: 'open' });
        const extStyle = document.createElement('style');
        extStyle.textContent = '.ctx-ext-input { width: 160px; font-size: 13px; padding: 4px 6px; }';
        extShadow.appendChild(extStyle);
        const extContainer = document.createElement('div');
        extShadow.appendChild(extContainer);

        let resolvePendingDetect = null;
        const extCtrl = createExternalModelsController({
          getContainer: () => extContainer,
          callCustomModelsApi: async (payload) => {
            if (payload && payload.detect) {
              return new Promise((resolve) => {
                resolvePendingDetect = () => resolve({
                  ok: true,
                  entries: [
                    { model: { id: 'deepseek-chat', label: 'DeepSeek Chat', context: 128000, output: 8192 } },
                    { model: { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', context: 128000, output: 8192 } }
                  ]
                });
              });
            }
            return {
              ok: true,
              config: {
                enabled: true,
                providers: [
                  {
                    id: 'custom-ds',
                    name: 'Custom DeepSeek',
                    protocol: 'chat',
                    baseUrl: 'https://gateway.enterprise.internal.example.com/api/v1/workspaces/project-alpha/openai-compatible/endpoints/v2',
                    enabled: true,
                    apiKey: 'sk-test-1234',
                    models: [{ id: 'gpt-4o', label: 'GPT-4o', enabled: true, context: 128000, output: 8192 }]
                  }
                ]
              }
            };
          }
        });
        await extCtrl.load(true);

        const fspHost = document.getElementById('fsp-host');
        const fspShadow = fspHost.attachShadow({ mode: 'open' });
        const fspStyle = document.createElement('style');
        fspStyle.textContent = cssText + ' #fsp-cpname { flex: 0 0 72px !important; width: 72px !important; max-width: 72px !important; font-size: 13px !important; } #fsp-card-execution-trace input[data-q] { width: 110px !important; font-size: 13px !important; }';
        fspShadow.appendChild(fspStyle);
        const fspWrap = document.createElement('div');
        fspWrap.innerHTML = '<div id="panel" style="width:1180px;height:760px;overflow:auto;"><div id="pane-ctx-session"><div id="fsp-root" class="fsp-root"><div id="fsp-pbar"></div><input id="fsp-q" type="text"/><div id="fsp-qpop"></div><div id="fsp-grid"></div><div id="fsp-drawer-backdrop"></div><div id="fsp-drawer"></div><div id="fsp-custpop" class="fsp-custpop"></div></div></div></div>';
        fspShadow.appendChild(fspWrap);

        const fspCtrl = window.__AGFullSessionPanel.createFullSessionPanelController({
          getShadowRoot: () => fspShadow,
          getPanelEl: () => fspShadow.getElementById('panel'),
          getHostEl: () => fspHost,
          getLang: () => 'zh-CN',
          isLightTheme: () => false,
          getCore: () => window.AGMeterCore
        });
        fspCtrl.mount();
        const sampleFspPayload = {
          conversationId: 's-focus',
          sessionId: 's-focus',
          route: 's-focus',
          contextUsed: 42000,
          contextBudget: 200000,
          calls: [
            { callId: 'c1', stepIndex: 1, model: 'gemini-3-pro', inputTokens: 20000, cacheReadTokens: 20000, outputTokens: 1200, status: 'done', durationMs: 900 }
          ],
          steps: [
            { stepId: 'st-1', index: 1, toolName: 'read_file', title: 'read_file src/renderer/full-session-panel.js', durationMs: 120, status: 'done' },
            { stepId: 'st-2', index: 2, toolName: 'grep_search', title: 'grep_search renderCustPopover', durationMs: 180, status: 'done' }
          ]
        };
        fspCtrl.renderFullSessionPanel(sampleFspPayload);
        fspCtrl.setFullscreen('execution-trace');

        let origCtxLenInput = null;
        let origAcInput = null;
        let origBaseUrlInput = null;
        let origC04Input = null;
        let origCpNameInput = null;

        function readSelState(el, rootDocOrShadow) {
          const active = rootDocOrShadow?.activeElement || document.activeElement;
          return {
            focused: active === el,
            value: el ? el.value : null,
            start: el ? el.selectionStart : null,
            end: el ? el.selectionEnd : null,
            dir: el ? el.selectionDirection : null,
            scrollLeft: el ? Math.round(el.scrollLeft) : 0
          };
        }

        window.__W56_FOCUS_API__ = {
          prepCompactCtxLen() {
            const toggle = document.querySelector('[data-testid="ag-compact-ctxlen-toggle"]');
            toggle.click();
            const inp = document.querySelector('[data-testid="ag-compact-ctxlen-input"]');
            origCtxLenInput = inp;
            inp.focus();
            inp.value = '256K';
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.setSelectionRange(1, 3, 'backward');
            compactCtrl.render(baseCtx, { ...baseQuota, cooldownRemainSec: 29 }, { force: true });
            compactCtrl.render(baseCtx, { ...baseQuota, cooldownRemainSec: 28 }, { force: true });
            compactCtrl.render(baseCtx, { ...baseQuota, cooldownRemainSec: 27, statusText: '刚刚刷新' }, { force: true });
            const cur = document.querySelector('[data-testid="ag-compact-ctxlen-input"]');
            return {
              sameNode: cur === origCtxLenInput,
              ...readSelState(cur, document)
            };
          },
          readCompactCtxLenAfterKey() {
            const cur = document.querySelector('[data-testid="ag-compact-ctxlen-input"]');
            return readSelState(cur, document);
          },
          prepCompactAutoCompact() {
            const trig = document.querySelector('[data-testid="ag-compact-autocompact-trigger"]');
            trig.click();
            const openCustom = document.querySelector('[data-testid="ag-compact-autocompact-custom-open"]');
            openCustom.click();
            const inp = document.querySelector('[data-testid="ag-compact-autocompact-input"]');
            origAcInput = inp;
            inp.focus();
            inp.value = '180K';
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.setSelectionRange(1, 3, 'backward');
            compactCtrl.render(baseCtx, { ...baseQuota, cooldownRemainSec: 25 }, { force: true });
            const cur = document.querySelector('[data-testid="ag-compact-autocompact-input"]');
            return {
              sameNode: cur === origAcInput,
              ...readSelState(cur, document)
            };
          },
          async prepExtModelsDetectAsync() {
            const detectBtn = extContainer.querySelector('[data-action="detect-models"]');
            detectBtn.click();
            const inp = extContainer.querySelector('input[data-ext-field="base-url"]');
            origBaseUrlInput = inp;
            inp.focus();
            inp.setSelectionRange(40, 66, 'backward');
            inp.scrollLeft = 240;
            const beforeScroll = Math.round(inp.scrollLeft);
            if (typeof resolvePendingDetect === 'function') resolvePendingDetect();
            await new Promise((r) => setTimeout(r, 40));
            const cur = extContainer.querySelector('input[data-ext-field="base-url"]');
            return {
              beforeScroll,
              sameNode: cur === origBaseUrlInput,
              hasDetectBox: Boolean(extContainer.querySelector('.ctx-ext-detect-box')),
              ...readSelState(cur, extShadow)
            };
          },
          readExtBaseUrlAfterKey() {
            const cur = extContainer.querySelector('input[data-ext-field="base-url"]');
            return readSelState(cur, extShadow);
          },
          prepExtModelsForceRender() {
            const inp = extContainer.querySelector('input[data-ext-field="base-url"]');
            inp.focus();
            inp.setSelectionRange(40, 66, 'backward');
            inp.scrollLeft = 240;
            const beforeScroll = Math.round(inp.scrollLeft);
            extCtrl.render({ force: true });
            const cur = extContainer.querySelector('input[data-ext-field="base-url"]');
            return {
              beforeScroll,
              ...readSelState(cur, extShadow)
            };
          },
          prepFspCard04Filter() {
            const inp = fspShadow.querySelector('#fsp-card-execution-trace input[data-q]');
            origC04Input = inp;
            inp.focus();
            inp.value = 'alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa';
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.setSelectionRange(10, 32, 'backward');
            inp.scrollLeft = 120;
            const beforeScroll = Math.round(inp.scrollLeft);
            fspCtrl.refreshI18nAndTheme();
            const cur = fspShadow.querySelector('#fsp-card-execution-trace input[data-q]');
            return {
              beforeScroll,
              ...readSelState(cur, fspShadow)
            };
          },
          readFspCard04AfterKey() {
            const cur = fspShadow.querySelector('#fsp-card-execution-trace input[data-q]');
            return readSelState(cur, fspShadow);
          },
          prepFspCard04TierChange() {
            const inp = fspShadow.querySelector('#fsp-card-execution-trace input[data-q]');
            inp.focus();
            inp.setSelectionRange(10, 32, 'backward');
            inp.scrollLeft = 100;
            const beforeScroll = Math.round(inp.scrollLeft);
            fspCtrl.setFullscreen(null);
            const cur = fspShadow.querySelector('#fsp-card-execution-trace input[data-q]');
            return {
              beforeScroll,
              existsAfterExitFs: Boolean(cur),
              ...(cur ? readSelState(cur, fspShadow) : {})
            };
          },
          prepFspCustPresetName() {
            const custBtn = fspShadow.querySelector('#fsp-pbar .fsp-cbtn');
            custBtn.click();
            const inp = fspShadow.querySelector('#fsp-cpname');
            origCpNameInput = inp;
            inp.focus();
            inp.value = 'WWWWWorkspacePresetAlphaBeta0001';
            inp.setSelectionRange(8, 30, 'backward');
            inp.scrollLeft = 140;
            const beforeScroll = Math.round(inp.scrollLeft);
            fspCtrl.refreshI18nAndTheme();
            const cur = fspShadow.querySelector('#fsp-cpname');
            return {
              beforeScroll,
              sameNode: cur === origCpNameInput,
              ...readSelState(cur, fspShadow)
            };
          },
          readFspCustPresetAfterKey() {
            const cur = fspShadow.querySelector('#fsp-cpname');
            return readSelState(cur, fspShadow);
          }
        };

        window.__W56_READY__ = true;
      } catch (err) {
        window.__W56_BOOT_ERR__ = (err && err.stack) || String(err);
        window.__W56_READY__ = true;
      }
    })();
  </script>
</body>
</html>`;

  const res = await withHeadlessChromium(html, routes, async (cdp) => {
    const cpCtxLen = await cdp.evaluate('window.__W56_FOCUS_API__.prepCompactCtxLen()');
    await dispatchShiftArrowLeft(cdp);
    const cpCtxLenAfterKey = await cdp.evaluate('window.__W56_FOCUS_API__.readCompactCtxLenAfterKey()');

    const cpAc = await cdp.evaluate('window.__W56_FOCUS_API__.prepCompactAutoCompact()');

    const extDetect = await cdp.evaluate('window.__W56_FOCUS_API__.prepExtModelsDetectAsync()');
    await dispatchShiftArrowLeft(cdp);
    const extDetectAfterKey = await cdp.evaluate('window.__W56_FOCUS_API__.readExtBaseUrlAfterKey()');

    const extForce = await cdp.evaluate('window.__W56_FOCUS_API__.prepExtModelsForceRender()');
    await dispatchShiftArrowLeft(cdp);
    const extForceAfterKey = await cdp.evaluate('window.__W56_FOCUS_API__.readExtBaseUrlAfterKey()');

    const fspC04 = await cdp.evaluate('window.__W56_FOCUS_API__.prepFspCard04Filter()');
    await dispatchShiftArrowLeft(cdp);
    const fspC04AfterKey = await cdp.evaluate('window.__W56_FOCUS_API__.readFspCard04AfterKey()');

    const fspC04Tier = await cdp.evaluate('window.__W56_FOCUS_API__.prepFspCard04TierChange()');
    if (fspC04Tier.existsAfterExitFs) {
      await dispatchShiftArrowLeft(cdp);
    }
    const fspC04TierAfterKey = fspC04Tier.existsAfterExitFs
      ? await cdp.evaluate('window.__W56_FOCUS_API__.readFspCard04AfterKey()')
      : null;

    const fspCpName = await cdp.evaluate('window.__W56_FOCUS_API__.prepFspCustPresetName()');
    await dispatchShiftArrowLeft(cdp);
    const fspCpNameAfterKey = await cdp.evaluate('window.__W56_FOCUS_API__.readFspCustPresetAfterKey()');

    return {
      cpCtxLen,
      cpCtxLenAfterKey,
      cpAc,
      extDetect,
      extDetectAfterKey,
      extForce,
      extForceAfterKey,
      fspC04,
      fspC04AfterKey,
      fspC04Tier,
      fspC04TierAfterKey,
      fspCpName,
      fspCpNameAfterKey
    };
  });

  if (res.skipped) {
    t.skip('No local Chromium/Edge executable available');
    return;
  }

  const r = res.result;

  assert.equal(r.cpCtxLen.sameNode, true, 'AC-3.1: ctxlen input must preserve same DOM node across force renders');
  assert.equal(r.cpCtxLen.focused, true, 'AC-3.1: ctxlen input must remain focused');
  assert.equal(r.cpCtxLen.value, '256K', 'AC-3.1: ctxlen raw draft "256K" must be preserved');
  assert.deepEqual([r.cpCtxLen.start, r.cpCtxLen.end, r.cpCtxLen.dir], [1, 3, 'backward']);
  assert.deepEqual([r.cpCtxLenAfterKey.start, r.cpCtxLenAfterKey.end, r.cpCtxLenAfterKey.dir], [0, 3, 'backward']);

  assert.equal(r.cpAc.sameNode, true, 'AC-3.1: autocompact custom input must preserve same DOM node');
  assert.equal(r.cpAc.focused, true);
  assert.equal(r.cpAc.value, '180K');
  assert.deepEqual([r.cpAc.start, r.cpAc.end, r.cpAc.dir], [1, 3, 'backward']);

  assert.equal(r.extDetect.sameNode, true, 'AC-3.2: async detect must patch detect box in-place with sameNode');
  assert.equal(r.extDetect.hasDetectBox, true);
  assert.equal(r.extDetect.focused, true);
  assert.equal(r.extDetect.scrollLeft, r.extDetect.beforeScroll);
  assert.ok(r.extDetect.beforeScroll >= 100, `Expected scrollable base-url input, got scrollLeft=${r.extDetect.beforeScroll}`);
  assert.deepEqual([r.extDetect.start, r.extDetect.end, r.extDetect.dir], [40, 66, 'backward']);
  assert.deepEqual([r.extDetectAfterKey.start, r.extDetectAfterKey.end, r.extDetectAfterKey.dir], [39, 66, 'backward']);

  assert.equal(r.extForce.focused, true, 'AC-3.2: force render must retain focus on base-url');
  assert.equal(r.extForce.scrollLeft, r.extForce.beforeScroll, 'AC-3.2: force render must restore scrollLeft');
  assert.deepEqual([r.extForce.start, r.extForce.end, r.extForce.dir], [40, 66, 'backward']);
  assert.deepEqual([r.extForceAfterKey.start, r.extForceAfterKey.end, r.extForceAfterKey.dir], [39, 66, 'backward']);

  assert.equal(r.fspC04.focused, true, 'AC-3.3: Card 04 input[data-q] must stay focused after refreshI18nAndTheme');
  assert.equal(r.fspC04.scrollLeft, r.fspC04.beforeScroll, 'AC-3.3: Card 04 input[data-q] scrollLeft must be preserved');
  assert.ok(r.fspC04.beforeScroll > 0, `Expected Card 04 input scrollLeft > 0, got ${r.fspC04.beforeScroll}`);
  assert.deepEqual([r.fspC04.start, r.fspC04.end, r.fspC04.dir], [10, 32, 'backward']);
  assert.deepEqual([r.fspC04AfterKey.start, r.fspC04AfterKey.end, r.fspC04AfterKey.dir], [9, 32, 'backward']);

  if (r.fspC04Tier.existsAfterExitFs) {
    assert.equal(r.fspC04Tier.focused, true, 'AC-3.3: Card 04 tier change must keep input[data-q] focused');
    assert.equal(r.fspC04Tier.scrollLeft, r.fspC04Tier.beforeScroll, 'AC-3.3: Card 04 tier change must preserve scrollLeft');
    assert.deepEqual([r.fspC04Tier.start, r.fspC04Tier.end, r.fspC04Tier.dir], [10, 32, 'backward']);
    assert.deepEqual([r.fspC04TierAfterKey.start, r.fspC04TierAfterKey.end, r.fspC04TierAfterKey.dir], [9, 32, 'backward']);
  }

  assert.equal(r.fspCpName.sameNode, true, 'AC-3.3: #fsp-cpname should be preserved in-place');
  assert.equal(r.fspCpName.focused, true, 'AC-3.3: #fsp-cpname must stay focused');
  assert.equal(r.fspCpName.scrollLeft, r.fspCpName.beforeScroll, 'AC-3.3: #fsp-cpname scrollLeft must be preserved');
  assert.ok(r.fspCpName.beforeScroll > 0, `Expected #fsp-cpname scrollLeft > 0, got ${r.fspCpName.beforeScroll}`);
  assert.deepEqual([r.fspCpName.start, r.fspCpName.end, r.fspCpName.dir], [8, 30, 'backward']);
  assert.deepEqual([r.fspCpNameAfterKey.start, r.fspCpNameAfterKey.end, r.fspCpNameAfterKey.dir], [7, 30, 'backward']);
});
