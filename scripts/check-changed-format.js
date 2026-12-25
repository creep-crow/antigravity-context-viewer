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

function runGit(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function splitNullLines(output) {
  return output
    .split('\0')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function collectChangedFiles(base) {
  if (base) {
    try {
      return splitNullLines(
        runGit(['diff', '--name-only', '--diff-filter=ACMR', '-z', `${base}...HEAD`])
      );
    } catch {
      return splitNullLines(
        runGit(['diff', '--name-only', '--diff-filter=ACMR', '-z', `${base}..HEAD`])
      );
    }
  }

  const files = new Set();
  for (const args of [
    ['diff', '--name-only', '--diff-filter=ACMR', '-z', '--cached'],
    ['diff', '--name-only', '--diff-filter=ACMR', '-z'],
    ['ls-files', '--others', '--exclude-standard', '-z']
  ]) {
    for (const file of splitNullLines(runGit(args))) {
      files.add(file);
    }
  }

  if (files.size === 0) {
    try {
      runGit(['rev-parse', '--verify', 'origin/main']);
      for (const file of splitNullLines(
        runGit(['diff', '--name-only', '--diff-filter=ACMR', '-z', 'origin/main...HEAD'])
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

function filterFormattableFiles(files) {
  return files
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => ALLOWED_EXTS.has(path.extname(f).toLowerCase()))
    .filter((f) => !isIgnoredByProjectRules(f))
    .filter((f) => fs.existsSync(path.join(ROOT, f)))
    .sort();
}

function main() {
  const { mode, base, listOnly } = parseArgs(process.argv.slice(2));
  const candidates = filterFormattableFiles(collectChangedFiles(base));

  if (listOnly) {
    for (const file of candidates) {
      console.log(file);
    }
    return;
  }

  if (candidates.length === 0) {
    console.log('No changed JS/JSON/Markdown files to format-check.');
    return;
  }

  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const prettierFlag = mode === 'write' ? '--write' : '--check';
  const args = [
    '--yes',
    PRETTIER_PKG,
    prettierFlag,
    '--no-error-on-unmatched-pattern',
    '--ignore-path',
    '.prettierignore',
    ...candidates
  ];

  const result = spawnSync(npxCmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true
  });

  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

main();
