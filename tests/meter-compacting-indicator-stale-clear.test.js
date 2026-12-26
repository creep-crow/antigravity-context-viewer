'use strict';

process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { findBrowserExecutable } = require('./host-settings-browser-fixture');
const { launchHeadlessBrowser } = require('./composer-browser');

const { buildRenderer } = require('../scripts/build-renderer');
const stepTranslator = require('../lib/meter-step-translator');

const ROOT = path.resolve(__dirname, '..');

test('StepTranslator Long Thought Paragraph: >600-char and >2400-char paragraphs preserve original request keys in translations map', async () => {
  stepTranslator.clearWorkStepsTranslationCacheForTest();
  assert.ok(stepTranslator.MAX_SINGLE_TEXT_CHARS >= 2400);

  const para900 = `We need to verify src/renderer/work-steps-translator.js across Antigravity 2.43.1 sibling collapsible triggers. ${'Checking ancestor boundary flags and paragraph aggregation carefully without touching sibling formal responses. '.repeat(8)}Final sentence at char 900.`;
  assert.ok(para900.length > 850 && para900.length < 2400);

  const para2700 = `Deep reasoning summary for long architecture audit in lib/meter-step-translator.js. ${'Inspecting batch chunking, token anchors, and cache key normalization across multi-turn reasoning blocks. '.repeat(26)}Tail beyond 2400 limit.`;
  assert.ok(para2700.length > 2500);

  const res = await stepTranslator.translateWorkStepsBatchAsync(
    { texts: [para900, para2700], targetLang: 'zh-CN' },
    {
      disableDiskCache: true,
      transportFn: async ({ channel, maskedTexts }) => {
        if (channel !== 'gtx') return { ok: false, error: 'gtx_only' };
        return {
          ok: true,
          translations: maskedTexts.map((m) => `已汉化长段落:${m}`)
        };
      }
    }
  );

  assert.equal(res.ok, true);
  assert.equal(typeof res.translations[para900], 'string');
  assert.ok(res.translations[para900].includes('src/renderer/work-steps-translator.js'));
  assert.ok(
    res.translations[para900].includes('Final sentence at char 900') === false ||
      res.translations[para900].startsWith('已汉化长段落:')
  );
  assert.equal(typeof res.translations[para2700], 'string');
  assert.ok(res.translations[para2700].includes('lib/meter-step-translator.js'));

  const secondHit = await stepTranslator.translateWorkStepsBatchAsync(
    { texts: [para900, para2700], targetLang: 'zh-CN' },
    {
      disableDiskCache: true,
      transportFn: async () => {
        throw new Error('must_hit_l1_cache');
      }
    }
  );
  assert.equal(secondHit.ok, true);
  assert.equal(secondHit.source, 'cache');
  assert.equal(secondHit.translations[para900], res.translations[para900]);
  assert.equal(secondHit.translations[para2700], res.translations[para2700]);
  stepTranslator.clearWorkStepsTranslationCacheForTest();
});

test('Compacting Indicator Stale Clear E2E: clears immediately on post-compact new user message / PreInvocation / compacted banner without waiting for streaming, while preserving indicator during real active compaction', async (t) => {
  const browserExe = findBrowserExecutable().path;
  if (!browserExe) {
    t.skip('No local Chromium/Edge executable available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compact-spin-clear-'));
  const bundleOut = path.join(tmpDir, 'meter-renderer.js');
  const prevOut = process.env.AG_RENDERER_OUT;
  process.env.AG_RENDERER_OUT = bundleOut;
  let bundleCode = '';
  try {
    buildRenderer({ targetFile: bundleOut });
    bundleCode = fs.readFileSync(bundleOut, 'utf8');
  } finally {
    if (prevOut === undefined) delete process.env.AG_RENDERER_OUT;
    else process.env.AG_RENDERER_OUT = prevOut;
  }
  const coreCode = fs.readFileSync(path.join(ROOT, 'lib', 'meter-core.js'), 'utf8');
  const cid = 'c0abac70-1111-4222-8333-444455556666';

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body>
  <div id="app">
    <div data-testid="conversation-view" data-cascade-id="${cid}" id="conv-root">
      <div data-testid="user-message" id="u1">Please optimize the renderer pipeline</div>
      <div data-testid="planner-response-text" id="a1">Pipeline optimization complete.</div>
      <div data-testid="cascade-system-message-toolbar" id="tb1"><div class="tb-row"></div></div>
    </div>
  </div>
  <script>
    window.__APP_CONFIG__ = { csrfToken: 'compact-stale-test' };
    window.__mockInProgressCp = 1;
    window.__mockLastCp = 0;
    window.contextMeterAPI = {
      getRuntimeInfo: async () => ({ ok: true, backendVersion: '1.1.68', backendSource: 'electron-ipc' }),
      getSettings: async () => ({
        displayMode: 'compact',
        showTurnFooter: true,
        uiPreferences: { displayMode: 'compact', showTurnFooter: true, panelLanguage: 'zh-CN' }
      }),
      saveSettings: async () => ({ ok: true }),
      scan: async () => ({
        ok: true,
        data: {
          found: true,
          conversation: '${cid}',
          route: '${cid}',
          cascadeId: '${cid}',
          title: 'Compact Stale Test',
          model: 'gemini-4-carbon-high',
          usedTokens: 140000,
          contextUsed: 140000,
          contextLimit: 200000,
          turns: 1,
          steps: 4,
          session: {
            lastCheckpointIndex: window.__mockLastCp,
            inProgressCheckpointIndex: window.__mockInProgressCp
          },
          requests: [
            {
              callId: 'call-1',
              turnIndex: 1,
              stepIndex: 2,
              timestamp: Date.now() - 20000,
              status: 'completed',
              model: 'gemini-4-carbon-high',
              inputTokens: 120000,
              cacheReadTokens: 100000,
              outputTokens: 1200,
              totalContextTokens: 120000
            }
          ]
        }
      }),
      getSessionTimeline: async () => ({
        ok: true,
        data: {
          conversation: '${cid}',
          turns: [
            {
              turnIndex: 1,
              turnKey: 'turn-1',
              preview: 'Please optimize the renderer pipeline',
              calls: [
                {
                  callId: 'call-1',
                  turnIndex: 1,
                  stepIndex: 2,
                  timestamp: Date.now() - 20000,
                  status: 'completed',
                  model: 'gemini-4-carbon-high',
                  inputTokens: 120000,
                  cacheReadTokens: 100000,
                  outputTokens: 1200,
                  totalContextTokens: 120000
                }
              ]
            }
          ]
        }
      }),
      getTokenHistory: async () => ({ ok: true, loading: false, summary: {}, dailyMap: {}, dailyModelMap: {} }),
      getQuota: async () => ({ ok: true, snapshot: null })
    };
    history.replaceState(null, '', '/c/${cid}');
  </script>
  <script src="/meter-core.js"></script>
  <script src="/meter-renderer.js"></script>
</body>
</html>`;

  const srv = http.createServer((req, res) => {
    if (req.url === '/meter-core.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(coreCode);
      return;
    }
    if (req.url === '/meter-renderer.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(bundleCode);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-compact-spin-chrome-'));
  let browser;
  try {
    browser = await launchHeadlessBrowser(`http://127.0.0.1:${port}/c/${cid}`, userDataDir, {
      width: 800,
      height: 600,
      deviceScaleFactor: 1
    });
    const { cdp } = browser;
    for (let i = 0; i < 60; i++) {
      const bootOk = await cdp.evaluate(
        'Boolean(window.__AGContextMeter && typeof window.__AGContextMeter.setSessionCallsForTest === "function")'
      );
      if (bootOk) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    await cdp.evaluate(`(async () => {
      const m = window.__AGContextMeter;
      const cid = '${cid}';
      await m.scanForTest?.();
      const callObj = {
        callId: 'call-1',
        turnIndex: 1,
        stepIndex: 2,
        timestamp: Date.now() - 20000,
        status: 'completed',
        model: 'gemini-4-carbon-high',
        inputTokens: 120000,
        cacheReadTokens: 100000,
        outputTokens: 1200,
        totalContextTokens: 120000
      };
      m.setSessionCallsForTest?.([callObj], { route: cid, replace: true });
      m.setSessionTimelineForTest?.({
        conversation: cid,
        turns: [{ turnIndex: 1, turnKey: 'turn-1', preview: 'Please optimize the renderer pipeline', calls: [callObj] }]
      });
      m.renderTurnFooterStatsForTest?.();
    })()`);

    for (let i = 0; i < 30; i++) {
      const ready = await cdp.evaluate('Boolean(document.querySelector(".ag-cm-turn-footer"))');
      if (ready) break;
      await new Promise((r) => setTimeout(r, 60));
    }

    const activeState = await cdp.evaluate(`(() => {
      const m = window.__AGContextMeter;
      const conv = document.getElementById('conv-root');
      const compactCmdMsg = document.createElement('div');
      compactCmdMsg.setAttribute('data-testid', 'user-message');
      compactCmdMsg.id = 'u-compact-cmd';
      compactCmdMsg.textContent = '/compact';
      conv.appendChild(compactCmdMsg);

      const liveChip = document.createElement('div');
      liveChip.id = 'host-compacting-chip';
      liveChip.textContent = '正在压缩上下文...';
      conv.appendChild(liveChip);

      m.beginCompactingTransitionForTest?.();
      m.checkHostDomCompactionSignalsForTest?.({ force: true });
      m.renderTurnFooterStatsForTest?.();
      const spin = document.querySelector('[data-testid="ag-turn-compacting-indicator"]');
      return {
        hasFooter: Boolean(document.querySelector('.ag-cm-turn-footer')),
        hasSpin: Boolean(spin),
        spinText: spin ? spin.textContent : ''
      };
    })()`);

    assert.equal(
      activeState.hasSpin,
      true,
      '压缩真正进行中时必须显示旋转圈且绝不因 /compact 命令气泡本身误消'
    );
    assert.equal(activeState.spinText.includes('自动'), false, '手动 /compact 不应误标为自动压缩');

    const clearedOnPreInvocation = await cdp.evaluate(`(async () => {
      const m = window.__AGContextMeter;
      const conv = document.getElementById('conv-root');
      document.getElementById('host-compacting-chip')?.remove();
      window.__mockInProgressCp = -1;
      await m.scanForTest?.();

      const nextUserMsg = document.createElement('div');
      nextUserMsg.setAttribute('data-testid', 'user-message');
      nextUserMsg.textContent = '继续排查下一个模块';
      conv.appendChild(nextUserMsg);

      const preHookRow = document.createElement('div');
      preHookRow.textContent = 'Hook Json PreInvocation > 正在处理';
      conv.appendChild(preHookRow);

      m.checkHostDomCompactionSignalsForTest?.({ force: true });
      m.renderTurnFooterStatsForTest?.();
      const spinAfter = document.querySelector('[data-testid="ag-turn-compacting-indicator"]');
      const snap = m.buildCompactionProgressSnapshotForTest?.() || null;
      return {
        hasSpinAfter: Boolean(spinAfter),
        phaseAfter: snap ? snap.phase : null,
        activeAfter: snap ? snap.active : null
      };
    })()`);

    assert.equal(
      clearedOnPreInvocation.hasSpinAfter,
      false,
      '/compact 完成后发新消息进入 PreInvocation 时无需等待新 checkpoint 或模型 streaming 必须立即清除旋转圈'
    );
    assert.equal(clearedOnPreInvocation.activeAfter, false);
    assert.equal(clearedOnPreInvocation.phaseAfter, 'completed');
  } finally {
    await browser?.close();
    srv.closeAllConnections();
    srv.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch {}
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
    } catch {}
  }
});
