'use strict';
process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const storage = require(path.join(ROOT_DIR, 'lib', 'meter-storage'));
const collector = require(path.join(ROOT_DIR, 'lib', 'meter-collector'));

function makeCall(id, scopeKey, tsMs, extra = {}) {
  return {
    callId: id,
    responseId: `resp_${id}`,
    cascadeId: `casc_${id}`,
    stepIndex: 1,
    source: 'desktop',
    ...(scopeKey !== undefined ? { accountScopeKey: scopeKey } : {}),
    date: '2026-12-14',
    timestampMs: tsMs,
    model: 'gemini-4-neon-high',
    modelExactId: 'gemini-4-neon-high',
    inputTokens: 1200,
    cacheCreationInputTokens: 300,
    cacheReadTokens: 500,
    outputTokens: 200,
    totalTokens: 2200,
    costUsd: 0.01,
    isPriced: true,
    ...extra
  };
}

test('SQLite partition sync uses idx_calls_account_lower_ts with zero full-table SCAN calls', () => {
  const DatabaseSync = storage.resolveSqliteDatabaseSync();
  assert.ok(DatabaseSync, 'node:sqlite DatabaseSync must be available');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-part-plan-'));
  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const baseTs = Date.parse('2026-12-14T12:00:00.000Z');
    const writeRes = storage.writeSqliteLedgerAllSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(baseTs).toISOString(),
      calls: {
        c1: makeCall('c1', 'acct_0123456789abcdef', baseTs),
        c2: makeCall('c2', null, baseTs + 1000),
        c3: makeCall('c3', 'custom_nonstandard', baseTs + 2000)
      }
    });
    assert.equal(writeRes.ok, true);

    const dbPath = storage.getPricingLedgerSqlitePath(ledgerPath);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const queries = [
        {
          label: 'distinct normalized scopes',
          sql: 'SELECT DISTINCT LOWER(account_scope_key) AS scope_key FROM calls',
          expectDetail: /USING COVERING INDEX idx_calls_account_lower_ts/i
        },
        {
          label: 'scoped equality query',
          sql: 'SELECT call_key, payload, json_valid(payload) AS payload_valid FROM calls WHERE LOWER(account_scope_key) = ?',
          expectDetail: /USING INDEX idx_calls_account_lower_ts/i
        },
        {
          label: 'unattributed NULL query',
          sql: 'SELECT call_key, payload, json_valid(payload) AS payload_valid FROM calls WHERE LOWER(account_scope_key) IS NULL',
          expectDetail: /USING INDEX idx_calls_account_lower_ts/i
        }
      ];

      for (const q of queries) {
        const planRows = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all();
        const details = planRows.map((r) => String(r.detail || '')).join(' | ');
        assert.match(
          details,
          q.expectDetail,
          `${q.label} should use idx_calls_account_lower_ts: ${details}`
        );
        assert.doesNotMatch(
          details,
          /\bSCAN calls(?! USING (?:COVERING )?INDEX)\b/i,
          `${q.label} must not full-table scan calls: ${details}`
        );
      }
    } finally {
      db.close();
    }

    const fnSource = collector.syncSqliteAccountLedgerPartitionsThrottled.toString();
    assert.equal(
      fnSource.includes('forEachSqliteLedgerHotCallsSync'),
      false,
      'syncSqliteAccountLedgerPartitionsThrottled must not call forEachSqliteLedgerHotCallsSync'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SQLite indexed partition sync matches baseline output for mixed-case acct_* keys, NULL scopes, and non-standard scopes', () => {
  const tmpSqliteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-part-sqlite-'));
  const tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-part-base-'));
  try {
    const sqliteLedgerPath = path.join(tmpSqliteDir, 'pricing_ledger_v1.json');
    const baseLedgerPath = path.join(tmpBaseDir, 'pricing_ledger_v1.json');
    const baseTs = Date.parse('2026-12-14T12:00:00.000Z');
    const scopeA = 'acct_0123456789abcdef';
    const scopeAUpper = 'ACCT_0123456789ABCDEF';
    const scopeB = 'acct_fedcba9876543210';

    const calls = {
      call_a_lower: makeCall('call_a_lower', scopeA, baseTs + 1000),
      call_a_upper: makeCall('call_a_upper', scopeAUpper, baseTs + 2000, { source: 'cli' }),
      call_b: makeCall('call_b', scopeB, baseTs + 3000),
      call_null: makeCall('call_null', null, baseTs + 4000),
      call_missing_scope: makeCall('call_missing_scope', undefined, baseTs + 5000),
      call_empty_scope: makeCall('call_empty_scope', '   ', baseTs + 6000),
      call_nonstandard_1: makeCall('call_nonstandard_1', 'workspace_team_alpha', baseTs + 7000),
      call_nonstandard_2: makeCall('call_nonstandard_2', 'acct_short', baseTs + 8000)
    };

    const writeRes = storage.writeSqliteLedgerAllSync(sqliteLedgerPath, {
      version: '1.0.0',
      updatedAt: new Date(baseTs).toISOString(),
      calls
    });
    assert.equal(writeRes.ok, true);

    const scopeInfo = storage.querySqliteLedgerHotAccountScopesSync(sqliteLedgerPath);
    assert.equal(scopeInfo.ok, true);
    assert.equal(scopeInfo.hasNullScope, true);
    assert.deepEqual(
      [...scopeInfo.normalizedScopes].sort(),
      [scopeA, scopeB, 'unattributed'].sort()
    );
    assert.deepEqual(
      [...scopeInfo.unattributedRawScopes].sort(),
      ['acct_short', 'workspace_team_alpha'].sort()
    );

    collector.resetSqlitePartitionSyncThrottleForTest();
    const syncRes = collector.syncSqliteAccountLedgerPartitionsThrottled(
      sqliteLedgerPath,
      new Set([scopeAUpper, scopeB, 'unattributed']),
      { force: true }
    );
    assert.equal(syncRes.synced, true);
    assert.deepEqual([...syncRes.scopes].sort(), [scopeA, scopeB, 'unattributed'].sort());

    collector.syncAccountLedgerPartitions(baseLedgerPath, calls, fs);

    for (const sk of [scopeA, scopeB, 'unattributed']) {
      const sqlPart = JSON.parse(
        fs.readFileSync(path.join(tmpSqliteDir, 'account_ledgers', `${sk}.json`), 'utf8')
      );
      const basePart = JSON.parse(
        fs.readFileSync(path.join(tmpBaseDir, 'account_ledgers', `${sk}.json`), 'utf8')
      );
      assert.deepEqual(Object.keys(sqlPart), Object.keys(basePart));
      assert.equal(sqlPart.version, basePart.version);
      assert.equal(sqlPart.accountScopeKey, basePart.accountScopeKey);
      assert.equal(sqlPart.callCount, basePart.callCount);
      assert.equal(typeof sqlPart.updatedAt, 'string');
      assert.deepEqual(sqlPart.calls, basePart.calls);
    }
  } finally {
    fs.rmSync(tmpSqliteDir, { recursive: true, force: true });
    fs.rmSync(tmpBaseDir, { recursive: true, force: true });
  }
});

test('SQLite indexed partition sync filters prototype keys, validates malformed/non-object payloads, prunes stale files, and honors throttle', () => {
  const DatabaseSync = storage.resolveSqliteDatabaseSync();
  assert.ok(DatabaseSync);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-part-guard-'));
  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const baseTs = Date.parse('2026-12-14T12:00:00.000Z');
    const scopeActive = 'acct_aaaaaaaaaaaaaaaa';
    const scopeStale = 'acct_bbbbbbbbbbbbbbbb';

    const writeRes = storage.writeSqliteLedgerAllSync(ledgerPath, {
      version: '1.0.0',
      updatedAt: new Date(baseTs).toISOString(),
      calls: {
        valid_call: makeCall('valid_call', scopeActive, baseTs)
      }
    });
    assert.equal(writeRes.ok, true);

    const dbPath = storage.getPricingLedgerSqlitePath(ledgerPath);
    const db = new DatabaseSync(dbPath);
    try {
      const ins = db.prepare(
        'INSERT OR REPLACE INTO calls (call_key, account_scope_key, date, timestamp, payload) VALUES (?, ?, ?, ?, ?)'
      );
      ins.run(
        '__proto__',
        scopeActive,
        '2026-12-14',
        baseTs + 1,
        JSON.stringify({ callId: 'bad1' })
      );
      ins.run(
        'constructor',
        scopeActive,
        '2026-12-14',
        baseTs + 2,
        JSON.stringify({ callId: 'bad2' })
      );
      ins.run(
        'prototype',
        scopeActive,
        '2026-12-14',
        baseTs + 3,
        JSON.stringify({ callId: 'bad3' })
      );
      ins.run('corrupt_json', scopeActive, '2026-12-14', baseTs + 4, '{"broken":}');
      ins.run('injected_json', scopeActive, '2026-12-14', baseTs + 5, '{"a":1},{"b":2}');
      ins.run('array_payload', scopeActive, '2026-12-14', baseTs + 6, '[1,2,3]');
      ins.run('null_payload', scopeActive, '2026-12-14', baseTs + 7, 'null');
      ins.run('number_payload', scopeActive, '2026-12-14', baseTs + 8, '42');
      ins.run(
        'padded_valid',
        scopeActive,
        '2026-12-14',
        baseTs + 9,
        `  ${JSON.stringify(makeCall('padded_valid', scopeActive, baseTs + 9))}  `
      );
    } finally {
      db.close();
    }

    const partDir = path.join(tmpDir, 'account_ledgers');
    fs.mkdirSync(partDir, { recursive: true });
    const staleFile = path.join(partDir, `${scopeStale}.json`);
    fs.writeFileSync(staleFile, JSON.stringify({ version: 1, calls: {} }), 'utf8');

    collector.resetSqlitePartitionSyncThrottleForTest();
    const res1 = collector.syncSqliteAccountLedgerPartitionsThrottled(
      ledgerPath,
      new Set([scopeActive, 'unattributed'])
    );
    assert.equal(res1.synced, true);
    assert.equal(fs.existsSync(staleFile), false, 'stale acct_*.json file must be pruned');

    const activeJson = JSON.parse(
      fs.readFileSync(path.join(partDir, `${scopeActive}.json`), 'utf8')
    );
    assert.equal(activeJson.callCount, 2);
    assert.deepEqual(Object.keys(activeJson.calls).sort(), ['padded_valid', 'valid_call']);
    assert.equal(Object.hasOwn(activeJson.calls, '__proto__'), false);
    assert.equal(Object.hasOwn(activeJson.calls, 'constructor'), false);
    assert.equal(Object.hasOwn(activeJson.calls, 'prototype'), false);

    const unattrJson = JSON.parse(fs.readFileSync(path.join(partDir, 'unattributed.json'), 'utf8'));
    assert.equal(unattrJson.callCount, 0);
    assert.deepEqual(unattrJson.calls, {});

    const leftoverTmp = fs.readdirSync(partDir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftoverTmp, []);

    const res2 = collector.syncSqliteAccountLedgerPartitionsThrottled(
      ledgerPath,
      new Set([scopeActive])
    );
    assert.equal(res2.synced, false);
    assert.equal(res2.throttled, true);
    assert.deepEqual(res2.scopes, []);

    const res3 = collector.syncSqliteAccountLedgerPartitionsThrottled(
      ledgerPath,
      new Set([scopeActive]),
      { force: true }
    );
    assert.equal(res3.synced, true);
    assert.deepEqual(res3.scopes, [scopeActive]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
