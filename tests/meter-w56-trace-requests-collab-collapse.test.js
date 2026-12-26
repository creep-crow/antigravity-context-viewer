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

const ROOT = path.resolve(__dirname, '..');
const { findBrowserExecutable } = require(path.join(ROOT, 'tests', 'host-settings-browser-fixture.js'));

const TARGET_FILES = [
  'src/renderer/code-block-collapse.js',
  'src/renderer/requests-table.js',
  'src/renderer/execution-trace.js',
  'src/renderer/agent-collab-hub.js',
  'tests/meter-w56-trace-requests-collab-collapse.test.js'
];

const COLORS_SRC_PREFIX = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'colors.js'), 'utf8')
  .split('\n')
  .slice(0, 2410)
  .join('\n');
const STYLES_CSS = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
const UI_FEEDBACK_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'ui-feedback.js'), 'utf8');
const REQ_SORT_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'req-sort-dropdown.js'), 'utf8');
const KERNEL_XRAY_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'kernel-xray.js'), 'utf8');
const CODE_COLLAPSE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'code-block-collapse.js'), 'utf8');
const REQUESTS_TABLE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'requests-table.js'), 'utf8');
const EXECUTION_TRACE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'execution-trace.js'), 'utf8');
const AGENT_COLLAB_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'agent-collab-hub.js'), 'utf8');

function buildInlineI18nScript() {
  const i18nSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'i18n.js'), 'utf8');
  const localesDir = path.join(ROOT, 'src', 'renderer', 'locales');
  const bundles = {};
  for (const f of fs.readdirSync(localesDir).filter((x) => x.endsWith('.json')).sort()) {
    bundles[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(localesDir, f), 'utf8'));
  }
  const slotToken = ['/', '* @INSERT_PANEL_LOCALES *', '/ {}'].join('');
  return i18nSrc.replace(slotToken, () => JSON.stringify(bundles));
}

const I18N_INLINE_SRC = buildInlineI18nScript();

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

  const isAllowedDirective = (txt) => /@(?:ag-ide-exclude-(?:start|end)|INSERT_[A-Z0-9_]+)/.test(txt);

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

  const scanStringChunk = (chunk, startLine, kindPrefix) => {
    let pos = 0;
    while (pos < chunk.length) {
      const hIdx = chunk.indexOf(htmlOpen, pos);
      if (hIdx === -1) break;
      const hEnd = chunk.indexOf(htmlClose, hIdx + 4);
      const raw = hEnd >= 0 ? chunk.slice(hIdx, hEnd + 3) : chunk.slice(hIdx, hIdx + 48);
      if (!isAllowedDirective(raw)) {
        const nlCount = (chunk.slice(0, hIdx).match(/\n/g) || []).length;
        hits.push({ line: startLine + nlCount, kind: `${kindPrefix}_html`, text: raw.slice(0, 80) });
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
        hits.push({ line: startLine + nlCount, kind: `${kindPrefix}_css`, text: raw.slice(0, 80) });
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
        scanStringChunk(src.slice(chunkStart, i), chunkStartLine, 'template');
        i += 1;
        prevTokenType = 'value';
        prevWord = '';
        return;
      }
      if (code === DOLLAR && i + 1 < len && src.charCodeAt(i + 1) === LBRACE) {
        scanStringChunk(src.slice(chunkStart, i), chunkStartLine, 'template');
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
      const strStart = i + 1;
      const strStartLine = line;
      i += 1;
      while (i < len) {
        const sc = src.charCodeAt(i);
        if (sc === BACKSLASH) {
          if (i + 1 < len && src.charCodeAt(i + 1) === NEWLINE) line += 1;
          i += 2;
          continue;
        }
        if (sc === NEWLINE) line += 1;
        if (sc === q) {
          scanStringChunk(src.slice(strStart, i), strStartLine, 'string');
          i += 1;
          break;
        }
        i += 1;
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
        if (!isAllowedDirective(raw)) hits.push({ line, kind: 'js_line', text: raw.slice(0, 80) });
        i = nl >= 0 ? nl : len;
        continue;
      }
      if (next === STAR) {
        const startLine = line;
        const end = src.indexOf(blockClose, i + 2);
        const raw = end >= 0 ? src.slice(i, end + 2) : src.slice(i);
        if (!isAllowedDirective(raw)) hits.push({ line: startLine, kind: 'js_block', text: raw.slice(0, 80) });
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

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngRgba(pngBuffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idatChunks = [];
  while (offset + 8 <= pngBuffer.length) {
    const chunkLen = pngBuffer.readUInt32BE(offset);
    const chunkType = pngBuffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (chunkType === 'IHDR') {
      width = pngBuffer.readUInt32BE(dataStart);
      height = pngBuffer.readUInt32BE(dataStart + 4);
      bitDepth = pngBuffer[dataStart + 8];
      colorType = pngBuffer[dataStart + 9];
    } else if (chunkType === 'IDAT') {
      idatChunks.push(pngBuffer.subarray(dataStart, dataEnd));
    } else if (chunkType === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format: depth=${bitDepth}, colorType=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const outStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const val = raw[rowStart + 1 + x];
      const left = x >= bpp ? recon[outStart + x - bpp] : 0;
      const up = y > 0 ? recon[outStart - stride + x] : 0;
      const upLeft = (x >= bpp && y > 0) ? recon[outStart - stride + x - bpp] : 0;
      let nextVal = val;
      if (filter === 1) nextVal = (val + left) & 0xff;
      else if (filter === 2) nextVal = (val + up) & 0xff;
      else if (filter === 3) nextVal = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) nextVal = (val + paethPredictor(left, up, upLeft)) & 0xff;
      recon[outStart + x] = nextVal;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i += 1) {
    rgba[i * 4] = recon[p];
    rgba[i * 4 + 1] = recon[p + 1];
    rgba[i * 4 + 2] = recon[p + 2];
    rgba[i * 4 + 3] = bpp === 4 ? recon[p + 3] : 255;
    p += bpp;
  }
  return { width, height, rgba };
}

function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

function relLuminance(r, g, b) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function wcagContrast(r1, g1, b1, r2, g2, b2) {
  const l1 = relLuminance(r1, g1, b1);
  const l2 = relLuminance(r2, g2, b2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function computeDualFrameContrast(pngNormal, pngHidden, rectsCss, viewportW, viewportH) {
  const scaleX = pngNormal.width / viewportW;
  const scaleY = pngNormal.height / viewportH;
  const visited = new Set();
  const changed = [];
  let maxRatio = 0;
  let bestFg = '#000000';
  let bestBg = '#000000';

  for (const r of rectsCss) {
    if (!r || r.width <= 0 || r.height <= 0) continue;
    const x0 = Math.max(0, Math.floor(r.left * scaleX) - 1);
    const y0 = Math.max(0, Math.floor(r.top * scaleY) - 1);
    const x1 = Math.min(pngNormal.width - 1, Math.ceil((r.left + r.width) * scaleX) + 1);
    const y1 = Math.min(pngNormal.height - 1, Math.ceil((r.top + r.height) * scaleY) + 1);
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const key = y * pngNormal.width + x;
        if (visited.has(key)) continue;
        visited.add(key);
        const idx = key * 4;
        const r1 = pngNormal.rgba[idx];
        const g1 = pngNormal.rgba[idx + 1];
        const b1 = pngNormal.rgba[idx + 2];
        const r2 = pngHidden.rgba[idx];
        const g2 = pngHidden.rgba[idx + 1];
        const b2 = pngHidden.rgba[idx + 2];
        const diff = Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2);
        if (diff < 6) continue;
        const ratio = wcagContrast(r1, g1, b1, r2, g2, b2);
        changed.push(ratio);
        if (ratio > maxRatio) {
          maxRatio = ratio;
          bestFg = rgbToHex(r1, g1, b1);
          bestBg = rgbToHex(r2, g2, b2);
        }
      }
    }
  }

  let peakCount = 0;
  for (let i = 0; i < changed.length; i += 1) {
    if (maxRatio - changed[i] <= 0.08) peakCount += 1;
  }
  return {
    ratio: Number(maxRatio.toFixed(3)),
    changedPixels: changed.length,
    peakCount,
    fgHex: bestFg,
    bgHex: bestBg
  };
}

class W56CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.readyPromise = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (err) => reject(err), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg = null;
      try { msg = JSON.parse(String(ev.data || '')); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        const set = this.eventHandlers.get(msg.method);
        if (set) {
          for (const cb of Array.from(set)) {
            try { cb(msg.params); } catch { }
          }
        }
      }
    });
  }

  on(method, cb) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, new Set());
    this.eventHandlers.get(method).add(cb);
    return () => this.eventHandlers.get(method)?.delete(cb);
  }

  async connect() {
    await this.readyPromise;
  }

  async send(method, params = {}) {
    const id = ++this.seq;
    const p = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return p;
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res?.exceptionDetails) {
      throw new Error(`Page eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res?.result?.value;
  }

  async moveMouse(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(x),
      y: Math.round(y),
      button: 'none',
      clickCount: 0
    });
  }

  async pressKey(key, opts = {}) {
    const keyDefs = {
      ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 },
      ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 },
      ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 },
      ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 },
      Tab: { code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
      Escape: { code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
      Enter: { code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' }
    };
    const def = keyDefs[key] || { code: key, windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0 };
    const modifiers = opts.shiftKey ? 8 : 0;
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      nativeVirtualKeyCode: def.nativeVirtualKeyCode,
      modifiers
    });
    if (def.text) {
      await this.send('Input.dispatchKeyEvent', {
        type: 'char',
        key,
        code: def.code,
        text: def.text,
        unmodifiedText: def.text,
        modifiers
      });
    }
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: def.code,
      windowsVirtualKeyCode: def.windowsVirtualKeyCode,
      nativeVirtualKeyCode: def.nativeVirtualKeyCode,
      modifiers
    });
  }

  async capturePng() {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    return decodePngRgba(Buffer.from(res.data, 'base64'));
  }

  close() {
    try { this.ws.close(); } catch { }
  }
}

function buildW56HarnessHtml() {
  const codeLines = Array.from({ length: 28 }, (_, i) => `const sampleRow_${i + 1} = "token_${i + 1}";`).join('\n');
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<title>W56-3 Four Modules Verification Harness</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 1500px;
    height: 1000px;
    overflow: hidden;
    background: #18181c;
    color: #ececef;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  #ag-context-meter {
    position: fixed;
    top: 4px;
    right: 4px;
    width: 16px;
    height: 16px;
    pointer-events: none;
    z-index: 1;
  }
  #ag-om-session-views-stage {
    width: 1500px;
    height: 1000px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    background: var(--ag-custom-panel-bg, var(--ag-host-bg, #18181c));
    color: var(--ag-host-fg, #ececef);
    overflow: auto;
  }
  .w56-slot {
    width: 100%;
    border-radius: 10px;
    background: var(--ag-custom-panel-bg, var(--ag-host-bg, #18181c));
    color: var(--ag-host-fg, #ececef);
  }
  .w56-slot[hidden] {
    display: none !important;
  }
  #slot-collapse {
    padding: 16px;
  }
  #slot-collapse pre {
    margin: 0;
    padding: 10px 12px;
    border-radius: 10px 10px 0 0;
    background: rgba(128, 128, 128, 0.08);
    font-family: ui-monospace, Consolas, monospace;
    font-size: 12.5px;
    line-height: 19px;
    overflow: hidden;
  }
  #slot-requests {
    padding: 12px;
  }
  #slot-trace {
    height: 940px;
    min-height: 940px;
  }
  #slot-collab {
    height: 940px;
    min-height: 940px;
  }
  #ag-om-session-views-stage.is-all-visible {
    display: grid;
    grid-template-columns: 720px 720px;
    grid-template-rows: 460px 460px;
    gap: 12px;
    overflow: hidden;
  }
  #ag-om-session-views-stage.is-all-visible .w56-slot {
    height: 460px;
    min-height: 460px;
    overflow: hidden;
  }
</style>
<script src="/i18n.js"></script>
<script src="/colors-subset.js"></script>
<script src="/ui-feedback.js"></script>
<script src="/req-sort-dropdown.js"></script>
<script src="/kernel-xray.js"></script>
<script src="/code-block-collapse.js"></script>
<script src="/requests-table.js"></script>
<script src="/execution-trace.js"></script>
<script src="/agent-collab-hub.js"></script>
</head>
<body>
  <div id="ag-context-meter" data-theme="dark" data-panel-tone="light"></div>
  <div id="ag-om-session-views-stage">
    <main id="slot-collapse" class="w56-slot" data-testid="conversation-view">
      <pre id="w56-pre"><code>${codeLines}</code></pre>
    </main>
    <section id="slot-requests" class="w56-slot"></section>
    <section id="slot-trace" class="w56-slot"></section>
    <section id="slot-collab" class="w56-slot"></section>
  </div>
  <script>
    (async () => {
      try {
        const stylesCss = await (await fetch('/styles.css')).text();
        const meterHost = document.getElementById('ag-context-meter');
        const meterSr = meterHost.attachShadow({ mode: 'open' });
        const meterStyle = document.createElement('style');
        meterStyle.textContent = stylesCss;
        meterSr.appendChild(meterStyle);

        let currentTheme = 'dark';
        let copyShouldFail = false;

        const colorApi = window.__W56_COLORS_FACTORY__(meterHost, () => currentTheme);
        const customColors = colorApi.customColors;

        function applyThemePreset(presetName) {
          const isA = presetName === 'A';
          const isHostReset = presetName === 'RESET_DARK';
          currentTheme = (isA || isHostReset) ? 'dark' : 'light';
          const rawHostBg = currentTheme === 'dark' ? '#18181c' : '#ffffff';
          const customPanelBg = isHostReset ? '' : (isA ? '#ffffff' : '#18181c');
          const effectiveBg = customPanelBg || rawHostBg;
          const fgInput = currentTheme === 'dark' ? '#ececef' : '#18181b';
          customColors.panelBg = customPanelBg;

          document.documentElement.setAttribute('data-theme', currentTheme);
          document.body.style.background = rawHostBg;
          document.body.style.color = fgInput;
          meterHost.setAttribute('data-theme', currentTheme);
          if (customPanelBg) {
            document.documentElement.style.setProperty('--ag-custom-panel-bg', customPanelBg);
            meterHost.style.setProperty('--ag-custom-panel-bg', customPanelBg);
          } else {
            document.documentElement.style.removeProperty('--ag-custom-panel-bg');
            meterHost.style.removeProperty('--ag-custom-panel-bg');
          }

          const tokens = colorApi._computeHostThemeSurfaceTokensUncached({
            light: currentTheme === 'light',
            rawHostBg,
            customPanelBg,
            effectiveBg,
            fgInput,
            cardInput: '',
            borderInput: null,
            seedBgMatchesRaw: true,
            hasSeedPanelSurface: false
          });
          const synced = colorApi.syncHostThemeSurfaceCssVars(currentTheme === 'light', {
            _precomputedTokens: tokens,
            suppressEvent: true
          });
          const panelTone = synced.popoverTone;
          if (isHostReset) {
            meterHost.removeAttribute('data-panel-tone');
            document.documentElement.removeAttribute('data-ag-popover-tone');
          } else {
            meterHost.setAttribute('data-panel-tone', panelTone);
          }

          const accentTokens = colorApi.computeAccentContrastTokens('#3274f6', panelTone, {
            bg: effectiveBg,
            fg: tokens.fg,
            card: tokens.card,
            surface: tokens.surface,
            elevated: tokens.elevated,
            popoverBg: tokens.popoverBg,
            rowBg: tokens.rowBg
          });
          const accentVars = {
            '--ag-host-accent': accentTokens.accent,
            '--ag-accent': accentTokens.accent,
            '--ag-host-accent-fg': accentTokens.fg,
            '--ag-host-accent-border': accentTokens.border,
            '--ag-host-accent-knob': accentTokens.knob,
            '--ag-host-accent-text': accentTokens.text,
            '--ag-host-accent-soft-bg': accentTokens.softBg,
            '--ag-host-accent-on-soft': accentTokens.onSoft
          };
          for (const node of [meterHost, document.documentElement]) {
            for (const [k, v] of Object.entries(accentVars)) {
              node.style.setProperty(k, v);
            }
          }
          window.dispatchEvent(new CustomEvent('ag-host-theme-palette-change', {
            detail: { activeTheme: currentTheme, panelTone, tokens, accentTokens }
          }));
          return { presetName, currentTheme, panelTone };
        }

        const initialMode = new URLSearchParams(location.search).get('lite') === '1';
        if (initialMode) {
          document.documentElement.setAttribute('data-ag-lite-mode', 'true');
          document.body.setAttribute('data-ag-lite-mode', 'true');
          meterHost.setAttribute('data-ag-lite-mode', 'true');
        }

        applyThemePreset('A');

        const collapseCtrl = window.AGCodeBlockCollapse.createCodeBlockCollapseController({
          document,
          window,
          lang: 'zh-CN',
          prefs: { enabled: true, thresholdLines: 12, previewLines: 6 },
          copyText: async () => !copyShouldFail
        });
        collapseCtrl.start();

        const baseTs = Date.now() - 120000;
        let reqSeq = 1;
        const makeReqRecords = (streamTokens, extraCount = 0) => {
          const list = [
            {
              callId: 'call-stream-err-1',
              cascadeId: 'sess-w56-001',
              sessionTitle: 'Wave 56 Streaming Session',
              source: 'cli',
              modelKey: 'claude-sonnet-4-5',
              model: 'claude-sonnet-4-5',
              timestamp: baseTs + 90000,
              inputTokens: 18400,
              cacheReadTokens: 12000,
              cacheCreationInputTokens: 2100,
              outputTokens: streamTokens,
              durationSec: 4.2 + (streamTokens / 1000),
              ttftSec: 1.4,
              streamingSec: 2.8,
              status: 'error',
              outcomeStatus: 'error',
              error: 'HTTP 429 Too Many Requests: upstream quota bucket exhausted after 3 retries',
              accountEmail: 'tester@example.com'
            },
            {
              callId: 'call-ide-ok-2',
              cascadeId: 'sess-w56-002',
              sessionTitle: 'IDE Refactor Session',
              source: 'ide',
              modelKey: 'gemini-2.5-pro',
              model: 'gemini-2.5-pro',
              timestamp: baseTs + 75000,
              inputTokens: 11200,
              cacheReadTokens: 9600,
              outputTokens: 640,
              durationSec: 2.3,
              ttftSec: 0.55,
              streamingSec: 1.75,
              status: 'ok',
              accountEmail: 'dev@example.com'
            }
          ];
          for (let i = 0; i < extraCount; i += 1) {
            list.push({
              callId: 'call-pad-' + (i + 1),
              cascadeId: 'sess-pad-' + (i + 1),
              sessionTitle: 'Background Job #' + (i + 1),
              source: i % 2 === 0 ? 'cli' : 'ide',
              modelKey: 'claude-sonnet-4-5',
              model: 'claude-sonnet-4-5',
              timestamp: baseTs + 60000 - i * 2000,
              inputTokens: 3200 + i * 100,
              cacheReadTokens: 2100,
              outputTokens: 240,
              durationSec: 1.5,
              ttftSec: 0.4,
              streamingSec: 1.1,
              status: 'ok',
              accountEmail: 'dev@example.com'
            });
          }
          return list;
        };

        let reqRecords = makeReqRecords(520, 22);
        const reqHostContainer = document.getElementById('slot-requests');
        const reqCtrl = window.AGRequestsTable.createRequestsTable(reqHostContainer, {
          document,
          window,
          theme: currentTheme,
          lang: 'zh-CN',
          initialWidth: 1280,
          initialRecords: reqRecords,
          sortDropdownMod: window.AGReqSortDropdown,
          copyText: async () => true,
          onRefresh: () => new Promise((resolve) => {
            window.__w56ResolveRefresh = () => resolve({ ok: true, addedCount: 0 });
          })
        });

        const t0 = 1760000000000;
        const traceData = {
          sessionId: 'sess-w56-trace',
          route: 'sess-w56-trace',
          sessionTitle: 'W56 Trace Audit',
          modelLabel: 'Claude Sonnet 4.5',
          turns: [
            {
              turnIndex: 1,
              timestamp: t0,
              preview: 'Inspect theme contrast and focus behavior',
              calls: [
                {
                  callId: 'kx-call-1',
                  stepIndex: 2,
                  modelLabel: 'Claude Sonnet 4.5',
                  inputTokens: 14000,
                  cacheReadTokens: 8200,
                  outputTokens: 1500,
                  thinkingTokens: 900,
                  ttftSec: 2.3,
                  streamingSec: 2.7,
                  durationSec: 5.0,
                  costUsd: 0.045,
                  status: 'ok'
                }
              ]
            }
          ],
          requests: [
            {
              callId: 'kx-call-1',
              stepIndex: 2,
              modelLabel: 'Claude Sonnet 4.5',
              inputTokens: 14000,
              cacheReadTokens: 8200,
              outputTokens: 1500,
              thinkingTokens: 900,
              ttftMs: 2300,
              ttftSec: 2.3,
              streamingSec: 2.7,
              durationSec: 5.0,
              costUsd: 0.045,
              status: 'ok'
            }
          ],
          liveSignal: {
            activeLayerCode: 'L4',
            status: 'completed',
            packedTokens: 22200,
            limitTokens: 200000,
            cacheReadTokens: 8200,
            inputTokens: 14000,
            outputTokens: 1500,
            thinkingTokens: 900,
            ttftMs: 2300,
            thinkingMs: 900,
            outputMs: 1800
          },
          executionTrace: {
            totalSpanSec: 14.5,
            nodes: [
              {
                id: 'tr-user-1',
                stepIndex: 1,
                turnIndex: 1,
                category: 'user',
                label: 'User Context',
                summary: 'Inspect theme contrast and focus behavior',
                detail: 'Inspect theme contrast and focus behavior',
                status: 'ok',
                startMs: t0,
                endMs: t0 + 300,
                durationSec: 0.3,
                tokens: 1200,
                inputTokens: 1200
              },
              {
                id: 'tr-ttft-2',
                stepIndex: 2,
                turnIndex: 1,
                category: 'ttft',
                label: 'Cold TTFT Wait',
                summary: 'Slow first token wait 2.3s',
                detail: 'TTFT latency spike',
                status: 'ok',
                startMs: t0 + 350,
                endMs: t0 + 2650,
                durationSec: 2.3,
                ttftMs: 2300,
                tokens: 6800,
                inputTokens: 4800,
                cacheReadTokens: 1200,
                outputTokens: 800,
                costUsd: 0.025
              },
              {
                id: 'tr-ast-3',
                stepIndex: 3,
                turnIndex: 1,
                category: 'assistant',
                label: 'claude-sonnet-4-5',
                summary: 'Plan parallel edits across panels',
                detail: 'Assistant synthesis',
                status: 'ok',
                startMs: t0 + 2700,
                endMs: t0 + 5400,
                durationSec: 2.7,
                tokens: 15200,
                inputTokens: 9200,
                cacheReadTokens: 4500,
                outputTokens: 1500,
                costUsd: 0.045
              },
              {
                id: 'tr-file-edit-4',
                stepIndex: 4,
                turnIndex: 1,
                category: 'file_edit',
                label: 'edit_file',
                toolName: 'edit_file',
                filePath: 'src/renderer/execution-trace.js',
                addLines: 14,
                delLines: 6,
                diffPreview: '--- a/src/renderer/execution-trace.js\\n+++ b/src/renderer/execution-trace.js\\n@@ -1,3 +1,3 @@\\n-const legacyColor = "#D56C9E";\\n+const accessibleColor = "#9D2B63";\\n const kept = true;',
                summary: 'Update trace light/dark contrast tokens',
                argsSummary: 'path="src/renderer/execution-trace.js"',
                outputSummary: 'Applied 14 additions and 6 deletions',
                status: 'ok',
                startMs: t0 + 5500,
                endMs: t0 + 8200,
                durationSec: 2.7,
                tokens: 4200,
                costUsd: 0.015
              },
              {
                id: 'tr-parallel-shell-5',
                stepIndex: 5,
                turnIndex: 1,
                category: 'command',
                label: 'run_command',
                toolName: 'run_command',
                command: 'npm test',
                summary: 'Run unit test suite in parallel',
                outputSummary: 'PASS 18/18',
                status: 'ok',
                startMs: t0 + 6000,
                endMs: t0 + 9100,
                durationSec: 3.1,
                tokens: 2100,
                costUsd: 0.01
              },
              {
                id: 'tr-rate-err-6',
                stepIndex: 6,
                turnIndex: 2,
                category: 'rate_limit',
                label: 'retry_request',
                toolName: 'retry_request',
                summary: 'HTTP 429 rate limit encountered',
                outputSummary: '429 Too Many Requests',
                status: 'error',
                httpStatus: 429,
                retryCount: 2,
                startMs: t0 + 9600,
                endMs: t0 + 13200,
                durationSec: 3.6,
                tokens: 9400,
                inputTokens: 6000,
                outputTokens: 400,
                costUsd: 0.08
              }
            ]
          }
        };

        const traceCtrl = window.renderExecutionTraceInto(document.getElementById('slot-trace'), traceData, {
          lang: 'zh-CN',
          theme: currentTheme,
          active: true
        });

        const longSearchToken = 'alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu-nu-xi-omicron-pi-rho-sigma-tau-upsilon-phi-chi-psi-omega';
        const longReceiptDetail = Array.from({ length: 42 }, (_, i) => 'Line ' + String(i + 1).padStart(2, '0') + ': Cross-agent payload checkpoint ' + longSearchToken + ' #' + i).join('\\n');
        const makeCollabData = (pollSeq) => ({
          sessionId: 'sess-w56-collab',
          sessionTitle: 'Wave 56 Swarm Session',
          contextUsed: 136000,
          contextBudget: 200000,
          agentCollabHub: {
            swarmId: 'swarm-w56',
            mainAgent: {
              id: 'main',
              title: 'Coordinator Main',
              role: 'main',
              status: 'running',
              modelLabel: 'Claude Opus',
              totalTokens: 142000 + pollSeq * 120,
              inputTokens: 62000,
              cacheWriteTokens: 18000,
              cacheReadTokens: 48000,
              outputTokens: 14000,
              turnCount: 8,
              stepCount: 24,
              durationSec: 185,
              contextPct: 68
            },
            subagents: [
              {
                id: 'sub-ui',
                childCid: 'sub-ui',
                role: 'ui-auditor',
                title: 'UI Contrast Auditor',
                status: 'running',
                modelLabel: 'Gemini Neon',
                totalTokens: 54000 + pollSeq * 60,
                inputTokens: 21000,
                cacheWriteTokens: 6000,
                cacheReadTokens: 20000,
                outputTokens: 7000,
                turnCount: 4,
                stepCount: 12,
                durationSec: 92,
                contextPct: 42
              },
              {
                id: 'sub-qa',
                childCid: 'sub-qa',
                role: 'qa-verifier',
                title: 'QA Runner',
                status: 'completed',
                modelLabel: 'Gemini Flash',
                totalTokens: 28000,
                inputTokens: 10000,
                cacheWriteTokens: 2000,
                cacheReadTokens: 12000,
                outputTokens: 4000,
                turnCount: 2,
                stepCount: 7,
                durationSec: 44,
                contextPct: 24
              }
            ],
            delegatedTasks: [
              { id: 'tk-1', role: 'ui-auditor', type: 'audit', status: 'in_progress', summary: 'Verify cross-polarity contrast ratios' },
              { id: 'tk-2', role: 'qa-verifier', type: 'test', status: 'completed', summary: 'Run headless Chromium regression suite' }
            ],
            collaborationTimeline: [
              { stepIndex: 1, kind: 'delegate', fromAgentId: 'main', toAgentId: 'sub-ui', role: 'ui-auditor', detail: 'Audit collapse bar chevron and copy pill', totalTokens: 8200, status: 'running' },
              { stepIndex: 2, kind: 'delegate', fromAgentId: 'main', toAgentId: 'sub-ui', role: 'ui-auditor', detail: 'Audit requests table shadow root badges', totalTokens: 7100, status: 'running' },
              { stepIndex: 3, kind: 'report', fromAgentId: 'sub-ui', toAgentId: 'main', role: 'ui-auditor', detail: 'Reported 4 modules contrast table', totalTokens: 6400, status: 'completed' },
              { stepIndex: 4, kind: 'delegate', fromAgentId: 'main', toAgentId: 'sub-qa', role: 'qa-verifier', detail: 'Capture LayerTree compositing reasons', totalTokens: 5300, status: 'completed' },
              { stepIndex: 5, kind: 'report', fromAgentId: 'sub-qa', toAgentId: 'main', role: 'qa-verifier', detail: 'Verified zero running infinite animations', totalTokens: 4900, status: 'completed' },
              { stepIndex: 6, kind: 'delegate', fromAgentId: 'main', toAgentId: 'sub-ui', role: 'ui-auditor', detail: 'Verify focus retention during poll #' + pollSeq, totalTokens: 3200, status: 'running' }
            ],
            interactionReceipts: [
              { id: 'rcpt-1', stepIndex: 1, kind: 'delegate', fromAgent: 'main', toAgent: 'ui-auditor', fromAgentId: 'main', toAgentId: 'sub-ui', summary: 'Delegate contrast audit alpha-beta-gamma', detail: longReceiptDetail + '\\nPoll #' + pollSeq },
              { id: 'rcpt-2', stepIndex: 3, kind: 'report', fromAgent: 'ui-auditor', toAgent: 'main', fromAgentId: 'sub-ui', toAgentId: 'main', summary: 'Contrast audit report returned', detail: 'All 4 modules measured in DPR 2 Chromium.\\nPoll #' + pollSeq },
              { id: 'rcpt-3', stepIndex: 5, kind: 'message', fromAgent: 'qa-verifier', toAgent: 'main', fromAgentId: 'sub-qa', toAgentId: 'main', summary: 'QA check completed successfully', detail: 'LayerTree and focus checks passed.\\nPoll #' + pollSeq }
            ]
          }
        });

        let collabPollSeq = 0;
        const collabCtrl = window.renderAgentCollabInto(document.getElementById('slot-collab'), makeCollabData(0), {
          lang: 'zh-CN',
          theme: currentTheme,
          active: true,
          searchDebounceMs: 120
        });

        function waitFrames(n = 2) {
          return new Promise((resolve) => {
            let left = n;
            const step = () => {
              left -= 1;
              if (left <= 0) resolve();
              else requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
          });
        }

        function showSlot(name) {
          const stage = document.getElementById('ag-om-session-views-stage');
          const slots = ['collapse', 'requests', 'trace', 'collab'];
          if (name === 'all') {
            stage.classList.add('is-all-visible');
            for (const s of slots) document.getElementById('slot-' + s).hidden = false;
            return;
          }
          stage.classList.remove('is-all-visible');
          for (const s of slots) {
            document.getElementById('slot-' + s).hidden = s !== name;
          }
        }

        function setLiteMode(enabled) {
          const targets = [document.documentElement, document.body, meterHost];
          for (const el of targets) {
            if (enabled) el.setAttribute('data-ag-lite-mode', 'true');
            else el.removeAttribute('data-ag-lite-mode');
          }
          const ev = new CustomEvent('ag-lite-mode-change', { detail: { enabled: Boolean(enabled) } });
          window.dispatchEvent(ev);
          document.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: Boolean(enabled) } }));
        }

        function queryDeepTarget(spec) {
          let root = document;
          if (spec.shadowHost) {
            const host = document.querySelector(spec.shadowHost);
            root = host && host.shadowRoot ? host.shadowRoot : null;
          }
          if (!root) return null;
          const els = Array.from(root.querySelectorAll(spec.selector));
          if (!els.length) return null;
          if (spec.textIncludes) {
            const hit = els.find((e) => String(e.textContent || '').includes(spec.textIncludes));
            if (hit) return hit;
          }
          return els[spec.index || 0] || null;
        }

        function getTextRectsForElement(el) {
          const rects = [];
          const docRef = el.ownerDocument || document;
          const walker = docRef.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let node = walker.nextNode();
          while (node) {
            if (String(node.nodeValue || '').trim()) {
              const range = docRef.createRange();
              range.selectNodeContents(node);
              for (const r of Array.from(range.getClientRects())) {
                if (r.width > 0 && r.height > 0) {
                  rects.push({ left: r.left, top: r.top, width: r.width, height: r.height });
                }
              }
            }
            node = walker.nextNode();
          }
          if (!rects.length) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) rects.push({ left: r.left, top: r.top, width: r.width, height: r.height });
          }
          return rects;
        }

        const savedInkStyles = new Map();

        window.__W56 = {
          applyThemePreset,
          showSlot,
          setLiteMode,
          waitFrames,
          getCollapseBarTheme() {
            const bar = document.querySelector('[data-ag-code-collapse-bar="true"]');
            return bar ? bar.getAttribute('data-ag-theme') : '';
          },
          getRequestsThemeAttrs() {
            const host = document.querySelector('[data-ag-requests-table="true"]');
            const root = host?.shadowRoot?.querySelector('.rt-root');
            return {
              hostTheme: host?.getAttribute('data-theme') || '',
              hostPanelTone: host?.getAttribute('data-panel-tone') || '',
              hostLite: host?.getAttribute('data-ag-lite-mode') || '',
              rootTheme: root?.getAttribute('data-theme') || '',
              rootPanelTone: root?.getAttribute('data-panel-tone') || '',
              rootLite: root?.getAttribute('data-ag-lite-mode') || ''
            };
          },
          getTraceThemeAttrs() {
            const root = document.querySelector('#slot-trace .om-trace-root');
            return {
              theme: root?.getAttribute('data-theme') || '',
              panelTone: root?.getAttribute('data-panel-tone') || ''
            };
          },
          getCollabThemeAttrs() {
            const root = document.querySelector('#slot-collab .om-collab-scroll');
            return {
              omTheme: root?.getAttribute('data-om-theme') || '',
              panelTone: root?.getAttribute('data-panel-tone') || ''
            };
          },
          async setCollapseCopyState(stateName) {
            const copyBtn = document.querySelector('[data-ag-code-collapse-bar="true"] button[data-ag-cc-action="copy"]');
            if (!copyBtn) return false;
            if (stateName === 'idle') {
              copyBtn.removeAttribute('data-ag-cc-copied');
              copyBtn.removeAttribute('data-ag-cc-copy-error');
              const lbl = copyBtn.querySelector('.ag-cc-copy-label');
              if (lbl) lbl.textContent = '复制';
              await waitFrames(2);
              return true;
            }
            copyShouldFail = stateName === 'error';
            copyBtn.click();
            await new Promise((r) => setTimeout(r, 240));
            await waitFrames(2);
            return true;
          },
          async expandFirstRequestRow() {
            const host = document.querySelector('[data-ag-requests-table="true"]');
            const sr = host?.shadowRoot;
            const row = sr?.querySelector('tr.rt-row[data-rt-row-key="call-stream-err-1"]');
            if (!row) return false;
            if (!row.classList.contains('is-expanded')) row.click();
            await waitFrames(2);
            return Boolean(sr.querySelector('tr.rt-detail-row .rt-detail-err'));
          },
          async prepareTraceTimelineContrast() {
            traceCtrl.setView('timeline');
            await waitFrames(2);
            const fileRow = document.querySelector('#slot-trace [data-om-tl-focus-file]');
            if (fileRow && !document.querySelector('#slot-trace .om-tl-file-focus-btn:not([hidden])')) {
              fileRow.click();
              await waitFrames(2);
            }
            const clearBtn = document.querySelector('#slot-trace .om-tl-file-focus-btn');
            return {
              hasFileFocus: Boolean(clearBtn && !clearBtn.hidden),
              flagsCount: document.querySelectorAll('#slot-trace .om-tl-ruler-flag').length
            };
          },
          async setTraceAnomActive(active) {
            const btn = document.querySelector('#slot-trace [data-om-tl-anom-btn="true"]');
            if (!btn) return false;
            const isAct = btn.classList.contains('is-active');
            if (isAct !== Boolean(active)) btn.click();
            await waitFrames(2);
            return btn.classList.contains('is-active');
          },
          async clearTraceFileFocus() {
            const btn = document.querySelector('#slot-trace .om-tl-file-focus-btn');
            if (btn && !btn.hidden) btn.click();
            await waitFrames(2);
          },
          async openTraceDiffDrawer() {
            traceCtrl.setView('timeline');
            await waitFrames(2);
            const row = document.querySelector('#slot-trace [data-om-tl-wf-ev="tr-file-edit-4"]');
            if (!row) return false;
            if (!document.querySelector('#slot-trace .om-tl-drawer.is-open .om-tl-diff-add')) {
              row.click();
              await waitFrames(2);
            }
            return Boolean(document.querySelector('#slot-trace .om-tl-drawer.is-open .om-tl-diff-add'));
          },
          async closeTraceDrawerViaApi() {
            const closeBtn = document.querySelector('#slot-trace [data-om-tl-drawer-close="true"]');
            if (closeBtn && document.querySelector('#slot-trace .om-tl-drawer.is-open')) {
              closeBtn.click();
              await waitFrames(2);
            }
          },
          async showTraceWfTooltip() {
            traceCtrl.setView('timeline');
            await waitFrames(2);
            const row = document.querySelector('#slot-trace [data-om-tl-wf-ev="tr-ast-3"]');
            if (!row) return false;
            row.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: 180, clientY: 500 }));
            await waitFrames(2);
            const tip = document.querySelector('#slot-trace .om-tl-wf-tooltip');
            return Boolean(tip && !tip.hidden);
          },
          async hideTraceWfTooltip() {
            const treeCol = document.querySelector('#slot-trace .om-tl-wf-tree-col');
            if (treeCol) treeCol.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false }));
            await waitFrames(2);
          },
          async setTraceView(viewName) {
            traceCtrl.setView(viewName);
            await waitFrames(3);
            return traceCtrl.getState().view;
          },
          async setCollabSubTab(tabName) {
            const btn = document.querySelector('#slot-collab [data-om-collab-subtab="' + tabName + '"]');
            if (btn) btn.click();
            await waitFrames(2);
            if (tabName === 'board') {
              const firstRow = document.querySelector('#slot-collab [data-om-collab-event-row="rcpt-1"]');
              if (firstRow && !document.querySelector('#slot-collab .om-collab-pre')) {
                firstRow.click();
                await waitFrames(2);
              }
            }
            return collabCtrl.getState().subTab;
          },
          async prepareTargetForCapture(spec) {
            const el = queryDeepTarget(spec);
            if (!el) return { missing: true };
            el.scrollIntoView({ block: 'center', inline: 'center' });
            await waitFrames(2);
            const r = el.getBoundingClientRect();
            const rects = (spec.mode === 'icon' || spec.mode === 'svgText')
              ? [{ left: r.left, top: r.top, width: r.width, height: r.height }]
              : getTextRectsForElement(el);
            return {
              missing: false,
              centerX: r.left + r.width / 2,
              centerY: r.top + r.height / 2,
              rect: { left: r.left, top: r.top, width: r.width, height: r.height },
              rects,
              text: String(el.textContent || '').trim()
            };
          },
          async hideTargetInk(spec, token) {
            const el = queryDeepTarget(spec);
            if (!el) return false;
            const prev = {
              webkitTextFill: el.style.getPropertyValue('-webkit-text-fill-color'),
              webkitTextFillPri: el.style.getPropertyPriority('-webkit-text-fill-color'),
              color: el.style.getPropertyValue('color'),
              colorPri: el.style.getPropertyPriority('color'),
              fill: el.style.getPropertyValue('fill'),
              fillPri: el.style.getPropertyPriority('fill')
            };
            savedInkStyles.set(token, { el, prev });
            if (spec.mode === 'svgText') {
              el.style.setProperty('fill', 'transparent', 'important');
            } else if (spec.mode === 'icon') {
              el.style.setProperty('color', 'transparent', 'important');
            } else {
              el.style.setProperty('-webkit-text-fill-color', 'transparent', 'important');
            }
            await waitFrames(2);
            return true;
          },
          async restoreTargetInk(token) {
            const entry = savedInkStyles.get(token);
            if (!entry) return;
            savedInkStyles.delete(token);
            const { el, prev } = entry;
            if (prev.webkitTextFill) el.style.setProperty('-webkit-text-fill-color', prev.webkitTextFill, prev.webkitTextFillPri);
            else el.style.removeProperty('-webkit-text-fill-color');
            if (prev.color) el.style.setProperty('color', prev.color, prev.colorPri);
            else el.style.removeProperty('color');
            if (prev.fill) el.style.setProperty('fill', prev.fill, prev.fillPri);
            else el.style.removeProperty('fill');
            await waitFrames(1);
          },
          async triggerRequestSpinFallback(active) {
            const host = document.querySelector('[data-ag-requests-table="true"]');
            const svg = host?.shadowRoot?.querySelector('.rt-refresh-svg');
            if (!svg) return false;
            if (active) svg.classList.add('is-spinning');
            else svg.classList.remove('is-spinning');
            await waitFrames(2);
            return svg.classList.contains('is-spinning');
          },
          inspectRunningInfiniteAnimationsAndSamples() {
            const reqHost = document.querySelector('[data-ag-requests-table="true"]');
            const roots = [
              document.getElementById('slot-collapse'),
              document.getElementById('slot-trace'),
              document.getElementById('slot-collab'),
              reqHost?.shadowRoot || null
            ].filter(Boolean);
            const runningInfinite = [];
            for (const r of roots) {
              const anims = typeof r.getAnimations === 'function' ? r.getAnimations({ subtree: true }) : [];
              for (const a of anims) {
                const timing = a.effect && typeof a.effect.getComputedTiming === 'function' ? a.effect.getComputedTiming() : null;
                if (a.playState === 'running' && timing && timing.iterations === Infinity) {
                  runningInfinite.push({
                    name: a.animationName || '',
                    targetTag: a.effect?.target?.tagName || '',
                    targetClass: String(a.effect?.target?.className || '')
                  });
                }
              }
            }
            const dot = document.querySelector('#slot-collab .om-collab-status-dot.is-running');
            const dotCs = dot ? getComputedStyle(dot) : null;
            const spinSvg = reqHost?.shadowRoot?.querySelector('.rt-refresh-svg.is-spinning');
            const spinCs = spinSvg ? getComputedStyle(spinSvg) : null;
            const segPill = reqHost?.shadowRoot?.querySelector('.ag-seg-active-pill');
            const segPillCs = segPill ? getComputedStyle(segPill) : null;
            const drawer = document.querySelector('#slot-trace .om-tl-drawer');
            const drawerCs = drawer ? getComputedStyle(drawer) : null;
            return {
              runningInfinite,
              dot: dotCs ? {
                transform: dotCs.transform,
                opacity: dotCs.opacity,
                animationName: dotCs.animationName,
                backgroundColor: dotCs.backgroundColor,
                willChange: dotCs.willChange
              } : null,
              spinSvg: spinCs ? {
                transform: spinCs.transform,
                animationName: spinCs.animationName,
                willChange: spinCs.willChange
              } : null,
              segPill: segPillCs ? {
                display: segPillCs.display,
                transform: segPillCs.transform,
                willChange: segPillCs.willChange,
                transitionProperty: segPillCs.transitionProperty
              } : null,
              closedDrawer: drawerCs ? {
                display: drawerCs.display,
                visibility: drawerCs.visibility,
                transform: drawerCs.transform,
                inert: Boolean(drawer?.inert)
              } : null
            };
          },
          setupCollabDebounceTest() {
            const cSearch = document.querySelector('#slot-collab [data-om-collab-search="cross"]');
            const eSearch = document.querySelector('#slot-collab [data-om-collab-search="event"]');
            const detailPre = document.querySelector('#slot-collab .om-collab-pre');
            if (!cSearch || !eSearch || !detailPre) return { ok: false };
            detailPre.scrollTop = 110;
            window.__w56FocusLog = { cOut: 0, cIn: 0, eOut: 0, eIn: 0 };
            cSearch.addEventListener('focusout', () => { window.__w56FocusLog.cOut += 1; });
            cSearch.addEventListener('focusin', () => { window.__w56FocusLog.cIn += 1; });
            eSearch.addEventListener('focusout', () => { window.__w56FocusLog.eOut += 1; });
            eSearch.addEventListener('focusin', () => { window.__w56FocusLog.eIn += 1; });
            window.__w56CSearchRef = cSearch;
            window.__w56ESearchRef = eSearch;
            return { ok: true, preScrollTop: detailPre.scrollTop, preScrollHeight: detailPre.scrollHeight, preClientHeight: detailPre.clientHeight };
          },
          focusCrossSearchAndTypePending(queryText) {
            const cSearch = window.__w56CSearchRef;
            cSearch.focus();
            window.__w56FocusLog.cOut = 0;
            window.__w56FocusLog.cIn = 0;
            cSearch.value = queryText;
            cSearch.dispatchEvent(new Event('input', { bubbles: true }));
            return { value: cSearch.value };
          },
          pollCollabNow() {
            collabPollSeq += 1;
            collabCtrl.update(makeCollabData(collabPollSeq), { lang: 'zh-CN', theme: currentTheme, active: true });
            const cSearch = document.querySelector('#slot-collab [data-om-collab-search="cross"]');
            const eSearch = document.querySelector('#slot-collab [data-om-collab-search="event"]');
            const crossRows = document.querySelectorAll('#slot-collab [data-om-collab-cross-body] .om-collab-row').length;
            const detailPre = document.querySelector('#slot-collab .om-collab-pre');
            return {
              cSameNode: cSearch === window.__w56CSearchRef,
              eSameNode: eSearch === window.__w56ESearchRef,
              cValue: cSearch?.value || '',
              eValue: eSearch?.value || '',
              crossRows,
              cFocusOut: window.__w56FocusLog.cOut,
              cFocusIn: window.__w56FocusLog.cIn,
              eFocusOut: window.__w56FocusLog.eOut,
              eFocusIn: window.__w56FocusLog.eIn,
              preScrollTop: detailPre ? detailPre.scrollTop : -1,
              eSelStart: eSearch?.selectionStart,
              eSelEnd: eSearch?.selectionEnd,
              eSelDir: eSearch?.selectionDirection,
              eScrollLeft: eSearch?.scrollLeft
            };
          },
          prepareEventSearchBackwardSelection() {
            const eSearch = window.__w56ESearchRef;
            const longText = 'alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu-nu-xi-omicron-pi-rho-sigma-tau-upsilon-phi-chi-psi-omega';
            eSearch.focus();
            eSearch.value = longText;
            eSearch.dispatchEvent(new Event('input', { bubbles: true }));
            return longText;
          },
          setEventSearchSelectionAndScroll() {
            const eSearch = window.__w56ESearchRef;
            eSearch.focus();
            eSearch.setSelectionRange(12, 34, 'backward');
            eSearch.scrollLeft = 240;
            window.__w56FocusLog.eOut = 0;
            window.__w56FocusLog.eIn = 0;
            const detailPre = document.querySelector('#slot-collab .om-collab-pre');
            if (detailPre) detailPre.scrollTop = 110;
            return {
              selStart: eSearch.selectionStart,
              selEnd: eSearch.selectionEnd,
              selDir: eSearch.selectionDirection,
              scrollLeft: eSearch.scrollLeft,
              preScrollTop: detailPre ? detailPre.scrollTop : -1
            };
          },
          readEventSearchSelection() {
            const eSearch = window.__w56ESearchRef;
            return {
              selStart: eSearch.selectionStart,
              selEnd: eSearch.selectionEnd,
              selDir: eSearch.selectionDirection,
              scrollLeft: eSearch.scrollLeft,
              activeIsESearch: document.activeElement === eSearch
            };
          },
          async runRequestsFocusRetentionScenario(slotKind) {
            const host = document.querySelector('[data-ag-requests-table="true"]');
            const sr = host.shadowRoot;
            const scrollWrap = sr.querySelector('[data-rt-scroll="true"]');
            const targetRow = sr.querySelector('tr.rt-row[data-rt-row-key="call-stream-err-1"]');
            if (targetRow && !targetRow.classList.contains('is-expanded')) {
              targetRow.click();
              await waitFrames(2);
            }
            scrollWrap.scrollTop = 60;
            const selector = slotKind === 'copy' ? 'tr.rt-detail-row .rt-copy-btn' : 'tr.rt-detail-row [data-rt-jump-session]';
            const btn = sr.querySelector(selector);
            if (!btn) return { ok: false, reason: 'missing_btn' };
            btn.focus();
            await waitFrames(1);
            const beforeActiveTag = sr.activeElement?.tagName || '';

            reqSeq += 1;
            reqRecords = makeReqRecords(520 + reqSeq * 90, 22);
            reqCtrl.update({ records: reqRecords });
            await waitFrames(2);
            const afterStreamActive = sr.activeElement;
            const afterStreamMatches = Boolean(afterStreamActive && afterStreamActive.matches(selector));
            const afterStreamDocActive = document.activeElement?.tagName || '';
            const afterStreamScrollTop = scrollWrap.scrollTop;

            reqSeq += 1;
            reqRecords = makeReqRecords(520 + reqSeq * 90, 24);
            reqCtrl.update({ records: reqRecords, force: true });
            await waitFrames(2);
            const afterForceActive = sr.activeElement;
            const afterForceMatches = Boolean(afterForceActive && afterForceActive.matches(selector));
            const afterForceDocActive = document.activeElement?.tagName || '';
            const afterForceScrollTop = scrollWrap.scrollTop;

            return {
              ok: true,
              beforeActiveTag,
              afterStreamMatches,
              afterStreamDocActive,
              afterStreamScrollTop,
              afterForceMatches,
              afterForceDocActive,
              afterForceScrollTop
            };
          },
          async openTraceDrawerAndFocusCloseBtn() {
            traceCtrl.setView('timeline');
            await waitFrames(2);
            const toggleBtn = document.querySelector('#slot-trace [data-om-tl-drawer-toggle="true"]');
            const drawer = document.querySelector('#slot-trace .om-tl-drawer');
            if (!toggleBtn || !drawer) return { ok: false };
            if (!drawer.classList.contains('is-open')) {
              toggleBtn.focus();
              toggleBtn.click();
              await waitFrames(2);
            }
            const closeBtn = document.querySelector('#slot-trace [data-om-tl-drawer-close="true"]');
            closeBtn.focus();
            await waitFrames(1);
            return {
              ok: true,
              openInert: Boolean(drawer.inert),
              openAriaHidden: drawer.getAttribute('aria-hidden'),
              focusedInsideOpen: drawer.contains(document.activeElement)
            };
          },
          async clickTraceDrawerCloseBtn() {
            const closeBtn = document.querySelector('#slot-trace [data-om-tl-drawer-close="true"]');
            closeBtn?.click();
            await waitFrames(2);
            return window.__W56.readTraceDrawerFocusState();
          },
          readTraceDrawerFocusState() {
            const drawer = document.querySelector('#slot-trace .om-tl-drawer');
            const toggleBtn = document.querySelector('#slot-trace [data-om-tl-drawer-toggle="true"]');
            const activeEl = document.activeElement;
            return {
              isOpen: Boolean(drawer?.classList.contains('is-open')),
              inert: Boolean(drawer?.inert),
              ariaHidden: drawer?.getAttribute('aria-hidden') || '',
              activeInsideDrawer: Boolean(drawer && activeEl && drawer.contains(activeEl)),
              activeIsToggle: activeEl === toggleBtn,
              activeTag: activeEl?.tagName || '',
              activeAttr: activeEl?.getAttribute?.('data-om-tl-drawer-toggle') || ''
            };
          }
        };

        window.__W56_READY = true;
      } catch (err) {
        window.__W56_BOOT_ERROR = String(err && err.stack || err);
      }
    })();
  </script>
</body>
</html>`;
}

async function launchW56Browser(querySuffix = '') {
  const browserInfo = findBrowserExecutable();
  const browserExe = typeof browserInfo === 'string' ? browserInfo : browserInfo?.path;
  if (!browserExe) return null;

  const colorsSubsetScript = `
    window.__W56_COLORS_FACTORY__ = function(host, resolveTheme) {
      ${COLORS_SRC_PREFIX}
      return {
        customColors,
        _computeHostThemeSurfaceTokensUncached,
        syncHostThemeSurfaceCssVars,
        computeAccentContrastTokens,
        computeContrastRatio
      };
    };
  `;

  const routes = {
    '/': { contentType: 'text/html; charset=utf-8', body: buildW56HarnessHtml() },
    '/styles.css': { contentType: 'text/css; charset=utf-8', body: STYLES_CSS },
    '/i18n.js': { contentType: 'application/javascript; charset=utf-8', body: I18N_INLINE_SRC },
    '/colors-subset.js': { contentType: 'application/javascript; charset=utf-8', body: colorsSubsetScript },
    '/ui-feedback.js': { contentType: 'application/javascript; charset=utf-8', body: UI_FEEDBACK_SRC },
    '/req-sort-dropdown.js': { contentType: 'application/javascript; charset=utf-8', body: REQ_SORT_SRC },
    '/kernel-xray.js': { contentType: 'application/javascript; charset=utf-8', body: KERNEL_XRAY_SRC },
    '/code-block-collapse.js': { contentType: 'application/javascript; charset=utf-8', body: CODE_COLLAPSE_SRC },
    '/requests-table.js': { contentType: 'application/javascript; charset=utf-8', body: REQUESTS_TABLE_SRC },
    '/execution-trace.js': { contentType: 'application/javascript; charset=utf-8', body: EXECUTION_TRACE_SRC },
    '/agent-collab-hub.js': { contentType: 'application/javascript; charset=utf-8', body: AGENT_COLLAB_SRC }
  };

  const server = http.createServer((req, res) => {
    const reqUrl = String(req.url || '/').split('?')[0];
    const item = routes[reqUrl];
    if (item) {
      res.writeHead(200, { 'Content-Type': item.contentType, Connection: 'close' });
      res.end(item.body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/${querySuffix}`;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w56-3-browser-'));

  let proc = null;
  let cdp = null;
  const cleanup = async () => {
    try { cdp?.close(); } catch { }
    try { proc?.kill(); } catch { }
    try { server.closeAllConnections?.(); } catch { }
    await new Promise((resolve) => server.close(() => resolve()));
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }); } catch { }
  };

  try {
    proc = spawn(browserExe, [
      '--headless=new',
      '--remote-debugging-port=0',
      '--window-size=1500,1000',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      `--user-data-dir=${profileDir}`,
      baseUrl
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });

    const cdpPort = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => reject(new Error(`Browser DevTools timed out. stderr=${stderrBuf.slice(-400)}`)), 18000);
      timer.unref?.();
      proc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Browser exited early (${code}). stderr=${stderrBuf.slice(-400)}`));
      });
    });

    let pageWsUrl = '';
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      const pageTarget = targets.find((t) => t.type === 'page' && String(t.url || '').includes(`127.0.0.1:${port}`));
      if (pageTarget?.webSocketDebuggerUrl) {
        pageWsUrl = pageTarget.webSocketDebuggerUrl;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(pageWsUrl, 'Failed to locate page CDP WebSocket target');

    cdp = new W56CdpSession(pageWsUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('LayerTree.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1500,
      height: 1000,
      deviceScaleFactor: 2,
      mobile: false
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
    });

    let latestLayers = [];
    const runtimeErrors = [];
    cdp.on('LayerTree.layerTreeDidChange', (params) => {
      if (Array.isArray(params?.layers)) latestLayers = params.layers;
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      runtimeErrors.push(params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'runtime exception');
    });

    for (let i = 0; i < 80; i += 1) {
      const boot = await cdp.evaluate('({ ready: Boolean(window.__W56_READY), err: window.__W56_BOOT_ERROR || "" })');
      if (boot.err) throw new Error(`Harness boot error: ${boot.err}`);
      if (boot.ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(await cdp.evaluate('Boolean(window.__W56_READY)'), true, `Harness page did not become ready. runtimeErrors=${JSON.stringify(runtimeErrors)}`);

    const getLayerReasonsSummary = async () => {
      await cdp.evaluate('window.__W56.waitFrames(3)');
      await new Promise((r) => setTimeout(r, 120));
      const allReasons = [];
      for (const layer of latestLayers) {
        if (!layer?.layerId) continue;
        try {
          const res = await cdp.send('LayerTree.compositingReasons', { layerId: layer.layerId });
          const ids = Array.isArray(res?.compositingReasonIds) ? res.compositingReasonIds : [];
          const reasons = Array.isArray(res?.compositingReasons) ? res.compositingReasons : [];
          allReasons.push({
            layerId: layer.layerId,
            width: layer.width,
            height: layer.height,
            ids,
            reasons
          });
        } catch { }
      }
      return allReasons;
    };

    return { cdp, getLayerReasonsSummary, close: cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function measureTargetDualFrame(cdp, label, spec) {
  const prep = await cdp.evaluate(`window.__W56.prepareTargetForCapture(${JSON.stringify(spec)})`);
  assert.equal(prep.missing, false, `Missing target element for ${label}: ${JSON.stringify(spec)}`);
  if (spec.hover) {
    await cdp.moveMouse(prep.centerX, prep.centerY);
    await cdp.evaluate('window.__W56.waitFrames(3)');
  } else {
    await cdp.moveMouse(2, 2);
    await cdp.evaluate('window.__W56.waitFrames(2)');
  }
  const pngNormal = await cdp.capturePng();
  const token = `${label}-${Date.now()}-${Math.random()}`;
  const hiddenOk = await cdp.evaluate(`window.__W56.hideTargetInk(${JSON.stringify(spec)}, ${JSON.stringify(token)})`);
  assert.equal(hiddenOk, true, `Failed to hide ink for ${label}`);
  const pngHidden = await cdp.capturePng();
  await cdp.evaluate(`window.__W56.restoreTargetInk(${JSON.stringify(token)})`);
  if (spec.hover) {
    await cdp.moveMouse(2, 2);
    await cdp.evaluate('window.__W56.waitFrames(1)');
  }
  const metric = computeDualFrameContrast(pngNormal, pngHidden, prep.rects, 1500, 1000);
  return { label, text: prep.text, ...metric };
}

test('W56-3-01: 全部 5 个目标文件满足词法级 0 普通注释硬断言', () => {
  for (const relPath of TARGET_FILES) {
    const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    const hits = scanOrdinaryCommentsLexical(src);
    assert.deepEqual(
      hits,
      [],
      `${relPath} 词法级普通注释计数必须严格为 0，实际检出: ${JSON.stringify(hits.slice(0, 6))}`
    );
  }
});

test('W56-3-02: 真无头 Chromium DPR=2 双帧透明字墨 PNG 实测跨极性 A/B 及动态翻转与复位后全部控件对比度 >= 4.5:1', { timeout: 120000 }, async (t) => {
  const session = await launchW56Browser();
  if (!session) {
    t.skip('No local Chromium/Edge binary found');
    return;
  }
  const { cdp, close } = session;
  const auditResults = {};
  try {
    for (const preset of ['A', 'B']) {
      await cdp.evaluate(`(async () => { window.__W56.applyThemePreset(${JSON.stringify(preset)}); await window.__W56.waitFrames(3); })()`);
      const expectedTone = preset === 'A' ? 'light' : 'dark';
      assert.equal(await cdp.evaluate('window.__W56.getCollapseBarTheme()'), expectedTone);
      const reqAttrs = await cdp.evaluate('window.__W56.getRequestsThemeAttrs()');
      assert.equal(reqAttrs.hostPanelTone, expectedTone);
      assert.equal(reqAttrs.hostTheme, expectedTone);
      assert.equal(reqAttrs.rootPanelTone, expectedTone);
      const traceAttrs = await cdp.evaluate('window.__W56.getTraceThemeAttrs()');
      assert.equal(traceAttrs.panelTone, expectedTone);
      const collabAttrs = await cdp.evaluate('window.__W56.getCollabThemeAttrs()');
      assert.equal(collabAttrs.panelTone, expectedTone);
      assert.equal(collabAttrs.omTheme, expectedTone);

      const items = [];

      await cdp.evaluate('window.__W56.showSlot("collapse")');
      await cdp.evaluate('window.__W56.setCollapseCopyState("idle")');
      items.push(await measureTargetDualFrame(cdp, 'cc.chevron.idle', { selector: '[data-ag-code-collapse-bar="true"] .ag-cc-chevron-svg', mode: 'icon' }));
      items.push(await measureTargetDualFrame(cdp, 'cc.chevron.hover', { selector: '[data-ag-code-collapse-bar="true"] .ag-cc-chevron-svg', mode: 'icon', hover: true }));
      items.push(await measureTargetDualFrame(cdp, 'cc.copy.idle', { selector: '[data-ag-code-collapse-bar="true"] .ag-cc-copy-label', mode: 'text' }));
      await cdp.evaluate('window.__W56.setCollapseCopyState("copied")');
      items.push(await measureTargetDualFrame(cdp, 'cc.copy.copied', { selector: '[data-ag-code-collapse-bar="true"] .ag-cc-copy-label', mode: 'text' }));
      await cdp.evaluate('window.__W56.setCollapseCopyState("error")');
      items.push(await measureTargetDualFrame(cdp, 'cc.copy.error', { selector: '[data-ag-code-collapse-bar="true"] .ag-cc-copy-label', mode: 'text' }));

      await cdp.evaluate('window.__W56.showSlot("requests")');
      assert.equal(await cdp.evaluate('window.__W56.expandFirstRequestRow()'), true);
      items.push(await measureTargetDualFrame(cdp, 'rt.detail.err', { shadowHost: '[data-ag-requests-table="true"]', selector: '.rt-detail-err', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'rt.tag.cli', { shadowHost: '[data-ag-requests-table="true"]', selector: '.rt-tag-cli', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'rt.tag.ide', { shadowHost: '[data-ag-requests-table="true"]', selector: '.rt-tag-ide', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'rt.seg.active', { shadowHost: '[data-ag-requests-table="true"]', selector: '.rt-seg-btn[aria-pressed="true"]', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'rt.sort.trigger', { shadowHost: '[data-ag-requests-table="true"]', selector: '.ag-req-sort-trigger .ag-req-sort-label', mode: 'text' }));

      await cdp.evaluate('window.__W56.showSlot("trace")');
      const tlPrep = await cdp.evaluate('window.__W56.prepareTraceTimelineContrast()');
      assert.equal(tlPrep.hasFileFocus, true);
      assert.ok(tlPrep.flagsCount >= 2);
      await cdp.evaluate('window.__W56.setTraceAnomActive(false)');
      items.push(await measureTargetDualFrame(cdp, 'tr.anom.idle', { selector: '#slot-trace [data-om-tl-anom-btn="true"] span', mode: 'text' }));
      await cdp.evaluate('window.__W56.setTraceAnomActive(true)');
      items.push(await measureTargetDualFrame(cdp, 'tr.anom.active', { selector: '#slot-trace [data-om-tl-anom-btn="true"] span', mode: 'text' }));
      await cdp.evaluate('window.__W56.setTraceAnomActive(false)');
      items.push(await measureTargetDualFrame(cdp, 'tr.flag.slowTtft', { selector: '#slot-trace .om-tl-ruler-flag[data-flag-kind="slow_ttft"]', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'tr.flag.rateLimit', { selector: '#slot-trace .om-tl-ruler-flag[data-flag-kind="rate_limit"]', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'tr.file.focus', { selector: '#slot-trace .om-tl-file-focus-btn', mode: 'text' }));
      await cdp.evaluate('window.__W56.clearTraceFileFocus()');
      items.push(await measureTargetDualFrame(cdp, 'tr.tag.mini', { selector: '#slot-trace .om-tl-tag-mini', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'tr.role.context', { selector: '#slot-trace .om-trace-role[data-role="context"]', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'tr.role.assistant', { selector: '#slot-trace .om-trace-role[data-role="assistant"]', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'tr.role.tool', { selector: '#slot-trace .om-trace-role[data-role="tool"]', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'tr.err.badge', { selector: '#slot-trace .om-trace-err-badge', mode: 'text' }));
      assert.equal(await cdp.evaluate('window.__W56.showTraceWfTooltip()'), true);
      items.push(await measureTargetDualFrame(cdp, 'tr.wfTooltip.title', { selector: '#slot-trace .om-tl-wf-tooltip .om-tl-tip-line1', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'tr.wfTooltip.sub', { selector: '#slot-trace .om-tl-wf-tooltip .om-tl-tip-line2', mode: 'text' }));
      await cdp.evaluate('window.__W56.hideTraceWfTooltip()');

      assert.equal(await cdp.evaluate('window.__W56.openTraceDiffDrawer()'), true);
      items.push(await measureTargetDualFrame(cdp, 'tr.diff.add', { selector: '#slot-trace .om-tl-diff-add', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'tr.diff.del', { selector: '#slot-trace .om-tl-diff-del', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'tr.btn.primary', { selector: '#slot-trace .om-tl-drawer .om-trace-pill.is-primary', mode: 'text' }));
      await cdp.evaluate('window.__W56.closeTraceDrawerViaApi()');

      await cdp.evaluate('window.__W56.setTraceView("xray")');
      items.push(await measureTargetDualFrame(cdp, 'tr.kx.bottleneck', { selector: '#slot-trace .om-kx-bottleneck-pill', mode: 'text' }));
      await cdp.evaluate('window.__W56.setTraceView("timeline")');

      await cdp.evaluate('window.__W56.showSlot("collab")');
      await cdp.evaluate('window.__W56.setCollabSubTab("members")');
      items.push(await measureTargetDualFrame(cdp, 'cb.badge.member', { selector: '#slot-collab [data-om-collab-pane="members"] .om-collab-badge', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'cb.member.ctxPct', { selector: '#slot-collab [data-om-collab-pane="members"] .om-collab-node .om-collab-node-top.om-collab-subtle span:last-child', mode: 'text' }));
      await cdp.evaluate('window.__W56.setCollabSubTab("board")');
      items.push(await measureTargetDualFrame(cdp, 'cb.badge.task', { selector: '#slot-collab [data-om-collab-tasks-body] .om-collab-badge', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'cb.cross.cardMain', { selector: '#slot-collab [data-om-collab-cross-body] .om-collab-row strong', mode: 'text' }));
      items.push(await measureTargetDualFrame(cdp, 'cb.event.detailPre', { selector: '#slot-collab [data-om-collab-event-detail] .om-collab-pre', mode: 'text' }));
      await cdp.evaluate('window.__W56.setCollabSubTab("graph")');
      items.push(await measureTargetDualFrame(cdp, 'cb.graph.edgeLabel', { selector: '#slot-collab [data-om-collab-edge-label]', mode: 'svgText' }));

      auditResults[preset] = items;
      for (const it of items) {
        assert.ok(it.changedPixels > 0, `[Preset ${preset}] ${it.label} must have visible changed pixels`);
        assert.ok(
          it.ratio >= 4.5,
          `[Preset ${preset}] ${it.label} contrast ${it.ratio}:1 < 4.5:1 (fg=${it.fgHex}, bg=${it.bgHex}, px=${it.changedPixels}/${it.peakCount})`
        );
      }
    }

    await cdp.evaluate('(async () => { window.__W56.applyThemePreset("RESET_DARK"); await window.__W56.waitFrames(2); })()');
    assert.equal(await cdp.evaluate('window.__W56.getCollapseBarTheme()'), 'dark');
    assert.equal((await cdp.evaluate('window.__W56.getRequestsThemeAttrs()')).hostPanelTone, 'dark');
    assert.equal((await cdp.evaluate('window.__W56.getTraceThemeAttrs()')).panelTone, 'dark');
    assert.equal((await cdp.evaluate('window.__W56.getCollabThemeAttrs()')).panelTone, 'dark');

    const minA = Math.min(...auditResults.A.map((x) => x.ratio));
    const minB = Math.min(...auditResults.B.map((x) => x.ratio));
    console.log(`[W56-3-02] Verified ${auditResults.A.length} targets x2 presets: minA=${minA}:1, minB=${minB}:1`);
    for (let i = 0; i < auditResults.A.length; i += 1) {
      const a = auditResults.A[i];
      const b = auditResults.B[i];
      console.log(`  ${a.label}: A=${a.ratio}:1 (${a.fgHex}/${a.bgHex}, px=${a.changedPixels}/${a.peakCount}) | B=${b.ratio}:1 (${b.fgHex}/${b.bgHex}, px=${b.changedPixels}/${b.peakCount})`);
    }
  } finally {
    await close();
  }
});

test('W56-3-03: 真无头 Chromium 验证轻量模式冷开与热切换卸载残余无限动画、双点采样零漂移及 CDP LayerTree 零多余强制合成层', { timeout: 90000 }, async (t) => {
  const coldSession = await launchW56Browser('?lite=1');
  if (!coldSession) {
    t.skip('No local Chromium/Edge binary found');
    return;
  }
  try {
    const { cdp, getLayerReasonsSummary } = coldSession;
    await cdp.evaluate('(async () => { window.__W56.showSlot("all"); await window.__W56.setCollabSubTab("overview"); await window.__W56.triggerRequestSpinFallback(true); await window.__W56.waitFrames(3); })()');
    const s1 = await cdp.evaluate('window.__W56.inspectRunningInfiniteAnimationsAndSamples()');
    await new Promise((r) => setTimeout(r, 600));
    const s2 = await cdp.evaluate('window.__W56.inspectRunningInfiniteAnimationsAndSamples()');

    assert.equal(s1.runningInfinite.length, 0, `Cold lite mode must have 0 running infinite animations: ${JSON.stringify(s1.runningInfinite)}`);
    assert.equal(s2.runningInfinite.length, 0, `Cold lite mode after 600ms must have 0 running infinite animations: ${JSON.stringify(s2.runningInfinite)}`);
    assert.ok(s1.dot && s2.dot);
    assert.equal(s1.dot.transform, s2.dot.transform);
    assert.equal(s1.dot.opacity, s2.dot.opacity);
    assert.equal(s1.dot.animationName, 'none');
    assert.equal(s1.dot.willChange, 'auto');
    assert.notEqual(s1.dot.backgroundColor, 'rgba(0, 0, 0, 0)');
    assert.ok(s1.spinSvg && s2.spinSvg);
    assert.equal(s1.spinSvg.transform, s2.spinSvg.transform);
    assert.equal(s1.spinSvg.animationName, 'none');
    assert.equal(s1.segPill?.display, 'none');
    assert.equal(s1.segPill?.willChange, 'auto');
    assert.equal(s1.closedDrawer?.display, 'none');
    assert.equal(s1.closedDrawer?.inert, true);

    const coldLayers = await getLayerReasonsSummary();
    const hasReason = (layers, needle) => layers.some((l) => (
      l.ids.some((r) => String(r).toLowerCase().includes(needle))
      || l.reasons.some((r) => String(r).toLowerCase().includes(needle))
    ));
    assert.equal(hasReason(coldLayers, 'activetransformanimation'), false, `Cold lite mode must have no ActiveTransformAnimation layer: ${JSON.stringify(coldLayers)}`);
    assert.equal(hasReason(coldLayers, 'activeopacityanimation'), false, `Cold lite mode must have no ActiveOpacityAnimation layer: ${JSON.stringify(coldLayers)}`);
    assert.equal(hasReason(coldLayers, 'willchangetransform'), false, `Cold lite mode must have no WillChangeTransform layer: ${JSON.stringify(coldLayers)}`);
    assert.equal(hasReason(coldLayers, 'willchangeopacity'), false, `Cold lite mode must have no WillChangeOpacity layer: ${JSON.stringify(coldLayers)}`);
    assert.equal(hasReason(coldLayers, 'trivial3dtransform'), false, `Cold lite mode must have no Trivial3DTransform layer: ${JSON.stringify(coldLayers)}`);
  } finally {
    await coldSession.close();
  }

  const hotSession = await launchW56Browser('');
  try {
    const { cdp, getLayerReasonsSummary } = hotSession;
    await cdp.evaluate('(async () => { window.__W56.showSlot("all"); await window.__W56.setCollabSubTab("overview"); await window.__W56.triggerRequestSpinFallback(true); await window.__W56.waitFrames(3); })()');
    const normalSnap = await cdp.evaluate('window.__W56.inspectRunningInfiniteAnimationsAndSamples()');
    assert.ok(normalSnap.runningInfinite.length >= 2, `Normal mode should run dot pulse and spinner animations: ${JSON.stringify(normalSnap)}`);
    assert.equal(normalSnap.closedDrawer?.display, 'none', 'Closed drawer should not remain laid out with 3D layer in normal mode');

    await cdp.evaluate('(async () => { window.__W56.setLiteMode(true); await window.__W56.waitFrames(3); })()');
    const h1 = await cdp.evaluate('window.__W56.inspectRunningInfiniteAnimationsAndSamples()');
    await new Promise((r) => setTimeout(r, 600));
    const h2 = await cdp.evaluate('window.__W56.inspectRunningInfiniteAnimationsAndSamples()');
    assert.equal(h1.runningInfinite.length, 0);
    assert.equal(h2.runningInfinite.length, 0);
    assert.equal(h1.dot.transform, h2.dot.transform);
    assert.equal(h1.dot.opacity, h2.dot.opacity);
    assert.equal(h1.spinSvg.transform, h2.spinSvg.transform);
    assert.equal((await cdp.evaluate('window.__W56.getRequestsThemeAttrs()')).hostLite, 'true');

    const hotLayers = await getLayerReasonsSummary();
    const hasReason = (layers, needle) => layers.some((l) => (
      l.ids.some((r) => String(r).toLowerCase().includes(needle))
      || l.reasons.some((r) => String(r).toLowerCase().includes(needle))
    ));
    assert.equal(hasReason(hotLayers, 'activetransformanimation'), false, `Hot lite mode must clear ActiveTransformAnimation: ${JSON.stringify(hotLayers)}`);
    assert.equal(hasReason(hotLayers, 'activeopacityanimation'), false, `Hot lite mode must clear ActiveOpacityAnimation: ${JSON.stringify(hotLayers)}`);
    assert.equal(hasReason(hotLayers, 'willchangetransform'), false, `Hot lite mode must clear WillChangeTransform: ${JSON.stringify(hotLayers)}`);
    assert.equal(hasReason(hotLayers, 'willchangeopacity'), false, `Hot lite mode must clear WillChangeOpacity: ${JSON.stringify(hotLayers)}`);
    assert.equal(hasReason(hotLayers, 'trivial3dtransform'), false, `Hot lite mode must clear Trivial3DTransform: ${JSON.stringify(hotLayers)}`);

    await cdp.evaluate('(async () => { window.__W56.setLiteMode(false); await window.__W56.waitFrames(3); })()');
    const restored = await cdp.evaluate('window.__W56.inspectRunningInfiniteAnimationsAndSamples()');
    assert.ok(restored.runningInfinite.length >= 2, `Exiting lite mode must restore animations: ${JSON.stringify(restored)}`);
    assert.equal(restored.dot.animationName, 'omCollabPulse');
    assert.notEqual(restored.segPill?.display, 'none');
    assert.equal((await cdp.evaluate('window.__W56.getRequestsThemeAttrs()')).hostLite, '');
  } finally {
    await hotSession.close();
  }
});

test('W56-3-04: 真无头 Chromium 验证轮询防抖零闪回、反向选区扩选、事件详情双轴滚动、ShadowRoot 展开行焦点接续与抽屉 inert 回焦闭环', { timeout: 90000 }, async (t) => {
  const session = await launchW56Browser();
  if (!session) {
    t.skip('No local Chromium/Edge binary found');
    return;
  }
  const { cdp, close } = session;
  try {
    await cdp.evaluate('window.__W56.showSlot("collab")');
    await cdp.evaluate('window.__W56.setCollabSubTab("board")');
    const setupRes = await cdp.evaluate('window.__W56.setupCollabDebounceTest()');
    assert.equal(setupRes.ok, true);
    assert.equal(setupRes.preScrollTop, 110, `Pre element should scroll to 110px (scrollHeight=${setupRes.preScrollHeight}, clientHeight=${setupRes.preClientHeight})`);

    await cdp.evaluate('window.__W56.focusCrossSearchAndTypePending("NON_EXISTENT_AGENT_QUERY_XYZ")');
    await new Promise((r) => setTimeout(r, 30));
    const debouncePoll = await cdp.evaluate('window.__W56.pollCollabNow()');
    assert.equal(debouncePoll.cSameNode, true, 'Cross search input DOM node must remain identical during poll');
    assert.equal(debouncePoll.cValue, 'NON_EXISTENT_AGENT_QUERY_XYZ', 'Pending debounce value must not be overwritten by poll');
    assert.equal(debouncePoll.crossRows, 0, 'Debounce window poll must render 0 stale rows without flash-back');
    assert.equal(debouncePoll.cFocusOut, 0, 'Cross search must not emit focusout during poll');
    assert.equal(debouncePoll.cFocusIn, 0, 'Cross search must not emit focusin during poll');
    assert.equal(debouncePoll.preScrollTop, 110, 'Event detail pre scrollTop must persist across poll');

    await new Promise((r) => setTimeout(r, 150));
    await cdp.evaluate('window.__W56.prepareEventSearchBackwardSelection()');
    await new Promise((r) => setTimeout(r, 160));
    const selInit = await cdp.evaluate('window.__W56.setEventSearchSelectionAndScroll()');
    assert.equal(selInit.selStart, 12);
    assert.equal(selInit.selEnd, 34);
    assert.equal(selInit.selDir, 'backward');
    assert.ok(selInit.scrollLeft >= 200, `Expected eSearch scrollLeft >= 200, got ${selInit.scrollLeft}`);

    const afterEventPoll = await cdp.evaluate('window.__W56.pollCollabNow()');
    assert.equal(afterEventPoll.eSameNode, true);
    assert.equal(afterEventPoll.eFocusOut, 0);
    assert.equal(afterEventPoll.eFocusIn, 0);
    assert.equal(afterEventPoll.eSelStart, 12);
    assert.equal(afterEventPoll.eSelEnd, 34);
    assert.equal(afterEventPoll.eSelDir, 'backward');
    assert.equal(afterEventPoll.eScrollLeft, selInit.scrollLeft);
    assert.equal(afterEventPoll.preScrollTop, 110);

    await cdp.pressKey('ArrowLeft', { shiftKey: true });
    await cdp.evaluate('window.__W56.waitFrames(1)');
    const afterShiftLeft = await cdp.evaluate('window.__W56.readEventSearchSelection()');
    assert.equal(afterShiftLeft.activeIsESearch, true);
    assert.equal(afterShiftLeft.selStart, 11, 'Shift+ArrowLeft on backward selection [12,34] must extend to [11,34]');
    assert.equal(afterShiftLeft.selEnd, 34);
    assert.equal(afterShiftLeft.selDir, 'backward');

    await cdp.evaluate('window.__W56.showSlot("requests")');
    for (const slotKind of ['copy', 'jump']) {
      const rtRes = await cdp.evaluate(`window.__W56.runRequestsFocusRetentionScenario(${JSON.stringify(slotKind)})`);
      assert.equal(rtRes.ok, true, `Requests focus test failed to setup (${slotKind}): ${JSON.stringify(rtRes)}`);
      assert.equal(rtRes.afterStreamMatches, true, `Shadow activeElement must stay on ${slotKind} button after streaming update`);
      assert.notEqual(rtRes.afterStreamDocActive, 'BODY', `Document activeElement must not fall back to BODY after streaming update (${slotKind})`);
      assert.equal(rtRes.afterStreamScrollTop, 60, `Table scrollTop must persist after streaming update (${slotKind})`);
      assert.equal(rtRes.afterForceMatches, true, `Shadow activeElement must stay on ${slotKind} button after forced update`);
      assert.notEqual(rtRes.afterForceDocActive, 'BODY', `Document activeElement must not fall back to BODY after forced update (${slotKind})`);
      assert.equal(rtRes.afterForceScrollTop, 60, `Table scrollTop must persist after forced update (${slotKind})`);
    }

    await cdp.evaluate('window.__W56.showSlot("trace")');
    const openState = await cdp.evaluate('window.__W56.openTraceDrawerAndFocusCloseBtn()');
    assert.equal(openState.ok, true);
    assert.equal(openState.openInert, false);
    assert.equal(openState.openAriaHidden, 'false');
    assert.equal(openState.focusedInsideOpen, true);

    const closedByClick = await cdp.evaluate('window.__W56.clickTraceDrawerCloseBtn()');
    assert.equal(closedByClick.isOpen, false);
    assert.equal(closedByClick.inert, true);
    assert.equal(closedByClick.ariaHidden, 'true');
    assert.equal(closedByClick.activeInsideDrawer, false);
    assert.equal(closedByClick.activeIsToggle, true);

    for (let step = 0; step < 8; step += 1) {
      await cdp.pressKey('Tab');
      const tabState = await cdp.evaluate('window.__W56.readTraceDrawerFocusState()');
      assert.equal(tabState.activeInsideDrawer, false, `Tab step ${step + 1} must not enter closed inert drawer`);
    }

    const reopenState = await cdp.evaluate('window.__W56.openTraceDrawerAndFocusCloseBtn()');
    assert.equal(reopenState.focusedInsideOpen, true);
    await cdp.pressKey('Escape');
    await cdp.evaluate('window.__W56.waitFrames(2)');
    const closedByEsc = await cdp.evaluate('window.__W56.readTraceDrawerFocusState()');
    assert.equal(closedByEsc.isOpen, false);
    assert.equal(closedByEsc.inert, true);
    assert.equal(closedByEsc.ariaHidden, 'true');
    assert.equal(closedByEsc.activeInsideDrawer, false);
    assert.equal(closedByEsc.activeIsToggle, true);
  } finally {
    await close();
  }
});
