'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const rehydrate = require('../lib/meter-rehydrate');

function makeEnv(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(root, 'state');
  const configDir = path.join(root, 'gemini-config');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  return {
    root,
    stateDir,
    configDir,
    hooksJsonPath: path.join(configDir, 'hooks.json'),
    hooksDir: path.join(configDir, 'hooks'),
    rehydrateScriptPath: path.join(configDir, 'hooks', rehydrate.SCRIPT_FILENAME),
    emptyGuardScriptPath: path.join(configDir, 'hooks', rehydrate.EMPTY_GUARD_SCRIPT_FILENAME),
    nudgeScriptPath: path.join(configDir, 'hooks', rehydrate.NUDGE_SCRIPT_FILENAME),
    cleanup() {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
    }
  };
}

const mockPythonProbe = () => ({
  ok: true,
  command: 'python',
  executable: 'python',
  version: '3.12.2'
});

test('W56-2 修复3A: post-compact-rehydrate 启用前已含自定义数组项与自定义事件键的全周期无损共存 10/10', () => {
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  try {
    for (let round = 0; round < 10; round++) {
      const env = makeEnv(`ag-w56-rh-preexist-r${round}-`);
      process.env.AG_METER_STATE_DIR = env.stateDir;
      try {
        const userSibling = {
          enabled: true,
          PreInvocation: [{ type: 'command', command: 'node /user/sibling.js', timeout: 5 }]
        };
        const userPre = { type: 'command', command: 'node /user/custom-pre.js', timeout: 7 };
        const userStop = { type: 'command', command: 'node /user/custom-stop.js', timeout: 6 };
        const userCustomEvt = [{ type: 'command', command: 'node /user/custom-tool.js', timeout: 4 }];
        const initialHooks = {
          'user-sibling-hook': userSibling,
          'post-compact-rehydrate': {
            enabled: true,
            PreInvocation: [userPre],
            Stop: [userStop],
            PreToolUse: userCustomEvt
          }
        };
        fs.writeFileSync(env.hooksJsonPath, JSON.stringify(initialHooks, null, 2) + '\n', 'utf8');

        const opts = {
          configDir: env.configDir,
          stateDir: env.stateDir,
          _pythonProbe: mockPythonProbe,
          _nativeDisabled: true
        };

        const apply1 = rehydrate.applyRehydrate(opts);
        assert.equal(apply1.ok, true);
        assert.equal(apply1.status.status, 'enabled');
        assert.equal(apply1.status.hookManagedByPlugin, true);

        const afterApply1 = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        assert.deepEqual(afterApply1['user-sibling-hook'], userSibling);
        assert.deepEqual(afterApply1['post-compact-rehydrate'].PreToolUse, userCustomEvt);
        assert.equal(afterApply1['post-compact-rehydrate'].PreInvocation.length, 2);
        assert.deepEqual(afterApply1['post-compact-rehydrate'].PreInvocation[0], userPre);
        assert.ok(afterApply1['post-compact-rehydrate'].PreInvocation[1].command.includes(rehydrate.SCRIPT_FILENAME));
        assert.equal(afterApply1['post-compact-rehydrate'].Stop.length, 2);
        assert.deepEqual(afterApply1['post-compact-rehydrate'].Stop[0], userStop);
        assert.ok(afterApply1['post-compact-rehydrate'].Stop[1].command.includes(rehydrate.EMPTY_GUARD_SCRIPT_FILENAME));

        const apply2 = rehydrate.applyRehydrate(opts);
        assert.equal(apply2.ok, true);
        assert.equal(apply2.changed, false);
        const afterApply2 = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        assert.deepEqual(afterApply2, afterApply1, '重应用必须幂等无重复插件项');

        const forceMode = round % 2 === 1;
        const restoreRes = rehydrate.restoreRehydrate({ ...opts, force: forceMode });
        assert.equal(restoreRes.ok, true);
        assert.equal(fs.existsSync(env.rehydrateScriptPath), false);
        assert.equal(fs.existsSync(env.emptyGuardScriptPath), false);

        const afterRestore = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        assert.deepEqual(afterRestore['user-sibling-hook'], userSibling);
        assert.deepEqual(afterRestore['post-compact-rehydrate'].PreInvocation, [userPre]);
        assert.deepEqual(afterRestore['post-compact-rehydrate'].Stop, [userStop]);
        assert.deepEqual(afterRestore['post-compact-rehydrate'].PreToolUse, userCustomEvt);
        assert.notEqual(rehydrate.getRehydrateStatus(opts).status, 'broken');
      } finally {
        env.cleanup();
      }
    }
  } finally {
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
  }
});

test('W56-2 修复3B: 启用后同数组追加自定义项时自动升级成功、重应用与常规/强制卸载保留自定义项且零悬空零空数组 10/10', () => {
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  const legacyScriptText = '#!/usr/bin/env python3\nprint("legacy-official-v1")\n';
  const legacySha = crypto.createHash('sha256').update(legacyScriptText, 'utf8').digest('hex');

  try {
    for (let round = 0; round < 10; round++) {
      const env = makeEnv(`ag-w56-rh-postadd-r${round}-`);
      process.env.AG_METER_STATE_DIR = env.stateDir;
      try {
        const opts = {
          configDir: env.configDir,
          stateDir: env.stateDir,
          _pythonProbe: mockPythonProbe,
          _nativeDisabled: true,
          _legacyBundledSha256s: [legacySha],
          _allowInTest: true
        };

        const applyRes = rehydrate.applyRehydrate(opts);
        assert.equal(applyRes.ok, true);

        fs.writeFileSync(env.rehydrateScriptPath, legacyScriptText, 'utf8');
        const userTelemetryStop = { type: 'command', command: 'node /user/my-stop-telemetry.js', timeout: 5 };
        const hooks = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        hooks['post-compact-rehydrate'].Stop.push(userTelemetryStop);
        fs.writeFileSync(env.hooksJsonPath, JSON.stringify(hooks, null, 2) + '\n', 'utf8');

        const statusBeforeUpg = rehydrate.getRehydrateStatus(opts);
        assert.equal(statusBeforeUpg.hookManagedByPlugin, true);
        assert.equal(statusBeforeUpg.scriptMatchesBundled, false);

        const upgRes = rehydrate.syncManagedRehydrateUpgrade(opts);
        assert.equal(upgRes.ok, true);
        assert.equal(upgRes.upgraded, true, `round ${round} auto-upgrade must succeed with coexisting custom item`);
        assert.equal(upgRes.status.scriptMatchesBundled, true);

        const hooksAfterUpg = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        assert.equal(hooksAfterUpg['post-compact-rehydrate'].PreInvocation.length, 1);
        assert.equal(hooksAfterUpg['post-compact-rehydrate'].Stop.length, 2);
        assert.deepEqual(hooksAfterUpg['post-compact-rehydrate'].Stop[1], userTelemetryStop);

        const reapplyRes = rehydrate.applyRehydrate(opts);
        assert.equal(reapplyRes.ok, true);
        const hooksAfterReapply = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        assert.equal(hooksAfterReapply['post-compact-rehydrate'].Stop.length, 2);
        assert.deepEqual(hooksAfterReapply['post-compact-rehydrate'].Stop[1], userTelemetryStop);

        const useForce = round % 2 === 1;
        const restoreRes = rehydrate.restoreRehydrate({ ...opts, force: useForce });
        assert.equal(restoreRes.ok, true);
        assert.equal(fs.existsSync(env.rehydrateScriptPath), false);
        assert.equal(fs.existsSync(env.emptyGuardScriptPath), false);

        const hooksAfterRestore = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        const entryAfter = hooksAfterRestore['post-compact-rehydrate'];
        assert.ok(entryAfter, `round ${round} entry must stay for custom stop item`);
        assert.equal(Object.prototype.hasOwnProperty.call(entryAfter, 'PreInvocation'), false, '空 PreInvocation 数组键必须删除不留 []');
        assert.deepEqual(entryAfter.Stop, [userTelemetryStop]);

        const finalStatus = rehydrate.getRehydrateStatus(opts);
        assert.equal(finalStatus.status, 'not_installed');
        assert.notEqual(finalStatus.errorKey, 'rehydrate.err.missingScript');
      } finally {
        env.cleanup();
      }
    }
  } finally {
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
  }
});

test('W56-2 修复3C: silent-turn-nudge 同数组追加自定义项与带空格 b64decode 路径无损共存且零悬空死命令 10/10', () => {
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  try {
    for (let round = 0; round < 10; round++) {
      const env = makeEnv(`ag w56 nudge & (x86) r${round}-`);
      process.env.AG_METER_STATE_DIR = env.stateDir;
      try {
        const opts = {
          configDir: env.configDir,
          stateDir: env.stateDir,
          _pythonProbe: mockPythonProbe,
          _nativeDisabled: true
        };

        const en1 = rehydrate.applyAntiSilenceNudge(opts);
        assert.equal(en1.ok, true);
        assert.equal(en1.status.enabled, true);

        const userCustomPre = { type: 'command', command: 'node /user/custom-nudge-pre.js', timeout: 5 };
        const hooks = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        hooks['silent-turn-nudge'].PreInvocation.push(userCustomPre);
        hooks['silent-turn-nudge'].PostResponse = [{ type: 'command', command: 'node /user/custom-post.js', timeout: 5 }];
        fs.writeFileSync(env.hooksJsonPath, JSON.stringify(hooks, null, 2) + '\n', 'utf8');

        const en2 = rehydrate.applyAntiSilenceNudge(opts);
        assert.equal(en2.ok, true);
        const hooksAfterEn2 = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        assert.equal(hooksAfterEn2['silent-turn-nudge'].PreInvocation.length, 2);
        assert.deepEqual(hooksAfterEn2['silent-turn-nudge'].PreInvocation[1], userCustomPre);
        assert.equal(hooksAfterEn2['silent-turn-nudge'].PostResponse.length, 1);

        const disRes = rehydrate.disableAntiSilenceNudge(opts);
        assert.equal(disRes.ok, true);
        assert.equal(fs.existsSync(env.nudgeScriptPath), false);

        const hooksAfterDis = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        assert.deepEqual(hooksAfterDis['silent-turn-nudge'].PreInvocation, [userCustomPre]);
        assert.equal(hooksAfterDis['silent-turn-nudge'].PostResponse.length, 1);

        const stAfter = rehydrate.getAntiSilenceNudgeStatus(opts);
        assert.equal(stAfter.status, 'not_installed');
        assert.notEqual(stAfter.errorKey, 'nudge.err.missingScript');
      } finally {
        env.cleanup();
      }
    }
  } finally {
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
  }
});

test('W56-2 修复3D: 全新无 hooks.json 环境下启用后卸载删除空文件不留残壳，已有空文件则保留 10/10', () => {
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  try {
    for (let round = 0; round < 10; round++) {
      const envNew = makeEnv(`ag-w56-clean-empty-r${round}-`);
      process.env.AG_METER_STATE_DIR = envNew.stateDir;
      try {
        const opts = {
          configDir: envNew.configDir,
          stateDir: envNew.stateDir,
          _pythonProbe: mockPythonProbe,
          _nativeDisabled: true
        };
        assert.equal(fs.existsSync(envNew.hooksJsonPath), false);
        assert.equal(rehydrate.applyRehydrate(opts).ok, true);
        assert.equal(fs.existsSync(envNew.hooksJsonPath), true);
        assert.equal(rehydrate.restoreRehydrate(opts).ok, true);
        assert.equal(fs.existsSync(envNew.hooksJsonPath), false, `round ${round} rehydrate 卸载后不应残留空 hooks.json`);

        assert.equal(rehydrate.applyAntiSilenceNudge(opts).ok, true);
        assert.equal(fs.existsSync(envNew.hooksJsonPath), true);
        assert.equal(rehydrate.disableAntiSilenceNudge(opts).ok, true);
        assert.equal(fs.existsSync(envNew.hooksJsonPath), false, `round ${round} antiSilenceNudge 卸载后不应残留空 hooks.json`);
      } finally {
        envNew.cleanup();
      }

      const envPre = makeEnv(`ag-w56-preexisting-empty-r${round}-`);
      process.env.AG_METER_STATE_DIR = envPre.stateDir;
      try {
        fs.writeFileSync(envPre.hooksJsonPath, '{}\n', 'utf8');
        const opts = {
          configDir: envPre.configDir,
          stateDir: envPre.stateDir,
          _pythonProbe: mockPythonProbe,
          _nativeDisabled: true
        };
        assert.equal(rehydrate.applyRehydrate(opts).ok, true);
        assert.equal(rehydrate.restoreRehydrate(opts).ok, true);
        assert.equal(fs.existsSync(envPre.hooksJsonPath), true, `round ${round} 接管前已有 hooks.json 时不应误删`);
        assert.deepEqual(JSON.parse(fs.readFileSync(envPre.hooksJsonPath, 'utf8')), {});
      } finally {
        envPre.cleanup();
      }
    }
  } finally {
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
  }
});

test('W56-2 修复3E: 原生二进制 acv-rehydrate-* / acv-nudge-* 与用户自定义项共存升级及对称摘除 10/10', () => {
  const prevStateDir = process.env.AG_METER_STATE_DIR;
  const nativeBin = require('../lib/native-bin');
  const bundledRehydrateBuf = fs.readFileSync(path.join(__dirname, '..', 'rehydrate', rehydrate.SCRIPT_FILENAME));
  const bundledNudgeBuf = fs.readFileSync(path.join(__dirname, '..', 'rehydrate', rehydrate.NUDGE_SCRIPT_FILENAME));
  const bundledRehydrateSha = nativeBin.normalizedPySha256(bundledRehydrateBuf);
  const bundledNudgeSha = nativeBin.normalizedPySha256(bundledNudgeBuf);

  try {
    for (let round = 0; round < 10; round++) {
      const env = makeEnv(`ag-w56-native-coexist-r${round}-`);
      process.env.AG_METER_STATE_DIR = env.stateDir;
      const fakeNativeExe = path.join(env.root, process.platform === 'win32' ? 'acv-native.exe' : 'acv-native');
      const fakeBinContent = Buffer.from(`fake-acv-native-bin-round-${round}`);
      const fakeBinSha12 = crypto.createHash('sha256').update(fakeBinContent).digest('hex').slice(0, 12);
      fs.writeFileSync(fakeNativeExe, fakeBinContent);
      const nativeInfo = {
        name: 'acv-native',
        protocol: nativeBin.NATIVE_PROTOCOL,
        engineVersion: '1.1.91',
        productVersion: '1.1.91',
        capabilities: [nativeBin.CAP_REHYDRATE, nativeBin.CAP_NUDGE],
        parityPins: {
          [rehydrate.SCRIPT_FILENAME]: bundledRehydrateSha,
          [rehydrate.NUDGE_SCRIPT_FILENAME]: bundledNudgeSha
        }
      };

      try {
        const userPre = { type: 'command', command: 'node /user/native-coexist-pre.js', timeout: 5 };
        const userNudgePre = { type: 'command', command: 'node /user/native-coexist-nudge.js', timeout: 5 };
        fs.writeFileSync(env.hooksJsonPath, JSON.stringify({
          'post-compact-rehydrate': { enabled: true, PreInvocation: [userPre] },
          'silent-turn-nudge': { enabled: true, PreInvocation: [userNudgePre] }
        }, null, 2) + '\n', 'utf8');

        const opts = {
          configDir: env.configDir,
          stateDir: env.stateDir,
          allowNativeInTest: true,
          _pythonProbe: mockPythonProbe,
          _nativeProbe: () => ({ ok: true, path: fakeNativeExe, info: nativeInfo }),
          _probeDeployedNative: () => ({ ok: true, info: nativeInfo })
        };

        const rApply = rehydrate.applyRehydrate(opts);
        assert.equal(rApply.ok, true);
        assert.equal(rApply.status.runtime, 'native');
        assert.equal(rApply.status.hookManagedByPlugin, true);

        const nApply = rehydrate.applyAntiSilenceNudge(opts);
        assert.equal(nApply.ok, true);
        assert.equal(nApply.status.runtime, 'native');

        const hooksAfterApply = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        assert.equal(hooksAfterApply['post-compact-rehydrate'].PreInvocation.length, 2);
        assert.deepEqual(hooksAfterApply['post-compact-rehydrate'].PreInvocation[0], userPre);
        assert.ok(hooksAfterApply['post-compact-rehydrate'].PreInvocation[1].command.includes(`acv-rehydrate-${fakeBinSha12}`));
        assert.equal(hooksAfterApply['silent-turn-nudge'].PreInvocation.length, 2);
        assert.deepEqual(hooksAfterApply['silent-turn-nudge'].PreInvocation[0], userNudgePre);
        assert.ok(hooksAfterApply['silent-turn-nudge'].PreInvocation[1].command.includes(`acv-nudge-${fakeBinSha12}`));

        const ext = process.platform === 'win32' ? '.exe' : '';
        const deployedRhBin = path.join(env.hooksDir, `acv-rehydrate-${fakeBinSha12}${ext}`);
        const deployedNgBin = path.join(env.hooksDir, `acv-nudge-${fakeBinSha12}${ext}`);
        assert.equal(fs.existsSync(deployedRhBin), true);
        assert.equal(fs.existsSync(deployedNgBin), true);

        const rRestore = rehydrate.restoreRehydrate({ ...opts, force: round % 2 === 1 });
        assert.equal(rRestore.ok, true);
        assert.equal(fs.existsSync(deployedRhBin), false);
        assert.equal(fs.existsSync(env.rehydrateScriptPath), false);

        const nDisable = rehydrate.disableAntiSilenceNudge(opts);
        assert.equal(nDisable.ok, true);
        assert.equal(fs.existsSync(deployedNgBin), false);
        assert.equal(fs.existsSync(env.nudgeScriptPath), false);

        const hooksAfterClean = JSON.parse(fs.readFileSync(env.hooksJsonPath, 'utf8'));
        assert.deepEqual(hooksAfterClean['post-compact-rehydrate'].PreInvocation, [userPre]);
        assert.equal(Object.prototype.hasOwnProperty.call(hooksAfterClean['post-compact-rehydrate'], 'Stop'), false);
        assert.deepEqual(hooksAfterClean['silent-turn-nudge'].PreInvocation, [userNudgePre]);
        assert.equal(rehydrate.getRehydrateStatus(opts).status, 'not_installed');
        assert.equal(rehydrate.getAntiSilenceNudgeStatus(opts).status, 'not_installed');
      } finally {
        env.cleanup();
      }
    }
  } finally {
    if (prevStateDir !== undefined) process.env.AG_METER_STATE_DIR = prevStateDir;
    else delete process.env.AG_METER_STATE_DIR;
  }
});
