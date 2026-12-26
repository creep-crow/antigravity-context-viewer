'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');

const {
  safeWriteJsonSync,
  safeWriteJsonAsync,
  withFileLockSync,
  withFileLockAsync
} = require('./meter-storage');

let asarGetStateDir = null;
try {
  ({ getStateDir: asarGetStateDir } = require('./asar-engine'));
} catch { }

let wslBridgeUtils = null;
try {
  wslBridgeUtils = require('./wsl-bridge-utils');
} catch { }
const {
  BOOKMARKS_FILENAME,
  normalizeBookmarkCascadeId,
  resolveBookmarksFilePath,
  readSessionBookmarksStoreSync,
  dispatchSessionBookmarksAction
} = require('./meter-session-bookmarks');
const {
  SIDEBAR_DECORATIONS_FILENAME,
  normalizeDecorationCascadeId,
  resolveDecorationsFilePath,
  readSidebarDecorationsStoreSync,
  dispatchSidebarDecorationsAction
} = require('./meter-sidebar-decorations');
const {
  isValidConversationId,
  parseTranscriptForExportAsync,
  renderTranscriptMarkdown,
  renderTranscriptHtml,
  resolveRedactedExportTitle,
  sanitizeExportTargetFilename,
  truncateUtfSafe,
  writeExportFileAtomically,
  escapeHtml
} = require('./meter-session-export');
const { createRedactionStats, redactText, redactTranscriptValue } = require('./meter-redaction');

const BATCH_META_FILENAME = 'session_batch_meta_v1.json';
const USER_TAGS_FILENAME = 'session_user_tags_v1.json';
const LEGACY_BATCH_DIR_SEGMENTS = Object.freeze(['.gemini', 'antigravity-context-viewer']);
const SESSION_STATUS_STORE_FILENAME = 'session_status_v1.json';
const SESSION_STATUS_MAX_ENTRIES = 1000;
const BACKUPS_DIRNAME = 'session_batch_backups';
const MANIFEST_FILENAME = 'manifest.json';
const TX_WAL_FILENAME = 'tx-wal.json';
const STREAM_CHUNK_BYTES = 64 * 1024;
const ASYNC_FILE_CONCURRENCY = 6;
const MAX_TRANSACTION_HISTORY = 200;

const VALID_SESSION_STATUSES = Object.freeze([
  'draft',
  'todo',
  'in_progress',
  'in_review',
  'completed',
  'shipped',
  'canceled',
  'paused',
  'blocked'
]);
const VALID_STATUS_SET = new Set(VALID_SESSION_STATUSES);

const WORKSPACE_META_CANDIDATES = Object.freeze([
  'workspace.json',
  'metadata.json',
  'session_meta.json',
  '.ag_workspace_binding.json'
]);

const IGNORED_BATCH_WSL_DISTRO_RE = /^(?:docker-desktop(?:-data)?|rancher-desktop(?:-data)?|podman-machine(?:-.*)?)$/i;
const DEFAULT_BATCH_WSL_CACHE_TTL_MS = 15000;
const DEFAULT_BATCH_WSL_SYNC_BUDGET_MS = 60;
const MAX_BATCH_WSL_DISTROS_SCAN = 16;
const MAX_BATCH_WSL_HOMES_PER_DISTRO = 32;
const BATCH_WSL_CACHE_BY_FS = new WeakMap();

function isTestOrSandboxMode(options = {}) {
  return Boolean(
    options?.enforceSandbox === true
    || process.env.AG_METER_TEST_MODE === '1'
    || process.env.NODE_TEST_CONTEXT
  );
}

function normalizePathForCompare(rawPath, platform = process.platform) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const resolved = path.resolve(rawPath);
  const trimmed = resolved.replace(/[\\/]+$/, '') || resolved;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isSameOrSubPath(candidatePath, basePath, platform = process.platform) {
  const cand = normalizePathForCompare(candidatePath, platform);
  const base = normalizePathForCompare(basePath, platform);
  if (!cand || !base) return false;
  if (cand === base) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return cand.startsWith(prefix);
}

function resolveNearestExistingRealPath(targetPath, fsImpl = fs) {
  let cur = path.resolve(targetPath);
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      if (fsImpl.existsSync(cur)) {
        if (typeof fsImpl.realpathSync?.native === 'function') {
          return fsImpl.realpathSync.native(cur);
        }
        if (typeof fsImpl.realpathSync === 'function') {
          return fsImpl.realpathSync(cur);
        }
        return cur;
      }
    } catch { }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return path.resolve(targetPath);
}

function collectAllowedTempRoots(fsImpl = fs, env = process.env) {
  const roots = [];
  const pushRoot = (raw) => {
    if (!raw || typeof raw !== 'string' || !raw.trim()) return;
    const resolved = path.resolve(raw.trim());
    if (!roots.includes(resolved)) roots.push(resolved);
    const real = resolveNearestExistingRealPath(resolved, fsImpl);
    if (real && !roots.includes(real)) roots.push(real);
  };
  pushRoot(os.tmpdir());
  pushRoot(env && env.TEMP);
  pushRoot(env && env.TMP);
  pushRoot(env && env.TMPDIR);
  pushRoot(process.env.TEMP);
  pushRoot(process.env.TMP);
  pushRoot(process.env.TMPDIR);
  return roots;
}

function assertSafeBatchDirectory(targetDir, roleLabel, options = {}) {
  const fsImpl = options.fs || fs;
  const env = options.env || process.env;
  if (!targetDir || typeof targetDir !== 'string' || !targetDir.trim()) {
    const err = new Error(`缺少有效的 ${roleLabel} 目录路径`);
    err.code = 'INVALID_DIRECTORY';
    throw err;
  }
  const resolved = path.resolve(targetDir.trim());
  const parsedRoot = path.parse(resolved).root;
  if (normalizePathForCompare(resolved) === normalizePathForCompare(parsedRoot)) {
    const err = new Error(`禁止将磁盘根目录作为 ${roleLabel}: ${resolved}`);
    err.code = 'UNSAFE_ROOT_DIRECTORY';
    throw err;
  }

  if (isTestOrSandboxMode(options)) {
    const realTarget = resolveNearestExistingRealPath(resolved, fsImpl);
    const realHome = resolveNearestExistingRealPath(os.homedir(), fsImpl);
    const forbiddenHostDirs = [
      path.join(realHome, '.gemini', 'antigravity'),
      path.join(realHome, '.gemini', 'antigravity-cli'),
      path.join(realHome, '.gemini', 'antigravity-context-viewer'),
      path.join(os.homedir(), '.gemini', 'antigravity'),
      path.join(os.homedir(), '.gemini', 'antigravity-cli'),
      path.join(os.homedir(), '.gemini', 'antigravity-context-viewer')
    ];
    if (process.env.APPDATA) {
      forbiddenHostDirs.push(path.join(process.env.APPDATA, 'Antigravity'));
    }
    if (process.env.LOCALAPPDATA) {
      forbiddenHostDirs.push(path.join(process.env.LOCALAPPDATA, 'AntigravityContextMeter'));
    }
    const allowedTempRoots = collectAllowedTempRoots(fsImpl, env);
    const insideAllowedTemp = allowedTempRoots.some(
      (tmpRoot) => isSameOrSubPath(resolved, tmpRoot) || isSameOrSubPath(realTarget, tmpRoot)
    );

    for (const hostDir of forbiddenHostDirs) {
      const hostInTemp = allowedTempRoots.some((tmpRoot) => isSameOrSubPath(hostDir, tmpRoot));
      if (!hostInTemp && (isSameOrSubPath(resolved, hostDir) || isSameOrSubPath(realTarget, hostDir))) {
        const err = new Error(`安全护栏拦截：测试态禁止访问宿主机真实会话目录 (${roleLabel}: ${resolved})`);
        err.code = 'SANDBOX_VIOLATION';
        throw err;
      }
    }

    if (!insideAllowedTemp) {
      const err = new Error(`安全铁律拦截：测试态 ${roleLabel} 必须位于 os.tmpdir() 隔离副本目录内 (${resolved})`);
      err.code = 'SANDBOX_VIOLATION';
      throw err;
    }
  }
  return resolved;
}

function computeStandardDefaultStateDir(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env || {};
  const explicitEnvHome = opts.env && (opts.env.USERPROFILE || opts.env.HOME)
    ? String(opts.env.USERPROFILE || opts.env.HOME).trim()
    : '';
  const home = String(opts.homeDir || explicitEnvHome || os.homedir() || env.USERPROFILE || env.HOME || '').trim();
  if (typeof asarGetStateDir === 'function') {
    try {
      const baseFs = opts.fs || fs;
      const readOnlyFs = Object.assign(Object.create(baseFs), { mkdirSync: undefined });
      const resolvedFromEngine = asarGetStateDir({
        ...opts,
        stateDir: undefined,
        platform,
        env,
        homeDir: home || undefined,
        fs: readOnlyFs
      });
      if (resolvedFromEngine && String(resolvedFromEngine).trim()) {
        return String(resolvedFromEngine).trim();
      }
    } catch { }
  }
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'AntigravityContextMeter');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'AntigravityContextMeter');
  }
  return path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'AntigravityContextMeter');
}

function resolveBatchStateDir(options = {}) {
  const explicit = options.stateDir || options.storageDir || options.dataDir || '';
  if (typeof explicit === 'string' && explicit.trim()) {
    return assertSafeBatchDirectory(explicit, 'stateDir', options);
  }
  const env = options.env || process.env || {};
  const envState = typeof env.AG_METER_STATE_DIR === 'string' ? env.AG_METER_STATE_DIR.trim() : '';
  if (envState) {
    return assertSafeBatchDirectory(envState, 'stateDir', options);
  }
  const standardStateDir = computeStandardDefaultStateDir(options);
  return assertSafeBatchDirectory(standardStateDir, 'stateDir', options);
}

function resolveBatchLegacyStateDirs(options = {}, primaryStateDir = '') {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.legacyStateDir === false || opts.legacyFallback === false) return [];
  const platform = opts.platform || process.platform;
  const fsImpl = opts.fs || fs;
  const env = opts.env || process.env || {};
  const sandboxMode = isTestOrSandboxMode(opts);
  const primaryNorm = normalizePathForCompare(primaryStateDir, platform);
  const out = [];
  const seen = new Set();

  const pushLegacyCandidate = (rawDir, strictValidate) => {
    if (!rawDir || typeof rawDir !== 'string' || !rawDir.trim()) return;
    let resolved;
    if (strictValidate) {
      resolved = assertSafeBatchDirectory(rawDir, 'legacyStateDir', opts);
    } else if (sandboxMode) {
      try {
        resolved = assertSafeBatchDirectory(rawDir, 'legacyStateDir', opts);
      } catch {
        return;
      }
    } else {
      resolved = path.resolve(rawDir.trim());
    }
    const key = normalizePathForCompare(resolved, platform);
    if (!key || key === primaryNorm || seen.has(key)) return;
    seen.add(key);
    out.push(resolved);
  };

  if (typeof opts.legacyStateDir === 'string' && opts.legacyStateDir.trim()) {
    pushLegacyCandidate(opts.legacyStateDir, true);
    return out;
  }
  if (Array.isArray(opts.legacyStateDirs)) {
    for (const item of opts.legacyStateDirs) pushLegacyCandidate(item, true);
    return out;
  }

  const hasExplicitPrimary = Boolean(
    (typeof opts.stateDir === 'string' && opts.stateDir.trim())
    || (typeof opts.storageDir === 'string' && opts.storageDir.trim())
    || (typeof opts.dataDir === 'string' && opts.dataDir.trim())
  );
  const explicitEnvHome = opts.env && (opts.env.USERPROFILE || opts.env.HOME)
    ? String(opts.env.USERPROFILE || opts.env.HOME).trim()
    : '';
  const hasExplicitHome = Boolean((typeof opts.homeDir === 'string' && opts.homeDir.trim()) || explicitEnvHome);
  if (hasExplicitPrimary && !hasExplicitHome) {
    return [];
  }

  const home = hasExplicitHome
    ? String(opts.homeDir || explicitEnvHome).trim()
    : (!sandboxMode ? String(os.homedir() || env.USERPROFILE || env.HOME || '').trim() : '');
  if (home) {
    pushLegacyCandidate(path.join(home, ...LEGACY_BATCH_DIR_SEGMENTS), false);
  }
  if (platform === 'linux' && !sandboxMode && wslBridgeUtils && typeof wslBridgeUtils.probeWindowsHostPathsFromWsl === 'function') {
    try {
      const probe = wslBridgeUtils.probeWindowsHostPathsFromWsl({
        platform,
        env,
        homeDir: home || undefined,
        fs: fsImpl
      });
      if (probe && probe.winUserProfileWsl) {
        pushLegacyCandidate(path.join(probe.winUserProfileWsl, ...LEGACY_BATCH_DIR_SEGMENTS), false);
      }
    } catch { }
  }
  return out;
}

function isWindowsUncBatchPath(rawPath) {
  return typeof rawPath === 'string' && (
    (rawPath[0] === '\\' && rawPath[1] === '\\')
    || (rawPath[0] === '/' && rawPath[1] === '/')
  );
}

function isAbsoluteBatchEnvPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const s = rawPath.trim();
  if (!s) return false;
  return isWindowsUncBatchPath(s) || path.win32.isAbsolute(s) || path.posix.isAbsolute(s);
}

function joinBatchCrossPath(baseDir, ...segments) {
  if (isWindowsUncBatchPath(baseDir) || /^[A-Za-z]:[\\/]/.test(String(baseDir || ''))) {
    return path.win32.join(baseDir, ...segments);
  }
  if (process.platform === 'win32' && typeof baseDir === 'string' && baseDir.startsWith('/')) {
    return path.posix.join(baseDir, ...segments);
  }
  return path.join(baseDir, ...segments);
}

function safeIsRealDirectorySync(dirPath, fsImpl = fs) {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return false;
  try {
    if (typeof fsImpl.lstatSync === 'function') {
      const st = fsImpl.lstatSync(dirPath);
      if (!st) return false;
      if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) return false;
      return typeof st.isDirectory === 'function' ? st.isDirectory() : false;
    }
    if (typeof fsImpl.statSync === 'function') {
      const st = fsImpl.statSync(dirPath);
      return Boolean(st && typeof st.isDirectory === 'function' && st.isDirectory());
    }
    return typeof fsImpl.existsSync === 'function' ? Boolean(fsImpl.existsSync(dirPath)) : false;
  } catch {
    return false;
  }
}

function enumerateDirectChildDirectoriesSync(parentDir, fsImpl = fs, options = {}) {
  const out = [];
  const maxEntries = Number.isFinite(Number(options.maxEntries)) && Number(options.maxEntries) > 0
    ? Number(options.maxEntries)
    : 256;
  const skipDotPrefixed = options.skipDotPrefixed === true;
  if (!safeIsRealDirectorySync(parentDir, fsImpl)) return out;
  if (typeof fsImpl.readdirSync !== 'function') return out;
  let rawEntries;
  try {
    rawEntries = fsImpl.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return out;
  }
  if (!Array.isArray(rawEntries)) return out;
  const names = [];
  for (let i = 0; i < rawEntries.length && names.length < maxEntries; i += 1) {
    const entry = rawEntries[i];
    let name = '';
    if (typeof entry === 'string') {
      name = entry.trim();
    } else if (entry && typeof entry === 'object') {
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) continue;
      name = String(entry.name || '').trim();
    }
    if (!name || name === '.' || name === '..') continue;
    if (skipDotPrefixed && name.startsWith('.')) continue;
    if (/^\.(?:restore-|prev-)/i.test(name)) continue;
    if (/[\\/\x00-\x1f\x7f]/.test(name)) continue;
    names.push(name);
  }
  names.sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    const childDir = joinBatchCrossPath(parentDir, name);
    if (safeIsRealDirectorySync(childDir, fsImpl)) {
      out.push(childDir);
    }
  }
  return out;
}

function discoverBatchCliProfileDirsSync(cliBaseDir, fsImpl = fs) {
  if (!cliBaseDir || typeof cliBaseDir !== 'string' || !cliBaseDir.trim()) return [];
  const baseTrimmed = cliBaseDir.trim();
  const normalizedBase = isWindowsUncBatchPath(baseTrimmed)
    ? path.win32.normalize(baseTrimmed).replace(/[\\/]+$/, '')
    : path.resolve(baseTrimmed);
  const profilesRoot = joinBatchCrossPath(normalizedBase, 'profiles');
  return enumerateDirectChildDirectoriesSync(profilesRoot, fsImpl, { maxEntries: 256, skipDotPrefixed: false });
}

function expandGeminiAppDataCandidatesFromHome(rawHomePath) {
  if (!rawHomePath || typeof rawHomePath !== 'string' || !rawHomePath.trim()) return [];
  const trimmed = rawHomePath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return [];
  const lower = trimmed.replace(/\\/g, '/').toLowerCase();
  if (lower.endsWith('/.gemini/antigravity') || lower.endsWith('/.gemini/antigravity-cli')) {
    return [trimmed];
  }
  if (lower.endsWith('/.gemini')) {
    return [
      joinBatchCrossPath(trimmed, 'antigravity'),
      joinBatchCrossPath(trimmed, 'antigravity-cli')
    ];
  }
  return [
    joinBatchCrossPath(trimmed, '.gemini', 'antigravity'),
    joinBatchCrossPath(trimmed, '.gemini', 'antigravity-cli')
  ];
}

function getBatchWslCacheMap(fsImpl) {
  const keyObj = (fsImpl && (typeof fsImpl === 'object' || typeof fsImpl === 'function')) ? fsImpl : fs;
  let cacheMap = BATCH_WSL_CACHE_BY_FS.get(keyObj);
  if (!cacheMap) {
    cacheMap = new Map();
    BATCH_WSL_CACHE_BY_FS.set(keyObj, cacheMap);
  }
  return cacheMap;
}

function collectControlledWslBatchAppDataDirsSync(options = {}, ctx = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.includeWsl === false || opts.enableWslBridge === false) return [];
  const platform = ctx.platform || opts.platform || process.platform;
  const env = ctx.env || opts.env || process.env || {};
  const fsImpl = ctx.fsImpl || opts.fs || fs;
  const sandboxMode = ctx.sandboxMode !== undefined ? Boolean(ctx.sandboxMode) : isTestOrSandboxMode(opts);
  const explicitEnable = opts.includeWsl === true || opts.enableWslBridge === true;
  if (!explicitEnable && String(env.AG_DISABLE_WSL_SCAN || '') === '1') return [];

  const probeHook = typeof opts.wslBridgeProbe === 'function'
    ? opts.wslBridgeProbe
    : (typeof opts._probeWslHostPaths === 'function' ? opts._probeWslHostPaths : null);
  const hasExplicitHomes = Array.isArray(opts.wslHomes) && opts.wslHomes.length > 0;
  const hasExplicitRoots = Array.isArray(opts.wslRoots) && opts.wslRoots.length > 0;
  const hasExplicitUncRoots = Array.isArray(opts.wslUncRoots) && opts.wslUncRoots.length > 0;
  const hasExplicitDistros = Array.isArray(opts.wslDistros) && opts.wslDistros.length > 0;
  const hasExplicitWinUsersRoot = typeof opts.winUsersRoot === 'string' && Boolean(opts.winUsersRoot.trim());
  const hasCustomFs = Boolean(opts.fs && opts.fs !== fs);

  const hasExplicitWslInputs = Boolean(
    explicitEnable
    || probeHook
    || hasExplicitHomes
    || hasExplicitRoots
    || hasExplicitUncRoots
    || hasExplicitDistros
    || hasExplicitWinUsersRoot
  );
  if (sandboxMode && !hasExplicitWslInputs && !hasCustomFs) {
    return [];
  }

  const out = [];
  const seen = new Set();
  const pushCandidate = (dirPath) => {
    if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return;
    const safe = assertSafeBatchDirectory(dirPath, 'appDataDir', opts);
    const key = normalizePathForCompare(safe, platform);
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(safe);
    }
  };

  const scanUserHomeGemini = (userHome) => {
    if (!userHome || typeof userHome !== 'string' || !userHome.trim()) return;
    const geminiDir = joinBatchCrossPath(userHome, '.gemini');
    if (!safeIsRealDirectorySync(geminiDir, fsImpl)) return;
    const agDir = joinBatchCrossPath(geminiDir, 'antigravity');
    const cliDir = joinBatchCrossPath(geminiDir, 'antigravity-cli');
    if (safeIsRealDirectorySync(agDir, fsImpl)) pushCandidate(agDir);
    if (safeIsRealDirectorySync(cliDir, fsImpl)) pushCandidate(cliDir);
  };

  const scanDistroRoot = (distroRoot, budgetExceeded) => {
    if (!distroRoot || budgetExceeded()) return;
    const homeRoot = joinBatchCrossPath(distroRoot, 'home');
    const userDirs = enumerateDirectChildDirectoriesSync(homeRoot, fsImpl, {
      maxEntries: MAX_BATCH_WSL_HOMES_PER_DISTRO,
      skipDotPrefixed: true
    });
    for (const userHome of userDirs) {
      if (budgetExceeded()) break;
      scanUserHomeGemini(userHome);
    }
    if (!budgetExceeded()) {
      const rootHome = joinBatchCrossPath(distroRoot, 'root');
      if (safeIsRealDirectorySync(rootHome, fsImpl)) {
        scanUserHomeGemini(rootHome);
      }
    }
  };

  if (hasExplicitHomes) {
    for (const rawHome of opts.wslHomes) {
      if (!rawHome || typeof rawHome !== 'string' || !rawHome.trim()) continue;
      assertSafeBatchDirectory(rawHome, 'appDataDir', opts);
      for (const cand of expandGeminiAppDataCandidatesFromHome(rawHome)) {
        if (safeIsRealDirectorySync(cand, fsImpl)) {
          pushCandidate(cand);
        }
      }
    }
  }

  if (hasExplicitRoots) {
    for (const rawDistroRoot of opts.wslRoots) {
      if (!rawDistroRoot || typeof rawDistroRoot !== 'string' || !rawDistroRoot.trim()) continue;
      const safeDistroRoot = assertSafeBatchDirectory(rawDistroRoot, 'appDataDir', opts);
      scanDistroRoot(safeDistroRoot, () => false);
    }
  }

  const probeFn = probeHook || (
    wslBridgeUtils && typeof wslBridgeUtils.probeWindowsHostPathsFromWsl === 'function'
      ? wslBridgeUtils.probeWindowsHostPathsFromWsl
      : null
  );
  const shouldRunLinuxHostBridgeProbe = Boolean(
    probeFn && (platform === 'linux' || probeHook || hasExplicitWinUsersRoot)
  );
  if (shouldRunLinuxHostBridgeProbe) {
    if (hasExplicitWinUsersRoot) {
      assertSafeBatchDirectory(opts.winUsersRoot, 'appDataDir', opts);
    }
    let probe = null;
    try {
      probe = probeFn({
        platform,
        env,
        homeDir: ctx.homeDir || opts.homeDir || undefined,
        fs: fsImpl,
        procVersion: opts.procVersion,
        mountPrefix: opts.mountPrefix,
        wslConfContent: opts.wslConfContent,
        systemDrive: opts.systemDrive,
        winUsersRoot: opts.winUsersRoot,
        noCache: opts.noCache
      });
    } catch {
      probe = null;
    }
    const isWslActive = Boolean(
      probe && (probe.runtime?.isWsl || probeHook || hasExplicitWinUsersRoot)
    );
    if (isWslActive) {
      if (typeof probe.winUserProfileWsl === 'string' && probe.winUserProfileWsl.trim()) {
        for (const cand of expandGeminiAppDataCandidatesFromHome(probe.winUserProfileWsl)) {
          if (safeIsRealDirectorySync(cand, fsImpl)) {
            pushCandidate(cand);
          }
        }
      }
      if (Array.isArray(probe.appDataDirs)) {
        for (const extraDir of probe.appDataDirs) {
          if (typeof extraDir === 'string' && extraDir.trim()) {
            pushCandidate(extraDir);
          }
        }
      }
    }
  }

  const allowUncScan = hasExplicitUncRoots
    || hasExplicitDistros
    || (platform === 'win32' && (!sandboxMode || hasCustomFs));
  if (allowUncScan) {
    const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    const uncRoots = hasExplicitUncRoots
      ? opts.wslUncRoots.map((r) => String(r || '').trim()).filter(Boolean)
      : ['\\\\wsl.localhost'];
    if (hasExplicitUncRoots) {
      for (const explicitUnc of uncRoots) {
        assertSafeBatchDirectory(explicitUnc, 'appDataDir', opts);
      }
    }
    const explicitDistros = hasExplicitDistros
      ? opts.wslDistros.map((d) => String(d || '').trim()).filter((d) => d && !IGNORED_BATCH_WSL_DISTRO_RE.test(d))
      : null;
    const ttlMs = Number.isFinite(Number(opts.wslCacheTtlMs)) && Number(opts.wslCacheTtlMs) >= 0
      ? Number(opts.wslCacheTtlMs)
      : DEFAULT_BATCH_WSL_CACHE_TTL_MS;
    const budgetMs = Number.isFinite(Number(opts.wslSyncBudgetMs)) && Number(opts.wslSyncBudgetMs) > 0
      ? Number(opts.wslSyncBudgetMs)
      : DEFAULT_BATCH_WSL_SYNC_BUDGET_MS;
    const cacheKey = `${platform}|${uncRoots.join(',')}|${explicitDistros ? explicitDistros.join(',') : '*'}`;
    const cacheMap = getBatchWslCacheMap(fsImpl);
    const nowMs = nowFn();

    if (!opts.forceWslRefresh && ttlMs > 0) {
      const cached = cacheMap.get(cacheKey);
      if (cached && cached.expiresAt > nowMs) {
        for (const cachedDir of cached.dirs) pushCandidate(cachedDir);
        return out;
      }
    }

    const beforeUncLen = out.length;
    const startedAt = nowFn();
    const budgetExceeded = () => (nowFn() - startedAt) >= budgetMs;

    for (const uncRoot of uncRoots) {
      if (budgetExceeded()) break;
      let distroNames = explicitDistros;
      if (!distroNames) {
        const distroDirs = enumerateDirectChildDirectoriesSync(uncRoot, fsImpl, {
          maxEntries: MAX_BATCH_WSL_DISTROS_SCAN,
          skipDotPrefixed: true
        });
        distroNames = distroDirs
          .map((d) => path.basename(d))
          .filter((name) => name && !IGNORED_BATCH_WSL_DISTRO_RE.test(name));
      }
      for (let i = 0; i < distroNames.length && i < MAX_BATCH_WSL_DISTROS_SCAN; i += 1) {
        if (budgetExceeded()) break;
        const distroRoot = joinBatchCrossPath(uncRoot, distroNames[i]);
        scanDistroRoot(distroRoot, budgetExceeded);
      }
    }

    if (ttlMs > 0) {
      cacheMap.set(cacheKey, {
        expiresAt: nowFn() + ttlMs,
        dirs: out.slice(beforeUncLen)
      });
    }
  }

  return out;
}

function isExplicitlyLockedBatchSandbox(options = {}) {
  if (!options || typeof options !== 'object') return false;
  if (options.strictAppDataDirs === true) return true;
  const hasExplicitAppData = Boolean(
    (typeof options.appDataDir === 'string' && options.appDataDir.trim())
    || (Array.isArray(options.appDataDirs) && options.appDataDirs.some((d) => typeof d === 'string' && d.trim()))
  );
  return Boolean(options.enforceSandbox === true && hasExplicitAppData);
}

function resolveBatchAppDataDirs(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform || process.platform;
  const fsImpl = opts.fs || fs;
  const sandboxMode = isTestOrSandboxMode(opts);
  const dirs = [];
  const seen = new Set();
  const cliBaseCandidates = [];
  const seenCliBases = new Set();

  const pushDir = (raw) => {
    if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
    const safe = assertSafeBatchDirectory(raw, 'appDataDir', opts);
    const key = normalizePathForCompare(safe, platform);
    if (key && !seen.has(key)) {
      seen.add(key);
      dirs.push(safe);
    }
    return safe;
  };

  const trackCliBase = (dirPath) => {
    if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return;
    const key = normalizePathForCompare(dirPath, platform);
    if (key && !seenCliBases.has(key)) {
      seenCliBases.add(key);
      cliBaseCandidates.push(dirPath);
    }
  };

  if (opts.appDataDir) {
    const added = pushDir(opts.appDataDir);
    if (added) trackCliBase(added);
  }
  if (Array.isArray(opts.appDataDirs)) {
    for (const d of opts.appDataDirs) {
      const added = pushDir(d);
      if (added) trackCliBase(added);
    }
  }

  if (isExplicitlyLockedBatchSandbox(opts)) {
    if (opts.strictAppDataDirs !== true && opts.includeCliProfiles !== false) {
      for (const cliBase of cliBaseCandidates) {
        for (const profileDir of discoverBatchCliProfileDirsSync(cliBase, fsImpl)) {
          pushDir(profileDir);
        }
      }
    }
    return dirs;
  }

  const hasCustomEnv = Boolean(opts.env && typeof opts.env === 'object');
  const envObj = hasCustomEnv ? opts.env : process.env;
  const allowedTempRoots = sandboxMode ? collectAllowedTempRoots(fsImpl, envObj) : [];
  const isInsideSandboxTemp = (candidatePath) => {
    if (!candidatePath || typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
    const resolved = path.resolve(candidatePath.trim());
    const realTarget = resolveNearestExistingRealPath(resolved, fsImpl);
    return allowedTempRoots.some(
      (tmpRoot) => isSameOrSubPath(resolved, tmpRoot) || isSameOrSubPath(realTarget, tmpRoot)
    );
  };

  const readCandidateEnvDir = (envKey) => {
    if (!envObj || typeof envObj[envKey] !== 'string') return '';
    const val = envObj[envKey].trim();
    if (!val) return '';
    if (envKey === 'JETSKI_APP_DATA_DIR' && !isAbsoluteBatchEnvPath(val)) {
      return '';
    }
    if (!sandboxMode) return val;
    const hostVal = typeof process.env[envKey] === 'string' ? process.env[envKey].trim() : '';
    if (hasCustomEnv && val !== hostVal) {
      return val;
    }
    return isInsideSandboxTemp(val) ? val : '';
  };

  const agDirEnv = readCandidateEnvDir('AG_DIR');
  const antigravityAppDataEnv = readCandidateEnvDir('ANTIGRAVITY_APP_DATA_DIR');
  const agCliDirEnv = readCandidateEnvDir('AG_CLI_DIR');
  const jetskiAppDataEnv = readCandidateEnvDir('JETSKI_APP_DATA_DIR');

  if (agDirEnv) pushDir(agDirEnv);
  if (antigravityAppDataEnv) pushDir(antigravityAppDataEnv);
  if (agCliDirEnv) {
    const addedCli = pushDir(agCliDirEnv);
    if (addedCli) trackCliBase(addedCli);
  }
  if (jetskiAppDataEnv) {
    const addedJetski = pushDir(jetskiAppDataEnv);
    if (addedJetski) trackCliBase(addedJetski);
  }

  let resolvedHome = '';
  if (typeof opts.homeDir === 'string' && opts.homeDir.trim()) {
    resolvedHome = opts.homeDir.trim();
  } else if (hasCustomEnv) {
    const rawEnvHome = String(envObj.USERPROFILE || envObj.HOME || '').trim();
    if (rawEnvHome) {
      if (!sandboxMode) {
        resolvedHome = rawEnvHome;
      } else {
        const hostHomeCandidates = [
          os.homedir(),
          process.env.USERPROFILE || '',
          process.env.HOME || ''
        ].map((p) => normalizePathForCompare(p, platform)).filter(Boolean);
        const rawHomeNorm = normalizePathForCompare(rawEnvHome, platform);
        if (!hostHomeCandidates.includes(rawHomeNorm) || isInsideSandboxTemp(rawEnvHome)) {
          resolvedHome = rawEnvHome;
        }
      }
    }
  } else if (!sandboxMode) {
    resolvedHome = String(os.homedir() || '').trim();
  }

  if (resolvedHome) {
    pushDir(path.join(resolvedHome, '.gemini', 'antigravity'));
    const homeCliDir = pushDir(path.join(resolvedHome, '.gemini', 'antigravity-cli'));
    if (homeCliDir) trackCliBase(homeCliDir);
  }

  if (typeof opts.cliProfilesDir === 'string' && opts.cliProfilesDir.trim()) {
    const safeProfilesRoot = assertSafeBatchDirectory(opts.cliProfilesDir, 'cliProfilesDir', opts);
    if (opts.includeCliProfiles !== false) {
      for (const profileDir of enumerateDirectChildDirectoriesSync(safeProfilesRoot, fsImpl, { maxEntries: 256, skipDotPrefixed: false })) {
        pushDir(profileDir);
      }
    }
  }

  if (opts.includeCliProfiles !== false) {
    for (const cliBase of cliBaseCandidates) {
      for (const profileDir of discoverBatchCliProfileDirsSync(cliBase, fsImpl)) {
        pushDir(profileDir);
      }
    }
  }

  const wslCandidates = collectControlledWslBatchAppDataDirsSync(opts, {
    platform,
    env: envObj,
    homeDir: resolvedHome,
    fsImpl,
    sandboxMode
  });
  for (const wslDir of wslCandidates) {
    const addedWsl = pushDir(wslDir);
    if (addedWsl && opts.includeCliProfiles !== false) {
      for (const wslProfileDir of discoverBatchCliProfileDirsSync(addedWsl, fsImpl)) {
        pushDir(wslProfileDir);
      }
    }
  }

  if (dirs.length === 0 && sandboxMode) {
    const err = new Error('安全铁律拦截：测试环境下必须显式传入位于 os.tmpdir() 内的隔离 appDataDir');
    err.code = 'SANDBOX_VIOLATION';
    throw err;
  }

  return dirs;
}

function hasCustomSyncJsonWriteOverride(fsImpl) {
  if (!fsImpl || fsImpl === fs) return false;
  const hasCustomSync =
    (typeof fsImpl.renameSync === 'function' && fsImpl.renameSync !== fs.renameSync) ||
    (typeof fsImpl.writeFileSync === 'function' && fsImpl.writeFileSync !== fs.writeFileSync);
  if (!hasCustomSync) return false;
  const hasCustomAsync = Boolean(
    fsImpl.promises &&
      ((typeof fsImpl.promises.rename === 'function' &&
        fsImpl.promises.rename !== fs.promises.rename) ||
        (typeof fsImpl.promises.writeFile === 'function' &&
          fsImpl.promises.writeFile !== fs.promises.writeFile))
  );
  return !hasCustomAsync;
}

function hasAsyncJsonWriteOps(fsImpl) {
  return Boolean(
    hasAsyncFsBackupOps(fsImpl) &&
      typeof fsImpl.promises.writeFile === 'function' &&
      typeof fsImpl.promises.stat === 'function' &&
      typeof fsImpl.promises.unlink === 'function' &&
      !hasCustomSyncJsonWriteOverride(fsImpl)
  );
}

async function safeWriteJsonBatchAsync(targetPath, data, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fsImpl = opts.fs || fs;
  if (!hasAsyncJsonWriteOps(fsImpl)) {
    return safeWriteJsonSync(targetPath, data, opts);
  }
  return safeWriteJsonAsync(targetPath, data, opts);
}

async function resolveNearestExistingRealPathAsync(targetPath, fsImpl = fs, realpathCache = null) {
  if (!hasAsyncFsPromises(fsImpl)) {
    return resolveNearestExistingRealPath(targetPath, fsImpl);
  }
  const fsp = fsImpl.promises;
  const initial = path.resolve(targetPath);
  if (realpathCache && realpathCache.has(initial)) {
    return realpathCache.get(initial);
  }
  let cur = initial;
  for (let depth = 0; depth < 32; depth += 1) {
    if (realpathCache && realpathCache.has(cur)) {
      const cached = realpathCache.get(cur);
      realpathCache.set(initial, cached);
      return cached;
    }
    try {
      if (typeof fsp.realpath === 'function') {
        const real = await fsp.realpath(cur);
        if (realpathCache) {
          realpathCache.set(cur, real);
          realpathCache.set(initial, real);
        }
        return real;
      }
      await fsp.lstat(cur);
      if (realpathCache) {
        realpathCache.set(cur, cur);
        realpathCache.set(initial, cur);
      }
      return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return initial;
}

async function collectAllowedTempRootsAsync(fsImpl = fs, realpathCache = null) {
  const roots = [];
  const pushRoot = async (raw) => {
    if (!raw || typeof raw !== 'string' || !raw.trim()) return;
    const resolved = path.resolve(raw.trim());
    if (!roots.includes(resolved)) roots.push(resolved);
    const real = await resolveNearestExistingRealPathAsync(resolved, fsImpl, realpathCache);
    if (real && !roots.includes(real)) roots.push(real);
  };
  await pushRoot(os.tmpdir());
  await pushRoot(process.env.TEMP);
  await pushRoot(process.env.TMP);
  await pushRoot(process.env.TMPDIR);
  return roots;
}

async function assertSafeBatchDirectoryAsync(
  targetDir,
  roleLabel,
  options = {},
  realpathCache = null
) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsPromises(fsImpl)) {
    return assertSafeBatchDirectory(targetDir, roleLabel, options);
  }
  if (!targetDir || typeof targetDir !== 'string' || !targetDir.trim()) {
    const err = new Error(`缺少有效的 ${roleLabel} 目录路径`);
    err.code = 'INVALID_DIRECTORY';
    throw err;
  }
  const resolved = path.resolve(targetDir.trim());
  const parsedRoot = path.parse(resolved).root;
  if (normalizePathForCompare(resolved) === normalizePathForCompare(parsedRoot)) {
    const err = new Error(`禁止将磁盘根目录作为 ${roleLabel}: ${resolved}`);
    err.code = 'UNSAFE_ROOT_DIRECTORY';
    throw err;
  }

  if (isTestOrSandboxMode(options)) {
    const realTarget = await resolveNearestExistingRealPathAsync(resolved, fsImpl, realpathCache);
    const realHome = await resolveNearestExistingRealPathAsync(os.homedir(), fsImpl, realpathCache);
    const forbiddenHostDirs = [
      path.join(realHome, '.gemini', 'antigravity'),
      path.join(realHome, '.gemini', 'antigravity-cli'),
      path.join(os.homedir(), '.gemini', 'antigravity'),
      path.join(os.homedir(), '.gemini', 'antigravity-cli')
    ];
    if (process.env.APPDATA) {
      forbiddenHostDirs.push(path.join(process.env.APPDATA, 'Antigravity'));
    }
    const allowedTempRoots = await collectAllowedTempRootsAsync(fsImpl, realpathCache);
    const insideAllowedTemp = allowedTempRoots.some(
      (tmpRoot) => isSameOrSubPath(resolved, tmpRoot) || isSameOrSubPath(realTarget, tmpRoot)
    );

    for (const hostDir of forbiddenHostDirs) {
      const hostInTemp = allowedTempRoots.some((tmpRoot) => isSameOrSubPath(hostDir, tmpRoot));
      if (!hostInTemp && (isSameOrSubPath(resolved, hostDir) || isSameOrSubPath(realTarget, hostDir))) {
        const err = new Error(`安全护栏拦截：测试态禁止访问宿主机真实会话目录 (${roleLabel}: ${resolved})`);
        err.code = 'SANDBOX_VIOLATION';
        throw err;
      }
    }

    if (!insideAllowedTemp) {
      const err = new Error(`安全铁律拦截：测试态 ${roleLabel} 必须位于 os.tmpdir() 隔离副本目录内 (${resolved})`);
      err.code = 'SANDBOX_VIOLATION';
      throw err;
    }
  }
  return resolved;
}

async function safeIsRealDirectoryAsync(targetPath, fsImpl = fs) {
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) return false;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return safeIsRealDirectorySync(targetPath, fsImpl);
  }
  const fsp = fsImpl.promises;
  try {
    const lst = await fsp.lstat(targetPath);
    if (lst && typeof lst.isSymbolicLink === 'function' && lst.isSymbolicLink()) return false;
    return Boolean(lst && typeof lst.isDirectory === 'function' && lst.isDirectory());
  } catch {
    return false;
  }
}

async function enumerateDirectChildDirectoriesAsync(parentDir, fsImpl = fs, options = {}) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return enumerateDirectChildDirectoriesSync(parentDir, fsImpl, options);
  }
  const fsp = fsImpl.promises;
  const maxEntries = Number.isFinite(Number(options.maxEntries)) && Number(options.maxEntries) > 0
    ? Number(options.maxEntries)
    : 256;
  const skipDotPrefixed = options.skipDotPrefixed !== false;
  if (!(await safeIsRealDirectoryAsync(parentDir, fsImpl))) return [];
  let entries;
  try {
    entries = await fsp.readdir(parentDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = [];
  for (const ent of Array.isArray(entries) ? entries : []) {
    const name = typeof ent === 'string' ? ent : ent && ent.name;
    if (!name || name === '.' || name === '..') continue;
    if (skipDotPrefixed && name.startsWith('.')) continue;
    names.push(name);
    if (names.length >= maxEntries) break;
  }
  names.sort((a, b) => a.localeCompare(b));
  const out = [];
  for (const name of names) {
    const childDir = joinBatchCrossPath(parentDir, name);
    if (await safeIsRealDirectoryAsync(childDir, fsImpl)) {
      out.push(childDir);
    }
  }
  return out;
}

async function discoverBatchCliProfileDirsAsync(cliBaseDir, fsImpl = fs) {
  if (!cliBaseDir || typeof cliBaseDir !== 'string' || !cliBaseDir.trim()) return [];
  const baseTrimmed = cliBaseDir.trim();
  const normalizedBase = isWindowsUncBatchPath(baseTrimmed)
    ? path.win32.normalize(baseTrimmed).replace(/[\\/]+$/, '')
    : path.resolve(baseTrimmed);
  const profilesRoot = joinBatchCrossPath(normalizedBase, 'profiles');
  return enumerateDirectChildDirectoriesAsync(profilesRoot, fsImpl, {
    maxEntries: 256,
    skipDotPrefixed: false
  });
}

async function resolveBatchStateDirAsync(options = {}, realpathCache = null) {
  const explicit = options.stateDir || options.storageDir || options.dataDir || '';
  if (typeof explicit === 'string' && explicit.trim()) {
    return assertSafeBatchDirectoryAsync(explicit, 'stateDir', options, realpathCache);
  }
  const env = options.env || process.env || {};
  const envState = typeof env.AG_METER_STATE_DIR === 'string' ? env.AG_METER_STATE_DIR.trim() : '';
  if (envState) {
    return assertSafeBatchDirectoryAsync(envState, 'stateDir', options, realpathCache);
  }
  const standardStateDir = computeStandardDefaultStateDir(options);
  return assertSafeBatchDirectoryAsync(standardStateDir, 'stateDir', options, realpathCache);
}

async function resolveBatchAppDataDirsAsync(options = {}, realpathCache = null) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform || process.platform;
  const fsImpl = opts.fs || fs;
  const sandboxMode = isTestOrSandboxMode(opts);
  const dirs = [];
  const seen = new Set();
  const cliBaseCandidates = [];
  const seenCliBases = new Set();

  const pushDir = async (raw) => {
    if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
    const safe = await assertSafeBatchDirectoryAsync(raw, 'appDataDir', opts, realpathCache);
    const key = normalizePathForCompare(safe, platform);
    if (key && !seen.has(key)) {
      seen.add(key);
      dirs.push(safe);
    }
    return safe;
  };

  const trackCliBase = (dirPath) => {
    if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return;
    const key = normalizePathForCompare(dirPath, platform);
    if (key && !seenCliBases.has(key)) {
      seenCliBases.add(key);
      cliBaseCandidates.push(dirPath);
    }
  };

  if (opts.appDataDir) {
    const added = await pushDir(opts.appDataDir);
    if (added) trackCliBase(added);
  }
  if (Array.isArray(opts.appDataDirs)) {
    for (const d of opts.appDataDirs) {
      const added = await pushDir(d);
      if (added) trackCliBase(added);
    }
  }

  if (isExplicitlyLockedBatchSandbox(opts)) {
    if (opts.strictAppDataDirs !== true && opts.includeCliProfiles !== false) {
      for (const cliBase of cliBaseCandidates) {
        const profileDirs = await discoverBatchCliProfileDirsAsync(cliBase, fsImpl);
        for (const profileDir of profileDirs) {
          await pushDir(profileDir);
        }
      }
    }
    return dirs;
  }

  const hasCustomEnv = Boolean(opts.env && typeof opts.env === 'object');
  const envObj = hasCustomEnv ? opts.env : process.env;
  const allowedTempRoots = sandboxMode
    ? await collectAllowedTempRootsAsync(fsImpl, realpathCache, envObj)
    : [];
  const isInsideSandboxTemp = async (candidatePath) => {
    if (!candidatePath || typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
    const resolved = path.resolve(candidatePath.trim());
    const realTarget = await resolveNearestExistingRealPathAsync(resolved, fsImpl, realpathCache);
    return allowedTempRoots.some(
      (tmpRoot) => isSameOrSubPath(resolved, tmpRoot) || isSameOrSubPath(realTarget, tmpRoot)
    );
  };

  const readCandidateEnvDir = async (envKey) => {
    if (!envObj || typeof envObj[envKey] !== 'string') return '';
    const val = envObj[envKey].trim();
    if (!val) return '';
    if (envKey === 'JETSKI_APP_DATA_DIR' && !isAbsoluteBatchEnvPath(val)) {
      return '';
    }
    if (!sandboxMode) return val;
    const hostVal = typeof process.env[envKey] === 'string' ? process.env[envKey].trim() : '';
    if (hasCustomEnv && val !== hostVal) {
      return val;
    }
    return (await isInsideSandboxTemp(val)) ? val : '';
  };

  const agDirEnv = await readCandidateEnvDir('AG_DIR');
  const antigravityAppDataEnv = await readCandidateEnvDir('ANTIGRAVITY_APP_DATA_DIR');
  const agCliDirEnv = await readCandidateEnvDir('AG_CLI_DIR');
  const jetskiAppDataEnv = await readCandidateEnvDir('JETSKI_APP_DATA_DIR');

  if (agDirEnv) await pushDir(agDirEnv);
  if (antigravityAppDataEnv) await pushDir(antigravityAppDataEnv);
  if (agCliDirEnv) {
    const addedCli = await pushDir(agCliDirEnv);
    if (addedCli) trackCliBase(addedCli);
  }
  if (jetskiAppDataEnv) {
    const addedJetski = await pushDir(jetskiAppDataEnv);
    if (addedJetski) trackCliBase(addedJetski);
  }

  let resolvedHome = '';
  if (typeof opts.homeDir === 'string' && opts.homeDir.trim()) {
    resolvedHome = opts.homeDir.trim();
  } else if (hasCustomEnv) {
    const rawEnvHome = String(envObj.USERPROFILE || envObj.HOME || '').trim();
    if (rawEnvHome) {
      if (!sandboxMode) {
        resolvedHome = rawEnvHome;
      } else {
        const hostHomeCandidates = [
          os.homedir(),
          process.env.USERPROFILE || '',
          process.env.HOME || ''
        ].map((p) => normalizePathForCompare(p, platform)).filter(Boolean);
        const rawHomeNorm = normalizePathForCompare(rawEnvHome, platform);
        if (!hostHomeCandidates.includes(rawHomeNorm) || (await isInsideSandboxTemp(rawEnvHome))) {
          resolvedHome = rawEnvHome;
        }
      }
    }
  } else if (!sandboxMode) {
    resolvedHome = String(os.homedir() || '').trim();
  }

  if (resolvedHome) {
    await pushDir(path.join(resolvedHome, '.gemini', 'antigravity'));
    const homeCliDir = await pushDir(path.join(resolvedHome, '.gemini', 'antigravity-cli'));
    if (homeCliDir) trackCliBase(homeCliDir);
  }

  if (typeof opts.cliProfilesDir === 'string' && opts.cliProfilesDir.trim()) {
    const safeProfilesRoot = await assertSafeBatchDirectoryAsync(
      opts.cliProfilesDir,
      'cliProfilesDir',
      opts,
      realpathCache
    );
    if (opts.includeCliProfiles !== false) {
      const profileDirs = await enumerateDirectChildDirectoriesAsync(safeProfilesRoot, fsImpl, {
        maxEntries: 256,
        skipDotPrefixed: false
      });
      for (const profileDir of profileDirs) {
        await pushDir(profileDir);
      }
    }
  }

  if (opts.includeCliProfiles !== false) {
    for (const cliBase of cliBaseCandidates) {
      const profileDirs = await discoverBatchCliProfileDirsAsync(cliBase, fsImpl);
      for (const profileDir of profileDirs) {
        await pushDir(profileDir);
      }
    }
  }

  const wslCandidates = collectControlledWslBatchAppDataDirsSync(opts, {
    platform,
    env: envObj,
    homeDir: resolvedHome,
    fsImpl,
    sandboxMode
  });
  for (const wslDir of wslCandidates) {
    const addedWsl = await pushDir(wslDir);
    if (addedWsl && opts.includeCliProfiles !== false) {
      const wslProfileDirs = await discoverBatchCliProfileDirsAsync(addedWsl, fsImpl);
      for (const wslProfileDir of wslProfileDirs) {
        await pushDir(wslProfileDir);
      }
    }
  }

  if (dirs.length === 0 && sandboxMode) {
    const err = new Error('安全铁律拦截：测试环境下必须显式传入位于 os.tmpdir() 内的隔离 appDataDir');
    err.code = 'SANDBOX_VIOLATION';
    throw err;
  }

  return dirs;
}

function normalizeSessionIdList(rawIds) {
  if (!Array.isArray(rawIds)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawIds) {
    const sid = String(raw ?? '').trim();
    if (!sid) continue;
    if (!isValidConversationId(sid)) {
      const err = new Error(`非法会话 ID: ${sid}`);
      err.code = 'INVALID_SESSION_ID';
      throw err;
    }
    if (!seen.has(sid)) {
      seen.add(sid);
      out.push(sid);
    }
  }
  return out;
}

function normalizeUserTag(rawTag, options = {}) {
  if (typeof rawTag !== 'string' && typeof rawTag !== 'number') return '';
  let clean = String(rawTag)
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .trim()
    .replace(/^#+/, '')
    .trim()
    .replace(/\s+/g, '-');
  if (!clean) return '';
  if (options.preserveCase !== true) {
    clean = clean.toLowerCase();
  }
  if (clean.length > 64) {
    clean = clean.slice(0, 64);
  }
  return clean;
}

function normalizeUserTagList(rawInput, options = {}) {
  let items = [];
  if (Array.isArray(rawInput)) {
    items = rawInput;
  } else if (typeof rawInput === 'string') {
    items = rawInput.split(/[\s,，;；]+/).filter(Boolean);
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const tag = normalizeUserTag(item, options);
    if (!tag) continue;
    const dedupeKey = tag.toLowerCase();
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      out.push(tag);
    }
  }
  return out;
}

function formatHashtag(tag) {
  const norm = normalizeUserTag(tag, { preserveCase: true });
  return norm ? `#${norm}` : '';
}

function stripControlChars(raw) {
  return String(raw == null ? '' : raw).replace(/[\x00-\x1f\x7f]+/g, '');
}

function normalizeProjectBinding(rawProject, explicitName = '') {
  const raw = stripControlChars(rawProject).trim();
  if (!raw) {
    return { projectUri: '', workspaceRoot: '', projectName: '' };
  }
  let projectUri = '';
  let workspaceRoot = '';

  if (/^file:\/\//i.test(raw)) {
    projectUri = raw.replace(/\/+$/, '');
    try {
      workspaceRoot = stripControlChars(fileURLToPath(raw)).trim();
      projectUri = pathToFileURL(workspaceRoot).href.replace(/\/+$/, '');
    } catch {
      workspaceRoot = stripControlChars(raw.replace(/^file:\/\/\/?/i, '')).trim();
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    projectUri = raw.replace(/\/+$/, '');
    workspaceRoot = raw;
  } else {
    workspaceRoot = path.resolve(raw);
    projectUri = pathToFileURL(workspaceRoot).href.replace(/\/+$/, '');
  }

  let derivedName = stripControlChars(explicitName).trim();
  if (!derivedName) {
    const cleanSource = workspaceRoot || projectUri;
    const parts = cleanSource.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
    if (parts.length > 0) {
      let lastPart = parts[parts.length - 1];
      try {
        lastPart = decodeURIComponent(lastPart);
      } catch { }
      derivedName = stripControlChars(lastPart).trim();
    } else {
      derivedName = stripControlChars(cleanSource).trim();
    }
  }

  return {
    projectUri: stripControlChars(projectUri).trim(),
    workspaceRoot: stripControlChars(workspaceRoot).trim(),
    projectName: derivedName
  };
}

function computeFileSha256Sync(filePath, fsImpl = fs) {
  const fd = fsImpl.openSync(filePath, 'r');
  try {
    const st = fsImpl.fstatSync(fd);
    if (!st.isFile()) {
      const err = new Error(`目标不是普通文件: ${filePath}`);
      err.code = 'NOT_REGULAR_FILE';
      throw err;
    }
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let offset = 0;
    let totalRead = 0;
    while (true) {
      const bytesRead = fsImpl.readSync(fd, buf, 0, STREAM_CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === STREAM_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
      offset += bytesRead;
      totalRead += bytesRead;
    }
    if (totalRead !== st.size) {
      const err = new Error(`读取文件字节数与元数据不一致 (${filePath}: read=${totalRead}, stat=${st.size})`);
      err.code = 'SHORT_FILE_READ';
      throw err;
    }
    return {
      sha256: hash.digest('hex'),
      size: totalRead,
      mode: st.mode,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs
    };
  } finally {
    try { fsImpl.closeSync(fd); } catch { }
  }
}

function copyFileWithSha256VerifySync(srcPath, destPath, expectedEntry, fsImpl = fs) {
  const parentDir = path.dirname(destPath);
  fsImpl.mkdirSync(parentDir, { recursive: true });

  const readFd = fsImpl.openSync(srcPath, 'r');
  let writeFd = null;
  try {
    writeFd = fsImpl.openSync(destPath, 'w', expectedEntry?.mode || 0o666);
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let readOffset = 0;
    while (true) {
      const bytesRead = fsImpl.readSync(readFd, buf, 0, STREAM_CHUNK_BYTES, readOffset);
      if (bytesRead <= 0) break;
      let writtenOffset = 0;
      while (writtenOffset < bytesRead) {
        const w = fsImpl.writeSync(writeFd, buf, writtenOffset, bytesRead - writtenOffset);
        writtenOffset += w;
      }
      readOffset += bytesRead;
    }
  } finally {
    if (writeFd !== null) {
      try { fsImpl.closeSync(writeFd); } catch { }
    }
    try { fsImpl.closeSync(readFd); } catch { }
  }

  if (expectedEntry && Number.isFinite(expectedEntry.mtimeMs)) {
    try {
      const mtimeSec = expectedEntry.mtimeMs / 1000;
      fsImpl.utimesSync(destPath, mtimeSec, mtimeSec);
    } catch { }
  }

  const verified = computeFileSha256Sync(destPath, fsImpl);
  if (expectedEntry) {
    if (verified.size !== expectedEntry.size || verified.sha256 !== expectedEntry.sha256) {
      const err = new Error(
        `文件复制后 SHA-256 完整性校验失败 (${destPath}): expected=${expectedEntry.size}/${expectedEntry.sha256}, actual=${verified.size}/${verified.sha256}`
      );
      err.code = 'SHA256_VERIFY_MISMATCH';
      throw err;
    }
  }
  return verified;
}

function scanDirectoryManifestSync(rootDir, fsImpl = fs, options = {}) {
  const ignoreTmp = options.ignoreAtomicTmp === true;
  if (!fsImpl.existsSync(rootDir)) {
    return {
      exists: false,
      files: [],
      emptyDirs: [],
      fileCount: 0,
      totalBytes: 0
    };
  }
  const rootStat = fsImpl.lstatSync(rootDir);
  if (rootStat.isSymbolicLink()) {
    const err = new Error(`安全拦截：拒绝操作符号链接会话目录 (${rootDir})`);
    err.code = 'SYMLINK_BLOCKED';
    throw err;
  }
  if (!rootStat.isDirectory()) {
    const err = new Error(`目标会话路径不是目录: ${rootDir}`);
    err.code = 'NOT_A_DIRECTORY';
    throw err;
  }

  const files = [];
  const emptyDirs = [];
  let totalBytes = 0;

  function walk(currentDir, relPrefix) {
    const entries = fsImpl.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    let keptChildren = 0;

    for (const ent of entries) {
      const name = ent.name;
      if (ignoreTmp && /^\..+\.[0-9a-f]{8}\.tmp$/i.test(name)) {
        continue;
      }
      const absPath = path.join(currentDir, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const lst = fsImpl.lstatSync(absPath);
      if (lst.isSymbolicLink()) {
        const err = new Error(`安全拦截：会话目录内包含非法符号链接 (${absPath})`);
        err.code = 'SYMLINK_BLOCKED';
        throw err;
      }
      keptChildren += 1;
      if (lst.isDirectory()) {
        walk(absPath, relPosix);
      } else if (lst.isFile()) {
        const digest = computeFileSha256Sync(absPath, fsImpl);
        files.push({
          relPath: relPosix,
          size: digest.size,
          sha256: digest.sha256,
          mode: digest.mode,
          mtimeMs: digest.mtimeMs,
          ctimeMs: digest.ctimeMs
        });
        totalBytes += digest.size;
      }
    }

    if (keptChildren === 0 && relPrefix) {
      emptyDirs.push(relPrefix);
    }
  }

  walk(rootDir, '');
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  emptyDirs.sort((a, b) => a.localeCompare(b));

  return {
    exists: true,
    files,
    emptyDirs,
    fileCount: files.length,
    totalBytes
  };
}

const ATOMIC_TMP_FILENAME_RE = /^\..+\.[0-9a-f]{8}\.tmp$/i;

function hasAsyncFsPromises(fsImpl) {
  return Boolean(
    fsImpl
    && fsImpl.promises
    && typeof fsImpl.promises.lstat === 'function'
    && typeof fsImpl.promises.readdir === 'function'
  );
}

function hasAsyncFsBackupOps(fsImpl) {
  return Boolean(
    hasAsyncFsPromises(fsImpl) &&
      typeof fsImpl.promises.open === 'function' &&
      typeof fsImpl.promises.mkdir === 'function' &&
      typeof fsImpl.promises.rename === 'function' &&
      typeof fsImpl.promises.rm === 'function' &&
      typeof fsImpl.promises.readFile === 'function'
  );
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runWithConcurrency(items, concurrency, workerFn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  let nextIdx = 0;
  let aborted = false;
  let firstError = null;

  async function worker() {
    while (!aborted && nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      try {
        results[idx] = await workerFn(items[idx], idx);
      } catch (err) {
        if (!aborted) {
          aborted = true;
          firstError = err;
        }
        return;
      }
    }
  }

  await Promise.allSettled(Array.from({ length: limit }, () => worker()));
  if (aborted) {
    throw firstError;
  }
  return results;
}

function assertSafeManifestRelPath(rawRelPath, rootDir, kind = 'entry') {
  const rel = String(rawRelPath || '');
  if (
    !rel
    || /[\x00-\x1f\x7f]/.test(rel)
    || path.isAbsolute(rel)
    || /^[a-zA-Z]:/.test(rel)
    || rel.includes('\\')
  ) {
    const err = new Error(`清单相对路径越界拦截 (${kind}): ${rel}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const segments = rel.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    const err = new Error(`清单相对路径包含非法段 (${kind}): ${rel}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const resolvedRoot = path.resolve(String(rootDir || ''));
  const absPath = path.resolve(resolvedRoot, ...segments);
  if (
    !isSameOrSubPath(absPath, resolvedRoot)
    || normalizePathForCompare(absPath) === normalizePathForCompare(resolvedRoot)
  ) {
    const err = new Error(`清单路径越界拦截 (${kind}): ${absPath}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  return { normalizedRel: segments.join('/'), absPath, segments };
}

function normalizeAndValidateManifestEmptyDirs(expectedEmptyDirs, targetDir) {
  const list = Array.isArray(expectedEmptyDirs) ? expectedEmptyDirs : [];
  const seen = new Set();
  const normalized = [];
  for (const rawRel of list) {
    const checked = assertSafeManifestRelPath(rawRel, targetDir, 'emptyDir');
    if (seen.has(checked.normalizedRel)) {
      const err = new Error(`清单包含重复的空目录条目: ${checked.normalizedRel}`);
      err.code = 'MANIFEST_CORRUPTED';
      throw err;
    }
    seen.add(checked.normalizedRel);
    normalized.push(checked);
  }
  normalized.sort((a, b) => a.normalizedRel.localeCompare(b.normalizedRel));
  return normalized;
}

function normalizeAndValidateManifestFiles(expectedFiles, targetDir) {
  const list = Array.isArray(expectedFiles) ? expectedFiles : [];
  const seen = new Set();
  for (const entry of list) {
    const checked = assertSafeManifestRelPath(entry?.relPath, targetDir, 'file');
    if (seen.has(checked.normalizedRel)) {
      const err = new Error(`清单包含重复的文件条目: ${checked.normalizedRel}`);
      err.code = 'MANIFEST_CORRUPTED';
      throw err;
    }
    seen.add(checked.normalizedRel);
  }
}

async function lstatWithHighResAsync(fsp, targetPath) {
  try {
    const big = await fsp.lstat(targetPath, { bigint: true });
    if (big && typeof big.isDirectory === 'function') {
      return {
        isSymbolicLink: () => big.isSymbolicLink(),
        isDirectory: () => big.isDirectory(),
        isFile: () => big.isFile(),
        size: Number(big.size) || 0,
        mode: Number(big.mode) || 0,
        mtimeMs: Number(big.mtimeMs),
        ctimeMs: Number(big.ctimeMs),
        mtimeNs: typeof big.mtimeNs === 'bigint' ? big.mtimeNs.toString() : null,
        ctimeNs: typeof big.ctimeNs === 'bigint' ? big.ctimeNs.toString() : null
      };
    }
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EIO')) {
      throw err;
    }
  }
  const st = await fsp.lstat(targetPath);
  return {
    isSymbolicLink: () => st.isSymbolicLink(),
    isDirectory: () => st.isDirectory(),
    isFile: () => st.isFile(),
    size: Number(st.size) || 0,
    mode: Number(st.mode) || 0,
    mtimeMs: Number(st.mtimeMs),
    ctimeMs: Number(st.ctimeMs),
    mtimeNs: null,
    ctimeNs: null
  };
}

function lstatWithHighResSync(fsImpl, targetPath) {
  try {
    const big = fsImpl.lstatSync(targetPath, { bigint: true });
    if (big && typeof big.isDirectory === 'function') {
      return {
        isSymbolicLink: () => big.isSymbolicLink(),
        isDirectory: () => big.isDirectory(),
        isFile: () => big.isFile(),
        size: Number(big.size) || 0,
        mode: Number(big.mode) || 0,
        mtimeMs: Number(big.mtimeMs),
        ctimeMs: Number(big.ctimeMs),
        mtimeNs: typeof big.mtimeNs === 'bigint' ? big.mtimeNs.toString() : null,
        ctimeNs: typeof big.ctimeNs === 'bigint' ? big.ctimeNs.toString() : null
      };
    }
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EIO')) {
      throw err;
    }
  }
  const st = fsImpl.lstatSync(targetPath);
  return {
    isSymbolicLink: () => st.isSymbolicLink(),
    isDirectory: () => st.isDirectory(),
    isFile: () => st.isFile(),
    size: Number(st.size) || 0,
    mode: Number(st.mode) || 0,
    mtimeMs: Number(st.mtimeMs),
    ctimeMs: Number(st.ctimeMs),
    mtimeNs: null,
    ctimeNs: null
  };
}

async function computeFileSha256Async(filePath, fsImpl = fs) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return computeFileSha256Sync(filePath, fsImpl);
  }
  const fsp = fsImpl.promises;
  const fh = await fsp.open(filePath, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      const err = new Error(`目标不是普通文件: ${filePath}`);
      err.code = 'NOT_REGULAR_FILE';
      throw err;
    }
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let offset = 0;
    let totalRead = 0;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, STREAM_CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === STREAM_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
      offset += bytesRead;
      totalRead += bytesRead;
    }
    if (totalRead !== st.size) {
      const err = new Error(`读取文件字节数与元数据不一致 (${filePath}: read=${totalRead}, stat=${st.size})`);
      err.code = 'SHORT_FILE_READ';
      throw err;
    }
    return {
      sha256: hash.digest('hex'),
      size: totalRead,
      mode: st.mode,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs
    };
  } finally {
    try {
      await fh.close();
    } catch {}
  }
}

async function streamCopyAndHashFileAsync(srcPath, destPath, expectedEntry = null, fsImpl = fs) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return copyFileWithSha256VerifySync(srcPath, destPath, expectedEntry, fsImpl);
  }
  const fsp = fsImpl.promises;
  const parentDir = path.dirname(destPath);
  await fsp.mkdir(parentDir, { recursive: true });

  const readFh = await fsp.open(srcPath, 'r');
  let writeFh = null;
  let st = null;
  let totalRead = 0;
  let sha256 = '';
  try {
    st = await readFh.stat();
    if (!st.isFile()) {
      const err = new Error(`目标不是普通文件: ${srcPath}`);
      err.code = 'NOT_REGULAR_FILE';
      throw err;
    }
    const mode =
      expectedEntry && Number.isFinite(expectedEntry.mode) ? expectedEntry.mode : st.mode || 0o666;
    writeFh = await fsp.open(destPath, 'w', mode);
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let readOffset = 0;
    while (true) {
      const { bytesRead } = await readFh.read(buf, 0, STREAM_CHUNK_BYTES, readOffset);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === STREAM_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
      let writtenOffset = 0;
      while (writtenOffset < bytesRead) {
        const { bytesWritten } = await writeFh.write(buf, writtenOffset, bytesRead - writtenOffset);
        writtenOffset += bytesWritten;
      }
      readOffset += bytesRead;
      totalRead += bytesRead;
    }
    if (totalRead !== st.size) {
      const err = new Error(
        `读取文件字节数与元数据不一致 (${srcPath}: read=${totalRead}, stat=${st.size})`
      );
      err.code = 'SHORT_FILE_READ';
      throw err;
    }
    sha256 = hash.digest('hex');
  } finally {
    if (writeFh !== null) {
      try {
        await writeFh.close();
      } catch {}
    }
    try {
      await readFh.close();
    } catch {}
  }

  const mtimeMs =
    expectedEntry && Number.isFinite(expectedEntry.mtimeMs) ? expectedEntry.mtimeMs : st.mtimeMs;
  if (Number.isFinite(mtimeMs) && typeof fsp.utimes === 'function') {
    try {
      const mtimeSec = mtimeMs / 1000;
      await fsp.utimes(destPath, mtimeSec, mtimeSec);
    } catch {}
  }

  if (expectedEntry) {
    if (totalRead !== expectedEntry.size || sha256 !== expectedEntry.sha256) {
      const err = new Error(
        `逐文件 SHA-256 完整性校验失败 (${srcPath}): expected=${expectedEntry.size}/${expectedEntry.sha256}, actual=${totalRead}/${sha256}`
      );
      err.code = 'SHA256_INTEGRITY_MISMATCH';
      throw err;
    }
  }

  return {
    sha256,
    size: totalRead,
    mode: st.mode,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs
  };
}

async function walkDirectoryEntriesAsync(rootDir, fsImpl = fs, options = {}) {
  const fsp = fsImpl.promises;
  const ignoreTmp = options.ignoreAtomicTmp === true;
  let rootStat;
  try {
    rootStat = await fsp.lstat(rootDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return {
        exists: false,
        files: [],
        emptyDirs: []
      };
    }
    throw err;
  }
  if (rootStat.isSymbolicLink()) {
    const err = new Error(`安全拦截：拒绝操作符号链接会话目录 (${rootDir})`);
    err.code = 'SYMLINK_BLOCKED';
    throw err;
  }
  if (!rootStat.isDirectory()) {
    const err = new Error(`目标会话路径不是目录: ${rootDir}`);
    err.code = 'NOT_A_DIRECTORY';
    throw err;
  }

  const files = [];
  const emptyDirs = [];

  async function walk(currentDir, relPrefix) {
    const entries = await fsp.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => {
      const an = typeof a === 'string' ? a : a.name;
      const bn = typeof b === 'string' ? b : b.name;
      return an.localeCompare(bn);
    });
    const filtered = [];
    for (const ent of entries) {
      const name = typeof ent === 'string' ? ent : ent.name;
      if (ignoreTmp && ATOMIC_TMP_FILENAME_RE.test(name)) {
        continue;
      }
      filtered.push({
        name,
        absPath: path.join(currentDir, name),
        relPosix: relPrefix ? `${relPrefix}/${name}` : name
      });
    }

    if (filtered.length === 0) {
      if (relPrefix) emptyDirs.push(relPrefix);
      return;
    }

    const stats = await runWithConcurrency(filtered, ASYNC_FILE_CONCURRENCY, (item) =>
      lstatWithHighResAsync(fsp, item.absPath)
    );
    const subDirs = [];
    let keptChildren = 0;
    for (let i = 0; i < filtered.length; i += 1) {
      const item = filtered[i];
      const lst = stats[i];
      if (lst.isSymbolicLink()) {
        const err = new Error(`安全拦截：会话目录内包含非法符号链接 (${item.absPath})`);
        err.code = 'SYMLINK_BLOCKED';
        throw err;
      }
      keptChildren += 1;
      if (lst.isDirectory()) {
        subDirs.push(item);
      } else if (lst.isFile()) {
        files.push({
          relPath: item.relPosix,
          absPath: item.absPath,
          size: Number(lst.size) || 0,
          mode: lst.mode,
          mtimeMs: lst.mtimeMs,
          ctimeMs: lst.ctimeMs,
          mtimeNs: lst.mtimeNs,
          ctimeNs: lst.ctimeNs
        });
      }
    }

    if (keptChildren === 0 && relPrefix) {
      emptyDirs.push(relPrefix);
    }
    for (const sub of subDirs) {
      await walk(sub.absPath, sub.relPosix);
    }
  }

  await walk(rootDir, '');
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  emptyDirs.sort((a, b) => a.localeCompare(b));

  return {
    exists: true,
    files,
    emptyDirs
  };
}

async function verifyDirectoryMatchesManifestAsync(targetDir, expectedManifest, fsImpl = fs) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return verifyDirectoryMatchesManifestSync(targetDir, expectedManifest, fsImpl);
  }
  const fsp = fsImpl.promises;
  if (!expectedManifest.exists) {
    let existsOnDisk = true;
    try {
      await fsp.lstat(targetDir);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        existsOnDisk = false;
      } else {
        throw err;
      }
    }
    if (existsOnDisk) {
      const err = new Error(`预期不存在的会话目录在磁盘上残留: ${targetDir}`);
      err.code = 'UNEXPECTED_DIR_EXISTS';
      throw err;
    }
    return { ok: true, verifiedFileCount: 0, totalBytes: 0 };
  }

  const expectedFiles = Array.isArray(expectedManifest.files) ? expectedManifest.files : [];
  normalizeAndValidateManifestFiles(expectedFiles, targetDir);
  const validatedEmptyDirs = normalizeAndValidateManifestEmptyDirs(
    expectedManifest.emptyDirs,
    targetDir
  );

  const walked = await walkDirectoryEntriesAsync(targetDir, fsImpl);
  if (!walked.exists) {
    const err = new Error(`会话目录缺失，校验未通过: ${targetDir}`);
    err.code = 'MISSING_TARGET_DIR';
    throw err;
  }

  if (walked.files.length !== expectedFiles.length) {
    const err = new Error(
      `会话目录文件数量不一致 (${targetDir}): expected=${expectedFiles.length}, actual=${walked.files.length}`
    );
    err.code = 'FILE_COUNT_MISMATCH';
    throw err;
  }

  for (let i = 0; i < expectedFiles.length; i += 1) {
    const exp = expectedFiles[i];
    const act = walked.files[i];
    if (act.relPath !== exp.relPath) {
      const err = new Error(
        `逐文件 SHA-256 完整性校验失败 (${targetDir}/${exp.relPath}): expected=${exp.size}/${exp.sha256}, actual=${act.relPath}:${act.size}/<path_mismatch>`
      );
      err.code = 'SHA256_INTEGRITY_MISMATCH';
      throw err;
    }
  }

  const digests = await runWithConcurrency(walked.files, ASYNC_FILE_CONCURRENCY, (file) =>
    computeFileSha256Async(file.absPath, fsImpl)
  );

  let totalBytes = 0;
  for (let i = 0; i < expectedFiles.length; i += 1) {
    const exp = expectedFiles[i];
    const actFile = walked.files[i];
    const digest = digests[i];
    if (
      actFile.relPath !== exp.relPath ||
      digest.size !== exp.size ||
      digest.sha256 !== exp.sha256
    ) {
      const err = new Error(
        `逐文件 SHA-256 完整性校验失败 (${targetDir}/${exp.relPath}): expected=${exp.size}/${exp.sha256}, actual=${actFile.relPath}:${digest.size}/${digest.sha256}`
      );
      err.code = 'SHA256_INTEGRITY_MISMATCH';
      throw err;
    }
    totalBytes += digest.size;
  }

  const actualEmptyDirs = Array.isArray(walked.emptyDirs) ? walked.emptyDirs : [];
  if (actualEmptyDirs.length !== validatedEmptyDirs.length) {
    const err = new Error(
      `空子目录结构数量不一致 (${targetDir}): expected=${validatedEmptyDirs.length}, actual=${actualEmptyDirs.length}`
    );
    err.code = 'EMPTY_DIR_MISMATCH';
    throw err;
  }
  for (let i = 0; i < validatedEmptyDirs.length; i += 1) {
    const expEmpty = validatedEmptyDirs[i];
    if (actualEmptyDirs[i] !== expEmpty.normalizedRel) {
      const err = new Error(
        `空子目录结构不匹配 (${targetDir}): expected=${expEmpty.normalizedRel}, actual=${actualEmptyDirs[i]}`
      );
      err.code = 'EMPTY_DIR_MISMATCH';
      throw err;
    }
    let st;
    try {
      st = await fsp.lstat(expEmpty.absPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const missingErr = new Error(`空子目录结构缺失 (${expEmpty.absPath})`);
        missingErr.code = 'EMPTY_DIR_MISSING';
        throw missingErr;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      const symErr = new Error(`安全拦截：空子目录为符号链接 (${expEmpty.absPath})`);
      symErr.code = 'SYMLINK_BLOCKED';
      throw symErr;
    }
    if (!st.isDirectory()) {
      const dirErr = new Error(`空子目录条目不是目录 (${expEmpty.absPath})`);
      dirErr.code = 'NOT_A_DIRECTORY';
      throw dirErr;
    }
  }

  return {
    ok: true,
    verifiedFileCount: walked.files.length,
    totalBytes
  };
}

function scanDirectoryStatsSync(rootDir, fsImpl = fs, options = {}) {
  const ignoreTmp = options.ignoreAtomicTmp === true;
  let rootStat;
  try {
    rootStat = fsImpl.lstatSync(rootDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { exists: false, fileCount: 0, totalBytes: 0 };
    }
    throw err;
  }
  if (rootStat.isSymbolicLink()) {
    const err = new Error(`安全拦截：拒绝操作符号链接会话目录 (${rootDir})`);
    err.code = 'SYMLINK_BLOCKED';
    throw err;
  }
  if (!rootStat.isDirectory()) {
    const err = new Error(`目标会话路径不是目录: ${rootDir}`);
    err.code = 'NOT_A_DIRECTORY';
    throw err;
  }

  let fileCount = 0;
  let totalBytes = 0;

  function walk(currentDir) {
    const entries = fsImpl.readdirSync(currentDir, { withFileTypes: true });
    for (const ent of entries) {
      const name = typeof ent === 'string' ? ent : ent.name;
      if (ignoreTmp && ATOMIC_TMP_FILENAME_RE.test(name)) {
        continue;
      }
      const absPath = path.join(currentDir, name);
      const lst = fsImpl.lstatSync(absPath);
      if (lst.isSymbolicLink()) {
        const err = new Error(`安全拦截：会话目录内包含非法符号链接 (${absPath})`);
        err.code = 'SYMLINK_BLOCKED';
        throw err;
      }
      if (lst.isDirectory()) {
        walk(absPath);
      } else if (lst.isFile()) {
        fileCount += 1;
        totalBytes += Number(lst.size) || 0;
      }
    }
  }

  walk(rootDir);
  return {
    exists: true,
    fileCount,
    totalBytes
  };
}

async function scanDirectoryStatsAsync(rootDir, fsImpl = fs, options = {}) {
  if (!hasAsyncFsPromises(fsImpl)) {
    return scanDirectoryStatsSync(rootDir, fsImpl, options);
  }
  const fsp = fsImpl.promises;
  const ignoreTmp = options.ignoreAtomicTmp === true;
  let rootStat;
  try {
    rootStat = await fsp.lstat(rootDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { exists: false, fileCount: 0, totalBytes: 0 };
    }
    throw err;
  }
  if (rootStat.isSymbolicLink()) {
    const err = new Error(`安全拦截：拒绝操作符号链接会话目录 (${rootDir})`);
    err.code = 'SYMLINK_BLOCKED';
    throw err;
  }
  if (!rootStat.isDirectory()) {
    const err = new Error(`目标会话路径不是目录: ${rootDir}`);
    err.code = 'NOT_A_DIRECTORY';
    throw err;
  }

  let fileCount = 0;
  let totalBytes = 0;

  async function walk(currentDir) {
    const entries = await fsp.readdir(currentDir, { withFileTypes: true });
    const filtered = [];
    for (const ent of entries) {
      const name = typeof ent === 'string' ? ent : ent.name;
      if (ignoreTmp && ATOMIC_TMP_FILENAME_RE.test(name)) {
        continue;
      }
      filtered.push(path.join(currentDir, name));
    }
    if (filtered.length === 0) return;

    const stats = await Promise.all(filtered.map((absPath) => fsp.lstat(absPath)));
    const subDirs = [];
    for (let i = 0; i < filtered.length; i += 1) {
      const absPath = filtered[i];
      const lst = stats[i];
      if (lst.isSymbolicLink()) {
        const err = new Error(`安全拦截：会话目录内包含非法符号链接 (${absPath})`);
        err.code = 'SYMLINK_BLOCKED';
        throw err;
      }
      if (lst.isDirectory()) {
        subDirs.push(absPath);
      } else if (lst.isFile()) {
        fileCount += 1;
        totalBytes += Number(lst.size) || 0;
      }
    }
    if (subDirs.length > 0) {
      await Promise.all(subDirs.map((subDir) => walk(subDir)));
    }
  }

  await walk(rootDir);
  return {
    exists: true,
    fileCount,
    totalBytes
  };
}

function verifyDirectoryMatchesManifestSync(targetDir, expectedManifest, fsImpl = fs) {
  if (!expectedManifest.exists) {
    if (fsImpl.existsSync(targetDir)) {
      const err = new Error(`预期不存在的会话目录在磁盘上残留: ${targetDir}`);
      err.code = 'UNEXPECTED_DIR_EXISTS';
      throw err;
    }
    return { ok: true, verifiedFileCount: 0, totalBytes: 0 };
  }

  const expectedFiles = Array.isArray(expectedManifest.files) ? expectedManifest.files : [];
  normalizeAndValidateManifestFiles(expectedFiles, targetDir);
  const validatedEmptyDirs = normalizeAndValidateManifestEmptyDirs(
    expectedManifest.emptyDirs,
    targetDir
  );

  const actual = scanDirectoryManifestSync(targetDir, fsImpl);
  if (!actual.exists) {
    const err = new Error(`会话目录缺失，校验未通过: ${targetDir}`);
    err.code = 'MISSING_TARGET_DIR';
    throw err;
  }
  if (actual.files.length !== expectedFiles.length) {
    const err = new Error(
      `会话目录文件数量不一致 (${targetDir}): expected=${expectedFiles.length}, actual=${actual.files.length}`
    );
    err.code = 'FILE_COUNT_MISMATCH';
    throw err;
  }
  for (let i = 0; i < expectedFiles.length; i += 1) {
    const exp = expectedFiles[i];
    const act = actual.files[i];
    if (act.relPath !== exp.relPath || act.size !== exp.size || act.sha256 !== exp.sha256) {
      const err = new Error(
        `逐文件 SHA-256 完整性校验失败 (${targetDir}/${exp.relPath}): expected=${exp.size}/${exp.sha256}, actual=${act.relPath}:${act.size}/${act.sha256}`
      );
      err.code = 'SHA256_INTEGRITY_MISMATCH';
      throw err;
    }
  }
  const actualEmptyDirs = Array.isArray(actual.emptyDirs) ? actual.emptyDirs : [];
  if (actualEmptyDirs.length !== validatedEmptyDirs.length) {
    const err = new Error(
      `空子目录结构数量不一致 (${targetDir}): expected=${validatedEmptyDirs.length}, actual=${actualEmptyDirs.length}`
    );
    err.code = 'EMPTY_DIR_MISMATCH';
    throw err;
  }
  for (let i = 0; i < validatedEmptyDirs.length; i += 1) {
    const expEmpty = validatedEmptyDirs[i];
    if (actualEmptyDirs[i] !== expEmpty.normalizedRel) {
      const err = new Error(
        `空子目录结构不匹配 (${targetDir}): expected=${expEmpty.normalizedRel}, actual=${actualEmptyDirs[i]}`
      );
      err.code = 'EMPTY_DIR_MISMATCH';
      throw err;
    }
    let st;
    try {
      st = fsImpl.lstatSync(expEmpty.absPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const missingErr = new Error(`空子目录结构缺失 (${expEmpty.absPath})`);
        missingErr.code = 'EMPTY_DIR_MISSING';
        throw missingErr;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      const symErr = new Error(`安全拦截：空子目录为符号链接 (${expEmpty.absPath})`);
      symErr.code = 'SYMLINK_BLOCKED';
      throw symErr;
    }
    if (!st.isDirectory()) {
      const dirErr = new Error(`空子目录条目不是目录 (${expEmpty.absPath})`);
      dirErr.code = 'NOT_A_DIRECTORY';
      throw dirErr;
    }
  }
  return {
    ok: true,
    verifiedFileCount: actual.fileCount,
    totalBytes: actual.totalBytes
  };
}

function cloneAndVerifyDirectoryTreeSync(srcDir, destDir, srcManifest, fsImpl = fs) {
  if (!srcManifest.exists) return { verifiedFileCount: 0, totalBytes: 0 };
  normalizeAndValidateManifestFiles(srcManifest.files || [], destDir);
  const validatedEmptyDirs = normalizeAndValidateManifestEmptyDirs(srcManifest.emptyDirs || [], destDir);
  fsImpl.mkdirSync(destDir, { recursive: true });
  for (const expEmpty of validatedEmptyDirs) {
    fsImpl.mkdirSync(expEmpty.absPath, { recursive: true });
  }
  for (const entry of srcManifest.files) {
    const srcChecked = assertSafeManifestRelPath(entry.relPath, srcDir, 'backupFile');
    const destChecked = assertSafeManifestRelPath(entry.relPath, destDir, 'restoreFile');
    copyFileWithSha256VerifySync(srcChecked.absPath, destChecked.absPath, entry, fsImpl);
  }
  return verifyDirectoryMatchesManifestSync(destDir, srcManifest, fsImpl);
}

function locateSessionBrainDir(sessionId, appDataDirs, fsImpl = fs) {
  const sid = String(sessionId || '').trim();
  if (!isValidConversationId(sid)) {
    const err = new Error(`非法会话 ID: ${sid}`);
    err.code = 'INVALID_SESSION_ID';
    throw err;
  }
  for (const appDir of appDataDirs) {
    const brainRoot = path.resolve(appDir, 'brain');
    const candidate = path.resolve(brainRoot, sid);
    if (!isSameOrSubPath(candidate, brainRoot) || normalizePathForCompare(candidate) === normalizePathForCompare(brainRoot)) {
      const err = new Error(`会话目录越界拦截: ${candidate}`);
      err.code = 'PATH_ESCAPE_BLOCKED';
      throw err;
    }
    if (fsImpl.existsSync(candidate)) {
      return {
        exists: true,
        appDataDir: appDir,
        brainRoot,
        sessionDir: candidate
      };
    }
  }
  const primaryAppDir = appDataDirs[0];
  const primaryBrainRoot = path.resolve(primaryAppDir, 'brain');
  const fallbackDir = path.resolve(primaryBrainRoot, sid);
  return {
    exists: false,
    appDataDir: primaryAppDir,
    brainRoot: primaryBrainRoot,
    sessionDir: fallbackDir
  };
}

async function locateSessionBrainDirAsync(sessionId, appDataDirs, fsImpl = fs) {
  if (!hasAsyncFsPromises(fsImpl)) {
    return locateSessionBrainDir(sessionId, appDataDirs, fsImpl);
  }
  const fsp = fsImpl.promises;
  const sid = String(sessionId || '').trim();
  if (!isValidConversationId(sid)) {
    const err = new Error(`非法会话 ID: ${sid}`);
    err.code = 'INVALID_SESSION_ID';
    throw err;
  }
  for (const appDir of appDataDirs) {
    const brainRoot = path.resolve(appDir, 'brain');
    const candidate = path.resolve(brainRoot, sid);
    if (!isSameOrSubPath(candidate, brainRoot) || normalizePathForCompare(candidate) === normalizePathForCompare(brainRoot)) {
      const err = new Error(`会话目录越界拦截: ${candidate}`);
      err.code = 'PATH_ESCAPE_BLOCKED';
      throw err;
    }
    try {
      await fsp.lstat(candidate);
      return {
        exists: true,
        appDataDir: appDir,
        brainRoot,
        sessionDir: candidate
      };
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        continue;
      }
      throw err;
    }
  }
  const primaryAppDir = appDataDirs[0];
  const primaryBrainRoot = path.resolve(primaryAppDir, 'brain');
  const fallbackDir = path.resolve(primaryBrainRoot, sid);
  return {
    exists: false,
    appDataDir: primaryAppDir,
    brainRoot: primaryBrainRoot,
    sessionDir: fallbackDir
  };
}

function getBatchMetaFilePath(stateDir) {
  return path.join(stateDir, BATCH_META_FILENAME);
}

function getUserTagsFilePath(stateDir) {
  return path.join(stateDir, USER_TAGS_FILENAME);
}

function getBackupsRootDir(stateDir) {
  return path.join(stateDir, BACKUPS_DIRNAME);
}

function createEmptyBatchMeta() {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    sessions: {},
    workspaceMap: {},
    transactions: []
  };
}

function createEmptyUserTagsDoc() {
  return {
    schemaVersion: 1,
    version: 1,
    updatedAt: new Date().toISOString(),
    sessions: {},
    tagsBySession: {},
    tagIndex: {}
  };
}

function parseBatchMetaDocRaw(raw, filePath) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const parseErr = new Error(`解析会话批量元数据失败 (${filePath}): ${err.message}`);
    parseErr.code = 'BATCH_META_CORRUPTED';
    throw parseErr;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const shapeErr = new Error(`会话批量元数据格式无效 (${filePath})`);
    shapeErr.code = 'BATCH_META_CORRUPTED';
    throw shapeErr;
  }
  const doc = {
    schemaVersion: 1,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    sessions:
      parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)
        ? parsed.sessions
        : {},
    workspaceMap:
      parsed.workspaceMap &&
      typeof parsed.workspaceMap === 'object' &&
      !Array.isArray(parsed.workspaceMap)
        ? parsed.workspaceMap
        : {},
    transactions: Array.isArray(parsed.transactions) ? parsed.transactions : []
  };
  Object.defineProperty(doc, '_fromDisk', {
    value: true,
    enumerable: false,
    configurable: true
  });
  Object.defineProperty(doc, '_legacyMerged', {
    value: parsed.legacyMerged === true,
    enumerable: false,
    configurable: true
  });
  return doc;
}

function parseBatchMetaFileSync(filePath, fsImpl = fs, strict = false) {
  let raw;
  try {
    raw = fsImpl.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (!strict || (err && err.code === 'ENOENT')) {
      return { exists: false, valid: false, legacyMerged: false, doc: createEmptyBatchMeta() };
    }
    throw err;
  }
  if (strict) {
    const doc = parseBatchMetaDocRaw(raw, filePath);
    return { exists: true, valid: true, legacyMerged: Boolean(doc._legacyMerged), doc };
  }
  try {
    const doc = parseBatchMetaDocRaw(raw, filePath);
    return { exists: true, valid: true, legacyMerged: Boolean(doc._legacyMerged), doc };
  } catch {
    return { exists: true, valid: false, legacyMerged: false, doc: createEmptyBatchMeta() };
  }
}

async function parseBatchMetaFileAsync(filePath, fsImpl = fs, strict = false) {
  let raw;
  try {
    raw = await fsImpl.promises.readFile(filePath, 'utf8');
  } catch (err) {
    if (!strict || (err && err.code === 'ENOENT')) {
      return { exists: false, valid: false, legacyMerged: false, doc: createEmptyBatchMeta() };
    }
    throw err;
  }
  if (strict) {
    const doc = parseBatchMetaDocRaw(raw, filePath);
    return { exists: true, valid: true, legacyMerged: Boolean(doc._legacyMerged), doc };
  }
  try {
    const doc = parseBatchMetaDocRaw(raw, filePath);
    return { exists: true, valid: true, legacyMerged: Boolean(doc._legacyMerged), doc };
  } catch {
    return { exists: true, valid: false, legacyMerged: false, doc: createEmptyBatchMeta() };
  }
}

function mergeSingleSessionMetaRecord(legacyRec, primaryRec) {
  if (!legacyRec || typeof legacyRec !== 'object') return primaryRec;
  if (!primaryRec || typeof primaryRec !== 'object') return JSON.parse(JSON.stringify(legacyRec));
  const merged = {
    ...JSON.parse(JSON.stringify(legacyRec)),
    ...JSON.parse(JSON.stringify(primaryRec))
  };
  if (Array.isArray(legacyRec.tags) || Array.isArray(primaryRec.tags)) {
    merged.tags = normalizeUserTagList(
      [...(Array.isArray(legacyRec.tags) ? legacyRec.tags : []), ...(Array.isArray(primaryRec.tags) ? primaryRec.tags : [])],
      { preserveCase: true }
    );
  }
  return merged;
}

function loadBatchMetaSync(stateDir, fsImpl = fs, options = {}) {
  const filePath = getBatchMetaFilePath(stateDir);
  const primary = parseBatchMetaFileSync(filePath, fsImpl, true);
  if (primary.exists && primary.legacyMerged) {
    return primary.doc;
  }
  const legacyDirs = resolveBatchLegacyStateDirs(options, stateDir);
  if (legacyDirs.length === 0) {
    return primary.doc;
  }

  const combinedSessions = {};
  const combinedWorkspaceMap = {};
  let combinedTransactions = [];
  let updatedAt = primary.exists ? primary.doc.updatedAt : '';

  for (let i = legacyDirs.length - 1; i >= 0; i -= 1) {
    const leg = parseBatchMetaFileSync(getBatchMetaFilePath(legacyDirs[i]), fsImpl, false);
    if (!leg.exists || !leg.valid) continue;
    for (const [sid, rec] of Object.entries(leg.doc.sessions)) {
      combinedSessions[sid] = mergeSingleSessionMetaRecord(combinedSessions[sid], rec);
    }
    for (const [sid, ws] of Object.entries(leg.doc.workspaceMap)) {
      combinedWorkspaceMap[sid] = JSON.parse(JSON.stringify(ws));
    }
    combinedTransactions = mergeBatchTransactionsList(combinedTransactions, leg.doc.transactions);
    if (!updatedAt) updatedAt = leg.doc.updatedAt;
  }

  if (primary.exists && primary.valid) {
    for (const [sid, rec] of Object.entries(primary.doc.sessions)) {
      combinedSessions[sid] = mergeSingleSessionMetaRecord(combinedSessions[sid], rec);
    }
    for (const [sid, ws] of Object.entries(primary.doc.workspaceMap)) {
      combinedWorkspaceMap[sid] = JSON.parse(JSON.stringify(ws));
    }
    combinedTransactions = mergeBatchTransactionsList(combinedTransactions, primary.doc.transactions);
    updatedAt = primary.doc.updatedAt;
  }

  const combinedDoc = {
    schemaVersion: 1,
    updatedAt: updatedAt || new Date().toISOString(),
    sessions: combinedSessions,
    workspaceMap: combinedWorkspaceMap,
    transactions: combinedTransactions
  };
  if (primary.exists) {
    Object.defineProperty(combinedDoc, '_fromDisk', {
      value: true,
      enumerable: false,
      configurable: true
    });
  }
  return combinedDoc;
}

function writeBatchMetaDocUnlockedSync(filePath, metaDoc, fsImpl = fs) {
  const nextDoc = {
    schemaVersion: 1,
    legacyMerged: true,
    updatedAt: new Date().toISOString(),
    sessions: metaDoc.sessions || {},
    workspaceMap: metaDoc.workspaceMap || {},
    transactions: Array.isArray(metaDoc.transactions)
      ? metaDoc.transactions.slice(-MAX_TRANSACTION_HISTORY)
      : []
  };
  const res = safeWriteJsonSync(filePath, nextDoc, {
    fs: fsImpl,
    validate: (obj) => Boolean(obj && obj.schemaVersion === 1 && typeof obj.sessions === 'object')
  });
  if (!res.ok) {
    const err = new Error(`保存会话批量元数据失败 (${res.phase}): ${res.error}`);
    err.code = 'SAVE_BATCH_META_FAILED';
    if (res.phase) err.phase = res.phase;
    if (res.code) err.causeCode = res.code;
    throw err;
  }
  return nextDoc;
}

function mergeBatchTransactionsList(diskList, incomingList) {
  const mergedById = new Map();
  const anonymous = [];
  const ingest = (list, isIncoming) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item !== 'object') continue;
      const tid = typeof item.txId === 'string' && item.txId.trim() ? item.txId.trim() : '';
      if (!tid) {
        anonymous.push(item);
        continue;
      }
      const prev = mergedById.get(tid);
      if (!prev) {
        mergedById.set(tid, { ...item });
      } else if (isIncoming) {
        mergedById.set(tid, {
          ...prev,
          ...item,
          undoneAt: item.undoneAt || prev.undoneAt || null
        });
      }
    }
  };
  ingest(diskList, false);
  ingest(incomingList, true);
  return [...mergedById.values(), ...anonymous].slice(-MAX_TRANSACTION_HISTORY);
}

function updateBatchMetaLockedSync(stateDir, fsImpl, mutateFn, lockOptions, batchOptions = {}) {
  const filePath = getBatchMetaFilePath(stateDir);
  return withFileLockSync(
    filePath,
    () => {
      const diskMeta = loadBatchMetaSync(stateDir, fsImpl, batchOptions);
      const existedOnDisk = Boolean(diskMeta && diskMeta._fromDisk);
      const prevDiskMeta = JSON.parse(JSON.stringify(diskMeta));
      if (typeof mutateFn === 'function') {
        mutateFn(diskMeta);
      }
      try {
        return writeBatchMetaDocUnlockedSync(filePath, diskMeta, fsImpl);
      } catch (writeErr) {
        if (writeErr && writeErr.phase === 'post_verify') {
          try {
            if (existedOnDisk) {
              writeBatchMetaDocUnlockedSync(filePath, prevDiskMeta, fsImpl);
            } else {
              try {
                fsImpl.unlinkSync(filePath);
              } catch (unlinkErr) {
                if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
              }
            }
            writeErr.postVerifyRolledBack = true;
          } catch (rbErr) {
            writeErr.postVerifyRollbackFailed = true;
            writeErr.postVerifyRollbackError = rbErr;
          }
        }
        throw writeErr;
      }
    },
    lockOptions
  );
}

async function loadBatchMetaAsync(stateDir, fsImpl = fs, options = {}) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return loadBatchMetaSync(stateDir, fsImpl, options);
  }
  const filePath = getBatchMetaFilePath(stateDir);
  const primary = await parseBatchMetaFileAsync(filePath, fsImpl, true);
  if (primary.exists && primary.legacyMerged) {
    return primary.doc;
  }
  const legacyDirs = resolveBatchLegacyStateDirs(options, stateDir);
  if (legacyDirs.length === 0) {
    return primary.doc;
  }

  const combinedSessions = {};
  const combinedWorkspaceMap = {};
  let combinedTransactions = [];
  let updatedAt = primary.exists ? primary.doc.updatedAt : '';

  for (let i = legacyDirs.length - 1; i >= 0; i -= 1) {
    const leg = await parseBatchMetaFileAsync(getBatchMetaFilePath(legacyDirs[i]), fsImpl, false);
    if (!leg.exists || !leg.valid) continue;
    for (const [sid, rec] of Object.entries(leg.doc.sessions)) {
      combinedSessions[sid] = mergeSingleSessionMetaRecord(combinedSessions[sid], rec);
    }
    for (const [sid, ws] of Object.entries(leg.doc.workspaceMap)) {
      combinedWorkspaceMap[sid] = JSON.parse(JSON.stringify(ws));
    }
    combinedTransactions = mergeBatchTransactionsList(combinedTransactions, leg.doc.transactions);
    if (!updatedAt) updatedAt = leg.doc.updatedAt;
  }

  if (primary.exists && primary.valid) {
    for (const [sid, rec] of Object.entries(primary.doc.sessions)) {
      combinedSessions[sid] = mergeSingleSessionMetaRecord(combinedSessions[sid], rec);
    }
    for (const [sid, ws] of Object.entries(primary.doc.workspaceMap)) {
      combinedWorkspaceMap[sid] = JSON.parse(JSON.stringify(ws));
    }
    combinedTransactions = mergeBatchTransactionsList(combinedTransactions, primary.doc.transactions);
    updatedAt = primary.doc.updatedAt;
  }

  const combinedDoc = {
    schemaVersion: 1,
    updatedAt: updatedAt || new Date().toISOString(),
    sessions: combinedSessions,
    workspaceMap: combinedWorkspaceMap,
    transactions: combinedTransactions
  };
  if (primary.exists) {
    Object.defineProperty(combinedDoc, '_fromDisk', {
      value: true,
      enumerable: false,
      configurable: true
    });
  }
  return combinedDoc;
}

async function writeBatchMetaDocUnlockedAsync(filePath, metaDoc, fsImpl = fs) {
  const nextDoc = {
    schemaVersion: 1,
    legacyMerged: true,
    updatedAt: new Date().toISOString(),
    sessions: metaDoc.sessions || {},
    workspaceMap: metaDoc.workspaceMap || {},
    transactions: Array.isArray(metaDoc.transactions)
      ? metaDoc.transactions.slice(-MAX_TRANSACTION_HISTORY)
      : []
  };
  const res = await safeWriteJsonBatchAsync(filePath, nextDoc, {
    fs: fsImpl,
    validate: (obj) => Boolean(obj && obj.schemaVersion === 1 && typeof obj.sessions === 'object')
  });
  if (!res.ok) {
    const err = new Error(`保存会话批量元数据失败 (${res.phase}): ${res.error}`);
    err.code = 'SAVE_BATCH_META_FAILED';
    if (res.phase) err.phase = res.phase;
    if (res.code) err.causeCode = res.code;
    throw err;
  }
  return nextDoc;
}

async function updateBatchMetaLockedAsync(
  stateDir,
  fsImpl,
  mutateFn,
  lockOptions,
  batchOptions = {}
) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return updateBatchMetaLockedSync(stateDir, fsImpl, mutateFn, lockOptions, batchOptions);
  }
  const filePath = getBatchMetaFilePath(stateDir);
  return withFileLockAsync(
    filePath,
    async () => {
      const diskMeta = await loadBatchMetaAsync(stateDir, fsImpl, batchOptions);
      const existedOnDisk = Boolean(diskMeta && diskMeta._fromDisk);
      const prevDiskMeta = JSON.parse(JSON.stringify(diskMeta));
      if (typeof mutateFn === 'function') {
        await mutateFn(diskMeta);
      }
      try {
        return await writeBatchMetaDocUnlockedAsync(filePath, diskMeta, fsImpl);
      } catch (writeErr) {
        if (writeErr && writeErr.phase === 'post_verify') {
          try {
            if (existedOnDisk) {
              await writeBatchMetaDocUnlockedAsync(filePath, prevDiskMeta, fsImpl);
            } else {
              try {
                await fsImpl.promises.unlink(filePath);
              } catch (unlinkErr) {
                if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
              }
            }
            writeErr.postVerifyRolledBack = true;
          } catch (rbErr) {
            writeErr.postVerifyRollbackFailed = true;
            writeErr.postVerifyRollbackError = rbErr;
          }
        }
        throw writeErr;
      }
    },
    lockOptions
  );
}

function saveBatchMetaSync(stateDir, metaDoc, fsImpl = fs, options = {}) {
  const touchedSessionIds = Array.isArray(options.touchedSessionIds)
    ? options.touchedSessionIds
    : (options.touchedSessionIds instanceof Set ? Array.from(options.touchedSessionIds) : null);
  const deletedSessionIds = new Set(
    Array.isArray(options.deletedSessionIds)
      ? options.deletedSessionIds
      : (options.deletedSessionIds instanceof Set ? Array.from(options.deletedSessionIds) : [])
  );
  const touchedWorkspaceIds = Array.isArray(options.touchedWorkspaceIds)
    ? options.touchedWorkspaceIds
    : (options.touchedWorkspaceIds instanceof Set ? Array.from(options.touchedWorkspaceIds) : null);
  const deletedWorkspaceIds = new Set(
    Array.isArray(options.deletedWorkspaceIds)
      ? options.deletedWorkspaceIds
      : (options.deletedWorkspaceIds instanceof Set ? Array.from(options.deletedWorkspaceIds) : [])
  );
  const incomingSessions = (metaDoc && metaDoc.sessions && typeof metaDoc.sessions === 'object' && !Array.isArray(metaDoc.sessions))
    ? metaDoc.sessions
    : {};
  const incomingWorkspaceMap = (metaDoc && metaDoc.workspaceMap && typeof metaDoc.workspaceMap === 'object' && !Array.isArray(metaDoc.workspaceMap))
    ? metaDoc.workspaceMap
    : {};
  const incomingTransactions = Array.isArray(metaDoc?.transactions) ? metaDoc.transactions : [];

  return updateBatchMetaLockedSync(stateDir, fsImpl, (diskMeta) => {
    if (touchedSessionIds) {
      for (const sid of touchedSessionIds) {
        if (Object.prototype.hasOwnProperty.call(incomingSessions, sid) && incomingSessions[sid] !== undefined) {
          diskMeta.sessions[sid] = incomingSessions[sid];
        } else {
          delete diskMeta.sessions[sid];
        }
      }
    } else {
      for (const [sid, val] of Object.entries(incomingSessions)) {
        diskMeta.sessions[sid] = val;
      }
      for (const sid of deletedSessionIds) {
        delete diskMeta.sessions[sid];
      }
    }

    if (touchedWorkspaceIds) {
      for (const sid of touchedWorkspaceIds) {
        if (Object.prototype.hasOwnProperty.call(incomingWorkspaceMap, sid) && incomingWorkspaceMap[sid] !== undefined) {
          diskMeta.workspaceMap[sid] = incomingWorkspaceMap[sid];
        } else {
          delete diskMeta.workspaceMap[sid];
        }
      }
    } else {
      for (const [sid, val] of Object.entries(incomingWorkspaceMap)) {
        diskMeta.workspaceMap[sid] = val;
      }
      for (const sid of deletedWorkspaceIds) {
        delete diskMeta.workspaceMap[sid];
      }
    }

    diskMeta.transactions = mergeBatchTransactionsList(diskMeta.transactions, incomingTransactions);
  }, options.lockOptions, options);
}

function rebuildTagIndex(sessionsTagsMap) {
  const tagIndex = {};
  for (const [sid, list] of Object.entries(sessionsTagsMap || {})) {
    if (!Array.isArray(list)) continue;
    for (const rawTag of list) {
      const t = normalizeUserTag(rawTag, { preserveCase: true });
      if (!t) continue;
      const key = t.toLowerCase();
      if (!Array.isArray(tagIndex[key])) tagIndex[key] = [];
      if (!tagIndex[key].includes(sid)) tagIndex[key].push(sid);
    }
  }
  return tagIndex;
}

function mergeRawTagMapIntoSessions(targetSessions, sourceMap) {
  if (!sourceMap || typeof sourceMap !== 'object' || Array.isArray(sourceMap)) return;
  for (const [sid, arr] of Object.entries(sourceMap)) {
    if (!isValidConversationId(sid)) continue;
    const norm = normalizeUserTagList(arr, { preserveCase: true });
    if (norm.length === 0) continue;
    if (Array.isArray(targetSessions[sid]) && targetSessions[sid].length > 0) {
      targetSessions[sid] = normalizeUserTagList([...targetSessions[sid], ...norm], { preserveCase: true });
    } else {
      targetSessions[sid] = norm;
    }
  }
}

function parseUserTagsDocObject(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return createEmptyUserTagsDoc();
  }
  const sessions = {};
  const hasStructured = (parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions))
    || (parsed.tagsBySession && typeof parsed.tagsBySession === 'object' && !Array.isArray(parsed.tagsBySession));
  if (hasStructured) {
    mergeRawTagMapIntoSessions(sessions, parsed.sessions);
    mergeRawTagMapIntoSessions(sessions, parsed.tagsBySession);
  } else {
    for (const [k, v] of Object.entries(parsed)) {
      if (k === 'schemaVersion' || k === 'version' || k === 'updatedAt' || k === 'tagIndex' || k === 'legacyMerged') continue;
      if (isValidConversationId(k) && Array.isArray(v)) {
        const norm = normalizeUserTagList(v, { preserveCase: true });
        if (norm.length > 0) sessions[k] = norm;
      }
    }
  }
  const tagsBySession = {};
  for (const [sid, list] of Object.entries(sessions)) {
    tagsBySession[sid] = [...list];
  }
  const updatedAt = typeof parsed.updatedAt === 'string'
    ? parsed.updatedAt
    : (Number.isFinite(Number(parsed.updatedAt)) && Number(parsed.updatedAt) > 0
      ? new Date(Number(parsed.updatedAt)).toISOString()
      : new Date().toISOString());
  return {
    schemaVersion: 1,
    version: 1,
    updatedAt,
    sessions,
    tagsBySession,
    tagIndex: rebuildTagIndex(sessions)
  };
}

function stringArraysEqual(a, b) {
  const arrA = Array.isArray(a) ? a : [];
  const arrB = Array.isArray(b) ? b : [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i += 1) {
    if (arrA[i] !== arrB[i]) return false;
  }
  return true;
}

function parseUserTagsDocRaw(raw, filePath) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const parseErr = new Error(`解析用户标签索引失败 (${filePath}): ${err.message}`);
    parseErr.code = 'USER_TAGS_CORRUPTED';
    throw parseErr;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const shapeErr = new Error(`用户标签索引格式无效 (${filePath})`);
    shapeErr.code = 'USER_TAGS_CORRUPTED';
    throw shapeErr;
  }
  const doc = parseUserTagsDocObject(parsed);
  Object.defineProperty(doc, '_fromDisk', {
    value: true,
    enumerable: false,
    configurable: true
  });
  Object.defineProperty(doc, '_legacyMerged', {
    value: parsed.legacyMerged === true,
    enumerable: false,
    configurable: true
  });
  return doc;
}

function parseSingleUserTagsFileSync(filePath, fsImpl = fs, strict = false) {
  let raw;
  try {
    raw = fsImpl.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (!strict || (err && err.code === 'ENOENT')) {
      return { exists: false, valid: false, legacyMerged: false, doc: createEmptyUserTagsDoc() };
    }
    throw err;
  }
  if (strict) {
    const doc = parseUserTagsDocRaw(raw, filePath);
    return { exists: true, valid: true, legacyMerged: Boolean(doc._legacyMerged), doc };
  }
  try {
    const doc = parseUserTagsDocRaw(raw, filePath);
    return { exists: true, valid: true, legacyMerged: Boolean(doc._legacyMerged), doc };
  } catch {
    return { exists: true, valid: false, legacyMerged: false, doc: createEmptyUserTagsDoc() };
  }
}

async function parseSingleUserTagsFileAsync(filePath, fsImpl = fs, strict = false) {
  let raw;
  try {
    raw = await fsImpl.promises.readFile(filePath, 'utf8');
  } catch (err) {
    if (!strict || (err && err.code === 'ENOENT')) {
      return { exists: false, valid: false, legacyMerged: false, doc: createEmptyUserTagsDoc() };
    }
    throw err;
  }
  if (strict) {
    const doc = parseUserTagsDocRaw(raw, filePath);
    return { exists: true, valid: true, legacyMerged: Boolean(doc._legacyMerged), doc };
  }
  try {
    const doc = parseUserTagsDocRaw(raw, filePath);
    return { exists: true, valid: true, legacyMerged: Boolean(doc._legacyMerged), doc };
  } catch {
    return { exists: true, valid: false, legacyMerged: false, doc: createEmptyUserTagsDoc() };
  }
}

function loadUserTagsSync(stateDir, fsImpl = fs, options = {}) {
  const filePath = getUserTagsFilePath(stateDir);
  const primary = parseSingleUserTagsFileSync(filePath, fsImpl, true);
  if (primary.exists && primary.legacyMerged) {
    return primary.doc;
  }
  const legacyDirs = resolveBatchLegacyStateDirs(options, stateDir);
  if (legacyDirs.length === 0) {
    return primary.doc;
  }

  const mergedSessions = {};
  let updatedAt = primary.exists ? primary.doc.updatedAt : '';
  for (let i = legacyDirs.length - 1; i >= 0; i -= 1) {
    const leg = parseSingleUserTagsFileSync(getUserTagsFilePath(legacyDirs[i]), fsImpl, false);
    if (!leg.exists || !leg.valid) continue;
    mergeRawTagMapIntoSessions(mergedSessions, leg.doc.sessions);
    if (!updatedAt) updatedAt = leg.doc.updatedAt;
  }
  if (primary.exists && primary.valid) {
    mergeRawTagMapIntoSessions(mergedSessions, primary.doc.sessions);
    updatedAt = primary.doc.updatedAt;
  }
  const tagsBySession = {};
  for (const [sid, list] of Object.entries(mergedSessions)) {
    tagsBySession[sid] = [...list];
  }
  const combinedDoc = {
    schemaVersion: 1,
    version: 1,
    updatedAt: updatedAt || new Date().toISOString(),
    sessions: mergedSessions,
    tagsBySession,
    tagIndex: rebuildTagIndex(mergedSessions)
  };
  if (primary.exists) {
    Object.defineProperty(combinedDoc, '_fromDisk', {
      value: true,
      enumerable: false,
      configurable: true
    });
  }
  return combinedDoc;
}

function writeNormalizedUserTagsLockedSync(filePath, sessionsMap, fsImpl = fs) {
  const cleanSessions = {};
  const cleanTagsBySession = {};
  for (const [sid, arr] of Object.entries(sessionsMap || {})) {
    if (!isValidConversationId(sid)) continue;
    const norm = normalizeUserTagList(arr, { preserveCase: true });
    if (norm.length > 0) {
      cleanSessions[sid] = norm;
      cleanTagsBySession[sid] = [...norm];
    }
  }
  const nextDoc = {
    schemaVersion: 1,
    version: 1,
    legacyMerged: true,
    updatedAt: new Date().toISOString(),
    sessions: cleanSessions,
    tagsBySession: cleanTagsBySession,
    tagIndex: rebuildTagIndex(cleanSessions)
  };
  const res = safeWriteJsonSync(filePath, nextDoc, {
    fs: fsImpl,
    validate: (obj) => Boolean(
      obj
      && obj.schemaVersion === 1
      && obj.sessions && typeof obj.sessions === 'object'
      && obj.tagsBySession && typeof obj.tagsBySession === 'object'
    )
  });
  if (!res.ok) {
    const err = new Error(`保存用户标签索引失败 (${res.phase}): ${res.error}`);
    err.code = 'SAVE_USER_TAGS_FAILED';
    if (res.phase) err.phase = res.phase;
    if (res.code) err.causeCode = res.code;
    throw err;
  }
  return nextDoc;
}

function updateUserTagsLockedSync(stateDir, fsImpl, mutateFn, batchOptions = {}) {
  const filePath = getUserTagsFilePath(stateDir);
  return withFileLockSync(filePath, () => {
    const diskDoc = loadUserTagsSync(stateDir, fsImpl, batchOptions);
    const existedOnDisk = Boolean(diskDoc && diskDoc._fromDisk);
    const mergedSessions = {};
    const prevSessions = {};
    for (const [sid, list] of Object.entries(diskDoc.sessions || {})) {
      if (isValidConversationId(sid) && Array.isArray(list) && list.length > 0) {
        mergedSessions[sid] = [...list];
        prevSessions[sid] = [...list];
      }
    }
    mutateFn(mergedSessions, diskDoc);
    try {
      return writeNormalizedUserTagsLockedSync(filePath, mergedSessions, fsImpl);
    } catch (writeErr) {
      if (writeErr && writeErr.phase === 'post_verify') {
        try {
          if (existedOnDisk) {
            writeNormalizedUserTagsLockedSync(filePath, prevSessions, fsImpl);
          } else {
            try {
              fsImpl.unlinkSync(filePath);
            } catch (unlinkErr) {
              if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
            }
          }
          writeErr.postVerifyRolledBack = true;
        } catch (rbErr) {
          writeErr.postVerifyRollbackFailed = true;
          writeErr.postVerifyRollbackError = rbErr;
        }
      }
      throw writeErr;
    }
  });
}

async function loadUserTagsAsync(stateDir, fsImpl = fs, options = {}) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return loadUserTagsSync(stateDir, fsImpl, options);
  }
  const filePath = getUserTagsFilePath(stateDir);
  const primary = await parseSingleUserTagsFileAsync(filePath, fsImpl, true);
  if (primary.exists && primary.legacyMerged) {
    return primary.doc;
  }
  const legacyDirs = resolveBatchLegacyStateDirs(options, stateDir);
  if (legacyDirs.length === 0) {
    return primary.doc;
  }

  const mergedSessions = {};
  let updatedAt = primary.exists ? primary.doc.updatedAt : '';
  for (let i = legacyDirs.length - 1; i >= 0; i -= 1) {
    const leg = await parseSingleUserTagsFileAsync(
      getUserTagsFilePath(legacyDirs[i]),
      fsImpl,
      false
    );
    if (!leg.exists || !leg.valid) continue;
    mergeRawTagMapIntoSessions(mergedSessions, leg.doc.sessions);
    if (!updatedAt) updatedAt = leg.doc.updatedAt;
  }
  if (primary.exists && primary.valid) {
    mergeRawTagMapIntoSessions(mergedSessions, primary.doc.sessions);
    updatedAt = primary.doc.updatedAt;
  }
  const tagsBySession = {};
  for (const [sid, list] of Object.entries(mergedSessions)) {
    tagsBySession[sid] = [...list];
  }
  const combinedDoc = {
    schemaVersion: 1,
    version: 1,
    updatedAt: updatedAt || new Date().toISOString(),
    sessions: mergedSessions,
    tagsBySession,
    tagIndex: rebuildTagIndex(mergedSessions)
  };
  if (primary.exists) {
    Object.defineProperty(combinedDoc, '_fromDisk', {
      value: true,
      enumerable: false,
      configurable: true
    });
  }
  return combinedDoc;
}

async function writeNormalizedUserTagsLockedAsync(filePath, sessionsMap, fsImpl = fs) {
  const cleanSessions = {};
  const cleanTagsBySession = {};
  for (const [sid, arr] of Object.entries(sessionsMap || {})) {
    if (!isValidConversationId(sid)) continue;
    const norm = normalizeUserTagList(arr, { preserveCase: true });
    if (norm.length > 0) {
      cleanSessions[sid] = norm;
      cleanTagsBySession[sid] = [...norm];
    }
  }
  const nextDoc = {
    schemaVersion: 1,
    version: 1,
    legacyMerged: true,
    updatedAt: new Date().toISOString(),
    sessions: cleanSessions,
    tagsBySession: cleanTagsBySession,
    tagIndex: rebuildTagIndex(cleanSessions)
  };
  const res = await safeWriteJsonBatchAsync(filePath, nextDoc, {
    fs: fsImpl,
    validate: (obj) => Boolean(
      obj
      && obj.schemaVersion === 1
      && obj.sessions && typeof obj.sessions === 'object'
      && obj.tagsBySession && typeof obj.tagsBySession === 'object'
    )
  });
  if (!res.ok) {
    const err = new Error(`保存用户标签索引失败 (${res.phase}): ${res.error}`);
    err.code = 'SAVE_USER_TAGS_FAILED';
    if (res.phase) err.phase = res.phase;
    if (res.code) err.causeCode = res.code;
    throw err;
  }
  return nextDoc;
}

async function updateUserTagsLockedAsync(stateDir, fsImpl, mutateFn, batchOptions = {}) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return updateUserTagsLockedSync(stateDir, fsImpl, mutateFn, batchOptions);
  }
  const filePath = getUserTagsFilePath(stateDir);
  return withFileLockAsync(filePath, async () => {
    const diskDoc = await loadUserTagsAsync(stateDir, fsImpl, batchOptions);
    const existedOnDisk = Boolean(diskDoc && diskDoc._fromDisk);
    const mergedSessions = {};
    const prevSessions = {};
    for (const [sid, list] of Object.entries(diskDoc.sessions || {})) {
      if (isValidConversationId(sid) && Array.isArray(list) && list.length > 0) {
        mergedSessions[sid] = [...list];
        prevSessions[sid] = [...list];
      }
    }
    await mutateFn(mergedSessions, diskDoc);
    try {
      return await writeNormalizedUserTagsLockedAsync(filePath, mergedSessions, fsImpl);
    } catch (writeErr) {
      if (writeErr && writeErr.phase === 'post_verify') {
        try {
          if (existedOnDisk) {
            await writeNormalizedUserTagsLockedAsync(filePath, prevSessions, fsImpl);
          } else {
            try {
              await fsImpl.promises.unlink(filePath);
            } catch (unlinkErr) {
              if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
            }
          }
          writeErr.postVerifyRolledBack = true;
        } catch (rbErr) {
          writeErr.postVerifyRollbackFailed = true;
          writeErr.postVerifyRollbackError = rbErr;
        }
      }
      throw writeErr;
    }
  });
}

async function saveUserTagsAsync(stateDir, tagsDoc, fsImpl = fs, options = {}) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return saveUserTagsSync(stateDir, tagsDoc, fsImpl, options);
  }
  const touchedSessionIds = Array.isArray(options.touchedSessionIds)
    ? options.touchedSessionIds
    : (options.touchedSessionIds instanceof Set ? Array.from(options.touchedSessionIds) : null);
  const incomingMap = (tagsDoc && typeof tagsDoc.sessions === 'object' && tagsDoc.sessions)
    ? tagsDoc.sessions
    : (tagsDoc && typeof tagsDoc.tagsBySession === 'object' && tagsDoc.tagsBySession ? tagsDoc.tagsBySession : {});

  return updateUserTagsLockedAsync(
    stateDir,
    fsImpl,
    (mergedSessions) => {
      if (touchedSessionIds) {
        for (const rawSid of touchedSessionIds) {
          const sid = String(rawSid || '').trim();
          if (!isValidConversationId(sid)) continue;
          const norm = normalizeUserTagList(incomingMap[sid] || [], { preserveCase: true });
          if (norm.length > 0) {
            mergedSessions[sid] = norm;
          } else {
            delete mergedSessions[sid];
          }
        }
        return;
      }
      for (const key of Object.keys(mergedSessions)) {
        delete mergedSessions[key];
      }
      for (const [sid, arr] of Object.entries(incomingMap || {})) {
        if (!isValidConversationId(sid)) continue;
        const norm = normalizeUserTagList(arr, { preserveCase: true });
        if (norm.length > 0) {
          mergedSessions[sid] = norm;
        }
      }
    },
    options
  );
}

function saveUserTagsSync(stateDir, tagsDoc, fsImpl = fs, options = {}) {
  const touchedSessionIds = Array.isArray(options.touchedSessionIds)
    ? options.touchedSessionIds
    : (options.touchedSessionIds instanceof Set ? Array.from(options.touchedSessionIds) : null);
  const incomingMap = (tagsDoc && typeof tagsDoc.sessions === 'object' && tagsDoc.sessions)
    ? tagsDoc.sessions
    : (tagsDoc && typeof tagsDoc.tagsBySession === 'object' && tagsDoc.tagsBySession ? tagsDoc.tagsBySession : {});

  return updateUserTagsLockedSync(stateDir, fsImpl, (mergedSessions) => {
    if (touchedSessionIds) {
      for (const rawSid of touchedSessionIds) {
        const sid = String(rawSid || '').trim();
        if (!isValidConversationId(sid)) continue;
        const norm = normalizeUserTagList(incomingMap[sid] || [], { preserveCase: true });
        if (norm.length > 0) {
          mergedSessions[sid] = norm;
        } else {
          delete mergedSessions[sid];
        }
      }
      return;
    }
    for (const [sid, arr] of Object.entries(incomingMap)) {
      if (!isValidConversationId(sid)) continue;
      const norm = normalizeUserTagList(arr, { preserveCase: true });
      if (norm.length > 0) {
        mergedSessions[sid] = norm;
      } else {
        delete mergedSessions[sid];
      }
    }
  }, options);
}

function generateTransactionId(action = 'batch') {
  const cleanAct = String(action || 'batch').replace(/[^a-z0-9_]+/gi, '').slice(0, 20) || 'batch';
  return `tx_${cleanAct}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function computeConfirmTokenDigest({ action, sessionIds, targetProject = '' }) {
  const normAction = String(action || '').trim().toLowerCase();
  const sortedIds = normalizeSessionIdList(sessionIds).slice().sort();
  const normTarget = targetProject ? normalizeProjectBinding(targetProject).projectUri : '';
  const payload = `ag-session-batch-confirm-v1|${normAction}|${sortedIds.join(',')}|${normTarget}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 32);
}

function issueBatchConfirmToken(spec = {}) {
  const sessionIds = normalizeSessionIdList(spec.sessionIds || spec.conversationIds || []);
  if (sessionIds.length === 0) {
    const err = new Error('签发二次确认令牌失败：会话列表不能为空');
    err.code = 'EMPTY_SESSION_IDS';
    throw err;
  }
  const action = String(spec.action || '').trim().toLowerCase();
  if (!action) {
    const err = new Error('签发二次确认令牌失败：缺少操作类型 action');
    err.code = 'INVALID_CONFIRM_ACTION';
    throw err;
  }
  const digest = computeConfirmTokenDigest({
    action,
    sessionIds,
    targetProject: spec.targetProject || spec.toProject || ''
  });
  return `agconfirm_v1_${digest}`;
}

function verifyBatchConfirmation(payload = {}, expectedSpec = {}) {
  if (payload?.confirmed !== true) {
    return {
      ok: false,
      code: 'CONFIRMATION_REQUIRED',
      error: '安全拦截：高危或变更路径类批量操作必须显式确认 (confirmed === true)'
    };
  }
  const candidate = String(payload?.confirmToken || '').trim();
  if (!candidate || !candidate.startsWith('agconfirm_v1_')) {
    return {
      ok: false,
      code: 'CONFIRM_TOKEN_REQUIRED',
      error: '安全拦截：缺少有效的二次确认令牌 confirmToken'
    };
  }
  const expectedToken = issueBatchConfirmToken(expectedSpec);
  const candBuf = Buffer.from(candidate, 'utf8');
  const expBuf = Buffer.from(expectedToken, 'utf8');
  if (candBuf.length !== expBuf.length || !crypto.timingSafeEqual(candBuf, expBuf)) {
    return {
      ok: false,
      code: 'CONFIRM_TOKEN_MISMATCH',
      error: '安全拦截：二次确认令牌与当前受影响会话列表或目标项目不匹配，请重新确认'
    };
  }
  return { ok: true };
}

function formatHumanBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function buildPreviewImpactResponse({
  action,
  sessionIds,
  existingDiskSessions,
  totalFiles,
  totalBytes,
  stateDir,
  targetProject,
  sessionDetails
}) {
  const confirmToken = issueBatchConfirmToken({
    action,
    sessionIds,
    targetProject
  });
  const backupsRoot = getBackupsRootDir(stateDir);

  return {
    ok: true,
    action,
    sessionIds,
    sessionCount: sessionIds.length,
    existingDiskSessions,
    totalFiles,
    totalBytes,
    humanSize: formatHumanBytes(totalBytes),
    backupsRoot,
    backupPathPromise: path.join(backupsRoot, `tx_${action}_<auto>`),
    targetProject: targetProject ? normalizeProjectBinding(targetProject) : null,
    confirmToken,
    sessions: sessionDetails
  };
}

function previewBatchImpact(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }
  const action = String(payload.action || 'delete').trim().toLowerCase();
  const targetProject = payload.targetProject || payload.toProject || '';

  let appDataDirs = [];
  try {
    appDataDirs = resolveBatchAppDataDirs(options);
  } catch {
    appDataDirs = [];
  }

  let totalBytes = 0;
  let totalFiles = 0;
  let existingDiskSessions = 0;
  const sessionDetails = [];

  for (const sid of sessionIds) {
    if (appDataDirs.length > 0) {
      const located = locateSessionBrainDir(sid, appDataDirs, fsImpl);
      if (located.exists) {
        const scan = scanDirectoryStatsSync(located.sessionDir, fsImpl, { ignoreAtomicTmp: true });
        if (scan.exists) {
          existingDiskSessions += 1;
          totalBytes += scan.totalBytes;
          totalFiles += scan.fileCount;
          sessionDetails.push({
            sessionId: sid,
            existsOnDisk: true,
            fileCount: scan.fileCount,
            byteLength: scan.totalBytes
          });
          continue;
        }
      }
    }
    sessionDetails.push({
      sessionId: sid,
      existsOnDisk: false,
      fileCount: 0,
      byteLength: 0
    });
  }

  return buildPreviewImpactResponse({
    action,
    sessionIds,
    existingDiskSessions,
    totalFiles,
    totalBytes,
    stateDir,
    targetProject,
    sessionDetails
  });
}

async function previewBatchImpactAsync(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsPromises(fsImpl)) {
    return previewBatchImpact(payload, options);
  }
  const stateDir = resolveBatchStateDir(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }
  const action = String(payload.action || 'delete').trim().toLowerCase();
  const targetProject = payload.targetProject || payload.toProject || '';

  let appDataDirs = [];
  try {
    appDataDirs = resolveBatchAppDataDirs(options);
  } catch {
    appDataDirs = [];
  }

  const sessionDetails = new Array(sessionIds.length);
  const concurrency = Math.min(8, sessionIds.length);
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < sessionIds.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const sid = sessionIds[idx];
      if (appDataDirs.length > 0) {
        const located = await locateSessionBrainDirAsync(sid, appDataDirs, fsImpl);
        if (located.exists) {
          const scan = await scanDirectoryStatsAsync(located.sessionDir, fsImpl, { ignoreAtomicTmp: true });
          if (scan.exists) {
            sessionDetails[idx] = {
              sessionId: sid,
              existsOnDisk: true,
              fileCount: scan.fileCount,
              byteLength: scan.totalBytes
            };
            continue;
          }
        }
      }
      sessionDetails[idx] = {
        sessionId: sid,
        existsOnDisk: false,
        fileCount: 0,
        byteLength: 0
      };
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  let totalBytes = 0;
  let totalFiles = 0;
  let existingDiskSessions = 0;
  for (const detail of sessionDetails) {
    if (detail.existsOnDisk) {
      existingDiskSessions += 1;
      totalFiles += detail.fileCount;
      totalBytes += detail.byteLength;
    }
  }

  return buildPreviewImpactResponse({
    action,
    sessionIds,
    existingDiskSessions,
    totalFiles,
    totalBytes,
    stateDir,
    targetProject,
    sessionDetails
  });
}

function capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags) {
  const metaEntries = {};
  const workspaceEntries = {};
  const tagEntries = {};

  for (const sid of sessionIds) {
    if (Object.prototype.hasOwnProperty.call(batchMeta.sessions, sid)) {
      metaEntries[sid] = {
        existed: true,
        value: JSON.parse(JSON.stringify(batchMeta.sessions[sid]))
      };
    } else {
      metaEntries[sid] = { existed: false, value: null };
    }

    if (Object.prototype.hasOwnProperty.call(batchMeta.workspaceMap, sid)) {
      workspaceEntries[sid] = {
        existed: true,
        value: JSON.parse(JSON.stringify(batchMeta.workspaceMap[sid]))
      };
    } else {
      workspaceEntries[sid] = { existed: false, value: null };
    }

    if (Object.prototype.hasOwnProperty.call(userTags.sessions, sid)) {
      tagEntries[sid] = {
        existed: true,
        value: [...userTags.sessions[sid]]
      };
    } else {
      tagEntries[sid] = { existed: false, value: [] };
    }
  }

  return {
    metaEntries,
    workspaceEntries,
    tagEntries
  };
}

function filterPrevMetadataSnapshot(prevSnapshot, allowedSessionIds) {
  if (!prevSnapshot || typeof prevSnapshot !== 'object') return prevSnapshot;
  const allowedSet = allowedSessionIds instanceof Set
    ? allowedSessionIds
    : new Set(Array.isArray(allowedSessionIds) ? allowedSessionIds : []);
  const pickAllowed = (obj) => {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [sid, val] of Object.entries(obj)) {
      if (allowedSet.has(sid)) {
        out[sid] = val;
      }
    }
    return out;
  };
  const filtered = {
    metaEntries: pickAllowed(prevSnapshot.metaEntries),
    workspaceEntries: pickAllowed(prevSnapshot.workspaceEntries),
    tagEntries: pickAllowed(prevSnapshot.tagEntries)
  };
  if (prevSnapshot.statusStoreEntries && typeof prevSnapshot.statusStoreEntries === 'object') {
    filtered.statusStoreEntries = pickAllowed(prevSnapshot.statusStoreEntries);
  }
  if (typeof prevSnapshot.statusStorePath === 'string') {
    filtered.statusStorePath = prevSnapshot.statusStorePath;
  }
  return filtered;
}

function mergeUndoTagsWithIndependentEdits(prevTags, writtenTags, currentTags) {
  const prev = Array.isArray(prevTags) ? prevTags : [];
  const written = Array.isArray(writtenTags) ? writtenTags : [];
  const current = Array.isArray(currentTags) ? currentTags : [];
  if (stringArraysEqual(current, written)) {
    return [...prev];
  }
  const writtenLower = new Set(written.map((t) => String(t).toLowerCase()));
  const currentLower = new Set(current.map((t) => String(t).toLowerCase()));
  const removedAfter = new Set(
    written
      .filter((t) => !currentLower.has(String(t).toLowerCase()))
      .map((t) => String(t).toLowerCase())
  );
  const addedAfter = current.filter((t) => !writtenLower.has(String(t).toLowerCase()));
  const merged = [];
  const seen = new Set();
  for (const t of prev) {
    const lower = String(t).toLowerCase();
    if (removedAfter.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    merged.push(t);
  }
  for (const t of addedAfter) {
    const lower = String(t).toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    merged.push(t);
  }
  return merged;
}

function restoreMetadataSnapshotSync(
  stateDir,
  prevSnapshot,
  batchMeta,
  userTags,
  fsImpl = fs,
  options = {}
) {
  if (!prevSnapshot || typeof prevSnapshot !== 'object') return;
  const metaEntries = prevSnapshot.metaEntries || {};
  const workspaceEntries = prevSnapshot.workspaceEntries || {};
  const markTxUndone = options.markTxUndone && typeof options.markTxUndone === 'object'
    ? options.markTxUndone
    : null;
  const writtenTagsBySession =
    options.writtenTagsBySession && typeof options.writtenTagsBySession === 'object'
      ? options.writtenTagsBySession
      : null;
  const mergedRestoredTagsBySession = {};

  const tagEntryKeys = Object.keys(prevSnapshot.tagEntries || {});
  if (options.skipTags !== true && tagEntryKeys.length > 0) {
    if (writtenTagsBySession) {
      updateUserTagsLockedSync(
        stateDir,
        fsImpl,
        (mergedSessions) => {
          for (const [sid, rec] of Object.entries(prevSnapshot.tagEntries || {})) {
            const prevTags = rec && rec.existed && Array.isArray(rec.value) ? [...rec.value] : [];
            let resolvedTags = prevTags;
            if (Object.prototype.hasOwnProperty.call(writtenTagsBySession, sid)) {
              const currentTags = Array.isArray(mergedSessions[sid]) ? mergedSessions[sid] : [];
              resolvedTags = mergeUndoTagsWithIndependentEdits(
                prevTags,
                writtenTagsBySession[sid],
                currentTags
              );
              mergedRestoredTagsBySession[sid] = [...resolvedTags];
            }
            if (resolvedTags.length > 0) {
              mergedSessions[sid] = [...resolvedTags];
              if (userTags && userTags.sessions) {
                userTags.sessions[sid] = [...resolvedTags];
              }
            } else {
              delete mergedSessions[sid];
              if (userTags && userTags.sessions) {
                delete userTags.sessions[sid];
              }
            }
          }
        },
        options
      );
    } else {
      for (const [sid, rec] of Object.entries(prevSnapshot.tagEntries || {})) {
        if (rec && rec.existed && Array.isArray(rec.value) && rec.value.length > 0) {
          userTags.sessions[sid] = [...rec.value];
        } else {
          delete userTags.sessions[sid];
        }
      }
      saveUserTagsSync(stateDir, userTags, fsImpl, { ...options, touchedSessionIds: tagEntryKeys });
    }
  }

  const applyMetaRestore = (targetMeta) => {
    for (const [sid, rec] of Object.entries(metaEntries)) {
      if (rec && rec.existed && rec.value) {
        targetMeta.sessions[sid] = JSON.parse(JSON.stringify(rec.value));
        if (Object.prototype.hasOwnProperty.call(mergedRestoredTagsBySession, sid)) {
          targetMeta.sessions[sid].tags = [...mergedRestoredTagsBySession[sid]];
        }
      } else if (
        Object.prototype.hasOwnProperty.call(mergedRestoredTagsBySession, sid) &&
        mergedRestoredTagsBySession[sid].length > 0
      ) {
        const ensured = ensureSessionMetaRecord(targetMeta, sid);
        ensured.tags = [...mergedRestoredTagsBySession[sid]];
      } else {
        delete targetMeta.sessions[sid];
      }
    }
    for (const [sid, rec] of Object.entries(workspaceEntries)) {
      if (rec && rec.existed && rec.value) {
        targetMeta.workspaceMap[sid] = JSON.parse(JSON.stringify(rec.value));
      } else {
        delete targetMeta.workspaceMap[sid];
      }
    }
    if (markTxUndone && markTxUndone.txId) {
      for (const txRec of Array.isArray(targetMeta.transactions) ? targetMeta.transactions : []) {
        if (txRec && txRec.txId === markTxUndone.txId) {
          txRec.undoneAt = markTxUndone.undoneAt;
        }
      }
    }
  };

  if (batchMeta && typeof batchMeta === 'object') {
    applyMetaRestore(batchMeta);
  }
  updateBatchMetaLockedSync(stateDir, fsImpl, applyMetaRestore, options.lockOptions, options);
}

async function restoreMetadataSnapshotAsync(
  stateDir,
  prevSnapshot,
  batchMeta,
  userTags,
  fsImpl = fs,
  options = {}
) {
  if (!prevSnapshot || typeof prevSnapshot !== 'object') return;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    restoreMetadataSnapshotSync(stateDir, prevSnapshot, batchMeta, userTags, fsImpl, options);
    return;
  }
  const metaEntries = prevSnapshot.metaEntries || {};
  const workspaceEntries = prevSnapshot.workspaceEntries || {};
  const markTxUndone = options.markTxUndone && typeof options.markTxUndone === 'object'
    ? options.markTxUndone
    : null;
  const writtenTagsBySession =
    options.writtenTagsBySession && typeof options.writtenTagsBySession === 'object'
      ? options.writtenTagsBySession
      : null;
  const mergedRestoredTagsBySession = {};

  const tagEntryKeys = Object.keys(prevSnapshot.tagEntries || {});
  if (options.skipTags !== true && tagEntryKeys.length > 0) {
    if (writtenTagsBySession) {
      await updateUserTagsLockedAsync(
        stateDir,
        fsImpl,
        (mergedSessions) => {
          for (const [sid, rec] of Object.entries(prevSnapshot.tagEntries || {})) {
            const prevTags = rec && rec.existed && Array.isArray(rec.value) ? [...rec.value] : [];
            let resolvedTags = prevTags;
            if (Object.prototype.hasOwnProperty.call(writtenTagsBySession, sid)) {
              const currentTags = Array.isArray(mergedSessions[sid]) ? mergedSessions[sid] : [];
              resolvedTags = mergeUndoTagsWithIndependentEdits(
                prevTags,
                writtenTagsBySession[sid],
                currentTags
              );
              mergedRestoredTagsBySession[sid] = [...resolvedTags];
            }
            if (resolvedTags.length > 0) {
              mergedSessions[sid] = [...resolvedTags];
              if (userTags && userTags.sessions) {
                userTags.sessions[sid] = [...resolvedTags];
              }
            } else {
              delete mergedSessions[sid];
              if (userTags && userTags.sessions) {
                delete userTags.sessions[sid];
              }
            }
          }
        },
        options
      );
    } else {
      for (const [sid, rec] of Object.entries(prevSnapshot.tagEntries || {})) {
        if (rec && rec.existed && Array.isArray(rec.value) && rec.value.length > 0) {
          userTags.sessions[sid] = [...rec.value];
        } else {
          delete userTags.sessions[sid];
        }
      }
      await saveUserTagsAsync(stateDir, userTags, fsImpl, {
        ...options,
        touchedSessionIds: tagEntryKeys
      });
    }
  }

  const applyMetaRestore = (targetMeta) => {
    for (const [sid, rec] of Object.entries(metaEntries)) {
      if (rec && rec.existed && rec.value) {
        targetMeta.sessions[sid] = JSON.parse(JSON.stringify(rec.value));
        if (Object.prototype.hasOwnProperty.call(mergedRestoredTagsBySession, sid)) {
          targetMeta.sessions[sid].tags = [...mergedRestoredTagsBySession[sid]];
        }
      } else if (
        Object.prototype.hasOwnProperty.call(mergedRestoredTagsBySession, sid) &&
        mergedRestoredTagsBySession[sid].length > 0
      ) {
        const ensured = ensureSessionMetaRecord(targetMeta, sid);
        ensured.tags = [...mergedRestoredTagsBySession[sid]];
      } else {
        delete targetMeta.sessions[sid];
      }
    }
    for (const [sid, rec] of Object.entries(workspaceEntries)) {
      if (rec && rec.existed && rec.value) {
        targetMeta.workspaceMap[sid] = JSON.parse(JSON.stringify(rec.value));
      } else {
        delete targetMeta.workspaceMap[sid];
      }
    }
    if (markTxUndone && markTxUndone.txId) {
      for (const txRec of Array.isArray(targetMeta.transactions) ? targetMeta.transactions : []) {
        if (txRec && txRec.txId === markTxUndone.txId) {
          txRec.undoneAt = markTxUndone.undoneAt;
        }
      }
    }
  };

  if (batchMeta && typeof batchMeta === 'object') {
    applyMetaRestore(batchMeta);
  }
  await updateBatchMetaLockedAsync(
    stateDir,
    fsImpl,
    applyMetaRestore,
    options.lockOptions,
    options
  );
}

function createVerifiedTransactionBackupSync(spec = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const {
    txId,
    action,
    stateDir,
    appDataDirs = [],
    sessionIds = [],
    prevMetaSnapshot,
    includeDiskFiles = false,
    extraMeta = {}
  } = spec;

  const backupsRoot = getBackupsRootDir(stateDir);
  fsImpl.mkdirSync(backupsRoot, { recursive: true });

  const finalBackupDir = path.join(backupsRoot, txId);
  const stagingDir = path.join(backupsRoot, `.${txId}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.staging`);

  let totalBytes = 0;
  let totalFiles = 0;
  const sessionEntries = [];
  const transcriptBrainIndex = {};

  try {
    fsImpl.mkdirSync(stagingDir, { recursive: true });

    if (includeDiskFiles) {
      for (const sid of sessionIds) {
        const located = locateSessionBrainDir(sid, appDataDirs, fsImpl);
        const scan = scanDirectoryManifestSync(located.sessionDir, fsImpl, { ignoreAtomicTmp: true });
        const backupRelDir = `files/${sid}`;
        const destSessionDir = path.join(stagingDir, 'files', sid);

        if (scan.exists) {
          cloneAndVerifyDirectoryTreeSync(located.sessionDir, destSessionDir, scan, fsImpl);
          if (typeof options.faultHook === 'function') {
            options.faultHook({ phase: 'after_backup_session', txId, sessionId: sid, destSessionDir });
          }
          verifyDirectoryMatchesManifestSync(destSessionDir, scan, fsImpl);
        }

        const transcriptFile = scan.files.find(
          (f) => f.relPath === '.system_generated/logs/transcript.jsonl' || f.relPath === 'transcript.jsonl'
        ) || null;
        const diskWsMeta = scan.exists ? readSessionDiskWorkspaceMetaSync(located.sessionDir, fsImpl) : null;
        transcriptBrainIndex[sid] = {
          sessionId: sid,
          existedOnDisk: scan.exists,
          appDataDir: located.appDataDir,
          brainDir: located.sessionDir,
          transcriptRelPath: transcriptFile ? transcriptFile.relPath : null,
          transcriptSha256: transcriptFile ? transcriptFile.sha256 : null,
          transcriptBytes: transcriptFile ? transcriptFile.size : 0,
          artifactRelPaths: scan.files
            .filter((f) => f.relPath !== (transcriptFile && transcriptFile.relPath))
            .map((f) => f.relPath),
          workspaceMetaFile: diskWsMeta ? diskWsMeta.fileName : null,
          workspaceUri: diskWsMeta ? diskWsMeta.existingUri : ''
        };

        totalBytes += scan.totalBytes;
        totalFiles += scan.fileCount;
        sessionEntries.push({
          sessionId: sid,
          existedOnDisk: scan.exists,
          appDataDir: located.appDataDir,
          originalDir: located.sessionDir,
          backupSubdir: backupRelDir,
          fileCount: scan.fileCount,
          totalBytes: scan.totalBytes,
          emptyDirs: scan.emptyDirs,
          files: scan.files
        });
      }
    }

    const manifest = {
      schemaVersion: 1,
      txId,
      action,
      createdAt: new Date().toISOString(),
      undoneAt: null,
      rolledBackAt: null,
      includeDiskFiles: Boolean(includeDiskFiles),
      sessionIds: [...sessionIds],
      sessionCount: sessionIds.length,
      totalFiles,
      totalBytes,
      extraMeta,
      prevMetaSnapshot,
      transcriptBrainIndex,
      sessions: sessionEntries
    };

    const stagingManifestPath = path.join(stagingDir, MANIFEST_FILENAME);
    const writeRes = safeWriteJsonSync(stagingManifestPath, manifest, {
      fs: fsImpl,
      validate: (obj) => Boolean(obj && obj.txId === txId && Array.isArray(obj.sessionIds))
    });
    if (!writeRes.ok) {
      const err = new Error(`写入备份事务清单 manifest.json 失败 (${writeRes.phase}): ${writeRes.error}`);
      err.code = 'MANIFEST_WRITE_FAILED';
      throw err;
    }

    renameWithRetrySync(fsImpl, stagingDir, finalBackupDir);
    return {
      txId,
      backupDir: finalBackupDir,
      manifestPath: path.join(finalBackupDir, MANIFEST_FILENAME),
      manifest,
      totalFiles,
      totalBytes
    };
  } catch (err) {
    try {
      if (fsImpl.existsSync(stagingDir)) {
        fsImpl.rmSync(stagingDir, { recursive: true, force: true });
      }
    } catch { }
    throw err;
  }
}

async function createVerifiedTransactionBackupAsync(spec = {}, options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return createVerifiedTransactionBackupSync(spec, options);
  }
  const fsp = fsImpl.promises;
  const {
    txId,
    action,
    stateDir,
    appDataDirs = [],
    sessionIds = [],
    prevMetaSnapshot,
    includeDiskFiles = false,
    deferPostWriteVerify = false,
    extraMeta = {}
  } = spec;

  const backupsRoot = getBackupsRootDir(stateDir);
  await fsp.mkdir(backupsRoot, { recursive: true });

  const finalBackupDir = path.join(backupsRoot, txId);
  const stagingDir = path.join(backupsRoot, `.${txId}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.staging`);

  let totalBytes = 0;
  let totalFiles = 0;
  const sessionEntries = [];
  const transcriptBrainIndex = {};

  try {
    await fsp.mkdir(stagingDir, { recursive: true });

    if (includeDiskFiles) {
      for (const sid of sessionIds) {
        const located = await locateSessionBrainDirAsync(sid, appDataDirs, fsImpl);
        const walked = await walkDirectoryEntriesAsync(located.sessionDir, fsImpl, {
          ignoreAtomicTmp: true
        });
        const backupRelDir = `files/${sid}`;
        const destSessionDir = path.join(stagingDir, 'files', sid);

        let files = [];
        let sessionBytes = 0;
        if (walked.exists) {
          await fsp.mkdir(destSessionDir, { recursive: true });
          for (const emptyRel of walked.emptyDirs) {
            await fsp.mkdir(path.join(destSessionDir, ...emptyRel.split('/')), { recursive: true });
          }

          const copiedFiles = await runWithConcurrency(
            walked.files,
            ASYNC_FILE_CONCURRENCY,
            async (entry) => {
              const destChecked = assertSafeManifestRelPath(entry.relPath, destSessionDir, 'backupFile');
              const digest = await streamCopyAndHashFileAsync(
                entry.absPath,
                destChecked.absPath,
                null,
                fsImpl
              );
              return {
                relPath: entry.relPath,
                size: digest.size,
                sha256: digest.sha256,
                mode: digest.mode,
                mtimeMs: digest.mtimeMs,
                ctimeMs: digest.ctimeMs,
                ...(entry.mtimeNs ? { mtimeNs: entry.mtimeNs } : {}),
                ...(entry.ctimeNs ? { ctimeNs: entry.ctimeNs } : {})
              };
            }
          );
          files = copiedFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));
          for (const f of files) {
            sessionBytes += f.size;
          }

          if (typeof options.faultHook === 'function') {
            await options.faultHook({
              phase: 'after_backup_session',
              txId,
              sessionId: sid,
              destSessionDir
            });
          }
        }

        const transcriptFile =
          files.find(
            (f) =>
              f.relPath === '.system_generated/logs/transcript.jsonl' ||
              f.relPath === 'transcript.jsonl'
          ) || null;
        const diskWsMeta = walked.exists
          ? await readSessionDiskWorkspaceMetaAsync(located.sessionDir, fsImpl)
          : null;
        transcriptBrainIndex[sid] = {
          sessionId: sid,
          existedOnDisk: walked.exists,
          appDataDir: located.appDataDir,
          brainDir: located.sessionDir,
          transcriptRelPath: transcriptFile ? transcriptFile.relPath : null,
          transcriptSha256: transcriptFile ? transcriptFile.sha256 : null,
          transcriptBytes: transcriptFile ? transcriptFile.size : 0,
          artifactRelPaths: files
            .filter((f) => f.relPath !== (transcriptFile && transcriptFile.relPath))
            .map((f) => f.relPath),
          workspaceMetaFile: diskWsMeta ? diskWsMeta.fileName : null,
          workspaceUri: diskWsMeta ? diskWsMeta.existingUri : ''
        };

        totalBytes += sessionBytes;
        totalFiles += files.length;
        sessionEntries.push({
          sessionId: sid,
          existedOnDisk: walked.exists,
          appDataDir: located.appDataDir,
          originalDir: located.sessionDir,
          backupSubdir: backupRelDir,
          fileCount: files.length,
          totalBytes: sessionBytes,
          emptyDirs: walked.emptyDirs,
          files
        });
      }

      if (!deferPostWriteVerify) {
        for (const entry of sessionEntries) {
          if (!entry.existedOnDisk) continue;
          const destSessionDir = path.join(stagingDir, 'files', entry.sessionId);
          await verifyDirectoryMatchesManifestAsync(
            destSessionDir,
            { exists: true, files: entry.files, emptyDirs: entry.emptyDirs },
            fsImpl
          );
        }
      }
    }

    const manifest = {
      schemaVersion: 1,
      txId,
      action,
      createdAt: new Date().toISOString(),
      undoneAt: null,
      rolledBackAt: null,
      includeDiskFiles: Boolean(includeDiskFiles),
      sessionIds: [...sessionIds],
      sessionCount: sessionIds.length,
      totalFiles,
      totalBytes,
      extraMeta,
      prevMetaSnapshot,
      transcriptBrainIndex,
      sessions: sessionEntries
    };

    const stagingManifestPath = path.join(stagingDir, MANIFEST_FILENAME);
    const writeRes = await safeWriteJsonBatchAsync(stagingManifestPath, manifest, {
      fs: fsImpl,
      validate: (obj) => Boolean(obj && obj.txId === txId && Array.isArray(obj.sessionIds))
    });
    if (!writeRes.ok) {
      const err = new Error(`写入备份事务清单 manifest.json 失败 (${writeRes.phase}): ${writeRes.error}`);
      err.code = 'MANIFEST_WRITE_FAILED';
      throw err;
    }

    await renameWithRetryAsync(fsImpl, stagingDir, finalBackupDir);
    return {
      txId,
      backupDir: finalBackupDir,
      manifestPath: path.join(finalBackupDir, MANIFEST_FILENAME),
      manifest,
      totalFiles,
      totalBytes
    };
  } catch (err) {
    try {
      await fsp.rm(stagingDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
}

function assertSafeBackupSessionDir(backupDir, backupSubdir, sessionId, fsImpl = fs) {
  const sid = String(sessionId || '').trim();
  if (!isValidConversationId(sid)) {
    const err = new Error(`非法会话 ID: ${sid}`);
    err.code = 'INVALID_SESSION_ID';
    throw err;
  }
  const resolvedBackupDir = path.resolve(String(backupDir || ''));
  const rawSubdir = String(
    backupSubdir !== undefined && backupSubdir !== null && String(backupSubdir).trim() !== ''
      ? backupSubdir
      : `files/${sid}`
  ).trim();
  if (!rawSubdir || /[\x00-\x1f\x7f]/.test(rawSubdir) || path.isAbsolute(rawSubdir) || /^[a-zA-Z]:/.test(rawSubdir)) {
    const err = new Error(`备份子目录路径越界拦截: ${rawSubdir}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const segments = rawSubdir.split(/[\\/]+/);
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    const err = new Error(`备份子目录包含非法路径段: ${rawSubdir}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const candidate = path.resolve(resolvedBackupDir, ...segments);
  if (!isSameOrSubPath(candidate, resolvedBackupDir)
    || normalizePathForCompare(candidate) === normalizePathForCompare(resolvedBackupDir)) {
    const err = new Error(`备份子目录越界拦截: ${candidate}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const realBackupRoot = resolveNearestExistingRealPath(resolvedBackupDir, fsImpl);
  const realCandidate = resolveNearestExistingRealPath(candidate, fsImpl);
  if (!isSameOrSubPath(realCandidate, realBackupRoot)) {
    const err = new Error(`备份子目录真实路径越界拦截: ${realCandidate}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  return candidate;
}

function assertAuthorizedRestoreSessionDir(sessionEntry, options = {}, fsImpl = fs) {
  const sid = String(sessionEntry?.sessionId || '').trim();
  if (!isValidConversationId(sid)) {
    const err = new Error(`恢复清单包含非法会话 ID: ${sid}`);
    err.code = 'INVALID_SESSION_ID';
    throw err;
  }
  const rawOriginal = String(sessionEntry?.originalDir || '').trim();
  if (!rawOriginal || /[\x00-\x1f\x7f]/.test(rawOriginal)) {
    const err = new Error(`恢复清单包含无效目标目录: ${rawOriginal}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const resolvedOriginal = path.resolve(rawOriginal);
  const appDataDirs = resolveBatchAppDataDirs(options);
  let matchedAuthorized = false;
  for (const appDir of appDataDirs) {
    const expectedBrainRoot = path.resolve(appDir, 'brain');
    const expectedSessionDir = path.resolve(expectedBrainRoot, sid);
    if (normalizePathForCompare(resolvedOriginal) !== normalizePathForCompare(expectedSessionDir)) {
      continue;
    }
    const realBrainRoot = resolveNearestExistingRealPath(expectedBrainRoot, fsImpl);
    const realOriginalParent = resolveNearestExistingRealPath(path.dirname(resolvedOriginal), fsImpl);
    if (normalizePathForCompare(realOriginalParent) !== normalizePathForCompare(realBrainRoot)) {
      continue;
    }
    if (fsImpl.existsSync(resolvedOriginal)) {
      const lst = fsImpl.lstatSync(resolvedOriginal);
      if (lst.isSymbolicLink()) {
        const err = new Error(`安全拦截：拒绝恢复至符号链接目录 (${resolvedOriginal})`);
        err.code = 'SYMLINK_BLOCKED';
        throw err;
      }
    }
    matchedAuthorized = true;
    break;
  }
  if (!matchedAuthorized) {
    const err = new Error(`恢复目标路径越界拦截：${resolvedOriginal} 不在授权 appDataDirs/brain/${sid} 内`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  assertSafeBatchDirectory(path.dirname(resolvedOriginal), 'restoreBrainDir', options);
  return resolvedOriginal;
}

async function assertSafeBackupSessionDirAsync(
  backupDir,
  backupSubdir,
  sessionId,
  fsImpl = fs,
  realpathCache = null
) {
  if (!hasAsyncFsPromises(fsImpl)) {
    return assertSafeBackupSessionDir(backupDir, backupSubdir, sessionId, fsImpl);
  }
  const sid = String(sessionId || '').trim();
  if (!isValidConversationId(sid)) {
    const err = new Error(`非法会话 ID: ${sid}`);
    err.code = 'INVALID_SESSION_ID';
    throw err;
  }
  const resolvedBackupDir = path.resolve(String(backupDir || ''));
  const rawSubdir = String(
    backupSubdir !== undefined && backupSubdir !== null && String(backupSubdir).trim() !== ''
      ? backupSubdir
      : `files/${sid}`
  ).trim();
  if (!rawSubdir || /[\x00-\x1f\x7f]/.test(rawSubdir) || path.isAbsolute(rawSubdir) || /^[a-zA-Z]:/.test(rawSubdir)) {
    const err = new Error(`备份子目录路径越界拦截: ${rawSubdir}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const segments = rawSubdir.split(/[\\/]+/);
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    const err = new Error(`备份子目录包含非法路径段: ${rawSubdir}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const candidate = path.resolve(resolvedBackupDir, ...segments);
  if (!isSameOrSubPath(candidate, resolvedBackupDir)
    || normalizePathForCompare(candidate) === normalizePathForCompare(resolvedBackupDir)) {
    const err = new Error(`备份子目录越界拦截: ${candidate}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const realBackupRoot = await resolveNearestExistingRealPathAsync(
    resolvedBackupDir,
    fsImpl,
    realpathCache
  );
  const realCandidate = await resolveNearestExistingRealPathAsync(candidate, fsImpl, null);
  if (!isSameOrSubPath(realCandidate, realBackupRoot)) {
    const err = new Error(`备份子目录真实路径越界拦截: ${realCandidate}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  return candidate;
}

async function assertAuthorizedRestoreSessionDirAsync(
  sessionEntry,
  options = {},
  fsImpl = fs,
  realpathCache = null,
  resolvedAppDataDirs = null
) {
  if (!hasAsyncFsPromises(fsImpl)) {
    return assertAuthorizedRestoreSessionDir(sessionEntry, options, fsImpl);
  }
  const fsp = fsImpl.promises;
  const sid = String(sessionEntry?.sessionId || '').trim();
  if (!isValidConversationId(sid)) {
    const err = new Error(`恢复清单包含非法会话 ID: ${sid}`);
    err.code = 'INVALID_SESSION_ID';
    throw err;
  }
  const rawOriginal = String(sessionEntry?.originalDir || '').trim();
  if (!rawOriginal || /[\x00-\x1f\x7f]/.test(rawOriginal)) {
    const err = new Error(`恢复清单包含无效目标目录: ${rawOriginal}`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  const resolvedOriginal = path.resolve(rawOriginal);
  const appDataDirs = Array.isArray(resolvedAppDataDirs)
    ? resolvedAppDataDirs
    : await resolveBatchAppDataDirsAsync(options, realpathCache);
  let matchedAuthorized = false;
  for (const appDir of appDataDirs) {
    const expectedBrainRoot = path.resolve(appDir, 'brain');
    const expectedSessionDir = path.resolve(expectedBrainRoot, sid);
    if (normalizePathForCompare(resolvedOriginal) !== normalizePathForCompare(expectedSessionDir)) {
      continue;
    }
    const realBrainRoot = await resolveNearestExistingRealPathAsync(
      expectedBrainRoot,
      fsImpl,
      realpathCache
    );
    const realOriginalParent = await resolveNearestExistingRealPathAsync(
      path.dirname(resolvedOriginal),
      fsImpl,
      realpathCache
    );
    if (normalizePathForCompare(realOriginalParent) !== normalizePathForCompare(realBrainRoot)) {
      continue;
    }
    try {
      const lst = await fsp.lstat(resolvedOriginal);
      if (lst.isSymbolicLink()) {
        const err = new Error(`安全拦截：拒绝恢复至符号链接目录 (${resolvedOriginal})`);
        err.code = 'SYMLINK_BLOCKED';
        throw err;
      }
    } catch (statErr) {
      if (!(statErr && (statErr.code === 'ENOENT' || statErr.code === 'ENOTDIR'))) {
        throw statErr;
      }
    }
    matchedAuthorized = true;
    break;
  }
  if (!matchedAuthorized) {
    const err = new Error(`恢复目标路径越界拦截：${resolvedOriginal} 不在授权 appDataDirs/brain/${sid} 内`);
    err.code = 'PATH_ESCAPE_BLOCKED';
    throw err;
  }
  await assertSafeBatchDirectoryAsync(
    path.dirname(resolvedOriginal),
    'restoreBrainDir',
    options,
    realpathCache
  );
  return resolvedOriginal;
}

function verifyBackupIntegrity(txId, options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const cleanTxId = String(txId || '').trim();
  if (!cleanTxId || !/^[a-zA-Z0-9_-]{4,120}$/.test(cleanTxId)) {
    return { ok: false, code: 'INVALID_TX_ID', error: '无效的事务 ID' };
  }
  let backupDir = path.join(getBackupsRootDir(stateDir), cleanTxId);
  let manifestPath = path.join(backupDir, MANIFEST_FILENAME);
  if (!fsImpl.existsSync(manifestPath)) {
    const legacyDirs = resolveBatchLegacyStateDirs(options, stateDir);
    for (const legDir of legacyDirs) {
      const candidateBackupDir = path.join(getBackupsRootDir(legDir), cleanTxId);
      const candidateManifestPath = path.join(candidateBackupDir, MANIFEST_FILENAME);
      if (fsImpl.existsSync(candidateManifestPath)) {
        backupDir = candidateBackupDir;
        manifestPath = candidateManifestPath;
        break;
      }
    }
  }
  if (!fsImpl.existsSync(manifestPath)) {
    return { ok: false, code: 'TX_NOT_FOUND', error: `未找到备份事务清单: ${cleanTxId}` };
  }

  let manifest;
  try {
    manifest = JSON.parse(fsImpl.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, code: 'MANIFEST_CORRUPTED', error: `解析备份清单失败: ${err.message}` };
  }
  if (!manifest || typeof manifest !== 'object' || manifest.txId !== cleanTxId) {
    return {
      ok: false,
      code: 'MANIFEST_TX_MISMATCH',
      error: `备份清单事务 ID 不匹配: expected=${cleanTxId}, actual=${manifest?.txId || ''}`,
      txId: cleanTxId
    };
  }
  const declaredIdSet = new Set(Array.isArray(manifest.sessionIds) ? manifest.sessionIds : []);
  let verifiedFileCount = 0;
  let totalBytes = 0;
  const canCheckAppData = Boolean(
    options.appDataDir
    || (Array.isArray(options.appDataDirs) && options.appDataDirs.length > 0)
    || (typeof options.homeDir === 'string' && options.homeDir.trim())
    || (options.env && (
      options.env.JETSKI_APP_DATA_DIR
      || options.env.AG_DIR
      || options.env.ANTIGRAVITY_APP_DATA_DIR
      || options.env.AG_CLI_DIR
    ))
    || !isTestOrSandboxMode(options)
  );
  if (manifest.includeDiskFiles && Array.isArray(manifest.sessions)) {
    for (const entry of manifest.sessions) {
      let backupSessionDir;
      try {
        backupSessionDir = assertSafeBackupSessionDir(backupDir, entry?.backupSubdir, entry?.sessionId, fsImpl);
        if (canCheckAppData) {
          assertAuthorizedRestoreSessionDir(entry, options, fsImpl);
        }
      } catch (err) {
        return {
          ok: false,
          code: err.code || 'PATH_ESCAPE_BLOCKED',
          error: err.message,
          txId: cleanTxId
        };
      }
      if (!declaredIdSet.has(entry.sessionId)) {
        return {
          ok: false,
          code: 'MANIFEST_SCOPE_MISMATCH',
          error: `备份清单包含超出声明范围的会话: ${entry?.sessionId || ''}`,
          txId: cleanTxId
        };
      }
      if (!entry.existedOnDisk) continue;
      try {
        const res = verifyDirectoryMatchesManifestSync(
          backupSessionDir,
          { exists: true, files: entry.files || [], emptyDirs: entry.emptyDirs || [] },
          fsImpl
        );
        verifiedFileCount += res.verifiedFileCount;
        totalBytes += res.totalBytes;
      } catch (err) {
        return {
          ok: false,
          code: err.code || 'BACKUP_CORRUPTED',
          error: err.message,
          txId: cleanTxId
        };
      }
    }
  }

  return {
    ok: true,
    txId: cleanTxId,
    action: manifest.action,
    backupDir,
    manifestPath,
    manifest,
    verifiedFileCount,
    totalBytes
  };
}

async function verifyBackupIntegrityAsync(txId, options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return verifyBackupIntegrity(txId, options);
  }
  const fsp = fsImpl.promises;
  const realpathCache = new Map();
  const stateDir = await resolveBatchStateDirAsync(options, realpathCache);
  const cleanTxId = String(txId || '').trim();
  if (!cleanTxId || !/^[a-zA-Z0-9_-]{4,120}$/.test(cleanTxId)) {
    return { ok: false, code: 'INVALID_TX_ID', error: '无效的事务 ID' };
  }
  const backupDir = path.join(getBackupsRootDir(stateDir), cleanTxId);
  const manifestPath = path.join(backupDir, MANIFEST_FILENAME);
  let manifestRaw;
  try {
    manifestRaw = await fsp.readFile(manifestPath, 'utf8');
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { ok: false, code: 'TX_NOT_FOUND', error: `未找到备份事务清单: ${cleanTxId}` };
    }
    return { ok: false, code: 'MANIFEST_CORRUPTED', error: `解析备份清单失败: ${err.message}` };
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch (err) {
    return { ok: false, code: 'MANIFEST_CORRUPTED', error: `解析备份清单失败: ${err.message}` };
  }
  if (!manifest || typeof manifest !== 'object' || manifest.txId !== cleanTxId) {
    return {
      ok: false,
      code: 'MANIFEST_TX_MISMATCH',
      error: `备份清单事务 ID 不匹配: expected=${cleanTxId}, actual=${manifest?.txId || ''}`,
      txId: cleanTxId
    };
  }
  const declaredIdSet = new Set(Array.isArray(manifest.sessionIds) ? manifest.sessionIds : []);
  let verifiedFileCount = 0;
  let totalBytes = 0;
  const canCheckAppData = Boolean(
    options.appDataDir ||
      (Array.isArray(options.appDataDirs) && options.appDataDirs.length > 0) ||
      !isTestOrSandboxMode(options)
  );
  if (manifest.includeDiskFiles && Array.isArray(manifest.sessions)) {
    const resolvedAppDataDirs = canCheckAppData
      ? await resolveBatchAppDataDirsAsync(options, realpathCache)
      : null;
    for (const entry of manifest.sessions) {
      let backupSessionDir;
      try {
        backupSessionDir = await assertSafeBackupSessionDirAsync(
          backupDir,
          entry?.backupSubdir,
          entry?.sessionId,
          fsImpl,
          realpathCache
        );
        if (canCheckAppData) {
          await assertAuthorizedRestoreSessionDirAsync(
            entry,
            options,
            fsImpl,
            realpathCache,
            resolvedAppDataDirs
          );
        }
      } catch (err) {
        return {
          ok: false,
          code: err.code || 'PATH_ESCAPE_BLOCKED',
          error: err.message,
          txId: cleanTxId
        };
      }
      if (!declaredIdSet.has(entry.sessionId)) {
        return {
          ok: false,
          code: 'MANIFEST_SCOPE_MISMATCH',
          error: `备份清单包含超出声明范围的会话: ${entry?.sessionId || ''}`,
          txId: cleanTxId
        };
      }
      if (!entry.existedOnDisk) continue;
      try {
        const res = await verifyDirectoryMatchesManifestAsync(
          backupSessionDir,
          { exists: true, files: entry.files || [], emptyDirs: entry.emptyDirs || [] },
          fsImpl
        );
        verifiedFileCount += res.verifiedFileCount;
        totalBytes += res.totalBytes;
      } catch (err) {
        return {
          ok: false,
          code: err.code || 'BACKUP_CORRUPTED',
          error: err.message,
          txId: cleanTxId
        };
      }
    }
  }

  return {
    ok: true,
    txId: cleanTxId,
    action: manifest.action,
    backupDir,
    manifestPath,
    manifest,
    verifiedFileCount,
    totalBytes
  };
}

function resolveConflictPreservedRelPath(relPath, existingRelSet, rand) {
  const slashIdx = relPath.lastIndexOf('/');
  const dirPart = slashIdx >= 0 ? relPath.slice(0, slashIdx) : '';
  const baseName = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath;
  const dotIdx = baseName.lastIndexOf('.');
  const stem = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
  const ext = dotIdx > 0 ? baseName.slice(dotIdx) : '';
  let candidateName = `${stem}.conflict-${rand}${ext}`;
  let candidateRel = dirPart ? `${dirPart}/${candidateName}` : candidateName;
  let seq = 2;
  while (existingRelSet.has(candidateRel)) {
    candidateName = `${stem}.conflict-${rand}-${seq}${ext}`;
    candidateRel = dirPart ? `${dirPart}/${candidateName}` : candidateName;
    seq += 1;
  }
  existingRelSet.add(candidateRel);
  return candidateRel;
}

function getTxWalPath(backupDir) {
  return path.join(backupDir, TX_WAL_FILENAME);
}

function writeTxWalSync(backupDir, walDoc, fsImpl = fs) {
  return safeWriteJsonSync(getTxWalPath(backupDir), walDoc, {
    fs: fsImpl,
    validate: (obj) => Boolean(obj && obj.txId === walDoc.txId)
  });
}

async function writeTxWalAsync(backupDir, walDoc, fsImpl = fs) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return writeTxWalSync(backupDir, walDoc, fsImpl);
  }
  return safeWriteJsonBatchAsync(getTxWalPath(backupDir), walDoc, {
    fs: fsImpl,
    validate: (obj) => Boolean(obj && obj.txId === walDoc.txId)
  });
}

function removeTxWalSync(backupDir, fsImpl = fs) {
  try {
    fsImpl.unlinkSync(getTxWalPath(backupDir));
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return { ok: false, code: err?.code || 'WAL_CLEANUP_FAILED', error: err?.message || String(err) };
    }
  }
  return { ok: true };
}

async function removeTxWalAsync(backupDir, fsImpl = fs) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return removeTxWalSync(backupDir, fsImpl);
  }
  try {
    await fsImpl.promises.unlink(getTxWalPath(backupDir));
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return { ok: false, code: err?.code || 'WAL_CLEANUP_FAILED', error: err?.message || String(err) };
    }
  }
  return { ok: true };
}

function hasFileMetadataChanged(actualFile, expectedFile) {
  if (!actualFile || !expectedFile) return true;
  if (actualFile.size !== expectedFile.size) return true;
  if (expectedFile.mtimeNs && actualFile.mtimeNs) {
    if (actualFile.mtimeNs !== expectedFile.mtimeNs) return true;
  } else if (Number.isFinite(expectedFile.mtimeMs) && Number.isFinite(actualFile.mtimeMs)) {
    if (Math.abs(actualFile.mtimeMs - expectedFile.mtimeMs) > 0.001) return true;
  }
  if (expectedFile.ctimeNs && actualFile.ctimeNs) {
    if (actualFile.ctimeNs !== expectedFile.ctimeNs) return true;
  } else if (Number.isFinite(expectedFile.ctimeMs) && Number.isFinite(actualFile.ctimeMs)) {
    if (Math.abs(actualFile.ctimeMs - expectedFile.ctimeMs) > 0.001) return true;
  }
  return false;
}

function updateManifestTotalsAndIndex(backup, entry) {
  const manifest = backup.manifest;
  const sessions = Array.isArray(manifest.sessions) ? manifest.sessions : [];
  let totalFiles = 0;
  let totalBytes = 0;
  for (const s of sessions) {
    totalFiles += Number(s.fileCount) || (Array.isArray(s.files) ? s.files.length : 0);
    totalBytes += Number(s.totalBytes) || 0;
  }
  manifest.totalFiles = totalFiles;
  manifest.totalBytes = totalBytes;
  backup.totalFiles = totalFiles;
  backup.totalBytes = totalBytes;

  if (entry && manifest.transcriptBrainIndex && manifest.transcriptBrainIndex[entry.sessionId]) {
    const files = Array.isArray(entry.files) ? entry.files : [];
    const transcriptFile =
      files.find(
        (f) =>
          f.relPath === '.system_generated/logs/transcript.jsonl' ||
          f.relPath === 'transcript.jsonl'
      ) || null;
    manifest.transcriptBrainIndex[entry.sessionId] = {
      ...manifest.transcriptBrainIndex[entry.sessionId],
      existedOnDisk: Boolean(entry.existedOnDisk),
      transcriptRelPath: transcriptFile ? transcriptFile.relPath : null,
      transcriptSha256: transcriptFile ? transcriptFile.sha256 : null,
      transcriptBytes: transcriptFile ? transcriptFile.size : 0,
      artifactRelPaths: files
        .filter((f) => f.relPath !== (transcriptFile && transcriptFile.relPath))
        .map((f) => f.relPath)
    };
  }
}

async function syncQuarantineDirIntoBackupAsync(quarantineDir, entry, backup, fsImpl = fs) {
  const fsp = fsImpl.promises;
  const walked = await walkDirectoryEntriesAsync(quarantineDir, fsImpl, { ignoreAtomicTmp: true });
  if (!walked.exists) {
    return { changed: false };
  }
  const expectedFiles = Array.isArray(entry.files) ? entry.files : [];
  const expectedEmptyDirs = Array.isArray(entry.emptyDirs) ? entry.emptyDirs : [];
  const expectedByRel = new Map(expectedFiles.map((f) => [f.relPath, f]));
  const actualByRel = new Map(walked.files.map((f) => [f.relPath, f]));

  const changedOrNewFiles = [];
  const removedRelPaths = [];
  for (const act of walked.files) {
    const exp = expectedByRel.get(act.relPath);
    if (!exp || hasFileMetadataChanged(act, exp)) {
      changedOrNewFiles.push(act);
    }
  }
  for (const exp of expectedFiles) {
    if (!actualByRel.has(exp.relPath)) {
      removedRelPaths.push(exp.relPath);
    }
  }
  const emptyDirsChanged =
    walked.emptyDirs.length !== expectedEmptyDirs.length
    || walked.emptyDirs.some((d, i) => d !== expectedEmptyDirs[i]);

  if (changedOrNewFiles.length === 0 && removedRelPaths.length === 0 && !emptyDirsChanged) {
    return { changed: false };
  }

  const backupSessionDir = await assertSafeBackupSessionDirAsync(
    backup.backupDir,
    entry.backupSubdir,
    entry.sessionId,
    fsImpl,
    null
  );
  await fsp.mkdir(backupSessionDir, { recursive: true });

  for (const rel of removedRelPaths) {
    const checked = assertSafeManifestRelPath(rel, backupSessionDir, 'backupRemove');
    try {
      await fsp.rm(checked.absPath, { force: true });
    } catch {}
  }

  const updatedEntriesByRel = new Map();
  for (const exp of expectedFiles) {
    if (actualByRel.has(exp.relPath)) {
      updatedEntriesByRel.set(exp.relPath, exp);
    }
  }

  if (changedOrNewFiles.length > 0) {
    const copied = await runWithConcurrency(
      changedOrNewFiles,
      ASYNC_FILE_CONCURRENCY,
      async (act) => {
        const destChecked = assertSafeManifestRelPath(act.relPath, backupSessionDir, 'backupSync');
        const digest = await streamCopyAndHashFileAsync(act.absPath, destChecked.absPath, null, fsImpl);
        return {
          relPath: act.relPath,
          size: digest.size,
          sha256: digest.sha256,
          mode: digest.mode,
          mtimeMs: digest.mtimeMs,
          ctimeMs: digest.ctimeMs,
          ...(act.mtimeNs ? { mtimeNs: act.mtimeNs } : {}),
          ...(act.ctimeNs ? { ctimeNs: act.ctimeNs } : {})
        };
      }
    );
    for (const item of copied) {
      updatedEntriesByRel.set(item.relPath, item);
    }
  }

  for (const oldEmpty of expectedEmptyDirs) {
    if (!walked.emptyDirs.includes(oldEmpty)) {
      const checked = assertSafeManifestRelPath(oldEmpty, backupSessionDir, 'backupEmptyRemove');
      try {
        const st = await fsp.lstat(checked.absPath);
        if (st.isDirectory()) {
          const children = await fsp.readdir(checked.absPath);
          if (children.length === 0) {
            await fsp.rm(checked.absPath, { recursive: true, force: true });
          }
        }
      } catch {}
    }
  }
  for (const emptyRel of walked.emptyDirs) {
    const checked = assertSafeManifestRelPath(emptyRel, backupSessionDir, 'backupEmptySync');
    await fsp.mkdir(checked.absPath, { recursive: true });
  }

  const nextFiles = Array.from(updatedEntriesByRel.values()).sort((a, b) =>
    a.relPath.localeCompare(b.relPath)
  );
  const nextBytes = nextFiles.reduce((acc, f) => acc + (Number(f.size) || 0), 0);
  entry.files = nextFiles;
  entry.emptyDirs = [...walked.emptyDirs];
  entry.fileCount = nextFiles.length;
  entry.totalBytes = nextBytes;
  entry.quarantineSyncedAt = new Date().toISOString();

  await verifyDirectoryMatchesManifestAsync(
    backupSessionDir,
    { exists: true, files: entry.files, emptyDirs: entry.emptyDirs },
    fsImpl
  );
  updateManifestTotalsAndIndex(backup, entry);
  const manifestWriteRes = await safeWriteJsonBatchAsync(backup.manifestPath, backup.manifest, {
    fs: fsImpl,
    validate: (obj) => Boolean(obj && obj.txId === backup.txId && Array.isArray(obj.sessionIds))
  });
  if (!manifestWriteRes || !manifestWriteRes.ok) {
    const err = new Error(
      `隔离快照补齐备份后更新 manifest.json 失败: ${manifestWriteRes?.error || 'unknown error'}`
    );
    err.code = manifestWriteRes?.code || 'QUARANTINE_SYNC_MANIFEST_FAILED';
    throw err;
  }
  return { changed: true, syncedFiles: changedOrNewFiles.map((f) => f.relPath) };
}

function syncQuarantineDirIntoBackupSync(quarantineDir, entry, backup, fsImpl = fs) {
  if (!fsImpl.existsSync(quarantineDir)) {
    return { changed: false };
  }
  const actualFiles = [];
  const actualEmptyDirs = [];
  function walkSync(currentDir, relPrefix) {
    const entries = fsImpl.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    let kept = 0;
    for (const ent of entries) {
      const name = ent.name;
      if (ATOMIC_TMP_FILENAME_RE.test(name)) continue;
      const absPath = path.join(currentDir, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const lst = lstatWithHighResSync(fsImpl, absPath);
      if (lst.isSymbolicLink()) {
        const err = new Error(`安全拦截：会话目录内包含非法符号链接 (${absPath})`);
        err.code = 'SYMLINK_BLOCKED';
        throw err;
      }
      kept += 1;
      if (lst.isDirectory()) {
        walkSync(absPath, relPosix);
      } else if (lst.isFile()) {
        actualFiles.push({
          relPath: relPosix,
          absPath,
          size: lst.size,
          mode: lst.mode,
          mtimeMs: lst.mtimeMs,
          ctimeMs: lst.ctimeMs,
          mtimeNs: lst.mtimeNs,
          ctimeNs: lst.ctimeNs
        });
      }
    }
    if (kept === 0 && relPrefix) {
      actualEmptyDirs.push(relPrefix);
    }
  }
  walkSync(quarantineDir, '');
  actualFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));
  actualEmptyDirs.sort((a, b) => a.localeCompare(b));

  const expectedFiles = Array.isArray(entry.files) ? entry.files : [];
  const expectedEmptyDirs = Array.isArray(entry.emptyDirs) ? entry.emptyDirs : [];
  const expectedByRel = new Map(expectedFiles.map((f) => [f.relPath, f]));
  const actualByRel = new Map(actualFiles.map((f) => [f.relPath, f]));

  const changedOrNewFiles = [];
  const removedRelPaths = [];
  for (const act of actualFiles) {
    const exp = expectedByRel.get(act.relPath);
    if (!exp || hasFileMetadataChanged(act, exp)) {
      changedOrNewFiles.push(act);
    }
  }
  for (const exp of expectedFiles) {
    if (!actualByRel.has(exp.relPath)) {
      removedRelPaths.push(exp.relPath);
    }
  }
  const emptyDirsChanged =
    actualEmptyDirs.length !== expectedEmptyDirs.length
    || actualEmptyDirs.some((d, i) => d !== expectedEmptyDirs[i]);

  if (changedOrNewFiles.length === 0 && removedRelPaths.length === 0 && !emptyDirsChanged) {
    return { changed: false };
  }

  const backupSessionDir = assertSafeBackupSessionDir(
    backup.backupDir,
    entry.backupSubdir,
    entry.sessionId,
    fsImpl
  );
  fsImpl.mkdirSync(backupSessionDir, { recursive: true });

  for (const rel of removedRelPaths) {
    const checked = assertSafeManifestRelPath(rel, backupSessionDir, 'backupRemove');
    try {
      fsImpl.rmSync(checked.absPath, { force: true });
    } catch {}
  }

  const updatedEntriesByRel = new Map();
  for (const exp of expectedFiles) {
    if (actualByRel.has(exp.relPath)) {
      updatedEntriesByRel.set(exp.relPath, exp);
    }
  }
  for (const act of changedOrNewFiles) {
    const destChecked = assertSafeManifestRelPath(act.relPath, backupSessionDir, 'backupSync');
    const digest = copyFileWithSha256VerifySync(act.absPath, destChecked.absPath, null, fsImpl);
    updatedEntriesByRel.set(act.relPath, {
      relPath: act.relPath,
      size: digest.size,
      sha256: digest.sha256,
      mode: digest.mode,
      mtimeMs: digest.mtimeMs,
      ctimeMs: digest.ctimeMs,
      ...(act.mtimeNs ? { mtimeNs: act.mtimeNs } : {}),
      ...(act.ctimeNs ? { ctimeNs: act.ctimeNs } : {})
    });
  }

  for (const emptyRel of actualEmptyDirs) {
    const checked = assertSafeManifestRelPath(emptyRel, backupSessionDir, 'backupEmptySync');
    fsImpl.mkdirSync(checked.absPath, { recursive: true });
  }

  const nextFiles = Array.from(updatedEntriesByRel.values()).sort((a, b) =>
    a.relPath.localeCompare(b.relPath)
  );
  const nextBytes = nextFiles.reduce((acc, f) => acc + (Number(f.size) || 0), 0);
  entry.files = nextFiles;
  entry.emptyDirs = [...actualEmptyDirs];
  entry.fileCount = nextFiles.length;
  entry.totalBytes = nextBytes;
  entry.quarantineSyncedAt = new Date().toISOString();

  verifyDirectoryMatchesManifestSync(
    backupSessionDir,
    { exists: true, files: entry.files, emptyDirs: entry.emptyDirs },
    fsImpl
  );
  updateManifestTotalsAndIndex(backup, entry);
  const manifestWriteRes = safeWriteJsonSync(backup.manifestPath, backup.manifest, {
    fs: fsImpl,
    validate: (obj) => Boolean(obj && obj.txId === backup.txId && Array.isArray(obj.sessionIds))
  });
  if (!manifestWriteRes || !manifestWriteRes.ok) {
    const err = new Error(
      `隔离快照补齐备份后更新 manifest.json 失败: ${manifestWriteRes?.error || 'unknown error'}`
    );
    err.code = manifestWriteRes?.code || 'QUARANTINE_SYNC_MANIFEST_FAILED';
    throw err;
  }
  return { changed: true, syncedFiles: changedOrNewFiles.map((f) => f.relPath) };
}

async function mergeExistingDirIntoRestoreStagingAsync(plan, fsImpl = fs, options = {}) {
  const fsp = fsImpl.promises;
  const preserveConflicts = options.preserveConflicts === true;
  const preserveExtraFiles = options.preserveExtraFiles !== false;
  if (!plan || !plan.existedOnDisk || !plan.stagingRestoreDir) {
    return { preservedFiles: [], preservedConflicts: [] };
  }
  let origStat;
  try {
    origStat = await fsp.lstat(plan.originalDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { preservedFiles: [], preservedConflicts: [] };
    }
    throw err;
  }
  if (origStat.isSymbolicLink() || !origStat.isDirectory()) {
    return { preservedFiles: [], preservedConflicts: [] };
  }

  const walkedExisting = await walkDirectoryEntriesAsync(plan.originalDir, fsImpl, {
    ignoreAtomicTmp: true
  });
  if (!walkedExisting.exists) {
    return { preservedFiles: [], preservedConflicts: [] };
  }

  const expectedByRel = new Map(
    (Array.isArray(plan.expectedSpec?.files) ? plan.expectedSpec.files : []).map((f) => [f.relPath, f])
  );
  const existingRelSet = new Set(expectedByRel.keys());
  const preservedFiles = [];
  const preservedConflicts = [];
  const rand = crypto.randomBytes(3).toString('hex');

  for (const file of walkedExisting.files) {
    const exp = expectedByRel.get(file.relPath);
    if (!exp) {
      if (!preserveExtraFiles) continue;
      const destChecked = assertSafeManifestRelPath(file.relPath, plan.stagingRestoreDir, 'preserveNew');
      await streamCopyAndHashFileAsync(file.absPath, destChecked.absPath, null, fsImpl);
      existingRelSet.add(file.relPath);
      preservedFiles.push(file.relPath);
      continue;
    }
    if (!preserveConflicts) continue;
    let sameContent = false;
    if (file.size === exp.size) {
      const digest = await computeFileSha256Async(file.absPath, fsImpl);
      if (digest.size === exp.size && digest.sha256 === exp.sha256) {
        sameContent = true;
      }
    }
    if (!sameContent) {
      const conflictRel = resolveConflictPreservedRelPath(file.relPath, existingRelSet, rand);
      const destChecked = assertSafeManifestRelPath(conflictRel, plan.stagingRestoreDir, 'preserveConflict');
      await streamCopyAndHashFileAsync(file.absPath, destChecked.absPath, null, fsImpl);
      preservedConflicts.push({ originalRelPath: file.relPath, preservedRelPath: conflictRel });
    }
  }

  if (preserveExtraFiles) {
    for (const emptyRel of walkedExisting.emptyDirs) {
      const destChecked = assertSafeManifestRelPath(emptyRel, plan.stagingRestoreDir, 'preserveEmptyDir');
      await fsp.mkdir(destChecked.absPath, { recursive: true });
    }
  }

  return { preservedFiles, preservedConflicts };
}

function mergeExistingDirIntoRestoreStagingSync(originalDir, stagingRestoreDir, expectedSpec, fsImpl = fs, options = {}) {
  const preserveConflicts = options.preserveConflicts === true;
  const preserveExtraFiles = options.preserveExtraFiles !== false;
  if (!fsImpl.existsSync(originalDir)) {
    return { preservedFiles: [], preservedConflicts: [] };
  }
  const origStat = fsImpl.lstatSync(originalDir);
  if (origStat.isSymbolicLink() || !origStat.isDirectory()) {
    return { preservedFiles: [], preservedConflicts: [] };
  }
  const scannedExisting = scanDirectoryManifestSync(originalDir, fsImpl, { ignoreAtomicTmp: true });
  if (!scannedExisting.exists) {
    return { preservedFiles: [], preservedConflicts: [] };
  }
  const expectedByRel = new Map(
    (Array.isArray(expectedSpec?.files) ? expectedSpec.files : []).map((f) => [f.relPath, f])
  );
  const existingRelSet = new Set(expectedByRel.keys());
  const preservedFiles = [];
  const preservedConflicts = [];
  const rand = crypto.randomBytes(3).toString('hex');

  for (const file of scannedExisting.files) {
    const srcChecked = assertSafeManifestRelPath(file.relPath, originalDir, 'preserveSrc');
    const exp = expectedByRel.get(file.relPath);
    if (!exp) {
      if (!preserveExtraFiles) continue;
      const destChecked = assertSafeManifestRelPath(file.relPath, stagingRestoreDir, 'preserveNew');
      copyFileWithSha256VerifySync(srcChecked.absPath, destChecked.absPath, null, fsImpl);
      existingRelSet.add(file.relPath);
      preservedFiles.push(file.relPath);
      continue;
    }
    if (!preserveConflicts) continue;
    if (file.size !== exp.size || file.sha256 !== exp.sha256) {
      const conflictRel = resolveConflictPreservedRelPath(file.relPath, existingRelSet, rand);
      const destChecked = assertSafeManifestRelPath(conflictRel, stagingRestoreDir, 'preserveConflict');
      copyFileWithSha256VerifySync(srcChecked.absPath, destChecked.absPath, null, fsImpl);
      preservedConflicts.push({ originalRelPath: file.relPath, preservedRelPath: conflictRel });
    }
  }
  if (preserveExtraFiles) {
    for (const emptyRel of scannedExisting.emptyDirs) {
      const destChecked = assertSafeManifestRelPath(emptyRel, stagingRestoreDir, 'preserveEmptyDir');
      fsImpl.mkdirSync(destChecked.absPath, { recursive: true });
    }
  }
  return { preservedFiles, preservedConflicts };
}

async function finalizeCommitFailureCompensationAsync(ctx) {
  const {
    txId,
    action,
    stateDir,
    sessionIds,
    targetEntries = [],
    backup,
    nowIso,
    commitErr,
    defaultErrorCode,
    rescueSummary,
    preserveConflicts = false,
    rollbackExtraFn = null,
    fsImpl = fs,
    options = {}
  } = ctx;

  const rollbackErrors = [];
  const rolledBackSessionIds = [];
  const preservedFilesBySession = {};
  const preservedConflictsBySession = {};
  let rollbackVerifiedFiles = 0;

  for (const entry of targetEntries) {
    try {
      if (typeof options.faultHook === 'function') {
        await options.faultHook({
          phase: 'before_rollback_session',
          txId,
          action,
          sessionId: entry.sessionId,
          sessionDir: entry.originalDir
        });
      }
      const res = await restoreSingleSessionDirAtomicallyAsync(
        entry,
        backup.backupDir,
        fsImpl,
        { ...options, preserveConflicts, preserveExtraFiles: true }
      );
      rollbackVerifiedFiles += res.verifiedFileCount;
      rolledBackSessionIds.push(entry.sessionId);
      if (Array.isArray(res.preservedFiles) && res.preservedFiles.length > 0) {
        preservedFilesBySession[entry.sessionId] = res.preservedFiles;
      }
      if (Array.isArray(res.preservedConflicts) && res.preservedConflicts.length > 0) {
        preservedConflictsBySession[entry.sessionId] = res.preservedConflicts;
      }
    } catch (rbErr) {
      rollbackErrors.push({
        sessionId: entry.sessionId,
        code: rbErr?.code || 'SESSION_ROLLBACK_FAILED',
        error: rbErr?.message || String(rbErr)
      });
    }
  }

  if (typeof rollbackExtraFn === 'function') {
    await rollbackExtraFn(rollbackErrors);
  }

  const rolledBackSet = new Set(rolledBackSessionIds);
  const remainingSessionIds = targetEntries
    .map((entry) => entry?.sessionId)
    .filter((sid) => sid && !rolledBackSet.has(sid));

  const rollbackIso = new Date().toISOString();
  let fullyRolledBack = rollbackErrors.length === 0 && remainingSessionIds.length === 0;
  let rescueTransactionSaved = false;
  let rescueSaveError = '';

  const remainingSet = new Set(remainingSessionIds);
  const scopedSessions =
    remainingSessionIds.length > 0
      ? (Array.isArray(backup.manifest.sessions)
          ? backup.manifest.sessions.filter((entry) => entry && remainingSet.has(entry.sessionId))
          : [])
      : [];
  const scopedTotalFiles = scopedSessions.reduce(
    (acc, entry) =>
      acc + (Number(entry.fileCount) || (Array.isArray(entry.files) ? entry.files.length : 0)),
    0
  );
  const scopedTotalBytes = scopedSessions.reduce(
    (acc, entry) => acc + (Number(entry.totalBytes) || 0),
    0
  );

  try {
    backup.manifest.rollbackReason = commitErr?.message || String(commitErr);
    backup.manifest.rolledBackSessionIds = rolledBackSessionIds;
    if (fullyRolledBack) {
      backup.manifest.rolledBackAt = rollbackIso;
      backup.manifest.rescueRequired = false;
    } else {
      backup.manifest.rolledBackAt = null;
      backup.manifest.undoneAt = null;
      backup.manifest.partialRollback = true;
      backup.manifest.rescueRequired = true;
      backup.manifest.rollbackErrors = rollbackErrors;
      if (remainingSessionIds.length > 0) {
        backup.manifest.partial = true;
        backup.manifest.originalSessionIds = Array.isArray(backup.manifest.originalSessionIds)
          ? backup.manifest.originalSessionIds
          : [...backup.manifest.sessionIds];
        backup.manifest.sessionIds = [...remainingSessionIds];
        backup.manifest.sessions = scopedSessions;
        backup.manifest.totalFiles = scopedTotalFiles;
        backup.manifest.totalBytes = scopedTotalBytes;
        backup.manifest.prevMetaSnapshot = filterPrevMetadataSnapshot(
          backup.manifest.prevMetaSnapshot,
          remainingSet
        );
      }
    }
    const manifestWriteRes = await safeWriteJsonBatchAsync(backup.manifestPath, backup.manifest, {
      fs: fsImpl
    });
    if (!manifestWriteRes || !manifestWriteRes.ok) {
      rollbackErrors.push({
        sessionId: null,
        code: manifestWriteRes?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
        error: manifestWriteRes?.error || 'manifest rollback write failed'
      });
      fullyRolledBack = false;
    }
  } catch (manifestRbErr) {
    rollbackErrors.push({
      sessionId: null,
      code: manifestRbErr?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
      error: manifestRbErr?.message || String(manifestRbErr)
    });
    fullyRolledBack = false;
  }

  if (fullyRolledBack) {
    await removeTxWalAsync(backup.backupDir, fsImpl);
  } else {
    const rescueIds = remainingSessionIds.length > 0 ? remainingSessionIds : sessionIds;
    await writeTxWalAsync(
      backup.backupDir,
      {
        schemaVersion: 1,
        txId,
        action,
        state: 'rollback_failed',
        phase: 'compensation_failed',
        createdAt: nowIso,
        sessionIds: [...rescueIds],
        progressedSessionIds: [...rescueIds],
        rollbackErrors,
        backupDir: backup.backupDir
      },
      fsImpl
    );
    try {
      await updateBatchMetaLockedAsync(
        stateDir,
        fsImpl,
        (diskMeta) => {
          appendTransactionRecord(diskMeta, {
            txId,
            action,
            sessionIds: [...rescueIds],
            sessionCount: rescueIds.length,
            totalBytes: remainingSessionIds.length > 0 ? scopedTotalBytes : backup.totalBytes,
            totalFiles: remainingSessionIds.length > 0 ? scopedTotalFiles : backup.totalFiles,
            backupDir: backup.backupDir,
            createdAt: nowIso,
            undoneAt: null,
            partialFailure: true,
            rescueTransaction: true,
            partial: remainingSessionIds.length > 0 && remainingSessionIds.length < sessionIds.length,
            rolledBackSessionIds,
            rollbackErrors,
            summary: rescueSummary || `操作提交失败待一键撤销恢复 (${rescueIds.length} 个会话)`
          });
        },
        options.lockOptions,
        options
      );
      rescueTransactionSaved = true;
    } catch (rescueErr) {
      rescueSaveError = rescueErr?.message || String(rescueErr);
    }
  }

  const rollbackErrorMsg = rollbackErrors.length > 0
    ? rollbackErrors.map((e) => (e.sessionId ? `${e.sessionId}: ${e.error}` : e.error)).join('; ')
    : '';

  return {
    ok: false,
    code: commitErr?.code || defaultErrorCode,
    error: commitErr?.message || String(commitErr),
    txId,
    backupDir: backup.backupDir,
    manifestPath: backup.manifestPath,
    rolledBack: fullyRolledBack,
    rollbackVerifiedFiles,
    rolledBackSessionIds,
    stillDeletedIds: remainingSessionIds,
    rescueTransactionSaved,
    ...(rescueSaveError ? { rescueSaveError } : {}),
    ...(Object.keys(preservedFilesBySession).length > 0 ? { preservedFilesBySession } : {}),
    ...(Object.keys(preservedConflictsBySession).length > 0 ? { preservedConflictsBySession } : {}),
    ...(rollbackErrors.length > 0 ? { rollbackError: rollbackErrorMsg, rollbackErrors } : {})
  };
}

function restoreSingleSessionDirAtomicallySync(sessionEntry, backupDir, fsImpl = fs, options = {}) {
  const originalDir = assertAuthorizedRestoreSessionDir(sessionEntry, options, fsImpl);
  const backupSessionDir = assertSafeBackupSessionDir(
    backupDir,
    sessionEntry?.backupSubdir,
    sessionEntry?.sessionId,
    fsImpl
  );

  if (!sessionEntry.existedOnDisk) {
    if (fsImpl.existsSync(originalDir)) {
      fsImpl.rmSync(originalDir, { recursive: true, force: true });
    }
    return { verifiedFileCount: 0, totalBytes: 0, preservedFiles: [], preservedConflicts: [] };
  }

  const expectedSpec = {
    exists: true,
    files: sessionEntry.files || [],
    emptyDirs: sessionEntry.emptyDirs || []
  };

  verifyDirectoryMatchesManifestSync(backupSessionDir, expectedSpec, fsImpl);

  const parentDir = path.dirname(originalDir);
  fsImpl.mkdirSync(parentDir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const stagingRestoreDir = path.join(parentDir, `.restore-${sessionEntry.sessionId}-${rand}.staging`);
  const prevSwapDir = path.join(parentDir, `.prev-${sessionEntry.sessionId}-${rand}.swap`);

  let swappedExisting = false;
  try {
    const stagedVerify = cloneAndVerifyDirectoryTreeSync(backupSessionDir, stagingRestoreDir, expectedSpec, fsImpl);
    const preserved = mergeExistingDirIntoRestoreStagingSync(
      originalDir,
      stagingRestoreDir,
      expectedSpec,
      fsImpl,
      options
    );

    if (fsImpl.existsSync(originalDir)) {
      renameWithRetrySync(fsImpl, originalDir, prevSwapDir);
      swappedExisting = true;
    }

    renameWithRetrySync(fsImpl, stagingRestoreDir, originalDir);

    let finalVerify = stagedVerify;
    if (preserved.preservedFiles.length === 0 && preserved.preservedConflicts.length === 0) {
      finalVerify = verifyDirectoryMatchesManifestSync(originalDir, expectedSpec, fsImpl);
    }

    if (swappedExisting && fsImpl.existsSync(prevSwapDir)) {
      fsImpl.rmSync(prevSwapDir, { recursive: true, force: true });
    }
    return {
      ...finalVerify,
      preservedFiles: preserved.preservedFiles,
      preservedConflicts: preserved.preservedConflicts
    };
  } catch (err) {
    try {
      if (fsImpl.existsSync(stagingRestoreDir)) {
        fsImpl.rmSync(stagingRestoreDir, { recursive: true, force: true });
      }
    } catch { }
    if (swappedExisting && !fsImpl.existsSync(originalDir) && fsImpl.existsSync(prevSwapDir)) {
      try { renameWithRetrySync(fsImpl, prevSwapDir, originalDir); } catch { }
    }
    throw err;
  }
}

async function stageSingleSessionDirRestoreAsync(
  sessionEntry,
  backupDir,
  fsImpl = fs,
  options = {}
) {
  const fsp = fsImpl.promises;
  const realpathCache = options._realpathCache instanceof Map ? options._realpathCache : null;
  const resolvedAppDataDirs = Array.isArray(options._resolvedAppDataDirs)
    ? options._resolvedAppDataDirs
    : null;
  const originalDir = await assertAuthorizedRestoreSessionDirAsync(
    sessionEntry,
    options,
    fsImpl,
    realpathCache,
    resolvedAppDataDirs
  );
  const backupSessionDir = await assertSafeBackupSessionDirAsync(
    backupDir,
    sessionEntry?.backupSubdir,
    sessionEntry?.sessionId,
    fsImpl,
    realpathCache
  );
  const parentDir = path.dirname(originalDir);
  const rand = crypto.randomBytes(4).toString('hex');
  const prevSwapDir = path.join(parentDir, `.prev-${sessionEntry.sessionId}-${rand}.swap`);

  if (!sessionEntry.existedOnDisk) {
    return {
      sessionEntry,
      originalDir,
      parentDir,
      existedOnDisk: false,
      stagingRestoreDir: null,
      prevSwapDir,
      expectedSpec: null,
      verifiedFileCount: 0,
      totalBytes: 0,
      swappedExisting: false,
      placedNew: false,
      preservedFiles: [],
      preservedConflicts: []
    };
  }

  const expectedSpec = {
    exists: true,
    files: Array.isArray(sessionEntry.files) ? sessionEntry.files : [],
    emptyDirs: Array.isArray(sessionEntry.emptyDirs) ? sessionEntry.emptyDirs : []
  };

  normalizeAndValidateManifestFiles(expectedSpec.files, backupSessionDir);
  const validatedBackupEmptyDirs = normalizeAndValidateManifestEmptyDirs(
    expectedSpec.emptyDirs,
    backupSessionDir
  );

  const walkedBackup = await walkDirectoryEntriesAsync(backupSessionDir, fsImpl);
  if (!walkedBackup.exists) {
    const err = new Error(`会话目录缺失，校验未通过: ${backupSessionDir}`);
    err.code = 'MISSING_TARGET_DIR';
    throw err;
  }
  if (walkedBackup.files.length !== expectedSpec.files.length) {
    const err = new Error(
      `会话目录文件数量不一致 (${backupSessionDir}): expected=${expectedSpec.files.length}, actual=${walkedBackup.files.length}`
    );
    err.code = 'FILE_COUNT_MISMATCH';
    throw err;
  }
  for (let i = 0; i < expectedSpec.files.length; i += 1) {
    const exp = expectedSpec.files[i];
    const act = walkedBackup.files[i];
    if (act.relPath !== exp.relPath) {
      const err = new Error(
        `逐文件 SHA-256 完整性校验失败 (${backupSessionDir}/${exp.relPath}): expected=${exp.size}/${exp.sha256}, actual=${act.relPath}:${act.size}/<path_mismatch>`
      );
      err.code = 'SHA256_INTEGRITY_MISMATCH';
      throw err;
    }
  }
  const actualBackupEmptyDirs = Array.isArray(walkedBackup.emptyDirs) ? walkedBackup.emptyDirs : [];
  if (actualBackupEmptyDirs.length !== validatedBackupEmptyDirs.length) {
    const err = new Error(
      `空子目录结构数量不一致 (${backupSessionDir}): expected=${validatedBackupEmptyDirs.length}, actual=${actualBackupEmptyDirs.length}`
    );
    err.code = 'EMPTY_DIR_MISMATCH';
    throw err;
  }
  for (let i = 0; i < validatedBackupEmptyDirs.length; i += 1) {
    const expEmpty = validatedBackupEmptyDirs[i];
    if (actualBackupEmptyDirs[i] !== expEmpty.normalizedRel) {
      const err = new Error(
        `空子目录结构不匹配 (${backupSessionDir}): expected=${expEmpty.normalizedRel}, actual=${actualBackupEmptyDirs[i]}`
      );
      err.code = 'EMPTY_DIR_MISMATCH';
      throw err;
    }
    let st;
    try {
      st = await fsp.lstat(expEmpty.absPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const missingErr = new Error(`空子目录结构缺失 (${expEmpty.absPath})`);
        missingErr.code = 'EMPTY_DIR_MISSING';
        throw missingErr;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      const symErr = new Error(`安全拦截：备份空子目录为符号链接 (${expEmpty.absPath})`);
      symErr.code = 'SYMLINK_BLOCKED';
      throw symErr;
    }
    if (!st.isDirectory()) {
      const dirErr = new Error(`备份空子目录条目不是目录 (${expEmpty.absPath})`);
      dirErr.code = 'NOT_A_DIRECTORY';
      throw dirErr;
    }
  }

  await fsp.mkdir(parentDir, { recursive: true });
  const stagingRestoreDir = path.join(parentDir, `.restore-${sessionEntry.sessionId}-${rand}.staging`);

  try {
    await fsp.mkdir(stagingRestoreDir, { recursive: true });
    const validatedStageEmptyDirs = normalizeAndValidateManifestEmptyDirs(
      expectedSpec.emptyDirs,
      stagingRestoreDir
    );
    for (const expEmpty of validatedStageEmptyDirs) {
      await fsp.mkdir(expEmpty.absPath, { recursive: true });
    }

    await runWithConcurrency(expectedSpec.files, ASYNC_FILE_CONCURRENCY, async (entry) => {
      const srcChecked = assertSafeManifestRelPath(entry.relPath, backupSessionDir, 'backupFile');
      const destChecked = assertSafeManifestRelPath(entry.relPath, stagingRestoreDir, 'restoreFile');
      await streamCopyAndHashFileAsync(srcChecked.absPath, destChecked.absPath, entry, fsImpl);
    });

    const verified = await verifyDirectoryMatchesManifestAsync(
      stagingRestoreDir,
      expectedSpec,
      fsImpl
    );

    const plan = {
      sessionEntry,
      originalDir,
      parentDir,
      existedOnDisk: true,
      stagingRestoreDir,
      prevSwapDir,
      expectedSpec,
      verifiedFileCount: verified.verifiedFileCount,
      totalBytes: verified.totalBytes,
      swappedExisting: false,
      placedNew: false,
      preservedFiles: [],
      preservedConflicts: []
    };
    const preserved = await mergeExistingDirIntoRestoreStagingAsync(plan, fsImpl, options);
    plan.preservedFiles = preserved.preservedFiles;
    plan.preservedConflicts = preserved.preservedConflicts;
    return plan;
  } catch (err) {
    try {
      await fsp.rm(stagingRestoreDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
}

async function cleanupStagedRestorePlansAsync(plans, fsImpl = fs) {
  const fsp = fsImpl.promises;
  for (const plan of Array.isArray(plans) ? plans : []) {
    if (plan && plan.stagingRestoreDir) {
      try {
        await fsp.rm(plan.stagingRestoreDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

async function rollbackCommittedRestorePlansAsync(plans, fsImpl = fs) {
  const fsp = fsImpl.promises;
  const rollbackErrors = [];
  const list = Array.isArray(plans) ? plans : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const plan = list[i];
    if (!plan) continue;
    const sid = plan.sessionEntry?.sessionId || null;
    if (plan.placedNew) {
      try {
        await fsp.rm(plan.originalDir, { recursive: true, force: true });
      } catch (rmErr) {
        rollbackErrors.push({
          sessionId: sid,
          code: rmErr?.code || 'UNDO_FILE_ROLLBACK_RM_FAILED',
          error: rmErr?.message || String(rmErr)
        });
      }
    }
    if (plan.swappedExisting) {
      let origMissing = false;
      try {
        await fsp.lstat(plan.originalDir);
      } catch (statErr) {
        if (statErr && (statErr.code === 'ENOENT' || statErr.code === 'ENOTDIR')) {
          origMissing = true;
        }
      }
      if (origMissing) {
        try {
          await renameWithRetryAsync(fsImpl, plan.prevSwapDir, plan.originalDir);
        } catch (rbErr) {
          rollbackErrors.push({
            sessionId: sid,
            code: rbErr?.code || 'UNDO_FILE_ROLLBACK_SWAP_FAILED',
            error: rbErr?.message || String(rbErr)
          });
        }
      }
    }
    if (plan.stagingRestoreDir) {
      try {
        await fsp.rm(plan.stagingRestoreDir, { recursive: true, force: true });
      } catch {}
    }
  }
  return rollbackErrors;
}

async function restoreSingleSessionDirAtomicallyAsync(
  sessionEntry,
  backupDir,
  fsImpl = fs,
  options = {}
) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return restoreSingleSessionDirAtomicallySync(sessionEntry, backupDir, fsImpl, options);
  }
  const fsp = fsImpl.promises;
  const plan = await stageSingleSessionDirRestoreAsync(sessionEntry, backupDir, fsImpl, options);

  try {
    let originalExists = true;
    try {
      await fsp.lstat(plan.originalDir);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        originalExists = false;
      } else {
        throw err;
      }
    }

    if (originalExists) {
      await renameWithRetryAsync(fsImpl, plan.originalDir, plan.prevSwapDir);
      plan.swappedExisting = true;
    }

    if (plan.existedOnDisk) {
      await renameWithRetryAsync(fsImpl, plan.stagingRestoreDir, plan.originalDir);
      plan.placedNew = true;
    }

    if (plan.swappedExisting) {
      try {
        await fsp.rm(plan.prevSwapDir, { recursive: true, force: true });
      } catch {}
    }
    return {
      verifiedFileCount: plan.verifiedFileCount,
      totalBytes: plan.totalBytes,
      preservedFiles: plan.preservedFiles || [],
      preservedConflicts: plan.preservedConflicts || []
    };
  } catch (err) {
    await rollbackCommittedRestorePlansAsync([plan], fsImpl);
    throw err;
  }
}

function ensureSessionMetaRecord(batchMeta, sessionId) {
  if (!batchMeta.sessions[sessionId] || typeof batchMeta.sessions[sessionId] !== 'object') {
    batchMeta.sessions[sessionId] = {
      sessionId,
      pinned: false,
      pinnedAt: null,
      archived: false,
      archivedAt: null,
      status: null,
      statusUpdatedAt: 0,
      statusSource: '',
      tags: [],
      projectUri: '',
      projectName: '',
      updatedAt: new Date().toISOString()
    };
  }
  return batchMeta.sessions[sessionId];
}

function appendTransactionRecord(batchMeta, record) {
  if (!Array.isArray(batchMeta.transactions)) {
    batchMeta.transactions = [];
  }
  batchMeta.transactions.push(record);
  if (batchMeta.transactions.length > MAX_TRANSACTION_HISTORY) {
    batchMeta.transactions = batchMeta.transactions.slice(-MAX_TRANSACTION_HISTORY);
  }
}

function deleteBackedUpSessionsAtomicallySync(spec, options = {}) {
  const {
    txId,
    action,
    stateDir,
    sessionIds,
    backup,
    nowIso,
    rmForce = false,
    validateParent = false,
    rescueSummary = ''
  } = spec;
  const fsImpl = options.fs || fs;
  const deletedEntries = [];
  let currentEntry = null;
  const walDoc = {
    schemaVersion: 1,
    txId,
    action,
    state: 'in_progress',
    phase: 'deleting',
    createdAt: nowIso,
    sessionIds: [...sessionIds],
    progressedSessionIds: [],
    backupDir: backup.backupDir
  };
  writeTxWalSync(backup.backupDir, walDoc, fsImpl);

  try {
    const manifestSessions = Array.isArray(backup?.manifest?.sessions) ? backup.manifest.sessions : [];
    const useCustomRm = fsImpl.rmSync !== fs.rmSync;
    for (let idx = 0; idx < manifestSessions.length; idx += 1) {
      const entry = manifestSessions[idx];
      currentEntry = entry;
      if (entry.existedOnDisk && fsImpl.existsSync(entry.originalDir)) {
        if (validateParent) {
          assertSafeBatchDirectory(path.dirname(entry.originalDir), 'deleteBrainParent', options);
        }
        if (typeof options.faultHook === 'function') {
          options.faultHook({
            phase: 'before_delete_session',
            txId,
            action,
            sessionId: entry.sessionId,
            index: idx,
            sessionDir: entry.originalDir
          });
        }
        if (useCustomRm) {
          syncQuarantineDirIntoBackupSync(entry.originalDir, entry, backup, fsImpl);
          fsImpl.rmSync(entry.originalDir, { recursive: true, force: rmForce });
        } else {
          const parentDir = path.dirname(entry.originalDir);
          const qRand = crypto.randomBytes(4).toString('hex');
          const quarantineDir = path.join(parentDir, `.delete-quarantine-${entry.sessionId}-${qRand}.tmp`);
          renameWithRetrySync(fsImpl, entry.originalDir, quarantineDir);
          try {
            syncQuarantineDirIntoBackupSync(quarantineDir, entry, backup, fsImpl);
            fsImpl.rmSync(quarantineDir, { recursive: true, force: true });
          } catch (qErr) {
            if (!fsImpl.existsSync(entry.originalDir) && fsImpl.existsSync(quarantineDir)) {
              try {
                renameWithRetrySync(fsImpl, quarantineDir, entry.originalDir);
              } catch {}
            }
            throw qErr;
          }
        }
        deletedEntries.push(entry);
        walDoc.progressedSessionIds.push(entry.sessionId);
        writeTxWalSync(backup.backupDir, walDoc, fsImpl);
      }
    }
    return { ok: true, deletedEntries };
  } catch (deleteErr) {
    const failedEntry = currentEntry;
    const failedSessionId = failedEntry?.sessionId || null;
    const entriesToRestore = [...deletedEntries];

    if (failedEntry && failedEntry.existedOnDisk && !entriesToRestore.includes(failedEntry)) {
      let failedIntact = false;
      if (fsImpl.existsSync(failedEntry.originalDir)) {
        try {
          verifyDirectoryMatchesManifestSync(
            failedEntry.originalDir,
            { exists: true, files: failedEntry.files || [], emptyDirs: failedEntry.emptyDirs || [] },
            fsImpl
          );
          failedIntact = true;
        } catch {
          failedIntact = false;
        }
      }
      if (!failedIntact) {
        entriesToRestore.push(failedEntry);
      }
    }

    let rollbackVerifiedFiles = 0;
    const rollbackErrors = [];
    const rolledBackSessionIds = [];
    for (const entry of entriesToRestore) {
      try {
        if (typeof options.faultHook === 'function') {
          options.faultHook({
            phase: 'before_rollback_session',
            txId,
            action,
            sessionId: entry.sessionId,
            sessionDir: entry.originalDir
          });
        }
        const res = restoreSingleSessionDirAtomicallySync(entry, backup.backupDir, fsImpl, options);
        rollbackVerifiedFiles += res.verifiedFileCount;
        rolledBackSessionIds.push(entry.sessionId);
      } catch (entryRbErr) {
        rollbackErrors.push({
          sessionId: entry.sessionId,
          code: entryRbErr?.code || 'SESSION_ROLLBACK_FAILED',
          error: entryRbErr?.message || String(entryRbErr)
        });
      }
    }

    const rollbackIso = new Date().toISOString();

    const stillDeletedIds = rollbackErrors.map((e) => e.sessionId).filter(Boolean);
    const damaged = new Set(stillDeletedIds);
    const fullyRolledBack = damaged.size === 0;
    let rescueTransactionSaved = false;
    let rescueSaveError = '';

    try {
      backup.manifest.rollbackReason = deleteErr?.message || String(deleteErr);
      backup.manifest.failedSessionId = failedSessionId;
      backup.manifest.rolledBackSessionIds = rolledBackSessionIds;
      if (fullyRolledBack) {
        backup.manifest.rolledBackAt = rollbackIso;
      } else {
        const manifest = backup.manifest;
        manifest.partial = true;
        manifest.originalSessionIds = sessionIds;
        manifest.sessionIds = stillDeletedIds;
        manifest.sessions = manifest.sessions.filter(entry => damaged.has(entry.sessionId));
        manifest.totalFiles = manifest.sessions.reduce((n, e) => n + e.files.length, 0);
        manifest.totalBytes = manifest.sessions.reduce((n, e) => n + e.totalBytes, 0);
        manifest.prevMetaSnapshot = filterPrevMetadataSnapshot(manifest.prevMetaSnapshot, damaged);
        backup.manifest.partialRollback = true;
        backup.manifest.rescueRequired = true;
        backup.manifest.rollbackErrors = rollbackErrors;
        backup.manifest.undoneAt = null;
      }
      const manifestWriteRes = safeWriteJsonSync(backup.manifestPath, backup.manifest, { fs: fsImpl });
      if (!manifestWriteRes || !manifestWriteRes.ok) {
        rollbackErrors.push({
          sessionId: null,
          code: manifestWriteRes?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
          error: manifestWriteRes?.error || 'manifest rollback write failed'
        });
      }
    } catch (manifestRbErr) {
      rollbackErrors.push({
        sessionId: null,
        code: manifestRbErr?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
        error: manifestRbErr?.message || String(manifestRbErr)
      });
    }
    if (fullyRolledBack && rollbackErrors.length === 0) {
      removeTxWalSync(backup.backupDir, fsImpl);
    }

    if (!fullyRolledBack) {
      try {
        updateBatchMetaLockedSync(
          stateDir,
          fsImpl,
          (diskMeta) => {
            if (action === 'delete') {
              for (const sid of stillDeletedIds) {
                delete diskMeta.sessions[sid];
                delete diskMeta.workspaceMap[sid];
              }
            }
            appendTransactionRecord(diskMeta, {
              txId,
              action,
              sessionIds: stillDeletedIds,
              partial: true,
              sessionCount: stillDeletedIds.length,
              totalBytes: backup.manifest.totalBytes,
              totalFiles: backup.manifest.totalFiles,
              backupDir: backup.backupDir,
              createdAt: nowIso,
              undoneAt: null,
              partialFailure: true,
              rescueTransaction: true,
              failedSessionId,
              rolledBackSessionIds,
              rollbackErrors,
              summary: rescueSummary || `批量操作中断待撤销恢复 (${stillDeletedIds.length} 个会话)`
            });
          },
          options.lockOptions,
          options
        );
        rescueTransactionSaved = true;
        if (action === 'delete') {
          const tags = loadUserTagsSync(stateDir, fsImpl, options);
          for (const sid of stillDeletedIds) delete tags.sessions[sid];
          saveUserTagsSync(stateDir, tags, fsImpl, {
            ...options,
            touchedSessionIds: stillDeletedIds
          });
        }
      } catch (rescueErr) {
        rescueSaveError = rescueErr?.message || String(rescueErr);
      }
    }

    const rollbackErrorMsg = rollbackErrors.length > 0
      ? rollbackErrors.map((e) => (e.sessionId ? `${e.sessionId}: ${e.error}` : e.error)).join('; ')
      : '';

    return {
      ok: false,
      code: deleteErr?.code || (rollbackErrors.length === 0 ? 'DELETE_FAILED_ROLLED_BACK' : 'DELETE_ROLLBACK_PARTIAL_FAILED'),
      error: deleteErr?.message || (rollbackErrors.length === 0 ? '批量删除中途失败，已自动无损回滚已删目录' : '批量删除中途失败且部分目录未能自动还原，已落盘抢救事务记录供一键撤销'),
      rolledBack: rollbackErrors.length === 0,
      rollbackVerifiedFiles,
      rolledBackSessionIds,
      deletedIds: stillDeletedIds,
      stillDeletedIds,
      partialTransactionPersisted: rescueTransactionSaved,
      deletedSessionIds: deletedEntries.map((e) => e.sessionId),
      failedSessionId,
      rescueTransactionSaved,
      ...(rescueSaveError ? { rescueSaveError } : {}),
      ...(rollbackErrors.length > 0 ? { rollbackError: rollbackErrorMsg, rollbackErrors } : {}),
      txId,
      backupDir: backup.backupDir,
      manifestPath: backup.manifestPath
    };
  }
}

async function deleteBackedUpSessionsAtomicallyAsync(spec, options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return deleteBackedUpSessionsAtomicallySync(spec, options);
  }
  const fsp = fsImpl.promises;
  const {
    txId,
    action,
    stateDir,
    sessionIds,
    backup,
    nowIso,
    rmForce = false,
    validateParent = false,
    rescueSummary = ''
  } = spec;
  const deletedEntries = [];
  let currentEntry = null;
  const realpathCache = new Map();
  const walDoc = {
    schemaVersion: 1,
    txId,
    action,
    state: 'in_progress',
    phase: 'deleting',
    createdAt: nowIso,
    sessionIds: [...sessionIds],
    progressedSessionIds: [],
    backupDir: backup.backupDir
  };
  await writeTxWalAsync(backup.backupDir, walDoc, fsImpl);

  try {
    const manifestSessions = Array.isArray(backup?.manifest?.sessions) ? backup.manifest.sessions : [];
    const useCustomRm = fsp.rm !== fs.promises.rm;
    for (let idx = 0; idx < manifestSessions.length; idx += 1) {
      const entry = manifestSessions[idx];
      currentEntry = entry;
      if (entry.existedOnDisk) {
        let dirExists = true;
        try {
          await fsp.lstat(entry.originalDir);
        } catch (err) {
          if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
            dirExists = false;
          } else {
            throw err;
          }
        }
        if (dirExists) {
          if (validateParent) {
            await assertSafeBatchDirectoryAsync(
              path.dirname(entry.originalDir),
              'deleteBrainParent',
              options,
              realpathCache
            );
          }
          if (typeof options.faultHook === 'function') {
            await options.faultHook({
              phase: 'before_delete_session',
              txId,
              action,
              sessionId: entry.sessionId,
              index: idx,
              sessionDir: entry.originalDir
            });
          }
          if (useCustomRm) {
            await syncQuarantineDirIntoBackupAsync(entry.originalDir, entry, backup, fsImpl);
            await fsp.rm(entry.originalDir, { recursive: true, force: rmForce });
          } else {
            const parentDir = path.dirname(entry.originalDir);
            const qRand = crypto.randomBytes(4).toString('hex');
            const quarantineDir = path.join(parentDir, `.delete-quarantine-${entry.sessionId}-${qRand}.tmp`);
            await renameWithRetryAsync(fsImpl, entry.originalDir, quarantineDir);
            try {
              await syncQuarantineDirIntoBackupAsync(quarantineDir, entry, backup, fsImpl);
              await fsp.rm(quarantineDir, { recursive: true, force: true });
            } catch (qErr) {
              let origMissing = false;
              try {
                await fsp.lstat(entry.originalDir);
              } catch (stErr) {
                if (stErr && (stErr.code === 'ENOENT' || stErr.code === 'ENOTDIR')) {
                  origMissing = true;
                }
              }
              if (origMissing) {
                try {
                  await renameWithRetryAsync(fsImpl, quarantineDir, entry.originalDir);
                } catch {}
              }
              throw qErr;
            }
          }
          deletedEntries.push(entry);
          walDoc.progressedSessionIds.push(entry.sessionId);
          await writeTxWalAsync(backup.backupDir, walDoc, fsImpl);
        }
      }
    }
    return { ok: true, deletedEntries };
  } catch (deleteErr) {
    const failedEntry = currentEntry;
    const failedSessionId = failedEntry?.sessionId || null;
    const entriesToRestore = [...deletedEntries];

    if (failedEntry && failedEntry.existedOnDisk && !entriesToRestore.includes(failedEntry)) {
      let failedIntact = false;
      let failedExists = true;
      try {
        await fsp.lstat(failedEntry.originalDir);
      } catch {
        failedExists = false;
      }
      if (failedExists) {
        try {
          await verifyDirectoryMatchesManifestAsync(
            failedEntry.originalDir,
            {
              exists: true,
              files: failedEntry.files || [],
              emptyDirs: failedEntry.emptyDirs || []
            },
            fsImpl
          );
          failedIntact = true;
        } catch {
          failedIntact = false;
        }
      }
      if (!failedIntact) {
        entriesToRestore.push(failedEntry);
      }
    }

    let rollbackVerifiedFiles = 0;
    const rollbackErrors = [];
    const rolledBackSessionIds = [];
    for (const entry of entriesToRestore) {
      try {
        if (typeof options.faultHook === 'function') {
          await options.faultHook({
            phase: 'before_rollback_session',
            txId,
            action,
            sessionId: entry.sessionId,
            sessionDir: entry.originalDir
          });
        }
        const res = await restoreSingleSessionDirAtomicallyAsync(
          entry,
          backup.backupDir,
          fsImpl,
          options
        );
        rollbackVerifiedFiles += res.verifiedFileCount;
        rolledBackSessionIds.push(entry.sessionId);
      } catch (entryRbErr) {
        rollbackErrors.push({
          sessionId: entry.sessionId,
          code: entryRbErr?.code || 'SESSION_ROLLBACK_FAILED',
          error: entryRbErr?.message || String(entryRbErr)
        });
      }
    }

    const rolledBackSet = new Set(rolledBackSessionIds);
    const stillDeletedIds = entriesToRestore
      .map((entry) => entry?.sessionId)
      .filter((sid) => sid && !rolledBackSet.has(sid));
    const scopedSessions =
      stillDeletedIds.length > 0
        ? Array.isArray(backup.manifest.sessions)
          ? backup.manifest.sessions.filter(
              (entry) => entry && stillDeletedIds.includes(entry.sessionId)
            )
          : []
        : [];
    const scopedTotalFiles = scopedSessions.reduce(
      (acc, entry) =>
        acc + (Number(entry.fileCount) || (Array.isArray(entry.files) ? entry.files.length : 0)),
      0
    );
    const scopedTotalBytes = scopedSessions.reduce(
      (acc, entry) => acc + (Number(entry.totalBytes) || 0),
      0
    );
    let partialTransactionPersisted = false;
    if (stillDeletedIds.length > 0) {
      try {
        backup.manifest.partial = true;
        backup.manifest.originalSessionIds = Array.isArray(backup.manifest.sessionIds)
          ? [...backup.manifest.sessionIds]
          : [];
        backup.manifest.sessionIds = [...stillDeletedIds];
        backup.manifest.sessions = scopedSessions;
        backup.manifest.totalFiles = scopedTotalFiles;
        backup.manifest.totalBytes = scopedTotalBytes;
        backup.manifest.prevMetaSnapshot = filterPrevMetadataSnapshot(
          backup.manifest.prevMetaSnapshot,
          new Set(stillDeletedIds)
        );
      } catch (scopeErr) {
        rollbackErrors.push({
          sessionId: null,
          code: scopeErr?.code || 'MANIFEST_PARTIAL_SCOPE_UPDATE_FAILED',
          error: scopeErr?.message || String(scopeErr)
        });
      }
    }

    const rollbackIso = new Date().toISOString();
    const fullyRolledBack = rollbackErrors.length === 0;
    let rescueTransactionSaved = false;
    let rescueSaveError = '';

    try {
      backup.manifest.rollbackReason = deleteErr?.message || String(deleteErr);
      backup.manifest.failedSessionId = failedSessionId;
      backup.manifest.rolledBackSessionIds = rolledBackSessionIds;
      if (fullyRolledBack && stillDeletedIds.length === 0) {
        backup.manifest.rolledBackAt = rollbackIso;
      } else {
        backup.manifest.partialRollback = true;
        backup.manifest.rescueRequired = true;
        backup.manifest.rollbackErrors = rollbackErrors;
        backup.manifest.rolledBackSessionIds = rolledBackSessionIds;
        backup.manifest.undoneAt = null;
      }
      const manifestWriteRes = await safeWriteJsonBatchAsync(backup.manifestPath, backup.manifest, { fs: fsImpl });
      if (!manifestWriteRes || !manifestWriteRes.ok) {
        rollbackErrors.push({
          sessionId: null,
          code: manifestWriteRes?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
          error: manifestWriteRes?.error || 'manifest rollback write failed'
        });
      }
    } catch (manifestRbErr) {
      rollbackErrors.push({
        sessionId: null,
        code: manifestRbErr?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
        error: manifestRbErr?.message || String(manifestRbErr)
      });
    }
    if (fullyRolledBack && stillDeletedIds.length === 0 && rollbackErrors.length === 0) {
      await removeTxWalAsync(backup.backupDir, fsImpl);
    }

    if (rollbackErrors.length > 0) {
      try {
        await updateBatchMetaLockedAsync(
          stateDir,
          fsImpl,
          (diskMeta) => {
            appendTransactionRecord(diskMeta, {
              txId,
              action,
              sessionIds: stillDeletedIds.length > 0 ? stillDeletedIds : sessionIds,
              sessionCount: stillDeletedIds.length > 0 ? stillDeletedIds.length : sessionIds.length,
              totalBytes: stillDeletedIds.length > 0 ? scopedTotalBytes : backup.totalBytes,
              totalFiles: stillDeletedIds.length > 0 ? scopedTotalFiles : backup.totalFiles,
              backupDir: backup.backupDir,
              createdAt: nowIso,
              undoneAt: null,
              partialFailure: true,
              rescueTransaction: true,
              failedSessionId,
              rolledBackSessionIds,
              rollbackErrors,
              partial: stillDeletedIds.length > 0,
              summary: rescueSummary || `删除中途失败待一键撤销恢复 (${sessionIds.length} 个会话)`
            });
          },
          options.lockOptions,
          options
        );
        rescueTransactionSaved = true;
      } catch (rescueErr) {
        rescueSaveError = rescueErr?.message || String(rescueErr);
      }
    }

    if (stillDeletedIds.length > 0) {
      try {
        const partialTags = await loadUserTagsAsync(stateDir, fsImpl, options);
        for (const sid of stillDeletedIds) delete partialTags.sessions[sid];
        await saveUserTagsAsync(stateDir, partialTags, fsImpl, {
          ...options,
          touchedSessionIds: stillDeletedIds
        });
        await updateBatchMetaLockedAsync(
          stateDir,
          fsImpl,
          (diskMeta) => {
            for (const sid of stillDeletedIds) {
              delete diskMeta.sessions[sid];
              delete diskMeta.workspaceMap[sid];
            }
          },
          options.lockOptions,
          options
        );
        partialTransactionPersisted = rescueTransactionSaved;
      } catch (partialPersistErr) {
        rollbackErrors.push({
          sessionId: null,
          code: partialPersistErr?.code || 'PARTIAL_TX_PERSIST_FAILED',
          error: partialPersistErr?.message || String(partialPersistErr)
        });
      }
    }

    const rollbackErrorMsg = rollbackErrors.length > 0
      ? rollbackErrors.map((e) => (e.sessionId ? `${e.sessionId}: ${e.error}` : e.error)).join('; ')
      : '';

    return {
      ok: false,
      code: deleteErr?.code || (rollbackErrors.length === 0 ? 'DELETE_FAILED_ROLLED_BACK' : 'DELETE_ROLLBACK_PARTIAL_FAILED'),
      error: deleteErr?.message || (rollbackErrors.length === 0 ? '批量删除中途失败，已自动无损回滚已删目录' : '批量删除中途失败且部分目录未能自动还原，已落盘抢救事务记录供一键撤销'),
      rolledBack: rollbackErrors.length === 0,
      rollbackVerifiedFiles,
      rolledBackSessionIds,
      stillDeletedIds,
      deletedIds: stillDeletedIds,
      deletedSessionIds: deletedEntries.map((e) => e.sessionId),
      failedSessionId,
      rescueTransactionSaved,
      partialTransactionPersisted,
      ...(rescueSaveError ? { rescueSaveError } : {}),
      ...(rollbackErrors.length > 0 ? { rollbackError: rollbackErrorMsg, rollbackErrors } : {}),
      txId,
      backupDir: backup.backupDir,
      manifestPath: backup.manifestPath
    };
  }
}

function batchSetPinned(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }
  const pinned = payload.pinned !== false;
  const nowIso = new Date().toISOString();

  const batchMeta = loadBatchMetaSync(stateDir, fsImpl, options);
  const userTags = loadUserTagsSync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const txId = generateTransactionId(pinned ? 'pin' : 'unpin');

  const backup = createVerifiedTransactionBackupSync({
    txId,
    action: 'set_pinned',
    stateDir,
    sessionIds,
    prevMetaSnapshot,
    includeDiskFiles: false,
    extraMeta: { pinned }
  }, options);

  if (typeof options.faultHook === 'function') {
    options.faultHook({ phase: 'before_commit_meta', txId, action: 'set_pinned' });
  }

  const updatedSessions = [];
  updateBatchMetaLockedSync(stateDir, fsImpl, (diskMeta) => {
    for (const sid of sessionIds) {
      const rec = ensureSessionMetaRecord(diskMeta, sid);
      rec.pinned = pinned;
      rec.pinnedAt = pinned ? nowIso : null;
      rec.updatedAt = nowIso;
      updatedSessions.push({ ...rec });
    }
    appendTransactionRecord(diskMeta, {
      txId,
      action: 'set_pinned',
      sessionIds,
      sessionCount: sessionIds.length,
      totalBytes: 0,
      backupDir: backup.backupDir,
      createdAt: nowIso,
      undoneAt: null,
      summary: `${pinned ? '批量置顶' : '批量取消置顶'} ${sessionIds.length} 个会话`
    });
  }, options.lockOptions, options);

  return {
    ok: true,
    txId,
    backupDir: backup.backupDir,
    pinned,
    updatedIds: sessionIds,
    count: sessionIds.length,
    sessions: updatedSessions
  };
}

function batchSetArchived(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }
  const archived = payload.archived !== false;
  const cleanup = payload.cleanup === true;

  if (cleanup) {
    const confirmCheck = verifyBatchConfirmation(payload, {
      action: 'archive_cleanup',
      sessionIds
    });
    if (!confirmCheck.ok) return confirmCheck;
  }

  const appDataDirs = cleanup ? resolveBatchAppDataDirs(options) : [];
  const nowIso = new Date().toISOString();
  const batchMeta = loadBatchMetaSync(stateDir, fsImpl, options);
  const userTags = loadUserTagsSync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const actionName = cleanup ? 'archive_cleanup' : 'set_archived';
  const txId = generateTransactionId(cleanup ? 'archclean' : (archived ? 'archive' : 'unarchive'));

  const backup = createVerifiedTransactionBackupSync({
    txId,
    action: actionName,
    stateDir,
    appDataDirs,
    sessionIds,
    prevMetaSnapshot,
    includeDiskFiles: cleanup,
    extraMeta: { archived, cleanup }
  }, options);

  if (cleanup) {
    const integrity = verifyBackupIntegrity(txId, options);
    if (!integrity.ok) {
      return {
        ok: false,
        code: 'BACKUP_VERIFY_FAILED_ABORT_ARCHIVE_CLEANUP',
        error: `归档清理备份校验未通过，已中止删除以保护源数据: ${integrity.error}`,
        txId
      };
    }

    const deleteRes = deleteBackedUpSessionsAtomicallySync(
      {
        txId,
        action: actionName,
        stateDir,
        sessionIds,
        backup,
        nowIso,
        rmForce: true,
        validateParent: true,
        rescueSummary: `批量归档清理中途失败待撤销恢复 (${sessionIds.length} 个会话)`
      },
      options
    );
    if (!deleteRes.ok) {
      return deleteRes;
    }
  }

  if (typeof options.faultHook === 'function') {
    options.faultHook({ phase: 'before_commit_meta', txId, action: actionName });
  }

  const updatedSessions = [];
  updateBatchMetaLockedSync(stateDir, fsImpl, (diskMeta) => {
    for (const sid of sessionIds) {
      const rec = ensureSessionMetaRecord(diskMeta, sid);
      rec.archived = archived;
      rec.archivedAt = archived ? nowIso : null;
      if (archived && payload.unpinOnArchive === true) {
        rec.pinned = false;
        rec.pinnedAt = null;
      }
      rec.updatedAt = nowIso;
      updatedSessions.push({ ...rec });
    }

    appendTransactionRecord(diskMeta, {
      txId,
      action: actionName,
      sessionIds,
      sessionCount: sessionIds.length,
      totalBytes: backup.totalBytes,
      backupDir: backup.backupDir,
      createdAt: nowIso,
      undoneAt: null,
      summary: `${cleanup ? '批量归档清理' : (archived ? '批量归档' : '批量取消归档')} ${sessionIds.length} 个会话`
    });
  }, options.lockOptions, options);
  if (cleanup) {
    removeTxWalSync(backup.backupDir, fsImpl);
  }

  return {
    ok: true,
    txId,
    backupDir: backup.backupDir,
    archived,
    cleanup,
    updatedIds: sessionIds,
    count: sessionIds.length,
    totalBytes: backup.totalBytes,
    sessions: updatedSessions
  };
}

async function batchSetArchivedAsync(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return batchSetArchived(payload, options);
  }
  const realpathCache = new Map();
  const stateDir = await resolveBatchStateDirAsync(options, realpathCache);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }
  const archived = payload.archived !== false;
  const cleanup = payload.cleanup === true;

  if (cleanup) {
    const confirmCheck = verifyBatchConfirmation(payload, {
      action: 'archive_cleanup',
      sessionIds
    });
    if (!confirmCheck.ok) return confirmCheck;
  }

  const appDataDirs = cleanup ? await resolveBatchAppDataDirsAsync(options, realpathCache) : [];
  const nowIso = new Date().toISOString();
  const batchMeta = await loadBatchMetaAsync(stateDir, fsImpl, options);
  const userTags = await loadUserTagsAsync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const actionName = cleanup ? 'archive_cleanup' : 'set_archived';
  const txId = generateTransactionId(cleanup ? 'archclean' : (archived ? 'archive' : 'unarchive'));

  const backup = await createVerifiedTransactionBackupAsync(
    {
      txId,
      action: actionName,
      stateDir,
      appDataDirs,
      sessionIds,
      prevMetaSnapshot,
      includeDiskFiles: cleanup,
      deferPostWriteVerify: cleanup,
      extraMeta: { archived, cleanup }
    },
    options
  );

  if (cleanup) {
    const integrity = await verifyBackupIntegrityAsync(txId, options);
    if (!integrity.ok) {
      return {
        ok: false,
        code: 'BACKUP_VERIFY_FAILED_ABORT_ARCHIVE_CLEANUP',
        error: `归档清理备份校验未通过，已中止删除以保护源数据: ${integrity.error}`,
        txId
      };
    }

    const deleteRes = await deleteBackedUpSessionsAtomicallyAsync(
      {
        txId,
        action: actionName,
        stateDir,
        sessionIds,
        backup,
        nowIso,
        rmForce: true,
        validateParent: true,
        rescueSummary: `批量归档清理中途失败待撤销恢复 (${sessionIds.length} 个会话)`
      },
      options
    );
    if (!deleteRes.ok) {
      return deleteRes;
    }
  }

  const updatedSessions = [];
  try {
    if (typeof options.faultHook === 'function') {
      await options.faultHook({ phase: 'before_commit_meta', txId, action: actionName });
    }

    await updateBatchMetaLockedAsync(
      stateDir,
      fsImpl,
      (diskMeta) => {
        for (const sid of sessionIds) {
          const rec = ensureSessionMetaRecord(diskMeta, sid);
          rec.archived = archived;
          rec.archivedAt = archived ? nowIso : null;
          if (archived && payload.unpinOnArchive === true) {
            rec.pinned = false;
            rec.pinnedAt = null;
          }
          rec.updatedAt = nowIso;
          updatedSessions.push({ ...rec });
        }

        appendTransactionRecord(diskMeta, {
          txId,
          action: actionName,
          sessionIds,
          sessionCount: sessionIds.length,
          totalBytes: backup.totalBytes,
          backupDir: backup.backupDir,
          createdAt: nowIso,
          undoneAt: null,
          summary: `${cleanup ? '批量归档清理' : archived ? '批量归档' : '批量取消归档'} ${sessionIds.length} 个会话`
        });
      },
      options.lockOptions,
      options
    );
    if (cleanup) {
      await removeTxWalAsync(backup.backupDir, fsImpl);
    }
  } catch (commitErr) {
    if (!cleanup) {
      throw commitErr;
    }
    return await finalizeCommitFailureCompensationAsync({
      txId,
      action: actionName,
      stateDir,
      sessionIds,
      targetEntries: backup.manifest.sessions,
      backup,
      nowIso,
      commitErr,
      defaultErrorCode: 'ARCHIVE_META_COMMIT_FAILED',
      rescueSummary: `批量归档清理元数据提交失败待撤销恢复 (${sessionIds.length} 个会话)`,
      preserveConflicts: true,
      fsImpl,
      options
    });
  }

  return {
    ok: true,
    txId,
    backupDir: backup.backupDir,
    archived,
    cleanup,
    updatedIds: sessionIds,
    count: sessionIds.length,
    totalBytes: backup.totalBytes,
    sessions: updatedSessions
  };
}

function batchUpdateTags(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }

  const mode = String(payload.mode || 'merge').trim().toLowerCase();
  const tagOpts = { preserveCase: payload.preserveCase === true };
  const addTags = normalizeUserTagList(
    payload.addTags !== undefined ? payload.addTags : (mode === 'add' || mode === 'merge' ? payload.tags : []),
    tagOpts
  );
  const removeTags = normalizeUserTagList(
    payload.removeTags !== undefined ? payload.removeTags : (mode === 'remove' ? payload.tags : []),
    tagOpts
  );
  const replaceTags = (mode === 'replace' || Array.isArray(payload.setTags))
    ? normalizeUserTagList(payload.setTags !== undefined ? payload.setTags : payload.tags, tagOpts)
    : null;

  if (replaceTags === null && addTags.length === 0 && removeTags.length === 0) {
    return { ok: false, code: 'EMPTY_TAG_PATCH', error: '未提供有效的待添加或待移除标签' };
  }

  const nowIso = new Date().toISOString();
  const batchMeta = loadBatchMetaSync(stateDir, fsImpl, options);
  const userTags = loadUserTagsSync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const txId = generateTransactionId('tags');

  const backup = createVerifiedTransactionBackupSync({
    txId,
    action: 'update_tags',
    stateDir,
    sessionIds,
    prevMetaSnapshot,
    includeDiskFiles: false,
    extraMeta: { mode, addTags, removeTags, replaceTags }
  }, options);

  const removeLowerSet = new Set(removeTags.map((t) => t.toLowerCase()));
  const tagsBySession = {};
  const prevLockedTagsBySession = {};

  const savedTagsDoc = updateUserTagsLockedSync(
    stateDir,
    fsImpl,
    (mergedSessions, diskDoc) => {
      const tagsFileAuthoritative = Boolean(diskDoc && diskDoc._fromDisk);
      for (const sid of sessionIds) {
        const hadDiskEntry = Object.prototype.hasOwnProperty.call(mergedSessions, sid);
        prevLockedTagsBySession[sid] = hadDiskEntry ? [...mergedSessions[sid]] : null;
        const rec = ensureSessionMetaRecord(batchMeta, sid);
        const baseTags = tagsFileAuthoritative
          ? hadDiskEntry
            ? mergedSessions[sid]
            : []
          : mergedSessions[sid] || rec.tags || [];
        const existing = normalizeUserTagList(baseTags, tagOpts);

        let nextTags;
        if (replaceTags !== null) {
          nextTags = [...replaceTags];
        } else {
          const merged = [...existing];
          const lowerSeen = new Set(merged.map((t) => t.toLowerCase()));
          for (const add of addTags) {
            if (!lowerSeen.has(add.toLowerCase())) {
              lowerSeen.add(add.toLowerCase());
              merged.push(add);
            }
          }
          nextTags = merged.filter((t) => !removeLowerSet.has(t.toLowerCase()));
        }

        rec.tags = nextTags;
        rec.updatedAt = nowIso;
        if (nextTags.length > 0) {
          mergedSessions[sid] = nextTags;
        } else {
          delete mergedSessions[sid];
        }
        tagsBySession[sid] = nextTags;
      }
    },
    options
  );

  for (const sid of sessionIds) {
    const prevLocked = prevLockedTagsBySession[sid];
    const nextExisted = Array.isArray(prevLocked);
    const nextValue = nextExisted ? [...prevLocked] : [];
    const curEntry = prevMetaSnapshot.tagEntries[sid] || { existed: false, value: [] };
    if (
      Boolean(curEntry.existed) !== nextExisted ||
      !stringArraysEqual(Array.isArray(curEntry.value) ? curEntry.value : [], nextValue)
    ) {
      prevMetaSnapshot.tagEntries[sid] = { existed: nextExisted, value: nextValue };
      if (prevMetaSnapshot.metaEntries[sid]?.existed && prevMetaSnapshot.metaEntries[sid].value) {
        prevMetaSnapshot.metaEntries[sid].value.tags = [...nextValue];
      }
    }
  }
  const writtenTagsBySession = {};
  for (const sid of sessionIds) {
    writtenTagsBySession[sid] = Array.isArray(tagsBySession[sid]) ? [...tagsBySession[sid]] : [];
  }

  try {
    backup.manifest.prevMetaSnapshot = prevMetaSnapshot;
    backup.manifest.writtenTagsBySession = writtenTagsBySession;
    const manifestSyncRes = safeWriteJsonSync(backup.manifestPath, backup.manifest, {
      fs: fsImpl
    });
    if (!manifestSyncRes || !manifestSyncRes.ok) {
      const err = new Error(
        `更新标签备份清单快照失败 (${manifestSyncRes?.phase || 'write'}): ${manifestSyncRes?.error || 'unknown error'}`
      );
      err.code = manifestSyncRes?.code || 'UPDATE_TAGS_MANIFEST_SYNC_FAILED';
      throw err;
    }

    if (typeof options.faultHook === 'function') {
      options.faultHook({ phase: 'before_commit_meta', txId, action: 'update_tags' });
    }

    updateBatchMetaLockedSync(
      stateDir,
      fsImpl,
      (diskMeta) => {
        for (const sid of sessionIds) {
          const rec = ensureSessionMetaRecord(diskMeta, sid);
          rec.tags = [...(tagsBySession[sid] || [])];
          rec.updatedAt = nowIso;
        }
        appendTransactionRecord(diskMeta, {
          txId,
          action: 'update_tags',
          sessionIds,
          sessionCount: sessionIds.length,
          totalBytes: 0,
          backupDir: backup.backupDir,
          createdAt: nowIso,
          undoneAt: null,
          summary: `批量更新 ${sessionIds.length} 个会话的标签`
        });
      },
      options.lockOptions,
      options
    );
  } catch (commitErr) {
    const rollbackErrors = [];
    if (commitErr && commitErr.postVerifyRollbackFailed) {
      rollbackErrors.push({
        sessionId: null,
        code: commitErr.postVerifyRollbackError?.code || 'META_POST_VERIFY_ROLLBACK_FAILED',
        error:
          commitErr.postVerifyRollbackError?.message ||
          String(commitErr.postVerifyRollbackError || 'metadata post-verify rollback failed')
      });
    }
    const rolledBackSessionIds = [];
    const skippedRollbackSessionIds = [];
    const candidateCurrentTagsBySession = {};
    let candidateSkipped = [];
    try {
      let candidateRolledBack = [];
      updateUserTagsLockedSync(
        stateDir,
        fsImpl,
        (mergedSessions) => {
          candidateRolledBack = [];
          candidateSkipped = [];
          for (const sid of sessionIds) {
            const currentTags = Array.isArray(mergedSessions[sid]) ? mergedSessions[sid] : [];
            candidateCurrentTagsBySession[sid] = [...currentTags];
            const writtenTags = Array.isArray(tagsBySession[sid]) ? tagsBySession[sid] : [];
            if (!stringArraysEqual(currentTags, writtenTags)) {
              candidateSkipped.push(sid);
              continue;
            }
            const prevTags = prevLockedTagsBySession[sid];
            if (Array.isArray(prevTags) && prevTags.length > 0) {
              mergedSessions[sid] = [...prevTags];
            } else {
              delete mergedSessions[sid];
            }
            candidateRolledBack.push(sid);
          }
        },
        options
      );
      rolledBackSessionIds.push(...candidateRolledBack);
      skippedRollbackSessionIds.push(...candidateSkipped);
    } catch (tagsRbErr) {
      skippedRollbackSessionIds.push(...candidateSkipped);
      rollbackErrors.push({
        sessionId: null,
        code: tagsRbErr?.code || 'TAGS_ROLLBACK_FAILED',
        error: tagsRbErr?.message || String(tagsRbErr)
      });
    }
    const rolledBackSet = new Set(rolledBackSessionIds);
    const unrestoredSessionIds = sessionIds.filter((sid) => !rolledBackSet.has(sid));
    const hasUnrestored = unrestoredSessionIds.length > 0;
    const hasSkippedRollbacks = skippedRollbackSessionIds.length > 0;
    let manifestSaved = false;
    let partialTxRecorded = false;
    try {
      backup.manifest.rollbackReason = commitErr?.message || String(commitErr);
      backup.manifest.rolledBackSessionIds = [...rolledBackSessionIds];
      if (hasUnrestored) {
        backup.manifest.partial = true;
        backup.manifest.partialRolledBackAt = new Date().toISOString();
        backup.manifest.sessionIds = [...unrestoredSessionIds];
        backup.manifest.prevMetaSnapshot = filterPrevMetadataSnapshot(
          prevMetaSnapshot,
          unrestoredSessionIds
        );
        backup.manifest.skippedRollbackSessionIds = [...skippedRollbackSessionIds];
        backup.manifest.unrestoredSessionIds = [...unrestoredSessionIds];
        backup.manifest.writtenTagsBySession = {};
        for (const sid of unrestoredSessionIds) {
          backup.manifest.writtenTagsBySession[sid] = Array.isArray(tagsBySession[sid])
            ? [...tagsBySession[sid]]
            : [];
        }
      } else {
        backup.manifest.rolledBackAt = new Date().toISOString();
      }
      if (rollbackErrors.length > 0) {
        backup.manifest.rollbackErrors = rollbackErrors;
      }
      const manifestWriteRes = safeWriteJsonSync(backup.manifestPath, backup.manifest, {
        fs: fsImpl
      });
      if (!manifestWriteRes || !manifestWriteRes.ok) {
        const err = new Error(
          `更新标签回滚备份清单失败 (${manifestWriteRes?.phase || 'write'}): ${manifestWriteRes?.error || 'unknown error'}`
        );
        err.code = manifestWriteRes?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED';
        throw err;
      }
      manifestSaved = true;
    } catch (manifestRbErr) {
      rollbackErrors.push({
        sessionId: null,
        code: manifestRbErr?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
        error: manifestRbErr?.message || String(manifestRbErr)
      });
    }
    if (hasUnrestored && manifestSaved) {
      try {
        updateBatchMetaLockedSync(
          stateDir,
          fsImpl,
          (diskMeta) => {
            for (const sid of unrestoredSessionIds) {
              const rec = ensureSessionMetaRecord(diskMeta, sid);
              rec.tags = [...(candidateCurrentTagsBySession[sid] || tagsBySession[sid] || [])];
              rec.updatedAt = nowIso;
            }
            appendTransactionRecord(diskMeta, {
              txId,
              action: 'update_tags',
              partial: true,
              sessionIds: [...unrestoredSessionIds],
              sessionCount: unrestoredSessionIds.length,
              totalBytes: 0,
              backupDir: backup.backupDir,
              createdAt: nowIso,
              undoneAt: null,
              rolledBackSessionIds: [...rolledBackSessionIds],
              skippedRollbackSessionIds: [...skippedRollbackSessionIds],
              unrestoredSessionIds: [...unrestoredSessionIds],
              summary: `部分回滚未完成的标签更新 (${unrestoredSessionIds.length} 个会话可撤销恢复)`
            });
          },
          options.lockOptions,
          options
        );
        partialTxRecorded = true;
      } catch (partialMetaErr) {
        rollbackErrors.push({
          sessionId: null,
          code: partialMetaErr?.code || 'PARTIAL_TX_RECORD_FAILED',
          error: partialMetaErr?.message || String(partialMetaErr)
        });
      }
    }
    const fullyRolledBack = rollbackErrors.length === 0 && !hasUnrestored;
    const partialRollback =
      rolledBackSessionIds.length > 0 && (hasUnrestored || rollbackErrors.length > 0);
    const recoverable = hasUnrestored && manifestSaved;
    return {
      ok: false,
      code: commitErr?.code || 'UPDATE_TAGS_META_COMMIT_FAILED',
      error: commitErr?.message || String(commitErr),
      txId,
      rolledBack: fullyRolledBack,
      ...(partialRollback ? { partialRollback: true } : {}),
      ...(hasUnrestored ? { recoverable, partialTxRecorded } : {}),
      rolledBackSessionIds,
      ...(hasSkippedRollbacks ? { skippedRollbackSessionIds } : {}),
      ...(hasUnrestored ? { unrestoredSessionIds } : {}),
      ...(rollbackErrors.length > 0 ? { rollbackErrors } : {})
    };
  }

  return {
    ok: true,
    txId,
    backupDir: backup.backupDir,
    updatedIds: sessionIds,
    count: sessionIds.length,
    tagsBySession,
    tagIndex: savedTagsDoc.tagIndex,
    userTagsPath: getUserTagsFilePath(stateDir)
  };
}

async function batchUpdateTagsAsync(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return batchUpdateTags(payload, options);
  }
  const realpathCache = new Map();
  const stateDir = await resolveBatchStateDirAsync(options, realpathCache);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }

  const mode = String(payload.mode || 'merge').trim().toLowerCase();
  const tagOpts = { preserveCase: payload.preserveCase === true };
  const addTags = normalizeUserTagList(
    payload.addTags !== undefined ? payload.addTags : (mode === 'add' || mode === 'merge' ? payload.tags : []),
    tagOpts
  );
  const removeTags = normalizeUserTagList(
    payload.removeTags !== undefined ? payload.removeTags : (mode === 'remove' ? payload.tags : []),
    tagOpts
  );
  const replaceTags = (mode === 'replace' || Array.isArray(payload.setTags))
    ? normalizeUserTagList(payload.setTags !== undefined ? payload.setTags : payload.tags, tagOpts)
    : null;

  if (replaceTags === null && addTags.length === 0 && removeTags.length === 0) {
    return { ok: false, code: 'EMPTY_TAG_PATCH', error: '未提供有效的待添加或待移除标签' };
  }

  const nowIso = new Date().toISOString();
  const batchMeta = await loadBatchMetaAsync(stateDir, fsImpl, options);
  const userTags = await loadUserTagsAsync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const txId = generateTransactionId('tags');

  const backup = await createVerifiedTransactionBackupAsync(
    {
      txId,
      action: 'update_tags',
      stateDir,
      sessionIds,
      prevMetaSnapshot,
      includeDiskFiles: false,
      extraMeta: { mode, addTags, removeTags, replaceTags }
    },
    options
  );

  const removeLowerSet = new Set(removeTags.map((t) => t.toLowerCase()));
  const tagsBySession = {};
  const prevLockedTagsBySession = {};

  const savedTagsDoc = await updateUserTagsLockedAsync(
    stateDir,
    fsImpl,
    (mergedSessions, diskDoc) => {
      const tagsFileAuthoritative = Boolean(diskDoc && diskDoc._fromDisk);
      for (const sid of sessionIds) {
        const hadDiskEntry = Object.prototype.hasOwnProperty.call(mergedSessions, sid);
        prevLockedTagsBySession[sid] = hadDiskEntry ? [...mergedSessions[sid]] : null;
        const rec = ensureSessionMetaRecord(batchMeta, sid);
        const baseTags = tagsFileAuthoritative
          ? hadDiskEntry
            ? mergedSessions[sid]
            : []
          : mergedSessions[sid] || rec.tags || [];
        const existing = normalizeUserTagList(baseTags, tagOpts);

        let nextTags;
        if (replaceTags !== null) {
          nextTags = [...replaceTags];
        } else {
          const merged = [...existing];
          const lowerSeen = new Set(merged.map((t) => t.toLowerCase()));
          for (const add of addTags) {
            if (!lowerSeen.has(add.toLowerCase())) {
              lowerSeen.add(add.toLowerCase());
              merged.push(add);
            }
          }
          nextTags = merged.filter((t) => !removeLowerSet.has(t.toLowerCase()));
        }

        rec.tags = nextTags;
        rec.updatedAt = nowIso;
        if (nextTags.length > 0) {
          mergedSessions[sid] = nextTags;
        } else {
          delete mergedSessions[sid];
        }
        tagsBySession[sid] = nextTags;
      }
    },
    options
  );

  for (const sid of sessionIds) {
    const prevLocked = prevLockedTagsBySession[sid];
    const nextExisted = Array.isArray(prevLocked);
    const nextValue = nextExisted ? [...prevLocked] : [];
    const curEntry = prevMetaSnapshot.tagEntries[sid] || { existed: false, value: [] };
    if (
      Boolean(curEntry.existed) !== nextExisted ||
      !stringArraysEqual(Array.isArray(curEntry.value) ? curEntry.value : [], nextValue)
    ) {
      prevMetaSnapshot.tagEntries[sid] = { existed: nextExisted, value: nextValue };
      if (prevMetaSnapshot.metaEntries[sid]?.existed && prevMetaSnapshot.metaEntries[sid].value) {
        prevMetaSnapshot.metaEntries[sid].value.tags = [...nextValue];
      }
    }
  }
  const writtenTagsBySession = {};
  for (const sid of sessionIds) {
    writtenTagsBySession[sid] = Array.isArray(tagsBySession[sid]) ? [...tagsBySession[sid]] : [];
  }

  try {
    backup.manifest.prevMetaSnapshot = prevMetaSnapshot;
    backup.manifest.writtenTagsBySession = writtenTagsBySession;
    const manifestSyncRes = await safeWriteJsonBatchAsync(backup.manifestPath, backup.manifest, {
      fs: fsImpl
    });
    if (!manifestSyncRes || !manifestSyncRes.ok) {
      const err = new Error(
        `更新标签备份清单快照失败 (${manifestSyncRes?.phase || 'write'}): ${manifestSyncRes?.error || 'unknown error'}`
      );
      err.code = manifestSyncRes?.code || 'UPDATE_TAGS_MANIFEST_SYNC_FAILED';
      throw err;
    }

    if (typeof options.faultHook === 'function') {
      await options.faultHook({ phase: 'before_commit_meta', txId, action: 'update_tags' });
    }

    await updateBatchMetaLockedAsync(
      stateDir,
      fsImpl,
      (diskMeta) => {
        for (const sid of sessionIds) {
          const rec = ensureSessionMetaRecord(diskMeta, sid);
          rec.tags = [...(tagsBySession[sid] || [])];
          rec.updatedAt = nowIso;
        }
        appendTransactionRecord(diskMeta, {
          txId,
          action: 'update_tags',
          sessionIds,
          sessionCount: sessionIds.length,
          totalBytes: 0,
          backupDir: backup.backupDir,
          createdAt: nowIso,
          undoneAt: null,
          summary: `批量更新 ${sessionIds.length} 个会话的标签`
        });
      },
      options.lockOptions,
      options
    );
  } catch (commitErr) {
    const rollbackErrors = [];
    if (commitErr && commitErr.postVerifyRollbackFailed) {
      rollbackErrors.push({
        sessionId: null,
        code: commitErr.postVerifyRollbackError?.code || 'META_POST_VERIFY_ROLLBACK_FAILED',
        error:
          commitErr.postVerifyRollbackError?.message ||
          String(commitErr.postVerifyRollbackError || 'metadata post-verify rollback failed')
      });
    }
    const rolledBackSessionIds = [];
    const skippedRollbackSessionIds = [];
    const candidateCurrentTagsBySession = {};
    let candidateSkipped = [];
    try {
      let candidateRolledBack = [];
      await updateUserTagsLockedAsync(
        stateDir,
        fsImpl,
        (mergedSessions) => {
          candidateRolledBack = [];
          candidateSkipped = [];
          for (const sid of sessionIds) {
            const currentTags = Array.isArray(mergedSessions[sid]) ? mergedSessions[sid] : [];
            candidateCurrentTagsBySession[sid] = [...currentTags];
            const writtenTags = Array.isArray(tagsBySession[sid]) ? tagsBySession[sid] : [];
            if (!stringArraysEqual(currentTags, writtenTags)) {
              candidateSkipped.push(sid);
              continue;
            }
            const prevTags = prevLockedTagsBySession[sid];
            if (Array.isArray(prevTags) && prevTags.length > 0) {
              mergedSessions[sid] = [...prevTags];
            } else {
              delete mergedSessions[sid];
            }
            candidateRolledBack.push(sid);
          }
        },
        options
      );
      rolledBackSessionIds.push(...candidateRolledBack);
      skippedRollbackSessionIds.push(...candidateSkipped);
    } catch (tagsRbErr) {
      skippedRollbackSessionIds.push(...candidateSkipped);
      rollbackErrors.push({
        sessionId: null,
        code: tagsRbErr?.code || 'TAGS_ROLLBACK_FAILED',
        error: tagsRbErr?.message || String(tagsRbErr)
      });
    }
    const rolledBackSet = new Set(rolledBackSessionIds);
    const unrestoredSessionIds = sessionIds.filter((sid) => !rolledBackSet.has(sid));
    const hasUnrestored = unrestoredSessionIds.length > 0;
    const hasSkippedRollbacks = skippedRollbackSessionIds.length > 0;
    let manifestSaved = false;
    let partialTxRecorded = false;
    try {
      backup.manifest.rollbackReason = commitErr?.message || String(commitErr);
      backup.manifest.rolledBackSessionIds = [...rolledBackSessionIds];
      if (hasUnrestored) {
        backup.manifest.partial = true;
        backup.manifest.partialRolledBackAt = new Date().toISOString();
        backup.manifest.sessionIds = [...unrestoredSessionIds];
        backup.manifest.prevMetaSnapshot = filterPrevMetadataSnapshot(
          prevMetaSnapshot,
          unrestoredSessionIds
        );
        backup.manifest.skippedRollbackSessionIds = [...skippedRollbackSessionIds];
        backup.manifest.unrestoredSessionIds = [...unrestoredSessionIds];
        backup.manifest.writtenTagsBySession = {};
        for (const sid of unrestoredSessionIds) {
          backup.manifest.writtenTagsBySession[sid] = Array.isArray(tagsBySession[sid])
            ? [...tagsBySession[sid]]
            : [];
        }
      } else {
        backup.manifest.rolledBackAt = new Date().toISOString();
      }
      if (rollbackErrors.length > 0) {
        backup.manifest.rollbackErrors = rollbackErrors;
      }
      const manifestWriteRes = await safeWriteJsonBatchAsync(backup.manifestPath, backup.manifest, {
        fs: fsImpl
      });
      if (!manifestWriteRes || !manifestWriteRes.ok) {
        const err = new Error(
          `更新标签回滚备份清单失败 (${manifestWriteRes?.phase || 'write'}): ${manifestWriteRes?.error || 'unknown error'}`
        );
        err.code = manifestWriteRes?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED';
        throw err;
      }
      manifestSaved = true;
    } catch (manifestRbErr) {
      rollbackErrors.push({
        sessionId: null,
        code: manifestRbErr?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
        error: manifestRbErr?.message || String(manifestRbErr)
      });
    }
    if (hasUnrestored && manifestSaved) {
      try {
        await updateBatchMetaLockedAsync(
          stateDir,
          fsImpl,
          (diskMeta) => {
            for (const sid of unrestoredSessionIds) {
              const rec = ensureSessionMetaRecord(diskMeta, sid);
              rec.tags = [...(candidateCurrentTagsBySession[sid] || tagsBySession[sid] || [])];
              rec.updatedAt = nowIso;
            }
            appendTransactionRecord(diskMeta, {
              txId,
              action: 'update_tags',
              partial: true,
              sessionIds: [...unrestoredSessionIds],
              sessionCount: unrestoredSessionIds.length,
              totalBytes: 0,
              backupDir: backup.backupDir,
              createdAt: nowIso,
              undoneAt: null,
              rolledBackSessionIds: [...rolledBackSessionIds],
              skippedRollbackSessionIds: [...skippedRollbackSessionIds],
              unrestoredSessionIds: [...unrestoredSessionIds],
              summary: `部分回滚未完成的标签更新 (${unrestoredSessionIds.length} 个会话可撤销恢复)`
            });
          },
          options.lockOptions,
          options
        );
        partialTxRecorded = true;
      } catch (partialMetaErr) {
        rollbackErrors.push({
          sessionId: null,
          code: partialMetaErr?.code || 'PARTIAL_TX_RECORD_FAILED',
          error: partialMetaErr?.message || String(partialMetaErr)
        });
      }
    }
    const fullyRolledBack = rollbackErrors.length === 0 && !hasUnrestored;
    const partialRollback =
      rolledBackSessionIds.length > 0 && (hasUnrestored || rollbackErrors.length > 0);
    const recoverable = hasUnrestored && manifestSaved;
    return {
      ok: false,
      code: commitErr?.code || 'UPDATE_TAGS_META_COMMIT_FAILED',
      error: commitErr?.message || String(commitErr),
      txId,
      rolledBack: fullyRolledBack,
      ...(partialRollback ? { partialRollback: true } : {}),
      ...(hasUnrestored ? { recoverable, partialTxRecorded } : {}),
      rolledBackSessionIds,
      ...(hasSkippedRollbacks ? { skippedRollbackSessionIds } : {}),
      ...(hasUnrestored ? { unrestoredSessionIds } : {}),
      ...(rollbackErrors.length > 0 ? { rollbackErrors } : {})
    };
  }

  return {
    ok: true,
    txId,
    backupDir: backup.backupDir,
    updatedIds: sessionIds,
    count: sessionIds.length,
    tagsBySession,
    tagIndex: savedTagsDoc.tagIndex,
    userTagsPath: getUserTagsFilePath(stateDir)
  };
}

const UUID_STATUS_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_STATUS_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SESSION_STATUS_FORBIDDEN_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'default',
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => String(k).toLowerCase())
]);
const VALID_AUTO_STATUS_REASONS = new Set([
  'running', 'awaiting_user_action', 'bg_completed_unread', 'completed', 'error_blocked', 'user_canceled', 'paused_resume'
]);

function normalizeSessionStatusStoreKey(rawId) {
  if (typeof rawId !== 'string' && typeof rawId !== 'number') return '';
  const rawStr = String(rawId);
  if (SESSION_STATUS_CONTROL_CHAR_RE.test(rawStr)) return '';
  const sid = rawStr.trim();
  if (!sid || sid.length > 160) return '';
  const lower = sid.toLowerCase();
  if (
    SESSION_STATUS_FORBIDDEN_KEYS.has(lower)
    || (sid in Object.prototype)
    || (lower in Object.prototype)
  ) {
    return '';
  }
  return UUID_STATUS_KEY_RE.test(sid) ? lower : sid;
}

function normalizeStatusStoreOverrideDir(rawPathOrDir) {
  const trimmed = String(rawPathOrDir || '').trim();
  if (!trimmed) return '';
  return trimmed.toLowerCase().endsWith('.json') ? path.dirname(trimmed) : trimmed;
}

function resolveDefaultSessionStatusStoreDir(env = process.env, homedirFn = os.homedir) {
  const rawAgDir = (env && typeof env.AG_DIR === 'string') ? env.AG_DIR.trim() : '';
  if (rawAgDir) {
    return rawAgDir;
  }
  const rawJetskiCandidate = (env && typeof env.JETSKI_APP_DATA_DIR === 'string') ? env.JETSKI_APP_DATA_DIR.trim() : '';
  const rawJetskiDir = isAbsoluteBatchEnvPath(rawJetskiCandidate) ? rawJetskiCandidate : '';
  if (rawJetskiDir) {
    return rawJetskiDir;
  }
  const rawUserProfile = (env && typeof env.USERPROFILE === 'string') ? env.USERPROFILE.trim() : '';
  const homeDir = rawUserProfile || (typeof homedirFn === 'function' ? homedirFn() : os.homedir());
  return path.join(homeDir, '.gemini', 'antigravity');
}

function pickFirstNonEmptyString(candidates) {
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

function resolveSessionStatusStorePath(options = {}) {
  if (options?.syncStatusStore === false) return null;
  if (typeof options?.statusStorePath === 'string' && options.statusStorePath.trim()) {
    const resolvedPath = path.resolve(options.statusStorePath.trim());
    assertSafeBatchDirectory(path.dirname(resolvedPath), 'statusStoreDir', options);
    return resolvedPath;
  }
  if (typeof options?.statusStoreDir === 'string' && options.statusStoreDir.trim()) {
    const dirTarget = normalizeStatusStoreOverrideDir(options.statusStoreDir);
    const safeDir = assertSafeBatchDirectory(dirTarget, 'statusStoreDir', options);
    return path.join(safeDir, SESSION_STATUS_STORE_FILENAME);
  }
  if (isTestOrSandboxMode(options)) {
    if (options?.syncStatusStore === true) {
      const explicitEnv = (options && options.env && typeof options.env === 'object') ? options.env : null;
      const explicitEnvAgDir = (explicitEnv && typeof explicitEnv.AG_DIR === 'string') ? explicitEnv.AG_DIR.trim() : '';
      const explicitEnvJetskiRaw = (explicitEnv && typeof explicitEnv.JETSKI_APP_DATA_DIR === 'string')
        ? explicitEnv.JETSKI_APP_DATA_DIR.trim()
        : '';
      const explicitEnvJetskiDir = isAbsoluteBatchEnvPath(explicitEnvJetskiRaw) ? explicitEnvJetskiRaw : '';
      const env = explicitEnv || process.env;
      const rawAgDir = (env && typeof env.AG_DIR === 'string') ? env.AG_DIR.trim() : '';
      const rawJetskiRaw = (env && typeof env.JETSKI_APP_DATA_DIR === 'string') ? env.JETSKI_APP_DATA_DIR.trim() : '';
      const rawJetskiDir = isAbsoluteBatchEnvPath(rawJetskiRaw) ? rawJetskiRaw : '';
      const explicitCandidate = pickFirstNonEmptyString([
        options.agDir,
        options.appDataDir
      ]);
      const envCandidate = pickFirstNonEmptyString([
        explicitEnvAgDir,
        explicitEnvJetskiDir
      ]);
      const fallbackStateCandidate = pickFirstNonEmptyString([
        options.stateDir,
        options.storageDir,
        options.dataDir
      ]);
      const dirTarget = explicitCandidate
        ? normalizeStatusStoreOverrideDir(explicitCandidate)
        : (envCandidate || (fallbackStateCandidate ? normalizeStatusStoreOverrideDir(fallbackStateCandidate) : (rawAgDir || rawJetskiDir)));
      if (dirTarget) {
        const safeDir = assertSafeBatchDirectory(dirTarget, 'statusStoreDir', options);
        return path.join(safeDir, SESSION_STATUS_STORE_FILENAME);
      }
    }
    return null;
  }
  const explicitAgDir = (typeof options?.agDir === 'string' && options.agDir.trim())
    ? normalizeStatusStoreOverrideDir(options.agDir)
    : '';
  const homedirResolver = typeof options?.homedir === 'function'
    ? options.homedir
    : (typeof options?.homeDir === 'string' && options.homeDir.trim()
      ? () => options.homeDir.trim()
      : os.homedir);
  const baseDir = explicitAgDir
    || resolveDefaultSessionStatusStoreDir(options?.env || process.env, homedirResolver);
  const safeDir = assertSafeBatchDirectory(baseDir, 'statusStoreDir', options);
  return path.join(safeDir, SESSION_STATUS_STORE_FILENAME);
}

function sanitizeStatusStoreEntries(rawEntries) {
  if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) return {};
  const deduped = new Map();
  for (const [rawId, rawVal] of Object.entries(rawEntries)) {
    const sid = normalizeSessionStatusStoreKey(rawId);
    if (!sid || !rawVal) continue;
    const rawStatus = typeof rawVal === 'string'
      ? rawVal.trim().toLowerCase()
      : (typeof rawVal === 'object' ? String(rawVal.status || '').trim().toLowerCase() : '');
    if (!VALID_STATUS_SET.has(rawStatus)) continue;
    const rawTs = (typeof rawVal === 'object') ? Number(rawVal.updatedAt) : NaN;
    const updatedAt = Number.isFinite(rawTs) && rawTs > 0 ? Math.round(rawTs) : 0;
    const rawSource = (typeof rawVal === 'object' && typeof rawVal.source === 'string')
      ? rawVal.source.trim().toLowerCase()
      : '';
    const source = (rawSource === 'auto' || rawSource === 'manual') ? rawSource : '';
    const rawReason = (source === 'auto' && typeof rawVal === 'object' && typeof rawVal.reason === 'string')
      ? rawVal.reason.trim().toLowerCase()
      : '';
    const reason = VALID_AUTO_STATUS_REASONS.has(rawReason) ? rawReason : '';
    const record = source
      ? (reason ? { status: rawStatus, updatedAt, source, reason } : { status: rawStatus, updatedAt, source })
      : { status: rawStatus, updatedAt };
    const prev = deduped.get(sid);
    const prevTs = prev ? Number(prev.updatedAt || 0) : -1;
    if (
      !prev
      || updatedAt > prevTs
      || (updatedAt === prevTs && source === 'manual' && prev.source !== 'manual')
    ) {
      deduped.set(sid, record);
    }
  }
  const list = Array.from(deduped.entries());
  if (list.length > SESSION_STATUS_MAX_ENTRIES) {
    list.sort((a, b) => Number(a[1].updatedAt || 0) - Number(b[1].updatedAt || 0));
    return Object.fromEntries(list.slice(list.length - SESSION_STATUS_MAX_ENTRIES));
  }
  return Object.fromEntries(list);
}

function invalidateCollectorSessionStatusCacheSafe(storePath) {
  if (!storePath) return;
  try {
    const resolved = require.resolve('./meter-collector');
    const cachedMod = require.cache && require.cache[resolved];
    if (cachedMod && cachedMod.exports && typeof cachedMod.exports.invalidateConfigCaches === 'function') {
      cachedMod.exports.invalidateConfigCaches(storePath);
    }
  } catch { }
}

function loadSessionStatusStoreSync(storePath, fsImpl = fs) {
  if (!storePath) return { exists: false, ok: true, entries: {} };
  let rawText;
  try {
    rawText = fsImpl.readFileSync(storePath, 'utf8');
  } catch (readErr) {
    if (readErr && readErr.code === 'ENOENT') {
      return { exists: false, ok: true, entries: {} };
    }
    try {
      if (typeof fsImpl.existsSync === 'function' && !fsImpl.existsSync(storePath)) {
        return { exists: false, ok: true, entries: {} };
      }
    } catch { }
    return {
      exists: true,
      ok: false,
      code: readErr?.code || '',
      error: readErr?.message || 'session_status_read_failed',
      entries: {}
    };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, ok: false, corrupted: true, error: 'session_status_corrupted', entries: {} };
    }
    const rawEntries = (parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries))
      ? parsed.entries
      : parsed;
    return { exists: true, ok: true, entries: sanitizeStatusStoreEntries(rawEntries) };
  } catch {
    return { exists: true, ok: false, corrupted: true, error: 'session_status_corrupted', entries: {} };
  }
}

function updateSessionStatusStoreLockedSync(storePath, fsImpl, mutateFn, lockOptions) {
  if (!storePath) return { ok: false, skipped: true };
  try {
    const writeOutcome = withFileLockSync(storePath, () => {
      const diskDoc = loadSessionStatusStoreSync(storePath, fsImpl);
      if (diskDoc.exists && diskDoc.ok === false) {
        return {
          ok: false,
          phase: 'read_store',
          ...(diskDoc.code ? { code: diskDoc.code } : {}),
          error: diskDoc.error || 'session_status_read_failed'
        };
      }
      const mergedEntries = { ...(diskDoc.entries || {}) };
      if (typeof mutateFn === 'function') {
        mutateFn(mergedEntries, diskDoc);
      }
      const cleanMap = sanitizeStatusStoreEntries(mergedEntries);
      const payload = {
        version: '1.0.0',
        updatedAt: new Date().toISOString(),
        entries: cleanMap
      };
      return safeWriteJsonSync(storePath, payload, {
        fs: fsImpl,
        validate: (data) => Boolean(data && typeof data === 'object' && data.entries && typeof data.entries === 'object' && !Array.isArray(data.entries))
      });
    }, lockOptions);
    if (writeOutcome && writeOutcome.ok) {
      invalidateCollectorSessionStatusCacheSafe(storePath);
    }
    return writeOutcome;
  } catch (err) {
    return { ok: false, phase: 'file_lock', error: err?.message || String(err) };
  }
}

async function loadSessionStatusStoreAsync(storePath, fsImpl = fs) {
  if (!storePath) return { exists: false, ok: true, entries: {} };
  let rawText;
  try {
    rawText = await fsImpl.promises.readFile(storePath, 'utf8');
  } catch (readErr) {
    if (readErr && readErr.code === 'ENOENT') {
      return { exists: false, ok: true, entries: {} };
    }
    return {
      exists: true,
      ok: false,
      code: readErr?.code || '',
      error: readErr?.message || 'session_status_read_failed',
      entries: {}
    };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, ok: false, corrupted: true, error: 'session_status_corrupted', entries: {} };
    }
    const rawEntries = (parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries))
      ? parsed.entries
      : parsed;
    return { exists: true, ok: true, entries: sanitizeStatusStoreEntries(rawEntries) };
  } catch {
    return { exists: true, ok: false, corrupted: true, error: 'session_status_corrupted', entries: {} };
  }
}

async function updateSessionStatusStoreLockedAsync(storePath, fsImpl, mutateFn, lockOptions) {
  if (!storePath) return { ok: false, skipped: true };
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return updateSessionStatusStoreLockedSync(storePath, fsImpl, mutateFn, lockOptions);
  }
  try {
    const writeOutcome = await withFileLockAsync(
      storePath,
      async () => {
        const diskDoc = await loadSessionStatusStoreAsync(storePath, fsImpl);
        if (diskDoc.exists && diskDoc.ok === false) {
          return {
            ok: false,
            phase: 'read_store',
            ...(diskDoc.code ? { code: diskDoc.code } : {}),
            error: diskDoc.error || 'session_status_read_failed'
          };
        }
        const mergedEntries = { ...(diskDoc.entries || {}) };
        if (typeof mutateFn === 'function') {
          await mutateFn(mergedEntries, diskDoc);
        }
        const cleanMap = sanitizeStatusStoreEntries(mergedEntries);
        const payload = {
          version: '1.0.0',
          updatedAt: new Date().toISOString(),
          entries: cleanMap
        };
        return safeWriteJsonBatchAsync(storePath, payload, {
          fs: fsImpl,
          validate: (data) =>
            Boolean(
              data &&
                typeof data === 'object' &&
                data.entries &&
                typeof data.entries === 'object' &&
                !Array.isArray(data.entries)
            )
        });
      },
      lockOptions
    );
    if (writeOutcome && writeOutcome.ok) invalidateCollectorSessionStatusCacheSafe(storePath);
    return writeOutcome;
  } catch (err) {
    return { ok: false, phase: 'file_lock', error: err?.message || String(err) };
  }
}

function saveSessionStatusStoreSync(storePath, rawEntries, fsImpl = fs, options = {}) {
  if (!storePath) return { ok: false, skipped: true };
  const touchedSessionIds = Array.isArray(options.touchedSessionIds)
    ? options.touchedSessionIds
    : (options.touchedSessionIds instanceof Set ? Array.from(options.touchedSessionIds) : null);
  const deletedSessionIds = new Set(
    (Array.isArray(options.deletedSessionIds)
      ? options.deletedSessionIds
      : (options.deletedSessionIds instanceof Set ? Array.from(options.deletedSessionIds) : []))
      .map((id) => normalizeSessionStatusStoreKey(id))
      .filter(Boolean)
  );
  const incomingClean = sanitizeStatusStoreEntries(rawEntries);

  return updateSessionStatusStoreLockedSync(storePath, fsImpl, (mergedEntries) => {
    if (touchedSessionIds) {
      for (const rawSid of touchedSessionIds) {
        const normSid = normalizeSessionStatusStoreKey(rawSid);
        if (!normSid) continue;
        for (const k of Object.keys(mergedEntries)) {
          if (normalizeSessionStatusStoreKey(k) === normSid) {
            delete mergedEntries[k];
          }
        }
        if (Object.prototype.hasOwnProperty.call(incomingClean, normSid)) {
          mergedEntries[normSid] = incomingClean[normSid];
        }
      }
      return;
    }
    for (const [normSid, val] of Object.entries(incomingClean)) {
      mergedEntries[normSid] = val;
    }
    for (const normSid of deletedSessionIds) {
      delete mergedEntries[normSid];
    }
  }, options.lockOptions);
}

function batchSetStatus(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }

  const rawStatus = payload.status;
  const clearRequested = rawStatus === null || rawStatus === '' || String(rawStatus || '').trim().toLowerCase() === 'none';
  const cleanStatus = clearRequested ? null : String(rawStatus || '').trim().toLowerCase();

  if (!clearRequested && !VALID_STATUS_SET.has(cleanStatus)) {
    return {
      ok: false,
      code: 'INVALID_STATUS',
      error: `不支持的会话状态 "${rawStatus}"，合法 9 态为: ${VALID_SESSION_STATUSES.join(', ')}`
    };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const batchMeta = loadBatchMetaSync(stateDir, fsImpl, options);
  const userTags = loadUserTagsSync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const statusStorePath = resolveSessionStatusStorePath(options);
  const statusStoreDoc = statusStorePath
    ? loadSessionStatusStoreSync(statusStorePath, fsImpl)
    : { exists: false, entries: {} };
  const explicitPrevMap = (payload.prevStatuses && typeof payload.prevStatuses === 'object' && !Array.isArray(payload.prevStatuses))
    ? payload.prevStatuses
    : null;

  const prevStatusStoreEntries = {};
  const prevStatuses = {};
  for (const sid of sessionIds) {
    const normSid = normalizeSessionStatusStoreKey(sid);
    const diskRec = normSid && Object.prototype.hasOwnProperty.call(statusStoreDoc.entries, normSid)
      ? statusStoreDoc.entries[normSid]
      : null;
    const hasExplicitPrev = Boolean(
      explicitPrevMap
      && (Object.prototype.hasOwnProperty.call(explicitPrevMap, sid)
        || (normSid && Object.prototype.hasOwnProperty.call(explicitPrevMap, normSid)))
    );
    const rawPrev = hasExplicitPrev
      ? (Object.prototype.hasOwnProperty.call(explicitPrevMap, sid) ? explicitPrevMap[sid] : explicitPrevMap[normSid])
      : null;
    const prevStStr = hasExplicitPrev
      ? ((rawPrev && typeof rawPrev === 'object')
        ? String(rawPrev.status || '').trim().toLowerCase()
        : String(rawPrev || '').trim().toLowerCase())
      : '';

    if (hasExplicitPrev && prevStStr && prevStStr !== 'none' && VALID_STATUS_SET.has(prevStStr)) {
      const hasValidExplicitTs = Boolean(
        rawPrev
        && typeof rawPrev === 'object'
        && rawPrev.updatedAt !== null
        && rawPrev.updatedAt !== undefined
        && rawPrev.updatedAt !== ''
        && Number.isFinite(Number(rawPrev.updatedAt))
        && Number(rawPrev.updatedAt) > 0
      );
      const prevTs = hasValidExplicitTs
        ? Math.round(Number(rawPrev.updatedAt))
        : ((diskRec && diskRec.status === prevStStr && Number(diskRec.updatedAt) > 0) ? Math.round(Number(diskRec.updatedAt)) : nowMs);
      const prevSrc = (rawPrev && typeof rawPrev === 'object' && (rawPrev.source === 'auto' || rawPrev.source === 'manual'))
        ? rawPrev.source
        : ((diskRec && diskRec.status === prevStStr && (diskRec.source === 'auto' || diskRec.source === 'manual')) ? diskRec.source : 'manual');
      const prevReason = prevSrc === 'auto'
        ? ((rawPrev && typeof rawPrev === 'object' && typeof rawPrev.reason === 'string' && rawPrev.reason.trim())
          ? rawPrev.reason.trim().toLowerCase().slice(0, 64)
          : ((diskRec && diskRec.status === prevStStr && typeof diskRec.reason === 'string' && diskRec.reason.trim()) ? diskRec.reason.trim().toLowerCase().slice(0, 64) : ''))
        : '';
      prevStatusStoreEntries[sid] = {
        existed: true,
        value: prevReason
          ? { status: prevStStr, updatedAt: prevTs, source: prevSrc, reason: prevReason }
          : { status: prevStStr, updatedAt: prevTs, source: prevSrc }
      };
      prevStatuses[sid] = prevStStr;
    } else if (diskRec && VALID_STATUS_SET.has(diskRec.status)) {
      prevStatusStoreEntries[sid] = {
        existed: true,
        value: { ...diskRec }
      };
      prevStatuses[sid] = diskRec.status;
    } else if (!hasExplicitPrev) {
      const metaRec = batchMeta.sessions[sid];
      const metaSt = metaRec && typeof metaRec.status === 'string' ? metaRec.status.trim().toLowerCase() : '';
      if (metaSt && VALID_STATUS_SET.has(metaSt)) {
        prevStatusStoreEntries[sid] = {
          existed: true,
          value: {
            status: metaSt,
            updatedAt: Number(metaRec.statusUpdatedAt || 0) || nowMs,
            source: metaRec.statusSource === 'auto' ? 'auto' : 'manual'
          }
        };
        prevStatuses[sid] = metaSt;
      } else {
        prevStatusStoreEntries[sid] = { existed: false, value: null };
        prevStatuses[sid] = null;
      }
    } else {
      prevStatusStoreEntries[sid] = { existed: false, value: null };
      prevStatuses[sid] = null;
    }
  }
  prevMetaSnapshot.statusStoreEntries = prevStatusStoreEntries;
  if (statusStorePath) {
    prevMetaSnapshot.statusStorePath = statusStorePath;
  }

  const txId = generateTransactionId('status');

  const backup = createVerifiedTransactionBackupSync({
    txId,
    action: 'set_status',
    stateDir,
    sessionIds,
    prevMetaSnapshot,
    includeDiskFiles: false,
    extraMeta: { status: cleanStatus }
  }, options);

  const statusBySession = {};
  const statusEntriesBySession = {};
  for (const sid of sessionIds) {
    statusBySession[sid] = cleanStatus;
    statusEntriesBySession[sid] = cleanStatus
      ? { status: cleanStatus, updatedAt: nowMs, source: 'manual' }
      : null;
  }

  if (typeof options.faultHook === 'function') {
    options.faultHook({ phase: 'before_commit_meta', txId, action: 'set_status' });
  }

  let statusStoreSyncError = null;
  if (statusStorePath) {
    const writeRes = updateSessionStatusStoreLockedSync(statusStorePath, fsImpl, (entries) => {
      for (const sid of sessionIds) {
        const normSid = normalizeSessionStatusStoreKey(sid);
        if (!normSid) continue;
        for (const k of Object.keys(entries)) {
          if (normalizeSessionStatusStoreKey(k) === normSid) {
            delete entries[k];
          }
        }
        if (cleanStatus) {
          entries[normSid] = {
            status: cleanStatus,
            updatedAt: nowMs,
            source: 'manual'
          };
        }
      }
    }, options.lockOptions);
    if (!writeRes || writeRes.ok === false) {
      statusStoreSyncError = writeRes?.error || 'status_store_write_failed';
    }
  }

  updateBatchMetaLockedSync(stateDir, fsImpl, (diskMeta) => {
    for (const sid of sessionIds) {
      const rec = ensureSessionMetaRecord(diskMeta, sid);
      rec.status = cleanStatus;
      rec.statusUpdatedAt = nowMs;
      rec.statusSource = 'manual';
      rec.updatedAt = nowIso;
    }
    appendTransactionRecord(diskMeta, {
      txId,
      action: 'set_status',
      sessionIds,
      sessionCount: sessionIds.length,
      totalBytes: 0,
      backupDir: backup.backupDir,
      createdAt: nowIso,
      undoneAt: null,
      summary: `批量标记 ${sessionIds.length} 个会话状态为 ${cleanStatus || '未设置'}`
    });
  }, options.lockOptions, options);
  return {
    ok: true,
    txId,
    backupDir: backup.backupDir,
    status: cleanStatus,
    updatedIds: sessionIds,
    count: sessionIds.length,
    statusBySession,
    statusEntriesBySession,
    prevStatuses,
    ...(statusStorePath ? { statusStorePath } : {}),
    ...(statusStoreSyncError ? { statusStoreSyncError } : {})
  };
}

function normalizeBatchExportFormat(rawFormat) {
  const f = String(rawFormat || 'md').trim().toLowerCase().replace(/^\.+/, '');
  if (f === 'markdown' || f === 'md') return 'md';
  if (f === 'html' || f === 'htm') return 'html';
  if (f === 'json') return 'json';
  return '';
}

async function writeAndVerifyExportBufferAsync(targetPath, contentStr, options = {}) {
  const fsImpl = options.fs || fs;
  const expectedBuf = Buffer.from(contentStr, 'utf8');
  const expectedSha256 = crypto.createHash('sha256').update(expectedBuf).digest('hex');
  await writeExportFileAtomically(targetPath, contentStr, 'utf8', options);
  const verified = await computeFileSha256Async(targetPath, fsImpl);
  if (verified.size !== expectedBuf.length || verified.sha256 !== expectedSha256) {
    const err = new Error(
      `导出文件落盘字节校验失败 (${targetPath}): expected=${expectedBuf.length}, actual=${verified.size}`
    );
    err.code = 'EXPORT_BYTE_VERIFY_FAILED';
    throw err;
  }
  return {
    savedPath: targetPath,
    byteLength: verified.size,
    sha256: verified.sha256
  };
}

async function writeExportStreamChunksAndVerifyAsync(targetPath, chunkIterable, options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    const chunks = [];
    for await (const chunk of chunkIterable) {
      chunks.push(String(chunk));
    }
    return writeAndVerifyExportBufferAsync(targetPath, chunks.join(''), options);
  }
  const fsp = fsImpl.promises;
  const parentDir = path.dirname(targetPath);
  await fsp.mkdir(parentDir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = path.join(parentDir, `.${path.basename(targetPath)}.${process.pid}.${rand}.tmp`);
  const hash = crypto.createHash('sha256');
  let expectedBytes = 0;
  let fh = null;
  try {
    fh = await fsp.open(tmpPath, 'w', 0o666);
    for await (const rawChunk of chunkIterable) {
      if (rawChunk === null || rawChunk === undefined) continue;
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), 'utf8');
      if (buf.length === 0) continue;
      hash.update(buf);
      let written = 0;
      while (written < buf.length) {
        const { bytesWritten } = await fh.write(buf, written, buf.length - written);
        written += bytesWritten;
      }
      expectedBytes += buf.length;
    }
    await fh.close();
    fh = null;
    await renameWithRetryAsync(fsImpl, tmpPath, targetPath);
  } catch (err) {
    if (fh !== null) {
      try { await fh.close(); } catch {}
    }
    try { await fsp.unlink(tmpPath); } catch {}
    throw err;
  }
  const expectedSha256 = hash.digest('hex');
  const verified = await computeFileSha256Async(targetPath, fsImpl);
  if (verified.size !== expectedBytes || verified.sha256 !== expectedSha256) {
    const err = new Error(
      `导出文件落盘字节校验失败 (${targetPath}): expected=${expectedBytes}, actual=${verified.size}`
    );
    err.code = 'EXPORT_BYTE_VERIFY_FAILED';
    throw err;
  }
  return {
    savedPath: targetPath,
    byteLength: verified.size,
    sha256: verified.sha256
  };
}

async function preflightExportFileTargetAsync(targetPath, fsImpl = fs) {
  const fsp = fsImpl.promises;
  const resolved = path.resolve(targetPath);
  try {
    const st = hasAsyncFsPromises(fsImpl) ? await fsp.lstat(resolved) : fsImpl.lstatSync(resolved);
    if (st.isSymbolicLink()) {
      const err = new Error(`安全拦截：导出目标路径是符号链接 (${resolved})`);
      err.code = 'SYMLINK_BLOCKED';
      throw err;
    }
    if (st.isDirectory()) {
      const err = new Error(`EPERM: illegal operation on a directory, open '${resolved}'`);
      err.code = 'EPERM';
      throw err;
    }
    return { existedBefore: true };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const parentDir = path.dirname(resolved);
      let cur = parentDir;
      while (cur) {
        try {
          const pst = hasAsyncFsPromises(fsImpl) ? await fsp.lstat(cur) : fsImpl.lstatSync(cur);
          if (pst.isSymbolicLink()) {
            const symErr = new Error(`安全拦截：导出目标父目录包含符号链接 (${cur})`);
            symErr.code = 'SYMLINK_BLOCKED';
            throw symErr;
          }
          if (!pst.isDirectory()) {
            const notDirErr = new Error(`导出目标父路径不是目录 (${cur})`);
            notDirErr.code = 'ENOTDIR';
            throw notDirErr;
          }
          break;
        } catch (pErr) {
          if (pErr && pErr.code === 'ENOENT') {
            const nextParent = path.dirname(cur);
            if (nextParent === cur) break;
            cur = nextParent;
            continue;
          }
          throw pErr;
        }
      }
      return { existedBefore: false };
    }
    throw err;
  }
}

async function preflightExportDirTargetAsync(dirPath, fsImpl = fs) {
  const fsp = fsImpl.promises;
  const resolved = path.resolve(dirPath);
  try {
    const st = hasAsyncFsPromises(fsImpl) ? await fsp.lstat(resolved) : fsImpl.lstatSync(resolved);
    if (st.isSymbolicLink()) {
      const err = new Error(`安全拦截：导出目录是符号链接 (${resolved})`);
      err.code = 'SYMLINK_BLOCKED';
      throw err;
    }
    if (!st.isDirectory()) {
      const err = new Error(`导出目录目标不是文件夹 (${resolved})`);
      err.code = 'ENOTDIR';
      throw err;
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
}

function buildBatchBundleHtmlHeader(sessionSummaries, exportedAt, baseStyle) {
  const navItems = sessionSummaries.map((item, idx) => {
    const anchor = `batch-session-${idx + 1}`;
    const tagsHtml = item.tags.length > 0
      ? ` <span class="ag-bexp-tags">${item.tags.map((t) => escapeHtml(formatHashtag(t))).join(' ')}</span>`
      : '';
    return `<li><a href="#${anchor}">${idx + 1}. ${escapeHtml(item.title)}</a> <small>(${item.totalTurns} 轮)</small>${tagsHtml}</li>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Antigravity 批量会话导出汇总 (${sessionSummaries.length} 个会话)</title>
<style>
${baseStyle}
.ag-bexp-toc { margin: 0 0 24px; padding: 14px 18px; border-radius: 12px; border: 1px solid var(--border, rgba(128,128,128,0.22)); background: var(--surface, rgba(128,128,128,0.06)); }
.ag-bexp-toc h2 { margin: 0 0 10px; font-size: 1.05em; }
.ag-bexp-toc ol { margin: 0; padding-left: 20px; }
.ag-bexp-toc li { margin: 4px 0; }
.ag-bexp-sec-bar { margin-bottom: 10px; font-size: 0.82em; color: var(--muted, #71717a); }
.ag-bexp-section { margin-bottom: 28px; }
</style>
</head>
<body>
  <main class="ag-exp-page">
    <nav class="ag-bexp-toc" aria-label="批量导出目录">
      <h2>会话汇总目录（共 ${sessionSummaries.length} 个会话 · 导出于 ${escapeHtml(exportedAt)}）</h2>
      <ol>${navItems}</ol>
    </nav>
    `;
}

function buildBatchBundleHtmlSection(item, idx, singleHtml) {
  const anchor = `batch-session-${idx + 1}`;
  const bodyMatch = singleHtml.match(/<main class="ag-exp-page">([\s\S]*?)<\/main>/i);
  const innerHtml = bodyMatch ? bodyMatch[1] : `<pre>${escapeHtml(singleHtml)}</pre>`;
  const metaBadges = [
    `会话 ID: <code>${escapeHtml(item.sessionId)}</code>`,
    item.status ? `状态: <code>${escapeHtml(item.status)}</code>` : '',
    item.projectUri ? `项目: <code>${escapeHtml(item.projectUri)}</code>` : '',
    item.tags.length > 0
      ? `标签: ${item.tags.map((t) => `<code>${escapeHtml(formatHashtag(t))}</code>`).join(' ')}`
      : ''
  ]
    .filter(Boolean)
    .join(' · ');

  return `<section id="${anchor}" class="ag-bexp-section">
      <div class="ag-bexp-sec-bar">${metaBadges}</div>
      ${innerHtml}
    </section>`;
}

function redactSessionTagsList(rawTags, redactSecrets, redactPiiAndPaths, redactionStats) {
  if (!Array.isArray(rawTags) || rawTags.length === 0) return [];
  if (!redactSecrets && !redactPiiAndPaths) return [...rawTags];
  const out = [];
  for (const tag of rawTags) {
    const redacted = redactText(tag, {
      redactSecrets,
      redactPiiAndPaths,
      stats: redactionStats
    }).text;
    const norm = normalizeUserTag(redacted, { preserveCase: true });
    out.push(norm || redacted);
  }
  return out;
}

async function batchExportSessions(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const appDataDirs = resolveBatchAppDataDirs(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }

  const format = normalizeBatchExportFormat(payload.format || 'md');
  if (!format) {
    return { ok: false, code: 'INVALID_EXPORT_FORMAT', error: `不支持的导出格式: ${payload.format}` };
  }

  const outputDir = typeof payload.outputDir === 'string' && payload.outputDir.trim()
    ? assertSafeBatchDirectory(payload.outputDir, 'outputDir', options)
    : '';
  const outputPath = typeof payload.outputPath === 'string' && payload.outputPath.trim()
    ? path.resolve(payload.outputPath.trim())
    : '';
  if (outputPath) {
    assertSafeBatchDirectory(path.dirname(outputPath), 'outputPathParent', options);
  }
  const returnContentOnly = !outputDir && !outputPath && payload.returnContent === true;
  if (!outputDir && !outputPath && !returnContentOnly) {
    return { ok: false, code: 'MISSING_EXPORT_TARGET', error: '批量导出必须指定 outputDir、outputPath 或 returnContent: true' };
  }

  const includeThinking = payload.includeThinking === true;
  const includeTools = payload.includeTools === true;
  const redactSecrets = payload.redactSecrets !== false;
  const redactPiiAndPaths = payload.redactPiiAndPaths === true;
  const redactionStats = createRedactionStats();
  const writeBundle = Boolean(outputPath || payload.bundle === true || returnContentOnly);
  const exportedAt = payload.exportedAt || new Date().toISOString();

  const resolvedBundlePath = writeBundle && !returnContentOnly
    ? (outputPath || path.join(outputDir, sanitizeExportTargetFilename(`batch-sessions-summary.${format}`, { defaultExt: format })))
    : '';

  if (outputDir) {
    await preflightExportDirTargetAsync(outputDir, fsImpl);
  }
  if (resolvedBundlePath) {
    await preflightExportFileTargetAsync(resolvedBundlePath, fsImpl);
  }

  const batchMeta = hasAsyncFsBackupOps(fsImpl)
    ? await loadBatchMetaAsync(stateDir, fsImpl, options)
    : loadBatchMetaSync(stateDir, fsImpl, options);
  const userTags = hasAsyncFsBackupOps(fsImpl)
    ? await loadUserTagsAsync(stateDir, fsImpl, options)
    : loadUserTagsSync(stateDir, fsImpl, options);

  const sessionRecords = [];
  const skippedSessions = [];

  for (const sid of sessionIds) {
    const located = hasAsyncFsBackupOps(fsImpl)
      ? await locateSessionBrainDirAsync(sid, appDataDirs, fsImpl)
      : locateSessionBrainDir(sid, appDataDirs, fsImpl);
    const candidates = [
      path.join(located.sessionDir, '.system_generated', 'logs', 'transcript.jsonl'),
      path.join(located.sessionDir, 'transcript.jsonl')
    ];
    let transcriptPath = '';
    for (const cand of candidates) {
      let exists = false;
      if (hasAsyncFsPromises(fsImpl)) {
        try {
          await fsImpl.promises.lstat(cand);
          exists = true;
        } catch {}
      } else {
        exists = fsImpl.existsSync(cand);
      }
      if (exists) {
        transcriptPath = cand;
        break;
      }
    }
    if (!transcriptPath) {
      if (payload.skipMissing === true) {
        skippedSessions.push({ sessionId: sid, reason: 'TRANSCRIPT_NOT_FOUND' });
        continue;
      }
      return {
        ok: false,
        code: 'TRANSCRIPT_NOT_FOUND',
        error: `未找到会话 ${sid} 的 transcript.jsonl`,
        sessionId: sid
      };
    }

    const parsed = await parseTranscriptForExportAsync(transcriptPath, options);
    const metaRec = batchMeta.sessions[sid] || {};
    const wsRec = batchMeta.workspaceMap[sid] || {};
    const rawTags = normalizeUserTagList(
      userTags._fromDisk
        ? userTags.sessions[sid] || []
        : userTags.sessions[sid] || metaRec.tags || [],
      { preserveCase: true }
    );
    const tags = redactSessionTagsList(rawTags, redactSecrets, redactPiiAndPaths, redactionStats);
    const rawProjectUri = wsRec.projectUri || metaRec.projectUri || '';
    const projectUri =
      (redactSecrets || redactPiiAndPaths) && rawProjectUri
        ? redactText(rawProjectUri, {
            redactSecrets,
            redactPiiAndPaths,
            stats: redactionStats
          }).text
        : rawProjectUri;
    const status = metaRec.status || null;
    const pinned = Boolean(metaRec.pinned);
    const archived = Boolean(metaRec.archived);

    const safeTitle = resolveRedactedExportTitle(parsed, {
      redactSecrets,
      redactPiiAndPaths,
      redactionStats,
      fallbackTitle: sid
    });

    let renderedMd = null;
    let renderedHtml = null;
    let renderedJsonObj = null;

    if (format === 'md') {
      const baseMd = renderTranscriptMarkdown(parsed, {
        conversationId: sid,
        includeThinking,
        includeTools,
        redactSecrets,
        redactPiiAndPaths,
        redactionStats,
        preRedactedTitle: safeTitle,
        exportedAt
      });
      const metaHeaderLines = [];
      if (projectUri) metaHeaderLines.push(`> 所属项目: ${projectUri}`);
      if (status) metaHeaderLines.push(`> 会话状态: ${status}`);
      if (tags.length > 0) metaHeaderLines.push(`> 会话标签: ${tags.map(formatHashtag).join(' ')}`);
      renderedMd = metaHeaderLines.length > 0
        ? `${metaHeaderLines.join('\n')}\n\n${baseMd}`
        : baseMd;
    } else if (format === 'html') {
      renderedHtml = renderTranscriptHtml(parsed, {
        conversationId: sid,
        includeThinking,
        includeTools,
        redactSecrets,
        redactPiiAndPaths,
        redactionStats,
        preRedactedTitle: safeTitle,
        exportedAt
      });
    } else {
      const exportedTurnsData =
        redactSecrets || redactPiiAndPaths
          ? redactTranscriptValue(parsed.turns, {
              redactSecrets,
              redactPiiAndPaths,
              stats: redactionStats
            })
          : parsed.turns;
      renderedJsonObj = {
        conversationId: sid,
        title: safeTitle || sid,
        projectUri: projectUri || null,
        status,
        pinned,
        archived,
        tags,
        hashtags: tags.map(formatHashtag),
        totalTurns: parsed.totalTurns,
        totalSteps: parsed.totalSteps,
        turns: exportedTurnsData
      };
    }

    sessionRecords.push({
      sessionId: sid,
      title: safeTitle || sid,
      totalTurns: parsed.totalTurns,
      totalSteps: parsed.totalSteps,
      tags,
      status,
      pinned,
      archived,
      projectUri,
      renderedMd,
      renderedHtml,
      renderedJsonObj
    });
  }

  if (sessionRecords.length === 0) {
    return { ok: false, code: 'NO_EXPORTABLE_SESSIONS', error: '选中的会话均无有效对话记录可导出' };
  }

  const plannedPerFileTargets = [];
  if (outputDir) {
    const usedPaths = new Set();
    if (resolvedBundlePath) {
      usedPaths.add(normalizePathForCompare(resolvedBundlePath));
    }
    for (let i = 0; i < sessionRecords.length; i += 1) {
      const item = sessionRecords[i];
      const shortSid = item.sessionId.slice(0, 8);
      const safeFile = sanitizeExportTargetFilename(
        `${String(i + 1).padStart(2, '0')}-${item.title}-${shortSid}.${format}`,
        { defaultExt: format, fallbackStem: `session-${shortSid}` }
      );
      const filePath = path.join(outputDir, safeFile);
      const normPath = normalizePathForCompare(filePath);
      if (usedPaths.has(normPath)) {
        const collisionErr = new Error(`批量导出目标文件名冲突 (${filePath})`);
        collisionErr.code = 'EXPORT_PATH_COLLISION';
        throw collisionErr;
      }
      usedPaths.add(normPath);
      const pre = await preflightExportFileTargetAsync(filePath, fsImpl);
      plannedPerFileTargets.push({ item, filePath, existedBefore: pre.existedBefore });
    }
  }

  const exportedFiles = [];
  const createdFilePaths = [];
  let totalBytes = 0;

  try {
    if (outputDir) {
      if (hasAsyncFsBackupOps(fsImpl)) {
        await fsImpl.promises.mkdir(outputDir, { recursive: true });
      } else {
        fsImpl.mkdirSync(outputDir, { recursive: true });
      }
      for (const target of plannedPerFileTargets) {
        const { item, filePath, existedBefore } = target;
        let content = '';
        if (format === 'md') {
          content = item.renderedMd;
        } else if (format === 'html') {
          content = item.renderedHtml;
        } else {
          content =
            JSON.stringify(
              {
                schemaVersion: 1,
                exportedAt,
                ...item.renderedJsonObj
              },
              null,
              2
            ) + '\n';
        }
        const verified = await writeAndVerifyExportBufferAsync(filePath, content, options);
        if (!existedBefore) {
          createdFilePaths.push(filePath);
        }
        totalBytes += verified.byteLength;
        exportedFiles.push({
          sessionId: item.sessionId,
          title: item.title,
          format,
          savedPath: verified.savedPath,
          byteLength: verified.byteLength,
          sha256: verified.sha256,
          totalTurns: item.totalTurns
        });
        if (!writeBundle) {
          item.renderedMd = null;
          item.renderedHtml = null;
          item.renderedJsonObj = null;
        }
      }
    }

    let bundleResult = null;
    let inlineContent = null;
    const suggestedFilename = sanitizeExportTargetFilename(
      `antigravity-batch-export-${sessionRecords.length}sessions.${format}`,
      { defaultExt: format }
    );

    if (writeBundle) {
      const needInline = returnContentOnly || payload.returnContent === true;
      const buildBundleChunks = function* () {
        if (format === 'md') {
          const toc = sessionRecords
            .map((it, idx) => `${idx + 1}. **${it.title}** (\`${it.sessionId}\` · ${it.totalTurns} 轮)`)
            .join('\n');
          yield `# Antigravity 批量会话导出汇总\n\n- 导出时间: ${exportedAt}\n- 会话总数: ${sessionRecords.length}\n\n## 目录\n\n${toc}\n\n---\n\n`;
          for (let i = 0; i < sessionRecords.length; i += 1) {
            if (i > 0) yield '\n\n---\n\n';
            yield sessionRecords[i].renderedMd;
            sessionRecords[i].renderedMd = null;
          }
        } else if (format === 'html') {
          const styleMatch = sessionRecords[0].renderedHtml.match(/<style>([\s\S]*?)<\/style>/i);
          const baseStyle = styleMatch ? styleMatch[1] : '';
          yield buildBatchBundleHtmlHeader(sessionRecords, exportedAt, baseStyle);
          for (let i = 0; i < sessionRecords.length; i += 1) {
            if (i > 0) yield '\n<hr class="ag-exp-hr">\n';
            yield buildBatchBundleHtmlSection(sessionRecords[i], i, sessionRecords[i].renderedHtml);
            sessionRecords[i].renderedHtml = null;
          }
          yield '\n  </main>\n</body>\n</html>\n';
        } else {
          yield `{\n  "schemaVersion": 1,\n  "exportedAt": ${JSON.stringify(exportedAt)},\n  "sessionCount": ${sessionRecords.length},\n  "sessions": [\n`;
          for (let i = 0; i < sessionRecords.length; i += 1) {
            const indented = JSON.stringify(sessionRecords[i].renderedJsonObj, null, 2)
              .split('\n')
              .map((line) => `    ${line}`)
              .join('\n');
            yield `${indented}${i < sessionRecords.length - 1 ? ',' : ''}\n`;
            sessionRecords[i].renderedJsonObj = null;
          }
          yield '  ]\n}\n';
        }
      };

      if (returnContentOnly) {
        const chunks = [];
        const hash = crypto.createHash('sha256');
        let byteLength = 0;
        for (const chunk of buildBundleChunks()) {
          const strChunk = String(chunk);
          chunks.push(strChunk);
          const buf = Buffer.from(strChunk, 'utf8');
          hash.update(buf);
          byteLength += buf.length;
        }
        totalBytes += byteLength;
        inlineContent = chunks.join('');
        bundleResult = {
          savedPath: null,
          byteLength,
          sha256: hash.digest('hex')
        };
      } else if (needInline) {
        const chunks = [];
        for (const chunk of buildBundleChunks()) {
          chunks.push(String(chunk));
        }
        const bundleContent = chunks.join('');
        const verifiedBundle = await writeAndVerifyExportBufferAsync(
          resolvedBundlePath,
          bundleContent,
          options
        );
        totalBytes += verifiedBundle.byteLength;
        inlineContent = bundleContent;
        bundleResult = {
          savedPath: verifiedBundle.savedPath,
          byteLength: verifiedBundle.byteLength,
          sha256: verifiedBundle.sha256
        };
      } else {
        const verifiedBundle = await writeExportStreamChunksAndVerifyAsync(
          resolvedBundlePath,
          buildBundleChunks(),
          options
        );
        totalBytes += verifiedBundle.byteLength;
        bundleResult = {
          savedPath: verifiedBundle.savedPath,
          byteLength: verifiedBundle.byteLength,
          sha256: verifiedBundle.sha256
        };
      }
    }

    return {
      ok: true,
      format,
      exportedAt,
      exportedCount: sessionRecords.length,
      skippedSessions,
      totalBytes,
      redactionStats,
      suggestedFilename,
      files: exportedFiles,
      bundlePath: bundleResult ? bundleResult.savedPath : null,
      bundleByteLength: bundleResult ? bundleResult.byteLength : 0,
      bundleSha256: bundleResult ? bundleResult.sha256 : null,
      ...(inlineContent !== null ? { content: inlineContent } : {})
    };
  } catch (exportErr) {
    for (const createdPath of createdFilePaths) {
      try {
        if (hasAsyncFsBackupOps(fsImpl)) {
          await fsImpl.promises.unlink(createdPath);
        } else {
          fsImpl.unlinkSync(createdPath);
        }
      } catch {}
    }
    throw exportErr;
  }
}

const HANDOFF_FILE_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|css|scss|less|html|vue|svelte|py|rs|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|ps1|bat|cmd|yml|yaml|toml|sql|xml|proto|lock)$/i;

function summarizeTextForHandoff(rawText, maxChars = 420) {
  let text = String(rawText || '').trim();
  if (!text) return '';
  text = text
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/```([a-zA-Z0-9_+#.-]*)\r?\n[\s\S]*?```/g, (_m, lang) => {
      const tag = String(lang || '').trim();
      return tag ? `[代码块: ${tag}]` : '[代码块]';
    })
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return '';
  const limit = Math.max(48, Number(maxChars) || 420);
  if (text.length <= limit) return text;
  const clipped = truncateUtfSafe(text, limit, limit * 3).trimEnd();
  return `${clipped}...`;
}

function normalizeMentionedFilePathCandidate(rawCandidate) {
  let s = String(rawCandidate || '').trim();
  if (!s) return '';
  s = s.replace(/^[`"'([{<]+|[`"')\]}>.,;:!?。，、；：！？]+$/g, '').trim();
  if (!s || /^(?:https?|mailto|data|javascript|vscode-webview):/i.test(s)) return '';

  if (/^file:\/\//i.test(s)) {
    const noHash = s.replace(/#.*$/, '').replace(/\?.*$/, '');
    try {
      s = fileURLToPath(noHash);
    } catch {
      s = decodeURIComponent(noHash.replace(/^file:\/\/\/?/i, ''));
    }
  } else {
    s = s.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
  }

  s = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/').trim();
  if (!s || s === '.' || s === '..' || s === '/' || s.length > 260) return '';
  if (/^[@#]/.test(s) || (/\s/.test(s) && !/^[A-Za-z]:\//.test(s))) return '';

  const base = s.split('/').pop() || '';
  if (!base || /^\d+(?:\.\d+)+$/.test(base)) return '';
  const hasDirSlash = s.includes('/');
  const hasKnownExt = HANDOFF_FILE_EXT_RE.test(base);
  if (!hasKnownExt) return '';
  if (!hasDirSlash && !/^(?:package\.json|tsconfig\.json|Cargo\.toml|pyproject\.toml|README\.md|AGENTS\.md|CLAUDE\.md|cli\.js)$/i.test(base)) {
    return '';
  }
  return s;
}

function extractSessionMentionedFiles(parsed, maxFiles = 12) {
  const limit = Math.max(1, Math.min(40, Number(maxFiles) || 12));
  const counts = new Map();
  const displayByKey = new Map();

  const recordCandidate = (raw, weight = 1) => {
    const norm = normalizeMentionedFilePathCandidate(raw);
    if (!norm) return;
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (!displayByKey.has(key)) displayByKey.set(key, norm);
    counts.set(key, (counts.get(key) || 0) + weight);
  };

  const scanFreeText = (txt, weight = 1) => {
    const src = String(txt || '');
    if (!src) return;
    for (const m of src.matchAll(/file:\/\/\/[^\s<>)"'`]+/gi)) {
      recordCandidate(m[0], weight + 1);
    }
    for (const m of src.matchAll(/`([^`\r\n]{3,240})`/g)) {
      recordCandidate(m[1], weight + 1);
    }
    for (const m of src.matchAll(/(?:[A-Za-z]:[\\/]|[A-Za-z0-9_.-]+[\\/])[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,8}/g)) {
      recordCandidate(m[0], weight);
    }
  };

  const turns = Array.isArray(parsed?.turns) ? parsed.turns : [];
  for (const turn of turns) {
    if (!turn || typeof turn !== 'object') continue;
    if (turn.userText) scanFreeText(turn.userText, 2);
    if (Array.isArray(turn.attachments)) {
      for (const att of turn.attachments) {
        if (att?.path) recordCandidate(att.path, 2);
      }
    }
    if (Array.isArray(turn.toolEvents)) {
      for (const ev of turn.toolEvents) {
        if (ev?.kind === 'call' && ev.args && typeof ev.args === 'object') {
          for (const k of ['Path', 'path', 'filePath', 'TargetFile', 'file', 'ScriptPath']) {
            if (typeof ev.args[k] === 'string') recordCandidate(ev.args[k], 3);
          }
          if (Array.isArray(ev.args.paths)) {
            for (const p of ev.args.paths) {
              if (typeof p === 'string') recordCandidate(p, 2);
            }
          }
        }
      }
    }
    if (Array.isArray(turn.assistantParts)) {
      for (const part of turn.assistantParts) {
        if (part?.markdown) scanFreeText(part.markdown, 1);
      }
    }
  }

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k]) => displayByKey.get(k));
}

async function buildBatchHandoffBrief(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const appDataDirs = resolveBatchAppDataDirs(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个会话' };
  }

  let batchMeta = createEmptyBatchMeta();
  let userTags = createEmptyUserTagsDoc();
  const hasExplicitState = Boolean(
    options.stateDir
    || options.storageDir
    || options.dataDir
    || options.homeDir
    || (options.env && (options.env.AG_METER_STATE_DIR || options.env.USERPROFILE || options.env.HOME))
  );
  if (hasExplicitState || !isTestOrSandboxMode(options)) {
    try {
      const stateDir = resolveBatchStateDir(options);
      batchMeta = loadBatchMetaSync(stateDir, fsImpl, options);
      userTags = loadUserTagsSync(stateDir, fsImpl, options);
    } catch (err) {
      if (err && err.code === 'SANDBOX_VIOLATION') throw err;
    }
  }

  const maxPromptChars = Math.max(80, Math.min(2000, Number(payload.maxPromptChars) || 360));
  const maxSummaryChars = Math.max(100, Math.min(3000, Number(payload.maxSummaryChars) || 480));
  const maxFilesPerSession = Math.max(1, Math.min(30, Number(payload.maxFilesPerSession) || 12));
  const generatedAt = payload.generatedAt || new Date().toISOString();

  const sessions = [];
  const skippedSessions = [];
  const globalFilesSeen = new Set();
  const allMentionedFiles = [];
  const workspaceSet = new Set();

  for (const sid of sessionIds) {
    const located = locateSessionBrainDir(sid, appDataDirs, fsImpl);
    const candidates = [
      path.join(located.sessionDir, '.system_generated', 'logs', 'transcript.jsonl'),
      path.join(located.sessionDir, 'transcript.jsonl')
    ];
    const transcriptPath = candidates.find((p) => fsImpl.existsSync(p)) || '';
    if (!transcriptPath) {
      if (payload.skipMissing === true) {
        skippedSessions.push({ sessionId: sid, reason: 'TRANSCRIPT_NOT_FOUND' });
        continue;
      }
      return {
        ok: false,
        code: 'TRANSCRIPT_NOT_FOUND',
        error: `未找到会话 ${sid} 的 transcript.jsonl`,
        sessionId: sid
      };
    }

    const parsed = await parseTranscriptForExportAsync(transcriptPath, options);
    const metaRec = batchMeta.sessions[sid] || {};
    const wsRec = batchMeta.workspaceMap[sid] || {};
    const diskWs = located.exists ? readSessionDiskWorkspaceMetaSync(located.sessionDir, fsImpl) : null;
    const rawProject = wsRec.workspaceRoot
      || wsRec.projectUri
      || metaRec.projectUri
      || diskWs?.data?.workspaceRoot
      || diskWs?.existingUri
      || '';
    const binding = normalizeProjectBinding(
      rawProject,
      wsRec.projectName || metaRec.projectName || diskWs?.data?.projectName || ''
    );
    const workspacePath = (binding.workspaceRoot || binding.projectUri || '').replace(/\\/g, '/');
    if (workspacePath) workspaceSet.add(workspacePath);

    const tags = normalizeUserTagList(
      userTags._fromDisk
        ? userTags.sessions[sid] || []
        : userTags.sessions[sid] || metaRec.tags || [],
      { preserveCase: true }
    );
    const status = metaRec.status || null;

    const turns = Array.isArray(parsed.turns) ? parsed.turns : [];
    const userTurns = turns.filter((t) => t && typeof t.userText === 'string' && t.userText.trim());
    const firstUserPrompt = userTurns.length > 0
      ? summarizeTextForHandoff(userTurns[0].userText, maxPromptChars)
      : '';
    const latestUserRaw = userTurns.length > 1
      ? userTurns[userTurns.length - 1].userText
      : '';
    const latestUserPrompt = latestUserRaw
      ? summarizeTextForHandoff(latestUserRaw, maxPromptChars)
      : firstUserPrompt;

    let latestAssistantSummary = '';
    for (let idx = turns.length - 1; idx >= 0; idx -= 1) {
      const assistantParts = Array.isArray(turns[idx]?.assistantParts) ? turns[idx].assistantParts : [];
      const joined = assistantParts
        .map((p) => String(p?.markdown || '').trim())
        .filter(Boolean)
        .join('\n\n')
        .trim();
      if (joined) {
        latestAssistantSummary = summarizeTextForHandoff(joined, maxSummaryChars);
        break;
      }
    }

    const mentionedFiles = extractSessionMentionedFiles(parsed, maxFilesPerSession);
    for (const fp of mentionedFiles) {
      const dedupeKey = process.platform === 'win32' ? fp.toLowerCase() : fp;
      if (!globalFilesSeen.has(dedupeKey)) {
        globalFilesSeen.add(dedupeKey);
        allMentionedFiles.push(fp);
      }
    }

    sessions.push({
      sessionId: sid,
      title: parsed.title || sid,
      projectName: binding.projectName || '',
      workspacePath,
      projectUri: binding.projectUri || '',
      tags,
      hashtags: tags.map(formatHashtag),
      status,
      totalTurns: parsed.totalTurns,
      totalSteps: parsed.totalSteps,
      firstUserPrompt,
      latestUserPrompt,
      hasDistinctLatestPrompt: Boolean(userTurns.length > 1 && latestUserPrompt && latestUserPrompt !== firstUserPrompt),
      latestAssistantSummary,
      mentionedFiles
    });
  }

  if (sessions.length === 0) {
    return { ok: false, code: 'NO_EXPORTABLE_SESSIONS', error: '选中的会话均无有效对话记录可生成交接简报' };
  }

  const mdLines = [];
  mdLines.push('# 跨窗口会话交接简报 (Session Handoff Brief)');
  mdLines.push('');
  mdLines.push('以下为前序相关会话的核心目标、最新进展结论与重点文件索引，请在此上下文基础上直接续接后续工作：');
  mdLines.push('');
  mdLines.push(`- 关联会话数: ${sessions.length}`);
  if (workspaceSet.size > 0) {
    mdLines.push(`- 涉及工作区: ${Array.from(workspaceSet).map((w) => `\`${w}\``).join(', ')}`);
  }
  if (allMentionedFiles.length > 0) {
    mdLines.push(`- 核心涉及文件 (${allMentionedFiles.length}): ${allMentionedFiles.slice(0, 15).map((f) => `\`${f}\``).join(', ')}`);
  }
  mdLines.push('');
  mdLines.push('---');

  sessions.forEach((item, index) => {
    mdLines.push('');
    mdLines.push(`## ${index + 1}. ${item.title} (\`${item.sessionId}\`)`);
    const metaItems = [];
    if (item.workspacePath) {
      metaItems.push(`工作区: \`${item.workspacePath}\``);
    } else if (item.projectName) {
      metaItems.push(`项目: \`${item.projectName}\``);
    }
    metaItems.push(`轮次: ${item.totalTurns}`);
    if (item.status) metaItems.push(`状态: \`${item.status}\``);
    if (item.hashtags.length > 0) metaItems.push(`标签: ${item.hashtags.join(' ')}`);
    mdLines.push(`- ${metaItems.join(' · ')}`);

    if (item.firstUserPrompt) {
      mdLines.push(`- **初始目标提问**: ${item.firstUserPrompt.replace(/\n+/g, ' ')}`);
    }
    if (item.hasDistinctLatestPrompt) {
      mdLines.push(`- **最新推进提问**: ${item.latestUserPrompt.replace(/\n+/g, ' ')}`);
    }
    if (item.latestAssistantSummary) {
      mdLines.push(`- **最近核心结论**: ${item.latestAssistantSummary.replace(/\n+/g, ' ')}`);
    }
    if (item.mentionedFiles.length > 0) {
      mdLines.push(`- **重点文件路径**: ${item.mentionedFiles.map((f) => `\`${f}\``).join(', ')}`);
    }
  });

  mdLines.push('');
  mdLines.push('---');
  mdLines.push('');
  mdLines.push('## 本窗口续接任务');
  mdLines.push('');
  mdLines.push('请结合上述交接背景，继续执行以下任务：');
  mdLines.push('');

  const markdown = `${mdLines.join('\n')}\n`;
  return {
    ok: true,
    action: 'handoff_brief',
    generatedAt,
    markdown,
    byteLength: Buffer.byteLength(markdown, 'utf8'),
    sessionCount: sessions.length,
    skippedSessions,
    allMentionedFiles,
    sessions
  };
}

function readSessionDiskWorkspaceMetaSync(sessionDir, fsImpl = fs) {
  for (const candidateName of WORKSPACE_META_CANDIDATES) {
    const filePath = path.join(sessionDir, candidateName);
    if (!fsImpl.existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const uri = parsed.projectUri
          || parsed.workspaceUri
          || (Array.isArray(parsed.workspaceUris) ? parsed.workspaceUris[0] : '')
          || parsed.workspaceRoot
          || '';
        return { fileName: candidateName, filePath, data: parsed, existingUri: String(uri || '') };
      }
    } catch { }
  }
  return null;
}

async function readSessionDiskWorkspaceMetaAsync(sessionDir, fsImpl = fs) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return readSessionDiskWorkspaceMetaSync(sessionDir, fsImpl);
  }
  const fsp = fsImpl.promises;
  for (const candidateName of WORKSPACE_META_CANDIDATES) {
    const filePath = path.join(sessionDir, candidateName);
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const uri = parsed.projectUri
          || parsed.workspaceUri
          || (Array.isArray(parsed.workspaceUris) ? parsed.workspaceUris[0] : '')
          || parsed.workspaceRoot
          || '';
        return { fileName: candidateName, filePath, data: parsed, existingUri: String(uri || '') };
      }
    } catch {}
  }
  return null;
}

function writeSessionWorkspaceBindingAtomicallySync(sessionDir, sessionId, targetBinding, prevProjectUri, nowIso, fsImpl = fs) {
  const existing = readSessionDiskWorkspaceMetaSync(sessionDir, fsImpl);
  const targetFileName = existing ? existing.fileName : 'workspace.json';
  const targetPath = path.join(sessionDir, targetFileName);
  const baseObj = existing ? { ...existing.data } : { schemaVersion: 1, sessionId };

  const updatedPayload = {
    ...baseObj,
    sessionId,
    projectUri: targetBinding.projectUri,
    workspaceUri: targetBinding.projectUri,
    workspaceUris: [targetBinding.projectUri],
    workspaces: [
      {
        workspaceFolderAbsoluteUri: targetBinding.projectUri,
        workspaceRoot: targetBinding.workspaceRoot,
        projectName: targetBinding.projectName
      }
    ],
    workspaceRoot: targetBinding.workspaceRoot,
    projectName: targetBinding.projectName,
    previousProjectUri: prevProjectUri || baseObj.projectUri || baseObj.workspaceUri || '',
    migratedAt: nowIso
  };

  const serialized = JSON.stringify(updatedPayload, null, 2) + '\n';
  const expectedBytes = Buffer.byteLength(serialized, 'utf8');
  const expectedSha256 = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');

  const tmpPath = path.join(
    sessionDir,
    `.${targetFileName}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );

  try {
    fsImpl.writeFileSync(tmpPath, serialized, 'utf8');
    const preVerify = computeFileSha256Sync(tmpPath, fsImpl);
    if (preVerify.size !== expectedBytes || preVerify.sha256 !== expectedSha256) {
      const err = new Error(`工作区元数据临时文件写前 SHA-256 校验失败: ${tmpPath}`);
      err.code = 'WORKSPACE_META_PRE_VERIFY_FAILED';
      throw err;
    }
    renameWithRetrySync(fsImpl, tmpPath, targetPath);
  } catch (err) {
    try { if (fsImpl.existsSync(tmpPath)) fsImpl.unlinkSync(tmpPath); } catch { }
    throw err;
  }

  const postVerify = computeFileSha256Sync(targetPath, fsImpl);
  if (postVerify.size !== expectedBytes || postVerify.sha256 !== expectedSha256) {
    const err = new Error(`工作区元数据写穿后 SHA-256 校验失败: ${targetPath}`);
    err.code = 'WORKSPACE_META_POST_VERIFY_FAILED';
    throw err;
  }

  return {
    relPath: targetFileName,
    filePath: targetPath,
    size: expectedBytes,
    sha256: expectedSha256
  };
}

function batchMigrateSessionsProject(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const appDataDirs = resolveBatchAppDataDirs(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个待迁移会话' };
  }

  const rawTarget = payload.targetProject || payload.toProject || payload.targetWorkspace || '';
  const targetBinding = normalizeProjectBinding(rawTarget, payload.targetProjectName || '');
  if (!targetBinding.projectUri) {
    return { ok: false, code: 'INVALID_TARGET_PROJECT', error: '目标项目路径或 Workspace URI 不能为空' };
  }

  const rawSource = payload.sourceProject || payload.fromProject || payload.sourceWorkspace || '';
  const sourceBinding = rawSource ? normalizeProjectBinding(rawSource) : null;

  const confirmCheck = verifyBatchConfirmation(payload, {
    action: 'migrate_project',
    sessionIds,
    targetProject: rawTarget
  });
  if (!confirmCheck.ok) return confirmCheck;

  const requireDiskSession = payload.allowMetadataOnly !== true;
  for (const sid of sessionIds) {
    const located = locateSessionBrainDir(sid, appDataDirs, fsImpl);
    if (requireDiskSession && !located.exists) {
      return {
        ok: false,
        code: 'SESSION_NOT_FOUND',
        error: `未找到待迁移会话的本地目录: ${sid}`,
        sessionId: sid
      };
    }
  }

  const nowIso = new Date().toISOString();
  const batchMeta = loadBatchMetaSync(stateDir, fsImpl, options);
  const userTags = loadUserTagsSync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const txId = generateTransactionId('migrate');

  const backup = createVerifiedTransactionBackupSync({
    txId,
    action: 'migrate_project',
    stateDir,
    appDataDirs,
    sessionIds,
    prevMetaSnapshot,
    includeDiskFiles: true,
    extraMeta: {
      sourceProjectUri: sourceBinding ? sourceBinding.projectUri : '',
      targetProjectUri: targetBinding.projectUri,
      targetWorkspaceRoot: targetBinding.workspaceRoot,
      targetProjectName: targetBinding.projectName
    }
  }, options);

  let verifiedFileCount = 0;
  const touchedEntries = [];
  const touchedSessionIdSet = new Set();
  const markTouched = (entry) => {
    if (!entry || touchedSessionIdSet.has(entry.sessionId)) return;
    touchedSessionIdSet.add(entry.sessionId);
    touchedEntries.push(entry);
  };
  try {
    for (let idx = 0; idx < backup.manifest.sessions.length; idx += 1) {
      const entry = backup.manifest.sessions[idx];
      const sid = entry.sessionId;
      const prevMetaRec = batchMeta.sessions[sid] || {};
      const prevWsRec = batchMeta.workspaceMap[sid] || {};
      const diskWs = entry.existedOnDisk ? readSessionDiskWorkspaceMetaSync(entry.originalDir, fsImpl) : null;
      const prevProjectUri = prevWsRec.projectUri
        || prevMetaRec.projectUri
        || diskWs?.existingUri
        || (sourceBinding ? sourceBinding.projectUri : '');

      if (typeof options.faultHook === 'function') {
        options.faultHook({
          phase: 'before_migrate_session',
          txId,
          sessionId: sid,
          index: idx,
          sessionDir: entry.originalDir
        });
      }

      if (entry.existedOnDisk) {
        markTouched(entry);
        const writtenMeta = writeSessionWorkspaceBindingAtomicallySync(
          entry.originalDir,
          sid,
          targetBinding,
          prevProjectUri,
          nowIso,
          fsImpl
        );

        if (typeof options.faultHook === 'function') {
          options.faultHook({
            phase: 'after_migrate_session_write',
            txId,
            sessionId: sid,
            index: idx,
            sessionDir: entry.originalDir,
            writtenMeta
          });
        }

        const expectedAfterFiles = entry.files
          .filter((f) => f.relPath !== writtenMeta.relPath)
          .concat([{
            relPath: writtenMeta.relPath,
            size: writtenMeta.size,
            sha256: writtenMeta.sha256
          }])
          .sort((a, b) => a.relPath.localeCompare(b.relPath));

        const sessionVerify = verifyDirectoryMatchesManifestSync(
          entry.originalDir,
          { exists: true, files: expectedAfterFiles, emptyDirs: entry.emptyDirs || [] },
          fsImpl
        );
        verifiedFileCount += sessionVerify.verifiedFileCount;
      }

      const rec = ensureSessionMetaRecord(batchMeta, sid);
      rec.previousProjectUri = prevProjectUri;
      rec.projectUri = targetBinding.projectUri;
      rec.projectName = targetBinding.projectName;
      rec.migratedAt = nowIso;
      rec.updatedAt = nowIso;

      batchMeta.workspaceMap[sid] = {
        sessionId: sid,
        projectUri: targetBinding.projectUri,
        workspaceRoot: targetBinding.workspaceRoot,
        projectName: targetBinding.projectName,
        previousProjectUri: prevProjectUri,
        updatedAt: nowIso
      };
    }

    if (typeof options.faultHook === 'function') {
      options.faultHook({ phase: 'before_commit_meta', txId });
    }

    updateBatchMetaLockedSync(stateDir, fsImpl, (diskMeta) => {
      for (const sid of sessionIds) {
        if (batchMeta.sessions[sid]) {
          diskMeta.sessions[sid] = batchMeta.sessions[sid];
        }
        if (batchMeta.workspaceMap[sid]) {
          diskMeta.workspaceMap[sid] = batchMeta.workspaceMap[sid];
        }
      }
      appendTransactionRecord(diskMeta, {
        txId,
        action: 'migrate_project',
        sessionIds,
        sessionCount: sessionIds.length,
        totalBytes: backup.totalBytes,
        backupDir: backup.backupDir,
        createdAt: nowIso,
        undoneAt: null,
        targetProjectUri: targetBinding.projectUri,
        targetProjectName: targetBinding.projectName,
        summary: `跨项目迁移 ${sessionIds.length} 个会话至 ${targetBinding.projectName}`
      });
    }, options.lockOptions, options);

    return {
      ok: true,
      txId,
      backupDir: backup.backupDir,
      manifestPath: backup.manifestPath,
      migratedIds: sessionIds,
      count: sessionIds.length,
      sourceProject: sourceBinding,
      targetProject: targetBinding,
      verifiedFileCount,
      totalBytes: backup.totalBytes
    };
  } catch (migrationErr) {
    let rollbackVerifiedFiles = 0;
    const rollbackErrors = [];
    const rolledBackSessionIds = [];
    for (const entry of touchedEntries) {
      try {
        if (typeof options.faultHook === 'function') {
          options.faultHook({
            phase: 'before_rollback_session',
            txId,
            sessionId: entry.sessionId,
            sessionDir: entry.originalDir
          });
        }
        const res = restoreSingleSessionDirAtomicallySync(entry, backup.backupDir, fsImpl, options);
        rollbackVerifiedFiles += res.verifiedFileCount;
        rolledBackSessionIds.push(entry.sessionId);
      } catch (entryRbErr) {
        rollbackErrors.push({
          sessionId: entry.sessionId,
          code: entryRbErr?.code || 'SESSION_ROLLBACK_FAILED',
          error: entryRbErr?.message || String(entryRbErr)
        });
      }
    }
    try {
      const cleanMeta = loadBatchMetaSync(stateDir, fsImpl, options);
      const cleanTags = loadUserTagsSync(stateDir, fsImpl, options);
      restoreMetadataSnapshotSync(stateDir, prevMetaSnapshot, cleanMeta, cleanTags, fsImpl, { ...options, skipTags: true });
    } catch (metaRbErr) {
      rollbackErrors.push({
        sessionId: null,
        code: metaRbErr?.code || 'META_ROLLBACK_FAILED',
        error: metaRbErr?.message || String(metaRbErr)
      });
    }
    try {
      const rollbackOk = rollbackErrors.length === 0;
      backup.manifest.rollbackReason = migrationErr.message;
      backup.manifest.rolledBackSessionIds = rolledBackSessionIds;
      if (rollbackOk) {
        backup.manifest.rolledBackAt = new Date().toISOString();
      } else {
        backup.manifest.rolledBackAt = null;
        backup.manifest.rescueRequired = true;
        backup.manifest.rollbackErrors = rollbackErrors;
      }
      const manifestWriteRes = safeWriteJsonSync(backup.manifestPath, backup.manifest, { fs: fsImpl });
      if (!manifestWriteRes || !manifestWriteRes.ok) {
        rollbackErrors.push({
          sessionId: null,
          code: manifestWriteRes?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
          error: manifestWriteRes?.error || 'manifest rollback write failed'
        });
      }
    } catch (manifestRbErr) {
      rollbackErrors.push({
        sessionId: null,
        code: manifestRbErr?.code || 'MANIFEST_ROLLBACK_UPDATE_FAILED',
        error: manifestRbErr?.message || String(manifestRbErr)
      });
    }
    if (rollbackErrors.length === 0) {
      removeTxWalSync(backup.backupDir, fsImpl);
    }

    const rollbackErrorMsg = rollbackErrors.length > 0
      ? rollbackErrors.map((e) => (e.sessionId ? `${e.sessionId}: ${e.error}` : e.error)).join('; ')
      : '';

    return {
      ok: false,
      code: migrationErr.code || 'MIGRATION_FAILED_ROLLED_BACK',
      error: migrationErr.message || '跨项目迁移校验未通过，已自动无损回滚',
      rolledBack: rollbackErrors.length === 0,
      rollbackVerifiedFiles,
      rolledBackSessionIds,
      touchedSessionIds: touchedEntries.map((e) => e.sessionId),
      ...(rollbackErrors.length > 0 ? { rollbackError: rollbackErrorMsg, rollbackErrors } : {}),
      txId,
      backupDir: backup.backupDir
    };
  }
}

async function batchMigrateSessionsProjectAsync(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return batchMigrateSessionsProject(payload, options);
  }
  const realpathCache = new Map();
  const stateDir = await resolveBatchStateDirAsync(options, realpathCache);
  const appDataDirs = await resolveBatchAppDataDirsAsync(options, realpathCache);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个待迁移会话' };
  }

  const rawTarget = payload.targetProject || payload.toProject || payload.targetWorkspace || '';
  const targetBinding = normalizeProjectBinding(rawTarget, payload.targetProjectName || '');
  if (!targetBinding.projectUri) {
    return { ok: false, code: 'INVALID_TARGET_PROJECT', error: '目标项目路径或 Workspace URI 不能为空' };
  }

  const rawSource = payload.sourceProject || payload.fromProject || payload.sourceWorkspace || '';
  const sourceBinding = rawSource ? normalizeProjectBinding(rawSource) : null;

  const confirmCheck = verifyBatchConfirmation(payload, {
    action: 'migrate_project',
    sessionIds,
    targetProject: rawTarget
  });
  if (!confirmCheck.ok) return confirmCheck;

  const requireDiskSession = payload.allowMetadataOnly !== true;
  for (const sid of sessionIds) {
    const located = await locateSessionBrainDirAsync(sid, appDataDirs, fsImpl);
    if (requireDiskSession && !located.exists) {
      return {
        ok: false,
        code: 'SESSION_NOT_FOUND',
        error: `未找到待迁移会话的本地目录: ${sid}`,
        sessionId: sid
      };
    }
  }

  const nowIso = new Date().toISOString();
  const batchMeta = await loadBatchMetaAsync(stateDir, fsImpl, options);
  const userTags = await loadUserTagsAsync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const txId = generateTransactionId('migrate');

  const backup = await createVerifiedTransactionBackupAsync(
    {
      txId,
      action: 'migrate_project',
      stateDir,
      appDataDirs,
      sessionIds,
      prevMetaSnapshot,
      includeDiskFiles: true,
      extraMeta: {
        sourceProjectUri: sourceBinding ? sourceBinding.projectUri : '',
        targetProjectUri: targetBinding.projectUri,
        targetWorkspaceRoot: targetBinding.workspaceRoot,
        targetProjectName: targetBinding.projectName
      }
    },
    options
  );

  let verifiedFileCount = 0;
  const touchedEntries = [];
  const touchedSessionIdSet = new Set();
  const markTouched = (entry) => {
    if (!entry || touchedSessionIdSet.has(entry.sessionId)) return;
    touchedSessionIdSet.add(entry.sessionId);
    touchedEntries.push(entry);
  };
  const migWalDoc = {
    schemaVersion: 1,
    txId,
    action: 'migrate_project',
    state: 'in_progress',
    phase: 'migrating',
    createdAt: nowIso,
    sessionIds: [...sessionIds],
    progressedSessionIds: [],
    backupDir: backup.backupDir
  };
  await writeTxWalAsync(backup.backupDir, migWalDoc, fsImpl);
  try {
    for (let idx = 0; idx < backup.manifest.sessions.length; idx += 1) {
      const entry = backup.manifest.sessions[idx];
      const sid = entry.sessionId;
      const prevMetaRec = batchMeta.sessions[sid] || {};
      const prevWsRec = batchMeta.workspaceMap[sid] || {};
      const diskWs = entry.existedOnDisk
        ? await readSessionDiskWorkspaceMetaAsync(entry.originalDir, fsImpl)
        : null;
      const prevProjectUri = prevWsRec.projectUri
        || prevMetaRec.projectUri
        || diskWs?.existingUri
        || (sourceBinding ? sourceBinding.projectUri : '');

      if (typeof options.faultHook === 'function') {
        await options.faultHook({
          phase: 'before_migrate_session',
          txId,
          sessionId: sid,
          index: idx,
          sessionDir: entry.originalDir
        });
      }

      if (entry.existedOnDisk) {
        markTouched(entry);
        migWalDoc.progressedSessionIds.push(sid);
        await writeTxWalAsync(backup.backupDir, migWalDoc, fsImpl);
        const writtenMeta = writeSessionWorkspaceBindingAtomicallySync(
          entry.originalDir,
          sid,
          targetBinding,
          prevProjectUri,
          nowIso,
          fsImpl
        );

        if (typeof options.faultHook === 'function') {
          await options.faultHook({
            phase: 'after_migrate_session_write',
            txId,
            sessionId: sid,
            index: idx,
            sessionDir: entry.originalDir,
            writtenMeta
          });
        }

        const expectedAfterFiles = entry.files
          .filter((f) => f.relPath !== writtenMeta.relPath)
          .concat([{
            relPath: writtenMeta.relPath,
            size: writtenMeta.size,
            sha256: writtenMeta.sha256
          }])
          .sort((a, b) => a.relPath.localeCompare(b.relPath));

        const sessionVerify = await verifyDirectoryMatchesManifestAsync(
          entry.originalDir,
          { exists: true, files: expectedAfterFiles, emptyDirs: entry.emptyDirs || [] },
          fsImpl
        );
        verifiedFileCount += sessionVerify.verifiedFileCount;
      }

      const rec = ensureSessionMetaRecord(batchMeta, sid);
      rec.previousProjectUri = prevProjectUri;
      rec.projectUri = targetBinding.projectUri;
      rec.projectName = targetBinding.projectName;
      rec.migratedAt = nowIso;
      rec.updatedAt = nowIso;

      batchMeta.workspaceMap[sid] = {
        sessionId: sid,
        projectUri: targetBinding.projectUri,
        workspaceRoot: targetBinding.workspaceRoot,
        projectName: targetBinding.projectName,
        previousProjectUri: prevProjectUri,
        updatedAt: nowIso
      };
    }

    if (typeof options.faultHook === 'function') {
      await options.faultHook({ phase: 'before_commit_meta', txId });
    }

    await updateBatchMetaLockedAsync(
      stateDir,
      fsImpl,
      (diskMeta) => {
        for (const sid of sessionIds) {
          if (batchMeta.sessions[sid]) {
            diskMeta.sessions[sid] = batchMeta.sessions[sid];
          }
          if (batchMeta.workspaceMap[sid]) {
            diskMeta.workspaceMap[sid] = batchMeta.workspaceMap[sid];
          }
        }
        appendTransactionRecord(diskMeta, {
          txId,
          action: 'migrate_project',
          sessionIds,
          sessionCount: sessionIds.length,
          totalBytes: backup.totalBytes,
          backupDir: backup.backupDir,
          createdAt: nowIso,
          undoneAt: null,
          targetProjectUri: targetBinding.projectUri,
          targetProjectName: targetBinding.projectName,
          summary: `跨项目迁移 ${sessionIds.length} 个会话至 ${targetBinding.projectName}`
        });
      },
      options.lockOptions,
      options
    );
    await removeTxWalAsync(backup.backupDir, fsImpl);

    return {
      ok: true,
      txId,
      backupDir: backup.backupDir,
      manifestPath: backup.manifestPath,
      migratedIds: sessionIds,
      count: sessionIds.length,
      sourceProject: sourceBinding,
      targetProject: targetBinding,
      verifiedFileCount,
      totalBytes: backup.totalBytes
    };
  } catch (migrationErr) {
    const compRes = await finalizeCommitFailureCompensationAsync({
      txId,
      action: 'migrate_project',
      stateDir,
      sessionIds,
      targetEntries: touchedEntries,
      backup,
      nowIso,
      commitErr: migrationErr,
      defaultErrorCode: 'MIGRATION_FAILED_ROLLED_BACK',
      rescueSummary: `跨项目迁移失败待撤销恢复 (${touchedEntries.length || sessionIds.length} 个会话)`,
      preserveConflicts: false,
      rollbackExtraFn: async (rollbackErrors) => {
        try {
          const cleanMeta = await loadBatchMetaAsync(stateDir, fsImpl, options);
          const cleanTags = await loadUserTagsAsync(stateDir, fsImpl, options);
          await restoreMetadataSnapshotAsync(stateDir, prevMetaSnapshot, cleanMeta, cleanTags, fsImpl, {
            ...options,
            skipTags: true
          });
        } catch (metaRbErr) {
          rollbackErrors.push({
            sessionId: null,
            code: metaRbErr?.code || 'META_ROLLBACK_FAILED',
            error: metaRbErr?.message || String(metaRbErr)
          });
        }
      },
      fsImpl,
      options
    });
    return {
      ...compRes,
      touchedSessionIds: touchedEntries.map((e) => e.sessionId)
    };
  }
}

function resolveBatchBookmarksStorePath(options = {}, batchStateDir = '') {
  if (options?.syncBookmarksStore === false) return null;
  if (typeof options?.bookmarksFilePath === 'string' && options.bookmarksFilePath.trim()) {
    const resolved = path.resolve(options.bookmarksFilePath.trim());
    assertSafeBatchDirectory(path.dirname(resolved), 'bookmarksStoreDir', options);
    return resolved;
  }
  if (typeof options?.bookmarksStateDir === 'string' && options.bookmarksStateDir.trim()) {
    const safeDir = assertSafeBatchDirectory(options.bookmarksStateDir.trim(), 'bookmarksStoreDir', options);
    return path.join(safeDir, BOOKMARKS_FILENAME);
  }
  if (isTestOrSandboxMode(options)) {
    const safeDir = assertSafeBatchDirectory(batchStateDir || resolveBatchStateDir(options), 'bookmarksStoreDir', options);
    return path.join(safeDir, BOOKMARKS_FILENAME);
  }
  const prodPath = resolveBookmarksFilePath(options);
  assertSafeBatchDirectory(path.dirname(prodPath), 'bookmarksStoreDir', options);
  return prodPath;
}

function resolveBatchDecorationsStorePath(options = {}, batchStateDir = '') {
  if (options?.syncDecorationsStore === false) return null;
  if (typeof options?.decorationsFilePath === 'string' && options.decorationsFilePath.trim()) {
    const resolved = path.resolve(options.decorationsFilePath.trim());
    assertSafeBatchDirectory(path.dirname(resolved), 'decorationsStoreDir', options);
    return resolved;
  }
  if (typeof options?.decorationsStateDir === 'string' && options.decorationsStateDir.trim()) {
    const safeDir = assertSafeBatchDirectory(options.decorationsStateDir.trim(), 'decorationsStoreDir', options);
    return path.join(safeDir, SIDEBAR_DECORATIONS_FILENAME);
  }
  if (isTestOrSandboxMode(options)) {
    const safeDir = assertSafeBatchDirectory(batchStateDir || resolveBatchStateDir(options), 'decorationsStoreDir', options);
    return path.join(safeDir, SIDEBAR_DECORATIONS_FILENAME);
  }
  const prodPath = resolveDecorationsFilePath(options);
  assertSafeBatchDirectory(path.dirname(prodPath), 'decorationsStoreDir', options);
  return prodPath;
}

async function existingBatchStorePath(options, stateDir, kind, realpathCache) {
  const bookmarks = kind === 'bookmarks';
  if ((bookmarks ? options.syncBookmarksStore : options.syncDecorationsStore) === false) return null;
  const filePath = bookmarks ? options.bookmarksFilePath : options.decorationsFilePath;
  const storeDir = bookmarks ? options.bookmarksStateDir : options.decorationsStateDir;
  const filename = bookmarks ? BOOKMARKS_FILENAME : SIDEBAR_DECORATIONS_FILENAME;
  const candidate = typeof filePath === 'string' && filePath.trim()
    ? path.resolve(filePath.trim())
    : typeof storeDir === 'string' && storeDir.trim()
      ? path.resolve(storeDir.trim(), filename)
      : isTestOrSandboxMode(options)
        ? path.join(stateDir, filename)
        : bookmarks ? resolveBookmarksFilePath(options) : resolveDecorationsFilePath(options);
  await assertSafeBatchDirectoryAsync(path.dirname(candidate), kind + 'StoreDir', options, realpathCache);
  try {
    await (options.fs || fs).promises.lstat(candidate);
    return candidate;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function captureSessionStores(prevMetaSnapshot, sessionIds, bookmarksStorePath, decorationsStorePath, fsImpl) {
  const auxiliaryStoreErrors = [];
  if (bookmarksStorePath) {
    try {
      const bmRead = readSessionBookmarksStoreSync({ filePath: bookmarksStorePath, fs: fsImpl });
      const idSet = new Set(sessionIds.map((id) => normalizeBookmarkCascadeId(id)).filter(Boolean));
      const bookmarksBySession = {};
      for (const bm of bmRead.store.bookmarks) {
        if (!idSet.has(bm.cascadeId)) continue;
        if (!bookmarksBySession[bm.cascadeId]) bookmarksBySession[bm.cascadeId] = [];
        bookmarksBySession[bm.cascadeId].push({ ...bm });
      }
      if (Object.keys(bookmarksBySession).length > 0) {
        prevMetaSnapshot.bookmarksBySession = bookmarksBySession;
        prevMetaSnapshot.bookmarksStorePath = bookmarksStorePath;
      }
    } catch (err) {
      auxiliaryStoreErrors.push({
        store: 'bookmarks',
        phase: 'capture',
        code: err?.code || 'BOOKMARKS_CAPTURE_FAILED',
        error: err?.message || String(err)
      });
    }
  }
  if (decorationsStorePath) {
    try {
      const decRead = readSidebarDecorationsStoreSync({ filePath: decorationsStorePath, fs: fsImpl });
      const idSet = new Set(sessionIds.map((id) => normalizeDecorationCascadeId(id)).filter(Boolean));
      const decorationsBySession = {};
      if (decRead.readOk && decRead.store?.scopes) {
        for (const [scopeKey, bucket] of Object.entries(decRead.store.scopes)) {
          if (!bucket || !bucket.entries) continue;
          for (const [cid, entry] of Object.entries(bucket.entries)) {
            if (!idSet.has(cid)) continue;
            if (!decorationsBySession[cid]) decorationsBySession[cid] = [];
            decorationsBySession[cid].push({ scopeKey, entry: JSON.parse(JSON.stringify(entry)) });
          }
        }
      }
      if (Object.keys(decorationsBySession).length > 0) {
        prevMetaSnapshot.decorationsBySession = decorationsBySession;
        prevMetaSnapshot.decorationsStorePath = decorationsStorePath;
      }
    } catch (err) {
      auxiliaryStoreErrors.push({
        store: 'decorations',
        phase: 'capture',
        code: err?.code || 'DECORATIONS_CAPTURE_FAILED',
        error: err?.message || String(err)
      });
    }
  }
  return auxiliaryStoreErrors;
}

function clearSessionStores(prevMetaSnapshot, deletedIds, bookmarksStorePath, decorationsStorePath, fsImpl, priorErrors = []) {
  const auxiliaryStoreErrors = Array.isArray(priorErrors) ? [...priorErrors] : [];
  let removedBookmarkCount = 0;
  let bookmarksAfterDelete = null;
  if (bookmarksStorePath && prevMetaSnapshot.bookmarksBySession) {
    try {
      const bmClear = dispatchSessionBookmarksAction(
        { action: 'clearSession', sessionIds: deletedIds },
        { filePath: bookmarksStorePath, fs: fsImpl }
      );
      if (bmClear && bmClear.ok) {
        removedBookmarkCount = Number(bmClear.removedCount) || 0;
        bookmarksAfterDelete = Array.isArray(bmClear.bookmarks) ? bmClear.bookmarks : null;
      } else if (bmClear && bmClear.ok === false) {
        auxiliaryStoreErrors.push({
          store: 'bookmarks',
          phase: 'clear',
          code: bmClear.code || 'BOOKMARKS_CLEAR_FAILED',
          error: bmClear.error || 'bookmarks clear failed'
        });
      }
    } catch (err) {
      auxiliaryStoreErrors.push({
        store: 'bookmarks',
        phase: 'clear',
        code: err?.code || 'BOOKMARKS_CLEAR_FAILED',
        error: err?.message || String(err)
      });
    }
  }

  let removedDecorationCount = 0;
  if (
    decorationsStorePath
    && Array.isArray(deletedIds)
    && deletedIds.length > 0
    && (prevMetaSnapshot.decorationsBySession || (typeof fsImpl.existsSync === 'function' && fsImpl.existsSync(decorationsStorePath)))
  ) {
    try {
      const decClear = dispatchSidebarDecorationsAction(
        { action: 'clearSession', sessionIds: deletedIds, removeFileWhenEmpty: true },
        { filePath: decorationsStorePath, fs: fsImpl }
      );
      if (decClear && decClear.ok) {
        removedDecorationCount = Number(decClear.removedCount) || 0;
      } else if (decClear && decClear.ok === false) {
        auxiliaryStoreErrors.push({
          store: 'decorations',
          phase: 'clear',
          code: decClear.code || 'DECORATIONS_CLEAR_FAILED',
          error: decClear.error || 'decorations clear failed'
        });
      }
    } catch (err) {
      auxiliaryStoreErrors.push({
        store: 'decorations',
        phase: 'clear',
        code: err?.code || 'DECORATIONS_CLEAR_FAILED',
        error: err?.message || String(err)
      });
    }
  }

  return {
    removedBookmarkCount,
    ...(removedDecorationCount > 0 ? { removedDecorationCount } : {}),
    ...(bookmarksAfterDelete ? { bookmarks: bookmarksAfterDelete } : {}),
    ...(auxiliaryStoreErrors.length > 0 ? { auxiliaryStoreErrors, partialAuxiliaryFailure: true } : {})
  };
}

function restoreSessionStores(manifest, scopedSessionIdSet, stateDir, options, fsImpl) {
  const auxiliaryStoreErrors = [];
  let restoredBookmarks = null;
  let restoredBookmarkCount = 0;
  if (
    manifest.prevMetaSnapshot
    && manifest.prevMetaSnapshot.bookmarksBySession
    && typeof manifest.prevMetaSnapshot.bookmarksBySession === 'object'
  ) {
    const allowedRestoreCids = scopedSessionIdSet
      ? new Set(Array.from(scopedSessionIdSet).map((id) => normalizeBookmarkCascadeId(id)).filter(Boolean))
      : null;
    const flatToRestore = [];
    for (const [sessCid, list] of Object.entries(manifest.prevMetaSnapshot.bookmarksBySession)) {
      if (allowedRestoreCids && !allowedRestoreCids.has(normalizeBookmarkCascadeId(sessCid))) continue;
      if (Array.isArray(list)) {
        for (const item of list) flatToRestore.push(item);
      }
    }
    if (flatToRestore.length > 0) {
      const expectedBmPath = resolveBatchBookmarksStorePath(options, stateDir);
      let targetBmPath = null;
      if (typeof manifest.prevMetaSnapshot.bookmarksStorePath === 'string' && manifest.prevMetaSnapshot.bookmarksStorePath.trim()) {
        try {
          const cand = path.resolve(manifest.prevMetaSnapshot.bookmarksStorePath.trim());
          assertSafeBatchDirectory(path.dirname(cand), 'bookmarksStoreDir', options);
          if (path.basename(cand) === BOOKMARKS_FILENAME) {
            targetBmPath = cand;
          }
        } catch (err) {
          auxiliaryStoreErrors.push({
            store: 'bookmarks',
            phase: 'resolve_restore_path',
            code: err?.code || 'BOOKMARKS_PATH_REJECTED',
            error: err?.message || String(err)
          });
          targetBmPath = null;
        }
      }
      if (!targetBmPath) {
        targetBmPath = expectedBmPath;
      }
      if (targetBmPath && path.basename(targetBmPath) === BOOKMARKS_FILENAME) {
        try {
          const bmRestore = dispatchSessionBookmarksAction(
            { action: 'restoreBookmarks', bookmarks: flatToRestore },
            { filePath: targetBmPath, fs: fsImpl }
          );
          if (bmRestore && bmRestore.ok) {
            restoredBookmarkCount = Number(bmRestore.restoredCount) || flatToRestore.length;
            restoredBookmarks = Array.isArray(bmRestore.bookmarks) ? bmRestore.bookmarks : null;
          } else if (bmRestore && bmRestore.ok === false) {
            auxiliaryStoreErrors.push({
              store: 'bookmarks',
              phase: 'restore',
              code: bmRestore.code || 'BOOKMARKS_RESTORE_FAILED',
              error: bmRestore.error || 'bookmarks restore failed'
            });
          }
        } catch (err) {
          auxiliaryStoreErrors.push({
            store: 'bookmarks',
            phase: 'restore',
            code: err?.code || 'BOOKMARKS_RESTORE_FAILED',
            error: err?.message || String(err)
          });
        }
      }
    }
  }

  let restoredDecorationCount = 0;
  if (
    manifest.prevMetaSnapshot
    && manifest.prevMetaSnapshot.decorationsBySession
    && typeof manifest.prevMetaSnapshot.decorationsBySession === 'object'
  ) {
    const allowedRestoreDecCids = scopedSessionIdSet
      ? new Set(Array.from(scopedSessionIdSet).map((id) => normalizeDecorationCascadeId(id)).filter(Boolean))
      : null;
    const flatDecToRestore = [];
    for (const [sessCid, list] of Object.entries(manifest.prevMetaSnapshot.decorationsBySession)) {
      if (allowedRestoreDecCids && !allowedRestoreDecCids.has(normalizeDecorationCascadeId(sessCid))) continue;
      if (Array.isArray(list)) {
        for (const item of list) flatDecToRestore.push(item);
      }
    }
    if (flatDecToRestore.length > 0) {
      const expectedDecPath = resolveBatchDecorationsStorePath(options, stateDir);
      let targetDecPath = null;
      if (typeof manifest.prevMetaSnapshot.decorationsStorePath === 'string' && manifest.prevMetaSnapshot.decorationsStorePath.trim()) {
        try {
          const cand = path.resolve(manifest.prevMetaSnapshot.decorationsStorePath.trim());
          assertSafeBatchDirectory(path.dirname(cand), 'decorationsStoreDir', options);
          if (path.basename(cand) === SIDEBAR_DECORATIONS_FILENAME) {
            targetDecPath = cand;
          }
        } catch (err) {
          auxiliaryStoreErrors.push({
            store: 'decorations',
            phase: 'resolve_restore_path',
            code: err?.code || 'DECORATIONS_PATH_REJECTED',
            error: err?.message || String(err)
          });
          targetDecPath = null;
        }
      }
      if (!targetDecPath) targetDecPath = expectedDecPath;
      if (targetDecPath && path.basename(targetDecPath) === SIDEBAR_DECORATIONS_FILENAME) {
        try {
          const decRestore = dispatchSidebarDecorationsAction(
            { action: 'restoreEntries', entries: flatDecToRestore },
            { filePath: targetDecPath, fs: fsImpl }
          );
          if (decRestore && decRestore.ok) {
            restoredDecorationCount = Number.isFinite(Number(decRestore.restoredCount))
              ? Number(decRestore.restoredCount)
              : 0;
          } else if (decRestore && decRestore.ok === false) {
            auxiliaryStoreErrors.push({
              store: 'decorations',
              phase: 'restore',
              code: decRestore.code || 'DECORATIONS_RESTORE_FAILED',
              error: decRestore.error || 'decorations restore failed'
            });
          }
        } catch (err) {
          auxiliaryStoreErrors.push({
            store: 'decorations',
            phase: 'restore',
            code: err?.code || 'DECORATIONS_RESTORE_FAILED',
            error: err?.message || String(err)
          });
        }
      }
    }
  }

  return {
    ...(restoredBookmarks ? { restoredBookmarks, restoredBookmarkCount } : {}),
    ...(restoredDecorationCount > 0 ? { restoredDecorationCount } : {}),
    ...(auxiliaryStoreErrors.length > 0 ? { auxiliaryStoreErrors, partialAuxiliaryFailure: true } : {})
  };
}

function batchDeleteSessionsWithBackup(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const appDataDirs = resolveBatchAppDataDirs(options);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个待删除会话' };
  }

  const confirmCheck = verifyBatchConfirmation(payload, {
    action: 'delete',
    sessionIds
  });
  if (!confirmCheck.ok) return confirmCheck;

  for (const sid of sessionIds) {
    const located = locateSessionBrainDir(sid, appDataDirs, fsImpl);
    if (!located.exists && payload.allowMissing !== true) {
      return {
        ok: false,
        code: 'SESSION_NOT_FOUND',
        error: `待删除会话目录不存在: ${sid}`,
        sessionId: sid
      };
    }
  }

  const nowIso = new Date().toISOString();
  const batchMeta = loadBatchMetaSync(stateDir, fsImpl, options);
  const userTags = loadUserTagsSync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const bookmarksStorePath = resolveBatchBookmarksStorePath(options, stateDir);
  const decorationsStorePath = resolveBatchDecorationsStorePath(options, stateDir);
  const captureAuxErrors = captureSessionStores(prevMetaSnapshot, sessionIds, bookmarksStorePath, decorationsStorePath, fsImpl);
  const txId = generateTransactionId('delete');

  const backup = createVerifiedTransactionBackupSync({
    txId,
    action: 'delete',
    stateDir,
    appDataDirs,
    sessionIds,
    prevMetaSnapshot,
    includeDiskFiles: true
  }, options);

  const integrity = verifyBackupIntegrity(txId, options);
  if (!integrity.ok) {
    return {
      ok: false,
      code: 'BACKUP_VERIFY_FAILED_ABORT_DELETE',
      error: `备份校验未通过，已中止删除以保护源数据: ${integrity.error}`,
      txId
    };
  }

  const deleteRes = deleteBackedUpSessionsAtomicallySync(
    {
      txId,
      action: 'delete',
      stateDir,
      sessionIds,
      backup,
      nowIso,
      rmForce: false,
      validateParent: true,
      rescueSummary: `批量删除中途失败待撤销恢复 (${sessionIds.length} 个会话)`
    },
    options
  );
  if (!deleteRes.ok) {
    return deleteRes;
  }

  const deletedIds = backup.manifest.sessions.map((entry) => entry.sessionId);
  for (const sid of deletedIds) {
    delete userTags.sessions[sid];
  }

  if (typeof options.faultHook === 'function') {
    options.faultHook({ phase: 'before_commit_meta', txId, action: 'delete' });
  }

  saveUserTagsSync(stateDir, userTags, fsImpl, { ...options, touchedSessionIds: deletedIds });
  updateBatchMetaLockedSync(stateDir, fsImpl, (diskMeta) => {
    for (const sid of deletedIds) {
      delete diskMeta.sessions[sid];
      delete diskMeta.workspaceMap[sid];
    }
    appendTransactionRecord(diskMeta, {
      txId,
      action: 'delete',
      sessionIds: deletedIds,
      sessionCount: deletedIds.length,
      totalBytes: backup.totalBytes,
      totalFiles: backup.totalFiles,
      backupDir: backup.backupDir,
      createdAt: nowIso,
      undoneAt: null,
      summary: `安全备份并移除 ${deletedIds.length} 个会话`
    });
  }, options.lockOptions, options);
  removeTxWalSync(backup.backupDir, fsImpl);

  return {
    ok: true,
    txId,
    backupDir: backup.backupDir,
    manifestPath: backup.manifestPath,
    deletedIds,
    count: deletedIds.length,
    totalFiles: backup.totalFiles,
    totalBytes: backup.totalBytes,
    ...clearSessionStores(prevMetaSnapshot, deletedIds, bookmarksStorePath, decorationsStorePath, fsImpl, captureAuxErrors)
  };
}

async function batchDeleteSessionsWithBackupAsync(payload = {}, options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return batchDeleteSessionsWithBackup(payload, options);
  }
  const realpathCache = new Map();
  const stateDir = await resolveBatchStateDirAsync(options, realpathCache);
  const appDataDirs = await resolveBatchAppDataDirsAsync(options, realpathCache);
  const sessionIds = normalizeSessionIdList(payload.sessionIds || payload.conversationIds || []);
  if (sessionIds.length === 0) {
    return { ok: false, code: 'EMPTY_SESSION_IDS', error: '请至少选择 1 个待删除会话' };
  }

  const confirmCheck = verifyBatchConfirmation(payload, {
    action: 'delete',
    sessionIds
  });
  if (!confirmCheck.ok) return confirmCheck;

  for (const sid of sessionIds) {
    const located = await locateSessionBrainDirAsync(sid, appDataDirs, fsImpl);
    if (!located.exists && payload.allowMissing !== true) {
      return {
        ok: false,
        code: 'SESSION_NOT_FOUND',
        error: `待删除会话目录不存在: ${sid}`,
        sessionId: sid
      };
    }
  }

  const nowIso = new Date().toISOString();
  const batchMeta = await loadBatchMetaAsync(stateDir, fsImpl, options);
  const userTags = await loadUserTagsAsync(stateDir, fsImpl, options);
  const prevMetaSnapshot = capturePrevMetadataSnapshot(sessionIds, batchMeta, userTags);
  const bookmarksStorePath = await existingBatchStorePath(options, stateDir, 'bookmarks', realpathCache);
  const decorationsStorePath = await existingBatchStorePath(options, stateDir, 'decorations', realpathCache);
  const captureAuxErrors = captureSessionStores(prevMetaSnapshot, sessionIds, bookmarksStorePath, decorationsStorePath, fsImpl);
  const txId = generateTransactionId('delete');

  const backup = await createVerifiedTransactionBackupAsync(
    {
      txId,
      action: 'delete',
      stateDir,
      appDataDirs,
      sessionIds,
      prevMetaSnapshot,
      includeDiskFiles: true,
      deferPostWriteVerify: true
    },
    options
  );

  const integrity = await verifyBackupIntegrityAsync(txId, options);
  if (!integrity.ok) {
    return {
      ok: false,
      code: 'BACKUP_VERIFY_FAILED_ABORT_DELETE',
      error: `备份校验未通过，已中止删除以保护源数据: ${integrity.error}`,
      txId
    };
  }

  const deleteRes = await deleteBackedUpSessionsAtomicallyAsync(
    {
      txId,
      action: 'delete',
      stateDir,
      sessionIds,
      backup,
      nowIso,
      rmForce: false,
      validateParent: true,
      rescueSummary: `批量删除中途失败待撤销恢复 (${sessionIds.length} 个会话)`
    },
    options
  );
  if (!deleteRes.ok) {
    return deleteRes;
  }

  const deletedIds = backup.manifest.sessions.map((entry) => entry.sessionId);
  for (const sid of deletedIds) {
    delete userTags.sessions[sid];
  }

  let tagsCommitted = false;
  try {
    if (typeof options.faultHook === 'function') {
      await options.faultHook({ phase: 'before_commit_meta', txId, action: 'delete' });
    }

    await saveUserTagsAsync(stateDir, userTags, fsImpl, {
      ...options,
      touchedSessionIds: deletedIds
    });
    tagsCommitted = true;
    await updateBatchMetaLockedAsync(
      stateDir,
      fsImpl,
      (diskMeta) => {
        for (const sid of deletedIds) {
          delete diskMeta.sessions[sid];
          delete diskMeta.workspaceMap[sid];
        }
        appendTransactionRecord(diskMeta, {
          txId,
          action: 'delete',
          sessionIds: deletedIds,
          sessionCount: deletedIds.length,
          totalBytes: backup.totalBytes,
          totalFiles: backup.totalFiles,
          backupDir: backup.backupDir,
          createdAt: nowIso,
          undoneAt: null,
          summary: `安全备份并移除 ${deletedIds.length} 个会话`
        });
      },
      options.lockOptions,
      options
    );
    await removeTxWalAsync(backup.backupDir, fsImpl);
  } catch (commitErr) {
    return await finalizeCommitFailureCompensationAsync({
      txId,
      action: 'delete',
      stateDir,
      sessionIds: deletedIds,
      targetEntries: backup.manifest.sessions,
      backup,
      nowIso,
      commitErr,
      defaultErrorCode: 'DELETE_META_COMMIT_FAILED',
      rescueSummary: `批量删除元数据提交失败待撤销恢复 (${deletedIds.length} 个会话)`,
      preserveConflicts: true,
      rollbackExtraFn: async (rollbackErrors) => {
        if (tagsCommitted) {
          try {
            const rollbackTagsDoc = createEmptyUserTagsDoc();
            for (const [sid, rec] of Object.entries(prevMetaSnapshot.tagEntries || {})) {
              if (rec && rec.existed && Array.isArray(rec.value) && rec.value.length > 0) {
                rollbackTagsDoc.sessions[sid] = [...rec.value];
              }
            }
            await saveUserTagsAsync(stateDir, rollbackTagsDoc, fsImpl, {
              ...options,
              touchedSessionIds: deletedIds
            });
          } catch (tagsRbErr) {
            rollbackErrors.push({
              sessionId: null,
              code: tagsRbErr?.code || 'TAGS_ROLLBACK_FAILED',
              error: tagsRbErr?.message || String(tagsRbErr)
            });
          }
        }
      },
      fsImpl,
      options
    });
  }

  return {
    ok: true,
    txId,
    backupDir: backup.backupDir,
    manifestPath: backup.manifestPath,
    deletedIds,
    count: deletedIds.length,
    totalFiles: backup.totalFiles,
    totalBytes: backup.totalBytes,
    ...clearSessionStores(prevMetaSnapshot, deletedIds, bookmarksStorePath, decorationsStorePath, fsImpl, captureAuxErrors)
  };
}

function findOrphanQuarantineDirsForSessionSync(entry, fsImpl = fs) {
  if (!entry || !entry.originalDir || !entry.sessionId) return [];
  const parentDir = path.dirname(entry.originalDir);
  if (!fsImpl.existsSync(parentDir)) return [];
  try {
    const entries = fsImpl.readdirSync(parentDir, { withFileTypes: true });
    const qPrefix = `.delete-quarantine-${entry.sessionId}-`;
    const sPrefix = `.prev-${entry.sessionId}-`;
    return entries
      .map((ent) => (typeof ent === 'string' ? ent : ent.name))
      .filter((name) => name.startsWith(qPrefix) || name.startsWith(sPrefix))
      .map((name) => path.join(parentDir, name));
  } catch {
    return [];
  }
}

async function findOrphanQuarantineDirsForSessionAsync(entry, fsImpl = fs) {
  if (!hasAsyncFsPromises(fsImpl)) {
    return findOrphanQuarantineDirsForSessionSync(entry, fsImpl);
  }
  if (!entry || !entry.originalDir || !entry.sessionId) return [];
  const parentDir = path.dirname(entry.originalDir);
  try {
    const entries = await fsImpl.promises.readdir(parentDir, { withFileTypes: true });
    const qPrefix = `.delete-quarantine-${entry.sessionId}-`;
    const sPrefix = `.prev-${entry.sessionId}-`;
    return entries
      .map((ent) => (typeof ent === 'string' ? ent : ent.name))
      .filter((name) => name.startsWith(qPrefix) || name.startsWith(sPrefix))
      .map((name) => path.join(parentDir, name));
  } catch {
    return [];
  }
}

function discoverRecoverableWalTransactionsSync(stateDir, existingTxList, fsImpl = fs) {
  const backupsRoot = getBackupsRootDir(stateDir);
  if (!fsImpl.existsSync(backupsRoot)) return [];
  const knownTxIds = new Set(
    (Array.isArray(existingTxList) ? existingTxList : [])
      .map((t) => (t && typeof t.txId === 'string' ? t.txId : ''))
      .filter(Boolean)
  );
  let dirEntries;
  try {
    dirEntries = fsImpl.readdirSync(backupsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const discovered = [];
  for (const ent of dirEntries) {
    const name = typeof ent === 'string' ? ent : ent.name;
    if (!name || name.startsWith('.') || knownTxIds.has(name)) continue;
    const backupDir = path.join(backupsRoot, name);
    const walPath = getTxWalPath(backupDir);
    const manifestPath = path.join(backupDir, MANIFEST_FILENAME);
    if (!fsImpl.existsSync(walPath) || !fsImpl.existsSync(manifestPath)) continue;
    let wal;
    let manifest;
    try {
      wal = JSON.parse(fsImpl.readFileSync(walPath, 'utf8'));
      manifest = JSON.parse(fsImpl.readFileSync(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    if (!manifest || manifest.txId !== name) continue;
    const hasUnresolvedRollback =
      manifest.rescueRequired === true
      || (Array.isArray(manifest.rollbackErrors) && manifest.rollbackErrors.length > 0);
    if (manifest.undoneAt || (manifest.rolledBackAt && !hasUnresolvedRollback)) {
      continue;
    }
    const progressedSet = new Set(
      Array.isArray(wal?.progressedSessionIds) ? wal.progressedSessionIds : []
    );
    const sessions = Array.isArray(manifest.sessions) ? manifest.sessions : [];
    const affectedIds = [];
    let affectedFiles = 0;
    let affectedBytes = 0;
    for (const entry of sessions) {
      if (!entry || !entry.sessionId) continue;
      const orphans = findOrphanQuarantineDirsForSessionSync(entry, fsImpl);
      const missingOnDisk = Boolean(entry.existedOnDisk && !fsImpl.existsSync(entry.originalDir));
      if (progressedSet.has(entry.sessionId) || missingOnDisk || orphans.length > 0) {
        affectedIds.push(entry.sessionId);
        affectedFiles += Number(entry.fileCount) || (Array.isArray(entry.files) ? entry.files.length : 0);
        affectedBytes += Number(entry.totalBytes) || 0;
      }
    }
    if (affectedIds.length === 0) continue;
    discovered.push({
      txId: name,
      action: manifest.action || wal?.action || 'delete',
      sessionIds: affectedIds,
      originalSessionIds: Array.isArray(manifest.sessionIds) ? [...manifest.sessionIds] : [...affectedIds],
      sessionCount: affectedIds.length,
      partial: affectedIds.length < (Array.isArray(manifest.sessionIds) ? manifest.sessionIds.length : affectedIds.length),
      totalBytes: affectedBytes,
      totalFiles: affectedFiles,
      backupDir,
      createdAt: manifest.createdAt || wal?.createdAt || new Date().toISOString(),
      undoneAt: null,
      interrupted: true,
      recoverable: true,
      rescueTransaction: true,
      summary: `未完成中断事务待撤销恢复 (${affectedIds.length} 个会话)`
    });
  }
  discovered.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return discovered;
}

async function discoverRecoverableWalTransactionsAsync(stateDir, existingTxList, fsImpl = fs) {
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return discoverRecoverableWalTransactionsSync(stateDir, existingTxList, fsImpl);
  }
  const fsp = fsImpl.promises;
  const backupsRoot = getBackupsRootDir(stateDir);
  const knownTxIds = new Set(
    (Array.isArray(existingTxList) ? existingTxList : [])
      .map((t) => (t && typeof t.txId === 'string' ? t.txId : ''))
      .filter(Boolean)
  );
  let dirEntries;
  try {
    dirEntries = await fsp.readdir(backupsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const discovered = [];
  for (const ent of dirEntries) {
    const name = typeof ent === 'string' ? ent : ent.name;
    if (!name || name.startsWith('.') || knownTxIds.has(name)) continue;
    const backupDir = path.join(backupsRoot, name);
    const walPath = getTxWalPath(backupDir);
    const manifestPath = path.join(backupDir, MANIFEST_FILENAME);
    let walRaw;
    let manifestRaw;
    try {
      [walRaw, manifestRaw] = await Promise.all([
        fsp.readFile(walPath, 'utf8'),
        fsp.readFile(manifestPath, 'utf8')
      ]);
    } catch {
      continue;
    }
    let wal;
    let manifest;
    try {
      wal = JSON.parse(walRaw);
      manifest = JSON.parse(manifestRaw);
    } catch {
      continue;
    }
    if (!manifest || manifest.txId !== name) continue;
    const hasUnresolvedRollback =
      manifest.rescueRequired === true
      || (Array.isArray(manifest.rollbackErrors) && manifest.rollbackErrors.length > 0);
    if (manifest.undoneAt || (manifest.rolledBackAt && !hasUnresolvedRollback)) {
      continue;
    }
    const progressedSet = new Set(
      Array.isArray(wal?.progressedSessionIds) ? wal.progressedSessionIds : []
    );
    const sessions = Array.isArray(manifest.sessions) ? manifest.sessions : [];
    const affectedIds = [];
    let affectedFiles = 0;
    let affectedBytes = 0;
    for (const entry of sessions) {
      if (!entry || !entry.sessionId) continue;
      const orphans = await findOrphanQuarantineDirsForSessionAsync(entry, fsImpl);
      let missingOnDisk = false;
      if (entry.existedOnDisk) {
        try {
          await fsp.lstat(entry.originalDir);
        } catch (stErr) {
          if (stErr && (stErr.code === 'ENOENT' || stErr.code === 'ENOTDIR')) {
            missingOnDisk = true;
          }
        }
      }
      if (progressedSet.has(entry.sessionId) || missingOnDisk || orphans.length > 0) {
        affectedIds.push(entry.sessionId);
        affectedFiles += Number(entry.fileCount) || (Array.isArray(entry.files) ? entry.files.length : 0);
        affectedBytes += Number(entry.totalBytes) || 0;
      }
    }
    if (affectedIds.length === 0) continue;
    discovered.push({
      txId: name,
      action: manifest.action || wal?.action || 'delete',
      sessionIds: affectedIds,
      originalSessionIds: Array.isArray(manifest.sessionIds) ? [...manifest.sessionIds] : [...affectedIds],
      sessionCount: affectedIds.length,
      partial: affectedIds.length < (Array.isArray(manifest.sessionIds) ? manifest.sessionIds.length : affectedIds.length),
      totalBytes: affectedBytes,
      totalFiles: affectedFiles,
      backupDir,
      createdAt: manifest.createdAt || wal?.createdAt || new Date().toISOString(),
      undoneAt: null,
      interrupted: true,
      recoverable: true,
      rescueTransaction: true,
      summary: `未完成中断事务待撤销恢复 (${affectedIds.length} 个会话)`
    });
  }
  discovered.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return discovered;
}

function undoBatchTransaction(txId = '', options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const batchMeta = loadBatchMetaSync(stateDir, fsImpl, options);
  const userTags = loadUserTagsSync(stateDir, fsImpl, options);
  const walRecords = discoverRecoverableWalTransactionsSync(stateDir, batchMeta.transactions, fsImpl);
  const allCandidates = [...(batchMeta.transactions || []), ...walRecords];

  let targetTxId = String(txId || '').trim();
  if (!targetTxId) {
    for (let i = allCandidates.length - 1; i >= 0; i -= 1) {
      const cand = allCandidates[i];
      if (cand && cand.txId && !cand.undoneAt) {
        targetTxId = cand.txId;
        break;
      }
    }
  }
  if (!targetTxId) {
    return { ok: false, code: 'NO_UNDOABLE_TRANSACTION', error: '当前没有可撤销的批量操作事务' };
  }

  const integrity = verifyBackupIntegrity(targetTxId, options);
  if (!integrity.ok) {
    return integrity;
  }
  const { manifest, backupDir, manifestPath } = integrity;
  if (manifest.undoneAt && options.allowRepeatUndo !== true) {
    return {
      ok: false,
      code: 'TX_ALREADY_UNDONE',
      error: `事务 ${targetTxId} 已于 ${manifest.undoneAt} 撤销恢复`,
      txId: targetTxId
    };
  }

  const txRecord = (batchMeta.transactions || []).find((tx) => tx && tx.txId === targetTxId) || null;
  const walRecord = walRecords.find((tx) => tx && tx.txId === targetTxId) || null;
  const hasUnresolvedRollback =
    manifest.rescueRequired === true
    || (Array.isArray(manifest.rollbackErrors) && manifest.rollbackErrors.length > 0);
  if (manifest.rolledBackAt && !manifest.partial && !hasUnresolvedRollback) {
    return {
      ok: false,
      code: 'TX_ALREADY_ROLLED_BACK',
      error: `事务 ${targetTxId} 已完成回滚，无需撤销恢复`,
      txId: targetTxId
    };
  }
  if (manifest.action === 'update_tags' && !txRecord && manifest.partial !== true) {
    return {
      ok: false,
      code: 'TX_MANIFEST_UNCOMMITTED',
      error: `事务 ${targetTxId} 未记录可恢复的提交或部分回滚清单，已中止撤销操作`,
      txId: targetTxId
    };
  }
  let scopedSessionIdSet = null;
  if (txRecord && txRecord.partial === true && Array.isArray(txRecord.sessionIds)) {
    scopedSessionIdSet = new Set(txRecord.sessionIds);
  } else if (walRecord && Array.isArray(walRecord.sessionIds)) {
    scopedSessionIdSet = new Set(walRecord.sessionIds);
  } else if (manifest.partial === true && Array.isArray(manifest.sessionIds)) {
    scopedSessionIdSet = new Set(manifest.sessionIds);
  }

  const allManifestIds = Array.isArray(manifest.sessionIds) ? manifest.sessionIds : [];
  const restoredIds = scopedSessionIdSet
    ? allManifestIds.filter((sid) => scopedSessionIdSet.has(sid))
    : [...allManifestIds];

  const preserveConflicts = manifest.action === 'delete' || manifest.action === 'archive_cleanup';
  const preservedFilesBySession = {};
  const preservedConflictsBySession = {};
  let verifiedFileCount = 0;
  let totalBytes = 0;
  if (manifest.includeDiskFiles && Array.isArray(manifest.sessions)) {
    const sessionsToRestore = scopedSessionIdSet
      ? manifest.sessions.filter((entry) => entry && scopedSessionIdSet.has(entry.sessionId))
      : manifest.sessions;
    for (const entry of sessionsToRestore) {
      assertAuthorizedRestoreSessionDir(entry, options, fsImpl);
      assertSafeBackupSessionDir(backupDir, entry?.backupSubdir, entry?.sessionId, fsImpl);
    }
    for (const entry of sessionsToRestore) {
      const res = restoreSingleSessionDirAtomicallySync(entry, backupDir, fsImpl, {
        ...options,
        preserveConflicts,
        preserveExtraFiles: true
      });
      verifiedFileCount += res.verifiedFileCount;
      totalBytes += res.totalBytes;
      if (Array.isArray(res.preservedFiles) && res.preservedFiles.length > 0) {
        preservedFilesBySession[entry.sessionId] = res.preservedFiles;
      }
      if (Array.isArray(res.preservedConflicts) && res.preservedConflicts.length > 0) {
        preservedConflictsBySession[entry.sessionId] = res.preservedConflicts;
      }
      for (const orphanPath of findOrphanQuarantineDirsForSessionSync(entry, fsImpl)) {
        try { fsImpl.rmSync(orphanPath, { recursive: true, force: true }); } catch {}
      }
    }
  }

  const undoneIso = new Date().toISOString();
  const prevMetaToRestore = scopedSessionIdSet
    ? filterPrevMetadataSnapshot(manifest.prevMetaSnapshot, scopedSessionIdSet)
    : manifest.prevMetaSnapshot;
  restoreMetadataSnapshotSync(stateDir, prevMetaToRestore, batchMeta, userTags, fsImpl, {
    ...options,
    markTxUndone: { txId: targetTxId, undoneAt: undoneIso },
    writtenTagsBySession: manifest.writtenTagsBySession || null,
    lockOptions: options.lockOptions
  });

  let restoredStatuses = null;
  let restoredStatusEntries = null;
  let syncedStatusStorePath = null;
  let statusStoreSyncError = null;
  const hasStatusSnapshot = Boolean(
    manifest.action === 'set_status'
    || (prevMetaToRestore && prevMetaToRestore.statusStoreEntries)
  );
  if (hasStatusSnapshot) {
    restoredStatuses = {};
    restoredStatusEntries = {};
    const statusStoreEntries = prevMetaToRestore?.statusStoreEntries || null;
    const metaEntries = prevMetaToRestore?.metaEntries || {};
    const affectedIds = restoredIds;
    const restoreNowMs = Date.now();

    for (const sid of affectedIds) {
      if (statusStoreEntries && Object.prototype.hasOwnProperty.call(statusStoreEntries, sid)) {
        const rec = statusStoreEntries[sid];
        const st = rec && rec.existed && rec.value && typeof rec.value.status === 'string'
          ? rec.value.status.trim().toLowerCase()
          : '';
        if (st && VALID_STATUS_SET.has(st)) {
          const prevTs = (rec.value.updatedAt !== null && rec.value.updatedAt !== undefined && rec.value.updatedAt !== '' && Number.isFinite(Number(rec.value.updatedAt)) && Number(rec.value.updatedAt) > 0)
            ? Math.round(Number(rec.value.updatedAt))
            : restoreNowMs;
          const prevSrc = rec.value.source === 'auto' ? 'auto' : (rec.value.source === 'manual' ? 'manual' : '');
          const prevReason = (prevSrc === 'auto' && typeof rec.value.reason === 'string' && rec.value.reason.trim())
            ? rec.value.reason.trim().toLowerCase().slice(0, 64)
            : '';
          restoredStatuses[sid] = st;
          restoredStatusEntries[sid] = prevSrc
            ? (prevReason ? { status: st, updatedAt: prevTs, source: prevSrc, reason: prevReason } : { status: st, updatedAt: prevTs, source: prevSrc })
            : { status: st, updatedAt: prevTs };
        } else {
          restoredStatuses[sid] = null;
          restoredStatusEntries[sid] = null;
        }
      } else {
        const metaRec = metaEntries[sid];
        const st = metaRec && metaRec.existed && metaRec.value && typeof metaRec.value.status === 'string'
          ? metaRec.value.status.trim().toLowerCase()
          : '';
        if (st && VALID_STATUS_SET.has(st)) {
          const prevTs = (metaRec.value.statusUpdatedAt && Number.isFinite(Number(metaRec.value.statusUpdatedAt)) && Number(metaRec.value.statusUpdatedAt) > 0)
            ? Math.round(Number(metaRec.value.statusUpdatedAt))
            : restoreNowMs;
          const prevSrc = metaRec.value.statusSource === 'auto' ? 'auto' : 'manual';
          restoredStatuses[sid] = st;
          restoredStatusEntries[sid] = { status: st, updatedAt: prevTs, source: prevSrc };
        } else {
          restoredStatuses[sid] = null;
          restoredStatusEntries[sid] = null;
        }
      }
    }

    let statusStorePath = resolveSessionStatusStorePath(options);
    if (
      !statusStorePath
      && options?.syncStatusStore !== false
      && typeof manifest.prevMetaSnapshot?.statusStorePath === 'string'
      && manifest.prevMetaSnapshot.statusStorePath.trim()
    ) {
      try {
        const candidatePath = path.resolve(manifest.prevMetaSnapshot.statusStorePath.trim());
        assertSafeBatchDirectory(path.dirname(candidatePath), 'statusStoreDir', options);
        statusStorePath = candidatePath;
      } catch {
        statusStorePath = null;
      }
    }
    if (statusStorePath) {
      const writeRes = updateSessionStatusStoreLockedSync(statusStorePath, fsImpl, (entries) => {
        for (const sid of affectedIds) {
          const normSid = normalizeSessionStatusStoreKey(sid);
          if (!normSid) continue;
          for (const k of Object.keys(entries)) {
            if (normalizeSessionStatusStoreKey(k) === normSid) {
              delete entries[k];
            }
          }
          const restoredEntry = restoredStatusEntries[sid];
          if (restoredEntry && VALID_STATUS_SET.has(restoredEntry.status)) {
            entries[normSid] = {
              status: restoredEntry.status,
              updatedAt: restoredEntry.updatedAt,
              ...(restoredEntry.source ? { source: restoredEntry.source } : {}),
              ...(restoredEntry.reason ? { reason: restoredEntry.reason } : {})
            };
          }
        }
      }, options.lockOptions);
      if (writeRes && writeRes.ok === false) {
        statusStoreSyncError = writeRes.error || 'status_store_write_failed';
      }
      syncedStatusStorePath = statusStorePath;
    }
  }

  manifest.undoneAt = undoneIso;
  safeWriteJsonSync(manifestPath, manifest, { fs: fsImpl });
  removeTxWalSync(backupDir, fsImpl);

  return {
    ok: true,
    txId: targetTxId,
    action: manifest.action,
    undoneAt: undoneIso,
    restoredIds: [...restoredIds],
    count: restoredIds.length,
    verifiedFileCount,
    totalBytes,
    ...(Object.keys(preservedFilesBySession).length > 0 ? { preservedFilesBySession } : {}),
    ...(Object.keys(preservedConflictsBySession).length > 0 ? { preservedConflictsBySession } : {}),
    ...(restoredStatuses ? { restoredStatuses } : {}),
    ...(restoredStatusEntries ? { restoredStatusEntries } : {}),
    ...(syncedStatusStorePath ? { statusStorePath: syncedStatusStorePath } : {}),
    ...(statusStoreSyncError ? { statusStoreSyncError } : {}),
    ...restoreSessionStores(manifest, scopedSessionIdSet, stateDir, options, fsImpl)
  };
}

async function undoBatchTransactionAsync(txId = '', options = {}) {
  const fsImpl = options.fs || fs;
  if (!hasAsyncFsBackupOps(fsImpl)) {
    return undoBatchTransaction(txId, options);
  }
  const fsp = fsImpl.promises;
  const realpathCache = new Map();
  const stateDir = await resolveBatchStateDirAsync(options, realpathCache);
  const batchMeta = await loadBatchMetaAsync(stateDir, fsImpl, options);
  const userTags = await loadUserTagsAsync(stateDir, fsImpl, options);
  const walRecords = await discoverRecoverableWalTransactionsAsync(
    stateDir,
    batchMeta.transactions,
    fsImpl
  );
  const allCandidates = [...(batchMeta.transactions || []), ...walRecords];

  let targetTxId = String(txId || '').trim();
  if (!targetTxId) {
    for (let i = allCandidates.length - 1; i >= 0; i -= 1) {
      const cand = allCandidates[i];
      if (cand && cand.txId && !cand.undoneAt) {
        targetTxId = cand.txId;
        break;
      }
    }
  }
  if (!targetTxId) {
    return { ok: false, code: 'NO_UNDOABLE_TRANSACTION', error: '当前没有可撤销的批量操作事务' };
  }
  if (!/^[a-zA-Z0-9_-]{4,120}$/.test(targetTxId)) {
    return { ok: false, code: 'INVALID_TX_ID', error: '无效的事务 ID' };
  }

  const backupDir = path.join(getBackupsRootDir(stateDir), targetTxId);
  const manifestPath = path.join(backupDir, MANIFEST_FILENAME);
  let manifestRaw;
  try {
    manifestRaw = await fsp.readFile(manifestPath, 'utf8');
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { ok: false, code: 'TX_NOT_FOUND', error: `未找到备份事务清单: ${targetTxId}` };
    }
    return { ok: false, code: 'MANIFEST_CORRUPTED', error: `解析备份清单失败: ${err.message}` };
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch (err) {
    return { ok: false, code: 'MANIFEST_CORRUPTED', error: `解析备份清单失败: ${err.message}` };
  }
  if (!manifest || typeof manifest !== 'object' || manifest.txId !== targetTxId) {
    return {
      ok: false,
      code: 'MANIFEST_TX_MISMATCH',
      error: `备份清单事务 ID 不匹配: expected=${targetTxId}, actual=${manifest?.txId || ''}`,
      txId: targetTxId
    };
  }
  const declaredIdSet = new Set(Array.isArray(manifest.sessionIds) ? manifest.sessionIds : []);
  const canCheckAppData = Boolean(
    options.appDataDir
    || (Array.isArray(options.appDataDirs) && options.appDataDirs.length > 0)
    || (typeof options.homeDir === 'string' && options.homeDir.trim())
    || (options.env && (
      options.env.JETSKI_APP_DATA_DIR
      || options.env.AG_DIR
      || options.env.ANTIGRAVITY_APP_DATA_DIR
      || options.env.AG_CLI_DIR
    ))
    || !isTestOrSandboxMode(options)
  );
  let resolvedAppDataDirs = null;
  if (manifest.includeDiskFiles && Array.isArray(manifest.sessions)) {
    if (canCheckAppData) {
      resolvedAppDataDirs = await resolveBatchAppDataDirsAsync(options, realpathCache);
    }
    for (let i = 0; i < manifest.sessions.length; i += 1) {
      if (i > 0) await yieldEventLoop();
      const entry = manifest.sessions[i];
      try {
        await assertSafeBackupSessionDirAsync(
          backupDir,
          entry?.backupSubdir,
          entry?.sessionId,
          fsImpl,
          realpathCache
        );
        if (canCheckAppData) {
          await assertAuthorizedRestoreSessionDirAsync(
            entry,
            options,
            fsImpl,
            realpathCache,
            resolvedAppDataDirs
          );
        }
      } catch (err) {
        return {
          ok: false,
          code: err.code || 'PATH_ESCAPE_BLOCKED',
          error: err.message,
          txId: targetTxId
        };
      }
      if (!declaredIdSet.has(entry.sessionId)) {
        return {
          ok: false,
          code: 'MANIFEST_SCOPE_MISMATCH',
          error: `备份清单包含超出声明范围的会话: ${entry?.sessionId || ''}`,
          txId: targetTxId
        };
      }
    }
  }

  if (manifest.undoneAt && options.allowRepeatUndo !== true) {
    return {
      ok: false,
      code: 'TX_ALREADY_UNDONE',
      error: `事务 ${targetTxId} 已于 ${manifest.undoneAt} 撤销恢复`,
      txId: targetTxId
    };
  }

  const txRecord = (batchMeta.transactions || []).find((tx) => tx && tx.txId === targetTxId) || null;
  const walRecord = walRecords.find((tx) => tx && tx.txId === targetTxId) || null;
  const hasUnresolvedRollback =
    manifest.rescueRequired === true
    || (Array.isArray(manifest.rollbackErrors) && manifest.rollbackErrors.length > 0);
  if (manifest.rolledBackAt && !manifest.partial && !hasUnresolvedRollback) {
    return {
      ok: false,
      code: 'TX_ALREADY_ROLLED_BACK',
      error: `事务 ${targetTxId} 已完成回滚，无需撤销恢复`,
      txId: targetTxId
    };
  }
  if (manifest.action === 'update_tags' && !txRecord && manifest.partial !== true) {
    return {
      ok: false,
      code: 'TX_MANIFEST_UNCOMMITTED',
      error: `事务 ${targetTxId} 未记录可恢复的提交或部分回滚清单，已中止撤销操作`,
      txId: targetTxId
    };
  }
  let scopedSessionIdSet = null;
  if (txRecord && txRecord.partial === true && Array.isArray(txRecord.sessionIds)) {
    scopedSessionIdSet = new Set(txRecord.sessionIds);
  } else if (walRecord && Array.isArray(walRecord.sessionIds)) {
    scopedSessionIdSet = new Set(walRecord.sessionIds);
  } else if (manifest.partial === true && Array.isArray(manifest.sessionIds)) {
    scopedSessionIdSet = new Set(manifest.sessionIds);
  }

  const allManifestIds = Array.isArray(manifest.sessionIds) ? manifest.sessionIds : [];
  const restoredIds = scopedSessionIdSet
    ? allManifestIds.filter((sid) => scopedSessionIdSet.has(sid))
    : [...allManifestIds];

  const preserveConflicts = manifest.action === 'delete' || manifest.action === 'archive_cleanup';
  const stagedPlans = [];
  let verifiedFileCount = 0;
  let totalBytes = 0;
  if (manifest.includeDiskFiles && Array.isArray(manifest.sessions)) {
    const sessionsToRestore = scopedSessionIdSet
      ? manifest.sessions.filter((entry) => entry && scopedSessionIdSet.has(entry.sessionId))
      : manifest.sessions;
    if (!canCheckAppData) {
      resolvedAppDataDirs = await resolveBatchAppDataDirsAsync(options, realpathCache);
      for (let i = 0; i < sessionsToRestore.length; i += 1) {
        if (i > 0) await yieldEventLoop();
        const entry = sessionsToRestore[i];
        await assertAuthorizedRestoreSessionDirAsync(
          entry,
          options,
          fsImpl,
          realpathCache,
          resolvedAppDataDirs
        );
      }
    }
    const stageOptions = {
      ...options,
      preserveConflicts,
      preserveExtraFiles: true,
      _realpathCache: realpathCache,
      _resolvedAppDataDirs: resolvedAppDataDirs
    };
    try {
      for (const entry of sessionsToRestore) {
        const plan = await stageSingleSessionDirRestoreAsync(
          entry,
          backupDir,
          fsImpl,
          stageOptions
        );
        stagedPlans.push(plan);
        verifiedFileCount += plan.verifiedFileCount;
        totalBytes += plan.totalBytes;
      }
    } catch (err) {
      await cleanupStagedRestorePlansAsync(stagedPlans, fsImpl);
      return {
        ok: false,
        code: err?.code || 'BACKUP_CORRUPTED',
        error: err?.message || String(err),
        txId: targetTxId
      };
    }
  }

  const undoneIso = new Date().toISOString();
  const prevMetaToRestore = scopedSessionIdSet
    ? filterPrevMetadataSnapshot(manifest.prevMetaSnapshot, scopedSessionIdSet)
    : manifest.prevMetaSnapshot;

  const preUndoSnapshotIds = Array.from(
    new Set([
      ...restoredIds,
      ...Object.keys(prevMetaToRestore?.metaEntries || {}),
      ...Object.keys(prevMetaToRestore?.workspaceEntries || {}),
      ...Object.keys(prevMetaToRestore?.tagEntries || {})
    ])
  );
  const preUndoMetaSnapshot = capturePrevMetadataSnapshot(preUndoSnapshotIds, batchMeta, userTags);
  const prevTxUndoneAt = txRecord ? (txRecord.undoneAt ?? null) : null;
  const prevManifestUndoneAt = Object.prototype.hasOwnProperty.call(manifest, 'undoneAt')
    ? manifest.undoneAt
    : undefined;

  let metaTouched = false;
  let manifestReplaced = false;
  try {
    for (const plan of stagedPlans) {
      let originalExists = true;
      try {
        await fsp.lstat(plan.originalDir);
      } catch (statErr) {
        if (statErr && (statErr.code === 'ENOENT' || statErr.code === 'ENOTDIR')) {
          originalExists = false;
        } else {
          throw statErr;
        }
      }

      if (originalExists) {
        await renameWithRetryAsync(fsImpl, plan.originalDir, plan.prevSwapDir);
        plan.swappedExisting = true;
      }

      if (plan.existedOnDisk) {
        await renameWithRetryAsync(fsImpl, plan.stagingRestoreDir, plan.originalDir);
        plan.placedNew = true;
      }
    }

    metaTouched = true;
    await restoreMetadataSnapshotAsync(stateDir, prevMetaToRestore, batchMeta, userTags, fsImpl, {
      markTxUndone: { txId: targetTxId, undoneAt: undoneIso },
      writtenTagsBySession: manifest.writtenTagsBySession || null,
      lockOptions: options.lockOptions
    });

    manifest.undoneAt = undoneIso;
    const manifestWriteRes = await safeWriteJsonBatchAsync(manifestPath, manifest, { fs: fsImpl });
    const manifestWritePhase = manifestWriteRes?.phase || null;
    if (manifestWriteRes && (manifestWriteRes.ok || manifestWritePhase === 'post_verify')) {
      manifestReplaced = true;
    }
    if (!manifestWriteRes || !manifestWriteRes.ok) {
      const writeErr = new Error(
        `写入撤销事务清单失败 (${manifestWritePhase || 'write'}): ${manifestWriteRes?.error || 'unknown error'}`
      );
      writeErr.code = manifestWriteRes?.code || 'UNDO_MANIFEST_WRITE_FAILED';
      if (manifestWritePhase) {
        writeErr.phase = manifestWritePhase;
      }
      throw writeErr;
    }
  } catch (commitErr) {
    const rollbackErrors = await rollbackCommittedRestorePlansAsync(stagedPlans, fsImpl);
    if (metaTouched) {
      try {
        await restoreMetadataSnapshotAsync(
          stateDir,
          preUndoMetaSnapshot,
          null,
          createEmptyUserTagsDoc(),
          fsImpl,
          {
            markTxUndone: { txId: targetTxId, undoneAt: prevTxUndoneAt },
            lockOptions: options.lockOptions
          }
        );
      } catch (metaRbErr) {
        rollbackErrors.push({
          sessionId: null,
          code: metaRbErr?.code || 'UNDO_META_ROLLBACK_FAILED',
          error: metaRbErr?.message || String(metaRbErr)
        });
      }
    }
    if (prevManifestUndoneAt === undefined) {
      delete manifest.undoneAt;
    } else {
      manifest.undoneAt = prevManifestUndoneAt;
    }
    if (manifestReplaced) {
      try {
        const manifestRbRes = await safeWriteJsonBatchAsync(manifestPath, manifest, { fs: fsImpl });
        if (!manifestRbRes || !manifestRbRes.ok) {
          rollbackErrors.push({
            sessionId: null,
            phase: manifestRbRes?.phase || 'write',
            code: manifestRbRes?.code || 'UNDO_MANIFEST_ROLLBACK_FAILED',
            error: manifestRbRes?.error || 'rollback manifest write failed'
          });
        }
      } catch (manifestRbErr) {
        rollbackErrors.push({
          sessionId: null,
          code: manifestRbErr?.code || 'UNDO_MANIFEST_ROLLBACK_FAILED',
          error: manifestRbErr?.message || String(manifestRbErr)
        });
      }
    }
    return {
      ok: false,
      code: commitErr?.code || 'UNDO_COMMIT_FAILED',
      error: commitErr?.message || String(commitErr),
      txId: targetTxId,
      rolledBack: rollbackErrors.length === 0,
      ...(rollbackErrors.length > 0 ? { rollbackErrors } : {})
    };
  }

  const preservedFilesBySession = {};
  const preservedConflictsBySession = {};
  for (const plan of stagedPlans) {
    if (plan.swappedExisting) {
      try {
        await fsp.rm(plan.prevSwapDir, { recursive: true, force: true });
      } catch {}
    }
    if (plan.sessionEntry?.sessionId) {
      if (Array.isArray(plan.preservedFiles) && plan.preservedFiles.length > 0) {
        preservedFilesBySession[plan.sessionEntry.sessionId] = plan.preservedFiles;
      }
      if (Array.isArray(plan.preservedConflicts) && plan.preservedConflicts.length > 0) {
        preservedConflictsBySession[plan.sessionEntry.sessionId] = plan.preservedConflicts;
      }
      for (const orphanPath of await findOrphanQuarantineDirsForSessionAsync(plan.sessionEntry, fsImpl)) {
        try { await fsp.rm(orphanPath, { recursive: true, force: true }); } catch {}
      }
    }
  }
  await removeTxWalAsync(backupDir, fsImpl);

  let restoredStatuses = null;
  let restoredStatusEntries = null;
  let syncedStatusStorePath = null;
  let statusStoreSyncError = null;
  const hasStatusSnapshot = Boolean(
    manifest.action === 'set_status'
    || (prevMetaToRestore && prevMetaToRestore.statusStoreEntries)
  );
  if (hasStatusSnapshot) {
    restoredStatuses = {};
    restoredStatusEntries = {};
    const statusStoreEntries = prevMetaToRestore?.statusStoreEntries || null;
    const metaEntries = prevMetaToRestore?.metaEntries || {};
    const affectedIds = restoredIds;
    const restoreNowMs = Date.now();

    for (const sid of affectedIds) {
      if (statusStoreEntries && Object.prototype.hasOwnProperty.call(statusStoreEntries, sid)) {
        const rec = statusStoreEntries[sid];
        const st = rec && rec.existed && rec.value && typeof rec.value.status === 'string'
          ? rec.value.status.trim().toLowerCase()
          : '';
        if (st && VALID_STATUS_SET.has(st)) {
          const prevTs = (rec.value.updatedAt !== null && rec.value.updatedAt !== undefined && rec.value.updatedAt !== '' && Number.isFinite(Number(rec.value.updatedAt)) && Number(rec.value.updatedAt) > 0)
            ? Math.round(Number(rec.value.updatedAt))
            : restoreNowMs;
          const prevSrc = rec.value.source === 'auto' ? 'auto' : (rec.value.source === 'manual' ? 'manual' : '');
          const prevReason = (prevSrc === 'auto' && typeof rec.value.reason === 'string' && rec.value.reason.trim())
            ? rec.value.reason.trim().toLowerCase().slice(0, 64)
            : '';
          restoredStatuses[sid] = st;
          restoredStatusEntries[sid] = prevSrc
            ? (prevReason ? { status: st, updatedAt: prevTs, source: prevSrc, reason: prevReason } : { status: st, updatedAt: prevTs, source: prevSrc })
            : { status: st, updatedAt: prevTs };
        } else {
          restoredStatuses[sid] = null;
          restoredStatusEntries[sid] = null;
        }
      } else {
        const metaRec = metaEntries[sid];
        const st = metaRec && metaRec.existed && metaRec.value && typeof metaRec.value.status === 'string'
          ? metaRec.value.status.trim().toLowerCase()
          : '';
        if (st && VALID_STATUS_SET.has(st)) {
          const prevTs = (metaRec.value.statusUpdatedAt && Number.isFinite(Number(metaRec.value.statusUpdatedAt)) && Number(metaRec.value.statusUpdatedAt) > 0)
            ? Math.round(Number(metaRec.value.statusUpdatedAt))
            : restoreNowMs;
          const prevSrc = metaRec.value.statusSource === 'auto' ? 'auto' : 'manual';
          restoredStatuses[sid] = st;
          restoredStatusEntries[sid] = { status: st, updatedAt: prevTs, source: prevSrc };
        } else {
          restoredStatuses[sid] = null;
          restoredStatusEntries[sid] = null;
        }
      }
    }

    let statusStorePath = resolveSessionStatusStorePath(options);
    if (
      !statusStorePath &&
      options?.syncStatusStore !== false &&
      typeof manifest.prevMetaSnapshot?.statusStorePath === 'string' &&
      manifest.prevMetaSnapshot.statusStorePath.trim()
    ) {
      try {
        const candidatePath = path.resolve(manifest.prevMetaSnapshot.statusStorePath.trim());
        await assertSafeBatchDirectoryAsync(
          path.dirname(candidatePath),
          'statusStoreDir',
          options,
          realpathCache
        );
        statusStorePath = candidatePath;
      } catch {
        statusStorePath = null;
      }
    }
    if (statusStorePath) {
      const writeRes = await updateSessionStatusStoreLockedAsync(
        statusStorePath,
        fsImpl,
        (entries) => {
          for (const sid of affectedIds) {
            const normSid = normalizeSessionStatusStoreKey(sid);
            if (!normSid) continue;
            for (const k of Object.keys(entries)) {
              if (normalizeSessionStatusStoreKey(k) === normSid) {
                delete entries[k];
              }
            }
            const restoredEntry = restoredStatusEntries[sid];
            if (restoredEntry && VALID_STATUS_SET.has(restoredEntry.status)) {
              entries[normSid] = {
                status: restoredEntry.status,
                updatedAt: restoredEntry.updatedAt,
                ...(restoredEntry.source ? { source: restoredEntry.source } : {}),
                ...(restoredEntry.reason ? { reason: restoredEntry.reason } : {})
              };
            }
          }
        },
        options.lockOptions
      );
      if (writeRes && writeRes.ok === false) {
        statusStoreSyncError = writeRes.error || 'status_store_write_failed';
      }
      syncedStatusStorePath = statusStorePath;
    }
  }

  return {
    ok: true,
    txId: targetTxId,
    action: manifest.action,
    undoneAt: undoneIso,
    restoredIds: [...restoredIds],
    count: restoredIds.length,
    verifiedFileCount,
    totalBytes,
    ...(Object.keys(preservedFilesBySession).length > 0 ? { preservedFilesBySession } : {}),
    ...(Object.keys(preservedConflictsBySession).length > 0 ? { preservedConflictsBySession } : {}),
    ...(restoredStatuses ? { restoredStatuses } : {}),
    ...(restoredStatusEntries ? { restoredStatusEntries } : {}),
    ...(syncedStatusStorePath ? { statusStorePath: syncedStatusStorePath } : {}),
    ...(statusStoreSyncError ? { statusStoreSyncError } : {}),
    ...restoreSessionStores(manifest, scopedSessionIdSet, stateDir, options, fsImpl)
  };
}

function getSessionBatchState(options = {}) {
  const fsImpl = options.fs || fs;
  const stateDir = resolveBatchStateDir(options);
  const batchMeta = loadBatchMetaSync(stateDir, fsImpl, options);
  const userTags = loadUserTagsSync(stateDir, fsImpl, options);
  const walRecords = discoverRecoverableWalTransactionsSync(stateDir, batchMeta.transactions, fsImpl);
  const combinedTransactions = [...(batchMeta.transactions || []), ...walRecords];
  return {
    ok: true,
    stateDir,
    sessions: batchMeta.sessions,
    workspaceMap: batchMeta.workspaceMap,
    userTags: userTags.sessions,
    tagIndex: userTags.tagIndex,
    transactions: combinedTransactions.slice().reverse()
  };
}

function listBatchTransactions(options = {}) {
  const state = getSessionBatchState(options);
  return {
    ok: true,
    transactions: state.transactions
  };
}

const RETRY_WAIT_BUFFER = typeof SharedArrayBuffer === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

function renameWithRetrySync(fsImpl, srcPath, destPath, maxAttempts = 4) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fsImpl.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = String(err?.code || '');
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      if (RETRY_WAIT_BUFFER && typeof Atomics?.wait === 'function') {
        try { Atomics.wait(RETRY_WAIT_BUFFER, 0, 0, attempt * 12); } catch { }
      }
    }
  }
  if (lastErr) throw lastErr;
}

async function renameWithRetryAsync(fsImpl, srcPath, destPath, maxAttempts = 4) {
  if (!fsImpl?.promises || typeof fsImpl.promises.rename !== 'function') {
    return renameWithRetrySync(fsImpl, srcPath, destPath, maxAttempts);
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fsImpl.promises.rename(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = String(err?.code || '');
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 12));
    }
  }
  if (lastErr) throw lastErr;
}

const STATE_DIR_MUTEX_QUEUES = new Map();

async function withBatchStateLock(lockKey, taskFn) {
  const key = normalizePathForCompare(lockKey || '__default__') || '__default__';
  const prev = STATE_DIR_MUTEX_QUEUES.get(key) || Promise.resolve();
  let releaseNext;
  const currentGate = new Promise((resolve) => {
    releaseNext = resolve;
  });
  const chained = prev.then(() => currentGate, () => currentGate);
  STATE_DIR_MUTEX_QUEUES.set(key, chained);

  await prev.catch(() => { });
  try {
    return await taskFn();
  } finally {
    releaseNext();
    if (STATE_DIR_MUTEX_QUEUES.get(key) === chained) {
      STATE_DIR_MUTEX_QUEUES.delete(key);
    }
  }
}

function normalizeBatchRouteAction(rawAction) {
  return String(rawAction || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

async function dispatchSessionBatchAction(arg1 = {}, arg2 = {}, arg3 = undefined) {
  let rawPayload = arg1;
  let rawOptions = arg2;
  if (typeof arg1 === 'string') {
    rawPayload = (arg2 && typeof arg2 === 'object') ? arg2 : {};
    rawOptions = (arg3 && typeof arg3 === 'object') ? arg3 : {};
  }
  const payload = (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload))
    ? rawPayload
    : {};
  const options = (rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions))
    ? { ...rawOptions }
    : {};

  if (isTestOrSandboxMode(options)) {
    if (!options.stateDir && typeof payload.stateDir === 'string') options.stateDir = payload.stateDir;
    if (!options.homeDir && typeof payload.homeDir === 'string') options.homeDir = payload.homeDir;
    if (!options.cliProfilesDir && typeof payload.cliProfilesDir === 'string') options.cliProfilesDir = payload.cliProfilesDir;
    if (!options.appDataDir && typeof payload.appDataDir === 'string') options.appDataDir = payload.appDataDir;
    if (!options.appDataDirs && Array.isArray(payload.appDataDirs)) options.appDataDirs = payload.appDataDirs;
    if (!options.statusStorePath && typeof payload.statusStorePath === 'string') options.statusStorePath = payload.statusStorePath;
    if (!options.statusStoreDir && typeof payload.statusStoreDir === 'string') options.statusStoreDir = payload.statusStoreDir;
  }

  const action = normalizeBatchRouteAction(payload.action || 'state');
  const readonlyActions = new Set([
    'state',
    'get_state',
    'overview',
    'transactions',
    'list_transactions',
    'history',
    'backups',
    'preview',
    'preview_impact',
    'impact',
    'issue_token',
    'confirm_token',
    'verify_backup',
    'check_backup',
    'handoff_brief',
    'build_handoff_brief',
    'batch_handoff_brief',
    'handoff'
  ]);

  const execute = async () => {
    switch (action) {
      case 'state':
      case 'get_state':
      case 'overview':
        return getSessionBatchState(options);

      case 'transactions':
      case 'list_transactions':
      case 'history':
      case 'backups':
        return listBatchTransactions(options);

      case 'preview':
      case 'preview_impact':
      case 'impact':
        return await previewBatchImpactAsync(
          { ...payload, action: payload.targetAction || payload.confirmAction || payload.previewAction || 'delete' },
          options
        );

      case 'issue_token':
      case 'confirm_token': {
        const confirmToken = issueBatchConfirmToken({
          action: payload.targetAction || payload.confirmAction || 'delete',
          sessionIds: payload.sessionIds || payload.conversationIds || [],
          targetProject: payload.targetProject || payload.toProject || ''
        });
        return { ok: true, confirmToken };
      }

      case 'verify_backup':
      case 'check_backup':
        return await verifyBackupIntegrityAsync(payload.txId, options);

      case 'handoff_brief':
      case 'build_handoff_brief':
      case 'batch_handoff_brief':
      case 'handoff':
        return await buildBatchHandoffBrief(payload, options);

      case 'pin':
      case 'set_pinned':
      case 'batch_pin':
        return batchSetPinned({ ...payload, pinned: payload.pinned !== false }, options);

      case 'unpin':
      case 'batch_unpin':
        return batchSetPinned({ ...payload, pinned: false }, options);

      case 'archive':
      case 'set_archived':
      case 'batch_archive':
        return await batchSetArchivedAsync(
          { ...payload, archived: payload.archived !== false },
          options
        );

      case 'unarchive':
      case 'batch_unarchive':
        return await batchSetArchivedAsync({ ...payload, archived: false }, options);

      case 'archive_cleanup':
      case 'batch_archive_cleanup':
        return await batchSetArchivedAsync({ ...payload, archived: true, cleanup: true }, options);

      case 'tags':
      case 'update_tags':
      case 'set_tags':
      case 'batch_tags':
        return await batchUpdateTagsAsync(payload, options);

      case 'status':
      case 'set_status':
      case 'batch_status':
        return batchSetStatus(payload, options);

      case 'export':
      case 'export_sessions':
      case 'batch_export':
        return await batchExportSessions(
          {
            ...payload,
            returnContent: payload.returnContent !== undefined
              ? Boolean(payload.returnContent)
              : (!payload.outputDir && !payload.outputPath)
          },
          options
        );

      case 'migrate':
      case 'migrate_project':
      case 'batch_migrate':
        return await batchMigrateSessionsProjectAsync(payload, options);

      case 'delete':
      case 'delete_sessions':
      case 'batch_delete':
        return await batchDeleteSessionsWithBackupAsync(payload, options);

      case 'undo':
      case 'undo_transaction':
      case 'restore':
        return await undoBatchTransactionAsync(payload.txId || '', options);

      default:
        return {
          ok: false,
          code: 'UNSUPPORTED_BATCH_ACTION',
          error: `不支持的会话批量操作类型: ${payload.action || ''}`
        };
    }
  };

  try {
    if (readonlyActions.has(action)) {
      return await execute();
    }
    const resolvedLockDir = hasAsyncFsBackupOps(options.fs || fs)
      ? await resolveBatchStateDirAsync(options)
      : resolveBatchStateDir(options);
    return await withBatchStateLock(resolvedLockDir, execute);
  } catch (err) {
    return {
      ok: false,
      code: err?.code || 'BATCH_ACTION_FAILED',
      error: err?.message || String(err)
    };
  }
}

const handleSessionBatchAction = dispatchSessionBatchAction;

module.exports = {
  BATCH_META_FILENAME,
  USER_TAGS_FILENAME,
  SESSION_STATUS_STORE_FILENAME,
  BACKUPS_DIRNAME,
  MANIFEST_FILENAME,
  VALID_SESSION_STATUSES,
  isTestOrSandboxMode,
  assertSafeBatchDirectory,
  resolveBatchStateDir,
  resolveBatchLegacyStateDirs,
  resolveBatchAppDataDirs,
  resolveDefaultSessionStatusStoreDir,
  resolveSessionStatusStorePath,
  normalizeSessionStatusStoreKey,
  normalizeSessionIdList,
  normalizeUserTag,
  normalizeUserTagList,
  formatHashtag,
  normalizeProjectBinding,
  computeFileSha256Sync,
  computeFileSha256Async,
  streamCopyAndHashFileAsync,
  scanDirectoryManifestSync,
  scanDirectoryStatsSync,
  scanDirectoryStatsAsync,
  locateSessionBrainDirAsync,
  verifyDirectoryMatchesManifestSync,
  verifyDirectoryMatchesManifestAsync,
  createVerifiedTransactionBackupAsync,
  restoreSingleSessionDirAtomicallyAsync,
  deleteBackedUpSessionsAtomicallyAsync,
  issueBatchConfirmToken,
  verifyBatchConfirmation,
  previewBatchImpact,
  previewBatchImpactAsync,
  verifyBackupIntegrity,
  verifyBackupIntegrityAsync,
  batchSetPinned,
  batchSetArchived,
  batchSetArchivedAsync,
  batchUpdateTags,
  batchUpdateTagsAsync,
  batchSetStatus,
  batchExportSessions,
  buildBatchHandoffBrief,
  extractSessionMentionedFiles,
  batchMigrateSessionsProject,
  batchMigrateSessionsProjectAsync,
  batchDeleteSessionsWithBackup,
  batchDeleteSessionsWithBackupAsync,
  undoBatchTransaction,
  undoBatchTransactionAsync,
  getSessionBatchState,
  listBatchTransactions,
  formatHumanBytes,
  renameWithRetrySync,
  renameWithRetryAsync,
  withBatchStateLock,
  dispatchSessionBatchAction,
  handleSessionBatchAction
};
