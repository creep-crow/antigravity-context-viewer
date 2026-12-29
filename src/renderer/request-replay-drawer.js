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
      addVariant: '+ 添加对比变体',
      removeVariant: '移除',
      variantLabel: '变体 {label}',
      runAll: '全部运行',
      cancelAll: '全部取消',
      runPane: '运行',
      customPromptToggle: '独立提示词',
      sharedPromptTitle: '共享提示词',
      diffToggle: '文本差异对比',
      diffLeftLabel: '基线',
      diffRightLabel: '对比',
      diffIdentical: '两份输出文本完全一致。',
      diffEmpty: '尚无可对比的输出内容，请先运行重放或选择其他来源。',
      baselineResponseOption: '原始响应',
      statusRunningCount: '{n} 个变体运行中…',
      maxVariantsHint: '最多同时开启 4 个变体',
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
      addVariant: '+ 新增對比變體',
      removeVariant: '移除',
      variantLabel: '變體 {label}',
      runAll: '全部執行',
      cancelAll: '全部取消',
      runPane: '執行',
      customPromptToggle: '獨立提示詞',
      sharedPromptTitle: '共享提示詞',
      diffToggle: '文字差異對比',
      diffLeftLabel: '基線',
      diffRightLabel: '對比',
      diffIdentical: '兩份輸出文字完全一致。',
      diffEmpty: '尚無可對比的輸出內容，請先執行重放或選擇其他來源。',
      baselineResponseOption: '原始回應',
      statusRunningCount: '{n} 個變體執行中…',
      maxVariantsHint: '最多同時開啟 4 個變體',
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
      addVariant: '+ Add Variant',
      removeVariant: 'Remove',
      variantLabel: 'Variant {label}',
      runAll: 'Run All',
      cancelAll: 'Cancel All',
      runPane: 'Run',
      customPromptToggle: 'Custom Prompt',
      sharedPromptTitle: 'Shared Prompt',
      diffToggle: 'Inline Diff',
      diffLeftLabel: 'Base',
      diffRightLabel: 'Compare',
      diffIdentical: 'Outputs are identical.',
      diffEmpty: 'No output text available to compare yet. Run a variant or choose another source.',
      baselineResponseOption: 'Original Response',
      statusRunningCount: '{n} running…',
      maxVariantsHint: 'Maximum 4 variants',
      modelsLoadError: 'Failed to load external models: {error}',
      retryModels: 'Retry',
      retryingModels: 'Retrying…',
      dismissError: 'Dismiss'
    }
  });

  const MAX_VARIANT_PANES = 4;
  const VARIANT_LETTERS = ['A', 'B', 'C', 'D'];

  function computeLineDiff(leftText, rightText) {
    const leftRaw = String(leftText ?? '');
    const rightRaw = String(rightText ?? '');
    if (!leftRaw && !rightRaw) return [];
    const a = leftRaw ? leftRaw.split(/\r?\n/) : [];
    const b = rightRaw ? rightRaw.split(/\r?\n/) : [];
    const m = a.length;
    const n = b.length;

    if (m * n > 160000) {
      let prefix = 0;
      while (prefix < m && prefix < n && a[prefix] === b[prefix]) prefix += 1;
      let suffix = 0;
      while (
        suffix < m - prefix &&
        suffix < n - prefix &&
        a[m - 1 - suffix] === b[n - 1 - suffix]
      ) {
        suffix += 1;
      }
      const out = [];
      for (let i = 0; i < prefix; i += 1) out.push({ type: 'eq', text: a[i] });
      for (let i = prefix; i < m - suffix; i += 1) out.push({ type: 'del', text: a[i] });
      for (let j = prefix; j < n - suffix; j += 1) out.push({ type: 'add', text: b[j] });
      for (let i = m - suffix; i < m; i += 1) out.push({ type: 'eq', text: a[i] });
      return out;
    }

    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a[i] === b[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    const diff = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        diff.push({ type: 'eq', text: a[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        diff.push({ type: 'del', text: a[i] });
        i += 1;
      } else {
        diff.push({ type: 'add', text: b[j] });
        j += 1;
      }
    }
    while (i < m) {
      diff.push({ type: 'del', text: a[i] });
      i += 1;
    }
    while (j < n) {
      diff.push({ type: 'add', text: b[j] });
      j += 1;
    }
    return diff;
  }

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

    let baselineResponseText = '';
    const directRespCandidates = [
      request?.baselineResponseText,
      request?.assistantResponse,
      request?.responseText,
      request?.response
    ];
    for (const cand of directRespCandidates) {
      if (typeof cand === 'string' && cand.trim()) {
        baselineResponseText = cand.trim();
        break;
      }
    }
    if (!baselineResponseText && maxStep !== null) {
      const rawSteps = Array.isArray(turnState?.steps)
        ? turnState.steps
        : (Array.isArray(turnState?.tailSteps) ? turnState.tailSteps : []);
      const stepOffset = parseNonNegInt(turnState?.stepOffset) ?? 0;
      for (let i = 0; i < rawSteps.length; i += 1) {
        const st = rawSteps[i];
        if (!st || typeof st !== 'object') continue;
        const idx = parseNonNegInt(st.stepIndex) ?? (stepOffset + i);
        if (idx === maxStep) {
          const assistantText =
            (typeof st.plannerResponse?.response === 'string' ? st.plannerResponse.response : '') ||
            (typeof st.plannerResponse?.modifiedResponse === 'string' ? st.plannerResponse.modifiedResponse : '') ||
            (typeof st.plannerResponse?.text === 'string' ? st.plannerResponse.text : '') ||
            ((st.role === 'assistant' || st.role === 'model') && typeof st.text === 'string' ? st.text : '');
          if (assistantText && assistantText.trim()) {
            baselineResponseText = assistantText.trim();
            break;
          }
        }
      }
    }
    if (!baselineResponseText && maxStep !== null && Array.isArray(timeline?.recentConversationTurns)) {
      for (const tr of timeline.recentConversationTurns) {
        if (!tr || typeof tr !== 'object') continue;
        const tStep = parseNonNegInt(tr.stepIndex);
        const role = (tr.role === 'assistant' || tr.role === 'model') ? 'assistant' : 'user';
        if (tStep === maxStep && role === 'assistant') {
          const text = String(tr.text || '').trim();
          if (text) {
            baselineResponseText = text;
            break;
          }
        }
      }
    }
    if (!baselineResponseText && maxStep !== null && Array.isArray(timeline?.turns)) {
      for (const t of timeline.turns) {
        if (!t || typeof t !== 'object') continue;
        const tStep = parseNonNegInt(t.stepIndex);
        if (tStep === maxStep) {
          const resp = String(t.assistantResponse || t.responsePreview || '').trim();
          if (resp) {
            baselineResponseText = resp;
            break;
          }
        }
      }
    }

    const baseline = normalizeReplayBaseline(request);

    return {
      systemInstruction,
      messages: finalMessages,
      tools,
      metadataOnly,
      stepIndex: maxStep,
      baselineResponseText,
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
  --ag-rp-diff-add-bg: rgba(52, 211, 153, 0.14);
  --ag-rp-diff-add-fg: #6ee7b7;
  --ag-rp-diff-del-bg: rgba(229, 83, 83, 0.16);
  --ag-rp-diff-del-fg: #fca5a5;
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
  --ag-rp-diff-add-bg: rgba(5, 150, 105, 0.12);
  --ag-rp-diff-add-fg: #065f46;
  --ag-rp-diff-del-bg: rgba(220, 38, 38, 0.10);
  --ag-rp-diff-del-fg: #991b1b;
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
  transition: width 160ms ease, transform 160ms ease;
}
.ag-replay-panel--split {
  width: min(1360px, 96vw);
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
.ag-replay-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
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
.ag-replay-compare-scroll {
  overflow-x: auto;
}
.ag-replay-diff-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--ag-rp-border);
  font-size: 12px;
  color: var(--ag-rp-muted);
}
.ag-replay-diff-select {
  width: auto;
  min-width: 132px;
  padding: 3px 6px;
  font-size: 11px;
}
.ag-replay-diff-box {
  margin-top: 8px;
  border: 1px solid var(--ag-rp-border);
  border-radius: 7px;
  background: var(--ag-rp-bg);
  max-height: 240px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
}
.ag-replay-diff-line {
  padding: 1px 8px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ag-replay-diff-add {
  background: var(--ag-rp-diff-add-bg);
  color: var(--ag-rp-diff-add-fg);
}
.ag-replay-diff-del {
  background: var(--ag-rp-diff-del-bg);
  color: var(--ag-rp-diff-del-fg);
}
.ag-replay-diff-eq {
  color: var(--ag-rp-muted);
}
.ag-replay-diff-empty {
  padding: 8px 10px;
  font-size: 12px;
  color: var(--ag-rp-muted);
  font-family: inherit;
}
.ag-replay-shared-prompt {
  border: 1px solid var(--ag-rp-border);
  border-radius: 10px;
  background: var(--ag-rp-surface);
  padding: 10px 12px;
}
.ag-replay-shared-prompt > summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 600;
  color: var(--ag-rp-fg);
}
.ag-replay-shared-prompt-body {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ag-replay-panes-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-items: start;
}
.ag-replay-pane {
  border: 1px solid var(--ag-rp-border);
  border-radius: 10px;
  background: var(--ag-rp-surface);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.ag-replay-pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  border-bottom: 1px solid var(--ag-rp-border);
  padding-bottom: 8px;
}
.ag-replay-pane-title-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ag-replay-pane-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--ag-rp-fg);
}
.ag-replay-pane-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--ag-rp-muted);
}
.ag-replay-pane-controls {
  display: grid;
  grid-template-columns: minmax(140px, 1.8fr) minmax(96px, 1fr) minmax(72px, 0.7fr);
  gap: 6px;
  align-items: end;
}
.ag-replay-pane-prompt {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--ag-rp-border);
}
@media (max-width: 900px) {
  .ag-replay-panes-grid {
    grid-template-columns: 1fr;
  }
  .ag-replay-controls,
  .ag-replay-pane-controls {
    grid-template-columns: 1fr;
  }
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

    let paneSeq = 0;

    function cloneMessages(list) {
      if (!Array.isArray(list) || !list.length) return [{ role: 'user', text: '' }];
      return list.map((m) => ({
        role: m && m.role === 'assistant' ? 'assistant' : 'user',
        text: String(m?.text ?? '')
      }));
    }

    function createVariantPane(init = {}) {
      paneSeq += 1;
      return {
        id: String(init.id || `pane_${paneSeq}`),
        model: String(init.model || ''),
        effort: String(init.effort || ''),
        temperature: init.temperature !== undefined && init.temperature !== null ? String(init.temperature) : '',
        customPromptEnabled: Boolean(init.customPromptEnabled),
        customPromptInitialized: Boolean(init.customPromptInitialized ?? init.customPromptEnabled),
        systemInstruction: String(init.systemInstruction || ''),
        messages: cloneMessages(init.messages),
        running: false,
        cancelling: false,
        activeReplayId: '',
        streamText: '',
        streamReasoning: '',
        toolCalls: [],
        metrics: null,
        redactedTotal: 0,
        errorText: '',
        statusText: ''
      };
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
      redactSecrets: true,
      systemInstruction: '',
      messages: [{ role: 'user', text: '' }],
      tools: [],
      baseline: {},
      baselineResponseText: '',
      panes: [createVariantPane()],
      diffEnabled: false,
      diffLeftKey: '',
      diffRightKey: '',
      disposed: false
    };

    function getPaneLabel(idx, copy) {
      const letter = VARIANT_LETTERS[idx] || String(idx + 1);
      return formatTemplate(copy.variantLabel, { label: letter });
    }

    function findPaneById(paneId) {
      if (!paneId) return state.panes[0] || null;
      return state.panes.find((p) => p.id === paneId) || null;
    }

    function findPaneByReplayId(replayId) {
      if (!replayId) return null;
      return state.panes.find((p) => p.activeReplayId === replayId) || null;
    }

    function anyPaneRunning() {
      return state.panes.some((p) => p.running);
    }

    function anyPaneCancelling() {
      return state.panes.some((p) => p.cancelling);
    }

    function ensureValidDiffKeys() {
      const validKeys = [];
      if (state.baselineResponseText) validKeys.push('original');
      for (const p of state.panes) validKeys.push(`pane:${p.id}`);

      if (!validKeys.includes(state.diffLeftKey)) {
        if (state.panes.length >= 2) {
          state.diffLeftKey = `pane:${state.panes[0].id}`;
        } else if (state.baselineResponseText) {
          state.diffLeftKey = 'original';
        } else {
          state.diffLeftKey = validKeys[0] || '';
        }
      }
      if (!validKeys.includes(state.diffRightKey) || state.diffRightKey === state.diffLeftKey) {
        if (state.panes.length >= 2) {
          state.diffRightKey =
            state.diffLeftKey === `pane:${state.panes[0].id}`
              ? `pane:${state.panes[1].id}`
              : `pane:${state.panes[0].id}`;
        } else {
          const other = validKeys.find((k) => k !== state.diffLeftKey);
          state.diffRightKey = other || validKeys[0] || '';
        }
      }
    }

    function resolveDiffSourceText(key) {
      if (key === 'original') return String(state.baselineResponseText || '');
      if (typeof key === 'string' && key.startsWith('pane:')) {
        const pane = findPaneById(key.slice(5));
        return pane ? String(pane.streamText || '') : '';
      }
      return '';
    }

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
    const headerActions = doc.createElement('div');
    headerActions.className = 'ag-replay-header-actions';
    const addVariantBtn = doc.createElement('button');
    addVariantBtn.type = 'button';
    addVariantBtn.className = 'ag-replay-btn ag-replay-btn-sm';
    addVariantBtn.setAttribute('data-ag-replay-add-variant', 'true');
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ag-replay-btn ag-replay-btn-sm';
    closeBtn.setAttribute('data-ag-replay-close', 'true');
    headerActions.appendChild(addVariantBtn);
    headerActions.appendChild(closeBtn);
    header.appendChild(titleWrap);
    header.appendChild(headerActions);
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
    cancelBtn.setAttribute('data-ag-replay-cancel-all', 'true');
    cancelBtn.hidden = true;
    const runBtn = doc.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'ag-replay-btn ag-replay-btn-primary';
    runBtn.setAttribute('data-ag-replay-run', 'true');
    runBtn.setAttribute('data-ag-replay-run-all', 'true');
    footerRight.appendChild(cancelBtn);
    footerRight.appendChild(runBtn);
    footer.appendChild(statusEl);
    footer.appendChild(footerRight);
    panel.appendChild(footer);

    mountRoot.appendChild(backdrop);

    const paneDomMap = new Map();
    const compareTtftCellMap = new Map();
    const dirtyPaneMap = new Map();
    const toolCallArgsCache = new WeakMap();
    let compareWrapEl = null;
    let diffOutputWrapEl = null;
    const diffThrottleMs = Number.isFinite(Number(options.diffThrottleMs)) && Number(options.diffThrottleMs) >= 0
      ? Number(options.diffThrottleMs)
      : 120;
    let diffRenderTimer = null;
    let diffRenderRafId = null;
    let diffRenderScheduled = false;
    let diffLastRenderedAt = 0;
    let outputRenderRafId = null;
    let outputRenderScheduled = false;

    function cancelScheduledOutputRender() {
      if (outputRenderRafId !== null && win && typeof win.cancelAnimationFrame === 'function') {
        try { win.cancelAnimationFrame(outputRenderRafId); } catch {}
      }
      outputRenderRafId = null;
      outputRenderScheduled = false;
      dirtyPaneMap.clear();
    }

    function markPaneDirty(paneId, patch) {
      if (!paneId) return;
      let dirty = dirtyPaneMap.get(paneId);
      if (!dirty) {
        dirty = { text: false, reasoning: false, toolCalls: false, ttft: false };
        dirtyPaneMap.set(paneId, dirty);
      }
      if (patch.text) dirty.text = true;
      if (patch.reasoning) dirty.reasoning = true;
      if (patch.toolCalls) dirty.toolCalls = true;
      if (patch.ttft) dirty.ttft = true;
    }

    function flushScheduledOutputRender() {
      outputRenderRafId = null;
      outputRenderScheduled = false;
      if (state.disposed || !state.open) {
        dirtyPaneMap.clear();
        return;
      }
      if (dirtyPaneMap.size === 0) return;
      const copy = resolveReplayCopy(state.lang);
      const entries = Array.from(dirtyPaneMap.entries());
      dirtyPaneMap.clear();
      let shouldScheduleDiff = false;
      for (const [paneId, dirty] of entries) {
        const pane = findPaneById(paneId);
        if (!pane) continue;
        if (dirty.ttft) {
          const ttftCell = compareTtftCellMap.get(pane.id);
          if (ttftCell) {
            ttftCell.textContent = fmtMs(pane.metrics?.ttftMs);
          }
        }
        const refs = paneDomMap.get(pane.id);
        if (refs) {
          if (dirty.reasoning && refs.reasoningDetailsEl && refs.reasoningPreEl) {
            refs.reasoningDetailsEl.hidden = !pane.streamReasoning;
            refs.reasoningPreEl.textContent = pane.streamReasoning;
          }
          if (dirty.text && refs.outputPreEl) {
            refs.outputPreEl.textContent = pane.streamText || (pane.running ? copy.running : copy.outputEmpty);
          }
          if (dirty.toolCalls && refs.toolCallsWrapEl) {
            renderPaneToolCalls(refs, pane.toolCalls, copy);
          }
        }
        if (
          dirty.text &&
          state.diffEnabled &&
          (state.diffLeftKey === `pane:${pane.id}` || state.diffRightKey === `pane:${pane.id}`)
        ) {
          shouldScheduleDiff = true;
        }
      }
      if (shouldScheduleDiff) {
        scheduleDiffRender();
      }
    }

    function scheduleOutputRender() {
      if (state.disposed || !state.open || dirtyPaneMap.size === 0) return;
      if (win && typeof win.requestAnimationFrame === 'function') {
        if (outputRenderScheduled) return;
        outputRenderScheduled = true;
        outputRenderRafId = win.requestAnimationFrame(flushScheduledOutputRender);
      } else {
        flushScheduledOutputRender();
      }
    }

    function cancelScheduledDiffRender() {
      if (diffRenderTimer !== null) {
        clearTimeout(diffRenderTimer);
        diffRenderTimer = null;
      }
      if (diffRenderRafId !== null && win && typeof win.cancelAnimationFrame === 'function') {
        try { win.cancelAnimationFrame(diffRenderRafId); } catch {}
      }
      diffRenderRafId = null;
      diffRenderScheduled = false;
    }

    function flushScheduledDiffRender() {
      diffRenderTimer = null;
      diffRenderRafId = null;
      diffRenderScheduled = false;
      if (state.disposed || !state.open || !state.diffEnabled || !diffOutputWrapEl) return;
      renderDiffBoxContent(resolveReplayCopy(state.lang));
    }

    function scheduleDiffRender() {
      if (state.disposed || !state.open || !state.diffEnabled || !diffOutputWrapEl) return;
      if (diffRenderScheduled) return;
      diffRenderScheduled = true;
      const elapsed = Date.now() - diffLastRenderedAt;
      const waitMs = Math.max(0, diffThrottleMs - elapsed);
      const useRaf = Boolean(win && typeof win.requestAnimationFrame === 'function');
      if (waitMs === 0 && useRaf) {
        diffRenderRafId = win.requestAnimationFrame(flushScheduledDiffRender);
      } else {
        const delay = waitMs > 0 ? waitMs : (diffThrottleMs > 0 ? 16 : 0);
        diffRenderTimer = setTimeout(() => {
          diffRenderTimer = null;
          if (state.disposed || !state.open || !state.diffEnabled || !diffOutputWrapEl) {
            diffRenderScheduled = false;
            return;
          }
          if (useRaf) {
            diffRenderRafId = win.requestAnimationFrame(flushScheduledDiffRender);
          } else {
            flushScheduledDiffRender();
          }
        }, delay);
      }
    }

    let unsubscribeReplayEvents = null;
    if (typeof options.onReplayEvent === 'function') {
      unsubscribeReplayEvents = options.onReplayEvent((evt) => {
        if (state.disposed || !evt || !evt.replayId) {
          return;
        }
        const pane = findPaneByReplayId(evt.replayId);
        if (!pane) return;

        if (evt.type === 'start') {
          pane.redactedTotal = Number(evt.redactionStats?.total ?? evt.redactionStats?.totalRedacted ?? 0);
        } else if (evt.type === 'delta') {
          const patch = { text: false, reasoning: false, ttft: false };
          if (typeof evt.thought === 'string' && evt.thought) {
            pane.streamReasoning += evt.thought;
            patch.reasoning = true;
          }
          if (typeof evt.text === 'string' && evt.text) {
            pane.streamText += evt.text;
            patch.text = true;
          }
          if (evt.ttftMs != null && pane.metrics?.ttftMs !== evt.ttftMs) {
            pane.metrics = {
              ...(pane.metrics || {}),
              ttftMs: evt.ttftMs
            };
            patch.ttft = true;
          }
          if (patch.text || patch.reasoning || patch.ttft) {
            markPaneDirty(pane.id, patch);
            scheduleOutputRender();
          }
        } else if (evt.type === 'tool_call' && evt.toolCall) {
          pane.toolCalls.push(evt.toolCall);
          markPaneDirty(pane.id, { toolCalls: true });
          scheduleOutputRender();
        } else if (evt.type === 'done') {
          cancelScheduledOutputRender();
          pane.running = false;
          pane.cancelling = false;
          pane.activeReplayId = '';
          if (evt.metrics) pane.metrics = evt.metrics;
          if (typeof evt.text === 'string' && evt.text && !pane.streamText) {
            pane.streamText = evt.text;
          }
          if (typeof evt.reasoning === 'string' && evt.reasoning && !pane.streamReasoning) {
            pane.streamReasoning = evt.reasoning;
          }
          if (Array.isArray(evt.toolCalls) && evt.toolCalls.length && !pane.toolCalls.length) {
            pane.toolCalls = evt.toolCalls.slice();
          }
          pane.redactedTotal = Number(evt.redactionStats?.total ?? evt.redactionStats?.totalRedacted ?? pane.redactedTotal ?? 0);
          pane.statusText = resolveReplayCopy(state.lang).statusCompleted;
          render();
        } else if (evt.type === 'error') {
          cancelScheduledOutputRender();
          pane.running = false;
          pane.cancelling = false;
          pane.activeReplayId = '';
          const copy = resolveReplayCopy(state.lang);
          if (evt.cancelled) {
            pane.statusText = copy.statusCancelled;
          } else {
            pane.errorText = String(evt.error || 'Replay failed');
          }
          render();
        }
      });
    }

    let openSeq = 0;
    let modelsReloadSeq = 0;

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
      const isMulti = state.panes.length > 1;
      const errText = !isMulti ? String(state.panes[0]?.errorText || '') : '';
      const hasErr = Boolean(errText);
      alertBanner.hidden = !hasErr;
      alertTextEl.textContent = hasErr ? errText : '';
      alertDismissBtn.textContent = c.dismissError;
      alertDismissBtn.setAttribute('aria-label', c.dismissError);
    }

    async function reloadModels() {
      if (state.disposed || !state.open || state.loadingContext || anyPaneRunning()) return;
      const seq = openSeq;
      const reloadSeq = ++modelsReloadSeq;
      state.loadingModels = true;
      render();
      try {
        const modelsRes = await fetchModelsResult();
        if (seq !== openSeq || reloadSeq !== modelsReloadSeq || !state.open || state.disposed || anyPaneRunning()) {
          return;
        }
        if (modelsRes.ok) {
          state.models = modelsRes.models;
          state.modelsLoadError = '';
          const usedModels = new Set();
          state.panes.forEach((pane, idx) => {
            if (idx === 0) {
              pane.model = pickSelectedModel(modelsRes.models, state.baseline, pane.model);
            } else if (!pane.model || !modelsRes.models.some((m) => m && m.slug === pane.model)) {
              const unused = modelsRes.models.find((m) => m && m.slug && !usedModels.has(m.slug));
              pane.model = unused ? unused.slug : pickSelectedModel(modelsRes.models, state.baseline, '');
            }
            if (pane.model) usedModels.add(pane.model);
          });
        } else {
          state.models = [];
          state.modelsLoadError = modelsRes.error;
          for (const pane of state.panes) {
            pane.model = '';
          }
        }
      } finally {
        if (seq === openSeq && reloadSeq === modelsReloadSeq && !state.disposed) {
          state.loadingModels = false;
          if (state.open && !anyPaneRunning()) {
            render();
          }
        }
      }
    }
    function buildCompareTable(copy) {
      compareTtftCellMap.clear();
      const table = doc.createElement('table');
      table.className = 'ag-replay-compare-table';
      const thead = doc.createElement('thead');
      const hr = doc.createElement('tr');
      const isMulti = state.panes.length > 1;
      const headers = [copy.colMetric, copy.colOriginal];
      if (!isMulti) {
        headers.push(copy.colReplayed);
      } else {
        state.panes.forEach((_p, idx) => {
          headers.push(getPaneLabel(idx, copy));
        });
      }
      for (const h of headers) {
        const th = doc.createElement('th');
        th.textContent = h;
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = doc.createElement('tbody');
      const b = state.baseline || {};
      const rowDefs = [
        {
          key: 'model',
          label: copy.metricModel,
          orig: b.modelLabel || b.model || '—',
          getVal: (pane) => {
            const m = pane.metrics || {};
            if (m.actualModel || m.modelLabel) return m.actualModel || m.modelLabel;
            const found = state.models.find((item) => item.slug === pane.model);
            return found ? found.label : (pane.model || '—');
          }
        },
        {
          key: 'ttft',
          label: copy.metricTtft,
          orig: fmtMs(b.ttftMs),
          getVal: (pane) => fmtMs(pane.metrics?.ttftMs)
        },
        {
          key: 'duration',
          label: copy.metricDuration,
          orig: fmtMs(b.durationMs),
          getVal: (pane) => fmtMs(pane.metrics?.durationMs)
        },
        {
          key: 'tokens',
          label: copy.metricTokens,
          orig: fmtTokPair(b.inputTokens, b.outputTokens),
          getVal: (pane) => fmtTokPair(pane.metrics?.inputTokens, pane.metrics?.outputTokens)
        },
        {
          key: 'cost',
          label: copy.metricCost,
          orig: fmtUsd(b.costUsd),
          getVal: (pane) => fmtUsd(pane.metrics?.costUsd)
        }
      ];

      for (const row of rowDefs) {
        const tr = doc.createElement('tr');
        const tdLabel = doc.createElement('td');
        tdLabel.textContent = row.label;
        const tdOrig = doc.createElement('td');
        tdOrig.textContent = row.orig;
        tr.appendChild(tdLabel);
        tr.appendChild(tdOrig);
        for (const pane of state.panes) {
          const td = doc.createElement('td');
          td.textContent = row.getVal(pane);
          if (row.key === 'ttft') {
            compareTtftCellMap.set(pane.id, td);
          }
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      return table;
    }

    function renderDiffBoxContent(copy) {
      if (!diffOutputWrapEl) return;
      const prevScrollTop = typeof diffOutputWrapEl.scrollTop === 'number' ? diffOutputWrapEl.scrollTop : null;
      diffLastRenderedAt = Date.now();
      diffOutputWrapEl.replaceChildren();
      diffOutputWrapEl.hidden = !state.diffEnabled;
      if (!state.diffEnabled) return;

      ensureValidDiffKeys();
      const leftText = resolveDiffSourceText(state.diffLeftKey);
      const rightText = resolveDiffSourceText(state.diffRightKey);
      if (!leftText && !rightText) {
        const emptyEl = doc.createElement('div');
        emptyEl.className = 'ag-replay-diff-empty';
        emptyEl.textContent = copy.diffEmpty;
        diffOutputWrapEl.appendChild(emptyEl);
        if (prevScrollTop !== null) diffOutputWrapEl.scrollTop = prevScrollTop;
        return;
      }
      const lines = computeLineDiff(leftText, rightText);
      const hasChanges = lines.some((ln) => ln.type !== 'eq');
      if (!hasChanges) {
        const sameEl = doc.createElement('div');
        sameEl.className = 'ag-replay-diff-empty';
        sameEl.textContent = copy.diffIdentical;
        diffOutputWrapEl.appendChild(sameEl);
        if (prevScrollTop !== null) diffOutputWrapEl.scrollTop = prevScrollTop;
        return;
      }
      const frag = doc.createDocumentFragment();
      for (const ln of lines) {
        const row = doc.createElement('div');
        const prefix = ln.type === 'add' ? '+ ' : (ln.type === 'del' ? '- ' : '  ');
        row.className =
          ln.type === 'add'
            ? 'ag-replay-diff-line ag-replay-diff-add'
            : (ln.type === 'del' ? 'ag-replay-diff-line ag-replay-diff-del' : 'ag-replay-diff-line ag-replay-diff-eq');
        row.textContent = `${prefix}${ln.text}`;
        frag.appendChild(row);
      }
      diffOutputWrapEl.appendChild(frag);
      if (prevScrollTop !== null) {
        diffOutputWrapEl.scrollTop = prevScrollTop;
      }
    }

    function formatToolCallArgs(tc) {
      if (tc && typeof tc === 'object' && toolCallArgsCache.has(tc)) {
        return toolCallArgsCache.get(tc);
      }
      let formatted;
      try {
        formatted = JSON.stringify(tc?.args || {}, null, 2);
      } catch {
        formatted = '{}';
      }
      if (tc && typeof tc === 'object') {
        toolCallArgsCache.set(tc, formatted);
      }
      return formatted;
    }

    function renderPaneToolCalls(refs, toolCalls, copy) {
      const wrapEl = refs && refs.toolCallsWrapEl;
      if (!wrapEl) return;
      const list = Array.isArray(toolCalls) ? toolCalls : [];
      if (list.length === 0) {
        if (refs.renderedToolCallCount > 0 || (wrapEl.children && wrapEl.children.length > 0)) {
          wrapEl.replaceChildren();
        }
        refs.toolCallsTitleEl = null;
        refs.renderedToolCallCount = 0;
        wrapEl.hidden = true;
        return;
      }
      wrapEl.hidden = false;
      if (refs.renderedToolCallCount > list.length) {
        wrapEl.replaceChildren();
        refs.toolCallsTitleEl = null;
        refs.renderedToolCallCount = 0;
      }
      const titleText = formatTemplate(copy.toolCallsTitle, { n: list.length });
      if (!refs.toolCallsTitleEl) {
        const ttl = doc.createElement('div');
        ttl.className = 'ag-replay-sec-title';
        ttl.textContent = titleText;
        wrapEl.appendChild(ttl);
        refs.toolCallsTitleEl = ttl;
      } else {
        refs.toolCallsTitleEl.textContent = titleText;
      }
      if (refs.renderedToolCallCount < list.length) {
        const frag = doc.createDocumentFragment();
        for (let i = refs.renderedToolCallCount; i < list.length; i += 1) {
          const tc = list[i];
          const card = doc.createElement('div');
          card.className = 'ag-replay-tool-card';
          const nm = doc.createElement('div');
          nm.className = 'ag-replay-tool-name';
          nm.textContent = String(tc.name || 'tool');
          const pre = doc.createElement('pre');
          pre.className = 'ag-replay-pre';
          pre.textContent = formatToolCallArgs(tc);
          card.appendChild(nm);
          card.appendChild(pre);
          frag.appendChild(card);
        }
        wrapEl.appendChild(frag);
        refs.renderedToolCallCount = list.length;
      }
    }

    function buildPromptEditor(targetObj, disabled, copy, isPaneOverride) {
      const wrap = doc.createElement('div');
      wrap.className = isPaneOverride ? 'ag-replay-pane-prompt' : 'ag-replay-shared-prompt-body';

      const sysField = doc.createElement('div');
      sysField.className = 'ag-replay-field';
      const sysLbl = doc.createElement('label');
      sysLbl.textContent = copy.systemLabel;
      const sysTa = doc.createElement('textarea');
      sysTa.className = 'ag-replay-textarea';
      if (!isPaneOverride) sysTa.setAttribute('data-ag-replay-system', 'true');
      else sysTa.setAttribute('data-ag-replay-pane-system', targetObj.id);
      sysTa.placeholder = copy.systemPlaceholder;
      sysTa.value = targetObj.systemInstruction;
      sysTa.disabled = disabled;
      sysTa.addEventListener('input', () => {
        targetObj.systemInstruction = sysTa.value;
      });
      sysField.appendChild(sysLbl);
      sysField.appendChild(sysTa);
      wrap.appendChild(sysField);

      const msgSec = doc.createElement('div');
      const msgHeader = doc.createElement('div');
      msgHeader.className = 'ag-replay-sec-title';
      const msgTitle = doc.createElement('span');
      msgTitle.textContent = copy.messagesLabel;
      const addMsgBtn = doc.createElement('button');
      addMsgBtn.type = 'button';
      addMsgBtn.className = 'ag-replay-btn ag-replay-btn-sm';
      if (!isPaneOverride) addMsgBtn.setAttribute('data-ag-replay-add-msg', 'true');
      addMsgBtn.textContent = copy.addMessage;
      addMsgBtn.disabled = disabled;
      addMsgBtn.addEventListener('click', () => {
        const lastRole = targetObj.messages.length ? targetObj.messages[targetObj.messages.length - 1].role : 'assistant';
        targetObj.messages.push({ role: lastRole === 'user' ? 'assistant' : 'user', text: '' });
        render();
      });
      msgHeader.appendChild(msgTitle);
      msgHeader.appendChild(addMsgBtn);
      msgSec.appendChild(msgHeader);

      const msgList = doc.createElement('div');
      msgList.className = 'ag-replay-msg-list';
      targetObj.messages.forEach((msg, idx) => {
        const card = doc.createElement('div');
        card.className = 'ag-replay-msg-card';
        const head = doc.createElement('div');
        head.className = 'ag-replay-msg-head';

        const roleSel = doc.createElement('select');
        roleSel.className = 'ag-replay-select ag-replay-msg-role';
        roleSel.disabled = disabled;
        for (const [rVal, rLbl] of [['user', copy.roleUser], ['assistant', copy.roleAssistant]]) {
          const opt = doc.createElement('option');
          opt.value = rVal;
          opt.textContent = rLbl;
          if (msg.role === rVal) opt.selected = true;
          roleSel.appendChild(opt);
        }
        roleSel.addEventListener('change', () => {
          targetObj.messages[idx].role = roleSel.value;
        });
        head.appendChild(roleSel);

        if (targetObj.messages.length > 1) {
          const rmBtn = doc.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'ag-replay-btn ag-replay-btn-sm';
          rmBtn.textContent = copy.removeMessage;
          rmBtn.disabled = disabled;
          rmBtn.addEventListener('click', () => {
            targetObj.messages.splice(idx, 1);
            render();
          });
          head.appendChild(rmBtn);
        }
        card.appendChild(head);

        const ta = doc.createElement('textarea');
        ta.className = 'ag-replay-textarea';
        if (!isPaneOverride) ta.setAttribute('data-ag-replay-msg-index', String(idx));
        else ta.setAttribute('data-ag-replay-pane-msg-index', `${targetObj.id}:${idx}`);
        ta.placeholder = copy.messagePlaceholder;
        ta.value = msg.text;
        ta.disabled = disabled;
        ta.addEventListener('input', () => {
          targetObj.messages[idx].text = ta.value;
        });
        card.appendChild(ta);
        msgList.appendChild(card);
      });
      msgSec.appendChild(msgList);
      wrap.appendChild(msgSec);
      return wrap;
    }

    function buildModelControls(pane, copy, isMulti) {
      const controls = doc.createElement('div');
      controls.className = isMulti ? 'ag-replay-pane-controls' : 'ag-replay-controls';

      const modelField = doc.createElement('div');
      modelField.className = 'ag-replay-field';
      const modelLbl = doc.createElement('label');
      modelLbl.textContent = copy.modelLabel;
      const modelSel = doc.createElement('select');
      modelSel.className = 'ag-replay-select';
      modelSel.setAttribute('data-ag-replay-model', isMulti ? pane.id : 'true');
      modelSel.disabled = pane.running || state.models.length === 0;
      for (const m of state.models) {
        const opt = doc.createElement('option');
        opt.value = m.slug;
        opt.textContent = m.providerName ? `${m.label} (${m.providerName})` : m.label;
        if (m.slug === pane.model) opt.selected = true;
        modelSel.appendChild(opt);
      }
      modelSel.addEventListener('change', () => {
        pane.model = modelSel.value;
        if (compareWrapEl) {
          const oldTable = compareWrapEl.querySelector('table');
          const nextTable = buildCompareTable(resolveReplayCopy(state.lang));
          if (oldTable) oldTable.replaceWith(nextTable);
        }
      });
      modelField.appendChild(modelLbl);
      modelField.appendChild(modelSel);

      const effortField = doc.createElement('div');
      effortField.className = 'ag-replay-field';
      const effortLbl = doc.createElement('label');
      effortLbl.textContent = copy.effortLabel;
      const effortSel = doc.createElement('select');
      effortSel.className = 'ag-replay-select';
      effortSel.setAttribute('data-ag-replay-effort', isMulti ? pane.id : 'true');
      effortSel.disabled = pane.running;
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
        if (val === pane.effort) opt.selected = true;
        effortSel.appendChild(opt);
      }
      effortSel.addEventListener('change', () => {
        pane.effort = effortSel.value;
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
      tempInput.setAttribute('data-ag-replay-temperature', isMulti ? pane.id : 'true');
      tempInput.placeholder = copy.tempPlaceholder;
      tempInput.value = pane.temperature;
      tempInput.disabled = pane.running;
      tempInput.addEventListener('input', () => {
        pane.temperature = tempInput.value;
      });
      tempField.appendChild(tempLbl);
      tempField.appendChild(tempInput);

      controls.appendChild(modelField);
      controls.appendChild(effortField);
      controls.appendChild(tempField);
      return controls;
    }

    function buildOutputBox(pane, copy, isMulti) {
      const outBox = doc.createElement('div');
      outBox.className = 'ag-replay-output-box';
      const outTitle = doc.createElement('div');
      outTitle.className = 'ag-replay-sec-title';
      outTitle.textContent = copy.outputTitle;
      outBox.appendChild(outTitle);

      const reasoningDetailsEl = doc.createElement('details');
      reasoningDetailsEl.className = 'ag-replay-reasoning';
      reasoningDetailsEl.hidden = !pane.streamReasoning;
      const rSum = doc.createElement('summary');
      rSum.textContent = copy.reasoningTitle;
      const reasoningPreEl = doc.createElement('pre');
      reasoningPreEl.className = 'ag-replay-pre';
      reasoningPreEl.textContent = pane.streamReasoning;
      reasoningDetailsEl.appendChild(rSum);
      reasoningDetailsEl.appendChild(reasoningPreEl);
      outBox.appendChild(reasoningDetailsEl);

      const outputPreEl = doc.createElement('pre');
      outputPreEl.className = 'ag-replay-pre';
      outputPreEl.setAttribute('data-ag-replay-output', isMulti ? pane.id : 'true');
      outputPreEl.textContent = pane.streamText || (pane.running ? copy.running : copy.outputEmpty);
      outBox.appendChild(outputPreEl);

      const toolCallsWrapEl = doc.createElement('div');
      toolCallsWrapEl.hidden = pane.toolCalls.length === 0;
      outBox.appendChild(toolCallsWrapEl);

      const refs = {
        outputPreEl,
        reasoningDetailsEl,
        reasoningPreEl,
        toolCallsWrapEl,
        toolCallsTitleEl: null,
        renderedToolCallCount: 0
      };
      paneDomMap.set(pane.id, refs);
      if (pane.toolCalls.length > 0) {
        renderPaneToolCalls(refs, pane.toolCalls, copy);
      }
      return outBox;
    }

    function buildCompareSection(copy) {
      compareWrapEl = doc.createElement('div');
      compareWrapEl.className = 'ag-replay-compare';
      compareWrapEl.setAttribute('data-ag-replay-compare', 'true');
      const cmpTitle = doc.createElement('div');
      cmpTitle.className = 'ag-replay-sec-title';
      cmpTitle.textContent = copy.baselineTitle;
      compareWrapEl.appendChild(cmpTitle);

      const tableScroll = doc.createElement('div');
      tableScroll.className = 'ag-replay-compare-scroll';
      tableScroll.appendChild(buildCompareTable(copy));
      compareWrapEl.appendChild(tableScroll);

      const canDiff = state.panes.length > 1 || Boolean(state.baselineResponseText);
      if (canDiff) {
        ensureValidDiffKeys();
        const diffBar = doc.createElement('div');
        diffBar.className = 'ag-replay-diff-toolbar';

        const toggleLbl = doc.createElement('label');
        toggleLbl.className = 'ag-replay-redact-label';
        const toggleCb = doc.createElement('input');
        toggleCb.type = 'checkbox';
        toggleCb.checked = state.diffEnabled;
        toggleCb.setAttribute('data-ag-replay-diff-toggle', 'true');
        toggleCb.addEventListener('change', () => {
          state.diffEnabled = toggleCb.checked;
          render();
        });
        const toggleTxt = doc.createElement('span');
        toggleTxt.textContent = copy.diffToggle;
        toggleLbl.appendChild(toggleCb);
        toggleLbl.appendChild(toggleTxt);
        diffBar.appendChild(toggleLbl);

        if (state.diffEnabled) {
          const sourceOpts = [];
          if (state.baselineResponseText) {
            sourceOpts.push(['original', copy.baselineResponseOption]);
          }
          state.panes.forEach((p, idx) => {
            sourceOpts.push([`pane:${p.id}`, getPaneLabel(idx, copy)]);
          });

          const leftLbl = doc.createElement('span');
          leftLbl.textContent = `${copy.diffLeftLabel}:`;
          const leftSel = doc.createElement('select');
          leftSel.className = 'ag-replay-select ag-replay-diff-select';
          leftSel.setAttribute('data-ag-replay-diff-left', 'true');
          for (const [val, lbl] of sourceOpts) {
            const opt = doc.createElement('option');
            opt.value = val;
            opt.textContent = lbl;
            if (val === state.diffLeftKey) opt.selected = true;
            leftSel.appendChild(opt);
          }
          leftSel.addEventListener('change', () => {
            state.diffLeftKey = leftSel.value;
            renderDiffBoxContent(resolveReplayCopy(state.lang));
          });

          const rightLbl = doc.createElement('span');
          rightLbl.textContent = `${copy.diffRightLabel}:`;
          const rightSel = doc.createElement('select');
          rightSel.className = 'ag-replay-select ag-replay-diff-select';
          rightSel.setAttribute('data-ag-replay-diff-right', 'true');
          for (const [val, lbl] of sourceOpts) {
            const opt = doc.createElement('option');
            opt.value = val;
            opt.textContent = lbl;
            if (val === state.diffRightKey) opt.selected = true;
            rightSel.appendChild(opt);
          }
          rightSel.addEventListener('change', () => {
            state.diffRightKey = rightSel.value;
            renderDiffBoxContent(resolveReplayCopy(state.lang));
          });

          diffBar.appendChild(leftLbl);
          diffBar.appendChild(leftSel);
          diffBar.appendChild(rightLbl);
          diffBar.appendChild(rightSel);
        }

        compareWrapEl.appendChild(diffBar);

        diffOutputWrapEl = doc.createElement('div');
        diffOutputWrapEl.className = 'ag-replay-diff-box';
        diffOutputWrapEl.setAttribute('data-ag-replay-diff-output', 'true');
        diffOutputWrapEl.hidden = !state.diffEnabled;
        compareWrapEl.appendChild(diffOutputWrapEl);
        if (state.diffEnabled) {
          renderDiffBoxContent(copy);
        }
      } else {
        diffOutputWrapEl = null;
      }

      return compareWrapEl;
    }

    function render() {
      cancelScheduledDiffRender();
      cancelScheduledOutputRender();
      compareTtftCellMap.clear();
      const prevDiffScrollTop = diffOutputWrapEl && typeof diffOutputWrapEl.scrollTop === 'number'
        ? diffOutputWrapEl.scrollTop
        : null;
      const copy = resolveReplayCopy(state.lang);
      const isMulti = state.panes.length > 1;
      const runningCount = state.panes.filter((p) => p.running).length;
      const anyRunning = runningCount > 0;
      const allRunning = runningCount === state.panes.length;
      const anyCancelling = anyPaneCancelling();

      backdrop.setAttribute('data-ag-replay-theme', state.theme);
      panel.className = isMulti ? 'ag-replay-panel ag-replay-panel--split' : 'ag-replay-panel';
      panel.setAttribute('data-ag-replay-pane-count', String(state.panes.length));

      titleEl.textContent = copy.title;
      sourceBadge.textContent = state.source === 'trace' ? copy.sourceTrace : copy.sourceLedger;
      addVariantBtn.textContent = copy.addVariant;
      addVariantBtn.disabled = state.loadingContext || state.panes.length >= MAX_VARIANT_PANES;
      addVariantBtn.title = state.panes.length >= MAX_VARIANT_PANES ? copy.maxVariantsHint : '';
      closeBtn.textContent = copy.close;

      runBtn.textContent = isMulti
        ? (allRunning ? copy.running : copy.runAll)
        : (anyRunning ? copy.running : copy.run);
      runBtn.disabled = allRunning || state.loadingContext || state.models.length === 0;
      cancelBtn.hidden = !anyRunning;
      cancelBtn.disabled = anyCancelling;
      cancelBtn.textContent = anyCancelling ? copy.cancelling : (isMulti ? copy.cancelAll : copy.cancel);

      const primaryPane = state.panes[0];
      const totalRedacted = state.panes.reduce((sum, p) => sum + Number(p.redactedTotal || 0), 0);
      statusEl.textContent = state.loadingContext
        ? copy.loadingContext
        : (isMulti && runningCount > 0
            ? formatTemplate(copy.statusRunningCount, { n: runningCount })
            : (primaryPane?.statusText || (totalRedacted > 0 ? formatTemplate(copy.redactedCount, { n: totalRedacted }) : '')));
      renderAlertBanner(copy);

      paneDomMap.clear();
      const frag = doc.createDocumentFragment();

      frag.appendChild(buildCompareSection(copy));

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
        retryBtn.disabled = anyRunning || state.loadingModels;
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

      const buildRedactRow = () => {
        const redactRow = doc.createElement('div');
        redactRow.className = 'ag-replay-redact-row';
        const redactLbl = doc.createElement('label');
        redactLbl.className = 'ag-replay-redact-label';
        const redactCb = doc.createElement('input');
        redactCb.type = 'checkbox';
        redactCb.checked = state.redactSecrets;
        redactCb.disabled = anyRunning;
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
        return redactRow;
      };

      if (!isMulti && primaryPane) {
        frag.appendChild(buildModelControls(primaryPane, copy, false));
        frag.appendChild(buildRedactRow());
        frag.appendChild(buildPromptEditor(state, primaryPane.running, copy, false));
        frag.appendChild(buildOutputBox(primaryPane, copy, false));
      } else {
        frag.appendChild(buildRedactRow());

        const sharedDetails = doc.createElement('details');
        sharedDetails.className = 'ag-replay-shared-prompt';
        sharedDetails.open = true;
        const sharedSummary = doc.createElement('summary');
        sharedSummary.textContent = copy.sharedPromptTitle;
        sharedDetails.appendChild(sharedSummary);
        sharedDetails.appendChild(buildPromptEditor(state, anyRunning, copy, false));
        frag.appendChild(sharedDetails);

        const grid = doc.createElement('div');
        grid.className = 'ag-replay-panes-grid';
        grid.setAttribute('data-ag-replay-panes-grid', 'true');

        state.panes.forEach((pane, idx) => {
          const card = doc.createElement('div');
          card.className = 'ag-replay-pane';
          card.setAttribute('data-ag-replay-pane-id', pane.id);
          card.setAttribute('data-ag-replay-pane-index', String(idx));

          const pHead = doc.createElement('div');
          pHead.className = 'ag-replay-pane-head';
          const pTitleWrap = doc.createElement('div');
          pTitleWrap.className = 'ag-replay-pane-title-wrap';
          const pTitle = doc.createElement('span');
          pTitle.className = 'ag-replay-pane-title';
          pTitle.textContent = getPaneLabel(idx, copy);
          pTitleWrap.appendChild(pTitle);

          const paneStatus = pane.running
            ? copy.running
            : (pane.statusText || (pane.redactedTotal > 0 ? formatTemplate(copy.redactedCount, { n: pane.redactedTotal }) : ''));
          if (paneStatus) {
            const pBadge = doc.createElement('span');
            pBadge.className = 'ag-replay-badge';
            pBadge.textContent = paneStatus;
            pTitleWrap.appendChild(pBadge);
          }

          const pActions = doc.createElement('div');
          pActions.className = 'ag-replay-pane-actions';

          const promptLbl = doc.createElement('label');
          promptLbl.className = 'ag-replay-redact-label';
          const promptCb = doc.createElement('input');
          promptCb.type = 'checkbox';
          promptCb.checked = pane.customPromptEnabled;
          promptCb.disabled = pane.running || state.loadingContext;
          promptCb.setAttribute('data-ag-replay-pane-prompt-toggle', pane.id);
          promptCb.addEventListener('change', () => {
            pane.customPromptEnabled = promptCb.checked;
            if (pane.customPromptEnabled && !pane.customPromptInitialized) {
              pane.systemInstruction = state.systemInstruction;
              pane.messages = cloneMessages(state.messages);
              pane.customPromptInitialized = true;
            }
            render();
          });
          const promptTxt = doc.createElement('span');
          promptTxt.textContent = copy.customPromptToggle;
          promptLbl.appendChild(promptCb);
          promptLbl.appendChild(promptTxt);
          pActions.appendChild(promptLbl);

          const pRunBtn = doc.createElement('button');
          pRunBtn.type = 'button';
          pRunBtn.className = 'ag-replay-btn ag-replay-btn-sm ag-replay-btn-primary';
          pRunBtn.setAttribute('data-ag-replay-pane-run', pane.id);
          pRunBtn.textContent = pane.running ? copy.running : copy.runPane;
          pRunBtn.disabled = pane.running || state.loadingContext || state.models.length === 0;
          pRunBtn.addEventListener('click', () => { void runPane(pane.id); });
          pActions.appendChild(pRunBtn);

          const pCancelBtn = doc.createElement('button');
          pCancelBtn.type = 'button';
          pCancelBtn.className = 'ag-replay-btn ag-replay-btn-sm ag-replay-btn-danger';
          pCancelBtn.setAttribute('data-ag-replay-pane-cancel', pane.id);
          pCancelBtn.textContent = pane.cancelling ? copy.cancelling : copy.cancel;
          pCancelBtn.hidden = !pane.running;
          pCancelBtn.disabled = pane.cancelling;
          pCancelBtn.addEventListener('click', () => { void abortPane(pane.id); });
          pActions.appendChild(pCancelBtn);

          const pRmBtn = doc.createElement('button');
          pRmBtn.type = 'button';
          pRmBtn.className = 'ag-replay-btn ag-replay-btn-sm';
          pRmBtn.setAttribute('data-ag-replay-pane-remove', pane.id);
          pRmBtn.textContent = copy.removeVariant;
          pRmBtn.disabled = state.loadingContext;
          pRmBtn.addEventListener('click', () => { void removeVariantPane(pane.id); });
          pActions.appendChild(pRmBtn);

          pHead.appendChild(pTitleWrap);
          pHead.appendChild(pActions);
          card.appendChild(pHead);

          card.appendChild(buildModelControls(pane, copy, true));

          if (pane.customPromptEnabled) {
            card.appendChild(buildPromptEditor(pane, pane.running, copy, true));
          }

          if (pane.errorText) {
            const errBox = doc.createElement('div');
            errBox.className = 'ag-replay-error';
            errBox.setAttribute('data-ag-replay-error', pane.id);
            errBox.textContent = pane.errorText;
            card.appendChild(errBox);
          }

          card.appendChild(buildOutputBox(pane, copy, true));
          grid.appendChild(card);
        });
        frag.appendChild(grid);
      }

      const prevScrollTop = Number.isFinite(body.scrollTop) ? body.scrollTop : 0;
      const focusSnapshot = captureBodyFocusSnapshot();
      body.replaceChildren(frag);
      body.scrollTop = prevScrollTop;
      restoreBodyFocusSnapshot(focusSnapshot, prevScrollTop);
      if (diffOutputWrapEl && prevDiffScrollTop !== null) {
        diffOutputWrapEl.scrollTop = prevDiffScrollTop;
      }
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

    function addVariantPane(initOpts = {}) {
      if (state.panes.length >= MAX_VARIANT_PANES) return null;
      const prevPane = state.panes[state.panes.length - 1];
      let nextModel = initOpts.model || '';
      if (!nextModel && state.models.length > 0) {
        const usedModels = new Set(state.panes.map((p) => p.model));
        const unused = state.models.find((m) => !usedModels.has(m.slug));
        nextModel = unused ? unused.slug : (prevPane?.model || state.models[0].slug);
      }
      const hasCustomPrompt = Boolean(initOpts.customPromptEnabled);
      const pane = createVariantPane({
        ...initOpts,
        model: nextModel,
        effort: initOpts.effort ?? prevPane?.effort ?? '',
        temperature: initOpts.temperature ?? prevPane?.temperature ?? '',
        customPromptEnabled: hasCustomPrompt,
        customPromptInitialized: hasCustomPrompt,
        systemInstruction: hasCustomPrompt ? (initOpts.systemInstruction ?? state.systemInstruction) : '',
        messages: hasCustomPrompt ? cloneMessages(initOpts.messages || state.messages) : [{ role: 'user', text: '' }]
      });
      state.panes.push(pane);
      ensureValidDiffKeys();
      render();
      return pane;
    }

    async function removeVariantPane(paneId) {
      if (state.panes.length <= 1) return false;
      const idx = state.panes.findIndex((p) => p.id === paneId);
      if (idx < 0) return false;
      const pane = state.panes[idx];
      if (pane.running || pane.activeReplayId) {
        await abortPane(pane.id);
      }
      if (state.disposed || state.panes.length <= 1) return false;
      const currentIdx = state.panes.indexOf(pane);
      if (currentIdx < 0) return false;
      state.panes.splice(currentIdx, 1);
      ensureValidDiffKeys();
      render();
      return true;
    }

    async function abortPane(paneId) {
      const pane = findPaneById(paneId);
      if (!pane || (!pane.running && !pane.activeReplayId)) return;
      const targetId = pane.activeReplayId;
      pane.cancelling = true;
      render();
      try {
        if (typeof options.abortReplay === 'function') {
          await options.abortReplay({ replayId: targetId });
        }
      } catch {}
      if (!targetId || pane.activeReplayId === targetId) {
        pane.running = false;
        pane.cancelling = false;
        pane.activeReplayId = '';
        pane.statusText = resolveReplayCopy(state.lang).statusCancelled;
        render();
      }
    }

    async function abortAllPanes() {
      const activePanes = state.panes.filter((p) => p.running || p.activeReplayId);
      if (!activePanes.length) return;
      await Promise.all(activePanes.map((p) => abortPane(p.id)));
    }

    async function abortActiveReplay(paneId) {
      if (paneId) {
        await abortPane(paneId);
      } else {
        await abortAllPanes();
      }
    }

    async function runPane(paneId) {
      const pane = findPaneById(paneId);
      if (!pane || pane.running) return;
      const copy = resolveReplayCopy(state.lang);
      pane.errorText = '';
      pane.statusText = '';

      const rawMessages = pane.customPromptEnabled ? pane.messages : state.messages;
      const systemInstruction = pane.customPromptEnabled ? pane.systemInstruction : state.systemInstruction;
      const validMessages = rawMessages
        .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', text: String(m.text || '').trim() }))
        .filter((m) => m.text.length > 0);
      if (!validMessages.length) {
        pane.errorText = copy.errorEmptyMsg;
        render();
        return;
      }
      if (!pane.model) {
        pane.errorText = copy.errorNoModel;
        render();
        return;
      }
      if (typeof options.executeReplay !== 'function') {
        pane.errorText = copy.errorUnavailable;
        render();
        return;
      }

      const replayId = `rp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      pane.running = true;
      pane.cancelling = false;
      pane.activeReplayId = replayId;
      pane.streamText = '';
      pane.streamReasoning = '';
      pane.toolCalls = [];
      pane.metrics = null;
      pane.redactedTotal = 0;
      render();

      try {
        const tempVal = pane.temperature !== '' ? Number(pane.temperature) : null;
        const res = await options.executeReplay({
          replayId,
          modelRef: pane.model,
          systemInstruction,
          messages: validMessages,
          tools: state.tools,
          effort: pane.effort || undefined,
          temperature: Number.isFinite(tempVal) ? tempVal : undefined,
          redactSecrets: state.redactSecrets
        });
        if (pane.activeReplayId === replayId) {
          pane.running = false;
          pane.cancelling = false;
          pane.activeReplayId = '';
          if (res && res.ok) {
            if (res.metrics) pane.metrics = res.metrics;
            if (typeof res.text === 'string' && !pane.streamText) pane.streamText = res.text;
            if (typeof res.reasoning === 'string' && !pane.streamReasoning) pane.streamReasoning = res.reasoning;
            if (Array.isArray(res.toolCalls) && !pane.toolCalls.length) pane.toolCalls = res.toolCalls.slice();
            pane.redactedTotal = Number(res.redactionStats?.total ?? res.redactionStats?.totalRedacted ?? pane.redactedTotal ?? 0);
            pane.statusText = copy.statusCompleted;
          } else if (res && res.cancelled) {
            pane.statusText = copy.statusCancelled;
          } else {
            pane.errorText = String(res?.error || 'Replay failed');
          }
          render();
        }
      } catch (err) {
        if (pane.activeReplayId === replayId) {
          pane.running = false;
          pane.cancelling = false;
          pane.activeReplayId = '';
          pane.errorText = String(err?.message || 'Replay failed');
          render();
        }
      }
    }

    async function runAllPanes() {
      const idlePanes = state.panes.filter((p) => !p.running);
      if (!idlePanes.length) return;
      await Promise.all(idlePanes.map((p) => runPane(p.id)));
    }

    async function runReplay(paneId) {
      if (paneId) {
        return runPane(paneId);
      }
      if (state.panes.length === 1) {
        return runPane(state.panes[0].id);
      }
      return runAllPanes();
    }

    function setDiffConfig({ enabled, leftKey, rightKey } = {}) {
      if (typeof enabled === 'boolean') state.diffEnabled = enabled;
      if (typeof leftKey === 'string') state.diffLeftKey = leftKey;
      if (typeof rightKey === 'string') state.diffRightKey = rightKey;
      ensureValidDiffKeys();
      render();
    }
    const isCurrentOpen = (seq) => seq === openSeq && state.open && !state.disposed;

    async function close() {
      openSeq += 1;
      if (!state.open) return;
      state.open = false;
      state.loadingContext = false;
      state.loadingModels = false;
      backdrop.hidden = true;
      cancelScheduledDiffRender();
      cancelScheduledOutputRender();
      compareTtftCellMap.clear();
      paneDomMap.clear();
      if (anyPaneRunning() || state.panes.some((p) => p.activeReplayId)) {
        await abortAllPanes();
      }
    }

    addVariantBtn.addEventListener('click', () => { addVariantPane(); });
    alertDismissBtn.addEventListener('click', () => {
      if (state.panes[0]) state.panes[0].errorText = '';
      renderAlertBanner();
    });
    closeBtn.addEventListener('click', () => { void close(); });
    cancelBtn.addEventListener('click', () => { void abortAllPanes(); });
    runBtn.addEventListener('click', () => {
      if (state.panes.length > 1) {
        void runAllPanes();
      } else {
        void runPane(state.panes[0]?.id);
      }
    });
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
      if (anyPaneRunning() || state.panes.some((p) => p.activeReplayId)) {
        await abortAllPanes();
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
      state.baseline = normalizeReplayBaseline(openOpts.baseline || {});
      state.baselineResponseText = String(openOpts.baselineResponseText || '');
      state.panes = [createVariantPane()];
      state.diffEnabled = false;
      state.diffLeftKey = '';
      state.diffRightKey = '';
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
          if (typeof hydrated.baselineResponseText === 'string' && hydrated.baselineResponseText) {
            state.baselineResponseText = hydrated.baselineResponseText;
          }
        } else {
          state.metadataOnly = true;
        }
        state.panes[0].model = pickSelectedModel(state.models, state.baseline);
        state.panes[0].systemInstruction = state.systemInstruction;
        state.panes[0].messages = cloneMessages(state.messages);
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
      cancelScheduledDiffRender();
      cancelScheduledOutputRender();
      compareTtftCellMap.clear();
      paneDomMap.clear();
      compareWrapEl = null;
      diffOutputWrapEl = null;
      if (anyPaneRunning() || state.panes.some((p) => p.activeReplayId)) {
        void abortAllPanes();
      }
      if (typeof unsubscribeReplayEvents === 'function') {
        try { unsubscribeReplayEvents(); } catch {}
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('keydown', onKeyDown);
      }
      backdrop.remove();
    }

    function getState() {
      const p0 = state.panes[0] || {};
      const firstRunning = state.panes.find((p) => p.running) || p0;
      return {
        ...state,
        panes: state.panes.map((p) => ({
          ...p,
          messages: cloneMessages(p.messages),
          toolCalls: p.toolCalls.slice(),
          metrics: p.metrics ? { ...p.metrics } : null
        })),
        selectedModel: p0.model || '',
        effort: p0.effort || '',
        temperature: p0.temperature || '',
        redactedTotal: state.panes.reduce((sum, p) => sum + Number(p.redactedTotal || 0), 0),
        replayedMetrics: p0.metrics ? { ...p0.metrics } : null,
        running: anyPaneRunning(),
        cancelling: anyPaneCancelling(),
        activeReplayId: p0.activeReplayId || firstRunning.activeReplayId || '',
        streamText: p0.streamText || '',
        streamReasoning: p0.streamReasoning || '',
        toolCalls: Array.isArray(p0.toolCalls) ? p0.toolCalls.slice() : [],
        errorText: p0.errorText || '',
        statusText: p0.statusText || ''
      };
    }

    return {
      open,
      close,
      addVariantPane,
      removeVariantPane,
      runPane,
      runAllPanes,
      abortPane,
      abortAllPanes,
      abortActiveReplay,
      reloadModels,
      runReplay,
      setDiffConfig,
      dispose,
      getState,
      elements: { backdrop, panel, alertBanner, body, runBtn, cancelBtn, closeBtn, addVariantBtn }
    };
  }

  const api = {
    REPLAY_DRAWER_I18N,
    MAX_VARIANT_PANES,
    computeLineDiff,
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
