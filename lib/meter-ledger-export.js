'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  forEachSqliteLedgerCallsInWindowSync,
  getPricingLedgerSqlitePath,
  streamLedgerCallsSync
} = require('./meter-storage');
const { calculateRequestApiCost } = require('./meter-core');
const {
  resolveIncludedCacheWriteTokens: resolveIncludedCacheWriteTokensSpec,
  resolveNormalizedLedgerTokens: resolveNormalizedLedgerTokensSpec
} = require('./meter-metrics-spec');
const {
  isWindowsReservedName,
  truncateUtfSafe,
  writeExportFileAtomically
} = require('./meter-session-export');
const {
  loadAnnotationsIndexSync,
  makeCascadeStepKey,
  normalizeAnnotationFilter,
  VALID_ANNOTATION_FILTERS
} = require('./meter-annotations');

const ILLEGAL_FILENAME_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f]+/g;

const LEDGER_CSV_COLUMNS = Object.freeze([
  'timestamp',
  'isoTime',
  'callId',
  'sessionId',
  'sessionTitle',
  'source',
  'accountScopeKey',
  'model',
  'status',
  'inputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'cacheHitRate',
  'durationMs',
  'ttftMs',
  'tps',
  'costUsd',
  'cacheSavedUsd',
  'annotationScore',
  'annotationSentiment',
  'annotationLabels',
  'annotationNote'
]);

const LEDGER_STRING_COLUMNS = new Set([
  'isoTime',
  'callId',
  'sessionId',
  'sessionTitle',
  'source',
  'accountScopeKey',
  'model',
  'status',
  'annotationScore',
  'annotationSentiment',
  'annotationLabels',
  'annotationNote'
]);

const VALID_EXPORT_FORMATS = Object.freeze(['csv', 'json']);
const VALID_STATUS_FILTERS = Object.freeze(['all', 'success', 'error']);
const VALID_SOURCE_FILTERS = Object.freeze(['all', 'desktop', 'cli', 'ide']);
const VALID_SORT_OPTIONS = Object.freeze([
  'time_desc',
  'time_asc',
  'tokens_desc',
  'cost_desc',
  'duration_desc',
  'speed_desc',
  'cache_hit_asc'
]);

const LEDGER_EXPORT_ERROR_CODES = Object.freeze([
  'export_unavailable',
  'save_dialog_unavailable',
  'invalid_save_path',
  'archive_read_failed',
  'storage_write_failed',
  'blob_download_failed',
  'unknown'
]);

const LEDGER_EXPORT_ERROR_CODE_SET = new Set(LEDGER_EXPORT_ERROR_CODES);

const LEDGER_EXPORT_RETRYABLE_BY_CODE = Object.freeze({
  export_unavailable: false,
  save_dialog_unavailable: false,
  invalid_save_path: false,
  archive_read_failed: true,
  storage_write_failed: true,
  blob_download_failed: true,
  unknown: true
});

const FS_STORAGE_WRITE_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'ENOSPC',
  'EROFS',
  'ENOENT',
  'EISDIR',
  'ENOTDIR',
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'EIO',
  'EXDEV',
  'ENAMETOOLONG',
  'EDQUOT',
  'EFBIG',
  'EEXIST'
]);

const FS_WRITE_SYSCALLS = new Set([
  'open',
  'write',
  'rename',
  'mkdir',
  'unlink',
  'fsync',
  'copyfile',
  'chmod',
  'truncate'
]);

function classifyLedgerExportError(errOrRes) {
  if (errOrRes && typeof errOrRes === 'object') {
    const explicitCode = typeof errOrRes.errorCode === 'string' ? errOrRes.errorCode.trim() : '';
    if (LEDGER_EXPORT_ERROR_CODE_SET.has(explicitCode)) {
      const retryable =
        typeof errOrRes.retryable === 'boolean'
          ? errOrRes.retryable
          : Boolean(LEDGER_EXPORT_RETRYABLE_BY_CODE[explicitCode]);
      return { errorCode: explicitCode, retryable };
    }
    const sysCode = typeof errOrRes.code === 'string' ? errOrRes.code.trim().toUpperCase() : '';
    const syscall =
      typeof errOrRes.syscall === 'string' ? errOrRes.syscall.trim().toLowerCase() : '';
    if (FS_STORAGE_WRITE_ERROR_CODES.has(sysCode) || FS_WRITE_SYSCALLS.has(syscall)) {
      return { errorCode: 'storage_write_failed', retryable: true };
    }
    if (sysCode.startsWith('SQLITE_')) {
      return { errorCode: 'archive_read_failed', retryable: true };
    }
  }

  const rawToken =
    typeof errOrRes === 'string'
      ? errOrRes.trim()
      : String(errOrRes?.error || errOrRes?.message || '').trim();
  const lower = rawToken.toLowerCase();

  if (LEDGER_EXPORT_ERROR_CODE_SET.has(lower)) {
    return {
      errorCode: lower,
      retryable: Boolean(LEDGER_EXPORT_RETRYABLE_BY_CODE[lower])
    };
  }
  if (lower === 'export_api_unavailable' || lower === 'export_unavailable') {
    return { errorCode: 'export_unavailable', retryable: false };
  }
  if (lower === 'save_dialog_required' || lower === 'save_dialog_unavailable') {
    return { errorCode: 'save_dialog_unavailable', retryable: false };
  }
  if (lower === 'invalid_save_path') {
    return { errorCode: 'invalid_save_path', retryable: false };
  }
  if (lower === 'blob_download_failed') {
    return { errorCode: 'blob_download_failed', retryable: true };
  }
  if (
    lower === 'sqlite_cold_archive_read_failed' ||
    lower === 'sqlite_hot_stream_failed' ||
    lower.includes('sqlite') ||
    lower.includes('archive_read_failed')
  ) {
    return { errorCode: 'archive_read_failed', retryable: true };
  }
  if (
    /\b(eacces|eperm|enospc|erofs|enoent|eisdir|enotdir|ebusy|emfile|enfile|eio|exdev|enametoolong|edquot|efbig)\b/i.test(
      rawToken
    ) ||
    lower.includes('permission denied') ||
    lower.includes('no space left') ||
    lower.includes('read-only file system')
  ) {
    return { errorCode: 'storage_write_failed', retryable: true };
  }
  return { errorCode: 'unknown', retryable: true };
}

function buildLedgerExportErrorResponse(errOrRes, extra = {}) {
  const { errorCode, retryable } = classifyLedgerExportError(errOrRes);
  return {
    ok: false,
    canceled: false,
    empty: false,
    errorCode,
    retryable,
    ...extra
  };
}

const FORMULA_PREFIX_RE = /^[\s\u0000-\u001f]*[=+\-@]/;

function normalizeLedgerExportFormat(rawFormat) {
  const f = String(rawFormat || 'csv')
    .trim()
    .toLowerCase()
    .replace(/^\.+/, '');
  return f === 'json' ? 'json' : 'csv';
}

function normalizeStatusFilter(rawStatus) {
  const s = String(rawStatus || 'all')
    .trim()
    .toLowerCase();
  return VALID_STATUS_FILTERS.includes(s) ? s : 'all';
}

function normalizeSourceFilter(rawSource) {
  const s = String(rawSource || 'all')
    .trim()
    .toLowerCase();
  return VALID_SOURCE_FILTERS.includes(s) ? s : 'all';
}

function normalizeSortBy(rawSort) {
  const s = String(rawSort || 'time_desc').trim();
  return VALID_SORT_OPTIONS.includes(s) ? s : 'time_desc';
}

function finiteNumOrNull(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  if (typeof val === 'string' && !val.trim()) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function neutralizeFormulaValue(value) {
  const str = String(value ?? '');
  if (!str) return '';
  return FORMULA_PREFIX_RE.test(str) ? `'${str}` : str;
}

function escapeCsvCell(value, options = {}) {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (options.isString === true) {
    str = neutralizeFormulaValue(str);
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function maskAccountIdentifier(raw, options = {}) {
  const str = String(raw || '').trim();
  if (!str) return '';
  if (str.toLowerCase() === 'unattributed') return 'unattributed';
  if (options.rawAccountScope === true) return str;
  const atIdx = str.indexOf('@');
  const local = atIdx > 0 ? str.slice(0, atIdx) : str;
  if (local.length <= 3) return `${local[0] || '*'}***`;
  if (local.length <= 6) return `${local.slice(0, 2)}***${local.slice(-1)}`;
  return `${local.slice(0, 3)}***${local.slice(-3)}`;
}

function resolveTimestampMs(rec) {
  const candidates = [
    rec?.timestampMs,
    rec?.tsMs,
    rec?.recordedAtMs,
    rec?.timestamp,
    rec?.startedAtMs
  ];
  for (const c of candidates) {
    const n = finiteNumOrNull(c);
    if (n !== null && n > 0) {
      return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
    }
  }
  const iso = rec?.created_at || rec?.createdAt || rec?.recordedAt || '';
  if (typeof iso === 'string' && iso.trim()) {
    const parsed = Date.parse(iso.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function resolveRecordSource(rec) {
  const s = String(rec?.source || '')
    .trim()
    .toLowerCase();
  if (s === 'cli') return 'cli';
  if (s === 'ide') return 'ide';
  return 'desktop';
}

function resolveRecordStatus(rec) {
  const out = String(rec?.outcomeStatus || '')
    .trim()
    .toLowerCase();
  const isStreaming = rec?.status === 'streaming' || out === 'streaming';
  if (isStreaming) return { isError: false, isStreaming: true, status: 'streaming' };
  if (!rec?.error && (!out || out === 'success' || out === 'final')) {
    return { isError: false, isStreaming: false, status: 'success' };
  }
  return { isError: true, isStreaming: false, status: 'error' };
}

function resolveModelLabel(rec) {
  const clean = (v) => {
    const s = String(v || '').trim();
    if (!s || s === 'unattributed' || /^model_placeholder_/i.test(s) || /^unknown$/i.test(s))
      return '';
    return s;
  };
  return (
    clean(rec?.modelKey) ||
    clean(rec?.modelExactId) ||
    clean(rec?.model) ||
    clean(rec?.modelLabel) ||
    ''
  );
}

function resolveLedgerPath(options = {}) {
  if (typeof options.ledgerJsonPath === 'string' && options.ledgerJsonPath.trim()) {
    return path.resolve(options.ledgerJsonPath.trim());
  }
  try {
    const { getPricingLedgerPath } = require('./meter-collector');
    if (typeof getPricingLedgerPath === 'function') {
      return path.resolve(getPricingLedgerPath(options.agDir || options.stateDir));
    }
  } catch {}
  if (options.agDir) return path.resolve(options.agDir, 'pricing_ledger_v1.json');
  if (process.env.AG_DIR) return path.resolve(process.env.AG_DIR, 'pricing_ledger_v1.json');
  const home = process.env.USERPROFILE || os.homedir();
  return path.resolve(home, '.gemini', 'antigravity', 'pricing_ledger_v1.json');
}

function resolveIncludedCacheWriteTokens(rec, cacheWrite) {
  return resolveIncludedCacheWriteTokensSpec(rec, cacheWrite);
}

function resolveNormalizedLedgerTokens(rec) {
  return resolveNormalizedLedgerTokensSpec(rec);
}

function buildExportLedgerRow(rec, callKey, options = {}) {
  const ts = resolveTimestampMs(rec);
  const isoTime = ts > 0 ? new Date(ts).toISOString() : '';
  const {
    netUncachedInput,
    cacheRead,
    cacheWrite,
    outputTokens: outp,
    totalInput,
    totalTokens
  } = resolveNormalizedLedgerTokens(rec);

  const cacheHitRate = totalInput > 0 ? Number(((cacheRead / totalInput) * 100).toFixed(1)) : null;

  const rawDurMs = finiteNumOrNull(rec?.durationMs);
  const rawDurSec = finiteNumOrNull(rec?.e2eDurationSec ?? rec?.durationSec);
  const rawTtftMs = finiteNumOrNull(rec?.ttftMs);
  const rawTtftSec = finiteNumOrNull(rec?.ttftSec);
  const rawStreamSec = finiteNumOrNull(rec?.streamingSec);

  const ttftMs =
    rawTtftMs !== null && rawTtftMs >= 0
      ? Math.round(rawTtftMs)
      : rawTtftSec !== null && rawTtftSec >= 0
        ? Math.round(rawTtftSec * 1000)
        : null;

  let durationMs = null;
  if (rawDurMs !== null && rawDurMs > 0) {
    durationMs = Math.round(rawDurMs);
  } else if (rawDurSec !== null && rawDurSec > 0) {
    durationMs = Math.round(rawDurSec * 1000);
  } else if (rawTtftSec !== null && rawStreamSec !== null && rawTtftSec + rawStreamSec > 0) {
    durationMs = Math.round((rawTtftSec + rawStreamSec) * 1000);
  } else if (rawStreamSec !== null && rawStreamSec > 0) {
    durationMs = Math.round(rawStreamSec * 1000);
  } else if (rawTtftSec !== null && rawTtftSec > 0) {
    durationMs = Math.round(rawTtftSec * 1000);
  }

  const durSecForTps = durationMs !== null && durationMs > 0 ? durationMs / 1000 : null;
  const rawTps = finiteNumOrNull(rec?.tps);
  const tps =
    rawTps !== null && rawTps > 0
      ? Number(rawTps.toFixed(1))
      : outp > 0 && durSecForTps !== null && durSecForTps >= 0.25
        ? Number((outp / durSecForTps).toFixed(1))
        : null;

  const calcFn =
    typeof options.calculateCost === 'function' ? options.calculateCost : calculateRequestApiCost;
  let costUsd = null;
  let cacheSavedUsd = 0;
  try {
    const calc = calcFn({
      ...rec,
      inputTokens: netUncachedInput,
      uncachedInputTokens: netUncachedInput,
      cacheReadTokens: cacheRead,
      cacheTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      cacheWriteTokens: cacheWrite,
      outputTokens: outp,
      totalTokens,
      inputIncludesCache: false,
      cacheCreationTokensIncluded: false,
      freshInputIncludesCacheWrite: false
    });
    const calcCost = calc && calc.isPriced ? finiteNumOrNull(calc.costUSD) : null;
    if (calcCost !== null) {
      costUsd = Number(Math.max(0, calcCost).toFixed(6));
      const calcSaved = finiteNumOrNull(calc.cacheSavingsUSD);
      if (calcSaved !== null) {
        cacheSavedUsd = Number(Math.max(0, calcSaved).toFixed(6));
      } else if (calc.matchedTier) {
        const inputUnit = finiteNumOrNull(calc.matchedTier.inputPerMillion) ?? 0;
        const cacheUnit = finiteNumOrNull(calc.matchedTier.cacheReadPerMillion) ?? 0;
        cacheSavedUsd = Number(
          Math.max(0, (cacheRead * Math.max(0, inputUnit - cacheUnit)) / 1e6).toFixed(6)
        );
      }
    }
  } catch {}

  if (costUsd === null && rec?.isPriced) {
    const recCost = finiteNumOrNull(rec.costUSD);
    if (recCost !== null) {
      costUsd = Number(Math.max(0, recCost).toFixed(6));
      const recSaved = finiteNumOrNull(rec.cacheSavingsUSD);
      cacheSavedUsd = recSaved !== null ? Number(Math.max(0, recSaved).toFixed(6)) : 0;
    }
  }

  const st = resolveRecordStatus(rec);
  const rawAccount = String(rec?.accountScopeKey || rec?.accountEmail || rec?.email || '').trim();
  const maskedAccount = maskAccountIdentifier(rawAccount, {
    rawAccountScope: options.rawAccountScope === true
  });
  const sessionId = String(rec?.sessionId || rec?.cascadeId || '').trim();
  const sessionTitle = String(rec?.sessionTitle || rec?.cascadeTitle || rec?.title || '').trim();
  const callId = String(rec?.callId || callKey || '').trim();
  const source = resolveRecordSource(rec);
  const model = resolveModelLabel(rec);
  const annSummary =
    options.annotationSummary && typeof options.annotationSummary === 'object'
      ? options.annotationSummary
      : null;
  const annotationScore = annSummary?.scoreSummary ? String(annSummary.scoreSummary) : '';
  const annotationSentiment = annSummary?.sentiment ? String(annSummary.sentiment) : '';
  const annotationLabels =
    Array.isArray(annSummary?.labels) && annSummary.labels.length > 0
      ? annSummary.labels.join(', ')
      : '';
  const annotationNote = annSummary?.note ? String(annSummary.note) : '';

  return {
    timestamp: ts,
    isoTime,
    callId,
    sessionId,
    sessionTitle,
    source,
    accountScopeKey: maskedAccount,
    model,
    status: st.status,
    inputTokens: netUncachedInput,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: outp,
    cacheHitRate,
    durationMs,
    ttftMs,
    tps,
    costUsd,
    cacheSavedUsd,
    annotationScore,
    annotationSentiment,
    annotationLabels,
    annotationNote,
    _totalTokens: totalTokens,
    _isInFlight: st.isStreaming
  };
}

function sortExportRows(rows, sortBy = 'time_desc') {
  const key = normalizeSortBy(sortBy);
  const list = Array.isArray(rows) ? rows.slice() : [];
  list.sort((a, b) => {
    const fa = a._isInFlight ? 1 : 0;
    const fb = b._isInFlight ? 1 : 0;
    if (fa !== fb) return fb - fa;

    if (key === 'time_asc') {
      const diff = (a.timestamp || 0) - (b.timestamp || 0);
      return diff !== 0 ? diff : String(a.callId || '').localeCompare(String(b.callId || ''));
    }
    if (key === 'tokens_desc') {
      const diff = (b._totalTokens || 0) - (a._totalTokens || 0);
      return diff !== 0 ? diff : (b.timestamp || 0) - (a.timestamp || 0);
    }
    if (key === 'cost_desc') {
      const diff = (b.costUsd ?? 0) - (a.costUsd ?? 0);
      return Math.abs(diff) > 1e-12 ? (diff > 0 ? 1 : -1) : (b.timestamp || 0) - (a.timestamp || 0);
    }
    if (key === 'duration_desc') {
      const diff = (b.durationMs ?? 0) - (a.durationMs ?? 0);
      return diff !== 0 ? diff : (b.timestamp || 0) - (a.timestamp || 0);
    }
    if (key === 'speed_desc') {
      const va = a.tps !== null && Number.isFinite(a.tps) && a.tps > 0;
      const vb = b.tps !== null && Number.isFinite(b.tps) && b.tps > 0;
      if (va !== vb) return va ? -1 : 1;
      if (va && vb && a.tps !== b.tps) return b.tps - a.tps;
      return (b.timestamp || 0) - (a.timestamp || 0);
    }
    if (key === 'cache_hit_asc') {
      const va = a.cacheHitRate !== null && Number.isFinite(a.cacheHitRate);
      const vb = b.cacheHitRate !== null && Number.isFinite(b.cacheHitRate);
      if (va !== vb) return va ? -1 : 1;
      if (va && vb && Math.abs(a.cacheHitRate - b.cacheHitRate) > 1e-6)
        return a.cacheHitRate - b.cacheHitRate;
      return (b.timestamp || 0) - (a.timestamp || 0);
    }
    const tDiff = (b.timestamp || 0) - (a.timestamp || 0);
    return tDiff !== 0 ? tDiff : String(b.callId || '').localeCompare(String(a.callId || ''));
  });
  return list;
}

function stripInternalRowFields(row) {
  const out = {};
  for (const col of LEDGER_CSV_COLUMNS) {
    out[col] = row[col];
  }
  return out;
}

function pickLedgerExportRequest(rawPayload = {}, options = {}) {
  const src = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const allowUsageHistory = options.allowUsageHistory !== false;
  const rawMode = String(src.mode || 'ledger')
    .trim()
    .toLowerCase();
  const mode = allowUsageHistory && rawMode === 'usage-history' ? 'usage-history' : 'ledger';

  const picked = {
    mode,
    format: normalizeLedgerExportFormat(src.format)
  };

  if (typeof src.suggestedFilename === 'string' && src.suggestedFilename.trim()) {
    picked.suggestedFilename = src.suggestedFilename.trim();
  }

  if (mode === 'usage-history') {
    if (typeof src.content === 'string') {
      picked.content = src.content;
    }
    const cnt = finiteNumOrNull(src.count);
    if (cnt !== null && cnt >= 0) {
      picked.count = Math.round(cnt);
    }
    return picked;
  }

  picked.status = normalizeStatusFilter(src.status ?? src.statusFilter);
  picked.source = normalizeSourceFilter(src.source ?? src.sourceFilter);
  picked.annotationFilter = normalizeAnnotationFilter(src.annotationFilter ?? src.annotationStatus);
  if (typeof src.accountScopeKey === 'string' && src.accountScopeKey.trim()) {
    picked.accountScopeKey = src.accountScopeKey.trim();
  } else if (typeof src.accountScope === 'string' && src.accountScope.trim()) {
    picked.accountScopeKey = src.accountScope.trim();
  } else {
    picked.accountScopeKey = 'all';
  }
  picked.sortBy = normalizeSortBy(src.sortBy);

  const startMs = finiteNumOrNull(src.startMs);
  if (startMs !== null && startMs > 0) picked.startMs = startMs;
  const endMs = finiteNumOrNull(src.endMs);
  if (endMs !== null && endMs > 0) picked.endMs = endMs;
  if (src.rawAccountScope === true) picked.rawAccountScope = true;

  return picked;
}

function queryFilteredLedgerRecords(payload = {}, options = {}) {
  const safePayload = pickLedgerExportRequest(payload, { allowUsageHistory: false });
  const ledgerJsonPath = resolveLedgerPath({
    ledgerJsonPath: options.ledgerJsonPath,
    agDir: options.agDir,
    stateDir: options.stateDir
  });
  const statusFilter = normalizeStatusFilter(safePayload.status);
  const sourceFilter = normalizeSourceFilter(safePayload.source);
  const annotationFilter = normalizeAnnotationFilter(safePayload.annotationFilter);
  const rawScope = String(safePayload.accountScopeKey ?? 'all').trim();
  const scopeNorm = rawScope.toLowerCase();
  const sortBy = normalizeSortBy(safePayload.sortBy);
  const startMs = finiteNumOrNull(safePayload.startMs);
  const endMs = finiteNumOrNull(safePayload.endMs);
  const rawAccountScope = safePayload.rawAccountScope === true;

  const sqliteQuery = {
    includeHot: options.includeHot !== false,
    includeColdArchive: options.includeColdArchive !== false
  };
  if (scopeNorm && scopeNorm !== 'all' && scopeNorm !== 'unattributed') {
    sqliteQuery.accountScopeKey = rawScope;
  }
  if (startMs !== null && startMs > 0) sqliteQuery.startMs = startMs;
  if (endMs !== null && endMs > 0) sqliteQuery.endMs = endMs;

  const candidates = [];
  const seenCallIds = new Set();

  const collect = (call, callKey) => {
    if (!call || typeof call !== 'object') return;
    const src = resolveRecordSource(call);
    if (sourceFilter !== 'all' && src !== sourceFilter) return;

    const recScopeNorm = String(call.accountScopeKey || '')
      .trim()
      .toLowerCase();
    if (scopeNorm === 'unattributed') {
      if (recScopeNorm && recScopeNorm !== 'unattributed') return;
    } else if (scopeNorm && scopeNorm !== 'all') {
      if (recScopeNorm !== scopeNorm) return;
    }

    const st = resolveRecordStatus(call);
    if (statusFilter === 'success' && st.isError) return;
    if (statusFilter === 'error' && !st.isError) return;

    const tok = resolveNormalizedLedgerTokens(call);
    if (tok.totalTokens <= 0 && !st.isError && !st.isStreaming) return;

    const ts = resolveTimestampMs(call);
    if (startMs !== null && startMs > 0 && ts > 0 && ts < startMs) return;
    if (endMs !== null && endMs > 0 && ts > 0 && ts > endMs) return;

    const dedupKey = String(
      call.callId || callKey || `${src}:${call.cascadeId || ''}:${call.stepIndex ?? ''}:${ts}`
    );
    if (seenCallIds.has(dedupKey)) return;
    seenCallIds.add(dedupKey);

    candidates.push({ call, callKey });
  };

  const streamRes = forEachSqliteLedgerCallsInWindowSync(ledgerJsonPath, sqliteQuery, collect);
  if (streamRes.coldArchiveFailed) {
    const err = new Error('sqlite_cold_archive_read_failed');
    err.errorCode = 'archive_read_failed';
    err.retryable = true;
    throw err;
  }
  let scanned = streamRes.scanned || 0;
  if (sqliteQuery.includeHot && !streamRes.hotOk) {
    if (fs.existsSync(getPricingLedgerSqlitePath(ledgerJsonPath))) {
      const err = new Error('sqlite_hot_stream_failed');
      err.errorCode = 'archive_read_failed';
      err.retryable = true;
      throw err;
    }
    if (fs.existsSync(ledgerJsonPath)) {
      const meta = streamLedgerCallsSync(ledgerJsonPath, (key, call) => collect(call, key));
      scanned += meta.totalCalls;
    }
  }

  let annotationsIndex = { byCallKey: {}, byCascadeStep: {}, byUnboundCascadeStep: {} };
  if (candidates.length > 0) {
    const selectedCallKeys = [];
    const selectedSteps = [];
    for (const item of candidates) {
      const ck = String(item.callKey || '').trim();
      const cid = String(item.call?.callId || '').trim();
      if (ck) selectedCallKeys.push(ck);
      if (cid && cid !== ck) selectedCallKeys.push(cid);
      const stepKey = makeCascadeStepKey(
        item.call?.cascadeId || item.call?.sessionId || '',
        item.call?.stepIndex
      );
      if (stepKey) selectedSteps.push(stepKey);
    }
    annotationsIndex = loadAnnotationsIndexSync(ledgerJsonPath, {
      ...options,
      callKeys: selectedCallKeys,
      cascadeSteps: selectedSteps
    });
  }

  const resolveRecordAnnotationSummary = (call, callKey) => {
    const ck = String(callKey || '').trim();
    const cid = String(call?.callId || '').trim();
    if (ck && annotationsIndex.byCallKey[ck]) return annotationsIndex.byCallKey[ck];
    if (cid && annotationsIndex.byCallKey[cid]) return annotationsIndex.byCallKey[cid];
    const stepKey = makeCascadeStepKey(call?.cascadeId || call?.sessionId || '', call?.stepIndex);
    if (!stepKey) return null;
    if (ck || cid) {
      return annotationsIndex.byUnboundCascadeStep?.[stepKey] || null;
    }
    return annotationsIndex.byCascadeStep?.[stepKey] || null;
  };

  const matched = [];
  for (const { call, callKey } of candidates) {
    const annSummary = resolveRecordAnnotationSummary(call, callKey);
    if (annotationFilter === 'annotated' && !(annSummary && annSummary.count > 0)) continue;
    if (annotationFilter === 'positive' && annSummary?.sentiment !== 'positive') continue;
    if (annotationFilter === 'negative' && annSummary?.sentiment !== 'negative') continue;
    matched.push(
      buildExportLedgerRow(call, callKey, {
        rawAccountScope,
        calculateCost: options.calculateCost,
        annotationSummary: annSummary
      })
    );
  }

  const sorted = sortExportRows(matched, sortBy).map(stripInternalRowFields);

  let totalCostUsd = 0;
  let totalCacheSavedUsd = 0;
  let totalTokens = 0;
  for (const r of sorted) {
    if (r.costUsd !== null && Number.isFinite(r.costUsd)) totalCostUsd += r.costUsd;
    if (r.cacheSavedUsd !== null && Number.isFinite(r.cacheSavedUsd))
      totalCacheSavedUsd += r.cacheSavedUsd;
    totalTokens +=
      (r.inputTokens || 0) +
      (r.cacheReadTokens || 0) +
      (r.cacheWriteTokens || 0) +
      (r.outputTokens || 0);
  }

  return {
    ok: true,
    sqliteOk: Boolean(streamRes && streamRes.ok),
    scanned,
    records: sorted,
    filters: {
      status: statusFilter,
      source: sourceFilter,
      annotationFilter,
      accountScopeKey:
        scopeNorm && scopeNorm !== 'all'
          ? maskAccountIdentifier(rawScope, { rawAccountScope })
          : 'all',
      sortBy,
      ...(startMs !== null ? { startMs } : {}),
      ...(endMs !== null ? { endMs } : {})
    },
    summary: {
      count: sorted.length,
      totalTokens,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      totalCacheSavedUsd: Number(totalCacheSavedUsd.toFixed(6))
    }
  };
}

function formatLedgerCsv(records) {
  const list = Array.isArray(records) ? records : [];
  const lines = [LEDGER_CSV_COLUMNS.join(',')];
  for (const rec of list) {
    const row = LEDGER_CSV_COLUMNS.map((col) =>
      escapeCsvCell(rec?.[col], {
        isString: LEDGER_STRING_COLUMNS.has(col)
      })
    );
    lines.push(row.join(','));
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

function formatLedgerJson(records, meta = {}) {
  const list = Array.isArray(records) ? records : [];
  const doc = {
    exportedAt: meta.exportedAt || new Date().toISOString(),
    schemaVersion: 1,
    count: list.length,
    filters: meta.filters || {},
    summary: meta.summary || { count: list.length },
    records: list
  };
  return JSON.stringify(doc, null, 2);
}

function sanitizeLedgerFilename(rawName, format = 'csv', fallbackStem = 'request-ledger') {
  const ext = normalizeLedgerExportFormat(format);
  let stem = String(rawName || '').trim();
  stem = stem.replace(/^.*[/\\]/, '').replace(/\.(?:csv|json)$/i, '');
  stem = stem
    .replace(/[\r\n\t]+/g, ' ')
    .replace(ILLEGAL_FILENAME_CHARS_RE, '-')
    .replace(/\.\.+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[\s.-]+|[\s.-]+$/g, '');
  stem = truncateUtfSafe(stem, 72, 180).replace(/[\s.-]+$/g, '');
  if (!stem || isWindowsReservedName(stem)) {
    stem = fallbackStem;
  }
  return `${stem}.${ext}`;
}

function buildDefaultLedgerFilename(format, filters = {}, nowDate = new Date()) {
  const ext = normalizeLedgerExportFormat(format);
  const pad2 = (n) => String(n).padStart(2, '0');
  const d = nowDate instanceof Date ? nowDate : new Date(nowDate);
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const statusPart = filters.status && filters.status !== 'all' ? `-${filters.status}` : '';
  const rawName = `request-ledger${statusPart}-${stamp}`;
  return sanitizeLedgerFilename(rawName, ext, 'request-ledger');
}

async function prepareLedgerExportAsync(safePayload, options = {}) {
  const format = normalizeLedgerExportFormat(safePayload.format);
  const mimeType = format === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8';

  if (safePayload.mode === 'usage-history') {
    const content = typeof safePayload.content === 'string' ? safePayload.content : '';
    const count = Math.max(0, Number(safePayload.count || 0) || 0);
    const suggestedFilename = sanitizeLedgerFilename(
      safePayload.suggestedFilename || 'usage-history',
      format,
      'usage-history'
    );
    return {
      empty: !content,
      format,
      mimeType,
      count: content ? count : 0,
      suggestedFilename,
      summary: null,
      content
    };
  }

  const queryRes = queryFilteredLedgerRecords(safePayload, options);
  const count = queryRes.records.length;
  const summary = queryRes.summary;
  const suggestedFilename = safePayload.suggestedFilename
    ? sanitizeLedgerFilename(safePayload.suggestedFilename, format, 'request-ledger')
    : buildDefaultLedgerFilename(format, queryRes.filters);

  if (count === 0) {
    return {
      empty: true,
      format,
      mimeType,
      count: 0,
      suggestedFilename,
      summary,
      content: ''
    };
  }

  const content =
    format === 'json'
      ? formatLedgerJson(queryRes.records, { filters: queryRes.filters, summary })
      : formatLedgerCsv(queryRes.records);

  return {
    empty: false,
    format,
    mimeType,
    count,
    suggestedFilename,
    summary,
    content
  };
}

async function exportLedgerContentAsync(payload = {}, options = {}) {
  const startedAt = Date.now();
  const safePayload = pickLedgerExportRequest(payload, { allowUsageHistory: false });
  const prepared = await prepareLedgerExportAsync(safePayload, options);
  const durationMs = Date.now() - startedAt;

  if (prepared.empty) {
    return {
      ok: true,
      empty: true,
      canceled: false,
      format: prepared.format,
      count: 0,
      suggestedFilename: prepared.suggestedFilename,
      savedPath: null,
      ...(prepared.summary ? { summary: prepared.summary } : {}),
      durationMs
    };
  }

  return {
    ok: true,
    canceled: false,
    empty: false,
    format: prepared.format,
    mimeType: prepared.mimeType,
    count: prepared.count,
    suggestedFilename: prepared.suggestedFilename,
    savedPath: null,
    byteLength: Buffer.byteLength(prepared.content, 'utf8'),
    ...(prepared.summary ? { summary: prepared.summary } : {}),
    durationMs,
    content: prepared.content
  };
}

async function exportLedgerToDiskAsync(payload = {}, options = {}) {
  const startedAt = Date.now();
  if (typeof options.showSaveDialog !== 'function') {
    return buildLedgerExportErrorResponse('save_dialog_unavailable', {
      error: 'save_dialog_required',
      durationMs: Date.now() - startedAt
    });
  }

  const safePayload = pickLedgerExportRequest(payload, { allowUsageHistory: true });
  const prepared = await prepareLedgerExportAsync(safePayload, options);

  if (prepared.empty) {
    return {
      ok: true,
      empty: true,
      canceled: false,
      format: prepared.format,
      count: 0,
      suggestedFilename: prepared.suggestedFilename,
      ...(prepared.summary ? { summary: prepared.summary } : {}),
      durationMs: Date.now() - startedAt
    };
  }

  const defaultDir = options.defaultDir || path.join(os.homedir(), 'Downloads');
  const dialogRes = await options.showSaveDialog({
    defaultPath: path.join(defaultDir, prepared.suggestedFilename),
    suggestedFilename: prepared.suggestedFilename,
    format: prepared.format
  });

  if (
    dialogRes?.canceled ||
    typeof dialogRes?.filePath !== 'string' ||
    !dialogRes.filePath.trim()
  ) {
    return {
      ok: true,
      canceled: true,
      empty: false,
      format: prepared.format,
      count: prepared.count,
      suggestedFilename: prepared.suggestedFilename,
      ...(prepared.summary ? { summary: prepared.summary } : {}),
      durationMs: Date.now() - startedAt
    };
  }

  if (dialogRes.filePath.includes('\0')) {
    return buildLedgerExportErrorResponse('invalid_save_path', {
      error: 'invalid_save_path',
      durationMs: Date.now() - startedAt
    });
  }

  const savedPath = path.resolve(dialogRes.filePath);
  await writeExportFileAtomically(savedPath, prepared.content, 'utf8', options);

  return {
    ok: true,
    canceled: false,
    empty: false,
    format: prepared.format,
    mimeType: prepared.mimeType,
    count: prepared.count,
    suggestedFilename: prepared.suggestedFilename,
    savedPath,
    byteLength: Buffer.byteLength(prepared.content, 'utf8'),
    ...(prepared.summary ? { summary: prepared.summary } : {}),
    durationMs: Date.now() - startedAt
  };
}

async function exportLedgerAsync(payload = {}, options = {}) {
  if (typeof options.showSaveDialog === 'function') {
    return exportLedgerToDiskAsync(payload, options);
  }
  return exportLedgerContentAsync(payload, options);
}

module.exports = {
  LEDGER_CSV_COLUMNS,
  VALID_EXPORT_FORMATS,
  VALID_STATUS_FILTERS,
  VALID_SOURCE_FILTERS,
  VALID_ANNOTATION_FILTERS,
  VALID_SORT_OPTIONS,
  LEDGER_EXPORT_ERROR_CODES,
  LEDGER_EXPORT_RETRYABLE_BY_CODE,
  classifyLedgerExportError,
  buildLedgerExportErrorResponse,
  normalizeLedgerExportFormat,
  normalizeStatusFilter,
  normalizeSourceFilter,
  normalizeSortBy,
  neutralizeFormulaValue,
  escapeCsvCell,
  maskAccountIdentifier,
  resolveRecordSource,
  resolveNormalizedLedgerTokens,
  resolveLedgerPath,
  buildExportLedgerRow,
  sortExportRows,
  pickLedgerExportRequest,
  queryFilteredLedgerRecords,
  formatLedgerCsv,
  formatLedgerJson,
  sanitizeLedgerFilename,
  buildDefaultLedgerFilename,
  exportLedgerContentAsync,
  exportLedgerToDiskAsync,
  exportLedgerAsync
};
