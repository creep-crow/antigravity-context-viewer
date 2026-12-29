'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  forEachSqliteLedgerCallsInWindowSync,
  forEachSqliteLedgerCallsByCandidatesSync,
  getPricingLedgerSqlitePath,
  getPricingLedgerColdArchivePath,
  streamLedgerCallsSync
} = require('./meter-storage');
const { calculateRequestApiCost } = require('./meter-core');
const {
  resolveNormalizedLedgerTokens: resolveNormalizedLedgerTokensSpec
} = require('./meter-metrics-spec');
const {
  isWindowsReservedName,
  truncateUtfSafe,
  writeExportFileAtomically
} = require('./meter-session-export');
const {
  loadAnnotationsIndexSync,
  loadAnnotationFilterCandidatesSync,
  makeCascadeStepKey,
  normalizeAnnotationFilter,
  VALID_ANNOTATION_FILTERS
} = require('./meter-annotations');
const {
  normalizeLedgerFilter,
  resolveRecordStatus,
  resolveLedgerRecordCost,
  matchesLedgerFilter,
  buildActiveFilterMetadata
} = require('./meter-ledger-filter');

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
  const resolvedCost =
    options.resolvedCost && typeof options.resolvedCost === 'object'
      ? options.resolvedCost
      : resolveLedgerRecordCost(
          rec,
          {
            netUncachedInput,
            cacheRead,
            cacheWrite,
            outputTokens: outp,
            totalInput,
            totalTokens
          },
          { calculateCost: calcFn }
        );
  const rawCostUsd = resolvedCost.costUsd;
  const rawCacheSavedUsd = resolvedCost.cacheSavedUsd || 0;
  const costUsd = rawCostUsd !== null ? Number(rawCostUsd.toFixed(6)) : null;
  const cacheSavedUsd = Number(rawCacheSavedUsd.toFixed(6));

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
    _rawCostUsd: rawCostUsd,
    _rawCacheSavedUsd: rawCacheSavedUsd,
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
      const diff = (b._rawCostUsd ?? b.costUsd ?? 0) - (a._rawCostUsd ?? a.costUsd ?? 0);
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

  const filter = normalizeLedgerFilter(src);
  picked.status = filter.status;
  picked.source = filter.source;
  picked.annotationFilter = filter.annotationFilter;
  picked.accountScopeKey = filter.accountScopeKey;
  picked.sortBy = filter.sortBy;
  if (filter.query) picked.query = filter.query;
  if (filter.models.length > 0) picked.models = filter.models;
  if (filter.startMs !== null) picked.startMs = filter.startMs;
  if (filter.endMs !== null) picked.endMs = filter.endMs;
  if (filter.minCostUsd !== null) picked.minCostUsd = filter.minCostUsd;
  if (filter.maxCostUsd !== null) picked.maxCostUsd = filter.maxCostUsd;
  if (filter.minDurationMs !== null) picked.minDurationMs = filter.minDurationMs;
  if (filter.maxDurationMs !== null) picked.maxDurationMs = filter.maxDurationMs;
  if (filter.minTokens !== null) picked.minTokens = filter.minTokens;
  if (filter.maxTokens !== null) picked.maxTokens = filter.maxTokens;
  if (filter.maxCacheHitPct !== null) picked.maxCacheHitPct = filter.maxCacheHitPct;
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
  const normalizedFilter = { ...normalizeLedgerFilter(safePayload), __normalized: true };
  const sourceFilter = normalizedFilter.source;
  const annotationFilter = normalizedFilter.annotationFilter;
  const rawScope = String(normalizedFilter.accountScopeKey ?? 'all').trim();
  const scopeNorm = rawScope.toLowerCase();
  const sortBy = normalizedFilter.sortBy;
  const startMs = normalizedFilter.startMs;
  const endMs = normalizedFilter.endMs;
  const rawAccountScope = safePayload.rawAccountScope === true;

  const sqliteQuery = {
    includeHot: options.includeHot !== false,
    includeColdArchive: options.includeColdArchive !== false,
    ...(options.DatabaseSync ? { DatabaseSync: options.DatabaseSync } : {})
  };
  if (scopeNorm && scopeNorm !== 'all' && scopeNorm !== 'unattributed') {
    sqliteQuery.accountScopeKey = rawScope;
  }
  if (sourceFilter !== 'all') sqliteQuery.source = sourceFilter;
  if (startMs !== null && startMs > 0) sqliteQuery.startMs = startMs;
  if (endMs !== null && endMs > 0) sqliteQuery.endMs = endMs;
  if (normalizedFilter.models.length > 0) sqliteQuery.models = normalizedFilter.models;

  const candidates = [];
  const seenCallIds = new Set();

  const calcFn =
    typeof options.calculateCost === 'function' ? options.calculateCost : calculateRequestApiCost;

  const collect = (call, callKey) => {
    if (!call || typeof call !== 'object') return;
    const src = resolveRecordSource(call);
    const ts = resolveTimestampMs(call);
    const dedupKey = String(
      call.callId || callKey || `${src}:${call.cascadeId || ''}:${call.stepIndex ?? ''}:${ts}`
    );
    if (seenCallIds.has(dedupKey)) return;

    let resolvedCost = null;
    const isOk = matchesLedgerFilter(call, normalizedFilter, {
      callKey,
      requirePositiveTokensOrError: true,
      resolveModelLabel,
      resolveCost: (rec, tokens) => {
        resolvedCost = resolveLedgerRecordCost(rec, tokens, { calculateCost: calcFn });
        return resolvedCost;
      }
    });
    if (!isOk) return;

    seenCallIds.add(dedupKey);
    candidates.push({ call, callKey, resolvedCost });
  };

  const hotSqlitePath = sqliteQuery.includeHot ? getPricingLedgerSqlitePath(ledgerJsonPath) : '';
  const hasHotSqlite = Boolean(hotSqlitePath && fs.existsSync(hotSqlitePath));
  const coldSqlitePath = sqliteQuery.includeColdArchive
    ? getPricingLedgerColdArchivePath(ledgerJsonPath)
    : '';
  const hasColdSqlite = Boolean(coldSqlitePath && fs.existsSync(coldSqlitePath));
  const canUseAnnotationFirst =
    annotationFilter !== 'all' &&
    (hasHotSqlite || hasColdSqlite) &&
    (!sqliteQuery.includeHot || hasHotSqlite);

  let streamRes;
  let scanned = 0;
  let annotationsIndex = { byCallKey: {}, byCascadeStep: {}, byUnboundCascadeStep: {} };

  if (canUseAnnotationFirst) {
    const candidateRes = loadAnnotationFilterCandidatesSync(
      ledgerJsonPath,
      annotationFilter,
      options
    );
    annotationsIndex = candidateRes.annotationsIndex || {
      byCallKey: {},
      byCascadeStep: {},
      byUnboundCascadeStep: {}
    };
    const callKeys = candidateRes.callKeys || [];
    const unboundSteps = candidateRes.unboundSteps || [];
    const allSteps = candidateRes.allSteps || [];

    streamRes = forEachSqliteLedgerCallsByCandidatesSync(
      ledgerJsonPath,
      sqliteQuery,
      { callKeys, unboundSteps, allSteps },
      collect
    );
    if (streamRes.coldArchiveFailed) {
      const err = new Error('sqlite_cold_archive_read_failed');
      err.errorCode = 'archive_read_failed';
      err.retryable = true;
      throw err;
    }
    scanned = streamRes.scanned || 0;
    if (sqliteQuery.includeHot && !streamRes.hotOk) {
      const err = new Error('sqlite_hot_stream_failed');
      err.errorCode = 'archive_read_failed';
      err.retryable = true;
      throw err;
    }
  } else {
    streamRes = forEachSqliteLedgerCallsInWindowSync(ledgerJsonPath, sqliteQuery, collect);
    if (streamRes.coldArchiveFailed) {
      const err = new Error('sqlite_cold_archive_read_failed');
      err.errorCode = 'archive_read_failed';
      err.retryable = true;
      throw err;
    }
    scanned = streamRes.scanned || 0;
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
  for (const { call, callKey, resolvedCost } of candidates) {
    const annSummary = resolveRecordAnnotationSummary(call, callKey);
    if (annotationFilter === 'annotated' && !(annSummary && annSummary.count > 0)) continue;
    if (annotationFilter === 'positive' && annSummary?.sentiment !== 'positive') continue;
    if (annotationFilter === 'negative' && annSummary?.sentiment !== 'negative') continue;
    matched.push(
      buildExportLedgerRow(call, callKey, {
        rawAccountScope,
        calculateCost: calcFn,
        resolvedCost,
        annotationSummary: annSummary
      })
    );
  }

  const sortedWithRaw = sortExportRows(matched, sortBy);

  let totalCostUsd = 0;
  let totalCacheSavedUsd = 0;
  let totalTokens = 0;
  let totalInputAll = 0;
  let totalCacheReadAll = 0;
  for (const r of sortedWithRaw) {
    const rawCost = r._rawCostUsd !== undefined ? r._rawCostUsd : r.costUsd;
    const rawSaved = r._rawCacheSavedUsd !== undefined ? r._rawCacheSavedUsd : r.cacheSavedUsd;
    if (rawCost !== null && Number.isFinite(rawCost)) totalCostUsd += rawCost;
    if (rawSaved !== null && Number.isFinite(rawSaved)) totalCacheSavedUsd += rawSaved;
    const rowInput = (r.inputTokens || 0) + (r.cacheReadTokens || 0) + (r.cacheWriteTokens || 0);
    totalInputAll += rowInput;
    totalCacheReadAll += r.cacheReadTokens || 0;
    totalTokens += rowInput + (r.outputTokens || 0);
  }
  const sorted = sortedWithRaw.map(stripInternalRowFields);
  const avgCacheHitPct =
    totalInputAll > 0 ? Number(((totalCacheReadAll / totalInputAll) * 100).toFixed(1)) : null;

  return {
    ok: true,
    sqliteOk: Boolean(streamRes && streamRes.ok),
    scanned,
    records: sorted,
    filters: buildActiveFilterMetadata(normalizedFilter, {
      accountScopeKey:
        scopeNorm && scopeNorm !== 'all'
          ? maskAccountIdentifier(rawScope, { rawAccountScope })
          : 'all'
    }),
    summary: {
      count: sorted.length,
      totalTokens,
      avgCacheHitPct,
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
