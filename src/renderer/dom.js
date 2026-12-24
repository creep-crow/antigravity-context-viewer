const __AG_DOM_UTILS__ = (function (rootScope) {
  'use strict';

  function hasHtmlSpecialChars(input) {
    if (input === null || input === undefined) return false;
    const str = typeof input === 'string' ? input : String(input);
    const len = str.length;
    for (let i = 0; i < len; i++) {
      const code = str.charCodeAt(i);
      if (code <= 62 && (code === 38 || code === 60 || code === 62 || code === 34 || code === 39)) {
        return true;
      }
    }
    return false;
  }

  function escapeHtml(input) {
    if (input === null || input === undefined) return '';
    const str = typeof input === 'string' ? input : String(input);
    const len = str.length;
    if (len === 0) return '';
    let out = '';
    let last = 0;
    for (let i = 0; i < len; i++) {
      const code = str.charCodeAt(i);
      if (code > 62) continue;
      let ent = '';
      if (code === 38) ent = '&amp;';
      else if (code === 60) ent = '&lt;';
      else if (code === 62) ent = '&gt;';
      else if (code === 34) ent = '&quot;';
      else if (code === 39) ent = '&#39;';
      else continue;
      if (last !== i) out += str.slice(last, i);
      out += ent;
      last = i + 1;
    }
    if (last === 0) return str;
    return last < len ? out + str.slice(last) : out;
  }

  function escapeAttr(input) {
    return escapeHtml(input);
  }

  function setTextIfChanged(node, value) {
    if (!node) return false;
    const next = value === null || value === undefined ? '' : String(value);
    if (node.textContent === next) return false;
    node.textContent = next;
    return true;
  }

  function setHtmlIfChanged(node, html) {
    if (!node) return false;
    const next = html === null || html === undefined ? '' : String(html);
    if (node.innerHTML === next) return false;
    node.innerHTML = next;
    return true;
  }

  function removeAttrIfPresent(node, name) {
    if (!node || typeof node.removeAttribute !== 'function') return false;
    if (typeof node.hasAttribute === 'function') {
      if (!node.hasAttribute(name)) return false;
    } else if (typeof node.getAttribute === 'function' && node.getAttribute(name) === null) {
      return false;
    }
    node.removeAttribute(name);
    return true;
  }

  function setAttrIfChanged(node, name, value) {
    if (!node || typeof node.setAttribute !== 'function') return false;
    if (value === null || value === undefined) {
      return removeAttrIfPresent(node, name);
    }
    const next = String(value);
    if (typeof node.getAttribute === 'function' && node.getAttribute(name) === next) {
      return false;
    }
    node.setAttribute(name, next);
    return true;
  }

  function setStylePropIfChanged(node, prop, value, priority = '') {
    const style = node && node.style;
    if (!style || typeof style.setProperty !== 'function') return false;
    if (value === null || value === undefined || value === '') {
      const cur = typeof style.getPropertyValue === 'function' ? style.getPropertyValue(prop) : '';
      if (!cur) return false;
      if (typeof style.removeProperty === 'function') style.removeProperty(prop);
      else style.setProperty(prop, '');
      return true;
    }
    const next = String(value);
    if (typeof style.getPropertyValue === 'function' && style.getPropertyValue(prop) === next) {
      return false;
    }
    if (priority) style.setProperty(prop, next, priority);
    else style.setProperty(prop, next);
    return true;
  }

  function setClassIfChanged(node, className, enabled) {
    const cl = node && node.classList;
    if (!cl || typeof cl.contains !== 'function') return false;
    const want = Boolean(enabled);
    if (cl.contains(className) === want) return false;
    if (want) cl.add(className);
    else cl.remove(className);
    return true;
  }

  function setDatasetIfChanged(node, key, value) {
    const ds = node && node.dataset;
    if (!ds) return false;
    if (value === null || value === undefined) {
      if (!(key in ds)) return false;
      delete ds[key];
      return true;
    }
    const next = String(value);
    if (ds[key] === next) return false;
    ds[key] = next;
    return true;
  }

  const FOCUSABLE_SELECTOR = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    'summary',
    '[tabindex]:not([tabindex="-1"])'
  ].join(', ');

  const dialogFocusStates = typeof WeakMap === 'function' ? new WeakMap() : null;

  function getDeepActiveElement(root) {
    let active = null;
    try {
      if (root && root.activeElement) active = root.activeElement;
      else if (typeof document !== 'undefined') active = document.activeElement || null;
      let guard = 0;
      while (active && active.shadowRoot && active.shadowRoot.activeElement && guard++ < 10) {
        active = active.shadowRoot.activeElement;
      }
    } catch { }
    return active || null;
  }

  function isElementConnected(node) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.isConnected === 'boolean') return node.isConnected;
    return true;
  }

  function isElementHiddenOrDisabled(node, boundary) {
    if (!node || typeof node !== 'object') return true;
    if (node.disabled === true) return true;
    if (typeof node.getAttribute === 'function' && node.getAttribute('aria-hidden') === 'true') return true;
    let cur = node;
    let guard = 0;
    while (cur && guard++ < 32) {
      if (cur.hidden === true) return true;
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) return true;
      if (cur === boundary) break;
      const parent = cur.parentElement || cur.parentNode;
      if (parent && String(parent.tagName || '').toUpperCase() === 'DETAILS' && parent.open === false && String(cur.tagName || '').toUpperCase() !== 'SUMMARY') {
        return true;
      }
      cur = parent;
    }
    return false;
  }

  function isNativelyFocusableTag(node) {
    const tag = String(node?.tagName || '').toUpperCase();
    if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') {
      if (tag === 'INPUT' && String(node.type || '').toLowerCase() === 'hidden') return false;
      return true;
    }
    if (tag === 'A' && typeof node.getAttribute === 'function' && node.getAttribute('href') !== null) return true;
    return false;
  }

  function isFocusableElement(node, boundary) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.focus !== 'function') return false;
    if (isElementHiddenOrDisabled(node, boundary)) return false;
    const rawTab = typeof node.getAttribute === 'function' ? node.getAttribute('tabindex') : null;
    if (rawTab !== null && rawTab !== undefined && String(rawTab).trim() === '-1') return false;
    if (node.tabIndex === -1 && (rawTab === null || rawTab === undefined || String(rawTab).trim() === '-1')) {
      if (!isNativelyFocusableTag(node)) return false;
    }
    if (isNativelyFocusableTag(node)) return true;
    if (rawTab !== null && rawTab !== undefined && Number.isFinite(Number(rawTab)) && Number(rawTab) >= 0) return true;
    if (typeof node.tabIndex === 'number' && node.tabIndex >= 0) return true;
    return false;
  }

  function getFocusableElements(container) {
    if (!container || typeof container !== 'object') return [];
    const seen = new Set();
    const out = [];
    const pushIfFocusable = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (isFocusableElement(node, container)) out.push(node);
    };
    try {
      if (typeof container.querySelectorAll === 'function') {
        const list = container.querySelectorAll(FOCUSABLE_SELECTOR);
        if (list && list.length) {
          for (let i = 0; i < list.length; i++) pushIfFocusable(list[i]);
        }
      }
    } catch { }
    if (out.length === 0 && Array.isArray(container.children)) {
      const walk = (parent) => {
        const kids = parent && parent.children;
        if (!kids || !kids.length) return;
        for (let i = 0; i < kids.length; i++) {
          const child = kids[i];
          pushIfFocusable(child);
          walk(child);
        }
      };
      walk(container);
    }
    return out;
  }

  function resolveCandidateNode(candidate) {
    if (!candidate) return null;
    if (typeof candidate === 'function') {
      try { return candidate() || null; } catch { return null; }
    }
    return candidate;
  }

  function tryFocusNode(node, allowProgrammatic = false) {
    if (!node || typeof node !== 'object' || typeof node.focus !== 'function') return false;
    if (!isElementConnected(node)) return false;
    if (isElementHiddenOrDisabled(node, null)) return false;
    if (allowProgrammatic && !isFocusableElement(node, null)) {
      try {
        if (typeof node.setAttribute === 'function' && (typeof node.getAttribute !== 'function' || node.getAttribute('tabindex') === null)) {
          node.setAttribute('tabindex', '-1');
        } else if (typeof node.tabIndex !== 'number' || node.tabIndex < -1) {
          node.tabIndex = -1;
        }
      } catch { }
    }
    try {
      node.focus();
      return true;
    } catch {
      return false;
    }
  }

  function containsNode(container, target) {
    if (!container || !target) return false;
    if (container === target) return true;
    if (typeof container.contains === 'function') {
      try { if (container.contains(target)) return true; } catch { }
    }
    let cur = target.parentElement || target.parentNode;
    let guard = 0;
    while (cur && guard++ < 32) {
      if (cur === container) return true;
      cur = cur.parentElement || cur.parentNode;
    }
    return false;
  }

  function openDialogFocus(dialogEl, options = {}) {
    if (!dialogEl || typeof dialogEl !== 'object') return null;
    const prev = dialogFocusStates ? dialogFocusStates.get(dialogEl) : dialogEl._agDialogFocusState;
    const root = typeof dialogEl.getRootNode === 'function' ? dialogEl.getRootNode() : null;
    const explicitTrigger = resolveCandidateNode(options.triggerEl);
    let triggerEl = prev && prev.active ? prev.triggerEl : null;
    if (!triggerEl) {
      if (explicitTrigger && !containsNode(dialogEl, explicitTrigger)) {
        triggerEl = explicitTrigger;
      } else {
        const active = getDeepActiveElement(root);
        if (active && !containsNode(dialogEl, active)) {
          triggerEl = active;
        }
      }
    }

    if (prev && prev.keydownHandler && typeof dialogEl.removeEventListener === 'function') {
      try { dialogEl.removeEventListener('keydown', prev.keydownHandler); } catch { }
    }

    const trapFocus = options.trapFocus !== false;
    const onEscape = typeof options.onEscape === 'function' ? options.onEscape : null;
    let keydownHandler = null;
    if ((trapFocus || onEscape) && typeof dialogEl.addEventListener === 'function') {
      keydownHandler = (e) => {
        if (!e) return;
        if (e.key === 'Escape' && onEscape) {
          e.preventDefault?.();
          e.stopPropagation?.();
          onEscape(e);
          return;
        }
        if (e.key === 'Tab' && trapFocus) {
          const focusables = getFocusableElements(dialogEl);
          if (focusables.length === 0) {
            e.preventDefault?.();
            tryFocusNode(dialogEl, true);
            return;
          }
          const active = getDeepActiveElement(typeof dialogEl.getRootNode === 'function' ? dialogEl.getRootNode() : root);
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          const inside = active && containsNode(dialogEl, active);
          if (e.shiftKey) {
            if (!inside || active === first || active === dialogEl) {
              e.preventDefault?.();
              tryFocusNode(last, false);
            }
          } else {
            if (!inside || active === last) {
              e.preventDefault?.();
              tryFocusNode(first, false);
            }
          }
        }
      };
      dialogEl.addEventListener('keydown', keydownHandler);
    }

    const state = {
      active: true,
      triggerEl,
      fallbackFocus: options.fallbackFocus || (prev ? prev.fallbackFocus : null),
      keydownHandler
    };
    if (dialogFocusStates) dialogFocusStates.set(dialogEl, state);
    else dialogEl._agDialogFocusState = state;

    if (options.skipInitialFocus !== true) {
      const initialTarget = resolveCandidateNode(options.initialFocus);
      if (!tryFocusNode(initialTarget, false)) {
        const focusables = getFocusableElements(dialogEl);
        if (focusables.length > 0) {
          tryFocusNode(focusables[0], false);
        } else {
          tryFocusNode(dialogEl, true);
        }
      }
    }
    return state;
  }

  function closeDialogFocus(dialogEl, options = {}) {
    if (!dialogEl || typeof dialogEl !== 'object') return false;
    const prev = dialogFocusStates ? dialogFocusStates.get(dialogEl) : dialogEl._agDialogFocusState;
    if (prev && prev.keydownHandler && typeof dialogEl.removeEventListener === 'function') {
      try { dialogEl.removeEventListener('keydown', prev.keydownHandler); } catch { }
    }
    const savedTrigger = prev ? prev.triggerEl : null;
    const savedFallback = prev ? prev.fallbackFocus : null;
    if (prev) {
      prev.active = false;
      prev.keydownHandler = null;
      prev.triggerEl = null;
    }
    if (options.restoreFocus === false) return false;
    const candidates = [
      resolveCandidateNode(options.triggerEl),
      savedTrigger,
      resolveCandidateNode(options.fallbackFocus),
      resolveCandidateNode(savedFallback)
    ];
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      if (!cand || containsNode(dialogEl, cand)) continue;
      const allowProgrammatic = i >= 2;
      if (tryFocusNode(cand, allowProgrammatic)) return true;
    }
    return false;
  }

  const api = Object.freeze({
    hasHtmlSpecialChars,
    escapeHtml,
    escapeAttr,
    setTextIfChanged,
    setHtmlIfChanged,
    setAttrIfChanged,
    removeAttrIfPresent,
    setStylePropIfChanged,
    setClassIfChanged,
    setDatasetIfChanged,
    getDeepActiveElement,
    getFocusableElements,
    openDialogFocus,
    closeDialogFocus
  });

  try {
    if (rootScope && typeof rootScope === 'object') {
      rootScope.__AGDomUtils = api;
    }
  } catch { }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  return api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
