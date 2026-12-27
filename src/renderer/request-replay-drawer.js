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
      promptLibraryTitle: '提示词库',
      promptSearchPlaceholder: '搜索模板名称或标签…',
      promptSelectPlaceholder: '选择已保存模板…',
      promptNoTemplates: '暂无已保存模板',
      promptVersionLabel: '版本 / 标签',
      promptLabelPrefix: '标签',
      promptHistoryBtn: '历史与差异',
      promptHistoryClose: '收起历史',
      saveAsPrompt: '存为模板',
      saveNewVersion: '存为新版本',
      saveFormTitleNew: '保存为新提示词模板',
      saveFormTitleVersion: '保存为新版本 ({name})',
      saveNameLabel: '模板名称',
      saveNamePlaceholder: '例如：bug-triage-assistant',
      saveLabelField: '可选标签',
      saveLabelPlaceholder: '例如：production / staging',
      saveNoteField: '变更说明',
      saveNotePlaceholder: '记录本次提示词调整要点…',
      saveConfirm: '确认保存',
      saving: '保存中…',
      savedPromptStatus: '已保存 {name} v{v}',
      savedPromptRedactedStatus: '已保存 {name} v{v}（已脱敏 {n} 处）',
      loadedPromptStatus: '已加载 {name} v{v}',
      errorPromptNameRequired: '请输入模板名称。',
      errorPromptNameExists: '同名模板已存在，请使用“存为新版本”或更换名称。',
      errorPromptSaveFailed: '保存提示词失败。',
      errorPromptLoadFailed: '加载提示词失败。',
      varsTitle: '模板变量 ({n})',
      varsHint: '重放时自动替换 {{variable}}，不修改已保存模板原文',
      varInputPlaceholder: '输入 {name} 的值…',
      historyTitle: '版本历史与差异对比',
      historyRestore: '恢复到编辑器',
      historyNoNote: '无变更说明',
      assignLabelTitle: '分配环境标签',
      assignLabelBtn: '应用标签',
      labelAssignedStatus: '已将标签 {label} 指向 v{v}',
      diffFromLabel: '基准版本',
      diffToLabel: '对比版本',
      diffNeedTwoVersions: '至少需要两个版本才能查看差异对比。',
      diffLoading: '正在计算差异…',
      diffNoChanges: '所选两个版本内容完全一致。',
      diffSummary: '+{added} / -{removed} 行'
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
      promptLibraryTitle: '提示詞庫',
      promptSearchPlaceholder: '搜尋範本名稱或標籤…',
      promptSelectPlaceholder: '選擇已儲存範本…',
      promptNoTemplates: '尚無已儲存範本',
      promptVersionLabel: '版本 / 標籤',
      promptLabelPrefix: '標籤',
      promptHistoryBtn: '歷史與差異',
      promptHistoryClose: '收合歷史',
      saveAsPrompt: '存為範本',
      saveNewVersion: '存為新版本',
      saveFormTitleNew: '儲存為新提示詞範本',
      saveFormTitleVersion: '儲存為新版本 ({name})',
      saveNameLabel: '範本名稱',
      saveNamePlaceholder: '例如：bug-triage-assistant',
      saveLabelField: '選填標籤',
      saveLabelPlaceholder: '例如：production / staging',
      saveNoteField: '變更說明',
      saveNotePlaceholder: '記錄本次提示詞調整要點…',
      saveConfirm: '確認儲存',
      saving: '儲存中…',
      savedPromptStatus: '已儲存 {name} v{v}',
      savedPromptRedactedStatus: '已儲存 {name} v{v}（已去敏 {n} 處）',
      loadedPromptStatus: '已載入 {name} v{v}',
      errorPromptNameRequired: '請輸入範本名稱。',
      errorPromptNameExists: '同名範本已存在，請使用「存為新版本」或更換名稱。',
      errorPromptSaveFailed: '儲存提示詞失敗。',
      errorPromptLoadFailed: '載入提示詞失敗。',
      varsTitle: '範本變數 ({n})',
      varsHint: '重放時自動替換 {{variable}}，不修改已儲存範本原文',
      varInputPlaceholder: '輸入 {name} 的值…',
      historyTitle: '版本歷史與差異對比',
      historyRestore: '還原至編輯器',
      historyNoNote: '無變更說明',
      assignLabelTitle: '指派環境標籤',
      assignLabelBtn: '套用標籤',
      labelAssignedStatus: '已將標籤 {label} 指向 v{v}',
      diffFromLabel: '基準版本',
      diffToLabel: '對比版本',
      diffNeedTwoVersions: '至少需要兩個版本才能檢視差異對比。',
      diffLoading: '正在計算差異…',
      diffNoChanges: '所選兩個版本內容完全一致。',
      diffSummary: '+{added} / -{removed} 行'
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
      promptLibraryTitle: 'Prompt Library',
      promptSearchPlaceholder: 'Search templates or labels…',
      promptSelectPlaceholder: 'Load saved template…',
      promptNoTemplates: 'No saved templates yet',
      promptVersionLabel: 'Version / Label',
      promptLabelPrefix: 'label',
      promptHistoryBtn: 'History & Diff',
      promptHistoryClose: 'Hide History',
      saveAsPrompt: 'Save as Prompt',
      saveNewVersion: 'Save New Version',
      saveFormTitleNew: 'Save as New Prompt Template',
      saveFormTitleVersion: 'Save New Version ({name})',
      saveNameLabel: 'Template Name',
      saveNamePlaceholder: 'e.g. bug-triage-assistant',
      saveLabelField: 'Optional Label',
      saveLabelPlaceholder: 'e.g. production, staging',
      saveNoteField: 'Change Note',
      saveNotePlaceholder: 'Summarize what changed in this revision…',
      saveConfirm: 'Save',
      saving: 'Saving…',
      savedPromptStatus: 'Saved {name} v{v}',
      savedPromptRedactedStatus: 'Saved {name} v{v} ({n} redacted)',
      loadedPromptStatus: 'Loaded {name} v{v}',
      errorPromptNameRequired: 'Enter a template name.',
      errorPromptNameExists: 'A template with this name already exists. Use Save New Version or choose another name.',
      errorPromptSaveFailed: 'Failed to save prompt template.',
      errorPromptLoadFailed: 'Failed to load prompt template.',
      varsTitle: 'Template Variables ({n})',
      varsHint: 'Substituted into replay payload without modifying saved template text',
      varInputPlaceholder: 'Value for {name}…',
      historyTitle: 'Version History & Diff',
      historyRestore: 'Restore',
      historyNoNote: 'No change note',
      assignLabelTitle: 'Assign Environment Label',
      assignLabelBtn: 'Assign Label',
      labelAssignedStatus: 'Assigned label {label} to v{v}',
      diffFromLabel: 'From',
      diffToLabel: 'To',
      diffNeedTwoVersions: 'Save at least two versions to inspect a diff.',
      diffLoading: 'Computing diff…',
      diffNoChanges: 'No differences between selected versions.',
      diffSummary: '+{added} / -{removed} lines'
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
    if (inp == null && outp == null) return '—';
    return `${fmtInt(inp ?? 0)} / ${fmtInt(outp ?? 0)}`;
  }

  const VARIABLE_TOKEN_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;

  function extractPromptVariables(systemInstruction, messages) {
    const seen = new Set();
    const out = [];
    const scan = (text) => {
      if (typeof text !== 'string' || !text) return;
      VARIABLE_TOKEN_RE.lastIndex = 0;
      let m;
      while ((m = VARIABLE_TOKEN_RE.exec(text)) !== null) {
        const name = m[1];
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
        if (out.length >= 64) return;
      }
    };
    scan(systemInstruction);
    if (Array.isArray(messages)) {
      for (const msg of messages) {
        if (out.length >= 64) break;
        scan(msg?.text ?? msg?.content ?? '');
      }
    }
    return out;
  }

  function substitutePromptVariables(text, values = {}) {
    if (typeof text !== 'string' || !text) return '';
    const map = values && typeof values === 'object' ? values : {};
    return text.replace(VARIABLE_TOKEN_RE, (fullMatch, name) => {
      if (!Object.hasOwn(map, name)) return fullMatch;
      const rawVal = map[name];
      if (rawVal === undefined || rawVal === null) return fullMatch;
      const strVal = String(rawVal);
      if (strVal === '') return fullMatch;
      return strVal;
    });
  }

  function computeLineDiff(fromText, toText) {
    const a = String(fromText ?? '').length === 0 ? [] : String(fromText).split(/\r?\n/).slice(0, 2000);
    const b = String(toText ?? '').length === 0 ? [] : String(toText).split(/\r?\n/).slice(0, 2000);
    const n = a.length;
    const m = b.length;
    let prefix = 0;
    while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix += 1;
    const midA = a.slice(prefix, n - suffix);
    const midB = b.slice(prefix, m - suffix);
    const rows = midA.length;
    const cols = midB.length;
    const lines = [];
    for (let i = 0; i < prefix; i++) lines.push({ type: 'equal', text: a[i], oldLine: i + 1, newLine: i + 1 });
    if (rows === 0 && cols > 0) {
      for (let j = 0; j < cols; j++) lines.push({ type: 'add', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
    } else if (cols === 0 && rows > 0) {
      for (let i = 0; i < rows; i++) lines.push({ type: 'remove', text: midA[i], oldLine: prefix + i + 1, newLine: null });
    } else if (rows > 0 && cols > 0) {
      if (rows * cols <= 500000) {
        const dp = Array.from({ length: rows + 1 }, () => new Int32Array(cols + 1));
        for (let i = rows - 1; i >= 0; i--) {
          for (let j = cols - 1; j >= 0; j--) {
            dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : (dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]);
          }
        }
        let i = 0;
        let j = 0;
        while (i < rows && j < cols) {
          if (midA[i] === midB[j]) {
            lines.push({ type: 'equal', text: midA[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
            i += 1;
            j += 1;
          } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            lines.push({ type: 'remove', text: midA[i], oldLine: prefix + i + 1, newLine: null });
            i += 1;
          } else {
            lines.push({ type: 'add', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
            j += 1;
          }
        }
        while (i < rows) {
          lines.push({ type: 'remove', text: midA[i], oldLine: prefix + i + 1, newLine: null });
          i += 1;
        }
        while (j < cols) {
          lines.push({ type: 'add', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
          j += 1;
        }
      } else {
        for (let i = 0; i < rows; i++) lines.push({ type: 'remove', text: midA[i], oldLine: prefix + i + 1, newLine: null });
        for (let j = 0; j < cols; j++) lines.push({ type: 'add', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
      }
    }
    for (let s = 0; s < suffix; s++) {
      lines.push({ type: 'equal', text: a[n - suffix + s], oldLine: n - suffix + s + 1, newLine: m - suffix + s + 1 });
    }
    let added = 0;
    let removed = 0;
    let unchanged = 0;
    for (const item of lines) {
      if (item.type === 'add') added += 1;
      else if (item.type === 'remove') removed += 1;
      else unchanged += 1;
    }
    return { lines, summary: { added, removed, unchanged } };
  }

  function formatTimestampShort(ms) {
    if (!ms || !Number.isFinite(Number(ms))) return '';
    try {
      const d = new Date(Number(ms));
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch {
      return '';
    }
  }

  function fmtUsd(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    if (n === 0) return '$0.000';
    if (n < 0.001) return `$${n.toFixed(5)}`;
    return `$${n.toFixed(4)}`;
  }

  function hydrateReplayPayloadFromData({ timeline = null, turnState = null, request = {}, stepIndex = null } = {}) {
    const maxStep = stepIndex !== null && stepIndex !== undefined && Number.isInteger(Number(stepIndex))
      ? Number(stepIndex)
      : (Number.isInteger(Number(request?.stepIndex)) ? Number(request.stepIndex) : null);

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
      const stepOffset = Number.isInteger(Number(turnState?.stepOffset)) ? Number(turnState.stepOffset) : 0;
      for (let i = 0; i < rawSteps.length; i += 1) {
        const st = rawSteps[i];
        if (!st || typeof st !== 'object') continue;
        const idx = Number.isInteger(Number(st.stepIndex)) ? Number(st.stepIndex) : (stepOffset + i);
        if (maxStep !== null && idx > maxStep) break;
        const userText =
          (typeof st.userInput?.userResponse === 'string' ? st.userInput.userResponse : '') ||
          (typeof st.userInput?.text === 'string' ? st.userInput.text : '') ||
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
        const tStep = Number.isInteger(Number(tr.stepIndex)) ? Number(tr.stepIndex) : null;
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
        const tStep = Number.isInteger(Number(t.stepIndex)) ? Number(t.stepIndex) : null;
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

    const toNum = (v) => {
      if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const ttftSec = toNum(request?.ttftSec);
    const durationSec = toNum(request?.durationSec);

    return {
      systemInstruction,
      messages: finalMessages,
      tools,
      metadataOnly,
      stepIndex: maxStep,
      baseline: {
        model: String(request?.model || request?.modelExactId || '').trim(),
        modelLabel: String(request?.modelLabel || request?.model || '').trim(),
        ttftMs: toNum(request?.ttftMs) ?? (ttftSec !== null ? Math.round(ttftSec * 1000) : null),
        durationMs: toNum(request?.durationMs) ?? (durationSec !== null ? Math.round(durationSec * 1000) : null),
        inputTokens: toNum(request?.inputTokens ?? request?.promptTokens),
        outputTokens: toNum(request?.outputTokens ?? request?.completionTokens),
        cacheReadTokens: toNum(request?.cacheReadTokens ?? request?.cacheTokens),
        costUsd: toNum(request?.costUsd ?? request?.estimatedCostUsd ?? request?.costUSD),
        callId: String(request?.callId || '').trim(),
        cascadeId: String(request?.cascadeId || '').trim(),
        stepIndex: maxStep
      }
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
  --ag-rp-diff-rem-bg: rgba(229, 83, 83, 0.16);
  --ag-rp-diff-rem-fg: #fca5a5;
  --ag-rp-pill-bg: rgba(76, 141, 255, 0.16);
  --ag-rp-pill-border: rgba(76, 141, 255, 0.36);
  --ag-rp-pill-fg: #93c5fd;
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
  --ag-rp-diff-add-bg: rgba(5, 150, 105, 0.1);
  --ag-rp-diff-add-fg: #065f46;
  --ag-rp-diff-rem-bg: rgba(220, 38, 38, 0.1);
  --ag-rp-diff-rem-fg: #991b1b;
  --ag-rp-pill-bg: rgba(37, 99, 235, 0.1);
  --ag-rp-pill-border: rgba(37, 99, 235, 0.28);
  --ag-rp-pill-fg: #1d4ed8;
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
  font-weight: 600;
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
.ag-replay-compare {
  border: 1px solid var(--ag-rp-border);
  border-radius: 10px;
  background: var(--ag-rp-surface);
  padding: 10px 12px;
}
.ag-replay-sec-title {
  font-size: 11px;
  font-weight: 600;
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
  font-weight: 600;
}
.ag-replay-tool-card {
  border: 1px solid var(--ag-rp-border);
  border-radius: 7px;
  padding: 7px 9px;
  background: var(--ag-rp-surface-2);
}
.ag-replay-tool-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--ag-rp-good);
  margin-bottom: 4px;
}
.ag-replay-prompt-bar {
  border: 1px solid var(--ag-rp-border);
  border-radius: 10px;
  background: var(--ag-rp-surface);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ag-replay-prompt-bar-row {
  display: grid;
  grid-template-columns: minmax(120px, 1fr) minmax(150px, 1.3fr) minmax(120px, 1fr) auto;
  gap: 6px;
  align-items: center;
}
.ag-replay-prompt-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
  color: var(--ag-rp-muted);
}
.ag-replay-label-pill {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--ag-rp-pill-bg);
  border: 1px solid var(--ag-rp-pill-border);
  color: var(--ag-rp-pill-fg);
}
.ag-replay-vars-box,
.ag-replay-save-box,
.ag-replay-history-box {
  border: 1px solid var(--ag-rp-border);
  border-radius: 10px;
  background: var(--ag-rp-surface);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ag-replay-vars-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 8px;
}
.ag-replay-vars-hint {
  font-size: 11px;
  color: var(--ag-rp-muted);
  font-weight: 400;
}
.ag-replay-save-grid {
  display: grid;
  grid-template-columns: 1.3fr 1fr;
  gap: 8px;
}
.ag-replay-save-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.ag-replay-history-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 180px;
  overflow-y: auto;
}
.ag-replay-history-item {
  border: 1px solid var(--ag-rp-border);
  border-radius: 7px;
  background: var(--ag-rp-surface-2);
  padding: 6px 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}
.ag-replay-history-item-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.ag-replay-history-item-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.ag-replay-history-note {
  font-size: 11px;
  color: var(--ag-rp-muted);
  overflow-wrap: anywhere;
}
.ag-replay-label-assign-row {
  display: grid;
  grid-template-columns: minmax(110px, 1fr) minmax(90px, 0.7fr) auto;
  gap: 6px;
  align-items: center;
}
.ag-replay-diff-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11px;
  color: var(--ag-rp-muted);
}
.ag-replay-diff-view {
  border: 1px solid var(--ag-rp-border);
  border-radius: 7px;
  background: var(--ag-rp-bg);
  max-height: 240px;
  overflow-y: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.45;
}
.ag-replay-diff-line {
  display: flex;
  gap: 8px;
  padding: 1px 8px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ag-replay-diff-line-add {
  background: var(--ag-rp-diff-add-bg);
  color: var(--ag-rp-diff-add-fg);
}
.ag-replay-diff-line-remove {
  background: var(--ag-rp-diff-rem-bg);
  color: var(--ag-rp-diff-rem-fg);
}
.ag-replay-diff-prefix {
  flex: 0 0 12px;
  user-select: none;
  font-weight: 600;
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

    const promptLibraryFn = typeof options.promptLibrary === 'function' ? options.promptLibrary : null;

    const state = {
      open: false,
      lang: options.lang || 'zh-CN',
      theme: options.theme || 'dark',
      source: 'ledger',
      loadingContext: false,
      metadataOnly: false,
      models: [],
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
      promptLibraryAvailable: Boolean(promptLibraryFn),
      prompts: [],
      promptSearch: '',
      activePromptId: '',
      activePromptName: '',
      activePromptVersion: null,
      activePromptLabels: {},
      activePromptVersions: [],
      selectedPromptRef: '',
      variableValues: {},
      saveModalMode: '',
      saveName: '',
      saveLabel: '',
      saveNote: '',
      savingPrompt: false,
      showHistory: false,
      diffFromVersion: null,
      diffToVersion: null,
      diffResult: null,
      loadingDiff: false,
      labelDraft: 'production',
      labelTargetVersion: null,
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

    const body = doc.createElement('div');
    body.className = 'ag-replay-body';
    panel.appendChild(body);

    const footer = doc.createElement('div');
    footer.className = 'ag-replay-actions';
    const statusEl = doc.createElement('span');
    statusEl.className = 'ag-replay-status-text';
    const footerRight = doc.createElement('div');
    footerRight.className = 'ag-replay-actions-right';
    const savePromptBtn = doc.createElement('button');
    savePromptBtn.type = 'button';
    savePromptBtn.className = 'ag-replay-btn';
    savePromptBtn.setAttribute('data-ag-replay-save-prompt', 'true');
    savePromptBtn.hidden = !state.promptLibraryAvailable;
    const saveVersionBtn = doc.createElement('button');
    saveVersionBtn.type = 'button';
    saveVersionBtn.className = 'ag-replay-btn';
    saveVersionBtn.setAttribute('data-ag-replay-save-version', 'true');
    saveVersionBtn.hidden = true;
    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ag-replay-btn ag-replay-btn-danger';
    cancelBtn.setAttribute('data-ag-replay-cancel', 'true');
    cancelBtn.hidden = true;
    const runBtn = doc.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'ag-replay-btn ag-replay-btn-primary';
    runBtn.setAttribute('data-ag-replay-run', 'true');
    footerRight.appendChild(savePromptBtn);
    footerRight.appendChild(saveVersionBtn);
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

    let outputPreEl = null;
    let reasoningPreEl = null;
    let reasoningDetailsEl = null;
    let toolCallsWrapEl = null;
    let compareWrapEl = null;
    let varsHostEl = null;
    let renderedVarKey = '';
    let promptSelectEl = null;

    function getFilteredPrompts() {
      const q = String(state.promptSearch || '').trim().toLowerCase();
      const list = Array.isArray(state.prompts) ? state.prompts : [];
      if (!q) return list;
      return list.filter((p) => {
        const hay = `${p.name || ''} ${p.description || ''} ${Object.keys(p.labels || {}).join(' ')}`.toLowerCase();
        return hay.includes(q);
      });
    }

    function populatePromptSelectOptions(sel, copy) {
      if (!sel) return;
      sel.replaceChildren();
      const filtered = getFilteredPrompts();
      const ph = doc.createElement('option');
      ph.value = '';
      ph.textContent = filtered.length ? copy.promptSelectPlaceholder : copy.promptNoTemplates;
      sel.appendChild(ph);
      for (const p of filtered) {
        const opt = doc.createElement('option');
        opt.value = p.promptId;
        const lbls = Object.keys(p.labels || {}).filter((k) => k !== 'latest');
        const lblSuffix = lbls.length ? ` [${lbls.join(', ')}]` : '';
        opt.textContent = `${p.name} (v${p.latestVersion}${lblSuffix})`;
        if (p.promptId === state.activePromptId) opt.selected = true;
        sel.appendChild(opt);
      }
    }

    function buildVariablesPanelContent(vars, copy) {
      const box = doc.createElement('div');
      box.className = 'ag-replay-vars-box';
      box.setAttribute('data-ag-replay-vars-panel', 'true');
      const head = doc.createElement('div');
      head.className = 'ag-replay-sec-title';
      const ttl = doc.createElement('span');
      ttl.textContent = formatTemplate(copy.varsTitle, { n: vars.length });
      const hint = doc.createElement('span');
      hint.className = 'ag-replay-vars-hint';
      hint.textContent = copy.varsHint;
      head.appendChild(ttl);
      head.appendChild(hint);
      box.appendChild(head);

      const grid = doc.createElement('div');
      grid.className = 'ag-replay-vars-grid';
      for (const varName of vars) {
        const field = doc.createElement('div');
        field.className = 'ag-replay-field';
        const lbl = doc.createElement('label');
        lbl.textContent = `{{${varName}}}`;
        const inp = doc.createElement('input');
        inp.type = 'text';
        inp.className = 'ag-replay-input';
        inp.setAttribute('data-ag-replay-var-input', varName);
        inp.placeholder = formatTemplate(copy.varInputPlaceholder, { name: varName });
        inp.value = String(state.variableValues[varName] ?? '');
        inp.disabled = state.running;
        inp.addEventListener('input', () => {
          state.variableValues[varName] = inp.value;
        });
        field.appendChild(lbl);
        field.appendChild(inp);
        grid.appendChild(field);
      }
      box.appendChild(grid);
      return box;
    }

    function syncVariablesPanel() {
      if (!varsHostEl) return;
      const vars = extractPromptVariables(state.systemInstruction, state.messages);
      const nextKey = vars.join('\0');
      if (nextKey === renderedVarKey) return;
      renderedVarKey = nextKey;
      varsHostEl.replaceChildren();
      if (!vars.length) {
        varsHostEl.hidden = true;
        return;
      }
      varsHostEl.hidden = false;
      varsHostEl.appendChild(buildVariablesPanelContent(vars, resolveReplayCopy(state.lang)));
    }

    async function refreshPromptList() {
      if (!promptLibraryFn) return [];
      try {
        const res = await promptLibraryFn({ action: 'list' });
        if (res && res.ok && Array.isArray(res.prompts)) {
          state.prompts = res.prompts;
          return state.prompts;
        }
      } catch {}
      return state.prompts;
    }

    async function loadPromptDiff(fromVersion, toVersion) {
      if (!promptLibraryFn || !state.activePromptId) return null;
      const fromV = Number(fromVersion);
      const toV = Number(toVersion);
      if (!Number.isInteger(fromV) || !Number.isInteger(toV) || fromV < 1 || toV < 1) {
        state.diffResult = null;
        return null;
      }
      state.diffFromVersion = fromV;
      state.diffToVersion = toV;
      state.loadingDiff = true;
      render();
      try {
        const res = await promptLibraryFn({
          action: 'diff',
          promptId: state.activePromptId,
          fromVersion: fromV,
          toVersion: toV
        });
        if (res && res.ok && res.diff) {
          state.diffResult = res.diff;
        } else {
          state.diffResult = null;
        }
        return state.diffResult;
      } catch {
        state.diffResult = null;
        return null;
      } finally {
        state.loadingDiff = false;
        render();
      }
    }

    async function loadPrompt({ promptId = '', name = '', version = null, label = '' } = {}) {
      if (!promptLibraryFn) return { ok: false, error: 'prompt_library_unavailable' };
      const copy = resolveReplayCopy(state.lang);
      state.errorText = '';
      try {
        const req = { action: 'get' };
        if (promptId) req.promptId = promptId;
        else if (name) req.name = name;
        if (version !== null && version !== undefined && version !== '') req.version = Number(version);
        else if (label) req.label = label;
        const res = await promptLibraryFn(req);
        if (!res || !res.ok || !res.prompt || !res.version) {
          state.errorText = res?.error || copy.errorPromptLoadFailed;
          render();
          return res || { ok: false, error: 'prompt_load_failed' };
        }
        const prm = res.prompt;
        const ver = res.version;
        state.activePromptId = prm.promptId;
        state.activePromptName = prm.name;
        state.activePromptVersion = ver.version;
        state.activePromptLabels = prm.labels || {};
        state.activePromptVersions = Array.isArray(res.versions) ? res.versions : [];
        state.selectedPromptRef = label ? `l:${label}` : `v:${ver.version}`;
        state.labelTargetVersion = ver.version;
        state.systemInstruction = String(ver.systemInstruction || '');
        state.messages = Array.isArray(ver.messages) && ver.messages.length
          ? ver.messages.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', text: String(m.text || '') }))
          : [{ role: 'user', text: '' }];
        state.tools = Array.isArray(ver.tools) ? ver.tools.slice() : [];
        state.metadataOnly = false;
        const ms = ver.modelSettings || {};
        if (ms.model) state.selectedModel = ms.model;
        if (ms.effort !== undefined) state.effort = String(ms.effort || '');
        state.temperature = ms.temperature !== undefined && ms.temperature !== null ? String(ms.temperature) : '';
        state.saveModalMode = '';
        state.statusText = formatTemplate(copy.loadedPromptStatus, { name: prm.name, v: ver.version });

        if (state.activePromptVersions.length >= 2) {
          const toV = state.activePromptVersions[0].version;
          const fromV = state.activePromptVersions[1].version;
          state.diffFromVersion = fromV;
          state.diffToVersion = toV;
          if (state.showHistory) {
            await loadPromptDiff(fromV, toV);
            return res;
          }
        } else {
          state.diffFromVersion = null;
          state.diffToVersion = null;
          state.diffResult = null;
        }
        render();
        return res;
      } catch (err) {
        state.errorText = err?.message || copy.errorPromptLoadFailed;
        render();
        return { ok: false, error: state.errorText };
      }
    }

    async function savePrompt(saveOpts = {}) {
      if (!promptLibraryFn) return { ok: false, error: 'prompt_library_unavailable' };
      const copy = resolveReplayCopy(state.lang);
      const mode = saveOpts.mode || state.saveModalMode || (state.activePromptId ? 'version' : 'new');
      const name = String(saveOpts.name !== undefined ? saveOpts.name : (mode === 'version' ? state.activePromptName : state.saveName)).trim();
      const label = String(saveOpts.label !== undefined ? saveOpts.label : state.saveLabel).trim();
      const commitNote = String(saveOpts.commitNote !== undefined ? saveOpts.commitNote : state.saveNote).trim();
      if (mode === 'new' && !name) {
        state.errorText = copy.errorPromptNameRequired;
        render();
        return { ok: false, error: 'prompt_name_required' };
      }
      state.savingPrompt = true;
      state.errorText = '';
      render();
      try {
        const tempVal = state.temperature !== '' ? Number(state.temperature) : null;
        const req = {
          action: mode === 'version' ? 'save_version' : 'create',
          ...(mode === 'version' && state.activePromptId ? { promptId: state.activePromptId } : {}),
          name,
          label,
          commitNote,
          systemInstruction: state.systemInstruction,
          messages: state.messages.map((m) => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            text: String(m.text || '')
          })),
          tools: state.tools,
          modelSettings: {
            model: state.selectedModel || '',
            effort: state.effort || '',
            temperature: Number.isFinite(tempVal) ? tempVal : null
          },
          redactSecrets: state.redactSecrets
        };
        const res = await promptLibraryFn(req);
        if (!res || !res.ok || !res.prompt || !res.version) {
          if (res?.error === 'prompt_name_exists') {
            state.errorText = copy.errorPromptNameExists;
          } else {
            state.errorText = res?.error || copy.errorPromptSaveFailed;
          }
          return res || { ok: false, error: 'prompt_save_failed' };
        }
        const prm = res.prompt;
        const ver = res.version;
        state.activePromptId = prm.promptId;
        state.activePromptName = prm.name;
        state.activePromptVersion = ver.version;
        state.activePromptLabels = prm.labels || {};
        state.selectedPromptRef = `v:${ver.version}`;
        state.labelTargetVersion = ver.version;
        state.saveModalMode = '';
        state.saveName = '';
        state.saveLabel = '';
        state.saveNote = '';
        const redactedCount = Number(res.redactionStats?.total || 0);
        state.statusText = redactedCount > 0
          ? formatTemplate(copy.savedPromptRedactedStatus, { name: prm.name, v: ver.version, n: redactedCount })
          : formatTemplate(copy.savedPromptStatus, { name: prm.name, v: ver.version });
        await refreshPromptList();
        const verListRes = await promptLibraryFn({ action: 'list_versions', promptId: prm.promptId });
        if (verListRes && verListRes.ok && Array.isArray(verListRes.versions)) {
          state.activePromptVersions = verListRes.versions;
          if (verListRes.versions.length >= 2) {
            state.diffToVersion = verListRes.versions[0].version;
            state.diffFromVersion = verListRes.versions[1].version;
          }
        }
        if (state.showHistory && state.diffFromVersion && state.diffToVersion) {
          await loadPromptDiff(state.diffFromVersion, state.diffToVersion);
        }
        return res;
      } catch (err) {
        state.errorText = err?.message || copy.errorPromptSaveFailed;
        return { ok: false, error: state.errorText };
      } finally {
        state.savingPrompt = false;
        render();
      }
    }

    async function assignPromptLabel(labelName, targetVersion) {
      if (!promptLibraryFn || !state.activePromptId) return { ok: false, error: 'prompt_not_selected' };
      const copy = resolveReplayCopy(state.lang);
      const lbl = String(labelName || '').trim();
      const ver = Number(targetVersion);
      if (!lbl || !Number.isInteger(ver) || ver < 1) return { ok: false, error: 'invalid_label_args' };
      try {
        const res = await promptLibraryFn({
          action: 'set_label',
          promptId: state.activePromptId,
          label: lbl,
          version: ver
        });
        if (!res || !res.ok || !res.prompt) {
          state.errorText = res?.error || copy.errorPromptSaveFailed;
          render();
          return res || { ok: false, error: 'assign_label_failed' };
        }
        state.activePromptLabels = res.prompt.labels || {};
        state.statusText = formatTemplate(copy.labelAssignedStatus, { label: lbl, v: ver });
        await refreshPromptList();
        const verListRes = await promptLibraryFn({ action: 'list_versions', promptId: state.activePromptId });
        if (verListRes && verListRes.ok && Array.isArray(verListRes.versions)) {
          state.activePromptVersions = verListRes.versions;
        }
        render();
        return res;
      } catch (err) {
        state.errorText = err?.message || copy.errorPromptSaveFailed;
        render();
        return { ok: false, error: state.errorText };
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
      savePromptBtn.hidden = !state.promptLibraryAvailable;
      savePromptBtn.textContent = copy.saveAsPrompt;
      savePromptBtn.disabled = state.running || state.loadingContext || state.savingPrompt;
      saveVersionBtn.hidden = !state.promptLibraryAvailable || !state.activePromptId;
      saveVersionBtn.textContent = copy.saveNewVersion;
      saveVersionBtn.disabled = state.running || state.loadingContext || state.savingPrompt;
      cancelBtn.hidden = !state.running;
      cancelBtn.disabled = state.cancelling;
      cancelBtn.textContent = state.cancelling ? copy.cancelling : copy.cancel;
      statusEl.textContent = state.loadingContext
        ? copy.loadingContext
        : (state.statusText || (state.redactedTotal > 0 ? formatTemplate(copy.redactedCount, { n: state.redactedTotal }) : ''));

      const frag = doc.createDocumentFragment();

      if (state.promptLibraryAvailable) {
        const pBar = doc.createElement('div');
        pBar.className = 'ag-replay-prompt-bar';
        pBar.setAttribute('data-ag-replay-prompt-bar', 'true');

        const pHead = doc.createElement('div');
        pHead.className = 'ag-replay-sec-title';
        const pTitle = doc.createElement('span');
        pTitle.textContent = copy.promptLibraryTitle;
        pHead.appendChild(pTitle);
        pBar.appendChild(pHead);

        const pRow = doc.createElement('div');
        pRow.className = 'ag-replay-prompt-bar-row';

        const searchInput = doc.createElement('input');
        searchInput.type = 'text';
        searchInput.className = 'ag-replay-input';
        searchInput.setAttribute('data-ag-replay-prompt-search', 'true');
        searchInput.placeholder = copy.promptSearchPlaceholder;
        searchInput.value = state.promptSearch;
        searchInput.disabled = state.running;
        searchInput.addEventListener('input', () => {
          state.promptSearch = searchInput.value;
          populatePromptSelectOptions(promptSelectEl, resolveReplayCopy(state.lang));
        });

        promptSelectEl = doc.createElement('select');
        promptSelectEl.className = 'ag-replay-select';
        promptSelectEl.setAttribute('data-ag-replay-prompt-select', 'true');
        promptSelectEl.disabled = state.running;
        populatePromptSelectOptions(promptSelectEl, copy);
        promptSelectEl.addEventListener('change', () => {
          const val = promptSelectEl.value;
          if (!val) return;
          void loadPrompt({ promptId: val });
        });

        const verSelect = doc.createElement('select');
        verSelect.className = 'ag-replay-select';
        verSelect.setAttribute('data-ag-replay-version-select', 'true');
        verSelect.disabled = state.running || !state.activePromptId;
        if (!state.activePromptId) {
          const emptyOpt = doc.createElement('option');
          emptyOpt.value = '';
          emptyOpt.textContent = copy.promptVersionLabel;
          verSelect.appendChild(emptyOpt);
        } else {
          for (const [lblName, lblVer] of Object.entries(state.activePromptLabels || {})) {
            const opt = doc.createElement('option');
            opt.value = `l:${lblName}`;
            opt.textContent = `${copy.promptLabelPrefix}: ${lblName} (v${lblVer})`;
            if (state.selectedPromptRef === opt.value) opt.selected = true;
            verSelect.appendChild(opt);
          }
          for (const v of state.activePromptVersions || []) {
            const opt = doc.createElement('option');
            opt.value = `v:${v.version}`;
            const tagTxt = Array.isArray(v.labels) && v.labels.length ? ` [${v.labels.join(', ')}]` : '';
            opt.textContent = `v${v.version}${tagTxt}`;
            if (state.selectedPromptRef === opt.value) opt.selected = true;
            verSelect.appendChild(opt);
          }
        }
        verSelect.addEventListener('change', () => {
          const val = verSelect.value;
          if (!val || !state.activePromptId) return;
          if (val.startsWith('l:')) {
            void loadPrompt({ promptId: state.activePromptId, label: val.slice(2) });
          } else if (val.startsWith('v:')) {
            void loadPrompt({ promptId: state.activePromptId, version: Number(val.slice(2)) });
          }
        });

        const histBtn = doc.createElement('button');
        histBtn.type = 'button';
        histBtn.className = 'ag-replay-btn ag-replay-btn-sm';
        histBtn.setAttribute('data-ag-replay-history-btn', 'true');
        histBtn.textContent = state.showHistory ? copy.promptHistoryClose : copy.promptHistoryBtn;
        histBtn.disabled = state.running || !state.activePromptId;
        histBtn.addEventListener('click', () => {
          state.showHistory = !state.showHistory;
          if (state.showHistory && state.activePromptVersions.length >= 2) {
            const toV = state.diffToVersion || state.activePromptVersions[0].version;
            const fromV = state.diffFromVersion || state.activePromptVersions[1].version;
            void loadPromptDiff(fromV, toV);
          } else {
            render();
          }
        });

        pRow.appendChild(searchInput);
        pRow.appendChild(promptSelectEl);
        pRow.appendChild(verSelect);
        pRow.appendChild(histBtn);
        pBar.appendChild(pRow);

        if (state.activePromptId) {
          const metaRow = doc.createElement('div');
          metaRow.className = 'ag-replay-prompt-meta';
          metaRow.setAttribute('data-ag-replay-active-prompt', state.activePromptName);
          const nameSpan = doc.createElement('span');
          nameSpan.textContent = `${state.activePromptName} · v${state.activePromptVersion}`;
          metaRow.appendChild(nameSpan);
          for (const [lblName, lblVer] of Object.entries(state.activePromptLabels || {})) {
            if (lblVer === state.activePromptVersion) {
              const pill = doc.createElement('span');
              pill.className = 'ag-replay-label-pill';
              pill.textContent = lblName;
              metaRow.appendChild(pill);
            }
          }
          pBar.appendChild(metaRow);
        }

        frag.appendChild(pBar);

        if (state.saveModalMode) {
          const saveBox = doc.createElement('div');
          saveBox.className = 'ag-replay-save-box';
          saveBox.setAttribute('data-ag-replay-save-form', state.saveModalMode);
          const sTitle = doc.createElement('div');
          sTitle.className = 'ag-replay-sec-title';
          sTitle.textContent = state.saveModalMode === 'version'
            ? formatTemplate(copy.saveFormTitleVersion, { name: state.activePromptName })
            : copy.saveFormTitleNew;
          saveBox.appendChild(sTitle);

          const sGrid = doc.createElement('div');
          sGrid.className = 'ag-replay-save-grid';

          const nameField = doc.createElement('div');
          nameField.className = 'ag-replay-field';
          const nameLbl = doc.createElement('label');
          nameLbl.textContent = copy.saveNameLabel;
          const nameInp = doc.createElement('input');
          nameInp.type = 'text';
          nameInp.className = 'ag-replay-input';
          nameInp.setAttribute('data-ag-replay-save-name', 'true');
          nameInp.placeholder = copy.saveNamePlaceholder;
          nameInp.value = state.saveModalMode === 'version' ? state.activePromptName : state.saveName;
          nameInp.disabled = state.savingPrompt || state.saveModalMode === 'version';
          nameInp.addEventListener('input', () => {
            state.saveName = nameInp.value;
          });
          nameField.appendChild(nameLbl);
          nameField.appendChild(nameInp);

          const lblField = doc.createElement('div');
          lblField.className = 'ag-replay-field';
          const lblLbl = doc.createElement('label');
          lblLbl.textContent = copy.saveLabelField;
          const lblInp = doc.createElement('input');
          lblInp.type = 'text';
          lblInp.className = 'ag-replay-input';
          lblInp.setAttribute('data-ag-replay-save-label', 'true');
          lblInp.placeholder = copy.saveLabelPlaceholder;
          lblInp.value = state.saveLabel;
          lblInp.disabled = state.savingPrompt;
          lblInp.addEventListener('input', () => {
            state.saveLabel = lblInp.value;
          });
          lblField.appendChild(lblLbl);
          lblField.appendChild(lblInp);

          sGrid.appendChild(nameField);
          sGrid.appendChild(lblField);
          saveBox.appendChild(sGrid);

          const noteField = doc.createElement('div');
          noteField.className = 'ag-replay-field';
          const noteLbl = doc.createElement('label');
          noteLbl.textContent = copy.saveNoteField;
          const noteInp = doc.createElement('input');
          noteInp.type = 'text';
          noteInp.className = 'ag-replay-input';
          noteInp.setAttribute('data-ag-replay-save-note', 'true');
          noteInp.placeholder = copy.saveNotePlaceholder;
          noteInp.value = state.saveNote;
          noteInp.disabled = state.savingPrompt;
          noteInp.addEventListener('input', () => {
            state.saveNote = noteInp.value;
          });
          noteField.appendChild(noteLbl);
          noteField.appendChild(noteInp);
          saveBox.appendChild(noteField);

          const sActs = doc.createElement('div');
          sActs.className = 'ag-replay-save-actions';
          const sCancelBtn = doc.createElement('button');
          sCancelBtn.type = 'button';
          sCancelBtn.className = 'ag-replay-btn ag-replay-btn-sm';
          sCancelBtn.setAttribute('data-ag-replay-save-cancel', 'true');
          sCancelBtn.textContent = copy.cancel;
          sCancelBtn.disabled = state.savingPrompt;
          sCancelBtn.addEventListener('click', () => {
            state.saveModalMode = '';
            render();
          });
          const sConfirmBtn = doc.createElement('button');
          sConfirmBtn.type = 'button';
          sConfirmBtn.className = 'ag-replay-btn ag-replay-btn-primary ag-replay-btn-sm';
          sConfirmBtn.setAttribute('data-ag-replay-save-confirm', 'true');
          sConfirmBtn.textContent = state.savingPrompt ? copy.saving : copy.saveConfirm;
          sConfirmBtn.disabled = state.savingPrompt;
          sConfirmBtn.addEventListener('click', () => {
            void savePrompt({ mode: state.saveModalMode });
          });
          sActs.appendChild(sCancelBtn);
          sActs.appendChild(sConfirmBtn);
          saveBox.appendChild(sActs);
          frag.appendChild(saveBox);
        }

        if (state.showHistory && state.activePromptId) {
          const histBox = doc.createElement('div');
          histBox.className = 'ag-replay-history-box';
          histBox.setAttribute('data-ag-replay-history-panel', 'true');

          const hTitle = doc.createElement('div');
          hTitle.className = 'ag-replay-sec-title';
          hTitle.textContent = copy.historyTitle;
          histBox.appendChild(hTitle);

          const hList = doc.createElement('div');
          hList.className = 'ag-replay-history-list';
          for (const verItem of state.activePromptVersions || []) {
            const row = doc.createElement('div');
            row.className = 'ag-replay-history-item';
            const info = doc.createElement('div');
            info.className = 'ag-replay-history-item-info';
            const top = doc.createElement('div');
            top.className = 'ag-replay-history-item-top';
            const vBadge = doc.createElement('span');
            vBadge.textContent = `v${verItem.version}`;
            top.appendChild(vBadge);
            const tsTxt = formatTimestampShort(verItem.createdAtMs);
            if (tsTxt) {
              const tsSpan = doc.createElement('span');
              tsSpan.className = 'ag-replay-history-note';
              tsSpan.textContent = tsTxt;
              top.appendChild(tsSpan);
            }
            for (const lbl of verItem.labels || []) {
              const pill = doc.createElement('span');
              pill.className = 'ag-replay-label-pill';
              pill.textContent = lbl;
              top.appendChild(pill);
            }
            const note = doc.createElement('div');
            note.className = 'ag-replay-history-note';
            note.textContent = verItem.commitNote || copy.historyNoNote;
            info.appendChild(top);
            info.appendChild(note);

            const restoreBtn = doc.createElement('button');
            restoreBtn.type = 'button';
            restoreBtn.className = 'ag-replay-btn ag-replay-btn-sm';
            restoreBtn.setAttribute('data-ag-replay-restore-version', String(verItem.version));
            restoreBtn.textContent = copy.historyRestore;
            restoreBtn.disabled = state.running;
            restoreBtn.addEventListener('click', () => {
              void loadPrompt({ promptId: state.activePromptId, version: verItem.version });
            });

            row.appendChild(info);
            row.appendChild(restoreBtn);
            hList.appendChild(row);
          }
          histBox.appendChild(hList);

          const lblAssignRow = doc.createElement('div');
          lblAssignRow.className = 'ag-replay-label-assign-row';
          const lblNameInp = doc.createElement('input');
          lblNameInp.type = 'text';
          lblNameInp.className = 'ag-replay-input';
          lblNameInp.setAttribute('data-ag-replay-label-input', 'true');
          lblNameInp.placeholder = copy.saveLabelPlaceholder;
          lblNameInp.value = state.labelDraft;
          lblNameInp.addEventListener('input', () => {
            state.labelDraft = lblNameInp.value;
          });
          const lblVerSel = doc.createElement('select');
          lblVerSel.className = 'ag-replay-select';
          lblVerSel.setAttribute('data-ag-replay-label-version', 'true');
          for (const verItem of state.activePromptVersions || []) {
            const opt = doc.createElement('option');
            opt.value = String(verItem.version);
            opt.textContent = `v${verItem.version}`;
            if (verItem.version === (state.labelTargetVersion || state.activePromptVersion)) opt.selected = true;
            lblVerSel.appendChild(opt);
          }
          lblVerSel.addEventListener('change', () => {
            state.labelTargetVersion = Number(lblVerSel.value) || state.activePromptVersion;
          });
          const lblAssignBtn = doc.createElement('button');
          lblAssignBtn.type = 'button';
          lblAssignBtn.className = 'ag-replay-btn ag-replay-btn-sm';
          lblAssignBtn.setAttribute('data-ag-replay-assign-label', 'true');
          lblAssignBtn.textContent = copy.assignLabelBtn;
          lblAssignBtn.addEventListener('click', () => {
            void assignPromptLabel(state.labelDraft, state.labelTargetVersion || state.activePromptVersion);
          });
          lblAssignRow.appendChild(lblNameInp);
          lblAssignRow.appendChild(lblVerSel);
          lblAssignRow.appendChild(lblAssignBtn);
          histBox.appendChild(lblAssignRow);

          if ((state.activePromptVersions || []).length < 2) {
            const diffMsg = doc.createElement('div');
            diffMsg.className = 'ag-replay-history-note';
            diffMsg.textContent = copy.diffNeedTwoVersions;
            histBox.appendChild(diffMsg);
          } else {
            const diffCtrl = doc.createElement('div');
            diffCtrl.className = 'ag-replay-diff-controls';

            const fromLbl = doc.createElement('span');
            fromLbl.textContent = copy.diffFromLabel;
            const fromSel = doc.createElement('select');
            fromSel.className = 'ag-replay-select';
            fromSel.style.width = 'auto';
            fromSel.setAttribute('data-ag-replay-diff-from', 'true');
            for (const verItem of state.activePromptVersions || []) {
              const opt = doc.createElement('option');
              opt.value = String(verItem.version);
              opt.textContent = `v${verItem.version}`;
              if (verItem.version === state.diffFromVersion) opt.selected = true;
              fromSel.appendChild(opt);
            }

            const toLbl = doc.createElement('span');
            toLbl.textContent = copy.diffToLabel;
            const toSel = doc.createElement('select');
            toSel.className = 'ag-replay-select';
            toSel.style.width = 'auto';
            toSel.setAttribute('data-ag-replay-diff-to', 'true');
            for (const verItem of state.activePromptVersions || []) {
              const opt = doc.createElement('option');
              opt.value = String(verItem.version);
              opt.textContent = `v${verItem.version}`;
              if (verItem.version === state.diffToVersion) opt.selected = true;
              toSel.appendChild(opt);
            }

            fromSel.addEventListener('change', () => {
              void loadPromptDiff(Number(fromSel.value), Number(toSel.value));
            });
            toSel.addEventListener('change', () => {
              void loadPromptDiff(Number(fromSel.value), Number(toSel.value));
            });

            diffCtrl.appendChild(fromLbl);
            diffCtrl.appendChild(fromSel);
            diffCtrl.appendChild(toLbl);
            diffCtrl.appendChild(toSel);

            if (state.diffResult?.summary) {
              const sumBadge = doc.createElement('span');
              sumBadge.className = 'ag-replay-badge';
              sumBadge.setAttribute('data-ag-replay-diff-summary', 'true');
              sumBadge.textContent = formatTemplate(copy.diffSummary, state.diffResult.summary);
              diffCtrl.appendChild(sumBadge);
            }
            histBox.appendChild(diffCtrl);

            const diffView = doc.createElement('div');
            diffView.className = 'ag-replay-diff-view';
            diffView.setAttribute('data-ag-replay-diff-view', 'true');
            if (state.loadingDiff) {
              const ld = doc.createElement('div');
              ld.className = 'ag-replay-diff-line';
              ld.textContent = copy.diffLoading;
              diffView.appendChild(ld);
            } else if (state.diffResult && Array.isArray(state.diffResult.lines)) {
              const hasChanges = (state.diffResult.summary?.added || 0) > 0 || (state.diffResult.summary?.removed || 0) > 0;
              if (!hasChanges) {
                const eq = doc.createElement('div');
                eq.className = 'ag-replay-diff-line';
                eq.textContent = copy.diffNoChanges;
                diffView.appendChild(eq);
              } else {
                for (const ln of state.diffResult.lines) {
                  const row = doc.createElement('div');
                  row.className = ln.type === 'add'
                    ? 'ag-replay-diff-line ag-replay-diff-line-add'
                    : (ln.type === 'remove' ? 'ag-replay-diff-line ag-replay-diff-line-remove' : 'ag-replay-diff-line');
                  row.setAttribute('data-ag-replay-diff-type', ln.type);
                  const pref = doc.createElement('span');
                  pref.className = 'ag-replay-diff-prefix';
                  pref.textContent = ln.type === 'add' ? '+' : (ln.type === 'remove' ? '-' : ' ');
                  const txt = doc.createElement('span');
                  txt.textContent = ln.text;
                  row.appendChild(pref);
                  row.appendChild(txt);
                  diffView.appendChild(row);
                }
              }
            }
            histBox.appendChild(diffView);
          }

          frag.appendChild(histBox);
        }
      }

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

      if (!state.loadingContext && state.models.length === 0) {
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
        syncVariablesPanel();
      });
      sysField.appendChild(sysLbl);
      sysField.appendChild(sysTa);
      frag.appendChild(sysField);

      varsHostEl = doc.createElement('div');
      renderedVarKey = '';
      const detectedVars = extractPromptVariables(state.systemInstruction, state.messages);
      if (detectedVars.length) {
        renderedVarKey = detectedVars.join('\0');
        varsHostEl.appendChild(buildVariablesPanelContent(detectedVars, copy));
      } else {
        varsHostEl.hidden = true;
      }
      frag.appendChild(varsHostEl);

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
          syncVariablesPanel();
        });
        card.appendChild(ta);
        msgList.appendChild(card);
      });
      msgSec.appendChild(msgList);
      frag.appendChild(msgSec);

      if (state.errorText) {
        const errBox = doc.createElement('div');
        errBox.className = 'ag-replay-error';
        errBox.setAttribute('data-ag-replay-error', 'true');
        errBox.textContent = state.errorText;
        frag.appendChild(errBox);
      }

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

      body.replaceChildren(frag);
      if (state.toolCalls.length > 0) renderOutputOnly();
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
        const substitutedSystem = substitutePromptVariables(state.systemInstruction, state.variableValues);
        const substitutedMessages = validMessages.map((m) => ({
          role: m.role,
          text: substitutePromptVariables(m.text, state.variableValues)
        }));
        const res = await options.executeReplay({
          replayId,
          modelRef: state.selectedModel,
          systemInstruction: substitutedSystem,
          messages: substitutedMessages,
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

    async function close() {
      if (!state.open) return;
      if (state.running || state.activeReplayId) {
        await abortActiveReplay();
      }
      state.open = false;
      backdrop.hidden = true;
    }

    closeBtn.addEventListener('click', () => { void close(); });
    savePromptBtn.addEventListener('click', () => {
      state.saveModalMode = state.saveModalMode === 'new' ? '' : 'new';
      state.saveName = '';
      state.saveLabel = '';
      state.saveNote = '';
      state.errorText = '';
      render();
    });
    saveVersionBtn.addEventListener('click', () => {
      if (!state.activePromptId) return;
      state.saveModalMode = state.saveModalMode === 'version' ? '' : 'version';
      state.saveName = state.activePromptName;
      state.saveLabel = '';
      state.saveNote = '';
      state.errorText = '';
      render();
    });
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
      if (state.running || state.activeReplayId) {
        await abortActiveReplay();
      }
      state.open = true;
      state.lang = openOpts.lang || state.lang;
      state.theme = openOpts.theme || state.theme;
      state.source = openOpts.source === 'trace' ? 'trace' : 'ledger';
      state.loadingContext = true;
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
      state.activePromptId = '';
      state.activePromptName = '';
      state.activePromptVersion = null;
      state.activePromptLabels = {};
      state.activePromptVersions = [];
      state.selectedPromptRef = '';
      state.variableValues = {};
      state.saveModalMode = '';
      state.saveName = '';
      state.saveLabel = '';
      state.saveNote = '';
      state.showHistory = false;
      state.diffFromVersion = null;
      state.diffToVersion = null;
      state.diffResult = null;
      state.baseline = openOpts.baseline || {};
      backdrop.hidden = false;
      render();

      try {
        const [modelsRes, hydrated] = await Promise.all([
          typeof options.listModels === 'function' ? Promise.resolve(options.listModels()).catch(() => ({ ok: false, models: [] })) : Promise.resolve({ ok: true, models: [] }),
          typeof openOpts.hydrate === 'function' ? Promise.resolve(openOpts.hydrate()).catch(() => null) : Promise.resolve(openOpts.hydrated || null),
          refreshPromptList()
        ]);
        const list = Array.isArray(modelsRes?.models) ? modelsRes.models : (Array.isArray(modelsRes) ? modelsRes : []);
        state.models = list;
        if (hydrated && typeof hydrated === 'object') {
          state.systemInstruction = String(hydrated.systemInstruction || '');
          state.messages = Array.isArray(hydrated.messages) && hydrated.messages.length
            ? hydrated.messages.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', text: String(m.text || '') }))
            : [{ role: 'user', text: '' }];
          state.tools = Array.isArray(hydrated.tools) ? hydrated.tools : [];
          state.metadataOnly = Boolean(hydrated.metadataOnly);
          if (hydrated.baseline) state.baseline = hydrated.baseline;
        } else {
          state.metadataOnly = true;
        }
        const origModel = String(state.baseline?.model || state.baseline?.modelLabel || '').toLowerCase();
        const matched = list.find((m) =>
          m.slug.toLowerCase() === origModel ||
          m.id.toLowerCase() === origModel ||
          m.upstreamId.toLowerCase() === origModel ||
          m.label.toLowerCase() === origModel
        );
        state.selectedModel = matched ? matched.slug : (list[0]?.slug || '');
      } finally {
        state.loadingContext = false;
        render();
      }
    }

    function dispose() {
      state.disposed = true;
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
      runReplay,
      loadPrompt,
      savePrompt,
      assignPromptLabel,
      loadPromptDiff,
      refreshPromptList,
      dispose,
      getState: () => ({ ...state }),
      elements: { backdrop, panel, runBtn, cancelBtn, closeBtn, savePromptBtn, saveVersionBtn }
    };
  }

  const api = {
    REPLAY_DRAWER_I18N,
    extractPromptVariables,
    substitutePromptVariables,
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
