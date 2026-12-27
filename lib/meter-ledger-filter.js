'use strict';
(function (rootFactory) {
  const api = rootFactory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof globalThis !== 'undefined') {
    globalThis.__AGLedgerFilter = api;
  }
})(function () {
  'use strict';

  const VALID_STATUS_FILTERS = Object.freeze(['all', 'success', 'error']);
  const VALID_SOURCE_FILTERS = Object.freeze(['all', 'desktop', 'cli', 'ide']);
  const VALID_ANNOTATION_FILTERS = Object.freeze(['all', 'annotated', 'positive', 'negative']);
  const VALID_SORT_OPTIONS = Object.freeze([
    'time_desc',
    'time_asc',
    'tokens_desc',
    'cost_desc',
    'duration_desc',
    'speed_desc',
    'cache_hit_asc'
  ]);
  const DATE_RANGE_PRESETS = Object.freeze(['all', 'today', '24h', '7d', '30d']);
  const DEFAULT_QUERY_LIMIT = 50;
  const MAX_QUERY_LIMIT = 500;
  const MAX_QUERY_TEXT_LEN = 256;
  const MAX_MODELS_FILTER = 50;

  function finiteNumOrNull(val) {
    if (val === null || val === undefined || typeof val === 'boolean') return null;
    if (typeof val === 'string' && !val.trim()) return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function nonNegNumOrNull(val) {
    const n = finiteNumOrNull(val);
    return n !== null && n >= 0 ? n : null;
  }

  function posMsOrNull(val) {
    const n = finiteNumOrNull(val);
    if (n === null || n <= 0) return null;
    return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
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

  function normalizeAnnotationFilter(rawAnnotation) {
    const s = String(rawAnnotation || 'all')
      .trim()
      .toLowerCase();
    return VALID_ANNOTATION_FILTERS.includes(s) ? s : 'all';
  }

  function normalizeSortBy(rawSort) {
    const s = String(rawSort || 'time_desc').trim();
    return VALID_SORT_OPTIONS.includes(s) ? s : 'time_desc';
  }

  function normalizeAccountScopeKey(rawScope) {
    const s = typeof rawScope === 'string' ? rawScope.trim() : '';
    return s || 'all';
  }

  function normalizeQueryText(rawQuery) {
    if (typeof rawQuery !== 'string') return '';
    const trimmed = rawQuery.trim();
    if (!trimmed) return '';
    return trimmed.length > MAX_QUERY_TEXT_LEN ? trimmed.slice(0, MAX_QUERY_TEXT_LEN) : trimmed;
  }

  function normalizeModelsFilter(rawModels) {
    let items = [];
    if (Array.isArray(rawModels)) {
      items = rawModels;
    } else if (typeof rawModels === 'string' && rawModels.trim()) {
      items = rawModels.split(',');
    }
    const out = [];
    const seen = new Set();
    for (const item of items) {
      const s = String(item || '').trim();
      if (!s || s.toLowerCase() === 'all') continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= MAX_MODELS_FILTER) break;
    }
    return out;
  }

  function normalizeCacheHitPctBound(raw) {
    const n = nonNegNumOrNull(raw);
    if (n === null) return null;
    return Math.min(100, Math.max(0, n));
  }

  function normalizeDatePreset(rawPreset) {
    const s = String(rawPreset || 'all')
      .trim()
      .toLowerCase();
    return DATE_RANGE_PRESETS.includes(s) ? s : 'all';
  }

  function resolveDatePresetBounds(preset, nowMs = Date.now()) {
    const norm = normalizeDatePreset(preset);
    const now =
      Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.round(Number(nowMs)) : Date.now();
    if (norm === 'today') {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      return { startMs: d.getTime(), endMs: null };
    }
    if (norm === '24h') return { startMs: now - 24 * 60 * 60 * 1000, endMs: null };
    if (norm === '7d') return { startMs: now - 7 * 24 * 60 * 60 * 1000, endMs: null };
    if (norm === '30d') return { startMs: now - 30 * 24 * 60 * 60 * 1000, endMs: null };
    return { startMs: null, endMs: null };
  }

  function normalizeLedgerFilter(raw = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const query = normalizeQueryText(src.query ?? src.search ?? src.q ?? '');
    const models = normalizeModelsFilter(src.models ?? src.model ?? null);
    const status = normalizeStatusFilter(src.status ?? src.statusFilter);
    const source = normalizeSourceFilter(src.source ?? src.sourceFilter);
    const annotationFilter = normalizeAnnotationFilter(
      src.annotationFilter ?? src.annotationStatus
    );
    const accountScopeKey = normalizeAccountScopeKey(src.accountScopeKey ?? src.accountScope);
    const sortBy = normalizeSortBy(src.sortBy);

    const startMs = posMsOrNull(src.startMs);
    const endMs = posMsOrNull(src.endMs);
    const minCostUsd = nonNegNumOrNull(src.minCostUsd);
    const maxCostUsd = nonNegNumOrNull(src.maxCostUsd);
    const minDurationMs = nonNegNumOrNull(src.minDurationMs);
    const maxDurationMs = nonNegNumOrNull(src.maxDurationMs);
    const minTokens = nonNegNumOrNull(src.minTokens);
    const maxTokens = nonNegNumOrNull(src.maxTokens);
    const maxCacheHitPct = normalizeCacheHitPctBound(src.maxCacheHitPct);

    return {
      query,
      models,
      status,
      source,
      annotationFilter,
      accountScopeKey,
      sortBy,
      startMs,
      endMs,
      minCostUsd,
      maxCostUsd,
      minDurationMs,
      maxDurationMs,
      minTokens: minTokens !== null ? Math.round(minTokens) : null,
      maxTokens: maxTokens !== null ? Math.round(maxTokens) : null,
      maxCacheHitPct
    };
  }

  function pickLedgerQueryRequest(rawPayload = {}) {
    const src = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const filter = normalizeLedgerFilter(src);
    const rawOffset = finiteNumOrNull(src.offset);
    const offset = rawOffset !== null && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
    const rawLimit = finiteNumOrNull(src.limit);
    const limit =
      rawLimit !== null && rawLimit > 0
        ? Math.min(MAX_QUERY_LIMIT, Math.max(1, Math.floor(rawLimit)))
        : DEFAULT_QUERY_LIMIT;
    return {
      ...filter,
      offset,
      limit,
      includeHot: src.includeHot !== false,
      includeColdArchive: src.includeColdArchive !== false
    };
  }

  function hasActiveLedgerFacets(filter = {}) {
    const f = normalizeLedgerFilter(filter);
    return Boolean(
      f.query ||
        f.models.length > 0 ||
        f.status !== 'all' ||
        f.annotationFilter !== 'all' ||
        f.startMs !== null ||
        f.endMs !== null ||
        f.minCostUsd !== null ||
        f.maxCostUsd !== null ||
        f.minDurationMs !== null ||
        f.maxDurationMs !== null ||
        f.minTokens !== null ||
        f.maxTokens !== null ||
        f.maxCacheHitPct !== null
    );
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
    const isStreaming = Boolean(
      rec?.isInFlight ||
        rec?.status === 'streaming' ||
        rec?.status === 'queued' ||
        rec?.status === 'pending' ||
        out === 'streaming'
    );
    if (isStreaming) return { isError: false, isStreaming: true, status: 'streaming' };
    if (!rec?.error && (!out || out === 'success' || out === 'final')) {
      return { isError: false, isStreaming: false, status: 'success' };
    }
    return { isError: true, isStreaming: false, status: 'error' };
  }

  function resolveCacheWriteTokens(rec) {
    const raw =
      rec?.cacheCreationInputTokens ??
      rec?.cache_creation_input_tokens ??
      rec?.cache_creation_tokens ??
      rec?.cacheWriteTokens ??
      rec?.cacheWriteInputTokens ??
      rec?.cacheCreationTokens ??
      rec?.cacheWrite ??
      null;
    const n = finiteNumOrNull(raw);
    return n !== null ? Math.max(0, Math.round(n)) : 0;
  }

  function resolveIncludedCacheWriteTokens(rec, cacheWrite) {
    if (!(cacheWrite > 0) || !rec || typeof rec !== 'object') return 0;
    if (rec.cacheCreationTokensIncluded === true || rec.freshInputIncludesCacheWrite === true) {
      return cacheWrite;
    }
    const includedNum = finiteNumOrNull(rec.cacheCreationTokensIncluded);
    if (includedNum !== null && includedNum > 0) {
      return Math.min(cacheWrite, Math.round(includedNum));
    }
    return 0;
  }

  function getSharedMetricsSpec() {
    if (typeof globalThis !== 'undefined' && globalThis.__AGMetricsSpec) {
      return globalThis.__AGMetricsSpec;
    }
    if (typeof require === 'function') {
      try {
        return require('./meter-metrics-spec');
      } catch {}
    }
    return null;
  }

  function resolveNormalizedTokens(rec) {
    const spec = getSharedMetricsSpec();
    if (spec && typeof spec.resolveNormalizedLedgerTokens === 'function') {
      return spec.resolveNormalizedLedgerTokens(rec);
    }
    const rawInput = Math.max(
      0,
      Math.round(finiteNumOrNull(rec?.inputTokens ?? rec?.input_tokens ?? rec?.input) ?? 0)
    );
    const cacheRead = Math.max(
      0,
      Math.round(
        finiteNumOrNull(
          rec?.cacheReadTokens ?? rec?.cache_read_tokens ?? rec?.cacheTokens ?? rec?.cached
        ) ?? 0
      )
    );
    const cacheWrite = resolveCacheWriteTokens(rec);
    const outputTokens = Math.max(
      0,
      Math.round(finiteNumOrNull(rec?.outputTokens ?? rec?.output_tokens ?? rec?.output) ?? 0)
    );
    const explicitUncached = finiteNumOrNull(rec?.uncachedInputTokens);
    const includedCacheWrite = resolveIncludedCacheWriteTokens(rec, cacheWrite);

    let netUncachedInput;
    if (explicitUncached !== null && explicitUncached >= 0) {
      netUncachedInput = Math.round(explicitUncached);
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
      outputTokens,
      totalInput,
      totalTokens
    };
  }

  function resolveDurationMs(rec) {
    const rawDurMs = finiteNumOrNull(rec?.durationMs);
    if (rawDurMs !== null && rawDurMs > 0) return Math.round(rawDurMs);
    const rawDurSec = finiteNumOrNull(rec?.e2eDurationSec ?? rec?.durationSec);
    if (rawDurSec !== null && rawDurSec > 0) return Math.round(rawDurSec * 1000);
    const rawTtftSec = finiteNumOrNull(rec?.ttftSec);
    const rawStreamSec = finiteNumOrNull(rec?.streamingSec);
    if (rawTtftSec !== null && rawStreamSec !== null && rawTtftSec + rawStreamSec > 0) {
      return Math.round((rawTtftSec + rawStreamSec) * 1000);
    }
    if (rawStreamSec !== null && rawStreamSec > 0) return Math.round(rawStreamSec * 1000);
    if (rawTtftSec !== null && rawTtftSec > 0) return Math.round(rawTtftSec * 1000);
    return null;
  }

  function collectModelIdentifiers(rec, options = {}) {
    const rawList = [
      rec?.modelExactId,
      rec?.modelKey,
      rec?.model,
      rec?.modelLabel,
      rec?.requestedModel
    ];
    if (typeof options.resolveModelLabel === 'function') {
      try {
        const extra = options.resolveModelLabel(rec);
        if (extra) rawList.push(extra);
      } catch {}
    }
    const out = [];
    const seen = new Set();
    for (const v of rawList) {
      const s = String(v || '').trim();
      if (!s || s === 'unattributed' || /^unknown$/i.test(s)) continue;
      const lower = s.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(lower);
    }
    return out;
  }

  function resolvePrimaryModelId(rec) {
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

  function resolveLedgerRecordCost(rec, tokens = null, options = {}) {
    const t = tokens && typeof tokens === 'object' ? tokens : resolveNormalizedTokens(rec);
    const calcFn = typeof options.calculateCost === 'function' ? options.calculateCost : null;
    let costUsd = null;
    let cacheSavedUsd = 0;

    if (calcFn) {
      try {
        const calc = calcFn({
          ...rec,
          inputTokens: t.netUncachedInput,
          uncachedInputTokens: t.netUncachedInput,
          cacheReadTokens: t.cacheRead,
          cacheTokens: t.cacheRead,
          cacheCreationInputTokens: t.cacheWrite,
          cacheWriteTokens: t.cacheWrite,
          outputTokens: t.outputTokens,
          totalTokens: t.totalTokens,
          inputIncludesCache: false,
          cacheCreationTokensIncluded: false,
          freshInputIncludesCacheWrite: false
        });
        const calcCost = calc && calc.isPriced ? finiteNumOrNull(calc.costUSD) : null;
        if (calcCost !== null) {
          costUsd = Math.max(0, calcCost);
          const calcSaved = finiteNumOrNull(calc.cacheSavingsUSD);
          if (calcSaved !== null) {
            cacheSavedUsd = Math.max(0, calcSaved);
          } else if (calc.matchedTier) {
            const inputUnit = finiteNumOrNull(calc.matchedTier.inputPerMillion) ?? 0;
            const cacheUnit = finiteNumOrNull(calc.matchedTier.cacheReadPerMillion) ?? 0;
            cacheSavedUsd = Math.max(0, (t.cacheRead * Math.max(0, inputUnit - cacheUnit)) / 1e6);
          }
        }
      } catch {}
    }

    if (costUsd === null && rec && typeof rec === 'object' && rec.isPriced !== false) {
      const recCost = finiteNumOrNull(rec.costUSD ?? rec.costUsd);
      if (recCost !== null && (rec.costUsd != null || rec.isPriced === true || recCost > 0)) {
        costUsd = Math.max(0, recCost);
        const recSaved = finiteNumOrNull(rec.cacheSavingsUSD ?? rec.cacheSavedUsd ?? rec.savedUSD);
        if (recSaved !== null) cacheSavedUsd = Math.max(0, recSaved);
      }
    }

    return { isPriced: costUsd !== null, costUsd, cacheSavedUsd };
  }

  function extractLedgerRecordMetrics(rec, options = {}) {
    const tokens = resolveNormalizedTokens(rec);
    const status = resolveRecordStatus(rec);
    const source = resolveRecordSource(rec);
    const timestampMs = resolveTimestampMs(rec);
    const durationMs = resolveDurationMs(rec);
    const cacheHitPct =
      tokens.totalInput > 0
        ? Number(((tokens.cacheRead / tokens.totalInput) * 100).toFixed(1))
        : null;

    let costUsd = null;
    let cacheSavedUsd = 0;
    if (typeof options.resolveCost === 'function') {
      try {
        const c = options.resolveCost(rec, tokens);
        if (c && typeof c === 'object') {
          const val = finiteNumOrNull(c.costUsd ?? c.costUSD);
          if (val !== null && c.isPriced !== false) {
            costUsd = Math.max(0, val);
          }
          const saved = finiteNumOrNull(c.cacheSavedUsd ?? c.cacheSavingsUSD ?? c.savedUSD);
          if (saved !== null) cacheSavedUsd = Math.max(0, saved);
        } else {
          const val = finiteNumOrNull(c);
          if (val !== null) costUsd = Math.max(0, val);
        }
      } catch {}
    } else if (rec && typeof rec === 'object') {
      const directCost = finiteNumOrNull(
        rec.costUsd ?? (rec.isPriced !== false ? rec.costUSD : null)
      );
      if (
        directCost !== null &&
        (rec.costUsd != null || rec.isPriced === true || (rec.isPriced !== false && directCost > 0))
      ) {
        costUsd = Math.max(0, directCost);
      }
      const directSaved = finiteNumOrNull(rec.cacheSavedUsd ?? rec.cacheSavingsUSD ?? rec.savedUSD);
      if (directSaved !== null) cacheSavedUsd = Math.max(0, directSaved);
    }

    let sessionTitle = String(rec?.sessionTitle || rec?.cascadeTitle || rec?.title || '').trim();
    const cascadeId = String(rec?.cascadeId || rec?.sessionId || '').trim();
    if (!sessionTitle && cascadeId && typeof options.getSessionTitle === 'function') {
      try {
        sessionTitle = String(options.getSessionTitle(cascadeId) || '').trim();
      } catch {}
    }
    const callId = String(rec?.callId || options.callKey || '').trim();
    const errorText = String(rec?.error || rec?.errorMessage || '').trim();
    const modelIds = collectModelIdentifiers(rec, options);
    const accountScopeKey = String(rec?.accountScopeKey || '').trim();

    return {
      tokens,
      status,
      source,
      timestampMs,
      durationMs,
      cacheHitPct,
      costUsd,
      cacheSavedUsd,
      sessionTitle,
      cascadeId,
      callId,
      errorText,
      modelIds,
      primaryModel: resolvePrimaryModelId(rec),
      accountScopeKey
    };
  }

  function matchesLedgerFilter(rec, rawFilter = {}, options = {}) {
    if (!rec || typeof rec !== 'object') return false;
    const f =
      rawFilter && rawFilter.__normalized === true ? rawFilter : normalizeLedgerFilter(rawFilter);
    const m = options.metrics || extractLedgerRecordMetrics(rec, options);

    if (f.source !== 'all' && m.source !== f.source) return false;

    const scopeNorm = String(f.accountScopeKey || 'all')
      .trim()
      .toLowerCase();
    const recScopeNorm = m.accountScopeKey.toLowerCase();
    if (scopeNorm === 'unattributed') {
      if (recScopeNorm && recScopeNorm !== 'unattributed') return false;
    } else if (scopeNorm && scopeNorm !== 'all') {
      if (recScopeNorm !== scopeNorm) return false;
    }

    if (f.status === 'success' && m.status.isError) return false;
    if (f.status === 'error' && !m.status.isError) return false;

    if (options.requirePositiveTokensOrError === true) {
      if (m.tokens.totalTokens <= 0 && !m.status.isError && !m.status.isStreaming) return false;
    }

    if (f.startMs !== null) {
      if (m.timestampMs <= 0 || m.timestampMs < f.startMs) return false;
    }
    if (f.endMs !== null) {
      if (m.timestampMs <= 0 || m.timestampMs > f.endMs) return false;
    }

    if (f.models.length > 0) {
      const wanted = f.models.map((s) => s.toLowerCase());
      const modelHit = wanted.some((w) => m.modelIds.some((id) => id === w || id.includes(w)));
      if (!modelHit) return false;
    }

    if (f.minCostUsd !== null) {
      if (m.costUsd === null || m.costUsd + 1e-12 < f.minCostUsd) return false;
    }
    if (f.maxCostUsd !== null) {
      if (m.costUsd === null || m.costUsd - 1e-12 > f.maxCostUsd) return false;
    }

    if (f.minDurationMs !== null) {
      if (m.durationMs === null || m.durationMs < f.minDurationMs) return false;
    }
    if (f.maxDurationMs !== null) {
      if (m.durationMs === null || m.durationMs > f.maxDurationMs) return false;
    }

    if (f.minTokens !== null) {
      if (m.tokens.totalTokens < f.minTokens) return false;
    }
    if (f.maxTokens !== null) {
      if (m.tokens.totalTokens > f.maxTokens) return false;
    }

    if (f.maxCacheHitPct !== null) {
      if (m.cacheHitPct === null || m.cacheHitPct > f.maxCacheHitPct + 1e-6) return false;
    }

    if (f.query) {
      const needle = f.query.toLowerCase();
      const haystacks = [m.sessionTitle, m.cascadeId, m.callId, m.errorText, ...m.modelIds];
      const textHit = haystacks.some((h) => h && String(h).toLowerCase().includes(needle));
      if (!textHit) return false;
    }

    return true;
  }

  function buildActiveFilterMetadata(rawFilter = {}, extras = {}) {
    const f = normalizeLedgerFilter(rawFilter);
    const meta = {
      status: f.status,
      source: f.source,
      annotationFilter: f.annotationFilter,
      accountScopeKey:
        extras.accountScopeKey !== undefined ? extras.accountScopeKey : f.accountScopeKey,
      sortBy: f.sortBy
    };
    if (f.query) meta.query = f.query;
    if (f.models.length > 0) meta.models = f.models.slice();
    if (f.startMs !== null) meta.startMs = f.startMs;
    if (f.endMs !== null) meta.endMs = f.endMs;
    if (f.minCostUsd !== null) meta.minCostUsd = f.minCostUsd;
    if (f.maxCostUsd !== null) meta.maxCostUsd = f.maxCostUsd;
    if (f.minDurationMs !== null) meta.minDurationMs = f.minDurationMs;
    if (f.maxDurationMs !== null) meta.maxDurationMs = f.maxDurationMs;
    if (f.minTokens !== null) meta.minTokens = f.minTokens;
    if (f.maxTokens !== null) meta.maxTokens = f.maxTokens;
    if (f.maxCacheHitPct !== null) meta.maxCacheHitPct = f.maxCacheHitPct;
    return meta;
  }

  return {
    VALID_STATUS_FILTERS,
    VALID_SOURCE_FILTERS,
    VALID_ANNOTATION_FILTERS,
    VALID_SORT_OPTIONS,
    DATE_RANGE_PRESETS,
    DEFAULT_QUERY_LIMIT,
    MAX_QUERY_LIMIT,
    normalizeStatusFilter,
    normalizeSourceFilter,
    normalizeAnnotationFilter,
    normalizeSortBy,
    normalizeAccountScopeKey,
    normalizeQueryText,
    normalizeModelsFilter,
    normalizeDatePreset,
    resolveDatePresetBounds,
    normalizeLedgerFilter,
    pickLedgerQueryRequest,
    hasActiveLedgerFacets,
    resolveTimestampMs,
    resolveRecordSource,
    resolveRecordStatus,
    resolveNormalizedTokens,
    resolveDurationMs,
    resolvePrimaryModelId,
    resolveLedgerRecordCost,
    extractLedgerRecordMetrics,
    matchesLedgerFilter,
    buildActiveFilterMetadata
  };
});
