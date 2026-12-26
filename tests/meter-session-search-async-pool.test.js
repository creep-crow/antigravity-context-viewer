'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_OPTIONS,
  runBoundedAsyncPool,
  discoverTranscriptJobs,
  discoverTranscriptJobsAsync,
  locateTranscriptInBrainDirAsync,
  locateTranscriptForCascadeAsync,
  resolveAppDataRootsAsync,
  collectReadOnlyWslAppDataRootsAsync,
  createSessionSearchIndex
} = require('../lib/meter-session-search-index');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(predicate, label = 'condition', timeoutMs = 5000) {
  // An arbitrary number of setImmediate turns can pass before a pending disk read finishes.
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function makeTempWorkspace(t, prefix = 'acv-search-async-pool-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeTranscript(baseDir, cascadeId, lines, options = {}) {
  const nested = options.nested !== false;
  const brainBase = options.directBrainDir ? baseDir : path.join(baseDir, 'brain');
  const filePath = nested
    ? path.join(brainBase, cascadeId, '.system_generated', 'logs', 'transcript.jsonl')
    : path.join(brainBase, cascadeId, 'transcript.jsonl');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = `${lines.map((item) => JSON.stringify(item)).join('\n')}\n`;
  fs.writeFileSync(filePath, payload, 'utf8');
  return filePath;
}

test('indexAll and indexSession missing-path fallback perform zero sync readdirSync/existsSync/statSync calls when fs.promises is available', async (t) => {
  assert.equal(DEFAULT_OPTIONS.indexConcurrency, 8);
  const rootDir = makeTempWorkspace(t, 'acv-search-nosync-');
  const appDataDir = path.join(rootDir, 'appdata');
  const stateDir = path.join(rootDir, 'state');

  const ids = Array.from({ length: 12 }, (_, i) => `sess-nosync-${String(i).padStart(2, '0')}`);
  for (let i = 0; i < ids.length; i += 1) {
    writeTranscript(
      appDataDir,
      ids[i],
      [
        {
          type: 'USER_INPUT',
          createdAt: 1700000000000 + i * 1000,
          userInput: { query: `async discovery query ${i} alphaToken${i}` }
        },
        {
          type: 'PLANNER_RESPONSE',
          createdAt: 1700000000500 + i * 1000,
          plannerResponse: { response: `async discovery answer ${i}` }
        }
      ],
      { nested: i % 2 === 0 }
    );
  }

  const syncCalls = [];
  let strictStat = true;
  const strictFs = Object.assign(Object.create(fs), {
    readdirSync(...args) {
      syncCalls.push(['readdirSync', args[0]]);
      throw new Error(`Unexpected synchronous readdirSync(${args[0]})`);
    },
    existsSync(...args) {
      syncCalls.push(['existsSync', args[0]]);
      throw new Error(`Unexpected synchronous existsSync(${args[0]})`);
    },
    statSync(...args) {
      if (strictStat) {
        syncCalls.push(['statSync', args[0]]);
        throw new Error(`Unexpected synchronous statSync(${args[0]})`);
      }
      return fs.statSync(...args);
    }
  });

  const index = createSessionSearchIndex({
    appDataDir,
    stateDir,
    fs: strictFs,
    fsp: fs.promises
  });

  const summary = await index.indexAll();
  assert.equal(summary.totalJobs, 12);
  assert.equal(summary.full, 12);
  assert.equal(summary.skipped, 0);
  assert.equal(
    syncCalls.length,
    0,
    `Expected zero sync fs calls, saw: ${JSON.stringify(syncCalls)}`
  );

  // Also test indexSession missing-path fallback without transcriptPath
  const singleSummary = await index.indexSession({ cascadeId: ids[0] }, { force: true });
  assert.equal(singleSummary.mode, 'full');
  assert.equal(syncCalls.length, 0, `Expected zero sync fs calls in indexSession fallback`);

  strictStat = false;
  const searchRes = index.searchSessions({ keyword: 'alphaToken7' });
  assert.equal(searchRes.total, 1);
  assert.equal(searchRes.results[0].cascadeId, ids[7]);
});

test('runIndexAll bounds concurrency to indexConcurrency (default 8 and custom 4) and fails if reverted to serial', async (t) => {
  const rootDir = makeTempWorkspace(t, 'acv-search-pool-cap-');
  const appDataDir = path.join(rootDir, 'appdata');
  const stateDir = path.join(rootDir, 'state');

  const totalSessions = 14;
  const ids = Array.from(
    { length: totalSessions },
    (_, i) => `pool-sess-${String(i).padStart(2, '0')}`
  );
  for (let i = 0; i < ids.length; i += 1) {
    writeTranscript(appDataDir, ids[i], [
      {
        type: 'USER_INPUT',
        createdAt: 1700001000000 + i * 1000,
        userInput: { query: `pool session ${i} keywordPool${i}` }
      }
    ]);
  }

  // Test 1: default indexConcurrency === 8
  const defaultGates = new Map();
  let inFlight = 0;
  let maxInFlight = 0;
  let startedCount = 0;
  const instrumentedFspDefault = {
    readdir: fs.promises.readdir.bind(fs.promises),
    access: fs.promises.access.bind(fs.promises),
    open: fs.promises.open.bind(fs.promises),
    async stat(filePath, ...rest) {
      if (String(filePath).endsWith('transcript.jsonl')) {
        startedCount += 1;
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        const gate = createDeferred();
        defaultGates.set(filePath, gate);
        await gate.promise;
        inFlight -= 1;
      }
      return fs.promises.stat(filePath, ...rest);
    }
  };

  const defaultIndex = createSessionSearchIndex({
    appDataDir,
    stateDir,
    fsp: instrumentedFspDefault
  });

  const defaultRun = defaultIndex.indexAll();
  await waitForCondition(() => startedCount === 8, 'default 8 workers started');
  assert.equal(inFlight, 8, 'default worker pool must have 8 sessions in flight concurrently');
  assert.equal(maxInFlight, 8, 'default worker pool must cap concurrency at 8');

  // Release 3 gates and verify exactly 3 more sessions start
  const firstBatch = [...defaultGates.values()].slice(0, 3);
  for (const g of firstBatch) g.resolve();
  await waitForCondition(() => startedCount === 11, 'next 3 sessions dispatched');
  assert.equal(maxInFlight, 8, 'in-flight workers must never exceed 8');

  // Release remaining gates until all complete
  const drainInterval = setInterval(() => {
    for (const g of defaultGates.values()) g.resolve();
  }, 5);
  let defaultSummary;
  try {
    defaultSummary = await defaultRun;
  } finally {
    clearInterval(drainInterval);
  }
  assert.equal(defaultSummary.totalJobs, totalSessions);
  assert.equal(defaultSummary.full, totalSessions);
  assert.equal(maxInFlight, 8);

  // Test 2: custom indexConcurrency === 4
  const customGates = new Map();
  let customInFlight = 0;
  let customMaxInFlight = 0;
  let customStarted = 0;
  const instrumentedFspCustom = {
    readdir: fs.promises.readdir.bind(fs.promises),
    access: fs.promises.access.bind(fs.promises),
    open: fs.promises.open.bind(fs.promises),
    async stat(filePath, ...rest) {
      if (String(filePath).endsWith('transcript.jsonl')) {
        customStarted += 1;
        customInFlight += 1;
        if (customInFlight > customMaxInFlight) customMaxInFlight = customInFlight;
        const gate = createDeferred();
        customGates.set(filePath, gate);
        await gate.promise;
        customInFlight -= 1;
      }
      return fs.promises.stat(filePath, ...rest);
    }
  };

  const customIndex = createSessionSearchIndex({
    appDataDir,
    stateDir: path.join(rootDir, 'state-custom'),
    indexConcurrency: 4,
    fsp: instrumentedFspCustom
  });

  const customRun = customIndex.indexAll();
  await waitForCondition(() => customStarted === 4, 'custom 4 workers started');
  assert.equal(customInFlight, 4);
  assert.equal(customMaxInFlight, 4);

  const customDrain = setInterval(() => {
    for (const g of customGates.values()) g.resolve();
  }, 5);
  let customSummary;
  try {
    customSummary = await customRun;
  } finally {
    clearInterval(customDrain);
  }
  assert.equal(customSummary.totalJobs, totalSessions);
  assert.equal(customSummary.full, totalSessions);
  assert.equal(customMaxInFlight, 4);
});

test('concurrent indexing matches serial execution for cache, summaries, append, pruning, onProgress, and forced coalescing', async (t) => {
  const rootDir = makeTempWorkspace(t, 'acv-search-parity-');
  const appDataDir = path.join(rootDir, 'appdata');

  const ids = Array.from({ length: 16 }, (_, i) => `parity-${String(i).padStart(2, '0')}`);
  const filePaths = new Map();
  for (let i = 0; i < ids.length; i += 1) {
    const fp = writeTranscript(appDataDir, ids[i], [
      {
        type: 'USER_INPUT',
        createdAt: 1700002000000 + i * 2000,
        userInput: { query: `sharedTerm parityItem${i} 检索测试${i}` }
      },
      {
        type: 'PLANNER_RESPONSE',
        createdAt: 1700002001000 + i * 2000,
        plannerResponse: { response: `responseBody${i} commonReply` }
      }
    ]);
    filePaths.set(ids[i], fp);
  }

  const fixedNow = () => 1700099999000;
  const serialIdx = createSessionSearchIndex({
    appDataDir,
    stateDir: path.join(rootDir, 'state-serial'),
    indexConcurrency: 1,
    now: fixedNow
  });
  const poolIdx = createSessionSearchIndex({
    appDataDir,
    stateDir: path.join(rootDir, 'state-pool'),
    indexConcurrency: 8,
    now: fixedNow
  });

  const progressIds = [];
  const serialSummary = await serialIdx.indexAll();
  const poolSummary = await poolIdx.indexAll({
    onProgress: (item) => progressIds.push(item.cascadeId)
  });

  assert.equal(progressIds.length, ids.length);
  assert.deepEqual(
    poolSummary.sessions.map((s) => s.cascadeId),
    serialSummary.sessions.map((s) => s.cascadeId)
  );
  assert.deepEqual(poolSummary, serialSummary);
  assert.deepEqual(
    poolIdx.searchSessions({ keyword: 'sharedTerm', limit: 50 }),
    serialIdx.searchSessions({ keyword: 'sharedTerm', limit: 50 })
  );
  assert.deepEqual(
    poolIdx.searchSessions({ keyword: '检索测试11' }),
    serialIdx.searchSessions({ keyword: '检索测试11' })
  );

  // Incremental append on one session + unchanged reuse on others
  const appendedLine = `${JSON.stringify({
    type: 'USER_INPUT',
    createdAt: 1700005000000,
    userInput: { query: 'appendedTailAnchorToken' }
  })}\n`;
  fs.appendFileSync(filePaths.get(ids[3]), appendedLine, 'utf8');

  const serialAppend = await serialIdx.indexAll();
  const poolAppend = await poolIdx.indexAll();
  assert.equal(poolAppend.append, 1);
  assert.equal(poolAppend.reused, ids.length - 1);
  assert.deepEqual(poolAppend, serialAppend);
  assert.equal(poolIdx.searchSessions({ keyword: 'appendedTailAnchorToken' }).total, 1);

  // Missing-session cache pruning
  fs.rmSync(path.join(appDataDir, 'brain', ids[0]), { recursive: true, force: true });
  const poolAfterPrune = await poolIdx.indexAll();
  assert.equal(poolAfterPrune.totalJobs, ids.length - 1);
  assert.equal(poolIdx.getStats().sessionCount, ids.length - 1);
  assert.equal(poolIdx.searchSessions({ keyword: 'parityItem0' }).total, 0);

  // Forced-reindex coalescing during active non-forced indexAll
  const p1 = poolIdx.indexAll();
  const p2 = poolIdx.indexAll({ force: true });
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.reused, ids.length - 1);
  assert.equal(res2.full, ids.length - 1);
});

test('discoverTranscriptJobsAsync preserves deduplication precedence, WSL async probing, sync-only mock fallback, and sync discoverTranscriptJobs compatibility', async (t) => {
  const rootDir = makeTempWorkspace(t, 'acv-search-precedence-');
  const rootA = path.join(rootDir, 'root-a');
  const rootB = path.join(rootDir, 'root-b');
  const explicitBrain = path.join(rootDir, 'explicit-brain');

  const pathA = writeTranscript(rootA, 'dup-id', [
    { type: 'USER_INPUT', userInput: { query: 'from A' } }
  ]);
  writeTranscript(rootB, 'dup-id', [{ type: 'USER_INPUT', userInput: { query: 'from B' } }]);
  const pathBOnly = writeTranscript(rootB, 'b-only', [
    { type: 'USER_INPUT', userInput: { query: 'only B' } }
  ]);
  const pathExplicitBrain = writeTranscript(
    explicitBrain,
    'brain-only',
    [{ type: 'USER_INPUT', userInput: { query: 'only brain' } }],
    { directBrainDir: true, nested: false }
  );

  // Sync discoverTranscriptJobs remains synchronous and returns a Map
  const syncJobs = discoverTranscriptJobs({
    appDataDirs: [rootA, rootB],
    brainDir: explicitBrain
  });
  assert.equal(syncJobs instanceof Map, true);
  assert.equal(typeof syncJobs.then, 'undefined');

  const asyncJobs = await discoverTranscriptJobsAsync({
    appDataDirs: [rootA, rootB],
    brainDir: explicitBrain
  });
  assert.equal(asyncJobs instanceof Map, true);
  assert.deepEqual([...asyncJobs.keys()], [...syncJobs.keys()]);
  assert.equal(asyncJobs.get('dup-id').transcriptPath, pathA);
  assert.equal(asyncJobs.get('b-only').transcriptPath, pathBOnly);
  assert.equal(asyncJobs.get('brain-only').transcriptPath, pathExplicitBrain);

  // locateTranscriptInBrainDirAsync and locateTranscriptForCascadeAsync
  assert.equal(await locateTranscriptInBrainDirAsync('dup-id', path.join(rootA, 'brain')), pathA);
  assert.equal(
    await locateTranscriptForCascadeAsync('brain-only', [rootA, rootB], fs, [explicitBrain]),
    pathExplicitBrain
  );

  // Async WSL root probing with zero sync fs calls
  const fakeWslUnc = path.join(rootDir, 'fake-wsl-unc');
  const wslAgDir = path.join(fakeWslUnc, 'Ubuntu-24.04', 'home', 'alice', '.gemini', 'antigravity');
  fs.mkdirSync(wslAgDir, { recursive: true });
  let wslSyncCalls = 0;
  const wslStrictFs = Object.assign(Object.create(fs), {
    readdirSync() {
      wslSyncCalls += 1;
      throw new Error('Unexpected readdirSync in WSL async probe');
    },
    existsSync() {
      wslSyncCalls += 1;
      throw new Error('Unexpected existsSync in WSL async probe');
    },
    statSync() {
      wslSyncCalls += 1;
      throw new Error('Unexpected statSync in WSL async probe');
    }
  });
  const wslRoots = await collectReadOnlyWslAppDataRootsAsync({
    platform: 'win32',
    wslUncRoots: [fakeWslUnc],
    forceWslRefresh: true,
    fs: wslStrictFs,
    fsp: fs.promises
  });
  assert.equal(wslSyncCalls, 0);
  assert.equal(wslRoots.length, 1);

  // Custom sync-only mock fs (no .promises, no fsp) falls back cleanly
  const mockTranscript = path.join('/virtual-root', 'brain', 'mock-cid', 'transcript.jsonl');
  const syncOnlyMockFs = {
    readdirSync(dir) {
      if (String(dir).replace(/\\/g, '/') === '/virtual-root/brain') return ['mock-cid'];
      return [];
    },
    existsSync(target) {
      return String(target).replace(/\\/g, '/') === mockTranscript.replace(/\\/g, '/');
    },
    statSync(target) {
      const norm = String(target).replace(/\\/g, '/');
      if (norm === '/virtual-root/brain' || norm === '/virtual-root') {
        return { isDirectory: () => true };
      }
      throw new Error('ENOENT');
    }
  };
  const fallbackRoots = await resolveAppDataRootsAsync({
    appDataDir: '/virtual-root',
    platform: 'linux',
    fs: syncOnlyMockFs
  });
  assert.equal(fallbackRoots.length, 1);
  const fallbackJobs = await discoverTranscriptJobsAsync({
    appDataDir: '/virtual-root',
    platform: 'linux',
    fs: syncOnlyMockFs
  });
  assert.equal(fallbackJobs.size, 1);
  assert.equal(fallbackJobs.has('mock-cid'), true);
});

test('indexAll isolates EACCES transcript read errors, updates lastIndexSummary, runs pruneMissing, and leaves zero post-settlement mutations', async (t) => {
  const rootDir = makeTempWorkspace(t, 'acv-search-eacces-');
  const appDataDir = path.join(rootDir, 'appdata');
  const stateDir = path.join(rootDir, 'state');

  const ids = ['sess-001', 'sess-002', 'sess-003', 'sess-004', 'sess-005'];
  const filePaths = new Map();
  for (let i = 0; i < ids.length; i += 1) {
    filePaths.set(
      ids[i],
      writeTranscript(appDataDir, ids[i], [
        {
          type: 'USER_INPUT',
          createdAt: 1700010000000 + i * 1000,
          userInput: { query: `sharedEaccesToken query for ${ids[i]}` }
        }
      ])
    );
  }
  // Create a session that will be deleted before the failing reindex to verify pruneMissing runs
  const prunedPath = writeTranscript(appDataDir, 'sess-stale', [
    {
      type: 'USER_INPUT',
      createdAt: 1700009000000,
      userInput: { query: 'stalePrunedToken should be pruned' }
    }
  ]);

  let failEacces = false;
  let activeOpens = 0;
  const openEventsAfterSettle = [];
  let settled = false;

  const instrumentedFsp = {
    readdir: fs.promises.readdir.bind(fs.promises),
    access: fs.promises.access.bind(fs.promises),
    stat: fs.promises.stat.bind(fs.promises),
    async open(filePath, ...rest) {
      if (settled) openEventsAfterSettle.push(filePath);
      if (failEacces && String(filePath) === filePaths.get('sess-003')) {
        const err = new Error(`EACCES: permission denied, open '${filePath}'`);
        err.code = 'EACCES';
        throw err;
      }
      activeOpens += 1;
      try {
        // Stagger sibling reads to mimic concurrent pool activity
        await new Promise((resolve) => setImmediate(resolve));
        return await fs.promises.open(filePath, ...rest);
      } finally {
        activeOpens -= 1;
      }
    }
  };

  const index = createSessionSearchIndex({
    appDataDir,
    stateDir,
    indexConcurrency: 2,
    fsp: instrumentedFsp
  });

  // Prime cache with sess-stale and sess-003 present
  const initialSummary = await index.indexAll();
  assert.equal(initialSummary.totalJobs, 6);
  assert.equal(initialSummary.full, 6);
  assert.equal(index.getStats().sessionCount, 6);
  assert.equal(index.searchSessions({ keyword: 'stalePrunedToken' }).total, 1);

  // Remove sess-stale from disk and inject EACCES on sess-003 during forced full reindex
  fs.rmSync(path.dirname(path.dirname(path.dirname(prunedPath))), {
    recursive: true,
    force: true
  });
  failEacces = true;

  const progressItems = [];
  const summary = await index.indexAll({
    force: true,
    onProgress: (item) => progressItems.push(item)
  });
  settled = true;

  assert.equal(activeOpens, 0, 'all file opens must settle before indexAll resolves');
  assert.equal(summary.totalJobs, 5);
  assert.equal(summary.full, 4);
  assert.equal(summary.skipped, 1);
  assert.equal(progressItems.length, 5);

  const skippedSession = summary.sessions.find((s) => s.cascadeId === 'sess-003');
  assert.deepEqual(skippedSession, {
    cascadeId: 'sess-003',
    skipped: true,
    reason: 'transcript_read_error'
  });

  const stats = index.getStats();
  assert.ok(stats.lastIndexSummary, 'lastIndexSummary must be populated');
  assert.deepEqual(stats.lastIndexSummary, summary);
  assert.equal(stats.sessionCount, 4, 'sess-003 must be evicted and sess-stale must be pruned');
  assert.equal(index.getSession('sess-003'), null);
  assert.equal(index.getSession('sess-stale'), null);
  assert.equal(index.searchSessions({ keyword: 'stalePrunedToken' }).total, 0);

  const searchRes = index.searchSessions({ keyword: 'sharedEaccesToken', limit: 10 });
  assert.equal(searchRes.total, 4);
  assert.deepEqual(searchRes.results.map((r) => r.cascadeId).sort(), [
    'sess-001',
    'sess-002',
    'sess-004',
    'sess-005'
  ]);

  // Allow extra event loop ticks and verify no post-settlement mutations occurred
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(openEventsAfterSettle.length, 0);
  assert.equal(index.getStats().sessionCount, 4);
});

test('indexSession and indexAll handle ENOENT between stat and open, mid-stream read errors, and append-to-full fallback errors', async (t) => {
  const rootDir = makeTempWorkspace(t, 'acv-search-read-edges-');
  const appDataDir = path.join(rootDir, 'appdata');
  const stateDir = path.join(rootDir, 'state');

  const pathOk = writeTranscript(appDataDir, 'edge-ok', [
    { type: 'USER_INPUT', createdAt: 1700020001000, userInput: { query: 'edgeToken ok session' } }
  ]);
  const pathEnoent = writeTranscript(appDataDir, 'edge-enoent', [
    { type: 'USER_INPUT', createdAt: 1700020002000, userInput: { query: 'edgeToken enoent' } }
  ]);
  const pathMidRead = writeTranscript(appDataDir, 'edge-midread', [
    { type: 'USER_INPUT', createdAt: 1700020003000, userInput: { query: 'edgeToken midread' } }
  ]);
  const pathAppendFail = writeTranscript(appDataDir, 'edge-appendfail', [
    { type: 'USER_INPUT', createdAt: 1700020004000, userInput: { query: 'edgeToken appendfail' } }
  ]);

  let mode = 'normal';
  let midReadClosed = false;

  const customFsp = {
    readdir: fs.promises.readdir.bind(fs.promises),
    access: fs.promises.access.bind(fs.promises),
    stat: fs.promises.stat.bind(fs.promises),
    async open(filePath, ...rest) {
      const target = String(filePath);
      if (mode === 'inject') {
        if (target === pathEnoent) {
          const err = new Error(`ENOENT: no such file or directory, open '${target}'`);
          err.code = 'ENOENT';
          throw err;
        }
        if (target === pathMidRead) {
          const realHandle = await fs.promises.open(filePath, ...rest);
          return {
            async read() {
              const err = new Error('EIO: i/o error during mid-stream read');
              err.code = 'EIO';
              throw err;
            },
            async close() {
              midReadClosed = true;
              return realHandle.close();
            }
          };
        }
        if (target === pathAppendFail) {
          const err = new Error(`EACCES: permission denied during append/full read '${target}'`);
          err.code = 'EACCES';
          throw err;
        }
      }
      return fs.promises.open(filePath, ...rest);
    }
  };

  const index = createSessionSearchIndex({
    appDataDir,
    stateDir,
    indexConcurrency: 2,
    fsp: customFsp
  });

  // Initial successful index so edge-appendfail is cached with a valid tailAnchor
  const firstRun = await index.indexAll();
  assert.equal(firstRun.totalJobs, 4);
  assert.equal(firstRun.full, 4);
  assert.ok(pathOk);

  // Append a line to edge-appendfail so indexSession takes the incremental append path,
  // then inject open/read failures across edge-enoent, edge-midread, and edge-appendfail
  fs.appendFileSync(
    pathAppendFail,
    `${JSON.stringify({
      type: 'USER_INPUT',
      createdAt: 1700020005000,
      userInput: { query: 'appended line that fails to read' }
    })}\n`,
    'utf8'
  );
  mode = 'inject';

  // Force reindex on edge-enoent and edge-midread via indexSession, and run append->full fallback on edge-appendfail
  const enoentRes = await index.indexSession(
    { cascadeId: 'edge-enoent', transcriptPath: pathEnoent },
    { force: true }
  );
  assert.deepEqual(enoentRes, {
    cascadeId: 'edge-enoent',
    skipped: true,
    reason: 'transcript_read_error'
  });
  assert.equal(index.getSession('edge-enoent'), null);

  const midReadRes = await index.indexSession(
    { cascadeId: 'edge-midread', transcriptPath: pathMidRead },
    { force: true }
  );
  assert.deepEqual(midReadRes, {
    cascadeId: 'edge-midread',
    skipped: true,
    reason: 'transcript_read_error'
  });
  assert.equal(midReadClosed, true, 'file handle must be closed on mid-stream read error');
  assert.equal(index.getSession('edge-midread'), null);

  const appendFailRes = await index.indexSession(
    { cascadeId: 'edge-appendfail', transcriptPath: pathAppendFail },
    { force: false }
  );
  assert.deepEqual(appendFailRes, {
    cascadeId: 'edge-appendfail',
    skipped: true,
    reason: 'transcript_read_error'
  });
  assert.equal(index.getSession('edge-appendfail'), null);

  // Full indexAll with all three failing transcripts still completes cleanly for edge-ok
  const secondRun = await index.indexAll({ force: true });
  assert.equal(secondRun.totalJobs, 4);
  assert.equal(secondRun.full, 1);
  assert.equal(secondRun.skipped, 3);
  assert.equal(index.getStats().sessionCount, 1);
  assert.equal(index.getStats().lastIndexSummary.skipped, 3);
  assert.equal(index.searchSessions({ keyword: 'edgeToken' }).total, 1);
  assert.equal(index.searchSessions({ keyword: 'edgeToken' }).results[0].cascadeId, 'edge-ok');
});

test('runIndexAll catches unexpected per-session errors so pruneMissing and lastIndexSummary still execute', async (t) => {
  const rootDir = makeTempWorkspace(t, 'acv-search-unexpected-err-');
  const appDataDir = path.join(rootDir, 'appdata');
  const stateDir = path.join(rootDir, 'state');

  writeTranscript(appDataDir, 'ok-a', [
    { type: 'USER_INPUT', createdAt: 1700030001000, userInput: { query: 'unexpectedGuard ok-a' } }
  ]);
  writeTranscript(appDataDir, 'boom-b', [
    { type: 'USER_INPUT', createdAt: 1700030002000, userInput: { query: 'unexpectedGuard boom-b' } }
  ]);
  writeTranscript(appDataDir, 'ok-c', [
    { type: 'USER_INPUT', createdAt: 1700030003000, userInput: { query: 'unexpectedGuard ok-c' } }
  ]);

  let nowCalls = 0;
  let throwOnSecondSession = false;
  const index = createSessionSearchIndex({
    appDataDir,
    stateDir,
    indexConcurrency: 1,
    now: () => {
      nowCalls += 1;
      if (throwOnSecondSession && nowCalls === 2) {
        throw new Error('simulated unexpected error inside indexSession');
      }
      return 1700030099000;
    }
  });

  throwOnSecondSession = true;
  const summary = await index.indexAll();
  assert.equal(summary.totalJobs, 3);
  assert.equal(summary.full, 2);
  assert.equal(summary.skipped, 1);
  assert.equal(
    summary.sessions.some((s) => s.skipped && s.reason === 'index_session_error'),
    true
  );
  assert.ok(index.getStats().lastIndexSummary);
  assert.equal(index.getStats().sessionCount, 2);
});

test('runBoundedAsyncPool stops pulling new items and drains in-flight sibling workers before rethrowing first error', async () => {
  const siblingGate = createDeferred();
  const siblingStarted = createDeferred();
  const started = [];
  const mutations = [];
  let rejected = false;
  let caughtErr = null;
  let siblingFinishedBeforeReject = false;

  const items = ['item-0', 'item-1', 'item-2', 'item-3', 'item-4'];
  const poolPromise = runBoundedAsyncPool(
    items,
    2,
    async (item) => {
      started.push(item);
      if (item === 'item-0') {
        await siblingStarted.promise;
        throw new Error('first-worker-failure');
      }
      if (item === 'item-1') {
        siblingStarted.resolve();
        await siblingGate.promise;
        assert.equal(rejected, false, 'pool must not reject while sibling worker is still running');
        mutations.push(`completed:${item}`);
        siblingFinishedBeforeReject = true;
        return item;
      }
      mutations.push(`unexpected:${item}`);
      return item;
    },
    { yieldBetween: true }
  ).catch((err) => {
    rejected = true;
    caughtErr = err;
  });

  await waitForCondition(() => started.length === 2, 'initial 2 workers started');
  // Yield several ticks after worker 0 has thrown; pool must still wait for worker 1
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(rejected, false, 'pool must wait for in-flight sibling worker before rejecting');
  assert.deepEqual(started, ['item-0', 'item-1'], 'no queued items should start after first error');

  siblingGate.resolve();
  await poolPromise;

  assert.equal(rejected, true);
  assert.equal(siblingFinishedBeforeReject, true);
  assert.equal(caughtErr && caughtErr.message, 'first-worker-failure');
  assert.deepEqual(started, ['item-0', 'item-1']);
  assert.deepEqual(mutations, ['completed:item-1']);

  // Verify first error is preserved when multiple in-flight workers reject
  const firstErr = new Error('primary-error');
  const secondErr = new Error('secondary-error');
  const gate2 = createDeferred();
  const workerBStarted = createDeferred();
  const startedMulti = [];
  let multiCaught2 = null;
  const multiRun = runBoundedAsyncPool(['a', 'b', 'c'], 2, async (item) => {
    startedMulti.push(item);
    if (item === 'a') {
      await workerBStarted.promise;
      throw firstErr;
    }
    if (item === 'b') {
      workerBStarted.resolve();
      await gate2.promise;
      throw secondErr;
    }
    return item;
  }).catch((err) => {
    multiCaught2 = err;
  });
  await waitForCondition(() => startedMulti.length === 2, 'a and b started');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(multiCaught2, null, 'must wait for b to settle before rejecting');
  gate2.resolve();
  await multiRun;
  assert.equal(multiCaught2, firstErr, 'must rethrow the first worker error');
  assert.deepEqual(startedMulti, ['a', 'b'], 'must not start item c after error');
});
