'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { findDeadPrivateFunctions } = require('../scripts/check-dead-functions');

const REPO_ROOT = path.resolve(__dirname, '..');

function createTempWorkspace(files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-dead-fn-'));
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return tmpDir;
}

test('repository has zero unreferenced private functions', () => {
  const result = findDeadPrivateFunctions(REPO_ROOT);
  assert.deepEqual(
    result.dead,
    [],
    `Unexpected dead private functions: ${JSON.stringify(result.dead)}`
  );
  assert.ok(result.totalDeclarations > 1000);
});

test('catches synthetic unreferenced private functions including transitive dead helpers', () => {
  const tmpDir = createTempWorkspace({
    'lib/sample.js': [
      "'use strict';",
      'function activeHelper() { return 1; }',
      'function transitiveDeadHelper() { return 2; }',
      'function unusedPrivateHelper() { return transitiveDeadHelper(); }',
      'module.exports = { activeHelper };',
      ''
    ].join('\n'),
    'src/renderer/widget.js': [
      'function usedInUi() { return true; }',
      'function orphanRendererFn() { return false; }',
      'usedInUi();',
      ''
    ].join('\n'),
    'lib/meter-renderer.js': [
      '// Generated bundle copy must be ignored so it does not mask dead renderer functions',
      'function orphanRendererFn() { return false; }',
      ''
    ].join('\n')
  });

  try {
    const result = findDeadPrivateFunctions(tmpDir);
    const deadNames = result.dead.map((d) => `${d.file}:${d.name}`);
    assert.deepEqual(deadNames, [
      'lib/sample.js:transitiveDeadHelper',
      'lib/sample.js:unusedPrivateHelper',
      'src/renderer/widget.js:orphanRendererFn'
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('allows VM-sandbox *ForTest helpers referenced from tests/', () => {
  const tmpDir = createTempWorkspace({
    'src/renderer/colors.js': [
      'function getThemeTokenCacheStats() { return { l1Hits: 1 }; }',
      'function resetHostThemeRpcQueueForTest() { return true; }',
      'function initDashboardGridForTest() { return true; }',
      ''
    ].join('\n'),
    'tests/renderer-sandbox.test.js': [
      "'use strict';",
      'const stats = sandbox.getThemeTokenCacheStats();',
      'sandbox.resetHostThemeRpcQueueForTest();',
      'sandbox.initDashboardGridForTest();',
      'void stats;',
      ''
    ].join('\n')
  });

  try {
    const result = findDeadPrivateFunctions(tmpDir);
    assert.deepEqual(result.dead, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('does not flag exported functions, $-prefixed live functions, or named function expressions', () => {
  const tmpDir = createTempWorkspace({
    'lib/foo.mjs': [
      'export function libraryApi() {}',
      'export async function asyncLibraryApi() {}',
      'export default function defaultLibraryApi() {}',
      'export function* generatorLibraryApi() {}',
      'function $active() {}',
      '$active();',
      'function active$() {}',
      'active$();',
      'const fn = function helperName() {};',
      'fn();',
      'const asyncFn = async function asyncHelperName() {};',
      'void asyncFn;',
      'const list = [function arrayHelperName() {}];',
      'void list;',
      ''
    ].join('\n')
  });

  try {
    const result = findDeadPrivateFunctions(tmpDir);
    assert.deepEqual(result.dead, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('catches unused functions referenced only in comments and unused $-prefixed functions', () => {
  const tmpDir = createTempWorkspace({
    'lib/foo.mjs': [
      '// TODO: remove oldThing soon',
      '/* oldThing is deprecated */',
      'function oldThing() {',
      '  // oldThing',
      '  return 1;',
      '}',
      'function $unusedDollarFn() {',
      '  return 2;',
      '}',
      'function usedInTemplateString() {',
      '  return 3;',
      '}',
      'const html = `<button onclick="usedInTemplateString()">// not a comment</button>`;',
      'void html;',
      ''
    ].join('\n')
  });

  try {
    const result = findDeadPrivateFunctions(tmpDir);
    const deadNames = result.dead.map((d) => `${d.file}:${d.name}`);
    assert.deepEqual(deadNames, ['lib/foo.mjs:oldThing', 'lib/foo.mjs:$unusedDollarFn']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
