'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT_DIR = path.resolve(__dirname, '..');
const storage = require(path.join(ROOT_DIR, 'lib', 'meter-storage.js'));
const collector = require(path.join(ROOT_DIR, 'lib', 'meter-collector.js'));

const W54_WHITE_LIST_FILES = [
  'lib/meter-collector.js',
  'lib/live-host.js',
  'lib/meter-storage.js',
  'tests/meter-w54-history-input-consistency.test.js',
  'tests/meter-w54-history-request-lifetime.test.js',
  'tests/meter-w54-ledger-archive-concurrency.test.js'
];

function makeIsolatedTempDir(prefix) {
  const baseTmp = os.tmpdir();
  fs.mkdirSync(baseTmp, { recursive: true });
  return fs.mkdtempSync(path.join(baseTmp, prefix));
}

function scanJsOrdinaryComments(rawCode) {
  let code = String(rawCode || '');
  let line = 1;
  if (code.startsWith('#!')) {
    const nlIdx = code.indexOf('\n');
    if (nlIdx === -1) return [];
    code = code.slice(nlIdx + 1);
    line = 2;
  }
  const hits = [];
  const len = code.length;
  const regexPrevKeywords = new Set([
    'return', 'case', 'throw', 'else', 'do', 'in', 'instanceof',
    'typeof', 'void', 'delete', 'new', 'of', 'await', 'yield'
  ]);
  let i = 0;
  let lastTokType = 'punct';
  let lastTokVal = '';
  const tplStack = [];

  const advanceLine = (ch, nextCh) => {
    if (ch === '\r') {
      line += 1;
      return nextCh === '\n' ? 2 : 1;
    }
    if (ch === '\n') {
      line += 1;
      return 1;
    }
    return 0;
  };

  while (i < len) {
    if (tplStack.length > 0 && tplStack[tplStack.length - 1] === 0) {
      while (i < len) {
        const c = code[i];
        if (c === '\\') {
          const step = advanceLine(code[i + 1], code[i + 2]);
          i += step > 0 ? (1 + step) : 2;
          continue;
        }
        if (c === '`') {
          tplStack.pop();
          i += 1;
          lastTokType = 'val';
          lastTokVal = '`';
          break;
        }
        if (c === '$' && code[i + 1] === '{') {
          tplStack[tplStack.length - 1] = 1;
          i += 2;
          lastTokType = 'punct';
          lastTokVal = '${';
          break;
        }
        const nl = advanceLine(c, code[i + 1]);
        if (nl > 0) { i += nl; continue; }
        i += 1;
      }
      continue;
    }
    const ch = code[i];
    const nl = advanceLine(ch, code[i + 1]);
    if (nl > 0) { i += nl; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') { i += 1; continue; }
    if (ch === '\'' || ch === '"') {
      const q = ch;
      i += 1;
      while (i < len) {
        if (code[i] === '\\') {
          const step = advanceLine(code[i + 1], code[i + 2]);
          i += step > 0 ? (1 + step) : 2;
          continue;
        }
        if (code[i] === q) break;
        const step = advanceLine(code[i], code[i + 1]);
        if (step > 0) { i += step; continue; }
        i += 1;
      }
      i += 1;
      lastTokType = 'val';
      lastTokVal = q;
      continue;
    }
    if (ch === '`') { tplStack.push(0); i += 1; continue; }
    if (ch === '{' && tplStack.length > 0 && tplStack[tplStack.length - 1] > 0) {
      tplStack[tplStack.length - 1] += 1;
      i += 1;
      lastTokType = 'punct';
      lastTokVal = '{';
      continue;
    }
    if (ch === '}' && tplStack.length > 0 && tplStack[tplStack.length - 1] > 0) {
      tplStack[tplStack.length - 1] -= 1;
      i += 1;
      if (tplStack[tplStack.length - 1] > 0) { lastTokType = 'punct'; lastTokVal = '}'; }
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const cLine = line;
      const start = i;
      i += 2;
      while (i < len && code[i] !== '\n' && code[i] !== '\r') i += 1;
      hits.push({ line: cLine, kind: 'line', preview: code.slice(start, i).trim().slice(0, 80) });
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const cLine = line;
      const start = i;
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) {
        const step = advanceLine(code[i], code[i + 1]);
        if (step > 0) { i += step; continue; }
        i += 1;
      }
      hits.push({ line: cLine, kind: 'block', preview: code.slice(start, Math.min(len, i + 2)).slice(0, 80) });
      i += 2;
      continue;
    }
    if (ch === '/') {
      const canRegex = lastTokType === 'punct'
        ? (lastTokVal !== ')' && lastTokVal !== ']' && lastTokVal !== '++' && lastTokVal !== '--')
        : (lastTokType === 'kw' && regexPrevKeywords.has(lastTokVal));
      if (canRegex) {
        let j = i + 1;
        let inCls = false;
        let valid = false;
        while (j < len && code[j] !== '\n' && code[j] !== '\r') {
          if (code[j] === '\\') { j += 2; continue; }
          if (code[j] === '[') { inCls = true; j += 1; continue; }
          if (code[j] === ']') { inCls = false; j += 1; continue; }
          if (code[j] === '/' && !inCls) {
            j += 1;
            while (j < len && /[a-z]/i.test(code[j])) j += 1;
            valid = true;
            break;
          }
          j += 1;
        }
        if (valid) { i = j; lastTokType = 'val'; lastTokVal = 'regex'; continue; }
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(code[i])) i += 1;
      const word = code.slice(start, i);
      lastTokType = regexPrevKeywords.has(word) ? 'kw' : 'val';
      lastTokVal = word;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < len && /[0-9A-Za-z_.]/.test(code[i])) i += 1;
      lastTokType = 'val';
      lastTokVal = 'num';
      continue;
    }
    if ((ch === '+' && code[i + 1] === '+') || (ch === '-' && code[i + 1] === '-')) {
      lastTokType = 'punct';
      lastTokVal = code.slice(i, i + 2);
      i += 2;
      continue;
    }
    lastTokType = 'punct';
    lastTokVal = ch;
    i += 1;
  }
  return hits;
}

function readMergedCallsByKey(ledgerJsonPath) {
  const merged = new Map();
  const res = storage.forEachSqliteLedgerCallSync(
    ledgerJsonPath,
    (call, key, tier) => {
      if (!merged.has(key)) merged.set(key, { call, tier });
    },
    { includeHot: true, includeColdArchive: true }
  );
  return { res, merged };
}

function makeCallRecord(key, { tokens = 13, timestamp = 1600000000000, date = '2020-09-13', source = 'desktop', cascadeId = '88888888-8888-4888-8888-000000000001' } = {}) {
  return {
    callId: key,
    responseId: key,
    cascadeId,
    stepIndex: 1,
    source,
    model: 'gemini-4-neon',
    inputTokens: Math.max(0, tokens - 2),
    outputTokens: Math.min(2, tokens),
    totalTokens: tokens,
    status: 'final',
    date,
    timestamp
  };
}

test('W54-3.1: 真实 WAL 独立连接验证先热后冷加锁：冷提交后热删除前并发写入收 BUSY、释放后重试成功，反向顺序搬迁 0 条，K 始终为 21', () => {
  const dir = makeIsolatedTempDir('ag-w54-wal-k21-');
  try {
    const ledgerPath = path.join(dir, 'pricing_ledger_v1.json');
    const nowMs = 2000000000000;
    const oldTs = 1600000000000;
    const newTs = 1999999999999;

    assert.equal(storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      upserts: [{ key: 'K', value: makeCallRecord('K', { tokens: 13, timestamp: oldTs, date: '2020-09-13' }) }],
      deletes: [],
      version: '1.0.0',
      updatedAt: new Date(oldTs).toISOString()
    }).ok, true);

    let bSawBusyDuringHold = false;
    const archRes1 = storage.archiveOldSqliteLedgerCallsSync(ledgerPath, {
      retentionDays: 30,
      nowMs,
      _archiveHooks: {
        onAfterColdCommitBeforeHotDelete: () => {
          const bAttempt = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
            upserts: [{ key: 'K', value: makeCallRecord('K', { tokens: 21, timestamp: newTs, date: '2033-05-18' }) }],
            deletes: [],
            version: '1.0.0',
            updatedAt: new Date(newTs).toISOString()
          }, { busyTimeoutMs: 0, maxBusyAttempts: 1, busyRetryBaseDelayMs: 0 });
          assert.equal(bAttempt.ok, false);
          assert.match(String(bAttempt.error || ''), /locked|busy/i);
          bSawBusyDuringHold = true;
        }
      }
    });
    assert.equal(archRes1.ok, true);
    assert.equal(archRes1.archivedCount, 1);
    assert.equal(bSawBusyDuringHold, true);

    const bRetry = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      upserts: [{ key: 'K', value: makeCallRecord('K', { tokens: 21, timestamp: newTs, date: '2033-05-18' }) }],
      deletes: [],
      version: '1.0.0',
      updatedAt: new Date(newTs).toISOString()
    }, { busyTimeoutMs: 500, maxBusyAttempts: 3 });
    assert.equal(bRetry.ok, true);

    const merged1 = readMergedCallsByKey(ledgerPath);
    assert.equal(merged1.res.ok, true);
    assert.equal(merged1.merged.size, 1);
    assert.equal(merged1.merged.get('K').tier, 'hot');
    assert.equal(merged1.merged.get('K').call.totalTokens, 21);

    const dir2 = makeIsolatedTempDir('ag-w54-wal-k21-rev-');
    try {
      const ledgerPath2 = path.join(dir2, 'pricing_ledger_v1.json');
      storage.upsertSqliteLedgerCallsSync(ledgerPath2, {
        upserts: [{ key: 'K', value: makeCallRecord('K', { tokens: 13, timestamp: oldTs, date: '2020-09-13' }) }],
        deletes: [],
        version: '1.0.0',
        updatedAt: new Date(oldTs).toISOString()
      });
      storage.upsertSqliteLedgerCallsSync(ledgerPath2, {
        upserts: [{ key: 'K', value: makeCallRecord('K', { tokens: 21, timestamp: newTs, date: '2033-05-18' }) }],
        deletes: [],
        version: '1.0.0',
        updatedAt: new Date(newTs).toISOString()
      });
      const archRes2 = storage.archiveOldSqliteLedgerCallsSync(ledgerPath2, { retentionDays: 30, nowMs });
      assert.equal(archRes2.ok, true);
      assert.equal(archRes2.archivedCount, 0);
      assert.equal(archRes2.remainingCount, 1);
      const merged2 = readMergedCallsByKey(ledgerPath2);
      assert.equal(merged2.merged.size, 1);
      assert.equal(merged2.merged.get('K').call.totalTokens, 21);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W54-3.2: 513 条分批归档、双归档者与双写入者交错、逐点故障注入、跨时区日界、0/NULL 时间戳与空库校验', () => {
  const dir = makeIsolatedTempDir('ag-w54-513-faults-');
  try {
    const ledgerPath = path.join(dir, 'pricing_ledger_v1.json');
    const hotPath = storage.getPricingLedgerSqlitePath(ledgerPath);
    const coldPath = storage.getPricingLedgerColdArchivePath(ledgerPath);
    const nowMs = Date.UTC(2026, 11, 25, 2, 0, 0);
    const cutoffMs = nowMs - 30 * 86400000;

    const emptyWrite = storage.writeSqliteLedgerAllSync(ledgerPath, { version: '1.0.0', updatedAt: new Date(nowMs).toISOString(), calls: {} });
    assert.equal(emptyWrite.ok, true);
    const emptyArch = storage.archiveOldSqliteLedgerCallsSync(ledgerPath, { retentionDays: 30, nowMs });
    assert.equal(emptyArch.ok, true);
    assert.equal(emptyArch.archivedCount, 0);
    assert.equal(emptyArch.remainingCount, 0);

    const refMap = new Map();
    const calls = {};
    for (let i = 0; i < 510; i++) {
      const k = `old_${String(i).padStart(4, '0')}`;
      const rec = makeCallRecord(k, { tokens: 100 + i, timestamp: cutoffMs - (i + 1) * 60000, date: '2026-10-01' });
      calls[k] = rec;
      refMap.set(k, rec.totalTokens);
    }
    calls.old_zero_ts = makeCallRecord('old_zero_ts', { tokens: 77, timestamp: 0, date: '2026-10-02' });
    calls.old_null_ts = makeCallRecord('old_null_ts', { tokens: 88, timestamp: null, date: '2026-10-03' });
    calls.old_tz_edge = makeCallRecord('old_tz_edge', { tokens: 99, timestamp: 0, date: '2026-11-24' });
    calls.hot_recent_1 = makeCallRecord('hot_recent_1', { tokens: 555, timestamp: nowMs - 3600000, date: '2026-12-25' });
    calls.hot_tz_keep = makeCallRecord('hot_tz_keep', { tokens: 666, timestamp: 0, date: '2026-11-25' });
    for (const [k, v] of Object.entries(calls)) refMap.set(k, v.totalTokens);

    assert.equal(storage.writeSqliteLedgerAllSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(nowMs).toISOString(),
      calls
    }).ok, true);

    const dbNullFix = new DatabaseSync(hotPath);
    try {
      dbNullFix.prepare("UPDATE calls SET timestamp = NULL WHERE call_key = 'old_null_ts'").run();
      dbNullFix.prepare("UPDATE calls SET timestamp = 0 WHERE call_key IN ('old_zero_ts', 'old_tz_edge', 'hot_tz_keep')").run();
    } finally {
      dbNullFix.close();
    }

    const coldEpochBefore = storage.getSqliteWriteEpoch(coldPath);
    const hotEpochBefore = storage.getSqliteWriteEpoch(hotPath);

    const failColdWrite = storage.archiveOldSqliteLedgerCallsSync(ledgerPath, {
      retentionDays: 30,
      nowMs,
      tzOffsetMinutes: 480,
      _archiveHooks: {
        onBeforeColdCommit: () => {
          throw new Error('injected_cold_write_failure');
        }
      }
    });
    assert.equal(failColdWrite.ok, false);
    assert.equal(failColdWrite.archivedCount, 0);
    assert.equal(failColdWrite.partialCommitted, false);
    assert.equal(storage.getSqliteWriteEpoch(coldPath), coldEpochBefore);
    assert.equal(storage.getSqliteWriteEpoch(hotPath), hotEpochBefore);
    assert.equal(readMergedCallsByKey(ledgerPath).merged.size, refMap.size);

    const failAfterColdCommit = collector.archiveColdPricingLedger(dir, {
      retentionDays: 30,
      nowMs,
      tzOffsetMinutes: 480,
      _archiveHooks: {
        onAfterHotDeleteBeforeHotCommit: () => {
          throw new Error('injected_hot_commit_failure');
        }
      }
    });
    assert.equal(failAfterColdCommit.ok, false);
    assert.equal(failAfterColdCommit.archivedCount, 0);
    assert.equal(failAfterColdCommit.partialCommitted, true);
    assert.ok(failAfterColdCommit.coldCommittedCount === 256);
    assert.ok(storage.getSqliteWriteEpoch(coldPath) > coldEpochBefore);
    const hotAfterPartial = storage.readSqliteLedgerAllSync(ledgerPath);
    assert.equal(Object.keys(hotAfterPartial.calls).length, 515);
    const coldAfterPartial = storage.readSqliteColdArchiveAllSync(ledgerPath);
    assert.equal(Object.keys(coldAfterPartial.calls).length, 256);

    const updatedRec = makeCallRecord('old_0005', { tokens: 9999, timestamp: nowMs - 1000, date: '2026-12-25' });
    storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      upserts: [{ key: 'old_0005', value: updatedRec }],
      deletes: [],
      version: '1.0.0',
      updatedAt: new Date(nowMs).toISOString()
    });
    refMap.set('old_0005', 9999);

    let injectedBatch2Busy = false;
    let writer2Ran = false;
    const archWithBusyAndInterleave = storage.archiveOldSqliteLedgerCallsSync(ledgerPath, {
      retentionDays: 30,
      nowMs,
      tzOffsetMinutes: 480,
      includeArchivedCalls: false,
      busyRetryBaseDelayMs: 5,
      maxBusyAttempts: 5,
      _archiveHooks: {
        onAfterSelectBatch: ({ batchIndex }) => {
          if (batchIndex === 1 && !injectedBatch2Busy) {
            injectedBatch2Busy = true;
            const busyErr = new Error('SQLITE_BUSY: simulated batch 2 lock');
            busyErr.code = 'SQLITE_BUSY';
            busyErr.errcode = 5;
            throw busyErr;
          }
        },
        onAfterBatchCommitted: ({ batchIndex }) => {
          if (batchIndex === 0 && !writer2Ran) {
            writer2Ran = true;
            const w2Rec = makeCallRecord('old_0400', { tokens: 8888, timestamp: nowMs - 500, date: '2026-12-25' });
            storage.upsertSqliteLedgerCallsSync(ledgerPath, {
              upserts: [{ key: 'old_0400', value: w2Rec }],
              deletes: [],
              version: '1.0.0',
              updatedAt: new Date(nowMs).toISOString()
            });
            refMap.set('old_0400', 8888);

            const secondArch = storage.archiveOldSqliteLedgerCallsSync(ledgerPath, {
              retentionDays: 30,
              nowMs,
              tzOffsetMinutes: 480,
              batchSize: 64,
              includeArchivedCalls: false
            });
            assert.equal(secondArch.ok, true);
          }
        }
      }
    });
    assert.equal(archWithBusyAndInterleave.ok, true);
    assert.equal(archWithBusyAndInterleave.archivedCalls.length, 0);
    assert.ok(archWithBusyAndInterleave.maxBatchSize <= 256);

    const mergedAfterInterleave = readMergedCallsByKey(ledgerPath);
    assert.equal(mergedAfterInterleave.merged.size, refMap.size);
    for (const [k, expectedTok] of refMap.entries()) {
      assert.equal(mergedAfterInterleave.merged.get(k)?.call?.totalTokens, expectedTok, `mismatch on key ${k}`);
    }
    assert.equal(mergedAfterInterleave.merged.get('old_0005').tier, 'hot');
    assert.equal(mergedAfterInterleave.merged.get('old_0400').tier, 'hot');

    const rerunArch = storage.archiveOldSqliteLedgerCallsSync(ledgerPath, {
      retentionDays: 30,
      nowMs,
      tzOffsetMinutes: 480
    });
    assert.equal(rerunArch.ok, true);
    assert.equal(rerunArch.archivedCount, 0);
    assert.equal(rerunArch.remainingCount, 4);

    const failCountRes = storage.archiveOldSqliteLedgerCallsSync(ledgerPath, {
      retentionDays: 30,
      nowMs,
      tzOffsetMinutes: 480,
      _archiveHooks: {
        onBeforeRemainingCount: () => {
          throw new Error('injected_remaining_count_error');
        }
      }
    });
    assert.equal(failCountRes.ok, false);
    assert.equal(failCountRes.failedPhase, 'remaining_count');
    assert.equal(failCountRes.remainingCount, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W54-3.3: 长读事务持有旧 WAL 快照期间执行 513 条分批归档，读者释放后可写可 checkpoint 且临时目录可在 Windows 删除', () => {
  const dir = makeIsolatedTempDir('ag-w54-long-reader-wal-');
  let readerDb = null;
  try {
    const ledgerPath = path.join(dir, 'pricing_ledger_v1.json');
    const hotPath = storage.getPricingLedgerSqlitePath(ledgerPath);
    const coldPath = storage.getPricingLedgerColdArchivePath(ledgerPath);
    const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
    const oldBase = nowMs - 60 * 86400000;
    const calls = {};
    for (let i = 0; i < 513; i++) {
      const k = `lr_${String(i).padStart(4, '0')}`;
      calls[k] = makeCallRecord(k, { tokens: 200 + i, timestamp: oldBase - i * 1000, date: '2026-10-20' });
    }
    calls.lr_hot_keep = makeCallRecord('lr_hot_keep', { tokens: 777, timestamp: nowMs - 60000, date: '2026-12-25' });

    assert.equal(storage.writeSqliteLedgerAllSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(nowMs).toISOString(),
      calls
    }).ok, true);

    readerDb = new DatabaseSync(hotPath, { readOnly: true });
    readerDb.exec('PRAGMA query_only = ON;');
    readerDb.exec('BEGIN DEFERRED;');
    const beforeReaderCnt = readerDb.prepare('SELECT COUNT(*) AS cnt FROM calls').get().cnt;
    assert.equal(beforeReaderCnt, 514);

    const archRes = storage.archiveOldSqliteLedgerCallsSync(ledgerPath, {
      retentionDays: 30,
      nowMs,
      includeArchivedCalls: false
    });
    assert.equal(archRes.ok, true);
    assert.equal(archRes.archivedCount, 513);
    assert.equal(archRes.remainingCount, 1);
    assert.equal(archRes.batchesCompleted, 3);
    assert.equal(archRes.maxBatchSize, 256);
    assert.ok(Number.isFinite(archRes.maxTxHoldMs) && archRes.maxTxHoldMs >= 0);

    const stillSeesOldSnapshot = readerDb.prepare('SELECT COUNT(*) AS cnt FROM calls').get().cnt;
    assert.equal(stillSeesOldSnapshot, 514);

    readerDb.exec('COMMIT;');
    readerDb.close();
    readerDb = null;

    const postWrite = storage.upsertSqliteLedgerCallsSync(ledgerPath, {
      upserts: [{ key: 'lr_post_writer', value: makeCallRecord('lr_post_writer', { tokens: 321, timestamp: nowMs, date: '2026-12-25' }) }],
      deletes: [],
      version: '1.0.0',
      updatedAt: new Date(nowMs).toISOString()
    });
    assert.equal(postWrite.ok, true);

    for (const dbFile of [hotPath, coldPath]) {
      const checkConn = new DatabaseSync(dbFile);
      try {
        const cp = checkConn.prepare('PRAGMA wal_checkpoint(TRUNCATE);').get();
        assert.equal(cp.busy, 0);
      } finally {
        checkConn.close();
      }
    }
  } finally {
    if (readerDb) {
      try { readerDb.exec('ROLLBACK;'); } catch { }
      try { readerDb.close(); } catch { }
    }
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(fs.existsSync(dir), false);
  }
});

test('W54-3.4: 全部 6 个白名单 JS 文件词法级普通注释计数为 0', () => {
  for (const rel of W54_WHITE_LIST_FILES) {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs)) continue;
    const comments = scanJsOrdinaryComments(fs.readFileSync(abs, 'utf8'));
    assert.deepEqual(comments, [], `${rel} must contain 0 ordinary JS comments`);
  }
});
