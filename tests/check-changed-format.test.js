'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  PRETTIER_PKG,
  batchPaths,
  splitNullLines,
  collectChangedFiles,
  filterFormattableFiles,
  resolveNpxLauncher,
  main
} = require('../scripts/check-changed-format');

test('Prettier batches stay below the Windows shell limit and preserve each path exactly once', () => {
  const files = Array.from(
    { length: 220 },
    (_, i) => `tests/ nested path ${i}/large-pr-format-regression.test.js`
  );
  const batches = batchPaths(files);
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), files);
  for (const batch of batches) {
    assert.ok(batch.length > 0);
    assert.ok(batch.reduce((sum, file) => sum + file.length + 3, 0) <= 6000);
  }
  assert.deepEqual(batchPaths([]), []);
  assert.deepEqual(batchPaths(['abc', 'def', 'g'], 12), [['abc', 'def'], ['g']]);
});

test('splitNullLines preserves leading and trailing spaces in NUL-delimited Git paths', () => {
  const raw = ' sample change.js\0dir/ nested .json\0trailing-space.md \0\0';
  assert.deepEqual(splitNullLines(raw), [
    ' sample change.js',
    'dir/ nested .json',
    'trailing-space.md '
  ]);
  assert.deepEqual(splitNullLines(''), []);
  assert.deepEqual(splitNullLines('\0\0'), []);
});

test('resolveNpxLauncher on Windows invokes npx-cli.js or npm-cli.js via Node without npx.cmd', () => {
  const prettierArgs = [
    '--check',
    '--no-error-on-unmatched-pattern',
    '--ignore-path',
    '.prettierignore',
    ' sample change.js'
  ];

  // 1. npm_execpath pointing to npm-cli.js with sibling npx-cli.js
  const winExec = 'C:\\Program Files\\nodejs\\node.exe';
  const winNpmCli = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  const winNpxCli = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js';

  const fromNpmEnv = resolveNpxLauncher(prettierArgs, {
    platform: 'win32',
    execPath: winExec,
    env: { npm_execpath: winNpmCli, PATH: 'C:\\Program Files\\nodejs' },
    existsSync: (p) => p === winNpmCli || p === winNpxCli
  });
  assert.equal(fromNpmEnv.command, winExec);
  assert.deepEqual(fromNpmEnv.args, [winNpxCli, '--yes', PRETTIER_PKG, ...prettierArgs]);

  // 2. npm_execpath pointing to npm-cli.js without sibling npx-cli.js -> npm exec
  const fromNpmExecFallback = resolveNpxLauncher(prettierArgs, {
    platform: 'win32',
    execPath: winExec,
    env: { npm_execpath: winNpmCli },
    existsSync: (p) => p === winNpmCli
  });
  assert.equal(fromNpmExecFallback.command, winExec);
  assert.deepEqual(fromNpmExecFallback.args, [
    winNpmCli,
    'exec',
    '--yes',
    `--package=${PRETTIER_PKG}`,
    '--',
    'prettier',
    ...prettierArgs
  ]);

  // 3. Direct node invocation (no npm_execpath) with bundled npm next to node.exe
  const fromNodeDir = resolveNpxLauncher(prettierArgs, {
    platform: 'win32',
    execPath: winExec,
    env: { PATH: 'C:\\Windows\\System32' },
    existsSync: (p) => p === winNpxCli
  });
  assert.equal(fromNodeDir.command, winExec);
  assert.deepEqual(fromNodeDir.args, [winNpxCli, '--yes', PRETTIER_PKG, ...prettierArgs]);

  // 4. Separate PATH directory hosting npx.cmd and node_modules/npm/bin/npx-cli.js
  const customPrefix = 'C:\\Users\\dev\\AppData\\Roaming\\npm';
  const customNpxCli = `${customPrefix}\\node_modules\\npm\\bin\\npx-cli.js`;
  const fromPath = resolveNpxLauncher(prettierArgs, {
    platform: 'win32',
    execPath: winExec,
    env: { PATH: `C:\\Windows\\System32;"${customPrefix}"` },
    existsSync: (p) => p === customNpxCli
  });
  assert.equal(fromPath.command, winExec);
  assert.deepEqual(fromPath.args, [customNpxCli, '--yes', PRETTIER_PKG, ...prettierArgs]);
  assert.equal(fromPath.args[fromPath.args.length - 1], ' sample change.js');
});

test('resolveNpxLauncher on Linux resolves npx-cli.js via Node and falls back safely to npx', () => {
  const prettierArgs = ['--check', ' sample change.js'];
  const linuxExec = '/usr/local/bin/node';
  const linuxNpxCli = '/usr/local/lib/node_modules/npm/bin/npx-cli.js';

  const fromNodeDir = resolveNpxLauncher(prettierArgs, {
    platform: 'linux',
    execPath: linuxExec,
    env: { PATH: '/usr/local/bin:/usr/bin' },
    existsSync: (p) => p === linuxNpxCli
  });
  assert.equal(fromNodeDir.command, linuxExec);
  assert.deepEqual(fromNodeDir.args, [linuxNpxCli, '--yes', PRETTIER_PKG, ...prettierArgs]);

  const fallback = resolveNpxLauncher(prettierArgs, {
    platform: 'linux',
    execPath: linuxExec,
    env: { PATH: '/usr/bin' },
    existsSync: () => false
  });
  assert.equal(fallback.command, 'npx');
  assert.deepEqual(fallback.args, ['--yes', PRETTIER_PKG, ...prettierArgs]);
});

test('collectChangedFiles and main preserve leading-space filenames in a real git repo', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-changed-format-'));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: tmpDir,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

  try {
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(tmpDir, '.prettierignore'), '', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, '.prettierrc'),
      '{"singleQuote":true,"semi":true}\n',
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'base.js'), 'const a = 1;\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    const baseSha = git(['rev-parse', 'HEAD']).trim();

    // Create a changed file with a leading space and commit it.
    const leadingSpaceName = ' sample change.js';
    fs.writeFileSync(path.join(tmpDir, leadingSpaceName), "const msg = 'hello';\n", 'utf8');
    git(['add', '--', leadingSpaceName]);
    git(['commit', '-m', 'add leading space file']);

    const changed = collectChangedFiles(baseSha, tmpDir);
    assert.deepEqual(changed, [leadingSpaceName]);

    const filtered = filterFormattableFiles(changed, tmpDir);
    assert.deepEqual(filtered, [leadingSpaceName]);

    // End-to-end check invoking Prettier via the resolved cross-platform launcher
    const status = main(['--check', '--base', baseSha], tmpDir);
    assert.equal(status, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('collectChangedFiles and main exclude deleted files from Prettier formatter inputs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-changed-format-del-'));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: tmpDir,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

  try {
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    fs.mkdirSync(path.join(tmpDir, 'src', 'renderer', 'locales'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'renderer', 'locales', 'ar.json'), '{}\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    const baseSha = git(['rev-parse', 'HEAD']).trim();

    git(['rm', 'src/renderer/locales/ar.json']);
    git(['commit', '-m', 'delete locale file']);

    assert.deepEqual(collectChangedFiles(baseSha, tmpDir), []);
    assert.equal(main(['--check', '--base', baseSha], tmpDir), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
