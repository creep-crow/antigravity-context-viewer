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
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const decorMod = require(path.join(ROOT, 'lib', 'meter-sidebar-decorations.js'));
const AGStatusPill = require(path.join(ROOT, 'src', 'renderer', 'status-pill.js'));
const AGSidebarStatus = require(path.join(ROOT, 'src', 'renderer', 'sidebar-status.js'));
const AGSidebarRecent = require(path.join(ROOT, 'src', 'renderer', 'sidebar-recent.js'));
const { CdpClient, findBrowserExecutable, waitForPageReady } = require(path.join(ROOT, 'tests', 'host-settings-browser-fixture.js'));

globalThis.AGStatusPill = AGStatusPill;
globalThis.AGSidebarStatus = AGSidebarStatus;
globalThis.AGSidebarRecent = AGSidebarRecent;

function makeTmpDir(t, prefix = 'acv-w57-pr591-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { }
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
    get childNodes() {
      if (this.children.length === 0 && this._textContent) {
        return [{ nodeType: 3, textContent: this._textContent }];
      }
      return this.children;
    }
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
      return this.children.map((c) => c.textContent).join('');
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
    createTextNode(text) { return { nodeType: 3, textContent: String(text ?? ''), parentElement: null, remove() { } }; },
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

function buildSidebarHostDom({ doc, summaries, mountedRows = [], githubQueries = {}, indexes = null, agentService = null }) {
  const hostWrap = doc.createElement('div');
  hostWrap.id = 'sidebar-host-wrap';
  const sidebarList = doc.createElement('div');
  sidebarList.setAttribute('data-testid', 'conversation-list-sidebar');
  sidebarList._rect = { top: 40, left: 0, width: 260, height: 600, bottom: 640, right: 260 };

  const subscribers = new Set();
  const storeState = {
    trajectorySummaries: { summaries, ...(indexes ? { indexes } : {}) },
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
    memoizedProps: {
      store: reduxStore,
      ...(agentService ? { agentService } : {})
    },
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
      if (r.prStateAttr) stack.setAttribute('data-state', r.prStateAttr);
      const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      const p = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', 'M4 6v6M12 4v8');
      p.setAttribute('stroke', r.prColor || '#22c55e');
      svg.appendChild(p);
      stack.appendChild(svg);
      if (r.overflowText) {
        const badge = doc.createElement('span');
        badge.setAttribute('class', 'agy-status-overflow');
        badge.textContent = r.overflowText;
        stack.appendChild(badge);
      }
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

async function launchHeadlessChromium(t, url) {
  const browserInfo = findBrowserExecutable();
  const browserPath = typeof browserInfo === 'string' ? browserInfo : (browserInfo?.path || '');
  assert.ok(browserPath, 'Headless Chromium/Edge executable must be available for PR #591 visual and layout verification');
  const userDataDir = makeTmpDir(t, 'acv-w57-cdp-');
  const proc = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--window-size=1280,720',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    url
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('CDP startup timeout')), 15000);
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
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Browser exited early with code ${code}`)); });
  });

  const baseHttp = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '/json/list');
  let pageTarget = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const targets = await new Promise((resolve, reject) => {
      http.get(baseHttp, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      }).on('error', reject);
    });
    pageTarget = (Array.isArray(targets) ? targets : []).find((tg) => tg.type === 'page' && tg.webSocketDebuggerUrl);
    if (pageTarget) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(pageTarget && pageTarget.webSocketDebuggerUrl, 'Browser page target must expose webSocketDebuggerUrl');
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();

  const cleanup = async () => {
    try { await cdp.send('Browser.close', {}); } catch { }
    try { cdp.close(); } catch { }
    try { proc.stdout?.destroy?.(); } catch { }
    try { proc.stderr?.destroy?.(); } catch { }
    try { proc.kill(); } catch { }
    if (process.platform === 'win32' && proc.pid) {
      try { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { }
    }
    try { proc.unref?.(); } catch { }
  };

  return { proc, cdp, cleanup };
}

test('P1-1: Validates GitHub PR host FQDN and owner/repo segments, blocks SSRF/traversal payloads, and enforces AG_METER_TEST_MODE host RPC sandbox', async (t) => {
  assert.equal(AGSidebarRecent.isSafeGitHubPrEndpoint('github.com', 'org', 'repo', 42), true);
  assert.equal(AGSidebarRecent.isSafeGitHubPrEndpoint('ghe.corp.mycompany.com', 'team-a', 'service.v2', 99), true);
  assert.equal(AGSidebarRecent.isSafeGitHubPrEndpoint('git.example.com', 'alpha_1', 'beta-2', 1), true);

  const blockedHosts = [
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.1',
    '192.168.1.10',
    '[::1]',
    '::1',
    'fe80::1',
    'localhost',
    'api.localhost',
    'printer.local',
    'svc.internal',
    'nas.lan',
    'home.arpa',
    'router.home.arpa',
    'bad.invalid',
    'demo.test',
    'foo.example',
    'evil.corp:8080/api/v3?#',
    'github.com:443',
    ''
  ];
  for (const host of blockedHosts) {
    assert.equal(AGSidebarRecent.isSafeGitHubPrEndpoint(host, 'org', 'repo', 1), false, `Must reject unsafe host: ${host}`);
  }

  const blockedSegs = ['.', '..', '...', '../../etc', 'passwd?token=secret#frag', 'foo/bar', 'a\\b', 'bad space', '', 'a'.repeat(101)];
  for (const seg of blockedSegs) {
    assert.equal(AGSidebarRecent.isSafeGitHubPrEndpoint('github.com', seg, 'repo', 1), false, `Must reject unsafe owner: ${seg}`);
    assert.equal(AGSidebarRecent.isSafeGitHubPrEndpoint('github.com', 'org', seg, 1), false, `Must reject unsafe repo: ${seg}`);
  }
  for (const badNum of [0, -1, 1.5, NaN, 1000000001]) {
    assert.equal(AGSidebarRecent.isSafeGitHubPrEndpoint('github.com', 'org', 'repo', badNum), false, `Must reject unsafe PR number: ${badNum}`);
  }

  const cid = '57010101-0101-4010-8010-570101010101';
  const fetchedBatches = [];
  const fetchGitHubPullRequests = async ({ pullRequests }) => {
    fetchedBatches.push(pullRequests);
    return {
      statuses: pullRequests.map((p) => ({
        ref: { host: p.host, owner: p.owner, repo: p.repo, number: p.number },
        state: 1
      }))
    };
  };

  const dom = createMiniDom();
  buildSidebarHostDom({
    doc: dom.doc,
    summaries: {
      [cid]: {
        summary: 'Endpoint Filter Session',
        lastUserInputTime: Date.now(),
        codeReviewIds: [
          { host: 'evil.corp:8080/api/v3?#', owner: '../../etc', repo: 'passwd?token=secret#frag', number: 4 },
          'https://169.254.169.254/latest/meta-data/pull/2',
          'https://127.0.0.1/org/repo/pull/3',
          'https://[::1]/org/repo/pull/5',
          'https://localhost/org/repo/pull/6',
          'https://internal.local/org/repo/pull/7',
          'https://github.com/../../etc/pull/8',
          'https://github.com/org/repo/pull/42',
          'https://ghe.corp.mycompany.com/team/app/pull/99'
        ]
      }
    },
    mountedRows: []
  });

  const ctrl = AGSidebarRecent.createSidebarRecentController({
    document: dom.doc,
    window: dom.win,
    enabled: true,
    limit: 5,
    fetchGitHubPullRequests,
    activePrUnknownDebounceMs: 60000
  });
  ctrl.start();
  ctrl.syncAll();
  const res = await ctrl.flushActivePrRefreshNow({ force: true });
  assert.equal(res.ok, true);
  assert.equal(fetchedBatches.length, 1);
  assert.deepEqual(
    fetchedBatches[0],
    [
      { host: 'github.com', owner: 'org', repo: 'repo', number: 42 },
      { host: 'ghe.corp.mycompany.com', owner: 'team', repo: 'app', number: 99 }
    ],
    'Only validated FQDN + owner/repo PR endpoints may reach getGitHubPullRequests'
  );
  ctrl.dispose();

  const hostRpcCalls = [];
  const fakeAgentService = {
    updateConversationAnnotations: async () => ({}),
    getGitHubPullRequests: async ({ pullRequests }) => {
      hostRpcCalls.push(pullRequests);
      return {
        statuses: pullRequests.map((p) => ({
          ref: { host: p.host, owner: p.owner, repo: p.repo, number: p.number },
          state: 1
        }))
      };
    }
  };

  const domSandbox = createMiniDom();
  buildSidebarHostDom({
    doc: domSandbox.doc,
    summaries: {
      [cid]: {
        summary: 'Sandbox RPC Guard',
        lastUserInputTime: Date.now(),
        codeReviewIds: ['https://github.com/org/repo/pull/77']
      }
    },
    mountedRows: [],
    agentService: fakeAgentService
  });

  const ctrlBlocked = AGSidebarRecent.createSidebarRecentController({
    document: domSandbox.doc,
    window: domSandbox.win,
    enabled: true,
    limit: 5,
    agentService: fakeAgentService,
    activePrUnknownDebounceMs: 60000
  });
  ctrlBlocked.start();
  ctrlBlocked.syncAll();
  const blockedRes = await ctrlBlocked.flushActivePrRefreshNow({ force: true });
  assert.equal(blockedRes.skipped, true);
  assert.equal(blockedRes.reason, 'no_fetcher');
  assert.equal(hostRpcCalls.length, 0, 'Test mode must block implicit host agentService.getGitHubPullRequests RPC');
  ctrlBlocked.dispose();

  const ctrlAllowed = AGSidebarRecent.createSidebarRecentController({
    document: domSandbox.doc,
    window: domSandbox.win,
    enabled: true,
    limit: 5,
    agentService: fakeAgentService,
    allowHostPrFetchInTest: true,
    activePrUnknownDebounceMs: 60000
  });
  ctrlAllowed.start();
  ctrlAllowed.syncAll();
  const allowedRes = await ctrlAllowed.flushActivePrRefreshNow({ force: true });
  assert.equal(allowedRes.ok, true);
  assert.equal(hostRpcCalls.length, 1, 'Explicit allowHostPrFetchInTest opt-in permits host agentService RPC');
  ctrlAllowed.dispose();
  assert.ok(t);
});

test('P1-2 & P1-3: Real headless Chromium verifies rapid collapse/expand zero-gap net displacement, syncAllCore residual translate cleanup, and >= 4.5:1 opaque +N contrast across all cross-polarity theme matrices', { timeout: 60000 }, async (t) => {
  const routes = {
    '/status-pill.js': fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'status-pill.js'), 'utf8'),
    '/sidebar-status.js': fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'sidebar-status.js'), 'utf8'),
    '/sidebar-recent.js': fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'sidebar-recent.js'), 'utf8')
  };

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root { --sidebar: rgb(26, 28, 34); --ag-host-bg: rgb(26, 28, 34); --foreground: #f4f4f5; }
  html, body { margin: 0; padding: 0; background: var(--sidebar); color: var(--foreground); font: 14px/1.4 system-ui; }
  #sidebar { width: 260px; height: 640px; display: flex; flex-direction: column; background: var(--sidebar); }
  #list-host { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  #conv-list { flex: 1; min-height: 0; overflow: auto; position: relative; }
  #v-inner { position: relative; width: 100%; height: 1200px; }
  .v-item { position: absolute; top: 0; left: 0; width: 100%; box-sizing: border-box; }
  #theme-stage { position: fixed; top: 0; right: 0; width: 280px; padding: 12px; }
</style>
</head>
<body>
  <div id="sidebar">
    <div id="list-host">
      <div id="conv-list" data-testid="conversation-list-sidebar">
        <div id="v-inner">
          <div class="v-item" data-index="0" style="transform:translateY(0px);height:32px;" data-testid="pinned-section-header">Pinned</div>
          <div class="v-item" id="v-spacer" data-index="1" style="transform:translateY(32px);"><div style="height:12px;"></div></div>
          <div class="v-item" id="v-proj-hdr" data-index="2" style="transform:translateY(368px);height:32px;" data-testid="main-section-header">Projects</div>
          <div class="v-item" id="v-proj-row" data-index="3" style="transform:translateY(400px);height:32px;">Project Row</div>
        </div>
      </div>
    </div>
  </div>
  <div id="theme-stage"></div>
  <script src="/status-pill.js"></script>
  <script src="/sidebar-status.js"></script>
  <script src="/sidebar-recent.js"></script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const reqPath = String(req.url || '/').split('?')[0];
    if (reqPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(routes, reqPath)) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(routes[reqPath]);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    try { server.closeAllConnections?.(); } catch { }
    try { server.close(); } catch { }
  });
  const port = server.address().port;

  const { cdp, cleanup } = await launchHeadlessChromium(t, `http://127.0.0.1:${port}/`);
  try {
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await waitForPageReady(cdp, 'document.readyState === "complete" && Boolean(window.AGSidebarRecent && window.AGSidebarStatus && window.AGStatusPill)');

    const p12Res = await cdp.evaluate(`(async () => {
      const waitFrame = () => new Promise(r => requestAnimationFrame(() => r()));
      const waitMs = (ms) => new Promise(r => setTimeout(r, ms));
      const now = Date.now();
      const summaries = {};
      for (let i = 1; i <= 8; i += 1) {
        summaries['p12-' + i] = {
          summary: 'Session ' + i,
          createdTime: new Date(now - i * 120000).toISOString(),
          lastModifiedTime: new Date(now - i * 60000).toISOString(),
          lastUserInputTime: new Date(now - i * 60000).toISOString(),
          workspaces: [{ workspaceFolderAbsoluteUri: i <= 4 ? 'file:///d:/repo/alpha' : 'file:///d:/repo/beta' }],
          annotations: { pinned: i === 1 }
        };
      }
      const reduxStore = {
        getState: () => ({
          trajectorySummaries: { summaries },
          activeConversationId: 'p12-1',
          workspace: { activeWorkspaceUri: 'file:///d:/repo/alpha' }
        }),
        subscribe: () => () => {}
      };
      const convList = document.getElementById('conv-list');
      const spacerEl = document.getElementById('v-spacer');
      const projHdr = document.getElementById('v-proj-hdr');
      const projRow = document.getElementById('v-proj-row');
      const asyncVirtualizer = {
        getVirtualItems: () => [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }],
        getTotalSize: () => 1200,
        measureElement: () => {}
      };
      const parentFiber = {
        memoizedState: { memoizedState: asyncVirtualizer, next: null },
        memoizedProps: { value: { store: reduxStore } },
        return: null
      };
      convList.__reactFiber$test = parentFiber;
      spacerEl.__reactFiber$test = {
        key: 'spacer-section-pinned',
        memoizedProps: { item: { key: 'spacer-section-pinned', type: 'spacer' } },
        return: parentFiber
      };

      const ctrl = window.AGSidebarRecent.createSidebarRecentController({
        document,
        window,
        enabled: true,
        limit: 8,
        sortBy: 'last_user_prompt',
        scope: 'all',
        collapsed: false
      });
      ctrl.start();
      await waitFrame();
      await waitMs(40);

      const sec = document.querySelector('[data-testid="ag-sidebar-recent-section"]');
      const toggleBtn = sec.querySelector('[data-testid="ag-sidebar-recent-toggle"]');
      const initialSpacerH = Math.round(spacerEl.getBoundingClientRect().height);
      const initialProjTop = Math.round(projHdr.getBoundingClientRect().top);

      toggleBtn.click();
      const collapseTranslate = projHdr.style.translate;
      const collapseRowTranslate = projRow.style.translate;
      const collapseTransform = projHdr.style.transform;

      await waitMs(20);
      toggleBtn.click();
      const afterRapidExpandTranslate = projHdr.style.translate;
      const afterRapidExpandRowTranslate = projRow.style.translate;
      const afterRapidExpandProjTop = Math.round(projHdr.getBoundingClientRect().top);

      await waitMs(20);
      toggleBtn.click();
      const collapseAgainTranslate = projHdr.style.translate;

      await waitMs(15);
      ctrl.setConfig({ scope: 'current_project', collapsed: false });
      const afterSyncAllTranslate = projHdr.style.translate;
      const afterSyncAllRowTranslate = projRow.style.translate;
      const afterSyncAllProjTop = Math.round(projHdr.getBoundingClientRect().top);
      const afterSyncAllSecBottom = Math.round(sec.getBoundingClientRect().bottom);

      ctrl.dispose();
      return {
        initialSpacerH,
        initialProjTop,
        collapseTranslate,
        collapseRowTranslate,
        collapseTransform,
        afterRapidExpandTranslate,
        afterRapidExpandRowTranslate,
        afterRapidExpandProjTop,
        collapseAgainTranslate,
        afterSyncAllTranslate,
        afterSyncAllRowTranslate,
        afterSyncAllProjTop,
        afterSyncAllSecBottom
      };
    })()`);

    assert.match(p12Res.collapseTranslate, /^0px -\d+px$/, 'Initial collapse must apply upward sibling translate compensation');
    assert.match(p12Res.collapseRowTranslate, /^0px -\d+px$/, 'Initial collapse must compensate subsequent virtual siblings');
    assert.equal(p12Res.collapseTransform, 'translateY(368px)', 'Host-managed style.transform must stay untouched');
    assert.equal(p12Res.afterRapidExpandTranslate, '', 'Rapid collapse->expand back to committed height must zero out sibling translate immediately without +deltaPx gap');
    assert.equal(p12Res.afterRapidExpandRowTranslate, '', 'Rapid collapse->expand must clear translate on all compensated siblings');
    assert.ok(Math.abs(p12Res.afterRapidExpandProjTop - p12Res.initialProjTop) <= 1, `Projects header must return to initial top (${p12Res.initialProjTop}px vs ${p12Res.afterRapidExpandProjTop}px)`);
    assert.match(p12Res.collapseAgainTranslate, /^0px -\d+px$/, 'Subsequent collapse must still apply upward compensation cleanly');
    assert.equal(p12Res.afterSyncAllTranslate, '', 'syncAllCore() during 120ms compensation window must clear residual sibling translate');
    assert.equal(p12Res.afterSyncAllRowTranslate, '', 'syncAllCore() must clear residual translate on all virtual siblings');
    assert.ok(p12Res.afterSyncAllProjTop >= p12Res.afterSyncAllSecBottom - 2, `Projects header (${p12Res.afterSyncAllProjTop}px) must not overlap expanded recent section bottom (${p12Res.afterSyncAllSecBottom}px)`);

    const p13Res = await cdp.evaluate(`(() => {
      const styleId = window.AGSidebarRecent.STYLE_ID;
      let styleEl = document.getElementById(styleId);
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = styleId;
        styleEl.textContent = window.AGSidebarRecent.buildSidebarRecentCss();
        document.head.appendChild(styleEl);
      }

      const parseRgba = (str) => {
        const s = String(str || '').trim();
        const m = s.match(/^rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:\\s*[,/]\\s*([\\d.]+%?))?\\s*\\)$/i);
        if (m) {
          const aRaw = m[4];
          let a = 1;
          if (aRaw !== undefined) a = aRaw.endsWith('%') ? parseFloat(aRaw) / 100 : parseFloat(aRaw);
          return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a };
        }
        const m2 = s.match(/^color\\(\\s*srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)$/i);
        if (m2) {
          return {
            r: parseFloat(m2[1]) * 255,
            g: parseFloat(m2[2]) * 255,
            b: parseFloat(m2[3]) * 255,
            a: m2[4] === undefined ? 1 : parseFloat(m2[4])
          };
        }
        return { r: 0, g: 0, b: 0, a: 0 };
      };
      const composite = (fg, bg) => ({
        r: fg.r * fg.a + bg.r * (1 - fg.a),
        g: fg.g * fg.a + bg.g * (1 - fg.a),
        b: fg.b * fg.a + bg.b * (1 - fg.a),
        a: 1
      });
      const relLum = ({ r, g, b }) => {
        const lin = [r, g, b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      };
      const contrastRatio = (c1, c2) => {
        const l1 = relLum(c1);
        const l2 = relLum(c2);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      const stage = document.getElementById('theme-stage');
      const matrices = [
        {
          id: 'A1_dark_native',
          theme: 'dark',
          backdrop: { r: 30, g: 31, b: 34, a: 1 },
          vars: {
            '--sidebar': '#1e1f22',
            '--foreground': '#f4f4f5',
            '--sidebar-secondary': 'rgba(255, 255, 255, 0.11)',
            '--muted-foreground': 'rgba(161, 161, 170, 0.92)'
          }
        },
        {
          id: 'B1_light_native_translucent',
          theme: 'light',
          backdrop: { r: 244, g: 244, b: 245, a: 1 },
          vars: {
            '--sidebar': '#f4f4f5',
            '--foreground': '#18181b',
            '--sidebar-secondary': 'rgba(15, 23, 42, 0.09)',
            '--muted-foreground': '#71717a'
          }
        },
        {
          id: 'B1b_light_native_solid',
          theme: 'light',
          backdrop: { r: 244, g: 244, b: 245, a: 1 },
          vars: {
            '--sidebar': '#f4f4f5',
            '--foreground': '#18181b',
            '--sidebar-secondary': '#e4e4e7',
            '--muted-foreground': '#71717a'
          }
        },
        {
          id: 'B2_light_host_dark_panel',
          theme: 'light',
          backdrop: { r: 244, g: 244, b: 245, a: 1 },
          vars: {
            '--sidebar': '#f4f4f5',
            '--foreground': '#18181b',
            '--sidebar-secondary': 'rgba(15, 23, 42, 0.09)',
            '--ag-panel-elevated': '#27272a',
            '--ag-host-fg-muted': '#a1a1aa'
          }
        },
        {
          id: 'C1_dark_host_light_panel_no_sec',
          theme: 'dark',
          backdrop: { r: 24, g: 24, b: 27, a: 1 },
          vars: {
            '--sidebar': '#18181b',
            '--foreground': '#f4f4f5',
            '--ag-panel-elevated': '#ffffff',
            '--ag-host-fg-muted': '#a1a1aa'
          }
        },
        {
          id: 'C2_light_host_dark_panel_no_sec',
          theme: 'light',
          backdrop: { r: 248, g: 250, b: 252, a: 1 },
          vars: {
            '--sidebar': '#f8fafc',
            '--foreground': '#18181b',
            '--ag-panel-elevated': '#18181b',
            '--ag-host-fg-muted': '#71717a'
          }
        },
        {
          id: 'D1_fallback_dark_no_vars',
          theme: 'dark',
          backdrop: { r: 24, g: 24, b: 27, a: 1 },
          vars: {}
        },
        {
          id: 'D2_fallback_light_no_vars',
          theme: 'light',
          backdrop: { r: 248, g: 250, b: 252, a: 1 },
          vars: {}
        }
      ];

      const rootVarsToClear = [
        '--sidebar', '--ag-host-bg', '--foreground', '--sidebar-secondary',
        '--muted-foreground', '--ag-panel-elevated', '--ag-host-fg-muted'
      ];
      const results = [];
      for (const m of matrices) {
        stage.replaceChildren();
        for (const k of rootVarsToClear) {
          document.documentElement.style.setProperty(k, 'initial');
        }
        const wrap = document.createElement('div');
        for (const [k, v] of Object.entries(m.vars)) {
          wrap.style.setProperty(k, v);
        }
        const sec = document.createElement('section');
        sec.className = 'ag-sbr-section';
        sec.setAttribute('data-mount-mode', 'pinned-spacer');
        sec.setAttribute('data-theme', m.theme);
        const row = document.createElement('div');
        row.className = 'ag-sbr-row';
        const mirror = document.createElement('span');
        mirror.className = 'ag-sbr-decor-mirror';
        const badge = document.createElement('span');
        badge.className = 'agy-status-overflow';
        badge.textContent = '+2';
        mirror.appendChild(badge);
        row.appendChild(mirror);
        sec.appendChild(row);
        wrap.appendChild(sec);
        stage.appendChild(wrap);

        const secBg = parseRgba(getComputedStyle(sec).backgroundColor);
        const badgeBg = parseRgba(getComputedStyle(badge).backgroundColor);
        const badgeFg = parseRgba(getComputedStyle(badge).color);
        const effSecBg = composite(secBg, m.backdrop);
        const effBadgeBg = composite(badgeBg, effSecBg);
        const effBadgeFg = composite(badgeFg, effBadgeBg);
        const ratio = contrastRatio(effBadgeFg, effBadgeBg);

        results.push({
          id: m.id,
          theme: m.theme,
          secBgAlpha: secBg.a,
          secBgLum: relLum(effSecBg),
          badgeBgAlpha: badgeBg.a,
          contrast: Number(ratio.toFixed(2))
        });
      }

      document.documentElement.classList.add('ag-dynbg-active', 'ag-dynbg-full-immersive');
      const lastSec = stage.querySelector('.ag-sbr-section');
      const immersiveAlpha = parseRgba(getComputedStyle(lastSec).backgroundColor).a;
      document.documentElement.classList.remove('ag-dynbg-active', 'ag-dynbg-full-immersive');

      return { results, immersiveAlpha };
    })()`);

    assert.equal(p13Res.results.length, 8);
    for (const item of p13Res.results) {
      assert.ok(item.badgeBgAlpha >= 0.99, `${item.id}: +N overflow badge must be opaque (alpha=${item.badgeBgAlpha})`);
      assert.ok(item.contrast >= 4.5, `${item.id}: +N overflow badge contrast must be >= 4.5:1 (got ${item.contrast}:1)`);
      assert.ok(item.secBgAlpha >= 0.99, `${item.id}: pinned-spacer section must paint opaque fallback surface (alpha=${item.secBgAlpha})`);
    }
    const d1 = p13Res.results.find((r) => r.id === 'D1_fallback_dark_no_vars');
    const d2 = p13Res.results.find((r) => r.id === 'D2_fallback_light_no_vars');
    assert.ok(d1.secBgLum < 0.08, `D1 dark fallback section must stay dark (lum=${d1.secBgLum})`);
    assert.ok(d2.secBgLum > 0.85, `D2 light fallback section must stay light (lum=${d2.secBgLum})`);
    assert.equal(p13Res.immersiveAlpha, 0, 'Full-immersive dynamic background must preserve transparent section override');
  } finally {
    await cleanup();
  }
});

test('P2-1: Queues follow-up active PR refresh when an in-flight request overlaps account switch or concurrent trigger', async (t) => {
  const tmpDir = makeTmpDir(t, 'acv-w57-p21-');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  let currentAcct = 'acct_p21_a';
  const backend = (payload) => decorMod.dispatchSidebarDecorationsAction(payload, {
    stateDir,
    profileKey: 'p_p21',
    backendAccountScopeKey: currentAcct
  });

  const cidA = '57210000-0000-4000-8000-000000000001';
  const cidB = '57210000-0000-4000-8000-000000000002';
  const prA = 'https://github.com/org/repo/pull/101';
  const prB = 'https://github.com/org/repo/pull/202';

  let releaseFirstFetch = null;
  const requestedNumbers = [];
  const fetchGitHubPullRequests = async ({ pullRequests }) => {
    const nums = pullRequests.map((p) => p.number).sort((a, b) => a - b);
    requestedNumbers.push(nums);
    if (requestedNumbers.length === 1) {
      await new Promise((resolve) => { releaseFirstFetch = resolve; });
      return {
        statuses: pullRequests.map((p) => ({
          ref: { host: p.host, owner: p.owner, repo: p.repo, number: p.number },
          state: 3
        }))
      };
    }
    return {
      statuses: pullRequests.map((p) => ({
        ref: { host: p.host, owner: p.owner, repo: p.repo, number: p.number },
        state: 1
      }))
    };
  };

  const dom = createMiniDom();
  const host = buildSidebarHostDom({
    doc: dom.doc,
    summaries: {
      [cidA]: { summary: 'Account A Session', lastUserInputTime: Date.now(), codeReviewIds: [prA] }
    },
    mountedRows: []
  });

  const ctrl = AGSidebarRecent.createSidebarRecentController({
    document: dom.doc,
    window: dom.win,
    enabled: true,
    limit: 5,
    decorationsBackend: backend,
    accountScopeKey: currentAcct,
    decorPersistDebounceMs: 0,
    fetchGitHubPullRequests,
    activePrRefreshIntervalMs: 60000,
    activePrUnknownDebounceMs: 25
  });
  ctrl.start();
  ctrl.syncAll();

  const inFlightA = ctrl.flushActivePrRefreshNow({ force: true });
  await new Promise((r) => setTimeout(r, 15));

  currentAcct = 'acct_p21_b';
  host.storeState.trajectorySummaries.summaries = {
    [cidB]: { summary: 'Account B Session', lastUserInputTime: Date.now() + 1000, codeReviewIds: [prB] }
  };
  ctrl.setAccountScopeKey('acct_p21_b');
  ctrl.syncAll();
  const skippedB = await ctrl.flushActivePrRefreshNow();
  assert.equal(skippedB.skipped, true, 'Concurrent flush during in-flight fetch must defer via pendingPrRefreshAfterInFlight');

  releaseFirstFetch();
  const staleRes = await inFlightA;
  assert.equal(staleRes.staleEpoch, true, 'Old account A in-flight response must be discarded as staleEpoch');

  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(requestedNumbers, [[101], [202]], 'Release of in-flight lock must automatically trigger follow-up refresh for account B');
  assert.equal(
    ctrl.getSectionEl().querySelector(`[data-cascade-id="${cidB}"] [data-testid="ag-sbr-decor-mirror"]`)?.getAttribute('data-state'),
    'open',
    'Account B PR badge must render automatically after deferred follow-up refresh'
  );
  assert.equal(
    ctrl.getSectionEl().querySelector(`[data-cascade-id="${cidA}"]`),
    null,
    'Account A session must not leak into Account B view'
  );
  ctrl.dispose();
});

test('P2-2: Rolls back lastFetchedAt for failed/rate-limited new PRs, schedules catch backoff timer, and tracks isMissing cooldown earliestNextAt', async () => {
  const cidRl = '57220000-0000-4000-8000-000000000001';
  let rlCalls = 0;
  const domRl = createMiniDom();
  buildSidebarHostDom({
    doc: domRl.doc,
    summaries: {
      [cidRl]: { summary: 'RateLimit Recovery', lastUserInputTime: Date.now(), codeReviewIds: ['https://github.com/org/repo/pull/301'] }
    },
    mountedRows: []
  });
  const ctrlRl = AGSidebarRecent.createSidebarRecentController({
    document: domRl.doc,
    window: domRl.win,
    enabled: true,
    limit: 5,
    activePrRefreshIntervalMs: 60000,
    activePrUnknownDebounceMs: 15,
    activePrRateLimitBackoffMs: 45,
    activePrErrorCooldownMs: 60000,
    fetchGitHubPullRequests: async ({ pullRequests }) => {
      rlCalls += 1;
      if (rlCalls === 1) {
        return {
          statuses: pullRequests.map((p) => ({
            ref: { host: p.host, owner: p.owner, repo: p.repo, number: p.number },
            error: { code: 4, message: 'rate limit exceeded' }
          }))
        };
      }
      return {
        statuses: pullRequests.map((p) => ({
          ref: { host: p.host, owner: p.owner, repo: p.repo, number: p.number },
          state: 1
        }))
      };
    }
  });
  ctrlRl.start();
  ctrlRl.syncAll();
  const r1 = await ctrlRl.flushActivePrRefreshNow();
  assert.equal(r1.rateLimited, true);
  assert.equal(rlCalls, 1);

  await new Promise((r) => setTimeout(r, 120));
  assert.ok(rlCalls >= 2, `Rate-limited new PR must recover after backoff without waiting for 60s error cooldown (calls=${rlCalls})`);
  assert.equal(
    ctrlRl.getSectionEl().querySelector(`[data-cascade-id="${cidRl}"] [data-testid="ag-sbr-decor-mirror"]`)?.getAttribute('data-state'),
    'open'
  );
  ctrlRl.dispose();

  const cidErr = '57220000-0000-4000-8000-000000000002';
  let errCalls = 0;
  const domErr = createMiniDom();
  buildSidebarHostDom({
    doc: domErr.doc,
    summaries: {
      [cidErr]: { summary: 'Catch Recovery', lastUserInputTime: Date.now(), codeReviewIds: ['https://github.com/org/repo/pull/302'] }
    },
    mountedRows: []
  });
  const ctrlErr = AGSidebarRecent.createSidebarRecentController({
    document: domErr.doc,
    window: domErr.win,
    enabled: true,
    limit: 5,
    activePrRefreshIntervalMs: 60000,
    activePrUnknownDebounceMs: 15,
    activePrRateLimitBackoffMs: 45,
    activePrErrorCooldownMs: 60000,
    fetchGitHubPullRequests: async ({ pullRequests }) => {
      errCalls += 1;
      if (errCalls === 1) {
        throw new Error('temporary_network_reset');
      }
      return {
        statuses: pullRequests.map((p) => ({
          ref: { host: p.host, owner: p.owner, repo: p.repo, number: p.number },
          state: 2
        }))
      };
    }
  });
  ctrlErr.start();
  ctrlErr.syncAll();
  const e1 = await ctrlErr.flushActivePrRefreshNow();
  assert.equal(e1.ok, false);
  assert.equal(errCalls, 1);

  await new Promise((r) => setTimeout(r, 120));
  assert.ok(errCalls >= 2, `Thrown PR refresh must rollback lastFetchedAt and schedule automatic catch recovery timer (calls=${errCalls})`);
  assert.equal(
    ctrlErr.getSectionEl().querySelector(`[data-cascade-id="${cidErr}"] [data-testid="ag-sbr-decor-mirror"]`)?.getAttribute('data-state'),
    'draft'
  );
  ctrlErr.dispose();

  const cidMiss = '57220000-0000-4000-8000-000000000003';
  let missCalls = 0;
  const domMiss = createMiniDom();
  buildSidebarHostDom({
    doc: domMiss.doc,
    summaries: {
      [cidMiss]: { summary: 'Missing Cooldown Retry', lastUserInputTime: Date.now(), codeReviewIds: ['https://github.com/org/repo/pull/303'] }
    },
    mountedRows: []
  });
  const ctrlMiss = AGSidebarRecent.createSidebarRecentController({
    document: domMiss.doc,
    window: domMiss.win,
    enabled: true,
    limit: 5,
    activePrRefreshIntervalMs: 60000,
    activePrUnknownDebounceMs: 15,
    activePrErrorCooldownMs: 65,
    fetchGitHubPullRequests: async ({ pullRequests }) => {
      missCalls += 1;
      if (missCalls === 1) {
        return { statuses: [] };
      }
      return {
        statuses: pullRequests.map((p) => ({
          ref: { host: p.host, owner: p.owner, repo: p.repo, number: p.number },
          state: 1
        }))
      };
    }
  });
  ctrlMiss.start();
  ctrlMiss.syncAll();
  await ctrlMiss.flushActivePrRefreshNow();
  assert.equal(missCalls, 1);

  await new Promise((r) => setTimeout(r, 130));
  assert.ok(missCalls >= 2, `isMissing branch must populate earliestNextAt so cooldown expiry schedules automatic retry (calls=${missCalls})`);
  assert.equal(
    ctrlMiss.getSectionEl().querySelector(`[data-cascade-id="${cidMiss}"] [data-testid="ag-sbr-decor-mirror"]`)?.getAttribute('data-state'),
    'open'
  );
  ctrlMiss.dispose();
});

test('P2-3: Uses right-bounded regex for overflowUnchanged so +10..+19 native badges are never misclassified as +1', () => {
  const cid = '57230000-0000-4000-8000-000000000001';
  const now = Date.now();
  const prUrls = [];
  for (let i = 1; i <= 11; i += 1) {
    prUrls.push(`https://github.com/org/repo/pull/${400 + i}`);
  }

  const statusesTwoIncomplete = prUrls.map((url, idx) => ({
    url,
    reviewState: idx < 2 ? 'open' : 'merged'
  }));

  const dom = createMiniDom();
  const host = buildSidebarHostDom({
    doc: dom.doc,
    summaries: {
      [cid]: { summary: 'Overflow Boundary Session', lastUserInputTime: now, codeReviewIds: prUrls }
    },
    mountedRows: [
      { id: cid, title: 'Overflow Boundary Session', withPrIcon: true, prLabel: 'Native +10 Badge', prStateAttr: 'open', overflowText: '+10' }
    ],
    githubQueries: {
      q1: {
        status: 'fulfilled',
        fulfilledTimeStamp: now,
        data: { statuses: statusesTwoIncomplete }
      }
    }
  });

  const ctrl = AGSidebarRecent.createSidebarRecentController({
    document: dom.doc,
    window: dom.win,
    enabled: true,
    limit: 5,
    enableActivePrRefresh: false
  });
  ctrl.start();
  ctrl.syncAll();

  const initialOverflow = ctrl.getSectionEl().querySelector(`[data-cascade-id="${cid}"] .agy-status-overflow`)?.textContent;
  assert.equal(initialOverflow, '+10', 'Mounted native row captures initial non-synthesized +10 badge');

  for (const row of host.virtualInner.querySelectorAll('[data-testid="conversation-row-sidebar"]')) {
    row.parentElement.remove();
  }
  ctrl.syncAll();

  const updatedOverflow = ctrl.getSectionEl().querySelector(`[data-cascade-id="${cid}"] .agy-status-overflow`)?.textContent;
  assert.equal(updatedOverflow, '+1', 'Offscreen synthesis must NOT treat cached +10 as matching +1');
  ctrl.dispose();

  const cidTen = '57230000-0000-4000-8000-000000000002';
  const statusesAllOpen = prUrls.map((url) => ({ url, reviewState: 'open' }));
  const domKeep = createMiniDom();
  const hostKeep = buildSidebarHostDom({
    doc: domKeep.doc,
    summaries: {
      [cidTen]: { summary: 'Keep Native +10', lastUserInputTime: now, codeReviewIds: prUrls }
    },
    mountedRows: [
      { id: cidTen, title: 'Keep Native +10', withPrIcon: true, prLabel: 'Native Exact +10', prStateAttr: 'open', overflowText: '+10' }
    ],
    githubQueries: {
      q1: {
        status: 'fulfilled',
        fulfilledTimeStamp: now,
        data: { statuses: statusesAllOpen }
      }
    }
  });
  const ctrlKeep = AGSidebarRecent.createSidebarRecentController({
    document: domKeep.doc,
    window: domKeep.win,
    enabled: true,
    limit: 5,
    enableActivePrRefresh: false
  });
  ctrlKeep.start();
  ctrlKeep.syncAll();
  for (const row of hostKeep.virtualInner.querySelectorAll('[data-testid="conversation-row-sidebar"]')) {
    row.parentElement.remove();
  }
  ctrlKeep.syncAll();
  const keptMirror = ctrlKeep.getSectionEl().querySelector(`[data-cascade-id="${cidTen}"] [data-testid="ag-sbr-decor-mirror"]`);
  assert.equal(keptMirror?.getAttribute('title'), 'Native Exact +10', 'Exact +10 match preserves native non-synthesized badge without unnecessary overwrite');
  ctrlKeep.dispose();
});

test('P3-1: collectDescendantSummaryRecords checks own properties on byParent and ignores inherited prototype arrays', async () => {
  const cidMain = '57310000-0000-4000-8000-000000000001';
  const cidInherited = '57310000-0000-4000-8000-000000000002';
  const cidOwnChild = '57310000-0000-4000-8000-000000000003';
  const cidMainOwn = '57310000-0000-4000-8000-000000000004';
  const now = Date.now();

  const protoParentMap = {
    [cidMain]: [cidInherited]
  };
  const byParent = Object.create(protoParentMap);
  byParent[cidMainOwn] = [cidOwnChild];

  const fetchedNumbers = [];
  const dom = createMiniDom();
  buildSidebarHostDom({
    doc: dom.doc,
    summaries: {
      [cidMain]: { summary: 'Proto Isolated Parent', lastUserInputTime: now, codeReviewIds: ['https://github.com/org/repo/pull/501'] },
      [cidInherited]: { summary: 'Inherited Proto Child', lastUserInputTime: now - 5000, codeReviewIds: ['https://github.com/org/repo/pull/502'] },
      [cidMainOwn]: { summary: 'Own Property Parent', lastUserInputTime: now - 1000, codeReviewIds: ['https://github.com/org/repo/pull/503'] },
      [cidOwnChild]: { summary: 'Own Property Child', lastUserInputTime: now - 6000, codeReviewIds: ['https://github.com/org/repo/pull/504'] }
    },
    mountedRows: [],
    indexes: { byParent }
  });

  const ctrl = AGSidebarRecent.createSidebarRecentController({
    document: dom.doc,
    window: dom.win,
    enabled: true,
    limit: 2,
    activePrUnknownDebounceMs: 60000,
    fetchGitHubPullRequests: async ({ pullRequests }) => {
      fetchedNumbers.push(pullRequests.map((p) => p.number).sort((a, b) => a - b));
      return {
        statuses: pullRequests.map((p) => ({
          ref: { host: p.host, owner: p.owner, repo: p.repo, number: p.number },
          state: 1
        }))
      };
    }
  });
  ctrl.start();
  ctrl.syncAll();
  await ctrl.flushActivePrRefreshNow({ force: true });

  assert.deepEqual(
    fetchedNumbers[0],
    [501, 503, 504],
    'Own child PR #504 must be aggregated while prototype-inherited child PR #502 must be ignored'
  );
  const mainOverflow = ctrl.getSectionEl().querySelector(`[data-cascade-id="${cidMain}"] .agy-status-overflow`);
  const ownParentOverflow = ctrl.getSectionEl().querySelector(`[data-cascade-id="${cidMainOwn}"] .agy-status-overflow`);
  assert.equal(mainOverflow, null, 'Parent with only prototype-inherited children must not aggregate inherited PRs');
  assert.equal(ownParentOverflow?.textContent, '+1', 'Parent with own-property child must aggregate own child PR into +1 overflow');
  ctrl.dispose();
});

test('Lexical 0-ordinary-comment gate across all PR #591 touched files and Wave 57 regression suite', () => {
  const checkedFiles = [
    'src/renderer/sidebar-recent.js',
    'lib/meter-sidebar-decorations.js',
    'tests/meter-sidebar-decorations-persistence-and-gc.test.js',
    'tests/meter-sidebar-recent.test.js',
    'tests/meter-w57-pr591-audit-fixes.test.js'
  ];
  assert.ok(decorMod && typeof decorMod.normalizePrStatesMap === 'function');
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
