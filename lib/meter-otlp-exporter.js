'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const dns = require('node:dns');
const net = require('node:net');
const tls = require('node:tls');
const { URL } = require('node:url');
const { PROJECT_VERSION } = require('./modules-config');
const {
  buildExportLedgerRow,
  maskAccountIdentifier,
  resolveLedgerPath
} = require('./meter-ledger-export');
const { calculateRequestApiCost } = require('./meter-core');
const {
  isBlockedTargetIpAddress,
  maskEmailStrict,
  maskWebhookUrl,
  precheckWebhookDnsSsrf,
  scrubSensitiveText
} = require('./meter-webhook');
const {
  ensureSqliteLedgerMigratedSync,
  readSqliteLedgerMetaValueSync,
  writeSqliteLedgerMetaValueSync,
  readSqliteOtlpScanHighWaterSync,
  advanceSqliteOtlpScanHighWaterSync,
  ensureSqliteOtlpExportStateInitializedSync,
  querySqliteLedgerPendingOtlpCallsSync,
  markSqliteOtlpCallsExportedSync
} = require('./meter-storage');
const { loadMeterProxySafe, isTestRuntimeEnv } = require('./runtime-utils');

const OTLP_CHECKPOINT_META_KEY = 'otlp_export_checkpoint_v1';
const OTLP_MASK_MARKER = '••••';
const OTLP_DEFAULT_SERVICE_NAME = 'antigravity-context-viewer';
const OTLP_SCOPE_NAME = 'antigravity.meter.otlp';

const DEFAULT_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 30000;
const DEFAULT_BATCH_SIZE = 50;
const MAX_BATCH_SIZE = 200;
const DEFAULT_MAX_RETRIES = 3;
const MAX_ALLOWED_RETRIES = 5;
const DEFAULT_BASE_RETRY_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_DELAY_MS = 30000;
const DEFAULT_MAX_PENDING_BATCHES = 32;
const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_STALE_STREAMING_THRESHOLD_MS = 10 * 60 * 1000;
const MAX_HEADERS_COUNT = 32;
const MAX_HEADER_VALUE_LEN = 2048;

const DEFAULT_OTLP_CONFIG = Object.freeze({
  enabled: false,
  endpoint: '',
  tracesEndpoint: '',
  metricsEndpoint: '',
  headers: Object.freeze({}),
  exportTraces: true,
  exportMetrics: true,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  batchSize: DEFAULT_BATCH_SIZE,
  maxRetries: DEFAULT_MAX_RETRIES,
  compression: 'none',
  serviceName: OTLP_DEFAULT_SERVICE_NAME
});

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const SENSITIVE_HEADER_KEY_RE =
  /^(?:authorization|proxy-authorization|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-secret|x-dd-api-key|dd-api-key|x-langfuse-.*|cookie|set-cookie|.*(?:token|secret|key|auth|pass).*)$/i;

function parseFiniteNumOrNull(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  if (typeof val === 'string' && !val.trim()) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function clampInt(val, fallback, min, max) {
  const n = parseFiniteNumOrNull(val);
  if (n === null) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function isBlockedMetadataHostname(rawHost) {
  const host = String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return false;
  return (
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog' ||
    host.endsWith('.metadata.goog') ||
    host === 'metadata.nic.google' ||
    host === 'metadata.azure.internal' ||
    host.endsWith('.metadata.azure.internal') ||
    host === 'metadata.azure.com' ||
    host.endsWith('.metadata.azure.com') ||
    host === 'metadata.azure.cn' ||
    host.endsWith('.metadata.azure.cn') ||
    host === 'metadata.aws.internal' ||
    host.endsWith('.metadata.aws.internal') ||
    host === 'instance-data' ||
    host.endsWith('.instance-data') ||
    host === 'instance-data.ec2.internal' ||
    host.endsWith('.instance-data.ec2.internal') ||
    host === 'metadata' ||
    host === 'metadata.internal' ||
    host === 'metadata.tencentyun.com' ||
    host === 'metadata.aliyun.com' ||
    host === 'metadata.alicloud.com'
  );
}

function validateOtlpEndpointUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, code: 'empty_url', error: 'OTLP endpoint URL is empty' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, code: 'url_too_long', error: 'OTLP endpoint URL exceeds maximum length' };
  }
  const rawAuthMatch = /^https?:\/\/([^/?#]+)/i.exec(trimmed);
  if (rawAuthMatch) {
    const rawAuthority = rawAuthMatch[1];
    const atIdx = rawAuthority.lastIndexOf('@');
    const hostPortPart = atIdx >= 0 ? rawAuthority.slice(atIdx + 1) : rawAuthority;
    const rawHostOnly = hostPortPart.startsWith('[')
      ? hostPortPart.slice(0, hostPortPart.indexOf(']') + 1)
      : hostPortPart.split(':')[0];
    const rawHostClean = String(rawHostOnly || '')
      .trim()
      .toLowerCase();
    if (/^\d+$/.test(rawHostClean) || /^0x[0-9a-f]+$/i.test(rawHostClean)) {
      return {
        ok: false,
        code: 'ip_obfuscation_forbidden',
        error: 'Obfuscated IP addresses are not allowed'
      };
    }
    if (/^[0-9.]+$/.test(rawHostClean)) {
      const rawOctets = rawHostClean.split('.');
      if (
        rawOctets.length !== 4 ||
        rawOctets.some((o) => !o || (o.length > 1 && o.startsWith('0')) || Number(o) > 255)
      ) {
        return { ok: false, code: 'invalid_ipv4', error: 'Invalid IPv4 address in OTLP endpoint' };
      }
    }
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'invalid_url', error: 'OTLP endpoint URL is invalid' };
  }

  const proto = String(parsed.protocol || '').toLowerCase();
  if (proto !== 'https:' && proto !== 'http:') {
    return {
      ok: false,
      code: 'invalid_protocol',
      error: 'OTLP endpoint must use https:// or loopback http://'
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'credentials_forbidden',
      error: 'OTLP endpoint URL must not embed credentials'
    };
  }

  const hostRaw = String(parsed.hostname || '')
    .trim()
    .toLowerCase();
  const host = hostRaw.replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, code: 'missing_host', error: 'OTLP endpoint URL is missing a hostname' };
  }

  const isExactLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (proto === 'http:' && !isExactLoopback) {
    return {
      ok: false,
      code: 'https_required',
      error: 'Remote OTLP endpoint must use https:// (http:// is allowed only for loopback)'
    };
  }

  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return {
      ok: false,
      code: 'ip_obfuscation_forbidden',
      error: 'Obfuscated IP addresses are not allowed'
    };
  }
  if (/^[0-9.]+$/.test(host)) {
    const octets = host.split('.');
    if (
      octets.length !== 4 ||
      octets.some((o) => !o || (o.length > 1 && o.startsWith('0')) || Number(o) > 255)
    ) {
      return { ok: false, code: 'invalid_ipv4', error: 'Invalid IPv4 address in OTLP endpoint' };
    }
  }

  if (isBlockedMetadataHostname(host)) {
    return { ok: false, code: 'ssrf_blocked_host', error: 'Cloud metadata hostnames are blocked' };
  }

  if (net.isIP(host) !== 0 && isBlockedTargetIpAddress(host, isExactLoopback)) {
    return {
      ok: false,
      code: 'ssrf_blocked_ip',
      error: 'Target IP address is blocked by SSRF policy'
    };
  }

  return {
    ok: true,
    url: parsed,
    normalizedUrl: parsed.toString(),
    isLoopback: isExactLoopback
  };
}

function maskSecretValue(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.includes(OTLP_MASK_MARKER)) return s;
  const schemeMatch = /^(Bearer|Basic)\s+(.+)$/i.exec(s);
  if (schemeMatch) {
    const scheme = schemeMatch[1];
    const token = schemeMatch[2].trim();
    if (token.length <= 6) return `${scheme} ${OTLP_MASK_MARKER}`;
    return `${scheme} ${token.slice(0, 3)}${OTLP_MASK_MARKER}${token.slice(-2)}`;
  }
  if (s.length <= 6) return OTLP_MASK_MARKER;
  return `${s.slice(0, 3)}${OTLP_MASK_MARKER}${s.slice(-2)}`;
}

function isMaskedSecretValue(val) {
  return typeof val === 'string' && val.includes(OTLP_MASK_MARKER);
}

function maskOtlpUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  return maskWebhookUrl(trimmed);
}

function parseOtlpHeadersString(raw) {
  const out = {};
  if (typeof raw !== 'string' || !raw.trim()) return out;
  const pairs = raw.split(',');
  let count = 0;
  for (const pair of pairs) {
    if (count >= MAX_HEADERS_COUNT) break;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const rawKey = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!rawKey || !HEADER_NAME_RE.test(rawKey)) continue;
    if (/[\r\n\0]/.test(rawVal)) continue;
    let decodedVal = rawVal;
    try {
      decodedVal = decodeURIComponent(rawVal);
    } catch {
      decodedVal = rawVal;
    }
    if (/[\r\n\0]/.test(decodedVal)) continue;
    out[rawKey] = decodedVal.slice(0, MAX_HEADER_VALUE_LEN);
    count += 1;
  }
  return out;
}

function sanitizeOtlpHeaders(rawHeaders) {
  if (typeof rawHeaders === 'string') {
    return parseOtlpHeadersString(rawHeaders);
  }
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return out;
  let count = 0;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (count >= MAX_HEADERS_COUNT) break;
    const key = String(k || '').trim();
    if (!key || !HEADER_NAME_RE.test(key)) continue;
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'content-length' || lower === 'transfer-encoding') continue;
    const val = String(v ?? '').trim();
    if (!val || /[\r\n\0]/.test(val)) continue;
    out[key] = val.slice(0, MAX_HEADER_VALUE_LEN);
    count += 1;
  }
  return out;
}

function maskOtlpHeaders(headers) {
  const clean = sanitizeOtlpHeaders(headers);
  const masked = {};
  for (const [k, v] of Object.entries(clean)) {
    if (SENSITIVE_HEADER_KEY_RE.test(k) || /^(?:Bearer|Basic)\s+/i.test(v)) {
      masked[k] = maskSecretValue(v);
    } else {
      masked[k] = maskSecretValue(v);
    }
  }
  return masked;
}

function sanitizeStoredOtlpConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const compressionRaw = String(src.compression || 'none')
    .trim()
    .toLowerCase();
  const compression = compressionRaw === 'gzip' ? 'gzip' : 'none';
  const serviceNameRaw = String(src.serviceName || OTLP_DEFAULT_SERVICE_NAME).trim();
  const serviceName =
    serviceNameRaw && serviceNameRaw.length <= 128 ? serviceNameRaw : OTLP_DEFAULT_SERVICE_NAME;

  return {
    enabled: Boolean(src.enabled),
    endpoint: typeof src.endpoint === 'string' ? src.endpoint.trim().slice(0, 2048) : '',
    tracesEndpoint:
      typeof src.tracesEndpoint === 'string' ? src.tracesEndpoint.trim().slice(0, 2048) : '',
    metricsEndpoint:
      typeof src.metricsEndpoint === 'string' ? src.metricsEndpoint.trim().slice(0, 2048) : '',
    headers: sanitizeOtlpHeaders(src.headers),
    exportTraces: src.exportTraces !== false,
    exportMetrics: src.exportMetrics !== false,
    timeoutMs: clampInt(src.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    batchSize: clampInt(src.batchSize, DEFAULT_BATCH_SIZE, 1, MAX_BATCH_SIZE),
    maxRetries: clampInt(src.maxRetries, DEFAULT_MAX_RETRIES, 0, MAX_ALLOWED_RETRIES),
    compression,
    serviceName
  };
}

function toPublicOtlpConfig(raw) {
  const clean = sanitizeStoredOtlpConfig(raw);
  return {
    enabled: clean.enabled,
    endpoint: maskOtlpUrl(clean.endpoint),
    tracesEndpoint: maskOtlpUrl(clean.tracesEndpoint),
    metricsEndpoint: maskOtlpUrl(clean.metricsEndpoint),
    hasEndpoint: Boolean(clean.endpoint || clean.tracesEndpoint || clean.metricsEndpoint),
    headers: maskOtlpHeaders(clean.headers),
    headerCount: Object.keys(clean.headers).length,
    exportTraces: clean.exportTraces,
    exportMetrics: clean.exportMetrics,
    timeoutMs: clean.timeoutMs,
    batchSize: clean.batchSize,
    maxRetries: clean.maxRetries,
    compression: clean.compression,
    serviceName: clean.serviceName
  };
}

function mergeOtlpConfigWithExisting(patch, existing) {
  const prev = sanitizeStoredOtlpConfig(existing);
  const src = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const next = { ...prev, headers: { ...prev.headers } };

  if (typeof src.enabled === 'boolean') next.enabled = src.enabled;
  if (typeof src.exportTraces === 'boolean') next.exportTraces = src.exportTraces;
  if (typeof src.exportMetrics === 'boolean') next.exportMetrics = src.exportMetrics;
  if (src.timeoutMs !== undefined)
    next.timeoutMs = clampInt(src.timeoutMs, prev.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  if (src.batchSize !== undefined)
    next.batchSize = clampInt(src.batchSize, prev.batchSize, 1, MAX_BATCH_SIZE);
  if (src.maxRetries !== undefined)
    next.maxRetries = clampInt(src.maxRetries, prev.maxRetries, 0, MAX_ALLOWED_RETRIES);
  if (src.compression !== undefined) {
    next.compression =
      String(src.compression || '')
        .trim()
        .toLowerCase() === 'gzip'
        ? 'gzip'
        : 'none';
  }
  if (typeof src.serviceName === 'string' && src.serviceName.trim()) {
    next.serviceName = src.serviceName.trim().slice(0, 128);
  }

  for (const field of ['endpoint', 'tracesEndpoint', 'metricsEndpoint']) {
    if (typeof src[field] === 'string') {
      const trimmed = src[field].trim();
      if (!trimmed) {
        next[field] = '';
      } else if (trimmed.includes(OTLP_MASK_MARKER) && prev[field]) {
        next[field] = prev[field];
      } else {
        next[field] = trimmed.slice(0, 2048);
      }
    }
  }

  if (src.headers !== undefined) {
    if (src.headers === null) {
      next.headers = {};
    } else {
      const incomingHeaders = sanitizeOtlpHeaders(src.headers);
      const mergedHeaders = {};
      for (const [k, v] of Object.entries(incomingHeaders)) {
        if (isMaskedSecretValue(v) && Object.hasOwn(prev.headers, k)) {
          mergedHeaders[k] = prev.headers[k];
        } else if (!isMaskedSecretValue(v)) {
          mergedHeaders[k] = v;
        }
      }
      next.headers = mergedHeaders;
    }
  }

  const urlsToCheck = [
    ['endpoint', next.endpoint],
    ['tracesEndpoint', next.tracesEndpoint],
    ['metricsEndpoint', next.metricsEndpoint]
  ];
  for (const [field, urlVal] of urlsToCheck) {
    if (!urlVal) continue;
    const check = validateOtlpEndpointUrl(urlVal);
    if (!check.ok) {
      return { ok: false, code: check.code, field, error: check.error };
    }
  }

  if (next.enabled && !next.endpoint && !next.tracesEndpoint && !next.metricsEndpoint) {
    return {
      ok: false,
      code: 'empty_url',
      field: 'endpoint',
      error: 'At least one OTLP endpoint is required when enabled'
    };
  }

  return { ok: true, config: sanitizeStoredOtlpConfig(next) };
}

function appendSignalPath(baseEndpoint, signalSuffix) {
  const trimmed = String(baseEndpoint || '').trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  const cleanPath = (parsed.pathname || '/').replace(/\/+$/, '');
  if (cleanPath.endsWith(signalSuffix)) {
    parsed.pathname = cleanPath;
  } else if (signalSuffix === '/v1/metrics' && cleanPath.endsWith('/v1/traces')) {
    parsed.pathname = `${cleanPath.slice(0, -'/v1/traces'.length)}/v1/metrics`;
  } else if (signalSuffix === '/v1/traces' && cleanPath.endsWith('/v1/metrics')) {
    parsed.pathname = `${cleanPath.slice(0, -'/v1/metrics'.length)}/v1/traces`;
  } else {
    parsed.pathname = `${cleanPath}${signalSuffix}`;
  }
  return parsed.toString();
}

function resolveEffectiveOtlpConfig(storedConfig = null, env = process.env) {
  const base = sanitizeStoredOtlpConfig(storedConfig);
  const e = env || process.env || {};

  const sdkDisabled =
    String(e.OTEL_SDK_DISABLED || '')
      .trim()
      .toLowerCase() === 'true';
  const envEndpoint = String(e.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim();
  const envTracesEndpoint = String(e.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || '').trim();
  const envMetricsEndpoint = String(e.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || '').trim();
  const envHeadersRaw = String(e.OTEL_EXPORTER_OTLP_HEADERS || '').trim();
  const envTimeoutRaw = e.OTEL_EXPORTER_OTLP_TIMEOUT;
  const envCompressionRaw = String(e.OTEL_EXPORTER_OTLP_COMPRESSION || '')
    .trim()
    .toLowerCase();
  const envServiceName = String(e.OTEL_SERVICE_NAME || '').trim();

  const hasEnvEndpoint = Boolean(envEndpoint || envTracesEndpoint || envMetricsEndpoint);
  const useStoredConfig = base.enabled;
  const effectiveEndpoint = envEndpoint || (useStoredConfig ? base.endpoint : '');
  const effectiveTracesExplicit = envTracesEndpoint || (useStoredConfig ? base.tracesEndpoint : '');
  const effectiveMetricsExplicit =
    envMetricsEndpoint || (useStoredConfig ? base.metricsEndpoint : '');

  const envHeaders = parseOtlpHeadersString(envHeadersRaw);
  const effectiveHeaders = {
    ...(useStoredConfig ? base.headers : {}),
    ...envHeaders
  };

  const effectiveTimeoutMs =
    envTimeoutRaw !== undefined && String(envTimeoutRaw).trim() !== ''
      ? clampInt(envTimeoutRaw, base.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
      : base.timeoutMs;
  const effectiveCompression =
    envCompressionRaw === 'gzip'
      ? 'gzip'
      : envCompressionRaw === 'none'
        ? 'none'
        : base.compression;
  const effectiveServiceName =
    envServiceName && envServiceName.length <= 128 ? envServiceName : base.serviceName;

  const enabled = !sdkDisabled && Boolean(hasEnvEndpoint || base.enabled);

  let tracesUrl = '';
  let metricsUrl = '';
  if (enabled) {
    if (base.exportTraces) {
      if (effectiveTracesExplicit) {
        tracesUrl = effectiveTracesExplicit;
      } else if (effectiveEndpoint) {
        tracesUrl = appendSignalPath(effectiveEndpoint, '/v1/traces');
      }
    }

    if (base.exportMetrics) {
      if (effectiveMetricsExplicit) {
        metricsUrl = effectiveMetricsExplicit;
      } else if (effectiveEndpoint) {
        metricsUrl = appendSignalPath(effectiveEndpoint, '/v1/metrics');
      }
    }
  }

  return {
    enabled: Boolean(enabled && (tracesUrl || metricsUrl)),
    configuredViaEnv: hasEnvEndpoint,
    endpoint: effectiveEndpoint,
    tracesEndpoint: tracesUrl,
    metricsEndpoint: metricsUrl,
    headers: effectiveHeaders,
    exportTraces: Boolean(tracesUrl),
    exportMetrics: Boolean(metricsUrl),
    timeoutMs: effectiveTimeoutMs,
    batchSize: base.batchSize,
    maxRetries: base.maxRetries,
    compression: effectiveCompression,
    serviceName: effectiveServiceName
  };
}

function deterministicHexId(seed, byteLength) {
  const s = String(seed || '').trim();
  if (!s) {
    return crypto.randomBytes(byteLength).toString('hex');
  }
  const digest = crypto
    .createHash('sha256')
    .update(s, 'utf8')
    .digest('hex')
    .slice(0, byteLength * 2);
  if (/^0+$/.test(digest)) {
    return `${digest.slice(0, -1)}1`;
  }
  return digest;
}

function msToUnixNanoString(ms) {
  const safeMs =
    Number.isFinite(Number(ms)) && Number(ms) > 0 ? Math.floor(Number(ms)) : Date.now();
  return (BigInt(safeMs) * 1000000n).toString();
}

function inferGenAiSystem(modelLabel) {
  const m = String(modelLabel || '')
    .trim()
    .toLowerCase();
  if (!m) return 'antigravity';
  if (m.includes('claude') || m.includes('anthropic')) return 'anthropic';
  if (m.includes('gemini') || m.includes('google') || m.includes('palm')) return 'google';
  if (m.includes('gpt') || m.includes('openai') || /^o[134](?:[-_]|$)/.test(m)) return 'openai';
  if (m.includes('deepseek')) return 'deepseek';
  if (m.includes('qwen')) return 'alibaba';
  if (m.includes('llama') || m.includes('meta')) return 'meta';
  return 'antigravity';
}

function otlpAttr(key, val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'boolean') {
    return { key, value: { boolValue: val } };
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    if (Number.isInteger(val)) {
      return { key, value: { intValue: String(val) } };
    }
    return { key, value: { doubleValue: val } };
  }
  return { key, value: { stringValue: String(val) } };
}

function otlpIntAttr(key, val) {
  const n = parseFiniteNumOrNull(val);
  if (n === null) return null;
  return { key, value: { intValue: String(Math.round(n)) } };
}

function otlpDoubleAttr(key, val) {
  const n = parseFiniteNumOrNull(val);
  if (n === null) return null;
  return { key, value: { doubleValue: n } };
}

function sanitizeEndUserId(maskedAccount) {
  const raw = String(maskedAccount || '').trim();
  if (!raw || raw === 'unattributed') return '';
  if (raw.includes('@')) {
    return maskEmailStrict(raw) || maskAccountIdentifier(raw, { rawAccountScope: false });
  }
  return raw;
}

function normalizeCallForOtlp(rec, callKey, options = {}) {
  if (!rec || typeof rec !== 'object') return null;
  const row = buildExportLedgerRow(rec, callKey, {
    rawAccountScope: false,
    calculateCost:
      typeof options.calculateCost === 'function' ? options.calculateCost : calculateRequestApiCost
  });
  if (row._isInFlight) return null;
  return {
    timestamp: row.timestamp,
    isoTime: row.isoTime,
    callId: row.callId || String(callKey || '').trim(),
    sessionId: row.sessionId,
    source: row.source,
    accountScopeKey: sanitizeEndUserId(row.accountScopeKey),
    model: row.model || 'unknown',
    status: row.status,
    inputTokens: row.inputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    outputTokens: row.outputTokens,
    totalTokens: row._totalTokens,
    cacheHitRate: row.cacheHitRate,
    durationMs: row.durationMs,
    ttftMs: row.ttftMs,
    tps: row.tps,
    costUsd: row.costUsd,
    cacheSavedUsd: row.cacheSavedUsd
  };
}

function buildOtlpResource(options = {}) {
  const serviceName =
    String(options.serviceName || OTLP_DEFAULT_SERVICE_NAME).trim() || OTLP_DEFAULT_SERVICE_NAME;
  const serviceVersion = String(options.serviceVersion || PROJECT_VERSION || '0.0.0').trim();
  const attrs = [
    otlpAttr('service.name', serviceName),
    otlpAttr('service.version', serviceVersion),
    otlpAttr('telemetry.sdk.name', 'antigravity-context-viewer'),
    otlpAttr('telemetry.sdk.language', 'nodejs'),
    otlpAttr('telemetry.sdk.version', serviceVersion)
  ].filter(Boolean);
  return { attributes: attrs };
}

function buildOtlpSpanFromRow(row) {
  const endMs = row.timestamp > 0 ? row.timestamp : Date.now();
  const durMs = row.durationMs !== null && row.durationMs > 0 ? row.durationMs : 0;
  const startMs = durMs > 0 ? Math.max(0, endMs - durMs) : endMs;
  const traceSeed = row.sessionId ? `session:${row.sessionId}` : `call:${row.callId}`;
  const spanSeed = `span:${row.callId}:${endMs}`;
  const genAiSystem = inferGenAiSystem(row.model);

  const attributes = [
    otlpAttr('gen_ai.system', genAiSystem),
    otlpAttr('gen_ai.operation.name', 'chat'),
    otlpAttr('gen_ai.request.model', row.model),
    otlpAttr('gen_ai.response.model', row.model),
    otlpIntAttr('gen_ai.usage.input_tokens', row.inputTokens),
    otlpIntAttr('gen_ai.usage.output_tokens', row.outputTokens),
    otlpIntAttr('gen_ai.usage.cache_read.input_tokens', row.cacheReadTokens),
    otlpIntAttr('gen_ai.usage.cache_creation.input_tokens', row.cacheWriteTokens),
    otlpIntAttr('gen_ai.usage.total_tokens', row.totalTokens),
    row.costUsd !== null ? otlpDoubleAttr('gen_ai.usage.cost', row.costUsd) : null,
    row.cacheSavedUsd > 0
      ? otlpDoubleAttr('gen_ai.usage.cache_savings_usd', row.cacheSavedUsd)
      : null,
    row.durationMs !== null ? otlpIntAttr('antigravity.duration_ms', row.durationMs) : null,
    row.ttftMs !== null ? otlpIntAttr('antigravity.ttft_ms', row.ttftMs) : null,
    row.tps !== null ? otlpDoubleAttr('antigravity.tps', row.tps) : null,
    row.cacheHitRate !== null
      ? otlpDoubleAttr('antigravity.cache_hit_rate', row.cacheHitRate)
      : null,
    otlpAttr('antigravity.call_id', row.callId),
    row.sessionId ? otlpAttr('antigravity.session_id', row.sessionId) : null,
    otlpAttr('antigravity.source', row.source),
    otlpAttr('antigravity.status', row.status),
    row.accountScopeKey ? otlpAttr('enduser.id', row.accountScopeKey) : null
  ].filter(Boolean);

  return {
    traceId: deterministicHexId(traceSeed, 16),
    spanId: deterministicHexId(spanSeed, 8),
    name: `chat ${row.model}`,
    kind: 3, // SPAN_KIND_CLIENT
    startTimeUnixNano: msToUnixNanoString(startMs),
    endTimeUnixNano: msToUnixNanoString(endMs),
    attributes,
    status: {
      code: row.status === 'error' ? 2 : 1
    }
  };
}

function buildOtlpTracesPayload(normalizedRows = [], options = {}) {
  const spans = [];
  for (const row of normalizedRows) {
    if (!row) continue;
    spans.push(buildOtlpSpanFromRow(row));
  }
  return {
    resourceSpans: [
      {
        resource: buildOtlpResource(options),
        scopeSpans: [
          {
            scope: {
              name: OTLP_SCOPE_NAME,
              version: String(options.serviceVersion || PROJECT_VERSION || '0.0.0')
            },
            spans
          }
        ]
      }
    ]
  };
}

function buildOtlpMetricsPayload(normalizedRows = [], options = {}) {
  const tokenDataPoints = [];
  const costDataPoints = [];
  const cacheSavingsDataPoints = [];
  const requestDataPoints = [];
  const durationDataPoints = [];
  const ttftDataPoints = [];
  const cacheHitRatioDataPoints = [];

  for (const row of normalizedRows) {
    if (!row) continue;
    const endMs = row.timestamp > 0 ? row.timestamp : Date.now();
    const durMs = row.durationMs !== null && row.durationMs > 0 ? row.durationMs : 0;
    const startMs = durMs > 0 ? Math.max(0, endMs - durMs) : endMs;
    const startNano = msToUnixNanoString(startMs);
    const timeNano = msToUnixNanoString(endMs);
    const genAiSystem = inferGenAiSystem(row.model);

    const commonAttrs = [
      otlpAttr('gen_ai.system', genAiSystem),
      otlpAttr('gen_ai.operation.name', 'chat'),
      otlpAttr('gen_ai.request.model', row.model),
      otlpAttr('antigravity.source', row.source),
      otlpAttr('antigravity.status', row.status)
    ].filter(Boolean);

    const tokenEntries = [
      ['input', row.inputTokens],
      ['output', row.outputTokens],
      ['cache_read', row.cacheReadTokens],
      ['cache_creation', row.cacheWriteTokens]
    ];
    for (const [tokenType, count] of tokenEntries) {
      if (count > 0 || tokenType === 'input' || tokenType === 'output') {
        tokenDataPoints.push({
          attributes: [...commonAttrs, otlpAttr('gen_ai.token.type', tokenType)],
          startTimeUnixNano: startNano,
          timeUnixNano: timeNano,
          asInt: String(Math.max(0, Math.round(count)))
        });
      }
    }

    requestDataPoints.push({
      attributes: commonAttrs,
      startTimeUnixNano: startNano,
      timeUnixNano: timeNano,
      asInt: '1'
    });

    if (row.costUsd !== null && Number.isFinite(row.costUsd)) {
      costDataPoints.push({
        attributes: commonAttrs,
        startTimeUnixNano: startNano,
        timeUnixNano: timeNano,
        asDouble: row.costUsd
      });
    }

    if (row.cacheSavedUsd > 0 && Number.isFinite(row.cacheSavedUsd)) {
      cacheSavingsDataPoints.push({
        attributes: commonAttrs,
        startTimeUnixNano: startNano,
        timeUnixNano: timeNano,
        asDouble: row.cacheSavedUsd
      });
    }

    if (row.durationMs !== null && row.durationMs >= 0) {
      durationDataPoints.push({
        attributes: commonAttrs,
        timeUnixNano: timeNano,
        asDouble: Number((row.durationMs / 1000).toFixed(6))
      });
    }

    if (row.ttftMs !== null && row.ttftMs >= 0) {
      ttftDataPoints.push({
        attributes: commonAttrs,
        timeUnixNano: timeNano,
        asDouble: Number((row.ttftMs / 1000).toFixed(6))
      });
    }

    if (row.cacheHitRate !== null && Number.isFinite(row.cacheHitRate)) {
      cacheHitRatioDataPoints.push({
        attributes: commonAttrs,
        timeUnixNano: timeNano,
        asDouble: Number((row.cacheHitRate / 100).toFixed(4))
      });
    }
  }

  const metrics = [];
  if (tokenDataPoints.length > 0) {
    metrics.push({
      name: 'gen_ai.client.token.usage',
      description: 'Number of input, output, and cache tokens used per model call',
      unit: '{token}',
      sum: {
        dataPoints: tokenDataPoints,
        aggregationTemporality: 1, // AGGREGATION_TEMPORALITY_DELTA
        isMonotonic: true
      }
    });
  }
  if (requestDataPoints.length > 0) {
    metrics.push({
      name: 'antigravity.client.requests',
      description: 'Count of finalized model requests',
      unit: '{request}',
      sum: {
        dataPoints: requestDataPoints,
        aggregationTemporality: 1,
        isMonotonic: true
      }
    });
  }
  if (costDataPoints.length > 0) {
    metrics.push({
      name: 'antigravity.client.cost.usd',
      description: 'Calculated API cost in USD for finalized model requests',
      unit: 'USD',
      sum: {
        dataPoints: costDataPoints,
        aggregationTemporality: 1,
        isMonotonic: true
      }
    });
  }
  if (cacheSavingsDataPoints.length > 0) {
    metrics.push({
      name: 'antigravity.client.cache_savings.usd',
      description: 'Estimated USD savings from prompt cache hits',
      unit: 'USD',
      sum: {
        dataPoints: cacheSavingsDataPoints,
        aggregationTemporality: 1,
        isMonotonic: true
      }
    });
  }
  if (durationDataPoints.length > 0) {
    metrics.push({
      name: 'gen_ai.client.operation.duration',
      description: 'End-to-end duration of finalized model requests',
      unit: 's',
      gauge: {
        dataPoints: durationDataPoints
      }
    });
  }
  if (ttftDataPoints.length > 0) {
    metrics.push({
      name: 'antigravity.client.ttft.duration',
      description: 'Time to first token for finalized model requests',
      unit: 's',
      gauge: {
        dataPoints: ttftDataPoints
      }
    });
  }
  if (cacheHitRatioDataPoints.length > 0) {
    metrics.push({
      name: 'antigravity.client.cache.hit_ratio',
      description: 'Prompt cache hit ratio (0..1) per finalized model request',
      unit: '1',
      gauge: {
        dataPoints: cacheHitRatioDataPoints
      }
    });
  }

  return {
    resourceMetrics: [
      {
        resource: buildOtlpResource(options),
        scopeMetrics: [
          {
            scope: {
              name: OTLP_SCOPE_NAME,
              version: String(options.serviceVersion || PROJECT_VERSION || '0.0.0')
            },
            metrics
          }
        ]
      }
    ]
  };
}

function destroySocketSafe(sock) {
  if (!sock || sock.destroyed) return;
  try {
    sock.once('error', () => {});
  } catch {}
  try {
    sock.destroy();
  } catch {}
}

async function resolveOtlpProxyRoute(cleanHost, isLoopback, deadlineMs, options = {}) {
  const proxyMod =
    options._proxyMod && typeof options._proxyMod === 'object'
      ? options._proxyMod
      : loadMeterProxySafe();
  const hostIsLoopback =
    isLoopback ||
    Boolean(
      proxyMod &&
        typeof proxyMod.isLoopbackHost === 'function' &&
        proxyMod.isLoopbackHost(cleanHost)
    );
  if (hostIsLoopback || options.useProxy === false || !proxyMod) {
    return { useTunnel: false, parsedProxy: null, strict: false, proxyMod };
  }

  const effectiveProxyConfigOptions = {
    ...(options.env ? { env: options.env } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.proxyConfigOptions && typeof options.proxyConfigOptions === 'object'
      ? options.proxyConfigOptions
      : {})
  };

  let proxyInfo =
    typeof proxyMod.resolveEffectiveProxyForRequest === 'function'
      ? proxyMod.resolveEffectiveProxyForRequest({
          useProxy: options.useProxy,
          proxyUrl: options.proxyUrl,
          noProxy: options.noProxy,
          proxyConfigOptions: effectiveProxyConfigOptions,
          allowSystemProxyFallback: options.allowSystemProxyFallback,
          env: options.env,
          platform: options.platform,
          execFileSync: options.execFileSync,
          execFile: options.execFile,
          allowSyncProbe: options.allowSyncProbe,
          systemProxyOptions: options.systemProxyOptions
        })
      : { enabled: false, httpProxy: null, noProxy: '', proxySource: 'direct', strict: false };

  const inTestRuntime = isTestRuntimeEnv(options.env || process.env);
  if (
    (!proxyInfo || !proxyInfo.enabled || !proxyInfo.httpProxy) &&
    options.allowSystemProxyFallback !== false &&
    typeof proxyMod.refreshSystemProxyCacheAsync === 'function' &&
    (typeof options.execFile === 'function' || !inTestRuntime)
  ) {
    const remainMs = Math.max(100, deadlineMs - Date.now());
    try {
      const sysProxy = await proxyMod.refreshSystemProxyCacheAsync({
        platform: options.platform,
        env: options.env,
        ...(typeof options.execFile === 'function'
          ? { execFile: options.execFile, bypassCache: true }
          : {}),
        timeoutMs: Math.min(remainMs, 1500)
      });
      if (sysProxy && sysProxy.detected && sysProxy.proxyUrl) {
        proxyInfo = {
          enabled: true,
          httpProxy: sysProxy.proxyUrl,
          noProxy: sysProxy.noProxy || proxyMod.DEFAULT_NO_PROXY || '',
          proxySource: sysProxy.source === 'env' ? 'env_proxy' : 'system_proxy',
          strict: false
        };
      }
    } catch {}
  }

  if (!proxyInfo || !proxyInfo.enabled || !proxyInfo.httpProxy) {
    return { useTunnel: false, parsedProxy: null, strict: false, proxyMod };
  }

  const envObj = options.env || null;
  const explicitEnvNoProxy = envObj ? String(envObj.NO_PROXY || envObj.no_proxy || '').trim() : '';
  const effectiveNoProxy =
    options.noProxy !== undefined
      ? options.noProxy
      : proxyInfo.proxySource === 'explicit_proxy' && explicitEnvNoProxy
        ? `${proxyInfo.noProxy || ''},${explicitEnvNoProxy}`
        : proxyInfo.noProxy || '';
  const bypassed =
    typeof proxyMod.matchesNoProxy === 'function'
      ? Boolean(proxyMod.matchesNoProxy(cleanHost, effectiveNoProxy))
      : false;
  if (bypassed) {
    return { useTunnel: false, parsedProxy: null, strict: false, bypassed: true, proxyMod };
  }

  const parsedProxy =
    typeof proxyMod.parseAndValidateProxyUrl === 'function'
      ? proxyMod.parseAndValidateProxyUrl(proxyInfo.httpProxy)
      : null;
  if (!parsedProxy || !parsedProxy.ok) {
    return {
      useTunnel: false,
      parsedProxy: null,
      strict: Boolean(proxyInfo.strict),
      invalidProxyError: parsedProxy?.error || 'Invalid proxy URL',
      proxyMod
    };
  }

  return {
    useTunnel: true,
    parsedProxy,
    strict: Boolean(proxyInfo.strict),
    proxyMod
  };
}

function parseNonNegativeInt(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return 0;
  if (typeof val === 'string' && !val.trim()) return 0;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function parseOtlpPartialSuccess(rawBody) {
  const text = String(rawBody || '').trim();
  if (!text || !text.startsWith('{')) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const ps = parsed.partialSuccess || parsed.partial_success;
  if (!ps || typeof ps !== 'object' || Array.isArray(ps)) return null;

  const rejectedSpans = parseNonNegativeInt(ps.rejectedSpans ?? ps.rejected_spans);
  const rejectedDataPoints = parseNonNegativeInt(ps.rejectedDataPoints ?? ps.rejected_data_points);
  const rejectedLogRecords = parseNonNegativeInt(ps.rejectedLogRecords ?? ps.rejected_log_records);
  const rejectedCount = rejectedSpans + rejectedDataPoints + rejectedLogRecords;

  const rawMsg = ps.errorMessage ?? ps.error_message;
  const cleanedMsg =
    typeof rawMsg === 'string' && rawMsg.trim() ? scrubSensitiveText(rawMsg.trim(), 200) : '';

  if (rejectedCount === 0 && !cleanedMsg) {
    return null;
  }

  const parts = [];
  if (rejectedSpans > 0) parts.push(`rejectedSpans=${rejectedSpans}`);
  if (rejectedDataPoints > 0) parts.push(`rejectedDataPoints=${rejectedDataPoints}`);
  if (rejectedLogRecords > 0) parts.push(`rejectedLogRecords=${rejectedLogRecords}`);

  const warning =
    rejectedCount > 0
      ? `OTLP partial success (${parts.join(', ')})${cleanedMsg ? `: ${cleanedMsg}` : ''}`
      : `OTLP partial success warning: ${cleanedMsg}`;

  return {
    rejectedSpans,
    rejectedDataPoints,
    rejectedLogRecords,
    rejectedCount,
    errorMessage: cleanedMsg || null,
    warning
  };
}

function postSingleOtlpJson(
  urlObj,
  isLoopback,
  headers,
  bodyBuf,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  options = {}
) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const deadlineMs = startedAt + timeoutMs;
    const isHttps = urlObj.protocol === 'https:';
    const mod = isHttps ? https : http;
    const cleanHost = urlObj.hostname.replace(/^\[|\]$/g, '');
    const targetPort = Number(urlObj.port) || (isHttps ? 443 : 80);
    const activeDnsLookup =
      typeof options.dnsLookup === 'function'
        ? options.dnsLookup
        : typeof options.lookup === 'function'
          ? options.lookup
          : dns.lookup;

    const safeLookup = (hostname, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      const lookupOpts = typeof opts === 'object' && opts ? opts : {};
      activeDnsLookup(hostname, lookupOpts, (err, address, family) => {
        if (err) return callback(err);
        if (Array.isArray(address)) {
          for (const entry of address) {
            if (isBlockedTargetIpAddress(entry?.address, isLoopback)) {
              const blockErr = new Error('SSRF DNS target IP blocked');
              blockErr.code = 'ESSRFBLOCKED';
              return callback(blockErr);
            }
          }
        } else if (isBlockedTargetIpAddress(address, isLoopback)) {
          const blockErr = new Error('SSRF DNS target IP blocked');
          blockErr.code = 'ESSRFBLOCKED';
          return callback(blockErr);
        }
        return callback(null, address, family);
      });
    };

    let settled = false;
    let inTunnelDnsPrecheck = false;
    let activeRes = null;
    let resEnded = false;
    let req = null;
    let hardTimer = null;
    let activeTunnelSocket = null;
    let activeTlsSocket = null;
    let tunnelAgent = null;

    const clearHardTimer = () => {
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
    };

    const destroyHandles = () => {
      clearHardTimer();
      try {
        activeRes?.destroy();
      } catch {}
      try {
        if (req?.socket && !req.socket.destroyed) {
          req.socket.once('error', () => {});
          req.socket.destroy();
        }
      } catch {}
      try {
        req?.destroy();
      } catch {}
      destroySocketSafe(activeTlsSocket);
      destroySocketSafe(activeTunnelSocket);
      if (tunnelAgent && typeof tunnelAgent.destroy === 'function') {
        try {
          tunnelAgent.destroy();
        } catch {}
      }
      activeTlsSocket = null;
      activeTunnelSocket = null;
      tunnelAgent = null;
    };

    const finish = (resObj) => {
      if (settled) return;
      settled = true;
      destroyHandles();
      resolve({
        ...resObj,
        durationMs: Math.max(1, Date.now() - startedAt)
      });
    };

    const failWithTimeout = () => {
      if (settled) return;
      if (inTunnelDnsPrecheck) {
        finish({
          ok: false,
          code: 'otlp_dns_lookup_failed',
          statusCode: 0,
          retryable: false,
          error: 'OTLP DNS precheck timed out before proxy tunnel'
        });
        return;
      }
      finish({
        ok: false,
        code: 'timeout',
        statusCode: 0,
        retryable: true,
        error: `Request timed out (${timeoutMs}ms)`
      });
    };

    hardTimer = setTimeout(failWithTimeout, timeoutMs);
    if (typeof hardTimer.unref === 'function') hardTimer.unref();

    const dispatchHttpRequest = (tunnelSocket) => {
      if (settled) {
        destroySocketSafe(tunnelSocket);
        return;
      }
      activeTunnelSocket = tunnelSocket || null;
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        failWithTimeout();
        return;
      }

      try {
        const reqOpts = {
          protocol: urlObj.protocol,
          hostname: cleanHost,
          port: targetPort,
          path: `${urlObj.pathname}${urlObj.search}`,
          method: 'POST',
          headers: {
            ...headers,
            'Content-Length': bodyBuf.length
          },
          agent: false
        };

        if (isHttps) {
          if (options.ca) reqOpts.ca = options.ca;
          if (typeof options.rejectUnauthorized === 'boolean') {
            reqOpts.rejectUnauthorized = options.rejectUnauthorized;
          }
        }

        if (tunnelSocket) {
          tunnelAgent = new mod.Agent({ keepAlive: false });
          tunnelAgent.createConnection = () => {
            if (!isHttps) return tunnelSocket;
            const tlsOpts = { socket: tunnelSocket };
            if (!net.isIP(cleanHost)) tlsOpts.servername = cleanHost;
            if (options.ca) tlsOpts.ca = options.ca;
            if (typeof options.rejectUnauthorized === 'boolean') {
              tlsOpts.rejectUnauthorized = options.rejectUnauthorized;
            }
            activeTlsSocket = tls.connect(tlsOpts);
            return activeTlsSocket;
          };
          reqOpts.agent = tunnelAgent;
        } else {
          reqOpts.lookup = safeLookup;
        }

        req = mod.request(reqOpts, (res) => {
          if (settled) {
            try {
              res.destroy();
            } catch {}
            destroyHandles();
            return;
          }
          activeRes = res;
          const chunks = [];
          let total = 0;
          const maxBodyCaptureBytes = 16384;
          res.on('data', (chunk) => {
            if (total < maxBodyCaptureBytes) {
              const remain = maxBodyCaptureBytes - total;
              chunks.push(chunk.length > remain ? chunk.subarray(0, remain) : chunk);
              total += Math.min(chunk.length, remain);
            }
          });
          res.on('end', () => {
            resEnded = true;
            const statusCode = Number(res.statusCode || 0);
            const is2xx = statusCode >= 200 && statusCode < 300;
            let rawBuf = Buffer.concat(chunks);
            if (
              String(res.headers?.['content-encoding'] || '')
                .trim()
                .toLowerCase() === 'gzip' &&
              rawBuf.length > 0
            ) {
              try {
                rawBuf = zlib.gunzipSync(rawBuf);
              } catch {}
            }
            const bodyText = rawBuf.toString('utf8');
            const snippet = bodyText.slice(0, 200);
            const partialSuccess = is2xx ? parseOtlpPartialSuccess(bodyText) : null;
            const hasRejections = Boolean(partialSuccess && partialSuccess.rejectedCount > 0);
            const hasWarningOnly = Boolean(partialSuccess && !hasRejections);
            const ok = is2xx && !hasRejections;
            destroyHandles();
            finish({
              ok,
              code: hasRejections
                ? 'partial_success'
                : hasWarningOnly
                  ? 'partial_success_warning'
                  : is2xx
                    ? null
                    : 'http_status',
              statusCode,
              retryable: !is2xx && (statusCode === 408 || statusCode === 429 || statusCode >= 500),
              error: hasRejections
                ? partialSuccess.warning
                : is2xx
                  ? null
                  : `HTTP ${statusCode}${snippet ? ` · ${scrubSensitiveText(snippet, 120)}` : ''}`,
              ...(partialSuccess ? { partialSuccess, warning: partialSuccess.warning } : {})
            });
          });
          res.on('aborted', () => {
            if (!settled && !resEnded) {
              destroyHandles();
              finish({
                ok: false,
                code: 'network_error',
                statusCode: 0,
                retryable: true,
                error: 'Response aborted before completion'
              });
            }
          });
          res.on('close', () => {
            if (!settled && !resEnded) {
              destroyHandles();
              finish({
                ok: false,
                code: 'network_error',
                statusCode: 0,
                retryable: true,
                error: 'Connection closed before response ended'
              });
            }
          });
          res.on('error', (err) => {
            destroyHandles();
            finish({
              ok: false,
              code: 'network_error',
              statusCode: 0,
              retryable: true,
              error: scrubSensitiveText(err?.message || 'Response stream failed', 120)
            });
          });
        });

        req.setTimeout(remainingMs, failWithTimeout);

        req.on('error', (err) => {
          destroyHandles();
          const isSsrf = err && err.code === 'ESSRFBLOCKED';
          finish({
            ok: false,
            code: isSsrf ? 'ssrf_blocked_ip' : 'network_error',
            statusCode: 0,
            retryable: !isSsrf,
            error: isSsrf
              ? 'SSRF target IP blocked'
              : scrubSensitiveText(err?.message || 'Network connection failed', 120)
          });
        });

        req.write(bodyBuf);
        req.end();
      } catch (err) {
        destroyHandles();
        finish({
          ok: false,
          code: 'network_error',
          statusCode: 0,
          retryable: true,
          error: scrubSensitiveText(err?.message || 'Network connection failed', 120)
        });
      }
    };

    (async () => {
      try {
        const route = await resolveOtlpProxyRoute(cleanHost, isLoopback, deadlineMs, options);
        if (settled) return;

        if (route.invalidProxyError && route.strict) {
          destroyHandles();
          finish({
            ok: false,
            code: 'network_error',
            statusCode: 0,
            retryable: false,
            error: scrubSensitiveText(route.invalidProxyError, 120)
          });
          return;
        }

        if (route.useTunnel && route.parsedProxy && route.proxyMod) {
          const precheckRemainMs = deadlineMs - Date.now();
          if (precheckRemainMs <= 0) {
            finish({
              ok: false,
              code: 'otlp_dns_lookup_failed',
              statusCode: 0,
              retryable: false,
              error: 'OTLP DNS precheck timed out before proxy tunnel'
            });
            return;
          }
          const customDnsTimeoutMs = parseFiniteNumOrNull(options.dnsTimeoutMs);
          const effectiveDnsTimeoutMs =
            customDnsTimeoutMs !== null && customDnsTimeoutMs > 0
              ? Math.min(precheckRemainMs, customDnsTimeoutMs)
              : precheckRemainMs;
          inTunnelDnsPrecheck = true;
          const dnsCheck = await precheckWebhookDnsSsrf(
            cleanHost,
            isLoopback,
            activeDnsLookup,
            effectiveDnsTimeoutMs,
            route.useTunnel
          );
          inTunnelDnsPrecheck = false;
          if (settled) return;
          if (!dnsCheck.ok) {
            destroyHandles();
            finish({
              ok: false,
              code: dnsCheck.code || 'ssrf_blocked_ip',
              statusCode: 0,
              retryable: false,
              error: dnsCheck.error || 'SSRF target IP blocked'
            });
            return;
          }

          const tunnelRemainMs = deadlineMs - Date.now();
          if (tunnelRemainMs <= 0) {
            failWithTimeout();
            return;
          }
          const openTunnelFn =
            route.parsedProxy.scheme === 'socks5'
              ? route.proxyMod.openSocks5Tunnel
              : route.proxyMod.openHttpConnectTunnel;
          if (typeof openTunnelFn === 'function') {
            try {
              const sock = await openTunnelFn(
                route.parsedProxy,
                cleanHost,
                targetPort,
                tunnelRemainMs
              );
              if (settled) {
                destroySocketSafe(sock);
                return;
              }
              dispatchHttpRequest(sock);
              return;
            } catch (tunnelErr) {
              if (settled) return;
              if (route.strict) {
                destroyHandles();
                finish({
                  ok: false,
                  code: 'network_error',
                  statusCode: 0,
                  retryable: true,
                  error: scrubSensitiveText(tunnelErr?.message || 'Proxy tunnel failed', 120)
                });
                return;
              }
            }
          }
        }

        dispatchHttpRequest(null);
      } catch (err) {
        destroyHandles();
        finish({
          ok: false,
          code: 'network_error',
          statusCode: 0,
          retryable: true,
          error: scrubSensitiveText(err?.message || 'OTLP transport setup failed', 120)
        });
      }
    })();
  });
}

function computeBackoffDelayMs(
  attemptIndex,
  baseDelayMs = DEFAULT_BASE_RETRY_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
  randomFn = Math.random
) {
  const safeBase = Math.max(0, Number(baseDelayMs) || 0);
  const safeMax = Math.max(safeBase, Number(maxDelayMs) || DEFAULT_MAX_RETRY_DELAY_MS);
  if (safeBase === 0) return 0;
  const raw = Math.min(safeMax, safeBase * 2 ** Math.max(0, attemptIndex));
  const r = typeof randomFn === 'function' ? randomFn() : Math.random();
  const jitterFactor = 0.75 + Math.max(0, Math.min(1, r)) * 0.5;
  return Math.max(1, Math.round(raw * jitterFactor));
}

function sleepUnref(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

async function postOtlpJsonWithRetry(endpointUrl, headers = {}, payloadObj = {}, options = {}) {
  const urlCheck = validateOtlpEndpointUrl(endpointUrl);
  if (!urlCheck.ok) {
    return {
      ok: false,
      code: urlCheck.code,
      statusCode: 0,
      attempts: 0,
      durationMs: 0,
      retryable: false,
      error: urlCheck.error
    };
  }

  const compression =
    String(options.compression || 'none')
      .trim()
      .toLowerCase() === 'gzip'
      ? 'gzip'
      : 'none';
  const jsonStr = JSON.stringify(payloadObj);
  const bodyBuf =
    compression === 'gzip'
      ? zlib.gzipSync(Buffer.from(jsonStr, 'utf8'))
      : Buffer.from(jsonStr, 'utf8');

  const reqHeaders = {
    'Content-Type': 'application/json',
    'User-Agent': `antigravity-context-viewer/${PROJECT_VERSION || '0.0.0'}`,
    ...sanitizeOtlpHeaders(headers)
  };
  if (compression === 'gzip') {
    reqHeaders['Content-Encoding'] = 'gzip';
  }

  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const maxRetries = clampInt(options.maxRetries, DEFAULT_MAX_RETRIES, 0, MAX_ALLOWED_RETRIES);
  const baseDelayMs =
    options.baseRetryDelayMs !== undefined
      ? Math.max(0, Number(options.baseRetryDelayMs))
      : DEFAULT_BASE_RETRY_DELAY_MS;
  const maxDelayMs =
    options.maxRetryDelayMs !== undefined
      ? Math.max(baseDelayMs, Number(options.maxRetryDelayMs))
      : DEFAULT_MAX_RETRY_DELAY_MS;
  const transportFn =
    typeof options.transport === 'function' ? options.transport : postSingleOtlpJson;

  let lastRes = null;
  let totalDurationMs = 0;
  let attemptsUsed = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attemptsUsed = attempt + 1;
    lastRes = await transportFn(
      urlCheck.url,
      urlCheck.isLoopback,
      reqHeaders,
      bodyBuf,
      timeoutMs,
      options
    );
    totalDurationMs += Number(lastRes?.durationMs || 0);
    if (lastRes && lastRes.ok) {
      return {
        ok: true,
        code: lastRes.code || null,
        statusCode: lastRes.statusCode || 200,
        attempts: attemptsUsed,
        durationMs: totalDurationMs,
        retryable: false,
        error: null,
        ...(lastRes.partialSuccess ? { partialSuccess: lastRes.partialSuccess } : {}),
        ...(lastRes.warning ? { warning: lastRes.warning } : {})
      };
    }
    if (!lastRes || !lastRes.retryable || attempt >= maxRetries) {
      break;
    }
    const delayMs = computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, options.randomFn);
    await sleepUnref(delayMs);
  }

  return {
    ok: false,
    code: lastRes?.code || 'network_error',
    statusCode: lastRes?.statusCode || 0,
    attempts: attemptsUsed,
    durationMs: totalDurationMs,
    retryable: Boolean(lastRes?.retryable),
    error: lastRes?.error || 'OTLP export request failed',
    ...(lastRes?.partialSuccess ? { partialSuccess: lastRes.partialSuccess } : {}),
    ...(lastRes?.warning ? { warning: lastRes.warning } : {})
  };
}

function readOtlpCheckpoint(ledgerJsonPath, options = {}) {
  const res = readSqliteLedgerMetaValueSync(ledgerJsonPath, OTLP_CHECKPOINT_META_KEY, options);
  if (!res || !res.ok || !res.value) {
    return { lastTimestamp: 0, lastCallKey: '', updatedAt: null, exportedCount: 0 };
  }
  try {
    const parsed = JSON.parse(res.value);
    if (parsed && typeof parsed === 'object') {
      return {
        lastTimestamp: Number.isFinite(Number(parsed.lastTimestamp))
          ? Math.max(0, Math.floor(Number(parsed.lastTimestamp)))
          : 0,
        lastCallKey: typeof parsed.lastCallKey === 'string' ? parsed.lastCallKey : '',
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
        exportedCount: Number.isFinite(Number(parsed.exportedCount))
          ? Math.max(0, Math.floor(Number(parsed.exportedCount)))
          : 0
      };
    }
  } catch {}
  return { lastTimestamp: 0, lastCallKey: '', updatedAt: null, exportedCount: 0 };
}

function writeOtlpCheckpoint(ledgerJsonPath, checkpoint, options = {}) {
  const payload = {
    lastTimestamp: Number.isFinite(Number(checkpoint?.lastTimestamp))
      ? Math.max(0, Math.floor(Number(checkpoint.lastTimestamp)))
      : 0,
    lastCallKey: typeof checkpoint?.lastCallKey === 'string' ? checkpoint.lastCallKey : '',
    updatedAt: new Date().toISOString(),
    exportedCount: Number.isFinite(Number(checkpoint?.exportedCount))
      ? Math.max(0, Math.floor(Number(checkpoint.exportedCount)))
      : 0
  };
  return writeSqliteLedgerMetaValueSync(
    ledgerJsonPath,
    OTLP_CHECKPOINT_META_KEY,
    JSON.stringify(payload),
    options
  );
}

function otlpScanCursorsEqual(a, b) {
  const normA =
    a && typeof a === 'object'
      ? {
          lastTimestamp: Number.isFinite(Number(a.lastTimestamp))
            ? Math.max(0, Math.floor(Number(a.lastTimestamp)))
            : 0,
          lastCallKey: typeof a.lastCallKey === 'string' ? a.lastCallKey : ''
        }
      : null;
  const normB =
    b && typeof b === 'object'
      ? {
          lastTimestamp: Number.isFinite(Number(b.lastTimestamp))
            ? Math.max(0, Math.floor(Number(b.lastTimestamp)))
            : 0,
          lastCallKey: typeof b.lastCallKey === 'string' ? b.lastCallKey : ''
        }
      : null;
  const effA = normA && (normA.lastTimestamp > 0 || normA.lastCallKey !== '') ? normA : null;
  const effB = normB && (normB.lastTimestamp > 0 || normB.lastCallKey !== '') ? normB : null;
  if (!effA && !effB) return true;
  if (!effA || !effB) return false;
  return effA.lastTimestamp === effB.lastTimestamp && effA.lastCallKey === effB.lastCallKey;
}

class OtlpBatchExporter {
  constructor(options = {}) {
    this.maxPendingBatches = clampInt(
      options.maxPendingBatches,
      DEFAULT_MAX_PENDING_BATCHES,
      1,
      256
    );
    this.debounceMs =
      options.debounceMs !== undefined
        ? Math.max(0, Math.floor(Number(options.debounceMs)))
        : DEFAULT_DEBOUNCE_MS;
    this.maxBatchesPerFlush = clampInt(options.maxBatchesPerFlush, 10, 1, 100);
    this.staleStreamingThresholdMs =
      options.staleStreamingThresholdMs !== undefined &&
      Number.isFinite(Number(options.staleStreamingThresholdMs))
        ? Math.max(0, Math.floor(Number(options.staleStreamingThresholdMs)))
        : DEFAULT_STALE_STREAMING_THRESHOLD_MS;
    this._inFlight = false;
    this._pendingTriggerCount = 0;
    this._flushTimer = null;
    this._pendingRetryDelayMs = null;
    this._scanCursor = null;
    this._lastPersistedHighWater = null;
    this._scanCursorLedgerPath = null;
    this._skippedStreamingFirstSeenMs = new Map();
    this._activeFlushPromise = null;
    this._lastConfig = null;
    this._lastTriggerOptions = null;
    this._stats = this._createInitialStats();
  }

  _createInitialStats() {
    return {
      lastSuccessAt: null,
      lastSuccessMs: 0,
      lastPartialSuccessAt: null,
      lastAttemptAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastWarningMessage: null,
      lastHttpStatus: 0,
      exportedCallsCount: 0,
      exportedBatchesCount: 0,
      partialSuccessBatchesCount: 0,
      rejectedSpansCount: 0,
      rejectedDataPointsCount: 0,
      rejectedItemsCount: 0,
      failedBatchesCount: 0,
      droppedBatchCount: 0,
      skippedStreamingCount: 0,
      staleStreamingCount: 0,
      consecutiveFailures: 0,
      nextRetryAt: null,
      checkpoint: null
    };
  }

  resetForTest() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this._inFlight = false;
    this._pendingTriggerCount = 0;
    this._pendingRetryDelayMs = null;
    this._scanCursor = null;
    this._lastPersistedHighWater = null;
    this._scanCursorLedgerPath = null;
    this._skippedStreamingFirstSeenMs.clear();
    this._activeFlushPromise = null;
    this._lastConfig = null;
    this._lastTriggerOptions = null;
    this._stats = this._createInitialStats();
  }

  getDiagnostics(storedConfig = null, env = process.env) {
    const cfg =
      storedConfig !== null
        ? resolveEffectiveOtlpConfig(storedConfig, env)
        : this._lastConfig || resolveEffectiveOtlpConfig(null, env);
    return {
      enabled: Boolean(cfg.enabled),
      configuredViaEnv: Boolean(cfg.configuredViaEnv),
      tracesEndpoint: maskOtlpUrl(cfg.tracesEndpoint),
      metricsEndpoint: maskOtlpUrl(cfg.metricsEndpoint),
      headers: maskOtlpHeaders(cfg.headers),
      inFlight: this._inFlight,
      queuedBatches: this._pendingTriggerCount,
      lastSuccessAt: this._stats.lastSuccessAt,
      lastSuccessMs: this._stats.lastSuccessMs,
      lastPartialSuccessAt: this._stats.lastPartialSuccessAt,
      lastAttemptAt: this._stats.lastAttemptAt,
      lastErrorCode: this._stats.lastErrorCode,
      lastErrorMessage: this._stats.lastErrorMessage,
      lastWarningMessage: this._stats.lastWarningMessage,
      lastHttpStatus: this._stats.lastHttpStatus,
      exportedCallsCount: this._stats.exportedCallsCount,
      exportedBatchesCount: this._stats.exportedBatchesCount,
      partialSuccessBatchesCount: this._stats.partialSuccessBatchesCount,
      rejectedSpansCount: this._stats.rejectedSpansCount,
      rejectedDataPointsCount: this._stats.rejectedDataPointsCount,
      rejectedItemsCount: this._stats.rejectedItemsCount,
      failedBatchesCount: this._stats.failedBatchesCount,
      droppedBatchCount: this._stats.droppedBatchCount,
      skippedStreamingCount: this._stats.skippedStreamingCount,
      staleStreamingCount: this._stats.staleStreamingCount,
      consecutiveFailures: this._stats.consecutiveFailures,
      nextRetryAt: this._stats.nextRetryAt,
      checkpoint: this._stats.checkpoint ? { ...this._stats.checkpoint } : null
    };
  }

  enqueueFlush(options = {}) {
    if (this._pendingTriggerCount >= this.maxPendingBatches) {
      this._stats.droppedBatchCount += 1;
      return { queued: false, dropped: true, queuedBatches: this._pendingTriggerCount };
    }
    this._pendingTriggerCount += 1;
    this._lastTriggerOptions = options;
    this._scheduleTimer(this.debounceMs);
    return { queued: true, dropped: false, queuedBatches: this._pendingTriggerCount };
  }

  _scheduleTimer(delayMs) {
    if (this._flushTimer || this._inFlight) return;
    const waitMs = Math.max(0, Math.floor(Number(delayMs) || 0));
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flushPendingCalls(this._lastTriggerOptions || {}).catch(() => {});
    }, waitMs);
    if (typeof this._flushTimer.unref === 'function') {
      this._flushTimer.unref();
    }
  }

  async flushPendingCalls(options = {}) {
    if (this._inFlight && this._activeFlushPromise) {
      return this._activeFlushPromise;
    }
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (options && typeof options === 'object' && Object.keys(options).length > 0) {
      this._lastTriggerOptions = options;
    }
    this._inFlight = true;
    this._pendingRetryDelayMs = null;
    const runPromise = this._executeFlush(options).finally(() => {
      this._inFlight = false;
      this._activeFlushPromise = null;
      const retryDelayMs = this._pendingRetryDelayMs;
      this._pendingRetryDelayMs = null;
      if (retryDelayMs !== null && retryDelayMs !== undefined) {
        if (!this._flushTimer) {
          this._scheduleTimer(retryDelayMs);
        }
      } else if (
        this._pendingTriggerCount > 0 &&
        !this._flushTimer &&
        this._stats.consecutiveFailures === 0
      ) {
        this._scheduleTimer(this.debounceMs);
      }
    });
    this._activeFlushPromise = runPromise;
    return runPromise;
  }

  async _executeFlush(options = {}) {
    const env = options.env || process.env;
    const config = resolveEffectiveOtlpConfig(options.storedConfig, env);
    this._lastConfig = config;
    this._pendingTriggerCount = 0;

    if (!config.enabled) {
      return { ok: true, skipped: true, reason: 'disabled', exportedCalls: 0, exportedBatches: 0 };
    }

    const ledgerPath = resolveLedgerPath(options);
    let initRes = ensureSqliteOtlpExportStateInitializedSync(
      ledgerPath,
      OTLP_CHECKPOINT_META_KEY,
      options
    );
    if (initRes && !initRes.ok && initRes.reason === 'no_ledger' && fs.existsSync(ledgerPath)) {
      const mig = ensureSqliteLedgerMigratedSync(ledgerPath, {
        ...options,
        force: true,
        readOnly: false
      });
      if (mig && mig.ok) {
        initRes = ensureSqliteOtlpExportStateInitializedSync(
          ledgerPath,
          OTLP_CHECKPOINT_META_KEY,
          options
        );
      }
    }
    if (!initRes || !initRes.ok) {
      if (initRes?.reason === 'no_ledger' || initRes?.reason === 'sqlite_unavailable') {
        return {
          ok: true,
          skipped: true,
          reason: initRes.reason,
          exportedCalls: 0,
          exportedBatches: 0
        };
      }
      this._stats.lastAttemptAt = new Date().toISOString();
      this._stats.lastErrorCode = 'sqlite_read_failed';
      this._stats.lastErrorMessage = scrubSensitiveText(
        initRes?.reason || 'Failed to initialize OTLP export state',
        140
      );
      return {
        ok: false,
        code: 'sqlite_read_failed',
        exportedCalls: 0,
        exportedBatches: 0
      };
    }

    let checkpoint = this._stats.checkpoint
      ? { ...this._stats.checkpoint }
      : { lastTimestamp: 0, lastCallKey: '' };
    const highWaterRes = readSqliteOtlpScanHighWaterSync(ledgerPath, options);
    let persistedHighWater =
      highWaterRes && highWaterRes.ok && highWaterRes.cursor ? { ...highWaterRes.cursor } : null;
    if (
      this._scanCursorLedgerPath !== ledgerPath ||
      !otlpScanCursorsEqual(persistedHighWater, this._lastPersistedHighWater)
    ) {
      this._scanCursor = persistedHighWater ? { ...persistedHighWater } : null;
      this._lastPersistedHighWater = persistedHighWater ? { ...persistedHighWater } : null;
      this._scanCursorLedgerPath = ledgerPath;
    } else if (this._scanCursor === null && persistedHighWater !== null) {
      this._scanCursor = { ...persistedHighWater };
    }
    let scanCursor = this._scanCursor ? { ...this._scanCursor } : null;
    const startedAtHighWater = otlpScanCursorsEqual(scanCursor, persistedHighWater);
    let wrappedAround = false;
    let scannedFromHighWater = false;
    let reachedEndFromHighWater = false;
    let sawStreamingSinceHighWater = !startedAtHighWater;
    const markExportedFn =
      typeof options.markOtlpCallsExportedSync === 'function'
        ? options.markOtlpCallsExportedSync
        : markSqliteOtlpCallsExportedSync;
    const persistHighWaterAdvance = (targetCursor, advanceToTailWhenCaughtUp = false) => {
      if (!targetCursor && !advanceToTailWhenCaughtUp) return;
      const advRes = advanceSqliteOtlpScanHighWaterSync(
        ledgerPath,
        targetCursor,
        persistedHighWater,
        { ...options, advanceToTailWhenCaughtUp }
      );
      if (advRes && advRes.ok) {
        persistedHighWater = advRes.cursor ? { ...advRes.cursor } : null;
        this._lastPersistedHighWater = persistedHighWater ? { ...persistedHighWater } : null;
      }
    };

    const staleThresholdMs =
      options.staleStreamingThresholdMs !== undefined &&
      Number.isFinite(Number(options.staleStreamingThresholdMs))
        ? Math.max(0, Math.floor(Number(options.staleStreamingThresholdMs)))
        : this.staleStreamingThresholdMs;
    const flushNowMs =
      options.nowMs !== undefined && Number.isFinite(Number(options.nowMs))
        ? Math.max(0, Math.floor(Number(options.nowMs)))
        : Date.now();

    let totalExportedCalls = 0;
    let totalExportedBatches = 0;
    let totalPartialSuccessBatches = 0;
    let totalRejectedSpans = 0;
    let totalRejectedDataPoints = 0;
    let totalRejectedLogRecords = 0;
    let totalSkippedStreaming = 0;
    let totalStaleStreaming = 0;
    const seenStreamingKeys = new Set();
    let lastPartialWarning = null;
    let lastPartialErrorMessage = null;
    let hadPartialRejection = false;

    for (let batchIdx = 0; batchIdx < this.maxBatchesPerFlush; batchIdx++) {
      const batchStartCursor = scanCursor ? { ...scanCursor } : null;
      if (otlpScanCursorsEqual(scanCursor, persistedHighWater)) {
        scannedFromHighWater = true;
        sawStreamingSinceHighWater = false;
      }
      const queryRes = querySqliteLedgerPendingOtlpCallsSync(
        ledgerPath,
        { limit: config.batchSize, afterCursor: scanCursor },
        options
      );
      if (!queryRes || !queryRes.ok) {
        if (queryRes?.reason === 'no_ledger' || queryRes?.reason === 'sqlite_unavailable') {
          return {
            ok: true,
            skipped: true,
            reason: queryRes.reason,
            exportedCalls: totalExportedCalls,
            exportedBatches: totalExportedBatches
          };
        }
        this._stats.lastAttemptAt = new Date().toISOString();
        this._stats.lastErrorCode = 'sqlite_read_failed';
        this._stats.lastErrorMessage = scrubSensitiveText(
          queryRes?.reason || 'Failed to query ledger calls',
          140
        );
        return {
          ok: false,
          code: 'sqlite_read_failed',
          exportedCalls: totalExportedCalls,
          exportedBatches: totalExportedBatches
        };
      }

      if (!Array.isArray(queryRes.rows) || queryRes.rows.length === 0) {
        if (scannedFromHighWater) {
          reachedEndFromHighWater = true;
        }
        if (!otlpScanCursorsEqual(scanCursor, persistedHighWater)) {
          scanCursor = persistedHighWater ? { ...persistedHighWater } : null;
          this._scanCursor = scanCursor ? { ...scanCursor } : null;
          if (!wrappedAround) {
            wrappedAround = true;
            continue;
          }
        } else if (
          persistedHighWater === null &&
          scannedFromHighWater &&
          !sawStreamingSinceHighWater
        ) {
          persistHighWaterAdvance(null, true);
        }
        this._scanCursor = persistedHighWater ? { ...persistedHighWater } : null;
        break;
      }

      const lastScannedRow = queryRes.rows[queryRes.rows.length - 1];
      const nextScanCursor = lastScannedRow
        ? {
            lastTimestamp: lastScannedRow.timestamp,
            lastCallKey: lastScannedRow.callKey
          }
        : scanCursor;

      const finalizedNormalized = [];
      const finalizedRows = [];
      const invalidCallKeys = [];
      let batchSafeInvalidHighWater = null;
      let batchSafeFullHighWater = null;

      for (const rawRow of queryRes.rows) {
        if (!rawRow || !rawRow.record) {
          if (rawRow && rawRow.callKey) {
            invalidCallKeys.push(rawRow.callKey);
            if (!sawStreamingSinceHighWater) {
              const rowCursor = {
                lastTimestamp: rawRow.timestamp,
                lastCallKey: rawRow.callKey
              };
              batchSafeInvalidHighWater = rowCursor;
              batchSafeFullHighWater = rowCursor;
            }
          }
          continue;
        }
        const normalized = normalizeCallForOtlp(rawRow.record, rawRow.callKey, options);
        if (!normalized) {
          sawStreamingSinceHighWater = true;
          totalSkippedStreaming += 1;
          const streamingKey = rawRow.callKey || '';
          if (streamingKey) {
            seenStreamingKeys.add(streamingKey);
            if (!this._skippedStreamingFirstSeenMs.has(streamingKey)) {
              this._skippedStreamingFirstSeenMs.set(streamingKey, flushNowMs);
            }
          }
          const firstSeenMs =
            streamingKey && this._skippedStreamingFirstSeenMs.has(streamingKey)
              ? this._skippedStreamingFirstSeenMs.get(streamingKey)
              : flushNowMs;
          const rowOriginMs = rawRow.timestamp > 0 ? rawRow.timestamp : firstSeenMs;
          const ageMs = Math.max(0, flushNowMs - rowOriginMs);
          if (ageMs >= staleThresholdMs) {
            totalStaleStreaming += 1;
          }
          continue;
        }
        finalizedNormalized.push(normalized);
        finalizedRows.push(rawRow);
        if (!sawStreamingSinceHighWater) {
          batchSafeFullHighWater = {
            lastTimestamp: rawRow.timestamp,
            lastCallKey: rawRow.callKey
          };
        }
      }

      if (invalidCallKeys.length > 0) {
        const markInvalidRes = markExportedFn(
          ledgerPath,
          invalidCallKeys.map((callKey) => ({
            callKey,
            status: 'skipped',
            exportedAtMs: flushNowMs,
            rejectedCount: 0
          })),
          options
        );
        if (!markInvalidRes || !markInvalidRes.ok) {
          this._stats.lastAttemptAt = new Date().toISOString();
          this._stats.lastErrorCode = 'sqlite_write_failed';
          this._stats.lastErrorMessage = scrubSensitiveText(
            markInvalidRes?.reason || 'Failed to persist skipped OTLP export state',
            140
          );
          this._scanCursor = batchStartCursor ? { ...batchStartCursor } : null;
          return {
            ok: false,
            code: 'sqlite_write_failed',
            exportedCalls: totalExportedCalls,
            exportedBatches: totalExportedBatches
          };
        }
        for (const callKey of invalidCallKeys) {
          this._skippedStreamingFirstSeenMs.delete(callKey);
        }
      }

      if (finalizedNormalized.length === 0) {
        if (batchSafeInvalidHighWater) {
          persistHighWaterAdvance(
            batchSafeInvalidHighWater,
            !queryRes.hasMore && !sawStreamingSinceHighWater
          );
        }
        if (!queryRes.hasMore) {
          if (scannedFromHighWater) {
            reachedEndFromHighWater = true;
          }
          scanCursor = persistedHighWater ? { ...persistedHighWater } : null;
          this._scanCursor = scanCursor ? { ...scanCursor } : null;
          if (!startedAtHighWater && !wrappedAround) {
            wrappedAround = true;
            continue;
          }
          break;
        }
        scanCursor = nextScanCursor;
        this._scanCursor = scanCursor ? { ...scanCursor } : null;
        continue;
      }

      const sendOpts = {
        ...options,
        timeoutMs: config.timeoutMs,
        maxRetries: config.maxRetries,
        compression: config.compression
      };

      this._stats.lastAttemptAt = new Date().toISOString();
      let failedRes = null;
      const batchPartials = [];

      if (config.exportTraces && config.tracesEndpoint) {
        const tracesPayload = buildOtlpTracesPayload(finalizedNormalized, {
          serviceName: config.serviceName
        });
        const tracesRes = await postOtlpJsonWithRetry(
          config.tracesEndpoint,
          config.headers,
          tracesPayload,
          sendOpts
        );
        if (tracesRes.partialSuccess) {
          batchPartials.push(tracesRes.partialSuccess);
        }
        if (!tracesRes.ok && tracesRes.code !== 'partial_success') {
          failedRes = tracesRes;
        }
      }

      if (!failedRes && config.exportMetrics && config.metricsEndpoint) {
        const metricsPayload = buildOtlpMetricsPayload(finalizedNormalized, {
          serviceName: config.serviceName
        });
        const metricsRes = await postOtlpJsonWithRetry(
          config.metricsEndpoint,
          config.headers,
          metricsPayload,
          sendOpts
        );
        if (metricsRes.partialSuccess) {
          batchPartials.push(metricsRes.partialSuccess);
        }
        if (!metricsRes.ok && metricsRes.code !== 'partial_success') {
          failedRes = metricsRes;
        }
      }

      if (failedRes) {
        this._stats.failedBatchesCount += 1;
        this._stats.consecutiveFailures += 1;
        this._stats.lastErrorCode = failedRes.code || 'export_failed';
        this._stats.lastErrorMessage = scrubSensitiveText(
          failedRes.error || 'OTLP export failed',
          140
        );
        this._stats.lastHttpStatus = Number(failedRes.statusCode || 0);
        if (failedRes.retryable) {
          const retryDelayMs = computeBackoffDelayMs(
            Math.min(this._stats.consecutiveFailures - 1, 5),
            options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS,
            options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
            options.randomFn
          );
          this._stats.nextRetryAt = new Date(Date.now() + retryDelayMs).toISOString();
          this._pendingRetryDelayMs = retryDelayMs;
          this._scanCursor = batchStartCursor ? { ...batchStartCursor } : null;
        } else {
          const dropNowMs = Date.now();
          const dropMarkRes = markExportedFn(
            ledgerPath,
            finalizedRows.map((r) => ({
              callKey: r.callKey,
              status: 'dropped',
              exportedAtMs: dropNowMs,
              rejectedCount: 1
            })),
            options
          );
          if (dropMarkRes && dropMarkRes.ok && dropMarkRes.markedCount >= finalizedRows.length) {
            this._stats.droppedBatchCount += 1;
            for (const r of finalizedRows) {
              if (r.callKey) this._skippedStreamingFirstSeenMs.delete(r.callKey);
            }
            if (batchSafeFullHighWater) {
              persistHighWaterAdvance(
                batchSafeFullHighWater,
                !queryRes.hasMore && !sawStreamingSinceHighWater
              );
            }
            this._scanCursor =
              queryRes.hasMore && nextScanCursor
                ? { ...nextScanCursor }
                : persistedHighWater
                  ? { ...persistedHighWater }
                  : null;
          } else {
            this._stats.lastErrorCode = 'sqlite_write_failed';
            this._stats.lastErrorMessage = scrubSensitiveText(
              dropMarkRes?.reason || 'Failed to persist dropped OTLP export state',
              140
            );
            this._scanCursor = batchStartCursor ? { ...batchStartCursor } : null;
          }
          this._stats.nextRetryAt = null;
          this._pendingRetryDelayMs = null;
        }
        return {
          ok: false,
          code: this._stats.lastErrorCode,
          statusCode: this._stats.lastHttpStatus,
          error: this._stats.lastErrorMessage,
          exportedCalls: totalExportedCalls,
          exportedBatches: totalExportedBatches
        };
      }

      const batchRejectedSpans = batchPartials.reduce((acc, p) => acc + (p.rejectedSpans || 0), 0);
      const batchRejectedDataPoints = batchPartials.reduce(
        (acc, p) => acc + (p.rejectedDataPoints || 0),
        0
      );
      const batchRejectedLogRecords = batchPartials.reduce(
        (acc, p) => acc + (p.rejectedLogRecords || 0),
        0
      );
      const batchRejectedCount =
        batchRejectedSpans + batchRejectedDataPoints + batchRejectedLogRecords;
      const batchWarnings = batchPartials.map((p) => p.warning).filter(Boolean);
      const batchWarningMsg =
        batchWarnings.length > 0 ? scrubSensitiveText(batchWarnings.join(' | '), 240) : null;
      const batchErrorMessages = batchPartials.map((p) => p.errorMessage).filter(Boolean);
      const batchErrorMsg =
        batchErrorMessages.length > 0
          ? scrubSensitiveText(batchErrorMessages.join(' | '), 200)
          : null;

      const nowMs = Date.now();
      const acceptedCallsInBatch =
        batchRejectedSpans > 0
          ? Math.max(0, finalizedNormalized.length - batchRejectedSpans)
          : finalizedNormalized.length;
      const batchStateStatus = batchRejectedCount > 0 ? 'partial_success' : 'exported';
      // Mark exported calls (including OTLP partialSuccess items) in one atomic SQLite transaction
      // because OTLP spec forbids blindly retrying partially accepted batches.
      const markRes = markExportedFn(
        ledgerPath,
        finalizedRows.map((r) => ({
          callKey: r.callKey,
          status: batchStateStatus,
          exportedAtMs: nowMs,
          rejectedCount: batchRejectedCount > 0 ? batchRejectedCount : 0
        })),
        options
      );
      if (!markRes || !markRes.ok || markRes.markedCount < finalizedRows.length) {
        this._stats.failedBatchesCount += 1;
        this._stats.consecutiveFailures += 1;
        this._stats.lastErrorCode = 'sqlite_write_failed';
        this._stats.lastErrorMessage = scrubSensitiveText(
          markRes?.reason || 'Failed to persist OTLP export state',
          140
        );
        this._stats.lastHttpStatus = 200;
        this._stats.nextRetryAt = null;
        this._pendingRetryDelayMs = null;
        this._scanCursor = batchStartCursor ? { ...batchStartCursor } : null;
        return {
          ok: false,
          code: 'sqlite_write_failed',
          statusCode: 200,
          error: this._stats.lastErrorMessage,
          exportedCalls: totalExportedCalls,
          exportedBatches: totalExportedBatches
        };
      }
      for (const r of finalizedRows) {
        if (r.callKey) this._skippedStreamingFirstSeenMs.delete(r.callKey);
      }

      for (const r of finalizedRows) {
        if (
          r.timestamp > checkpoint.lastTimestamp ||
          (r.timestamp === checkpoint.lastTimestamp && r.callKey > checkpoint.lastCallKey)
        ) {
          checkpoint = {
            lastTimestamp: r.timestamp,
            lastCallKey: r.callKey
          };
        }
      }

      totalExportedCalls += acceptedCallsInBatch;
      this._stats.lastHttpStatus = 200;
      this._stats.consecutiveFailures = 0;
      this._stats.nextRetryAt = null;
      this._stats.exportedCallsCount += acceptedCallsInBatch;
      this._stats.checkpoint = {
        lastTimestamp: checkpoint.lastTimestamp,
        lastCallKey: checkpoint.lastCallKey
      };

      if (batchRejectedCount > 0) {
        hadPartialRejection = true;
        totalPartialSuccessBatches += 1;
        totalRejectedSpans += batchRejectedSpans;
        totalRejectedDataPoints += batchRejectedDataPoints;
        totalRejectedLogRecords += batchRejectedLogRecords;
        lastPartialWarning = batchWarningMsg;
        lastPartialErrorMessage = batchErrorMsg;
        this._stats.partialSuccessBatchesCount += 1;
        this._stats.rejectedSpansCount += batchRejectedSpans;
        this._stats.rejectedDataPointsCount += batchRejectedDataPoints;
        this._stats.rejectedItemsCount += batchRejectedCount;
        this._stats.lastPartialSuccessAt = new Date(nowMs).toISOString();
        this._stats.lastWarningMessage = batchWarningMsg;
        this._stats.lastErrorCode = 'partial_success';
        this._stats.lastErrorMessage = batchWarningMsg;
      } else {
        totalExportedBatches += 1;
        this._stats.lastSuccessMs = nowMs;
        this._stats.lastSuccessAt = new Date(nowMs).toISOString();
        this._stats.exportedBatchesCount += 1;
        if (batchWarningMsg) {
          lastPartialWarning = batchWarningMsg;
          lastPartialErrorMessage = batchErrorMsg;
          this._stats.lastWarningMessage = batchWarningMsg;
        }
        if (!hadPartialRejection) {
          this._stats.lastErrorCode = null;
          this._stats.lastErrorMessage = null;
        }
      }

      if (batchSafeFullHighWater) {
        persistHighWaterAdvance(
          batchSafeFullHighWater,
          !queryRes.hasMore && !sawStreamingSinceHighWater
        );
      }

      if (!queryRes.hasMore) {
        if (scannedFromHighWater) {
          reachedEndFromHighWater = true;
        }
        scanCursor = persistedHighWater ? { ...persistedHighWater } : null;
        this._scanCursor = scanCursor ? { ...scanCursor } : null;
        if (!startedAtHighWater && !wrappedAround) {
          wrappedAround = true;
          continue;
        }
        break;
      }
      scanCursor = nextScanCursor;
      this._scanCursor = scanCursor ? { ...scanCursor } : null;
    }

    if (reachedEndFromHighWater) {
      for (const key of this._skippedStreamingFirstSeenMs.keys()) {
        if (!seenStreamingKeys.has(key)) {
          this._skippedStreamingFirstSeenMs.delete(key);
        }
      }
    }
    this._stats.skippedStreamingCount = totalSkippedStreaming;
    this._stats.staleStreamingCount = totalStaleStreaming;

    const staleWarningMsg =
      totalStaleStreaming > 0
        ? `Skipped ${totalStaleStreaming} stale in-flight streaming call(s) older than ${staleThresholdMs}ms`
        : null;
    const combinedWarningMsg =
      [lastPartialWarning, staleWarningMsg].filter(Boolean).join(' | ') || null;
    if (combinedWarningMsg) {
      this._stats.lastWarningMessage = scrubSensitiveText(combinedWarningMsg, 240);
    } else if (!hadPartialRejection) {
      this._stats.lastWarningMessage = null;
    }

    if (hadPartialRejection) {
      const totalRejectedCount =
        totalRejectedSpans + totalRejectedDataPoints + totalRejectedLogRecords;
      return {
        ok: false,
        skipped: false,
        code: 'partial_success',
        statusCode: 200,
        error: lastPartialWarning || 'OTLP partial success with rejected items',
        warning: this._stats.lastWarningMessage || 'OTLP partial success with rejected items',
        partialSuccess: {
          rejectedSpans: totalRejectedSpans,
          rejectedDataPoints: totalRejectedDataPoints,
          rejectedLogRecords: totalRejectedLogRecords,
          rejectedCount: totalRejectedCount,
          errorMessage: lastPartialErrorMessage
        },
        exportedCalls: totalExportedCalls,
        exportedBatches: totalExportedBatches,
        partialSuccessBatches: totalPartialSuccessBatches,
        rejectedSpans: totalRejectedSpans,
        rejectedDataPoints: totalRejectedDataPoints,
        skippedStreamingCount: totalSkippedStreaming,
        staleStreamingCount: totalStaleStreaming,
        checkpoint: { lastTimestamp: checkpoint.lastTimestamp, lastCallKey: checkpoint.lastCallKey }
      };
    }

    return {
      ok: true,
      skipped: false,
      exportedCalls: totalExportedCalls,
      exportedBatches: totalExportedBatches,
      skippedStreamingCount: totalSkippedStreaming,
      staleStreamingCount: totalStaleStreaming,
      ...(this._stats.lastWarningMessage ? { warning: this._stats.lastWarningMessage } : {}),
      checkpoint: { lastTimestamp: checkpoint.lastTimestamp, lastCallKey: checkpoint.lastCallKey }
    };
  }
}

async function testOtlpConnection(rawConfig = null, options = {}) {
  const env = options.env || process.env;
  const resolved = resolveEffectiveOtlpConfig(
    rawConfig && typeof rawConfig === 'object' ? { ...rawConfig, enabled: true } : null,
    env
  );

  if (!resolved.tracesEndpoint && !resolved.metricsEndpoint) {
    return {
      ok: false,
      code: 'empty_url',
      statusCode: 0,
      durationMs: 0,
      error: 'No OTLP endpoint configured',
      tracesEndpoint: '',
      metricsEndpoint: ''
    };
  }

  const sendOpts = {
    ...options,
    timeoutMs: resolved.timeoutMs,
    maxRetries: 0,
    compression: resolved.compression
  };

  let tracesResult = null;
  let metricsResult = null;

  if (resolved.tracesEndpoint) {
    const probeTraces = buildOtlpTracesPayload([], { serviceName: resolved.serviceName });
    tracesResult = await postOtlpJsonWithRetry(
      resolved.tracesEndpoint,
      resolved.headers,
      probeTraces,
      sendOpts
    );
  }

  if (resolved.metricsEndpoint) {
    const probeMetrics = buildOtlpMetricsPayload([], { serviceName: resolved.serviceName });
    metricsResult = await postOtlpJsonWithRetry(
      resolved.metricsEndpoint,
      resolved.headers,
      probeMetrics,
      sendOpts
    );
  }

  const primaryFailure =
    tracesResult && !tracesResult.ok
      ? tracesResult
      : metricsResult && !metricsResult.ok
        ? metricsResult
        : null;
  const ok = !primaryFailure;
  const durationMs = Number(tracesResult?.durationMs || 0) + Number(metricsResult?.durationMs || 0);

  return {
    ok,
    code: primaryFailure ? primaryFailure.code || 'export_failed' : null,
    statusCode: primaryFailure
      ? Number(primaryFailure.statusCode || 0)
      : Number(tracesResult?.statusCode || metricsResult?.statusCode || 200),
    durationMs,
    error: primaryFailure
      ? scrubSensitiveText(primaryFailure.error || 'OTLP connection test failed', 140)
      : null,
    tracesEndpoint: maskOtlpUrl(resolved.tracesEndpoint),
    metricsEndpoint: maskOtlpUrl(resolved.metricsEndpoint),
    headers: maskOtlpHeaders(resolved.headers),
    tracesResult: tracesResult
      ? {
          ok: tracesResult.ok,
          code: tracesResult.code,
          statusCode: tracesResult.statusCode,
          durationMs: tracesResult.durationMs,
          ...(tracesResult.error ? { error: tracesResult.error } : {}),
          ...(tracesResult.warning ? { warning: tracesResult.warning } : {}),
          ...(tracesResult.partialSuccess ? { partialSuccess: tracesResult.partialSuccess } : {})
        }
      : null,
    metricsResult: metricsResult
      ? {
          ok: metricsResult.ok,
          code: metricsResult.code,
          statusCode: metricsResult.statusCode,
          durationMs: metricsResult.durationMs,
          ...(metricsResult.error ? { error: metricsResult.error } : {}),
          ...(metricsResult.warning ? { warning: metricsResult.warning } : {}),
          ...(metricsResult.partialSuccess ? { partialSuccess: metricsResult.partialSuccess } : {})
        }
      : null
  };
}

const defaultExporter = new OtlpBatchExporter();

function getDefaultOtlpExporter() {
  return defaultExporter;
}

function getOtlpExporterDiagnostics(storedConfig = null, env = process.env) {
  return defaultExporter.getDiagnostics(storedConfig, env);
}

function scheduleOtlpExportFlush(options = {}) {
  const env = options.env || process.env;
  const cfg = resolveEffectiveOtlpConfig(options.storedConfig, env);
  if (!cfg.enabled) {
    return { queued: false, skipped: true, reason: 'disabled' };
  }
  return defaultExporter.enqueueFlush(options);
}

async function flushOtlpExportNow(options = {}) {
  return defaultExporter.flushPendingCalls(options);
}

function resetOtlpExporterForTest() {
  defaultExporter.resetForTest();
}

module.exports = {
  OTLP_CHECKPOINT_META_KEY,
  OTLP_MASK_MARKER,
  OTLP_DEFAULT_SERVICE_NAME,
  OTLP_SCOPE_NAME,
  DEFAULT_STALE_STREAMING_THRESHOLD_MS,
  DEFAULT_OTLP_CONFIG,
  validateOtlpEndpointUrl,
  parseOtlpHeadersString,
  sanitizeOtlpHeaders,
  maskOtlpHeaders,
  maskOtlpUrl,
  maskSecretValue,
  isMaskedSecretValue,
  sanitizeStoredOtlpConfig,
  toPublicOtlpConfig,
  mergeOtlpConfigWithExisting,
  appendSignalPath,
  resolveEffectiveOtlpConfig,
  deterministicHexId,
  msToUnixNanoString,
  inferGenAiSystem,
  normalizeCallForOtlp,
  buildOtlpResource,
  buildOtlpSpanFromRow,
  buildOtlpTracesPayload,
  buildOtlpMetricsPayload,
  computeBackoffDelayMs,
  parseOtlpPartialSuccess,
  postSingleOtlpJson,
  postOtlpJsonWithRetry,
  readOtlpCheckpoint,
  writeOtlpCheckpoint,
  OtlpBatchExporter,
  getDefaultOtlpExporter,
  getOtlpExporterDiagnostics,
  scheduleOtlpExportFlush,
  flushOtlpExportNow,
  testOtlpConnection,
  resetOtlpExporterForTest
};
