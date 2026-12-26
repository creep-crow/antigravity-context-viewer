'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {
  createIsolatedTmpDir,
  removeDirWithRetry,
  launchHeadlessBrowser
} = require('./composer-browser');

const ROOT_DIR = path.resolve(__dirname, '..');
const COMPOSER_DOM_HEURISTICS_SRC = fs.readFileSync(
  path.join(ROOT_DIR, 'src', 'renderer', 'composer-dom-heuristics.js'),
  'utf8'
);
const TP_SRC = fs.readFileSync(
  path.join(ROOT_DIR, 'src', 'renderer', 'typing-predictor.js'),
  'utf8'
);
const TFX_SRC = fs.readFileSync(
  path.join(ROOT_DIR, 'src', 'renderer', 'typing-prediction-fx.js'),
  'utf8'
);
const NP_ALIGN_SRC = fs.readFileSync(
  path.join(ROOT_DIR, 'src', 'renderer', 'next-prompt-alignment.js'),
  'utf8'
);
const NP_SRC = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'next-prompt.js'), 'utf8');

test('真浏览器 E2E：Lexical 异步微任务与慢帧 Reconcile 下按 Tab 采纳预测值严格只填入 1 遍（杜绝 execCommand + paste 双写）', async () => {
  const tmpDir = createIsolatedTmpDir('tab-no-dup');
  const npRuntime = `
(function () {
  const activeDisposers = new Set();
  const state = { route: 'conv-no-dup-001', disposed: false, count: 2, sessionCalls: [{ callId: 'c1', status: 'final' }] };
  const t = (k) => (k === 'nextPrompt.tabToFill' ? '填入' : k);
  const sameRouteId = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
  const hasLiveHttpBridge = () => false;
  const resolveLiveHttpUrl = (p) => p;
  ${NP_SRC}
  bindNextPromptComposerListeners();
  window.__npTest = {
    show(comp, text) { renderNextPromptGhost(comp, text); },
    accept(comp) { return beginAcceptNextPrompt(comp); },
    dismiss() { dismissNextPromptSuggestion(true); }
  };
})();
`;

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; font-family: "Google Sans Flex", "Segoe UI", "PingFang SC", sans-serif; }
  body { margin: 0; padding: 28px 36px; background: #101013; color: #f4f4f6; }
  .title { font-size: 13px; color: #a1a1aa; margin-bottom: 12px; }
  .surface-composer {
    position: relative; width: 780px; border-radius: 18px; padding: 14px 16px 12px;
    background: #18181c; border: 1.5px solid rgba(139, 92, 246, 0.45);
    display: flex; flex-direction: column; gap: 12px;
  }
  .editor-host { position: relative; }
  .lex-ed {
    min-height: 26px; outline: none; font-size: 14.5px; line-height: 22px; color: #f4f4f5;
    white-space: pre-wrap; word-break: break-word;
  }
  .lex-ed p { margin: 0; }
  .bar { display: flex; justify-content: space-between; align-items: center; font-size: 12.5px; color: #a1a1aa; }
  .send-pill { width: 28px; height: 28px; border-radius: 99px; background: #7c5cff; color: #fff; display: inline-flex; align-items: center; justify-content: center; border: 0; }
</style>
</head>
<body>
  <div class="title" id="status-banner">Tab 预测单次原子填入验证</div>
  <div class="surface-composer" id="main-composer" data-cascade-id="conv-no-dup-001">
    <div class="editor-host">
      <div id="lex-editor" class="lex-ed" data-lexical-editor="true" contenteditable="true" role="combobox"><p><br></p></div>
    </div>
    <div class="bar">
      <span>+   ✦ Gemini Helium 超高 ▾</span>
      <span>⚡ 极速 ▾   🎤   <button class="send-pill" data-testid="send-button">→</button></span>
    </div>
  </div>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const u = (req.url || '/').split('?')[0];
    if (u === '/composer-dom-heuristics.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(COMPOSER_DOM_HEURISTICS_SRC);
      return;
    }
    if (u === '/typing-prediction-fx.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(TFX_SRC);
      return;
    }
    if (u === '/typing-predictor.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(TP_SRC);
      return;
    }
    if (u === '/next-prompt-alignment.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(NP_ALIGN_SRC);
      return;
    }
    if (u === '/np-runtime.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(npRuntime);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  let browser;
  try {
    browser = await launchHeadlessBrowser('http://127.0.0.1:' + port + '/', tmpDir, {
      width: 900,
      height: 260,
      deviceScaleFactor: 2
    });
    const { cdp } = browser;
    const exactSentence = '你直接帮我关掉 iPhoneMirror，我重插好线解锁了，继续推送安装吧';

    for (let retry = 0; retry < 50; retry++) {
      const ready = await cdp.evaluate(`Boolean(document.getElementById('lex-editor'))`);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    await cdp.evaluate(`
      (async () => {
        const load = (src) => new Promise((res, rej) => {
          const s = document.createElement('script');
          s.src = src;
          s.onload = () => res();
          s.onerror = () => rej(new Error('Script load error: ' + src));
          document.head.appendChild(s);
        });
        await load('/composer-dom-heuristics.js');
        await load('/typing-prediction-fx.js');
        await load('/typing-predictor.js');
        await load('/next-prompt-alignment.js');
        await load('/np-runtime.js');

        const ed = document.getElementById('lex-editor');
        window.__lexStats = { beforeInputCount: 0, pasteCount: 0, delayMode: 'microtask', stateText: '' };

        const scheduleLexicalCommit = () => {
          const commitDom = () => {
            const p = ed.querySelector('p') || ed.appendChild(document.createElement('p'));
            if (window.__lexStats.stateText) {
              p.textContent = window.__lexStats.stateText;
              const r = document.createRange();
              r.selectNodeContents(p);
              r.collapse(false);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(r);
            } else {
              p.innerHTML = '<br>';
            }
          };
          if (window.__lexStats.delayMode === 'slow-raf') {
            // 模拟重负载晚于第 1 个 rAF 才提交 DOM
            requestAnimationFrame(() => { queueMicrotask(commitDom); });
          } else {
            queueMicrotask(commitDom);
          }
        };

        ed.addEventListener('beforeinput', (ev) => {
          if (ev.inputType === 'insertText' && ev.data) {
            ev.preventDefault();
            window.__lexStats.beforeInputCount += 1;
            window.__lexStats.stateText += ev.data;
            scheduleLexicalCommit();
          }
        });

        ed.addEventListener('paste', (ev) => {
          const txt = ev.clipboardData?.getData('text/plain') || '';
          if (txt) {
            ev.preventDefault();
            window.__lexStats.pasteCount += 1;
            window.__lexStats.stateText += txt;
            scheduleLexicalCommit();
          }
        });

        window.__fxCtrl = window.AGTypingPredictionFx.createTypingPredictionFxController({
          document, window,
          initialConfig: { enabled: true, predictEnabled: true, acceptSweep: true }
        });
        window.__fxCtrl.start();

        window.__tpCtrl = window.AGTypingPredictor.createTypingPredictorController({
          document, window,
          enabled: true,
          debounceMs: 40,
          getRouteId: () => 'conv-no-dup-001',
          getRecentTurns: () => [{ role: 'assistant', text: '请重插好连接线后告诉我' }],
          getFxController: () => window.__fxCtrl,
          requestPrediction: async () => ({ ok: true, suggestion: ${JSON.stringify(exactSentence)} })
        });
        window.__tpCtrl.start();
        return true;
      })();
    `);

    await cdp.evaluate(`
      (async () => {
        const ed = document.getElementById('lex-editor');
        window.__lexStats = { beforeInputCount: 0, pasteCount: 0, delayMode: 'microtask', stateText: '' };
        ed.innerHTML = '<p><br></p>';
        ed.focus();
        await window.__tpCtrl.requestImmediateForTest(ed, 'followup', 'test');
        return window.__tpCtrl.getActiveSuggestion(ed);
      })();
    `);

    await cdp.pressTabRealKey();
    await new Promise((r) => setTimeout(r, 90));

    const resCase1 = await cdp.evaluate(`
      (() => {
        const ed = document.getElementById('lex-editor');
        const sel = window.getSelection();
        return {
          text: (ed.textContent || '').trim(),
          beforeInputCount: window.__lexStats.beforeInputCount,
          pasteCount: window.__lexStats.pasteCount,
          collapsed: Boolean(sel && sel.isCollapsed)
        };
      })();
    `);

    assert.equal(
      resCase1.text,
      exactSentence,
      '真实 Lexical 微任务异步更新下按 Tab 必须精确只填入 1 遍，不得重复两遍'
    );
    assert.equal(
      resCase1.pasteCount,
      1,
      'Lexical 受控编辑器应通过官方 PASTE_COMMAND 精确单次写入 1 次'
    );
    assert.equal(resCase1.beforeInputCount, 0, '严禁额外走第二条插入通道');
    assert.equal(resCase1.collapsed, true, '采纳后光标必须折叠在句尾');

    if (process.env.AG_EXPORT_SCREENSHOT_PATH) {
      await cdp.evaluate(`
        document.getElementById('status-banner').textContent = '修复后实测：Lexical 异步微任务下按下真实 Tab 键 — 精确单次填入（1x），零双倍重复，光标稳停句尾';
      `);
      await new Promise((r) => setTimeout(r, 40));
      await cdp.screenshotViewport(process.env.AG_EXPORT_SCREENSHOT_PATH);
    }

    await new Promise((r) => setTimeout(r, 290));
    const resCase2 = await cdp.evaluate(`
      (async () => {
        const ed = document.getElementById('lex-editor');
        window.__lexStats = { beforeInputCount: 0, pasteCount: 0, delayMode: 'slow-raf', stateText: '' };
        ed.innerHTML = '<p><br></p>';
        ed.focus();
        await window.__tpCtrl.requestImmediateForTest(ed, 'followup', 'test');
        window.__tpCtrl.acceptActiveSuggestion(ed);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
        return {
          text: (ed.textContent || '').trim(),
          pasteCount: window.__lexStats.pasteCount
        };
      })();
    `);
    assert.equal(resCase2.text, exactSentence, '慢帧 Lexical 更新下也不得抢跑补发第二遍');
    assert.equal(resCase2.pasteCount, 1);

    await new Promise((r) => setTimeout(r, 290));
    const resCase3 = await cdp.evaluate(`
      (async () => {
        const ed = document.getElementById('lex-editor');
        window.__lexStats = { beforeInputCount: 0, pasteCount: 0, delayMode: 'microtask', stateText: '你直接帮我关掉 ' };
        ed.innerHTML = '<p>你直接帮我关掉 </p>';
        ed.focus();
        const r = document.createRange();
        r.selectNodeContents(ed.firstChild);
        r.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        await window.__tpCtrl.requestImmediateForTest(ed, 'inline', 'test');
        window.__tpCtrl.acceptActiveSuggestion(ed);
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        return {
          text: (ed.textContent || '').trim(),
          pasteCount: window.__lexStats.pasteCount
        };
      })();
    `);
    assert.equal(
      resCase3.text,
      exactSentence,
      '行内续写在 Lexical 异步微任务下同样只补全 1 遍后缀'
    );
    assert.equal(resCase3.pasteCount, 1);

    await new Promise((r) => setTimeout(r, 290));
    const resCase4 = await cdp.evaluate(`
      (async () => {
        window.__tpCtrl.setEnabled(false);
        const comp = document.getElementById('main-composer');
        const ed = document.getElementById('lex-editor');
        window.__lexStats = { beforeInputCount: 0, pasteCount: 0, delayMode: 'microtask', stateText: '' };
        ed.innerHTML = '<p><br></p>';
        ed.focus();
        window.__npTest.show(comp, ${JSON.stringify(exactSentence)});
        window.__npTest.accept(comp);
        // 模拟同一瞬间第二个引擎实例重复写入同一句话 -> 必须被 260ms 全局幂等锁直接拦截！
        window.AGTypingPredictor.insertTextAtomically(ed, ${JSON.stringify(exactSentence)}, { document, window });
        await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        return {
          text: (ed.textContent || '').trim(),
          pasteCount: window.__lexStats.pasteCount,
          dedupedParse: window.AGTypingPredictor.parsePredictedIntent(${JSON.stringify(exactSentence + exactSentence)})
        };
      })();
    `);
    assert.equal(
      resCase4.text,
      exactSentence,
      '双引擎同帧重放同一预测文本时必须被 260ms 幂等锁拦截，只填 1 遍'
    );
    assert.equal(resCase4.pasteCount, 1);
    assert.equal(
      resCase4.dedupedParse,
      exactSentence,
      '若模型原始输出包含完全对半重复句子也应自动折叠去重'
    );
  } finally {
    await browser?.close();
    try {
      server.closeAllConnections?.();
    } catch {}
    await new Promise((r) => server.close(r));
    await removeDirWithRetry(tmpDir);
  }
});
