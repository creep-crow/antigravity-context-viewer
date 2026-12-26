#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  stableSerializeKey,
  createSingleFlightReadCache
} from './single-flight-cache.mjs';

const require = createRequire(import.meta.url);
const PANEL_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(PANEL_DIR, '..', '..');
const resolvePluginModule = (filename) => {
  const flatPath = join(PLUGIN_ROOT, filename);
  if (existsSync(flatPath)) return flatPath;
  const libPath = join(PLUGIN_ROOT, 'lib', filename);
  return existsSync(libPath) ? libPath : flatPath;
};
const { getStateDir, isIsolatedTestPath } = require(resolvePluginModule('asar-engine.js'));
const { PROJECT_VERSION, loadModulesConfig } = require(resolvePluginModule('modules-config.js'));

let cachedRemoteMcpModule = null;
function loadRemoteMcpModule() {
  if (cachedRemoteMcpModule) return cachedRemoteMcpModule;
  const modPath = resolvePluginModule('meter-mcp.js');
  if (!existsSync(modPath)) return null;
  cachedRemoteMcpModule = require(modPath);
  return cachedRemoteMcpModule;
}

const REMOTE_SETTINGS_CACHE_TTL_MS = 2000;
const MAX_REMOTE_SETTINGS_CACHE_ENTRIES = 32;
const remoteControlSettingsCache = new Map();

export function clearRemoteControlSettingsCache() {
  remoteControlSettingsCache.clear();
}

function isRunningInTestMode(env = process.env) {
  return String(env?.AG_METER_TEST_MODE || process.env.AG_METER_TEST_MODE || '').trim() === '1'
    || Boolean(env?.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT);
}

export function resolveRemoteSettingsStateDir(env = process.env, options = {}) {
  const optDir = typeof options?.stateDir === 'string' ? options.stateDir.trim() : '';
  if (optDir) return optDir;
  const envDir = typeof env?.AG_METER_STATE_DIR === 'string' ? env.AG_METER_STATE_DIR.trim() : '';
  if (envDir) return envDir;
  if (isRunningInTestMode(env)) return null;
  try {
    return getStateDir({ env });
  } catch {
    return null;
  }
}

function extractExplicitRemoteFlagsFromSettingsObj(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      hasMcpEnabled: false,
      remoteControlMcpEnabled: false,
      hasAllowSwitch: false,
      remoteControlAllowSwitch: false
    };
  }
  const uiPrefs = (raw.uiPreferences && typeof raw.uiPreferences === 'object' && !Array.isArray(raw.uiPreferences))
    ? raw.uiPreferences
    : {};
  const hasTopMcp = typeof raw.remoteControlMcpEnabled === 'boolean';
  const hasUiMcp = typeof uiPrefs.remoteControlMcpEnabled === 'boolean';
  const hasMcpEnabled = hasTopMcp || hasUiMcp;
  const remoteControlMcpEnabled = hasTopMcp
    ? raw.remoteControlMcpEnabled
    : (hasUiMcp ? uiPrefs.remoteControlMcpEnabled : false);
  const hasTopSwitch = typeof raw.remoteControlAllowSwitch === 'boolean';
  const hasUiSwitch = typeof uiPrefs.remoteControlAllowSwitch === 'boolean';
  const hasAllowSwitch = hasTopSwitch || hasUiSwitch;
  const remoteControlAllowSwitch = hasTopSwitch
    ? raw.remoteControlAllowSwitch
    : (hasUiSwitch ? uiPrefs.remoteControlAllowSwitch : false);
  return {
    hasMcpEnabled,
    remoteControlMcpEnabled,
    hasAllowSwitch,
    remoteControlAllowSwitch
  };
}

function normalizeCustomPlanTarget(rawPath) {
  const cleaned = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!cleaned) return '';
  return cleaned.toLowerCase().endsWith('.json') ? cleaned : join(cleaned, 'custom_plan_v1.json');
}

function resolveRemoteSettingsHomeDir(env = process.env, options = {}) {
  const optHome = typeof options?.homeDir === 'string' ? options.homeDir.trim() : '';
  if (optHome) return optHome;
  const envHome = (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim())
    || (typeof env?.HOME === 'string' && env.HOME.trim())
    || '';
  if (!isRunningInTestMode(env)) {
    if (envHome) return envHome;
    try {
      return homedir();
    } catch {
      return '';
    }
  }
  if (!envHome) return '';
  if (options?.allowHomeInTest === true) return envHome;
  if (env !== process.env) {
    try {
      if (resolve(envHome).toLowerCase() !== resolve(homedir()).toLowerCase()) {
        return envHome;
      }
    } catch {
      return envHome;
    }
  }
  return '';
}

function isCustomEnvHomeOverride(env = process.env, options = {}) {
  const optHome = typeof options?.homeDir === 'string' ? options.homeDir.trim() : '';
  if (optHome) return false;
  if (env === process.env) return false;
  const envHome = (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim())
    || (typeof env?.HOME === 'string' && env.HOME.trim())
    || '';
  if (!envHome) return false;
  try {
    return resolve(envHome).toLowerCase() !== resolve(homedir()).toLowerCase();
  } catch {
    return true;
  }
}

export function resolveRemoteSettingsCandidatePaths(env = process.env, options = {}) {
  const candidates = [];
  const seen = new Set();
  const pushCandidate = (filePath, source) => {
    const cleaned = typeof filePath === 'string' ? filePath.trim() : '';
    if (!cleaned) return;
    const normKey = resolve(cleaned).toLowerCase();
    if (seen.has(normKey)) return;
    seen.add(normKey);
    candidates.push({ filePath: cleaned, source });
  };
  const pushStateDirCandidates = (dirPath) => {
    const cleaned = typeof dirPath === 'string' ? dirPath.trim() : '';
    if (!cleaned) return;
    pushCandidate(join(cleaned, 'custom_plan_v1.json'), 'custom_plan_v1.json');
    pushCandidate(join(cleaned, 'settings.json'), 'settings.json');
  };

  const optAgDir = typeof options?.agDir === 'string' ? options.agDir.trim() : '';
  const envAgDir = typeof env?.AG_DIR === 'string' ? env.AG_DIR.trim() : '';
  const optStateDir = typeof options?.stateDir === 'string' ? options.stateDir.trim() : '';
  const envStateDir = typeof env?.AG_METER_STATE_DIR === 'string' ? env.AG_METER_STATE_DIR.trim() : '';
  const hasExplicitAgDir = Boolean(optAgDir || envAgDir);
  const resolvedHome = hasExplicitAgDir ? '' : resolveRemoteSettingsHomeDir(env, options);
  const homePlanPath = resolvedHome ? join(resolvedHome, '.gemini', 'antigravity', 'custom_plan_v1.json') : '';

  if (optAgDir) {
    pushCandidate(normalizeCustomPlanTarget(optAgDir), 'custom_plan_v1.json');
  } else if (envAgDir) {
    pushCandidate(normalizeCustomPlanTarget(envAgDir), 'custom_plan_v1.json');
  }

  if (optStateDir) {
    pushStateDirCandidates(optStateDir);
    if (homePlanPath) pushCandidate(homePlanPath, 'custom_plan_v1.json');
    return candidates;
  }

  if (envStateDir) {
    if (isCustomEnvHomeOverride(env, options)) {
      if (homePlanPath) pushCandidate(homePlanPath, 'custom_plan_v1.json');
      pushStateDirCandidates(envStateDir);
    } else {
      pushStateDirCandidates(envStateDir);
      if (homePlanPath) pushCandidate(homePlanPath, 'custom_plan_v1.json');
    }
    return candidates;
  }

  if (homePlanPath) {
    pushCandidate(homePlanPath, 'custom_plan_v1.json');
  }

  const stateDir = resolveRemoteSettingsStateDir(env, options);
  if (stateDir) {
    pushStateDirCandidates(stateDir);
  }
  return candidates;
}

export function readRemoteControlSettingsFlags(env = process.env, options = {}) {
  const candidates = resolveRemoteSettingsCandidatePaths(env, options);
  if (candidates.length === 0) {
    return { remoteControlMcpEnabled: false, remoteControlAllowSwitch: false, source: 'none' };
  }
  const cacheKey = candidates.map((item) => item.filePath).join('|');
  const nowFn = typeof options?.now === 'function' ? options.now : Date.now;
  const nowMs = Number(nowFn());
  const ttlMs = options?.settingsCacheTtlMs !== undefined
    ? Math.max(0, Number(options.settingsCacheTtlMs) || 0)
    : REMOTE_SETTINGS_CACHE_TTL_MS;
  const cached = remoteControlSettingsCache.get(cacheKey);

  const existingEntries = [];
  const sigParts = [];
  for (const candidate of candidates) {
    let st = null;
    try {
      st = statSync(candidate.filePath);
    } catch {
      st = null;
    }
    if (st && st.isFile()) {
      existingEntries.push({ candidate, stat: st });
      sigParts.push(`1:${st.mtimeMs}:${st.size}`);
    } else {
      sigParts.push('0:-1:-1');
    }
  }
  const fileStatesSig = sigParts.join('|');

  if (existingEntries.length === 0) {
    if (cached && cached.exists === false && cached.fileStatesSig === fileStatesSig && ttlMs > 0 && (nowMs - cached.checkedAtMs) < ttlMs) {
      return cached.value;
    }
    const emptyVal = { remoteControlMcpEnabled: false, remoteControlAllowSwitch: false, source: 'missing' };
    if (remoteControlSettingsCache.size >= MAX_REMOTE_SETTINGS_CACHE_ENTRIES) {
      const oldestKey = remoteControlSettingsCache.keys().next().value;
      if (oldestKey !== undefined) remoteControlSettingsCache.delete(oldestKey);
    }
    remoteControlSettingsCache.set(cacheKey, {
      fileStatesSig,
      exists: false,
      checkedAtMs: nowMs,
      value: emptyVal
    });
    return emptyVal;
  }

  if (
    cached
    && cached.exists === true
    && cached.fileStatesSig === fileStatesSig
    && ttlMs > 0
    && (nowMs - cached.checkedAtMs) < ttlMs
  ) {
    return cached.value;
  }

  let resolvedMcp = false;
  let resolvedSwitch = false;
  let remoteControlMcpEnabled = false;
  let remoteControlAllowSwitch = false;
  let matchedSource = '';

  for (const { candidate } of existingEntries) {
    try {
      const text = readFileSync(candidate.filePath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (!text) continue;
      const flags = extractExplicitRemoteFlagsFromSettingsObj(JSON.parse(text));
      if (!resolvedMcp && flags.hasMcpEnabled) {
        remoteControlMcpEnabled = flags.remoteControlMcpEnabled;
        resolvedMcp = true;
        if (!matchedSource) matchedSource = candidate.source;
      }
      if (!resolvedSwitch && flags.hasAllowSwitch) {
        remoteControlAllowSwitch = flags.remoteControlAllowSwitch;
        resolvedSwitch = true;
        if (!matchedSource) matchedSource = candidate.source;
      }
      if (resolvedMcp && resolvedSwitch) break;
    } catch { }
  }

  const nextVal = {
    remoteControlMcpEnabled,
    remoteControlAllowSwitch,
    source: matchedSource || existingEntries[0].candidate.source
  };
  if (remoteControlSettingsCache.size >= MAX_REMOTE_SETTINGS_CACHE_ENTRIES) {
    const oldestKey = remoteControlSettingsCache.keys().next().value;
    if (oldestKey !== undefined) remoteControlSettingsCache.delete(oldestKey);
  }
  remoteControlSettingsCache.set(cacheKey, {
    fileStatesSig,
    exists: true,
    checkedAtMs: nowMs,
    value: nextVal
  });
  return nextVal;
}

export function isRemoteControlMcpEnabled(env = process.env, argv = process.argv, options = {}) {
  const flagEnv = String(env?.AG_METER_REMOTE_MCP || '').trim().toLowerCase();
  if (flagEnv === '1' || flagEnv === 'true' || flagEnv === 'yes') return true;
  if (flagEnv === '0' || flagEnv === 'false' || flagEnv === 'no') return false;
  if (Array.isArray(argv) && argv.includes('--remote-control')) return true;
  const settingsFlags = readRemoteControlSettingsFlags(env, options);
  return settingsFlags.remoteControlMcpEnabled === true;
}

export function isRemoteSwitchAllowed(env = process.env, argv = process.argv, options = {}) {
  const flagEnv = String(env?.AG_METER_ALLOW_REMOTE_SWITCH || '').trim().toLowerCase();
  if (flagEnv === '1' || flagEnv === 'true' || flagEnv === 'yes') return true;
  if (flagEnv === '0' || flagEnv === 'false' || flagEnv === 'no') return false;
  if (Array.isArray(argv) && argv.includes('--allow-remote-switch')) return true;
  const settingsFlags = readRemoteControlSettingsFlags(env, options);
  return settingsFlags.remoteControlAllowSwitch === true;
}

const LEASE_TTL_MS = 12_000;
export const MCP_WAKE_LEASE_TTL_MS = 30_000;
export const MCP_WAKE_INITIAL_DELAY_MS = 1500;
export const MCP_WAKE_THROTTLE_MS = 30_000;
export const MCP_WAKE_LOCK_FILENAME = '.sidecar-wake.lock';
const MCP_WAKE_LOCK_TTL_MS = 15_000;
const MCP_READ_SINGLE_FLIGHT_WINDOW_MS = 400;
const MCP_READ_CACHE_DEFAULT_MAX_ENTRIES = 64;
const MCP_READ_ONLY_TOOLS = new Set(['get_accounts_quota', 'get_remote_switch_status']);
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
]);

function isTruthyRefreshFlag(raw) {
  return raw === true || String(raw || '').trim().toLowerCase() === 'true';
}

export function createMcpReadSingleFlightCache({
  windowMs = MCP_READ_SINGLE_FLIGHT_WINDOW_MS,
  maxEntries = MCP_READ_CACHE_DEFAULT_MAX_ENTRIES,
  now = () => Date.now()
} = {}) {
  return createSingleFlightReadCache({
    defaultWindowMs: windowMs,
    maxEntries,
    now
  });
}

const defaultMcpReadCache = createMcpReadSingleFlightCache();

export function classifyMcpEntryRequest(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { kind: 'passthrough', key: '' };
  }
  const method = String(msg.method || '').trim();
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  if (method === 'tools/call') {
    const toolName = String(params.name || '').trim();
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (MCP_READ_ONLY_TOOLS.has(toolName)) {
      const key = `tools/call:${toolName}:${stableSerializeKey(args)}`;
      if (isTruthyRefreshFlag(args.refresh)) {
        return { kind: 'read_bypass', key };
      }
      return { kind: 'read', key };
    }
    return { kind: 'write', key: `tools/call:${toolName}` };
  }
  if (method === 'resources/read') {
    const uri = String(params.uri || '').trim();
    return { kind: 'read', key: `resources/read:${uri}` };
  }
  if (method === 'prompts/get') {
    const promptName = String(params.name || '').trim();
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const key = `prompts/get:${promptName}:${stableSerializeKey(args)}`;
    if (isTruthyRefreshFlag(args.refresh)) {
      return { kind: 'read_bypass', key };
    }
    return { kind: 'read', key };
  }
  return { kind: 'passthrough', key: '' };
}

function bindJsonRpcResponseId(resp, reqMsg) {
  if (!resp || typeof resp !== 'object') return resp;
  const hasId = reqMsg && reqMsg.id !== undefined && reqMsg.id !== null;
  if (!hasId) return null;
  if (resp.id === reqMsg.id) return resp;
  return { ...resp, id: reqMsg.id };
}

export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function shouldBlockSidecarAutoWake(env = process.env, options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const effectiveEnv = (env && typeof env === 'object') ? env : process.env;
  if (
    String(effectiveEnv?.AG_SIDECAR_DISABLE_AUTO_WAKE || process.env.AG_SIDECAR_DISABLE_AUTO_WAKE || '').trim() === '1'
  ) {
    return true;
  }
  const allowSpawnInTest = opts.allowSpawnInTest === true && typeof opts.spawnFn === 'function';
  const isTestEnv = (
    String(effectiveEnv?.AG_METER_TEST_MODE || process.env.AG_METER_TEST_MODE || '').trim() === '1'
    || String(effectiveEnv?.NODE_ENV || process.env.NODE_ENV || '').trim() === 'test'
    || Boolean(effectiveEnv?.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT)
  );
  const explicitStateDir = typeof opts.stateDir === 'string' ? opts.stateDir.trim() : '';
  const envStateDir = typeof effectiveEnv?.AG_METER_STATE_DIR === 'string' ? effectiveEnv.AG_METER_STATE_DIR.trim() : '';
  const stateDir = explicitStateDir || envStateDir;
  const appDataDir = typeof effectiveEnv?.APPDATA === 'string' ? effectiveEnv.APPDATA.trim() : '';
  const isolated = Boolean(
    (stateDir && isIsolatedTestPath(stateDir))
    || (appDataDir && isIsolatedTestPath(appDataDir))
  );
  if (isTestEnv || isolated) {
    return !allowSpawnInTest;
  }
  return false;
}

export function isSidecarLeaseActive({
  leasePath = '',
  nowMs = Date.now(),
  isAliveFn = isProcessAlive,
  ttlMs = LEASE_TTL_MS
} = {}) {
  const targetPath = leasePath || join(getStateDir(), '.sidecar-lease.json');
  const safeTtlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : LEASE_TTL_MS;
  try {
    if (!existsSync(targetPath)) return false;
    const data = JSON.parse(readFileSync(targetPath, 'utf8'));
    if (!data || data.role !== 'sidecar') return false;
    const pid = Number(data.pid || 0);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    const age = nowMs - Number(data.updatedAtMs || 0);
    if (!(age >= 0 && age < safeTtlMs)) return false;
    return Boolean(isAliveFn(pid));
  } catch {
    return false;
  }
}

function tryAcquireSidecarWakeLock(stateDir, {
  nowMs = Date.now(),
  lockTtlMs = MCP_WAKE_LOCK_TTL_MS,
  isAliveFn = isProcessAlive
} = {}) {
  if (!stateDir) return { acquired: false, lockPath: '' };
  const lockPath = join(stateDir, MCP_WAKE_LOCK_FILENAME);
  const safeTtlMs = Number.isFinite(Number(lockTtlMs)) && Number(lockTtlMs) > 0 ? Number(lockTtlMs) : MCP_WAKE_LOCK_TTL_MS;
  const tryCreate = () => {
    mkdirSync(stateDir, { recursive: true });
    const fd = openSync(lockPath, 'wx');
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAtMs: nowMs }), 'utf8');
    } finally {
      closeSync(fd);
    }
    return true;
  };
  try {
    return { acquired: tryCreate(), lockPath };
  } catch (err) {
    if (err?.code !== 'EEXIST') {
      return { acquired: false, lockPath };
    }
    try {
      const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
      const createdAtMs = Number(existing?.createdAtMs || 0);
      const lockPid = Number(existing?.pid || 0);
      const expired = !Number.isFinite(createdAtMs) || (nowMs - createdAtMs) >= safeTtlMs;
      const ownerAlive = Number.isInteger(lockPid) && lockPid > 0 && Boolean(isAliveFn(lockPid));
      if (expired && !ownerAlive) {
        try { unlinkSync(lockPath); } catch { }
        try {
          return { acquired: tryCreate(), lockPath };
        } catch {
          return { acquired: false, lockPath };
        }
      }
    } catch {
      try {
        const st = statSync(lockPath);
        if ((nowMs - Number(st.mtimeMs || 0)) >= safeTtlMs) {
          try { unlinkSync(lockPath); } catch { }
          try {
            return { acquired: tryCreate(), lockPath };
          } catch {
            return { acquired: false, lockPath };
          }
        }
      } catch { }
    }
    return { acquired: false, lockPath };
  }
}

export function tryWakeSidecarIfNeeded(options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const env = opts.env || process.env;
  if (shouldBlockSidecarAutoWake(env, opts)) {
    return { ok: false, woke: false, skipped: true, reason: 'blocked_in_test_or_disabled' };
  }
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const nowMs = Number(nowFn());
  const isAliveFn = typeof opts.isAliveFn === 'function' ? opts.isAliveFn : isProcessAlive;
  const stateDir = (typeof opts.stateDir === 'string' && opts.stateDir.trim())
    ? opts.stateDir.trim()
    : ((typeof env?.AG_METER_STATE_DIR === 'string' && env.AG_METER_STATE_DIR.trim())
      ? env.AG_METER_STATE_DIR.trim()
      : (() => {
          try { return getStateDir({ env }); } catch { return ''; }
        })());
  if (!stateDir) {
    return { ok: false, woke: false, skipped: true, reason: 'no_state_dir' };
  }
  const leasePath = opts.leasePath || join(stateDir, '.sidecar-lease.json');
  const leaseTtlMs = Number.isFinite(Number(opts.leaseTtlMs)) && Number(opts.leaseTtlMs) > 0
    ? Number(opts.leaseTtlMs)
    : MCP_WAKE_LEASE_TTL_MS;
  if (isSidecarLeaseActive({ leasePath, nowMs, isAliveFn, ttlMs: leaseTtlMs })) {
    return { ok: true, woke: false, skipped: true, reason: 'lease_active' };
  }
  try {
    const loadCfg = typeof opts.loadModulesConfigFn === 'function' ? opts.loadModulesConfigFn : loadModulesConfig;
    const cfg = loadCfg({ stateDir });
    if (cfg?.modules?.meter?.enabled === false) {
      return { ok: true, woke: false, skipped: true, reason: 'meter_disabled' };
    }
  } catch { }
  const lockTtlMs = Number.isFinite(Number(opts.lockTtlMs)) && Number(opts.lockTtlMs) > 0
    ? Number(opts.lockTtlMs)
    : MCP_WAKE_LOCK_TTL_MS;
  const lock = tryAcquireSidecarWakeLock(stateDir, { nowMs, lockTtlMs, isAliveFn });
  if (!lock.acquired) {
    return { ok: true, woke: false, skipped: true, reason: 'wake_lock_busy', lockPath: lock.lockPath };
  }
  if (isSidecarLeaseActive({ leasePath, nowMs: Number(nowFn()), isAliveFn, ttlMs: leaseTtlMs })) {
    try { unlinkSync(lock.lockPath); } catch { }
    return { ok: true, woke: false, skipped: true, reason: 'lease_active_after_lock' };
  }
  const spawnImpl = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const parentPid = Number.isInteger(Number(opts.parentPid)) && Number(opts.parentPid) > 0
    ? Number(opts.parentPid)
    : process.pid;
  const childEnv = { ...env };
  delete childEnv.ANTIGRAVITY_SIDECAR_WEB_PORT;
  delete childEnv.ANTIGRAVITY_LS_ADDRESS;
  delete childEnv.ANTIGRAVITY_CSRF_TOKEN;
  if (typeof opts.stateDir === 'string' && opts.stateDir.trim()) {
    childEnv.AG_METER_STATE_DIR = stateDir;
  }
  const mainEntryPath = join(PANEL_DIR, 'main.mjs');
  const spawnArgs = [mainEntryPath, '--spawned-by-mcp', `--parent-mcp-pid=${parentPid}`];
  try {
    const child = spawnImpl(process.execPath, spawnArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: childEnv
    });
    try { child?.unref?.(); } catch { }
    const childPid = Number(child?.pid || 0);
    if (Number.isInteger(childPid) && childPid > 0) {
      try {
        writeFileSync(lock.lockPath, JSON.stringify({
          pid: childPid,
          spawnerPid: parentPid,
          createdAtMs: nowMs
        }), 'utf8');
      } catch { }
    }
    return {
      ok: true,
      woke: true,
      pid: Number.isInteger(childPid) && childPid > 0 ? childPid : null,
      lockPath: lock.lockPath
    };
  } catch (err) {
    try { unlinkSync(lock.lockPath); } catch { }
    return {
      ok: false,
      woke: false,
      error: err?.message || 'spawn_failed'
    };
  }
}

const VALID_LOG_LEVELS = new Set(['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency']);

function scrubEntryErrorToken(text) {
  return String(text || '')
    .replace(/\b(?:ya29\.[A-Za-z0-9._-]{8,}|1\/\/[A-Za-z0-9._-]{8,}|GOCSPX-[A-Za-z0-9._-]{6,}|sk-[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/gi, '[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .slice(0, 120);
}

export function handleMcpJsonRpcMessage(msg, options = {}) {
  if (Array.isArray(msg)) {
    if (msg.length === 0) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } };
    }
    if (msg.length > 50) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: batch size exceeds limit (50)' } };
    }
    const out = [];
    for (const item of msg) {
      const r = handleMcpJsonRpcMessage(item, options);
      if (r) out.push(r);
    }
    return out.length ? out : null;
  }
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  if (method === 'initialize') {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2025-03-26';
    const capabilities = options?.enableRemoteControl === true
      ? { tools: {}, resources: {}, prompts: {} }
      : { tools: {} };
    return hasId ? {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities,
        serverInfo: {
          name: 'context-meter-host',
          version: PROJECT_VERSION
        }
      }
    } : null;
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }

  if (method === 'ping') {
    return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
  }

  if (method === 'logging/setLevel') {
    const lvl = typeof params?.level === 'string' ? params.level.trim().toLowerCase() : '';
    if (!VALID_LOG_LEVELS.has(lvl)) {
      return hasId ? { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: unsupported logging level' } } : null;
    }
    return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
  }

  if (method === 'tools/list') {
    return hasId ? { jsonrpc: '2.0', id, result: { tools: [] } } : null;
  }

  if (method === 'resources/list') {
    return hasId ? { jsonrpc: '2.0', id, result: { resources: [] } } : null;
  }

  if (method === 'resources/templates/list') {
    return hasId ? { jsonrpc: '2.0', id, result: { resourceTemplates: [] } } : null;
  }

  if (method === 'prompts/list') {
    return hasId ? { jsonrpc: '2.0', id, result: { prompts: [] } } : null;
  }

  if (hasId) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${scrubEntryErrorToken(method)}` }
    };
  }
  return null;
}

export async function dispatchMcpEntryMessage(msg, options = {}) {
  const remoteEnabled = typeof options.enableRemoteControl === 'boolean'
    ? options.enableRemoteControl
    : isRemoteControlMcpEnabled(options.env, options.argv, options);
  if (remoteEnabled) {
    const remoteMod = options.remoteMcpModule || loadRemoteMcpModule();
    if (remoteMod && typeof remoteMod.handleMcpJsonRpcMessage === 'function') {
      const allowRemoteSwitch = typeof options.allowRemoteSwitch === 'boolean'
        ? options.allowRemoteSwitch
        : isRemoteSwitchAllowed(options.env, options.argv, options);
      const readCache = options.readCache || defaultMcpReadCache;
      const ttlMs = options.singleFlightWindowMs !== undefined
        ? Math.max(0, Number(options.singleFlightWindowMs) || 0)
        : MCP_READ_SINGLE_FLIGHT_WINDOW_MS;
      const resolvedStateDir = resolveRemoteSettingsStateDir(options.env, options) || '';
      const rpcOptions = {
        ...options,
        ...(resolvedStateDir ? { stateDir: resolvedStateDir } : {}),
        allowRemoteSwitch
      };

      if (Array.isArray(msg)) {
        if (msg.length === 0 || msg.length > 50) {
          return remoteMod.handleMcpJsonRpcMessage(msg, rpcOptions);
        }
        const hasWrite = msg.some((item) => classifyMcpEntryRequest(item).kind === 'write');
        if (hasWrite) {
          const out = [];
          for (const item of msg) {
            const r = await dispatchMcpEntryMessage(item, { ...options, readCache, allowRemoteSwitch });
            if (r) out.push(r);
          }
          return out.length ? out : null;
        }
        const results = await Promise.all(
          msg.map((item) => dispatchMcpEntryMessage(item, { ...options, readCache, allowRemoteSwitch }))
        );
        const filtered = results.filter(Boolean);
        return filtered.length ? filtered : null;
      }

      const cls = classifyMcpEntryRequest(msg);
      if (cls.kind === 'read' && cls.key) {
        const scopeSuffix = `${allowRemoteSwitch ? ':sw1' : ':sw0'}${resolvedStateDir ? `:${resolvedStateDir}` : ''}`;
        const baseResp = await readCache.run(
          `${cls.key}${scopeSuffix}`,
          () => remoteMod.handleMcpJsonRpcMessage(msg, rpcOptions),
          {
            ttlMs,
            bypassCache: false,
            coalesceInFlight: true,
            shouldCache: (val) => Boolean(val && typeof val === 'object' && !val.error)
          }
        );
        return bindJsonRpcResponseId(baseResp, msg);
      }
      if (cls.kind === 'write') {
        readCache.invalidate();
        try {
          return await remoteMod.handleMcpJsonRpcMessage(msg, rpcOptions);
        } finally {
          readCache.invalidate();
        }
      }
      return await remoteMod.handleMcpJsonRpcMessage(msg, rpcOptions);
    }
    return handleMcpJsonRpcMessage(msg, { enableRemoteControl: true });
  }
  return handleMcpJsonRpcMessage(msg, { enableRemoteControl: false });
}

export function createMcpEntryTransport(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const explicitRemoteToggle = typeof options.enableRemoteControl === 'boolean'
    ? options.enableRemoteControl
    : null;
  const transportReadCache = options.readCache || createMcpReadSingleFlightCache({
    windowMs: options.singleFlightWindowMs !== undefined
      ? Math.max(0, Number(options.singleFlightWindowMs) || 0)
      : MCP_READ_SINGLE_FLIGHT_WINDOW_MS,
    ...(options.readCacheMaxEntries !== undefined ? { maxEntries: options.readCacheMaxEntries } : {})
  });
  let lastDynamicRemoteEnabled = null;
  const resolveCurrentRemoteEnabled = () => {
    const enabled = explicitRemoteToggle !== null
      ? explicitRemoteToggle
      : isRemoteControlMcpEnabled(options.env, options.argv, options);
    if (lastDynamicRemoteEnabled !== null && lastDynamicRemoteEnabled !== enabled) {
      transportReadCache.invalidate();
    }
    lastDynamicRemoteEnabled = enabled;
    return enabled;
  };
  const dispatchOpts = {
    ...options,
    readCache: transportReadCache
  };

  const maxFrameBytes = Math.max(4096, Number(options.maxFrameBytes) || 1024 * 1024);
  const maxBufferBytes = maxFrameBytes + 4096;
  let buffer = Buffer.alloc(0);
  let discardRemainingBytes = 0;
  let detectedFraming = 'ndjson';
  let closed = false;
  const pendingTasks = new Set();
  let writeBarrier = Promise.resolve();
  const autoWakeSidecar = options.autoWakeSidecar === true;
  const wakeInitialDelayMs = Number.isFinite(Number(options.wakeInitialDelayMs)) && Number(options.wakeInitialDelayMs) >= 0
    ? Number(options.wakeInitialDelayMs)
    : MCP_WAKE_INITIAL_DELAY_MS;
  const wakeThrottleMs = Number.isFinite(Number(options.wakeThrottleMs)) && Number(options.wakeThrottleMs) >= 0
    ? Number(options.wakeThrottleMs)
    : MCP_WAKE_THROTTLE_MS;
  const wakeNowFn = typeof options.now === 'function' ? options.now : Date.now;
  let wakeTimer = null;
  let wakeInitialScheduled = false;
  let lastWakeCheckAt = 0;
  const buildWakeOptions = () => ({
    env: options.env || process.env,
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
    ...(options.leasePath ? { leasePath: options.leasePath } : {}),
    ...(options.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
    ...(options.lockTtlMs !== undefined ? { lockTtlMs: options.lockTtlMs } : {}),
    ...(options.allowSpawnInTest === true ? { allowSpawnInTest: true } : {}),
    ...(typeof options.spawnFn === 'function' ? { spawnFn: options.spawnFn } : {}),
    ...(typeof options.isAliveFn === 'function' ? { isAliveFn: options.isAliveFn } : {}),
    ...(typeof options.loadModulesConfigFn === 'function' ? { loadModulesConfigFn: options.loadModulesConfigFn } : {}),
    ...(options.parentPid !== undefined ? { parentPid: options.parentPid } : {}),
    now: wakeNowFn
  });
  const runAutoWakeCheck = () => {
    if (closed || !autoWakeSidecar) return null;
    const wakeOpts = buildWakeOptions();
    if (shouldBlockSidecarAutoWake(wakeOpts.env, wakeOpts)) return null;
    lastWakeCheckAt = Number(wakeNowFn());
    return tryWakeSidecarIfNeeded(wakeOpts);
  };
  const scheduleInitialAutoWake = () => {
    if (closed || !autoWakeSidecar || wakeInitialScheduled) return;
    const wakeOpts = buildWakeOptions();
    if (shouldBlockSidecarAutoWake(wakeOpts.env, wakeOpts)) return;
    wakeInitialScheduled = true;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      runAutoWakeCheck();
    }, wakeInitialDelayMs);
    wakeTimer.unref?.();
  };
  const maybeThrottleAutoWakeOnMessage = (msg) => {
    if (closed || !autoWakeSidecar) return;
    if (msg && typeof msg === 'object' && !Array.isArray(msg) && msg.method === 'initialize') {
      scheduleInitialAutoWake();
      return;
    }
    if (!wakeInitialScheduled) {
      scheduleInitialAutoWake();
      return;
    }
    if (wakeTimer) return;
    const nowMs = Number(wakeNowFn());
    if (lastWakeCheckAt > 0 && (nowMs - lastWakeCheckAt) < wakeThrottleMs) return;
    runAutoWakeCheck();
  };
  if (autoWakeSidecar && options.wakeOnStart !== false) {
    scheduleInitialAutoWake();
  }
  const isWritePayload = (payload) => {
    if (Array.isArray(payload)) {
      return payload.some((item) => classifyMcpEntryRequest(item).kind === 'write');
    }
    return classifyMcpEntryRequest(payload).kind === 'write';
  };
  const writeMsg = (obj, mode = detectedFraming) => {
    if (closed || !obj) return;
    try {
      const json = JSON.stringify(obj);
      if (mode === 'content-length') {
        const byteLen = Buffer.byteLength(json, 'utf8');
        output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
      } else {
        output.write(`${json}\n`);
      }
    } catch {
      closed = true;
      buffer = Buffer.alloc(0);
    }
  };
  const buildInternalErrorResponse = (msg, err) => {
    const errMessage = `Internal error: ${scrubEntryErrorToken(err?.message || err)}`;
    if (Array.isArray(msg)) {
      const out = [];
      for (const item of msg) {
        if (item && typeof item === 'object' && !Array.isArray(item) && item.id !== undefined && item.id !== null) {
          out.push({
            jsonrpc: '2.0',
            id: item.id,
            error: { code: -32603, message: errMessage }
          });
        }
      }
      return out.length > 0 ? out : null;
    }
    if (msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: errMessage }
      };
    }
    return null;
  };
  const isPartialContentHeaderPrefix = (text) => {
    if (!text || /[:\r\n]/.test(text)) return false;
    const lower = text.toLowerCase();
    if (lower.startsWith('content-')) return true;
    const trimmedRight = lower.replace(/[ \t]+$/, '');
    if (trimmedRight === 'content-length' || trimmedRight === 'content-type') return true;
    return 'content-length'.startsWith(lower) || 'content-type'.startsWith(lower);
  };
  const processRawJson = (rawText, mode) => {
    const line = String(rawText || '').replace(/^\uFEFF/, '').trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      writeMsg({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' }
      }, mode);
      return;
    }
    maybeThrottleAutoWakeOnMessage(msg);
    const remoteEnabled = resolveCurrentRemoteEnabled();
    if (!remoteEnabled && pendingTasks.size === 0) {
      try {
        writeMsg(handleMcpJsonRpcMessage(msg, { enableRemoteControl: false }), mode);
      } catch (err) {
        const errResp = buildInternalErrorResponse(msg, err);
        if (errResp) writeMsg(errResp, mode);
      }
      return;
    }
    const writeOp = remoteEnabled ? isWritePayload(msg) : false;
    const prevWrite = writeBarrier;
    const prevAll = (writeOp || !remoteEnabled) ? Array.from(pendingTasks) : null;
    const runTask = async () => {
      await prevWrite.catch(() => { });
      if (prevAll && prevAll.length > 0) {
        await Promise.allSettled(prevAll);
      }
      if (closed) return;
      try {
        const resp = remoteEnabled
          ? await dispatchMcpEntryMessage(msg, { ...dispatchOpts, enableRemoteControl: true })
          : handleMcpJsonRpcMessage(msg, { enableRemoteControl: false });
        if (!closed && resp) writeMsg(resp, mode);
      } catch (err) {
        if (!closed) {
          const errResp = buildInternalErrorResponse(msg, err);
          if (errResp) writeMsg(errResp, mode);
        }
      }
    };
    const task = runTask().finally(() => {
      pendingTasks.delete(task);
    });
    pendingTasks.add(task);
    if (writeOp) {
      writeBarrier = task.catch(() => { });
    }
  };
  const findHeaderSep = (buf) => {
    const crlf = buf.indexOf('\r\n\r\n');
    const lf = buf.indexOf('\n\n');
    if (crlf !== -1 && (lf === -1 || crlf < lf)) return { idx: crlf, len: 4 };
    if (lf !== -1) return { idx: lf, len: 2 };
    return { idx: -1, len: 0 };
  };
  const drainBuffer = () => {
    while (!closed && buffer.length > 0) {
      if (discardRemainingBytes > 0) {
        if (buffer.length <= discardRemainingBytes) {
          discardRemainingBytes -= buffer.length;
          buffer = Buffer.alloc(0);
          break;
        }
        buffer = buffer.subarray(discardRemainingBytes);
        discardRemainingBytes = 0;
        continue;
      }
      if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
        buffer = buffer.subarray(3);
      }
      let lead = 0;
      while (lead < buffer.length && (buffer[lead] === 0x0d || buffer[lead] === 0x0a)) lead += 1;
      if (lead > 0) buffer = buffer.subarray(lead);
      if (buffer.length === 0) break;

      const headSlice = buffer.subarray(0, Math.min(64, buffer.length)).toString('ascii');
      if (/^(Content-Length|Content-Type)\s*:/i.test(headSlice)) {
        const sep = findHeaderSep(buffer);
        if (sep.idx === -1) {
          if (buffer.length > maxBufferBytes) {
            buffer = Buffer.alloc(0);
            writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload exceeds maximum frame size' } }, 'content-length');
          }
          break;
        }
        const headerText = buffer.subarray(0, sep.idx).toString('ascii');
        let parsedLen = null;
        let headerInvalid = false;
        for (const hLine of headerText.split(/\r?\n/)) {
          if (!/^Content-Length\s*:/i.test(hLine)) continue;
          const strictMatch = hLine.match(/^Content-Length\s*:\s*(\d+)\s*$/i);
          if (!strictMatch) {
            headerInvalid = true;
            break;
          }
          const val = Number(strictMatch[1]);
          if (!Number.isSafeInteger(val) || val < 0) {
            headerInvalid = true;
            break;
          }
          if (parsedLen !== null && parsedLen !== val) {
            headerInvalid = true;
            break;
          }
          parsedLen = val;
        }
        const bodyLen = (!headerInvalid && parsedLen !== null) ? parsedLen : -1;
        if (!Number.isSafeInteger(bodyLen) || bodyLen < 0) {
          buffer = Buffer.alloc(0);
          writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Content-Length header' } }, 'content-length');
          break;
        }
        if (bodyLen > maxFrameBytes) {
          const bodyStart = sep.idx + sep.len;
          const availableBodyBytes = Math.max(0, buffer.length - bodyStart);
          if (availableBodyBytes >= bodyLen) {
            buffer = buffer.subarray(bodyStart + bodyLen);
          } else {
            discardRemainingBytes = bodyLen - availableBodyBytes;
            buffer = Buffer.alloc(0);
          }
          detectedFraming = 'content-length';
          writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload exceeds maximum frame size' } }, 'content-length');
          continue;
        }
        const totalLen = sep.idx + sep.len + bodyLen;
        if (buffer.length < totalLen) break;
        const bodyText = buffer.subarray(sep.idx + sep.len, totalLen).toString('utf8');
        buffer = buffer.subarray(totalLen);
        detectedFraming = 'content-length';
        processRawJson(bodyText, 'content-length');
        continue;
      }

      const hasHeaderDelim = buffer.indexOf(0x3a) !== -1 || buffer.indexOf(0x0d) !== -1 || buffer.indexOf(0x0a) !== -1;
      if (!hasHeaderDelim && isPartialContentHeaderPrefix(headSlice)) {
        if (buffer.length > maxBufferBytes) {
          buffer = Buffer.alloc(0);
          writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload exceeds maximum frame size' } }, 'content-length');
        }
        break;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (buffer.length > maxFrameBytes) {
          buffer = Buffer.alloc(0);
          writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload exceeds maximum frame size' } }, 'ndjson');
        }
        break;
      }
      if (nlIdx > maxFrameBytes) {
        buffer = buffer.subarray(nlIdx + 1);
        writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload exceeds maximum frame size' } }, 'ndjson');
        continue;
      }
      const lineText = buffer.subarray(0, nlIdx).toString('utf8');
      buffer = buffer.subarray(nlIdx + 1);
      detectedFraming = 'ndjson';
      processRawJson(lineText, 'ndjson');
    }
  };
  const onData = (chunk) => {
    if (closed) return;
    let bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (discardRemainingBytes > 0) {
      if (bufChunk.length <= discardRemainingBytes) {
        discardRemainingBytes -= bufChunk.length;
        return;
      }
      bufChunk = bufChunk.subarray(discardRemainingBytes);
      discardRemainingBytes = 0;
    }
    buffer = buffer.length ? Buffer.concat([buffer, bufChunk]) : bufChunk;
    drainBuffer();
  };
  const onEnd = () => {
    if (closed) return;
    if (discardRemainingBytes > 0) {
      discardRemainingBytes = 0;
      buffer = Buffer.alloc(0);
      return;
    }
    if (buffer.length === 0) return;
    if (buffer.length > maxFrameBytes) {
      buffer = Buffer.alloc(0);
      writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload exceeds maximum frame size' } }, detectedFraming);
      return;
    }
    const rem = buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
    buffer = Buffer.alloc(0);
    if (rem && !/^(Content-Length|Content-Type)\s*:/i.test(rem) && !isPartialContentHeaderPrefix(rem)) {
      processRawJson(rem, detectedFraming);
    }
  };
  const onError = () => {
    closed = true;
    discardRemainingBytes = 0;
    buffer = Buffer.alloc(0);
  };
  input.on('data', onData);
  input.on?.('end', onEnd);
  input.on?.('error', onError);
  output.on?.('error', onError);
  return {
    flush: async () => {
      while (pendingTasks.size > 0) {
        await Promise.allSettled(Array.from(pendingTasks));
      }
    },
    getReadCacheStats: () => transportReadCache.getStats(),
    invalidateReadCache: () => transportReadCache.invalidate(),
    destroy() {
      closed = true;
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        wakeTimer = null;
      }
      discardRemainingBytes = 0;
      buffer = Buffer.alloc(0);
      transportReadCache.invalidate();
      try { input.off?.('data', onData); } catch { }
      try { input.off?.('end', onEnd); } catch { }
      try { input.off?.('error', onError); } catch { }
      try { output.off?.('error', onError); } catch { }
    }
  };
}

export function bindMcpEntryLifecycle({
  proc = process,
  input = process.stdin,
  output = process.stdout,
  transport = null,
  flushTimeoutMs = 3000,
  exit = (code) => process.exit(code)
} = {}) {
  let exiting = false;
  let guardTimer = null;
  let disposed = false;

  const cleanupListeners = () => {
    if (disposed) return;
    disposed = true;
    try { input?.off?.('end', gracefulExitAfterFlush); } catch { }
    try { input?.off?.('close', gracefulExitAfterFlush); } catch { }
    try { output?.off?.('error', finishExit); } catch { }
    try { proc?.off?.('SIGTERM', finishExit); } catch { }
    try { proc?.off?.('SIGINT', finishExit); } catch { }
    try { proc?.off?.('SIGHUP', finishExit); } catch { }
    try { proc?.off?.('disconnect', finishExit); } catch { }
  };

  const finishExit = () => {
    if (exiting) return;
    exiting = true;
    if (guardTimer) {
      clearTimeout(guardTimer);
      guardTimer = null;
    }
    cleanupListeners();
    try { transport?.destroy?.(); } catch { }
    exit(0);
  };

  const gracefulExitAfterFlush = () => {
    if (exiting || guardTimer) return;
    const waitMs = Math.max(20, Number(flushTimeoutMs) || 3000);
    guardTimer = setTimeout(finishExit, waitMs);
    if (typeof guardTimer.unref === 'function') guardTimer.unref();
    Promise.resolve(transport ? transport.flush?.() : null)
      .catch(() => { })
      .finally(() => {
        if (guardTimer) {
          clearTimeout(guardTimer);
          guardTimer = null;
        }
        finishExit();
      });
  };

  input?.on?.('end', gracefulExitAfterFlush);
  input?.on?.('close', gracefulExitAfterFlush);
  output?.on?.('error', finishExit);
  proc?.once?.('SIGTERM', finishExit);
  proc?.once?.('SIGINT', finishExit);
  if (process.platform !== 'win32') {
    proc?.once?.('SIGHUP', finishExit);
  }
  proc?.once?.('disconnect', finishExit);

  return {
    finishExit,
    gracefulExitAfterFlush,
    isExiting: () => exiting,
    dispose() {
      if (guardTimer) {
        clearTimeout(guardTimer);
        guardTimer = null;
      }
      cleanupListeners();
    }
  };
}

const isDirectExecution = (() => {
  if (!process.argv[1]) return false;
  try {
    return resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  const transport = createMcpEntryTransport({
    input: process.stdin,
    output: process.stdout,
    env: process.env,
    argv: process.argv,
    autoWakeSidecar: true
  });
  bindMcpEntryLifecycle({
    proc: process,
    input: process.stdin,
    output: process.stdout,
    transport,
    flushTimeoutMs: 3000,
    exit: (code) => process.exit(code)
  });
}
