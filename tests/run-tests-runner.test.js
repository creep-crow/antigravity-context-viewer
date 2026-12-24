'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const runner = require('../scripts/run-tests.js');

function createTempWorkspace(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-run-tests-'));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
  return dir;
}

test('discoverTestFiles finds only tests/*.test.js in deterministic lexicographical order', () => {
  const dir = createTempWorkspace({
    'tests/zeta.test.js': '',
    'tests/alpha.test.js': '',
    'tests/Beta.test.js': '',
    'tests/isolated-browser.js': '',
    'tests/host-settings-browser-fixture.js': '',
    'tests/attachment_scan_test.py': '',
    'tests/nested/ignored.test.js': ''
  });

  try {
    const discovered = runner.discoverTestFiles(dir);
    assert.deepEqual(discovered, [
      'tests/Beta.test.js',
      'tests/alpha.test.js',
      'tests/zeta.test.js'
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validateQuarantineRegistry rejects empty reasons, duplicates, invalid paths, and nonexistent files', () => {
  const dir = createTempWorkspace({
    'tests/existing.test.js': '',
    'tests/helper.js': ''
  });

  try {
    const emptyReason = runner.validateQuarantineRegistry(
      [{ file: 'tests/existing.test.js', reason: '   ' }],
      dir
    );
    assert.equal(emptyReason.ok, false);
    assert.match(emptyReason.errors[0], /non-empty "reason"/);

    const duplicate = runner.validateQuarantineRegistry(
      [
        { file: 'tests/existing.test.js', reason: 'first reason' },
        { file: 'tests\\existing.test.js', reason: 'second reason' }
      ],
      dir
    );
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.errors[0], /duplicates quarantined test file/);

    const missing = runner.validateQuarantineRegistry(
      [{ file: 'tests/does-not-exist.test.js', reason: 'stale entry' }],
      dir
    );
    assert.equal(missing.ok, false);
    assert.match(missing.errors[0], /nonexistent test file/);

    const nonTest = runner.validateQuarantineRegistry(
      [{ file: 'tests/helper.js', reason: 'not a test file' }],
      dir
    );
    assert.equal(nonTest.ok, false);
    assert.match(nonTest.errors[0], /must point to a direct tests\/\*\.test\.js file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveTestPlan partitions discovered files and executes newly added tests automatically', () => {
  const dir = createTempWorkspace({
    'tests/sample-discovery.test.js': [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('auto-discovered sample test runs', () => { assert.equal(1 + 1, 2); });"
    ].join('\n'),
    'tests/broken-quarantined.test.js': [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('quarantined test should be skipped', () => { assert.fail('should not run'); });"
    ].join('\n'),
    'tests/helper.js': 'module.exports = {};'
  });

  try {
    const quarantine = [
      { file: 'tests/broken-quarantined.test.js', reason: 'Tracked failure for unit test.' }
    ];
    const plan = runner.resolveTestPlan({ rootDir: dir, quarantine });
    assert.deepEqual(plan.discovered, [
      'tests/broken-quarantined.test.js',
      'tests/sample-discovery.test.js'
    ]);
    assert.deepEqual(plan.toRun, ['tests/sample-discovery.test.js']);
    assert.deepEqual(plan.quarantined, quarantine);

    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        `const runner = require(${JSON.stringify(path.join(runner.ROOT_DIR, 'scripts', 'run-tests.js'))});
         process.exit(runner.main([], { rootDir: ${JSON.stringify(dir)}, quarantine: ${JSON.stringify(quarantine)} }));`
      ],
      { cwd: dir, env: cleanEnv, encoding: 'utf8' }
    );
    assert.equal(child.status, 0, child.stderr || child.stdout);
    assert.match(child.stdout, /Test runner: discovered 2 tests\/\*\.test\.js files \(executing 1, quarantined 1\)/);
    assert.match(child.stdout, /ok 1 - auto-discovered sample test runs/);
    assert.match(child.stdout, /# pass 1/);
    assert.match(child.stdout, /# fail 0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extra CLI args are forwarded and macos-ci.yml TAP failure/summary parsers work cleanly', () => {
  const dir = createTempWorkspace({
    'tests/alpha.test.js': [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('matching-case', () => { assert.equal(2 + 2, 4); });",
      "test('skipped-by-pattern', () => { assert.fail('should be filtered out by --test-name-pattern'); });"
    ].join('\n'),
    'tests/failing.test.js': [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('intentional-failure', () => { assert.equal(1, 2); });"
    ].join('\n')
  });

  try {
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;
    const scriptPath = path.join(runner.ROOT_DIR, 'scripts', 'run-tests.js');

    // Pass case with forwarded --test-name-pattern
    const passRun = spawnSync(
      process.execPath,
      [
        '-e',
        `const runner = require(${JSON.stringify(scriptPath)});
         process.exit(runner.main(['--test-name-pattern=matching-case'], { rootDir: ${JSON.stringify(dir)}, quarantine: [] }));`
      ],
      { cwd: dir, env: cleanEnv, encoding: 'utf8' }
    );
    assert.equal(passRun.status, 0, passRun.stderr || passRun.stdout);
    assert.match(passRun.stdout, /ok \d+ - matching-case/);
    assert.doesNotMatch(passRun.stdout, /should be filtered out by --test-name-pattern/);
    const summaryLines = passRun.stdout
      .split(/\r?\n/)
      .filter((line) => /^ℹ |^# (tests|suites|pass|fail|skipped|duration_ms) /.test(line));
    assert.ok(summaryLines.some((l) => /# pass \d+/.test(l)), 'CI summary regex should capture # pass count');
    assert.ok(summaryLines.some((l) => /# fail 0/.test(l)), 'CI summary regex should capture # fail 0');

    // Fail case: verify macos-ci.yml failure snippet extractor extracts the failing test cleanly
    const failRun = spawnSync(
      process.execPath,
      [
        '-e',
        `const runner = require(${JSON.stringify(scriptPath)});
         process.exit(runner.main(['--test-name-pattern=intentional-failure'], { rootDir: ${JSON.stringify(dir)}, quarantine: [] }));`
      ],
      { cwd: dir, env: cleanEnv, encoding: 'utf8' }
    );
    assert.equal(failRun.status, 1);
    const lines = failRun.stdout.split(/\r?\n/);
    const fails = lines
      .map((l, i) => (/^(not ok |✖ )/.test(l) ? lines.slice(i, i + 12).join('\n') : ''))
      .filter(Boolean);
    assert.ok(fails.length >= 1, 'CI failure parser should extract at least one failing snippet');
    assert.match(fails[0], /intentional-failure/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('formatPreRunSummary avoids macos-ci.yml TAP failure and summary regex collisions', () => {
  const summary = runner.formatPreRunSummary({
    discovered: ['tests/a.test.js', 'tests/b.test.js'],
    toRun: ['tests/a.test.js'],
    quarantined: [{ file: 'tests/b.test.js', reason: 'tracked' }]
  });

  assert.match(summary, /discovered 2 tests\/\*\.test\.js files \(executing 1, quarantined 1\)/);

  const ciFailureRegex = /^(not ok |✖ )/;
  const ciSummaryRegex = /^ℹ |^# (tests|suites|pass|fail|skipped|duration_ms) /;
  for (const line of summary.split(/\r?\n/)) {
    assert.equal(ciFailureRegex.test(line), false, `Line must not trigger CI failure parser: ${line}`);
    assert.equal(ciSummaryRegex.test(line), false, `Line must not collide with CI TAP summary grep: ${line}`);
  }
});

test('repository QUARANTINED_TESTS registry is valid and --list-quarantined exits 0', () => {
  const plan = runner.resolveTestPlan();
  assert.ok(plan.discovered.length >= 445, `Expected at least 445 discovered test files, got ${plan.discovered.length}`);
  assert.equal(plan.toRun.length + plan.quarantined.length, plan.discovered.length);
  assert.ok(plan.toRun.includes('tests/run-tests-runner.test.js'));

  const res = spawnSync(
    process.execPath,
    [path.join(runner.ROOT_DIR, 'scripts', 'run-tests.js'), '--list-quarantined'],
    { cwd: runner.ROOT_DIR, encoding: 'utf8' }
  );
  assert.equal(res.status, 0);
  assert.match(res.stdout, /Quarantined test suites \(\d+\):/);
});
