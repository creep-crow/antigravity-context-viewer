'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const {
  findBrowserExecutable,
  CdpClient,
  createHostFixtureHtml,
  waitForPageReady,
  CURRENT_PKG_VERSION
} = require('./host-settings-browser-fixture');

const core = require('../lib/meter-core');
const create = new Function(
  fs.readFileSync(path.join(__dirname, '../src/renderer/usage-billing-center.js'), 'utf8') +
    '; return createUsageBillingCenter'
)();
const hour = 3600000;
const now = new Date(2026, 11, 20, 0, 31).getTime();
function snapshot(time) {
  const pools = ['shared_gemini_main', 'shared_3p_pool'].map((poolKey, i) => ({
    poolKey,
    remainingFraction: i ? 0.63 : 0.88,
    buckets: [
      {
        windowKey: '5h',
        remainingFraction: i ? 0.63 : 0.88,
        resetAtMs: time + (297 - 77 * i) * 60000
      },
      {
        windowKey: 'weekly',
        remainingFraction: i ? 0.42 : 0.98,
        resetAtMs: time + (147 - 25 * i) * hour
      }
    ]
  }));
  return {
    pools,
    fetchedAtMs: time,
    currentModel: { poolKey: pools[0].poolKey },
    syncState: 'fresh'
  };
}

test('quota windows and reset journal survive remount, stay scoped, expire and cap at 60', () => {
  const store = new Map();
  const deps = {
    storage: { getItem: (k) => store.get(k), setItem: (k, v) => store.set(k, v) },
    preferences: () => ({ usageBilling_low: true, usageBilling_full: true })
  };
  const api = create(deps),
    snap = snapshot(now);
  const limits = api.windows(snap, now);
  assert.deepEqual(
    limits.map((w) => w.remaining),
    [88, 98, 63, 42]
  );
  assert.equal(limits[0].start, now - 180000);
  assert.equal(limits[1].start, now - 21 * hour);
  snap.pools[0].buckets[0].remainingFraction = 0.07;
  assert.equal(api.observe('a', snap, now).low, true);
  const next = now + 5 * hour;
  snap.pools[0].buckets[0] = {
    ...snap.pools[0].buckets[0],
    remainingFraction: 1,
    resetAtMs: limits[0].end + 5 * hour
  };
  assert.equal(create(deps).observe('a', snap, next).full, true);
  const book = create(deps).remember('a', [], next);
  assert.equal(book.events[0].prevRemainingPct, 7);
  assert.equal(book.events[0].resetAtMs, limits[0].end);
  assert.equal(book.events[0].estimated, false);
  assert.equal(api.remember('b', [], now).events.length, 0);
  const rows = Array.from({ length: 160 }, (_, i) => ({
    pool: limits[0].key,
    ts: now - 5 * hour * i
  }));
  assert.equal(
    create(deps).remember('a', limits, next, rows).events.length,
    1,
    '已落盘的真实观测重置必须保留，且不因历史 rows 捏造 estimated 假事件'
  );
  assert.equal(
    api.remember('a', limits, now, rows).events.length,
    0,
    '未观测到重置的实例即使传入历史 rows 也不得捏造假重置事件'
  );
  const rawTimeline = {
    '5h': {
      [limits[0].key]: {
        verifiedResets: Array.from({ length: 70 }, (_, i) => ({
          resetAtMs: now - (i + 1) * 5 * hour,
          prevPct: 20,
          nextPct: 100,
          nextResetAtMs: now - i * 5 * hour
        }))
      }
    }
  };
  const capped = api.remember('a', limits, now, rows, [], rawTimeline);
  assert.equal(capped.events.length, 60);
  assert.ok(capped.events.every((e) => e.estimated === false));
  assert.equal(api.remember('a', [], now + 32 * 24 * hour).events.length, 0);
});

test('enterprise placeholders do not erase real individual buckets or real credits', () => {
  const p = { buckets: [{ windowKey: 'weekly', remainingFraction: 0.01, resetAtMs: now + hour }] };
  assert.equal(core.normalizeEnterprisePool(p, true, now).isEnterpriseShared, true);
  assert.equal(core.normalizeEnterprisePool(p, false, now), p);
  p.buckets[0].usedAmount = 5;
  assert.equal(core.normalizeEnterprisePool(p, true, now), p);
  p.buckets[0].resetAtMs = null;
  assert.equal(core.normalizeEnterprisePool(p, true, now).remainingFraction, null);
  p.isEnterpriseCredits = true;
  assert.equal(core.normalizeEnterprisePool(p, true, now), p);
});

test('ledger excludes other accounts, preserves totals across all groupings and DST-safe calendar pages', () => {
  const api = create({});
  const raw = {
    usageBilling: {
      labels: ['a', 'b', 'chat', 'Neon', 'High', 'pool'],
      calls: [
        [now, 0, 2, 3, 4, 5, 0, 5, 6, 7, 2],
        [now, 1, 2, 3, 4, 5, 1, 5, 6, 7, 999],
        [now - 10 * 24 * hour, 0, 2, 3, 4, 5, 1, 1, 2, 3, 1]
      ]
    }
  };
  const rows = api.ledger(raw, { accountScopeKey: 'a' });
  assert.equal(rows.length, 2);
  assert.equal(api.summarize(rows).cost, 3);
  for (const group of ['source', 'model', 'effort', 'parts']) {
    for (const [span, page, n] of [
      [7, 0, 18],
      [7, 1, 6],
      [30, 0, 24]
    ]) {
      const data = api.series(rows, { span, page, group, metric: 'tokens' }, now);
      assert.equal(
        [...data.totals.values()].reduce((a, b) => a + b, 0),
        n
      );
      assert.equal(data.days.length, span);
    }
  }
});

test(
  'billing center in host settings and profile, Chrome interactions and pixel geometry',
  { timeout: 60000 },
  async (t) => {
    const browserProbe = findBrowserExecutable();
    const browserPath = browserProbe.path;
    if (!browserPath) {
      t.skip(
        `未检测到本机 Chrome/Edge/Chromium 可执行文件 (platform=${process.platform}，已探测 ${browserProbe.checked.length} 处，可设 AG_CM_TEST_BROWSER 环境变量指定)，跳过真实浏览器 CDP 布局测试`
      );
      return;
    }

    const corePath = path.join(__dirname, '..', 'lib', 'meter-core.js');
    const rendererPath = path.join(__dirname, '..', 'lib', 'meter-renderer.js');
    const htmlContent = createHostFixtureHtml()
      .replace("themeMode: 'auto'", "profileHomeEnabled:true,themeMode: 'auto'")
      .replace(
        '</style>',
        '.settings-modal-container { width:1160px;height:calc(100vh - 92px) } </style>'
      );
    const server = http.createServer((req, res) => {
      if (req.url === '/meter-core.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(corePath));
        return;
      }
      if (req.url === '/meter-renderer.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(rendererPath));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlContent);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agcm-browser-test-'));
    const chromeProc = spawn(
      browserPath,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1200,760',
        `http://127.0.0.1:${port}/`
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let cdp = null;
    try {
      const wsUrl = await new Promise((resolve, reject) => {
        let buf = '';
        const tm = setTimeout(() => reject(new Error(`Chrome CDP startup timeout: ${buf}`)), 25000);
        const onData = (chunk) => {
          buf += chunk.toString('utf8');
          const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (m) {
            clearTimeout(tm);
            resolve(m[1]);
          }
        };
        chromeProc.stderr.on('data', onData);
        chromeProc.stdout.on('data', onData);
      });

      const pagesRes = await fetch(
        `${wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list')}`
      );
      const pages = await pagesRes.json();
      const targetPage = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl) || pages[0];
      assert.ok(targetPage?.webSocketDebuggerUrl, '必须获取到 CDP page WebSocket 地址');

      cdp = new CdpClient(targetPage.webSocketDebuggerUrl);
      await cdp.connect();
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1200,
        height: 760,
        deviceScaleFactor: 1,
        mobile: false
      });

      await waitForPageReady(
        cdp,
        `Boolean(document.getElementById('ag-cm-host-settings-nav') && document.getElementById('ag-cm-host-settings-page'))`,
        25000
      );

      const evaluate = (code) => cdp.evaluate(code);
      const resize = async (height, width = 1220) => {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 1.5,
          mobile: false
        });
        await evaluate(
          'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))'
        );
      };
      const capture = async (i) => {
        if (!process.env.AG_BILLING_SHOTS) return;
        const names = [
          '01-设置页-使用情况和计费-概览与上次重置时间-深色.png',
          '02-设置页-使用情况和计费-分析堆叠柱图与聊天排行-深色.png',
          '03-个人主页入口-使用情况和计费-浅色对比.png',
          '04-重置历史记录展开与多维度切换特写.png'
        ];
        fs.mkdirSync(process.env.AG_BILLING_SHOTS, { recursive: true });
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(
          path.join(process.env.AG_BILLING_SHOTS, names[i - 1]),
          Buffer.from(shot.data, 'base64')
        );
      };
      await resize(1010);
      await evaluate(`(async () => {
      const api = window.__AGContextMeter;
      const now = Date.now();
      const snapshot = ${JSON.stringify(snapshot(0))};
      for (const p of snapshot.pools) for (const b of p.buckets) b.resetAtMs += now;
      snapshot.fetchedAtMs = now - 90 * 60000;
      const titles = ['整理本周项目进展','检查桌面端配额刷新','渲染性能分析','更新多语言资源','对比模型响应时间','本地账本核对','生成测试报告','会话导出格式','模型切换测试','每日用量统计'];
      const aliceScope = 'acct_a11ce00000000001';
      const labels = [aliceScope,'Gemini Neon','Claude 5.5','GPT / Astra','High','Medium','XHigh','shared_gemini_main','shared_3p_pool', ...titles, 'chat','subagent','memory','suggest','terminal','browser'];
      const calls = [];
      for (let d = 0; d < 30; d++) for (let j = 0; j < [36,55,82,43,64,27,49][d%7]; j++) {
        const m = j % 3, n = 1 + (j * 7 + d) % 11;
        const featIdx = 19 + (j + d) % 6;
        const tools = [(j + d) % 4, (j % 3 === 0) ? 2 : 0, (j % 5 === 0) ? 1 : 0, (j % 7 === 0) ? 1 : 0];
        const tps = m === 0 ? 148 : 84;
        calls.push([now - d*86400000 - j*72000,0,9+(j*d+j)%10,1+m,4+m,m?8:7,
          j%19===0 ? 2 : (j+d)%5<3 ? 0 : 1,n*6100,n*3800,n*1100,.04*n*(1+m),0,1+m,tools,tps,featIdx]);
      }
      const HOUR = 3600000, DAY = 24 * HOUR;
      const fiveEnd = snapshot.pools[0].buckets[0].resetAtMs;
      const fiveStart = fiveEnd - 5 * HOUR;
      const weekEnd = snapshot.pools[0].buckets[1].resetAtMs;
      const weekStart = weekEnd - 7 * DAY;
      const realQuotaLedger = {
        ok: true,
        accountScopeKey: aliceScope,
        windowKey: 'weekly',
        pools: ['shared_gemini_main'],
        byPool: { shared_gemini_main: { dailyMap: {}, recentSnapshots: [] } },
        rawTimelineByWindow: {
          '5h': {
            shared_gemini_main: {
              firstObservedAtMs: fiveStart - 15 * HOUR,
              lastObservedAtMs: snapshot.fetchedAtMs,
              snapshots: [
                { ts: fiveStart - 15 * HOUR, pct: 95, resetAtMs: fiveStart - 10 * HOUR },
                { ts: fiveStart - 12 * HOUR, pct: 68, resetAtMs: fiveStart - 10 * HOUR },
                { ts: fiveStart - 10 * HOUR + 60000, pct: 100, resetAtMs: fiveStart - 5 * HOUR },
                { ts: fiveStart - 7 * HOUR, pct: 74, resetAtMs: fiveStart - 5 * HOUR },
                { ts: fiveStart - 5 * HOUR + 60000, pct: 100, resetAtMs: fiveStart },
                { ts: fiveStart - 2 * HOUR, pct: 61, resetAtMs: fiveStart },
                { ts: snapshot.fetchedAtMs, pct: 88, resetAtMs: fiveEnd }
              ],
              verifiedResets: [
                { resetAtMs: fiveStart - 10 * HOUR, prevPct: 68, nextPct: 100, nextResetAtMs: fiveStart - 5 * HOUR },
                { resetAtMs: fiveStart - 5 * HOUR, prevPct: 74, nextPct: 100, nextResetAtMs: fiveStart },
                { resetAtMs: fiveStart, prevPct: 61, nextPct: 88, nextResetAtMs: fiveEnd }
              ]
            }
          },
          weekly: {
            shared_gemini_main: {
              firstObservedAtMs: weekStart - 21 * DAY,
              lastObservedAtMs: snapshot.fetchedAtMs,
              snapshots: [
                { ts: weekStart - 21 * DAY, pct: 96, resetAtMs: weekStart - 14 * DAY },
                { ts: weekStart - 16 * DAY, pct: 52, resetAtMs: weekStart - 14 * DAY },
                { ts: weekStart - 14 * DAY + 60000, pct: 100, resetAtMs: weekStart - 7 * DAY },
                { ts: weekStart - 9 * DAY, pct: 48, resetAtMs: weekStart - 7 * DAY },
                { ts: weekStart - 7 * DAY + 60000, pct: 100, resetAtMs: weekStart },
                { ts: weekStart - 2 * DAY, pct: 44, resetAtMs: weekStart },
                { ts: snapshot.fetchedAtMs, pct: 98, resetAtMs: weekEnd }
              ],
              verifiedResets: [
                { resetAtMs: weekStart - 14 * DAY, prevPct: 52, nextPct: 100, nextResetAtMs: weekStart - 7 * DAY },
                { resetAtMs: weekStart - 7 * DAY, prevPct: 48, nextPct: 100, nextResetAtMs: weekStart },
                { resetAtMs: weekStart, prevPct: 44, nextPct: 98, nextResetAtMs: weekEnd }
              ]
            }
          }
        }
      };
      const payload = { usageBilling:{labels,calls}, summary:{grandTotalTokens:1000000}, accountScopeKey:aliceScope,
        quotaLedger: realQuotaLedger,
        planStatus:{status:'identified',tierName:'Google AI Ultra (20x)',tierKey:'ultra',actualPricePaid:249.99,actualPricePaidUSD:249.99,currency:'USD',email:'alice@example.com'},
        crossSessionInsights:{sessionArchives:titles.map(title=>({title,cascadeId:title}))} };
      window.__ubRefreshCount = 0;
      const origAccountsAction = contextMeterAPI.accountsAction?.bind(contextMeterAPI);
      const mockOverview = {
        ok: true,
        activeAccountEmail: 'alice@example.com',
        accounts: [
          { email: 'alice@example.com', isActive: true, accountScopeKey: aliceScope, hasRefreshToken: true, quotaSnapshot: snapshot, lastQuotaUpdatedAtMs: snapshot.fetchedAtMs },
          { email: 'bob@example.com', isActive: false, accountScopeKey: 'bob@example.com' }
        ]
      };
      contextMeterAPI.getAccountsOverview = async () => mockOverview;
      contextMeterAPI.getQuotaLedger = async () => realQuotaLedger;
      contextMeterAPI.accountsAction = async (...args) => {
        if (args[0] === 'refresh_quota' || args[0]?.action === 'refresh_quota') {
          window.__ubRefreshCount += 1;
          await new Promise(r => setTimeout(r, 80));
          return { ok: true, overview: mockOverview };
        }
        return origAccountsAction ? origAccountsAction(...args) : { ok: true };
      };
      contextMeterAPI.getTokenHistory = async () => ({ok:true,data:payload});
      contextMeterAPI.getQuota = async () => {
        window.__ubRefreshCount += 1;
        await new Promise(r => setTimeout(r, 80));
        return {ok:true,data:{snapshot}};
      };
      api.setTokenHistoryForTest(payload);
      api.setPlanStatusForTest(payload.planStatus);
      api.setQuotaSnapshotForTest({snapshot,accountScopeKey:aliceScope});
      window.pg = document.getElementById('ag-cm-host-usage-billing-page');
      document.getElementById('ag-cm-host-settings-usage-billing-nav').click();
      window.pg = document.getElementById('ag-cm-host-usage-billing-page');
      window.q = selector => pg.shadowRoot.querySelector(selector);
      window.qa = selector => Array.from(pg.shadowRoot.querySelectorAll(selector));
      window.press = action => q('[data-action="'+action+'"]').click();
      window.pick = (key,value) => {
        const tg = q('[data-dd-toggle="'+key+'"]');
        tg.click();
        const opt = q('[data-dd-pick="'+key+'"][data-value="'+value+'"]');
        opt.click();
      };
      window.fixtureTime = now;
    })()`);
      await waitForPageReady(cdp, 'pg && pg.clientWidth && q(".limit")');
      await new Promise((r) => setTimeout(r, 350));

      const chromeAudit = await evaluate(`(() => {
      const nativeSelects = qa('select').length;
      const segs = qa('.seg').map(el => {
        const thumb = el.querySelector('.ub-seg-thumb');
        const on = el.querySelector('button[aria-pressed="true"]');
        return {
          seg: el.dataset.seg,
          hasThumb: Boolean(thumb),
          thumbW: thumb ? Number(thumb.dataset.w) : 0,
          onW: on ? on.offsetWidth : 0
        };
      });
      return { nativeSelects, segs };
    })()`);
      assert.equal(chromeAudit.nativeSelects, 0, '页面严禁存在原生 <select>');
      assert.ok(
        chromeAudit.segs.length >= 3 &&
          chromeAudit.segs.every((x) => x.hasThumb && x.thumbW > 0 && x.thumbW === x.onW),
        '概览页所有分段切换必须带平滑滑动药丸底块并精准对齐激活项: ' +
          JSON.stringify(chromeAudit.segs)
      );

      const overview = await evaluate('q(".ub").innerText');
      assert.match(overview, /Google AI Ultra/);
      assert.match(overview, /88%/);
      assert.match(overview, /98%/);
      assert.match(overview, /上次重置/);
      const times = await evaluate(
        `[-3,297,-1260,8820].map(n=>new Date(fixtureTime+n*60000).toTimeString().slice(0,5))`
      );
      for (const value of times) assert.ok(overview.includes(value), overview);
      assert.match(overview, /4\s*小时\s*57\s*分钟/);
      await capture(1);

      const bhAudit = await evaluate(`(() => {
      const c = q('.bh-canvas');
      const rect = c.getBoundingClientRect();
      const idx = c.pg.bars.findIndex((b, i) => i >= 12 && b.pct != null && b.h > 0);
      const b = c.pg.bars[idx];
      const idleV = q('.bh-v').textContent.trim();
      const idleC = q('.bh-c').textContent.trim();
      c.dispatchEvent(new PointerEvent('pointermove', { clientX: rect.left + (b.x + b.w / 2) * rect.width / c.width, clientY: rect.top + 40, bubbles: true }));
      const hoverV = q('.bh-v').textContent.trim();
      const hoverC = q('.bh-c').textContent.trim();
      const hoverIdx = c.pg.hover;
      c.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }));
      const backV = q('.bh-v').textContent.trim();
      return {
        bars: c.pg.bars.length,
        resets: c.pg.resets.length,
        hasHatch: Boolean(c.pg.hatch && c.pg.hatch.w > 0),
        idleV, idleC, hoverV, hoverC, hoverIdx, backV
      };
    })()`);
      assert.equal(bhAudit.bars, 64, '近期套餐用量应渲染 64 根细柱');
      assert.ok(bhAudit.resets >= 1, '近期套餐用量应绘制重置虚线');
      assert.equal(bhAudit.hasHatch, true, '近期套餐用量应绘制右侧 45° 斜纹区');
      assert.ok(
        bhAudit.hoverIdx >= 0 && /\d+\.\d%/.test(bhAudit.hoverV),
        '悬停单柱应原地更新左上角精确小数百分比: ' + JSON.stringify(bhAudit)
      );
      assert.notEqual(bhAudit.hoverC, bhAudit.idleC, '悬停单柱应原地更新月份日期时刻');
      assert.equal(bhAudit.backV, bhAudit.idleV, '移出画布应恢复默认剩余百分比');

      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
      });
      const refreshAudit = await evaluate(`(async () => {
      const btn = q('[data-action="refresh"]');
      const svg = btn.querySelector('svg');
      btn.click();
      await new Promise(r => setTimeout(r, 40));
      const spinningClass = btn.classList.contains('is-spin-once');
      const animCount = svg.getAnimations ? svg.getAnimations().length : 0;
      const extBtn = document.createElement('button');
      extBtn.setAttribute('data-ag-refresh-spin', 'true');
      extBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16"><path d="M13 8a5 5 0 1 1-1-3"/></svg>';
      document.body.appendChild(extBtn);
      extBtn.click();
      await new Promise(r => setTimeout(r, 30));
      const delegateSpinning = extBtn.classList.contains('is-spin-once') && extBtn.querySelector('svg').getAnimations().length >= 1;
      extBtn.remove();
      await new Promise(r => setTimeout(r, 700));
      return { spinningClass, animCount, delegateSpinning, refreshCount: window.__ubRefreshCount };
    })()`);
      assert.equal(
        refreshAudit.spinningClass,
        true,
        '点击刷新按钮应立即进入 is-spin-once 旋转状态'
      );
      assert.ok(refreshAudit.animCount >= 1, '刷新图标 SVG 应启动 WAAPI 360° 旋转动画');
      assert.equal(
        refreshAudit.delegateSpinning,
        true,
        '全插件刷新委托应为任意刷新键启动 360° 旋转动画'
      );
      assert.ok(refreshAudit.refreshCount >= 1, '刷新按钮应真实触发数据刷新');

      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
      });
      const reducedRefreshAudit = await evaluate(`(async () => {
      const btn = q('[data-action="refresh"]');
      const svg = btn.querySelector('svg');
      const beforeCount = window.__ubRefreshCount;
      btn.click();
      await new Promise(r => setTimeout(r, 40));
      const animCount = svg.getAnimations ? svg.getAnimations().length : 0;
      const extBtn = document.createElement('button');
      extBtn.setAttribute('data-ag-refresh-spin', 'true');
      extBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16"><path d="M13 8a5 5 0 1 1-1-3"/></svg>';
      document.body.appendChild(extBtn);
      extBtn.click();
      await new Promise(r => setTimeout(r, 30));
      const delegateAnimCount = extBtn.querySelector('svg').getAnimations ? extBtn.querySelector('svg').getAnimations().length : 0;
      extBtn.remove();
      await new Promise(r => setTimeout(r, 700));
      return {
        animCount,
        delegateAnimCount,
        afterSpinningClass: btn.classList.contains('is-spin-once'),
        afterAnimCount: svg.getAnimations ? svg.getAnimations().length : 0,
        refreshDelta: window.__ubRefreshCount - beforeCount
      };
    })()`);
      await cdp.send('Emulation.setEmulatedMedia', { features: [] });
      assert.equal(
        reducedRefreshAudit.animCount,
        0,
        'prefers-reduced-motion: reduce 时刷新图标 SVG 不应启动旋转动画'
      );
      assert.equal(
        reducedRefreshAudit.delegateAnimCount,
        0,
        'prefers-reduced-motion: reduce 时全插件刷新委托不应启动旋转动画'
      );
      assert.equal(
        reducedRefreshAudit.afterSpinningClass,
        false,
        'prefers-reduced-motion: reduce 刷新结束后应清理 is-spin-once'
      );
      assert.equal(
        reducedRefreshAudit.afterAnimCount,
        0,
        'prefers-reduced-motion: reduce 刷新结束后不应残留动画'
      );
      assert.ok(
        reducedRefreshAudit.refreshDelta >= 1,
        'prefers-reduced-motion: reduce 时刷新按钮仍必须触发数据刷新'
      );

      for (const k of ['low', 'full']) {
        await evaluate(`q('[data-pref="${k}"]').click()`);
        await waitForPageReady(
          cdp,
          `__testSavedPayloads.some(v=>v.uiPreferences?.usageBilling_${k})`
        );
      }
      await evaluate("press('schedule:past');press('allHistory');press('period:week')");
      assert.ok(await evaluate('q(".ub").innerText.includes("收起")'));
      await resize(870);
      await evaluate(
        'pg.scrollTop = q(".bh").parentElement.getBoundingClientRect().top - pg.getBoundingClientRect().top + pg.scrollTop - 26'
      );
      await capture(4);

      await resize(1320);
      await evaluate("press('tab:analytics');pg.scrollTop=0");
      assert.equal(await evaluate("qa('select').length"), 0, '分析页也严禁存在原生 <select>');
      assert.equal(await evaluate("q('[data-action=forward]').disabled"), true);
      assert.equal(await evaluate("qa('.chat-row').length"), 4, '聊天用量排行默认只显示 4 条');
      await capture(2);

      const usageHoverAudit = await evaluate(`(async () => {
      const waitRaf = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const c = q('.st-canvas');
      const rect = c.getBoundingClientRect();
      const labelEl = q('#ub-usage-date-label');
      const rangeText = labelEl.textContent.trim();
      const beforePcts = qa('.lg-pct').map(el => el.textContent.trim());
      const b = c.pg.bars[2];
      c.dispatchEvent(new PointerEvent('pointermove', { clientX: rect.left + (b.x + b.w / 2) * rect.width / c.width, clientY: rect.top + 40, bubbles: true }));
      await waitRaf();
      const hoverDate = labelEl.textContent.trim();
      const hoverPcts = qa('.lg-pct').map(el => el.textContent.trim());
      c.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }));
      await waitRaf();
      const backRange = labelEl.textContent.trim();
      return { rangeText, hoverDate, backRange, beforePcts, hoverPcts };
    })()`);
      assert.notEqual(
        usageHoverAudit.hoverDate,
        usageHoverAudit.rangeText,
        '悬停单柱应原地把日期范围改为该柱月份日期'
      );
      assert.equal(
        usageHoverAudit.backRange,
        usageHoverAudit.rangeText,
        '移出画布应恢复原日期范围'
      );

      await evaluate("press('prev');press('forward');press('span:30')");
      for (const group of ['model', 'effort', 'source', 'trigger', 'feature']) {
        await evaluate(`pick('group','${group}')`);
        assert.equal(await evaluate('q(".st-canvas").pg.bars.length'), 30);
        assert.ok(await evaluate('q(".legend").children.length >= 3'));
      }
      await evaluate(
        "pick('metric','requests');pick('metric','cost');pick('metric','tokens');press('span:7');press('legend:0')"
      );
      await new Promise((r) => setTimeout(r, 320));
      assert.equal(await evaluate("q('.legend button').ariaPressed"), 'false');
      await evaluate(
        "q('.legend button').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))"
      );
      assert.equal(await evaluate("qa('.legend [aria-pressed=true]').length"), 1);
      await evaluate(
        "q('.legend button').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))"
      );
      assert.ok(await evaluate("qa('.legend [aria-pressed=true]').length >= 3"));

      for (const [bg, fg] of [
        ['#2e3440', '#eceff4'],
        ['#ffffff', '#222222'],
        ['#181818', '#ececef']
      ]) {
        for (const width of [340, 520, 760, 1060]) {
          await evaluate(`document.documentElement.style.setProperty('--ag-host-bg','${bg}');document.querySelector('#host-settings-dialog').style.background='${bg}';pg.style.setProperty('--ag-host-bg','${bg}');pg.style.setProperty('--ag-host-fg','${fg}');
          pg.style.maxWidth='${width}px';pg.style.width='${width}px';pg.style.flex='none';`);
          await resize(1040, 1460);
          const metrics = await evaluate(`(() => {
          const c=q('.st-canvas'), rect=c.getBoundingClientRect(), b=c.pg.bars[3];
          c.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
          c.dispatchEvent(new MouseEvent('click',{clientX:rect.left+(b.x+b.w/2)*rect.width/c.width,clientY:rect.top+40}));
          const error = box=>Math.max(Math.abs(box.x-b.x),Math.abs(box.y-b.topY),Math.abs(box.w-b.w),Math.abs(box.h-b.h));
          return [q('.ub').scrollWidth-q('.ub').clientWidth,error(c.pg.hoverBox),error(c.pg.selBox),
            c.pg.bars.every((v,i,arr)=>!i||v.x>arr[i-1].x+arr[i-1].w),getComputedStyle(q('.ub')).backgroundColor];
        })()`);
          assert.deepEqual(metrics.slice(0, 4), [0, 1, 1, true]);
          if (bg === '#2e3440') assert.equal(metrics[4], 'rgb(46, 52, 64)');
        }
      }

      await evaluate(
        `pg.style.removeProperty('max-width');pg.style.removeProperty('width');pg.style.removeProperty('flex');`
      );
      await evaluate("press('moreChats')");
      assert.equal(
        await evaluate("qa('.chat-row').length"),
        10,
        '点击显示更多后应展示全部 10 条会话'
      );
      const chatExpandAudit = await evaluate(`(() => {
      const firstRow = q('.chat-row');
      firstRow.click();
      const detail = firstRow.nextElementSibling;
      return {
        expanded: firstRow.getAttribute('aria-expanded'),
        detailVisible: !detail.hidden,
        detailText: detail.innerText,
        hasOpenChat: Boolean(detail.querySelector('.open-chat'))
      };
    })()`);
      assert.equal(chatExpandAudit.expanded, 'true');
      assert.equal(chatExpandAudit.detailVisible, true);
      assert.match(chatExpandAudit.detailText, /模型/);
      assert.match(chatExpandAudit.detailText, /强度/);
      assert.match(chatExpandAudit.detailText, /速度/);
      assert.equal(chatExpandAudit.hasOpenChat, true);

      const lhAndLinesAudit = await evaluate(`(() => {
      const fiveRows = q('[data-col="five"]').querySelectorAll('.cy-row').length;
      const weekRows = q('[data-col="week"]').querySelectorAll('.cy-row').length;
      const firstFive = q('[data-col="five"] .cy-row');
      const initOpen = firstFive.getAttribute('aria-expanded');
      firstFive.click();
      const afterToggle = firstFive.getAttribute('aria-expanded');
      pick('limitGroup', 'model');
      const limitGroupLabel = q('[data-dd-toggle="limitGroup"] .dd-text').textContent.trim();

      // 工具活动与消息折线图交互
      const toolCanvas = q('[data-lc-canvas="tools"]');
      const tr = toolCanvas.getBoundingClientRect();
      toolCanvas.dispatchEvent(new PointerEvent('pointermove', { clientX: tr.left + tr.width * 0.6, clientY: tr.top + 40, bubbles: true }));
      const toolTipVisible = !toolCanvas.parentElement.querySelector('.tip').hidden;
      press('msgSpan:30');
      press('msgGroup:surface');
      const msgCanvas = q('[data-lc-canvas="messages"]');
      const mr = msgCanvas.getBoundingClientRect();
      msgCanvas.dispatchEvent(new PointerEvent('pointermove', { clientX: mr.left + mr.width * 0.5, clientY: mr.top + 40, bubbles: true }));
      const msgTipVisible = !msgCanvas.parentElement.querySelector('.tip').hidden;
      const msgChips = q('[data-lc="messages"]').querySelectorAll('.chip').length;
      return { fiveRows, weekRows, initOpen, afterToggle, limitGroupLabel, toolTipVisible, msgTipVisible, msgChips };
    })()`);
      assert.ok(
        lhAndLinesAudit.fiveRows >= 1 && lhAndLinesAudit.fiveRows <= 4,
        '5H 套餐用量历史默认最多显示 4 条'
      );
      assert.ok(
        lhAndLinesAudit.weekRows >= 1 && lhAndLinesAudit.weekRows <= 4,
        '每周套餐用量历史默认最多显示 4 条'
      );
      assert.equal(lhAndLinesAudit.initOpen, 'true', '套餐用量历史首项默认展开');
      assert.equal(lhAndLinesAudit.afterToggle, 'false', '点击可收起手风琴项');
      assert.equal(
        lhAndLinesAudit.limitGroupLabel,
        '按模型',
        '套餐用量历史右侧独立分类下拉应可切换'
      );
      assert.equal(lhAndLinesAudit.toolTipVisible, true, '工具活动折线图悬停应弹出读数卡');
      assert.equal(lhAndLinesAudit.msgTipVisible, true, '消息折线图悬停应弹出读数卡');
      assert.ok(lhAndLinesAudit.msgChips >= 2, '消息折线图按使用端切换后应显示系列图例胶囊');

      const openChatAudit = await evaluate(`(() => {
      const firstRow = q('.chat-row');
      if (firstRow.getAttribute('aria-expanded') !== 'true') firstRow.click();
      const btn = firstRow.nextElementSibling.querySelector('.open-chat');
      const sid = btn.dataset.action.slice('openChat:'.length);
      window.__ubOpenedSid = null;
      const fakeNav = document.createElement('button');
      fakeNav.setAttribute('data-session-id', sid);
      fakeNav.onclick = () => { window.__ubOpenedSid = sid; };
      document.body.appendChild(fakeNav);
      btn.click();
      fakeNav.remove();
      return { sid, openedSid: window.__ubOpenedSid };
    })()`);
      assert.equal(
        openChatAudit.openedSid,
        openChatAudit.sid,
        '点击「打开聊天 ↗」必须真实触发跳转回调'
      );

      await evaluate(`document.getElementById('ag-cm-host-settings-usage-billing-nav').click();`);
      await waitForPageReady(cdp, 'q(".ub")');
      await evaluate(`press('tab:analytics');pick('account','bob@example.com')`);
      assert.equal(await evaluate("qa('.chat-row').length"), 0);
      await resize(1100);
      await evaluate(`document.documentElement.style.removeProperty('--ag-host-bg');document.documentElement.classList.add('light-theme');document.documentElement.setAttribute('data-theme','light');
      document.querySelector('#host-close-settings-btn').click();
      __AGContextMeter.openPersonalProfileHome({subtab:'plan'});`);
      await waitForPageReady(cdp, `document.querySelector('[data-om-ph-subtab="usage-billing"]')`);
      await evaluate(`document.querySelector('[data-om-ph-subtab="usage-billing"]').click()`);
      await waitForPageReady(
        cdp,
        `document.querySelector('.ag-ph-billing')?.shadowRoot?.querySelector('.limit')`
      );
      await new Promise((r) => setTimeout(r, 350));
      await evaluate(`window.pg=document.querySelector('.ag-ph-billing')`);
      assert.ok(await evaluate('pg.clientWidth > 0 && q(".ub").innerText.includes("上次重置")'));
      await capture(3);
      assert.equal(
        await evaluate("getComputedStyle(q('.ub')).backgroundColor"),
        'rgb(255, 255, 255)'
      );
      await evaluate("press('plan')");
      await waitForPageReady(
        cdp,
        "document.querySelector('#ag-profile-home-page').dataset.omProfileSubtab === 'plan'"
      );
      const status = await evaluate(`(() => {
      const api = __AGContextMeter, time = Date.now();
      api.closePersonalProfileHome();
      api.setPlanStatusForTest({tierName:'Team Standard',tierSpecKey:'team_standard'});
      api.setComposerQuotaSummaryEnabledForTest(true);
      api.setTokenHistoryForTest({accountScopeKey:'alice@example.com',recentModelUsage:[
        {ts:time-30000,poolKey:'shared_gemini_main',inputTokens:12000,totalTokens:12000}
      ]});
      api.setQuotaSnapshotForTest({accountScopeKey:'alice@example.com',snapshot:{
        planTierName:'Team Standard',syncState:'fresh', fetchedAtMs:time,
        currentModel:{poolKey:'shared_gemini_main'},pools:[{
          poolKey:'shared_gemini_main',remainingFraction:.01,
          buckets:[{windowKey:'weekly',windowShort:'7d',remainingFraction:.01}]
        }]
      }});
      return api.getComposerQuotaSummaryStateForTest(time);
    })()`);
      assert.equal(status.win7dHidden, true, JSON.stringify(status));
      assert.match(status.singleText, /7D .*12.*\$/, JSON.stringify(status));
      assert.doesNotMatch(status.singleText, /1%/);
      const compact = await evaluate(`(() => {
      const mod=window.__AGCompactRightPane;
      document.body.insertAdjacentHTML('beforeend','<div data-testid="overview-panel"><div class="flex flex-col overflow-y-auto divide-y divide-border"><div>Tasks</div></div></div>');
      let clicks=0;
      const ctrl=mod.createCompactRightPaneController({document,translate:k=>__AG_T_FOR_LANG__('zh-CN',k),onExportSession:()=>clicks++});
      ctrl.render(mod.buildCompactContextModel({lang:'zh-CN',rpDetail:{sessionId:'chat',usedTokens:30,usedSource:'reported',limitTokens:500}}),
        mod.buildCompactQuotaModel({lang:'zh-CN'}));
      const chip = document.querySelector('[data-testid=ag-compact-source-chip]');
      const btn=chip.parentElement.querySelector('.ag-cp-export');
      btn.click();
      const result=[clicks,btn.title,!!document.querySelector('[data-testid=ag-compact-header-switch-full],[data-testid=ag-compact-switch-full]')];
      ctrl.dispose();
      return result;
    })()`);
      assert.equal(compact[0], 1);
      assert.ok(
        compact[1] === '导出' || compact[1] === '导出当前会话 Markdown / HTML / PDF',
        `unexpected export button title: ${compact[1]}`
      );
      assert.equal(compact[2], false);
    } finally {
      try {
        if (cdp) cdp.close();
      } catch {}
      try {
        chromeProc.kill();
      } catch {}
      try {
        server.closeAllConnections?.();
      } catch {}
      try {
        server.close();
      } catch {}
      await new Promise((r) => setTimeout(r, 300));
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
      } catch {}
    }
  }
);

function extractDivContentsByAttr(html, attrName, attrVal) {
  const marker = `<div ${attrName}="${attrVal}">`;
  const start = html.indexOf(marker);
  if (start < 0) return '';
  let i = start + marker.length;
  let depth = 1;
  while (i < html.length && depth > 0) {
    const nextOpen = html.indexOf('<div', i);
    const nextClose = html.indexOf('</div>', i);
    if (nextClose < 0) break;
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth++;
      i = nextOpen + 4;
    } else {
      depth--;
      if (depth === 0) return html.slice(start + marker.length, nextClose);
      i = nextClose + 6;
    }
  }
  return '';
}

function createMinimalBillingHost() {
  const listeners = new Map();
  const docListeners = new Map();
  const listHtmlByKey = new Map();
  let rootHtml = '';
  const root = {
    classList: { toggle() {} },
    get innerHTML() {
      return rootHtml;
    },
    set innerHTML(v) {
      rootHtml = String(v || '');
      listHtmlByKey.clear();
      for (const k of ['allHistory', 'moreChats', 'moreFive', 'moreWeek']) {
        const inner = extractDivContentsByAttr(rootHtml, 'data-ub-list', k);
        if (inner) listHtmlByKey.set(k, inner);
      }
    },
    get firstElementChild() {
      return rootHtml ? {} : null;
    },
    querySelector(sel) {
      const lm = /^\[data-ub-list="([^"]+)"\]$/.exec(sel);
      if (lm) {
        const key = lm[1];
        return {
          get innerHTML() {
            return listHtmlByKey.get(key) || '';
          },
          set innerHTML(v) {
            listHtmlByKey.set(key, String(v || ''));
          },
          querySelector() {
            return null;
          }
        };
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchClick(targetEl) {
      const event = { target: targetEl, detail: 1, shiftKey: false };
      for (const fn of listeners.get('click') || []) fn(event);
    }
  };
  const doc = {
    defaultView: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
  };
  const shadowRoot = {
    activeElement: null,
    set innerHTML(_) {},
    querySelector(sel) {
      return sel === '.ub' ? root : null;
    }
  };
  const host = {
    shadowRoot: null,
    attachShadow() {
      this.shadowRoot = shadowRoot;
      return shadowRoot;
    },
    ownerDocument: doc,
    closest() {
      return null;
    },
    isConnected: true,
    clientWidth: 1000,
    clientHeight: 800,
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 800,
    scrollWidth: 1000
  };
  return { host, root, listHtmlByKey };
}

function parseCycleMarkup(html) {
  const cycles = [];
  const re =
    /<div class="cy"><button type="button" class="cy-row" data-action="cycle:([^"]+)" aria-expanded="(true|false)">[\s\S]*?<span>([^<]*)<\/span><\/button>\s*<div class="cy-detail"([^>]*)>([\s\S]*?)<\/div><\/div>/g;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[4] || '';
    cycles.push({
      key: m[1],
      expanded: m[2] === 'true',
      usedText: m[3].trim(),
      hidden: /\bhidden\b/.test(attrs),
      lazy: /data-lazy-breakdown="1"/.test(attrs),
      detailHtml: m[5]
    });
  }
  return cycles;
}

function makeFakeCycleButton(key, initiallyOpen) {
  let expanded = initiallyOpen ? 'true' : 'false';
  const attrs = new Map();
  if (!initiallyOpen) attrs.set('data-lazy-breakdown', '1');
  const panel = {
    hidden: !initiallyOpen,
    innerHTML: '',
    animate() {},
    hasAttribute(name) {
      return attrs.has(name);
    },
    removeAttribute(name) {
      attrs.delete(name);
    }
  };
  const btn = {
    dataset: { action: 'cycle:' + key },
    nextElementSibling: panel,
    getAttribute(name) {
      return name === 'aria-expanded' ? expanded : null;
    },
    setAttribute(name, val) {
      if (name === 'aria-expanded') expanded = String(val);
    },
    closest(sel) {
      return sel === '[data-action]' ? btn : null;
    }
  };
  return { btn, panel };
}

test('limit history indexed pool rows, reset buckets, 30-day boundary straddling, and lazy breakdowns', () => {
  const prevRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  try {
    const day = 24 * hour;
    const baseNow = new Date(2026, 11, 20, 12, 0).getTime();
    const fiveEnd = baseNow + 2 * hour;
    const fiveStart = fiveEnd - 5 * hour;
    const weekEnd = baseNow + 3 * day;
    const weekStart = weekEnd - 7 * day;
    const scopeA = 'acct_a11ce00000000001';
    const scopeB = 'acct_b0b0000000000002';

    const snapA = {
      fetchedAtMs: baseNow - 5 * 60000,
      pools: [
        {
          poolKey: 'shared_gemini_main',
          remainingFraction: 0.72,
          buckets: [
            { windowKey: '5h', remainingFraction: 0.72, resetAtMs: fiveEnd },
            { windowKey: 'weekly', remainingFraction: 0.65, resetAtMs: weekEnd }
          ]
        },
        {
          poolKey: 'shared_3p_pool',
          remainingFraction: 0.8,
          buckets: [
            { windowKey: '5h', remainingFraction: 0.8, resetAtMs: fiveEnd - 30 * 60000 },
            { windowKey: 'weekly', remainingFraction: 0.9, resetAtMs: weekEnd - hour }
          ]
        }
      ]
    };
    const snapB = {
      fetchedAtMs: baseNow - 5 * 60000,
      pools: [
        {
          poolKey: 'shared_gemini_main',
          remainingFraction: 0.4,
          buckets: [
            { windowKey: '5h', remainingFraction: 0.4, resetAtMs: fiveEnd },
            { windowKey: 'weekly', remainingFraction: 0.5, resetAtMs: weekEnd }
          ]
        }
      ]
    };

    // Build cycles including a cycle straddling the 30-day cutoff:
    // cutoff = baseNow - 30 * day; straddleStart = cutoff - 2h, straddleEnd = cutoff + 3h
    const straddleEnd = baseNow - 30 * day + 3 * hour;
    const straddleStart = straddleEnd - 5 * hour;
    const histEnds = [
      fiveStart,
      fiveStart - 5 * hour,
      fiveStart - 10 * hour,
      fiveStart - 15 * hour,
      fiveStart - 20 * hour,
      straddleEnd
    ];

    const fiveSnapshots = [];
    const fiveVerifiedResets = [];
    for (let i = histEnds.length - 1; i >= 0; i--) {
      const endMs = histEnds[i];
      const startMs = endMs - 5 * hour;
      fiveSnapshots.push({ ts: startMs + 30 * 60000, pct: 90 - i * 5, resetAtMs: endMs });
      fiveSnapshots.push({
        ts: endMs - 30 * 60000,
        pct: 40 + i * 5,
        resetAtMs: i === 0 ? null : endMs
      });
      fiveVerifiedResets.push({
        resetAtMs: endMs,
        prevPct: 40 + i * 5,
        nextPct: 100,
        nextResetAtMs: endMs + 5 * hour
      });
    }
    fiveSnapshots.push({ ts: baseNow - 5 * 60000, pct: 72, resetAtMs: fiveEnd });

    const weekSnapshots = [];
    const weekVerifiedResets = [];
    for (let i = 4; i >= 1; i--) {
      const endMs = weekStart - (i - 1) * 7 * day;
      const startMs = endMs - 7 * day;
      weekSnapshots.push({ ts: startMs + day, pct: 85, resetAtMs: endMs });
      weekSnapshots.push({ ts: endMs - day, pct: 35 + i * 5, resetAtMs: endMs });
      weekVerifiedResets.push({
        resetAtMs: endMs,
        prevPct: 35 + i * 5,
        nextPct: 100,
        nextResetAtMs: endMs + 7 * day
      });
    }
    weekSnapshots.push({ ts: baseNow - 5 * 60000, pct: 65, resetAtMs: weekEnd });

    const quotaLedgerA = {
      ok: true,
      accountScopeKey: scopeA,
      windowKey: 'weekly',
      pools: ['shared_gemini_main'],
      byPool: { shared_gemini_main: { dailyMap: {}, recentSnapshots: [] } },
      rawTimelineByWindow: {
        '5h': {
          shared_gemini_main: { snapshots: fiveSnapshots, verifiedResets: fiveVerifiedResets }
        },
        weekly: {
          shared_gemini_main: { snapshots: weekSnapshots, verifiedResets: weekVerifiedResets }
        }
      }
    };

    // Labels: 0:scopeA, 1:scopeB, 2:sess1, 3:Gemini, 4:Claude, 5:High, 6:shared_gemini_main, 7:shared_3p_pool, 8:chat, 9:terminal
    const labels = [
      scopeA,
      scopeB,
      'sess1',
      'Gemini 2.5 Pro',
      'Claude 4 Sonnet',
      'High',
      'shared_gemini_main',
      'shared_3p_pool',
      'chat',
      'terminal'
    ];
    // Unsorted calls: include calls BEFORE 30-day cutoff inside straddle cycle, and calls in other cycles
    const calls = [
      // Current 5h cycle (scopeA): 1000 chat (Gemini) + 3000 terminal (Claude)
      [fiveStart + 60 * 60000, 0, 2, 3, 5, 6, 1, 0, 1000, 0, 0.1, 0, 3, 0, 100, 8],
      [fiveStart + 90 * 60000, 0, 2, 4, 5, 6, 1, 0, 3000, 0, 0.3, 0, 4, 0, 100, 9],
      // Previous 5h cycle (histEnds[0] = fiveStart): 2000 chat (Gemini) + 6000 terminal (Claude)
      [fiveStart - 2 * hour, 0, 2, 4, 5, 6, 1, 0, 6000, 0, 0.6, 0, 4, 0, 100, 9],
      [fiveStart - 4 * hour, 0, 2, 3, 5, 6, 1, 0, 2000, 0, 0.2, 0, 3, 0, 100, 8],
      // Straddling 30-day boundary cycle: one call BEFORE cutoff (baseNow - 30*day - 1h), one AFTER cutoff (baseNow - 30*day + 1h)
      [straddleStart + hour, 0, 2, 3, 5, 6, 1, 0, 4000, 0, 0.4, 0, 3, 0, 100, 8],
      [straddleEnd - hour, 0, 2, 4, 5, 6, 1, 0, 1000, 0, 0.1, 0, 4, 0, 100, 9],
      // Weekly historical cycle (weekStart - 7d .. weekStart): 5000 chat (Gemini)
      [weekStart - 2 * day, 0, 2, 3, 5, 6, 1, 0, 5000, 0, 0.5, 0, 3, 0, 100, 8],
      // Account B call in current 5h cycle: only Claude/terminal
      [fiveStart + 30 * 60000, 1, 2, 4, 5, 6, 1, 0, 9000, 0, 0.9, 0, 4, 0, 100, 9]
    ];

    // Pre-seed reset journal with minute-bucket boundary events (+59s matches, -59s matches, +60s does not)
    const store = new Map();
    const storageKey = 'ag-usage-resets-v1:' + scopeA;
    store.set(
      storageKey,
      JSON.stringify({
        last: {},
        restored: 0,
        events: [
          {
            pool: 'shared_gemini_main:five',
            resetAtMs: histEnds[0] + 59000,
            prevRemainingPct: 12,
            estimated: false
          },
          {
            pool: 'shared_gemini_main:five',
            resetAtMs: histEnds[1] - 59000,
            prevRemainingPct: 23,
            estimated: false
          },
          {
            pool: 'shared_gemini_main:five',
            resetAtMs: histEnds[2] + 60000,
            prevRemainingPct: 99,
            estimated: false
          }
        ]
      })
    );

    let raw = { usageBilling: { labels, calls }, accountScopeKey: scopeA };
    const api = create({
      t: (k) => k,
      now: () => baseNow,
      storage: { getItem: (k) => store.get(k), setItem: (k, v) => store.set(k, v) },
      preferences: () => ({}),
      read: () => ({
        raw,
        scope: scopeA,
        snapshot: snapA,
        quotaLedger: quotaLedgerA,
        intervals: [],
        accounts: [
          {
            isActive: true,
            accountScopeKey: scopeA,
            email: 'alpha@example.com',
            quotaSnapshot: snapA,
            lastQuotaUpdatedAtMs: snapA.fetchedAtMs
          },
          {
            isActive: false,
            accountScopeKey: scopeB,
            email: 'beta@example.com',
            quotaSnapshot: snapB,
            lastQuotaUpdatedAtMs: snapB.fetchedAtMs
          }
        ]
      })
    });

    const { host, root, listHtmlByKey } = createMinimalBillingHost();
    const inst = api.mount(host);
    try {
      // Switch to analytics tab
      inst.state.tab = 'analytics';
      inst.render({ force: true });

      const fiveInitial = parseCycleMarkup(listHtmlByKey.get('moreFive'));
      const weekInitial = parseCycleMarkup(listHtmlByKey.get('moreWeek'));
      assert.equal(fiveInitial.length, 4, '默认展示 4 条 5H 周期');
      assert.equal(weekInitial.length, 4, '默认展示 4 条 Weekly 周期');

      // First item is open and eagerly rendered; collapsed items are lazy
      assert.equal(fiveInitial[0].expanded, true);
      assert.equal(fiveInitial[0].lazy, false);
      assert.ok(fiveInitial[0].detailHtml.includes('cy-item'), '首项默认展开应立即渲染明细');
      for (let i = 1; i < fiveInitial.length; i++) {
        assert.equal(fiveInitial[i].expanded, false);
        assert.equal(fiveInitial[i].hidden, true);
        assert.equal(fiveInitial[i].lazy, true, '折叠项应带 data-lazy-breakdown="1"');
        assert.equal(fiveInitial[i].detailHtml, '', '折叠项初始不渲染明细 HTML');
      }

      // Verify minute-bucket boundary matching on histEnds[0] (+59s -> prevRemainingPct=12 -> used=88.0%)
      const byKeyFive = new Map(fiveInitial.map((c) => [c.key, c]));
      const k0 = `five|shared_gemini_main:five|${histEnds[0] - 5 * hour}`;
      const k1 = `five|shared_gemini_main:five|${histEnds[1] - 5 * hour}`;
      const k2 = `five|shared_gemini_main:five|${histEnds[2] - 5 * hour}`;
      assert.equal(
        byKeyFive.get(k0)?.usedText,
        '88.0%',
        '+59s 跨分钟桶事件应命中 prevRemainingPct=12 -> 88.0%'
      );

      // Lazy expand k0: 2000 chat (25% of 88% = 22%) + 6000 terminal (75% of 88% = 66%)
      const fake0 = makeFakeCycleButton(k0, false);
      root.dispatchClick(fake0.btn);
      assert.equal(fake0.btn.getAttribute('aria-expanded'), 'true');
      assert.equal(fake0.panel.hidden, false);
      assert.equal(
        fake0.panel.hasAttribute('data-lazy-breakdown'),
        false,
        '展开后应移除 data-lazy-breakdown'
      );
      assert.match(fake0.panel.innerHTML, /66\.0%/, '展开 k0 后应包含 terminal 75% * 88% = 66.0%');
      assert.match(fake0.panel.innerHTML, /22\.0%/, '展开 k0 后应包含 chat 25% * 88% = 22.0%');

      // Toggle moreFive in place -> exposes k1, k2, straddling 30-day cycle and preserves week cycleItemsByKey
      const moreFiveBtn = {
        dataset: { action: 'moreFive' },
        closest(sel) {
          return sel === '[data-action]' ? moreFiveBtn : null;
        }
      };
      root.dispatchClick(moreFiveBtn);
      const fiveAll = parseCycleMarkup(listHtmlByKey.get('moreFive'));
      const byKeyAll = new Map(fiveAll.map((c) => [c.key, c]));
      assert.equal(
        byKeyAll.get(k1)?.usedText,
        '77.0%',
        '-59s 跨分钟桶事件应命中 prevRemainingPct=23 -> 77.0%'
      );
      assert.notEqual(
        byKeyAll.get(k2)?.usedText,
        '1.0%',
        '+60s 边界外事件不得误匹配 prevRemainingPct=99'
      );
      const straddleKey = `five|shared_gemini_main:five|${straddleStart}`;
      const straddleCycle = byKeyAll.get(straddleKey);
      assert.ok(straddleCycle, '展开 moreFive 后应包含跨 30 天边界的周期');

      // Expand straddling cycle: 4000 tokens before cutoff + 1000 tokens after cutoff = 80% / 20% split
      // Snapshot endPct for i=5 is 40 + 5*5 = 65 -> used = 35% -> 28.0% and 7.0%
      const fakeStraddle = makeFakeCycleButton(straddleKey, false);
      root.dispatchClick(fakeStraddle.btn);
      assert.equal(
        fakeStraddle.panel.hasAttribute('data-lazy-breakdown'),
        false,
        '首次展开后应移除 data-lazy-breakdown'
      );
      assert.match(
        fakeStraddle.panel.innerHTML,
        /28\.0%/,
        '跨 30 天边界周期必须计入 cutoff 之前的 4000 token (80% * 35% = 28.0%)'
      );
      assert.match(
        fakeStraddle.panel.innerHTML,
        /7\.0%/,
        '跨 30 天边界周期必须计入 cutoff 之后的 1000 token (20% * 35% = 7.0%)'
      );

      // Collapse -> render (seeds collapsed signature) -> update pre-cutoff row from 4000 to 1000 -> render (hits early return) -> reopen
      root.dispatchClick(fakeStraddle.btn);
      assert.equal(fakeStraddle.btn.getAttribute('aria-expanded'), 'false');
      assert.equal(fakeStraddle.panel.hidden, true);
      inst.render();
      const updatedCalls = calls.map((c, idx) =>
        idx === 4 ? [...c.slice(0, 8), 1000, ...c.slice(9)] : c
      );
      raw = { usageBilling: { labels, calls: updatedCalls }, accountScopeKey: scopeA };
      inst.render();
      root.dispatchClick(fakeStraddle.btn);
      assert.equal(fakeStraddle.btn.getAttribute('aria-expanded'), 'true');
      assert.equal(fakeStraddle.panel.hidden, false);
      assert.equal(
        (fakeStraddle.panel.innerHTML.match(/17\.5%/g) || []).length,
        2,
        '折叠后更新底层数据并重新展开应按最新 1000/1000 权重重算为双 17.5%'
      );
      assert.doesNotMatch(
        fakeStraddle.panel.innerHTML,
        /28\.0%/,
        '重新展开后不得残留旧的 28.0% 明细'
      );
      assert.doesNotMatch(
        fakeStraddle.panel.innerHTML,
        /7\.0%/,
        '重新展开后不得残留旧的 7.0% 明细'
      );

      // Week column lazy expansion still works after patching moreFive in place
      const weekKey1 = weekInitial[1].key;
      const fakeWeek1 = makeFakeCycleButton(weekKey1, false);
      root.dispatchClick(fakeWeek1.btn);
      assert.equal(fakeWeek1.panel.hasAttribute('data-lazy-breakdown'), false);
      assert.ok(
        fakeWeek1.panel.innerHTML.length > 0,
        'moreFive 局部更新不得清空 week 列的 cycleItemsByKey'
      );

      // Switch limitGroup to 'model' -> lazy expansion renders model labels instead of feature labels
      const groupOpt = {
        dataset: { ddPick: 'limitGroup', value: 'model' },
        closest(sel) {
          return sel === '[data-dd-pick]' ? groupOpt : null;
        }
      };
      root.dispatchClick(groupOpt);
      const fakeStraddleModel = makeFakeCycleButton(straddleKey, false);
      root.dispatchClick(fakeStraddleModel.btn);
      assert.match(
        fakeStraddleModel.panel.innerHTML,
        /Gemini 2\.5/,
        '切换 limitGroup=model 后懒加载明细应按模型分组'
      );
      assert.match(
        fakeStraddleModel.panel.innerHTML,
        /Claude 4/,
        '切换 limitGroup=model 后懒加载明细应包含 Claude 4'
      );

      // Switch account to scopeB -> rowsByPool and cycleItemsByKey refresh without leaking scopeA rows
      const acctOpt = {
        dataset: { ddPick: 'account', value: scopeB },
        closest(sel) {
          return sel === '[data-dd-pick]' ? acctOpt : null;
        }
      };
      root.dispatchClick(acctOpt);
      const fiveB = parseCycleMarkup(listHtmlByKey.get('moreFive'));
      assert.equal(fiveB.length, 1, '切换到账户 B 后仅展示账户 B 的当前 5H 周期');
      assert.equal(fiveB[0].usedText, '60.0%', '账户 B 剩余 40% 对应已用 60.0%');
      assert.match(fiveB[0].detailHtml, /Claude 4/, '账户 B 明细应为 Claude 4');
      assert.doesNotMatch(fiveB[0].detailHtml, /Gemini 2\.5/, '账户 B 明细不得泄露账户 A 的模型');
    } finally {
      inst.destroy();
    }
  } finally {
    globalThis.ResizeObserver = prevRO;
  }
});

test('limit history scales cleanly across 3 pools, 435 five-hour cycles, and 25,000 rows', () => {
  const prevRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  try {
    const day = 24 * hour;
    const baseNow = new Date(2026, 11, 20, 12, 0).getTime();
    const scope = 'acct_be0c400000000003';
    const poolKeys = ['shared_gemini_main', 'shared_3p_pool', 'shared_pro_pool'];
    const fiveSpan = 5 * hour;
    const cyclesPerPool = 145;

    const pools = poolKeys.map((poolKey, pIdx) => ({
      poolKey,
      remainingFraction: 0.75,
      buckets: [
        { windowKey: '5h', remainingFraction: 0.75, resetAtMs: baseNow + (2 + pIdx) * hour },
        { windowKey: 'weekly', remainingFraction: 0.8, resetAtMs: baseNow + 4 * day }
      ]
    }));
    const snap = { fetchedAtMs: baseNow - 60000, pools };

    const rawFiveTimeline = {};
    for (let p = 0; p < poolKeys.length; p++) {
      const poolKey = poolKeys[p];
      const curEnd = pools[p].buckets[0].resetAtMs;
      const curStart = curEnd - fiveSpan;
      const snapshots = [];
      const verifiedResets = [];
      for (let c = cyclesPerPool - 1; c >= 1; c--) {
        const endMs = curStart - (c - 1) * fiveSpan;
        const startMs = endMs - fiveSpan;
        snapshots.push({ ts: startMs + 30 * 60000, pct: 95, resetAtMs: endMs });
        snapshots.push({ ts: endMs - 30 * 60000, pct: 60, resetAtMs: endMs });
        verifiedResets.push({
          resetAtMs: endMs,
          prevPct: 60,
          nextPct: 100,
          nextResetAtMs: endMs + fiveSpan
        });
      }
      snapshots.push({ ts: baseNow - 60000, pct: 75, resetAtMs: curEnd });
      rawFiveTimeline[poolKey] = { snapshots, verifiedResets };
    }

    const labels = [
      scope,
      'sess',
      'Gemini 2.5 Pro',
      'Claude 4 Sonnet',
      'High',
      ...poolKeys,
      'chat',
      'terminal'
    ];
    const totalRows = 25000;
    const calls = new Array(totalRows);
    for (let i = 0; i < totalRows; i++) {
      // Deterministic unsorted timestamps across 31 days and 3 pools
      const ts = baseNow - ((i * 107119) % (31 * day));
      const poolIdx = 5 + (i % 3);
      const modelIdx = 2 + (i % 2);
      const featIdx = 8 + (i % 2);
      calls[i] = [
        ts,
        0,
        1,
        modelIdx,
        4,
        poolIdx,
        1,
        0,
        1000,
        500,
        0.05,
        0,
        modelIdx,
        0,
        100,
        featIdx
      ];
    }

    const raw = { usageBilling: { labels, calls }, accountScopeKey: scope };
    const quotaLedger = {
      ok: true,
      accountScopeKey: scope,
      windowKey: 'weekly',
      pools: poolKeys,
      byPool: {},
      rawTimelineByWindow: { '5h': rawFiveTimeline }
    };

    const api = create({
      t: (k) => k,
      now: () => baseNow,
      storage: { getItem: () => null, setItem() {} },
      preferences: () => ({}),
      read: () => ({
        raw,
        scope,
        snapshot: snap,
        quotaLedger,
        intervals: [],
        accounts: [
          {
            isActive: true,
            accountScopeKey: scope,
            email: 'bench@example.com',
            quotaSnapshot: snap,
            lastQuotaUpdatedAtMs: snap.fetchedAtMs
          }
        ]
      })
    });

    const { host, root, listHtmlByKey } = createMinimalBillingHost();
    const inst = api.mount(host);
    try {
      inst.state.tab = 'analytics';
      inst.state.moreFive = true;
      inst.render({ force: true });

      const rendered = parseCycleMarkup(listHtmlByKey.get('moreFive'));
      assert.ok(
        rendered.length >= 430,
        `3 个池 30 天应渲染约 435 个 5H 周期，实际=${rendered.length}`
      );
      assert.equal(rendered[0].lazy, false);
      assert.ok(
        rendered.slice(1).every((c) => c.lazy && c.detailHtml === ''),
        '除首项外其余折叠周期均应懒加载'
      );

      // Measure repeated limitHistory refreshes (moreFive toggle back and forth uses cached rowsByPool)
      const toggleBtn = {
        dataset: { action: 'moreFive' },
        closest(sel) {
          return sel === '[data-action]' ? toggleBtn : null;
        }
      };
      const times = [];
      for (let i = 0; i < 5; i++) {
        inst.state.moreFive = false;
        const t0 = performance.now();
        root.dispatchClick(toggleBtn); // expands all ~435 cycles via patchListSectionInPlace('moreFive')
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      const medianMs = times[2];
      assert.ok(
        medianMs < 150,
        `25,000 行 / 435 周期 limitHistory 中位耗时应远低于线性扫描，实际=${medianMs.toFixed(2)}ms`
      );
    } finally {
      inst.destroy();
    }
  } finally {
    globalThis.ResizeObserver = prevRO;
  }
});

test('pre-render fingerprint guard skips ledger/overview/analytics on unchanged refreshes and repaints on real input changes', async () => {
  const prevRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  try {
    const day = 24 * hour;
    let curNow = new Date(2026, 11, 20, 23, 58, 10).getTime();
    const scopeA = 'acct_f1a0000000000001';
    const scopeB = 'acct_f1b0000000000002';
    const poolKeys = ['shared_gemini_main', 'shared_3p_pool'];

    let remainingA = 0.72;
    const makeSnap = (rem, fetchedAt) => ({
      fetchedAtMs: fetchedAt,
      pools: [
        {
          poolKey: 'shared_gemini_main',
          remainingFraction: rem,
          buckets: [
            { windowKey: '5h', remainingFraction: rem, resetAtMs: curNow + 2 * hour + 30 * 60000 },
            { windowKey: 'weekly', remainingFraction: 0.8, resetAtMs: curNow + 4 * day }
          ]
        },
        {
          poolKey: 'shared_3p_pool',
          remainingFraction: 0.65,
          buckets: [
            { windowKey: '5h', remainingFraction: 0.65, resetAtMs: curNow + 3 * hour },
            { windowKey: 'weekly', remainingFraction: 0.75, resetAtMs: curNow + 5 * day }
          ]
        }
      ]
    });

    const labels = [
      scopeA,
      scopeB,
      'sess1',
      'Gemini 2.5 Pro',
      'Claude 4 Sonnet',
      'High',
      ...poolKeys,
      'chat',
      'terminal'
    ];
    const totalRows = 20000;
    const baseCalls = new Array(totalRows);
    for (let i = 0; i < totalRows; i++) {
      const ts = curNow - ((i * 107119) % (29 * day));
      baseCalls[i] = [
        ts,
        i % 20 === 0 ? 1 : 0,
        2,
        3 + (i % 2),
        5,
        6 + (i % 2),
        1,
        50,
        1000,
        400,
        0.04,
        0,
        3 + (i % 2),
        [1, 0, 0, 0],
        95,
        8 + (i % 2)
      ];
    }

    let interiorCallReads = 0;
    const wrapCalls = (arr) =>
      new Proxy(arr, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) {
            const idx = Number(prop);
            if (idx > 0 && idx < target.length - 1 && idx !== target.length >>> 1) {
              interiorCallReads++;
            }
          }
          return Reflect.get(target, prop, receiver);
        }
      });

    let rawRevision = 'rev-1';
    let callsBacking = baseCalls;
    const makeRaw = () => ({
      revision: rawRevision,
      accountScopeKey: scopeA,
      usageBilling: {
        labels: [...labels],
        calls: wrapCalls([...callsBacking]),
        titles: { sess1: 'Main Session' }
      },
      crossSessionInsights: { sessionArchives: [] }
    });
    let currentRaw = makeRaw();

    let curLight = false;
    let curPlan = { tierName: 'Pro', officialPriceMonthly: 20, currency: 'USD' };
    let curAutoStart = {
      accountScopeKey: scopeA,
      pools: { shared_gemini_main: { windows: { '5h': { enabled: true, state: 'armed' } } } }
    };
    let curQuotaLedgerRev = 1;
    let curQuotaLedger = {
      ok: true,
      revision: 1,
      accountScopeKey: scopeA,
      windowKey: 'weekly',
      byPool: {
        shared_gemini_main: { weeklyCapacity: { approxTotalTokens: 75000000 }, recentSnapshots: [] }
      },
      rawTimelineByWindow: { '5h': {}, weekly: {} }
    };
    let curIntervals = [];
    let curPrefs = { usageBilling_low: false, usageBilling_full: false };
    let quotaLedgerFetches = 0;
    let overviewTRuns = 0;
    let analyticsTRuns = 0;

    let domWrites = 0;
    let lastLightArg = null;
    let exportTriggerQueries = 0;
    let html = '';
    const listeners = new Map();
    const root = {
      classList: {
        toggle(cls, val) {
          if (cls === 'light') lastLightArg = val;
        },
        add() {},
        remove() {}
      },
      get firstElementChild() {
        return html ? {} : null;
      },
      get innerHTML() {
        return html;
      },
      set innerHTML(v) {
        domWrites++;
        html = String(v || '');
      },
      querySelector(sel) {
        if (sel === '[data-dd-toggle="usageExport"]') {
          exportTriggerQueries++;
        }
        return null;
      },
      querySelectorAll() {
        return [];
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {}
    };
    const shadowRoot = {
      activeElement: null,
      set innerHTML(_) {},
      querySelector(sel) {
        return sel === '.ub' ? root : null;
      }
    };
    const host = {
      shadowRoot: null,
      attachShadow() {
        this.shadowRoot = shadowRoot;
        return shadowRoot;
      },
      ownerDocument: { addEventListener() {}, removeEventListener() {} },
      closest() {
        return null;
      },
      isConnected: true,
      clientWidth: 1000,
      clientHeight: 800
    };

    const api = create({
      t(key) {
        if (key === 'usageBilling.plan') overviewTRuns++;
        if (key === 'usageBilling.usage') analyticsTRuns++;
        return key;
      },
      now: () => curNow,
      storage: { getItem: () => null, setItem() {} },
      preferences: () => curPrefs,
      getQuotaLedgerRevision: () => curQuotaLedgerRev,
      getQuotaLedger: () => {
        quotaLedgerFetches++;
        return curQuotaLedger;
      },
      read: () => {
        const snapA = makeSnap(remainingA, curNow - 30000);
        const snapB = makeSnap(0.4, curNow - 30000);
        return {
          raw: currentRaw,
          scope: scopeA,
          plan: curPlan,
          snapshot: snapA,
          quotaAutoStart: curAutoStart,
          quotaLedger: curQuotaLedger,
          intervals: curIntervals,
          accounts: [
            {
              isActive: true,
              accountScopeKey: scopeA,
              email: 'alpha@example.com',
              quotaSnapshot: snapA,
              lastQuotaUpdatedAtMs: snapA.fetchedAtMs
            },
            {
              isActive: false,
              accountScopeKey: scopeB,
              email: 'beta@example.com',
              quotaSnapshot: snapB,
              lastQuotaUpdatedAtMs: snapB.fetchedAtMs
            }
          ]
        };
      }
    });

    const inst = api.mount(host, { light: () => curLight });
    try {
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(quotaLedgerFetches, 1, 'initial mount should request quota ledger once');
      assert.equal(domWrites, 1, 'initial mount should paint once');
      assert.ok(interiorCallReads > 0, 'initial mount should scan calls in ledger()');
      assert.equal(overviewTRuns, 1, 'initial mount should run overview()');

      // 1. Unchanged same-reference refresh on overview skips ledger() and overview()
      interiorCallReads = 0;
      overviewTRuns = 0;
      domWrites = 0;
      exportTriggerQueries = 0;
      inst.render();
      assert.equal(domWrites, 0, 'same-ref noop on overview must not write DOM');
      assert.equal(interiorCallReads, 0, 'same-ref noop on overview must skip ledger()');
      assert.equal(overviewTRuns, 0, 'same-ref noop on overview must skip overview()');
      assert.equal(lastLightArg, false, 'noop must keep light class updated');
      assert.ok(exportTriggerQueries > 0, 'noop must preserve syncExportUiInPlace() side effect');

      // 2. Unchanged fresh-cloned data.raw refresh on overview skips ledger() and overview()
      currentRaw = makeRaw();
      inst.render();
      assert.equal(domWrites, 0, 'fresh-clone noop on overview must not write DOM');
      assert.equal(interiorCallReads, 0, 'fresh-clone noop on overview must skip ledger()');
      assert.equal(overviewTRuns, 0, 'fresh-clone noop on overview must skip overview()');

      // 3. Switch to analytics with fresh-cloned data.raw: repaints DOM, reuses cached rows without re-running ledger()
      currentRaw = makeRaw();
      inst.state.tab = 'analytics';
      inst.render();
      assert.equal(domWrites, 1, 'tab change must invalidate fingerprint and repaint');
      assert.ok(analyticsTRuns > 0, 'tab change to analytics must run analytics()');
      assert.equal(
        interiorCallReads,
        0,
        'fresh-clone with identical structural ledger key must reuse cached rows/rowsByPool'
      );

      // 4. Unchanged same-ref and fresh-clone refreshes on analytics skip ledger() and analytics()
      domWrites = 0;
      analyticsTRuns = 0;
      interiorCallReads = 0;
      inst.render();
      currentRaw = makeRaw();
      inst.render();
      assert.equal(domWrites, 0, 'noop renders on analytics must not write DOM');
      assert.equal(interiorCallReads, 0, 'noop renders on analytics must skip ledger()');
      assert.equal(analyticsTRuns, 0, 'noop renders on analytics must skip analytics()');

      // 5. Real input changes invalidate the fingerprint and update the DOM
      const expectInvalidation = (label, mutate) => {
        const beforeWrites = domWrites;
        mutate();
        inst.render();
        assert.ok(domWrites > beforeWrites, `${label} must invalidate fingerprint and repaint`);
      };

      expectInvalidation('filter span change', () => {
        inst.state.span = 30;
      });
      expectInvalidation('filter group change', () => {
        inst.state.group = 'model';
      });
      expectInvalidation('filter metric change', () => {
        inst.state.metric = 'cost';
      });
      expectInvalidation('limitGroup change', () => {
        inst.state.limitGroup = 'model';
      });
      expectInvalidation('theme light change', () => {
        curLight = true;
      });
      assert.equal(lastLightArg, true, 'light class must toggle to true');
      expectInvalidation('tab back to overview', () => {
        inst.state.tab = 'overview';
      });
      expectInvalidation('period change', () => {
        inst.state.period = 'week';
      });
      expectInvalidation('quota limits change', () => {
        remainingA = 0.51;
      });
      expectInvalidation('price tier change', () => {
        curPlan = { tierName: 'Ultra', officialPriceMonthly: 200, currency: 'USD' };
      });
      expectInvalidation('preference toggle', () => {
        curPrefs = { usageBilling_low: true, usageBilling_full: false };
      });
      expectInvalidation('minute boundary change', () => {
        curNow += 60000;
      });
      expectInvalidation('local day rollover change', () => {
        curNow += 3 * 60000;
      });
      expectInvalidation('quota ledger revision & capacity change', () => {
        curQuotaLedgerRev = 2;
        curQuotaLedger = {
          ...curQuotaLedger,
          revision: 2,
          byPool: {
            shared_gemini_main: {
              weeklyCapacity: { approxTotalTokens: 90000000 },
              recentSnapshots: []
            }
          }
        };
      });
      await Promise.resolve();
      await Promise.resolve();
      assert.ok(
        quotaLedgerFetches >= 2,
        'requestQuotaLedgerFor must keep running on revision bumps'
      );
      expectInvalidation('auto-start state change on unstarted full pool', () => {
        curAutoStart = {
          accountScopeKey: scopeA,
          pools: {
            shared_gemini_main: {
              windows: { '5h': { enabled: true, state: 'cooldown', untilMs: curNow + 5 * 60000 } }
            }
          }
        };
        remainingA = 1;
      });
      expectInvalidation('schedule switch to past', () => {
        inst.state.schedule = 'past';
      });
      expectInvalidation('intervals change', () => {
        curIntervals = [
          {
            accountScopeKey: scopeA,
            poolKey: 'shared_gemini_main',
            startAtMs: curNow - 2 * hour,
            endAtMs: curNow - hour,
            bucketDeltas: {
              '5h': {
                startRemainingPct: 90,
                endRemainingPct: 70,
                resetDetected: true,
                resetAtMs: curNow + 4 * hour
              }
            }
          }
        ];
      });
      expectInvalidation('account switch', () => {
        inst.state.account = scopeB;
      });
      expectInvalidation('ledger row append & revision bump', () => {
        inst.state.account = scopeA;
        rawRevision = 'rev-2';
        callsBacking = [
          ...baseCalls,
          [curNow - 1000, 0, 2, 3, 5, 6, 1, 0, 5000, 2000, 0.5, 0, 3, [1, 0, 0, 0], 95, 8]
        ];
        currentRaw = makeRaw();
      });
    } finally {
      inst.destroy();
    }
  } finally {
    globalThis.ResizeObserver = prevRO;
  }
});

test('pre-render fingerprint invalidates on peer account quota/plan updates, middle interval bucketDeltas edits, and revisionless raw mutations', () => {
  const prevRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  try {
    const day = 24 * hour;
    const baseNow = new Date(2026, 11, 20, 14, 0, 0).getTime();
    const scopeA = 'acct_revfix_0000000001';
    const scopeB = 'acct_revfix_0000000002';

    const snapA = {
      fetchedAtMs: baseNow - 30000,
      pools: [
        {
          poolKey: 'shared_gemini_main',
          remainingFraction: 1,
          buckets: [
            { windowKey: '5h', remainingFraction: 1, resetAtMs: baseNow + 5 * hour },
            { windowKey: 'weekly', remainingFraction: 1, resetAtMs: baseNow + 7 * day }
          ]
        }
      ]
    };

    let peerEstTotal = 20000000;
    let peerRemaining = 0.6;
    let peerFetchedAt = baseNow - 30000;
    let peerPlan = { tierName: 'Pro', officialPriceMonthly: 20, currency: 'USD' };
    const makePeerSnap = () => ({
      fetchedAtMs: peerFetchedAt,
      pools: [
        {
          poolKey: 'shared_gemini_main',
          remainingFraction: peerRemaining,
          buckets: [
            {
              windowKey: '5h',
              remainingFraction: peerRemaining,
              resetAtMs: baseNow + 3 * hour,
              tokenEstimate: { estSource: 'observed', estTotalTokens: peerEstTotal }
            },
            {
              windowKey: 'weekly',
              remainingFraction: 0.8,
              resetAtMs: baseNow + 5 * day,
              tokenEstimate: { estSource: 'observed', estTotalTokens: peerEstTotal * 4 }
            }
          ]
        }
      ]
    });

    const labels = [scopeA, 'sess1', 'Gemini 2.5 Pro', 'High', 'shared_gemini_main', 'chat'];
    const makeCalls = (row2InputTokens) =>
      Array.from({ length: 10 }, (_, idx) => [
        baseNow - (10 - idx) * 60000,
        0,
        1,
        2,
        3,
        4,
        1,
        0,
        idx === 2 ? row2InputTokens : 400000,
        100000,
        0.02,
        0,
        2,
        [1, 0, 0, 0],
        95,
        5
      ]);

    let currentRaw = {
      accountScopeKey: scopeA,
      usageBilling: {
        labels,
        calls: makeCalls(1000),
        titles: { sess1: 'Initial Session Title' }
      },
      crossSessionInsights: { sessionArchives: [] }
    };

    let curIntervals = [];
    const makeThreeIntervals = () => [
      {
        accountScopeKey: scopeA,
        poolKey: 'shared_gemini_main',
        startAtMs: baseNow - 12 * hour,
        endAtMs: baseNow - 10 * hour,
        totalTokens: 500000,
        bucketDeltas: { '5h': { startRemainingPct: 95, endRemainingPct: 85, resetDetected: false } }
      },
      {
        accountScopeKey: scopeA,
        poolKey: 'shared_gemini_main',
        startAtMs: baseNow - 8 * hour,
        endAtMs: baseNow - 6 * hour,
        totalTokens: 800000,
        bucketDeltas: {
          '5h': {
            startRemainingPct: 85,
            endRemainingPct: 65,
            resetDetected: false,
            resetAtMs: baseNow - 5 * hour
          }
        }
      },
      {
        accountScopeKey: scopeA,
        poolKey: 'shared_gemini_main',
        startAtMs: baseNow - 4 * hour,
        endAtMs: baseNow - 2 * hour,
        totalTokens: 400000,
        bucketDeltas: {
          '5h': { startRemainingPct: 100, endRemainingPct: 90, resetDetected: false }
        }
      }
    ];

    let domWrites = 0;
    let html = '';
    const root = {
      classList: { toggle() {}, add() {}, remove() {} },
      get firstElementChild() {
        return html ? {} : null;
      },
      get innerHTML() {
        return html;
      },
      set innerHTML(v) {
        domWrites++;
        html = String(v || '');
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      addEventListener() {},
      removeEventListener() {}
    };
    const shadowRoot = {
      activeElement: null,
      set innerHTML(_) {},
      querySelector(sel) {
        return sel === '.ub' ? root : null;
      }
    };
    const host = {
      shadowRoot: null,
      attachShadow() {
        this.shadowRoot = shadowRoot;
        return shadowRoot;
      },
      ownerDocument: { addEventListener() {}, removeEventListener() {} },
      closest() {
        return null;
      },
      isConnected: true,
      clientWidth: 1000,
      clientHeight: 800
    };

    const api = create({
      t: (k) => k,
      now: () => baseNow,
      storage: { getItem: () => null, setItem() {} },
      preferences: () => ({}),
      read: () => ({
        raw: currentRaw,
        scope: scopeA,
        plan: { tierName: 'Pro', officialPriceMonthly: 20, currency: 'USD' },
        snapshot: snapA,
        intervals: curIntervals,
        accounts: [
          {
            isActive: true,
            accountScopeKey: scopeA,
            email: 'alpha@example.com',
            quotaSnapshot: snapA,
            lastQuotaUpdatedAtMs: snapA.fetchedAtMs,
            planStatus: { tierName: 'Pro', officialPriceMonthly: 20, currency: 'USD' }
          },
          {
            isActive: false,
            accountScopeKey: scopeB,
            email: 'peer@example.com',
            quotaSnapshot: makePeerSnap(),
            lastQuotaUpdatedAtMs: peerFetchedAt,
            planStatus: peerPlan
          }
        ]
      })
    });

    const inst = api.mount(host);
    try {
      assert.equal(domWrites, 1, 'initial mount should render once');
      inst.state.tab = 'analytics';
      inst.render();
      assert.equal(domWrites, 2, 'switching to analytics should render');

      // Unchanged refresh with same revisionless raw reference stays a noop
      domWrites = 0;
      inst.render();
      assert.equal(domWrites, 0, 'unchanged same-ref refresh should skip DOM write');

      // 1. Peer account quotaSnapshot update (active account unchanged) must invalidate fingerprint
      const htmlBeforePeerQuota = html;
      peerEstTotal = 45000000;
      peerRemaining = 0.35;
      peerFetchedAt = baseNow - 10000;
      inst.render();
      assert.equal(
        domWrites,
        1,
        'peer account quotaSnapshot update must invalidate preRenderFingerprint and repaint'
      );
      assert.notEqual(
        html,
        htmlBeforePeerQuota,
        'analytics HTML must reflect updated peer estimate'
      );

      // 2. Peer account planStatus tier change (active account unchanged) must invalidate fingerprint
      domWrites = 0;
      const htmlBeforePeerPlan = html;
      peerPlan = { tierName: 'Ultra', officialPriceMonthly: 200, currency: 'USD' };
      inst.render();
      assert.equal(
        domWrites,
        1,
        'peer account planStatus change must invalidate preRenderFingerprint and repaint'
      );
      assert.notEqual(html, htmlBeforePeerPlan, 'analytics HTML must reflect updated peer tier');

      // 3. Middle interval bucketDeltas in-place update (length & first/last unchanged) must invalidate fingerprint
      curIntervals = makeThreeIntervals();
      inst.render();
      domWrites = 0;
      const htmlBeforeMidIv = html;
      curIntervals[1].bucketDeltas['5h'].endRemainingPct = 40;
      curIntervals[1].bucketDeltas['5h'].resetDetected = true;
      inst.render();
      assert.equal(
        domWrites,
        1,
        'middle interval bucketDeltas change must invalidate preRenderFingerprint and repaint'
      );
      assert.notEqual(html, htmlBeforeMidIv, 'analytics HTML must reflect middle interval update');

      // 4. Revisionless new raw object modifying only an unsampled interior row (index 2 of 10)
      domWrites = 0;
      const htmlBeforeRowEdit = html;
      currentRaw = {
        accountScopeKey: scopeA,
        usageBilling: {
          labels,
          calls: makeCalls(1950000),
          titles: { sess1: 'Initial Session Title' }
        },
        crossSessionInsights: { sessionArchives: [] }
      };
      inst.render();
      assert.equal(
        domWrites,
        1,
        'revisionless raw with interior row change (index 2) must invalidate fingerprint & ledger cache'
      );
      assert.notEqual(html, htmlBeforeRowEdit, 'analytics HTML must reflect updated interior row');

      // 5. Revisionless new raw object modifying only titles[id] value (same key count & calls)
      domWrites = 0;
      currentRaw = {
        accountScopeKey: scopeA,
        usageBilling: {
          labels,
          calls: makeCalls(1950000),
          titles: { sess1: 'Renamed Session Title' }
        },
        crossSessionInsights: { sessionArchives: [] }
      };
      inst.render();
      assert.equal(
        domWrites,
        1,
        'revisionless raw with titles[id] value change must invalidate fingerprint & ledger cache'
      );
      assert.match(
        html,
        /Renamed Session Title/,
        'rendered HTML must reflect updated session title without revision'
      );
    } finally {
      inst.destroy();
    }
  } finally {
    globalThis.ResizeObserver = prevRO;
  }
});
