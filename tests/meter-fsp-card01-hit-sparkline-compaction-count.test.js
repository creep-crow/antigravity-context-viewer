'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const FSP_SRC = fs.readFileSync(
  path.join(ROOT, 'src', 'renderer', 'full-session-panel.js'),
  'utf8'
);

function createMockCanvasCtx() {
  return {
    save() {},
    restore() {},
    setTransform() {},
    scale() {},
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    rect() {},
    roundRect() {},
    fill() {},
    stroke() {},
    clip() {},
    drawImage() {},
    fillText() {},
    setLineDash() {},
    measureText(txt) {
      return { width: String(txt || '').length * 6 };
    },
    createLinearGradient() {
      return { addColorStop() {} };
    }
  };
}

function createMiniDom(lang = 'en') {
  function makeClassList(el) {
    const set = new Set();
    return {
      add(...cls) {
        cls.filter(Boolean).forEach((c) => set.add(c));
        el._syncClassFromSet();
      },
      remove(...cls) {
        cls.filter(Boolean).forEach((c) => set.delete(c));
        el._syncClassFromSet();
      },
      toggle(c, force) {
        const on = force === undefined ? !set.has(c) : Boolean(force);
        if (on) set.add(c);
        else set.delete(c);
        el._syncClassFromSet();
        return on;
      },
      contains(c) {
        return set.has(c);
      },
      _set: set
    };
  }

  function matchSingleSelector(el, sel) {
    const s = String(sel || '').trim();
    if (!s || !el || el.nodeType !== 1) return false;
    if (s === '*') return true;
    const parts = s.split(/(?=[.#\[])/);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith('.')) {
        if (!el.classList.contains(part.slice(1))) return false;
      } else if (part.startsWith('#')) {
        if (el.id !== part.slice(1)) return false;
      } else if (part.startsWith('[')) {
        const m = part.match(/^\[([^=\]]+)(?:(\^|\$|\*)?=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]$/);
        if (!m) return false;
        const attrName = m[1];
        const op = m[2] || '';
        const expected = m[3] ?? m[4] ?? m[5];
        if (!el.hasAttribute(attrName)) return false;
        if (expected !== undefined) {
          const actual = String(el.getAttribute(attrName) || '');
          if (op === '^') {
            if (!actual.startsWith(expected)) return false;
          } else if (op === '$') {
            if (!actual.endsWith(expected)) return false;
          } else if (op === '*') {
            if (!actual.includes(expected)) return false;
          } else if (actual !== expected) {
            return false;
          }
        }
      } else if (el.tagName.toLowerCase() !== part.toLowerCase()) {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selector) {
    const groups = String(selector || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const group of groups) {
      const tokens = group.split(/\s+/).filter(Boolean);
      if (!tokens.length) continue;
      if (!matchSingleSelector(el, tokens[tokens.length - 1])) continue;
      let cur = el.parentElement;
      let ti = tokens.length - 2;
      while (ti >= 0 && cur) {
        if (matchSingleSelector(cur, tokens[ti])) ti -= 1;
        cur = cur.parentElement;
      }
      if (ti < 0) return true;
    }
    return false;
  }

  function parseHtmlInto(parent, html) {
    parent.children.forEach((ch) => {
      ch.parentNode = null;
      ch.parentElement = null;
    });
    parent.children.length = 0;
    parent._text = '';
    const str = String(html || '');
    const stack = [parent];
    const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
    const voidTags = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'col']);
    let m;
    while ((m = tokenRe.exec(str)) !== null) {
      if (m[4] != null) {
        const cur = stack[stack.length - 1];
        if (cur) cur._text = (cur._text || '') + m[4];
        continue;
      }
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      if (isClose) {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName.toLowerCase() === tag) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = createElement(tag);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const k = am[1];
        if (!k || k === '/') continue;
        const v = am[2] != null ? am[2] : am[3] != null ? am[3] : am[4] != null ? am[4] : '';
        el.setAttribute(k, v);
      }
      const cur = stack[stack.length - 1];
      cur.appendChild(el);
      if (!voidTags.has(tag) && !attrStr.trim().endsWith('/')) {
        stack.push(el);
      }
    }
  }

  function collectText(el) {
    let out = el._text || '';
    for (const ch of el.children) out += collectText(ch);
    return out;
  }

  function createElement(tagName) {
    const attrs = new Map();
    const listeners = new Map();
    const styleProps = new Map();
    const style = new Proxy(
      {
        setProperty(k, v) {
          styleProps.set(k, String(v));
        },
        getPropertyValue(k) {
          return styleProps.get(k) || '';
        },
        removeProperty(k) {
          styleProps.delete(k);
        }
      },
      {
        get(target, prop) {
          if (prop in target) return target[prop];
          return styleProps.get(String(prop)) || '';
        },
        set(target, prop, value) {
          styleProps.set(String(prop), String(value));
          return true;
        }
      }
    );

    const el = {
      nodeType: 1,
      tagName: String(tagName || 'div').toUpperCase(),
      id: '',
      children: [],
      parentNode: null,
      parentElement: null,
      style,
      dataset: {},
      _text: '',
      _html: '',
      _rect: { left: 0, top: 0, width: 920, height: 420, right: 920, bottom: 420 },
      get clientWidth() {
        return this._rect.width;
      },
      get clientHeight() {
        return this._rect.height;
      },
      _syncClassFromSet() {
        const val = Array.from(this.classList._set).join(' ');
        if (val) attrs.set('class', val);
        else attrs.delete('class');
      },
      get className() {
        return attrs.get('class') || '';
      },
      set className(val) {
        this.classList._set.clear();
        String(val || '')
          .split(/\s+/)
          .filter(Boolean)
          .forEach((c) => this.classList._set.add(c));
        this._syncClassFromSet();
      },
      get innerHTML() {
        return this._html;
      },
      set innerHTML(val) {
        this._html = String(val || '');
        parseHtmlInto(this, this._html);
      },
      get textContent() {
        return collectText(this);
      },
      set textContent(val) {
        this.children.forEach((ch) => {
          ch.parentNode = null;
          ch.parentElement = null;
        });
        this.children.length = 0;
        this._text = String(val ?? '');
        this._html = this._text;
      },
      setAttribute(name, val) {
        const n = String(name);
        const v = String(val ?? '');
        attrs.set(n, v);
        if (n === 'id') this.id = v;
        if (n === 'class') this.className = v;
        if (n === 'style') {
          v.split(';').forEach((decl) => {
            const idx = decl.indexOf(':');
            if (idx > 0) {
              styleProps.set(decl.slice(0, idx).trim(), decl.slice(idx + 1).trim());
            }
          });
        }
        if (n.startsWith('data-')) {
          const camel = n.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[camel] = v;
        }
      },
      getAttribute(name) {
        return attrs.has(String(name)) ? attrs.get(String(name)) : null;
      },
      hasAttribute(name) {
        return attrs.has(String(name));
      },
      removeAttribute(name) {
        const n = String(name);
        attrs.delete(n);
        if (n.startsWith('data-')) {
          const camel = n.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          delete this.dataset[camel];
        }
      },
      appendChild(child) {
        if (!child) return child;
        if (child.parentNode && Array.isArray(child.parentNode.children)) {
          const idx = child.parentNode.children.indexOf(child);
          if (idx >= 0) child.parentNode.children.splice(idx, 1);
        }
        child.parentNode = this;
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      remove() {
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
        }
        this.parentNode = null;
        this.parentElement = null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        if (listeners.has(type)) listeners.get(type).delete(fn);
      },
      dispatchEvent(ev) {
        const eventObj = {
          target: this,
          currentTarget: this,
          preventDefault() {},
          stopPropagation() {},
          ...ev
        };
        let cur = this;
        while (cur) {
          const set = cur._listeners && cur._listeners.get(eventObj.type);
          if (set) {
            eventObj.currentTarget = cur;
            for (const fn of Array.from(set)) fn(eventObj);
          }
          cur = cur.parentElement;
        }
        return true;
      },
      _listeners: listeners,
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const res = [];
        const walk = (node) => {
          for (const ch of node.children) {
            if (matchesSelector(ch, sel)) res.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return res;
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      getBoundingClientRect() {
        return { ...this._rect };
      },
      getContext() {
        return createMockCanvasCtx();
      }
    };
    el.classList = makeClassList(el);
    return el;
  }

  const documentElement = createElement('html');
  documentElement.lang = lang;
  const body = createElement('body');
  documentElement.appendChild(body);

  const document = {
    documentElement,
    body,
    hidden: false,
    createElement,
    querySelector: (sel) => documentElement.querySelector(sel),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {}
  };

  const sandbox = {
    console,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakMap,
    JSON,
    RegExp,
    Error,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    document,
    currentPanelLanguage: lang,
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({
      getPropertyValue: () => ''
    }),
    localStorage: {
      getItem: () => null,
      setItem() {},
      removeItem() {}
    },
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {}
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return { sandbox, document };
}

function loadPackA(source, filename, lang = 'en') {
  const env = createMiniDom(lang);
  env.sandbox.__AG_T_FOR_LANG__ = require('../src/renderer/i18n').tForLang;
  vm.runInContext(source, env.sandbox, { filename });
  const packA = env.sandbox.__AGProtoPackA;
  assert.ok(packA, `${filename} must register __AGProtoPackA`);
  return { env, packA };
}

function probeHitSparklineAt(cardHost, pointIndex, totalPoints) {
  const hitCell = cardHost.querySelector('.cell[data-k="hit"]');
  assert.ok(hitCell, 'Card 01 must render .cell[data-k="hit"]');
  const r = hitCell.getBoundingClientRect();
  const denom = Math.max(1, totalPoints - 1);
  const clientX = r.left + 10 + (pointIndex / denom) * Math.max(1, r.width - 20);
  hitCell.dispatchEvent({ type: 'pointermove', clientX, clientY: r.top + 20 });
  const subEl = hitCell.querySelector('[data-sub]');
  assert.ok(subEl, 'hit cell must contain [data-sub]');
  return subEl.textContent;
}

for (const [label, source, filename] of [
  ['full-session-panel.js', FSP_SRC, 'full-session-panel.js']
]) {
  test(`Card 01 (${label}): hit sparkline includes cache writes and handles zero-input without defaulting to 100%`, () => {
    const { env, packA } = loadPackA(source, filename, 'en');

    // 1. Pure cache-write call: cache=0, fresh=0, wr=120000 -> 0.0%
    const pureWriteHost = env.document.createElement('div');
    env.document.body.appendChild(pureWriteHost);
    const pureWriteCard = packA.mountCard01(
      pureWriteHost,
      {
        contextBudget: 200000,
        calls: [
          {
            n: 1,
            cacheReadTokens: 0,
            freshInputTokens: 0,
            cacheWriteTokens: 120000,
            outputTokens: 500
          }
        ]
      },
      { width: 920, height: 420, lang: 'en', disableResizeObserver: true }
    );
    const pureHitCell = pureWriteHost.querySelector('.cell[data-k="hit"]');
    assert.ok(pureHitCell.querySelector('.v').textContent.includes('0.0%'));
    assert.equal(pureHitCell.querySelector('.cl i').style.getPropertyValue('--tone'), 'var(--lv4)');
    const pureD3 = pureHitCell.querySelector('.d3').textContent;
    assert.ok(pureD3.includes('Read 0'), `expected Read 0 in d3, got: ${pureD3}`);
    assert.ok(pureD3.includes('Write 120.0K'), `expected Write 120.0K in d3, got: ${pureD3}`);
    assert.ok(pureD3.includes('Fresh 0'), `expected Fresh 0 in d3, got: ${pureD3}`);
    const pureProbe = probeHitSparklineAt(pureWriteHost, 0, 1);
    assert.ok(
      pureProbe.includes('0.0%'),
      `pure cache-write sparkline probe must be 0.0%, got: ${pureProbe}`
    );
    assert.ok(
      !pureProbe.includes('100.0%'),
      `pure cache-write sparkline probe must not default to 100.0%: ${pureProbe}`
    );
    pureWriteCard.destroy();

    // 2. Mixed cache-read + fresh + cache-write call: cache=50000, fresh=10000, wr=40000 -> 50.0%
    const mixedHost = env.document.createElement('div');
    env.document.body.appendChild(mixedHost);
    const mixedCard = packA.mountCard01(
      mixedHost,
      {
        contextBudget: 200000,
        calls: [
          {
            n: 1,
            cacheReadTokens: 50000,
            freshInputTokens: 10000,
            cacheWriteTokens: 40000,
            outputTokens: 400
          }
        ]
      },
      { width: 920, height: 420, lang: 'en', disableResizeObserver: true }
    );
    const mixedHitCell = mixedHost.querySelector('.cell[data-k="hit"]');
    assert.ok(mixedHitCell.querySelector('.v').textContent.includes('50.0%'));
    const mixedD3 = mixedHitCell.querySelector('.d3').textContent;
    assert.equal(mixedD3, 'Read 50.0K / Write 40.0K / Fresh 10.0K');
    const mixedProbe = probeHitSparklineAt(mixedHost, 0, 1);
    assert.ok(
      mixedProbe.includes('50.0%'),
      `mixed call sparkline probe must be 50.0%, got: ${mixedProbe}`
    );
    assert.ok(
      !mixedProbe.includes('83.3%'),
      `mixed call sparkline probe must not omit wr (83.3%): ${mixedProbe}`
    );
    mixedCard.destroy();

    // 3. Zero-input call: cache=0, fresh=0, wr=0 -> 0.0% (no 100% or NaN) and compact d3
    const zeroHost = env.document.createElement('div');
    env.document.body.appendChild(zeroHost);
    const zeroCard = packA.mountCard01(
      zeroHost,
      {
        contextBudget: 200000,
        calls: [
          {
            n: 1,
            cacheReadTokens: 0,
            freshInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 100
          }
        ]
      },
      { width: 920, height: 420, lang: 'en', disableResizeObserver: true }
    );
    const zeroHitCell = zeroHost.querySelector('.cell[data-k="hit"]');
    assert.ok(zeroHitCell.querySelector('.v').textContent.includes('0.0%'));
    const zeroD3 = zeroHitCell.querySelector('.d3').textContent;
    assert.equal(zeroD3, 'Read 0 / Fresh 0');
    const zeroProbe = probeHitSparklineAt(zeroHost, 0, 1);
    assert.ok(
      zeroProbe.includes('0.0%'),
      `zero-input sparkline probe must be 0.0%, got: ${zeroProbe}`
    );
    assert.ok(
      !zeroProbe.includes('100.0%') && !zeroProbe.includes('NaN'),
      `zero-input probe must not be 100% or NaN: ${zeroProbe}`
    );
    zeroCard.destroy();

    // 4. Multi-call sparkline series: verify every point independently
    const multiHost = env.document.createElement('div');
    env.document.body.appendChild(multiHost);
    const multiCalls = [
      {
        n: 1,
        cacheReadTokens: 0,
        freshInputTokens: 0,
        cacheWriteTokens: 120000,
        outputTokens: 200
      },
      {
        n: 2,
        cacheReadTokens: 50000,
        freshInputTokens: 10000,
        cacheWriteTokens: 40000,
        outputTokens: 200
      },
      { n: 3, cacheReadTokens: 0, freshInputTokens: 0, cacheWriteTokens: 0, outputTokens: 200 },
      {
        n: 4,
        cacheReadTokens: 90000,
        freshInputTokens: 10000,
        cacheWriteTokens: 0,
        outputTokens: 200
      }
    ];
    const multiCard = packA.mountCard01(
      multiHost,
      { contextBudget: 200000, calls: multiCalls },
      { width: 920, height: 420, lang: 'en', disableResizeObserver: true }
    );
    assert.ok(probeHitSparklineAt(multiHost, 0, 4).includes('R1 · 0.0%'));
    assert.ok(probeHitSparklineAt(multiHost, 1, 4).includes('R2 · 50.0%'));
    assert.ok(probeHitSparklineAt(multiHost, 2, 4).includes('R3 · 0.0%'));
    assert.ok(probeHitSparklineAt(multiHost, 3, 4).includes('R4 · 90.0%'));
    multiCard.destroy();
  });

  test(`Card 01 (${label}): normalizeLiveData increments cmpSeen across multi-compaction sessions and renders count`, () => {
    const calls = [
      {
        n: 1,
        contextTokens: 100000,
        cacheReadTokens: 80000,
        freshInputTokens: 20000,
        isCompaction: false
      },
      {
        n: 2,
        contextTokens: 60000,
        cacheReadTokens: 50000,
        freshInputTokens: 10000,
        isCompaction: true
      },
      {
        n: 3,
        contextTokens: 120000,
        cacheReadTokens: 100000,
        freshInputTokens: 20000,
        isCompaction: false
      },
      {
        n: 4,
        contextTokens: 70000,
        cacheReadTokens: 60000,
        freshInputTokens: 10000,
        compactedFrom: 120000
      },
      {
        n: 5,
        contextTokens: 130000,
        cacheReadTokens: 110000,
        freshInputTokens: 20000,
        isCompaction: false
      },
      { n: 6, contextTokens: 80000, cacheReadTokens: 70000, freshInputTokens: 10000, comp: true },
      {
        n: 7,
        contextTokens: 95000,
        cacheReadTokens: 85000,
        freshInputTokens: 10000,
        isCompaction: false
      }
    ];

    const { env: envZh, packA: packZh } = loadPackA(source, filename, 'zh-CN');
    const norm = packZh.normalizeLiveData({ contextBudget: 200000, calls });
    assert.deepEqual(
      norm.calls.map((c) => c.cmp),
      [0, 1, 1, 2, 2, 3, 3],
      'c.cmp must accumulate across every compaction instead of capping at 1'
    );

    const zhHost = envZh.document.createElement('div');
    envZh.document.body.appendChild(zhHost);
    const zhCard = packZh.mountCard01(
      zhHost,
      { contextBudget: 200000, calls },
      { width: 920, height: 420, lang: 'zh-CN', disableResizeObserver: true }
    );
    const zhGapSub = zhHost.querySelector('.cell[data-k="gap"] [data-sub]').textContent;
    assert.ok(
      zhGapSub.includes('3'),
      `zh-CN Compacted subtitle must show 3 compactions, got: ${zhGapSub}`
    );
    zhCard.destroy();

    const { env: envEn, packA: packEn } = loadPackA(source, filename, 'en');
    const enHost = envEn.document.createElement('div');
    envEn.document.body.appendChild(enHost);
    const enCard = packEn.mountCard01(
      enHost,
      { contextBudget: 200000, calls },
      { width: 920, height: 420, lang: 'en', disableResizeObserver: true }
    );
    const enGapSub = enHost.querySelector('.cell[data-k="gap"] [data-sub]').textContent;
    assert.ok(
      enGapSub.includes('3'),
      `en Compacted subtitle must show 3 compactions, got: ${enGapSub}`
    );
    enCard.destroy();
  });

  test(`Card 01 (${label}): hit d3 subtitle localizes cache-write label in zh-CN`, () => {
    const { env, packA } = loadPackA(source, filename, 'zh-CN');
    const host = env.document.createElement('div');
    env.document.body.appendChild(host);
    const card = packA.mountCard01(
      host,
      {
        contextBudget: 200000,
        calls: [
          {
            n: 1,
            cacheReadTokens: 50000,
            freshInputTokens: 10000,
            cacheWriteTokens: 40000,
            outputTokens: 300
          }
        ]
      },
      { width: 920, height: 420, lang: 'zh-CN', disableResizeObserver: true }
    );
    const d3 = host.querySelector('.cell[data-k="hit"] .d3').textContent;
    assert.equal(d3, '读 50.0K / 写 40.0K / 新 10.0K');
    card.destroy();
  });
}

test('Panel language packs cover Card 12 empty states and the quota pool mismatch hint', () => {
  const { PANEL_I18N, PANEL_LANGUAGES } = require('../src/renderer/i18n');
  const keys = [
    'c12.emptySamples', 'c12.emptyFields', 'c12.emptyAtt', 'c12.emptyReq',
    'c12.drawer.reqEmptyTitle', 'c12.drawer.reqEmpty', 'c12.drawer.rangeReqsEmpty',
    'c12.drawer.rangeStepsEmpty', 'taskQuota.poolMismatchHint'
  ];
  for (const { code } of PANEL_LANGUAGES) {
    const builtin = ['en', 'zh-CN', 'zh-TW'].includes(code);
    const bundle = builtin ? null : require('../src/renderer/locales/' + code + '.json');
    for (const key of keys) {
      const label = builtin ? PANEL_I18N[key]?.[code] : bundle[key];
      assert.ok(label?.trim() && label !== key, code + ' / ' + key);
    }
  }
});
