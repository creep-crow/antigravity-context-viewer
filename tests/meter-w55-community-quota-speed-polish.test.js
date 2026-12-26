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
const COMMUNITY_SRC_PATH = path.join(ROOT, 'src', 'renderer', 'community-lounge.js');
const QUOTA_SRC_PATH = path.join(ROOT, 'src', 'renderer', 'quota-board.js');
const SPEED_SRC_PATH = path.join(ROOT, 'src', 'renderer', 'model-speed-compare.js');
const COLORS_SRC_PATH = path.join(ROOT, 'src', 'renderer', 'colors.js');
const STYLES_CSS_PATH = path.join(ROOT, 'src', 'renderer', 'styles.css');
const SELF_TEST_PATH = path.join(ROOT, 'tests', 'meter-w55-community-quota-speed-polish.test.js');

const W55_WHITE_LIST_FILES = [
  'src/renderer/community-lounge.js',
  'src/renderer/quota-board.js',
  'src/renderer/model-speed-compare.js',
  'tests/meter-w55-community-quota-speed-polish.test.js'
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

function parseRgbCss(raw) {
  const s = String(raw || '').trim();
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const full = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1];
    const num = parseInt(full, 16);
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255, a: 1 };
  }
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4])
  };
}

function rgbToHex(rgb) {
  const c = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${c(rgb.r)}${c(rgb.g)}${c(rgb.b)}`;
}

function compositeOver(fg, bg) {
  const a = Math.max(0, Math.min(1, fg.a == null ? 1 : fg.a));
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1
  };
}

function srgbRelativeLuminance(rgb) {
  const lin = (ch) => {
    const s = Math.max(0, Math.min(255, ch)) / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
}

function computeWcagContrast(fgRgb, bgRgb) {
  const effFg = fgRgb.a != null && fgRgb.a < 1 ? compositeOver(fgRgb, bgRgb) : fgRgb;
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

function buildThemePayload(engine, hostBg, panelBg) {
  const effectiveBg = panelBg || hostBg;
  const hostIsLight = engine.prefersDarkPanelInk(hostBg);
  const tokens = engine.computeSurfaceTokens({
    rawHostBg: hostBg,
    customPanelBg: panelBg || '',
    effectiveBg,
    fgInput: '',
    cardInput: '',
    borderInput: '',
    seedBgMatchesRaw: false,
    hasSeedPanelSurface: Boolean(panelBg)
  });
  const popoverTone = engine.prefersDarkPanelInk(tokens.popoverBg) ? 'light' : 'dark';
  const panelTone = panelBg ? (engine.prefersDarkPanelInk(effectiveBg) ? 'light' : 'dark') : '';
  return {
    hostIsLight,
    hostTheme: hostIsLight ? 'light' : 'dark',
    panelTone,
    popoverTone,
    customPanelBg: panelBg || '',
    tokens
  };
}

async function measureTextContrastByPngDiff(ctx, targetExpr, dpr = 2) {
  const { evaluate, screenshotPng } = ctx;
  const rectInfo = await evaluate(`(() => {
    const el = (${targetExpr});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const rects = [];
    let node;
    while ((node = walker.nextNode())) {
      if (!String(node.nodeValue || '').trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width >= 1 && r.height >= 1) {
          rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
        }
      }
    }
    const cs = getComputedStyle(el);
    return {
      rects,
      color: cs.color,
      bg: cs.backgroundColor,
      elRect: el.getBoundingClientRect().toJSON()
    };
  })()`);
  assert.ok(rectInfo && rectInfo.rects.length > 0, `Expected visible text rect for ${targetExpr}`);

  await evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const frameNormal = await screenshotPng();
  await evaluate(`(() => {
    const el = (${targetExpr});
    el.dataset.w55PrevFill = el.style.getPropertyValue('-webkit-text-fill-color') || '';
    el.style.setProperty('-webkit-text-fill-color', 'transparent', 'important');
  })()`);
  await evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const frameBlank = await screenshotPng();
  await evaluate(`(() => {
    const el = (${targetExpr});
    const prev = el.dataset.w55PrevFill || '';
    if (prev) el.style.setProperty('-webkit-text-fill-color', prev);
    else el.style.removeProperty('-webkit-text-fill-color');
    delete el.dataset.w55PrevFill;
  })()`);

  let bestRatio = 0;
  let bestFg = null;
  let bestBg = null;
  let changedPixels = 0;

  for (const r of rectInfo.rects) {
    const x0 = Math.max(0, Math.floor(r.left * dpr));
    const y0 = Math.max(0, Math.floor(r.top * dpr));
    const x1 = Math.min(frameNormal.width - 1, Math.ceil(r.right * dpr));
    const y1 = Math.min(frameNormal.height - 1, Math.ceil(r.bottom * dpr));
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const idx = (y * frameNormal.width + x) * 4;
        const nr = frameNormal.data[idx];
        const ng = frameNormal.data[idx + 1];
        const nb = frameNormal.data[idx + 2];
        const br = frameBlank.data[idx];
        const bg = frameBlank.data[idx + 1];
        const bb = frameBlank.data[idx + 2];
        if (Math.abs(nr - br) + Math.abs(ng - bg) + Math.abs(nb - bb) <= 2) continue;
        changedPixels += 1;
        const fgRgb = { r: nr, g: ng, b: nb, a: 1 };
        const bgRgb = { r: br, g: bg, b: bb, a: 1 };
        const ratio = computeWcagContrast(fgRgb, bgRgb);
        if (ratio > bestRatio) {
          bestRatio = ratio;
          bestFg = fgRgb;
          bestBg = bgRgb;
        }
      }
    }
  }

  const computedFg = parseRgbCss(rectInfo.color);
  const computedRatioVsMeasuredBg = bestBg && computedFg ? computeWcagContrast(computedFg, bestBg) : 0;

  return {
    changedPixels,
    pixelRatio: Number(bestRatio.toFixed(3)),
    computedRatioVsMeasuredBg: Number(computedRatioVsMeasuredBg.toFixed(3)),
    fgHex: bestFg ? rgbToHex(bestFg) : '',
    bgHex: bestBg ? rgbToHex(bestBg) : '',
    computedColor: rectInfo.color,
    computedBg: rectInfo.bg
  };
}

async function withHeadlessChromium(routes, runFn, opts = {}) {
  const browserPath = resolveBrowserPath();
  assert.ok(browserPath, 'Expected local Chrome/Edge executable for real Chromium E2E');

  const width = opts.width || 1500;
  const height = opts.height || 1000;
  const dpr = opts.dpr || 2;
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

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w55-chromium-'));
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
    const versionInfo = await cdp.send('Browser.getVersion');
    await waitForPageReady(cdp, opts.readyExpr || 'document.readyState === "complete"', 12000);

    return await runFn({
      cdp,
      dpr,
      baseUrl,
      browserVersion: versionInfo?.product || 'unknown',
      evaluate: (expr) => cdp.evaluate(expr),
      mouseMove: (x, y) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }),
      mouseClick: async (x, y, modifiers = 0) => {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers, button: 'none', buttons: 0 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, modifiers, button: 'left', buttons: 1, clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, modifiers, button: 'left', buttons: 0, clickCount: 1 });
      },
      pressKey: async (key, code, keyCode, modifiers = 0) => {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key,
          code,
          modifiers,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode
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

function buildSyntheticThreadsScript() {
  return `
    window.__w55Now = Date.now();
    window.__w55LongBody = Array.from({ length: 14 }, (_, idx) =>
      'Paragraph line ' + (idx + 1) + ': Detailed reproduction notes for W55 long OP expansion toggle and composer anchor retention.'
    ).join('\\n');
    window.__w55Threads = Array.from({ length: 8 }, (_, idx) => ({
      number: 90001 + idx,
      kind: idx % 3 === 2 ? 'pr' : 'issue',
      state: 'open',
      rawState: 'open',
      title: 'Synthetic Topic #' + (90001 + idx) + ' for Wave 55 Audit Verification',
      body: idx === 0 ? window.__w55LongBody : ('Body for topic ' + (90001 + idx)),
      markdownBody: idx === 0 ? window.__w55LongBody : ('Body for topic ' + (90001 + idx)),
      author: idx === 0 ? 'elvisc06' : ('dev_' + (idx + 1)),
      authorAssociation: idx === 0 ? 'OWNER' : 'CONTRIBUTOR',
      commentsCount: idx === 0 ? 1 : 0,
      reactionsCount: 3 + idx,
      createdMs: window.__w55Now - (idx + 2) * 3600000,
      updatedMs: window.__w55Now - (idx + 1) * 60000,
      htmlUrl: 'https://github.com/elvisc06/antigravity-context-viewer/issues/' + (90001 + idx),
      isPinned: idx === 0
    }));
    window.__w55CommentsByThread = {
      90001: [
        {
          id: 'c-90001-1',
          commentId: 990001,
          threadNumber: 90001,
          floor: 1,
          author: 'reviewer_one',
          authorAssociation: 'CONTRIBUTOR',
          createdMs: window.__w55Now - 300000,
          body: 'Initial reply on topic 90001.',
          markdownBody: 'Initial reply on topic 90001.',
          htmlUrl: 'https://github.com/elvisc06/antigravity-context-viewer/issues/90001#issuecomment-990001',
          reactionsCount: 2
        }
      ]
    };
  `;
}

test('W55-01: 全部 4 个修改与新建 JS 文件（含模板字符串内嵌 CSS/HTML）词法级 0 普通注释硬断言', () => {
  for (const relPath of W55_WHITE_LIST_FILES) {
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

test('W55-02: 修复 1A — 社区全页与浮窗跨极性自定义面板可读性（冷开、转浮窗、反转主题、缺省令牌回退与清除自定义色）', { timeout: 90000 }, async (t) => {
  const engine = loadThemeSurfaceEngine();
  const themeA = buildThemePayload(engine, '#18181c', '#ffffff');
  const themeB = buildThemePayload(engine, '#ffffff', '#18181c');
  const themeClearDark = buildThemePayload(engine, '#18181c', '');
  const themeClearLight = buildThemePayload(engine, '#ffffff', '');
  const communitySrc = fs.readFileSync(COMMUNITY_SRC_PATH, 'utf8');

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W55 Fix 1A Community Cross-Polarity Contrast</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 1500px;
    height: 1000px;
    font-family: system-ui, -apple-system, Segoe UI, sans-serif;
    background: var(--ag-host-bg, #18181c);
    color: var(--ag-host-fg, #ececef);
    overflow: hidden;
  }
  .agy-shell {
    display: flex;
    width: 1500px;
    height: 1000px;
  }
  aside[data-testid="left-sidebar"] {
    width: 240px;
    height: 1000px;
    padding: 12px 8px;
    border-right: 1px solid rgba(128, 128, 128, 0.2);
    background: var(--ag-host-bg, #18181c);
  }
  .sidebar-nav-btn {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    height: 32px;
    padding: 4px 10px;
    border-radius: 6px;
    border: 0;
    background: transparent;
    color: inherit;
    font-size: 13px;
    cursor: pointer;
  }
  main { flex: 1 1 auto; }
</style>
</head>
<body data-host-theme="dark">
  <div id="ag-context-meter" data-theme="dark"></div>
  <div class="agy-shell">
    <aside data-testid="left-sidebar">
      <button type="button" class="sidebar-nav-btn" data-testid="plugins-button"><span>Plugins</span></button>
    </aside>
    <main></main>
  </div>
  <script src="/community-lounge.js"></script>
</body>
</html>`;

  const report = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/community-lounge.js': { contentType: 'application/javascript; charset=utf-8', body: communitySrc }
    },
    async (ctx) => {
      const { evaluate, mouseMove, dpr } = ctx;
      await evaluate(`(() => {
        ${buildSyntheticThreadsScript()}
        window.__w55HostTheme = 'dark';
        window.__applyThemePayload = (payload, opts = {}) => {
          const meter = document.getElementById('ag-context-meter');
          const de = document.documentElement;
          const body = document.body;
          window.__w55HostTheme = payload.hostTheme;
          de.setAttribute('data-theme', payload.hostTheme);
          body.setAttribute('data-host-theme', payload.hostTheme);
          body.setAttribute('data-theme', payload.hostTheme);
          meter.setAttribute('data-theme', payload.hostTheme);
          if (payload.panelTone && !opts.omitCustomPanelVars) {
            meter.setAttribute('data-panel-tone', payload.panelTone);
          } else {
            meter.removeAttribute('data-panel-tone');
          }
          if (payload.popoverTone) {
            de.setAttribute('data-ag-popover-tone', payload.popoverTone);
          } else {
            de.removeAttribute('data-ag-popover-tone');
          }
          const t = payload.tokens;
          const vars = {
            '--ag-host-bg': t.rawHostBg,
            '--ag-host-theme-bg': t.themedBg,
            '--ag-host-fg': t.fg,
            '--ag-host-fg-secondary': t.secondary,
            '--ag-host-fg-muted': t.muted,
            '--ag-host-card': t.card,
            '--ag-panel-card': t.panelCard,
            '--ag-host-surface': t.surface,
            '--ag-panel-surface': t.panelSurface,
            '--ag-host-surface-inset': t.inset,
            '--ag-panel-inset': t.panelInset,
            '--ag-host-surface-elevated': t.elevated,
            '--ag-panel-elevated': t.panelElevated,
            '--ag-panel-popover-bg': t.popoverBg,
            '--ag-panel-popover-fg': payload.customPanelBg ? t.fg : '',
            '--ag-panel-popover-fg-secondary': payload.customPanelBg ? t.secondary : '',
            '--ag-panel-popover-fg-muted': payload.customPanelBg ? t.muted : '',
            '--ag-panel-row-bg': t.rowBg,
            '--ag-host-border': t.border,
            '--ag-host-control-border': t.controlBorder,
            '--ag-custom-panel-bg': opts.omitCustomPanelVars ? '' : payload.customPanelBg
          };
          for (const node of [meter, de]) {
            for (const [k, v] of Object.entries(vars)) {
              if (v) node.style.setProperty(k, v);
              else node.style.removeProperty(k);
            }
          }
          window.dispatchEvent(new CustomEvent('ag-host-theme-palette-change', {
            detail: { activeTheme: payload.hostTheme, popoverTone: payload.popoverTone }
          }));
        };
        window.__mountCommunity = () => {
          if (window.__clCtrl) window.__clCtrl.destroy();
          window.__clCtrl = window.AGCommunityLounge.createCommunityLoungeController({
            document,
            window,
            lang: 'en',
            resolveTheme: () => window.__w55HostTheme,
            fetchLoungeFeed: async (payload) => {
              if (payload.mode === 'thread') {
                const num = Number(payload.number || 90001);
                return {
                  ok: true,
                  status: 200,
                  authReady: true,
                  thread: window.__w55Threads.find((x) => x.number === num) || window.__w55Threads[0],
                  comments: window.__w55CommentsByThread[num] || [],
                  totalComments: (window.__w55CommentsByThread[num] || []).length,
                  syncedAt: Date.now()
                };
              }
              return {
                ok: true,
                status: 200,
                authReady: true,
                threads: window.__w55Threads,
                recentComments: window.__w55CommentsByThread[90001] || [],
                openIssuesCount: 6,
                openPrsCount: 2,
                syncedAt: Date.now()
              };
            }
          });
          window.__clCtrl.syncMount();
          window.__clCtrl.openFullPage();
        };
      })()`);

      const hoverOver = async (expr) => {
        const pt = await evaluate(`(() => {
          const el = (${expr});
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        await mouseMove(pt.x, pt.y);
        await delay(40);
      };

      const resetHover = async () => {
        await mouseMove(2, 2);
        await delay(30);
      };

      const measureFullPage = async (label) => {
        await resetHover();
        const title = await measureTextContrastByPngDiff(ctx, 'document.querySelector("#ag-community-lounge-page .ag-cl-page-title span")', dpr);
        const newTopic = await measureTextContrastByPngDiff(ctx, 'document.querySelector("#ag-community-lounge-page [data-action=\\"open-new-issue-drawer\\"] span")', dpr);
        await hoverOver('document.querySelector("#ag-community-lounge-page [data-action=\\"open-new-issue-drawer\\"]")');
        const newTopicHover = await measureTextContrastByPngDiff(ctx, 'document.querySelector("#ag-community-lounge-page [data-action=\\"open-new-issue-drawer\\"] span")', dpr);
        await resetHover();
        const sendReply = await measureTextContrastByPngDiff(ctx, 'document.querySelector("#ag-community-lounge-page [data-action=\\"submit-post\\"] span")', dpr);
        await hoverOver('document.querySelector("#ag-community-lounge-page [data-action=\\"submit-post\\"]")');
        const sendReplyHover = await measureTextContrastByPngDiff(ctx, 'document.querySelector("#ag-community-lounge-page [data-action=\\"submit-post\\"] span")', dpr);
        await resetHover();
        const meta = await evaluate(`({
          sidebarTheme: document.getElementById('ag-sidebar-community-btn')?.getAttribute('data-ag-cl-theme'),
          pageTheme: document.getElementById('ag-community-lounge-page')?.getAttribute('data-ag-theme'),
          rootHostBg: document.documentElement.style.getPropertyValue('--ag-host-bg').trim()
        })`);
        for (const [k, m] of Object.entries({ title, newTopic, newTopicHover, sendReply, sendReplyHover })) {
          assert.ok(m.changedPixels > 0, `${label}.${k} must render visible pixels`);
          assert.ok(m.pixelRatio >= 4.5, `${label}.${k} pixel contrast ${m.pixelRatio} < 4.5 (${m.fgHex} / ${m.bgHex})`);
          assert.ok(m.computedRatioVsMeasuredBg >= 4.5, `${label}.${k} computed contrast ${m.computedRatioVsMeasuredBg} < 4.5`);
        }
        return { title, newTopic, newTopicHover, sendReply, sendReplyHover, meta };
      };

      const measureFloating = async (label) => {
        await resetHover();
        const unread = await measureTextContrastByPngDiff(ctx, 'document.querySelector("#ag-community-floating-card .ag-cl-fc-unread")', dpr);
        const sendReply = await measureTextContrastByPngDiff(ctx, 'document.querySelector("#ag-community-floating-card [data-action=\\"submit-post\\"] span")', dpr);
        await hoverOver('document.querySelector("#ag-community-floating-card [data-action=\\"submit-post\\"]")');
        const sendReplyHover = await measureTextContrastByPngDiff(ctx, 'document.querySelector("#ag-community-floating-card [data-action=\\"submit-post\\"] span")', dpr);
        await resetHover();
        const meta = await evaluate(`({
          floatingTheme: document.getElementById('ag-community-floating-card')?.getAttribute('data-ag-theme'),
          sidebarTheme: document.getElementById('ag-sidebar-community-btn')?.getAttribute('data-ag-cl-theme'),
          rootHostBg: document.documentElement.style.getPropertyValue('--ag-host-bg').trim()
        })`);
        for (const [k, m] of Object.entries({ unread, sendReply, sendReplyHover })) {
          assert.ok(m.changedPixels > 0, `${label}.${k} must render visible pixels`);
          assert.ok(m.pixelRatio >= 4.5, `${label}.${k} pixel contrast ${m.pixelRatio} < 4.5 (${m.fgHex} / ${m.bgHex})`);
          assert.ok(m.computedRatioVsMeasuredBg >= 4.5, `${label}.${k} computed contrast ${m.computedRatioVsMeasuredBg} < 4.5`);
        }
        return { unread, sendReply, sendReplyHover, meta };
      };

      await evaluate(`window.__applyThemePayload(${JSON.stringify(themeA)}); window.__mountCommunity();`);
      await delay(120);
      await evaluate('window.__origFullTextarea = document.querySelector("#ag-community-lounge-page textarea[data-composer-thread]");');
      const coldA = await measureFullPage('coldA');
      assert.equal(coldA.meta.sidebarTheme, 'dark', 'Theme A sidebar must retain dark host polarity');
      assert.equal(coldA.meta.pageTheme, 'light', 'Theme A fullpage must adopt light panel polarity');
      assert.equal(coldA.meta.rootHostBg, '#18181c', 'Theme A must not mutate global --ag-host-bg');

      await evaluate(`window.__applyThemePayload(${JSON.stringify(themeB)});`);
      await delay(80);
      const invertedAToB = await measureFullPage('invertedAToB');
      const fullTextareaSameAfterInvert = await evaluate(
        'document.querySelector("#ag-community-lounge-page textarea[data-composer-thread]") === window.__origFullTextarea'
      );
      assert.equal(fullTextareaSameAfterInvert, true, 'Inverting theme while open must not recreate fullpage composer');
      assert.equal(invertedAToB.meta.sidebarTheme, 'light', 'Theme B sidebar must retain light host polarity');
      assert.equal(invertedAToB.meta.pageTheme, 'dark', 'Theme B fullpage must adopt dark panel polarity');
      assert.equal(invertedAToB.meta.rootHostBg, '#ffffff', 'Theme B must not mutate global --ag-host-bg');

      await evaluate(`window.__applyThemePayload(${JSON.stringify(themeA)}, { omitCustomPanelVars: true });`);
      await delay(80);
      const popoverFallbackA = await measureFullPage('popoverFallbackA');
      assert.equal(popoverFallbackA.meta.pageTheme, 'light', 'Fallback via data-ag-popover-tone must resolve light');

      await evaluate('window.__clCtrl.detachToFloatingCard();');
      await delay(120);
      await evaluate('window.__origFloatInput = document.querySelector("#ag-community-floating-card input[data-composer-thread]");');
      await evaluate(`window.__applyThemePayload(${JSON.stringify(themeA)});`);
      await delay(80);
      const floatA = await measureFloating('floatA');
      assert.equal(floatA.meta.sidebarTheme, 'dark');
      assert.equal(floatA.meta.floatingTheme, 'light');

      await evaluate(`window.__applyThemePayload(${JSON.stringify(themeB)});`);
      await delay(80);
      const floatB = await measureFloating('floatB');
      const floatInputSameAfterInvert = await evaluate(
        'document.querySelector("#ag-community-floating-card input[data-composer-thread]") === window.__origFloatInput'
      );
      assert.equal(floatInputSameAfterInvert, true, 'Inverting theme while floating open must not recreate floating input');
      assert.equal(floatB.meta.sidebarTheme, 'light');
      assert.equal(floatB.meta.floatingTheme, 'dark');

      await evaluate(`window.__applyThemePayload(${JSON.stringify(themeClearDark)});`);
      await delay(80);
      const floatClearDark = await measureFloating('floatClearDark');
      assert.equal(floatClearDark.meta.floatingTheme, 'dark', 'Clearing custom panel color on dark host must restore dark');

      await evaluate(`window.__applyThemePayload(${JSON.stringify(themeClearLight)});`);
      await delay(80);
      const floatClearLight = await measureFloating('floatClearLight');
      assert.equal(floatClearLight.meta.floatingTheme, 'light', 'Clearing custom panel color on light host must restore light');

      await evaluate(`window.__applyThemePayload(${JSON.stringify(themeB)}); window.__mountCommunity();`);
      await delay(120);
      const coldB = await measureFullPage('coldB');
      assert.equal(coldB.meta.sidebarTheme, 'light');
      assert.equal(coldB.meta.pageTheme, 'dark');

      await evaluate(`window.__applyThemePayload(${JSON.stringify(themeClearDark)});`);
      await delay(80);
      const fullClearDark = await measureFullPage('fullClearDark');
      assert.equal(fullClearDark.meta.pageTheme, 'dark');

      return { coldA, coldB, floatA, floatB, popoverFallbackA, fullClearDark, floatClearDark, floatClearLight };
    },
    { readyExpr: 'Boolean(window.AGCommunityLounge)' }
  );

  t.diagnostic(JSON.stringify({
    coldA: {
      title: `${report.coldA.title.fgHex}/${report.coldA.title.bgHex}=${report.coldA.title.pixelRatio}`,
      newTopic: `${report.coldA.newTopic.fgHex}/${report.coldA.newTopic.bgHex}=${report.coldA.newTopic.pixelRatio}`,
      newTopicHover: `${report.coldA.newTopicHover.fgHex}/${report.coldA.newTopicHover.bgHex}=${report.coldA.newTopicHover.pixelRatio}`,
      sendReply: `${report.coldA.sendReply.fgHex}/${report.coldA.sendReply.bgHex}=${report.coldA.sendReply.pixelRatio}`,
      sendReplyHover: `${report.coldA.sendReplyHover.fgHex}/${report.coldA.sendReplyHover.bgHex}=${report.coldA.sendReplyHover.pixelRatio}`
    },
    coldB: {
      title: `${report.coldB.title.fgHex}/${report.coldB.title.bgHex}=${report.coldB.title.pixelRatio}`,
      newTopic: `${report.coldB.newTopic.fgHex}/${report.coldB.newTopic.bgHex}=${report.coldB.newTopic.pixelRatio}`,
      newTopicHover: `${report.coldB.newTopicHover.fgHex}/${report.coldB.newTopicHover.bgHex}=${report.coldB.newTopicHover.pixelRatio}`,
      sendReply: `${report.coldB.sendReply.fgHex}/${report.coldB.sendReply.bgHex}=${report.coldB.sendReply.pixelRatio}`,
      sendReplyHover: `${report.coldB.sendReplyHover.fgHex}/${report.coldB.sendReplyHover.bgHex}=${report.coldB.sendReplyHover.pixelRatio}`
    },
    floatA: {
      unread: `${report.floatA.unread.fgHex}/${report.floatA.unread.bgHex}=${report.floatA.unread.pixelRatio}`,
      sendReply: `${report.floatA.sendReply.fgHex}/${report.floatA.sendReply.bgHex}=${report.floatA.sendReply.pixelRatio}`,
      sendReplyHover: `${report.floatA.sendReplyHover.fgHex}/${report.floatA.sendReplyHover.bgHex}=${report.floatA.sendReplyHover.pixelRatio}`
    },
    floatB: {
      unread: `${report.floatB.unread.fgHex}/${report.floatB.unread.bgHex}=${report.floatB.unread.pixelRatio}`,
      sendReply: `${report.floatB.sendReply.fgHex}/${report.floatB.sendReply.bgHex}=${report.floatB.sendReply.pixelRatio}`,
      sendReplyHover: `${report.floatB.sendReplyHover.fgHex}/${report.floatB.sendReplyHover.bgHex}=${report.floatB.sendReplyHover.pixelRatio}`
    }
  }));
  assert.ok(report.coldA.newTopic.pixelRatio >= 4.5);
  assert.ok(report.floatA.unread.pixelRatio >= 4.5);
  assert.ok(report.floatB.unread.pixelRatio >= 4.5);
});

test('W55-03: 修复 1B — 配额看板 .pace-pill 跨极性常态/悬停真像素验收及 4 调色板十档与无权限/未知/耗尽全覆盖', { timeout: 90000 }, async (t) => {
  const engine = loadThemeSurfaceEngine();
  const themeA = buildThemePayload(engine, '#18181c', '#ffffff');
  const themeB = buildThemePayload(engine, '#ffffff', '#18181c');
  const quotaSrc = fs.readFileSync(QUOTA_SRC_PATH, 'utf8');
  const stylesCss = fs.readFileSync(STYLES_CSS_PATH, 'utf8');

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W55 Fix 1B Quota Pace Pill Contrast</title>
<style>
  html, body { margin: 0; padding: 0; width: 1500px; height: 1000px; background: #18181c; font-family: system-ui, sans-serif; }
  #ag-context-meter { display: block; width: 680px; margin: 20px; }
</style>
</head>
<body>
  <div id="ag-context-meter" data-theme="dark"></div>
  <script src="/quota-board.js"></script>
</body>
</html>`;

  const result = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/quota-board.js': { contentType: 'application/javascript; charset=utf-8', body: `(() => {\nconst currentPanelLanguage = 'en';\nconst t = (k) => {\n  if (k === 'quota.pace.overburn') return 'overburn';\n  if (k === 'quota.pace.surplus') return 'surplus';\n  if (k === 'quota.pace.fast') return 'fast';\n  if (k === 'quota.pace.balanced') return 'balanced';\n  return k;\n};\nconst formatCountdownMsCompact = (ms) => {\n  const s = Math.max(0, Math.floor(Number(ms || 0) / 1000));\n  const h = Math.floor(s / 3600);\n  const m = Math.floor((s % 3600) / 60);\n  return h + 'h ' + m + 'm';\n};\nconst host = document.getElementById('ag-context-meter');\n${quotaSrc}\nwindow.__QB_API__ = { createQuotaBoardController, buildQuotaBoardItemsFromView, resolveDecileSpec, POOL_PALETTES };\n})();` }
    },
    async (ctx) => {
      const { evaluate, mouseMove, dpr } = ctx;
      await evaluate(`(() => {
        const host = document.getElementById('ag-context-meter');
        const sr = host.attachShadow({ mode: 'open' });
        const st = document.createElement('style');
        st.textContent = ${JSON.stringify(stylesCss)};
        sr.appendChild(st);
        const panel = document.createElement('div');
        panel.id = 'panel-quota';
        panel.innerHTML = '<div class="quota-panel"><div class="quota-board" id="qb-root"></div></div>';
        sr.appendChild(panel);
        window.__qbShadow = sr;
        window.__qbEl = sr.getElementById('qb-root');
        window.__applyQuotaTheme = (payload) => {
          const de = document.documentElement;
          host.setAttribute('data-theme', payload.hostTheme);
          if (payload.panelTone) host.setAttribute('data-panel-tone', payload.panelTone);
          else host.removeAttribute('data-panel-tone');
          de.setAttribute('data-theme', payload.hostTheme);
          de.setAttribute('data-ag-popover-tone', payload.popoverTone);
          const t = payload.tokens;
          const vars = {
            '--ag-unified-bg': payload.customPanelBg || t.rawHostBg,
            '--ag-custom-panel-bg': payload.customPanelBg,
            '--ag-host-bg': t.rawHostBg,
            '--ag-host-fg': t.fg,
            '--ag-host-fg-secondary': t.secondary,
            '--ag-host-fg-muted': t.muted,
            '--ag-host-card': t.card,
            '--ag-panel-card': t.panelCard || t.card,
            '--ag-panel-surface': t.panelSurface || t.surface,
            '--ag-panel-inset': t.panelInset || t.inset,
            '--ag-panel-elevated': t.panelElevated || t.elevated,
            '--ag-panel-popover-bg': t.popoverBg,
            '--ag-panel-popover-fg': payload.customPanelBg ? t.fg : '',
            '--ag-host-border': t.border
          };
          for (const node of [host, de]) {
            for (const [k, v] of Object.entries(vars)) {
              if (v) node.style.setProperty(k, v);
              else node.style.removeProperty(k);
            }
          }
          window.dispatchEvent(new CustomEvent('ag-host-theme-palette-change'));
        };
        window.__qbCtrl = window.__QB_API__.createQuotaBoardController(window.__qbEl, { document, uidPrefix: 'w55' });
        const now = Date.now();
        window.__qbNow = now;
        const view = {
          pools: [
            {
              poolKey: 'shared_gemini_main',
              label: 'Gemini 3.x',
              buckets: [
                { bucketId: 'gemini-weekly', windowKey: 'weekly', remainingFraction: 0.25, resetAtMs: now + 320544000, windowSec: 604800 },
                { bucketId: 'gemini-5h', windowKey: '5h', remainingFraction: 0.70, resetAtMs: now + 9540000, windowSec: 18000 }
              ]
            }
          ]
        };
        window.__qbItems = window.__QB_API__.buildQuotaBoardItemsFromView(view, now).items;
      })()`);

      const checkRealRow = async (themeObj, label) => {
        await evaluate(`window.__applyQuotaTheme(${JSON.stringify(themeObj)}); window.__qbCtrl.syncStatic(window.__qbItems, { force: true });`);
        await delay(80);
        await mouseMove(2, 2);
        await delay(30);
        const normalWeekly = await measureTextContrastByPngDiff(ctx, 'window.__qbShadow.querySelector("[data-row-id=\\"gemini-7d\\"] .pace-pill")', dpr);
        const normalShort = await measureTextContrastByPngDiff(ctx, 'window.__qbShadow.querySelector("[data-row-id=\\"gemini-5h\\"] .pace-pill")', dpr);

        const weeklyRowPt = await evaluate(`(() => {
          const r = window.__qbShadow.querySelector('[data-row-id="gemini-7d"]').getBoundingClientRect();
          return { x: r.left + 20, y: r.top + r.height / 2 };
        })()`);
        await mouseMove(weeklyRowPt.x, weeklyRowPt.y);
        await delay(60);
        const hoverWeekly = await measureTextContrastByPngDiff(ctx, 'window.__qbShadow.querySelector("[data-row-id=\\"gemini-7d\\"] .pace-pill")', dpr);
        await mouseMove(2, 2);

        const pillStyles = await evaluate(`(() => {
          const pill = window.__qbShadow.querySelector('[data-row-id="gemini-7d"] .pace-pill');
          const pill5h = window.__qbShadow.querySelector('[data-row-id="gemini-5h"] .pace-pill');
          return {
            text: pill.textContent,
            text5h: pill5h.textContent,
            bg: pill.style.backgroundColor,
            border: pill.style.borderColor,
            color: pill.style.color
          };
        })()`);

        assert.ok(pillStyles.text.includes('-28%'), `${label}: expected overburn -28%, got ${pillStyles.text}`);
        assert.ok(pillStyles.text5h.includes('+17%'), `${label}: expected surplus +17%, got ${pillStyles.text5h}`);

        for (const [name, m] of Object.entries({ normalWeekly, hoverWeekly, normalShort })) {
          assert.ok(m.changedPixels > 0, `${label}.${name} expected visible pixels`);
          assert.ok(m.pixelRatio >= 4.5, `${label}.${name} pixel contrast ${m.pixelRatio} < 4.5 (${m.fgHex}/${m.bgHex})`);
          assert.ok(m.computedRatioVsMeasuredBg >= 4.5, `${label}.${name} computed contrast ${m.computedRatioVsMeasuredBg} < 4.5`);
        }
        return { normalWeekly, hoverWeekly, normalShort, pillStyles };
      };

      const checkA = await checkRealRow(themeA, 'quotaThemeA');
      const checkB = await checkRealRow(themeB, 'quotaThemeB');

      const matrixSummary = await evaluate(`(() => {
        const palettes = ['gemini-7d', 'gemini-5h', 'shared-7d', 'shared-5h'];
        const themes = [
          { name: 'A', payload: ${JSON.stringify(themeA)} },
          { name: 'B', payload: ${JSON.stringify(themeB)} }
        ];
        const parseRgba = (raw) => {
          const s = String(raw || '').trim();
          const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
          if (hex) {
            const f = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1];
            const n = parseInt(f, 16);
            return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
          }
          const m = s.match(/^rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:\\s*[,/]\\s*([\\d.]+))?\\s*\\)$/i);
          if (!m) return null;
          return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
        };
        const comp = (fg, bg) => {
          const a = fg.a == null ? 1 : fg.a;
          return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
        };
        const lum = (c) => {
          const lin = (v) => {
            const s = Math.max(0, Math.min(255, v)) / 255;
            return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
        };
        const contrast = (fg, bg) => {
          const l1 = lum(fg);
          const l2 = lum(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        let minRatio = Infinity;
        let worstCase = null;
        let checked = 0;

        for (const th of themes) {
          window.__applyQuotaTheme(th.payload);
          const rowBg = parseRgba(th.payload.customPanelBg || th.payload.tokens.rawHostBg);
          const hoverBg = parseRgba(th.payload.tokens.panelCard || th.payload.tokens.card);
          for (const pal of palettes) {
            const cases = [];
            for (let step = 1; step <= 10; step += 1) {
              cases.push({ label: 'step-' + step, pct: step === 1 ? 5 : step * 10 - 5, opts: {} });
            }
            cases.push({ label: 'zero', pct: 0, opts: {} });
            cases.push({ label: 'unknown', pct: null, opts: { unknown: true } });
            cases.push({ label: 'noPermission', pct: null, opts: { noPermission: true } });
            for (const c of cases) {
              const spec = window.__QB_API__.resolveDecileSpec(pal, c.pct, { ...c.opts, boardEl: window.__qbEl });
              const pillBgRgba = parseRgba(spec.pillBg);
              const pillTextRgba = parseRgba(spec.pillText);
              const effNormal = comp(pillBgRgba, rowBg);
              const effHover = comp(pillBgRgba, hoverBg);
              const rNormal = contrast(pillTextRgba, effNormal);
              const rHover = contrast(pillTextRgba, effHover);
              const worst = Math.min(rNormal, rHover);
              checked += 1;
              if (worst < minRatio) {
                minRatio = worst;
                worstCase = {
                  theme: th.name,
                  palette: pal,
                  state: c.label,
                  pillText: spec.pillText,
                  pillBg: spec.pillBg,
                  rNormal: Number(rNormal.toFixed(3)),
                  rHover: Number(rHover.toFixed(3))
                };
              }
            }
          }
        }
        return { checked, minRatio: Number(minRatio.toFixed(3)), worstCase };
      })()`);

      assert.equal(matrixSummary.checked, 4 * 13 * 2, 'Must verify all 4 palettes x (10 deciles + zero + unknown + noPermission) x 2 themes');
      assert.ok(matrixSummary.minRatio >= 4.5, `Matrix min contrast ${matrixSummary.minRatio} < 4.5: ${JSON.stringify(matrixSummary.worstCase)}`);
      return { checkA, checkB, matrixSummary };
    },
    { readyExpr: 'Boolean(window.__QB_API__)' }
  );

  t.diagnostic(JSON.stringify({
    quotaA: {
      weekly: `${result.checkA.normalWeekly.fgHex}/${result.checkA.normalWeekly.bgHex}=${result.checkA.normalWeekly.pixelRatio}`,
      weeklyHover: `${result.checkA.hoverWeekly.fgHex}/${result.checkA.hoverWeekly.bgHex}=${result.checkA.hoverWeekly.pixelRatio}`,
      short5h: `${result.checkA.normalShort.fgHex}/${result.checkA.normalShort.bgHex}=${result.checkA.normalShort.pixelRatio}`,
      pillStyles: result.checkA.pillStyles
    },
    quotaB: {
      weekly: `${result.checkB.normalWeekly.fgHex}/${result.checkB.normalWeekly.bgHex}=${result.checkB.normalWeekly.pixelRatio}`,
      weeklyHover: `${result.checkB.hoverWeekly.fgHex}/${result.checkB.hoverWeekly.bgHex}=${result.checkB.hoverWeekly.pixelRatio}`,
      short5h: `${result.checkB.normalShort.fgHex}/${result.checkB.normalShort.bgHex}=${result.checkB.normalShort.pixelRatio}`
    },
    matrixSummary: result.matrixSummary
  }));
  assert.equal(result.checkA.pillStyles.bg, 'rgba(29, 134, 97, 0.1)', 'Theme A weekly pillBg must remain unchanged');
  assert.equal(result.checkA.pillStyles.border, 'rgba(29, 134, 97, 0.32)', 'Theme A weekly pillBorder must remain unchanged');
  assert.ok(result.checkA.normalWeekly.pixelRatio >= 4.5);
  assert.ok(result.checkA.hoverWeekly.pixelRatio >= 4.5);
  assert.ok(result.matrixSummary.minRatio >= 4.5);
});

test('W55-04: 修复 2 — 社区 304 静默刷新与同话题 200 新增回复下 4 类输入框同一节点、0 抖动、backward 方向、Shift+ArrowLeft 与双轴滚动', { timeout: 90000 }, async (t) => {
  const communitySrc = fs.readFileSync(COMMUNITY_SRC_PATH, 'utf8');
  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W55 Fix 2 Community Silent Refresh Input Preservation</title>
<style>
  html, body { margin: 0; padding: 0; width: 1500px; height: 1000px; background: #18181c; color: #ececef; font-family: system-ui, sans-serif; }
  aside[data-testid="left-sidebar"] { width: 240px; height: 1000px; }
</style>
</head>
<body>
  <aside data-testid="left-sidebar">
    <button type="button" data-testid="plugins-button"><span>Plugins</span></button>
  </aside>
  <script src="/community-lounge.js"></script>
</body>
</html>`;

  const result = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/community-lounge.js': { contentType: 'application/javascript; charset=utf-8', body: communitySrc }
    },
    async ({ evaluate, pressKey }) => {
      await evaluate(`(() => {
        ${buildSyntheticThreadsScript()}
        window.__w55PollMode = 'initial200';
        window.__w55ReplyCounter = 1;
        window.__clCtrl = window.AGCommunityLounge.createCommunityLoungeController({
          document,
          window,
          lang: 'en',
          resolveTheme: () => 'dark',
          fetchLoungeFeed: async (payload) => {
            if (window.__w55PollMode === '304') {
              return { ok: true, status: 304, notModified: true, authReady: true, syncedAt: Date.now() };
            }
            if (payload.mode === 'thread') {
              const num = Number(payload.number || 90001);
              return {
                ok: true,
                status: 200,
                authReady: true,
                thread: window.__w55Threads.find((x) => x.number === num) || window.__w55Threads[0],
                comments: window.__w55CommentsByThread[num] || [],
                totalComments: (window.__w55CommentsByThread[num] || []).length,
                syncedAt: Date.now()
              };
            }
            return {
              ok: true,
              status: 200,
              authReady: true,
              threads: window.__w55Threads,
              recentComments: window.__w55CommentsByThread[90001] || [],
              openIssuesCount: 6,
              openPrsCount: 2,
              syncedAt: Date.now()
            };
          }
        });
        window.__clCtrl.syncMount();
        window.__clCtrl.openFullPage();
        window.__w55DraftMulti = Array.from({ length: 95 }, (_, i) => 'Message line ' + i + ' 0000000000').join('\\n');
        window.__w55DraftSingle = Array.from({ length: 95 }, (_, i) => 'Message line ' + i + ' 0000000000').join(' ');
      })()`);

      await delay(180);

      const verifyField = async (label, setupExpr, selectorExpr, isSingleLine) => {
        await evaluate(setupExpr);
        await delay(80);
        const initInfo = await evaluate(`(() => {
          const el = (${selectorExpr});
          if (!el) return null;
          window.__w55TargetEl = el;
          el.focus();
          el.value = ${isSingleLine ? 'window.__w55DraftSingle' : 'window.__w55DraftMulti'};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.setSelectionRange(780, 814, 'backward');
          if (${isSingleLine ? 'true' : 'false'}) {
            el.scrollLeft = 4400;
          } else {
            el.scrollTop = 480;
          }
          window.__w55InitScrollTop = el.scrollTop;
          window.__w55InitScrollLeft = el.scrollLeft;
          window.__w55FocusOut = 0;
          window.__w55FocusIn = 0;
          el.addEventListener('focusout', () => { window.__w55FocusOut += 1; });
          el.addEventListener('focusin', () => { window.__w55FocusIn += 1; });
          return {
            len: el.value.length,
            start: el.selectionStart,
            end: el.selectionEnd,
            dir: el.selectionDirection,
            scrollTop: el.scrollTop,
            scrollLeft: el.scrollLeft
          };
        })()`);
        assert.ok(initInfo, `${label}: input element must exist`);
        assert.equal(initInfo.len, 2554, `${label}: expected draft length 2554`);
        assert.equal(initInfo.dir, 'backward');

        await evaluate(`(async () => {
          window.__w55PollMode = '304';
          for (let i = 0; i < 3; i += 1) {
            await window.__clCtrl.syncHubIndex({ force: false, silent: true });
          }
        })()`);
        await delay(200);

        const after304 = await evaluate(`(() => {
          const cur = (${selectorExpr});
          return {
            sameNode: cur === window.__w55TargetEl,
            isActive: document.activeElement === window.__w55TargetEl,
            focusOut: window.__w55FocusOut,
            focusIn: window.__w55FocusIn,
            len: cur.value.length,
            sameText: cur.value === (${isSingleLine ? 'window.__w55DraftSingle' : 'window.__w55DraftMulti'}),
            start: cur.selectionStart,
            end: cur.selectionEnd,
            dir: cur.selectionDirection,
            scrollTop: cur.scrollTop,
            scrollLeft: cur.scrollLeft
          };
        })()`);

        assert.equal(after304.sameNode, true, `${label} after 3x304: must retain exact DOM node`);
        assert.equal(after304.isActive, true, `${label} after 3x304: must keep activeElement`);
        assert.equal(after304.focusOut, 0, `${label} after 3x304: focusout must be 0`);
        assert.equal(after304.focusIn, 0, `${label} after 3x304: focusin must be 0`);
        assert.equal(after304.len, 2554);
        assert.equal(after304.sameText, true);
        assert.equal(after304.start, 780);
        assert.equal(after304.end, 814);
        assert.equal(after304.dir, 'backward');
        if (isSingleLine) {
          assert.equal(after304.scrollLeft, initInfo.scrollLeft, `${label} after 3x304: scrollLeft must stay intact`);
        } else {
          assert.equal(after304.scrollTop, initInfo.scrollTop, `${label} after 3x304: scrollTop must stay intact`);
        }

        await evaluate(`(async () => {
          window.__w55PollMode = '200';
          window.__w55ReplyCounter += 1;
          const rid = 990000 + window.__w55ReplyCounter;
          window.__w55CommentsByThread[90001].push({
            id: 'c-90001-' + window.__w55ReplyCounter,
            commentId: rid,
            threadNumber: 90001,
            floor: window.__w55CommentsByThread[90001].length + 1,
            author: 'live_peer',
            authorAssociation: 'NONE',
            createdMs: Date.now(),
            body: 'Live 200 reply #' + window.__w55ReplyCounter,
            markdownBody: 'Live 200 reply #' + window.__w55ReplyCounter,
            htmlUrl: 'https://github.com/elvisc06/antigravity-context-viewer/issues/90001#issuecomment-' + rid,
            reactionsCount: 0
          });
          window.__w55Threads[0].commentsCount = window.__w55CommentsByThread[90001].length;
          window.__w55Threads[0].updatedMs = Date.now();
          await window.__clCtrl.syncHubIndex({ force: false, silent: true });
          await window.__clCtrl.loadThread(90001, { force: true, silent: true });
        })()`);
        await delay(200);

        const after200 = await evaluate(`(() => {
          const cur = (${selectorExpr});
          return {
            sameNode: cur === window.__w55TargetEl,
            isActive: document.activeElement === window.__w55TargetEl,
            focusOut: window.__w55FocusOut,
            focusIn: window.__w55FocusIn,
            len: cur.value.length,
            sameText: cur.value === (${isSingleLine ? 'window.__w55DraftSingle' : 'window.__w55DraftMulti'}),
            start: cur.selectionStart,
            end: cur.selectionEnd,
            dir: cur.selectionDirection,
            scrollTop: cur.scrollTop,
            scrollLeft: cur.scrollLeft
          };
        })()`);

        assert.equal(after200.sameNode, true, `${label} after 200 new reply: must retain exact DOM node`);
        assert.equal(after200.isActive, true, `${label} after 200 new reply: must keep activeElement`);
        assert.equal(after200.focusOut, 0, `${label} after 200 new reply: focusout must be 0`);
        assert.equal(after200.focusIn, 0, `${label} after 200 new reply: focusin must be 0`);
        assert.equal(after200.len, 2554);
        assert.equal(after200.sameText, true);
        assert.equal(after200.start, 780);
        assert.equal(after200.end, 814);
        assert.equal(after200.dir, 'backward');
        if (isSingleLine) {
          assert.equal(after200.scrollLeft, initInfo.scrollLeft);
        } else {
          assert.equal(after200.scrollTop, initInfo.scrollTop);
        }

        await pressKey('ArrowLeft', 'ArrowLeft', 37, 8);
        const afterKey = await evaluate(`(() => {
          const cur = (${selectorExpr});
          return { start: cur.selectionStart, end: cur.selectionEnd, dir: cur.selectionDirection };
        })()`);
        assert.equal(afterKey.start, 779, `${label}: Shift+ArrowLeft must extend backward selection to 779`);
        assert.equal(afterKey.end, 814, `${label}: Shift+ArrowLeft end must remain 814`);

        return { initInfo, after304, after200, afterKey };
      };

      const fullComposerRes = await verifyField(
        'fullpage-composer',
        'window.__clCtrl.openFullPage();',
        'document.querySelector("#ag-community-lounge-page textarea[data-composer-thread]")',
        false
      );

      const issueDrawerRes = await verifyField(
        'issue-body',
        'document.querySelector("#ag-community-lounge-page [data-action=\\"open-new-issue-drawer\\"]").click();',
        'document.querySelector("#ag-community-lounge-page [data-field=\\"issue-body\\"]")',
        false
      );

      const prDrawerRes = await verifyField(
        'pr-body',
        'document.querySelector("#ag-community-lounge-page [data-action=\\"open-new-pr-drawer\\"]").click();',
        'document.querySelector("#ag-community-lounge-page [data-field=\\"pr-body\\"]")',
        false
      );

      const floatingInputRes = await verifyField(
        'floating-composer',
        'window.__clCtrl.detachToFloatingCard({ collapsed: false });',
        'document.querySelector("#ag-community-floating-card input[data-composer-thread]")',
        true
      );

      const edgeCases = await evaluate(`(async () => {
        window.__clCtrl.openFullPage();
        const backBtn = document.querySelector('#ag-community-lounge-page [data-action="cancel-drawer"]');
        if (backBtn) backBtn.click();
        const ta = document.querySelector('#ag-community-lounge-page textarea[data-composer-thread]');
        ta.focus();
        ta.value = window.__w55DraftMulti;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.setSelectionRange(780, 814, 'backward');
        ta.scrollTop = 950;
        const initOpScroll = ta.scrollTop;
        const opToggle1 = document.querySelector('#ag-community-lounge-page [data-action="toggle-op-expand"]');
        if (opToggle1) opToggle1.click();
        const opToggle2 = document.querySelector('#ag-community-lounge-page [data-action="toggle-op-expand"]');
        if (opToggle2) opToggle2.click();
        const opToggleSame = document.querySelector('#ag-community-lounge-page textarea[data-composer-thread]') === ta;
        const opToggleDir = ta.selectionDirection;
        const opToggleScroll = ta.scrollTop;

        let selCallsDuringIme = 0;
        const origSetSel = ta.setSelectionRange.bind(ta);
        ta.setSelectionRange = (...args) => {
          selCallsDuringIme += 1;
          return origSetSel(...args);
        };
        ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'ni' }));
        window.__w55PollMode = '304';
        await window.__clCtrl.syncHubIndex({ force: false, silent: true });
        window.__w55PollMode = '200';
        await window.__clCtrl.syncHubIndex({ force: false, silent: true });
        const imeSameNode = document.querySelector('#ag-community-lounge-page textarea[data-composer-thread]') === ta;
        ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'ni' }));
        ta.setSelectionRange = origSetSel;

        const searchEl = document.querySelector('#ag-community-lounge-page [data-action="search-threads"]');
        searchEl.focus();
        window.__w55PollMode = '200';
        await window.__clCtrl.syncHubIndex({ force: false, silent: true });
        const keptMovedFocus = document.activeElement === searchEl;

        const threadBtn = document.querySelector('#ag-community-lounge-page [data-thread-number="90002"]');
        if (threadBtn) threadBtn.click();
        const switchedThreadAttr = document.querySelector('#ag-community-lounge-page textarea[data-composer-thread]')?.getAttribute('data-composer-thread');

        return {
          opToggleSame,
          opToggleDir,
          opToggleScroll,
          initOpScroll,
          imeSameNode,
          selCallsDuringIme,
          keptMovedFocus,
          switchedThreadAttr
        };
      })()`);

      assert.equal(edgeCases.opToggleSame, true);
      assert.equal(edgeCases.opToggleDir, 'backward');
      assert.equal(edgeCases.opToggleScroll, edgeCases.initOpScroll);
      assert.equal(edgeCases.imeSameNode, true);
      assert.equal(edgeCases.selCallsDuringIme, 0);
      assert.equal(edgeCases.keptMovedFocus, true);
      assert.equal(edgeCases.switchedThreadAttr, '90002');

      return { fullComposerRes, issueDrawerRes, prDrawerRes, floatingInputRes, edgeCases };
    },
    { readyExpr: 'Boolean(window.AGCommunityLounge)' }
  );

  t.diagnostic(JSON.stringify({
    fullComposer: { after304: result.fullComposerRes.after304, after200: result.fullComposerRes.after200, afterKey: result.fullComposerRes.afterKey },
    issueBody: { after304: result.issueDrawerRes.after304, after200: result.issueDrawerRes.after200, afterKey: result.issueDrawerRes.afterKey },
    prBody: { after304: result.prDrawerRes.after304, after200: result.prDrawerRes.after200, afterKey: result.prDrawerRes.afterKey },
    floatingInput: { after304: result.floatingInputRes.after304, after200: result.floatingInputRes.after200, afterKey: result.floatingInputRes.afterKey },
    edgeCases: result.edgeCases
  }));
  assert.equal(result.floatingInputRes.afterKey.start, 779);
});

test('W55-05: 修复 3 — 社区弹幕轨道与测速 crossover 等待圆点在轻量省内存模式及隐藏暂停下的合成层卸载与恢复', { timeout: 90000 }, async (t) => {
  const communitySrc = fs.readFileSync(COMMUNITY_SRC_PATH, 'utf8');
  const speedSrc = fs.readFileSync(SPEED_SRC_PATH, 'utf8');

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<title>W55 Fix 3 Lite Mode & Hidden Pause Compositor Unload</title>
<style>
  html, body { margin: 0; padding: 0; width: 1500px; height: 1000px; background: #18181c; color: #ececef; font-family: system-ui, sans-serif; display: flex; }
  aside[data-testid="left-sidebar"] { width: 220px; height: 1000px; flex-shrink: 0; }
  #speed-stage-wrap { flex: 1 1 auto; display: flex; flex-direction: column; gap: 8px; padding: 8px; overflow: auto; }
  #speed-plain-host { width: 960px; height: 460px; flex-shrink: 0; }
  #speed-shadow-host { width: 960px; height: 460px; flex-shrink: 0; }
</style>
</head>
<body>
  <div id="ag-context-meter" data-theme="dark"></div>
  <aside data-testid="left-sidebar">
    <button type="button" data-testid="plugins-button"><span>Plugins</span></button>
  </aside>
  <div id="speed-stage-wrap">
    <div id="speed-plain-host"></div>
    <div id="speed-shadow-host"></div>
  </div>
  <script src="/community-lounge.js"></script>
  <script src="/model-speed-compare.js"></script>
</body>
</html>`;

  const report = await withHeadlessChromium(
    {
      '/': { contentType: 'text/html; charset=utf-8', body: html },
      '/community-lounge.js': { contentType: 'application/javascript; charset=utf-8', body: communitySrc },
      '/model-speed-compare.js': { contentType: 'application/javascript; charset=utf-8', body: speedSrc }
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

      const inspectCompositingReasonsForSelector = async (selector) => {
        const evalRes = await cdp.send('Runtime.evaluate', {
          expression: `Array.from(document.querySelectorAll(${JSON.stringify(selector)}))`,
          objectGroup: 'w55-layers'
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
        await cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'w55-layers' }).catch(() => {});
        const reasonsByNode = [];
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
          reasonsByNode.push({ backendNodeId: bid, layerCount: matched.length, reasons });
        }
        return reasonsByNode;
      };

      await evaluate(`(() => {
        ${buildSyntheticThreadsScript()}
        window.__waitTwoFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        window.__countRunningInfinite = (root) => {
          if (!root || typeof root.getAnimations !== 'function') return [];
          return root.getAnimations({ subtree: true })
            .filter((a) => a.playState === 'running' && a.effect && a.effect.getTiming().iterations === Infinity)
            .map((a) => ({
              name: a.animationName || '',
              currentTime: Number(a.currentTime || 0),
              playbackRate: Number(a.playbackRate || 1),
              transform: a.effect.target ? getComputedStyle(a.effect.target).transform : ''
            }));
        };
        window.__sampleTrackMatrix = (selector) => {
          return Array.from(document.querySelectorAll(selector)).map((tr) => {
            const cs = getComputedStyle(tr);
            return { transform: cs.transform, willChange: cs.willChange, backface: cs.backfaceVisibility, anim: cs.animationName };
          });
        };
        window.__setLiteAttrs = (enabled) => {
          const meter = document.getElementById('ag-context-meter');
          for (const node of [document.documentElement, document.body, meter]) {
            if (!node) continue;
            if (enabled) node.setAttribute('data-ag-lite-mode', 'true');
            else node.removeAttribute('data-ag-lite-mode');
          }
        };
        window.__dispatchLiteEvent = (enabled) => {
          const ev = new CustomEvent('ag-lite-mode-change', { detail: { enabled } });
          window.dispatchEvent(ev);
          document.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled } }));
        };
        window.__mountCommunityCtrl = () => {
          if (window.__clCtrl) window.__clCtrl.destroy();
          window.__clCtrl = window.AGCommunityLounge.createCommunityLoungeController({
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
                  thread: window.__w55Threads[0],
                  comments: window.__w55CommentsByThread[90001],
                  totalComments: 1,
                  syncedAt: Date.now()
                };
              }
              return {
                ok: true,
                status: 200,
                authReady: true,
                threads: window.__w55Threads,
                recentComments: window.__w55CommentsByThread[90001],
                openIssuesCount: 6,
                openPrsCount: 2,
                syncedAt: Date.now()
              };
            }
          });
          window.__clCtrl.syncMount();
        };
      })()`);

      await evaluate(`(async () => {
        window.__setLiteAttrs(true);
        window.__mountCommunityCtrl();
        window.__clCtrl.openFullPage();
        await window.__waitTwoFrames();
      })()`);
      await delay(100);

      const coldLiteFull = await evaluate(`(async () => {
        const s1 = { ts: performance.now(), anims: window.__countRunningInfinite(document.getElementById('ag-community-lounge-page')), tracks: window.__sampleTrackMatrix('#ag-community-lounge-page .ag-cl-marquee-track') };
        await new Promise((r) => setTimeout(r, 640));
        const s2 = { ts: performance.now(), anims: window.__countRunningInfinite(document.getElementById('ag-community-lounge-page')), tracks: window.__sampleTrackMatrix('#ag-community-lounge-page .ag-cl-marquee-track') };
        return { s1, s2 };
      })()`);
      assert.equal(coldLiteFull.s1.anims.length, 0, 'Cold lite fullpage running+infinite must be 0');
      assert.equal(coldLiteFull.s2.anims.length, 0, 'Cold lite fullpage running+infinite after 640ms must be 0');
      assert.ok(coldLiteFull.s2.ts - coldLiteFull.s1.ts >= 600);
      assert.deepEqual(coldLiteFull.s2.tracks, coldLiteFull.s1.tracks, 'Cold lite tracks must not shift');

      const coldLiteFullReasons = await inspectCompositingReasonsForSelector('#ag-community-lounge-page .ag-cl-marquee-track');
      const forbiddenReasons = ['ActiveTransformAnimation', 'WillChangeTransform', 'Trivial3DTransform', 'BackfaceVisibilityHidden'];
      for (const entry of coldLiteFullReasons) {
        for (const r of forbiddenReasons) {
          assert.equal(
            entry.reasons.some((x) => String(x).toLowerCase().includes(r.toLowerCase())),
            false,
            `Cold lite fullpage track must not carry ${r}: ${JSON.stringify(entry)}`
          );
        }
      }

      await evaluate(`(async () => {
        window.__setLiteAttrs(false);
        window.__dispatchLiteEvent(false);
        window.__mountCommunityCtrl();
        window.__clCtrl.openFullPage();
        await window.__waitTwoFrames();
      })()`);
      await delay(100);
      const normalFullAnims = await evaluate('window.__countRunningInfinite(document.getElementById("ag-community-lounge-page"))');
      assert.ok(normalFullAnims.length >= 2, 'Normal mode fullpage should run marquee tracks');

      await evaluate(`(async () => {
        window.__dispatchLiteEvent(true);
        await window.__waitTwoFrames();
        const speedBtn = document.querySelector('#ag-community-lounge-page [data-ticker-speed="1.5"]');
        if (speedBtn) speedBtn.click();
        const pauseBtn = document.querySelector('#ag-community-lounge-page [data-action="toggle-pause"]');
        if (pauseBtn) { pauseBtn.click(); pauseBtn.click(); }
        await window.__waitTwoFrames();
      })()`);

      const hotLiteFull = await evaluate(`(async () => {
        const s1 = { ts: performance.now(), anims: window.__countRunningInfinite(document.getElementById('ag-community-lounge-page')), tracks: window.__sampleTrackMatrix('#ag-community-lounge-page .ag-cl-marquee-track') };
        await new Promise((r) => setTimeout(r, 640));
        const s2 = { ts: performance.now(), anims: window.__countRunningInfinite(document.getElementById('ag-community-lounge-page')), tracks: window.__sampleTrackMatrix('#ag-community-lounge-page .ag-cl-marquee-track') };
        return { s1, s2 };
      })()`);
      assert.equal(hotLiteFull.s1.anims.length, 0, 'Hot lite fullpage after 1.5x & pause/resume toggle must stay 0');
      assert.equal(hotLiteFull.s2.anims.length, 0);
      assert.deepEqual(hotLiteFull.s2.tracks, hotLiteFull.s1.tracks);

      const hotLiteFullReasons = await inspectCompositingReasonsForSelector('#ag-community-lounge-page .ag-cl-marquee-track');
      for (const entry of hotLiteFullReasons) {
        for (const r of forbiddenReasons) {
          assert.equal(entry.reasons.some((x) => String(x).toLowerCase().includes(r.toLowerCase())), false);
        }
      }

      await evaluate(`(async () => {
        window.__clCtrl.detachToFloatingCard({ collapsed: false });
        await window.__waitTwoFrames();
      })()`);
      const hotLiteFloat = await evaluate(`(async () => {
        const fc = document.getElementById('ag-community-floating-card');
        const s1 = { ts: performance.now(), anims: window.__countRunningInfinite(fc), tracks: window.__sampleTrackMatrix('#ag-community-floating-card .ag-cl-marquee-track') };
        await new Promise((r) => setTimeout(r, 640));
        const s2 = { ts: performance.now(), anims: window.__countRunningInfinite(fc), tracks: window.__sampleTrackMatrix('#ag-community-floating-card .ag-cl-marquee-track') };
        return { s1, s2 };
      })()`);
      assert.equal(hotLiteFloat.s1.anims.length, 0, 'Lite floating expanded running+infinite must be 0');
      assert.equal(hotLiteFloat.s2.anims.length, 0);
      assert.deepEqual(hotLiteFloat.s2.tracks, hotLiteFloat.s1.tracks);

      const hotLiteFloatReasons = await inspectCompositingReasonsForSelector('#ag-community-floating-card .ag-cl-marquee-track');
      for (const entry of hotLiteFloatReasons) {
        for (const r of forbiddenReasons) {
          assert.equal(entry.reasons.some((x) => String(x).toLowerCase().includes(r.toLowerCase())), false);
        }
      }

      await evaluate(`(async () => {
        const colBtn = document.querySelector('#ag-community-floating-card [data-action="toggle-floating-collapse"]');
        if (colBtn) colBtn.click();
        await window.__waitTwoFrames();
      })()`);
      const liteFloatCollapsedAnims = await evaluate('window.__countRunningInfinite(document.getElementById("ag-community-floating-card"))');
      assert.equal(liteFloatCollapsedAnims.length, 0);

      await evaluate(`(async () => {
        window.__clCtrl.openFullPage();
        window.__dispatchLiteEvent(false);
        await window.__waitTwoFrames();
      })()`);
      const restoredFullAnims = await evaluate('window.__countRunningInfinite(document.getElementById("ag-community-lounge-page"))');
      assert.ok(restoredFullAnims.length >= 2, 'Exiting lite mode must restore marquee tracks when unpaused');
      assert.ok(restoredFullAnims.every((a) => Math.abs(a.playbackRate - 1.5) < 0.01), 'Restored tracks must retain 1.5x speed preference');

      await evaluate(`(async () => {
        const pauseBtn = document.querySelector('#ag-community-lounge-page [data-action="toggle-pause"]');
        if (pauseBtn) pauseBtn.click();
        window.__dispatchLiteEvent(true);
        await window.__waitTwoFrames();
        window.__dispatchLiteEvent(false);
        await window.__waitTwoFrames();
      })()`);
      const userPausedStayStopped = await evaluate('window.__countRunningInfinite(document.getElementById("ag-community-lounge-page"))');
      assert.equal(userPausedStayStopped.length, 0, 'Exiting lite mode while user paused must not resume marquee');

      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
      });
      await evaluate(`(async () => {
        const pauseBtn = document.querySelector('#ag-community-lounge-page [data-action="toggle-pause"]');
        if (pauseBtn) pauseBtn.click();
        window.__dispatchLiteEvent(true);
        await window.__waitTwoFrames();
        window.__dispatchLiteEvent(false);
        await window.__waitTwoFrames();
      })()`);
      const reducedMotionCommunityAnims = await evaluate('window.__countRunningInfinite(document.getElementById("ag-community-lounge-page"))');
      assert.equal(reducedMotionCommunityAnims.length, 0, 'Reduced motion must not resume marquee after exiting lite');

      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
      });
      await evaluate('window.__clCtrl.closeFullPage(); window.__clCtrl.closeFloatingCard();');

      const testSpeedRoot = async (kind) => {
        const setup = await evaluate(`(async () => {
          const now = Date.now();
          const records = [];
          for (let i = 0; i < 20; i += 1) {
            records.push({
              ts: now - (i + 1) * 60000,
              date: '2026-12-25',
              callId: 'w55-a-' + i,
              model: 'Model Alpha Fast',
              source: 'desktop',
              outputTokens: 1200,
              inputTokens: 800,
              ttftSec: 3.5,
              durationSec: 15.5,
              streamingTps: 100
            });
            records.push({
              ts: now - (i + 1) * 60000,
              date: '2026-12-25',
              callId: 'w55-b-' + i,
              model: 'Model Beta Turbo',
              source: 'desktop',
              outputTokens: 1200,
              inputTokens: 800,
              ttftSec: 5.2,
              durationSec: 13.2,
              streamingTps: 150
            });
          }
          let mountEl;
          let animRoot;
          if (${JSON.stringify(kind)} === 'shadow') {
            const host = document.getElementById('speed-shadow-host');
            host.innerHTML = '';
            const sr = host.shadowRoot || host.attachShadow({ mode: 'open' });
            sr.innerHTML = '<div id="sr-spd-box" style="width:940px;height:500px;"></div>';
            mountEl = sr.getElementById('sr-spd-box');
            animRoot = sr;
          } else {
            mountEl = document.getElementById('speed-plain-host');
            mountEl.innerHTML = '';
            mountEl.style.visibility = 'visible';
            animRoot = mountEl;
          }
          window.__spdMountEl = mountEl;
          window.__spdAnimRoot = animRoot;
          window.__spdCtrl = window.AGModelSpeedCompare.mount(mountEl, {
            document,
            window,
            lang: 'en',
            theme: 'dark',
            records
          });
          window.__spdCtrl.setView('crossover');
          await window.__waitTwoFrames();
          window.__spdCtrl.toggleWaterfallRace();
          await new Promise((r) => setTimeout(r, 140));
          const runningBeforeHide = window.__countRunningInfinite(animRoot);
          const diagBeforeHide = window.__spdCtrl.getActiveDiagnostics();
          mountEl.style.visibility = 'hidden';
          await new Promise((r) => setTimeout(r, 460));
          const s1 = { ts: performance.now(), anims: window.__countRunningInfinite(animRoot), diag: window.__spdCtrl.getActiveDiagnostics() };
          await new Promise((r) => setTimeout(r, 620));
          const s2 = { ts: performance.now(), anims: window.__countRunningInfinite(animRoot), diag: window.__spdCtrl.getActiveDiagnostics() };
          mountEl.style.visibility = 'visible';
          await new Promise((r) => setTimeout(r, 160));
          const afterShowNormal = { anims: window.__countRunningInfinite(animRoot), diag: window.__spdCtrl.getActiveDiagnostics() };

          window.__setLiteAttrs(true);
          window.__dispatchLiteEvent(true);
          await window.__waitTwoFrames();
          const liteWhileRunning = {
            anims: window.__countRunningInfinite(animRoot),
            waitingCount: animRoot.querySelectorAll('.ag-spd-mini.is-waiting').length
          };
          window.__setLiteAttrs(false);
          window.__dispatchLiteEvent(false);
          await window.__waitTwoFrames();

          window.__spdCtrl.toggleWaterfallRace();
          await window.__waitTwoFrames();
          mountEl.style.visibility = 'hidden';
          await new Promise((r) => setTimeout(r, 120));
          mountEl.style.visibility = 'visible';
          await new Promise((r) => setTimeout(r, 160));
          const manualPauseAfterShow = {
            anims: window.__countRunningInfinite(animRoot),
            diag: window.__spdCtrl.getActiveDiagnostics()
          };
          return { runningBeforeHide, diagBeforeHide, s1, s2, afterShowNormal, liteWhileRunning, manualPauseAfterShow };
        })()`);

        assert.ok(setup.runningBeforeHide.length >= 1, `${kind}: normal live race should animate waiting dots`);
        assert.equal(setup.s1.diag.pausedByVisibility, true, `${kind}: must mark pausedByVisibility=true`);
        assert.equal(setup.s1.diag.wfRaceRunning, false);
        assert.equal(setup.s1.diag.hasWfRaf, false);
        assert.equal(setup.s1.diag.hasWfWatchdog, false);
        assert.equal(setup.s1.anims.length, 0, `${kind}: hidden pause waiting dot infinite animations must be 0`);
        assert.equal(setup.s2.anims.length, 0, `${kind}: hidden pause after 620ms must stay 0`);
        assert.ok(setup.s2.ts - setup.s1.ts >= 600);
        assert.equal(setup.afterShowNormal.diag.wfRaceRunning, true, `${kind}: normal mode must resume race on show`);
        assert.equal(setup.liteWhileRunning.anims.length, 0, `${kind}: lite mode waiting dot infinite animations must be 0`);
        assert.equal(setup.manualPauseAfterShow.diag.wfRaceRunning, false, `${kind}: manual pause must not auto-resume on show`);
        assert.equal(setup.manualPauseAfterShow.anims.length, 0);

        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
        });
        const reducedSpeed = await evaluate(`(async () => {
          window.__spdCtrl.toggleWaterfallRace();
          await new Promise((r) => setTimeout(r, 140));
          const animsRunning = window.__countRunningInfinite(window.__spdAnimRoot);
          window.__spdMountEl.style.visibility = 'hidden';
          await new Promise((r) => setTimeout(r, 200));
          window.__spdMountEl.style.visibility = 'visible';
          await new Promise((r) => setTimeout(r, 160));
          const animsAfterShow = window.__countRunningInfinite(window.__spdAnimRoot);
          window.__spdCtrl.destroy();
          const diagAfterDestroy = window.__spdCtrl.getActiveDiagnostics();
          return { animsRunning, animsAfterShow, diagAfterDestroy };
        })()`);
        assert.equal(reducedSpeed.animsRunning.length, 0, `${kind}: reduced motion must not run waiting pulse`);
        assert.equal(reducedSpeed.animsAfterShow.length, 0, `${kind}: reduced motion must not resume waiting pulse`);
        assert.equal(reducedSpeed.diagAfterDestroy.activeGlobalListeners, 0, `${kind}: destroy must release all global listeners`);
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
        });

        return { setup, reducedSpeed };
      };

      const speedPlain = await testSpeedRoot('plain');
      const speedShadow = await testSpeedRoot('shadow');

      return {
        coldLiteFullReasons,
        hotLiteFullReasons,
        hotLiteFloatReasons,
        speedPlain,
        speedShadow
      };
    },
    { readyExpr: 'Boolean(window.AGCommunityLounge && window.AGModelSpeedCompare)' }
  );

  t.diagnostic(JSON.stringify({
    coldLiteFullReasons: report.coldLiteFullReasons,
    hotLiteFullReasons: report.hotLiteFullReasons,
    hotLiteFloatReasons: report.hotLiteFloatReasons,
    speedPlainHidden: {
      t1: Math.round(report.speedPlain.setup.s1.ts),
      t2: Math.round(report.speedPlain.setup.s2.ts),
      anims1: report.speedPlain.setup.s1.anims.length,
      anims2: report.speedPlain.setup.s2.anims.length,
      diag: report.speedPlain.setup.s1.diag
    },
    speedShadowHidden: {
      t1: Math.round(report.speedShadow.setup.s1.ts),
      t2: Math.round(report.speedShadow.setup.s2.ts),
      anims1: report.speedShadow.setup.s1.anims.length,
      anims2: report.speedShadow.setup.s2.anims.length,
      diag: report.speedShadow.setup.s1.diag
    }
  }));
  assert.ok(Array.isArray(report.coldLiteFullReasons));
  assert.ok(report.speedShadow.setup.s1.anims.length === 0);
});
