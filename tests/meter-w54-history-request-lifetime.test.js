'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT_DIR = path.resolve(__dirname, '..');
const collector = require(path.join(ROOT_DIR, 'lib', 'meter-collector.js'));
const liveHost = require(path.join(ROOT_DIR, 'lib', 'live-host.js'));
const storage = require(path.join(ROOT_DIR, 'lib', 'meter-storage.js'));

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

class FakeHistoryWorker extends EventEmitter {
  constructor() {
    super();
    this.posted = [];
    this.terminateCount = 0;
    this.refCount = 0;
    this.unrefCount = 0;
  }
  postMessage(msg) {
    this.posted.push(msg);
  }
  terminate() {
    this.terminateCount += 1;
    return Promise.resolve(0);
  }
  ref() { this.refCount += 1; }
  unref() { this.unrefCount += 1; }
}

test('W54-2.1: 真实回环覆盖正常 end->close、回包前断开、部分正文断流、慢滴流总期限及 100 轮无残留与 W46 空闲裁剪', async (t) => {
  const sidecarUrl = pathToFileURL(path.join(ROOT_DIR, 'sidecars', 'panel', 'main.mjs')).href;
  const sidecarMod = await import(sidecarUrl);

  let mode = 'partial_cut';
  let serverReqCount = 0;
  const dripTimers = new Set();

  const server = http.createServer((req, res) => {
    serverReqCount += 1;
    req.resume();
    req.once('end', () => {
      if (mode === 'ok') {
        const body = JSON.stringify({ ok: true, seq: serverReqCount });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (mode === 'drop_before_headers') {
        req.socket.destroy();
        return;
      }
      if (mode === 'partial_cut') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 40 });
        res.write('{"ok":');
        setTimeout(() => {
          try { req.socket.destroy(); } catch { }
        }, 12);
        return;
      }
      if (mode === 'slow_drip') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        let ticks = 0;
        const iv = setInterval(() => {
          ticks += 1;
          if (res.destroyed || req.socket.destroyed || ticks > 50) {
            clearInterval(iv);
            dripTimers.delete(iv);
            return;
          }
          try { res.write(' '); } catch { }
        }, 15);
        dripTimers.add(iv);
        res.once('close', () => {
          clearInterval(iv);
          dripTimers.delete(iv);
        });
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    for (const iv of dripTimers) clearInterval(iv);
    dripTimers.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  });

  let clockNow = 100000;
  const sf = sidecarMod.createSingleFlightReadCache({
    defaultWindowMs: 500,
    maxEntries: 64,
    now: () => clockNow
  });

  const callInvoke = (route = '/token-history', opts = {}) => liveHost.invokeLoopbackJsonRequest({
    port,
    secret: 'w54-test-secret',
    cleanRoute: route,
    body: { tag: 'same-key' },
    currentOrigins: [`http://127.0.0.1:${port}`],
    deadlineAt: (opts.nowFn ? opts.nowFn() : Date.now()) + (opts.totalTimeoutMs || 1500),
    idleTimeoutMs: opts.idleTimeoutMs || 1500,
    nowFn: opts.nowFn || Date.now
  });

  mode = 'partial_cut';
  serverReqCount = 0;
  const key = 'read:/token-history:{"tag":"same-key"}';
  const batch4 = await Promise.allSettled([
    sf.run(key, () => callInvoke('/token-history'), { ttlMs: 500, shouldCache: (v) => Boolean(v && v.ok !== false) }),
    sf.run(key, () => callInvoke('/token-history'), { ttlMs: 500, shouldCache: (v) => Boolean(v && v.ok !== false) }),
    sf.run(key, () => callInvoke('/token-history'), { ttlMs: 500, shouldCache: (v) => Boolean(v && v.ok !== false) }),
    sf.run(key, () => callInvoke('/token-history'), { ttlMs: 500, shouldCache: (v) => Boolean(v && v.ok !== false) })
  ]);
  assert.equal(serverReqCount, 1);
  assert.equal(batch4.filter(r => r.status === 'rejected').length, 4);
  for (const r of batch4) {
    assert.equal(r.reason.route, '/token-history');
    assert.ok(typeof r.reason.code === 'string' && r.reason.code.startsWith('EMBEDDED_LOCAL_'));
  }
  assert.equal(sf.getStats().inFlightSize, 0);
  assert.equal(sf.getStats().cacheSize, 0);

  mode = 'ok';
  const fifth = await sf.run(key, () => callInvoke('/token-history'), { ttlMs: 500, shouldCache: (v) => Boolean(v && v.ok !== false) });
  assert.equal(fifth.ok, true);
  assert.equal(serverReqCount, 2);
  assert.equal(sf.getStats().inFlightSize, 0);
  assert.equal(sf.getStats().cacheSize, 1);

  mode = 'drop_before_headers';
  await assert.rejects(() => callInvoke('/token-history'), (err) => {
    assert.equal(err.route, '/token-history');
    assert.ok(err.code.startsWith('EMBEDDED_LOCAL_'));
    return true;
  });

  mode = 'slow_drip';
  await assert.rejects(
    () => callInvoke('/token-history', { totalTimeoutMs: 70, idleTimeoutMs: 5000 }),
    (err) => err.code === 'EMBEDDED_LOCAL_TIMEOUT'
  );

  const warmupHandles = process._getActiveHandles().length;
  mode = 'partial_cut';
  for (let i = 0; i < 100; i += 1) {
    const roundKey = `read:/token-history:{"round":${i}}`;
    await assert.rejects(() => sf.run(roundKey, () => callInvoke('/token-history'), { ttlMs: 500, shouldCache: (v) => Boolean(v && v.ok !== false) }));
    assert.equal(sf.getStats().inFlightSize, 0);
  }
  await new Promise((r) => setTimeout(r, 30));
  const afterHandles = process._getActiveHandles().length;
  assert.ok(afterHandles <= warmupHandles + 4, `handles drifted: warmup=${warmupHandles}, after=${afterHandles}`);

  const root = makeIsolatedTempDir('ag-w54-idle-trim-');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  let rt = null;
  t.after(async () => {
    if (rt) { try { await rt.shutdown({ disposeWindows: false }); } catch { } }
    fs.rmSync(root, { recursive: true, force: true });
  });
  mode = 'partial_cut';
  rt = await sidecarMod.bootNativeSidecarRuntime({
    testMode: true,
    forceStandalone: true,
    standalonePort: 0,
    stateDir,
    readSingleFlightWindowMs: 40,
    embeddedHost: {
      port,
      setWindowCount() {},
      registerOrigin() {},
      getLiveInfo: () => ({ port }),
      cdpBridgeMgr: { syncPages: async () => {}, closeAll() {} },
      stop: async () => {},
      invokeLocal: (route) => callInvoke(route)
    }
  });
  await rt.dispatchPanelApi('/api/invoke', { route: '/token-history', body: { tag: 'cut' } }).catch(() => { });
  assert.equal(rt.getReadCacheStats().inFlightSize, 0);
  const maintRes = rt.runIdleMemoryMaintenance({
    force: false,
    nowMs: Date.now() + 300000
  });
  assert.equal(maintRes.ok, true);
  assert.equal(maintRes.prunedOnly, false);
});

test('W54-2.2: 假时钟推进 72 小时加 12 次挂起唤醒、4 窗同键合并与不同 origin、单等待方取消隔离同伴与并发上限', async (t) => {
  const root = makeIsolatedTempDir('ag-w54-fakeclock-waiters-');
  const agDir = path.join(root, '.gemini', 'antigravity');
  const agCliDir = path.join(root, '.gemini', 'antigravity-cli');
  const stateDir = path.join(root, 'state');
  const cid = '66666666-6666-4666-8666-000000000001';
  const logDir = path.join(agDir, 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(agCliDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const trPath = path.join(logDir, 'transcript.jsonl');
  fs.writeFileSync(trPath, JSON.stringify({
    type: 'MODEL_RESPONSE',
    created_at: '2026-12-25T10:00:00.000Z',
    step_index: 1,
    response_id: 'fc_1',
    chatModel: { model: 'gemini-4-neon', usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 0 } }
  }) + '\n', 'utf8');

  t.after(() => {
    collector.resetTokenHistoryMemoryCacheForTest();
    collector.resetHistoryWorkerForTest();
    collector.transcriptFileCache.clear();
    fs.rmSync(root, { recursive: true, force: true });
  });

  let fakeNow = Date.UTC(2026, 11, 25, 0, 0, 0);
  const nowFn = () => fakeNow;
  const totalJumpMs = 72 * 3600 * 1000;
  const jumpPerWake = totalJumpMs / 12;

  for (let wake = 1; wake <= 12; wake += 1) {
    collector.resetTokenHistoryMemoryCacheForTest();
    let releaseRead;
    const readGate = new Promise((r) => { releaseRead = r; });
    const reqP = collector.collectTokenHistoryAsync({
      agDir,
      agCliDir,
      stateDir,
      useWorker: false,
      force: true,
      budgetMs: 5000,
      _now: nowFn,
      _afterReadHook: async () => {
        await readGate;
      }
    });
    await new Promise((r) => setImmediate(r));
    fakeNow += jumpPerWake;
    releaseRead();
    await assert.rejects(() => reqP, (err) => err.code === 'HISTORY_TIMEOUT');
  }
  assert.equal(fakeNow - Date.UTC(2026, 11, 25, 0, 0, 0), totalJumpMs);

  collector.resetTokenHistoryMemoryCacheForTest();
  const cleanRes = await collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    useWorker: false,
    force: true,
    budgetMs: 5000,
    _now: nowFn
  });
  assert.equal(cleanRes.summary.grandTotalTokens, 50);

  collector.resetTokenHistoryMemoryCacheForTest();
  const fakeWorkers = [];
  const createFake = () => {
    const fw = new FakeHistoryWorker();
    fakeWorkers.push(fw);
    return fw;
  };
  const abort1 = new AbortController();
  const baseWorkerOpts = {
    agDir,
    agCliDir,
    stateDir,
    useSubprocess: false,
    _createWorker: createFake,
    origin: 'http://127.0.0.1:41001',
    budgetMs: 10000
  };
  const p1 = collector.collectTokenHistoryAsync({ ...baseWorkerOpts, signal: abort1.signal });
  const p2 = collector.collectTokenHistoryAsync({ ...baseWorkerOpts });
  const p3 = collector.collectTokenHistoryAsync({ ...baseWorkerOpts });
  const p4 = collector.collectTokenHistoryAsync({ ...baseWorkerOpts });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fakeWorkers.length, 1);
  assert.equal(fakeWorkers[0].posted.length, 1);
  assert.equal(collector.getHistorySchedulerStatsForTest().waiterCoalesced, 3);

  abort1.abort();
  await assert.rejects(() => p1, (err) => err.code === 'HISTORY_ABORTED');

  const msgId = fakeWorkers[0].posted[0].id;
  fakeWorkers[0].emit('message', {
    id: msgId,
    ok: true,
    result: {
      out: { ...cleanRes, revision: 'rev-shared-ok' },
      archiveSig: 'sig-shared',
      accountKey: null,
      stale: false,
      _scanIntegrity: { complete: true }
    }
  });
  const [r2, r3, r4] = await Promise.all([p2, p3, p4]);
  assert.equal(r2.revision, 'rev-shared-ok');
  assert.equal(r3.revision, 'rev-shared-ok');
  assert.equal(r4.revision, 'rev-shared-ok');

  collector.resetTokenHistoryMemoryCacheForTest();
  collector.resetHistoryWorkerForTest();
  const originWorkers = [];
  const createOriginWorker = () => {
    const fw = new FakeHistoryWorker();
    originWorkers.push(fw);
    return fw;
  };
  const oA = new AbortController();
  const oB = new AbortController();
  const pOriginA = collector.collectTokenHistoryAsync({
    agDir, agCliDir, stateDir, useSubprocess: false, _createWorker: createOriginWorker,
    origin: 'http://127.0.0.1:42001', signal: oA.signal, _maxActiveHistoryScans: 2
  });
  const pOriginB = collector.collectTokenHistoryAsync({
    agDir, agCliDir, stateDir, useSubprocess: false, _createWorker: createOriginWorker,
    origin: 'http://127.0.0.1:42002', signal: oB.signal, _maxActiveHistoryScans: 2
  });
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(() => collector.collectTokenHistoryAsync({
    agDir, agCliDir, stateDir, useSubprocess: false, _createWorker: createOriginWorker,
    origin: 'http://127.0.0.1:42003', _maxActiveHistoryScans: 2
  }), (err) => err.code === 'HISTORY_BUSY');
  oA.abort();
  oB.abort();
  await Promise.allSettled([pOriginA, pOriginB]);

  let capturedBudget = null;
  let capturedSignal = null;
  let signalAbortedEvent = false;
  let handlerEntered;
  const enteredPromise = new Promise((r) => { handlerEntered = r; });
  const testSecret = 'w54-route-secret';
  const testOrigin = 'http://127.0.0.1:43001';
  const reqHandler = liveHost.createLiveRequestHandler({
    api: { origin: testOrigin, origins: [testOrigin] },
    secret: testSecret,
    _historyRequestBudgetMs: 1234,
    _getTokenHistoryResponse: async (args) => {
      capturedBudget = args._internalBudgetMs;
      capturedSignal = args._internalSignal;
      capturedSignal.addEventListener('abort', () => { signalAbortedEvent = true; });
      handlerEntered();
      await new Promise((r) => setTimeout(r, 300));
      return { ok: true, data: {} };
    }
  });
  const srv = http.createServer(reqHandler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const srvPort = srv.address().port;
  t.after(async () => {
    try { reqHandler.dispose?.(); } catch { }
    await new Promise((r) => {
      srv.close(() => r());
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    });
  });

  const payload = JSON.stringify({ budgetMs: 999999, timeoutMs: 999999, origin: testOrigin });
  const clientReq = http.request({
    hostname: '127.0.0.1',
    port: srvPort,
    path: '/token-history',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'Origin': testOrigin,
      'X-AG-Context-Token': testSecret
    }
  });
  clientReq.on('error', () => { });
  clientReq.end(payload);
  await enteredPromise;
  assert.equal(capturedBudget, 1234);
  assert.equal(capturedSignal.aborted, false);
  clientReq.destroy();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(capturedSignal.aborted, true);
  assert.equal(signalAbortedEvent, true);
});

test('W54-2.3: Worker 30/800/800/800 隔离不连带清退、Worker 死亡分类、写命令不重放与子进程 kill 后迟退出清理', async (t) => {
  const root = makeIsolatedTempDir('ag-w54-worker-isolation-');
  const agDir = path.join(root, '.gemini', 'antigravity');
  const agCliDir = path.join(root, '.gemini', 'antigravity-cli');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(agDir, { recursive: true });
  fs.mkdirSync(agCliDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  t.after(() => {
    collector.resetTokenHistoryMemoryCacheForTest();
    collector.resetHistoryWorkerForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });

  collector.resetHistoryWorkerForTest();
  const fakeW = new FakeHistoryWorker();
  const createW = () => fakeW;

  const pShort = collector.runHistoryWorkerTask({ tag: 'hist' }, 'collectTokenHistory', { workerTimeoutMs: 30, _createWorker: createW });
  const pPeer1 = collector.runHistoryWorkerTask({ tag: 'tl' }, 'collectSessionTimeline', { workerTimeoutMs: 800, _createWorker: createW });
  const pPeer2 = collector.runHistoryWorkerTask({ tag: 'rec' }, 'recordModelCalls', { workerTimeoutMs: 800, _createWorker: createW });
  const pPeer3 = collector.runHistoryWorkerTask({ action: 'query' }, 'quotaLedger', { workerTimeoutMs: 800, _createWorker: createW });

  assert.equal(fakeW.posted.length, 4);
  const shortRes = await pShort;
  assert.equal(shortRes._workerHandled, false);
  assert.equal(shortRes.timedOut, true);
  assert.equal(shortRes.interruptKind, 'task_timeout');
  assert.equal(fakeW.terminateCount, 0);

  fakeW.emit('message', { id: fakeW.posted[1].id, ok: true, result: { ok: true, kind: 'timeline' } });
  fakeW.emit('message', { id: fakeW.posted[2].id, ok: true, result: { ok: true, changed: true } });
  fakeW.emit('message', { id: fakeW.posted[3].id, ok: true, result: { ok: true, kind: 'ledger' } });
  fakeW.emit('message', { id: fakeW.posted[0].id, ok: true, result: { late: true } });

  const [rPeer1, rPeer2, rPeer3] = await Promise.all([pPeer1, pPeer2, pPeer3]);
  assert.equal(rPeer1._workerHandled, true);
  assert.equal(rPeer1.result.kind, 'timeline');
  assert.equal(rPeer2._workerHandled, true);
  assert.equal(rPeer2.result.changed, true);
  assert.equal(rPeer3._workerHandled, true);
  assert.equal(rPeer3.result.kind, 'ledger');
  assert.ok(collector.getHistoryWorkerStatsForTest().lateResponsesIgnored >= 1);

  collector.resetHistoryWorkerForTest();
  const crashW = new FakeHistoryWorker();
  const createCrashW = () => crashW;
  const ledgerPath = path.join(agDir, 'pricing_ledger_v1.json');
  const sampleCall = {
    callId: 'w54_no_replay_call_1',
    responseId: 'w54_no_replay_call_1',
    cascadeId: '77777777-7777-4777-8777-000000000001',
    stepIndex: 1,
    source: 'desktop',
    model: 'gemini-4-neon',
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    status: 'final',
    date: '2026-12-25',
    timestamp: Date.UTC(2026, 11, 25, 10, 0, 0)
  };
  const writeBeforeCrashP = collector.recordModelCallsAsync([sampleCall], {
    agDir,
    stateDir,
    _createWorker: createCrashW,
    workerTimeoutMs: 500
  });
  const readBeforeCrashP = collector.runHistoryWorkerTask({ tag: 'r' }, 'collectTokenHistory', {
    _createWorker: createCrashW,
    workerTimeoutMs: 500
  });
  await new Promise((r) => setTimeout(r, 15));
  crashW.emit('exit', 1);

  const [writeCrashRes, readCrashRes] = await Promise.all([writeBeforeCrashP, readBeforeCrashP]);
  assert.equal(writeCrashRes.ok, false);
  assert.equal(writeCrashRes.outcomeUnknown, true);
  assert.equal(writeCrashRes.code, 'WRITE_OUTCOME_UNKNOWN');
  assert.equal(readCrashRes._workerHandled, false);
  assert.equal(readCrashRes.workerDied, true);
  assert.equal(readCrashRes.interruptKind, 'worker_crash');
  assert.equal(fs.existsSync(storage.getPricingLedgerSqlitePath(ledgerPath)), false);
  assert.ok(collector.getHistoryWorkerStatsForTest().writeFallbackBlocked >= 1);

  const committedThenDieW = new FakeHistoryWorker();
  const committedWriteP = collector.recordModelCallsAsync([sampleCall], {
    agDir,
    stateDir,
    _createWorker: () => committedThenDieW,
    workerTimeoutMs: 500
  });
  await new Promise((r) => setTimeout(r, 15));
  storage.upsertSqliteLedgerCallsSync(ledgerPath, {
    upserts: [{ key: sampleCall.callId, value: sampleCall }],
    deletes: [],
    version: '1.0.0',
    updatedAt: '2026-12-25T10:00:00.000Z'
  });
  committedThenDieW.emit('exit', 2);
  const committedCrashRes = await committedWriteP;
  assert.equal(committedCrashRes.ok, false);
  assert.equal(committedCrashRes.outcomeUnknown, true);
  const allAfter = storage.readSqliteLedgerAllSync(ledgerPath);
  assert.equal(Object.keys(allAfter.calls).length, 1);
  assert.equal(allAfter.calls[sampleCall.callId].totalTokens, 120);

  collector.resetHistoryWorkerForTest();
  collector.savePluginSettings({
    scheduledQuotaSnapshotEnabled: true,
    quotaSnapshotGranularity: '6h'
  }, { agDir, stateDir });
  const claimCrashW = new FakeHistoryWorker();
  const claimResP = collector.refreshQuotaLedgerBoundary(
    { dayYmd: '2026-12-25', slotIdx: 0 },
    {
      agDir,
      stateDir,
      _createWorker: () => claimCrashW,
      workerTimeoutMs: 40,
      resolveActive: async () => ({ origin: 'http://127.0.0.1:43009', accountScopeKey: 'acct_1111222233334444' }),
      fetchQuota: async () => { throw new Error('must_not_fetch_when_claim_unknown'); }
    }
  );
  await new Promise((r) => setTimeout(r, 15));
  claimCrashW.emit('exit', 1);
  const claimOut = await claimResP;
  assert.equal(claimOut.skipped, 'ledger_write_outcome_unknown');

  const subTmpDir = makeIsolatedTempDir('ag-w54-subproc-tmp-');
  t.after(() => fs.rmSync(subTmpDir, { recursive: true, force: true }));
  let killedCount = 0;
  let delayedExitDone;
  const delayedExitPromise = new Promise((r) => { delayedExitDone = r; });
  const fakeSpawn = (_exec, _args, spawnOpts) => {
    const child = new EventEmitter();
    child.kill = () => {
      killedCount += 1;
      setTimeout(() => {
        try {
          fs.writeFileSync(spawnOpts.env.AG_HIST_RES_FILE, '{"late":true}', 'utf8');
          fs.writeFileSync(spawnOpts.env.AG_HIST_META_FILE, '{"ok":true}', 'utf8');
        } catch { }
        child.emit('exit', null, 'SIGTERM');
        child.emit('close', null, 'SIGTERM');
        delayedExitDone();
      }, 35);
    };
    return child;
  };
  const subRes = await collector.runHistorySubprocessTask(
    { options: { agDir } },
    'collectTokenHistory',
    { workerTimeoutMs: 25, _spawn: fakeSpawn, _subprocTmpDir: subTmpDir }
  );
  assert.equal(subRes._workerHandled, false);
  assert.equal(subRes.timedOut, true);
  assert.equal(killedCount, 1);
  await delayedExitPromise;
  assert.deepEqual(fs.readdirSync(subTmpDir), []);

  collector.resetTokenHistoryMemoryCacheForTest();
  let cascadedWorkerCount = 0;
  await assert.rejects(() => collector.collectTokenHistoryAsync({
    agDir,
    agCliDir,
    stateDir,
    force: true,
    budgetMs: 500,
    workerTimeoutMs: 25,
    _spawn: fakeSpawn,
    _subprocTmpDir: subTmpDir,
    _createWorker: () => {
      cascadedWorkerCount += 1;
      return new FakeHistoryWorker();
    }
  }), (err) => err.code === 'HISTORY_TIMEOUT');
  assert.equal(cascadedWorkerCount, 0);
  assert.ok(collector.getHistorySchedulerStatsForTest().fallbackMainThreadBlocked >= 1);
});

test('W54-2.4: 全部 6 个白名单 JS 文件词法级普通注释计数为 0', () => {
  for (const rel of W54_WHITE_LIST_FILES) {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs)) continue;
    const comments = scanJsOrdinaryComments(fs.readFileSync(abs, 'utf8'));
    assert.deepEqual(comments, [], `${rel} must contain 0 ordinary JS comments`);
  }
});
