'use strict';

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const dns = require('node:dns');
const net = require('node:net');
const tls = require('node:tls');
const { loadMeterProxySafe, isTestRuntimeEnv } = require('./runtime-utils');

function parseFiniteNumOrNull(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  if (typeof val === 'string' && !val.trim()) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function defaultScrubErrorText(rawText, maxLen = 120) {
  const s = String(rawText || '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function parseIpv6AddressBytes(ipStr) {
  if (net.isIP(ipStr) !== 6) return null;
  let normalized = ipStr.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Tail = normalized.slice(lastColon + 1);
    if (net.isIP(ipv4Tail) !== 4) return null;
    const octets = ipv4Tail.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) return null;
  let groups;
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill('0'), ...right];
  } else {
    groups = normalized.split(':');
    if (groups.length !== 8) return null;
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i];
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const val = parseInt(g, 16);
    bytes[i * 2] = (val >> 8) & 0xff;
    bytes[i * 2 + 1] = val & 0xff;
  }
  return bytes;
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

function isBlockedSsrfIpAddress(ipRaw, allowLoopback = false, options = {}) {
  const strictIpv4Loopback = options?.strictIpv4Loopback !== false;
  const raw = String(ipRaw || '').trim();
  if (!raw || raw.includes('%')) return true;
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1') {
    return !allowLoopback;
  }
  if (ip === '0.0.0.0' || ip === '::' || ip === '0:0:0:0:0:0:0:0') return true;

  if (net.isIP(ip) === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
      return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 100 && parts[1] === 100 && parts[2] === 100 && parts[3] === 200) return true;
    if (parts[0] === 127) {
      return strictIpv4Loopback ? !allowLoopback || ip !== '127.0.0.1' : !allowLoopback;
    }
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(ip) === 6) {
    const bytes = parseIpv6AddressBytes(ip);
    if (!bytes) return true;
    const isAllZeroPrefix12 = bytes.slice(0, 12).every((b) => b === 0);
    const isAllZeroPrefix10 = bytes.slice(0, 10).every((b) => b === 0);
    const isAllZeroPrefix8 = bytes.slice(0, 8).every((b) => b === 0);

    if (
      isAllZeroPrefix12 &&
      bytes[12] === 0 &&
      bytes[13] === 0 &&
      bytes[14] === 0 &&
      bytes[15] === 0
    ) {
      return true;
    }
    if (
      isAllZeroPrefix12 &&
      bytes[12] === 0 &&
      bytes[13] === 0 &&
      bytes[14] === 0 &&
      bytes[15] === 1
    ) {
      return !allowLoopback;
    }
    if (bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2) {
      return true;
    }
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) {
      return true;
    }
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) {
      return true;
    }
    if (bytes[0] === 0xff) {
      return true;
    }
    if (isAllZeroPrefix10 && bytes[10] === 0xff && bytes[11] === 0xff) {
      if (bytes[12] === 0) return true;
      const mappedIpv4 = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
      return isBlockedSsrfIpAddress(mappedIpv4, allowLoopback, options);
    }
    if (
      isAllZeroPrefix8 &&
      bytes[8] === 0xff &&
      bytes[9] === 0xff &&
      bytes[10] === 0 &&
      bytes[11] === 0
    ) {
      if (bytes[12] === 0) return true;
      const translatedIpv4 = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
      return isBlockedSsrfIpAddress(translatedIpv4, allowLoopback, options);
    }
    if (
      bytes[0] === 0x00 &&
      bytes[1] === 0x64 &&
      bytes[2] === 0xff &&
      bytes[3] === 0x9b &&
      bytes.slice(4, 12).every((b) => b === 0)
    ) {
      if (bytes[12] === 0) return true;
      const nat64Ipv4 = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
      return isBlockedSsrfIpAddress(nat64Ipv4, allowLoopback, options);
    }
    if (isAllZeroPrefix12) {
      const compatIpv4 = `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
      return isBlockedSsrfIpAddress(compatIpv4, allowLoopback, options);
    }
    return false;
  }

  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIP(tail) === 4) {
      return isBlockedSsrfIpAddress(tail, allowLoopback, options);
    }
    return true;
  }

  return false;
}

async function precheckOutboundDnsSsrf(cleanHost, isLoopback, options = {}) {
  const strictIpv4Loopback = options?.strictIpv4Loopback !== false;
  const failClosedOnLookupError = Boolean(options?.failClosedOnLookupError);
  const ipCheckOpts = { strictIpv4Loopback };

  if (isBlockedMetadataHostname(cleanHost)) {
    return {
      ok: false,
      reason: 'metadata_hostname',
      code: 'ssrf_blocked_ip',
      error: 'SSRF target IP blocked',
      addresses: []
    };
  }
  if (net.isIP(cleanHost) || String(cleanHost || '').includes('%')) {
    if (isBlockedSsrfIpAddress(cleanHost, isLoopback, ipCheckOpts)) {
      return {
        ok: false,
        reason: 'blocked_ip',
        code: 'ssrf_blocked_ip',
        error: 'SSRF target IP blocked',
        addresses: []
      };
    }
    return { ok: true, addresses: [cleanHost] };
  }

  const effectiveLookup =
    typeof options.lookupFn === 'function'
      ? options.lookupFn
      : typeof options.dnsLookup === 'function'
        ? options.dnsLookup
        : typeof options.lookup === 'function'
          ? options.lookup
          : dns.lookup;
  const maxTimeoutMs =
    Number.isFinite(options.maxTimeoutMs) && options.maxTimeoutMs > 0 ? options.maxTimeoutMs : 2000;
  const rawTimeout = Number(options.timeoutMs);
  const dnsTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(rawTimeout, maxTimeoutMs)
      : maxTimeoutMs;

  let timedOut = false;
  let lookupFailed = false;
  let lookupError = null;
  let records = null;
  try {
    records = await new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        timedOut = true;
        resolve(null);
      }, dnsTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      const finish = (err, val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val);
      };
      try {
        const maybePromise = effectiveLookup(
          cleanHost,
          { all: true, verbatim: true },
          (err, addresses) => {
            finish(err, addresses);
          }
        );
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(
            (val) => finish(null, val),
            (err) => finish(err)
          );
        }
      } catch (syncErr) {
        finish(syncErr);
      }
    });
  } catch (err) {
    lookupFailed = true;
    lookupError = err;
  }

  if (timedOut || lookupFailed) {
    return {
      ok: !failClosedOnLookupError,
      reason: timedOut ? 'timeout' : 'lookup_failed',
      timedOut,
      lookupFailed,
      lookupError,
      addresses: []
    };
  }

  const ipList = [];
  if (Array.isArray(records)) {
    for (const entry of records) {
      if (typeof entry === 'string' && entry.trim()) ipList.push(entry.trim());
      else if (entry && typeof entry.address === 'string' && entry.address.trim()) {
        ipList.push(entry.address.trim());
      }
    }
  } else if (typeof records === 'string' && records.trim()) {
    ipList.push(records.trim());
  } else if (records && typeof records.address === 'string' && records.address.trim()) {
    ipList.push(records.address.trim());
  }

  if (failClosedOnLookupError && ipList.length === 0) {
    return {
      ok: false,
      reason: 'no_addresses',
      addresses: []
    };
  }

  for (const addr of ipList) {
    if (isBlockedSsrfIpAddress(addr, isLoopback, ipCheckOpts)) {
      return {
        ok: false,
        reason: 'blocked_dns_ip',
        blockedAddress: addr,
        code: 'ssrf_blocked_ip',
        error: 'SSRF target IP blocked',
        addresses: ipList
      };
    }
  }
  return { ok: true, addresses: ipList };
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

async function resolveOutboundProxyRoute(cleanHost, isLoopback, deadlineMs, options = {}) {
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

function postOutboundJson(urlObj, isLoopback, headers, body, timeoutMs = 5000, options = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const deadlineMs = startedAt + timeoutMs;
    const isHttps = urlObj.protocol === 'https:';
    const mod = isHttps ? https : http;
    const cleanHost = urlObj.hostname.replace(/^\[|\]$/g, '');
    const targetPort = Number(urlObj.port) || (isHttps ? 443 : 80);
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
    const strictIpv4Loopback = options.strictIpv4Loopback !== false;
    const ipCheckOpts = { strictIpv4Loopback };
    const scrubErrorText =
      typeof options.scrubErrorText === 'function' ? options.scrubErrorText : defaultScrubErrorText;
    const formatTimeoutLabel =
      typeof options.formatTimeoutLabel === 'function'
        ? options.formatTimeoutLabel
        : (ms) => `${ms}ms`;
    const timeoutLabel = formatTimeoutLabel(timeoutMs);
    const dnsPrecheckErrorCode = options.dnsPrecheckErrorCode || 'outbound_dns_lookup_failed';
    const dnsPrecheckLabel = options.dnsPrecheckLabel || 'Outbound';
    const maxBodyCaptureBytes =
      Number.isFinite(options.maxBodyCaptureBytes) && options.maxBodyCaptureBytes > 0
        ? options.maxBodyCaptureBytes
        : 2048;
    const gunzipResponse = Boolean(options.gunzipResponse);
    const parsePartialSuccess =
      typeof options.parsePartialSuccess === 'function' ? options.parsePartialSuccess : null;
    const isRetryableStatus =
      typeof options.isRetryableStatus === 'function'
        ? options.isRetryableStatus
        : (statusCode) => statusCode === 429 || statusCode >= 500;
    const passProxyTlsOptions = Boolean(options.passProxyTlsOptions);
    const tunnelFallbackPolicy = options.tunnelFallbackPolicy || 'local_unreachable_only';
    const setupErrorFallback = options.setupErrorFallback || 'Network connection failed';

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
            if (isBlockedSsrfIpAddress(entry?.address, isLoopback, ipCheckOpts)) {
              const blockErr = new Error('SSRF DNS target IP blocked');
              blockErr.code = 'ESSRFBLOCKED';
              return callback(blockErr);
            }
          }
        } else if (isBlockedSsrfIpAddress(address, isLoopback, ipCheckOpts)) {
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
          code: dnsPrecheckErrorCode,
          statusCode: 0,
          retryable: false,
          error: `${dnsPrecheckLabel} DNS precheck timed out before proxy tunnel`
        });
        return;
      }
      finish({
        ok: false,
        code: 'timeout',
        statusCode: 0,
        retryable: true,
        error: `Request timed out (${timeoutLabel})`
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
              gunzipResponse &&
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
            const partialSuccess =
              is2xx && parsePartialSuccess ? parsePartialSuccess(bodyText) : null;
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
              retryable: !is2xx && Boolean(isRetryableStatus(statusCode)),
              error: hasRejections
                ? partialSuccess.warning
                : is2xx
                  ? null
                  : `HTTP ${statusCode}${snippet ? ` · ${scrubErrorText(snippet, 120)}` : ''}`,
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
              error: scrubErrorText(err?.message || 'Response stream failed', 120)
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
              : scrubErrorText(err?.message || 'Network connection failed', 120)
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
          error: scrubErrorText(err?.message || 'Network connection failed', 120)
        });
      }
    };

    (async () => {
      try {
        const route = await resolveOutboundProxyRoute(cleanHost, isLoopback, deadlineMs, options);
        if (settled) return;

        if (route.invalidProxyError && route.strict) {
          destroyHandles();
          finish({
            ok: false,
            code: 'network_error',
            statusCode: 0,
            retryable: false,
            error: scrubErrorText(route.invalidProxyError, 120)
          });
          return;
        }

        if (route.useTunnel && route.parsedProxy && route.proxyMod) {
          const precheckRemainMs = deadlineMs - Date.now();
          if (precheckRemainMs <= 0) {
            finish({
              ok: false,
              code: dnsPrecheckErrorCode,
              statusCode: 0,
              retryable: false,
              error: `${dnsPrecheckLabel} DNS precheck timed out before proxy tunnel`
            });
            return;
          }
          const customDnsTimeoutMs = parseFiniteNumOrNull(options.dnsTimeoutMs);
          const effectiveDnsTimeoutMs =
            customDnsTimeoutMs !== null && customDnsTimeoutMs > 0
              ? Math.min(precheckRemainMs, customDnsTimeoutMs)
              : precheckRemainMs;
          inTunnelDnsPrecheck = true;
          const dnsCheck = await precheckOutboundDnsSsrf(cleanHost, isLoopback, {
            lookupFn: activeDnsLookup,
            timeoutMs: effectiveDnsTimeoutMs,
            maxTimeoutMs: 2000,
            strictIpv4Loopback,
            failClosedOnLookupError: route.useTunnel
          });
          inTunnelDnsPrecheck = false;
          if (settled) return;
          if (!dnsCheck.ok) {
            destroyHandles();
            let dnsCode = dnsCheck.code || 'ssrf_blocked_ip';
            let dnsError = dnsCheck.error || 'SSRF target IP blocked';
            if (dnsCheck.reason === 'timeout') {
              dnsCode = dnsPrecheckErrorCode;
              dnsError = `${dnsPrecheckLabel} DNS precheck timed out before proxy tunnel`;
            } else if (dnsCheck.reason === 'lookup_failed') {
              dnsCode = dnsPrecheckErrorCode;
              dnsError = `${dnsPrecheckLabel} DNS lookup failed before proxy tunnel`;
            } else if (dnsCheck.reason === 'no_addresses') {
              dnsCode = dnsPrecheckErrorCode;
              dnsError = `${dnsPrecheckLabel} DNS lookup returned no addresses before proxy tunnel`;
            }
            finish({
              ok: false,
              code: dnsCode,
              statusCode: 0,
              retryable: false,
              error: dnsError
            });
            return;
          }

          const tunnelTimeoutMs = deadlineMs - Date.now();
          if (tunnelTimeoutMs <= 0) {
            failWithTimeout();
            return;
          }

          const parsedProxy = route.parsedProxy;
          const isSocks =
            parsedProxy.isSocks ||
            parsedProxy.scheme === 'socks5' ||
            parsedProxy.protocol === 'socks5:' ||
            parsedProxy.protocol === 'socks5h:';
          const openTunnelFn = isSocks
            ? route.proxyMod.openSocks5Tunnel
            : route.proxyMod.openHttpConnectTunnel;
          if (typeof openTunnelFn !== 'function') {
            dispatchHttpRequest(null);
            return;
          }

          let tunnelSocket = null;
          try {
            tunnelSocket =
              isSocks || !passProxyTlsOptions
                ? await openTunnelFn(parsedProxy, cleanHost, targetPort, tunnelTimeoutMs)
                : await openTunnelFn(parsedProxy, cleanHost, targetPort, tunnelTimeoutMs, {
                    ca: options.proxyCa || options.ca,
                    rejectUnauthorized: options.proxyRejectUnauthorized
                  });
          } catch (tunnelErr) {
            if (settled) return;
            if (tunnelFallbackPolicy === 'non_strict_direct') {
              if (route.strict) {
                destroyHandles();
                finish({
                  ok: false,
                  code: 'network_error',
                  statusCode: 0,
                  retryable: true,
                  error: scrubErrorText(tunnelErr?.message || 'Proxy tunnel failed', 120)
                });
                return;
              }
              dispatchHttpRequest(null);
              return;
            }

            const errMsg = String(tunnelErr?.message || '');
            const isTimeoutErr =
              /超时|timeout|ETIMEDOUT/i.test(errMsg) || tunnelErr?.code === 'ETIMEDOUT';
            if (isTimeoutErr) {
              failWithTimeout();
              return;
            }
            const isLocalProxyUnreachable =
              !route.strict &&
              options.allowDirectFallback !== false &&
              /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EADDRNOTAVAIL|连接失败|握手完成前意外关闭/i.test(
                errMsg
              );
            if (isLocalProxyUnreachable) {
              dispatchHttpRequest(null);
              return;
            }
            destroyHandles();
            finish({
              ok: false,
              code: 'network_error',
              statusCode: 0,
              retryable: true,
              error: scrubErrorText(errMsg || 'Proxy tunnel failed', 120)
            });
            return;
          }

          if (settled) {
            destroySocketSafe(tunnelSocket);
            return;
          }
          dispatchHttpRequest(tunnelSocket);
          return;
        }

        dispatchHttpRequest(null);
      } catch (err) {
        destroyHandles();
        finish({
          ok: false,
          code: 'network_error',
          statusCode: 0,
          retryable: true,
          error: scrubErrorText(err?.message || setupErrorFallback, 120)
        });
      }
    })();
  });
}

module.exports = {
  parseIpv6AddressBytes,
  isBlockedMetadataHostname,
  isBlockedSsrfIpAddress,
  precheckOutboundDnsSsrf,
  destroySocketSafe,
  resolveOutboundProxyRoute,
  postOutboundJson
};
