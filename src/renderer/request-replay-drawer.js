/* eslint-disable no-unused-vars */
(function initRequestReplayDrawer(globalObj) {
  'use strict';

  const REPLAY_DRAWER_I18N = Object.freeze({
    'zh-CN': {
      title: '请求重放',
      sourceLedger: '请求台账',
      sourceTrace: '执行轨迹',
      close: '关闭',
      run: '运行重放',
      running: '重放中…',
      cancel: '取消',
      cancelling: '正在取消…',
      metadataOnlyNotice: '仅获取到请求元数据，本地会话时间线中无原始提示词内容。已预填模型与参数，可直接输入提示词运行测试。',
      loadingContext: '正在加载会话上下文…',
      noModelsNotice: '未检测到已启用的外部模型。请先在“外部模型”设置中配置并启用至少一个提供商。',
      modelLabel: '目标模型',
      effortLabel: '思考深度',
      effortAuto: '跟随模型默认',
      effortNone: '关闭',
      effortLow: '低',
      effortMedium: '中',
      effortHigh: '高',
      effortMax: '最高',
      tempLabel: '温度',
      tempPlaceholder: '默认',
      redactLabel: '发送前脱敏敏感凭据',
      redactedCount: '已脱敏 {n} 处',
      systemLabel: '系统指令',
      systemPlaceholder: '可选：输入或编辑 System Instructions…',
      messagesLabel: '对话消息',
      addMessage: '+ 添加消息',
      removeMessage: '移除',
      roleUser: '用户',
      roleAssistant: '助手',
      messagePlaceholder: '输入消息内容…',
      toolsBadge: '已附带 {n} 个工具声明',
      baselineTitle: '基线对比（原始 vs 重放）',
      colMetric: '指标',
      colOriginal: '原始请求',
      colReplayed: '本次重放',
      metricModel: '模型',
      metricTtft: '首字延迟',
      metricDuration: '总耗时',
      metricTokens: '输入 / 输出 Token',
      metricCost: '预估费用',
      outputTitle: '重放输出',
      outputEmpty: '点击“运行重放”开始流式生成响应。',
      reasoningTitle: '思考过程',
      toolCallsTitle: '工具调用 ({n})',
      statusCancelled: '已取消重放',
      statusCompleted: '重放完成',
      errorEmptyMsg: '请至少输入一条非空消息后再运行重放。',
      errorNoModel: '请选择一个已启用的目标模型。',
      errorUnavailable: '当前宿主环境不支持请求重放。',
      modelsLoadError: '加载外部模型列表失败：{error}',
      retryModels: '重试',
      retryingModels: '正在重试…',
      dismissError: '关闭提示'
    },
    'zh-TW': {
      title: '請求重放',
      sourceLedger: '請求台帳',
      sourceTrace: '執行軌跡',
      close: '關閉',
      run: '執行重放',
      running: '重放中…',
      cancel: '取消',
      cancelling: '正在取消…',
      metadataOnlyNotice: '僅取得請求中繼資料，本機工作階段時間軸中無原始提示詞內容。已預填模型與參數，可直接輸入提示詞執行測試。',
      loadingContext: '正在載入工作階段上下文…',
      noModelsNotice: '未偵測到已啟用的外部模型。請先在「外部模型」設定中配置並啟用至少一個供應商。',
      modelLabel: '目標模型',
      effortLabel: '思考深度',
      effortAuto: '跟隨模型預設',
      effortNone: '關閉',
      effortLow: '低',
      effortMedium: '中',
      effortHigh: '高',
      effortMax: '最高',
      tempLabel: '溫度',
      tempPlaceholder: '預設',
      redactLabel: '發送前去敏敏感憑證',
      redactedCount: '已去敏 {n} 處',
      systemLabel: '系統指令',
      systemPlaceholder: '選填：輸入或編輯 System Instructions…',
      messagesLabel: '對話訊息',
      addMessage: '+ 新增訊息',
      removeMessage: '移除',
      roleUser: '使用者',
      roleAssistant: '助手',
      messagePlaceholder: '輸入訊息內容…',
      toolsBadge: '已附帶 {n} 個工具宣告',
      baselineTitle: '基線對比（原始 vs 重放）',
      colMetric: '指標',
      colOriginal: '原始請求',
      colReplayed: '本次重放',
      metricModel: '模型',
      metricTtft: '首字延遲',
      metricDuration: '總耗時',
      metricTokens: '輸入 / 輸出 Token',
      metricCost: '預估費用',
      outputTitle: '重放輸出',
      outputEmpty: '點擊「執行重放」開始串流生成回應。',
      reasoningTitle: '思考過程',
      toolCallsTitle: '工具呼叫 ({n})',
      statusCancelled: '已取消重放',
      statusCompleted: '重放完成',
      errorEmptyMsg: '請至少輸入一條非空訊息後再執行重放。',
      errorNoModel: '請選擇一個已啟用的目標模型。',
      errorUnavailable: '目前宿主環境不支援請求重放。',
      modelsLoadError: '載入外部模型列表失敗：{error}',
      retryModels: '重試',
      retryingModels: '正在重試…',
      dismissError: '關閉提示'
    },
    en: {
      title: 'Request Replay',
      sourceLedger: 'Request Ledger',
      sourceTrace: 'Execution Trace',
      close: 'Close',
      run: 'Run',
      running: 'Running…',
      cancel: 'Cancel',
      cancelling: 'Cancelling…',
      metadataOnlyNotice: 'Only request metadata is available because the original prompt payload is no longer in the local session timeline. Model and parameters are prefilled so you can enter a prompt and run a quick test.',
      loadingContext: 'Hydrating session context…',
      noModelsNotice: 'No active external models configured. Enable at least one provider in External Models settings.',
      modelLabel: 'Target Model',
      effortLabel: 'Reasoning Effort',
      effortAuto: 'Model Default',
      effortNone: 'None',
      effortLow: 'Low',
      effortMedium: 'Medium',
      effortHigh: 'High',
      effortMax: 'Max',
      tempLabel: 'Temperature',
      tempPlaceholder: 'Default',
      redactLabel: 'Redact secrets before sending',
      redactedCount: '{n} redacted',
      systemLabel: 'System Instructions',
      systemPlaceholder: 'Optional: edit system instructions…',
      messagesLabel: 'Conversation Messages',
      addMessage: '+ Add Message',
      removeMessage: 'Remove',
      roleUser: 'User',
      roleAssistant: 'Assistant',
      messagePlaceholder: 'Enter message text…',
      toolsBadge: '{n} tool declarations attached',
      baselineTitle: 'Baseline Comparison (Original vs Replayed)',
      colMetric: 'Metric',
      colOriginal: 'Original',
      colReplayed: 'Replayed',
      metricModel: 'Model',
      metricTtft: 'TTFT',
      metricDuration: 'Total Duration',
      metricTokens: 'Input / Output Tokens',
      metricCost: 'Estimated Cost',
      outputTitle: 'Replay Output',
      outputEmpty: 'Click Run to stream a response from the selected model.',
      reasoningTitle: 'Reasoning',
      toolCallsTitle: 'Tool Calls ({n})',
      statusCancelled: 'Replay cancelled',
      statusCompleted: 'Completed',
      errorEmptyMsg: 'Enter at least one non-empty message before running replay.',
      errorNoModel: 'Select an active configured model.',
      errorUnavailable: 'Request replay is unavailable in this host.',
      modelsLoadError: 'Failed to load external models: {error}',
      retryModels: 'Retry',
      retryingModels: 'Retrying…',
      dismissError: 'Dismiss'
    }
  });

  function resolveReplayCopy(lang) {
    const g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null);
    const norm = g && typeof g.__AG_NORMALIZE_PANEL_LANG__ === 'function'
      ? g.__AG_NORMALIZE_PANEL_LANG__(lang || 'en')
      : (lang || 'en');
    const base = REPLAY_DRAWER_I18N[norm] || REPLAY_DRAWER_I18N.en;
    if (g && typeof g.__AG_LOCALIZE_DICT__ === 'function') {
      try {
        return g.__AG_LOCALIZE_DICT__(REPLAY_DRAWER_I18N, norm) || base;
      } catch {}
    }
    return base;
  }

  function formatTemplate(str, vars) {
    if (!vars) return String(str || '');
    return String(str || '').replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''));
  }

  function fmtMs(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—';
    const n = Math.max(0, Number(ms));
    if (n < 1000) return `${Math.round(n)}ms`;
    return `${(n / 1000).toFixed(2)}s`;
  }

  function fmtInt(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    return Math.round(Number(v)).toLocaleString('en-US');
  }

  function fmtTokPair(inp, outp) {
    const inpStr = fmtInt(inp);
    const outpStr = fmtInt(outp);
    if (inpStr === '—' && outpStr === '—') return '—';
    return `${inpStr} / ${outpStr}`;
  }

  function resolveReplayMetricsSpec() {
    if (globalObj && globalObj.__AGMetricsSpec) return globalObj.__AGMetricsSpec;
    if (typeof globalThis !== 'undefined' && globalThis.__AGMetricsSpec) return globalThis.__AGMetricsSpec;
    if (typeof require === 'function') {
      try {
        return require('../../lib/meter-metrics-spec');
      } catch {}
    }
    return null;
  }

  function parseNonNegInt(val) {
    const spec = resolveReplayMetricsSpec();
    if (spec && typeof spec.parseNonNegInt === 'function') {
      return spec.parseNonNegInt(val);
    }
    if (typeof val === 'number') {
      return Number.isSafeInteger(val) && val >= 0 ? val : null;
    }
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!/^\d+$/.test(trimmed)) return null;
      const n = Number(trimmed);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    return null;
  }

  function normalizeReplayBaseline(request = {}) {
    const spec = resolveReplayMetricsSpec();
    if (spec && typeof spec.normalizeReplayBaselineMetrics === 'function') {
      return spec.normalizeReplayBaselineMetrics(request);
    }
    // Minimal pass-through fallback for isolated VM sandboxes without __AGMetricsSpec;
    // bundled renderer and Node runtimes always delegate to lib/meter-metrics-spec.js.
    const src = request && typeof request === 'object' ? request : {};
    const toNum = (v) => {
      if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const ttftSec = toNum(src.ttftSec);
    const durationSec = toNum(src.durationSec);
    const inputTokens = toNum(src.inputTokens);
    const outputTokens = toNum(src.outputTokens);
    const cacheReadTokens = toNum(src.cacheReadTokens);
    const cacheWriteTokens = toNum(src.cacheWriteTokens);
    const hasAnyToken =
      inputTokens !== null ||
      outputTokens !== null ||
      cacheReadTokens !== null ||
      cacheWriteTokens !== null;
    const explicitTotal = toNum(src.totalTokens);
    return {
      model: String(src.model || src.modelExactId || '').trim(),
      modelLabel: String(src.modelLabel || src.model || '').trim(),
      ttftMs: toNum(src.ttftMs) ?? (ttftSec !== null ? Math.round(ttftSec * 1000) : null),
      durationMs: toNum(src.durationMs) ?? (durationSec !== null ? Math.round(durationSec * 1000) : null),
      inputTokens: inputTokens !== null ? Math.round(inputTokens) : null,
      outputTokens: outputTokens !== null ? Math.round(outputTokens) : null,
      cacheReadTokens: cacheReadTokens !== null ? Math.round(cacheReadTokens) : null,
      cacheWriteTokens: cacheWriteTokens !== null ? Math.round(cacheWriteTokens) : null,
      totalTokens: hasAnyToken
        ? Math.round(inputTokens ?? 0) +
          Math.round(cacheReadTokens ?? 0) +
          Math.round(cacheWriteTokens ?? 0) +
          Math.round(outputTokens ?? 0)
        : (explicitTotal !== null ? Math.round(explicitTotal) : null),
      costUsd: toNum(src.costUsd ?? src.costUSD ?? src.estimatedCostUsd),
      status: String(src.status || '').trim(),
      error: src.error ? String(src.error) : '',
      callId: String(src.callId || '').trim(),
      cascadeId: String(src.cascadeId || '').trim(),
      stepIndex: parseNonNegInt(src.stepIndex)
    };
  }

  function mergeReplayBaseline(initialBaseline, hydratedBaseline) {
    const spec = resolveReplayMetricsSpec();
    if (spec && typeof spec.mergeReplayBaselineMetrics === 'function') {
      return spec.mergeReplayBaselineMetrics(initialBaseline, hydratedBaseline);
    }
    const base = normalizeReplayBaseline(initialBaseline);
    const hyd = normalizeReplayBaseline(hydratedBaseline);
    const inputTokens = base.inputTokens !== null ? base.inputTokens : hyd.inputTokens;
    const outputTokens = base.outputTokens !== null ? base.outputTokens : hyd.outputTokens;
    const cacheReadTokens = base.cacheReadTokens !== null ? base.cacheReadTokens : hyd.cacheReadTokens;
    const cacheWriteTokens = base.cacheWriteTokens !== null ? base.cacheWriteTokens : hyd.cacheWriteTokens;
    const hasAnyToken = inputTokens !== null || outputTokens !== null || cacheReadTokens !== null || cacheWriteTokens !== null;
    const totalTokens = hasAnyToken
      ? (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) + (outputTokens ?? 0)
      : (base.totalTokens !== null ? base.totalTokens : hyd.totalTokens);
    return {
      model: base.model || hyd.model,
      modelLabel: base.modelLabel || hyd.modelLabel,
      ttftMs: base.ttftMs !== null ? base.ttftMs : hyd.ttftMs,
      durationMs: base.durationMs !== null ? base.durationMs : hyd.durationMs,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costUsd: base.costUsd !== null ? base.costUsd : hyd.costUsd,
      status: base.status || hyd.status,
      error: base.error || hyd.error,
      callId: base.callId || hyd.callId,
      cascadeId: base.cascadeId || hyd.cascadeId,
      stepIndex: base.stepIndex !== null ? base.stepIndex : hyd.stepIndex
    };
  }

  function fmtUsd(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    if (n === 0) return '$0.000';
    if (n < 0.001) return `$${n.toFixed(5)}`;
    return `$${n.toFixed(4)}`;
  }

  function extractTextFromStepParts(parts) {
    if (!Array.isArray(parts)) return '';
    const out = [];
    for (const p of parts) {
      if (!p) continue;
      if (typeof p === 'string' && p.trim()) {
        out.push(p);
      } else if (typeof p === 'object' && typeof p.text === 'string' && p.text.trim() && !p.thought) {
        out.push(p.text);
      }
    }
    return out.join('\n').trim();
  }

  function hydrateReplayPayloadFromData({ timeline = null, turnState = null, request = {}, stepIndex = null } = {}) {
    const maxStep = parseNonNegInt(stepIndex) ?? parseNonNegInt(request?.stepIndex);

    let systemInstruction = '';
    const sysCandidates = [
      request?.systemInstruction,
      request?.systemPrompt,
      turnState?.systemInstruction,
      turnState?.systemPrompt,
      timeline?.systemInstruction,
      timeline?.systemPrompt,
      timeline?.contextFromDb?.systemPrompt,
      timeline?.contextFromDb?.systemInstruction
    ];
    for (const c of sysCandidates) {
      if (typeof c === 'string' && c.trim()) {
        systemInstruction = c.trim();
        break;
      }
      if (c && typeof c === 'object' && Array.isArray(c.parts)) {
        const joined = extractTextFromStepParts(c.parts);
        if (joined) {
          systemInstruction = joined;
          break;
        }
      }
    }
    if (!systemInstruction) {
      const sysSteps = Array.isArray(turnState?.steps)
        ? turnState.steps
        : (Array.isArray(turnState?.tailSteps) ? turnState.tailSteps : []);
      for (const st of sysSteps) {
        const sys = st?.systemPrompt || st?.systemInstruction || st?.metadata?.systemPrompt;
        if (typeof sys === 'string' && sys.trim()) {
          systemInstruction = sys.trim();
          break;
        }
        if (sys && typeof sys === 'object' && Array.isArray(sys.parts)) {
          const joined = extractTextFromStepParts(sys.parts);
          if (joined) {
            systemInstruction = joined;
            break;
          }
        }
      }
    }

    const tools = [];
    const seenTools = new Set();
    const pushTool = (t) => {
      if (!t || typeof t !== 'object') return;
      const name = String(t.name || t.function?.name || '').trim();
      if (!name || seenTools.has(name)) return;
      seenTools.add(name);
      tools.push({
        name,
        description: String(t.description || t.function?.description || '').trim(),
        parameters: t.parametersJsonSchema || t.parameters || t.input_schema || t.function?.parameters || { type: 'object', properties: {} }
      });
    };
    for (const srcList of [turnState?.tools, turnState?.toolDeclarations, timeline?.tools, timeline?.toolDeclarations, timeline?.contextFromDb?.tools]) {
      if (!Array.isArray(srcList)) continue;
      for (const item of srcList) {
        if (Array.isArray(item?.functionDeclarations)) {
          for (const fd of item.functionDeclarations) pushTool(fd);
        } else {
          pushTool(item);
        }
      }
    }

    const messages = [];
    if (Array.isArray(request?.messages) && request.messages.length) {
      for (const m of request.messages) {
        if (!m || typeof m !== 'object') continue;
        const text = String(m.text ?? m.content ?? '').trim();
        if (!text) continue;
        const role = (m.role === 'assistant' || m.role === 'model') ? 'assistant' : 'user';
        messages.push({ role, text });
      }
    }

    if (!messages.length) {
      const rawSteps = Array.isArray(turnState?.steps)
        ? turnState.steps
        : (Array.isArray(turnState?.tailSteps) ? turnState.tailSteps : []);
      const stepOffset = parseNonNegInt(turnState?.stepOffset) ?? 0;
      for (let i = 0; i < rawSteps.length; i += 1) {
        const st = rawSteps[i];
        if (!st || typeof st !== 'object') continue;
        const idx = parseNonNegInt(st.stepIndex) ?? (stepOffset + i);
        if (maxStep !== null && idx > maxStep) break;
        const userText =
          (typeof st.userInput?.userResponse === 'string' ? st.userInput.userResponse : '') ||
          (typeof st.userInput?.text === 'string' ? st.userInput.text : '') ||
          extractTextFromStepParts(st.userInput?.items) ||
          (st.role === 'user' && typeof st.text === 'string' ? st.text : '');
        if (userText && userText.trim()) {
          messages.push({ role: 'user', text: userText.trim() });
          continue;
        }
        if (maxStep !== null && idx === maxStep) continue;
        const assistantText =
          (typeof st.plannerResponse?.response === 'string' ? st.plannerResponse.response : '') ||
          (typeof st.plannerResponse?.modifiedResponse === 'string' ? st.plannerResponse.modifiedResponse : '') ||
          (typeof st.plannerResponse?.text === 'string' ? st.plannerResponse.text : '') ||
          ((st.role === 'assistant' || st.role === 'model') && typeof st.text === 'string' ? st.text : '');
        if (assistantText && assistantText.trim()) {
          messages.push({ role: 'assistant', text: assistantText.trim() });
        }
      }
    }

    if (!messages.length && Array.isArray(timeline?.recentConversationTurns)) {
      for (const tr of timeline.recentConversationTurns) {
        if (!tr || typeof tr !== 'object') continue;
        const tStep = parseNonNegInt(tr.stepIndex);
        if (maxStep !== null && tStep !== null && tStep > maxStep) break;
        const role = (tr.role === 'assistant' || tr.role === 'model') ? 'assistant' : 'user';
        if (maxStep !== null && tStep !== null && tStep === maxStep && role === 'assistant') continue;
        const text = String(tr.text || '').trim();
        if (text) messages.push({ role, text });
      }
    }

    if (!messages.length && Array.isArray(timeline?.turns)) {
      for (const t of timeline.turns) {
        if (!t || typeof t !== 'object') continue;
        const tStep = parseNonNegInt(t.stepIndex);
        if (maxStep !== null && tStep !== null && tStep > maxStep) break;
        const prompt = String(t.fullText || t.userPrompt || t.prompt || t.preview || '').trim();
        if (prompt) messages.push({ role: 'user', text: prompt });
        const resp = String(t.assistantResponse || t.responsePreview || '').trim();
        if (resp && (maxStep === null || tStep === null || tStep < maxStep)) {
          messages.push({ role: 'assistant', text: resp });
        }
      }
    }

    const metadataOnly = messages.length === 0;
    const finalMessages = metadataOnly ? [{ role: 'user', text: '' }] : messages;

    const baseline = normalizeReplayBaseline(request);

    return {
      systemInstruction,
      messages: finalMessages,
      tools,
      metadataOnly,
      stepIndex: maxStep,
      baseline
    };
  }

  function buildReplayDrawerCss() {
    return `
.ag-replay-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  background: rgba(8, 12, 20, 0.56);
  display: flex;
  justify-content: flex-end;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: var(--ag-rp-fg);
  --ag-rp-bg: #12161f;
  --ag-rp-surface: #191f2b;
  --ag-rp-surface-2: #202838;
  --ag-rp-border: rgba(255, 255, 255, 0.11);
  --ag-rp-fg: #e7ecf5;
  --ag-rp-muted: #93a1b8;
  --ag-rp-accent: #4c8dff;
  --ag-rp-accent-fg: #ffffff;
  --ag-rp-danger: #e55353;
  --ag-rp-warn-bg: rgba(245, 158, 11, 0.14);
  --ag-rp-warn-border: rgba(245, 158, 11, 0.42);
  --ag-rp-warn-fg: #fbbf24;
  --ag-rp-err-bg: rgba(229, 83, 83, 0.14);
  --ag-rp-err-border: rgba(229, 83, 83, 0.44);
  --ag-rp-err-fg: #fca5a5;
  --ag-rp-good: #34d399;
}
.ag-replay-backdrop[data-ag-replay-theme="light"] {
  background: rgba(15, 23, 42, 0.32);
  --ag-rp-bg: #ffffff;
  --ag-rp-surface: #f7f9fc;
  --ag-rp-surface-2: #eef2f7;
  --ag-rp-border: rgba(15, 23, 42, 0.12);
  --ag-rp-fg: #141b29;
  --ag-rp-muted: #526077;
  --ag-rp-accent: #2563eb;
  --ag-rp-accent-fg: #ffffff;
  --ag-rp-danger: #dc2626;
  --ag-rp-warn-bg: rgba(245, 158, 11, 0.12);
  --ag-rp-warn-border: rgba(217, 119, 6, 0.36);
  --ag-rp-warn-fg: #92400e;
  --ag-rp-err-bg: rgba(220, 38, 38, 0.08);
  --ag-rp-err-border: rgba(220, 38, 38, 0.32);
  --ag-rp-err-fg: #991b1b;
  --ag-rp-good: #059669;
}
.ag-replay-backdrop[hidden] { display: none; }
.ag-replay-panel {
  width: min(760px, 94vw);
  height: 100%;
  background: var(--ag-rp-bg);
  border-left: 1px solid var(--ag-rp-border);
  box-shadow: -14px 0 40px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transition: transform 160ms ease;
}
.ag-replay-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--ag-rp-border);
  background: var(--ag-rp-surface);
}
.ag-replay-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ag-replay-title {
  font-size: 14px;
  font-weight: 500;
  color: var(--ag-rp-fg);
}
.ag-replay-badge {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--ag-rp-surface-2);
  border: 1px solid var(--ag-rp-border);
  color: var(--ag-rp-muted);
}
.ag-replay-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 14px 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ag-replay-notice {
  font-size: 12px;
  line-height: 1.45;
  padding: 9px 12px;
  border-radius: 8px;
  background: var(--ag-rp-warn-bg);
  border: 1px solid var(--ag-rp-warn-border);
  color: var(--ag-rp-warn-fg);
}
.ag-replay-error {
  font-size: 12px;
  line-height: 1.45;
  padding: 9px 12px;
  border-radius: 8px;
  background: var(--ag-rp-err-bg);
  border: 1px solid var(--ag-rp-err-border);
  color: var(--ag-rp-err-fg);
  overflow-wrap: anywhere;
}
.ag-replay-alert-banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 16px;
  border-bottom: 1px solid var(--ag-rp-err-border);
  background: var(--ag-rp-err-bg);
  color: var(--ag-rp-err-fg);
  font-size: 12px;
  line-height: 1.45;
  flex-shrink: 0;
}
.ag-replay-alert-banner[hidden] {
  display: none;
}
.ag-replay-alert-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ag-replay-alert-dismiss {
  flex: 0 0 auto;
}
.ag-replay-models-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.ag-replay-models-error-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ag-replay-compare {
  border: 1px solid var(--ag-rp-border);
  border-radius: 10px;
  background: var(--ag-rp-surface);
  padding: 10px 12px;
}
.ag-replay-sec-title {
  font-size: 11px;
  font-weight: 500;
  color: var(--ag-rp-muted);
  margin-bottom: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ag-replay-compare-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.ag-replay-compare-table th,
.ag-replay-compare-table td {
  text-align: left;
  padding: 4px 6px;
  border-bottom: 1px solid var(--ag-rp-border);
}
.ag-replay-compare-table th {
  font-size: 11px;
  color: var(--ag-rp-muted);
  font-weight: 500;
}
.ag-replay-compare-table tr:last-child td {
  border-bottom: none;
}
.ag-replay-controls {
  display: grid;
  grid-template-columns: minmax(200px, 1.8fr) minmax(120px, 1fr) minmax(88px, 0.7fr);
  gap: 8px;
  align-items: end;
}
.ag-replay-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ag-replay-field label {
  font-size: 11px;
  color: var(--ag-rp-muted);
}
.ag-replay-select,
.ag-replay-input,
.ag-replay-textarea {
  width: 100%;
  box-sizing: border-box;
  border-radius: 7px;
  border: 1px solid var(--ag-rp-border);
  background: var(--ag-rp-surface);
  color: var(--ag-rp-fg);
  font-size: 12px;
  padding: 6px 8px;
  font-family: inherit;
}
.ag-replay-textarea {
  min-height: 68px;
  resize: vertical;
  line-height: 1.45;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.ag-replay-redact-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: var(--ag-rp-muted);
}
.ag-replay-redact-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
.ag-replay-msg-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ag-replay-msg-card {
  border: 1px solid var(--ag-rp-border);
  border-radius: 8px;
  background: var(--ag-rp-surface);
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ag-replay-msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ag-replay-msg-role {
  width: auto;
  min-width: 104px;
}
.ag-replay-btn {
  border: 1px solid var(--ag-rp-border);
  background: var(--ag-rp-surface-2);
  color: var(--ag-rp-fg);
  border-radius: 7px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.ag-replay-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ag-replay-btn-primary {
  background: var(--ag-rp-accent);
  border-color: transparent;
  color: var(--ag-rp-accent-fg);
}
.ag-replay-btn-danger {
  background: var(--ag-rp-danger);
  border-color: transparent;
  color: #ffffff;
}
.ag-replay-btn-sm {
  padding: 3px 8px;
  font-size: 11px;
}
.ag-replay-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid var(--ag-rp-border);
  background: var(--ag-rp-surface);
}
.ag-replay-actions-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ag-replay-status-text {
  font-size: 12px;
  color: var(--ag-rp-muted);
}
.ag-replay-output-box {
  border: 1px solid var(--ag-rp-border);
  border-radius: 10px;
  background: var(--ag-rp-surface);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ag-replay-pre {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 12px;
  line-height: 1.5;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  max-height: 300px;
  overflow-y: auto;
  color: var(--ag-rp-fg);
}
.ag-replay-reasoning {
  border: 1px solid var(--ag-rp-border);
  border-radius: 7px;
  padding: 6px 8px;
  background: var(--ag-rp-surface-2);
}
.ag-replay-reasoning summary {
  cursor: pointer;
  font-size: 11px;
  color: var(--ag-rp-muted);
  font-weight: 500;
}
.ag-replay-tool-card {
  border: 1px solid var(--ag-rp-border);
  border-radius: 7px;
  padding: 7px 9px;
  background: var(--ag-rp-surface-2);
}
.ag-replay-tool-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--ag-rp-good);
  margin-bottom: 4px;
}
@media (prefers-reduced-motion: reduce) {
  .ag-replay-panel {
    transition: none;
  }
}
`;
  }

  function createRequestReplayDrawer(options = {}) {
    const doc = options.document || (typeof document !== 'undefined' ? document : null);
    const win = options.window || (typeof window !== 'undefined' ? window : null);
    if (!doc) return null;

    const mountRoot = options.mountRoot || doc.body || doc.documentElement;
    const styleId = 'ag-request-replay-drawer-style';
    const rootNode = typeof mountRoot.getRootNode === 'function' ? mountRoot.getRootNode() : doc;
    const styleHost = rootNode && rootNode !== doc ? rootNode : (doc.head || mountRoot);
    if (styleHost && typeof styleHost.querySelector === 'function' && !styleHost.querySelector(`#${styleId}`)) {
      const styleEl = doc.createElement('style');
      styleEl.id = styleId;
      styleEl.textContent = buildReplayDrawerCss();
      styleHost.appendChild(styleEl);
    }

    const state = {
      open: false,
      lang: options.lang || 'zh-CN',
      theme: options.theme || 'dark',
      source: 'ledger',
      loadingContext: false,
      loadingModels: false,
      metadataOnly: false,
      models: [],
      modelsLoadError: '',
      selectedModel: '',
      effort: '',
      temperature: '',
      redactSecrets: true,
      redactedTotal: 0,
      systemInstruction: '',
      messages: [{ role: 'user', text: '' }],
      tools: [],
      baseline: {},
      replayedMetrics: null,
      running: false,
      cancelling: false,
      activeReplayId: '',
      streamText: '',
      streamReasoning: '',
      toolCalls: [],
      errorText: '',
      statusText: '',
      disposed: false
    };

    const backdrop = doc.createElement('div');
    backdrop.className = 'ag-replay-backdrop';
    backdrop.setAttribute('data-ag-replay-drawer', 'true');
    backdrop.setAttribute('data-ag-replay-theme', state.theme);
    backdrop.hidden = true;

    const panel = doc.createElement('div');
    panel.className = 'ag-replay-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    backdrop.appendChild(panel);

    const header = doc.createElement('div');
    header.className = 'ag-replay-header';
    const titleWrap = doc.createElement('div');
    titleWrap.className = 'ag-replay-title-wrap';
    const titleEl = doc.createElement('span');
    titleEl.className = 'ag-replay-title';
    const sourceBadge = doc.createElement('span');
    sourceBadge.className = 'ag-replay-badge';
    titleWrap.appendChild(titleEl);
    titleWrap.appendChild(sourceBadge);
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ag-replay-btn ag-replay-btn-sm';
    closeBtn.setAttribute('data-ag-replay-close', 'true');
    header.appendChild(titleWrap);
    header.appendChild(closeBtn);
    panel.appendChild(header);

    const alertBanner = doc.createElement('div');
    alertBanner.className = 'ag-replay-alert-banner';
    alertBanner.setAttribute('role', 'alert');
    alertBanner.setAttribute('data-ag-replay-error', 'true');
    alertBanner.hidden = true;
    const alertTextEl = doc.createElement('span');
    alertTextEl.className = 'ag-replay-alert-text';
    const alertDismissBtn = doc.createElement('button');
    alertDismissBtn.type = 'button';
    alertDismissBtn.className = 'ag-replay-btn ag-replay-btn-sm ag-replay-alert-dismiss';
    alertDismissBtn.setAttribute('data-ag-replay-error-dismiss', 'true');
    alertBanner.appendChild(alertTextEl);
    alertBanner.appendChild(alertDismissBtn);
    panel.appendChild(alertBanner);

    const body = doc.createElement('div');
    body.className = 'ag-replay-body';
    panel.appendChild(body);

    const footer = doc.createElement('div');
    footer.className = 'ag-replay-actions';
    const statusEl = doc.createElement('span');
    statusEl.className = 'ag-replay-status-text';
    const footerRight = doc.createElement('div');
    footerRight.className = 'ag-replay-actions-right';
    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ag-replay-btn ag-replay-btn-danger';
    cancelBtn.setAttribute('data-ag-replay-cancel', 'true');
    cancelBtn.hidden = true;
    const runBtn = doc.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'ag-replay-btn ag-replay-btn-primary';
    runBtn.setAttribute('data-ag-replay-run', 'true');
    footerRight.appendChild(cancelBtn);
    footerRight.appendChild(runBtn);
    footer.appendChild(statusEl);
    footer.appendChild(footerRight);
    panel.appendChild(footer);

    mountRoot.appendChild(backdrop);

    let unsubscribeReplayEvents = null;
    if (typeof options.onReplayEvent === 'function') {
      unsubscribeReplayEvents = options.onReplayEvent((evt) => {
        if (state.disposed || !evt || !state.activeReplayId || evt.replayId !== state.activeReplayId) {
          return;
        }
        if (evt.type === 'start') {
          state.redactedTotal = Number(evt.redactionStats?.total ?? evt.redactionStats?.totalRedacted ?? 0);
          renderOutputOnly();
        } else if (evt.type === 'delta') {
          if (typeof evt.thought === 'string' && evt.thought) {
            state.streamReasoning += evt.thought;
          }
          if (typeof evt.text === 'string' && evt.text) {
            state.streamText += evt.text;
          }
          if (evt.ttftMs != null) {
            state.replayedMetrics = {
              ...(state.replayedMetrics || {}),
              ttftMs: evt.ttftMs
            };
          }
          renderOutputOnly();
        } else if (evt.type === 'tool_call' && evt.toolCall) {
          state.toolCalls.push(evt.toolCall);
          renderOutputOnly();
        } else if (evt.type === 'done') {
          state.running = false;
          state.cancelling = false;
          state.activeReplayId = '';
          if (evt.metrics) state.replayedMetrics = evt.metrics;
          if (typeof evt.text === 'string' && evt.text && !state.streamText) {
            state.streamText = evt.text;
          }
          if (typeof evt.reasoning === 'string' && evt.reasoning && !state.streamReasoning) {
            state.streamReasoning = evt.reasoning;
          }
          if (Array.isArray(evt.toolCalls) && evt.toolCalls.length && !state.toolCalls.length) {
            state.toolCalls = evt.toolCalls.slice();
          }
          state.redactedTotal = Number(evt.redactionStats?.total ?? evt.redactionStats?.totalRedacted ?? state.redactedTotal ?? 0);
          state.statusText = resolveReplayCopy(state.lang).statusCompleted;
          render();
        } else if (evt.type === 'error') {
          state.running = false;
          state.cancelling = false;
          state.activeReplayId = '';
          const copy = resolveReplayCopy(state.lang);
          if (evt.cancelled) {
            state.statusText = copy.statusCancelled;
          } else {
            state.errorText = String(evt.error || 'Replay failed');
          }
          render();
        }
      });
    }

    let openSeq = 0;
    let modelsReloadSeq = 0;
    let outputPreEl = null;
    let reasoningPreEl = null;
    let reasoningDetailsEl = null;
    let toolCallsWrapEl = null;
    let compareWrapEl = null;

    function pickSelectedModel(list, baseline, currentSelected = '') {
      if (!Array.isArray(list) || list.length === 0) return '';
      if (currentSelected && list.some((m) => m && m.slug === currentSelected)) {
        return currentSelected;
      }
      const origModel = String(baseline?.model || baseline?.modelLabel || '').toLowerCase();
      if (origModel) {
        const matched = list.find(
          (m) =>
            m &&
            (String(m.slug || '').toLowerCase() === origModel ||
              String(m.id || '').toLowerCase() === origModel ||
              String(m.upstreamId || '').toLowerCase() === origModel ||
              String(m.label || '').toLowerCase() === origModel)
        );
        if (matched && matched.slug) return matched.slug;
      }
      return list[0]?.slug || '';
    }

    async function fetchModelsResult() {
      if (typeof options.listModels !== 'function') {
        return { ok: true, models: [], error: '' };
      }
      try {
        const res = await options.listModels();
        if (Array.isArray(res)) {
          return { ok: true, models: res, error: '' };
        }
        if (res && typeof res === 'object') {
          if (res.ok === false) {
            return {
              ok: false,
              models: [],
              error: String(res.error || 'list_models_failed')
            };
          }
          return {
            ok: true,
            models: Array.isArray(res.models) ? res.models : [],
            error: ''
          };
        }
        return { ok: false, models: [], error: 'list_models_failed' };
      } catch (err) {
        return {
          ok: false,
          models: [],
          error: String(err?.message || err || 'list_models_failed')
        };
      }
    }

    function renderAlertBanner(copy) {
      const c = copy || resolveReplayCopy(state.lang);
      const hasErr = Boolean(state.errorText);
      alertBanner.hidden = !hasErr;
      alertTextEl.textContent = hasErr ? state.errorText : '';
      alertDismissBtn.textContent = c.dismissError;
      alertDismissBtn.setAttribute('aria-label', c.dismissError);
    }

    async function reloadModels() {
      if (state.disposed || !state.open || state.loadingContext || state.running) return;
      const seq = openSeq;
      const reloadSeq = ++modelsReloadSeq;
      state.loadingModels = true;
      render();
      try {
        const modelsRes = await fetchModelsResult();
        if (seq !== openSeq || reloadSeq !== modelsReloadSeq || !state.open || state.disposed || state.running) {
          return;
        }
        if (modelsRes.ok) {
          state.models = modelsRes.models;
          state.modelsLoadError = '';
          state.selectedModel = pickSelectedModel(modelsRes.models, state.baseline, state.selectedModel);
        } else {
          state.models = [];
          state.modelsLoadError = modelsRes.error;
          state.selectedModel = '';
        }
      } finally {
        if (seq === openSeq && reloadSeq === modelsReloadSeq && !state.disposed) {
          state.loadingModels = false;
          if (state.open && !state.running) {
            render();
          }
        }
      }
    }

    function buildCompareTable(copy) {
      const table = doc.createElement('table');
      table.className = 'ag-replay-compare-table';
      const thead = doc.createElement('thead');
      const hr = doc.createElement('tr');
      for (const h of [copy.colMetric, copy.colOriginal, copy.colReplayed]) {
        const th = doc.createElement('th');
        th.textContent = h;
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = doc.createElement('tbody');
      const b = state.baseline || {};
      const r = state.replayedMetrics || {};
      const rows = [
        [copy.metricModel, b.modelLabel || b.model || '—', r.actualModel || r.modelLabel || '—'],
        [copy.metricTtft, fmtMs(b.ttftMs), fmtMs(r.ttftMs)],
        [copy.metricDuration, fmtMs(b.durationMs), fmtMs(r.durationMs)],
        [copy.metricTokens, fmtTokPair(b.inputTokens, b.outputTokens), fmtTokPair(r.inputTokens, r.outputTokens)],
        [copy.metricCost, fmtUsd(b.costUsd), fmtUsd(r.costUsd)]
      ];
      for (const [label, origVal, repVal] of rows) {
        const tr = doc.createElement('tr');
        const td1 = doc.createElement('td');
        td1.textContent = label;
        const td2 = doc.createElement('td');
        td2.textContent = origVal;
        const td3 = doc.createElement('td');
        td3.textContent = repVal;
        tr.appendChild(td1);
        tr.appendChild(td2);
        tr.appendChild(td3);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      return table;
    }

    function renderOutputOnly() {
      const copy = resolveReplayCopy(state.lang);
      if (compareWrapEl) {
        const oldTable = compareWrapEl.querySelector('table');
        const nextTable = buildCompareTable(copy);
        if (oldTable) oldTable.replaceWith(nextTable);
        else compareWrapEl.appendChild(nextTable);
      }
      if (reasoningDetailsEl && reasoningPreEl) {
        reasoningDetailsEl.hidden = !state.streamReasoning;
        reasoningPreEl.textContent = state.streamReasoning;
      }
      if (outputPreEl) {
        outputPreEl.textContent = state.streamText || (state.running ? copy.running : copy.outputEmpty);
      }
      if (toolCallsWrapEl) {
        toolCallsWrapEl.replaceChildren();
        toolCallsWrapEl.hidden = state.toolCalls.length === 0;
        if (state.toolCalls.length > 0) {
          const ttl = doc.createElement('div');
          ttl.className = 'ag-replay-sec-title';
          ttl.textContent = formatTemplate(copy.toolCallsTitle, { n: state.toolCalls.length });
          toolCallsWrapEl.appendChild(ttl);
          for (const tc of state.toolCalls) {
            const card = doc.createElement('div');
            card.className = 'ag-replay-tool-card';
            const nm = doc.createElement('div');
            nm.className = 'ag-replay-tool-name';
            nm.textContent = String(tc.name || 'tool');
            const pre = doc.createElement('pre');
            pre.className = 'ag-replay-pre';
            try {
              pre.textContent = JSON.stringify(tc.args || {}, null, 2);
            } catch {
              pre.textContent = '{}';
            }
            card.appendChild(nm);
            card.appendChild(pre);
            toolCallsWrapEl.appendChild(card);
          }
        }
      }
    }

    function render() {
      const copy = resolveReplayCopy(state.lang);
      backdrop.setAttribute('data-ag-replay-theme', state.theme);
      titleEl.textContent = copy.title;
      sourceBadge.textContent = state.source === 'trace' ? copy.sourceTrace : copy.sourceLedger;
      closeBtn.textContent = copy.close;

      runBtn.textContent = state.running ? copy.running : copy.run;
      runBtn.disabled = state.running || state.loadingContext || state.models.length === 0;
      cancelBtn.hidden = !state.running;
      cancelBtn.disabled = state.cancelling;
      cancelBtn.textContent = state.cancelling ? copy.cancelling : copy.cancel;
      statusEl.textContent = state.loadingContext
        ? copy.loadingContext
        : (state.statusText || (state.redactedTotal > 0 ? formatTemplate(copy.redactedCount, { n: state.redactedTotal }) : ''));
      renderAlertBanner(copy);

      const frag = doc.createDocumentFragment();

      compareWrapEl = doc.createElement('div');
      compareWrapEl.className = 'ag-replay-compare';
      compareWrapEl.setAttribute('data-ag-replay-compare', 'true');
      const cmpTitle = doc.createElement('div');
      cmpTitle.className = 'ag-replay-sec-title';
      cmpTitle.textContent = copy.baselineTitle;
      compareWrapEl.appendChild(cmpTitle);
      compareWrapEl.appendChild(buildCompareTable(copy));
      frag.appendChild(compareWrapEl);

      if (state.metadataOnly && !state.loadingContext) {
        const notice = doc.createElement('div');
        notice.className = 'ag-replay-notice';
        notice.setAttribute('data-ag-replay-metadata-notice', 'true');
        notice.textContent = copy.metadataOnlyNotice;
        frag.appendChild(notice);
      }

      if (!state.loadingContext && state.modelsLoadError) {
        const errNotice = doc.createElement('div');
        errNotice.className = 'ag-replay-error ag-replay-models-error';
        errNotice.setAttribute('data-ag-replay-models-error', 'true');
        const errText = doc.createElement('span');
        errText.className = 'ag-replay-models-error-text';
        errText.textContent = formatTemplate(copy.modelsLoadError, { error: state.modelsLoadError });
        const retryBtn = doc.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'ag-replay-btn ag-replay-btn-sm';
        retryBtn.setAttribute('data-ag-replay-retry-models', 'true');
        retryBtn.textContent = state.loadingModels ? copy.retryingModels : copy.retryModels;
        retryBtn.disabled = state.running || state.loadingModels;
        retryBtn.addEventListener('click', () => {
          void reloadModels();
        });
        errNotice.appendChild(errText);
        errNotice.appendChild(retryBtn);
        frag.appendChild(errNotice);
      } else if (!state.loadingContext && state.models.length === 0) {
        const noMod = doc.createElement('div');
        noMod.className = 'ag-replay-notice';
        noMod.setAttribute('data-ag-replay-no-models', 'true');
        noMod.textContent = copy.noModelsNotice;
        frag.appendChild(noMod);
      }

      const controls = doc.createElement('div');
      controls.className = 'ag-replay-controls';

      const modelField = doc.createElement('div');
      modelField.className = 'ag-replay-field';
      const modelLbl = doc.createElement('label');
      modelLbl.textContent = copy.modelLabel;
      const modelSel = doc.createElement('select');
      modelSel.className = 'ag-replay-select';
      modelSel.setAttribute('data-ag-replay-model', 'true');
      modelSel.disabled = state.running || state.models.length === 0;
      for (const m of state.models) {
        const opt = doc.createElement('option');
        opt.value = m.slug;
        opt.textContent = m.providerName ? `${m.label} (${m.providerName})` : m.label;
        if (m.slug === state.selectedModel) opt.selected = true;
        modelSel.appendChild(opt);
      }
      modelSel.addEventListener('change', () => {
        state.selectedModel = modelSel.value;
      });
      modelField.appendChild(modelLbl);
      modelField.appendChild(modelSel);

      const effortField = doc.createElement('div');
      effortField.className = 'ag-replay-field';
      const effortLbl = doc.createElement('label');
      effortLbl.textContent = copy.effortLabel;
      const effortSel = doc.createElement('select');
      effortSel.className = 'ag-replay-select';
      effortSel.setAttribute('data-ag-replay-effort', 'true');
      effortSel.disabled = state.running;
      const effortOpts = [
        ['', copy.effortAuto],
        ['none', copy.effortNone],
        ['low', copy.effortLow],
        ['medium', copy.effortMedium],
        ['high', copy.effortHigh],
        ['max', copy.effortMax]
      ];
      for (const [val, lbl] of effortOpts) {
        const opt = doc.createElement('option');
        opt.value = val;
        opt.textContent = lbl;
        if (val === state.effort) opt.selected = true;
        effortSel.appendChild(opt);
      }
      effortSel.addEventListener('change', () => {
        state.effort = effortSel.value;
      });
      effortField.appendChild(effortLbl);
      effortField.appendChild(effortSel);

      const tempField = doc.createElement('div');
      tempField.className = 'ag-replay-field';
      const tempLbl = doc.createElement('label');
      tempLbl.textContent = copy.tempLabel;
      const tempInput = doc.createElement('input');
      tempInput.type = 'number';
      tempInput.min = '0';
      tempInput.max = '2';
      tempInput.step = '0.1';
      tempInput.className = 'ag-replay-input';
      tempInput.setAttribute('data-ag-replay-temperature', 'true');
      tempInput.placeholder = copy.tempPlaceholder;
      tempInput.value = state.temperature;
      tempInput.disabled = state.running;
      tempInput.addEventListener('input', () => {
        state.temperature = tempInput.value;
      });
      tempField.appendChild(tempLbl);
      tempField.appendChild(tempInput);

      controls.appendChild(modelField);
      controls.appendChild(effortField);
      controls.appendChild(tempField);
      frag.appendChild(controls);

      const redactRow = doc.createElement('div');
      redactRow.className = 'ag-replay-redact-row';
      const redactLbl = doc.createElement('label');
      redactLbl.className = 'ag-replay-redact-label';
      const redactCb = doc.createElement('input');
      redactCb.type = 'checkbox';
      redactCb.checked = state.redactSecrets;
      redactCb.disabled = state.running;
      redactCb.setAttribute('data-ag-replay-redact', 'true');
      redactCb.addEventListener('change', () => {
        state.redactSecrets = redactCb.checked;
      });
      const redactTxt = doc.createElement('span');
      redactTxt.textContent = copy.redactLabel;
      redactLbl.appendChild(redactCb);
      redactLbl.appendChild(redactTxt);
      redactRow.appendChild(redactLbl);
      if (state.tools.length > 0) {
        const toolsBadge = doc.createElement('span');
        toolsBadge.className = 'ag-replay-badge';
        toolsBadge.setAttribute('data-ag-replay-tools-count', String(state.tools.length));
        toolsBadge.textContent = formatTemplate(copy.toolsBadge, { n: state.tools.length });
        redactRow.appendChild(toolsBadge);
      }
      frag.appendChild(redactRow);

      const sysField = doc.createElement('div');
      sysField.className = 'ag-replay-field';
      const sysLbl = doc.createElement('label');
      sysLbl.textContent = copy.systemLabel;
      const sysTa = doc.createElement('textarea');
      sysTa.className = 'ag-replay-textarea';
      sysTa.setAttribute('data-ag-replay-system', 'true');
      sysTa.placeholder = copy.systemPlaceholder;
      sysTa.value = state.systemInstruction;
      sysTa.disabled = state.running;
      sysTa.addEventListener('input', () => {
        state.systemInstruction = sysTa.value;
      });
      sysField.appendChild(sysLbl);
      sysField.appendChild(sysTa);
      frag.appendChild(sysField);

      const msgSec = doc.createElement('div');
      const msgHeader = doc.createElement('div');
      msgHeader.className = 'ag-replay-sec-title';
      const msgTitle = doc.createElement('span');
      msgTitle.textContent = copy.messagesLabel;
      const addMsgBtn = doc.createElement('button');
      addMsgBtn.type = 'button';
      addMsgBtn.className = 'ag-replay-btn ag-replay-btn-sm';
      addMsgBtn.setAttribute('data-ag-replay-add-msg', 'true');
      addMsgBtn.textContent = copy.addMessage;
      addMsgBtn.disabled = state.running;
      addMsgBtn.addEventListener('click', () => {
        const lastRole = state.messages.length ? state.messages[state.messages.length - 1].role : 'assistant';
        state.messages.push({ role: lastRole === 'user' ? 'assistant' : 'user', text: '' });
        render();
      });
      msgHeader.appendChild(msgTitle);
      msgHeader.appendChild(addMsgBtn);
      msgSec.appendChild(msgHeader);

      const msgList = doc.createElement('div');
      msgList.className = 'ag-replay-msg-list';
      state.messages.forEach((msg, idx) => {
        const card = doc.createElement('div');
        card.className = 'ag-replay-msg-card';
        const head = doc.createElement('div');
        head.className = 'ag-replay-msg-head';

        const roleSel = doc.createElement('select');
        roleSel.className = 'ag-replay-select ag-replay-msg-role';
        roleSel.disabled = state.running;
        for (const [rVal, rLbl] of [['user', copy.roleUser], ['assistant', copy.roleAssistant]]) {
          const opt = doc.createElement('option');
          opt.value = rVal;
          opt.textContent = rLbl;
          if (msg.role === rVal) opt.selected = true;
          roleSel.appendChild(opt);
        }
        roleSel.addEventListener('change', () => {
          state.messages[idx].role = roleSel.value;
        });
        head.appendChild(roleSel);

        if (state.messages.length > 1) {
          const rmBtn = doc.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'ag-replay-btn ag-replay-btn-sm';
          rmBtn.textContent = copy.removeMessage;
          rmBtn.disabled = state.running;
          rmBtn.addEventListener('click', () => {
            state.messages.splice(idx, 1);
            render();
          });
          head.appendChild(rmBtn);
        }
        card.appendChild(head);

        const ta = doc.createElement('textarea');
        ta.className = 'ag-replay-textarea';
        ta.setAttribute('data-ag-replay-msg-index', String(idx));
        ta.placeholder = copy.messagePlaceholder;
        ta.value = msg.text;
        ta.disabled = state.running;
        ta.addEventListener('input', () => {
          state.messages[idx].text = ta.value;
        });
        card.appendChild(ta);
        msgList.appendChild(card);
      });
      msgSec.appendChild(msgList);
      frag.appendChild(msgSec);

      const outBox = doc.createElement('div');
      outBox.className = 'ag-replay-output-box';
      const outTitle = doc.createElement('div');
      outTitle.className = 'ag-replay-sec-title';
      outTitle.textContent = copy.outputTitle;
      outBox.appendChild(outTitle);

      reasoningDetailsEl = doc.createElement('details');
      reasoningDetailsEl.className = 'ag-replay-reasoning';
      reasoningDetailsEl.hidden = !state.streamReasoning;
      const rSum = doc.createElement('summary');
      rSum.textContent = copy.reasoningTitle;
      reasoningPreEl = doc.createElement('pre');
      reasoningPreEl.className = 'ag-replay-pre';
      reasoningPreEl.textContent = state.streamReasoning;
      reasoningDetailsEl.appendChild(rSum);
      reasoningDetailsEl.appendChild(reasoningPreEl);
      outBox.appendChild(reasoningDetailsEl);

      outputPreEl = doc.createElement('pre');
      outputPreEl.className = 'ag-replay-pre';
      outputPreEl.setAttribute('data-ag-replay-output', 'true');
      outputPreEl.textContent = state.streamText || (state.running ? copy.running : copy.outputEmpty);
      outBox.appendChild(outputPreEl);

      toolCallsWrapEl = doc.createElement('div');
      toolCallsWrapEl.hidden = state.toolCalls.length === 0;
      outBox.appendChild(toolCallsWrapEl);
      frag.appendChild(outBox);

      const prevScrollTop = Number.isFinite(body.scrollTop) ? body.scrollTop : 0;
      const focusSnapshot = captureBodyFocusSnapshot();
      body.replaceChildren(frag);
      body.scrollTop = prevScrollTop;
      restoreBodyFocusSnapshot(focusSnapshot, prevScrollTop);
      if (state.toolCalls.length > 0) renderOutputOnly();
    }

    function isInsideBody(el) {
      if (!el) return false;
      if (typeof body.contains === 'function') return body.contains(el);
      let cur = el;
      while (cur) {
        if (cur === body) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    function captureBodyFocusSnapshot() {
      const activeEl = (rootNode && rootNode !== doc && rootNode.activeElement) || doc.activeElement || null;
      if (!isInsideBody(activeEl) || typeof activeEl.getAttribute !== 'function') return null;
      let selector = '';
      if (activeEl.getAttribute('data-ag-replay-system') === 'true') {
        selector = '[data-ag-replay-system="true"]';
      } else {
        const msgIdx = activeEl.getAttribute('data-ag-replay-msg-index');
        if (msgIdx !== null && msgIdx !== '') {
          selector = `[data-ag-replay-msg-index="${msgIdx}"]`;
        } else if (activeEl.getAttribute('data-ag-replay-temperature') === 'true') {
          selector = '[data-ag-replay-temperature="true"]';
        }
      }
      if (!selector) return null;
      const hasSelection = typeof activeEl.selectionStart === 'number' && typeof activeEl.selectionEnd === 'number';
      return {
        selector,
        hasSelection,
        selectionStart: hasSelection ? activeEl.selectionStart : 0,
        selectionEnd: hasSelection ? activeEl.selectionEnd : 0,
        selectionDirection: hasSelection && typeof activeEl.selectionDirection === 'string' ? activeEl.selectionDirection : 'none'
      };
    }

    function restoreBodyFocusSnapshot(snapshot, scrollTop) {
      if (!snapshot || typeof body.querySelector !== 'function') return;
      const nextEl = body.querySelector(snapshot.selector);
      if (!nextEl || nextEl.disabled) return;
      if (typeof nextEl.focus === 'function') {
        try {
          nextEl.focus({ preventScroll: true });
        } catch {
          try {
            nextEl.focus();
          } catch {}
        }
      }
      if (snapshot.hasSelection && typeof nextEl.setSelectionRange === 'function') {
        const maxLen = String(nextEl.value || '').length;
        const start = Math.max(0, Math.min(snapshot.selectionStart, maxLen));
        const end = Math.max(start, Math.min(snapshot.selectionEnd, maxLen));
        try {
          nextEl.setSelectionRange(start, end, snapshot.selectionDirection);
        } catch {}
      }
      body.scrollTop = scrollTop;
    }

    async function abortActiveReplay() {
      if (!state.running && !state.activeReplayId) return;
      const targetId = state.activeReplayId;
      state.cancelling = true;
      render();
      try {
        if (typeof options.abortReplay === 'function') {
          await options.abortReplay({ replayId: targetId });
        }
      } catch {}
      if (!targetId || state.activeReplayId === targetId) {
        state.running = false;
        state.cancelling = false;
        state.activeReplayId = '';
        state.statusText = resolveReplayCopy(state.lang).statusCancelled;
        render();
      }
    }

    async function runReplay() {
      if (state.running) return;
      const copy = resolveReplayCopy(state.lang);
      state.errorText = '';
      state.statusText = '';
      const validMessages = state.messages
        .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', text: String(m.text || '').trim() }))
        .filter((m) => m.text.length > 0);
      if (!validMessages.length) {
        state.errorText = copy.errorEmptyMsg;
        render();
        return;
      }
      if (!state.selectedModel) {
        state.errorText = copy.errorNoModel;
        render();
        return;
      }
      if (typeof options.executeReplay !== 'function') {
        state.errorText = copy.errorUnavailable;
        render();
        return;
      }

      const replayId = `rp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      state.running = true;
      state.cancelling = false;
      state.activeReplayId = replayId;
      state.streamText = '';
      state.streamReasoning = '';
      state.toolCalls = [];
      state.replayedMetrics = null;
      state.redactedTotal = 0;
      render();

      try {
        const tempVal = state.temperature !== '' ? Number(state.temperature) : null;
        const res = await options.executeReplay({
          replayId,
          modelRef: state.selectedModel,
          systemInstruction: state.systemInstruction,
          messages: validMessages,
          tools: state.tools,
          effort: state.effort || undefined,
          temperature: Number.isFinite(tempVal) ? tempVal : undefined,
          redactSecrets: state.redactSecrets
        });
        if (state.activeReplayId === replayId) {
          state.running = false;
          state.cancelling = false;
          state.activeReplayId = '';
          if (res && res.ok) {
            if (res.metrics) state.replayedMetrics = res.metrics;
            if (typeof res.text === 'string' && !state.streamText) state.streamText = res.text;
            if (typeof res.reasoning === 'string' && !state.streamReasoning) state.streamReasoning = res.reasoning;
            if (Array.isArray(res.toolCalls) && !state.toolCalls.length) state.toolCalls = res.toolCalls.slice();
            state.redactedTotal = Number(res.redactionStats?.total ?? res.redactionStats?.totalRedacted ?? state.redactedTotal ?? 0);
            state.statusText = copy.statusCompleted;
          } else if (res && res.cancelled) {
            state.statusText = copy.statusCancelled;
          } else {
            state.errorText = String(res?.error || 'Replay failed');
          }
          render();
        }
      } catch (err) {
        if (state.activeReplayId === replayId) {
          state.running = false;
          state.cancelling = false;
          state.activeReplayId = '';
          state.errorText = String(err?.message || 'Replay failed');
          render();
        }
      }
    }

    const isCurrentOpen = (seq) => seq === openSeq && state.open && !state.disposed;

    async function close() {
      openSeq += 1;
      if (!state.open) return;
      state.open = false;
      state.loadingContext = false;
      state.loadingModels = false;
      backdrop.hidden = true;
      if (state.running || state.activeReplayId) {
        await abortActiveReplay();
      }
    }

    alertDismissBtn.addEventListener('click', () => {
      state.errorText = '';
      renderAlertBanner();
    });
    closeBtn.addEventListener('click', () => { void close(); });
    cancelBtn.addEventListener('click', () => { void abortActiveReplay(); });
    runBtn.addEventListener('click', () => { void runReplay(); });
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) void close();
    });
    const onKeyDown = (ev) => {
      if (state.open && ev.key === 'Escape') {
        ev.preventDefault();
        void close();
      }
    };
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('keydown', onKeyDown);
    }

    async function open(openOpts = {}) {
      if (state.disposed) return;
      const seq = ++openSeq;
      if (state.running || state.activeReplayId) {
        await abortActiveReplay();
        if (seq !== openSeq || state.disposed) return;
      }
      state.open = true;
      state.lang = openOpts.lang || state.lang;
      state.theme = openOpts.theme || state.theme;
      state.source = openOpts.source === 'trace' ? 'trace' : 'ledger';
      state.loadingContext = true;
      state.loadingModels = false;
      state.modelsLoadError = '';
      state.metadataOnly = false;
      state.systemInstruction = '';
      state.messages = [{ role: 'user', text: '' }];
      state.tools = [];
      state.replayedMetrics = null;
      state.streamText = '';
      state.streamReasoning = '';
      state.toolCalls = [];
      state.errorText = '';
      state.statusText = '';
      state.redactedTotal = 0;
      state.baseline = normalizeReplayBaseline(openOpts.baseline || {});
      body.scrollTop = 0;
      backdrop.hidden = false;
      render();

      try {
        const [modelsRes, hydrated] = await Promise.all([
          fetchModelsResult(),
          typeof openOpts.hydrate === 'function' ? Promise.resolve(openOpts.hydrate()).catch(() => null) : Promise.resolve(openOpts.hydrated || null)
        ]);
        if (!isCurrentOpen(seq)) return;
        if (modelsRes.ok) {
          state.models = modelsRes.models;
          state.modelsLoadError = '';
        } else {
          state.models = [];
          state.modelsLoadError = modelsRes.error;
        }
        if (hydrated && typeof hydrated === 'object') {
          state.systemInstruction = String(hydrated.systemInstruction || '');
          state.messages = Array.isArray(hydrated.messages) && hydrated.messages.length
            ? hydrated.messages.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', text: String(m.text || '') }))
            : [{ role: 'user', text: '' }];
          state.tools = Array.isArray(hydrated.tools) ? hydrated.tools : [];
          state.metadataOnly = Boolean(hydrated.metadataOnly);
          if (hydrated.baseline) state.baseline = mergeReplayBaseline(state.baseline, hydrated.baseline);
        } else {
          state.metadataOnly = true;
        }
        state.selectedModel = pickSelectedModel(state.models, state.baseline);
      } finally {
        if (isCurrentOpen(seq)) {
          state.loadingContext = false;
          render();
        }
      }
    }

    function dispose() {
      openSeq += 1;
      state.disposed = true;
      state.open = false;
      state.loadingContext = false;
      state.loadingModels = false;
      if (state.running || state.activeReplayId) {
        void abortActiveReplay();
      }
      if (typeof unsubscribeReplayEvents === 'function') {
        try { unsubscribeReplayEvents(); } catch {}
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('keydown', onKeyDown);
      }
      backdrop.remove();
    }

    return {
      open,
      close,
      abortActiveReplay,
      reloadModels,
      runReplay,
      dispose,
      getState: () => ({ ...state }),
      elements: { backdrop, panel, alertBanner, body, runBtn, cancelBtn, closeBtn }
    };
  }

  const api = {
    REPLAY_DRAWER_I18N,
    hydrateReplayPayloadFromData,
    buildReplayDrawerCss,
    createRequestReplayDrawer
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (globalObj) {
    globalObj.AGRequestReplayDrawer = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
