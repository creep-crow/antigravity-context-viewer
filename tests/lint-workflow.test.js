'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WORKFLOW_PATH = path.resolve(__dirname, '..', '.github', 'workflows', 'lint.yml');

function extractStepRunScript(workflowYaml, stepId) {
  const lines = workflowYaml.split(/\r?\n/);
  const idPattern = new RegExp(`^(\\s+)id:\\s*${stepId}\\s*$`);
  let idLineIdx = -1;
  let stepPropIndent = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(idPattern);
    if (match) {
      idLineIdx = i;
      stepPropIndent = match[1].length;
      break;
    }
  }
  assert.notEqual(idLineIdx, -1, `Could not find step with id: ${stepId} in lint.yml`);

  const runPrefix = `${' '.repeat(stepPropIndent)}run: |`;
  let runLineIdx = -1;
  for (let i = idLineIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trimEnd() === runPrefix) {
      runLineIdx = i;
      break;
    }
    const trimmed = lines[i].trim();
    if (trimmed && lines[i].search(/\S/) < stepPropIndent) {
      break;
    }
  }
  assert.notEqual(runLineIdx, -1, `Could not find run: | block for step id: ${stepId}`);

  const scriptLines = [];
  let blockIndent = null;
  for (let i = runLineIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      scriptLines.push('');
      continue;
    }
    const indent = line.search(/\S/);
    if (indent <= stepPropIndent) {
      break;
    }
    if (blockIndent === null) {
      blockIndent = indent;
    }
    scriptLines.push(line.slice(Math.min(indent, blockIndent)));
  }

  const script = scriptLines.join('\n').trim();
  assert.ok(script.length > 0, `Extracted empty script for step id: ${stepId}`);
  return script;
}

function parseGithubOutputs(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const outputs = {};
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      outputs[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }
  return outputs;
}

function initTempGitRepo(prefix, initialFiles) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: tmpDir,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe']
    });

  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);

  for (const [relPath, content] of Object.entries(initialFiles)) {
    const fullPath = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }

  git(['add', '.']);
  git(['commit', '-m', 'initial commit']);
  const baseSha = git(['rev-parse', 'HEAD']).trim();

  return { tmpDir, git, baseSha };
}

function runWorkflowStep(script, cwd, baseSha, runnerTemp) {
  const outputFile = path.join(runnerTemp, 'github-output.txt');
  fs.writeFileSync(outputFile, '', 'utf8');
  // MinGit ships Bash under usr/bin/sh.exe, even when bash.exe is absent from PATH.
  let shell = 'bash';
  if (process.platform === 'win32') {
    const gitDir = execFileSync('git', ['--exec-path'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000
    }).trim();
    const bundled = path.resolve(gitDir, '../../../usr/bin/sh.exe');
    if (fs.existsSync(bundled)) shell = bundled;
  }
  execFileSync(shell, ['-c', script], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    env: {
      ...process.env,
      EVENT_NAME: 'pull_request',
      PR_BASE_REF: '',
      PR_BASE_SHA: baseSha,
      PR_HEAD_SHA: '',
      PUSH_BEFORE_SHA: '',
      GITHUB_OUTPUT: outputFile,
      RUNNER_TEMP: runnerTemp
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return parseGithubOutputs(outputFile);
}

test('lint workflow locales_changed predicate triggers on deletion-only locale change', () => {
  const workflowYaml = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const diffBaseScript = extractStepRunScript(workflowYaml, 'diff-base');
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-wf-locales-'));
  const { tmpDir, git, baseSha } = initTempGitRepo('acv-wf-locales-repo-', {
    'src/renderer/locales/ar.json': '{"hello":"مرحبا"}\n',
    'src/renderer/locales/en.json': '{"hello":"hello"}\n'
  });

  try {
    git(['rm', 'src/renderer/locales/ar.json']);
    git(['commit', '-m', 'delete ar locale']);

    const outputs = runWorkflowStep(diffBaseScript, tmpDir, baseSha, runnerTemp);
    assert.equal(outputs.base_sha, baseSha);
    assert.equal(outputs.locales_changed, 'true');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test('lint workflow has_crate_changes triggers on Rust deletion while excluding deleted path from rustfmt', () => {
  const workflowYaml = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const rsFilesScript = extractStepRunScript(workflowYaml, 'rs-files');
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-wf-rust-'));
  const { tmpDir, git, baseSha } = initTempGitRepo('acv-wf-rust-repo-', {
    'native/acv-native/Cargo.toml': '[package]\nname = "acv-native"\nversion = "0.1.0"\n',
    'native/acv-native/src/lib.rs': 'pub fn main() {}\n',
    'native/acv-native/src/unused.rs': 'pub fn helper() {}\n'
  });

  try {
    git(['rm', 'native/acv-native/src/unused.rs']);
    git(['commit', '-m', 'delete rust source file']);

    const outputs = runWorkflowStep(rsFilesScript, tmpDir, baseSha, runnerTemp);
    assert.equal(outputs.has_crate_changes, 'true');
    assert.equal(outputs.has_rs_files, 'false');

    const zlistPath = path.join(runnerTemp, 'changed-rs.zlist');
    assert.equal(fs.readFileSync(zlistPath, 'utf8'), '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test('lint workflow excludes deleted Python files from Ruff formatter/linter inputs', () => {
  const workflowYaml = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const pyFilesScript = extractStepRunScript(workflowYaml, 'py-files');
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-wf-py-'));
  const { tmpDir, git, baseSha } = initTempGitRepo('acv-wf-py-repo-', {
    'scripts/sample.py': 'print("ok")\n'
  });

  try {
    git(['rm', 'scripts/sample.py']);
    git(['commit', '-m', 'delete python script']);

    const outputs = runWorkflowStep(pyFilesScript, tmpDir, baseSha, runnerTemp);
    assert.equal(outputs.has_files, 'false');

    const zlistPath = path.join(runnerTemp, 'changed-py.zlist');
    assert.equal(fs.readFileSync(zlistPath, 'utf8'), '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test('lint workflow predicates remain false when only unrelated files are deleted', () => {
  const workflowYaml = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const diffBaseScript = extractStepRunScript(workflowYaml, 'diff-base');
  const rsFilesScript = extractStepRunScript(workflowYaml, 'rs-files');
  const pyFilesScript = extractStepRunScript(workflowYaml, 'py-files');
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-wf-unrelated-'));
  const { tmpDir, git, baseSha } = initTempGitRepo('acv-wf-unrelated-repo-', {
    'docs/notes.txt': 'hello\n',
    'src/renderer/locales/ar.json': '{"hello":"مرحبا"}\n',
    'native/acv-native/src/lib.rs': 'pub fn main() {}\n'
  });

  try {
    git(['rm', 'docs/notes.txt']);
    git(['commit', '-m', 'delete unrelated note']);

    const localeOutputs = runWorkflowStep(diffBaseScript, tmpDir, baseSha, runnerTemp);
    assert.equal(localeOutputs.locales_changed, 'false');

    const rustOutputs = runWorkflowStep(rsFilesScript, tmpDir, baseSha, runnerTemp);
    assert.equal(rustOutputs.has_crate_changes, 'false');
    assert.equal(rustOutputs.has_rs_files, 'false');

    const pyOutputs = runWorkflowStep(pyFilesScript, tmpDir, baseSha, runnerTemp);
    assert.equal(pyOutputs.has_files, 'false');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(runnerTemp, { recursive: true, force: true });
  }
});
