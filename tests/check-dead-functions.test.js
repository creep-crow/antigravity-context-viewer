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

test('findDeadExportedFunctions deducts decl and self-export counts from alias export baselines', () => {
  const tmpDir = createTempWorkspace({
    'lib/mod-a.js': [
      "'use strict';",
      'function deadAliasedToPrivateDecl() { return 1; }',
      'function deadAliasedToDeadExport() { return 2; }',
      'function liveAliasedToReferencedName() { return 3; }',
      'module.exports = {',
      '  collidingPrivateName: deadAliasedToPrivateDecl,',
      '  collidingExportName: deadAliasedToDeadExport,',
      '  collidingLiveName: liveAliasedToReferencedName',
      '};',
      ''
    ].join('\n'),
    'lib/mod-b.js': [
      "'use strict';",
      'function collidingPrivateName() { return 10; }',
      'function collidingExportName() { return 20; }',
      'function collidingLiveName() { return 30; }',
      'module.exports = { collidingExportName, collidingLiveName };',
      ''
    ].join('\n'),
    'scripts/consumer.js': [
      "'use strict';",
      "const { collidingLiveName } = require('../lib/mod-a');",
      'console.log(collidingLiveName());',
      ''
    ].join('\n')
  });

  try {
    const result = findDeadExportedFunctions(tmpDir);
    const deadNames = result.dead.map((d) => `${d.file}:${d.name}`);
    assert.deepEqual(deadNames, [
      'lib/mod-a.js:deadAliasedToPrivateDecl',
      'lib/mod-a.js:deadAliasedToDeadExport',
      'lib/mod-b.js:collidingExportName'
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('findDeadExportedFunctions skips regex literals containing quotes, commas, and braces', () => {
  const tmpDir = createTempWorkspace({
    'lib/regex-heavy.js': [
      "'use strict';",
      'const quoteRegex = /[\'"`{},]/g;',
      "const singleQuoteRegex = /'/;",
      'const backtickRegex = /`/;',
      "const tplWithRegex = `${/['\"`}]/.test('a')}`;",
      'function deadAfterRegex() { return quoteRegex.source + singleQuoteRegex.source + backtickRegex.source + tplWithRegex; }',
      'function liveAfterRegex() { return 42; }',
      'module.exports = {',
      '  inlineRegex: /[\'"`},]/,',
      '  inlineGetter() { return /}/; },',
      '  deadAfterRegex,',
      '  liveAfterRegex',
      '};',
      ''
    ].join('\n'),
    'scripts/consumer.js': [
      "'use strict';",
      "const { liveAfterRegex } = require('../lib/regex-heavy');",
      'console.log(liveAfterRegex());',
      ''
    ].join('\n')
  });

  try {
    const result = findDeadExportedFunctions(tmpDir);
    const deadNames = result.dead.map((d) => `${d.file}:${d.name}`);
    assert.deepEqual(deadNames, ['lib/regex-heavy.js:deadAfterRegex']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('findDeadExportedFunctions detects exports.<prop> and module.exports.<prop> assignments', () => {
  const tmpDir = createTempWorkspace({
    'lib/exports-prop.js': [
      "'use strict';",
      'function deadShortExportsProp() { return 1; }',
      'function deadAliasedTarget() { return 2; }',
      'function liveExportsProp() { return 3; }',
      'function liveAliasedTarget() { return 4; }',
      'function deadModuleExportsProp() { return 5; }',
      'function liveModuleExportsProp() { return 6; }',
      'function notExportedHelper() { return 7; }',
      'const other = { exports: {} };',
      'other.exports.notAnExport = notExportedHelper;',
      'exports.deadShortExportsProp = deadShortExportsProp;',
      'exports.deadAliasedExportsProp = deadAliasedTarget;',
      'exports.liveExportsProp = liveExportsProp;',
      'exports.liveAliasedExportsProp = liveAliasedTarget;',
      'module.exports.deadModuleExportsProp = deadModuleExportsProp;',
      'module.exports.liveModuleExportsProp = liveModuleExportsProp;',
      'void other;',
      ''
    ].join('\n'),
    'scripts/consumer.js': [
      "'use strict';",
      "const mod = require('../lib/exports-prop');",
      'console.log(mod.liveExportsProp(), mod.liveAliasedExportsProp(), mod.liveModuleExportsProp());',
      ''
    ].join('\n')
  });

  try {
    const result = findDeadExportedFunctions(tmpDir);
    const deadNames = result.dead.map((d) => `${d.file}:${d.name}`);
    assert.deepEqual(deadNames, [
      'lib/exports-prop.js:deadShortExportsProp',
      'lib/exports-prop.js:deadAliasedTarget',
      'lib/exports-prop.js:deadModuleExportsProp'
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
