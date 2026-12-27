'use strict';

const REDACTED_PREFIX = '[REDACTED_';

const FULL_SECRET_PLACEHOLDER_RE = /^(?:(?:Bearer|Basic)[ \t]+)?\[REDACTED_[A-Z_]+\]$/i;

const NON_SECRET_TOKEN_KEY_RE =
  /^(?:(?:(?:input|output|prompt|completion|candidates?|cache(?:d)?(?:[-_]?(?:read|write|creation|create|hit|miss|content))?|total|max|min|used|remaining|context|thought|thoughts|thinking|reasoning|estimated|actual|billable|billed|avg|average|peak|delta|diff|window)[-_]?)+tokens?(?:[-_]?(?:count|limit|usage|budget|rate|speed|meter|viewer|ratio|pct|percent|stats|summary|delta|window))?|tokens?[-_]?(?:count|limit|usage|budget|rate|speed|meter|viewer|ratio|pct|percent|stats|summary|delta|window|per[-_]?(?:sec|second|min|minute|s))|(?:time[-_]?to[-_]?)?first[-_]?tokens?(?:[-_]?(?:latency|time|ms|sec|s))?|tokeniz(?:er|ers|ation|e)(?:[-_]?(?:name|model|type|id|version|config))?)$/i;

const SECRET_KEY_NAME_RE =
  /(?:token|api[-_]?key|secret|password|passwd|cookie|credential|private[-_]?key|appsecret|bot_token|webhook_key|gcli_access_token|agy_account)/i;

const TRIVIAL_VALUE_RE = /^(?:true|false|null|undefined|none|nil|nan|n\/a|yes|no|\d+(?:\.\d+)?)$/i;

const TELEMETRY_METRIC_KEY_RE =
  /^(?:[a-z0-9_-]*tokens?[-_]?(?:latency|duration|time|elapsed|delay|rtt|pct|percent|percentage|ratio|rate|speed|ms|sec|secs)|(?:time[-_]?to[-_]?)?first[-_]?tokens?(?:[-_]?(?:latency|duration|time|ms|sec|secs))?)$/i;

const TELEMETRY_METRIC_VALUE_RE = /^\d+(?:\.\d+)?(?:[ \t]?(?:ms|s|us|µs|ns|sec|secs|%))$/i;

const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;

const OAUTH_YA29_RE = /\bya29\.[A-Za-z0-9._-]{8,}/g;
const OAUTH_REFRESH_RE = /\b1\/\/[A-Za-z0-9._-]{8,}/g;
const OAUTH_GOCSPX_RE = /\bGOCSPX-[A-Za-z0-9._-]{8,}/g;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g;

const API_KEY_RE =
  /\b(?:sk-(?:proj-|live-|test-|ant-[a-z0-9_-]+-)?[A-Za-z0-9_-]{10,}|pk_(?:live|test)_[A-Za-z0-9_-]{10,}|pk-[A-Za-z0-9_-]{12,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;

const AUTH_HEADER_RE = /\b(Bearer|Basic)([ \t]+)([A-Za-z0-9._~+/=-]{6,})/gi;

const CLI_SECRET_FLAG_RE =
  /((?:^|[\s;|&(])--?(?:token|api[-_]?key|secret|password|passwd|auth|bearer|cookie|session[-_]?(?:token|secret|key|cookie)|credential|pat)(?:=|[ \t]+))("[^"\r\n]+"|'[^'\r\n]+'|[^\s;&|"'\r\n]+)/gi;

const QUERY_SECRET_RE =
  /([?&](?:key|token|secret|webhook_key|auth_token|sig|sign|signature|api_key|apikey|bot_token|appsecret|pass|password|access_token|refresh_token|id_token|client_secret|oauth_token|auth)=)([^&\s"'\r\n<>#]+)/gi;

const ENV_OR_KV_SECRET_RE =
  /(?<![A-Za-z0-9_-])(["']?)([A-Za-z_][A-Za-z0-9_-]*)\1([ \t]*[:=][ \t]*)("[^"\r\n]+"|'[^'\r\n]+'|[^\s,;'"&)}\]\r\n]+)/g;

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const WINDOWS_HOME_PATH_RE =
  /(?:file:\/\/\/)?[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[^\\/\s"'<>|`)\]]+(?:(?:\\{1,2}|\/)[^\s"'<>|`)\]]*)?/gi;

const POSIX_HOME_PATH_RE =
  /(^|[\s"'(=`[{(])((?:file:\/\/)?\/(?:Users|home|root)\/[^\s"'<>|`)\]]+)/g;

function createRedactionStats() {
  return {
    total: 0,
    categories: {
      privateKeys: 0,
      oauthTokens: 0,
      jwts: 0,
      apiKeys: 0,
      authHeaders: 0,
      cliFlags: 0,
      querySecrets: 0,
      envSecrets: 0,
      emails: 0,
      paths: 0
    }
  };
}

function recordRedaction(stats, category, count = 1) {
  if (!stats || typeof stats !== 'object' || count <= 0) return;
  stats.total = (Number(stats.total) || 0) + count;
  if (!stats.categories || typeof stats.categories !== 'object') {
    stats.categories = createRedactionStats().categories;
  }
  stats.categories[category] = (Number(stats.categories[category]) || 0) + count;
}

function mergeRedactionStats(target, source) {
  if (!target || typeof target !== 'object' || !source || typeof source !== 'object') return;
  const sourceCategories =
    source.categories && typeof source.categories === 'object' ? source.categories : null;
  if (!sourceCategories) return;
  for (const [category, count] of Object.entries(sourceCategories)) {
    const n = Number(count) || 0;
    if (n > 0) {
      recordRedaction(target, category, n);
    }
  }
}

function unwrapQuotes(rawValue) {
  if (rawValue.length >= 2) {
    const first = rawValue[0];
    const last = rawValue[rawValue.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return { quote: first, inner: rawValue.slice(1, -1) };
    }
  }
  return { quote: '', inner: rawValue };
}

function isAlreadyRedacted(value) {
  return typeof value === 'string' && value.includes(REDACTED_PREFIX);
}

function isSecretKeyName(keyName) {
  return (
    typeof keyName === 'string' &&
    SECRET_KEY_NAME_RE.test(keyName) &&
    !NON_SECRET_TOKEN_KEY_RE.test(keyName)
  );
}

function isExemptValueForKey(keyName, value) {
  if (TRIVIAL_VALUE_RE.test(value)) return true;
  return (
    typeof keyName === 'string' &&
    TELEMETRY_METRIC_KEY_RE.test(keyName) &&
    TELEMETRY_METRIC_VALUE_RE.test(value)
  );
}

function redactText(input, options = {}) {
  const stats =
    options && options.stats && typeof options.stats === 'object'
      ? options.stats
      : createRedactionStats();

  if (input === null || input === undefined) {
    return { text: '', stats };
  }

  const raw = String(input);
  if (!raw) {
    return { text: '', stats };
  }

  const redactSecrets = options.redactSecrets !== false;
  const redactPiiAndPaths = options.redactPiiAndPaths === true;

  if (!redactSecrets && !redactPiiAndPaths) {
    return { text: raw, stats };
  }

  let out = raw;

  if (redactSecrets) {
    out = out.replace(PRIVATE_KEY_RE, () => {
      recordRedaction(stats, 'privateKeys');
      return '[REDACTED_PRIVATE_KEY]';
    });

    out = out.replace(OAUTH_YA29_RE, () => {
      recordRedaction(stats, 'oauthTokens');
      return '[REDACTED_TOKEN]';
    });

    out = out.replace(OAUTH_REFRESH_RE, () => {
      recordRedaction(stats, 'oauthTokens');
      return '[REDACTED_TOKEN]';
    });

    out = out.replace(OAUTH_GOCSPX_RE, () => {
      recordRedaction(stats, 'oauthTokens');
      return '[REDACTED_SECRET]';
    });

    out = out.replace(JWT_RE, () => {
      recordRedaction(stats, 'jwts');
      return '[REDACTED_JWT]';
    });

    out = out.replace(API_KEY_RE, () => {
      recordRedaction(stats, 'apiKeys');
      return '[REDACTED_API_KEY]';
    });

    out = out.replace(AUTH_HEADER_RE, (full, scheme, space, token) => {
      if (isAlreadyRedacted(token)) return full;
      recordRedaction(stats, 'authHeaders');
      return `${scheme}${space}[REDACTED_AUTH]`;
    });

    out = out.replace(CLI_SECRET_FLAG_RE, (full, prefix, rawVal) => {
      const { quote, inner } = unwrapQuotes(rawVal);
      if (!inner || isAlreadyRedacted(inner) || TRIVIAL_VALUE_RE.test(inner)) return full;
      recordRedaction(stats, 'cliFlags');
      return `${prefix}${quote}[REDACTED_SECRET]${quote}`;
    });

    out = out.replace(QUERY_SECRET_RE, (full, prefix, val) => {
      if (!val || isAlreadyRedacted(val) || TRIVIAL_VALUE_RE.test(val)) return full;
      recordRedaction(stats, 'querySecrets');
      return `${prefix}[REDACTED_SECRET]`;
    });

    out = out.replace(ENV_OR_KV_SECRET_RE, (full, keyQuote, keyName, sep, rawVal) => {
      if (!isSecretKeyName(keyName)) return full;
      const { quote, inner } = unwrapQuotes(rawVal);
      if (
        !inner ||
        inner.length < 4 ||
        isAlreadyRedacted(inner) ||
        isExemptValueForKey(keyName, inner)
      ) {
        return full;
      }
      recordRedaction(stats, 'envSecrets');
      return `${keyQuote}${keyName}${keyQuote}${sep}${quote}[REDACTED_SECRET]${quote}`;
    });
  }

  if (redactPiiAndPaths) {
    out = out.replace(EMAIL_RE, (matched) => {
      if (isAlreadyRedacted(matched)) return matched;
      recordRedaction(stats, 'emails');
      return '[REDACTED_EMAIL]';
    });

    out = out.replace(WINDOWS_HOME_PATH_RE, (matched) => {
      if (isAlreadyRedacted(matched)) return matched;
      recordRedaction(stats, 'paths');
      return '[REDACTED_PATH]';
    });

    out = out.replace(POSIX_HOME_PATH_RE, (full, prefix, matchedPath) => {
      if (isAlreadyRedacted(matchedPath)) return full;
      recordRedaction(stats, 'paths');
      return `${prefix}[REDACTED_PATH]`;
    });
  }

  return { text: out, stats };
}

function redactTranscriptValue(value, options = {}) {
  if (typeof value === 'string') {
    return redactText(value, options).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactTranscriptValue(item, options));
  }
  if (value && typeof value === 'object') {
    const redactSecrets = options.redactSecrets !== false;
    const redactPiiAndPaths = options.redactPiiAndPaths === true;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const redactedKey = redactSecrets || redactPiiAndPaths ? redactText(k, options).text : k;
      let outKey = redactedKey;
      if (Object.hasOwn(out, outKey)) {
        let suffix = 2;
        while (Object.hasOwn(out, `${redactedKey}_${suffix}`)) {
          suffix += 1;
        }
        outKey = `${redactedKey}_${suffix}`;
      }
      if (redactSecrets && typeof v === 'string' && isSecretKeyName(k)) {
        if (v.length >= 4 && !isAlreadyRedacted(v) && !isExemptValueForKey(k, v)) {
          const secretPassStats = createRedactionStats();
          const secretOnlyRedacted = redactText(v, {
            redactSecrets: true,
            redactPiiAndPaths: false,
            stats: secretPassStats
          }).text;
          if (FULL_SECRET_PLACEHOLDER_RE.test(secretOnlyRedacted.trim())) {
            mergeRedactionStats(options.stats, secretPassStats);
            out[outKey] = secretOnlyRedacted;
            continue;
          }
          recordRedaction(options.stats, 'envSecrets');
          out[outKey] = '[REDACTED_SECRET]';
          continue;
        }
        out[outKey] = redactText(v, options).text;
        continue;
      }
      out[outKey] = redactTranscriptValue(v, options);
    }
    return out;
  }
  return value;
}

module.exports = {
  createRedactionStats,
  redactText,
  redactTranscriptValue
};
