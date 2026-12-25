const __AG_COMPOSER_DOM_HEURISTICS__ = (function (rootScope) {
  'use strict';

  const DEFAULT_TOOL_CARD_TESTID_RE = /(?:ask|question|elicitation|approval|permission|tool-call)/i;
  const DEFAULT_TOOL_CARD_ACTION_BTN_RE = /^(?:\u8df3\u8fc7|\u7ee7\u7eed|\u63d0\u4ea4|\u53d6\u6d88|Skip|Continue|Submit|Dismiss|Cancel|Next|Back|Previous)(?:\s*[↵↩⏎→←])?$/i;
  const DEFAULT_MAIN_COMPOSER_CHROME_RE = /\b(?:Orchestrator|Gemini|Claude|GPT|Planning|Fast|Auto)\b/i;
  const DEFAULT_SEND_ARIA_RE = /send|\u53d1\u9001|\u767c\u9001/i;

  function hasCollectionValue(collection, value) {
    if (!collection || !value) return false;
    if (typeof collection.has === 'function') return collection.has(value);
    if (Array.isArray(collection)) return collection.includes(value);
    return false;
  }

  function hasAnyClassMatch(className, stopClasses) {
    if (!className || !stopClasses) return false;
    const parts = String(className).split(/\s+/);
    for (const part of parts) {
      if (part && hasCollectionValue(stopClasses, part)) return true;
    }
    return false;
  }

  function hasMainComposerToolbarChrome(container, options) {
    if (!container || typeof container.querySelectorAll !== 'function') return false;
    try {
      const opts = options && typeof options === 'object' ? options : {};
      const buttonSelector = typeof opts.buttonSelector === 'string' && opts.buttonSelector
        ? opts.buttonSelector
        : 'button';
      const checkTestIdAndAria = opts.checkTestIdAndAria !== false;
      const mainComposerChromeRe = opts.mainComposerChromeRe instanceof RegExp
        ? opts.mainComposerChromeRe
        : DEFAULT_MAIN_COMPOSER_CHROME_RE;

      const btns = Array.from(container.querySelectorAll(buttonSelector) || []);
      let modelHits = 0;
      for (const b of btns) {
        if (checkTestIdAndAria) {
          const tid = String(b?.getAttribute?.('data-testid') || '').trim().toLowerCase();
          const aria = String(b?.getAttribute?.('aria-label') || '').trim();
          if (
            tid === 'send-button'
            || tid.includes('model')
            || tid.includes('mode-selector')
            || DEFAULT_SEND_ARIA_RE.test(aria)
          ) {
            return true;
          }
        }
        const txt = String(b?.textContent || '').trim();
        if (txt && mainComposerChromeRe.test(txt)) {
          modelHits += 1;
          if (modelHits >= 2) return true;
        }
      }
    } catch { }
    return false;
  }

  function isInlineConversationToolCardInput(node, options) {
    if (!node || node.nodeType !== 1) return false;
    try {
      const opts = options && typeof options === 'object' ? options : {};
      const excludeSideQuestionTab = opts.excludeSideQuestionTab !== false;
      const toolCardTestIdRe = opts.toolCardTestIdRe instanceof RegExp
        ? opts.toolCardTestIdRe
        : DEFAULT_TOOL_CARD_TESTID_RE;
      const toolCardActionBtnRe = opts.toolCardActionBtnRe instanceof RegExp
        ? opts.toolCardActionBtnRe
        : DEFAULT_TOOL_CARD_ACTION_BTN_RE;
      const extraStopTestIds = opts.extraStopTestIds || null;
      const extraStopClasses = opts.extraStopClasses || null;
      const requireParentElement = opts.requireParentElement === true;
      const checkActionButtons = opts.checkActionButtons !== false;
      const toolbarChromeOptions = opts.toolbarChromeOptions && typeof opts.toolbarChromeOptions === 'object'
        ? opts.toolbarChromeOptions
        : opts;

      const ownerDoc = node.ownerDocument || (typeof document !== 'undefined' ? document : null);
      let scan = node;
      let depth = 0;
      while (scan && scan.nodeType === 1 && depth < 14) {
        const tid = String(scan.getAttribute?.('data-testid') || '').trim().toLowerCase();
        if (tid === 'conversation-view' || scan === ownerDoc?.body || scan === ownerDoc?.documentElement) break;
        if (
          tid === 'agent-response'
          || tid === 'assistant-message'
          || tid === 'user-message'
          || tid === 'user-input-step'
          || (tid && (!excludeSideQuestionTab || tid !== 'side-question-tab-conversation') && toolCardTestIdRe.test(tid))
          || scan.getAttribute?.('data-turn-index') !== null
          || scan.getAttribute?.('data-message-id') !== null
          || scan.getAttribute?.('data-bubble-side') !== null
          || scan.getAttribute?.('data-message-author-role') !== null
        ) {
          return true;
        }
        scan = scan.parentElement;
        depth += 1;
      }

      let cur = node;
      let hops = 0;
      while (cur && cur.nodeType === 1 && hops < 8) {
        if (requireParentElement) {
          const curTag = String(cur.tagName || '').toUpperCase();
          if (curTag === 'BODY' || curTag === 'HTML' || !cur.parentElement) break;
        }
        if (cur === ownerDoc?.body || cur === ownerDoc?.documentElement) break;
        const curTid = String(cur.getAttribute?.('data-testid') || '').trim().toLowerCase();
        if (
          curTid === 'conversation-view'
          || curTid === 'autoscroll-viewport'
          || (excludeSideQuestionTab && curTid === 'side-question-tab-conversation')
          || hasCollectionValue(extraStopTestIds, curTid)
          || hasAnyClassMatch(cur.className, extraStopClasses)
        ) {
          break;
        }
        if (!hasMainComposerToolbarChrome(cur, toolbarChromeOptions) && typeof cur.querySelectorAll === 'function') {
          const choiceInputs = cur.querySelectorAll('[role="radio"], [role="checkbox"], input[type="radio"], input[type="checkbox"]');
          if (choiceInputs && choiceInputs.length >= 2) return true;
          if (checkActionButtons) {
            const btns = Array.from(cur.querySelectorAll('button') || []);
            const hasQaActionBtn = btns.some(b => toolCardActionBtnRe.test(String(b.textContent || '').replace(/\s+/g, ' ').trim()));
            if (hasQaActionBtn) {
              if (choiceInputs && choiceInputs.length >= 1) return true;
              if (cur.querySelector?.('[role="radiogroup"], [role="option"], [data-option-index]')) return true;
              const badgeEls = Array.from(cur.querySelectorAll('span, div, button') || []);
              const numberedBadges = new Set();
              for (const el of badgeEls) {
                if (el.children && el.children.length > 0) continue;
                const txt = String(el.textContent || '').trim();
                if (/^[1-9]$/.test(txt)) numberedBadges.add(txt);
              }
              if (numberedBadges.size >= 2) return true;
            }
          }
        }
        cur = cur.parentElement;
        hops += 1;
      }
    } catch { }
    return false;
  }

  const api = Object.freeze({
    DEFAULT_TOOL_CARD_TESTID_RE,
    DEFAULT_TOOL_CARD_ACTION_BTN_RE,
    DEFAULT_MAIN_COMPOSER_CHROME_RE,
    hasMainComposerToolbarChrome,
    isInlineConversationToolCardInput
  });

  try {
    if (rootScope && typeof rootScope === 'object') {
      rootScope.__AGComposerDomHeuristics = api;
    }
  } catch { }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  return api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
