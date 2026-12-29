'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sleepSyncMs } = require('./runtime-utils');

const TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MAX_SQLITE_WRITE_EPOCH_ENTRIES = 64;
const sqliteWriteEpochByPath = new Map();
let globalSqliteWriteEpochSeq = 0;

const MAX_LEDGER_PAGE_SUMMARY_CACHE_ENTRIES = 32;
const ledgerPageSummaryCache = new Map();
const ledgerPageModelsCache = new Map();
const ledgerPageCallbackIds = new WeakMap();
let nextLedgerPageCallbackId = 1;

function getLedgerPageCallbackId(fn) {
  if (typeof fn !== 'function') return 0;
  let id = ledgerPageCallbackIds.get(fn);
  if (!id) {
    id = nextLedgerPageCallbackId++;
    ledgerPageCallbackIds.set(fn, id);
  }
  return id;
}

function invalidateLedgerPageCachesForPath(normalizedKey) {
  if (!normalizedKey) return;
  for (const [k, entry] of ledgerPageSummaryCache.entries()) {
    if (entry.hotPathKey === normalizedKey || entry.coldPathKey === normalizedKey) {
      ledgerPageSummaryCache.delete(k);
    }
  }
  for (const [k, entry] of ledgerPageModelsCache.entries()) {
    if (entry.hotPathKey === normalizedKey || entry.coldPathKey === normalizedKey) {
      ledgerPageModelsCache.delete(k);
    }
  }
}

function normalizeSqliteEpochKey(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function bumpSqliteWriteEpoch(targetPath) {
  const key = normalizeSqliteEpochKey(targetPath);
  if (!key) return 0;
  globalSqliteWriteEpochSeq += 1;
  if (sqliteWriteEpochByPath.has(key)) sqliteWriteEpochByPath.delete(key);
  sqliteWriteEpochByPath.set(key, globalSqliteWriteEpochSeq);
  while (sqliteWriteEpochByPath.size > MAX_SQLITE_WRITE_EPOCH_ENTRIES) {
    const oldest = sqliteWriteEpochByPath.keys().next().value;
    if (oldest === undefined) break;
    sqliteWriteEpochByPath.delete(oldest);
  }
  invalidateLedgerPageCachesForPath(key);
  return globalSqliteWriteEpochSeq;
}

function getSqliteWriteEpoch(ledgerPathOrSqlitePath) {
  if (!ledgerPathOrSqlitePath || typeof ledgerPathOrSqlitePath !== 'string') return 0;
  const resolved = path.resolve(ledgerPathOrSqlitePath);
  const target = resolved.endsWith('.sqlite') ? resolved : getPricingLedgerSqlitePath(resolved);
  const key = normalizeSqliteEpochKey(target);
  return sqliteWriteEpochByPath.get(key) || 0;
}
const DEFAULT_RENAME_RETRY_DELAYS_MS = [12, 28, 60];
const DEFAULT_REAL_FS_RENAME_RETRY_DELAYS_MS = [15, 35, 80, 160, 300, 500];
const LARGE_JSON_LIGHT_VERIFY_BYTES = 256 * 1024;
const MAX_SKIP_UNCHANGED_JSON_BYTES = 2 * 1024 * 1024;
const MAX_JSON_READ_CACHE_ENTRIES = 128;
const MAX_JSON_READ_CACHE_FILE_BYTES = 8 * 1024 * 1024;
const SAFE_WRITE_JSON_TMP_PATTERN = /^\.(.+)\.(\d+)\.(\d+)\.([0-9a-f]{8})\.tmp$/;
const DEFAULT_STALE_JSON_TMP_MAX_AGE_MS = 15 * 60 * 1000;
const DEFAULT_STALE_JSON_TMP_FORCE_AGE_MS = 60 * 60 * 1000;
const DEFAULT_STALE_TMP_EPERM_HARD_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const origStorageFsReadFileSync = fs.readFileSync;
const origStorageFsStatSync = fs.statSync;
const origStorageFsPromisesReadFile = fs.promises.readFile;
const origStorageFsPromisesStat = fs.promises.stat;
const jsonReadCacheByPath = new Map();
const jsonReadCacheStats = {
  hits: 0,
  misses: 0,
  invalidations: 0
};

function normalizeJsonCacheKey(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function canUseStorageJsonCache(fsImpl, options = {}) {
  if (options && options.cache === false) return false;
  return (
    fsImpl === fs &&
    fs.readFileSync === origStorageFsReadFileSync &&
    fs.statSync === origStorageFsStatSync
  );
}

function cloneJsonCacheData(val) {
  if (val === null || typeof val !== 'object') return val;
  return structuredClone(val);
}

function setBoundedJsonReadCache(key, entry) {
  if (!key) return;
  if (jsonReadCacheByPath.has(key)) jsonReadCacheByPath.delete(key);
  jsonReadCacheByPath.set(key, entry);
  while (jsonReadCacheByPath.size > MAX_JSON_READ_CACHE_ENTRIES) {
    const oldest = jsonReadCacheByPath.keys().next().value;
    if (oldest === undefined) break;
    jsonReadCacheByPath.delete(oldest);
  }
}

function invalidateJsonReadCache(targetPath = null) {
  if (!targetPath) {
    if (jsonReadCacheByPath.size > 0) {
      jsonReadCacheStats.invalidations += jsonReadCacheByPath.size;
      jsonReadCacheByPath.clear();
    }
    return;
  }
  const key = normalizeJsonCacheKey(targetPath);
  if (key && jsonReadCacheByPath.delete(key)) {
    jsonReadCacheStats.invalidations += 1;
  }
}

function resetJsonReadCacheForTest() {
  jsonReadCacheByPath.clear();
  jsonReadCacheStats.hits = 0;
  jsonReadCacheStats.misses = 0;
  jsonReadCacheStats.invalidations = 0;
}

function isTransientFileLockError(err) {
  const code = String(err?.code || '').toUpperCase();
  return (
    TRANSIENT_RENAME_ERROR_CODES.has(code) ||
    (code === '' && /\b(EPERM|EBUSY|EACCES)\b/i.test(String(err?.message || '')))
  );
}

function unlinkTempWithDeferredRetry(fsImpl, tmpPath, delayMs = 1500) {
  if (!tmpPath || !fsImpl) return;
  try {
    if (typeof fsImpl.existsSync === 'function' ? fsImpl.existsSync(tmpPath) : true) {
      if (typeof fsImpl.unlinkSync === 'function') {
        fsImpl.unlinkSync(tmpPath);
      }
    }
  } catch (err) {
    if (fsImpl === fs && isTransientFileLockError(err)) {
      try {
        const waitMs = Math.max(100, Number(delayMs) || 1500);
        const timer = setTimeout(() => {
          try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          } catch {}
        }, waitMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      } catch {}
    }
  }
}

function verifyLargeJsonBoundarySync(
  fsImpl,
  filePath,
  expectedBytes,
  expectedFirstChar,
  expectedLastChar
) {
  const fd = fsImpl.openSync(filePath, 'r');
  try {
    const st = fsImpl.fstatSync(fd);
    if (!st.isFile() || st.size !== expectedBytes || st.size < 2) {
      throw new Error(`大型 JSON 文件大小校验失败 (expected=${expectedBytes}, actual=${st.size})`);
    }
    const headLen = Math.min(64, st.size);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = fsImpl.readSync(fd, headBuf, 0, headLen, 0);
    const headTrimmed = headBuf.subarray(0, headRead).toString('utf8').trimStart();
    if (!headTrimmed || (expectedFirstChar && headTrimmed.charAt(0) !== expectedFirstChar)) {
      throw new Error('大型 JSON 文件头部边界校验失败');
    }
    const tailLen = Math.min(64, st.size);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const tailRead = fsImpl.readSync(fd, tailBuf, 0, tailLen, st.size - tailLen);
    const tailTrimmed = tailBuf.subarray(0, tailRead).toString('utf8').trimEnd();
    if (
      !tailTrimmed ||
      (expectedLastChar && tailTrimmed.charAt(tailTrimmed.length - 1) !== expectedLastChar)
    ) {
      throw new Error('大型 JSON 文件尾部边界校验失败');
    }
  } finally {
    try {
      fsImpl.closeSync(fd);
    } catch {}
  }
}

function renameFileWithTransientRetrySync(fsImpl, srcPath, destPath, options = {}) {
  const retryDelays = Array.isArray(options.renameRetryDelaysMs)
    ? options.renameRetryDelaysMs
    : fsImpl === fs
      ? DEFAULT_REAL_FS_RENAME_RETRY_DELAYS_MS
      : DEFAULT_RENAME_RETRY_DELAYS_MS;
  const maxRetries = Number.isInteger(options.renameMaxRetries)
    ? Math.max(0, options.renameMaxRetries)
    : retryDelays.length;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      fsImpl.renameSync(srcPath, destPath);
      invalidateJsonReadCache(destPath);
      return { ok: true, attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      const isTransient = isTransientFileLockError(err);
      if (!isTransient || attempt >= maxRetries) {
        throw lastErr;
      }
      const delayMs = Number(retryDelays[Math.min(attempt, retryDelays.length - 1)]) || 15;
      if (delayMs > 0) sleepSyncMs(delayMs);
    }
  }
  throw lastErr;
}

function safeWriteJsonSync(targetPath, data, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fsImpl = opts.fs || fs;
  if (!targetPath || typeof targetPath !== 'string') {
    return { ok: false, phase: 'argument', error: '目标文件路径无效', path: targetPath };
  }

  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);

  try {
    fsImpl.mkdirSync(dir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      phase: 'mkdir',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '创建父目录失败',
      path: resolved
    };
  }

  let existingTargetStat = null;
  try {
    if (fsImpl.existsSync(resolved)) {
      const st = fsImpl.statSync(resolved);
      if (st.isDirectory()) {
        return {
          ok: false,
          phase: 'validate_target',
          code: 'EISDIR',
          error: '目标路径是一个目录，无法写入文件',
          path: resolved
        };
      }
      existingTargetStat = st;
    }
  } catch (err) {
    return {
      ok: false,
      phase: 'stat',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '检查目标路径失败',
      path: resolved
    };
  }

  let serialized;
  try {
    const indent = opts.indent !== undefined ? opts.indent : 2;
    serialized = JSON.stringify(data, null, indent) + '\n';
  } catch (err) {
    return {
      ok: false,
      phase: 'serialize',
      error: err?.message || 'JSON 序列化失败',
      path: resolved
    };
  }

  const expectedBytes = Buffer.byteLength(serialized, 'utf8');
  const skipIfUnchanged = opts.skipIfUnchanged === true;
  const expectedBuf =
    skipIfUnchanged && expectedBytes <= MAX_SKIP_UNCHANGED_JSON_BYTES
      ? Buffer.from(serialized, 'utf8')
      : null;

  if (
    skipIfUnchanged &&
    expectedBuf &&
    existingTargetStat &&
    typeof existingTargetStat.isFile === 'function' &&
    existingTargetStat.isFile() &&
    existingTargetStat.size === expectedBytes
  ) {
    let isRegularTarget = true;
    if (typeof fsImpl.lstatSync === 'function') {
      try {
        const lst = fsImpl.lstatSync(resolved);
        if (
          !lst ||
          (typeof lst.isSymbolicLink === 'function' && lst.isSymbolicLink()) ||
          (typeof lst.isFile === 'function' && !lst.isFile())
        ) {
          isRegularTarget = false;
        }
      } catch {
        isRegularTarget = false;
      }
    }
    if (isRegularTarget) {
      const canCache = canUseStorageJsonCache(fsImpl, opts);
      const cacheKey = canCache ? normalizeJsonCacheKey(resolved) : '';
      let sameBytes = false;
      let cacheChecked = false;
      let matchedFromCache = false;

      if (canCache && cacheKey) {
        const cached = jsonReadCacheByPath.get(cacheKey);
        const sameIno =
          existingTargetStat.ino == null ||
          cached?.ino == null ||
          cached.ino === existingTargetStat.ino;
        const sameCtime =
          existingTargetStat.ctimeMs == null ||
          cached?.ctimeMs == null ||
          cached.ctimeMs === existingTargetStat.ctimeMs;
        if (
          cached &&
          Buffer.isBuffer(cached.rawBuffer) &&
          cached.size === existingTargetStat.size &&
          cached.mtimeMs === existingTargetStat.mtimeMs &&
          sameCtime &&
          sameIno
        ) {
          cacheChecked = true;
          sameBytes =
            cached.rawBuffer.length === expectedBuf.length && cached.rawBuffer.equals(expectedBuf);
          matchedFromCache = sameBytes;
        }
      }

      if (!cacheChecked) {
        try {
          const diskRaw = fsImpl.readFileSync(resolved);
          const diskBuf = Buffer.isBuffer(diskRaw) ? diskRaw : Buffer.from(String(diskRaw), 'utf8');
          sameBytes = diskBuf.length === expectedBuf.length && diskBuf.equals(expectedBuf);
        } catch {
          sameBytes = false;
        }
      }

      if (sameBytes) {
        let parsedForCheck;
        if (typeof opts.validate === 'function' || !matchedFromCache) {
          try {
            parsedForCheck = JSON.parse(serialized);
            if (typeof opts.validate === 'function') {
              const valid = opts.validate(parsedForCheck);
              if (!valid) {
                throw new Error('临时文件内容未通过业务校验规则');
              }
            }
          } catch (err) {
            return {
              ok: false,
              phase: 'pre_verify',
              ...(err?.code ? { code: err.code } : {}),
              error: err?.message || '临时文件校验失败',
              path: resolved
            };
          }
        }
        if (!matchedFromCache && canCache && cacheKey && parsedForCheck !== undefined) {
          setBoundedJsonReadCache(cacheKey, {
            size: existingTargetStat.size,
            mtimeMs: existingTargetStat.mtimeMs,
            ctimeMs: existingTargetStat.ctimeMs ?? null,
            ino: existingTargetStat.ino ?? null,
            data: cloneJsonCacheData(parsedForCheck),
            hasData: true,
            rawBuffer: expectedBuf
          });
        }
        return {
          ok: true,
          path: resolved,
          bytes: expectedBytes,
          skippedUnchanged: true
        };
      }
    }
  }

  const useLightVerify =
    fsImpl === fs &&
    typeof opts.validate !== 'function' &&
    expectedBytes >= LARGE_JSON_LIGHT_VERIFY_BYTES;
  let expectedFirstChar = '';
  let expectedLastChar = '';
  if (useLightVerify) {
    const trimmedHead = serialized.slice(0, 64).trimStart();
    const trimmedTail = serialized.slice(-64).trimEnd();
    expectedFirstChar = trimmedHead ? trimmedHead.charAt(0) : '';
    expectedLastChar = trimmedTail ? trimmedTail.charAt(trimmedTail.length - 1) : '';
  }
  const baseName = path.basename(resolved);
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpName = `.${baseName}.${process.pid}.${Date.now()}.${rand}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  try {
    fsImpl.writeFileSync(tmpPath, serialized, 'utf8');
  } catch (err) {
    unlinkTempWithDeferredRetry(fsImpl, tmpPath);
    return {
      ok: false,
      phase: 'write_temp',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '写入临时文件失败',
      path: resolved
    };
  }

  try {
    if (useLightVerify) {
      verifyLargeJsonBoundarySync(
        fsImpl,
        tmpPath,
        expectedBytes,
        expectedFirstChar,
        expectedLastChar
      );
    } else {
      const tmpContent = fsImpl.readFileSync(tmpPath, 'utf8');
      const parsed = JSON.parse(tmpContent);
      if (typeof opts.validate === 'function') {
        const valid = opts.validate(parsed);
        if (!valid) {
          throw new Error('临时文件内容未通过业务校验规则');
        }
      }
    }
  } catch (err) {
    unlinkTempWithDeferredRetry(fsImpl, tmpPath);
    return {
      ok: false,
      phase: 'pre_verify',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '临时文件校验失败',
      path: resolved
    };
  }

  try {
    renameFileWithTransientRetrySync(fsImpl, tmpPath, resolved, opts);
  } catch (renameErr) {
    unlinkTempWithDeferredRetry(fsImpl, tmpPath);
    return {
      ok: false,
      phase: 'rename',
      ...(renameErr?.code ? { code: renameErr.code } : {}),
      error: renameErr?.message || '重命名替换目标文件失败',
      path: resolved
    };
  }

  let postVerifiedParsed;
  try {
    if (useLightVerify) {
      verifyLargeJsonBoundarySync(
        fsImpl,
        resolved,
        expectedBytes,
        expectedFirstChar,
        expectedLastChar
      );
    } else {
      const finalContent = fsImpl.readFileSync(resolved, 'utf8');
      const finalParsed = JSON.parse(finalContent);
      if (typeof opts.validate === 'function') {
        const valid = opts.validate(finalParsed);
        if (!valid) {
          throw new Error('目标文件写后校验未通过业务规则');
        }
      }
      postVerifiedParsed = finalParsed;
    }
  } catch (postErr) {
    return {
      ok: false,
      phase: 'post_verify',
      ...(postErr?.code ? { code: postErr.code } : {}),
      error: postErr?.message || '替换后读回校验失败',
      path: resolved
    };
  }

  if (skipIfUnchanged && expectedBuf && canUseStorageJsonCache(fsImpl, opts)) {
    try {
      const postSt = fsImpl.statSync(resolved);
      if (
        postSt &&
        typeof postSt.isFile === 'function' &&
        postSt.isFile() &&
        postSt.size === expectedBytes
      ) {
        const postCacheKey = normalizeJsonCacheKey(resolved);
        if (postCacheKey) {
          setBoundedJsonReadCache(postCacheKey, {
            size: postSt.size,
            mtimeMs: postSt.mtimeMs,
            ctimeMs: postSt.ctimeMs ?? null,
            ino: postSt.ino ?? null,
            data:
              postVerifiedParsed !== undefined ? cloneJsonCacheData(postVerifiedParsed) : undefined,
            hasData: postVerifiedParsed !== undefined,
            rawBuffer: expectedBuf
          });
        }
      }
    } catch {}
  }

  return {
    ok: true,
    path: resolved,
    bytesWritten: expectedBytes
  };
}

function safeWriteJsonIfChangedSync(targetPath, data, options = {}) {
  const opts =
    options && typeof options === 'object'
      ? { ...options, skipIfUnchanged: true }
      : { skipIfUnchanged: true };
  return safeWriteJsonSync(targetPath, data, opts);
}

function resolveAsyncFsImpl(customFs) {
  if (!customFs || customFs === fs || customFs === fs.promises) {
    return { fsp: fs.promises, isRealFs: true };
  }
  if (customFs.promises && typeof customFs.promises === 'object') {
    return { fsp: customFs.promises, isRealFs: customFs.promises === fs.promises };
  }
  return { fsp: customFs, isRealFs: false };
}

function canUseStorageJsonCacheAsync(fsp, isRealFs, options = {}) {
  if (options && options.cache === false) return false;
  return (
    isRealFs &&
    fsp === fs.promises &&
    fs.promises.readFile === origStorageFsPromisesReadFile &&
    fs.promises.stat === origStorageFsPromisesStat
  );
}

async function unlinkTempWithDeferredRetryAsync(
  fsp,
  tmpPath,
  delayMs = 1500,
  isRealFs = fsp === fs.promises
) {
  if (!tmpPath || !fsp || typeof fsp.unlink !== 'function') return;
  try {
    await fsp.unlink(tmpPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    if (isRealFs && isTransientFileLockError(err)) {
      try {
        const waitMs = Math.max(100, Number(delayMs) || 1500);
        const timer = setTimeout(() => {
          fs.promises.unlink(tmpPath).catch(() => {});
        }, waitMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      } catch {}
    }
  }
}

async function verifyLargeJsonBoundaryAsync(
  fsp,
  filePath,
  expectedBytes,
  expectedFirstChar,
  expectedLastChar
) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size !== expectedBytes || st.size < 2) {
      throw new Error(`大型 JSON 文件大小校验失败 (expected=${expectedBytes}, actual=${st.size})`);
    }
    const headLen = Math.min(64, st.size);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRes = await fh.read(headBuf, 0, headLen, 0);
    const headTrimmed = headBuf.subarray(0, headRes.bytesRead).toString('utf8').trimStart();
    if (!headTrimmed || (expectedFirstChar && headTrimmed.charAt(0) !== expectedFirstChar)) {
      throw new Error('大型 JSON 文件头部边界校验失败');
    }
    const tailLen = Math.min(64, st.size);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const tailRes = await fh.read(tailBuf, 0, tailLen, st.size - tailLen);
    const tailTrimmed = tailBuf.subarray(0, tailRes.bytesRead).toString('utf8').trimEnd();
    if (
      !tailTrimmed ||
      (expectedLastChar && tailTrimmed.charAt(tailTrimmed.length - 1) !== expectedLastChar)
    ) {
      throw new Error('大型 JSON 文件尾部边界校验失败');
    }
  } finally {
    try {
      await fh.close();
    } catch {}
  }
}

async function renameFileWithTransientRetryAsync(
  fsp,
  srcPath,
  destPath,
  options = {},
  isRealFs = fsp === fs.promises
) {
  const retryDelays = Array.isArray(options.renameRetryDelaysMs)
    ? options.renameRetryDelaysMs
    : isRealFs
      ? DEFAULT_REAL_FS_RENAME_RETRY_DELAYS_MS
      : DEFAULT_RENAME_RETRY_DELAYS_MS;
  const maxRetries = Number.isInteger(options.renameMaxRetries)
    ? Math.max(0, options.renameMaxRetries)
    : retryDelays.length;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await fsp.rename(srcPath, destPath);
      invalidateJsonReadCache(destPath);
      return { ok: true, attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      const isTransient = isTransientFileLockError(err);
      if (!isTransient || attempt >= maxRetries) {
        throw lastErr;
      }
      const delayMs = Number(retryDelays[Math.min(attempt, retryDelays.length - 1)]) || 15;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastErr;
}

async function safeWriteJsonAsync(targetPath, data, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { fsp, isRealFs } = resolveAsyncFsImpl(opts.fs);
  if (!targetPath || typeof targetPath !== 'string') {
    return { ok: false, phase: 'argument', error: '目标文件路径无效', path: targetPath };
  }

  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);

  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      phase: 'mkdir',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '创建父目录失败',
      path: resolved
    };
  }

  let existingTargetStat = null;
  try {
    const st = await fsp.stat(resolved);
    if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
      return {
        ok: false,
        phase: 'validate_target',
        code: 'EISDIR',
        error: '目标路径是一个目录，无法写入文件',
        path: resolved
      };
    }
    existingTargetStat = st;
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) {
      return {
        ok: false,
        phase: 'stat',
        ...(err?.code ? { code: err.code } : {}),
        error: err?.message || '检查目标路径失败',
        path: resolved
      };
    }
  }

  let serialized;
  try {
    const indent = opts.indent !== undefined ? opts.indent : 2;
    serialized = JSON.stringify(data, null, indent) + '\n';
  } catch (err) {
    return {
      ok: false,
      phase: 'serialize',
      error: err?.message || 'JSON 序列化失败',
      path: resolved
    };
  }

  const expectedBytes = Buffer.byteLength(serialized, 'utf8');
  const skipIfUnchanged = opts.skipIfUnchanged === true;
  const expectedBuf =
    skipIfUnchanged && expectedBytes <= MAX_SKIP_UNCHANGED_JSON_BYTES
      ? Buffer.from(serialized, 'utf8')
      : null;

  if (
    skipIfUnchanged &&
    expectedBuf &&
    existingTargetStat &&
    typeof existingTargetStat.isFile === 'function' &&
    existingTargetStat.isFile() &&
    existingTargetStat.size === expectedBytes
  ) {
    let isRegularTarget = true;
    if (typeof fsp.lstat === 'function') {
      try {
        const lst = await fsp.lstat(resolved);
        if (
          !lst ||
          (typeof lst.isSymbolicLink === 'function' && lst.isSymbolicLink()) ||
          (typeof lst.isFile === 'function' && !lst.isFile())
        ) {
          isRegularTarget = false;
        }
      } catch {
        isRegularTarget = false;
      }
    }
    if (isRegularTarget) {
      const canCache = canUseStorageJsonCacheAsync(fsp, isRealFs, opts);
      const cacheKey = canCache ? normalizeJsonCacheKey(resolved) : '';
      let sameBytes = false;
      let cacheChecked = false;
      let matchedFromCache = false;

      if (canCache && cacheKey) {
        const cached = jsonReadCacheByPath.get(cacheKey);
        const sameIno =
          existingTargetStat.ino == null ||
          cached?.ino == null ||
          cached.ino === existingTargetStat.ino;
        const sameCtime =
          existingTargetStat.ctimeMs == null ||
          cached?.ctimeMs == null ||
          cached.ctimeMs === existingTargetStat.ctimeMs;
        if (
          cached &&
          Buffer.isBuffer(cached.rawBuffer) &&
          cached.size === existingTargetStat.size &&
          cached.mtimeMs === existingTargetStat.mtimeMs &&
          sameCtime &&
          sameIno
        ) {
          cacheChecked = true;
          sameBytes =
            cached.rawBuffer.length === expectedBuf.length && cached.rawBuffer.equals(expectedBuf);
          matchedFromCache = sameBytes;
        }
      }

      if (!cacheChecked) {
        try {
          const diskRaw = await fsp.readFile(resolved);
          const diskBuf = Buffer.isBuffer(diskRaw) ? diskRaw : Buffer.from(String(diskRaw), 'utf8');
          sameBytes = diskBuf.length === expectedBuf.length && diskBuf.equals(expectedBuf);
        } catch {
          sameBytes = false;
        }
      }

      if (sameBytes) {
        let parsedForCheck;
        if (typeof opts.validate === 'function' || !matchedFromCache) {
          try {
            parsedForCheck = JSON.parse(serialized);
            if (typeof opts.validate === 'function') {
              const valid = await opts.validate(parsedForCheck);
              if (!valid) {
                throw new Error('临时文件内容未通过业务校验规则');
              }
            }
          } catch (err) {
            return {
              ok: false,
              phase: 'pre_verify',
              ...(err?.code ? { code: err.code } : {}),
              error: err?.message || '临时文件校验失败',
              path: resolved
            };
          }
        }
        if (!matchedFromCache && canCache && cacheKey && parsedForCheck !== undefined) {
          setBoundedJsonReadCache(cacheKey, {
            size: existingTargetStat.size,
            mtimeMs: existingTargetStat.mtimeMs,
            ctimeMs: existingTargetStat.ctimeMs ?? null,
            ino: existingTargetStat.ino ?? null,
            data: cloneJsonCacheData(parsedForCheck),
            hasData: true,
            rawBuffer: expectedBuf
          });
        }
        return {
          ok: true,
          path: resolved,
          bytes: expectedBytes,
          skippedUnchanged: true
        };
      }
    }
  }

  const useLightVerify =
    isRealFs &&
    typeof opts.validate !== 'function' &&
    expectedBytes >= LARGE_JSON_LIGHT_VERIFY_BYTES;
  let expectedFirstChar = '';
  let expectedLastChar = '';
  if (useLightVerify) {
    const trimmedHead = serialized.slice(0, 64).trimStart();
    const trimmedTail = serialized.slice(-64).trimEnd();
    expectedFirstChar = trimmedHead ? trimmedHead.charAt(0) : '';
    expectedLastChar = trimmedTail ? trimmedTail.charAt(trimmedTail.length - 1) : '';
  }
  const baseName = path.basename(resolved);
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpName = `.${baseName}.${process.pid}.${Date.now()}.${rand}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  try {
    await fsp.writeFile(tmpPath, serialized, 'utf8');
  } catch (err) {
    await unlinkTempWithDeferredRetryAsync(fsp, tmpPath, 1500, isRealFs);
    return {
      ok: false,
      phase: 'write_temp',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '写入临时文件失败',
      path: resolved
    };
  }

  try {
    if (useLightVerify) {
      await verifyLargeJsonBoundaryAsync(
        fsp,
        tmpPath,
        expectedBytes,
        expectedFirstChar,
        expectedLastChar
      );
    } else {
      const tmpContent = await fsp.readFile(tmpPath, 'utf8');
      const parsed = JSON.parse(tmpContent);
      if (typeof opts.validate === 'function') {
        const valid = await opts.validate(parsed);
        if (!valid) {
          throw new Error('临时文件内容未通过业务校验规则');
        }
      }
    }
  } catch (err) {
    await unlinkTempWithDeferredRetryAsync(fsp, tmpPath, 1500, isRealFs);
    return {
      ok: false,
      phase: 'pre_verify',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '临时文件校验失败',
      path: resolved
    };
  }

  try {
    await renameFileWithTransientRetryAsync(fsp, tmpPath, resolved, opts, isRealFs);
  } catch (renameErr) {
    await unlinkTempWithDeferredRetryAsync(fsp, tmpPath, 1500, isRealFs);
    return {
      ok: false,
      phase: 'rename',
      ...(renameErr?.code ? { code: renameErr.code } : {}),
      error: renameErr?.message || '重命名替换目标文件失败',
      path: resolved
    };
  }

  let postVerifiedParsed;
  try {
    if (useLightVerify) {
      await verifyLargeJsonBoundaryAsync(
        fsp,
        resolved,
        expectedBytes,
        expectedFirstChar,
        expectedLastChar
      );
    } else {
      const finalContent = await fsp.readFile(resolved, 'utf8');
      const finalParsed = JSON.parse(finalContent);
      if (typeof opts.validate === 'function') {
        const valid = await opts.validate(finalParsed);
        if (!valid) {
          throw new Error('目标文件写后校验未通过业务规则');
        }
      }
      postVerifiedParsed = finalParsed;
    }
  } catch (postErr) {
    return {
      ok: false,
      phase: 'post_verify',
      ...(postErr?.code ? { code: postErr.code } : {}),
      error: postErr?.message || '替换后读回校验失败',
      path: resolved
    };
  }

  if (skipIfUnchanged && expectedBuf && canUseStorageJsonCacheAsync(fsp, isRealFs, opts)) {
    try {
      const postSt = await fsp.stat(resolved);
      if (
        postSt &&
        typeof postSt.isFile === 'function' &&
        postSt.isFile() &&
        postSt.size === expectedBytes
      ) {
        const postCacheKey = normalizeJsonCacheKey(resolved);
        if (postCacheKey) {
          setBoundedJsonReadCache(postCacheKey, {
            size: postSt.size,
            mtimeMs: postSt.mtimeMs,
            ctimeMs: postSt.ctimeMs ?? null,
            ino: postSt.ino ?? null,
            data:
              postVerifiedParsed !== undefined ? cloneJsonCacheData(postVerifiedParsed) : undefined,
            hasData: postVerifiedParsed !== undefined,
            rawBuffer: expectedBuf
          });
        }
      }
    } catch {}
  }

  return {
    ok: true,
    path: resolved,
    bytesWritten: expectedBytes
  };
}

const CORRUPT_KEEP_COUNT = 3;
const CORRUPT_KEEP_TOTAL_BYTES = 64 * 1024 * 1024;

function quarantineCorruptCopy(fsImpl, resolved, content, options = {}) {
  const keepCount = Number.isInteger(options.corruptKeepCount)
    ? options.corruptKeepCount
    : CORRUPT_KEEP_COUNT;
  const keepBytes = Number.isFinite(options.corruptKeepBytes)
    ? options.corruptKeepBytes
    : CORRUPT_KEEP_TOTAL_BYTES;
  const dir = path.dirname(resolved);
  const base = path.basename(resolved).replace(/\.json$/i, '');
  const prefix = `${base}.corrupt.`;
  const size = Buffer.byteLength(content, 'utf8');
  const entries = [];
  for (const name of fsImpl.readdirSync(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    try {
      const st = fsImpl.statSync(full);
      if (st.isFile()) entries.push({ full, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  for (const e of entries) {
    if (e.size !== size) continue;
    try {
      if (fsImpl.readFileSync(e.full, 'utf8') === content) return e.full;
    } catch {}
  }
  if (size > keepBytes) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(dir, `${prefix}${stamp}.json`);
  fsImpl.copyFileSync(resolved, target);
  entries.push({ full: target, size, mtimeMs: Date.now() + 1 });
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let total = 0;
  entries.forEach((e, i) => {
    total += e.size;
    if (e.full === target) return;
    if (i >= keepCount || total > keepBytes) {
      try {
        fsImpl.unlinkSync(e.full);
      } catch {}
    }
  });
  return target;
}

function safeReadJsonSync(targetPath, fallbackValue = null, options = {}) {
  const fsImpl = options.fs || fs;
  if (!targetPath) {
    return {
      ok: false,
      data: fallbackValue,
      exists: false,
      corrupted: false,
      error: '未指定目标路径'
    };
  }

  const resolved = path.resolve(targetPath);
  const canCache = canUseStorageJsonCache(fsImpl, options);
  const cacheKey = canCache ? normalizeJsonCacheKey(resolved) : '';
  let st = null;
  if (typeof fsImpl.statSync === 'function') {
    try {
      st = fsImpl.statSync(resolved);
      if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
        if (cacheKey) invalidateJsonReadCache(resolved);
        return {
          ok: false,
          data: fallbackValue,
          exists: true,
          corrupted: false,
          code: 'EISDIR',
          error: '目标路径是一个目录，无法作为文件读取'
        };
      }
    } catch (statErr) {
      if (cacheKey) invalidateJsonReadCache(resolved);
      if (statErr && statErr.code === 'ENOENT') {
        return { ok: true, data: fallbackValue, exists: false, corrupted: false };
      }
      return {
        ok: false,
        data: fallbackValue,
        exists: true,
        corrupted: false,
        code: statErr?.code,
        error: statErr?.message || '检查目标文件状态失败'
      };
    }
  } else if (!fsImpl.existsSync(resolved)) {
    if (cacheKey) invalidateJsonReadCache(resolved);
    return { ok: true, data: fallbackValue, exists: false, corrupted: false };
  }

  if (canCache && cacheKey && st && st.size > 0 && st.size <= MAX_JSON_READ_CACHE_FILE_BYTES) {
    const cached = jsonReadCacheByPath.get(cacheKey);
    const sameIno = st.ino == null || cached?.ino == null || cached.ino === st.ino;
    const sameCtime =
      st.ctimeMs == null || cached?.ctimeMs == null || cached.ctimeMs === st.ctimeMs;
    if (
      cached &&
      cached.hasData !== false &&
      cached.size === st.size &&
      cached.mtimeMs === st.mtimeMs &&
      sameCtime &&
      sameIno
    ) {
      let validHit = true;
      if (typeof options.validate === 'function') {
        try {
          validHit = Boolean(options.validate(cached.data));
        } catch {
          validHit = false;
        }
      }
      if (validHit) {
        jsonReadCacheStats.hits += 1;
        setBoundedJsonReadCache(cacheKey, cached);
        const outData = options.clone === false ? cached.data : cloneJsonCacheData(cached.data);
        return { ok: true, data: outData, exists: true, corrupted: false, fromCache: true };
      }
    }
  }
  if (canCache) {
    jsonReadCacheStats.misses += 1;
  }

  let content = '';
  try {
    content = fsImpl.readFileSync(resolved, 'utf8');
  } catch (err) {
    if (cacheKey) invalidateJsonReadCache(resolved);
    return {
      ok: false,
      data: fallbackValue,
      exists: true,
      corrupted: false,
      code: err?.code,
      error: err?.message || '读取文件失败'
    };
  }

  if (!content.trim()) {
    if (cacheKey) invalidateJsonReadCache(resolved);
    return { ok: false, data: fallbackValue, exists: true, corrupted: true, error: '文件内容为空' };
  }

  try {
    const parsed = JSON.parse(content);
    if (typeof options.validate === 'function') {
      const valid = options.validate(parsed);
      if (!valid) {
        throw new Error('数据结构未通过业务校验');
      }
    }
    if (canCache && cacheKey && st && st.size > 0 && st.size <= MAX_JSON_READ_CACHE_FILE_BYTES) {
      let rawBuffer = null;
      if (st.size <= MAX_SKIP_UNCHANGED_JSON_BYTES) {
        const candidateBuf = Buffer.from(content, 'utf8');
        if (candidateBuf.length === st.size) {
          rawBuffer = candidateBuf;
        }
      }
      setBoundedJsonReadCache(cacheKey, {
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs ?? null,
        ino: st.ino ?? null,
        data: options.clone === false ? parsed : cloneJsonCacheData(parsed),
        hasData: true,
        ...(rawBuffer ? { rawBuffer } : {})
      });
    }
    return { ok: true, data: parsed, exists: true, corrupted: false };
  } catch (parseErr) {
    if (cacheKey) invalidateJsonReadCache(resolved);
    let quarantinePath = null;
    if (options.quarantineCorrupt !== false) {
      try {
        quarantinePath = quarantineCorruptCopy(fsImpl, resolved, content, options);
      } catch {}
    }

    if (options.backupPath && fsImpl.existsSync(options.backupPath)) {
      try {
        const bakContent = fsImpl.readFileSync(options.backupPath, 'utf8');
        const bakParsed = JSON.parse(bakContent);
        if (!options.validate || options.validate(bakParsed)) {
          return {
            ok: true,
            data: bakParsed,
            exists: true,
            corrupted: true,
            recoveredFromBackup: true,
            backupPath: options.backupPath,
            quarantinePath,
            error: parseErr?.message || '原始文件损坏，已从备份恢复'
          };
        }
      } catch {}
    }

    return {
      ok: false,
      data: fallbackValue,
      exists: true,
      corrupted: true,
      quarantinePath,
      error: parseErr?.message || 'JSON 解析失败'
    };
  }
}

const DEFAULT_FILE_LOCK_TIMEOUT_MS = 15000;
const DEFAULT_FILE_LOCK_STALE_MS = 30000;
const DEFAULT_EMPTY_LOCK_GRACE_MS = 50;
const DEFAULT_FILE_LOCK_POLL_MS = 15;

function isLockPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function parseLockFileMetadata(raw) {
  const text = String(raw || '').trim();
  if (!text) {
    return { validOwner: false, emptyOrCorrupt: true, pid: null, createdAtMs: null, nonce: null };
  }
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const pid = Number(parsed?.pid);
      const createdAtMs = Number(parsed?.createdAtMs);
      const nonce = typeof parsed?.nonce === 'string' && parsed.nonce ? parsed.nonce : null;
      if (Number.isInteger(pid) && pid > 0) {
        return {
          validOwner: true,
          emptyOrCorrupt: false,
          pid,
          createdAtMs: Number.isFinite(createdAtMs) && createdAtMs > 0 ? createdAtMs : null,
          nonce
        };
      }
    } catch {}
    return { validOwner: false, emptyOrCorrupt: true, pid: null, createdAtMs: null, nonce: null };
  }
  const parts = text.split(':');
  const pid = parseInt(parts[0], 10);
  const ts = parts[1] ? Number(parts[1]) : NaN;
  if (Number.isInteger(pid) && pid > 0) {
    return {
      validOwner: true,
      emptyOrCorrupt: false,
      pid,
      createdAtMs: Number.isFinite(ts) && ts > 0 ? ts : null,
      nonce: null
    };
  }
  return { validOwner: false, emptyOrCorrupt: true, pid: null, createdAtMs: null, nonce: null };
}

function parseStorageFiniteNum(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function normalizeStoragePosMs(raw) {
  const n = parseStorageFiniteNum(raw);
  if (n === null || n <= 0) return null;
  return n > 1e9 && n < 1e11 ? Math.round(n * 1000) : n;
}

function tryReclaimStaleFileLock(lockFile, options = {}) {
  const rawStale = parseStorageFiniteNum(options.staleMs);
  const staleMs = rawStale !== null && rawStale > 0 ? rawStale : DEFAULT_FILE_LOCK_STALE_MS;
  const rawEmptyGrace = parseStorageFiniteNum(options.emptyGraceMs);
  const emptyGraceMs =
    rawEmptyGrace !== null && rawEmptyGrace >= 0 ? rawEmptyGrace : DEFAULT_EMPTY_LOCK_GRACE_MS;
  const nowMs = Date.now();

  let st;
  try {
    st = fs.statSync(lockFile);
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }

  let raw = '';
  try {
    raw = fs.readFileSync(lockFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return true;
    if (nowMs - (Number(st.mtimeMs) || 0) >= emptyGraceMs) {
      try {
        fs.unlinkSync(lockFile);
        return true;
      } catch {}
    }
    return false;
  }

  const meta = parseLockFileMetadata(raw);
  const lockAgeMs = Math.max(0, nowMs - (meta.createdAtMs || Number(st.mtimeMs) || 0));

  if (meta.emptyOrCorrupt) {
    if (Math.max(0, nowMs - (Number(st.mtimeMs) || 0)) >= emptyGraceMs) {
      try {
        fs.unlinkSync(lockFile);
        return true;
      } catch {}
    }
    return false;
  }

  if (!isLockPidAlive(meta.pid) || lockAgeMs >= staleMs) {
    try {
      fs.unlinkSync(lockFile);
      return true;
    } catch {}
  }
  return false;
}

function tryAcquireFileLockOnce(lockFile) {
  const nonce = crypto.randomBytes(6).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    createdAtMs: Date.now(),
    nonce
  });
  const fd = fs.openSync(lockFile, 'wx');
  try {
    fs.writeSync(fd, payload, 0, 'utf8');
  } catch (writeErr) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lockFile);
    } catch {}
    throw writeErr;
  }
  fs.closeSync(fd);
  return {
    lockFile,
    pid: process.pid,
    nonce,
    release: () => {
      try {
        if (!fs.existsSync(lockFile)) return;
        const cur = parseLockFileMetadata(fs.readFileSync(lockFile, 'utf8'));
        if (cur.nonce && cur.nonce !== nonce) return;
        if (!cur.nonce && cur.pid && cur.pid !== process.pid) return;
        fs.unlinkSync(lockFile);
      } catch {}
    }
  };
}

function normalizeLockOptions(timeoutOrOptions = DEFAULT_FILE_LOCK_TIMEOUT_MS) {
  if (typeof timeoutOrOptions === 'number') {
    return {
      timeoutMs: timeoutOrOptions,
      staleMs: DEFAULT_FILE_LOCK_STALE_MS,
      emptyGraceMs: DEFAULT_EMPTY_LOCK_GRACE_MS,
      pollMs: DEFAULT_FILE_LOCK_POLL_MS
    };
  }
  const opts = timeoutOrOptions && typeof timeoutOrOptions === 'object' ? timeoutOrOptions : {};
  const rawTimeout = parseStorageFiniteNum(opts.timeoutMs);
  const rawStale = parseStorageFiniteNum(opts.staleMs);
  const rawEmptyGrace = parseStorageFiniteNum(opts.emptyGraceMs);
  const rawPoll = parseStorageFiniteNum(opts.pollMs);
  return {
    timeoutMs: rawTimeout !== null && rawTimeout > 0 ? rawTimeout : DEFAULT_FILE_LOCK_TIMEOUT_MS,
    staleMs: rawStale !== null && rawStale > 0 ? rawStale : DEFAULT_FILE_LOCK_STALE_MS,
    emptyGraceMs:
      rawEmptyGrace !== null && rawEmptyGrace >= 0 ? rawEmptyGrace : DEFAULT_EMPTY_LOCK_GRACE_MS,
    pollMs: rawPoll !== null && rawPoll > 0 ? Math.max(5, rawPoll) : DEFAULT_FILE_LOCK_POLL_MS
  };
}

async function tryReclaimStaleFileLockAsync(lockFile, options = {}) {
  const rawStale = parseStorageFiniteNum(options.staleMs);
  const staleMs = rawStale !== null && rawStale > 0 ? rawStale : DEFAULT_FILE_LOCK_STALE_MS;
  const rawEmptyGrace = parseStorageFiniteNum(options.emptyGraceMs);
  const emptyGraceMs =
    rawEmptyGrace !== null && rawEmptyGrace >= 0 ? rawEmptyGrace : DEFAULT_EMPTY_LOCK_GRACE_MS;
  const nowMs = Date.now();

  let st;
  try {
    st = await fs.promises.stat(lockFile);
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }

  let raw = '';
  try {
    raw = await fs.promises.readFile(lockFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return true;
    if (nowMs - (Number(st.mtimeMs) || 0) >= emptyGraceMs) {
      try {
        await fs.promises.unlink(lockFile);
        return true;
      } catch {}
    }
    return false;
  }

  const meta = parseLockFileMetadata(raw);
  const lockAgeMs = Math.max(0, nowMs - (meta.createdAtMs || Number(st.mtimeMs) || 0));

  if (meta.emptyOrCorrupt) {
    if (Math.max(0, nowMs - (Number(st.mtimeMs) || 0)) >= emptyGraceMs) {
      try {
        await fs.promises.unlink(lockFile);
        return true;
      } catch {}
    }
    return false;
  }

  if (!isLockPidAlive(meta.pid) || lockAgeMs >= staleMs) {
    try {
      await fs.promises.unlink(lockFile);
      return true;
    } catch {}
  }
  return false;
}

async function tryAcquireFileLockOnceAsync(lockFile) {
  const nonce = crypto.randomBytes(6).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    createdAtMs: Date.now(),
    nonce
  });
  const fh = await fs.promises.open(lockFile, 'wx');
  try {
    const buf = Buffer.from(payload, 'utf8');
    await fh.write(buf, 0, buf.length, 0);
  } catch (writeErr) {
    try {
      await fh.close();
    } catch {}
    try {
      await fs.promises.unlink(lockFile);
    } catch {}
    throw writeErr;
  }
  await fh.close();
  return {
    lockFile,
    pid: process.pid,
    nonce,
    release: () => {
      try {
        if (!fs.existsSync(lockFile)) return;
        const cur = parseLockFileMetadata(fs.readFileSync(lockFile, 'utf8'));
        if (cur.nonce && cur.nonce !== nonce) return;
        if (!cur.nonce && cur.pid && cur.pid !== process.pid) return;
        fs.unlinkSync(lockFile);
      } catch {}
    },
    releaseAsync: async () => {
      try {
        let raw;
        try {
          raw = await fs.promises.readFile(lockFile, 'utf8');
        } catch (err) {
          if (err && err.code === 'ENOENT') return;
          throw err;
        }
        const cur = parseLockFileMetadata(raw);
        if (cur.nonce && cur.nonce !== nonce) return;
        if (!cur.nonce && cur.pid && cur.pid !== process.pid) return;
        await fs.promises.unlink(lockFile);
      } catch {}
    }
  };
}

async function acquireFileLockAsync(targetPath, timeoutOrOptions = DEFAULT_FILE_LOCK_TIMEOUT_MS) {
  const opts = normalizeLockOptions(timeoutOrOptions);
  const resolved = path.resolve(targetPath);
  const lockFile = `${resolved}.lock`;
  try {
    await fs.promises.mkdir(path.dirname(lockFile), { recursive: true });
  } catch {}
  const start = Date.now();
  while (true) {
    try {
      return await tryAcquireFileLockOnceAsync(lockFile);
    } catch {
      if (Date.now() - start >= opts.timeoutMs) {
        throw new Error(`获取文件写锁超时 (${lockFile})`);
      }
      const reclaimed = await tryReclaimStaleFileLockAsync(lockFile, opts);
      if (reclaimed) continue;
      await new Promise((resolve) => setTimeout(resolve, opts.pollMs));
    }
  }
}

async function withFileLockAsync(targetPath, fn, timeoutOrOptions = DEFAULT_FILE_LOCK_TIMEOUT_MS) {
  const lock = await acquireFileLockAsync(targetPath, timeoutOrOptions);
  try {
    return await fn();
  } finally {
    if (typeof lock.releaseAsync === 'function') {
      await lock.releaseAsync();
    } else {
      lock.release();
    }
  }
}

function acquireSyncFileLock(targetPath, timeoutOrOptions = DEFAULT_FILE_LOCK_TIMEOUT_MS) {
  const opts = normalizeLockOptions(timeoutOrOptions);
  const resolved = path.resolve(targetPath);
  const lockFile = `${resolved}.lock`;
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  } catch {}
  const start = Date.now();
  while (true) {
    try {
      return tryAcquireFileLockOnce(lockFile);
    } catch {
      if (Date.now() - start >= opts.timeoutMs) {
        throw new Error(`获取文件写锁超时 (${lockFile})`);
      }
      const reclaimed = tryReclaimStaleFileLock(lockFile, opts);
      if (reclaimed) continue;
      sleepSyncMs(opts.pollMs);
    }
  }
}

function withFileLockSync(targetPath, fn, timeoutOrOptions = DEFAULT_FILE_LOCK_TIMEOUT_MS) {
  const lock = acquireSyncFileLock(targetPath, timeoutOrOptions);
  try {
    return fn();
  } finally {
    lock.release();
  }
}

const LARGE_JSON_STREAM_CHUNK_BYTES = 1024 * 1024;
const MAX_SINGLE_LEDGER_VALUE_CHARS = 16 * 1024 * 1024;
const MAX_LEDGER_TIMESTAMP_MS = 8640000000000000 - 1;
const MAX_LEDGER_SAFE_NONNEG_INT = Number.MAX_SAFE_INTEGER;
const MAX_LEDGER_STEP_INDEX = 2147483647;
const LEDGER_TIMESTAMP_FIELDS = ['timestamp', 'timestampMs', 'tsMs', 'recordedAtMs'];
const LEDGER_NONNEG_INT_FIELDS = [
  'inputTokens',
  'input_tokens',
  'outputTokens',
  'output_tokens',
  'cacheTokens',
  'cacheReadTokens',
  'cache_read_tokens',
  'cacheCreationInputTokens',
  'cache_creation_input_tokens',
  'cache_creation_tokens',
  'cacheWriteTokens',
  'cacheWriteInputTokens',
  'cacheCreationTokens',
  'thinkingTokens',
  'thinking_output_tokens',
  'totalTokens'
];

function isNonEmptyPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.keys(value).length > 0;
}

function clampLedgerTimestampMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const asMs = n < 1e11 ? n * 1000 : n;
  if (!Number.isFinite(asMs) || asMs <= 0) return 0;
  if (asMs > MAX_LEDGER_TIMESTAMP_MS) return MAX_LEDGER_TIMESTAMP_MS;
  return Math.trunc(asMs);
}

function clampLedgerNonNegSafeInt(raw, maxVal = MAX_LEDGER_SAFE_NONNEG_INT) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > maxVal) return maxVal;
  return Math.trunc(n);
}

function sanitizeStreamedLedgerCallEntry(entry) {
  if (!isNonEmptyPlainObject(entry)) return null;
  for (const field of LEDGER_TIMESTAMP_FIELDS) {
    if (!Object.hasOwn(entry, field)) continue;
    const val = entry[field];
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val < 0) {
        entry[field] = 0;
      } else if (val > MAX_LEDGER_TIMESTAMP_MS) {
        entry[field] = MAX_LEDGER_TIMESTAMP_MS;
      } else if (!Number.isInteger(val)) {
        entry[field] = Math.trunc(val);
      }
    }
  }
  if (Object.hasOwn(entry, 'stepIndex') && typeof entry.stepIndex === 'number') {
    if (!Number.isFinite(entry.stepIndex) || entry.stepIndex < 0) {
      entry.stepIndex = 0;
    } else if (entry.stepIndex > MAX_LEDGER_STEP_INDEX) {
      entry.stepIndex = MAX_LEDGER_STEP_INDEX;
    } else if (!Number.isInteger(entry.stepIndex)) {
      entry.stepIndex = Math.trunc(entry.stepIndex);
    }
  }
  for (const field of LEDGER_NONNEG_INT_FIELDS) {
    if (!Object.hasOwn(entry, field)) continue;
    const val = entry[field];
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val < 0) {
        entry[field] = 0;
      } else if (val > MAX_LEDGER_SAFE_NONNEG_INT) {
        entry[field] = MAX_LEDGER_SAFE_NONNEG_INT;
      } else if (!Number.isInteger(val)) {
        entry[field] = Math.trunc(val);
      }
    }
  }
  return entry;
}

function streamLedgerCallsSync(targetPath, onCall, options = {}) {
  const fsImpl = options.fs || fs;
  const resolved = path.resolve(targetPath);
  const fd = fsImpl.openSync(resolved, 'r');
  const readChunkBuf = Buffer.allocUnsafe(LARGE_JSON_STREAM_CHUNK_BYTES);
  let buf = Buffer.alloc(0);
  let bufFileStart = 0;
  let pos = 0;
  let eof = false;

  const compactBuf = (force = false) => {
    if (pos > 0 && (force || pos >= 262144 || pos >= buf.length)) {
      buf = pos >= buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(pos));
      bufFileStart += pos;
      pos = 0;
    }
  };

  const refill = () => {
    if (eof) return false;
    compactBuf(false);
    const bytesRead = fsImpl.readSync(fd, readChunkBuf, 0, readChunkBuf.length, null);
    if (bytesRead <= 0) {
      eof = true;
      return pos < buf.length;
    }
    const nextChunk = Buffer.from(readChunkBuf.subarray(0, bytesRead));
    buf = buf.length === 0 ? nextChunk : Buffer.concat([buf, nextChunk]);
    return true;
  };

  const ensure = (minBytes = 1) => {
    while (buf.length - pos < minBytes && !eof) {
      if (!refill()) break;
    }
    return buf.length - pos >= minBytes;
  };

  const skipBomIfPresent = () => {
    if (bufFileStart === 0 && pos === 0 && ensure(3)) {
      if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
        pos = 3;
      }
    }
  };

  const skipWs = () => {
    skipBomIfPresent();
    while (true) {
      while (pos < buf.length) {
        const c = buf[pos];
        if (c === 32 || c === 10 || c === 13 || c === 9) {
          pos++;
        } else {
          return;
        }
      }
      if (!refill()) return;
    }
  };

  const peekByte = () => {
    skipWs();
    if (!ensure(1)) return -1;
    return buf[pos];
  };

  const expectByte = (expectedCode) => {
    skipWs();
    if (!ensure(1) || buf[pos] !== expectedCode) {
      const got = pos < buf.length ? String.fromCharCode(buf[pos]) : 'EOF';
      throw new SyntaxError(
        `Unexpected token in streaming JSON (expected '${String.fromCharCode(expectedCode)}', got '${got}')`
      );
    }
    pos++;
  };

  const readJsonStringLiteral = () => {
    skipWs();
    if (!ensure(1) || buf[pos] !== 34) {
      const got = pos < buf.length ? String.fromCharCode(buf[pos]) : 'EOF';
      throw new SyntaxError(`Expected JSON string opening quote, got '${got}'`);
    }
    let start = pos;
    let i = pos + 1;
    let escaped = false;
    while (true) {
      while (i < buf.length) {
        const ch = buf[i];
        if (escaped) {
          escaped = false;
        } else if (ch === 92) {
          escaped = true;
        } else if (ch === 34) {
          const rawStr = buf.subarray(start, i + 1).toString('utf8');
          pos = i + 1;
          return JSON.parse(rawStr);
        }
        i++;
      }
      if (buf.length - start > MAX_SINGLE_LEDGER_VALUE_CHARS) {
        throw new SyntaxError('JSON string literal exceeds streaming safety limit');
      }
      if (start > 0) {
        buf = Buffer.from(buf.subarray(start));
        bufFileStart += start;
        i -= start;
        pos = 0;
        start = 0;
      }
      const prevLen = buf.length;
      if (!refill() && buf.length === prevLen) {
        throw new SyntaxError('Unterminated JSON string in streaming ledger');
      }
    }
  };

  const readJsonValueWithRange = () => {
    skipWs();
    if (!ensure(1)) {
      throw new SyntaxError('Unexpected EOF while reading JSON value');
    }
    const first = buf[pos];
    if (first === 34) {
      let start = pos;
      const byteStart = bufFileStart + start;
      let i = pos + 1;
      let escaped = false;
      while (true) {
        while (i < buf.length) {
          const ch = buf[i];
          if (escaped) escaped = false;
          else if (ch === 92) escaped = true;
          else if (ch === 34) {
            const raw = buf.subarray(start, i + 1).toString('utf8');
            const byteEnd = bufFileStart + i + 1;
            pos = i + 1;
            return { raw, byteStart, byteEnd };
          }
          i++;
        }
        if (buf.length - start > MAX_SINGLE_LEDGER_VALUE_CHARS) {
          throw new SyntaxError('JSON string value exceeds streaming safety limit');
        }
        if (start > 0) {
          buf = Buffer.from(buf.subarray(start));
          bufFileStart += start;
          i -= start;
          pos = 0;
          start = 0;
        }
        if (!refill()) throw new SyntaxError('Unterminated JSON string value');
      }
    }
    if (first === 123 || first === 91) {
      let start = pos;
      const byteStart = bufFileStart + start;
      let i = pos + 1;
      let depth = 1;
      let inStr = false;
      let escaped = false;
      while (true) {
        while (i < buf.length) {
          const ch = buf[i];
          if (inStr) {
            if (escaped) escaped = false;
            else if (ch === 92) escaped = true;
            else if (ch === 34) inStr = false;
          } else if (ch === 34) {
            inStr = true;
          } else if (ch === 123 || ch === 91) {
            depth++;
          } else if (ch === 125 || ch === 93) {
            depth--;
            if (depth === 0) {
              const raw = buf.subarray(start, i + 1).toString('utf8');
              const byteEnd = bufFileStart + i + 1;
              pos = i + 1;
              return { raw, byteStart, byteEnd };
            }
          }
          i++;
        }
        if (buf.length - start > MAX_SINGLE_LEDGER_VALUE_CHARS) {
          throw new SyntaxError('JSON object/array entry exceeds streaming safety limit');
        }
        if (start > 0) {
          buf = Buffer.from(buf.subarray(start));
          bufFileStart += start;
          i -= start;
          pos = 0;
          start = 0;
        }
        if (!refill()) throw new SyntaxError('Unterminated JSON object/array in streaming ledger');
      }
    }
    let start = pos;
    const byteStart = bufFileStart + start;
    let i = pos;
    while (true) {
      while (i < buf.length) {
        const c = buf[i];
        if (c === 44 || c === 125 || c === 93 || c === 32 || c === 10 || c === 13 || c === 9) {
          const raw = buf.subarray(start, i).toString('utf8');
          const byteEnd = bufFileStart + i;
          pos = i;
          return { raw, byteStart, byteEnd };
        }
        i++;
      }
      if (buf.length - start > 1024) {
        throw new SyntaxError('Invalid JSON primitive literal in streaming ledger');
      }
      if (start > 0) {
        buf = Buffer.from(buf.subarray(start));
        bufFileStart += start;
        i -= start;
        pos = 0;
        start = 0;
      }
      if (!refill()) {
        const raw = buf.subarray(start).toString('utf8');
        const byteEnd = bufFileStart + buf.length;
        pos = buf.length;
        return { raw, byteStart, byteEnd };
      }
    }
  };

  try {
    const meta = {
      totalCalls: 0,
      skippedCorruptCalls: 0,
      hasCalls: false,
      totalAnnotationConfigs: 0,
      totalRequestAnnotations: 0
    };
    const onAnnotationConfig =
      typeof options.onAnnotationConfig === 'function' ? options.onAnnotationConfig : null;
    const onRequestAnnotation =
      typeof options.onRequestAnnotation === 'function' ? options.onRequestAnnotation : null;
    expectByte(123);
    let firstTop = true;
    while (true) {
      const ch = peekByte();
      if (ch === 125) {
        pos++;
        break;
      }
      if (!firstTop) {
        expectByte(44);
      }
      firstTop = false;
      const topKey = readJsonStringLiteral();
      expectByte(58);
      if (topKey === 'calls' && peekByte() === 123) {
        meta.hasCalls = true;
        expectByte(123);
        let firstCall = true;
        while (true) {
          const cCh = peekByte();
          if (cCh === 125) {
            pos++;
            break;
          }
          if (!firstCall) {
            expectByte(44);
          }
          firstCall = false;
          const callKey = readJsonStringLiteral();
          expectByte(58);
          const { raw, byteStart, byteEnd } = readJsonValueWithRange();
          let parsedEntry = null;
          try {
            parsedEntry = JSON.parse(raw);
          } catch {
            meta.skippedCorruptCalls += 1;
            compactBuf(false);
            continue;
          }
          const sanitizedEntry = sanitizeStreamedLedgerCallEntry(parsedEntry);
          if (!sanitizedEntry) {
            meta.skippedCorruptCalls += 1;
            compactBuf(false);
            continue;
          }
          meta.totalCalls += 1;
          if (typeof onCall === 'function') {
            onCall(callKey, sanitizedEntry, byteStart, byteEnd);
          }
          compactBuf(false);
        }
      } else if (
        (topKey === 'annotationConfigs' || topKey === 'requestAnnotations') &&
        peekByte() === 91
      ) {
        expectByte(91);
        let firstItem = true;
        while (true) {
          const aCh = peekByte();
          if (aCh === 93) {
            pos++;
            break;
          }
          if (!firstItem) {
            expectByte(44);
          }
          firstItem = false;
          const { raw } = readJsonValueWithRange();
          let parsedItem = null;
          try {
            parsedItem = JSON.parse(raw);
          } catch {
            compactBuf(false);
            continue;
          }
          if (parsedItem && typeof parsedItem === 'object' && !Array.isArray(parsedItem)) {
            if (topKey === 'annotationConfigs') {
              meta.totalAnnotationConfigs += 1;
              if (onAnnotationConfig) onAnnotationConfig(parsedItem);
            } else {
              meta.totalRequestAnnotations += 1;
              if (onRequestAnnotation) onRequestAnnotation(parsedItem);
            }
          }
          compactBuf(false);
        }
      } else {
        const { raw } = readJsonValueWithRange();
        const parsedTop = JSON.parse(raw);
        if (topKey !== '__proto__' && topKey !== 'constructor' && topKey !== 'prototype') {
          meta[topKey] = parsedTop;
        }
      }
      compactBuf(false);
    }
    skipWs();
    if (ensure(1)) {
      throw new SyntaxError(
        `Unexpected trailing character '${String.fromCharCode(buf[pos])}' after root JSON object`
      );
    }
    meta.fileSize = bufFileStart + buf.length;
    return meta;
  } finally {
    try {
      fsImpl.closeSync(fd);
    } catch {}
  }
}

function readLedgerCallSlicesSync(targetPath, byteRanges = [], options = {}) {
  if (!Array.isArray(byteRanges) || byteRanges.length === 0) return [];
  const fsImpl = options.fs || fs;
  const resolved = path.resolve(targetPath);
  const validRanges = [];
  for (const r of byteRanges) {
    if (!Array.isArray(r) || r.length < 2) continue;
    const s = Number(r[0]);
    const e = Number(r[1]);
    if (
      Number.isInteger(s) &&
      Number.isInteger(e) &&
      s >= 0 &&
      e > s &&
      e - s <= MAX_SINGLE_LEDGER_VALUE_CHARS
    ) {
      validRanges.push([s, e]);
    }
  }
  if (validRanges.length === 0) return [];
  validRanges.sort((a, b) => a[0] - b[0]);

  const mergeGap = Number.isInteger(options.mergeGapBytes)
    ? Math.max(0, options.mergeGapBytes)
    : 32768;
  const maxBatchBytes = Number.isInteger(options.maxBatchBytes)
    ? Math.max(65536, options.maxBatchBytes)
    : 512 * 1024;
  const batches = [];
  for (const range of validRanges) {
    const prev = batches[batches.length - 1];
    if (prev && range[0] - prev.end <= mergeGap && range[1] - prev.start <= maxBatchBytes) {
      prev.end = Math.max(prev.end, range[1]);
      prev.ranges.push(range);
    } else {
      batches.push({ start: range[0], end: range[1], ranges: [range] });
    }
  }

  const out = [];
  const fd = fsImpl.openSync(resolved, 'r');
  try {
    for (const batch of batches) {
      const len = batch.end - batch.start;
      const chunk = Buffer.allocUnsafe(len);
      let filled = 0;
      while (filled < len) {
        const n = fsImpl.readSync(fd, chunk, filled, len - filled, batch.start + filled);
        if (n <= 0) break;
        filled += n;
      }
      if (filled <= 0) continue;
      for (const [s, e] of batch.ranges) {
        const relStart = s - batch.start;
        const relEnd = e - batch.start;
        if (relStart < 0 || relEnd > filled) continue;
        try {
          const parsed = JSON.parse(chunk.subarray(relStart, relEnd).toString('utf8'));
          const sanitized = sanitizeStreamedLedgerCallEntry(parsed);
          if (sanitized) out.push(sanitized);
        } catch {}
      }
    }
  } finally {
    try {
      fsImpl.closeSync(fd);
    } catch {}
  }
  return out;
}

function computeFileHeadTailFingerprintSync(targetPath, options = {}) {
  const fsImpl = options.fs || fs;
  const resolved = path.resolve(targetPath);
  const st = fsImpl.statSync(resolved);
  if (!st || !st.isFile()) return null;
  const sampleBytes = 32768;
  const fd = fsImpl.openSync(resolved, 'r');
  try {
    const headLen = Math.min(st.size, sampleBytes);
    const headBuf = Buffer.allocUnsafe(headLen);
    let headRead = 0;
    while (headRead < headLen) {
      const n = fsImpl.readSync(fd, headBuf, headRead, headLen - headRead, headRead);
      if (n <= 0) break;
      headRead += n;
    }
    const headHash = crypto
      .createHash('sha256')
      .update(headBuf.subarray(0, headRead))
      .digest('hex')
      .slice(0, 16);
    let tailHash = headHash;
    if (st.size > sampleBytes) {
      const tailLen = Math.min(st.size, sampleBytes);
      const tailPos = Math.max(0, st.size - tailLen);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      let tailRead = 0;
      while (tailRead < tailLen) {
        const n = fsImpl.readSync(fd, tailBuf, tailRead, tailLen - tailRead, tailPos + tailRead);
        if (n <= 0) break;
        tailRead += n;
      }
      tailHash = crypto
        .createHash('sha256')
        .update(tailBuf.subarray(0, tailRead))
        .digest('hex')
        .slice(0, 16);
    }
    return {
      size: st.size,
      mtimeMs: Math.trunc(st.mtimeMs),
      headHash,
      tailHash
    };
  } finally {
    try {
      fsImpl.closeSync(fd);
    } catch {}
  }
}

function cleanupStaleLedgerTempFiles(targetDir, options = {}) {
  const fsImpl = options.fs || fs;
  const rawMinAge = parseStorageFiniteNum(options.minAgeMs);
  const minAgeMs = rawMinAge !== null && rawMinAge >= 0 ? rawMinAge : 60000;
  const rawNow = parseStorageFiniteNum(options.nowMs);
  const nowMs = rawNow !== null && rawNow > 0 ? rawNow : Date.now();
  const rawEpermMaxAge = parseStorageFiniteNum(
    options.epermMaxAgeMs !== undefined ? options.epermMaxAgeMs : options.hardMaxAgeMs
  );
  const epermMaxAgeMs =
    rawEpermMaxAge !== null && rawEpermMaxAge >= 0
      ? rawEpermMaxAge
      : DEFAULT_STALE_TMP_EPERM_HARD_MAX_AGE_MS;
  const result = { ok: true, skippedReason: null, removed: [], kept: [], totalFreedBytes: 0 };
  if (!targetDir || typeof targetDir !== 'string') {
    return { ...result, ok: false, skippedReason: 'invalid_dir' };
  }
  const dir = path.resolve(targetDir);
  const resolvedLedger = path.resolve(dir, 'pricing_ledger_v1.json');
  const lockCandidates = [
    `${resolvedLedger}.lock`,
    path.join(dir, `.${path.basename(resolvedLedger)}.lock`)
  ];
  let ledgerSt = null;
  try {
    if (!fsImpl.existsSync(resolvedLedger)) {
      return { ...result, skippedReason: 'ledger_missing' };
    }
    ledgerSt = fsImpl.statSync(resolvedLedger);
    if (!ledgerSt.isFile() || ledgerSt.size <= 0) {
      return { ...result, skippedReason: 'ledger_invalid' };
    }
  } catch {
    return { ...result, skippedReason: 'ledger_stat_failed' };
  }

  for (const lockPath of lockCandidates) {
    try {
      if (fsImpl.existsSync(lockPath)) {
        const lockSt = fsImpl.statSync(lockPath);
        const lockAge = nowMs - (lockSt.mtimeMs || 0);
        let lockActive = lockAge < 60000;
        try {
          const meta = parseLockFileMetadata(fsImpl.readFileSync(lockPath, 'utf8'));
          if (meta && Number.isInteger(meta.pid) && meta.pid > 0) {
            const lockPidState = resolveTempPidState(meta.pid, options);
            if (lockPidState === 'alive') {
              lockActive = true;
            } else if (lockPidState === 'eperm') {
              lockActive = lockAge < 60000;
            } else {
              lockActive = lockAge < 15000;
            }
          }
        } catch {}
        if (lockActive) {
          return { ...result, skippedReason: 'lock_active' };
        }
      }
    } catch {}
  }

  const tmpPattern = /^\.pricing_ledger_v1\.json\.(\d+)\.\d+\.[0-9a-f]+\.tmp$/i;
  let names = [];
  try {
    names = fsImpl.readdirSync(dir);
  } catch {
    return { ...result, ok: false, skippedReason: 'readdir_failed' };
  }

  for (const name of names) {
    const m = tmpPattern.exec(name);
    if (!m) continue;
    const fullPath = path.join(dir, name);
    try {
      const lst =
        typeof fsImpl.lstatSync === 'function'
          ? fsImpl.lstatSync(fullPath)
          : fsImpl.statSync(fullPath);
      if (!lst.isFile() || (typeof lst.isSymbolicLink === 'function' && lst.isSymbolicLink())) {
        result.kept.push({ name, reason: 'not_regular_file' });
        continue;
      }
      if (!(lst.mtimeMs < ledgerSt.mtimeMs)) {
        result.kept.push({ name, reason: 'not_older_than_ledger', size: lst.size });
        continue;
      }
      const ageMs = nowMs - (lst.mtimeMs || 0);
      if (ageMs < minAgeMs) {
        result.kept.push({ name, reason: 'too_recent', size: lst.size });
        continue;
      }
      const tmpPid = Number(m[1]);
      if (Number.isInteger(tmpPid) && tmpPid === process.pid) {
        result.kept.push({ name, reason: 'current_process_pid', size: lst.size });
        continue;
      }
      const pidState = resolveTempPidState(tmpPid, options);
      if (pidState === 'alive') {
        result.kept.push({ name, reason: 'process_alive', pid: tmpPid, size: lst.size });
        continue;
      }
      if (pidState === 'eperm' && ageMs < epermMaxAgeMs) {
        result.kept.push({ name, reason: 'process_eperm_within_cap', pid: tmpPid, size: lst.size });
        continue;
      }
      fsImpl.unlinkSync(fullPath);
      result.removed.push({
        name,
        path: fullPath,
        size: lst.size,
        mtimeMs: Math.trunc(lst.mtimeMs),
        ...(pidState === 'eperm' ? { reason: 'eperm_hard_age_cap' } : {})
      });
      result.totalFreedBytes += lst.size;
    } catch (err) {
      result.kept.push({ name, reason: err?.code || 'unlink_failed' });
    }
  }
  return result;
}

function probeProcessAliveState(pid, killFn = process.kill) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return 'dead';
  if (num === process.pid) return 'alive';
  try {
    killFn(num, 0);
    return 'alive';
  } catch (err) {
    if (err && err.code === 'ESRCH') return 'dead';
    if (err && err.code === 'EPERM') return 'eperm';
    return 'alive';
  }
}

function resolveTempPidState(pid, options = {}) {
  if (typeof options.isProcessAlive === 'function') {
    try {
      const status = options.isProcessAlive(pid);
      if (status === 'eperm' || status === 'alive' || status === 'dead') return status;
      return status ? 'alive' : 'dead';
    } catch (err) {
      if (err && err.code === 'EPERM') return 'eperm';
      if (err && err.code === 'ESRCH') return 'dead';
      return 'alive';
    }
  }
  const killFn = typeof options.processKill === 'function' ? options.processKill : process.kill;
  return probeProcessAliveState(pid, killFn);
}

function isProcessAliveSafe(pid) {
  return probeProcessAliveState(pid) !== 'dead';
}

function cleanupStalePluginDataTempFiles(agDir, options = {}) {
  const fsImpl = options.fs || fs;
  const rawMinAge = parseStorageFiniteNum(options.minAgeMs);
  const minAgeMs = rawMinAge !== null && rawMinAge >= 0 ? rawMinAge : 60000;
  const rawEpermMaxAge = parseStorageFiniteNum(
    options.epermMaxAgeMs !== undefined ? options.epermMaxAgeMs : options.hardMaxAgeMs
  );
  const epermMaxAgeMs =
    rawEpermMaxAge !== null && rawEpermMaxAge >= 0
      ? rawEpermMaxAge
      : DEFAULT_STALE_TMP_EPERM_HARD_MAX_AGE_MS;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const result = {
    ok: true,
    agDir: agDir ? path.resolve(agDir) : '',
    removed: [],
    kept: [],
    totalFreedBytes: 0
  };
  if (!agDir || typeof agDir !== 'string') {
    return { ...result, ok: false, skippedReason: 'invalid_dir' };
  }

  const resolvedAgDir = path.resolve(agDir);
  result.agDir = resolvedAgDir;
  const rootTmpPattern =
    /^\.?(?:pricing_ledger_v1|transcript_scan_cache_v1|token_history_snapshot_cache_v1|db_speed_meta_cache_v1|token_usage_archive_v\d+|custom_plan_v1|session_status_v1)\.json\.(\d+)(?:\.[0-9a-f.]+)?\.tmp$/i;
  const partTmpPattern =
    /^\.?(?:acct_[0-9a-f]{16}|unattributed)\.json\.(\d+)(?:\.[0-9a-f.]+)?\.tmp$/i;

  const scanTargets = [
    { dir: resolvedAgDir, pattern: rootTmpPattern, scope: 'root' },
    {
      dir: path.join(resolvedAgDir, 'account_ledgers'),
      pattern: partTmpPattern,
      scope: 'account_ledgers'
    }
  ];

  for (const target of scanTargets) {
    let names = [];
    try {
      if (!fsImpl.existsSync(target.dir)) continue;
      names = fsImpl.readdirSync(target.dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = target.pattern.exec(name);
      if (!m) continue;
      const fullPath = path.join(target.dir, name);
      try {
        const lst =
          typeof fsImpl.lstatSync === 'function'
            ? fsImpl.lstatSync(fullPath)
            : fsImpl.statSync(fullPath);
        if (!lst.isFile() || (typeof lst.isSymbolicLink === 'function' && lst.isSymbolicLink())) {
          result.kept.push({ scope: target.scope, name, reason: 'not_regular_file' });
          continue;
        }
        const ageMs = nowMs - (lst.mtimeMs || 0);
        if (ageMs < minAgeMs) {
          result.kept.push({ scope: target.scope, name, reason: 'too_recent', size: lst.size });
          continue;
        }
        const tmpPid = Number(m[1]);
        const pidState = resolveTempPidState(tmpPid, options);
        if (pidState === 'alive') {
          result.kept.push({
            scope: target.scope,
            name,
            reason: 'process_alive',
            pid: tmpPid,
            size: lst.size
          });
          continue;
        }
        if (pidState === 'eperm' && ageMs < epermMaxAgeMs) {
          result.kept.push({
            scope: target.scope,
            name,
            reason: 'process_eperm_within_cap',
            pid: tmpPid,
            size: lst.size
          });
          continue;
        }
        fsImpl.unlinkSync(fullPath);
        result.removed.push({
          scope: target.scope,
          name,
          path: fullPath,
          pid: tmpPid,
          size: lst.size,
          mtimeMs: Math.trunc(lst.mtimeMs || 0),
          ...(pidState === 'eperm' ? { reason: 'eperm_hard_age_cap' } : {})
        });
        result.totalFreedBytes += lst.size;
      } catch (err) {
        result.kept.push({ scope: target.scope, name, reason: err?.code || 'unlink_failed' });
      }
    }
  }
  return result;
}

function pruneStaleJsonTempFilesSync(dirPath, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fsImpl = opts.fs || fs;
  const rawMaxAge = parseStorageFiniteNum(opts.maxAgeMs);
  const maxAgeMs =
    rawMaxAge !== null && rawMaxAge >= 0 ? rawMaxAge : DEFAULT_STALE_JSON_TMP_MAX_AGE_MS;
  const rawForceAge = parseStorageFiniteNum(opts.forceAgeMs);
  const forceAgeMs =
    rawForceAge !== null && rawForceAge >= 0 ? rawForceAge : DEFAULT_STALE_JSON_TMP_FORCE_AGE_MS;
  const rawNow = parseStorageFiniteNum(opts.nowMs);
  const nowMs = rawNow !== null && rawNow > 0 ? rawNow : Date.now();
  const isAliveFn =
    typeof opts.isProcessAlive === 'function' ? opts.isProcessAlive : isProcessAliveSafe;

  const summary = { scanned: 0, removed: 0, skipped: 0 };
  if (!dirPath || typeof dirPath !== 'string') {
    return summary;
  }

  const resolvedDir = path.resolve(dirPath);
  let names;
  try {
    names = fsImpl.readdirSync(resolvedDir);
  } catch {
    return summary;
  }
  if (!Array.isArray(names) || names.length === 0) {
    return summary;
  }

  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (typeof name !== 'string') continue;
    const match = SAFE_WRITE_JSON_TMP_PATTERN.exec(name);
    if (!match) continue;

    const baseName = match[1];
    const tmpPid = Number(match[2]);
    const tmpTs = Number(match[3]);
    if (
      !baseName ||
      baseName === '.' ||
      baseName === '..' ||
      !baseName.trim() ||
      !Number.isInteger(tmpPid) ||
      tmpPid <= 0 ||
      !Number.isFinite(tmpTs) ||
      tmpTs <= 0
    ) {
      continue;
    }

    summary.scanned += 1;
    const fullPath = path.join(resolvedDir, name);
    try {
      const lst =
        typeof fsImpl.lstatSync === 'function'
          ? fsImpl.lstatSync(fullPath)
          : fsImpl.statSync(fullPath);
      if (
        !lst ||
        typeof lst.isFile !== 'function' ||
        !lst.isFile() ||
        (typeof lst.isSymbolicLink === 'function' && lst.isSymbolicLink())
      ) {
        summary.skipped += 1;
        continue;
      }

      const ageMs = nowMs - (Number(lst.mtimeMs) || 0);
      if (!Number.isFinite(ageMs) || ageMs < maxAgeMs) {
        summary.skipped += 1;
        continue;
      }

      const forceExpired = ageMs >= forceAgeMs;
      if (!forceExpired && isAliveFn(tmpPid)) {
        summary.skipped += 1;
        continue;
      }

      fsImpl.unlinkSync(fullPath);
      summary.removed += 1;
    } catch {
      summary.skipped += 1;
    }
  }

  return summary;
}

function readLedgerJsonStreamingSync(targetPath, options = {}) {
  const plainCalls = {};
  const meta = streamLedgerCallsSync(
    targetPath,
    (callKey, parsedEntry) => {
      if (callKey !== '__proto__' && callKey !== 'constructor' && callKey !== 'prototype') {
        plainCalls[callKey] = parsedEntry;
      }
    },
    options
  );
  const result = {};
  for (const [k, v] of Object.entries(meta)) {
    if (k === 'totalCalls' || k === 'skippedCorruptCalls' || k === 'hasCalls' || k === 'fileSize')
      continue;
    result[k] = v;
  }
  if (meta.hasCalls) {
    result.calls = plainCalls;
  }
  return result;
}

function writeMapJsonStreamingSync(
  targetPath,
  headerFields = {},
  mapKey = 'calls',
  mapObj = {},
  options = {}
) {
  const fsImpl = options.fs || fs;
  if (!targetPath || typeof targetPath !== 'string') {
    return { ok: false, phase: 'argument', error: '目标文件路径无效', path: targetPath };
  }
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      phase: 'mkdir',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '创建父目录失败',
      path: resolved
    };
  }
  try {
    if (fsImpl.existsSync(resolved)) {
      const st = fsImpl.statSync(resolved);
      if (st.isDirectory()) {
        return {
          ok: false,
          phase: 'validate_target',
          code: 'EISDIR',
          error: '目标路径是一个目录，无法写入文件',
          path: resolved
        };
      }
    }
  } catch (err) {
    return {
      ok: false,
      phase: 'stat',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '检查目标路径失败',
      path: resolved
    };
  }

  const baseName = path.basename(resolved);
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = path.join(dir, `.${baseName}.${process.pid}.${Date.now()}.${rand}.tmp`);

  let fd = null;
  let bytesWritten = 0;
  const writeChunk = (str) => {
    const b = Buffer.from(str, 'utf8');
    fsImpl.writeSync(fd, b, 0, b.length);
    bytesWritten += b.length;
  };

  try {
    fd = fsImpl.openSync(tmpPath, 'w');
    const headParts = [];
    for (const k of Object.keys(headerFields || {})) {
      const v = headerFields[k];
      if (v === undefined) continue;
      headParts.push(`${JSON.stringify(k)}:${JSON.stringify(v)}`);
    }
    const prefix = headParts.length
      ? `{${headParts.join(',')},${JSON.stringify(mapKey)}:{\n`
      : `{${JSON.stringify(mapKey)}:{\n`;
    writeChunk(prefix);

    const BATCH_SIZE = 256;
    const batch = [];
    let firstEntry = true;
    const srcMap = mapObj && typeof mapObj === 'object' ? mapObj : {};
    for (const k in srcMap) {
      if (!Object.hasOwn(srcMap, k)) continue;
      const val = srcMap[k];
      if (val === undefined) continue;
      const serializedVal = JSON.stringify(val);
      if (serializedVal === undefined) continue;
      batch.push(`${firstEntry ? '' : ',\n'}${JSON.stringify(k)}:${serializedVal}`);
      firstEntry = false;
      if (batch.length >= BATCH_SIZE) {
        writeChunk(batch.join(''));
        batch.length = 0;
      }
    }
    if (batch.length) {
      writeChunk(batch.join(''));
      batch.length = 0;
    }
    writeChunk('\n}}\n');
    const tmpStat = fsImpl.fstatSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
    if (tmpStat.size !== bytesWritten) {
      throw new Error(`临时文件字节数不匹配 (expected=${bytesWritten}, actual=${tmpStat.size})`);
    }
  } catch (err) {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch {}
      fd = null;
    }
    unlinkTempWithDeferredRetry(fsImpl, tmpPath);
    return {
      ok: false,
      phase: 'write_temp',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '流式写入临时文件失败',
      path: resolved
    };
  }

  try {
    const vfd = fsImpl.openSync(tmpPath, 'r');
    try {
      const st = fsImpl.fstatSync(vfd);
      if (st.size !== bytesWritten || st.size < 6) {
        throw new Error('临时文件大小校验失败');
      }
      const headLen = Math.min(256, st.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      fsImpl.readSync(vfd, headBuf, 0, headLen, 0);
      const headStr = headBuf.toString('utf8');
      if (!headStr.startsWith('{') || !headStr.includes(JSON.stringify(mapKey))) {
        throw new Error('临时文件头部结构校验失败');
      }
      const tailLen = Math.min(16, st.size);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      fsImpl.readSync(vfd, tailBuf, 0, tailLen, st.size - tailLen);
      if (!tailBuf.toString('utf8').trimEnd().endsWith('}}')) {
        throw new Error('临时文件尾部结构校验失败');
      }
    } finally {
      try {
        fsImpl.closeSync(vfd);
      } catch {}
    }
  } catch (err) {
    unlinkTempWithDeferredRetry(fsImpl, tmpPath);
    return {
      ok: false,
      phase: 'pre_verify',
      ...(err?.code ? { code: err.code } : {}),
      error: err?.message || '流式临时文件校验失败',
      path: resolved
    };
  }

  try {
    renameFileWithTransientRetrySync(fsImpl, tmpPath, resolved, options);
  } catch (renameErr) {
    unlinkTempWithDeferredRetry(fsImpl, tmpPath);
    return {
      ok: false,
      phase: 'rename',
      ...(renameErr?.code ? { code: renameErr.code } : {}),
      error: renameErr?.message || '重命名替换目标文件失败',
      path: resolved
    };
  }

  try {
    const finalStat = fsImpl.statSync(resolved);
    if (!finalStat.isFile() || finalStat.size !== bytesWritten) {
      throw new Error(`替换后文件大小不匹配 (expected=${bytesWritten}, actual=${finalStat.size})`);
    }
  } catch (postErr) {
    return {
      ok: false,
      phase: 'post_verify',
      ...(postErr?.code ? { code: postErr.code } : {}),
      error: postErr?.message || '替换后校验失败',
      path: resolved
    };
  }

  return { ok: true, path: resolved, bytesWritten };
}

const PERSONAL_RULE_HEADER =
  '---\ntrigger: always_on\ndescription: Personal reply preferences from Antigravity settings\n---\n';

function personalInstructions(request, home = require('os').homedir()) {
  const file = path.join(home, '.gemini', 'config', 'rules', 'context-viewer-reply-preferences.md');
  function read() {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 24000) throw new Error('conflict');
      const raw = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      if (!raw.startsWith(PERSONAL_RULE_HEADER)) throw new Error('conflict');
      return { text: raw.slice(PERSONAL_RULE_HEADER.length), exists: true };
    } catch (error) {
      if (error.code === 'ENOENT') return { text: '', exists: false };
      throw error;
    }
  }
  try {
    if (request?.action === 'read') return { ok: true, text: read().text };
    if (
      request?.action !== 'save' ||
      typeof request.text !== 'string' ||
      typeof request.previous !== 'string'
    ) {
      return { ok: false, code: 'invalid' };
    }
    const text = request.text.trim() ? request.text.replace(/\r\n/g, '\n') : '';
    const raw = PERSONAL_RULE_HEADER + text;
    if (Buffer.byteLength(raw, 'utf8') > 24000) return { ok: false, code: 'size' };
    return withFileLockSync(file, () => {
      const current = read();
      if (current.text !== request.previous) {
        if (current.text === text) return { ok: true, text };
        return { ok: false, code: 'conflict' };
      }
      if (!text && current.exists) fs.unlinkSync(file);
      if (text && text !== current.text) {
        const temp = file + '.' + crypto.randomUUID() + '.tmp';
        try {
          fs.writeFileSync(temp, raw, { flag: 'wx', mode: 0o600 });
          renameFileWithTransientRetrySync(fs, temp, file);
        } finally {
          fs.rmSync(temp, { force: true });
        }
      }
      return { ok: true, text };
    });
  } catch (error) {
    return { ok: false, code: error.message === 'conflict' ? 'conflict' : 'io' };
  }
}

async function getConnectorNames(home = require('os').homedir()) {
  const file = path.join(home, '.gemini', 'config', 'mcp_config.json');
  try {
    const raw = await fs.promises.readFile(file, 'utf8');
    const trimmed = raw.replace(/^\uFEFF/, '').trim();
    if (!trimmed) return { ok: true, connectors: [] };
    const data = JSON.parse(trimmed);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false };
    const servers = data.mcpServers !== undefined ? data.mcpServers : {};
    if (servers === null || typeof servers !== 'object' || Array.isArray(servers))
      return { ok: false };
    return { ok: true, connectors: Object.keys(servers) };
  } catch (error) {
    return error.code === 'ENOENT' ? { ok: true, connectors: [] } : { ok: false };
  }
}

const PROJECT_MEMORY_HEADER =
  '---\ntrigger: always_on\ndescription: AGY project memory\n---\n<!-- agy-project-memory:v1 ';
const AGENT_NOTE_MAX_BYTES = 32 * 1024;
const AGENT_NOTE_PREFIX = 'agent-file/';
const AGENT_MEMORY_GUIDE = [
  'Project auto memory is enabled. Use file tools to read relevant Markdown notes in the project memory directory when starting work.',
  'As you work, save durable corrections, verified project facts, team preferences and the reasons behind decisions there, without waiting to be asked. Skip temporary tasks, credentials and information already saved.',
  'Write in the conversation language. Use one YYYY-MM-DD-topic.md per learning, with a descriptive heading, what was learned, why it matters and when to apply it. Update an existing topic when appropriate.',
  'Before accessing notes, confirm the active agy-project-memory.md rule still exists in this project. If it is gone, stop reading and writing memory. Respect a request to pause or forget. Never edit project instructions or this managed rule to store a note.'
].join('\n');

function isAgentNoteName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 180 &&
    !name.startsWith('.') &&
    !name.includes('..') &&
    !name.includes('/') &&
    !name.includes('\\') &&
    path.basename(name) === name &&
    /^[\p{L}\p{N} _.-]+\.md$/iu.test(name)
  );
}

function readAgentMemoryNote(folder, name) {
  if (!isAgentNoteName(name)) return null;
  const resolvedFolder = path.resolve(folder);
  const file = path.resolve(resolvedFolder, name);
  if (!file.startsWith(resolvedFolder + path.sep)) return null;
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (
    !entry?.isFile() ||
    entry.isSymbolicLink() ||
    entry.nlink !== 1 ||
    entry.size > AGENT_NOTE_MAX_BYTES
  )
    return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (
      stat.dev !== entry.dev ||
      stat.ino !== entry.ino ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > AGENT_NOTE_MAX_BYTES
    )
      return null;
    const text = fs.readFileSync(fd, 'utf8');
    const title = text.match(/^#\s+(.+?)\s*$/m)?.[1] || name.slice(0, -3);
    const day = /^(\d{4}-\d{2}-\d{2})(?:[-_ ]|$)/.exec(name.slice(0, -3))?.[1];
    return {
      id: AGENT_NOTE_PREFIX + name,
      source: 'agent',
      title,
      text,
      path: file,
      day,
      at: stat.birthtimeMs || stat.mtimeMs,
      updatedAt: stat.mtimeMs
    };
  } finally {
    fs.closeSync(fd);
  }
}
const PROJECT_MEMORY_SENSITIVE_PATTERN =
  /(?:api.?key|password|secret|bearer\s|token\s*[:=]|private_key\s*[:=]|authorization\s*[:=]\s*(?:basic|bearer)\b|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|密码|密钥|私钥|https?:\/\/\S+\?|\b(?:sk-(?:ant-)?[a-z0-9_-]{16,}|gh[po]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[a-z0-9-]{10,})\b)/i;

function isSensitiveProjectMemoryText(text) {
  return typeof text === 'string' && PROJECT_MEMORY_SENSITIVE_PATTERN.test(text);
}

function computeProjectMemoryNoteId(text) {
  return crypto
    .createHash('sha256')
    .update(String(text).normalize('NFC'))
    .digest('hex')
    .slice(0, 24);
}

function projectMemoryCandidates(input) {
  const preference =
    /^(?:请(?:帮我)?记住|记住|以后|今后|在这个项目|这个项目(?:里|中|默认)|本项目|项目约定|我的偏好|remember\b|for this project\b|in this project\b|we (?:always|prefer|decided)\b|i prefer\b|always use\b)/i;
  const listHeader =
    /^(?:(?:请(?:帮我)?)?记住|(?:以下(?:是|为))?.*(?:长期约定|项目约定|长期偏好)|(?:please )?remember\b|(?:long.term|project) (?:conventions|preferences|rules)\b).*[:：]$/i;
  const temporary =
    /(?:不要记住|不要保存|仅限本轮|只(?:在|限)本次|仅供本次|本轮临时|do not (?:remember|save)|this (?:turn|demo) only)/i;
  const result = [];
  let inCode = false,
    inList = false;
  for (const raw of input.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(?:~~~|\x60\x60\x60)/.test(line)) {
      inCode = !inCode;
      inList = false;
      continue;
    }
    if (inCode || !line) continue;
    const item = /^(?:[-*+]|\d{1,3}[.)、])\s*(\S.*)$/.exec(line);
    if (!item) {
      inList =
        listHeader.test(line) && !temporary.test(line) && !isSensitiveProjectMemoryText(line);
      if (inList) continue;
    }
    const value = (item ? item[1] : line)
      .replace(
        /([。！？.!?])\s*(?:只(?:需)?回复|请(?:只|简单)回复|不要调用工具|just (?:reply|respond)|reply only).*$/iu,
        '$1'
      )
      .trim();
    if (
      ((item && inList) || preference.test(value)) &&
      value.length >= 5 &&
      value.length <= 420 &&
      !isSensitiveProjectMemoryText(value) &&
      !temporary.test(value)
    )
      result.push(value);
  }
  return result;
}
function normalizeProjectMemoryNoteText(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function manageProjectMemory(root, request) {
  const legacyPrompt =
    '\n# Project memory\nUse these preferences from earlier local chats only when relevant to the current project. Current user instructions take precedence.\n\n';
  const oldPrompt =
    legacyPrompt.trimEnd() +
    '\nThis file is generated by Antigravity Context Viewer. The app saves notes from user messages. Do not edit this file or create another memory file.\n\n';
  const rulePrompt =
    legacyPrompt.trimEnd() +
    '\n' +
    AGENT_MEMORY_GUIDE +
    '\nProject memory directory (relative to this workspace): .agents/project-memory/\n\n';
  try {
    if (!root || !path.isAbsolute(root)) return { ok: false, code: 'no-project' };
    const workspace = fs.realpathSync(root);
    if (workspace === path.parse(workspace).root || /^[\\/]{2}/.test(workspace))
      return { ok: false, code: 'no-project' };
    const dir = path.join(workspace, '.agents');
    const rules = path.join(dir, 'rules');
    const active = path.join(rules, 'agy-project-memory.md');
    const parked = path.join(dir, 'agy-project-memory.paused');
    const agentFolder = path.join(dir, 'project-memory');
    const checked = (file, directory) => {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (
        stat &&
        (stat.isSymbolicLink() ||
          !(directory ? stat.isDirectory() : stat.isFile()) ||
          (!directory && stat.nlink !== 1))
      ) {
        throw Error('conflict');
      }
      return Boolean(stat);
    };
    checked(dir, true);
    checked(rules, true);
    function load() {
      const enabled = checked(active, false);
      const paused = checked(parked, false);
      if (enabled && paused) throw Error('conflict');
      const file = enabled ? active : parked;
      if (!enabled && !paused)
        return { enabled, data: { since: 0, notes: [], removed: [] }, tail: '' };
      if (fs.statSync(file).size > 192 * 1024) throw Error('conflict');
      const raw = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      if (!raw.startsWith(PROJECT_MEMORY_HEADER)) throw Error('conflict');
      const end = raw.indexOf(' -->\n', PROJECT_MEMORY_HEADER.length);
      if (end < 0) throw Error('conflict');
      const data = JSON.parse(raw.slice(PROJECT_MEMORY_HEADER.length, end));
      if (
        !data ||
        typeof data !== 'object' ||
        !Array.isArray(data.notes) ||
        !Array.isArray(data.removed)
      )
        throw Error('conflict');
      let tail = '';
      if (data.format === 2 || data.format === 3) {
        const body = raw.slice(end + ' -->\n'.length);
        const prefix = [rulePrompt, oldPrompt, legacyPrompt].find((candidate) =>
          body.startsWith(candidate)
        );
        if (!prefix) throw Error('conflict');
        let offset = prefix.length;
        data.notes = data.notes.map((note) => {
          if (
            !note ||
            typeof note.id !== 'string' ||
            !note.id ||
            !Number.isInteger(note.size) ||
            note.size < 1 ||
            note.size > 600 ||
            body.slice(offset, offset + 2) !== '- '
          )
            throw Error('conflict');
          const start = offset + 2;
          offset = start + note.size + 1;
          if (offset > body.length || body[offset - 1] !== '\n') throw Error('conflict');
          const text = body.slice(start, offset - 1);
          if (text.includes('\n')) throw Error('conflict');
          const prevIds = Array.isArray(note.prevIds)
            ? note.prevIds.filter((x) => typeof x === 'string' && x)
            : [];
          return prevIds.length
            ? { id: note.id, at: note.at, text, prevIds }
            : { id: note.id, at: note.at, text };
        });
        if (offset !== body.length) {
          const remaining = body.slice(offset);
          if (request.action === 'capture') {
            const turns = Array.isArray(request.turns) ? request.turns : [];
            const allowed = new Set(
              turns.flatMap((t) =>
                t && t.at >= data.since && typeof t.text === 'string'
                  ? projectMemoryCandidates(t.text)
                  : []
              )
            );
            const lines = remaining
              .trim()
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            const items = lines.filter((line) => !/^#{1,6}\s/.test(line));
            if (
              !items.length ||
              !items.every(
                (line) => /^[-*]\s+/.test(line) && allowed.has(line.replace(/^[-*]\s+/, ''))
              )
            )
              throw Error('conflict');
          } else {
            tail = remaining;
          }
        }
      }
      return { enabled, data, tail };
    }
    function result(state) {
      const notes = state.enabled
        ? state.data.notes.map((note) => ({
            id: note.id,
            at: note.at,
            text: note.text,
            source: 'chat',
            path: active
          }))
        : [];
      if (state.enabled && checked(agentFolder, true)) {
        for (const name of fs.readdirSync(agentFolder)) {
          const note = readAgentMemoryNote(agentFolder, name);
          if (note) notes.push(note);
        }
      }
      return {
        ok: true,
        project: path.basename(workspace),
        workspacePath: workspace,
        enabled: state.enabled,
        notes
      };
    }
    function write(file, data, tail = '') {
      checked(dir, true);
      checked(rules, true);
      checked(file, false);
      const index = {
        format: 3,
        since: data.since,
        removed: data.removed,
        notes: data.notes.map((n) => ({
          id: n.id,
          at: n.at,
          size: n.text.length,
          ...(Array.isArray(n.prevIds) && n.prevIds.length ? { prevIds: n.prevIds } : {})
        }))
      };
      const meta = JSON.stringify(index).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
      const unmanagedTail = typeof tail === 'string' && tail.length > 0 ? tail : '';
      const content =
        PROJECT_MEMORY_HEADER +
        meta +
        ' -->\n' +
        rulePrompt +
        data.notes.map((n) => '- ' + n.text + '\n').join('') +
        unmanagedTail;
      const temp = path.join(dir, '.agy-memory-' + crypto.randomUUID() + '.tmp');
      try {
        fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
        renameFileWithTransientRetrySync(fs, temp, file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
    const hasActiveFile = checked(active, false);
    const hasParkedFile = checked(parked, false);
    if (!hasActiveFile && !hasParkedFile) {
      if (request.action === 'read' || (request.action === 'toggle' && request.enabled === false)) {
        return {
          ok: true,
          project: path.basename(workspace),
          workspacePath: workspace,
          enabled: false,
          notes: []
        };
      }
      if (request.action === 'capture') return { ok: true };
      if (!(request.action === 'toggle' && request.enabled === true))
        return { ok: false, code: 'invalid' };
    }
    if (request.action === 'read') {
      const state = load();
      if (!state.enabled || state.data.format === 3) return result(state);
    }
    if (request.action === 'capture' && !hasActiveFile) return { ok: true };
    return withFileLockSync(path.join(dir, 'agy-project-memory'), () => {
      const state = load();
      const { data } = state;
      if (state.enabled && data.format !== 3) {
        checked(agentFolder, true);
        fs.mkdirSync(agentFolder, { recursive: true });
        write(active, data, state.tail);
      }
      if (request.action === 'read') return result(state);
      if (request.action === 'toggle' && typeof request.enabled === 'boolean') {
        if (state.enabled !== request.enabled) {
          if (request.enabled) {
            fs.mkdirSync(rules, { recursive: true });
            checked(agentFolder, true);
            fs.mkdirSync(agentFolder, { recursive: true });
            data.since = Date.now();
            write(parked, data, state.tail);
            renameFileWithTransientRetrySync(fs, parked, active);
          } else renameFileWithTransientRetrySync(fs, active, parked);
          state.enabled = request.enabled;
        }
      } else if (request.action === 'capture') {
        if (!state.enabled) return { ok: true };
        let changed = false;
        for (const turn of request.turns) {
          if (!(turn.at >= data.since) || typeof turn.text !== 'string') continue;
          for (const rawCandidate of projectMemoryCandidates(turn.text)) {
            const text = normalizeProjectMemoryNoteText(rawCandidate);
            if (!text || text.length > 600 || isSensitiveProjectMemoryText(text)) continue;
            const id = computeProjectMemoryNoteId(text);
            if (
              data.removed.includes(id) ||
              data.notes.some((n) => n.id === id) ||
              data.notes.length >= 30
            )
              continue;
            data.notes.push({ id, text, at: turn.at });
            changed = true;
          }
        }
        if (changed) write(active, data, state.tail);
        if (request.quiet) return { ok: true };
      } else if (state.enabled && request.action === 'add') {
        const text = normalizeProjectMemoryNoteText(request.text);
        if (!text || text.length > 600 || isSensitiveProjectMemoryText(text))
          return { ok: false, code: 'invalid' };
        const id = computeProjectMemoryNoteId(text);
        if (!data.notes.some((n) => n.id === id)) {
          if (data.notes.length >= 30) return { ok: false, code: 'invalid' };
          data.removed = data.removed.filter((removedId) => removedId !== id);
          const at =
            Number.isFinite(Number(request.at)) && Number(request.at) > 0
              ? Math.trunc(Number(request.at))
              : Date.now();
          data.notes.push({ id, text, at });
          write(active, data, state.tail);
        }
      } else if (state.enabled && ['edit', 'delete'].includes(request.action)) {
        if (typeof request.id === 'string' && request.id.startsWith(AGENT_NOTE_PREFIX)) {
          if (!checked(agentFolder, true)) return { ok: false, code: 'conflict' };
          const note = readAgentMemoryNote(agentFolder, request.id.slice(AGENT_NOTE_PREFIX.length));
          if (!note || note.text !== request.previous) return { ok: false, code: 'conflict' };
          if (request.action === 'delete') fs.unlinkSync(note.path);
          else {
            if (
              typeof request.text !== 'string' ||
              !request.text.trim() ||
              Buffer.byteLength(request.text) > AGENT_NOTE_MAX_BYTES ||
              isSensitiveProjectMemoryText(request.text)
            )
              return { ok: false, code: 'invalid' };
            const temp = path.join(agentFolder, '.' + crypto.randomUUID() + '.tmp');
            try {
              fs.writeFileSync(temp, request.text, { flag: 'wx', mode: 0o600 });
              renameFileWithTransientRetrySync(fs, temp, note.path);
            } finally {
              fs.rmSync(temp, { force: true });
            }
          }
          return result(state);
        }
        let index = data.notes.findIndex((n) => n.id === request.id);
        if (index < 0 && typeof request.id === 'string' && request.id) {
          const aliasMatches = [];
          for (let i = 0; i < data.notes.length; i++) {
            const item = data.notes[i];
            if (
              Array.isArray(item.prevIds) &&
              item.prevIds.includes(request.id) &&
              item.text === request.previous
            ) {
              aliasMatches.push(i);
            }
          }
          if (aliasMatches.length === 1) index = aliasMatches[0];
        }
        if (index < 0 || data.notes[index].text !== request.previous)
          return { ok: false, code: 'conflict' };
        if (request.action === 'delete') {
          const target = data.notes[index];
          const idsToRemove = [target.id, ...(Array.isArray(target.prevIds) ? target.prevIds : [])];
          if (typeof request.id === 'string' && request.id && !idsToRemove.includes(request.id)) {
            idsToRemove.push(request.id);
          }
          const nextRemoved = data.removed.slice();
          for (const rid of idsToRemove) {
            if (rid && !nextRemoved.includes(rid)) nextRemoved.push(rid);
          }
          data.removed = nextRemoved.slice(-512);
          data.notes.splice(index, 1);
        } else {
          const normalizedText = normalizeProjectMemoryNoteText(request.text);
          if (
            !normalizedText ||
            normalizedText.length > 600 ||
            isSensitiveProjectMemoryText(normalizedText)
          )
            return { ok: false, code: 'invalid' };
          const oldNote = data.notes[index];
          const oldId = oldNote.id;
          const nextId = computeProjectMemoryNoteId(normalizedText);
          if (data.notes.some((n, i) => i !== index && n.id === nextId))
            return { ok: false, code: 'conflict' };
          if (nextId !== oldId) {
            const prevSet = new Set(Array.isArray(oldNote.prevIds) ? oldNote.prevIds : []);
            prevSet.add(oldId);
            prevSet.delete(nextId);
            oldNote.prevIds = Array.from(prevSet).slice(-8);
            if (!data.removed.includes(oldId)) {
              data.removed = [...data.removed.slice(-511), oldId];
            }
          }
          data.removed = data.removed.filter((removedId) => removedId !== nextId);
          oldNote.id = nextId;
          oldNote.text = normalizedText;
        }
        write(active, data, state.tail);
      } else return { ok: false, code: 'invalid' };
      return result(state);
    });
  } catch (error) {
    return { ok: false, code: error.message === 'conflict' ? 'conflict' : 'io' };
  }
}

let cachedStorageNodeDatabaseSync;
function getStorageDatabaseSync() {
  if (cachedStorageNodeDatabaseSync !== undefined) return cachedStorageNodeDatabaseSync;
  try {
    const sqlite = require('node:sqlite');
    cachedStorageNodeDatabaseSync =
      sqlite && typeof sqlite.DatabaseSync === 'function' ? sqlite.DatabaseSync : null;
  } catch {
    cachedStorageNodeDatabaseSync = null;
  }
  return cachedStorageNodeDatabaseSync;
}

function getPricingLedgerSqlitePath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  return path.resolve(targetPath).replace(/\.json$/i, '') + '.sqlite';
}

function getPricingLedgerColdArchivePath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  return path.resolve(targetPath).replace(/\.json$/i, '') + '.cold-archive.sqlite';
}

const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_SQLITE_BUSY_MAX_ATTEMPTS = 5;

function isSqliteBusyError(err) {
  if (!err) return false;
  const errcodeNum = Number(err.errcode);
  const baseErrcode = Number.isInteger(errcodeNum) && errcodeNum > 0 ? errcodeNum & 0xff : 0;
  if (baseErrcode === 5 || baseErrcode === 6) return true;
  const code = String(err.code || err.errcode || '').toUpperCase();
  const errstr = String(err.errstr || '').toLowerCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === 'SQLITE_BUSY' ||
    code === 'SQLITE_LOCKED' ||
    code.startsWith('SQLITE_BUSY_') ||
    code.startsWith('SQLITE_LOCKED_') ||
    errstr.includes('database is locked') ||
    errstr.includes('database table is locked') ||
    errstr.includes('database schema is locked') ||
    msg.includes('database is locked') ||
    msg.includes('database table is locked') ||
    msg.includes('database schema is locked') ||
    msg.includes('sqlite_busy') ||
    msg.includes('sqlite_locked')
  );
}

function runWithSqliteBusyRetry(
  fn,
  maxAttempts = DEFAULT_SQLITE_BUSY_MAX_ATTEMPTS,
  baseDelayMs = 20
) {
  const attemptsLimit =
    Number.isInteger(maxAttempts) && maxAttempts >= 1
      ? maxAttempts
      : DEFAULT_SQLITE_BUSY_MAX_ATTEMPTS;
  const delayBase = Number.isFinite(baseDelayMs) && baseDelayMs >= 0 ? baseDelayMs : 20;
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt >= attemptsLimit) throw err;
      const waitMs = Math.min(200, delayBase * Math.pow(2, attempt - 1));
      if (waitMs > 0) sleepSyncMs(waitMs);
    }
  }
}

const SQLITE_CALL_OPTION_KEYS = [
  'DatabaseSync',
  'db',
  'stateDir',
  'agDir',
  'ledgerJsonPath',
  'sqlitePath',
  'busyRetries',
  'maxBusyAttempts',
  'busyTimeoutMs',
  'busyRetryBaseDelayMs',
  'busyRetryDelayMs',
  'readOnly'
];

function resolveSqliteCallOptions(primaryOptions, fallbackContainer = null) {
  const hasPrimary = Boolean(primaryOptions && typeof primaryOptions === 'object');
  const hasFallback = Boolean(fallbackContainer && typeof fallbackContainer === 'object');
  if (!hasPrimary && !hasFallback) return {};
  if (hasPrimary && !hasFallback) return primaryOptions;
  const merged = hasPrimary ? { ...primaryOptions } : {};
  for (let i = 0; i < SQLITE_CALL_OPTION_KEYS.length; i++) {
    const key = SQLITE_CALL_OPTION_KEYS[i];
    if (merged[key] === undefined && Object.hasOwn(fallbackContainer, key)) {
      merged[key] = fallbackContainer[key];
    }
  }
  return merged;
}

function extractInjectedSqliteDbHandle(options) {
  if (!options || typeof options !== 'object') return null;
  const candidate = options.db;
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.prepare === 'function' &&
    typeof candidate.exec === 'function'
  ) {
    return candidate;
  }
  return null;
}

function resolveLedgerJsonPathWithOptions(ledgerJsonPath, options) {
  const opts = options && typeof options === 'object' ? options : null;
  const stateDir =
    opts && typeof opts.stateDir === 'string' && opts.stateDir.trim()
      ? path.resolve(opts.stateDir.trim())
      : '';
  const agDir =
    opts && typeof opts.agDir === 'string' && opts.agDir.trim()
      ? path.resolve(opts.agDir.trim())
      : '';
  const baseDir = stateDir || agDir;

  if (typeof ledgerJsonPath === 'string' && ledgerJsonPath.trim()) {
    const trimmed = ledgerJsonPath.trim();
    if (!path.isAbsolute(trimmed) && baseDir) {
      return path.resolve(baseDir, trimmed);
    }
    return path.resolve(trimmed);
  }
  if (opts && typeof opts.ledgerJsonPath === 'string' && opts.ledgerJsonPath.trim()) {
    const trimmed = opts.ledgerJsonPath.trim();
    if (!path.isAbsolute(trimmed) && baseDir) {
      return path.resolve(baseDir, trimmed);
    }
    return path.resolve(trimmed);
  }
  if (baseDir) {
    return path.resolve(baseDir, 'pricing_ledger_v1.json');
  }
  return '';
}

function resolveSqliteTargetPathWithOptions(ledgerJsonPath, options) {
  const resolvedJsonPath = resolveLedgerJsonPathWithOptions(ledgerJsonPath, options);
  if (resolvedJsonPath) {
    return {
      resolvedJsonPath,
      sqlitePath: getPricingLedgerSqlitePath(resolvedJsonPath)
    };
  }
  const opts = options && typeof options === 'object' ? options : null;
  if (opts && typeof opts.sqlitePath === 'string' && opts.sqlitePath.trim()) {
    return {
      resolvedJsonPath: '',
      sqlitePath: path.resolve(opts.sqlitePath.trim())
    };
  }
  return {
    resolvedJsonPath: '',
    sqlitePath: ''
  };
}

function resolveSqliteDatabaseSync(options) {
  if (options && typeof options === 'object') {
    if (options.DatabaseSync === null || options.DatabaseSync === false) {
      return null;
    }
    if (typeof options.DatabaseSync === 'function') {
      return options.DatabaseSync;
    }
    if (options.db === null || options.db === false) {
      return null;
    }
    if (typeof options.db === 'function') {
      return options.db;
    }
    const injectedDb = extractInjectedSqliteDbHandle(options);
    if (injectedDb) {
      return function InjectedDatabaseSyncAdapter() {
        return injectedDb;
      };
    }
  }
  return getStorageDatabaseSync();
}

function resolveSqliteBusyTimeoutMs(options) {
  const parsed =
    options && typeof options === 'object' ? parseStorageFiniteNum(options.busyTimeoutMs) : null;
  return parsed !== null && parsed >= 0 ? Math.trunc(parsed) : DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
}

function resolveSqliteBusyMaxAttempts(options) {
  if (options && typeof options === 'object') {
    const parsedMax = parseStorageFiniteNum(options.maxBusyAttempts);
    if (parsedMax !== null && parsedMax >= 1) {
      return Math.trunc(parsedMax);
    }
    const parsedRetries = parseStorageFiniteNum(options.busyRetries);
    if (parsedRetries !== null && parsedRetries >= 0) {
      return Math.trunc(parsedRetries) + 1;
    }
  }
  return DEFAULT_SQLITE_BUSY_MAX_ATTEMPTS;
}

function resolveSqliteBusyBaseDelayMs(options) {
  if (options && typeof options === 'object') {
    const rawDelay =
      options.busyRetryBaseDelayMs !== undefined
        ? options.busyRetryBaseDelayMs
        : options.busyRetryDelayMs;
    const parsed = parseStorageFiniteNum(rawDelay);
    if (parsed !== null && parsed >= 0) {
      return parsed;
    }
  }
  return 20;
}

function withSqliteBusyRetrySync(fn, options = {}) {
  return runWithSqliteBusyRetry(
    fn,
    resolveSqliteBusyMaxAttempts(options),
    resolveSqliteBusyBaseDelayMs(options)
  );
}

function execSqliteReadOnlyPragmas(db, busyTimeoutMs) {
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
  db.exec('PRAGMA query_only = ON;');
}

function closeSqliteIteratorSafe(iter) {
  if (iter && typeof iter.return === 'function') {
    try {
      iter.return();
    } catch {}
  }
}

function finishSqliteReadTransactionSafe(db, inTransaction, shouldCommit) {
  if (!inTransaction || !db) return;
  try {
    db.exec(shouldCommit ? 'COMMIT' : 'ROLLBACK');
  } catch {
    if (shouldCommit) {
      try {
        db.exec('ROLLBACK');
      } catch {}
    }
  }
}

function extractSqliteCallRowColumns(callKey, callObj) {
  const c = callObj && typeof callObj === 'object' && !Array.isArray(callObj) ? callObj : {};
  const responseId =
    typeof c.responseId === 'string' && c.responseId.trim() ? c.responseId.trim() : null;
  const cascadeIdLower =
    typeof c.cascadeId === 'string' && c.cascadeId.trim() ? c.cascadeId.trim().toLowerCase() : null;
  const rawStep = c.stepIndex;
  const stepNum =
    rawStep !== null && rawStep !== undefined && typeof rawStep !== 'boolean' && rawStep !== ''
      ? Number(rawStep)
      : NaN;
  const stepIndex =
    Number.isFinite(stepNum) && stepNum >= 0
      ? clampLedgerNonNegSafeInt(stepNum, MAX_LEDGER_STEP_INDEX)
      : null;
  const rawSource = typeof c.source === 'string' ? c.source.trim().toLowerCase() : '';
  const source = rawSource === 'cli' ? 'cli' : 'desktop';
  const accountScopeKey =
    typeof c.accountScopeKey === 'string' && c.accountScopeKey.trim()
      ? c.accountScopeKey.trim()
      : null;
  const date = typeof c.date === 'string' && c.date.trim() ? c.date.trim() : '';
  let ts = 0;
  for (const cand of [c.timestamp, c.timestampMs, c.tsMs, c.recordedAtMs]) {
    if (cand === null || cand === undefined || typeof cand === 'boolean' || cand === '') continue;
    const clamped = clampLedgerTimestampMs(cand);
    if (clamped > 0) {
      ts = clamped;
      break;
    }
  }
  if (!Number.isFinite(ts) || ts <= 0) {
    const parsed = c.created_at
      ? Date.parse(c.created_at)
      : c.createdAt
        ? Date.parse(c.createdAt)
        : date
          ? Date.parse(date)
          : 0;
    ts = clampLedgerTimestampMs(parsed);
  }
  const modelExactId =
    typeof c.modelExactId === 'string' && c.modelExactId.trim()
      ? c.modelExactId.trim()
      : typeof c.model === 'string' && c.model.trim()
        ? c.model.trim()
        : null;
  return [
    callKey,
    responseId,
    cascadeIdLower,
    stepIndex,
    source,
    accountScopeKey,
    date,
    ts,
    modelExactId,
    JSON.stringify(c)
  ];
}

function extractSqliteCallModelAliasPair(callObj, storedModelExactId) {
  if (!callObj || typeof callObj !== 'object' || Array.isArray(callObj)) return null;
  const storedLower =
    typeof storedModelExactId === 'string' ? storedModelExactId.trim().toLowerCase() : '';
  if (!storedLower) return null;
  const explicitExact =
    typeof callObj.modelExactId === 'string' ? callObj.modelExactId.trim().toLowerCase() : '';
  if (explicitExact) {
    return explicitExact !== storedLower ? { canonical: explicitExact, alias: storedLower } : null;
  }
  const cm =
    callObj.chatModel && typeof callObj.chatModel === 'object' ? callObj.chatModel : callObj;
  const rawCandidates = [
    cm.modelId,
    cm.modelOrAlias && typeof cm.modelOrAlias === 'object' ? cm.modelOrAlias.model : null,
    cm.modelRaw,
    cm.chatStartMetadata && typeof cm.chatStartMetadata === 'object'
      ? cm.chatStartMetadata.model
      : null,
    cm.responseModel
  ];
  for (let i = 0; i < rawCandidates.length; i++) {
    const val = rawCandidates[i];
    if (typeof val !== 'string') continue;
    const trimmed = val.trim().toLowerCase();
    if (trimmed) {
      return trimmed !== storedLower ? { canonical: trimmed, alias: storedLower } : null;
    }
  }
  return null;
}

function parseSqliteMetaJsonObject(raw) {
  const out = {};
  if (typeof raw !== 'string' || !raw.trim()) return out;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    for (const k of Object.keys(parsed)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = parsed[k];
    }
  } catch {}
  return out;
}

function collectSqliteModelAliasPair(aliasMap, callObj, storedModelExactId) {
  const pair = extractSqliteCallModelAliasPair(callObj, storedModelExactId);
  if (!pair) return false;
  if (
    pair.canonical === '__proto__' ||
    pair.canonical === 'constructor' ||
    pair.canonical === 'prototype'
  ) {
    return false;
  }
  if (!Object.hasOwn(aliasMap, pair.canonical)) {
    aliasMap[pair.canonical] = [pair.alias];
    return true;
  }
  if (!aliasMap[pair.canonical].includes(pair.alias)) {
    aliasMap[pair.canonical].push(pair.alias);
    return true;
  }
  return false;
}

function mergeSqliteModelAliasesMeta(db, metaStmt, incomingAliases, replaceAll = false) {
  const keys = Object.keys(incomingAliases || {});
  if (keys.length === 0) {
    if (replaceAll) {
      db.prepare('DELETE FROM ledger_meta WHERE key = ?').run('speed_model_aliases');
    }
    return;
  }
  let merged = {};
  if (!replaceAll) {
    const row = db
      .prepare('SELECT value FROM ledger_meta WHERE key = ?')
      .get('speed_model_aliases');
    const existing = parseSqliteMetaJsonObject(row && row.value);
    for (const k of Object.keys(existing)) {
      if (Array.isArray(existing[k])) {
        merged[k] = existing[k]
          .map((v) =>
            String(v || '')
              .trim()
              .toLowerCase()
          )
          .filter(Boolean);
      }
    }
  }
  let dirty = replaceAll;
  for (let i = 0; i < keys.length; i++) {
    const canonical = keys[i];
    const aliases = incomingAliases[canonical];
    if (!Array.isArray(aliases) || aliases.length === 0) continue;
    if (!Object.hasOwn(merged, canonical)) {
      merged[canonical] = [];
      dirty = true;
    }
    for (let j = 0; j < aliases.length; j++) {
      const a = aliases[j];
      if (a && !merged[canonical].includes(a)) {
        merged[canonical].push(a);
        dirty = true;
      }
    }
  }
  if (dirty) {
    metaStmt.run('speed_model_aliases', JSON.stringify(merged));
  }
}

function backfillSqliteModelAliases(db) {
  const rows = db
    .prepare(
      'SELECT model_exact_id, payload FROM calls WHERE model_exact_id IS NOT NULL AND INSTR(payload, \'"modelExactId"\') = 0'
    )
    .all();
  if (!rows || rows.length === 0) return;
  const discovered = {};
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !r.model_exact_id || !r.payload) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(r.payload);
    } catch {}
    if (!parsed || typeof parsed !== 'object') continue;
    collectSqliteModelAliasPair(discovered, parsed, r.model_exact_id);
  }
  if (Object.keys(discovered).length > 0) {
    const metaStmt = db.prepare('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)');
    mergeSqliteModelAliasesMeta(db, metaStmt, discovered, false);
  }
}

function initLedgerSqliteSchema(db) {
  let hadTsKeyIndex = false;
  try {
    hadTsKeyIndex = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_ts_key' LIMIT 1"
        )
        .get()
    );
  } catch {
    hadTsKeyIndex = false;
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE IF NOT EXISTS ledger_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS calls (
      call_key TEXT PRIMARY KEY,
      response_id TEXT,
      cascade_id_lower TEXT,
      step_index INTEGER,
      source TEXT,
      account_scope_key TEXT,
      date TEXT,
      timestamp INTEGER,
      model_exact_id TEXT,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_calls_cascade ON calls(cascade_id_lower);
    CREATE INDEX IF NOT EXISTS idx_calls_cascade_step ON calls(cascade_id_lower, step_index);
    CREATE INDEX IF NOT EXISTS idx_calls_response ON calls(response_id);
    CREATE INDEX IF NOT EXISTS idx_calls_date ON calls(date);
    CREATE INDEX IF NOT EXISTS idx_calls_account ON calls(account_scope_key);
    CREATE INDEX IF NOT EXISTS idx_calls_source ON calls(source);
    CREATE INDEX IF NOT EXISTS idx_calls_ts ON calls(timestamp);
    CREATE INDEX IF NOT EXISTS idx_calls_ts_key ON calls(timestamp, call_key);
    CREATE INDEX IF NOT EXISTS idx_calls_account_ts ON calls(account_scope_key, timestamp);
    CREATE INDEX IF NOT EXISTS idx_calls_account_lower_ts ON calls(LOWER(account_scope_key), timestamp);
    CREATE INDEX IF NOT EXISTS idx_calls_model ON calls(model_exact_id);
    CREATE INDEX IF NOT EXISTS idx_calls_model_ts ON calls(model_exact_id COLLATE NOCASE, timestamp DESC, call_key DESC);

    CREATE TABLE IF NOT EXISTS quota_boundary_snapshots (
      snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_scope_key TEXT NOT NULL,
      pool_key TEXT NOT NULL,
      window_key TEXT NOT NULL,
      day_ymd TEXT NOT NULL,
      slot_idx INTEGER NOT NULL,
      trigger_kind TEXT NOT NULL,
      sampled_at_ms INTEGER NOT NULL,
      remaining_fraction REAL NOT NULL,
      precision_decimals INTEGER NOT NULL DEFAULT 0,
      reset_at_ms INTEGER,
      source TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_qbs_acct_pool_win_ts
      ON quota_boundary_snapshots(account_scope_key, pool_key, window_key, sampled_at_ms);
    CREATE INDEX IF NOT EXISTS idx_qbs_day
      ON quota_boundary_snapshots(account_scope_key, day_ymd, slot_idx);

    CREATE TABLE IF NOT EXISTS quota_slot_ledger (
      account_scope_key TEXT NOT NULL,
      pool_key TEXT NOT NULL,
      window_key TEXT NOT NULL,
      day_ymd TEXT NOT NULL,
      slot_idx INTEGER NOT NULL,
      consumed_pp REAL NOT NULL DEFAULT 0,
      sample_count INTEGER NOT NULL DEFAULT 0,
      start_fraction REAL,
      end_fraction REAL,
      min_precision_decimals INTEGER NOT NULL DEFAULT 0,
      estimated INTEGER NOT NULL DEFAULT 0,
      reset_crossed INTEGER NOT NULL DEFAULT 0,
      first_ts_ms INTEGER,
      last_ts_ms INTEGER,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (account_scope_key, pool_key, window_key, day_ymd, slot_idx)
    );
    CREATE INDEX IF NOT EXISTS idx_qsl_acct_win_day
      ON quota_slot_ledger(account_scope_key, window_key, day_ymd);

    CREATE TABLE IF NOT EXISTS quota_ledger_cursors (
      account_scope_key TEXT NOT NULL,
      pool_key TEXT NOT NULL,
      window_key TEXT NOT NULL,
      last_ts_ms INTEGER NOT NULL,
      last_fraction REAL NOT NULL,
      last_reset_at_ms INTEGER,
      last_precision_decimals INTEGER NOT NULL DEFAULT 0,
      cycle_min_fraction REAL,
      cycle_min_ts_ms INTEGER,
      cycle_min_precision_decimals INTEGER,
      PRIMARY KEY (account_scope_key, pool_key, window_key)
    );

    CREATE TABLE IF NOT EXISTS otlp_export_state (
      call_key TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'exported',
      exported_at_ms INTEGER NOT NULL,
      rejected_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_otlp_export_state_status
      ON otlp_export_state(status);

    CREATE TABLE IF NOT EXISTS annotation_configs (
      config_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      spec_json TEXT NOT NULL,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS request_annotations (
      annotation_id TEXT PRIMARY KEY,
      call_key TEXT NOT NULL DEFAULT '',
      cascade_id_lower TEXT NOT NULL DEFAULT '',
      step_index INTEGER,
      config_key TEXT NOT NULL DEFAULT 'user_feedback',
      score_name TEXT NOT NULL DEFAULT 'user_feedback',
      score_type TEXT NOT NULL DEFAULT 'categorical',
      boolean_value INTEGER,
      numeric_value REAL,
      string_value TEXT,
      labels_json TEXT NOT NULL DEFAULT '[]',
      note TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'ui',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_req_ann_call_key
      ON request_annotations(call_key);
    CREATE INDEX IF NOT EXISTS idx_req_ann_cascade_step
      ON request_annotations(cascade_id_lower, step_index);
    CREATE INDEX IF NOT EXISTS idx_req_ann_config
      ON request_annotations(config_key);
    CREATE INDEX IF NOT EXISTS idx_req_ann_updated
      ON request_annotations(updated_at_ms);
  `);
  if (!hadTsKeyIndex) {
    const hasNullTimestamp = db
      .prepare('SELECT 1 FROM calls WHERE timestamp IS NULL LIMIT 1')
      .get();
    if (hasNullTimestamp) {
      db.exec('UPDATE calls SET timestamp = 0 WHERE timestamp IS NULL;');
    }
  }
  const seedNowMs = Date.now();
  const defaultUserFeedbackSpec = JSON.stringify({
    boolean: {
      enabled: true,
      positiveLabel: 'thumbs_up',
      negativeLabel: 'thumbs_down'
    },
    numeric: {
      enabled: true,
      min: 1,
      max: 5,
      step: 1
    },
    categorical: {
      enabled: true,
      options: ['hallucination', 'wrong_tool', 'slow', 'incomplete', 'helpful', 'accurate']
    }
  });
  db.prepare(
    `
    INSERT OR IGNORE INTO annotation_configs (
      config_key, name, kind, description, spec_json, is_builtin, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `
  ).run(
    'user_feedback',
    'User Feedback',
    'composite',
    'Built-in rubric with thumbs up/down, 1-5 numeric rating, and categorical failure/quality labels.',
    defaultUserFeedbackSpec,
    seedNowMs,
    seedNowMs
  );
  const cursorCols = new Set(
    db
      .prepare('PRAGMA table_info(quota_ledger_cursors)')
      .all()
      .map((r) => r && r.name)
      .filter(Boolean)
  );
  const addCursorColIfMissing = (name, typeSql) => {
    if (cursorCols.has(name)) return;
    try {
      db.exec(`ALTER TABLE quota_ledger_cursors ADD COLUMN ${name} ${typeSql};`);
    } catch (err) {
      if (!/duplicate column/i.test(String((err && err.message) || ''))) throw err;
    }
  };
  addCursorColIfMissing('cycle_min_fraction', 'REAL');
  addCursorColIfMissing('cycle_min_ts_ms', 'INTEGER');
  addCursorColIfMissing('cycle_min_precision_decimals', 'INTEGER');
}

function withPricingDatabaseSync(ledgerJsonPath, readOnly, action, options = undefined) {
  let rawPath = ledgerJsonPath;
  let isReadOnly = Boolean(readOnly);
  let callback = action;
  let opts;
  if (rawPath && typeof rawPath === 'object') {
    if (typeof readOnly === 'function') {
      opts = resolveSqliteCallOptions(action, rawPath);
      isReadOnly = Boolean(opts.readOnly);
      callback = readOnly;
    } else {
      opts = resolveSqliteCallOptions(options, rawPath);
    }
    rawPath = '';
  } else if (readOnly && typeof readOnly === 'object' && typeof action === 'function') {
    opts = resolveSqliteCallOptions(options, readOnly);
    isReadOnly = Boolean(opts.readOnly);
  } else {
    opts = resolveSqliteCallOptions(options);
  }

  const injectedDb = extractInjectedSqliteDbHandle(opts);
  const DatabaseSync = resolveSqliteDatabaseSync(opts);
  if (!injectedDb && !DatabaseSync) return { ok: false, reason: 'sqlite_unavailable' };
  const { resolvedJsonPath, sqlitePath } = resolveSqliteTargetPathWithOptions(rawPath, opts);
  if (!injectedDb) {
    if (!sqlitePath) return { ok: false, reason: 'no_ledger' };
    if (!isReadOnly) {
      if (resolvedJsonPath) {
        const ready = ensureSqliteLedgerMigratedSync(resolvedJsonPath, {
          ...opts,
          force: true,
          readOnly: false
        });
        if (!ready.ok) return { ok: false, reason: ready.reason || 'migration_failed' };
      } else {
        const dir = path.dirname(sqlitePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      }
    } else if (!fs.existsSync(sqlitePath)) {
      return { ok: false, reason: 'no_ledger' };
    }
  }
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(opts);
  return withSqliteBusyRetrySync(() => {
    const ownsDb = !injectedDb;
    const db = injectedDb || new DatabaseSync(sqlitePath, { readOnly: isReadOnly });
    try {
      if (!isReadOnly) initLedgerSqliteSchema(db);
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      db.exec(isReadOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
      try {
        const result = callback(db);
        db.exec('COMMIT');
        if (!isReadOnly && sqlitePath) bumpSqliteWriteEpoch(sqlitePath);
        return result;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {}
        throw err;
      }
    } finally {
      if (ownsDb) {
        try {
          db.close();
        } catch {}
      }
    }
  }, opts);
}

function readLedgerSqliteMetaMap(db) {
  const meta = Object.create(null);
  try {
    const rows = db.prepare('SELECT key, value FROM ledger_meta').all();
    for (let i = 0; i < rows.length; i++) {
      meta[rows[i].key] = rows[i].value;
    }
  } catch (err) {
    if (isSqliteBusyError(err)) throw err;
  }
  return meta;
}

function isEmptyLedgerField(val) {
  return val === undefined || val === null || val === '';
}

const CACHE_READ_TOKEN_ALIAS_KEYS = [
  'cacheTokens',
  'cacheReadTokens',
  'cacheReadInputTokens',
  'cachedTokens',
  'cache_read_tokens',
  'cache_read_input_tokens',
  'cached'
];

const CACHE_READ_TOKEN_ALIAS_KEY_SET = new Set(CACHE_READ_TOKEN_ALIAS_KEYS);

const CACHE_WRITE_TOKEN_ALIAS_KEYS = [
  'cacheCreationInputTokens',
  'cacheWriteTokens',
  'cacheCreationTokens',
  'cacheCreation',
  'cacheWrite',
  'cacheWriteInputTokens',
  'cache_creation_input_tokens',
  'cache_creation_tokens',
  'cache_write_tokens',
  'cache_write_input_tokens',
  'cache_creation',
  'cache_write'
];

const CACHE_WRITE_TOKEN_ALIAS_KEY_SET = new Set(CACHE_WRITE_TOKEN_ALIAS_KEYS);

const EXTERNAL_JSON_NUMERIC_USAGE_KEYS = new Set([
  'inputTokens',
  'outputTokens',
  'totalTokens',
  ...CACHE_READ_TOKEN_ALIAS_KEYS,
  ...CACHE_WRITE_TOKEN_ALIAS_KEYS,
  'cacheWriteOneHourTokens',
  'thinkingTokens',
  'reasoningTokens',
  'promptTokens',
  'completionTokens',
  'contextTokens',
  'billableInputTokens',
  'billedTokens',
  'costUSD',
  'inputCostUSD',
  'outputCostUSD',
  'cacheReadCostUSD',
  'cacheWriteCostUSD',
  'totalCostUSD',
  'estimatedCostUSD',
  'apiValueUSD'
]);

const EXTERNAL_JSON_FINAL_UPGRADE_KEYS = new Set([
  'status',
  'outcomeStatus',
  'isPriced',
  'date',
  'dateSource',
  'dateIsProvisional',
  'provisional',
  'durationSec',
  'streamingSec',
  'ttftSec',
  'tps',
  'streamingTps',
  'timestamp',
  'updatedAt',
  'updated_at',
  'sourceUpdatedAt',
  'sourceRevision'
]);

const EXTERNAL_JSON_TIMESTAMP_KEYS = new Set([
  'timestamp',
  'updatedAt',
  'updated_at',
  'sourceUpdatedAt',
  'sourceRevision'
]);

function parseCallRecordTimeMs(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return null;
    return val < 1e11 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function extractCallRecordTimestampMs(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const updatedMs =
    parseCallRecordTimeMs(obj.updatedAt) ??
    parseCallRecordTimeMs(obj.updated_at) ??
    parseCallRecordTimeMs(obj.sourceUpdatedAt);
  if (updatedMs !== null) return updatedMs;
  return parseCallRecordTimeMs(obj.timestamp) ?? parseCallRecordTimeMs(obj.created_at);
}

function extractCallRecordRevision(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const raw = obj.sourceRevision;
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function getCallCompletenessRank(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  const rawStatus = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
  if (rawStatus === 'final') {
    if (obj.provisional === true) return 1;
    if (obj.dateIsProvisional === true || obj.dateSource === 'provisional') return 2;
    return 3;
  }
  if (rawStatus) return 1;
  if (obj.provisional === true) return 1;
  return 0;
}

function extractTokenAliasInfo(obj, aliasKeys) {
  const keys = [];
  let maxVal = null;
  let firstVal = null;
  let hasDivergence = false;
  if (!obj || typeof obj !== 'object' || !Array.isArray(aliasKeys)) {
    return { keys, value: null, hasDivergence: false };
  }
  for (let i = 0; i < aliasKeys.length; i++) {
    const key = aliasKeys[i];
    if (!Object.hasOwn(obj, key)) continue;
    const raw = obj[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) continue;
    keys.push(key);
    if (firstVal === null) {
      firstVal = raw;
    } else if (raw !== firstVal) {
      hasDivergence = true;
    }
    if (maxVal === null || raw > maxVal) {
      maxVal = raw;
    }
  }
  return { keys, value: maxVal, hasDivergence };
}

function extractCacheReadAliasInfo(obj) {
  return extractTokenAliasInfo(obj, CACHE_READ_TOKEN_ALIAS_KEYS);
}

function extractCacheWriteAliasInfo(obj) {
  return extractTokenAliasInfo(obj, CACHE_WRITE_TOKEN_ALIAS_KEYS);
}

function reconcileTokenAliasFamily(merged, existingInfo, incomingInfo, flags) {
  let changed = false;
  let usageUpgraded = false;
  const {
    existingIsFinal,
    isFinalStatusUpgrade,
    isCompletenessUpgrade,
    isSameOrHigherCompleteness,
    incomingIsNewer
  } = flags;

  if (incomingInfo.value === null) {
    if (existingInfo.hasDivergence) {
      for (const aliasKey of existingInfo.keys) {
        if (merged[aliasKey] !== existingInfo.value) {
          merged[aliasKey] = existingInfo.value;
          changed = true;
        }
      }
    }
    return { changed, usageUpgraded };
  }

  if (existingInfo.value === null) {
    for (const aliasKey of incomingInfo.keys) {
      if (merged[aliasKey] !== incomingInfo.value) {
        merged[aliasKey] = incomingInfo.value;
        changed = true;
      }
    }
    if (incomingInfo.value > 0) usageUpgraded = true;
    return { changed, usageUpgraded };
  }

  const zeroToPositive = existingInfo.value === 0 && incomingInfo.value > 0;
  const finalUpgrade =
    isFinalStatusUpgrade && incomingInfo.value >= 0 && incomingInfo.value !== existingInfo.value;
  const monotonicIncrease =
    (isCompletenessUpgrade || isSameOrHigherCompleteness || incomingIsNewer) &&
    incomingInfo.value > existingInfo.value;
  const shouldAdoptIncoming = zeroToPositive || finalUpgrade || monotonicIncrease;
  const reconciledValue = shouldAdoptIncoming ? incomingInfo.value : existingInfo.value;
  if (shouldAdoptIncoming) {
    usageUpgraded = true;
  }
  for (const aliasKey of existingInfo.keys) {
    if (merged[aliasKey] !== reconciledValue) {
      merged[aliasKey] = reconciledValue;
      changed = true;
    }
  }
  const isFinalZeroRegression =
    existingIsFinal && !isFinalStatusUpgrade && incomingInfo.value === 0 && existingInfo.value > 0;
  if (
    shouldAdoptIncoming ||
    isFinalStatusUpgrade ||
    isCompletenessUpgrade ||
    incomingInfo.value >= existingInfo.value ||
    (isSameOrHigherCompleteness && !isFinalZeroRegression)
  ) {
    for (const aliasKey of incomingInfo.keys) {
      if (merged[aliasKey] !== reconciledValue) {
        merged[aliasKey] = reconciledValue;
        changed = true;
      }
    }
  }
  return { changed, usageUpgraded };
}

function mergeExternalJsonCallRecord(existingObj, incomingObj) {
  if (!incomingObj || typeof incomingObj !== 'object') {
    return { merged: existingObj, changed: false };
  }
  if (!existingObj || typeof existingObj !== 'object') {
    return { merged: incomingObj, changed: true };
  }

  const existingStatus =
    typeof existingObj.status === 'string' ? existingObj.status.trim().toLowerCase() : '';
  const incomingStatus =
    typeof incomingObj.status === 'string' ? incomingObj.status.trim().toLowerCase() : '';
  const existingIsFinal = existingStatus === 'final' && existingObj.provisional !== true;
  const incomingIsFinal = incomingStatus === 'final' && incomingObj.provisional !== true;
  const incomingIsStaleStatus = existingIsFinal && Boolean(incomingStatus) && !incomingIsFinal;
  if (incomingIsStaleStatus) {
    return { merged: existingObj, changed: false };
  }

  const existingRank = getCallCompletenessRank(existingObj);
  const incomingRank = getCallCompletenessRank(incomingObj);
  const isCompletenessUpgrade = incomingRank > existingRank;
  const isSameOrHigherCompleteness = incomingRank >= existingRank;
  const isFinalStatusUpgrade = !existingIsFinal && incomingIsFinal;

  const existingTs = extractCallRecordTimestampMs(existingObj);
  const incomingTs = extractCallRecordTimestampMs(incomingObj);
  const existingRev = extractCallRecordRevision(existingObj);
  const incomingRev = extractCallRecordRevision(incomingObj);
  const incomingIsNewer =
    (incomingTs !== null && existingTs !== null && incomingTs > existingTs) ||
    (incomingRev !== null && existingRev !== null && incomingRev > existingRev) ||
    (incomingTs !== null && existingTs === null);

  const merged = { ...existingObj };
  let changed = false;
  let usageUpgraded = false;
  const existingUnattributed =
    !merged.accountScopeKey || merged.accountAttributionConfidence === 'unattributed';
  const incomingAttributed = Boolean(
    typeof incomingObj.accountScopeKey === 'string' &&
      incomingObj.accountScopeKey.trim() &&
      incomingObj.accountAttributionConfidence &&
      incomingObj.accountAttributionConfidence !== 'unattributed'
  );
  for (const key of Object.keys(incomingObj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const incVal = incomingObj[key];
    if (
      (CACHE_READ_TOKEN_ALIAS_KEY_SET.has(key) || CACHE_WRITE_TOKEN_ALIAS_KEY_SET.has(key)) &&
      !(incVal && typeof incVal === 'object')
    ) {
      continue;
    }
    if (isEmptyLedgerField(incVal)) continue;
    const curVal = merged[key];
    if (isEmptyLedgerField(curVal)) {
      merged[key] = incVal;
      changed = true;
    } else if (
      typeof incVal === 'number' &&
      Number.isFinite(incVal) &&
      incVal > 0 &&
      curVal === 0
    ) {
      merged[key] = incVal;
      changed = true;
      if (EXTERNAL_JSON_NUMERIC_USAGE_KEYS.has(key)) usageUpgraded = true;
    } else if (
      EXTERNAL_JSON_NUMERIC_USAGE_KEYS.has(key) &&
      typeof incVal === 'number' &&
      Number.isFinite(incVal) &&
      typeof curVal === 'number' &&
      Number.isFinite(curVal)
    ) {
      if (
        (isFinalStatusUpgrade && incVal >= 0 && curVal !== incVal) ||
        ((isCompletenessUpgrade || incomingIsNewer) && incVal > curVal)
      ) {
        merged[key] = incVal;
        changed = true;
        usageUpgraded = true;
      }
    } else if (isCompletenessUpgrade && EXTERNAL_JSON_FINAL_UPGRADE_KEYS.has(key)) {
      if (curVal !== incVal) {
        merged[key] = incVal;
        changed = true;
      }
    } else if (
      existingUnattributed &&
      incomingAttributed &&
      (key === 'accountAttributionConfidence' || key === 'attributionRepairVersion')
    ) {
      if (curVal !== incVal) {
        merged[key] = incVal;
        changed = true;
      }
    }
  }

  if (
    isFinalStatusUpgrade &&
    merged.provisional === true &&
    !Object.hasOwn(incomingObj, 'provisional')
  ) {
    delete merged.provisional;
    changed = true;
  }

  const reconcileFlags = {
    existingIsFinal,
    isFinalStatusUpgrade,
    isCompletenessUpgrade,
    isSameOrHigherCompleteness,
    incomingIsNewer
  };

  const cacheReadResult = reconcileTokenAliasFamily(
    merged,
    extractCacheReadAliasInfo(existingObj),
    extractCacheReadAliasInfo(incomingObj),
    reconcileFlags
  );
  if (cacheReadResult.changed) changed = true;
  if (cacheReadResult.usageUpgraded) usageUpgraded = true;

  const cacheWriteResult = reconcileTokenAliasFamily(
    merged,
    extractCacheWriteAliasInfo(existingObj),
    extractCacheWriteAliasInfo(incomingObj),
    reconcileFlags
  );
  if (cacheWriteResult.changed) changed = true;
  if (cacheWriteResult.usageUpgraded) usageUpgraded = true;

  if (incomingIsNewer && usageUpgraded && !isCompletenessUpgrade) {
    for (const tsKey of EXTERNAL_JSON_TIMESTAMP_KEYS) {
      if (!Object.hasOwn(incomingObj, tsKey)) continue;
      const incVal = incomingObj[tsKey];
      if (!isEmptyLedgerField(incVal) && merged[tsKey] !== incVal) {
        merged[tsKey] = incVal;
        changed = true;
      }
    }
  }
  if (existingUnattributed && incomingAttributed && Object.hasOwn(merged, 'unattributedReason')) {
    delete merged.unattributedReason;
    changed = true;
  }
  return { merged, changed };
}

const MAX_STORAGE_ANNOTATION_ID_LENGTH = 128;
const MAX_STORAGE_ANNOTATION_CALL_KEY_LENGTH = 512;
const MAX_STORAGE_ANNOTATION_CASCADE_ID_LENGTH = 256;
const MAX_STORAGE_ANNOTATION_NAME_LENGTH = 120;
const MAX_STORAGE_ANNOTATION_DESCRIPTION_LENGTH = 500;
const MAX_STORAGE_ANNOTATION_NOTE_LENGTH = 4000;
const MAX_STORAGE_ANNOTATION_LABEL_LENGTH = 64;
const MAX_STORAGE_ANNOTATION_LABELS_COUNT = 20;
const MAX_STORAGE_ANNOTATION_SOURCE_LENGTH = 64;
const MAX_STORAGE_ANNOTATION_SPEC_JSON_LENGTH = 32768;
const VALID_STORAGE_ANNOTATION_SCORE_TYPES = new Set([
  'boolean',
  'numeric',
  'categorical',
  'composite',
  'note'
]);

function sanitizeStorageAnnotationText(raw, maxLen) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\0/g, '');
  if (!maxLen || cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen);
}

function sanitizeStorageJsonNode(val, depth = 0) {
  if (depth > 10) return null;
  if (typeof val === 'string') return val.replace(/\0/g, '');
  if (
    val === null ||
    typeof val === 'boolean' ||
    (typeof val === 'number' && Number.isFinite(val))
  ) {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeStorageJsonNode(item, depth + 1));
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const cleanKey = k.replace(/\0/g, '');
      if (!cleanKey) continue;
      const cleanVal = sanitizeStorageJsonNode(v, depth + 1);
      if (cleanVal !== undefined) out[cleanKey] = cleanVal;
    }
    return out;
  }
  return undefined;
}

function normalizeStorageAnnotationSpecJson(entry) {
  let parsed = null;
  if (typeof entry.specJson === 'string' && entry.specJson.trim()) {
    try {
      parsed = JSON.parse(entry.specJson);
    } catch {
      parsed = null;
    }
  } else if (typeof entry.spec_json === 'string' && entry.spec_json.trim()) {
    try {
      parsed = JSON.parse(entry.spec_json);
    } catch {
      parsed = null;
    }
  } else if (entry.spec && typeof entry.spec === 'object' && !Array.isArray(entry.spec)) {
    parsed = entry.spec;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '{}';
  try {
    const sanitized = sanitizeStorageJsonNode(parsed, 0);
    const serialized = JSON.stringify(sanitized);
    if (
      typeof serialized === 'string' &&
      serialized.length <= MAX_STORAGE_ANNOTATION_SPEC_JSON_LENGTH
    ) {
      return serialized;
    }
  } catch {}
  return '{}';
}

function normalizeStorageAnnotationLabelsJson(entry) {
  let rawLabels = null;
  if (typeof entry.labelsJson === 'string' && entry.labelsJson.trim()) {
    try {
      const parsed = JSON.parse(entry.labelsJson);
      if (Array.isArray(parsed)) rawLabels = parsed;
    } catch {}
  } else if (typeof entry.labels_json === 'string' && entry.labels_json.trim()) {
    try {
      const parsed = JSON.parse(entry.labels_json);
      if (Array.isArray(parsed)) rawLabels = parsed;
    } catch {}
  } else if (Array.isArray(entry.labels)) {
    rawLabels = entry.labels;
  }
  if (!Array.isArray(rawLabels)) return '[]';
  const out = [];
  const seen = new Set();
  for (const item of rawLabels) {
    if (out.length >= MAX_STORAGE_ANNOTATION_LABELS_COUNT) break;
    const clean = sanitizeStorageAnnotationText(item, MAX_STORAGE_ANNOTATION_LABEL_LENGTH);
    if (clean === null) continue;
    const trimmed = clean.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
  }
  try {
    return JSON.stringify(out);
  } catch {
    return '[]';
  }
}

function extractAnnotationConfigRowColumns(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rawConfigKey = sanitizeStorageAnnotationText(
    entry.configKey ?? entry.config_key,
    MAX_STORAGE_ANNOTATION_NAME_LENGTH
  );
  const configKey = rawConfigKey ? rawConfigKey.trim() : '';
  if (!configKey) return null;
  const rawName = sanitizeStorageAnnotationText(entry.name, MAX_STORAGE_ANNOTATION_NAME_LENGTH);
  const name = (rawName ? rawName.trim() : '') || configKey;
  const rawKind = sanitizeStorageAnnotationText(entry.kind, 32);
  const kindCandidate = rawKind ? rawKind.trim().toLowerCase() : '';
  const kind = VALID_STORAGE_ANNOTATION_SCORE_TYPES.has(kindCandidate)
    ? kindCandidate
    : 'composite';
  const rawDesc = sanitizeStorageAnnotationText(
    entry.description,
    MAX_STORAGE_ANNOTATION_DESCRIPTION_LENGTH
  );
  const description = rawDesc ? rawDesc.trim() : '';
  const specJson = normalizeStorageAnnotationSpecJson(entry);
  const rawBuiltin = entry.isBuiltin ?? entry.is_builtin;
  const isBuiltin = rawBuiltin === true || rawBuiltin === 1 ? 1 : 0;
  const nowMs = Date.now();
  const createdAtMs = parseStorageFiniteNum(entry.createdAtMs ?? entry.created_at_ms) ?? nowMs;
  const updatedAtMs =
    parseStorageFiniteNum(entry.updatedAtMs ?? entry.updated_at_ms) ?? createdAtMs;
  return [
    configKey,
    name,
    kind,
    description,
    specJson,
    isBuiltin,
    Math.trunc(createdAtMs),
    Math.trunc(updatedAtMs)
  ];
}

function extractRequestAnnotationRowColumns(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rawAnnotationId = sanitizeStorageAnnotationText(
    entry.annotationId ?? entry.annotation_id,
    MAX_STORAGE_ANNOTATION_ID_LENGTH
  );
  const annotationId = rawAnnotationId ? rawAnnotationId.trim() : '';
  if (!annotationId) return null;
  const rawCallKeyVal = entry.callKey ?? entry.call_key;
  let callKey = '';
  if (rawCallKeyVal !== undefined && rawCallKeyVal !== null) {
    if (typeof rawCallKeyVal !== 'string') return null;
    const cleanedCallKey = rawCallKeyVal.replace(/\0/g, '').trim();
    if (cleanedCallKey.length > MAX_STORAGE_ANNOTATION_CALL_KEY_LENGTH) return null;
    callKey = cleanedCallKey;
  }
  const rawCascadeVal = entry.cascadeIdLower ?? entry.cascade_id_lower ?? entry.cascadeId;
  let cascadeIdLower = '';
  if (rawCascadeVal !== undefined && rawCascadeVal !== null) {
    if (typeof rawCascadeVal !== 'string') return null;
    cascadeIdLower = rawCascadeVal
      .replace(/\0/g, '')
      .slice(0, MAX_STORAGE_ANNOTATION_CASCADE_ID_LENGTH)
      .trim()
      .toLowerCase();
  }
  const rawStep = parseStorageFiniteNum(entry.stepIndex ?? entry.step_index);
  const stepIndex = rawStep !== null && rawStep >= 0 ? Math.floor(rawStep) : null;
  const rawConfigKey = sanitizeStorageAnnotationText(
    entry.configKey ?? entry.config_key,
    MAX_STORAGE_ANNOTATION_NAME_LENGTH
  );
  const configKey = (rawConfigKey ? rawConfigKey.trim() : '') || 'user_feedback';
  const rawScoreName = sanitizeStorageAnnotationText(
    entry.scoreName ?? entry.score_name,
    MAX_STORAGE_ANNOTATION_NAME_LENGTH
  );
  const scoreName = (rawScoreName ? rawScoreName.trim() : '') || configKey;
  const rawScoreType = sanitizeStorageAnnotationText(entry.scoreType ?? entry.score_type, 32);
  const scoreTypeCandidate = rawScoreType ? rawScoreType.trim().toLowerCase() : '';
  const scoreType = VALID_STORAGE_ANNOTATION_SCORE_TYPES.has(scoreTypeCandidate)
    ? scoreTypeCandidate
    : 'categorical';
  const rawBool = entry.booleanValue ?? entry.boolean_value;
  const booleanValue =
    typeof rawBool === 'boolean'
      ? rawBool
        ? 1
        : 0
      : rawBool === 1 || rawBool === 0
        ? rawBool
        : null;
  const numericValue = parseStorageFiniteNum(entry.numericValue ?? entry.numeric_value);
  const rawStr = entry.stringValue ?? entry.string_value;
  const stringValue =
    typeof rawStr === 'string'
      ? rawStr.replace(/\0/g, '').slice(0, MAX_STORAGE_ANNOTATION_CALL_KEY_LENGTH)
      : null;
  const labelsJson = normalizeStorageAnnotationLabelsJson(entry);
  const rawNote = sanitizeStorageAnnotationText(entry.note, MAX_STORAGE_ANNOTATION_NOTE_LENGTH);
  const note = rawNote ? rawNote.trim() : '';
  const rawSource = sanitizeStorageAnnotationText(
    entry.source,
    MAX_STORAGE_ANNOTATION_SOURCE_LENGTH
  );
  const source = (rawSource ? rawSource.trim() : '') || 'ui';
  const nowMs = Date.now();
  const createdAtMs = parseStorageFiniteNum(entry.createdAtMs ?? entry.created_at_ms) ?? nowMs;
  const updatedAtMs =
    parseStorageFiniteNum(entry.updatedAtMs ?? entry.updated_at_ms) ?? createdAtMs;
  return [
    annotationId,
    callKey,
    cascadeIdLower,
    stepIndex,
    configKey,
    scoreName,
    scoreType,
    booleanValue,
    numericValue,
    stringValue,
    labelsJson,
    note,
    source,
    Math.trunc(createdAtMs),
    Math.trunc(updatedAtMs)
  ];
}

function syncExternalJsonIntoSqliteDb(db, resolvedJson, jsonSt) {
  const selectStmt = db.prepare('SELECT payload FROM calls WHERE call_key = ?');
  const upsertStmt = db.prepare(
    'INSERT OR REPLACE INTO calls (call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const selectConfigStmt = db.prepare(
    'SELECT updated_at_ms FROM annotation_configs WHERE config_key = ?'
  );
  const upsertConfigStmt = db.prepare(
    'INSERT OR REPLACE INTO annotation_configs (config_key, name, kind, description, spec_json, is_builtin, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const selectAnnStmt = db.prepare(
    'SELECT updated_at_ms FROM request_annotations WHERE annotation_id = ?'
  );
  const upsertAnnStmt = db.prepare(
    'INSERT OR REPLACE INTO request_annotations (annotation_id, call_key, cascade_id_lower, step_index, config_key, score_name, score_type, boolean_value, numeric_value, string_value, labels_json, note, source, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const upsertMeta = db.prepare('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)');
  const deleteMeta = db.prepare('DELETE FROM ledger_meta WHERE key = ?');
  const discoveredAliases = {};
  let mergedCalls = 0;
  let mergedAnnotationConfigs = 0;
  let mergedRequestAnnotations = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const latestMeta = readLedgerSqliteMetaMap(db);
    const sizeStr = String(jsonSt.size);
    const mtimeStr = String(Math.trunc(jsonSt.mtimeMs));
    if (
      latestMeta.migrated_from_json_size === sizeStr &&
      latestMeta.migrated_from_json_mtime_ms === mtimeStr
    ) {
      db.exec('COMMIT');
      return {
        synced: false,
        mergedCalls: 0,
        mergedAnnotationConfigs: 0,
        mergedRequestAnnotations: 0
      };
    }
    const otlpRewindTracker = createOtlpHighWaterRewindTracker(db);
    if (jsonSt.size > 0) {
      streamLedgerCallsSync(
        resolvedJson,
        (callKey, parsedEntry) => {
          if (
            !callKey ||
            callKey === '__proto__' ||
            callKey === 'constructor' ||
            callKey === 'prototype'
          )
            return;
          if (!parsedEntry || typeof parsedEntry !== 'object') return;
          const row = selectStmt.get(callKey);
          if (!row) {
            const cols = extractSqliteCallRowColumns(callKey, parsedEntry);
            upsertStmt.run(...cols);
            otlpRewindTracker.track(cols[7], cols[0]);
            collectSqliteModelAliasPair(discoveredAliases, parsedEntry, cols[8]);
            mergedCalls += 1;
            return;
          }
          let existingObj = null;
          try {
            existingObj = JSON.parse(row.payload);
          } catch {}
          const { merged, changed } = mergeExternalJsonCallRecord(existingObj, parsedEntry);
          if (changed) {
            const cols = extractSqliteCallRowColumns(callKey, merged);
            upsertStmt.run(...cols);
            otlpRewindTracker.track(cols[7], cols[0]);
            collectSqliteModelAliasPair(discoveredAliases, merged, cols[8]);
            mergedCalls += 1;
          }
        },
        {
          onAnnotationConfig: (entry) => {
            const cols = extractAnnotationConfigRowColumns(entry);
            if (!cols) return;
            const existing = selectConfigStmt.get(cols[0]);
            if (!existing || cols[7] > Number(existing.updated_at_ms || 0)) {
              upsertConfigStmt.run(...cols);
              mergedAnnotationConfigs += 1;
            }
          },
          onRequestAnnotation: (entry) => {
            const cols = extractRequestAnnotationRowColumns(entry);
            if (!cols) return;
            const existing = selectAnnStmt.get(cols[0]);
            if (!existing || cols[14] > Number(existing.updated_at_ms || 0)) {
              upsertAnnStmt.run(...cols);
              mergedRequestAnnotations += 1;
            }
          }
        }
      );
    }
    otlpRewindTracker.flush();
    if (mergedCalls > 0) {
      deleteMeta.run('speed_pruned_state');
      mergeSqliteModelAliasesMeta(db, upsertMeta, discoveredAliases, false);
    }
    upsertMeta.run('migrated_from_json_size', sizeStr);
    upsertMeta.run('migrated_from_json_mtime_ms', mtimeStr);
    db.exec('COMMIT');
    return { synced: true, mergedCalls, mergedAnnotationConfigs, mergedRequestAnnotations };
  } catch (txErr) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw txErr;
  }
}

function parseStorageFiniteNum(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  if (typeof val === 'string' && !val.trim()) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseStoragePositiveMs(val) {
  const n = parseStorageFiniteNum(val);
  if (n === null || n <= 0) return null;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

function ensureSqliteLedgerMigratedSync(ledgerJsonPath, options = {}) {
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  if (!DatabaseSync || options.fs) {
    return { ok: false, available: false, reason: 'sqlite_unavailable' };
  }
  const resolvedJson = path.resolve(ledgerJsonPath);
  const sqlitePath = getPricingLedgerSqlitePath(resolvedJson);
  const parsedMinBytes = parseStorageFiniteNum(options.minBytes);
  const minBytes =
    parsedMinBytes !== null && parsedMinBytes >= 0 ? parsedMinBytes : 2 * 1024 * 1024;
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(options);
  const maxBusyAttempts = resolveSqliteBusyMaxAttempts(options);
  const busyRetryBaseDelayMs = resolveSqliteBusyBaseDelayMs(options);

  let jsonSt = null;
  try {
    if (fs.existsSync(resolvedJson)) {
      const st = fs.statSync(resolvedJson);
      if (st.isFile()) jsonSt = st;
    }
  } catch {}

  if (fs.existsSync(sqlitePath)) {
    let needsExternalJsonSync = false;
    let needsSchemaUpgrade = false;
    let needsModelTsIndexRebuild = false;
    let precheckResult = null;
    try {
      precheckResult = runWithSqliteBusyRetry(
        () => {
          let db = null;
          let inTx = false;
          let completed = false;
          try {
            db = new DatabaseSync(sqlitePath, { readOnly: true });
            execSqliteReadOnlyPragmas(db, busyTimeoutMs);
            db.exec('BEGIN DEFERRED');
            inTx = true;
            const meta = readLedgerSqliteMetaMap(db);
            const modelTsIndexRow = options.readOnly
              ? { sql: 'call_key' }
              : db
                  .prepare(
                    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_model_ts' LIMIT 1"
                  )
                  .get();
            const modelTsSql = String(modelTsIndexRow?.sql || '');
            const hasModelTsIndex = options.readOnly
              ? true
              : Boolean(modelTsIndexRow) && /\bcall_key\b/i.test(modelTsSql);
            const hasLegacyModelTsIndex =
              !options.readOnly && Boolean(modelTsIndexRow) && !/\bcall_key\b/i.test(modelTsSql);
            completed = true;
            if (meta.schema_version === '1') {
              const extSync = Boolean(
                !options.readOnly &&
                  jsonSt &&
                  (String(jsonSt.size) !== meta.migrated_from_json_size ||
                    String(Math.trunc(jsonSt.mtimeMs)) !== meta.migrated_from_json_mtime_ms)
              );
              return {
                ready: true,
                needsExternalJsonSync: extSync,
                needsSchemaUpgrade: !options.readOnly && !hasModelTsIndex,
                needsModelTsIndexRebuild: hasLegacyModelTsIndex
              };
            }
            return {
              ready: false,
              needsExternalJsonSync: false,
              needsSchemaUpgrade: false,
              needsModelTsIndexRebuild: false
            };
          } finally {
            finishSqliteReadTransactionSafe(db, inTx, completed);
            if (db) {
              try {
                db.close();
              } catch {}
            }
          }
        },
        maxBusyAttempts,
        busyRetryBaseDelayMs
      );
    } catch (precheckErr) {
      if (isSqliteBusyError(precheckErr)) {
        return {
          ok: false,
          available: true,
          sqlitePath,
          reason: 'sqlite_busy',
          error: precheckErr?.message || 'sqlite_busy'
        };
      }
    }

    if (precheckResult && precheckResult.ready) {
      if (!precheckResult.needsExternalJsonSync && !precheckResult.needsSchemaUpgrade) {
        return { ok: true, available: true, sqlitePath, migrated: false, alreadyReady: true };
      }
      needsExternalJsonSync = Boolean(precheckResult.needsExternalJsonSync);
      needsSchemaUpgrade = Boolean(precheckResult.needsSchemaUpgrade);
      needsModelTsIndexRebuild = Boolean(precheckResult.needsModelTsIndexRebuild);
    }

    if ((needsExternalJsonSync && jsonSt) || needsSchemaUpgrade) {
      try {
        return runWithSqliteBusyRetry(
          () => {
            const rwDb = new DatabaseSync(sqlitePath);
            try {
              if (needsModelTsIndexRebuild) {
                rwDb.exec('DROP INDEX IF EXISTS idx_calls_model_ts;');
              }
              initLedgerSqliteSchema(rwDb);
              if (needsSchemaUpgrade) {
                backfillSqliteModelAliases(rwDb);
              }
              if (needsExternalJsonSync && jsonSt) {
                const syncRes = syncExternalJsonIntoSqliteDb(rwDb, resolvedJson, jsonSt);
                if (syncRes.synced) bumpSqliteWriteEpoch(sqlitePath);
                return {
                  ok: true,
                  available: true,
                  sqlitePath,
                  migrated: false,
                  alreadyReady: true,
                  schemaUpgraded: needsSchemaUpgrade,
                  syncedExternalJson: syncRes.synced,
                  mergedCalls: syncRes.mergedCalls,
                  mergedAnnotationConfigs: syncRes.mergedAnnotationConfigs,
                  mergedRequestAnnotations: syncRes.mergedRequestAnnotations
                };
              }
              return {
                ok: true,
                available: true,
                sqlitePath,
                migrated: false,
                alreadyReady: true,
                schemaUpgraded: needsSchemaUpgrade
              };
            } finally {
              try {
                rwDb.close();
              } catch {}
            }
          },
          maxBusyAttempts,
          busyRetryBaseDelayMs
        );
      } catch (upgradeErr) {
        if (needsSchemaUpgrade) {
          return {
            ok: false,
            available: true,
            sqlitePath,
            migrated: false,
            alreadyReady: false,
            schemaUpgradeFailed: true,
            reason: isSqliteBusyError(upgradeErr) ? 'sqlite_busy' : 'schema_upgrade_failed',
            error: upgradeErr?.message || 'schema_upgrade_failed'
          };
        }
        return {
          ok: true,
          available: true,
          sqlitePath,
          migrated: false,
          alreadyReady: true,
          externalJsonSyncError: upgradeErr?.message || 'external_json_sync_failed'
        };
      }
    }
  }

  if (options.readOnly) {
    return { ok: false, available: true, sqlitePath, reason: 'not_migrated_readonly' };
  }

  if (!options.force && (!jsonSt || jsonSt.size < minBytes)) {
    return { ok: false, available: true, sqlitePath, reason: 'below_threshold' };
  }

  const dir = path.dirname(sqlitePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  try {
    return runWithSqliteBusyRetry(
      () => {
        const db = new DatabaseSync(sqlitePath);
        try {
          initLedgerSqliteSchema(db);
          const existingMeta = readLedgerSqliteMetaMap(db);
          if (existingMeta.schema_version === '1') {
            if (
              jsonSt &&
              (String(jsonSt.size) !== existingMeta.migrated_from_json_size ||
                String(Math.trunc(jsonSt.mtimeMs)) !== existingMeta.migrated_from_json_mtime_ms)
            ) {
              const syncRes = syncExternalJsonIntoSqliteDb(db, resolvedJson, jsonSt);
              if (syncRes.synced) bumpSqliteWriteEpoch(sqlitePath);
              return {
                ok: true,
                available: true,
                sqlitePath,
                migrated: false,
                alreadyReady: true,
                syncedExternalJson: syncRes.synced,
                mergedCalls: syncRes.mergedCalls,
                mergedAnnotationConfigs: syncRes.mergedAnnotationConfigs,
                mergedRequestAnnotations: syncRes.mergedRequestAnnotations
              };
            }
            return { ok: true, available: true, sqlitePath, migrated: false, alreadyReady: true };
          }
          const insertStmt = db.prepare(
            'INSERT OR REPLACE INTO calls (call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          );
          const upsertConfigStmt = db.prepare(
            'INSERT OR REPLACE INTO annotation_configs (config_key, name, kind, description, spec_json, is_builtin, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
          );
          const upsertAnnStmt = db.prepare(
            'INSERT OR REPLACE INTO request_annotations (annotation_id, call_key, cascade_id_lower, step_index, config_key, score_name, score_type, boolean_value, numeric_value, string_value, labels_json, note, source, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          );
          const upsertMeta = db.prepare(
            'INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)'
          );
          const discoveredAliases = {};
          let totalCalls = 0;
          let restoredAnnotationConfigs = 0;
          let restoredRequestAnnotations = 0;
          let headerVersion = '1.0.0';
          let headerUpdatedAt = '';
          db.exec('BEGIN IMMEDIATE');
          try {
            const otlpRewindTracker = createOtlpHighWaterRewindTracker(db);
            if (jsonSt && jsonSt.size > 0) {
              const meta = streamLedgerCallsSync(
                resolvedJson,
                (callKey, parsedEntry) => {
                  if (
                    callKey === '__proto__' ||
                    callKey === 'constructor' ||
                    callKey === 'prototype'
                  )
                    return;
                  const cols = extractSqliteCallRowColumns(callKey, parsedEntry);
                  insertStmt.run(...cols);
                  otlpRewindTracker.track(cols[7], cols[0]);
                  collectSqliteModelAliasPair(discoveredAliases, parsedEntry, cols[8]);
                  totalCalls += 1;
                },
                {
                  onAnnotationConfig: (entry) => {
                    const cols = extractAnnotationConfigRowColumns(entry);
                    if (!cols) return;
                    upsertConfigStmt.run(...cols);
                    restoredAnnotationConfigs += 1;
                  },
                  onRequestAnnotation: (entry) => {
                    const cols = extractRequestAnnotationRowColumns(entry);
                    if (!cols) return;
                    upsertAnnStmt.run(...cols);
                    restoredRequestAnnotations += 1;
                  }
                }
              );
              if (typeof meta.version === 'string' && meta.version) headerVersion = meta.version;
              if (typeof meta.updatedAt === 'string') headerUpdatedAt = meta.updatedAt;
            }
            otlpRewindTracker.flush();
            upsertMeta.run('schema_version', '1');
            upsertMeta.run('version', headerVersion);
            upsertMeta.run('updatedAt', headerUpdatedAt);
            if (jsonSt) {
              upsertMeta.run('migrated_from_json_size', String(jsonSt.size));
              upsertMeta.run('migrated_from_json_mtime_ms', String(Math.trunc(jsonSt.mtimeMs)));
            }
            upsertMeta.run('migrated_at', new Date().toISOString());
            mergeSqliteModelAliasesMeta(db, upsertMeta, discoveredAliases, true);
            db.exec('COMMIT');
          } catch (txErr) {
            try {
              db.exec('ROLLBACK');
            } catch {}
            throw txErr;
          }
          bumpSqliteWriteEpoch(sqlitePath);
          return {
            ok: true,
            available: true,
            sqlitePath,
            migrated: true,
            totalCalls,
            restoredAnnotationConfigs,
            restoredRequestAnnotations
          };
        } finally {
          try {
            db.close();
          } catch {}
        }
      },
      maxBusyAttempts,
      busyRetryBaseDelayMs
    );
  } catch (err) {
    return {
      ok: false,
      available: true,
      sqlitePath,
      ...(isSqliteBusyError(err) ? { reason: 'sqlite_busy' } : {}),
      error: err?.message || 'sqlite_migrate_failed'
    };
  }
}

function readSqliteLedgerFileAllSync(sqlitePath, options = {}) {
  const injectedDb = extractInjectedSqliteDbHandle(options);
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  if (
    (!injectedDb && !DatabaseSync) ||
    (!injectedDb && (!sqlitePath || !fs.existsSync(sqlitePath)))
  )
    return null;
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(options);
  try {
    return withSqliteBusyRetrySync(() => {
      let db = null;
      const ownsDb = !injectedDb;
      let inTx = false;
      let completed = false;
      let iter = null;
      try {
        db = injectedDb || new DatabaseSync(sqlitePath, { readOnly: true });
        if (ownsDb) {
          execSqliteReadOnlyPragmas(db, busyTimeoutMs);
        } else {
          db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
        }
        db.exec('BEGIN DEFERRED');
        inTx = true;
        const meta = readLedgerSqliteMetaMap(db);
        if (meta.schema_version !== '1') {
          completed = true;
          if (typeof options.onError === 'function') {
            try {
              options.onError(new Error('sqlite_schema_version_mismatch'));
            } catch {}
          }
          return null;
        }
        const calls = {};
        const stmt = db.prepare('SELECT call_key, payload FROM calls');
        if (typeof stmt.iterate === 'function') {
          iter = stmt.iterate();
          for (let step = iter.next(); !step.done; step = iter.next()) {
            const row = step.value;
            const k = row && row.call_key;
            if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            try {
              calls[k] = JSON.parse(row.payload);
            } catch {}
          }
          iter = null;
        } else {
          const rows = stmt.all();
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const k = row && row.call_key;
            if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            try {
              calls[k] = JSON.parse(row.payload);
            } catch {}
          }
        }
        completed = true;
        return {
          version: meta.version || '1.0.0',
          updatedAt: meta.updatedAt || '',
          calls
        };
      } finally {
        closeSqliteIteratorSafe(iter);
        finishSqliteReadTransactionSafe(db, inTx, completed);
        if (ownsDb && db) {
          try {
            db.close();
          } catch {}
        }
      }
    }, options);
  } catch (err) {
    if (typeof options.onError === 'function') {
      try {
        options.onError(err);
      } catch {}
    }
    return null;
  }
}

function streamSqliteLedgerFileRowsSync(dbPath, sql, params, onParsedRow, options = {}) {
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(options);
  const maxBusyAttempts = resolveSqliteBusyMaxAttempts(options);
  const busyRetryBaseDelayMs = resolveSqliteBusyBaseDelayMs(options);
  const boundParams = Array.isArray(params) ? params : [];
  const emittedKeys = new Set();
  let userCallbackError = null;

  try {
    const result = runWithSqliteBusyRetry(
      () => {
        let db = null;
        let inTx = false;
        let completed = false;
        let iter = null;
        try {
          db = new DatabaseSync(dbPath, { readOnly: true });
          execSqliteReadOnlyPragmas(db, busyTimeoutMs);
          db.exec('BEGIN DEFERRED');
          inTx = true;
          const meta = readLedgerSqliteMetaMap(db);
          if (meta.schema_version !== '1') {
            completed = true;
            return { ok: false, meta: null };
          }
          const stmt = db.prepare(sql);
          iter = boundParams.length > 0 ? stmt.iterate(...boundParams) : stmt.iterate();
          let step = iter.next();
          while (!step.done) {
            const row = step.value;
            const k = row && row.call_key;
            if (
              k &&
              k !== '__proto__' &&
              k !== 'constructor' &&
              k !== 'prototype' &&
              !emittedKeys.has(k)
            ) {
              let parsed = null;
              try {
                parsed = JSON.parse(row.payload);
              } catch {}
              if (parsed && typeof parsed === 'object') {
                try {
                  onParsedRow(parsed, k);
                } catch (cbErr) {
                  userCallbackError = cbErr;
                  throw new Error('sqlite_stream_callback_aborted');
                }
                emittedKeys.add(k);
              }
            }
            step = iter.next();
          }
          iter = null;
          completed = true;
          return { ok: true, meta };
        } finally {
          closeSqliteIteratorSafe(iter);
          finishSqliteReadTransactionSafe(db, inTx, completed);
          if (db) {
            try {
              db.close();
            } catch {}
          }
        }
      },
      maxBusyAttempts,
      busyRetryBaseDelayMs
    );
    return result;
  } catch (err) {
    if (userCallbackError) throw userCallbackError;
    throw err;
  }
}

function probeSqliteColdArchiveSync(coldPath) {
  if (!coldPath) return { exists: false, readableFile: false, error: null };
  try {
    const st = fs.statSync(coldPath);
    if (!st || typeof st.isFile !== 'function' || !st.isFile()) {
      const errMsg =
        st && typeof st.isDirectory === 'function' && st.isDirectory()
          ? 'EISDIR: cold archive path is a directory'
          : 'EINVAL: cold archive path is not a regular file';
      return { exists: true, readableFile: false, error: errMsg };
    }
    return { exists: true, readableFile: true, error: null };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, readableFile: false, error: null };
    }
    return {
      exists: true,
      readableFile: false,
      error: String(err?.message || err?.code || err || 'sqlite_cold_archive_stat_failed')
    };
  }
}

function forEachSqliteLedgerCallSync(ledgerJsonPath, onCall, options = {}) {
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  if (!DatabaseSync || typeof onCall !== 'function') {
    return {
      ok: false,
      hotOk: false,
      coldOk: false,
      hasColdArchive: false,
      coldArchiveFailed: false,
      coldError: null,
      scanned: 0
    };
  }
  const hotPath = options.includeHot !== false ? getPricingLedgerSqlitePath(ledgerJsonPath) : '';
  const coldPath =
    options.includeColdArchive !== false ? getPricingLedgerColdArchivePath(ledgerJsonPath) : '';
  const hasHot = Boolean(hotPath && fs.existsSync(hotPath));
  const coldProbe = coldPath
    ? probeSqliteColdArchiveSync(coldPath)
    : { exists: false, readableFile: false, error: null };
  const hasCold = Boolean(coldProbe.exists);
  if (!hasHot && !hasCold) {
    return {
      ok: false,
      hotOk: false,
      coldOk: false,
      hasColdArchive: false,
      coldArchiveFailed: false,
      coldError: null,
      scanned: 0
    };
  }

  const seenKeys = hasHot && hasCold && coldProbe.readableFile ? new Set() : null;
  let scanned = 0;
  let hotOk = false;
  let coldOk = false;
  let coldError = coldProbe.error || null;

  const streamOneFile = (dbPath, isHot) => {
    try {
      const res = streamSqliteLedgerFileRowsSync(
        dbPath,
        'SELECT call_key, payload FROM calls',
        [],
        (parsed, k) => {
          if (seenKeys) {
            if (isHot) {
              seenKeys.add(k);
            } else if (seenKeys.has(k)) {
              return;
            }
          }
          onCall(parsed, k, isHot ? 'hot' : 'cold');
          scanned += 1;
        },
        options
      );
      if (!res || !res.ok) {
        if (!isHot) coldError = String(res?.error || 'sqlite_schema_version_mismatch');
        return false;
      }
      return true;
    } catch (err) {
      if (!isHot) {
        coldError = String(err?.message || err?.code || err || 'sqlite_cold_archive_read_failed');
      }
      return false;
    }
  };

  if (hasHot) hotOk = streamOneFile(hotPath, true);
  if (options.requireHot && !hotOk) {
    return {
      ok: false,
      hotOk: false,
      coldOk: false,
      hasColdArchive: hasCold,
      coldArchiveFailed: false,
      coldError: null,
      scanned
    };
  }
  if (hasCold && coldProbe.readableFile) coldOk = streamOneFile(coldPath, false);
  const coldArchiveFailed = Boolean(hasCold && !coldOk);
  const finalColdError = coldArchiveFailed ? coldError || 'sqlite_cold_archive_read_failed' : null;
  const ok = (hotOk || coldOk) && !(options.requireColdArchive && coldArchiveFailed);
  return {
    ok,
    hotOk,
    coldOk,
    hasColdArchive: hasCold,
    coldArchiveFailed,
    coldError: finalColdError,
    scanned
  };
}

function forEachSqliteLedgerHotCallsSync(ledgerJsonPath, optionsOrCb, maybeOnCall) {
  const options =
    typeof optionsOrCb === 'function'
      ? {}
      : optionsOrCb && typeof optionsOrCb === 'object'
        ? optionsOrCb
        : {};
  const onCall = typeof optionsOrCb === 'function' ? optionsOrCb : maybeOnCall;
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  if (!DatabaseSync || typeof onCall !== 'function') return { ok: false, scanned: 0 };
  const hotPath = getPricingLedgerSqlitePath(ledgerJsonPath);
  if (!hotPath || !fs.existsSync(hotPath)) return { ok: false, scanned: 0 };

  let scanned = 0;
  try {
    const sql = options.unpricedOnly
      ? "SELECT call_key, payload FROM calls WHERE COALESCE(json_extract(payload, '$.isPriced'), 0) != 1"
      : 'SELECT call_key, payload FROM calls';
    const res = streamSqliteLedgerFileRowsSync(
      hotPath,
      sql,
      [],
      (parsed, k) => {
        scanned += 1;
        onCall(parsed, k);
      },
      options
    );
    if (!res || !res.ok || !res.meta) return { ok: false, scanned };
    return {
      ok: true,
      scanned,
      version: res.meta.version || '1.0.0',
      updatedAt: res.meta.updatedAt || '',
      sqlitePath: hotPath
    };
  } catch (err) {
    return { ok: false, scanned, error: err?.message || 'sqlite_hot_stream_failed' };
  }
}

function isAsciiOnlyString(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function forEachSqliteLedgerRecentHotCallsByModelsSync(
  ledgerJsonPath,
  modelIds,
  optionsOrCb,
  maybeOnCall
) {
  const options =
    typeof optionsOrCb === 'function'
      ? {}
      : optionsOrCb && typeof optionsOrCb === 'object'
        ? optionsOrCb
        : {};
  const onCall = typeof optionsOrCb === 'function' ? optionsOrCb : maybeOnCall;
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  if (!DatabaseSync || typeof onCall !== 'function') return { ok: false, scanned: 0 };
  const hotPath = getPricingLedgerSqlitePath(ledgerJsonPath);
  if (!hotPath || !fs.existsSync(hotPath)) return { ok: false, scanned: 0 };

  const normalizedModelIds = [];
  const seenModels = new Set();
  const rawModels =
    modelIds && typeof modelIds !== 'string' && typeof modelIds[Symbol.iterator] === 'function'
      ? modelIds
      : modelIds
        ? [modelIds]
        : [];
  for (const m of rawModels) {
    const trimmed = String(m || '').trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seenModels.has(lower)) continue;
    seenModels.add(lower);
    normalizedModelIds.push(lower);
  }
  const includeNullModelExactId = Boolean(options.includeNullModelExactId);
  if (normalizedModelIds.length === 0 && !includeNullModelExactId) {
    return { ok: true, scanned: 0, version: '1.0.0', updatedAt: '', sqlitePath: hotPath };
  }

  const limitPerModel =
    Number.isInteger(Number(options.limitPerModel)) && Number(options.limitPerModel) > 0
      ? Number(options.limitPerModel)
      : 0;
  const excludeKeys = options.excludeKeys || null;
  const isExcludedKey = (k) => {
    if (!excludeKeys) return false;
    if (excludeKeys instanceof Set) return excludeKeys.has(k);
    return Object.hasOwn(excludeKeys, k);
  };

  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(options);
  const maxBusyAttempts = resolveSqliteBusyMaxAttempts(options);
  const busyRetryBaseDelayMs = resolveSqliteBusyBaseDelayMs(options);
  const emittedKeys = new Set();
  let scanned = 0;
  let userCallbackError = null;

  try {
    const res = runWithSqliteBusyRetry(
      () => {
        let db = null;
        let inTx = false;
        let completed = false;
        let activeIter = null;
        try {
          db = new DatabaseSync(hotPath, { readOnly: true });
          execSqliteReadOnlyPragmas(db, busyTimeoutMs);
          db.exec('BEGIN DEFERRED');
          inTx = true;
          const meta = readLedgerSqliteMetaMap(db);
          if (meta.schema_version !== '1') {
            completed = true;
            return { ok: false, meta: null };
          }

          if (typeof options.onMeta === 'function') {
            try {
              options.onMeta(meta);
            } catch (cbErr) {
              userCallbackError = cbErr;
              throw new Error('sqlite_stream_callback_aborted');
            }
          }

          const queryModelsToRun = [...normalizedModelIds];
          const queryModelsSeen = new Set(queryModelsToRun);
          if (meta.speed_model_aliases) {
            const aliasMap = parseSqliteMetaJsonObject(meta.speed_model_aliases);
            for (let i = 0; i < normalizedModelIds.length; i++) {
              const aliases = aliasMap[normalizedModelIds[i]];
              if (!Array.isArray(aliases)) continue;
              for (let j = 0; j < aliases.length; j++) {
                const a = String(aliases[j] || '')
                  .trim()
                  .toLowerCase();
                if (!a || queryModelsSeen.has(a)) continue;
                queryModelsSeen.add(a);
                queryModelsToRun.push(a);
              }
            }
          }

          const streamStmt = (stmt, bindArgs, queriedModelId) => {
            let modelEmitted = 0;
            const handleRow = (row) => {
              const k = row && row.call_key;
              if (
                !k ||
                k === '__proto__' ||
                k === 'constructor' ||
                k === 'prototype' ||
                emittedKeys.has(k) ||
                isExcludedKey(k)
              ) {
                return true;
              }
              let parsed = null;
              try {
                parsed = JSON.parse(row.payload);
              } catch {}
              if (!parsed || typeof parsed !== 'object') return true;
              emittedKeys.add(k);
              scanned += 1;
              modelEmitted += 1;
              let cont;
              try {
                cont = onCall(parsed, k, queriedModelId);
              } catch (cbErr) {
                userCallbackError = cbErr;
                throw new Error('sqlite_stream_callback_aborted');
              }
              if (cont === false) return false;
              if (limitPerModel > 0 && modelEmitted >= limitPerModel) return false;
              return true;
            };

            if (typeof stmt.iterate === 'function') {
              activeIter = bindArgs.length > 0 ? stmt.iterate(...bindArgs) : stmt.iterate();
              try {
                for (let step = activeIter.next(); !step.done; step = activeIter.next()) {
                  if (handleRow(step.value) === false) break;
                }
              } finally {
                closeSqliteIteratorSafe(activeIter);
                activeIter = null;
              }
            } else {
              const rows = bindArgs.length > 0 ? stmt.all(...bindArgs) : stmt.all();
              for (let i = 0; i < rows.length; i++) {
                if (handleRow(rows[i]) === false) break;
              }
            }
          };

          if (queryModelsToRun.length > 0) {
            const stmt = db.prepare(
              'SELECT call_key, payload FROM calls WHERE model_exact_id = ? COLLATE NOCASE ORDER BY timestamp DESC, call_key DESC'
            );
            for (let i = 0; i < queryModelsToRun.length; i++) {
              streamStmt(stmt, [queryModelsToRun[i]], queryModelsToRun[i]);
            }
          }

          if (includeNullModelExactId) {
            const nullStmt = db.prepare(
              'SELECT call_key, payload FROM calls WHERE model_exact_id IS NULL ORDER BY timestamp DESC, call_key DESC'
            );
            streamStmt(nullStmt, [], null);
          }

          completed = true;
          return { ok: true, meta };
        } finally {
          closeSqliteIteratorSafe(activeIter);
          finishSqliteReadTransactionSafe(db, inTx, completed);
          if (db) {
            try {
              db.close();
            } catch {}
          }
        }
      },
      maxBusyAttempts,
      busyRetryBaseDelayMs
    );
    if (!res || !res.ok || !res.meta) return { ok: false, scanned };
    return {
      ok: true,
      scanned,
      version: res.meta.version || '1.0.0',
      updatedAt: res.meta.updatedAt || '',
      sqlitePath: hotPath
    };
  } catch (err) {
    const finalErr = userCallbackError || err;
    return {
      ok: false,
      scanned,
      error: finalErr?.message || 'sqlite_hot_model_stream_failed'
    };
  }
}

function forEachSqliteLedgerCallsInWindowSync(ledgerJsonPath, query = {}, onCall) {
  const DatabaseSync = resolveSqliteDatabaseSync(query);
  if (!DatabaseSync || typeof onCall !== 'function') {
    return {
      ok: false,
      hotOk: false,
      coldOk: false,
      hasColdArchive: false,
      coldArchiveFailed: false,
      coldError: null,
      scanned: 0
    };
  }
  const hotPath = query.includeHot !== false ? getPricingLedgerSqlitePath(ledgerJsonPath) : '';
  const coldPath =
    query.includeColdArchive !== false ? getPricingLedgerColdArchivePath(ledgerJsonPath) : '';
  const hasHot = Boolean(hotPath && fs.existsSync(hotPath));
  const coldProbe = coldPath
    ? probeSqliteColdArchiveSync(coldPath)
    : { exists: false, readableFile: false, error: null };
  const hasCold = Boolean(coldProbe.exists);
  if (!hasHot && !hasCold) {
    return {
      ok: false,
      hotOk: false,
      coldOk: false,
      hasColdArchive: false,
      coldArchiveFailed: false,
      coldError: null,
      scanned: 0
    };
  }

  const scopeKey = query.accountScopeKey ? String(query.accountScopeKey).trim() : '';
  const scopeKeyLower = scopeKey ? scopeKey.toLowerCase() : '';
  const isAsciiScopeKey = scopeKey ? isAsciiOnlyString(scopeKey) : true;
  const sourceFilter = typeof query.source === 'string' ? query.source.trim().toLowerCase() : 'all';
  const rawModels = Array.isArray(query.models) ? query.models : [];
  const modelFilterList = Array.from(
    new Set(
      rawModels.map((m) => String(m || '').trim()).filter((m) => m && m.toLowerCase() !== 'all')
    )
  );
  const parsedStartMs = normalizeStoragePosMs(query.startMs);
  const parsedEndMs = normalizeStoragePosMs(query.endMs);
  const hasStart = parsedStartMs !== null;
  const hasEnd = parsedEndMs !== null;
  const startMs = hasStart ? Math.floor(parsedStartMs) : 0;
  const endMs = hasEnd ? Math.ceil(parsedEndMs) : Number.MAX_SAFE_INTEGER;
  const seenKeys = hasHot && hasCold && coldProbe.readableFile ? new Set() : null;
  let scanned = 0;
  let hotOk = false;
  let coldOk = false;
  let coldError = coldProbe.error || null;

  const streamWindowFromFile = (dbPath, isHot) => {
    try {
      const baseConds = [];
      const baseParams = [];

      if (scopeKey) {
        if (isAsciiScopeKey) {
          baseConds.push('LOWER(account_scope_key) = ?');
          baseParams.push(scopeKeyLower);
        } else {
          baseConds.push("account_scope_key IS NOT NULL AND account_scope_key != ''");
        }
      }

      if (sourceFilter === 'cli') {
        baseConds.push('source = ?');
        baseParams.push('cli');
      } else if (sourceFilter === 'desktop' || sourceFilter === 'ide') {
        baseConds.push("(source != 'cli' OR source IS NULL)");
      }

      if (modelFilterList.length > 0) {
        const modelLowers = Array.from(
          new Set(modelFilterList.map((m) => m.toLowerCase()).filter(Boolean))
        );
        if (modelLowers.length > 0) {
          const perModelConds = modelLowers.map(
            () =>
              "(INSTR(LOWER(COALESCE(model_exact_id, '')), ?) > 0 OR INSTR(LOWER(COALESCE(payload, '')), ?) > 0)"
          );
          baseConds.push(
            `(${perModelConds.join(' OR ')} OR model_exact_id IS NULL OR model_exact_id = '' OR model_exact_id LIKE 'MODEL_PLACEHOLDER_%')`
          );
          for (const ml of modelLowers) {
            baseParams.push(ml, ml);
          }
        }
      }

      const buildBranch = (extraConds, extraParams) => {
        const conds = [...baseConds, ...extraConds];
        const where = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';
        return {
          sql: `SELECT call_key, payload FROM calls${where}`,
          params: [...baseParams, ...extraParams]
        };
      };

      const branches = [];
      if (hasStart || hasEnd) {
        if (startMs > 0) {
          branches.push(buildBranch(['timestamp >= ?', 'timestamp <= ?'], [startMs, endMs]));
          branches.push(buildBranch(['timestamp <= 0'], []));
          branches.push(buildBranch(['timestamp IS NULL'], []));
        } else {
          branches.push(buildBranch(['timestamp <= ?'], [endMs]));
          branches.push(buildBranch(['timestamp IS NULL'], []));
        }
      } else {
        branches.push(buildBranch([], []));
      }

      const sql = branches.map((b) => b.sql).join(' UNION ALL ');
      const params = branches.flatMap((b) => b.params);

      const res = streamSqliteLedgerFileRowsSync(
        dbPath,
        sql,
        params,
        (parsed, k) => {
          if (seenKeys) {
            if (isHot) seenKeys.add(k);
            else if (seenKeys.has(k)) return;
          }
          if (scopeKey && !isAsciiScopeKey) {
            const recScope =
              typeof parsed?.accountScopeKey === 'string'
                ? parsed.accountScopeKey.trim().toLowerCase()
                : '';
            if (recScope !== scopeKeyLower) return;
          }
          scanned += 1;
          onCall(parsed, k, isHot ? 'hot' : 'cold');
        },
        query
      );
      if (!res || !res.ok) {
        if (!isHot) coldError = String(res?.error || 'sqlite_schema_version_mismatch');
        return false;
      }
      return true;
    } catch (err) {
      if (!isHot) {
        coldError = String(err?.message || err?.code || err || 'sqlite_cold_archive_read_failed');
      }
      return false;
    }
  };

  if (hasHot) hotOk = streamWindowFromFile(hotPath, true);
  if (query.requireHot && !hotOk) {
    return {
      ok: false,
      hotOk: false,
      coldOk: false,
      hasColdArchive: hasCold,
      coldArchiveFailed: false,
      coldError: null,
      scanned
    };
  }
  if (hasCold && coldProbe.readableFile) coldOk = streamWindowFromFile(coldPath, false);
  const coldArchiveFailed = Boolean(hasCold && !coldOk);
  const finalColdError = coldArchiveFailed ? coldError || 'sqlite_cold_archive_read_failed' : null;
  const ok = (hotOk || coldOk) && !(query.requireColdArchive && coldArchiveFailed);

  return {
    ok,
    hotOk,
    coldOk,
    hasColdArchive: hasCold,
    coldArchiveFailed,
    coldError: finalColdError,
    scanned
  };
}

function forEachSqliteLedgerCallsByCandidatesSync(
  ledgerJsonPath,
  query = {},
  candidates = {},
  onCall
) {
  const DatabaseSync = resolveSqliteDatabaseSync(query);
  if (!DatabaseSync || typeof onCall !== 'function') {
    return {
      ok: false,
      hotOk: false,
      coldOk: false,
      hasColdArchive: false,
      coldArchiveFailed: false,
      coldError: null,
      scanned: 0
    };
  }
  const hotPath = query.includeHot !== false ? getPricingLedgerSqlitePath(ledgerJsonPath) : '';
  const coldPath =
    query.includeColdArchive !== false ? getPricingLedgerColdArchivePath(ledgerJsonPath) : '';
  const hasHot = Boolean(hotPath && fs.existsSync(hotPath));
  const coldProbe = coldPath
    ? probeSqliteColdArchiveSync(coldPath)
    : { exists: false, readableFile: false, error: null };
  const hasCold = Boolean(coldProbe.exists);
  if (!hasHot && !hasCold) {
    return {
      ok: false,
      hotOk: false,
      coldOk: false,
      hasColdArchive: false,
      coldArchiveFailed: false,
      coldError: null,
      scanned: 0
    };
  }

  const rawCandidates = candidates && typeof candidates === 'object' ? candidates : {};
  const callKeys = Array.isArray(rawCandidates.callKeys)
    ? Array.from(new Set(rawCandidates.callKeys.map((k) => String(k || '').trim()).filter(Boolean)))
    : [];
  const normalizeSteps = (steps) => {
    if (!Array.isArray(steps) || steps.length === 0) return [];
    const seen = new Set();
    const out = [];
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (!s || typeof s !== 'object') continue;
      const cascadeIdLower = String(s.cascadeIdLower || '')
        .trim()
        .toLowerCase();
      const stepIndex = Number(s.stepIndex);
      if (!cascadeIdLower || !Number.isInteger(stepIndex) || stepIndex < 0) continue;
      const key = `${cascadeIdLower}#${stepIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ cascadeIdLower, stepIndex });
    }
    return out;
  };
  const unboundSteps = normalizeSteps(rawCandidates.unboundSteps);
  const allSteps = normalizeSteps(rawCandidates.allSteps);

  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(query);
  let hotHandle = null;
  let coldHandle = null;
  let hotOk = false;
  let coldOk = false;
  let coldError = coldProbe.error || null;
  let scanned = 0;

  try {
    if (hasHot) {
      hotHandle = openLedgerReadOnlyHandleSync(hotPath, DatabaseSync, busyTimeoutMs);
      if (hotHandle.ok) {
        hotOk = true;
      } else if (query.requireHot) {
        return {
          ok: false,
          hotOk: false,
          coldOk: false,
          hasColdArchive: hasCold,
          coldArchiveFailed: false,
          coldError: null,
          scanned: 0
        };
      }
    }
    if (hasCold && coldProbe.readableFile) {
      coldHandle = openLedgerReadOnlyHandleSync(coldPath, DatabaseSync, busyTimeoutMs);
      if (coldHandle.ok) {
        coldOk = true;
      } else {
        coldError = coldHandle.error || 'sqlite_cold_archive_read_failed';
      }
    }

    const hasAnyCandidates = callKeys.length > 0 || unboundSteps.length > 0 || allSteps.length > 0;
    if (hasAnyCandidates && ((hotHandle && hotHandle.ok) || (coldHandle && coldHandle.ok))) {
      const emittedHotKeys = new Set();
      const emittedColdKeys = new Set();
      const seenHotKeys = new Set();
      const foundCallKeys = new Set();
      const foundPayloadCallIds = new Set();

      const processRow = (row, tier) => {
        const k = row && row.call_key;
        if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') return;
        foundCallKeys.add(k);
        const emittedKeys = tier === 'hot' ? emittedHotKeys : emittedColdKeys;
        if (emittedKeys.has(k)) return;
        emittedKeys.add(k);
        if (tier === 'hot') seenHotKeys.add(k);
        else if (seenHotKeys.has(k)) return;

        let parsed = null;
        try {
          parsed = JSON.parse(row.payload);
        } catch {}
        if (!parsed || typeof parsed !== 'object') return;
        if (parsed.callId) foundPayloadCallIds.add(String(parsed.callId).trim());
        scanned += 1;
        onCall(parsed, k, tier);
      };

      const runOnTier = (handle, tier, fn) => {
        if (!handle || !handle.ok || !handle.db) return;
        try {
          fn(handle.db);
        } catch (err) {
          if (tier === 'hot') {
            hotOk = false;
          } else {
            coldOk = false;
            coldError = String(
              err?.message || err?.code || err || 'sqlite_cold_archive_read_failed'
            );
          }
        }
      };

      const KEY_CHUNK = 400;
      const STEP_CHUNK = 200;
      const PAYLOAD_CHUNK = 50;

      const runPrimary = (handle, tier) => {
        runOnTier(handle, tier, (db) => {
          const targetKeys =
            tier === 'cold' && seenHotKeys.size > 0
              ? callKeys.filter((k) => !seenHotKeys.has(k))
              : callKeys;
          for (let i = 0; i < targetKeys.length; i += KEY_CHUNK) {
            const chunk = targetKeys.slice(i, i + KEY_CHUNK);
            const placeholders = chunk.map(() => '?').join(',');
            const rows = db
              .prepare(`SELECT call_key, payload FROM calls WHERE call_key IN (${placeholders})`)
              .all(...chunk);
            for (let r = 0; r < rows.length; r++) processRow(rows[r], tier);
          }
          for (let i = 0; i < unboundSteps.length; i += STEP_CHUNK) {
            const chunk = unboundSteps.slice(i, i + STEP_CHUNK);
            const clauses = [];
            const params = [];
            for (let j = 0; j < chunk.length; j++) {
              clauses.push('(cascade_id_lower = ? AND step_index = ?)');
              params.push(chunk[j].cascadeIdLower, chunk[j].stepIndex);
            }
            const rows = db
              .prepare(`SELECT call_key, payload FROM calls WHERE ${clauses.join(' OR ')}`)
              .all(...params);
            for (let r = 0; r < rows.length; r++) processRow(rows[r], tier);
          }
        });
      };

      runPrimary(hotHandle, 'hot');
      runPrimary(coldHandle, 'cold');

      const unmatchedCallKeys = callKeys.filter(
        (k) => !foundCallKeys.has(k) && !foundPayloadCallIds.has(k)
      );
      if (unmatchedCallKeys.length > 0) {
        const unboundStepKeySet = new Set(
          unboundSteps.map((s) => `${s.cascadeIdLower}#${s.stepIndex}`)
        );
        const extraSteps = allSteps.filter(
          (s) => !unboundStepKeySet.has(`${s.cascadeIdLower}#${s.stepIndex}`)
        );
        const runFallback = (handle, tier) => {
          runOnTier(handle, tier, (db) => {
            for (let i = 0; i < unmatchedCallKeys.length; i += KEY_CHUNK) {
              const chunk = unmatchedCallKeys.slice(i, i + KEY_CHUNK);
              const placeholders = chunk.map(() => '?').join(',');
              const rows = db
                .prepare(
                  `SELECT call_key, payload FROM calls WHERE response_id IN (${placeholders})`
                )
                .all(...chunk);
              for (let r = 0; r < rows.length; r++) processRow(rows[r], tier);
            }
            for (let i = 0; i < extraSteps.length; i += STEP_CHUNK) {
              const chunk = extraSteps.slice(i, i + STEP_CHUNK);
              const clauses = [];
              const params = [];
              for (let j = 0; j < chunk.length; j++) {
                clauses.push('(cascade_id_lower = ? AND step_index = ?)');
                params.push(chunk[j].cascadeIdLower, chunk[j].stepIndex);
              }
              const rows = db
                .prepare(`SELECT call_key, payload FROM calls WHERE ${clauses.join(' OR ')}`)
                .all(...params);
              for (let r = 0; r < rows.length; r++) processRow(rows[r], tier);
            }
          });
        };
        runFallback(hotHandle, 'hot');
        runFallback(coldHandle, 'cold');

        const stillUnmatched = unmatchedCallKeys.filter(
          (k) => !foundCallKeys.has(k) && !foundPayloadCallIds.has(k)
        );
        if (stillUnmatched.length > 0) {
          const runPayloadFallback = (handle, tier) => {
            runOnTier(handle, tier, (db) => {
              for (let i = 0; i < stillUnmatched.length; i += PAYLOAD_CHUNK) {
                const chunk = stillUnmatched.slice(i, i + PAYLOAD_CHUNK);
                const clauses = chunk.map(() => 'INSTR(payload, ?) > 0').join(' OR ');
                const rows = db
                  .prepare(`SELECT call_key, payload FROM calls WHERE ${clauses}`)
                  .all(...chunk);
                for (let r = 0; r < rows.length; r++) processRow(rows[r], tier);
              }
            });
          };
          runPayloadFallback(hotHandle, 'hot');
          runPayloadFallback(coldHandle, 'cold');
        }
      }
    }
  } finally {
    closeLedgerReadOnlyHandleSync(hotHandle);
    closeLedgerReadOnlyHandleSync(coldHandle);
  }

  const coldArchiveFailed = Boolean(hasCold && !coldOk);
  const finalColdError = coldArchiveFailed ? coldError || 'sqlite_cold_archive_read_failed' : null;
  const ok = (hotOk || coldOk) && !(query.requireColdArchive && coldArchiveFailed);

  return {
    ok,
    hotOk,
    coldOk,
    hasColdArchive: hasCold,
    coldArchiveFailed,
    coldError: finalColdError,
    scanned
  };
}

function getLedgerLruCacheEntry(cache, key) {
  if (!cache.has(key)) return null;
  const entry = cache.get(key);
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function setLedgerLruCacheEntry(cache, key, entry) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_LEDGER_PAGE_SUMMARY_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function readFileHeaderSliceHexSync(filePath, offset, length) {
  if (!filePath || length <= 0) return '';
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, offset);
    return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('hex') : '';
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function readSqliteFileStatRevisionSync(dbPath) {
  if (!dbPath) return 'none';
  let mtimeNs = '0';
  let ctimeNs = '0';
  let size = '0';
  let ino = '0';
  try {
    const st = fs.statSync(dbPath, { bigint: true });
    mtimeNs = String(st.mtimeNs ?? 0n);
    ctimeNs = String(st.ctimeNs ?? 0n);
    size = String(st.size ?? 0n);
    ino = String(st.ino ?? 0n);
  } catch {
    return 'missing';
  }
  const changeCounterHex = readFileHeaderSliceHexSync(dbPath, 24, 4);
  const walPath = `${dbPath}-wal`;
  let walMtimeNs = '0';
  let walCtimeNs = '0';
  let walSize = '0';
  let walIno = '0';
  let walHeaderHex = '';
  try {
    const wst = fs.statSync(walPath, { bigint: true });
    if (wst.size > 0n) {
      walMtimeNs = String(wst.mtimeNs ?? 0n);
      walCtimeNs = String(wst.ctimeNs ?? 0n);
      walSize = String(wst.size ?? 0n);
      walIno = String(wst.ino ?? 0n);
      walHeaderHex = readFileHeaderSliceHexSync(walPath, 0, 24);
    }
  } catch {}
  const epoch = getSqliteWriteEpoch(dbPath);
  return `${ino}:${mtimeNs}:${ctimeNs}:${size}:${changeCounterHex}:${walIno}:${walMtimeNs}:${walCtimeNs}:${walSize}:${walHeaderHex}:${epoch}`;
}

function isLedgerHandleRevisionStableSync(handle) {
  if (!handle || !handle.dbPath) return true;
  return readSqliteFileStatRevisionSync(handle.dbPath) === handle.preStatRev;
}

function openLedgerReadOnlyHandleSync(dbPath, DatabaseSync, busyTimeoutMs) {
  let db = null;
  let inTx = false;
  try {
    const preStatRev = readSqliteFileStatRevisionSync(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true });
    execSqliteReadOnlyPragmas(db, busyTimeoutMs);
    db.exec('BEGIN DEFERRED');
    inTx = true;
    const meta = readLedgerSqliteMetaMap(db);
    if (meta.schema_version !== '1') {
      finishSqliteReadTransactionSafe(db, inTx, true);
      try {
        db.close();
      } catch {}
      return {
        ok: false,
        error: 'sqlite_schema_version_mismatch',
        db: null,
        dbPath,
        meta: null,
        preStatRev: '',
        revision: ''
      };
    }
    const updatedAt = meta && typeof meta.updatedAt === 'string' ? meta.updatedAt : '';
    const revision = `${preStatRev}:${updatedAt}`;
    return { ok: true, error: null, db, dbPath, inTx: true, meta, preStatRev, revision };
  } catch (err) {
    finishSqliteReadTransactionSafe(db, inTx, false);
    if (db) {
      try {
        db.close();
      } catch {}
    }
    return {
      ok: false,
      error: String(err?.message || err?.code || err || 'sqlite_open_failed'),
      db: null,
      dbPath,
      meta: null,
      preStatRev: '',
      revision: ''
    };
  }
}

function closeLedgerReadOnlyHandleSync(handle) {
  if (!handle || !handle.db) return;
  finishSqliteReadTransactionSafe(handle.db, Boolean(handle.inTx), true);
  try {
    handle.db.close();
  } catch {}
  handle.db = null;
  handle.inTx = false;
}

function formatLedgerPageRecord(item) {
  return item.callKey ? { ...item.record, callKey: item.callKey } : item.record;
}

function streamLedgerWindowFromOpenHandleSync(handle, sqliteQuery, onRow) {
  if (!handle || !handle.db || typeof onRow !== 'function') {
    return { ok: false, scanned: 0, error: 'sqlite_handle_unavailable' };
  }
  let scanned = 0;
  let activeIter = null;
  try {
    const scopeKey = sqliteQuery.accountScopeKey ? String(sqliteQuery.accountScopeKey).trim() : '';
    const scopeKeyLower = scopeKey ? scopeKey.toLowerCase() : '';
    const isAsciiScopeKey = scopeKey ? isAsciiOnlyString(scopeKey) : true;
    const sourceFilter =
      typeof sqliteQuery.source === 'string' ? sqliteQuery.source.trim().toLowerCase() : 'all';
    const rawModels = Array.isArray(sqliteQuery.models) ? sqliteQuery.models : [];
    const modelFilterList = Array.from(
      new Set(
        rawModels.map((m) => String(m || '').trim()).filter((m) => m && m.toLowerCase() !== 'all')
      )
    );
    const parsedStartMs = normalizeStoragePosMs(sqliteQuery.startMs);
    const parsedEndMs = normalizeStoragePosMs(sqliteQuery.endMs);
    const hasStart = parsedStartMs !== null;
    const hasEnd = parsedEndMs !== null;
    const startMs = hasStart ? Math.floor(parsedStartMs) : 0;
    const endMs = hasEnd ? Math.ceil(parsedEndMs) : Number.MAX_SAFE_INTEGER;

    const baseConds = [];
    const baseParams = [];
    if (scopeKey) {
      if (isAsciiScopeKey) {
        baseConds.push('LOWER(account_scope_key) = ?');
        baseParams.push(scopeKeyLower);
      } else {
        baseConds.push("account_scope_key IS NOT NULL AND account_scope_key != ''");
      }
    }
    if (sourceFilter === 'cli') {
      baseConds.push('source = ?');
      baseParams.push('cli');
    } else if (sourceFilter === 'desktop' || sourceFilter === 'ide') {
      baseConds.push("(source != 'cli' OR source IS NULL)");
    }
    if (modelFilterList.length > 0) {
      const modelLowers = Array.from(
        new Set(modelFilterList.map((m) => m.toLowerCase()).filter(Boolean))
      );
      if (modelLowers.length > 0) {
        const perModelConds = modelLowers.map(
          () =>
            "(INSTR(LOWER(COALESCE(model_exact_id, '')), ?) > 0 OR INSTR(LOWER(COALESCE(payload, '')), ?) > 0)"
        );
        baseConds.push(
          `(${perModelConds.join(' OR ')} OR model_exact_id IS NULL OR model_exact_id = '' OR model_exact_id LIKE 'MODEL_PLACEHOLDER_%')`
        );
        for (const ml of modelLowers) {
          baseParams.push(ml, ml);
        }
      }
    }

    const buildBranch = (extraConds, extraParams) => {
      const conds = [...baseConds, ...extraConds];
      const where = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';
      return {
        sql: `SELECT call_key, timestamp, payload FROM calls${where}`,
        params: [...baseParams, ...extraParams]
      };
    };

    const branches = [];
    if (hasStart || hasEnd) {
      if (startMs > 0) {
        branches.push(buildBranch(['timestamp >= ?', 'timestamp <= ?'], [startMs, endMs]));
        branches.push(buildBranch(['timestamp <= 0'], []));
        branches.push(buildBranch(['timestamp IS NULL'], []));
      } else {
        branches.push(buildBranch(['timestamp <= ?'], [endMs]));
        branches.push(buildBranch(['timestamp IS NULL'], []));
      }
    } else {
      branches.push(buildBranch([], []));
    }

    const sql = branches.map((b) => b.sql).join(' UNION ALL ');
    const params = branches.flatMap((b) => b.params);
    const stmt = handle.db.prepare(sql);
    const handleRow = (row) => {
      if (!row || typeof row.payload !== 'string') return;
      const k = row.call_key;
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') return;
      let parsed = null;
      try {
        parsed = JSON.parse(row.payload);
      } catch {}
      if (!parsed || typeof parsed !== 'object') return;
      if (scopeKey && !isAsciiScopeKey) {
        const recScope =
          typeof parsed.accountScopeKey === 'string'
            ? parsed.accountScopeKey.trim().toLowerCase()
            : '';
        if (recScope !== scopeKeyLower) return;
      }
      scanned += 1;
      onRow(parsed, k, row.timestamp);
    };

    try {
      if (typeof stmt.iterate === 'function') {
        activeIter = params.length > 0 ? stmt.iterate(...params) : stmt.iterate();
        for (let step = activeIter.next(); !step.done; step = activeIter.next()) {
          handleRow(step.value);
        }
        activeIter = null;
      } else {
        const rows = params.length > 0 ? stmt.all(...params) : stmt.all();
        for (let i = 0; i < rows.length; i++) {
          handleRow(rows[i]);
        }
      }
    } finally {
      closeSqliteIteratorSafe(activeIter);
      activeIter = null;
    }
    return { ok: true, scanned, error: null };
  } catch (err) {
    return {
      ok: false,
      scanned,
      error: String(err?.message || err?.code || err || 'sqlite_window_stream_failed')
    };
  }
}

function buildLedgerPageErrorResponse(error, safeQuery, scanned, buildActiveFilterMetadata) {
  return {
    ok: false,
    error,
    sqliteOk: false,
    scanned,
    totalCount: 0,
    offset: safeQuery.offset,
    limit: safeQuery.limit,
    hasMore: false,
    records: [],
    availableModels: [],
    filters: buildActiveFilterMetadata(safeQuery),
    summary: {
      count: 0,
      totalTokens: 0,
      totalInputAll: 0,
      totalCacheReadAll: 0,
      avgCacheHitPct: null,
      totalCostUsd: 0,
      totalCacheSavedUsd: 0
    }
  };
}

function compareLedgerMatchedItems(a, b, sortKey) {
  const fa = a.isInFlight ? 1 : 0;
  const fb = b.isInFlight ? 1 : 0;
  if (fa !== fb) return fb - fa;

  if (sortKey === 'time_asc') {
    const diff = a.timestampMs - b.timestampMs;
    return diff !== 0 ? diff : a.callId.localeCompare(b.callId);
  }
  if (sortKey === 'tokens_desc') {
    const diff = b.totalTokens - a.totalTokens;
    return diff !== 0 ? diff : b.timestampMs - a.timestampMs;
  }
  if (sortKey === 'cost_desc') {
    const diff = b.costUsd - a.costUsd;
    return Math.abs(diff) > 1e-12 ? (diff > 0 ? 1 : -1) : b.timestampMs - a.timestampMs;
  }
  if (sortKey === 'duration_desc') {
    const diff = b.durationMs - a.durationMs;
    return diff !== 0 ? diff : b.timestampMs - a.timestampMs;
  }
  if (sortKey === 'speed_desc') {
    const va = a.tps !== null && Number.isFinite(a.tps) && a.tps > 0;
    const vb = b.tps !== null && Number.isFinite(b.tps) && b.tps > 0;
    if (va !== vb) return va ? -1 : 1;
    if (va && vb && a.tps !== b.tps) return b.tps - a.tps;
    return b.timestampMs - a.timestampMs;
  }
  if (sortKey === 'cache_hit_asc') {
    const va = a.cacheHitPct !== null && Number.isFinite(a.cacheHitPct);
    const vb = b.cacheHitPct !== null && Number.isFinite(b.cacheHitPct);
    if (va !== vb) return va ? -1 : 1;
    if (va && vb && Math.abs(a.cacheHitPct - b.cacheHitPct) > 1e-6)
      return a.cacheHitPct - b.cacheHitPct;
    return b.timestampMs - a.timestampMs;
  }
  const tDiff = b.timestampMs - a.timestampMs;
  return tDiff !== 0 ? tDiff : b.callId.localeCompare(a.callId);
}

function buildLedgerMatchedItem(call, callKey, metrics, dedupKey) {
  const rawTps = Number(call.tps);
  const durSec =
    metrics.durationMs !== null && metrics.durationMs > 0 ? metrics.durationMs / 1000 : null;
  const tps =
    Number.isFinite(rawTps) && rawTps > 0
      ? rawTps
      : metrics.tokens.outputTokens > 0 && durSec !== null && durSec >= 0.25
        ? metrics.tokens.outputTokens / durSec
        : null;

  return {
    record: call.callId ? call : { ...call, callId: String(callKey || dedupKey) },
    callKey: String(callKey || ''),
    timestampMs: metrics.timestampMs,
    totalTokens: metrics.tokens.totalTokens,
    totalInput: metrics.tokens.totalInput,
    cacheRead: metrics.tokens.cacheRead,
    costUsd: metrics.costUsd ?? 0,
    rawCostUsd: metrics.costUsd,
    cacheSavedUsd: metrics.cacheSavedUsd || 0,
    durationMs: metrics.durationMs ?? 0,
    tps,
    cacheHitPct: metrics.cacheHitPct,
    isInFlight: metrics.status.isStreaming,
    callId: metrics.callId || String(callKey || dedupKey)
  };
}

function buildLedgerWindowWhereParts(sqliteQuery) {
  const scopeKey = sqliteQuery.accountScopeKey ? String(sqliteQuery.accountScopeKey).trim() : '';
  const sourceFilter =
    typeof sqliteQuery.source === 'string' ? sqliteQuery.source.trim().toLowerCase() : 'all';
  const rawModels = Array.isArray(sqliteQuery.models) ? sqliteQuery.models : [];
  const modelFilterList = Array.from(
    new Set(
      rawModels.map((m) => String(m || '').trim()).filter((m) => m && m.toLowerCase() !== 'all')
    )
  );
  const parsedStartMs = normalizeStoragePosMs(sqliteQuery.startMs);
  const parsedEndMs = normalizeStoragePosMs(sqliteQuery.endMs);
  const hasStart = parsedStartMs !== null;
  const hasEnd = parsedEndMs !== null;
  const startMs = hasStart ? Math.floor(parsedStartMs) : 0;
  const endMs = hasEnd ? Math.ceil(parsedEndMs) : Number.MAX_SAFE_INTEGER;

  const baseConds = [];
  const baseParams = [];

  const scopeLower = scopeKey ? scopeKey.toLowerCase() : '';
  const isAsciiScopeKey = scopeKey ? isAsciiOnlyString(scopeKey) : true;
  if (scopeLower) {
    if (isAsciiScopeKey) {
      baseConds.push('LOWER(account_scope_key) = ?');
      baseParams.push(scopeLower);
    } else {
      baseConds.push("account_scope_key IS NOT NULL AND account_scope_key != ''");
    }
  }

  if (sourceFilter === 'cli') {
    baseConds.push('source = ?');
    baseParams.push('cli');
  } else if (sourceFilter === 'desktop' || sourceFilter === 'ide') {
    baseConds.push("(source != 'cli' OR source IS NULL)");
  }

  if (modelFilterList.length > 0) {
    const modelLowers = Array.from(
      new Set(modelFilterList.map((m) => m.toLowerCase()).filter(Boolean))
    );
    if (modelLowers.length > 0) {
      const perModelConds = modelLowers.map(
        () =>
          "(INSTR(LOWER(COALESCE(model_exact_id, '')), ?) > 0 OR INSTR(LOWER(COALESCE(payload, '')), ?) > 0)"
      );
      baseConds.push(
        `(${perModelConds.join(' OR ')} OR model_exact_id IS NULL OR model_exact_id = '' OR model_exact_id LIKE 'MODEL_PLACEHOLDER_%')`
      );
      for (const ml of modelLowers) {
        baseParams.push(ml, ml);
      }
    }
  }

  if (hasStart || hasEnd) {
    if (startMs > 0) {
      baseConds.push(
        '((timestamp >= ? AND timestamp <= ?) OR timestamp <= 0 OR timestamp IS NULL)'
      );
      baseParams.push(startMs, endMs);
    } else {
      baseConds.push('(timestamp <= ? OR timestamp IS NULL)');
      baseParams.push(endMs);
    }
  }

  return {
    scopeLower,
    sourceFilter,
    hasStart,
    hasEnd,
    startMs,
    endMs,
    baseConds,
    baseParams
  };
}

function isEligibleForIndexedTimePagination(safeQuery) {
  if (safeQuery.sortBy !== 'time_desc' && safeQuery.sortBy !== 'time_asc') return false;
  if (safeQuery.annotationFilter && safeQuery.annotationFilter !== 'all') return false;
  if (safeQuery.query) return false;
  if (Array.isArray(safeQuery.models) && safeQuery.models.length > 0) return false;
  if (safeQuery.status && safeQuery.status !== 'all') return false;
  if (safeQuery.minCostUsd !== null || safeQuery.maxCostUsd !== null) return false;
  if (safeQuery.minDurationMs !== null || safeQuery.maxDurationMs !== null) return false;
  if (safeQuery.minTokens !== null || safeQuery.maxTokens !== null) return false;
  if (safeQuery.maxCacheHitPct !== null) return false;
  const scopeNorm = String(safeQuery.accountScopeKey || 'all')
    .trim()
    .toLowerCase();
  if (scopeNorm === 'unattributed') return false;
  return true;
}

function buildLedgerPageCacheKey(
  safeQuery,
  sqliteQuery,
  hotPathKey,
  coldPathKey,
  hotRev,
  coldRev,
  options,
  windowModelsOnly,
  calcFn,
  pricingVersion
) {
  const calcId = getLedgerPageCallbackId(calcFn || options.calculateCost);
  const titleId = getLedgerPageCallbackId(options.getSessionTitle);
  const parts = [
    hotPathKey,
    coldPathKey,
    hotRev,
    coldRev,
    sqliteQuery.includeHot ? '1' : '0',
    sqliteQuery.includeColdArchive ? '1' : '0',
    String(safeQuery.accountScopeKey || 'all').toLowerCase(),
    safeQuery.source || 'all',
    safeQuery.startMs ?? '',
    safeQuery.endMs ?? '',
    (safeQuery.models || []).join('\x1e')
  ];
  if (!windowModelsOnly) {
    parts.push(
      safeQuery.status || 'all',
      safeQuery.annotationFilter || 'all',
      safeQuery.query || '',
      safeQuery.minCostUsd ?? '',
      safeQuery.maxCostUsd ?? '',
      safeQuery.minDurationMs ?? '',
      safeQuery.maxDurationMs ?? '',
      safeQuery.minTokens ?? '',
      safeQuery.maxTokens ?? '',
      safeQuery.maxCacheHitPct ?? '',
      calcId,
      pricingVersion ?? 0,
      titleId
    );
  }
  return parts.join('\x1f');
}

function fetchCallsByKeysFromDb(db, keys) {
  const out = [];
  if (!db || !Array.isArray(keys) || keys.length === 0) return out;
  const CHUNK = 400;
  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT call_key, payload FROM calls WHERE call_key IN (${placeholders})`)
      .all(...chunk);
    for (let r = 0; r < rows.length; r++) out.push(rows[r]);
  }
  return out;
}

function createIndexedLedgerCursor(
  db,
  tier,
  scopeLower,
  sourceFilter,
  rangeBounds,
  isAsc,
  initialBatchSize,
  includeNullPhase
) {
  const baseConds = [];
  const baseParams = [];
  if (scopeLower) {
    if (isAsciiOnlyString(scopeLower)) {
      baseConds.push('LOWER(account_scope_key) = ?');
      baseParams.push(scopeLower);
    } else {
      baseConds.push("account_scope_key IS NOT NULL AND account_scope_key != ''");
    }
  }
  if (sourceFilter === 'cli') {
    baseConds.push('source = ?');
    baseParams.push('cli');
  } else if (sourceFilter === 'desktop' || sourceFilter === 'ide') {
    baseConds.push("(source != 'cli' OR source IS NULL)");
  }

  const hasRange = Boolean(rangeBounds.hasStart || rangeBounds.hasEnd);
  const nonNullConds = [...baseConds];
  const nonNullParams = [...baseParams];
  if (hasRange) {
    const effStart = rangeBounds.hasStart ? Math.max(1, rangeBounds.startMs) : 1;
    nonNullConds.push('timestamp >= ?', 'timestamp <= ?');
    nonNullParams.push(effStart, rangeBounds.endMs);
  } else {
    nonNullConds.push('timestamp IS NOT NULL');
  }

  const orderDir = isAsc ? 'ASC' : 'DESC';
  const cmpOp = isAsc ? '>' : '<';
  const nonNullFirstSql = `SELECT rowid AS _rowid, call_key, timestamp, payload FROM calls WHERE ${nonNullConds.join(' AND ')} ORDER BY timestamp ${orderDir}, rowid ${orderDir} LIMIT ?`;
  const nonNullNextSql = `SELECT rowid AS _rowid, call_key, timestamp, payload FROM calls WHERE ${[...nonNullConds, `(timestamp, rowid) ${cmpOp} (?, ?)`].join(' AND ')} ORDER BY timestamp ${orderDir}, rowid ${orderDir} LIMIT ?`;

  const nullConds = [...baseConds, 'timestamp IS NULL'];
  const nullFirstSql = `SELECT rowid AS _rowid, call_key, timestamp, payload FROM calls WHERE ${nullConds.join(' AND ')} ORDER BY rowid ${orderDir} LIMIT ?`;
  const nullNextSql = `SELECT rowid AS _rowid, call_key, timestamp, payload FROM calls WHERE ${[...nullConds, `rowid ${cmpOp} ?`].join(' AND ')} ORDER BY rowid ${orderDir} LIMIT ?`;

  const phases =
    !hasRange && includeNullPhase
      ? isAsc
        ? ['null', 'non_null']
        : ['non_null', 'null']
      : ['non_null'];

  const cursor = {
    tier,
    db,
    buffer: [],
    index: 0,
    exhausted: false,
    phaseIdx: 0,
    phaseExhausted: false,
    lastTs: null,
    lastRowId: null,
    batchSize: initialBatchSize,
    hotShadowSet: null,
    refill(requestedSize) {
      while (!this.exhausted) {
        if (this.phaseExhausted) {
          this.phaseIdx += 1;
          this.phaseExhausted = false;
          this.lastTs = null;
          this.lastRowId = null;
          if (this.phaseIdx >= phases.length) {
            this.exhausted = true;
            this.buffer = [];
            this.index = 0;
            this.hotShadowSet = null;
            return;
          }
        }
        const phase = phases[this.phaseIdx];
        const limit = Math.max(32, requestedSize || this.batchSize);
        let rows;
        if (phase === 'null') {
          rows =
            this.lastRowId === null
              ? this.db.prepare(nullFirstSql).all(...baseParams, limit)
              : this.db.prepare(nullNextSql).all(...baseParams, this.lastRowId, limit);
        } else {
          rows =
            this.lastRowId === null
              ? this.db.prepare(nonNullFirstSql).all(...nonNullParams, limit)
              : this.db
                  .prepare(nonNullNextSql)
                  .all(...nonNullParams, this.lastTs, this.lastRowId, limit);
        }
        this.batchSize = Math.min(512, Math.max(64, this.batchSize * 2));
        if (rows.length < limit) {
          this.phaseExhausted = true;
          if (this.phaseIdx + 1 >= phases.length) {
            this.exhausted = true;
          }
        }
        if (rows.length > 0) {
          const last = rows[rows.length - 1];
          this.lastTs = last.timestamp;
          this.lastRowId = last._rowid;
          this.buffer = rows;
          this.index = 0;
          this.hotShadowSet = null;
          return;
        }
      }
      this.buffer = [];
      this.index = 0;
      this.hotShadowSet = null;
    },
    peek() {
      if (this.index >= this.buffer.length) {
        if (this.exhausted && !this.phaseExhausted) return null;
        this.refill(this.batchSize);
      }
      return this.index < this.buffer.length ? this.buffer[this.index] : null;
    },
    pop() {
      const row = this.peek();
      if (!row) return null;
      this.index += 1;
      return row;
    }
  };
  return cursor;
}

function queryIndexedTimeOrderedPageSync(
  hotHandle,
  coldHandle,
  safeQuery,
  sqliteQuery,
  normalizedFilter,
  cachedSummary,
  options,
  resolveCost,
  extractLedgerRecordMetrics,
  matchesLedgerFilter,
  buildActiveFilterMetadata
) {
  const isAsc = safeQuery.sortBy === 'time_asc';
  const targetCount = safeQuery.offset + safeQuery.limit;
  let scanned = 0;

  if (safeQuery.offset >= cachedSummary.totalCount) {
    return {
      ok: true,
      sqliteOk: true,
      scanned: 0,
      totalCount: cachedSummary.totalCount,
      offset: safeQuery.offset,
      limit: safeQuery.limit,
      hasMore: false,
      records: [],
      availableModels: cachedSummary.availableModels.slice(),
      filters: buildActiveFilterMetadata(safeQuery),
      summary: { ...cachedSummary.summary }
    };
  }

  const seenCallIds = new Set();
  const seenHotKeys = new Set();
  const pinnedInFlight = [];

  const evalRow = (callKey, payloadStr, tier) => {
    if (
      !callKey ||
      callKey === '__proto__' ||
      callKey === 'constructor' ||
      callKey === 'prototype'
    ) {
      return null;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(payloadStr);
    } catch {}
    if (!parsed || typeof parsed !== 'object') return null;
    scanned += 1;
    const metrics = extractLedgerRecordMetrics(parsed, {
      resolveCost,
      getSessionTitle: options.getSessionTitle,
      callKey
    });
    const dedupKey = String(
      parsed.callId ||
        callKey ||
        `${metrics.source}:${metrics.cascadeId}:${parsed.stepIndex ?? ''}:${metrics.timestampMs}`
    );
    if (seenCallIds.has(dedupKey)) return null;
    if (
      !matchesLedgerFilter(parsed, normalizedFilter, {
        metrics,
        requirePositiveTokensOrError: true
      })
    ) {
      return null;
    }
    seenCallIds.add(dedupKey);
    if (tier === 'hot') seenHotKeys.add(callKey);
    return buildLedgerMatchedItem(parsed, callKey, metrics, dedupKey);
  };

  // Step 1: Fetch pinned in-flight rows first (exact parity with in-flight pinning)
  if (hotHandle && cachedSummary.inFlightHotKeys.length > 0) {
    const rows = fetchCallsByKeysFromDb(hotHandle.db, cachedSummary.inFlightHotKeys);
    for (let i = 0; i < rows.length; i++) {
      const item = evalRow(rows[i].call_key, rows[i].payload, 'hot');
      if (item && item.isInFlight) pinnedInFlight.push(item);
    }
  }
  if (coldHandle && cachedSummary.inFlightColdKeys.length > 0) {
    const coldKeys = cachedSummary.inFlightColdKeys.filter((k) => !seenHotKeys.has(k));
    if (coldKeys.length > 0) {
      const rows = fetchCallsByKeysFromDb(coldHandle.db, coldKeys);
      for (let i = 0; i < rows.length; i++) {
        const item = evalRow(rows[i].call_key, rows[i].payload, 'cold');
        if (item && item.isInFlight) pinnedInFlight.push(item);
      }
    }
  }
  if (pinnedInFlight.length > 1) {
    pinnedInFlight.sort((a, b) => compareLedgerMatchedItems(a, b, safeQuery.sortBy));
  }

  if (targetCount <= pinnedInFlight.length) {
    const pageSlice = pinnedInFlight
      .slice(safeQuery.offset, targetCount)
      .map(formatLedgerPageRecord);
    return {
      ok: true,
      sqliteOk: true,
      scanned,
      totalCount: cachedSummary.totalCount,
      offset: safeQuery.offset,
      limit: safeQuery.limit,
      hasMore: safeQuery.offset + pageSlice.length < cachedSummary.totalCount,
      records: pageSlice,
      availableModels: cachedSummary.availableModels.slice(),
      filters: buildActiveFilterMetadata(safeQuery),
      summary: { ...cachedSummary.summary }
    };
  }

  // Step 2: Indexed hot-and-cold k-way merge cursor
  const remainingNeeded = targetCount - pinnedInFlight.length;
  const scopeKey = sqliteQuery.accountScopeKey ? String(sqliteQuery.accountScopeKey).trim() : '';
  const scopeLower = scopeKey ? scopeKey.toLowerCase() : '';
  const sourceFilter =
    typeof sqliteQuery.source === 'string' ? sqliteQuery.source.trim().toLowerCase() : 'all';
  const parsedStartMs = normalizeStoragePosMs(sqliteQuery.startMs);
  const parsedEndMs = normalizeStoragePosMs(sqliteQuery.endMs);
  const rangeBounds = {
    hasStart: parsedStartMs !== null,
    hasEnd: parsedEndMs !== null,
    startMs: parsedStartMs !== null ? Math.floor(parsedStartMs) : 0,
    endMs: parsedEndMs !== null ? Math.ceil(parsedEndMs) : Number.MAX_SAFE_INTEGER
  };
  const includeNullPhase = Boolean(cachedSummary.hasNullTimestamps);

  const cursors = [];
  const addCursorsForHandle = (handle, tier, initialSize) => {
    if (!handle || !handle.db) return;
    cursors.push(
      createIndexedLedgerCursor(
        handle.db,
        tier,
        scopeLower,
        sourceFilter,
        rangeBounds,
        isAsc,
        initialSize,
        includeNullPhase
      )
    );
  };

  const hotBatch = Math.min(512, Math.max(64, remainingNeeded + 16));
  const coldBatch = Math.min(64, Math.max(32, remainingNeeded + 16));
  addCursorsForHandle(hotHandle, 'hot', hotBatch);
  addCursorsForHandle(coldHandle, 'cold', coldBatch);

  const ensureColdShadowChecked = (cursor) => {
    if (cursor.hotShadowSet !== null) return;
    cursor.hotShadowSet = new Set();
    if (!hotHandle || !hotHandle.db || cursor.buffer.length === 0) return;
    const keysToCheck = [];
    for (let i = cursor.index; i < cursor.buffer.length; i++) {
      const k = cursor.buffer[i].call_key;
      if (k && !seenHotKeys.has(k)) keysToCheck.push(k);
    }
    if (keysToCheck.length === 0) return;
    const CHUNK = 400;
    for (let i = 0; i < keysToCheck.length; i += CHUNK) {
      const chunk = keysToCheck.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const found = hotHandle.db
        .prepare(`SELECT call_key FROM calls WHERE call_key IN (${placeholders})`)
        .all(...chunk);
      for (let j = 0; j < found.length; j++) {
        cursor.hotShadowSet.add(found[j].call_key);
      }
    }
  };

  const completedMatched = [];
  let boundaryTs = null;

  while (true) {
    let bestCursor = null;
    let bestRow = null;
    for (let i = 0; i < cursors.length; i++) {
      const cur = cursors[i];
      const row = cur.peek();
      if (!row) continue;
      if (!bestRow) {
        bestRow = row;
        bestCursor = cur;
        continue;
      }
      const rTs = Number(row.timestamp) || 0;
      const bTs = Number(bestRow.timestamp) || 0;
      const better = isAsc
        ? rTs < bTs || (rTs === bTs && cur.tier === 'hot' && bestCursor.tier !== 'hot')
        : rTs > bTs || (rTs === bTs && cur.tier === 'hot' && bestCursor.tier !== 'hot');
      if (better) {
        bestRow = row;
        bestCursor = cur;
      }
    }
    if (!bestRow || !bestCursor) break;

    const nextTs = Number(bestRow.timestamp) || 0;
    if (boundaryTs !== null) {
      const pastBoundary = isAsc ? nextTs > boundaryTs : nextTs < boundaryTs;
      if (pastBoundary) break;
    }

    bestCursor.pop();

    if (bestCursor.tier === 'cold') {
      if (seenHotKeys.has(bestRow.call_key)) continue;
      if (hotHandle) {
        ensureColdShadowChecked(bestCursor);
        if (bestCursor.hotShadowSet.has(bestRow.call_key)) continue;
      }
    } else if (bestRow.call_key) {
      seenHotKeys.add(bestRow.call_key);
    }

    const item = evalRow(bestRow.call_key, bestRow.payload, bestCursor.tier);
    if (!item || item.isInFlight) continue;

    completedMatched.push(item);
    if (boundaryTs === null && completedMatched.length >= remainingNeeded) {
      boundaryTs = item.timestampMs;
    }
  }

  completedMatched.sort((a, b) => compareLedgerMatchedItems(a, b, safeQuery.sortBy));
  const combined =
    pinnedInFlight.length > 0 ? [...pinnedInFlight, ...completedMatched] : completedMatched;
  const pageSlice = combined.slice(safeQuery.offset, targetCount).map(formatLedgerPageRecord);

  return {
    ok: true,
    sqliteOk: true,
    scanned,
    totalCount: cachedSummary.totalCount,
    offset: safeQuery.offset,
    limit: safeQuery.limit,
    hasMore: safeQuery.offset + pageSlice.length < cachedSummary.totalCount,
    records: pageSlice,
    availableModels: cachedSummary.availableModels.slice(),
    filters: buildActiveFilterMetadata(safeQuery),
    summary: { ...cachedSummary.summary }
  };
}

function queryAnnotationFirstPageSync(
  ledgerJsonPath,
  hotHandle,
  coldHandle,
  hotPathKey,
  coldPathKey,
  safeQuery,
  sqliteQuery,
  normalizedFilter,
  options,
  calcFn,
  pricingVersion,
  resolveCost,
  extractLedgerRecordMetrics,
  matchesLedgerFilter,
  resolvePrimaryModelId,
  buildActiveFilterMetadata
) {
  const { loadAnnotationFilterCandidatesSync, makeCascadeStepKey } = require('./meter-annotations');
  const candidateRes = loadAnnotationFilterCandidatesSync(
    ledgerJsonPath,
    safeQuery.annotationFilter,
    options
  );
  const annotationsIndex = candidateRes.annotationsIndex || {
    byCallKey: {},
    byCascadeStep: {},
    byUnboundCascadeStep: {}
  };
  const callKeys = candidateRes.callKeys || [];
  const unboundSteps = candidateRes.unboundSteps || [];
  const allSteps = candidateRes.allSteps || [];

  const hotRev = hotHandle ? hotHandle.revision : 'none';
  const coldRev = coldHandle ? coldHandle.revision : 'none';
  const modelsCacheKey = buildLedgerPageCacheKey(
    safeQuery,
    sqliteQuery,
    hotPathKey,
    coldPathKey,
    hotRev,
    coldRev,
    options,
    true,
    calcFn,
    pricingVersion
  );
  const cachedModelsEntry = getLedgerLruCacheEntry(ledgerPageModelsCache, modelsCacheKey);
  const needModels = !cachedModelsEntry;

  const modelSet = new Set(cachedModelsEntry ? cachedModelsEntry.availableModels : []);
  const matched = [];
  const seenCallIds = new Set();
  const seenHotKeys = new Set();
  const foundCallKeys = new Set();
  const foundPayloadCallIds = new Set();
  const coldModelSamples = [];
  let scanned = 0;

  const resolveSummary = (item) => {
    const ck = String(item.callKey || '').trim();
    const cid = String(item.record?.callId || '').trim();
    if (ck && annotationsIndex.byCallKey[ck]) return annotationsIndex.byCallKey[ck];
    if (cid && annotationsIndex.byCallKey[cid]) return annotationsIndex.byCallKey[cid];
    const stepKey = makeCascadeStepKey(
      item.record?.cascadeId || item.record?.sessionId || '',
      item.record?.stepIndex
    );
    if (!stepKey) return null;
    if (ck || cid) {
      return annotationsIndex.byUnboundCascadeStep?.[stepKey] || null;
    }
    return annotationsIndex.byCascadeStep?.[stepKey] || null;
  };
  const af = safeQuery.annotationFilter;
  const matchesAnnotation = (item) => {
    const annSummary = resolveSummary(item);
    if (af === 'annotated') return Boolean(annSummary && annSummary.count > 0);
    if (af === 'positive') return annSummary?.sentiment === 'positive';
    if (af === 'negative') return annSummary?.sentiment === 'negative';
    return true;
  };

  const windowParts = buildLedgerWindowWhereParts(sqliteQuery);
  const windowAnd =
    windowParts.baseConds.length > 0 ? ` AND ${windowParts.baseConds.join(' AND ')}` : '';
  const nonPlaceholderCond =
    "model_exact_id IS NOT NULL AND model_exact_id != '' AND model_exact_id NOT LIKE 'MODEL_PLACEHOLDER_%'";
  const placeholderCond =
    "(model_exact_id IS NULL OR model_exact_id = '' OR model_exact_id LIKE 'MODEL_PLACEHOLDER_%')";

  const buildModelSampleSql = () => {
    const concreteSql =
      `SELECT 1 AS _kind, c.call_key, c.model_exact_id, c.payload FROM ` +
      `(SELECT DISTINCT model_exact_id FROM calls WHERE ${nonPlaceholderCond}${windowAnd}) d ` +
      `JOIN calls c ON c.rowid = (SELECT rowid FROM calls WHERE model_exact_id = d.model_exact_id${windowAnd} LIMIT 1)`;
    const placeholderSql = `SELECT 2 AS _kind, call_key, model_exact_id, payload FROM calls WHERE ${placeholderCond}${windowAnd}`;
    return {
      sql: `${concreteSql} UNION ALL ${placeholderSql}`,
      params: [...windowParts.baseParams, ...windowParts.baseParams, ...windowParts.baseParams]
    };
  };

  const checkHotShadowedKeys = (keys) => {
    const shadowed = new Set();
    if (!hotHandle || !hotHandle.db || !Array.isArray(keys) || keys.length === 0) return shadowed;
    const CHUNK = 400;
    for (let i = 0; i < keys.length; i += CHUNK) {
      const chunk = keys.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const found = hotHandle.db
        .prepare(`SELECT call_key FROM calls WHERE call_key IN (${placeholders})`)
        .all(...chunk);
      for (let j = 0; j < found.length; j++) shadowed.add(found[j].call_key);
    }
    return shadowed;
  };

  const scanDivergentModelExactId = (db, tier, modelExactId) => {
    if (!db || !modelExactId) return;
    const rows = db
      .prepare(`SELECT call_key, payload FROM calls WHERE model_exact_id = ?${windowAnd}`)
      .all(modelExactId, ...windowParts.baseParams);
    let shadowedSet = null;
    if (tier === 'cold' && hotHandle && hotHandle.db && rows.length > 0) {
      shadowedSet = checkHotShadowedKeys(rows.map((r) => r.call_key).filter(Boolean));
    }
    for (let i = 0; i < rows.length; i++) {
      if (shadowedSet && shadowedSet.has(rows[i].call_key)) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(rows[i].payload);
      } catch {}
      if (!parsed || typeof parsed !== 'object') continue;
      const pm = resolvePrimaryModelId(parsed);
      if (pm) modelSet.add(pm);
    }
  };

  const emittedHotKeys = new Set();
  const emittedColdKeys = new Set();

  const processCandidateRow = (row, tier) => {
    const k = row && row.call_key;
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') return;
    foundCallKeys.add(k);
    const emittedKeys = tier === 'hot' ? emittedHotKeys : emittedColdKeys;
    if (emittedKeys.has(k)) return;
    emittedKeys.add(k);
    if (tier === 'hot') seenHotKeys.add(k);
    else if (seenHotKeys.has(k)) return;

    let parsed = null;
    try {
      parsed = JSON.parse(row.payload);
    } catch {}
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed.callId) foundPayloadCallIds.add(String(parsed.callId).trim());
    scanned += 1;
    const metrics = extractLedgerRecordMetrics(parsed, {
      resolveCost,
      getSessionTitle: options.getSessionTitle,
      callKey: k
    });
    const dedupKey = String(
      parsed.callId ||
        k ||
        `${metrics.source}:${metrics.cascadeId}:${parsed.stepIndex ?? ''}:${metrics.timestampMs}`
    );
    if (seenCallIds.has(dedupKey)) return;
    if (metrics.primaryModel) modelSet.add(metrics.primaryModel);
    if (
      !matchesLedgerFilter(parsed, normalizedFilter, {
        metrics,
        requirePositiveTokensOrError: true
      })
    ) {
      return;
    }
    const item = buildLedgerMatchedItem(parsed, k, metrics, dedupKey);
    if (!matchesAnnotation(item)) return;
    seenCallIds.add(dedupKey);
    matched.push(item);
  };

  const fetchFromHandle = (handle, tier) => {
    if (!handle || !handle.db) return;
    const db = handle.db;
    const divergentHotModelExactIds = new Set();

    const processHotModelSampleRow = (row) => {
      if (!row || !row.payload) return;
      let parsed = null;
      try {
        parsed = JSON.parse(row.payload);
      } catch {}
      if (!parsed || typeof parsed !== 'object') return;
      const pm = resolvePrimaryModelId(parsed);
      if (pm) modelSet.add(pm);
      if (
        row._kind === 1 &&
        row.model_exact_id &&
        typeof parsed.modelKey === 'string' &&
        parsed.modelKey.trim() &&
        parsed.modelKey.trim() !== row.model_exact_id
      ) {
        divergentHotModelExactIds.add(row.model_exact_id);
      }
    };

    const subqueries = [];
    const KEY_CHUNK = 400;
    const STEP_CHUNK = 200;

    for (let i = 0; i < callKeys.length; i += KEY_CHUNK) {
      const chunk = callKeys.slice(i, i + KEY_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      subqueries.push({
        sql: `SELECT 0 AS _kind, call_key, model_exact_id, payload FROM calls WHERE call_key IN (${placeholders})`,
        params: chunk
      });
    }
    for (let i = 0; i < unboundSteps.length; i += STEP_CHUNK) {
      const chunk = unboundSteps.slice(i, i + STEP_CHUNK);
      const clauses = [];
      const params = [];
      for (let j = 0; j < chunk.length; j++) {
        clauses.push('(cascade_id_lower = ? AND step_index = ?)');
        params.push(chunk[j].cascadeIdLower, chunk[j].stepIndex);
      }
      subqueries.push({
        sql: `SELECT 0 AS _kind, call_key, model_exact_id, payload FROM calls WHERE ${clauses.join(' OR ')}`,
        params
      });
    }

    if (needModels) {
      const modelSub = buildModelSampleSql();
      if (subqueries.length === 0) {
        subqueries.push(modelSub);
      } else {
        subqueries[0] = {
          sql: `${subqueries[0].sql} UNION ALL ${modelSub.sql}`,
          params: [...subqueries[0].params, ...modelSub.params]
        };
      }
    }

    for (let i = 0; i < subqueries.length; i++) {
      const sq = subqueries[i];
      const rows =
        sq.params.length > 0 ? db.prepare(sq.sql).all(...sq.params) : db.prepare(sq.sql).all();
      for (let r = 0; r < rows.length; r++) {
        if (rows[r]._kind === 1 || rows[r]._kind === 2) {
          if (tier === 'hot') processHotModelSampleRow(rows[r]);
          else coldModelSamples.push(rows[r]);
        } else {
          processCandidateRow(rows[r], tier);
        }
      }
    }

    for (const modelExactId of divergentHotModelExactIds) {
      scanDivergentModelExactId(db, 'hot', modelExactId);
    }
  };

  fetchFromHandle(hotHandle, 'hot');
  fetchFromHandle(coldHandle, 'cold');

  // Fallback for annotations keyed by payload.callId when SQLite call_key !== payload.callId
  const unmatchedCallKeys = callKeys.filter(
    (k) => !foundCallKeys.has(k) && !foundPayloadCallIds.has(k)
  );
  if (unmatchedCallKeys.length > 0) {
    const unboundStepKeySet = new Set(
      unboundSteps.map((s) => `${s.cascadeIdLower}#${s.stepIndex}`)
    );
    const extraSteps = allSteps.filter(
      (s) => !unboundStepKeySet.has(`${s.cascadeIdLower}#${s.stepIndex}`)
    );
    const runFallbackCandidateQueries = (handle, tier) => {
      if (!handle || !handle.db) return;
      const db = handle.db;
      const KEY_CHUNK = 400;
      const STEP_CHUNK = 200;
      for (let i = 0; i < unmatchedCallKeys.length; i += KEY_CHUNK) {
        const chunk = unmatchedCallKeys.slice(i, i + KEY_CHUNK);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = db
          .prepare(`SELECT call_key, payload FROM calls WHERE response_id IN (${placeholders})`)
          .all(...chunk);
        for (let r = 0; r < rows.length; r++) processCandidateRow(rows[r], tier);
      }
      for (let i = 0; i < extraSteps.length; i += STEP_CHUNK) {
        const chunk = extraSteps.slice(i, i + STEP_CHUNK);
        const clauses = [];
        const params = [];
        for (let j = 0; j < chunk.length; j++) {
          clauses.push('(cascade_id_lower = ? AND step_index = ?)');
          params.push(chunk[j].cascadeIdLower, chunk[j].stepIndex);
        }
        const rows = db
          .prepare(`SELECT call_key, payload FROM calls WHERE ${clauses.join(' OR ')}`)
          .all(...params);
        for (let r = 0; r < rows.length; r++) processCandidateRow(rows[r], tier);
      }
    };
    runFallbackCandidateQueries(hotHandle, 'hot');
    runFallbackCandidateQueries(coldHandle, 'cold');

    const stillUnmatched = unmatchedCallKeys.filter(
      (k) => !foundCallKeys.has(k) && !foundPayloadCallIds.has(k)
    );
    if (stillUnmatched.length > 0) {
      const runPayloadCallIdFallback = (handle, tier) => {
        if (!handle || !handle.db) return;
        const db = handle.db;
        const PAYLOAD_CHUNK = 50;
        for (let i = 0; i < stillUnmatched.length; i += PAYLOAD_CHUNK) {
          const chunk = stillUnmatched.slice(i, i + PAYLOAD_CHUNK);
          const clauses = chunk.map(() => 'INSTR(payload, ?) > 0').join(' OR ');
          const rows = db
            .prepare(`SELECT call_key, payload FROM calls WHERE ${clauses}`)
            .all(...chunk);
          for (let r = 0; r < rows.length; r++) processCandidateRow(rows[r], tier);
        }
      };
      runPayloadCallIdFallback(hotHandle, 'hot');
      runPayloadCallIdFallback(coldHandle, 'cold');
    }
  }

  // Process cold model samples while excluding rows shadowed by hot DB
  if (needModels && coldModelSamples.length > 0) {
    const coldSampleKeys = coldModelSamples.map((r) => r.call_key).filter(Boolean);
    const shadowedKeys =
      hotHandle && hotHandle.db ? checkHotShadowedKeys(coldSampleKeys) : new Set();
    const shadowedConcreteModelExactIds = new Set();
    const divergentColdModelExactIds = new Set();

    for (let i = 0; i < coldModelSamples.length; i++) {
      const row = coldModelSamples[i];
      if (row.call_key && shadowedKeys.has(row.call_key)) {
        if (row._kind === 1 && row.model_exact_id) {
          shadowedConcreteModelExactIds.add(row.model_exact_id);
        }
        continue;
      }
      if (!row.payload) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(row.payload);
      } catch {}
      if (!parsed || typeof parsed !== 'object') continue;
      const pm = resolvePrimaryModelId(parsed);
      if (pm) modelSet.add(pm);
      if (
        row._kind === 1 &&
        row.model_exact_id &&
        typeof parsed.modelKey === 'string' &&
        parsed.modelKey.trim() &&
        parsed.modelKey.trim() !== row.model_exact_id
      ) {
        divergentColdModelExactIds.add(row.model_exact_id);
      }
    }

    if (coldHandle && coldHandle.db) {
      for (const modelExactId of shadowedConcreteModelExactIds) {
        const rows = coldHandle.db
          .prepare(`SELECT call_key, payload FROM calls WHERE model_exact_id = ?${windowAnd}`)
          .all(modelExactId, ...windowParts.baseParams);
        if (rows.length === 0) continue;
        const batchShadowed = checkHotShadowedKeys(rows.map((r) => r.call_key).filter(Boolean));
        for (let i = 0; i < rows.length; i++) {
          if (batchShadowed.has(rows[i].call_key)) continue;
          let parsed = null;
          try {
            parsed = JSON.parse(rows[i].payload);
          } catch {}
          if (!parsed || typeof parsed !== 'object') continue;
          const pm = resolvePrimaryModelId(parsed);
          if (pm) modelSet.add(pm);
          if (
            typeof parsed.modelKey === 'string' &&
            parsed.modelKey.trim() &&
            parsed.modelKey.trim() !== modelExactId
          ) {
            divergentColdModelExactIds.add(modelExactId);
          } else {
            break;
          }
        }
      }
      for (const modelExactId of divergentColdModelExactIds) {
        scanDivergentModelExactId(coldHandle.db, 'cold', modelExactId);
      }
    }
  }

  const availableModels = Array.from(modelSet).sort((a, b) => a.localeCompare(b));
  if (
    needModels &&
    isLedgerHandleRevisionStableSync(hotHandle) &&
    isLedgerHandleRevisionStableSync(coldHandle)
  ) {
    setLedgerLruCacheEntry(ledgerPageModelsCache, modelsCacheKey, {
      hotPathKey,
      coldPathKey,
      availableModels
    });
  }

  let totalTokens = 0;
  let totalInputAll = 0;
  let totalCacheReadAll = 0;
  let totalCostUsd = 0;
  let totalCacheSavedUsd = 0;
  for (let i = 0; i < matched.length; i++) {
    const item = matched[i];
    totalTokens += item.totalTokens;
    totalInputAll += item.totalInput;
    totalCacheReadAll += item.cacheRead;
    if (item.rawCostUsd !== null && Number.isFinite(item.rawCostUsd)) {
      totalCostUsd += item.rawCostUsd;
    }
    totalCacheSavedUsd += item.cacheSavedUsd || 0;
  }

  matched.sort((a, b) => compareLedgerMatchedItems(a, b, safeQuery.sortBy));

  const totalCount = matched.length;
  const pageSlice = matched
    .slice(safeQuery.offset, safeQuery.offset + safeQuery.limit)
    .map(formatLedgerPageRecord);
  const avgCacheHitPct =
    totalInputAll > 0 ? Number(((totalCacheReadAll / totalInputAll) * 100).toFixed(1)) : null;

  return {
    ok: true,
    sqliteOk: true,
    scanned,
    totalCount,
    offset: safeQuery.offset,
    limit: safeQuery.limit,
    hasMore: safeQuery.offset + pageSlice.length < totalCount,
    records: pageSlice,
    availableModels,
    filters: buildActiveFilterMetadata(safeQuery),
    summary: {
      count: totalCount,
      totalTokens,
      totalInputAll,
      totalCacheReadAll,
      avgCacheHitPct,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      totalCacheSavedUsd: Number(totalCacheSavedUsd.toFixed(6))
    }
  };
}

function querySqliteLedgerPageSync(ledgerJsonPath, rawQuery = {}, options = {}) {
  const {
    pickLedgerQueryRequest,
    resolveLedgerRecordCost,
    extractLedgerRecordMetrics,
    matchesLedgerFilter,
    resolvePrimaryModelId,
    buildActiveFilterMetadata
  } = require('./meter-ledger-filter');

  const safeQuery = pickLedgerQueryRequest(rawQuery);
  const normalizedFilter = { ...safeQuery, __normalized: true };

  let calcFn = typeof options.calculateCost === 'function' ? options.calculateCost : null;
  let pricingVersion = 0;
  try {
    const meterCore = require('./meter-core');
    if (!calcFn && typeof meterCore.calculateRequestApiCost === 'function') {
      calcFn = meterCore.calculateRequestApiCost;
    }
    if (typeof meterCore.getPricingCatalogVersion === 'function') {
      pricingVersion = meterCore.getPricingCatalogVersion();
    }
  } catch {}

  const resolveCost = (rec, tokens) =>
    resolveLedgerRecordCost(rec, tokens, { calculateCost: calcFn });

  const sqliteQuery = {
    includeHot:
      options.includeHot !== undefined ? options.includeHot !== false : safeQuery.includeHot,
    includeColdArchive:
      options.includeColdArchive !== undefined
        ? options.includeColdArchive !== false
        : safeQuery.includeColdArchive,
    ...(options.DatabaseSync ? { DatabaseSync: options.DatabaseSync } : {})
  };
  const scopeNorm = String(safeQuery.accountScopeKey || 'all')
    .trim()
    .toLowerCase();
  if (scopeNorm && scopeNorm !== 'all' && scopeNorm !== 'unattributed') {
    sqliteQuery.accountScopeKey = safeQuery.accountScopeKey;
  }
  if (safeQuery.source !== 'all') sqliteQuery.source = safeQuery.source;
  if (safeQuery.startMs !== null) sqliteQuery.startMs = safeQuery.startMs;
  if (safeQuery.endMs !== null) sqliteQuery.endMs = safeQuery.endMs;
  if (safeQuery.models.length > 0) sqliteQuery.models = safeQuery.models;

  const DatabaseSync = resolveSqliteDatabaseSync(sqliteQuery);
  const hotPath = sqliteQuery.includeHot ? getPricingLedgerSqlitePath(ledgerJsonPath) : '';
  const coldPath = sqliteQuery.includeColdArchive
    ? getPricingLedgerColdArchivePath(ledgerJsonPath)
    : '';
  const hasHot = Boolean(DatabaseSync && hotPath && fs.existsSync(hotPath));
  const coldProbe =
    DatabaseSync && coldPath
      ? probeSqliteColdArchiveSync(coldPath)
      : { exists: false, readableFile: false, error: null };
  const hasCold = Boolean(coldProbe.exists);
  const hotPathKey = hasHot ? normalizeSqliteEpochKey(hotPath) : '';
  const coldPathKey = hasCold ? normalizeSqliteEpochKey(coldPath) : '';

  const isAnnotationFiltered = Boolean(
    safeQuery.annotationFilter && safeQuery.annotationFilter !== 'all'
  );
  const indexedEligible = isEligibleForIndexedTimePagination(safeQuery);
  const canUseDirectSqliteSnapshot =
    Boolean(DatabaseSync) && (hasHot || hasCold) && (!sqliteQuery.includeHot || hasHot);

  const matched = [];
  const seenCallIds = new Set();
  const modelSet = new Set();
  const inFlightHotKeys = [];
  const inFlightColdKeys = [];
  let hasTimestampMismatch = false;
  let hasNullTimestamps = false;

  const collect = (call, callKey, tier, rowTimestamp = undefined) => {
    if (!call || typeof call !== 'object') return;
    const metrics = extractLedgerRecordMetrics(call, {
      resolveCost,
      getSessionTitle: options.getSessionTitle,
      callKey
    });

    const dedupKey = String(
      call.callId ||
        callKey ||
        `${metrics.source}:${metrics.cascadeId}:${call.stepIndex ?? ''}:${metrics.timestampMs}`
    );
    if (seenCallIds.has(dedupKey)) return;

    if (metrics.primaryModel) modelSet.add(metrics.primaryModel);

    if (indexedEligible && !hasTimestampMismatch && rowTimestamp !== undefined) {
      if (rowTimestamp === null) {
        if (metrics.timestampMs !== 0) hasTimestampMismatch = true;
      } else {
        const colTsNum = Number(rowTimestamp);
        if (!Number.isFinite(colTsNum) || colTsNum < 0 || colTsNum !== metrics.timestampMs) {
          hasTimestampMismatch = true;
        }
      }
    }

    if (
      !matchesLedgerFilter(call, normalizedFilter, {
        metrics,
        requirePositiveTokensOrError: true
      })
    ) {
      return;
    }

    seenCallIds.add(dedupKey);
    if (indexedEligible && rowTimestamp === null) {
      hasNullTimestamps = true;
    }

    const item = buildLedgerMatchedItem(call, callKey, metrics, dedupKey);
    if (item.isInFlight && callKey) {
      if (tier === 'cold') inFlightColdKeys.push(String(callKey));
      else inFlightHotKeys.push(String(callKey));
    }
    matched.push(item);
  };

  let scanned = 0;
  let sqliteOk = false;

  if (canUseDirectSqliteSnapshot) {
    if (hasCold && !coldProbe.readableFile) {
      return buildLedgerPageErrorResponse(
        coldProbe.error || 'sqlite_cold_archive_read_failed',
        safeQuery,
        0,
        buildActiveFilterMetadata
      );
    }
    const busyTimeoutMs = resolveSqliteBusyTimeoutMs(options);
    let hotHandle = null;
    let coldHandle = null;
    try {
      if (hasHot) {
        hotHandle = openLedgerReadOnlyHandleSync(hotPath, DatabaseSync, busyTimeoutMs);
        if (!hotHandle.ok) {
          return buildLedgerPageErrorResponse(
            'sqlite_hot_stream_failed',
            safeQuery,
            0,
            buildActiveFilterMetadata
          );
        }
      }
      if (hasCold) {
        coldHandle = openLedgerReadOnlyHandleSync(coldPath, DatabaseSync, busyTimeoutMs);
        if (!coldHandle.ok) {
          return buildLedgerPageErrorResponse(
            coldHandle.error || 'sqlite_cold_archive_read_failed',
            safeQuery,
            0,
            buildActiveFilterMetadata
          );
        }
      }

      if (isAnnotationFiltered) {
        return queryAnnotationFirstPageSync(
          ledgerJsonPath,
          hotHandle,
          coldHandle,
          hotPathKey,
          coldPathKey,
          safeQuery,
          sqliteQuery,
          normalizedFilter,
          options,
          calcFn,
          pricingVersion,
          resolveCost,
          extractLedgerRecordMetrics,
          matchesLedgerFilter,
          resolvePrimaryModelId,
          buildActiveFilterMetadata
        );
      }

      const hotRevStr = hotHandle ? hotHandle.revision : 'none';
      const coldRevStr = coldHandle ? coldHandle.revision : 'none';

      if (indexedEligible) {
        const summaryCacheKey = buildLedgerPageCacheKey(
          safeQuery,
          sqliteQuery,
          hotPathKey,
          coldPathKey,
          hotRevStr,
          coldRevStr,
          options,
          false,
          calcFn,
          pricingVersion
        );
        const cachedEntry = getLedgerLruCacheEntry(ledgerPageSummaryCache, summaryCacheKey);
        if (cachedEntry && cachedEntry.value && !cachedEntry.value.hasTimestampMismatch) {
          return queryIndexedTimeOrderedPageSync(
            hotHandle,
            coldHandle,
            safeQuery,
            sqliteQuery,
            normalizedFilter,
            cachedEntry.value,
            options,
            resolveCost,
            extractLedgerRecordMetrics,
            matchesLedgerFilter,
            buildActiveFilterMetadata
          );
        }
      }

      // Single-snapshot full window scan using the already-open read transaction(s)
      const seenHotKeys = hotHandle && coldHandle ? new Set() : null;
      if (hotHandle) {
        const hotStreamRes = streamLedgerWindowFromOpenHandleSync(
          hotHandle,
          sqliteQuery,
          (parsed, k, rowTs) => {
            if (seenHotKeys) seenHotKeys.add(k);
            collect(parsed, k, 'hot', rowTs);
          }
        );
        scanned += hotStreamRes.scanned || 0;
        if (!hotStreamRes.ok) {
          return buildLedgerPageErrorResponse(
            'sqlite_hot_stream_failed',
            safeQuery,
            scanned,
            buildActiveFilterMetadata
          );
        }
      }
      if (coldHandle) {
        const coldStreamRes = streamLedgerWindowFromOpenHandleSync(
          coldHandle,
          sqliteQuery,
          (parsed, k, rowTs) => {
            if (seenHotKeys && seenHotKeys.has(k)) return;
            collect(parsed, k, 'cold', rowTs);
          }
        );
        scanned += coldStreamRes.scanned || 0;
        if (!coldStreamRes.ok) {
          return buildLedgerPageErrorResponse(
            coldStreamRes.error || 'sqlite_cold_archive_read_failed',
            safeQuery,
            scanned,
            buildActiveFilterMetadata
          );
        }
      }

      sqliteOk = true;

      let totalTokens = 0;
      let totalInputAll = 0;
      let totalCacheReadAll = 0;
      let totalCostUsd = 0;
      let totalCacheSavedUsd = 0;
      for (const item of matched) {
        totalTokens += item.totalTokens;
        totalInputAll += item.totalInput;
        totalCacheReadAll += item.cacheRead;
        if (item.rawCostUsd !== null && Number.isFinite(item.rawCostUsd)) {
          totalCostUsd += item.rawCostUsd;
        }
        totalCacheSavedUsd += item.cacheSavedUsd || 0;
      }

      matched.sort((a, b) => compareLedgerMatchedItems(a, b, safeQuery.sortBy));
      const totalCount = matched.length;
      const pageSlice = matched
        .slice(safeQuery.offset, safeQuery.offset + safeQuery.limit)
        .map(formatLedgerPageRecord);
      const avgCacheHitPct =
        totalInputAll > 0 ? Number(((totalCacheReadAll / totalInputAll) * 100).toFixed(1)) : null;
      const availableModels = Array.from(modelSet).sort((a, b) => a.localeCompare(b));
      const summary = {
        count: totalCount,
        totalTokens,
        totalInputAll,
        totalCacheReadAll,
        avgCacheHitPct,
        totalCostUsd: Number(totalCostUsd.toFixed(6)),
        totalCacheSavedUsd: Number(totalCacheSavedUsd.toFixed(6))
      };

      // Cache only if underlying DB file revisions remained unchanged during our snapshot scan
      if (
        isLedgerHandleRevisionStableSync(hotHandle) &&
        isLedgerHandleRevisionStableSync(coldHandle)
      ) {
        if (indexedEligible) {
          const summaryCacheKey = buildLedgerPageCacheKey(
            safeQuery,
            sqliteQuery,
            hotPathKey,
            coldPathKey,
            hotRevStr,
            coldRevStr,
            options,
            false,
            calcFn,
            pricingVersion
          );
          setLedgerLruCacheEntry(ledgerPageSummaryCache, summaryCacheKey, {
            hotPathKey,
            coldPathKey,
            value: {
              totalCount,
              availableModels,
              summary,
              inFlightHotKeys,
              inFlightColdKeys,
              hasTimestampMismatch,
              hasNullTimestamps
            }
          });
        }
        const modelsCacheKey = buildLedgerPageCacheKey(
          safeQuery,
          sqliteQuery,
          hotPathKey,
          coldPathKey,
          hotRevStr,
          coldRevStr,
          options,
          true,
          calcFn,
          pricingVersion
        );
        setLedgerLruCacheEntry(ledgerPageModelsCache, modelsCacheKey, {
          hotPathKey,
          coldPathKey,
          availableModels
        });
      }

      return {
        ok: true,
        sqliteOk,
        scanned,
        totalCount,
        offset: safeQuery.offset,
        limit: safeQuery.limit,
        hasMore: safeQuery.offset + pageSlice.length < totalCount,
        records: pageSlice,
        availableModels,
        filters: buildActiveFilterMetadata(safeQuery),
        summary
      };
    } finally {
      closeLedgerReadOnlyHandleSync(hotHandle);
      closeLedgerReadOnlyHandleSync(coldHandle);
    }
  }

  const streamRes = forEachSqliteLedgerCallsInWindowSync(ledgerJsonPath, sqliteQuery, collect);
  scanned = streamRes.scanned || 0;
  if (streamRes.coldArchiveFailed) {
    return buildLedgerPageErrorResponse(
      streamRes.coldError || 'sqlite_cold_archive_read_failed',
      safeQuery,
      scanned,
      buildActiveFilterMetadata
    );
  }
  if (sqliteQuery.includeHot && !streamRes.hotOk) {
    if (fs.existsSync(hotPath)) {
      return buildLedgerPageErrorResponse(
        'sqlite_hot_stream_failed',
        safeQuery,
        scanned,
        buildActiveFilterMetadata
      );
    }
    if (fs.existsSync(ledgerJsonPath)) {
      const meta = streamLedgerCallsSync(ledgerJsonPath, (key, call) => collect(call, key, 'hot'));
      scanned += meta.totalCalls;
    }
  }

  let filteredMatched = matched;
  if (isAnnotationFiltered && matched.length > 0) {
    const {
      loadAnnotationFilterCandidatesSync,
      makeCascadeStepKey
    } = require('./meter-annotations');
    const candidateRes = loadAnnotationFilterCandidatesSync(
      ledgerJsonPath,
      safeQuery.annotationFilter,
      options
    );
    const annotationsIndex = candidateRes.annotationsIndex || {
      byCallKey: {},
      byCascadeStep: {},
      byUnboundCascadeStep: {}
    };
    const resolveSummary = (item) => {
      const ck = String(item.callKey || '').trim();
      const cid = String(item.record?.callId || '').trim();
      if (ck && annotationsIndex.byCallKey[ck]) return annotationsIndex.byCallKey[ck];
      if (cid && annotationsIndex.byCallKey[cid]) return annotationsIndex.byCallKey[cid];
      const stepKey = makeCascadeStepKey(
        item.record?.cascadeId || item.record?.sessionId || '',
        item.record?.stepIndex
      );
      if (!stepKey) return null;
      if (ck || cid) {
        return annotationsIndex.byUnboundCascadeStep?.[stepKey] || null;
      }
      return annotationsIndex.byCascadeStep?.[stepKey] || null;
    };
    const af = safeQuery.annotationFilter;
    filteredMatched = matched.filter((item) => {
      const annSummary = resolveSummary(item);
      if (af === 'annotated') return Boolean(annSummary && annSummary.count > 0);
      if (af === 'positive') return annSummary?.sentiment === 'positive';
      if (af === 'negative') return annSummary?.sentiment === 'negative';
      return true;
    });
  }

  let totalTokens = 0;
  let totalInputAll = 0;
  let totalCacheReadAll = 0;
  let totalCostUsd = 0;
  let totalCacheSavedUsd = 0;
  for (const item of filteredMatched) {
    totalTokens += item.totalTokens;
    totalInputAll += item.totalInput;
    totalCacheReadAll += item.cacheRead;
    if (item.rawCostUsd !== null && Number.isFinite(item.rawCostUsd)) {
      totalCostUsd += item.rawCostUsd;
    }
    totalCacheSavedUsd += item.cacheSavedUsd || 0;
  }

  const sortKey = safeQuery.sortBy;
  filteredMatched.sort((a, b) => compareLedgerMatchedItems(a, b, sortKey));

  const totalCount = filteredMatched.length;
  const pageSlice = filteredMatched
    .slice(safeQuery.offset, safeQuery.offset + safeQuery.limit)
    .map(formatLedgerPageRecord);
  const avgCacheHitPct =
    totalInputAll > 0 ? Number(((totalCacheReadAll / totalInputAll) * 100).toFixed(1)) : null;
  const availableModels = Array.from(modelSet).sort((a, b) => a.localeCompare(b));
  const summary = {
    count: totalCount,
    totalTokens,
    totalInputAll,
    totalCacheReadAll,
    avgCacheHitPct,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    totalCacheSavedUsd: Number(totalCacheSavedUsd.toFixed(6))
  };

  return {
    ok: true,
    sqliteOk: Boolean(streamRes && streamRes.ok),
    scanned,
    totalCount,
    offset: safeQuery.offset,
    limit: safeQuery.limit,
    hasMore: safeQuery.offset + pageSlice.length < totalCount,
    records: pageSlice,
    availableModels,
    filters: buildActiveFilterMetadata(safeQuery),
    summary
  };
}

function forEachSqliteLedgerCallsBySourceSync(ledgerJsonPath, sourceValue, onCall, options = {}) {
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  const cleanSource = String(sourceValue || '')
    .trim()
    .toLowerCase();
  if (!DatabaseSync || !cleanSource || typeof onCall !== 'function')
    return { ok: false, hotOk: false, coldOk: false, scanned: 0 };
  const hotPath = options.includeHot !== false ? getPricingLedgerSqlitePath(ledgerJsonPath) : '';
  const coldPath =
    options.includeColdArchive === true ? getPricingLedgerColdArchivePath(ledgerJsonPath) : '';
  const hasHot = Boolean(hotPath && fs.existsSync(hotPath));
  const hasCold = Boolean(coldPath && fs.existsSync(coldPath));
  if (!hasHot && !hasCold) return { ok: false, hotOk: false, coldOk: false, scanned: 0 };

  const seenKeys = hasHot && hasCold ? new Set() : null;
  let scanned = 0;
  let hotOk = false;
  let coldOk = false;

  const streamBySource = (dbPath, isHot) => {
    try {
      const sourceCandidates = Array.from(
        new Set([
          cleanSource,
          cleanSource.toUpperCase(),
          cleanSource.charAt(0).toUpperCase() + cleanSource.slice(1)
        ])
      );
      const srcPlaceholders = sourceCandidates.map(() => '?').join(',');
      const sql = `SELECT call_key, payload FROM calls WHERE source IN (${srcPlaceholders})`;
      const res = streamSqliteLedgerFileRowsSync(
        dbPath,
        sql,
        sourceCandidates,
        (parsed, k) => {
          if (seenKeys) {
            if (isHot) seenKeys.add(k);
            else if (seenKeys.has(k)) return;
          }
          scanned += 1;
          onCall(parsed, k, isHot ? 'hot' : 'cold');
        },
        options
      );
      return Boolean(res && res.ok);
    } catch {
      return false;
    }
  };

  if (hasHot) hotOk = streamBySource(hotPath, true);
  if (options.requireHot && !hotOk) {
    return { ok: false, hotOk: false, coldOk: false, scanned };
  }
  if (hasCold) coldOk = streamBySource(coldPath, false);
  return { ok: hotOk || coldOk, hotOk, coldOk, scanned };
}

function readSqliteLedgerAllSync(ledgerJsonPath, options = {}) {
  const { sqlitePath } = resolveSqliteTargetPathWithOptions(ledgerJsonPath, options);
  return readSqliteLedgerFileAllSync(sqlitePath, options);
}

function readSqliteColdArchiveAllSync(ledgerJsonPath, options = {}) {
  return readSqliteLedgerFileAllSync(getPricingLedgerColdArchivePath(ledgerJsonPath), options);
}

function lookupSqliteLedgerCallsSync(ledgerJsonPath, query = {}) {
  const DatabaseSync = resolveSqliteDatabaseSync(query);
  const sqlitePath = getPricingLedgerSqlitePath(ledgerJsonPath);
  if (!DatabaseSync || !sqlitePath || !fs.existsSync(sqlitePath)) return null;
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(query);
  const maxBusyAttempts = resolveSqliteBusyMaxAttempts(query);
  const busyRetryBaseDelayMs = resolveSqliteBusyBaseDelayMs(query);
  try {
    return runWithSqliteBusyRetry(
      () => {
        let db = null;
        let inTx = false;
        let completed = false;
        try {
          db = new DatabaseSync(sqlitePath, { readOnly: true });
          execSqliteReadOnlyPragmas(db, busyTimeoutMs);
          db.exec('BEGIN DEFERRED');
          inTx = true;
          const meta = readLedgerSqliteMetaMap(db);
          if (meta.schema_version !== '1') {
            completed = true;
            return null;
          }
          const matched = {};
          const addRow = (row) => {
            if (!row || !row.call_key) return;
            const k = row.call_key;
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') return;
            if (Object.hasOwn(matched, k)) return;
            try {
              matched[k] = JSON.parse(row.payload);
            } catch {}
          };
          const keys = Array.isArray(query.keys)
            ? Array.from(new Set(query.keys.filter(Boolean)))
            : [];
          const responseIds = Array.isArray(query.responseIds)
            ? Array.from(new Set(query.responseIds.filter(Boolean)))
            : [];
          const cascadeStepPairs = Array.isArray(query.cascadeStepPairs)
            ? query.cascadeStepPairs
            : [];

          for (let i = 0; i < keys.length; i += 200) {
            const slice = keys.slice(i, i + 200);
            const placeholders = slice.map(() => '?').join(',');
            const rows = db
              .prepare(`SELECT call_key, payload FROM calls WHERE call_key IN (${placeholders})`)
              .all(...slice);
            for (let j = 0; j < rows.length; j++) addRow(rows[j]);
          }
          for (let i = 0; i < responseIds.length; i += 200) {
            const slice = responseIds.slice(i, i + 200);
            const placeholders = slice.map(() => '?').join(',');
            const rows = db
              .prepare(`SELECT call_key, payload FROM calls WHERE response_id IN (${placeholders})`)
              .all(...slice);
            for (let j = 0; j < rows.length; j++) addRow(rows[j]);
          }
          if (cascadeStepPairs.length > 0) {
            const stepStmt = db.prepare(
              'SELECT call_key, payload FROM calls WHERE cascade_id_lower = ? AND step_index = ?'
            );
            const seenPair = new Set();
            for (let i = 0; i < cascadeStepPairs.length; i++) {
              const pair = cascadeStepPairs[i];
              if (!pair || !pair.cascadeIdLower || !Number.isInteger(pair.stepIndex)) continue;
              const pk = `${pair.cascadeIdLower}#${pair.stepIndex}`;
              if (seenPair.has(pk)) continue;
              seenPair.add(pk);
              const rows = stepStmt.all(pair.cascadeIdLower, pair.stepIndex);
              for (let j = 0; j < rows.length; j++) addRow(rows[j]);
            }
          }
          const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM calls').get();
          completed = true;
          return {
            ok: true,
            version: meta.version || '1.0.0',
            updatedAt: meta.updatedAt || '',
            totalCalls: Number(countRow?.cnt || 0),
            calls: matched
          };
        } finally {
          finishSqliteReadTransactionSafe(db, inTx, completed);
          if (db) {
            try {
              db.close();
            } catch {}
          }
        }
      },
      maxBusyAttempts,
      busyRetryBaseDelayMs
    );
  } catch {
    return null;
  }
}

function upsertSqliteLedgerCallsSync(ledgerJsonPath, changes = {}, options = undefined) {
  let rawPath = ledgerJsonPath;
  let payload = changes && typeof changes === 'object' ? changes : {};
  let opts;
  if (rawPath && typeof rawPath === 'object') {
    if (Array.isArray(rawPath.upserts) || Array.isArray(rawPath.deletes)) {
      payload = rawPath;
      opts = resolveSqliteCallOptions(changes, payload);
    } else {
      opts = resolveSqliteCallOptions(options, rawPath);
    }
    rawPath = '';
  } else {
    opts = resolveSqliteCallOptions(options, payload);
  }

  const injectedDb = extractInjectedSqliteDbHandle(opts);
  const DatabaseSync = resolveSqliteDatabaseSync(opts);
  const { sqlitePath } = resolveSqliteTargetPathWithOptions(rawPath, opts);
  if ((!injectedDb && !DatabaseSync) || (!injectedDb && !sqlitePath)) {
    return { ok: false, error: 'sqlite_unavailable' };
  }
  if (!injectedDb) {
    const dir = path.dirname(sqlitePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(opts);
  try {
    return withSqliteBusyRetrySync(() => {
      const ownsDb = !injectedDb;
      const db = injectedDb || new DatabaseSync(sqlitePath);
      try {
        initLedgerSqliteSchema(db);
        db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
        const upserts = Array.isArray(payload.upserts) ? payload.upserts : [];
        const deletes = Array.isArray(payload.deletes) ? payload.deletes : [];
        const insertStmt = db.prepare(
          'INSERT OR REPLACE INTO calls (call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        const deleteStmt = db.prepare('DELETE FROM calls WHERE call_key = ?');
        const deleteOtlpStateStmt = db.prepare('DELETE FROM otlp_export_state WHERE call_key = ?');
        const metaStmt = db.prepare(
          'INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)'
        );
        const deleteMetaStmt = db.prepare('DELETE FROM ledger_meta WHERE key = ?');
        const discoveredAliases = {};
        db.exec('BEGIN IMMEDIATE');
        try {
          const otlpRewindTracker = createOtlpHighWaterRewindTracker(db);
          for (let i = 0; i < deletes.length; i++) {
            if (deletes[i]) {
              deleteStmt.run(deletes[i]);
              deleteOtlpStateStmt.run(deletes[i]);
            }
          }
          for (let i = 0; i < upserts.length; i++) {
            const item = upserts[i];
            if (!item || !item.key || !item.value) continue;
            const cols = extractSqliteCallRowColumns(item.key, item.value);
            insertStmt.run(...cols);
            otlpRewindTracker.track(cols[7], cols[0]);
            collectSqliteModelAliasPair(discoveredAliases, item.value, cols[8]);
          }
          otlpRewindTracker.flush();
          metaStmt.run('schema_version', '1');
          if (payload.version) metaStmt.run('version', String(payload.version));
          if (payload.updatedAt) metaStmt.run('updatedAt', String(payload.updatedAt));
          if (Object.keys(discoveredAliases).length > 0) {
            mergeSqliteModelAliasesMeta(db, metaStmt, discoveredAliases, false);
          }
          const speedPrunedModels =
            payload.speedPrunedModels &&
            typeof payload.speedPrunedModels === 'object' &&
            !Array.isArray(payload.speedPrunedModels)
              ? payload.speedPrunedModels
              : null;
          if (deletes.length === 0 && speedPrunedModels) {
            const existingRow = db
              .prepare('SELECT value FROM ledger_meta WHERE key = ?')
              .get('speed_pruned_state');
            const nextState = parseSqliteMetaJsonObject(existingRow && existingRow.value);
            for (const m of Object.keys(speedPrunedModels)) {
              if (m === '__proto__' || m === 'constructor' || m === 'prototype') continue;
              const limitVal = Number(speedPrunedModels[m]);
              if (Number.isInteger(limitVal) && limitVal > 0) {
                nextState[m.trim().toLowerCase()] = limitVal;
              }
            }
            metaStmt.run('speed_pruned_state', JSON.stringify(nextState));
          } else if (deletes.length === 0 && payload.preserveSpeedPrunedState === true) {
            // Non-speed upsert: preserve existing monotonic speed_pruned_state
          } else if (upserts.length > 0 || deletes.length > 0) {
            deleteMetaStmt.run('speed_pruned_state');
          }
          db.exec('COMMIT');
        } catch (txErr) {
          try {
            db.exec('ROLLBACK');
          } catch {}
          throw txErr;
        }
        if (sqlitePath) bumpSqliteWriteEpoch(sqlitePath);
        return { ok: true, sqlitePath, upserted: upserts.length, deleted: deletes.length };
      } finally {
        if (ownsDb) {
          try {
            db.close();
          } catch {}
        }
      }
    }, opts);
  } catch (err) {
    return {
      ok: false,
      sqlitePath,
      error: err?.message || 'sqlite_upsert_failed',
      code: err?.code
    };
  }
}

function writeSqliteLedgerAllSync(ledgerJsonPath, ledger = {}, options = undefined) {
  let rawPath = ledgerJsonPath;
  let payload = ledger && typeof ledger === 'object' ? ledger : {};
  let opts;
  if (rawPath && typeof rawPath === 'object') {
    if (rawPath.calls && typeof rawPath.calls === 'object') {
      payload = rawPath;
      opts = resolveSqliteCallOptions(ledger, payload);
    } else {
      opts = resolveSqliteCallOptions(options, rawPath);
    }
    rawPath = '';
  } else {
    opts = resolveSqliteCallOptions(options, payload);
  }

  const injectedDb = extractInjectedSqliteDbHandle(opts);
  const DatabaseSync = resolveSqliteDatabaseSync(opts);
  const { resolvedJsonPath: resolvedJson, sqlitePath } = resolveSqliteTargetPathWithOptions(
    rawPath,
    opts
  );
  if ((!injectedDb && !DatabaseSync) || (!injectedDb && !sqlitePath)) {
    return { ok: false, error: 'sqlite_unavailable' };
  }
  if (!injectedDb) {
    const dir = path.dirname(sqlitePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(opts);
  try {
    return withSqliteBusyRetrySync(() => {
      const ownsDb = !injectedDb;
      const db = injectedDb || new DatabaseSync(sqlitePath);
      try {
        initLedgerSqliteSchema(db);
        db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
        const callsObj = payload.calls && typeof payload.calls === 'object' ? payload.calls : {};
        const insertStmt = db.prepare(
          'INSERT OR REPLACE INTO calls (call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        const metaStmt = db.prepare(
          'INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)'
        );
        const deleteMetaStmt = db.prepare('DELETE FROM ledger_meta WHERE key = ?');
        const discoveredAliases = {};
        let written = 0;
        db.exec('BEGIN IMMEDIATE');
        try {
          const otlpRewindTracker = createOtlpHighWaterRewindTracker(db);
          db.exec('DELETE FROM calls');
          for (const k in callsObj) {
            if (!Object.hasOwn(callsObj, k)) continue;
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            const val = callsObj[k];
            if (!val || typeof val !== 'object') continue;
            const cols = extractSqliteCallRowColumns(k, val);
            insertStmt.run(...cols);
            otlpRewindTracker.track(cols[7], cols[0]);
            collectSqliteModelAliasPair(discoveredAliases, val, cols[8]);
            written += 1;
          }
          db.exec(
            'DELETE FROM otlp_export_state WHERE call_key NOT IN (SELECT call_key FROM calls)'
          );
          otlpRewindTracker.flush();
          metaStmt.run('schema_version', '1');
          metaStmt.run('version', String(payload.version || '1.0.0'));
          metaStmt.run('updatedAt', String(payload.updatedAt || new Date().toISOString()));
          deleteMetaStmt.run('speed_pruned_state');
          mergeSqliteModelAliasesMeta(db, metaStmt, discoveredAliases, true);
          let jsonSt = null;
          if (!injectedDb && resolvedJson && resolvedJson !== sqlitePath) {
            try {
              if (fs.existsSync(resolvedJson)) {
                const st = fs.statSync(resolvedJson);
                if (st.isFile()) jsonSt = st;
              }
            } catch {}
          }
          if (jsonSt) {
            metaStmt.run('migrated_from_json_size', String(jsonSt.size));
            metaStmt.run('migrated_from_json_mtime_ms', String(Math.trunc(jsonSt.mtimeMs)));
          } else {
            deleteMetaStmt.run('migrated_from_json_size');
            deleteMetaStmt.run('migrated_from_json_mtime_ms');
          }
          db.exec('COMMIT');
        } catch (txErr) {
          try {
            db.exec('ROLLBACK');
          } catch {}
          throw txErr;
        }
        if (sqlitePath) bumpSqliteWriteEpoch(sqlitePath);
        return { ok: true, sqlitePath, written };
      } finally {
        if (ownsDb) {
          try {
            db.close();
          } catch {}
        }
      }
    }, opts);
  } catch (err) {
    return {
      ok: false,
      sqlitePath,
      error: err?.message || 'sqlite_write_all_failed',
      code: err?.code
    };
  }
}

function querySqliteFileByCascadeIdsSync(sqlitePath, cascadeIds = [], options = {}) {
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  if (!DatabaseSync || !sqlitePath || !fs.existsSync(sqlitePath)) return null;
  const ids = Array.from(
    new Set(
      (Array.isArray(cascadeIds) ? cascadeIds : [cascadeIds])
        .map((v) =>
          String(v || '')
            .trim()
            .toLowerCase()
        )
        .filter(Boolean)
    )
  );
  if (ids.length === 0) return [];
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(options);
  const maxBusyAttempts = resolveSqliteBusyMaxAttempts(options);
  const busyRetryBaseDelayMs = resolveSqliteBusyBaseDelayMs(options);
  try {
    return runWithSqliteBusyRetry(
      () => {
        let db = null;
        let inTx = false;
        let completed = false;
        let activeIter = null;
        try {
          db = new DatabaseSync(sqlitePath, { readOnly: true });
          execSqliteReadOnlyPragmas(db, busyTimeoutMs);
          db.exec('BEGIN DEFERRED');
          inTx = true;
          const meta = readLedgerSqliteMetaMap(db);
          if (meta.schema_version !== '1') {
            completed = true;
            return null;
          }
          const out = [];
          for (let i = 0; i < ids.length; i += 200) {
            const slice = ids.slice(i, i + 200);
            const placeholders = slice.map(() => '?').join(',');
            const stmt = db.prepare(
              `SELECT payload FROM calls WHERE cascade_id_lower IN (${placeholders})`
            );
            if (typeof stmt.iterate === 'function') {
              activeIter = stmt.iterate(...slice);
              for (let step = activeIter.next(); !step.done; step = activeIter.next()) {
                const row = step.value;
                try {
                  const parsed = JSON.parse(row.payload);
                  if (parsed && typeof parsed === 'object') out.push(parsed);
                } catch {}
              }
              activeIter = null;
            } else {
              const rows = stmt.all(...slice);
              for (let j = 0; j < rows.length; j++) {
                try {
                  const parsed = JSON.parse(rows[j].payload);
                  if (parsed && typeof parsed === 'object') out.push(parsed);
                } catch {}
              }
            }
          }
          completed = true;
          return out;
        } finally {
          closeSqliteIteratorSafe(activeIter);
          finishSqliteReadTransactionSafe(db, inTx, completed);
          if (db) {
            try {
              db.close();
            } catch {}
          }
        }
      },
      maxBusyAttempts,
      busyRetryBaseDelayMs
    );
  } catch {
    return null;
  }
}

function querySqliteLedgerByCascadeIdsSync(ledgerJsonPath, cascadeIds = [], options = {}) {
  return querySqliteFileByCascadeIdsSync(
    getPricingLedgerSqlitePath(ledgerJsonPath),
    cascadeIds,
    options
  );
}

function querySqliteColdArchiveByCascadeIdsSync(ledgerJsonPath, cascadeIds = [], options = {}) {
  return querySqliteFileByCascadeIdsSync(
    getPricingLedgerColdArchivePath(ledgerJsonPath),
    cascadeIds,
    options
  );
}

function exportSqliteLedgerToJsonSync(ledgerJsonPath, outPath = null, options = {}) {
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  const sqlitePath = getPricingLedgerSqlitePath(ledgerJsonPath);
  if (!DatabaseSync || !sqlitePath || !fs.existsSync(sqlitePath)) {
    return { ok: false, error: 'sqlite_ledger_not_found' };
  }
  const includeColdArchive = options && options.includeColdArchive === true;
  const coldPath = includeColdArchive ? getPricingLedgerColdArchivePath(ledgerJsonPath) : '';
  const hasCold = Boolean(includeColdArchive && coldPath && fs.existsSync(coldPath));
  const target = path.resolve(outPath || ledgerJsonPath);
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(options);
  const maxBusyAttempts = resolveSqliteBusyMaxAttempts(options);
  const busyRetryBaseDelayMs = resolveSqliteBusyBaseDelayMs(options);
  try {
    return runWithSqliteBusyRetry(
      () => {
        const tmpPath = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        let db = null;
        let coldDb = null;
        let inHotTx = false;
        let hotCompleted = false;
        let inColdTx = false;
        let coldCompleted = false;
        let activeIter = null;
        let fd = null;
        try {
          db = new DatabaseSync(sqlitePath, { readOnly: true });
          execSqliteReadOnlyPragmas(db, busyTimeoutMs);
          db.exec('BEGIN DEFERRED');
          inHotTx = true;
          const meta = readLedgerSqliteMetaMap(db);
          if (meta.schema_version !== '1') {
            hotCompleted = true;
            return { ok: false, error: 'sqlite_ledger_invalid_schema' };
          }
          fd = fs.openSync(tmpPath, 'w');
          const FLUSH_BYTES = 64 * 1024;
          let buf = `{"version":${JSON.stringify(meta.version || '1.0.0')},"updatedAt":${JSON.stringify(meta.updatedAt || '')},"calls":{`;
          const flushIfNeeded = (force = false) => {
            if ((force && buf.length > 0) || buf.length >= FLUSH_BYTES) {
              fs.writeSync(fd, buf, null, 'utf8');
              buf = '';
            }
          };
          let written = 0;
          let hotWritten = 0;
          let coldWritten = 0;
          const seenKeys = hasCold ? new Set() : null;
          const writeRowsFromDb = (conn, isHot) => {
            const stmt = conn.prepare('SELECT call_key, payload FROM calls');
            const processRow = (row) => {
              const k = row && row.call_key;
              if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') return;
              if (seenKeys) {
                if (isHot) seenKeys.add(k);
                else if (seenKeys.has(k)) return;
              }
              if (typeof row.payload !== 'string' || !row.payload) return;
              try {
                const parsed = JSON.parse(row.payload);
                if (!parsed || typeof parsed !== 'object') return;
              } catch {
                return;
              }
              if (written > 0) buf += ',';
              buf += `${JSON.stringify(k)}:${row.payload}`;
              written += 1;
              if (isHot) hotWritten += 1;
              else coldWritten += 1;
              flushIfNeeded(false);
            };
            try {
              if (typeof stmt.iterate === 'function') {
                activeIter = stmt.iterate();
                for (let step = activeIter.next(); !step.done; step = activeIter.next()) {
                  processRow(step.value);
                }
                activeIter = null;
              } else {
                const rows = stmt.all();
                for (let i = 0; i < rows.length; i++) {
                  processRow(rows[i]);
                }
              }
            } finally {
              closeSqliteIteratorSafe(activeIter);
              activeIter = null;
            }
          };
          writeRowsFromDb(db, true);
          let coldArchiveSkipped = false;
          if (hasCold) {
            try {
              coldDb = new DatabaseSync(coldPath, { readOnly: true });
              execSqliteReadOnlyPragmas(coldDb, busyTimeoutMs);
              coldDb.exec('BEGIN DEFERRED');
              inColdTx = true;
              const coldMeta = readLedgerSqliteMetaMap(coldDb);
              if (coldMeta.schema_version === '1') {
                writeRowsFromDb(coldDb, false);
              } else {
                coldArchiveSkipped = true;
              }
              coldCompleted = true;
            } catch (coldErr) {
              if (isSqliteBusyError(coldErr)) throw coldErr;
              coldArchiveSkipped = true;
            }
          }

          let annotationConfigsWritten = 0;
          let requestAnnotationsWritten = 0;
          const isMissingTableErr = (err) => /no such table/i.test(String(err?.message || ''));
          const streamTableArray = (sql, mapRow, onItemWritten) => {
            let first = true;
            try {
              const stmt = db.prepare(sql);
              const writeItem = (row) => {
                const serialized = mapRow(row);
                if (!serialized) return;
                if (!first) buf += ',';
                first = false;
                buf += JSON.stringify(serialized);
                onItemWritten();
                flushIfNeeded(false);
              };
              try {
                if (typeof stmt.iterate === 'function') {
                  activeIter = stmt.iterate();
                  for (let step = activeIter.next(); !step.done; step = activeIter.next()) {
                    writeItem(step.value);
                  }
                  activeIter = null;
                } else {
                  const rows = stmt.all();
                  for (let i = 0; i < rows.length; i++) {
                    writeItem(rows[i]);
                  }
                }
              } finally {
                closeSqliteIteratorSafe(activeIter);
                activeIter = null;
              }
            } catch (tableErr) {
              if (!isMissingTableErr(tableErr)) throw tableErr;
            }
          };

          buf += '},"annotationConfigs":[';
          flushIfNeeded(false);
          streamTableArray(
            'SELECT config_key, name, kind, description, spec_json, is_builtin, created_at_ms, updated_at_ms FROM annotation_configs ORDER BY is_builtin DESC, config_key ASC',
            (row) => {
              if (!row || !row.config_key) return null;
              return {
                configKey: String(row.config_key),
                name: String(row.name ?? row.config_key),
                kind: String(row.kind ?? 'composite'),
                description: typeof row.description === 'string' ? row.description : '',
                specJson: typeof row.spec_json === 'string' ? row.spec_json : '{}',
                isBuiltin: Boolean(row.is_builtin),
                createdAtMs: Number(row.created_at_ms) || 0,
                updatedAtMs: Number(row.updated_at_ms) || 0
              };
            },
            () => {
              annotationConfigsWritten += 1;
            }
          );

          buf += '],"requestAnnotations":[';
          flushIfNeeded(false);
          streamTableArray(
            'SELECT annotation_id, call_key, cascade_id_lower, step_index, config_key, score_name, score_type, boolean_value, numeric_value, string_value, labels_json, note, source, created_at_ms, updated_at_ms FROM request_annotations ORDER BY created_at_ms ASC, annotation_id ASC',
            (row) => {
              if (!row || !row.annotation_id) return null;
              return {
                annotationId: String(row.annotation_id),
                callKey: row.call_key ?? '',
                cascadeIdLower: row.cascade_id_lower ?? '',
                stepIndex:
                  row.step_index === null || row.step_index === undefined
                    ? null
                    : Number(row.step_index),
                configKey: row.config_key ?? 'user_feedback',
                scoreName: row.score_name ?? 'user_feedback',
                scoreType: row.score_type ?? 'categorical',
                booleanValue:
                  row.boolean_value === null || row.boolean_value === undefined
                    ? null
                    : Boolean(row.boolean_value),
                numericValue:
                  row.numeric_value === null || row.numeric_value === undefined
                    ? null
                    : Number(row.numeric_value),
                stringValue:
                  row.string_value === null || row.string_value === undefined
                    ? null
                    : String(row.string_value),
                labelsJson: typeof row.labels_json === 'string' ? row.labels_json : '[]',
                note: typeof row.note === 'string' ? row.note : '',
                source: row.source ?? 'ui',
                createdAtMs: Number(row.created_at_ms) || 0,
                updatedAtMs: Number(row.updated_at_ms) || 0
              };
            },
            () => {
              requestAnnotationsWritten += 1;
            }
          );
          hotCompleted = true;

          buf += ']}';
          flushIfNeeded(true);
          fs.closeSync(fd);
          fd = null;
          renameFileWithTransientRetrySync(fs, tmpPath, target);
          return {
            ok: true,
            path: target,
            written,
            hotWritten,
            coldWritten,
            annotationConfigsWritten,
            requestAnnotationsWritten,
            ...(coldArchiveSkipped ? { coldArchiveSkipped: true } : {})
          };
        } catch (err) {
          if (fd !== null) {
            try {
              fs.closeSync(fd);
            } catch {}
          }
          try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          } catch {}
          throw err;
        } finally {
          closeSqliteIteratorSafe(activeIter);
          activeIter = null;
          finishSqliteReadTransactionSafe(coldDb, inColdTx, coldCompleted);
          finishSqliteReadTransactionSafe(db, inHotTx, hotCompleted);
          if (coldDb) {
            try {
              coldDb.close();
            } catch {}
          }
          if (db) {
            try {
              db.close();
            } catch {}
          }
        }
      },
      maxBusyAttempts,
      busyRetryBaseDelayMs
    );
  } catch (err) {
    return { ok: false, error: err?.message || 'sqlite_export_failed', code: err?.code };
  }
}

function archiveOldSqliteLedgerCallsSync(ledgerJsonPath, options = {}) {
  const DatabaseSync = resolveSqliteDatabaseSync(options);
  const sqlitePath = getPricingLedgerSqlitePath(ledgerJsonPath);
  if (!DatabaseSync || !sqlitePath || !fs.existsSync(sqlitePath)) {
    return { ok: false, error: 'sqlite_ledger_not_found' };
  }
  const parsedRetention = parseStorageFiniteNum(options.retentionDays);
  const retentionDays = parsedRetention !== null ? Math.max(1, Math.trunc(parsedRetention)) : 30;
  const nowMs = parseStoragePositiveMs(options.nowMs) ?? Date.now();
  const cutoffMs = nowMs - retentionDays * 86400000;
  const parsedTzOffset = parseStorageFiniteNum(options.tzOffsetMinutes);
  let cutoffDate;
  if (parsedTzOffset !== null) {
    const shifted = new Date(cutoffMs + parsedTzOffset * 60000);
    cutoffDate = `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
  } else {
    const cutoffDt = new Date(cutoffMs);
    cutoffDate = `${cutoffDt.getFullYear()}-${String(cutoffDt.getMonth() + 1).padStart(2, '0')}-${String(cutoffDt.getDate()).padStart(2, '0')}`;
  }
  const includeArchivedCalls = options.includeArchivedCalls !== false;
  const coldPath = getPricingLedgerColdArchivePath(ledgerJsonPath);
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(options);
  const maxBusyAttempts = resolveSqliteBusyMaxAttempts(options);
  const busyRetryBaseDelayMs = resolveSqliteBusyBaseDelayMs(options);

  try {
    return runWithSqliteBusyRetry(
      () => {
        let hotDb = null;
        let coldDb = null;
        let activeIter = null;
        try {
          hotDb = new DatabaseSync(sqlitePath);
          coldDb = new DatabaseSync(coldPath);
          initLedgerSqliteSchema(hotDb);
          initLedgerSqliteSchema(coldDb);
          hotDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
          coldDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
          const selectOldStmt = hotDb.prepare(
            'SELECT call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload FROM calls WHERE timestamp > 0 AND timestamp < ? ' +
              "UNION ALL SELECT call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload FROM calls WHERE timestamp <= 0 AND date != '' AND date < ? " +
              "UNION ALL SELECT call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload FROM calls WHERE timestamp IS NULL AND date != '' AND date < ?"
          );
          const oldRows = [];
          try {
            if (typeof selectOldStmt.iterate === 'function') {
              activeIter = selectOldStmt.iterate(cutoffMs, cutoffDate, cutoffDate);
              for (let step = activeIter.next(); !step.done; step = activeIter.next()) {
                oldRows.push(step.value);
              }
              activeIter = null;
            } else {
              const rows = selectOldStmt.all(cutoffMs, cutoffDate, cutoffDate);
              for (let i = 0; i < rows.length; i++) {
                oldRows.push(rows[i]);
              }
            }
          } finally {
            closeSqliteIteratorSafe(activeIter);
            activeIter = null;
          }

          if (oldRows.length === 0) {
            const rem = hotDb.prepare('SELECT COUNT(*) AS cnt FROM calls').get();
            return {
              ok: true,
              archivedCount: 0,
              remainingCount: Number(rem?.cnt || 0),
              coldArchivePath: coldPath,
              cutoffDate,
              archivedCalls: []
            };
          }

          const insertCold = coldDb.prepare(
            'INSERT OR REPLACE INTO calls (call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          );
          const coldMeta = coldDb.prepare(
            'INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)'
          );
          coldDb.exec('BEGIN IMMEDIATE');
          try {
            const coldRewindTracker = createOtlpHighWaterRewindTracker(coldDb);
            for (let i = 0; i < oldRows.length; i++) {
              const r = oldRows[i];
              const rowTs = Number.isFinite(Number(r.timestamp))
                ? Math.max(0, Math.floor(Number(r.timestamp)))
                : 0;
              insertCold.run(
                r.call_key,
                r.response_id,
                r.cascade_id_lower,
                r.step_index,
                r.source,
                r.account_scope_key,
                r.date,
                rowTs,
                r.model_exact_id,
                r.payload
              );
              coldRewindTracker.track(rowTs, r.call_key);
            }
            coldRewindTracker.flush();
            coldMeta.run('schema_version', '1');
            coldMeta.run('updatedAt', new Date(nowMs).toISOString());
            coldDb.exec('COMMIT');
          } catch (coldErr) {
            try {
              coldDb.exec('ROLLBACK');
            } catch {}
            throw coldErr;
          }
          try {
            coldDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          } catch {}

          const delHot = hotDb.prepare('DELETE FROM calls WHERE call_key = ?');
          const delHotOtlpState = hotDb.prepare('DELETE FROM otlp_export_state WHERE call_key = ?');
          const hotMeta = hotDb.prepare(
            'INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)'
          );
          hotDb.exec('BEGIN IMMEDIATE');
          try {
            for (let i = 0; i < oldRows.length; i++) {
              delHot.run(oldRows[i].call_key);
              delHotOtlpState.run(oldRows[i].call_key);
            }
            hotMeta.run('last_cold_archive_at', new Date(nowMs).toISOString());
            hotMeta.run('last_cold_archive_cutoff', cutoffDate);
            hotDb.exec('COMMIT');
          } catch (hotErr) {
            try {
              hotDb.exec('ROLLBACK');
            } catch {}
            throw hotErr;
          }
          try {
            hotDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          } catch {}

          const rem = hotDb.prepare('SELECT COUNT(*) AS cnt FROM calls').get();
          const archivedCalls = [];
          if (includeArchivedCalls) {
            for (let i = 0; i < oldRows.length; i++) {
              try {
                archivedCalls.push(JSON.parse(oldRows[i].payload));
              } catch {}
            }
          }
          bumpSqliteWriteEpoch(sqlitePath);
          bumpSqliteWriteEpoch(coldPath);
          return {
            ok: true,
            archivedCount: oldRows.length,
            remainingCount: Number(rem?.cnt || 0),
            coldArchivePath: coldPath,
            cutoffDate,
            archivedCalls
          };
        } finally {
          closeSqliteIteratorSafe(activeIter);
          activeIter = null;
          if (coldDb) {
            try {
              coldDb.close();
            } catch {}
          }
          if (hotDb) {
            try {
              hotDb.close();
            } catch {}
          }
        }
      },
      maxBusyAttempts,
      busyRetryBaseDelayMs
    );
  } catch (err) {
    return { ok: false, error: err?.message || 'cold_archive_failed', coldArchivePath: coldPath };
  }
}

function writeSqliteLedgerMetaValueSync(ledgerJsonPath, metaKey, metaValue, options = undefined) {
  const key = String(metaKey || '').trim();
  if (!key) return { ok: false, reason: 'invalid_key' };
  const valStr = typeof metaValue === 'string' ? metaValue : JSON.stringify(metaValue ?? null);
  try {
    const res = withPricingDatabaseSync(
      ledgerJsonPath,
      false,
      (db) => {
        db.prepare('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)').run(
          key,
          valStr
        );
        return { ok: true };
      },
      options
    );
    return res && typeof res === 'object' ? res : { ok: false, reason: 'unknown_error' };
  } catch (err) {
    return { ok: false, reason: err?.message || 'meta_write_failed' };
  }
}

const OTLP_EXPORT_STATE_SEEDED_META_KEY = 'otlp_export_state_seeded_v1';
const OTLP_SCAN_HIGH_WATER_META_KEY = 'otlp_scan_high_water_v1';

function normalizeOtlpScanCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') return null;
  const lastTimestamp = Number.isFinite(Number(cursor.lastTimestamp))
    ? Math.max(0, Math.floor(Number(cursor.lastTimestamp)))
    : 0;
  const lastCallKey = typeof cursor.lastCallKey === 'string' ? cursor.lastCallKey : '';
  if (lastTimestamp === 0 && lastCallKey === '') return null;
  return { lastTimestamp, lastCallKey };
}

function parseOtlpScanHighWaterValue(rawValue) {
  if (!rawValue || typeof rawValue !== 'string') return null;
  try {
    const parsed = JSON.parse(rawValue);
    return normalizeOtlpScanCursor(parsed);
  } catch {
    return null;
  }
}

function compareOtlpCursor(tsA, keyA, tsB, keyB) {
  if (tsA !== tsB) return tsA < tsB ? -1 : 1;
  if (keyA === keyB) return 0;
  return Buffer.compare(Buffer.from(keyA, 'utf8'), Buffer.from(keyB, 'utf8'));
}

function otlpCursorsEqual(a, b) {
  const normA = normalizeOtlpScanCursor(a);
  const normB = normalizeOtlpScanCursor(b);
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return normA.lastTimestamp === normB.lastTimestamp && normA.lastCallKey === normB.lastCallKey;
}

function createOtlpHighWaterRewindTracker(db) {
  let highWater = null;
  try {
    const row = db
      .prepare('SELECT value FROM ledger_meta WHERE key = ?')
      .get(OTLP_SCAN_HIGH_WATER_META_KEY);
    highWater = parseOtlpScanHighWaterValue(row?.value);
  } catch {
    highWater = null;
  }
  if (!highWater) {
    return {
      track() {},
      flush() {}
    };
  }
  let checkExportedStmt = null;
  let hasExportStateTable = true;
  try {
    checkExportedStmt = db.prepare('SELECT 1 AS ok FROM otlp_export_state WHERE call_key = ?');
  } catch {
    hasExportStateTable = false;
  }
  let minRewindTs = null;
  let minRewindKey = '';

  return {
    track(rawTs, rawCallKey) {
      const ts = Number.isFinite(Number(rawTs)) ? Math.max(0, Math.floor(Number(rawTs))) : 0;
      const callKey = typeof rawCallKey === 'string' ? rawCallKey : String(rawCallKey || '');
      if (compareOtlpCursor(ts, callKey, highWater.lastTimestamp, highWater.lastCallKey) > 0) {
        return;
      }
      if (hasExportStateTable && checkExportedStmt) {
        const exportedRow = checkExportedStmt.get(callKey);
        if (exportedRow) return;
      }
      if (minRewindTs === null || compareOtlpCursor(ts, callKey, minRewindTs, minRewindKey) < 0) {
        minRewindTs = ts;
        minRewindKey = callKey;
      }
    },
    flush() {
      if (minRewindTs === null) return;
      if (minRewindTs <= 1) {
        db.prepare('DELETE FROM ledger_meta WHERE key = ?').run(OTLP_SCAN_HIGH_WATER_META_KEY);
      } else {
        const rewound = { lastTimestamp: minRewindTs - 1, lastCallKey: '' };
        db.prepare('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)').run(
          OTLP_SCAN_HIGH_WATER_META_KEY,
          JSON.stringify(rewound)
        );
      }
    }
  };
}

function readSqliteOtlpScanHighWaterSync(ledgerJsonPath, options = undefined) {
  try {
    const res = withPricingDatabaseSync(
      ledgerJsonPath,
      true,
      (db) => {
        const row = db
          .prepare('SELECT value FROM ledger_meta WHERE key = ?')
          .get(OTLP_SCAN_HIGH_WATER_META_KEY);
        return { ok: true, cursor: parseOtlpScanHighWaterValue(row?.value) };
      },
      options
    );
    return res && typeof res === 'object'
      ? res
      : { ok: false, reason: 'unknown_error', cursor: null };
  } catch (err) {
    return {
      ok: false,
      reason: err?.message || 'otlp_high_water_read_failed',
      cursor: null
    };
  }
}

function advanceSqliteOtlpScanHighWaterSync(
  ledgerJsonPath,
  nextCursor = null,
  expectedPrevCursor = null,
  options = undefined
) {
  const opts = options && typeof options === 'object' ? options : {};
  const targetCursor = normalizeOtlpScanCursor(nextCursor);
  const expectedCursor = normalizeOtlpScanCursor(expectedPrevCursor);
  const advanceToTailWhenCaughtUp = Boolean(opts.advanceToTailWhenCaughtUp);

  try {
    const res = withPricingDatabaseSync(
      ledgerJsonPath,
      false,
      (db) => {
        const currentRow = db
          .prepare('SELECT value FROM ledger_meta WHERE key = ?')
          .get(OTLP_SCAN_HIGH_WATER_META_KEY);
        const currentCursor = parseOtlpScanHighWaterValue(currentRow?.value);
        if (!otlpCursorsEqual(currentCursor, expectedCursor)) {
          return { ok: true, advanced: false, cursor: currentCursor };
        }

        let resolvedCursor = targetCursor;
        if (advanceToTailWhenCaughtUp) {
          const tailRow = db
            .prepare(
              'SELECT timestamp, call_key FROM calls ORDER BY timestamp DESC, call_key DESC LIMIT 1'
            )
            .get();
          const tailCursor = tailRow
            ? normalizeOtlpScanCursor({
                lastTimestamp: tailRow.timestamp,
                lastCallKey: tailRow.call_key
              })
            : null;
          if (
            tailCursor &&
            (!resolvedCursor ||
              compareOtlpCursor(
                tailCursor.lastTimestamp,
                tailCursor.lastCallKey,
                resolvedCursor.lastTimestamp,
                resolvedCursor.lastCallKey
              ) > 0)
          ) {
            const stateTbl = db
              .prepare(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'otlp_export_state' LIMIT 1"
              )
              .get();
            let pendingAfter = null;
            if (stateTbl) {
              if (resolvedCursor) {
                pendingAfter = db
                  .prepare(
                    `SELECT c.timestamp, c.call_key
                     FROM calls c
                     LEFT JOIN otlp_export_state s ON s.call_key = c.call_key
                     WHERE s.call_key IS NULL
                       AND (c.timestamp, c.call_key) > (?, ?)
                     ORDER BY c.timestamp ASC, c.call_key ASC
                     LIMIT 1`
                  )
                  .get(resolvedCursor.lastTimestamp, resolvedCursor.lastCallKey);
              } else {
                pendingAfter = db
                  .prepare(
                    `SELECT c.timestamp, c.call_key
                     FROM calls c
                     LEFT JOIN otlp_export_state s ON s.call_key = c.call_key
                     WHERE s.call_key IS NULL
                     ORDER BY c.timestamp ASC, c.call_key ASC
                     LIMIT 1`
                  )
                  .get();
              }
            } else if (resolvedCursor) {
              pendingAfter = db
                .prepare(
                  `SELECT timestamp, call_key
                   FROM calls
                   WHERE (timestamp, call_key) > (?, ?)
                   ORDER BY timestamp ASC, call_key ASC
                   LIMIT 1`
                )
                .get(resolvedCursor.lastTimestamp, resolvedCursor.lastCallKey);
            } else {
              pendingAfter = db
                .prepare(
                  `SELECT timestamp, call_key
                   FROM calls
                   ORDER BY timestamp ASC, call_key ASC
                   LIMIT 1`
                )
                .get();
            }
            if (!pendingAfter) {
              resolvedCursor = tailCursor;
            }
          }
        }

        if (!resolvedCursor) {
          return { ok: true, advanced: false, cursor: currentCursor };
        }
        if (
          currentCursor &&
          compareOtlpCursor(
            resolvedCursor.lastTimestamp,
            resolvedCursor.lastCallKey,
            currentCursor.lastTimestamp,
            currentCursor.lastCallKey
          ) <= 0
        ) {
          return { ok: true, advanced: false, cursor: currentCursor };
        }

        db.prepare('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)').run(
          OTLP_SCAN_HIGH_WATER_META_KEY,
          JSON.stringify(resolvedCursor)
        );
        return { ok: true, advanced: true, cursor: resolvedCursor };
      },
      options
    );
    return res && typeof res === 'object'
      ? res
      : { ok: false, reason: 'unknown_error', advanced: false, cursor: null };
  } catch (err) {
    return {
      ok: false,
      reason: err?.message || 'otlp_high_water_write_failed',
      advanced: false,
      cursor: null
    };
  }
}

function parseLegacyOtlpCheckpointValue(rawValue) {
  if (!rawValue || typeof rawValue !== 'string') return null;
  try {
    const parsed = JSON.parse(rawValue);
    if (!parsed || typeof parsed !== 'object') return null;
    const lastTimestamp = Number.isFinite(Number(parsed.lastTimestamp))
      ? Math.max(0, Math.floor(Number(parsed.lastTimestamp)))
      : 0;
    const lastCallKey = typeof parsed.lastCallKey === 'string' ? parsed.lastCallKey : '';
    const exportedCount = Number.isFinite(Number(parsed.exportedCount))
      ? Math.max(0, Math.floor(Number(parsed.exportedCount)))
      : 0;
    return { lastTimestamp, lastCallKey, exportedCount };
  } catch {
    return null;
  }
}

function ensureSqliteOtlpExportStateInitializedSync(
  ledgerJsonPath,
  legacyCheckpointMetaKey = 'otlp_export_checkpoint_v1',
  options = undefined
) {
  const legacyKey = String(legacyCheckpointMetaKey || 'otlp_export_checkpoint_v1').trim();
  try {
    const probeRes = withPricingDatabaseSync(
      ledgerJsonPath,
      true,
      (db) => {
        const tbl = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'otlp_export_state'"
          )
          .get();
        if (!tbl || tbl.name !== 'otlp_export_state') {
          return { ok: true, needsInit: true };
        }
        const idx = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_ts_key'"
          )
          .get();
        if (!idx || idx.name !== 'idx_calls_ts_key') {
          return { ok: true, needsInit: true };
        }
        const metaRow = db
          .prepare('SELECT value FROM ledger_meta WHERE key = ?')
          .get(OTLP_EXPORT_STATE_SEEDED_META_KEY);
        if (metaRow && metaRow.value === '1') {
          return { ok: true, needsInit: false };
        }
        return { ok: true, needsInit: true };
      },
      options
    );
    if (!probeRes || !probeRes.ok) {
      return probeRes && typeof probeRes === 'object'
        ? probeRes
        : { ok: false, reason: 'unknown_error' };
    }
    if (!probeRes.needsInit) {
      return { ok: true, alreadySeeded: true, seededCount: 0 };
    }

    const writeRes = withPricingDatabaseSync(
      ledgerJsonPath,
      false,
      (db) => {
        const seededRow = db
          .prepare('SELECT value FROM ledger_meta WHERE key = ?')
          .get(OTLP_EXPORT_STATE_SEEDED_META_KEY);
        if (seededRow && seededRow.value === '1') {
          return { ok: true, alreadySeeded: true, seededCount: 0 };
        }
        let seededCount = 0;
        let legacyCheckpoint = null;
        if (legacyKey) {
          const legacyRow = db
            .prepare('SELECT value FROM ledger_meta WHERE key = ?')
            .get(legacyKey);
          legacyCheckpoint = parseLegacyOtlpCheckpointValue(legacyRow?.value);
          if (
            legacyCheckpoint &&
            (legacyCheckpoint.lastTimestamp > 0 || legacyCheckpoint.lastCallKey !== '')
          ) {
            const nowMs = Date.now();
            const info = db
              .prepare(
                `INSERT OR IGNORE INTO otlp_export_state (call_key, status, exported_at_ms, rejected_count)
                 SELECT call_key, 'seeded', ?, 0
                 FROM calls
                 WHERE (timestamp, call_key) <= (?, ?)`
              )
              .run(nowMs, legacyCheckpoint.lastTimestamp, legacyCheckpoint.lastCallKey);
            seededCount = Number(info?.changes || 0);
            const existingHw = db
              .prepare('SELECT value FROM ledger_meta WHERE key = ?')
              .get(OTLP_SCAN_HIGH_WATER_META_KEY);
            if (!parseOtlpScanHighWaterValue(existingHw?.value)) {
              const seededCursor = normalizeOtlpScanCursor(legacyCheckpoint);
              if (seededCursor) {
                db.prepare('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)').run(
                  OTLP_SCAN_HIGH_WATER_META_KEY,
                  JSON.stringify(seededCursor)
                );
              }
            }
          }
        }
        db.prepare('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)').run(
          OTLP_EXPORT_STATE_SEEDED_META_KEY,
          '1'
        );
        return { ok: true, alreadySeeded: false, seededCount, legacyCheckpoint };
      },
      options
    );
    return writeRes && typeof writeRes === 'object'
      ? writeRes
      : { ok: false, reason: 'unknown_error' };
  } catch (err) {
    return { ok: false, reason: err?.message || 'otlp_state_init_failed' };
  }
}

function querySqliteLedgerPendingOtlpCallsSync(
  ledgerJsonPath,
  queryOptions = {},
  options = undefined
) {
  const qOpts =
    typeof queryOptions === 'number'
      ? { limit: queryOptions }
      : queryOptions && typeof queryOptions === 'object'
        ? queryOptions
        : {};
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(qOpts.limit) || 50)));
  const afterCursor =
    qOpts.afterCursor && typeof qOpts.afterCursor === 'object' ? qOpts.afterCursor : null;
  const hasAfterCursor = Boolean(
    afterCursor &&
      (Number.isFinite(Number(afterCursor.lastTimestamp)) ||
        (typeof afterCursor.lastCallKey === 'string' && afterCursor.lastCallKey !== ''))
  );
  const afterTs = hasAfterCursor
    ? Math.max(0, Math.floor(Number(afterCursor.lastTimestamp) || 0))
    : 0;
  const afterKey =
    hasAfterCursor && typeof afterCursor.lastCallKey === 'string' ? afterCursor.lastCallKey : '';

  try {
    const res = withPricingDatabaseSync(
      ledgerJsonPath,
      true,
      (db) => {
        const schemaRows = db
          .prepare(
            "SELECT type, name FROM sqlite_master WHERE (type = 'table' AND name = 'otlp_export_state') OR (type = 'index' AND name = 'idx_calls_ts_key')"
          )
          .all();
        const hasStateTable = schemaRows.some(
          (r) => r.type === 'table' && r.name === 'otlp_export_state'
        );
        const hasTsKeyIndex = schemaRows.some(
          (r) => r.type === 'index' && r.name === 'idx_calls_ts_key'
        );
        let rawRows;
        if (hasStateTable) {
          if (hasTsKeyIndex) {
            if (hasAfterCursor) {
              const sql = `
                SELECT c.call_key, c.timestamp, c.payload
                FROM calls c
                LEFT JOIN otlp_export_state s ON s.call_key = c.call_key
                WHERE s.call_key IS NULL
                  AND (c.timestamp, c.call_key) > (?, ?)
                ORDER BY c.timestamp ASC, c.call_key ASC
                LIMIT ?
              `;
              rawRows = db.prepare(sql).all(afterTs, afterKey, safeLimit + 1);
            } else {
              const sql = `
                SELECT c.call_key, c.timestamp, c.payload
                FROM calls c
                LEFT JOIN otlp_export_state s ON s.call_key = c.call_key
                WHERE s.call_key IS NULL
                ORDER BY c.timestamp ASC, c.call_key ASC
                LIMIT ?
              `;
              rawRows = db.prepare(sql).all(safeLimit + 1);
            }
          } else if (hasAfterCursor) {
            const sql = `
              SELECT c.call_key, c.timestamp, c.payload
              FROM calls c
              LEFT JOIN otlp_export_state s ON s.call_key = c.call_key
              WHERE s.call_key IS NULL
                AND (
                  (COALESCE(c.timestamp, 0) > ?)
                  OR (COALESCE(c.timestamp, 0) = ? AND c.call_key > ?)
                )
              ORDER BY COALESCE(c.timestamp, 0) ASC, c.call_key ASC
              LIMIT ?
            `;
            rawRows = db.prepare(sql).all(afterTs, afterTs, afterKey, safeLimit + 1);
          } else {
            const sql = `
              SELECT c.call_key, c.timestamp, c.payload
              FROM calls c
              LEFT JOIN otlp_export_state s ON s.call_key = c.call_key
              WHERE s.call_key IS NULL
              ORDER BY COALESCE(c.timestamp, 0) ASC, c.call_key ASC
              LIMIT ?
            `;
            rawRows = db.prepare(sql).all(safeLimit + 1);
          }
        } else if (hasTsKeyIndex) {
          if (hasAfterCursor) {
            const sql = `
              SELECT call_key, timestamp, payload
              FROM calls
              WHERE (timestamp, call_key) > (?, ?)
              ORDER BY timestamp ASC, call_key ASC
              LIMIT ?
            `;
            rawRows = db.prepare(sql).all(afterTs, afterKey, safeLimit + 1);
          } else {
            const sql = `
              SELECT call_key, timestamp, payload
              FROM calls
              ORDER BY timestamp ASC, call_key ASC
              LIMIT ?
            `;
            rawRows = db.prepare(sql).all(safeLimit + 1);
          }
        } else if (hasAfterCursor) {
          const sql = `
            SELECT call_key, timestamp, payload
            FROM calls
            WHERE (COALESCE(timestamp, 0) > ?)
               OR (COALESCE(timestamp, 0) = ? AND call_key > ?)
            ORDER BY COALESCE(timestamp, 0) ASC, call_key ASC
            LIMIT ?
          `;
          rawRows = db.prepare(sql).all(afterTs, afterTs, afterKey, safeLimit + 1);
        } else {
          const sql = `
            SELECT call_key, timestamp, payload
            FROM calls
            ORDER BY COALESCE(timestamp, 0) ASC, call_key ASC
            LIMIT ?
          `;
          rawRows = db.prepare(sql).all(safeLimit + 1);
        }

        const hasMore = rawRows.length > safeLimit;
        const slice = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
        const rows = [];
        for (let i = 0; i < slice.length; i++) {
          const r = slice[i];
          let parsed = null;
          try {
            parsed = typeof r.payload === 'string' ? JSON.parse(r.payload) : null;
          } catch {
            parsed = null;
          }
          rows.push({
            callKey: String(r.call_key || ''),
            timestamp: Number.isFinite(Number(r.timestamp))
              ? Math.max(0, Math.floor(Number(r.timestamp)))
              : 0,
            record: parsed
          });
        }
        return { ok: true, rows, hasMore };
      },
      options
    );
    return res && typeof res === 'object'
      ? res
      : { ok: false, reason: 'unknown_error', rows: [], hasMore: false };
  } catch (err) {
    return {
      ok: false,
      reason: err?.message || 'pending_otlp_query_failed',
      rows: [],
      hasMore: false
    };
  }
}

function markSqliteOtlpCallsExportedSync(ledgerJsonPath, entries = [], options = undefined) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return { ok: true, markedCount: 0 };
  const defaultNowMs = Date.now();
  try {
    const res = withPricingDatabaseSync(
      ledgerJsonPath,
      false,
      (db) => {
        const stmt = db.prepare(
          'INSERT OR REPLACE INTO otlp_export_state (call_key, status, exported_at_ms, rejected_count) VALUES (?, ?, ?, ?)'
        );
        let markedCount = 0;
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          const callKey =
            typeof item === 'string'
              ? item.trim()
              : typeof item?.callKey === 'string'
                ? item.callKey.trim()
                : '';
          if (!callKey) continue;
          const status =
            typeof item === 'object' && typeof item?.status === 'string' && item.status.trim()
              ? item.status.trim()
              : 'exported';
          const exportedAtMs =
            typeof item === 'object' && Number.isFinite(Number(item?.exportedAtMs))
              ? Math.max(0, Math.floor(Number(item.exportedAtMs)))
              : defaultNowMs;
          const rejectedCount =
            typeof item === 'object' && Number.isFinite(Number(item?.rejectedCount))
              ? Math.max(0, Math.floor(Number(item.rejectedCount)))
              : 0;
          stmt.run(callKey, status, exportedAtMs, rejectedCount);
          markedCount += 1;
        }
        return { ok: true, markedCount };
      },
      options
    );
    return res && typeof res === 'object'
      ? res
      : { ok: false, reason: 'unknown_error', markedCount: 0 };
  } catch (err) {
    return {
      ok: false,
      reason: err?.message || 'otlp_state_write_failed',
      markedCount: 0
    };
  }
}

module.exports = {
  getConnectorNames,
  manageProjectMemory,
  AGENT_MEMORY_GUIDE,
  personalInstructions,
  safeWriteJsonSync,
  safeWriteJsonIfChangedSync,
  safeWriteJsonAsync,
  renameFileWithTransientRetrySync,
  renameFileWithTransientRetryAsync,
  unlinkTempWithDeferredRetry,
  unlinkTempWithDeferredRetryAsync,
  safeReadJsonSync,
  invalidateJsonReadCache,
  resetJsonReadCacheForTest,
  readLedgerJsonStreamingSync,
  extractSqliteCallRowColumns,
  streamLedgerCallsSync,
  readLedgerCallSlicesSync,
  computeFileHeadTailFingerprintSync,
  cleanupStaleLedgerTempFiles,
  cleanupStalePluginDataTempFiles,
  pruneStaleJsonTempFilesSync,
  probeProcessAliveState,
  isProcessAliveSafe,
  DEFAULT_STALE_TMP_EPERM_HARD_MAX_AGE_MS,
  writeMapJsonStreamingSync,
  resolveSqliteDatabaseSync,
  withSqliteBusyRetrySync,
  withPricingDatabaseSync,
  writeSqliteLedgerMetaValueSync,
  OTLP_SCAN_HIGH_WATER_META_KEY,
  readSqliteOtlpScanHighWaterSync,
  advanceSqliteOtlpScanHighWaterSync,
  ensureSqliteOtlpExportStateInitializedSync,
  querySqliteLedgerPendingOtlpCallsSync,
  markSqliteOtlpCallsExportedSync,
  getPricingLedgerSqlitePath,
  getPricingLedgerColdArchivePath,
  getSqliteWriteEpoch,
  CACHE_READ_TOKEN_ALIAS_KEYS,
  CACHE_WRITE_TOKEN_ALIAS_KEYS,
  EXTERNAL_JSON_NUMERIC_USAGE_KEYS,
  mergeExternalJsonCallRecord,
  ensureSqliteLedgerMigratedSync,
  readSqliteLedgerAllSync,
  readSqliteColdArchiveAllSync,
  forEachSqliteLedgerCallSync,
  forEachSqliteLedgerHotCallsSync,
  forEachSqliteLedgerRecentHotCallsByModelsSync,
  forEachSqliteLedgerCallsInWindowSync,
  forEachSqliteLedgerCallsByCandidatesSync,
  querySqliteLedgerPageSync,
  forEachSqliteLedgerCallsBySourceSync,
  lookupSqliteLedgerCallsSync,
  upsertSqliteLedgerCallsSync,
  writeSqliteLedgerAllSync,
  querySqliteLedgerByCascadeIdsSync,
  querySqliteColdArchiveByCascadeIdsSync,
  exportSqliteLedgerToJsonSync,
  archiveOldSqliteLedgerCallsSync,
  withFileLockSync,
  acquireSyncFileLock,
  withFileLockAsync,
  acquireFileLockAsync,
  parseLockFileMetadata
};
