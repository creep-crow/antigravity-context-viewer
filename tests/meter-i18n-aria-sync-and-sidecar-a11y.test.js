'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE_HTML = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'template.html'), 'utf8');
const I18N_SRC = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'i18n.js'), 'utf8');
const SIDECAR_HTML = fs.readFileSync(path.join(ROOT, 'sidecars', 'panel', 'sidecar-ui.html'), 'utf8');
const SIDECAR_CSS = fs.readFileSync(path.join(ROOT, 'sidecars', 'panel', 'sidecar-ui.css'), 'utf8');
const SIDECAR_JS = fs.readFileSync(path.join(ROOT, 'sidecars', 'panel', 'sidecar-ui.js'), 'utf8');

function loadI18nHarness() {
  const localesDir = path.join(ROOT, 'src', 'renderer', 'locales');
  const bundles = {};
  for (const f of fs.readdirSync(localesDir).filter((n) => n.endsWith('.json')).sort()) {
    bundles[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(localesDir, f), 'utf8'));
  }
  const ctx = vm.createContext({
    console, Intl, URL, Date, Math, JSON, Object, Array, Map, Set, WeakMap, WeakRef, RegExp, String, Number, Boolean
  });
  ctx.globalThis = ctx;
  ctx.window = ctx;
  const code = I18N_SRC.replace('/* @INSERT_PANEL_LOCALES */ {}', () => JSON.stringify(bundles))
    + '\nglobalThis.__exports = { applyStaticPanelTranslations, setPanelLanguage: (l) => { currentPanelLanguage = normalizePanelLanguage(l); }, t };';
  vm.runInContext(code, ctx);
  return ctx.__exports;
}

function parseSimpleElements(html, tagName) {
  const re = new RegExp(`<${tagName}\\b([^>]*)>`, 'gi');
  const nodes = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    const rawAttrs = m[1] || '';
    const attrs = new Map();
    for (const am of rawAttrs.matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) {
      attrs.set(am[1].toLowerCase(), am[2] !== undefined ? am[2] : '');
    }
    const cls = (attrs.get('class') || '').split(/\s+/).filter(Boolean);
    nodes.push({
      tagName: tagName.toUpperCase(),
      id: attrs.get('id') || '',
      classList: new Set(cls),
      attrs,
      isConnected: true,
      getAttribute(k) {
        const key = String(k).toLowerCase();
        return attrs.has(key) ? attrs.get(key) : null;
      },
      setAttribute(k, v) {
        attrs.set(String(k).toLowerCase(), String(v));
      },
      hasAttribute(k) {
        return attrs.has(String(k).toLowerCase());
      }
    });
  }
  return nodes;
}

function makeMockRoot(nodes, { realDom = false } = {}) {
  const matchSelector = (node, sel) => {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
    return parts.some((part) => {
      const m = part.match(/^\[([a-zA-Z0-9_-]+)\]$/);
      if (m) return node.hasAttribute(m[1]);
      return false;
    });
  };
  const root = {
    isConnected: true,
    querySelectorAll(sel) {
      return nodes.filter((n) => matchSelector(n, sel));
    }
  };
  if (realDom) {
    root.nodeType = 1;
    root.childElementCount = nodes.length;
    root.childNodes = nodes;
  }
  return root;
}

test('Requirement 1-4: template.html exposes accessible names on all 35 targeted buttons and labels on all 7 visible inputs', () => {
  const { applyStaticPanelTranslations, setPanelLanguage } = loadI18nHarness();
  const buttons = parseSimpleElements(TEMPLATE_HTML, 'button');
  const inputs = parseSimpleElements(TEMPLATE_HTML, 'input');
  const labels = parseSimpleElements(TEMPLATE_HTML, 'label');

  const swatchBtns = buttons.filter((b) => b.classList.has('color-swatch-btn'));
  const legBtns = buttons.filter((b) => b.classList.has('heat-leg-swatch'));
  const navIds = new Set(['btn-model-win-prev', 'btn-model-win-next', 'h-page-prev', 'h-page-next']);
  const navBtns = buttons.filter((b) => b.classList.has('heat-nav-btn') && navIds.has(b.id));
  const presetBtns = buttons.filter((b) => b.classList.has('cp-preset-dot'));

  assert.equal(swatchBtns.length, 19, 'expected 19 .color-swatch-btn controls');
  assert.equal(legBtns.length, 5, 'expected 5 .heat-leg-swatch controls');
  assert.equal(navBtns.length, 4, 'expected 4 .heat-nav-btn controls');
  assert.equal(presetBtns.length, 7, 'expected 7 .cp-preset-dot controls');

  const allNodes = [...buttons, ...inputs];
  for (const useRealDom of [false, true]) {
    const root = makeMockRoot(allNodes, { realDom: useRealDom });
    for (const lang of ['zh-CN', 'en', 'ja']) {
      setPanelLanguage(lang);
      applyStaticPanelTranslations(root);

      for (const btn of [...swatchBtns, ...legBtns]) {
        const aria = (btn.getAttribute('aria-label') || '').trim();
        const colorLbl = (btn.getAttribute('data-color-label') || '').trim();
        assert.ok(aria.length > 0, `${btn.id} missing aria-label in ${lang} (realDom=${useRealDom})`);
        assert.equal(aria, colorLbl, `${btn.id} aria-label should match data-color-label in ${lang}`);
      }
      for (const btn of navBtns) {
        const aria = (btn.getAttribute('aria-label') || '').trim();
        assert.ok(aria.length > 0, `${btn.id} missing aria-label in ${lang}`);
      }
      for (const btn of presetBtns) {
        const aria = (btn.getAttribute('aria-label') || '').trim();
        assert.ok(aria.length > 0, `preset ${btn.getAttribute('data-cp-hex')} missing aria-label`);
      }

      for (const searchId of ['fsp-q', 'csi-archive-search']) {
        const inp = inputs.find((n) => n.id === searchId);
        assert.ok(inp, `missing #${searchId}`);
        const aria = (inp.getAttribute('aria-label') || '').trim();
        assert.ok(aria.length > 0, `#${searchId} missing aria-label in ${lang}`);
      }
    }
  }

  const labelForTargets = new Set(labels.map((l) => l.getAttribute('for')).filter(Boolean));
  for (const planInputId of [
    'input-custom-acq-name',
    'input-custom-country',
    'input-custom-region',
    'input-custom-paid',
    'input-custom-note'
  ]) {
    assert.ok(inputs.some((n) => n.id === planInputId), `missing #${planInputId}`);
    assert.ok(labelForTargets.has(planInputId), `missing <label for="${planInputId}">`);
  }
});

test('Requirement 1: data-i18n-color-label does not overwrite explicit aria-labelledby or data-i18n-aria', () => {
  const { applyStaticPanelTranslations, setPanelLanguage } = loadI18nHarness();
  setPanelLanguage('en');

  const makeNode = (initAttrs) => {
    const attrs = new Map(Object.entries(initAttrs));
    return {
      isConnected: true,
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      hasAttribute(k) { return attrs.has(k); }
    };
  };

  for (const realDom of [false, true]) {
    const withLabelledBy = makeNode({
      'data-i18n-color-label': 'settings.colors.panelBg',
      'aria-labelledby': 'custom-label-id'
    });
    const withExplicitAria = makeNode({
      'data-i18n-color-label': 'settings.colors.panelBg',
      'data-i18n-aria': 'cp.closeAria'
    });
    const plainColorBtn = makeNode({
      'data-i18n-color-label': 'settings.colors.panelBg'
    });
    const root = makeMockRoot([withLabelledBy, withExplicitAria, plainColorBtn], { realDom });
    applyStaticPanelTranslations(root);

    assert.equal(withLabelledBy.getAttribute('aria-label'), null, 'must not set aria-label when aria-labelledby exists');
    assert.ok(withLabelledBy.getAttribute('data-color-label'), 'still updates data-color-label');
    assert.notEqual(
      withExplicitAria.getAttribute('aria-label'),
      withExplicitAria.getAttribute('data-color-label'),
      'must keep explicit data-i18n-aria instead of overwriting with color label'
    );
    assert.equal(
      plainColorBtn.getAttribute('aria-label'),
      plainColorBtn.getAttribute('data-color-label'),
      'syncs aria-label from data-i18n-color-label when no explicit label exists'
    );
  }
});

test('Requirement 4-6: sidecar-ui.html has semantic headings, input labels, and toggle ARIA links', () => {
  const h1s = parseSimpleElements(SIDECAR_HTML, 'h1');
  const h2s = parseSimpleElements(SIDECAR_HTML, 'h2');
  const labels = parseSimpleElements(SIDECAR_HTML, 'label');
  const buttons = parseSimpleElements(SIDECAR_HTML, 'button');

  assert.equal(h1s.length, 1, 'expected exactly one <h1> in sidecar-ui.html');
  assert.ok(h1s[0].classList.has('ag-sc-title'), '<h1> should carry .ag-sc-title');
  assert.equal(h2s.length, 5, 'expected five <h2> card headings in sidecar-ui.html');

  assert.match(SIDECAR_CSS, /\.ag-sc-title\s*\{[^}]*margin:\s*0/, 'sidecar-ui.css must reset h1 margin');
  assert.match(SIDECAR_CSS, /\.ag-sc-card-title\s*\{[^}]*margin:\s*0/, 'sidecar-ui.css must reset h2 margin');

  const labelForTargets = new Set(labels.map((l) => l.getAttribute('for')).filter(Boolean));
  assert.ok(labelForTargets.has('ag-sc-proxy-url'), 'missing <label for="ag-sc-proxy-url">');
  assert.ok(labelForTargets.has('ag-sc-cc-limit'), 'missing <label for="ag-sc-cc-limit">');

  const allIds = new Set();
  for (const m of SIDECAR_HTML.matchAll(/\bid="([^"]+)"/g)) allIds.add(m[1]);

  for (const toggleId of [
    'ag-sc-toggle-dual',
    'ag-sc-toggle-proxy',
    'ag-sc-toggle-cc',
    'ag-sc-toggle-cc-rebind'
  ]) {
    const btn = buttons.find((b) => b.id === toggleId);
    assert.ok(btn, `missing #${toggleId}`);
    const labelledBy = btn.getAttribute('aria-labelledby');
    const describedBy = btn.getAttribute('aria-describedby');
    const pressed = btn.getAttribute('aria-pressed');
    assert.ok(labelledBy && allIds.has(labelledBy), `#${toggleId} aria-labelledby must reference existing id`);
    assert.ok(describedBy && allIds.has(describedBy), `#${toggleId} aria-describedby must reference existing id`);
    assert.ok(pressed === 'true' || pressed === 'false', `#${toggleId} must declare initial aria-pressed`);
  }
});

test('Requirement 6-7: sidecar-ui.js syncToggleButtonState and bindTablistKeyboard work as specified', () => {
  assert.match(SIDECAR_JS, /function syncToggleButtonState\s*\(/);
  assert.match(SIDECAR_JS, /function bindTablistKeyboard\s*\(/);

  // Extract and run the two pure helpers in a VM context to verify state transitions and keyboard navigation
  const syncMatch = SIDECAR_JS.match(/function setAttrIfChanged[\s\S]*?function bindTablistKeyboard[\s\S]*?\n  \}/);
  assert.ok(syncMatch, 'could not locate helper definitions in sidecar-ui.js');

  const ctx = vm.createContext({ console, Array, Object, String, Boolean });
  vm.runInContext(`${syncMatch[0]}\nthis.syncToggleButtonState = syncToggleButtonState;\nthis.bindTablistKeyboard = bindTablistKeyboard;`, ctx);

  // 1. Test syncToggleButtonState across on / warn / off
  const btnAttrs = new Map();
  const mockBtn = {
    getAttribute: (k) => (btnAttrs.has(k) ? btnAttrs.get(k) : null),
    setAttribute: (k, v) => btnAttrs.set(k, String(v))
  };
  ctx.syncToggleButtonState(mockBtn, 'on');
  assert.equal(btnAttrs.get('data-state'), 'on');
  assert.equal(btnAttrs.get('aria-pressed'), 'true');
  ctx.syncToggleButtonState(mockBtn, 'warn');
  assert.equal(btnAttrs.get('data-state'), 'warn');
  assert.equal(btnAttrs.get('aria-pressed'), 'mixed');
  ctx.syncToggleButtonState(mockBtn, 'off');
  assert.equal(btnAttrs.get('data-state'), 'off');
  assert.equal(btnAttrs.get('aria-pressed'), 'false');

  // 2. Test bindTablistKeyboard with ArrowRight, ArrowLeft, Home, End
  const listeners = new Map();
  const tablist = {
    dataset: {},
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    }
  };
  let focusedTab = null;
  let activeKey = 'openai';
  const tabs = ['openai', 'deepseek', 'claude', 'custom'].map((key) => {
    const t = {
      dataset: { tabTarget: key },
      focused: false,
      closest: () => t,
      focus() {
        focusedTab = key;
      }
    };
    return t;
  });

  // Calling twice should be idempotent (only one keydown listener attached)
  ctx.bindTablistKeyboard(tablist, () => tabs, (tab) => { activeKey = tab.dataset.tabTarget; });
  ctx.bindTablistKeyboard(tablist, () => tabs, (tab) => { activeKey = tab.dataset.tabTarget; });
  assert.equal((listeners.get('keydown') || []).length, 1, 'bindTablistKeyboard must not double-bind');

  const keydown = listeners.get('keydown')[0];
  const dispatch = (key, curTab) => {
    let prevented = false;
    keydown({ key, target: curTab, preventDefault() { prevented = true; } });
    return prevented;
  };

  assert.equal(dispatch('ArrowRight', tabs[0]), true);
  assert.equal(activeKey, 'deepseek');
  assert.equal(focusedTab, 'deepseek');

  assert.equal(dispatch('ArrowLeft', tabs[0]), true);
  assert.equal(activeKey, 'custom');
  assert.equal(focusedTab, 'custom');

  assert.equal(dispatch('Home', tabs[2]), true);
  assert.equal(activeKey, 'openai');
  assert.equal(focusedTab, 'openai');

  assert.equal(dispatch('End', tabs[0]), true);
  assert.equal(activeKey, 'custom');
  assert.equal(focusedTab, 'custom');

  assert.equal(dispatch('Tab', tabs[0]), false, 'unrelated keys must not be prevented');
});
