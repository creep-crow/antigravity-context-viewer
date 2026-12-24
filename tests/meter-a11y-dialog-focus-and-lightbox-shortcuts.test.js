'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const domUtils = require('../src/renderer/dom.js');

const ROOT = path.resolve(__dirname, '..');

function createMiniDom() {
  const doc = {
    activeElement: null,
    body: null,
    documentElement: null,
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const e = ev || { type: '' };
      e.preventDefault = e.preventDefault || (() => { e.defaultPrevented = true; });
      e.stopPropagation = e.stopPropagation || (() => { e.stopped = true; });
      for (const fn of Array.from(this.listeners.get(e.type) || [])) fn(e);
      return !e.defaultPrevented;
    },
    createElement(tag) {
      return new MiniEl(tag, doc);
    }
  };

  class MiniEl {
    constructor(tag, ownerDoc) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = ownerDoc;
      this.id = '';
      this.className = '';
      this.type = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.tabIndex = -1;
      this.textContent = '';
      this._innerHTML = '';
      this.style = {
        setProperty(k, v) { this[k] = v; },
        getPropertyValue(k) { return this[k] || ''; },
        removeProperty(k) { delete this[k]; }
      };
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.listeners = new Map();
      this.focusCount = 0;
      this.showModalCount = 0;
      this.closeCount = 0;
      this._connected = true;
      this._classes = new Set();
      this.shadowRoot = null;
      this.classList = {
        add: (...cls) => { for (const c of cls) this._classes.add(c); this.className = Array.from(this._classes).join(' '); },
        remove: (...cls) => { for (const c of cls) this._classes.delete(c); this.className = Array.from(this._classes).join(' '); },
        contains: (c) => this._classes.has(c),
        toggle: (c, force) => {
          const on = force !== undefined ? Boolean(force) : !this._classes.has(c);
          if (on) this._classes.add(c); else this._classes.delete(c);
          this.className = Array.from(this._classes).join(' ');
          return on;
        }
      };
    }
    get isConnected() { return this._connected; }
    set isConnected(v) { this._connected = Boolean(v); }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) { this._innerHTML = String(v || ''); }
    getRootNode() { return this.ownerDocument; }
    attachShadow() {
      const sr = new MiniEl('shadow-root', this.ownerDocument);
      sr.host = this;
      sr.getElementById = (id) => this.ownerDocument.getElementById(id);
      Object.defineProperty(sr, 'activeElement', { get: () => this.ownerDocument.activeElement });
      this.shadowRoot = sr;
      return sr;
    }
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v);
      this.attributes.set(key, val);
      if (key === 'id') this.id = val;
      if (key === 'class') {
        this._classes = new Set(val.split(/\s+/).filter(Boolean));
        this.className = val;
      }
      if (key === 'tabindex') this.tabIndex = Number(val);
    }
    getAttribute(k) { return this.attributes.has(String(k)) ? this.attributes.get(String(k)) : null; }
    hasAttribute(k) { return this.attributes.has(String(k)); }
    removeAttribute(k) { this.attributes.delete(String(k)); }
    appendChild(child) {
      if (!child) return child;
      child.parentElement = this;
      child.parentNode = this;
      child._connected = this._connected;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') this.appendChild(n);
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) { c.parentElement = null; c.parentNode = null; c._connected = false; }
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      this._connected = false;
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.parentNode = null;
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement || cur.parentNode;
      }
      return false;
    }
    focus() {
      this.focusCount += 1;
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    showModal() {
      this.showModalCount += 1;
      this.open = true;
    }
    close() {
      this.closeCount += 1;
      this.open = false;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      const e = ev || { type: '' };
      if (!e.target) e.target = this;
      e.preventDefault = e.preventDefault || (() => { e.defaultPrevented = true; });
      e.stopPropagation = e.stopPropagation || (() => { e.stopped = true; });
      for (const fn of Array.from(this.listeners.get(e.type) || [])) fn(e);
      return !e.defaultPrevented;
    }
    matches(sel) {
      return String(sel || '').split(',').map(s => s.trim()).some(part => {
        if (!part) return false;
        if (part.startsWith('#')) return this.id === part.slice(1);
        if (part.startsWith('.')) {
          return part.slice(1).split('.').every(c => this._classes.has(c));
        }
        const attrM = part.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
        if (attrM) {
          let val = this.getAttribute(attrM[1]);
          if (val === null && attrM[1].startsWith('data-')) {
            const camel = attrM[1].slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            if (Object.prototype.hasOwnProperty.call(this.dataset, camel)) {
              val = String(this.dataset[camel]);
            }
          }
          return attrM[2] !== undefined ? val === attrM[2] : val !== null;
        }
        if (part.startsWith('button')) return this.tagName === 'BUTTON' && !this.disabled;
        if (part.startsWith('input')) return this.tagName === 'INPUT' && !this.disabled && this.type !== 'hidden';
        if (part.startsWith('select')) return this.tagName === 'SELECT' && !this.disabled;
        if (part.startsWith('textarea')) return this.tagName === 'TEXTAREA' && !this.disabled;
        return this.tagName === part.toUpperCase();
      });
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.matches) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.matches?.(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getBoundingClientRect() { return { left: 100, top: 100, right: 220, bottom: 130, width: 120, height: 30 }; }
  }

  doc.documentElement = new MiniEl('html', doc);
  doc.body = new MiniEl('body', doc);
  doc.documentElement.appendChild(doc.body);
  return { doc, MiniEl };
}

test('__AGDomUtils dialog focus helper: moves focus in, traps Tab/Shift+Tab, handles Escape, restores trigger, and falls back when trigger is removed', () => {
  const { doc } = createMiniDom();
  const trigger = doc.createElement('button');
  trigger.id = 'trigger-btn';
  const fallbackHeading = doc.createElement('div');
  fallbackHeading.id = 'section-heading';
  const dialog = doc.createElement('dialog');
  const firstBtn = doc.createElement('button');
  firstBtn.id = 'dlg-first';
  const secondBtn = doc.createElement('button');
  secondBtn.id = 'dlg-second';
  dialog.append(firstBtn, secondBtn);
  doc.body.append(trigger, fallbackHeading, dialog);

  trigger.focus();
  assert.equal(doc.activeElement, trigger);

  let escaped = false;
  domUtils.openDialogFocus(dialog, {
    triggerEl: trigger,
    initialFocus: firstBtn,
    fallbackFocus: () => fallbackHeading,
    onEscape: () => { escaped = true; }
  });
  assert.equal(doc.activeElement, firstBtn, 'opening dialog must move focus to initialFocus');

  // Tab on last button wraps to first
  secondBtn.focus();
  const tabWrapForward = { type: 'keydown', key: 'Tab', shiftKey: false };
  dialog.dispatchEvent(tabWrapForward);
  assert.equal(tabWrapForward.defaultPrevented, true);
  assert.equal(doc.activeElement, firstBtn, 'Tab on last focusable element must wrap to first');

  // Shift+Tab on first button wraps to last
  const tabWrapBack = { type: 'keydown', key: 'Tab', shiftKey: true };
  dialog.dispatchEvent(tabWrapBack);
  assert.equal(tabWrapBack.defaultPrevented, true);
  assert.equal(doc.activeElement, secondBtn, 'Shift+Tab on first focusable element must wrap to last');

  // Escape invokes onEscape
  const escEv = { type: 'keydown', key: 'Escape' };
  dialog.dispatchEvent(escEv);
  assert.equal(escaped, true);
  assert.equal(escEv.defaultPrevented, true);

  // Close restores focus to connected trigger
  const restored = domUtils.closeDialogFocus(dialog, { restoreFocus: true });
  assert.equal(restored, true);
  assert.equal(doc.activeElement, trigger, 'closing dialog must restore focus to trigger');

  // Reopen, then remove trigger from DOM -> close must fall back to fallbackHeading
  domUtils.openDialogFocus(dialog, {
    triggerEl: trigger,
    initialFocus: firstBtn,
    fallbackFocus: () => fallbackHeading
  });
  trigger.remove();
  assert.equal(trigger.isConnected, false);
  const restoredFallback = domUtils.closeDialogFocus(dialog, { restoreFocus: true });
  assert.equal(restoredFallback, true);
  assert.equal(doc.activeElement, fallbackHeading, 'disconnected trigger must fall back to fallbackFocus');
  assert.equal(fallbackHeading.getAttribute('tabindex'), '-1', 'non-natively-focusable fallback must receive tabindex=-1');
});

test('template.html & styles.css: #account-remove-modal uses native <dialog> and #valid-end-popover exposes localized aria-label', () => {
  const tpl = fs.readFileSync(path.join(ROOT, 'src/renderer/template.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src/renderer/styles.css'), 'utf8');

  assert.match(tpl, /<dialog\s+id="account-remove-modal"[^>]*aria-modal="true"[^>]*aria-labelledby="modal-account-remove-title"/,
    '#account-remove-modal must be a native <dialog> matching #global-restart-modal');
  assert.doesNotMatch(tpl, /<div\s+id="account-remove-modal"/, '#account-remove-modal must not be a plain <div>');

  assert.match(css, /#global-restart-modal,\s*\n\s*#account-remove-modal\s*\{/, 'styles.css must style #account-remove-modal like #global-restart-modal');
  assert.match(css, /#global-restart-modal\[open\],\s*\n\s*#account-remove-modal\[open\]\s*\{/, 'styles.css must style #account-remove-modal[open]');
  assert.match(css, /#global-restart-modal::backdrop,\s*\n\s*#account-remove-modal::backdrop\s*\{/, 'styles.css must style #account-remove-modal::backdrop');

  assert.match(tpl, /<div\s+id="valid-end-popover"[^>]*role="dialog"[^>]*aria-label="[^"]+"[^>]*data-i18n-aria="datePicker\.ariaLabel"/,
    '#valid-end-popover must declare role="dialog", non-empty aria-label, and data-i18n-aria="datePicker.ariaLabel"');
});

test('renderer integration: #account-remove-modal, #valid-end-popover, #color-picker-popover, and #update-popover manage focus via shared helper', async () => {
  const { doc } = createMiniDom();
  const elements = new Map();
  const ensureEl = (id, tag = 'div', props = {}) => {
    if (elements.has(id)) return elements.get(id);
    const node = doc.createElement(tag);
    node.id = id;
    Object.assign(node, props);
    elements.set(id, node);
    doc.body.appendChild(node);
    return node;
  };

  // Account remove modal (<dialog>)
  const removeModal = ensureEl('account-remove-modal', 'dialog', { hidden: true });
  const removeCancel = ensureEl('btn-modal-account-remove-cancel', 'button');
  const removeConfirm = ensureEl('btn-modal-account-remove-confirm', 'button');
  ensureEl('modal-account-remove-title', 'div');
  ensureEl('modal-account-remove-text', 'div');
  ensureEl('modal-account-remove-feedback', 'div', { hidden: true });
  removeModal.append(removeCancel, removeConfirm);
  ensureEl('quota-accounts-section', 'div');
  ensureEl('quota-accounts-list', 'div');
  const addAcctBtn = ensureEl('btn-acct-oauth-add', 'button');

  // Global restart modal (<dialog>)
  const restartModal = ensureEl('global-restart-modal', 'dialog', { hidden: true });
  const restartCancel = ensureEl('btn-modal-restart-cancel', 'button');
  const restartConfirm = ensureEl('btn-modal-restart-confirm', 'button');
  restartModal.append(restartCancel, restartConfirm);
  const btnRestartHost = ensureEl('btn-restart-host', 'button');

  // Valid-end date picker
  const dpWrap = ensureEl('valid-end-picker-wrap', 'div');
  const dpTrigger = ensureEl('valid-end-trigger', 'button');
  const dpPopover = ensureEl('valid-end-popover', 'div');
  dpPopover.style.display = 'none';
  dpPopover.setAttribute('role', 'dialog');
  const dpInput = ensureEl('input-valid-end', 'input');
  ensureEl('valid-end-label', 'span');
  dpWrap.append(dpTrigger, dpPopover, dpInput);

  // Color picker popover
  const cpPop = ensureEl('color-picker-popover', 'div', { hidden: true });
  const cpClose = ensureEl('cp-close', 'button');
  const cpHex = ensureEl('cp-input-hex', 'input');
  const cpReset = ensureEl('cp-reset-slot', 'button');
  cpPop.append(cpClose, cpHex, cpReset);
  const swatchBtn = ensureEl('swatch-panelBg', 'button');

  // Update popover
  const updatePop = ensureEl('update-popover', 'div');
  updatePop.style.display = 'none';
  const btnCloseUp = ensureEl('btn-close-update-pop', 'button');
  const btnUpLater = ensureEl('btn-update-later', 'button');
  const btnApplyUp = ensureEl('btn-apply-update', 'button');
  updatePop.append(btnCloseUp, btnUpLater, btnApplyUp);
  const btnCheckUp = ensureEl('btn-check-update', 'button');

  const shadowRoot = {
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: (n) => doc.body.contains(n),
    get activeElement() { return doc.activeElement; },
    appendChild: (n) => doc.body.appendChild(n)
  };
  const hostEl = doc.createElement('div');
  hostEl.id = 'ag-context-meter-host';
  hostEl.attachShadow = () => shadowRoot;
  hostEl.shadowRoot = shadowRoot;

  doc.getElementById = (id) => (id === 'ag-context-meter-host' ? hostEl : (elements.get(id) || null));
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];
  doc.head = doc.createElement('head');

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    document: doc,
    location: { href: 'http://127.0.0.1/', protocol: 'http:', hostname: '127.0.0.1' },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: true, addEventListener: () => {} }),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    contextMeterAPI: {
      getUsage: async () => ({ ok: true, daily: {}, sessions: {} }),
      getQuota: async () => ({ ok: true }),
      getAccountsOverview: async () => ({ ok: true, accounts: [] }),
      accountsAction: async () => ({ ok: true, removedScopeKey: 'a@example.com' }),
      checkUpdate: async () => ({ ok: true, hasUpdate: false, latestVersion: '1.1.34' })
    }
  };
  win.window = win;
  win.globalThis = win;
  win.navigator = { language: 'zh-CN', clipboard: { writeText: async () => {} } };

  const script = fs.readFileSync(path.join(ROOT, 'lib/meter-renderer.js'), 'utf8');
  const ctx = vm.createContext(win);
  vm.runInContext(script, ctx);

  const api = win.__AGContextMeter;
  assert.ok(api, 'renderer API must initialize');
  try {
    // 1. #account-remove-modal: native showModal(), focus entry, Tab trap, cancel restore, and deleted-row fallback
    const rowTrigger = doc.createElement('button');
    doc.body.appendChild(rowTrigger);
    rowTrigger.focus();
    api.openRemoveAccountModalForTest({ email: 'a@example.com', isActive: false });
    assert.equal(removeModal.showModalCount, 1, '#account-remove-modal must call showModal()');
    assert.equal(removeModal.open, true);
    assert.equal(removeModal.hidden, false);
    assert.equal(doc.activeElement, removeCancel, 'focus must enter #account-remove-modal on cancel button');

    // Tab wrap inside #account-remove-modal
    removeConfirm.focus();
    const tabEv = { type: 'keydown', key: 'Tab', shiftKey: false };
    removeModal.dispatchEvent(tabEv);
    assert.equal(tabEv.defaultPrevented, true);
    assert.equal(doc.activeElement, removeCancel);

    // Cancel event closes via close() and restores trigger
    const cancelEv = { type: 'cancel' };
    removeModal.dispatchEvent(cancelEv);
    assert.equal(removeModal.closeCount, 1, '#account-remove-modal must call close() on cancel');
    assert.equal(removeModal.hidden, true);
    assert.equal(doc.activeElement, rowTrigger, 'closing #account-remove-modal must restore focus to trigger');

    // Deleted row fallback when trigger disconnects before close
    rowTrigger.focus();
    api.openRemoveAccountModalForTest({ email: 'a@example.com', isActive: false });
    rowTrigger.remove();
    api.closeRemoveAccountModalForTest();
    assert.equal(doc.activeElement, addAcctBtn, 'when triggering row is deleted, focus must fall back to remaining account action');

    // 2. #global-restart-modal: focus entry & restoration
    btnRestartHost.focus();
    btnRestartHost.dispatchEvent({ type: 'click' });
    assert.equal(restartModal.showModalCount, 1);
    assert.equal(doc.activeElement, restartConfirm);
    restartCancel.dispatchEvent({ type: 'click' });
    assert.equal(restartModal.closeCount, 1);
    assert.equal(doc.activeElement, btnRestartHost, 'closing #global-restart-modal must restore focus to trigger');

    // 3. #valid-end-popover: localized aria-label, focus into calendar, Escape restores trigger
    assert.ok(dpPopover.getAttribute('aria-label') && dpPopover.getAttribute('aria-label').trim().length > 0,
      '#valid-end-popover must have non-empty localized aria-label');
    await api.setPanelLanguage('en', { persist: false });
    assert.equal(dpPopover.getAttribute('aria-label'), 'Choose expiration date',
      '#valid-end-popover aria-label must stay synced on language change');

    dpTrigger.focus();
    dpTrigger.dispatchEvent({ type: 'click' });
    assert.equal(dpPopover.style.display, 'block');
    assert.equal(dpPopover.contains(doc.activeElement), true, 'opening #valid-end-popover must move focus inside calendar controls');

    dpPopover.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(dpPopover.style.display, 'none');
    assert.equal(doc.activeElement, dpTrigger, 'closing #valid-end-popover via Escape must restore focus to #valid-end-trigger');

    // 4. #color-picker-popover: open focuses #cp-input-hex, #cp-close restores anchor swatch
    swatchBtn.focus();
    swatchBtn.dispatchEvent({ type: 'click' });
    assert.equal(cpPop.hidden, false);
    assert.equal(doc.activeElement, cpHex, 'opening #color-picker-popover must move focus inside');
    cpClose.dispatchEvent({ type: 'click' });
    assert.equal(cpPop.hidden, true);
    assert.equal(doc.activeElement, swatchBtn, 'closing #color-picker-popover via #cp-close must restore focus to swatch trigger');

    // 5. #update-popover: open focuses #btn-close-update-pop, #btn-update-later & Escape restore trigger
    btnCheckUp.focus();
    btnCheckUp.dispatchEvent({ type: 'click' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(updatePop.style.display, 'block');
    assert.equal(doc.activeElement, btnCloseUp, 'opening #update-popover must move focus inside');
    btnUpLater.dispatchEvent({ type: 'click' });
    assert.equal(updatePop.style.display, 'none');
    assert.equal(doc.activeElement, btnCheckUp, 'closing #update-popover via #btn-update-later must restore focus to trigger');
  } finally {
    api.dispose();
  }
});

test('media-lightbox.js: persistent single-key shortcut toggle disables bare character keys, preserves Alt+key/Escape/arrows/buttons, and suppresses bare keys in inputs', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/media-lightbox.js'), 'utf8');
  const { doc } = createMiniDom();
  const storageMap = new Map();
  const localStorage = {
    getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
    setItem: (k, v) => { storageMap.set(String(k), String(v)); },
    removeItem: (k) => { storageMap.delete(String(k)); }
  };

  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreate(tag);
    el.attachShadow = () => {
      const sr = origCreate('shadow-root');
      sr.host = el;
      el.shadowRoot = sr;
      return sr;
    };
    return el;
  };
  const win = {
    document: doc,
    localStorage,
    MutationObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    Option: function Option(text, value) {
      const opt = doc.createElement('option');
      opt.textContent = text;
      opt.value = value;
      return opt;
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: true }),
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} }
  };
  win.window = win;
  win.globalThis = win;

  const ctx = vm.createContext(win);
  vm.runInContext(src, ctx);
  const lb = win.AGMediaLightbox;
  assert.ok(lb && typeof lb.createMediaLightbox === 'function');

  const openLightbox = () => {
    const ctrl = lb.createMediaLightbox({
      t: (k) => k,
      readMedia: async ({ path: p }) => ({
        ok: true,
        kind: 'image',
        mime: 'image/png',
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        name: path.basename(p),
        bytes: 68
      }),
      listSiblings: async () => ({
        ok: true,
        index: 0,
        items: [
          { path: '/tmp/a.png', name: 'a.png', kind: 'image' },
          { path: '/tmp/b.png', name: 'b.png', kind: 'image' }
        ]
      })
    });
    ctrl.start();
    ctrl.openLocalPath('/tmp/a.png');
    const host = doc.body.children[doc.body.children.length - 1];
    const dialog = host.shadowRoot.querySelector('dialog');
    return { ctrl, host, dialog };
  };

  // First session: default ON
  const s1 = openLightbox();
  await new Promise(r => setTimeout(r, 20));
  const toggleBtn1 = s1.dialog.querySelector('[data-action="toggleShortcuts"]');
  const zoomOutput1 = s1.dialog.querySelector('output');
  const progress1 = s1.dialog.querySelector('[data-progress]');
  assert.ok(toggleBtn1, 'lightbox toolbar must include single-key shortcuts toggle button');
  assert.equal(toggleBtn1.getAttribute('aria-pressed'), 'true', 'single-key shortcuts default to enabled');
  assert.equal(zoomOutput1.textContent, '100%');

  // Bare '+' zooms in while enabled
  s1.dialog.dispatchEvent({ type: 'keydown', key: '+', target: s1.dialog });
  assert.equal(zoomOutput1.textContent, '125%', 'bare + must zoom in when shortcuts are enabled');

  // Editable input target suppresses bare character shortcut even while enabled
  const fakeInput = doc.createElement('input');
  s1.dialog.dispatchEvent({ type: 'keydown', key: '+', target: fakeInput });
  assert.equal(zoomOutput1.textContent, '125%', 'bare + must be suppressed when focus is inside an input');

  // Click toggle button to disable single-key shortcuts
  s1.dialog.onclick({ target: toggleBtn1 });
  assert.equal(toggleBtn1.getAttribute('aria-pressed'), 'false', 'clicking toggle button must disable single-key shortcuts');
  assert.equal(localStorage.getItem('ag-media-lightbox-single-key-shortcuts'), '0', 'toggle state must persist in localStorage');

  // Bare '+', '-', '0', 'r', 'm' do nothing when disabled
  const zoomBefore = zoomOutput1.textContent;
  for (const key of ['+', '=', '-', '0', 'r', 'R', 'm', 'M']) {
    const ev = { type: 'keydown', key, target: s1.dialog };
    s1.dialog.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, undefined, `bare '${key}' must not fire when single-key shortcuts are off`);
  }
  assert.equal(zoomOutput1.textContent, zoomBefore);

  // Alt+key remains active when single-key shortcuts are off
  const altReset = { type: 'keydown', key: '0', altKey: true, target: s1.dialog };
  s1.dialog.dispatchEvent(altReset);
  assert.equal(altReset.defaultPrevented, true, 'Alt+0 must remain usable when single-key shortcuts are off');
  assert.equal(zoomOutput1.textContent, '100%');

  // Arrow navigation and toolbar buttons remain active
  assert.equal(progress1.textContent, '1 / 2');
  const arrowNext = { type: 'keydown', key: 'ArrowRight', target: s1.dialog };
  s1.dialog.dispatchEvent(arrowNext);
  assert.equal(arrowNext.defaultPrevented, true, 'ArrowRight must remain active when single-key shortcuts are off');
  assert.equal(progress1.textContent, '2 / 2');

  const zoomInBtn = s1.dialog.querySelector('[data-action="zoomIn"]');
  s1.dialog.onclick({ target: zoomInBtn });
  assert.equal(zoomOutput1.textContent, '125%', 'toolbar buttons must remain active when single-key shortcuts are off');

  // Escape still closes lightbox
  const esc = { type: 'keydown', key: 'Escape', target: s1.dialog };
  s1.dialog.dispatchEvent(esc);
  assert.equal(esc.defaultPrevented, true);
  assert.equal(s1.dialog.closeCount, 1);

  // Second session: disabled state persists across reopenings
  const s2 = openLightbox();
  await new Promise(r => setTimeout(r, 20));
  const toggleBtn2 = s2.dialog.querySelector('[data-action="toggleShortcuts"]');
  assert.equal(toggleBtn2.getAttribute('aria-pressed'), 'false', 'disabled shortcut state must persist across reopenings');
  const barePlus2 = { type: 'keydown', key: '+', target: s2.dialog };
  s2.dialog.dispatchEvent(barePlus2);
  assert.equal(barePlus2.defaultPrevented, undefined, 'bare + must stay disabled after reopening');
  s2.ctrl.dispose();
});
