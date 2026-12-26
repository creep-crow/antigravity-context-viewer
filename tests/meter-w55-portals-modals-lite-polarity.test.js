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
  'src/renderer/plan-page-redesign.js',
  'src/renderer/session-export.js',
  'src/renderer/context-menu-hub.js',
  'src/renderer/ui-feedback.js',
  'tests/meter-w55-portals-modals-lite-polarity.test.js'
];

const COLORS_SRC_PREFIX = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'colors.js'), 'utf8')
  .split('\n')
  .slice(0, 2410)
  .join('\n');
const STYLES_CSS = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles.css'), 'utf8');
const SIDEBAR_RECENT_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'sidebar-recent.js'), 'utf8');
const CONTEXT_MENU_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'context-menu-hub.js'), 'utf8');
const SESSION_EXPORT_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'session-export.js'), 'utf8');
const PLAN_REDESIGN_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'plan-page-redesign.js'), 'utf8');
const UI_FEEDBACK_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'ui-feedback.js'), 'utf8');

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

function sampleDominantBgHexFromPng(img, rect) {
  const insetX = rect.width > 8 ? 2 : 1;
  const insetY = rect.height > 8 ? 2 : 1;
  const x0 = Math.max(0, Math.floor(rect.left + insetX));
  const y0 = Math.max(0, Math.floor(rect.top + insetY));
  const x1 = Math.min(img.width - 1, Math.ceil(rect.left + rect.width - insetX));
  const y1 = Math.min(img.height - 1, Math.ceil(rect.top + rect.height - insetY));
  const freq = new Map();
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const idx = (y * img.width + x) * 4;
      const key = (img.rgba[idx] << 16) | (img.rgba[idx + 1] << 8) | img.rgba[idx + 2];
      freq.set(key, (freq.get(key) || 0) + 1);
    }
  }
  let bestKey = 0;
  let bestCount = -1;
  for (const [k, cnt] of freq.entries()) {
    if (cnt > bestCount) {
      bestCount = cnt;
      bestKey = k;
    }
  }
  const r = (bestKey >> 16) & 0xff;
  const g = (bestKey >> 8) & 0xff;
  const b = bestKey & 0xff;
  return {
    r,
    g,
    b,
    hex: '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')
  };
}

function parseCssRgba(cssColor) {
  const s = String(cssColor || '').trim();
  const m = s.match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i);
  if (m) {
    return {
      r: Number(m[1]),
      g: Number(m[2]),
      b: Number(m[3]),
      a: m[4] === undefined ? 1 : Number(m[4])
    };
  }
  const cs = s.match(/color\(\s*srgb\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)(?:\s*\/\s*([-+\d.eE]+))?\s*\)/i);
  if (cs) {
    return {
      r: Math.round(Number(cs[1]) * 255),
      g: Math.round(Number(cs[2]) * 255),
      b: Math.round(Number(cs[3]) * 255),
      a: cs[4] === undefined ? 1 : Number(cs[4])
    };
  }
  return null;
}

function compositeOver(fg, bg) {
  const a = Math.max(0, Math.min(1, fg.a));
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
    a: 1
  };
}

function rgbToHex(c) {
  return '#' + [c.r, c.g, c.b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

function computeWcagContrast(fgRgb, bgRgb) {
  const relLum = (c) => {
    const ch = [c.r, c.g, c.b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const l1 = relLum(fgRgb);
  const l2 = relLum(bgRgb);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

class W55CdpSession {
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

  async pressKey(key, opts = {}) {
    const keyDefs = {
      ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 },
      ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 },
      Enter: { code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
      Tab: { code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
      Escape: { code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }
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

function buildW55HarnessHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<title>W55 Portals Modals Lite Polarity Harness</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 1366px;
    height: 900px;
    overflow: hidden;
    background: #18181c;
    color: #ececef;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  #workspace-layout {
    display: flex;
    width: 100%;
    height: 100%;
  }
  #left-sidebar {
    width: 260px;
    padding: 12px;
    border-right: 1px solid rgba(128, 128, 128, 0.25);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  #main-stage {
    flex: 1;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .row-box {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 8px;
    border-radius: 7px;
    border: 1px solid rgba(128, 128, 128, 0.25);
  }
  #ag-profile-home-page {
    padding: 8px;
    border: 1px solid rgba(128, 128, 128, 0.25);
    border-radius: 8px;
    display: inline-flex;
    gap: 8px;
  }
  #ag-context-meter {
    position: relative;
    width: 480px;
    min-height: 220px;
    border-radius: 12px;
  }
</style>
<script src="/colors-subset.js"></script>
<script src="/sidebar-recent.js"></script>
<script src="/context-menu-hub.js"></script>
<script src="/session-export.js"></script>
<script src="/plan-page-redesign.js"></script>
<script src="/ui-feedback.js"></script>
</head>
<body>
  <div id="workspace-layout">
    <aside id="left-sidebar" data-testid="left-sidebar">
      <div id="recent-row-1" class="row-box" data-ag-recent-row="true" data-cascade-id="sess-w55-1">
        <span data-testid="conversation-title">Wave 55 Session</span>
        <button id="recent-kebab-btn" type="button" data-testid="ag-sbr-kebab-btn" aria-expanded="false">...</button>
      </div>
      <div id="recent-row-detach" class="row-box" data-ag-recent-row="true" data-cascade-id="sess-w55-detach">
        <span data-testid="conversation-title">Detach Session</span>
        <button id="detach-kebab-btn" type="button" data-testid="ag-sbr-kebab-btn" aria-expanded="false">...</button>
      </div>
      <div id="tree-sidebar" data-testid="workspace-files-sidebar">
        <div id="tree-row-1" class="row-box" tabindex="0" role="treeitem" data-testid="workspace-file-row" data-uri="file:///C:/workspace/demo.txt" data-file-path="C:/workspace/demo.txt" data-relative-path="demo.txt">
          <span>demo.txt</span>
        </div>
      </div>
      <button id="direct-share-btn" type="button" data-testid="ag-direct-share-trigger">Direct Share</button>
    </aside>
    <main id="main-stage">
      <div id="ag-profile-home-page">
        <button id="light-fb-btn" type="button">Light Feedback Action</button>
      </div>
      <div id="ag-context-meter" data-theme="dark" data-panel-tone="light"></div>
    </main>
  </div>
  <script>
    (async () => {
      try {
      const stylesCss = await (await fetch('/styles.css')).text();
      const meterHost = document.getElementById('ag-context-meter');
      const meterSr = meterHost.attachShadow({ mode: 'open' });
      const baseStyle = document.createElement('style');
      baseStyle.textContent = stylesCss;
      meterSr.appendChild(baseStyle);

      const panelWrap = document.createElement('div');
      panelWrap.id = 'plan-detail-card';
      panelWrap.style.cssText = 'padding:12px;display:flex;gap:10px;align-items:center;background:var(--ag-panel-card,#fff);color:var(--ag-host-fg,#18181b);border-radius:10px;';
      panelWrap.innerHTML = [
        '<button id="lang-wheel-trigger" type="button">Language</button>',
        '<div id="direct-currency-wrap"><button id="direct-currency-trigger" type="button" aria-expanded="false">USD</button></div>',
        '<button id="shadow-fb-btn" type="button">Shadow Feedback Action</button>'
      ].join('');
      meterSr.appendChild(panelWrap);

      ensureUiFeedbackStyles(document);
      ensureUiFeedbackStyles(meterSr);

      let currentTheme = 'dark';
      let currentPreset = 'A';

      const colorApi = window.__W55_COLORS_FACTORY__(meterHost, () => currentTheme);
      const customColors = colorApi.customColors;

      function applyThemePreset(presetName) {
        currentPreset = presetName;
        const isA = presetName === 'A';
        currentTheme = isA ? 'dark' : 'light';
        const rawHostBg = isA ? '#18181c' : '#ffffff';
        const customPanelBg = isA ? '#ffffff' : '#18181c';
        const fgInput = isA ? '#ececef' : '#18181b';
        customColors.panelBg = customPanelBg;

        document.documentElement.setAttribute('data-theme', currentTheme);
        document.body.style.background = rawHostBg;
        document.body.style.color = fgInput;
        meterHost.setAttribute('data-theme', currentTheme);

        const tokens = colorApi._computeHostThemeSurfaceTokensUncached({
          light: !isA,
          rawHostBg,
          customPanelBg,
          effectiveBg: customPanelBg,
          fgInput,
          cardInput: '',
          borderInput: null,
          seedBgMatchesRaw: true,
          hasSeedPanelSurface: false
        });
        const synced = colorApi.syncHostThemeSurfaceCssVars(!isA, {
          _precomputedTokens: tokens,
          suppressEvent: true
        });
        const panelTone = synced.popoverTone;
        meterHost.setAttribute('data-panel-tone', panelTone);

        const accentTokens = colorApi.computeAccentContrastTokens('#3274f6', panelTone, {
          bg: customPanelBg,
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
        return { presetName, currentTheme, panelTone, tokens, accentTokens };
      }

      const exportCtrl = window.AGSessionExport.createSessionExportController({
        document,
        window,
        lang: 'zh-CN',
        getTheme: () => currentTheme,
        getLang: () => 'zh-CN',
        getActiveSessionId: () => 'sess-w55-1',
        getActiveSessionTitle: () => 'Wave 55 Session',
        fetchExportMeta: async () => ({ ok: true, totalTurns: 6, title: 'Wave 55 Session' })
      });
      exportCtrl.start();

      const hub = window.AGContextMenuHub.createContextMenuHub({
        document,
        window,
        lang: 'zh-CN',
        getTheme: () => currentTheme,
        getLang: () => 'zh-CN',
        sidebarContextMenuMode: 'enhanced',
        workspaceFileTreeContextMenuEnabled: true,
        syncThemeTarget: (node) => {
          if (!node) return;
          node.setAttribute('data-theme', currentTheme);
          const tone = document.documentElement.getAttribute('data-ag-popover-tone') || meterHost.getAttribute('data-panel-tone') || currentTheme;
          node.setAttribute('data-panel-tone', tone);
        },
        onExportSession: (info) => {
          window.__w55LastExportPayload = info;
          exportCtrl.openExportModal(info || {});
        },
        onWorkspaceFs: async (req) => {
          if (req && req.action === 'verifyPath') {
            return { ok: true, resolvedPath: req.path, isDirectory: false, isProtected: false, entryName: 'demo.txt', relativePath: 'demo.txt' };
          }
          return { ok: true };
        }
      });
      hub.start();

      const planCtrl = window.AGPlanPageRedesign.createPlanPageRedesignController({
        win: window,
        doc: document,
        getShadowRoots: () => [meterSr],
        getEl: (id) => meterSr.getElementById(id) || document.getElementById(id),
        getLang: () => 'zh-CN',
        getTheme: () => meterHost.getAttribute('data-panel-tone') || currentTheme,
        getPlanStatus: () => ({ tier: 'pro', subscriptionCurrency: 'USD', currency: 'USD' })
      });
      planCtrl.ensureAllStylesInjected();

      let activeLangOverlay = null;
      let pendingLightResolver = null;
      let pendingShadowResolver = null;
      let pendingLightPromise = null;
      let pendingShadowPromise = null;

      function getDeepActiveInfo() {
        let el = document.activeElement;
        let hops = 0;
        while (el && el.shadowRoot && el.shadowRoot.activeElement && hops < 8) {
          const next = el.shadowRoot.activeElement;
          if (!next || next === el) break;
          el = next;
          hops += 1;
        }
        return {
          tag: el ? el.tagName : '',
          id: el ? (el.id || '') : '',
          testId: el && el.getAttribute ? (el.getAttribute('data-testid') || '') : '',
          isConnected: el ? el.isConnected : false
        };
      }

      function setLiteFlags(mode) {
        const setOn = (el, on) => {
          if (!el) return;
          if (on) el.setAttribute('data-ag-lite-mode', 'true');
          else el.removeAttribute('data-ag-lite-mode');
        };
        if (mode === 'off') {
          setOn(document.documentElement, false);
          setOn(document.body, false);
          setOn(meterHost, false);
        } else if (mode === 'html') {
          setOn(document.documentElement, true);
          setOn(document.body, false);
          setOn(meterHost, false);
        } else if (mode === 'body') {
          setOn(document.documentElement, false);
          setOn(document.body, true);
          setOn(meterHost, false);
        } else if (mode === 'html+body') {
          setOn(document.documentElement, true);
          setOn(document.body, true);
          setOn(meterHost, false);
        } else if (mode === 'all') {
          setOn(document.documentElement, true);
          setOn(document.body, true);
          setOn(meterHost, true);
        }
        window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: mode !== 'off' } }));
        document.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: mode !== 'off' } }));
      }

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

      function collectElementColorAudit(el, label) {
        if (!el) return { label, missing: true };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const cs = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const chain = [];
        let cur = el;
        let hops = 0;
        while (cur && hops < 24) {
          if (cur.nodeType === 1) {
            const bg = getComputedStyle(cur).backgroundColor;
            if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') chain.push(bg);
          }
          cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
          hops += 1;
        }
        return {
          label,
          missing: false,
          text: String(el.textContent || '').trim(),
          fontSize: cs.fontSize,
          color: cs.color,
          bgColor: cs.backgroundColor,
          borderColor: cs.borderTopColor || cs.borderColor,
          outline: cs.outline,
          outlineStyle: cs.outlineStyle,
          outlineColor: cs.outlineColor,
          bgChain: chain,
          rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        };
      }

      window.__W55 = {
        applyThemePreset,
        setLiteFlags,
        waitFrames,
        getDeepActiveInfo,
        openRecentMenu(rowId = 'recent-row-1', btnId = 'recent-kebab-btn', sessionId = 'sess-w55-1') {
          const row = document.getElementById(rowId);
          const btn = document.getElementById(btnId);
          btn.focus();
          return hub.toggleRecentSessionMenu({
            anchorEl: btn,
            row,
            sessionId,
            sessionTitle: 'Wave 55 Session',
            focusFirst: true
          });
        },
        clickExportBtn(btnId) {
          const host = document.getElementById('ag-session-export-modal-host');
          const btn = host?.shadowRoot?.getElementById(btnId);
          btn?.click();
          return Boolean(btn);
        },
        openDirectExportModal() {
          const btn = document.getElementById('direct-share-btn');
          btn.focus();
          return exportCtrl.openExportModal({ triggerElement: btn, sessionId: 'sess-w55-1', sessionTitle: 'Wave 55 Session' });
        },
        closeExportModal() {
          exportCtrl.closeModal({ restoreFocus: false });
        },
        detachButton(btnId) {
          const el = document.getElementById(btnId);
          el?.remove();
          return !el || !el.isConnected;
        },
        getModalAndMenuPresence() {
          return {
            hasMenuHost: Boolean(document.getElementById('ag-context-menu-hub-host')),
            hasExportHost: Boolean(document.getElementById('ag-session-export-modal-host')),
            kebabExpanded: document.getElementById('recent-kebab-btn')?.getAttribute('aria-expanded') || ''
          };
        },
        openLanguageWheel() {
          if (activeLangOverlay) {
            try { activeLangOverlay.close({ restoreFocus: false }); } catch { }
            activeLangOverlay = null;
          }
          const trig = meterSr.getElementById('lang-wheel-trigger');
          activeLangOverlay = window.AGPlanPageRedesign.openLanguageWheelPopover({
            doc: document,
            win: window,
            triggerEl: trig,
            theme: currentTheme,
            currentLang: 'zh-CN'
          });
          return Boolean(activeLangOverlay);
        },
        closeLanguageWheel() {
          if (activeLangOverlay) {
            try { activeLangOverlay.close({ restoreFocus: false }); } catch { }
            activeLangOverlay = null;
          }
        },
        openCurrencyWheel() {
          const trig = meterSr.getElementById('direct-currency-trigger');
          const inst = planCtrl.openWheel('currency', trig);
          return Boolean(inst);
        },
        closeCurrencyWheel() {
          planCtrl.closeWheel({ restoreFocus: false });
        },
        selectCurrencyIndex(idx) {
          const w = planCtrl.getActiveWheel();
          if (!w) return null;
          w.pos = idx;
          w.targetPos = null;
          w.vel = 0;
          w.renderFrame();
          return w.getCurrentItem()?.curCode || null;
        },
        getCurrencySelectedCode() {
          return planCtrl.getActiveWheel()?.getCurrentItem()?.curCode || null;
        },
        getLanguageSelectedCode() {
          return activeLangOverlay?.wheel?.getCurrentItem()?.code || null;
        },
        openTreeMenuAndTrashDialog: async () => {
          const row = document.getElementById('tree-row-1');
          row.focus();
          const rect = row.getBoundingClientRect();
          row.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: rect.left + 20,
            clientY: rect.top + 10
          }));
          for (let i = 0; i < 30; i += 1) {
            const mh = document.getElementById('ag-context-menu-hub-host');
            const trashBtn = mh?.shadowRoot?.querySelector('[data-testid="ag-cm-tree-trash"]');
            if (trashBtn) {
              const menuEl = mh.shadowRoot.querySelector('.ag-cm-menu');
              const menuCs = getComputedStyle(menuEl);
              const menuSnap = {
                animationName: menuCs.animationName,
                animationDuration: menuCs.animationDuration,
                willChange: menuCs.willChange
              };
              trashBtn.click();
              await waitFrames(2);
              return { ok: true, menuSnap };
            }
            await new Promise((r) => setTimeout(r, 20));
          }
          return { ok: false };
        },
        openTreeMenuOnly: async () => {
          const row = document.getElementById('tree-row-1');
          row.focus();
          const rect = row.getBoundingClientRect();
          row.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: rect.left + 20,
            clientY: rect.top + 10
          }));
          for (let i = 0; i < 30; i += 1) {
            const mh = document.getElementById('ag-context-menu-hub-host');
            const menuEl = mh?.shadowRoot?.querySelector('.ag-cm-menu');
            if (menuEl) {
              await waitFrames(2);
              const cs = getComputedStyle(menuEl);
              return {
                ok: true,
                animationName: cs.animationName,
                animationDuration: cs.animationDuration,
                willChange: cs.willChange
              };
            }
            await new Promise((r) => setTimeout(r, 20));
          }
          return { ok: false };
        },
        closeContextOverlays() {
          hub.closeMenu({ restoreFocus: false });
          const dlg = document.getElementById('ag-cm-dialog-host');
          const cancelBtn = dlg?.shadowRoot?.querySelector('[data-testid="ag-cm-dialog-cancel"]');
          if (cancelBtn) cancelBtn.click();
        },
        startPendingFeedbackButtons() {
          const lightBtn = document.getElementById('light-fb-btn');
          const shadowBtn = meterSr.getElementById('shadow-fb-btn');
          if (!pendingLightResolver) {
            pendingLightPromise = runWithFeedback(lightBtn, () => new Promise((r) => { pendingLightResolver = r; }), { silent: true });
          }
          if (!pendingShadowResolver) {
            pendingShadowPromise = runWithFeedback(shadowBtn, () => new Promise((r) => { pendingShadowResolver = r; }), { silent: true });
          }
          return true;
        },
        finishPendingFeedbackButtons: async () => {
          if (pendingLightResolver) { pendingLightResolver({ ok: true }); pendingLightResolver = null; }
          if (pendingShadowResolver) { pendingShadowResolver({ ok: true }); pendingShadowResolver = null; }
          await Promise.all([pendingLightPromise, pendingShadowPromise].filter(Boolean));
          pendingLightPromise = null;
          pendingShadowPromise = null;
          const lightBtn = document.getElementById('light-fb-btn');
          const shadowBtn = meterSr.getElementById('shadow-fb-btn');
          return {
            light: {
              disabled: lightBtn.disabled,
              ariaBusy: lightBtn.getAttribute('aria-busy'),
              loadingAttr: lightBtn.getAttribute('data-ag-fb-loading'),
              hasClass: lightBtn.classList.contains('ag-fb-loading')
            },
            shadow: {
              disabled: shadowBtn.disabled,
              ariaBusy: shadowBtn.getAttribute('aria-busy'),
              loadingAttr: shadowBtn.getAttribute('data-ag-fb-loading'),
              hasClass: shadowBtn.classList.contains('ag-fb-loading')
            }
          };
        },
        inspectLiteSnapshot() {
          const supportsWebkitBackdrop = CSS.supports('-webkit-backdrop-filter', 'blur(2px)');
          const langPortal = document.querySelector('[data-ag-plan-wheel-portal="language"]');
          const langSr = langPortal?.shadowRoot || null;
          const langBackdrop = langSr?.querySelector('.ag-pw-backdrop');
          const langCard = langSr?.querySelector('.ag-pw-card');
          const langArrow = langSr?.querySelector('.ag-pw-arrow-svg');
          const langDot = langSr?.querySelector('.ag-pw-touch-dot');
          const langPill = langSr?.querySelector('.ag-pw-float-pill');
          const langItems = Array.from(langSr?.querySelectorAll('.ag-pw-item') || []);

          const curBox = meterSr.querySelector('.ag-plan-wheel-floating[data-plan-wheel-overlay="currency"]');
          const curCard = curBox?.querySelector('.ag-pw-card');
          const curArrow = curBox?.querySelector('.ag-pw-arrow-svg');
          const curDot = curBox?.querySelector('.ag-pw-touch-dot');
          const curPill = curBox?.querySelector('.ag-pw-float-pill');
          const curItems = Array.from(curBox?.querySelectorAll('.ag-pw-item') || []);

          const expHost = document.getElementById('ag-session-export-modal-host');
          const expBackdrop = expHost?.shadowRoot?.querySelector('.ag-se-backdrop');
          const expCard = expHost?.shadowRoot?.querySelector('.ag-se-card');

          const dlgHost = document.getElementById('ag-cm-dialog-host');
          const dlgBackdrop = dlgHost?.shadowRoot?.querySelector('.backdrop');

          const menuHost = document.getElementById('ag-context-menu-hub-host');
          const menuEl = menuHost?.shadowRoot?.querySelector('.ag-cm-menu');

          const lightBtn = document.getElementById('light-fb-btn');
          const shadowBtn = meterSr.getElementById('shadow-fb-btn');

          const readBackdrop = (el) => {
            if (!el) return null;
            const cs = getComputedStyle(el);
            return {
              backdropFilter: cs.backdropFilter,
              webkitBackdropFilter: cs.webkitBackdropFilter,
              animationName: cs.animationName,
              animationDuration: cs.animationDuration
            };
          };
          const readItems = (items) => items
            .filter((n) => getComputedStyle(n).display !== 'none')
            .map((n) => {
              const cs = getComputedStyle(n);
              return {
                filter: cs.filter,
                inlineFilter: n.style.filter,
                willChange: cs.willChange,
                transform: cs.transform
              };
            });
          const readBefore = (btn) => {
            if (!btn) return null;
            const cs = getComputedStyle(btn, '::before');
            const anims = btn.getAnimations({ subtree: false })
              .filter((a) => a.effect && a.effect.pseudoElement === '::before')
              .map((a) => ({
                name: a.animationName || '',
                playState: a.playState,
                currentTime: a.currentTime
              }));
            return {
              animationName: cs.animationName,
              animationPlayState: cs.animationPlayState,
              willChange: cs.willChange,
              transform: cs.transform,
              content: cs.content,
              disabled: btn.disabled,
              ariaBusy: btn.getAttribute('aria-busy'),
              anims
            };
          };

          return {
            supportsWebkitBackdrop,
            langBackdrop: readBackdrop(langBackdrop),
            langCard: langCard ? { animationName: getComputedStyle(langCard).animationName, willChange: getComputedStyle(langCard).willChange } : null,
            langArrowWillChange: langArrow ? getComputedStyle(langArrow).willChange : null,
            langDotWillChange: langDot ? getComputedStyle(langDot).willChange : null,
            langPillFilter: langPill ? getComputedStyle(langPill).filter : null,
            langItems: readItems(langItems),
            curCard: curCard ? { animationName: getComputedStyle(curCard).animationName, willChange: getComputedStyle(curCard).willChange } : null,
            curArrowWillChange: curArrow ? getComputedStyle(curArrow).willChange : null,
            curDotWillChange: curDot ? getComputedStyle(curDot).willChange : null,
            curPillFilter: curPill ? getComputedStyle(curPill).filter : null,
            curItems: readItems(curItems),
            expBackdrop: readBackdrop(expBackdrop),
            expCard: expCard ? { animationName: getComputedStyle(expCard).animationName } : null,
            dlgBackdrop: readBackdrop(dlgBackdrop),
            menu: menuEl ? { animationName: getComputedStyle(menuEl).animationName, willChange: getComputedStyle(menuEl).willChange } : null,
            lightFb: readBefore(lightBtn),
            shadowFb: readBefore(shadowBtn)
          };
        },
        monitorFeedbackSpin800ms: async () => {
          const lightBtn = document.getElementById('light-fb-btn');
          const shadowBtn = meterSr.getElementById('shadow-fb-btn');
          const samples = [];
          const startedAt = performance.now();
          while (performance.now() - startedAt < 820) {
            const countRunning = (btn) => btn.getAnimations({ subtree: false })
              .filter((a) => a.animationName === 'agFbSpin' && a.playState === 'running')
              .length;
            samples.push({
              t: Math.round(performance.now() - startedAt),
              lightRunning: countRunning(lightBtn),
              shadowRunning: countRunning(shadowBtn)
            });
            await new Promise((r) => setTimeout(r, 120));
          }
          return samples;
        },
        setPageHiddenFlag(hidden) {
          if (hidden) {
            document.documentElement.setAttribute('data-ag-page-hidden', 'true');
            meterHost.setAttribute('data-ag-page-hidden', 'true');
          } else {
            document.documentElement.setAttribute('data-ag-page-hidden', 'false');
            meterHost.setAttribute('data-ag-page-hidden', 'false');
          }
        },
        inspectSingleTarget: async (targetName, key) => {
          let el = null;
          let label = targetName + '.' + key;
          if (targetName === 'lang' && key === 'chipAll') {
            const sr = document.querySelector('[data-ag-plan-wheel-portal="language"]')?.shadowRoot;
            el = sr?.querySelector('.ag-pw-chip.is-active');
          } else if (targetName === 'currency' && key === 'footHint') {
            const box = meterSr.querySelector('.ag-plan-wheel-floating[data-plan-wheel-overlay="currency"]');
            el = box?.querySelector('.ag-pw-foot-hint');
          } else if (targetName === 'export') {
            const sr = document.getElementById('ag-session-export-modal-host')?.shadowRoot;
            if (key === 'pdfBadge') el = sr?.querySelector('.ag-se-fmt-card[data-fmt="pdf"] .ag-se-fmt-badge');
            else if (key === 'activeFmtDesc') el = sr?.querySelector('.ag-se-fmt-card.is-active .ag-se-fmt-desc');
            else if (key === 'fontSizeVal') el = sr?.getElementById('ag-se-font-size-val');
          } else if (targetName === 'dialog') {
            const sr = document.getElementById('ag-cm-dialog-host')?.shadowRoot;
            if (key === 'title') el = sr?.querySelector('h3');
            else if (key === 'body') el = sr?.querySelector('p');
            else if (key === 'dangerBtn') el = sr?.querySelector('button.danger');
          } else if (targetName === 'menu' && key === 'firstItem') {
            const sr = document.getElementById('ag-context-menu-hub-host')?.shadowRoot;
            el = sr?.querySelector('.ag-cm-item:not(.is-danger)');
          }
          if (el) {
            el.scrollIntoView({ block: 'center', inline: 'center' });
            await waitFrames(2);
          }
          return collectElementColorAudit(el, label);
        },
        focusDangerButtonAndReadRing() {
          const sr = document.getElementById('ag-cm-dialog-host')?.shadowRoot;
          const btn = sr?.querySelector('button.danger');
          if (!btn) return null;
          btn.focus();
          const cs = getComputedStyle(btn);
          return {
            borderColor: cs.borderTopColor,
            outlineColor: cs.outlineColor,
            outlineWidth: cs.outlineWidth,
            outlineStyle: cs.outlineStyle,
            color: cs.color,
            backgroundColor: cs.backgroundColor
          };
        }
      };

      applyThemePreset('A');
      window.__W55_READY = true;
      } catch (bootErr) {
        window.__W55_BOOT_ERROR = String(bootErr && bootErr.stack || bootErr);
      }
    })();
  </script>
</body>
</html>`;
}

async function launchW55Browser() {
  const browserInfo = findBrowserExecutable();
  const browserExe = typeof browserInfo === 'string' ? browserInfo : browserInfo?.path;
  if (!browserExe) return null;

  const colorsSubsetScript = `
    window.__W55_COLORS_FACTORY__ = function(host, resolveTheme) {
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
    '/': { contentType: 'text/html; charset=utf-8', body: buildW55HarnessHtml() },
    '/styles.css': { contentType: 'text/css; charset=utf-8', body: STYLES_CSS },
    '/colors-subset.js': { contentType: 'application/javascript; charset=utf-8', body: colorsSubsetScript },
    '/sidebar-recent.js': { contentType: 'application/javascript; charset=utf-8', body: SIDEBAR_RECENT_SRC },
    '/context-menu-hub.js': { contentType: 'application/javascript; charset=utf-8', body: CONTEXT_MENU_SRC },
    '/session-export.js': { contentType: 'application/javascript; charset=utf-8', body: SESSION_EXPORT_SRC },
    '/plan-page-redesign.js': { contentType: 'application/javascript; charset=utf-8', body: PLAN_REDESIGN_SRC },
    '/ui-feedback.js': { contentType: 'application/javascript; charset=utf-8', body: UI_FEEDBACK_SRC }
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
  const baseUrl = `http://127.0.0.1:${port}/`;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w55-browser-'));

  let proc = null;
  let cdp = null;
  try {
    proc = spawn(browserExe, [
      '--headless=new',
      '--remote-debugging-port=0',
      '--window-size=1366,900',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      `--user-data-dir=${profileDir}`,
      baseUrl
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });

    const cdpPort = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => reject(new Error(`Browser DevTools endpoint timed out. stderr=${stderrBuf.slice(-400)}`)), 15000);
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

    cdp = new W55CdpSession(pageWsUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('LayerTree.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1366,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
    });

    let latestLayers = [];
    cdp.on('LayerTree.layerTreeDidChange', (params) => {
      if (Array.isArray(params?.layers)) latestLayers = params.layers;
    });

    for (let i = 0; i < 60; i += 1) {
      const state = await cdp.evaluate('({ ready: Boolean(window.__W55_READY), err: window.__W55_BOOT_ERROR || "" })');
      if (state.err) throw new Error(`Harness boot error: ${state.err}`);
      if (state.ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(await cdp.evaluate('Boolean(window.__W55_READY)'), true, 'Harness page did not become ready');

    const getLayerReasonsSummary = async () => {
      await cdp.evaluate('window.__W55.waitFrames(3)');
      await new Promise((r) => setTimeout(r, 120));
      const allReasons = [];
      for (const layer of latestLayers) {
        if (!layer?.layerId) continue;
        try {
          const res = await cdp.send('LayerTree.compositingReasons', { layerId: layer.layerId });
          const reasons = Array.isArray(res?.compositingReasonIds)
            ? res.compositingReasonIds
            : (Array.isArray(res?.compositingReasons) ? res.compositingReasons : []);
          const textReasons = Array.isArray(res?.compositingReasons) ? res.compositingReasons : [];
          allReasons.push({
            layerId: layer.layerId,
            width: layer.width,
            height: layer.height,
            ids: reasons,
            reasons: textReasons
          });
        } catch { }
      }
      return allReasons;
    };

    const close = async () => {
      try { cdp?.close(); } catch { }
      try { proc?.kill(); } catch { }
      try { server.closeAllConnections?.(); } catch { }
      await new Promise((resolve) => server.close(() => resolve()));
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { }
    };

    return { cdp, getLayerReasonsSummary, close };
  } catch (err) {
    try { cdp?.close(); } catch { }
    try { proc?.kill(); } catch { }
    try { server.closeAllConnections?.(); } catch { }
    await new Promise((resolve) => server.close(() => resolve()));
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { }
    throw err;
  }
}

function measureContrastWithScreenshot(png, auditItem) {
  assert.equal(auditItem.missing, false, `Target element missing: ${auditItem.label}`);
  assert.ok(auditItem.rect.width > 0 && auditItem.rect.height > 0, `Target element has empty rect: ${auditItem.label}`);
  const sampledBg = sampleDominantBgHexFromPng(png, auditItem.rect);
  const rawFg = parseCssRgba(auditItem.color);
  assert.ok(rawFg, `Failed to parse fg color for ${auditItem.label}: ${auditItem.color}`);
  let effectiveFg = rawFg;
  if (rawFg.a < 0.999) {
    let base = sampledBg;
    if (Array.isArray(auditItem.bgChain) && auditItem.bgChain.length > 0) {
      let acc = { r: sampledBg.r, g: sampledBg.g, b: sampledBg.b, a: 1 };
      for (let i = auditItem.bgChain.length - 1; i >= 0; i -= 1) {
        const parsed = parseCssRgba(auditItem.bgChain[i]);
        if (parsed && parsed.a > 0) acc = compositeOver(parsed, acc);
      }
      base = acc;
    }
    effectiveFg = compositeOver(rawFg, base);
  }
  const ratio = computeWcagContrast(effectiveFg, sampledBg);
  return {
    label: auditItem.label,
    text: auditItem.text,
    fontSize: auditItem.fontSize,
    fgHex: rgbToHex(effectiveFg),
    bgHex: sampledBg.hex,
    ratio: Number(ratio.toFixed(3))
  };
}

test('W55-01: 全部 5 个白名单文件满足词法级 0 普通注释硬断言', () => {
  for (const relPath of TARGET_FILES) {
    const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    const hits = scanOrdinaryCommentsLexical(src);
    assert.deepEqual(
      hits,
      [],
      `${relPath} 词法级普通注释计数必须为 0，实际检出: ${JSON.stringify(hits.slice(0, 5))}`
    );
  }
});

test('W55-02: 真无头 Chromium 验证会话菜单进入导出框 4 组主题与模式退出回焦、对照与防分离节点保护', { timeout: 90000 }, async (t) => {
  const session = await launchW55Browser();
  if (!session) {
    t.skip('No local Chromium/Edge binary found');
    return;
  }
  const { cdp, close } = session;
  try {
    const combos = [
      { preset: 'A', lite: 'off' },
      { preset: 'A', lite: 'all' },
      { preset: 'B', lite: 'off' },
      { preset: 'B', lite: 'all' }
    ];
    const exitModes = ['escape', 'cancel', 'close'];

    for (const combo of combos) {
      await cdp.evaluate(`(async () => { window.__W55.applyThemePreset(${JSON.stringify(combo.preset)}); window.__W55.setLiteFlags(${JSON.stringify(combo.lite)}); await window.__W55.waitFrames(2); })()`);

      for (const exitMode of exitModes) {
        const opened = await cdp.evaluate('window.__W55.openRecentMenu()');
        assert.equal(opened, true, `Failed to open recent menu (${combo.preset}/${combo.lite}/${exitMode})`);
        const firstFocus = await cdp.evaluate('window.__W55.getDeepActiveInfo()');
        assert.equal(firstFocus.testId, 'ag-cm-recent-rename');

        for (let step = 0; step < 9; step += 1) {
          await cdp.pressKey('ArrowDown');
        }
        const beforeEnter = await cdp.evaluate('window.__W55.getDeepActiveInfo()');
        assert.equal(beforeEnter.testId, 'ag-cm-export-session', `Expected export item focus (${combo.preset}/${combo.lite})`);

        await cdp.pressKey('Enter');
        await cdp.evaluate('window.__W55.waitFrames(2)');
        const afterEnter = await cdp.evaluate('window.__W55.getDeepActiveInfo()');
        assert.equal(afterEnter.id, 'ag-se-close', `Export modal initial focus should be ag-se-close (${combo.preset}/${combo.lite})`);

        await cdp.pressKey('Tab', { shiftKey: true });
        const shiftTabFocus = await cdp.evaluate('window.__W55.getDeepActiveInfo()');
        assert.equal(shiftTabFocus.testId, 'ag-export-submit', `Shift+Tab should wrap to ag-export-submit (${combo.preset}/${combo.lite})`);

        await cdp.pressKey('Tab');
        const tabBackFocus = await cdp.evaluate('window.__W55.getDeepActiveInfo()');
        assert.equal(tabBackFocus.id, 'ag-se-close', `Tab should wrap back to ag-se-close (${combo.preset}/${combo.lite})`);

        if (exitMode === 'escape') {
          await cdp.pressKey('Escape');
        } else if (exitMode === 'cancel') {
          const clicked = await cdp.evaluate('window.__W55.clickExportBtn("ag-se-cancel")');
          assert.equal(clicked, true);
        } else {
          const clicked = await cdp.evaluate('window.__W55.clickExportBtn("ag-se-close")');
          assert.equal(clicked, true);
        }
        await new Promise((r) => setTimeout(r, 140));

        const afterExit = await cdp.evaluate('window.__W55.getDeepActiveInfo()');
        const presence = await cdp.evaluate('window.__W55.getModalAndMenuPresence()');
        assert.equal(afterExit.testId, 'ag-sbr-kebab-btn', `${combo.preset}/${combo.lite}/${exitMode} must return focus to ag-sbr-kebab-btn, got ${JSON.stringify(afterExit)}`);
        assert.equal(afterExit.id, 'recent-kebab-btn');
        assert.equal(afterExit.isConnected, true);
        assert.equal(presence.kebabExpanded, 'false');
        assert.equal(presence.hasMenuHost, false);
        assert.equal(presence.hasExportHost, false);
      }

      await cdp.evaluate('window.__W55.openRecentMenu()');
      await cdp.pressKey('Tab');
      await new Promise((r) => setTimeout(r, 60));
      const tabControlFocus = await cdp.evaluate('window.__W55.getDeepActiveInfo()');
      assert.equal(tabControlFocus.id, 'recent-kebab-btn', `Tab exit on menu must restore recent-kebab-btn (${combo.preset}/${combo.lite})`);
    }

    await cdp.evaluate('window.__W55.openDirectExportModal()');
    await cdp.evaluate('window.__W55.waitFrames(2)');
    await cdp.pressKey('Escape');
    await new Promise((r) => setTimeout(r, 80));
    const directReturn = await cdp.evaluate('window.__W55.getDeepActiveInfo()');
    assert.equal(directReturn.id, 'direct-share-btn');

    await cdp.evaluate('window.__W55.openRecentMenu("recent-row-detach", "detach-kebab-btn", "sess-w55-detach")');
    for (let step = 0; step < 9; step += 1) {
      await cdp.pressKey('ArrowDown');
    }
    await cdp.pressKey('Enter');
    await cdp.evaluate('window.__W55.waitFrames(2)');
    const detachedOk = await cdp.evaluate('window.__W55.detachButton("detach-kebab-btn")');
    assert.equal(detachedOk, true);
    await cdp.pressKey('Escape');
    await new Promise((r) => setTimeout(r, 120));
    const afterDetachedExit = await cdp.evaluate('window.__W55.getDeepActiveInfo()');
    assert.notEqual(afterDetachedExit.id, 'detach-kebab-btn');
    assert.equal(afterDetachedExit.isConnected, true);
  } finally {
    await close();
  }
});

test('W55-03: 真无头 Chromium 验证轻量模式冷开与热切换卸载三处遮罩模糊、滚轮模糊、反馈伪元素动画及 CDP 合成层', { timeout: 90000 }, async (t) => {
  const session = await launchW55Browser();
  if (!session) {
    t.skip('No local Chromium/Edge binary found');
    return;
  }
  const { cdp, getLayerReasonsSummary, close } = session;
  try {
    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("A"); window.__W55.setLiteFlags("all"); await window.__W55.waitFrames(2); })()');
    await cdp.evaluate('window.__W55.startPendingFeedbackButtons()');
    await cdp.evaluate('window.__W55.openDirectExportModal()');
    const coldTree = await cdp.evaluate('window.__W55.openTreeMenuAndTrashDialog()');
    assert.equal(coldTree.ok, true);
    assert.equal(coldTree.menuSnap.animationName, 'none');
    assert.equal(coldTree.menuSnap.willChange, 'auto');
    await cdp.evaluate('window.__W55.openCurrencyWheel()');
    await cdp.evaluate('window.__W55.openLanguageWheel()');

    await new Promise((r) => setTimeout(r, 420));
    const coldSnap = await cdp.evaluate('window.__W55.inspectLiteSnapshot()');
    assert.equal(coldSnap.langBackdrop.backdropFilter, 'none');
    assert.equal(coldSnap.langBackdrop.animationName, 'none');
    assert.equal(coldSnap.expBackdrop.backdropFilter, 'none');
    assert.equal(coldSnap.expBackdrop.animationName, 'none');
    assert.equal(coldSnap.expCard.animationName, 'none');
    assert.equal(coldSnap.dlgBackdrop.backdropFilter, 'none');
    if (coldSnap.supportsWebkitBackdrop) {
      assert.equal(coldSnap.langBackdrop.webkitBackdropFilter, 'none');
      assert.equal(coldSnap.expBackdrop.webkitBackdropFilter, 'none');
      assert.equal(coldSnap.dlgBackdrop.webkitBackdropFilter, 'none');
    }

    assert.equal(coldSnap.langCard.animationName, 'none');
    assert.equal(coldSnap.langCard.willChange, 'auto');
    assert.equal(coldSnap.langArrowWillChange, 'auto');
    assert.equal(coldSnap.langDotWillChange, 'auto');
    assert.equal(coldSnap.langPillFilter, 'none');
    assert.ok(coldSnap.langItems.length >= 3);
    for (const item of coldSnap.langItems) {
      assert.equal(item.filter, 'none');
      assert.equal(item.willChange, 'auto');
      assert.notEqual(item.transform, 'none');
    }

    assert.equal(coldSnap.curCard.animationName, 'none');
    assert.equal(coldSnap.curCard.willChange, 'auto');
    assert.equal(coldSnap.curArrowWillChange, 'auto');
    assert.equal(coldSnap.curDotWillChange, 'auto');
    assert.equal(coldSnap.curPillFilter, 'none');
    assert.ok(coldSnap.curItems.length >= 3);
    for (const item of coldSnap.curItems) {
      assert.equal(item.filter, 'none');
      assert.equal(item.willChange, 'auto');
      assert.notEqual(item.transform, 'none');
    }

    assert.equal(coldSnap.lightFb.animationName, 'none');
    assert.equal(coldSnap.lightFb.willChange, 'auto');
    assert.equal(coldSnap.lightFb.transform, 'none');
    assert.equal(coldSnap.lightFb.disabled, true);
    assert.equal(coldSnap.lightFb.ariaBusy, 'true');
    assert.equal(coldSnap.shadowFb.animationName, 'none');
    assert.equal(coldSnap.shadowFb.willChange, 'auto');
    assert.equal(coldSnap.shadowFb.transform, 'none');
    assert.equal(coldSnap.shadowFb.disabled, true);
    assert.equal(coldSnap.shadowFb.ariaBusy, 'true');

    const spinSamples800 = await cdp.evaluate('window.__W55.monitorFeedbackSpin800ms()');
    assert.ok(spinSamples800.length >= 5);
    for (const s of spinSamples800) {
      assert.equal(s.lightRunning, 0, `Light DOM feedback spinner should not run in lite mode: ${JSON.stringify(s)}`);
      assert.equal(s.shadowRunning, 0, `Shadow DOM feedback spinner should not run in lite mode: ${JSON.stringify(s)}`);
    }

    const coldLayers = await getLayerReasonsSummary();
    const hasReason = (layers, needle) => layers.some((l) => (
      l.ids.some((r) => String(r).toLowerCase().includes(needle))
      || l.reasons.some((r) => String(r).toLowerCase().includes(needle))
    ));
    assert.equal(hasReason(coldLayers, 'backdropfilter'), false, `Lite mode should have zero BackdropFilter layers: ${JSON.stringify(coldLayers)}`);
    assert.equal(hasReason(coldLayers, 'willchangefilter'), false, `Lite mode should have zero WillChangeFilter layers: ${JSON.stringify(coldLayers)}`);

    await cdp.evaluate('window.__W55.closeContextOverlays(); window.__W55.closeExportModal(); window.__W55.closeLanguageWheel(); window.__W55.closeCurrencyWheel();');
    await cdp.evaluate('(async () => { window.__W55.setLiteFlags("off"); await window.__W55.waitFrames(2); })()');

    await cdp.evaluate('window.__W55.openDirectExportModal()');
    await cdp.evaluate('window.__W55.openTreeMenuAndTrashDialog()');
    await cdp.evaluate('window.__W55.openCurrencyWheel()');
    await cdp.evaluate('window.__W55.openLanguageWheel()');
    await cdp.evaluate('window.__W55.waitFrames(3)');

    const normalSnap = await cdp.evaluate('window.__W55.inspectLiteSnapshot()');
    assert.match(normalSnap.langBackdrop.backdropFilter, /blur\(/);
    assert.match(normalSnap.expBackdrop.backdropFilter, /blur\(/);
    assert.match(normalSnap.dlgBackdrop.backdropFilter, /blur\(/);
    assert.ok(normalSnap.langItems.some((it) => /blur\(/.test(it.filter)));
    assert.ok(normalSnap.curItems.some((it) => /blur\(/.test(it.filter)));
    assert.equal(normalSnap.lightFb.animationName, 'agFbSpin');
    assert.equal(normalSnap.shadowFb.animationName, 'agFbSpin');

    for (const hotMode of ['html', 'body', 'html+body', 'all']) {
      await cdp.evaluate(`(async () => { window.__W55.setLiteFlags(${JSON.stringify(hotMode)}); await window.__W55.waitFrames(2); })()`);
      const hotSnap = await cdp.evaluate('window.__W55.inspectLiteSnapshot()');
      assert.equal(hotSnap.langBackdrop.backdropFilter, 'none', `hot ${hotMode} langBackdrop`);
      assert.equal(hotSnap.expBackdrop.backdropFilter, 'none', `hot ${hotMode} expBackdrop`);
      assert.equal(hotSnap.dlgBackdrop.backdropFilter, 'none', `hot ${hotMode} dlgBackdrop`);
      assert.equal(hotSnap.langItems.every((it) => it.filter === 'none' && it.willChange === 'auto'), true, `hot ${hotMode} langItems`);
      assert.equal(hotSnap.curItems.every((it) => it.filter === 'none' && it.willChange === 'auto'), true, `hot ${hotMode} curItems`);
      assert.equal(hotSnap.lightFb.animationName, 'none', `hot ${hotMode} lightFb`);
      assert.equal(hotSnap.shadowFb.animationName, 'none', `hot ${hotMode} shadowFb`);
    }

    await cdp.evaluate('(async () => { window.__W55.setLiteFlags("off"); await window.__W55.waitFrames(2); })()');
    const restoredSnap = await cdp.evaluate('window.__W55.inspectLiteSnapshot()');
    assert.match(restoredSnap.langBackdrop.backdropFilter, /blur\(/);
    assert.match(restoredSnap.expBackdrop.backdropFilter, /blur\(/);
    assert.match(restoredSnap.dlgBackdrop.backdropFilter, /blur\(/);
    assert.ok(restoredSnap.langItems.some((it) => /blur\(/.test(it.filter)));
    assert.ok(restoredSnap.curItems.some((it) => /blur\(/.test(it.filter)));
    assert.equal(restoredSnap.lightFb.animationName, 'agFbSpin');
    assert.equal(restoredSnap.shadowFb.animationName, 'agFbSpin');

    await cdp.evaluate('(async () => { window.__W55.setPageHiddenFlag(true); await window.__W55.waitFrames(2); })()');
    const pausedSnap = await cdp.evaluate('window.__W55.inspectLiteSnapshot()');
    assert.equal(pausedSnap.lightFb.animationPlayState, 'paused');
    assert.equal(pausedSnap.shadowFb.animationPlayState, 'paused');
    await cdp.evaluate('(async () => { window.__W55.setPageHiddenFlag(false); await window.__W55.waitFrames(2); })()');

    const cleanedFb = await cdp.evaluate('window.__W55.finishPendingFeedbackButtons()');
    assert.equal(cleanedFb.light.disabled, false);
    assert.equal(cleanedFb.light.ariaBusy, null);
    assert.equal(cleanedFb.light.loadingAttr, null);
    assert.equal(cleanedFb.light.hasClass, false);
    assert.equal(cleanedFb.shadow.disabled, false);
    assert.equal(cleanedFb.shadow.ariaBusy, null);
    assert.equal(cleanedFb.shadow.loadingAttr, null);
    assert.equal(cleanedFb.shadow.hasClass, false);
  } finally {
    await close();
  }
});

test('W55-04: 真无头 Chromium 像素级验证跨极性 A/B 标准与轻量及 A->B->A 动态切换下全部控件对比度 >= 4.5:1', { timeout: 90000 }, async (t) => {
  const session = await launchW55Browser();
  if (!session) {
    t.skip('No local Chromium/Edge binary found');
    return;
  }
  const { cdp, close } = session;
  const recorded = [];
  try {
    const captureSingle = async (targetName, key) => {
      const auditItem = await cdp.evaluate(`window.__W55.inspectSingleTarget(${JSON.stringify(targetName)}, ${JSON.stringify(key)})`);
      const png = await cdp.capturePng();
      return measureContrastWithScreenshot(png, auditItem);
    };

    const measureGroup = async (label, preset, lite) => {
      await cdp.evaluate(`(async () => {
        window.__W55.closeContextOverlays();
        window.__W55.closeExportModal();
        window.__W55.closeLanguageWheel();
        window.__W55.closeCurrencyWheel();
        window.__W55.applyThemePreset(${JSON.stringify(preset)});
        window.__W55.setLiteFlags(${JSON.stringify(lite)});
        await window.__W55.waitFrames(2);
      })()`);

      await cdp.evaluate('window.__W55.openLanguageWheel()');
      await new Promise((r) => setTimeout(r, 220));
      const langChip = await captureSingle('lang', 'chipAll');
      await cdp.evaluate('window.__W55.closeLanguageWheel()');

      await cdp.evaluate('window.__W55.openCurrencyWheel()');
      await new Promise((r) => setTimeout(r, 220));
      const curHint = await captureSingle('currency', 'footHint');
      await cdp.evaluate('window.__W55.closeCurrencyWheel()');

      await cdp.evaluate('window.__W55.openDirectExportModal()');
      await new Promise((r) => setTimeout(r, 220));
      const expBadge = await captureSingle('export', 'pdfBadge');
      const expDesc = await captureSingle('export', 'activeFmtDesc');
      const expFontVal = await captureSingle('export', 'fontSizeVal');
      await cdp.evaluate('window.__W55.closeExportModal()');

      const menuRes = await cdp.evaluate('window.__W55.openTreeMenuOnly()');
      assert.equal(menuRes.ok, true);
      await new Promise((r) => setTimeout(r, 180));
      const menuItem = await captureSingle('menu', 'firstItem');
      await cdp.evaluate('window.__W55.closeContextOverlays()');

      const dlgRes = await cdp.evaluate('window.__W55.openTreeMenuAndTrashDialog()');
      assert.equal(dlgRes.ok, true);
      await new Promise((r) => setTimeout(r, 200));
      const dlgTitle = await captureSingle('dialog', 'title');
      const dlgBody = await captureSingle('dialog', 'body');
      const dlgDanger = await captureSingle('dialog', 'dangerBtn');
      const ring = await cdp.evaluate('window.__W55.focusDangerButtonAndReadRing()');
      assert.ok(ring, 'danger button focus ring snapshot missing');
      assert.match(ring.borderColor, /239,\s*68,\s*68/, `${label} danger button must retain red border semantics`);
      await cdp.evaluate('window.__W55.closeContextOverlays()');

      const allItems = [langChip, curHint, expBadge, expDesc, expFontVal, dlgDanger, dlgTitle, dlgBody, menuItem];
      for (const item of allItems) {
        assert.ok(
          item.ratio >= 4.5,
          `${label} ${item.label} (${item.fontSize}) contrast ${item.ratio}:1 < 4.5:1 (fg=${item.fgHex}, bg=${item.bgHex})`
        );
      }
      recorded.push({ label, items: allItems });
      return { langChip, curHint, expBadge, expDesc, expFontVal, dlgDanger, dlgTitle, dlgBody, menuItem };
    };

    await measureGroup('A-standard', 'A', 'off');
    await measureGroup('A-lite', 'A', 'all');
    await measureGroup('B-standard', 'B', 'off');
    await measureGroup('B-lite', 'B', 'all');

    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("A"); window.__W55.setLiteFlags("all"); await window.__W55.waitFrames(2); })()');
    await cdp.evaluate('window.__W55.openLanguageWheel()');
    await cdp.evaluate('window.__W55.waitFrames(2)');
    const langBeforeSwitch = await cdp.evaluate('window.__W55.getLanguageSelectedCode()');
    const langA1 = await captureSingle('lang', 'chipAll');
    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("B"); await window.__W55.waitFrames(2); })()');
    const langB = await captureSingle('lang', 'chipAll');
    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("A"); await window.__W55.waitFrames(2); })()');
    const langA2 = await captureSingle('lang', 'chipAll');
    const langAfterSwitch = await cdp.evaluate('window.__W55.getLanguageSelectedCode()');
    assert.equal(langAfterSwitch, langBeforeSwitch);
    assert.notEqual(langA1.bgHex, langB.bgHex);
    assert.equal(langA1.bgHex, langA2.bgHex);
    assert.ok(langA1.ratio >= 4.5 && langB.ratio >= 4.5 && langA2.ratio >= 4.5);
    await cdp.evaluate('window.__W55.closeLanguageWheel()');

    await cdp.evaluate('window.__W55.openCurrencyWheel()');
    await cdp.evaluate('window.__W55.selectCurrencyIndex(2)');
    await cdp.evaluate('window.__W55.waitFrames(2)');
    const curCodeBefore = await cdp.evaluate('window.__W55.getCurrencySelectedCode()');
    const curA1 = await captureSingle('currency', 'footHint');
    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("B"); await window.__W55.waitFrames(2); })()');
    const curB = await captureSingle('currency', 'footHint');
    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("A"); await window.__W55.waitFrames(2); })()');
    const curA2 = await captureSingle('currency', 'footHint');
    assert.equal(await cdp.evaluate('window.__W55.getCurrencySelectedCode()'), curCodeBefore);
    assert.notEqual(curA1.bgHex, curB.bgHex);
    assert.equal(curA1.bgHex, curA2.bgHex);
    assert.ok(curA1.ratio >= 4.5 && curB.ratio >= 4.5 && curA2.ratio >= 4.5);
    await cdp.evaluate('window.__W55.closeCurrencyWheel()');

    await cdp.evaluate('window.__W55.openDirectExportModal()');
    await cdp.evaluate('window.__W55.waitFrames(2)');
    const expA1 = await captureSingle('export', 'pdfBadge');
    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("B"); await window.__W55.waitFrames(2); })()');
    const expB = await captureSingle('export', 'pdfBadge');
    const expDescB = await captureSingle('export', 'activeFmtDesc');
    const expFontB = await captureSingle('export', 'fontSizeVal');
    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("A"); await window.__W55.waitFrames(2); })()');
    const expA2 = await captureSingle('export', 'pdfBadge');
    assert.notEqual(expA1.bgHex, expB.bgHex);
    assert.equal(expA1.bgHex, expA2.bgHex);
    assert.ok(expA1.ratio >= 4.5 && expB.ratio >= 4.5 && expA2.ratio >= 4.5 && expFontB.ratio >= 4.5 && expDescB.ratio >= 4.5);
    await cdp.evaluate('window.__W55.closeExportModal()');

    await cdp.evaluate('window.__W55.openTreeMenuAndTrashDialog()');
    await cdp.evaluate('window.__W55.waitFrames(2)');
    const dlgA1 = await captureSingle('dialog', 'dangerBtn');
    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("B"); await window.__W55.waitFrames(2); })()');
    const dlgB = await captureSingle('dialog', 'dangerBtn');
    await cdp.evaluate('(async () => { window.__W55.applyThemePreset("A"); await window.__W55.waitFrames(2); })()');
    const dlgA2 = await captureSingle('dialog', 'dangerBtn');
    assert.notEqual(dlgA1.bgHex, dlgB.bgHex);
    assert.equal(dlgA1.bgHex, dlgA2.bgHex);
    assert.ok(dlgA1.ratio >= 4.5 && dlgB.ratio >= 4.5 && dlgA2.ratio >= 4.5);
    await cdp.evaluate('window.__W55.closeContextOverlays()');

    if (process.env.W55_PRINT_METRICS === '1') {
      console.log(JSON.stringify(recorded, null, 2));
    }
  } finally {
    await close();
  }
});

test('W55-05: 主题调色板监听器在弹层关闭、替换与销毁时 100% 对称解绑且原生桥不携带 DOM 节点', () => {
  const planMod = require(path.join(ROOT, 'src', 'renderer', 'plan-page-redesign.js'));
  const exportMod = require(path.join(ROOT, 'src', 'renderer', 'session-export.js'));
  const cmMod = require(path.join(ROOT, 'src', 'renderer', 'context-menu-hub.js'));

  const winListeners = new Map();
  const win = {
    innerWidth: 1366,
    innerHeight: 900,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    getCount(type) {
      return winListeners.get(type)?.size || 0;
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' })
  };

  class StubEl {
    constructor(tag) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.nodeType = 1;
      this.attrs = new Map();
      this.children = [];
      this.idMap = new Map();
      this.parentNode = null;
      this.parentElement = null;
      this.shadowRoot = null;
      this._innerHTML = '';
      this.style = {
        props: new Map(),
        setProperty(k, v) { this.props.set(k, v); },
        getPropertyValue(k) { return this.props.get(k) || ''; },
        removeProperty(k) { this.props.delete(k); }
      };
      this.classList = {
        set: new Set(),
        add(...ns) { ns.forEach((n) => this.set.add(n)); },
        remove(...ns) { ns.forEach((n) => this.set.delete(n)); },
        toggle(n, f) { const on = f === undefined ? !this.set.has(n) : Boolean(f); if (on) this.set.add(n); else this.set.delete(n); },
        contains(n) { return this.set.has(n); }
      };
    }
    get isConnected() { return true; }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(html) {
      this._innerHTML = String(html || '');
      this.idMap.clear();
      const re = /\bid="([^"]+)"/g;
      let m;
      while ((m = re.exec(this._innerHTML)) !== null) {
        const sub = new StubEl('div');
        sub.id = m[1];
        this.idMap.set(m[1], sub);
      }
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    removeAttribute(k) { this.attrs.delete(k); }
    hasAttribute(k) { return this.attrs.has(k); }
    appendChild(c) { c.parentNode = this; c.parentElement = this; this.children.push(c); return c; }
    remove() { this.parentNode = null; this.parentElement = null; }
    addEventListener() {}
    removeEventListener() {}
    querySelector(sel) {
      const s = String(sel || '').trim();
      if (s.startsWith('#')) {
        const id = s.slice(1);
        if (this.idMap.has(id)) return this.idMap.get(id);
        for (const ch of this.children) {
          const hit = ch.querySelector(sel);
          if (hit) return hit;
        }
      }
      return null;
    }
    querySelectorAll() { return []; }
    closest() { return null; }
    getRootNode() { return doc; }
    getBoundingClientRect() { return { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 }; }
    attachShadow() {
      const sr = new StubEl('#shadow-root');
      sr.nodeType = 11;
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }
    focus() {}
  }

  const doc = {
    documentElement: new StubEl('html'),
    head: new StubEl('head'),
    body: new StubEl('body'),
    activeElement: null,
    createElement(tag) { return new StubEl(tag); },
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {}
  };
  doc.documentElement.setAttribute('data-ag-popover-tone', 'light');

  const trig = doc.createElement('button');
  const firstLang = planMod.openLanguageWheelPopover({ doc, win, triggerEl: trig, theme: 'dark' });
  assert.equal(win.getCount('ag-host-theme-palette-change'), 1);
  assert.equal(firstLang.box.getAttribute('data-panel-tone'), 'light');
  const secondLang = planMod.openLanguageWheelPopover({ doc, win, triggerEl: trig, theme: 'dark' });
  assert.equal(win.getCount('ag-host-theme-palette-change'), 1);
  secondLang.close({ restoreFocus: false });
  assert.equal(win.getCount('ag-host-theme-palette-change'), 0);

  const planCtrl = planMod.createPlanPageRedesignController({ win, doc, getTheme: () => 'dark' });
  planCtrl.openWheel('currency', trig);
  assert.equal(win.getCount('ag-host-theme-palette-change'), 1);
  planCtrl.destroy();
  assert.equal(win.getCount('ag-host-theme-palette-change'), 0);

  const expCtrl = exportMod.createSessionExportController({ document: doc, window: win, theme: 'dark' });
  expCtrl.openExportModal({ sessionId: 's1', sessionTitle: 'Demo' });
  assert.equal(win.getCount('ag-host-theme-palette-change'), 1);
  expCtrl.dispose();
  assert.equal(win.getCount('ag-host-theme-palette-change'), 0);

  let nativeActionHandler = null;
  const nativePayloads = [];
  const hub = cmMod.createContextMenuHub({
    document: doc,
    window: win,
    onSubscribeNativeContextMenuAction: (cb) => {
      nativeActionHandler = cb;
      return () => { nativeActionHandler = null; };
    },
    onExportSession: (info) => nativePayloads.push(info)
  });
  hub.start();
  assert.equal(typeof nativeActionHandler, 'function');
  nativeActionHandler({ actionId: '__ag_cm_export__', sessionId: 's-native', sessionTitle: 'Native' });
  assert.equal(nativePayloads.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(nativePayloads[0], 'triggerElement'), false);
  hub.dispose();
  assert.equal(win.getCount('ag-host-theme-palette-change'), 0);
});
