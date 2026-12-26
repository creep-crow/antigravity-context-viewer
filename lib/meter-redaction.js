'use strict';

const REDACTED_PREFIX = '[REDACTED_';
const FULLY_REDACTED_RE = /^\[REDACTED_[A-Z0-9_]+\]$/;

const NON_SECRET_TOKEN_KEY_RE =
  /^(?:(?:(?:input|output|prompt|completion|candidates?|cache(?:d)?(?:[-_]?(?:read|write|creation|create|hit|miss|content))?|total|max|min|used|remaining|context|thought|thoughts|thinking|reasoning|estimated|actual|billable|billed|avg|average|peak|delta|diff|window)[-_]?)+tokens?(?:[-_]?(?:count|limit|usage|budget|rate|speed|meter|viewer|ratio|pct|percent|stats|summary|delta|window))?|tokens?[-_]?(?:count|limit|usage|budget|rate|speed|meter|viewer|ratio|pct|percent|stats|summary|delta|window|per[-_]?(?:sec|second|min|minute|s))|(?:time[-_]?to[-_]?)?first[-_]?tokens?(?:[-_]?(?:latency|time|ms|sec|s))?|tokeniz(?:er|ers|ation|e)(?:[-_]?(?:name|model|type|id|version|config))?)$/i;

const EXPLICIT_SECRET_KEY_NAME_RE =
  /(?:api[-_]?key|apikey|secret|password|passwd|passphrase|cookie|set[-_]?cookie|credential|private[-_]?key|appsecret|bot_token|webhook_key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|oauth[-_]?token|gcli_access_token|agy_account)/i;

const SECRET_KEY_NAME_RE =
  /(?:token|api[-_]?key|apikey|secret|password|passwd|passphrase|cookie|credential|private[-_]?key|appsecret|bot_token|webhook_key|gcli_access_token|agy_account)/i;

const TRIVIAL_LITERAL_RE = /^(?:true|false|null|undefined|none|nil|nan|n\/a|yes|no)$/i;
const TRIVIAL_VALUE_RE = /^(?:true|false|null|undefined|none|nil|nan|n\/a|yes|no|\d+(?:\.\d+)?)$/i;

const TELEMETRY_METRIC_KEY_RE =
  /^(?:[a-z0-9_-]*tokens?[-_]?(?:latency|duration|time|elapsed|delay|rtt|pct|percent|percentage|ratio|rate|speed|ms|sec|secs)|(?:time[-_]?to[-_]?)?first[-_]?tokens?(?:[-_]?(?:latency|duration|time|ms|sec|secs))?)$/i;

const TELEMETRY_METRIC_VALUE_RE = /^\d+(?:\.\d+)?(?:[ \t]?(?:ms|s|us|µs|ns|sec|secs|%))$/i;

const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;

const UNCLOSED_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*$/g;

const OAUTH_YA29_RE = /\bya29\.[A-Za-z0-9._-]{8,}/g;
const OAUTH_REFRESH_RE = /\b1\/\/[A-Za-z0-9._-]{8,}/g;
const OAUTH_GOCSPX_RE = /\bGOCSPX-[A-Za-z0-9._-]{8,}/g;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g;

const API_KEY_RE =
  /\b(?:sk-(?:proj-|live-|test-|ant-[a-z0-9_-]+-)?[A-Za-z0-9_-]{10,}|pk_(?:live|test)_[A-Za-z0-9_-]{10,}|pk-[A-Za-z0-9_-]{12,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;

const AUTH_HEADER_RE = /\b(Bearer|Basic)([ \t]+)([A-Za-z0-9._~+/=-]{6,})/gi;

const COOKIE_HEADER_RE =
  /(?<![A-Za-z0-9_-])((?:set-)?cookie)([ \t]*:[ \t]*)(?!["'])([^\r\n]+)/gi;

const CLI_SECRET_FLAG_RE =
  /((?:^|[\s;|&(])--?(?:token|api[-_]?key|secret|password|passwd|auth|bearer|cookie|session[-_]?(?:token|secret|key|cookie)|credential|pat)(?:=|[ \t]+))("[^"\r\n]+"|'[^'\r\n]+'|[^\s;&|"'\r\n]+)/gi;

const QUERY_SECRET_RE =
  /([?&](?:key|token|secret|webhook_key|auth_token|sig|sign|signature|api_key|apikey|bot_token|appsecret|pass|password|access_token|refresh_token|id_token|client_secret|oauth_token|auth)=)([^&\s"'\r\n<>#]+)/gi;

const ENV_OR_KV_SECRET_RE =
  /(?<![A-Za-z0-9_-])(["']?)([A-Za-z_][A-Za-z0-9_-]*)\1([ \t]*[:=][ \t]*)("[^"\r\n]+"|'[^'\r\n]+'|\[REDACTED_[A-Z0-9_]+\]|[^\s,;'"&)}\]\r\n]+)/g;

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

function isFullyRedacted(value) {
  return typeof value === 'string' && FULLY_REDACTED_RE.test(value.trim());
}

function isExplicitSecretKeyName(keyName) {
  return (
    typeof keyName === 'string' &&
    EXPLICIT_SECRET_KEY_NAME_RE.test(keyName) &&
    !NON_SECRET_TOKEN_KEY_RE.test(keyName)
  );
}

function isSecretKeyName(keyName) {
  return (
    typeof keyName === 'string' &&
    SECRET_KEY_NAME_RE.test(keyName) &&
    !NON_SECRET_TOKEN_KEY_RE.test(keyName)
  );
}

function isExemptValueForKey(keyName, value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return true;
  if (isExplicitSecretKeyName(keyName)) {
    return TRIVIAL_LITERAL_RE.test(trimmed);
  }
  if (TRIVIAL_VALUE_RE.test(trimmed)) return true;
  return (
    typeof keyName === 'string' &&
    TELEMETRY_METRIC_KEY_RE.test(keyName) &&
    TELEMETRY_METRIC_VALUE_RE.test(trimmed)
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

    out = out.replace(UNCLOSED_PRIVATE_KEY_RE, () => {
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
      if (isFullyRedacted(token) || isAlreadyRedacted(token)) return full;
      recordRedaction(stats, 'authHeaders');
      return `${scheme}${space}[REDACTED_AUTH]`;
    });

    out = out.replace(COOKIE_HEADER_RE, (full, headerName, sep, rawHeaderVal) => {
      const trimmed = rawHeaderVal.trim();
      if (!trimmed || isFullyRedacted(trimmed) || TRIVIAL_LITERAL_RE.test(trimmed)) return full;
      recordRedaction(stats, 'envSecrets');
      return `${headerName}${sep}[REDACTED_SECRET]`;
    });

    out = out.replace(CLI_SECRET_FLAG_RE, (full, prefix, rawVal) => {
      const { quote, inner } = unwrapQuotes(rawVal);
      if (!inner || isFullyRedacted(inner) || TRIVIAL_LITERAL_RE.test(inner)) return full;
      recordRedaction(stats, 'cliFlags');
      return `${prefix}${quote}[REDACTED_SECRET]${quote}`;
    });

    out = out.replace(QUERY_SECRET_RE, (full, prefix, val) => {
      if (!val || isFullyRedacted(val) || TRIVIAL_LITERAL_RE.test(val)) return full;
      recordRedaction(stats, 'querySecrets');
      return `${prefix}[REDACTED_SECRET]`;
    });

    out = out.replace(ENV_OR_KV_SECRET_RE, (full, keyQuote, keyName, sep, rawVal) => {
      if (!isSecretKeyName(keyName)) return full;
      const { quote, inner } = unwrapQuotes(rawVal);
      if (!inner || isFullyRedacted(inner) || isExemptValueForKey(keyName, inner)) {
        return full;
      }
      if (!isExplicitSecretKeyName(keyName) && (inner.length < 4 || isAlreadyRedacted(inner))) {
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

function redactSecretBoundLeafValue(value, secretKey, options) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || isFullyRedacted(trimmed)) return value;
    if (isExemptValueForKey(secretKey, value)) {
      return redactText(value, options).text;
    }
    if (isExplicitSecretKeyName(secretKey)) {
      recordRedaction(options.stats, 'envSecrets');
      return '[REDACTED_SECRET]';
    }
    const redacted = redactText(value, options).text;
    if (isFullyRedacted(redacted)) {
      return redacted;
    }
    if (!isExemptValueForKey(secretKey, value)) {
      recordRedaction(options.stats, 'envSecrets');
      return '[REDACTED_SECRET]';
    }
    return redacted;
  }
  if (typeof value === 'number' && Number.isFinite(value) && isExplicitSecretKeyName(secretKey)) {
    recordRedaction(options.stats, 'envSecrets');
    return '[REDACTED_SECRET]';
  }
  return value;
}

function redactTranscriptValueInternal(value, options = {}, inheritedSecretKey = '') {
  const redactSecrets = options.redactSecrets !== false;
  const redactPiiAndPaths = options.redactPiiAndPaths === true;

  if (typeof value === 'string') {
    if (redactSecrets && inheritedSecretKey) {
      return redactSecretBoundLeafValue(value, inheritedSecretKey, options);
    }
    return redactText(value, options).text;
  }
  if (typeof value === 'number') {
    if (redactSecrets && inheritedSecretKey) {
      return redactSecretBoundLeafValue(value, inheritedSecretKey, options);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactTranscriptValueInternal(item, options, inheritedSecretKey));
  }
  if (value && typeof value === 'object') {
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
      const nextSecretKey =
        redactSecrets && isSecretKeyName(k)
          ? k
          : redactSecrets && inheritedSecretKey && !NON_SECRET_TOKEN_KEY_RE.test(k)
            ? inheritedSecretKey
            : '';
      out[outKey] = redactTranscriptValueInternal(v, options, nextSecretKey);
    }
    return out;
  }
  return value;
}

function redactTranscriptValue(value, options = {}) {
  return redactTranscriptValueInternal(value, options, '');
}

module.exports = {
  createRedactionStats,
  redactText,
  redactTranscriptValue
};
