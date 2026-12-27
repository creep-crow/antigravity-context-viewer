'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PRETTIER_PKG = 'prettier@3.5.3';
const ALLOWED_EXTS = new Set(['.js', '.json', '.md']);

function parseArgs(argv) {
  let mode = 'check';
  let base = null;
  let listOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--write') {
      mode = 'write';
    } else if (arg === '--check') {
      mode = 'check';
    } else if (arg === '--list') {
      listOnly = true;
    } else if (arg === '--base' && i + 1 < argv.length) {
      base = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-changed-format.js [--check|--write] [--base <git-ref>] [--list]'
      );
      process.exit(0);
    }
  }
  return { mode, base, listOnly };
}

function runGit(args, rootDir = ROOT) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function splitNullLines(output) {
  if (!output) return [];
  return output.split('\0').filter((entry) => entry.length > 0);
}

function collectChangedFiles(base, rootDir = ROOT) {
  if (base) {
    try {
      return splitNullLines(
        runGit(['diff', '--name-only', '--diff-filter=ACMR', '-z', `${base}...HEAD`], rootDir)
      );
    } catch {
      return splitNullLines(
        runGit(['diff', '--name-only', '--diff-filter=ACMR', '-z', `${base}..HEAD`], rootDir)
      );
    }
  }

  const files = new Set();
  for (const args of [
    ['diff', '--name-only', '--diff-filter=ACMR', '-z', '--cached'],
    ['diff', '--name-only', '--diff-filter=ACMR', '-z'],
    ['ls-files', '--others', '--exclude-standard', '-z']
  ]) {
    for (const file of splitNullLines(runGit(args, rootDir))) {
      files.add(file);
    }
  }

  if (files.size === 0) {
    try {
      runGit(['rev-parse', '--verify', 'origin/main'], rootDir);
      for (const file of splitNullLines(
        runGit(['diff', '--name-only', '--diff-filter=ACMR', '-z', 'origin/main...HEAD'], rootDir)
      )) {
        files.add(file);
      }
    } catch {
      // No local changes and no origin/main ref available.
    }
  }

  return Array.from(files);
}

function isIgnoredByProjectRules(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized === 'lib/meter-renderer.js' || normalized === 'package-lock.json') return true;
  if (normalized.endsWith('.bak.json')) return true;
  if (/^src\/renderer\/[^/]+\.js$/.test(normalized)) return true;
  if (
    normalized.startsWith('dist/') ||
    normalized.startsWith('node_modules/') ||
    normalized.startsWith('.git/') ||
    normalized.startsWith('native/acv-native/target/') ||
    normalized.startsWith('native/bin/')
  ) {
    return true;
  }
  return false;
}

function filterFormattableFiles(files, rootDir = ROOT) {
  return files
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => ALLOWED_EXTS.has(path.extname(f).toLowerCase()))
    .filter((f) => !isIgnoredByProjectRules(f))
    .filter((f) => fs.existsSync(path.join(rootDir, f)))
    .sort();
}

function buildNpxCliLaunch(execPath, npxCliPath, prettierArgs) {
  return {
    command: execPath,
    args: [npxCliPath, '--yes', PRETTIER_PKG, ...prettierArgs]
  };
}

function buildNpmExecLaunch(execPath, npmCliPath, prettierArgs) {
  return {
    command: execPath,
    args: [
      npmCliPath,
      'exec',
      '--yes',
      `--package=${PRETTIER_PKG}`,
      '--',
      'prettier',
      ...prettierArgs
    ]
  };
}

function resolveNpxLauncher(prettierArgs, options = {}) {
  const platform = options.platform || process.platform;
  const execPath = options.execPath || process.execPath;
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const npmExecPath = env.npm_execpath;
  if (npmExecPath && /\.[cm]?js$/i.test(npmExecPath) && existsSync(npmExecPath)) {
    const baseName = pathMod.basename(npmExecPath).toLowerCase();
    if (baseName === 'npx-cli.js') {
      return buildNpxCliLaunch(execPath, npmExecPath, prettierArgs);
    }
    const siblingNpxCli = pathMod.join(pathMod.dirname(npmExecPath), 'npx-cli.js');
    if (existsSync(siblingNpxCli)) {
      return buildNpxCliLaunch(execPath, siblingNpxCli, prettierArgs);
    }
    return buildNpmExecLaunch(execPath, npmExecPath, prettierArgs);
  }

  const searchDirs = [];
  const nodeDir = pathMod.dirname(execPath);
  if (nodeDir) {
    searchDirs.push(nodeDir);
  }

  const rawPath = env.PATH || env.Path || '';
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  for (const entry of rawPath.split(pathDelimiter)) {
    const cleaned = entry.replace(/^"+|"+$/g, '');
    if (cleaned && !searchDirs.includes(cleaned)) {
      searchDirs.push(cleaned);
    }
  }

  const npxRelCandidates = [
    ['node_modules', 'npm', 'bin', 'npx-cli.js'],
    ['..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'],
    ['..', 'node_modules', 'npm', 'bin', 'npx-cli.js'],
    ['npx-cli.js']
  ];
  for (const dir of searchDirs) {
    for (const rel of npxRelCandidates) {
      const candidate = pathMod.join(dir, ...rel);
      if (existsSync(candidate)) {
        return buildNpxCliLaunch(execPath, candidate, prettierArgs);
      }
    }
  }

  const npmRelCandidates = [
    ['node_modules', 'npm', 'bin', 'npm-cli.js'],
    ['..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'],
    ['..', 'node_modules', 'npm', 'bin', 'npm-cli.js'],
    ['npm-cli.js']
  ];
  for (const dir of searchDirs) {
    for (const rel of npmRelCandidates) {
      const candidate = pathMod.join(dir, ...rel);
      if (existsSync(candidate)) {
        return buildNpmExecLaunch(execPath, candidate, prettierArgs);
      }
    }
  }

  if (platform !== 'win32') {
    return {
      command: 'npx',
      args: ['--yes', PRETTIER_PKG, ...prettierArgs]
    };
  }

  throw new Error(
    'Unable to locate npx-cli.js or npm-cli.js to invoke Prettier safely via Node on Windows.'
  );
}

// npm exec can invoke a .cmd shim even when npx-cli.js was launched via Node.
// Leave room for the shim, executable paths and flags under cmd.exe's 8191 characters.
function batchPaths(files, limit = 6000) {
  const batches = [];
  let size = 0;
  for (const file of files) {
    const cost = file.length + 3; // separator and surrounding quotes
    if (!batches.length || size + cost > limit) {
      batches.push([]);
      size = 0;
    }
    batches.at(-1).push(file);
    size += cost;
  }
  return batches;
}

function main(argv = process.argv.slice(2), rootDir = ROOT) {
  const { mode, base, listOnly } = parseArgs(argv);
  const candidates = filterFormattableFiles(collectChangedFiles(base, rootDir), rootDir);

  if (listOnly) {
    for (const file of candidates) {
      console.log(file);
    }
    return 0;
  }

  if (candidates.length === 0) {
    console.log('No changed JS/JSON/Markdown files to format-check.');
    return 0;
  }

  const prettierFlag = mode === 'write' ? '--write' : '--check';
  const prettierArgs = [
    prettierFlag,
    '--no-error-on-unmatched-pattern',
    '--ignore-path',
    '.prettierignore'
  ];

  let launcher;
  try {
    launcher = resolveNpxLauncher(prettierArgs);
  } catch (err) {
    console.error(err.message);
    return 1;
  }

  const batches = process.platform === 'win32' ? batchPaths(candidates) : [candidates];
  let exitCode = 0;
  for (const files of batches) {
    const result = spawnSync(launcher.command, [...launcher.args, ...files], {
      cwd: rootDir,
      stdio: 'inherit',
      windowsHide: true
    });
    if (result.error) {
      console.error(result.error.message);
      return 1;
    }
    if (result.status !== 0 && exitCode === 0) exitCode = result.status ?? 1;
  }
  return exitCode;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  PRETTIER_PKG,
  parseArgs,
  runGit,
  splitNullLines,
  collectChangedFiles,
  isIgnoredByProjectRules,
  filterFormattableFiles,
  batchPaths,
  resolveNpxLauncher,
  main
};
