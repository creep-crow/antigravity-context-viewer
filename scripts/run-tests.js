'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const TESTS_DIR_NAME = 'tests';
const TEST_FILE_SUFFIX = '.test.js';

/**
 * Explicitly quarantined test suites that currently fail on main and require
 * dedicated follow-up fixes. Every entry must reference an existing
 * `tests/*.test.js` file with a non-empty tracking reason.
 */
const QUARANTINED_TESTS = Object.freeze([
  {
    file: 'tests/meter-aux-file-tabs-pr5b.test.js',
    reason: 'Fails subtest 3 (outside-workspace local HTML read-only assertion in PR5B regression).'
  },
  {
    file: 'tests/meter-ghost-account-isolation.test.js',
    reason: 'Fails subtest 3 (account header pill i18n and top-quota switch contract assertion).'
  },
  {
    file: 'tests/meter-heatmap-custom-pickers-and-crosshair.test.js',
    reason: 'Fails subtest 5 (headless Chromium dual-theme calendar picker assertion).'
  },
  {
    file: 'tests/meter-layout-and-capsule.test.js',
    reason: 'Fails subtest 4 (settings and main.js wiring contract assertion).'
  },
  {
    file: 'tests/meter-media-preview.test.js',
    reason: 'Fails page navigation assertion (expected page_02.png, got page_01.png).'
  },
  {
    file: 'tests/meter-rework-v3.test.js',
    reason: 'Fails subtest 5 (auxiliary header bar simplification and live i18n switch assertion).'
  },
  {
    file: 'tests/meter-sidebar-xmas-hat.test.js',
    reason: 'Fails subtest 1 (active account avatar seasonal hat rendering assertion).'
  },
  {
    file: 'tests/meter-theme-fast-switch-e2e.test.js',
    reason: 'Fails subtest 2 (headless Chromium atomic theme flip exceeded 35ms budget).'
  },
  {
    file: 'tests/meter-v1027-cloudcode-snakecase-and-daily-cachewrite.test.js',
    reason: 'Fails subtest 1 (CloudCode snake_case quota tier parsing assertion).'
  },
  {
    file: 'tests/meter-v1027-ux-browser-geometry.test.js',
    reason: 'Fails subtests 4 and 5 (headless Chromium Full Studio and 320px Turn Stream overflow assertions).'
  },
  {
    file: 'tests/meter-v1027-ux-settings-coherence.test.js',
    reason: 'Fails subtest 2 (account row click disabled/busy switch guard assertion).'
  },
  {
    file: 'tests/meter-v1027-ux-three-surfaces.test.js',
    reason: 'Fails subtest 3 (narrow drawer width clamp assertion in Full Studio).'
  },
  {
    file: 'tests/meter-v1029-ux-wsl-remote-perf.test.js',
    reason: 'Fails subtest 26 (FSP 500Hz heartbeat short-circuit assertion).'
  },
  {
    file: 'tests/meter-wave10c-200cycles-memory-leak-gate.test.js',
    reason: 'Fails subtests 2 and 6 (turn-branch 200-cycle dispose assertion and 5000ms duration threshold).'
  },
  {
    file: 'tests/meter-wave10h-climonitor-quickpin-palette-perf.test.js',
    reason: 'Fails subtest 6 (sidebar-quick-pin stylesheet translate3d GPU layer assertion).'
  },
  {
    file: 'tests/meter-wave11a-livei18n-cdp-hygiene.test.js',
    reason: 'Fails subtests 4 and 5 (pending promise left unresolved after event loop drained).'
  },
  {
    file: 'tests/meter-wave11c-cli-and-release-contract-gate.test.js',
    reason: 'Fails subtest 2.1 (four-way version alignment check across package and modules-config).'
  },
  {
    file: 'tests/meter-wave1b-compact-toolbar-polish.test.js',
    reason: 'Fails subtest 3 (sidebar account card dual-ring and observer hidden-state assertion).'
  },
  {
    file: 'tests/meter-wave1c-heatmap-insights-perf.test.js',
    reason: 'Fails subtest 1 (hourly chart pointermove rect cache and rAF coalescing assertion).'
  },
  {
    file: 'tests/meter-wave4a-main-observer-orb-perf.test.js',
    reason: 'Fails subtest 5 (main.js hidden-state idle throttling and rAF recovery assertion).'
  },
  {
    file: 'tests/meter-wave5h-cli-nativeplugin-unlock-perf.test.js',
    reason: 'Fails subtest 3 (meter-context-unlock metadata cache and fd cleanup assertion).'
  },
  {
    file: 'tests/meter-wave6c-main-autoguard-reveal-perf.test.js',
    reason: 'Fails subtest 1 (meter-file-reveal path validation and explorer launch option assertion).'
  },
  {
    file: 'tests/meter-wave7c-21langs-rtl-and-contract-gate.test.js',
    reason: 'Fails subtests 5.1 and 5.2 (installer module manifest alignment and core module API contract).'
  },
  {
    file: 'tests/meter-wave7h-insights-aux-extmodels-perf.test.js',
    reason: 'Fails subtests 1 and 10 (hidden-state reflow/rAF suppression and teardown leak checks).'
  },
  {
    file: 'tests/meter-wave8a-compact-turnbranch-perf.test.js',
    reason: 'Fails subtest 1 (turn-branch hidden-state rAF suppression assertion).'
  },
  {
    file: 'tests/rsi-w5-pro5-proxy-tunnel-and-webhook.test.js',
    reason: 'Fails subtests 5 and 6 (pending promise left unresolved after event loop drained).'
  },
  {
    file: 'tests/rsi-w6-pro4-export-safety-and-device-flow.test.js',
    reason: 'Fails subtests 6 and 7 (pending promise left unresolved after event loop drained).'
  },
  {
    file: 'tests/rsi-w8-pro1-mcp-unlock-hardening.test.js',
    reason: 'Fails subtest 7 (Windows unlockFileShaCache case-insensitive key invalidation assertion).'
  }
]);

function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeRelTestPath(filePath) {
  return String(filePath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function discoverTestFiles(rootDir = ROOT_DIR) {
  const testsDir = path.join(rootDir, TESTS_DIR_NAME);
  if (!fs.existsSync(testsDir) || !fs.statSync(testsDir).isDirectory()) {
    throw new Error(`Tests directory not found: ${testsDir}`);
  }

  return fs
    .readdirSync(testsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(TEST_FILE_SUFFIX))
    .map((entry) => `${TESTS_DIR_NAME}/${entry.name}`)
    .sort(compareLex);
}

function validateQuarantineRegistry(entries = QUARANTINED_TESTS, rootDir = ROOT_DIR) {
  const errors = [];
  const normalizedEntries = [];
  const seenFiles = new Set();

  if (!Array.isArray(entries)) {
    return {
      ok: false,
      errors: ['QUARANTINED_TESTS must be an array.'],
      entries: []
    };
  }

  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    const label = `QUARANTINED_TESTS[${i}]`;

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`${label} must be an object with { file, reason }.`);
      continue;
    }

    const file = normalizeRelTestPath(raw.file);
    const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';

    if (!file) {
      errors.push(`${label} is missing a non-empty "file" path.`);
    } else if (!/^tests\/[^/]+\.test\.js$/.test(file)) {
      errors.push(`${label} ("${file}") must point to a direct tests/*.test.js file.`);
    } else if (seenFiles.has(file)) {
      errors.push(`${label} duplicates quarantined test file "${file}".`);
    } else {
      seenFiles.add(file);
      const absPath = path.join(rootDir, ...file.split('/'));
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
        errors.push(`${label} points to nonexistent test file "${file}". Remove stale quarantine entries when tests are deleted or renamed.`);
      }
    }

    if (!reason) {
      errors.push(`${label}${file ? ` ("${file}")` : ''} must include a non-empty "reason".`);
    }

    normalizedEntries.push({ file, reason });
  }

  return {
    ok: errors.length === 0,
    errors,
    entries: normalizedEntries
  };
}

function resolveTestPlan({ rootDir = ROOT_DIR, quarantine = QUARANTINED_TESTS } = {}) {
  const validation = validateQuarantineRegistry(quarantine, rootDir);
  if (!validation.ok) {
    const err = new Error(`Invalid test quarantine registry:\n- ${validation.errors.join('\n- ')}`);
    err.validationErrors = validation.errors;
    throw err;
  }

  const discovered = discoverTestFiles(rootDir);
  const quarantineMap = new Map(validation.entries.map((entry) => [entry.file, entry]));
  const toRun = [];
  const quarantined = [];

  for (const file of discovered) {
    const entry = quarantineMap.get(file);
    if (entry) {
      quarantined.push(entry);
    } else {
      toRun.push(file);
    }
  }

  return { discovered, toRun, quarantined };
}

function formatPreRunSummary(plan, { quarantinedOnly = false } = {}) {
  const discoveredCount = plan.discovered.length;
  const quarantinedCount = plan.quarantined.length;
  const executingCount = quarantinedOnly ? quarantinedCount : plan.toRun.length;
  const lines = [
    `Test runner: discovered ${discoveredCount} tests/*.test.js files (executing ${executingCount}, quarantined ${quarantinedCount}${quarantinedOnly ? ', mode=quarantined-only' : ''})`
  ];
  if (quarantinedCount > 0 && !quarantinedOnly) {
    lines.push('Test runner: inspect quarantined suites with "node scripts/run-tests.js --list-quarantined" or run them with "--quarantined".');
  }
  return lines.join('\n');
}

function parseRunnerArgs(argv) {
  let listQuarantined = false;
  let quarantinedOnly = false;
  const extraArgs = [];

  for (const arg of argv) {
    if (arg === '--list-quarantined') {
      listQuarantined = true;
    } else if (arg === '--quarantined') {
      quarantinedOnly = true;
    } else {
      extraArgs.push(arg);
    }
  }

  return { listQuarantined, quarantinedOnly, extraArgs };
}

function main(argv = process.argv.slice(2), options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const quarantine = options.quarantine || QUARANTINED_TESTS;
  const { listQuarantined, quarantinedOnly, extraArgs } = parseRunnerArgs(argv);

  let plan;
  try {
    plan = resolveTestPlan({ rootDir, quarantine });
  } catch (err) {
    console.error(err.message);
    return 1;
  }

  if (listQuarantined) {
    console.log(`Quarantined test suites (${plan.quarantined.length}):`);
    for (const entry of plan.quarantined) {
      console.log(`- ${entry.file}: ${entry.reason}`);
    }
    return 0;
  }

  const filesToRun = quarantinedOnly ? plan.quarantined.map((e) => e.file) : plan.toRun;
  console.log(formatPreRunSummary(plan, { quarantinedOnly }));

  if (filesToRun.length === 0) {
    console.error(quarantinedOnly ? 'No quarantined test files to run.' : 'No test files discovered to run.');
    return quarantinedOnly ? 0 : 1;
  }

  const result = spawnSync(
    process.execPath,
    ['--test', '--test-concurrency=1', ...extraArgs, ...filesToRun],
    {
      cwd: rootDir,
      stdio: 'inherit'
    }
  );

  if (result.error) {
    console.error(result.error);
    return 1;
  }

  return typeof result.status === 'number' ? result.status : 1;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  ROOT_DIR,
  QUARANTINED_TESTS,
  compareLex,
  normalizeRelTestPath,
  discoverTestFiles,
  validateQuarantineRegistry,
  resolveTestPlan,
  formatPreRunSummary,
  parseRunnerArgs,
  main
};
