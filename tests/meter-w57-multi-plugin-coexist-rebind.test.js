'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { pathToFileURL } = require('node:url');

const {
  createCloudCodeContextProxy,
  detectCoexistingNativePlugins,
  DEFAULT_BIND_ECHO_GRACE_MS,
  DEFAULT_BOOT_SETTLE_REBIND_MS,
  DEFAULT_COEXIST_TRAFFIC_STALE_AFTER_MS
} = require('../lib/cloudcode-proxy');
const {
  filterOwnedCdpPages,
  reinjectMissingCdpPagesIfNeeded,
  DESKTOP_PANEL_MISSING_FALLBACK_AFTER_MS
} = require('../lib/live-host');
const { savePluginSettings } = require('../lib/meter-collector');

const ROOT = path.resolve(__dirname, '..');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    try { server.closeAllConnections?.(); } catch { }
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function sendHttpPost(baseUrl, reqPath, body = '{}', extraHeaders = {}) {
  const parsed = new URL(reqPath, baseUrl);
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: Number(parsed.port) || 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
        ...extraHeaders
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

function createFakeOfficialUpstream({ onStreamGenerate = null } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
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
            maxTokens: 1200000,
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
  return { server, seen };
}

function extractCheckpointerLimit(modelsJsonText) {
  const parsed = JSON.parse(modelsJsonText);
  const raw = parsed.models['gemini-neon'].modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue;
  return JSON.parse(raw).max_token_limit;
}

function scanOrdinaryJsComments(source) {
  const comments = [];
  const len = source.length;
  const regexAllowedKeywords = new Set([
    'return', 'throw', 'case', 'in', 'instanceof', 'typeof',
    'void', 'delete', 'new', 'of', 'yield', 'await', 'else', 'do'
  ]);
  const regexAllowedPunct = new Set([
    '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '=>'
  ]);
  const templateBraceDepthStack = [];
  let state = 'code';
  let quoteChar = '';
  let inRegexCharClass = false;
  let lastTokenType = 'start';
  let lastTokenValue = '';
  let line = 1;
  let i = 0;

  if (source.startsWith('#!')) {
    while (i < len && source[i] !== '\n') i += 1;
  }

  const canStartRegex = () => {
    if (lastTokenType === 'start') return true;
    if (lastTokenType === 'keyword') return regexAllowedKeywords.has(lastTokenValue);
    if (lastTokenType === 'punct') return regexAllowedPunct.has(lastTokenValue);
    return false;
  };

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (state === 'string') {
      if (ch === '\\') {
        if (next === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '\n') line += 1;
      if (ch === quoteChar) {
        state = 'code';
        lastTokenType = 'literal';
        lastTokenValue = 'string';
      }
      i += 1;
      continue;
    }

    if (state === 'template') {
      if (ch === '\\') {
        if (next === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '$' && next === '{') {
        templateBraceDepthStack.push(0);
        state = 'code';
        lastTokenType = 'punct';
        lastTokenValue = '{';
        i += 2;
        continue;
      }
      if (ch === '`') {
        state = 'code';
        lastTokenType = 'literal';
        lastTokenValue = 'template';
        i += 1;
        continue;
      }
      if (ch === '\n') line += 1;
      i += 1;
      continue;
    }

    if (state === 'regex') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '[') {
        inRegexCharClass = true;
        i += 1;
        continue;
      }
      if (ch === ']') {
        inRegexCharClass = false;
        i += 1;
        continue;
      }
      if (ch === '/' && !inRegexCharClass) {
        i += 1;
        while (i < len && /[a-z]/i.test(source[i])) i += 1;
        state = 'code';
        lastTokenType = 'literal';
        lastTokenValue = 'regex';
        continue;
      }
      if (ch === '\n') line += 1;
      i += 1;
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      const startLine = line;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      comments.push({ kind: 'line', line: startLine });
      continue;
    }

    if (ch === '/' && next === '*') {
      const startLine = line;
      const isJsDoc = source[i + 2] === '*';
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      comments.push({ kind: isJsDoc ? 'jsdoc' : 'block', line: startLine });
      continue;
    }

    if (ch === '\'' || ch === '"') {
      state = 'string';
      quoteChar = ch;
      i += 1;
      continue;
    }

    if (ch === '`') {
      state = 'template';
      i += 1;
      continue;
    }

    if (ch === '/') {
      if (canStartRegex()) {
        state = 'regex';
        inRegexCharClass = false;
        i += 1;
        continue;
      }
      lastTokenType = 'punct';
      lastTokenValue = next === '=' ? '=' : '/';
      i += next === '=' ? 2 : 1;
      continue;
    }

    if (ch === '{') {
      if (templateBraceDepthStack.length > 0) {
        templateBraceDepthStack[templateBraceDepthStack.length - 1] += 1;
      }
      lastTokenType = 'punct';
      lastTokenValue = '{';
      i += 1;
      continue;
    }

    if (ch === '}') {
      if (templateBraceDepthStack.length > 0) {
        const top = templateBraceDepthStack[templateBraceDepthStack.length - 1];
        if (top === 0) {
          templateBraceDepthStack.pop();
          state = 'template';
          i += 1;
          continue;
        }
        templateBraceDepthStack[templateBraceDepthStack.length - 1] = top - 1;
      }
      lastTokenType = 'punct';
      lastTokenValue = '}';
      i += 1;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_$]/.test(source[end])) end += 1;
      const word = source.slice(i, end);
      lastTokenType = regexAllowedKeywords.has(word) ? 'keyword' : 'ident';
      lastTokenValue = word;
      i = end;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[0-9a-fA-FxXoObBn._eE+-]/.test(source[end])) {
        if ((source[end] === '+' || source[end] === '-') && !/[eE]/.test(source[end - 1])) break;
        end += 1;
      }
      lastTokenType = 'literal';
      lastTokenValue = 'number';
      i = end;
      continue;
    }

    if (ch === '=' && next === '>') {
      lastTokenType = 'punct';
      lastTokenValue = '=>';
      i += 2;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      lastTokenType = 'postfix';
      lastTokenValue = ch + next;
      i += 2;
      continue;
    }
    if (
      (ch === '&' && next === '&')
      || (ch === '|' && next === '|')
      || (ch === '?' && next === '?')
      || (ch === '=' && next === '=')
      || (ch === '!' && next === '=')
      || (ch === '<' && next === '=')
      || (ch === '>' && next === '=')
    ) {
      lastTokenType = 'punct';
      lastTokenValue = ch;
      i += 2;
      continue;
    }

    lastTokenType = 'punct';
    lastTokenValue = ch;
    i += 1;
  }

  return comments;
}

test('A-1: 默认 15s 冷却下启动头 15 秒内宿主 loadCodeAssist 重置 10/10 自动自愈且屏蔽短回声防循环', async () => {
  assert.equal(DEFAULT_BIND_ECHO_GRACE_MS, 1000);
  const { server: officialUpstream } = createFakeOfficialUpstream();
  await new Promise((r) => officialUpstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${officialUpstream.address().port}`;

  try {
    {
      let lsEndpoint = upstreamUrl;
      let setCalls = 0;
      const api = {
        origin: 'http://127.0.0.1:65100',
        async rpc(method, payload) {
          if (method === 'SetCloudCodeURL') {
            setCalls += 1;
            lsEndpoint = payload.url;
          }
          return { ok: true };
        }
      };
      const proxy = createCloudCodeContextProxy({
        upstreamUrl,
        allowLoopbackUpstreamForTest: true,
        proxyOptions: { _env: {} },
        autoRebind: true,
        postAuthRebindDelayMs: 60,
        bootSettleRebindMs: 0
      });
      try {
        const boot = await proxy.startBootRestore({
          overrides: { '*': 1000000 },
          autoRebind: true,
          syncLs: true,
          rpcOptions: { api }
        }).promise;
        assert.equal(boot.ok, true);
        assert.equal(setCalls, 1);

        const echoRes = await sendHttpPost(lsEndpoint, '/v1internal:loadCodeAssist', '{}');
        assert.equal(echoRes.status, 200);
        await sleep(120);
        assert.equal(setCalls, 1, '默认 1000ms 短回声窗内孤立 loadCodeAssist 不得触发重绑');

        await sleep(980);
        const hostResetRes = await sendHttpPost(lsEndpoint, '/v1internal:loadCodeAssist', '{}');
        assert.equal(hostResetRes.status, 200);
        lsEndpoint = upstreamUrl;

        const deadline = Date.now() + 2000;
        while (setCalls < 2 && Date.now() < deadline) await sleep(15);
        assert.equal(setCalls, 2, '默认 15s 冷却下 t=1.1s 宿主 loadCodeAssist 重置必须自动重绑 1 次');
        assert.equal(lsEndpoint, boot.localUrl);
        assert.equal(proxy.getStatus().autoRebindCount, 1);

        const postEcho = await sendHttpPost(lsEndpoint, '/v1internal:loadCodeAssist', '{}');
        assert.equal(postEcho.status, 200);
        await sleep(150);
        assert.equal(setCalls, 2, '自动重绑后的回声在 15s 冷却窗内不得引发二次自激循环');

        const modelsRes = await sendHttpPost(lsEndpoint, '/v1internal:fetchAvailableModels', '{}');
        assert.equal(extractCheckpointerLimit(modelsRes.body), '1000000');
      } finally {
        await proxy.stop({ restoreUpstream: false });
      }
    }

    for (let round = 1; round <= 10; round += 1) {
      let lsEndpoint = upstreamUrl;
      let setCalls = 0;
      const api = {
        origin: `http://127.0.0.1:${65110 + round}`,
        async rpc(method, payload) {
          if (method === 'SetCloudCodeURL') {
            setCalls += 1;
            lsEndpoint = payload.url;
          }
          return { ok: true };
        }
      };
      const proxy = createCloudCodeContextProxy({
        upstreamUrl,
        allowLoopbackUpstreamForTest: true,
        proxyOptions: { _env: {} },
        autoRebind: true,
        postAuthRebindDelayMs: 25,
        postAuthRebindCooldownMs: 15000,
        bindEchoGraceMs: 40,
        bootSettleRebindMs: 0
      });
      try {
        const boot = await proxy.startBootRestore({
          overrides: { '*': 1000000 },
          autoRebind: true,
          syncLs: true,
          rpcOptions: { api }
        }).promise;
        assert.equal(boot.ok, true);
        assert.equal(setCalls, 1);

        const echoRes = await sendHttpPost(lsEndpoint, '/v1internal:loadCodeAssist', '{}');
        assert.equal(echoRes.status, 200);
        await sleep(55);
        assert.equal(setCalls, 1, `第 ${round} 轮短回声窗内不得重绑`);

        const resetRes = await sendHttpPost(lsEndpoint, '/v1internal:loadCodeAssist', '{}');
        assert.equal(resetRes.status, 200);
        lsEndpoint = upstreamUrl;

        const deadline = Date.now() + 1500;
        while (setCalls < 2 && Date.now() < deadline) await sleep(10);
        assert.equal(setCalls, 2, `第 ${round} 轮启动头 15s 窗口内宿主重置应自动重绑 1 次`);
        assert.equal(lsEndpoint, boot.localUrl);

        await sleep(60);
        const postEcho = await sendHttpPost(lsEndpoint, '/v1internal:loadCodeAssist', '{}');
        assert.equal(postEcho.status, 200);
        await sleep(60);
        assert.equal(setCalls, 2, `第 ${round} 轮重绑后不得产生二次自激循环`);
        assert.equal(proxy.getStatus().autoRebindCount, 1);

        const modelsRes = await sendHttpPost(lsEndpoint, '/v1internal:fetchAvailableModels', '{}');
        assert.equal(extractCheckpointerLimit(modelsRes.body), '1000000');
      } finally {
        await proxy.stop({ restoreUpstream: false });
      }
    }
  } finally {
    await closeServer(officialUpstream);
  }
});

test('A-2: 启动期外部 agy usage 旁路冲刷经单次复核 10/10 自愈（0 额外 GetUserStatus），有真实流量时 0 额外 RPC', async () => {
  assert.equal(DEFAULT_BOOT_SETTLE_REBIND_MS, 8000);
  const { server: officialUpstream } = createFakeOfficialUpstream();
  await new Promise((r) => officialUpstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${officialUpstream.address().port}`;

  try {
    for (let round = 1; round <= 10; round += 1) {
      let lsEndpoint = upstreamUrl;
      let setCalls = 0;
      let getUserStatusCalls = 0;
      const api = {
        origin: `http://127.0.0.1:${65200 + round}`,
        async rpc(method, payload) {
          if (method === 'SetCloudCodeURL') {
            setCalls += 1;
            lsEndpoint = payload.url;
          } else if (method === 'GetUserStatus') {
            getUserStatusCalls += 1;
            await sendHttpPost(lsEndpoint, '/v1internal:fetchAvailableModels', '{}');
          }
          return { ok: true };
        }
      };
      const proxy = createCloudCodeContextProxy({
        upstreamUrl,
        allowLoopbackUpstreamForTest: true,
        proxyOptions: { _env: {} },
        autoRebind: true,
        bindEchoGraceMs: 40,
        bootSettleRebindMs: 65,
        customModels: {
          enabled: true,
          providers: [{
            id: 'coexist-demo',
            baseUrl: 'https://example.org/v1',
            protocol: 'responses',
            apiKey: 'demo-key',
            models: [{ slot: 1610, id: 'demo-model' }]
          }]
        }
      });
      try {
        const boot = await proxy.startBootRestore({
          overrides: { '*': 1000000 },
          autoRebind: true,
          syncLs: true,
          rpcOptions: { api }
        }).promise;
        assert.equal(boot.ok, true);
        const bootSetCalls = setCalls;
        const bootUserStatusCalls = getUserStatusCalls;
        assert.equal(bootUserStatusCalls, 1);
        assert.equal(proxy.getStatus().customModels.some((m) => m.enabled && m.catalogReady), true);

        lsEndpoint = upstreamUrl;

        const deadline = Date.now() + 1500;
        while (setCalls <= bootSetCalls && Date.now() < deadline) await sleep(10);
        assert.equal(setCalls, bootSetCalls + 1, `第 ${round} 轮稳定期应且仅应单次补绑恢复`);
        assert.equal(getUserStatusCalls, bootUserStatusCalls, `第 ${round} 轮稳定期补绑 GetUserStatus 额外调用必须为 0`);
        assert.equal(lsEndpoint, boot.localUrl);

        const modelsRes = await sendHttpPost(lsEndpoint, '/v1internal:fetchAvailableModels', '{}');
        assert.equal(extractCheckpointerLimit(modelsRes.body), '1000000');
      } finally {
        await proxy.stop({ restoreUpstream: false });
      }
    }

    let setCallsWithTraffic = 0;
    const apiWithTraffic = {
      origin: 'http://127.0.0.1:65250',
      async rpc(method) {
        if (method === 'SetCloudCodeURL') setCallsWithTraffic += 1;
        return { ok: true };
      }
    };
    const proxyWithTraffic = createCloudCodeContextProxy({
      upstreamUrl,
      allowLoopbackUpstreamForTest: true,
      proxyOptions: { _env: {} },
      autoRebind: true,
      bindEchoGraceMs: 25,
      bootSettleRebindMs: 90
    });
    try {
      const boot = await proxyWithTraffic.startBootRestore({
        overrides: { '*': 1000000 },
        autoRebind: true,
        syncLs: true,
        rpcOptions: { api: apiWithTraffic }
      }).promise;
      assert.equal(boot.ok, true);
      assert.equal(setCallsWithTraffic, 1);

      await sleep(35);
      const realRes = await sendHttpPost(boot.localUrl, '/v1internal:fetchAvailableModels', '{}');
      assert.equal(realRes.status, 200);

      await sleep(110);
      assert.equal(setCallsWithTraffic, 1, '启动稳定期内已有真实非回声流量时，额外 SetCloudCodeURL 次数必须为 0');
    } finally {
      await proxyWithTraffic.stop({ restoreUpstream: false });
    }
  } finally {
    await closeServer(officialUpstream);
  }
});

test('A-3: 共存原生插件检测 45s 基线与指数退避，活跃 SSE 流式生成期间 0 次打断且完结后即刻恢复', async () => {
  assert.equal(DEFAULT_COEXIST_TRAFFIC_STALE_AFTER_MS, 45 * 1000);
  assert.equal(detectCoexistingNativePlugins(), false, '隔离测试态未显式传目录时默认必须返回 false');

  const tmpPlugins = makeTmpDir('ag-w57-plugins-');
  const { server: officialUpstream } = createFakeOfficialUpstream();
  await new Promise((r) => officialUpstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${officialUpstream.address().port}`;

  const origNow = Date.now;
  try {
    fs.mkdirSync(path.join(tmpPlugins, 'context-viewer'), { recursive: true });
    fs.mkdirSync(path.join(tmpPlugins, '.hidden-tmp'), { recursive: true });
    assert.equal(detectCoexistingNativePlugins({ pluginsDir: tmpPlugins, force: true }), false);

    fs.mkdirSync(path.join(tmpPlugins, 'agy-dart'), { recursive: true });
    assert.equal(detectCoexistingNativePlugins({ pluginsDir: tmpPlugins, force: true }), true);

    let virtualNow = origNow();
    Date.now = () => virtualNow;

    let setCalls = 0;
    const api = {
      origin: 'http://127.0.0.1:65301',
      async rpc(method) {
        if (method === 'SetCloudCodeURL') setCalls += 1;
        return { ok: true };
      }
    };
    const proxy = createCloudCodeContextProxy({
      upstreamUrl,
      allowLoopbackUpstreamForTest: true,
      proxyOptions: { _env: {} },
      autoRebind: true,
      pluginsDir: tmpPlugins,
      bootSettleRebindMs: 0
    });
    try {
      const started = await proxy.applyConfig({
        enabled: true,
        overrides: { '*': 1000000 },
        syncLs: true,
        skipProbe: true,
        rpcOptions: { api }
      });
      assert.equal(started.ok, true);
      assert.equal(setCalls, 1);

      virtualNow += 44999;
      const before1x = await proxy.ensureLanguageServerBound({ api, minIntervalMs: 0 });
      assert.equal(before1x.rebound, false);
      assert.equal(before1x.coexistDetected, true);

      virtualNow += 1;
      const at1x = await proxy.ensureLanguageServerBound({ api, minIntervalMs: 0 });
      assert.equal(at1x.rebound, true);
      assert.equal(at1x.trafficStale, true);
      assert.equal(setCalls, 2);

      virtualNow += 89999;
      const before2x = await proxy.ensureLanguageServerBound({ api, minIntervalMs: 0 });
      assert.equal(before2x.rebound, false, '持续空闲第 2 轮必须执行 2x (90s) 退避');

      virtualNow += 1;
      const at2x = await proxy.ensureLanguageServerBound({ api, minIntervalMs: 0 });
      assert.equal(at2x.rebound, true);
      assert.equal(setCalls, 3);

      virtualNow += 179999;
      const before4x = await proxy.ensureLanguageServerBound({ api, minIntervalMs: 0 });
      assert.equal(before4x.rebound, false, '持续空闲第 3 轮必须执行 4x (180s) 退避');

      virtualNow += 1;
      const at4x = await proxy.ensureLanguageServerBound({ api, minIntervalMs: 0 });
      assert.equal(at4x.rebound, true);
      assert.equal(setCalls, 4);

      virtualNow += 359999;
      const before8x = await proxy.ensureLanguageServerBound({ api, minIntervalMs: 0 });
      assert.equal(before8x.rebound, false, '持续空闲第 4 轮必须执行 8x (360s) 退避');

      virtualNow += 1;
      const at8x = await proxy.ensureLanguageServerBound({ api, minIntervalMs: 0 });
      assert.equal(at8x.rebound, true);
      assert.equal(setCalls, 5);

      virtualNow += 2000;
      const realReq = await sendHttpPost(started.localUrl, '/v1internal:generateContent', '{}');
      assert.equal(realReq.status, 200);
      virtualNow += 45000;
      const resetTo1x = await proxy.ensureLanguageServerBound({ api, minIntervalMs: 0 });
      assert.equal(resetTo1x.rebound, true, '产生真实请求流量后应恢复 45s 1x 基线');
      assert.equal(setCalls, 6);
    } finally {
      Date.now = origNow;
      await proxy.stop({ restoreUpstream: false });
    }

    let releaseStream = null;
    let streamStartedResolve = null;
    const streamStarted = new Promise((r) => { streamStartedResolve = r; });
    const { server: streamUpstream } = createFakeOfficialUpstream({
      onStreamGenerate: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"delta":"chunk-1"}\n\n');
        streamStartedResolve();
        releaseStream = () => {
          res.end('data: {"done":true}\n\n');
        };
      }
    });
    await new Promise((r) => streamUpstream.listen(0, '127.0.0.1', r));
    const streamUpstreamUrl = `http://127.0.0.1:${streamUpstream.address().port}`;
    let lsEndpoint = streamUpstreamUrl;
    let streamSetCalls = 0;
    const streamApi = {
      origin: 'http://127.0.0.1:65302',
      async rpc(method, payload) {
        if (method === 'SetCloudCodeURL') {
          streamSetCalls += 1;
          lsEndpoint = payload.url;
        }
        return { ok: true };
      }
    };
    const streamProxy = createCloudCodeContextProxy({
      upstreamUrl: streamUpstreamUrl,
      allowLoopbackUpstreamForTest: true,
      proxyOptions: { _env: {} },
      autoRebind: true,
      postAuthRebindDelayMs: 25,
      postAuthRebindCooldownMs: 15000,
      bindEchoGraceMs: 20,
      bootSettleRebindMs: 0,
      coexistingPluginsDetected: true
    });
    try {
      const started = await streamProxy.applyConfig({
        enabled: true,
        overrides: { '*': 1000000 },
        syncLs: true,
        skipProbe: true,
        rpcOptions: { api: streamApi }
      });
      assert.equal(started.ok, true);
      assert.equal(streamSetCalls, 1);

      await sleep(30);
      const streamPromise = sendHttpPost(started.localUrl, '/v1internal:streamGenerateContent', '{}');
      await streamStarted;

      lsEndpoint = streamUpstreamUrl;
      await sleep(15);
      const duringStreamStale = await streamProxy.ensureLanguageServerBound({
        api: streamApi,
        minIntervalMs: 0,
        trafficStaleAfterMs: 1
      });
      assert.equal(duringStreamStale.rebound, false, 'SSE 流式进行中不得因外部旁路冲刷中途重绑');

      const lcaDuringStream = await sendHttpPost(started.localUrl, '/v1internal:loadCodeAssist', '{}');
      assert.equal(lcaDuringStream.status, 200);
      await sleep(60);
      assert.equal(streamSetCalls, 1, 'SSE 流式完结前 SetCloudCodeURL 额外调用次数必须严格为 0');

      releaseStream();
      const streamRes = await streamPromise;
      assert.equal(streamRes.status, 200);
      assert.ok(streamRes.body.includes('"done":true'));

      const deadline = Date.now() + 1500;
      while (streamSetCalls < 2 && Date.now() < deadline) await sleep(10);
      assert.ok(streamSetCalls >= 2, 'SSE 流式完结后应立即补绑恢复');
      assert.equal(lsEndpoint, started.localUrl);

      const modelsAfter = await sendHttpPost(lsEndpoint, '/v1internal:fetchAvailableModels', '{}');
      assert.equal(extractCheckpointerLimit(modelsAfter.body), '1000000');
    } finally {
      try { releaseStream?.(); } catch { }
      await streamProxy.stop({ restoreUpstream: false });
      await closeServer(streamUpstream);
    }
  } finally {
    Date.now = origNow;
    await closeServer(officialUpstream);
    fs.rmSync(tmpPlugins, { recursive: true, force: true });
  }
});

test('A-4 & A-5: 第三方面板占据 Aux Pane 时 0ms 挂载，桌面无面板 2.5s 快速回退，多实例与 HTTP 20s 契约不退化', async () => {
  assert.equal(DESKTOP_PANEL_MISSING_FALLBACK_AFTER_MS, 2500);

  const wbMain = {
    id: 'wb-main',
    type: 'page',
    url: 'vscode-file://vscode-app/c:/Program%20Files/Antigravity/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:59059/devtools/page/wb-main'
  };
  const thirdPartyPanel = {
    id: 'tp-dart',
    type: 'iframe',
    url: 'plugin://agy-dart--panel-51234/?entrypoint=aux',
    webSocketDebuggerUrl: 'ws://127.0.0.1:59059/devtools/page/tp-dart'
  };

  for (let round = 1; round <= 10; round += 1) {
    const state = { firstMissingPanelAt: null };
    const withState = filterOwnedCdpPages([wbMain], {
      ownedLsAddress: '127.0.0.1:58212',
      ownedWebPort: 58210,
      allTargets: [wbMain, thirdPartyPanel],
      cdpPort: 59059,
      panelFallbackState: state,
      now: () => 100000
    });
    assert.deepEqual(withState.map((p) => p.id), ['wb-main'], `第 ${round} 轮应 0ms 即刻返回主工作台页面`);
    assert.equal(state.firstMissingPanelAt, null);

    const withoutState = filterOwnedCdpPages([wbMain], {
      ownedLsAddress: '127.0.0.1:58212',
      ownedWebPort: 58210,
      allTargets: [wbMain, thirdPartyPanel],
      cdpPort: 59059
    });
    assert.deepEqual(withoutState.map((p) => p.id), ['wb-main'], `第 ${round} 轮不传 panelFallbackState 也应 0ms 即刻返回`);
  }

  {
    const fileWb = {
      id: 'wb-file',
      type: 'page',
      url: 'file:///Applications/Antigravity.app/Contents/Resources/app/workbench.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:59059/devtools/page/wb-file'
    };
    const state = { firstMissingPanelAt: null };
    let now = 200000;
    const runDesktop = () => filterOwnedCdpPages([wbMain, fileWb], {
      ownedLsAddress: '127.0.0.1:58212',
      ownedWebPort: 58210,
      allTargets: [wbMain, fileWb],
      cdpPort: 59059,
      panelFallbackState: state,
      now: () => now
    });
    assert.deepEqual(runDesktop(), []);
    now += 2499;
    assert.deepEqual(runDesktop(), []);
    now += 1;
    assert.deepEqual(runDesktop().map((p) => p.id), ['wb-main', 'wb-file']);
  }

  const foreignOwnPanel = {
    id: 'own-foreign',
    type: 'iframe',
    url: 'plugin://context-viewer--panel-59999/?token=other',
    webSocketDebuggerUrl: 'ws://127.0.0.1:60059/devtools/page/own-foreign'
  };
  for (let round = 1; round <= 10; round += 1) {
    const blocked = filterOwnedCdpPages([wbMain], {
      ownedLsAddress: '127.0.0.1:58212',
      ownedWebPort: 58210,
      allTargets: [wbMain, thirdPartyPanel, foreignOwnPanel],
      cdpPort: 59059,
      panelFallbackState: { firstMissingPanelAt: null },
      now: () => 300000 + round * 10000
    });
    assert.deepEqual(blocked, [], `第 ${round} 轮存在其他实例本插件面板时必须严格返回空数组`);
  }

  const wbPort1 = {
    id: 'wb-9301',
    type: 'page',
    url: 'vscode-file://vscode-app/workbench.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9301/devtools/page/wb-9301'
  };
  const wbPort2 = {
    id: 'wb-9302',
    type: 'page',
    url: 'vscode-file://vscode-app/workbench.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9302/devtools/page/wb-9302'
  };
  const tpPort1 = {
    id: 'tp-9301',
    type: 'iframe',
    url: 'plugin://agy-dart--panel-51234/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9301/devtools/page/tp-9301'
  };
  for (let round = 1; round <= 10; round += 1) {
    const matched = filterOwnedCdpPages([wbPort1, wbPort2], {
      ownedLsAddress: '127.0.0.1:58212',
      ownedWebPort: 58210,
      allTargets: [wbPort1, wbPort2, tpPort1],
      cdpPort: 9301
    });
    assert.deepEqual(matched.map((p) => p.id), ['wb-9301'], `第 ${round} 轮双 wsPort 快照严格仅返回同 wsPort 页面`);
  }

  {
    const httpPage = {
      id: 'http-win',
      type: 'page',
      url: 'https://127.0.0.1:59061/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:59059/devtools/page/http-win'
    };
    const state = { firstMissingPanelAt: null };
    let now = 400000;
    const runHttp = () => filterOwnedCdpPages([httpPage], {
      ownedLsAddress: '127.0.0.1:58212',
      ownedWebPort: 58210,
      allTargets: [httpPage],
      cdpPort: 59059,
      panelFallbackState: state,
      now: () => now
    });
    assert.deepEqual(runHttp(), []);
    now += 19999;
    assert.deepEqual(runHttp(), []);
    now += 1;
    assert.deepEqual(runHttp().map((p) => p.id), ['http-win']);
  }

  const tmpState = makeTmpDir('ag-w57-reinject-');
  try {
    let injectCount = 0;
    const out = await reinjectMissingCdpPagesIfNeeded(
      {
        cdpPortAlive: true,
        port: 59059,
        pages: [wbMain],
        allTargets: [wbMain, thirdPartyPanel]
      },
      { port: 44100, pid: process.pid, token: 'tok-a4', version: '1.1.92' },
      {
        stateDir: tmpState,
        _ignoreWatchLock: true,
        reverifyIntervalMs: 0,
        ownedLsAddress: '127.0.0.1:58212',
        ownedWebPort: 58210,
        panelFallbackState: { firstMissingPanelAt: null },
        _createCdpClient: async () => ({
          async evaluateValue() { return { mounted: false }; },
          close() {}
        }),
        _hotInject: async (opts) => {
          injectCount += opts.targetPages.length;
          return { ok: true, injectedCount: opts.targetPages.length, failedCount: 0 };
        },
        _probeOwnerHealth: async () => true
      }
    );
    assert.equal(out.reinjected, true);
    assert.equal(injectCount, 1);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('A-6: mcp-entry.mjs 测试态硬门禁阻断派生、5 并发原子唤醒锁仅触发 1 次且 30s 租约容忍生效', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'sidecars', 'panel', 'mcp-entry.mjs')).href);
  const tmpState = makeTmpDir('ag-w57-mcp-wake-');
  try {
    assert.equal(mod.shouldBlockSidecarAutoWake({ AG_METER_TEST_MODE: '1' }), true);
    assert.equal(mod.shouldBlockSidecarAutoWake({ NODE_ENV: 'test' }), true);
    assert.equal(mod.shouldBlockSidecarAutoWake({ NODE_TEST_CONTEXT: '1' }), true);
    assert.equal(mod.shouldBlockSidecarAutoWake({ AG_SIDECAR_DISABLE_AUTO_WAKE: '1' }, { allowSpawnInTest: true, spawnFn: () => ({}) }), true);
    assert.equal(mod.shouldBlockSidecarAutoWake({}, { stateDir: tmpState }), true);
    assert.equal(mod.shouldBlockSidecarAutoWake({}, { stateDir: tmpState, allowSpawnInTest: true }), true);

    let blockedSpawnCount = 0;
    const blockedRes = mod.tryWakeSidecarIfNeeded({
      env: { AG_METER_TEST_MODE: '1' },
      stateDir: tmpState,
      spawnFn: () => {
        blockedSpawnCount += 1;
        return { pid: 12345, unref() {} };
      }
    });
    assert.equal(blockedRes.woke, false);
    assert.equal(blockedRes.reason, 'blocked_in_test_or_disabled');
    assert.equal(blockedSpawnCount, 0);

    const leasePath = path.join(tmpState, '.sidecar-lease.json');
    const baseNow = 1_700_000_000_000;
    fs.writeFileSync(leasePath, JSON.stringify({
      role: 'sidecar',
      pid: 987654,
      updatedAtMs: baseNow - 20_000
    }), 'utf8');
    assert.equal(mod.isSidecarLeaseActive({ leasePath, nowMs: baseNow, isAliveFn: () => true }), false, '默认 12s TTL 保持向后兼容');
    assert.equal(mod.isSidecarLeaseActive({ leasePath, nowMs: baseNow, isAliveFn: () => true, ttlMs: mod.MCP_WAKE_LEASE_TTL_MS }), true);

    let leaseActiveSpawnCount = 0;
    const skipRes = mod.tryWakeSidecarIfNeeded({
      env: { AG_METER_TEST_MODE: '1' },
      stateDir: tmpState,
      leasePath,
      now: () => baseNow,
      isAliveFn: () => true,
      allowSpawnInTest: true,
      spawnFn: () => {
        leaseActiveSpawnCount += 1;
        return { pid: 22222, unref() {} };
      }
    });
    assert.equal(skipRes.woke, false);
    assert.equal(skipRes.reason, 'lease_active');
    assert.equal(leaseActiveSpawnCount, 0, 'age=20s (<30s) 且 PID 存活时不得重复派生');

    fs.unlinkSync(leasePath);
    const spawnCalls = [];
    const results = await Promise.all(Array.from({ length: 5 }, (_, idx) => Promise.resolve().then(() => mod.tryWakeSidecarIfNeeded({
      env: {
        AG_METER_TEST_MODE: '1',
        ANTIGRAVITY_SIDECAR_WEB_PORT: '58888',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:58889',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-token'
      },
      stateDir: tmpState,
      leasePath,
      now: () => baseNow + idx,
      parentPid: 43210,
      isAliveFn: () => false,
      allowSpawnInTest: true,
      spawnFn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return { pid: 55501, unref() {} };
      }
    }))));

    assert.equal(spawnCalls.length, 1, '5 个并发 mcp-entry 实例面对缺失租约仅可触发 1 次 spawnFn');
    assert.equal(results.filter((r) => r.woke).length, 1);
    assert.equal(results.filter((r) => r.reason === 'wake_lock_busy').length, 4);
    assert.equal(spawnCalls[0].cmd, process.execPath);
    assert.ok(spawnCalls[0].args[0].endsWith(path.join('sidecars', 'panel', 'main.mjs')));
    assert.ok(spawnCalls[0].args.includes('--spawned-by-mcp'));
    assert.ok(spawnCalls[0].args.includes('--parent-mcp-pid=43210'));
    assert.equal(spawnCalls[0].opts.detached, true);
    assert.equal(spawnCalls[0].opts.stdio, 'ignore');
    assert.equal(spawnCalls[0].opts.windowsHide, true);
    assert.equal(spawnCalls[0].opts.env.ANTIGRAVITY_SIDECAR_WEB_PORT, undefined);
    assert.equal(spawnCalls[0].opts.env.ANTIGRAVITY_LS_ADDRESS, undefined);
    assert.equal(spawnCalls[0].opts.env.ANTIGRAVITY_CSRF_TOKEN, undefined);

    const transportDir = makeTmpDir('ag-w57-mcp-transport-');
    try {
      const input = new PassThrough();
      let written = '';
      const output = new Writable({
        write(chunk, _enc, cb) {
          written += chunk.toString('utf8');
          cb();
        }
      });
      let transportSpawns = 0;
      const transport = mod.createMcpEntryTransport({
        input,
        output,
        env: { AG_METER_TEST_MODE: '1' },
        stateDir: transportDir,
        autoWakeSidecar: true,
        wakeOnStart: false,
        wakeInitialDelayMs: 35,
        allowSpawnInTest: true,
        spawnFn: () => {
          transportSpawns += 1;
          return { pid: 55502, unref() {} };
        }
      });
      try {
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })}\n`);
        await sleep(10);
        assert.equal(transportSpawns, 0, '启动礼让窗未到期前不得抢跑派生');
        await sleep(55);
        assert.equal(transportSpawns, 1, '礼让窗到期后应自动唤醒 1 次');
        assert.ok(written.includes('"protocolVersion":"2025-11-25"'));
      } finally {
        transport.destroy();
      }
    } finally {
      fs.rmSync(transportDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('A-7: 独立唤醒 main.mjs 无环境变量绕开无关 HTTP 预览页 10/10 绑定 LS，重启换端口保活，客户端全退自动清理', async () => {
  const mainMod = await import(pathToFileURL(path.join(ROOT, 'sidecars', 'panel', 'main.mjs')).href);
  const { server: officialUpstream } = createFakeOfficialUpstream();
  await new Promise((r) => officialUpstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${officialUpstream.address().port}`;

  const previewSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>unrelated local preview</body></html>');
  });
  await new Promise((r) => previewSrv.listen(0, '127.0.0.1', r));
  const previewPort = previewSrv.address().port;

  const cdpSrv = http.createServer((req, res) => {
    if (req.url === '/json/list' || req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        {
          id: 'wb-1',
          type: 'page',
          url: 'vscode-file://vscode-app/workbench.html',
          webSocketDebuggerUrl: `ws://127.0.0.1:${cdpSrv.address().port}/devtools/page/wb-1`
        },
        {
          id: 'preview-1',
          type: 'page',
          url: `http://127.0.0.1:${previewPort}/`,
          webSocketDebuggerUrl: `ws://127.0.0.1:${cdpSrv.address().port}/devtools/page/preview-1`
        }
      ]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => cdpSrv.listen(0, '127.0.0.1', r));
  const cdpPort = cdpSrv.address().port;

  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevWebPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;

  const tmpRoot = makeTmpDir('ag-w57-standalone-a7-');
  const stateDir = path.join(tmpRoot, 'state');
  const daemonDir = path.join(tmpRoot, 'daemon');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });

  const createFakeLsHttpServer = async (csrfToken) => {
    const boundUrls = [];
    const srv = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.url === '/') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers['x-codeium-csrf-token'] !== csrfToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch { }
      if (req.url.includes('SetCloudCodeURL')) {
        boundUrls.push(parsed.url);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return { srv, port: srv.address().port, boundUrls };
  };

  try {
    savePluginSettings({
      cloudCodeContextProxyEnabled: true,
      cloudCodeContextAutoRebind: true,
      cloudCodeContextOverrides: { '*': 1000000 }
    }, { stateDir });

    const lsServer = await createFakeLsHttpServer('csrf-daemon-a7');
    try {
      fs.writeFileSync(path.join(daemonDir, 'ls_a7.json'), JSON.stringify({
        pid: process.pid,
        httpPort: lsServer.port,
        csrfToken: 'csrf-daemon-a7'
      }), 'utf8');

      for (let round = 1; round <= 10; round += 1) {
        lsServer.boundUrls.length = 0;
        const proxy = createCloudCodeContextProxy({
          upstreamUrl,
          allowLoopbackUpstreamForTest: true,
          proxyOptions: { _env: {} },
          bootSettleRebindMs: 0
        });
        let rt = null;
        try {
          rt = await mainMod.bootNativeSidecarRuntime({
            testMode: true,
            forceStandalone: true,
            standalonePort: 0,
            skipAutoLauncherSync: true,
            stateDir,
            daemonDir,
            spawnedByMcp: true,
            enableBootRestoreForTest: true,
            localApiConnectOptions: { port: cdpPort },
            cloudCodeProxy: proxy
          });
          const bootRes = await rt.bootRestorePromise;
          assert.equal(bootRes?.ok, true, `第 ${round} 轮无环境变量独立模式应绕开无关预览页完成 startBootRestore`);
          assert.equal(lsServer.boundUrls.length, 1);
          assert.equal(lsServer.boundUrls[0], proxy.getStatus().localUrl);
        } finally {
          if (rt) await rt.shutdown({ disposeWindows: false, restoreCloudCodeUpstream: false });
          await proxy.stop({ restoreUpstream: false });
        }
      }
    } finally {
      await closeServer(lsServer.srv);
    }

    for (let round = 1; round <= 10; round += 1) {
      const roundDaemonDir = path.join(tmpRoot, `daemon-watch-${round}`);
      fs.mkdirSync(roundDaemonDir, { recursive: true });
      const tcpLs1 = net.createServer((s) => s.end());
      const tcpLs2 = net.createServer((s) => s.end());
      await new Promise((r) => tcpLs1.listen(0, '127.0.0.1', r));
      await new Promise((r) => tcpLs2.listen(0, '127.0.0.1', r));
      const port1 = tcpLs1.address().port;
      const port2 = tcpLs2.address().port;

      const hub1File = path.join(roundDaemonDir, 'ls_1.json');
      const hub2File = path.join(roundDaemonDir, 'ls_2.json');
      fs.writeFileSync(hub1File, JSON.stringify({
        pid: process.pid,
        httpPort: port1,
        csrfToken: `tok-${round}-1`
      }), 'utf8');

      let parentAlive = true;
      const switches = [];
      let hostGoneInfo = null;
      let hostGoneResolve = null;
      const hostGonePromise = new Promise((r) => { hostGoneResolve = r; });

      const fakeProxy = {
        getStatus: () => ({ enabled: false, running: false }),
        cancelBootRestore: () => {},
        stop: async () => ({ ok: true })
      };

      let rt = null;
      try {
        rt = await mainMod.bootNativeSidecarRuntime({
          testMode: true,
          forceStandalone: true,
          standalonePort: 0,
          skipAutoLauncherSync: true,
          stateDir: path.join(tmpRoot, `state-watch-${round}`),
          daemonDir: roundDaemonDir,
          spawnedByMcp: true,
          parentMcpPid: 88800 + round,
          isPidAlive: (pid) => (pid === process.pid ? true : (pid === 88800 + round ? parentAlive : false)),
          enableDynamicHostLivenessForTest: true,
          hostLivenessIntervalMs: 25,
          hostLivenessMaxMisses: 2,
          hostLivenessProbeTimeoutMs: 120,
          onDynamicLsEndpointSwitch: (sw) => switches.push(sw),
          onHostGone: (info) => {
            hostGoneInfo = info;
            hostGoneResolve(info);
          },
          cloudCodeProxy: fakeProxy
        });

        assert.equal(rt.getHostLivenessState()?.endpoint?.port, port1);

        fs.unlinkSync(hub1File);
        fs.writeFileSync(hub2File, JSON.stringify({
          pid: process.pid,
          httpPort: port2,
          csrfToken: `tok-${round}-2`
        }), 'utf8');
        await closeServer(tcpLs1);

        const switchDeadline = Date.now() + 2000;
        while (switches.length === 0 && Date.now() < switchDeadline) await sleep(15);
        assert.equal(switches.length, 1, `第 ${round} 轮 LS 重启换端口应平滑切换锚点不误退`);
        assert.equal(switches[0].to.port, port2);
        assert.equal(hostGoneInfo, null);

        fs.unlinkSync(hub2File);
        await closeServer(tcpLs2);
        await sleep(90);
        assert.equal(hostGoneInfo, null, `第 ${round} 轮父 MCP 仍活时暂缓误退`);

        parentAlive = false;
        const gone = await Promise.race([
          hostGonePromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error('dynamic host liveness did not trigger')), 2500))
        ]);
        assert.equal(gone.reason, 'dynamic_host_gone');
      } finally {
        await closeServer(tcpLs1);
        await closeServer(tcpLs2);
        if (rt) await rt.shutdown({ disposeWindows: false, restoreCloudCodeUpstream: false });
      }
    }

    {
      const emptyDaemonDir = path.join(tmpRoot, 'daemon-empty');
      fs.mkdirSync(emptyDaemonDir, { recursive: true });
      let noHubGone = null;
      let virtualNow = 1_000_000;
      const watcher = mainMod.createDynamicHostLivenessWatcher({
        daemonDir: emptyDaemonDir,
        parentMcpPid: 99991,
        isPidAlive: () => false,
        initialNoHubTimeoutMs: 30000,
        now: () => virtualNow,
        hasActiveCdpWorkbench: () => false,
        onHostGone: (info) => { noHubGone = info; }
      });
      assert.equal(await watcher.checkOnce(), true);
      virtualNow += 29999;
      assert.equal(await watcher.checkOnce(), true);
      assert.equal(noHubGone, null);
      virtualNow += 1;
      assert.equal(await watcher.checkOnce(), false);
      assert.equal(noHubGone?.reason, 'no_hub_timeout');
      watcher.stop();
    }
  } finally {
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    if (prevWebPort === undefined) delete process.env.ANTIGRAVITY_SIDECAR_WEB_PORT; else process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = prevWebPort;
    await closeServer(cdpSrv);
    await closeServer(previewSrv);
    await closeServer(officialUpstream);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('A-8: 正式托管 main.mjs 后发接管租约时，独立 --spawned-by-mcp 实例 10/10 无损退位（0 次还原上游）', async () => {
  const mainMod = await import(pathToFileURL(path.join(ROOT, 'sidecars', 'panel', 'main.mjs')).href);
  const { server: officialUpstream } = createFakeOfficialUpstream();
  await new Promise((r) => officialUpstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${officialUpstream.address().port}`;
  const tmpRoot = makeTmpDir('ag-w57-handover-a8-');

  try {
    for (let round = 1; round <= 10; round += 1) {
      const stateDir = path.join(tmpRoot, `round-${round}`);
      fs.mkdirSync(stateDir, { recursive: true });
      const leasePath = path.join(stateDir, '.sidecar-lease.json');

      let lsEndpoint = upstreamUrl;
      const setUrlHistory = [];
      const sharedLsApi = {
        origin: `http://127.0.0.1:${65400 + round}`,
        async rpc(method, payload) {
          if (method === 'SetCloudCodeURL') {
            lsEndpoint = payload.url;
            setUrlHistory.push(payload.url);
          }
          return { ok: true };
        }
      };

      const standaloneProxy = createCloudCodeContextProxy({
        upstreamUrl,
        allowLoopbackUpstreamForTest: true,
        proxyOptions: { _env: {} },
        bootSettleRebindMs: 0
      });
      const managedProxy = createCloudCodeContextProxy({
        upstreamUrl,
        allowLoopbackUpstreamForTest: true,
        proxyOptions: { _env: {} },
        bootSettleRebindMs: 0
      });

      let standaloneRt = null;
      let managedRt = null;
      let takeoverNotified = null;
      try {
        const sBind = await standaloneProxy.applyConfig({
          enabled: true,
          overrides: { '*': 1000000 },
          syncLs: true,
          skipProbe: true,
          rpcOptions: { api: sharedLsApi }
        });
        assert.equal(sBind.ok, true);

        standaloneRt = await mainMod.bootNativeSidecarRuntime({
          testMode: true,
          forceStandalone: true,
          standalonePort: 0,
          skipAutoLauncherSync: true,
          stateDir,
          enableLeaseForTest: true,
          spawnedByMcp: true,
          managedByHost: false,
          cloudCodeProxy: standaloneProxy,
          onManagedHostTakeover: (info) => { takeoverNotified = info; }
        });

        const leaseBefore = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
        assert.equal(leaseBefore.managedByHost, false);
        assert.equal(leaseBefore.spawnedByMcp, true);
        assert.equal(leaseBefore.instanceId, standaloneRt.instanceId);

        const mBind = await managedProxy.applyConfig({
          enabled: true,
          overrides: { '*': 1000000 },
          syncLs: true,
          skipProbe: true,
          rpcOptions: { api: sharedLsApi }
        });
        assert.equal(mBind.ok, true);
        assert.equal(lsEndpoint, mBind.localUrl);

        managedRt = await mainMod.bootNativeSidecarRuntime({
          testMode: true,
          forceStandalone: true,
          standalonePort: 0,
          skipAutoLauncherSync: true,
          stateDir,
          enableLeaseForTest: true,
          spawnedByMcp: false,
          managedByHost: true,
          cloudCodeProxy: managedProxy
        });

        const leaseManaged = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
        assert.equal(leaseManaged.managedByHost, true);
        assert.equal(leaseManaged.spawnedByMcp, false);
        assert.equal(leaseManaged.instanceId, managedRt.instanceId);

        const wroteAfterManaged = await standaloneRt.writeLeaseHeartbeatOnce();
        assert.equal(wroteAfterManaged, false, `第 ${round} 轮独立实例检测到正式实例接管后不得覆写租约`);
        assert.ok(takeoverNotified && takeoverNotified.lease?.managedByHost === true);

        const leaseAfterYield = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
        assert.equal(leaseAfterYield.instanceId, managedRt.instanceId, `第 ${round} 轮租约必须仍归属正式托管实例`);
        assert.equal(leaseAfterYield.managedByHost, true);

        const upstreamRestoreCalls = setUrlHistory.filter((u) => u === upstreamUrl);
        assert.equal(upstreamRestoreCalls.length, 0, `第 ${round} 轮独立实例退位过程 SetCloudCodeURL(upstreamUrl) 调用次数必须严格为 0`);
        assert.equal(lsEndpoint, mBind.localUrl, `第 ${round} 轮 LS 最终必须保持指向正式托管实例本地代理端口`);
        assert.equal(standaloneProxy.getStatus().running, false);
      } finally {
        if (standaloneRt) await standaloneRt.shutdown({ disposeWindows: false, restoreCloudCodeUpstream: false });
        if (managedRt) await managedRt.shutdown({ disposeWindows: false, restoreCloudCodeUpstream: false });
        await standaloneProxy.stop({ restoreUpstream: false });
        await managedProxy.stop({ restoreUpstream: false });
      }
    }
  } finally {
    await closeServer(officialUpstream);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('词法门禁: 全部 5 个白名单文件普通注释数严格为 0', () => {
  const whitelist = [
    path.join(ROOT, 'lib', 'cloudcode-proxy.js'),
    path.join(ROOT, 'lib', 'live-host.js'),
    path.join(ROOT, 'sidecars', 'panel', 'mcp-entry.mjs'),
    path.join(ROOT, 'sidecars', 'panel', 'main.mjs'),
    path.join(ROOT, 'tests', 'meter-w57-multi-plugin-coexist-rebind.test.js')
  ];
  for (const filePath of whitelist) {
    const content = fs.readFileSync(filePath, 'utf8');
    const hits = scanOrdinaryJsComments(content);
    assert.equal(
      hits.length,
      0,
      `${path.relative(ROOT, filePath)} 发现 ${hits.length} 处普通注释: ${JSON.stringify(hits.slice(0, 5))}`
    );
  }
});
