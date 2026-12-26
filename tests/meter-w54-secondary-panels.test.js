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
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const { CdpClient, findBrowserExecutable, waitForPageReady } = require('./host-settings-browser-fixture');

const ROOT = path.resolve(__dirname, '..');
const BATCH_SRC_PATH = path.join(ROOT, 'src', 'renderer', 'session-batch-manager.js');
const AUX_QS_SRC_PATH = path.join(ROOT, 'src', 'renderer', 'aux-quick-switch.js');
const STYLES_CSS_PATH = path.join(ROOT, 'src', 'renderer', 'styles.css');
const COLORS_SRC_PATH = path.join(ROOT, 'src', 'renderer', 'colors.js');
const SELF_TEST_PATH = path.join(ROOT, 'tests', 'meter-w54-secondary-panels.test.js');

const W54_WHITE_LIST_FILES = [
  'src/renderer/session-batch-manager.js',
  'src/renderer/aux-quick-switch.js',
  'tests/meter-w54-secondary-panels.test.js'
];

function scanOrdinaryCommentsLexical(src) {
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

  const scanTemplateChunk = (chunk, startLine) => {
    let pos = 0;
    while (pos < chunk.length) {
      const hIdx = chunk.indexOf(htmlOpen, pos);
      if (hIdx === -1) break;
      const hEnd = chunk.indexOf(htmlClose, hIdx + 4);
      const raw = hEnd >= 0 ? chunk.slice(hIdx, hEnd + 3) : chunk.slice(hIdx, hIdx + 48);
      const nlCount = (chunk.slice(0, hIdx).match(/\n/g) || []).length;
      hits.push({ line: startLine + nlCount, kind: 'template_html', text: raw.slice(0, 80) });
      pos = hEnd >= 0 ? hEnd + 3 : chunk.length;
    }
    pos = 0;
    while (pos < chunk.length) {
      const cIdx = chunk.indexOf(blockOpen, pos);
      if (cIdx === -1) break;
      const cEnd = chunk.indexOf(blockClose, cIdx + 2);
      const raw = cEnd >= 0 ? chunk.slice(cIdx, cEnd + 2) : chunk.slice(cIdx, cIdx + 48);
      const nlCount = (chunk.slice(0, cIdx).match(/\n/g) || []).length;
      hits.push({ line: startLine + nlCount, kind: 'template_css', text: raw.slice(0, 80) });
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
        hits.push({ line, kind: 'line', text: raw.slice(0, 80) });
        i = nl >= 0 ? nl : len;
        continue;
      }
      if (next === STAR) {
        const startLine = line;
        const end = src.indexOf(blockClose, i + 2);
        const raw = end >= 0 ? src.slice(i, end + 2) : src.slice(i);
        hits.push({ line: startLine, kind: 'block', text: raw.slice(0, 80) });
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

function decodePngRgba(buffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(buffer.length > 33 && buffer.subarray(0, 8).equals(sig), 'Expected valid PNG signature');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  while (pos + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (type === 'IHDR') {
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }
  assert.equal(bitDepth, 8, 'Expected 8-bit PNG screenshot');
  const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : 0);
  assert.ok(bpp === 3 || bpp === 4, `Unsupported PNG colorType=${colorType}`);
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * 4);
  const prevRow = Buffer.alloc(stride);
  const curRow = Buffer.alloc(stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  let inOffset = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[inOffset++];
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[inOffset++];
      const left = x >= bpp ? curRow[x - bpp] : 0;
      const up = prevRow[x];
      const upLeft = x >= bpp ? prevRow[x - bpp] : 0;
      let val = raw;
      if (filter === 1) val = (raw + left) & 255;
      else if (filter === 2) val = (raw + up) & 255;
      else if (filter === 3) val = (raw + ((left + up) >> 1)) & 255;
      else if (filter === 4) val = (raw + paeth(left, up, upLeft)) & 255;
      curRow[x] = val;
    }
    for (let px = 0; px < width; px += 1) {
      const srcIdx = px * bpp;
      const dstIdx = (y * width + px) * 4;
      out[dstIdx] = curRow[srcIdx];
      out[dstIdx + 1] = curRow[srcIdx + 1];
      out[dstIdx + 2] = curRow[srcIdx + 2];
      out[dstIdx + 3] = bpp === 4 ? curRow[srcIdx + 3] : 255;
    }
    curRow.copy(prevRow);
  }
  return { width, height, data: out };
}

function samplePngRgb(png, x, y) {
  const cx = Math.max(0, Math.min(png.width - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(png.height - 1, Math.round(y)));
  const idx = (cy * png.width + cx) * 4;
  return {
    r: png.data[idx],
    g: png.data[idx + 1],
    b: png.data[idx + 2],
    a: png.data[idx + 3] / 255
  };
}

function parseRgbCss(raw) {
  const m = String(raw || '').trim().match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4])
  };
}

function compositeOver(fg, bg) {
  const a = Math.max(0, Math.min(1, fg.a));
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1
  };
}

function srgbRelativeLuminance(rgb) {
  const linearize = (ch) => {
    const s = Math.max(0, Math.min(255, ch)) / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b);
}

function computeWcagContrast(fgRgb, bgRgb) {
  const effFg = fgRgb.a < 1 ? compositeOver(fgRgb, bgRgb) : fgRgb;
  const l1 = srgbRelativeLuminance(effFg);
  const l2 = srgbRelativeLuminance(bgRgb);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function loadThemeSurfaceEngine() {
  const src = fs.readFileSync(COLORS_SRC_PATH, 'utf8');
  const start = src.indexOf('const _COLOR_LRU_MISS = Symbol');
  const end = src.indexOf('function _finalizeSurfaceTokens(', start);
  const lumStart = src.indexOf('function computeSrgbRelativeLuminance(');
  const lumEnd = src.indexOf('function computeAccentContrastTokens(', lumStart);
  assert.ok(start > 0 && end > start, 'Expected surface token solver section in colors.js');
  assert.ok(lumStart > 0 && lumEnd > lumStart, 'Expected contrast ratio section in colors.js');
  const snippet = `${src.slice(start, end)}\n${src.slice(lumStart, lumEnd)}`;
  const fn = new Function(
    'normalizeThemeBorder',
    'isStockHostSurface',
    `${snippet}
    return {
      normalizeHex,
      prefersDarkPanelInk,
      computeContrastRatio,
      computeSurfaceTokens: _computeHostThemeSurfaceTokensUncached
    };`
  );
  return fn(
    (v) => (typeof v === 'string' && v.trim() ? v.trim() : null),
    (bg) => bg === '#181818' || bg === '#ffffff'
  );
}

async function withHeadlessChromium(routes, runFn, opts = {}) {
  const browserPath = resolveBrowserPath();
  assert.ok(browserPath, 'Expected local Chrome/Edge executable for real Chromium E2E');

  const width = opts.width || 1280;
  const height = opts.height || 800;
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

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w54-chromium-'));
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
      deviceScaleFactor: 1,
      mobile: false
    });
    const versionInfo = await cdp.send('Browser.getVersion');
    await waitForPageReady(cdp, opts.readyExpr || 'document.readyState === "complete"', 12000);

    return await runFn({
      cdp,
      baseUrl,
      browserVersion: versionInfo?.product || 'unknown',
      evaluate: (expr) => cdp.evaluate(expr),
      mouseMove: (x, y) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }),
      mouseClick: async (x, y, modifiers = 0) => {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers, button: 'none', buttons: 0 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, modifiers, button: 'left', buttons: 1, clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, modifiers, button: 'left', buttons: 0, clickCount: 1 });
      },
      mouseDown: (x, y, modifiers = 0) => cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, modifiers, button: 'left', buttons: 1, clickCount: 1 }),
      mouseUp: (x, y, modifiers = 0) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, modifiers, button: 'left', buttons: 0, clickCount: 1 }),
      pressKey: async (key, code, keyCode, modifiers = 0) => {
        const text = key === 'Enter' ? '\r' : (key === ' ' ? ' ' : undefined);
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key,
          code,
          modifiers,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
          ...(text ? { text, unmodifiedText: text } : {})
        });
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          code,
          modifiers,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode
        });
      },
      screenshotPng: async () => {
        const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
        return decodePngRgba(Buffer.from(res.data, 'base64'));
      }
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

test('W54-01: 全部修改与新建 JS 文件（含模板字符串内嵌 CSS/HTML）词法级 0 普通注释硬断言', () => {
  for (const relPath of W54_WHITE_LIST_FILES) {
    const absPath = path.join(ROOT, relPath);
    const src = fs.readFileSync(absPath, 'utf8');
    const hits = scanOrdinaryCommentsLexical(src);
    assert.deepEqual(
      hits,
      [],
      `${relPath} 存在普通注释: ${hits.slice(0, 5).map((h) => `L${h.line}[${h.kind}] ${h.text}`).join(' | ')}`
    );
  }
});

test('W54-02: 修复 1 真实无头 Chromium 验收 — 会话行移除再插回零穿透、全交互覆盖与 1501 行上限闭环', { timeout: 60000 }, async () => {
  const batchSrc = fs.readFileSync(BATCH_SRC_PATH, 'utf8');
  const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W54 Fix 1 Session Row Rebind & Cap E2E</title>
<style>
  :root {
    --background: #18181c;
    --foreground: #ececef;
    --muted-foreground: #a1a1aa;
    --border: rgba(255, 255, 255, 0.14);
    --primary: #3274f6;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 1280px;
    height: 800px;
    background: #18181c;
    color: #ececef;
    font-family: system-ui, sans-serif;
    display: flex;
  }
  aside[data-testid="left-sidebar"] {
    width: 300px;
    height: 800px;
    overflow-y: auto;
    border-right: 1px solid rgba(255, 255, 255, 0.12);
    padding: 8px;
  }
  [data-testid="conversation-list-sidebar"] {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  button[data-testid="conversation-row-sidebar"] {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    height: 30px;
    padding: 0 8px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.03);
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .row-left {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    flex: 1 1 auto;
  }
  .agy-row-actions {
    display: inline-flex;
    align-items: center;
    margin-left: 6px;
  }
  .row-menu-btn {
    width: 20px;
    height: 20px;
    border: 0;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.08);
    color: inherit;
    cursor: pointer;
  }
  main[data-testid="conversation-view"] {
    flex: 1 1 auto;
    height: 800px;
    padding: 16px;
  }
</style>
</head>
<body>
  <aside data-testid="left-sidebar">
    <div id="sidebar-list" data-testid="conversation-list-sidebar"></div>
  </aside>
  <main data-testid="conversation-view">Main Conversation View</main>
  <script src="/session-batch-manager.js"></script>
</body>
</html>`;

  const result = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/session-batch-manager.js': { contentType: 'application/javascript; charset=utf-8', body: batchSrc }
    },
    async ({ evaluate, mouseClick, pressKey, browserVersion }) => {
      const setupOk = await evaluate(`(() => {
        window.__hostClicks = 0;
        window.__actionClicks = 0;
        const sidebar = document.getElementById('sidebar-list');
        sidebar.addEventListener('click', (ev) => {
          if (ev.target && ev.target.closest && ev.target.closest('.agy-row-actions')) return;
          window.__hostClicks += 1;
        });

        window.__makeRow = (id, label) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.setAttribute('data-testid', 'conversation-row-sidebar');
          btn.setAttribute('data-cascade-id', id);
          const left = document.createElement('span');
          left.className = 'row-left';
          const title = document.createElement('span');
          title.className = 'truncate';
          title.textContent = label || ('Session ' + id);
          left.appendChild(title);
          const actions = document.createElement('span');
          actions.className = 'agy-row-actions';
          const menuBtn = document.createElement('span');
          menuBtn.className = 'row-menu-btn';
          menuBtn.setAttribute('role', 'button');
          menuBtn.textContent = '...';
          menuBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            window.__actionClicks += 1;
          });
          actions.appendChild(menuBtn);
          btn.appendChild(left);
          btn.appendChild(actions);
          return btn;
        };

        window.__rows = {
          s1: window.__makeRow('s1', 'Alpha One'),
          s2: window.__makeRow('s2', 'Beta Two'),
          s3: window.__makeRow('s3', 'Gamma Three')
        };
        sidebar.appendChild(window.__rows.s1);
        sidebar.appendChild(window.__rows.s2);
        sidebar.appendChild(window.__rows.s3);

        window.__ctrl = window.AGSessionBatchManager.createSessionBatchController({
          document,
          window,
          lang: 'zh-CN',
          theme: 'dark'
        });
        window.__ctrl.start();
        window.__ctrl.enterSelectionMode();
        return {
          rowHandlerCount: window.__ctrl.getStats().rowHandlerCount,
          selectionMode: window.__ctrl.isSelectionMode()
        };
      })()`);

      assert.equal(setupOk.rowHandlerCount, 3);
      assert.equal(setupOk.selectionMode, true);

      const getRectCenter = async (expr) => evaluate(`(() => {
        const el = (${expr});
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);

      const s1TitlePt = await getRectCenter('window.__rows.s1.querySelector(".truncate")');
      await mouseClick(s1TitlePt.x, s1TitlePt.y, 8);
      const afterInitShift = await evaluate(`({
        selected: window.__ctrl.getSelectedIds(),
        hostClicks: window.__hostClicks
      })`);
      assert.deepEqual(afterInitShift.selected, ['s1']);
      assert.equal(afterInitShift.hostClicks, 0);

      await evaluate('window.__rows.s1.focus()');
      await pressKey('Enter', 'Enter', 13, 0);
      const afterInitEnter = await evaluate(`({
        selected: window.__ctrl.getSelectedIds(),
        hostClicks: window.__hostClicks
      })`);
      assert.deepEqual(afterInitEnter.selected, []);
      assert.equal(afterInitEnter.hostClicks, 0);

      await evaluate('window.__ctrl.selectSession("s2"); window.__rows.s2.remove();');
      const afterS2Detach = await evaluate(`new Promise((resolve) => {
        const start = Date.now();
        const poll = () => {
          const stats = window.__ctrl.getStats();
          if (stats.rowHandlerCount === 2 || Date.now() - start > 1500) {
            return resolve({
              rowHandlerCount: stats.rowHandlerCount,
              selected: window.__ctrl.getSelectedIds(),
              detachedBoundAttr: window.__rows.s2.getAttribute('data-ag-batch-row-bound'),
              detachedCbCount: window.__rows.s2.querySelectorAll('[data-ag-batch-checkbox="true"]').length,
              detachedSelectedAttr: window.__rows.s2.getAttribute('data-ag-batch-selected')
            });
          }
          setTimeout(poll, 30);
        };
        poll();
      })`);
      assert.equal(afterS2Detach.rowHandlerCount, 2, '离树后真实 MutationObserver 必须及时回收 s2 处理器');
      assert.deepEqual(afterS2Detach.selected, ['s2'], '离树不得误删跨筛选 selectedIds 中的 s2');
      assert.equal(afterS2Detach.detachedBoundAttr, null, '离树必须清除 data-ag-batch-row-bound');
      assert.equal(afterS2Detach.detachedCbCount, 0, '离树必须清除注入的复选框');
      assert.equal(afterS2Detach.detachedSelectedAttr, null, '离树必须清除 data-ag-batch-selected');

      await evaluate('document.getElementById("sidebar-list").insertBefore(window.__rows.s2, window.__rows.s3);');
      const afterS2Reattach = await evaluate(`new Promise((resolve) => {
        const start = Date.now();
        const poll = () => {
          const stats = window.__ctrl.getStats();
          if (stats.rowHandlerCount === 3 || Date.now() - start > 1500) {
            return resolve({
              rowHandlerCount: stats.rowHandlerCount,
              selected: window.__ctrl.getSelectedIds(),
              reattachedSelectedAttr: window.__rows.s2.getAttribute('data-ag-batch-selected')
            });
          }
          setTimeout(poll, 30);
        };
        poll();
      })`);
      assert.equal(afterS2Reattach.rowHandlerCount, 3);
      assert.deepEqual(afterS2Reattach.selected, ['s2']);
      assert.equal(afterS2Reattach.reattachedSelectedAttr, 'true');

      await evaluate('window.__ctrl.clearSelection(); window.__rows.s1.remove();');
      const afterS1Detach = await evaluate(`new Promise((resolve) => {
        const start = Date.now();
        const poll = () => {
          const stats = window.__ctrl.getStats();
          if (stats.rowHandlerCount === 2 || Date.now() - start > 1500) {
            return resolve({
              rowHandlerCount: stats.rowHandlerCount,
              boundAttr: window.__rows.s1.getAttribute('data-ag-batch-row-bound'),
              cbCount: window.__rows.s1.querySelectorAll('[data-ag-batch-checkbox="true"]').length
            });
          }
          setTimeout(poll, 30);
        };
        poll();
      })`);
      assert.equal(afterS1Detach.rowHandlerCount, 2);
      assert.equal(afterS1Detach.boundAttr, null);
      assert.equal(afterS1Detach.cbCount, 0);

      await evaluate('document.getElementById("sidebar-list").insertBefore(window.__rows.s1, window.__rows.s2);');
      const afterS1Reattach = await evaluate(`new Promise((resolve) => {
        const start = Date.now();
        const poll = () => {
          const stats = window.__ctrl.getStats();
          if (stats.rowHandlerCount === 3 || Date.now() - start > 1500) {
            return resolve({
              rowHandlerCount: stats.rowHandlerCount,
              boundAttr: window.__rows.s1.getAttribute('data-ag-batch-row-bound'),
              cbCount: window.__rows.s1.querySelectorAll('[data-ag-batch-checkbox="true"]').length
            });
          }
          setTimeout(poll, 30);
        };
        poll();
      })`);
      assert.equal(afterS1Reattach.rowHandlerCount, 3);
      assert.equal(afterS1Reattach.boundAttr, 'true');
      assert.equal(afterS1Reattach.cbCount, 1);

      const s1TitlePt2 = await getRectCenter('window.__rows.s1.querySelector(".truncate")');
      await mouseClick(s1TitlePt2.x, s1TitlePt2.y, 8);
      const afterReattachShift = await evaluate(`({
        selected: window.__ctrl.getSelectedIds(),
        hostClicks: window.__hostClicks
      })`);
      assert.deepEqual(afterReattachShift.selected, ['s1'], '重挂同一节点后 Shift+Click 必须选中 s1');
      assert.equal(afterReattachShift.hostClicks, 0, '重挂后 Shift+Click 宿主计数必须保持 0');

      await evaluate('window.__rows.s1.focus()');
      await pressKey('Enter', 'Enter', 13, 0);
      const afterReattachEnter = await evaluate(`({
        selected: window.__ctrl.getSelectedIds(),
        hostClicks: window.__hostClicks
      })`);
      assert.deepEqual(afterReattachEnter.selected, [], '重挂同一节点后 Enter 必须精确取消选中 s1');
      assert.equal(afterReattachEnter.hostClicks, 0, '重挂后 Enter 宿主计数必须保持 0');

      await mouseClick(s1TitlePt2.x, s1TitlePt2.y, 0);
      const afterPlainClick = await evaluate(`({
        selected: window.__ctrl.getSelectedIds(),
        hostClicks: window.__hostClicks
      })`);
      assert.deepEqual(afterPlainClick.selected, ['s1'], '重挂后普通鼠标单击必须选中 s1');
      assert.equal(afterPlainClick.hostClicks, 0);

      const s1CbPt = await getRectCenter('window.__rows.s1.querySelector("[data-ag-batch-checkbox]")');
      await mouseClick(s1CbPt.x, s1CbPt.y, 0);
      const afterCbClick = await evaluate(`({
        selected: window.__ctrl.getSelectedIds(),
        hostClicks: window.__hostClicks
      })`);
      assert.deepEqual(afterCbClick.selected, [], '复选框单击必须精确切换一次');
      assert.equal(afterCbClick.hostClicks, 0);

      const s1MenuPt = await getRectCenter('window.__rows.s1.querySelector(".row-menu-btn")');
      await mouseClick(s1MenuPt.x, s1MenuPt.y, 0);
      const afterMenuClick = await evaluate(`({
        selected: window.__ctrl.getSelectedIds(),
        actionClicks: window.__actionClicks,
        hostClicks: window.__hostClicks
      })`);
      assert.deepEqual(afterMenuClick.selected, []);
      assert.equal(afterMenuClick.actionClicks, 1, '行操作菜单必须正常响应');
      assert.equal(afterMenuClick.hostClicks, 0);

      await mouseClick(s1TitlePt2.x, s1TitlePt2.y, 0);
      const s3TitlePt = await getRectCenter('window.__rows.s3.querySelector(".truncate")');
      await mouseClick(s3TitlePt.x, s3TitlePt.y, 8);
      const afterShiftRange = await evaluate(`({
        selected: window.__ctrl.getSelectedIds(),
        hostClicks: window.__hostClicks
      })`);
      assert.deepEqual(afterShiftRange.selected, ['s1', 's2', 's3'], '跨三行 Shift 范围选择必须全选 s1..s3');
      assert.equal(afterShiftRange.hostClicks, 0);

      await evaluate('window.__ctrl.clearSelection(); window.__rows.s1.setAttribute("data-cascade-id", "s1-renamed"); window.__ctrl.sync();');
      await mouseClick(s1TitlePt2.x, s1TitlePt2.y, 8);
      const afterIdSwitch = await evaluate(`({
        selected: window.__ctrl.getSelectedIds(),
        hostClicks: window.__hostClicks
      })`);
      assert.deepEqual(afterIdSwitch.selected, ['s1-renamed'], '切换行 ID 后必须动态读取新 ID');
      assert.equal(afterIdSwitch.hostClicks, 0);

      const entryToggleRes = await evaluate(`(() => {
        window.__ctrl.setEntryVisible(false);
        const offStats = {
          rowHandlerCount: window.__ctrl.getStats().rowHandlerCount,
          boundCount: document.querySelectorAll('[data-ag-batch-row-bound]').length,
          cbCount: document.querySelectorAll('[data-ag-batch-checkbox]').length,
          selectedAttrCount: document.querySelectorAll('[data-ag-batch-selected]').length
        };
        window.__ctrl.setEntryVisible(true);
        window.__ctrl.enterSelectionMode();
        const onStats = {
          rowHandlerCount: window.__ctrl.getStats().rowHandlerCount,
          boundCount: document.querySelectorAll('[data-ag-batch-row-bound]').length,
          cbCount: document.querySelectorAll('[data-ag-batch-checkbox]').length
        };
        return { offStats, onStats };
      })()`);
      assert.equal(entryToggleRes.offStats.rowHandlerCount, 0);
      assert.equal(entryToggleRes.offStats.boundCount, 0);
      assert.equal(entryToggleRes.offStats.cbCount, 0);
      assert.equal(entryToggleRes.offStats.selectedAttrCount, 0);
      assert.equal(entryToggleRes.onStats.rowHandlerCount, 3);
      assert.equal(entryToggleRes.onStats.boundCount, 3);
      assert.equal(entryToggleRes.onStats.cbCount, 3);

      const afterReenableShift = await (async () => {
        const pt = await getRectCenter('window.__rows.s1.querySelector(".truncate")');
        await mouseClick(pt.x, pt.y, 8);
        return evaluate('({ selected: window.__ctrl.getSelectedIds(), hostClicks: window.__hostClicks })');
      })();
      assert.deepEqual(afterReenableShift.selected, ['s1-renamed']);
      assert.equal(afterReenableShift.hostClicks, 0);

      const loop100 = await evaluate(`(() => {
        window.__ctrl.clearSelection();
        const sidebar = document.getElementById('sidebar-list');
        const row = window.__rows.s1;
        row.setAttribute('data-cascade-id', 's1');
        window.__ctrl.sync();
        let mismatch = 0;
        for (let i = 0; i < 100; i += 1) {
          row.remove();
          window.__ctrl.sync();
          sidebar.insertBefore(row, window.__rows.s2);
          window.__ctrl.sync();
          const beforeHas = window.__ctrl.getSelectedIds().includes('s1');
          row.click();
          const afterHas = window.__ctrl.getSelectedIds().includes('s1');
          if (beforeHas === afterHas) mismatch += 1;
        }
        return {
          mismatch,
          hostClicks: window.__hostClicks,
          rowHandlerCount: window.__ctrl.getStats().rowHandlerCount
        };
      })()`);
      assert.equal(loop100.mismatch, 0, '100 轮移除再插回原生 row.click() 必须每轮均精确切换');
      assert.equal(loop100.hostClicks, 0, '100 轮移除再插回宿主点击计数必须严格为 0');
      assert.equal(loop100.rowHandlerCount, 3);

      const capSetup = await evaluate(`(() => {
        window.__ctrl.clearSelection();
        const sidebar = document.getElementById('sidebar-list');
        sidebar.innerHTML = '';
        window.__ctrl.sync();
        const frag = document.createDocumentFragment();
        const rows = [];
        for (let i = 1; i <= 1501; i += 1) {
          const r = window.__makeRow('cap-' + i, 'Cap Row ' + i);
          rows.push(r);
          frag.appendChild(r);
        }
        sidebar.appendChild(frag);
        window.__capRows = rows;
        const counts = [];
        for (let round = 0; round < 3; round += 1) {
          window.__ctrl.sync();
          counts.push(window.__ctrl.getStats().rowHandlerCount);
        }
        return {
          counts,
          firstBound: rows[0].getAttribute('data-ag-batch-row-bound'),
          lastBound: rows[1500].getAttribute('data-ag-batch-row-bound'),
          lastCbCount: rows[1500].querySelectorAll('[data-ag-batch-checkbox="true"]').length
        };
      })()`);
      assert.deepEqual(capSetup.counts, [1500, 1500, 1500], '1501 行连续同步每轮处理器数必须严格保持 1500');
      assert.equal(capSetup.firstBound, 'true', '第 1 行不得被上限逐出');
      assert.equal(capSetup.lastBound, null, '超限第 1501 行走文档捕获兜底，不占行级监听配额');
      assert.equal(capSetup.lastCbCount, 1, '超限第 1501 行在批量模式下应挂载复选框');

      const firstTitlePt = await getRectCenter('window.__capRows[0].querySelector(".truncate")');
      await mouseClick(firstTitlePt.x, firstTitlePt.y, 8);
      const afterCapFirst = await evaluate('({ selected: window.__ctrl.getSelectedIds(), hostClicks: window.__hostClicks })');
      assert.deepEqual(afterCapFirst.selected, ['cap-1'], '1501 行上限下首行 Shift+Click 必须生效');
      assert.equal(afterCapFirst.hostClicks, 0);

      const lastTitlePt = await getRectCenter('window.__capRows[1500].querySelector(".truncate")');
      await mouseClick(lastTitlePt.x, lastTitlePt.y, 8);
      const afterCapLastShift = await evaluate('({ hasLast: window.__ctrl.getSelectedIds().includes("cap-1501"), hostClicks: window.__hostClicks })');
      assert.equal(afterCapLastShift.hasLast, true, '1501 行上限下末行 Shift+Click 必须由文档捕获兜底生效');
      assert.equal(afterCapLastShift.hostClicks, 0);

      await evaluate('window.__ctrl.clearSelection();');
      const lastTitlePt2 = await getRectCenter('window.__capRows[1500].querySelector(".truncate")');
      await mouseClick(lastTitlePt2.x, lastTitlePt2.y, 0);
      const afterCapLastMouse = await evaluate('({ selected: window.__ctrl.getSelectedIds(), hostClicks: window.__hostClicks })');
      assert.deepEqual(afterCapLastMouse.selected, ['cap-1501'], '1501 行末行普通单击不得重复触发');
      assert.equal(afterCapLastMouse.hostClicks, 0);

      await evaluate('window.__capRows[1500].focus()');
      await pressKey('Enter', 'Enter', 13, 0);
      const afterCapLastEnter = await evaluate('({ selected: window.__ctrl.getSelectedIds(), hostClicks: window.__hostClicks })');
      assert.deepEqual(afterCapLastEnter.selected, [], '1501 行末行键盘 Enter 必须精确取消选中');
      assert.equal(afterCapLastEnter.hostClicks, 0);

      const lastCbPt = await getRectCenter('window.__capRows[1500].querySelector("[data-ag-batch-checkbox]")');
      await mouseClick(lastCbPt.x, lastCbPt.y, 0);
      const afterCapLastCb = await evaluate('({ selected: window.__ctrl.getSelectedIds(), hostClicks: window.__hostClicks })');
      assert.deepEqual(afterCapLastCb.selected, ['cap-1501'], '1501 行末行复选框点击必须精确切换一次');
      assert.equal(afterCapLastCb.hostClicks, 0);

      const lastMenuPt = await getRectCenter('window.__capRows[1500].querySelector(".row-menu-btn")');
      await mouseClick(lastMenuPt.x, lastMenuPt.y, 0);
      const afterCapLastMenu = await evaluate('({ actionClicks: window.__actionClicks, selected: window.__ctrl.getSelectedIds(), hostClicks: window.__hostClicks })');
      assert.equal(afterCapLastMenu.actionClicks, 2, '1501 行末行操作菜单必须正常响应');
      assert.deepEqual(afterCapLastMenu.selected, ['cap-1501']);
      assert.equal(afterCapLastMenu.hostClicks, 0);

      const afterCapNativeClick = await evaluate(`(() => {
        window.__capRows[1500].click();
        return {
          selected: window.__ctrl.getSelectedIds(),
          hostClicks: window.__hostClicks
        };
      })()`);
      assert.deepEqual(afterCapNativeClick.selected, [], '1501 行末行原生 row.click() 必须精确切换且零穿透');
      assert.equal(afterCapNativeClick.hostClicks, 0);

      const afterExitAndDispose = await evaluate(`(() => {
        window.__ctrl.exitSelectionMode();
        const afterExitLastCb = window.__capRows[1500].querySelectorAll('[data-ag-batch-checkbox="true"]').length;
        window.__ctrl.dispose();
        return {
          afterExitLastCb,
          boundCount: document.querySelectorAll('[data-ag-batch-row-bound]').length,
          cbCount: document.querySelectorAll('[data-ag-batch-checkbox]').length,
          selectedAttrCount: document.querySelectorAll('[data-ag-batch-selected]').length,
          rowHandlerCount: window.__ctrl.getStats().rowHandlerCount
        };
      })()`);
      assert.equal(afterExitAndDispose.afterExitLastCb, 0, '退出批量模式后未登记超限行的复选框必须清理为 0');
      assert.equal(afterExitAndDispose.boundCount, 0, '销毁后全树绑定标记必须为 0');
      assert.equal(afterExitAndDispose.cbCount, 0, '销毁后全树复选框必须为 0');
      assert.equal(afterExitAndDispose.selectedAttrCount, 0, '销毁后全树选中属性必须为 0');
      assert.equal(afterExitAndDispose.rowHandlerCount, 0);

      return { browserVersion };
    },
    { readyExpr: 'document.readyState === "complete" && Boolean(window.AGSessionBatchManager)' }
  );

  assert.ok(result.browserVersion, 'Expected Chromium version metadata');
});

test('W54-03: 修复 2 真实无头 Chromium 验收 — 6 种宿主×自定义面板组合常态/悬停/按下/选中真实像素合成 WCAG 对比度 >= 4.5', { timeout: 60000 }, async () => {
  const auxQsSrc = fs.readFileSync(AUX_QS_SRC_PATH, 'utf8');
  const stylesCss = fs.readFileSync(STYLES_CSS_PATH, 'utf8');
  const engine = loadThemeSurfaceEngine();

  const combinations = [
    { id: 'dark+none', hostTheme: 'dark', customBg: '', rawHostBg: '#181818', fgInput: '#ececef' },
    { id: 'dark+#ffffff', hostTheme: 'dark', customBg: '#ffffff', rawHostBg: '#181818', fgInput: '#ececef' },
    { id: 'dark+#18181c', hostTheme: 'dark', customBg: '#18181c', rawHostBg: '#181818', fgInput: '#ececef' },
    { id: 'light+none', hostTheme: 'light', customBg: '', rawHostBg: '#ffffff', fgInput: '#18181b' },
    { id: 'light+#ffffff', hostTheme: 'light', customBg: '#ffffff', rawHostBg: '#ffffff', fgInput: '#18181b' },
    { id: 'light+#18181c', hostTheme: 'light', customBg: '#18181c', rawHostBg: '#ffffff', fgInput: '#18181b' }
  ].map((spec) => {
    const effectiveBg = spec.customBg || spec.rawHostBg;
    const panelTone = spec.customBg ? (engine.prefersDarkPanelInk(spec.customBg) ? 'light' : 'dark') : '';
    const tokens = engine.computeSurfaceTokens({
      rawHostBg: spec.rawHostBg,
      customPanelBg: spec.customBg,
      effectiveBg,
      fgInput: spec.fgInput,
      cardInput: '',
      borderInput: null,
      seedBgMatchesRaw: false,
      hasSeedPanelSurface: false
    });
    return { ...spec, panelTone, tokens };
  });

  const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W54 Fix 2 Aux Quick Switch Cross Polarity E2E</title>
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 1280px;
    height: 800px;
    background: #181818;
    font-family: system-ui, sans-serif;
  }
  #ag-context-meter {
    display: block;
    width: 640px;
    height: 80px;
    margin: 24px;
  }
  #plain-dom-nested-panel {
    margin: 24px;
    width: 640px;
    padding: 12px;
    background: #18181c;
    color: #ececef;
    border-radius: 8px;
  }
</style>
</head>
<body>
  <div id="ag-context-meter" data-theme="dark"></div>
  <div id="plain-dom-nested-panel" data-panel-tone="dark">
    <div id="plain-dom-aux-bar" class="dock-aux-context-bar" style="background:#18181c;padding:6px;"></div>
  </div>
  <script src="/aux-quick-switch.js"></script>
</body>
</html>`;

  const sampledRecords = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/aux-quick-switch.js': { contentType: 'application/javascript; charset=utf-8', body: auxQsSrc },
      '/styles.css': { contentType: 'text/css; charset=utf-8', body: stylesCss }
    },
    async ({ evaluate, mouseMove, mouseDown, mouseUp, mouseClick, screenshotPng, browserVersion }) => {
      await evaluate(`(async () => {
        const cssText = await (await fetch('/styles.css')).text();
        const host = document.getElementById('ag-context-meter');
        const sr = host.attachShadow({ mode: 'open' });
        const st = document.createElement('style');
        st.textContent = cssText;
        sr.appendChild(st);
        const bar = document.createElement('div');
        bar.id = 'dock-aux-context-bar';
        bar.className = 'dock-aux-context-bar';
        bar.style.width = '640px';
        bar.style.padding = '8px 12px';
        sr.appendChild(bar);

        window.__layoutCalls = [];
        window.__qsCtrl = window.AGAuxQuickSwitch.createAuxQuickSwitchController({
          document,
          window,
          lang: 'zh-CN',
          initialLayoutMode: 'tab',
          availableWidth: 1200,
          canSwap: true,
          onLayoutModeChange: (mode) => {
            window.__layoutCalls.push(mode);
          }
        });
        window.__qsCtrl.mount(bar, sr);

        window.__plainQsCtrl = window.AGAuxQuickSwitch.createAuxQuickSwitchController({
          document,
          window,
          lang: 'zh-CN',
          initialLayoutMode: 'tab',
          availableWidth: 1200,
          canSwap: true
        });
        window.__plainQsCtrl.mount(document.getElementById('plain-dom-aux-bar'), document);

        window.__applyThemeCombo = (combo, useEngineVars) => {
          document.documentElement.setAttribute('data-theme', combo.hostTheme);
          document.documentElement.style.setProperty('--background', combo.hostTheme === 'light' ? '#ffffff' : '#181818');
          document.documentElement.style.setProperty('--foreground', combo.hostTheme === 'light' ? '#18181b' : '#ececef');
          host.setAttribute('data-theme', combo.hostTheme);
          if (combo.panelTone) host.setAttribute('data-panel-tone', combo.panelTone);
          else host.removeAttribute('data-panel-tone');

          const clearKeys = [
            '--ag-custom-panel-bg',
            '--ag-host-bg',
            '--ag-host-fg',
            '--ag-host-fg-secondary',
            '--ag-host-fg-muted',
            '--ag-host-surface-elevated',
            '--ag-panel-elevated',
            '--ag-host-border',
            '--ag-host-control-border'
          ];
          for (const k of clearKeys) {
            host.style.removeProperty(k);
            document.documentElement.style.removeProperty(k);
          }
          if (combo.customBg) {
            host.style.setProperty('--ag-custom-panel-bg', combo.customBg);
            document.documentElement.style.setProperty('--ag-custom-panel-bg', combo.customBg);
          }
          if (useEngineVars && combo.tokens) {
            const vars = {
              '--ag-host-bg': combo.tokens.rawHostBg,
              '--ag-host-fg': combo.tokens.fg,
              '--ag-host-fg-secondary': combo.tokens.secondary,
              '--ag-host-fg-muted': combo.tokens.muted,
              '--ag-host-surface-elevated': combo.tokens.elevated,
              '--ag-panel-elevated': combo.tokens.panelElevated,
              '--ag-host-border': combo.tokens.border,
              '--ag-host-control-border': combo.tokens.controlBorder
            };
            for (const [k, v] of Object.entries(vars)) {
              if (v) {
                host.style.setProperty(k, v);
                document.documentElement.style.setProperty(k, v);
              }
            }
          }
        };
      })()`);

      const records = [];

      const sampleButtonState = async (comboId, modeLabel, btnId, stateName, useEngineVars, isShadow = true) => {
        const box = await evaluate(`(() => {
          const btn = ${isShadow
            ? `document.getElementById('ag-context-meter').shadowRoot.getElementById(${JSON.stringify(btnId)})`
            : `document.getElementById('plain-dom-aux-bar').querySelector('#' + ${JSON.stringify(btnId)})`};
          if (!btn || btn.hidden || btn.disabled) return null;
          const r = btn.getBoundingClientRect();
          const cs = getComputedStyle(btn);
          return {
            left: r.left,
            top: r.top,
            width: r.width,
            height: r.height,
            color: cs.color,
            opacity: parseFloat(cs.opacity || '1')
          };
        })()`);
        assert.ok(box && box.width > 10 && box.height > 10, `${comboId}/${btnId} must be visible & enabled`);

        if (stateName === 'default') {
          await mouseMove(4, 4);
        } else if (stateName === 'hover') {
          await mouseMove(box.left + box.width / 2, box.top + box.height / 2);
        } else if (stateName === 'active') {
          await mouseMove(box.left + box.width / 2, box.top + box.height / 2);
          await mouseDown(box.left + box.width / 2, box.top + box.height / 2, 0);
        }
        await delay(180);

        const liveStyle = await evaluate(`(() => {
          const btn = ${isShadow
            ? `document.getElementById('ag-context-meter').shadowRoot.getElementById(${JSON.stringify(btnId)})`
            : `document.getElementById('plain-dom-aux-bar').querySelector('#' + ${JSON.stringify(btnId)})`};
          const cs = getComputedStyle(btn);
          return {
            color: cs.color,
            opacity: parseFloat(cs.opacity || '1')
          };
        })()`);

        const png = await screenshotPng();
        if (stateName === 'active') {
          await mouseMove(4, 4);
          await mouseUp(4, 4, 0);
          await delay(60);
        }

        const sampleX = box.left + 4;
        const sampleY = box.top + 10;
        const bgRgb = samplePngRgb(png, sampleX, sampleY);
        const fgRaw = parseRgbCss(liveStyle.color);
        assert.ok(fgRaw, `Expected parseable fg color for ${comboId}/${btnId}/${stateName}, got ${liveStyle.color}`);
        const fgWithOpacity = { ...fgRaw, a: fgRaw.a * (Number.isFinite(liveStyle.opacity) ? liveStyle.opacity : 1) };
        const ratio = computeWcagContrast(fgWithOpacity, bgRgb);
        const rec = {
          comboId,
          modeLabel,
          btnId,
          stateName,
          useEngineVars,
          fg: `${Math.round(fgWithOpacity.r)},${Math.round(fgWithOpacity.g)},${Math.round(fgWithOpacity.b)}`,
          bg: `${bgRgb.r},${bgRgb.g},${bgRgb.b}`,
          ratio
        };
        records.push(rec);
        assert.ok(
          ratio >= 4.5,
          `[${comboId}][${modeLabel}][${btnId}][${stateName}][engine=${useEngineVars}] WCAG contrast ${ratio.toFixed(3)}:1 < 4.5 (fg=${rec.fg}, bg=${rec.bg})`
        );
      };

      const identityCheckBefore = await evaluate(`(() => {
        const sr = document.getElementById('ag-context-meter').shadowRoot;
        window.__btnRefs = {
          tab: sr.getElementById('ag-aux-qs-mode-tab'),
          split: sr.getElementById('ag-aux-qs-mode-split'),
          swap: sr.getElementById('ag-aux-qs-swap')
        };
        window.__btnRefs.tab.focus();
        return {
          focusedId: sr.activeElement?.id,
          tabSelected: window.__btnRefs.tab.getAttribute('aria-selected'),
          tabIndex: window.__btnRefs.tab.getAttribute('tabindex'),
          splitSelected: window.__btnRefs.split.getAttribute('aria-selected'),
          splitIndex: window.__btnRefs.split.getAttribute('tabindex')
        };
      })()`);
      assert.equal(identityCheckBefore.focusedId, 'ag-aux-qs-mode-tab');
      assert.equal(identityCheckBefore.tabSelected, 'true');
      assert.equal(identityCheckBefore.tabIndex, '0');
      assert.equal(identityCheckBefore.splitSelected, 'false');
      assert.equal(identityCheckBefore.splitIndex, '-1');

      for (const combo of combinations) {
        await evaluate(`window.__applyThemeCombo(${JSON.stringify(combo)}, true)`);
        await delay(50);

        const invariantAfterTheme = await evaluate(`(() => {
          const sr = document.getElementById('ag-context-meter').shadowRoot;
          return {
            sameTab: sr.getElementById('ag-aux-qs-mode-tab') === window.__btnRefs.tab,
            sameSplit: sr.getElementById('ag-aux-qs-mode-split') === window.__btnRefs.split,
            sameSwap: sr.getElementById('ag-aux-qs-swap') === window.__btnRefs.swap,
            focusedId: sr.activeElement?.id,
            tabSelected: window.__btnRefs.tab.getAttribute('aria-selected'),
            tabIndex: window.__btnRefs.tab.getAttribute('tabindex'),
            splitSelected: window.__btnRefs.split.getAttribute('aria-selected'),
            splitIndex: window.__btnRefs.split.getAttribute('tabindex')
          };
        })()`);
        assert.equal(invariantAfterTheme.sameTab, true, `${combo.id}: tab button identity must remain stable`);
        assert.equal(invariantAfterTheme.sameSplit, true, `${combo.id}: split button identity must remain stable`);
        assert.equal(invariantAfterTheme.sameSwap, true, `${combo.id}: swap button identity must remain stable`);
        assert.equal(invariantAfterTheme.focusedId, 'ag-aux-qs-mode-tab', `${combo.id}: focus must remain on tab button`);
        assert.equal(invariantAfterTheme.tabSelected, 'true');
        assert.equal(invariantAfterTheme.tabIndex, '0');
        assert.equal(invariantAfterTheme.splitSelected, 'false');
        assert.equal(invariantAfterTheme.splitIndex, '-1');

        await sampleButtonState(combo.id, 'tab-mode', 'ag-aux-qs-mode-tab', 'default', true, true);
        await sampleButtonState(combo.id, 'tab-mode', 'ag-aux-qs-mode-tab', 'hover', true, true);
        await sampleButtonState(combo.id, 'tab-mode', 'ag-aux-qs-mode-split', 'default', true, true);
        await sampleButtonState(combo.id, 'tab-mode', 'ag-aux-qs-mode-split', 'hover', true, true);
        await sampleButtonState(combo.id, 'tab-mode', 'ag-aux-qs-mode-split', 'active', true, true);

        if (combo.id === 'light+#18181c') {
          await evaluate(`window.__applyThemeCombo(${JSON.stringify(combo)}, false)`);
          await delay(50);
          await sampleButtonState(combo.id, 'tab-mode-no-engine-vars', 'ag-aux-qs-mode-split', 'default', false, true);
          await sampleButtonState(combo.id, 'tab-mode-no-engine-vars', 'ag-aux-qs-mode-split', 'hover', false, true);
          await sampleButtonState(combo.id, 'plain-dom-nested', 'ag-aux-qs-mode-split', 'default', false, false);
          await sampleButtonState(combo.id, 'plain-dom-nested', 'ag-aux-qs-mode-split', 'hover', false, false);
          await evaluate(`window.__applyThemeCombo(${JSON.stringify(combo)}, true)`);
          await delay(40);
        }

        const splitClickPt = await evaluate(`(() => {
          const btn = document.getElementById('ag-context-meter').shadowRoot.getElementById('ag-aux-qs-mode-split');
          const r = btn.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        const callsBeforeSplitClick = await evaluate('window.__layoutCalls.length');
        await mouseClick(splitClickPt.x, splitClickPt.y, 0);
        await delay(50);
        const callsAfterSplitClick = await evaluate('window.__layoutCalls.slice()');
        assert.equal(
          callsAfterSplitClick.length,
          callsBeforeSplitClick + 1,
          `${combo.id}: single click on split must fire onLayoutModeChange exactly once`
        );
        assert.equal(callsAfterSplitClick[callsAfterSplitClick.length - 1], 'split');

        await sampleButtonState(combo.id, 'split-mode', 'ag-aux-qs-mode-tab', 'default', true, true);
        await sampleButtonState(combo.id, 'split-mode', 'ag-aux-qs-mode-tab', 'hover', true, true);
        await sampleButtonState(combo.id, 'split-mode', 'ag-aux-qs-mode-split', 'default', true, true);
        await sampleButtonState(combo.id, 'split-mode', 'ag-aux-qs-mode-split', 'hover', true, true);
        await sampleButtonState(combo.id, 'split-mode', 'ag-aux-qs-swap', 'default', true, true);
        await sampleButtonState(combo.id, 'split-mode', 'ag-aux-qs-swap', 'hover', true, true);

        const tabClickPt = await evaluate(`(() => {
          const btn = document.getElementById('ag-context-meter').shadowRoot.getElementById('ag-aux-qs-mode-tab');
          const r = btn.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        await mouseClick(tabClickPt.x, tabClickPt.y, 0);
        await evaluate('document.getElementById("ag-context-meter").shadowRoot.getElementById("ag-aux-qs-mode-tab").focus();');
        await delay(40);
      }

      const minRatio = records.reduce((m, r) => Math.min(m, r.ratio), Infinity);
      return { browserVersion, count: records.length, minRatio };
    },
    { readyExpr: 'document.readyState === "complete" && Boolean(window.AGAuxQuickSwitch)' }
  );

  assert.ok(sampledRecords.count >= 60, `Expected >= 60 sampled contrast points, got ${sampledRecords.count}`);
  assert.ok(sampledRecords.minRatio >= 4.5, `Minimum sampled WCAG ratio must be >= 4.5, got ${sampledRecords.minRatio}`);
});

test('W54-04: 修复 3 真实无头 Chromium 验收 — 批量操作条关闭态 inert 双向 Tab 隔离、回焦策略、子面板/确认框/异步写锁闭环与轻量模式 14px 毛玻璃卸载', { timeout: 60000 }, async () => {
  const batchSrc = fs.readFileSync(BATCH_SRC_PATH, 'utf8');
  const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W54 Fix 3 Batch Dock Inert Focus & Lite Mode E2E</title>
<style>
  :root {
    --background: #18181c;
    --foreground: #ececef;
    --muted-foreground: #a1a1aa;
    --border: rgba(255, 255, 255, 0.14);
    --primary: #3274f6;
    --ag-panel-popover-bg: #1f2026;
    --ag-panel-popover-fg: #f4f4f5;
    --ag-host-fg: #f4f4f5;
    --ag-host-control-border: #3f414d;
  }
  html[data-theme="light"] {
    --background: #ffffff;
    --foreground: #18181b;
    --muted-foreground: #52525b;
    --border: rgba(15, 23, 42, 0.14);
    --ag-panel-popover-bg: #ffffff;
    --ag-panel-popover-fg: #18181b;
    --ag-host-fg: #18181b;
    --ag-host-control-border: #cbd5e1;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 1280px;
    height: 800px;
    background: var(--background);
    color: var(--foreground);
    font-family: system-ui, sans-serif;
  }
  .shell {
    display: flex;
    width: 1280px;
    height: 740px;
  }
  aside[data-testid="left-sidebar"] {
    width: 280px;
    padding: 10px;
    border-right: 1px solid var(--border);
  }
  [data-testid="conversation-list-sidebar"] {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  button[data-testid="conversation-row-sidebar"] {
    display: flex;
    align-items: center;
    height: 30px;
    padding: 0 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  main[data-testid="conversation-view"] {
    flex: 1 1 auto;
    padding: 16px;
  }
  .sentinel-bar {
    display: flex;
    gap: 12px;
    padding: 8px 16px;
  }
</style>
</head>
<body>
  <div class="shell">
    <aside data-testid="left-sidebar">
      <div id="sidebar-list" data-testid="conversation-list-sidebar">
        <button id="row-s1" type="button" data-testid="conversation-row-sidebar" data-cascade-id="s1"><span class="truncate">Session 1</span></button>
        <button id="row-s2" type="button" data-testid="conversation-row-sidebar" data-cascade-id="s2"><span class="truncate">Session 2</span></button>
      </div>
    </aside>
    <main data-testid="conversation-view">Conversation View</main>
  </div>
  <div class="sentinel-bar">
    <button id="sentinel-before" type="button">Before Dock</button>
  </div>
  <script src="/session-batch-manager.js"></script>
</body>
</html>`;

  const res = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/session-batch-manager.js': { contentType: 'application/javascript; charset=utf-8', body: batchSrc }
    },
    async ({ evaluate, pressKey, browserVersion }) => {
      const initDock = await evaluate(`(() => {
        window.__pendingWriteResolvers = [];
        window.__ctrl = window.AGSessionBatchManager.createSessionBatchController({
          document,
          window,
          lang: 'zh-CN',
          theme: 'dark',
          invokeBatchAction: (payload) => {
            if (payload && payload.action === 'preview') {
              return Promise.resolve({
                ok: true,
                confirmToken: 'tok-w54',
                sessionCount: (payload.sessionIds || []).length,
                totalFiles: 2,
                humanSize: '12 KB',
                backupPathPromise: '/tmp/backup-w54'
              });
            }
            if (payload && payload.action === 'transactions') {
              return Promise.resolve({ ok: true, transactions: [] });
            }
            return new Promise((resolve) => {
              window.__pendingWriteResolvers.push({ payload, resolve });
            });
          }
        });
        window.__ctrl.start();
        window.__ctrl.enterSelectionMode();

        const afterBtn = document.createElement('button');
        afterBtn.id = 'sentinel-after';
        afterBtn.type = 'button';
        afterBtn.textContent = 'After Dock';
        document.body.appendChild(afterBtn);

        const dock = document.querySelector('[data-testid="ag-batch-action-dock"]');
        const pinBtn = document.querySelector('[data-testid="ag-batch-act-pin"]');
        pinBtn.focus();
        const focusedPinWhileClosed = document.activeElement === pinBtn;
        const stats = window.__ctrl.getStats();
        return {
          hasDock: Boolean(dock),
          inert: Boolean(dock && dock.inert),
          inertAttr: dock ? dock.getAttribute('inert') : null,
          ariaHidden: dock ? dock.getAttribute('aria-hidden') : null,
          dataOpen: dock ? dock.getAttribute('data-open') : null,
          focusedPinWhileClosed,
          dockResizeListening: stats.dockResizeListening,
          hasPendingDockPosition: stats.hasPendingDockPosition
        };
      })()`);

      assert.equal(initDock.hasDock, true);
      assert.equal(initDock.inert, true, '初建无选择时操作条必须立即 inert');
      assert.equal(initDock.inertAttr, '');
      assert.equal(initDock.ariaHidden, 'true');
      assert.equal(initDock.dataOpen, 'false');
      assert.equal(initDock.focusedPinWhileClosed, false, '关闭态直接调用子按钮 focus 不可进入操作条');
      assert.equal(initDock.dockResizeListening, false, '关闭态 dockResizeListening 必须为 false');
      assert.equal(initDock.hasPendingDockPosition, false, '关闭态 hasPendingDockPosition 必须为 false');

      await evaluate('document.getElementById("sentinel-before").focus()');
      await pressKey('Tab', 'Tab', 9, 0);
      const tabForwardClosed = await evaluate('document.activeElement?.id || ""');
      assert.equal(tabForwardClosed, 'sentinel-after', '关闭态正向 Tab 必须直接跨过操作条到达后哨兵');

      await pressKey('Tab', 'Tab', 9, 8);
      const tabBackwardClosed = await evaluate('document.activeElement?.id || ""');
      assert.equal(tabBackwardClosed, 'sentinel-before', '关闭态反向 Shift+Tab 必须直接跨过操作条回到前哨兵');

      await evaluate('window.__ctrl.selectSession("s1");');
      await delay(60);
      await evaluate('document.getElementById("sentinel-before").focus()');
      await pressKey('Tab', 'Tab', 9, 0);
      const tabIntoOpenDock = await evaluate(`({
        activeTestId: document.activeElement?.getAttribute?.('data-testid') || '',
        dockInert: Boolean(document.querySelector('[data-testid="ag-batch-action-dock"]')?.inert),
        dockOpen: document.querySelector('[data-testid="ag-batch-action-dock"]')?.getAttribute('data-open')
      })`);
      assert.equal(tabIntoOpenDock.dockInert, false);
      assert.equal(tabIntoOpenDock.dockOpen, 'true');
      assert.equal(tabIntoOpenDock.activeTestId, 'ag-batch-act-pin', '打开态正向 Tab 必须能进入操作条按钮');

      await evaluate('window.__ctrl.clearSelection();');
      await delay(40);
      const afterClearInside = await evaluate(`({
        activeTestId: document.activeElement?.getAttribute?.('data-testid') || '',
        dockInert: Boolean(document.querySelector('[data-testid="ag-batch-action-dock"]')?.inert),
        dockOpen: document.querySelector('[data-testid="ag-batch-action-dock"]')?.getAttribute('data-open'),
        stats: window.__ctrl.getStats()
      })`);
      assert.equal(afterClearInside.activeTestId, 'ag-batch-toggle-btn', '焦点在操作条内清空选择必须回焦至批量入口按钮');
      assert.equal(afterClearInside.dockInert, true);
      assert.equal(afterClearInside.dockOpen, 'false');
      assert.equal(afterClearInside.stats.dockResizeListening, false);
      assert.equal(afterClearInside.stats.hasPendingDockPosition, false);

      await evaluate('window.__ctrl.selectSession("s1"); document.getElementById("sentinel-before").focus(); window.__ctrl.clearSelection();');
      const afterClearOutside = await evaluate('document.activeElement?.id || ""');
      assert.equal(afterClearOutside, 'sentinel-before', '焦点原在外部时清空选择不得移动焦点');

      const afterTagEscFlow = await (async () => {
        await evaluate('window.__ctrl.selectSession("s1"); document.querySelector("[data-testid=ag-batch-act-tags]").click();');
        await delay(40);
        const focusedTagInput = await evaluate('document.activeElement?.getAttribute?.("data-testid") || ""');
        assert.equal(focusedTagInput, 'ag-batch-tag-input');

        await pressKey('Escape', 'Escape', 27, 0);
        await delay(40);
        const afterFirstEsc = await evaluate(`({
          activeTestId: document.activeElement?.getAttribute?.('data-testid') || '',
          tagPanelHidden: Boolean(document.querySelector('[data-testid="ag-batch-tags-panel"]')?.hidden),
          selectionMode: window.__ctrl.isSelectionMode(),
          dockInert: Boolean(document.querySelector('[data-testid="ag-batch-action-dock"]')?.inert)
        })`);
        assert.equal(afterFirstEsc.tagPanelHidden, true, '第 1 次 Esc 必须关闭标签子面板');
        assert.equal(afterFirstEsc.activeTestId, 'ag-batch-act-tags', '第 1 次 Esc 必须回焦至标签按钮');
        assert.equal(afterFirstEsc.selectionMode, true);
        assert.equal(afterFirstEsc.dockInert, false);

        await pressKey('Escape', 'Escape', 27, 0);
        await delay(40);
        const afterSecondEsc = await evaluate(`({
          activeTestId: document.activeElement?.getAttribute?.('data-testid') || '',
          selectionMode: window.__ctrl.isSelectionMode(),
          dockInert: Boolean(document.querySelector('[data-testid="ag-batch-action-dock"]')?.inert)
        })`);
        return afterSecondEsc;
      })();
      assert.equal(afterTagEscFlow.selectionMode, false, '第 2 次 Esc 必须退出批量模式');
      assert.equal(afterTagEscFlow.activeTestId, 'ag-batch-toggle-btn', '第 2 次 Esc 必须回焦批量入口');
      assert.equal(afterTagEscFlow.dockInert, true, '退出批量模式后操作条必须 inert');

      await evaluate('document.getElementById("sentinel-before").focus()');
      await pressKey('Tab', 'Tab', 9, 0);
      assert.equal(await evaluate('document.activeElement?.id || ""'), 'sentinel-after', '退出批量模式后 Tab 不可再进入操作条');

      const confirmCancelRes = await evaluate(`(async () => {
        window.__ctrl.enterSelectionMode();
        window.__ctrl.selectSession('s1');
        const delBtn = document.querySelector('[data-testid="ag-batch-act-delete"]');
        delBtn.focus();
        await window.__ctrl.openConfirmDialog('delete');
        const cancelBtn = document.querySelector('[data-testid="ag-batch-confirm-cancel"]');
        const focusedCancel = document.activeElement === cancelBtn;
        cancelBtn.click();
        return {
          focusedCancel,
          afterCancelFocusTestId: document.activeElement?.getAttribute?.('data-testid') || '',
          dockInert: Boolean(document.querySelector('[data-testid="ag-batch-action-dock"]')?.inert)
        };
      })()`);
      assert.equal(confirmCancelRes.focusedCancel, true);
      assert.equal(confirmCancelRes.afterCancelFocusTestId, 'ag-batch-act-delete', '确认框取消后应回焦至删除按钮');
      assert.equal(confirmCancelRes.dockInert, false);

      const asyncLockRes = await evaluate(`(async () => {
        window.__ctrl.selectSession('s2');
        const pinPromise = window.__ctrl.executeQuickPinBatch();
        const busyDisabled = Boolean(document.querySelector('[data-testid="ag-batch-act-pin"]')?.disabled);
        window.__ctrl.clearSelection();
        const closedInertBeforeResolve = Boolean(document.querySelector('[data-testid="ag-batch-action-dock"]')?.inert);
        const pending = window.__pendingWriteResolvers.shift();
        pending.resolve({ ok: true, txId: 'tx-w54-1', backupDir: '/tmp/tx-w54-1' });
        await pinPromise;
        return {
          busyDisabled,
          closedInertBeforeResolve,
          closedInertAfterResolve: Boolean(document.querySelector('[data-testid="ag-batch-action-dock"]')?.inert),
          closedOpenAfterResolve: document.querySelector('[data-testid="ag-batch-action-dock"]')?.getAttribute('data-open'),
          pinDisabledAfterResolve: Boolean(document.querySelector('[data-testid="ag-batch-act-pin"]')?.disabled)
        };
      })()`);
      assert.equal(asyncLockRes.busyDisabled, true);
      assert.equal(asyncLockRes.closedInertBeforeResolve, true);
      assert.equal(asyncLockRes.closedInertAfterResolve, true, '异步写锁结束回调不得解除关闭态 inert');
      assert.equal(asyncLockRes.closedOpenAfterResolve, 'false');
      assert.equal(asyncLockRes.pinDisabledAfterResolve, false);

      const entryUnmountedFallback = await evaluate(`(() => {
        window.__ctrl.enterSelectionMode();
        window.__ctrl.selectSession('s1');
        document.querySelector('[data-testid="ag-batch-act-pin"]').focus();
        window.__ctrl.setEntryVisible(false);
        const activeId = document.activeElement?.id || '';
        const dockInert = Boolean(document.querySelector('[data-testid="ag-batch-action-dock"]')?.inert);
        window.__ctrl.setEntryVisible(true);
        return { activeId, dockInert };
      })()`);
      assert.equal(entryUnmountedFallback.dockInert, true);
      assert.equal(entryUnmountedFallback.activeId, 'row-s1', '批量入口卸载时应回焦至侧栏连通可见触发点');

      const fastReopen = await evaluate(`(async () => {
        window.__ctrl.enterSelectionMode();
        window.__ctrl.selectSession('s1');
        window.__ctrl.clearSelection();
        window.__ctrl.selectSession('s1');
        await new Promise((r) => setTimeout(r, 250));
        const dock = document.querySelector('[data-testid="ag-batch-action-dock"]');
        return {
          inert: Boolean(dock?.inert),
          open: dock?.getAttribute('data-open')
        };
      })()`);
      assert.equal(fastReopen.inert, false, '快速重开后不得被延迟逻辑误隔离');
      assert.equal(fastReopen.open, 'true');

      const liteMatrix = await evaluate(`(async () => {
        const dock = document.querySelector('[data-testid="ag-batch-action-dock"]');
        const pinBtn = document.querySelector('[data-testid="ag-batch-act-pin"]');
        const supportsWebkitBackdrop = CSS.supports('-webkit-backdrop-filter', 'blur(14px)');
        const readDock = () => {
          const cs = getComputedStyle(dock);
          const r = dock.getBoundingClientRect();
          return {
            backdrop: cs.backdropFilter,
            webkitBackdrop: cs.webkitBackdropFilter,
            transitionDuration: cs.transitionDuration,
            animationName: cs.animationName,
            cx: r.left + r.width / 2,
            cy: r.top + r.height / 2,
            selected: window.__ctrl.getSelectedIds(),
            activeTestId: document.activeElement?.getAttribute?.('data-testid') || ''
          };
        };

        const out = { supportsWebkitBackdrop, themes: {} };
        for (const theme of ['dark', 'light']) {
          document.documentElement.setAttribute('data-theme', theme);
          window.__ctrl.setTheme(theme);
          document.documentElement.removeAttribute('data-ag-lite-mode');
          document.body.removeAttribute('data-ag-lite-mode');
          pinBtn.focus();
          await new Promise((r) => setTimeout(r, 260));
          const off1 = readDock();

          document.documentElement.setAttribute('data-ag-lite-mode', 'true');
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          await new Promise((r) => setTimeout(r, 60));
          const onHtml = readDock();

          document.documentElement.removeAttribute('data-ag-lite-mode');
          document.body.setAttribute('data-ag-lite-mode', 'true');
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          await new Promise((r) => setTimeout(r, 40));
          const onBody = readDock();

          document.body.removeAttribute('data-ag-lite-mode');
          await new Promise((r) => setTimeout(r, 260));
          const off2 = readDock();

          out.themes[theme] = { off1, onHtml, onBody, off2 };
        }
        return out;
      })()`);

      for (const theme of ['dark', 'light']) {
        const entry = liteMatrix.themes[theme];
        assert.equal(entry.off1.backdrop, 'blur(14px)', `[${theme}] 轻量关时 backdrop-filter 应为 blur(14px)`);
        assert.equal(entry.onHtml.backdrop, 'none', `[${theme}] html 轻量开时 backdrop-filter 必须为 none`);
        assert.equal(entry.onBody.backdrop, 'none', `[${theme}] body 轻量开时 backdrop-filter 必须为 none`);
        assert.equal(entry.off2.backdrop, 'blur(14px)', `[${theme}] 轻量再关时 backdrop-filter 必须恢复 blur(14px)`);
        if (liteMatrix.supportsWebkitBackdrop) {
          assert.equal(entry.off1.webkitBackdrop, 'blur(14px)');
          assert.equal(entry.onHtml.webkitBackdrop, 'none');
          assert.equal(entry.onBody.webkitBackdrop, 'none');
          assert.equal(entry.off2.webkitBackdrop, 'blur(14px)');
        }
        assert.equal(entry.onHtml.transitionDuration, '0s', `[${theme}] 轻量模式必须关闭过渡时长`);
        assert.equal(entry.onHtml.animationName, 'none', `[${theme}] 轻量模式必须关闭动画`);
        assert.deepEqual(entry.onHtml.selected, ['s1'], `[${theme}] 切换轻量模式不得改动选择集合`);
        assert.equal(entry.onHtml.activeTestId, 'ag-batch-act-pin', `[${theme}] 切换轻量模式不得丢失焦点`);
        assert.ok(
          Math.abs(entry.onHtml.cx - entry.off1.cx) <= 1 && Math.abs(entry.onHtml.cy - entry.off1.cy) <= 1,
          `[${theme}] 切换轻量前后中心偏移必须 <= 1px: off=(${entry.off1.cx},${entry.off1.cy}) on=(${entry.onHtml.cx},${entry.onHtml.cy})`
        );
        assert.ok(
          Math.abs(entry.off2.cx - entry.off1.cx) <= 1 && Math.abs(entry.off2.cy - entry.off1.cy) <= 1,
          `[${theme}] 关闭轻量后中心偏移必须 <= 1px`
        );
      }

      const toggle50AndColdLite = await evaluate(`(async () => {
        for (let i = 0; i < 50; i += 1) {
          window.__ctrl.clearSelection();
          window.__ctrl.selectSession('s1');
        }
        window.__ctrl.clearSelection();
        const dockCountAfter50 = document.querySelectorAll('[data-testid="ag-batch-action-dock"]').length;
        const statsClosedAfter50 = window.__ctrl.getStats();
        window.__ctrl.dispose();

        document.documentElement.setAttribute('data-ag-lite-mode', 'true');
        const coldCtrl = window.AGSessionBatchManager.createSessionBatchController({
          document,
          window,
          lang: 'zh-CN',
          theme: 'dark'
        });
        coldCtrl.start();
        coldCtrl.enterSelectionMode();
        coldCtrl.selectSession('s1');
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const coldDock = document.querySelector('[data-testid="ag-batch-action-dock"]');
        const coldBackdrop = getComputedStyle(coldDock).backdropFilter;
        coldCtrl.dispose();
        return {
          dockCountAfter50,
          dockResizeListening: statsClosedAfter50.dockResizeListening,
          hasPendingDockPosition: statsClosedAfter50.hasPendingDockPosition,
          coldBackdrop
        };
      })()`);

      assert.equal(toggle50AndColdLite.dockCountAfter50, 1, '重复 50 次开关后只允许存在 1 个工具条');
      assert.equal(toggle50AndColdLite.dockResizeListening, false);
      assert.equal(toggle50AndColdLite.hasPendingDockPosition, false);
      assert.equal(toggle50AndColdLite.coldBackdrop, 'none', '冷启动已开轻量模式时 backdrop-filter 必须立即为 none');

      return { browserVersion, liteMatrix };
    },
    { readyExpr: 'document.readyState === "complete" && Boolean(window.AGSessionBatchManager)' }
  );

  assert.ok(res.browserVersion, 'Expected Chromium version metadata');
});
