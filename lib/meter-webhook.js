'use strict';

const crypto = require('crypto');
const { URL } = require('url');
const { PROJECT_VERSION } = require('./modules-config');
const {
  isBlockedMetadataHostname,
  isBlockedSsrfIpAddress,
  precheckOutboundDnsSsrf,
  postOutboundJson
} = require('./meter-outbound-http');

const WEBHOOK_PROVIDERS = Object.freeze([
  'generic',
  'bark',
  'telegram',
  'feishu',
  'wecom',
  'discord',
  'slack'
]);

const VALID_PROVIDER_SET = new Set(WEBHOOK_PROVIDERS);
const VALID_EVENTS = new Set([
  'switch_succeeded',
  'switch_failed',
  'quota_low',
  'cost_budget_warning',
  'cost_budget_exceeded',
  'test_ping'
]);
const VALID_COST_PERIODS = new Set(['daily', 'monthly']);
const WEBHOOK_MASK_MARKER = '••••';
const QUOTA_LOW_MIN_COOLDOWN_MS = 30 * 60 * 1000;
const QUOTA_LOW_RESET_JITTER_TOLERANCE_MS = 60 * 1000;
const MAX_QUOTA_LOW_COOLDOWN_ENTRIES = 256;
const DEFAULT_ALERT_DEDUPE_WINDOW_MS = 10 * 1000;
const MAX_ALERT_DEDUPE_ENTRIES = 256;

function parseFiniteNumOrNull(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  if (typeof val === 'string' && !val.trim()) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parsePositiveMsOrNull(val) {
  const n = parseFiniteNumOrNull(val);
  if (n === null || n <= 0) return null;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

const DEFAULT_COST_BUDGET_CONFIG = Object.freeze({
  dailyCapUSD: 0,
  monthlyCapUSD: 0,
  warningPct: 80
});

const DEFAULT_WEBHOOK_CONFIG = Object.freeze({
  enabled: false,
  provider: 'generic',
  url: '',
  telegramChatId: '',
  events: Object.freeze({
    switchSucceeded: true,
    switchFailed: true,
    quotaLow: true,
    costBudgetWarning: true,
    costBudgetExceeded: true
  }),
  costBudget: DEFAULT_COST_BUDGET_CONFIG
});

const SENSITIVE_QUERY_KEY_RE =
  /^(?:key|token|access_token|secret|webhook|webhook_key|device_key|devicekey|auth|auth_token|sig|sign|signature|api_key|apikey|bot_token|appsecret|client_secret|pass|password|x-api-key)$/i;
const STATIC_SAFE_PATH_WORDS = new Set([
  'api',
  'v1',
  'v2',
  'v3',
  'bot',
  'webhooks',
  'webhook',
  'hook',
  'hooks',
  'send',
  'push',
  'message',
  'messages',
  'sendmessage',
  'open-apis',
  'cgi-bin',
  'notify',
  'notification',
  'notifications',
  'antigravity',
  'services',
  'robot'
]);
const SECRET_ANCHOR_SEGMENTS = new Set([
  'hook',
  'hooks',
  'webhook',
  'webhooks',
  'services',
  'secret',
  'secrets',
  'token',
  'tokens',
  'bot'
]);

const quotaLowCooldownMap = new Map();
const alertDedupeMap = new Map();
const quotaLowInFlightSet = new Set();
const alertDedupeInFlightSet = new Set();

function resetWebhookCooldownForTest() {
  quotaLowCooldownMap.clear();
  alertDedupeMap.clear();
  quotaLowInFlightSet.clear();
  alertDedupeInFlightSet.clear();
}

function maskEmailStrict(email) {
  const raw = String(email || '').trim();
  if (!raw) return null;
  if (/^[^@\s]{1,4}\*{3}@[^@\s]+\.[^@\s]+$/.test(raw)) return raw;
  const atIdx = raw.indexOf('@');
  if (atIdx <= 0 || atIdx === raw.length - 1) {
    return raw.length <= 3 ? '***' : `${raw.slice(0, 2)}***`;
  }
  const local = raw.slice(0, atIdx);
  const domain = raw.slice(atIdx + 1).toLowerCase();
  const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

function scrubSensitiveText(input, maxLen = 180) {
  if (input === null || input === undefined) return '';
  let s = String(input);
  s = s.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (matched) => {
    const trailingMatch = /[.,;:!?]+$/.exec(matched);
    const trailing = trailingMatch ? trailingMatch[0] : '';
    const core = trailing ? matched.slice(0, -trailing.length) : matched;
    return `${maskWebhookUrl(core)}${trailing}`;
  });
  s = s.replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]');
  s = s.replace(/\b1\/\/[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]');
  s = s.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g,
    '[REDACTED_JWT]'
  );
  s = s.replace(/\bGOCSPX-[A-Za-z0-9._-]+/g, '[REDACTED_SECRET]');
  s = s.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '[REDACTED_AUTH]');
  s = s.replace(
    /\b(?:access_token|refresh_token|id_token|client_secret|oauth_token)\s*[:=]\s*[^\s,;'"&]+/gi,
    '[REDACTED_AUTH]'
  );
  s = s.replace(
    /([?&]|\b)(key|token|secret|webhook_key|auth_token|sig|sign|signature|api_key|apikey|bot_token|appsecret|pass|password)=([^\s&,;'"<>]+)/gi,
    (_m, prefix, k, v) => `${prefix}${k}=${maskSecretTokenPart(v)}`
  );
  s = s.replace(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    (m) => maskEmailStrict(m) || '[REDACTED_EMAIL]'
  );
  s = s.replace(/\b[A-Za-z]:\\[^\s"'<>|]+/g, '[REDACTED_PATH]');
  s = s.replace(
    /(^|[\s"'(=])(\/(?:Users|home|var|tmp|private|etc|opt|mnt|Volumes|Applications|root)\/[^\s"')<>]+)/g,
    '$1[REDACTED_PATH]'
  );
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function isBlockedTargetIpAddress(ipRaw, allowLoopback = false) {
  return isBlockedSsrfIpAddress(ipRaw, allowLoopback, { strictIpv4Loopback: true });
}

function validateWebhookTargetUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, code: 'empty_url', error: '请填写有效的 Webhook 通知地址' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, code: 'url_too_long', error: 'Webhook 地址长度超出上限' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'invalid_url', error: 'Webhook 地址格式无效' };
  }

  const proto = String(parsed.protocol || '').toLowerCase();
  if (proto !== 'https:' && proto !== 'http:') {
    return {
      ok: false,
      code: 'invalid_protocol',
      error: 'Webhook 仅支持 https:// 协议 (本地测试支持 http://127.0.0.1)'
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'credentials_forbidden',
      error: 'Webhook 地址不允许内嵌用户名或密码凭据'
    };
  }

  const hostRaw = String(parsed.hostname || '')
    .trim()
    .toLowerCase();
  const host = hostRaw.replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, code: 'missing_host', error: 'Webhook 地址缺少有效主机名' };
  }

  const isExactLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (proto === 'http:' && !isExactLoopback) {
    return { ok: false, code: 'https_required', error: '远程 Webhook 地址必须使用 https:// 协议' };
  }

  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return {
      ok: false,
      code: 'ip_obfuscation_forbidden',
      error: '不允许使用整数或十六进制变形 IP 地址'
    };
  }
  if (/^[0-9.]+$/.test(host)) {
    const octets = host.split('.');
    if (
      octets.length !== 4 ||
      octets.some((o) => !o || (o.length > 1 && o.startsWith('0')) || Number(o) > 255)
    ) {
      return { ok: false, code: 'invalid_ipv4', error: 'Webhook IPv4 地址格式不合法' };
    }
  }

  if (isBlockedMetadataHostname(host)) {
    return { ok: false, code: 'metadata_host_forbidden', error: '禁止访问云元数据服务地址' };
  }

  if (!isExactLoopback && isBlockedTargetIpAddress(host, false)) {
    return {
      ok: false,
      code: 'ssrf_blocked_ip',
      error: '禁止访问链路本地、未指定或元数据网段地址'
    };
  }

  return {
    ok: true,
    url: parsed.toString(),
    parsed,
    isLoopback: isExactLoopback
  };
}

function maskSecretTokenPart(tokenStr) {
  const s = String(tokenStr || '');
  if (!s) return '';
  if (s.length <= 6) return `${WEBHOOK_MASK_MARKER}••`;
  return `${WEBHOOK_MASK_MARKER}${s.slice(-4)}`;
}

function maskWebhookUrl(rawUrl, providerHint = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return WEBHOOK_MASK_MARKER;
  }

  const normProvider =
    typeof providerHint === 'string'
      ? providerHint.trim().toLowerCase()
      : providerHint &&
          typeof providerHint === 'object' &&
          typeof providerHint.provider === 'string'
        ? providerHint.provider.trim().toLowerCase()
        : '';
  const hostLower = parsed.hostname.toLowerCase();
  const isBarkTarget =
    normProvider === 'bark' || hostLower.includes('day.app') || hostLower.includes('bark');
  const segs = parsed.pathname.split('/');
  let lastNonEmptyIdx = -1;
  for (let i = 0; i < segs.length; i++) {
    if (segs[i]) lastNonEmptyIdx = i;
  }
  let afterSecretAnchor = false;
  let barkKeyMasked = false;
  const maskedSegs = segs.map((seg, idx) => {
    if (!seg) return seg;
    const lower = seg.toLowerCase();
    if (/^bot\d+:[A-Za-z0-9_-]+$/i.test(seg)) {
      afterSecretAnchor = true;
      barkKeyMasked = true;
      return `bot${maskSecretTokenPart(seg.slice(3))}`;
    }
    if (SECRET_ANCHOR_SEGMENTS.has(lower)) {
      afterSecretAnchor = true;
      return seg;
    }
    if (isBarkTarget && lower === 'bark' && idx < lastNonEmptyIdx) {
      return seg;
    }
    if (STATIC_SAFE_PATH_WORDS.has(lower)) return seg;
    if (afterSecretAnchor) {
      if (VALID_PROVIDER_SET.has(lower)) return seg;
      barkKeyMasked = true;
      return maskSecretTokenPart(seg);
    }
    if (isBarkTarget && !barkKeyMasked) {
      barkKeyMasked = true;
      return maskSecretTokenPart(seg);
    }
    if (seg.length >= 16 && /[A-Za-z0-9_-]{16,}/.test(seg)) {
      return maskSecretTokenPart(seg);
    }
    return seg;
  });

  const queryParts = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const encK = encodeURIComponent(k);
    if (SENSITIVE_QUERY_KEY_RE.test(k) || (v && v.length >= 20)) {
      queryParts.push(`${encK}=${maskSecretTokenPart(v)}`);
    } else {
      queryParts.push(`${encK}=${encodeURIComponent(v)}`);
    }
  }

  const searchStr = queryParts.length ? `?${queryParts.join('&')}` : '';
  const hashStr = parsed.hash && parsed.hash.length > 1 ? `#${WEBHOOK_MASK_MARKER}` : '';
  return `${parsed.origin}${maskedSegs.join('/')}${searchStr}${hashStr}`;
}

function isMaskedWebhookUrl(urlStr) {
  if (typeof urlStr !== 'string') return false;
  return urlStr.includes(WEBHOOK_MASK_MARKER) || /\*{4,}/.test(urlStr);
}

function sanitizeWebhookEvents(rawEvents) {
  const ev =
    rawEvents && typeof rawEvents === 'object' && !Array.isArray(rawEvents) ? rawEvents : {};
  return {
    switchSucceeded: ev.switchSucceeded !== false,
    switchFailed: ev.switchFailed !== false,
    quotaLow: ev.quotaLow !== false,
    costBudgetWarning: ev.costBudgetWarning !== false,
    costBudgetExceeded: ev.costBudgetExceeded !== false
  };
}

function roundUsdAmount(val) {
  return Math.round(val * 10000) / 10000;
}

function sanitizeCostBudgetConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawDaily = parseFiniteNumOrNull(src.dailyCapUSD);
  const rawMonthly = parseFiniteNumOrNull(src.monthlyCapUSD);
  const rawWarn = parseFiniteNumOrNull(src.warningPct);
  const dailyCapUSD = rawDaily !== null && rawDaily > 0 ? roundUsdAmount(rawDaily) : 0;
  const monthlyCapUSD = rawMonthly !== null && rawMonthly > 0 ? roundUsdAmount(rawMonthly) : 0;
  const warningPct =
    rawWarn !== null && rawWarn >= 1 && rawWarn <= 99
      ? Math.round(rawWarn)
      : DEFAULT_COST_BUDGET_CONFIG.warningPct;
  return {
    dailyCapUSD,
    monthlyCapUSD,
    warningPct
  };
}

function validateCostBudgetPatch(incomingRaw, existingBudget) {
  const base = sanitizeCostBudgetConfig(existingBudget);
  if (incomingRaw === undefined) {
    return { ok: true, costBudget: base };
  }
  if (incomingRaw === null) {
    return { ok: true, costBudget: { ...DEFAULT_COST_BUDGET_CONFIG } };
  }
  if (typeof incomingRaw !== 'object' || Array.isArray(incomingRaw)) {
    return { ok: false, code: 'invalid_cost_budget', error: '费用预算配置格式无效' };
  }

  let dailyCapUSD = base.dailyCapUSD;
  if (Object.hasOwn(incomingRaw, 'dailyCapUSD')) {
    const v = incomingRaw.dailyCapUSD;
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) {
      dailyCapUSD = 0;
    } else if (typeof v === 'boolean') {
      return {
        ok: false,
        code: 'invalid_cost_budget',
        error: '每日费用上限必须为大于等于 0 的有效数字'
      };
    } else {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        return {
          ok: false,
          code: 'invalid_cost_budget',
          error: '每日费用上限必须为大于等于 0 的有效数字'
        };
      }
      dailyCapUSD = n === 0 ? 0 : roundUsdAmount(n);
    }
  }

  let monthlyCapUSD = base.monthlyCapUSD;
  if (Object.hasOwn(incomingRaw, 'monthlyCapUSD')) {
    const v = incomingRaw.monthlyCapUSD;
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) {
      monthlyCapUSD = 0;
    } else if (typeof v === 'boolean') {
      return {
        ok: false,
        code: 'invalid_cost_budget',
        error: '每月费用上限必须为大于等于 0 的有效数字'
      };
    } else {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        return {
          ok: false,
          code: 'invalid_cost_budget',
          error: '每月费用上限必须为大于等于 0 的有效数字'
        };
      }
      monthlyCapUSD = n === 0 ? 0 : roundUsdAmount(n);
    }
  }

  let warningPct = base.warningPct;
  if (Object.hasOwn(incomingRaw, 'warningPct')) {
    const v = incomingRaw.warningPct;
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) {
      warningPct = DEFAULT_COST_BUDGET_CONFIG.warningPct;
    } else if (typeof v === 'boolean') {
      return { ok: false, code: 'invalid_warning_pct', error: '预警百分比必须在 1 到 99 之间' };
    } else {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1 || n > 99) {
        return { ok: false, code: 'invalid_warning_pct', error: '预警百分比必须在 1 到 99 之间' };
      }
      warningPct = Math.round(n);
    }
  }

  return {
    ok: true,
    costBudget: {
      dailyCapUSD,
      monthlyCapUSD,
      warningPct
    }
  };
}

function sanitizeStoredWebhookConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const provider =
    typeof src.provider === 'string' && VALID_PROVIDER_SET.has(src.provider.trim().toLowerCase())
      ? src.provider.trim().toLowerCase()
      : 'generic';
  const rawUrl = typeof src.url === 'string' ? src.url.trim() : '';
  let validUrl = '';
  if (rawUrl) {
    const check = validateWebhookTargetUrl(rawUrl);
    if (check.ok) validUrl = check.url;
  }
  const telegramChatId =
    typeof src.telegramChatId === 'string'
      ? src.telegramChatId
          .replace(/[\r\n\t<>]/g, '')
          .trim()
          .slice(0, 64)
      : '';
  return {
    enabled: Boolean(src.enabled && validUrl),
    provider,
    url: validUrl,
    telegramChatId,
    events: sanitizeWebhookEvents(src.events),
    costBudget: sanitizeCostBudgetConfig(src.costBudget)
  };
}

function toPublicWebhookConfig(raw) {
  const clean = sanitizeStoredWebhookConfig(raw);
  const masked = clean.url ? maskWebhookUrl(clean.url, clean.provider) : '';
  return {
    enabled: clean.enabled,
    provider: clean.provider,
    url: masked,
    maskedUrl: masked,
    hasUrl: Boolean(clean.url),
    telegramChatId: clean.telegramChatId,
    events: clean.events,
    costBudget: clean.costBudget
  };
}

function mergeWebhookConfigWithExisting(incoming, existingRaw) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return { ok: false, code: 'invalid_config', error: 'Webhook 配置格式无效' };
  }
  const existing = sanitizeStoredWebhookConfig(existingRaw);
  const provider =
    typeof incoming.provider === 'string'
      ? incoming.provider.trim().toLowerCase()
      : existing.provider;
  if (!VALID_PROVIDER_SET.has(provider)) {
    return { ok: false, code: 'invalid_provider', error: `不支持的 Webhook 平台模板: ${provider}` };
  }

  let resolvedUrl = existing.url;
  if (Object.hasOwn(incoming, 'url')) {
    const candidate = String(incoming.url ?? '').trim();
    if (!candidate) {
      resolvedUrl = '';
    } else if (
      existing.url &&
      (candidate === maskWebhookUrl(existing.url, existing.provider) ||
        candidate === maskWebhookUrl(existing.url, provider) ||
        candidate === maskWebhookUrl(existing.url))
    ) {
      resolvedUrl = existing.url;
    } else {
      if (isMaskedWebhookUrl(candidate)) {
        return {
          ok: false,
          code: 'masked_without_existing',
          error: '请填写完整的 Webhook 地址后再保存'
        };
      }
      const check = validateWebhookTargetUrl(candidate);
      if (!check.ok) {
        return { ok: false, code: check.code, error: check.error };
      }
      resolvedUrl = check.url;
    }
  }

  const nextEnabled = typeof incoming.enabled === 'boolean' ? incoming.enabled : existing.enabled;
  if (nextEnabled && !resolvedUrl) {
    return { ok: false, code: 'empty_url', error: '启用 Webhook 通知前请先填写有效的通知地址' };
  }

  const telegramChatId = Object.hasOwn(incoming, 'telegramChatId')
    ? String(incoming.telegramChatId ?? '')
        .replace(/[\r\n\t<>]/g, '')
        .trim()
        .slice(0, 64)
    : existing.telegramChatId;
  const events = incoming.events
    ? sanitizeWebhookEvents({ ...existing.events, ...incoming.events })
    : existing.events;
  const budgetValidation = validateCostBudgetPatch(incoming.costBudget, existing.costBudget);
  if (!budgetValidation.ok) {
    return budgetValidation;
  }

  const merged = {
    enabled: Boolean(nextEnabled && resolvedUrl),
    provider,
    url: resolvedUrl,
    telegramChatId,
    events,
    costBudget: budgetValidation.costBudget
  };
  return {
    ok: true,
    config: merged,
    publicConfig: toPublicWebhookConfig(merged)
  };
}

function buildSafeWebhookEventPayload(eventInput = {}) {
  const rawEvent = String(eventInput.event || 'test_ping')
    .trim()
    .toLowerCase();
  const event = VALID_EVENTS.has(rawEvent) ? rawEvent : 'test_ping';
  const nowMs = parsePositiveMsOrNull(eventInput.nowMs) ?? Date.now();
  const remNum = parseFiniteNumOrNull(eventInput.remainingPct);
  const remainingPct =
    remNum !== null ? Math.max(0, Math.min(100, Math.round(remNum * 10) / 10)) : null;
  const resetAtIso =
    typeof eventInput.resetAtIso === 'string' && eventInput.resetAtIso.trim()
      ? scrubSensitiveText(eventInput.resetAtIso.trim(), 48)
      : null;
  const poolLabel =
    typeof eventInput.poolLabel === 'string' && eventInput.poolLabel.trim()
      ? scrubSensitiveText(eventInput.poolLabel.trim(), 64)
      : null;
  const reason =
    typeof eventInput.reason === 'string' && eventInput.reason.trim()
      ? scrubSensitiveText(eventInput.reason.trim(), 160)
      : null;

  const rawCostSrc =
    eventInput.costBudget &&
    typeof eventInput.costBudget === 'object' &&
    !Array.isArray(eventInput.costBudget)
      ? eventInput.costBudget
      : eventInput;
  const rawPeriodCandidate =
    rawCostSrc.period !== undefined ? rawCostSrc.period : eventInput.budgetPeriod;
  const rawPeriod =
    typeof rawPeriodCandidate === 'string' ? rawPeriodCandidate.trim().toLowerCase() : '';
  const period = VALID_COST_PERIODS.has(rawPeriod) ? rawPeriod : null;
  const rawPeriodKeyCandidate =
    rawCostSrc.periodKey !== undefined ? rawCostSrc.periodKey : eventInput.budgetPeriodKey;
  const periodKey =
    typeof rawPeriodKeyCandidate === 'string' && rawPeriodKeyCandidate.trim()
      ? scrubSensitiveText(rawPeriodKeyCandidate.trim(), 32)
      : null;
  const rawSpend = parseFiniteNumOrNull(rawCostSrc.currentSpendUSD);
  const currentSpendUSD = rawSpend !== null && rawSpend >= 0 ? roundUsdAmount(rawSpend) : null;
  const rawCap = parseFiniteNumOrNull(rawCostSrc.budgetCapUSD);
  const budgetCapUSD = rawCap !== null && rawCap >= 0 ? roundUsdAmount(rawCap) : null;
  const rawThreshold = parseFiniteNumOrNull(rawCostSrc.thresholdPct);
  const thresholdPct =
    rawThreshold !== null && rawThreshold >= 0 ? Math.round(rawThreshold * 10) / 10 : null;
  const rawUtil = parseFiniteNumOrNull(rawCostSrc.utilizationPct);
  const computedUtil =
    rawUtil !== null && rawUtil >= 0
      ? Math.round(rawUtil * 10) / 10
      : currentSpendUSD !== null && budgetCapUSD !== null && budgetCapUSD > 0
        ? Math.round((currentSpendUSD / budgetCapUSD) * 1000) / 10
        : null;
  const isCostEvent = event === 'cost_budget_warning' || event === 'cost_budget_exceeded';
  const hasCostMeta = Boolean(
    period ||
      periodKey ||
      currentSpendUSD !== null ||
      budgetCapUSD !== null ||
      thresholdPct !== null
  );
  const costBudget =
    isCostEvent || hasCostMeta
      ? {
          period,
          periodKey,
          currentSpendUSD,
          budgetCapUSD,
          thresholdPct,
          utilizationPct: computedUtil
        }
      : null;

  return {
    event,
    fromAccount: eventInput.fromAccount ? maskEmailStrict(eventInput.fromAccount) : null,
    toAccount: eventInput.toAccount ? maskEmailStrict(eventInput.toAccount) : null,
    poolLabel,
    remainingPct,
    resetAtIso,
    reason,
    ...(costBudget ? { costBudget } : {}),
    timestampIso: new Date(nowMs).toISOString(),
    appVersion: String(eventInput.appVersion || PROJECT_VERSION || '1.0.60')
  };
}

function formatUsdForSummary(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '--';
  return `$${val.toFixed(2)}`;
}

function formatHumanSummary(safeData) {
  const ev = safeData.event;
  const poolPart = safeData.poolLabel
    ? `${safeData.poolLabel}${safeData.remainingPct !== null ? ` (${safeData.remainingPct}%)` : ''}`
    : safeData.remainingPct !== null
      ? `${safeData.remainingPct}%`
      : '';
  const resetPart = safeData.resetAtIso ? ` · 重置: ${safeData.resetAtIso}` : '';

  if (ev === 'switch_succeeded') {
    const title = '[Antigravity] 自动切号已完成';
    const parts = [
      `账号: ${safeData.fromAccount || '--'} -> ${safeData.toAccount || '--'}`,
      poolPart ? `触发池: ${poolPart}` : '',
      safeData.reason ? `状态: ${safeData.reason}` : ''
    ].filter(Boolean);
    return { title, text: `${parts.join(' · ')}${resetPart}.` };
  }
  if (ev === 'switch_failed') {
    const title = '[Antigravity] 自动切号失败';
    const parts = [
      `当前账号: ${safeData.fromAccount || '--'}`,
      safeData.toAccount ? `目标账号: ${safeData.toAccount}` : '',
      poolPart ? `触发池: ${poolPart}` : '',
      safeData.reason ? `原因: ${safeData.reason}` : ''
    ].filter(Boolean);
    return { title, text: `${parts.join(' · ')}${resetPart}.` };
  }
  if (ev === 'quota_low') {
    const title = '[Antigravity] 账号低额度预警';
    const parts = [
      `账号: ${safeData.fromAccount || '--'}`,
      poolPart ? `监控池: ${poolPart}` : '',
      safeData.reason ? `说明: ${safeData.reason}` : ''
    ].filter(Boolean);
    return { title, text: `${parts.join(' · ')}${resetPart}.` };
  }
  if (ev === 'cost_budget_warning' || ev === 'cost_budget_exceeded') {
    const cb = safeData.costBudget || {};
    const periodLabel = cb.period === 'daily' ? '每日' : cb.period === 'monthly' ? '每月' : '周期';
    const title =
      ev === 'cost_budget_exceeded'
        ? `[Antigravity] ${periodLabel}费用已达上限`
        : `[Antigravity] ${periodLabel}费用预算预警`;
    const periodPart = cb.periodKey ? `${periodLabel} (${cb.periodKey})` : periodLabel;
    const spendPart =
      cb.currentSpendUSD !== null && cb.budgetCapUSD !== null
        ? `当前花费: ${formatUsdForSummary(cb.currentSpendUSD)} / ${formatUsdForSummary(cb.budgetCapUSD)}`
        : cb.currentSpendUSD !== null
          ? `当前花费: ${formatUsdForSummary(cb.currentSpendUSD)}`
          : '';
    const utilPart = cb.utilizationPct !== null ? `占比: ${cb.utilizationPct}%` : '';
    const threshPart = cb.thresholdPct !== null ? `阈值: ${cb.thresholdPct}%` : '';
    const parts = [
      `周期: ${periodPart}`,
      spendPart,
      utilPart,
      threshPart,
      safeData.reason ? `说明: ${safeData.reason}` : ''
    ].filter(Boolean);
    return { title, text: `${parts.join(' · ')}.` };
  }
  return {
    title: '[Antigravity] Webhook 连通性测试',
    text: `测试通知已送达 · 版本 v${safeData.appVersion} · 时间 ${safeData.timestampIso}.`
  };
}

function formatProviderRequest(providerRaw, targetUrl, safeData, telegramChatId = '') {
  const provider = VALID_PROVIDER_SET.has(providerRaw) ? providerRaw : 'generic';
  const { title, text } = formatHumanSummary(safeData);
  const combinedText = `${title}\n${text}`;
  let bodyObj;

  if (provider === 'bark') {
    bodyObj = {
      title,
      body: text,
      group: 'Antigravity',
      category: safeData.event
    };
  } else if (provider === 'telegram') {
    let chatId = String(telegramChatId || '').trim();
    try {
      const u = new URL(targetUrl);
      if (!chatId && u.searchParams.get('chat_id')) {
        chatId = String(u.searchParams.get('chat_id')).trim();
      }
    } catch {}
    bodyObj = {
      ...(chatId ? { chat_id: chatId } : {}),
      text: combinedText,
      disable_web_page_preview: true
    };
  } else if (provider === 'feishu') {
    bodyObj = {
      msg_type: 'text',
      content: { text: combinedText }
    };
  } else if (provider === 'wecom') {
    bodyObj = {
      msgtype: 'text',
      text: { content: combinedText }
    };
  } else if (provider === 'discord') {
    bodyObj = {
      content: `**${title}**\n${text}`
    };
  } else if (provider === 'slack') {
    const safeTitle = scrubSensitiveText(title, 150);
    const safeText = scrubSensitiveText(text, 2800);
    bodyObj = {
      text: `*${safeTitle}*\n${safeText}`,
      blocks: [
        {
          type: 'header',
          text: {
            type: 'plain_text',
            text: safeTitle,
            emoji: false
          }
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: safeText
          }
        }
      ]
    };
  } else {
    bodyObj = {
      ...safeData,
      title,
      message: text
    };
  }

  let rawBody = JSON.stringify(bodyObj);
  rawBody = rawBody
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]')
    .replace(/\b1\/\/[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]')
    .replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      (m) => maskEmailStrict(m) || '[REDACTED_EMAIL]'
    );

  return {
    provider,
    url: targetUrl,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': `AntigravityContextViewer/${safeData.appVersion}`
    },
    body: rawBody,
    bodyObject: JSON.parse(rawBody)
  };
}

function buildQuotaLowWindowKey(accountEmail, poolKey) {
  const normAcc = String(accountEmail || 'unknown')
    .trim()
    .toLowerCase();
  const normPool = String(poolKey || 'default')
    .trim()
    .toLowerCase();
  return `win:${normAcc}|${normPool}`;
}

function isQuotaLowNotificationAllowed({
  accountEmail,
  poolKey,
  resetAtIso,
  nowMs = Date.now(),
  cooldownMs = QUOTA_LOW_MIN_COOLDOWN_MS
}) {
  const safeNowMs = parsePositiveMsOrNull(nowMs) ?? Date.now();
  const normAcc = String(accountEmail || 'unknown')
    .trim()
    .toLowerCase();
  const normPool = String(poolKey || 'default')
    .trim()
    .toLowerCase();
  const normReset = String(resetAtIso || '').trim();

  const winKey = `win:${normAcc}|${normPool}`;
  const winExp = Number(quotaLowCooldownMap.get(winKey) || 0);
  if (winExp > safeNowMs) {
    return false;
  }

  if (normReset) {
    const parsedResetMs = Date.parse(normReset);
    const hasParsedReset = Number.isFinite(parsedResetMs) && parsedResetMs > 0;
    const cycleKey = `reset:${normAcc}|${normPool}|${normReset}`;
    const prevCycleExp = Number(quotaLowCooldownMap.get(cycleKey) || 0);
    if (prevCycleExp > safeNowMs) {
      return false;
    }
    if (hasParsedReset) {
      const lastResetKey = `lastReset:${normAcc}|${normPool}`;
      const prevMeta = quotaLowCooldownMap.get(lastResetKey);
      if (
        prevMeta &&
        typeof prevMeta === 'object' &&
        Number(prevMeta.expMs) > safeNowMs &&
        Math.abs(parsedResetMs - Number(prevMeta.resetMs)) <= QUOTA_LOW_RESET_JITTER_TOLERANCE_MS
      ) {
        return false;
      }
    }
  }

  return true;
}

function commitQuotaLowNotification({
  accountEmail,
  poolKey,
  resetAtIso,
  nowMs = Date.now(),
  cooldownMs = QUOTA_LOW_MIN_COOLDOWN_MS
}) {
  const safeNowMs = parsePositiveMsOrNull(nowMs) ?? Date.now();
  const rawCd = parseFiniteNumOrNull(cooldownMs);
  const safeCooldownMs = rawCd !== null && rawCd >= 0 ? rawCd : QUOTA_LOW_MIN_COOLDOWN_MS;
  const normAcc = String(accountEmail || 'unknown')
    .trim()
    .toLowerCase();
  const normPool = String(poolKey || 'default')
    .trim()
    .toLowerCase();
  const normReset = String(resetAtIso || '').trim();

  if (quotaLowCooldownMap.size > MAX_QUOTA_LOW_COOLDOWN_ENTRIES) {
    for (const [k, entry] of quotaLowCooldownMap.entries()) {
      const expMs = typeof entry === 'number' ? entry : Number(entry?.expMs || 0);
      if (expMs <= safeNowMs) quotaLowCooldownMap.delete(k);
    }
    while (quotaLowCooldownMap.size > MAX_QUOTA_LOW_COOLDOWN_ENTRIES) {
      const oldestKey = quotaLowCooldownMap.keys().next().value;
      if (oldestKey === undefined) break;
      quotaLowCooldownMap.delete(oldestKey);
    }
  }

  const winKey = `win:${normAcc}|${normPool}`;
  if (normReset) {
    const parsedResetMs = Date.parse(normReset);
    const hasParsedReset = Number.isFinite(parsedResetMs) && parsedResetMs > 0;
    const cycleExp =
      hasParsedReset && parsedResetMs > safeNowMs ? parsedResetMs : safeNowMs + safeCooldownMs;
    const cycleKey = `reset:${normAcc}|${normPool}|${normReset}`;
    if (hasParsedReset) {
      const lastResetKey = `lastReset:${normAcc}|${normPool}`;
      quotaLowCooldownMap.set(lastResetKey, { resetMs: parsedResetMs, expMs: cycleExp });
    }
    quotaLowCooldownMap.set(cycleKey, cycleExp);
  }

  quotaLowCooldownMap.set(winKey, safeNowMs + safeCooldownMs);
}

function shouldAllowQuotaLowNotification(params) {
  if (!isQuotaLowNotificationAllowed(params)) {
    return false;
  }
  if (params?.commit !== false) {
    commitQuotaLowNotification(params);
  }
  return true;
}

function hashShortSha256(value) {
  const raw = String(value || '');
  if (!raw) return '';
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

function hashWebhookAccountKey(rawAccount) {
  const normalized = String(rawAccount || '')
    .trim()
    .toLowerCase();
  if (!normalized) return '';
  return `acct:${hashShortSha256(normalized)}`;
}

function normalizeWebhookBudgetPeriod(rawPeriod) {
  if (typeof rawPeriod !== 'string') return '';
  const normalized = rawPeriod.trim().toLowerCase();
  return VALID_COST_PERIODS.has(normalized) ? normalized : '';
}

function normalizeWebhookBudgetPeriodKey(rawPeriodKey) {
  if (typeof rawPeriodKey !== 'string') return '';
  const trimmed = rawPeriodKey.trim();
  if (!trimmed) return '';
  return scrubSensitiveText(trimmed, 32).toLowerCase();
}

function buildWebhookAlertDedupeKey({
  provider,
  urlObj,
  event,
  alertKey,
  dedupeKey,
  fromAccount,
  toAccount,
  poolKey,
  poolLabel,
  reason,
  costBudget,
  budgetPeriod,
  budgetPeriodKey,
  period,
  periodKey,
  telegramChatId
} = {}) {
  const explicit = String(alertKey || dedupeKey || '').trim();
  if (explicit) return `custom:${explicit.toLowerCase()}`;
  const rawCostObj =
    costBudget && typeof costBudget === 'object' && !Array.isArray(costBudget) ? costBudget : null;
  const normalizedBudgetPeriod = normalizeWebhookBudgetPeriod(
    budgetPeriod !== undefined
      ? budgetPeriod
      : rawCostObj?.period !== undefined
        ? rawCostObj.period
        : period
  );
  const normalizedBudgetPeriodKey = normalizeWebhookBudgetPeriodKey(
    budgetPeriodKey !== undefined
      ? budgetPeriodKey
      : rawCostObj?.periodKey !== undefined
        ? rawCostObj.periodKey
        : periodKey
  );
  const baseTarget = urlObj ? `${urlObj.origin}${urlObj.pathname}`.toLowerCase() : '';
  const searchHash = urlObj && urlObj.search ? hashShortSha256(urlObj.search) : '';
  let effectiveChatId = String(telegramChatId || '').trim();
  if (!effectiveChatId && urlObj && urlObj.searchParams) {
    const queryChatId = urlObj.searchParams.get('chat_id');
    if (queryChatId) effectiveChatId = String(queryChatId).trim();
  }
  const chatHash = effectiveChatId ? hashShortSha256(effectiveChatId) : '';
  const targetParts = [baseTarget];
  if (searchHash) targetParts.push(`q:${searchHash}`);
  if (chatHash) targetParts.push(`chat:${chatHash}`);
  const targetId = targetParts.join('#');
  return [
    String(provider || 'generic')
      .trim()
      .toLowerCase(),
    String(event || '')
      .trim()
      .toLowerCase(),
    String(fromAccount || '')
      .trim()
      .toLowerCase(),
    String(toAccount || '')
      .trim()
      .toLowerCase(),
    String(poolKey || poolLabel || '')
      .trim()
      .toLowerCase(),
    String(reason || '')
      .trim()
      .toLowerCase(),
    normalizedBudgetPeriod,
    normalizedBudgetPeriodKey,
    targetId
  ].join('|');
}

function isAlertDispatchAllowed({
  alertKey,
  nowMs = Date.now(),
  dedupeWindowMs = DEFAULT_ALERT_DEDUPE_WINDOW_MS
}) {
  const safeNowMs = parsePositiveMsOrNull(nowMs) ?? Date.now();
  const rawWin = parseFiniteNumOrNull(dedupeWindowMs);
  const safeWinMs = rawWin !== null ? rawWin : DEFAULT_ALERT_DEDUPE_WINDOW_MS;
  if (safeWinMs <= 0) return true;
  const key = String(alertKey || '').trim();
  if (!key) return true;
  const prevExp = Number(alertDedupeMap.get(key) || 0);
  return prevExp <= safeNowMs;
}

function commitAlertDispatch({
  alertKey,
  nowMs = Date.now(),
  dedupeWindowMs = DEFAULT_ALERT_DEDUPE_WINDOW_MS
}) {
  const safeNowMs = parsePositiveMsOrNull(nowMs) ?? Date.now();
  const rawWin = parseFiniteNumOrNull(dedupeWindowMs);
  const safeWinMs = rawWin !== null ? rawWin : DEFAULT_ALERT_DEDUPE_WINDOW_MS;
  if (safeWinMs <= 0) return;
  const key = String(alertKey || '').trim();
  if (!key) return;

  if (alertDedupeMap.size > MAX_ALERT_DEDUPE_ENTRIES) {
    for (const [k, expMs] of alertDedupeMap.entries()) {
      if (Number(expMs) <= safeNowMs) alertDedupeMap.delete(k);
    }
    while (alertDedupeMap.size > MAX_ALERT_DEDUPE_ENTRIES) {
      const oldestKey = alertDedupeMap.keys().next().value;
      if (oldestKey === undefined) break;
      alertDedupeMap.delete(oldestKey);
    }
  }

  alertDedupeMap.set(key, safeNowMs + safeWinMs);
}

function shouldAllowAlertDispatch(params) {
  if (!isAlertDispatchAllowed(params)) {
    return false;
  }
  if (params?.commit !== false) {
    commitAlertDispatch(params);
  }
  return true;
}

async function precheckWebhookDnsSsrf(
  cleanHost,
  isLoopback,
  lookupFn,
  timeoutMs,
  useTunnel = true
) {
  const res = await precheckOutboundDnsSsrf(cleanHost, isLoopback, {
    lookupFn,
    timeoutMs,
    maxTimeoutMs: 2000,
    strictIpv4Loopback: true,
    failClosedOnLookupError: Boolean(useTunnel)
  });
  if (res.ok) return { ok: true };
  if (res.reason === 'timeout') {
    return {
      ok: false,
      code: 'webhook_dns_lookup_failed',
      error: 'Webhook DNS precheck timed out before proxy tunnel'
    };
  }
  if (res.reason === 'lookup_failed') {
    return {
      ok: false,
      code: 'webhook_dns_lookup_failed',
      error: 'Webhook DNS lookup failed before proxy tunnel'
    };
  }
  if (res.reason === 'no_addresses') {
    return {
      ok: false,
      code: 'webhook_dns_lookup_failed',
      error: 'Webhook DNS lookup returned no addresses before proxy tunnel'
    };
  }
  return {
    ok: false,
    code: res.code || 'ssrf_blocked_ip',
    error: res.error || 'SSRF target IP blocked'
  };
}

function postSingleHttpJson(urlObj, isLoopback, headers, bodyStr, timeoutMs = 5000, options = {}) {
  return postOutboundJson(urlObj, isLoopback, headers, bodyStr, timeoutMs, {
    ...options,
    strictIpv4Loopback: true,
    formatTimeoutLabel: (ms) => (ms === 5000 ? '5s' : `${ms}ms`),
    dnsPrecheckErrorCode: 'webhook_dns_lookup_failed',
    dnsPrecheckLabel: 'Webhook',
    maxBodyCaptureBytes: 2048,
    gunzipResponse: false,
    parsePartialSuccess: null,
    isRetryableStatus: (statusCode) => statusCode === 429 || statusCode >= 500,
    passProxyTlsOptions: true,
    tunnelFallbackPolicy: 'local_unreachable_only',
    setupErrorFallback: 'Network connection failed',
    scrubErrorText: scrubSensitiveText
  });
}

async function sendWebhookNotification(configRaw, eventInput = {}, options = {}) {
  const urlCheck = validateWebhookTargetUrl(configRaw?.url);
  if (!urlCheck.ok) {
    return { ok: false, skipped: false, code: urlCheck.code, error: urlCheck.error };
  }

  const provider =
    typeof configRaw?.provider === 'string' &&
    VALID_PROVIDER_SET.has(configRaw.provider.trim().toLowerCase())
      ? configRaw.provider.trim().toLowerCase()
      : 'generic';
  const events = sanitizeWebhookEvents(configRaw?.events);
  const rawFromAccountSource = eventInput.rawAccountKey || eventInput.fromAccount || '';
  const fromAccountFingerprint = rawFromAccountSource
    ? hashWebhookAccountKey(rawFromAccountSource)
    : '';
  const rawToAccountSource = eventInput.rawToAccountKey || eventInput.toAccount || '';
  const toAccountFingerprint = rawToAccountSource ? hashWebhookAccountKey(rawToAccountSource) : '';
  const safeData = buildSafeWebhookEventPayload(eventInput);
  const effectiveFromAccountKey = fromAccountFingerprint || safeData.fromAccount || '';
  const effectiveToAccountKey = toAccountFingerprint || safeData.toAccount || '';
  const explicitNowMs = parsePositiveMsOrNull(eventInput.nowMs);
  const checkNowMs = explicitNowMs ?? Date.now();

  let quotaLowCommitParams = null;
  let quotaLowLockKey = null;
  let dedupeCommitParams = null;
  let dedupeLockKey = null;

  if (safeData.event !== 'test_ping') {
    if (!configRaw?.enabled) {
      return { ok: true, skipped: true, reason: 'webhook_disabled' };
    }
    if (safeData.event === 'switch_succeeded' && !events.switchSucceeded) {
      return { ok: true, skipped: true, reason: 'event_disabled' };
    }
    if (safeData.event === 'switch_failed' && !events.switchFailed) {
      return { ok: true, skipped: true, reason: 'event_disabled' };
    }
    if (safeData.event === 'cost_budget_warning' && !events.costBudgetWarning) {
      return { ok: true, skipped: true, reason: 'event_disabled' };
    }
    if (safeData.event === 'cost_budget_exceeded' && !events.costBudgetExceeded) {
      return { ok: true, skipped: true, reason: 'event_disabled' };
    }
    if (safeData.event === 'quota_low') {
      if (!events.quotaLow) {
        return { ok: true, skipped: true, reason: 'event_disabled' };
      }
      const rawCooldownMs = parseFiniteNumOrNull(options.cooldownMs);
      const qAccount = effectiveFromAccountKey;
      const qPool = eventInput.poolKey || safeData.poolLabel;
      const qParams = {
        accountEmail: qAccount,
        poolKey: qPool,
        resetAtIso: safeData.resetAtIso,
        nowMs: checkNowMs,
        ...(rawCooldownMs !== null && rawCooldownMs >= 0 ? { cooldownMs: rawCooldownMs } : {})
      };
      const qLockKey = buildQuotaLowWindowKey(qAccount, qPool);
      if (quotaLowInFlightSet.has(qLockKey) || !isQuotaLowNotificationAllowed(qParams)) {
        return { ok: true, skipped: true, reason: 'quota_low_cooldown' };
      }
      quotaLowCommitParams = qParams;
      quotaLowLockKey = qLockKey;
    }

    const rawDedupeMs = parseFiniteNumOrNull(options.dedupeWindowMs);
    const effectiveDedupeWinMs =
      rawDedupeMs !== null ? rawDedupeMs : DEFAULT_ALERT_DEDUPE_WINDOW_MS;
    const dedupeKey = buildWebhookAlertDedupeKey({
      provider,
      urlObj: urlCheck.parsed,
      event: safeData.event,
      alertKey: options.alertKey || eventInput.alertKey,
      dedupeKey: options.dedupeKey || eventInput.dedupeKey,
      fromAccount: effectiveFromAccountKey,
      toAccount: effectiveToAccountKey,
      poolKey: eventInput.poolKey,
      poolLabel: safeData.poolLabel,
      reason: safeData.reason,
      costBudget: safeData.costBudget,
      budgetPeriod: safeData.costBudget?.period ?? eventInput.budgetPeriod,
      budgetPeriodKey: safeData.costBudget?.periodKey ?? eventInput.budgetPeriodKey,
      telegramChatId: configRaw?.telegramChatId || ''
    });
    const dParams = {
      alertKey: dedupeKey,
      nowMs: checkNowMs,
      ...(rawDedupeMs !== null && rawDedupeMs >= 0 ? { dedupeWindowMs: rawDedupeMs } : {})
    };
    if (effectiveDedupeWinMs > 0 && dedupeKey) {
      if (alertDedupeInFlightSet.has(dedupeKey) || !isAlertDispatchAllowed(dParams)) {
        return { ok: true, skipped: true, reason: 'alert_deduped' };
      }
      dedupeCommitParams = dParams;
      dedupeLockKey = dedupeKey;
    }
  }

  const formatted = formatProviderRequest(
    provider,
    urlCheck.url,
    safeData,
    configRaw?.telegramChatId || ''
  );
  const rawTimeoutMs = parseFiniteNumOrNull(options.timeoutMs);
  const timeoutMs =
    rawTimeoutMs !== null && rawTimeoutMs > 0 ? Math.min(10000, rawTimeoutMs) : 5000;
  const rawRetryDelayMs = parseFiniteNumOrNull(options.retryDelayMs);
  const retryDelayMs = rawRetryDelayMs !== null && rawRetryDelayMs >= 0 ? rawRetryDelayMs : 1500;
  const maxRetries = Number.isInteger(options.maxRetries)
    ? Math.max(0, Math.min(1, options.maxRetries))
    : 1;

  if (quotaLowLockKey) quotaLowInFlightSet.add(quotaLowLockKey);
  if (dedupeLockKey) alertDedupeInFlightSet.add(dedupeLockKey);

  try {
    let lastRes = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      lastRes = await postSingleHttpJson(
        urlCheck.parsed,
        urlCheck.isLoopback,
        formatted.headers,
        formatted.body,
        timeoutMs,
        options
      );
      if (lastRes.ok || !lastRes.retryable || attempt >= maxRetries) {
        if (lastRes.ok) {
          const commitNowMs = explicitNowMs ?? Date.now();
          if (quotaLowCommitParams) {
            commitQuotaLowNotification({ ...quotaLowCommitParams, nowMs: commitNowMs });
          }
          if (dedupeCommitParams) {
            commitAlertDispatch({ ...dedupeCommitParams, nowMs: commitNowMs });
          }
        }
        return {
          ok: lastRes.ok,
          skipped: false,
          code: lastRes.ok ? null : lastRes.code || 'network_error',
          provider,
          event: safeData.event,
          statusCode: lastRes.statusCode,
          durationMs: lastRes.durationMs,
          attempts: attempt + 1,
          error: lastRes.error || null
        };
      }
      if (retryDelayMs > 0) {
        await new Promise((r) => {
          const t = setTimeout(r, retryDelayMs);
          if (typeof t.unref === 'function') t.unref();
        });
      }
    }
    return {
      ok: false,
      skipped: false,
      code: lastRes?.code || 'network_error',
      provider,
      event: safeData.event,
      statusCode: lastRes?.statusCode || 0,
      durationMs: lastRes?.durationMs || 0,
      attempts: maxRetries + 1,
      error: lastRes?.error || 'Network connection failed'
    };
  } finally {
    if (quotaLowLockKey) quotaLowInFlightSet.delete(quotaLowLockKey);
    if (dedupeLockKey) alertDedupeInFlightSet.delete(dedupeLockKey);
  }
}

module.exports = {
  WEBHOOK_PROVIDERS,
  DEFAULT_COST_BUDGET_CONFIG,
  DEFAULT_WEBHOOK_CONFIG,
  WEBHOOK_MASK_MARKER,
  QUOTA_LOW_MIN_COOLDOWN_MS,
  DEFAULT_ALERT_DEDUPE_WINDOW_MS,
  maskEmailStrict,
  scrubSensitiveText,
  isBlockedTargetIpAddress,
  validateWebhookTargetUrl,
  maskWebhookUrl,
  isMaskedWebhookUrl,
  sanitizeCostBudgetConfig,
  sanitizeStoredWebhookConfig,
  toPublicWebhookConfig,
  mergeWebhookConfigWithExisting,
  buildSafeWebhookEventPayload,
  formatHumanSummary,
  formatProviderRequest,
  shouldAllowQuotaLowNotification,
  hashWebhookAccountKey,
  buildWebhookAlertDedupeKey,
  precheckWebhookDnsSsrf,
  shouldAllowAlertDispatch,
  resetWebhookCooldownForTest,
  sendWebhookNotification
};
