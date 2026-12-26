'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const {
  createCloudCodeContextProxy,
  DEFAULT_UPSTREAM_CLOUDCODE_URL
} = require(path.join(ROOT, 'lib', 'cloudcode-proxy'));
const { generate, events } = require(path.join(ROOT, 'lib', 'custom-generation'));
const { createAccountsManager } = require(path.join(ROOT, 'lib', 'meter-accounts'));
const quotaLedger = require(path.join(ROOT, 'lib', 'meter-quota-ledger'));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sendProxyPost(port, reqPath, body = '{}') {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload))
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function createFakeCloudCodeUpstream({ onStreamGenerate = null } = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url.includes('streamGenerateContent') && typeof onStreamGenerate === 'function') {
      onStreamGenerate(req, res);
      return;
    }
    if (req.url.includes('fetchAvailableModels')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: {
          'gemini-neon': {
            displayName: 'Gemini Neon',
            maxTokens: 1000000,
            maxOutputTokens: 64000,
            modelExperiments: {
              experiments: {
                CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                  stringValue: JSON.stringify({ max_token_limit: '512000' })
                }
              }
            }
          }
        }
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  return server;
}

function makeMockSseRes({ pauseOnFinal = false } = {}) {
  const emitter = new EventEmitter();
  const chunks = [];
  const headCalls = [];
  let writeCount = 0;
  let endCount = 0;
  let destroyCount = 0;
  const res = {
    headersSent: false,
    writableEnded: false,
    writableFinished: false,
    writableNeedDrain: false,
    destroyed: false,
    writeHead(status, headers) {
      this.headersSent = true;
      headCalls.push({ status, headers });
    },
    write(chunk) {
      writeCount += 1;
      const text = String(chunk);
      chunks.push(text);
      if (pauseOnFinal && text.includes('"finishReason"')) {
        this.writableNeedDrain = true;
        return false;
      }
      return true;
    },
    end(chunk) {
      endCount += 1;
      if (chunk) chunks.push(String(chunk));
      this.writableEnded = true;
      this.writableFinished = true;
    },
    destroy() {
      destroyCount += 1;
      this.destroyed = true;
      emitter.emit('close');
    },
    once(ev, fn) {
      emitter.once(ev, fn);
    },
    on(ev, fn) {
      emitter.on(ev, fn);
    },
    removeListener(ev, fn) {
      emitter.removeListener(ev, fn);
    },
    emit(ev, ...args) {
      return emitter.emit(ev, ...args);
    }
  };
  return {
    res,
    chunks,
    headCalls,
    getStats: () => ({ writeCount, endCount, destroyCount })
  };
}

function parseSseDataFrames(raw) {
  return raw
    .split(/\r?\n\r?\n/)
    .filter((block) => block.startsWith('data: '))
    .map((block) => JSON.parse(block.slice(6)));
}

function collectPartsFromFrames(frames) {
  const thoughts = [];
  const texts = [];
  const functionCalls = [];
  for (const frame of frames) {
    for (const p of frame.response?.candidates?.[0]?.content?.parts || []) {
      if (p.thought) thoughts.push(p.text || '');
      else if (typeof p.text === 'string') texts.push(p.text);
      if (p.functionCall) functionCalls.push(p.functionCall);
    }
  }
  return { thoughts, texts, functionCalls };
}

function makeMemoryCredStore(initialEmail = 'a@example.com') {
  let state = {
    email: initialEmail,
    accessToken: `tok-${initialEmail}`,
    refreshToken: `ref-${initialEmail}`
  };
  let readCalls = 0;
  return {
    getReadCalls: () => readCalls,
    getPaths: () => ({}),
    captureSnapshot: () => ({ ...state }),
    applyCredential: (next) => {
      state = { ...next };
      return { ok: true, stage: 'done' };
    },
    restoreSnapshot: (snap) => {
      state = { ...snap };
      return { ok: true };
    },
    readActiveCredential: () => {
      readCalls += 1;
      return { ...state };
    }
  };
}

function loadContextSettingsSortApi() {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'context-settings-ui.js'), 'utf8');
  const marker = '  return exportedApi;\n})();';
  const idx = src.lastIndexOf(marker);
  assert.ok(idx > 0);
  const instrumented = src.slice(0, idx)
    + '  exportedApi.__w54SortApi = { sortAccountsByMode, computeGeminiFastestResetSortMeta };\n'
    + src.slice(idx);
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require,
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    RegExp,
    JSON,
    Intl,
    URL,
    Promise,
    setTimeout,
    clearTimeout,
    globalThis: {}
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(instrumented, sandbox, { filename: 'context-settings-ui.w54.vm.js' });
  const api = mod.exports?.AGContextSettingsUI?.__w54SortApi;
  assert.ok(api && typeof api.sortAccountsByMode === 'function' && typeof api.computeGeminiFastestResetSortMeta === 'function');
  return api;
}

function buildMainAndCarbonQuotaSnapshot({
  fetchedAtMs,
  rem5h = 0.6,
  reset5hIso,
  rem7d,
  reset7dIso,
  carbonResetIso = null,
  carbonRem = 0.9
}) {
  const pools = [
    {
      poolKey: 'shared_gemini_main',
      title: 'Gemini',
      sourceType: 'quota_summary_and_configs',
      remainingFraction: rem7d,
      resetTimeIso: reset7dIso,
      buckets: [
        {
          bucketId: '5h',
          windowKey: '5h',
          windowShort: '5h',
          fractionSource: 'fraction',
          remainingFraction: rem5h,
          resetTimeIso: reset5hIso
        },
        {
          bucketId: '7d',
          windowKey: 'weekly',
          windowShort: '7d',
          fractionSource: 'fraction',
          remainingFraction: rem7d,
          resetTimeIso: reset7dIso
        }
      ]
    }
  ];
  if (carbonResetIso) {
    pools.push({
      poolKey: 'shared_gemini_carbon',
      title: 'Gemini 4 Carbon',
      sourceType: 'quota_summary_and_configs',
      remainingFraction: carbonRem,
      resetTimeIso: carbonResetIso,
      buckets: [
        {
          bucketId: '7d',
          windowKey: 'weekly',
          windowShort: '7d',
          fractionSource: 'fraction',
          remainingFraction: carbonRem,
          resetTimeIso: carbonResetIso
        }
      ]
    });
  }
  return { fetchedAtMs, pools };
}

function scanOrdinaryCommentsLexical(src) {
  const SLASH = 47;
  const STAR = 42;
  const BACKSLASH = 92;
  const NEWLINE = 10;
  const SQUOTE = 39;
  const DQUOTE = 34;
  const BACKTICK = 96;
  const DOLLAR = 36;
  const LBRACE = 123;
  const RBRACE = 125;

  const htmlOpen = String.fromCharCode(60, 33, 45, 45);
  const htmlClose = String.fromCharCode(45, 45, 62);
  const blockOpen = String.fromCharCode(47, 42);
  const blockClose = String.fromCharCode(42, 47);

  const isDirectiveText = (txt) => (
    /@(?:ag-ide-exclude-(?:start|end)|INSERT_[A-Z0-9_]+)/.test(txt)
    || /BEGIN FSP_PROTO|END FSP_PROTO|MIT License|Permission is hereby granted/i.test(txt)
  );

  const hits = [];
  let i = 0;
  let line = 1;
  const len = src.length;
  let prevTokenType = 'start';
  let prevWord = '';
  const templateBraceStack = [];
  const regexPrefixWords = new Set([
    'return', 'throw', 'case', 'delete', 'void', 'typeof',
    'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do'
  ]);
  const canStartRegex = () => (
    prevTokenType === 'start'
    || prevTokenType === 'punct'
    || (prevTokenType === 'word' && regexPrefixWords.has(prevWord))
  );

  const scanTemplateChunk = (chunk, startLine) => {
    let pos = 0;
    while (pos < chunk.length) {
      const hIdx = chunk.indexOf(htmlOpen, pos);
      if (hIdx === -1) break;
      const hEnd = chunk.indexOf(htmlClose, hIdx + 4);
      const raw = hEnd >= 0 ? chunk.slice(hIdx, hEnd + 3) : chunk.slice(hIdx, hIdx + 48);
      if (!isDirectiveText(raw)) {
        const nlCount = (chunk.slice(0, hIdx).match(/\n/g) || []).length;
        hits.push({ line: startLine + nlCount, kind: 'template_html', text: raw.slice(0, 80) });
      }
      pos = hEnd >= 0 ? hEnd + 3 : chunk.length;
    }
    pos = 0;
    while (pos < chunk.length) {
      const cIdx = chunk.indexOf(blockOpen, pos);
      if (cIdx === -1) break;
      const cEnd = chunk.indexOf(blockClose, cIdx + 2);
      const raw = cEnd >= 0 ? chunk.slice(cIdx, cEnd + 2) : chunk.slice(cIdx, cIdx + 48);
      if (!isDirectiveText(raw)) {
        const nlCount = (chunk.slice(0, cIdx).match(/\n/g) || []).length;
        hits.push({ line: startLine + nlCount, kind: 'template_block', text: raw.slice(0, 80) });
      }
      pos = cEnd >= 0 ? cEnd + 2 : chunk.length;
    }
  };

  const readTemplateSegment = () => {
    const chunkStart = i;
    const chunkStartLine = line;
    while (i < len) {
      const code = src.charCodeAt(i);
      if (code === BACKSLASH) {
        if (i + 1 < len && src.charCodeAt(i + 1) === NEWLINE) line += 1;
        i += 2;
        continue;
      }
      if (code === NEWLINE) {
        line += 1;
        i += 1;
        continue;
      }
      if (code === BACKTICK) {
        scanTemplateChunk(src.slice(chunkStart, i), chunkStartLine);
        i += 1;
        prevTokenType = 'value';
        prevWord = '';
        return;
      }
      if (code === DOLLAR && i + 1 < len && src.charCodeAt(i + 1) === LBRACE) {
        scanTemplateChunk(src.slice(chunkStart, i), chunkStartLine);
        i += 2;
        templateBraceStack.push(0);
        prevTokenType = 'punct';
        prevWord = '';
        return;
      }
      i += 1;
    }
  };

  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === NEWLINE) { line += 1; i += 1; continue; }
    if (c === 32 || c === 9 || c === 13) { i += 1; continue; }
    if (c === SQUOTE || c === DQUOTE) {
      const q = c;
      i += 1;
      while (i < len) {
        const sc = src.charCodeAt(i);
        if (sc === BACKSLASH) {
          if (i + 1 < len && src.charCodeAt(i + 1) === NEWLINE) line += 1;
          i += 2;
          continue;
        }
        if (sc === NEWLINE) line += 1;
        i += 1;
        if (sc === q) break;
      }
      prevTokenType = 'value';
      prevWord = '';
      continue;
    }
    if (c === BACKTICK) {
      i += 1;
      readTemplateSegment();
      continue;
    }
    if (c === LBRACE) {
      if (templateBraceStack.length > 0) templateBraceStack[templateBraceStack.length - 1] += 1;
      i += 1;
      prevTokenType = 'punct';
      prevWord = '';
      continue;
    }
    if (c === RBRACE) {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        i += 1;
        readTemplateSegment();
        continue;
      }
      if (templateBraceStack.length > 0) templateBraceStack[templateBraceStack.length - 1] -= 1;
      i += 1;
      prevTokenType = 'close';
      prevWord = '';
      continue;
    }
    if (c === SLASH && i + 1 < len) {
      const next = src.charCodeAt(i + 1);
      if (next === SLASH) {
        const nl = src.indexOf('\n', i + 2);
        const raw = nl >= 0 ? src.slice(i, nl) : src.slice(i);
        if (!isDirectiveText(raw)) hits.push({ line, kind: 'line', text: raw.slice(0, 80) });
        i = nl >= 0 ? nl : len;
        continue;
      }
      if (next === STAR) {
        const startLine = line;
        const end = src.indexOf(blockClose, i + 2);
        const raw = end >= 0 ? src.slice(i, end + 2) : src.slice(i);
        if (!isDirectiveText(raw)) hits.push({ line: startLine, kind: 'block', text: raw.slice(0, 80) });
        for (const ch of raw) if (ch === '\n') line += 1;
        i = end >= 0 ? end + 2 : len;
        continue;
      }
      if (canStartRegex()) {
        i += 1;
        let inClass = false;
        while (i < len) {
          const rc = src.charCodeAt(i);
          if (rc === BACKSLASH) { i += 2; continue; }
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === SLASH && !inClass) {
            i += 1;
            while (i < len && /[a-z]/i.test(src[i])) i += 1;
            break;
          }
          if (rc === NEWLINE) { line += 1; break; }
          i += 1;
        }
        prevTokenType = 'value';
        prevWord = '';
        continue;
      }
    }
    if (/[A-Za-z0-9_$]/.test(src[i])) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      prevWord = src.slice(start, i);
      prevTokenType = 'word';
      continue;
    }
    const ch = src[i];
    i += 1;
    prevTokenType = (ch === ')' || ch === ']') ? 'close' : 'punct';
    prevWord = '';
  }
  return hits;
}

test('W54-A1: 首次宿主探测阻塞期间 stop 恢复完成后放行 null 或外部端点，旧巡检立即失效且零重启/零本地RPC/零写让行标志', async () => {
  const releaseValues = [
    { label: 'null', value: null },
    {
      label: 'externalManaged',
      value: { externalManaged: true, endpoint: 'http://127.0.0.1:59901', port: 59901, pid: 4321 }
    }
  ];

  for (const variant of releaseValues) {
    const rpcCalls = [];
    let stopRestoreGate = null;
    let stopRestoreEntered = null;
    const mockApi = {
      origin: 'http://127.0.0.1:63901',
      async rpc(method, payload) {
        rpcCalls.push({ method, payload });
        if (method === 'SetCloudCodeURL' && payload?.url === DEFAULT_UPSTREAM_CLOUDCODE_URL && stopRestoreGate) {
          stopRestoreEntered.resolve();
          await stopRestoreGate.promise;
        }
        return { ok: true };
      }
    };

    const proxy = createCloudCodeContextProxy({
      proxyOptions: { _env: {} },
      customModels: {
        enabled: true,
        providers: [{
          id: 'example',
          baseUrl: 'https://example.org/v1',
          protocol: 'responses',
          apiKey: 'demo-key',
          models: [{ slot: 1610, id: 'demo-model' }]
        }]
      }
    });

    try {
      const started = await proxy.applyConfig({
        enabled: false,
        syncLs: true,
        skipProbe: true,
        rpcOptions: { api: mockApi, yieldToHostFixedProxy: false }
      });
      assert.equal(started.ok, true);
      assert.equal(started.proxyActive, true);
      assert.equal(started.running, true);
      rpcCalls.length = 0;

      const probeEntered = createDeferred();
      const probeGate = createDeferred();
      let probeCalls = 0;
      const detectFn = async () => {
        probeCalls += 1;
        if (probeCalls === 1) probeEntered.resolve();
        return await probeGate.promise;
      };

      const staleEnsurePromise = proxy.ensureLanguageServerBound({
        api: mockApi,
        yieldToHostFixedProxy: true,
        minIntervalMs: 0,
        detectExternalHostCloudCodeEndpointFn: detectFn
      });
      await probeEntered.promise;

      stopRestoreEntered = createDeferred();
      stopRestoreGate = createDeferred();
      const stopPromise = proxy.stop({ rpcOptions: { api: mockApi } });
      await stopRestoreEntered.promise;

      const duringStopRes = await proxy.ensureLanguageServerBound({
        api: mockApi,
        yieldToHostFixedProxy: false,
        minIntervalMs: 0
      });
      assert.deepEqual(duringStopRes, { ok: false, reason: 'stopped_during_rebind' });

      stopRestoreGate.resolve();
      const stopRes = await stopPromise;
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.stopped, true);

      const restoreSetUrls = rpcCalls.filter((c) => c.method === 'SetCloudCodeURL').map((c) => c.payload?.url);
      assert.deepEqual(restoreSetUrls, [DEFAULT_UPSTREAM_CLOUDCODE_URL]);
      assert.equal(proxy.getStatus().running, false);
      assert.equal(proxy.getStatus().proxyActive, false);

      rpcCalls.length = 0;
      probeGate.resolve(variant.value);
      const staleRes = await staleEnsurePromise;

      assert.equal(staleRes.ok, false, `variant=${variant.label} 旧巡检不得返回 ok=true`);
      assert.equal(staleRes.reason, 'stopped_during_rebind');
      assert.equal(rpcCalls.length, 0, `variant=${variant.label} 停机后不得再发出任何本地或目录 RPC`);
      assert.equal(probeCalls, 1, `variant=${variant.label} 停机后不得继续进入第二次探测`);

      const st = proxy.getStatus();
      assert.equal(st.running, false);
      assert.equal(st.proxyActive, false);
      assert.equal(st.port, null);
      assert.equal(st.localUrl, null);
      assert.equal(st.languageServerConnected, false);
      assert.equal(st.yieldedToHostProxy, false);
      assert.equal(st.hostManagedEndpoint, null);
      assert.equal(st.autoRebindCount, 0);
      assert.equal(st.lastBoundAt, null);
      assert.equal(st.lastError, null);
    } finally {
      await proxy.stop({ restoreUpstream: false });
    }
  }
});

test('W54-A2: 自动恢复第二次探测阻塞、connect 阻塞及旧 RPC 在途期间 stop，不发布旧监听/不续发目录刷新/不复活 lastBoundAt', async () => {
  {
    const rpcCalls = [];
    const mockApi = {
      origin: 'http://127.0.0.1:63902',
      async rpc(method, payload) {
        rpcCalls.push({ method, payload });
        return { ok: true };
      }
    };
    const proxy = createCloudCodeContextProxy({
      proxyOptions: { _env: {} },
      customModels: {
        enabled: true,
        providers: [{
          id: 'example',
          baseUrl: 'https://example.org/v1',
          protocol: 'responses',
          apiKey: 'demo-key',
          models: [{ slot: 1610, id: 'demo-model' }]
        }]
      }
    });

    try {
      const secondProbeEntered = createDeferred();
      const secondProbeGate = createDeferred();
      let probeCalls = 0;
      const detectFn = async () => {
        probeCalls += 1;
        if (probeCalls === 1) return null;
        secondProbeEntered.resolve();
        return await secondProbeGate.promise;
      };

      const ensurePromise = proxy.ensureLanguageServerBound({
        api: mockApi,
        yieldToHostFixedProxy: true,
        minIntervalMs: 0,
        detectExternalHostCloudCodeEndpointFn: detectFn
      });
      await secondProbeEntered.promise;
      assert.equal(probeCalls, 2);

      await proxy.stop({ restoreUpstream: false });
      secondProbeGate.resolve(null);
      const staleRes = await ensurePromise;

      assert.deepEqual(staleRes, { ok: false, reason: 'stopped_during_rebind' });
      assert.equal(rpcCalls.length, 0);
      assert.equal(proxy.getStatus().running, false);
      assert.equal(proxy.getStatus().port, null);
      assert.equal(proxy.getStatus().lastBoundAt, null);
    } finally {
      await proxy.stop({ restoreUpstream: false });
    }
  }

  {
    const appliedUrls = [];
    const rpcLog = [];
    const firstBindEntered = createDeferred();
    const firstBindGate = createDeferred();
    let blockedOnce = false;
    const mockApi = {
      origin: 'http://127.0.0.1:63903',
      async rpc(method, payload) {
        rpcLog.push({ method, url: payload?.url || null });
        if (method === 'SetCloudCodeURL') {
          if (!blockedOnce && payload?.url && payload.url.startsWith('http://127.0.0.1:')) {
            blockedOnce = true;
            firstBindEntered.resolve(payload.url);
            await firstBindGate.promise;
            appliedUrls.push(payload.url);
            return { ok: true };
          }
          appliedUrls.push(payload?.url || null);
        }
        return { ok: true };
      }
    };

    const proxy = createCloudCodeContextProxy({
      proxyOptions: { _env: {} },
      customModels: {
        enabled: true,
        providers: [{
          id: 'example',
          baseUrl: 'https://example.org/v1',
          protocol: 'responses',
          apiKey: 'demo-key',
          models: [{ slot: 1610, id: 'demo-model' }]
        }]
      }
    });

    try {
      const ensurePromise = proxy.ensureLanguageServerBound({
        api: mockApi,
        yieldToHostFixedProxy: false,
        minIntervalMs: 0
      });
      const attemptedLocalUrl = await firstBindEntered.promise;
      assert.ok(attemptedLocalUrl.startsWith('http://127.0.0.1:'));

      await proxy.stop({ rpcOptions: { api: mockApi } });
      const rpcCountAfterStop = rpcLog.length;
      firstBindGate.resolve();
      const staleRes = await ensurePromise;

      assert.deepEqual(staleRes, { ok: false, reason: 'stopped_during_rebind' });
      assert.equal(rpcLog.length, rpcCountAfterStop, '旧 SetCloudCodeURL 回包后不得续发 GetMendelFlags、GetUserStatus 或二次 SetCloudCodeURL');
      assert.equal(appliedUrls.includes(DEFAULT_UPSTREAM_CLOUDCODE_URL), true);
      const st = proxy.getStatus();
      assert.equal(st.running, false);
      assert.equal(st.proxyActive, false);
      assert.equal(st.languageServerConnected, false);
      assert.equal(st.boundLsEndpoint, null);
      assert.equal(st.lastBoundAt, null);
      assert.equal(st.autoRebindCount, 0);
    } finally {
      await proxy.stop({ restoreUpstream: false });
    }
  }

  {
    const fnEntered = createDeferred();
    const fnGate = createDeferred();
    const setFnCalls = [];
    const proxy = createCloudCodeContextProxy({
      proxyOptions: { _env: {} },
      setCloudCodeUrlFn: async (url) => {
        setFnCalls.push(url);
        if (setFnCalls.length === 2 && url.startsWith('http://127.0.0.1:')) {
          fnEntered.resolve(url);
          await fnGate.promise;
        }
        return { ok: true };
      },
      customModels: {
        enabled: true,
        providers: [{
          id: 'example',
          baseUrl: 'https://example.org/v1',
          protocol: 'responses',
          apiKey: 'demo-key',
          models: [{ slot: 1610, id: 'demo-model' }]
        }]
      }
    });

    try {
      const started = await proxy.applyConfig({ enabled: false, syncLs: true, skipProbe: true });
      assert.equal(started.ok, true);

      const rebindPromise = proxy.ensureLanguageServerBound({ force: true, minIntervalMs: 0 });
      await fnEntered.promise;

      await proxy.stop({ restoreUpstream: true });
      fnGate.resolve();
      const rebindRes = await rebindPromise;

      assert.deepEqual(rebindRes, { ok: false, reason: 'stopped_during_rebind' });
      const st = proxy.getStatus();
      assert.equal(st.running, false);
      assert.equal(st.languageServerConnected, false);
      assert.equal(st.lastBoundAt, null);
      assert.equal(st.autoRebindCount, 0);
    } finally {
      await proxy.stop({ restoreUpstream: false });
    }
  }

  {
    const origCreateServer = http.createServer;
    let createCount = 0;
    let staleSrvClosed = false;
    const staleListenReady = createDeferred();
    http.createServer = function patchedCreateServer(...args) {
      const srv = origCreateServer.apply(this, args);
      createCount += 1;
      if (createCount === 1) {
        const origListen = srv.listen.bind(srv);
        srv.on('close', () => { staleSrvClosed = true; });
        srv.listen = (p, host, cb) => origListen(p, host, () => {
          staleListenReady.resolve(cb);
        });
      }
      return srv;
    };

    const mockApi = {
      origin: 'http://127.0.0.1:63904',
      async rpc() { return { ok: true }; }
    };
    const proxy = createCloudCodeContextProxy({
      proxyOptions: { _env: {} },
      customModels: {
        enabled: true,
        providers: [{
          id: 'example',
          baseUrl: 'https://example.org/v1',
          protocol: 'responses',
          apiKey: 'demo-key',
          models: [{ slot: 1610, id: 'demo-model' }]
        }]
      }
    });

    try {
      const staleEnsure = proxy.ensureLanguageServerBound({
        api: mockApi,
        yieldToHostFixedProxy: false,
        minIntervalMs: 0
      });
      const fireStaleListenCb = await staleListenReady.promise;

      await proxy.stop({ restoreUpstream: false });
      const restarted = await proxy.applyConfig({
        enabled: false,
        syncLs: true,
        skipProbe: true,
        rpcOptions: { api: mockApi, yieldToHostFixedProxy: false }
      });
      assert.equal(restarted.ok, true);
      assert.equal(restarted.running, true);
      const livePort = restarted.port;

      fireStaleListenCb();
      const staleOutcome = await staleEnsure;
      assert.deepEqual(staleOutcome, { ok: false, reason: 'stopped_during_rebind' });
      const deadline = Date.now() + 1000;
      while (!staleSrvClosed && Date.now() < deadline) await sleep(5);
      assert.equal(staleSrvClosed, true, '过期 listen 回调必须关闭自身局部 srv');

      const liveStatus = proxy.getStatus();
      assert.equal(liveStatus.running, true);
      assert.equal(liveStatus.proxyActive, true);
      assert.equal(liveStatus.port, livePort, '过期 listen 回调不得覆盖或关闭新周期服务');
    } finally {
      http.createServer = origCreateServer;
      await proxy.stop({ restoreUpstream: false });
    }
  }
});

test('W54-A3: stop 后显式重启并在新巡检未结束时放行旧任务，新端口/endpoint/计数正确且旧 finally 不清掉新单飞任务', async () => {
  const rpcCalls1 = [];
  const api1 = {
    origin: 'http://127.0.0.1:63911',
    async rpc(method, payload) {
      rpcCalls1.push({ method, payload });
      return { ok: true };
    }
  };

  const rpcCalls2 = [];
  const api2 = {
    origin: 'http://127.0.0.1:63912',
    async rpc(method, payload) {
      rpcCalls2.push({ method, payload });
      return { ok: true };
    }
  };

  const proxy = createCloudCodeContextProxy({
    proxyOptions: { _env: {} },
    customModels: {
      enabled: true,
      providers: [{
        id: 'example',
        baseUrl: 'https://example.org/v1',
        protocol: 'responses',
        apiKey: 'demo-key',
        models: [{ slot: 1610, id: 'demo-model' }]
      }]
    }
  });

  try {
    const first = await proxy.applyConfig({
      enabled: false,
      syncLs: true,
      skipProbe: true,
      rpcOptions: { api: api1, yieldToHostFixedProxy: false }
    });
    assert.equal(first.ok, true);

    const oldProbeEntered = createDeferred();
    const oldProbeGate = createDeferred();
    const oldEnsure = proxy.ensureLanguageServerBound({
      api: api1,
      yieldToHostFixedProxy: true,
      minIntervalMs: 0,
      detectExternalHostCloudCodeEndpointFn: async () => {
        oldProbeEntered.resolve();
        return await oldProbeGate.promise;
      }
    });
    await oldProbeEntered.promise;

    await proxy.stop({ rpcOptions: { api: api1 } });

    const restarted = await proxy.applyConfig({
      enabled: false,
      syncLs: true,
      skipProbe: true,
      rpcOptions: { api: api2, yieldToHostFixedProxy: false }
    });
    assert.equal(restarted.ok, true);
    assert.equal(restarted.running, true);
    const newPort = restarted.port;
    const newLocalUrl = restarted.localUrl;
    assert.ok(newPort > 0);
    rpcCalls2.length = 0;

    const newProbeEntered = createDeferred();
    const newProbeGate = createDeferred();
    let newProbeCount = 0;
    const newDetectFn = async () => {
      newProbeCount += 1;
      newProbeEntered.resolve();
      return await newProbeGate.promise;
    };

    const newEnsureA = proxy.ensureLanguageServerBound({
      api: api2,
      force: true,
      yieldToHostFixedProxy: true,
      minIntervalMs: 0,
      refreshModelCatalog: false,
      detectExternalHostCloudCodeEndpointFn: newDetectFn
    });
    await newProbeEntered.promise;

    const newEnsureB = proxy.ensureLanguageServerBound({
      api: api2,
      force: true,
      yieldToHostFixedProxy: true,
      minIntervalMs: 0,
      refreshModelCatalog: false,
      detectExternalHostCloudCodeEndpointFn: newDetectFn
    });

    oldProbeGate.resolve(null);
    const oldOutcome = await oldEnsure;
    assert.deepEqual(oldOutcome, { ok: false, reason: 'stopped_during_rebind' });

    const newEnsureC = proxy.ensureLanguageServerBound({
      api: api2,
      force: true,
      yieldToHostFixedProxy: true,
      minIntervalMs: 0,
      refreshModelCatalog: false,
      detectExternalHostCloudCodeEndpointFn: newDetectFn
    });
    assert.equal(newProbeCount, 1, '旧任务 finally 不得清掉新周期的 ensureBindInFlight 单飞任务');

    newProbeGate.resolve(null);
    const [resA, resB, resC] = await Promise.all([newEnsureA, newEnsureB, newEnsureC]);
    assert.equal(resA.ok, true);
    assert.equal(resA.rebound, true);
    assert.equal(resA.localUrl, newLocalUrl);
    assert.deepEqual(resB, resA);
    assert.deepEqual(resC, resA);

    const setCalls2 = rpcCalls2.filter((c) => c.method === 'SetCloudCodeURL');
    assert.equal(setCalls2.length, 1);
    assert.equal(setCalls2[0].payload?.url, newLocalUrl);

    const st = proxy.getStatus();
    assert.equal(st.running, true);
    assert.equal(st.proxyActive, true);
    assert.equal(st.port, newPort);
    assert.equal(st.localUrl, newLocalUrl);
    assert.equal(st.boundLsEndpoint, api2.origin);
    assert.equal(st.languageServerConnected, true);
    assert.equal(st.autoRebindCount, 1);
  } finally {
    await proxy.stop({ restoreUpstream: false });
  }
});

test('W54-A4: 同端口冷却、换端口重绑、固定端点模式零 SetCloudCodeURL 与生成期间延后重绑契约保持不变', async () => {
  let releaseStream = null;
  const streamStarted = createDeferred();
  const upstream = createFakeCloudCodeUpstream({
    onStreamGenerate: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"chunk":1}\n\n');
      streamStarted.resolve();
      releaseStream = () => res.end('data: {"done":true}\n\n');
    }
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const ls1Calls = [];
  const ls2Calls = [];
  const api1 = {
    origin: 'http://127.0.0.1:63921',
    async rpc(method, payload) {
      ls1Calls.push({ method, payload });
      return { ok: true };
    }
  };
  const api2 = {
    origin: 'http://127.0.0.1:63922',
    async rpc(method, payload) {
      ls2Calls.push({ method, payload });
      return { ok: true };
    }
  };

  const proxy = createCloudCodeContextProxy({
    upstreamUrl,
    allowLoopbackUpstreamForTest: true,
    proxyOptions: { _env: {} },
    autoRebind: true,
    postAuthRebindDelayMs: 30,
    postAuthRebindCooldownMs: 120
  });

  const fixedSetCalls = [];
  const fixedProxy = createCloudCodeContextProxy({
    upstreamUrl,
    allowLoopbackUpstreamForTest: true,
    proxyOptions: { _env: {} },
    fixedEndpoint: true,
    autoRebind: true,
    postAuthRebindDelayMs: 25,
    postAuthRebindCooldownMs: 10,
    setCloudCodeUrlFn: async (u) => {
      fixedSetCalls.push(u);
      return { ok: true };
    }
  });

  try {
    const started = await proxy.applyConfig({
      enabled: true,
      overrides: { '*': 800000 },
      syncLs: true,
      skipProbe: true,
      rpcOptions: { api: api1 }
    });
    assert.equal(started.ok, true);
    assert.equal(ls1Calls.filter((c) => c.method === 'SetCloudCodeURL').length, 1);

    const echoRes = await sendProxyPost(started.port, '/v1internal:loadCodeAssist');
    assert.equal(echoRes.status, 200);
    await sleep(60);
    assert.equal(ls1Calls.filter((c) => c.method === 'SetCloudCodeURL').length, 1);

    const portChange = await proxy.ensureLanguageServerBound({ api: api2, minIntervalMs: 0 });
    assert.equal(portChange.ok, true);
    assert.equal(portChange.rebound, true);
    assert.equal(portChange.endpointChanged, true);
    assert.equal(ls2Calls.filter((c) => c.method === 'SetCloudCodeURL').length, 1);

    await sleep(140);
    const streamPromise = sendProxyPost(started.port, '/v1internal:streamGenerateContent');
    await streamStarted.promise;

    const lcaDuringStream = await sendProxyPost(started.port, '/v1internal:loadCodeAssist');
    assert.equal(lcaDuringStream.status, 200);
    await sleep(70);
    assert.equal(ls2Calls.filter((c) => c.method === 'SetCloudCodeURL').length, 1);

    releaseStream();
    const streamOut = await streamPromise;
    assert.equal(streamOut.status, 200);
    const deadline = Date.now() + 1500;
    while (ls2Calls.filter((c) => c.method === 'SetCloudCodeURL').length < 2 && Date.now() < deadline) {
      await sleep(10);
    }
    assert.equal(ls2Calls.filter((c) => c.method === 'SetCloudCodeURL').length, 2);

    const fixedStarted = await fixedProxy.applyConfig({
      enabled: true,
      overrides: { '*': 800000 },
      syncLs: false,
      skipProbe: true
    });
    assert.equal(fixedStarted.ok, true);
    const fixedLca = await sendProxyPost(fixedStarted.port, '/v1internal:loadCodeAssist');
    assert.equal(fixedLca.status, 200);
    await sleep(60);
    assert.equal(fixedSetCalls.length, 0);
  } finally {
    if (releaseStream) {
      try { releaseStream(); } catch { }
    }
    await proxy.stop({ restoreUpstream: false });
    await fixedProxy.stop({ restoreUpstream: false });
    upstream.closeAllConnections?.();
    await new Promise((r) => upstream.close(r));
  }
});

test('W54-B1: Claude 逐字节 CRLF/中文/注释/message_stop 后零额外读取立即收敛、释放未完结响应并端到端完成代理流', async (t) => {
  const origSetInterval = global.setInterval;
  const origClearInterval = global.clearInterval;
  const activeIntervals = new Set();
  global.setInterval = (...args) => {
    const h = origSetInterval(...args);
    activeIntervals.add(h);
    return h;
  };
  global.clearInterval = (h) => {
    activeIntervals.delete(h);
    return origClearInterval(h);
  };

  try {
    const rawSse = [
      ': comment-1\r\n',
      `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_w54_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 40 } } })}\r\n\r\n`,
      ': comment-2\r\n',
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '中' } })}\r\n\r\n`,
      ': comment-3\r\n',
      `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 22 } })}\r\n\r\n`,
      ': comment-4\r\n',
      `data: ${JSON.stringify({ type: 'message_stop' })}\r\n\r\n`
    ].join('');
    const rawBytes = Buffer.from(rawSse, 'utf8');

    let extraReads = 0;
    let returned = false;
    let upstreamDestroyCalls = 0;
    let agentDestroyCalls = 0;
    const metaEvents = [];

    const upstream = {
      statusCode: 200,
      complete: false,
      destroyed: false,
      headers: { 'content-type': 'text/event-stream' },
      destroy() {
        upstreamDestroyCalls += 1;
        this.destroyed = true;
      },
      async *[Symbol.asyncIterator]() {
        try {
          for (let i = 0; i < rawBytes.length; i += 1) {
            yield rawBytes.subarray(i, i + 1);
          }
          extraReads += 1;
          throw new Error('READ_AFTER_MESSAGE_STOP');
        } finally {
          returned = true;
        }
      }
    };

    const mockAgent = {
      keepAlive: true,
      request: async () => upstream,
      destroy() {
        agentDestroyCalls += 1;
      }
    };

    const sink = makeMockSseRes();
    const usage = await generate(
      {
        protocol: 'claude',
        id: 'claude-sonnet-4-6',
        url: new URL('https://example.invalid/v1/messages'),
        key: 'sk-ant-test',
        tools: true
      },
      { request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } },
      true,
      sink.res,
      async () => mockAgent,
      (meta) => metaEvents.push(meta),
      null,
      { keepaliveIntervalMs: 1000 }
    );

    assert.equal(extraReads, 0, 'message_stop 后不得继续拉取下一块');
    assert.equal(returned, true, '迭代器必须正常 return 关闭');
    assert.equal(upstreamDestroyCalls, 1, '未完结上游响应必须释放一次');
    assert.equal(agentDestroyCalls, 0, '不得销毁共享 keepAlive Agent');
    assert.equal(activeIntervals.size, 0, '活动 keepalive 定时器计数必须归零');
    assert.equal(sink.res.writableEnded, true);

    const frames = parseSseDataFrames(sink.chunks.join(''));
    const finals = frames.filter((f) => f.response?.candidates?.[0]?.finishReason);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].response.candidates[0].finishReason, 'STOP');
    assert.equal(collectPartsFromFrames(frames).texts.join(''), '中');
    assert.equal(usage.promptTokenCount, 40);
    assert.equal(usage.candidatesTokenCount, 22);
    assert.equal(usage.totalTokenCount, 62);
    assert.equal(finals[0].response.usageMetadata?.totalTokenCount, 62);
    assert.equal(metaEvents.filter((m) => m.partial).length, 0);
  } finally {
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
  }

  let upstreamClosed = createDeferred();
  const openSockets = new Set();
  const upstreamSrv = http.createServer(async (req, res) => {
    for await (const _ of req) { }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.socket?.setNoDelay(true);
    res.on('close', () => upstreamClosed.resolve());
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_http', model: 'claude-sonnet-4-6', usage: { input_tokens: 40 } } })}\r\n\r\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { text: 'hi' } })}\r\n\r\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 22 } })}\r\n\r\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\r\n\r\n`);
    res.write(': keep-open-after-stop\r\n\r\n');
  });
  upstreamSrv.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  upstreamSrv.listen(0, '127.0.0.1');
  await once(upstreamSrv, 'listening');
  const base = `http://127.0.0.1:${upstreamSrv.address().port}`;
  const prevKeepalive = process.env.AG_SSE_KEEPALIVE_MS;
  process.env.AG_SSE_KEEPALIVE_MS = '15';

  const proxy = createCloudCodeContextProxy({
    allowLoopbackUpstreamForTest: true,
    upstreamUrl: base,
    customModels: {
      enabled: true,
      providers: [{
        id: 'prov_claude_eof',
        protocol: 'claude',
        baseUrl: `${base}/v1`,
        apiKey: 'sk-ant-test',
        models: [{ id: 'claude-sonnet-4-6', slot: 1601, tools: true }]
      }]
    }
  });

  try {
    const st = await proxy.applyConfig({ enabled: true, overrides: {}, syncLs: false, skipProbe: true });
    const resp = await fetch(`${st.localUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        modelId: 2601,
        request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }
      })
    });
    assert.equal(resp.status, 200);
    const rawOut = await resp.text();
    const frames = parseSseDataFrames(rawOut);
    const finals = frames.filter((f) => f.response?.candidates?.[0]?.finishReason);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].response.candidates[0].finishReason, 'STOP');
    assert.equal(finals[0].response.usageMetadata?.totalTokenCount, 62);
    assert.equal(collectPartsFromFrames(frames).texts.join(''), 'hi');

    await Promise.race([upstreamClosed.promise, sleep(1000)]);
    const modelStatus = proxy.getStatus().customModels[0];
    assert.equal(modelStatus.lastAttempt.state, 'completed');
    assert.equal(modelStatus.usage?.totalTokenCount, 62);
  } finally {
    if (prevKeepalive === undefined) delete process.env.AG_SSE_KEEPALIVE_MS;
    else process.env.AG_SSE_KEEPALIVE_MS = prevKeepalive;
    await proxy.stop({ restoreUpstream: false });
    for (const s of openSockets) {
      try { s.destroy(); } catch { }
    }
    upstreamSrv.closeAllConnections?.();
    await new Promise((r) => upstreamSrv.close(r));
  }
});

test('W54-B2: Claude max_tokens、分片工具、末帧补全与重复工具 ID 去重保留且非法工具 JSON 仍报错', async () => {
  {
    const sseEvents = [
      { type: 'message_start', message: { id: 'msg_tools', model: 'claude-sonnet-4-6', usage: { input_tokens: 30 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"a.js"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_b', name: 'grep_search', input: {} } },
      {
        type: 'message',
        content: [
          { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: { path: 'a.js' } },
          { type: 'tool_use', id: 'toolu_b', name: 'grep_search', input: { query: 'needle' } },
          { type: 'tool_use', id: 'toolu_c', name: 'list_dir', input: { dir: '.' } }
        ]
      },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 19 } },
      {
        type: 'message_stop',
        message: {
          content: [
            { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: { path: 'a.js' } }
          ]
        },
        usage: { output_tokens: 25 }
      }
    ];

    let extraReads = 0;
    const upstream = {
      statusCode: 200,
      complete: false,
      destroyed: false,
      headers: { 'content-type': 'text/event-stream' },
      destroy() { this.destroyed = true; },
      async *[Symbol.asyncIterator]() {
        for (const evt of sseEvents) {
          yield Buffer.from(`data: ${JSON.stringify(evt)}\n\n`, 'utf8');
        }
        extraReads += 1;
        throw new Error('READ_AFTER_MESSAGE_STOP');
      }
    };

    const sink = makeMockSseRes();
    const usage = await generate(
      {
        protocol: 'claude',
        id: 'claude-sonnet-4-6',
        url: new URL('https://example.invalid/v1/messages'),
        key: 'sk-ant-test',
        tools: true
      },
      { request: { contents: [{ role: 'user', parts: [{ text: 'tools' }] }] } },
      true,
      sink.res,
      async () => ({ keepAlive: true, request: async () => upstream }),
      null,
      null,
      { keepaliveIntervalMs: 0 }
    );

    assert.equal(extraReads, 0);
    const frames = parseSseDataFrames(sink.chunks.join(''));
    const finals = frames.filter((f) => f.response?.candidates?.[0]?.finishReason);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].response.candidates[0].finishReason, 'MAX_TOKENS');
    assert.equal(usage.promptTokenCount, 30);
    assert.equal(usage.candidatesTokenCount, 25);
    assert.deepEqual(collectPartsFromFrames(frames).functionCalls, [
      { name: 'read_file', id: 'toolu_a', args: { path: 'a.js' } },
      { name: 'grep_search', id: 'toolu_b', args: { query: 'needle' } },
      { name: 'list_dir', id: 'toolu_c', args: { dir: '.' } }
    ]);
  }

  {
    let extraReads = 0;
    let upstreamDestroyed = false;
    const upstream = {
      statusCode: 200,
      complete: false,
      destroyed: false,
      headers: { 'content-type': 'text/event-stream' },
      destroy() {
        upstreamDestroyed = true;
        this.destroyed = true;
      },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bad', name: 'bad_fn' } })}\n\n`);
        yield Buffer.from(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { partial_json: '{"broken":' } })}\n\n`);
        yield Buffer.from(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        extraReads += 1;
        throw new Error('READ_AFTER_MESSAGE_STOP');
      }
    };

    const sink = makeMockSseRes();
    await assert.rejects(
      generate(
        {
          protocol: 'claude',
          id: 'claude-sonnet-4-6',
          url: new URL('https://example.invalid/v1/messages'),
          key: 'sk-ant-test',
          tools: true
        },
        { request: { contents: [{ role: 'user', parts: [{ text: 'bad tool' }] }] } },
        true,
        sink.res,
        async () => ({ keepAlive: true, request: async () => upstream }),
        null,
        null,
        { keepaliveIntervalMs: 0 }
      ),
      SyntaxError
    );
    assert.equal(extraReads, 0);
    assert.equal(upstreamDestroyed, true);
  }
});

test('W54-B3: 终帧前断开、等待 drain 断开、正常 req.close 不误杀且复用 keepAlive Agent 仍可服务后续请求', async (t) => {
  {
    const midStreamGate = createDeferred();
    let upstreamDestroyed = false;
    let agentDestroyed = false;
    const partialEvents = [];
    const clientReq = new EventEmitter();
    clientReq.aborted = false;

    const upstream = {
      statusCode: 200,
      complete: false,
      destroyed: false,
      headers: { 'content-type': 'text/event-stream' },
      destroy() {
        upstreamDestroyed = true;
        this.destroyed = true;
        midStreamGate.resolve();
      },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 40 } } })}\n\n`);
        yield Buffer.from(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { text: 'half' } })}\n\n`);
        clientReq.aborted = true;
        clientReq.emit('aborted');
        await midStreamGate.promise;
        yield Buffer.from(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      }
    };

    const sink = makeMockSseRes();
    await assert.rejects(
      generate(
        {
          protocol: 'claude',
          id: 'claude-sonnet-4-6',
          url: new URL('https://example.invalid/v1/messages'),
          key: 'sk-ant-test'
        },
        { request: { contents: [{ role: 'user', parts: [{ text: 'abort me' }] }] } },
        true,
        sink.res,
        async () => ({
          keepAlive: true,
          request: async () => upstream,
          destroy() { agentDestroyed = true; }
        }),
        (meta) => { if (meta?.partial) partialEvents.push(meta); },
        clientReq,
        { keepaliveIntervalMs: 50 }
      ),
      (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')
    );

    assert.equal(upstreamDestroyed, true);
    assert.equal(agentDestroyed, false);
    assert.equal(partialEvents.length, 1);
    assert.equal(partialEvents[0].usage.promptTokenCount, 40);
  }

  {
    const sink = makeMockSseRes({ pauseOnFinal: true });
    const upstream = {
      statusCode: 200,
      complete: false,
      destroyed: false,
      headers: { 'content-type': 'text/event-stream' },
      destroy() { this.destroyed = true; },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12 } } })}\n\n`);
        yield Buffer.from(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`);
        yield Buffer.from(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      }
    };

    const origWrite = sink.res.write.bind(sink.res);
    sink.res.write = (chunk) => {
      const ok = origWrite(chunk);
      if (!ok) {
        setImmediate(() => {
          sink.res.emit('close');
        });
      }
      return ok;
    };

    await assert.rejects(
      generate(
        {
          protocol: 'claude',
          id: 'claude-sonnet-4-6',
          url: new URL('https://example.invalid/v1/messages'),
          key: 'sk-ant-test'
        },
        { request: { contents: [{ role: 'user', parts: [{ text: 'drain abort' }] }] } },
        true,
        sink.res,
        async () => ({ keepAlive: true, request: async () => upstream }),
        null,
        null,
        { keepaliveIntervalMs: 0 }
      ),
      (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')
    );
  }

  {
    let reqCount = 0;
    const openSockets = new Set();
    const srv = http.createServer(async (req, res) => {
      reqCount += 1;
      for await (const _ of req) { }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.socket?.setNoDelay(true);
      res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { text: `ok-${reqCount}` } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      if (reqCount === 2) {
        res.end();
      }
    });
    srv.on('connection', (sock) => {
      openSockets.add(sock);
      sock.on('close', () => openSockets.delete(sock));
    });
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const url = new URL(`http://127.0.0.1:${srv.address().port}/v1/messages`);
    const sharedAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

    try {
      const clientReq1 = new EventEmitter();
      clientReq1.aborted = false;
      const sink1 = makeMockSseRes();
      const p1 = generate(
        { protocol: 'claude', id: 'claude-sonnet-4-6', url, key: 'sk-ant-test' },
        { request: { contents: [{ role: 'user', parts: [{ text: 'req1' }] }] } },
        true,
        sink1.res,
        async () => sharedAgent,
        null,
        clientReq1,
        { keepaliveIntervalMs: 0 }
      );
      clientReq1.emit('close');
      const u1 = await p1;
      assert.equal(u1.totalTokenCount, 14);
      assert.equal(collectPartsFromFrames(parseSseDataFrames(sink1.chunks.join(''))).texts.join(''), 'ok-1');

      const sink2 = makeMockSseRes();
      const u2 = await generate(
        { protocol: 'claude', id: 'claude-sonnet-4-6', url, key: 'sk-ant-test' },
        { request: { contents: [{ role: 'user', parts: [{ text: 'req2' }] }] } },
        true,
        sink2.res,
        async () => sharedAgent,
        null,
        null,
        { keepaliveIntervalMs: 0 }
      );
      assert.equal(u2.totalTokenCount, 14);
      assert.equal(collectPartsFromFrames(parseSseDataFrames(sink2.chunks.join(''))).texts.join(''), 'ok-2');
      assert.equal(reqCount, 2);
    } finally {
      sharedAgent.destroy();
      for (const s of openSockets) {
        try { s.destroy(); } catch { }
      }
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(r));
    }
  }
});

test('W54-B4: Responses 两终态不等 EOF、Chat finish_reason 仍取尾 usage、单事件超限报错与多小事件合法大流通过', async () => {
  for (const termType of ['response.completed', 'response.incomplete']) {
    let extraReads = 0;
    const upstream = {
      statusCode: 200,
      complete: false,
      destroyed: false,
      headers: { 'content-type': 'text/event-stream' },
      destroy() { this.destroyed = true; },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hello' })}\n\n`);
        yield Buffer.from(`data: ${JSON.stringify({
          type: termType,
          response: { usage: { input_tokens: 15, output_tokens: 9 } }
        })}\n\n`);
        extraReads += 1;
        throw new Error('READ_AFTER_RESPONSES_TERMINAL');
      }
    };
    const sink = makeMockSseRes();
    const usage = await generate(
      { protocol: 'responses', id: 'gpt-5', url: new URL('https://example.invalid/v1/responses'), key: 'sk-test' },
      { request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
      true,
      sink.res,
      async () => ({ keepAlive: true, request: async () => upstream }),
      null,
      null,
      { keepaliveIntervalMs: 0 }
    );
    assert.equal(extraReads, 0);
    assert.equal(usage.totalTokenCount, 24);
    const frames = parseSseDataFrames(sink.chunks.join(''));
    const finalFrame = frames.find((f) => f.response?.candidates?.[0]?.finishReason);
    assert.equal(finalFrame.response.candidates[0].finishReason, termType === 'response.incomplete' ? 'MAX_TOKENS' : 'STOP');
  }

  {
    const upstream = {
      statusCode: 200,
      complete: false,
      destroyed: false,
      headers: { 'content-type': 'text/event-stream' },
      destroy() { this.destroyed = true; },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'chat-ok' }, finish_reason: 'stop' }] })}\n\n`);
        yield Buffer.from(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 17, completion_tokens: 8 } })}\n\n`);
      }
    };
    const sink = makeMockSseRes();
    const usage = await generate(
      { protocol: 'chat', id: 'gpt-4o', url: new URL('https://example.invalid/v1/chat/completions'), key: 'sk-test' },
      { request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
      true,
      sink.res,
      async () => ({ keepAlive: true, request: async () => upstream }),
      null,
      null,
      { keepaliveIntervalMs: 0 }
    );
    assert.equal(usage.promptTokenCount, 17);
    assert.equal(usage.candidatesTokenCount, 8);
  }

  {
    const oversizeResp = {
      headers: { 'content-type': 'text/event-stream' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(`data: ${JSON.stringify({ text: 'x'.repeat(2048) })}\n\n`);
      }
    };
    await assert.rejects(async () => {
      for await (const _ of events(oversizeResp, { maxEventBytes: 512 })) { }
    }, (err) => err && err.code === 'SSE_EVENT_TOO_LARGE');
  }

  {
    const bigPayload = 'k'.repeat(40000);
    const fullArgJson = JSON.stringify({ payload: bigPayload });
    const upstream = {
      statusCode: 200,
      complete: false,
      destroyed: false,
      headers: { 'content-type': 'text/event-stream' },
      destroy() { this.destroyed = true; },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_big', name: 'write_blob' } })}\n\n`);
        for (let i = 0; i < fullArgJson.length; i += 256) {
          yield Buffer.from(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { partial_json: fullArgJson.slice(i, i + 256) } })}\n\n`);
        }
        yield Buffer.from(`data: ${JSON.stringify({ type: 'message_stop', usage: { input_tokens: 5, output_tokens: 15 } })}\n\n`);
      }
    };
    const sink = makeMockSseRes();
    const usage = await generate(
      { protocol: 'claude', id: 'claude-sonnet-4-6', url: new URL('https://example.invalid/v1/messages'), key: 'sk-ant-test', tools: true },
      { request: { contents: [{ role: 'user', parts: [{ text: 'big' }] }] } },
      true,
      sink.res,
      async () => ({ keepAlive: true, request: async () => upstream }),
      null,
      null,
      { keepaliveIntervalMs: 0 }
    );
    assert.equal(usage.totalTokenCount, 20);
    const { functionCalls } = collectPartsFromFrames(parseSseDataFrames(sink.chunks.join('')));
    assert.equal(functionCalls.length, 1);
    assert.equal(functionCalls[0].args.payload.length, 40000);
  }
});

test('W54-C1: 重置前后同号乱序响应加更早重置 Carbon 子池，旧样本明确丢弃且周池 99%/时间 T+1000/排序 AB/历史与账本零追加', async (t) => {
  const { sortAccountsByMode } = loadContextSettingsSortApi();
  const tmpDir = makeTempDir('ag-w54-c1-');
  const ledgerCalls = [];
  const origIngest = quotaLedger.ingestHostQuotaSnapshotToLedger;
  quotaLedger.ingestHostQuotaSnapshotToLedger = (normalized, opts) => {
    ledgerCalls.push({
      accountScopeKey: normalized?.accountScopeKey,
      fetchedAtMs: normalized?.fetchedAtMs,
      triggerKind: opts?.triggerKind
    });
    return { ok: true, stubbed: true };
  };
  t.after(() => {
    quotaLedger.ingestHostQuotaSnapshotToLedger = origIngest;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const T = Date.parse('2026-12-26T00:00:00.000Z');
  const reset5hIso = new Date(T + 3600 * 1000).toISOString();
  const resetOld7dIso = new Date(T).toISOString();
  const resetNew7dIso = new Date(T + 7 * 24 * 3600 * 1000).toISOString();
  const carbonEarlyIso = new Date(T + 10 * 60 * 1000).toISOString();

  const credStore = makeMemoryCredStore('a@example.com');
  const mgr = createAccountsManager({
    stateDir: tmpDir,
    agDir: tmpDir,
    credentialStore: credStore
  });

  mgr.addAccountWithCredential({ email: 'a@example.com', accessToken: 'ta', refreshToken: 'ra' });
  mgr.addAccountWithCredential({ email: 'b@example.com', accessToken: 'tb', refreshToken: 'rb' });

  const initSnap = buildMainAndCarbonQuotaSnapshot({
    fetchedAtMs: T - 4000,
    rem5h: 0.6,
    reset5hIso,
    rem7d: 0.1,
    reset7dIso: resetOld7dIso,
    carbonResetIso: carbonEarlyIso
  });
  const initSynced = mgr.syncActiveHostQuotaSnapshot({
    ok: true,
    email: 'a@example.com',
    identityVerified: true,
    fetchedAtMs: T - 4000,
    snapshot: initSnap
  }, 'a@example.com', { nowMs: T - 4000 });
  assert.ok(initSynced);

  const slowGate = createDeferred();
  const slowRefreshPromise = mgr.refreshAccountQuota('a@example.com', {
    nowMs: T - 2000,
    fetchActiveHostSnapshot: async () => await slowGate.promise
  });

  const newerSnap = buildMainAndCarbonQuotaSnapshot({
    fetchedAtMs: T + 1000,
    rem5h: 0.6,
    reset5hIso,
    rem7d: 0.99,
    reset7dIso: resetNew7dIso,
    carbonResetIso: carbonEarlyIso
  });
  const newerSynced = mgr.syncActiveHostQuotaSnapshot({
    ok: true,
    email: 'a@example.com',
    identityVerified: true,
    fetchedAtMs: T + 1000,
    snapshot: newerSnap
  }, 'a@example.com', { nowMs: T + 1000 });
  assert.ok(newerSynced);

  const accountB = {
    accountId: 'b@example.com',
    email: 'b@example.com',
    quotaSnapshot: buildMainAndCarbonQuotaSnapshot({
      fetchedAtMs: T + 1000,
      rem5h: 0.6,
      reset5hIso,
      rem7d: 0.7,
      reset7dIso: resetNew7dIso
    })
  };

  const storeBeforeStale = mgr.loadStore();
  const intervalsBeforeStale = (storeBeforeStale.quotaIntervals || []).length;
  const ledgerCountBeforeStale = ledgerCalls.length;
  const orderBeforeStale = sortAccountsByMode(
    [storeBeforeStale.accounts['a@example.com'], accountB],
    'fastest_reset',
    T + 2000
  ).map((a) => a.email);
  assert.deepEqual(orderBeforeStale, ['a@example.com', 'b@example.com']);

  const credReadsBeforeStale = credStore.getReadCalls();
  const olderSnap = buildMainAndCarbonQuotaSnapshot({
    fetchedAtMs: T - 1000,
    rem5h: 0.6,
    reset5hIso,
    rem7d: 0.02,
    reset7dIso: resetOld7dIso,
    carbonResetIso: carbonEarlyIso
  });
  slowGate.resolve({
    ok: true,
    email: 'a@example.com',
    identityVerified: true,
    fetchedAtMs: T - 1000,
    snapshot: olderSnap
  });

  const staleRefreshRes = await slowRefreshPromise;
  assert.equal(staleRefreshRes.ok, false);
  assert.equal(staleRefreshRes.skipped, true);
  assert.equal(staleRefreshRes.stale, true);
  assert.equal(staleRefreshRes.status, 'stale_discarded');
  assert.equal(staleRefreshRes.reason, 'older_host_quota_snapshot');
  assert.equal(staleRefreshRes.lastSuccessAtMs, T + 1000);

  const storeAfterStale = mgr.loadStore();
  const recA = storeAfterStale.accounts['a@example.com'];
  assert.equal(recA.lastQuotaUpdatedAtMs, T + 1000);
  assert.equal(recA.quotaSnapshot.fetchedAtMs, T + 1000);
  const mainPool = recA.quotaSnapshot.pools.find((p) => p.poolKey === 'shared_gemini_main');
  assert.equal(mainPool.buckets.find((b) => b.windowKey === 'weekly').remainingFraction, 0.99);
  assert.equal(mainPool.buckets.find((b) => b.windowKey === '5h').remainingFraction, 0.6);
  assert.equal((storeAfterStale.quotaIntervals || []).length, intervalsBeforeStale);
  assert.equal(ledgerCalls.length, ledgerCountBeforeStale);
  assert.equal(credStore.getReadCalls(), credReadsBeforeStale);
  assert.notEqual(mgr.getAccountRefreshStatus('a@example.com').state, 'refreshing');

  const orderAfterStale = sortAccountsByMode([recA, accountB], 'fastest_reset', T + 2000).map((a) => a.email);
  assert.deepEqual(orderAfterStale, ['a@example.com', 'b@example.com']);

  const cacheStatsBeforeDirectStale = mgr.getOverviewCacheStats();
  const directStaleRes = mgr.syncActiveHostQuotaSnapshot({
    ok: true,
    email: 'a@example.com',
    identityVerified: true,
    fetchedAtMs: T - 1000,
    snapshot: olderSnap
  }, 'a@example.com', { nowMs: T - 1000 });
  assert.equal(directStaleRes, null);
  assert.equal(ledgerCalls.length, ledgerCountBeforeStale);
  assert.equal(mgr.getOverviewCacheStats().mutationEpoch, cacheStatsBeforeDirectStale.mutationEpoch);
});

test('W54-C2: 反向顺序、时间相等、缺失 fetchedAtMs 回退、余量正常下降及跨账号时间隔离均符合单调契约', async (t) => {
  const tmpDir = makeTempDir('ag-w54-c2-');
  const ledgerCalls = [];
  const origIngest = quotaLedger.ingestHostQuotaSnapshotToLedger;
  quotaLedger.ingestHostQuotaSnapshotToLedger = (normalized) => {
    ledgerCalls.push({ scope: normalized?.accountScopeKey, fetchedAtMs: normalized?.fetchedAtMs });
    return { ok: true, stubbed: true };
  };
  t.after(() => {
    quotaLedger.ingestHostQuotaSnapshotToLedger = origIngest;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const T = Date.parse('2026-12-26T00:00:00.000Z');
  const reset5hIso = new Date(T + 3600 * 1000).toISOString();
  const reset7dIso = new Date(T + 7 * 24 * 3600 * 1000).toISOString();

  const mgr = createAccountsManager({
    stateDir: tmpDir,
    agDir: tmpDir,
    credentialStore: makeMemoryCredStore('a@example.com')
  });
  mgr.addAccountWithCredential({ email: 'a@example.com', accessToken: 'ta', refreshToken: 'ra' });
  mgr.addAccountWithCredential({ email: 'b@example.com', accessToken: 'tb', refreshToken: 'rb' });

  const s1 = mgr.syncActiveHostQuotaSnapshot({
    ok: true,
    email: 'a@example.com',
    identityVerified: true,
    fetchedAtMs: T - 1000,
    snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T - 1000, rem5h: 0.8, reset5hIso, rem7d: 0.9, reset7dIso })
  }, 'a@example.com', { nowMs: T - 1000 });
  assert.ok(s1);

  const rNewer = await mgr.refreshAccountQuota('a@example.com', {
    nowMs: T,
    fetchActiveHostSnapshot: async () => ({
      ok: true,
      email: 'a@example.com',
      identityVerified: true,
      fetchedAtMs: T + 1000,
      snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 1000, rem5h: 0.7, reset5hIso, rem7d: 0.99, reset7dIso })
    })
  });
  assert.equal(rNewer.ok, true);
  assert.equal(rNewer.fetchedAtMs, T + 1000);
  assert.equal(rNewer.lastSuccessAtMs, T + 1000);
  assert.equal(mgr.loadStore().accounts['a@example.com'].lastQuotaUpdatedAtMs, T + 1000);
  assert.equal(ledgerCalls[ledgerCalls.length - 1].fetchedAtMs, T + 1000);

  const rEqual = await mgr.refreshAccountQuota('a@example.com', {
    nowMs: T + 500,
    fetchActiveHostSnapshot: async () => ({
      ok: true,
      email: 'a@example.com',
      identityVerified: true,
      fetchedAtMs: T + 1000,
      snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 1000, rem5h: 0.65, reset5hIso, rem7d: 0.88, reset7dIso })
    })
  });
  assert.equal(rEqual.ok, true);
  assert.equal(rEqual.fetchedAtMs, T + 1000);
  assert.equal(
    mgr.loadStore().accounts['a@example.com'].quotaSnapshot.pools[0].buckets[1].remainingFraction,
    0.88
  );

  const rMissingFetched = await mgr.refreshAccountQuota('a@example.com', {
    nowMs: T + 2000,
    fetchActiveHostSnapshot: async () => ({
      ok: true,
      email: 'a@example.com',
      identityVerified: true,
      snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 2000, rem5h: 0.5, reset5hIso, rem7d: 0.42, reset7dIso })
    })
  });
  assert.equal(rMissingFetched.ok, true);
  assert.equal(rMissingFetched.fetchedAtMs, T + 2000);
  assert.equal(rMissingFetched.lastSuccessAtMs, T + 2000);
  assert.equal(mgr.loadStore().accounts['a@example.com'].lastQuotaUpdatedAtMs, T + 2000);
  assert.equal(mgr.getAccountRefreshStatus('a@example.com').lastSuccessAtMs, T + 2000);
  assert.equal(ledgerCalls[ledgerCalls.length - 1].fetchedAtMs, T + 2000);
  assert.equal(
    mgr.loadStore().accounts['a@example.com'].quotaSnapshot.pools[0].buckets[1].remainingFraction,
    0.42
  );

  const sExplicitNow = mgr.syncActiveHostQuotaSnapshot({
    ok: true,
    email: 'a@example.com',
    identityVerified: true,
    fetchedAtMs: T + 9999,
    snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 2500, rem5h: 0.45, reset5hIso, rem7d: 0.4, reset7dIso })
  }, 'a@example.com', { nowMs: T + 2500 });
  assert.ok(sExplicitNow);
  assert.equal(mgr.loadStore().accounts['a@example.com'].lastQuotaUpdatedAtMs, T + 2500);

  const syncB = mgr.syncActiveHostQuotaSnapshot({
    ok: true,
    email: 'b@example.com',
    identityVerified: true,
    fetchedAtMs: T + 500,
    snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 500, rem5h: 0.9, reset5hIso, rem7d: 0.85, reset7dIso })
  }, 'b@example.com', { nowMs: T + 500 });
  assert.ok(syncB, 'A 账号的更新时间戳不得作为 B 账号的门槛');
  assert.equal(mgr.loadStore().accounts['b@example.com'].lastQuotaUpdatedAtMs, T + 500);
});

test('W54-C3: A->B、A->B->A、缓存、身份不符、切换锁错误码优先于同号过期，显式验证并发保留新状态与单飞身份且零额外直连', async (t) => {
  const tmpDir = makeTempDir('ag-w54-c3-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const T = Date.parse('2026-12-26T00:00:00.000Z');
  const reset5hIso = new Date(T + 3600 * 1000).toISOString();
  const reset7dIso = new Date(T + 7 * 24 * 3600 * 1000).toISOString();

  let hostEmail = 'a@example.com';
  let directFetchCalls = 0;
  const mgr = createAccountsManager({
    stateDir: tmpDir,
    agDir: tmpDir,
    credentialStore: makeMemoryCredStore('a@example.com'),
    getHostUserStatus: async () => ({ email: hostEmail }),
    restartLanguageServers: async () => ({ ok: true }),
    fetch: async () => {
      directFetchCalls += 1;
      throw new Error('UNEXPECTED_DIRECT_FETCH');
    }
  });
  mgr.addAccountWithCredential({ email: 'a@example.com', accessToken: 'ta', refreshToken: 'ra' });
  mgr.addAccountWithCredential({ email: 'b@example.com', accessToken: 'tb', refreshToken: 'rb' });
  mgr.syncActiveHostQuotaSnapshot({
    ok: true,
    email: 'a@example.com',
    identityVerified: true,
    fetchedAtMs: T + 5000,
    snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 5000, rem5h: 0.7, reset5hIso, rem7d: 0.8, reset7dIso })
  }, 'a@example.com', { nowMs: T + 5000 });

  {
    const gateAB = createDeferred();
    const pAB = mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 5100,
      directBackupAccountQuotaQueryEnabled: true,
      fetchActiveHostSnapshot: async () => await gateAB.promise
    });
    hostEmail = 'b@example.com';
    const sw1 = await mgr.switchActiveAccount('b@example.com', { skipTokenRefresh: true, nowMs: T + 5200 });
    assert.equal(sw1.ok, true);

    gateAB.resolve({
      ok: true,
      email: 'a@example.com',
      identityVerified: true,
      fetchedAtMs: T + 1000,
      snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 1000, rem5h: 0.1, reset5hIso, rem7d: 0.1, reset7dIso })
    });
    const resAB = await pAB;
    assert.equal(resAB.status, 'stale_discarded');
    assert.equal(resAB.reason, 'active_account_switched_during_refresh');
  }

  {
    hostEmail = 'a@example.com';
    const swBack = await mgr.switchActiveAccount('a@example.com', { skipTokenRefresh: true, nowMs: T + 5300 });
    assert.equal(swBack.ok, true);

    const gateABA = createDeferred();
    const pABA = mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 5400,
      directBackupAccountQuotaQueryEnabled: true,
      fetchActiveHostSnapshot: async () => await gateABA.promise
    });
    hostEmail = 'b@example.com';
    assert.equal((await mgr.switchActiveAccount('b@example.com', { skipTokenRefresh: true, nowMs: T + 5500 })).ok, true);
    hostEmail = 'a@example.com';
    assert.equal((await mgr.switchActiveAccount('a@example.com', { skipTokenRefresh: true, nowMs: T + 5600 })).ok, true);

    gateABA.resolve({
      ok: true,
      email: 'a@example.com',
      identityVerified: true,
      fetchedAtMs: T + 1000,
      snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 1000, rem5h: 0.2, reset5hIso, rem7d: 0.2, reset7dIso })
    });
    const resABA = await pABA;
    assert.equal(resABA.status, 'stale_discarded');
    assert.equal(resABA.reason, 'active_account_switched_during_refresh');
  }

  {
    const cachedRes = await mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 5700,
      directBackupAccountQuotaQueryEnabled: true,
      fetchActiveHostSnapshot: async () => ({
        ok: true,
        email: 'a@example.com',
        identityVerified: true,
        fromCacheOnly: true,
        fetchedAtMs: T + 1000,
        snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 1000, rem5h: 0.3, reset5hIso, rem7d: 0.3, reset7dIso })
      })
    });
    assert.equal(cachedRes.ok, false);
    assert.equal(cachedRes.status, 'cached');
  }

  {
    const mismatchRes = await mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 5800,
      directBackupAccountQuotaQueryEnabled: true,
      fetchActiveHostSnapshot: async () => ({
        ok: true,
        email: 'b@example.com',
        identityVerified: true,
        fetchedAtMs: T + 1000,
        snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 1000, rem5h: 0.3, reset5hIso, rem7d: 0.3, reset7dIso })
      })
    });
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.reason, 'account_mismatch');
    assert.equal(mismatchRes.accountIdentityMismatch, true);
  }

  {
    const lockPath = mgr.getPaths().switchLockPath;
    fs.writeFileSync(lockPath, JSON.stringify({ acquiredAtMs: Date.now(), pid: process.pid }), 'utf8');
    try {
      const lockedRes = await mgr.refreshAccountQuota('a@example.com', {
        nowMs: T + 5900,
        directBackupAccountQuotaQueryEnabled: true,
        fetchActiveHostSnapshot: async () => ({
          ok: true,
          email: 'a@example.com',
          identityVerified: true,
          fetchedAtMs: T + 1000,
          snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 1000, rem5h: 0.3, reset5hIso, rem7d: 0.3, reset7dIso })
        })
      });
      assert.equal(lockedRes.ok, false);
      assert.equal(lockedRes.status, 'blocked');
      assert.equal(lockedRes.reason, 'switch_lock_active');
      assert.equal(lockedRes.switchLocked, true);
    } finally {
      try { fs.unlinkSync(lockPath); } catch { }
    }
  }

  {
    const gateOld = createDeferred();
    const gateVerify = createDeferred();
    let fetcherCalls = 0;

    const pOld = mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 6000,
      directBackupAccountQuotaQueryEnabled: true,
      fetchActiveHostSnapshot: async () => {
        fetcherCalls += 1;
        return await gateOld.promise;
      }
    });

    const pVerify = mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 6100,
      explicitVerify: true,
      directBackupAccountQuotaQueryEnabled: true,
      fetchActiveHostSnapshot: async () => {
        fetcherCalls += 1;
        return await gateVerify.promise;
      }
    });
    assert.equal(fetcherCalls, 2);

    gateOld.resolve({
      ok: true,
      email: 'a@example.com',
      identityVerified: true,
      fetchedAtMs: T + 1000,
      snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 1000, rem5h: 0.1, reset5hIso, rem7d: 0.1, reset7dIso })
    });
    const oldRes = await pOld;
    assert.equal(oldRes.ok, false);
    assert.equal(oldRes.reason, 'older_host_quota_snapshot');
    assert.equal(
      mgr.getAccountRefreshStatus('a@example.com').state,
      'refreshing',
      '旧请求结束时不得覆写后继显式验证任务的 refreshing 状态'
    );

    const pCoalesced = mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 6200,
      fetchActiveHostSnapshot: async () => {
        fetcherCalls += 1;
        throw new Error('SHOULD_COALESCE_TO_EXPLICIT_VERIFY');
      }
    });
    assert.equal(fetcherCalls, 2, '旧请求 finally 不得误删后继显式验证的 inFlightAccountRefresh 条目');

    gateVerify.resolve({
      ok: true,
      email: 'a@example.com',
      identityVerified: true,
      fetchedAtMs: T + 7000,
      snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 7000, rem5h: 0.85, reset5hIso, rem7d: 0.92, reset7dIso })
    });
    const [verifyRes, coalescedRes] = await Promise.all([pVerify, pCoalesced]);
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.fetchedAtMs, T + 7000);
    assert.deepEqual(coalescedRes, verifyRes);
    assert.equal(mgr.getAccountRefreshStatus('a@example.com').state, 'updated');
  }

  {
    const gateNext = createDeferred();
    const pSyncThrow = mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 7100,
      fetchActiveHostSnapshot: () => {
        throw new Error('SYNC_FETCHER_BOOM');
      }
    });
    const pNext = mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 7200,
      explicitVerify: true,
      fetchActiveHostSnapshot: async () => await gateNext.promise
    });
    const syncErrRes = await pSyncThrow;
    assert.equal(syncErrRes.ok, false);
    assert.equal(syncErrRes.status, 'error');
    assert.equal(syncErrRes.reason, 'host_snapshot_failed');
    assert.match(String(syncErrRes.error || ''), /SYNC_FETCHER_BOOM/);
    assert.equal(mgr.getAccountRefreshStatus('a@example.com').state, 'refreshing');
    gateNext.resolve({
      ok: true,
      email: 'a@example.com',
      identityVerified: true,
      fetchedAtMs: T + 8000,
      snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 8000, rem5h: 0.8, reset5hIso, rem7d: 0.9, reset7dIso })
    });
    const nextRes = await pNext;
    assert.equal(nextRes.ok, true);
    assert.equal(nextRes.fetchedAtMs, T + 8000);
  }

  {
    const gateReject = createDeferred();
    const gateAfterReject = createDeferred();
    const pAsyncReject = mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 8100,
      fetchActiveHostSnapshot: async () => await gateReject.promise
    });
    const pExplicitAfterReject = mgr.refreshAccountQuota('a@example.com', {
      nowMs: T + 8200,
      explicitVerify: true,
      fetchActiveHostSnapshot: async () => await gateAfterReject.promise
    });
    gateReject.reject(new Error('ASYNC_FETCHER_BOOM'));
    const asyncErrRes = await pAsyncReject;
    assert.equal(asyncErrRes.ok, false);
    assert.equal(asyncErrRes.status, 'error');
    assert.equal(asyncErrRes.reason, 'host_snapshot_failed');
    assert.match(String(asyncErrRes.error || ''), /ASYNC_FETCHER_BOOM/);
    assert.equal(mgr.getAccountRefreshStatus('a@example.com').state, 'refreshing');
    gateAfterReject.resolve({
      ok: true,
      email: 'a@example.com',
      identityVerified: true,
      fetchedAtMs: T + 9000,
      snapshot: buildMainAndCarbonQuotaSnapshot({ fetchedAtMs: T + 9000, rem5h: 0.78, reset5hIso, rem7d: 0.88, reset7dIso })
    });
    const afterRejectRes = await pExplicitAfterReject;
    assert.equal(afterRejectRes.ok, true);
    assert.equal(afterRejectRes.fetchedAtMs, T + 9000);
  }

  assert.equal(directFetchCalls, 0, '同号旧快照与并发场景均不得触发额外直连请求');
});

test('W54-C4: 5h/7d 不同重置点在重置前 1ms/恰好重置/重置后 1ms 保持 ISO 边界缓存失效与主池周窗 60s 批次排序契约', (t) => {
  const { sortAccountsByMode, computeGeminiFastestResetSortMeta } = loadContextSettingsSortApi();
  const tmpDir = makeTempDir('ag-w54-c4-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const baseNow = Date.parse('2026-12-26T00:00:00.000Z');
  const reset5hMs = baseNow + 400;
  const reset7dMs = baseNow + 700;

  const mgr = createAccountsManager({
    stateDir: tmpDir,
    agDir: tmpDir,
    credentialStore: makeMemoryCredStore('a@example.com')
  });
  mgr.addAccountWithCredential({ email: 'a@example.com', accessToken: 'ta', refreshToken: 'ra' });
  mgr.syncActiveHostQuotaSnapshot({
    ok: true,
    email: 'a@example.com',
    identityVerified: true,
    fetchedAtMs: baseNow,
    snapshot: buildMainAndCarbonQuotaSnapshot({
      fetchedAtMs: baseNow,
      rem5h: 0.5,
      reset5hIso: new Date(reset5hMs).toISOString(),
      rem7d: 0.8,
      reset7dIso: new Date(reset7dMs).toISOString()
    })
  }, 'a@example.com', { nowMs: baseNow });

  mgr.getOverviewState({ nowMs: baseNow });
  const s0 = mgr.getOverviewCacheStats();
  assert.equal(s0.misses, 1);
  assert.equal(s0.hits, 0);

  mgr.getOverviewState({ nowMs: reset5hMs - 1 });
  const sBefore5h = mgr.getOverviewCacheStats();
  assert.equal(sBefore5h.hits, 1, '5h 重置前 1ms 应命中缓存');

  mgr.getOverviewState({ nowMs: reset5hMs });
  const sAt5h = mgr.getOverviewCacheStats();
  assert.equal(sAt5h.misses, 2, '恰好到达 5h 重置时刻必须使缓存失效');

  mgr.getOverviewState({ nowMs: reset5hMs + 1 });
  const sAfter5h = mgr.getOverviewCacheStats();
  assert.equal(sAfter5h.hits, 2);

  mgr.getOverviewState({ nowMs: reset7dMs - 1 });
  const sBefore7d = mgr.getOverviewCacheStats();
  assert.equal(sBefore7d.hits, 3, '7d 重置前 1ms 应命中缓存');

  mgr.getOverviewState({ nowMs: reset7dMs });
  const sAt7d = mgr.getOverviewCacheStats();
  assert.equal(sAt7d.misses, 3, '恰好到达 7d 重置时刻必须使缓存失效');

  mgr.getOverviewState({ nowMs: reset7dMs + 1 });
  const sAfter7d = mgr.getOverviewCacheStats();
  assert.equal(sAfter7d.hits, 4);

  const accBatchHigh7d = {
    email: 'batch-high-7d@example.com',
    quotaSnapshot: buildMainAndCarbonQuotaSnapshot({
      fetchedAtMs: baseNow,
      rem5h: 1.0,
      reset5hIso: new Date(baseNow + 2000).toISOString(),
      rem7d: 0.8,
      reset7dIso: new Date(baseNow + 10000).toISOString(),
      carbonResetIso: new Date(baseNow + 500).toISOString()
    })
  };
  const accBatchSame7dActive5h = {
    email: 'batch-same-7d-active-5h@example.com',
    quotaSnapshot: buildMainAndCarbonQuotaSnapshot({
      fetchedAtMs: baseNow,
      rem5h: 0.6,
      reset5hIso: new Date(baseNow + 4000).toISOString(),
      rem7d: 0.8,
      reset7dIso: new Date(baseNow + 35000).toISOString()
    })
  };
  const accBatchLow7d = {
    email: 'batch-low-7d@example.com',
    quotaSnapshot: buildMainAndCarbonQuotaSnapshot({
      fetchedAtMs: baseNow,
      rem5h: 0.3,
      reset5hIso: new Date(baseNow + 1000).toISOString(),
      rem7d: 0.5,
      reset7dIso: new Date(baseNow + 20000).toISOString()
    })
  };

  const highMeta = computeGeminiFastestResetSortMeta(accBatchHigh7d, baseNow);
  assert.equal(highMeta.tier, 1);
  assert.equal(highMeta.minResetMs, baseNow + 10000);

  const sortedBatch = sortAccountsByMode(
    [accBatchLow7d, accBatchHigh7d, accBatchSame7dActive5h],
    'fastest_reset',
    baseNow
  ).map((a) => a.email);
  assert.deepEqual(sortedBatch, [
    'batch-same-7d-active-5h@example.com',
    'batch-high-7d@example.com',
    'batch-low-7d@example.com'
  ]);

  const accBoundary = {
    email: 'boundary-7d@example.com',
    quotaSnapshot: buildMainAndCarbonQuotaSnapshot({
      fetchedAtMs: baseNow,
      rem5h: 0.5,
      reset5hIso: new Date(baseNow + 3600000).toISOString(),
      rem7d: 0.4,
      reset7dIso: new Date(reset7dMs).toISOString()
    })
  };
  assert.equal(computeGeminiFastestResetSortMeta(accBoundary, reset7dMs - 1).tier, 1);
  assert.equal(computeGeminiFastestResetSortMeta(accBoundary, reset7dMs).tier, 3);
  assert.equal(computeGeminiFastestResetSortMeta(accBoundary, reset7dMs + 1).tier, 3);
});

test('W54-Lexical-0-Comments: 修改与新建的全部 4 个 JS 文件词法级普通注释计数严格等于 0', () => {
  const sl = String.fromCharCode(47, 47);
  const bo = String.fromCharCode(47, 42);
  const bc = String.fromCharCode(42, 47);
  assert.equal(scanOrdinaryCommentsLexical(`const u = "https:${sl}example.com"; const r = /a\\/b/;`).length, 0);
  assert.equal(scanOrdinaryCommentsLexical(`const a = 1; ${sl} leak\n${bo} block ${bc}`).length, 2);

  const targets = [
    path.join(ROOT, 'lib', 'cloudcode-proxy.js'),
    path.join(ROOT, 'lib', 'custom-generation.js'),
    path.join(ROOT, 'lib', 'meter-accounts.js'),
    path.join(ROOT, 'tests', 'meter-w54-proxy-claude-eof-and-quota-monotonic.test.js')
  ];
  for (const filePath of targets) {
    const hits = scanOrdinaryCommentsLexical(fs.readFileSync(filePath, 'utf8'));
    assert.deepEqual(hits, [], `${path.relative(ROOT, filePath)} 存在词法级普通注释残留`);
  }
});
