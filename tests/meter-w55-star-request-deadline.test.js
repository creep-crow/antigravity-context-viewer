'use strict';

process.env.AG_METER_TEST_MODE = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const meterProxy = require('../lib/meter-proxy');
const starBadge = require('../lib/meter-star-badge');

const TARGET_ZERO_COMMENT_FILES = [
  'lib/native-plugin-installer.js',
  'lib/meter-star-badge.js',
  'tests/meter-w55-native-plugin-transaction.test.js',
  'tests/meter-w55-star-request-deadline.test.js'
];

function countLexicalJsComments(source) {
  let i = 0;
  const n = source.length;
  let line = 1;
  let count = 0;
  const hits = [];
  let prevSig = '';
  const regexPrev = new Set([
    '', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>'
  ]);
  const regexKw = new Set([
    'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await', 'in', 'of', 'instanceof', 'new', 'else', 'do'
  ]);
  const templateStack = [];

  if (source.startsWith('#!')) {
    while (i < n && source[i] !== '\n') i += 1;
  }

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      const startLine = line;
      const startIdx = i;
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      count += 1;
      hits.push({ line: startLine, preview: source.slice(startIdx, Math.min(i, startIdx + 60)) });
      continue;
    }
    if (ch === '/' && next === '*') {
      const startLine = line;
      const startIdx = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i = Math.min(n, i + 2);
      count += 1;
      hits.push({ line: startLine, preview: source.slice(startIdx, Math.min(i, startIdx + 60)) });
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i = Math.min(n, i + 1);
      prevSig = 'STR';
      continue;
    }
    if (ch === '`') {
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '`') {
          i += 1;
          prevSig = 'STR';
          break;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          templateStack.push({ braceDepth: 0 });
          i += 2;
          prevSig = '{';
          break;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '}' && templateStack.length > 0 && templateStack[templateStack.length - 1].braceDepth === 0) {
      templateStack.pop();
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '`') {
          i += 1;
          prevSig = 'STR';
          break;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          templateStack.push({ braceDepth: 0 });
          i += 2;
          prevSig = '{';
          break;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '{' && templateStack.length > 0) {
      templateStack[templateStack.length - 1].braceDepth += 1;
      i += 1;
      prevSig = '{';
      continue;
    }
    if (ch === '}' && templateStack.length > 0) {
      templateStack[templateStack.length - 1].braceDepth -= 1;
      i += 1;
      prevSig = '}';
      continue;
    }
    if (ch === '/' && (regexPrev.has(prevSig) || regexKw.has(prevSig))) {
      i += 1;
      let inClass = false;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '[') {
          inClass = true;
        } else if (source[i] === ']') {
          inClass = false;
        } else if (source[i] === '/' && !inClass) {
          i += 1;
          while (i < n && /[a-z]/i.test(source[i])) i += 1;
          break;
        } else if (source[i] === '\n') {
          line += 1;
          break;
        }
        i += 1;
      }
      prevSig = 'REG';
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(source[j])) j += 1;
      prevSig = source.slice(i, j);
      i = j;
      continue;
    }
    prevSig = ch;
    i += 1;
  }
  return { count, hits };
}

function createFakeSocket() {
  const sock = new EventEmitter();
  sock.destroyed = false;
  sock.destroyCalls = 0;
  sock.destroy = () => {
    sock.destroyCalls += 1;
    sock.destroyed = true;
  };
  return sock;
}

function createTrackedRequest(onEndBehavior) {
  const req = new EventEmitter();
  req.destroyed = false;
  req.destroyCalls = 0;
  req.timeoutAssigned = null;
  req.socket = null;
  req.setTimeout = (ms, cb) => {
    req.timeoutAssigned = ms;
    req._timeoutCb = cb;
    return req;
  };
  req.destroy = () => {
    req.destroyCalls += 1;
    req.destroyed = true;
    if (req._cleanup) {
      req._cleanup();
      req._cleanup = null;
    }
  };
  req.end = () => {
    if (typeof onEndBehavior === 'function') {
      onEndBehavior(req);
    }
  };
  return req;
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function runWithVirtualClock(t, fn) {
  const startWall = 1_760_000_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: startWall });
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set();
  globalThis.setTimeout = (cb, ms, ...args) => {
    const id = origSetTimeout(() => {
      activeTimers.delete(id);
      return cb(...args);
    }, ms);
    activeTimers.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    activeTimers.delete(id);
    return origClearTimeout(id);
  };
  try {
    const advanceToDone = async (promise, maxMs = 1500) => {
      let settledCount = 0;
      let resolvedValue = null;
      let rejectedError = null;
      let settledAt = null;
      promise.then(
        (val) => {
          settledCount += 1;
          resolvedValue = val;
          settledAt = Date.now() - startWall;
        },
        (err) => {
          settledCount += 1;
          rejectedError = err;
          settledAt = Date.now() - startWall;
        }
      );
      await flushMicrotasks();
      for (let elapsed = 0; elapsed < maxMs && settledCount === 0; elapsed += 1) {
        t.mock.timers.tick(1);
        await flushMicrotasks();
      }
      if (rejectedError) throw rejectedError;
      return { value: resolvedValue, settledAt, settledCount };
    };
    return await fn({
      startWall,
      advanceToDone,
      tick: (ms) => t.mock.timers.tick(ms),
      getActiveTimerCount: () => activeTimers.size
    });
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    t.mock.timers.reset();
  }
}

function createNonStrictOrStrictResolveProxy(strict) {
  const parsed = meterProxy.parseAndValidateProxyUrl('http://127.0.0.1:17890');
  assert.equal(parsed.ok, true);
  return () => ({
    parsed,
    strict,
    proxyMod: meterProxy,
    noProxy: ''
  });
}

test('W55-S0: 4 个目标 JS 文件词法级普通注释计数严格等于 0', () => {
  for (const rel of TARGET_ZERO_COMMENT_FILES) {
    const full = path.join(ROOT, rel);
    assert.equal(fs.existsSync(full), true);
    const res = countLexicalJsComments(fs.readFileSync(full, 'utf8'));
    assert.equal(res.count, 0, `${rel} 存在普通注释: ${JSON.stringify(res.hits.slice(0, 5))}`);
  }
});

test('W55-S1: 虚拟时钟 10 轮 - 非严格与严格代理 CONNECT 握手耗尽预算在 t=500 结束且直连 0 次，销毁计数精确', async (t) => {
  for (const strict of [false, true]) {
    for (let round = 0; round < 10; round += 1) {
      starBadge.clearStarBadgeRequestCaches();
      await runWithVirtualClock(t, async ({ startWall, advanceToDone, tick, getActiveTimerCount }) => {
        const origHttpRequest = http.request;
        const connectReqs = [];
        const connectSockets = [];
        const directReqs = [];

        http.request = () => {
          const sock = createFakeSocket();
          connectSockets.push(sock);
          const req = createTrackedRequest((r) => {
            r.socket = sock;
            r.emit('socket', sock);
          });
          connectReqs.push(req);
          return req;
        };

        const transportMod = {
          request(reqOpts) {
            const req = createTrackedRequest();
            directReqs.push({ startedAt: Date.now() - startWall, timeout: reqOpts.timeout, req });
            return req;
          }
        };

        try {
          const p = starBadge.fetchRepoStarCountAsync({
            apiBaseUrl: 'https://acv.invalid',
            timeoutMs: 500,
            bypassEtag: true,
            resolveProxy: createNonStrictOrStrictResolveProxy(strict),
            transportMod
          });
          const out = await advanceToDone(p, 1200);
          assert.equal(out.settledCount, 1);
          assert.equal(out.settledAt, 500, `strict=${strict} round=${round} 应在 t=500 结束`);
          assert.equal(out.value.ok, false);
          assert.equal(out.value.error, 'timeout');
          assert.equal(directReqs.length, 0, '握手耗尽后不得发起直连请求');
          assert.equal(connectReqs.length, 1);
          assert.equal(connectReqs[0].destroyed, true);
          assert.equal(connectSockets[0].destroyed, true);
          assert.equal(getActiveTimerCount(), 0, '超时收尾后业务计时器必须归零');

          tick(1000);
          await flushMicrotasks();
          assert.equal(directReqs.length, 0);
          assert.equal(out.settledCount, 1);
        } finally {
          http.request = origHttpRequest;
        }
      });
    }
  }
});

test('W55-S2: 虚拟时钟 10 轮 - 非严格代理 350 ms 提前失败仅重试直连一次且剩余最多 150 ms，严格代理不直连', async (t) => {
  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ startWall, advanceToDone, tick, getActiveTimerCount }) => {
      let tunnelCalls = 0;
      const directCalls = [];
      const responseStreams = [];
      const customProxyMod = {
        ...meterProxy,
        openHttpConnectTunnel: (_parsed, _host, _port, budgetMs) => new Promise((_resolve, reject) => {
          tunnelCalls += 1;
          assert.equal(budgetMs, 500);
          setTimeout(() => reject(new Error('ECONNREFUSED')), 350);
        })
      };
      const transportMod = {
        request(reqOpts, cb) {
          const startedAt = Date.now() - startWall;
          let intervalId = null;
          const req = createTrackedRequest((r) => {
            const res = new EventEmitter();
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/json' };
            res.destroyed = false;
            res.destroy = () => {
              res.destroyed = true;
              if (intervalId) {
                clearInterval(intervalId);
                intervalId = null;
              }
            };
            responseStreams.push(res);
            cb(res);
            intervalId = setInterval(() => {
              if (!res.destroyed && !r.destroyed) {
                res.emit('data', Buffer.from(' ', 'utf8'));
              }
            }, 25);
            r._cleanup = () => {
              if (intervalId) {
                clearInterval(intervalId);
                intervalId = null;
              }
            };
          });
          directCalls.push({ startedAt, timeout: reqOpts.timeout, req });
          return req;
        }
      };

      const parsed = meterProxy.parseAndValidateProxyUrl('http://127.0.0.1:17890');
      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        resolveProxy: () => ({ parsed, strict: false, proxyMod: customProxyMod, noProxy: '' }),
        transportMod
      });
      const out = await advanceToDone(p, 1200);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 500);
      assert.equal(out.value.ok, false);
      assert.equal(out.value.error, 'timeout');
      assert.equal(tunnelCalls, 1);
      assert.equal(directCalls.length, 1);
      assert.equal(directCalls[0].startedAt, 350);
      assert.equal(directCalls[0].timeout, 150);
      assert.equal(directCalls[0].req.destroyed, true);
      assert.equal(responseStreams[0].destroyed, true);
      assert.equal(getActiveTimerCount(), 0, '代理回退超时后业务计时器必须归零');
      tick(600);
      await flushMicrotasks();
      assert.equal(directCalls.length, 1);
    });
  }

  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ startWall, advanceToDone, getActiveTimerCount }) => {
      const directCalls = [];
      const customProxyMod = {
        ...meterProxy,
        openHttpConnectTunnel: () => new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('ECONNREFUSED')), 350);
        })
      };
      const transportMod = {
        request(reqOpts, cb) {
          directCalls.push({ startedAt: Date.now() - startWall, timeout: reqOpts.timeout });
          return createTrackedRequest(() => {
            setTimeout(() => {
              const res = new EventEmitter();
              res.statusCode = 200;
              res.headers = { 'content-type': 'application/json' };
              cb(res);
              res.emit('data', Buffer.from(JSON.stringify({ stargazers_count: 7 }), 'utf8'));
              res.emit('end');
            }, 80);
          });
        }
      };
      const parsed = meterProxy.parseAndValidateProxyUrl('http://127.0.0.1:17890');
      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        resolveProxy: () => ({ parsed, strict: false, proxyMod: customProxyMod, noProxy: '' }),
        transportMod
      });
      const out = await advanceToDone(p, 800);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 430);
      assert.equal(out.value.ok, true);
      assert.equal(out.value.stars, 7);
      assert.deepEqual(directCalls, [{ startedAt: 350, timeout: 150 }]);
      assert.equal(getActiveTimerCount(), 0);
    });
  }

  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ advanceToDone }) => {
      const directCalls = [];
      const customProxyMod = {
        ...meterProxy,
        openHttpConnectTunnel: () => new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('ECONNREFUSED')), 120);
        })
      };
      const transportMod = {
        request() {
          directCalls.push(1);
          return createTrackedRequest();
        }
      };
      const parsed = meterProxy.parseAndValidateProxyUrl('http://127.0.0.1:17890');
      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        resolveProxy: () => ({ parsed, strict: true, proxyMod: customProxyMod, noProxy: '' }),
        transportMod
      });
      const out = await advanceToDone(p, 800);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 120);
      assert.equal(out.value.ok, false);
      assert.equal(directCalls.length, 0);
    });
  }
});

test('W55-S3: 虚拟时钟 301/302/307/308 各 10 轮 - 同源跳转预算 [500, 150] 不重置，t=500 最晚超时且销毁末跳', async (t) => {
  for (const redirectCode of [301, 302, 307, 308]) {
    for (let round = 0; round < 10; round += 1) {
      starBadge.clearStarBadgeRequestCaches();
      await runWithVirtualClock(t, async ({ startWall, advanceToDone, tick, getActiveTimerCount }) => {
        const hops = [];
        const transportMod = {
          request(reqOpts, cb) {
            const hopIdx = hops.length;
            const startedAt = Date.now() - startWall;
            let timerId = null;
            const req = createTrackedRequest((r) => {
              timerId = setTimeout(() => {
                if (r.destroyed) return;
                const res = new EventEmitter();
                if (hopIdx === 0) {
                  res.statusCode = redirectCode;
                  res.headers = { location: '/repos/elvisc06/antigravity-context-viewer-v2' };
                  cb(res);
                  res.emit('end');
                } else {
                  res.statusCode = 200;
                  res.headers = { 'content-type': 'application/json' };
                  cb(res);
                  res.emit('data', Buffer.from(JSON.stringify({ stargazers_count: 7 }), 'utf8'));
                  res.emit('end');
                }
              }, 350);
              r._cleanup = () => {
                if (timerId) {
                  clearTimeout(timerId);
                  timerId = null;
                }
              };
            });
            hops.push({ startedAt, timeout: reqOpts.timeout, req });
            return req;
          }
        };

        const p = starBadge.fetchRepoStarCountAsync({
          apiBaseUrl: 'https://acv.invalid',
          timeoutMs: 500,
          bypassEtag: true,
          useProxy: false,
          transportMod
        });
        const out = await advanceToDone(p, 1200);
        assert.equal(out.settledCount, 1);
        assert.equal(out.settledAt, 500, `HTTP ${redirectCode} round=${round} 必须在 t=500 超时`);
        assert.equal(out.value.ok, false);
        assert.equal(out.value.error, 'timeout');
        assert.deepEqual(
          hops.map((h) => h.timeout),
          [500, 150],
          `HTTP ${redirectCode} 两跳预算应为 [500, 150]`
        );
        assert.deepEqual(hops.map((h) => h.startedAt), [0, 350]);
        assert.equal(hops[1].req.destroyed, true);
        assert.equal(getActiveTimerCount(), 0);
        tick(500);
        await flushMicrotasks();
        assert.equal(hops.length, 2);
      });
    }
  }
});

test('W55-S4: 虚拟时钟各 10 轮 - 401 降级重试、旧仓库 404 回退、慢滴水响应、代理预热、迟到 socket 与注入 fetch 正文超时', async (t) => {
  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ startWall, advanceToDone }) => {
      const hops = [];
      const transportMod = {
        request(reqOpts, cb) {
          const hopIdx = hops.length;
          const startedAt = Date.now() - startWall;
          let timerId = null;
          const req = createTrackedRequest((r) => {
            timerId = setTimeout(() => {
              if (r.destroyed) return;
              const res = new EventEmitter();
              res.statusCode = hopIdx === 0 ? 401 : 200;
              res.headers = { 'content-type': 'application/json' };
              cb(res);
              res.emit('data', Buffer.from(JSON.stringify(hopIdx === 0 ? { message: 'Bad credentials' } : { stargazers_count: 9 }), 'utf8'));
              res.emit('end');
            }, 350);
            r._cleanup = () => { if (timerId) clearTimeout(timerId); };
          });
          hops.push({ startedAt, timeout: reqOpts.timeout, hasAuth: Boolean(reqOpts.headers?.Authorization), req });
          return req;
        }
      };

      const p = starBadge.requestJsonGet('https://acv.invalid/repos/elvisc06/antigravity-context-viewer', {
        authToken: 'ghp_expired_w55_test',
        timeoutMs: 500,
        useProxy: false,
        transportMod
      });
      const out = await advanceToDone(p, 1200);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 500);
      assert.equal(out.value.ok, false);
      assert.equal(out.value.error, 'timeout');
      assert.deepEqual(hops.map((h) => h.timeout), [500, 150]);
      assert.deepEqual(hops.map((h) => h.hasAuth), [true, false]);
      assert.equal(hops[1].req.destroyed, true);
    });
  }

  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ startWall, advanceToDone }) => {
      const hops = [];
      const transportMod = {
        request(reqOpts, cb) {
          const hopIdx = hops.length;
          const startedAt = Date.now() - startWall;
          let timerId = null;
          const req = createTrackedRequest((r) => {
            timerId = setTimeout(() => {
              if (r.destroyed) return;
              const res = new EventEmitter();
              res.statusCode = hopIdx === 0 ? 404 : 200;
              res.headers = { 'content-type': 'application/json' };
              cb(res);
              res.emit('data', Buffer.from(JSON.stringify(hopIdx === 0 ? { message: 'Not Found' } : { stargazers_count: 11 }), 'utf8'));
              res.emit('end');
            }, 350);
            r._cleanup = () => { if (timerId) clearTimeout(timerId); };
          });
          hops.push({ startedAt, timeout: reqOpts.timeout, path: reqOpts.path, req });
          return req;
        }
      };

      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        useProxy: false,
        transportMod
      });
      const out = await advanceToDone(p, 1200);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 500);
      assert.equal(out.value.ok, false);
      assert.equal(out.value.error, 'timeout');
      assert.deepEqual(hops.map((h) => h.timeout), [500, 150]);
      assert.ok(hops[1].path.includes(starBadge.STAR_BADGE_LEGACY_REPO_OWNER));
      assert.equal(hops[1].req.destroyed, true);
    });
  }

  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ advanceToDone }) => {
      let dripInterval = null;
      let resRef = null;
      let reqRef = null;
      const transportMod = {
        request(_reqOpts, cb) {
          reqRef = createTrackedRequest((r) => {
            resRef = new EventEmitter();
            resRef.statusCode = 200;
            resRef.headers = { 'content-type': 'application/json' };
            resRef.destroyed = false;
            resRef.destroy = () => {
              resRef.destroyed = true;
              if (dripInterval) {
                clearInterval(dripInterval);
                dripInterval = null;
              }
            };
            cb(resRef);
            dripInterval = setInterval(() => {
              if (!resRef.destroyed) resRef.emit('data', Buffer.from(' ', 'utf8'));
            }, 25);
            r._cleanup = () => {
              if (dripInterval) {
                clearInterval(dripInterval);
                dripInterval = null;
              }
            };
          });
          return reqRef;
        }
      };

      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        useProxy: false,
        transportMod
      });
      const out = await advanceToDone(p, 1000);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 500);
      assert.equal(out.value.ok, false);
      assert.equal(out.value.error, 'timeout');
      assert.equal(reqRef.destroyed, true);
      assert.equal(resRef.destroyed, true);
    });
  }

  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ advanceToDone, tick }) => {
      const lateTunnelSock = createFakeSocket();
      const customProxyMod = {
        ...meterProxy,
        openHttpConnectTunnel: () => new Promise((resolve) => {
          setTimeout(() => resolve(lateTunnelSock), 700);
        })
      };
      const parsed = meterProxy.parseAndValidateProxyUrl('http://127.0.0.1:17890');
      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        resolveProxy: () => ({ parsed, strict: false, proxyMod: customProxyMod, noProxy: '' }),
        transportMod: { request: () => { throw new Error('must_not_send_direct'); } }
      });
      const out = await advanceToDone(p, 1000);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 500);
      assert.equal(out.value.ok, false);
      assert.equal(out.value.error, 'timeout');
      assert.equal(lateTunnelSock.destroyed, false);
      tick(250);
      await flushMicrotasks();
      assert.equal(lateTunnelSock.destroyed, true);
    });
  }

  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ advanceToDone, tick }) => {
      const lateReqSock = createFakeSocket();
      let reqRef = null;
      const transportMod = {
        request() {
          reqRef = createTrackedRequest((r) => {
            setTimeout(() => {
              r.socket = lateReqSock;
              r.emit('socket', lateReqSock);
            }, 650);
          });
          return reqRef;
        }
      };
      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        useProxy: false,
        transportMod
      });
      const out = await advanceToDone(p, 1000);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 500);
      assert.equal(out.value.ok, false);
      assert.equal(out.value.error, 'timeout');
      assert.equal(reqRef.destroyed, true);
      assert.equal(lateReqSock.destroyed, false);
      tick(200);
      await flushMicrotasks();
      assert.equal(lateReqSock.destroyed, true);
    });
  }

  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ advanceToDone, getActiveTimerCount }) => {
      let reqCalls = 0;
      let warmAborted = false;
      const slowWarmProxyMod = {
        ...meterProxy,
        ensureSystemProxyDetectedAsync: (sysOpts = {}) => new Promise((resolve) => {
          const tid = setTimeout(() => resolve({ detected: false, source: null, proxyUrl: null, noProxy: '' }), 600);
          if (sysOpts.signal && typeof sysOpts.signal.addEventListener === 'function') {
            sysOpts.signal.addEventListener('abort', () => {
              warmAborted = true;
              clearTimeout(tid);
              resolve({ detected: false, source: null, proxyUrl: null, noProxy: '' });
            }, { once: true });
          }
        }),
        resolveEffectiveProxyForRequest: () => ({ enabled: false, httpProxy: null, noProxy: '', strict: false })
      };
      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        proxyMod: slowWarmProxyMod,
        transportMod: {
          request() {
            reqCalls += 1;
            return createTrackedRequest();
          }
        }
      });
      const out = await advanceToDone(p, 1000);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 500);
      assert.equal(out.value.ok, false);
      assert.equal(out.value.error, 'timeout');
      assert.equal(warmAborted, true);
      assert.equal(reqCalls, 0);
      assert.equal(getActiveTimerCount(), 0);
    });
  }

  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ startWall, advanceToDone }) => {
      const reqTimeouts = [];
      const warmProxyMod = {
        ...meterProxy,
        ensureSystemProxyDetectedAsync: () => new Promise((resolve) => {
          setTimeout(() => resolve({ detected: false, source: null, proxyUrl: null, noProxy: '' }), 350);
        }),
        resolveEffectiveProxyForRequest: () => ({ enabled: false, httpProxy: null, noProxy: '', strict: false })
      };
      const transportMod = {
        request(reqOpts) {
          reqTimeouts.push({ startedAt: Date.now() - startWall, timeout: reqOpts.timeout });
          return createTrackedRequest();
        }
      };

      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        proxyMod: warmProxyMod,
        transportMod
      });
      const out = await advanceToDone(p, 1000);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 500);
      assert.equal(out.value.ok, false);
      assert.equal(out.value.error, 'timeout');
      assert.deepEqual(reqTimeouts, [{ startedAt: 350, timeout: 150 }]);
    });
  }

  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    await runWithVirtualClock(t, async ({ advanceToDone, tick }) => {
      let bodyCancelled = 0;
      let receivedSignal = null;
      let receivedTimeoutMs = null;

      const fetchImpl = (_url, init) => {
        receivedSignal = init.signal;
        receivedTimeoutMs = init.timeoutMs;
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: {
                cancel() {
                  bodyCancelled += 1;
                }
              },
              json() {
                return new Promise((resJson) => {
                  setTimeout(() => resJson({ stargazers_count: 999 }), 400);
                });
              }
            });
          }, 300);
        });
      };

      const p = starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        fetchImpl
      });
      const out = await advanceToDone(p, 1000);
      assert.equal(out.settledCount, 1);
      assert.equal(out.settledAt, 500);
      assert.equal(out.value.ok, false);
      assert.equal(out.value.error, 'timeout');
      assert.equal(receivedTimeoutMs, 500);
      assert.equal(receivedSignal?.aborted, true);
      assert.ok(bodyCancelled >= 1);
      tick(500);
      await flushMicrotasks();
      assert.equal(out.settledCount, 1);
    });
  }
});

test('W55-S5: 快速正常请求成功、超时边界归一化、分页独立预算不合并与真实时钟复核', async (t) => {
  starBadge.clearStarBadgeRequestCaches();
  await runWithVirtualClock(t, async ({ advanceToDone }) => {
    const seenTimeouts = [];
    const transportMod = {
      request(reqOpts, cb) {
        seenTimeouts.push(reqOpts.timeout);
        return createTrackedRequest(() => {
          setTimeout(() => {
            const res = new EventEmitter();
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/json' };
            cb(res);
            res.emit('data', Buffer.from(JSON.stringify({ stargazers_count: 4200 }), 'utf8'));
            res.emit('end');
          }, 50);
        });
      }
    };

    const lowRes = await advanceToDone(starBadge.fetchRepoStarCountAsync({
      apiBaseUrl: 'https://acv.invalid',
      timeoutMs: 100,
      bypassEtag: true,
      useProxy: false,
      transportMod
    }));
    assert.equal(lowRes.value.ok, true);
    assert.equal(lowRes.value.stars, 4200);
    assert.equal(lowRes.settledAt, 50);

    const highRes = await advanceToDone(starBadge.requestJsonGet('https://acv.invalid/repos/elvisc06/antigravity-context-viewer', {
      timeoutMs: 99999,
      useProxy: false,
      transportMod
    }));
    assert.equal(highRes.value.ok, true);

    const defaultRes = await advanceToDone(starBadge.requestJsonGet('https://acv.invalid/repos/elvisc06/antigravity-context-viewer', {
      useProxy: false,
      transportMod
    }));
    assert.equal(defaultRes.value.ok, true);
    assert.deepEqual(seenTimeouts, [500, 30000, 5500]);
  });

  await runWithVirtualClock(t, async ({ advanceToDone }) => {
    const tmpDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'acv-w55-pages-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const fetchImpl = (url) => new Promise((resolve) => {
      setTimeout(() => {
        if (url.includes('/repos/')) {
          resolve({ status: 200, headers: {}, data: { stargazers_count: 4100 } });
          return;
        }
        const u = new URL(url);
        const page = Number(u.searchParams.get('page') || '1');
        if (page === 1) {
          resolve({
            status: 200,
            headers: {},
            data: [
              { starred_at: '2026-12-20T00:00:00Z', repo: { id: 1, full_name: 'a/b' } },
              { starred_at: '2026-12-20T00:00:00Z', repo: { id: 2, full_name: 'c/d' } }
            ]
          });
          return;
        }
        resolve({
          status: 200,
          headers: {},
          data: [
            { starred_at: '2026-12-25T00:00:00Z', repo: { id: 1079825753, full_name: 'elvisc06/antigravity-context-viewer' } }
          ]
        });
      }, 350);
    });

    const p = starBadge.verifyStarBadgeAsync(
      { username: 'paged-user' },
      {
        stateDir: tmpDir,
        skipGhDetect: true,
        timeoutMs: 500,
        perPage: 2,
        maxPages: 3,
        fetchImpl
      }
    );
    const out = await advanceToDone(p, 1500);
    assert.equal(out.value.ok, true);
    assert.equal(out.value.starBadge.claimed, true);
    assert.equal(out.settledAt, 1050);
  });

  const realProxyDurations = [];
  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    const origHttpRequest = http.request;
    let directCount = 0;
    const connectReqs = [];
    const connectSocks = [];
    http.request = () => {
      const sock = createFakeSocket();
      connectSocks.push(sock);
      const req = createTrackedRequest((r) => {
        r.socket = sock;
        r.emit('socket', sock);
      });
      connectReqs.push(req);
      return req;
    };
    try {
      const t0 = Date.now();
      const res = await starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        resolveProxy: createNonStrictOrStrictResolveProxy(false),
        transportMod: {
          request() {
            directCount += 1;
            return createTrackedRequest();
          }
        }
      });
      const elapsed = Date.now() - t0;
      realProxyDurations.push(elapsed);
      assert.equal(res.ok, false);
      assert.equal(res.error, 'timeout');
      assert.equal(directCount, 0);
      assert.equal(connectReqs[0].destroyed, true);
      assert.equal(connectSocks[0].destroyed, true);
      assert.ok(elapsed >= 470 && elapsed < 800, `真实非严格代理耗时不应重置到 1000ms，实际=${elapsed}ms`);
    } finally {
      http.request = origHttpRequest;
    }
  }

  const realRedirectDurations = [];
  for (let round = 0; round < 10; round += 1) {
    starBadge.clearStarBadgeRequestCaches();
    const hopTimers = [];
    const hopTimeouts = [];
    const hopReqs = [];
    const transportMod = {
      request(reqOpts, cb) {
        const idx = hopTimeouts.length;
        hopTimeouts.push(reqOpts.timeout);
        const req = createTrackedRequest((r) => {
          const tid = setTimeout(() => {
            if (r.destroyed) return;
            const res = new EventEmitter();
            if (idx === 0) {
              res.statusCode = 302;
              res.headers = { location: '/repos/elvisc06/antigravity-context-viewer-r' };
              cb(res);
              res.emit('end');
            } else {
              res.statusCode = 200;
              res.headers = { 'content-type': 'application/json' };
              cb(res);
              res.emit('data', Buffer.from(JSON.stringify({ stargazers_count: 7 }), 'utf8'));
              res.emit('end');
            }
          }, 350);
          hopTimers.push(tid);
          r._cleanup = () => clearTimeout(tid);
        });
        hopReqs.push(req);
        return req;
      }
    };

    try {
      const t0 = Date.now();
      const res = await starBadge.fetchRepoStarCountAsync({
        apiBaseUrl: 'https://acv.invalid',
        timeoutMs: 500,
        bypassEtag: true,
        useProxy: false,
        transportMod
      });
      const elapsed = Date.now() - t0;
      realRedirectDurations.push(elapsed);
      assert.equal(res.ok, false);
      assert.equal(res.error, 'timeout');
      assert.ok(hopTimeouts[0] >= 460 && hopTimeouts[0] <= 500, `首跳预算应不高于 500ms，实际=${hopTimeouts[0]}`);
      assert.ok(hopTimeouts[1] > 0 && hopTimeouts[1] <= 170, `末跳预算应约为剩余 ~150ms，实际=${hopTimeouts[1]}`);
      assert.ok(hopTimeouts[1] < hopTimeouts[0] - 250, `末跳预算必须扣除首跳耗时: ${JSON.stringify(hopTimeouts)}`);
      assert.equal(hopReqs[1].destroyed, true);
      assert.ok(elapsed >= 470 && elapsed < 750, `真实 302 总耗时应卡在 ~500ms，实际=${elapsed}ms`);
    } finally {
      for (const tid of hopTimers) clearTimeout(tid);
    }
  }
  assert.equal(realProxyDurations.length, 10);
  assert.equal(realRedirectDurations.length, 10);
});
