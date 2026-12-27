'use strict';

const crypto = require('node:crypto');
const net = require('node:net');

const SLEEP_SYNC_BUF = new Int32Array(new SharedArrayBuffer(4));

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function loadMeterProxySafe() {
  try {
    return require('./meter-proxy');
  } catch {
    return null;
  }
}

function isTestRuntimeEnv(env = process.env) {
  const e = env || process.env || {};
  return Boolean(
    e.AG_METER_TEST_MODE === '1' ||
      e.NODE_ENV === 'test' ||
      e.NODE_TEST_CONTEXT ||
      (Array.isArray(process.execArgv) && process.execArgv.some((arg) => String(arg) === '--test'))
  );
}

function sleepSyncMs(ms, options = {}) {
  const numericMs = Number(ms);
  if (!Number.isFinite(numericMs) || numericMs <= 0) return;
  const waitMs = Math.max(1, Math.round(numericMs));
  try {
    Atomics.wait(SLEEP_SYNC_BUF, 0, 0, waitMs);
    return;
  } catch {}
  if (options && options.busyWaitFallback === true) {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {}
  }
}

function sleepSyncBrief(ms) {
  const delay = Math.max(1, Math.min(500, Math.floor(Number(ms) || 15)));
  sleepSyncMs(delay, { busyWaitFallback: true });
}

function parseIpv6Groups(host) {
  if (!host || host.includes('%') || !net.isIPv6(host)) return null;
  let working = host.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon >= 0 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const rawGroups = [...left, ...Array(missing).fill('0'), ...right];
  if (rawGroups.length !== 8) return null;
  const groups = [];
  for (const part of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function isLoopbackHost(hostname, options = {}) {
  if (typeof hostname !== 'string') return false;
  const raw = hostname.trim();
  if (!raw) return false;

  const opts = options && typeof options === 'object' ? options : {};
  const allowZeroAddress = opts.allowZeroAddress === true;
  const allowSubdomainLocalhost = opts.allowSubdomainLocalhost === true;
  const allowIpv4Range = opts.allowIpv4Range === true;
  const allowMappedIpv4 = opts.allowMappedIpv4 === true;
  const allowMappedZero = opts.allowMappedZero === true;
  const stripZoneId = opts.stripZoneId === true;
  const allowFullIpv6Loopback = opts.allowFullIpv6Loopback === true;

  let host = raw;
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (stripZoneId && host.includes(':')) {
    host = host.replace(/(?:%25|%)[0-9a-z._~-]+$/i, '');
  }
  const clean = host.toLowerCase();
  if (!clean) return false;

  if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1') {
    return true;
  }
  if (allowZeroAddress && clean === '0.0.0.0') {
    return true;
  }
  if (allowSubdomainLocalhost && clean.endsWith('.localhost')) {
    return true;
  }
  if (allowIpv4Range && /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean) && net.isIPv4(clean)) {
    return true;
  }
  if (allowFullIpv6Loopback && clean === '0:0:0:0:0:0:0:1') {
    return true;
  }
  if (clean.includes(':') && (allowFullIpv6Loopback || allowMappedIpv4 || allowMappedZero)) {
    const groups = parseIpv6Groups(clean);
    if (groups) {
      if (
        allowFullIpv6Loopback &&
        groups[0] === 0 &&
        groups[1] === 0 &&
        groups[2] === 0 &&
        groups[3] === 0 &&
        groups[4] === 0 &&
        groups[5] === 0 &&
        groups[6] === 0 &&
        groups[7] === 1
      ) {
        return true;
      }
      if (
        (allowMappedIpv4 || allowMappedZero) &&
        groups[0] === 0 &&
        groups[1] === 0 &&
        groups[2] === 0 &&
        groups[3] === 0 &&
        groups[4] === 0 &&
        groups[5] === 0xffff
      ) {
        const a = (groups[6] >> 8) & 0xff;
        if (allowMappedIpv4 && a === 127) {
          return true;
        }
        const b = groups[6] & 0xff;
        const c = (groups[7] >> 8) & 0xff;
        const d = groups[7] & 0xff;
        if (allowMappedZero && a === 0 && b === 0 && c === 0 && d === 0) {
          return true;
        }
      }
    }
  }
  return false;
}

const RECORD_CALLS_HEARTBEAT_STALE_MS = 120000;
const RECORD_CALLS_HEARTBEAT_COOLDOWN_MS = 60000;
const RECORD_CALLS_HEARTBEAT_TIMEOUT_MS = 1500;
const recordCallsHeartbeatByMgr = new WeakMap();

async function previewConfigBundleNonBlocking(rawBundle, options = {}) {
  const configSync = require('./meter-config-sync');
  if (typeof configSync.previewConfigBundleAsync === 'function') {
    return await configSync.previewConfigBundleAsync(rawBundle, options);
  }
  const passphrase = typeof options?.passphrase === 'string' ? options.passphrase : '';
  const lockedOrPlain = configSync.previewConfigBundle(rawBundle, { passphrase: '' });
  if (!lockedOrPlain || !lockedOrPlain.ok || !lockedOrPlain.requiresPassphrase || !passphrase) {
    return lockedOrPlain;
  }
  let envelopeObj = rawBundle;
  if (typeof rawBundle === 'string') {
    try {
      envelopeObj = JSON.parse(rawBundle.trim());
    } catch {
      return {
        ok: false,
        code: 'ERR_INVALID_BUNDLE',
        error: '备份包 JSON 解析失败，文件可能已损坏'
      };
    }
  }
  const dec = await configSync.decryptConfigBundleAsync(envelopeObj, passphrase);
  if (!dec || !dec.ok) {
    return dec || { ok: false, code: 'ERR_BAD_PASSPHRASE', error: '解密密码错误或密文校验失败' };
  }
  const plainPreview = configSync.previewConfigBundle(dec.bundle, { passphrase: '' });
  if (!plainPreview || !plainPreview.ok) {
    return plainPreview || { ok: false, code: 'ERR_INVALID_BUNDLE', error: '备份包预览失败' };
  }
  return {
    ...plainPreview,
    requiresPassphrase: false,
    meta: {
      ...(plainPreview.meta || {}),
      encrypted: true
    }
  };
}

async function resolveRecordCallsAttributionOptions(mgr, opts = {}) {
  if (!mgr || typeof mgr.getOverviewState !== 'function') return {};
  const staleMs = Number.isFinite(Number(opts.staleMs))
    ? Number(opts.staleMs)
    : RECORD_CALLS_HEARTBEAT_STALE_MS;
  const cooldownMs = Number.isFinite(Number(opts.cooldownMs))
    ? Number(opts.cooldownMs)
    : RECORD_CALLS_HEARTBEAT_COOLDOWN_MS;
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs))
    ? Number(opts.timeoutMs)
    : RECORD_CALLS_HEARTBEAT_TIMEOUT_MS;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;

  let ov = mgr.getOverviewState();
  let switchInFlight = Boolean(mgr.isSwitchInFlight?.() || ov?.switchInProgress);
  let activeEmail = !switchInFlight ? ov?.activeAccountEmail || null : null;
  let sessions = Array.isArray(ov?.accountSessions) ? ov.accountSessions : [];
  const findOpenSession = (list, email) =>
    email
      ? list
          .slice()
          .reverse()
          .find(
            (s) =>
              s &&
              String(s.email || '')
                .trim()
                .toLowerCase() === String(email).trim().toLowerCase() &&
              s.endAtMs == null
          )
      : null;
  let openSess = findOpenSession(sessions, activeEmail);

  const nowMs = Number(nowFn());
  const needsHeartbeat =
    !switchInFlight && (!openSess || nowMs - Number(openSess.lastVerifiedAtMs || 0) >= staleMs);
  const lastBeatAt = recordCallsHeartbeatByMgr.get(mgr) || 0;
  if (
    needsHeartbeat &&
    typeof mgr.detectCurrentActiveAccount === 'function' &&
    nowMs - lastBeatAt >= cooldownMs
  ) {
    recordCallsHeartbeatByMgr.set(mgr, nowMs);
    let timer = null;
    try {
      const detected = await Promise.race([
        Promise.resolve().then(() => mgr.detectCurrentActiveAccount()),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        })
      ]);
      if (detected && detected.switchInProgress) {
        switchInFlight = true;
        activeEmail = null;
        openSess = null;
      } else {
        const refreshedOv = mgr.getOverviewState({ bypassCache: true });
        const refreshedSwitch = Boolean(mgr.isSwitchInFlight?.() || refreshedOv?.switchInProgress);
        if (refreshedSwitch) {
          switchInFlight = true;
          activeEmail = null;
          openSess = null;
        } else if (refreshedOv) {
          ov = refreshedOv;
          if (refreshedOv.activeAccountEmail) {
            activeEmail = refreshedOv.activeAccountEmail;
          }
          if (
            Array.isArray(refreshedOv.accountSessions) &&
            refreshedOv.accountSessions.length > 0
          ) {
            sessions = refreshedOv.accountSessions;
          }
          openSess = findOpenSession(sessions, activeEmail);
        }
      }
    } catch {
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const safeNowMs = Number(nowFn());
  const sameActiveOpenSess = Boolean(
    !switchInFlight &&
      activeEmail &&
      openSess &&
      String(openSess.email || '')
        .trim()
        .toLowerCase() === String(activeEmail).trim().toLowerCase() &&
      openSess.endAtMs == null
  );
  const effectiveVerifiedAtMs = sameActiveOpenSess
    ? Math.max(Number(openSess.lastVerifiedAtMs || 0), safeNowMs)
    : Number(openSess?.lastVerifiedAtMs || 0) || safeNowMs;

  return {
    accountSessions: sessions,
    ...(!switchInFlight && activeEmail
      ? {
          confirmedAccountEmail: activeEmail,
          liveConfirmedAccount: {
            email: activeEmail,
            verifiedAtMs: effectiveVerifiedAtMs,
            sessionStartMs: openSess?.startAtMs || safeNowMs
          }
        }
      : {})
  };
}

module.exports = {
  sha256Buffer,
  yieldEventLoop,
  loadMeterProxySafe,
  isTestRuntimeEnv,
  sleepSyncMs,
  sleepSyncBrief,
  isLoopbackHost,
  previewConfigBundleNonBlocking,
  resolveRecordCallsAttributionOptions
};
