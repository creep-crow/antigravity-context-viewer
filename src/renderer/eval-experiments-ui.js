/* eslint-disable no-unused-vars */
(function initEvalExperimentsUI(globalObj) {
  'use strict';

  const EVAL_EXPERIMENTS_I18N = Object.freeze({
    'zh-CN': {
      studioTitle: '评测数据集与批量实验',
      close: '关闭',
      datasetsHeader: '数据集',
      newDataset: '+ 新建数据集',
      datasetNamePlaceholder: '数据集名称（例如：代码审查黄金集）',
      datasetDescPlaceholder: '可选描述…',
      create: '创建',
      cancel: '取消',
      deleteDataset: '删除数据集',
      emptyDatasets: '暂无数据集。先创建一个数据集，或从请求台账点击“加入数据集”。',
      itemsCount: '{n} 条样本',
      runsCount: '{n} 次实验',
      itemsHeader: '数据集样本 ({n})',
      emptyItems: '该数据集暂无样本。可在请求明细或重放抽屉中点击“加入数据集”。',
      deleteItem: '删除',
      expectedLabel: '期望输出',
      noteLabel: '备注',
      sourceLabel: '来源',
      tabRun: '运行批量实验',
      tabCompare: '结果对比 ({n})',
      variantsTitle: '实验变体（模型 / 系统指令）',
      addVariant: '+ 添加对比变体',
      removeVariant: '移除',
      variantNameLabel: '变体名称',
      variantNamePlaceholder: '例如：GPT-4o 简洁指令',
      modelLabel: '目标模型',
      effortLabel: '思考深度',
      effortAuto: '跟随默认',
      effortLow: '低',
      effortMedium: '中',
      effortHigh: '高',
      tempLabel: '温度',
      tempPlaceholder: '默认',
      systemOverrideLabel: '系统指令覆盖（留空则沿用样本原指令）',
      systemOverridePlaceholder: '可选：覆盖每个样本的 System Instructions…',
      concurrencyLabel: '并发上限',
      redactLabel: '发送前默认脱敏敏感凭据',
      startRun: '开始批量实验',
      startingRun: '启动中…',
      cancelRun: '取消实验',
      cancellingRun: '正在取消…',
      noModelsNotice: '未检测到已启用的外部模型，请先在“外部模型”设置中启用提供商。',
      selectDatasetFirst: '请先在左侧选择或创建一个数据集。',
      activeProgressTitle: '实时执行进度',
      progressSummary: '{done}/{total} 已处理 · 成功 {ok} · 失败 {fail}',
      statusRunning: '运行中',
      statusCompleted: '已完成',
      statusCancelled: '已取消',
      statusFailed: '失败',
      statusQueued: '排队中',
      compareSelectHint: '勾选 1 个或多个实验运行以并排对比输出与汇总指标：',
      emptyRuns: '该数据集暂无实验运行记录。切换到“运行批量实验”发起首次评测。',
      deleteRun: '删除',
      aggTitle: '汇总指标对比',
      colRun: '实验运行',
      colModel: '模型',
      colStatus: '状态',
      colProgress: '完成度',
      colAvgLatency: '平均耗时',
      colAvgTtft: '平均 TTFT',
      colTokens: '总 Token (入/出)',
      colCost: '预估总费用',
      sideBySideTitle: '逐条样本并排对比',
      colItem: '样本 / 期望输出',
      toolCallsBadge: '{n} 次工具调用',
      noResultYet: '暂无结果',
      addModalTitle: '加入评测数据集',
      pickDatasetLabel: '选择数据集',
      newDatasetOption: '+ 新建数据集…',
      newDatasetInlinePlaceholder: '输入新数据集名称…',
      itemLabelField: '样本标签',
      itemLabelPlaceholder: '可选：简短标题',
      expectedPlaceholder: '可选：填写理想输出或参考答案…',
      notePlaceholder: '可选：记录复现背景或评估要点…',
      saveItem: '保存到数据集',
      savingItem: '保存中…',
      savedSuccess: '已保存到数据集',
      openStudioBtn: '打开数据集与实验',
      errorDatasetNameRequired: '请输入数据集名称。',
      errorNoModelSelected: '请为每个变体选择一个目标模型。'
    },
    'zh-TW': {
      studioTitle: '評測資料集與批次實驗',
      close: '關閉',
      datasetsHeader: '資料集',
      newDataset: '+ 新增資料集',
      datasetNamePlaceholder: '資料集名稱（例如：程式碼審查黃金集）',
      datasetDescPlaceholder: '選填描述…',
      create: '建立',
      cancel: '取消',
      deleteDataset: '刪除資料集',
      emptyDatasets: '尚無資料集。先建立一個資料集，或從請求台帳點擊「加入資料集」。',
      itemsCount: '{n} 筆樣本',
      runsCount: '{n} 次實驗',
      itemsHeader: '資料集樣本 ({n})',
      emptyItems: '該資料集尚無樣本。可在請求明細或重放抽屜中點擊「加入資料集」。',
      deleteItem: '刪除',
      expectedLabel: '期望輸出',
      noteLabel: '備註',
      sourceLabel: '來源',
      tabRun: '執行批次實驗',
      tabCompare: '結果對比 ({n})',
      variantsTitle: '實驗變體（模型 / 系統指令）',
      addVariant: '+ 新增對比變體',
      removeVariant: '移除',
      variantNameLabel: '變體名稱',
      variantNamePlaceholder: '例如：GPT-4o 簡潔指令',
      modelLabel: '目標模型',
      effortLabel: '思考深度',
      effortAuto: '跟隨預設',
      effortLow: '低',
      effortMedium: '中',
      effortHigh: '高',
      tempLabel: '溫度',
      tempPlaceholder: '預設',
      systemOverrideLabel: '系統指令覆寫（留空則沿用樣本原指令）',
      systemOverridePlaceholder: '選填：覆寫每筆樣本的 System Instructions…',
      concurrencyLabel: '並發上限',
      redactLabel: '發送前預設去敏敏感憑證',
      startRun: '開始批次實驗',
      startingRun: '啟動中…',
      cancelRun: '取消實驗',
      cancellingRun: '正在取消…',
      noModelsNotice: '未偵測到已啟用的外部模型，請先在「外部模型」設定中啟用供應商。',
      selectDatasetFirst: '請先在左側選擇或建立一個資料集。',
      activeProgressTitle: '即時執行進度',
      progressSummary: '{done}/{total} 已處理 · 成功 {ok} · 失敗 {fail}',
      statusRunning: '執行中',
      statusCompleted: '已完成',
      statusCancelled: '已取消',
      statusFailed: '失敗',
      statusQueued: '排隊中',
      compareSelectHint: '勾選 1 個或多個實驗執行以並排對比輸出與彙總指標：',
      emptyRuns: '該資料集尚無實驗執行記錄。切換至「執行批次實驗」發起首次評測。',
      deleteRun: '刪除',
      aggTitle: '彙總指標對比',
      colRun: '實驗執行',
      colModel: '模型',
      colStatus: '狀態',
      colProgress: '完成度',
      colAvgLatency: '平均耗時',
      colAvgTtft: '平均 TTFT',
      colTokens: '總 Token (入/出)',
      colCost: '預估總費用',
      sideBySideTitle: '逐筆樣本並排對比',
      colItem: '樣本 / 期望輸出',
      toolCallsBadge: '{n} 次工具呼叫',
      noResultYet: '尚無結果',
      addModalTitle: '加入評測資料集',
      pickDatasetLabel: '選擇資料集',
      newDatasetOption: '+ 新增資料集…',
      newDatasetInlinePlaceholder: '輸入新資料集名稱…',
      itemLabelField: '樣本標籤',
      itemLabelPlaceholder: '選填：簡短標題',
      expectedPlaceholder: '選填：填寫理想輸出或參考答案…',
      notePlaceholder: '選填：記錄重現背景或評估要點…',
      saveItem: '儲存到資料集',
      savingItem: '儲存中…',
      savedSuccess: '已儲存到資料集',
      openStudioBtn: '開啟資料集與實驗',
      errorDatasetNameRequired: '請輸入資料集名稱。',
      errorNoModelSelected: '請為每個變體選擇一個目標模型。'
    },
    en: {
      studioTitle: 'Datasets & Experiments',
      close: 'Close',
      datasetsHeader: 'Datasets',
      newDataset: '+ New Dataset',
      datasetNamePlaceholder: 'Dataset name (e.g. Code Review Golden Set)',
      datasetDescPlaceholder: 'Optional description…',
      create: 'Create',
      cancel: 'Cancel',
      deleteDataset: 'Delete',
      emptyDatasets: 'No datasets yet. Create one here or click "Add to Dataset" on any request.',
      itemsCount: '{n} items',
      runsCount: '{n} runs',
      itemsHeader: 'Dataset Items ({n})',
      emptyItems: 'No items in this dataset yet. Add items from the requests table or replay drawer.',
      deleteItem: 'Delete',
      expectedLabel: 'Expected Output',
      noteLabel: 'Note',
      sourceLabel: 'Source',
      tabRun: 'Run Experiment',
      tabCompare: 'Compare Runs ({n})',
      variantsTitle: 'Experiment Variants (Model / System Prompt)',
      addVariant: '+ Add Variant',
      removeVariant: 'Remove',
      variantNameLabel: 'Variant Name',
      variantNamePlaceholder: 'e.g. GPT-4o Concise Prompt',
      modelLabel: 'Target Model',
      effortLabel: 'Effort',
      effortAuto: 'Default',
      effortLow: 'Low',
      effortMedium: 'Medium',
      effortHigh: 'High',
      tempLabel: 'Temperature',
      tempPlaceholder: 'Default',
      systemOverrideLabel: 'System Instruction Override (blank keeps item system prompt)',
      systemOverridePlaceholder: 'Optional: override system instructions for every item…',
      concurrencyLabel: 'Concurrency',
      redactLabel: 'Redact secrets before sending (default on)',
      startRun: 'Start Batch Experiment',
      startingRun: 'Starting…',
      cancelRun: 'Cancel Run',
      cancellingRun: 'Cancelling…',
      noModelsNotice: 'No enabled external models found. Configure a provider in External Models first.',
      selectDatasetFirst: 'Select or create a dataset on the left to get started.',
      activeProgressTitle: 'Live Experiment Progress',
      progressSummary: '{done}/{total} processed · {ok} ok · {fail} failed',
      statusRunning: 'Running',
      statusCompleted: 'Completed',
      statusCancelled: 'Cancelled',
      statusFailed: 'Failed',
      statusQueued: 'Queued',
      compareSelectHint: 'Select 1 or more runs to compare outputs and aggregate metrics side by side:',
      emptyRuns: 'No experiment runs yet. Switch to "Run Experiment" to launch a batch run.',
      deleteRun: 'Delete',
      aggTitle: 'Aggregate Metrics Comparison',
      colRun: 'Experiment Run',
      colModel: 'Model',
      colStatus: 'Status',
      colProgress: 'Progress',
      colAvgLatency: 'Avg Latency',
      colAvgTtft: 'Avg TTFT',
      colTokens: 'Total Tokens (In/Out)',
      colCost: 'Est. Cost (USD)',
      sideBySideTitle: 'Side-by-Side Item Comparison',
      colItem: 'Dataset Item / Expected',
      toolCallsBadge: '{n} tool calls',
      noResultYet: 'No result',
      addModalTitle: 'Add Request to Dataset',
      pickDatasetLabel: 'Dataset',
      newDatasetOption: '+ Create new dataset…',
      newDatasetInlinePlaceholder: 'New dataset name…',
      itemLabelField: 'Item Label',
      itemLabelPlaceholder: 'Optional short title',
      expectedPlaceholder: 'Optional expected output or reference answer…',
      notePlaceholder: 'Optional note or failure context…',
      saveItem: 'Save to Dataset',
      savingItem: 'Saving…',
      savedSuccess: 'Saved to dataset',
      openStudioBtn: 'Open Datasets & Experiments',
      errorDatasetNameRequired: 'Please enter a dataset name.',
      errorNoModelSelected: 'Please select a target model for each variant.'
    }
  });

  function resolveEvalCopy(lang) {
    const l = String(lang || '').trim();
    if (Object.hasOwn(EVAL_EXPERIMENTS_I18N, l)) return EVAL_EXPERIMENTS_I18N[l];
    if (l.startsWith('zh-TW') || l.startsWith('zh-HK')) return EVAL_EXPERIMENTS_I18N['zh-TW'];
    if (l.startsWith('zh')) return EVAL_EXPERIMENTS_I18N['zh-CN'];
    return EVAL_EXPERIMENTS_I18N.en;
  }

  function fmtTpl(tpl, vars = {}) {
    return String(tpl || '').replace(/\{(\w+)\}/g, (_, k) =>
      vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''
    );
  }

  function fmtMs(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—';
    const v = Number(ms);
    return v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${Math.round(v)}ms`;
  }

  function fmtUsd(usd) {
    if (usd === null || usd === undefined || !Number.isFinite(Number(usd))) return '—';
    const v = Number(usd);
    if (v === 0) return '$0.0000';
    return v < 0.01 ? `$${v.toFixed(5)}` : `$${v.toFixed(4)}`;
  }

  function fmtTok(n) {
    if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
    return Math.round(Number(n)).toLocaleString('en-US');
  }

  function buildEvalStudioCss() {
    return `
.ag-eval-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483050;
  background: rgba(9, 11, 16, 0.62);
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: var(--ag-ev-fg);
}
.ag-eval-backdrop[hidden] { display: none; }
.ag-eval-backdrop[data-ag-eval-theme="dark"] {
  --ag-ev-bg: #11151d;
  --ag-ev-surface: #181e2a;
  --ag-ev-surface-2: #1f2736;
  --ag-ev-border: rgba(255, 255, 255, 0.1);
  --ag-ev-fg: #e7edf7;
  --ag-ev-muted: #93a1b8;
  --ag-ev-accent: #5caeff;
  --ag-ev-accent-bg: rgba(92, 174, 255, 0.16);
  --ag-ev-good: #4ade80;
  --ag-ev-warn: #fbbf24;
  --ag-ev-bad: #f87171;
}
.ag-eval-backdrop[data-ag-eval-theme="light"] {
  --ag-ev-bg: #f8fafc;
  --ag-ev-surface: #ffffff;
  --ag-ev-surface-2: #f1f5f9;
  --ag-ev-border: rgba(15, 23, 42, 0.12);
  --ag-ev-fg: #0f172a;
  --ag-ev-muted: #475569;
  --ag-ev-accent: #2563eb;
  --ag-ev-accent-bg: rgba(37, 99, 235, 0.1);
  --ag-ev-good: #16a34a;
  --ag-ev-warn: #d97706;
  --ag-ev-bad: #dc2626;
}
.ag-eval-shell {
  width: min(1240px, 95vw);
  height: min(840px, 92vh);
  background: var(--ag-ev-bg);
  border: 1px solid var(--ag-ev-border);
  border-radius: 12px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.ag-eval-modal {
  width: min(560px, 92vw);
  max-height: 88vh;
  background: var(--ag-ev-bg);
  border: 1px solid var(--ag-ev-border);
  border-radius: 12px;
  box-shadow: 0 20px 56px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.ag-eval-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--ag-ev-border);
  background: var(--ag-ev-surface);
  gap: 10px;
}
.ag-eval-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--ag-ev-fg);
}
.ag-eval-main {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 310px 1fr;
}
.ag-eval-sidebar {
  border-right: 1px solid var(--ag-ev-border);
  background: var(--ag-ev-surface);
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.ag-eval-side-sec {
  padding: 10px 12px;
  border-bottom: 1px solid var(--ag-ev-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ag-eval-side-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ag-eval-ds-card {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--ag-ev-border);
  background: var(--ag-ev-surface-2);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ag-eval-ds-card.is-active {
  border-color: var(--ag-ev-accent);
  background: var(--ag-ev-accent-bg);
}
.ag-eval-ds-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.ag-eval-ds-name {
  font-size: 12.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ag-eval-meta {
  font-size: 11px;
  color: var(--ag-ev-muted);
}
.ag-eval-content {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.ag-eval-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--ag-ev-border);
  background: var(--ag-ev-surface);
}
.ag-eval-tab {
  padding: 5px 12px;
  border-radius: 6px;
  border: 1px solid var(--ag-ev-border);
  background: transparent;
  color: var(--ag-ev-muted);
  font-size: 12px;
  cursor: pointer;
}
.ag-eval-tab.is-active {
  background: var(--ag-ev-accent-bg);
  border-color: var(--ag-ev-accent);
  color: var(--ag-ev-fg);
  font-weight: 600;
}
.ag-eval-pane {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ag-eval-btn {
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--ag-ev-border);
  background: var(--ag-ev-surface-2);
  color: var(--ag-ev-fg);
  font-size: 12px;
  cursor: pointer;
}
.ag-eval-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ag-eval-btn-primary {
  background: var(--ag-ev-accent);
  border-color: var(--ag-ev-accent);
  color: #ffffff;
  font-weight: 600;
}
.ag-eval-btn-danger {
  border-color: var(--ag-ev-bad);
  color: var(--ag-ev-bad);
  background: transparent;
}
.ag-eval-btn-sm {
  padding: 3px 7px;
  font-size: 11px;
}
.ag-eval-input, .ag-eval-select, .ag-eval-textarea {
  width: 100%;
  box-sizing: border-box;
  border-radius: 6px;
  border: 1px solid var(--ag-ev-border);
  background: var(--ag-ev-surface);
  color: var(--ag-ev-fg);
  font-size: 12px;
  padding: 6px 8px;
  font-family: inherit;
}
.ag-eval-textarea {
  min-height: 62px;
  resize: vertical;
}
.ag-eval-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ag-eval-field label {
  font-size: 11px;
  color: var(--ag-ev-muted);
  font-weight: 500;
}
.ag-eval-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ag-eval-variant-card {
  border: 1px solid var(--ag-ev-border);
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--ag-ev-surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ag-eval-variant-grid {
  display: grid;
  grid-template-columns: 1.2fr 1.3fr 0.7fr 0.6fr;
  gap: 8px;
}
.ag-eval-progress-box {
  border: 1px solid var(--ag-ev-accent);
  background: var(--ag-ev-accent-bg);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ag-eval-progress-track {
  height: 6px;
  border-radius: 99px;
  background: var(--ag-ev-surface-2);
  overflow: hidden;
}
.ag-eval-progress-fill {
  height: 100%;
  background: var(--ag-ev-accent);
  transition: width 0.2s ease;
}
.ag-eval-table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--ag-ev-border);
  border-radius: 8px;
  background: var(--ag-ev-surface);
}
.ag-eval-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.ag-eval-table th, .ag-eval-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--ag-ev-border);
  text-align: left;
  vertical-align: top;
}
.ag-eval-table th {
  font-size: 11px;
  font-weight: 600;
  color: var(--ag-ev-muted);
  background: var(--ag-ev-surface-2);
}
.ag-eval-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  max-height: 180px;
  overflow-y: auto;
  background: var(--ag-ev-surface-2);
  padding: 6px 8px;
  border-radius: 6px;
}
.ag-eval-badge {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 99px;
  font-size: 10.5px;
  font-weight: 600;
  border: 1px solid var(--ag-ev-border);
}
.ag-eval-badge-good { color: var(--ag-ev-good); border-color: var(--ag-ev-good); }
.ag-eval-badge-warn { color: var(--ag-ev-warn); border-color: var(--ag-ev-warn); }
.ag-eval-badge-bad { color: var(--ag-ev-bad); border-color: var(--ag-ev-bad); }
.ag-eval-notice {
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--ag-ev-border);
  background: var(--ag-ev-surface-2);
  font-size: 12px;
  color: var(--ag-ev-muted);
}
.ag-eval-item-card {
  padding: 7px 9px;
  border-radius: 6px;
  border: 1px solid var(--ag-ev-border);
  background: var(--ag-ev-surface-2);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ag-eval-modal-body {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
}
.ag-eval-modal-footer {
  padding: 10px 16px;
  border-top: 1px solid var(--ag-ev-border);
  background: var(--ag-ev-surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
`;
  }

  function createEvalExperimentsUI(options = {}) {
    const doc = options.document || (typeof document !== 'undefined' ? document : null);
    const win = options.window || (typeof window !== 'undefined' ? window : null);
    if (!doc) return null;

    const mountRoot = options.mountRoot || doc.body || doc.documentElement;
    const styleId = 'ag-eval-experiments-style';
    const rootNode = typeof mountRoot.getRootNode === 'function' ? mountRoot.getRootNode() : doc;
    const styleHost = rootNode && rootNode !== doc ? rootNode : doc.head || mountRoot;
    if (styleHost && typeof styleHost.querySelector === 'function' && !styleHost.querySelector(`#${styleId}`)) {
      const styleEl = doc.createElement('style');
      styleEl.id = styleId;
      styleEl.textContent = buildEvalStudioCss();
      styleHost.appendChild(styleEl);
    }

    const invoke = async (payload) => {
      if (typeof options.invokeEval === 'function') {
        return options.invokeEval(payload);
      }
      return { ok: false, error: 'eval_api_unavailable' };
    };

    const state = {
      studioOpen: false,
      addModalOpen: false,
      lang: options.lang || 'zh-CN',
      theme: options.theme || 'dark',
      datasets: [],
      selectedDatasetId: '',
      items: [],
      runs: [],
      models: [],
      activeTab: 'run',
      creatingDataset: false,
      newDatasetName: '',
      newDatasetDesc: '',
      variants: [
        { name: '', modelRef: '', effort: '', temperature: '', systemInstructionOverride: '' }
      ],
      concurrency: 2,
      redactSecrets: true,
      startingRun: false,
      activeRunsById: {},
      selectedCompareRunIds: [],
      compareData: null,
      errorText: '',
      addDraft: null,
      addSaving: false,
      addStatusText: '',
      disposed: false
    };

    const studioBackdrop = doc.createElement('div');
    studioBackdrop.className = 'ag-eval-backdrop';
    studioBackdrop.setAttribute('data-ag-eval-studio', 'true');
    studioBackdrop.setAttribute('data-ag-eval-theme', state.theme);
    studioBackdrop.hidden = true;
    mountRoot.appendChild(studioBackdrop);

    const addBackdrop = doc.createElement('div');
    addBackdrop.className = 'ag-eval-backdrop';
    addBackdrop.setAttribute('data-ag-eval-add-modal', 'true');
    addBackdrop.setAttribute('data-ag-eval-theme', state.theme);
    addBackdrop.hidden = true;
    mountRoot.appendChild(addBackdrop);

    let pollTimer = null;
    const pollSeqByRun = {};

    function stopPollingIfIdle() {
      const activeIds = Object.keys(state.activeRunsById).filter(
        (id) => state.activeRunsById[id]?.status === 'running'
      );
      if (activeIds.length === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    function applyEvalEvent(evt) {
      if (state.disposed || !evt || !evt.runId) return;
      const runId = String(evt.runId);
      if (evt.type === 'run_start' && evt.run) {
        state.activeRunsById[runId] = { ...evt.run, status: 'running' };
      } else if (evt.type === 'item_done' && evt.run) {
        state.activeRunsById[runId] = { ...evt.run };
      } else if (evt.type === 'run_done' || evt.type === 'run_cancelled') {
        if (evt.run) state.activeRunsById[runId] = { ...evt.run };
        if (state.selectedDatasetId && evt.datasetId === state.selectedDatasetId) {
          void refreshSelectedDataset();
        }
        stopPollingIfIdle();
      }
      if (state.studioOpen) renderStudio();
    }

    let unsubscribeEvalEvents = null;
    if (typeof options.onEvalEvent === 'function') {
      unsubscribeEvalEvents = options.onEvalEvent(applyEvalEvent);
    }

    function ensureHttpEventPolling() {
      if (typeof options.onEvalEvent === 'function') return;
      if (pollTimer) return;
      pollTimer = setInterval(async () => {
        const activeIds = Object.keys(state.activeRunsById).filter(
          (id) => state.activeRunsById[id]?.status === 'running'
        );
        if (!activeIds.length) {
          stopPollingIfIdle();
          return;
        }
        for (const runId of activeIds) {
          const res = await invoke({
            action: 'get_run_events',
            runId,
            afterSeq: pollSeqByRun[runId] || 0
          });
          if (res && res.ok && Array.isArray(res.events)) {
            for (const ev of res.events) {
              pollSeqByRun[runId] = Math.max(pollSeqByRun[runId] || 0, Number(ev.seq || 0));
              applyEvalEvent(ev);
            }
          }
        }
      }, 600);
    }

    async function refreshDatasets() {
      const res = await invoke({ action: 'list_datasets' });
      state.datasets = Array.isArray(res?.datasets) ? res.datasets : [];
      if (
        state.selectedDatasetId &&
        !state.datasets.some((d) => d.datasetId === state.selectedDatasetId)
      ) {
        state.selectedDatasetId = '';
      }
      if (!state.selectedDatasetId && state.datasets.length > 0) {
        state.selectedDatasetId = state.datasets[0].datasetId;
      }
    }

    async function refreshModels() {
      const res = await invoke({ action: 'list_models' });
      state.models = Array.isArray(res?.models) ? res.models : [];
      if (state.models.length > 0) {
        for (const v of state.variants) {
          if (!v.modelRef) v.modelRef = state.models[0].slug;
        }
      }
    }

    async function refreshCompareData() {
      const ids = state.selectedCompareRunIds.filter((id) =>
        state.runs.some((r) => r.runId === id)
      );
      state.selectedCompareRunIds = ids;
      if (!ids.length) {
        state.compareData = null;
        return;
      }
      const res = await invoke({ action: 'compare_runs', runIds: ids });
      state.compareData = res && res.ok ? res : null;
    }

    async function refreshSelectedDataset() {
      if (!state.selectedDatasetId) {
        state.items = [];
        state.runs = [];
        state.compareData = null;
        if (state.studioOpen) renderStudio();
        return;
      }
      const res = await invoke({ action: 'get_dataset', datasetId: state.selectedDatasetId });
      if (res && res.ok) {
        state.items = Array.isArray(res.items) ? res.items : [];
        state.runs = Array.isArray(res.runs) ? res.runs : [];
        if (!state.selectedCompareRunIds.length && state.runs.length > 0) {
          state.selectedCompareRunIds = state.runs.slice(0, 2).map((r) => r.runId);
        }
        await refreshCompareData();
      }
      if (state.studioOpen) renderStudio();
    }

    function statusBadge(copy, status) {
      const span = doc.createElement('span');
      span.className = 'ag-eval-badge';
      if (status === 'completed') {
        span.classList.add('ag-eval-badge-good');
        span.textContent = copy.statusCompleted;
      } else if (status === 'cancelled') {
        span.classList.add('ag-eval-badge-warn');
        span.textContent = copy.statusCancelled;
      } else if (status === 'failed' || status === 'error') {
        span.classList.add('ag-eval-badge-bad');
        span.textContent = copy.statusFailed;
      } else if (status === 'running') {
        span.classList.add('ag-eval-badge-warn');
        span.textContent = copy.statusRunning;
      } else {
        span.textContent = copy.statusQueued;
      }
      return span;
    }

    function renderRunTab(pane, copy) {
      if (!state.selectedDatasetId) {
        const n = doc.createElement('div');
        n.className = 'ag-eval-notice';
        n.textContent = copy.selectDatasetFirst;
        pane.appendChild(n);
        return;
      }

      if (state.models.length === 0) {
        const n = doc.createElement('div');
        n.className = 'ag-eval-notice';
        n.textContent = copy.noModelsNotice;
        pane.appendChild(n);
      }

      const activeList = Object.values(state.activeRunsById).filter(
        (r) => r && r.datasetId === state.selectedDatasetId
      );
      for (const ar of activeList) {
        const box = doc.createElement('div');
        box.className = 'ag-eval-progress-box';
        box.setAttribute('data-ag-eval-progress-run', ar.runId);
        const top = doc.createElement('div');
        top.className = 'ag-eval-row';
        top.style.justifyContent = 'space-between';
        const title = doc.createElement('strong');
        title.style.fontSize = '12px';
        title.textContent = `${copy.activeProgressTitle}: ${ar.name || ar.modelLabel || ar.runId}`;
        top.appendChild(title);
        const right = doc.createElement('div');
        right.className = 'ag-eval-row';
        right.appendChild(statusBadge(copy, ar.status));
        if (ar.status === 'running') {
          const cancelBtn = doc.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'ag-eval-btn ag-eval-btn-danger ag-eval-btn-sm';
          cancelBtn.setAttribute('data-ag-eval-cancel-run', ar.runId);
          cancelBtn.textContent = copy.cancelRun;
          cancelBtn.addEventListener('click', async () => {
            cancelBtn.disabled = true;
            cancelBtn.textContent = copy.cancellingRun;
            await invoke({ action: 'cancel_run', runId: ar.runId });
            await refreshSelectedDataset();
          });
          right.appendChild(cancelBtn);
        }
        top.appendChild(right);
        box.appendChild(top);

        const doneCount =
          Number(ar.completedItems || 0) +
          Number(ar.failedItems || 0) +
          Number(ar.cancelledItems || 0);
        const total = Math.max(1, Number(ar.totalItems || 0));
        const pct = Math.min(100, Math.round((doneCount / total) * 100));
        const track = doc.createElement('div');
        track.className = 'ag-eval-progress-track';
        const fill = doc.createElement('div');
        fill.className = 'ag-eval-progress-fill';
        fill.style.width = `${pct}%`;
        track.appendChild(fill);
        box.appendChild(track);

        const summary = doc.createElement('div');
        summary.className = 'ag-eval-meta';
        summary.textContent = fmtTpl(copy.progressSummary, {
          done: doneCount,
          total: Number(ar.totalItems || 0),
          ok: Number(ar.completedItems || 0),
          fail: Number(ar.failedItems || 0)
        });
        box.appendChild(summary);
        pane.appendChild(box);
      }

      const secHeader = doc.createElement('div');
      secHeader.className = 'ag-eval-row';
      secHeader.style.justifyContent = 'space-between';
      const secTitle = doc.createElement('strong');
      secTitle.style.fontSize = '12.5px';
      secTitle.textContent = copy.variantsTitle;
      const addVarBtn = doc.createElement('button');
      addVarBtn.type = 'button';
      addVarBtn.className = 'ag-eval-btn ag-eval-btn-sm';
      addVarBtn.setAttribute('data-ag-eval-add-variant', 'true');
      addVarBtn.textContent = copy.addVariant;
      addVarBtn.addEventListener('click', () => {
        state.variants.push({
          name: '',
          modelRef: state.models[0]?.slug || '',
          effort: '',
          temperature: '',
          systemInstructionOverride: ''
        });
        renderStudio();
      });
      secHeader.appendChild(secTitle);
      secHeader.appendChild(addVarBtn);
      pane.appendChild(secHeader);

      state.variants.forEach((variant, idx) => {
        const card = doc.createElement('div');
        card.className = 'ag-eval-variant-card';
        card.setAttribute('data-ag-eval-variant-idx', String(idx));

        const grid = doc.createElement('div');
        grid.className = 'ag-eval-variant-grid';

        const nameF = doc.createElement('div');
        nameF.className = 'ag-eval-field';
        const nameLbl = doc.createElement('label');
        nameLbl.textContent = copy.variantNameLabel;
        const nameInp = doc.createElement('input');
        nameInp.type = 'text';
        nameInp.className = 'ag-eval-input';
        nameInp.placeholder = copy.variantNamePlaceholder;
        nameInp.value = variant.name;
        nameInp.addEventListener('input', () => {
          variant.name = nameInp.value;
        });
        nameF.appendChild(nameLbl);
        nameF.appendChild(nameInp);

        const modF = doc.createElement('div');
        modF.className = 'ag-eval-field';
        const modLbl = doc.createElement('label');
        modLbl.textContent = copy.modelLabel;
        const modSel = doc.createElement('select');
        modSel.className = 'ag-eval-select';
        modSel.setAttribute('data-ag-eval-variant-model', String(idx));
        for (const m of state.models) {
          const opt = doc.createElement('option');
          opt.value = m.slug;
          opt.textContent = m.providerName ? `${m.label} (${m.providerName})` : m.label;
          if (m.slug === variant.modelRef) opt.selected = true;
          modSel.appendChild(opt);
        }
        modSel.addEventListener('change', () => {
          variant.modelRef = modSel.value;
        });
        modF.appendChild(modLbl);
        modF.appendChild(modSel);

        const effF = doc.createElement('div');
        effF.className = 'ag-eval-field';
        const effLbl = doc.createElement('label');
        effLbl.textContent = copy.effortLabel;
        const effSel = doc.createElement('select');
        effSel.className = 'ag-eval-select';
        for (const [val, lbl] of [
          ['', copy.effortAuto],
          ['low', copy.effortLow],
          ['medium', copy.effortMedium],
          ['high', copy.effortHigh]
        ]) {
          const opt = doc.createElement('option');
          opt.value = val;
          opt.textContent = lbl;
          if (val === variant.effort) opt.selected = true;
          effSel.appendChild(opt);
        }
        effSel.addEventListener('change', () => {
          variant.effort = effSel.value;
        });
        effF.appendChild(effLbl);
        effF.appendChild(effSel);

        const tempF = doc.createElement('div');
        tempF.className = 'ag-eval-field';
        const tempLbl = doc.createElement('label');
        tempLbl.textContent = copy.tempLabel;
        const tempInp = doc.createElement('input');
        tempInp.type = 'number';
        tempInp.min = '0';
        tempInp.max = '2';
        tempInp.step = '0.1';
        tempInp.className = 'ag-eval-input';
        tempInp.placeholder = copy.tempPlaceholder;
        tempInp.value = variant.temperature;
        tempInp.addEventListener('input', () => {
          variant.temperature = tempInp.value;
        });
        tempF.appendChild(tempLbl);
        tempF.appendChild(tempInp);

        grid.appendChild(nameF);
        grid.appendChild(modF);
        grid.appendChild(effF);
        grid.appendChild(tempF);
        card.appendChild(grid);

        const sysF = doc.createElement('div');
        sysF.className = 'ag-eval-field';
        const sysLbl = doc.createElement('label');
        sysLbl.textContent = copy.systemOverrideLabel;
        const sysTa = doc.createElement('textarea');
        sysTa.className = 'ag-eval-textarea';
        sysTa.placeholder = copy.systemOverridePlaceholder;
        sysTa.value = variant.systemInstructionOverride;
        sysTa.addEventListener('input', () => {
          variant.systemInstructionOverride = sysTa.value;
        });
        sysF.appendChild(sysLbl);
        sysF.appendChild(sysTa);
        card.appendChild(sysF);

        if (state.variants.length > 1) {
          const rmRow = doc.createElement('div');
          rmRow.style.display = 'flex';
          rmRow.style.justifyContent = 'flex-end';
          const rmBtn = doc.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'ag-eval-btn ag-eval-btn-danger ag-eval-btn-sm';
          rmBtn.textContent = copy.removeVariant;
          rmBtn.addEventListener('click', () => {
            state.variants.splice(idx, 1);
            renderStudio();
          });
          rmRow.appendChild(rmBtn);
          card.appendChild(rmRow);
        }

        pane.appendChild(card);
      });

      const controlsBar = doc.createElement('div');
      controlsBar.className = 'ag-eval-row';
      controlsBar.style.justifyContent = 'space-between';

      const leftOpts = doc.createElement('div');
      leftOpts.className = 'ag-eval-row';

      const concLbl = doc.createElement('label');
      concLbl.className = 'ag-eval-row';
      concLbl.style.fontSize = '12px';
      const concTxt = doc.createElement('span');
      concTxt.textContent = copy.concurrencyLabel;
      const concSel = doc.createElement('select');
      concSel.className = 'ag-eval-select';
      concSel.style.width = '68px';
      concSel.setAttribute('data-ag-eval-concurrency', 'true');
      for (const n of [1, 2, 3, 4]) {
        const opt = doc.createElement('option');
        opt.value = String(n);
        opt.textContent = String(n);
        if (n === state.concurrency) opt.selected = true;
        concSel.appendChild(opt);
      }
      concSel.addEventListener('change', () => {
        state.concurrency = Number(concSel.value) || 2;
      });
      concLbl.appendChild(concTxt);
      concLbl.appendChild(concSel);

      const redactLbl = doc.createElement('label');
      redactLbl.className = 'ag-eval-row';
      redactLbl.style.fontSize = '12px';
      const redactCb = doc.createElement('input');
      redactCb.type = 'checkbox';
      redactCb.checked = state.redactSecrets;
      redactCb.setAttribute('data-ag-eval-redact', 'true');
      redactCb.addEventListener('change', () => {
        state.redactSecrets = redactCb.checked;
      });
      const redactTxt = doc.createElement('span');
      redactTxt.textContent = copy.redactLabel;
      redactLbl.appendChild(redactCb);
      redactLbl.appendChild(redactTxt);

      leftOpts.appendChild(concLbl);
      leftOpts.appendChild(redactLbl);

      const startBtn = doc.createElement('button');
      startBtn.type = 'button';
      startBtn.className = 'ag-eval-btn ag-eval-btn-primary';
      startBtn.setAttribute('data-ag-eval-start-run', 'true');
      startBtn.disabled =
        state.startingRun || state.items.length === 0 || state.models.length === 0;
      startBtn.textContent = state.startingRun ? copy.startingRun : copy.startRun;
      startBtn.addEventListener('click', async () => {
        state.errorText = '';
        const cleanVariants = state.variants.map((v) => ({
          name: v.name.trim(),
          modelRef: v.modelRef || state.models[0]?.slug || '',
          effort: v.effort || '',
          temperature: v.temperature !== '' ? Number(v.temperature) : undefined,
          systemInstructionOverride: v.systemInstructionOverride || ''
        }));
        if (cleanVariants.some((v) => !v.modelRef)) {
          state.errorText = copy.errorNoModelSelected;
          renderStudio();
          return;
        }
        state.startingRun = true;
        renderStudio();
        try {
          const res = await invoke({
            action: 'start_run',
            datasetId: state.selectedDatasetId,
            variants: cleanVariants,
            concurrency: state.concurrency,
            redactSecrets: state.redactSecrets
          });
          if (res && res.ok) {
            const started = Array.isArray(res.runs) ? res.runs : [];
            for (const sr of started) {
              const rid = sr?.run?.runId || sr?.runId;
              if (rid) {
                state.activeRunsById[rid] = sr.run || {
                  runId: rid,
                  datasetId: state.selectedDatasetId,
                  status: 'running',
                  totalItems: state.items.length,
                  completedItems: 0,
                  failedItems: 0,
                  cancelledItems: 0
                };
              }
            }
            ensureHttpEventPolling();
            await refreshSelectedDataset();
          } else {
            state.errorText = String(res?.error || 'start_run_failed');
          }
        } finally {
          state.startingRun = false;
          renderStudio();
        }
      });

      controlsBar.appendChild(leftOpts);
      controlsBar.appendChild(startBtn);
      pane.appendChild(controlsBar);

      if (state.errorText) {
        const err = doc.createElement('div');
        err.className = 'ag-eval-notice';
        err.style.color = 'var(--ag-ev-bad)';
        err.textContent = state.errorText;
        pane.appendChild(err);
      }
    }

    function renderCompareTab(pane, copy) {
      if (!state.runs.length) {
        const empty = doc.createElement('div');
        empty.className = 'ag-eval-notice';
        empty.textContent = copy.emptyRuns;
        pane.appendChild(empty);
        return;
      }

      const hint = doc.createElement('div');
      hint.className = 'ag-eval-meta';
      hint.textContent = copy.compareSelectHint;
      pane.appendChild(hint);

      const pickerRow = doc.createElement('div');
      pickerRow.className = 'ag-eval-row';
      for (const run of state.runs) {
        const chip = doc.createElement('label');
        chip.className = 'ag-eval-btn ag-eval-row';
        chip.style.gap = '6px';
        const cb = doc.createElement('input');
        cb.type = 'checkbox';
        cb.checked = state.selectedCompareRunIds.includes(run.runId);
        cb.setAttribute('data-ag-eval-compare-pick', run.runId);
        cb.addEventListener('change', async () => {
          if (cb.checked) {
            if (!state.selectedCompareRunIds.includes(run.runId)) {
              state.selectedCompareRunIds.push(run.runId);
            }
          } else {
            state.selectedCompareRunIds = state.selectedCompareRunIds.filter(
              (id) => id !== run.runId
            );
          }
          await refreshCompareData();
          renderStudio();
        });
        const lbl = doc.createElement('span');
        lbl.textContent = run.name || run.modelLabel || run.runId;
        chip.appendChild(cb);
        chip.appendChild(lbl);
        chip.appendChild(statusBadge(copy, run.status));
        const delRunBtn = doc.createElement('button');
        delRunBtn.type = 'button';
        delRunBtn.className = 'ag-eval-btn ag-eval-btn-danger ag-eval-btn-sm';
        delRunBtn.textContent = copy.deleteRun;
        delRunBtn.addEventListener('click', async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          await invoke({ action: 'delete_run', runId: run.runId });
          state.selectedCompareRunIds = state.selectedCompareRunIds.filter(
            (id) => id !== run.runId
          );
          await refreshSelectedDataset();
        });
        chip.appendChild(delRunBtn);
        pickerRow.appendChild(chip);
      }
      pane.appendChild(pickerRow);

      const cmp = state.compareData;
      if (!cmp || !Array.isArray(cmp.runs) || !cmp.runs.length) return;

      const aggHeading = doc.createElement('strong');
      aggHeading.style.fontSize = '12.5px';
      aggHeading.textContent = copy.aggTitle;
      pane.appendChild(aggHeading);

      const aggWrap = doc.createElement('div');
      aggWrap.className = 'ag-eval-table-wrap';
      aggWrap.setAttribute('data-ag-eval-aggregate-table', 'true');
      const aggTable = doc.createElement('table');
      aggTable.className = 'ag-eval-table';
      const aggHead = doc.createElement('thead');
      const aggHr = doc.createElement('tr');
      for (const h of [
        copy.colRun,
        copy.colModel,
        copy.colStatus,
        copy.colProgress,
        copy.colAvgLatency,
        copy.colAvgTtft,
        copy.colTokens,
        copy.colCost
      ]) {
        const th = doc.createElement('th');
        th.textContent = h;
        aggHr.appendChild(th);
      }
      aggHead.appendChild(aggHr);
      aggTable.appendChild(aggHead);

      const aggBody = doc.createElement('tbody');
      for (const r of cmp.runs) {
        const tr = doc.createElement('tr');
        const cells = [
          r.name || r.runId,
          r.modelLabel || r.modelRef || '—',
          null,
          `${r.completedItems}/${r.totalItems}`,
          fmtMs(r.avgDurationMs),
          fmtMs(r.avgTtftMs),
          `${fmtTok(r.totalTokens)} (${fmtTok(r.totalInputTokens)} / ${fmtTok(r.totalOutputTokens)})`,
          fmtUsd(r.totalCostUsd)
        ];
        cells.forEach((val, i) => {
          const td = doc.createElement('td');
          if (i === 2) td.appendChild(statusBadge(copy, r.status));
          else td.textContent = String(val);
          tr.appendChild(td);
        });
        aggBody.appendChild(tr);
      }
      aggTable.appendChild(aggBody);
      aggWrap.appendChild(aggTable);
      pane.appendChild(aggWrap);

      const sbsHeading = doc.createElement('strong');
      sbsHeading.style.fontSize = '12.5px';
      sbsHeading.textContent = copy.sideBySideTitle;
      pane.appendChild(sbsHeading);

      const sbsWrap = doc.createElement('div');
      sbsWrap.className = 'ag-eval-table-wrap';
      sbsWrap.setAttribute('data-ag-eval-comparison-table', 'true');
      const sbsTable = doc.createElement('table');
      sbsTable.className = 'ag-eval-table';
      const sbsHead = doc.createElement('thead');
      const sbsHr = doc.createElement('tr');
      const itemTh = doc.createElement('th');
      itemTh.textContent = copy.colItem;
      itemTh.style.minWidth = '210px';
      sbsHr.appendChild(itemTh);
      for (const r of cmp.runs) {
        const th = doc.createElement('th');
        th.style.minWidth = '260px';
        th.textContent = `${r.name || r.runId} (${r.modelLabel || r.modelRef})`;
        sbsHr.appendChild(th);
      }
      sbsHead.appendChild(sbsHr);
      sbsTable.appendChild(sbsHead);

      const sbsBody = doc.createElement('tbody');
      for (const row of cmp.rows || []) {
        const tr = doc.createElement('tr');
        const itemTd = doc.createElement('td');
        const itemTitle = doc.createElement('div');
        itemTitle.style.fontWeight = '600';
        itemTitle.style.marginBottom = '4px';
        itemTitle.textContent = row.item?.label || row.item?.itemId || '';
        itemTd.appendChild(itemTitle);
        const firstMsg = row.item?.messages?.[0]?.text || '';
        if (firstMsg) {
          const pre = doc.createElement('pre');
          pre.className = 'ag-eval-pre';
          pre.textContent = firstMsg.slice(0, 320);
          itemTd.appendChild(pre);
        }
        if (row.item?.expectedOutput) {
          const expMeta = doc.createElement('div');
          expMeta.className = 'ag-eval-meta';
          expMeta.style.marginTop = '6px';
          expMeta.textContent = `${copy.expectedLabel}: ${row.item.expectedOutput.slice(0, 180)}`;
          itemTd.appendChild(expMeta);
        }
        tr.appendChild(itemTd);

        for (const r of cmp.runs) {
          const td = doc.createElement('td');
          const res = row.resultsByRunId?.[r.runId] || null;
          if (!res) {
            const m = doc.createElement('span');
            m.className = 'ag-eval-meta';
            m.textContent = copy.noResultYet;
            td.appendChild(m);
          } else if (res.status === 'completed') {
            const pre = doc.createElement('pre');
            pre.className = 'ag-eval-pre';
            pre.textContent = res.outputText || '—';
            td.appendChild(pre);
            if (Array.isArray(res.toolCalls) && res.toolCalls.length > 0) {
              const tcBadge = doc.createElement('div');
              tcBadge.className = 'ag-eval-meta';
              tcBadge.style.marginTop = '4px';
              tcBadge.textContent = `${fmtTpl(copy.toolCallsBadge, { n: res.toolCalls.length })}: ${res.toolCalls.map((t) => t.name).join(', ')}`;
              td.appendChild(tcBadge);
            }
            const meta = doc.createElement('div');
            meta.className = 'ag-eval-meta';
            meta.style.marginTop = '4px';
            meta.textContent = `${fmtMs(res.durationMs)} · TTFT ${fmtMs(res.ttftMs)} · ${fmtTok(res.totalTokens)} tok · ${fmtUsd(res.costUsd)}`;
            td.appendChild(meta);
          } else {
            td.appendChild(statusBadge(copy, res.status));
            if (res.errorSummary) {
              const errDiv = doc.createElement('div');
              errDiv.className = 'ag-eval-meta';
              errDiv.style.color = 'var(--ag-ev-bad)';
              errDiv.style.marginTop = '4px';
              errDiv.textContent = res.errorSummary;
              td.appendChild(errDiv);
            }
          }
          tr.appendChild(td);
        }
        sbsBody.appendChild(tr);
      }
      sbsTable.appendChild(sbsBody);
      sbsWrap.appendChild(sbsTable);
      pane.appendChild(sbsWrap);
    }

    function renderStudio() {
      const copy = resolveEvalCopy(state.lang);
      studioBackdrop.setAttribute('data-ag-eval-theme', state.theme);
      studioBackdrop.replaceChildren();

      const shell = doc.createElement('div');
      shell.className = 'ag-eval-shell';
      shell.setAttribute('role', 'dialog');
      shell.setAttribute('aria-modal', 'true');

      const header = doc.createElement('div');
      header.className = 'ag-eval-header';
      const title = doc.createElement('span');
      title.className = 'ag-eval-title';
      title.textContent = copy.studioTitle;
      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'ag-eval-btn ag-eval-btn-sm';
      closeBtn.setAttribute('data-ag-eval-close', 'true');
      closeBtn.textContent = copy.close;
      closeBtn.addEventListener('click', () => closeStudio());
      header.appendChild(title);
      header.appendChild(closeBtn);
      shell.appendChild(header);

      const main = doc.createElement('div');
      main.className = 'ag-eval-main';

      const sidebar = doc.createElement('div');
      sidebar.className = 'ag-eval-sidebar';

      const dsHeaderSec = doc.createElement('div');
      dsHeaderSec.className = 'ag-eval-side-sec';
      const dsHeaderRow = doc.createElement('div');
      dsHeaderRow.className = 'ag-eval-row';
      dsHeaderRow.style.justifyContent = 'space-between';
      const dsLbl = doc.createElement('strong');
      dsLbl.style.fontSize = '12px';
      dsLbl.textContent = copy.datasetsHeader;
      const newDsBtn = doc.createElement('button');
      newDsBtn.type = 'button';
      newDsBtn.className = 'ag-eval-btn ag-eval-btn-sm';
      newDsBtn.setAttribute('data-ag-eval-new-dataset', 'true');
      newDsBtn.textContent = copy.newDataset;
      newDsBtn.addEventListener('click', () => {
        state.creatingDataset = !state.creatingDataset;
        renderStudio();
      });
      dsHeaderRow.appendChild(dsLbl);
      dsHeaderRow.appendChild(newDsBtn);
      dsHeaderSec.appendChild(dsHeaderRow);

      if (state.creatingDataset) {
        const nameInp = doc.createElement('input');
        nameInp.type = 'text';
        nameInp.className = 'ag-eval-input';
        nameInp.setAttribute('data-ag-eval-new-dataset-name', 'true');
        nameInp.placeholder = copy.datasetNamePlaceholder;
        nameInp.value = state.newDatasetName;
        nameInp.addEventListener('input', () => {
          state.newDatasetName = nameInp.value;
        });
        const descInp = doc.createElement('input');
        descInp.type = 'text';
        descInp.className = 'ag-eval-input';
        descInp.placeholder = copy.datasetDescPlaceholder;
        descInp.value = state.newDatasetDesc;
        descInp.addEventListener('input', () => {
          state.newDatasetDesc = descInp.value;
        });
        const btnRow = doc.createElement('div');
        btnRow.className = 'ag-eval-row';
        const createBtn = doc.createElement('button');
        createBtn.type = 'button';
        createBtn.className = 'ag-eval-btn ag-eval-btn-primary ag-eval-btn-sm';
        createBtn.setAttribute('data-ag-eval-create-dataset-submit', 'true');
        createBtn.textContent = copy.create;
        createBtn.addEventListener('click', async () => {
          const nm = state.newDatasetName.trim();
          if (!nm) return;
          const res = await invoke({
            action: 'create_dataset',
            name: nm,
            description: state.newDatasetDesc.trim()
          });
          if (res && res.ok && res.dataset) {
            state.creatingDataset = false;
            state.newDatasetName = '';
            state.newDatasetDesc = '';
            state.selectedDatasetId = res.dataset.datasetId;
            await refreshDatasets();
            await refreshSelectedDataset();
          }
        });
        const cancelBtn = doc.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'ag-eval-btn ag-eval-btn-sm';
        cancelBtn.textContent = copy.cancel;
        cancelBtn.addEventListener('click', () => {
          state.creatingDataset = false;
          renderStudio();
        });
        btnRow.appendChild(createBtn);
        btnRow.appendChild(cancelBtn);
        dsHeaderSec.appendChild(nameInp);
        dsHeaderSec.appendChild(descInp);
        dsHeaderSec.appendChild(btnRow);
      }
      sidebar.appendChild(dsHeaderSec);

      const dsList = doc.createElement('div');
      dsList.className = 'ag-eval-side-list';
      dsList.style.maxHeight = '42%';
      if (!state.datasets.length) {
        const empty = doc.createElement('div');
        empty.className = 'ag-eval-notice';
        empty.textContent = copy.emptyDatasets;
        dsList.appendChild(empty);
      } else {
        for (const ds of state.datasets) {
          const card = doc.createElement('div');
          card.className =
            'ag-eval-ds-card' + (ds.datasetId === state.selectedDatasetId ? ' is-active' : '');
          card.setAttribute('data-ag-eval-dataset-id', ds.datasetId);
          card.addEventListener('click', async () => {
            state.selectedDatasetId = ds.datasetId;
            state.selectedCompareRunIds = [];
            await refreshSelectedDataset();
          });
          const top = doc.createElement('div');
          top.className = 'ag-eval-ds-card-top';
          const nm = doc.createElement('span');
          nm.className = 'ag-eval-ds-name';
          nm.textContent = ds.name;
          const delBtn = doc.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'ag-eval-btn ag-eval-btn-danger ag-eval-btn-sm';
          delBtn.textContent = copy.deleteDataset;
          delBtn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            await invoke({ action: 'delete_dataset', datasetId: ds.datasetId });
            await refreshDatasets();
            await refreshSelectedDataset();
          });
          top.appendChild(nm);
          top.appendChild(delBtn);
          const meta = doc.createElement('div');
          meta.className = 'ag-eval-meta';
          meta.textContent = `${fmtTpl(copy.itemsCount, { n: ds.itemCount })} · ${fmtTpl(copy.runsCount, { n: ds.runCount })}`;
          card.appendChild(top);
          card.appendChild(meta);
          dsList.appendChild(card);
        }
      }
      sidebar.appendChild(dsList);

      const itemsHeaderSec = doc.createElement('div');
      itemsHeaderSec.className = 'ag-eval-side-sec';
      itemsHeaderSec.style.borderTop = '1px solid var(--ag-ev-border)';
      const itemsLbl = doc.createElement('strong');
      itemsLbl.style.fontSize = '12px';
      itemsLbl.textContent = fmtTpl(copy.itemsHeader, { n: state.items.length });
      itemsHeaderSec.appendChild(itemsLbl);
      sidebar.appendChild(itemsHeaderSec);

      const itemsList = doc.createElement('div');
      itemsList.className = 'ag-eval-side-list';
      if (!state.items.length) {
        const empty = doc.createElement('div');
        empty.className = 'ag-eval-notice';
        empty.textContent = copy.emptyItems;
        itemsList.appendChild(empty);
      } else {
        for (const item of state.items) {
          const ic = doc.createElement('div');
          ic.className = 'ag-eval-item-card';
          ic.setAttribute('data-ag-eval-item-id', item.itemId);
          const top = doc.createElement('div');
          top.className = 'ag-eval-ds-card-top';
          const lbl = doc.createElement('span');
          lbl.className = 'ag-eval-ds-name';
          lbl.textContent = item.label || item.itemId;
          const delItemBtn = doc.createElement('button');
          delItemBtn.type = 'button';
          delItemBtn.className = 'ag-eval-btn ag-eval-btn-danger ag-eval-btn-sm';
          delItemBtn.textContent = copy.deleteItem;
          delItemBtn.addEventListener('click', async () => {
            await invoke({ action: 'delete_item', itemId: item.itemId });
            await refreshDatasets();
            await refreshSelectedDataset();
          });
          top.appendChild(lbl);
          top.appendChild(delItemBtn);
          ic.appendChild(top);
          if (item.sourceModel || item.sourceCallKey) {
            const src = doc.createElement('div');
            src.className = 'ag-eval-meta';
            src.textContent = `${copy.sourceLabel}: ${item.sourceModel || item.sourceCallKey}`;
            ic.appendChild(src);
          }
          if (item.expectedOutput) {
            const exp = doc.createElement('div');
            exp.className = 'ag-eval-meta';
            exp.textContent = `${copy.expectedLabel}: ${item.expectedOutput.slice(0, 72)}`;
            ic.appendChild(exp);
          }
          itemsList.appendChild(ic);
        }
      }
      sidebar.appendChild(itemsList);
      main.appendChild(sidebar);

      const content = doc.createElement('div');
      content.className = 'ag-eval-content';

      const tabs = doc.createElement('div');
      tabs.className = 'ag-eval-tabs';
      const runTabBtn = doc.createElement('button');
      runTabBtn.type = 'button';
      runTabBtn.className = 'ag-eval-tab' + (state.activeTab === 'run' ? ' is-active' : '');
      runTabBtn.setAttribute('data-ag-eval-tab', 'run');
      runTabBtn.textContent = copy.tabRun;
      runTabBtn.addEventListener('click', () => {
        state.activeTab = 'run';
        renderStudio();
      });
      const cmpTabBtn = doc.createElement('button');
      cmpTabBtn.type = 'button';
      cmpTabBtn.className = 'ag-eval-tab' + (state.activeTab === 'compare' ? ' is-active' : '');
      cmpTabBtn.setAttribute('data-ag-eval-tab', 'compare');
      cmpTabBtn.textContent = fmtTpl(copy.tabCompare, { n: state.runs.length });
      cmpTabBtn.addEventListener('click', async () => {
        state.activeTab = 'compare';
        await refreshCompareData();
        renderStudio();
      });
      tabs.appendChild(runTabBtn);
      tabs.appendChild(cmpTabBtn);
      content.appendChild(tabs);

      const pane = doc.createElement('div');
      pane.className = 'ag-eval-pane';
      if (state.activeTab === 'compare') {
        renderCompareTab(pane, copy);
      } else {
        renderRunTab(pane, copy);
      }
      content.appendChild(pane);
      main.appendChild(content);

      shell.appendChild(main);
      studioBackdrop.appendChild(shell);
    }

    function renderAddModal() {
      const copy = resolveEvalCopy(state.lang);
      addBackdrop.setAttribute('data-ag-eval-theme', state.theme);
      addBackdrop.replaceChildren();
      const draft = state.addDraft;
      if (!draft) return;

      const modal = doc.createElement('div');
      modal.className = 'ag-eval-modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');

      const header = doc.createElement('div');
      header.className = 'ag-eval-header';
      const title = doc.createElement('span');
      title.className = 'ag-eval-title';
      title.textContent = copy.addModalTitle;
      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'ag-eval-btn ag-eval-btn-sm';
      closeBtn.textContent = copy.close;
      closeBtn.addEventListener('click', () => closeAddModal());
      header.appendChild(title);
      header.appendChild(closeBtn);
      modal.appendChild(header);

      const body = doc.createElement('div');
      body.className = 'ag-eval-modal-body';

      const dsField = doc.createElement('div');
      dsField.className = 'ag-eval-field';
      const dsLbl = doc.createElement('label');
      dsLbl.textContent = copy.pickDatasetLabel;
      const dsSel = doc.createElement('select');
      dsSel.className = 'ag-eval-select';
      dsSel.setAttribute('data-ag-eval-add-dataset-select', 'true');
      for (const ds of state.datasets) {
        const opt = doc.createElement('option');
        opt.value = ds.datasetId;
        opt.textContent = `${ds.name} (${fmtTpl(copy.itemsCount, { n: ds.itemCount })})`;
        if (ds.datasetId === draft.datasetId) opt.selected = true;
        dsSel.appendChild(opt);
      }
      const newOpt = doc.createElement('option');
      newOpt.value = '__new__';
      newOpt.textContent = copy.newDatasetOption;
      if (draft.datasetId === '__new__') newOpt.selected = true;
      dsSel.appendChild(newOpt);
      dsSel.addEventListener('change', () => {
        draft.datasetId = dsSel.value;
        renderAddModal();
      });
      dsField.appendChild(dsLbl);
      dsField.appendChild(dsSel);
      body.appendChild(dsField);

      if (draft.datasetId === '__new__') {
        const newNameInp = doc.createElement('input');
        newNameInp.type = 'text';
        newNameInp.className = 'ag-eval-input';
        newNameInp.setAttribute('data-ag-eval-add-new-name', 'true');
        newNameInp.placeholder = copy.newDatasetInlinePlaceholder;
        newNameInp.value = draft.newDatasetName || '';
        newNameInp.addEventListener('input', () => {
          draft.newDatasetName = newNameInp.value;
        });
        body.appendChild(newNameInp);
      }

      const lblField = doc.createElement('div');
      lblField.className = 'ag-eval-field';
      const lblTag = doc.createElement('label');
      lblTag.textContent = copy.itemLabelField;
      const lblInp = doc.createElement('input');
      lblInp.type = 'text';
      lblInp.className = 'ag-eval-input';
      lblInp.placeholder = copy.itemLabelPlaceholder;
      lblInp.value = draft.label || '';
      lblInp.addEventListener('input', () => {
        draft.label = lblInp.value;
      });
      lblField.appendChild(lblTag);
      lblField.appendChild(lblInp);
      body.appendChild(lblField);

      const expField = doc.createElement('div');
      expField.className = 'ag-eval-field';
      const expLbl = doc.createElement('label');
      expLbl.textContent = copy.expectedLabel;
      const expTa = doc.createElement('textarea');
      expTa.className = 'ag-eval-textarea';
      expTa.setAttribute('data-ag-eval-add-expected', 'true');
      expTa.placeholder = copy.expectedPlaceholder;
      expTa.value = draft.expectedOutput || '';
      expTa.addEventListener('input', () => {
        draft.expectedOutput = expTa.value;
      });
      expField.appendChild(expLbl);
      expField.appendChild(expTa);
      body.appendChild(expField);

      const noteField = doc.createElement('div');
      noteField.className = 'ag-eval-field';
      const noteLbl = doc.createElement('label');
      noteLbl.textContent = copy.noteLabel;
      const noteInp = doc.createElement('input');
      noteInp.type = 'text';
      noteInp.className = 'ag-eval-input';
      noteInp.setAttribute('data-ag-eval-add-note', 'true');
      noteInp.placeholder = copy.notePlaceholder;
      noteInp.value = draft.note || '';
      noteInp.addEventListener('input', () => {
        draft.note = noteInp.value;
      });
      noteField.appendChild(noteLbl);
      noteField.appendChild(noteInp);
      body.appendChild(noteField);

      const redactLbl = doc.createElement('label');
      redactLbl.className = 'ag-eval-row';
      redactLbl.style.fontSize = '12px';
      const redactCb = doc.createElement('input');
      redactCb.type = 'checkbox';
      redactCb.checked = draft.redactSecrets !== false;
      redactCb.addEventListener('change', () => {
        draft.redactSecrets = redactCb.checked;
      });
      const redactTxt = doc.createElement('span');
      redactTxt.textContent = copy.redactLabel;
      redactLbl.appendChild(redactCb);
      redactLbl.appendChild(redactTxt);
      body.appendChild(redactLbl);

      if (state.addStatusText) {
        const st = doc.createElement('div');
        st.className = 'ag-eval-notice';
        st.textContent = state.addStatusText;
        body.appendChild(st);
      }

      modal.appendChild(body);

      const footer = doc.createElement('div');
      footer.className = 'ag-eval-modal-footer';
      const openBtn = doc.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'ag-eval-btn ag-eval-btn-sm';
      openBtn.textContent = copy.openStudioBtn;
      openBtn.addEventListener('click', () => {
        closeAddModal();
        void openStudio({ datasetId: draft.savedDatasetId || state.selectedDatasetId });
      });

      const rightBtns = doc.createElement('div');
      rightBtns.className = 'ag-eval-row';
      const saveBtn = doc.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'ag-eval-btn ag-eval-btn-primary';
      saveBtn.setAttribute('data-ag-eval-add-save', 'true');
      saveBtn.disabled = state.addSaving;
      saveBtn.textContent = state.addSaving ? copy.savingItem : copy.saveItem;
      saveBtn.addEventListener('click', async () => {
        state.addSaving = true;
        state.addStatusText = '';
        renderAddModal();
        try {
          let targetDatasetId = draft.datasetId;
          if (targetDatasetId === '__new__') {
            const nm = String(draft.newDatasetName || '').trim();
            if (!nm) {
              state.addStatusText = copy.errorDatasetNameRequired;
              return;
            }
            const created = await invoke({ action: 'create_dataset', name: nm });
            if (!created || !created.ok || !created.dataset) {
              state.addStatusText = String(created?.error || 'create_dataset_failed');
              return;
            }
            targetDatasetId = created.dataset.datasetId;
          }
          const saved = await invoke({
            action: 'add_item_from_request',
            datasetId: targetDatasetId,
            label: draft.label || '',
            sourceCallKey: draft.sourceCallKey || '',
            sourceCascadeId: draft.sourceCascadeId || '',
            sourceStepIndex: draft.sourceStepIndex,
            sourceModel: draft.sourceModel || '',
            systemInstruction: draft.systemInstruction || '',
            messages: draft.messages || [],
            tools: draft.tools || [],
            baseline: draft.baseline || {},
            expectedOutput: draft.expectedOutput || '',
            note: draft.note || '',
            redactSecrets: draft.redactSecrets !== false
          });
          if (saved && saved.ok) {
            draft.savedDatasetId = targetDatasetId;
            state.selectedDatasetId = targetDatasetId;
            state.addStatusText = copy.savedSuccess;
            await refreshDatasets();
          } else {
            state.addStatusText = String(saved?.error || 'save_item_failed');
          }
        } finally {
          state.addSaving = false;
          renderAddModal();
        }
      });
      rightBtns.appendChild(saveBtn);
      footer.appendChild(openBtn);
      footer.appendChild(rightBtns);
      modal.appendChild(footer);

      addBackdrop.appendChild(modal);
    }

    async function openStudio(openOpts = {}) {
      state.studioOpen = true;
      state.lang = openOpts.lang || state.lang;
      state.theme = openOpts.theme || state.theme;
      if (openOpts.datasetId) state.selectedDatasetId = openOpts.datasetId;
      if (openOpts.tab === 'compare' || openOpts.tab === 'run') state.activeTab = openOpts.tab;
      studioBackdrop.hidden = false;
      renderStudio();
      await Promise.all([refreshDatasets(), refreshModels()]);
      await refreshSelectedDataset();
    }

    function closeStudio() {
      state.studioOpen = false;
      studioBackdrop.hidden = true;
    }

    async function openAddToDatasetModal(openOpts = {}) {
      state.addModalOpen = true;
      state.lang = openOpts.lang || state.lang;
      state.theme = openOpts.theme || state.theme;
      state.addStatusText = '';
      await refreshDatasets();
      const defaultDsId = state.datasets[0]?.datasetId || '__new__';
      state.addDraft = {
        datasetId: openOpts.datasetId || defaultDsId,
        newDatasetName: '',
        label: openOpts.label || '',
        sourceCallKey: openOpts.sourceCallKey || '',
        sourceCascadeId: openOpts.sourceCascadeId || '',
        sourceStepIndex: openOpts.sourceStepIndex ?? null,
        sourceModel: openOpts.sourceModel || '',
        systemInstruction: openOpts.systemInstruction || '',
        messages: Array.isArray(openOpts.messages) ? openOpts.messages : [],
        tools: Array.isArray(openOpts.tools) ? openOpts.tools : [],
        baseline: openOpts.baseline || {},
        expectedOutput: openOpts.expectedOutput || '',
        note: openOpts.note || '',
        redactSecrets: openOpts.redactSecrets !== false
      };
      addBackdrop.hidden = false;
      renderAddModal();
    }

    function closeAddModal() {
      state.addModalOpen = false;
      addBackdrop.hidden = true;
    }

    studioBackdrop.addEventListener('click', (ev) => {
      if (ev.target === studioBackdrop) closeStudio();
    });
    addBackdrop.addEventListener('click', (ev) => {
      if (ev.target === addBackdrop) closeAddModal();
    });

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        if (state.addModalOpen) {
          ev.preventDefault();
          closeAddModal();
        } else if (state.studioOpen) {
          ev.preventDefault();
          closeStudio();
        }
      }
    };
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('keydown', onKeyDown);
    }

    function dispose() {
      state.disposed = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (typeof unsubscribeEvalEvents === 'function') {
        try {
          unsubscribeEvalEvents();
        } catch {}
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('keydown', onKeyDown);
      }
      studioBackdrop.remove();
      addBackdrop.remove();
    }

    return {
      openStudio,
      closeStudio,
      openAddToDatasetModal,
      closeAddModal,
      applyEvalEvent,
      dispose,
      getState: () => ({ ...state }),
      elements: { studioBackdrop, addBackdrop }
    };
  }

  const api = {
    EVAL_EXPERIMENTS_I18N,
    buildEvalStudioCss,
    createEvalExperimentsUI
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (globalObj) {
    globalObj.AGEvalExperimentsUI = api;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
