'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const metricsSpec = require('../lib/meter-metrics-spec.js');
const compactPane = require('../src/renderer/compact-right-pane.js');

function createLightweightDoc() {
  class MockNode {
    constructor(tag, doc) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.ownerDocument = doc;
      this.parentElement = null;
      this.children = [];
      this.attributes = new Map();
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.tabIndex = -1;
      this._className = '';
      this._textContent = '';
      this.title = '';
      this._listeners = new Map();
      this.classList = {
        add: (...cls) => {
          const s = new Set(
            String(this._className || '')
              .split(/\s+/)
              .filter(Boolean)
          );
          cls.forEach((c) => s.add(c));
          this._className = [...s].join(' ');
        },
        remove: (...cls) => {
          const s = new Set(
            String(this._className || '')
              .split(/\s+/)
              .filter(Boolean)
          );
          cls.forEach((c) => s.delete(c));
          this._className = [...s].join(' ');
        },
        contains: (c) =>
          String(this._className || '')
            .split(/\s+/)
            .includes(c)
      };
    }
    get id() {
      return this.attributes.get('id') || '';
    }
    set id(v) {
      this.attributes.set('id', String(v || ''));
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v || '');
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.body || cur === this.ownerDocument.head) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get childElementCount() {
      return this.children.filter((c) => c instanceof MockNode).length;
    }
    get lastElementChild() {
      const els = this.children.filter((c) => c instanceof MockNode);
      return els.length ? els[els.length - 1] : null;
    }
    get textContent() {
      if (!this.children.length) return this._textContent;
      return this.children.map((c) => c.textContent ?? c.nodeValue ?? '').join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) {
      return this.attributes.has(k);
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 340, height: 600 };
    }
    getClientRects() {
      return this.hidden ? [] : [{ width: 340, height: 600 }];
    }
    appendChild(child) {
      if (!child) return child;
      if (child._isFrag) {
        for (const c of child.children.slice()) this.appendChild(c);
        return child;
      }
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      const idx = this.children.indexOf(ref);
      child.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) {
      return String(sel || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .some((p) => {
          if (p.startsWith('#')) return this.id === p.slice(1);
          if (p.startsWith('.')) return this.classList.contains(p.slice(1));
          const m = p.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
          if (m) {
            const val = this.getAttribute(m[1]);
            return m[2] !== undefined ? val === m[2] : val !== null;
          }
          return this.tagName === p.toUpperCase();
        });
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (ch instanceof MockNode) {
            if (ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    addEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      list.push(fn);
      this._listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
  }

  const doc = {
    head: null,
    body: null,
    createElement(tag) {
      return new MockNode(tag, doc);
    },
    createTextNode(txt) {
      return { nodeValue: String(txt ?? ''), textContent: String(txt ?? ''), parentElement: null };
    },
    createDocumentFragment() {
      return {
        _isFrag: true,
        children: [],
        appendChild(c) {
          this.children.push(c);
          return c;
        }
      };
    },
    getElementById(id) {
      return doc.body.querySelector(`#${id}`) || doc.head.querySelector(`#${id}`) || null;
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener() {},
    removeEventListener() {}
  };
  doc.head = new MockNode('head', doc);
  doc.body = new MockNode('body', doc);
  return doc;
}

test('1. UMD 导出契约：globalThis.__AGMetricsSpec 与 module.exports 一致且 13 项指标目录完整', () => {
  assert.strictEqual(
    globalThis.__AGMetricsSpec,
    metricsSpec,
    '必须挂载 globalThis.__AGMetricsSpec'
  );
  assert.equal(typeof metricsSpec.SPEC_VERSION, 'string');
  assert.equal(typeof metricsSpec.formatContextUsedPercent, 'function');
  assert.equal(typeof metricsSpec.computeContextUsedPercent, 'function');
  assert.equal(typeof metricsSpec.computeTurnCacheHitRate, 'function');
  assert.equal(typeof metricsSpec.computeSessionCacheHitRate, 'function');
  assert.equal(typeof metricsSpec.computeDualCacheMetrics, 'function');
  assert.equal(typeof metricsSpec.resolveQuotaSnapshotWithFallback, 'function');
  assert.equal(typeof metricsSpec.computeDistanceToCompaction, 'function');
  assert.equal(typeof metricsSpec.computeDailyDeltaPercent, 'function');
  assert.equal(typeof metricsSpec.computeGenerationSpeed, 'function');
  assert.equal(typeof metricsSpec.computeEstimatedCostUsd, 'function');
  assert.equal(metricsSpec.METRICS_SPEC_CATALOG.length, 13, '口径目录必须覆盖 13 项核心指标');
  assert.strictEqual(
    compactPane.resolveMetricsSpecApi(),
    metricsSpec,
    'compact-right-pane 必须成功解析统一指标模块'
  );
});

test('2. 上下文占用百分比精度统一：13.6% 全视图一致，不四舍五入成 14%，且保护 0 除与边界', () => {
  assert.equal(metricsSpec.computeContextUsedPercent(13600, 100000), 13.6);
  assert.equal(metricsSpec.formatContextUsedPercent(13600, 100000), '13.6%');
  assert.equal(metricsSpec.formatContextUsedPercent(69632, 512000), '13.6%');
  assert.equal(compactPane.formatPctDisplay(13.6, { lang: 'zh-CN' }), '13.6%');
  assert.equal(
    compactPane.formatPctDisplay(null, { lang: 'zh-CN', usedTokens: 69632, limitTokens: 512000 }),
    '13.6%'
  );

  assert.equal(metricsSpec.formatContextUsedPercent(0, 100000), '0%');
  assert.equal(metricsSpec.formatContextUsedPercent(14000, 100000), '14%');
  assert.equal(metricsSpec.formatContextUsedPercent(100000, 100000), '100%');
  assert.equal(metricsSpec.formatContextUsedPercent(120000, 100000), '100%');
  assert.equal(
    metricsSpec.formatContextUsedPercent(120000, 100000, { allowOverflow: true }),
    '120%'
  );
  assert.equal(metricsSpec.formatContextUsedPercent(20, 100000), '<0.1%');

  for (const badLimit of [0, -1, null, undefined, '', false, true, NaN, Infinity]) {
    assert.equal(metricsSpec.computeContextUsedPercent(13600, badLimit), null);
    assert.equal(
      metricsSpec.formatContextUsedPercent(13600, badLimit, { dashWhenMissing: true }),
      '—'
    );
    assert.equal(metricsSpec.formatContextUsedPercent(13600, badLimit, { lang: 'zh-CN' }), '未知');
    assert.equal(metricsSpec.formatContextUsedPercent(13600, badLimit, { lang: 'en' }), 'Unknown');
  }
  for (const badUsed of [-5, null, undefined, '', false, true, NaN, Infinity]) {
    assert.equal(metricsSpec.computeContextUsedPercent(badUsed, 100000), null);
  }
});

test('3. 缓存命中率双口径统一：单轮 0% vs 会话累计 41% 严格区分、加权计算不求均值、0 除与缺字段保护', () => {
  const calls = [
    { callId: 'c1', inputTokens: 18000, cacheReadTokens: 41000, outputTokens: 800 },
    { callId: 'c2', inputTokens: 41000, cacheReadTokens: 0, outputTokens: 500 }
  ];

  const turnStat = metricsSpec.computeTurnCacheHitRate(calls[1]);
  assert.equal(turnStat.hasData, true);
  assert.equal(turnStat.hitPct, 0);
  assert.equal(turnStat.formattedPct, '0%');
  assert.equal(turnStat.status, 'zero_cache');

  const sessStat = metricsSpec.computeSessionCacheHitRate(calls);
  assert.equal(sessStat.hasData, true);
  assert.equal(sessStat.hitPct, 41);
  assert.equal(sessStat.formattedPct, '41%');
  assert.equal(sessStat.cacheReadTokens, 41000);
  assert.equal(sessStat.totalInputTokens, 100000);

  const dualZh = metricsSpec.computeDualCacheMetrics({ lang: 'zh-CN', calls });
  assert.equal(dualZh.diverged, true);
  assert.equal(dualZh.displayScope, 'both');
  assert.equal(dualZh.shortText, '本轮缓存 0% · 累计缓存 41%');
  assert.match(dualZh.tooltip, /最近单轮请求缓存命中率: 0%/);
  assert.match(dualZh.tooltip, /当前会话累计缓存命中率: 41%/);

  const dualEn = metricsSpec.computeDualCacheMetrics({ lang: 'en', calls });
  assert.equal(dualEn.shortText, 'Turn cache 0% · Session cache 41%');

  const singleCall = [{ callId: 'c-only', inputTokens: 20000, cacheReadTokens: 80000 }];
  const dualSame = metricsSpec.computeDualCacheMetrics({ lang: 'zh-CN', calls: singleCall });
  assert.equal(dualSame.diverged, false);
  assert.equal(dualSame.displayScope, 'turn');
  assert.equal(dualSame.shortText, '本轮缓存 80%');

  const withWrite = metricsSpec.computeTurnCacheHitRate({
    inputTokens: 10000,
    cacheWriteTokens: 10000,
    cacheReadTokens: 40000
  });
  assert.equal(withWrite.hitPct, 66.7);
  assert.equal(withWrite.formattedPct, '66.7%');

  const missingTurn = metricsSpec.computeTurnCacheHitRate({ outputTokens: 1200 });
  assert.equal(missingTurn.hasData, false);
  assert.equal(missingTurn.hitPct, null);
  assert.equal(missingTurn.status, 'missing');
  assert.equal(missingTurn.formattedPct, '—');

  const zeroInTurn = metricsSpec.computeTurnCacheHitRate({ inputTokens: 0, cacheReadTokens: 0 });
  assert.equal(zeroInTurn.hasData, false);
  assert.equal(zeroInTurn.hitPct, null);
  assert.equal(zeroInTurn.status, 'zero_input');
  assert.equal(zeroInTurn.formattedPct, '—');

  const emptySess = metricsSpec.computeSessionCacheHitRate([]);
  assert.equal(emptySess.hasData, false);
  assert.equal(emptySess.hitPct, null);
});

test('4. compact-right-pane 顶条脉冲、上下文区与顶栏：同屏 13.6% 与本轮/累计双口径严格对齐', () => {
  const doc = createLightweightDoc();
  const overview = doc.createElement('div');
  overview.setAttribute('data-testid', 'overview-panel');
  const scrollBox = doc.createElement('div');
  scrollBox.className = 'flex flex-col overflow-y-auto';
  overview.appendChild(scrollBox);
  doc.body.appendChild(overview);

  const calls = [
    {
      callId: 'c1',
      turnIndex: 1,
      inputTokens: 18000,
      cacheReadTokens: 41000,
      outputTokens: 800,
      durationMs: 1200
    },
    {
      callId: 'c2',
      turnIndex: 2,
      inputTokens: 41000,
      cacheReadTokens: 0,
      outputTokens: 500,
      durationMs: 900
    }
  ];

  const ctxModel = compactPane.buildCompactContextModel({
    lang: 'zh-CN',
    theme: 'dark',
    sessionId: 'sess-unify-1',
    latest: { actual: 69632, budget: 512000, model: 'Gemini 4 Neon' },
    calls,
    kernelXray: {
      hasAnyData: true,
      isRunning: false,
      elapsedMs: 900,
      totalLayerMs: 900,
      readySummaryText: '900ms · 缓存 0% · 安全 0ms · 0 工具',
      activeActionText: '900ms · 缓存 0% · 安全 0ms · 0 工具',
      layers: [],
      atomicSteps: [],
      contextCache: { cacheHitPct: 0 },
      safetyAudit: { localAllowlistCount: 0, cloudReviewCount: 0, totalSafetyMs: 0 }
    }
  });

  assert.equal(ctxModel.usedPctText, '13.6%');
  assert.equal(ctxModel.cacheMetrics.turn.hitPct, 0);
  assert.equal(ctxModel.cacheMetrics.session.hitPct, 41);
  assert.equal(ctxModel.cacheMetrics.shortText, '本轮缓存 0% · 累计缓存 41%');

  const ctrl = compactPane.createCompactRightPaneController({ document: doc });
  const qModel = compactPane.buildCompactQuotaModel({ lang: 'zh-CN', quotaView: null });
  const res = ctrl.render(ctxModel, qModel);
  assert.equal(res.mounted, true);

  const kxWrap = doc.querySelector('[data-testid="ag-compact-kernel-xray"]');
  assert.ok(kxWrap, '应渲染顶部内核脉冲条');
  assert.equal(kxWrap.getAttribute('data-cache-scope'), 'both');
  assert.equal(kxWrap.getAttribute('data-cache-turn-pct'), '0');
  assert.equal(kxWrap.getAttribute('data-cache-session-pct'), '41');
  const summaryEl = kxWrap.querySelector('.ag-cp-kx-summary');
  assert.ok(summaryEl, '应渲染脉冲条摘要文本');
  assert.ok(
    summaryEl.textContent.includes('本轮缓存 0% · 累计缓存 41%'),
    `顶条文案应明确双口径，实测=${summaryEl.textContent}`
  );
  assert.ok(!/(?<!本轮|累计)缓存 0%/.test(summaryEl.textContent), '严禁裸写无定语的“缓存 0%”');
  assert.match(summaryEl.title, /最近单轮请求缓存命中率: 0%/);
  assert.match(summaryEl.title, /当前会话累计缓存命中率: 41%/);

  const usedPctEl = doc.querySelector('[data-testid="ag-compact-used-pct"]');
  assert.equal(usedPctEl.textContent, '已使用 13.6%');

  const topbarParent = doc.createElement('div');
  doc.body.appendChild(topbarParent);
  const tbCtrl = compactPane.createCompactTopbarController({ document: doc });
  tbCtrl.render({ parent: topbarParent }, ctxModel, qModel);
  const tbCtx = topbarParent.querySelector('[data-testid="ag-compact-topbar-context"]');
  assert.ok(
    tbCtx.textContent.includes('13.6%'),
    `精简顶栏必须保留 13.6% 精度，实测=${tbCtx.textContent}`
  );
  assert.ok(!tbCtx.textContent.includes('14%'), '精简顶栏不得将 13.6% 粗暴舍入成 14%');

  tbCtrl.dispose();
  ctrl.dispose();
});

test('5. 5H / 7D 配额防假「待同步」：同账号暂态同步优先沿用有效快照，切号与未登录严格阻断', () => {
  const nowMs = Date.parse('2026-12-24T08:00:00Z');
  const validSnapshot = {
    accountScopeKey: 'ACCT_ELVIS_01',
    accountEmail: 'elvis@example.com',
    syncState: 'ok',
    fetchedAtMs: nowMs - 25_000,
    planTierName: 'PRO',
    pools: [
      {
        poolKey: 'shared_gemini_main',
        title: 'Gemini',
        buckets: [
          { windowKey: '5h', remainingFraction: 0.88, resetAtMs: nowMs + 3 * 3600_000 },
          { windowKey: 'weekly', remainingFraction: 0.94, resetAtMs: nowMs + 5 * 86400_000 }
        ]
      }
    ]
  };

  const qPendingWithFallback = compactPane.buildCompactQuotaModel({
    lang: 'zh-CN',
    nowMs,
    accountScopeKey: 'acct_elvis_01',
    accountEmail: 'elvis@example.com',
    quotaView: {
      accountScopeKey: 'ACCT_ELVIS_01',
      accountEmail: 'elvis@example.com',
      syncState: 'pending_sync',
      pools: []
    },
    lastValidQuotaView: validSnapshot
  });
  assert.equal(qPendingWithFallback.usedFallbackSnapshot, true);
  assert.equal(qPendingWithFallback.windows.length, 2);
  assert.equal(qPendingWithFallback.windows[0].hasData, true);
  assert.equal(qPendingWithFallback.windows[0].pctText, '88%');
  assert.equal(qPendingWithFallback.windows[1].pctText, '94%');

  const qBucketFallback = compactPane.buildCompactQuotaModel({
    lang: 'zh-CN',
    nowMs,
    accountScopeKey: 'acct_elvis_01',
    quotaView: {
      accountScopeKey: 'acct_elvis_01',
      syncState: 'ok',
      fetchedAtMs: nowMs - 5_000,
      pools: [
        {
          poolKey: 'shared_gemini_main',
          title: 'Gemini',
          buckets: [
            {
              windowKey: '5h',
              status: 'pending_sync',
              remainingFraction: null,
              lastValidRemainingFraction: 0.73,
              resetAtMs: nowMs + 2 * 3600_000
            },
            { windowKey: 'weekly', remainingFraction: 0.91, resetAtMs: nowMs + 4 * 86400_000 }
          ]
        }
      ]
    }
  });
  assert.equal(qBucketFallback.windows[0].hasData, true);
  assert.equal(qBucketFallback.windows[0].pctText, '73%');

  const doc = createLightweightDoc();
  const overview = doc.createElement('div');
  overview.setAttribute('data-testid', 'overview-panel');
  const scrollBox = doc.createElement('div');
  scrollBox.className = 'flex flex-col overflow-y-auto';
  overview.appendChild(scrollBox);
  doc.body.appendChild(overview);

  const ctrl = compactPane.createCompactRightPaneController({ document: doc });
  const ctxModel = compactPane.buildCompactContextModel({
    lang: 'zh-CN',
    latest: { actual: 69632, budget: 512000, model: 'Gemini 4 Neon' }
  });
  const qGood = compactPane.buildCompactQuotaModel({
    lang: 'zh-CN',
    nowMs,
    accountScopeKey: 'acct_elvis_01',
    accountEmail: 'elvis@example.com',
    quotaView: validSnapshot
  });
  ctrl.render(ctxModel, qGood);
  assert.ok(doc.querySelector('[data-testid="ag-compact-quota-5h"]').textContent.includes('88%'));

  const qSyncingEmpty = compactPane.buildCompactQuotaModel({
    lang: 'zh-CN',
    nowMs: nowMs + 5000,
    accountScopeKey: 'acct_elvis_01',
    accountEmail: 'elvis@example.com',
    refreshing: true,
    quotaView: { accountScopeKey: 'acct_elvis_01', syncState: 'pending_sync', pools: [] }
  });
  ctrl.render(ctxModel, qSyncingEmpty);
  const q5NodeAfterSync = doc.querySelector('[data-testid="ag-compact-quota-5h"]');
  assert.ok(
    q5NodeAfterSync && q5NodeAfterSync.textContent.includes('88%'),
    '同账号暂态同步时必须保活展示 88% 而非空白/待同步'
  );

  const qOtherAcct = compactPane.buildCompactQuotaModel({
    lang: 'zh-CN',
    nowMs,
    accountScopeKey: 'acct_other_02',
    accountEmail: 'other@example.com',
    quotaView: { accountScopeKey: 'acct_other_02', syncState: 'pending_sync', pools: [] },
    lastValidQuotaView: validSnapshot
  });
  assert.equal(qOtherAcct.usedFallbackSnapshot, false);
  assert.equal(qOtherAcct.windows.length, 0);

  const qUnauth = compactPane.buildCompactQuotaModel({
    lang: 'zh-CN',
    nowMs,
    accountScopeKey: 'acct_elvis_01',
    quotaView: { syncState: 'unauthenticated' },
    lastValidQuotaView: validSnapshot
  });
  assert.equal(qUnauth.isUnauth, true);
  assert.equal(qUnauth.usedFallbackSnapshot, false);

  ctrl.dispose();
});

test('6. 其余统一指标公式边界测试：压缩距离、今日涨跌比、生成速度、估算费用（全 0 除保护）', () => {
  const dist = metricsSpec.computeDistanceToCompaction(69632, 512000, 420000);
  assert.equal(dist.windowRemainingTokens, 442368);
  assert.equal(dist.windowRemainingPct, 86.4);
  assert.equal(dist.distanceTokens, 350368);
  assert.equal(dist.distancePctOfWindow, 68.4);
  assert.equal(metricsSpec.computeDistanceToCompaction(100, 0, 0).distanceTokens, null);

  assert.equal(metricsSpec.computeDailyDeltaPercent(125000, 100000), 25);
  assert.equal(metricsSpec.computeDailyDeltaPercent(85400, 100000), -14.6);
  assert.equal(metricsSpec.computeDailyDeltaPercent(100000, 0), null);
  assert.equal(metricsSpec.computeDailyDeltaPercent(100000, null), null);

  const spd = metricsSpec.computeGenerationSpeed({
    outputTokens: 240,
    streamingSec: 3.2,
    totalDurationSec: 4.0
  });
  assert.equal(spd.streamingTps, 75);
  assert.equal(spd.e2eTps, 60);
  assert.equal(spd.displayTps, 75);
  assert.equal(spd.isSettled, true);
  const spdZero = metricsSpec.computeGenerationSpeed({
    outputTokens: 240,
    streamingSec: 0,
    totalDurationSec: 0
  });
  assert.equal(spdZero.streamingTps, null);
  assert.equal(spdZero.e2eTps, null);

  const cost = metricsSpec.computeEstimatedCostUsd(
    { inputTokens: 100000, cacheReadTokens: 200000, cacheWriteTokens: 50000, outputTokens: 10000 },
    { input: 2, cache: 0.2, write: 2.5, output: 10 }
  );
  assert.equal(cost, 0.465);
  assert.equal(metricsSpec.computeEstimatedCostUsd({ inputTokens: 100 }, null), null);
});

test('7. 《全插件指标口径表》文档完整度与红线核验', () => {
  const docPath = path.join(ROOT, 'docs', 'METRICS_SPECIFICATION.md');
  assert.ok(fs.existsSync(docPath), 'docs/METRICS_SPECIFICATION.md 必须存在');
  const md = fs.readFileSync(docPath, 'utf8');
  assert.ok(!md.includes('。'), '文档中文说明必须使用英文实心句点 `.`，严禁包含中文空心句号 `。`');
  const requiredMetrics = [
    '上下文已用 Token',
    '窗口上限 Token',
    '上下文占用百分比',
    '距自动压缩距离',
    '本轮缓存命中率',
    '会话累计缓存命中率',
    '今日总 Token 与涨跌比',
    '5H 剩余额度与消耗速率',
    '7D 周剩余额度',
    '生成速度 (tok/s)',
    '估算费用 ($)',
    '工具调用数',
    '轮次与步骤数'
  ];
  for (const name of requiredMetrics) {
    assert.ok(md.includes(name), `口径表必须完整覆盖指标：${name}`);
  }
});

test('8. 统一 Ledger Token 归一化契约：覆盖四种缓存包含标志、uncachedInputTokens 与非负钳位', () => {
  assert.equal(typeof metricsSpec.resolveIncludedCacheWriteTokens, 'function');
  assert.equal(typeof metricsSpec.resolveNormalizedLedgerTokens, 'function');
  assert.strictEqual(
    globalThis.__AGMetricsSpec.resolveNormalizedLedgerTokens,
    metricsSpec.resolveNormalizedLedgerTokens
  );

  const cases = [
    {
      name: 'disjoint',
      rec: {
        inputTokens: 4000,
        cacheCreationInputTokens: 6000,
        cacheReadTokens: 2000,
        outputTokens: 500
      },
      expected: {
        netUncachedInput: 4000,
        cacheWrite: 6000,
        cacheRead: 2000,
        outputTokens: 500,
        totalInput: 12000,
        totalTokens: 12500
      }
    },
    {
      name: 'numeric_cacheCreationTokensIncluded',
      rec: {
        inputTokens: 10000,
        cacheCreationInputTokens: 6000,
        cacheCreationTokensIncluded: 6000,
        cacheReadTokens: 2000,
        outputTokens: 500
      },
      expected: {
        netUncachedInput: 4000,
        cacheWrite: 6000,
        cacheRead: 2000,
        outputTokens: 500,
        totalInput: 12000,
        totalTokens: 12500
      }
    },
    {
      name: 'freshInputIncludesCacheWrite',
      rec: {
        inputTokens: 10000,
        cacheCreationInputTokens: 6000,
        freshInputIncludesCacheWrite: true,
        cacheReadTokens: 2000,
        outputTokens: 500
      },
      expected: {
        netUncachedInput: 4000,
        cacheWrite: 6000,
        cacheRead: 2000,
        outputTokens: 500,
        totalInput: 12000,
        totalTokens: 12500
      }
    },
    {
      name: 'boolean_inputIncludesCache_and_cacheCreationTokensIncluded',
      rec: {
        inputTokens: 12000,
        cacheCreationInputTokens: 2000,
        cacheReadTokens: 8000,
        outputTokens: 500,
        inputIncludesCache: true,
        cacheCreationTokensIncluded: true
      },
      expected: {
        netUncachedInput: 2000,
        cacheWrite: 2000,
        cacheRead: 8000,
        outputTokens: 500,
        totalInput: 12000,
        totalTokens: 12500
      }
    },
    {
      name: 'explicit_uncachedInputTokens',
      rec: {
        inputTokens: 15000,
        uncachedInputTokens: 4000,
        cacheCreationInputTokens: 6000,
        cacheReadTokens: 2000,
        outputTokens: 500,
        inputIncludesCache: true
      },
      expected: {
        netUncachedInput: 4000,
        cacheWrite: 6000,
        cacheRead: 2000,
        outputTokens: 500,
        totalInput: 12000,
        totalTokens: 12500
      }
    }
  ];

  for (const tc of cases) {
    assert.deepEqual(metricsSpec.resolveNormalizedLedgerTokens(tc.rec), tc.expected, tc.name);
  }

  // Boolean true without cacheWrite must never coerce to 1
  const boolOnly = metricsSpec.resolveNormalizedLedgerTokens({
    inputTokens: 5000,
    cacheCreationTokensIncluded: true,
    cacheReadTokens: 1000,
    outputTokens: 200
  });
  assert.equal(boolOnly.cacheWrite, 0);
  assert.equal(boolOnly.netUncachedInput, 5000);
  assert.equal(boolOnly.totalTokens, 6200);

  // Under-reported input must clamp netUncachedInput at 0 (never negative)
  const clamped = metricsSpec.resolveNormalizedLedgerTokens({
    inputTokens: 3000,
    cacheCreationInputTokens: 2000,
    cacheReadTokens: 8000,
    outputTokens: 500,
    inputIncludesCache: true,
    cacheCreationTokensIncluded: true
  });
  assert.equal(clamped.netUncachedInput, 0);
  assert.equal(clamped.totalInput, 10000);
  assert.equal(clamped.totalTokens, 10500);

  // Core groupSessionCallsByTurns parity for snake_case cache_read_input_tokens and
  // uncachedInputTokens + numeric cacheCreationTokensIncluded (including idempotent re-normalization)
  const core = require('../lib/meter-core.js');
  const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
  const coreParityCases = [
    {
      name: 'snake_case_cache_read_input_tokens',
      call: {
        callId: 'c1',
        cascadeId: 's',
        source: 'cli',
        model: 'claude-sonnet-4-6',
        stepIndex: 1,
        timestamp: nowMs,
        input_tokens: 2000,
        cache_creation_input_tokens: 2000,
        cache_read_input_tokens: 8000,
        output_tokens: 500
      }
    },
    {
      name: 'uncachedInputTokens_with_numeric_cacheCreationTokensIncluded',
      call: {
        callId: 'c2',
        cascadeId: 's',
        source: 'cli',
        model: 'claude-sonnet-4-6',
        stepIndex: 1,
        timestamp: nowMs,
        uncachedInputTokens: 2000,
        cacheCreationTokensIncluded: 2000,
        cacheReadTokens: 8000,
        outputTokens: 500
      }
    }
  ];
  for (const tc of coreParityCases) {
    const ledgerNorm = metricsSpec.resolveNormalizedLedgerTokens(tc.call);
    assert.equal(ledgerNorm.totalTokens, 12500, `${tc.name}: ledger totalTokens`);
    const grouped = core.groupSessionCallsByTurns([], [tc.call], {
      cascadeId: 's',
      sessionSource: 'cli'
    });
    assert.equal(grouped.sessionTokenTotals.totalTokens, 12500, `${tc.name}: core totalTokens`);
    assert.equal(grouped.sessionTokenTotals.isConsistent, true, `${tc.name}: core isConsistent`);
    assert.equal(grouped.cacheSummary.cacheReadPct, 66.7, `${tc.name}: core cacheReadPct`);

    const normalizedCall = grouped.turns[0].calls[0];
    const reGrouped = core.groupSessionCallsByTurns([], [normalizedCall], {
      cascadeId: 's',
      sessionSource: 'cli'
    });
    assert.equal(
      reGrouped.sessionTokenTotals.totalTokens,
      12500,
      `${tc.name}: idempotent re-normalization totalTokens`
    );
    assert.equal(
      reGrouped.cacheSummary.cacheReadPct,
      66.7,
      `${tc.name}: idempotent re-normalization cacheReadPct`
    );
  }
});

test('9. VS Code 打包子集自包含：meter-metrics-spec.js 位于共享清单且隔离副本可加载 cli-monitor / ledger-export / core', () => {
  const manifest = require('../lib/runtime-manifest.js');
  const { VSCODE_RUNTIME_FILES } = require('../scripts/build-vscode.js');

  assert.equal(
    manifest.CORE_SHARED_RUNTIME_FILES.includes('meter-metrics-spec.js'),
    true,
    'meter-metrics-spec.js 必须位于 CORE_SHARED_RUNTIME_FILES'
  );
  assert.equal(
    manifest.CORE_DESKTOP_INSTALL_FILES.includes('meter-metrics-spec.js'),
    false,
    'meter-metrics-spec.js 不应重复留在 CORE_DESKTOP_INSTALL_FILES'
  );
  assert.equal(
    VSCODE_RUNTIME_FILES.includes('meter-metrics-spec.js'),
    true,
    'VSCODE_RUNTIME_FILES 必须包含 meter-metrics-spec.js'
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vscode-runtime-subset-'));
  try {
    for (const rel of VSCODE_RUNTIME_FILES) {
      const flatSrc = path.join(ROOT, rel);
      const libSrc = path.join(ROOT, 'lib', rel);
      const src = fs.existsSync(flatSrc) ? flatSrc : fs.existsSync(libSrc) ? libSrc : flatSrc;
      assert.ok(fs.existsSync(src), `缺少 VS Code 运行时源文件: ${rel}`);
      const dst = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }

    const probeScript = [
      "const assert = require('node:assert/strict');",
      "const spec = require('./meter-metrics-spec.js');",
      "const cliMonitor = require('./meter-cli-monitor.js');",
      "const ledgerExport = require('./meter-ledger-export.js');",
      "const core = require('./meter-core.js');",
      'const sample = { inputTokens: 12000, cacheCreationInputTokens: 2000, cacheReadTokens: 8000, outputTokens: 500, inputIncludesCache: true, cacheCreationTokensIncluded: true };',
      'const normSpec = spec.resolveNormalizedLedgerTokens(sample);',
      'const normExport = ledgerExport.resolveNormalizedLedgerTokens(sample);',
      'assert.deepEqual(normExport, normSpec);',
      'assert.equal(normExport.totalTokens, 12500);',
      'assert.equal(cliMonitor.computeCacheHitRate(sample), 66.7);',
      'const row = ledgerExport.buildExportLedgerRow(sample);',
      'assert.equal(row._totalTokens, 12500);',
      'assert.equal(row.inputTokens, 2000);',
      'assert.equal(row.cacheHitRate, 66.7);',
      "assert.equal(typeof core.groupSessionCallsByTurns, 'function');",
      "process.stdout.write('OK');"
    ].join('\n');

    const out = execFileSync(process.execPath, ['-e', probeScript], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true
    });
    assert.equal(out, 'OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. Canonical token normalization parity across resolveNormalizedLedgerTokens, normalizeCacheTokenRecord, computeTurnCacheHitRate, computeEstimatedCostUsd, and parseTranscriptTailSummary', () => {
  const cliMonitor = require('../lib/meter-cli-monitor.js');

  // Repro 6: cacheCreationTokensIncluded must not double-count cacheWrite in normalizeCacheTokenRecord or computeTurnCacheHitRate
  const repro6Rec = {
    inputTokens: 6000,
    cacheCreationInputTokens: 4000,
    cacheCreationTokensIncluded: true,
    cacheReadTokens: 2000,
    outputTokens: 300
  };
  const repro6Ledger = metricsSpec.resolveNormalizedLedgerTokens(repro6Rec);
  const repro6Cache = metricsSpec.normalizeCacheTokenRecord(repro6Rec);
  const repro6Turn = metricsSpec.computeTurnCacheHitRate(repro6Rec);
  assert.equal(repro6Ledger.netUncachedInput, 2000);
  assert.equal(repro6Ledger.cacheWrite, 4000);
  assert.equal(repro6Ledger.cacheRead, 2000);
  assert.equal(repro6Ledger.totalInput, 8000);
  assert.equal(repro6Ledger.totalTokens, 8300);
  assert.equal(repro6Cache.hasFields, true);
  assert.equal(repro6Cache.freshInputTokens, 2000);
  assert.equal(repro6Cache.cacheWriteTokens, 4000);
  assert.equal(repro6Cache.uncachedInputTokens, 6000);
  assert.equal(repro6Cache.cacheReadTokens, 2000);
  assert.equal(repro6Cache.totalInputTokens, 8000);
  assert.equal(repro6Turn.hitPct, 25);
  assert.equal(repro6Turn.formattedPct, '25%');
  // Cost estimate uses normalized fresh=2000, write=4000, read=2000, out=300
  assert.equal(
    metricsSpec.computeEstimatedCostUsd(repro6Rec, {
      input: 3,
      cache: 0.3,
      write: 3.75,
      output: 15
    }),
    0.0261
  );

  // Idempotent re-normalization of normalizeCacheTokenRecord output
  const reNorm = metricsSpec.normalizeCacheTokenRecord(repro6Cache);
  assert.deepEqual(reNorm, repro6Cache);

  // hasInputCacheFields: false guard preserved
  const missingGuard = metricsSpec.normalizeCacheTokenRecord({
    ...repro6Rec,
    hasInputCacheFields: false
  });
  assert.equal(missingGuard.hasFields, false);
  assert.equal(missingGuard.totalInputTokens, null);
  assert.equal(
    metricsSpec.computeTurnCacheHitRate({ ...repro6Rec, hasInputCacheFields: false }).status,
    'missing'
  );

  // Lower-bound conservation when inclusive input < cacheRead + cacheWrite
  const underReported = {
    inputTokens: 3000,
    cacheCreationInputTokens: 2000,
    cacheReadTokens: 8000,
    outputTokens: 500,
    inputIncludesCache: true
  };
  const underLedger = metricsSpec.resolveNormalizedLedgerTokens(underReported);
  const underCache = metricsSpec.normalizeCacheTokenRecord(underReported);
  assert.equal(underLedger.netUncachedInput, 0);
  assert.equal(underLedger.totalInput, 10000);
  assert.equal(underCache.freshInputTokens, 0);
  assert.equal(underCache.uncachedInputTokens, 2000);
  assert.equal(underCache.totalInputTokens, 10000);

  // Cross-provider parity fixtures (Claude, OpenAI, Gemini) across all normalizers + parseTranscriptTailSummary
  const providerFixtures = [
    {
      name: 'claude_object_cache_creation_with_freshInputIncludesCacheWrite',
      rec: {
        input_tokens: 7000,
        cache_creation: { ephemeral_5m_input_tokens: 3000, ephemeral_1h_input_tokens: 1000 },
        freshInputIncludesCacheWrite: true,
        cache_read_input_tokens: 2000,
        output_tokens: 400
      },
      expected: { fresh: 3000, write: 4000, read: 2000, totalInput: 9000, out: 400, hitPct: 22.2 }
    },
    {
      name: 'claude_explicit_uncachedInputTokens',
      rec: {
        inputTokens: 15000,
        uncachedInputTokens: 2000,
        cacheCreationInputTokens: 4000,
        cacheReadTokens: 6000,
        outputTokens: 500,
        inputIncludesCache: true
      },
      expected: { fresh: 2000, write: 4000, read: 6000, totalInput: 12000, out: 500, hitPct: 50 }
    },
    {
      name: 'claude_inputIncludesCache_with_separate_cacheWrite',
      rec: {
        inputTokens: 10000,
        cacheReadTokens: 4000,
        cacheWriteTokens: 2000,
        outputTokens: 500,
        inputIncludesCache: true,
        cacheCreationTokensIncluded: false
      },
      expected: { fresh: 6000, write: 2000, read: 4000, totalInput: 12000, out: 500, hitPct: 33.3 }
    },
    {
      name: 'openai_prompt_tokens_details_and_cache_write',
      rec: {
        prompt_tokens: 10000,
        completion_tokens: 500,
        prompt_tokens_details: { cached_tokens: 7000, cache_creation_tokens: 1000 }
      },
      expected: { fresh: 2000, write: 1000, read: 7000, totalInput: 10000, out: 500, hitPct: 70 }
    },
    {
      name: 'openai_input_tokens_details_inclusive',
      rec: {
        input_tokens: 10000,
        output_tokens: 500,
        inputIncludesCache: true,
        input_tokens_details: { cached_tokens: 8000 }
      },
      expected: { fresh: 2000, write: 0, read: 8000, totalInput: 10000, out: 500, hitPct: 80 }
    },
    {
      name: 'gemini_native_promptTokenCount_cachedContentTokenCount',
      rec: {
        promptTokenCount: 20000,
        cachedContentTokenCount: 15000,
        candidatesTokenCount: 1000
      },
      expected: { fresh: 5000, write: 0, read: 15000, totalInput: 20000, out: 1000, hitPct: 75 }
    }
  ];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-canonical-parity-'));
  try {
    for (const fx of providerFixtures) {
      const ledger = metricsSpec.resolveNormalizedLedgerTokens(fx.rec);
      const cache = metricsSpec.normalizeCacheTokenRecord(fx.rec);
      const turn = metricsSpec.computeTurnCacheHitRate(fx.rec);

      assert.equal(
        ledger.netUncachedInput,
        fx.expected.fresh,
        `${fx.name}: ledger netUncachedInput`
      );
      assert.equal(ledger.cacheWrite, fx.expected.write, `${fx.name}: ledger cacheWrite`);
      assert.equal(ledger.cacheRead, fx.expected.read, `${fx.name}: ledger cacheRead`);
      assert.equal(ledger.totalInput, fx.expected.totalInput, `${fx.name}: ledger totalInput`);
      assert.equal(ledger.outputTokens, fx.expected.out, `${fx.name}: ledger outputTokens`);

      assert.equal(cache.hasFields, true, `${fx.name}: cache hasFields`);
      assert.equal(cache.freshInputTokens, fx.expected.fresh, `${fx.name}: cache freshInputTokens`);
      assert.equal(cache.cacheWriteTokens, fx.expected.write, `${fx.name}: cache cacheWriteTokens`);
      assert.equal(cache.cacheReadTokens, fx.expected.read, `${fx.name}: cache cacheReadTokens`);
      assert.equal(
        cache.totalInputTokens,
        fx.expected.totalInput,
        `${fx.name}: cache totalInputTokens`
      );
      assert.equal(turn.hitPct, fx.expected.hitPct, `${fx.name}: turn hitPct`);

      const tPath = path.join(tmpDir, `${fx.name}.jsonl`);
      fs.writeFileSync(
        tPath,
        JSON.stringify({
          step_index: 1,
          created_at: '2026-12-27T10:00:00Z',
          model: 'test-model',
          usage: fx.rec
        }) + '\n',
        'utf8'
      );
      const tail = cliMonitor.parseTranscriptTailSummary(tPath, { full: true, bypassCache: true });
      assert.ok(tail.lastUsage, `${fx.name}: tail.lastUsage must be populated`);
      assert.equal(tail.lastUsage.inputTokens, fx.expected.fresh, `${fx.name}: tail inputTokens`);
      assert.equal(
        tail.lastUsage.cacheCreationTokens,
        fx.expected.write,
        `${fx.name}: tail cacheCreationTokens`
      );
      assert.equal(tail.lastUsage.cacheTokens, fx.expected.read, `${fx.name}: tail cacheTokens`);
      assert.equal(tail.lastUsage.outputTokens, fx.expected.out, `${fx.name}: tail outputTokens`);
      assert.equal(
        tail.lastUsage.totalTokens,
        fx.expected.totalInput + fx.expected.out,
        `${fx.name}: tail totalTokens`
      );
      assert.equal(
        cliMonitor.computeCacheHitRate(tail.lastUsage),
        fx.expected.hitPct,
        `${fx.name}: tail computeCacheHitRate`
      );
    }
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
