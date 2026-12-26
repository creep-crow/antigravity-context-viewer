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
const decorMod = require(path.join(ROOT, 'lib', 'meter-sidebar-decorations.js'));
const AGSidebarStatus = require(path.join(ROOT, 'src', 'renderer', 'sidebar-status.js'));
const AGSidebarRecent = require(path.join(ROOT, 'src', 'renderer', 'sidebar-recent.js'));
const { createLiveRequestHandler } = require(path.join(ROOT, 'lib', 'live-host.js'));
const { CdpClient, findBrowserExecutable, waitForPageReady } = require(path.join(ROOT, 'tests', 'host-settings-browser-fixture.js'));

globalThis.AGSidebarStatus = AGSidebarStatus;
globalThis.AGSidebarRecent = AGSidebarRecent;

function makeTmpDir(t, prefix = 'acv-w53-pr585-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
  });
  return dir;
}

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

  const isDirectiveText = (txt) => (
    /@(?:ag-ide-exclude-(?:start|end)|INSERT_[A-Z0-9_]+)/.test(txt)
    || /BEGIN FSP_PROTO|END FSP_PROTO|MIT License|Permission is hereby granted/i.test(txt)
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
      if (!isDirectiveText(raw)) {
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
      if (!isDirectiveText(raw)) {
        const nlCount = (chunk.slice(0, cIdx).match(/\n/g) || []).length;
        hits.push({ line: startLine + nlCount, kind: 'template_block', text: raw.slice(0, 80) });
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
        if (!isDirectiveText(raw)) hits.push({ line, kind: 'line', text: raw.slice(0, 80) });
        i = nl >= 0 ? nl : len;
        continue;
      }
      if (next === STAR) {
        const startLine = line;
        const end = src.indexOf(blockClose, i + 2);
        const raw = end >= 0 ? src.slice(i, end + 2) : src.slice(i);
        if (!isDirectiveText(raw)) hits.push({ line: startLine, kind: 'block', text: raw.slice(0, 80) });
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

function createMiniDom() {
  const listenersByTarget = new WeakMap();

  class MiniElement {
    constructor(tagName, ownerDocument) {
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = ownerDocument;
      this.parentElement = null;
      this.children = [];
      this.attrs = new Map();
      this.dataset = {};
      this.style = {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; }
      };
      this.hidden = false;
      this.disabled = false;
      this.tabIndex = -1;
      this._textContent = '';
      this._innerHTML = '';
      this._rect = { top: 0, left: 0, width: 220, height: 32, bottom: 32, right: 220 };
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 300;
      this.classList = {
        add: (...cls) => {
          const cur = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          for (const c of cls) cur.add(c);
          this.className = Array.from(cur).join(' ');
        },
        remove: (...cls) => {
          const cur = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          for (const c of cls) cur.delete(c);
          this.className = Array.from(cur).join(' ');
        },
        contains: (c) => String(this.className || '').split(/\s+/).includes(c)
      };
    }

    get parentNode() { return this.parentElement; }
    get childNodes() { return this.children; }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get id() { return this.attrs.get('id') || ''; }
    set id(v) { this.attrs.set('id', String(v || '')); }
    get className() { return this.attrs.get('class') || ''; }
    set className(v) { this.attrs.set('class', String(v || '')); }
    get title() { return this.attrs.get('title') || ''; }
    set title(v) { this.attrs.set('title', String(v || '')); }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join(' ');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this.children = [];
      this._innerHTML = String(v ?? '');
    }
    getBoundingClientRect() { return { ...this._rect }; }
    setAttribute(name, val) {
      const k = String(name);
      const v = String(val ?? '');
      this.attrs.set(k, v);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = v;
      }
    }
    getAttribute(name) {
      const k = String(name);
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(name) { return this.attrs.has(String(name)); }
    removeAttribute(name) {
      const k = String(name);
      this.attrs.delete(k);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete this.dataset[camel];
      }
    }
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, refNode) {
      if (!child) return child;
      if (child.parentElement) child.remove();
      child.parentElement = this;
      if (!refNode) {
        this.children.push(child);
        return child;
      }
      const idx = this.children.indexOf(refNode);
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      if (!child) return child;
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentElement = null;
      }
      return child;
    }
    replaceChildren(...nodes) {
      for (const old of this.children) old.parentElement = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    addEventListener(type, fn) {
      let map = listenersByTarget.get(this);
      if (!map) { map = new Map(); listenersByTarget.set(this, map); }
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      listenersByTarget.get(this)?.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      const e = ev && typeof ev === 'object' ? ev : { type: String(ev || '') };
      e.target = e.target || this;
      e.preventDefault = e.preventDefault || (() => { });
      e.stopPropagation = e.stopPropagation || (() => { });
      const set = listenersByTarget.get(this)?.get(e.type);
      if (set) {
        for (const fn of Array.from(set)) fn(e);
      }
      return true;
    }
    matches(selector) { return matchesSelector(this, selector); }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (ch.nodeType === 1) {
            if (matchesSelector(ch, selector)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  function matchesSimple(el, part) {
    if (!el || el.nodeType !== 1) return false;
    let rem = part.trim();
    if (!rem) return false;
    const tagMatch = rem.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
      rem = rem.slice(tagMatch[1].length);
    }
    while (rem.length > 0) {
      if (rem[0] === '#') {
        const m = rem.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.id !== m[1]) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '.') {
        const m = rem.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === '[') {
        const end = rem.indexOf(']');
        if (end < 0) return false;
        const inner = rem.slice(1, end);
        rem = rem.slice(end + 1);
        const eqIdx = inner.indexOf('=');
        if (eqIdx < 0) {
          if (!el.hasAttribute(inner.trim())) return false;
        } else {
          let attrName = inner.slice(0, eqIdx).trim();
          let mode = '=';
          if (attrName.endsWith('^')) { mode = '^='; attrName = attrName.slice(0, -1).trim(); }
          else if (attrName.endsWith('*')) { mode = '*='; attrName = attrName.slice(0, -1).trim(); }
          const want = inner.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
          const actual = el.getAttribute(attrName);
          if (actual === null) return false;
          if (mode === '=' && actual !== want) return false;
          if (mode === '^=' && !actual.startsWith(want)) return false;
          if (mode === '*=' && !actual.includes(want)) return false;
        }
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selector) {
    const groups = String(selector || '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const grp of groups) {
      const tokens = grp.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      if (!matchesSimple(el, tokens[tokens.length - 1])) continue;
      if (tokens.length === 1) return true;
      let cur = el.parentElement;
      let ti = tokens.length - 2;
      while (cur && ti >= 0) {
        if (matchesSimple(cur, tokens[ti])) ti -= 1;
        cur = cur.parentElement;
      }
      if (ti < 0) return true;
    }
    return false;
  }

  const doc = {
    hidden: false,
    visibilityState: 'visible',
    activeElement: null,
    createElement(tag) { return new MiniElement(tag, doc); },
    createElementNS(_ns, tag) { return new MiniElement(tag, doc); },
    createTextNode(text) { return { nodeType: 3, textContent: String(text ?? ''), parentElement: null, remove() {} }; },
    getElementById(id) { return doc.documentElement.querySelector(`#${id}`); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn) { doc.documentElement.addEventListener(type, fn); },
    removeEventListener(type, fn) { doc.documentElement.removeEventListener(type, fn); }
  };
  doc.documentElement = new MiniElement('html', doc);
  doc.head = new MiniElement('head', doc);
  doc.body = new MiniElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const winListeners = new Map();
  const win = {
    document: doc,
    location: { pathname: '/', search: '' },
    innerHeight: 800,
    innerWidth: 1200,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = winListeners.get(ev?.type);
      if (set) {
        for (const fn of Array.from(set)) fn(ev);
      }
      return true;
    },
    getComputedStyle: () => ({ overflowY: 'auto', opacity: '1', transform: 'none' }),
    matchMedia: () => ({ matches: false })
  };
  doc.defaultView = win;
  return { doc, win };
}

function buildSidebarHostDom({ doc, summaries, mountedRows = [], githubQueries = {} }) {
  const hostWrap = doc.createElement('div');
  hostWrap.id = 'sidebar-host-wrap';
  const sidebarList = doc.createElement('div');
  sidebarList.setAttribute('data-testid', 'conversation-list-sidebar');
  sidebarList._rect = { top: 40, left: 0, width: 260, height: 600, bottom: 640, right: 260 };

  const subscribers = new Set();
  const storeState = {
    trajectorySummaries: { summaries },
    githubApi: { queries: githubQueries },
    streamSeq: 0
  };
  const reduxStore = {
    getState: () => storeState,
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    dispatch: () => { }
  };
  const notifyStore = () => {
    for (const fn of Array.from(subscribers)) fn();
  };
  sidebarList.__reactFiber$test = {
    memoizedProps: { store: reduxStore },
    return: null
  };

  const virtualInner = doc.createElement('div');
  const pinnedWrap = doc.createElement('div');
  pinnedWrap.setAttribute('data-index', '0');
  const pinnedHdr = doc.createElement('div');
  pinnedHdr.setAttribute('data-testid', 'pinned-section-header');
  pinnedHdr.textContent = 'Pinned';
  pinnedWrap.appendChild(pinnedHdr);
  virtualInner.appendChild(pinnedWrap);

  const spacerEl = doc.createElement('div');
  spacerEl.setAttribute('data-index', '1');
  spacerEl.setAttribute('data-testid', 'spacer-section-pinned');
  virtualInner.appendChild(spacerEl);

  const mainWrap = doc.createElement('div');
  mainWrap.setAttribute('data-index', '2');
  const mainHdr = doc.createElement('div');
  mainHdr.setAttribute('data-testid', 'main-section-header');
  mainHdr.textContent = 'Projects';
  mainWrap.appendChild(mainHdr);
  virtualInner.appendChild(mainWrap);

  const appendNativeRow = (r, idx) => {
    const itemWrap = doc.createElement('div');
    itemWrap.setAttribute('data-index', String(3 + idx));
    const row = doc.createElement('div');
    row.setAttribute('data-testid', 'conversation-row-sidebar');
    row.setAttribute('data-cascade-id', r.id);
    const titleEl = doc.createElement('span');
    titleEl.setAttribute('data-testid', 'conversation-title');
    titleEl.textContent = r.title || r.id;
    row.appendChild(titleEl);
    if (r.withPrIcon) {
      const stack = doc.createElement('div');
      stack.setAttribute('data-testid', 'status-icon-stack');
      stack.setAttribute('title', r.prLabel || 'Open PR');
      const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      const p = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', 'M4 6v6M12 4v8');
      p.setAttribute('stroke', r.prColor || '#22c55e');
      svg.appendChild(p);
      stack.appendChild(svg);
      row.appendChild(stack);
    }
    itemWrap.appendChild(row);
    virtualInner.appendChild(itemWrap);
    return itemWrap;
  };

  mountedRows.forEach((r, idx) => appendNativeRow(r, idx));
  sidebarList.appendChild(virtualInner);
  hostWrap.appendChild(sidebarList);
  doc.body.appendChild(hostWrap);
  return { hostWrap, sidebarList, virtualInner, spacerEl, storeState, reduxStore, notifyStore, appendNativeRow };
}

function makeSamplePrSpec(label = 'Open PR', stroke = '#22c55e') {
  return {
    attrs: { title: label, 'aria-label': label },
    children: [
      {
        kind: 'svg',
        tag: 'svg',
        attrs: { viewBox: '0 0 16 16', width: '14', height: '14', fill: 'none', stroke },
        children: [
          { kind: 'svg', tag: 'path', attrs: { d: 'M4 6v6M12 4v8' }, children: [] }
        ]
      }
    ]
  };
}

test('F-01: Blocks CSS backslash hex escapes and comments across backend/frontend sanitizers and triggers 0 SSRF beacons in real headless Chromium', async (t) => {
  const commentTok = String.fromCharCode(47, 42) + String.fromCharCode(42, 47);
  const beaconHits = [];
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'sidebar-recent.js'), 'utf8');

  const server = http.createServer((req, res) => {
    const reqUrl = String(req.url || '/');
    if (reqUrl.startsWith('/evil-beacon')) {
      beaconHits.push(reqUrl);
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg"><linearGradient id="g"/></svg>');
      return;
    }
    if (reqUrl === '/sidebar-recent.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(rendererSrc);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><meta charset="utf-8"><script src="/sidebar-recent.js"></script></head><body><div id="mount"></div></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { try { server.close(); } catch { } });
  const port = server.address().port;

  const evilUrl = `http://127.0.0.1:${port}/evil-beacon.svg#g`;
  const hexEscapedUrl = `\\75rl(${evilUrl})`;
  const commentSplitUrl = `u${commentTok}rl(${evilUrl})`;

  const pocSpecInput = {
    attrs: {
      'aria-label': 'PR Escape Test',
      class: 'lucide text-[var(--vscode-charts-green)] fill-[rgb(34,197,94)] w-[14px]',
      style: `color: #22c55e; fill: ${hexEscapedUrl}; stroke: ${commentSplitUrl}; opacity: 0.85; width: 14px`
    },
    children: [
      {
        kind: 'svg',
        tag: 'svg',
        attrs: {
          viewBox: '0 0 16 16',
          width: '14',
          height: '14',
          fill: hexEscapedUrl,
          stroke: 'var(--vscode-charts-green, #22c55e)',
          class: `bg-[${hexEscapedUrl}]`
        },
        children: [
          {
            kind: 'svg',
            tag: 'rect',
            attrs: {
              x: '0',
              y: '0',
              width: '14',
              height: '14',
              fill: commentSplitUrl,
              stroke: 'url(#local-ref)',
              style: `fill: ${hexEscapedUrl}; opacity: 1`
            },
            children: []
          },
          {
            kind: 'svg',
            tag: 'path',
            attrs: {
              d: 'M4 6v6',
              stroke: '#22c55e',
              fill: 'none',
              class: `bad-${commentTok}-cls`
            },
            children: []
          }
        ]
      }
    ]
  };

  const backSanitized = decorMod.sanitizeDecorationSpec(pocSpecInput);
  assert.ok(backSanitized);
  assert.equal(backSanitized.spec.attrs.class, 'lucide text-[var(--vscode-charts-green)] fill-[rgb(34,197,94)] w-[14px]');
  assert.equal(backSanitized.spec.attrs.style, 'color: #22c55e; opacity: 0.85; width: 14px');
  assert.equal(backSanitized.spec.children[0].attrs.fill, undefined);
  assert.equal(backSanitized.spec.children[0].attrs.class, undefined);
  assert.equal(backSanitized.spec.children[0].attrs.stroke, 'var(--vscode-charts-green, #22c55e)');
  assert.equal(backSanitized.spec.children[0].children[0].attrs.fill, undefined);
  assert.equal(backSanitized.spec.children[0].children[0].attrs.stroke, undefined);
  assert.equal(backSanitized.spec.children[0].children[0].attrs.style, 'opacity: 1');
  assert.equal(backSanitized.spec.children[0].children[1].attrs.class, undefined);
  assert.equal(backSanitized.spec.children[0].children[1].attrs.stroke, '#22c55e');

  const frontHydrated = AGSidebarRecent.sanitizeHydratedDecorationSpec(pocSpecInput);
  assert.ok(frontHydrated);
  assert.equal(frontHydrated.spec.attrs.style, 'color: #22c55e; opacity: 0.85; width: 14px');
  assert.equal(frontHydrated.spec.children[0].attrs.fill, undefined);
  assert.equal(frontHydrated.spec.children[0].attrs.class, undefined);
  assert.equal(frontHydrated.spec.children[0].children[0].attrs.fill, undefined);
  assert.equal(frontHydrated.spec.children[0].children[0].attrs.style, 'opacity: 1');

  const dom = createMiniDom();
  const liveStack = dom.doc.createElement('span');
  liveStack.setAttribute('class', 'text-[var(--vscode-charts-green)]');
  const liveSvg = dom.doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  liveSvg.setAttribute('viewBox', '0 0 16 16');
  liveSvg.setAttribute('fill', hexEscapedUrl);
  liveSvg.setAttribute('class', `bg-[${hexEscapedUrl}]`);
  const liveRect = dom.doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
  liveRect.setAttribute('width', '14');
  liveRect.setAttribute('height', '14');
  liveRect.style.fill = hexEscapedUrl;
  liveRect.style.color = '#22c55e';
  liveSvg.appendChild(liveRect);
  liveStack.appendChild(liveSvg);
  const liveSanitized = AGSidebarRecent.sanitizeDecorationStack(liveStack);
  assert.ok(liveSanitized);
  assert.equal(liveSanitized.spec.attrs.class, 'text-[var(--vscode-charts-green)]');
  assert.equal(liveSanitized.spec.children[0].attrs.fill, undefined);
  assert.equal(liveSanitized.spec.children[0].attrs.class, undefined);
  assert.equal(liveSanitized.spec.children[0].children[0].attrs.style, 'color: #22c55e');

  const browserInfo = findBrowserExecutable();
  const browserPath = typeof browserInfo === 'string' ? browserInfo : (browserInfo?.path || '');
  assert.ok(browserPath, 'Headless Chromium/Edge executable must be available for F-01 SSRF verification');
  const userDataDir = makeTmpDir(t, 'acv-w53-f01-cdp-');
  let proc = null;
  let cdp = null;
  try {
    proc = spawn(browserPath, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `http://127.0.0.1:${port}/`
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('CDP timeout')), 15000);
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      proc.stderr.on('data', onData);
      proc.stdout.on('data', onData);
      proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Browser exited ${code}`)); });
    });

    const targets = await new Promise((resolve, reject) => {
      const baseHttp = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '/json/list');
      http.get(baseHttp, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      }).on('error', reject);
    });
    const pageTarget = targets.find((tg) => tg.type === 'page' && tg.webSocketDebuggerUrl);
    assert.ok(pageTarget);
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await waitForPageReady(cdp, 'document.readyState === "complete" && Boolean(window.AGSidebarRecent)');

    const payloadJson = JSON.stringify(backSanitized.spec);
    const evalRes = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        const rawFromBack = ${payloadJson};
        const hydrated = window.AGSidebarRecent.sanitizeHydratedDecorationSpec(rawFromBack);
        const node = window.AGSidebarRecent.buildDecorationDomFromSpec(document, { spec: hydrated.spec });
        document.getElementById('mount').appendChild(node);
        await new Promise((r) => setTimeout(r, 350));
        const rect = node.querySelector('rect');
        const svg = node.querySelector('svg');
        return {
          rectStyleAttr: rect ? rect.getAttribute('style') : null,
          rectFillAttr: rect ? rect.getAttribute('fill') : null,
          rectStyleFill: rect ? rect.style.fill : null,
          computedFill: rect ? getComputedStyle(rect).fill : null,
          svgStrokeAttr: svg ? svg.getAttribute('stroke') : null
        };
      })()`
    });
    const val = evalRes?.result?.value;
    assert.ok(val);
    assert.equal(val.rectFillAttr, null);
    assert.equal(val.rectStyleFill, '');
    assert.equal(String(val.computedFill || '').includes('url('), false);
    assert.equal(val.svgStrokeAttr, 'var(--vscode-charts-green, #22c55e)');
    assert.equal(beaconHits.length, 0, `Sanitized decoration must trigger 0 external requests, got: ${JSON.stringify(beaconHits)}`);
  } finally {
    try { await cdp?.close?.(); } catch { }
    try { if (proc && proc.pid) process.kill(proc.pid); } catch { }
  }
});

test('F-02: Enforces test-mode sandbox isolation and prevents real-disk mkdirSync during read-only/mock-fs lookups', async (t) => {
  const hostEscapeDir = process.platform === 'win32'
    ? 'D:\\FakeHostProductionStateDir_DoNotTouch'
    : '/opt/fake-host-production-state-dir-do-not-touch';

  const escapeOpts = decorMod.resolveRuntimeDecorationOptions({ stateDir: hostEscapeDir });
  assert.equal(escapeOpts.invalidTestStateDir, true);
  assert.equal(escapeOpts.stateDir, undefined);
  const blockedDispatch = decorMod.dispatchSidebarDecorationsAction({ action: 'load' }, escapeOpts);
  assert.equal(blockedDispatch.ok, false);
  assert.equal(blockedDispatch.code, 'SANDBOX_VIOLATION');

  const prefixTrickDir = `${path.resolve(os.tmpdir())}_escape_sibling`;
  const prefixOpts = decorMod.resolveRuntimeDecorationOptions({ stateDir: prefixTrickDir });
  assert.equal(prefixOpts.invalidTestStateDir, true);

  assert.throws(
    () => decorMod.resolveDecorationsStateDir({}),
    (err) => err && err.code === 'SANDBOX_VIOLATION',
    'Default resolveDecorationsStateDir({}) in test mode must throw SANDBOX_VIOLATION instead of falling back to host stateDir'
  );

  const tmpRoot = makeTmpDir(t, 'acv-w53-f02-mockfs-');
  const fakeLocalAppData = path.join(tmpRoot, 'uncreated-localappdata');
  const expectedSubDir = path.join(fakeLocalAppData, 'AntigravityContextMeter');
  const mockFs = {
    lstatSync: () => {
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    },
    existsSync: () => false,
    mkdirSync: () => {
      throw new Error('mkdirSync must never be invoked during read-only lookup');
    }
  };
  const readOnlyRes = decorMod.readSidebarDecorationsStoreSync({
    fs: mockFs,
    env: { LOCALAPPDATA: fakeLocalAppData, USERPROFILE: tmpRoot },
    platform: 'win32'
  });
  assert.equal(readOnlyRes.readOk, true);
  assert.equal(readOnlyRes.exists, false);
  assert.equal(fs.existsSync(fakeLocalAppData), false, 'Read-only lookup must not create LOCALAPPDATA parent on real disk');
  assert.equal(fs.existsSync(expectedSubDir), false, 'Read-only lookup must not create AntigravityContextMeter dir on real disk');

  let port = 0;
  const handler = createLiveRequestHandler({
    secret: 'w53-f02-secret',
    getAllowedOrigins: () => [`http://127.0.0.1:${port}`],
    getBridgeOrigin: () => `http://127.0.0.1:${port}`
  });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  port = server.address().port;

  const resp = await fetch(`http://127.0.0.1:${port}/sidebar-decorations-action`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: `http://127.0.0.1:${port}`,
      'X-AG-Context-Token': 'w53-f02-secret'
    },
    body: JSON.stringify({ action: 'load', stateDir: hostEscapeDir })
  });
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.ok, false);
  assert.equal(body.code, 'SANDBOX_VIOLATION');
});

test('F-03: Bounds Redux synthesis & persistence to top-K active sessions, prevents reverse eviction, stops steady-state IPC write storms, and confirms batches via acceptedCount/acceptedIds', async (t) => {
  const tmpDir = makeTmpDir(t, 'acv-w53-f03-');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const totalSessions = 410;
  const now = Date.now();
  const summaries = {};
  const statusList = [];
  for (let i = 0; i < totalSessions; i += 1) {
    const cid = `sess-top-${String(i).padStart(4, '0')}`;
    const prUrl = `https://github.com/org/repo/pull/${1000 + i}`;
    summaries[cid] = {
      summary: `Session ${i}`,
      lastUserInputTime: now - (i * 1000),
      lastModifiedTime: now - (i * 1000),
      codeReviewIds: [prUrl]
    };
    statusList.push({ url: prUrl, reviewState: 'open' });
  }

  let backendUpsertCalls = 0;
  let backendUpsertEntryTotal = 0;
  const backend = (payload) => {
    if (payload && payload.action === 'upsertBatch') {
      backendUpsertCalls += 1;
      backendUpsertEntryTotal += Array.isArray(payload.entries) ? payload.entries.length : 0;
    }
    return decorMod.dispatchSidebarDecorationsAction(payload, {
      stateDir,
      profileKey: 'p_f03',
      backendAccountScopeKey: 'acct_f03'
    });
  };

  const dom = createMiniDom();
  const host = buildSidebarHostDom({
    doc: dom.doc,
    summaries,
    mountedRows: [],
    githubQueries: {
      'getBatch(all)': {
        status: 'fulfilled',
        fulfilledTimeStamp: now,
        data: { statuses: statusList }
      }
    }
  });

  const ctrl = AGSidebarRecent.createSidebarRecentController({
    document: dom.doc,
    window: dom.win,
    enabled: true,
    limit: 5,
    decorationsBackend: backend,
    accountScopeKey: 'acct_f03',
    decorPersistDebounceMs: 0
  });
  ctrl.start();
  await ctrl.hydrateDecorationsNow();
  ctrl.syncAll();
  await ctrl.flushDecorationsPersistNow();

  const callsAfterRound1 = backendUpsertCalls;
  const entriesAfterRound1 = backendUpsertEntryTotal;
  assert.equal(callsAfterRound1, 1, 'Initial top-K batch must fit in a single upsertBatch IPC call');
  assert.ok(entriesAfterRound1 <= 120, `Persisted entry count must be bounded <= 120, got ${entriesAfterRound1}`);

  const diskAfterRound1 = decorMod.dispatchSidebarDecorationsAction(
    { action: 'load', accountScopeKey: 'acct_f03' },
    { stateDir, profileKey: 'p_f03', backendAccountScopeKey: 'acct_f03' }
  );
  assert.ok(diskAfterRound1.entries['sess-top-0000'], 'Newest session #0 must NEVER be evicted from disk');
  assert.ok(diskAfterRound1.entries['sess-top-0004'], 'Top-5 session #4 must be persisted on disk');
  assert.equal(diskAfterRound1.entries['sess-top-0409'], undefined, 'Stale ancient session #409 must not enter disk store');

  const sec = ctrl.getSectionEl();
  for (let i = 0; i < 5; i += 1) {
    const cid = `sess-top-${String(i).padStart(4, '0')}`;
    assert.ok(sec.querySelector(`[data-cascade-id="${cid}"] [data-testid="ag-sbr-decor-mirror"] svg`), `Top session ${cid} must render PR badge`);
  }

  for (let round = 2; round <= 6; round += 1) {
    ctrl.syncAll();
    await ctrl.flushDecorationsPersistNow();
  }
  assert.equal(backendUpsertCalls, callsAfterRound1, 'Steady-state syncAll rounds with 0 state changes must trigger 0 extra upsertBatch calls');

  for (let i = 350; i < 410; i += 1) {
    host.appendNativeRow({ id: `sess-top-${String(i).padStart(4, '0')}`, title: `Old ${i}`, withPrIcon: true }, i);
  }
  ctrl.syncAll();
  await ctrl.flushDecorationsPersistNow();
  assert.equal(backendUpsertCalls, callsAfterRound1, 'Scrolling ancient native rows outside top-K must not trigger disk write storms');
  assert.ok(sec.querySelector('[data-cascade-id="sess-top-0000"] [data-testid="ag-sbr-decor-mirror"] svg'), 'Top session #0 must remain rendered after scrolling ancient native rows');
  ctrl.dispose();

  const truncStateDir = path.join(tmpDir, 'trunc-state');
  fs.mkdirSync(truncStateDir, { recursive: true });
  const overLimitEntries = [];
  for (let i = 0; i < 225; i += 1) {
    overLimitEntries.push({
      cascadeId: `sess-batch-${String(i).padStart(4, '0')}`,
      spec: makeSamplePrSpec(`PR ${i}`),
      observedAt: now + i
    });
  }
  const batchRes = decorMod.dispatchSidebarDecorationsAction(
    { action: 'upsertBatch', accountScopeKey: 'acct_trunc', entries: overLimitEntries },
    { stateDir: truncStateDir, profileKey: 'p_trunc', backendAccountScopeKey: 'acct_trunc', nowMs: now + 1000 }
  );
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.acceptedCount, decorMod.MAX_INPUT_BATCH_ITEMS);
  assert.equal(batchRes.acceptedIds.length, decorMod.MAX_INPUT_BATCH_ITEMS);
  assert.equal(batchRes.truncatedCount, 25);
});

test('F-04: Memoizes st.githubApi.queries by reference equality in Redux subscriber and releases cache on dispose', async () => {
  const now = Date.now();
  const summaries = {};
  const rawQueries = {};
  for (let i = 0; i < 500; i += 1) {
    const cid = `sess-memo-${String(i).padStart(4, '0')}`;
    const url = `https://github.com/org/repo/pull/${i + 1}`;
    if (i < 5) {
      summaries[cid] = {
        summary: `Memo ${i}`,
        lastUserInputTime: now - (i * 1000),
        codeReviewIds: [url]
      };
    }
    rawQueries[`q_${i}`] = {
      status: 'fulfilled',
      fulfilledTimeStamp: now - i,
      data: { statuses: [{ url, reviewState: 'open' }] }
    };
  }

  let ownKeysScans = 0;
  const proxiedQueries = new Proxy(rawQueries, {
    ownKeys(target) {
      ownKeysScans += 1;
      return Reflect.ownKeys(target);
    }
  });

  const dom = createMiniDom();
  const host = buildSidebarHostDom({
    doc: dom.doc,
    summaries,
    mountedRows: [],
    githubQueries: proxiedQueries
  });

  const ctrl = AGSidebarRecent.createSidebarRecentController({
    document: dom.doc,
    window: dom.win,
    enabled: true,
    limit: 5,
    decorPersistDebounceMs: 0
  });
  ctrl.start();
  const scansAfterStart = ownKeysScans;
  assert.equal(scansAfterStart, 1, 'Initial bind + sync must parse proxied githubApi.queries exactly once');

  const t0 = performance.now();
  for (let i = 0; i < 200; i += 1) {
    host.storeState.streamSeq += 1;
    host.notifyStore();
  }
  const elapsedMs = performance.now() - t0;
  assert.equal(ownKeysScans, scansAfterStart, '200 streaming Redux dispatches with unchanged githubApi.queries ref must perform 0 re-scans');
  assert.ok(elapsedMs < 150, `200 memoized Redux notifications should stay fast, took ${elapsedMs.toFixed(2)}ms`);

  const updatedQueries = {
    ...rawQueries,
    q_0: {
      status: 'fulfilled',
      fulfilledTimeStamp: now + 5000,
      data: { statuses: [{ url: 'https://github.com/org/repo/pull/1', reviewState: 'merged' }] }
    }
  };
  host.storeState.githubApi.queries = updatedQueries;
  host.notifyStore();
  await new Promise((r) => setTimeout(r, 30));
  ctrl.syncAll();
  const mirror0 = ctrl.getSectionEl().querySelector('[data-cascade-id="sess-memo-0000"] [data-testid="ag-sbr-decor-mirror"]');
  assert.equal(mirror0?.getAttribute('data-state'), 'merged', 'New githubApi.queries reference must invalidate single-slot memo cache immediately');

  ctrl.dispose();
  host.storeState.githubApi.queries = proxiedQueries;
  host.notifyStore();
  assert.equal(ownKeysScans, scansAfterStart, 'Disposed controller must not process further Redux notifications');
});

test('F-05: Lexical 0-ordinary-comment gate across all PR #585 touched files and Wave 53 regression suite', () => {
  const checkedFiles = [
    'lib/install.js',
    'lib/live-host.js',
    'lib/meter-collector.js',
    'lib/meter-main.js',
    'lib/meter-session-batch.js',
    'lib/meter-session-storage-stats.js',
    'lib/meter-sidebar-decorations.js',
    'lib/native-plugin-installer.js',
    'lib/restore.js',
    'scripts/check-release-manifest.js',
    'scripts/package-release.js',
    'sidecars/panel/main.mjs',
    'src/renderer/i18n.js',
    'src/renderer/main.js',
    'src/renderer/session-storage-ui.js',
    'src/renderer/sidebar-recent.js',
    'tests/meter-sidebar-decorations-persistence-and-gc.test.js',
    'tests/meter-wave7c-21langs-rtl-and-contract-gate.test.js',
    'tests/rsi-ultra-perf-and-mode-switch.test.js',
    'tests/meter-w50-pr579-audit-fixes.test.js',
    'tests/meter-w53-pr585-audit-fixes.test.js'
  ];

  for (const rel of checkedFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const hits = scanOrdinaryCommentsLexical(src);
    assert.equal(
      hits.length,
      0,
      `${rel} must have 0 ordinary comments, found ${hits.length}: ${JSON.stringify(hits.slice(0, 5))}`
    );
  }
});

test('F-06: Live and synthesized PR badges with active codeReviewIds share remount grace window to prevent microtask eviction and global hide wipe', async (t) => {
  const tmpDir = makeTmpDir(t, 'acv-w53-f06-');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const cidLive1 = '61616161-6161-4616-8616-616161616101';
  const cidLive2 = '61616161-6161-4616-8616-616161616102';
  const cidOffscreen = '61616161-6161-4616-8616-616161616103';
  const now = Date.now();

  const backend = (payload) => decorMod.dispatchSidebarDecorationsAction(payload, {
    stateDir,
    profileKey: 'p_f06',
    backendAccountScopeKey: 'acct_f06'
  });

  backend({
    action: 'upsertBatch',
    accountScopeKey: 'acct_f06',
    entries: [{ cascadeId: cidOffscreen, spec: makeSamplePrSpec('Offscreen PR'), observedAt: now - 5000 }]
  });

  const summaries = {
    [cidLive1]: { summary: 'Live PR 1', lastUserInputTime: now - 1000, codeReviewIds: ['https://github.com/org/repo/pull/601'] },
    [cidLive2]: { summary: 'Live PR 2', lastUserInputTime: now - 2000, codeReviewIds: ['https://github.com/org/repo/pull/602'] },
    [cidOffscreen]: { summary: 'Offscreen PR', lastUserInputTime: now - 3000, codeReviewIds: ['https://github.com/org/repo/pull/603'] }
  };

  const dom = createMiniDom();
  const host = buildSidebarHostDom({
    doc: dom.doc,
    summaries,
    mountedRows: [
      { id: cidLive1, title: 'Live PR 1', withPrIcon: true, prLabel: 'Live PR #601' },
      { id: cidLive2, title: 'Live PR 2', withPrIcon: true, prLabel: 'Live PR #602' }
    ]
  });

  const ctrl = AGSidebarRecent.createSidebarRecentController({
    document: dom.doc,
    window: dom.win,
    enabled: true,
    limit: 5,
    decorationsBackend: backend,
    accountScopeKey: 'acct_f06',
    hydratedDecorGraceMs: 50,
    decorPersistDebounceMs: 0
  });
  ctrl.start();
  await ctrl.hydrateDecorationsNow();
  ctrl.syncAll();
  await ctrl.flushDecorationsPersistNow();

  const sec = ctrl.getSectionEl();
  assert.equal(sec.querySelectorAll('[data-testid="ag-sbr-decor-mirror"]').length, 3);

  for (const stEl of host.virtualInner.querySelectorAll('[data-testid="status-icon-stack"]')) {
    stEl.remove();
  }
  ctrl.syncAll();
  await ctrl.flushDecorationsPersistNow();

  assert.ok(sec.querySelector(`[data-cascade-id="${cidLive1}"] [data-testid="ag-sbr-decor-mirror"] svg`), 'Live PR 1 must stay protected during remount grace window');
  assert.ok(sec.querySelector(`[data-cascade-id="${cidLive2}"] [data-testid="ag-sbr-decor-mirror"] svg`), 'Live PR 2 must stay protected during remount grace window');
  assert.ok(sec.querySelector(`[data-cascade-id="${cidOffscreen}"] [data-testid="ag-sbr-decor-mirror"] svg`), 'Offscreen PR must NOT be wiped by false global-hide trigger');
  const diskDuringGrace = backend({ action: 'load', accountScopeKey: 'acct_f06' });
  assert.ok(diskDuringGrace.entries[cidLive1] && diskDuringGrace.entries[cidLive2], 'Disk cache must not be tombstoned during grace window');

  await new Promise((r) => setTimeout(r, 75));
  ctrl.syncAll();
  await ctrl.flushDecorationsPersistNow();

  assert.equal(sec.querySelector(`[data-cascade-id="${cidLive1}"] [data-testid="ag-sbr-decor-mirror"]`), null, 'Mounted PR 1 without icon reconciles after grace expiry');
  assert.equal(sec.querySelector(`[data-cascade-id="${cidLive2}"] [data-testid="ag-sbr-decor-mirror"]`), null, 'Mounted PR 2 without icon reconciles after grace expiry');
  assert.ok(sec.querySelector(`[data-cascade-id="${cidOffscreen}"] [data-testid="ag-sbr-decor-mirror"] svg`), 'Offscreen PR badge must remain intact even after 2 live PR rows expire grace');
  ctrl.dispose();
});

test('F-07: Aligns all 13 forbidden Object.prototype keys across frontend/backend and hardens deserialized backend dictionaries with null prototypes', (t) => {
  const expected13Keys = [
    '__definegetter__',
    '__definesetter__',
    '__lookupgetter__',
    '__lookupsetter__',
    '__proto__',
    'constructor',
    'hasownproperty',
    'isprototypeof',
    'propertyisenumerable',
    'prototype',
    'tolocalestring',
    'tostring',
    'valueof'
  ];

  const frontKeys = Array.from(AGSidebarRecent.FORBIDDEN_SESSION_ID_KEYS || []).sort();
  const backKeys = Array.from(decorMod.FORBIDDEN_OBJECT_KEYS || []).sort();
  assert.deepEqual(frontKeys, expected13Keys, 'Frontend FORBIDDEN_SESSION_ID_KEYS must contain all 13 prototype keys');
  assert.deepEqual(backKeys, expected13Keys, 'Backend FORBIDDEN_OBJECT_KEYS must contain all 13 prototype keys');

  for (const key of [
    '__proto__', 'constructor', 'prototype', 'toString', 'valueOf',
    'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString',
    '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__'
  ]) {
    assert.equal(AGSidebarRecent.normalizeSessionIdKey(key), '', `Frontend must reject prototype key: ${key}`);
    assert.equal(decorMod.normalizeDecorationCascadeId(key), '', `Backend must reject prototype key: ${key}`);
  }

  const tmpDir = makeTmpDir(t, 'acv-w53-f07-');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const cid = '70707070-7070-4707-8707-707070707001';
  const now = Date.now();

  const saved = decorMod.dispatchSidebarDecorationsAction(
    {
      action: 'upsertBatch',
      accountScopeKey: 'acct_f07',
      entries: [
        { cascadeId: cid, spec: makeSamplePrSpec('Proto Safe'), observedAt: now },
        { cascadeId: 'hasOwnProperty', spec: makeSamplePrSpec('Forbidden Key'), observedAt: now }
      ]
    },
    { stateDir, profileKey: 'p_f07', backendAccountScopeKey: 'acct_f07', nowMs: now }
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.acceptedCount, 1);

  const loaded = decorMod.dispatchSidebarDecorationsAction(
    { action: 'load', accountScopeKey: 'acct_f07' },
    { stateDir, profileKey: 'p_f07', backendAccountScopeKey: 'acct_f07', nowMs: now }
  );
  assert.equal(Object.getPrototypeOf(loaded.entries), null, 'Loaded entries map must use null prototype');
  assert.equal(loaded.entries[cid]?.cascadeId, cid);
  assert.equal(loaded.entries.hasOwnProperty, undefined);

  const rawRead = decorMod.readSidebarDecorationsStoreSync({ stateDir });
  assert.equal(Object.getPrototypeOf(rawRead.store.scopes), null, 'Normalized store scopes map must use null prototype');
  const scopeBucket = rawRead.store.scopes[loaded.scopeKey];
  assert.equal(Object.getPrototypeOf(scopeBucket.entries), null, 'Scope entries map must use null prototype');
  assert.equal(Object.getPrototypeOf(scopeBucket.tombstones), null, 'Scope tombstones map must use null prototype');

  const inspected = decorMod.inspectSidebarDecorationsStorage({ stateDir });
  assert.equal(Object.getPrototypeOf(inspected.bySession), null, 'inspectSidebarDecorationsStorage.bySession must use null prototype');
  assert.equal(inspected.bySession[cid]?.count, 1);

  const sanitized = decorMod.sanitizeDecorationSpec(makeSamplePrSpec('Safe Attrs'));
  assert.equal(Object.getPrototypeOf(sanitized.spec.attrs), null, 'Sanitized spec attrs must use null prototype');
});
