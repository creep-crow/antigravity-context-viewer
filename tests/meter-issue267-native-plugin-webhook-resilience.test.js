'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const { NATIVE_PLUGIN_FILES, installNativePlugin } = require('../lib/native-plugin-installer');
const { applyUpdateAsync } = require('../lib/meter-collector');
const { createReleaseZip } = require('../scripts/package-release');

function runNodeScriptInSubprocess(scriptBody, envOverrides = {}) {
  const res = spawnSync(process.execPath, ['-e', scriptBody], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      AG_METER_TEST_MODE: '1',
      ...envOverrides
    }
  });
  return res;
}

test('Issue #267 断言 1: NATIVE_PLUGIN_FILES 包含 meter-webhook.js，完整部署后从目标目录加载账号总览成功', async (t) => {
  assert.ok(
    NATIVE_PLUGIN_FILES.includes('meter-webhook.js'),
    'NATIVE_PLUGIN_FILES 必须包含 meter-webhook.js'
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-issue267-full-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const pluginDir = path.join(tmpRoot, 'plugins', 'context-viewer');
  const stateDir = path.join(tmpRoot, 'state');
  const homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const inst = await installNativePlugin({
    sourceDir: repoRoot,
    pluginDir,
    stateDir,
    homeDir,
    configureLauncher: false,
    disableLegacyAutostart: false,
    allowNonIsolatedInTest: true
  });
  assert.equal(inst.ok, true);
  assert.equal(
    fs.existsSync(path.join(pluginDir, 'meter-webhook.js')),
    true,
    '部署后的 context-viewer/ 目录必须真实存在 meter-webhook.js'
  );

  const accountsStorePath = path.join(stateDir, 'accounts_v1.json');
  fs.writeFileSync(
    accountsStorePath,
    JSON.stringify(
      {
        version: 1,
        activeAccountEmail: 'dev-user@example.com',
        accounts: {
          'dev-user@example.com': {
            email: 'dev-user@example.com',
            name: 'Dev User',
            addedAt: '2026-12-14T00:00:00.000Z'
          }
        }
      },
      null,
      2
    ),
    'utf8'
  );

  const script = `
    const path = require('path');
    const pluginDir = process.env.TEST_PLUGIN_DIR;
    const stateDir = process.env.TEST_STATE_DIR;
    const accountsMod = require(path.join(pluginDir, 'meter-accounts.js'));
    const mgr = accountsMod.createAccountsManager({
      stateDir,
      pluginSettingsDir: stateDir,
      detectCurrentClient: () => ({ email: 'dev-user@example.com' })
    });
    const overview = mgr.getOverviewState();
    console.log(JSON.stringify({
      activeAccountEmail: overview.activeAccountEmail,
      accountCount: Array.isArray(overview.accounts) ? overview.accounts.length : -1,
      hasWebhookObj: Boolean(overview.webhookNotification && typeof overview.webhookNotification.enabled === 'boolean')
    }));
  `;
  const sub = runNodeScriptInSubprocess(script, {
    TEST_PLUGIN_DIR: pluginDir,
    TEST_STATE_DIR: stateDir
  });
  assert.ifError(sub.error);
  assert.equal(sub.status, 0, `子进程退出异常: ${sub.stderr}`);
  const parsed = JSON.parse(
    String(sub.stdout || '')
      .trim()
      .split(/\r?\n/)
      .pop()
  );
  assert.equal(parsed.activeAccountEmail, 'dev-user@example.com');
  assert.equal(parsed.accountCount, 1);
  assert.equal(parsed.hasWebhookObj, true);
});

test('Issue #267 断言 2: 模拟 1.0.23 旧更新器漏拷 meter-webhook.js，物理删除后账号识别与插件设置读写零异常', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-issue267-legacy-missing-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const pluginDir = path.join(tmpRoot, 'isolated-host', 'plugins', 'context-viewer');
  const stateDir = path.join(tmpRoot, 'state');
  const homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const inst = await installNativePlugin({
    sourceDir: repoRoot,
    pluginDir,
    stateDir,
    homeDir,
    configureLauncher: false,
    disableLegacyAutostart: false,
    allowNonIsolatedInTest: true
  });
  assert.equal(inst.ok, true);

  const webhookTarget = path.join(pluginDir, 'meter-webhook.js');
  assert.equal(fs.existsSync(webhookTarget), true);
  fs.unlinkSync(webhookTarget);
  assert.equal(fs.existsSync(webhookTarget), false);

  fs.writeFileSync(
    path.join(stateDir, 'accounts_v1.json'),
    JSON.stringify(
      {
        version: 1,
        activeAccountEmail: 'legacy-upgrade@example.com',
        accounts: {
          'legacy-upgrade@example.com': {
            email: 'legacy-upgrade@example.com',
            name: 'Legacy Upgrade User',
            addedAt: '2026-12-14T00:00:00.000Z'
          }
        }
      },
      null,
      2
    ),
    'utf8'
  );

  const script = `
    (async () => {
      const path = require('path');
      const pluginDir = process.env.TEST_PLUGIN_DIR;
      const stateDir = process.env.TEST_STATE_DIR;
      const accountsMod = require(path.join(pluginDir, 'meter-accounts.js'));
      const collectorMod = require(path.join(pluginDir, 'meter-collector.js'));

      const mgr = accountsMod.createAccountsManager({
        stateDir,
        pluginSettingsDir: stateDir,
        detectCurrentClient: () => ({ email: 'legacy-upgrade@example.com' })
      });

      const overview = mgr.getOverviewState();
      const settingsBefore = collectorMod.getPluginSettings(stateDir);
      const saveNormal = collectorMod.savePluginSettings({ dockPosition: 'compact' }, stateDir);
      const saveWebhook = collectorMod.savePluginSettings({
        webhookNotification: {
          enabled: true,
          provider: 'generic',
          url: 'https://example.com/webhooks/secret-token-123456'
        }
      }, stateDir);
      const settingsAfter = collectorMod.getPluginSettings(stateDir);
      const testSendRes = await mgr.testWebhookNotification({
        enabled: true,
        provider: 'generic',
        url: 'https://example.com/webhooks/secret-token-123456'
      });

      console.log(JSON.stringify({
        activeAccountEmail: overview.activeAccountEmail,
        accountCount: overview.accounts.length,
        settingsBeforeOk: settingsBefore.ok,
        saveNormalOk: saveNormal.ok,
        saveWebhookOk: saveWebhook.ok,
        maskedWebhookUrl: settingsAfter.webhookNotification.url,
        hasWebhookUrl: settingsAfter.webhookNotification.hasUrl,
        testSendOk: testSendRes.ok,
        testSendErrorCode: testSendRes.errorCode || testSendRes.code
      }));
    })().catch((err) => {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
  `;

  const sub = runNodeScriptInSubprocess(script, {
    TEST_PLUGIN_DIR: pluginDir,
    TEST_STATE_DIR: stateDir
  });
  assert.ifError(sub.error);
  assert.equal(sub.status, 0, `缺失 meter-webhook.js 时子进程不得报错: ${sub.stderr}`);
  assert.doesNotMatch(sub.stderr, /Cannot find module '\.\/meter-webhook'/);

  const parsed = JSON.parse(
    String(sub.stdout || '')
      .trim()
      .split(/\r?\n/)
      .pop()
  );
  assert.equal(parsed.activeAccountEmail, 'legacy-upgrade@example.com');
  assert.equal(parsed.accountCount, 1);
  assert.equal(parsed.settingsBeforeOk, true);
  assert.equal(parsed.saveNormalOk, true);
  assert.equal(parsed.saveWebhookOk, true);
  assert.equal(parsed.hasWebhookUrl, true);
  assert.ok(
    !parsed.maskedWebhookUrl.includes('secret-token-123456'),
    '降级配置回显也不得暴露明文 Webhook token'
  );
  assert.equal(parsed.testSendOk, false);
  assert.equal(parsed.testSendErrorCode, 'webhook_module_missing');
});

test('Issue #267 断言 3: check-release-manifest.js 在 NATIVE_PLUGIN_FILES 或 RESTORE_ADDITIONS 移除 meter-webhook.js 时拦截', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-issue267-manifest-gate-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { COMMON_FILES, NATIVE_PLUGIN_FILES: manifestNativeFiles, VSCODE_RUNTIME_FILES } = require(
    path.join(repoRoot, 'lib', 'runtime-manifest.js')
  );
  const allPlaceholders = Array.from(
    new Set([...COMMON_FILES, ...manifestNativeFiles, ...VSCODE_RUNTIME_FILES])
  );

  for (const [targetName, exportKey, expectedPattern] of [
    ['native-plugin-installer.js', 'NATIVE_PLUGIN_FILES', /NATIVE_PLUGIN_FILES/],
    ['restore.js', 'RESTORE_ADDITIONS', /restore additions/]
  ]) {
    await t.test(`移除 ${targetName} (${exportKey}) 中的 meter-webhook.js 必须返回非 0`, () => {
      const workDir = path.join(tmpDir, exportKey.toLowerCase());
      fs.mkdirSync(path.join(workDir, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(workDir, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(workDir, 'ide', 'vscode'), { recursive: true });
      for (const rel of allPlaceholders) {
        const dest = path.join(workDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, rel.endsWith('.json') ? '{"version":"1.0.0"}' : '');
      }
      fs.writeFileSync(
        path.join(workDir, 'ide', 'vscode', 'package.json'),
        '{"version":"1.0.0"}',
        'utf8'
      );
      fs.copyFileSync(
        path.join(repoRoot, 'scripts', 'check-release-manifest.js'),
        path.join(workDir, 'scripts', 'check-release-manifest.js')
      );
      const manifestSrc = fs.readFileSync(
        path.join(repoRoot, 'lib', 'runtime-manifest.js'),
        'utf8'
      );
      const mutatedManifest = `${manifestSrc}\nmodule.exports = { ...module.exports, ${exportKey}: Object.freeze(module.exports.${exportKey}.filter((f) => f !== 'meter-webhook.js')) };\n`;
      fs.writeFileSync(path.join(workDir, 'lib', 'runtime-manifest.js'), mutatedManifest, 'utf8');
      fs.writeFileSync(path.join(workDir, 'runtime-manifest.js'), mutatedManifest, 'utf8');

      const res = spawnSync(process.execPath, ['scripts/check-release-manifest.js'], {
        cwd: workDir,
        encoding: 'utf8',
        timeout: 10000
      });
      assert.ifError(res.error);
      assert.equal(res.status, 1, `缺少 meter-webhook.js 时 check-release-manifest.js 应返回 1`);
      assert.match(res.stderr, /meter-webhook\.js/);
      assert.match(res.stderr, expectedPattern);
    });
  }
});

test('Issue #267 断言 4: applyUpdateAsync 原生插件更新优先委托新版包内 native-plugin-installer.js 以完整复制新版新增文件', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-issue267-delegated-installer-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const targetPluginDir = path.join(tmpRoot, 'plugins', 'context-viewer');
  const stateDir = path.join(tmpRoot, 'state');
  const homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(targetPluginDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const futureFileName = 'meter-future-module.js';
  const futureFileContent = "'use strict';\nmodule.exports = { featureVersion: '9.9.9' };\n";
  const futureVersion = '9.9.9';
  const zipName = `antigravity-context-viewer_${futureVersion}_plugin.zip`;

  const realManifestSrc = fs.readFileSync(
    path.join(repoRoot, 'lib', 'runtime-manifest.js'),
    'utf8'
  );
  const upgradedManifestSrc = realManifestSrc.replace(
    "'meter-webhook.js',",
    `'meter-webhook.js',\n  '${futureFileName}',`
  );
  assert.notEqual(
    upgradedManifestSrc,
    realManifestSrc,
    '构造新版 runtime-manifest 时必须成功追加 futureFileName'
  );

  const realPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const upgradedPkgJson =
    JSON.stringify({ ...realPkg, version: futureVersion, displayVersion: futureVersion }, null, 2) +
    '\n';
  const realPluginJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  const upgradedPluginJson =
    JSON.stringify({ ...realPluginJson, version: futureVersion }, null, 2) + '\n';

  const zipFiles = Array.from(new Set([...NATIVE_PLUGIN_FILES, futureFileName])).sort();
  const zipBuf = createReleaseZip(zipFiles, null, {
    entryPrefix: 'context-viewer',
    fileOverrides: {
      'runtime-manifest.js': upgradedManifestSrc,
      'package.json': upgradedPkgJson,
      'plugin.json': upgradedPluginJson,
      [futureFileName]: futureFileContent
    }
  });
  const zipSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  const checksumText = `${zipSha}  ${zipName}\n`;

  const downloadBase = `https://github.com/elviscjn-cjn/antigravity-context-viewer/releases/download/v${futureVersion}`;
  const mockRelease = {
    tag_name: `v${futureVersion}`,
    name: `v${futureVersion}`,
    body: `# v${futureVersion}`,
    prerelease: false,
    draft: false,
    published_at: '2026-12-14T00:00:00Z',
    html_url: `https://github.com/elviscjn-cjn/antigravity-context-viewer/releases/tag/v${futureVersion}`,
    assets: [
      { name: zipName, browser_download_url: `${downloadBase}/${zipName}` },
      { name: 'checksums.txt', browser_download_url: `${downloadBase}/checksums.txt` }
    ]
  };

  const writeStreamAsync = (ws, data) =>
    new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.end(data, resolve);
    });

  const mockFetcher = async (url, opts = {}) => {
    const u = String(url || '');
    if (opts && opts.streamTo) {
      if (u.endsWith('/checksums.txt')) {
        await writeStreamAsync(opts.streamTo, Buffer.from(checksumText, 'utf8'));
        return;
      }
      if (u.endsWith(`/${zipName}`)) {
        await writeStreamAsync(opts.streamTo, zipBuf);
        return;
      }
      throw new Error(`Unexpected stream URL in mockFetcher: ${u}`);
    }
    if (u.includes('/releases')) {
      return JSON.stringify([mockRelease]);
    }
    throw new Error(`Unexpected URL in mockFetcher: ${u}`);
  };

  const updateRes = await applyUpdateAsync({
    version: futureVersion,
    currentVersion: '1.0.23',
    nativePlugin: true,
    pluginDir: targetPluginDir,
    stateDir,
    homeDir,
    allowNonIsolatedInTest: true,
    _requestGithubUrl: mockFetcher
  });

  assert.equal(updateRes.ok, true, `applyUpdateAsync 失败: ${updateRes.error || ''}`);
  assert.equal(updateRes.nativePluginUpdated, true);
  assert.equal(
    fs.existsSync(path.join(targetPluginDir, 'meter-webhook.js')),
    true,
    '更新后的插件目录必须包含 meter-webhook.js'
  );
  assert.equal(
    fs.existsSync(path.join(targetPluginDir, futureFileName)),
    true,
    'applyUpdateAsync 必须委托新版包内 native-plugin-installer.js 将旧版清单外的新增文件复制到目标插件目录'
  );
  assert.equal(
    fs.readFileSync(path.join(targetPluginDir, futureFileName), 'utf8'),
    futureFileContent
  );
});
