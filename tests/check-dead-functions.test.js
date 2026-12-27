'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  findDeadPrivateFunctions,
  findDeadExportedFunctions
} = require('../scripts/check-dead-functions');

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

test('repository has zero unreferenced exported functions in lib/', () => {
  const result = findDeadExportedFunctions(REPO_ROOT);
  assert.deepEqual(
    result.dead,
    [],
    `Unexpected dead exported functions: ${JSON.stringify(result.dead)}`
  );
  assert.ok(result.totalExportedFunctions > 100);
});

test('findDeadExportedFunctions flags uncalled module.exports functions and allows internal or external callers', () => {
  const tmpDir = createTempWorkspace({
    'lib/mod-a.js': [
      "'use strict';",
      'function deadShorthandExport() { return 1; }',
      'function deadPropertyExport() { return 2; }',
      'function transitiveDeadExport() { return 3; }',
      'function deadExportCaller() { return transitiveDeadExport(); }',
      'function internallyCalledExport() { return 4; }',
      'function externallyCalledExport() { return internallyCalledExport(); }',
      'function scriptReferencedExport() { return 5; }',
      'function aliasedLiveExport() { return 6; }',
      'function aliasedDeadExport() { return 7; }',
      '// deadShorthandExport should still be flagged when only mentioned in comments',
      'module.exports = {',
      '  deadShorthandExport,',
      '  transitiveDeadExport,',
      '  deadExportCaller,',
      '  internallyCalledExport,',
      '  externallyCalledExport,',
      '  scriptReferencedExport,',
      '  publicAliasLive: aliasedLiveExport,',
      '  publicAliasDead: aliasedDeadExport',
      '};',
      'module.exports.deadPropertyExport = deadPropertyExport;',
      ''
    ].join('\n'),
    'lib/mod-b.js': [
      "'use strict';",
      "const { externallyCalledExport, publicAliasLive } = require('./mod-a');",
      'function run() { return externallyCalledExport() + publicAliasLive(); }',
      'module.exports = { run };',
      ''
    ].join('\n'),
    'scripts/consumer.js': [
      "'use strict';",
      "const { scriptReferencedExport } = require('../lib/mod-a');",
      "const { run } = require('../lib/mod-b');",
      'console.log(scriptReferencedExport(), run());',
      ''
    ].join('\n')
  });

  try {
    const result = findDeadExportedFunctions(tmpDir);
    const deadNames = result.dead.map((d) => `${d.file}:${d.name}`);
    assert.deepEqual(deadNames, [
      'lib/mod-a.js:deadShorthandExport',
      'lib/mod-a.js:deadPropertyExport',
      'lib/mod-a.js:transitiveDeadExport',
      'lib/mod-a.js:deadExportCaller',
      'lib/mod-a.js:aliasedDeadExport'
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
