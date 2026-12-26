'use strict';

process.env.AG_METER_TEST_MODE = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const installer = require('../lib/native-plugin-installer');
const collector = require('../lib/meter-collector');

const TARGET_ZERO_COMMENT_FILES = [
  'lib/native-plugin-installer.js',
  'lib/meter-star-badge.js',
  'tests/meter-w55-native-plugin-transaction.test.js',
  'tests/meter-w55-star-request-deadline.test.js'
];

const SAMPLE_LOCAL_JSON_CONTENT = '{"theme":"dark"}';
const SAMPLE_LOCAL_JSON_SHA256 = '0f4f87db4567232a7f1756aa1534ec1314777b39c3bf5209f87cf9739321cddc';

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

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function resolveRepoFileForFixture(rel) {
  const candidates = [
    path.join(ROOT, rel),
    path.join(ROOT, 'lib', rel),
    path.join(ROOT, 'docs', 'readme', rel),
    path.join(ROOT, 'scripts', 'installers', rel)
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return candidates[0];
}

function buildFlattenedSourceFixture(destDir, options = {}) {
  const excludeSet = new Set(options.exclude || []);
  const emptySet = new Set(options.empty || []);
  const includeOptional = options.includeOptional !== false;
  const list = includeOptional
    ? installer.NATIVE_PLUGIN_FILES
    : installer.REQUIRED_NATIVE_PLUGIN_FILES;

  fs.mkdirSync(destDir, { recursive: true });
  for (const rel of list) {
    if (excludeSet.has(rel)) continue;
    const src = resolveRepoFileForFixture(rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (emptySet.has(rel)) {
      fs.writeFileSync(dst, Buffer.alloc(0));
    } else if (options.versionOverride && (rel === 'plugin.json' || rel === 'package.json')) {
      const parsed = JSON.parse(fs.readFileSync(src, 'utf8'));
      parsed.version = options.versionOverride;
      fs.writeFileSync(dst, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
    } else if (options.versionOverride && rel === 'meter-renderer.js') {
      const raw = fs.readFileSync(src, 'utf8');
      const patched = raw
        .replace(/const\s+METER_VERSION\s*=\s*['"][^'"]+['"]/, `const METER_VERSION = '${options.versionOverride}'`)
        .replace(/const\s+METER_DISPLAY_VERSION\s*=\s*['"][^'"]+['"]/, `const METER_DISPLAY_VERSION = '${options.versionOverride}'`);
      fs.writeFileSync(dst, patched, 'utf8');
    } else {
      fs.copyFileSync(src, dst);
    }
  }
  return destDir;
}

function createLegacyFixtureTree(homeDir, configEnabled = false) {
  const pluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
  const legacyDir = path.join(pluginsDir, 'context-meter');
  const newDir = path.join(pluginsDir, 'context-viewer');
  const configPath = path.join(homeDir, '.gemini', 'config', 'config.json');
  const settingsPath = path.join(homeDir, '.gemini', 'settings.json');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(path.dirname(configPath), { recursive: true });

  const files = {
    '.managed-by-context-meter': Buffer.from('managed-legacy\n', 'utf8'),
    'a-local.json': Buffer.from(SAMPLE_LOCAL_JSON_CONTENT, 'utf8'),
    'plugin.json': Buffer.from(JSON.stringify({ name: 'context-meter', version: '1.1.88' }, null, 2) + '\n', 'utf8'),
    'zz-busy.dat': Buffer.from('busy-lock-payload-0123456789\n', 'utf8')
  };
  const hashes = {};
  for (const [name, buf] of Object.entries(files)) {
    const full = path.join(legacyDir, name);
    fs.writeFileSync(full, buf);
    hashes[name] = sha256Buffer(buf);
  }
  assert.equal(hashes['a-local.json'], SAMPLE_LOCAL_JSON_SHA256);

  const originalConfigRaw = JSON.stringify({
    plugins: {
      'context-meter': { enabled: configEnabled },
      'other-plugin': { enabled: true }
    }
  }, null, 2) + '\n';
  fs.writeFileSync(configPath, originalConfigRaw, 'utf8');

  const originalSettingsRaw = JSON.stringify({
    statusLine: { command: `node "${path.join(legacyDir, 'cli.js')}" statusline` }
  }, null, 2) + '\n';
  fs.writeFileSync(settingsPath, originalSettingsRaw, 'utf8');

  return {
    pluginsDir,
    legacyDir,
    newDir,
    configPath,
    settingsPath,
    hashes,
    originalConfigRaw,
    originalSettingsRaw
  };
}

function assertTreeMatchesHashes(dirPath, expectedHashes) {
  assert.equal(fs.existsSync(dirPath), true, `目录应存在: ${dirPath}`);
  const actualNames = fs.readdirSync(dirPath).sort();
  const expectedNames = Object.keys(expectedHashes).sort();
  assert.deepEqual(actualNames, expectedNames, `目录清单不一致: ${dirPath}`);
  for (const [name, expectedSha] of Object.entries(expectedHashes)) {
    const full = path.join(dirPath, name);
    assert.equal(sha256File(full), expectedSha, `文件哈希不一致: ${name}`);
  }
}

async function acquireWindowsReadShareLock(filePath) {
  const escaped = filePath.replace(/'/g, "''");
  const script = [
    `$fs = [System.IO.File]::Open('${escaped}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
    "[Console]::Out.WriteLine('W55_LOCK_READY')",
    '[Console]::Out.Flush()',
    'Start-Sleep -Seconds 30',
    '$fs.Dispose()'
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('windows_lock_ready_timeout')), 8000);
    let errText = '';
    child.stderr.on('data', (chunk) => { errText += String(chunk); });
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('W55_LOCK_READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`lock_holder_exited_early:${code}:${errText}`));
    });
  });
  return async () => {
    try { child.kill(); } catch { }
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('close', () => resolve());
      setTimeout(() => resolve(), 2000);
    });
  };
}

function makeSimulatedCrossVolumeFsOps(legacyDir, backupRoot, hooks = {}) {
  const resolvedLegacy = path.resolve(legacyDir);
  const resolvedBackupRoot = path.resolve(backupRoot);
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const isInside = (target, base) => {
    const t = norm(target);
    const b = norm(base);
    return t === b || t.startsWith(b + path.sep);
  };
  const log = {
    exdevCount: 0,
    renameCalls: [],
    cpCalls: [],
    rmCalls: []
  };

  const fsOps = {
    renameSync(src, dst) {
      log.renameCalls.push({ src: path.resolve(src), dst: path.resolve(dst) });
      if (norm(src) === norm(resolvedLegacy) && isInside(dst, resolvedBackupRoot)) {
        log.exdevCount += 1;
        const err = new Error(`EXDEV: cross-device link not permitted, rename '${src}' -> '${dst}'`);
        err.code = 'EXDEV';
        throw err;
      }
      if (typeof hooks.onRenameSync === 'function') {
        return hooks.onRenameSync(src, dst, fs.renameSync);
      }
      return fs.renameSync(src, dst);
    },
    cpSync(src, dst, opts) {
      log.cpCalls.push({ src: path.resolve(src), dst: path.resolve(dst) });
      if (typeof hooks.onCpSync === 'function') {
        return hooks.onCpSync(src, dst, opts, fs.cpSync);
      }
      return fs.cpSync(src, dst, opts);
    },
    rmSync(target, opts) {
      log.rmCalls.push(path.resolve(target));
      if (typeof hooks.onRmSync === 'function') {
        return hooks.onRmSync(target, opts, fs.rmSync);
      }
      return fs.rmSync(target, opts);
    },
    mkdirSync: fs.mkdirSync,
    rmdirSync: fs.rmdirSync,
    existsSync: fs.existsSync,
    copyFileSync: fs.copyFileSync,
    writeFileSync: fs.writeFileSync,
    unlinkSync: fs.unlinkSync,
    openSync: fs.openSync,
    fsyncSync: fs.fsyncSync,
    closeSync: fs.closeSync
  };

  return { fsOps, log };
}

test('W55-T0: 4 个修改与新建 JS 文件词法级普通注释计数严格等于 0', () => {
  for (const rel of TARGET_ZERO_COMMENT_FILES) {
    const full = path.join(ROOT, rel);
    assert.equal(fs.existsSync(full), true, `目标文件必须存在: ${rel}`);
    const res = countLexicalJsComments(fs.readFileSync(full, 'utf8'));
    assert.equal(
      res.count,
      0,
      `${rel} 发现 ${res.count} 处普通注释: ${JSON.stringify(res.hits.slice(0, 5))}`
    );
  }
});

test('W55-T1: 同卷成功、同卷锁定、跨卷成功、跨卷遇锁 10 轮零丢文件且保留停用状态', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-w55-tx-basic-'));
  const flatSource = buildFlattenedSourceFixture(path.join(tmpRoot, 'source-82'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  for (let round = 0; round < 10; round += 1) {
    const roundDir = path.join(tmpRoot, `same-vol-ok-${round}`);
    const homeDir = path.join(roundDir, 'home');
    const stateDir = path.join(roundDir, 'state');
    const fx = createLegacyFixtureTree(homeDir, false);

    const res = await installer.installNativePlugin({
      sourceDir: flatSource,
      homeDir,
      stateDir,
      configPath: fx.configPath,
      configureLauncher: false,
      disableLegacyAutostart: false,
      allowNonIsolatedInTest: true
    });
    assert.equal(res.ok, true);
    assert.equal(res.legacyMigration.migrated, true);
    assert.equal(res.legacyMigration.mode, 'same_volume');
    assert.equal(res.legacyMigration.preservedEnabled, false);
    assert.deepEqual(fs.readdirSync(fx.pluginsDir), ['context-viewer']);
    assertTreeMatchesHashes(res.legacyMigration.backupDir, fx.hashes);
    const cfg = JSON.parse(fs.readFileSync(fx.configPath, 'utf8'));
    assert.equal(cfg.plugins['context-meter'], undefined);
    assert.equal(cfg.plugins['context-viewer'].enabled, false);
  }

  for (let round = 0; round < 10; round += 1) {
    const roundDir = path.join(tmpRoot, `same-vol-lock-${round}`);
    const homeDir = path.join(roundDir, 'home');
    const stateDir = path.join(roundDir, 'state');
    const fx = createLegacyFixtureTree(homeDir, false);

    let caught = null;
    try {
      await installer.installNativePlugin({
        sourceDir: flatSource,
        homeDir,
        stateDir,
        configPath: fx.configPath,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true,
        _fsOps: {
          renameSync(src, dst) {
            if (path.resolve(src) === path.resolve(fx.legacyDir)) {
              const e = new Error('EPERM: locked same-volume dir');
              e.code = 'EPERM';
              throw e;
            }
            return fs.renameSync(src, dst);
          }
        }
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.code, 'EPERM');
    assert.equal(caught.rollbackComplete, true);
    assertTreeMatchesHashes(fx.legacyDir, fx.hashes);
    assert.equal(fs.existsSync(fx.newDir), false);
    assert.equal(fs.readFileSync(fx.configPath, 'utf8'), fx.originalConfigRaw);
  }

  for (let round = 0; round < 10; round += 1) {
    const roundDir = path.join(tmpRoot, `cross-vol-ok-${round}`);
    const homeDir = path.join(roundDir, 'home');
    const stateDir = path.join(roundDir, 'state');
    const fx = createLegacyFixtureTree(homeDir, false);
    const { fsOps, log } = makeSimulatedCrossVolumeFsOps(fx.legacyDir, stateDir);

    const res = await installer.installNativePlugin({
      sourceDir: flatSource,
      homeDir,
      stateDir,
      configPath: fx.configPath,
      configureLauncher: false,
      disableLegacyAutostart: false,
      allowNonIsolatedInTest: true,
      _fsOps: fsOps
    });
    assert.equal(res.ok, true);
    assert.equal(log.exdevCount, 1);
    assert.equal(res.legacyMigration.migrated, true);
    assert.equal(res.legacyMigration.mode, 'cross_volume');
    assert.equal(res.legacyMigration.verifiedBackup, true);
    assert.equal(res.legacyMigration.cleanupComplete, true);
    assert.equal(res.legacyMigration.preservedEnabled, false);
    assert.deepEqual(fs.readdirSync(fx.pluginsDir), ['context-viewer']);
    assertTreeMatchesHashes(res.legacyMigration.backupDir, fx.hashes);
    const stagingParent = path.join(path.dirname(fx.pluginsDir), '.ag-plugin-migration-staging');
    assert.equal(fs.existsSync(stagingParent), false);
    const cfg = JSON.parse(fs.readFileSync(fx.configPath, 'utf8'));
    assert.equal(cfg.plugins['context-meter'], undefined);
    assert.equal(cfg.plugins['context-viewer'].enabled, false);
  }

  const tmpDriveRoot = path.parse(path.resolve(tmpRoot)).root.toUpperCase();
  const altVolumeCandidates = process.platform === 'win32'
    ? [
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : '',
        process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local', 'Temp') : '',
        fs.existsSync('D:\\ACV-TestTemp') ? 'D:\\ACV-TestTemp' : '',
        fs.existsSync('D:\\') ? 'D:\\' : ''
      ].filter(Boolean)
    : [];
  let realDriveDRoot = null;
  for (const cand of altVolumeCandidates) {
    try {
      const candRoot = path.parse(path.resolve(cand)).root.toUpperCase();
      if (!candRoot || candRoot === tmpDriveRoot || !fs.existsSync(cand)) continue;
      realDriveDRoot = fs.mkdtempSync(path.join(cand, 'acv-w55-xvol-state-'));
      t.after(() => fs.rmSync(realDriveDRoot, { recursive: true, force: true }));
      break;
    } catch {
      realDriveDRoot = null;
    }
  }

  for (let round = 0; round < 10; round += 1) {
    const roundDir = path.join(tmpRoot, `cross-vol-lock-${round}`);
    const homeDir = path.join(roundDir, 'home');
    const stateDir = realDriveDRoot ? path.join(realDriveDRoot, `state-${round}`) : path.join(roundDir, 'state');
    const fx = createLegacyFixtureTree(homeDir, false);

    let releaseLock = null;
    let customFsOps = null;
    let exdevSeen = 0;
    if (process.platform === 'win32') {
      releaseLock = await acquireWindowsReadShareLock(path.join(fx.legacyDir, 'zz-busy.dat'));
      if (realDriveDRoot) {
        customFsOps = {
          renameSync(src, dst) {
            try {
              return fs.renameSync(src, dst);
            } catch (err) {
              if (err && err.code === 'EXDEV') exdevSeen += 1;
              throw err;
            }
          }
        };
      } else {
        const sim = makeSimulatedCrossVolumeFsOps(fx.legacyDir, stateDir);
        customFsOps = sim.fsOps;
      }
    } else {
      const sim = makeSimulatedCrossVolumeFsOps(fx.legacyDir, stateDir, {
        onRenameSync(src, dst, origRename) {
          if (path.resolve(src) === path.resolve(fx.legacyDir)) {
            const e = new Error('EPERM: file locked inside legacy directory');
            e.code = 'EPERM';
            throw e;
          }
          return origRename(src, dst);
        }
      });
      customFsOps = sim.fsOps;
    }

    let caught = null;
    try {
      await installer.installNativePlugin({
        sourceDir: flatSource,
        homeDir,
        stateDir,
        configPath: fx.configPath,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true,
        _fsOps: customFsOps
      });
    } catch (err) {
      caught = err;
    } finally {
      if (releaseLock) await releaseLock();
    }

    assert.ok(caught, `第 ${round + 1} 轮跨卷遇锁必须报错中止`);
    assert.ok(['EPERM', 'EBUSY', 'EACCES'].includes(caught.code), `实际错误码=${caught.code}`);
    assert.equal(caught.rollbackComplete, true);
    if (realDriveDRoot) {
      assert.equal(exdevSeen, 1, 'C 盘到 D 盘真实跨卷应首先观察到 EXDEV');
    }
    assertTreeMatchesHashes(fx.legacyDir, fx.hashes);
    assert.equal(fs.existsSync(fx.newDir), false);
    assert.equal(fs.readFileSync(fx.configPath, 'utf8'), fx.originalConfigRaw);
    assert.equal(fs.readFileSync(fx.settingsPath, 'utf8'), fx.originalSettingsRaw);
    const backupParent = path.join(stateDir, 'plugin-migration-backups');
    if (fs.existsSync(backupParent)) {
      assert.deepEqual(fs.readdirSync(backupParent), []);
    }
  }
});

test('W55-T2: 跨卷复制中断、校验失败、部分清理失败、配置改写失败、恢复再次遇锁与同期目录冲突各 10 轮', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-w55-tx-faults-'));
  const flatSource = buildFlattenedSourceFixture(path.join(tmpRoot, 'source-82'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  for (let round = 0; round < 10; round += 1) {
    const roundDir = path.join(tmpRoot, `fault-copy-${round}`);
    const homeDir = path.join(roundDir, 'home');
    const stateDir = path.join(roundDir, 'state');
    const fx = createLegacyFixtureTree(homeDir, false);
    let stagingRmCalls = 0;
    const { fsOps } = makeSimulatedCrossVolumeFsOps(fx.legacyDir, stateDir, {
      onCpSync(_src, dst) {
        fs.mkdirSync(dst, { recursive: true });
        fs.writeFileSync(path.join(dst, 'a-local.json'), SAMPLE_LOCAL_JSON_CONTENT, 'utf8');
        const e = new Error('EIO: simulated cross-volume copy interrupted');
        e.code = 'EIO';
        throw e;
      },
      onRmSync(target, opts, origRm) {
        if (String(target).includes('.ag-plugin-migration-staging')) stagingRmCalls += 1;
        return origRm(target, opts);
      }
    });

    let caught = null;
    try {
      await installer.installNativePlugin({
        sourceDir: flatSource,
        homeDir,
        stateDir,
        configPath: fx.configPath,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true,
        _fsOps: fsOps
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught);
    assert.equal(caught.code, 'EIO');
    assert.equal(caught.rollbackComplete, true);
    assert.equal(stagingRmCalls, 0);
    assertTreeMatchesHashes(fx.legacyDir, fx.hashes);
    assert.equal(fs.existsSync(fx.newDir), false);
    assert.equal(fs.readFileSync(fx.configPath, 'utf8'), fx.originalConfigRaw);
    const backupParent = path.join(stateDir, 'plugin-migration-backups');
    assert.deepEqual(fs.existsSync(backupParent) ? fs.readdirSync(backupParent) : [], []);
  }

  for (let round = 0; round < 10; round += 1) {
    const roundDir = path.join(tmpRoot, `fault-verify-${round}`);
    const homeDir = path.join(roundDir, 'home');
    const stateDir = path.join(roundDir, 'state');
    const fx = createLegacyFixtureTree(homeDir, false);
    let stagingRmCalls = 0;
    const { fsOps } = makeSimulatedCrossVolumeFsOps(fx.legacyDir, stateDir, {
      onCpSync(src, dst, opts, origCp) {
        origCp(src, dst, opts);
        if (round % 2 === 0) {
          fs.writeFileSync(path.join(dst, 'a-local.json'), '{"theme":"corrupted"}', 'utf8');
        } else {
          fs.unlinkSync(path.join(dst, 'zz-busy.dat'));
        }
      },
      onRmSync(target, opts, origRm) {
        if (String(target).includes('.ag-plugin-migration-staging')) stagingRmCalls += 1;
        return origRm(target, opts);
      }
    });

    let caught = null;
    try {
      await installer.installNativePlugin({
        sourceDir: flatSource,
        homeDir,
        stateDir,
        configPath: fx.configPath,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true,
        _fsOps: fsOps
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught);
    assert.equal(caught.code, installer.MIGRATION_BACKUP_VERIFY_FAILED);
    assert.equal(caught.rollbackComplete, true);
    assert.equal(stagingRmCalls, 0);
    assertTreeMatchesHashes(fx.legacyDir, fx.hashes);
    assert.equal(fs.existsSync(fx.newDir), false);
    assert.equal(fs.readFileSync(fx.configPath, 'utf8'), fx.originalConfigRaw);
    const backupParent = path.join(stateDir, 'plugin-migration-backups');
    assert.deepEqual(fs.existsSync(backupParent) ? fs.readdirSync(backupParent) : [], []);
  }

  for (let round = 0; round < 10; round += 1) {
    const roundDir = path.join(tmpRoot, `fault-partial-cleanup-${round}`);
    const homeDir = path.join(roundDir, 'home');
    const stateDir = path.join(roundDir, 'state');
    const fx = createLegacyFixtureTree(homeDir, false);
    const { fsOps } = makeSimulatedCrossVolumeFsOps(fx.legacyDir, stateDir, {
      onRmSync(target, opts, origRm) {
        if (String(target).includes('.ag-plugin-migration-staging')) {
          const stagedLegacy = path.join(target, 'context-meter');
          if (fs.existsSync(path.join(stagedLegacy, 'a-local.json'))) {
            fs.unlinkSync(path.join(stagedLegacy, 'a-local.json'));
          }
          const e = new Error('EPERM: partial staging cleanup blocked by lock');
          e.code = 'EPERM';
          throw e;
        }
        return origRm(target, opts);
      }
    });

    const res = await installer.installNativePlugin({
      sourceDir: flatSource,
      homeDir,
      stateDir,
      configPath: fx.configPath,
      configureLauncher: false,
      disableLegacyAutostart: false,
      allowNonIsolatedInTest: true,
      _fsOps: fsOps
    });

    assert.equal(res.ok, true);
    assert.equal(res.cleanupComplete, false);
    assert.equal(res.cleanupErrorCode, 'EPERM');
    assert.ok(res.recoveryPath);
    assert.equal(res.legacyMigration.cleanupComplete, false);
    assert.equal(res.legacyMigration.cleanupErrorCode, 'EPERM');
    assert.equal(res.legacyMigration.recoveryPath, res.legacyMigration.backupDir);
    assert.ok(res.legacyMigration.retainedStagingPath);
    assert.deepEqual(fs.readdirSync(fx.pluginsDir), ['context-viewer']);
    assertTreeMatchesHashes(res.recoveryPath, fx.hashes);
    const cfg = JSON.parse(fs.readFileSync(fx.configPath, 'utf8'));
    assert.equal(cfg.plugins['context-viewer'].enabled, false);
    assert.equal(cfg.plugins['context-meter'], undefined);
  }

  for (let round = 0; round < 10; round += 1) {
    const roundDir = path.join(tmpRoot, `fault-config-${round}`);
    const homeDir = path.join(roundDir, 'home');
    const stateDir = path.join(roundDir, 'state');
    const fx = createLegacyFixtureTree(homeDir, false);
    const { fsOps } = makeSimulatedCrossVolumeFsOps(fx.legacyDir, stateDir, {
      onRenameSync(src, dst, origRename) {
        if (path.resolve(dst) === path.resolve(fx.configPath)) {
          const e = new Error('EIO: config rewrite blocked');
          e.code = 'EIO';
          throw e;
        }
        return origRename(src, dst);
      }
    });

    let caught = null;
    try {
      await installer.installNativePlugin({
        sourceDir: flatSource,
        homeDir,
        stateDir,
        configPath: fx.configPath,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true,
        _fsOps: fsOps
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught);
    assert.equal(caught.code, 'EIO');
    assert.equal(caught.rollbackComplete, true);
    assertTreeMatchesHashes(fx.legacyDir, fx.hashes);
    assert.equal(fs.existsSync(fx.newDir), false);
    assert.equal(fs.readFileSync(fx.configPath, 'utf8'), fx.originalConfigRaw);
    assert.equal(fs.readFileSync(fx.settingsPath, 'utf8'), fx.originalSettingsRaw);
    if (caught.backupPath) {
      assertTreeMatchesHashes(caught.backupPath, fx.hashes);
    }
  }

  for (let round = 0; round < 10; round += 1) {
    const roundDir = path.join(tmpRoot, `fault-restore-fail-${round}`);
    const homeDir = path.join(roundDir, 'home');
    const stateDir = path.join(roundDir, 'state');
    const fx = createLegacyFixtureTree(homeDir, false);
    const simulateTargetConflict = round >= 5;
    let concurrentSentinel = null;

    const { fsOps } = makeSimulatedCrossVolumeFsOps(fx.legacyDir, stateDir, {
      onRenameSync(src, dst, origRename) {
        if (path.resolve(dst) === path.resolve(fx.settingsPath)) {
          if (simulateTargetConflict) {
            fs.mkdirSync(fx.legacyDir, { recursive: true });
            concurrentSentinel = path.join(fx.legacyDir, 'user-created-concurrently.txt');
            fs.writeFileSync(concurrentSentinel, 'do-not-overwrite', 'utf8');
          }
          const e = new Error('EIO: settings rewrite failed');
          e.code = 'EIO';
          throw e;
        }
        return origRename(src, dst);
      }
    });

    const rollbackFsOps = simulateTargetConflict
      ? undefined
      : {
        renameSync(src, dst) {
          if (path.resolve(dst) === path.resolve(fx.legacyDir)) {
            const e = new Error('EBUSY: restore rename locked');
            e.code = 'EBUSY';
            throw e;
          }
          return fs.renameSync(src, dst);
        }
      };

    let caught = null;
    try {
      await installer.installNativePlugin({
        sourceDir: flatSource,
        homeDir,
        stateDir,
        configPath: fx.configPath,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true,
        _fsOps: fsOps,
        ...(rollbackFsOps ? { _rollbackFsOps: rollbackFsOps } : {})
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught);
    assert.equal(caught.rollbackComplete, false);
    assert.equal(caught.message.includes('已完整回滚'), false);
    assert.equal(caught.originalError?.code, 'EIO');
    assert.ok(caught.failedRollbackSteps.includes('restore_legacy_dir'));
    assert.ok(Array.isArray(caught.rollbackErrors) && caught.rollbackErrors.length >= 1);
    assert.ok(caught.recoveryPath);
    assertTreeMatchesHashes(caught.recoveryPath, fx.hashes);
    if (caught.backupPath) {
      assertTreeMatchesHashes(caught.backupPath, fx.hashes);
    }
    assert.equal(fs.readFileSync(fx.configPath, 'utf8'), fx.originalConfigRaw);
    assert.equal(fs.readFileSync(fx.settingsPath, 'utf8'), fx.originalSettingsRaw);
    assert.equal(fs.existsSync(fx.newDir), false);
    if (simulateTargetConflict) {
      assert.equal(caught.rollbackErrors[0].code, installer.MIGRATION_RESTORE_TARGET_EXISTS);
      assert.equal(fs.readFileSync(concurrentSentinel, 'utf8'), 'do-not-overwrite');
    } else {
      assert.equal(caught.rollbackErrors[0].code, 'EBUSY');
    }
  }
});

test('W55-T3: 首装/原地/升级/同版本修复/旧目录迁移拦截缺失或清空必需项、兼容旧标记与可选文件缺失', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-w55-required-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const repoSingleFlightSha = sha256File(path.join(ROOT, 'sidecars', 'panel', 'single-flight-cache.mjs'));
  assert.ok(/^[0-9a-f]{64}$/.test(repoSingleFlightSha));

  const completeSource = buildFlattenedSourceFixture(path.join(tmpRoot, 'src-complete'));
  const missingPhase1Source = buildFlattenedSourceFixture(path.join(tmpRoot, 'src-miss-p1'), {
    exclude: ['meter-accounts.js']
  });
  const emptyPhase1Source = buildFlattenedSourceFixture(path.join(tmpRoot, 'src-empty-p1'), {
    empty: ['meter-accounts.js']
  });
  const missingPhase2Source = buildFlattenedSourceFixture(path.join(tmpRoot, 'src-miss-p2'), {
    exclude: ['sidecars/panel/single-flight-cache.mjs']
  });
  const emptyPhase2Source = buildFlattenedSourceFixture(path.join(tmpRoot, 'src-empty-p2'), {
    empty: ['sidecars/panel/single-flight-cache.mjs']
  });
  const missingOptionalSource = buildFlattenedSourceFixture(path.join(tmpRoot, 'src-miss-opt'), {
    exclude: ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'unlock/README.md']
  });

  const brokenCases = [
    { label: 'missing-phase1', dir: missingPhase1Source, targetRel: 'meter-accounts.js' },
    { label: 'empty-phase1', dir: emptyPhase1Source, targetRel: 'meter-accounts.js' },
    { label: 'missing-phase2', dir: missingPhase2Source, targetRel: 'sidecars/panel/single-flight-cache.mjs' },
    { label: 'empty-phase2', dir: emptyPhase2Source, targetRel: 'sidecars/panel/single-flight-cache.mjs' }
  ];

  for (const bc of brokenCases) {
    const freshTarget = path.join(tmpRoot, `fresh-${bc.label}`, 'plugins', 'context-viewer');
    const freshState = path.join(tmpRoot, `fresh-${bc.label}`, 'state');
    await assert.rejects(
      () => installer.installNativePlugin({
        sourceDir: bc.dir,
        pluginDir: freshTarget,
        stateDir: freshState,
        skipLegacyFolderMigration: true,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true
      }),
      (err) => {
        assert.equal(err.code, installer.NATIVE_PLUGIN_REQUIRED_FILES_INVALID);
        assert.ok(err.failedRequiredFiles.includes(bc.targetRel));
        assert.ok(err.message.includes(bc.targetRel));
        return true;
      }
    );
    assert.equal(fs.existsSync(freshTarget), false);
  }

  for (const bc of brokenCases) {
    const inPlaceDir = buildFlattenedSourceFixture(path.join(tmpRoot, `inplace-${bc.label}`), {
      exclude: bc.label.startsWith('missing') ? [bc.targetRel] : [],
      empty: bc.label.startsWith('empty') ? [bc.targetRel] : []
    });
    const prevMarkerPath = path.join(inPlaceDir, installer.NATIVE_PLUGIN_MARKER_FILE);
    const prevMarkerRaw = JSON.stringify({ managedBy: 'antigravity-context-viewer', version: '1.1.88' }, null, 2);
    fs.writeFileSync(prevMarkerPath, prevMarkerRaw, 'utf8');

    await assert.rejects(
      () => installer.installNativePlugin({
        sourceDir: inPlaceDir,
        pluginDir: inPlaceDir,
        stateDir: path.join(tmpRoot, `inplace-state-${bc.label}`),
        version: '1.1.89',
        skipLegacyFolderMigration: true,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true
      }),
      (err) => err.code === installer.NATIVE_PLUGIN_REQUIRED_FILES_INVALID && err.failedRequiredFiles.includes(bc.targetRel)
    );
    assert.equal(fs.readFileSync(prevMarkerPath, 'utf8'), prevMarkerRaw);
  }

  for (let round = 0; round < 10; round += 1) {
    const upgDir = path.join(tmpRoot, `upgrade-mixed-${round}`, 'plugins', 'context-viewer');
    const upgState = path.join(tmpRoot, `upgrade-mixed-${round}`, 'state');
    await installer.installNativePlugin({
      sourceDir: completeSource,
      pluginDir: upgDir,
      stateDir: upgState,
      version: '1.1.88',
      skipLegacyFolderMigration: true,
      configureLauncher: false,
      disableLegacyAutostart: false,
      allowNonIsolatedInTest: true
    });
    const staleSingleFlightPath = path.join(upgDir, 'sidecars', 'panel', 'single-flight-cache.mjs');
    const staleModuleText = 'export const previous = 1;\n';
    fs.writeFileSync(staleSingleFlightPath, staleModuleText, 'utf8');
    const markerPath = path.join(upgDir, installer.NATIVE_PLUGIN_MARKER_FILE);
    const markerBefore = fs.readFileSync(markerPath, 'utf8');

    await assert.rejects(
      () => installer.installNativePlugin({
        sourceDir: missingPhase2Source,
        pluginDir: upgDir,
        stateDir: upgState,
        version: '1.1.89',
        skipLegacyFolderMigration: true,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true
      }),
      (err) => err.code === installer.NATIVE_PLUGIN_REQUIRED_FILES_INVALID
        && err.missingRequiredFiles.includes('sidecars/panel/single-flight-cache.mjs')
    );

    assert.equal(fs.readFileSync(markerPath, 'utf8'), markerBefore);
    assert.equal(fs.readFileSync(staleSingleFlightPath, 'utf8'), staleModuleText);
    assert.deepEqual(
      fs.readdirSync(upgDir).filter((name) => name.startsWith('.ag-plug-')),
      []
    );
  }

  {
    const repairDir = path.join(tmpRoot, 'same-ver-repair', 'plugins', 'context-viewer');
    const repairState = path.join(tmpRoot, 'same-ver-repair', 'state');
    await installer.installNativePlugin({
      sourceDir: completeSource,
      pluginDir: repairDir,
      stateDir: repairState,
      version: '1.1.89',
      skipLegacyFolderMigration: true,
      configureLauncher: false,
      disableLegacyAutostart: false,
      allowNonIsolatedInTest: true
    });
    const markerPath = path.join(repairDir, installer.NATIVE_PLUGIN_MARKER_FILE);
    const markerBefore = fs.readFileSync(markerPath, 'utf8');
    await assert.rejects(
      () => installer.installNativePlugin({
        sourceDir: missingPhase2Source,
        pluginDir: repairDir,
        stateDir: repairState,
        version: '1.1.89',
        skipLegacyFolderMigration: true,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true
      }),
      (err) => err.code === installer.NATIVE_PLUGIN_REQUIRED_FILES_INVALID
    );
    assert.equal(fs.readFileSync(markerPath, 'utf8'), markerBefore);

    const parsedMarker = JSON.parse(markerBefore);
    delete parsedMarker.fileDigests['sidecars/panel/single-flight-cache.mjs'];
    fs.writeFileSync(path.join(repairDir, 'sidecars', 'panel', 'single-flight-cache.mjs'), 'export const previous = 1;\n', 'utf8');
    fs.writeFileSync(markerPath, JSON.stringify(parsedMarker, null, 2), 'utf8');

    const incompleteDigestCheck = installer.inspectNativePluginIntegrity(repairDir, { autoReconcileStaleMarker: false });
    assert.equal(incompleteDigestCheck.healthy, false);
    assert.equal(incompleteDigestCheck.repairNeeded, true);
    assert.ok(incompleteDigestCheck.reasons.some((r) => r.startsWith('incomplete_file_digests:')));
    assert.ok(incompleteDigestCheck.mismatchedFiles.includes('sidecars/panel/single-flight-cache.mjs'));

    const legacyNoDigestMarker = {
      managedBy: 'antigravity-context-viewer',
      edition: 'native-plugin',
      pluginName: 'context-viewer',
      version: JSON.parse(fs.readFileSync(path.join(repairDir, 'plugin.json'), 'utf8')).version
    };
    fs.writeFileSync(markerPath, JSON.stringify(legacyNoDigestMarker, null, 2), 'utf8');
    const legacyCompatCheck = installer.inspectNativePluginIntegrity(repairDir, { autoReconcileStaleMarker: false });
    assert.equal(legacyCompatCheck.healthy, true);
  }

  {
    const migHome = path.join(tmpRoot, 'mig-reject-home');
    const migState = path.join(tmpRoot, 'mig-reject-state');
    const fx = createLegacyFixtureTree(migHome, false);
    await assert.rejects(
      () => installer.installNativePlugin({
        sourceDir: missingPhase2Source,
        homeDir: migHome,
        stateDir: migState,
        configPath: fx.configPath,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true
      }),
      (err) => err.code === installer.NATIVE_PLUGIN_REQUIRED_FILES_INVALID
    );
    assertTreeMatchesHashes(fx.legacyDir, fx.hashes);
    assert.equal(fs.existsSync(fx.newDir), false);
    assert.equal(fs.readFileSync(fx.configPath, 'utf8'), fx.originalConfigRaw);
  }

  {
    const postVerifyDir = path.join(tmpRoot, 'post-verify-rollback', 'plugins', 'context-viewer');
    const postVerifyState = path.join(tmpRoot, 'post-verify-rollback', 'state');
    await installer.installNativePlugin({
      sourceDir: completeSource,
      pluginDir: postVerifyDir,
      stateDir: postVerifyState,
      version: '1.1.88',
      skipLegacyFolderMigration: true,
      configureLauncher: false,
      disableLegacyAutostart: false,
      allowNonIsolatedInTest: true
    });
    const targetSingleFlight = path.join(postVerifyDir, 'sidecars', 'panel', 'single-flight-cache.mjs');
    const prevSingleFlightContent = 'export const oldRollBackSentinel = 1;\n';
    fs.writeFileSync(targetSingleFlight, prevSingleFlightContent, 'utf8');
    const markerPath = path.join(postVerifyDir, installer.NATIVE_PLUGIN_MARKER_FILE);
    const markerBefore = fs.readFileSync(markerPath, 'utf8');

    let tampered = false;
    await assert.rejects(
      () => installer.installNativePlugin({
        sourceDir: completeSource,
        pluginDir: postVerifyDir,
        stateDir: postVerifyState,
        version: '1.1.89',
        skipLegacyFolderMigration: true,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true,
        _fsOps: {
          renameSync(src, dst) {
            fs.renameSync(src, dst);
            if (!tampered && path.resolve(dst) === path.resolve(targetSingleFlight)) {
              tampered = true;
              fs.writeFileSync(dst, 'export const corruptedAfterCommit = 0;\n', 'utf8');
            }
          }
        }
      }),
      (err) => err.code === installer.NATIVE_PLUGIN_INTEGRITY_VERIFY_FAILED
    );
    assert.equal(fs.readFileSync(targetSingleFlight, 'utf8'), prevSingleFlightContent);
    assert.equal(fs.readFileSync(markerPath, 'utf8'), markerBefore);
  }

  {
    const toctouSource = buildFlattenedSourceFixture(path.join(tmpRoot, 'src-toctou'));
    const toctouDir = path.join(tmpRoot, 'toctou-rollback', 'plugins', 'context-viewer');
    const toctouState = path.join(tmpRoot, 'toctou-rollback', 'state');
    await installer.installNativePlugin({
      sourceDir: completeSource,
      pluginDir: toctouDir,
      stateDir: toctouState,
      version: '1.1.88',
      skipLegacyFolderMigration: true,
      configureLauncher: false,
      disableLegacyAutostart: false,
      allowNonIsolatedInTest: true
    });
    const sentinelTarget = path.join(toctouDir, 'meter-accounts.js');
    const sentinelOldContent = 'module.exports = { oldSentinel: true };\n';
    fs.writeFileSync(sentinelTarget, sentinelOldContent, 'utf8');
    const markerPath = path.join(toctouDir, installer.NATIVE_PLUGIN_MARKER_FILE);
    const markerBefore = fs.readFileSync(markerPath, 'utf8');
    const sourceSingleFlight = path.join(toctouSource, 'sidecars', 'panel', 'single-flight-cache.mjs');
    let removedMidway = false;

    await assert.rejects(
      () => installer.installNativePlugin({
        sourceDir: toctouSource,
        pluginDir: toctouDir,
        stateDir: toctouState,
        version: '1.1.89',
        skipLegacyFolderMigration: true,
        configureLauncher: false,
        disableLegacyAutostart: false,
        allowNonIsolatedInTest: true,
        _fsOps: {
          renameSync(src, dst) {
            fs.renameSync(src, dst);
            if (!removedMidway && path.resolve(dst) === path.resolve(sentinelTarget)) {
              removedMidway = true;
              fs.unlinkSync(sourceSingleFlight);
            }
          }
        }
      }),
      (err) => err.code === installer.NATIVE_PLUGIN_REQUIRED_FILES_INVALID
        && err.missingRequiredFiles.includes('sidecars/panel/single-flight-cache.mjs')
    );
    assert.equal(removedMidway, true);
    assert.equal(fs.readFileSync(sentinelTarget, 'utf8'), sentinelOldContent);
    assert.equal(fs.readFileSync(markerPath, 'utf8'), markerBefore);
  }

  {
    const optDir = path.join(tmpRoot, 'optional-missing-ok', 'plugins', 'context-viewer');
    const optState = path.join(tmpRoot, 'optional-missing-ok', 'state');
    const optRes = await installer.installNativePlugin({
      sourceDir: missingOptionalSource,
      pluginDir: optDir,
      stateDir: optState,
      skipLegacyFolderMigration: true,
      configureLauncher: false,
      disableLegacyAutostart: false,
      allowNonIsolatedInTest: true
    });
    assert.equal(optRes.ok, true);
    assert.ok(optRes.skippedMissing.includes('README.md'));
    assert.ok(optRes.skippedMissing.includes('LICENSE'));
    assert.equal(installer.inspectNativePluginIntegrity(optDir, { autoReconcileStaleMarker: false }).healthy, true);
  }
});

test('W55-T4: applyUpdateAsync 拦截解压异常与缺必需项 81 项包，完整 82 项包可动态链接且重复安装不改写未变文件', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-w55-apply-update-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const targetVer = '1.1.89';
  const currentVer = '1.1.88';
  const complete82Dir = buildFlattenedSourceFixture(path.join(tmpRoot, 'pkg-82'), {
    versionOverride: targetVer,
    includeOptional: false
  });
  const missing81Dir = buildFlattenedSourceFixture(path.join(tmpRoot, 'pkg-81'), {
    versionOverride: targetVer,
    includeOptional: false,
    exclude: ['sidecars/panel/single-flight-cache.mjs']
  });

  const zipBytes = Buffer.from('W55-MOCK-ZIP-PAYLOAD-BYTES', 'utf8');
  const zipSha = sha256Buffer(zipBytes);
  const pkgName = `antigravity-context-viewer_${targetVer}_plugin.zip`;
  const checksumTxt = `${zipSha}  ${pkgName}\n`;
  const baseUrl = `https://github.com/elvisc06/antigravity-context-viewer/releases/download/v${targetVer}`;
  const checksumUrl = `${baseUrl}/checksums.txt`;
  const zipUrl = `${baseUrl}/${pkgName}`;
  const releasesPayload = JSON.stringify([{
    tag_name: `v${targetVer}`,
    name: `v${targetVer}`,
    prerelease: false,
    draft: false,
    published_at: '2026-12-26T00:00:00Z',
    html_url: `https://github.com/elvisc06/antigravity-context-viewer/releases/tag/v${targetVer}`,
    assets: [
      { name: 'checksums.txt', browser_download_url: checksumUrl },
      { name: pkgName, browser_download_url: zipUrl }
    ]
  }]);

  const mockFetcher = async (url, opts = {}) => {
    if (url === checksumUrl && opts.streamTo) {
      opts.streamTo.end(Buffer.from(checksumTxt, 'utf8'));
      return;
    }
    if (url === zipUrl && opts.streamTo) {
      opts.streamTo.end(zipBytes);
      return;
    }
    if (String(url).includes('/releases')) {
      return releasesPayload;
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const prepareOldInstalledDir = (pluginDir) => {
    fs.mkdirSync(path.join(pluginDir, 'sidecars', 'panel'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ name: 'context-viewer', version: currentVer }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'antigravity-context-viewer', version: currentVer }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(path.join(pluginDir, 'sidecars', 'panel', 'sidecar.json'), '{"name":"panel","entry":"main.mjs"}\n', 'utf8');
    fs.writeFileSync(path.join(pluginDir, 'sidecars', 'panel', 'main.mjs'), 'export const placeholder = true;\n', 'utf8');
    fs.writeFileSync(path.join(pluginDir, 'sidecars', 'panel', 'single-flight-cache.mjs'), 'export const previous = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(pluginDir, installer.NATIVE_PLUGIN_MARKER_FILE),
      JSON.stringify({
        managedBy: 'antigravity-context-viewer',
        edition: 'native-plugin',
        pluginName: 'context-viewer',
        version: currentVer
      }, null, 2) + '\n',
      'utf8'
    );
  };

  const observedTempDirs = [];

  for (let round = 0; round < 10; round += 1) {
    const roundRoot = path.join(tmpRoot, `upd-interrupt-${round}`);
    const pluginDir = path.join(roundRoot, 'plugins', 'context-viewer');
    const stateDir = path.join(roundRoot, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    prepareOldInstalledDir(pluginDir);

    const res = await collector.applyUpdateAsync({
      nativePlugin: true,
      version: targetVer,
      currentVersion: currentVer,
      pluginDir,
      homeDir: path.join(roundRoot, 'home'),
      stateDir,
      allowNonIsolatedInTest: true,
      _requestGithubUrl: mockFetcher,
      _extractZip: async (_zipPath, extractDir) => {
        observedTempDirs.push(path.dirname(extractDir));
        fs.writeFileSync(path.join(extractDir, 'cli.js'), 'partial-cli', 'utf8');
        throw new Error('fixture interrupted');
      }
    });
    assert.equal(res.ok, false);
    assert.notEqual(res.updateState, 'installed');
    assert.notEqual(res.repaired, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8')).version, currentVer);
  }

  for (let round = 0; round < 10; round += 1) {
    const roundRoot = path.join(tmpRoot, `upd-missing81-${round}`);
    const pluginDir = path.join(roundRoot, 'plugins', 'context-viewer');
    const stateDir = path.join(roundRoot, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    prepareOldInstalledDir(pluginDir);
    const oldMarkerBefore = fs.readFileSync(path.join(pluginDir, installer.NATIVE_PLUGIN_MARKER_FILE), 'utf8');

    const res = await collector.applyUpdateAsync({
      nativePlugin: true,
      version: targetVer,
      currentVersion: currentVer,
      pluginDir,
      homeDir: path.join(roundRoot, 'home'),
      stateDir,
      allowNonIsolatedInTest: true,
      _requestGithubUrl: mockFetcher,
      _extractZip: async (_zipPath, extractDir) => {
        observedTempDirs.push(path.dirname(extractDir));
        fs.cpSync(missing81Dir, extractDir, { recursive: true, force: true });
        return { status: 0 };
      }
    });
    assert.equal(res.ok, false);
    assert.notEqual(res.updateState, 'installed');
    assert.notEqual(res.nativePluginUpdated, true);
    assert.notEqual(res.repaired, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8')).version, currentVer);
    assert.equal(fs.readFileSync(path.join(pluginDir, installer.NATIVE_PLUGIN_MARKER_FILE), 'utf8'), oldMarkerBefore);
    assert.equal(
      fs.readFileSync(path.join(pluginDir, 'sidecars', 'panel', 'single-flight-cache.mjs'), 'utf8'),
      'export const previous = 1;\n'
    );
  }

  let verifiedCompletePluginDir = null;
  for (let round = 0; round < 10; round += 1) {
    const roundRoot = path.join(tmpRoot, `upd-complete82-${round}`);
    const pluginDir = path.join(roundRoot, 'plugins', 'context-viewer');
    const stateDir = path.join(roundRoot, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    prepareOldInstalledDir(pluginDir);

    const res = await collector.applyUpdateAsync({
      nativePlugin: true,
      version: targetVer,
      currentVersion: currentVer,
      pluginDir,
      homeDir: path.join(roundRoot, 'home'),
      stateDir,
      allowNonIsolatedInTest: true,
      _requestGithubUrl: mockFetcher,
      _extractZip: async (_zipPath, extractDir) => {
        observedTempDirs.push(path.dirname(extractDir));
        fs.cpSync(complete82Dir, extractDir, { recursive: true, force: true });
        return { status: 0 };
      }
    });
    assert.equal(res.ok, true, `完整 82 项更新应成功: ${JSON.stringify(res)}`);
    assert.equal(res.nativePluginUpdated, true);
    assert.equal(res.updateState, 'installed');

    const integrity = installer.inspectNativePluginIntegrity(pluginDir, { autoReconcileStaleMarker: false });
    assert.equal(integrity.healthy, true, `完整性自检应通过: ${JSON.stringify(integrity)}`);
    const marker = JSON.parse(fs.readFileSync(path.join(pluginDir, installer.NATIVE_PLUGIN_MARKER_FILE), 'utf8'));
    assert.equal(marker.digestCoverage, 'complete');
    assert.equal(Object.keys(marker.fileDigests).length, installer.REQUIRED_NATIVE_PLUGIN_FILES.length);
    for (const reqRel of installer.REQUIRED_NATIVE_PLUGIN_FILES) {
      assert.ok(marker.fileDigests[reqRel]?.sha256, `摘要必须覆盖必需文件: ${reqRel}`);
    }

    const mainEntryUrl = `${pathToFileURL(path.join(pluginDir, 'sidecars', 'panel', 'main.mjs')).href}?w55r=${round}`;
    const imported = await import(mainEntryUrl);
    assert.equal(typeof imported.bootNativeSidecarRuntime, 'function');
    verifiedCompletePluginDir = pluginDir;
  }

  for (const tempDir of observedTempDirs) {
    assert.equal(fs.existsSync(tempDir), false, `更新临时目录必须清空: ${tempDir}`);
  }

  const probeFile = path.join(verifiedCompletePluginDir, 'sidecars', 'panel', 'single-flight-cache.mjs');
  const mtimeBefore = fs.statSync(probeFile).mtimeMs;
  const repeatRes = await installer.installNativePlugin({
    sourceDir: complete82Dir,
    pluginDir: verifiedCompletePluginDir,
    stateDir: path.join(tmpRoot, 'repeat-state'),
    version: targetVer,
    skipLegacyFolderMigration: true,
    configureLauncher: false,
    disableLegacyAutostart: false,
    allowNonIsolatedInTest: true
  });
  assert.equal(repeatRes.ok, true);
  assert.equal(repeatRes.writtenCount, 0);
  assert.equal(repeatRes.unchangedCount, repeatRes.copiedCount);
  assert.equal(fs.statSync(probeFile).mtimeMs, mtimeBefore);
});
