'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const {
  MANIFEST_FILENAME,
  computeFileSha256Sync,
  scanDirectoryManifestSync,
  verifyDirectoryMatchesManifestSync,
  issueBatchConfirmToken,
  dispatchSessionBatchAction,
  verifyBackupIntegrityAsync,
  batchDeleteSessionsWithBackupAsync,
  undoBatchTransactionAsync
} = require('../lib/meter-session-batch');

function createSandbox(t, prefix = 'acv-async-batch-') {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(rootDir, 'state');
  const appDataDir = path.join(rootDir, 'appdata');
  const brainDir = path.join(appDataDir, 'brain');
  const project1Dir = path.join(rootDir, 'projects', 'alpha');
  const project2Dir = path.join(rootDir, 'projects', 'beta');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(project1Dir, { recursive: true });
  fs.mkdirSync(project2Dir, { recursive: true });
  t.after(() => {
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch { }
  });
  return {
    rootDir,
    stateDir,
    appDataDir,
    brainDir,
    project1Dir,
    project2Dir,
    opts: { stateDir, appDataDir, enforceSandbox: true }
  };
}

function seedSession(sandbox, sessionId, { payloadBytes = 0, label = 'test' } = {}) {
  const sessionDir = path.join(sandbox.brainDir, sessionId);
  const logsDir = path.join(sessionDir, '.system_generated', 'logs');
  const emptySubdir = path.join(sessionDir, 'empty_notes');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(emptySubdir, { recursive: true });

  const wsPath = path.join(sessionDir, 'workspace.json');
  fs.writeFileSync(
    wsPath,
    JSON.stringify({ sessionId, workspaceRoot: sandbox.project1Dir, label }, null, 2) + '\n',
    'utf8'
  );

  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  if (payloadBytes > 0) {
    // Deterministic pseudo-random buffer to avoid OS sparse-file shortcuts
    const chunk = crypto.createHash('sha256').update(`${sessionId}-${label}`).digest();
    const buf = Buffer.allocUnsafe(payloadBytes);
    for (let off = 0; off < payloadBytes; off += chunk.length) {
      chunk.copy(buf, off, 0, Math.min(chunk.length, payloadBytes - off));
    }
    fs.writeFileSync(transcriptPath, buf);
  } else {
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ role: 'user', content: `hello ${label}` })}\n`, 'utf8');
  }

  const artifactPath = path.join(sessionDir, 'artifact.bin');
  fs.writeFileSync(artifactPath, Buffer.from(`artifact-${sessionId}-${label}`, 'utf8'));

  const initialManifest = scanDirectoryManifestSync(sessionDir, fs, { ignoreAtomicTmp: true });
  return { sessionId, sessionDir, transcriptPath, artifactPath, wsPath, initialManifest };
}

async function measureEventLoopStall(asyncFn, intervalMs = 10) {
  let maxStallMs = 0;
  let ticks = 0;
  let lastTick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const delta = now - lastTick;
    const stall = Math.max(0, delta - intervalMs);
    if (stall > maxStallMs) maxStallMs = stall;
    ticks += 1;
    lastTick = now;
  }, intervalMs);

  const start = performance.now();
  try {
    const result = await asyncFn();
    const elapsedMs = performance.now() - start;
    return { result, maxStallMs, ticks, elapsedMs };
  } finally {
    clearInterval(timer);
  }
}

function createReadCountingFs(trackedPayloadRoot) {
  const normalizedRoot = path.resolve(trackedPayloadRoot);
  let asyncReadOpens = 0;
  let asyncBytesRead = 0;
  let syncPayloadOpens = 0;

  const isTrackedDataFile = (filePath) => {
    if (typeof filePath !== 'string') return false;
    const resolved = path.resolve(filePath);
    if (resolved.endsWith(MANIFEST_FILENAME) || resolved.endsWith('.json') || resolved.endsWith('.lock')) {
      return false;
    }
    return resolved.startsWith(normalizedRoot);
  };

  const spyFs = Object.create(fs);
  spyFs.openSync = (filePath, flags, mode) => {
    if (isTrackedDataFile(filePath) && (flags === 'r' || flags === undefined)) {
      syncPayloadOpens += 1;
    }
    return fs.openSync(filePath, flags, mode);
  };
  const spyPromises = Object.create(fs.promises);
  spyPromises.open = async (filePath, flags, mode) => {
    const fh = await fs.promises.open(filePath, flags, mode);
    if (isTrackedDataFile(filePath) && (flags === 'r' || flags === undefined)) {
      asyncReadOpens += 1;
      const origRead = fh.read.bind(fh);
      fh.read = async (...args) => {
        const res = await origRead(...args);
        if (res && typeof res.bytesRead === 'number') {
          asyncBytesRead += res.bytesRead;
        }
        return res;
      };
    }
    return fh;
  };
  Object.defineProperty(spyFs, 'promises', {
    value: spyPromises,
    enumerable: true,
    configurable: true
  });

  return {
    spyFs,
    reset() {
      asyncReadOpens = 0;
      asyncBytesRead = 0;
      syncPayloadOpens = 0;
    },
    getStats() {
      return { asyncReadOpens, asyncBytesRead, syncPayloadOpens };
    }
  };
}

test('async streaming pipeline: 40 sessions (160 MiB) delete & undo stay <25ms event-loop stall with <=2x read amplification', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-160m-');
  const SESSION_COUNT = 40;
  const PAYLOAD_BYTES_PER_SESSION = 4 * 1024 * 1024; // 4 MiB * 40 = 160 MiB
  const sessions = [];
  let totalTrackedBytes = 0;
  let totalTrackedFiles = 0;

  for (let i = 0; i < SESSION_COUNT; i += 1) {
    const hex = String(i + 1).padStart(12, '0');
    const sid = `a1000000-0000-4000-8000-${hex}`;
    const seeded = seedSession(sandbox, sid, {
      payloadBytes: PAYLOAD_BYTES_PER_SESSION,
      label: `bench-${i + 1}`
    });
    sessions.push(seeded);
    for (const f of seeded.initialManifest.files) {
      if (!f.relPath.endsWith('.json')) {
        totalTrackedBytes += f.size;
        totalTrackedFiles += 1;
      }
    }
  }

  const sessionIds = sessions.map((s) => s.sessionId);
  const tracker = createReadCountingFs(sandbox.rootDir);
  const confirmToken = issueBatchConfirmToken({ action: 'delete', sessionIds });

  const delBench = await measureEventLoopStall(() => dispatchSessionBatchAction({
    action: 'delete',
    sessionIds,
    confirmed: true,
    confirmToken
  }, { ...sandbox.opts, fs: tracker.spyFs }));

  assert.equal(delBench.result.ok, true);
  assert.equal(delBench.result.count, SESSION_COUNT);
  const delStats = tracker.getStats();
  const delReadAmp = delStats.asyncBytesRead / totalTrackedBytes;
  const delOpenAmp = delStats.asyncReadOpens / totalTrackedFiles;

  assert.equal(delStats.syncPayloadOpens, 0, 'async delete must not synchronously open session payload files');
  assert.ok(
    delReadAmp <= 2.001,
    `delete read amplification expected <= 2.00x, got ${delReadAmp.toFixed(3)}x (${delStats.asyncBytesRead}/${totalTrackedBytes})`
  );
  assert.ok(
    delOpenAmp <= 2.001,
    `delete open amplification expected <= 2.00x, got ${delOpenAmp.toFixed(3)}x (${delStats.asyncReadOpens}/${totalTrackedFiles})`
  );
  assert.ok(
    delBench.maxStallMs < 25,
    `delete max event-loop stall expected < 25 ms, got ${delBench.maxStallMs.toFixed(2)} ms (elapsed=${delBench.elapsedMs.toFixed(1)} ms)`
  );

  // Verify manifest schemaVersion & transcriptBrainIndex preserved
  const manifest = JSON.parse(fs.readFileSync(delBench.result.manifestPath, 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.sessions.length, SESSION_COUNT);
  assert.ok(manifest.transcriptBrainIndex[sessionIds[0]]?.transcriptSha256);

  // Verify source directories were deleted
  assert.equal(fs.existsSync(sessions[0].sessionDir), false);
  assert.equal(fs.existsSync(sessions[SESSION_COUNT - 1].sessionDir), false);

  // Now benchmark async undo on all 40 sessions (160 MiB)
  tracker.reset();
  const undoBench = await measureEventLoopStall(() => dispatchSessionBatchAction({
    action: 'undo',
    txId: delBench.result.txId
  }, { ...sandbox.opts, fs: tracker.spyFs }));

  assert.equal(undoBench.result.ok, true);
  assert.equal(undoBench.result.count, SESSION_COUNT);
  const undoStats = tracker.getStats();
  const undoReadAmp = undoStats.asyncBytesRead / totalTrackedBytes;
  const undoOpenAmp = undoStats.asyncReadOpens / totalTrackedFiles;

  assert.equal(undoStats.syncPayloadOpens, 0, 'async undo must not synchronously open session payload files');
  assert.ok(
    undoReadAmp <= 2.001,
    `undo read amplification expected <= 2.00x, got ${undoReadAmp.toFixed(3)}x (${undoStats.asyncBytesRead}/${totalTrackedBytes})`
  );
  assert.ok(
    undoOpenAmp <= 2.001,
    `undo open amplification expected <= 2.00x, got ${undoOpenAmp.toFixed(3)}x (${undoStats.asyncReadOpens}/${totalTrackedFiles})`
  );
  assert.ok(
    undoBench.maxStallMs < 25,
    `undo max event-loop stall expected < 25 ms, got ${undoBench.maxStallMs.toFixed(2)} ms (elapsed=${undoBench.elapsedMs.toFixed(1)} ms)`
  );

  // Spot-check byte-for-byte restoration on first, middle, and last sessions
  for (const idx of [0, 19, 39]) {
    const s = sessions[idx];
    verifyDirectoryMatchesManifestSync(s.sessionDir, s.initialManifest, fs);
  }
});

test('async integrity guards: staged corruption during after_backup_session and backup corruption before undo abort cleanly', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-corrupt-');
  const s1 = seedSession(sandbox, 'b1000001-1111-4111-8111-111111111111', { payloadBytes: 256 * 1024, label: 's1' });
  const s2 = seedSession(sandbox, 'b1000002-2222-4222-8222-222222222222', { payloadBytes: 256 * 1024, label: 's2' });

  // 1. Corrupt staged backup file during after_backup_session -> delete must abort with SHA256_INTEGRITY_MISMATCH
  const delToken1 = issueBatchConfirmToken({ action: 'delete', sessionIds: [s1.sessionId, s2.sessionId] });
  const corruptedDelete = await dispatchSessionBatchAction({
    action: 'delete',
    sessionIds: [s1.sessionId, s2.sessionId],
    confirmed: true,
    confirmToken: delToken1
  }, {
    ...sandbox.opts,
    faultHook({ phase, sessionId, destSessionDir }) {
      if (phase === 'after_backup_session' && sessionId === s1.sessionId) {
        const stagedTranscript = path.join(destSessionDir, '.system_generated', 'logs', 'transcript.jsonl');
        const fd = fs.openSync(stagedTranscript, 'r+');
        try {
          fs.writeSync(fd, Buffer.from([0xff, 0xfe, 0xfd, 0xfc]), 0, 4, 0);
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  });

  assert.equal(corruptedDelete.ok, false);
  assert.equal(corruptedDelete.code, 'SHA256_INTEGRITY_MISMATCH');
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);

  // 2. Delete cleanly, then corrupt backup file before undo -> undo must abort with SHA256_INTEGRITY_MISMATCH
  const delToken2 = issueBatchConfirmToken({ action: 'delete', sessionIds: [s1.sessionId] });
  const cleanDelete = await dispatchSessionBatchAction({
    action: 'delete',
    sessionIds: [s1.sessionId],
    confirmed: true,
    confirmToken: delToken2
  }, sandbox.opts);
  assert.equal(cleanDelete.ok, true);
  assert.equal(fs.existsSync(s1.sessionDir), false);

  const verifyBefore = await dispatchSessionBatchAction({
    action: 'verify_backup',
    txId: cleanDelete.txId
  }, sandbox.opts);
  assert.equal(verifyBefore.ok, true);
  assert.equal(verifyBefore.verifiedFileCount, s1.initialManifest.fileCount);

  const backupTranscript = path.join(cleanDelete.backupDir, 'files', s1.sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  const fd = fs.openSync(backupTranscript, 'r+');
  try {
    fs.writeSync(fd, Buffer.from([0xde, 0xad, 0xbe, 0xef]), 0, 4, 16);
  } finally {
    fs.closeSync(fd);
  }

  const corruptedUndo = await dispatchSessionBatchAction({
    action: 'undo',
    txId: cleanDelete.txId
  }, sandbox.opts);
  assert.equal(corruptedUndo.ok, false);
  assert.equal(corruptedUndo.code, 'SHA256_INTEGRITY_MISMATCH');
  assert.equal(fs.existsSync(s1.sessionDir), false, 'target session dir must remain untouched when backup is corrupted');
});

test('async rollback: before_delete_session fault rolls back previously deleted sessions with verified SHA-256 checksums', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-rollback-');
  const s1 = seedSession(sandbox, 'c1000001-1111-4111-8111-111111111111', { payloadBytes: 128 * 1024, label: 'rb1' });
  const s2 = seedSession(sandbox, 'c1000002-2222-4222-8222-222222222222', { payloadBytes: 128 * 1024, label: 'rb2' });
  const s3 = seedSession(sandbox, 'c1000003-3333-4333-8333-333333333333', { payloadBytes: 128 * 1024, label: 'rb3' });

  const sessionIds = [s1.sessionId, s2.sessionId, s3.sessionId];
  const token = issueBatchConfirmToken({ action: 'delete', sessionIds });

  const res = await dispatchSessionBatchAction({
    action: 'delete',
    sessionIds,
    confirmed: true,
    confirmToken: token
  }, {
    ...sandbox.opts,
    faultHook({ phase, sessionId }) {
      if (phase === 'before_delete_session' && sessionId === s2.sessionId) {
        const err = new Error('Simulated EBUSY on second session');
        err.code = 'EBUSY';
        throw err;
      }
    }
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'EBUSY');
  assert.equal(res.rolledBack, true);
  assert.equal(res.failedSessionId, s2.sessionId);
  assert.deepEqual(res.rolledBackSessionIds, [s1.sessionId]);
  assert.equal(res.rollbackVerifiedFiles, s1.initialManifest.fileCount);

  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s3.sessionDir, s3.initialManifest, fs);
});

test('async fallback: custom sync-only options.fs without fs.promises falls back cleanly to sync path', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-fallback-');
  const s1 = seedSession(sandbox, 'd1000001-1111-4111-8111-111111111111', { payloadBytes: 32 * 1024, label: 'syncfb' });

  // Build a sync-only fs wrapper that explicitly lacks fs.promises
  const syncOnlyFs = {};
  for (const key of Object.keys(fs)) {
    if (key === 'promises') continue;
    const val = fs[key];
    syncOnlyFs[key] = typeof val === 'function' ? val.bind(fs) : val;
  }

  const token = issueBatchConfirmToken({ action: 'delete', sessionIds: [s1.sessionId] });
  const delRes = await batchDeleteSessionsWithBackupAsync({
    sessionIds: [s1.sessionId],
    confirmed: true,
    confirmToken: token
  }, { ...sandbox.opts, fs: syncOnlyFs });
  assert.equal(delRes.ok, true);
  assert.equal(fs.existsSync(s1.sessionDir), false);

  const verifyRes = await verifyBackupIntegrityAsync(delRes.txId, { ...sandbox.opts, fs: syncOnlyFs });
  assert.equal(verifyRes.ok, true);
  assert.equal(verifyRes.verifiedFileCount, s1.initialManifest.fileCount);

  const undoRes = await undoBatchTransactionAsync(delRes.txId, { ...sandbox.opts, fs: syncOnlyFs });
  assert.equal(undoRes.ok, true);
  assert.equal(fs.existsSync(s1.sessionDir), true);
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  assert.equal(
    computeFileSha256Sync(s1.transcriptPath).sha256,
    s1.initialManifest.files.find((f) => f.relPath === '.system_generated/logs/transcript.jsonl').sha256
  );
});
