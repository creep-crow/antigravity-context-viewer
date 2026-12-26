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
        if (nl > 0) {
          i += nl;
          continue;
        }
        i += 1;
      }
      continue;
    }

    const ch = code[i];
    const nl = advanceLine(ch, code[i + 1]);
    if (nl > 0) {
      i += nl;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }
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
        if (step > 0) {
          i += step;
          continue;
        }
        i += 1;
      }
      i += 1;
      lastTokType = 'val';
      lastTokVal = q;
      continue;
    }
    if (ch === '`') {
      tplStack.push(0);
      i += 1;
      continue;
    }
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
      if (tplStack[tplStack.length - 1] > 0) {
        lastTokType = 'punct';
        lastTokVal = '}';
      }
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
        if (step > 0) {
          i += step;
          continue;
        }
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
        if (valid) {
          i = j;
          lastTokType = 'val';
          lastTokVal = 'regex';
          continue;
        }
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

function buildUsageEventLine({ responseId = 'resp_K', stepIndex = 3, inp = 11, outp = 2, model = 'gemini-4-neon', content = 'ok', createdAt = '2026-12-25T10:00:00.000Z' } = {}) {
  return JSON.stringify({
    type: 'MODEL_RESPONSE',
    created_at: createdAt,
    step_index: stepIndex,
    response_id: responseId,
    chatModel: {
      model,
      usage: {
        inputTokens: inp,
        outputTokens: outp,
        cacheReadTokens: 0
      }
    },
    content
  });
}

function createVirtualFileHandle(fullBuf, stepPlan) {
  let closeCount = 0;
  let readCalls = 0;
  let planIdx = 0;
  const handle = {
    async read(targetBuf, offset, length, position) {
      readCalls += 1;
      const rule = planIdx < stepPlan.length ? stepPlan[planIdx++] : stepPlan[stepPlan.length - 1];
      if (typeof rule === 'function') {
        return rule({ targetBuf, offset, length, position, fullBuf, readCalls });
      }
      if (rule && rule.error) {
        throw rule.error;
      }
      if (rule && rule.overflow) {
        return { bytesRead: length + 5, buffer: targetBuf };
      }
      const maxSlice = Number.isInteger(rule) ? rule : length;
      if (maxSlice <= 0) return { bytesRead: 0, buffer: targetBuf };
      const avail = Math.max(0, fullBuf.length - position);
      const n = Math.min(length, maxSlice, avail);
      if (n > 0) fullBuf.copy(targetBuf, offset, position, position + n);
      return { bytesRead: n, buffer: targetBuf };
    },
    async close() {
      closeCount += 1;
    },
    getStats: () => ({ readCalls, closeCount })
  };
  return handle;
}

function encodeVarint(value) {
  let v = BigInt(value);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function pbFieldVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function pbFieldBytes(fieldNum, bufOrStr) {
  const payload = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload]);
}

function buildGenMetadataBlobForModel(stepIndex, modelName) {
  const stepMsg = Buffer.concat([
    pbFieldVarint(1, stepIndex),
    pbFieldBytes(2, modelName)
  ]);
  return Buffer.concat([
    pbFieldVarint(1, stepIndex),
    pbFieldBytes(4, modelName),
    pbFieldBytes(10, stepMsg)
  ]);
}

test('W54-1.1: checkChangedTranscriptsAreNoopAsync 覆盖逐字节短读、提前 EOF、越界、预算耗尽、EBUSY、等长替换与句柄关闭', async () => {
  const prefixBuf = Buffer.from('{}\n', 'utf8');
  const usageLine = buildUsageEventLine({ responseId: 'K', stepIndex: 3, inp: 11, outp: 2 });
  const deltaBuf = Buffer.from(`{}\n${usageLine}\n`, 'utf8');
  const fullBuf = Buffer.concat([prefixBuf, deltaBuf]);
  const filePath = path.join(os.tmpdir(), 'brain', '11111111-1111-4111-8111-000000000001', '.system_generated', 'logs', 'transcript.jsonl');

  const prevMap = new Map([[filePath, `${prefixBuf.length}:1000:101`]]);
  const nextMap = new Map([[filePath, `${fullBuf.length}:2000:101`]]);

  {
    const vh = createVirtualFileHandle(fullBuf, [65536, 512 * 1024]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, nextMap, 5, { openFile: async () => vh });
    assert.equal(noop, false);
    assert.equal(vh.getStats().closeCount, 1);
  }

  {
    const vh = createVirtualFileHandle(fullBuf, [1]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, nextMap, 5, { openFile: async () => vh });
    assert.equal(noop, false);
    assert.equal(vh.getStats().closeCount, 1);
    assert.ok(vh.getStats().readCalls >= fullBuf.length);
  }

  {
    const vh = createVirtualFileHandle(fullBuf, [3]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, nextMap, 5, { openFile: async () => vh });
    assert.equal(noop, false);
    assert.equal(vh.getStats().closeCount, 1);
  }

  {
    const vh = createVirtualFileHandle(fullBuf, [prefixBuf.length, 3, 0]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, nextMap, 5, { openFile: async () => vh });
    assert.equal(noop, false);
    assert.equal(vh.getStats().closeCount, 1);
  }

  {
    const vh = createVirtualFileHandle(fullBuf, [prefixBuf.length, 0]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, nextMap, 5, { openFile: async () => vh });
    assert.equal(noop, false);
    assert.equal(vh.getStats().closeCount, 1);
  }

  {
    const vh = createVirtualFileHandle(fullBuf, [prefixBuf.length, { overflow: true }]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, nextMap, 5, { openFile: async () => vh });
    assert.equal(noop, false);
    assert.equal(vh.getStats().closeCount, 1);
  }

  {
    const vh = createVirtualFileHandle(fullBuf, [1]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, nextMap, 5, {
      openFile: async () => vh,
      maxReadSteps: 5
    });
    assert.equal(noop, false);
    assert.equal(vh.getStats().closeCount, 1);
  }

  {
    const ebusy = new Error('resource busy');
    ebusy.code = 'EBUSY';
    const vh = createVirtualFileHandle(fullBuf, [{ error: ebusy }]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, nextMap, 5, { openFile: async () => vh });
    assert.equal(noop, false);
    assert.equal(vh.getStats().closeCount, 1);
  }

  {
    let opens = 0;
    const sameLenMap = new Map([[filePath, `${prefixBuf.length}:3000:101`]]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, sameLenMap, 5, {
      openFile: async () => { opens += 1; return createVirtualFileHandle(prefixBuf, [prefixBuf.length]); }
    });
    assert.equal(noop, false);
    assert.equal(opens, 0);
  }

  {
    const swappedInoMap = new Map([[filePath, `${fullBuf.length}:2000:999`]]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, swappedInoMap, 5, {
      openFile: async () => createVirtualFileHandle(fullBuf, [fullBuf.length])
    });
    assert.equal(noop, false);
  }

  {
    const harmlessLine = Buffer.from(JSON.stringify({ type: 'user', content: 'ping-noop' }) + '\n', 'utf8');
    const harmlessFull = Buffer.concat([prefixBuf, harmlessLine]);
    const vh = createVirtualFileHandle(harmlessFull, [1]);
    const nextHarmless = new Map([[filePath, `${harmlessFull.length}:4000:101`]]);
    const noop = await collector.checkChangedTranscriptsAreNoopAsync(prevMap, nextHarmless, 5, { openFile: async () => vh });
    assert.equal(noop, true);
    assert.equal(vh.getStats().closeCount, 1);
  }
});

test('W54-1.2: 含中文 UTF-8 逐字节分割、CRLF、无换行尾行、补换行、等长替换与截断重建均与冷启动参照一致', () => {
  const root = makeIsolatedTempDir('ag-w54-utf8-split-');
  try {
    const cid = '22222222-2222-4222-8222-000000000001';
    const trDir = path.join(root, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(trDir, { recursive: true });
    const trPath = path.join(trDir, 'transcript.jsonl');

    const line1 = JSON.stringify({ type: 'user', created_at: '2026-12-25T09:59:00.000Z', content: '你好世界中文测试' });
    const lineK = buildUsageEventLine({
      responseId: 'K',
      stepIndex: 3,
      inp: 11,
      outp: 2,
      content: '中文回复测试😀'
    });

    const summarizeRecords = (records) => {
      const eventIds = [];
      let totalTokens = 0;
      for (const r of records) {
        if (r && r.tot > 0 && r.eventId) {
          eventIds.push(r.eventId);
          totalTokens += r.tot;
        }
      }
      eventIds.sort();
      return { eventIds, totalTokens };
    };

    const runColdRef = () => {
      const st = fs.statSync(trPath);
      const freshCache = new Map();
      const loaded = collector.loadIncrementalTranscriptRecords(trPath, st, freshCache);
      return summarizeRecords(loaded.records);
    };

    const fullUtf8Buf = Buffer.from(`${line1}\r\n${lineK}\r\n`, 'utf8');
    fs.writeFileSync(trPath, fullUtf8Buf);
    const refFull = runColdRef();
    assert.deepEqual(refFull, { eventIds: ['K'], totalTokens: 13 });

    for (let splitAt = 1; splitAt < Math.min(fullUtf8Buf.length, 90); splitAt++) {
      const chunkedFs = {
        openSync: (p, flags) => fs.openSync(p, flags),
        closeSync: (fd) => fs.closeSync(fd),
        fstatSync: (fd) => fs.fstatSync(fd),
        statSync: (p) => fs.statSync(p),
        readSync: (fd, buf, offset, length, position) => {
          const stepCap = position < splitAt ? Math.min(length, splitAt - position) : Math.min(length, 3);
          return fs.readSync(fd, buf, offset, Math.max(1, stepCap), position);
        }
      };
      const st = fs.statSync(trPath);
      const loaded = collector.loadIncrementalTranscriptRecords(trPath, st, new Map(), { fsImpl: chunkedFs });
      assert.equal(loaded.ok, true);
      assert.deepEqual(summarizeRecords(loaded.records), refFull);
    }

    const incCache = new Map();
    fs.writeFileSync(trPath, `${line1}\r\n${lineK}`, 'utf8');
    const stNoNl = fs.statSync(trPath);
    const stepNoNl = collector.loadIncrementalTranscriptRecords(trPath, stNoNl, incCache);
    assert.equal(stepNoNl.ok, true);
    assert.deepEqual(summarizeRecords(stepNoNl.records), runColdRef());
    assert.equal(stepNoNl.cachedEntry.parsedOffset, Buffer.byteLength(`${line1}\r\n`, 'utf8'));

    fs.appendFileSync(trPath, '\r\n', 'utf8');
    const stAfterNl = fs.statSync(trPath);
    const stepAfterNl = collector.loadIncrementalTranscriptRecords(trPath, stAfterNl, incCache);
    assert.equal(stepAfterNl.ok, true);
    assert.equal(stepAfterNl.mode, 'incremental');
    assert.deepEqual(summarizeRecords(stepAfterNl.records), { eventIds: ['K'], totalTokens: 13 });
    assert.deepEqual(summarizeRecords(stepAfterNl.records), runColdRef());

    const sameLenLineK = buildUsageEventLine({
      responseId: 'K',
      stepIndex: 3,
      inp: 10,
      outp: 3,
      content: '中文回复测试😀'
    });
    const replacedContent = `${line1}\r\n${sameLenLineK}\r\n`;
    assert.equal(Buffer.byteLength(replacedContent, 'utf8'), Buffer.byteLength(`${line1}\r\n${lineK}\r\n`, 'utf8'));
    fs.writeFileSync(trPath, replacedContent, 'utf8');
    const futureSec = (Date.now() + 5000) / 1000;
    fs.utimesSync(trPath, futureSec, futureSec);
    const stReplaced = fs.statSync(trPath);
    const stepReplaced = collector.loadIncrementalTranscriptRecords(trPath, stReplaced, incCache);
    assert.equal(stepReplaced.ok, true);
    assert.equal(stepReplaced.mode, 'full');
    assert.deepEqual(summarizeRecords(stepReplaced.records), runColdRef());

    const truncatedLine = buildUsageEventLine({ responseId: 'K', stepIndex: 3, inp: 11, outp: 2, content: 'x' });
    fs.writeFileSync(trPath, `${truncatedLine}\n`, 'utf8');
    const stTrunc = fs.statSync(trPath);
    const stepTrunc = collector.loadIncrementalTranscriptRecords(trPath, stTrunc, incCache);
    assert.equal(stepTrunc.ok, true);
    assert.equal(stepTrunc.mode, 'full');
    assert.deepEqual(summarizeRecords(stepTrunc.records), { eventIds: ['K'], totalTokens: 13 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('W54-1.3: 屏障停在读取后与发布前补写 K 及乱序 A/B 发布均不会产生旧汇总配新签名', async (t) => {
  const root = makeIsolatedTempDir('ag-w54-barrier-publish-');
  const agDir = path.join(root, '.gemini', 'antigravity');
  const agCliDir = path.join(root, '.gemini', 'antigravity-cli');
  const stateDir = path.join(root, 'state');
  const cid = '33333333-3333-4333-8333-000000000001';
  const logDir = path.join(agDir, 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(agCliDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const trPath = path.join(logDir, 'transcript.jsonl');

  t.after(() => {
    collector.resetTokenHistoryMemoryCacheForTest();
    collector.transcriptFileCache.clear();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseLine = buildUsageEventLine({ responseId: 'base_1', stepIndex: 1, inp: 100, outp: 20 });
  const kLine = buildUsageEventLine({ responseId: 'K', stepIndex: 3, inp: 11, outp: 2 });
  fs.writeFileSync(trPath, `${baseLine}\n`, 'utf8');

  collector.resetTokenHistoryMemoryCacheForTest();
  collector.transcriptFileCache.clear();
  let appendedOnce = false;
  const outAfterDrift = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true,
    _afterReadHook: async () => {
      if (!appendedOnce) {
        appendedOnce = true;
        fs.appendFileSync(trPath, `${kLine}\n`, 'utf8');
      }
    }
  });
  assert.equal(outAfterDrift.summary.grandTotalTokens, 133);
  assert.ok(collector.getHistorySchedulerStatsForTest().sourceDriftRescans >= 1);

  const k2Line = buildUsageEventLine({ responseId: 'K2', stepIndex: 4, inp: 30, outp: 10 });
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  let enteredPublishA;
  const aAtBarrier = new Promise((r) => { enteredPublishA = r; });

  const promiseA = collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true,
    _beforePublishHook: async () => {
      enteredPublishA();
      await gateA;
    }
  });
  await aAtBarrier;

  fs.appendFileSync(trPath, `${k2Line}\n`, 'utf8');
  const outB = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true
  });
  assert.equal(outB.summary.grandTotalTokens, 173);

  releaseA();
  await promiseA;

  collector.expireTokenHistoryTtlForTest();
  const afterA = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false
  });
  assert.equal(afterA.summary.grandTotalTokens, 173);

  collector.resetTokenHistoryMemoryCacheForTest();
  const fromSnap = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false
  });
  assert.equal(fromSnap.summary.grandTotalTokens, 173);

  const subRes1 = await collector.runHistorySubprocessTask({
    options: { agDir, agCliDir, stateDir, includeWsl: false, force: true },
    livePlanStatus: null,
    prevAccountEmail: null,
    prevArchiveSig: null
  }, 'collectTokenHistory', {
    workerTimeoutMs: 30000
  });
  assert.equal(subRes1._workerHandled, true);
  assert.equal(subRes1.result.out.summary.grandTotalTokens, 173);
  assert.equal(subRes1.result._scanIntegrity.complete, true);

  const subRes2 = await collector.runHistorySubprocessTask({
    options: { agDir, agCliDir, stateDir, includeWsl: false, force: true },
    livePlanStatus: null,
    prevAccountEmail: null,
    prevArchiveSig: null
  }, 'collectTokenHistory', {
    workerTimeoutMs: 30000,
    knownRevision: subRes1.result.out.revision,
    knownAccountKey: subRes1.result.out.accountKey || null
  });
  assert.equal(subRes2._workerHandled, true);
  assert.equal(subRes2._unchangedByRevision, true);
  assert.equal(subRes2.result._scanIntegrity.complete, true);
  assert.ok(typeof subRes2.result._scanIntegrity.consumedSourceSig === 'string');
});

test('W54-1.4: 单次 EBUSY 自动重试恢复，持续 EPERM 保护原归档与快照字节不改写且恢复后可跨 15 秒收敛', async (t) => {
  const root = makeIsolatedTempDir('ag-w54-ebusy-eperm-');
  const agDir = path.join(root, '.gemini', 'antigravity');
  const agCliDir = path.join(root, '.gemini', 'antigravity-cli');
  const stateDir = path.join(root, 'state');
  const cid = '44444444-4444-4444-8444-000000000001';
  const logDir = path.join(agDir, 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(agCliDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const trPath = path.join(logDir, 'transcript.jsonl');

  t.after(() => {
    collector.resetTokenHistoryMemoryCacheForTest();
    collector.transcriptFileCache.clear();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const line1 = buildUsageEventLine({ responseId: 'init_1', stepIndex: 1, inp: 80, outp: 20 });
  fs.writeFileSync(trPath, `${line1}\n`, 'utf8');

  collector.resetTokenHistoryMemoryCacheForTest();
  const baseline = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true
  });
  assert.equal(baseline.summary.grandTotalTokens, 100);

  const archivePathV2 = path.join(agDir, 'token_usage_archive_v2.json');
  const snapPath = path.join(agDir, 'token_history_snapshot_cache_v1.json');
  assert.equal(fs.existsSync(archivePathV2), true);
  assert.equal(fs.existsSync(snapPath), true);
  const archiveBytesBefore = fs.readFileSync(archivePathV2);
  const snapBytesBefore = fs.readFileSync(snapPath);

  const kLine = buildUsageEventLine({ responseId: 'K', stepIndex: 3, inp: 11, outp: 2 });
  fs.appendFileSync(trPath, `${kLine}\n`, 'utf8');

  let ebusyRemaining = 1;
  const makeTransientFs = (code, count) => {
    let rem = count;
    return {
      existsSync: (p) => fs.existsSync(p),
      readdirSync: (p, opts) => fs.readdirSync(p, opts),
      realpathSync: (p) => fs.realpathSync(p),
      statSync: (p) => fs.statSync(p),
      fstatSync: (fd) => fs.fstatSync(fd),
      readSync: (...args) => fs.readSync(...args),
      closeSync: (fd) => fs.closeSync(fd),
      openSync: (p, flags) => {
        if (path.resolve(p) === path.resolve(trPath) && rem > 0) {
          rem -= 1;
          const err = new Error(`injected ${code}`);
          err.code = code;
          throw err;
        }
        return fs.openSync(p, flags);
      },
      promises: fs.promises
    };
  };

  collector.transcriptFileCache.clear();
  const persistentFailFs = makeTransientFs('EPERM', 99);
  const degradedOut = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true,
    _retryDelaysMs: [5, 10],
    _fsImpl: persistentFailFs
  });
  assert.equal(degradedOut.incompleteInput, true);
  assert.equal(degradedOut.retryable, true);
  assert.equal(degradedOut.partialHistory, false);
  assert.equal(degradedOut.summary.grandTotalTokens, 100);
  assert.equal(Buffer.compare(fs.readFileSync(archivePathV2), archiveBytesBefore), 0);
  assert.equal(Buffer.compare(fs.readFileSync(snapPath), snapBytesBefore), 0);

  let fakeNow = Date.now() + 20000;
  collector.transcriptFileCache.clear();
  const recoveredSingleRetry = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    _now: () => fakeNow,
    _retryDelaysMs: [5, 10],
    _fsImpl: makeTransientFs('EBUSY', ebusyRemaining)
  });
  assert.equal(Boolean(recoveredSingleRetry.incompleteInput), false);
  assert.equal(recoveredSingleRetry.summary.grandTotalTokens, 113);

  collector.resetTokenHistoryMemoryCacheForTest();
  collector.transcriptFileCache.clear();
  fakeNow += 20000;
  const restoredFromDisk = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    _now: () => fakeNow
  });
  assert.equal(restoredFromDisk.summary.grandTotalTokens, 113);
});

test('W54-1.5: WAL 关闭自动 checkpoint 下主库未变而 WAL 变化可触发待补全重扫，探测错不写 done，.pb stat 失败不固化删除', async (t) => {
  const root = makeIsolatedTempDir('ag-w54-wal-backfill-');
  const agDir = path.join(root, '.gemini', 'antigravity');
  const agCliDir = path.join(root, '.gemini', 'antigravity-cli');
  const stateDir = path.join(root, 'state');
  const convDir = path.join(agDir, 'conversations');
  const cid = '55555555-5555-4555-8555-000000000001';
  const logDir = path.join(agDir, 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(agCliDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const dbPath = path.join(convDir, `${cid}.db`);
  const walPath = `${dbPath}-wal`;
  const pbPath = path.join(convDir, `${cid}.pb`);
  const trPath = path.join(logDir, 'transcript.jsonl');

  let writerDb = null;
  t.after(() => {
    if (writerDb) {
      try { writerDb.close(); } catch { }
      writerDb = null;
    }
    collector.resetTokenHistoryMemoryCacheForTest();
    collector.transcriptFileCache.clear();
    fs.rmSync(root, { recursive: true, force: true });
  });

  fs.writeFileSync(pbPath, Buffer.from('PB-SESSION-TEST', 'utf8'));
  fs.writeFileSync(trPath, buildUsageEventLine({
    responseId: 'wal_resp_1',
    stepIndex: 1,
    inp: 50,
    outp: 10,
    model: 'MODEL_PLACEHOLDER_M999'
  }) + '\n', 'utf8');

  writerDb = new DatabaseSync(dbPath);
  writerDb.exec('PRAGMA journal_mode = WAL;');
  writerDb.exec('PRAGMA wal_autocheckpoint = 0;');
  writerDb.exec('CREATE TABLE IF NOT EXISTS gen_metadata (id INTEGER PRIMARY KEY, data BLOB);');
  writerDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');

  const mainStBefore = fs.statSync(dbPath);
  const walSizeBefore = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;

  const sampleRecs = [{
    cascadeId: cid,
    stepIndex: 1,
    tot: 60,
    model: 'MODEL_PLACEHOLDER_M999',
    modelExactId: '',
    ttftSec: null,
    streamingSec: null
  }];

  const sigBefore = collector.computeTranscriptPendingDbSigForTest(sampleRecs, convDir);
  assert.equal(sigBefore.probeError, false);
  assert.ok(sigBefore.sig.startsWith('v2wal|'));

  const errFs = {
    statSync: (p) => {
      if (String(p).endsWith('-wal')) {
        const e = new Error('wal stat denied');
        e.code = 'EPERM';
        throw e;
      }
      return fs.statSync(p);
    }
  };
  const sigErr = collector.computeTranscriptPendingDbSigForTest(sampleRecs, convDir, errFs);
  assert.equal(sigErr.probeError, true);
  assert.equal(sigErr.sig, null);

  collector.resetTokenHistoryMemoryCacheForTest();
  collector.transcriptFileCache.clear();
  const outBeforeWalWrite = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true
  });
  assert.equal(outBeforeWalWrite.sources.desktop.conversationsCount, 2);

  const blob = buildGenMetadataBlobForModel(1, 'Gemini 4 Neon (High)');
  writerDb.prepare('INSERT INTO gen_metadata (data) VALUES (?)').run(blob);

  const mainStAfter = fs.statSync(dbPath);
  const walStAfter = fs.statSync(walPath);
  assert.equal(mainStAfter.size, mainStBefore.size);
  assert.ok(walStAfter.size > walSizeBefore);

  const sigAfter = collector.computeTranscriptPendingDbSigForTest(sampleRecs, convDir);
  assert.equal(sigAfter.probeError, false);
  assert.notEqual(sigAfter.sig, sigBefore.sig);

  const diskBeforeSkip = collector.getIncrementalReadStats().dbBackfillSigSkips || 0;
  collector.expireTokenHistoryTtlForTest();
  const outAfterWalWrite = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false
  });
  assert.ok(outAfterWalWrite.summary.grandTotalTokens >= 60);

  const statsMid = collector.getIncrementalReadStats();
  collector.expireTokenHistoryTtlForTest();
  await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true
  });
  const statsAfterNoChange = collector.getIncrementalReadStats();
  assert.ok((statsAfterNoChange.dbBackfillSigSkips || 0) >= diskBeforeSkip);
  assert.ok((statsAfterNoChange.dbBackfillSigSkips || 0) >= (statsMid.dbBackfillSigSkips || 0));

  const pbFailFs = {
    existsSync: (p) => fs.existsSync(p),
    readdirSync: (p, opts) => fs.readdirSync(p, opts),
    realpathSync: (p) => fs.realpathSync(p),
    fstatSync: (fd) => fs.fstatSync(fd),
    openSync: (p, flags) => fs.openSync(p, flags),
    readSync: (...args) => fs.readSync(...args),
    closeSync: (fd) => fs.closeSync(fd),
    statSync: (p) => {
      if (path.resolve(p) === path.resolve(pbPath)) {
        const err = new Error('pb stat busy');
        err.code = 'EBUSY';
        throw err;
      }
      return fs.statSync(p);
    },
    promises: fs.promises
  };
  const pbFailOut = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true,
    _retryDelaysMs: [2, 4],
    _fsImpl: pbFailFs
  });
  assert.equal(pbFailOut.incompleteInput, true);
  assert.equal(pbFailOut.sources.desktop.conversationsCount, 2);

  collector.expireTokenHistoryTtlForTest();
  const pbRecoveredOut = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true
  });
  assert.equal(Boolean(pbRecoveredOut.incompleteInput), false);
  assert.equal(pbRecoveredOut.sources.desktop.conversationsCount, 2);
});

test('W54-1.6: 全部 6 个白名单 JS 文件词法级普通注释计数为 0', () => {
  for (const rel of W54_WHITE_LIST_FILES) {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs)) continue;
    const comments = scanJsOrdinaryComments(fs.readFileSync(abs, 'utf8'));
    assert.deepEqual(comments, [], `${rel} must contain 0 ordinary JS comments`);
  }
});
