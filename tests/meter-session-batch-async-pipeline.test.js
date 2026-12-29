'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const {
  BATCH_META_FILENAME,
  USER_TAGS_FILENAME,
  MANIFEST_FILENAME,
  computeFileSha256Sync,
  scanDirectoryManifestSync,
  verifyDirectoryMatchesManifestSync,
  issueBatchConfirmToken,
  dispatchSessionBatchAction,
  getSessionBatchState,
  verifyBackupIntegrityAsync,
  batchDeleteSessionsWithBackupAsync,
  batchExportSessions,
  batchUpdateTags,
  undoBatchTransaction,
  undoBatchTransactionAsync
} = require('../lib/meter-session-batch');
const {
  createSessionSearchDispatcher,
  dispatchSessionTagsAction
} = require('../lib/meter-session-search-index');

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
    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch {}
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
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ role: 'user', content: `hello ${label}` })}\n`,
      'utf8'
    );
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
    if (
      resolved.endsWith(MANIFEST_FILENAME) ||
      resolved.endsWith('.json') ||
      resolved.endsWith('.lock')
    ) {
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

  const delBench = await measureEventLoopStall(() =>
    dispatchSessionBatchAction(
      {
        action: 'delete',
        sessionIds,
        confirmed: true,
        confirmToken
      },
      { ...sandbox.opts, fs: tracker.spyFs }
    )
  );

  assert.equal(delBench.result.ok, true);
  assert.equal(delBench.result.count, SESSION_COUNT);
  const delStats = tracker.getStats();
  const delReadAmp = delStats.asyncBytesRead / totalTrackedBytes;
  const delOpenAmp = delStats.asyncReadOpens / totalTrackedFiles;

  assert.equal(
    delStats.syncPayloadOpens,
    0,
    'async delete must not synchronously open session payload files'
  );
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
  const undoBench = await measureEventLoopStall(() =>
    dispatchSessionBatchAction(
      {
        action: 'undo',
        txId: delBench.result.txId
      },
      { ...sandbox.opts, fs: tracker.spyFs }
    )
  );

  assert.equal(undoBench.result.ok, true);
  assert.equal(undoBench.result.count, SESSION_COUNT);
  const undoStats = tracker.getStats();
  const undoReadAmp = undoStats.asyncBytesRead / totalTrackedBytes;
  const undoOpenAmp = undoStats.asyncReadOpens / totalTrackedFiles;

  assert.equal(
    undoStats.syncPayloadOpens,
    0,
    'async undo must not synchronously open session payload files'
  );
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
  const s1 = seedSession(sandbox, 'b1000001-1111-4111-8111-111111111111', {
    payloadBytes: 256 * 1024,
    label: 's1'
  });
  const s2 = seedSession(sandbox, 'b1000002-2222-4222-8222-222222222222', {
    payloadBytes: 256 * 1024,
    label: 's2'
  });

  // 1. Corrupt staged backup file during after_backup_session -> delete must abort with BACKUP_VERIFY_FAILED_ABORT_DELETE
  const delToken1 = issueBatchConfirmToken({
    action: 'delete',
    sessionIds: [s1.sessionId, s2.sessionId]
  });
  const corruptedDelete = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds: [s1.sessionId, s2.sessionId],
      confirmed: true,
      confirmToken: delToken1
    },
    {
      ...sandbox.opts,
      faultHook({ phase, sessionId, destSessionDir }) {
        if (phase === 'after_backup_session' && sessionId === s1.sessionId) {
          const stagedTranscript = path.join(
            destSessionDir,
            '.system_generated',
            'logs',
            'transcript.jsonl'
          );
          const fd = fs.openSync(stagedTranscript, 'r+');
          try {
            fs.writeSync(fd, Buffer.from([0xff, 0xfe, 0xfd, 0xfc]), 0, 4, 0);
          } finally {
            fs.closeSync(fd);
          }
        }
      }
    }
  );

  assert.equal(corruptedDelete.ok, false);
  assert.equal(corruptedDelete.code, 'BACKUP_VERIFY_FAILED_ABORT_DELETE');
  assert.match(String(corruptedDelete.error || ''), /SHA-256/i);
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);

  // 2. Delete cleanly, then corrupt backup file before undo -> undo must abort with SHA256_INTEGRITY_MISMATCH
  const delToken2 = issueBatchConfirmToken({ action: 'delete', sessionIds: [s1.sessionId] });
  const cleanDelete = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds: [s1.sessionId],
      confirmed: true,
      confirmToken: delToken2
    },
    sandbox.opts
  );
  assert.equal(cleanDelete.ok, true);
  assert.equal(fs.existsSync(s1.sessionDir), false);

  const verifyBefore = await dispatchSessionBatchAction(
    {
      action: 'verify_backup',
      txId: cleanDelete.txId
    },
    sandbox.opts
  );
  assert.equal(verifyBefore.ok, true);
  assert.equal(verifyBefore.verifiedFileCount, s1.initialManifest.fileCount);

  const backupTranscript = path.join(
    cleanDelete.backupDir,
    'files',
    s1.sessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const fd = fs.openSync(backupTranscript, 'r+');
  try {
    fs.writeSync(fd, Buffer.from([0xde, 0xad, 0xbe, 0xef]), 0, 4, 16);
  } finally {
    fs.closeSync(fd);
  }

  const corruptedUndo = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: cleanDelete.txId
    },
    sandbox.opts
  );
  assert.equal(corruptedUndo.ok, false);
  assert.equal(corruptedUndo.code, 'SHA256_INTEGRITY_MISMATCH');
  assert.equal(
    fs.existsSync(s1.sessionDir),
    false,
    'target session dir must remain untouched when backup is corrupted'
  );
});

test('async rollback: before_delete_session fault rolls back previously deleted sessions with verified SHA-256 checksums', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-rollback-');
  const s1 = seedSession(sandbox, 'c1000001-1111-4111-8111-111111111111', {
    payloadBytes: 128 * 1024,
    label: 'rb1'
  });
  const s2 = seedSession(sandbox, 'c1000002-2222-4222-8222-222222222222', {
    payloadBytes: 128 * 1024,
    label: 'rb2'
  });
  const s3 = seedSession(sandbox, 'c1000003-3333-4333-8333-333333333333', {
    payloadBytes: 128 * 1024,
    label: 'rb3'
  });

  const sessionIds = [s1.sessionId, s2.sessionId, s3.sessionId];
  const token = issueBatchConfirmToken({ action: 'delete', sessionIds });

  const res = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds,
      confirmed: true,
      confirmToken: token
    },
    {
      ...sandbox.opts,
      faultHook({ phase, sessionId }) {
        if (phase === 'before_delete_session' && sessionId === s2.sessionId) {
          const err = new Error('Simulated EBUSY on second session');
          err.code = 'EBUSY';
          throw err;
        }
      }
    }
  );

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
  const s1 = seedSession(sandbox, 'd1000001-1111-4111-8111-111111111111', {
    payloadBytes: 32 * 1024,
    label: 'syncfb'
  });

  // Build a sync-only fs wrapper that explicitly lacks fs.promises
  const syncOnlyFs = {};
  for (const key of Object.keys(fs)) {
    if (key === 'promises') continue;
    const val = fs[key];
    syncOnlyFs[key] = typeof val === 'function' ? val.bind(fs) : val;
  }

  const token = issueBatchConfirmToken({ action: 'delete', sessionIds: [s1.sessionId] });
  const delRes = await batchDeleteSessionsWithBackupAsync(
    {
      sessionIds: [s1.sessionId],
      confirmed: true,
      confirmToken: token
    },
    { ...sandbox.opts, fs: syncOnlyFs }
  );
  assert.equal(delRes.ok, true);
  assert.equal(fs.existsSync(s1.sessionDir), false);

  const verifyRes = await verifyBackupIntegrityAsync(delRes.txId, {
    ...sandbox.opts,
    fs: syncOnlyFs
  });
  assert.equal(verifyRes.ok, true);
  assert.equal(verifyRes.verifiedFileCount, s1.initialManifest.fileCount);

  const undoRes = await undoBatchTransactionAsync(delRes.txId, { ...sandbox.opts, fs: syncOnlyFs });
  assert.equal(undoRes.ok, true);
  assert.equal(fs.existsSync(s1.sessionDir), true);
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  assert.equal(
    computeFileSha256Sync(s1.transcriptPath).sha256,
    s1.initialManifest.files.find((f) => f.relPath === '.system_generated/logs/transcript.jsonl')
      .sha256
  );
});

test('async undo atomicity: corrupting only second backup leaves all live directories and metadata untouched', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-undo-2nd-corrupt-');
  const s1 = seedSession(sandbox, 'e1000001-1111-4111-8111-111111111111', {
    payloadBytes: 64 * 1024,
    label: 'u1'
  });
  const s2 = seedSession(sandbox, 'e1000002-2222-4222-8222-222222222222', {
    payloadBytes: 64 * 1024,
    label: 'u2'
  });
  const sessionIds = [s1.sessionId, s2.sessionId];

  // Seed metadata & tags before delete
  const pinRes = await dispatchSessionBatchAction({ action: 'pin', sessionIds }, sandbox.opts);
  assert.equal(pinRes.ok, true);
  const tagRes = await dispatchSessionBatchAction(
    { action: 'update_tags', sessionIds, addTags: ['important'] },
    sandbox.opts
  );
  assert.equal(tagRes.ok, true);

  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds });
  const delRes = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds,
      confirmed: true,
      confirmToken: delToken
    },
    sandbox.opts
  );
  assert.equal(delRes.ok, true);
  assert.equal(fs.existsSync(s1.sessionDir), false);
  assert.equal(fs.existsSync(s2.sessionDir), false);

  // Corrupt ONLY the second session's backup
  const backup2Transcript = path.join(
    delRes.backupDir,
    'files',
    s2.sessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  const fd = fs.openSync(backup2Transcript, 'r+');
  try {
    fs.writeSync(fd, Buffer.from([0xba, 0xad, 0xf0, 0x0d]), 0, 4, 8);
  } finally {
    fs.closeSync(fd);
  }

  const undoRes = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: delRes.txId
    },
    sandbox.opts
  );

  assert.equal(undoRes.ok, false);
  assert.equal(undoRes.code, 'SHA256_INTEGRITY_MISMATCH');
  assert.equal(
    fs.existsSync(s1.sessionDir),
    false,
    'first session dir must NOT be restored when second backup is corrupted'
  );
  assert.equal(fs.existsSync(s2.sessionDir), false, 'second session dir must remain absent');

  const leftoverEntries = fs.readdirSync(sandbox.brainDir);
  assert.deepEqual(
    leftoverEntries,
    [],
    'no leftover staging or swap directories may remain after aborted undo'
  );

  const state = getSessionBatchState(sandbox.opts);
  assert.equal(state.sessions[s1.sessionId], undefined);
  assert.equal(state.sessions[s2.sessionId], undefined);
  assert.equal(state.userTags[s1.sessionId], undefined);
  assert.equal(state.userTags[s2.sessionId], undefined);
  const txRec = state.transactions.find((tx) => tx.txId === delRes.txId);
  assert.ok(txRec);
  assert.equal(txRec.undoneAt, null);

  const manifest = JSON.parse(fs.readFileSync(delRes.manifestPath, 'utf8'));
  assert.equal(manifest.undoneAt || null, null);
});

test('async undo commit failure: mid-swap rename error rolls back already-placed live directory and keeps metadata unchanged', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-undo-swap-fail-');
  const s1 = seedSession(sandbox, 'f1000001-1111-4111-8111-111111111111', {
    payloadBytes: 32 * 1024,
    label: 'sw1'
  });
  const s2 = seedSession(sandbox, 'f1000002-2222-4222-8222-222222222222', {
    payloadBytes: 32 * 1024,
    label: 'sw2'
  });
  const sessionIds = [s1.sessionId, s2.sessionId];

  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds });
  const delRes = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds,
      confirmed: true,
      confirmToken: delToken
    },
    sandbox.opts
  );
  assert.equal(delRes.ok, true);

  // Inject EIO when renaming staged s2 into its live directory (after s1 has already been renamed!)
  const failingFs = Object.create(fs);
  const failingPromises = Object.create(fs.promises);
  failingPromises.rename = async (src, dest) => {
    if (path.resolve(dest) === path.resolve(s2.sessionDir)) {
      const err = new Error('Simulated rename failure on second session during undo commit');
      err.code = 'EIO';
      throw err;
    }
    return fs.promises.rename(src, dest);
  };
  Object.defineProperty(failingFs, 'promises', {
    value: failingPromises,
    enumerable: true,
    configurable: true
  });

  const undoRes = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: delRes.txId
    },
    { ...sandbox.opts, fs: failingFs }
  );

  assert.equal(undoRes.ok, false);
  assert.equal(undoRes.code, 'EIO');
  assert.equal(undoRes.rolledBack, true);
  assert.equal(
    fs.existsSync(s1.sessionDir),
    false,
    'first session dir must be rolled back after second session rename fails'
  );
  assert.equal(fs.existsSync(s2.sessionDir), false, 'second session dir must remain absent');
  assert.deepEqual(
    fs.readdirSync(sandbox.brainDir),
    [],
    'no leftover staging or swap directories may remain'
  );

  const state = getSessionBatchState(sandbox.opts);
  const txRec = state.transactions.find((tx) => tx.txId === delRes.txId);
  assert.ok(txRec);
  assert.equal(txRec.undoneAt, null);

  // A subsequent clean undo must still succeed completely
  const retryUndo = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: delRes.txId
    },
    sandbox.opts
  );
  assert.equal(retryUndo.ok, true);
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);
});

test('async undo commit failure: manifest write error rolls back both live directories and metadata together (delete & migrate)', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-undo-meta-fail-');
  const s1 = seedSession(sandbox, 'f2000001-1111-4111-8111-111111111111', {
    payloadBytes: 32 * 1024,
    label: 'mf1'
  });
  const s2 = seedSession(sandbox, 'f2000002-2222-4222-8222-222222222222', {
    payloadBytes: 32 * 1024,
    label: 'mf2'
  });
  const sessionIds = [s1.sessionId, s2.sessionId];

  // 1. Test delete -> undo where manifest.json write fails AFTER live dirs & batchMeta/tags were mutated
  assert.equal(
    (await dispatchSessionBatchAction({ action: 'pin', sessionIds }, sandbox.opts)).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds, addTags: ['keep-me'] },
        sandbox.opts
      )
    ).ok,
    true
  );

  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds });
  const delRes = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds,
      confirmed: true,
      confirmToken: delToken
    },
    sandbox.opts
  );
  assert.equal(delRes.ok, true);

  const manifestFailFs = Object.create(fs);
  manifestFailFs.renameSync = (src, dest) => {
    if (path.resolve(dest) === path.resolve(delRes.manifestPath)) {
      const err = new Error('Simulated manifest write failure during undo commit');
      err.code = 'EIO';
      throw err;
    }
    return fs.renameSync(src, dest);
  };

  const failedUndo = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: delRes.txId
    },
    { ...sandbox.opts, fs: manifestFailFs }
  );

  assert.equal(failedUndo.ok, false);
  assert.equal(failedUndo.code, 'EIO');
  assert.equal(failedUndo.rolledBack, true);
  assert.equal(fs.existsSync(s1.sessionDir), false, 's1 dir must be rolled back when commit fails');
  assert.equal(fs.existsSync(s2.sessionDir), false, 's2 dir must be rolled back when commit fails');
  assert.deepEqual(fs.readdirSync(sandbox.brainDir), [], 'no leftover staging or swap dirs');

  const stateAfterFail = getSessionBatchState(sandbox.opts);
  assert.equal(
    stateAfterFail.sessions[s1.sessionId],
    undefined,
    's1 metadata must be rolled back to deleted state'
  );
  assert.equal(
    stateAfterFail.sessions[s2.sessionId],
    undefined,
    's2 metadata must be rolled back to deleted state'
  );
  assert.equal(
    stateAfterFail.userTags[s1.sessionId],
    undefined,
    's1 tags must be rolled back to deleted state'
  );
  assert.equal(
    stateAfterFail.userTags[s2.sessionId],
    undefined,
    's2 tags must be rolled back to deleted state'
  );
  assert.equal(stateAfterFail.transactions.find((tx) => tx.txId === delRes.txId)?.undoneAt, null);

  // Clean undo succeeds after rollback
  const cleanUndo = await dispatchSessionBatchAction(
    { action: 'undo', txId: delRes.txId },
    sandbox.opts
  );
  assert.equal(cleanUndo.ok, true);
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);

  // 2. Test migrate (existing live dirs swapped to prevSwapDir) -> undo where manifest.json write fails
  const migToken = issueBatchConfirmToken({
    action: 'migrate_project',
    sessionIds,
    targetProject: sandbox.project2Dir
  });
  const migRes = await dispatchSessionBatchAction(
    {
      action: 'migrate',
      sessionIds,
      targetProject: sandbox.project2Dir,
      targetProjectName: 'beta',
      confirmed: true,
      confirmToken: migToken
    },
    sandbox.opts
  );
  assert.equal(migRes.ok, true);
  const migratedS1Manifest = scanDirectoryManifestSync(s1.sessionDir, fs, {
    ignoreAtomicTmp: true
  });
  const migratedS2Manifest = scanDirectoryManifestSync(s2.sessionDir, fs, {
    ignoreAtomicTmp: true
  });

  const migManifestFailFs = Object.create(fs);
  migManifestFailFs.renameSync = (src, dest) => {
    if (path.resolve(dest) === path.resolve(migRes.manifestPath)) {
      const err = new Error('Simulated manifest write failure during migrate undo commit');
      err.code = 'EIO';
      throw err;
    }
    return fs.renameSync(src, dest);
  };

  const failedMigUndo = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: migRes.txId
    },
    { ...sandbox.opts, fs: migManifestFailFs }
  );

  assert.equal(failedMigUndo.ok, false);
  assert.equal(failedMigUndo.code, 'EIO');
  assert.equal(failedMigUndo.rolledBack, true);

  // Live dirs must be swapped back to their migrated project2Dir state
  verifyDirectoryMatchesManifestSync(s1.sessionDir, migratedS1Manifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, migratedS2Manifest, fs);
  const migStateAfterFail = getSessionBatchState(sandbox.opts);
  assert.equal(migStateAfterFail.workspaceMap[s1.sessionId]?.workspaceRoot, sandbox.project2Dir);
  assert.equal(migStateAfterFail.workspaceMap[s2.sessionId]?.workspaceRoot, sandbox.project2Dir);
  assert.equal(
    migStateAfterFail.transactions.find((tx) => tx.txId === migRes.txId)?.undoneAt,
    null
  );

  // Clean undo of migrate now restores original project1Dir files and metadata
  const cleanMigUndo = await dispatchSessionBatchAction(
    { action: 'undo', txId: migRes.txId },
    sandbox.opts
  );
  assert.equal(cleanMigUndo.ok, true);
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);
});

function flipSameLengthBytes(filePath) {
  const beforeSize = fs.statSync(filePath).size;
  const sample = Buffer.alloc(16);
  const fd = fs.openSync(filePath, 'r+');
  try {
    const bytesRead = fs.readSync(fd, sample, 0, sample.length, 0);
    assert.ok(bytesRead > 0);
    for (let i = 0; i < bytesRead; i += 1) {
      sample[i] ^= 0xff;
    }
    fs.writeSync(fd, sample, 0, bytesRead, 0);
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(
    fs.statSync(filePath).size,
    beforeSize,
    'corrupted file must keep exact same byte length'
  );
}

test('async pre-delete verification (delete): corrupting first staged backup during second session after_backup_session aborts delete while retaining both originals', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-cross-session-delete-');
  const s1 = seedSession(sandbox, 'f3000001-1111-4111-8111-111111111111', {
    payloadBytes: 64 * 1024,
    label: 'cs-del-1'
  });
  const s2 = seedSession(sandbox, 'f3000002-2222-4222-8222-222222222222', {
    payloadBytes: 64 * 1024,
    label: 'cs-del-2'
  });
  const sessionIds = [s1.sessionId, s2.sessionId];

  let firstStagedDir = null;
  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds });
  const delRes = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds,
      confirmed: true,
      confirmToken: delToken
    },
    {
      ...sandbox.opts,
      faultHook({ phase, sessionId, destSessionDir }) {
        if (phase === 'after_backup_session' && sessionId === s1.sessionId) {
          firstStagedDir = destSessionDir;
        } else if (phase === 'after_backup_session' && sessionId === s2.sessionId) {
          assert.ok(firstStagedDir, 'first staged backup dir must have been captured');
          flipSameLengthBytes(
            path.join(firstStagedDir, '.system_generated', 'logs', 'transcript.jsonl')
          );
        }
      }
    }
  );

  assert.equal(delRes.ok, false);
  assert.equal(delRes.code, 'BACKUP_VERIFY_FAILED_ABORT_DELETE');
  assert.match(String(delRes.error || ''), /SHA-256/i);
  assert.equal(
    fs.existsSync(s1.sessionDir),
    true,
    'first original session must survive aborted delete'
  );
  assert.equal(
    fs.existsSync(s2.sessionDir),
    true,
    'second original session must survive aborted delete'
  );
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);
  const stateAfterDelAbort = getSessionBatchState(sandbox.opts);
  assert.equal(
    stateAfterDelAbort.transactions.some((tx) => tx.txId === delRes.txId),
    false
  );
});

test('async pre-delete verification (archive_cleanup): corrupting first staged backup during second session after_backup_session aborts archive_cleanup while retaining both originals', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-cross-session-archive-');
  const s1 = seedSession(sandbox, 'f4000001-1111-4111-8111-111111111111', {
    payloadBytes: 64 * 1024,
    label: 'cs-arch-1'
  });
  const s2 = seedSession(sandbox, 'f4000002-2222-4222-8222-222222222222', {
    payloadBytes: 64 * 1024,
    label: 'cs-arch-2'
  });
  const sessionIds = [s1.sessionId, s2.sessionId];

  let firstStagedDir = null;
  const archToken = issueBatchConfirmToken({ action: 'archive_cleanup', sessionIds });
  const archRes = await dispatchSessionBatchAction(
    {
      action: 'archive_cleanup',
      sessionIds,
      confirmed: true,
      confirmToken: archToken
    },
    {
      ...sandbox.opts,
      faultHook({ phase, sessionId, destSessionDir }) {
        if (phase === 'after_backup_session' && sessionId === s1.sessionId) {
          firstStagedDir = destSessionDir;
        } else if (phase === 'after_backup_session' && sessionId === s2.sessionId) {
          assert.ok(firstStagedDir, 'first staged backup dir must have been captured');
          flipSameLengthBytes(
            path.join(firstStagedDir, '.system_generated', 'logs', 'transcript.jsonl')
          );
        }
      }
    }
  );

  assert.equal(archRes.ok, false);
  assert.equal(archRes.code, 'BACKUP_VERIFY_FAILED_ABORT_ARCHIVE_CLEANUP');
  assert.match(String(archRes.error || ''), /SHA-256/i);
  assert.equal(
    fs.existsSync(s1.sessionDir),
    true,
    'first original session must survive aborted archive_cleanup'
  );
  assert.equal(
    fs.existsSync(s2.sessionDir),
    true,
    'second original session must survive aborted archive_cleanup'
  );
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);
  const stateAfterArchAbort = getSessionBatchState(sandbox.opts);
  assert.equal(stateAfterArchAbort.sessions[s1.sessionId]?.archived || false, false);
  assert.equal(stateAfterArchAbort.sessions[s2.sessionId]?.archived || false, false);
  assert.equal(
    stateAfterArchAbort.transactions.some((tx) => tx.txId === archRes.txId),
    false
  );
});

test('async pre-delete verification (migrate): corrupting first staged backup during second session after_backup_session aborts migrate while retaining both originals', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-cross-session-migrate-');
  const s1 = seedSession(sandbox, 'f5000001-1111-4111-8111-111111111111', {
    payloadBytes: 64 * 1024,
    label: 'cs-mig-1'
  });
  const s2 = seedSession(sandbox, 'f5000002-2222-4222-8222-222222222222', {
    payloadBytes: 64 * 1024,
    label: 'cs-mig-2'
  });
  const sessionIds = [s1.sessionId, s2.sessionId];

  let firstStagedDir = null;
  const migToken = issueBatchConfirmToken({
    action: 'migrate_project',
    sessionIds,
    targetProject: sandbox.project2Dir
  });
  const migRes = await dispatchSessionBatchAction(
    {
      action: 'migrate',
      sessionIds,
      targetProject: sandbox.project2Dir,
      targetProjectName: 'beta',
      confirmed: true,
      confirmToken: migToken
    },
    {
      ...sandbox.opts,
      faultHook({ phase, sessionId, destSessionDir }) {
        if (phase === 'after_backup_session' && sessionId === s1.sessionId) {
          firstStagedDir = destSessionDir;
        } else if (phase === 'after_backup_session' && sessionId === s2.sessionId) {
          assert.ok(firstStagedDir, 'first staged backup dir must have been captured');
          flipSameLengthBytes(
            path.join(firstStagedDir, '.system_generated', 'logs', 'transcript.jsonl')
          );
        }
      }
    }
  );

  assert.equal(migRes.ok, false);
  assert.equal(migRes.code, 'SHA256_INTEGRITY_MISMATCH');
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);
});

test('async zero-sync-fs guard: delete and undo with metadata/tags/manifest perform zero synchronous fs calls', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-zero-sync-fs-');
  const s1 = seedSession(sandbox, 'f6000001-1111-4111-8111-111111111111', {
    payloadBytes: 64 * 1024,
    label: 'zs1'
  });
  const s2 = seedSession(sandbox, 'f6000002-2222-4222-8222-222222222222', {
    payloadBytes: 64 * 1024,
    label: 'zs2'
  });
  const sessionIds = [s1.sessionId, s2.sessionId];

  assert.equal(
    (await dispatchSessionBatchAction({ action: 'pin', sessionIds }, sandbox.opts)).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds, addTags: ['zero-sync'] },
        sandbox.opts
      )
    ).ok,
    true
  );

  const trackedMethods = [
    'existsSync',
    'realpathSync',
    'lstatSync',
    'statSync',
    'openSync',
    'readFileSync',
    'writeFileSync',
    'renameSync',
    'mkdirSync'
  ];
  const originals = {};
  const origRealpathNative = fs.realpathSync.native;
  const counts = {};
  const resetCounts = () => {
    for (const k of Object.keys(counts)) delete counts[k];
  };

  for (const name of trackedMethods) {
    originals[name] = fs[name];
    fs[name] = (...args) => {
      counts[name] = (counts[name] || 0) + 1;
      return originals[name].apply(fs, args);
    };
  }
  if (typeof origRealpathNative === 'function') {
    fs.realpathSync.native = (...args) => {
      counts['realpathSync.native'] = (counts['realpathSync.native'] || 0) + 1;
      return origRealpathNative.apply(fs, args);
    };
  }

  try {
    const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds });
    resetCounts();
    const delRes = await dispatchSessionBatchAction(
      {
        action: 'delete',
        sessionIds,
        confirmed: true,
        confirmToken: delToken
      },
      sandbox.opts
    );
    assert.equal(delRes.ok, true);
    assert.deepEqual(
      counts,
      {},
      `async delete must make 0 synchronous fs calls, got ${JSON.stringify(counts)}`
    );

    resetCounts();
    const undoRes = await dispatchSessionBatchAction(
      {
        action: 'undo',
        txId: delRes.txId
      },
      sandbox.opts
    );
    assert.equal(undoRes.ok, true);
    assert.deepEqual(
      counts,
      {},
      `async undo must make 0 synchronous fs calls, got ${JSON.stringify(counts)}`
    );
  } finally {
    for (const name of trackedMethods) {
      fs[name] = originals[name];
    }
    if (typeof origRealpathNative === 'function') {
      fs.realpathSync.native = origRealpathNative;
    }
  }

  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);
  const state = getSessionBatchState(sandbox.opts);
  assert.equal(state.sessions[s1.sessionId]?.pinned, true);
  assert.deepEqual(state.userTags[s1.sessionId], ['zero-sync']);
});

test('async undo commit failure (promises.rename): async manifest write error rolls back both live directories and metadata together', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-undo-async-manifest-fail-');
  const s1 = seedSession(sandbox, 'f7000001-1111-4111-8111-111111111111', {
    payloadBytes: 32 * 1024,
    label: 'amf1'
  });
  const s2 = seedSession(sandbox, 'f7000002-2222-4222-8222-222222222222', {
    payloadBytes: 32 * 1024,
    label: 'amf2'
  });
  const sessionIds = [s1.sessionId, s2.sessionId];

  assert.equal(
    (await dispatchSessionBatchAction({ action: 'pin', sessionIds }, sandbox.opts)).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds, addTags: ['async-rb'] },
        sandbox.opts
      )
    ).ok,
    true
  );

  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds });
  const delRes = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds,
      confirmed: true,
      confirmToken: delToken
    },
    sandbox.opts
  );
  assert.equal(delRes.ok, true);

  const asyncManifestFailFs = Object.create(fs);
  const asyncManifestFailPromises = Object.create(fs.promises);
  asyncManifestFailPromises.rename = async (src, dest) => {
    if (path.resolve(dest) === path.resolve(delRes.manifestPath)) {
      const err = new Error('Simulated async manifest rename failure during undo commit');
      err.code = 'EIO';
      throw err;
    }
    return fs.promises.rename(src, dest);
  };
  Object.defineProperty(asyncManifestFailFs, 'promises', {
    value: asyncManifestFailPromises,
    enumerable: true,
    configurable: true
  });

  const failedUndo = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: delRes.txId
    },
    { ...sandbox.opts, fs: asyncManifestFailFs }
  );

  assert.equal(failedUndo.ok, false);
  assert.equal(failedUndo.code, 'EIO');
  assert.equal(failedUndo.rolledBack, true);
  assert.equal(
    fs.existsSync(s1.sessionDir),
    false,
    's1 dir must be rolled back on async manifest write failure'
  );
  assert.equal(
    fs.existsSync(s2.sessionDir),
    false,
    's2 dir must be rolled back on async manifest write failure'
  );
  assert.deepEqual(fs.readdirSync(sandbox.brainDir), [], 'no leftover staging or swap dirs');

  const stateAfterFail = getSessionBatchState(sandbox.opts);
  assert.equal(stateAfterFail.sessions[s1.sessionId], undefined);
  assert.equal(stateAfterFail.userTags[s1.sessionId], undefined);
  assert.equal(stateAfterFail.transactions.find((tx) => tx.txId === delRes.txId)?.undoneAt, null);

  const retryUndo = await dispatchSessionBatchAction(
    { action: 'undo', txId: delRes.txId },
    sandbox.opts
  );
  assert.equal(retryUndo.ok, true);
  verifyDirectoryMatchesManifestSync(s1.sessionDir, s1.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(s2.sessionDir, s2.initialManifest, fs);
});

test('concurrent batch delete + dispatchSessionTagsAction on shared stateDir coordinate asynchronously without stalling the event loop', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-concurrent-tags-');
  const sA = seedSession(sandbox, 'f8000001-1111-4111-8111-111111111111', {
    payloadBytes: 32 * 1024,
    label: 'concA'
  });
  const sB = seedSession(sandbox, 'f8000002-2222-4222-8222-222222222222', {
    payloadBytes: 32 * 1024,
    label: 'concB'
  });

  assert.equal(
    (
      await dispatchSessionBatchAction(
        {
          action: 'update_tags',
          sessionIds: [sA.sessionId],
          addTags: ['tag-a']
        },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        {
          action: 'update_tags',
          sessionIds: [sB.sessionId],
          addTags: ['tag-b']
        },
        sandbox.opts
      )
    ).ok,
    true
  );

  const tagsFilePath = path.resolve(path.join(sandbox.stateDir, USER_TAGS_FILENAME));
  const tagsLockPath = `${tagsFilePath}.lock`;
  let scheduled = false;
  let tagActionPromise = null;

  const coordFs = Object.create(fs);
  const coordPromises = Object.create(fs.promises);
  coordPromises.readFile = async (targetPath, ...args) => {
    if (
      !scheduled &&
      path.resolve(String(targetPath)) === tagsFilePath &&
      fs.existsSync(tagsLockPath)
    ) {
      scheduled = true;
      tagActionPromise = new Promise((resolve, reject) => {
        setImmediate(() => {
          dispatchSessionTagsAction(
            { action: 'add', sessionId: sB.sessionId, tag: 'kept' },
            { stateDir: sandbox.stateDir, autoIndex: false }
          ).then(resolve, reject);
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return fs.promises.readFile(targetPath, ...args);
  };
  Object.defineProperty(coordFs, 'promises', {
    value: coordPromises,
    enumerable: true,
    configurable: true
  });

  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds: [sA.sessionId] });
  const measured = await measureEventLoopStall(async () => {
    const delRes = await dispatchSessionBatchAction(
      {
        action: 'delete',
        sessionIds: [sA.sessionId],
        confirmed: true,
        confirmToken: delToken
      },
      { ...sandbox.opts, fs: coordFs }
    );
    assert.ok(
      tagActionPromise,
      'concurrent dispatchSessionTagsAction must be scheduled during locked read'
    );
    const tagRes = await tagActionPromise;
    return { delRes, tagRes };
  });

  assert.equal(scheduled, true);
  assert.equal(
    measured.result.delRes.ok,
    true,
    `batch delete failed: ${JSON.stringify(measured.result.delRes)}`
  );
  assert.equal(
    measured.result.tagRes.ok,
    true,
    `concurrent tag add failed: ${JSON.stringify(measured.result.tagRes)}`
  );
  assert.deepEqual(measured.result.tagRes.tags, ['tag-b', 'kept']);
  assert.ok(
    measured.maxStallMs < 25,
    `concurrent batch delete + tag edit stalled event loop for ${measured.maxStallMs.toFixed(2)}ms (limit < 25ms)`
  );

  const state = getSessionBatchState(sandbox.opts);
  assert.equal(state.userTags[sA.sessionId], undefined);
  assert.deepEqual(state.userTags[sB.sessionId], ['tag-b', 'kept']);
});

function createOneShotLockedReadEioFs(targetFilePath, { requireLock = true } = {}) {
  const resolvedTarget = path.resolve(targetFilePath);
  const lockPath = `${resolvedTarget}.lock`;
  let injected = false;

  const customFs = Object.create(fs);
  const customPromises = Object.create(fs.promises);
  customPromises.readFile = async (p, ...args) => {
    if (
      !injected &&
      path.resolve(String(p)) === resolvedTarget &&
      (!requireLock || fs.existsSync(lockPath))
    ) {
      injected = true;
      const err = new Error(`Simulated one-shot EIO reading ${path.basename(resolvedTarget)}`);
      err.code = 'EIO';
      throw err;
    }
    return fs.promises.readFile(p, ...args);
  };
  Object.defineProperty(customFs, 'promises', {
    value: customPromises,
    enumerable: true,
    configurable: true
  });
  return {
    fs: customFs,
    wasInjected: () => injected
  };
}

test('failed locked read (EIO) on user tags during delete preserves B tags, rolls back A, and recovers on retry', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-eio-tags-delete-');
  const sA = seedSession(sandbox, 'f9000001-1111-4111-8111-111111111111', {
    payloadBytes: 16 * 1024,
    label: 'eioA'
  });
  const sB = seedSession(sandbox, 'f9000002-2222-4222-8222-222222222222', {
    payloadBytes: 16 * 1024,
    label: 'eioB'
  });

  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'pin', sessionIds: [sA.sessionId, sB.sessionId] },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds: [sA.sessionId], addTags: ['tag-a'] },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds: [sB.sessionId], addTags: ['tag-b'] },
        sandbox.opts
      )
    ).ok,
    true
  );

  const tagsFilePath = path.join(sandbox.stateDir, USER_TAGS_FILENAME);
  const fault = createOneShotLockedReadEioFs(tagsFilePath, { requireLock: true });
  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds: [sA.sessionId] });

  const failedDel = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds: [sA.sessionId],
      confirmed: true,
      confirmToken: delToken
    },
    { ...sandbox.opts, fs: fault.fs }
  );

  assert.equal(fault.wasInjected(), true);
  assert.equal(failedDel.ok, false);
  assert.equal(failedDel.code, 'EIO');
  assert.equal(failedDel.rolledBack, true);

  verifyDirectoryMatchesManifestSync(sA.sessionDir, sA.initialManifest, fs);
  verifyDirectoryMatchesManifestSync(sB.sessionDir, sB.initialManifest, fs);
  const stateAfterFail = getSessionBatchState(sandbox.opts);
  assert.equal(stateAfterFail.sessions[sA.sessionId]?.pinned, true);
  assert.equal(stateAfterFail.sessions[sB.sessionId]?.pinned, true);
  assert.deepEqual(stateAfterFail.userTags[sA.sessionId], ['tag-a']);
  assert.deepEqual(stateAfterFail.userTags[sB.sessionId], ['tag-b']);

  const retryDel = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds: [sA.sessionId],
      confirmed: true,
      confirmToken: delToken
    },
    sandbox.opts
  );
  assert.equal(retryDel.ok, true);

  const undoRes = await dispatchSessionBatchAction(
    { action: 'undo', txId: retryDel.txId },
    sandbox.opts
  );
  assert.equal(undoRes.ok, true);
  verifyDirectoryMatchesManifestSync(sA.sessionDir, sA.initialManifest, fs);
  const stateAfterUndo = getSessionBatchState(sandbox.opts);
  assert.equal(stateAfterUndo.sessions[sA.sessionId]?.pinned, true);
  assert.equal(stateAfterUndo.sessions[sB.sessionId]?.pinned, true);
  assert.deepEqual(stateAfterUndo.userTags[sA.sessionId], ['tag-a']);
  assert.deepEqual(stateAfterUndo.userTags[sB.sessionId], ['tag-b']);
});

test('failed locked read (EIO) on batch metadata during delete preserves B pin, rolls back A files & tags, and recovers on retry', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-eio-meta-delete-');
  const sA = seedSession(sandbox, 'fa000001-1111-4111-8111-111111111111', {
    payloadBytes: 16 * 1024,
    label: 'metaA'
  });
  const sB = seedSession(sandbox, 'fa000002-2222-4222-8222-222222222222', {
    payloadBytes: 16 * 1024,
    label: 'metaB'
  });

  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'pin', sessionIds: [sA.sessionId, sB.sessionId] },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds: [sA.sessionId], addTags: ['tag-a'] },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds: [sB.sessionId], addTags: ['tag-b'] },
        sandbox.opts
      )
    ).ok,
    true
  );

  const metaFilePath = path.join(sandbox.stateDir, BATCH_META_FILENAME);
  const fault = createOneShotLockedReadEioFs(metaFilePath, { requireLock: true });
  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds: [sA.sessionId] });

  const failedDel = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds: [sA.sessionId],
      confirmed: true,
      confirmToken: delToken
    },
    { ...sandbox.opts, fs: fault.fs }
  );

  assert.equal(fault.wasInjected(), true);
  assert.equal(failedDel.ok, false);
  assert.equal(failedDel.code, 'EIO');
  assert.equal(failedDel.rolledBack, true);

  verifyDirectoryMatchesManifestSync(sA.sessionDir, sA.initialManifest, fs);
  const stateAfterFail = getSessionBatchState(sandbox.opts);
  assert.equal(stateAfterFail.sessions[sA.sessionId]?.pinned, true);
  assert.equal(stateAfterFail.sessions[sB.sessionId]?.pinned, true);
  assert.deepEqual(stateAfterFail.userTags[sA.sessionId], ['tag-a']);
  assert.deepEqual(stateAfterFail.userTags[sB.sessionId], ['tag-b']);

  const retryDel = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds: [sA.sessionId],
      confirmed: true,
      confirmToken: delToken
    },
    sandbox.opts
  );
  assert.equal(retryDel.ok, true);

  const undoRes = await dispatchSessionBatchAction(
    { action: 'undo', txId: retryDel.txId },
    sandbox.opts
  );
  assert.equal(undoRes.ok, true);
  verifyDirectoryMatchesManifestSync(sA.sessionDir, sA.initialManifest, fs);
  const stateAfterUndo = getSessionBatchState(sandbox.opts);
  assert.equal(stateAfterUndo.sessions[sA.sessionId]?.pinned, true);
  assert.equal(stateAfterUndo.sessions[sB.sessionId]?.pinned, true);
  assert.deepEqual(stateAfterUndo.userTags[sA.sessionId], ['tag-a']);
  assert.deepEqual(stateAfterUndo.userTags[sB.sessionId], ['tag-b']);
});

test('failed pre-backup metadata read (EIO) aborts delete without committing an incomplete snapshot and preserves A metadata on retry+undo', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-eio-prebackup-');
  const sA = seedSession(sandbox, 'fb000001-1111-4111-8111-111111111111', {
    payloadBytes: 16 * 1024,
    label: 'preA'
  });
  const sB = seedSession(sandbox, 'fb000002-2222-4222-8222-222222222222', {
    payloadBytes: 16 * 1024,
    label: 'preB'
  });

  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'pin', sessionIds: [sA.sessionId, sB.sessionId] },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds: [sA.sessionId], addTags: ['tag-a'] },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds: [sB.sessionId], addTags: ['tag-b'] },
        sandbox.opts
      )
    ).ok,
    true
  );

  const metaFilePath = path.join(sandbox.stateDir, BATCH_META_FILENAME);
  const fault = createOneShotLockedReadEioFs(metaFilePath, { requireLock: false });
  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds: [sA.sessionId] });

  const failedDel = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds: [sA.sessionId],
      confirmed: true,
      confirmToken: delToken
    },
    { ...sandbox.opts, fs: fault.fs }
  );

  assert.equal(fault.wasInjected(), true);
  assert.equal(failedDel.ok, false);
  assert.equal(failedDel.code, 'EIO');
  verifyDirectoryMatchesManifestSync(sA.sessionDir, sA.initialManifest, fs);

  const retryDel = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds: [sA.sessionId],
      confirmed: true,
      confirmToken: delToken
    },
    sandbox.opts
  );
  assert.equal(retryDel.ok, true);

  const undoRes = await dispatchSessionBatchAction(
    { action: 'undo', txId: retryDel.txId },
    sandbox.opts
  );
  assert.equal(undoRes.ok, true);
  verifyDirectoryMatchesManifestSync(sA.sessionDir, sA.initialManifest, fs);
  const stateAfterUndo = getSessionBatchState(sandbox.opts);
  assert.equal(stateAfterUndo.sessions[sA.sessionId]?.pinned, true);
  assert.equal(stateAfterUndo.sessions[sB.sessionId]?.pinned, true);
  assert.deepEqual(stateAfterUndo.userTags[sA.sessionId], ['tag-a']);
  assert.deepEqual(stateAfterUndo.userTags[sB.sessionId], ['tag-b']);
});

test('failed locked read (EIO) on user tags during undo preserves B tags, rolls back A, and recovers on retry', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-eio-tags-undo-');
  const sA = seedSession(sandbox, 'fc000001-1111-4111-8111-111111111111', {
    payloadBytes: 16 * 1024,
    label: 'undoEioA'
  });
  const sB = seedSession(sandbox, 'fc000002-2222-4222-8222-222222222222', {
    payloadBytes: 16 * 1024,
    label: 'undoEioB'
  });

  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'pin', sessionIds: [sA.sessionId, sB.sessionId] },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds: [sA.sessionId], addTags: ['tag-a'] },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        { action: 'update_tags', sessionIds: [sB.sessionId], addTags: ['tag-b'] },
        sandbox.opts
      )
    ).ok,
    true
  );

  const delToken = issueBatchConfirmToken({ action: 'delete', sessionIds: [sA.sessionId] });
  const delRes = await dispatchSessionBatchAction(
    {
      action: 'delete',
      sessionIds: [sA.sessionId],
      confirmed: true,
      confirmToken: delToken
    },
    sandbox.opts
  );
  assert.equal(delRes.ok, true);

  const tagsFilePath = path.join(sandbox.stateDir, USER_TAGS_FILENAME);
  const fault = createOneShotLockedReadEioFs(tagsFilePath, { requireLock: true });

  const failedUndo = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: delRes.txId
    },
    { ...sandbox.opts, fs: fault.fs }
  );

  assert.equal(fault.wasInjected(), true);
  assert.equal(failedUndo.ok, false);
  assert.equal(failedUndo.code, 'EIO');
  assert.equal(failedUndo.rolledBack, true);
  assert.equal(
    fs.existsSync(sA.sessionDir),
    false,
    'sA dir must be rolled back on failed undo locked read'
  );

  const stateAfterFail = getSessionBatchState(sandbox.opts);
  assert.equal(stateAfterFail.sessions[sB.sessionId]?.pinned, true);
  assert.deepEqual(stateAfterFail.userTags[sB.sessionId], ['tag-b']);
  assert.equal(stateAfterFail.transactions.find((tx) => tx.txId === delRes.txId)?.undoneAt, null);

  const retryUndo = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: delRes.txId
    },
    sandbox.opts
  );
  assert.equal(retryUndo.ok, true);
  verifyDirectoryMatchesManifestSync(sA.sessionDir, sA.initialManifest, fs);
  const stateAfterRetry = getSessionBatchState(sandbox.opts);
  assert.equal(stateAfterRetry.sessions[sA.sessionId]?.pinned, true);
  assert.equal(stateAfterRetry.sessions[sB.sessionId]?.pinned, true);
  assert.deepEqual(stateAfterRetry.userTags[sA.sessionId], ['tag-a']);
  assert.deepEqual(stateAfterRetry.userTags[sB.sessionId], ['tag-b']);
});

test('batchUpdateTagsAsync replace: failed locked meta read (EIO) restores affected tags, keeps tx count unchanged, and recovers on retry + undo', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-eio-tags-replace-');
  const sA = seedSession(sandbox, 'fd000001-1111-4111-8111-111111111111', {
    payloadBytes: 8 * 1024,
    label: 'tagRepA'
  });

  const seedRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'replace',
      tags: ['original']
    },
    sandbox.opts
  );
  assert.equal(seedRes.ok, true);
  assert.equal(getSessionBatchState(sandbox.opts).transactions.length, 1);

  const metaFilePath = path.join(sandbox.stateDir, BATCH_META_FILENAME);
  const fault = createOneShotLockedReadEioFs(metaFilePath, { requireLock: true });

  const failedRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'replace',
      tags: ['replacement']
    },
    { ...sandbox.opts, fs: fault.fs }
  );

  assert.equal(fault.wasInjected(), true);
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.code, 'EIO');
  assert.equal(failedRes.rolledBack, true);
  assert.deepEqual(failedRes.rolledBackSessionIds, [sA.sessionId]);

  const stateAfterFail = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterFail.userTags[sA.sessionId], ['original']);
  assert.deepEqual(stateAfterFail.sessions[sA.sessionId]?.tags, ['original']);
  assert.equal(stateAfterFail.transactions.length, 1);

  const retryRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'replace',
      tags: ['replacement']
    },
    sandbox.opts
  );
  assert.equal(retryRes.ok, true);
  const stateAfterRetry = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterRetry.userTags[sA.sessionId], ['replacement']);
  assert.deepEqual(stateAfterRetry.sessions[sA.sessionId]?.tags, ['replacement']);
  assert.equal(stateAfterRetry.transactions.length, 2);

  const undoRes = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: retryRes.txId
    },
    sandbox.opts
  );
  assert.equal(undoRes.ok, true);
  const stateAfterUndo = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterUndo.userTags[sA.sessionId], ['original']);
  assert.deepEqual(stateAfterUndo.sessions[sA.sessionId]?.tags, ['original']);
});

test('batchUpdateTagsAsync additive: failed locked meta read (EIO) restores affected tags, keeps tx count unchanged, and recovers on retry + undo', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-eio-tags-add-');
  const sA = seedSession(sandbox, 'fd000002-1111-4111-8111-111111111111', {
    payloadBytes: 8 * 1024,
    label: 'tagAddA'
  });

  const seedRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'replace',
      tags: ['original']
    },
    sandbox.opts
  );
  assert.equal(seedRes.ok, true);
  assert.equal(getSessionBatchState(sandbox.opts).transactions.length, 1);

  const metaFilePath = path.join(sandbox.stateDir, BATCH_META_FILENAME);
  const fault = createOneShotLockedReadEioFs(metaFilePath, { requireLock: true });

  const failedRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'add',
      tags: ['extra']
    },
    { ...sandbox.opts, fs: fault.fs }
  );

  assert.equal(fault.wasInjected(), true);
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.code, 'EIO');
  assert.equal(failedRes.rolledBack, true);

  const stateAfterFail = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterFail.userTags[sA.sessionId], ['original']);
  assert.deepEqual(stateAfterFail.sessions[sA.sessionId]?.tags, ['original']);
  assert.equal(stateAfterFail.transactions.length, 1);

  const retryRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'add',
      tags: ['extra']
    },
    sandbox.opts
  );
  assert.equal(retryRes.ok, true);
  const stateAfterRetry = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterRetry.userTags[sA.sessionId], ['original', 'extra']);
  assert.deepEqual(stateAfterRetry.sessions[sA.sessionId]?.tags, ['original', 'extra']);
  assert.equal(stateAfterRetry.transactions.length, 2);

  const undoRes = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: retryRes.txId
    },
    sandbox.opts
  );
  assert.equal(undoRes.ok, true);
  const stateAfterUndo = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterUndo.userTags[sA.sessionId], ['original']);
  assert.deepEqual(stateAfterUndo.sessions[sA.sessionId]?.tags, ['original']);
});

test('batchUpdateTagsAsync rollback preserves independent edits to both unrelated and same sessions', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-eio-tags-indep-');
  const sA = seedSession(sandbox, 'fe000001-1111-4111-8111-111111111111', {
    payloadBytes: 8 * 1024,
    label: 'indA'
  });
  const sB = seedSession(sandbox, 'fe000002-2222-4222-8222-222222222222', {
    payloadBytes: 8 * 1024,
    label: 'indB'
  });
  const sC = seedSession(sandbox, 'fe000003-3333-4333-8333-333333333333', {
    payloadBytes: 8 * 1024,
    label: 'indC'
  });

  assert.equal(
    (
      await dispatchSessionBatchAction(
        {
          action: 'update_tags',
          sessionIds: [sA.sessionId],
          mode: 'replace',
          tags: ['original-a']
        },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        {
          action: 'update_tags',
          sessionIds: [sB.sessionId],
          mode: 'replace',
          tags: ['original-b']
        },
        sandbox.opts
      )
    ).ok,
    true
  );
  assert.equal(
    (
      await dispatchSessionBatchAction(
        {
          action: 'update_tags',
          sessionIds: [sC.sessionId],
          mode: 'replace',
          tags: ['original-c']
        },
        sandbox.opts
      )
    ).ok,
    true
  );

  const metaFilePath = path.join(sandbox.stateDir, BATCH_META_FILENAME);
  const fault = createOneShotLockedReadEioFs(metaFilePath, { requireLock: true });

  const failedRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId, sC.sessionId],
      mode: 'replace',
      tags: ['replacement']
    },
    {
      ...sandbox.opts,
      fs: fault.fs,
      faultHook: async ({ phase }) => {
        if (phase === 'before_commit_meta') {
          const resB = await dispatchSessionTagsAction(
            { action: 'add', sessionId: sB.sessionId, tag: 'independent-b' },
            { stateDir: sandbox.stateDir, autoIndex: false }
          );
          assert.equal(resB.ok, true);
          const resC = await dispatchSessionTagsAction(
            { action: 'add', sessionId: sC.sessionId, tag: 'independent-c' },
            { stateDir: sandbox.stateDir, autoIndex: false }
          );
          assert.equal(resC.ok, true);
        }
      }
    }
  );

  assert.equal(fault.wasInjected(), true);
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.code, 'EIO');
  assert.equal(failedRes.rolledBack, false);
  assert.equal(failedRes.partialRollback, true);
  assert.equal(failedRes.recoverable, true);
  assert.equal(failedRes.partialTxRecorded, true);
  assert.deepEqual(failedRes.rolledBackSessionIds, [sA.sessionId]);
  assert.deepEqual(failedRes.skippedRollbackSessionIds, [sC.sessionId]);

  const stateAfterFail = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterFail.userTags[sA.sessionId], ['original-a']);
  assert.deepEqual(stateAfterFail.sessions[sA.sessionId]?.tags, ['original-a']);
  assert.deepEqual(stateAfterFail.userTags[sB.sessionId], ['original-b', 'independent-b']);
  assert.deepEqual(stateAfterFail.userTags[sC.sessionId], ['replacement', 'independent-c']);
  assert.equal(stateAfterFail.transactions.length, 4);
  const partialTx = stateAfterFail.transactions.find((tx) => tx.txId === failedRes.txId);
  assert.ok(partialTx);
  assert.equal(partialTx.txId, failedRes.txId);
  assert.equal(partialTx.partial, true);
  assert.deepEqual(partialTx.sessionIds, [sC.sessionId]);
  assert.equal(partialTx.undoneAt, null);

  // Recover the skipped session C via Undo without touching A or B and while preserving independent-c
  const undoPartialRes = await dispatchSessionBatchAction(
    { action: 'undo', txId: failedRes.txId },
    sandbox.opts
  );
  assert.equal(undoPartialRes.ok, true);
  assert.deepEqual(undoPartialRes.restoredIds, [sC.sessionId]);

  const stateAfterRecovery = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterRecovery.userTags[sA.sessionId], ['original-a']);
  assert.deepEqual(stateAfterRecovery.sessions[sA.sessionId]?.tags, ['original-a']);
  assert.deepEqual(stateAfterRecovery.userTags[sB.sessionId], ['original-b', 'independent-b']);
  assert.deepEqual(stateAfterRecovery.userTags[sC.sessionId], ['original-c', 'independent-c']);
  assert.deepEqual(stateAfterRecovery.sessions[sC.sessionId]?.tags, [
    'original-c',
    'independent-c'
  ]);
  const recoveredTx = stateAfterRecovery.transactions.find((tx) => tx.txId === failedRes.txId);
  assert.ok(recoveredTx && recoveredTx.undoneAt);
});

test('intentional clear via dispatchSessionTagsAction is preserved across subsequent batch update_tags', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-clear-preserve-');
  const sA = seedSession(sandbox, 'ff000001-1111-4111-8111-111111111111', {
    payloadBytes: 8 * 1024,
    label: 'clrA'
  });

  const seedRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'add',
      tags: ['seed']
    },
    sandbox.opts
  );
  assert.equal(seedRes.ok, true);
  assert.deepEqual(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], ['seed']);
  assert.deepEqual(getSessionBatchState(sandbox.opts).sessions[sA.sessionId]?.tags, ['seed']);

  const clearRes = await dispatchSessionTagsAction(
    { action: 'clear', sessionId: sA.sessionId },
    { stateDir: sandbox.stateDir, autoIndex: false }
  );
  assert.equal(clearRes.ok, true);
  assert.equal(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], undefined);

  const addRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'add',
      tags: ['other']
    },
    sandbox.opts
  );
  assert.equal(addRes.ok, true);
  assert.deepEqual(addRes.tagsBySession[sA.sessionId], ['other']);

  const stateAfterAdd = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterAdd.userTags[sA.sessionId], ['other']);
  assert.deepEqual(stateAfterAdd.sessions[sA.sessionId]?.tags, ['other']);

  // Undo restores the cleared state in userTags and subsequent batch add still does not resurrect 'seed'
  const undoRes = await dispatchSessionBatchAction(
    {
      action: 'undo',
      txId: addRes.txId
    },
    sandbox.opts
  );
  assert.equal(undoRes.ok, true);
  assert.equal(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], undefined);

  const addAfterUndo = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'add',
      tags: ['third']
    },
    sandbox.opts
  );
  assert.equal(addAfterUndo.ok, true);
  assert.deepEqual(addAfterUndo.tagsBySession[sA.sessionId], ['third']);
  assert.deepEqual(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], ['third']);

  // Removing the last tag via dispatchSessionTagsAction is also preserved across batch add
  const removeLastRes = await dispatchSessionTagsAction(
    { action: 'remove', sessionId: sA.sessionId, tag: 'third' },
    { stateDir: sandbox.stateDir, autoIndex: false }
  );
  assert.equal(removeLastRes.ok, true);
  assert.equal(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], undefined);

  const addAfterRemove = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'add',
      tags: ['fourth']
    },
    sandbox.opts
  );
  assert.equal(addAfterRemove.ok, true);
  assert.deepEqual(addAfterRemove.tagsBySession[sA.sessionId], ['fourth']);
  assert.deepEqual(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], ['fourth']);
});

test('batch update_tags Undo preserves independent tag edit interleaved after unlocked pre-read', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-undo-interleave-');
  const sA = seedSession(sandbox, 'aa100001-1111-4111-8111-111111111111', {
    payloadBytes: 8 * 1024,
    label: 'interleaveA'
  });

  // Seed session with ["seed"]
  const seedRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'replace',
      tags: ['seed']
    },
    sandbox.opts
  );
  assert.equal(seedRes.ok, true);
  assert.deepEqual(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], ['seed']);

  // Intercept the first unlocked read of session_user_tags_v1.json and let the independent
  // dispatcher add "independent" before batch update_tags takes the tag lock.
  const tagsFilePath = path.resolve(path.join(sandbox.stateDir, USER_TAGS_FILENAME));
  const tagsLockPath = `${tagsFilePath}.lock`;
  let interleaved = false;
  let independentRes = null;

  const origReadFile = fs.promises.readFile.bind(fs.promises);
  const wrappedFs = {
    ...fs,
    promises: {
      ...fs.promises,
      readFile: async (targetPath, ...rest) => {
        const result = await origReadFile(targetPath, ...rest);
        if (
          !interleaved &&
          typeof targetPath === 'string' &&
          path.resolve(targetPath) === tagsFilePath &&
          !fs.existsSync(tagsLockPath)
        ) {
          interleaved = true;
          independentRes = await dispatchSessionTagsAction(
            { action: 'add', sessionId: sA.sessionId, tag: 'independent' },
            { stateDir: sandbox.stateDir, autoIndex: false }
          );
        }
        return result;
      }
    }
  };

  const batchRes = await dispatchSessionBatchAction(
    {
      action: 'update_tags',
      sessionIds: [sA.sessionId],
      mode: 'add',
      tags: ['batch']
    },
    { ...sandbox.opts, fs: wrappedFs }
  );

  assert.equal(interleaved, true);
  assert.equal(independentRes?.ok, true);
  assert.equal(batchRes.ok, true);
  assert.deepEqual(batchRes.tagsBySession[sA.sessionId], ['seed', 'independent', 'batch']);

  const stateBeforeUndo = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateBeforeUndo.userTags[sA.sessionId], ['seed', 'independent', 'batch']);

  // Undo only the batch transaction; "independent" must be preserved
  const undoRes = await dispatchSessionBatchAction(
    { action: 'undo', txId: batchRes.txId },
    sandbox.opts
  );
  assert.equal(undoRes.ok, true);

  const stateAfterUndo = getSessionBatchState(sandbox.opts);
  assert.deepEqual(stateAfterUndo.userTags[sA.sessionId], ['seed', 'independent']);
  assert.deepEqual(stateAfterUndo.sessions[sA.sessionId]?.tags, ['seed', 'independent']);

  const listedAfterUndo = await dispatchSessionTagsAction(
    { action: 'list', sessionId: sA.sessionId },
    { stateDir: sandbox.stateDir, autoIndex: false }
  );
  assert.equal(listedAfterUndo.ok, true);
  assert.deepEqual(listedAfterUndo.tags, ['seed', 'independent']);
});

test('tag store dispatcher does not publish stale cache when set or clear rename persistence fails', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-tag-cache-fail-');
  const sA = seedSession(sandbox, 'bb100001-1111-4111-8111-111111111111', {
    payloadBytes: 8 * 1024,
    label: 'cacheFailA'
  });

  const tagsFilePath = path.resolve(path.join(sandbox.stateDir, USER_TAGS_FILENAME));
  let failNextRename = false;
  let renameFailCount = 0;

  const origRename = fs.promises.rename.bind(fs.promises);
  const faultFs = {
    ...fs,
    promises: {
      ...fs.promises,
      rename: async (src, dst) => {
        if (failNextRename && typeof dst === 'string' && path.resolve(dst) === tagsFilePath) {
          failNextRename = false;
          renameFailCount += 1;
          const err = new Error(`injected EIO rename failure on ${dst}`);
          err.code = 'EIO';
          throw err;
        }
        return origRename(src, dst);
      }
    }
  };

  const dispatcher = createSessionSearchDispatcher({
    stateDir: sandbox.stateDir,
    autoIndex: false,
    fs: faultFs
  });

  const seedSet = await dispatcher.dispatchSessionTagsAction({
    action: 'set',
    sessionId: sA.sessionId,
    tags: ['original']
  });
  assert.equal(seedSet.ok, true);
  assert.deepEqual(seedSet.tags, ['original']);

  // Failed rename during set must leave ["original"] on disk AND in the same dispatcher's cache
  failNextRename = true;
  await assert.rejects(
    () =>
      dispatcher.dispatchSessionTagsAction({
        action: 'set',
        sessionId: sA.sessionId,
        tags: ['should-not-stick']
      }),
    (err) => err && err.code === 'SAVE_USER_TAGS_FAILED'
  );
  assert.equal(renameFailCount, 1);

  assert.deepEqual(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], ['original']);
  const listAfterFailedSet = await dispatcher.dispatchSessionTagsAction({
    action: 'list',
    sessionId: sA.sessionId
  });
  assert.equal(listAfterFailedSet.ok, true);
  assert.deepEqual(listAfterFailedSet.tags, ['original']);
  const cloudAfterFailedSet = await dispatcher.dispatchSessionTagsAction({ action: 'cloud' });
  assert.equal(cloudAfterFailedSet.ok, true);
  assert.equal(cloudAfterFailedSet.totalSessions, 1);
  assert.deepEqual(cloudAfterFailedSet.cloud, [{ tag: 'original', count: 1 }]);

  // Failed rename during clear must also leave ["original"] on disk AND in the same dispatcher's cache
  failNextRename = true;
  await assert.rejects(
    () =>
      dispatcher.dispatchSessionTagsAction({
        action: 'clear',
        sessionId: sA.sessionId
      }),
    (err) => err && err.code === 'SAVE_USER_TAGS_FAILED'
  );
  assert.equal(renameFailCount, 2);

  assert.deepEqual(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], ['original']);
  const listAfterFailedClear = await dispatcher.dispatchSessionTagsAction({
    action: 'list',
    sessionId: sA.sessionId
  });
  assert.equal(listAfterFailedClear.ok, true);
  assert.deepEqual(listAfterFailedClear.tags, ['original']);
  const cloudAfterFailedClear = await dispatcher.dispatchSessionTagsAction({ action: 'cloud' });
  assert.equal(cloudAfterFailedClear.ok, true);
  assert.equal(cloudAfterFailedClear.totalSessions, 1);
  assert.deepEqual(cloudAfterFailedClear.cloud, [{ tag: 'original', count: 1 }]);

  // Once persistence succeeds, clear updates both disk and cache cleanly
  const clearOk = await dispatcher.dispatchSessionTagsAction({
    action: 'clear',
    sessionId: sA.sessionId
  });
  assert.equal(clearOk.ok, true);
  assert.equal(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], undefined);
  const listAfterClear = await dispatcher.dispatchSessionTagsAction({
    action: 'list',
    sessionId: sA.sessionId
  });
  assert.deepEqual(listAfterClear.tags, []);
  const cloudAfterClear = await dispatcher.dispatchSessionTagsAction({ action: 'cloud' });
  assert.equal(cloudAfterClear.totalSessions, 0);
  assert.deepEqual(cloudAfterClear.cloud, []);
});

test('batchUpdateTagsAsync and batchUpdateTags refuse unsafe Undo when rollback manifest.json rename fails', async (t) => {
  for (const modeLabel of ['async', 'sync']) {
    const sandbox = createSandbox(t, `acv-rb-manifest-fail-${modeLabel}-`);
    const sA = seedSession(sandbox, 'cc100001-1111-4111-8111-111111111111', {
      payloadBytes: 8 * 1024,
      label: `rbManA-${modeLabel}`
    });
    const sB = seedSession(sandbox, 'cc100002-2222-4222-8222-222222222222', {
      payloadBytes: 8 * 1024,
      label: `rbManB-${modeLabel}`
    });

    assert.equal(
      (
        await dispatchSessionBatchAction(
          {
            action: 'update_tags',
            sessionIds: [sA.sessionId, sB.sessionId],
            mode: 'replace',
            tags: ['old']
          },
          sandbox.opts
        )
      ).ok,
      true
    );

    const metaFilePath = path.resolve(path.join(sandbox.stateDir, BATCH_META_FILENAME));
    const metaLockPath = `${metaFilePath}.lock`;
    let metaReadFailed = false;
    let rollbackManifestFailed = false;

    const origReadFile = fs.promises.readFile.bind(fs.promises);
    const origRename = fs.promises.rename.bind(fs.promises);
    const origReadFileSync = fs.readFileSync.bind(fs);
    const origRenameSync = fs.renameSync.bind(fs);

    const isTargetManifest = (dst) =>
      typeof dst === 'string' && path.basename(dst) === MANIFEST_FILENAME;

    const faultFs =
      modeLabel === 'async'
        ? {
            ...fs,
            promises: {
              ...fs.promises,
              readFile: async (targetPath, ...rest) => {
                if (
                  !metaReadFailed &&
                  typeof targetPath === 'string' &&
                  path.resolve(targetPath) === metaFilePath &&
                  fs.existsSync(metaLockPath)
                ) {
                  metaReadFailed = true;
                  const err = new Error(`injected EIO locked meta read on ${targetPath}`);
                  err.code = 'EIO';
                  throw err;
                }
                return origReadFile(targetPath, ...rest);
              },
              rename: async (src, dst) => {
                if (metaReadFailed && !rollbackManifestFailed && isTargetManifest(dst)) {
                  rollbackManifestFailed = true;
                  const err = new Error(`injected EIO rollback manifest rename on ${dst}`);
                  err.code = 'EIO';
                  throw err;
                }
                return origRename(src, dst);
              }
            }
          }
        : {
            ...fs,
            promises: undefined,
            readFileSync: (targetPath, ...rest) => {
              if (
                !metaReadFailed &&
                typeof targetPath === 'string' &&
                path.resolve(targetPath) === metaFilePath &&
                fs.existsSync(metaLockPath)
              ) {
                metaReadFailed = true;
                const err = new Error(`injected EIO locked meta read on ${targetPath}`);
                err.code = 'EIO';
                throw err;
              }
              return origReadFileSync(targetPath, ...rest);
            },
            renameSync: (src, dst) => {
              if (metaReadFailed && !rollbackManifestFailed && isTargetManifest(dst)) {
                rollbackManifestFailed = true;
                const err = new Error(`injected EIO rollback manifest rename on ${dst}`);
                err.code = 'EIO';
                throw err;
              }
              return origRenameSync(src, dst);
            }
          };

    const txCountBefore = getSessionBatchState(sandbox.opts).transactions.length;
    let failedRes;
    if (modeLabel === 'async') {
      failedRes = await dispatchSessionBatchAction(
        {
          action: 'update_tags',
          sessionIds: [sA.sessionId, sB.sessionId],
          mode: 'replace',
          tags: ['new']
        },
        {
          ...sandbox.opts,
          fs: faultFs,
          faultHook: async ({ phase }) => {
            if (phase === 'before_commit_meta') {
              const addRes = await dispatchSessionTagsAction(
                { action: 'add', sessionId: sB.sessionId, tag: 'unrelated' },
                { stateDir: sandbox.stateDir, autoIndex: false }
              );
              assert.equal(addRes.ok, true);
            }
          }
        }
      );
    } else {
      const dispatcher = createSessionSearchDispatcher({
        stateDir: sandbox.stateDir,
        autoIndex: false
      });
      failedRes = batchUpdateTags(
        {
          sessionIds: [sA.sessionId, sB.sessionId],
          mode: 'replace',
          tags: ['new']
        },
        {
          ...sandbox.opts,
          fs: faultFs,
          faultHook: ({ phase }) => {
            if (phase === 'before_commit_meta') {
              const addRes = dispatcher.tagStore.addTag(sB.sessionId, 'unrelated');
              assert.equal(addRes.ok, true);
            }
          }
        }
      );
    }

    assert.equal(metaReadFailed, true);
    assert.equal(rollbackManifestFailed, true);
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.rolledBack, false);
    assert.equal(failedRes.recoverable, false);
    assert.equal(failedRes.partialTxRecorded, false);
    assert.deepEqual(failedRes.rolledBackSessionIds, [sA.sessionId]);
    assert.deepEqual(failedRes.skippedRollbackSessionIds, [sB.sessionId]);
    assert.ok(Array.isArray(failedRes.rollbackErrors) && failedRes.rollbackErrors.length > 0);

    const stateAfterFail = getSessionBatchState(sandbox.opts);
    assert.equal(stateAfterFail.transactions.length, txCountBefore);
    assert.deepEqual(stateAfterFail.userTags[sA.sessionId], ['old']);
    assert.deepEqual(stateAfterFail.userTags[sB.sessionId], ['new', 'unrelated']);

    // Direct Undo must refuse safely instead of dropping "unrelated" from B
    const unsafeUndoRes =
      modeLabel === 'async'
        ? await undoBatchTransactionAsync(failedRes.txId, sandbox.opts)
        : undoBatchTransaction(failedRes.txId, sandbox.opts);
    assert.equal(unsafeUndoRes.ok, false);
    assert.equal(unsafeUndoRes.code, 'TX_MANIFEST_UNCOMMITTED');

    const stateAfterRefusedUndo = getSessionBatchState(sandbox.opts);
    assert.deepEqual(stateAfterRefusedUndo.userTags[sA.sessionId], ['old']);
    assert.deepEqual(stateAfterRefusedUndo.userTags[sB.sessionId], ['new', 'unrelated']);
  }
});

test('batchUpdateTagsAsync and batchUpdateTags keep A in recovery when rollback user-tags rename fails', async (t) => {
  for (const modeLabel of ['async', 'sync']) {
    const sandbox = createSandbox(t, `acv-rb-tags-fail-${modeLabel}-`);
    const sA = seedSession(sandbox, 'cd100001-1111-4111-8111-111111111111', {
      payloadBytes: 8 * 1024,
      label: `rbTagsA-${modeLabel}`
    });
    const sB = seedSession(sandbox, 'cd100002-2222-4222-8222-222222222222', {
      payloadBytes: 8 * 1024,
      label: `rbTagsB-${modeLabel}`
    });

    assert.equal(
      (
        await dispatchSessionBatchAction(
          {
            action: 'update_tags',
            sessionIds: [sA.sessionId, sB.sessionId],
            mode: 'replace',
            tags: ['old']
          },
          sandbox.opts
        )
      ).ok,
      true
    );

    const metaFilePath = path.resolve(path.join(sandbox.stateDir, BATCH_META_FILENAME));
    const metaLockPath = `${metaFilePath}.lock`;
    const tagsFilePath = path.resolve(path.join(sandbox.stateDir, USER_TAGS_FILENAME));
    let metaReadFailed = false;
    let rollbackTagsRenameFailed = false;

    const origReadFile = fs.promises.readFile.bind(fs.promises);
    const origRename = fs.promises.rename.bind(fs.promises);
    const origReadFileSync = fs.readFileSync.bind(fs);
    const origRenameSync = fs.renameSync.bind(fs);

    const faultFs =
      modeLabel === 'async'
        ? {
            ...fs,
            promises: {
              ...fs.promises,
              readFile: async (targetPath, ...rest) => {
                if (
                  !metaReadFailed &&
                  typeof targetPath === 'string' &&
                  path.resolve(targetPath) === metaFilePath &&
                  fs.existsSync(metaLockPath)
                ) {
                  metaReadFailed = true;
                  const err = new Error(`injected EIO locked meta read on ${targetPath}`);
                  err.code = 'EIO';
                  throw err;
                }
                return origReadFile(targetPath, ...rest);
              },
              rename: async (src, dst) => {
                if (
                  metaReadFailed &&
                  !rollbackTagsRenameFailed &&
                  typeof dst === 'string' &&
                  path.resolve(dst) === tagsFilePath
                ) {
                  rollbackTagsRenameFailed = true;
                  const err = new Error(`injected EIO rollback tags rename on ${dst}`);
                  err.code = 'EIO';
                  throw err;
                }
                return origRename(src, dst);
              }
            }
          }
        : {
            ...fs,
            promises: undefined,
            readFileSync: (targetPath, ...rest) => {
              if (
                !metaReadFailed &&
                typeof targetPath === 'string' &&
                path.resolve(targetPath) === metaFilePath &&
                fs.existsSync(metaLockPath)
              ) {
                metaReadFailed = true;
                const err = new Error(`injected EIO locked meta read on ${targetPath}`);
                err.code = 'EIO';
                throw err;
              }
              return origReadFileSync(targetPath, ...rest);
            },
            renameSync: (src, dst) => {
              if (
                metaReadFailed &&
                !rollbackTagsRenameFailed &&
                typeof dst === 'string' &&
                path.resolve(dst) === tagsFilePath
              ) {
                rollbackTagsRenameFailed = true;
                const err = new Error(`injected EIO rollback tags rename on ${dst}`);
                err.code = 'EIO';
                throw err;
              }
              return origRenameSync(src, dst);
            }
          };

    let failedRes;
    if (modeLabel === 'async') {
      failedRes = await dispatchSessionBatchAction(
        {
          action: 'update_tags',
          sessionIds: [sA.sessionId, sB.sessionId],
          mode: 'replace',
          tags: ['new']
        },
        {
          ...sandbox.opts,
          fs: faultFs,
          faultHook: async ({ phase }) => {
            if (phase === 'before_commit_meta') {
              const addRes = await dispatchSessionTagsAction(
                { action: 'add', sessionId: sB.sessionId, tag: 'unrelated' },
                { stateDir: sandbox.stateDir, autoIndex: false }
              );
              assert.equal(addRes.ok, true);
            }
          }
        }
      );
    } else {
      const dispatcher = createSessionSearchDispatcher({
        stateDir: sandbox.stateDir,
        autoIndex: false
      });
      failedRes = batchUpdateTags(
        {
          sessionIds: [sA.sessionId, sB.sessionId],
          mode: 'replace',
          tags: ['new']
        },
        {
          ...sandbox.opts,
          fs: faultFs,
          faultHook: ({ phase }) => {
            if (phase === 'before_commit_meta') {
              const addRes = dispatcher.tagStore.addTag(sB.sessionId, 'unrelated');
              assert.equal(addRes.ok, true);
            }
          }
        }
      );
    }

    assert.equal(metaReadFailed, true);
    assert.equal(rollbackTagsRenameFailed, true);
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.rolledBack, false);
    assert.deepEqual(failedRes.rolledBackSessionIds, []);
    assert.equal(failedRes.recoverable, true);
    assert.equal(failedRes.partialTxRecorded, true);
    assert.deepEqual(failedRes.unrestoredSessionIds, [sA.sessionId, sB.sessionId]);

    const stateAfterFail = getSessionBatchState(sandbox.opts);
    const partialTx = stateAfterFail.transactions.find((tx) => tx.txId === failedRes.txId);
    assert.ok(partialTx && partialTx.partial === true);
    assert.deepEqual(partialTx.sessionIds, [sA.sessionId, sB.sessionId]);

    // Undo recovers BOTH A=["old"] and B=["old", "unrelated"]
    const undoRes =
      modeLabel === 'async'
        ? await undoBatchTransactionAsync(failedRes.txId, sandbox.opts)
        : undoBatchTransaction(failedRes.txId, sandbox.opts);
    assert.equal(undoRes.ok, true);
    assert.deepEqual(undoRes.restoredIds, [sA.sessionId, sB.sessionId]);

    const stateAfterUndo = getSessionBatchState(sandbox.opts);
    assert.deepEqual(stateAfterUndo.userTags[sA.sessionId], ['old']);
    assert.deepEqual(stateAfterUndo.sessions[sA.sessionId]?.tags, ['old']);
    assert.deepEqual(stateAfterUndo.userTags[sB.sessionId], ['old', 'unrelated']);
    assert.deepEqual(stateAfterUndo.sessions[sB.sessionId]?.tags, ['old', 'unrelated']);
  }
});

test('successful update_tags Undo preserves independent edit made at before_commit_meta (async and sync)', async (t) => {
  for (const modeLabel of ['async', 'sync']) {
    const sandbox = createSandbox(t, `acv-undo-later-ind-${modeLabel}-`);
    const sA = seedSession(sandbox, 'ce100001-1111-4111-8111-111111111111', {
      payloadBytes: 8 * 1024,
      label: `laterInd-${modeLabel}`
    });

    assert.equal(
      (
        await dispatchSessionBatchAction(
          {
            action: 'update_tags',
            sessionIds: [sA.sessionId],
            mode: 'replace',
            tags: ['seed']
          },
          sandbox.opts
        )
      ).ok,
      true
    );

    let batchRes;
    if (modeLabel === 'async') {
      batchRes = await dispatchSessionBatchAction(
        {
          action: 'update_tags',
          sessionIds: [sA.sessionId],
          mode: 'add',
          tags: ['batch']
        },
        {
          ...sandbox.opts,
          faultHook: async ({ phase }) => {
            if (phase === 'before_commit_meta') {
              const indRes = await dispatchSessionTagsAction(
                { action: 'add', sessionId: sA.sessionId, tag: 'independent' },
                { stateDir: sandbox.stateDir, autoIndex: false }
              );
              assert.equal(indRes.ok, true);
            }
          }
        }
      );
    } else {
      const dispatcher = createSessionSearchDispatcher({
        stateDir: sandbox.stateDir,
        autoIndex: false
      });
      batchRes = batchUpdateTags(
        {
          sessionIds: [sA.sessionId],
          mode: 'add',
          tags: ['batch']
        },
        {
          ...sandbox.opts,
          faultHook: ({ phase }) => {
            if (phase === 'before_commit_meta') {
              const indRes = dispatcher.tagStore.addTag(sA.sessionId, 'independent');
              assert.equal(indRes.ok, true);
            }
          }
        }
      );
    }

    assert.equal(batchRes.ok, true);
    const listBeforeUndo = await dispatchSessionTagsAction(
      { action: 'list', sessionId: sA.sessionId },
      { stateDir: sandbox.stateDir, autoIndex: false }
    );
    assert.equal(listBeforeUndo.ok, true);
    assert.deepEqual(listBeforeUndo.tags, ['seed', 'batch', 'independent']);

    const undoRes =
      modeLabel === 'async'
        ? await undoBatchTransactionAsync(batchRes.txId, sandbox.opts)
        : undoBatchTransaction(batchRes.txId, sandbox.opts);
    assert.equal(undoRes.ok, true);

    const stateAfterUndo = getSessionBatchState(sandbox.opts);
    assert.deepEqual(stateAfterUndo.userTags[sA.sessionId], ['seed', 'independent']);
    assert.deepEqual(stateAfterUndo.sessions[sA.sessionId]?.tags, ['seed', 'independent']);
    const listAfterUndo = await dispatchSessionTagsAction(
      { action: 'list', sessionId: sA.sessionId },
      { stateDir: sandbox.stateDir, autoIndex: false }
    );
    assert.deepEqual(listAfterUndo.tags, ['seed', 'independent']);
  }
});

test('post_verify read-back failure after successful rename rolls back session_batch_meta_v1.json and session_user_tags_v1.json', async (t) => {
  // Case 1: session_batch_meta_v1.json post_verify failure (async and sync)
  for (const modeLabel of ['async', 'sync']) {
    const sandbox = createSandbox(t, `acv-post-verify-meta-${modeLabel}-`);
    const sA = seedSession(sandbox, 'cf100001-1111-4111-8111-111111111111', {
      payloadBytes: 8 * 1024,
      label: `pvMeta-${modeLabel}`
    });

    assert.equal(
      (
        await dispatchSessionBatchAction(
          {
            action: 'update_tags',
            sessionIds: [sA.sessionId],
            mode: 'replace',
            tags: ['old']
          },
          sandbox.opts
        )
      ).ok,
      true
    );

    const txCountBefore = getSessionBatchState(sandbox.opts).transactions.length;
    const metaFilePath = path.resolve(path.join(sandbox.stateDir, BATCH_META_FILENAME));
    let metaRenamed = false;
    let postVerifyFailed = false;

    const origReadFile = fs.promises.readFile.bind(fs.promises);
    const origRename = fs.promises.rename.bind(fs.promises);
    const origReadFileSync = fs.readFileSync.bind(fs);
    const origRenameSync = fs.renameSync.bind(fs);

    const faultFs =
      modeLabel === 'async'
        ? {
            ...fs,
            promises: {
              ...fs.promises,
              rename: async (src, dst) => {
                const res = await origRename(src, dst);
                if (typeof dst === 'string' && path.resolve(dst) === metaFilePath) {
                  metaRenamed = true;
                }
                return res;
              },
              readFile: async (targetPath, ...rest) => {
                if (
                  metaRenamed &&
                  !postVerifyFailed &&
                  typeof targetPath === 'string' &&
                  path.resolve(targetPath) === metaFilePath
                ) {
                  postVerifyFailed = true;
                  const err = new Error(`injected EIO post_verify read-back on ${targetPath}`);
                  err.code = 'EIO';
                  throw err;
                }
                return origReadFile(targetPath, ...rest);
              }
            }
          }
        : {
            ...fs,
            promises: undefined,
            renameSync: (src, dst) => {
              const res = origRenameSync(src, dst);
              if (typeof dst === 'string' && path.resolve(dst) === metaFilePath) {
                metaRenamed = true;
              }
              return res;
            },
            readFileSync: (targetPath, ...rest) => {
              if (
                metaRenamed &&
                !postVerifyFailed &&
                typeof targetPath === 'string' &&
                path.resolve(targetPath) === metaFilePath
              ) {
                postVerifyFailed = true;
                const err = new Error(`injected EIO post_verify read-back on ${targetPath}`);
                err.code = 'EIO';
                throw err;
              }
              return origReadFileSync(targetPath, ...rest);
            }
          };

    const failedRes =
      modeLabel === 'async'
        ? await dispatchSessionBatchAction(
            {
              action: 'update_tags',
              sessionIds: [sA.sessionId],
              mode: 'replace',
              tags: ['new']
            },
            { ...sandbox.opts, fs: faultFs }
          )
        : batchUpdateTags(
            {
              sessionIds: [sA.sessionId],
              mode: 'replace',
              tags: ['new']
            },
            { ...sandbox.opts, fs: faultFs }
          );

    assert.equal(metaRenamed, true);
    assert.equal(postVerifyFailed, true);
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.rolledBack, true);

    const stateAfter = getSessionBatchState(sandbox.opts);
    assert.deepEqual(stateAfter.userTags[sA.sessionId], ['old']);
    assert.deepEqual(stateAfter.sessions[sA.sessionId]?.tags, ['old']);
    assert.equal(stateAfter.transactions.length, txCountBefore);
    assert.equal(
      stateAfter.transactions.some((tx) => tx.txId === failedRes.txId),
      false
    );
  }

  // Case 2: session_user_tags_v1.json post_verify failure in tag store dispatcher (set & clear) and batchUpdateTagsAsync
  {
    const sandbox = createSandbox(t, 'acv-post-verify-tags-');
    const sA = seedSession(sandbox, 'cf200001-1111-4111-8111-111111111111', {
      payloadBytes: 8 * 1024,
      label: 'pvTags'
    });
    const tagsFilePath = path.resolve(path.join(sandbox.stateDir, USER_TAGS_FILENAME));

    let armPostVerifyFail = false;
    let renamedWhileArmed = false;
    let postVerifyFailCount = 0;

    const origReadFile = fs.promises.readFile.bind(fs.promises);
    const origRename = fs.promises.rename.bind(fs.promises);
    const faultFs = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (src, dst) => {
          const res = await origRename(src, dst);
          if (armPostVerifyFail && typeof dst === 'string' && path.resolve(dst) === tagsFilePath) {
            renamedWhileArmed = true;
          }
          return res;
        },
        readFile: async (targetPath, ...rest) => {
          if (
            armPostVerifyFail &&
            renamedWhileArmed &&
            typeof targetPath === 'string' &&
            path.resolve(targetPath) === tagsFilePath
          ) {
            armPostVerifyFail = false;
            renamedWhileArmed = false;
            postVerifyFailCount += 1;
            const err = new Error(`injected EIO post_verify read-back on ${targetPath}`);
            err.code = 'EIO';
            throw err;
          }
          return origReadFile(targetPath, ...rest);
        }
      }
    };

    const dispatcher = createSessionSearchDispatcher({
      stateDir: sandbox.stateDir,
      autoIndex: false,
      fs: faultFs
    });

    assert.equal(
      (
        await dispatcher.dispatchSessionTagsAction({
          action: 'set',
          sessionId: sA.sessionId,
          tags: ['original']
        })
      ).ok,
      true
    );

    // 2a: tag store set post_verify failure
    armPostVerifyFail = true;
    await assert.rejects(
      () =>
        dispatcher.dispatchSessionTagsAction({
          action: 'set',
          sessionId: sA.sessionId,
          tags: ['replaced']
        }),
      (err) => err && err.code === 'SAVE_USER_TAGS_FAILED'
    );
    assert.equal(postVerifyFailCount, 1);
    assert.deepEqual(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], ['original']);
    assert.deepEqual(
      (
        await dispatcher.dispatchSessionTagsAction({
          action: 'list',
          sessionId: sA.sessionId
        })
      ).tags,
      ['original']
    );
    assert.deepEqual((await dispatcher.dispatchSessionTagsAction({ action: 'cloud' })).cloud, [
      { tag: 'original', count: 1 }
    ]);

    // 2b: tag store clear post_verify failure
    armPostVerifyFail = true;
    await assert.rejects(
      () =>
        dispatcher.dispatchSessionTagsAction({
          action: 'clear',
          sessionId: sA.sessionId
        }),
      (err) => err && err.code === 'SAVE_USER_TAGS_FAILED'
    );
    assert.equal(postVerifyFailCount, 2);
    assert.deepEqual(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], ['original']);
    assert.deepEqual(
      (
        await dispatcher.dispatchSessionTagsAction({
          action: 'list',
          sessionId: sA.sessionId
        })
      ).tags,
      ['original']
    );

    // 2c: batchUpdateTagsAsync user-tags post_verify failure
    const txCountBefore = getSessionBatchState(sandbox.opts).transactions.length;
    armPostVerifyFail = true;
    const batchFailRes = await dispatchSessionBatchAction(
      {
        action: 'update_tags',
        sessionIds: [sA.sessionId],
        mode: 'replace',
        tags: ['replaced-by-batch']
      },
      { ...sandbox.opts, fs: faultFs }
    );
    assert.equal(postVerifyFailCount, 3);
    assert.equal(batchFailRes.ok, false);
    assert.deepEqual(getSessionBatchState(sandbox.opts).userTags[sA.sessionId], ['original']);
    assert.equal(getSessionBatchState(sandbox.opts).transactions.length, txCountBefore);
  }
});

test('undoBatchTransactionAsync compensates manifest.json on post_verify read-back EIO and surfaces failed compensation', async (t) => {
  // Case 1: Delete Undo — one-shot post-rename readFile EIO on manifest.json followed by ordinary retry
  {
    const sandbox = createSandbox(t, 'acv-undo-manifest-pv-del-');
    const sA = seedSession(sandbox, 'cf300001-1111-4111-8111-111111111111', {
      payloadBytes: 8 * 1024,
      label: 'undoManifestDel'
    });

    assert.equal(
      (
        await dispatchSessionBatchAction(
          {
            action: 'update_tags',
            sessionIds: [sA.sessionId],
            mode: 'replace',
            tags: ['keep-tag']
          },
          sandbox.opts
        )
      ).ok,
      true
    );
    assert.equal(
      (
        await dispatchSessionBatchAction(
          { action: 'pin', sessionIds: [sA.sessionId], pinned: true },
          sandbox.opts
        )
      ).ok,
      true
    );

    const confirmToken = issueBatchConfirmToken({ action: 'delete', sessionIds: [sA.sessionId] });
    const delRes = await dispatchSessionBatchAction(
      {
        action: 'delete',
        sessionIds: [sA.sessionId],
        confirmed: true,
        confirmToken
      },
      sandbox.opts
    );
    assert.equal(delRes.ok, true);
    assert.equal(fs.existsSync(sA.sessionDir), false);

    const manifestPath = path.resolve(delRes.manifestPath);
    let manifestRenameCount = 0;
    let postVerifyFailed = false;
    const origRename = fs.promises.rename.bind(fs.promises);
    const origReadFile = fs.promises.readFile.bind(fs.promises);
    const faultFs = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (src, dst) => {
          const res = await origRename(src, dst);
          if (typeof dst === 'string' && path.resolve(dst) === manifestPath) {
            manifestRenameCount += 1;
          }
          return res;
        },
        readFile: async (targetPath, ...rest) => {
          if (
            manifestRenameCount === 1 &&
            !postVerifyFailed &&
            typeof targetPath === 'string' &&
            path.resolve(targetPath) === manifestPath
          ) {
            postVerifyFailed = true;
            const err = new Error(`injected EIO post_verify read-back on ${targetPath}`);
            err.code = 'EIO';
            throw err;
          }
          return origReadFile(targetPath, ...rest);
        }
      }
    };

    const undoFailRes = await dispatchSessionBatchAction(
      { action: 'undo', txId: delRes.txId },
      { ...sandbox.opts, fs: faultFs }
    );
    assert.equal(postVerifyFailed, true);
    assert.equal(
      manifestRenameCount,
      2,
      'expected commit rename plus compensating rollback rename'
    );
    assert.equal(undoFailRes.ok, false);
    assert.equal(undoFailRes.code, 'EIO');
    assert.equal(undoFailRes.rolledBack, true);

    const stateAfterFail = getSessionBatchState(sandbox.opts);
    const txAfterFail = stateAfterFail.transactions.find((tx) => tx.txId === delRes.txId);
    assert.ok(txAfterFail);
    assert.equal(txAfterFail.undoneAt, null);
    const manifestAfterFail = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifestAfterFail.undoneAt, null);
    assert.equal(fs.existsSync(sA.sessionDir), false);
    assert.equal((await verifyBackupIntegrityAsync(delRes.txId, sandbox.opts)).ok, true);

    // Ordinary retry must restore both session files and tags/pin (not TX_ALREADY_UNDONE)
    const retryRes = await dispatchSessionBatchAction(
      { action: 'undo', txId: delRes.txId },
      sandbox.opts
    );
    assert.equal(retryRes.ok, true);
    assert.equal(fs.existsSync(sA.sessionDir), true);
    verifyDirectoryMatchesManifestSync(sA.sessionDir, sA.initialManifest, fs);

    const stateAfterRetry = getSessionBatchState(sandbox.opts);
    assert.deepEqual(stateAfterRetry.userTags[sA.sessionId], ['keep-tag']);
    assert.deepEqual(stateAfterRetry.sessions[sA.sessionId]?.tags, ['keep-tag']);
    assert.equal(stateAfterRetry.sessions[sA.sessionId]?.pinned, true);
    const txAfterRetry = stateAfterRetry.transactions.find((tx) => tx.txId === delRes.txId);
    assert.ok(txAfterRetry && typeof txAfterRetry.undoneAt === 'string' && txAfterRetry.undoneAt);
    const manifestAfterRetry = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifestAfterRetry.undoneAt, txAfterRetry.undoneAt);
  }

  // Case 2: Tag-only Undo — one-shot post-rename readFile EIO on manifest.json followed by ordinary retry
  {
    const sandbox = createSandbox(t, 'acv-undo-manifest-pv-tags-');
    const sT = seedSession(sandbox, 'cf300002-2222-4222-8222-222222222222', {
      payloadBytes: 4 * 1024,
      label: 'undoManifestTags'
    });

    assert.equal(
      (
        await dispatchSessionBatchAction(
          {
            action: 'update_tags',
            sessionIds: [sT.sessionId],
            mode: 'replace',
            tags: ['original-tag']
          },
          sandbox.opts
        )
      ).ok,
      true
    );

    const tagTx = await dispatchSessionBatchAction(
      {
        action: 'update_tags',
        sessionIds: [sT.sessionId],
        mode: 'replace',
        tags: ['updated-tag']
      },
      sandbox.opts
    );
    assert.equal(tagTx.ok, true);

    const manifestPath = path.resolve(
      tagTx.manifestPath || path.join(tagTx.backupDir, MANIFEST_FILENAME)
    );
    let manifestRenameCount = 0;
    let postVerifyFailed = false;
    const origRename = fs.promises.rename.bind(fs.promises);
    const origReadFile = fs.promises.readFile.bind(fs.promises);
    const faultFs = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (src, dst) => {
          const res = await origRename(src, dst);
          if (typeof dst === 'string' && path.resolve(dst) === manifestPath) {
            manifestRenameCount += 1;
          }
          return res;
        },
        readFile: async (targetPath, ...rest) => {
          if (
            manifestRenameCount === 1 &&
            !postVerifyFailed &&
            typeof targetPath === 'string' &&
            path.resolve(targetPath) === manifestPath
          ) {
            postVerifyFailed = true;
            const err = new Error(`injected EIO post_verify read-back on ${targetPath}`);
            err.code = 'EIO';
            throw err;
          }
          return origReadFile(targetPath, ...rest);
        }
      }
    };

    const undoFailRes = await dispatchSessionBatchAction(
      { action: 'undo', txId: tagTx.txId },
      { ...sandbox.opts, fs: faultFs }
    );
    assert.equal(postVerifyFailed, true);
    assert.equal(manifestRenameCount, 2);
    assert.equal(undoFailRes.ok, false);
    assert.equal(undoFailRes.code, 'EIO');
    assert.equal(undoFailRes.rolledBack, true);

    const stateAfterFail = getSessionBatchState(sandbox.opts);
    const txAfterFail = stateAfterFail.transactions.find((tx) => tx.txId === tagTx.txId);
    assert.ok(txAfterFail);
    assert.equal(txAfterFail.undoneAt, null);
    assert.deepEqual(stateAfterFail.userTags[sT.sessionId], ['updated-tag']);
    assert.deepEqual(stateAfterFail.sessions[sT.sessionId]?.tags, ['updated-tag']);
    const manifestAfterFail = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifestAfterFail.undoneAt, null);

    const retryRes = await dispatchSessionBatchAction(
      { action: 'undo', txId: tagTx.txId },
      sandbox.opts
    );
    assert.equal(retryRes.ok, true);
    const stateAfterRetry = getSessionBatchState(sandbox.opts);
    assert.deepEqual(stateAfterRetry.userTags[sT.sessionId], ['original-tag']);
    assert.deepEqual(stateAfterRetry.sessions[sT.sessionId]?.tags, ['original-tag']);
    const txAfterRetry = stateAfterRetry.transactions.find((tx) => tx.txId === tagTx.txId);
    assert.ok(txAfterRetry && typeof txAfterRetry.undoneAt === 'string' && txAfterRetry.undoneAt);
    const manifestAfterRetry = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifestAfterRetry.undoneAt, txAfterRetry.undoneAt);
  }

  // Case 3: Failed manifest compensation after post_verify failure surfaces rolledBack:false & rollbackErrors
  {
    const sandbox = createSandbox(t, 'acv-undo-manifest-pv-rbfail-');
    const sF = seedSession(sandbox, 'cf300003-3333-4333-8333-333333333333', {
      payloadBytes: 4 * 1024,
      label: 'undoManifestRbFail'
    });
    const confirmToken = issueBatchConfirmToken({ action: 'delete', sessionIds: [sF.sessionId] });
    const delRes = await dispatchSessionBatchAction(
      {
        action: 'delete',
        sessionIds: [sF.sessionId],
        confirmed: true,
        confirmToken
      },
      sandbox.opts
    );
    assert.equal(delRes.ok, true);

    const manifestPath = path.resolve(delRes.manifestPath);
    let manifestRenameCount = 0;
    let postVerifyFailed = false;
    const origRename = fs.promises.rename.bind(fs.promises);
    const origReadFile = fs.promises.readFile.bind(fs.promises);
    const faultFs = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (src, dst) => {
          if (typeof dst === 'string' && path.resolve(dst) === manifestPath) {
            manifestRenameCount += 1;
            if (manifestRenameCount >= 2) {
              const err = new Error(`injected EIO compensating rename on ${dst}`);
              err.code = 'EIO';
              throw err;
            }
          }
          return origRename(src, dst);
        },
        readFile: async (targetPath, ...rest) => {
          if (
            manifestRenameCount === 1 &&
            !postVerifyFailed &&
            typeof targetPath === 'string' &&
            path.resolve(targetPath) === manifestPath
          ) {
            postVerifyFailed = true;
            const err = new Error(`injected EIO post_verify read-back on ${targetPath}`);
            err.code = 'EIO';
            throw err;
          }
          return origReadFile(targetPath, ...rest);
        }
      }
    };

    const undoFailRes = await dispatchSessionBatchAction(
      { action: 'undo', txId: delRes.txId },
      { ...sandbox.opts, fs: faultFs }
    );
    assert.equal(postVerifyFailed, true);
    assert.equal(undoFailRes.ok, false);
    assert.equal(undoFailRes.rolledBack, false);
    assert.ok(Array.isArray(undoFailRes.rollbackErrors) && undoFailRes.rollbackErrors.length > 0);
    assert.equal(
      undoFailRes.rollbackErrors.some(
        (entry) => entry && entry.phase === 'rename' && entry.code === 'EIO'
      ),
      true
    );
  }

  // Case 4: Pre-rename failure on manifest.json does NOT trigger a compensating manifest write
  {
    const sandbox = createSandbox(t, 'acv-undo-manifest-prerename-');
    const sP = seedSession(sandbox, 'cf300004-4444-4444-8444-444444444444', {
      payloadBytes: 4 * 1024,
      label: 'undoManifestPreRename'
    });
    const confirmToken = issueBatchConfirmToken({ action: 'delete', sessionIds: [sP.sessionId] });
    const delRes = await dispatchSessionBatchAction(
      {
        action: 'delete',
        sessionIds: [sP.sessionId],
        confirmed: true,
        confirmToken
      },
      sandbox.opts
    );
    assert.equal(delRes.ok, true);

    const manifestPath = path.resolve(delRes.manifestPath);
    let manifestRenameAttempts = 0;
    const origRename = fs.promises.rename.bind(fs.promises);
    const faultFs = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (src, dst) => {
          if (typeof dst === 'string' && path.resolve(dst) === manifestPath) {
            manifestRenameAttempts += 1;
            const err = new Error(`injected EIO pre-rename on ${dst}`);
            err.code = 'EIO';
            throw err;
          }
          return origRename(src, dst);
        }
      }
    };

    const undoFailRes = await dispatchSessionBatchAction(
      { action: 'undo', txId: delRes.txId },
      { ...sandbox.opts, fs: faultFs }
    );
    assert.equal(undoFailRes.ok, false);
    assert.equal(undoFailRes.rolledBack, true);
    assert.equal(
      manifestRenameAttempts,
      1,
      'pre-rename failure should not issue a compensating manifest rewrite'
    );
    const manifestAfterFail = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifestAfterFail.undoneAt, null);

    const retryRes = await dispatchSessionBatchAction(
      { action: 'undo', txId: delRes.txId },
      sandbox.opts
    );
    assert.equal(retryRes.ok, true);
    assert.equal(fs.existsSync(sP.sessionDir), true);
  }
});

function seedExportTranscriptSession(sandbox, sessionId, idx, turnsCount = 12) {
  const sessionDir = path.join(sandbox.brainDir, sessionId);
  const logsDir = path.join(sessionDir, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const lines = [];
  let stepIndex = 1;
  for (let t = 0; t < turnsCount; t += 1) {
    lines.push(
      JSON.stringify({
        step_index: stepIndex++,
        type: 'USER_INPUT',
        created_at: `2026-12-28T10:${String(t % 60).padStart(2, '0')}:00.000Z`,
        content: `<USER_REQUEST>\nSession ${idx} turn ${t}: token sk-proj-SampleOpenAiKey1234567890 path /Users/alice/p-${idx}/f-${t}.js ${'x'.repeat(120)}\n</USER_REQUEST>`
      }),
      JSON.stringify({
        step_index: stepIndex++,
        type: 'PLANNER_RESPONSE',
        created_at: `2026-12-28T10:${String(t % 60).padStart(2, '0')}:05.000Z`,
        model: 'gemini-2.5-pro',
        thinking: `Thinking ${idx}-${t} dev${idx}@example.org ${'y'.repeat(80)}`,
        tool_calls: [
          {
            name: 'read_file',
            args: {
              path: `/Users/alice/p-${idx}/src/mod_${t}.js`,
              api_key: 'sk-ant-secretvalue1234567890'
            }
          }
        ],
        content: `Response ${idx}-${t}:\n\n\`\`\`js\nconst v = ${t};\n\`\`\`\n${'z'.repeat(140)}`
      })
    );
  }
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
  return { sessionId, sessionDir, transcriptPath };
}

test('async batch export: lock-free routing allows concurrent pin without lock starvation, keeps event-loop lag bounded, and verifies SHA-256 asynchronously', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-export-lockfree-');
  const sessionIds = [];
  for (let i = 0; i < 20; i += 1) {
    const sid = `aa100000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    sessionIds.push(sid);
    seedExportTranscriptSession(sandbox, sid, i + 1, 15);
  }

  // 1. Verify all three export action aliases bypass withBatchStateLock while in-flight
  for (const action of ['export', 'export_sessions', 'batch_export']) {
    const outDir = path.join(sandbox.rootDir, `out-alias-${action}`);
    let exportFinished = false;
    const delayedFs = Object.create(fs);
    const delayedPromises = Object.create(fs.promises);
    delayedPromises.lstat = async (targetPath, ...rest) => {
      if (typeof targetPath === 'string' && targetPath.includes(sessionIds[0])) {
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return fs.promises.lstat(targetPath, ...rest);
    };
    Object.defineProperty(delayedFs, 'promises', {
      value: delayedPromises,
      enumerable: true,
      configurable: true
    });

    const exportPromise = dispatchSessionBatchAction(
      {
        action,
        sessionIds: sessionIds.slice(0, 4),
        format: 'html',
        outputDir: outDir,
        bundle: true
      },
      { ...sandbox.opts, fs: delayedFs }
    ).then((res) => {
      exportFinished = true;
      return res;
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    const pinStart = performance.now();
    const pinRes = await dispatchSessionBatchAction(
      { action: 'pin', sessionIds: [sessionIds[0]], pinned: true },
      sandbox.opts
    );
    const pinElapsedMs = performance.now() - pinStart;
    assert.equal(pinRes.ok, true, `${action}: concurrent pin must succeed`);
    assert.equal(
      exportFinished,
      false,
      `${action}: concurrent pin must complete while export is still in flight`
    );
    assert.ok(
      pinElapsedMs < 40,
      `${action}: concurrent pin latency expected < 40 ms, got ${pinElapsedMs.toFixed(2)} ms`
    );

    const expRes = await exportPromise;
    assert.equal(expRes.ok, true, `${action}: export must succeed`);
    assert.equal(expRes.exportedCount, 4);
  }

  // 2. Measure event-loop lag and verify async SHA-256 verification (zero sync openSync on output files)
  const outDir20 = path.join(sandbox.rootDir, 'out-20-html');
  const tracker = createReadCountingFs(outDir20);
  const measured = await measureEventLoopStall(async () => {
    const expPromise = dispatchSessionBatchAction(
      {
        action: 'export',
        sessionIds,
        format: 'html',
        outputDir: outDir20,
        bundle: true,
        includeThinking: true,
        includeTools: true
      },
      { ...sandbox.opts, fs: tracker.spyFs }
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const pinStart = performance.now();
    const pinRes = await dispatchSessionBatchAction(
      { action: 'pin', sessionIds: [sessionIds[1]], pinned: true },
      sandbox.opts
    );
    const pinLatencyMs = performance.now() - pinStart;
    const expRes = await expPromise;
    return { expRes, pinRes, pinLatencyMs };
  });

  assert.equal(measured.result.expRes.ok, true);
  assert.equal(measured.result.pinRes.ok, true);
  assert.equal(measured.result.expRes.exportedCount, 20);
  assert.ok(
    measured.result.pinLatencyMs < 40,
    `concurrent pin latency during 20-session HTML export expected < 40 ms, got ${measured.result.pinLatencyMs.toFixed(2)} ms`
  );
  assert.ok(
    measured.maxStallMs < 150,
    `20-session HTML export max event-loop stall expected < 150 ms, got ${measured.maxStallMs.toFixed(2)} ms`
  );
  const readStats = tracker.getStats();
  assert.equal(
    readStats.syncPayloadOpens,
    0,
    'writeAndVerifyExportBufferAsync must use computeFileSha256Async rather than sync openSync'
  );
  assert.equal(
    readStats.asyncReadOpens,
    21,
    'expected 20 per-session HTML files + 1 bundle HTML file verified asynchronously'
  );

  // 3. Verify EXPORT_BYTE_VERIFY_FAILED is thrown when post-write async SHA-256 read detects mismatch
  const corruptOutDir = path.join(sandbox.rootDir, 'out-corrupt-verify');
  const corruptFs = Object.create(fs);
  const corruptPromises = Object.create(fs.promises);
  corruptPromises.open = async (targetPath, flags, mode) => {
    const fh = await fs.promises.open(targetPath, flags, mode);
    if (
      typeof targetPath === 'string' &&
      path.resolve(targetPath).startsWith(path.resolve(corruptOutDir)) &&
      flags === 'r'
    ) {
      const origRead = fh.read.bind(fh);
      fh.read = async (buf, offset, length, position) => {
        const res = await origRead(buf, offset, length, position);
        if (res.bytesRead > 0) {
          buf[offset] ^= 0xff;
        }
        return res;
      };
    }
    return fh;
  };
  Object.defineProperty(corruptFs, 'promises', {
    value: corruptPromises,
    enumerable: true,
    configurable: true
  });

  const corruptRes = await dispatchSessionBatchAction(
    {
      action: 'export',
      sessionIds: [sessionIds[0]],
      format: 'md',
      outputDir: corruptOutDir
    },
    { ...sandbox.opts, fs: corruptFs }
  );
  assert.equal(corruptRes.ok, false);
  assert.equal(corruptRes.code, 'EXPORT_BYTE_VERIFY_FAILED');
});

test('async batch export: single-pass rendering skips unused formats and avoids duplicate HTML renders', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-export-singlepass-');
  const sessionIds = [
    'ab100000-0000-4000-8000-000000000001',
    'ab100000-0000-4000-8000-000000000002',
    'ab100000-0000-4000-8000-000000000003'
  ];
  sessionIds.forEach((sid, idx) => seedExportTranscriptSession(sandbox, sid, idx + 1, 6));

  const exportModPath = require.resolve('../lib/meter-session-export');
  const batchModPath = require.resolve('../lib/meter-session-batch');
  const origExportCache = require.cache[exportModPath];
  const origBatchCache = require.cache[batchModPath];
  const realExportMod = require(exportModPath);

  let mdRenderCount = 0;
  let htmlRenderCount = 0;
  const wrappedExportMod = {
    ...realExportMod,
    renderTranscriptMarkdown(...args) {
      mdRenderCount += 1;
      return realExportMod.renderTranscriptMarkdown(...args);
    },
    renderTranscriptHtml(...args) {
      htmlRenderCount += 1;
      return realExportMod.renderTranscriptHtml(...args);
    }
  };

  require.cache[exportModPath] = {
    id: exportModPath,
    filename: exportModPath,
    loaded: true,
    exports: wrappedExportMod
  };
  delete require.cache[batchModPath];

  try {
    const { batchExportSessions: spiedBatchExport } = require(batchModPath);

    // HTML with outputDir + bundle: true -> 0 md renders, exactly 3 html renders (1 per session)
    mdRenderCount = 0;
    htmlRenderCount = 0;
    const htmlDirRes = await spiedBatchExport(
      {
        sessionIds,
        format: 'html',
        outputDir: path.join(sandbox.rootDir, 'out-html'),
        bundle: true
      },
      sandbox.opts
    );
    assert.equal(htmlDirRes.ok, true);
    assert.equal(mdRenderCount, 0, 'renderTranscriptMarkdown must not run for HTML export');
    assert.equal(
      htmlRenderCount,
      sessionIds.length,
      'renderTranscriptHtml must run at most once per session for HTML dir+bundle export'
    );

    // HTML with returnContent: true -> 0 md renders, exactly 3 html renders
    mdRenderCount = 0;
    htmlRenderCount = 0;
    const htmlInlineRes = await spiedBatchExport(
      {
        sessionIds,
        format: 'html',
        returnContent: true
      },
      sandbox.opts
    );
    assert.equal(htmlInlineRes.ok, true);
    assert.equal(mdRenderCount, 0);
    assert.equal(htmlRenderCount, sessionIds.length);

    // JSON with outputDir + bundle: true -> 0 md renders, 0 html renders
    mdRenderCount = 0;
    htmlRenderCount = 0;
    const jsonDirRes = await spiedBatchExport(
      {
        sessionIds,
        format: 'json',
        outputDir: path.join(sandbox.rootDir, 'out-json'),
        bundle: true
      },
      sandbox.opts
    );
    assert.equal(jsonDirRes.ok, true);
    assert.equal(mdRenderCount, 0, 'renderTranscriptMarkdown must not run for JSON export');
    assert.equal(htmlRenderCount, 0, 'renderTranscriptHtml must not run for JSON export');

    // MD with outputDir + bundle: true -> exactly 3 md renders, 0 html renders
    mdRenderCount = 0;
    htmlRenderCount = 0;
    const mdDirRes = await spiedBatchExport(
      {
        sessionIds,
        format: 'md',
        outputDir: path.join(sandbox.rootDir, 'out-md'),
        bundle: true
      },
      sandbox.opts
    );
    assert.equal(mdDirRes.ok, true);
    assert.equal(mdRenderCount, sessionIds.length);
    assert.equal(htmlRenderCount, 0);
  } finally {
    if (origExportCache) {
      require.cache[exportModPath] = origExportCache;
    } else {
      delete require.cache[exportModPath];
    }
    if (origBatchCache) {
      require.cache[batchModPath] = origBatchCache;
    } else {
      delete require.cache[batchModPath];
    }
  }
});

test('async batch export: deterministic ordering for skipMissing true/false and byte-identical parity with sync-only fs fallback', async (t) => {
  const sandbox = createSandbox(t, 'acv-async-export-order-');
  const s1 = 'ac100000-0000-4000-8000-000000000001';
  const s2Missing = 'ac100000-0000-4000-8000-000000000002';
  const s3 = 'ac100000-0000-4000-8000-000000000003';
  const s4Missing = 'ac100000-0000-4000-8000-000000000004';
  const s5 = 'ac100000-0000-4000-8000-000000000005';

  seedExportTranscriptSession(sandbox, s1, 1, 5);
  seedExportTranscriptSession(sandbox, s3, 3, 5);
  seedExportTranscriptSession(sandbox, s5, 5, 5);
  const allIds = [s1, s2Missing, s3, s4Missing, s5];

  // Delay earlier sessions so later sessions resolve first in the concurrency pool
  const staggeredFs = Object.create(fs);
  const staggeredPromises = Object.create(fs.promises);
  staggeredPromises.lstat = async (targetPath, ...rest) => {
    if (typeof targetPath === 'string') {
      if (targetPath.includes(s1) || targetPath.includes(s2Missing)) {
        await new Promise((resolve) => setTimeout(resolve, 35));
      } else if (targetPath.includes(s3)) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
    return fs.promises.lstat(targetPath, ...rest);
  };
  Object.defineProperty(staggeredFs, 'promises', {
    value: staggeredPromises,
    enumerable: true,
    configurable: true
  });

  // skipMissing: false must fail deterministically on the FIRST missing session (s2Missing, not s4Missing)
  const failRes = await batchExportSessions(
    {
      sessionIds: allIds,
      format: 'md',
      returnContent: true,
      skipMissing: false
    },
    { ...sandbox.opts, fs: staggeredFs }
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 'TRANSCRIPT_NOT_FOUND');
  assert.equal(failRes.sessionId, s2Missing);

  // skipMissing: true must preserve input order for exportedFiles, numbered filenames, and skippedSessions
  const skipOutDir = path.join(sandbox.rootDir, 'out-skip-true');
  const skipRes = await batchExportSessions(
    {
      sessionIds: allIds,
      format: 'md',
      outputDir: skipOutDir,
      bundle: true,
      skipMissing: true
    },
    { ...sandbox.opts, fs: staggeredFs }
  );
  assert.equal(skipRes.ok, true);
  assert.deepEqual(
    skipRes.files.map((f) => f.sessionId),
    [s1, s3, s5]
  );
  assert.equal(path.basename(skipRes.files[0].savedPath).startsWith('01-'), true);
  assert.equal(path.basename(skipRes.files[1].savedPath).startsWith('02-'), true);
  assert.equal(path.basename(skipRes.files[2].savedPath).startsWith('03-'), true);
  assert.deepEqual(skipRes.skippedSessions, [
    { sessionId: s2Missing, reason: 'TRANSCRIPT_NOT_FOUND' },
    { sessionId: s4Missing, reason: 'TRANSCRIPT_NOT_FOUND' }
  ]);

  // Sync-only fs (without fs.promises) must produce byte-identical outputs and redactionStats across md/html/json
  const syncOnlyFs = {};
  for (const key of Object.keys(fs)) {
    if (key === 'promises') continue;
    const val = fs[key];
    syncOnlyFs[key] = typeof val === 'function' ? val.bind(fs) : val;
  }

  const validIds = [s1, s3, s5];
  const fixedExportedAt = '2026-12-28T12:00:00.000Z';
  for (const format of ['md', 'html', 'json']) {
    const asyncOutDir = path.join(sandbox.rootDir, `parity-async-${format}`);
    const syncOutDir = path.join(sandbox.rootDir, `parity-sync-${format}`);
    const common = {
      sessionIds: validIds,
      format,
      bundle: true,
      includeThinking: true,
      includeTools: true,
      redactSecrets: true,
      redactPiiAndPaths: true,
      exportedAt: fixedExportedAt
    };

    const asyncRes = await batchExportSessions({ ...common, outputDir: asyncOutDir }, sandbox.opts);
    const syncRes = await batchExportSessions(
      { ...common, outputDir: syncOutDir },
      { ...sandbox.opts, fs: syncOnlyFs }
    );

    assert.equal(asyncRes.ok, true);
    assert.equal(syncRes.ok, true);
    assert.equal(asyncRes.totalBytes, syncRes.totalBytes);
    assert.equal(asyncRes.bundleSha256, syncRes.bundleSha256);
    assert.deepEqual(asyncRes.redactionStats, syncRes.redactionStats);
    assert.deepEqual(
      asyncRes.files.map((f) => [f.sessionId, path.basename(f.savedPath), f.byteLength, f.sha256]),
      syncRes.files.map((f) => [f.sessionId, path.basename(f.savedPath), f.byteLength, f.sha256])
    );

    // Also verify outputPath and returnContent: true produce identical bundleSha256 & redactionStats
    const outputPathFile = path.join(sandbox.rootDir, `parity-outpath.${format}`);
    const pathRes = await batchExportSessions(
      { ...common, bundle: false, outputPath: outputPathFile },
      sandbox.opts
    );
    const inlineRes = await batchExportSessions(
      { ...common, bundle: false, returnContent: true },
      sandbox.opts
    );
    assert.equal(pathRes.ok, true);
    assert.equal(inlineRes.ok, true);
    assert.equal(pathRes.bundleSha256, asyncRes.bundleSha256);
    assert.equal(inlineRes.bundleSha256, asyncRes.bundleSha256);
    assert.deepEqual(pathRes.redactionStats, asyncRes.redactionStats);
    assert.deepEqual(inlineRes.redactionStats, asyncRes.redactionStats);
  }
});
