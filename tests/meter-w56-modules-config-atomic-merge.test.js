'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const { builtinAsar } = require('../lib/asar-engine');
const { TAGS } = require('../lib/modular-installer');
const modulesConfig = require('../lib/modules-config');
const meterMain = require('../lib/meter-main');
const { createLiveRequestHandler } = require('../lib/live-host');
const configSync = require('../lib/meter-config-sync');
const rehydrate = require('../lib/meter-rehydrate');
const autoguard = require('../lib/meter-autoguard');
const meterEnhance = require('../lib/meter-enhance');
const hostGuard = require('../lib/host-guard');

const WHITELIST_JS_FILES = [
  'lib/modules-config.js',
  'lib/meter-main.js',
  'lib/live-host.js',
  'lib/live-i18n.js',
  'i18n/i18n-runtime.js',
  'src/i18n/i18n-runtime.js',
  'sidecars/panel/main.mjs',
  'lib/meter-rehydrate.js',
  'tests/meter-w56-modules-config-atomic-merge.test.js',
  'tests/meter-w56-live-i18n-restore-and-race.test.js',
  'tests/meter-w56-rehydrate-hook-array-coexistence.test.js',
  'tests/meter-sidecar-runtime-i18n-recovery.test.js',
  'tests/meter-rehydrate.test.js',
  'tests/meter-cdp-runtime-i18n.test.js'
];

function scanJsOrdinaryComments(code) {
  const hits = [];
  const len = code.length;
  let i = 0;
  let line = 1;
  let lastTokType = 'punct';
  let lastTokVal = '';
  const tplStack = [];
  const regexPrevKeywords = new Set([
    'return', 'throw', 'case', 'delete', 'void', 'typeof',
    'in', 'instanceof', 'of', 'new', 'yield', 'await', 'else', 'do'
  ]);
  const advanceLine = (ch, next) => {
    if (ch === '\r') {
      line += 1;
      return next === '\n' ? 2 : 1;
    }
    if (ch === '\n') {
      line += 1;
      return 1;
    }
    return 0;
  };
  while (i < len) {
    const ch = code[i];
    if (tplStack.length > 0 && tplStack[tplStack.length - 1] === 0) {
      if (ch === '\\') { i += 2; continue; }
      const step = advanceLine(ch, code[i + 1]);
      if (step > 0) { i += step; continue; }
      if (ch === '`') {
        tplStack.pop();
        i += 1;
        lastTokType = 'val';
        lastTokVal = '`';
        continue;
      }
      if (ch === '$' && code[i + 1] === '{') {
        tplStack[tplStack.length - 1] = 1;
        i += 2;
        lastTokType = 'punct';
        lastTokVal = '{';
        continue;
      }
      i += 1;
      continue;
    }
    const nlStep = advanceLine(ch, code[i + 1]);
    if (nlStep > 0) { i += nlStep; continue; }
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < len && code[i] !== q) {
        if (code[i] === '\\') { i += 2; continue; }
        const s = advanceLine(code[i], code[i + 1]);
        if (s > 0) { i += s; continue; }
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
      const text = code.slice(start, i).trim();
      if (!text.includes('@ag-ide-exclude')) {
        hits.push({ line: cLine, kind: 'line', preview: text.slice(0, 80) });
      }
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const cLine = line;
      const start = i;
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) {
        const s = advanceLine(code[i], code[i + 1]);
        if (s > 0) { i += s; continue; }
        i += 1;
      }
      const text = code.slice(start, Math.min(len, i + 2));
      if (!text.includes('@ag-ide-exclude')) {
        hits.push({ line: cLine, kind: 'block', preview: text.slice(0, 80) });
      }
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
      lastTokType = regexPrevKeywords.has(word) ? 'kw' : 'ident';
      lastTokVal = word;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < len && /[0-9A-Fa-fxobn._eE]/.test(code[i])) i += 1;
      lastTokType = 'val';
      lastTokVal = 'num';
      continue;
    }
    if ((ch === '+' && code[i + 1] === '+') || (ch === '-' && code[i + 1] === '-')) {
      lastTokType = 'punct';
      lastTokVal = ch + ch;
      i += 2;
      continue;
    }
    lastTokType = 'punct';
    lastTokVal = ch;
    i += 1;
  }
  return hits;
}

async function makeSandbox(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(root, 'state');
  const configDir = path.join(root, 'gemini-config');
  const syncFolder = path.join(root, 'sync-backups');
  const asarSrcDir = path.join(root, 'asar-src');
  const asarPath = path.join(root, 'app.asar');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(syncFolder, { recursive: true });
  fs.mkdirSync(path.join(asarSrcDir, 'dist', 'i18n'), { recursive: true });

  const utilsContent = [
    TAGS.METER_UTILS_START,
    'function installContextMeter() {}',
    TAGS.METER_UTILS_END,
    TAGS.PROXY_START,
    'const _cfgCandidates = ["modules.json"]; let _proxyUrl = null; function applyProxy(s) { s.setProxy({}); }',
    TAGS.PROXY_END
  ].join('\n');
  const preloadContent = [
    TAGS.METER_PRELOAD_START,
    'const contextMeterAPI = {};',
    TAGS.METER_PRELOAD_END,
    TAGS.CHINESE_START,
    'const _dictData = ' + JSON.stringify({ exact: { Settings: '设置', Cancel: '取消', Help: '帮助', Save: '保存', Open: '打开', Close: '关闭', Edit: '编辑', View: '视图', File: '文件', Search: '搜索', Copy: '复制', Paste: '粘贴', Undo: '撤销', Redo: '重做', Delete: '删除', Rename: '重命名', Refresh: '刷新', Reload: '重新加载', Quit: '退出', Window: '窗口', Terminal: '终端', Output: '输出', Problems: '问题', Extensions: '扩展', Theme: '主题', Language: '语言', Profile: '个人资料', Account: '账号', SignIn: '登录', SignOut: '退出登录', Proxy: '代理', Network: '网络', General: '常规', Advanced: '高级', Security: '安全', Privacy: '隐私', Updates: '更新', About: '关于' } }) + ';',
    'window.__AGY_I18N_DATA__ = _dictData;',
    'const _ch = { enabled: false }; const _i18nConfig = { enabled: false }; if (!_i18nConfig.enabled && _ch.enabled === true) { console.log("modules.json"); }',
    'function createI18nEngine() {} function translateSingleUnit() {}',
    'window.__AGY_I18N_CONFIG__ = _i18nConfig;',
    TAGS.CHINESE_END
  ].join('\n');
  fs.writeFileSync(path.join(asarSrcDir, 'dist', 'utils.js'), utilsContent, 'utf8');
  fs.writeFileSync(path.join(asarSrcDir, 'dist', 'preload.js'), preloadContent, 'utf8');
  fs.writeFileSync(path.join(asarSrcDir, 'dist', 'meter-main.js'), 'module.exports = {};', 'utf8');
  fs.writeFileSync(path.join(asarSrcDir, 'dist', 'meter-core.js'), 'module.exports = {};', 'utf8');
  fs.writeFileSync(path.join(asarSrcDir, 'dist', 'i18n', 'zh-CN.json'), '{"exact":{"Settings":"设置"}}', 'utf8');
  fs.writeFileSync(path.join(asarSrcDir, 'package.json'), JSON.stringify({ name: 'antigravity-fixture', version: '2.42.0' }), 'utf8');
  await builtinAsar.createPackage(asarSrcDir, asarPath);

  return {
    root,
    stateDir,
    configDir,
    syncFolder,
    asarPath,
    cleanup() {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
    }
  };
}

function startDelayedLoopbackProxy(delayMs = 45) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.once('data', () => {
        const timer = setTimeout(() => {
          if (!sock.destroyed) {
            try { sock.end('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch {}
          }
        }, delayMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(() => r()))
      });
    });
  });
}

function postJson(port, routePath, payload, secret) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: routePath,
      method: 'POST',
      headers: {
        Origin: 'vscode-file://vscode-app',
        'X-AG-Context-Token': secret,
        'Content-Type': 'application/json',
        Connection: 'close'
      }
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(payload || {}));
  });
}

function runChildModulesUpdate(stateDir, patchObj) {
  const script = `
    process.noAsar = true;
    process.env.AG_METER_TEST_MODE = '1';
    const mc = require(${JSON.stringify(path.join(ROOT_DIR, 'lib', 'modules-config.js'))});
    const stateDir = ${JSON.stringify(stateDir)};
    const patch = ${JSON.stringify(patchObj)};
    mc.updateModulesConfigSync(patch, { stateDir });
    process.stdout.write('OK');
  `;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', script], { cwd: ROOT_DIR, windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(String(stdout || '').trim());
    });
  });
}

test('W56-2 修复1A: 同进程双窗口与跨进程并发保存不同子模块 10/10 零丢失且内存桥接缓存一致', async () => {
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  const prevGeminiDir = process.env.AG_METER_GEMINI_CONFIG_DIR;
  const proxySrv = await startDelayedLoopbackProxy(65);
  try {
    for (let round = 0; round < 10; round++) {
      const sb = await makeSandbox(`ag-w56-conc-r${round}-`);
      process.env.AG_METER_STATE_DIR = sb.stateDir;
      process.env.AG_METER_GEMINI_CONFIG_DIR = sb.configDir;
      modulesConfig.clearModulesConfigCacheForTest();
      modulesConfig.invalidateDiskModulesCache();
      meterMain.invalidateReadOnlyBridgeCache('all');

      try {
        const initCfg = modulesConfig.loadModulesConfig({ stateDir: sb.stateDir });
        initCfg.modules.meter.geminiResetAnnouncementEnabled = true;
        modulesConfig.saveModulesConfig(initCfg, { stateDir: sb.stateDir });

        const localFrame = { url: 'https://127.0.0.1:5173/' };
        const ev = { senderFrame: localFrame, sender: { mainFrame: localFrame } };

        const proxyTask = meterMain.handleToggleModule(ev, 'proxy', true, {
          proxyUrl: proxySrv.url,
          asarPath: sb.asarPath
        });
        await new Promise((r) => setTimeout(r, 8));

        const chineseTask = meterMain.handleToggleModule(ev, 'chinese', true, {
          language: 'zh-CN',
          brandTitle: 'translated',
          asarPath: sb.asarPath
        });
        const visualTask = rehydrate.handleVisualExplainConfig(
          { enabled: true, mode: 'balanced' },
          { stateDir: sb.stateDir, geminiMdPath: path.join(sb.root, 'GEMINI.md'), detectPython: async () => false }
        );
        const rehydrateTask = rehydrate.applyRehydrateAsync({
          configDir: sb.configDir,
          stateDir: sb.stateDir,
          _pythonProbe: () => ({ ok: true, command: 'python', executable: 'python', version: '3.12' }),
          _nativeDisabled: true
        });
        const childTask = runChildModulesUpdate(sb.stateDir, {
          hostInstall: { customPath: sb.asarPath, lastUpdated: `round-${round}` }
        });

        const [pRes, cRes, vRes, rRes, childOut] = await Promise.all([
          proxyTask,
          chineseTask,
          visualTask,
          rehydrateTask,
          childTask
        ]);

        assert.equal(pRes.ok, true, `round ${round} proxy toggle failed: ${pRes.error}`);
        assert.equal(cRes.ok, true, `round ${round} chinese toggle failed: ${cRes.error}`);
        assert.equal(vRes.ok, true, `round ${round} visualExplain failed`);
        assert.equal(rRes.ok, true, `round ${round} rehydrate apply failed: ${rRes.error}`);
        assert.equal(childOut, 'OK', `round ${round} child process write failed`);

        const onDisk = modulesConfig.loadModulesConfig({ stateDir: sb.stateDir, bypassCache: true });
        assert.equal(onDisk.modules.proxy.enabled, true, `round ${round} proxy must stay enabled`);
        assert.equal(onDisk.modules.proxy.proxyUrl, proxySrv.url, `round ${round} proxyUrl preserved`);
        assert.equal(onDisk.modules.chinese.enabled, true, `round ${round} chinese must not be lost`);
        assert.equal(onDisk.modules.chinese.language, 'zh-CN', `round ${round} chinese language preserved`);
        assert.equal(onDisk.modules.chinese.brandTitle, 'translated', `round ${round} brandTitle preserved`);
        assert.equal(onDisk.modules.visualExplain.enabled, true, `round ${round} visualExplain enabled preserved`);
        assert.equal(onDisk.modules.visualExplain.mode, 'balanced', `round ${round} visualExplain mode preserved`);
        assert.equal(onDisk.modules.rehydrate.enabled, true, `round ${round} rehydrate enabled preserved`);
        assert.equal(onDisk.modules.rehydrate.managed, true, `round ${round} rehydrate managed preserved`);
        assert.equal(onDisk.modules.hostInstall.customPath, sb.asarPath, `round ${round} cross-process hostInstall preserved`);
        assert.equal(onDisk.modules.meter.geminiResetAnnouncementEnabled, true, `round ${round} meter sub-flag preserved`);

        const bridgeSnap = meterMain.readChineseConfigBridgeThrottled({ ttlMs: 0 });
        assert.equal(bridgeSnap.enabled, true, `round ${round} bridge enabled must match disk`);
        assert.equal(bridgeSnap.language, 'zh-CN', `round ${round} bridge language must match disk`);
        assert.equal(bridgeSnap.brandTitle, 'translated', `round ${round} bridge brandTitle must match disk`);
      } finally {
        sb.cleanup();
      }
    }
  } finally {
    await proxySrv.close();
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
    if (prevGeminiDir !== undefined) process.env.AG_METER_GEMINI_CONFIG_DIR = prevGeminiDir;
    else delete process.env.AG_METER_GEMINI_CONFIG_DIR;
  }
});

test('W56-2 修复1B: 单子模块前向未知枚举局部降级、未知扩展透传与真实损坏 JSON 拒写 10/10', async () => {
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  try {
    for (let round = 0; round < 10; round++) {
      const sb = await makeSandbox(`ag-w56-schema-r${round}-`);
      process.env.AG_METER_STATE_DIR = sb.stateDir;
      modulesConfig.clearModulesConfigCacheForTest();
      modulesConfig.invalidateDiskModulesCache();
      const cfgPath = path.join(sb.stateDir, 'modules.json');
      const localFrame = { url: 'https://127.0.0.1:5173/' };
      const ev = { senderFrame: localFrame, sender: { mainFrame: localFrame } };

      try {
        const preexistingHook = { enabled: true, PreInvocation: [{ type: 'command', command: 'python legacy.py', timeout: 10 }] };
        const forwardObj = {
          schemaVersion: modulesConfig.SCHEMA_VERSION,
          futureTopExtension: { flag: `v-${round}`, list: [1, 2, 3] },
          modules: {
            meter: { enabled: true, geminiResetAnnouncementEnabled: true },
            chinese: { enabled: false, language: 'en', brandTitle: 'english', desktopOnly: true, lastUpdated: null },
            proxy: { enabled: true, proxyUrl: 'http://127.0.0.1:10809', bypassList: 'localhost', lastTestedAt: null },
            rehydrate: { enabled: true, managed: true, baselineCaptured: true, hadPreexistingHook: true, preexistingHook },
            visualExplain: { enabled: true, mode: 'pro', futureSlider: 7 },
            hostInstall: { customPath: `D:/CustomHost-${round}/resources/app.asar`, lastUpdated: '2026-12-26T00:00:00Z' },
            futureModule: { enabled: true, nested: { mode: 'ultra' } }
          }
        };
        fs.writeFileSync(cfgPath, JSON.stringify(forwardObj, null, 2) + '\n', 'utf8');

        const loaded = modulesConfig.loadModulesConfig({ stateDir: sb.stateDir, bypassCache: true });
        assert.equal(loaded.__configFatalCorrupted, false, `round ${round} single module enum must not be fatal`);
        assert.equal(loaded.modules.proxy.enabled, true, `round ${round} sibling proxy must load normally`);
        assert.equal(loaded.modules.proxy.proxyUrl, 'http://127.0.0.1:10809');
        assert.equal(loaded.modules.rehydrate.managed, true);
        assert.deepEqual(loaded.modules.rehydrate.preexistingHook, preexistingHook);
        assert.equal(loaded.modules.hostInstall.customPath, `D:/CustomHost-${round}/resources/app.asar`);
        assert.equal(loaded.modules.meter.geminiResetAnnouncementEnabled, true);
        assert.deepEqual(loaded.futureTopExtension, forwardObj.futureTopExtension);
        assert.deepEqual(loaded.modules.futureModule, forwardObj.modules.futureModule);
        assert.equal(loaded.modules.visualExplain.mode, 'lite', `round ${round} unknown enum locally downgraded`);

        const togRes = await meterMain.handleToggleModule(ev, 'chinese', true, {
          language: 'zh-CN',
          brandTitle: 'translated',
          asarPath: sb.asarPath
        });
        assert.equal(togRes.ok, true, `round ${round} toggle chinese must succeed under partial forward enum`);

        const rawAfter = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        assert.equal(rawAfter.modules.chinese.enabled, true);
        assert.equal(rawAfter.modules.chinese.brandTitle, 'translated');
        assert.equal(rawAfter.modules.proxy.enabled, true);
        assert.equal(rawAfter.modules.proxy.proxyUrl, 'http://127.0.0.1:10809');
        assert.deepEqual(rawAfter.modules.rehydrate.preexistingHook, preexistingHook);
        assert.equal(rawAfter.modules.hostInstall.customPath, `D:/CustomHost-${round}/resources/app.asar`);
        assert.deepEqual(rawAfter.futureTopExtension, forwardObj.futureTopExtension);
        assert.deepEqual(rawAfter.modules.futureModule, forwardObj.modules.futureModule);
        assert.equal(rawAfter.modules.visualExplain.mode, 'pro', `round ${round} untouched forward enum preserved on disk`);

        const corruptSamples = [
          '{"schemaVersion":"0.8.8","modules":{"proxy":{"enabled":true',
          '',
          '[]',
          '{"schemaVersion":"0.8.8","modules":[]}'
        ];
        for (const badRaw of corruptSamples) {
          fs.writeFileSync(cfgPath, badRaw, 'utf8');
          await assert.rejects(
            () => modulesConfig.updateModulesConfig({ chinese: { enabled: true } }, { stateDir: sb.stateDir }),
            (err) => err && err.code === 'EMODULESCORRUPT'
          );
          assert.equal(fs.readFileSync(cfgPath, 'utf8'), badRaw, 'updateModulesConfig must not overwrite corrupt file');

          const failTog = await meterMain.handleToggleModule(ev, 'meter', true, { asarPath: sb.asarPath });
          assert.equal(failTog.ok, false);
          assert.equal(failTog.errorCode, 'EMODULESCORRUPT');
          assert.equal(fs.readFileSync(cfgPath, 'utf8'), badRaw, 'handleToggleModule must not overwrite corrupt file');
        }

        const recovered = await modulesConfig.updateModulesConfig(
          { chinese: { enabled: false, language: 'en' } },
          { stateDir: sb.stateDir, allowOverwriteCorrupt: true }
        );
        assert.equal(recovered.modules.chinese.enabled, false);
        const baks = fs.readdirSync(sb.stateDir).filter((f) => f.startsWith('modules.json.corrupt.') && f.endsWith('.bak'));
        assert.ok(baks.length >= 1, 'explicit recovery must keep corrupt backup');
      } finally {
        sb.cleanup();
      }
    }
  } finally {
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
  }
});

test('W56-2 修复1C: 主进程 IPC 与 live-host HTTP 全子模块写入路由均 10/10 触发 config-sync 自动同步通知', async () => {
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  const prevGeminiDir = process.env.AG_METER_GEMINI_CONFIG_DIR;
  const origNotify = configSync.notifyConfigChangedForAutoSync;
  const origApplyAg = autoguard.applyAutoGuardAsync;
  const origDisableAg = autoguard.disableAutoGuardAsync;
  const origRestoreAg = autoguard.restoreAutoGuardAsync;
  const origApplyEnh = meterEnhance.applyEnhancePatchAsync;
  const origRestoreEnh = meterEnhance.restoreAllEnhanceAsync;
  const origEnableHg = hostGuard.enableHostGuard;
  const origDisableHg = hostGuard.disableHostGuard;
  const origApplyRh = rehydrate.applyRehydrateAsync;
  const origDisableRh = rehydrate.disableRehydrateAsync;
  const origRestoreRh = rehydrate.restoreRehydrateAsync;
  const origApplyNudge = rehydrate.applyAntiSilenceNudgeAsync;
  const origDisableNudge = rehydrate.disableAntiSilenceNudgeAsync;
  const origVisualCfg = rehydrate.handleVisualExplainConfig;

  let notifyCount = 0;
  configSync.notifyConfigChangedForAutoSync = () => { notifyCount += 1; };
  autoguard.applyAutoGuardAsync = async () => ({ ok: true, changed: true });
  autoguard.disableAutoGuardAsync = async () => ({ ok: true, changed: true });
  autoguard.restoreAutoGuardAsync = async () => ({ ok: true, changed: true });
  meterEnhance.applyEnhancePatchAsync = async () => ({ ok: true, changed: true });
  meterEnhance.restoreAllEnhanceAsync = async () => ({ ok: true, changed: true });
  hostGuard.enableHostGuard = async () => ({ ok: true, changed: true });
  hostGuard.disableHostGuard = async () => ({ ok: true, changed: true });
  rehydrate.applyRehydrateAsync = async () => ({ ok: true, changed: true });
  rehydrate.disableRehydrateAsync = async () => ({ ok: true, changed: true });
  rehydrate.restoreRehydrateAsync = async () => ({ ok: true, changed: true });
  rehydrate.applyAntiSilenceNudgeAsync = async () => ({ ok: true, changed: true });
  rehydrate.disableAntiSilenceNudgeAsync = async () => ({ ok: true, changed: true });
  rehydrate.handleVisualExplainConfig = async (req) => ({
    ok: true,
    enabled: Boolean(req?.enabled),
    mode: req?.mode || 'lite',
    changed: Boolean(req && Object.keys(req).length > 0)
  });

  try {
    for (let round = 0; round < 10; round++) {
      const sb = await makeSandbox(`ag-w56-sync-r${round}-`);
      process.env.AG_METER_STATE_DIR = sb.stateDir;
      process.env.AG_METER_GEMINI_CONFIG_DIR = sb.configDir;
      modulesConfig.clearModulesConfigCacheForTest();
      modulesConfig.invalidateDiskModulesCache();

      const handlers = {};
      meterMain.registerMeterIpcHandlers({ handle: (ch, fn) => { handlers[ch] = fn; } }, { stateDir: sb.stateDir });
      const localFrame = { url: 'https://127.0.0.1:5173/' };
      const ev = { senderFrame: localFrame, sender: { mainFrame: localFrame } };

      const secret = `sync-secret-${round}`;
      const liveHandler = createLiveRequestHandler({
        api: { origin: 'vscode-file://vscode-app' },
        secret
      });
      const srv = http.createServer(liveHandler);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;

      try {
        const expectNotifyDelta = async (label, expectedDelta, fn) => {
          const before = notifyCount;
          const res = await fn();
          assert.equal(res.ok, true, `round ${round} ${label} must return ok:true`);
          assert.equal(notifyCount - before, expectedDelta, `round ${round} ${label} notify delta mismatch`);
        };

        await expectNotifyDelta('ipc toggle-module', 1, () => handlers['context-meter:toggle-module'](ev, 'chinese', true, { language: 'zh-CN', asarPath: sb.asarPath }));
        await expectNotifyDelta('ipc rehydrate-apply', 1, () => handlers['context-meter:rehydrate-apply'](ev, {}));
        await expectNotifyDelta('ipc rehydrate-disable', 1, () => handlers['context-meter:rehydrate-disable'](ev, {}));
        await expectNotifyDelta('ipc rehydrate-restore', 1, () => handlers['context-meter:rehydrate-restore'](ev, {}));
        await expectNotifyDelta('ipc anti-silence-apply', 1, () => handlers['context-meter:anti-silence-nudge-apply'](ev, {}));
        await expectNotifyDelta('ipc anti-silence-disable', 1, () => handlers['context-meter:anti-silence-nudge-disable'](ev, {}));
        await expectNotifyDelta('ipc visual-explain read', 0, () => handlers['context-meter:visual-explain-config'](ev, {}));
        await expectNotifyDelta('ipc visual-explain write', 1, () => handlers['context-meter:visual-explain-config'](ev, { enabled: true, mode: 'balanced' }));
        await expectNotifyDelta('ipc autoguard-apply', 1, () => handlers['context-meter:autoguard-apply'](ev, {}));
        await expectNotifyDelta('ipc autoguard-disable', 1, () => handlers['context-meter:autoguard-disable'](ev, {}));
        await expectNotifyDelta('ipc autoguard-restore', 1, () => handlers['context-meter:autoguard-restore'](ev, {}));
        await expectNotifyDelta('ipc enhance-apply', 1, () => handlers['context-meter:enhance-apply'](ev, {}));
        await expectNotifyDelta('ipc enhance-restore', 1, () => handlers['context-meter:enhance-restore'](ev, {}));
        await expectNotifyDelta('ipc host-guard enable', 1, () => handlers['context-meter:host-guard-action'](ev, { action: 'enable' }));
        await expectNotifyDelta('ipc host-guard disable', 1, () => handlers['context-meter:host-guard-action'](ev, { action: 'disable' }));
        await expectNotifyDelta('ipc host-guard status', 0, () => handlers['context-meter:host-guard-action'](ev, { action: 'status' }));
        await expectNotifyDelta('ipc host-install-path set', 1, () => handlers['context-meter:host-install-path'](ev, { action: 'set', path: sb.asarPath }));
        await expectNotifyDelta('ipc host-install-path clear', 1, () => handlers['context-meter:host-install-path'](ev, { action: 'clear' }));
        await expectNotifyDelta('ipc host-install-path get', 0, () => handlers['context-meter:host-install-path'](ev, { action: 'get' }));

        await expectNotifyDelta('http toggle-module', 1, () => postJson(port, '/toggle-module', { name: 'chinese', enable: false, opts: { language: 'en', asarPath: sb.asarPath } }, secret));
        await expectNotifyDelta('http rehydrate-apply', 1, () => postJson(port, '/rehydrate-apply', {}, secret));
        await expectNotifyDelta('http rehydrate-disable', 1, () => postJson(port, '/rehydrate-disable', {}, secret));
        await expectNotifyDelta('http rehydrate-restore', 1, () => postJson(port, '/rehydrate-restore', {}, secret));
        await expectNotifyDelta('http anti-silence-apply', 1, () => postJson(port, '/anti-silence-nudge-apply', {}, secret));
        await expectNotifyDelta('http anti-silence-disable', 1, () => postJson(port, '/anti-silence-nudge-disable', {}, secret));
        await expectNotifyDelta('http visual-explain read', 0, () => postJson(port, '/visual-explain-config', {}, secret));
        await expectNotifyDelta('http visual-explain write', 1, () => postJson(port, '/visual-explain-config', { enabled: true, mode: 'lite' }, secret));
        await expectNotifyDelta('http autoguard-apply', 1, () => postJson(port, '/autoguard-apply', {}, secret));
        await expectNotifyDelta('http autoguard-disable', 1, () => postJson(port, '/autoguard-disable', {}, secret));
        await expectNotifyDelta('http autoguard-restore', 1, () => postJson(port, '/autoguard-restore', {}, secret));
        await expectNotifyDelta('http enhance-apply', 1, () => postJson(port, '/enhance-apply', {}, secret));
        await expectNotifyDelta('http enhance-restore', 1, () => postJson(port, '/enhance-restore', {}, secret));
        await expectNotifyDelta('http host-guard enable', 1, () => postJson(port, '/host-guard-action', { action: 'enable' }, secret));
        await expectNotifyDelta('http host-guard disable', 1, () => postJson(port, '/host-guard-action', { action: 'disable' }, secret));
        await expectNotifyDelta('http host-guard status', 0, () => postJson(port, '/host-guard-action', { action: 'status' }, secret));
        await expectNotifyDelta('http host-install-path set', 1, () => postJson(port, '/host-install-path', { action: 'set', path: sb.asarPath }, secret));
        await expectNotifyDelta('http host-install-path clear', 1, () => postJson(port, '/host-install-path', { action: 'clear' }, secret));
        await expectNotifyDelta('http host-install-path get', 0, () => postJson(port, '/host-install-path', { action: 'get' }, secret));
      } finally {
        await new Promise((r) => {
          try { srv.closeAllConnections?.(); } catch {}
          srv.close(() => r());
        });
        sb.cleanup();
      }
    }
  } finally {
    configSync.notifyConfigChangedForAutoSync = origNotify;
    autoguard.applyAutoGuardAsync = origApplyAg;
    autoguard.disableAutoGuardAsync = origDisableAg;
    autoguard.restoreAutoGuardAsync = origRestoreAg;
    meterEnhance.applyEnhancePatchAsync = origApplyEnh;
    meterEnhance.restoreAllEnhanceAsync = origRestoreEnh;
    hostGuard.enableHostGuard = origEnableHg;
    hostGuard.disableHostGuard = origDisableHg;
    rehydrate.applyRehydrateAsync = origApplyRh;
    rehydrate.disableRehydrateAsync = origDisableRh;
    rehydrate.restoreRehydrateAsync = origRestoreRh;
    rehydrate.applyAntiSilenceNudgeAsync = origApplyNudge;
    rehydrate.disableAntiSilenceNudgeAsync = origDisableNudge;
    rehydrate.handleVisualExplainConfig = origVisualCfg;
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
    if (prevGeminiDir !== undefined) process.env.AG_METER_GEMINI_CONFIG_DIR = prevGeminiDir;
    else delete process.env.AG_METER_GEMINI_CONFIG_DIR;
  }
});

test('W56-2 硬门禁: 11 个白名单文件词法级 0 普通注释与双份 i18n-runtime SHA-256 100% 一致', () => {
  const bufA = fs.readFileSync(path.join(ROOT_DIR, 'i18n', 'i18n-runtime.js'));
  const bufB = fs.readFileSync(path.join(ROOT_DIR, 'src', 'i18n', 'i18n-runtime.js'));
  const shaA = crypto.createHash('sha256').update(bufA).digest('hex');
  const shaB = crypto.createHash('sha256').update(bufB).digest('hex');
  assert.equal(shaA, shaB, 'i18n/i18n-runtime.js 与 src/i18n/i18n-runtime.js SHA-256 必须完全一致');
  assert.equal(Buffer.compare(bufA, bufB), 0);

  for (const rel of WHITELIST_JS_FILES) {
    const abs = path.join(ROOT_DIR, rel);
    assert.equal(fs.existsSync(abs), true, `missing whitelist file: ${rel}`);
    const hits = scanJsOrdinaryComments(fs.readFileSync(abs, 'utf8'));
    assert.deepEqual(hits, [], `${rel} 必须保持词法级 0 普通注释`);
  }
});
