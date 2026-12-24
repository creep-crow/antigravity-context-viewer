// Auto-generated from src/renderer/ui-feedback.js by scripts/build-renderer.js
(function (root) {
  'use strict';

/* @AG_SR_ANNOUNCER_START */
  const AG_LIVE_REGION_POLITE_ID = 'ag-sr-live-polite';
  const AG_LIVE_REGION_ASSERTIVE_ID = 'ag-sr-live-assertive';

  const AG_SR_ONLY_STYLE = [
    'position:absolute',
    'width:1px',
    'height:1px',
    'padding:0',
    'margin:-1px',
    'overflow:hidden',
    'clip:rect(0,0,0,0)',
    'clip-path:inset(50%)',
    'white-space:nowrap',
    'border:0',
    'pointer-events:none'
  ].join(';');

  function resolveAnnouncerDocument(docOrOpts) {
    if (docOrOpts && docOrOpts.nodeType === 9) return docOrOpts;
    if (docOrOpts && typeof docOrOpts === 'object') {
      if (docOrOpts.document && docOrOpts.document.nodeType === 9) return docOrOpts.document;
      if (docOrOpts.ownerDocument && docOrOpts.ownerDocument.nodeType === 9) return docOrOpts.ownerDocument;
      if (docOrOpts.root?.ownerDocument?.nodeType === 9) return docOrOpts.root.ownerDocument;
      if (docOrOpts.root?.nodeType === 9) return docOrOpts.root;
    }
    return typeof document !== 'undefined' ? document : null;
  }

  function applySrOnlyStyles(node) {
    if (!node) return;
    try {
      if (node.style) {
        if (typeof node.style.cssText === 'string') {
          node.style.cssText = AG_SR_ONLY_STYLE;
        } else {
          node.style.position = 'absolute';
          node.style.width = '1px';
          node.style.height = '1px';
          node.style.padding = '0';
          node.style.margin = '-1px';
          node.style.overflow = 'hidden';
          node.style.clip = 'rect(0, 0, 0, 0)';
          node.style.clipPath = 'inset(50%)';
          node.style.whiteSpace = 'nowrap';
          node.style.border = '0';
          node.style.pointerEvents = 'none';
        }
      }
    } catch { }
  }

  function createOrSyncLiveRegion(docObj, id, role, politeness) {
    let region = typeof docObj.getElementById === 'function' ? docObj.getElementById(id) : null;
    if (!region && typeof docObj.createElement === 'function') {
      region = docObj.createElement('div');
      region.id = id;
      region.className = 'ag-sr-only sr-only';
      if (typeof markPluginOwnedNode === 'function') {
        try { markPluginOwnedNode(region); } catch { }
      } else if (typeof globalThis !== 'undefined' && typeof globalThis.__AG_MARK_PLUGIN_NODE__ === 'function') {
        try { globalThis.__AG_MARK_PLUGIN_NODE__(region); } catch { }
      } else {
        try { region.setAttribute?.('data-ag-plugin-i18n', 'true'); } catch { }
        try { region.classList?.add?.('ag-i18n-skip-editor-instance'); } catch { }
      }
      region.setAttribute?.('data-ag-live-region', politeness);
      (docObj.body || docObj.documentElement)?.appendChild?.(region);
    }
    if (!region) return null;
    try { region.setAttribute?.('role', role); } catch { }
    try { region.setAttribute?.('aria-live', politeness); } catch { }
    try { region.setAttribute?.('aria-atomic', 'true'); } catch { }
    try { region.hidden = false; } catch { }
    try { region.removeAttribute?.('hidden'); } catch { }
    try { region.removeAttribute?.('aria-hidden'); } catch { }
    applySrOnlyStyles(region);
    return region;
  }

  function ensureLiveRegions(docOrOpts) {
    try {
      const docObj = resolveAnnouncerDocument(docOrOpts);
      if (!docObj || typeof docObj.createElement !== 'function') {
        return { polite: null, assertive: null };
      }
      const polite = createOrSyncLiveRegion(docObj, AG_LIVE_REGION_POLITE_ID, 'status', 'polite');
      const assertive = createOrSyncLiveRegion(docObj, AG_LIVE_REGION_ASSERTIVE_ID, 'alert', 'assertive');
      return { polite, assertive };
    } catch {
      return { polite: null, assertive: null };
    }
  }

  function resolveAnnouncementPoliteness(opts = {}) {
    if (opts.assertive === true) return 'assertive';
    const explicit = String(opts.politeness || '').trim().toLowerCase();
    if (explicit === 'assertive' || explicit === 'polite') return explicit;
    const tone = String(opts.tone || 'info').trim().toLowerCase();
    if (tone === 'err' || tone === 'error' || tone === 'danger' || tone === 'fail' || tone === 'failed') {
      return 'assertive';
    }
    return 'polite';
  }

  function hasNativeLiveRegion(node) {
    if (!node || typeof node.getAttribute !== 'function') return false;
    try {
      const role = String(node.getAttribute('role') || '').trim().toLowerCase();
      if (role === 'status' || role === 'alert' || role === 'log') return true;
      const live = String(node.getAttribute('aria-live') || '').trim().toLowerCase();
      if (live === 'polite' || live === 'assertive') return true;
    } catch { }
    return false;
  }

  function cancelPendingLiveRegionUpdate(region, winObj) {
    if (!region) return;
    if (region._agSrRafId != null) {
      try {
        if (typeof winObj?.cancelAnimationFrame === 'function') winObj.cancelAnimationFrame(region._agSrRafId);
        else if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(region._agSrRafId);
      } catch { }
      region._agSrRafId = null;
    }
    if (region._agSrTimerId != null) {
      try { clearTimeout(region._agSrTimerId); } catch { }
      region._agSrTimerId = null;
    }
  }

  function announceStatus(message, optsOrTone = {}) {
    try {
      const cleanMsg = String(message ?? '').trim();
      if (!cleanMsg) return false;
      const opts = typeof optsOrTone === 'string' ? { tone: optsOrTone } : (optsOrTone || {});
      const docObj = resolveAnnouncerDocument(opts);
      const regions = ensureLiveRegions(docObj);
      const politeness = resolveAnnouncementPoliteness(opts);
      const region = politeness === 'assertive' ? regions.assertive : regions.polite;
      if (!region) return false;
      const winObj = docObj?.defaultView || (typeof window !== 'undefined' ? window : null);
      cancelPendingLiveRegionUpdate(region, winObj);
      const isRepeat = region.textContent === cleanMsg || region._agSrLastMessage === cleanMsg;
      region._agSrLastMessage = cleanMsg;
      if (isRepeat) {
        region.textContent = '';
        const commit = () => {
          region._agSrRafId = null;
          region._agSrTimerId = null;
          if (region._agSrLastMessage === cleanMsg) {
            region.textContent = cleanMsg;
          }
        };
        if (typeof winObj?.requestAnimationFrame === 'function') {
          region._agSrRafId = winObj.requestAnimationFrame(commit);
        } else if (typeof requestAnimationFrame === 'function') {
          region._agSrRafId = requestAnimationFrame(commit);
        } else {
          region._agSrTimerId = setTimeout(commit, 16);
        }
      } else {
        region.textContent = cleanMsg;
      }
      return true;
    } catch {
      return false;
    }
  }

  function setFeedbackMessage(targetEl, message, opts = {}) {
    try {
      const cfg = typeof opts === 'string' ? { tone: opts } : (opts || {});
      const cleanMsg = String(message ?? '').trim();
      const hasMessage = Boolean(cleanMsg);
      const textTarget = cfg.textTarget || targetEl;
      const hideMode = cfg.hideMode || 'hidden';
      const displayValue = cfg.displayValue || 'block';
      const tone = cfg.tone || 'info';
      const sig = hasMessage ? `${tone}|${cfg.signature !== undefined ? String(cfg.signature) : cleanMsg}` : '';

      let prevSig = '';
      let wasHidden = false;
      if (targetEl) {
        try {
          prevSig = targetEl.dataset ? String(targetEl.dataset.agFeedbackSig || '') : String(targetEl.getAttribute?.('data-ag-feedback-sig') || '');
        } catch { }
        wasHidden = hideMode === 'display'
          ? Boolean(targetEl.style && (targetEl.style.display === 'none' || !targetEl.style.display))
          : Boolean(targetEl.hidden);

        if (textTarget) {
          if (typeof cfg.html === 'string') {
            textTarget.innerHTML = cfg.html;
          } else {
            textTarget.textContent = cleanMsg;
          }
        }
        if (hideMode === 'display') {
          if (targetEl.style) targetEl.style.display = hasMessage ? displayValue : 'none';
          if (hasMessage && targetEl.hidden === true) targetEl.hidden = false;
        } else if (hideMode === 'hidden') {
          targetEl.hidden = !hasMessage;
        }
        try {
          if (targetEl.dataset) targetEl.dataset.agFeedbackSig = sig;
          else if (hasMessage) targetEl.setAttribute?.('data-ag-feedback-sig', sig);
          else targetEl.removeAttribute?.('data-ag-feedback-sig');
        } catch { }
      }

      if (!hasMessage || cfg.announce === false) return false;
      if (hasNativeLiveRegion(targetEl) || (textTarget && textTarget !== targetEl && hasNativeLiveRegion(textTarget))) {
        return false;
      }
      if (cfg.dedupe === true && !wasHidden && prevSig === sig) {
        return false;
      }
      const spokenText = cfg.announceText !== undefined
        ? String(cfg.announceText || '').trim()
        : (typeof cfg.html === 'string' && textTarget ? String(textTarget.textContent || '').trim() : cleanMsg);
      if (!spokenText) return false;
      const docObj = cfg.document || targetEl?.ownerDocument || textTarget?.ownerDocument || (typeof document !== 'undefined' ? document : null);
      return announceStatus(spokenText, {
        tone,
        politeness: cfg.politeness,
        assertive: cfg.assertive,
        document: docObj
      });
    } catch {
      return false;
    }
  }
  /* @AG_SR_ANNOUNCER_END */

  const api = {
    AG_LIVE_REGION_POLITE_ID,
    AG_LIVE_REGION_ASSERTIVE_ID,
    ensureLiveRegions,
    announceStatus,
    setFeedbackMessage
  };

  try {
    if (root) {
      root.__agEnsureLiveRegions = ensureLiveRegions;
      root.__agAnnounceStatus = announceStatus;
      root.__agSetFeedbackMessage = setFeedbackMessage;
      root.__AG_SR_ANNOUNCER__ = api;
    }
  } catch { }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  if (typeof document !== 'undefined') {
    const mountNow = () => { try { ensureLiveRegions(document); } catch { } };
    if (document.body || document.readyState === 'interactive' || document.readyState === 'complete') {
      mountNow();
    } else if (typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', mountNow, { once: true });
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
