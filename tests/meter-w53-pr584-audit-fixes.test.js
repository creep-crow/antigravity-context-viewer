'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const cmdkMod = require(path.join(ROOT, 'src', 'renderer', 'command-palette-and-nav.js'));
const bookmarksMod = require(path.join(ROOT, 'lib', 'meter-session-bookmarks.js'));

const SESSION_A = 'aaaa1111-1111-4111-8111-111111111111';
const SESSION_B = 'bbbb2222-2222-4222-8222-222222222222';

const W53_PR584_TOUCHED_FILES = [
  'lib/meter-session-bookmarks.js',
  'src/renderer/command-palette-and-nav.js',
  'tests/meter-star-guide-overlap-and-safety.test.js',
  'tests/meter-w49-proto-pack-parity-and-nav-reflow.test.js',
  'tests/meter-w53-pr584-audit-fixes.test.js'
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
  const doubleSlash = String.fromCharCode(47, 47);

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
    const chunkLines = chunk.split(/\r?\n/);
    for (let k = 0; k < chunkLines.length; k += 1) {
      const ln = chunkLines[k];
      const trimmed = ln.trimStart();
      if (trimmed.startsWith(doubleSlash)) {
        hits.push({ line: startLine + k, kind: 'template_line', text: trimmed.slice(0, 80) });
      }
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
    if (c === NEWLINE) {
      line += 1;
      i += 1;
      continue;
    }
    if (c === 32 || c === 9 || c === 13) {
      i += 1;
      continue;
    }
    if (c === SQUOTE || c === DQUOTE) {
      const quote = c;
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
        if (sc === quote) break;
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

function createAuditDomHarness(opts = {}) {
  const storageMap = new Map(Object.entries(opts.initialStorage || {}));
  const localStorage = {
    getItem(k) { return storageMap.has(String(k)) ? storageMap.get(String(k)) : null; },
    setItem(k, v) { storageMap.set(String(k), String(v)); },
    removeItem(k) { storageMap.delete(String(k)); }
  };

  let nowMs = Number(opts.initialNowMs || 100000);
  let nextTimerId = 1;
  const timers = new Map();
  const setTimeoutFn = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { id, fn, runAt: nowMs + Math.max(0, Number(ms) || 0), delay: Math.max(0, Number(ms) || 0) });
    return id;
  };
  const clearTimeoutFn = (id) => { timers.delete(id); };

  const advanceBy = (ms) => {
    const target = nowMs + Math.max(0, Number(ms) || 0);
    while (true) {
      let earliest = null;
      for (const item of timers.values()) {
        if (item.runAt <= target && (!earliest || item.runAt < earliest.runAt)) earliest = item;
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      nowMs = earliest.runAt;
      earliest.fn();
    }
    nowMs = target;
  };

  let nextRafId = 1;
  const rafQueue = new Map();
  const requestAnimationFrame = (fn) => {
    const id = nextRafId++;
    rafQueue.set(id, fn);
    return id;
  };
  const cancelAnimationFrame = (id) => { rafQueue.delete(id); };
  const flushRafs = () => {
    const list = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, fn] of list) fn(nowMs);
    return list.length;
  };

  const docListeners = new Map();
  const winListeners = new Map();
  const moInstances = [];
  const roInstances = [];
  let activeElement = null;

  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._targets = [];
      this.disconnected = false;
      moInstances.push(this);
    }
    observe(target, config) {
      this._targets.push({ target, config: config || {} });
    }
    disconnect() {
      this.disconnected = true;
      this._targets = [];
    }
  }

  class MockResizeObserver {
    constructor(cb) {
      this._cb = cb;
      this.targets = new Set();
      this.disconnected = false;
      roInstances.push(this);
    }
    observe(el) { this.targets.add(el); }
    unobserve(el) { this.targets.delete(el); }
    disconnect() {
      this.disconnected = true;
      this.targets.clear();
    }
    trigger() {
      if (!this.disconnected) this._cb([], this);
    }
  }

  function splitSelectorTokens(selector) {
    return String(selector || '').split(',').map((s) => s.trim()).filter(Boolean);
  }

  function matchSingleSimple(el, rawToken) {
    if (!el || el.nodeType !== 1 || !rawToken) return false;
    let tok = rawToken.trim();
    if (tok.startsWith('#')) return el.id === tok.slice(1);
    if (tok.startsWith('.')) {
      const cls = String(el.className || '').split(/\s+/).filter(Boolean);
      return cls.includes(tok.slice(1));
    }
    const attrParts = [];
    tok = tok.replace(/\[([^=\]]+)(?:="([^"]*)")?\]/g, (_, k, v) => {
      attrParts.push({ k, v });
      return '';
    });
    const clsParts = [];
    tok = tok.replace(/\.([a-zA-Z0-9_-]+)/g, (_, c) => {
      clsParts.push(c);
      return '';
    });
    if (tok && tok !== '*' && el.tagName.toLowerCase() !== tok.toLowerCase()) return false;
    const clsList = String(el.className || '').split(/\s+/).filter(Boolean);
    for (const c of clsParts) {
      if (!clsList.includes(c)) return false;
    }
    for (const a of attrParts) {
      const actual = el.getAttribute(a.k);
      if (a.v !== undefined ? actual !== a.v : actual === null) return false;
    }
    return true;
  }

  function matchesSelector(el, selector) {
    for (const part of splitSelectorTokens(selector)) {
      const segs = part.split(/\s+/).filter(Boolean);
      const last = segs[segs.length - 1];
      if (!matchSingleSimple(el, last)) continue;
      if (segs.length === 1) return true;
      let cur = el.parentElement;
      let idx = segs.length - 2;
      while (cur && idx >= 0) {
        if (matchSingleSimple(cur, segs[idx])) idx -= 1;
        cur = cur.parentElement;
      }
      if (idx < 0) return true;
    }
    return false;
  }

  class MockElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.id = '';
      this.className = '';
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.hidden = false;
      this.disabled = false;
      this.isContentEditable = false;
      this.clientWidth = 0;
      this.clientHeight = 0;
      this.offsetWidth = 0;
      this.offsetHeight = 0;
      this.scrollHeight = 0;
      this.scrollWidth = 0;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this._textContent = '';
      this._innerHTML = '';
      this._rect = null;
      this.blurCount = 0;
      this.listeners = new Map();
      const styleBacking = {};
      this.style = new Proxy(styleBacking, {
        get(target, prop) {
          if (prop === 'setProperty') return (k, v) => { target[k] = String(v); };
          if (prop === 'removeProperty') return (k) => { delete target[k]; };
          if (prop === 'getPropertyValue') return (k) => String(target[k] ?? '');
          return target[prop] ?? '';
        },
        set(target, prop, val) {
          if (val === '' || val == null) delete target[prop];
          else target[prop] = val;
          return true;
        }
      });
      this.classList = {
        add: (...names) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          names.forEach((n) => set.add(n));
          this.className = Array.from(set).join(' ');
        },
        remove: (...names) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          names.forEach((n) => set.delete(n));
          this.className = Array.from(set).join(' ');
        },
        contains: (name) => String(this.className || '').split(/\s+/).includes(name)
      };
    }

    get parentNode() { return this.parentElement; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
    }
    get nextElementSibling() { return this.nextSibling; }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) { this._innerHTML = String(v ?? ''); }

    appendChild(child) {
      if (!child) return child;
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentElement) child.parentElement.removeChild(child);
      const idx = this.children.indexOf(ref);
      child.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentElement = null;
      }
      return child;
    }
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v);
      if (key === 'id') this.id = val;
      if (key === 'class') this.className = val;
      this.attributes.set(key, val);
      for (const obs of moInstances) {
        if (obs.disconnected) continue;
        for (const item of obs._targets) {
          if (item.target === this && item.config.attributes) {
            if (!item.config.attributeFilter || item.config.attributeFilter.includes(key)) {
              obs._cb([{ type: 'attributes', target: this, attributeName: key }], obs);
            }
          }
        }
      }
    }
    getAttribute(k) {
      const key = String(k);
      if (key === 'id') return this.id || null;
      if (key === 'class') return this.className || null;
      return this.attributes.has(key) ? this.attributes.get(key) : null;
    }
    removeAttribute(k) {
      const key = String(k);
      if (key === 'id') this.id = '';
      if (key === 'class') this.className = '';
      this.attributes.delete(key);
      for (const obs of moInstances) {
        if (obs.disconnected) continue;
        for (const item of obs._targets) {
          if (item.target === this && item.config.attributes) {
            if (!item.config.attributeFilter || item.config.attributeFilter.includes(key)) {
              obs._cb([{ type: 'attributes', target: this, attributeName: key }], obs);
            }
          }
        }
      }
    }
    matches(sel) { return matchesSelector(this, sel); }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (matchesSelector(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      const evt = {
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        stopImmediatePropagation() { this.propagationStopped = true; },
        ...ev,
        target: (ev && ev.target) || this
      };
      const chain = [];
      let cur = this;
      while (cur) {
        chain.push(cur);
        cur = cur.parentElement;
      }
      for (const fn of Array.from(docListeners.get(`${evt.type}:true`) || [])) {
        fn(evt);
        if (evt.propagationStopped) return evt;
      }
      for (const node of chain) {
        for (const fn of Array.from(node.listeners.get(evt.type) || [])) {
          fn(evt);
          if (evt.propagationStopped) return evt;
        }
      }
      for (const fn of Array.from(docListeners.get(`${evt.type}:false`) || [])) {
        fn(evt);
        if (evt.propagationStopped) return evt;
      }
      return evt;
    }
    focus() {
      activeElement = this;
      this.dispatchEvent({ type: 'focusin', target: this });
    }
    blur() {
      this.blurCount += 1;
      if (activeElement === this) activeElement = doc.body;
    }
    click() {
      this.dispatchEvent({ type: 'click', target: this });
    }
    getBoundingClientRect() {
      if (this._rect) return { ...this._rect };
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
  }

  const doc = {
    hidden: false,
    visibilityState: 'visible',
    documentElement: null,
    head: null,
    body: null,
    get activeElement() { return activeElement || doc.body; },
    set activeElement(el) { activeElement = el; },
    createElement(tag) { return new MockElement(tag); },
    getElementById(id) { return doc.documentElement.querySelector(`#${id}`); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn, opts) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const key = `${type}:${cap}`;
      if (!docListeners.has(key)) docListeners.set(key, new Set());
      docListeners.get(key).add(fn);
    },
    removeEventListener(type, fn, opts) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const key = `${type}:${cap}`;
      docListeners.get(key)?.delete(fn);
    },
    dispatchEvent(ev) {
      const evt = {
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        stopImmediatePropagation() { this.propagationStopped = true; },
        ...ev
      };
      for (const phase of [true, false]) {
        for (const fn of Array.from(docListeners.get(`${evt.type}:${phase}`) || [])) {
          fn(evt);
          if (evt.propagationStopped) return evt;
        }
      }
      return evt;
    }
  };

  doc.documentElement = new MockElement('html');
  doc.head = new MockElement('head');
  doc.body = new MockElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.documentElement.clientWidth = Number(opts.innerWidth || 1280);
  doc.documentElement.clientHeight = Number(opts.innerHeight || 860);

  const win = {
    innerWidth: Number(opts.innerWidth || 1280),
    innerHeight: Number(opts.innerHeight || 860),
    document: doc,
    localStorage,
    location: { pathname: `/c/${SESSION_A}`, search: '', href: `http://127.0.0.1/c/${SESSION_A}` },
    MutationObserver: MockMutationObserver,
    ResizeObserver: MockResizeObserver,
    getComputedStyle(el) {
      const st = (el && el.style) || {};
      return {
        display: st.display || 'block',
        visibility: st.visibility || 'visible',
        opacity: st.opacity || '1',
        overflowY: st.overflowY || 'visible',
        overflowX: st.overflowX || 'visible',
        direction: st.direction || 'ltr',
        position: st.position || 'static',
        zIndex: st.zIndex || 'auto',
        getPropertyValue: (k) => String(st[k] ?? '')
      };
    },
    addEventListener(type, fn, opts) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const key = `${type}:${cap}`;
      if (!winListeners.has(key)) winListeners.set(key, new Set());
      winListeners.get(key).add(fn);
    },
    removeEventListener(type, fn, opts) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const key = `${type}:${cap}`;
      winListeners.get(key)?.delete(fn);
    },
    dispatchEvent(ev) {
      const evt = ev || {};
      for (const phase of [true, false]) {
        for (const fn of Array.from(winListeners.get(`${evt.type}:${phase}`) || [])) fn(evt);
      }
    },
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    requestAnimationFrame,
    cancelAnimationFrame
  };
  doc.defaultView = win;

  const countListeners = (map, typeFilter = null) => {
    let total = 0;
    for (const [k, set] of map.entries()) {
      if (typeFilter && !k.startsWith(`${typeFilter}:`)) continue;
      total += set.size;
    }
    return total;
  };

  return {
    doc,
    win,
    localStorage,
    timers,
    rafQueue,
    moInstances,
    roInstances,
    now: () => nowMs,
    perfNow: () => nowMs,
    advanceBy,
    flushRafs,
    setTimeoutFn,
    clearTimeoutFn,
    requestAnimationFrame,
    cancelAnimationFrame,
    getDocListenerCount: (typeFilter = null) => countListeners(docListeners, typeFilter),
    getWinListenerCount: (typeFilter = null) => countListeners(winListeners, typeFilter)
  };
}

function mountBasicConversation(env, sessionId = SESSION_A) {
  const conv = env.doc.createElement('div');
  conv.setAttribute('data-testid', 'conversation-view');
  conv.setAttribute('data-cascade-id', sessionId);
  conv._rect = { left: 256, top: 40, right: 1200, bottom: 760, width: 944, height: 720 };

  const viewport = env.doc.createElement('div');
  viewport.setAttribute('data-testid', 'autoscroll-viewport');
  viewport.style.overflowY = 'auto';
  viewport.style.overflowX = 'auto';
  viewport.clientWidth = 800;
  viewport.clientHeight = 600;
  viewport.scrollWidth = 1000;
  viewport.scrollHeight = 1600;
  viewport._rect = { left: 256, top: 40, right: 1056, bottom: 640, width: 800, height: 600 };

  const msg = env.doc.createElement('div');
  msg.setAttribute('data-testid', 'user-message');
  msg.setAttribute('data-step-index', '0');
  msg.textContent = 'Audit verification message';
  msg._rect = { left: 320, top: 140, right: 780, bottom: 180, width: 460, height: 40 };

  viewport.appendChild(msg);
  conv.appendChild(viewport);
  env.doc.body.appendChild(conv);
  return { conv, viewport, msg };
}

function findBrowserExecutable() {
  const candidates = [
    process.env.AG_CM_TEST_BROWSER,
    process.env.AG_TEST_BROWSER_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  return candidates.find((p) => {
    try { return fs.existsSync(p); } catch { return false; }
  }) || null;
}

async function runBrowserAssertion(htmlContent) {
  const chromeBin = findBrowserExecutable();
  if (!chromeBin) return { skipped: true, reason: 'no_browser_binary' };

  let settled = false;
  let resolveReport;
  let rejectReport;
  const reportPromise = new Promise((res, rej) => {
    resolveReport = res;
    rejectReport = rej;
  });

  const server = http.createServer((req, res) => {
    const reqUrl = String(req.url || '/').split('?')[0];
    if (req.method === 'POST' && reqUrl === '/__report__') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        if (!settled) {
          settled = true;
          try {
            const parsed = JSON.parse(body || '{}');
            if (parsed.error) rejectReport(new Error(parsed.error));
            else resolveReport(parsed.result);
          } catch (err) {
            rejectReport(err);
          }
        }
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(htmlContent);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w53-pr584-e2e-'));
  let child = null;

  try {
    child = spawn(chromeBin, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1280,860',
      `http://127.0.0.1:${port}/`
    ], { stdio: 'ignore' });

    const timeout = new Promise((_, rej) => {
      const t = setTimeout(() => rej(new Error('Headless Chromium E2E timed out')), 15000);
      t.unref?.();
    });

    const result = await Promise.race([reportPromise, timeout]);
    return { skipped: false, result };
  } finally {
    if (child && !child.killed) {
      try { child.kill('SIGKILL'); } catch { }
    }
    await new Promise((resolve) => server.close(() => resolve()));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { }
  }
}

test('W53-01 (F-07): 全部 5 个触碰与新建文件词法级 0 普通注释硬断言且完整保留 URL 字面量', () => {
  for (const relPath of W53_PR584_TOUCHED_FILES) {
    const absPath = path.join(ROOT, relPath);
    const src = fs.readFileSync(absPath, 'utf8');
    const hits = scanOrdinaryCommentsLexical(src);
    assert.deepEqual(
      hits,
      [],
      `${relPath} 存在残留普通注释: ${hits.slice(0, 5).map((h) => `L${h.line}[${h.kind}] ${h.text}`).join(' | ')}`
    );
  }
  const starTestSrc = fs.readFileSync(path.join(ROOT, 'tests', 'meter-star-guide-overlap-and-safety.test.js'), 'utf8');
  assert.ok(starTestSrc.includes('http://127.0.0.1:'), '剥离注释不得误伤 http:// URL 字面量');
  assert.ok(starTestSrc.includes('blob:file:///'), '剥离注释不得误伤 blob:file:/// URL 字面量');
});

test('W53-02 (F-01): 非焦点态 Escape 静默收起星标引导但绝不阻断宿主事件传播，焦点位于气泡内时才拦截', async () => {
  const env = createAuditDomHarness();
  const { msg } = mountBasicConversation(env);
  let backendGuideSeenCalls = 0;

  const ctrl = cmdkMod.createCommandPaletteAndNavController({
    document: env.doc,
    window: env.win,
    storage: env.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    setTimeout: env.setTimeoutFn,
    clearTimeout: env.clearTimeoutFn,
    requestAnimationFrame: env.requestAnimationFrame,
    cancelAnimationFrame: env.cancelAnimationFrame,
    now: env.now,
    perfNow: env.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A }),
    bookmarksBackend: async (payload) => {
      if (payload.action === 'setGuideSeen') {
        backendGuideSeenCalls += 1;
        return { ok: true, bookmarks: [], guideSeen: true };
      }
      return { ok: true, bookmarks: [], guideSeen: false };
    }
  });

  ctrl.start();
  await ctrl.syncBookmarksFromBackend();
  ctrl.enhanceMessageStars();
  const star = msg.querySelector('.ag-msg-star');
  assert.ok(star);
  star._rect = { left: 500, top: 150, right: 522, bottom: 172, width: 22, height: 22 };
  ctrl.syncNavCapsuleGeometry();
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'));

  let hostDialogReceivedEscape = false;
  env.doc.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') hostDialogReceivedEscape = true;
  }, false);

  env.doc.activeElement = env.doc.body;
  const escEv = env.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: env.doc.body });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.doc.querySelector('[data-ag-star-guide="1"]'), null, '非焦点态按 Escape 应静默收起引导气泡');
  assert.equal(env.localStorage.getItem(cmdkMod.BOOKMARK_STAR_GUIDE_STORAGE_KEY), '1', '非焦点态按 Escape 应标记已读');
  assert.equal(escEv.defaultPrevented, false, '非焦点态绝不得调用 preventDefault');
  assert.equal(escEv.propagationStopped, false, '非焦点态绝不得调用 stopPropagation');
  assert.equal(hostDialogReceivedEscape, true, '宿主监听器必须完整收到 Escape 事件');
  assert.equal(backendGuideSeenCalls, 1);
  ctrl.dispose();

  const envDirect = createAuditDomHarness();
  const { msg: msgDirect } = mountBasicConversation(envDirect);
  const ctrlDirect = cmdkMod.createCommandPaletteAndNavController({
    document: envDirect.doc,
    window: envDirect.win,
    storage: envDirect.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    setTimeout: envDirect.setTimeoutFn,
    clearTimeout: envDirect.clearTimeoutFn,
    requestAnimationFrame: envDirect.requestAnimationFrame,
    cancelAnimationFrame: envDirect.cancelAnimationFrame,
    now: envDirect.now,
    perfNow: envDirect.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A })
  });
  ctrlDirect.start();
  ctrlDirect.enhanceMessageStars();
  const starD = msgDirect.querySelector('.ag-msg-star');
  starD._rect = { left: 500, top: 150, right: 522, bottom: 172, width: 22, height: 22 };
  ctrlDirect.syncNavCapsuleGeometry();

  let prevented = false;
  let stopped = false;
  const directRes = ctrlDirect.handleKeyDown({
    key: 'Escape',
    target: envDirect.doc.body,
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; }
  });
  assert.equal(directRes, true, '无其他快捷键匹配时 handleKeyDown 保持返回 true 兼容既有单测');
  assert.equal(prevented, false);
  assert.equal(stopped, false);
  ctrlDirect.dispose();

  const envFocus = createAuditDomHarness();
  const { msg: msgFocus } = mountBasicConversation(envFocus);
  const ctrlFocus = cmdkMod.createCommandPaletteAndNavController({
    document: envFocus.doc,
    window: envFocus.win,
    storage: envFocus.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    setTimeout: envFocus.setTimeoutFn,
    clearTimeout: envFocus.clearTimeoutFn,
    requestAnimationFrame: envFocus.requestAnimationFrame,
    cancelAnimationFrame: envFocus.cancelAnimationFrame,
    now: envFocus.now,
    perfNow: envFocus.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A })
  });
  ctrlFocus.start();
  ctrlFocus.enhanceMessageStars();
  const starF = msgFocus.querySelector('.ag-msg-star');
  starF._rect = { left: 500, top: 150, right: 522, bottom: 172, width: 22, height: 22 };
  ctrlFocus.syncNavCapsuleGeometry();

  const closeBtn = envFocus.doc.querySelector('.ag-star-guide-close');
  assert.ok(closeBtn);
  closeBtn.focus();
  let hostReceivedWhenFocused = false;
  envFocus.doc.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') hostReceivedWhenFocused = true;
  }, false);
  const focusedEsc = envFocus.doc.dispatchEvent({ type: 'keydown', key: 'Escape', target: closeBtn });
  assert.equal(focusedEsc.defaultPrevented, true, '焦点在气泡内部时应拦截 Escape');
  assert.equal(focusedEsc.propagationStopped, true, '焦点在气泡内部时应停止传播防误关宿主弹窗');
  assert.equal(hostReceivedWhenFocused, false);
  assert.equal(closeBtn.blurCount > 0, true, '气泡销毁前应主动 blur 内部焦点节点');
  ctrlFocus.dispose();
});

test('W53-03 (F-02): 真实鼠标点击输入框与拖动原生滚动条不误写 guideSeen，失焦冷却后正常恢复', () => {
  const env = createAuditDomHarness();
  const { conv, viewport, msg } = mountBasicConversation(env);

  const composer = env.doc.createElement('div');
  composer.className = 'agy-floating-composer-host';
  composer._rect = { left: 260, top: 680, right: 1180, bottom: 820, width: 920, height: 140 };
  const editable = env.doc.createElement('div');
  editable.setAttribute('contenteditable', 'true');
  editable.isContentEditable = true;
  composer.appendChild(editable);
  conv.appendChild(composer);

  const quoteBtn = env.doc.createElement('button');
  quoteBtn.textContent = 'Quote';
  conv.appendChild(quoteBtn);

  const ctrl = cmdkMod.createCommandPaletteAndNavController({
    document: env.doc,
    window: env.win,
    storage: env.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    setTimeout: env.setTimeoutFn,
    clearTimeout: env.clearTimeoutFn,
    requestAnimationFrame: env.requestAnimationFrame,
    cancelAnimationFrame: env.cancelAnimationFrame,
    now: env.now,
    perfNow: env.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A })
  });

  ctrl.start();
  ctrl.enhanceMessageStars();
  const star = msg.querySelector('.ag-msg-star');
  star._rect = { left: 500, top: 150, right: 522, bottom: 172, width: 22, height: 22 };
  ctrl.syncNavCapsuleGeometry();
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'));

  editable.dispatchEvent({ type: 'pointerdown', target: editable });
  editable.focus();
  assert.equal(env.doc.querySelector('[data-ag-star-guide="1"]'), null, '点击输入框应立即临时隐藏气泡');
  assert.equal(env.localStorage.getItem(cmdkMod.BOOKMARK_STAR_GUIDE_STORAGE_KEY), null, '点击输入框绝不得提前永久写死 guideSeen');

  env.doc.activeElement = env.doc.body;
  env.advanceBy(500);
  ctrl.syncNavCapsuleGeometry();
  assert.equal(env.doc.querySelector('[data-ag-star-guide="1"]'), null, '输入框冷却期内不得立刻复弹');

  env.advanceBy(1800);
  ctrl.syncNavCapsuleGeometry();
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'), '输入框失焦并度过冷却期后气泡应正常恢复展示');

  viewport.dispatchEvent({ type: 'pointerdown', target: viewport, offsetX: 806, offsetY: 120 });
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'), '点击垂直原生滚动条轨道不得永久误杀引导气泡');
  assert.equal(env.localStorage.getItem(cmdkMod.BOOKMARK_STAR_GUIDE_STORAGE_KEY), null);

  viewport.dispatchEvent({ type: 'pointerdown', target: viewport, offsetX: 200, offsetY: 608 });
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'), '点击水平原生滚动条轨道不得永久误杀引导气泡');
  assert.equal(env.localStorage.getItem(cmdkMod.BOOKMARK_STAR_GUIDE_STORAGE_KEY), null);

  quoteBtn.dispatchEvent({ type: 'pointerdown', target: quoteBtn });
  assert.equal(env.doc.querySelector('[data-ag-star-guide="1"]'), null, '点击外部非输入区普通按钮应立即关闭引导气泡');
  assert.equal(env.localStorage.getItem(cmdkMod.BOOKMARK_STAR_GUIDE_STORAGE_KEY), '1', '外部普通按钮点击后应标记已读');

  ctrl.dispose();
});

test('W53-04 (F-03): starGuideAutoDismissMs=0 与无气泡展示场景零空转定时器', () => {
  const envZero = createAuditDomHarness();
  const { msg } = mountBasicConversation(envZero);
  const ctrlZero = cmdkMod.createCommandPaletteAndNavController({
    document: envZero.doc,
    window: envZero.win,
    storage: envZero.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    starGuideAutoDismissMs: 0,
    setTimeout: envZero.setTimeoutFn,
    clearTimeout: envZero.clearTimeoutFn,
    requestAnimationFrame: envZero.requestAnimationFrame,
    cancelAnimationFrame: envZero.cancelAnimationFrame,
    now: envZero.now,
    perfNow: envZero.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A })
  });

  ctrlZero.start();
  envZero.advanceBy(300);
  ctrlZero.enhanceMessageStars();
  const star = msg.querySelector('.ag-msg-star');
  star._rect = { left: 500, top: 150, right: 522, bottom: 172, width: 22, height: 22 };
  ctrlZero.syncNavCapsuleGeometry();
  envZero.advanceBy(300);
  assert.ok(envZero.doc.querySelector('[data-ag-star-guide="1"]'));
  assert.equal(envZero.timers.size, 0, 'starGuideAutoDismissMs=0 时稳态不得残留任何定时器');
  ctrlZero.dispose();

  const envNoGuide = createAuditDomHarness();
  mountBasicConversation(envNoGuide);
  const ctrlNoGuide = cmdkMod.createCommandPaletteAndNavController({
    document: envNoGuide.doc,
    window: envNoGuide.win,
    storage: envNoGuide.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    setTimeout: envNoGuide.setTimeoutFn,
    clearTimeout: envNoGuide.clearTimeoutFn,
    requestAnimationFrame: envNoGuide.requestAnimationFrame,
    cancelAnimationFrame: envNoGuide.cancelAnimationFrame,
    now: envNoGuide.now,
    perfNow: envNoGuide.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A })
  });
  ctrlNoGuide.start();
  envNoGuide.advanceBy(300);
  ctrlNoGuide.syncNavCapsuleGeometry();
  envNoGuide.advanceBy(300);
  assert.equal(envNoGuide.doc.querySelector('[data-ag-star-guide="1"]'), null);
  assert.equal(envNoGuide.timers.size, 0, '未展示引导气泡时不得挂起任何空转自动消失定时器');
  ctrlNoGuide.dispose();
});

test('W53-05 (F-04): 真实 fs 下跨 clearAll、二次 clearAll、restoreBookmarks、add、toggle、replace 与 sync 持久守护 guideSeen', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'acv-w53-f04-'));
  t.after(async () => { await fsp.rm(root, { recursive: true, force: true }); });

  const stateRestore = path.join(root, 'clear-and-restore');
  bookmarksMod.dispatchSessionBookmarksAction(
    { action: 'add', bookmark: { cascadeId: SESSION_A, stepIndex: 1, preview: 'item-1', createdAt: 1000 }, guideSeen: true },
    { stateDir: stateRestore, nowMs: 1000 }
  );

  const firstClear = bookmarksMod.dispatchSessionBookmarksAction(
    { action: 'clearAll' },
    { stateDir: stateRestore, nowMs: 2000 }
  );
  assert.equal(firstClear.ok, true);
  assert.equal(firstClear.guideSeen, true);

  const secondClear = bookmarksMod.dispatchSessionBookmarksAction(
    { action: 'clearAll' },
    { stateDir: stateRestore, nowMs: 2500 }
  );
  assert.equal(secondClear.ok, true);
  assert.equal(secondClear.guideSeen, true, '二次 clearAll 绝不得用 false 覆写内存 guideSeen 水位');

  const listAfterDoubleClear = bookmarksMod.dispatchSessionBookmarksAction(
    { action: 'list' },
    { stateDir: stateRestore, nowMs: 2600 }
  );
  assert.equal(listAfterDoubleClear.guideSeen, true, '二次 clearAll 后 list 必须仍返回 guideSeen=true');

  const restored = bookmarksMod.dispatchSessionBookmarksAction(
    { action: 'restoreBookmarks', bookmarks: [{ cascadeId: SESSION_A, stepIndex: 1, preview: 'item-1', createdAt: 1000 }] },
    { stateDir: stateRestore, nowMs: 3000 }
  );
  assert.equal(restored.ok, true);
  assert.equal(restored.guideSeen, true);
  const restoredDisk = JSON.parse(await fsp.readFile(bookmarksMod.resolveBookmarksFilePath({ stateDir: stateRestore }), 'utf8'));
  assert.equal(restoredDisk.guideSeen, true, 'restoreBookmarks 重建磁盘文件必须保留 guideSeen=true');

  const stateAdd = path.join(root, 'clear-and-add');
  bookmarksMod.dispatchSessionBookmarksAction({ action: 'setGuideSeen', guideSeen: true }, { stateDir: stateAdd, nowMs: 1000 });
  bookmarksMod.dispatchSessionBookmarksAction({ action: 'clearAll' }, { stateDir: stateAdd, nowMs: 2000 });
  const addedAfterClear = bookmarksMod.dispatchSessionBookmarksAction(
    { action: 'add', bookmark: { cascadeId: SESSION_A, stepIndex: 2, preview: 'after-clear', createdAt: 3000 } },
    { stateDir: stateAdd, nowMs: 3000 }
  );
  assert.equal(addedAfterClear.ok, true);
  assert.equal(addedAfterClear.guideSeen, true);
  const addDisk = JSON.parse(await fsp.readFile(bookmarksMod.resolveBookmarksFilePath({ stateDir: stateAdd }), 'utf8'));
  assert.equal(addDisk.guideSeen, true, 'clearAll 后 add 重建磁盘文件即使未传 req.guideSeen 也必须继承 guideSeen=true');

  const stateToggleReplace = path.join(root, 'clear-and-toggle-replace');
  bookmarksMod.dispatchSessionBookmarksAction({ action: 'setGuideSeen', guideSeen: true }, { stateDir: stateToggleReplace, nowMs: 1000 });
  bookmarksMod.dispatchSessionBookmarksAction({ action: 'clearAll' }, { stateDir: stateToggleReplace, nowMs: 2000 });
  const toggled = bookmarksMod.dispatchSessionBookmarksAction(
    { action: 'toggle', bookmark: { cascadeId: SESSION_A, stepIndex: 3, preview: 'toggle-new', createdAt: 3000 } },
    { stateDir: stateToggleReplace, nowMs: 3000 }
  );
  assert.equal(toggled.ok, true);
  const toggleDisk = JSON.parse(await fsp.readFile(bookmarksMod.resolveBookmarksFilePath({ stateDir: stateToggleReplace }), 'utf8'));
  assert.equal(toggleDisk.guideSeen, true, 'clearAll 后 toggle 重建磁盘文件必须继承 guideSeen=true');

  bookmarksMod.dispatchSessionBookmarksAction({ action: 'clearAll' }, { stateDir: stateToggleReplace, nowMs: 4000 });
  const replaced = bookmarksMod.dispatchSessionBookmarksAction(
    { action: 'replace', bookmarks: [{ cascadeId: SESSION_B, stepIndex: 4, preview: 'replace-new', createdAt: 5000 }] },
    { stateDir: stateToggleReplace, nowMs: 5000 }
  );
  assert.equal(replaced.ok, true);
  const replaceDisk = JSON.parse(await fsp.readFile(bookmarksMod.resolveBookmarksFilePath({ stateDir: stateToggleReplace }), 'utf8'));
  assert.equal(replaceDisk.guideSeen, true, 'clearAll 后 replace 重建磁盘文件必须继承 guideSeen=true');

  const stateSync = path.join(root, 'clear-and-sync');
  bookmarksMod.dispatchSessionBookmarksAction({ action: 'setGuideSeen', guideSeen: true }, { stateDir: stateSync, nowMs: 1000 });
  bookmarksMod.dispatchSessionBookmarksAction({ action: 'clearAll' }, { stateDir: stateSync, nowMs: 2000 });
  const synced = bookmarksMod.dispatchSessionBookmarksAction(
    { action: 'sync', bookmarks: [{ cascadeId: SESSION_B, stepIndex: 5, preview: 'sync-new', createdAt: 3500 }] },
    { stateDir: stateSync, nowMs: 3500 }
  );
  assert.equal(synced.ok, true);
  assert.equal(synced.mergedAdded, 1);
  const syncDisk = JSON.parse(await fsp.readFile(bookmarksMod.resolveBookmarksFilePath({ stateDir: stateSync }), 'utf8'));
  assert.equal(syncDisk.guideSeen, true, 'clearAll 后 sync 重建磁盘文件必须继承 guideSeen=true');
});

test('W53-06 (F-05): 轻量省内存模式完整联动（外部 .ag-msg-star 零过渡、气泡轻量阴影、applyRootTheme 融合）与 getPerfStats.hasActiveRaf 计入新增 rAF', () => {
  const css = cmdkMod.buildCommandPaletteAndNavCss();
  assert.match(css, /:root\[data-ag-lite-mode="true"\] \.ag-msg-star,\s*body\[data-ag-lite-mode="true"\] \.ag-msg-star/);
  assert.match(css, /#ag-cmdk-nav-root\[data-ag-lite-mode="true"\] \.ag-star-guide-popover\s*\{\s*box-shadow:\s*var\(--ag-cp-popover-shadow/);

  const env = createAuditDomHarness();
  const { conv, viewport, msg } = mountBasicConversation(env);
  const composer = env.doc.createElement('div');
  composer.className = 'agy-floating-composer-host';
  composer._rect = { left: 260, top: 680, right: 1180, bottom: 820, width: 920, height: 140 };
  conv.appendChild(composer);

  env.doc.documentElement.setAttribute('data-panel-tone', 'light');
  env.doc.documentElement.setAttribute('data-ag-lite-mode', 'true');

  const ctrl = cmdkMod.createCommandPaletteAndNavController({
    document: env.doc,
    window: env.win,
    storage: env.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    setTimeout: env.setTimeoutFn,
    clearTimeout: env.clearTimeoutFn,
    requestAnimationFrame: env.requestAnimationFrame,
    cancelAnimationFrame: env.cancelAnimationFrame,
    now: env.now,
    perfNow: env.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A })
  });

  ctrl.start();
  const navRoot = env.doc.getElementById('ag-cmdk-nav-root');
  assert.ok(navRoot);
  assert.equal(env.doc.documentElement.getAttribute('data-ag-cp-theme'), 'light', 'applyRootTheme 融合后必须同步 html[data-ag-cp-theme]');
  assert.equal(navRoot.getAttribute('data-ag-lite-mode'), 'true', 'applyRootTheme 融合后必须同步 root[data-ag-lite-mode]');
  assert.equal(ctrl.getPerfStats().liteModeActive, true);

  env.doc.documentElement.removeAttribute('data-ag-lite-mode');
  assert.equal(navRoot.getAttribute('data-ag-lite-mode'), null);
  env.win.dispatchEvent({ type: 'ag:lite-mode-changed', detail: { enabled: true } });
  assert.equal(navRoot.getAttribute('data-ag-lite-mode'), 'true');
  env.win.dispatchEvent({ type: 'ag-lite-mode-change', detail: { enabled: false } });
  assert.equal(navRoot.getAttribute('data-ag-lite-mode'), null);

  ctrl.enhanceMessageStars();
  const star = msg.querySelector('.ag-msg-star');
  star._rect = { left: 500, top: 150, right: 522, bottom: 172, width: 22, height: 22 };
  ctrl.syncNavCapsuleGeometry();
  env.flushRafs();
  assert.equal(ctrl.getPerfStats().hasActiveRaf, false);

  viewport.dispatchEvent({ type: 'scroll', target: viewport });
  assert.equal(env.rafQueue.size, 1);
  assert.equal(ctrl.getPerfStats().hasActiveRaf, true, 'starGuideScrollRaf 排队时 hasActiveRaf 必须返回 true');
  env.flushRafs();
  assert.equal(ctrl.getPerfStats().hasActiveRaf, false);

  const guideRo = env.roInstances.find((ro) => !ro.disconnected && ro.targets.has(composer));
  assert.ok(guideRo);
  guideRo.trigger();
  assert.equal(env.rafQueue.size, 1);
  assert.equal(ctrl.getPerfStats().hasActiveRaf, true, 'starGuideComposerResizeRaf 排队时 hasActiveRaf 必须返回 true');
  env.flushRafs();
  assert.equal(ctrl.getPerfStats().hasActiveRaf, false);

  ctrl.dispose();
  assert.equal(env.doc.documentElement.getAttribute('data-ag-cp-theme'), null);
});

test('W53-07 (F-06): 键盘聚焦关闭按钮暂停 8s 自动消失倒计时、失焦宽限续计、销毁防焦点坠落且图标 aria-hidden=true', () => {
  const env = createAuditDomHarness();
  const { msg } = mountBasicConversation(env);

  const ctrl = cmdkMod.createCommandPaletteAndNavController({
    document: env.doc,
    window: env.win,
    storage: env.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    starGuideAutoDismissMs: 8000,
    setTimeout: env.setTimeoutFn,
    clearTimeout: env.clearTimeoutFn,
    requestAnimationFrame: env.requestAnimationFrame,
    cancelAnimationFrame: env.cancelAnimationFrame,
    now: env.now,
    perfNow: env.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A })
  });

  ctrl.start();
  env.advanceBy(300);
  ctrl.enhanceMessageStars();
  const star = msg.querySelector('.ag-msg-star');
  star._rect = { left: 500, top: 150, right: 522, bottom: 172, width: 22, height: 22 };
  ctrl.syncNavCapsuleGeometry();

  const pop = env.doc.querySelector('[data-ag-star-guide="1"]');
  const icon = env.doc.querySelector('.ag-star-guide-icon');
  const closeBtn = env.doc.querySelector('.ag-star-guide-close');
  assert.ok(pop && icon && closeBtn);
  assert.equal(icon.getAttribute('aria-hidden'), 'true', '装饰性星标图标必须设置 aria-hidden="true"');
  assert.equal(env.timers.size, 1);

  closeBtn.focus();
  assert.equal(env.timers.size, 0, '键盘聚焦气泡关闭按钮后必须立即暂停 8000ms 倒计时');

  env.advanceBy(15000);
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'), '键盘聚焦停留超 8s 时绝不得卸载焦点节点');
  assert.equal(env.localStorage.getItem(cmdkMod.BOOKMARK_STAR_GUIDE_STORAGE_KEY), null);

  pop.dispatchEvent({ type: 'focusout', target: closeBtn, relatedTarget: pop });
  assert.equal(env.timers.size, 0, '焦点在气泡内部移动不得重启自动消失倒计时');

  pop.dispatchEvent({ type: 'focusout', target: closeBtn, relatedTarget: env.doc.body });
  assert.equal(env.timers.size, 1, '焦点离开气泡后必须按宽限时间恢复倒计时');

  env.advanceBy(1500);
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'), '宽限期尚未耗尽时气泡保持可见');
  env.advanceBy(1200);
  assert.equal(env.doc.querySelector('[data-ag-star-guide="1"]'), null, '宽限期结束后应自动消失并标记已读');
  assert.equal(env.localStorage.getItem(cmdkMod.BOOKMARK_STAR_GUIDE_STORAGE_KEY), '1');
  ctrl.dispose();

  const envDestroy = createAuditDomHarness();
  const { msg: msgD } = mountBasicConversation(envDestroy);
  const ctrlDestroy = cmdkMod.createCommandPaletteAndNavController({
    document: envDestroy.doc,
    window: envDestroy.win,
    storage: envDestroy.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    starGuideAutoDismissMs: 8000,
    setTimeout: envDestroy.setTimeoutFn,
    clearTimeout: envDestroy.clearTimeoutFn,
    requestAnimationFrame: envDestroy.requestAnimationFrame,
    cancelAnimationFrame: envDestroy.cancelAnimationFrame,
    now: envDestroy.now,
    perfNow: envDestroy.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A })
  });
  ctrlDestroy.start();
  ctrlDestroy.enhanceMessageStars();
  const starD = msgD.querySelector('.ag-msg-star');
  starD._rect = { left: 500, top: 150, right: 522, bottom: 172, width: 22, height: 22 };
  ctrlDestroy.syncNavCapsuleGeometry();
  const closeBtnD = envDestroy.doc.querySelector('.ag-star-guide-close');
  closeBtnD.focus();
  ctrlDestroy.dispose();
  assert.equal(closeBtnD.blurCount > 0, true, '销毁气泡时若焦点在其内部必须先 blur 避免焦点坠落异常');
  assert.equal(envDestroy.doc.activeElement, envDestroy.doc.body);
});

test('W53-08 (F-08): 局部浅色容器排除深色类选择器、消息角色/步骤守卫与真实浏览器计算样式校验', async (t) => {
  const css = cmdkMod.buildCommandPaletteAndNavCss();
  assert.match(css, /html:not\(\[data-ag-cp-theme="dark"\]\) \[data-panel-tone="light"\]:not\(\.dark\):not\(\.dark-theme\) \.ag-msg-star\s*\{/);
  assert.match(css, /html:not\(\[data-ag-cp-theme="dark"\]\) \[data-panel-tone="light"\]:not\(\.dark\):not\(\.dark-theme\) \.ag-msg-star:hover\s*\{/);
  assert.match(css, /html:not\(\[data-ag-cp-theme="dark"\]\) \[data-panel-tone="light"\]:not\(\.dark\):not\(\.dark-theme\) \.ag-msg-star\.is-active\s*\{/);

  const env = createAuditDomHarness();
  const { conv, msg } = mountBasicConversation(env);

  const roleMsg = env.doc.createElement('div');
  roleMsg.setAttribute('data-ag-message-role', 'assistant');
  const histAttByRole = env.doc.createElement('div');
  histAttByRole.setAttribute('data-attachment-id', 'att-role-guard');
  roleMsg.appendChild(histAttByRole);
  conv.appendChild(roleMsg);

  const stepMsg = env.doc.createElement('div');
  stepMsg.setAttribute('data-ag-step-index', '3');
  const histAttByStep = env.doc.createElement('div');
  histAttByStep.setAttribute('data-attachment-id', 'att-step-guard');
  stepMsg.appendChild(histAttByStep);
  conv.appendChild(stepMsg);

  const ctrl = cmdkMod.createCommandPaletteAndNavController({
    document: env.doc,
    window: env.win,
    storage: env.localStorage,
    lang: 'zh-CN',
    observeChatDom: false,
    observeLayout: false,
    setTimeout: env.setTimeoutFn,
    clearTimeout: env.clearTimeoutFn,
    requestAnimationFrame: env.requestAnimationFrame,
    cancelAnimationFrame: env.cancelAnimationFrame,
    now: env.now,
    perfNow: env.perfNow,
    getCurrentSession: () => ({ cascadeId: SESSION_A })
  });
  ctrl.start();
  ctrl.enhanceMessageStars();
  const star = msg.querySelector('.ag-msg-star');
  star._rect = { left: 500, top: 150, right: 522, bottom: 172, width: 22, height: 22 };
  ctrl.syncNavCapsuleGeometry();
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'));

  ctrl.handleKeyDown({ key: 'a', target: histAttByRole });
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'), '带 data-ag-message-role 祖先的历史附件不得被误判为 composer');

  ctrl.handleKeyDown({ key: 'b', target: histAttByStep });
  assert.ok(env.doc.querySelector('[data-ag-star-guide="1"]'), '带 data-ag-step-index 祖先的历史附件不得被误判为 composer');
  ctrl.dispose();

  const html = `<!doctype html>
<html data-ag-cp-theme="system">
<head>
  <meta charset="utf-8">
  <style>${css}</style>
</head>
<body>
  <div id="mixed-dark" data-panel-tone="light" class="dark">
    <button id="star-in-mixed-dark" class="ag-msg-star" type="button">★</button>
  </div>
  <div id="ag-cmdk-nav-root" class="ag-cp-nav-root" data-ag-cp-theme="dark">
    <div id="guide-pop" class="ag-star-guide-popover">tip</div>
  </div>
  <script>
    (async () => {
      try {
        const starEl = document.getElementById('star-in-mixed-dark');
        const popEl = document.getElementById('guide-pop');
        const rootEl = document.getElementById('ag-cmdk-nav-root');
        const starColorBeforeLite = getComputedStyle(starEl).color;
        document.documentElement.setAttribute('data-ag-lite-mode', 'true');
        rootEl.setAttribute('data-ag-lite-mode', 'true');
        const starTransitionInLite = getComputedStyle(starEl).transitionDuration;
        const popBackdropInLite = getComputedStyle(popEl).backdropFilter;
        const popShadowInLite = getComputedStyle(popEl).boxShadow;
        await fetch('/__report__', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            result: {
              starColorBeforeLite,
              starTransitionInLite,
              popBackdropInLite,
              popShadowInLite
            }
          })
        });
      } catch (err) {
        await fetch('/__report__', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ error: String(err && err.stack || err) })
        });
      }
    })();
  </script>
</body>
</html>`;

  const browserRes = await runBrowserAssertion(html);
  if (browserRes.skipped) {
    t.skip('No local Chromium/Edge executable available');
    return;
  }
  const r = browserRes.result;
  assert.notEqual(r.starColorBeforeLite, 'rgba(71, 85, 105, 0.72)', '带 .dark 类的容器不得误命中局部浅色星标配色');
  assert.equal(r.starTransitionInLite, '0s', '轻量模式下外部 .ag-msg-star 过渡时长必须归零');
  assert.equal(r.popBackdropInLite, 'none', '轻量模式下引导气泡必须卸载 backdrop-filter');
  assert.ok(!r.popShadowInLite.includes('48px') && !r.popShadowInLite.includes('28px'), '轻量模式下引导气泡应采用轻量阴影而非大面板阴影');
});
