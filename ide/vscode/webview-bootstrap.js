(function () {
  'use strict';

  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  let bootConfig = {};
  try {
    const raw = document.getElementById('ag-ide-boot-config')?.textContent || '{}';
    bootConfig = JSON.parse(raw);
  } catch { }
  try {
    const rawLocales = document.getElementById('ag-ide-panel-locales')?.textContent || '';
    if (rawLocales) {
      const parsedLocales = JSON.parse(rawLocales);
      if (parsedLocales && typeof parsedLocales === 'object') {
        window.__AG_IDE_PANEL_LOCALES__ = Object.assign({}, window.__AG_IDE_PANEL_LOCALES__ || {}, parsedLocales);
      }
    }
  } catch { }

  const localeStrings = bootConfig.i18n && typeof bootConfig.i18n === 'object' ? bootConfig.i18n : {};
  function msg(key, params) {
    let text = typeof localeStrings[key] === 'string' ? localeStrings[key] : key;
    if (params && typeof params === 'object') {
      text = text.replace(/\{(\w+)\}/g, (_, k) => (params[k] !== undefined && params[k] !== null ? String(params[k]) : ''));
    }
    return text;
  }

  let currentSessionId = typeof bootConfig.activeSessionId === 'string' ? bootConfig.activeSessionId : null;
  let pinnedSessionId = typeof bootConfig.pinnedSessionId === 'string' && bootConfig.pinnedSessionId.trim()
    ? bootConfig.pinnedSessionId.trim()
    : null;
  let currentSessions = Array.isArray(bootConfig.initialSessions) ? bootConfig.initialSessions : [];
  let isConnected = Boolean(bootConfig.connected);
  let workspaceUnmatched = Boolean(bootConfig.workspaceUnmatched);
  let noWorkspaceFolder = Boolean(bootConfig.noWorkspaceFolder);
  let desiredPanel = ['context', 'quota', 'tokens'].includes(bootConfig.defaultPanel)
    ? bootConfig.defaultPanel
    : 'context';
  let pendingReqSeq = 0;
  let filesDrawerReqSeq = 0;
  const pendingRequests = new Map();
  let bootSettled = false;
  let bootWatcherTimer = null;
  let domObserver = null;
  let spinClearTimer = null;

  const EMBED_STYLE_CSS = `
    :host {
      position: relative !important;
      display: block !important;
      width: 100% !important;
      height: 100% !important;
      padding: 0 !important;
      margin: 0 !important;
      box-sizing: border-box !important;
      overflow: hidden !important;
    }
    #panel,
    #panel-tokens,
    #panel-tokens.cost-compact-view,
    #panel-tokens.requests-wide-view,
    #panel-quota {
      position: absolute !important;
      top: 0 !important;
      left: 0 !important;
      right: 0 !important;
      bottom: 0 !important;
      width: 100% !important;
      max-width: 100% !important;
      min-width: 0 !important;
      height: auto !important;
      max-height: none !important;
      margin: 0 !important;
      border-radius: 0 !important;
      border: none !important;
      box-shadow: none !important;
      overflow-y: auto !important;
      overflow-x: hidden !important;
      transform: none !important;
      --ag-bg-panel-default: var(--vscode-sideBar-background, var(--vscode-editor-background, #141416));
    }
    #badge-overflow,
    #close,
    #close-tokens,
    #close-quota,
    #badge-dock-wake,
    #btn-dock-page-back,
    #tab-ctx-models,
    #pane-ctx-models,
    #btn-goto-model-settings,
    #enhance-preset-card,
    #client-brand-lang-card,
    #enhance-prompt-card,
    #rehydrate-hook-card,
    #anti-silence-nudge-card,
    #chinese-i18n-drawer,
    #proxy-notun-drawer,
    #row-panel-dock-mode,
    #dock-quick-open-actions,
    #settings-about-update-card,
    #btn-restart-host,
    #btn-apply-update,
    #btn-update-restart,
    #btn-quota-banner-restart,
    #quota-accounts-section .quota-subcard,
    #row-code-block-collapse,
    #context-unlock-drawer,
    #color-fxGlow,
    #swatch-fxGlow,
    #reset-fxGlow {
      display: none !important;
    }
    .switch-pill-btn:disabled {
      opacity: 0.42 !important;
      cursor: not-allowed !important;
    }
    #pane-ctx-session .ctx-collab-main-split,
    #pane-ctx-session .ctx-collab-receipt-split {
      align-items: start;
    }
    #pane-ctx-session .ctx-collab-right-col {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    #pane-ctx-session .ctx-collab-topology-list,
    #pane-ctx-session .ctx-collab-swimlane,
    #pane-ctx-session .ctx-collab-tasks,
    #pane-ctx-session .ctx-collab-receipt-stream,
    #pane-ctx-session .ctx-collab-receipt-detail {
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
      padding-right: 4px;
    }
    #pane-ctx-session .ctx-collab-topology-list {
      max-height: 300px;
    }
    #pane-ctx-session .ctx-collab-swimlane {
      max-height: 240px;
    }
    #pane-ctx-session .ctx-collab-tasks {
      max-height: 200px;
    }
    #pane-ctx-session .ctx-collab-receipt-stream,
    #pane-ctx-session .ctx-collab-receipt-detail {
      max-height: 220px;
    }
  `;

  function postToHost(payload) {
    if (vscode && typeof vscode.postMessage === 'function') {
      vscode.postMessage(payload);
    }
  }

  function syncViewTabs(panelName) {
    const clean = ['context', 'quota', 'tokens'].includes(panelName) ? panelName : 'context';
    const tabs = document.querySelectorAll('#ag-ide-view-tabs [data-ide-panel]');
    for (const btn of tabs) {
      const active = btn.getAttribute('data-ide-panel') === clean;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.tabIndex = active ? 0 : -1;
      btn.setAttribute('tabindex', active ? '0' : '-1');
    }
  }

  function resolveAutoSessionId() {
    if (!Array.isArray(currentSessions) || currentSessions.length === 0) return null;
    const matched = currentSessions.find(s => s && s.workspaceMatched && s.id);
    if (matched) return matched.id;
    if (noWorkspaceFolder || workspaceUnmatched) return null;
    return currentSessions.find(s => s && s.id)?.id || null;
  }

  function syncConnectionBanner(state) {
    const banner = document.getElementById('ag-ide-conn-banner');
    if (!banner) return;
    if (state === 'connected') {
      banner.setAttribute('data-state', 'connected');
      banner.hidden = true;
      return;
    }
    const titleEl = document.getElementById('ag-ide-conn-banner-title');
    const descEl = document.getElementById('ag-ide-conn-banner-desc');
    let title = msg('webview.connBannerWaitingTitle');
    let desc = msg('webview.connBannerWaitingDesc');
    if (state === 'unmatched') {
      if (noWorkspaceFolder) {
        title = msg('webview.connBannerNoFolderTitle');
        desc = msg('webview.connBannerNoFolderDesc');
      } else {
        title = msg('webview.connBannerUnmatchedTitle');
        desc = msg('webview.connBannerUnmatchedDesc');
      }
    }
    banner.setAttribute('data-state', state);
    if (titleEl) titleEl.textContent = title;
    if (descEl) descEl.textContent = desc;
    banner.hidden = false;
  }

  function syncStatusDot() {
    const dot = document.getElementById('ag-ide-status-dot');
    let state = 'waiting';
    let label = msg('webview.statusWaiting');
    if (isConnected) {
      if ((workspaceUnmatched || noWorkspaceFolder) && !pinnedSessionId && !currentSessionId) {
        state = 'unmatched';
        label = msg('webview.statusUnmatched');
      } else {
        state = 'connected';
        label = msg('webview.statusConnected');
      }
    }
    if (dot) {
      dot.setAttribute('data-state', state);
      dot.setAttribute('title', label);
      dot.setAttribute('aria-label', label);
    }
    syncConnectionBanner(state);
  }

  function isAnyMeterPanelVisible() {
    const host = document.getElementById('ag-context-meter');
    const root = host?.shadowRoot;
    if (!root) return false;
    return ['panel', 'panel-tokens', 'panel-quota'].some(id => {
      const node = root.getElementById(id);
      return Boolean(node && node.hidden === false);
    });
  }

  function hideBootOverlay() {
    bootSettled = true;
    if (bootWatcherTimer) {
      clearInterval(bootWatcherTimer);
      bootWatcherTimer = null;
    }
    const overlay = document.getElementById('ag-ide-boot-overlay');
    if (overlay) {
      overlay.classList.remove('is-error');
      overlay.hidden = true;
    }
  }

  function showBootError(errText) {
    if (bootSettled) return;
    if (bootWatcherTimer) {
      clearInterval(bootWatcherTimer);
      bootWatcherTimer = null;
    }
    const overlay = document.getElementById('ag-ide-boot-overlay');
    const textEl = document.getElementById('ag-ide-boot-text');
    const retryEl = document.getElementById('ag-ide-boot-retry');
    if (overlay) {
      overlay.classList.add('is-error');
      overlay.hidden = false;
    }
    if (textEl) {
      textEl.textContent = errText || overlay?.getAttribute('data-error-text') || msg('webview.bootError');
    }
    if (retryEl) {
      retryEl.hidden = false;
    }
  }

  function renderSessionOptions() {
    const sel = document.getElementById('ag-ide-session-select');
    if (!sel) return;
    sel.textContent = '';

    if (!Array.isArray(currentSessions) || currentSessions.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      if (noWorkspaceFolder && !pinnedSessionId) {
        opt.textContent = msg('webview.noFolder');
      } else if (workspaceUnmatched && !pinnedSessionId) {
        opt.textContent = msg('webview.noWorkspaceSession');
      } else {
        opt.textContent = msg('webview.noSession');
      }
      sel.appendChild(opt);
      return;
    }

    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    if (noWorkspaceFolder && !pinnedSessionId) {
      autoOpt.textContent = msg('webview.noFolder');
    } else if (workspaceUnmatched && !pinnedSessionId) {
      autoOpt.textContent = msg('webview.noWorkspaceSession');
    } else {
      const activeSess = currentSessions.find(s => s && s.id === currentSessionId) || null;
      const activeTitle = activeSess?.title
        || (activeSess?.id ? `Session ${String(activeSess.id).slice(0, 8)}` : msg('webview.currentSession'));
      autoOpt.textContent = msg('webview.autoTrackFmt', { title: activeTitle });
    }
    autoOpt.selected = !pinnedSessionId;
    sel.appendChild(autoOpt);

    for (const sess of currentSessions) {
      const opt = document.createElement('option');
      opt.value = sess.id || '';
      const prefix = sess.workspaceMatched ? '★ ' : '';
      const title = sess.title || `Session ${String(sess.id || '').slice(0, 8)}`;
      opt.textContent = `${prefix}${title}`;
      if (pinnedSessionId && sess.id === pinnedSessionId) {
        opt.selected = true;
      }
      sel.appendChild(opt);
    }
  }

  function flattenInventoryItems(inventory) {
    if (!inventory || typeof inventory !== 'object') return [];
    const items = [];
    const seen = new Set();
    const pushItem = (raw, tag) => {
      if (!raw || !raw.itemId || seen.has(raw.itemId)) return;
      seen.add(raw.itemId);
      items.push({
        itemId: raw.itemId,
        label: raw.name || raw.label || raw.itemId,
        meta: raw.scopeLabel || raw.server || tag
      });
    };
    for (const f of (inventory.memoryFiles || [])) pushItem(f, 'Memory');
    for (const s of (inventory.skills || [])) pushItem(s, 'Skill');
    for (const m of (inventory.mcpInstructions || [])) pushItem(m, 'MCP');
    for (const m of (inventory.mcpServers || [])) {
      if (m?.itemId) pushItem(m, 'MCP');
      for (const tool of (m?.tools || [])) pushItem(tool, m.name || 'MCP');
    }
    return items;
  }

  function clearContextFileOpenError() {
    const errEl = document.getElementById('ag-ide-files-open-error');
    const textEl = document.getElementById('ag-ide-files-open-error-text');
    if (textEl) textEl.textContent = '';
    if (errEl) errEl.hidden = true;
  }

  function showContextFileOpenError(fileName) {
    const errEl = document.getElementById('ag-ide-files-open-error');
    const textEl = document.getElementById('ag-ide-files-open-error-text');
    if (!errEl) return;
    const safeName = String(fileName || '').trim() || msg('webview.filesToggle');
    if (textEl) {
      textEl.textContent = msg('webview.filesOpenError', { name: safeName });
    }
    errEl.hidden = false;
  }

  function renderContextFilesLoading() {
    const listEl = document.getElementById('ag-ide-files-list');
    const countEl = document.getElementById('ag-ide-files-count');
    if (!listEl) return;
    listEl.textContent = '';
    if (countEl) countEl.textContent = '';

    const row = document.createElement('div');
    row.className = 'ag-ide-files-loading';
    row.setAttribute('role', 'status');

    const spinner = document.createElement('span');
    spinner.className = 'ag-ide-files-spinner';
    spinner.setAttribute('aria-hidden', 'true');

    const text = document.createElement('span');
    text.textContent = msg('webview.filesLoading');

    row.appendChild(spinner);
    row.appendChild(text);
    listEl.appendChild(row);
  }

  function renderContextFilesError() {
    const listEl = document.getElementById('ag-ide-files-list');
    const countEl = document.getElementById('ag-ide-files-count');
    if (!listEl) return;
    listEl.textContent = '';
    if (countEl) {
      countEl.textContent = isConnected
        ? msg('webview.filesStatusError')
        : msg('webview.filesStatusOffline');
    }

    const row = document.createElement('div');
    row.className = 'ag-ide-files-error';
    row.setAttribute('role', 'alert');

    const msgWrap = document.createElement('div');
    msgWrap.className = 'ag-ide-files-error-msg';

    if (typeof document.createElementNS === 'function') {
      const svgNS = 'http://www.w3.org/2000/svg';
      const icon = document.createElementNS(svgNS, 'svg');
      icon.setAttribute('class', 'ag-ide-files-error-icon');
      icon.setAttribute('viewBox', '0 0 16 16');
      icon.setAttribute('fill', 'none');
      icon.setAttribute('stroke', 'currentColor');
      icon.setAttribute('stroke-width', '1.4');
      icon.setAttribute('stroke-linecap', 'round');
      icon.setAttribute('stroke-linejoin', 'round');
      icon.setAttribute('aria-hidden', 'true');
      const circle = document.createElementNS(svgNS, 'circle');
      circle.setAttribute('cx', '8');
      circle.setAttribute('cy', '8');
      circle.setAttribute('r', '6');
      const line = document.createElementNS(svgNS, 'path');
      line.setAttribute('d', 'M8 5v3.5');
      const dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('cx', '8');
      dot.setAttribute('cy', '11');
      dot.setAttribute('r', '0.6');
      dot.setAttribute('fill', 'currentColor');
      dot.setAttribute('stroke', 'none');
      icon.appendChild(circle);
      icon.appendChild(line);
      icon.appendChild(dot);
      msgWrap.appendChild(icon);
    }

    const text = document.createElement('span');
    text.textContent = isConnected
      ? msg('webview.filesLoadError')
      : msg('webview.filesOfflineError');

    msgWrap.appendChild(text);

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'ag-ide-banner-btn ag-ide-files-retry';
    retryBtn.textContent = msg('webview.retryBtn');
    retryBtn.addEventListener('click', () => {
      void refreshContextFilesDrawer();
    });

    row.appendChild(msgWrap);
    row.appendChild(retryBtn);
    listEl.appendChild(row);
  }

  function renderContextFilesList(inventory) {
    const listEl = document.getElementById('ag-ide-files-list');
    const countEl = document.getElementById('ag-ide-files-count');
    if (!listEl) return;
    clearContextFileOpenError();
    listEl.textContent = '';

    const items = flattenInventoryItems(inventory);
    if (countEl) {
      countEl.textContent = msg('webview.filesCount', { count: items.length });
    }
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ag-ide-files-empty';
      empty.textContent = msg('webview.filesEmpty');
      listEl.appendChild(empty);
      return;
    }

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ag-ide-file-item';
      btn.dataset.itemId = item.itemId;
      btn.title = `${item.label} — ${msg('webview.filesOpenHint')}`;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'ag-ide-file-name';
      nameSpan.textContent = item.label;

      const metaSpan = document.createElement('span');
      metaSpan.className = 'ag-ide-file-meta';
      metaSpan.textContent = item.meta || '';

      btn.appendChild(nameSpan);
      btn.appendChild(metaSpan);
      btn.addEventListener('click', async () => {
        clearContextFileOpenError();
        try {
          const res = await window.__AGContextMeterHostTransport.invoke('/open-context-item', {
            itemId: item.itemId
          });
          if (!res || !res.ok) {
            showContextFileOpenError(item.label);
          }
        } catch {
          showContextFileOpenError(item.label);
        }
      });
      listEl.appendChild(btn);
    }
  }

  async function refreshContextFilesDrawer() {
    const reqSeq = ++filesDrawerReqSeq;
    clearContextFileOpenError();
    renderContextFilesLoading();
    try {
      const res = await window.__AGContextMeterHostTransport.invoke('/context-env-inventory', {});
      if (reqSeq !== filesDrawerReqSeq) return;
      if (res && res.ok && res.inventory) {
        renderContextFilesList(res.inventory);
      } else {
        renderContextFilesError();
      }
    } catch {
      if (reqSeq !== filesDrawerReqSeq) return;
      renderContextFilesError();
    }
  }

  function closeContextFilesDrawer(restoreFocus = false) {
    const filesBtn = document.getElementById('ag-ide-btn-files');
    const filesDrawer = document.getElementById('ag-ide-files-drawer');
    filesDrawerReqSeq += 1;
    clearContextFileOpenError();
    if (filesDrawer) filesDrawer.hidden = true;
    if (filesBtn) {
      filesBtn.setAttribute('aria-pressed', 'false');
      if (restoreFocus && typeof filesBtn.focus === 'function') {
        try { filesBtn.focus({ preventScroll: true }); } catch { try { filesBtn.focus(); } catch { } }
      }
    }
  }

  function parseCssColorRgba(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s) return null;
    const hexMatch = s.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    if (hexMatch) {
      const h = hexMatch[1];
      if (h.length === 3 || h.length === 4) {
        const r = parseInt(h[0] + h[0], 16);
        const g = parseInt(h[1] + h[1], 16);
        const b = parseInt(h[2] + h[2], 16);
        const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
        return { r, g, b, a };
      }
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return { r, g, b, a };
    }
    const rgbMatch = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
    if (rgbMatch) {
      return {
        r: Math.max(0, Math.min(255, Number(rgbMatch[1]))),
        g: Math.max(0, Math.min(255, Number(rgbMatch[2]))),
        b: Math.max(0, Math.min(255, Number(rgbMatch[3]))),
        a: rgbMatch[4] !== undefined ? Math.max(0, Math.min(1, Number(rgbMatch[4]))) : 1
      };
    }
    return null;
  }

  function compositeRgbaOverRgb(fg, bg) {
    const a = fg && Number.isFinite(fg.a) ? fg.a : 1;
    const base = bg || { r: 20, g: 20, b: 22, a: 1 };
    if (!fg) return { r: base.r, g: base.g, b: base.b, a: 1 };
    return {
      r: Math.round(fg.r * a + base.r * (1 - a)),
      g: Math.round(fg.g * a + base.g * (1 - a)),
      b: Math.round(fg.b * a + base.b * (1 - a)),
      a: 1
    };
  }

  function relativeLuminance(rgb) {
    const lin = (c) => {
      const s = Math.max(0, Math.min(255, c)) / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
  }

  function contrastRatio(fgRgb, bgRgb) {
    const l1 = relativeLuminance(fgRgb);
    const l2 = relativeLuminance(bgRgb);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  function pickContrastColorHex(candidates, bgRgb, minRatio = 4.5) {
    let bestHex = candidates[0];
    let bestRatio = -1;
    for (const hex of candidates) {
      const parsed = parseCssColorRgba(hex);
      if (!parsed) continue;
      const ratio = contrastRatio(compositeRgbaOverRgb(parsed, bgRgb), bgRgb);
      if (ratio >= minRatio) return hex;
      if (ratio > bestRatio) {
        bestRatio = ratio;
        bestHex = hex;
      }
    }
    return bestHex;
  }

  function isLightVsCodeTheme() {
    const cls = document.body?.classList;
    if (cls && (cls.contains('vscode-light') || cls.contains('vscode-high-contrast-light'))) {
      return true;
    }
    if (cls && (cls.contains('vscode-dark') || cls.contains('vscode-high-contrast'))) {
      return false;
    }
    const rootStyle = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
    const rawBg = rootStyle
      ? (rootStyle.getPropertyValue('--vscode-sideBar-background').trim()
        || rootStyle.getPropertyValue('--vscode-editor-background').trim()
        || rootStyle.getPropertyValue('--background').trim())
      : '';
    const parsedBg = parseCssColorRgba(rawBg);
    if (parsedBg) {
      return relativeLuminance(parsedBg) > 0.45;
    }
    return false;
  }

  function isMotionReducedOrLite() {
    const root = document.documentElement;
    if (!root || typeof root.getAttribute !== 'function') return false;
    return (
      root.getAttribute('data-ag-lite-mode') === '1'
      || root.getAttribute('data-ag-reduced-motion') === '1'
      || root.getAttribute('data-ag-hidden') === '1'
    );
  }

  function syncMotionAndLiteModeState() {
    const root = document.documentElement;
    if (!root) return;
    const host = document.getElementById('ag-context-meter');
    const rootGetAttr = typeof root.getAttribute === 'function' ? (k) => root.getAttribute(k) : () => null;
    const hostGetAttr = host && typeof host.getAttribute === 'function' ? (k) => host.getAttribute(k) : () => null;
    const liteActive = Boolean(
      bootConfig?.liteMode === true
      || window.__AGContextMeterSettings?.liteMode === true
      || hostGetAttr('data-lite-mode') === '1'
      || rootGetAttr('data-ag-lite-mode-override') === '1'
    );
    let reducedMotion = false;
    try {
      reducedMotion = Boolean(
        typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)')?.matches
      );
    } catch { }
    const hiddenNow = Boolean(document.hidden);
    if (typeof root.setAttribute === 'function') {
      root.setAttribute('data-ag-lite-mode', liteActive ? '1' : '0');
      root.setAttribute('data-ag-reduced-motion', reducedMotion ? '1' : '0');
      root.setAttribute('data-ag-hidden', hiddenNow ? '1' : '0');
    }
    if (liteActive || reducedMotion || hiddenNow) {
      const refreshBtn = document.getElementById('ag-ide-btn-refresh');
      if (refreshBtn && refreshBtn.classList) refreshBtn.classList.remove('is-spinning');
      if (spinClearTimer) {
        clearTimeout(spinClearTimer);
        spinClearTimer = null;
      }
    }
  }

  function syncThemeToMeterHost(host) {
    const isLight = isLightVsCodeTheme();
    const root = document.documentElement;
    if (root) {
      try {
        if (typeof root.setAttribute === 'function') {
          root.setAttribute('data-theme', isLight ? 'light' : 'dark');
        }
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(document.body || root) : null;
        const readVar = (name) => (cs && typeof cs.getPropertyValue === 'function' ? cs.getPropertyValue(name).trim() : '');
        const fallbackBaseRgb = isLight ? { r: 255, g: 255, b: 255, a: 1 } : { r: 20, g: 20, b: 22, a: 1 };
        const baseBg = parseCssColorRgba(
          readVar('--vscode-sideBar-background')
          || readVar('--vscode-editor-background')
          || readVar('--background')
        ) || fallbackBaseRgb;
        const warnBgParsed = parseCssColorRgba(readVar('--vscode-inputValidation-warningBackground'))
          || (isLight ? { r: 254, g: 243, b: 226, a: 1 } : { r: 245, g: 158, b: 11, a: 0.16 });
        const warnSurface = compositeRgbaOverRgb(warnBgParsed, baseBg);
        const errBgParsed = parseCssColorRgba(readVar('--vscode-inputValidation-errorBackground'))
          || (isLight ? { r: 253, g: 236, b: 236, a: 1 } : { r: 239, g: 68, b: 68, a: 0.16 });
        const errSurface = compositeRgbaOverRgb(errBgParsed, baseBg);

        const rawFg = readVar('--vscode-foreground');
        const rawDesc = readVar('--vscode-descriptionForeground');
        const rawErr = readVar('--vscode-errorForeground');
        const fgCandidates = [rawFg, isLight ? '#1f2328' : '#eceef2', '#000000', '#ffffff'].filter(Boolean);
        const descCandidates = [rawDesc, rawFg, isLight ? '#3b3f46' : '#d6dbe5', isLight ? '#1f2328' : '#f4f5f7'].filter(Boolean);
        const errCandidates = [rawErr, isLight ? '#991b1b' : '#fca5a5', isLight ? '#7f1d1d' : '#fecaca', isLight ? '#1f2328' : '#ffffff'].filter(Boolean);

        const safeHostFg = pickContrastColorHex(fgCandidates, baseBg, 4.5);
        const safeHostMuted = pickContrastColorHex(descCandidates, baseBg, 4.5);
        const safeBannerFg = pickContrastColorHex(fgCandidates, warnSurface, 4.5);
        const safeBannerDescFg = pickContrastColorHex(descCandidates, warnSurface, 4.5);
        const safeErrFg = pickContrastColorHex(errCandidates, errSurface, 4.5);
        const safeDrawerErrFg = pickContrastColorHex(descCandidates, baseBg, 4.5);

        if (root.style && typeof root.style.setProperty === 'function') {
          root.style.setProperty('--ag-host-fg', safeHostFg);
          root.style.setProperty('--ag-host-muted', safeHostMuted);
          root.style.setProperty('--ag-ide-banner-fg', safeBannerFg);
          root.style.setProperty('--ag-ide-banner-desc-fg', safeBannerDescFg);
          root.style.setProperty('--ag-ide-error-fg', safeErrFg);
          root.style.setProperty('--ag-ide-drawer-error-fg', safeDrawerErrFg);
        }
      } catch { }
    }
    if (!host) return;
    try {
      host.setAttribute('data-theme', isLight ? 'light' : 'dark');
    } catch { }
  }

  function openMeterPanel(target) {
    const cleanTarget = ['context', 'quota', 'tokens'].includes(target) ? target : 'context';
    desiredPanel = cleanTarget;
    syncViewTabs(cleanTarget);
    if (typeof globalThis.__AGContextMeter?.showPanel === 'function') {
      try {
        globalThis.__AGContextMeter.showPanel(cleanTarget);
        if (isAnyMeterPanelVisible()) {
          hideBootOverlay();
          return true;
        }
      } catch { }
    }
    const host = document.getElementById('ag-context-meter');
    const root = host?.shadowRoot;
    if (!root) return false;
    const btnId = cleanTarget === 'quota'
      ? 'badge-quota'
      : (cleanTarget === 'tokens' ? 'badge-tokens' : 'badge');
    const panelId = cleanTarget === 'quota'
      ? 'panel-quota'
      : (cleanTarget === 'tokens' ? 'panel-tokens' : 'panel');
    const panelNode = root.getElementById(panelId);
    const btnNode = root.getElementById(btnId);
    if (panelNode && panelNode.hidden !== false && btnNode && typeof btnNode.click === 'function') {
      btnNode.click();
    }
    if (isAnyMeterPanelVisible()) {
      hideBootOverlay();
      return true;
    }
    return false;
  }

  function ensurePanelVisible(target) {
    if (isAnyMeterPanelVisible()) {
      hideBootOverlay();
      return true;
    }
    return openMeterPanel(target || desiredPanel || bootConfig.defaultPanel || 'context');
  }

  function applyHostEmbedSetup() {
    const host = document.getElementById('ag-context-meter');
    const mount = document.getElementById('ag-ide-mount');
    if (!host) return false;
    if (mount && host.parentElement !== mount) {
      try { mount.appendChild(host); } catch { }
    }
    syncThemeToMeterHost(host);
    const root = host.shadowRoot;
    if (root && !root.getElementById('ag-ide-embed-style')) {
      const styleEl = document.createElement('style');
      styleEl.id = 'ag-ide-embed-style';
      styleEl.textContent = EMBED_STYLE_CSS;
      root.appendChild(styleEl);
    }
    if (mount && host.parentElement === mount && root && root.getElementById('ag-ide-embed-style')) {
      if (domObserver) {
        try { domObserver.disconnect(); } catch { }
        domObserver = null;
      }
      if (!bootSettled && isAnyMeterPanelVisible()) {
        hideBootOverlay();
      }
    }
    return true;
  }

  window.__AGContextMeterHostTransport = {
    backendSource: 'ide-bridge',
    version: String(bootConfig.version || ''),
    capabilities: bootConfig.capabilities || {},
    getActiveRoute() {
      if (!currentSessionId) return null;
      return { activeId: currentSessionId, panes: [currentSessionId] };
    },
    loadPanelLocale(langCode) {
      const clean = String(langCode || '').trim();
      if (!/^[a-z]{2}(?:-[A-Z]{2})?$/.test(clean) || clean === 'en' || clean === 'zh-CN' || clean === 'zh-TW') {
        return Promise.resolve(null);
      }
      const existing = window.__AG_IDE_PANEL_LOCALES__ && window.__AG_IDE_PANEL_LOCALES__[clean];
      if (existing && typeof existing === 'object') {
        return Promise.resolve(existing);
      }
      return new Promise((resolve) => {
        const reqId = `locale_${++pendingReqSeq}_${Date.now()}`;
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          pendingRequests.delete(reqId);
          resolve(null);
        }, 8000);
        pendingRequests.set(reqId, {
          resolve: res => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            pendingRequests.delete(reqId);
            const bundle = res && typeof res === 'object' ? (res.bundle || null) : null;
            if (bundle && typeof bundle === 'object') {
              window.__AG_IDE_PANEL_LOCALES__ = Object.assign({}, window.__AG_IDE_PANEL_LOCALES__ || {}, { [clean]: bundle });
            }
            resolve(bundle);
          },
          reject: () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            pendingRequests.delete(reqId);
            resolve(null);
          }
        });
        postToHost({ type: 'load-panel-locale', reqId, lang: clean });
      });
    },
    invoke(route, body, opts) {
      return new Promise((resolve, reject) => {
        if (opts?.signal?.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          return reject(err);
        }
        const reqId = `req_${++pendingReqSeq}_${Date.now()}`;
        let settled = false;
        const defaultRouteTimeoutMs = route === '/apply-update' ? 300000 : (route === '/accounts-action' ? 130000 : 30000);
        const timeoutMs = Number.isFinite(Number(opts?.timeoutMs)) ? Math.max(1000, Number(opts.timeoutMs)) : defaultRouteTimeoutMs;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          pendingRequests.delete(reqId);
          reject(new Error(`Bridge timeout for ${route}`));
        }, timeoutMs);

        const cleanup = () => {
          clearTimeout(timer);
          pendingRequests.delete(reqId);
        };

        if (opts?.signal && typeof opts.signal.addEventListener === 'function') {
          opts.signal.addEventListener('abort', () => {
            if (settled) return;
            settled = true;
            cleanup();
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        }

        pendingRequests.set(reqId, {
          resolve: val => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(val);
          },
          reject: err => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          }
        });

        postToHost({
          type: 'bridge-invoke',
          reqId,
          route,
          body: body || {}
        });
      });
    }
  };

  window.addEventListener('ag-context-meter:booted', () => {
    applyHostEmbedSetup();
    openMeterPanel(desiredPanel);
  });

  window.addEventListener('error', ev => {
    if (!bootSettled) {
      const detail = ev?.message ? `${msg('webview.bootError')} (${ev.message})` : msg('webview.bootError');
      showBootError(detail);
    }
  });

  window.addEventListener('message', event => {
    const data = event?.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'bridge-result' && data.reqId) {
      const pending = pendingRequests.get(data.reqId);
      if (!pending) return;
      if (data.error) pending.reject(new Error(data.error));
      else pending.resolve(data.result);
      return;
    }
    if (data.type === 'sessions-update') {
      if (Array.isArray(data.sessions)) currentSessions = data.sessions;
      if (data.pinnedSessionId !== undefined) pinnedSessionId = data.pinnedSessionId || null;
      if (data.activeSessionId !== undefined) currentSessionId = data.activeSessionId || null;
      if (typeof data.connected === 'boolean') isConnected = data.connected;
      if (typeof data.workspaceUnmatched === 'boolean') workspaceUnmatched = data.workspaceUnmatched;
      if (typeof data.noWorkspaceFolder === 'boolean') noWorkspaceFolder = data.noWorkspaceFolder;
      renderSessionOptions();
      syncStatusDot();
      try { globalThis.__AGContextMeter?.tick?.(); } catch { }
      return;
    }
    if (data.type === 'show-panel' && data.panel) {
      openMeterPanel(data.panel);
      return;
    }
    if (data.type === 'ensure-panel') {
      if (data.panel) {
        desiredPanel = data.panel;
        syncViewTabs(desiredPanel);
      }
      ensurePanelVisible(desiredPanel);
      return;
    }
    if (data.type === 'refresh') {
      try { void globalThis.__AGContextMeter?.refreshQuotaForTest?.(true); } catch { }
      const drawer = document.getElementById('ag-ide-files-drawer');
      if (drawer && !drawer.hidden) {
        void refreshContextFilesDrawer();
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    syncMotionAndLiteModeState();
    if (!document.hidden) ensurePanelVisible(desiredPanel);
  });

  window.addEventListener('ag-host-theme-palette-change', () => {
    syncThemeToMeterHost(document.getElementById('ag-context-meter'));
  });

  window.addEventListener('ag-lite-mode-change', () => {
    syncMotionAndLiteModeState();
  });

  document.addEventListener('DOMContentLoaded', () => {
    syncThemeToMeterHost(document.getElementById('ag-context-meter'));
    syncMotionAndLiteModeState();
    renderSessionOptions();
    syncStatusDot();
    syncViewTabs(desiredPanel);

    document.getElementById('ag-ide-session-bar')?.addEventListener('click', ev => {
      ev.stopPropagation();
    });
    const sel = document.getElementById('ag-ide-session-select');
    sel?.addEventListener('change', () => {
      const nextPinned = sel.value || null;
      pinnedSessionId = nextPinned;
      currentSessionId = nextPinned || resolveAutoSessionId();
      renderSessionOptions();
      syncStatusDot();
      postToHost({ type: 'select-session', sessionId: nextPinned });
      try { globalThis.__AGContextMeter?.tick?.(); } catch { }
    });

    const tabButtons = Array.from(document.querySelectorAll('#ag-ide-view-tabs [data-ide-panel]'));
    for (let idx = 0; idx < tabButtons.length; idx += 1) {
      const tabBtn = tabButtons[idx];
      tabBtn.addEventListener('click', () => {
        const nextPanel = tabBtn.getAttribute('data-ide-panel') || 'context';
        openMeterPanel(nextPanel);
        postToHost({ type: 'panel-changed', panel: nextPanel });
      });
      tabBtn.addEventListener('keydown', ev => {
        if (!ev || tabButtons.length === 0) return;
        const isRtl = document.documentElement?.dir === 'rtl' || Boolean(bootConfig.rtl);
        const key = ev.key;
        let nextIdx = -1;
        if (key === 'ArrowRight') {
          nextIdx = isRtl
            ? (idx - 1 + tabButtons.length) % tabButtons.length
            : (idx + 1) % tabButtons.length;
        } else if (key === 'ArrowLeft') {
          nextIdx = isRtl
            ? (idx + 1) % tabButtons.length
            : (idx - 1 + tabButtons.length) % tabButtons.length;
        } else if (key === 'Home') {
          nextIdx = 0;
        } else if (key === 'End') {
          nextIdx = tabButtons.length - 1;
        } else {
          return;
        }
        ev.preventDefault?.();
        ev.stopPropagation?.();
        const nextBtn = tabButtons[nextIdx];
        if (!nextBtn) return;
        const nextPanel = nextBtn.getAttribute('data-ide-panel') || 'context';
        openMeterPanel(nextPanel);
        postToHost({ type: 'panel-changed', panel: nextPanel });
        try { nextBtn.focus({ preventScroll: true }); } catch { try { nextBtn.focus(); } catch { } }
      });
    }

    const filesBtn = document.getElementById('ag-ide-btn-files');
    const filesDrawer = document.getElementById('ag-ide-files-drawer');
    document.getElementById('ag-ide-files-open-error-dismiss')?.addEventListener('click', () => {
      clearContextFileOpenError();
    });
    filesBtn?.addEventListener('click', () => {
      if (!filesDrawer) return;
      const nextOpen = filesDrawer.hidden;
      if (nextOpen) {
        filesDrawer.hidden = false;
        filesBtn.setAttribute('aria-pressed', 'true');
        clearContextFileOpenError();
        renderContextFilesLoading();
        void refreshContextFilesDrawer();
      } else {
        closeContextFilesDrawer(false);
      }
    });
    filesDrawer?.addEventListener('keydown', ev => {
      if (ev?.key === 'Escape' && !filesDrawer.hidden) {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        closeContextFilesDrawer(true);
      }
    });
    document.addEventListener('keydown', ev => {
      if (ev?.key === 'Escape' && filesDrawer && !filesDrawer.hidden) {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        closeContextFilesDrawer(true);
      }
    });
    document.getElementById('ag-ide-btn-export')?.addEventListener('click', () => {
      postToHost({ type: 'export-session' });
    });
    const refreshBtn = document.getElementById('ag-ide-btn-refresh');
    const triggerRefreshAll = () => {
      syncMotionAndLiteModeState();
      if (refreshBtn && !isMotionReducedOrLite()) {
        refreshBtn.classList.add('is-spinning');
        if (spinClearTimer) clearTimeout(spinClearTimer);
        spinClearTimer = setTimeout(() => {
          refreshBtn.classList.remove('is-spinning');
          spinClearTimer = null;
        }, 750);
      }
      postToHost({ type: 'refresh-all' });
      try { void globalThis.__AGContextMeter?.refreshQuotaForTest?.(true); } catch { }
      if (filesDrawer && !filesDrawer.hidden) {
        void refreshContextFilesDrawer();
      }
    };
    refreshBtn?.addEventListener('click', triggerRefreshAll);
    document.getElementById('ag-ide-conn-retry')?.addEventListener('click', triggerRefreshAll);
    document.getElementById('ag-ide-conn-logs')?.addEventListener('click', () => {
      postToHost({ type: 'open-diagnostics' });
    });
    const tabBtn = document.getElementById('ag-ide-btn-tab');
    if (bootConfig.viewMode === 'panel' && tabBtn) {
      tabBtn.hidden = true;
    } else {
      tabBtn?.addEventListener('click', () => {
        postToHost({ type: 'open-in-tab' });
      });
    }

    const retryBtn = document.getElementById('ag-ide-boot-retry');
    retryBtn?.addEventListener('click', () => {
      const overlay = document.getElementById('ag-ide-boot-overlay');
      const textEl = document.getElementById('ag-ide-boot-text');
      if (overlay) overlay.classList.remove('is-error');
      if (textEl) textEl.textContent = msg('webview.loading');
      retryBtn.hidden = true;
      postToHost({ type: 'retry-boot' });
    });

    domObserver = new MutationObserver(() => {
      applyHostEmbedSetup();
    });
    domObserver.observe(document.documentElement, { childList: true, subtree: true });

    const themeObserver = new MutationObserver(() => {
      syncThemeToMeterHost(document.getElementById('ag-context-meter'));
      syncMotionAndLiteModeState();
    });
    if (document.body) {
      themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
    }
    try {
      const rmQuery = typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
      if (rmQuery && typeof rmQuery.addEventListener === 'function') {
        rmQuery.addEventListener('change', syncMotionAndLiteModeState);
      }
    } catch { }

    applyHostEmbedSetup();
    postToHost({ type: 'webview-ready', viewMode: bootConfig.viewMode || 'sidebar' });

    let bootTicks = 0;
    bootWatcherTimer = setInterval(() => {
      bootTicks += 1;
      applyHostEmbedSetup();
      if (ensurePanelVisible(desiredPanel)) {
        hideBootOverlay();
        return;
      }
      if (bootTicks >= 25) {
        showBootError(msg('webview.bootError'));
      }
    }, 200);
    void refreshContextFilesDrawer();
  });
})();
