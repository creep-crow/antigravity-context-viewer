'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  getShortPath,
  isManagedStatusLineCommand,
  isOwnedStatusLineLauncherFile,
  buildCompatibleStatusLineCommand,
  resolveAgyLaunchChain,
  isScriptAdapted,
  buildAdaptedProxyScript,
  installCliAdapter,
  restoreCliAdapter,
  statusCliAdapter
} = require('../lib/meter-cli-adapter');
const {
  isPidAlive,
  parseCompanionArgs,
  recordProcessSessionBinding,
  getProcessSessionBinding,
  removeProcessSessionBinding,
  resolveSessionForCwd,
  runCompanion
} = require('../lib/meter-cli-companion');

function makeTempDir(prefix = 'acm-adapter-test-') {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(rawDir)
      : fs.realpathSync(rawDir);
  } catch {
    return rawDir;
  }
}

test('CLI 启动链路适配器: 解析、备份、增强生成与原样恢复已有 statusLine', () => {
  const tmpDir = makeTempDir('acm-adapter-');
  try {
    const proxyDir = path.join(tmpDir, 'proxy-bin');
    const binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(proxyDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const proxyScript = path.join(proxyDir, 'agy.cmd');
    const rawBinary = path.join(binDir, 'agy.exe');
    const companionScript = path.join(tmpDir, 'meter-cli-companion.js');
    const settingsPath = path.join(tmpDir, 'settings.json');

    const originalScriptContent = [
      '@echo off',
      'setlocal',
      'set "HTTP_PROXY=http://127.0.0.1:7897"',
      'set "HTTPS_PROXY=http://127.0.0.1:7897"',
      `"${rawBinary}" %*`,
      'exit /b %errorlevel%'
    ].join('\r\n');
    fs.writeFileSync(proxyScript, originalScriptContent, 'utf8');
    fs.writeFileSync(rawBinary, 'mock-binary', 'utf8');
    fs.writeFileSync(companionScript, '// mock companion', 'utf8');

    const userOriginalStatusLine = {
      command: 'my-custom-statusline-tool',
      stack_with_default: false
    };
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          model: 'Gemini 4 Hydrogen',
          statusLine: userOriginalStatusLine
        },
        null,
        2
      ),
      'utf8'
    );

    const chainInfo = resolveAgyLaunchChain({
      launchChain: [proxyScript, rawBinary]
    });
    assert.equal(chainInfo.proxyScript, proxyScript);
    assert.equal(chainInfo.rawBinary, rawBinary);

    const adaptedContent = buildAdaptedProxyScript(
      originalScriptContent,
      companionScript,
      rawBinary,
      { platform: 'win32' }
    );
    assert.ok(adaptedContent.includes('HTTP_PROXY=http://127.0.0.1:7897'), '必须保留原 HTTP_PROXY');
    assert.ok(
      adaptedContent.includes('HTTPS_PROXY=http://127.0.0.1:7897'),
      '必须保留原 HTTPS_PROXY'
    );
    assert.ok(adaptedContent.includes('meter-cli-companion.js'), '必须挂接伴随监视脚本');
    assert.ok(adaptedContent.includes('--run'), '必须通过 --run 托管原生客户端');
    assert.ok(adaptedContent.includes('%*'), '必须完整传递所有命令行参数');
    assert.ok(adaptedContent.includes('exit /b %errorlevel%'), '必须保留退出码');
    assert.equal(isScriptAdapted(originalScriptContent), false);
    assert.equal(isScriptAdapted(adaptedContent), true);

    const installRes = installCliAdapter({
      proxyScript,
      rawBinary,
      companionPath: companionScript,
      settingsPath
    });
    assert.equal(installRes.ok, true);
    assert.equal(installRes.backupCreated, true);
    assert.equal(installRes.statusLineConfigured, true);
    assert.ok(fs.existsSync(`${proxyScript}.bak`), '必须生成 .bak 备份');
    assert.equal(
      fs.readFileSync(`${proxyScript}.bak`, 'utf8'),
      originalScriptContent,
      '备份内容必须与原版一致'
    );

    const reInstallRes = installCliAdapter({
      proxyScript,
      rawBinary,
      companionPath: companionScript,
      settingsPath
    });
    assert.equal(reInstallRes.ok, true);
    assert.equal(reInstallRes.backupCreated, false, '重复安装绝不覆盖已有原版备份');

    const updatedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.ok(updatedSettings.statusLine, 'settings.json 必须配置 statusLine');
    assert.equal(updatedSettings.statusLine.stack_with_default, true);
    assert.ok(updatedSettings.statusLine.command.includes('statusline'));
    assert.equal(
      updatedSettings.statusLine.command.startsWith('node "'),
      false,
      '命令绝不能包含外层转义引号，防止 Go statusline_runner 误当成文件名'
    );

    const cliJsPath = path.join(path.parse(tmpDir).root, 'my-tools', 'cli.js');
    const testNoSpaces = buildCompatibleStatusLineCommand(cliJsPath);
    assert.equal(testNoSpaces, `node ${cliJsPath.replace(/\\/g, '/')} statusline`);
    assert.equal(testNoSpaces.includes('"'), false);
    if (process.platform !== 'win32') {
      assert.equal(
        buildCompatibleStatusLineCommand('/opt/my-tools/cli.js'),
        'node /opt/my-tools/cli.js statusline'
      );
    }

    const st = statusCliAdapter({ proxyScript, settingsPath });
    assert.equal(st.isAdapted, true);
    assert.equal(st.backupExists, true);
    assert.equal(st.statusLineConfigured, true);

    const restoreRes = restoreCliAdapter({ proxyScript, settingsPath });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.scriptRestored, true);
    assert.equal(restoreRes.statusLineRestored, true);
    assert.equal(
      fs.readFileSync(proxyScript, 'utf8'),
      originalScriptContent,
      '脚本必须完全还原为原版'
    );

    const restoredSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(
      restoredSettings.statusLine,
      userOriginalStatusLine,
      '还原后 settings.json 中必须完整恢复用户原版自定义 statusLine'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI 终端伴随监视守护: PID 绑定注册、同目录防串线与未就绪等待约束', () => {
  const tmpDir = makeTempDir('acm-companion-st-');
  try {
    const opts = parseCompanionArgs([
      '--target-pid',
      '99999',
      '--parent-pid',
      '88888',
      '--cwd',
      'D:\\work\\project-a',
      '--interval',
      '1000',
      '--once'
    ]);
    assert.equal(opts.targetPid, 99999);
    assert.equal(opts.parentPid, 88888);
    assert.equal(opts.cwd, 'D:\\work\\project-a');
    assert.equal(opts.interval, 1000);
    assert.equal(opts.once, true);

    recordProcessSessionBinding({
      pid: process.pid,
      sessionId: 'test-sess-bind-1234',
      cwd: 'D:\\work\\project-a',
      stateDir: tmpDir
    });
    const binding = getProcessSessionBinding(process.pid, { stateDir: tmpDir });
    assert.ok(binding);
    assert.equal(binding.sessionId, 'test-sess-bind-1234');

    const mockScan = {
      sessions: [
        { sessionId: 'test-sess-other', cwd: 'D:\\work\\project-a', contextUsedTokens: 12000 },
        { sessionId: 'test-sess-bind-1234', cwd: 'D:\\work\\project-a', contextUsedTokens: 34000 }
      ]
    };
    const matched = resolveSessionForCwd(mockScan, 'D:\\work\\project-a', {
      targetPid: process.pid,
      stateDir: tmpDir
    });
    assert.ok(matched);
    assert.equal(matched.sessionId, 'test-sess-bind-1234');
    assert.equal(matched.contextUsedTokens, 34000);

    const unbindMatched = resolveSessionForCwd(mockScan, 'D:\\work\\project-a', {
      targetPid: 987654,
      stateDir: tmpDir
    });
    assert.equal(unbindMatched, null, '未建立绑定的终端严禁回退到 scan.sessions[0]，必须返回 null');

    removeProcessSessionBinding(process.pid, { stateDir: tmpDir });
    assert.equal(getProcessSessionBinding(process.pid, { stateDir: tmpDir }), null);

    assert.equal(isPidAlive(process.pid), true);
    assert.equal(isPidAlive(2147483640), false);

    recordProcessSessionBinding({
      pid: 445566,
      companionPid: 778899,
      sessionId: 'test-sess-bind-1234',
      cwd: 'D:\\work\\project-a',
      stateDir: tmpDir
    });
    recordProcessSessionBinding({
      pid: 778899,
      companionPid: 778899,
      sessionId: 'test-sess-bind-1234',
      cwd: 'D:\\work\\project-a',
      stateDir: tmpDir
    });
    const matchedByCompanion = resolveSessionForCwd(mockScan, 'D:\\work\\project-a', {
      targetPid: 999111,
      companionPid: 778899,
      stateDir: tmpDir
    });
    assert.equal(
      matchedByCompanion?.sessionId,
      'test-sess-bind-1234',
      '状态栏通过 companionPid 写入的绑定必须被标题守护进程同源识别'
    );
    removeProcessSessionBinding(778899, { stateDir: tmpDir });
    removeProcessSessionBinding(445566, { stateDir: tmpDir });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Step 7.1: 无代理原脚本适配与无 .bak 还原不注入硬编码 127.0.0.1:7897 或 D:\\agy\\bin\\agy.exe', () => {
  const tmpDir = makeTempDir('acm-adapter-noproxy-');
  try {
    const proxyDir = path.join(tmpDir, 'proxy-bin');
    const binDir = path.join(tmpDir, 'custom-bin');
    fs.mkdirSync(proxyDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const proxyScript = path.join(proxyDir, 'agy.cmd');
    const rawBinary = path.join(binDir, 'agy.exe');
    const companionScript = path.join(tmpDir, 'meter-cli-companion.js');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const cleanOrig = `@echo off\r\nsetlocal\r\n"${rawBinary}" %*\r\nexit /b %errorlevel%\r\n`;
    fs.writeFileSync(proxyScript, cleanOrig, 'utf8');
    fs.writeFileSync(rawBinary, 'bin', 'utf8');
    fs.writeFileSync(companionScript, '// companion', 'utf8');
    fs.writeFileSync(settingsPath, '{}', 'utf8');

    const adapted = buildAdaptedProxyScript(cleanOrig, companionScript, rawBinary);
    assert.equal(adapted.includes('7897'), false, '无代理配置时不得强行注入 127.0.0.1:7897');
    assert.equal(adapted.includes('D:\\agy\\bin\\agy.exe'), false);
    assert.ok(adapted.includes(path.resolve(rawBinary)));

    fs.writeFileSync(proxyScript, adapted, 'utf8');
    const restoreRes = restoreCliAdapter({ proxyScript, settingsPath });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.scriptRestored, true);
    const restoredContent = fs.readFileSync(proxyScript, 'utf8');
    assert.equal(restoredContent.includes('7897'), false, '无 .bak 还原不得注入硬编码 7897');
    assert.equal(
      restoredContent.includes('D:\\agy\\bin\\agy.exe'),
      false,
      '无 .bak 还原不得硬编码 D:\\agy\\bin\\agy.exe'
    );
    assert.ok(restoredContent.includes(path.resolve(rawBinary)));
    assert.equal(isScriptAdapted(restoredContent), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Issue #146 安全回归: getShortPath 遇到 cmd 元字符或非绝对路径时原样返回，不拼进 shell 执行', () => {
  const { getShortPath } = require('../lib/meter-cli-adapter');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'meter-cli-adapter.js'), 'utf8');
  const fnSrc = src.slice(
    src.indexOf('function getShortPath('),
    src.indexOf('function buildCompatibleStatusLineCommand(')
  );
  assert.doesNotMatch(fnSrc, /\bexecSync\(/, 'getShortPath 不得再用 execSync 拼接整条 shell 命令');
  assert.ok(fnSrc.includes('["&|<>^%!`'), '必须拒绝含 cmd 元字符的路径');
  const B = String.fromCharCode(92);
  for (const bad of [
    'C:' + B + 'Program Files & calc',
    'C:' + B + 'Program Files' + B + '" & calc & "',
    'C:' + B + 'Dir With %PATH% Var',
    'C:' + B + 'Dir | whoami',
    'relative path'
  ]) {
    assert.equal(getShortPath(bad), bad, `危险或相对路径必须原样返回: ${bad}`);
  }
  if (process.platform === 'win32' && fs.existsSync('C:' + B + 'Program Files')) {
    const short = getShortPath('C:' + B + 'Program Files');
    assert.ok(!short.includes(' '), '真实存在的含空格绝对路径仍应解析为 8.3 短名');
  }
});

test('Issue #146 回归: 用户 settings.json 损坏时 installCliAdapter 不得以空对象覆盖写回，并上报 statusLineError', () => {
  const { installCliAdapter } = require('../lib/meter-cli-adapter');
  const tmpDir = makeTempDir('acm-adapter-corrupt-');
  try {
    const proxyDir = path.join(tmpDir, 'proxy-bin');
    const binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(proxyDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const proxyScript = path.join(proxyDir, 'agy.cmd');
    const rawBinary = path.join(binDir, 'agy.exe');
    const companionScript = path.join(tmpDir, 'meter-cli-companion.js');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(
      proxyScript,
      ['@echo off', `"${rawBinary}" %*`, 'exit /b %errorlevel%'].join('\r\n'),
      'utf8'
    );
    fs.writeFileSync(rawBinary, 'mock-binary', 'utf8');
    fs.writeFileSync(companionScript, '// mock companion', 'utf8');
    const corrupt = '{ "model": "Gemini 4 Hydrogen", "mcpServers": { "a": 1 }, ';
    fs.writeFileSync(settingsPath, corrupt, 'utf8');

    const res = installCliAdapter({
      proxyScript,
      rawBinary,
      companionPath: companionScript,
      settingsPath
    });
    assert.equal(res.ok, true);
    assert.equal(res.statusLineConfigured, false);
    assert.ok(res.statusLineError, '解析失败必须上报 statusLineError');
    assert.equal(
      fs.readFileSync(settingsPath, 'utf8'),
      corrupt,
      '损坏的用户配置必须原样保留，不得被覆盖'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Issue #144 回归（临时夹具）: macOS 原生 Mach-O agy 二进制字节级备份、POSIX wrapper 指向 agy.real 不自递归、自检失败自动回滚、无损还原', () => {
  const crypto = require('node:crypto');
  const {
    installCliAdapter,
    restoreCliAdapter,
    isLikelyBinaryFile
  } = require('../lib/meter-cli-adapter');
  const tmpDir = makeTempDir('acm-adapter-macos-bin-');
  const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
  try {
    const binDir = path.join(tmpDir, 'local-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const agyBin = path.join(binDir, 'agy');
    const companionScript = path.join(tmpDir, 'meter-cli-companion.js');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(companionScript, '// mock companion\n', 'utf8');

    const machOBuf = Buffer.concat([
      Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]),
      Buffer.from([0xff, 0xfe, 0x80, 0x00, 0xc3, 0x28, 0xa0, 0xa1, 0x00, 0x00]),
      Buffer.alloc(256, 0xab)
    ]);
    fs.writeFileSync(agyBin, machOBuf);
    const origSha = sha(machOBuf);
    assert.equal(isLikelyBinaryFile(agyBin), true, '应准确识别 Mach-O 二进制');

    const winReject = installCliAdapter({
      proxyScript: agyBin,
      rawBinary: agyBin,
      companionPath: companionScript,
      settingsPath,
      platform: 'win32'
    });
    assert.equal(winReject.ok, false);
    assert.equal(winReject.code, 'BINARY_PROXY_UNSUPPORTED');
    assert.equal(sha(fs.readFileSync(agyBin)), origSha);

    const failRes = installCliAdapter({
      proxyScript: agyBin,
      rawBinary: agyBin,
      companionPath: companionScript,
      settingsPath,
      platform: 'darwin',
      _selfCheck: () => ({ ok: false, error: 'mock --version failed' })
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, 'SELF_CHECK_FAILED');
    assert.equal(failRes.rolledBack, true);
    assert.equal(sha(fs.readFileSync(agyBin)), origSha, '自检失败必须字节级回滚原 Mach-O 二进制');
    assert.equal(fs.existsSync(`${agyBin}.real`), false, '回滚后应清理旁置 .real 副本');

    const okRes = installCliAdapter({
      proxyScript: agyBin,
      rawBinary: agyBin,
      companionPath: companionScript,
      settingsPath,
      platform: 'darwin',
      _selfCheck: ({ rawBinary }) => ({ ok: Boolean(rawBinary && rawBinary.endsWith('.real')) })
    });
    assert.equal(okRes.ok, true);
    const bakBuf = fs.readFileSync(`${agyBin}.bak`);
    const realBuf = fs.readFileSync(`${agyBin}.real`);
    assert.equal(bakBuf.length, machOBuf.length, 'agy.bak 字节长度必须与原二进制完全一致');
    assert.equal(sha(bakBuf), origSha, 'agy.bak 必须通过 copyFileSync 无损备份');
    assert.equal(sha(realBuf), origSha, 'agy.real 必须与原二进制字节一致');

    const wrapperTxt = fs.readFileSync(agyBin, 'utf8');
    assert.ok(wrapperTxt.startsWith('#!/bin/sh\n'), 'macOS 必须生成 POSIX #!/bin/sh wrapper');
    assert.equal(wrapperTxt.includes('@echo off'), false, 'macOS 绝不得写入 Windows .bat 内容');
    assert.ok(wrapperTxt.includes('--run'), 'wrapper 必须包含 --run');
    assert.ok(
      wrapperTxt.includes(`${path.resolve(agyBin)}.real`),
      'wrapper --run 必须指向 agy.real，禁止递归指向自身'
    );

    const restRes = restoreCliAdapter({ proxyScript: agyBin, settingsPath, platform: 'darwin' });
    assert.equal(restRes.ok, true);
    assert.equal(restRes.scriptRestored, true);
    assert.equal(sha(fs.readFileSync(agyBin)), origSha, '还原后 agy 必须与原 Mach-O 逐字节一致');
    assert.equal(fs.existsSync(`${agyBin}.real`), false, '还原后应移除 agy.real');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POSIX statusline launcher: generates executable acm-statusline.sh for spaced and metacharacter paths on darwin/linux', () => {
  const tmpDir = makeTempDir('acm-posix-statusline-');
  const toPosixExpected = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
  try {
    const spacedAppDir = path.join(tmpDir, "Antigravity Context's $Viewer.app");
    const spacelessStateDir = path.join(tmpDir, 'state-clean');
    const isolatedHomeDir = path.join(tmpDir, 'home-clean');
    const isolatedSettingsDir = path.join(tmpDir, 'settings-clean');
    const isolatedTmpDir = path.join(tmpDir, 'tmp-clean');
    fs.mkdirSync(spacedAppDir, { recursive: true });
    fs.mkdirSync(spacelessStateDir, { recursive: true });
    fs.mkdirSync(isolatedHomeDir, { recursive: true });
    fs.mkdirSync(isolatedSettingsDir, { recursive: true });
    fs.mkdirSync(isolatedTmpDir, { recursive: true });

    const mockCliPath = path.join(spacedAppDir, 'cli.js');
    fs.writeFileSync(
      mockCliPath,
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));\n',
      'utf8'
    );

    for (const platform of ['darwin', 'linux']) {
      assert.equal(
        buildCompatibleStatusLineCommand('/opt/my-tools/cli.js', { platform }),
        'node /opt/my-tools/cli.js statusline'
      );

      const cmd = buildCompatibleStatusLineCommand(mockCliPath, {
        platform,
        stateDir: spacelessStateDir,
        settingsPath: path.join(isolatedSettingsDir, 'settings.json'),
        homeDir: isolatedHomeDir,
        tmpDir: isolatedTmpDir
      });
      const expectedLauncher = path.join(spacelessStateDir, 'acm-statusline.sh');
      assert.equal(cmd, toPosixExpected(expectedLauncher));
      assert.equal(fs.existsSync(path.join(isolatedSettingsDir, 'acm-statusline.sh')), false);
      assert.equal(cmd.startsWith('node "'), false);
      assert.equal(cmd.includes(' '), false);
      assert.equal(cmd.includes('.cmd'), false);
      assert.equal(cmd.includes('cmd.exe'), false);

      const content = fs.readFileSync(expectedLauncher, 'utf8');
      assert.ok(content.startsWith('#!/bin/sh\n'));
      assert.ok(content.includes('# Antigravity Context Viewer - POSIX Statusline Launcher'));
      assert.equal(content.includes('@echo off'), false);
      assert.ok(content.includes('exec node '));
      assert.ok(content.includes(' statusline "$@"'));
      assert.equal(isOwnedStatusLineLauncherFile(expectedLauncher), true);

      if (process.platform !== 'win32') {
        const mode = fs.statSync(expectedLauncher).mode & 0o777;
        assert.equal(mode, 0o755, 'acm-statusline.sh must be executable (0o755)');

        const directOut = execFileSync(expectedLauncher, ['--probe'], { encoding: 'utf8' });
        assert.deepEqual(JSON.parse(directOut), { argv: ['statusline', '--probe'] });

        const shOut = execFileSync('/bin/sh', ['-c', `${cmd} --from-sh`], { encoding: 'utf8' });
        assert.deepEqual(JSON.parse(shOut), { argv: ['statusline', '--from-sh'] });
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POSIX statusline launcher: ordered spaceless directory fallback and sh -c fallback when all candidates have spaces', () => {
  const tmpDir = makeTempDir('acm-posix-fallback-');
  const toPosixExpected = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
  try {
    const spacedAppDir = path.join(tmpDir, 'My Apps', 'Antigravity Context Viewer.app');
    const spacedStateDir = path.join(
      tmpDir,
      'Library',
      'Application Support',
      'AntigravityContextMeter'
    );
    const cleanSettingsDir = path.join(tmpDir, 'gemini-cli');
    const spacedSettingsDir = path.join(tmpDir, 'gemini cli spaced');
    const cleanProxyDir = path.join(tmpDir, 'proxy-bin');
    const spacedProxyDir = path.join(tmpDir, 'proxy bin spaced');
    const cleanTmpRoot = path.join(tmpDir, 'tmp-clean');
    const spacedTmpRoot = path.join(tmpDir, 'tmp spaced');
    const isolatedHomeDir = path.join(tmpDir, 'home-clean');

    for (const d of [
      spacedAppDir,
      spacedStateDir,
      cleanSettingsDir,
      spacedSettingsDir,
      cleanProxyDir,
      spacedProxyDir,
      cleanTmpRoot,
      spacedTmpRoot,
      isolatedHomeDir
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const mockCliPath = path.join(spacedAppDir, 'cli.js');
    fs.writeFileSync(
      mockCliPath,
      'process.stdout.write("OK:" + process.argv.slice(2).join(","));\n',
      'utf8'
    );

    // 1. Spaced stateDir -> falls back to spaceless settings.json dir
    const fromSettingsDir = buildCompatibleStatusLineCommand(mockCliPath, {
      platform: 'darwin',
      stateDir: spacedStateDir,
      settingsPath: path.join(cleanSettingsDir, 'settings.json'),
      proxyScript: path.join(cleanProxyDir, 'agy'),
      homeDir: isolatedHomeDir,
      tmpDir: cleanTmpRoot
    });
    assert.equal(
      fromSettingsDir,
      toPosixExpected(path.join(cleanSettingsDir, 'acm-statusline.sh'))
    );
    assert.ok(fs.existsSync(fromSettingsDir));

    // 2. Spaced stateDir + spaced settings dir -> falls back to spaceless proxyScript dir
    const fromProxyDir = buildCompatibleStatusLineCommand(mockCliPath, {
      platform: 'darwin',
      stateDir: spacedStateDir,
      settingsPath: path.join(spacedSettingsDir, 'settings.json'),
      proxyScript: path.join(cleanProxyDir, 'agy'),
      homeDir: isolatedHomeDir,
      tmpDir: cleanTmpRoot
    });
    assert.equal(fromProxyDir, toPosixExpected(path.join(cleanProxyDir, 'acm-statusline.sh')));
    assert.ok(fs.existsSync(fromProxyDir));

    // 3. Spaced stateDir + spaced settings dir + spaced proxy dir -> falls back to user-scoped tmpDir
    const fromTmpDir = buildCompatibleStatusLineCommand(mockCliPath, {
      platform: 'linux',
      stateDir: spacedStateDir,
      settingsPath: path.join(spacedSettingsDir, 'settings.json'),
      proxyScript: path.join(spacedProxyDir, 'agy'),
      homeDir: isolatedHomeDir,
      tmpDir: cleanTmpRoot
    });
    assert.ok(fromTmpDir.startsWith(toPosixExpected(cleanTmpRoot)));
    assert.equal(path.basename(fromTmpDir), 'acm-statusline.sh');
    assert.equal(fromTmpDir.includes(' '), false);
    assert.ok(fs.existsSync(fromTmpDir));

    // 4. All candidate dirs contain spaces -> POSIX-quoted sh -c fallback, never cmd.exe/.cmd/@echo off
    const shFallback = buildCompatibleStatusLineCommand(mockCliPath, {
      platform: 'darwin',
      stateDir: spacedStateDir,
      settingsPath: path.join(spacedSettingsDir, 'settings.json'),
      proxyScript: path.join(spacedProxyDir, 'agy'),
      homeDir: isolatedHomeDir,
      tmpDir: spacedTmpRoot
    });
    assert.ok(shFallback.startsWith('sh -c '));
    assert.equal(shFallback.startsWith('node "'), false);
    assert.equal(shFallback.includes('acm-statusline.cmd'), false);
    assert.equal(shFallback.includes('@echo off'), false);
    assert.equal(shFallback.includes('cmd.exe'), false);

    if (process.platform !== 'win32') {
      const shOut = execFileSync('/bin/sh', ['-c', shFallback], { encoding: 'utf8' });
      assert.equal(shOut, 'OK:statusline');
    }

    // 5. Unsafe POSIX shell metacharacter (~ such as Windows 8.3 RUNNER~1) is rejected per candidate:
    // falls back to isolated clean settings dir when available, or sh -c when all candidates are unsafe
    const unsafeRoot = path.join(tmpDir, 'RUNNER~1');
    const unsafeStateDir = path.join(unsafeRoot, 'state-clean');
    const unsafeSettingsDir = path.join(unsafeRoot, 'gemini-cli');
    const unsafeProxyDir = path.join(unsafeRoot, 'proxy-bin');
    const unsafeTmpRoot = path.join(unsafeRoot, 'tmp-clean');
    const unsafeHomeDir = path.join(unsafeRoot, 'home-clean');
    const isolatedCleanSettingsDir = path.join(tmpDir, 'settings-fallback-clean');
    for (const d of [
      unsafeStateDir,
      unsafeSettingsDir,
      unsafeProxyDir,
      unsafeTmpRoot,
      unsafeHomeDir,
      isolatedCleanSettingsDir
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const fromCleanSettingsOnUnsafeState = buildCompatibleStatusLineCommand(mockCliPath, {
      platform: 'darwin',
      stateDir: unsafeStateDir,
      settingsPath: path.join(isolatedCleanSettingsDir, 'settings.json'),
      proxyScript: path.join(unsafeProxyDir, 'agy'),
      homeDir: unsafeHomeDir,
      tmpDir: unsafeTmpRoot
    });
    assert.equal(
      fromCleanSettingsOnUnsafeState,
      toPosixExpected(path.join(isolatedCleanSettingsDir, 'acm-statusline.sh'))
    );
    assert.equal(fs.existsSync(path.join(unsafeStateDir, 'acm-statusline.sh')), false);
    assert.ok(fs.existsSync(fromCleanSettingsOnUnsafeState));

    const shFallbackOnAllUnsafe = buildCompatibleStatusLineCommand(mockCliPath, {
      platform: 'linux',
      stateDir: unsafeStateDir,
      settingsPath: path.join(unsafeSettingsDir, 'settings.json'),
      proxyScript: path.join(unsafeProxyDir, 'agy'),
      homeDir: unsafeHomeDir,
      tmpDir: unsafeTmpRoot
    });
    assert.ok(shFallbackOnAllUnsafe.startsWith('sh -c '));
    assert.equal(fs.existsSync(path.join(unsafeStateDir, 'acm-statusline.sh')), false);
    assert.equal(fs.existsSync(path.join(unsafeSettingsDir, 'acm-statusline.sh')), false);
    assert.equal(fs.existsSync(path.join(unsafeProxyDir, 'acm-statusline.sh')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows statusline launcher: preserves win32 8.3 short-path, acm-statusline.cmd, and cmd.exe /c fallback behavior', () => {
  const tmpDir = makeTempDir('acm-win32-statusline-');
  const noShortPath = () => {
    throw new Error('no 8.3 short path');
  };
  try {
    const cleanStateDir = path.join(tmpDir, 'win-state');
    const spacedStateDir = path.join(tmpDir, 'win state spaced');
    const spacedProxyDir = path.join(tmpDir, 'win proxy spaced');
    const spacedAppDir = path.join(tmpDir, 'Program Files', 'Antigravity Context Viewer');
    fs.mkdirSync(cleanStateDir, { recursive: true });
    fs.mkdirSync(spacedStateDir, { recursive: true });
    fs.mkdirSync(spacedProxyDir, { recursive: true });
    fs.mkdirSync(spacedAppDir, { recursive: true });

    const spacedCli = path.join(spacedAppDir, 'cli.js');
    fs.writeFileSync(spacedCli, '// mock cli\n', 'utf8');

    const noSpaces = buildCompatibleStatusLineCommand('C:\\Tools\\acv\\cli.js', {
      platform: 'win32'
    });
    assert.equal(noSpaces, 'node C:/Tools/acv/cli.js statusline');

    // When an 8.3 short filename is available, prefer direct node <shortPath> statusline without creating a launcher
    const shortAliasCli = path.join(cleanStateDir, 'CLI~1.JS');
    fs.writeFileSync(shortAliasCli, '// short alias mock cli\n', 'utf8');
    const withShortPath = buildCompatibleStatusLineCommand(spacedCli, {
      platform: 'win32',
      stateDir: cleanStateDir,
      _execFileSync: () => `${shortAliasCli}\r\n`
    });
    assert.equal(withShortPath, `node ${shortAliasCli.replace(/\\/g, '/')} statusline`);
    assert.equal(fs.existsSync(path.join(cleanStateDir, 'acm-statusline.cmd')), false);

    // When no 8.3 short filename is available, write acm-statusline.cmd in cleanStateDir
    const cmdLauncher = buildCompatibleStatusLineCommand(spacedCli, {
      platform: 'win32',
      stateDir: cleanStateDir,
      _execFileSync: noShortPath
    });
    const expectedCmdPath = path.join(cleanStateDir, 'acm-statusline.cmd');
    assert.equal(cmdLauncher, expectedCmdPath.replace(/\\/g, '/'));
    assert.ok(fs.existsSync(expectedCmdPath));
    const cmdContent = fs.readFileSync(expectedCmdPath, 'utf8');
    assert.ok(cmdContent.startsWith('@echo off\r\n'));
    assert.ok(cmdContent.includes(':: Antigravity Context Viewer - Windows Statusline Launcher'));
    assert.ok(cmdContent.includes('statusline %*'));
    assert.equal(isOwnedStatusLineLauncherFile(expectedCmdPath), true);

    const cmdFallback = buildCompatibleStatusLineCommand(spacedCli, {
      platform: 'win32',
      stateDir: spacedStateDir,
      proxyScript: path.join(spacedProxyDir, 'agy.cmd'),
      _execFileSync: noShortPath
    });
    assert.ok(cmdFallback.startsWith('cmd.exe /c node "'));
    assert.ok(cmdFallback.endsWith('" statusline'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Managed statusline detector, POSIX reinstall backup preservation, and scoped restore launcher cleanup', () => {
  assert.equal(isManagedStatusLineCommand('node /opt/app/cli.js statusline'), true);
  assert.equal(isManagedStatusLineCommand('/Users/alice/AntigravityContextMeter/bar'), true);
  assert.equal(
    isManagedStatusLineCommand('/Users/alice/.gemini/antigravity-cli/acm-statusline.sh'),
    true
  );
  assert.equal(isManagedStatusLineCommand('C:/Users/alice/acm-statusline.cmd'), true);
  assert.equal(isManagedStatusLineCommand({ command: '/tmp/acm-statusline.sh' }), true);
  assert.equal(isManagedStatusLineCommand({ command: 'my-custom-statusline --theme=dark' }), false);
  assert.equal(isManagedStatusLineCommand(''), false);

  const tmpDir = makeTempDir('acm-posix-reinstall-restore-');
  const toPosixExpected = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
  try {
    const spacedAppDir = path.join(tmpDir, 'Antigravity Context Viewer.app');
    const spacedStateDir = path.join(
      tmpDir,
      'Library',
      'Application Support',
      'AntigravityContextMeter'
    );
    const settingsDir = path.join(tmpDir, 'gemini-cli');
    const proxyDir = path.join(tmpDir, 'proxy-bin');
    const isolatedHomeDir = path.join(tmpDir, 'home-clean');
    const isolatedTmpDir = path.join(tmpDir, 'tmp-clean');
    fs.mkdirSync(spacedAppDir, { recursive: true });
    fs.mkdirSync(spacedStateDir, { recursive: true });
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.mkdirSync(proxyDir, { recursive: true });
    fs.mkdirSync(isolatedHomeDir, { recursive: true });
    fs.mkdirSync(isolatedTmpDir, { recursive: true });

    const mockCliPath = path.join(spacedAppDir, 'cli.js');
    const companionScript = path.join(tmpDir, 'meter-cli-companion.js');
    const proxyScript = path.join(proxyDir, 'agy');
    const settingsPath = path.join(settingsDir, 'settings.json');
    const originalStatusLineFile = path.join(settingsDir, '.original_statusline.json');
    const managedLauncherMetaFile = path.join(settingsDir, '.managed_statusline_launcher.json');
    const userOriginalStatusLine = {
      command: 'my-custom-posix-statusline',
      stack_with_default: false
    };

    fs.writeFileSync(mockCliPath, 'process.stdout.write("statusline-ok");\n', 'utf8');
    fs.writeFileSync(companionScript, '// mock companion\n', 'utf8');
    fs.writeFileSync(proxyScript, '#!/bin/sh\nexec /usr/local/bin/agy "$@"\n', 'utf8');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ statusLine: userOriginalStatusLine }, null, 2),
      'utf8'
    );

    // Plant unrelated same-named files in another candidate dir and in settingsDir that must survive restore
    const unrelatedProxyLauncher = path.join(proxyDir, 'acm-statusline.sh');
    const unrelatedProxyContent = '#!/bin/sh\necho unrelated-proxy-launcher\n';
    fs.writeFileSync(unrelatedProxyLauncher, unrelatedProxyContent, 'utf8');

    const unrelatedSettingsCmd = path.join(settingsDir, 'acm-statusline.cmd');
    const unrelatedCmdContent = '@echo off\r\necho unrelated-cmd-launcher\r\n';
    fs.writeFileSync(unrelatedSettingsCmd, unrelatedCmdContent, 'utf8');

    assert.equal(isOwnedStatusLineLauncherFile(unrelatedProxyLauncher), false);
    assert.equal(isOwnedStatusLineLauncherFile(unrelatedSettingsCmd), false);

    const installOpts = {
      platform: 'darwin',
      proxyScript,
      companionPath: companionScript,
      settingsPath,
      stateDir: spacedStateDir,
      homeDir: isolatedHomeDir,
      tmpDir: isolatedTmpDir,
      cliJsPath: mockCliPath
    };

    const firstInstall = installCliAdapter(installOpts);
    assert.equal(firstInstall.ok, true);
    assert.equal(firstInstall.statusLineConfigured, true);

    const expectedLauncher = path.join(settingsDir, 'acm-statusline.sh');
    const expectedLauncherPosix = toPosixExpected(expectedLauncher);
    const afterFirst = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(afterFirst.statusLine.command, expectedLauncherPosix);
    assert.ok(fs.existsSync(expectedLauncher));
    assert.equal(isOwnedStatusLineLauncherFile(expectedLauncher), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(managedLauncherMetaFile, 'utf8')), {
      path: expectedLauncherPosix,
      platform: 'darwin'
    });
    assert.deepEqual(
      JSON.parse(fs.readFileSync(originalStatusLineFile, 'utf8')),
      userOriginalStatusLine
    );

    // Reinstall must keep original user statusline untouched
    const secondInstall = installCliAdapter(installOpts);
    assert.equal(secondInstall.ok, true);
    assert.equal(secondInstall.statusLineConfigured, true);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(originalStatusLineFile, 'utf8')),
      userOriginalStatusLine
    );

    // Also verify reinstall with no original backup file never backs up managed launcher
    fs.unlinkSync(originalStatusLineFile);
    const thirdInstall = installCliAdapter(installOpts);
    assert.equal(thirdInstall.ok, true);
    assert.equal(
      fs.existsSync(originalStatusLineFile),
      false,
      'Reinstall must not back up managed acm-statusline.sh as a user custom command'
    );

    // Put back user backup and verify failed settings restore leaves managed launcher & tracking intact
    fs.writeFileSync(
      originalStatusLineFile,
      JSON.stringify(userOriginalStatusLine, null, 2),
      'utf8'
    );

    const failedRestoreRes = restoreCliAdapter({
      platform: 'darwin',
      proxyScript,
      settingsPath,
      stateDir: spacedStateDir,
      homeDir: isolatedHomeDir,
      _onBeforeSettingsWriteCheck: () => {
        throw new Error('simulated settings write failure');
      }
    });
    assert.equal(failedRestoreRes.ok, true);
    assert.equal(failedRestoreRes.statusLineRestored, false);
    assert.equal(
      JSON.parse(fs.readFileSync(settingsPath, 'utf8')).statusLine.command,
      expectedLauncherPosix,
      'settings.json must still point at the managed launcher when restore write fails'
    );
    assert.equal(
      fs.existsSync(expectedLauncher),
      true,
      'Managed launcher script must remain intact when settings.json restore fails'
    );
    assert.equal(
      fs.existsSync(managedLauncherMetaFile),
      true,
      '.managed_statusline_launcher.json must remain intact when settings.json restore fails'
    );
    assert.equal(
      fs.existsSync(originalStatusLineFile),
      true,
      '.original_statusline.json must remain intact when settings.json restore fails'
    );

    // Retry restore without write failure: settings restore succeeds and cleans up only the owned launcher
    const restoreRes = restoreCliAdapter({
      platform: 'darwin',
      proxyScript,
      settingsPath,
      stateDir: spacedStateDir,
      homeDir: isolatedHomeDir
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.statusLineRestored, true);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(settingsPath, 'utf8')).statusLine,
      userOriginalStatusLine
    );
    assert.equal(
      fs.existsSync(expectedLauncher),
      false,
      'restoreCliAdapter must remove tracked adapter-owned acm-statusline.sh'
    );
    assert.equal(
      fs.existsSync(managedLauncherMetaFile),
      false,
      'restoreCliAdapter must remove .managed_statusline_launcher.json'
    );
    assert.equal(
      fs.existsSync(unrelatedProxyLauncher),
      true,
      'Unrelated same-named acm-statusline.sh in another candidate directory must survive restore'
    );
    assert.equal(fs.readFileSync(unrelatedProxyLauncher, 'utf8'), unrelatedProxyContent);
    assert.equal(
      fs.existsSync(unrelatedSettingsCmd),
      true,
      'Unrelated same-named acm-statusline.cmd must survive restore'
    );
    assert.equal(fs.readFileSync(unrelatedSettingsCmd, 'utf8'), unrelatedCmdContent);

    // Verify ownership check protects even the tracked path if replaced by an unrelated user script
    const fourthInstall = installCliAdapter(installOpts);
    assert.equal(fourthInstall.ok, true);
    const customUserLauncher = '#!/bin/sh\necho user-replaced-launcher\n';
    fs.writeFileSync(expectedLauncher, customUserLauncher, 'utf8');
    const secondRestore = restoreCliAdapter({
      platform: 'darwin',
      proxyScript,
      settingsPath,
      stateDir: spacedStateDir,
      homeDir: isolatedHomeDir
    });
    assert.equal(secondRestore.ok, true);
    assert.equal(
      fs.existsSync(expectedLauncher),
      true,
      'restoreCliAdapter must not unlink a launcher file that fails ownership verification'
    );
    assert.equal(fs.readFileSync(expectedLauncher, 'utf8'), customUserLauncher);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
