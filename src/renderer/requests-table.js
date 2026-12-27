'use strict';
(function (rootScope) {
  const MAX_RECORDS = 300;
  const PAGE_STEP = 100;
  const SQLITE_PAGE_SIZE = 50;
  const FILTER_DEBOUNCE_MS = 200;
  const TOAST_TTL_MS = 3000;
  const LARGE_LIST_ROW_THRESHOLD = 150;
  const VIRTUAL_ROW_HEIGHT = 42;
  const VIRTUAL_OVERSCAN = 10;

  const HIDDEN_COL_ORDER = Object.freeze(['account', 'session', 'output', 'cost']);
  const EXTENDED_SORT_OPTIONS = Object.freeze([
    'time_desc',
    'time_asc',
    'tokens_desc',
    'cost_desc',
    'duration_desc',
    'speed_desc',
    'cache_hit_asc'
  ]);

  function computeResponsiveHiddenCols(widthPx) {
    const w = Number(widthPx);
    if (!Number.isFinite(w) || w <= 0 || w >= 1100) return [];
    if (w >= 960) return ['account'];
    if (w >= 820) return ['account', 'session'];
    if (w >= 720) return ['account', 'session', 'output'];
    return ['account', 'session', 'output', 'cost'];
  }

  function maskAccountEmail(raw) {
    const str = String(raw || '').trim();
    if (!str) return '—';
    const atIdx = str.indexOf('@');
    const local = atIdx > 0 ? str.slice(0, atIdx) : str;
    if (local.length <= 3) return `${local[0] || '*'}***`;
    if (local.length <= 6) return `${local.slice(0, 2)}***${local.slice(-1)}`;
    return `${local.slice(0, 3)}***${local.slice(-3)}`;
  }

  function formatCompactTokens(val) {
    if (val == null || !Number.isFinite(Number(val))) return '—';
    const n = Math.max(0, Number(val));
    if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
    return String(Math.round(n));
  }

  function formatExactInt(val) {
    if (val == null || !Number.isFinite(Number(val))) return '—';
    return Math.round(Math.max(0, Number(val))).toLocaleString('en-US');
  }

  function formatUsd3(usd) {
    if (usd == null || !Number.isFinite(Number(usd))) return '—';
    const v = Math.max(0, Number(usd));
    return `$${v.toFixed(3)}`;
  }

  function formatUsdUnit(perMillion) {
    if (perMillion == null || !Number.isFinite(Number(perMillion))) return '—';
    const v = Math.max(0, Number(perMillion));
    return `$${Number(v.toFixed(4))}/M`;
  }

  const RT_FALLBACK_I18N = Object.freeze({
    'reqTable.filterAria': { 'zh-CN': '状态筛选', 'zh-TW': '狀態篩選', en: 'Status filter' },
    'reqTable.filterAll': { 'zh-CN': '全部', 'zh-TW': '全部', en: 'All' },
    'reqTable.filterSuccess': { 'zh-CN': '成功', 'zh-TW': '成功', en: 'Success' },
    'reqTable.filterError': { 'zh-CN': '异常', 'zh-TW': '異常', en: 'Error' },
    'reqTable.syncPrice': { 'zh-CN': '同步价格', 'zh-TW': '同步價格', en: 'Sync prices' },
    'reqTable.syncing': { 'zh-CN': '同步中…', 'zh-TW': '同步中…', en: 'Syncing…' },
    'reqTable.refresh': { 'zh-CN': '刷新', 'zh-TW': '重新整理', en: 'Refresh' },
    'reqTable.builtinTable': { 'zh-CN': '内置表', 'zh-TW': '內建表', en: 'Built-in table' },
    'reqTable.builtinPricing': { 'zh-CN': '内置参考定价', 'zh-TW': '內建參考定價', en: 'Built-in reference pricing' },
    'reqTable.statusStreaming': { 'zh-CN': '进行中', 'zh-TW': '進行中', en: 'Running' },
    'reqTable.statusPrefix': { 'zh-CN': '状态：{label}', 'zh-TW': '狀態：{label}', en: 'Status: {label}' },
    'reqTable.colTime': { 'zh-CN': '时间', 'zh-TW': '時間', en: 'Time' },
    'reqTable.colSession': { 'zh-CN': '会话', 'zh-TW': '工作階段', en: 'Session' },
    'reqTable.colModel': { 'zh-CN': '模型', 'zh-TW': '模型', en: 'Model' },
    'reqTable.colAccount': { 'zh-CN': '账号', 'zh-TW': '帳號', en: 'Account' },
    'reqTable.colInput': { 'zh-CN': '输入', 'zh-TW': '輸入', en: 'Input' },
    'reqTable.colCacheHit': { 'zh-CN': '缓存命中', 'zh-TW': '快取命中', en: 'Cache hit' },
    'reqTable.colOutput': { 'zh-CN': '输出', 'zh-TW': '輸出', en: 'Output' },
    'reqTable.colCost': { 'zh-CN': '费用', 'zh-TW': '費用', en: 'Cost' },
    'reqTable.colDuration': { 'zh-CN': '耗时', 'zh-TW': '耗時', en: 'Duration' },
    'reqTable.emptyFiltered': { 'zh-CN': '当前筛选条件下暂无请求记录', 'zh-TW': '目前篩選條件下暫無請求記錄', en: 'No requests match the current filter' },
    'reqTable.summaryCount': { 'zh-CN': '{n} 条请求', 'zh-TW': '{n} 條請求', en: '{n} requests' },
    'reqTable.summaryTotalTok': { 'zh-CN': '总 Token {val}', 'zh-TW': '總 Token {val}', en: 'Total tokens {val}' },
    'reqTable.summaryAvgHit': { 'zh-CN': '平均缓存命中 {val}', 'zh-TW': '平均快取命中 {val}', en: 'Avg cache hit {val}' },
    'reqTable.summaryTotalCost': { 'zh-CN': '总费用 {val}', 'zh-TW': '總費用 {val}', en: 'Total cost {val}' },
    'reqTable.summaryCacheSaved': { 'zh-CN': '缓存节省 {val}', 'zh-TW': '快取節省 {val}', en: 'Cache saved {val}' },
    'reqTable.secInfo': { 'zh-CN': '请求信息', 'zh-TW': '請求資訊', en: 'Request info' },
    'reqTable.secTokens': { 'zh-CN': 'Token 明细', 'zh-TW': 'Token 明細', en: 'Token breakdown' },
    'reqTable.secTiming': { 'zh-CN': '耗时与速度', 'zh-TW': '耗時與速度', en: 'Timing & speed' },
    'reqTable.secCost': { 'zh-CN': '费用明细', 'zh-TW': '費用明細', en: 'Cost breakdown' },
    'reqTable.copy': { 'zh-CN': '复制', 'zh-TW': '複製', en: 'Copy' },
    'reqTable.copied': { 'zh-CN': '已复制', 'zh-TW': '已複製', en: 'Copied' },
    'reqTable.fullTime': { 'zh-CN': '完整时间', 'zh-TW': '完整時間', en: 'Full timestamp' },
    'reqTable.source': { 'zh-CN': '来源', 'zh-TW': '來源', en: 'Source' },
    'reqTable.sourceDesktop': { 'zh-CN': '桌面端', 'zh-TW': '桌面端', en: 'Desktop' },
    'reqTable.newInput': { 'zh-CN': '新增输入', 'zh-TW': '新增輸入', en: 'New input' },
    'reqTable.cacheWrite': { 'zh-CN': '缓存写入', 'zh-TW': '快取寫入', en: 'Cache write' },
    'reqTable.thinking': { 'zh-CN': '思考', 'zh-TW': '思考', en: 'Thinking' },
    'reqTable.ttft': { 'zh-CN': '首字耗时', 'zh-TW': '首字耗時', en: 'TTFT' },
    'reqTable.streamDur': { 'zh-CN': '流式耗时', 'zh-TW': '串流耗時', en: 'Stream duration' },
    'reqTable.totalDur': { 'zh-CN': '总耗时', 'zh-TW': '總耗時', en: 'Total duration' },
    'reqTable.streamSpeed': { 'zh-CN': '流式速度', 'zh-TW': '串流速度', en: 'Stream speed' },
    'reqTable.e2eSpeed': { 'zh-CN': '端到端速度', 'zh-TW': '端到端速度', en: 'End-to-end speed' },
    'reqTable.priceSource': { 'zh-CN': '价格来源', 'zh-TW': '價格來源', en: 'Pricing source' },
    'reqTable.priceUpdated': { 'zh-CN': '价格更新', 'zh-TW': '價格更新', en: 'Pricing updated' },
    'reqTable.jumpSession': { 'zh-CN': '跳到这个会话', 'zh-TW': '跳到這個工作階段', en: 'Jump to session' },
    'reqTable.requestedDiff': { 'zh-CN': '请求 {model}', 'zh-TW': '請求 {model}', en: 'Requested {model}' },
    'reqTable.inSub': { 'zh-CN': '缓存 {cache} · 新增 {inp}', 'zh-TW': '快取 {cache} · 新增 {inp}', en: 'Cache {cache} · New {inp}' },
    'reqTable.durSub': { 'zh-CN': '首字 {ttft} · {speed}', 'zh-TW': '首字 {ttft} · {speed}', en: 'TTFT {ttft} · {speed}' },
    'reqTable.pagerEmpty': { 'zh-CN': '显示 0 / 共 0 条', 'zh-TW': '顯示 0 / 共 0 條', en: 'Showing 0 of 0' },
    'reqTable.pagerRange': { 'zh-CN': '显示 1-{shown} / 共 {total} 条', 'zh-TW': '顯示 1-{shown} / 共 {total} 條', en: 'Showing 1-{shown} of {total}' },
    'reqTable.pagerRangeCapped': { 'zh-CN': '显示 1-{shown} / 共 {total} 条（最多加载前 {cap} 条）', 'zh-TW': '顯示 1-{shown} / 共 {total} 條（最多載入前 {cap} 條）', en: 'Showing 1-{shown} of {total} (top {cap} rows loaded)' },
    'reqTable.pagerSqliteRange': { 'zh-CN': '显示 {from}–{to} / 共 {total} 条 SQLite 历史匹配记录', 'zh-TW': '顯示 {from}–{to} / 共 {total} 條 SQLite 歷史匹配記錄', en: 'Showing {from}–{to} of {total} matching records across SQLite history' },
    'reqTable.pagerPrev': { 'zh-CN': '上一页', 'zh-TW': '上一頁', en: 'Previous' },
    'reqTable.pagerNext': { 'zh-CN': '下一页', 'zh-TW': '下一頁', en: 'Next' },
    'reqTable.searchPlaceholder': { 'zh-CN': '搜索会话、模型或错误…', 'zh-TW': '搜尋工作階段、模型或錯誤…', en: 'Search session, model, or error...' },
    'reqTable.filtersBtn': { 'zh-CN': '筛选', 'zh-TW': '篩選', en: 'Filters' },
    'reqTable.filterModelAll': { 'zh-CN': '全部模型', 'zh-TW': '全部模型', en: 'All models' },
    'reqTable.filterDateAll': { 'zh-CN': '全部时间', 'zh-TW': '全部時間', en: 'All time' },
    'reqTable.filterDate24h': { 'zh-CN': '最近 24 小时', 'zh-TW': '最近 24 小時', en: 'Last 24 hours' },
    'reqTable.filterDate7d': { 'zh-CN': '最近 7 天', 'zh-TW': '最近 7 天', en: 'Last 7 days' },
    'reqTable.filterDate30d': { 'zh-CN': '最近 30 天', 'zh-TW': '最近 30 天', en: 'Last 30 days' },
    'reqTable.filterCostMin': { 'zh-CN': '费用 ≥', 'zh-TW': '費用 ≥', en: 'Cost ≥' },
    'reqTable.filterDurMin': { 'zh-CN': '耗时 ≥', 'zh-TW': '耗時 ≥', en: 'Duration ≥' },
    'reqTable.filterCacheMax': { 'zh-CN': '缓存 ≤', 'zh-TW': '快取 ≤', en: 'Cache ≤' },
    'reqTable.clearAllFilters': { 'zh-CN': '清空全部', 'zh-TW': '清除全部', en: 'Clear all' },
    'reqTable.chipSearch': { 'zh-CN': '搜索: {val}', 'zh-TW': '搜尋: {val}', en: 'Search: {val}' },
    'reqTable.chipModel': { 'zh-CN': '模型: {val}', 'zh-TW': '模型: {val}', en: 'Model: {val}' },
    'reqTable.chipCostMin': { 'zh-CN': '费用 ≥ ${val}', 'zh-TW': '費用 ≥ ${val}', en: 'Cost ≥ ${val}' },
    'reqTable.chipCostMax': { 'zh-CN': '费用 ≤ ${val}', 'zh-TW': '費用 ≤ ${val}', en: 'Cost ≤ ${val}' },
    'reqTable.chipDurMin': { 'zh-CN': '耗时 ≥ {val}s', 'zh-TW': '耗時 ≥ {val}s', en: 'Duration ≥ {val}s' },
    'reqTable.chipDurMax': { 'zh-CN': '耗时 ≤ {val}s', 'zh-TW': '耗時 ≤ {val}s', en: 'Duration ≤ {val}s' },
    'reqTable.chipCacheMax': { 'zh-CN': '缓存 ≤ {val}%', 'zh-TW': '快取 ≤ {val}%', en: 'Cache ≤ {val}%' },
    'reqTable.chipTokensMin': { 'zh-CN': 'Token ≥ {val}', 'zh-TW': 'Token ≥ {val}', en: 'Tokens ≥ {val}' },
    'reqTable.chipTokensMax': { 'zh-CN': 'Token ≤ {val}', 'zh-TW': 'Token ≤ {val}', en: 'Tokens ≤ {val}' },
    'reqTable.pricingFoot': { 'zh-CN': '价格更新于 {updated} · 来源 {sources}', 'zh-TW': '價格更新於 {updated} · 來源 {sources}', en: 'Prices updated {updated} · Source {sources}' },
    'reqTable.provisionalTimeTip': { 'zh-CN': '{time} · 未获取到原始请求时间，显示为本地记录时间', 'zh-TW': '{time} · 未取得原始請求時間，顯示為本機記錄時間', en: '{time} · Original timestamp unavailable; showing local record time' },
    'reqTable.shortDurTip': { 'zh-CN': '耗时过短，速度不可靠', 'zh-TW': '耗時過短，速度不可靠', en: 'Duration too short for reliable speed' },
    'reqTable.refreshFail': { 'zh-CN': '刷新失败：{err}', 'zh-TW': '重新整理失敗：{err}', en: 'Refresh failed: {err}' },
    'reqTable.refreshAdded': { 'zh-CN': '已刷新 · 新增 {n} 条', 'zh-TW': '已重新整理 · 新增 {n} 條', en: 'Refreshed · {n} new' },
    'reqTable.refreshUpToDate': { 'zh-CN': '已经是最新', 'zh-TW': '已經是最新', en: 'Already up to date' },
    'reqTable.syncFail': { 'zh-CN': '同步价格失败：{err}', 'zh-TW': '同步價格失敗：{err}', en: 'Price sync failed: {err}' },
    'reqTable.syncDone': { 'zh-CN': '价格表已更新', 'zh-TW': '價格表已更新', en: 'Pricing catalog updated' },
    'reqTable.syncUpdatedCount': { 'zh-CN': '价格已同步 · 更新了 {n} 个模型', 'zh-TW': '價格已同步 · 更新了 {n} 個模型', en: 'Prices synced · updated {n} models' },
    'reqTable.export': { 'zh-CN': '导出', 'zh-TW': '匯出', en: 'Export' },
    'reqTable.exporting': { 'zh-CN': '导出中…', 'zh-TW': '匯出中…', en: 'Exporting…' },
    'reqTable.exportCsv': { 'zh-CN': '导出 CSV', 'zh-TW': '匯出 CSV', en: 'Export CSV' },
    'reqTable.exportJson': { 'zh-CN': '导出 JSON', 'zh-TW': '匯出 JSON', en: 'Export JSON' },
    'reqTable.exportOk': { 'zh-CN': '已导出 {n} 条请求（{format}）', 'zh-TW': '已匯出 {n} 筆請求（{format}）', en: 'Exported {n} requests ({format})' },
    'reqTable.exportEmpty': { 'zh-CN': '当前筛选条件下没有可导出的记录', 'zh-TW': '目前篩選條件下沒有可匯出的記錄', en: 'No records match the active filter' },
    'reqTable.exportFail': { 'zh-CN': '导出失败：{err}', 'zh-TW': '匯出失敗：{err}', en: 'Export failed: {err}' },
    'reqTable.replay': { 'zh-CN': '重放', 'zh-TW': '重放', en: 'Replay' },
    'ledgerExport.retry': { 'zh-CN': '重试', 'zh-TW': '重試', en: 'Retry' },
    'ledgerExport.dismiss': { 'zh-CN': '关闭', 'zh-TW': '關閉', en: 'Dismiss' },
    'ledgerExport.errUnavailable': { 'zh-CN': '当前环境暂不支持导出功能', 'zh-TW': '目前環境暫不支援匯出功能', en: 'Export is unavailable in this environment' },
    'ledgerExport.errSaveDialogUnavailable': { 'zh-CN': '无法打开系统保存对话框', 'zh-TW': '無法開啟系統儲存對話方塊', en: 'Unable to open the save dialog' },
    'ledgerExport.errInvalidSavePath': { 'zh-CN': '所选保存路径无效，请重新选择', 'zh-TW': '所選儲存路徑無效，請重新選擇', en: 'The selected save path is invalid' },
    'ledgerExport.errArchiveReadFailed': { 'zh-CN': '读取本地记录失败，请稍后重试', 'zh-TW': '讀取本機記錄失敗，請稍後重試', en: 'Could not read local usage records. Try again.' },
    'ledgerExport.errStorageWriteFailed': { 'zh-CN': '写入导出文件失败，请检查磁盘空间或权限', 'zh-TW': '寫入匯出檔案失敗，請檢查磁碟空間或權限', en: 'Could not write the export file. Check disk space or permissions.' },
    'ledgerExport.errBlobDownloadFailed': { 'zh-CN': '浏览器下载文件失败，请重试', 'zh-TW': '瀏覽器下載檔案失敗，請重試', en: 'Browser file download failed. Try again.' },
    'ledgerExport.errUnknown': { 'zh-CN': '导出时发生意外错误，请重试', 'zh-TW': '匯出時發生意外錯誤，請重試', en: 'An unexpected error occurred during export. Try again.' },
    'reqTable.annFilterAria': { 'zh-CN': '标注筛选', 'zh-TW': '標註篩選', en: 'Annotation filter' },
    'reqTable.annFilterAll': { 'zh-CN': '全部标注', 'zh-TW': '全部標註', en: 'All reviews' },
    'reqTable.annFilterAnnotated': { 'zh-CN': '已标注', 'zh-TW': '已標註', en: 'Annotated' },
    'reqTable.annFilterPositive': { 'zh-CN': '好评', 'zh-TW': '好評', en: 'Positive' },
    'reqTable.annFilterNegative': { 'zh-CN': '差评', 'zh-TW': '差評', en: 'Negative' },
    'reqTable.secAnnotation': { 'zh-CN': '质量评估与标注', 'zh-TW': '品質評估與標註', en: 'Quality review & annotations' },
    'reqTable.annThumbsUp': { 'zh-CN': '好评', 'zh-TW': '好評', en: 'Thumbs up' },
    'reqTable.annThumbsDown': { 'zh-CN': '差评', 'zh-TW': '差評', en: 'Thumbs down' },
    'reqTable.annRating': { 'zh-CN': '评分', 'zh-TW': '評分', en: 'Rating' },
    'reqTable.annLabels': { 'zh-CN': '标签', 'zh-TW': '標籤', en: 'Labels' },
    'reqTable.annAddLabelPlaceholder': { 'zh-CN': '自定义标签…', 'zh-TW': '自訂標籤…', en: 'Custom label…' },
    'reqTable.annAddLabel': { 'zh-CN': '添加', 'zh-TW': '新增', en: 'Add' },
    'reqTable.annNotePlaceholder': { 'zh-CN': '添加评审备注（最多 4000 字）…', 'zh-TW': '新增評審備註（最多 4000 字）…', en: 'Add review note (up to 4000 chars)…' },
    'reqTable.annSave': { 'zh-CN': '保存标注', 'zh-TW': '儲存標註', en: 'Save' },
    'reqTable.annDelete': { 'zh-CN': '清除标注', 'zh-TW': '清除標註', en: 'Clear' },
    'reqTable.annSaved': { 'zh-CN': '标注已保存', 'zh-TW': '標註已儲存', en: 'Annotation saved' },
    'reqTable.annDeleted': { 'zh-CN': '标注已清除', 'zh-TW': '標註已清除', en: 'Annotation cleared' },
    'reqTable.annSaveFail': { 'zh-CN': '保存标注失败：{err}', 'zh-TW': '儲存標註失敗：{err}', en: 'Failed to save annotation: {err}' },
    'reqTable.annBadgeNote': { 'zh-CN': '含备注', 'zh-TW': '含備註', en: 'Has note' },
    'reqTable.evalToolbarBtn': { 'zh-CN': 'LLM 评审', 'zh-TW': 'LLM 評審', en: 'LLM Judge' },
    'reqTable.evalSecTitle': { 'zh-CN': 'LLM-as-a-Judge 自动评审', 'zh-TW': 'LLM-as-a-Judge 自動評審', en: 'LLM-as-a-Judge Evaluation' },
    'reqTable.evalRunBtn': { 'zh-CN': '开始评审', 'zh-TW': '開始評審', en: 'Evaluate' },
    'reqTable.evalRunning': { 'zh-CN': '评审中…', 'zh-TW': '評審中…', en: 'Evaluating…' },
    'reqTable.evalDone': { 'zh-CN': '评审完成', 'zh-TW': '評審完成', en: 'Evaluation complete' },
    'reqTable.evalFail': { 'zh-CN': '评审失败：{err}', 'zh-TW': '評審失敗：{err}', en: 'Evaluation failed: {err}' },
    'reqTable.evalTemplateLbl': { 'zh-CN': '评审模板', 'zh-TW': '評審範本', en: 'Template' },
    'reqTable.evalModelLbl': { 'zh-CN': '评审模型', 'zh-TW': '評審模型', en: 'Judge model' },
    'reqTable.evalModelDefault': { 'zh-CN': '使用默认/模板模型', 'zh-TW': '使用預設/範本模型', en: 'Default / template model' },
    'reqTable.evalJudgeEmpty': { 'zh-CN': '尚无 LLM 评审结果', 'zh-TW': '尚無 LLM 評審結果', en: 'No LLM judge evaluations yet' },
    'reqTable.evalJudgeBadgePrefix': { 'zh-CN': '评', 'zh-TW': '評', en: 'Judge' },
    'reqTable.evalHumanBadgePrefix': { 'zh-CN': '人工', 'zh-TW': '人工', en: 'Human' },
    'reqTable.evalModalTitle': { 'zh-CN': 'LLM-as-a-Judge 评审与模板管理', 'zh-TW': 'LLM-as-a-Judge 評審與範本管理', en: 'LLM-as-a-Judge Batch & Templates' },
    'reqTable.evalTabBatch': { 'zh-CN': '批量评审', 'zh-TW': '批次評審', en: 'Batch Evaluate' },
    'reqTable.evalTabTemplates': { 'zh-CN': '模板编辑', 'zh-TW': '範本編輯', en: 'Templates' },
    'reqTable.evalBatchPreview': { 'zh-CN': '当前筛选预计评审 {n} 条请求', 'zh-TW': '目前篩選預計評審 {n} 筆請求', en: 'Estimated filtered requests to evaluate: {n}' },
    'reqTable.evalBatchStart': { 'zh-CN': '启动批量评审', 'zh-TW': '啟動批次評審', en: 'Start Batch Evaluation' },
    'reqTable.evalBatchStarted': { 'zh-CN': '已启动批量评审（共 {n} 条）', 'zh-TW': '已啟動批次評審（共 {n} 筆）', en: 'Batch evaluation started ({n} requests)' },
    'reqTable.evalBatchCancel': { 'zh-CN': '取消任务', 'zh-TW': '取消任務', en: 'Cancel' },
    'reqTable.evalBatchCanceled': { 'zh-CN': '批量评审已取消', 'zh-TW': '批次評審已取消', en: 'Batch evaluation canceled' },
    'reqTable.evalBatchProgress': { 'zh-CN': '批量评审中：{done}/{total} 完成，{failed} 失败', 'zh-TW': '批次評審中：{done}/{total} 完成，{failed} 失敗', en: 'Batch evaluating: {done}/{total} done, {failed} failed' },
    'reqTable.evalBatchDone': { 'zh-CN': '批量评审结束：{done}/{total} 完成，{failed} 失败', 'zh-TW': '批次評審結束：{done}/{total} 完成，{failed} 失敗', en: 'Batch finished: {done}/{total} done, {failed} failed' },
    'reqTable.evalTplNew': { 'zh-CN': '新建模板', 'zh-TW': '新增範本', en: 'New Template' },
    'reqTable.evalTplKey': { 'zh-CN': '模板 Key', 'zh-TW': '範本 Key', en: 'Template Key' },
    'reqTable.evalTplName': { 'zh-CN': '模板名称', 'zh-TW': '範本名稱', en: 'Name' },
    'reqTable.evalTplRubric': { 'zh-CN': '绑定评分标准', 'zh-TW': '綁定評分標準', en: 'Rubric' },
    'reqTable.evalTplSystem': { 'zh-CN': 'System Prompt', 'zh-TW': 'System Prompt', en: 'System Prompt' },
    'reqTable.evalTplPrompt': { 'zh-CN': 'User Prompt 模板', 'zh-TW': 'User Prompt 範本', en: 'User Prompt Template' },
    'reqTable.evalTplSave': { 'zh-CN': '保存模板', 'zh-TW': '儲存範本', en: 'Save Template' },
    'reqTable.evalTplDelete': { 'zh-CN': '删除模板', 'zh-TW': '刪除範本', en: 'Delete Template' },
    'reqTable.evalTplSaved': { 'zh-CN': '评审模板已保存', 'zh-TW': '評審範本已儲存', en: 'Template saved' },
    'reqTable.evalTplDeleted': { 'zh-CN': '评审模板已删除', 'zh-TW': '評審範本已刪除', en: 'Template deleted' },
    'reqTable.evalClose': { 'zh-CN': '关闭', 'zh-TW': '關閉', en: 'Close' },
    'turnHover.reqId': { 'zh-CN': '请求 ID', 'zh-TW': '請求 ID', en: 'Request ID' },
    'turnHover.cacheRead': { 'zh-CN': '缓存读取', 'zh-TW': '快取讀取', en: 'Cache read' },
    'common.unknownError': { 'zh-CN': '未知错误', 'zh-TW': '未知錯誤', en: 'Unknown error' },
    'duration.sec': { 'zh-CN': '{s}秒', 'zh-TW': '{s}秒', en: '{s}s' },
    'duration.minSec': { 'zh-CN': '{m}分{s}秒', 'zh-TW': '{m}分{s}秒', en: '{m}m {s}s' }
  });

  function rtTranslate(lang, key, vars = null) {
    const g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null);
    const norm = (g && typeof g.__AG_NORMALIZE_PANEL_LANG__ === 'function')
      ? g.__AG_NORMALIZE_PANEL_LANG__(lang || 'zh-CN')
      : (lang || 'zh-CN');
    if (g && typeof g.__AG_T_FOR_LANG__ === 'function') {
      const hit = g.__AG_T_FOR_LANG__(norm, key, vars);
      if (hit && hit !== key) return String(hit);
    }
    const entry = RT_FALLBACK_I18N[key];
    let text = entry ? (entry[norm] || entry.en || entry['zh-CN'] || key) : key;
    if (vars && typeof vars === 'object') {
      text = String(text).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''));
    }
    return text;
  }

  function formatDurationShort(sec, lang = 'zh-CN') {
    if (sec == null || !Number.isFinite(Number(sec)) || Number(sec) <= 0) return '—';
    const s = Number(sec);
    if (s >= 60) {
      const m = Math.floor(s / 60);
      const rem = Math.round(s % 60);
      return rtTranslate(lang, 'duration.minSec', { m, s: rem });
    }
    if (s < 10) return rtTranslate(lang, 'duration.sec', { s: Number(s.toFixed(1)) });
    return rtTranslate(lang, 'duration.sec', { s: Math.round(s) });
  }

  function formatPricingUpdatedShort(isoStr, lang = 'zh-CN') {
    if (!isoStr) return rtTranslate(lang, 'reqTable.builtinTable');
    const ts = Date.parse(isoStr);
    if (!Number.isFinite(ts)) return String(isoStr);
    const d = new Date(ts);
    const pad2 = n => String(n).padStart(2, '0');
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function getLocalYmd(d) {
    const dt = d instanceof Date ? d : new Date(d);
    return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  }

  function rtFiniteNumOrNull(val) {
    if (val === null || val === undefined || typeof val === 'boolean') return null;
    if (typeof val === 'string' && !val.trim()) return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function rtExtractCacheWrite(rec) {
    const raw = rec?.cacheCreationInputTokens
      ?? rec?.cache_creation_input_tokens
      ?? rec?.cache_creation_tokens
      ?? rec?.cacheWriteTokens
      ?? rec?.cacheWriteInputTokens
      ?? rec?.cacheCreationTokens
      ?? rec?.cacheWrite
      ?? null;
    const num = rtFiniteNumOrNull(raw);
    return {
      hasCacheWrite: num !== null,
      cacheWrite: num !== null ? Math.max(0, num) : 0
    };
  }

  function normalizeSourceFilter(rawSource) {
    const s = String(rawSource || 'all').trim().toLowerCase();
    if (s === 'desktop' || s === 'cli' || s === 'ide') return s;
    return 'all';
  }

  function resolveRecordSource(rec) {
    const s = String(rec?.source || '').trim().toLowerCase();
    if (s === 'cli') return 'cli';
    if (s === 'ide') return 'ide';
    return 'desktop';
  }

  function resolveIncludedCacheWriteTokens(rec, cacheWrite) {
    if (!(cacheWrite > 0) || !rec || typeof rec !== 'object') return 0;
    if (rec.cacheCreationTokensIncluded === true || rec.freshInputIncludesCacheWrite === true) {
      return cacheWrite;
    }
    const includedNum = rtFiniteNumOrNull(rec.cacheCreationTokensIncluded);
    if (includedNum !== null && includedNum > 0) {
      return Math.min(cacheWrite, includedNum);
    }
    return 0;
  }

  function resolveNormalizedRequestTokens(rec) {
    const rawInput = Math.max(0, rtFiniteNumOrNull(rec?.inputTokens ?? rec?.input_tokens ?? rec?.input) ?? 0);
    const cacheRead = Math.max(0, rtFiniteNumOrNull(rec?.cacheReadTokens ?? rec?.cache_read_tokens ?? rec?.cacheTokens ?? rec?.cached) ?? 0);
    const { hasCacheWrite, cacheWrite } = rtExtractCacheWrite(rec);
    const outputTokens = Math.max(0, rtFiniteNumOrNull(rec?.outputTokens ?? rec?.output_tokens ?? rec?.output) ?? 0);
    const thinkingTokens = Math.max(0, rtFiniteNumOrNull(rec?.thinkingTokens ?? rec?.thinking_tokens) ?? 0);
    const explicitUncached = rtFiniteNumOrNull(rec?.uncachedInputTokens);
    const includedCacheWrite = resolveIncludedCacheWriteTokens(rec, cacheWrite);

    let netUncachedInput;
    if (explicitUncached !== null && explicitUncached >= 0) {
      netUncachedInput = explicitUncached;
    } else if (rec?.inputIncludesCache === true) {
      netUncachedInput = Math.max(0, rawInput - cacheRead - includedCacheWrite);
    } else if (includedCacheWrite > 0) {
      netUncachedInput = Math.max(0, rawInput - includedCacheWrite);
    } else {
      netUncachedInput = rawInput;
    }

    const totalInput = netUncachedInput + cacheWrite + cacheRead;
    const totalTokens = totalInput + outputTokens;

    return {
      netUncachedInput,
      cacheRead,
      cacheWrite,
      hasCacheWrite,
      outputTokens,
      thinkingTokens,
      totalInput,
      totalTokens
    };
  }

  function rtResolveTimestampMs(rec) {
    const candidates = [rec?.timestampMs, rec?.tsMs, rec?.recordedAtMs, rec?.timestamp];
    for (const c of candidates) {
      const n = rtFiniteNumOrNull(c);
      if (n !== null && n > 0) {
        return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
      }
    }
    const iso = rec?.created_at || rec?.createdAt || rec?.recordedAt || '';
    if (typeof iso === 'string' && iso.trim()) {
      const parsed = Date.parse(iso.trim());
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return NaN;
  }

  function formatTableTime(rec, nowDate = new Date(), lang = 'zh-CN') {
    const rawTs = rtResolveTimestampMs(rec);
    if (!Number.isFinite(rawTs) || rawTs <= 0) {
      return { text: '—', fullText: '—', tooltip: '', isProvisional: false, ts: 0 };
    }
    const d = new Date(rawTs);
    const ymd = getLocalYmd(d);
    const todayYmd = getLocalYmd(nowDate);
    const hhmmss = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    const mmddhhmm = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const isProv = Boolean(rec?.dateIsProvisional === true || rec?.dateSource === 'provisional');
    const base = ymd === todayYmd ? hhmmss : mmddhhmm;
    const text = isProv ? `≈${base}` : base;
    const fullText = `${ymd} ${hhmmss}`;
    const tooltip = isProv
      ? rtTranslate(lang, 'reqTable.provisionalTimeTip', { time: fullText })
      : fullText;
    return { text, fullText, tooltip, isProvisional: isProv, ts: rawTs };
  }

  function resolveModelDisplay(rec, options = {}) {
    const clean = (v) => {
      const s = String(v || '').trim();
      if (!s || s === 'unattributed' || /^model_placeholder_/i.test(s) || /^unknown$/i.test(s)) return '';
      return s;
    };
    const actual = clean(rec?.modelKey) || clean(rec?.modelExactId) || clean(rec?.model) || '—';

    let effort = clean(rec?.effort);
    if (!effort) {
      const probe = `${rec?.modelLabel || ''} ${rec?.model || ''} ${rec?.requestedModel || ''}`;
      const m = probe.match(/\b(xhigh|high|medium|low|minimal|max)\b/i);
      if (m) {
        const raw = m[1].toLowerCase();
        effort = raw === 'xhigh' ? 'XHigh' : (raw[0].toUpperCase() + raw.slice(1));
      }
    } else {
      const low = effort.toLowerCase();
      effort = low === 'xhigh' ? 'XHigh' : (low[0].toUpperCase() + low.slice(1));
    }

    const reqText = clean(rec?.requestedModel);
    let requestedDiffText = '';
    if (reqText && actual !== '—') {
      const normFn = typeof options.normalizeModelId === 'function' ? options.normalizeModelId : null;
      const stripEffort = (s) => String(s || '')
        .toLowerCase()
        .replace(/\((?:xhigh|high|medium|low|minimal|thinking|max)\)/gi, '')
        .replace(/[\s_]+/g, '-')
        .replace(/-(?:xhigh|high|medium|low|minimal|thinking|max)$/i, '')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
      const nReq = (normFn && normFn(reqText)) || stripEffort(reqText);
      const nAct = (normFn && normFn(actual)) || stripEffort(actual);
      if (nReq && nAct && nReq !== nAct) {
        requestedDiffText = reqText;
      }
    }

    return { actual, effort, requestedDiffText };
  }

  function computeRecordCostDetail(rec, options = {}) {
    const {
      netUncachedInput: inp,
      cacheRead,
      cacheWrite,
      hasCacheWrite,
      outputTokens: outp,
      thinkingTokens: thinking,
      totalTokens
    } = resolveNormalizedRequestTokens(rec);

    const calcFn = typeof options.calculateCost === 'function' ? options.calculateCost : null;
    let calc = null;
    if (calcFn) {
      try {
        calc = calcFn({
          ...rec,
          inputTokens: inp,
          uncachedInputTokens: inp,
          cacheCreationInputTokens: cacheWrite,
          cacheWriteTokens: cacheWrite,
          cacheReadTokens: cacheRead,
          cacheTokens: cacheRead,
          outputTokens: outp,
          thinkingTokens: thinking,
          totalTokens,
          inputIncludesCache: false,
          cacheCreationTokensIncluded: false,
          freshInputIncludesCacheWrite: false
        });
      } catch {
        calc = null;
      }
    }

    const tier = calc?.matchedTier || null;
    const calcCostNum = calc?.isPriced ? rtFiniteNumOrNull(calc.costUSD) : null;
    if (calcCostNum !== null) {
      const inputUnit = rtFiniteNumOrNull(tier?.inputPerMillion) ?? 0;
      const cacheWriteUnit = rtFiniteNumOrNull(tier?.cacheWritePerMillion) ?? inputUnit;
      const cacheUnit = rtFiniteNumOrNull(tier?.cacheReadPerMillion) ?? 0;
      const outputUnit = rtFiniteNumOrNull(tier?.outputPerMillion) ?? 0;
      const inputCost = rtFiniteNumOrNull(calc.inputCostUSD) ?? ((inp * inputUnit) / 1e6);
      const cacheWriteCost = rtFiniteNumOrNull(calc.cacheWriteCostUSD) ?? ((cacheWrite * cacheWriteUnit) / 1e6);
      const cacheCost = rtFiniteNumOrNull(calc.cacheReadCostUSD) ?? ((cacheRead * cacheUnit) / 1e6);
      const outputCost = rtFiniteNumOrNull(calc.outputCostUSD) ?? ((outp * outputUnit) / 1e6);
      const calcSaved = rtFiniteNumOrNull(calc.cacheSavingsUSD);
      const savedUSD = calcSaved !== null
        ? Math.max(0, calcSaved)
        : Math.max(0, (cacheRead * Math.max(0, inputUnit - cacheUnit)) / 1e6);
      return {
        isPriced: true,
        costUSD: Math.max(0, calcCostNum),
        savedUSD,
        inputUnit,
        cacheWriteUnit,
        cacheUnit,
        outputUnit,
        inputCost,
        cacheWriteCost,
        cacheCost,
        outputCost,
        inp,
        cacheRead,
        cacheWrite,
        hasCacheWrite,
        outp,
        thinking
      };
    }

    const recCostNum = rec?.isPriced ? rtFiniteNumOrNull(rec.costUSD) : null;
    if (recCostNum !== null) {
      const recSaved = rtFiniteNumOrNull(rec.cacheSavingsUSD);
      return {
        isPriced: true,
        costUSD: Math.max(0, recCostNum),
        savedUSD: recSaved !== null ? Math.max(0, recSaved) : 0,
        inputUnit: null,
        cacheWriteUnit: null,
        cacheUnit: null,
        outputUnit: null,
        inputCost: null,
        cacheWriteCost: null,
        cacheCost: null,
        outputCost: null,
        inp,
        cacheRead,
        cacheWrite,
        hasCacheWrite,
        outp,
        thinking
      };
    }

    return {
      isPriced: false,
      costUSD: null,
      savedUSD: 0,
      inputUnit: null,
      cacheWriteUnit: null,
      cacheUnit: null,
      outputUnit: null,
      inputCost: null,
      cacheWriteCost: null,
      cacheCost: null,
      outputCost: null,
      inp,
      cacheRead,
      cacheWrite,
      hasCacheWrite,
      outp,
      thinking
    };
  }

  function resolveCacheHitInfo(rec) {
    const { cacheRead, totalInput: totalIn } = resolveNormalizedRequestTokens(rec);
    if (totalIn <= 0) {
      return { known: false, pct: null, text: '—', tone: 'none', isZero: false };
    }
    const rawPct = Math.max(0, Math.min(100, (cacheRead / totalIn) * 100));
    const rounded = Math.round(rawPct);
    const isZero = rawPct <= 0.0001;
    let tone = 'red';
    if (rawPct >= 80) tone = 'green';
    else if (rawPct >= 30) tone = 'yellow';
    return {
      known: true,
      pct: rawPct,
      text: isZero ? '0%' : `${rounded}%`,
      tone,
      isZero
    };
  }

  function resolveSpeedPair(rec, options = {}) {
    const unifiedFn = typeof options.resolveUnifiedSpeed === 'function' ? options.resolveUnifiedSpeed : null;
    let e2e = null;
    let stream = null;
    if (unifiedFn) {
      try {
        e2e = unifiedFn(rec, { mode: 'e2e', decimals: 1, source: 'requests_table', logAnomaly: false });
        stream = unifiedFn(rec, { mode: 'streaming', decimals: 1, source: 'requests_table', logAnomaly: false });
      } catch { }
    }
    const formatUnified = (res, fallbackVal) => {
      const spLang = options.lang || 'zh-CN';
      if (res && typeof res === 'object') {
        if (res.isAnomaly) return { valid: false, tps: null, text: '—', tooltip: res.hoverHint || rtTranslate(spLang, 'reqTable.shortDurTip'), isAnomaly: true };
        if (res.valid && Number.isFinite(Number(res.tps)) && Number(res.tps) > 0) {
          const val = Number(Number(res.tps).toFixed(1));
          return { valid: true, tps: val, text: `${val} tok/s`, tooltip: res.hoverHint || '', isAnomaly: false };
        }
        return { valid: false, tps: null, text: '—', tooltip: res.hoverHint || '', isAnomaly: false };
      }
      if (fallbackVal != null && Number.isFinite(Number(fallbackVal)) && Number(fallbackVal) > 0 && Number(fallbackVal) <= 500) {
        const val = Number(Number(fallbackVal).toFixed(1));
        return { valid: true, tps: val, text: `${val} tok/s`, tooltip: '', isAnomaly: false };
      }
      return { valid: false, tps: null, text: '—', tooltip: '', isAnomaly: false };
    };

    const outp = Math.max(0, Number(rec?.outputTokens ?? 0) || 0);
    const dur = Number(rec?.durationSec);
    const sDur = Number(rec?.streamingSec);
    const fallbackE2e = (outp > 0 && Number.isFinite(dur) && dur >= 0.25) ? (outp / dur) : null;
    const fallbackStream = (outp > 0 && Number.isFinite(sDur) && sDur >= 0.25) ? (outp / sDur) : null;
    return {
      e2e: formatUnified(e2e, fallbackE2e),
      streaming: formatUnified(stream, fallbackStream)
    };
  }

  function resolveRecordStatus(rec, lang = 'zh-CN') {
    const out = String(rec?.outcomeStatus || '').toLowerCase();
    const isStreaming = rec?.status === 'streaming' || out === 'streaming';
    if (isStreaming) return { isError: false, isStreaming: true, label: rtTranslate(lang, 'reqTable.statusStreaming'), cls: 'is-streaming' };
    if (!rec?.error && (!out || out === 'success' || out === 'final')) {
      return { isError: false, isStreaming: false, label: rtTranslate(lang, 'reqTable.filterSuccess'), cls: 'is-ok' };
    }
    return { isError: true, isStreaming: false, label: rtTranslate(lang, 'reqTable.filterError'), cls: 'is-err' };
  }

  function getRecordKey(rec, idx = 0) {
    if (!rec) return `row_${idx}`;
    return String(rec.callId || `${resolveRecordSource(rec)}:${rec.cascadeId || ''}:${rec.stepIndex ?? ''}:${rec.timestamp || idx}`);
  }

  const REQUESTS_TABLE_CSS = `
    :host {
      display: block !important;
      position: static !important;
      width: 100% !important;
      min-width: 0 !important;
      box-sizing: border-box;
      font-family: inherit;
      color: var(--ag-text-primary, #e8e8ed);
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-button { display: none !important; width: 0 !important; height: 0 !important; }
    ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
    ::-webkit-scrollbar-thumb { background: rgba(160, 160, 175, 0.26); border-radius: 999px; }
    ::-webkit-scrollbar-thumb:hover { background: rgba(160, 160, 175, 0.44); }
    .rt-root {
      display: flex;
      flex-direction: column;
      gap: 10px;
      width: 100%;
      min-width: 0;
      font-family: inherit;
      color: var(--rt-fg, #e8e8ed);
      --rt-fg: var(--ag-host-fg, var(--ag-text-primary, #e8e8ed));
      --rt-muted: var(--ag-host-fg-secondary, var(--ag-text-secondary, #9a9aa6));
      --rt-sub: var(--ag-host-fg-muted, var(--ag-text-muted, #7a7a88));
      --rt-border: var(--ag-host-border, rgba(255, 255, 255, 0.08));
      --rt-border-strong: color-mix(in srgb, var(--rt-fg) 18%, transparent);
      --rt-surface: var(--ag-panel-card, color-mix(in srgb, var(--rt-fg) 3%, transparent));
      --rt-surface-head: var(--ag-panel-surface, var(--ag-host-card, #19191d));
      --rt-surface-hover: color-mix(in srgb, var(--rt-fg) 5%, transparent);
      --rt-surface-expanded: var(--ag-panel-inset, color-mix(in srgb, var(--rt-fg) 4%, transparent));
      --rt-btn-bg: var(--ag-panel-surface, color-mix(in srgb, var(--rt-fg) 5%, transparent));
      --rt-btn-hover: color-mix(in srgb, var(--rt-fg) 10%, transparent);
      --rt-btn-active: color-mix(in srgb, var(--rt-fg) 15%, transparent);
      --rt-pill-active-bg: color-mix(in srgb, var(--rt-fg) 14%, transparent);
      --rt-pill-active-fg: var(--ag-host-fg, #ffffff);
      --rt-green: var(--ag-viz-status-ok, #86C994);
      --rt-yellow: var(--ag-viz-status-warn, #E2B266);
      --rt-red: var(--ag-viz-status-error, #F08A8A);
      --rt-accent: var(--ag-viz-fresh-strong, #8DB0F5);
      --rt-tag-bg: color-mix(in srgb, var(--rt-fg) 7%, transparent);
      --rt-tag-fg: var(--ag-host-fg-secondary, #E4E4E7);
      --rt-toast-bg: var(--ag-panel-elevated, var(--ag-host-card, #232329));
      --rt-toast-ok: var(--ag-viz-status-ok, #86C994);
      --rt-toast-err: var(--ag-viz-status-error, #F08A8A);
    }
    :host([data-theme="light"]:not([data-panel-tone="dark"])) .rt-root,
    :host([data-panel-tone="light"]) .rt-root,
    .rt-root[data-theme="light"]:not([data-panel-tone="dark"]) {
      --rt-fg: var(--ag-host-fg, var(--ag-text-primary, #111827));
      --rt-muted: var(--ag-host-fg-secondary, var(--ag-text-secondary, #4B5563));
      --rt-sub: var(--ag-host-fg-muted, var(--ag-text-muted, #6B7280));
      --rt-border: var(--ag-host-border, rgba(24, 24, 27, 0.09));
      --rt-border-strong: color-mix(in srgb, var(--rt-fg) 18%, transparent);
      --rt-surface: var(--ag-panel-card, #FCFCFD);
      --rt-surface-head: var(--ag-panel-surface, var(--ag-host-card, #F2F2F4));
      --rt-surface-hover: color-mix(in srgb, var(--rt-fg) 4%, transparent);
      --rt-surface-expanded: var(--ag-panel-inset, #F8F8FA);
      --rt-btn-bg: var(--ag-panel-surface, rgba(24, 24, 27, 0.04));
      --rt-btn-hover: color-mix(in srgb, var(--rt-fg) 8%, transparent);
      --rt-btn-active: color-mix(in srgb, var(--rt-fg) 12%, transparent);
      --rt-pill-active-bg: var(--ag-host-fg, #18181b);
      --rt-pill-active-fg: var(--ag-custom-panel-bg, var(--ag-host-bg, #ffffff));
      --rt-green: var(--ag-viz-status-ok, #2F7A40);
      --rt-yellow: var(--ag-viz-status-warn, #946014);
      --rt-red: var(--ag-viz-status-error, #C53030);
      --rt-accent: var(--ag-viz-fresh-strong, #3B6FD8);
      --rt-tag-bg: color-mix(in srgb, var(--rt-fg) 7%, var(--rt-surface));
      --rt-tag-fg: var(--ag-host-fg-secondary, #334155);
      --rt-toast-bg: var(--ag-panel-elevated, var(--ag-host-card, #FCFCFD));
      --rt-toast-ok: var(--ag-viz-status-ok, #2F7A40);
      --rt-toast-err: var(--ag-viz-status-error, #C53030);
    }
    @media (prefers-reduced-motion: reduce) {
      .rt-root * { transition: none !important; animation: none !important; }
    }
    .rt-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .rt-summary {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 12px;
      color: var(--rt-muted);
      font-variant-numeric: tabular-nums;
      min-width: 0;
    }
    .rt-summary strong {
      color: var(--rt-fg);
      font-weight: 450;
    }
    .rt-summary-dot {
      opacity: 0.45;
    }
    .rt-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .rt-seg {
      display: inline-flex;
      align-items: center;
      padding: 2px;
      border-radius: 8px;
      border: 1px solid var(--rt-border);
      background: var(--rt-btn-bg);
      gap: 2px;
    }
    .rt-seg-btn {
      height: 22px;
      padding: 0 9px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--rt-muted);
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 400;
      cursor: pointer;
      transition: background-color 120ms ease, color 120ms ease;
    }
    .rt-seg-btn:hover {
      color: var(--rt-fg);
    }
    .rt-seg-btn[aria-pressed="true"],
    .rt-seg-btn.is-active {
      background: var(--rt-pill-active-bg);
      color: var(--rt-pill-active-fg);
    }
    .rt-sort-slot {
      position: relative;
      display: inline-flex;
      align-items: center;
      z-index: 25;
    }
    .rt-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      height: 26px;
      padding: 0 10px;
      border-radius: 7px;
      border: 1px solid var(--rt-border-strong);
      background: var(--rt-btn-bg);
      color: var(--rt-fg);
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 400;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
    }
    .rt-btn:hover:not(:disabled) {
      background: var(--rt-btn-hover);
    }
    .rt-btn:active:not(:disabled) {
      background: var(--rt-btn-active);
    }
    .rt-btn:disabled {
      opacity: 0.58;
      cursor: not-allowed;
    }
    .rt-btn-icon {
      width: 28px;
      padding: 0;
    }
    .rt-export-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      z-index: 26;
    }
    .rt-export-caret {
      width: 10px;
      height: 10px;
      opacity: 0.72;
      transition: transform 140ms ease;
    }
    .rt-btn[aria-expanded="true"] .rt-export-caret {
      transform: rotate(180deg);
    }
    .rt-export-menu {
      position: absolute;
      top: calc(100% + 5px);
      right: 0;
      min-width: 132px;
      padding: 4px;
      border-radius: 10px;
      border: 1px solid var(--rt-border-strong);
      background: var(--rt-toast-bg);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.36);
      display: flex;
      flex-direction: column;
      gap: 2px;
      z-index: 85;
    }
    .rt-export-menu[hidden] {
      display: none !important;
    }
    .rt-export-opt {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      min-height: 28px;
      padding: 4px 10px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--rt-fg);
      font-family: inherit;
      font-size: 12px;
      text-align: left;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 110ms ease;
    }
    .rt-export-opt:hover,
    .rt-export-opt:focus-visible {
      background: var(--rt-btn-hover);
      outline: none;
    }
    .rt-refresh-svg {
      width: 13px;
      height: 13px;
      display: block;
    }
    .rt-refresh-svg.is-spinning {
      animation: rtSpin 0.75s linear infinite;
    }
    .rt-search-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      height: 26px;
      min-width: 190px;
      max-width: 240px;
      border-radius: 7px;
      border: 1px solid var(--rt-border-strong);
      background: var(--rt-btn-bg);
      padding: 0 24px 0 24px;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .rt-search-wrap:focus-within {
      border-color: var(--rt-pill-active-bg);
    }
    .rt-search-icon {
      position: absolute;
      left: 7px;
      width: 13px;
      height: 13px;
      color: var(--rt-muted);
      pointer-events: none;
    }
    .rt-search-input {
      width: 100%;
      height: 100%;
      border: none;
      background: transparent;
      color: var(--rt-fg);
      font-family: inherit;
      font-size: 11.5px;
      outline: none;
    }
    .rt-search-input::placeholder {
      color: var(--rt-muted);
      opacity: 0.78;
    }
    .rt-search-kbd {
      position: absolute;
      right: 6px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      line-height: 14px;
      padding: 0 4px;
      border-radius: 4px;
      border: 1px solid var(--rt-border);
      color: var(--rt-muted);
      pointer-events: none;
    }
    .rt-filter-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 15px;
      height: 15px;
      padding: 0 4px;
      border-radius: 999px;
      background: var(--rt-pill-active-bg);
      color: var(--rt-pill-active-fg);
      font-size: 10px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .rt-filter-badge[hidden] {
      display: none !important;
    }
    .rt-filter-bar {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--rt-border);
      background: var(--rt-header-bg, var(--rt-btn-bg));
    }
    .rt-filter-bar[hidden] {
      display: none !important;
    }
    .rt-filter-controls {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .rt-filter-facets {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .rt-filter-select {
      height: 26px;
      padding: 0 8px;
      border-radius: 7px;
      border: 1px solid var(--rt-border-strong);
      background: var(--rt-btn-bg);
      color: var(--rt-fg);
      font-family: inherit;
      font-size: 11.5px;
      cursor: pointer;
      max-width: 190px;
    }
    .rt-filter-sep {
      width: 1px;
      height: 14px;
      background: var(--rt-border-strong);
      margin: 0 2px;
    }
    .rt-threshold-box {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 26px;
      padding: 0 7px;
      border-radius: 7px;
      border: 1px solid var(--rt-border-strong);
      background: var(--rt-btn-bg);
      font-size: 11px;
      color: var(--rt-muted);
    }
    .rt-threshold-box:focus-within {
      border-color: var(--rt-pill-active-bg);
    }
    .rt-threshold-input {
      width: 44px;
      border: none;
      background: transparent;
      color: var(--rt-fg);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11.5px;
      font-variant-numeric: tabular-nums;
      outline: none;
      text-align: right;
    }
    .rt-threshold-input::placeholder {
      color: var(--rt-muted);
      opacity: 0.55;
    }
    .rt-clear-btn {
      border: none;
      background: transparent;
      color: var(--rt-muted);
      font-family: inherit;
      font-size: 11.5px;
      cursor: pointer;
      padding: 2px 6px;
      border-radius: 5px;
      white-space: nowrap;
      transition: color 120ms ease, background-color 120ms ease;
    }
    .rt-clear-btn:hover {
      color: var(--rt-fg);
      background: var(--rt-btn-hover);
    }
    .rt-filter-chips {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      padding: 6px 12px;
      border-bottom: 1px solid var(--rt-border);
      background: var(--rt-header-bg, transparent);
    }
    .rt-filter-chips[hidden] {
      display: none !important;
    }
    .rt-filter-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 22px;
      padding: 0 8px;
      border-radius: 5px;
      border: 1px solid var(--rt-border-strong);
      background: var(--rt-btn-bg);
      color: var(--rt-fg);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      cursor: pointer;
      transition: background-color 120ms ease, border-color 120ms ease;
    }
    .rt-filter-chip:hover {
      background: var(--rt-btn-hover);
    }
    .rt-filter-chip-x {
      opacity: 0.65;
      font-size: 12px;
      line-height: 1;
    }
    .rt-footer-right {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .rt-pager-controls {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .rt-pager-controls[hidden] {
      display: none !important;
    }
    @keyframes rtSpin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    .rt-toast-bar {
      display: none;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      padding: 6px 10px;
      border-radius: 8px;
      border: 1px solid var(--rt-border-strong);
      background: var(--rt-toast-bg);
      font-size: 12px;
      line-height: 1.35;
      color: var(--rt-fg);
    }
    .rt-toast-bar.is-visible {
      display: flex;
    }
    .rt-toast-bar.is-ok {
      border-color: color-mix(in srgb, var(--ag-viz-status-ok, #2F7A40) 35%, transparent);
      color: var(--rt-toast-ok);
    }
    .rt-toast-bar.is-err {
      border-color: color-mix(in srgb, var(--ag-viz-status-error, #C53030) 40%, transparent);
      color: var(--rt-toast-err);
    }
    .rt-toast-msg {
      flex: 1 1 200px;
      min-width: 0;
    }
    .rt-toast-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .rt-toast-btn {
      height: 22px;
      padding: 0 9px;
      border-radius: 999px;
      border: 1px solid var(--rt-border-strong);
      background: var(--rt-surface);
      color: var(--rt-fg);
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
    }
    .rt-toast-btn:hover {
      background: var(--rt-hover);
    }
    .rt-toast-btn.rt-toast-retry {
      border-color: color-mix(in srgb, var(--ag-viz-status-error, #C53030) 45%, var(--rt-border-strong));
    }
    .rt-table-scroll {
      position: relative;
      width: 100%;
      max-height: 580px;
      overflow-y: auto;
      overflow-x: hidden;
      border-radius: 10px;
      border: 1px solid var(--rt-border);
      background: var(--rt-surface);
    }
    .rt-table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      font-family: inherit;
      font-size: 12px;
      line-height: 1.3;
    }
    .rt-table thead th {
      position: sticky;
      top: 0;
      z-index: 4;
      height: 34px;
      padding: 0 8px;
      background: var(--rt-surface-head);
      color: var(--rt-muted);
      font-size: 11px;
      font-weight: 400;
      text-align: left;
      border-bottom: 1px solid var(--rt-border);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .rt-table thead th.is-num,
    .rt-table tbody td.is-num {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .rt-table thead th[data-col="time"] { width: 10%; }
    .rt-table thead th[data-col="session"] { width: 15%; }
    .rt-table thead th[data-col="model"] { width: 16%; }
    .rt-table thead th[data-col="account"] { width: 9%; }
    .rt-table thead th[data-col="input"] { width: 12%; }
    .rt-table thead th[data-col="cacheHit"] { width: 10%; }
    .rt-table thead th[data-col="output"] { width: 7%; }
    .rt-table thead th[data-col="cost"] { width: 8%; }
    .rt-table thead th[data-col="duration"] { width: 13%; }

    /* 响应式按顺序隐藏：账号 -> 会话 -> 输出 -> 费用，并重新分配可见列宽 */
    .rt-root[data-hide-account="1"] [data-col="account"] { display: none; }
    .rt-root[data-hide-session="1"] [data-col="session"] { display: none; }
    .rt-root[data-hide-output="1"] [data-col="output"] { display: none; }
    .rt-root[data-hide-cost="1"] [data-col="cost"] { display: none; }

    .rt-root[data-hide-account="1"]:not([data-hide-session="1"]) thead th[data-col="time"] { width: 11%; }
    .rt-root[data-hide-account="1"]:not([data-hide-session="1"]) thead th[data-col="session"] { width: 17%; }
    .rt-root[data-hide-account="1"]:not([data-hide-session="1"]) thead th[data-col="model"] { width: 19%; }
    .rt-root[data-hide-account="1"]:not([data-hide-session="1"]) thead th[data-col="input"] { width: 14%; }
    .rt-root[data-hide-account="1"]:not([data-hide-session="1"]) thead th[data-col="cacheHit"] { width: 11%; }
    .rt-root[data-hide-account="1"]:not([data-hide-session="1"]) thead th[data-col="output"] { width: 7%; }
    .rt-root[data-hide-account="1"]:not([data-hide-session="1"]) thead th[data-col="cost"] { width: 9%; }
    .rt-root[data-hide-account="1"]:not([data-hide-session="1"]) thead th[data-col="duration"] { width: 12%; }

    .rt-root[data-hide-session="1"]:not([data-hide-output="1"]) thead th[data-col="time"] { width: 13%; }
    .rt-root[data-hide-session="1"]:not([data-hide-output="1"]) thead th[data-col="model"] { width: 22%; }
    .rt-root[data-hide-session="1"]:not([data-hide-output="1"]) thead th[data-col="input"] { width: 17%; }
    .rt-root[data-hide-session="1"]:not([data-hide-output="1"]) thead th[data-col="cacheHit"] { width: 13%; }
    .rt-root[data-hide-session="1"]:not([data-hide-output="1"]) thead th[data-col="output"] { width: 9%; }
    .rt-root[data-hide-session="1"]:not([data-hide-output="1"]) thead th[data-col="cost"] { width: 10%; }
    .rt-root[data-hide-session="1"]:not([data-hide-output="1"]) thead th[data-col="duration"] { width: 16%; }

    .rt-root[data-hide-output="1"]:not([data-hide-cost="1"]) thead th[data-col="time"] { width: 14%; }
    .rt-root[data-hide-output="1"]:not([data-hide-cost="1"]) thead th[data-col="model"] { width: 24%; }
    .rt-root[data-hide-output="1"]:not([data-hide-cost="1"]) thead th[data-col="input"] { width: 19%; }
    .rt-root[data-hide-output="1"]:not([data-hide-cost="1"]) thead th[data-col="cacheHit"] { width: 15%; }
    .rt-root[data-hide-output="1"]:not([data-hide-cost="1"]) thead th[data-col="cost"] { width: 11%; }
    .rt-root[data-hide-output="1"]:not([data-hide-cost="1"]) thead th[data-col="duration"] { width: 17%; }

    .rt-root[data-hide-cost="1"] thead th[data-col="time"] { width: 16%; }
    .rt-root[data-hide-cost="1"] thead th[data-col="model"] { width: 25%; }
    .rt-root[data-hide-cost="1"] thead th[data-col="input"] { width: 22%; }
    .rt-root[data-hide-cost="1"] thead th[data-col="cacheHit"] { width: 16%; }
    .rt-root[data-hide-cost="1"] thead th[data-col="duration"] { width: 21%; }

    .rt-row {
      cursor: pointer;
      transition: background-color 110ms ease;
    }
    .rt-table[data-rt-large="true"] .rt-row {
      content-visibility: auto;
      contain-intrinsic-size: 42px;
    }
    .rt-vspacer td {
      padding: 0 !important;
      border: 0 !important;
      background: transparent !important;
      pointer-events: none;
    }
    .rt-row td {
      height: 42px;
      padding: 5px 8px;
      border-bottom: 1px solid var(--rt-border);
      vertical-align: middle;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: inherit;
    }
    .rt-row:hover td {
      background: var(--rt-surface-hover);
    }
    .rt-row.is-expanded td {
      background: var(--rt-surface-expanded);
      border-bottom-color: transparent;
    }
    .rt-row.is-cache-zero td:first-child {
      box-shadow: inset 3px 0 0 var(--rt-red);
    }
    .rt-row.is-error td:first-child {
      color: var(--rt-red);
    }
    .rt-time-cell {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-variant-numeric: tabular-nums;
      max-width: 100%;
    }
    .rt-tag {
      display: inline-flex;
      align-items: center;
      padding: 1px 5px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 400;
      line-height: 1.3;
      background: var(--rt-tag-bg);
      color: var(--rt-tag-fg);
      flex-shrink: 0;
    }
    .rt-tag-cli {
      background: var(--ag-viz-fresh-tint, rgba(91, 141, 239, 0.12));
      color: var(--rt-accent);
    }
    .rt-tag-ide {
      background: color-mix(in srgb, var(--rt-green) 14%, transparent);
      color: var(--rt-green);
    }
    .rt-session-link {
      display: inline-block;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      background: none;
      border: none;
      padding: 0;
      margin: 0;
      color: var(--rt-fg);
      font-family: inherit;
      font-size: 12px;
      text-align: left;
      cursor: pointer;
    }
    .rt-session-link:hover {
      color: var(--rt-accent);
      text-decoration: underline;
    }
    .rt-cell-stack {
      display: flex;
      flex-direction: column;
      gap: 1px;
      min-width: 0;
    }
    .rt-cell-stack.is-right {
      align-items: flex-end;
    }
    .rt-cell-main {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--rt-fg);
    }
    .rt-cell-main-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .rt-cell-sub {
      font-size: 10.5px;
      color: var(--rt-sub);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 100%;
      font-variant-numeric: tabular-nums;
    }
    .rt-muted {
      color: var(--rt-sub);
    }
    .rt-cost-val {
      color: var(--rt-green);
      font-weight: 400;
    }
    .rt-cost-val.is-unpriced {
      color: var(--rt-sub);
      font-weight: 400;
    }
    .rt-cache-cell {
      display: inline-flex;
      align-items: center;
      justify-content: flex-end;
      gap: 6px;
      width: 100%;
    }
    .rt-cache-bar {
      display: block;
      width: 36px;
      height: 5px;
      border-radius: 999px;
      background: var(--rt-border-strong);
      overflow: hidden;
      flex-shrink: 0;
    }
    .rt-cache-fill {
      display: block;
      height: 100%;
      border-radius: 999px;
    }
    .rt-cache-fill.is-green { background: var(--rt-green); }
    .rt-cache-fill.is-yellow { background: var(--rt-yellow); }
    .rt-cache-fill.is-red { background: var(--rt-red); }
    .rt-cache-pct {
      min-width: 30px;
      text-align: right;
      font-variant-numeric: tabular-nums;
      font-weight: 400;
    }
    .rt-cache-pct.is-green { color: var(--rt-green); }
    .rt-cache-pct.is-yellow { color: var(--rt-yellow); }
    .rt-cache-pct.is-red { color: var(--rt-red); }

    .rt-detail-row td {
      padding: 10px 14px 12px;
      background: var(--rt-surface-expanded);
      border-bottom: 1px solid var(--rt-border-strong);
      white-space: normal;
      cursor: default;
    }
    .rt-detail-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 10px 16px;
      font-size: 11.5px;
    }
    .rt-detail-section {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--rt-border);
      background: var(--rt-surface);
      min-width: 0;
    }
    .rt-detail-title {
      font-size: 11px;
      font-weight: 450;
      color: var(--rt-muted);
      margin-bottom: 2px;
    }
    .rt-detail-kv {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
    }
    .rt-detail-k {
      color: var(--rt-sub);
      flex-shrink: 0;
    }
    .rt-detail-v {
      color: var(--rt-fg);
      font-variant-numeric: tabular-nums;
      text-align: right;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .rt-detail-id-wrap {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      min-width: 0;
    }
    .rt-copy-btn {
      padding: 1px 6px;
      border-radius: 4px;
      border: 1px solid var(--rt-border-strong);
      background: var(--rt-btn-bg);
      color: var(--rt-fg);
      font-family: inherit;
      font-size: 10.5px;
      cursor: pointer;
      flex-shrink: 0;
    }
    .rt-copy-btn:hover {
      background: var(--rt-btn-hover);
    }
    .rt-detail-err {
      margin-top: 4px;
      padding: 6px 8px;
      border-radius: 6px;
      background: var(--ag-viz-status-error-tint, #FDECEC);
      border: 1px solid color-mix(in srgb, var(--ag-viz-status-error, #C53030) 30%, transparent);
      color: var(--rt-red);
      font-size: 11px;
      word-break: break-all;
      white-space: pre-wrap;
    }
    .rt-detail-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px solid var(--rt-border);
      flex-wrap: wrap;
    }
    .rt-status-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.5px;
      font-weight: 400;
    }
    .rt-status-pill.is-ok { color: var(--rt-green); }
    .rt-status-pill.is-err { color: var(--rt-red); }
    .rt-status-pill.is-streaming { color: var(--rt-accent); }
    .rt-empty {
      padding: 36px 16px;
      text-align: center;
      color: var(--rt-sub);
      font-size: 12.5px;
    }
    .rt-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      font-size: 11px;
      color: var(--rt-sub);
      font-variant-numeric: tabular-nums;
      padding: 0 2px;
    }
    .rt-ann-badge {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10px;
      line-height: 1.4;
      font-weight: 500;
      border: 1px solid var(--rt-border);
      background: var(--rt-tag-bg);
      color: var(--rt-tag-fg);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .rt-ann-badge.is-pos {
      color: var(--rt-green);
      border-color: color-mix(in srgb, var(--rt-green) 35%, transparent);
      background: color-mix(in srgb, var(--rt-green) 12%, transparent);
    }
    .rt-ann-badge.is-neg {
      color: var(--rt-red);
      border-color: color-mix(in srgb, var(--rt-red) 35%, transparent);
      background: color-mix(in srgb, var(--rt-red) 12%, transparent);
    }
    .rt-ann-panel {
      margin-top: 10px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--rt-border);
      background: var(--rt-surface);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .rt-ann-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .rt-ann-row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .rt-ann-lbl {
      font-size: 11px;
      color: var(--rt-sub);
      min-width: 44px;
    }
    .rt-ann-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--rt-border);
      background: var(--rt-btn-bg);
      color: var(--rt-fg);
      font-size: 11px;
      cursor: pointer;
    }
    .rt-ann-btn:hover {
      background: var(--rt-btn-hover);
    }
    .rt-ann-btn.is-active {
      border-color: var(--rt-accent);
      background: color-mix(in srgb, var(--rt-accent) 18%, transparent);
      color: var(--rt-fg);
      font-weight: 500;
    }
    .rt-ann-btn.is-pos.is-active {
      border-color: var(--rt-green);
      background: color-mix(in srgb, var(--rt-green) 16%, transparent);
      color: var(--rt-green);
    }
    .rt-ann-btn.is-neg.is-active {
      border-color: var(--rt-red);
      background: color-mix(in srgb, var(--rt-red) 16%, transparent);
      color: var(--rt-red);
    }
    .rt-ann-chip {
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--rt-border);
      background: var(--rt-tag-bg);
      color: var(--rt-muted);
      font-size: 10.5px;
      cursor: pointer;
    }
    .rt-ann-chip:hover {
      background: var(--rt-btn-hover);
      color: var(--rt-fg);
    }
    .rt-ann-chip.is-active {
      border-color: var(--rt-accent);
      background: color-mix(in srgb, var(--rt-accent) 18%, transparent);
      color: var(--rt-fg);
      font-weight: 500;
    }
    .rt-ann-input {
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--rt-border);
      background: var(--rt-surface-expanded);
      color: var(--rt-fg);
      font-size: 11px;
      min-width: 120px;
      max-width: 180px;
    }
    .rt-ann-note {
      width: 100%;
      min-height: 52px;
      max-height: 140px;
      resize: vertical;
      padding: 6px 8px;
      border-radius: 6px;
      border: 1px solid var(--rt-border);
      background: var(--rt-surface-expanded);
      color: var(--rt-fg);
      font-family: inherit;
      font-size: 11.5px;
      line-height: 1.45;
    }
    .rt-ann-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 6px;
    }
    .rt-ann-btn[hidden] {
      display: none;
    }
    .rt-table td[data-col="model"] .rt-cell-main {
      flex-wrap: wrap;
      row-gap: 3px;
    }
    .rt-judge-badge {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10px;
      line-height: 1.4;
      font-weight: 500;
      border: 1px solid color-mix(in srgb, var(--rt-accent) 40%, transparent);
      background: color-mix(in srgb, var(--rt-accent) 12%, transparent);
      color: var(--rt-accent);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .rt-judge-badge.is-pos {
      color: var(--rt-green);
      border-color: color-mix(in srgb, var(--rt-green) 40%, transparent);
      background: color-mix(in srgb, var(--rt-green) 10%, transparent);
    }
    .rt-judge-badge.is-neg {
      color: var(--rt-red);
      border-color: color-mix(in srgb, var(--rt-red) 40%, transparent);
      background: color-mix(in srgb, var(--rt-red) 10%, transparent);
    }
    .rt-eval-section {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px dashed var(--rt-border);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .rt-eval-controls {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .rt-eval-select {
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--rt-border);
      background: var(--rt-surface-expanded);
      color: var(--rt-fg);
      font-size: 11px;
      max-width: 220px;
    }
    .rt-eval-results {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .rt-eval-result-card {
      padding: 6px 8px;
      border-radius: 6px;
      border: 1px solid var(--rt-border);
      background: var(--rt-surface-expanded);
      font-size: 11px;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .rt-eval-result-head {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      font-weight: 500;
    }
    .rt-eval-result-note {
      color: var(--rt-muted);
      white-space: pre-wrap;
      word-break: break-word;
      line-height: 1.4;
    }
    .rt-eval-progress {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 6px 10px;
      border-radius: 8px;
      border: 1px solid color-mix(in srgb, var(--rt-accent) 40%, transparent);
      background: color-mix(in srgb, var(--rt-accent) 10%, var(--rt-surface));
      font-size: 11.5px;
      color: var(--rt-fg);
    }
    .rt-eval-progress[hidden] {
      display: none;
    }
    .rt-eval-progress-bar {
      flex: 1;
      height: 6px;
      border-radius: 999px;
      background: var(--rt-border);
      overflow: hidden;
      min-width: 80px;
    }
    .rt-eval-progress-fill {
      height: 100%;
      background: var(--rt-accent);
      transition: width 160ms ease;
    }
    .rt-eval-modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 9999;
      background: rgba(0, 0, 0, 0.55);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .rt-eval-modal-backdrop[hidden] {
      display: none;
    }
    .rt-eval-modal {
      width: min(640px, 100%);
      max-height: 85vh;
      overflow-y: auto;
      border-radius: 10px;
      border: 1px solid var(--rt-border-strong, var(--rt-border));
      background: var(--rt-toast-bg);
      color: var(--rt-fg);
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
    }
    .rt-eval-modal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .rt-eval-modal-title {
      font-size: 13px;
      font-weight: 600;
    }
    .rt-eval-tabs {
      display: flex;
      gap: 6px;
      border-bottom: 1px solid var(--rt-border);
      padding-bottom: 8px;
    }
    .rt-eval-field {
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 11px;
    }
    .rt-eval-field label {
      color: var(--rt-sub);
    }
    .rt-eval-field input,
    .rt-eval-field select,
    .rt-eval-field textarea {
      padding: 6px 8px;
      border-radius: 6px;
      border: 1px solid var(--rt-border);
      background: var(--rt-surface-expanded);
      color: var(--rt-fg);
      font-family: inherit;
      font-size: 11.5px;
    }
    .rt-eval-field textarea {
      min-height: 64px;
      resize: vertical;
    }
  `;

  const DEFAULT_RUBRIC_LABELS = Object.freeze([
    'hallucination',
    'wrong_tool',
    'slow',
    'incomplete',
    'helpful',
    'accurate'
  ]);
  const MAX_ANN_NOTE_LEN = 4000;

  function normalizeAnnotationFilter(raw) {
    const s = String(raw || 'all').trim().toLowerCase();
    return ['all', 'annotated', 'positive', 'negative'].includes(s) ? s : 'all';
  }

  function makeAnnStepKey(cascadeId, stepIndex) {
    const c = String(cascadeId || '').trim().toLowerCase();
    if (!c || stepIndex === null || stepIndex === undefined || stepIndex === '' || typeof stepIndex === 'boolean') return '';
    const n = Number(stepIndex);
    if (!Number.isFinite(n) || n < 0) return '';
    return `${c}#${Math.floor(n)}`;
  }

  function classifyAnnSummarySentiment(sum) {
    if (!sum || typeof sum !== 'object') return '';
    if (sum.sentiment) return String(sum.sentiment);
    if (sum.booleanValue === false) return 'negative';
    if (sum.booleanValue === true) return 'positive';
    if (typeof sum.numericValue === 'number' && Number.isFinite(sum.numericValue)) {
      if (sum.numericValue <= 2) return 'negative';
      if (sum.numericValue >= 4) return 'positive';
    }
    const hasAny = sum.count > 0 || (Array.isArray(sum.labels) && sum.labels.length > 0) || Boolean(sum.note);
    return hasAny ? 'neutral' : '';
  }

  function buildAnnBadgeText(sum, rtT) {
    if (!sum || !(sum.count > 0 || sum.booleanValue !== null || sum.numericValue !== null || (sum.labels && sum.labels.length) || sum.note)) {
      return '';
    }
    const parts = [];
    if (sum.booleanValue === true) parts.push('👍');
    else if (sum.booleanValue === false) parts.push('👎');
    if (typeof sum.numericValue === 'number' && Number.isFinite(sum.numericValue)) {
      const is1to5 = sum.numericValue >= 1 && sum.numericValue <= 5 && Number.isInteger(sum.numericValue);
      parts.push(is1to5 ? `★${sum.numericValue}/5` : `★${sum.numericValue}`);
    }
    if (Array.isArray(sum.labels) && sum.labels.length > 0) {
      parts.push(sum.labels[0] + (sum.labels.length > 1 ? ` +${sum.labels.length - 1}` : ''));
    }
    if (sum.note && parts.length === 0) {
      parts.push(rtT('reqTable.annBadgeNote'));
    } else if (sum.note) {
      parts.push('✎');
    }
    return parts.join(' ');
  }

  function splitAnnotationSummaryBySource(sum) {
    if (!sum || typeof sum !== 'object') {
      return { humanSummary: null, judgeAnnotations: [] };
    }
    const list = Array.isArray(sum.annotations) ? sum.annotations.filter(Boolean) : [];
    if (list.length === 0) {
      return { humanSummary: sum, judgeAnnotations: [] };
    }
    const judgeAnnotations = list.filter((a) => String(a?.source || '').toLowerCase() === 'llm_judge');
    const humanAnnotations = list.filter((a) => String(a?.source || '').toLowerCase() !== 'llm_judge');
    if (judgeAnnotations.length === 0) {
      return { humanSummary: sum, judgeAnnotations: [] };
    }
    if (humanAnnotations.length === 0) {
      return { humanSummary: null, judgeAnnotations };
    }
    let booleanValue = null;
    let numericValue = null;
    let note = '';
    const labels = [];
    const seen = new Set();
    for (const ann of humanAnnotations) {
      if (booleanValue === null && typeof ann.booleanValue === 'boolean') booleanValue = ann.booleanValue;
      if (numericValue === null && typeof ann.numericValue === 'number' && Number.isFinite(ann.numericValue)) {
        numericValue = ann.numericValue;
      }
      if (!note && ann.note) note = ann.note;
      for (const lbl of ann.labels || []) {
        const k = String(lbl).toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          labels.push(lbl);
        }
      }
    }
    const humanSummary = {
      count: humanAnnotations.length,
      booleanValue,
      numericValue,
      labels,
      note,
      annotations: humanAnnotations
    };
    humanSummary.sentiment = classifyAnnSummarySentiment(humanSummary);
    return { humanSummary, judgeAnnotations };
  }

  function buildJudgeBadgeInfo(judgeAnnotations, rtT) {
    if (!Array.isArray(judgeAnnotations) || judgeAnnotations.length === 0) return null;
    const primary = judgeAnnotations[0];
    const parts = [rtT('reqTable.evalJudgeBadgePrefix')];
    if (primary.booleanValue === true) parts.push('👍');
    else if (primary.booleanValue === false) parts.push('👎');
    if (typeof primary.numericValue === 'number' && Number.isFinite(primary.numericValue)) {
      const is1to5 = primary.numericValue >= 1 && primary.numericValue <= 5 && Number.isInteger(primary.numericValue);
      parts.push(is1to5 ? `★${primary.numericValue}/5` : `★${primary.numericValue}`);
    }
    if (Array.isArray(primary.labels) && primary.labels.length > 0) {
      parts.push(primary.labels[0]);
    }
    if (judgeAnnotations.length > 1) {
      parts.push(`+${judgeAnnotations.length - 1}`);
    }
    const sentiment = classifyAnnSummarySentiment(primary);
    return {
      text: parts.join(' '),
      sentiment,
      title: String(primary.note || primary.scoreName || '')
    };
  }

  function createRequestsTable(container, options = {}) {
    if (!container) return null;
    const doc = options.document || container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const win = options.window || (typeof window !== 'undefined' ? window : null);
    if (!doc) return null;

    const sortMod = options.sortDropdownMod
      || (typeof rootScope !== 'undefined' ? rootScope.AGReqSortDropdown : null)
      || (typeof window !== 'undefined' ? window.AGReqSortDropdown : null);
    const ledgerFilterMod = options.ledgerFilterMod
      || (typeof globalThis !== 'undefined' ? globalThis.__AGLedgerFilter : null)
      || (typeof rootScope !== 'undefined' ? rootScope.__AGLedgerFilter : null)
      || (typeof require === 'function' ? (() => { try { return require('../../lib/meter-ledger-filter'); } catch { return null; } })() : null);

    const state = {
      statusFilter: options.initialStatusFilter || 'all',
      annotationFilter: normalizeAnnotationFilter(options.initialAnnotationFilter),
      sortBy: options.initialSortBy || 'time_desc',
      sourceFilter: normalizeSourceFilter(options.source),
      accountScope: options.accountScope || 'all',
      query: typeof options.initialQuery === 'string' ? options.initialQuery : '',
      models: Array.isArray(options.initialModels) ? options.initialModels.slice() : [],
      datePreset: options.initialDatePreset || 'all',
      startMs: Number.isFinite(Number(options.initialStartMs)) && Number(options.initialStartMs) > 0 ? Number(options.initialStartMs) : null,
      endMs: Number.isFinite(Number(options.initialEndMs)) && Number(options.initialEndMs) > 0 ? Number(options.initialEndMs) : null,
      minCostUsd: Number.isFinite(Number(options.initialMinCostUsd)) && Number(options.initialMinCostUsd) >= 0 ? Number(options.initialMinCostUsd) : null,
      maxCostUsd: Number.isFinite(Number(options.initialMaxCostUsd)) && Number(options.initialMaxCostUsd) >= 0 ? Number(options.initialMaxCostUsd) : null,
      minDurationMs: Number.isFinite(Number(options.initialMinDurationMs)) && Number(options.initialMinDurationMs) >= 0 ? Number(options.initialMinDurationMs) : null,
      maxDurationMs: Number.isFinite(Number(options.initialMaxDurationMs)) && Number(options.initialMaxDurationMs) >= 0 ? Number(options.initialMaxDurationMs) : null,
      minTokens: Number.isFinite(Number(options.initialMinTokens)) && Number(options.initialMinTokens) >= 0 ? Number(options.initialMinTokens) : null,
      maxTokens: Number.isFinite(Number(options.initialMaxTokens)) && Number(options.initialMaxTokens) >= 0 ? Number(options.initialMaxTokens) : null,
      maxCacheHitPct: Number.isFinite(Number(options.initialMaxCacheHitPct)) && Number(options.initialMaxCacheHitPct) >= 0 ? Number(options.initialMaxCacheHitPct) : null,
      filtersExpanded: Boolean(options.initialFiltersExpanded),
      pageOffset: 0,
      pageSize: Math.max(10, Number(options.pageSize) || SQLITE_PAGE_SIZE),
      remoteQueryActive: false,
      remoteLoading: false,
      expandedCallId: null,
      loadedCount: PAGE_STEP,
      scrollTop: 0,
      width: Number(options.initialWidth) || 0,
      hiddenCols: [],
      refreshBusy: false,
      pricingSyncBusy: false,
      exportBusy: false,
      exportMenuOpen: false,
      lang: options.lang || 'zh-CN',
      theme: options.theme || 'dark',
      maxRows: Math.min(MAX_RECORDS, Math.max(1, Number(options.maxRows) || MAX_RECORDS)),
      virtualize: options.virtualize === true,
      disposed: false
    };

    const annotationByCallKey = new Map();
    const annotationByStepKey = new Map();
    const annotationByUnboundStepKey = new Map();
    let annotationVersion = 0;
    let rubricLabels = DEFAULT_RUBRIC_LABELS.slice();
    let evaluatorTemplates = [];
    let evaluatorModels = [];
    let evaluatorRubrics = [{ configKey: 'user_feedback', name: 'User Feedback' }];
    let evaluatorMetaLoaded = false;
    let activeEvalRun = null;
    let evalPollTimer = null;
    let evalModalOpen = false;
    let evalModalTab = 'batch';
    let evalSelectedTemplateKey = 'builtin_correctness';
    let evalSelectedModelSlug = '';
    let evalBatchPreviewCount = null;

    const debounceMs = Number.isFinite(Number(options.debounceMs)) && Number(options.debounceMs) >= 0
      ? Number(options.debounceMs)
      : FILTER_DEBOUNCE_MS;
    let filterDebounceTimer = null;
    let querySeq = 0;
    const knownModelsSet = new Set();
    let remoteState = {
      active: false,
      records: [],
      totalCount: 0,
      offset: 0,
      limit: state.pageSize,
      hasMore: false,
      summaryStats: null,
      availableModels: []
    };

    function isUnboundOnlyStepSummary(sum) {
      return Boolean(
        sum &&
        Array.isArray(sum.annotations) &&
        sum.annotations.length > 0 &&
        sum.annotations.every((a) => !String(a?.callKey || '').trim())
      );
    }

    function applyAnnotationsPayload(payload, opts = {}) {
      if (!payload || typeof payload !== 'object') return;
      const merge = opts && opts.merge === true;
      const queriedCallKeys = Array.isArray(opts?.queriedCallKeys) ? opts.queriedCallKeys : null;
      const queriedStepKeys = Array.isArray(opts?.queriedStepKeys) ? opts.queriedStepKeys : null;
      if (payload.byCallKey && typeof payload.byCallKey === 'object') {
        if (!merge) {
          annotationByCallKey.clear();
        } else if (queriedCallKeys) {
          for (const ck of queriedCallKeys) {
            if (ck && !Object.hasOwn(payload.byCallKey, ck)) {
              annotationByCallKey.delete(ck);
            }
          }
        }
        for (const [k, v] of Object.entries(payload.byCallKey)) {
          if (k && v) annotationByCallKey.set(String(k), v);
        }
      }
      if (payload.byCascadeStep && typeof payload.byCascadeStep === 'object') {
        if (!merge) {
          annotationByStepKey.clear();
        } else if (queriedStepKeys) {
          for (const sk of queriedStepKeys) {
            const lowerSk = String(sk || '').toLowerCase();
            if (lowerSk && !Object.hasOwn(payload.byCascadeStep, lowerSk)) {
              annotationByStepKey.delete(lowerSk);
            }
          }
        }
        for (const [k, v] of Object.entries(payload.byCascadeStep)) {
          if (k && v) annotationByStepKey.set(String(k).toLowerCase(), v);
        }
      }
      if (payload.byUnboundCascadeStep && typeof payload.byUnboundCascadeStep === 'object') {
        if (!merge) {
          annotationByUnboundStepKey.clear();
        } else if (queriedStepKeys) {
          for (const sk of queriedStepKeys) {
            const lowerSk = String(sk || '').toLowerCase();
            if (lowerSk && !Object.hasOwn(payload.byUnboundCascadeStep, lowerSk)) {
              annotationByUnboundStepKey.delete(lowerSk);
            }
          }
        }
        for (const [k, v] of Object.entries(payload.byUnboundCascadeStep)) {
          if (k && v) annotationByUnboundStepKey.set(String(k).toLowerCase(), v);
        }
      } else if (payload.byCascadeStep && typeof payload.byCascadeStep === 'object') {
        if (!merge) {
          annotationByUnboundStepKey.clear();
        } else if (queriedStepKeys) {
          for (const sk of queriedStepKeys) {
            const lowerSk = String(sk || '').toLowerCase();
            if (lowerSk) annotationByUnboundStepKey.delete(lowerSk);
          }
        }
        for (const [k, v] of Object.entries(payload.byCascadeStep)) {
          if (k && v && isUnboundOnlyStepSummary(v)) {
            annotationByUnboundStepKey.set(String(k).toLowerCase(), v);
          }
        }
      }
      annotationVersion += 1;
    }

    function setLocalAnnotationSummary(callKey, cascadeId, stepIndex, summary) {
      const ck = String(callKey || '').trim();
      const sk = makeAnnStepKey(cascadeId, stepIndex);
      if (summary && (summary.count > 0 || summary.booleanValue !== null || summary.numericValue !== null || (summary.labels && summary.labels.length) || summary.note)) {
        if (ck) {
          annotationByCallKey.set(ck, summary);
        } else if (sk) {
          annotationByUnboundStepKey.set(sk, summary);
          annotationByStepKey.set(sk, summary);
        }
      } else {
        if (ck) {
          annotationByCallKey.delete(ck);
        } else if (sk) {
          annotationByUnboundStepKey.delete(sk);
          annotationByStepKey.delete(sk);
        }
      }
      annotationVersion += 1;
    }

    function getRecordAnnotationSummary(rec) {
      if (!rec || typeof rec !== 'object') return null;
      const ck = String(rec.callId || '').trim();
      const rk = getRecordKey(rec);
      if (ck && annotationByCallKey.has(ck)) return annotationByCallKey.get(ck);
      if (rk && annotationByCallKey.has(rk)) return annotationByCallKey.get(rk);
      const sk = makeAnnStepKey(rec.cascadeId || rec.sessionId || '', rec.stepIndex);
      if (sk) {
        if (annotationByUnboundStepKey.has(sk)) {
          return annotationByUnboundStepKey.get(sk);
        }
        if (!ck && annotationByStepKey.has(sk)) {
          return annotationByStepKey.get(sk);
        }
      }
      if (typeof options.getAnnotation === 'function') {
        return options.getAnnotation(rec) || null;
      }
      return null;
    }

    function broadcastAnnotationsUpdated(detail) {
      try {
        if (win && typeof win.dispatchEvent === 'function' && typeof win.CustomEvent === 'function') {
          win.dispatchEvent(new win.CustomEvent('ag:annotations-updated', { detail }));
        }
      } catch { }
    }

    let annFetchSeq = 0;
    let annConfigsLoaded = false;
    const hydratedAnnotationCallKeys = new Set();
    const hydratedAnnotationStepKeys = new Set();

    function collectAnnotationTargetsForRecords(recs) {
      const callKeySet = new Set();
      const stepKeySet = new Set();
      if (Array.isArray(recs)) {
        for (const rec of recs) {
          if (!rec || typeof rec !== 'object') continue;
          const ck = String(rec.callId || '').trim();
          const rk = getRecordKey(rec);
          if (ck && callKeySet.size < 500) callKeySet.add(ck);
          if (rk && callKeySet.size < 500) callKeySet.add(rk);
          const sk = makeAnnStepKey(rec.cascadeId || rec.sessionId || '', rec.stepIndex);
          if (sk && stepKeySet.size < 200) stepKeySet.add(sk);
        }
      }
      return {
        callKeys: Array.from(callKeySet),
        cascadeSteps: Array.from(stepKeySet)
      };
    }

    async function loadAnnotationsFromBackend(targetRecords = null) {
      if (state.disposed) return;
      const api = options.annotationsApi;
      if (!api || typeof api.list !== 'function') return;
      const mySeq = ++annFetchSeq;
      const recs = Array.isArray(targetRecords)
        ? targetRecords
        : (remoteState.active && Array.isArray(remoteState.records)
          ? remoteState.records
          : latestRecords);
      const { callKeys, cascadeSteps } = collectAnnotationTargetsForRecords(recs);
      const isTargeted = callKeys.length > 0 || cascadeSteps.length > 0;
      const query = isTargeted ? { callKeys, cascadeSteps, limit: 2000 } : { limit: 2000 };
      try {
        const res = await api.list(query);
        if (state.disposed || mySeq !== annFetchSeq) return;
        if (res && res.ok) {
          if (isTargeted) {
            applyAnnotationsPayload(res, {
              merge: true,
              queriedCallKeys: callKeys,
              queriedStepKeys: cascadeSteps
            });
            for (const ck of callKeys) hydratedAnnotationCallKeys.add(ck);
            for (const sk of cascadeSteps) hydratedAnnotationStepKeys.add(sk);
          } else {
            applyAnnotationsPayload(res, { merge: false });
          }
          render({ force: true, preserveScroll: true });
        }
      } catch { }
      if (!annConfigsLoaded && !state.disposed && typeof api.listConfigs === 'function') {
        annConfigsLoaded = true;
        try {
          const cfgRes = await api.listConfigs();
          if (state.disposed) return;
          const uf = Array.isArray(cfgRes?.configs)
            ? cfgRes.configs.find((c) => c && c.configKey === 'user_feedback')
            : null;
          const opts = uf?.spec?.categorical?.options;
          if (Array.isArray(opts) && opts.length > 0) {
            rubricLabels = opts.map((x) => String(x)).filter(Boolean);
          }
        } catch { }
      }
    }

    if (options.initialAnnotations) {
      applyAnnotationsPayload(options.initialAnnotations);
    }

    const onExternalAnnotationsUpdated = (ev) => {
      if (state.disposed) return;
      const d = ev?.detail;
      if (d && d.sourceId === hostEl) return;
      if (d && d.byCallKey) {
        applyAnnotationsPayload(d);
        if (remoteState.active && state.annotationFilter !== 'all' && typeof options.onQueryLedger === 'function') {
          void runRemoteQuery();
        } else {
          render({ force: true, preserveScroll: true });
        }
      } else if (d && (d.callKey || d.cascadeId)) {
        setLocalAnnotationSummary(d.callKey, d.cascadeId, d.stepIndex, d.summary || null);
        if (remoteState.active && state.annotationFilter !== 'all' && typeof options.onQueryLedger === 'function') {
          void runRemoteQuery();
        } else {
          render({ force: true, preserveScroll: true });
        }
      } else {
        void loadAnnotationsFromBackend();
      }
    };
    win?.addEventListener?.('ag:annotations-updated', onExternalAnnotationsUpdated);

    let toastTimer = null;
    const copyResetTimers = new Set();
    let toastState = null;
    let latestRecords = [];
    let latestRenderedRows = [];
    let latestVisibleKeys = [];
    let latestRenderedMetaSig = '';
    let latestPricingSig = '';
    let latestRowCount = 0;
    let latestTotalMatchCount = 0;
    let latestRenderSig = '';
    let latestVirtualRangeKey = '';
    let filterSortCache = { sig: '', result: null };
    const rowNodeCache = new Map();
    const perfStats = {
      sortCount: 0,
      sortCacheHits: 0,
      domRebuildCount: 0,
      renderSkipCount: 0,
      incrementalPrependCount: 0,
      rowReuseCount: 0,
      rowCreateCount: 0,
      inPlacePatchCount: 0,
      largeListOptimized: false,
      virtualWindowActive: false,
      virtualWindowRange: [0, 0]
    };

    const hostEl = doc.createElement('div');
    hostEl.className = 'ag-requests-table-host';
    hostEl.setAttribute('data-ag-requests-table', 'true');
    hostEl.setAttribute('data-theme', state.theme);
    container.appendChild(hostEl);

    const shadow = typeof hostEl.attachShadow === 'function'
      ? hostEl.attachShadow({ mode: 'open' })
      : hostEl;

    const styleEl = doc.createElement('style');
    styleEl.textContent = REQUESTS_TABLE_CSS + (typeof AG_UI_FEEDBACK_CSS === 'string' ? ('\n' + AG_UI_FEEDBACK_CSS) : '');
    shadow.appendChild(styleEl);

    const rootEl = doc.createElement('div');
    rootEl.className = 'rt-root';
    rootEl.setAttribute('data-theme', state.theme);
    shadow.appendChild(rootEl);

    const toolbarEl = doc.createElement('div');
    toolbarEl.className = 'rt-toolbar';

    const summaryEl = doc.createElement('div');
    summaryEl.className = 'rt-summary';
    summaryEl.setAttribute('data-rt-summary', 'true');

    const actionsEl = doc.createElement('div');
    actionsEl.className = 'rt-actions';

    const rtT = (key, vars = null) => rtTranslate(state.lang, key, vars);
    const rtIsSecondClickToggleDismissEnabled = () => {
      try {
        const ls = win?.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null);
        return !ls || ls.getItem('ag_second_click_toggle_dismiss_enabled') !== 'false';
      } catch {
        return true;
      }
    };

    const filterSeg = doc.createElement('div');
    filterSeg.className = 'rt-seg';
    filterSeg.setAttribute('role', 'group');
    filterSeg.setAttribute('aria-label', rtT('reqTable.filterAria'));
    const FILTER_KEYS = [
      ['all', 'reqTable.filterAll'],
      ['success', 'reqTable.filterSuccess'],
      ['error', 'reqTable.filterError']
    ];
    const filterBtns = {};
    for (const [fk, i18nKey] of FILTER_KEYS) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'rt-seg-btn';
      btn.setAttribute('data-rt-filter', fk);
      btn.setAttribute('aria-pressed', state.statusFilter === fk ? 'true' : 'false');
      btn.textContent = rtT(i18nKey);
      btn.addEventListener('click', () => {
        const nextFk = (fk !== 'all' && state.statusFilter === fk && rtIsSecondClickToggleDismissEnabled())
          ? 'all'
          : fk;
        if (state.statusFilter === nextFk) return;
        state.statusFilter = nextFk;
        state.loadedCount = PAGE_STEP;
        state.pageOffset = 0;
        syncFilterButtons();
        applyFiltersNow({ preserveScroll: false, reuseSortCache: true });
      });
      filterBtns[fk] = btn;
      filterSeg.appendChild(btn);
    }
    if (typeof ensureUiFeedbackStyles === 'function') ensureUiFeedbackStyles(shadow);
    const attachRtGlider = (typeof attachMagneticSegmentedGlider === 'function' && attachMagneticSegmentedGlider)
      || globalThis?.attachMagneticSegmentedGlider
      || null;
    if (attachRtGlider) attachRtGlider(filterSeg, '.rt-seg-btn');

    const annFilterSeg = doc.createElement('div');
    annFilterSeg.className = 'rt-seg';
    annFilterSeg.setAttribute('role', 'group');
    annFilterSeg.setAttribute('data-rt-ann-filter-seg', 'true');
    annFilterSeg.setAttribute('aria-label', rtT('reqTable.annFilterAria'));
    const ANN_FILTER_KEYS = [
      ['all', 'reqTable.annFilterAll'],
      ['annotated', 'reqTable.annFilterAnnotated'],
      ['positive', 'reqTable.annFilterPositive'],
      ['negative', 'reqTable.annFilterNegative']
    ];
    const annFilterBtns = {};
    for (const [afk, i18nKey] of ANN_FILTER_KEYS) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'rt-seg-btn';
      btn.setAttribute('data-rt-ann-filter', afk);
      btn.setAttribute('aria-pressed', state.annotationFilter === afk ? 'true' : 'false');
      btn.textContent = rtT(i18nKey);
      btn.addEventListener('click', () => {
        const nextAfk = (afk !== 'all' && state.annotationFilter === afk && rtIsSecondClickToggleDismissEnabled())
          ? 'all'
          : afk;
        if (state.annotationFilter === nextAfk) return;
        state.annotationFilter = nextAfk;
        state.loadedCount = PAGE_STEP;
        state.pageOffset = 0;
        syncFilterButtons();
        applyFiltersNow({ preserveScroll: false, reuseSortCache: true });
      });
      annFilterBtns[afk] = btn;
      annFilterSeg.appendChild(btn);
    }
    if (attachRtGlider) attachRtGlider(annFilterSeg, '.rt-seg-btn');

    const sortSlot = doc.createElement('div');
    sortSlot.className = 'rt-sort-slot';
    sortSlot.setAttribute('data-rt-sort-slot', 'true');

    let sortCtrl = null;
    if (sortMod && typeof sortMod.createReqSortDropdownController === 'function') {
      sortCtrl = sortMod.createReqSortDropdownController({
        document: doc,
        lang: state.lang,
        initialSort: state.sortBy,
        options: EXTENDED_SORT_OPTIONS,
        onChange: (nextSort) => {
          if (state.sortBy === nextSort) return;
          state.sortBy = nextSort;
          state.pageOffset = 0;
          applyFiltersNow({ preserveScroll: true, reuseSortCache: true });
        }
      });
      sortCtrl.mount(sortSlot, shadow);
    }

    const syncPriceBtn = doc.createElement('button');
    syncPriceBtn.type = 'button';
    syncPriceBtn.className = 'rt-btn';
    syncPriceBtn.setAttribute('data-rt-action', 'sync-pricing');
    syncPriceBtn.textContent = rtT('reqTable.syncPrice');

    const exportWrap = doc.createElement('div');
    exportWrap.className = 'rt-export-wrap';
    exportWrap.setAttribute('data-rt-export-wrap', 'true');

    const exportBtn = doc.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'rt-btn';
    exportBtn.setAttribute('data-rt-action', 'export');
    exportBtn.setAttribute('aria-haspopup', 'menu');
    exportBtn.setAttribute('aria-expanded', 'false');
    const exportBtnLabel = doc.createElement('span');
    exportBtnLabel.textContent = rtT('reqTable.export');
    const exportCaret = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    exportCaret.setAttribute('viewBox', '0 0 12 12');
    exportCaret.setAttribute('fill', 'none');
    exportCaret.setAttribute('stroke', 'currentColor');
    exportCaret.setAttribute('stroke-width', '1.6');
    exportCaret.setAttribute('stroke-linecap', 'round');
    exportCaret.setAttribute('stroke-linejoin', 'round');
    exportCaret.setAttribute('class', 'rt-export-caret');
    exportCaret.setAttribute('aria-hidden', 'true');
    const exportCaretPath = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    exportCaretPath.setAttribute('d', 'M3 4.5 6 7.5 9 4.5');
    exportCaret.appendChild(exportCaretPath);
    exportBtn.appendChild(exportBtnLabel);
    exportBtn.appendChild(exportCaret);

    const exportMenu = doc.createElement('div');
    exportMenu.className = 'rt-export-menu';
    exportMenu.setAttribute('role', 'menu');
    exportMenu.setAttribute('data-rt-export-menu', 'true');
    exportMenu.hidden = true;

    const exportCsvBtn = doc.createElement('button');
    exportCsvBtn.type = 'button';
    exportCsvBtn.className = 'rt-export-opt';
    exportCsvBtn.setAttribute('role', 'menuitem');
    exportCsvBtn.setAttribute('data-rt-export', 'csv');
    exportCsvBtn.textContent = rtT('reqTable.exportCsv');

    const exportJsonBtn = doc.createElement('button');
    exportJsonBtn.type = 'button';
    exportJsonBtn.className = 'rt-export-opt';
    exportJsonBtn.setAttribute('role', 'menuitem');
    exportJsonBtn.setAttribute('data-rt-export', 'json');
    exportJsonBtn.textContent = rtT('reqTable.exportJson');

    exportMenu.appendChild(exportCsvBtn);
    exportMenu.appendChild(exportJsonBtn);
    exportWrap.appendChild(exportBtn);
    exportWrap.appendChild(exportMenu);

    const refreshBtn = doc.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'rt-btn rt-btn-icon';
    refreshBtn.setAttribute('data-rt-action', 'refresh');
    refreshBtn.setAttribute('aria-label', rtT('reqTable.refresh'));
    refreshBtn.title = rtT('reqTable.refresh');
    const refreshSvg = createRefreshSvg(doc);
    refreshBtn.appendChild(refreshSvg);

    const searchWrap = doc.createElement('div');
    searchWrap.className = 'rt-search-wrap';
    const searchIcon = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    searchIcon.setAttribute('viewBox', '0 0 16 16');
    searchIcon.setAttribute('fill', 'none');
    searchIcon.setAttribute('stroke', 'currentColor');
    searchIcon.setAttribute('stroke-width', '1.6');
    searchIcon.setAttribute('class', 'rt-search-icon');
    searchIcon.setAttribute('aria-hidden', 'true');
    const searchCircle = doc.createElementNS('http://www.w3.org/2000/svg', 'circle');
    searchCircle.setAttribute('cx', '7');
    searchCircle.setAttribute('cy', '7');
    searchCircle.setAttribute('r', '4.5');
    const searchLine = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    searchLine.setAttribute('d', 'M10.5 10.5 14 14');
    searchIcon.appendChild(searchCircle);
    searchIcon.appendChild(searchLine);
    const searchInput = doc.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'rt-search-input';
    searchInput.setAttribute('data-rt-search', 'true');
    searchInput.placeholder = rtT('reqTable.searchPlaceholder');
    searchInput.value = state.query;
    const searchKbd = doc.createElement('span');
    searchKbd.className = 'rt-search-kbd';
    searchKbd.textContent = '/';
    searchWrap.appendChild(searchIcon);
    searchWrap.appendChild(searchInput);
    searchWrap.appendChild(searchKbd);

    const filterToggleBtn = doc.createElement('button');
    filterToggleBtn.type = 'button';
    filterToggleBtn.className = 'rt-btn';
    filterToggleBtn.setAttribute('data-rt-action', 'toggle-filters');
    filterToggleBtn.setAttribute('aria-expanded', state.filtersExpanded ? 'true' : 'false');
    const filterToggleLabel = doc.createElement('span');
    filterToggleLabel.textContent = rtT('reqTable.filtersBtn');
    const filterBadgeEl = doc.createElement('span');
    filterBadgeEl.className = 'rt-filter-badge';
    filterBadgeEl.setAttribute('data-rt-filter-badge', 'true');
    filterBadgeEl.hidden = true;
    filterToggleBtn.appendChild(filterToggleLabel);
    filterToggleBtn.appendChild(filterBadgeEl);

    actionsEl.appendChild(searchWrap);
    actionsEl.appendChild(filterToggleBtn);
    actionsEl.appendChild(filterSeg);
    actionsEl.appendChild(annFilterSeg);
    actionsEl.appendChild(sortSlot);
    actionsEl.appendChild(syncPriceBtn);
    actionsEl.appendChild(exportWrap);

    const evalToolbarBtn = doc.createElement('button');
    evalToolbarBtn.type = 'button';
    evalToolbarBtn.className = 'rt-btn';
    evalToolbarBtn.setAttribute('data-rt-action', 'open-evaluator');
    evalToolbarBtn.textContent = rtT('reqTable.evalToolbarBtn');
    actionsEl.appendChild(evalToolbarBtn);

    actionsEl.appendChild(refreshBtn);

    toolbarEl.appendChild(summaryEl);
    toolbarEl.appendChild(actionsEl);
    rootEl.appendChild(toolbarEl);

    const evalProgressEl = doc.createElement('div');
    evalProgressEl.className = 'rt-eval-progress';
    evalProgressEl.setAttribute('data-rt-eval-progress', 'true');
    evalProgressEl.hidden = true;
    const evalProgressText = doc.createElement('span');
    evalProgressText.setAttribute('data-rt-eval-progress-text', 'true');
    const evalProgressBar = doc.createElement('div');
    evalProgressBar.className = 'rt-eval-progress-bar';
    const evalProgressFill = doc.createElement('div');
    evalProgressFill.className = 'rt-eval-progress-fill';
    evalProgressBar.appendChild(evalProgressFill);
    const evalCancelBtn = doc.createElement('button');
    evalCancelBtn.type = 'button';
    evalCancelBtn.className = 'rt-ann-btn is-neg';
    evalCancelBtn.setAttribute('data-rt-eval-cancel', 'true');
    evalCancelBtn.textContent = rtT('reqTable.evalBatchCancel');
    evalProgressEl.appendChild(evalProgressText);
    evalProgressEl.appendChild(evalProgressBar);
    evalProgressEl.appendChild(evalCancelBtn);
    rootEl.appendChild(evalProgressEl);

    const evalModalBackdrop = doc.createElement('div');
    evalModalBackdrop.className = 'rt-eval-modal-backdrop';
    evalModalBackdrop.setAttribute('data-rt-eval-modal', 'true');
    evalModalBackdrop.hidden = true;
    const evalModalBox = doc.createElement('div');
    evalModalBox.className = 'rt-eval-modal';
    evalModalBox.addEventListener('click', (ev) => ev.stopPropagation());
    evalModalBackdrop.appendChild(evalModalBox);
    rootEl.appendChild(evalModalBackdrop);

    function stopEvalRunPolling() {
      if (evalPollTimer) {
        clearInterval(evalPollTimer);
        evalPollTimer = null;
      }
    }

    function renderEvalProgressBar() {
      if (!activeEvalRun) {
        evalProgressEl.hidden = true;
        return;
      }
      const total = Math.max(0, Number(activeEvalRun.totalCount) || 0);
      const done = Math.max(0, Number(activeEvalRun.completedCount) || 0);
      const failed = Math.max(0, Number(activeEvalRun.failedCount) || 0);
      const processed = done + failed;
      const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 100;
      const isRunning = activeEvalRun.status === 'running' || activeEvalRun.status === 'pending';
      evalProgressEl.hidden = false;
      evalProgressFill.style.width = `${pct}%`;
      evalProgressText.textContent = isRunning
        ? rtT('reqTable.evalBatchProgress', { done, total, failed })
        : rtT('reqTable.evalBatchDone', { done, total, failed });
      evalCancelBtn.hidden = !isRunning;
      evalCancelBtn.textContent = rtT('reqTable.evalBatchCancel');
    }

    async function loadEvaluatorMetadata(force = false) {
      if (evaluatorMetaLoaded && !force) return;
      const api = options.annotationsApi;
      if (!api) return;
      try {
        const [tplRes, modelRes, cfgRes] = await Promise.all([
          typeof api.listTemplates === 'function' ? api.listTemplates() : null,
          typeof api.listEvaluatorModels === 'function' ? api.listEvaluatorModels() : null,
          typeof api.listConfigs === 'function' ? api.listConfigs() : null
        ]);
        if (state.disposed) return;
        if (tplRes?.ok && Array.isArray(tplRes.templates) && tplRes.templates.length > 0) {
          evaluatorTemplates = tplRes.templates.slice();
          if (!evaluatorTemplates.some((t) => t.templateKey === evalSelectedTemplateKey)) {
            evalSelectedTemplateKey = evaluatorTemplates[0].templateKey;
          }
        }
        if (modelRes?.ok && Array.isArray(modelRes.models)) {
          evaluatorModels = modelRes.models.slice();
        }
        if (cfgRes?.ok && Array.isArray(cfgRes.configs) && cfgRes.configs.length > 0) {
          evaluatorRubrics = cfgRes.configs.slice();
        }
        evaluatorMetaLoaded = true;
      } catch { }
    }

    async function pollActiveEvalRunOnce() {
      if (state.disposed || !activeEvalRun?.runId) {
        stopEvalRunPolling();
        return;
      }
      if (doc && doc.hidden) return;
      const api = options.annotationsApi;
      if (!api || typeof api.getEvaluationRun !== 'function') {
        stopEvalRunPolling();
        return;
      }
      try {
        const res = await api.getEvaluationRun(activeEvalRun.runId);
        if (state.disposed) return;
        if (res?.ok && res.run) {
          activeEvalRun = res.run;
          renderEvalProgressBar();
          if (res.run.status !== 'running' && res.run.status !== 'pending') {
            stopEvalRunPolling();
            if (typeof api.list === 'function') {
              void loadAnnotationsFromBackend();
            }
          }
        }
      } catch { }
    }

    function startEvalRunPolling(runObj) {
      activeEvalRun = runObj;
      renderEvalProgressBar();
      stopEvalRunPolling();
      if (!runObj || (runObj.status !== 'running' && runObj.status !== 'pending')) {
        return;
      }
      evalPollTimer = setInterval(() => {
        void pollActiveEvalRunOnce();
      }, 1000);
      if (evalPollTimer && typeof evalPollTimer.unref === 'function') {
        evalPollTimer.unref();
      }
    }

    evalCancelBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (!activeEvalRun?.runId) return;
      const api = options.annotationsApi;
      if (!api || typeof api.cancelEvaluationRun !== 'function') return;
      try {
        const res = await api.cancelEvaluationRun(activeEvalRun.runId);
        if (res?.ok && res.run) {
          activeEvalRun = res.run;
          stopEvalRunPolling();
          renderEvalProgressBar();
          showToast('ok', rtT('reqTable.evalBatchCanceled'));
        }
      } catch { }
    });

    function closeEvalModal() {
      evalModalOpen = false;
      evalModalBackdrop.hidden = true;
    }
    evalModalBackdrop.addEventListener('click', closeEvalModal);

    async function refreshBatchPreviewCount() {
      const api = options.annotationsApi;
      const filterPayload = getEffectiveFilterPayload();
      if (api && typeof api.previewBatchEvaluation === 'function') {
        try {
          const res = await api.previewBatchEvaluation({ filter: filterPayload });
          if (res?.ok && Number.isFinite(Number(res.estimatedCount))) {
            evalBatchPreviewCount = Number(res.estimatedCount);
            return;
          }
        } catch { }
      }
      evalBatchPreviewCount = remoteState.active ? remoteState.totalCount : latestTotalMatchCount;
    }

    function renderEvalModal() {
      evalModalBox.textContent = '';
      const head = doc.createElement('div');
      head.className = 'rt-eval-modal-head';
      const title = doc.createElement('div');
      title.className = 'rt-eval-modal-title';
      title.textContent = rtT('reqTable.evalModalTitle');
      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'rt-ann-btn';
      closeBtn.setAttribute('data-rt-eval-modal-close', 'true');
      closeBtn.textContent = rtT('reqTable.evalClose');
      closeBtn.addEventListener('click', closeEvalModal);
      head.appendChild(title);
      head.appendChild(closeBtn);
      evalModalBox.appendChild(head);

      const tabs = doc.createElement('div');
      tabs.className = 'rt-eval-tabs';
      const batchTabBtn = doc.createElement('button');
      batchTabBtn.type = 'button';
      batchTabBtn.className = `rt-ann-btn${evalModalTab === 'batch' ? ' is-active' : ''}`;
      batchTabBtn.setAttribute('data-rt-eval-tab', 'batch');
      batchTabBtn.textContent = rtT('reqTable.evalTabBatch');
      batchTabBtn.addEventListener('click', async () => {
        evalModalTab = 'batch';
        await refreshBatchPreviewCount();
        renderEvalModal();
      });
      const tplTabBtn = doc.createElement('button');
      tplTabBtn.type = 'button';
      tplTabBtn.className = `rt-ann-btn${evalModalTab === 'templates' ? ' is-active' : ''}`;
      tplTabBtn.setAttribute('data-rt-eval-tab', 'templates');
      tplTabBtn.textContent = rtT('reqTable.evalTabTemplates');
      tplTabBtn.addEventListener('click', () => {
        evalModalTab = 'templates';
        renderEvalModal();
      });
      tabs.appendChild(batchTabBtn);
      tabs.appendChild(tplTabBtn);
      evalModalBox.appendChild(tabs);

      const templates = evaluatorTemplates.length > 0
        ? evaluatorTemplates
        : [{ templateKey: 'builtin_correctness', name: 'Correctness', configKey: 'user_feedback', userPromptTemplate: '{{input}}\n{{output}}', systemPrompt: '', isBuiltin: true }];

      if (evalModalTab === 'batch') {
        const tplField = doc.createElement('div');
        tplField.className = 'rt-eval-field';
        const tplLbl = doc.createElement('label');
        tplLbl.textContent = rtT('reqTable.evalTemplateLbl');
        const tplSel = doc.createElement('select');
        tplSel.setAttribute('data-rt-eval-batch-template', 'true');
        for (const t of templates) {
          const opt = doc.createElement('option');
          opt.value = t.templateKey;
          opt.textContent = t.name || t.templateKey;
          if (t.templateKey === evalSelectedTemplateKey) opt.selected = true;
          tplSel.appendChild(opt);
        }
        tplSel.value = evalSelectedTemplateKey;
        tplSel.addEventListener('change', () => { evalSelectedTemplateKey = tplSel.value; });
        tplField.appendChild(tplLbl);
        tplField.appendChild(tplSel);
        evalModalBox.appendChild(tplField);

        const modelField = doc.createElement('div');
        modelField.className = 'rt-eval-field';
        const modelLbl = doc.createElement('label');
        modelLbl.textContent = rtT('reqTable.evalModelLbl');
        const modelSel = doc.createElement('select');
        modelSel.setAttribute('data-rt-eval-batch-model', 'true');
        const defOpt = doc.createElement('option');
        defOpt.value = '';
        defOpt.textContent = rtT('reqTable.evalModelDefault');
        modelSel.appendChild(defOpt);
        for (const m of evaluatorModels) {
          const opt = doc.createElement('option');
          opt.value = m.slug || m.id;
          opt.textContent = m.label ? `${m.label} (${m.providerName || m.slug})` : (m.slug || m.id);
          if (opt.value === evalSelectedModelSlug) opt.selected = true;
          modelSel.appendChild(opt);
        }
        modelSel.value = evalSelectedModelSlug;
        modelSel.addEventListener('change', () => { evalSelectedModelSlug = modelSel.value; });
        modelField.appendChild(modelLbl);
        modelField.appendChild(modelSel);
        evalModalBox.appendChild(modelField);

        const previewEl = doc.createElement('div');
        previewEl.setAttribute('data-rt-eval-batch-preview', 'true');
        previewEl.textContent = rtT('reqTable.evalBatchPreview', { n: evalBatchPreviewCount ?? latestTotalMatchCount });
        evalModalBox.appendChild(previewEl);

        const foot = doc.createElement('div');
        foot.className = 'rt-ann-actions';
        const startBtn = doc.createElement('button');
        startBtn.type = 'button';
        startBtn.className = 'rt-ann-btn is-active';
        startBtn.setAttribute('data-rt-eval-batch-start', 'true');
        startBtn.textContent = rtT('reqTable.evalBatchStart');
        startBtn.addEventListener('click', async () => {
          const api = options.annotationsApi;
          if (!api || typeof api.startBatchEvaluation !== 'function') return;
          startBtn.disabled = true;
          try {
            const res = await api.startBatchEvaluation({
              templateKey: evalSelectedTemplateKey,
              modelSlug: evalSelectedModelSlug,
              filter: getEffectiveFilterPayload()
            });
            if (res?.ok && res.run) {
              closeEvalModal();
              startEvalRunPolling(res.run);
              showToast('ok', rtT('reqTable.evalBatchStarted', { n: res.run.totalCount || 0 }));
            } else {
              showToast('err', rtT('reqTable.evalFail', { err: res?.message || res?.error || rtT('common.unknownError') }));
            }
          } catch (err) {
            showToast('err', rtT('reqTable.evalFail', { err: err?.message || rtT('common.unknownError') }));
          } finally {
            startBtn.disabled = false;
          }
        });
        foot.appendChild(startBtn);
        evalModalBox.appendChild(foot);
        return;
      }

      // Template editor tab
      const currentTpl = templates.find((t) => t.templateKey === evalSelectedTemplateKey) || templates[0];
      const pickerRow = doc.createElement('div');
      pickerRow.className = 'rt-eval-controls';
      const pickSel = doc.createElement('select');
      pickSel.className = 'rt-eval-select';
      pickSel.setAttribute('data-rt-eval-tpl-select', 'true');
      for (const t of templates) {
        const opt = doc.createElement('option');
        opt.value = t.templateKey;
        opt.textContent = t.name || t.templateKey;
        if (t.templateKey === currentTpl.templateKey) opt.selected = true;
        pickSel.appendChild(opt);
      }
      pickSel.value = currentTpl.templateKey;
      const newTplBtn = doc.createElement('button');
      newTplBtn.type = 'button';
      newTplBtn.className = 'rt-ann-btn';
      newTplBtn.setAttribute('data-rt-eval-tpl-new', 'true');
      newTplBtn.textContent = rtT('reqTable.evalTplNew');
      pickerRow.appendChild(pickSel);
      pickerRow.appendChild(newTplBtn);
      evalModalBox.appendChild(pickerRow);

      const mkField = (lblKey, tag, attrs, val) => {
        const wrap = doc.createElement('div');
        wrap.className = 'rt-eval-field';
        const l = doc.createElement('label');
        l.textContent = rtT(lblKey);
        const inp = doc.createElement(tag);
        for (const [ak, av] of Object.entries(attrs || {})) inp.setAttribute(ak, av);
        if (val !== undefined) inp.value = String(val || '');
        wrap.appendChild(l);
        wrap.appendChild(inp);
        evalModalBox.appendChild(wrap);
        return inp;
      };

      const keyInp = mkField('reqTable.evalTplKey', 'input', { type: 'text', 'data-rt-eval-tpl-key': 'true' }, currentTpl.templateKey);
      const nameInp = mkField('reqTable.evalTplName', 'input', { type: 'text', 'data-rt-eval-tpl-name': 'true' }, currentTpl.name);

      const rubricSel = mkField('reqTable.evalTplRubric', 'select', { 'data-rt-eval-tpl-rubric': 'true' });
      for (const rc of evaluatorRubrics) {
        const opt = doc.createElement('option');
        opt.value = rc.configKey;
        opt.textContent = rc.name || rc.configKey;
        if (rc.configKey === currentTpl.configKey) opt.selected = true;
        rubricSel.appendChild(opt);
      }
      rubricSel.value = currentTpl.configKey || 'user_feedback';

      const tplModelSel = mkField('reqTable.evalModelLbl', 'select', { 'data-rt-eval-tpl-model': 'true' });
      const defModelOpt = doc.createElement('option');
      defModelOpt.value = '';
      defModelOpt.textContent = rtT('reqTable.evalModelDefault');
      tplModelSel.appendChild(defModelOpt);
      for (const m of evaluatorModels) {
        const opt = doc.createElement('option');
        opt.value = m.slug || m.id;
        opt.textContent = m.label || m.slug || m.id;
        if (opt.value === currentTpl.modelSlug) opt.selected = true;
        tplModelSel.appendChild(opt);
      }
      tplModelSel.value = currentTpl.modelSlug || '';

      const sysInp = mkField('reqTable.evalTplSystem', 'textarea', { 'data-rt-eval-tpl-system': 'true' }, currentTpl.systemPrompt);
      const userInp = mkField('reqTable.evalTplPrompt', 'textarea', { 'data-rt-eval-tpl-prompt': 'true' }, currentTpl.userPromptTemplate);

      pickSel.addEventListener('change', () => {
        evalSelectedTemplateKey = pickSel.value;
        renderEvalModal();
      });
      newTplBtn.addEventListener('click', () => {
        keyInp.value = `custom_judge_${Date.now().toString(36)}`;
        nameInp.value = '';
        rubricSel.value = 'user_feedback';
        tplModelSel.value = '';
        sysInp.value = '';
        userInp.value = 'Evaluate the response:\n{{input}}\n{{output}}\nReturn JSON {"booleanValue":true,"numericValue":5,"labels":[],"reasoning":""}.';
      });

      const foot = doc.createElement('div');
      foot.className = 'rt-ann-actions';
      if (!currentTpl.isBuiltin) {
        const delTplBtn = doc.createElement('button');
        delTplBtn.type = 'button';
        delTplBtn.className = 'rt-ann-btn is-neg';
        delTplBtn.setAttribute('data-rt-eval-tpl-delete', 'true');
        delTplBtn.textContent = rtT('reqTable.evalTplDelete');
        delTplBtn.addEventListener('click', async () => {
          const api = options.annotationsApi;
          if (!api || typeof api.deleteTemplate !== 'function') return;
          const res = await api.deleteTemplate(currentTpl.templateKey);
          if (res?.ok) {
            await loadEvaluatorMetadata(true);
            showToast('ok', rtT('reqTable.evalTplDeleted'));
            renderEvalModal();
          } else {
            showToast('err', rtT('reqTable.evalFail', { err: res?.error || rtT('common.unknownError') }));
          }
        });
        foot.appendChild(delTplBtn);
      }
      const saveTplBtn = doc.createElement('button');
      saveTplBtn.type = 'button';
      saveTplBtn.className = 'rt-ann-btn is-active';
      saveTplBtn.setAttribute('data-rt-eval-tpl-save', 'true');
      saveTplBtn.textContent = rtT('reqTable.evalTplSave');
      saveTplBtn.addEventListener('click', async () => {
        const api = options.annotationsApi;
        if (!api || typeof api.upsertTemplate !== 'function') return;
        const res = await api.upsertTemplate({
          templateKey: keyInp.value,
          name: nameInp.value,
          configKey: rubricSel.value,
          modelSlug: tplModelSel.value,
          systemPrompt: sysInp.value,
          userPromptTemplate: userInp.value
        });
        if (res?.ok && res.template) {
          evalSelectedTemplateKey = res.template.templateKey;
          await loadEvaluatorMetadata(true);
          showToast('ok', rtT('reqTable.evalTplSaved'));
          renderEvalModal();
        } else {
          showToast('err', rtT('reqTable.evalFail', { err: res?.error || rtT('common.unknownError') }));
        }
      });
      foot.appendChild(saveTplBtn);
      evalModalBox.appendChild(foot);
    }

    evalToolbarBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      evalModalOpen = true;
      evalModalBackdrop.hidden = false;
      await loadEvaluatorMetadata(true);
      await refreshBatchPreviewCount();
      if (!state.disposed && evalModalOpen) {
        renderEvalModal();
      }
    });

    const filterBarEl = doc.createElement('div');
    filterBarEl.className = 'rt-filter-bar';
    filterBarEl.setAttribute('data-rt-filter-bar', 'true');
    filterBarEl.hidden = !state.filtersExpanded;

    const filterControlsRow = doc.createElement('div');
    filterControlsRow.className = 'rt-filter-controls';

    const filterFacetsWrap = doc.createElement('div');
    filterFacetsWrap.className = 'rt-filter-facets';

    const modelSelect = doc.createElement('select');
    modelSelect.className = 'rt-filter-select';
    modelSelect.setAttribute('data-rt-filter-model', 'true');
    modelSelect.setAttribute('aria-label', rtT('reqTable.colModel'));

    const dateSelect = doc.createElement('select');
    dateSelect.className = 'rt-filter-select';
    dateSelect.setAttribute('data-rt-filter-date', 'true');
    const DATE_PRESET_OPTS = [
      ['all', 'reqTable.filterDateAll'],
      ['24h', 'reqTable.filterDate24h'],
      ['7d', 'reqTable.filterDate7d'],
      ['30d', 'reqTable.filterDate30d']
    ];
    for (const [val, i18nKey] of DATE_PRESET_OPTS) {
      const opt = doc.createElement('option');
      opt.value = val;
      opt.textContent = rtT(i18nKey);
      dateSelect.appendChild(opt);
    }
    dateSelect.value = state.datePreset;

    const facetSep = doc.createElement('span');
    facetSep.className = 'rt-filter-sep';

    const makeThresholdBox = (labelKey, attrName, placeholder, unitSuffix = '') => {
      const box = doc.createElement('label');
      box.className = 'rt-threshold-box';
      const lbl = doc.createElement('span');
      lbl.textContent = rtT(labelKey);
      const inp = doc.createElement('input');
      inp.type = 'text';
      inp.inputMode = 'decimal';
      inp.className = 'rt-threshold-input';
      inp.setAttribute(attrName, 'true');
      inp.placeholder = placeholder;
      box.appendChild(lbl);
      box.appendChild(inp);
      if (unitSuffix) {
        const u = doc.createElement('span');
        u.textContent = unitSuffix;
        box.appendChild(u);
      }
      return { box, lbl, inp };
    };

    const minCostCtrl = makeThresholdBox('reqTable.filterCostMin', 'data-rt-filter-min-cost', '0.05', '$');
    const minDurCtrl = makeThresholdBox('reqTable.filterDurMin', 'data-rt-filter-min-dur', '3', 's');
    const maxCacheCtrl = makeThresholdBox('reqTable.filterCacheMax', 'data-rt-filter-max-cache', '60', '%');

    if (state.minCostUsd !== null) minCostCtrl.inp.value = String(state.minCostUsd);
    if (state.minDurationMs !== null) minDurCtrl.inp.value = String(Number((state.minDurationMs / 1000).toFixed(2)));
    if (state.maxCacheHitPct !== null) maxCacheCtrl.inp.value = String(state.maxCacheHitPct);

    filterFacetsWrap.appendChild(modelSelect);
    filterFacetsWrap.appendChild(dateSelect);
    filterFacetsWrap.appendChild(facetSep);
    filterFacetsWrap.appendChild(minCostCtrl.box);
    filterFacetsWrap.appendChild(minDurCtrl.box);
    filterFacetsWrap.appendChild(maxCacheCtrl.box);

    const clearFiltersBtn = doc.createElement('button');
    clearFiltersBtn.type = 'button';
    clearFiltersBtn.className = 'rt-clear-btn';
    clearFiltersBtn.setAttribute('data-rt-action', 'clear-filters');
    clearFiltersBtn.textContent = rtT('reqTable.clearAllFilters');

    filterControlsRow.appendChild(filterFacetsWrap);
    filterControlsRow.appendChild(clearFiltersBtn);
    filterBarEl.appendChild(filterControlsRow);
    rootEl.appendChild(filterBarEl);

    const chipsEl = doc.createElement('div');
    chipsEl.className = 'rt-filter-chips';
    chipsEl.setAttribute('data-rt-filter-chips', 'true');
    chipsEl.hidden = true;
    rootEl.appendChild(chipsEl);

    const toastEl = doc.createElement('div');
    toastEl.className = 'rt-toast-bar';
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    toastEl.setAttribute('data-rt-toast', 'true');
    rootEl.appendChild(toastEl);

    const scrollWrap = doc.createElement('div');
    scrollWrap.className = 'rt-table-scroll';
    scrollWrap.setAttribute('data-rt-scroll', 'true');

    const tableEl = doc.createElement('table');
    tableEl.className = 'rt-table';

    const theadEl = doc.createElement('thead');
    const headTr = doc.createElement('tr');
    const COLUMNS = [
      { key: 'time', i18nKey: 'reqTable.colTime', num: false },
      { key: 'session', i18nKey: 'reqTable.colSession', num: false },
      { key: 'model', i18nKey: 'reqTable.colModel', num: false },
      { key: 'account', i18nKey: 'reqTable.colAccount', num: false },
      { key: 'input', i18nKey: 'reqTable.colInput', num: true },
      { key: 'cacheHit', i18nKey: 'reqTable.colCacheHit', num: true },
      { key: 'output', i18nKey: 'reqTable.colOutput', num: true },
      { key: 'cost', i18nKey: 'reqTable.colCost', num: true },
      { key: 'duration', i18nKey: 'reqTable.colDuration', num: true }
    ];
    const colHeadEls = {};
    for (const col of COLUMNS) {
      const th = doc.createElement('th');
      th.setAttribute('data-col', col.key);
      if (col.num) th.className = 'is-num';
      th.textContent = rtT(col.i18nKey);
      colHeadEls[col.key] = th;
      headTr.appendChild(th);
    }
    theadEl.appendChild(headTr);
    tableEl.appendChild(theadEl);

    const tbodyEl = doc.createElement('tbody');
    tbodyEl.setAttribute('data-rt-tbody', 'true');
    tableEl.appendChild(tbodyEl);

    const emptyEl = doc.createElement('div');
    emptyEl.className = 'rt-empty';
    emptyEl.setAttribute('data-rt-empty', 'true');
    emptyEl.style.display = 'none';
    emptyEl.textContent = rtT('reqTable.emptyFiltered');

    function applyStaticLang() {
      const g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null);
      const isRtl = g && typeof g.__AG_IS_RTL_PANEL_LANG__ === 'function' ? g.__AG_IS_RTL_PANEL_LANG__(state.lang) : false;
      rootEl.setAttribute('dir', isRtl ? 'rtl' : 'ltr');
      filterSeg.setAttribute('aria-label', rtT('reqTable.filterAria'));
      for (const [fk, i18nKey] of FILTER_KEYS) {
        if (filterBtns[fk]) filterBtns[fk].textContent = rtT(i18nKey);
      }
      annFilterSeg.setAttribute('aria-label', rtT('reqTable.annFilterAria'));
      for (const [afk, i18nKey] of ANN_FILTER_KEYS) {
        if (annFilterBtns[afk]) annFilterBtns[afk].textContent = rtT(i18nKey);
      }
      if (!state.pricingSyncBusy) syncPriceBtn.textContent = rtT('reqTable.syncPrice');
      else syncPriceBtn.textContent = rtT('reqTable.syncing');
      exportBtnLabel.textContent = state.exportBusy ? rtT('reqTable.exporting') : rtT('reqTable.export');
      exportCsvBtn.textContent = rtT('reqTable.exportCsv');
      exportJsonBtn.textContent = rtT('reqTable.exportJson');
      evalToolbarBtn.textContent = rtT('reqTable.evalToolbarBtn');
      renderEvalProgressBar();
      refreshBtn.setAttribute('aria-label', rtT('reqTable.refresh'));
      refreshBtn.title = rtT('reqTable.refresh');
      for (const col of COLUMNS) {
        if (colHeadEls[col.key]) colHeadEls[col.key].textContent = rtT(col.i18nKey);
      }
      emptyEl.textContent = rtT('reqTable.emptyFiltered');
      searchInput.placeholder = rtT('reqTable.searchPlaceholder');
      filterToggleLabel.textContent = rtT('reqTable.filtersBtn');
      modelSelect.setAttribute('aria-label', rtT('reqTable.colModel'));
      const dateOpts = dateSelect.options || dateSelect.children || [];
      for (let i = 0; i < DATE_PRESET_OPTS.length; i++) {
        if (dateOpts[i]) dateOpts[i].textContent = rtT(DATE_PRESET_OPTS[i][1]);
      }
      minCostCtrl.lbl.textContent = rtT('reqTable.filterCostMin');
      minDurCtrl.lbl.textContent = rtT('reqTable.filterDurMin');
      maxCacheCtrl.lbl.textContent = rtT('reqTable.filterCacheMax');
      clearFiltersBtn.textContent = rtT('reqTable.clearAllFilters');
      prevPageBtn.textContent = rtT('reqTable.pagerPrev');
      nextPageBtn.textContent = rtT('reqTable.pagerNext');
      syncModelSelectOptions();
      renderActiveFilterChips();
      if (toastState && toastState.persistent) {
        renderToastEl(toastState);
      }
    }

    scrollWrap.appendChild(tableEl);
    scrollWrap.appendChild(emptyEl);
    rootEl.appendChild(scrollWrap);

    const footerEl = doc.createElement('div');
    footerEl.className = 'rt-footer';
    const pagerInfoEl = doc.createElement('span');
    pagerInfoEl.setAttribute('data-rt-pager', 'true');
    const footerRightEl = doc.createElement('div');
    footerRightEl.className = 'rt-footer-right';
    const pagerControlsEl = doc.createElement('div');
    pagerControlsEl.className = 'rt-pager-controls';
    pagerControlsEl.setAttribute('data-rt-pager-controls', 'true');
    pagerControlsEl.hidden = true;
    const prevPageBtn = doc.createElement('button');
    prevPageBtn.type = 'button';
    prevPageBtn.className = 'rt-btn';
    prevPageBtn.setAttribute('data-rt-page', 'prev');
    prevPageBtn.textContent = rtT('reqTable.pagerPrev');
    const nextPageBtn = doc.createElement('button');
    nextPageBtn.type = 'button';
    nextPageBtn.className = 'rt-btn';
    nextPageBtn.setAttribute('data-rt-page', 'next');
    nextPageBtn.textContent = rtT('reqTable.pagerNext');
    pagerControlsEl.appendChild(prevPageBtn);
    pagerControlsEl.appendChild(nextPageBtn);
    const pricingFootEl = doc.createElement('span');
    pricingFootEl.setAttribute('data-rt-pricing-footer', 'true');
    footerRightEl.appendChild(pagerControlsEl);
    footerRightEl.appendChild(pricingFootEl);
    footerEl.appendChild(pagerInfoEl);
    footerEl.appendChild(footerRightEl);
    rootEl.appendChild(footerEl);

    function createRefreshSvg(documentObj) {
      const NS = 'http://www.w3.org/2000/svg';
      const svg = documentObj.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.6');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('class', 'rt-refresh-svg');
      svg.setAttribute('aria-hidden', 'true');
      const p1 = documentObj.createElementNS(NS, 'path');
      p1.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.35-3.6');
      const p2 = documentObj.createElementNS(NS, 'path');
      p2.setAttribute('d', 'M13.5 2.5v2.8h-2.8');
      svg.appendChild(p1);
      svg.appendChild(p2);
      return svg;
    }

    function renderToastEl(nextState) {
      if (state.disposed) return;
      if (!nextState || !nextState.text) {
        toastEl.setAttribute('role', 'status');
        toastEl.setAttribute('aria-live', 'polite');
        toastEl.className = 'rt-toast-bar';
        toastEl.textContent = '';
        return;
      }
      const isErr = nextState.kind === 'err';
      toastEl.setAttribute('role', isErr ? 'alert' : 'status');
      toastEl.setAttribute('aria-live', isErr ? 'assertive' : 'polite');
      toastEl.className = `rt-toast-bar is-visible${nextState.kind === 'ok' ? ' is-ok' : (isErr ? ' is-err' : '')}`;
      toastEl.textContent = '';
      const msgEl = doc.createElement('span');
      msgEl.className = 'rt-toast-msg';
      msgEl.textContent = nextState.text;
      toastEl.appendChild(msgEl);
      if (isErr && nextState.persistent) {
        const acts = doc.createElement('span');
        acts.className = 'rt-toast-actions';
        if (nextState.retryable) {
          const retryBtn = doc.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'rt-toast-btn rt-toast-retry';
          retryBtn.setAttribute('data-rt-toast-action', 'retry');
          retryBtn.textContent = rtT('ledgerExport.retry');
          retryBtn.addEventListener('click', () => { void exportCtrl?.retry?.(); });
          acts.appendChild(retryBtn);
        }
        const dismissBtn = doc.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'rt-toast-btn rt-toast-dismiss';
        dismissBtn.setAttribute('data-rt-toast-action', 'dismiss');
        dismissBtn.textContent = rtT('ledgerExport.dismiss');
        dismissBtn.addEventListener('click', () => {
          exportCtrl?.dismiss?.();
          if (toastState && toastState.persistent) {
            toastState = null;
            renderToastEl(null);
          }
        });
        acts.appendChild(dismissBtn);
        toastEl.appendChild(acts);
      }
    }

    function showToast(kind, text) {
      if (state.disposed) return;
      exportCtrl?.dismiss?.();
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      toastState = { kind, text: String(text || ''), persistent: false };
      renderToastEl(toastState);
      toastTimer = setTimeout(() => {
        toastTimer = null;
        toastState = null;
        if (!state.disposed) {
          renderToastEl(null);
        }
      }, TOAST_TTL_MS);
    }

    function applyResponsiveWidth(widthPx) {
      const w = Number(widthPx);
      if (Number.isFinite(w) && w > 0) state.width = w;
      const hidden = computeResponsiveHiddenCols(state.width);
      const prevKey = state.hiddenCols.join(',');
      const nextKey = hidden.join(',');
      state.hiddenCols = hidden;
      for (const colKey of HIDDEN_COL_ORDER) {
        if (hidden.includes(colKey)) rootEl.setAttribute(`data-hide-${colKey}`, '1');
        else rootEl.removeAttribute(`data-hide-${colKey}`);
      }
      if (prevKey !== nextKey) {
        const nextColSpan = String(Math.max(1, COLUMNS.length - hidden.length));
        if (state.expandedCallId) {
          const detailTd = tbodyEl.querySelector('tr.rt-detail-row td');
          if (detailTd) detailTd.setAttribute('colspan', nextColSpan);
        }
        const spacerTds = tbodyEl.querySelectorAll ? Array.from(tbodyEl.querySelectorAll('tr.rt-vspacer td')) : [];
        for (const sTd of spacerTds) {
          sTd.setAttribute('colspan', nextColSpan);
        }
      }
      return hidden;
    }

    function measureWidth() {
      const extW = typeof options.getResponsiveWidth === 'function' ? Number(options.getResponsiveWidth() || 0) : 0;
      const rectW = typeof hostEl.getBoundingClientRect === 'function' ? Number(hostEl.getBoundingClientRect().width || 0) : 0;
      const w = extW || rectW || Number(hostEl.clientWidth || 0) || Number(container.clientWidth || 0) || state.width;
      if (w > 0) applyResponsiveWidth(w);
    }

    let resizeObserver = null;
    const RO = (win && win.ResizeObserver) || (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
    if (typeof RO === 'function') {
      try {
        resizeObserver = new RO((entries) => {
          if (state.disposed) return;
          const extW = typeof options.getResponsiveWidth === 'function' ? Number(options.getResponsiveWidth() || 0) : 0;
          const entryW = entries?.[0]?.contentRect?.width;
          if (extW > 0) applyResponsiveWidth(extW);
          else if (Number(entryW) > 0) applyResponsiveWidth(entryW);
          else measureWidth();
        });
        resizeObserver.observe(hostEl);
      } catch { }
    }
    measureWidth();

    function getAccountInfo(rec) {
      if (typeof options.resolveAccount === 'function') {
        const res = options.resolveAccount(rec);
        if (res && (res.masked || res.email)) {
          const email = String(res.email || '').trim();
          const masked = String(res.masked || (email ? maskAccountEmail(email) : '—')).trim() || '—';
          return { masked, email };
        }
      }
      const rawEmail = String(rec?.accountEmail || rec?.email || '').trim();
      if (rawEmail) return { masked: maskAccountEmail(rawEmail), email: rawEmail };
      return { masked: '—', email: '' };
    }

    function getSessionTitle(rec) {
      const direct = String(rec?.sessionTitle || rec?.title || '').trim();
      if (direct) return direct;
      if (rec?.cascadeId && typeof options.getSessionTitle === 'function') {
        const t = String(options.getSessionTitle(rec.cascadeId) || '').trim();
        if (t) return t;
      }
      if (rec?.cascadeId) return `#${String(rec.cascadeId).slice(0, 8)}`;
      return '—';
    }

    function getPricingCatalogMeta() {
      const cat = typeof options.getPricingCatalog === 'function' ? options.getPricingCatalog() : null;
      const sources = Array.isArray(cat?.sources) && cat.sources.length
        ? cat.sources.join(' + ')
        : (cat?.source || rtT('reqTable.builtinPricing'));
      const updatedText = formatPricingUpdatedShort(cat?.updatedAt, state.lang);
      const sig = `${cat?.updatedAt || ''}|${cat?.modelCount || 0}|${cat?.customCount || 0}|${sources}`;
      return { sources, updatedText, sig, raw: cat };
    }

    function getRawRecords() {
      if (typeof options.getRecords === 'function') {
        const arr = options.getRecords();
        return Array.isArray(arr) ? arr : [];
      }
      return Array.isArray(latestRecords) ? latestRecords : [];
    }

    function computeRecordsSignature(records) {
      if (!Array.isArray(records) || records.length === 0) return '0';
      const parts = new Array(records.length + 1);
      parts[0] = String(records.length);
      for (let i = 0; i < records.length; i++) {
        const r = records[i];
        if (!r || typeof r !== 'object') {
          parts[i + 1] = '-';
          continue;
        }
        const cw = r.cacheCreationInputTokens ?? r.cache_creation_input_tokens ?? r.cache_creation_tokens ?? r.cacheWriteTokens ?? r.cacheWriteInputTokens ?? r.cacheCreationTokens ?? r.cacheWrite ?? '';
        parts[i + 1] = `${getRecordKey(r, i)}|${resolveRecordSource(r)}|${r.timestamp ?? r.tsMs ?? r.timestampMs ?? ''}|${r.status || ''}|${r.outcomeStatus || ''}|${r.inputTokens ?? r.input_tokens ?? ''}|${r.uncachedInputTokens ?? ''}|${r.inputIncludesCache ? 1 : 0}|${r.cacheCreationTokensIncluded ?? ''}|${r.freshInputIncludesCacheWrite ? 1 : 0}|${r.cacheReadTokens ?? r.cache_read_tokens ?? r.cacheTokens ?? ''}|${cw}|${r.outputTokens ?? r.output_tokens ?? ''}|${r.thinkingTokens ?? r.thinking_tokens ?? ''}|${r.durationSec ?? ''}|${r.ttftSec ?? ''}|${r.costUSD ?? ''}|${r.isPriced ? 1 : 0}|${r.error || ''}|${r.modelKey || r.model || ''}|${r.sessionTitle || ''}|${r.accountScopeKey || ''}`;
      }
      return parts.join('\x1e');
    }

    function getEffectiveFilterPayload() {
      let startMs = state.startMs;
      let endMs = state.endMs;
      if (state.datePreset && state.datePreset !== 'all' && startMs === null) {
        const bounds = ledgerFilterMod?.resolveDatePresetBounds
          ? ledgerFilterMod.resolveDatePresetBounds(state.datePreset)
          : (() => {
            const now = Date.now();
            if (state.datePreset === '24h') return { startMs: now - 86400000, endMs: null };
            if (state.datePreset === '7d') return { startMs: now - 7 * 86400000, endMs: null };
            if (state.datePreset === '30d') return { startMs: now - 30 * 86400000, endMs: null };
            return { startMs: null, endMs: null };
          })();
        startMs = bounds.startMs;
        if (bounds.endMs !== null) endMs = bounds.endMs;
      }
      const payload = {
        status: state.statusFilter || 'all',
        annotationFilter: state.annotationFilter || 'all',
        source: normalizeSourceFilter(state.sourceFilter),
        accountScopeKey: state.accountScope || 'all',
        sortBy: state.sortBy || 'time_desc'
      };
      const q = String(state.query || '').trim();
      if (q) payload.query = q;
      if (Array.isArray(state.models) && state.models.length > 0) payload.models = state.models.slice();
      if (startMs !== null) payload.startMs = startMs;
      if (endMs !== null) payload.endMs = endMs;
      if (state.minCostUsd !== null) payload.minCostUsd = state.minCostUsd;
      if (state.maxCostUsd !== null) payload.maxCostUsd = state.maxCostUsd;
      if (state.minDurationMs !== null) payload.minDurationMs = state.minDurationMs;
      if (state.maxDurationMs !== null) payload.maxDurationMs = state.maxDurationMs;
      if (state.minTokens !== null) payload.minTokens = state.minTokens;
      if (state.maxTokens !== null) payload.maxTokens = state.maxTokens;
      if (state.maxCacheHitPct !== null) payload.maxCacheHitPct = state.maxCacheHitPct;
      return payload;
    }

    function getFilterSignaturePart() {
      const f = getEffectiveFilterPayload();
      return JSON.stringify({
        q: f.query || '',
        m: f.models || [],
        af: state.annotationFilter || 'all',
        dp: state.datePreset || 'all',
        s: state.startMs,
        e: state.endMs,
        cMin: state.minCostUsd,
        cMax: state.maxCostUsd,
        dMin: state.minDurationMs,
        dMax: state.maxDurationMs,
        tMin: state.minTokens,
        tMax: state.maxTokens,
        chMax: state.maxCacheHitPct
      });
    }

    function collectKnownModels(records) {
      let changed = false;
      if (Array.isArray(remoteState.availableModels)) {
        for (const m of remoteState.availableModels) {
          if (m && !knownModelsSet.has(m)) { knownModelsSet.add(m); changed = true; }
        }
      }
      if (Array.isArray(records)) {
        for (const rec of records) {
          const id = ledgerFilterMod?.resolvePrimaryModelId
            ? ledgerFilterMod.resolvePrimaryModelId(rec)
            : String(rec?.modelKey || rec?.modelExactId || rec?.model || '').trim();
          if (id && !knownModelsSet.has(id)) { knownModelsSet.add(id); changed = true; }
        }
      }
      for (const m of state.models) {
        if (m && !knownModelsSet.has(m)) { knownModelsSet.add(m); changed = true; }
      }
      if (changed || (modelSelect.options || modelSelect.children || []).length === 0) {
        syncModelSelectOptions();
      }
    }

    function syncModelSelectOptions() {
      const sortedModels = Array.from(knownModelsSet).sort((a, b) => a.localeCompare(b));
      const curVal = state.models[0] || '';
      modelSelect.replaceChildren();
      const allOpt = doc.createElement('option');
      allOpt.value = '';
      allOpt.textContent = rtT('reqTable.filterModelAll');
      modelSelect.appendChild(allOpt);
      for (const m of sortedModels) {
        const opt = doc.createElement('option');
        opt.value = m;
        opt.textContent = m;
        modelSelect.appendChild(opt);
      }
      modelSelect.value = curVal;
    }

    function syncFilterControlInputs() {
      if (searchInput.value !== state.query) searchInput.value = state.query;
      modelSelect.value = state.models[0] || '';
      dateSelect.value = state.datePreset || 'all';
      const costStr = state.minCostUsd !== null ? String(state.minCostUsd) : '';
      if (minCostCtrl.inp.value !== costStr) minCostCtrl.inp.value = costStr;
      const durStr = state.minDurationMs !== null ? String(Number((state.minDurationMs / 1000).toFixed(2))) : '';
      if (minDurCtrl.inp.value !== durStr) minDurCtrl.inp.value = durStr;
      const cacheStr = state.maxCacheHitPct !== null ? String(state.maxCacheHitPct) : '';
      if (maxCacheCtrl.inp.value !== cacheStr) maxCacheCtrl.inp.value = cacheStr;
      filterBarEl.hidden = !state.filtersExpanded;
      filterToggleBtn.setAttribute('aria-expanded', state.filtersExpanded ? 'true' : 'false');
    }

    function buildActiveFilterChipsList() {
      const chips = [];
      const q = String(state.query || '').trim();
      if (q) {
        chips.push({
          key: 'query',
          label: rtT('reqTable.chipSearch', { val: q }),
          remove: () => { state.query = ''; }
        });
      }
      for (const m of state.models) {
        chips.push({
          key: `model:${m}`,
          label: rtT('reqTable.chipModel', { val: m }),
          remove: () => { state.models = state.models.filter((x) => x !== m); }
        });
      }
      if (state.datePreset && state.datePreset !== 'all') {
        const keyMap = {
          '24h': 'reqTable.filterDate24h',
          '7d': 'reqTable.filterDate7d',
          '30d': 'reqTable.filterDate30d'
        };
        chips.push({
          key: 'datePreset',
          label: rtT(keyMap[state.datePreset] || 'reqTable.filterDate7d'),
          remove: () => { state.datePreset = 'all'; state.startMs = null; state.endMs = null; }
        });
      } else if (state.startMs !== null || state.endMs !== null) {
        chips.push({
          key: 'dateRange',
          label: `${state.startMs ? new Date(state.startMs).toISOString().slice(0, 10) : '…'} – ${state.endMs ? new Date(state.endMs).toISOString().slice(0, 10) : '…'}`,
          remove: () => { state.startMs = null; state.endMs = null; }
        });
      }
      if (state.minCostUsd !== null) {
        chips.push({
          key: 'minCostUsd',
          label: rtT('reqTable.chipCostMin', { val: state.minCostUsd }),
          remove: () => { state.minCostUsd = null; }
        });
      }
      if (state.maxCostUsd !== null) {
        chips.push({
          key: 'maxCostUsd',
          label: rtT('reqTable.chipCostMax', { val: state.maxCostUsd }),
          remove: () => { state.maxCostUsd = null; }
        });
      }
      if (state.minDurationMs !== null) {
        const secVal = Number((state.minDurationMs / 1000).toFixed(2));
        chips.push({
          key: 'minDurationMs',
          label: rtT('reqTable.chipDurMin', { val: secVal }),
          remove: () => { state.minDurationMs = null; }
        });
      }
      if (state.maxDurationMs !== null) {
        const secVal = Number((state.maxDurationMs / 1000).toFixed(2));
        chips.push({
          key: 'maxDurationMs',
          label: rtT('reqTable.chipDurMax', { val: secVal }),
          remove: () => { state.maxDurationMs = null; }
        });
      }
      if (state.minTokens !== null) {
        chips.push({
          key: 'minTokens',
          label: rtT('reqTable.chipTokensMin', { val: formatCompactTokens(state.minTokens) }),
          remove: () => { state.minTokens = null; }
        });
      }
      if (state.maxTokens !== null) {
        chips.push({
          key: 'maxTokens',
          label: rtT('reqTable.chipTokensMax', { val: formatCompactTokens(state.maxTokens) }),
          remove: () => { state.maxTokens = null; }
        });
      }
      if (state.maxCacheHitPct !== null) {
        chips.push({
          key: 'maxCacheHitPct',
          label: rtT('reqTable.chipCacheMax', { val: state.maxCacheHitPct }),
          remove: () => { state.maxCacheHitPct = null; }
        });
      }
      return chips;
    }

    function renderActiveFilterChips() {
      const chips = buildActiveFilterChipsList();
      const facetCount = chips.length;
      filterBadgeEl.textContent = String(facetCount);
      filterBadgeEl.hidden = facetCount === 0;
      chipsEl.replaceChildren();
      if (facetCount === 0) {
        chipsEl.hidden = true;
        return;
      }
      chipsEl.hidden = false;
      for (const chip of chips) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'rt-filter-chip';
        btn.setAttribute('data-rt-chip', chip.key);
        const txt = doc.createElement('span');
        txt.textContent = chip.label;
        const x = doc.createElement('span');
        x.className = 'rt-filter-chip-x';
        x.setAttribute('aria-hidden', 'true');
        x.textContent = '×';
        btn.appendChild(txt);
        btn.appendChild(x);
        btn.addEventListener('click', () => {
          chip.remove();
          state.pageOffset = 0;
          state.loadedCount = PAGE_STEP;
          syncFilterControlInputs();
          applyFiltersNow({ preserveScroll: false });
        });
        chipsEl.appendChild(btn);
      }
      if (!state.filtersExpanded) {
        const quickClear = doc.createElement('button');
        quickClear.type = 'button';
        quickClear.className = 'rt-clear-btn';
        quickClear.setAttribute('data-rt-action', 'clear-filters-inline');
        quickClear.textContent = rtT('reqTable.clearAllFilters');
        quickClear.addEventListener('click', () => { clearAllFilters(); });
        chipsEl.appendChild(quickClear);
      }
    }

    function clearAllFilters() {
      if (filterDebounceTimer) {
        clearTimeout(filterDebounceTimer);
        filterDebounceTimer = null;
      }
      state.statusFilter = 'all';
      state.annotationFilter = 'all';
      state.query = '';
      state.models = [];
      state.datePreset = 'all';
      state.startMs = null;
      state.endMs = null;
      state.minCostUsd = null;
      state.maxCostUsd = null;
      state.minDurationMs = null;
      state.maxDurationMs = null;
      state.minTokens = null;
      state.maxTokens = null;
      state.maxCacheHitPct = null;
      state.pageOffset = 0;
      state.loadedCount = PAGE_STEP;
      syncFilterButtons();
      syncFilterControlInputs();
      renderActiveFilterChips();
      applyFiltersNow({ preserveScroll: false });
    }

    async function runRemoteQuery() {
      if (state.disposed || typeof options.onQueryLedger !== 'function') return false;
      const mySeq = ++querySeq;
      state.remoteLoading = true;
      const payload = {
        ...getEffectiveFilterPayload(),
        offset: state.pageOffset,
        limit: state.pageSize
      };
      try {
        const res = await options.onQueryLedger(payload);
        if (state.disposed || mySeq !== querySeq) return false;
        state.remoteLoading = false;
        if (!res || res.ok !== true || res.unavailable === true || !Array.isArray(res.records)) {
          remoteState.active = false;
          state.remoteQueryActive = false;
          render({ force: true, preserveScroll: false });
          return false;
        }
        remoteState = {
          active: true,
          records: res.records,
          totalCount: Number(res.totalCount ?? res.summary?.count ?? res.records.length) || 0,
          offset: Number(res.offset ?? state.pageOffset) || 0,
          limit: Number(res.limit ?? state.pageSize) || state.pageSize,
          hasMore: Boolean(res.hasMore),
          summaryStats: res.summary ? {
            count: Number(res.summary.count ?? res.totalCount ?? res.records.length) || 0,
            totalTokens: Number(res.summary.totalTokens) || 0,
            totalInputAll: Number(res.summary.totalInputAll) || 0,
            totalCacheReadAll: Number(res.summary.totalCacheReadAll) || 0,
            totalCost: Number(res.summary.totalCostUsd ?? res.summary.totalCost) || 0,
            totalSaved: Number(res.summary.totalCacheSavedUsd ?? res.summary.totalSaved) || 0
          } : null,
          availableModels: Array.isArray(res.availableModels) ? res.availableModels : []
        };
        state.remoteQueryActive = true;
        collectKnownModels(res.records);
        render({ force: true, preserveScroll: false });
        if (options.annotationsApi && typeof options.annotationsApi.list === 'function') {
          void loadAnnotationsFromBackend(res.records);
        }
        return true;
      } catch {
        if (state.disposed || mySeq !== querySeq) return false;
        state.remoteLoading = false;
        remoteState.active = false;
        state.remoteQueryActive = false;
        render({ force: true, preserveScroll: false });
        return false;
      }
    }

    function applyFiltersNow(renderOpts = {}) {
      if (filterDebounceTimer) {
        clearTimeout(filterDebounceTimer);
        filterDebounceTimer = null;
      }
      renderActiveFilterChips();
      if (typeof options.onQueryLedger === 'function') {
        void runRemoteQuery();
      } else {
        render({ force: true, preserveScroll: false, ...renderOpts });
      }
    }

    function scheduleFilterApply() {
      renderActiveFilterChips();
      if (filterDebounceTimer) clearTimeout(filterDebounceTimer);
      if (debounceMs <= 0) {
        applyFiltersNow({ preserveScroll: false });
        return;
      }
      filterDebounceTimer = setTimeout(() => {
        filterDebounceTimer = null;
        if (!state.disposed) applyFiltersNow({ preserveScroll: false });
      }, debounceMs);
    }

    function parseNullableThreshold(rawStr, opts = {}) {
      const cleaned = String(rawStr || '').trim().replace(/^[$¥€\s]+/, '').replace(/[s%\s]+$/i, '');
      if (!cleaned) return null;
      const n = Number(cleaned);
      if (!Number.isFinite(n) || n < 0) return null;
      if (opts.max != null && n > opts.max) return opts.max;
      return opts.scale ? Math.round(n * opts.scale) : n;
    }

    filterToggleBtn.addEventListener('click', () => {
      state.filtersExpanded = !state.filtersExpanded;
      filterBarEl.hidden = !state.filtersExpanded;
      filterToggleBtn.setAttribute('aria-expanded', state.filtersExpanded ? 'true' : 'false');
      renderActiveFilterChips();
    });

    searchInput.addEventListener('input', () => {
      state.query = searchInput.value;
      state.pageOffset = 0;
      state.loadedCount = PAGE_STEP;
      scheduleFilterApply();
    });

    modelSelect.addEventListener('change', () => {
      const v = String(modelSelect.value || '').trim();
      state.models = v ? [v] : [];
      state.pageOffset = 0;
      state.loadedCount = PAGE_STEP;
      applyFiltersNow({ preserveScroll: false });
    });

    dateSelect.addEventListener('change', () => {
      const v = String(dateSelect.value || 'all').trim();
      state.datePreset = v;
      state.startMs = null;
      state.endMs = null;
      state.pageOffset = 0;
      state.loadedCount = PAGE_STEP;
      applyFiltersNow({ preserveScroll: false });
    });

    minCostCtrl.inp.addEventListener('input', () => {
      state.minCostUsd = parseNullableThreshold(minCostCtrl.inp.value);
      state.pageOffset = 0;
      state.loadedCount = PAGE_STEP;
      scheduleFilterApply();
    });

    minDurCtrl.inp.addEventListener('input', () => {
      state.minDurationMs = parseNullableThreshold(minDurCtrl.inp.value, { scale: 1000 });
      state.pageOffset = 0;
      state.loadedCount = PAGE_STEP;
      scheduleFilterApply();
    });

    maxCacheCtrl.inp.addEventListener('input', () => {
      state.maxCacheHitPct = parseNullableThreshold(maxCacheCtrl.inp.value, { max: 100 });
      state.pageOffset = 0;
      state.loadedCount = PAGE_STEP;
      scheduleFilterApply();
    });

    clearFiltersBtn.addEventListener('click', () => {
      clearAllFilters();
    });

    prevPageBtn.addEventListener('click', () => {
      if (!remoteState.active || state.pageOffset <= 0) return;
      const step = Math.max(1, Number(remoteState.limit) || state.pageSize);
      state.pageOffset = Math.max(0, state.pageOffset - step);
      void runRemoteQuery();
    });

    nextPageBtn.addEventListener('click', () => {
      if (!remoteState.active || !remoteState.hasMore) return;
      const step = Math.max(1, Number(remoteState.limit) || state.pageSize);
      state.pageOffset = state.pageOffset + step;
      void runRemoteQuery();
    });

    function filterAndSort(records, cacheSig = '', allowCache = true) {
      if (allowCache && cacheSig && filterSortCache.sig === cacheSig && filterSortCache.result) {
        perfStats.sortCacheHits += 1;
        return filterSortCache.result;
      }
      perfStats.sortCount += 1;
      const srcFilter = normalizeSourceFilter(state.sourceFilter);
      const acctScope = state.accountScope || 'all';
      const stFilter = state.statusFilter || 'all';

      const costCache = new Map();
      const getCachedCost = (r) => {
        if (!costCache.has(r)) costCache.set(r, computeRecordCostDetail(r, options));
        return costCache.get(r);
      };

      const activePayload = getEffectiveFilterPayload();
      const normalizedFilter = ledgerFilterMod?.normalizeLedgerFilter
        ? { ...ledgerFilterMod.normalizeLedgerFilter(activePayload), __normalized: true }
        : null;
      const hasFacets = Boolean(
        activePayload.query
        || (activePayload.models && activePayload.models.length > 0)
        || activePayload.startMs != null
        || activePayload.endMs != null
        || activePayload.minCostUsd != null
        || activePayload.maxCostUsd != null
        || activePayload.minDurationMs != null
        || activePayload.maxDurationMs != null
        || activePayload.minTokens != null
        || activePayload.maxTokens != null
        || activePayload.maxCacheHitPct != null
      );

      const acctScopeNorm = String(acctScope || '').trim().toLowerCase();
      const scoped = records.filter((rec) => {
        if (!rec || typeof rec !== 'object') return false;
        const rSrc = resolveRecordSource(rec);
        if (srcFilter !== 'all' && rSrc !== srcFilter) return false;
        const recScopeNorm = String(rec.accountScopeKey || '').trim().toLowerCase();
        if (acctScopeNorm === 'unattributed') {
          if (recScopeNorm) return false;
        } else if (acctScopeNorm && acctScopeNorm !== 'all') {
          if (recScopeNorm !== acctScopeNorm) return false;
        }
        return true;
      });

      const statusFiltered = scoped.filter((rec) => {
        if (stFilter !== 'all') {
          const st = resolveRecordStatus(rec, state.lang);
          if (stFilter === 'success' && st.isError) return false;
          if (stFilter === 'error' && !st.isError) return false;
        }
        const af = state.annotationFilter || 'all';
        if (af !== 'all') {
          const ann = getRecordAnnotationSummary(rec);
          const sent = classifyAnnSummarySentiment(ann);
          if (af === 'annotated' && !sent) return false;
          if (af === 'positive' && sent !== 'positive') return false;
          if (af === 'negative' && sent !== 'negative') return false;
        }
        if (hasFacets && normalizedFilter && ledgerFilterMod?.matchesLedgerFilter) {
          return ledgerFilterMod.matchesLedgerFilter(rec, normalizedFilter, {
            getSessionTitle: (cid) => getSessionTitle({ cascadeId: cid }),
            resolveModelLabel: (r) => resolveModelDisplay(r, options).label,
            resolveCost: (r) => {
              const c = getCachedCost(r);
              return { isPriced: c.isPriced, costUsd: c.costUSD, cacheSavedUsd: c.savedUSD };
            }
          });
        }
        return true;
      });

      const sortOpts = {
        resolveTotalTokens: (r) => {
          const c = getCachedCost(r);
          return c.inp + c.cacheWrite + c.cacheRead + c.outp;
        },
        resolveCost: (r) => getCachedCost(r).costUSD ?? 0,
        resolveSpeed: (r) => {
          const sp = resolveSpeedPair(r, { ...options, lang: state.lang });
          return sp.e2e.valid ? { e2eSortValue: sp.e2e.tps, endToEndTps: sp.e2e.tps, hasValidE2e: true } : { hasValidE2e: false, unavailable: true };
        }
      };

      let totalTokens = 0;
      let totalInputAll = 0;
      let totalCacheReadAll = 0;
      let totalCost = 0;
      let totalSaved = 0;
      for (const rec of statusFiltered) {
        const c = getCachedCost(rec);
        totalTokens += (c.inp + c.cacheWrite + c.cacheRead + c.outp);
        totalInputAll += (c.inp + c.cacheWrite + c.cacheRead);
        totalCacheReadAll += c.cacheRead;
        if (c.isPriced && c.costUSD != null) totalCost += c.costUSD;
        totalSaved += c.savedUSD || 0;
      }

      let sorted;
      if (state.sortBy === 'cache_hit_asc') {
        const hitCache = new Map();
        const getHitPct = (r) => {
          if (!hitCache.has(r)) hitCache.set(r, resolveCacheHitInfo(r).pct);
          return hitCache.get(r);
        };
        const isInFlight = (r) => Boolean(r?.isInFlight || r?.status === 'streaming' || r?.status === 'queued' || r?.status === 'pending');
        const getTs = (r) => {
          const t = rtResolveTimestampMs(r);
          return Number.isFinite(t) ? t : 0;
        };
        sorted = statusFiltered.slice().sort((a, b) => {
          const fa = isInFlight(a) ? 1 : 0;
          const fb = isInFlight(b) ? 1 : 0;
          if (fa !== fb) return fb - fa;
          const ca = getHitPct(a);
          const cb = getHitPct(b);
          const va = ca !== null && Number.isFinite(ca);
          const vb = cb !== null && Number.isFinite(cb);
          if (va !== vb) return va ? -1 : 1;
          if (va && vb && Math.abs(ca - cb) > 1e-6) return ca - cb;
          return getTs(b) - getTs(a);
        });
      } else {
        sorted = (sortMod && typeof sortMod.sortRequestRecords === 'function')
          ? sortMod.sortRequestRecords(statusFiltered, state.sortBy, sortOpts)
          : statusFiltered.slice();
      }

      const summaryStats = {
        count: sorted.length,
        totalTokens,
        totalInputAll,
        totalCacheReadAll,
        totalCost,
        totalSaved
      };

      const out = {
        rows: sorted.slice(0, state.maxRows),
        totalMatchCount: sorted.length,
        summaryStats,
        costCache
      };
      if (cacheSig) {
        filterSortCache = { sig: cacheSig, result: out };
      }
      return out;
    }

    function renderSummary(rows, costCache, totalMatchCount = null, summaryStats = null) {
      let count = totalMatchCount != null ? totalMatchCount : rows.length;
      let totalTokens = 0;
      let totalInputAll = 0;
      let totalCacheReadAll = 0;
      let totalCost = 0;
      let totalSaved = 0;

      if (summaryStats && typeof summaryStats === 'object') {
        count = totalMatchCount != null ? totalMatchCount : (summaryStats.count ?? rows.length);
        totalTokens = summaryStats.totalTokens || 0;
        totalInputAll = summaryStats.totalInputAll || 0;
        totalCacheReadAll = summaryStats.totalCacheReadAll || 0;
        totalCost = summaryStats.totalCost || 0;
        totalSaved = summaryStats.totalSaved || 0;
      } else {
        for (const rec of rows) {
          const c = costCache.get(rec) || computeRecordCostDetail(rec, options);
          totalTokens += (c.inp + c.cacheWrite + c.cacheRead + c.outp);
          totalInputAll += (c.inp + c.cacheWrite + c.cacheRead);
          totalCacheReadAll += c.cacheRead;
          if (c.isPriced && c.costUSD != null) totalCost += c.costUSD;
          totalSaved += c.savedUSD || 0;
        }
      }

      const avgHitText = totalInputAll > 0 ? `${Math.round((totalCacheReadAll / totalInputAll) * 100)}%` : '—';
      summaryEl.replaceChildren();
      const items = [
        [rtT('reqTable.summaryCount', { n: count }), true],
        [rtT('reqTable.summaryTotalTok', { val: formatCompactTokens(totalTokens) }), false],
        [rtT('reqTable.summaryAvgHit', { val: avgHitText }), false],
        [rtT('reqTable.summaryTotalCost', { val: formatUsd3(totalCost) }), false],
        [rtT('reqTable.summaryCacheSaved', { val: formatUsd3(totalSaved) }), false]
      ];
      items.forEach(([txt, strong], idx) => {
        if (idx > 0) {
          const dot = doc.createElement('span');
          dot.className = 'rt-summary-dot';
          dot.textContent = '·';
          summaryEl.appendChild(dot);
        }
        const node = doc.createElement(strong ? 'strong' : 'span');
        node.textContent = txt;
        summaryEl.appendChild(node);
      });
    }

    function buildDetailRow(rec, costDetail, speedPair, timeInfo, acctInfo, pricingMeta) {
      const tr = doc.createElement('tr');
      tr.className = 'rt-detail-row';
      tr.setAttribute('data-rt-detail-for', getRecordKey(rec));

      const td = doc.createElement('td');
      td.setAttribute('colspan', String(Math.max(1, COLUMNS.length - state.hiddenCols.length)));

      const grid = doc.createElement('div');
      grid.className = 'rt-detail-grid';

      const makeSection = (title) => {
        const sec = doc.createElement('div');
        sec.className = 'rt-detail-section';
        const h = doc.createElement('div');
        h.className = 'rt-detail-title';
        h.textContent = title;
        sec.appendChild(h);
        return sec;
      };
      const addKv = (sec, key, val, titleAttr = '') => {
        const row = doc.createElement('div');
        row.className = 'rt-detail-kv';
        const k = doc.createElement('span');
        k.className = 'rt-detail-k';
        k.textContent = key;
        const v = doc.createElement('span');
        v.className = 'rt-detail-v';
        v.textContent = val;
        if (titleAttr) v.title = titleAttr;
        row.appendChild(k);
        row.appendChild(v);
        sec.appendChild(row);
        return v;
      };

      const secBase = makeSection(rtT('reqTable.secInfo'));
      const idRow = doc.createElement('div');
      idRow.className = 'rt-detail-kv';
      const idK = doc.createElement('span');
      idK.className = 'rt-detail-k';
      idK.textContent = rtT('turnHover.reqId');
      const idWrap = doc.createElement('span');
      idWrap.className = 'rt-detail-id-wrap';
      const reqIdStr = String(rec?.callId || '—');
      const idVal = doc.createElement('span');
      idVal.className = 'rt-detail-v';
      idVal.textContent = reqIdStr;
      idVal.title = reqIdStr;
      idWrap.appendChild(idVal);
      if (reqIdStr !== '—') {
        const copyBtn = doc.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'rt-copy-btn';
        copyBtn.setAttribute('data-rt-copy-id', reqIdStr);
        copyBtn.textContent = rtT('reqTable.copy');
        copyBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const doCopy = typeof options.copyText === 'function'
            ? () => options.copyText(reqIdStr)
            : () => (win?.navigator?.clipboard?.writeText ? win.navigator.clipboard.writeText(reqIdStr) : Promise.resolve());
          Promise.resolve(doCopy()).then(() => {
            copyBtn.textContent = rtT('reqTable.copied');
            if (copyBtn._rtCopyTimer) {
              clearTimeout(copyBtn._rtCopyTimer);
              copyResetTimers.delete(copyBtn._rtCopyTimer);
              copyBtn._rtCopyTimer = null;
            }
            const copyBtnTimer = setTimeout(() => {
              copyResetTimers.delete(copyBtnTimer);
              if (copyBtn._rtCopyTimer === copyBtnTimer) copyBtn._rtCopyTimer = null;
              if (!state.disposed) copyBtn.textContent = rtT('reqTable.copy');
            }, 1500);
            copyBtn._rtCopyTimer = copyBtnTimer;
            copyResetTimers.add(copyBtnTimer);
          }).catch(() => { });
        });
        idWrap.appendChild(copyBtn);
      }
      idRow.appendChild(idK);
      idRow.appendChild(idWrap);
      secBase.appendChild(idRow);

      addKv(secBase, rtT('reqTable.fullTime'), timeInfo.isProvisional ? `≈${timeInfo.fullText}` : timeInfo.fullText, timeInfo.tooltip);
      const recSource = resolveRecordSource(rec);
      const recSourceLabel = recSource === 'cli' ? 'CLI' : (recSource === 'ide' ? 'IDE' : rtT('reqTable.sourceDesktop'));
      addKv(secBase, rtT('reqTable.source'), recSourceLabel);
      addKv(secBase, rtT('reqTable.colAccount'), acctInfo.masked, acctInfo.email || acctInfo.masked);
      addKv(secBase, rtT('reqTable.colSession'), getSessionTitle(rec), getSessionTitle(rec));
      grid.appendChild(secBase);

      const secTok = makeSection(rtT('reqTable.secTokens'));
      addKv(secTok, rtT('reqTable.newInput'), formatExactInt(costDetail.inp));
      addKv(secTok, rtT('turnHover.cacheRead'), formatExactInt(costDetail.cacheRead));
      addKv(secTok, rtT('reqTable.cacheWrite'), costDetail.hasCacheWrite ? formatExactInt(costDetail.cacheWrite) : '—');
      addKv(secTok, rtT('reqTable.colOutput'), formatExactInt(costDetail.outp));
      if (costDetail.thinking > 0) {
        addKv(secTok, rtT('reqTable.thinking'), formatExactInt(costDetail.thinking));
      }
      grid.appendChild(secTok);

      const secTime = makeSection(rtT('reqTable.secTiming'));
      addKv(secTime, rtT('reqTable.ttft'), formatDurationShort(rec?.ttftSec, state.lang));
      addKv(secTime, rtT('reqTable.streamDur'), formatDurationShort(rec?.streamingSec, state.lang));
      addKv(secTime, rtT('reqTable.totalDur'), formatDurationShort(rec?.durationSec, state.lang));
      addKv(secTime, rtT('reqTable.streamSpeed'), speedPair.streaming.text, speedPair.streaming.tooltip);
      addKv(secTime, rtT('reqTable.e2eSpeed'), speedPair.e2e.text, speedPair.e2e.tooltip);
      grid.appendChild(secTime);

      const secCost = makeSection(rtT('reqTable.secCost'));
      addKv(
        secCost,
        rtT('reqTable.newInput'),
        costDetail.isPriced && costDetail.inputUnit != null
          ? `${formatUsdUnit(costDetail.inputUnit)} · ${formatUsd3(costDetail.inputCost)}`
          : '—'
      );
      if (costDetail.hasCacheWrite && costDetail.cacheWrite > 0) {
        addKv(
          secCost,
          rtT('reqTable.cacheWrite'),
          costDetail.isPriced && costDetail.cacheWriteUnit != null
            ? `${formatUsdUnit(costDetail.cacheWriteUnit)} · ${formatUsd3(costDetail.cacheWriteCost)}`
            : '—'
        );
      }
      addKv(
        secCost,
        rtT('turnHover.cacheRead'),
        costDetail.isPriced && costDetail.cacheUnit != null
          ? `${formatUsdUnit(costDetail.cacheUnit)} · ${formatUsd3(costDetail.cacheCost)}`
          : '—'
      );
      addKv(
        secCost,
        rtT('reqTable.colOutput'),
        costDetail.isPriced && costDetail.outputUnit != null
          ? `${formatUsdUnit(costDetail.outputUnit)} · ${formatUsd3(costDetail.outputCost)}`
          : '—'
      );
      addKv(secCost, rtT('reqTable.priceSource'), pricingMeta.sources);
      addKv(secCost, rtT('reqTable.priceUpdated'), pricingMeta.updatedText);
      grid.appendChild(secCost);

      td.appendChild(grid);

      const annPanel = doc.createElement('div');
      annPanel.className = 'rt-ann-panel';
      annPanel.setAttribute('data-rt-ann-panel', 'true');
      annPanel.addEventListener('click', (ev) => ev.stopPropagation());

      const targetCallKey = String(rec?.callId || getRecordKey(rec) || '').trim();
      const targetCascadeId = String(rec?.cascadeId || rec?.sessionId || '').trim();
      const targetStepIndex = rec?.stepIndex ?? null;
      const targetStepMapKey = makeAnnStepKey(targetCascadeId, targetStepIndex);
      const currentSummary = getRecordAnnotationSummary(rec);
      const { humanSummary: currentHumanSummary, judgeAnnotations: currentJudgeAnnotations } = splitAnnotationSummaryBySource(currentSummary);
      let recordHydrated = Boolean(currentSummary)
        || (targetCallKey
          ? hydratedAnnotationCallKeys.has(targetCallKey)
          : Boolean(targetStepMapKey && hydratedAnnotationStepKeys.has(targetStepMapKey)));
      const dirty = {
        booleanValue: false,
        numericValue: false,
        labels: false,
        note: false
      };
      let detailFetchSeq = 0;
      let detailCommitSeq = 0;
      const draftSource = currentHumanSummary || (!currentJudgeAnnotations.length ? currentSummary : null);
      const draft = {
        booleanValue: typeof draftSource?.booleanValue === 'boolean' ? draftSource.booleanValue : null,
        numericValue: typeof draftSource?.numericValue === 'number' && Number.isFinite(draftSource.numericValue)
          ? draftSource.numericValue
          : null,
        labels: Array.isArray(draftSource?.labels) ? draftSource.labels.slice() : [],
        note: String(draftSource?.note || '')
      };

      const annHead = doc.createElement('div');
      annHead.className = 'rt-ann-head';
      const annTitle = doc.createElement('div');
      annTitle.className = 'rt-detail-title';
      annTitle.textContent = rtT('reqTable.secAnnotation');
      annHead.appendChild(annTitle);
      annPanel.appendChild(annHead);

      const scoreRow = doc.createElement('div');
      scoreRow.className = 'rt-ann-row';
      const ratingLbl = doc.createElement('span');
      ratingLbl.className = 'rt-ann-lbl';
      ratingLbl.textContent = rtT('reqTable.annRating');
      scoreRow.appendChild(ratingLbl);

      const upBtn = doc.createElement('button');
      upBtn.type = 'button';
      upBtn.className = `rt-ann-btn is-pos${draft.booleanValue === true ? ' is-active' : ''}`;
      upBtn.setAttribute('data-rt-ann-bool', 'true');
      upBtn.textContent = `👍 ${rtT('reqTable.annThumbsUp')}`;

      const downBtn = doc.createElement('button');
      downBtn.type = 'button';
      downBtn.className = `rt-ann-btn is-neg${draft.booleanValue === false ? ' is-active' : ''}`;
      downBtn.setAttribute('data-rt-ann-bool', 'false');
      downBtn.textContent = `👎 ${rtT('reqTable.annThumbsDown')}`;

      scoreRow.appendChild(upBtn);
      scoreRow.appendChild(downBtn);

      const numBtns = [];
      for (let n = 1; n <= 5; n++) {
        const nb = doc.createElement('button');
        nb.type = 'button';
        nb.className = `rt-ann-btn${draft.numericValue === n ? ' is-active' : ''}`;
        nb.setAttribute('data-rt-ann-num', String(n));
        nb.textContent = String(n);
        numBtns.push({ n, btn: nb });
        scoreRow.appendChild(nb);
      }
      annPanel.appendChild(scoreRow);

      const labelRow = doc.createElement('div');
      labelRow.className = 'rt-ann-row';
      const labelsLbl = doc.createElement('span');
      labelsLbl.className = 'rt-ann-lbl';
      labelsLbl.textContent = rtT('reqTable.annLabels');
      labelRow.appendChild(labelsLbl);

      const allPresetSet = new Set(rubricLabels);
      for (const lbl of draft.labels) allPresetSet.add(lbl);
      const chipBtns = new Map();
      const renderChips = () => {
        for (const [lbl, cbtn] of chipBtns.entries()) {
          const active = draft.labels.some((x) => x.toLowerCase() === lbl.toLowerCase());
          cbtn.classList.toggle('is-active', active);
          cbtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        }
      };
      const addChipEl = (lbl) => {
        if (chipBtns.has(lbl)) return;
        const cb = doc.createElement('button');
        cb.type = 'button';
        cb.className = 'rt-ann-chip';
        cb.setAttribute('data-rt-ann-chip', lbl);
        cb.textContent = lbl;
        cb.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const idx = draft.labels.findIndex((x) => x.toLowerCase() === lbl.toLowerCase());
          if (idx >= 0) draft.labels.splice(idx, 1);
          else draft.labels.push(lbl);
          dirty.labels = true;
          renderChips();
          void commitAnnotation({ mode: 'labels' });
        });
        chipBtns.set(lbl, cb);
        labelRow.insertBefore(cb, customInput);
      };

      const customInput = doc.createElement('input');
      customInput.type = 'text';
      customInput.className = 'rt-ann-input';
      customInput.maxLength = 64;
      customInput.setAttribute('data-rt-ann-custom-label', 'true');
      customInput.placeholder = rtT('reqTable.annAddLabelPlaceholder');
      const addLblBtn = doc.createElement('button');
      addLblBtn.type = 'button';
      addLblBtn.className = 'rt-ann-btn';
      addLblBtn.setAttribute('data-rt-ann-add-label', 'true');
      addLblBtn.textContent = rtT('reqTable.annAddLabel');

      labelRow.appendChild(customInput);
      labelRow.appendChild(addLblBtn);
      for (const lbl of allPresetSet) addChipEl(lbl);
      renderChips();

      const handleAddCustomLabel = () => {
        const val = String(customInput.value || '').trim().slice(0, 64);
        if (!val) return;
        if (!draft.labels.some((x) => x.toLowerCase() === val.toLowerCase())) {
          draft.labels.push(val);
        }
        dirty.labels = true;
        addChipEl(val);
        customInput.value = '';
        renderChips();
        void commitAnnotation({ mode: 'labels' });
      };
      addLblBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        handleAddCustomLabel();
      });
      customInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ev.stopPropagation();
          handleAddCustomLabel();
        }
      });
      annPanel.appendChild(labelRow);

      const noteArea = doc.createElement('textarea');
      noteArea.className = 'rt-ann-note';
      noteArea.maxLength = MAX_ANN_NOTE_LEN;
      noteArea.setAttribute('data-rt-ann-note', 'true');
      noteArea.placeholder = rtT('reqTable.annNotePlaceholder');
      noteArea.value = draft.note;
      noteArea.addEventListener('input', () => {
        dirty.note = true;
        draft.note = String(noteArea.value || '').slice(0, MAX_ANN_NOTE_LEN);
      });
      annPanel.appendChild(noteArea);

      const annActions = doc.createElement('div');
      annActions.className = 'rt-ann-actions';
      const delBtn = doc.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'rt-ann-btn is-neg';
      delBtn.setAttribute('data-rt-ann-delete', 'true');
      delBtn.textContent = rtT('reqTable.annDelete');
      const saveBtn = doc.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'rt-ann-btn is-active';
      saveBtn.setAttribute('data-rt-ann-save', 'true');
      saveBtn.textContent = rtT('reqTable.annSave');
      annActions.appendChild(delBtn);
      annActions.appendChild(saveBtn);
      annPanel.appendChild(annActions);

      const evalSection = doc.createElement('div');
      evalSection.className = 'rt-eval-section';
      evalSection.setAttribute('data-rt-eval-section', 'true');
      const evalTitle = doc.createElement('div');
      evalTitle.className = 'rt-detail-title';
      evalTitle.textContent = rtT('reqTable.evalSecTitle');
      evalSection.appendChild(evalTitle);

      const evalControls = doc.createElement('div');
      evalControls.className = 'rt-eval-controls';
      const evalTplSel = doc.createElement('select');
      evalTplSel.className = 'rt-eval-select';
      evalTplSel.setAttribute('data-rt-eval-template', 'true');
      const evalModelSel = doc.createElement('select');
      evalModelSel.className = 'rt-eval-select';
      evalModelSel.setAttribute('data-rt-eval-model', 'true');
      const evalRunBtn = doc.createElement('button');
      evalRunBtn.type = 'button';
      evalRunBtn.className = 'rt-ann-btn is-active';
      evalRunBtn.setAttribute('data-rt-eval-run', 'true');
      evalRunBtn.textContent = rtT('reqTable.evalRunBtn');

      const syncDetailEvalSelectors = () => {
        evalTplSel.textContent = '';
        const list = evaluatorTemplates.length > 0
          ? evaluatorTemplates
          : [
              { templateKey: 'builtin_correctness', name: 'Correctness' },
              { templateKey: 'builtin_hallucination', name: 'Hallucination Detection' },
              { templateKey: 'builtin_tool_use', name: 'Tool-Use Accuracy' }
            ];
        for (const t of list) {
          const opt = doc.createElement('option');
          opt.value = t.templateKey;
          opt.textContent = t.name || t.templateKey;
          if (t.templateKey === evalSelectedTemplateKey) opt.selected = true;
          evalTplSel.appendChild(opt);
        }
        evalTplSel.value = evalSelectedTemplateKey;

        evalModelSel.textContent = '';
        const defOpt = doc.createElement('option');
        defOpt.value = '';
        defOpt.textContent = rtT('reqTable.evalModelDefault');
        evalModelSel.appendChild(defOpt);
        for (const m of evaluatorModels) {
          const opt = doc.createElement('option');
          opt.value = m.slug || m.id;
          opt.textContent = m.label || m.slug || m.id;
          if (opt.value === evalSelectedModelSlug) opt.selected = true;
          evalModelSel.appendChild(opt);
        }
        evalModelSel.value = evalSelectedModelSlug;
      };
      syncDetailEvalSelectors();
      if (!evaluatorMetaLoaded) {
        const expectedExpandedKey = getRecordKey(rec);
        void loadEvaluatorMetadata().then(() => {
          if (!state.disposed && state.expandedCallId === expectedExpandedKey) syncDetailEvalSelectors();
        });
      }

      evalControls.appendChild(evalTplSel);
      evalControls.appendChild(evalModelSel);
      evalControls.appendChild(evalRunBtn);
      evalSection.appendChild(evalControls);

      const evalResultsEl = doc.createElement('div');
      evalResultsEl.className = 'rt-eval-results';
      evalResultsEl.setAttribute('data-rt-eval-results', 'true');
      const renderJudgeResultsList = (judgeList) => {
        evalResultsEl.textContent = '';
        if (!Array.isArray(judgeList) || judgeList.length === 0) {
          const empty = doc.createElement('div');
          empty.className = 'rt-muted';
          empty.textContent = rtT('reqTable.evalJudgeEmpty');
          evalResultsEl.appendChild(empty);
          return;
        }
        for (const ja of judgeList) {
          const card = doc.createElement('div');
          card.className = 'rt-eval-result-card';
          card.setAttribute('data-rt-judge-result', ja.scoreName || ja.configKey || 'judge');
          const head = doc.createElement('div');
          head.className = 'rt-eval-result-head';
          const badge = buildJudgeBadgeInfo([ja], rtT);
          const pill = doc.createElement('span');
          pill.className = `rt-judge-badge${badge?.sentiment === 'positive' ? ' is-pos' : (badge?.sentiment === 'negative' ? ' is-neg' : '')}`;
          pill.textContent = badge ? badge.text : rtT('reqTable.evalJudgeBadgePrefix');
          const nameSpan = doc.createElement('span');
          nameSpan.textContent = String(ja.scoreName || ja.configKey || 'llm_judge');
          head.appendChild(pill);
          head.appendChild(nameSpan);
          card.appendChild(head);
          if (ja.note) {
            const noteEl = doc.createElement('div');
            noteEl.className = 'rt-eval-result-note';
            noteEl.textContent = String(ja.note);
            card.appendChild(noteEl);
          }
          evalResultsEl.appendChild(card);
        }
      };
      renderJudgeResultsList(currentJudgeAnnotations);
      evalSection.appendChild(evalResultsEl);

      evalRunBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const api = options.annotationsApi;
        if (!api || typeof api.evaluateRequest !== 'function') return;
        evalRunBtn.disabled = true;
        evalRunBtn.textContent = rtT('reqTable.evalRunning');
        try {
          const res = await api.evaluateRequest({
            callKey: targetCallKey,
            cascadeId: targetCascadeId,
            stepIndex: targetStepIndex,
            templateKey: evalTplSel.value || evalSelectedTemplateKey,
            modelSlug: evalModelSel.value || '',
            request: rec
          });
          if (state.disposed) return;
          if (res?.ok) {
            const nextSummary = res.summary || null;
            if (nextSummary) {
              setLocalAnnotationSummary(targetCallKey, targetCascadeId, targetStepIndex, nextSummary);
              const splitNext = splitAnnotationSummaryBySource(nextSummary);
              renderJudgeResultsList(splitNext.judgeAnnotations);
              broadcastAnnotationsUpdated({
                sourceId: hostEl,
                callKey: targetCallKey,
                cascadeId: targetCascadeId,
                stepIndex: targetStepIndex,
                summary: nextSummary
              });
            }
            showToast('ok', rtT('reqTable.evalDone'));
            render({ force: true, preserveScroll: true });
          } else {
            showToast('err', rtT('reqTable.evalFail', { err: res?.message || res?.error || rtT('common.unknownError') }));
          }
        } catch (err) {
          if (!state.disposed) {
            showToast('err', rtT('reqTable.evalFail', { err: err?.message || rtT('common.unknownError') }));
          }
        } finally {
          if (!state.disposed) {
            evalRunBtn.disabled = false;
            evalRunBtn.textContent = rtT('reqTable.evalRunBtn');
          }
        }
      });

      annPanel.appendChild(evalSection);

      const syncScoreButtons = () => {
        upBtn.classList.toggle('is-active', draft.booleanValue === true);
        downBtn.classList.toggle('is-active', draft.booleanValue === false);
        for (const item of numBtns) {
          item.btn.classList.toggle('is-active', draft.numericValue === item.n);
        }
      };

      const applyFetchedSummaryToDraft = (fetchedSummary) => {
        if (!fetchedSummary || typeof fetchedSummary !== 'object') return;
        if (!dirty.booleanValue && typeof fetchedSummary.booleanValue === 'boolean') {
          draft.booleanValue = fetchedSummary.booleanValue;
        }
        if (!dirty.numericValue && typeof fetchedSummary.numericValue === 'number' && Number.isFinite(fetchedSummary.numericValue)) {
          draft.numericValue = fetchedSummary.numericValue;
        }
        if (!dirty.labels && Array.isArray(fetchedSummary.labels)) {
          draft.labels = fetchedSummary.labels.slice();
          for (const lbl of draft.labels) addChipEl(lbl);
          renderChips();
        }
        if (!dirty.note && typeof fetchedSummary.note === 'string') {
          draft.note = fetchedSummary.note;
          noteArea.value = fetchedSummary.note;
        }
        syncScoreButtons();
      };

      async function fetchExistingRecordAnnotation() {
        const api = options.annotationsApi;
        if (!api || typeof api.list !== 'function') return null;
        if (!targetCallKey && !(targetCascadeId && targetStepIndex !== null)) return null;
        const myDetailSeq = ++detailFetchSeq;
        const query = { limit: 50 };
        if (targetCallKey) query.callKey = targetCallKey;
        if (targetCascadeId && targetStepIndex !== null) {
          query.cascadeId = targetCascadeId;
          query.stepIndex = targetStepIndex;
        }
        try {
          const res = await api.list(query);
          if (state.disposed || myDetailSeq !== detailFetchSeq || state.expandedCallId !== recKey) {
            return null;
          }
          if (!res || res.ok === false) return null;
          const fetchedSummary = (targetCallKey && res.byCallKey && Object.hasOwn(res.byCallKey, targetCallKey)
            ? res.byCallKey[targetCallKey]
            : null)
            || (targetStepMapKey && res.byUnboundCascadeStep && Object.hasOwn(res.byUnboundCascadeStep, targetStepMapKey)
              ? res.byUnboundCascadeStep[targetStepMapKey]
              : null)
            || (!targetCallKey && targetStepMapKey && res.byCascadeStep && Object.hasOwn(res.byCascadeStep, targetStepMapKey)
              ? res.byCascadeStep[targetStepMapKey]
              : null);
          recordHydrated = true;
          if (targetCallKey) hydratedAnnotationCallKeys.add(targetCallKey);
          if (targetStepMapKey) hydratedAnnotationStepKeys.add(targetStepMapKey);
          if (fetchedSummary) {
            setLocalAnnotationSummary(targetCallKey, targetCascadeId, targetStepIndex, fetchedSummary);
            applyFetchedSummaryToDraft(fetchedSummary);
          }
          return fetchedSummary || null;
        } catch {
          return null;
        }
      }

      if (!recordHydrated && typeof options.annotationsApi?.list === 'function') {
        void fetchExistingRecordAnnotation();
      }

      async function commitAnnotation(editOpts = {}) {
        const myCommitSeq = ++detailCommitSeq;
        const mode = editOpts && editOpts.mode ? editOpts.mode : 'full';
        if (!recordHydrated && typeof options.annotationsApi?.list === 'function') {
          await fetchExistingRecordAnnotation();
          if (state.disposed || myCommitSeq !== detailCommitSeq) return;
        }
        const cleanNote = String(noteArea.value || '').slice(0, MAX_ANN_NOTE_LEN).trim();
        if (mode === 'full' || dirty.note) {
          draft.note = cleanNote;
        }
        const payload = {
          action: 'upsert',
          callKey: targetCallKey,
          cascadeId: targetCascadeId,
          stepIndex: targetStepIndex,
          configKey: 'user_feedback',
          scoreName: 'user_feedback',
          source: 'ui'
        };
        if (mode === 'full') {
          payload.booleanValue = draft.booleanValue;
          payload.numericValue = draft.numericValue;
          payload.labels = draft.labels.slice();
          payload.note = cleanNote;
        } else {
          if (mode === 'boolean' || dirty.booleanValue) payload.booleanValue = draft.booleanValue;
          if (mode === 'numeric' || dirty.numericValue) payload.numericValue = draft.numericValue;
          if (mode === 'labels' || dirty.labels) payload.labels = draft.labels.slice();
          if (dirty.note) payload.note = cleanNote;
        }
        try {
          let res = null;
          if (typeof options.onSaveAnnotation === 'function') {
            res = await options.onSaveAnnotation(payload);
          } else if (typeof options.annotationsApi?.upsert === 'function') {
            res = await options.annotationsApi.upsert(payload);
          } else {
            const localSummary = {
              count: 1,
              booleanValue: draft.booleanValue,
              numericValue: draft.numericValue,
              labels: draft.labels.slice(),
              note: draft.note,
              updatedAtMs: Date.now()
            };
            localSummary.sentiment = classifyAnnSummarySentiment(localSummary);
            res = { ok: true, summary: localSummary };
          }
          if (state.disposed || myCommitSeq !== detailCommitSeq) return;
          if (res && res.ok !== false) {
            recordHydrated = true;
            if (targetCallKey) hydratedAnnotationCallKeys.add(targetCallKey);
            if (targetStepMapKey) hydratedAnnotationStepKeys.add(targetStepMapKey);
            const summary = res.summary || {
              count: 1,
              booleanValue: draft.booleanValue,
              numericValue: draft.numericValue,
              labels: draft.labels.slice(),
              note: draft.note,
              updatedAtMs: Date.now()
            };
            if (!summary.sentiment) summary.sentiment = classifyAnnSummarySentiment(summary);
            setLocalAnnotationSummary(targetCallKey, targetCascadeId, targetStepIndex, summary);
            broadcastAnnotationsUpdated({
              sourceId: hostEl,
              callKey: targetCallKey,
              cascadeId: targetCascadeId,
              stepIndex: targetStepIndex,
              summary
            });
            showToast('ok', rtT('reqTable.annSaved'));
            if (remoteState.active && state.annotationFilter !== 'all' && typeof options.onQueryLedger === 'function') {
              void runRemoteQuery();
            } else {
              render({ force: true, preserveScroll: true });
            }
          } else {
            showToast('err', rtT('reqTable.annSaveFail', { err: res?.error || rtT('common.unknownError') }));
          }
        } catch (err) {
          if (!state.disposed && myCommitSeq === detailCommitSeq) {
            showToast('err', rtT('reqTable.annSaveFail', { err: err?.message || rtT('common.unknownError') }));
          }
        }
      }

      upBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        draft.booleanValue = draft.booleanValue === true ? null : true;
        dirty.booleanValue = true;
        syncScoreButtons();
        void commitAnnotation({ mode: 'boolean' });
      });
      downBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        draft.booleanValue = draft.booleanValue === false ? null : false;
        dirty.booleanValue = true;
        syncScoreButtons();
        void commitAnnotation({ mode: 'boolean' });
      });
      for (const item of numBtns) {
        item.btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          draft.numericValue = draft.numericValue === item.n ? null : item.n;
          dirty.numericValue = true;
          syncScoreButtons();
          void commitAnnotation({ mode: 'numeric' });
        });
      }
      saveBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void commitAnnotation({ mode: 'full' });
      });
      delBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const delPayload = {
          action: 'delete',
          callKey: targetCallKey,
          cascadeId: targetCascadeId,
          stepIndex: targetStepIndex
        };
        try {
          let res = null;
          if (typeof options.onDeleteAnnotation === 'function') {
            res = await options.onDeleteAnnotation(delPayload);
          } else if (typeof options.annotationsApi?.delete === 'function') {
            res = await options.annotationsApi.delete(delPayload);
          } else {
            res = { ok: true, deleted: 1 };
          }
          if (state.disposed) return;
          if (res && res.ok !== false) {
            draft.booleanValue = null;
            draft.numericValue = null;
            draft.labels = [];
            draft.note = '';
            noteArea.value = '';
            syncScoreButtons();
            renderChips();
            setLocalAnnotationSummary(targetCallKey, targetCascadeId, targetStepIndex, null);
            broadcastAnnotationsUpdated({
              sourceId: hostEl,
              callKey: targetCallKey,
              cascadeId: targetCascadeId,
              stepIndex: targetStepIndex,
              summary: null
            });
            showToast('ok', rtT('reqTable.annDeleted'));
            if (remoteState.active && state.annotationFilter !== 'all' && typeof options.onQueryLedger === 'function') {
              void runRemoteQuery();
            } else {
              render({ force: true, preserveScroll: true });
            }
          } else {
            showToast('err', rtT('reqTable.annSaveFail', { err: res?.error || rtT('common.unknownError') }));
          }
        } catch (err) {
          if (!state.disposed) {
            showToast('err', rtT('reqTable.annSaveFail', { err: err?.message || rtT('common.unknownError') }));
          }
        }
      });

      td.appendChild(annPanel);

      const statusInfo = resolveRecordStatus(rec, state.lang);
      if (rec?.error) {
        const errBox = doc.createElement('div');
        errBox.className = 'rt-detail-err';
        errBox.setAttribute('data-rt-error-text', 'true');
        errBox.textContent = String(rec.error);
        td.appendChild(errBox);
      }

      const detailFooter = doc.createElement('div');
      detailFooter.className = 'rt-detail-footer';
      const statusPill = doc.createElement('span');
      statusPill.className = `rt-status-pill ${statusInfo.cls}`;
      statusPill.textContent = rtT('reqTable.statusPrefix', { label: statusInfo.label });
      detailFooter.appendChild(statusPill);

      if (rec?.cascadeId) {
        const jumpBtn = doc.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'rt-btn';
        jumpBtn.setAttribute('data-rt-jump-session', String(rec.cascadeId));
        jumpBtn.textContent = rtT('reqTable.jumpSession');
        jumpBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (typeof options.onOpenSession === 'function') {
            options.onOpenSession({
              cascadeId: rec.cascadeId,
              sessionId: rec.cascadeId,
              title: getSessionTitle(rec)
            });
          }
        });
        detailFooter.appendChild(jumpBtn);
      }

      if (typeof options.onReplayRequest === 'function') {
        const replayBtn = doc.createElement('button');
        replayBtn.type = 'button';
        replayBtn.className = 'rt-btn';
        replayBtn.setAttribute('data-rt-replay-request', String(rec?.callId || rec?.cascadeId || '1'));
        replayBtn.textContent = rtT('reqTable.replay');
        replayBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          options.onReplayRequest({
            record: rec,
            costDetail,
            speedPair,
            timeInfo,
            sessionTitle: getSessionTitle(rec)
          });
        });
        detailFooter.appendChild(replayBtn);
      }

      td.appendChild(detailFooter);
      tr.appendChild(td);
      return tr;
    }

    let latestPricingMeta = null;
    let latestCostCache = new Map();
    let latestFilterSortSig = '';

    function toggleExpandedRowInPlace(nextRowKey) {
      const targetKey = nextRowKey || null;
      const savedScrollTop = scrollWrap.scrollTop;
      state.expandedCallId = targetKey;

      const oldDetails = tbodyEl.querySelectorAll ? Array.from(tbodyEl.querySelectorAll('tr.rt-detail-row')) : [];
      for (const oldDet of oldDetails) oldDet.remove();
      const oldExpandedRows = tbodyEl.querySelectorAll ? Array.from(tbodyEl.querySelectorAll('tr.rt-row.is-expanded')) : [];
      for (const oldRow of oldExpandedRows) {
        oldRow.classList?.remove?.('is-expanded');
        oldRow.setAttribute?.('aria-expanded', 'false');
      }

      let inserted = false;
      if (targetKey) {
        const allDataRows = tbodyEl.querySelectorAll ? Array.from(tbodyEl.querySelectorAll('tr.rt-row')) : [];
        const targetTr = allDataRows.find((r) => r.getAttribute?.('data-rt-row-key') === targetKey) || null;
        const recIdx = latestVisibleKeys.indexOf(targetKey);
        const rec = recIdx >= 0 ? latestRenderedRows[recIdx] : null;
        if (targetTr && rec) {
          targetTr.classList?.add?.('is-expanded');
          targetTr.setAttribute?.('aria-expanded', 'true');
          const nowDate = new Date();
          const costDetail = latestCostCache.get(rec) || computeRecordCostDetail(rec, options);
          const timeInfo = formatTableTime(rec, nowDate, state.lang);
          const acctInfo = getAccountInfo(rec);
          const speedPair = resolveSpeedPair(rec, { ...options, lang: state.lang });
          const pricingMeta = latestPricingMeta || getPricingCatalogMeta();
          const detailTr = buildDetailRow(rec, costDetail, speedPair, timeInfo, acctInfo, pricingMeta);
          if (targetTr.nextSibling) tbodyEl.insertBefore(detailTr, targetTr.nextSibling);
          else tbodyEl.appendChild(detailTr);
          inserted = true;
        }
      }

      if (targetKey && !inserted) {
        render({ force: true, preserveScroll: true, reuseSortCache: true });
        return;
      }

      latestRenderedMetaSig = `${state.lang}|${state.statusFilter}|${state.sortBy}|${state.sourceFilter}|${state.accountScope}|${state.expandedCallId || ''}|${state.hiddenCols.join(',')}`;
      if (latestFilterSortSig) {
        latestRenderSig = `${latestFilterSortSig}\x1f${state.loadedCount}\x1f${state.expandedCallId || ''}\x1f${state.hiddenCols.join(',')}`;
      }
      scrollWrap.scrollTop = savedScrollTop;
      state.scrollTop = savedScrollTop;
    }

    function buildDataRow(rec, idx, costDetail, pricingMeta, nowDate) {
      const rowKey = getRecordKey(rec, idx);
      const tr = doc.createElement('tr');
      const cacheInfo = resolveCacheHitInfo(rec);
      const statusInfo = resolveRecordStatus(rec, state.lang);
      const isExpanded = state.expandedCallId === rowKey;
      tr.className = `rt-row${cacheInfo.isZero ? ' is-cache-zero' : ''}${statusInfo.isError ? ' is-error' : ''}${isExpanded ? ' is-expanded' : ''}`;
      tr.setAttribute('data-rt-row-key', rowKey);
      tr.setAttribute('tabindex', '0');
      tr.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');

      const timeInfo = formatTableTime(rec, nowDate, state.lang);
      const modelInfo = resolveModelDisplay(rec, options);
      const acctInfo = getAccountInfo(rec);
      const speedPair = resolveSpeedPair(rec, { ...options, lang: state.lang });
      const sessionTitle = getSessionTitle(rec);

      const tdTime = doc.createElement('td');
      tdTime.setAttribute('data-col', 'time');
      if (timeInfo.tooltip) tdTime.title = timeInfo.tooltip;
      const timeWrap = doc.createElement('span');
      timeWrap.className = 'rt-time-cell';
      const timeTxt = doc.createElement('span');
      timeTxt.textContent = timeInfo.text;
      timeWrap.appendChild(timeTxt);
      const recSource = resolveRecordSource(rec);
      if (recSource === 'cli' || recSource === 'ide') {
        const srcTag = doc.createElement('span');
        srcTag.className = `rt-tag rt-tag-${recSource}`;
        srcTag.textContent = recSource === 'cli' ? 'CLI' : 'IDE';
        timeWrap.appendChild(srcTag);
      }
      tdTime.appendChild(timeWrap);
      tr.appendChild(tdTime);

      const tdSession = doc.createElement('td');
      tdSession.setAttribute('data-col', 'session');
      if (rec?.cascadeId) {
        const link = doc.createElement('button');
        link.type = 'button';
        link.className = 'rt-session-link';
        link.textContent = sessionTitle;
        link.title = sessionTitle;
        link.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (typeof options.onOpenSession === 'function') {
            options.onOpenSession({
              cascadeId: rec.cascadeId,
              sessionId: rec.cascadeId,
              title: sessionTitle
            });
          }
        });
        tdSession.appendChild(link);
      } else {
        tdSession.className = 'rt-muted';
        tdSession.textContent = '—';
      }
      tr.appendChild(tdSession);

      const tdModel = doc.createElement('td');
      tdModel.setAttribute('data-col', 'model');
      const mStack = doc.createElement('div');
      mStack.className = 'rt-cell-stack';
      const mMain = doc.createElement('div');
      mMain.className = 'rt-cell-main';
      const mName = doc.createElement('span');
      mName.className = 'rt-cell-main-text';
      mName.textContent = modelInfo.actual;
      mName.title = modelInfo.actual;
      mMain.appendChild(mName);
      if (modelInfo.effort) {
        const effTag = doc.createElement('span');
        effTag.className = 'rt-tag';
        effTag.textContent = typeof formatEffortZh === 'function' ? formatEffortZh(modelInfo.effort) : modelInfo.effort;
        mMain.appendChild(effTag);
      }
      const annSummary = getRecordAnnotationSummary(rec);
      const { humanSummary, judgeAnnotations } = splitAnnotationSummaryBySource(annSummary);
      const annBadgeText = buildAnnBadgeText(humanSummary, rtT);
      if (annBadgeText) {
        const annSentiment = classifyAnnSummarySentiment(humanSummary);
        const annBadge = doc.createElement('span');
        annBadge.className = `rt-ann-badge${annSentiment === 'positive' ? ' is-pos' : (annSentiment === 'negative' ? ' is-neg' : '')}`;
        annBadge.setAttribute('data-rt-ann-badge', 'true');
        annBadge.textContent = annBadgeText;
        if (humanSummary?.note) annBadge.title = humanSummary.note;
        mMain.appendChild(annBadge);
      }
      const judgeBadgeInfo = buildJudgeBadgeInfo(judgeAnnotations, rtT);
      if (judgeBadgeInfo) {
        const judgeBadge = doc.createElement('span');
        judgeBadge.className = `rt-judge-badge${judgeBadgeInfo.sentiment === 'positive' ? ' is-pos' : (judgeBadgeInfo.sentiment === 'negative' ? ' is-neg' : '')}`;
        judgeBadge.setAttribute('data-rt-judge-badge', 'true');
        if (!annBadgeText) judgeBadge.setAttribute('data-rt-ann-badge', 'true');
        judgeBadge.textContent = judgeBadgeInfo.text;
        if (judgeBadgeInfo.title) judgeBadge.title = judgeBadgeInfo.title;
        mMain.appendChild(judgeBadge);
      }
      mStack.appendChild(mMain);
      if (modelInfo.requestedDiffText) {
        const mSub = doc.createElement('div');
        mSub.className = 'rt-cell-sub';
        const reqDiffLabel = rtT('reqTable.requestedDiff', { model: modelInfo.requestedDiffText });
        mSub.textContent = reqDiffLabel;
        mSub.title = reqDiffLabel;
        mStack.appendChild(mSub);
      }
      tdModel.appendChild(mStack);
      tr.appendChild(tdModel);

      const tdAccount = doc.createElement('td');
      tdAccount.setAttribute('data-col', 'account');
      tdAccount.className = acctInfo.masked === '—' ? 'rt-muted' : '';
      tdAccount.textContent = acctInfo.masked;
      if (acctInfo.email) tdAccount.title = acctInfo.email;
      tr.appendChild(tdAccount);

      const tdInput = doc.createElement('td');
      tdInput.setAttribute('data-col', 'input');
      tdInput.className = 'is-num';
      const totalIn = costDetail.inp + costDetail.cacheWrite + costDetail.cacheRead;
      const inStack = doc.createElement('div');
      inStack.className = 'rt-cell-stack is-right';
      const inMain = doc.createElement('div');
      inMain.className = 'rt-cell-main';
      inMain.textContent = formatCompactTokens(totalIn);
      const inSub = doc.createElement('div');
      inSub.className = 'rt-cell-sub';
      inSub.textContent = rtT('reqTable.inSub', { cache: formatCompactTokens(costDetail.cacheRead), inp: formatCompactTokens(costDetail.inp) });
      inStack.appendChild(inMain);
      inStack.appendChild(inSub);
      tdInput.appendChild(inStack);
      tr.appendChild(tdInput);

      const tdCache = doc.createElement('td');
      tdCache.setAttribute('data-col', 'cacheHit');
      tdCache.className = 'is-num';
      const cWrap = doc.createElement('div');
      cWrap.className = 'rt-cache-cell';
      if (cacheInfo.known) {
        const bar = doc.createElement('span');
        bar.className = 'rt-cache-bar';
        const fill = doc.createElement('span');
        fill.className = `rt-cache-fill is-${cacheInfo.tone}`;
        fill.style.width = `${Math.max(0, Math.min(100, cacheInfo.pct))}%`;
        bar.appendChild(fill);
        const pct = doc.createElement('span');
        pct.className = `rt-cache-pct is-${cacheInfo.tone}`;
        pct.textContent = cacheInfo.text;
        cWrap.appendChild(bar);
        cWrap.appendChild(pct);
      } else {
        const pct = doc.createElement('span');
        pct.className = 'rt-muted';
        pct.textContent = '—';
        cWrap.appendChild(pct);
      }
      tdCache.appendChild(cWrap);
      tr.appendChild(tdCache);

      const tdOutput = doc.createElement('td');
      tdOutput.setAttribute('data-col', 'output');
      tdOutput.className = 'is-num';
      tdOutput.textContent = formatCompactTokens(costDetail.outp);
      tr.appendChild(tdOutput);

      const tdCost = doc.createElement('td');
      tdCost.setAttribute('data-col', 'cost');
      tdCost.className = `is-num rt-cost-val${costDetail.isPriced ? '' : ' is-unpriced'}`;
      tdCost.textContent = costDetail.isPriced ? formatUsd3(costDetail.costUSD) : '—';
      tr.appendChild(tdCost);

      const tdDur = doc.createElement('td');
      tdDur.setAttribute('data-col', 'duration');
      tdDur.className = 'is-num';
      const durStack = doc.createElement('div');
      durStack.className = 'rt-cell-stack is-right';
      const durMain = doc.createElement('div');
      durMain.className = 'rt-cell-main';
      durMain.textContent = formatDurationShort(rec?.durationSec, state.lang);
      const durSub = doc.createElement('div');
      durSub.className = 'rt-cell-sub';
      durSub.textContent = rtT('reqTable.durSub', { ttft: formatDurationShort(rec?.ttftSec, state.lang), speed: speedPair.e2e.text });
      if (speedPair.e2e.tooltip) durSub.title = speedPair.e2e.tooltip;
      durStack.appendChild(durMain);
      durStack.appendChild(durSub);
      tdDur.appendChild(durStack);
      tr.appendChild(tdDur);

      tr.addEventListener('click', () => {
        const nextKey = state.expandedCallId === rowKey ? null : rowKey;
        toggleExpandedRowInPlace(nextKey);
      });
      tr.addEventListener('keydown', (ev) => {
        if (!ev || ev.altKey || ev.ctrlKey || ev.metaKey) return;
        if (ev.target && ev.target !== tr && ev.target.closest?.('button, a, input, textarea, select')) return;
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault?.();
          const nextKey = state.expandedCallId === rowKey ? null : rowKey;
          toggleExpandedRowInPlace(nextKey);
        }
      });

      const detailTr = isExpanded
        ? buildDetailRow(rec, costDetail, speedPair, timeInfo, acctInfo, pricingMeta)
        : null;

      return { tr, detailTr, rowKey };
    }

    function updateFooter(shownCount, displayCapCount, pricingMeta, totalMatchCount = displayCapCount) {
      const effectiveTotal = Number.isFinite(Number(totalMatchCount)) ? Number(totalMatchCount) : Number(displayCapCount || 0);
      if (remoteState.active) {
        if (effectiveTotal <= 0 || shownCount <= 0) {
          pagerInfoEl.textContent = rtT('reqTable.pagerEmpty');
        } else {
          const from = remoteState.offset + 1;
          const to = Math.min(effectiveTotal, remoteState.offset + shownCount);
          pagerInfoEl.textContent = rtT('reqTable.pagerSqliteRange', { from, to, total: effectiveTotal });
        }
        const showPager = effectiveTotal > remoteState.limit || remoteState.offset > 0;
        pagerControlsEl.hidden = !showPager;
        prevPageBtn.disabled = remoteState.loading || remoteState.offset <= 0;
        nextPageBtn.disabled = remoteState.loading || !remoteState.hasMore;
      } else {
        pagerControlsEl.hidden = true;
        if (effectiveTotal <= 0) {
          pagerInfoEl.textContent = rtT('reqTable.pagerEmpty');
        } else if (effectiveTotal > displayCapCount) {
          pagerInfoEl.textContent = rtT('reqTable.pagerRangeCapped', {
            shown: shownCount,
            total: effectiveTotal,
            cap: displayCapCount
          });
        } else {
          pagerInfoEl.textContent = rtT('reqTable.pagerRange', { shown: shownCount, total: effectiveTotal });
        }
      }
      pricingFootEl.textContent = rtT('reqTable.pricingFoot', { updated: pricingMeta.updatedText, sources: pricingMeta.sources });
    }

    function syncFilterButtons() {
      for (const [fk, btn] of Object.entries(filterBtns)) {
        const active = state.statusFilter === fk;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.classList?.toggle?.('is-active', active);
      }
      for (const [afk, btn] of Object.entries(annFilterBtns)) {
        const active = state.annotationFilter === afk;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.classList?.toggle?.('is-active', active);
      }
    }

    function computeRowRenderSignature(rec, costDetail, pricingMeta, todayYmd) {
      const ts = rtResolveTimestampMs(rec);
      const isProv = Boolean(rec?.dateIsProvisional === true || rec?.dateSource === 'provisional');
      const statusInfo = resolveRecordStatus(rec, state.lang);
      const acctInfo = getAccountInfo(rec);
      const annSum = getRecordAnnotationSummary(rec);
      const annSig = annSum
        ? `${annSum.updatedAtMs || 0}:${annSum.booleanValue ?? ''}:${annSum.numericValue ?? ''}:${(annSum.labels || []).join(',')}:${annSum.note ? 1 : 0}`
        : '';
      return [
        state.lang,
        todayYmd,
        Number.isFinite(ts) ? ts : 0,
        isProv ? 1 : 0,
        resolveRecordSource(rec),
        rec?.cascadeId || '',
        getSessionTitle(rec),
        rec?.modelKey || rec?.modelExactId || rec?.model || '',
        rec?.effort || '',
        rec?.requestedModel || '',
        acctInfo.masked,
        costDetail.inp,
        costDetail.cacheWrite,
        costDetail.cacheRead,
        costDetail.outp,
        costDetail.isPriced ? (costDetail.costUSD == null ? '' : Number(costDetail.costUSD).toFixed(6)) : 'u',
        rec?.durationSec ?? '',
        rec?.ttftSec ?? '',
        rec?.streamingSec ?? '',
        rec?.cacheReadPct ?? '',
        statusInfo.cls,
        rec?.error || '',
        pricingMeta?.sig || '',
        annSig
      ].join('|');
    }

    function acquireDataRow(rec, idx, costDetail, pricingMeta, nowDate, todayYmd) {
      const rowKey = getRecordKey(rec, idx);
      const rowSig = computeRowRenderSignature(rec, costDetail, pricingMeta, todayYmd);
      const isExpanded = state.expandedCallId === rowKey;
      const cached = rowNodeCache.get(rowKey);
      if (cached && cached.sig === rowSig && cached.tr) {
        const tr = cached.tr;
        tr.classList?.toggle?.('is-expanded', isExpanded);
        tr.setAttribute?.('aria-expanded', isExpanded ? 'true' : 'false');
        perfStats.rowReuseCount += 1;
        let detailTr = null;
        if (isExpanded) {
          const timeInfo = formatTableTime(rec, nowDate, state.lang);
          const acctInfo = getAccountInfo(rec);
          const speedPair = resolveSpeedPair(rec, { ...options, lang: state.lang });
          detailTr = buildDetailRow(rec, costDetail, speedPair, timeInfo, acctInfo, pricingMeta);
        }
        return { tr, detailTr, rowKey, reused: true, sig: rowSig };
      }
      const built = buildDataRow(rec, idx, costDetail, pricingMeta, nowDate);
      rowNodeCache.set(rowKey, { tr: built.tr, sig: rowSig });
      perfStats.rowCreateCount += 1;
      return { ...built, reused: false, sig: rowSig };
    }

    function pruneRowNodeCache(activeKeysSet) {
      const limit = Math.max(state.maxRows + 64, 364);
      if (rowNodeCache.size <= limit) return;
      for (const k of rowNodeCache.keys()) {
        if (!activeKeysSet.has(k)) {
          rowNodeCache.delete(k);
          if (rowNodeCache.size <= limit) break;
        }
      }
    }

    function buildVirtualSpacerRow(heightPx, cls) {
      const tr = doc.createElement('tr');
      tr.className = `rt-vspacer ${cls}`;
      tr.setAttribute('aria-hidden', 'true');
      const td = doc.createElement('td');
      td.setAttribute('colspan', String(Math.max(1, COLUMNS.length - state.hiddenCols.length)));
      td.style.height = `${Math.max(0, Math.round(heightPx))}px`;
      tr.appendChild(td);
      return tr;
    }

    function computeVirtualRange(totalCount) {
      const viewportH = Math.max(240, Number(scrollWrap.clientHeight || 580));
      const top = Math.max(0, Number(scrollWrap.scrollTop || 0));
      const start = Math.max(0, Math.floor(top / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
      const visibleCnt = Math.ceil(viewportH / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN * 2;
      const end = Math.min(totalCount, start + Math.max(visibleCnt, 24));
      return { start, end };
    }

    function render(opts = {}) {
      if (state.disposed) return;
      const savedScrollTop = opts.preserveScroll !== false ? scrollWrap.scrollTop : 0;
      syncFilterButtons();

      const raw = getRawRecords();
      collectKnownModels(raw);
      const pricingMeta = getPricingCatalogMeta();
      const filterSigPart = getFilterSignaturePart();
      const remoteSigPart = remoteState.active
        ? `remote:${remoteState.offset}:${remoteState.limit}:${remoteState.totalCount}:${computeRecordsSignature(remoteState.records)}`
        : 'local';
      const recordsSig = remoteState.active ? remoteSigPart : computeRecordsSignature(raw);
      const filterSortSig = `${recordsSig}\x1f${state.sourceFilter}\x1f${state.accountScope}\x1f${state.statusFilter}\x1f${state.annotationFilter}\x1f${annotationVersion}\x1f${state.sortBy}\x1f${state.maxRows}\x1f${filterSigPart}\x1f${pricingMeta.sig}\x1f${state.lang}`;
      const metaSig = `${state.lang}|${state.statusFilter}|${state.annotationFilter}|${annotationVersion}|${state.sortBy}|${state.sourceFilter}|${state.accountScope}|${filterSigPart}|${remoteState.active ? remoteState.offset : ''}|${state.expandedCallId || ''}|${state.hiddenCols.join(',')}`;
      const renderSig = `${filterSortSig}\x1f${state.loadedCount}\x1f${state.expandedCallId || ''}\x1f${state.hiddenCols.join(',')}`;

      if (!opts.force && !opts.virtualWindowRefresh && latestRenderSig && renderSig === latestRenderSig) {
        perfStats.renderSkipCount += 1;
        return;
      }

      let rows;
      let totalMatchCount;
      let summaryStats;
      let costCache;
      if (remoteState.active) {
        rows = remoteState.records.slice();
        totalMatchCount = remoteState.totalCount;
        costCache = new Map();
        for (const rec of rows) {
          costCache.set(rec, computeRecordCostDetail(rec, options));
        }
        summaryStats = remoteState.summaryStats;
      } else {
        const allowSortCache = !opts.force || Boolean(opts.reuseSortCache);
        const computed = filterAndSort(raw, filterSortSig, allowSortCache);
        rows = computed.rows;
        totalMatchCount = computed.totalMatchCount;
        summaryStats = computed.summaryStats;
        costCache = computed.costCache;
      }
      latestRenderedRows = rows;
      latestCostCache = costCache;
      latestPricingMeta = pricingMeta;
      latestFilterSortSig = filterSortSig;
      latestRowCount = rows.length;
      latestTotalMatchCount = totalMatchCount;
      syncExportButtonState();

      renderSummary(rows, costCache, totalMatchCount, summaryStats);

      const shownCount = remoteState.active
        ? rows.length
        : Math.min(rows.length, Math.min(state.maxRows, state.loadedCount));
      const visible = rows.slice(0, shownCount);
      const visibleKeys = visible.map((r, i) => getRecordKey(r, i));

      const isLargeList = visible.length > LARGE_LIST_ROW_THRESHOLD;
      perfStats.largeListOptimized = isLargeList;
      if (isLargeList) tableEl.setAttribute('data-rt-large', 'true');
      else tableEl.removeAttribute('data-rt-large');

      updateFooter(shownCount, rows.length, pricingMeta, totalMatchCount);

      if (!visible.length) {
        tbodyEl.replaceChildren();
        emptyEl.style.display = 'block';
        latestVisibleKeys = [];
        latestRenderedMetaSig = metaSig;
        latestPricingSig = pricingMeta.sig;
        latestRenderSig = renderSig;
        latestVirtualRangeKey = '';
        perfStats.virtualWindowActive = false;
        perfStats.virtualWindowRange = [0, 0];
        perfStats.domRebuildCount += 1;
        return;
      }
      emptyEl.style.display = 'none';

      const nowDate = new Date();
      const todayYmd = getLocalYmd(nowDate);
      const useVirtualWindow = Boolean(state.virtualize && isLargeList);
      perfStats.virtualWindowActive = useVirtualWindow;

      if (useVirtualWindow) {
        const { start, end } = computeVirtualRange(visible.length);
        const rangeKey = `${start}:${end}:${visible.length}`;
        if (!opts.force && opts.virtualWindowRefresh && rangeKey === latestVirtualRangeKey && renderSig === latestRenderSig) {
          perfStats.renderSkipCount += 1;
          return;
        }
        const frag = doc.createDocumentFragment ? doc.createDocumentFragment() : null;
        const targetParent = frag || tbodyEl;
        if (!frag) tbodyEl.replaceChildren();
        if (start > 0) targetParent.appendChild(buildVirtualSpacerRow(start * VIRTUAL_ROW_HEIGHT, 'is-top'));
        for (let i = start; i < end; i++) {
          const rec = visible[i];
          const costDetail = costCache.get(rec) || computeRecordCostDetail(rec, options);
          const built = acquireDataRow(rec, i, costDetail, pricingMeta, nowDate, todayYmd);
          targetParent.appendChild(built.tr);
          if (built.detailTr) targetParent.appendChild(built.detailTr);
        }
        const tailRemaining = visible.length - end;
        if (tailRemaining > 0) targetParent.appendChild(buildVirtualSpacerRow(tailRemaining * VIRTUAL_ROW_HEIGHT, 'is-bottom'));
        if (frag) tbodyEl.replaceChildren(frag);
        latestVisibleKeys = visibleKeys;
        latestRenderedMetaSig = metaSig;
        latestPricingSig = pricingMeta.sig;
        latestRenderSig = renderSig;
        latestVirtualRangeKey = rangeKey;
        perfStats.virtualWindowRange = [start, end];
        perfStats.domRebuildCount += 1;
        pruneRowNodeCache(new Set(visibleKeys));
        scrollWrap.scrollTop = savedScrollTop;
        state.scrollTop = savedScrollTop;
        return;
      }

      perfStats.virtualWindowRange = [0, visible.length];
      latestVirtualRangeKey = '';

      const canAppendPageOnly = metaSig === latestRenderedMetaSig
        && pricingMeta.sig === latestPricingSig
        && latestVisibleKeys.length > 0
        && visibleKeys.length > latestVisibleKeys.length
        && latestVisibleKeys.every((k, i) => visibleKeys[i] === k);
      if (canAppendPageOnly) {
        const frag = doc.createDocumentFragment ? doc.createDocumentFragment() : null;
        const targetParent = frag || tbodyEl;
        for (let i = latestVisibleKeys.length; i < visible.length; i++) {
          const rec = visible[i];
          const costDetail = costCache.get(rec) || computeRecordCostDetail(rec, options);
          const built = acquireDataRow(rec, i, costDetail, pricingMeta, nowDate, todayYmd);
          targetParent.appendChild(built.tr);
          if (built.detailTr) targetParent.appendChild(built.detailTr);
        }
        if (frag) tbodyEl.appendChild(frag);
        latestVisibleKeys = visibleKeys;
        latestRenderSig = renderSig;
        pruneRowNodeCache(new Set(visibleKeys));
        scrollWrap.scrollTop = savedScrollTop;
        state.scrollTop = savedScrollTop;
        return;
      }

      const sameKeySequence = metaSig === latestRenderedMetaSig
        && latestVisibleKeys.length === visibleKeys.length
        && latestVisibleKeys.length > 0
        && latestVisibleKeys.every((k, i) => visibleKeys[i] === k);
      if (sameKeySequence) {
        const existingRows = tbodyEl.querySelectorAll ? Array.from(tbodyEl.querySelectorAll('tr.rt-row')) : [];
        if (existingRows.length === visible.length) {
          let patchedAny = false;
          for (let i = 0; i < visible.length; i++) {
            const rec = visible[i];
            const rowKey = visibleKeys[i];
            const costDetail = costCache.get(rec) || computeRecordCostDetail(rec, options);
            const nextSig = computeRowRenderSignature(rec, costDetail, pricingMeta, todayYmd);
            const cached = rowNodeCache.get(rowKey);
            if (cached && cached.sig === nextSig && existingRows[i] === cached.tr) {
              perfStats.rowReuseCount += 1;
              continue;
            }
            const built = buildDataRow(rec, i, costDetail, pricingMeta, nowDate);
            rowNodeCache.set(rowKey, { tr: built.tr, sig: nextSig });
            perfStats.rowCreateCount += 1;
            const oldTr = existingRows[i];
            if (oldTr && oldTr.parentNode === tbodyEl) {
              tbodyEl.insertBefore(built.tr, oldTr);
              oldTr.remove();
              if (built.detailTr) {
                const detailRows = tbodyEl.querySelectorAll ? Array.from(tbodyEl.querySelectorAll('tr.rt-detail-row')) : [];
                const oldDetail = detailRows.find((d) => d.getAttribute?.('data-rt-detail-for') === rowKey) || null;
                if (oldDetail) oldDetail.remove();
                if (built.tr.nextSibling) tbodyEl.insertBefore(built.detailTr, built.tr.nextSibling);
                else tbodyEl.appendChild(built.detailTr);
              }
            }
            patchedAny = true;
          }
          if (patchedAny) perfStats.inPlacePatchCount += 1;
          else perfStats.renderSkipCount += 1;
          latestPricingSig = pricingMeta.sig;
          latestRenderSig = renderSig;
          scrollWrap.scrollTop = savedScrollTop;
          state.scrollTop = savedScrollTop;
          return;
        }
      }

      const canPrependOnly = !opts.force
        && state.sortBy === 'time_desc'
        && metaSig === latestRenderedMetaSig
        && pricingMeta.sig === latestPricingSig
        && latestVisibleKeys.length > 0
        && visibleKeys.length >= latestVisibleKeys.length;

      if (canPrependOnly) {
        const oldFirstKey = latestVisibleKeys[0];
        const shiftIdx = visibleKeys.indexOf(oldFirstKey);
        if (shiftIdx === 0 && visibleKeys.length === latestVisibleKeys.length && visibleKeys.every((k, i) => k === latestVisibleKeys[i])) {
          latestRenderSig = renderSig;
          perfStats.renderSkipCount += 1;
          return;
        }
        if (shiftIdx > 0) {
          const tailMatch = latestVisibleKeys
            .slice(0, Math.min(latestVisibleKeys.length, visibleKeys.length - shiftIdx))
            .every((k, i) => visibleKeys[shiftIdx + i] === k);
          if (tailMatch) {
            const firstExisting = tbodyEl.firstChild;
            for (let i = 0; i < shiftIdx; i++) {
              const rec = visible[i];
              const costDetail = costCache.get(rec) || computeRecordCostDetail(rec, options);
              const built = acquireDataRow(rec, i, costDetail, pricingMeta, nowDate, todayYmd);
              tbodyEl.insertBefore(built.tr, firstExisting);
              if (built.detailTr) tbodyEl.insertBefore(built.detailTr, firstExisting);
            }
            while (tbodyEl.querySelectorAll('tr.rt-row').length > visible.length) {
              const last = tbodyEl.lastElementChild;
              if (!last) break;
              last.remove();
            }
            latestVisibleKeys = visibleKeys;
            latestRenderSig = renderSig;
            perfStats.incrementalPrependCount += 1;
            pruneRowNodeCache(new Set(visibleKeys));
            scrollWrap.scrollTop = savedScrollTop;
            return;
          }
        }
      }

      const frag = doc.createDocumentFragment ? doc.createDocumentFragment() : null;
      const targetParent = frag || tbodyEl;
      if (!frag) tbodyEl.replaceChildren();

      for (let i = 0; i < visible.length; i++) {
        const rec = visible[i];
        const costDetail = costCache.get(rec) || computeRecordCostDetail(rec, options);
        const built = acquireDataRow(rec, i, costDetail, pricingMeta, nowDate, todayYmd);
        targetParent.appendChild(built.tr);
        if (built.detailTr) targetParent.appendChild(built.detailTr);
      }

      if (frag) {
        tbodyEl.replaceChildren(frag);
      }

      latestVisibleKeys = visibleKeys;
      latestRenderedMetaSig = metaSig;
      latestPricingSig = pricingMeta.sig;
      latestRenderSig = renderSig;
      perfStats.domRebuildCount += 1;
      pruneRowNodeCache(new Set(visibleKeys));
      scrollWrap.scrollTop = savedScrollTop;
      state.scrollTop = savedScrollTop;
    }

    let scrollRafId = null;

    function flushTableScroll() {
      scrollRafId = null;
      if (state.disposed) return;
      state.scrollTop = scrollWrap.scrollTop || 0;
      const nearBottom = (scrollWrap.scrollTop + scrollWrap.clientHeight) >= (scrollWrap.scrollHeight - 40);
      if (nearBottom && state.loadedCount < Math.min(state.maxRows, latestRowCount)) {
        state.loadedCount = Math.min(state.maxRows, state.loadedCount + PAGE_STEP);
        render({ force: true, preserveScroll: true, reuseSortCache: true });
        return;
      }
      if (state.virtualize && perfStats.virtualWindowActive) {
        render({ virtualWindowRefresh: true, preserveScroll: true, reuseSortCache: true });
      }
    }

    function onTableScroll() {
      if (state.disposed) return;
      state.scrollTop = scrollWrap.scrollTop || 0;
      if (win && typeof win.requestAnimationFrame === 'function') {
        if (scrollRafId != null) return;
        scrollRafId = win.requestAnimationFrame(flushTableScroll);
      } else {
        flushTableScroll();
      }
    }
    try {
      scrollWrap.addEventListener('scroll', onTableScroll, { passive: true });
    } catch {
      scrollWrap.addEventListener('scroll', onTableScroll);
    }

    async function handleRefreshClick() {
      if (state.refreshBusy || state.disposed) return;
      state.refreshBusy = true;
      refreshBtn.disabled = true;
      refreshBtn.setAttribute('aria-busy', 'true');
      refreshBtn.setAttribute('data-ag-fb-loading', 'true');
      refreshBtn.setAttribute('data-ag-fb-has-spinner', 'true');
      refreshBtn.classList?.add?.('ag-fb-loading');
      refreshSvg.classList?.add?.('is-spinning');
      const prevKeys = new Set(getRawRecords().map((r, i) => getRecordKey(r, i)));
      try {
        let res = null;
        if (typeof options.onRefresh === 'function') {
          res = await options.onRefresh();
        }
        if (state.disposed) return;
        if (res && res.ok === false) {
          showToast('err', rtT('reqTable.refreshFail', { err: res.error || rtT('common.unknownError') }));
        } else {
          const nextRecs = getRawRecords();
          let added = 0;
          for (let i = 0; i < nextRecs.length; i++) {
            if (!prevKeys.has(getRecordKey(nextRecs[i], i))) added++;
          }
          if (typeof res?.addedCount === 'number') added = res.addedCount;
          if (typeof options.onQueryLedger === 'function') {
            await runRemoteQuery();
          } else {
            render({ force: true, preserveScroll: true });
          }
          showToast('ok', added > 0 ? rtT('reqTable.refreshAdded', { n: added }) : rtT('reqTable.refreshUpToDate'));
        }
      } catch (err) {
        if (!state.disposed) {
          showToast('err', rtT('reqTable.refreshFail', { err: err?.message || String(err || rtT('common.unknownError')) }));
        }
      } finally {
        state.refreshBusy = false;
        if (!state.disposed) {
          refreshBtn.disabled = false;
          refreshBtn.removeAttribute('aria-busy');
          refreshBtn.removeAttribute('data-ag-fb-loading');
          refreshBtn.removeAttribute('data-ag-fb-has-spinner');
          refreshBtn.classList?.remove?.('ag-fb-loading');
          refreshSvg.classList?.remove?.('is-spinning');
        }
      }
    }
    refreshBtn.addEventListener('click', () => { void handleRefreshClick(); });

    async function handleSyncPricingClick() {
      if (state.pricingSyncBusy || state.disposed) return;
      state.pricingSyncBusy = true;
      syncPriceBtn.disabled = true;
      syncPriceBtn.setAttribute('aria-busy', 'true');
      syncPriceBtn.setAttribute('data-ag-fb-loading', 'true');
      syncPriceBtn.classList?.add?.('ag-fb-loading');
      syncPriceBtn.textContent = rtT('reqTable.syncing');
      try {
        let res = null;
        if (typeof options.onSyncPricing === 'function') {
          res = await options.onSyncPricing();
        }
        if (state.disposed) return;
        if (res && res.ok === false) {
          showToast('err', rtT('reqTable.syncFail', { err: res.error || rtT('common.unknownError') }));
        } else {
          const updatedCount = Number(res?.modelCount ?? res?.updatedModels ?? res?.updatedCount ?? 0);
          latestPricingSig = '';
          latestRenderSig = '';
          filterSortCache = { sig: '', result: null };
          render({ force: true, preserveScroll: true });
          const syncDoneMsg = updatedCount > 0
            ? rtT('reqTable.syncUpdatedCount', { n: updatedCount })
            : rtT('reqTable.refreshUpToDate');
          showToast('ok', syncDoneMsg);
        }
      } catch (err) {
        if (!state.disposed) {
          showToast('err', rtT('reqTable.syncFail', { err: err?.message || String(err || rtT('common.unknownError')) }));
        }
      } finally {
        state.pricingSyncBusy = false;
        if (!state.disposed) {
          syncPriceBtn.disabled = false;
          syncPriceBtn.removeAttribute('aria-busy');
          syncPriceBtn.removeAttribute('data-ag-fb-loading');
          syncPriceBtn.classList?.remove?.('ag-fb-loading');
          syncPriceBtn.textContent = rtT('reqTable.syncPrice');
        }
      }
    }
    syncPriceBtn.addEventListener('click', () => { void handleSyncPricingClick(); });

    function setExportMenuOpen(open) {
      const next = Boolean(open) && !state.exportBusy && latestRowCount > 0;
      state.exportMenuOpen = next;
      exportMenu.hidden = !next;
      exportBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
    }

    function syncExportButtonState() {
      const empty = latestRowCount <= 0;
      exportBtn.disabled = state.exportBusy || empty;
      if (state.exportBusy) exportBtn.setAttribute('aria-busy', 'true');
      else exportBtn.removeAttribute('aria-busy');
      exportBtnLabel.textContent = state.exportBusy ? rtT('reqTable.exporting') : rtT('reqTable.export');
      exportBtn.title = empty ? rtT('reqTable.exportEmpty') : (state.exportBusy ? rtT('reqTable.exporting') : rtT('reqTable.export'));
      if ((empty || state.exportBusy) && state.exportMenuOpen) setExportMenuOpen(false);
    }

    const exportCtrlMod = options.exportControllerMod
      || (typeof globalThis !== 'undefined' && globalThis.AGLedgerExportController)
      || (typeof window !== 'undefined' && window.AGLedgerExportController)
      || (typeof require === 'function' ? (() => { try { return require('./ledger-export-controller'); } catch { return null; } })() : null);

    let lastSyncedExportNotice = null;
    const exportCtrl = exportCtrlMod?.createLedgerExportController({
      successAutoDismissMs: TOAST_TTL_MS,
      translate: (key) => rtT(key),
      formatOkMessage: (res, req) => rtT('reqTable.exportOk', {
        n: Number(res?.count || 0),
        format: String(req?.format || 'csv').toUpperCase()
      }),
      formatFailMessage: (reason) => rtT('reqTable.exportFail', { err: reason }),
      getEmptyMessage: () => rtT('reqTable.exportEmpty'),
      onStateChange: (st) => {
        if (state.disposed) return;
        state.exportBusy = Boolean(st.busy);
        syncExportButtonState();
        const noticeSig = st.notice
          ? `${st.notice.kind}|${st.notice.message}|${st.notice.errorCode || ''}|${st.notice.retryable ? 1 : 0}|${st.notice.persistent ? 1 : 0}`
          : '';
        if (noticeSig !== lastSyncedExportNotice) {
          lastSyncedExportNotice = noticeSig;
          if (toastTimer) {
            clearTimeout(toastTimer);
            toastTimer = null;
          }
          if (st.notice) {
            toastState = {
              kind: st.notice.kind,
              text: st.notice.message,
              errorCode: st.notice.errorCode || null,
              retryable: Boolean(st.notice.retryable),
              persistent: Boolean(st.notice.persistent)
            };
            renderToastEl(toastState);
          } else if (toastState && (toastState.persistent || toastState.fromExport)) {
            toastState = null;
            renderToastEl(null);
          } else if (!st.notice && toastState && toastState.kind === 'ok') {
            toastState = null;
            renderToastEl(null);
          }
        }
      }
    }) || null;

    async function handleExportFormat(format) {
      const fmt = format === 'json' ? 'json' : 'csv';
      setExportMenuOpen(false);
      if (state.exportBusy || state.disposed) return;
      if (latestRowCount <= 0) {
        if (exportCtrl) {
          exportCtrl.showError(rtT('reqTable.exportEmpty'), { errorCode: null, retryable: false });
        } else {
          showToast('err', rtT('reqTable.exportEmpty'));
        }
        return;
      }
      const runExport = async (req) => {
        const effectiveFmt = req?.format === 'json' ? 'json' : 'csv';
        if (latestRowCount <= 0) {
          return { ok: true, empty: true, canceled: false, count: 0, format: effectiveFmt };
        }
        if (typeof options.onExport === 'function') {
          return await options.onExport({
            format: effectiveFmt,
            ...getEffectiveFilterPayload()
          });
        }
        return { ok: false, canceled: false, empty: false, errorCode: 'export_unavailable', retryable: false };
      };
      if (exportCtrl) {
        await exportCtrl.run({ format: fmt }, runExport);
      } else {
        await runExport({ format: fmt });
      }
    }

    exportBtn.addEventListener('click', (ev) => {
      ev.stopPropagation?.();
      if (state.exportBusy) return;
      if (latestRowCount <= 0) {
        if (exportCtrl) {
          exportCtrl.showError(rtT('reqTable.exportEmpty'), { errorCode: null, retryable: false });
        } else {
          showToast('err', rtT('reqTable.exportEmpty'));
        }
        return;
      }
      setExportMenuOpen(!state.exportMenuOpen);
    });
    exportCsvBtn.addEventListener('click', () => { void handleExportFormat('csv'); });
    exportJsonBtn.addEventListener('click', () => { void handleExportFormat('json'); });

    function onDocumentPointerDown(ev) {
      if (state.disposed || !state.exportMenuOpen) return;
      const path = typeof ev?.composedPath === 'function' ? ev.composedPath() : [];
      if (path.includes(exportWrap) || exportWrap.contains?.(ev?.target)) return;
      setExportMenuOpen(false);
    }
    doc.addEventListener?.('pointerdown', onDocumentPointerDown, true);

    function isHostConnected() {
      if (hostEl.isConnected === false) return false;
      if (hostEl.isConnected === true) return true;
      let cur = hostEl;
      while (cur) {
        if (cur === doc.body || cur === doc.documentElement || cur === doc) return true;
        cur = cur.parentNode || cur.host || null;
      }
      return false;
    }

    function isFocusInsideComponent() {
      const shadowActive = shadow?.activeElement || null;
      if (shadowActive && (shadowActive === rootEl || Boolean(rootEl.contains?.(shadowActive)))) return true;
      const docActive = doc?.activeElement || null;
      if (!docActive) return false;
      return docActive === hostEl || Boolean(hostEl.contains?.(docActive)) || Boolean(rootEl.contains?.(docActive));
    }

    function isNeutralPageFocus(ev) {
      const docActive = doc?.activeElement || null;
      if (
        docActive
        && docActive !== doc.body
        && docActive !== doc.documentElement
      ) {
        return false;
      }
      const target = ev?.target || null;
      if (
        target
        && target !== doc
        && target !== win
        && target !== doc.body
        && target !== doc.documentElement
        && target !== hostEl
        && !hostEl.contains?.(target)
        && !rootEl.contains?.(target)
      ) {
        return false;
      }
      return true;
    }

    const OVERLAY_SELECTORS = [
      'dialog[open]',
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[role="menu"]',
      '[role="listbox"]',
      '[role="combobox"][aria-expanded="true"]',
      '[aria-modal="true"]',
      '.ag-ns-dd-menu',
      '.ag-ns-modal',
      '.ag-modal',
      '.monaco-quick-input-widget',
      '.quick-input-widget',
      '[data-ag-overlay-open="true"]',
      '[data-state="open"]'
    ];

    function isNodeVisibleForOverlay(el) {
      if (!el || el.nodeType !== 1) return false;
      if (el.tagName === 'DIALOG' && el.open !== true && el.getAttribute?.('open') == null) return false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.hidden === true) return false;
        if (cur.getAttribute?.('aria-hidden') === 'true') return false;
        if (cur.style?.display === 'none' || cur.style?.visibility === 'hidden') return false;
        if (typeof win?.getComputedStyle === 'function') {
          try {
            const cs = win.getComputedStyle(cur);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
          } catch { }
        }
        cur = cur.parentElement || cur.parentNode || cur.host || null;
      }
      return true;
    }

    function hasOpenOverlayInDocument() {
      const queryRoot = typeof doc.querySelectorAll === 'function'
        ? doc
        : (doc.body && typeof doc.body.querySelectorAll === 'function' ? doc.body : null);
      if (!queryRoot) return false;
      const hasVisibleMatch = (nodes) => {
        if (!nodes) return false;
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          if (!el || el === hostEl || hostEl.contains?.(el) || rootEl.contains?.(el) || el.contains?.(hostEl)) continue;
          if (isNodeVisibleForOverlay(el)) return true;
        }
        return false;
      };
      try {
        if (hasVisibleMatch(queryRoot.querySelectorAll(OVERLAY_SELECTORS.join(',')))) return true;
      } catch {
        for (let s = 0; s < OVERLAY_SELECTORS.length; s++) {
          try {
            if (hasVisibleMatch(queryRoot.querySelectorAll(OVERLAY_SELECTORS[s]))) return true;
          } catch { }
        }
      }
      try {
        if (hasVisibleMatch(queryRoot.querySelectorAll('[popover]:popover-open'))) return true;
      } catch { }
      return false;
    }

    function isHostActuallyVisible() {
      let cur = hostEl;
      while (cur && cur.nodeType === 1) {
        if (cur.hidden === true) return false;
        if (cur.getAttribute?.('aria-hidden') === 'true') return false;
        if (cur.style?.display === 'none' || cur.style?.visibility === 'hidden') return false;
        if (typeof win?.getComputedStyle === 'function') {
          try {
            const cs = win.getComputedStyle(cur);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
          } catch { }
        }
        cur = cur.parentElement || cur.parentNode || cur.host || null;
      }
      if (typeof hostEl.getBoundingClientRect === 'function') {
        const rect = hostEl.getBoundingClientRect();
        if (rect && (Number(rect.width) <= 0 || Number(rect.height) <= 0)) return false;
      }
      return true;
    }

    function destroy() {
      if (state.disposed) return;
      state.disposed = true;
      querySeq += 1;
      if (filterDebounceTimer) {
        clearTimeout(filterDebounceTimer);
        filterDebounceTimer = null;
      }
      exportCtrl?.dispose?.();
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      for (const tid of copyResetTimers) {
        clearTimeout(tid);
      }
      copyResetTimers.clear();
      if (scrollRafId != null) {
        try { win?.cancelAnimationFrame?.(scrollRafId); } catch { }
        scrollRafId = null;
      }
      try { resizeObserver?.disconnect?.(); } catch { }
      stopEvalRunPolling();
      try { doc.removeEventListener?.('keydown', onKeyDown, true); } catch { }
      try { doc.removeEventListener?.('pointerdown', onDocumentPointerDown, true); } catch { }
      try { win?.removeEventListener?.('ag:annotations-updated', onExternalAnnotationsUpdated); } catch { }
      try { scrollWrap.removeEventListener?.('scroll', onTableScroll); } catch { }
      try { sortCtrl?.destroy?.(); } catch { }
      try { rowNodeCache.clear(); } catch { }
      try { hostEl.remove?.(); } catch { }
    }

    function onKeyDown(ev) {
      if (!ev || ev.isComposing || ev.keyCode === 229) return;
      if (state.disposed) return;
      if (ev.key === '/' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        const active = shadow?.activeElement || doc?.activeElement || null;
        const tag = String(active?.tagName || '').toUpperCase();
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !active?.isContentEditable) {
          if (isHostActuallyVisible() && (isFocusInsideComponent() || (isNeutralPageFocus(ev) && !hasOpenOverlayInDocument()))) {
            ev.preventDefault?.();
            searchInput.focus?.({ preventScroll: true });
            return;
          }
        }
      }
      if (ev.key !== 'Escape') return;
      if (!isHostConnected()) {
        destroy();
        return;
      }
      if (!state.expandedCallId && !state.exportMenuOpen) return;
      const canHandleEscape = isHostActuallyVisible()
        && !hasOpenOverlayInDocument()
        && (isFocusInsideComponent() || isNeutralPageFocus(ev));
      if (!canHandleEscape) return;
      ev.preventDefault?.();
      ev.stopPropagation?.();
      ev.stopImmediatePropagation?.();
      if (state.exportMenuOpen) {
        setExportMenuOpen(false);
        exportBtn.focus?.({ preventScroll: true });
        return;
      }
      toggleExpandedRowInPlace(null);
    }
    doc.addEventListener?.('keydown', onKeyDown, true);

    if (Array.isArray(options.initialRecords)) {
      latestRecords = options.initialRecords.slice();
    }
    applyStaticLang();
    render({ force: true, preserveScroll: false });
    if (options.annotationsApi && typeof options.annotationsApi.list === 'function') {
      void loadAnnotationsFromBackend();
    }
    if (typeof options.onQueryLedger === 'function' && options.queryOnMount !== false) {
      void runRemoteQuery();
    }

    return {
      host: hostEl,
      shadow,
      root: rootEl,
      setLang(nextLang) {
        if (state.disposed || !nextLang) return;
        if (nextLang !== state.lang) {
          state.lang = nextLang;
          sortCtrl?.setLang?.(state.lang);
          applyStaticLang();
          render({ force: true, preserveScroll: true });
        }
      },
      update(next = {}) {
        if (state.disposed) return;
        if (Array.isArray(next.records)) latestRecords = next.records.slice();
        if (next.source !== undefined) state.sourceFilter = normalizeSourceFilter(next.source);
        if (next.accountScope !== undefined) state.accountScope = String(next.accountScope || 'all');
        if (next.theme) {
          state.theme = next.theme;
          hostEl.setAttribute('data-theme', state.theme);
          rootEl.setAttribute('data-theme', state.theme);
        }
        let langChanged = false;
        if (next.lang && next.lang !== state.lang) {
          state.lang = next.lang;
          sortCtrl?.setLang?.(state.lang);
          applyStaticLang();
          langChanged = true;
        }
        measureWidth();
        render({ force: Boolean(next.force) || langChanged, preserveScroll: true });
      },
      setScope({ source, accountScope } = {}) {
        if (state.disposed) return;
        let changed = false;
        if (source !== undefined) {
          const nextSource = normalizeSourceFilter(source);
          if (nextSource !== state.sourceFilter) {
            state.sourceFilter = nextSource;
            changed = true;
          }
        }
        if (accountScope !== undefined && String(accountScope || 'all') !== state.accountScope) {
          state.accountScope = String(accountScope || 'all');
          changed = true;
        }
        if (changed) {
          state.loadedCount = PAGE_STEP;
          state.pageOffset = 0;
          if (typeof options.onQueryLedger === 'function') {
            void runRemoteQuery();
          } else {
            render({ force: true, preserveScroll: false });
          }
        }
      },
      setFilters(next = {}, { immediate = true } = {}) {
        if (state.disposed || !next || typeof next !== 'object') return;
        if (next.query !== undefined) state.query = String(next.query || '');
        if (next.models !== undefined) {
          state.models = Array.isArray(next.models)
            ? next.models.map((m) => String(m || '').trim()).filter(Boolean)
            : (typeof next.models === 'string' && next.models.trim() ? [next.models.trim()] : []);
        }
        if (next.datePreset !== undefined) state.datePreset = String(next.datePreset || 'all');
        if (next.startMs !== undefined) state.startMs = Number.isFinite(Number(next.startMs)) && Number(next.startMs) > 0 ? Number(next.startMs) : null;
        if (next.endMs !== undefined) state.endMs = Number.isFinite(Number(next.endMs)) && Number(next.endMs) > 0 ? Number(next.endMs) : null;
        if (next.minCostUsd !== undefined) state.minCostUsd = next.minCostUsd === null || next.minCostUsd === '' ? null : (Number.isFinite(Number(next.minCostUsd)) ? Math.max(0, Number(next.minCostUsd)) : null);
        if (next.maxCostUsd !== undefined) state.maxCostUsd = next.maxCostUsd === null || next.maxCostUsd === '' ? null : (Number.isFinite(Number(next.maxCostUsd)) ? Math.max(0, Number(next.maxCostUsd)) : null);
        if (next.minDurationMs !== undefined) state.minDurationMs = next.minDurationMs === null || next.minDurationMs === '' ? null : (Number.isFinite(Number(next.minDurationMs)) ? Math.max(0, Number(next.minDurationMs)) : null);
        if (next.maxDurationMs !== undefined) state.maxDurationMs = next.maxDurationMs === null || next.maxDurationMs === '' ? null : (Number.isFinite(Number(next.maxDurationMs)) ? Math.max(0, Number(next.maxDurationMs)) : null);
        if (next.minTokens !== undefined) state.minTokens = next.minTokens === null || next.minTokens === '' ? null : (Number.isFinite(Number(next.minTokens)) ? Math.max(0, Math.round(Number(next.minTokens))) : null);
        if (next.maxTokens !== undefined) state.maxTokens = next.maxTokens === null || next.maxTokens === '' ? null : (Number.isFinite(Number(next.maxTokens)) ? Math.max(0, Math.round(Number(next.maxTokens))) : null);
        if (next.maxCacheHitPct !== undefined) state.maxCacheHitPct = next.maxCacheHitPct === null || next.maxCacheHitPct === '' ? null : (Number.isFinite(Number(next.maxCacheHitPct)) ? Math.min(100, Math.max(0, Number(next.maxCacheHitPct))) : null);
        if (next.status !== undefined && ['all', 'success', 'error'].includes(next.status)) state.statusFilter = next.status;
        if (next.annotationFilter !== undefined || next.annotationStatus !== undefined) {
          state.annotationFilter = normalizeAnnotationFilter(next.annotationFilter ?? next.annotationStatus);
        }
        if (next.filtersExpanded !== undefined) state.filtersExpanded = Boolean(next.filtersExpanded);
        state.pageOffset = 0;
        state.loadedCount = PAGE_STEP;
        syncFilterButtons();
        syncFilterControlInputs();
        if (immediate) applyFiltersNow({ preserveScroll: false });
        else scheduleFilterApply();
      },
      clearFilters: clearAllFilters,
      getActiveFilters: getEffectiveFilterPayload,
      setWidth(w) {
        return applyResponsiveWidth(w);
      },
      setVirtualize(enabled) {
        if (state.disposed) return;
        const nextVal = Boolean(enabled);
        if (state.virtualize === nextVal) return;
        state.virtualize = nextVal;
        latestVirtualRangeKey = '';
        render({ force: true, preserveScroll: true, reuseSortCache: true });
      },
      setStatusFilter(fk) {
        if (['all', 'success', 'error'].includes(fk)) {
          if (state.statusFilter === fk && latestRenderSig) return;
          state.statusFilter = fk;
          state.loadedCount = PAGE_STEP;
          state.pageOffset = 0;
          syncFilterButtons();
          applyFiltersNow({ preserveScroll: false, reuseSortCache: true });
        }
      },
      setAnnotationFilter(afk) {
        const next = normalizeAnnotationFilter(afk);
        if (state.annotationFilter === next && latestRenderSig) return;
        state.annotationFilter = next;
        state.loadedCount = PAGE_STEP;
        state.pageOffset = 0;
        syncFilterButtons();
        applyFiltersNow({ preserveScroll: false, reuseSortCache: true });
      },
      setAnnotations(payload) {
        if (state.disposed) return;
        applyAnnotationsPayload(payload);
        render({ force: true, preserveScroll: true });
      },
      reloadAnnotations: loadAnnotationsFromBackend,
      setSortBy(sk) {
        const next = sortMod?.normalizeReqSortKey
          ? sortMod.normalizeReqSortKey(sk, EXTENDED_SORT_OPTIONS)
          : (EXTENDED_SORT_OPTIONS.includes(sk) ? sk : 'time_desc');
        if (state.sortBy === next && latestRenderSig) return;
        state.sortBy = next;
        state.pageOffset = 0;
        sortCtrl?.selectValue?.(next, { emit: false, closeAfter: true });
        applyFiltersNow({ preserveScroll: true, reuseSortCache: true });
      },
      triggerRefresh: handleRefreshClick,
      triggerSyncPricing: handleSyncPricingClick,
      triggerExport: handleExportFormat,
      loadNextPage() {
        if (state.loadedCount < Math.min(state.maxRows, latestRowCount)) {
          state.loadedCount = Math.min(state.maxRows, state.loadedCount + PAGE_STEP);
          render({ preserveScroll: true, reuseSortCache: true });
        }
      },
      refresh: () => render({ force: true, preserveScroll: true }),
      getState: () => ({
        ...state,
        models: state.models.slice(),
        activeFilters: getEffectiveFilterPayload(),
        hiddenCols: state.hiddenCols.slice(),
        renderedCount: latestVisibleKeys.length,
        totalFilteredCount: latestTotalMatchCount,
        remotePagination: remoteState.active ? {
          offset: remoteState.offset,
          limit: remoteState.limit,
          totalCount: remoteState.totalCount,
          hasMore: remoteState.hasMore
        } : null,
        sortDropdownState: sortCtrl?.getState?.() || null,
        toast: toastState ? { ...toastState } : null,
        perfStats: { ...perfStats }
      }),
      destroy
    };
  }

  const exported = {
    MAX_RECORDS,
    PAGE_STEP,
    TOAST_TTL_MS,
    LARGE_LIST_ROW_THRESHOLD,
    VIRTUAL_ROW_HEIGHT,
    VIRTUAL_OVERSCAN,
    HIDDEN_COL_ORDER,
    EXTENDED_SORT_OPTIONS,
    REQUESTS_TABLE_CSS,
    computeResponsiveHiddenCols,
    maskAccountEmail,
    normalizeSourceFilter,
    resolveRecordSource,
    resolveNormalizedRequestTokens,
    formatTableTime,
    resolveModelDisplay,
    computeRecordCostDetail,
    resolveCacheHitInfo,
    resolveSpeedPair,
    createRequestsTable
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
  if (rootScope && typeof rootScope === 'object') {
    rootScope.AGRequestsTable = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
