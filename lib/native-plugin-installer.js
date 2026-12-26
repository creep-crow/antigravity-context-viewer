'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { getStateDir, findAsarPath, isIsolatedTestPath, getRawFs, computeAsarTargetKey, normalizeTargetPathForCompare } = require('./asar-engine');
const { parseSemver, compareVersions } = require('./meter-core');
const { inspectDiskModules, invalidateDiskModulesCache, PROJECT_VERSION } = require('./modules-config');
const { disableAutostart, getAutostartStatus, resolveNodePath, isElectronExecutable } = require('./autostart');
const { restore, tryHotDispose } = require('./restore');
const { configureDesktopLaunchEntries, resolveEffectiveProxyLaunchSpec } = require('./launcher-config');
const { withFileLockSync } = require('./meter-storage');

const PLUGIN_FOLDER_NAME = 'context-viewer';
const LEGACY_PLUGIN_FOLDER_NAME = 'context-meter';
const NATIVE_PLUGIN_MARKER_FILE = '.context-meter-native-plugin.json';
const LEGACY_MANAGED_MARKER_FILE = '.managed-by-context-meter';
const PENDING_ASAR_RESTORE_FILE = '.pending-asar-restore.json';
const DEFAULT_SOURCE_ROOT = (!fs.existsSync(path.join(__dirname, 'cli.js')) && fs.existsSync(path.join(__dirname, '..', 'cli.js')))
  ? path.resolve(__dirname, '..')
  : __dirname;

function resolveNativeSourceFile(sourceDir, rel) {
  const candidates = [
    path.join(sourceDir, rel),
    path.join(sourceDir, 'lib', rel),
    path.join(sourceDir, 'docs', 'readme', rel),
    path.join(sourceDir, 'scripts', 'installers', rel)
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return candidates[0];
}

const NATIVE_PLUGIN_FILES = [
  'plugin.json',
  'mcp_config.json',
  'package.json',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'README.md',
  'README.zh-CN.md',
  'README.en.md',
  'assets/logo.png',
  'sidecars/panel/sidecar.json',
  'sidecars/panel/main.mjs',
  'sidecars/panel/mcp-entry.mjs',
  'sidecars/panel/single-flight-cache.mjs',
  'sidecars/panel/sidecar-ui.html',
  'sidecars/panel/sidecar-ui.js',
  'sidecars/panel/sidecar-ui.css',
  'sidecars/panel/sidecar-i18n.json',
  'cli.js',
  'install.js',
  'restore.js',
  'native-plugin-installer.js',
  'launcher-config.js',
  'launch-proxy-probe.js',
  'cloudcode-proxy.js',
  'custom-generation.js',
  'model-pricing.js',
  'provider-catalog.js',
  'custom-models.js',
  'model-icons.js',
  'role-picker.js',
  'swarm-native-bridge.js',
  'live-host.js',
  'live-i18n.js',
  'local-api.js',
  'host-recovery.js',
  'host-guard.js',
  'meter-core.js',
  'meter-renderer.js',
  'meter-collector.js',
  'meter-storage.js',
  'meter-proxy.js',
  'meter-cli-launcher.js',
  'meter-cli-monitor.js',
  'meter-cli-adapter.js',
  'meter-cli-companion.js',
  'meter-cli-ui.js',
  'meter-context-unlock.js',
  'meter-enhance.js',
  'meter-rehydrate.js',
  'native-bin.js',
  'meter-autoguard.js',
  'meter-accounts.js',
  'meter-webhook.js',
  'meter-mcp.js',
  'meter-config-sync.js',
  'meter-task-quota.js',
  'meter-quota-ledger.js',
  'meter-next-prompt.js',
  'meter-quota-autostart.js',
  'meter-step-translator.js',
  'meter-github-http.js',
  'meter-star-badge.js',
  'meter-community-submit.js',
  'meter-metrics-spec.js',
  'meter-session-batch.js',
  'meter-session-bookmarks.js',
  'meter-sidebar-decorations.js',
  'meter-session-storage-stats.js',
  'meter-session-search-index.js',
  'meter-session-export.js',
  'meter-redaction.js',
  'meter-ledger-export.js',
  'meter-ledger-filter.js',
  'meter-annotations.js',
  'meter-otlp-exporter.js',
  'request-replay.js',
  'meter-file-reveal.js',
  'meter-workspace-fs.js',
  'meter-media-preview.js',
  'meter-main.js',
  'autostart.js',
  'macos-binary-utils.js',
  'wsl-bridge-utils.js',
  'attachment_scan.py',
  'asar-engine.js',
  'modules-config.js',
  'modular-installer.js',
  'i18n/zh-CN.json',
  'i18n/i18n-runtime.js',
  'rehydrate/README.md',
  'rehydrate/rehydrate_after_compact.py',
  'rehydrate/empty_response_guard.py',
  'rehydrate/silent_turn_nudge.py',
  'autoguard/auto_guard_hook.js',
  'unlock/README.md',
  'unlock/language-server/README.md',
  'unlock/language-server/patch-language_server.py',
  'unlock/agy-cli/README.md',
  'unlock/agy-cli/README-Windows.md',
  'unlock/agy-cli/FINDINGS.md',
  'unlock/agy-cli/agy-patch.py',
  'unlock/agy-cli/apply.sh',
  'unlock/agy-cli/verify_tui.py',
  'install-plugin.bat',
  'install-plugin.sh',
  'uninstall-plugin.bat',
  'uninstall-plugin.sh'
];

const HOST_RELOAD_TRIGGER_FILES = [
  'sidecars/panel/single-flight-cache.mjs',
  'sidecars/panel/mcp-entry.mjs',
  'sidecars/panel/main.mjs',
  'sidecars/panel/sidecar.json',
  'mcp_config.json',
  'package.json',
  'plugin.json'
];
const HOST_RELOAD_TRIGGER_SET = new Set(HOST_RELOAD_TRIGGER_FILES);

const REQUIRED_NATIVE_PLUGIN_FILES = Array.from(new Set([
  'plugin.json',
  'package.json',
  'mcp_config.json',
  'meter-renderer.js',
  'assets/logo.png',
  'sidecars/panel/sidecar.json',
  'sidecars/panel/main.mjs',
  'sidecars/panel/mcp-entry.mjs',
  'sidecars/panel/single-flight-cache.mjs',
  'sidecars/panel/sidecar-ui.html',
  'sidecars/panel/sidecar-ui.js',
  'sidecars/panel/sidecar-ui.css',
  'sidecars/panel/sidecar-i18n.json',
  'i18n/zh-CN.json',
  'i18n/i18n-runtime.js',
  'autoguard/auto_guard_hook.js',
  'rehydrate/rehydrate_after_compact.py',
  'rehydrate/empty_response_guard.py',
  'rehydrate/silent_turn_nudge.py',
  ...NATIVE_PLUGIN_FILES.filter(rel => !rel.includes('/') && rel.endsWith('.js'))
]));

const TEMP_RESIDUE_FILE_RE = /^\.ag-plug-.+\.tmp$/i;
const BACKUP_ASIDE_FILE_RE = /^\.ag-old-.+\.bak$/i;
const LOCK_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [15, 35, 75];
const SYNC_SLEEP_ARRAY = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
const NATIVE_PLUGIN_REQUIRED_FILES_INVALID = 'NATIVE_PLUGIN_REQUIRED_FILES_INVALID';
const NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED = 'NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED';
const MIGRATION_STAGING_UNAVAILABLE = 'MIGRATION_STAGING_UNAVAILABLE';
const MIGRATION_BACKUP_VERIFY_FAILED = 'MIGRATION_BACKUP_VERIFY_FAILED';
const MIGRATION_RESTORE_TARGET_EXISTS = 'MIGRATION_RESTORE_TARGET_EXISTS';
const MIGRATION_BACKUP_NOT_VERIFIED = 'MIGRATION_BACKUP_NOT_VERIFIED';
const STAGING_CLEANUP_FAILED = 'STAGING_CLEANUP_FAILED';

function stripUtf8Bom(raw) {
  if (Buffer.isBuffer(raw)) return raw.toString('utf8').replace(/^\uFEFF/, '');
  return String(raw ?? '').replace(/^\uFEFF/, '');
}

function parseJsonText(raw) {
  return JSON.parse(stripUtf8Bom(raw));
}

function stripJsoncCommentsAndTrailingCommas(raw) {
  const src = stripUtf8Bom(raw);
  let noComments = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      noComments += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      noComments += ch;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      if (i < src.length) noComments += '\n';
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const closeIdx = src.indexOf('*/', i + 2);
      if (closeIdx === -1) {
        noComments += src.slice(i);
        break;
      }
      noComments += ' ';
      i = closeIdx + 1;
      continue;
    }
    noComments += ch;
  }

  let out = '';
  inStr = false;
  esc = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j++;
      if (noComments[j] === '}' || noComments[j] === ']') {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function parseJsoncText(raw) {
  return JSON.parse(stripJsoncCommentsAndTrailingCommas(raw));
}

function sleepSyncShort(ms) {
  const delayMs = Math.max(0, Math.trunc(Number(ms) || 0));
  if (delayMs <= 0) return;
  if (SYNC_SLEEP_ARRAY) {
    try {
      Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, delayMs);
      return;
    } catch { }
  }
  const end = Date.now() + delayMs;
  while (Date.now() < end) { }
}

function renameWithShortBackoffSync(renameSync, srcPath, destPath, options = {}) {
  const delays = Array.isArray(options.renameRetryDelaysMs) ? options.renameRetryDelaysMs : RENAME_RETRY_DELAYS_MS;
  const sleepFn = typeof options.sleepSyncFn === 'function' ? options.sleepSyncFn : sleepSyncShort;
  let lastErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      renameSync(srcPath, destPath);
      return attempt;
    } catch (err) {
      lastErr = err;
      if (!err || !LOCK_ERROR_CODES.has(err.code) || attempt >= delays.length) {
        throw err;
      }
      sleepFn(delays[attempt]);
    }
  }
  throw lastErr;
}

function writeFileAtomicSync(filePath, content, options = {}) {
  const fsOps = options.fsOps || fs;
  const writeFileSync = typeof fsOps.writeFileSync === 'function' ? fsOps.writeFileSync : fs.writeFileSync;
  const renameSync = typeof fsOps.renameSync === 'function' ? fsOps.renameSync : fs.renameSync;
  const unlinkSync = typeof fsOps.unlinkSync === 'function' ? fsOps.unlinkSync : fs.unlinkSync;
  const existsSync = typeof fsOps.existsSync === 'function' ? fsOps.existsSync : fs.existsSync;
  const mkdirSync = typeof fsOps.mkdirSync === 'function' ? fsOps.mkdirSync : fs.mkdirSync;
  const parentDir = path.dirname(filePath);
  mkdirSync(parentDir, { recursive: true });
  const tmpFile = path.join(
    parentDir,
    `.ag-plug-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  try {
    if (Buffer.isBuffer(content)) {
      writeFileSync(tmpFile, content);
    } else {
      writeFileSync(tmpFile, content, 'utf8');
    }
    fsyncFileBestEffort(tmpFile, options.fsOps);
    renameWithShortBackoffSync(renameSync, tmpFile, filePath, options);
  } catch (err) {
    try {
      if (existsSync(tmpFile)) unlinkSync(tmpFile);
    } catch { }
    throw err;
  }
}

function resolveNativePluginDir(options = {}) {
  if (options.pluginDir) return path.resolve(String(options.pluginDir));
  if (process.env.AG_METER_PLUGIN_DIR && String(process.env.AG_METER_PLUGIN_DIR).trim()) {
    return path.resolve(String(process.env.AG_METER_PLUGIN_DIR).trim());
  }
  const homeDir = options.homeDir || os.homedir();
  return path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_FOLDER_NAME);
}

function resolveLegacyPluginDir(pluginDir, options = {}) {
  if (options.legacyPluginDir) return path.resolve(String(options.legacyPluginDir));
  const resolved = path.resolve(String(pluginDir || resolveNativePluginDir(options)));
  if (path.basename(resolved).toLowerCase() === LEGACY_PLUGIN_FOLDER_NAME) return null;
  return path.join(path.dirname(resolved), LEGACY_PLUGIN_FOLDER_NAME);
}

function hasManagedPluginMarker(dirPath) {
  return fs.existsSync(path.join(dirPath, NATIVE_PLUGIN_MARKER_FILE))
    || fs.existsSync(path.join(dirPath, LEGACY_MANAGED_MARKER_FILE));
}

const sourcePluginDigestCache = new Map();
const MAX_PLUGIN_DIGEST_CACHE = 160;

function clearPluginInstallerCaches() {
  sourcePluginDigestCache.clear();
}

function getCachedPluginSourceDigest(srcFile, srcStat) {
  const resolved = path.resolve(srcFile);
  const cached = sourcePluginDigestCache.get(resolved);
  if (cached && cached.mtimeMs === srcStat.mtimeMs && cached.size === srcStat.size) {
    return cached.sha256;
  }
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(resolved)).digest('hex');
  if (sourcePluginDigestCache.size >= MAX_PLUGIN_DIGEST_CACHE && !sourcePluginDigestCache.has(resolved)) {
    const oldest = sourcePluginDigestCache.keys().next().value;
    if (oldest !== undefined) sourcePluginDigestCache.delete(oldest);
  }
  sourcePluginDigestCache.set(resolved, { mtimeMs: srcStat.mtimeMs, size: srcStat.size, sha256 });
  return sha256;
}

function fsyncFileBestEffort(filePath, fsOps) {
  const isRealFs = !fsOps || fsOps === fs;
  const openFn = isRealFs ? fs.openSync : (typeof fsOps.openSync === 'function' ? fsOps.openSync : null);
  const fsyncFn = isRealFs ? fs.fsyncSync : (typeof fsOps.fsyncSync === 'function' ? fsOps.fsyncSync : null);
  const closeFn = isRealFs ? fs.closeSync : (typeof fsOps.closeSync === 'function' ? fsOps.closeSync : null);
  if (!openFn || !fsyncFn || !closeFn) return false;
  let fd = null;
  try {
    fd = openFn(filePath, 'r+');
    fsyncFn(fd);
    return true;
  } catch (err) {
    if (fd === null && err && (err.code === 'EACCES' || err.code === 'EPERM')) {
      try {
        fd = openFn(filePath, 'r');
        fsyncFn(fd);
        return true;
      } catch { }
    }
    return false;
  } finally {
    if (fd !== null) {
      try { closeFn(fd); } catch { }
    }
  }
}

function stagePluginFile(srcFile, destFile, options = {}) {
  const fsOps = options.fsOps || fs;
  const copyFileSync = typeof fsOps.copyFileSync === 'function' ? fsOps.copyFileSync : fs.copyFileSync;
  const writeFileSync = typeof fsOps.writeFileSync === 'function' ? fsOps.writeFileSync : fs.writeFileSync;
  const platform = options.platform || process.platform;
  const ensureExecutable = options.ensureExecutable === true && platform !== 'win32';
  const recordRollback = options.recordRollback === true;
  const transformedBytes = Buffer.isBuffer(options.transformedBytes) ? options.transformedBytes : null;

  const srcStat = transformedBytes ? null : fs.lstatSync(srcFile);
  const srcSize = transformedBytes ? transformedBytes.length : srcStat.size;
  let destStat = null;
  try {
    destStat = fs.lstatSync(destFile);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  const existedBefore = Boolean(destStat);
  let srcSha = null;
  const getSrcSha = () => {
    if (srcSha) return srcSha;
    srcSha = transformedBytes
      ? crypto.createHash('sha256').update(transformedBytes).digest('hex')
      : getCachedPluginSourceDigest(srcFile, srcStat);
    return srcSha;
  };

  if (destStat && destStat.isFile() && !destStat.isSymbolicLink() && destStat.size === srcSize) {
    const expectedSha = getSrcSha();
    const destSha = crypto.createHash('sha256').update(fs.readFileSync(destFile)).digest('hex');
    if (expectedSha === destSha) {
      if (ensureExecutable && (destStat.mode & 0o111) !== 0o111) {
        try { fs.chmodSync(destFile, 0o755); } catch { }
      }
      return {
        staged: false,
        written: false,
        unchanged: true,
        existedBefore: true,
        previousBytes: null,
        srcFile,
        destFile,
        tmpFile: null,
        transformedBytes,
        ensureExecutable,
        size: srcSize,
        sha256: expectedSha
      };
    }
  }

  let previousBytes = null;
  if (recordRollback && destStat && destStat.isFile() && !destStat.isSymbolicLink()) {
    previousBytes = fs.readFileSync(destFile);
  }

  const parentDir = path.dirname(destFile);
  fs.mkdirSync(parentDir, { recursive: true });
  if (destStat && destStat.isSymbolicLink()) {
    fs.unlinkSync(destFile);
  }

  const tmpFile = path.join(
    parentDir,
    `.ag-plug-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  try {
    if (transformedBytes) {
      writeFileSync(tmpFile, transformedBytes);
    } else {
      copyFileSync(srcFile, tmpFile);
    }
    if (ensureExecutable) {
      try { fs.chmodSync(tmpFile, 0o755); } catch { }
    }
    fsyncFileBestEffort(tmpFile, options.fsOps);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch { }
    throw err;
  }

  return {
    staged: true,
    written: false,
    unchanged: false,
    existedBefore,
    previousBytes,
    srcFile,
    destFile,
    tmpFile,
    transformedBytes,
    ensureExecutable,
    size: srcSize,
    sha256: options.computeDigest === true ? getSrcSha() : null
  };
}

function commitStagedPluginFile(staged, options = {}) {
  const fsOps = options.fsOps || fs;
  const copyFileSync = typeof fsOps.copyFileSync === 'function' ? fsOps.copyFileSync : fs.copyFileSync;
  const writeFileSync = typeof fsOps.writeFileSync === 'function' ? fsOps.writeFileSync : fs.writeFileSync;
  const renameSync = typeof fsOps.renameSync === 'function' ? fsOps.renameSync : fs.renameSync;
  const unlinkSync = typeof fsOps.unlinkSync === 'function' ? fsOps.unlinkSync : fs.unlinkSync;
  const existsSync = typeof fsOps.existsSync === 'function' ? fsOps.existsSync : fs.existsSync;
  const { srcFile, destFile, tmpFile, transformedBytes, ensureExecutable } = staged;
  const parentDir = path.dirname(destFile);

  try {
    renameWithShortBackoffSync(renameSync, tmpFile, destFile, options);
    return { method: 'rename', backupAsideFile: null };
  } catch (renameErr) {
    if (!renameErr || !LOCK_ERROR_CODES.has(renameErr.code)) {
      throw renameErr;
    }
    let backupAsideFile = null;
    let movedAside = false;
    if (existsSync(destFile)) {
      backupAsideFile = path.join(
        parentDir,
        `.ag-old-${process.pid}-${crypto.randomBytes(4).toString('hex')}.bak`
      );
      try {
        renameWithShortBackoffSync(renameSync, destFile, backupAsideFile, options);
        movedAside = true;
      } catch {
        backupAsideFile = null;
        movedAside = false;
      }
    }
    if (movedAside) {
      try {
        renameWithShortBackoffSync(renameSync, tmpFile, destFile, options);
        try {
          if (existsSync(backupAsideFile)) unlinkSync(backupAsideFile);
        } catch { }
        return { method: 'rename_aside', backupAsideFile };
      } catch (secondErr) {
        if (!existsSync(destFile) && backupAsideFile && existsSync(backupAsideFile)) {
          try { renameWithShortBackoffSync(renameSync, backupAsideFile, destFile, options); } catch { }
        }
        if (!secondErr || !LOCK_ERROR_CODES.has(secondErr.code)) {
          throw secondErr;
        }
      }
    }
    if (transformedBytes) {
      writeFileSync(destFile, transformedBytes);
    } else {
      copyFileSync(srcFile, destFile);
    }
    if (ensureExecutable) {
      try { fs.chmodSync(destFile, 0o755); } catch { }
    }
    return { method: 'copy_fallback', backupAsideFile: null };
  }
}

function syncSinglePluginFile(srcFile, destFile, options = {}) {
  const staged = stagePluginFile(srcFile, destFile, options);
  if (staged.unchanged) {
    return {
      written: false,
      unchanged: true,
      existedBefore: true,
      previousBytes: null,
      size: staged.size,
      sha256: staged.sha256
    };
  }
  try {
    const commitRes = commitStagedPluginFile(staged, options);
    return {
      written: true,
      unchanged: false,
      existedBefore: staged.existedBefore,
      previousBytes: staged.previousBytes,
      method: commitRes.method,
      backupAsideFile: commitRes.backupAsideFile,
      size: staged.size,
      sha256: staged.sha256
    };
  } finally {
    try {
      const unlinkSync = options.fsOps && typeof options.fsOps.unlinkSync === 'function' ? options.fsOps.unlinkSync : fs.unlinkSync;
      const existsSync = options.fsOps && typeof options.fsOps.existsSync === 'function' ? options.fsOps.existsSync : fs.existsSync;
      if (staged.tmpFile && existsSync(staged.tmpFile)) unlinkSync(staged.tmpFile);
    } catch { }
  }
}

function findPluginTempResidues(dirPath, baseDir = dirPath, acc = []) {
  if (!dirPath || !fs.existsSync(dirPath)) return acc;
  try {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, ent.name);
      if (ent.isDirectory()) {
        findPluginTempResidues(full, baseDir, acc);
      } else if (TEMP_RESIDUE_FILE_RE.test(ent.name)) {
        acc.push(path.relative(baseDir, full).replace(/\\/g, '/'));
      }
    }
  } catch { }
  return acc;
}

function cleanupPluginTempResidue(dirPath, options = {}) {
  const result = { tempRemoved: 0, backupRemoved: 0, lockedBackups: 0 };
  if (!dirPath || !fs.existsSync(dirPath)) return result;
  const fsOps = options.fsOps || fs;
  const unlinkSync = typeof fsOps.unlinkSync === 'function' ? fsOps.unlinkSync : fs.unlinkSync;
  const walk = (cur) => {
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (TEMP_RESIDUE_FILE_RE.test(ent.name)) {
        try {
          unlinkSync(full);
          result.tempRemoved += 1;
        } catch { }
      } else if (BACKUP_ASIDE_FILE_RE.test(ent.name)) {
        try {
          unlinkSync(full);
          result.backupRemoved += 1;
        } catch {
          result.lockedBackups += 1;
        }
      }
    }
  };
  walk(dirPath);
  return result;
}

function normalizeExtractedSemver(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const parsed = parseSemver(raw.trim());
  if (!parsed) return null;
  return parsed.prerelease
    ? `${parsed.major}.${parsed.minor}.${parsed.patch}-${parsed.prerelease}`
    : `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

function extractVersionFromRendererText(snippet) {
  if (!snippet || typeof snippet !== 'string') return null;
  const patterns = [
    /\bconst\s+METER_VERSION\s*=\s*['"]v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)['"]/,
    /\bMETER_VERSION\s*[:=]\s*['"]v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)['"]/,
    /\bconst\s+METER_RENDERER_VERSION\s*=\s*['"]v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)['"]/,
    /\bconst\s+METER_DISPLAY_VERSION\s*=\s*['"]v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)['"]/
  ];
  for (const re of patterns) {
    const m = snippet.match(re);
    if (m && m[1]) {
      const norm = normalizeExtractedSemver(m[1]);
      if (norm) return norm;
    }
  }
  return null;
}

function extractRendererBundleVersion(rendererPath) {
  if (!rendererPath) return null;
  let fd = null;
  try {
    const st = fs.statSync(rendererPath);
    if (!st.isFile() || st.size <= 0) return null;
    fd = fs.openSync(rendererPath, 'r');
    const headLen = Math.min(st.size, 16384);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = fs.readSync(fd, headBuf, 0, headLen, 0);
    if (headRead > 0) {
      const headVer = extractVersionFromRendererText(headBuf.subarray(0, headRead).toString('utf8'));
      if (headVer) return headVer;
    }
    if (st.size > headLen) {
      const tailLen = Math.min(st.size - headLen, 16384);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, st.size - tailLen);
      if (tailRead > 0) {
        const tailVer = extractVersionFromRendererText(tailBuf.subarray(0, tailRead).toString('utf8'));
        if (tailVer) return tailVer;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { }
    }
  }
}

function isAllZeroFilePrefix(filePath, sampleBytes = 64) {
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return false;
    const len = Math.min(st.size, sampleBytes);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, len, 0);
    if (bytesRead <= 0) return false;
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] !== 0) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { }
    }
  }
}

function inspectNativePluginIntegrity(pluginDirInput, options = {}) {
  const pluginDir = pluginDirInput ? path.resolve(String(pluginDirInput)) : resolveNativePluginDir(options);
  const missingFiles = [];
  const mismatchedFiles = [];
  const reasons = [];
  let pluginVersion = null;
  let packageVersion = null;
  let markerVersion = null;
  let rendererVersion = null;
  let markerData = null;

  if (!pluginDir || !fs.existsSync(pluginDir)) {
    return {
      healthy: false,
      repairNeeded: true,
      pluginDir,
      pluginVersion: null,
      packageVersion: null,
      markerVersion: null,
      rendererVersion: null,
      missingFiles: ['plugin.json'],
      mismatchedFiles: [],
      tempResidues: [],
      reasons: ['plugin_dir_missing']
    };
  }

  const requiredFiles = Array.isArray(options.requiredFiles) && options.requiredFiles.length > 0
    ? options.requiredFiles
    : REQUIRED_NATIVE_PLUGIN_FILES;
  const missingSet = new Set();
  for (const rel of requiredFiles) {
    const full = path.join(pluginDir, rel);
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size <= 0) {
        missingSet.add(rel);
      }
    } catch {
      missingSet.add(rel);
    }
  }
  for (const rel of missingSet) missingFiles.push(rel);
  if (missingFiles.length > 0) {
    reasons.push(`missing_or_empty_files:${missingFiles.length}`);
  }

  const tempResidues = findPluginTempResidues(pluginDir);
  if (tempResidues.length > 0) {
    reasons.push(`temp_residue_files:${tempResidues.length}`);
  }

  const readJsonVersion = (relPath) => {
    const full = path.join(pluginDir, relPath);
    if (!fs.existsSync(full)) return { exists: false, version: null, data: null, invalidJson: false };
    try {
      const parsed = parseJsonText(fs.readFileSync(full, 'utf8'));
      const ver = normalizeExtractedSemver(parsed?.version);
      return { exists: true, version: ver, data: parsed, invalidJson: false };
    } catch {
      return { exists: true, version: null, data: null, invalidJson: true };
    }
  };

  const pluginJsonInfo = readJsonVersion('plugin.json');
  pluginVersion = pluginJsonInfo.version;
  if (pluginJsonInfo.invalidJson) reasons.push('invalid_plugin_json');

  const pkgJsonInfo = readJsonVersion('package.json');
  packageVersion = pkgJsonInfo.version;
  if (pkgJsonInfo.invalidJson) reasons.push('invalid_package_json');

  const markerInfo = readJsonVersion(NATIVE_PLUGIN_MARKER_FILE);
  markerVersion = markerInfo.version;
  markerData = markerInfo.data;
  if (markerInfo.invalidJson) reasons.push('invalid_marker_json');

  const mismatchedSet = new Set();
  const rendererPath = path.join(pluginDir, 'meter-renderer.js');
  if (fs.existsSync(rendererPath)) {
    if (isAllZeroFilePrefix(rendererPath)) {
      mismatchedSet.add('meter-renderer.js');
      reasons.push('renderer_zero_bytes');
    } else {
      rendererVersion = extractRendererBundleVersion(rendererPath);
    }
  }

  const anchorVersion = pluginVersion || packageVersion || markerVersion;
  const coreTripletAligned = Boolean(
    missingFiles.length === 0
    && tempResidues.length === 0
    && !pluginJsonInfo.invalidJson
    && !pkgJsonInfo.invalidJson
    && !markerInfo.invalidJson
    && !mismatchedSet.has('meter-renderer.js')
    && pluginVersion
    && packageVersion
    && rendererVersion
    && compareVersions(pluginVersion, packageVersion) === 0
    && compareVersions(rendererVersion, pluginVersion) === 0
  );
  let markerReconciled = false;
  if (
    coreTripletAligned
    && options.autoReconcileStaleMarker === true
    && (!markerInfo.exists || !markerVersion || compareVersions(pluginVersion, markerVersion) !== 0)
  ) {
    const freshDigests = {};
    let allRequiredReadable = true;
    for (const rel of requiredFiles) {
      const cleanRel = String(rel).replace(/\\/g, '/');
      const full = path.join(pluginDir, rel);
      try {
        const buf = fs.readFileSync(full);
        freshDigests[cleanRel] = {
          size: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex')
        };
      } catch {
        allRequiredReadable = false;
        break;
      }
    }
    if (allRequiredReadable) {
      const expectedName = resolveExpectedPluginName(pluginDir, pluginJsonInfo.data?.name) || path.basename(pluginDir);
      const nextMarkerPayload = {
        managedBy: 'antigravity-context-viewer',
        edition: 'native-plugin',
        pluginName: expectedName,
        version: pluginVersion,
        rendererVersion,
        installedAt: markerData?.installedAt || new Date().toISOString(),
        reconciledAt: new Date().toISOString(),
        ...(markerVersion ? { reconciledFromVersion: markerVersion } : {}),
        digestCoverage: 'complete',
        fileDigests: freshDigests
      };
      const markerFullPath = path.join(pluginDir, NATIVE_PLUGIN_MARKER_FILE);
      try {
        writeFileAtomicSync(markerFullPath, JSON.stringify(nextMarkerPayload, null, 2) + '\n', options);
        markerVersion = pluginVersion;
        markerData = nextMarkerPayload;
        markerReconciled = true;
      } catch { }
    }
  }

  if (pluginVersion && packageVersion && compareVersions(pluginVersion, packageVersion) !== 0) {
    reasons.push(`version_mismatch:plugin=${pluginVersion},package=${packageVersion}`);
  }
  if (pluginVersion && markerVersion && compareVersions(pluginVersion, markerVersion) !== 0) {
    reasons.push(`version_mismatch:plugin=${pluginVersion},marker=${markerVersion}`);
  }
  if (!pluginVersion && packageVersion && markerVersion && compareVersions(packageVersion, markerVersion) !== 0) {
    reasons.push(`version_mismatch:package=${packageVersion},marker=${markerVersion}`);
  }
  if (anchorVersion && rendererVersion && compareVersions(rendererVersion, anchorVersion) !== 0) {
    mismatchedSet.add('meter-renderer.js');
    reasons.push(`renderer_version_mismatch:renderer=${rendererVersion},plugin=${anchorVersion}`);
  }
  const markerRendererVersion = normalizeExtractedSemver(markerData?.rendererVersion);
  if (markerRendererVersion && rendererVersion && compareVersions(rendererVersion, markerRendererVersion) !== 0) {
    mismatchedSet.add('meter-renderer.js');
    reasons.push(`marker_renderer_mismatch:renderer=${rendererVersion},markerRenderer=${markerRendererVersion}`);
  }

  const digests = markerData && typeof markerData.fileDigests === 'object' && markerData.fileDigests !== null && !Array.isArray(markerData.fileDigests)
    ? markerData.fileDigests
    : null;
  const requireCompleteDigests = Boolean(digests || markerData?.digestCoverage === 'complete');
  if (requireCompleteDigests) {
    let missingDigestCount = 0;
    for (const rawReqRel of requiredFiles) {
      const reqRel = String(rawReqRel).replace(/\\/g, '/');
      const expected = digests ? digests[reqRel] : null;
      const expectedSize = Number(expected?.size);
      const expectedSha = typeof expected?.sha256 === 'string' ? expected.sha256.trim().toLowerCase() : '';
      const validEntry = Boolean(
        expected
        && typeof expected === 'object'
        && Number.isInteger(expectedSize)
        && expectedSize > 0
        && /^[0-9a-f]{64}$/.test(expectedSha)
      );
      if (!validEntry) {
        mismatchedSet.add(reqRel);
        missingDigestCount += 1;
      }
    }
    if (missingDigestCount > 0) {
      reasons.push(`incomplete_file_digests:${missingDigestCount}`);
    }
  }
  if (digests) {
    let digestMismatchCount = 0;
    for (const [rawRel, expected] of Object.entries(digests)) {
      if (!expected || typeof expected !== 'object') continue;
      const rel = String(rawRel).replace(/\\/g, '/');
      if (!rel || rel.startsWith('/') || rel.includes('..')) continue;
      const full = path.join(pluginDir, rel);
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        if (!missingSet.has(rel)) {
          missingSet.add(rel);
          missingFiles.push(rel);
        }
        continue;
      }
      if (!st.isFile()) {
        if (!missingSet.has(rel)) {
          missingSet.add(rel);
          missingFiles.push(rel);
        }
        continue;
      }
      const expectedSize = Number(expected.size);
      if (Number.isFinite(expectedSize) && expectedSize >= 0 && st.size !== expectedSize) {
        mismatchedSet.add(rel);
        digestMismatchCount += 1;
        continue;
      }
      const expectedSha = typeof expected.sha256 === 'string' ? expected.sha256.trim().toLowerCase() : '';
      if (expectedSha && /^[0-9a-f]{64}$/.test(expectedSha)) {
        try {
          const actualSha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          if (actualSha !== expectedSha) {
            mismatchedSet.add(rel);
            digestMismatchCount += 1;
          }
        } catch {
          mismatchedSet.add(rel);
          digestMismatchCount += 1;
        }
      }
    }
    if (digestMismatchCount > 0) {
      reasons.push(`digest_mismatch:${digestMismatchCount}`);
    }
    if (missingFiles.length > 0 && !reasons.some(r => r.startsWith('missing_or_empty_files:'))) {
      reasons.push(`missing_or_empty_files:${missingFiles.length}`);
    }
  }

  for (const rel of mismatchedSet) mismatchedFiles.push(rel);

  const healthy = reasons.length === 0 && missingFiles.length === 0 && mismatchedFiles.length === 0 && tempResidues.length === 0;
  return {
    healthy,
    repairNeeded: !healthy,
    ...(markerReconciled ? { markerReconciled: true } : {}),
    pluginDir,
    pluginVersion,
    packageVersion,
    markerVersion,
    rendererVersion,
    missingFiles,
    mismatchedFiles,
    tempResidues,
    reasons
  };
}

function ensurePluginManifestName(pluginDir, expectedName, rollbackList = null, options = {}) {
  if (!expectedName) return { changed: false };
  const manifestPath = path.join(pluginDir, 'plugin.json');
  if (!fs.existsSync(manifestPath)) return { changed: false };
  const rawBefore = fs.readFileSync(manifestPath);
  const manifest = parseJsonText(rawBefore);
  if (!manifest || typeof manifest !== 'object') return { changed: false };
  if (manifest.name !== expectedName) {
    if (Array.isArray(rollbackList)) {
      rollbackList.push({ destFile: manifestPath, existedBefore: true, previousBytes: rawBefore });
    }
    manifest.name = expectedName;
    const outBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    writeFileAtomicSync(manifestPath, outBuf, options);
    return {
      changed: true,
      size: outBuf.length,
      sha256: crypto.createHash('sha256').update(outBuf).digest('hex')
    };
  }
  return { changed: false };
}

function resolveExpectedPluginName(pluginDir, explicitName) {
  const cleanExplicit = String(explicitName || '').trim();
  if (cleanExplicit) return cleanExplicit;
  const base = path.basename(path.resolve(String(pluginDir || ''))).toLowerCase();
  if (base === LEGACY_PLUGIN_FOLDER_NAME) return LEGACY_PLUGIN_FOLDER_NAME;
  if (base === PLUGIN_FOLDER_NAME) return PLUGIN_FOLDER_NAME;
  return null;
}

function validateSingleRequiredSourceFile(resolvedPath) {
  let st;
  try {
    st = fs.lstatSync(resolvedPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, reason: 'missing' };
    }
    return { ok: false, reason: 'unreadable', error: err };
  }
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, reason: 'not_regular_file' };
  }
  if (st.size <= 0) {
    return { ok: false, reason: 'empty_file' };
  }
  try {
    fs.accessSync(resolvedPath, fs.constants.R_OK);
    const buf = fs.readFileSync(resolvedPath);
    if (!Buffer.isBuffer(buf) || buf.length <= 0 || buf.length !== st.size) {
      return { ok: false, reason: 'empty_file' };
    }
    return {
      ok: true,
      size: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex')
    };
  } catch (err) {
    return { ok: false, reason: 'unreadable', error: err };
  }
}

function preflightRequiredNativeSourceFiles(sourceDir, options = {}) {
  const requiredFiles = Array.isArray(options.requiredFiles) && options.requiredFiles.length > 0
    ? options.requiredFiles
    : REQUIRED_NATIVE_PLUGIN_FILES;
  const sameTargetDir = options.sameTargetDir === true;
  const missingFiles = [];
  const invalidFiles = [];
  const failedFiles = [];
  const resolvedMap = new Map();

  for (const rawRel of requiredFiles) {
    const rel = String(rawRel).replace(/\\/g, '/');
    const resolvedPath = sameTargetDir
      ? path.join(sourceDir, rel)
      : resolveNativeSourceFile(sourceDir, rel);
    const check = validateSingleRequiredSourceFile(resolvedPath);
    if (!check.ok) {
      if (check.reason === 'missing') missingFiles.push(rel);
      else invalidFiles.push(rel);
      failedFiles.push(rel);
      continue;
    }
    resolvedMap.set(rel, {
      path: resolvedPath,
      size: check.size,
      sha256: check.sha256
    });
  }

  if (failedFiles.length > 0) {
    const err = new Error(
      `安装包缺少或包含无效的必需插件文件 (${failedFiles.length}): ${failedFiles.join(', ')}`
    );
    err.code = NATIVE_PLUGIN_REQUIRED_FILES_INVALID;
    err.missingRequiredFiles = missingFiles;
    err.invalidRequiredFiles = invalidFiles;
    err.failedRequiredFiles = failedFiles;
    throw err;
  }

  return resolvedMap;
}

function verifyCommittedRequiredPluginFiles(pluginDir, expectedDigests, requiredFiles = REQUIRED_NATIVE_PLUGIN_FILES) {
  const missingFiles = [];
  const mismatchedFiles = [];
  const failedFiles = [];
  const digestsObj = expectedDigests && typeof expectedDigests === 'object' ? expectedDigests : {};

  for (const rawRel of requiredFiles) {
    const rel = String(rawRel).replace(/\\/g, '/');
    const expected = digestsObj[rel];
    const expectedSize = Number(expected?.size);
    const expectedSha = typeof expected?.sha256 === 'string' ? expected.sha256.trim().toLowerCase() : '';
    if (!expected || !Number.isInteger(expectedSize) || expectedSize <= 0 || !/^[0-9a-f]{64}$/.test(expectedSha)) {
      mismatchedFiles.push(rel);
      failedFiles.push(rel);
      continue;
    }
    const full = path.join(pluginDir, rel);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      missingFiles.push(rel);
      failedFiles.push(rel);
      continue;
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
      missingFiles.push(rel);
      failedFiles.push(rel);
      continue;
    }
    let buf;
    try {
      buf = fs.readFileSync(full);
    } catch {
      mismatchedFiles.push(rel);
      failedFiles.push(rel);
      continue;
    }
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
    if (buf.length !== expectedSize || actualSha !== expectedSha) {
      mismatchedFiles.push(rel);
      failedFiles.push(rel);
    }
  }

  if (failedFiles.length > 0) {
    const err = new Error(
      `插件目标目录写入后完整性核验失败 (${failedFiles.length}): ${failedFiles.join(', ')}`
    );
    err.code = NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED;
    err.missingRequiredFiles = missingFiles;
    err.mismatchedRequiredFiles = mismatchedFiles;
    err.failedRequiredFiles = failedFiles;
    throw err;
  }

  return true;
}

function verifyInstalledPluginIntegrity(pluginDir) {
  for (const rel of REQUIRED_NATIVE_PLUGIN_FILES) {
    const full = path.join(pluginDir, rel);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      const err = new Error(`新插件目录校验失败，缺少必需文件: ${rel}`);
      err.code = NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED;
      throw err;
    }
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
      const err = new Error(`新插件目录校验失败，必需文件无效或为空: ${rel}`);
      err.code = NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED;
      throw err;
    }
  }
  const markerFull = path.join(pluginDir, NATIVE_PLUGIN_MARKER_FILE);
  if (!fs.existsSync(markerFull) || fs.statSync(markerFull).size <= 0) {
    const err = new Error(`新插件目录校验失败，缺少关键文件: ${NATIVE_PLUGIN_MARKER_FILE}`);
    err.code = NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED;
    throw err;
  }
  const manifest = parseJsonText(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  if (!manifest || !String(manifest.name || '').trim()) {
    const err = new Error('新插件目录校验失败，plugin.json 缺少有效的 name 字段');
    err.code = NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED;
    throw err;
  }
  const integrity = inspectNativePluginIntegrity(pluginDir, { autoReconcileStaleMarker: false });
  if (!integrity.healthy) {
    const err = new Error(`新插件目录完整性自检失败: ${integrity.reasons.join(', ') || 'unknown'}`);
    err.code = NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED;
    err.integrity = integrity;
    throw err;
  }
  return true;
}

function isPathInsideOrEqual(candidatePath, baseDir, platform = process.platform) {
  const normBase = path.resolve(String(baseDir || ''));
  const normCand = path.resolve(String(candidatePath || ''));
  const cmpBase = platform === 'win32' ? normBase.toLowerCase() : normBase;
  const cmpCand = platform === 'win32' ? normCand.toLowerCase() : normCand;
  if (cmpCand === cmpBase) return true;
  const sep = cmpBase.endsWith(path.sep) ? '' : path.sep;
  return cmpCand.startsWith(cmpBase + sep);
}

function resolveSameVolumeStagingParent(legacyPluginDir, platform = process.platform) {
  const resolvedLegacy = path.resolve(String(legacyPluginDir || ''));
  const pluginsDir = path.dirname(resolvedLegacy);
  const parentOfPlugins = path.dirname(pluginsDir);
  if (!parentOfPlugins || sameDir(parentOfPlugins, pluginsDir, platform)) {
    return null;
  }
  const candidate = path.join(parentOfPlugins, '.ag-plugin-migration-staging');
  if (isPathInsideOrEqual(candidate, pluginsDir, platform)) {
    return null;
  }
  return candidate;
}

function createExclusiveDirectory(parentDir, prefix, fsOps = {}) {
  const mkdirSync = typeof fsOps.mkdirSync === 'function' ? fsOps.mkdirSync : fs.mkdirSync;
  mkdirSync(parentDir, { recursive: true });
  for (let attempt = 0; attempt < 24; attempt++) {
    const uniqueName = `${prefix}-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const candidate = path.join(parentDir, uniqueName);
    try {
      mkdirSync(candidate);
      return candidate;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  const exhaustedErr = new Error(`无法在 ${parentDir} 创建独占临时目录`);
  exhaustedErr.code = 'EEXIST';
  throw exhaustedErr;
}

function allocateUniqueBackupPath(backupBase, folderPrefix, stamp, fsOps = {}) {
  const mkdirSync = typeof fsOps.mkdirSync === 'function' ? fsOps.mkdirSync : fs.mkdirSync;
  const existsSync = typeof fsOps.existsSync === 'function' ? fsOps.existsSync : fs.existsSync;
  mkdirSync(backupBase, { recursive: true });
  const baseCandidate = path.join(backupBase, `${folderPrefix}-${stamp}`);
  if (!existsSync(baseCandidate)) {
    return baseCandidate;
  }
  for (let attempt = 0; attempt < 24; attempt++) {
    const candidate = path.join(
      backupBase,
      `${folderPrefix}-${stamp}-${crypto.randomBytes(4).toString('hex')}`
    );
    if (!existsSync(candidate)) {
      return candidate;
    }
  }
  const exhaustedErr = new Error(`无法在 ${backupBase} 分配唯一备份路径`);
  exhaustedErr.code = 'EEXIST';
  throw exhaustedErr;
}

function captureDirectoryTreeManifest(rootDir) {
  const entries = new Map();
  const rootStat = fs.lstatSync(rootDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    const err = new Error(`迁移源路径不是普通目录: ${rootDir}`);
    err.code = MIGRATION_BACKUP_VERIFY_FAILED;
    throw err;
  }

  const walk = (curDir) => {
    const dirents = fs.readdirSync(curDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    for (const ent of dirents) {
      const full = path.join(curDir, ent.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        entries.set(rel, {
          rel,
          kind: 'symlink',
          linkTarget: fs.readlinkSync(full)
        });
      } else if (st.isDirectory()) {
        entries.set(rel, {
          rel,
          kind: 'dir'
        });
        walk(full);
      } else if (st.isFile()) {
        const buf = fs.readFileSync(full);
        if (buf.length !== st.size) {
          const err = new Error(`读取迁移文件大小不一致: ${rel}`);
          err.code = MIGRATION_BACKUP_VERIFY_FAILED;
          throw err;
        }
        entries.set(rel, {
          rel,
          kind: 'file',
          size: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex')
        });
      } else {
        const err = new Error(`迁移目录包含不支持校验的特殊文件系统条目: ${rel}`);
        err.code = MIGRATION_BACKUP_VERIFY_FAILED;
        throw err;
      }
    }
  };

  walk(rootDir);
  return entries;
}

function verifyDirectoryTreeAgainstManifest(destDir, sourceManifest) {
  if (!(sourceManifest instanceof Map)) {
    const err = new Error('缺少可比对的源目录清单，无法验证备份完整性');
    err.code = MIGRATION_BACKUP_VERIFY_FAILED;
    throw err;
  }
  let destManifest;
  try {
    destManifest = captureDirectoryTreeManifest(destDir);
  } catch (readErr) {
    const err = new Error(`读取跨卷备份目录进行完整性比对失败: ${readErr?.message || String(readErr)}`);
    err.code = MIGRATION_BACKUP_VERIFY_FAILED;
    err.cause = readErr;
    throw err;
  }

  if (destManifest.size !== sourceManifest.size) {
    const err = new Error(
      `跨卷备份条目数量不一致: 期望 ${sourceManifest.size} 项，实际 ${destManifest.size} 项`
    );
    err.code = MIGRATION_BACKUP_VERIFY_FAILED;
    throw err;
  }

  for (const [rel, expected] of sourceManifest.entries()) {
    const actual = destManifest.get(rel);
    if (!actual) {
      const err = new Error(`跨卷备份缺少条目: ${rel}`);
      err.code = MIGRATION_BACKUP_VERIFY_FAILED;
      throw err;
    }
    if (actual.kind !== expected.kind) {
      const err = new Error(`跨卷备份条目类型不一致 (${rel}): 期望 ${expected.kind}，实际 ${actual.kind}`);
      err.code = MIGRATION_BACKUP_VERIFY_FAILED;
      throw err;
    }
    if (expected.kind === 'file') {
      if (actual.size !== expected.size || actual.sha256 !== expected.sha256) {
        const err = new Error(`跨卷备份文件内容校验不一致: ${rel}`);
        err.code = MIGRATION_BACKUP_VERIFY_FAILED;
        throw err;
      }
    } else if (expected.kind === 'symlink') {
      if (actual.linkTarget !== expected.linkTarget) {
        const err = new Error(`跨卷备份符号链接目标不一致: ${rel}`);
        err.code = MIGRATION_BACKUP_VERIFY_FAILED;
        throw err;
      }
    }
  }

  return true;
}

function tryRemoveEmptyDirBestEffort(dirPath, fsOps = {}) {
  if (!dirPath) return;
  const rmdirSync = typeof fsOps.rmdirSync === 'function' ? fsOps.rmdirSync : fs.rmdirSync;
  try {
    rmdirSync(dirPath);
  } catch { }
}

function stageAndBackupLegacyDirectory({
  legacyPluginDir,
  backupBase,
  stamp,
  explicitDestDir = null,
  platform = process.platform,
  fsOps = {},
  onTx = null
}) {
  const renameSync = typeof fsOps.renameSync === 'function' ? fsOps.renameSync : fs.renameSync;
  const cpSync = typeof fsOps.cpSync === 'function' ? fsOps.cpSync : fs.cpSync;
  const rmSync = typeof fsOps.rmSync === 'function' ? fsOps.rmSync : fs.rmSync;
  const mkdirSync = typeof fsOps.mkdirSync === 'function' ? fsOps.mkdirSync : fs.mkdirSync;
  const existsSync = typeof fsOps.existsSync === 'function' ? fsOps.existsSync : fs.existsSync;

  const resolvedBackupBase = explicitDestDir ? path.dirname(path.resolve(explicitDestDir)) : path.resolve(backupBase);
  const initialBackupDir = explicitDestDir
    ? path.resolve(explicitDestDir)
    : allocateUniqueBackupPath(resolvedBackupBase, LEGACY_PLUGIN_FOLDER_NAME, stamp, fsOps);

  const tx = {
    mode: null,
    stage: 'init',
    ownedPaths: [],
    legacyPluginDir: path.resolve(legacyPluginDir),
    legacyMoved: false,
    sameVolumeStagingParent: null,
    sameVolumeStagingContainer: null,
    sameVolumeStagingDir: null,
    backupTmpContainer: null,
    backupTmpPayloadDir: null,
    backupDir: initialBackupDir,
    verifiedBackupReady: false,
    verifiedBackupPath: null,
    sourceManifest: null,
    cleanupComplete: true,
    cleanupError: null,
    cleanupErrorCode: null,
    retainedStagingPath: null,
    recoveryPath: null
  };
  if (typeof onTx === 'function') {
    onTx(tx);
  }

  mkdirSync(path.dirname(initialBackupDir), { recursive: true });
  tx.stage = 'same_volume_rename';
  try {
    renameSync(tx.legacyPluginDir, initialBackupDir);
    tx.mode = 'same_volume';
    tx.legacyMoved = true;
    tx.verifiedBackupReady = true;
    tx.verifiedBackupPath = initialBackupDir;
    tx.recoveryPath = initialBackupDir;
    tx.stage = 'staged_and_backed_up';
    return tx;
  } catch (renameErr) {
    if (!renameErr || renameErr.code !== 'EXDEV') {
      try { renameErr._migrationTx = tx; } catch { }
      throw renameErr;
    }
  }

  tx.mode = 'cross_volume';
  tx.stage = 'same_volume_stage';
  const stagingParent = resolveSameVolumeStagingParent(tx.legacyPluginDir, platform);
  if (!stagingParent) {
    const stageUnavailableErr = new Error(`无法为旧插件目录创建同卷且位于插件目录外的暂存目录: ${tx.legacyPluginDir}`);
    stageUnavailableErr.code = MIGRATION_STAGING_UNAVAILABLE;
    stageUnavailableErr._migrationTx = tx;
    throw stageUnavailableErr;
  }
  tx.sameVolumeStagingParent = stagingParent;

  let stagingContainer = null;
  try {
    stagingContainer = createExclusiveDirectory(stagingParent, `${LEGACY_PLUGIN_FOLDER_NAME}-stage`, fsOps);
    tx.sameVolumeStagingContainer = stagingContainer;
    tx.ownedPaths.push(stagingContainer);
    const sameVolumeStagingDir = path.join(stagingContainer, LEGACY_PLUGIN_FOLDER_NAME);
    renameSync(tx.legacyPluginDir, sameVolumeStagingDir);
    tx.sameVolumeStagingDir = sameVolumeStagingDir;
    tx.legacyMoved = true;
    tx.recoveryPath = sameVolumeStagingDir;
  } catch (stageErr) {
    if (stagingContainer && existsSync(stagingContainer)) {
      try { rmSync(stagingContainer, { recursive: true, force: true }); } catch { }
    }
    tx.sameVolumeStagingContainer = null;
    tryRemoveEmptyDirBestEffort(stagingParent, fsOps);
    try { stageErr._migrationTx = tx; } catch { }
    throw stageErr;
  }

  try {
    tx.stage = 'cross_volume_manifest';
    tx.sourceManifest = captureDirectoryTreeManifest(tx.sameVolumeStagingDir);

    tx.stage = 'cross_volume_copy';
    const backupTmpContainer = createExclusiveDirectory(resolvedBackupBase, '.ag-migration-backup-tmp', fsOps);
    tx.backupTmpContainer = backupTmpContainer;
    tx.ownedPaths.push(backupTmpContainer);
    const backupTmpPayloadDir = path.join(backupTmpContainer, LEGACY_PLUGIN_FOLDER_NAME);
    tx.backupTmpPayloadDir = backupTmpPayloadDir;

    cpSync(tx.sameVolumeStagingDir, backupTmpPayloadDir, {
      recursive: true,
      force: true,
      verbatimSymlinks: true
    });

    tx.stage = 'cross_volume_verify';
    verifyDirectoryTreeAgainstManifest(backupTmpPayloadDir, tx.sourceManifest);

    tx.stage = 'cross_volume_publish';
    const finalBackupDir = (explicitDestDir && !existsSync(initialBackupDir))
      ? initialBackupDir
      : allocateUniqueBackupPath(resolvedBackupBase, LEGACY_PLUGIN_FOLDER_NAME, stamp, fsOps);
    renameSync(backupTmpPayloadDir, finalBackupDir);

    tx.backupDir = finalBackupDir;
    tx.verifiedBackupPath = finalBackupDir;
    tx.verifiedBackupReady = true;
    tx.backupTmpPayloadDir = null;
    try {
      if (tx.backupTmpContainer && existsSync(tx.backupTmpContainer)) {
        rmSync(tx.backupTmpContainer, { recursive: true, force: true });
      }
    } catch { }
    tx.backupTmpContainer = null;
    tx.stage = 'staged_and_backed_up';
    return tx;
  } catch (backupErr) {
    if (!tx.verifiedBackupReady && tx.backupTmpContainer && existsSync(tx.backupTmpContainer)) {
      try { rmSync(tx.backupTmpContainer, { recursive: true, force: true }); } catch { }
      tx.backupTmpContainer = null;
      tx.backupTmpPayloadDir = null;
    }
    try { backupErr._migrationTx = tx; } catch { }
    throw backupErr;
  }
}

function finalizeCrossVolumeLegacyStaging(tx, fsOps = {}) {
  if (!tx || tx.mode !== 'cross_volume' || !tx.sameVolumeStagingDir) {
    return tx;
  }
  if (!tx.verifiedBackupReady || !tx.verifiedBackupPath) {
    const err = new Error('跨卷备份尚未通过完整性校验，中止清理同卷暂存目录');
    err.code = MIGRATION_BACKUP_NOT_VERIFIED;
    err._migrationTx = tx;
    throw err;
  }

  verifyDirectoryTreeAgainstManifest(tx.verifiedBackupPath, tx.sourceManifest);

  const rmSync = typeof fsOps.rmSync === 'function' ? fsOps.rmSync : fs.rmSync;
  const targetToRemove = tx.sameVolumeStagingContainer || tx.sameVolumeStagingDir;
  tx.stage = 'cleanup_staging';
  try {
    rmSync(targetToRemove, { recursive: true, force: true });
    tx.sameVolumeStagingDir = null;
    tx.sameVolumeStagingContainer = null;
    tx.cleanupComplete = true;
    tx.recoveryPath = tx.verifiedBackupPath;
    tryRemoveEmptyDirBestEffort(tx.sameVolumeStagingParent, fsOps);
  } catch (cleanupErr) {
    tx.cleanupComplete = false;
    tx.cleanupErrorCode = cleanupErr?.code || STAGING_CLEANUP_FAILED;
    tx.cleanupError = cleanupErr?.message || String(cleanupErr);
    tx.retainedStagingPath = tx.sameVolumeStagingDir;
    tx.recoveryPath = tx.verifiedBackupPath;
  }
  return tx;
}

function moveDirectoryOutOfPlugins(srcDir, destDir, fsOps = {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let tx = null;
  try {
    tx = stageAndBackupLegacyDirectory({
      legacyPluginDir: srcDir,
      backupBase: path.dirname(path.resolve(destDir)),
      stamp,
      explicitDestDir: destDir,
      fsOps
    });
    if (tx.mode === 'cross_volume') {
      finalizeCrossVolumeLegacyStaging(tx, fsOps);
    }
    return {
      method: tx.mode === 'same_volume' ? 'rename' : 'cross_volume_staged',
      backupDir: tx.verifiedBackupPath || tx.backupDir,
      verified: tx.verifiedBackupReady,
      cleanupComplete: tx.cleanupComplete,
      recoveryPath: tx.recoveryPath || tx.verifiedBackupPath || tx.backupDir,
      ...(tx.cleanupComplete ? {} : {
        cleanupErrorCode: tx.cleanupErrorCode,
        cleanupError: tx.cleanupError,
        retainedStagingPath: tx.retainedStagingPath
      })
    };
  } catch (err) {
    const failedTx = err?._migrationTx || tx;
    if (failedTx && failedTx.legacyMoved && failedTx.mode === 'cross_volume' && failedTx.sameVolumeStagingDir) {
      if (!fs.existsSync(failedTx.legacyPluginDir)) {
        try {
          fs.renameSync(failedTx.sameVolumeStagingDir, failedTx.legacyPluginDir);
          if (failedTx.sameVolumeStagingContainer && fs.existsSync(failedTx.sameVolumeStagingContainer)) {
            try { fs.rmSync(failedTx.sameVolumeStagingContainer, { recursive: true, force: true }); } catch { }
          }
          tryRemoveEmptyDirBestEffort(failedTx.sameVolumeStagingParent);
        } catch (rbErr) {
          err.rollbackComplete = false;
          err.rollbackErrors = [{ step: 'restore_legacy_dir', code: rbErr?.code || 'ROLLBACK_STEP_FAILED', message: rbErr?.message || String(rbErr) }];
          err.failedRollbackSteps = ['restore_legacy_dir'];
          err.recoveryPath = failedTx.sameVolumeStagingDir;
        }
      }
    }
    throw err;
  }
}

function migrateOfficialConfigPluginEntry(configPath, backupDir, options = {}) {
  if (!configPath || !fs.existsSync(configPath)) {
    return { migrated: false, reason: 'config_not_found', originalRaw: null };
  }
  const originalRaw = fs.readFileSync(configPath, 'utf8');
  let parsed;
  try {
    parsed = parseJsoncText(originalRaw);
  } catch (err) {
    throw new Error(`无法解析宿主配置文件 ${configPath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.plugins || typeof parsed.plugins !== 'object') {
    return { migrated: false, reason: 'no_plugins_section', originalRaw };
  }
  if (!Object.prototype.hasOwnProperty.call(parsed.plugins, LEGACY_PLUGIN_FOLDER_NAME)) {
    return { migrated: false, reason: 'legacy_entry_absent', originalRaw };
  }
  if (backupDir) {
    writeFileAtomicSync(path.join(backupDir, 'config.json.bak'), originalRaw);
  }
  const legacyEntry = parsed.plugins[LEGACY_PLUGIN_FOLDER_NAME];
  const existingNewEntry = parsed.plugins[PLUGIN_FOLDER_NAME];
  const nextEntry = (existingNewEntry && typeof existingNewEntry === 'object') ? { ...existingNewEntry } : {};
  if (legacyEntry && typeof legacyEntry === 'object' && typeof legacyEntry.enabled === 'boolean') {
    nextEntry.enabled = legacyEntry.enabled;
  }
  parsed.plugins[PLUGIN_FOLDER_NAME] = nextEntry;
  delete parsed.plugins[LEGACY_PLUGIN_FOLDER_NAME];
  writeFileAtomicSync(configPath, JSON.stringify(parsed, null, 2) + '\n', options);
  return {
    migrated: true,
    preservedEnabled: typeof nextEntry.enabled === 'boolean' ? nextEntry.enabled : null,
    originalRaw
  };
}

function rewriteLegacyPluginPathReferences({
  legacyPluginDir,
  newPluginDir,
  homeDir,
  stateDir,
  rollbackSnapshots = null,
  fsOps = null,
  throwOnWriteError = false
}) {
  const updatedFiles = [];
  if (!legacyPluginDir || !newPluginDir) return updatedFiles;
  const oldNormWin = legacyPluginDir.replace(/\//g, '\\');
  const newNormWin = newPluginDir.replace(/\//g, '\\');
  const oldNormPosix = legacyPluginDir.replace(/\\/g, '/');
  const newNormPosix = newPluginDir.replace(/\\/g, '/');
  const oldJsonEsc = oldNormWin.replace(/\\/g, '\\\\');
  const newJsonEsc = newNormWin.replace(/\\/g, '\\\\');

  const candidateFiles = [];
  if (homeDir) {
    candidateFiles.push(
      path.join(homeDir, '.gemini', 'settings.json'),
      path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
      path.join(homeDir, '.gemini', 'config', 'mcp_config.json')
    );
  }
  if (stateDir) {
    candidateFiles.push(
      path.join(stateDir, 'launchers', 'launch-config.json'),
      path.join(stateDir, 'launchers', 'mac-launch-config.json'),
      path.join(stateDir, 'launchers', 'shortcut-records.json')
    );
  }

  for (const filePath of candidateFiles) {
    let originalBytes;
    try {
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) continue;
      originalBytes = fs.readFileSync(filePath);
    } catch {
      continue;
    }
    const raw = originalBytes.toString('utf8');
    let next = raw;
    if (next.includes(oldJsonEsc)) next = next.split(oldJsonEsc).join(newJsonEsc);
    if (next.includes(oldNormWin)) next = next.split(oldNormWin).join(newNormWin);
    if (next.includes(oldNormPosix)) next = next.split(oldNormPosix).join(newNormPosix);
    if (next !== raw) {
      if (Array.isArray(rollbackSnapshots)) {
        rollbackSnapshots.push({ filePath, originalBytes });
      }
      try {
        writeFileAtomicSync(filePath, next, { fsOps });
        updatedFiles.push(filePath);
      } catch (err) {
        if (throwOnWriteError) throw err;
      }
    }
  }
  return updatedFiles;
}

function sameDir(a, b, platform = process.platform) {
  const ra = path.resolve(String(a || ''));
  const rb = path.resolve(String(b || ''));
  return platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

const STREAM_HASH_CHUNK_BYTES = 256 * 1024;

function isAlivePid(pid, options = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  const platform = options.platform || process.platform;
  const killFn = typeof options.killFn === 'function' ? options.killFn : ((p, sig) => process.kill(p, sig));
  const execFileSyncFn = typeof options.execFileSyncFn === 'function' ? options.execFileSyncFn : execFileSync;
  try {
    killFn(n, 0);
    return true;
  } catch (err) {
    if (err?.code !== 'EPERM') return false;
    if (platform !== 'win32') return true;
    try {
      const out = String(execFileSyncFn('tasklist.exe', ['/FI', `PID eq ${n}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000
      }) || '');
      const pidRowRe = new RegExp(`^"[^"]*","${n}"`, 'm');
      return pidRowRe.test(out);
    } catch {
      return true;
    }
  }
}

function computeFileSha256Stream(filePath, rawFs = getRawFs(), chunkBytes = STREAM_HASH_CHUNK_BYTES) {
  const effectiveFs = rawFs || getRawFs();
  if (typeof effectiveFs.createReadStream === 'function') {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = effectiveFs.createReadStream(filePath, { highWaterMark: chunkBytes });
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }
  if (
    typeof effectiveFs.openSync === 'function'
    && typeof effectiveFs.readSync === 'function'
    && typeof effectiveFs.closeSync === 'function'
  ) {
    let fd = null;
    try {
      const hash = crypto.createHash('sha256');
      const buf = Buffer.allocUnsafe(chunkBytes);
      fd = effectiveFs.openSync(filePath, 'r');
      let pos = 0;
      while (true) {
        const bytesRead = effectiveFs.readSync(fd, buf, 0, buf.length, pos);
        if (!bytesRead || bytesRead <= 0) break;
        hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      return Promise.resolve(hash.digest('hex'));
    } catch (err) {
      return Promise.reject(err);
    } finally {
      if (fd !== null) {
        try { effectiveFs.closeSync(fd); } catch { }
      }
    }
  }
  try {
    return Promise.resolve(crypto.createHash('sha256').update(effectiveFs.readFileSync(filePath)).digest('hex'));
  } catch (err) {
    return Promise.reject(err);
  }
}

function probeAsarLockReleased(targetAsar, rawFs = getRawFs()) {
  const effectiveFs = rawFs || getRawFs();
  if (!effectiveFs.existsSync(targetAsar)) {
    return { locked: false, exists: false };
  }
  if (typeof effectiveFs.openSync !== 'function' || typeof effectiveFs.closeSync !== 'function') {
    return { locked: false, exists: true };
  }
  let fd = null;
  try {
    fd = effectiveFs.openSync(targetAsar, 'r+');
    return { locked: false, exists: true };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { locked: false, exists: false };
    }
    if (err && LOCK_ERROR_CODES.has(err.code)) {
      return { locked: true, exists: true, code: err.code };
    }
    throw err;
  } finally {
    if (fd !== null) {
      try { effectiveFs.closeSync(fd); } catch { }
    }
  }
}

async function atomicReplaceAsarStreaming(backupPath, targetFile, expectedSha, rawFs = getRawFs()) {
  const effectiveFs = rawFs || getRawFs();
  const targetDir = path.dirname(targetFile);
  const targetBase = path.basename(targetFile);
  const stamp = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpFile = path.join(targetDir, `${targetBase}.ag-restore-${stamp}.tmp`);
  try {
    effectiveFs.copyFileSync(backupPath, tmpFile);
    const tmpSha = await computeFileSha256Stream(tmpFile, effectiveFs);
    if (tmpSha !== expectedSha) {
      const mismatchErr = new Error('Temporary restore archive checksum mismatch');
      mismatchErr.restoreCode = 'backup_checksum_mismatch';
      throw mismatchErr;
    }
    try {
      effectiveFs.renameSync(tmpFile, targetFile);
    } catch (err) {
      if (err && LOCK_ERROR_CODES.has(err.code)) {
        const lockErr = new Error(`Target archive locked: ${targetFile}`);
        lockErr.code = err.code;
        lockErr.asarLocked = true;
        lockErr.restoreCode = 'file_in_use';
        throw lockErr;
      }
      throw err;
    }
    const finalSha = await computeFileSha256Stream(targetFile, effectiveFs);
    if (finalSha !== expectedSha) {
      const verifyErr = new Error('Restored file checksum mismatch');
      verifyErr.restoreCode = 'restore_checksum_mismatch';
      throw verifyErr;
    }
    return expectedSha;
  } finally {
    try {
      if (effectiveFs.existsSync(tmpFile)) effectiveFs.unlinkSync(tmpFile);
    } catch { }
  }
}

function readPendingAsarRestoreState(stateDir, targetAsarPath = null, platform = process.platform) {
  try {
    const p = path.join(stateDir, PENDING_ASAR_RESTORE_FILE);
    if (!fs.existsSync(p)) return null;
    const data = parseJsonText(fs.readFileSync(p, 'utf8'));
    if (!data || typeof data !== 'object' || !data.targetAsar) return null;
    const ageMs = Date.now() - Number(data.scheduledAtMs || 0);
    if (!(ageMs >= 0 && ageMs < 10 * 60 * 1000)) {
      try { fs.unlinkSync(p); } catch { }
      return null;
    }
    if (data.pid && !isAlivePid(data.pid, { platform })) {
      try { fs.unlinkSync(p); } catch { }
      return null;
    }
    if (targetAsarPath && normalizeTargetPathForCompare(data.targetAsar, platform) !== normalizeTargetPathForCompare(targetAsarPath, platform)) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function markManifestRestoredAfterDeferred(manifestPath, targetAsar, targetKey, options = {}) {
  if (!manifestPath || !fs.existsSync(manifestPath)) return;
  const lockFn = typeof options.withFileLockSync === 'function' ? options.withFileLockSync : withFileLockSync;
  try {
    lockFn(manifestPath, () => {
      if (!fs.existsSync(manifestPath)) return;
      const info = parseJsonText(fs.readFileSync(manifestPath, 'utf8'));
      const nowIso = new Date().toISOString();
      const targetCmp = normalizeTargetPathForCompare(targetAsar);
      if (!info.installed || normalizeTargetPathForCompare(info.installed) === targetCmp) {
        info.restoredAt = nowIso;
        info.uninstalled = true;
        info.inPlaceCleaned = false;
        info.restoring = false;
      }
      const key = targetKey || computeAsarTargetKey(targetAsar);
      if (info.targets && typeof info.targets === 'object' && info.targets[key]) {
        info.targets[key] = {
          ...info.targets[key],
          restoredAt: nowIso,
          uninstalled: true,
          inPlaceCleaned: false,
          restoring: false,
          updatedAt: nowIso
        };
      }
      writeFileAtomicSync(manifestPath, JSON.stringify(info, null, 2));
    });
  } catch { }
}

async function runPendingAsarRestoreWorker(payload = {}) {
  const rawFs = payload._rawFs || getRawFs();
  const targetAsar = payload.targetAsar ? path.resolve(String(payload.targetAsar)) : null;
  const backupPath = payload.backupPath ? path.resolve(String(payload.backupPath)) : null;
  const expectedSha256 = String(payload.expectedSha256 || '').trim().toLowerCase();
  const stateDir = payload.stateDir ? path.resolve(String(payload.stateDir)) : getStateDir();
  const manifestPath = payload.manifestPath ? path.resolve(String(payload.manifestPath)) : path.join(stateDir, 'installation.json');
  const maxWaitMs = Math.max(500, Number(payload.maxWaitMs || 5 * 60 * 1000));
  const pollIntervalMs = Math.max(30, Number(payload.pollIntervalMs || 500));
  const pendingStateFile = path.join(stateDir, PENDING_ASAR_RESTORE_FILE);

  const cleanupPendingFile = () => {
    try { if (fs.existsSync(pendingStateFile)) fs.unlinkSync(pendingStateFile); } catch { }
  };

  if (!targetAsar || !backupPath || !expectedSha256) {
    cleanupPendingFile();
    return { ok: false, restored: false, code: 'invalid_payload' };
  }

  let verifiedBackupMeta = null;
  const verifyBackupOnceOrOnChange = async () => {
    if (!rawFs.existsSync(backupPath)) {
      return { ok: false, code: 'backup_missing' };
    }
    let st = null;
    if (typeof rawFs.statSync === 'function') {
      try {
        st = rawFs.statSync(backupPath);
      } catch (err) {
        if (err && err.code === 'ENOENT') return { ok: false, code: 'backup_missing' };
        throw err;
      }
    }
    if (
      verifiedBackupMeta
      && st
      && verifiedBackupMeta.size === st.size
      && verifiedBackupMeta.mtimeMs === st.mtimeMs
    ) {
      return { ok: true, size: verifiedBackupMeta.size, recomputed: false };
    }
    const actualBackupSha = await computeFileSha256Stream(backupPath, rawFs);
    if (actualBackupSha !== expectedSha256) {
      return { ok: false, code: 'backup_checksum_mismatch' };
    }
    verifiedBackupMeta = {
      size: st ? st.size : null,
      mtimeMs: st ? st.mtimeMs : null,
      sha256: actualBackupSha
    };
    return { ok: true, size: verifiedBackupMeta.size, recomputed: true };
  };

  try {
    const initialBackupCheck = await verifyBackupOnceOrOnChange();
    if (!initialBackupCheck.ok) {
      cleanupPendingFile();
      return { ok: false, restored: false, code: initialBackupCheck.code };
    }
  } catch (err) {
    cleanupPendingFile();
    return { ok: false, restored: false, code: 'restore_failed', error: err?.message || String(err) };
  }

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() <= deadline) {
    if (!rawFs.existsSync(backupPath)) {
      cleanupPendingFile();
      return { ok: false, restored: false, code: 'backup_missing' };
    }
    let lockProbe;
    try {
      lockProbe = probeAsarLockReleased(targetAsar, rawFs);
    } catch (err) {
      cleanupPendingFile();
      return { ok: false, restored: false, code: 'restore_failed', error: err?.message || String(err) };
    }
    if (lockProbe.locked) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }

    let backupCheck;
    try {
      backupCheck = await verifyBackupOnceOrOnChange();
    } catch (err) {
      cleanupPendingFile();
      return { ok: false, restored: false, code: 'restore_failed', error: err?.message || String(err) };
    }
    if (!backupCheck.ok) {
      cleanupPendingFile();
      return { ok: false, restored: false, code: backupCheck.code };
    }

    if (lockProbe.exists && rawFs.existsSync(targetAsar)) {
      let shouldHashTarget = true;
      if (backupCheck.size !== null && typeof rawFs.statSync === 'function') {
        try {
          const targetStat = rawFs.statSync(targetAsar);
          if (targetStat.size !== backupCheck.size) {
            shouldHashTarget = false;
          }
        } catch { }
      }
      if (shouldHashTarget) {
        try {
          const currentSha = await computeFileSha256Stream(targetAsar, rawFs);
          if (currentSha === expectedSha256) {
            markManifestRestoredAfterDeferred(manifestPath, targetAsar, payload.targetKey);
            cleanupPendingFile();
            return { ok: true, restored: true, alreadyRestored: true, restoredSha256: expectedSha256 };
          }
        } catch (err) {
          if (err && LOCK_ERROR_CODES.has(err.code)) {
            await new Promise((r) => setTimeout(r, pollIntervalMs));
            continue;
          }
        }
      }
    }

    try {
      if (typeof payload._atomicReplaceFn === 'function') {
        await payload._atomicReplaceFn(backupPath, targetAsar, expectedSha256, rawFs);
      } else {
        await atomicReplaceAsarStreaming(backupPath, targetAsar, expectedSha256, rawFs);
      }
      try {
        const resHelper = path.join(path.dirname(targetAsar), 'bin', 'cli-window-helper.exe');
        if (fs.existsSync(resHelper)) fs.unlinkSync(resHelper);
      } catch { }
      markManifestRestoredAfterDeferred(manifestPath, targetAsar, payload.targetKey);
      cleanupPendingFile();
      return { ok: true, restored: true, restoredSha256: expectedSha256 };
    } catch (err) {
      if (err && (err.asarLocked || LOCK_ERROR_CODES.has(err.code))) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        continue;
      }
      cleanupPendingFile();
      return { ok: false, restored: false, code: err?.restoreCode || 'restore_failed', error: err?.message || String(err) };
    }
  }
  cleanupPendingFile();
  return { ok: false, restored: false, code: 'wait_timeout' };
}

function isAsarVirtualPath(p) {
  return /\.asar(?:[\\/]|$)/i.test(String(p || ''));
}

function isAbsoluteAnyPlatform(p) {
  const s = String(p || '').trim();
  if (!s) return false;
  return path.isAbsolute(s) || path.win32.isAbsolute(s) || path.posix.isAbsolute(s);
}

function isRealDiskDirectory(dirPath) {
  const p = String(dirPath || '').trim();
  if (!p || isAsarVirtualPath(p)) return false;
  try {
    return fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isRealDiskFile(filePath) {
  const p = String(filePath || '').trim();
  if (!p || isAsarVirtualPath(p)) return false;
  try {
    return fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDeferredRestoreTestEnvironment() {
  return process.env.AG_METER_TEST_MODE === '1'
    || process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT);
}

function resolveDeferredRestoreWorkerScript(stateDir, options = {}) {
  const rawScript = String(options.scriptPath || options._scriptPath || __filename).trim();
  if (rawScript && !isAsarVirtualPath(rawScript)) {
    return { ok: true, scriptPath: rawScript, resolvedFromExternal: false };
  }
  const candidates = [];
  if (stateDir) {
    candidates.push(
      path.join(stateDir, 'live-runtime', 'native-plugin-installer.js'),
      path.join(stateDir, 'live-runtime', 'lib', 'native-plugin-installer.js')
    );
  }
  const canProbePluginDir = Boolean(
    options.pluginDir
    || options.homeDir
    || (process.env.AG_METER_PLUGIN_DIR && String(process.env.AG_METER_PLUGIN_DIR).trim())
    || (!isIsolatedTestPath(stateDir) && !isDeferredRestoreTestEnvironment())
  );
  if (canProbePluginDir) {
    try {
      const pluginDir = resolveNativePluginDir(options);
      if (pluginDir) {
        candidates.push(
          path.join(pluginDir, 'native-plugin-installer.js'),
          path.join(pluginDir, 'lib', 'native-plugin-installer.js')
        );
      }
    } catch { }
  }
  for (const cand of candidates) {
    if (isRealDiskFile(cand)) {
      return { ok: true, scriptPath: path.resolve(cand), resolvedFromExternal: true };
    }
  }
  return {
    ok: false,
    scriptPath: rawScript,
    errorCode: 'deferred_script_in_asar',
    error: '未找到可用的外部延迟恢复脚本组件，请重新执行一次插件安装'
  };
}

function resolveDeferredRestoreNodeBin(options = {}) {
  const explicit = typeof options.nodeBin === 'string' && options.nodeBin.trim()
    ? options.nodeBin.trim()
    : (typeof options.nodePath === 'string' && options.nodePath.trim() ? options.nodePath.trim() : '');
  if (explicit) {
    return explicit;
  }
  const candidate = resolveNodePath(null, {
    platform: options.platform || process.platform,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options._existsSync !== undefined ? { _existsSync: options._existsSync } : {}),
    ...(options._execPath !== undefined ? { _execPath: options._execPath } : {}),
    ...(options._isElectron !== undefined ? { _isElectron: options._isElectron } : {}),
    ...(options._probeNodeVersion !== undefined ? { _probeNodeVersion: options._probeNodeVersion } : {}),
    ...(options._execFileSync !== undefined ? { _execFileSync: options._execFileSync } : {})
  });
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.trim();
  }
  return process.execPath;
}

function spawnDeferredWin32Detached(commandLine) {
  const psEscapedCmd = String(commandLine || '').replace(/'/g, "''");
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    `$cmd = '${psEscapedCmd}'`,
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    '$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; ProcessStartupInformation = $si }',
    'if ($res.ReturnValue -ne 0) { throw ("Win32_Process.Create failed: " + $res.ReturnValue) }',
    'Write-Output ("WMI_PID=" + $res.ProcessId)'
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const out = execFileSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle', 'Hidden',
    '-EncodedCommand', encoded
  ], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const m = String(out || '').match(/WMI_PID=(\d+)/);
  return m ? Number(m[1]) : null;
}

function writeWin32FallbackRestoreScript(stateDir, pendingPath, options = {}) {
  const scriptPath = path.join(stateDir, '.pending-asar-restore-worker.ps1');
  const psBody = [
    '$ErrorActionPreference = "Stop"',
    `$pendingPath = ${JSON.stringify(pendingPath)}`,
    'if (-not (Test-Path -LiteralPath $pendingPath)) { exit 0 }',
    '$cfg = Get-Content -LiteralPath $pendingPath -Raw -Encoding UTF8 | ConvertFrom-Json',
    '$target = [string]$cfg.targetAsar',
    '$backup = [string]$cfg.backupPath',
    '$expected = ([string]$cfg.expectedSha256).ToLower()',
    '$manifest = [string]$cfg.manifestPath',
    '$tkey = [string]$cfg.targetKey',
    '$deadline = [DateTime]::UtcNow.AddMinutes(5)',
    '$backupVerified = $false',
    '$backupVerifiedSize = -1',
    '$backupVerifiedTicks = -1',
    'while ([DateTime]::UtcNow -lt $deadline) {',
    '  if (-not (Test-Path -LiteralPath $backup)) { break }',
    '  if (Test-Path -LiteralPath $target) {',
    '    $probeLocked = $false',
    '    $probeStream = $null',
    '    try {',
    '      $probeStream = [System.IO.File]::Open($target, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)',
    '    } catch [System.IO.FileNotFoundException] {',
    '      $probeLocked = $false',
    '    } catch [System.IO.DirectoryNotFoundException] {',
    '      $probeLocked = $false',
    '    } catch {',
    '      $probeLocked = $true',
    '    } finally {',
    '      if ($null -ne $probeStream) { $probeStream.Dispose() }',
    '    }',
    '    if ($probeLocked) {',
    '      Start-Sleep -Milliseconds 500',
    '      continue',
    '    }',
    '  }',
    '  $bItem = Get-Item -LiteralPath $backup',
    '  if (-not $backupVerified -or $bItem.Length -ne $backupVerifiedSize -or $bItem.LastWriteTimeUtc.Ticks -ne $backupVerifiedTicks) {',
    '    $bsha = (Get-FileHash -LiteralPath $backup -Algorithm SHA256).Hash.ToLower()',
    '    if ($bsha -ne $expected) { break }',
    '    $backupVerified = $true',
    '    $backupVerifiedSize = $bItem.Length',
    '    $backupVerifiedTicks = $bItem.LastWriteTimeUtc.Ticks',
    '  }',
    '  $tmp = Join-Path (Split-Path -Parent $target) ((Split-Path -Leaf $target) + ".ag-restore-" + $PID + ".tmp")',
    '  try {',
    '    Copy-Item -LiteralPath $backup -Destination $tmp -Force',
    '    $tsha = (Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash.ToLower()',
    '    if ($tsha -ne $expected) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue; break }',
    '    Move-Item -LiteralPath $tmp -Destination $target -Force',
    '    $fsha = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLower()',
    '    if ($fsha -eq $expected) {',
    '      $helper = Join-Path (Join-Path (Split-Path -Parent $target) "bin") "cli-window-helper.exe"',
    '      if (Test-Path -LiteralPath $helper) { Remove-Item -LiteralPath $helper -Force -ErrorAction SilentlyContinue }',
    '      if ($manifest -and (Test-Path -LiteralPath $manifest)) {',
    '        $mTmp = $null',
    '        try {',
    '          $m = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json',
    '          $nowIso = [DateTime]::UtcNow.ToString("o")',
    '          $m | Add-Member -NotePropertyName restoredAt -NotePropertyValue $nowIso -Force',
    '          $m | Add-Member -NotePropertyName uninstalled -NotePropertyValue $true -Force',
    '          $m | Add-Member -NotePropertyName inPlaceCleaned -NotePropertyValue $false -Force',
    '          $m | Add-Member -NotePropertyName restoring -NotePropertyValue $false -Force',
    '          if ($m.targets -and $tkey -and ($m.targets.PSObject.Properties.Name -contains $tkey)) {',
    '            $m.targets.$tkey | Add-Member -NotePropertyName restoredAt -NotePropertyValue $nowIso -Force',
    '            $m.targets.$tkey | Add-Member -NotePropertyName uninstalled -NotePropertyValue $true -Force',
    '            $m.targets.$tkey | Add-Member -NotePropertyName inPlaceCleaned -NotePropertyValue $false -Force',
    '            $m.targets.$tkey | Add-Member -NotePropertyName restoring -NotePropertyValue $false -Force',
    '          }',
    '          $mTmp = Join-Path (Split-Path -Parent $manifest) ((Split-Path -Leaf $manifest) + ".ag-manifest-" + $PID + ".tmp")',
    '          $jsonText = ($m | ConvertTo-Json -Depth 12) + "`n"',
    '          [System.IO.File]::WriteAllText($mTmp, $jsonText, [System.Text.UTF8Encoding]::new($false))',
    '          Move-Item -LiteralPath $mTmp -Destination $manifest -Force',
    '        } catch {',
    '          if ($mTmp -and (Test-Path -LiteralPath $mTmp)) { Remove-Item -LiteralPath $mTmp -Force -ErrorAction SilentlyContinue }',
    '        }',
    '      }',
    '      break',
    '    }',
    '  } catch {',
    '    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }',
    '    Start-Sleep -Milliseconds 500',
    '  }',
    '}',
    'Remove-Item -LiteralPath $pendingPath -Force -ErrorAction SilentlyContinue',
    'Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue'
  ].join('\r\n');
  writeFileAtomicSync(scriptPath, psBody, { fsOps: options?._fsOps || options?.fsOps });
  return scriptPath;
}

function spawnDeferredAsarRestore(payload, options = {}) {
  if (typeof options._spawnDeferredRestore === 'function') {
    return options._spawnDeferredRestore(payload);
  }
  const platform = options.platform || process.platform;
  const stateDir = payload.stateDir || getStateDir();
  const atomicOpts = { fsOps: options._fsOps || options.fsOps };
  const hasInjectedSpawn = typeof options._spawn === 'function';
  const hasExplicitNodeBin = typeof options.nodeBin === 'string' && options.nodeBin.trim().length > 0;
  const nodeBin = String(resolveDeferredRestoreNodeBin(options) || '').trim();

  if (
    !nodeBin
    || isAsarVirtualPath(nodeBin)
    || ((!hasInjectedSpawn || hasExplicitNodeBin) && !options._existsSync && isAbsoluteAnyPlatform(nodeBin) && !isRealDiskFile(nodeBin))
  ) {
    return {
      ok: false,
      pid: null,
      errorCode: 'deferred_node_missing',
      error: '未找到延迟恢复所需的独立 Node 运行时',
      nodeBin: nodeBin || null
    };
  }

  const resolvedScript = resolveDeferredRestoreWorkerScript(stateDir, options);
  if (!resolvedScript.ok) {
    return {
      ok: false,
      pid: null,
      errorCode: resolvedScript.errorCode,
      error: resolvedScript.error,
      scriptPath: resolvedScript.scriptPath
    };
  }
  const workerScriptPath = resolvedScript.scriptPath;

  fs.mkdirSync(stateDir, { recursive: true });
  const pendingPath = path.join(stateDir, PENDING_ASAR_RESTORE_FILE);
  const record = {
    ...payload,
    scheduledAtMs: Date.now(),
    pid: null
  };
  writeFileAtomicSync(pendingPath, JSON.stringify(record, null, 2), atomicOpts);

  if (
    platform === 'win32'
    && options.useWmi !== false
    && !hasInjectedSpawn
    && (!isDeferredRestoreTestEnvironment() || options.useWmi === true)
  ) {
    try {
      const useStandaloneNode = Boolean(nodeBin && !isElectronExecutable(nodeBin) && isRealDiskFile(nodeBin) && isRealDiskFile(workerScriptPath));
      let cmdLine = '';
      if (useStandaloneNode) {
        cmdLine = `"${nodeBin}" "${workerScriptPath}" --run-pending-asar-restore "${pendingPath}"`;
      } else {
        const psWorker = writeWin32FallbackRestoreScript(stateDir, pendingPath, options);
        cmdLine = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${psWorker}"`;
      }
      const wmiPid = spawnDeferredWin32Detached(cmdLine);
      if (wmiPid) {
        record.pid = wmiPid;
        record.detachedVia = 'wmi';
        try { writeFileAtomicSync(pendingPath, JSON.stringify(record, null, 2), atomicOpts); } catch { }
        return { ok: true, pid: wmiPid, pendingPath, scriptPath: workerScriptPath, detachedVia: 'wmi' };
      }
    } catch { }
  }

  const spawnCwd = isRealDiskDirectory(path.dirname(workerScriptPath))
    ? path.dirname(workerScriptPath)
    : (isRealDiskDirectory(stateDir) ? stateDir : os.tmpdir());
  const spawnEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  let child = null;
  if (hasInjectedSpawn) {
    try {
      child = options._spawn(nodeBin, [workerScriptPath, '--run-pending-asar-restore', pendingPath], {
        cwd: spawnCwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: spawnEnv
      });
      if (child && typeof child.on === 'function') {
        child.on('error', () => {});
      }
    } catch (err) {
      try { fs.unlinkSync(pendingPath); } catch { }
      return {
        ok: false,
        pid: null,
        errorCode: err?.code === 'ENOENT' ? 'deferred_node_missing' : 'deferred_spawn_failed',
        error: err?.message || 'failed_to_spawn_deferred_worker'
      };
    }
  } else {
    try {
      child = spawn(nodeBin, [workerScriptPath, '--run-pending-asar-restore', pendingPath], {
        cwd: spawnCwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: spawnEnv
      });
      if (child && typeof child.on === 'function') {
        child.on('error', () => {});
      }
    } catch (err) {
      try { fs.unlinkSync(pendingPath); } catch { }
      return {
        ok: false,
        pid: null,
        errorCode: err?.code === 'ENOENT' ? 'deferred_node_missing' : 'deferred_spawn_failed',
        error: err?.message || 'failed_to_spawn_deferred_worker'
      };
    }
  }
  if (!child || !child.pid) {
    try { fs.unlinkSync(pendingPath); } catch { }
    return {
      ok: false,
      pid: null,
      errorCode: 'deferred_spawn_failed',
      error: 'failed_to_spawn_deferred_worker'
    };
  }
  record.pid = child.pid;
  try { writeFileAtomicSync(pendingPath, JSON.stringify(record, null, 2), atomicOpts); } catch { }
  try { child.unref(); } catch { }
  return { ok: true, pid: child.pid, pendingPath, scriptPath: workerScriptPath, detachedVia: 'spawn' };
}

function inspectNativeMigrationStatus(options = {}) {
  const rawFs = options._rawFs || getRawFs();
  const platform = options.platform || process.platform;
  const pluginDir = resolveNativePluginDir(options);
  const legacyPluginDir = resolveLegacyPluginDir(pluginDir, options);
  const stateDir = options.stateDir || getStateDir({
    homeDir: options.homeDir,
    platform,
    ...(options.env !== undefined ? { env: options.env } : {})
  });
  const markerPath = path.join(pluginDir, NATIVE_PLUGIN_MARKER_FILE);
  let installedMarker = null;
  try {
    if (fs.existsSync(markerPath)) {
      installedMarker = parseJsonText(fs.readFileSync(markerPath, 'utf8'));
    }
  } catch { }
  const hasSidecarJson = fs.existsSync(path.join(pluginDir, 'sidecars', 'panel', 'sidecar.json'));
  const hasPluginJson = fs.existsSync(path.join(pluginDir, 'plugin.json'));
  const legacyPluginPresent = Boolean(
    legacyPluginDir &&
    !sameDir(legacyPluginDir, pluginDir, platform) &&
    fs.existsSync(path.join(legacyPluginDir, 'plugin.json'))
  );

  let asarPath = null;
  try {
    const findAsarFn = typeof options._findAsarPath === 'function' ? options._findAsarPath : findAsarPath;
    asarPath = findAsarFn(options.customPath || options.asarPath || options.path || null, {
      stateDir,
      homeDir: options.homeDir,
      platform,
      ...(options.localAppData !== undefined ? { localAppData: options.localAppData } : {}),
      ...(options.programFiles !== undefined ? { programFiles: options.programFiles } : {}),
      ...(options.extraCandidates !== undefined ? { extraCandidates: options.extraCandidates } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.useElectronSelf !== undefined ? { useElectronSelf: options.useElectronSelf } : {}),
      ...(options.useRecordedManifest !== undefined ? { useRecordedManifest: options.useRecordedManifest } : {}),
      ...(options._rawFs ? { fs: rawFs } : {})
    });
  } catch { }
  let legacyAsarPatched = false;
  let diskModules = null;
  if (asarPath && rawFs.existsSync(asarPath)) {
    try {
      diskModules = inspectDiskModules(asarPath);
      legacyAsarPatched = Boolean(
        diskModules?.meter ||
        diskModules?.proxy ||
        diskModules?.proxyReady ||
        diskModules?.chinese ||
        diskModules?.chineseReady
      );
    } catch { }
  }

  const pendingRestore = legacyAsarPatched
    ? readPendingAsarRestoreState(stateDir, asarPath, platform)
    : null;

  let legacyAutostartEnabled = false;
  try {
    const autoSt = getAutostartStatus({ homeDir: options.homeDir, platform, exec: options._autostartExec });
    legacyAutostartEnabled = Boolean(autoSt?.enabled);
  } catch { }

  const pluginInstalled = Boolean(hasPluginJson && hasSidecarJson);
  let pluginIntegrity = null;
  if (pluginInstalled) {
    try {
      pluginIntegrity = inspectNativePluginIntegrity(pluginDir, {
        ...options,
        autoReconcileStaleMarker: options.autoReconcileStaleMarker !== false
      });
    } catch { }
    if (pluginIntegrity?.markerReconciled) {
      try {
        if (fs.existsSync(markerPath)) {
          installedMarker = parseJsonText(fs.readFileSync(markerPath, 'utf8'));
        }
      } catch { }
    }
  }

  const resolvedInstalledVersion = (pluginIntegrity && pluginIntegrity.healthy && pluginIntegrity.pluginVersion)
    ? pluginIntegrity.pluginVersion
    : (installedMarker?.version || pluginIntegrity?.pluginVersion || null);

  return {
    ok: true,
    pluginDir,
    legacyPluginDir,
    legacyPluginPresent,
    pluginInstalled,
    installedVersion: resolvedInstalledVersion,
    ...(pluginIntegrity ? { pluginIntegrity } : {}),
    asarPath,
    legacyAsarPatched,
    restoreScheduled: Boolean(pendingRestore),
    pendingRestorePid: pendingRestore?.pid || null,
    legacyAutostartEnabled,
    diskModules,
    stateDir
  };
}

async function restoreLegacyPatchedAsar(options = {}) {
  const rawFs = options._rawFs || getRawFs();
  const status = inspectNativeMigrationStatus(options);
  if (!status.asarPath || !rawFs.existsSync(status.asarPath)) {
    return { ok: true, restored: false, reason: 'asar_not_found' };
  }
  if (!status.legacyAsarPatched) {
    return { ok: true, restored: false, reason: 'already_clean', asarPath: status.asarPath };
  }
  if (
    (process.env.AG_METER_TEST_MODE === '1' || process.env.NODE_ENV === 'test') &&
    options.allowNonIsolatedInTest !== true &&
    !isIsolatedTestPath(status.asarPath)
  ) {
    return { ok: false, blocked: true, reason: 'test_mode_isolated', asarPath: status.asarPath };
  }

  if (options.stopHostGuard !== false) {
    try {
      const hostGuardMod = require('./host-guard');
      const stopGuardFn = typeof options._stopHostGuardDaemon === 'function'
        ? options._stopHostGuardDaemon
        : hostGuardMod.stopHostGuardDaemon;
      if (typeof stopGuardFn === 'function') {
        await stopGuardFn({
          stateDir: status.stateDir,
          homeDir: options.homeDir,
          platform: options.platform || process.platform,
          customPath: status.asarPath,
          asarPath: status.asarPath,
          silent: true,
          ...(typeof options._autostartExec === 'function' ? { exec: options._autostartExec } : {}),
          ...(typeof options._execFileSync === 'function' ? { _execFileSync: options._execFileSync } : {})
        });
      }
    } catch { }
  }

  try {
    const res = await restore({
      path: status.asarPath,
      stateDir: status.stateDir,
      homeDir: options.homeDir,
      platform: options.platform,
      skipPluginUnregistration: true,
      requireVerifiedBackup: true,
      inPlace: false,
      _rawFs: rawFs
    });
    invalidateDiskModulesCache();
    return {
      ok: true,
      restored: true,
      asarPath: status.asarPath,
      restoredSha256: res?.restoredSha256 || null,
      detail: res
    };
  } catch (err) {
    const code = err?.restoreCode || (err?.asarLocked ? 'file_in_use' : 'restore_failed');
    if (code === 'file_in_use' && err?.backupPath && err?.expectedSha256 && options.scheduleAfterExit !== false) {
      const payload = {
        targetAsar: status.asarPath,
        backupPath: err.backupPath,
        expectedSha256: err.expectedSha256,
        stateDir: status.stateDir,
        manifestPath: err.manifestPath || path.join(status.stateDir, 'installation.json'),
        targetKey: err.targetKey || computeAsarTargetKey(status.asarPath)
      };
      const spawned = spawnDeferredAsarRestore(payload, options);
      if (spawned && spawned.ok) {
        return {
          ok: true,
          restored: false,
          scheduledAfterExit: true,
          code: 'scheduled_after_exit',
          asarPath: status.asarPath,
          expectedSha256: err.expectedSha256,
          pid: spawned.pid || null
        };
      }
      return {
        ok: false,
        restored: false,
        locked: true,
        code: 'file_in_use',
        asarPath: status.asarPath,
        error: err.message
      };
    }
    return {
      ok: false,
      restored: false,
      code,
      asarPath: status.asarPath,
      ...(err?.backupHostVer ? { backupHostVer: err.backupHostVer } : {}),
      ...(err?.targetHostVer ? { targetHostVer: err.targetHostVer } : {}),
      error: err.message
    };
  }
}

async function installNativePlugin(options = {}) {
  let sourceDir = path.resolve(String(options.sourceDir || DEFAULT_SOURCE_ROOT));
  if (!fs.existsSync(path.join(sourceDir, 'plugin.json')) && fs.existsSync(path.join(sourceDir, '..', 'plugin.json'))) {
    sourceDir = path.resolve(sourceDir, '..');
  }
  const pluginDir = resolveNativePluginDir(options);
  const legacyPluginDir = resolveLegacyPluginDir(pluginDir, options);
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const stateDir = options.stateDir || getStateDir();
  const officialConfigPath = options.configPath
    ? path.resolve(String(options.configPath))
    : (process.env.AG_OFFICIAL_CONFIG_PATH
      ? path.resolve(String(process.env.AG_OFFICIAL_CONFIG_PATH))
      : path.join(homeDir, '.gemini', 'config', 'config.json'));

  if (
    (process.env.AG_METER_TEST_MODE === '1' || process.env.NODE_ENV === 'test') &&
    options.allowNonIsolatedInTest !== true &&
    !isIsolatedTestPath(pluginDir)
  ) {
    throw new Error(`测试模式禁止写入非隔离原生插件目录: ${pluginDir}`);
  }

  const shouldMigrateLegacy = Boolean(
    options.skipLegacyFolderMigration !== true &&
    legacyPluginDir &&
    !sameDir(legacyPluginDir, pluginDir, platform) &&
    !sameDir(legacyPluginDir, sourceDir, platform) &&
    fs.existsSync(legacyPluginDir)
  );
  if (shouldMigrateLegacy) {
    if (fs.existsSync(path.join(legacyPluginDir, '.git'))) {
      throw new Error(`检测到旧插件目录包含 .git 仓库，已中止迁移安装以防误动源码目录: ${legacyPluginDir}`);
    }
    if (!hasManagedPluginMarker(legacyPluginDir)) {
      throw new Error(`检测到旧插件目录缺少受管标记 (${NATIVE_PLUGIN_MARKER_FILE})，拒绝自动移动，请先手动备份并移走: ${legacyPluginDir}`);
    }
  }

  const targetExistedBefore = fs.existsSync(pluginDir);
  const isSameSourceAndTarget = sameDir(sourceDir, pluginDir, platform);
  const fsOps = options._fsOps || options.fsOps;
  const copiedFiles = [];
  const writtenFiles = [];
  const unchangedFiles = [];
  const skippedMissing = [];
  const rollbackEntries = [];
  const fileDigests = {};
  const requiredSet = new Set(REQUIRED_NATIVE_PLUGIN_FILES);
  const expectedPluginName = resolveExpectedPluginName(pluginDir, options.pluginName);
  let migrationTx = null;
  let configMigration = { migrated: false, originalRaw: null };
  let rewrittenPathRefs = [];
  const rewrittenPathSnapshots = [];

  preflightRequiredNativeSourceFiles(sourceDir, {
    sameTargetDir: isSameSourceAndTarget
  });

  const buildManifestBytesWithExpectedName = (srcManifestPath) => {
    if (!expectedPluginName || !fs.existsSync(srcManifestPath)) return null;
    try {
      const rawBuf = fs.readFileSync(srcManifestPath);
      const parsed = parseJsonText(rawBuf);
      if (parsed && typeof parsed === 'object' && parsed.name !== expectedPluginName) {
        parsed.name = expectedPluginName;
        return Buffer.from(JSON.stringify(parsed, null, 2) + '\n', 'utf8');
      }
    } catch { }
    return null;
  };

  try {
    if (!isSameSourceAndTarget) {
      fs.mkdirSync(pluginDir, { recursive: true });
      cleanupPluginTempResidue(pluginDir, { fsOps });

      const phase1Files = NATIVE_PLUGIN_FILES.filter(rel => !HOST_RELOAD_TRIGGER_SET.has(rel));
      const phase2Files = HOST_RELOAD_TRIGGER_FILES.filter(rel => NATIVE_PLUGIN_FILES.includes(rel));

      for (const rel of phase1Files) {
        const srcFile = resolveNativeSourceFile(sourceDir, rel);
        const needDigest = requiredSet.has(rel);
        if (needDigest) {
          const liveCheck = validateSingleRequiredSourceFile(srcFile);
          if (!liveCheck.ok) {
            const missingErr = new Error(`写入阶段检测到必需插件文件不可用: ${rel}`);
            missingErr.code = NATIVE_PLUGIN_REQUIRED_FILES_INVALID;
            missingErr.missingRequiredFiles = liveCheck.reason === 'missing' ? [rel] : [];
            missingErr.invalidRequiredFiles = liveCheck.reason === 'missing' ? [] : [rel];
            missingErr.failedRequiredFiles = [rel];
            throw missingErr;
          }
        } else if (!fs.existsSync(srcFile)) {
          skippedMissing.push(rel);
          continue;
        }
        const destFile = path.join(pluginDir, rel);
        const syncRes = syncSinglePluginFile(srcFile, destFile, {
          fsOps,
          platform,
          ensureExecutable: rel.endsWith('.sh'),
          recordRollback: targetExistedBefore,
          computeDigest: needDigest
        });
        if (syncRes.written) {
          writtenFiles.push(rel);
          if (targetExistedBefore) {
            rollbackEntries.push({
              destFile,
              existedBefore: syncRes.existedBefore,
              previousBytes: syncRes.previousBytes
            });
          }
        } else {
          unchangedFiles.push(rel);
        }
        if (needDigest && syncRes.sha256) {
          fileDigests[rel] = { size: syncRes.size, sha256: syncRes.sha256 };
        }
        copiedFiles.push(rel);
      }

      const winHelperRel = 'scripts/cli-window-helper.exe';
      const winHelperSrc = path.join(sourceDir, winHelperRel);
      if (fs.existsSync(winHelperSrc)) {
        const winHelperDest = path.join(pluginDir, winHelperRel);
        try {
          const helperSync = syncSinglePluginFile(winHelperSrc, winHelperDest, {
            fsOps,
            platform,
            ensureExecutable: false,
            recordRollback: targetExistedBefore
          });
          if (helperSync.written) {
            writtenFiles.push(winHelperRel);
            if (targetExistedBefore) {
              rollbackEntries.push({
                destFile: winHelperDest,
                existedBefore: helperSync.existedBefore,
                previousBytes: helperSync.previousBytes
              });
            }
          } else {
            unchangedFiles.push(winHelperRel);
          }
          copiedFiles.push(winHelperRel);
        } catch (copyErr) {
          if (!fs.existsSync(winHelperDest)) {
            throw copyErr;
          }
        }
      }

      try {
        const { installNativeBinary } = require('./native-bin');
        installNativeBinary({ sourceRoot: sourceDir, stateDir, platform });
      } catch { }

      const stagedPhase2 = [];
      let markerStaged = null;
      const markerPath = path.join(pluginDir, NATIVE_PLUGIN_MARKER_FILE);
      try {
        for (const rel of phase2Files) {
          const srcFile = resolveNativeSourceFile(sourceDir, rel);
          const needDigest = requiredSet.has(rel);
          if (needDigest) {
            const liveCheck = validateSingleRequiredSourceFile(srcFile);
            if (!liveCheck.ok) {
              const missingErr = new Error(`暂存阶段检测到必需插件文件不可用: ${rel}`);
              missingErr.code = NATIVE_PLUGIN_REQUIRED_FILES_INVALID;
              missingErr.missingRequiredFiles = liveCheck.reason === 'missing' ? [rel] : [];
              missingErr.invalidRequiredFiles = liveCheck.reason === 'missing' ? [] : [rel];
              missingErr.failedRequiredFiles = [rel];
              throw missingErr;
            }
          } else if (!fs.existsSync(srcFile)) {
            skippedMissing.push(rel);
            continue;
          }
          const destFile = path.join(pluginDir, rel);
          const transformedBytes = rel === 'plugin.json' ? buildManifestBytesWithExpectedName(srcFile) : null;
          const staged = stagePluginFile(srcFile, destFile, {
            fsOps,
            platform,
            ensureExecutable: rel.endsWith('.sh'),
            recordRollback: targetExistedBefore,
            transformedBytes,
            computeDigest: needDigest
          });
          stagedPhase2.push({ rel, staged });
          if (needDigest && staged.sha256) {
            fileDigests[rel] = { size: staged.size, sha256: staged.sha256 };
          }
        }

        const missingDigestRels = REQUIRED_NATIVE_PLUGIN_FILES.filter((reqRel) => {
          const entry = fileDigests[reqRel];
          return !entry || !Number.isInteger(entry.size) || entry.size <= 0 || !/^[0-9a-f]{64}$/.test(String(entry.sha256 || ''));
        });
        if (missingDigestRels.length > 0) {
          const coverageErr = new Error(`必需插件文件摘要覆盖不完整 (${missingDigestRels.length}): ${missingDigestRels.join(', ')}`);
          coverageErr.code = NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED;
          coverageErr.failedRequiredFiles = missingDigestRels;
          throw coverageErr;
        }

        const rendererVersion = extractRendererBundleVersion(path.join(pluginDir, 'meter-renderer.js'));
        const buildMarkerBytes = () => Buffer.from(JSON.stringify({
          managedBy: 'antigravity-context-viewer',
          edition: 'native-plugin',
          pluginName: expectedPluginName || path.basename(pluginDir),
          version: options.version || PROJECT_VERSION,
          ...(rendererVersion ? { rendererVersion } : {}),
          installedAt: new Date().toISOString(),
          sourceDir,
          digestCoverage: 'complete',
          fileDigests
        }, null, 2), 'utf8');
        const markerBytes = buildMarkerBytes();
        markerStaged = stagePluginFile(markerPath, markerPath, {
          fsOps,
          platform,
          ensureExecutable: false,
          recordRollback: targetExistedBefore,
          transformedBytes: markerBytes
        });

        for (const { rel, staged } of stagedPhase2) {
          if (staged.unchanged) {
            unchangedFiles.push(rel);
          } else {
            commitStagedPluginFile(staged, { fsOps, platform });
            writtenFiles.push(rel);
            if (targetExistedBefore) {
              rollbackEntries.push({
                destFile: staged.destFile,
                existedBefore: staged.existedBefore,
                previousBytes: staged.previousBytes
              });
            }
          }
          copiedFiles.push(rel);
        }

        const manifestFixRes = ensurePluginManifestName(pluginDir, expectedPluginName, targetExistedBefore ? rollbackEntries : null, { fsOps });
        let markerNeedsAtomicRefresh = Boolean(manifestFixRes && manifestFixRes.changed);
        if (markerNeedsAtomicRefresh) {
          fileDigests['plugin.json'] = {
            size: manifestFixRes.size,
            sha256: manifestFixRes.sha256
          };
        }

        verifyCommittedRequiredPluginFiles(pluginDir, fileDigests, REQUIRED_NATIVE_PLUGIN_FILES);

        if (markerNeedsAtomicRefresh) {
          const unlinkSync = fsOps && typeof fsOps.unlinkSync === 'function' ? fsOps.unlinkSync : fs.unlinkSync;
          const existsSync = fsOps && typeof fsOps.existsSync === 'function' ? fsOps.existsSync : fs.existsSync;
          if (markerStaged && markerStaged.tmpFile && existsSync(markerStaged.tmpFile)) {
            try { unlinkSync(markerStaged.tmpFile); } catch { }
          }
          const markerExistedBefore = markerStaged ? markerStaged.existedBefore : fs.existsSync(markerPath);
          const markerPrevBytes = markerStaged && markerStaged.previousBytes !== null
            ? markerStaged.previousBytes
            : (targetExistedBefore && markerExistedBefore && fs.existsSync(markerPath) ? fs.readFileSync(markerPath) : null);
          writeFileAtomicSync(markerPath, buildMarkerBytes(), { fsOps });
          if (targetExistedBefore) {
            rollbackEntries.push({
              destFile: markerPath,
              existedBefore: markerExistedBefore,
              previousBytes: markerPrevBytes
            });
          }
        } else if (markerStaged && !markerStaged.unchanged) {
          commitStagedPluginFile(markerStaged, { fsOps, platform });
          if (targetExistedBefore) {
            rollbackEntries.push({
              destFile: markerPath,
              existedBefore: markerStaged.existedBefore,
              previousBytes: markerStaged.previousBytes
            });
          }
        }
      } finally {
        const unlinkSync = fsOps && typeof fsOps.unlinkSync === 'function' ? fsOps.unlinkSync : fs.unlinkSync;
        const existsSync = fsOps && typeof fsOps.existsSync === 'function' ? fsOps.existsSync : fs.existsSync;
        for (const { staged } of stagedPhase2) {
          try {
            if (staged && staged.tmpFile && existsSync(staged.tmpFile)) unlinkSync(staged.tmpFile);
          } catch { }
        }
        try {
          if (markerStaged && markerStaged.tmpFile && existsSync(markerStaged.tmpFile)) unlinkSync(markerStaged.tmpFile);
        } catch { }
      }
    } else {
      ensurePluginManifestName(pluginDir, expectedPluginName, rollbackEntries, { fsOps });
      try {
        const { installNativeBinary } = require('./native-bin');
        installNativeBinary({ sourceRoot: sourceDir, stateDir, platform });
      } catch { }
      for (const rel of REQUIRED_NATIVE_PLUGIN_FILES) {
        const full = path.join(pluginDir, rel);
        const liveCheck = validateSingleRequiredSourceFile(full);
        if (!liveCheck.ok) {
          const missingErr = new Error(`原地安装检测到必需插件文件不可用: ${rel}`);
          missingErr.code = NATIVE_PLUGIN_REQUIRED_FILES_INVALID;
          missingErr.missingRequiredFiles = liveCheck.reason === 'missing' ? [rel] : [];
          missingErr.invalidRequiredFiles = liveCheck.reason === 'missing' ? [] : [rel];
          missingErr.failedRequiredFiles = [rel];
          throw missingErr;
        }
        fileDigests[rel] = {
          size: liveCheck.size,
          sha256: liveCheck.sha256
        };
      }
      verifyCommittedRequiredPluginFiles(pluginDir, fileDigests, REQUIRED_NATIVE_PLUGIN_FILES);
      const markerPath = path.join(pluginDir, NATIVE_PLUGIN_MARKER_FILE);
      const rendererVersion = extractRendererBundleVersion(path.join(pluginDir, 'meter-renderer.js'));
      const markerPayload = {
        managedBy: 'antigravity-context-viewer',
        edition: 'native-plugin',
        pluginName: expectedPluginName || path.basename(pluginDir),
        version: options.version || PROJECT_VERSION,
        ...(rendererVersion ? { rendererVersion } : {}),
        installedAt: new Date().toISOString(),
        sourceDir,
        digestCoverage: 'complete',
        fileDigests
      };
      const markerRes = syncSinglePluginFile(markerPath, markerPath, {
        fsOps,
        platform,
        recordRollback: true,
        transformedBytes: Buffer.from(JSON.stringify(markerPayload, null, 2), 'utf8')
      });
      if (markerRes.written) {
        rollbackEntries.push({
          destFile: markerPath,
          existedBefore: markerRes.existedBefore,
          previousBytes: markerRes.previousBytes
        });
      }
    }

    if (shouldMigrateLegacy) {
      verifyInstalledPluginIntegrity(pluginDir);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupBase = options.migrationBackupDir
        ? path.resolve(String(options.migrationBackupDir))
        : path.join(stateDir, 'plugin-migration-backups');
      migrationTx = stageAndBackupLegacyDirectory({
        legacyPluginDir,
        backupBase,
        stamp,
        platform,
        fsOps,
        onTx: (txObj) => { migrationTx = txObj; }
      });

      configMigration = migrateOfficialConfigPluginEntry(officialConfigPath, path.join(backupBase, `config-${stamp}`), { fsOps });
      rewrittenPathRefs = rewriteLegacyPluginPathReferences({
        legacyPluginDir,
        newPluginDir: pluginDir,
        homeDir,
        stateDir,
        rollbackSnapshots: rewrittenPathSnapshots,
        fsOps,
        throwOnWriteError: true
      });

      if (migrationTx.mode === 'cross_volume') {
        finalizeCrossVolumeLegacyStaging(migrationTx, fsOps);
      }
    }

    if (!isSameSourceAndTarget) {
      cleanupPluginTempResidue(pluginDir, { fsOps });
    }
  } catch (err) {
    const activeTx = err?._migrationTx || migrationTx;
    const rbFsOps = options._rollbackFsOps || (fsOps && fsOps.applyToRollback === true ? fsOps : fs);
    const rbRenameSync = typeof rbFsOps.renameSync === 'function' ? rbFsOps.renameSync : fs.renameSync;
    const rbRmSync = typeof rbFsOps.rmSync === 'function' ? rbFsOps.rmSync : fs.rmSync;
    const rbUnlinkSync = typeof rbFsOps.unlinkSync === 'function' ? rbFsOps.unlinkSync : fs.unlinkSync;
    const rbWriteFileSync = typeof rbFsOps.writeFileSync === 'function' ? rbFsOps.writeFileSync : fs.writeFileSync;
    const rbExistsSync = typeof rbFsOps.existsSync === 'function' ? rbFsOps.existsSync : fs.existsSync;

    const rollbackErrors = [];
    const failedRollbackSteps = [];
    const recordRollbackFailure = (step, rbErr) => {
      failedRollbackSteps.push(step);
      rollbackErrors.push({
        step,
        code: rbErr?.code || 'ROLLBACK_STEP_FAILED',
        message: rbErr?.message || String(rbErr)
      });
    };

    for (let i = rewrittenPathSnapshots.length - 1; i >= 0; i--) {
      const snap = rewrittenPathSnapshots[i];
      try {
        writeFileAtomicSync(snap.filePath, snap.originalBytes, { fsOps: rbFsOps });
      } catch (atomicErr) {
        try {
          rbWriteFileSync(snap.filePath, snap.originalBytes);
        } catch (directErr) {
          recordRollbackFailure(`restore_path_ref:${snap.filePath}`, directErr || atomicErr);
        }
      }
    }

    if (configMigration && configMigration.migrated && configMigration.originalRaw !== null) {
      try {
        writeFileAtomicSync(officialConfigPath, configMigration.originalRaw, { fsOps: rbFsOps });
      } catch (atomicErr) {
        try {
          rbWriteFileSync(officialConfigPath, configMigration.originalRaw, 'utf8');
        } catch (directErr) {
          recordRollbackFailure('restore_official_config', directErr || atomicErr);
        }
      }
    }

    let legacyRestored = false;
    if (activeTx && activeTx.legacyMoved) {
      const restoreSource = activeTx.mode === 'cross_volume'
        ? activeTx.sameVolumeStagingDir
        : activeTx.verifiedBackupPath;
      if (rbExistsSync(legacyPluginDir)) {
        const conflictErr = new Error(`目标路径在回滚前已出现新目录或文件，未覆盖: ${legacyPluginDir}`);
        conflictErr.code = MIGRATION_RESTORE_TARGET_EXISTS;
        recordRollbackFailure('restore_legacy_dir', conflictErr);
      } else if (restoreSource && rbExistsSync(restoreSource)) {
        try {
          rbRenameSync(restoreSource, legacyPluginDir);
          legacyRestored = true;
          if (activeTx.mode === 'cross_volume') {
            if (activeTx.sameVolumeStagingContainer && rbExistsSync(activeTx.sameVolumeStagingContainer)) {
              try { rbRmSync(activeTx.sameVolumeStagingContainer, { recursive: true, force: true }); } catch { }
            }
            tryRemoveEmptyDirBestEffort(activeTx.sameVolumeStagingParent, rbFsOps);
          }
        } catch (restoreErr) {
          recordRollbackFailure('restore_legacy_dir', restoreErr);
        }
      } else {
        const missingRestoreErr = new Error(`缺少可用于原子还原的同卷旧插件目录: ${restoreSource || 'unknown'}`);
        missingRestoreErr.code = 'ENOENT';
        recordRollbackFailure('restore_legacy_dir', missingRestoreErr);
      }
    }

    if (activeTx && !activeTx.verifiedBackupReady && activeTx.backupTmpContainer && rbExistsSync(activeTx.backupTmpContainer)) {
      try {
        rbRmSync(activeTx.backupTmpContainer, { recursive: true, force: true });
      } catch { }
    }
    if (activeTx && !activeTx.legacyMoved && activeTx.sameVolumeStagingContainer && rbExistsSync(activeTx.sameVolumeStagingContainer)) {
      try {
        rbRmSync(activeTx.sameVolumeStagingContainer, { recursive: true, force: true });
      } catch { }
      tryRemoveEmptyDirBestEffort(activeTx.sameVolumeStagingParent, rbFsOps);
    }

    if (!isSameSourceAndTarget) {
      if (!targetExistedBefore && rbExistsSync(pluginDir)) {
        try {
          rbRmSync(pluginDir, { recursive: true, force: true });
        } catch (rmNewErr) {
          recordRollbackFailure('remove_new_plugin_dir', rmNewErr);
        }
      } else if (targetExistedBefore && rbExistsSync(pluginDir)) {
        cleanupPluginTempResidue(pluginDir, { fsOps: rbFsOps });
        for (let i = rollbackEntries.length - 1; i >= 0; i--) {
          const item = rollbackEntries[i];
          try {
            if (item.existedBefore && item.previousBytes !== null) {
              try {
                writeFileAtomicSync(item.destFile, item.previousBytes, { fsOps: rbFsOps });
              } catch {
                rbWriteFileSync(item.destFile, item.previousBytes);
              }
            } else if (!item.existedBefore && rbExistsSync(item.destFile)) {
              rbUnlinkSync(item.destFile);
            }
          } catch (rbFileErr) {
            recordRollbackFailure(`restore_plugin_file:${item.destFile}`, rbFileErr);
          }
        }
      }
    } else if (rollbackEntries.length > 0) {
      for (let i = rollbackEntries.length - 1; i >= 0; i--) {
        const item = rollbackEntries[i];
        try {
          if (item.existedBefore && item.previousBytes !== null) {
            try {
              writeFileAtomicSync(item.destFile, item.previousBytes, { fsOps: rbFsOps });
            } catch {
              rbWriteFileSync(item.destFile, item.previousBytes);
            }
          } else if (!item.existedBefore && rbExistsSync(item.destFile)) {
            rbUnlinkSync(item.destFile);
          }
        } catch (rbFileErr) {
          recordRollbackFailure(`restore_plugin_file:${item.destFile}`, rbFileErr);
        }
      }
    }

    const rollbackComplete = failedRollbackSteps.length === 0;
    let recoveryPath = null;
    if (activeTx && activeTx.legacyMoved && !legacyRestored) {
      if (activeTx.sameVolumeStagingDir && fs.existsSync(activeTx.sameVolumeStagingDir)) {
        recoveryPath = activeTx.sameVolumeStagingDir;
      } else if (activeTx.verifiedBackupReady && activeTx.verifiedBackupPath && fs.existsSync(activeTx.verifiedBackupPath)) {
        recoveryPath = activeTx.verifiedBackupPath;
      }
    } else if (activeTx && activeTx.verifiedBackupReady && activeTx.verifiedBackupPath && fs.existsSync(activeTx.verifiedBackupPath)) {
      recoveryPath = activeTx.verifiedBackupPath;
    }

    if (!rollbackComplete) {
      const recoveryHint = recoveryPath ? ` 可恢复副本路径: ${recoveryPath}。` : '';
      const wrapped = new Error(
        `安装迁移失败 (${err?.code || 'UNKNOWN'}: ${err?.message || String(err)})，回滚未全部完成，失败步骤: ${failedRollbackSteps.join(', ')}。${recoveryHint}请手动核对后再重试。`
      );
      wrapped.code = err?.code || 'INSTALL_ROLLBACK_INCOMPLETE';
      wrapped.cause = err;
      wrapped.originalError = err;
      wrapped.rollbackComplete = false;
      wrapped.failedRollbackSteps = failedRollbackSteps;
      wrapped.rollbackErrors = rollbackErrors;
      wrapped.recoveryPath = recoveryPath;
      wrapped.backupPath = activeTx?.verifiedBackupPath || null;
      throw wrapped;
    }

    const lockCodes = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
    if (shouldMigrateLegacy && err && lockCodes.has(err.code)) {
      const wrapped = new Error(
        `旧插件文件夹正被占用，无法迁移 (${err.code}): ${legacyPluginDir}。已完整回滚，请先完全退出 Antigravity 客户端，再重新运行 install-plugin。`
      );
      wrapped.code = err.code;
      wrapped.cause = err;
      wrapped.originalError = err;
      wrapped.rollbackComplete = true;
      wrapped.failedRollbackSteps = [];
      wrapped.rollbackErrors = [];
      wrapped.recoveryPath = recoveryPath;
      wrapped.backupPath = activeTx?.verifiedBackupPath || null;
      throw wrapped;
    }
    if (err && typeof err === 'object') {
      err.rollbackComplete = true;
      err.failedRollbackSteps = [];
      err.rollbackErrors = [];
      if (recoveryPath) err.recoveryPath = recoveryPath;
      if (activeTx?.verifiedBackupPath) err.backupPath = activeTx.verifiedBackupPath;
    }
    throw err;
  }

  const marker = parseJsonText(fs.readFileSync(path.join(pluginDir, NATIVE_PLUGIN_MARKER_FILE), 'utf8'));

  let autostartCleaned = false;
  let legacyWatchStopped = false;
  if (options.disableLegacyAutostart !== false) {
    try {
      const st = getAutostartStatus({ homeDir: options.homeDir, platform, exec: options._autostartExec });
      if (st?.enabled) {
        const dRes = await disableAutostart({ homeDir: options.homeDir, platform, exec: options._autostartExec });
        autostartCleaned = Boolean(dRes && dRes.ok !== false);
      }
    } catch {
      autostartCleaned = false;
    }
    try {
      const stopFn = typeof options._stopWatchDaemon === 'function'
        ? options._stopWatchDaemon
        : (fs.existsSync(path.join(__dirname, 'cli.js')) ? require('./cli') : require('../cli')).stopWatchDaemon;
      if (typeof stopFn === 'function') {
        const stopRes = await stopFn({ stateDir });
        legacyWatchStopped = Boolean(stopRes && stopRes.stopped);
      }
    } catch { }
    try {
      const liveSessionFile = path.join(stateDir, '.live-session.json');
      if (fs.existsSync(liveSessionFile)) {
        const parsed = parseJsonText(fs.readFileSync(liveSessionFile, 'utf8'));
        const pid = Number(parsed?.pid || 0);
        const alive = isAlivePid(pid, { platform });
        if (!alive) {
          fs.unlinkSync(liveSessionFile);
        }
      }
    } catch { }
  }

  let asarMigration = { ok: true, restored: false, reason: 'skipped' };
  if (options.restoreLegacyAsar === true) {
    asarMigration = await restoreLegacyPatchedAsar(options);
  } else {
    const migSnap = inspectNativeMigrationStatus(options);
    asarMigration = {
      ok: true,
      restored: false,
      legacyAsarPatched: migSnap.legacyAsarPatched,
      asarPath: migSnap.asarPath
    };
  }

  let launcherResult = null;
  const installedProbeScriptPath = path.join(pluginDir, 'launch-proxy-probe.js');
  if (options.configureLauncher !== false) {
    const cdpEnabled = options.mountMode !== 'sidecar-only';
    const proxySpec = resolveEffectiveProxyLaunchSpec({ stateDir });
    launcherResult = configureDesktopLaunchEntries({
      platform,
      homeDir: options.homeDir,
      stateDir,
      cdpEnabled,
      proxySpec,
      probeScriptPath: installedProbeScriptPath,
      allowInTest: options.allowInTest,
      _runPowerShell: options._runPowerShell
    });
    try {
      const standaloneName = platform === 'win32' ? 'launch-antigravity-no-tun.vbs' : 'launch-antigravity-no-tun.sh';
      const standalonePath = path.join(stateDir, standaloneName);
      if (proxySpec.enabled && fs.existsSync(standalonePath)) {
        const { createStandaloneNoTunLauncher } = require('./meter-proxy');
        createStandaloneNoTunLauncher({
          platform,
          stateDir,
          outDir: stateDir,
          proxyUrl: proxySpec.proxyUrl,
          noProxy: proxySpec.envNoProxy,
          probeScriptPath: installedProbeScriptPath,
          createShortcut: false,
          createMacApp: false
        });
      }
    } catch { }
  }

  const resolvedBackupDir = migrationTx ? (migrationTx.verifiedBackupPath || migrationTx.backupDir) : null;
  const resolvedRecoveryPath = migrationTx ? (migrationTx.recoveryPath || migrationTx.verifiedBackupPath || null) : null;
  const cleanupComplete = migrationTx ? migrationTx.cleanupComplete : true;

  return {
    ok: true,
    edition: 'native-plugin',
    version: marker.version,
    pluginDir,
    copiedCount: copiedFiles.length,
    writtenCount: writtenFiles.length,
    unchangedCount: unchangedFiles.length,
    skippedMissing,
    ...(cleanupComplete ? {} : {
      cleanupComplete: false,
      cleanupErrorCode: migrationTx.cleanupErrorCode,
      cleanupError: migrationTx.cleanupError,
      recoveryPath: resolvedRecoveryPath
    }),
    legacyMigration: {
      attempted: shouldMigrateLegacy,
      migrated: Boolean(migrationTx && migrationTx.legacyMoved),
      mode: migrationTx ? migrationTx.mode : null,
      legacyPluginDir: shouldMigrateLegacy ? legacyPluginDir : null,
      backupDir: resolvedBackupDir,
      verifiedBackup: Boolean(migrationTx && migrationTx.verifiedBackupReady),
      recoveryPath: resolvedRecoveryPath,
      cleanupComplete,
      ...(cleanupComplete ? {} : {
        cleanupErrorCode: migrationTx.cleanupErrorCode,
        cleanupError: migrationTx.cleanupError,
        retainedStagingPath: migrationTx.retainedStagingPath
      }),
      configMigrated: Boolean(configMigration.migrated),
      preservedEnabled: configMigration.preservedEnabled ?? null,
      rewrittenPathRefs
    },
    autostartCleaned,
    legacyWatchStopped,
    asarMigration,
    launcherResult
  };
}

async function uninstallNativePlugin(options = {}) {
  const sourceDir = path.resolve(String(options.sourceDir || DEFAULT_SOURCE_ROOT));
  const pluginDir = resolveNativePluginDir(options);
  const platform = options.platform || process.platform;
  const stateDir = options.stateDir || getStateDir({
    homeDir: options.homeDir,
    platform,
    ...(options.env !== undefined ? { env: options.env } : {})
  });

  if (
    (process.env.AG_METER_TEST_MODE === '1' || process.env.NODE_ENV === 'test') &&
    options.allowNonIsolatedInTest !== true &&
    !isIsolatedTestPath(pluginDir)
  ) {
    throw new Error(`测试模式禁止删除非隔离原生插件目录: ${pluginDir}`);
  }

  let disposedWindows = false;
  if (options.skipHotDispose !== true) {
    try {
      const hotDisposeFn = typeof options._tryHotDispose === 'function' ? options._tryHotDispose : tryHotDispose;
      disposedWindows = await hotDisposeFn({
        appDataDir: options.appDataDir,
        port: options.port,
        stateDir,
        homeDir: options.homeDir,
        platform,
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(Array.isArray(options.targetPages) ? { targetPages: options.targetPages } : {}),
        ...(typeof options._createCdpClient === 'function' ? { _createCdpClient: options._createCdpClient } : {})
      });
    } catch { }
  }

  let launcherCleaned = null;
  if (options.cleanLauncher !== false) {
    launcherCleaned = configureDesktopLaunchEntries({
      platform,
      homeDir: options.homeDir,
      stateDir,
      cdpEnabled: false,
      proxySpec: { enabled: false, proxyUrl: '', chromiumBypass: '', envNoProxy: '' },
      allowInTest: options.allowInTest,
      _runPowerShell: options._runPowerShell
    });
  }

  const legacyPluginDir = resolveLegacyPluginDir(pluginDir, options);
  const dirsToCheck = [pluginDir];
  if (!options.pluginDir && legacyPluginDir && !sameDir(legacyPluginDir, pluginDir, platform)) {
    dirsToCheck.push(legacyPluginDir);
  }

  let removed = false;
  const removedDirs = [];
  let protectedReason = null;
  for (const dirTarget of dirsToCheck) {
    if (!fs.existsSync(dirTarget)) continue;
    if (sameDir(sourceDir, dirTarget, platform)) {
      protectedReason = 'same_dir_protected';
    } else if (fs.existsSync(path.join(dirTarget, '.git')) && options.forceRemoveGit !== true) {
      protectedReason = 'git_repo_protected';
    } else if (!hasManagedPluginMarker(dirTarget) && options.force !== true) {
      protectedReason = 'unmanaged_protected';
    } else {
      fs.rmSync(dirTarget, { recursive: true, force: true });
      removed = true;
      removedDirs.push(dirTarget);
    }
  }

  return {
    ok: true,
    pluginDir,
    removed,
    removedDirs,
    protectedReason,
    disposedWindows,
    launcherCleaned
  };
}

if (require.main === module && process.argv.includes('--run-pending-asar-restore')) {
  process.noAsar = true;
  const idx = process.argv.indexOf('--run-pending-asar-restore');
  const payloadFile = idx >= 0 ? process.argv[idx + 1] : null;
  if (payloadFile && fs.existsSync(payloadFile)) {
    try {
      const payload = parseJsonText(fs.readFileSync(payloadFile, 'utf8'));
      runPendingAsarRestoreWorker(payload).catch(() => { });
    } catch { }
  }
}

module.exports = {
  PLUGIN_FOLDER_NAME,
  LEGACY_PLUGIN_FOLDER_NAME,
  NATIVE_PLUGIN_MARKER_FILE,
  NATIVE_PLUGIN_FILES,
  HOST_RELOAD_TRIGGER_FILES,
  REQUIRED_NATIVE_PLUGIN_FILES,
  NATIVE_PLUGIN_REQUIRED_FILES_INVALID,
  NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED,
  MIGRATION_STAGING_UNAVAILABLE,
  MIGRATION_BACKUP_VERIFY_FAILED,
  MIGRATION_RESTORE_TARGET_EXISTS,
  MIGRATION_BACKUP_NOT_VERIFIED,
  STAGING_CLEANUP_FAILED,
  preflightRequiredNativeSourceFiles,
  verifyCommittedRequiredPluginFiles,
  captureDirectoryTreeManifest,
  verifyDirectoryTreeAgainstManifest,
  moveDirectoryOutOfPlugins,
  clearPluginInstallerCaches,
  cleanupPluginTempResidue,
  stagePluginFile,
  commitStagedPluginFile,
  syncSinglePluginFile,
  stripJsoncCommentsAndTrailingCommas,
  parseJsoncText,
  migrateOfficialConfigPluginEntry,
  markManifestRestoredAfterDeferred,
  writeWin32FallbackRestoreScript,
  rewriteLegacyPluginPathReferences,
  extractRendererBundleVersion,
  inspectNativePluginIntegrity,
  isAlivePid,
  computeFileSha256Stream,
  probeAsarLockReleased,
  resolveNativePluginDir,
  resolveLegacyPluginDir,
  inspectNativeMigrationStatus,
  restoreLegacyPatchedAsar,
  runPendingAsarRestoreWorker,
  spawnDeferredAsarRestore,
  resolveDeferredRestoreNodeBin,
  resolveDeferredRestoreWorkerScript,
  installNativePlugin,
  uninstallNativePlugin
};
