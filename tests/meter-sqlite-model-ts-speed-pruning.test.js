'use strict';
process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const storage = require('../lib/meter-storage');
const collector = require('../lib/meter-collector');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCall(overrides = {}) {
  const callId = overrides.callId || 'call-1';
  const ts = overrides.timestamp ?? 1766620800000;
  return {
    callId,
    responseId: overrides.responseId || callId,
    cascadeId: overrides.cascadeId || '11111111-1111-4111-8111-111111111111',
    stepIndex: overrides.stepIndex ?? 1,
    source: overrides.source || 'desktop',
    model: 'model' in overrides ? overrides.model : 'claude-sonnet-4-5',
    ...('modelExactId' in overrides
      ? overrides.modelExactId !== undefined
        ? { modelExactId: overrides.modelExactId }
        : {}
      : { modelExactId: 'claude-sonnet-4-5' }),
    inputTokens: overrides.inputTokens ?? 100,
    outputTokens: overrides.outputTokens ?? 50,
    totalTokens: overrides.totalTokens ?? 150,
    status: overrides.status || 'final',
    date: overrides.date || '2026-12-25',
    timestamp: ts,
    ...overrides
  };
}

function makeSpeedCall(overrides = {}) {
  return makeCall({
    durationSec: 2.5,
    ttftSec: 0.4,
    streamingSec: 2.1,
    tps: 35,
    streamingTps: 42,
    origin: 'live_stream',
    ...overrides
  });
}

function normalizePruneSnapshot(callsMap) {
  const out = {};
  for (const k of Object.keys(callsMap || {}).sort()) {
    const rec = callsMap[k];
    out[k] = {
      durationSec: rec.durationSec,
      ttftSec: rec.ttftSec,
      streamingSec: rec.streamingSec,
      tps: rec.tps,
      streamingTps: rec.streamingTps,
      origin: rec.origin,
      speedArchive: rec.speedArchive || null
    };
  }
  return out;
}

test('SQLite schema creates idx_calls_model_ts on new and existing ledgers, upgrades legacy 2-col index, reports upgrade failures, and EXPLAIN QUERY PLAN uses it', () => {
  const tmpDir = makeTempDir('acv-model-ts-idx-');
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const sqlitePath = storage.getPricingLedgerSqlitePath(ledgerJsonPath);

    // 1. New SQLite ledger gets 3-column idx_calls_model_ts automatically
    const writeRes = storage.upsertSqliteLedgerCallsSync(ledgerJsonPath, {
      upserts: [
        {
          key: 'c1',
          value: makeSpeedCall({
            callId: 'c1',
            modelExactId: 'Claude-Sonnet-4-5',
            timestamp: 1766620801000
          })
        }
      ]
    });
    assert.equal(writeRes.ok, true);

    let db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const idxRow = db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_model_ts'"
        )
        .get();
      assert.equal(idxRow?.name, 'idx_calls_model_ts');
      assert.match(
        String(idxRow?.sql || ''),
        /ON\s+calls\s*\(\s*model_exact_id\s+COLLATE\s+NOCASE\s*,\s*timestamp\s+DESC\s*,\s*call_key\s+DESC\s*\)/i
      );

      const eqPlan = db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT call_key, payload FROM calls WHERE model_exact_id = ? COLLATE NOCASE ORDER BY timestamp DESC, call_key DESC'
        )
        .all('claude-sonnet-4-5')
        .map((r) => String(r.detail || ''))
        .join(' | ');
      assert.match(eqPlan, /SEARCH calls USING INDEX idx_calls_model_ts \(model_exact_id=\?\)/i);
      assert.doesNotMatch(eqPlan, /\bSCAN calls\b/i);
      assert.doesNotMatch(eqPlan, /USE TEMP B-TREE FOR ORDER BY/i);

      const nullPlan = db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT call_key, payload FROM calls WHERE model_exact_id IS NULL ORDER BY timestamp DESC, call_key DESC'
        )
        .all()
        .map((r) => String(r.detail || ''))
        .join(' | ');
      assert.match(nullPlan, /SEARCH calls USING INDEX idx_calls_model_ts \(model_exact_id=\?\)/i);
      assert.doesNotMatch(nullPlan, /\bSCAN calls\b/i);
      assert.doesNotMatch(nullPlan, /USE TEMP B-TREE FOR ORDER BY/i);
    } finally {
      db.close();
    }

    // 2. Simulate an existing pre-upgrade SQLite ledger without idx_calls_model_ts
    db = new DatabaseSync(sqlitePath);
    try {
      db.exec('DROP INDEX idx_calls_model_ts');
      const dropped = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_model_ts'"
        )
        .get();
      assert.equal(dropped, undefined);
    } finally {
      db.close();
    }

    // 2a. Schema upgrade failure (e.g., SQLITE_READONLY / SQLITE_FULL) must NOT be swallowed as ok:true
    class ReadonlyUpgradeDatabaseSync extends DatabaseSync {
      constructor(dbPath, opts) {
        if (opts !== undefined) super(dbPath, opts);
        else super(dbPath);
        this._isReadOnly = Boolean(opts && opts.readOnly);
      }
      exec(sql) {
        if (
          !this._isReadOnly &&
          /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_calls_model_ts/i.test(sql)
        ) {
          const err = new Error('attempt to write a readonly database');
          err.code = 'ERR_SQLITE_ERROR';
          err.errcode = 8;
          throw err;
        }
        return super.exec(sql);
      }
    }
    const failUpgradeRes = storage.ensureSqliteLedgerMigratedSync(ledgerJsonPath, {
      readOnly: false,
      DatabaseSync: ReadonlyUpgradeDatabaseSync,
      maxBusyAttempts: 1
    });
    assert.equal(failUpgradeRes.ok, false);
    assert.equal(failUpgradeRes.schemaUpgradeFailed, true);
    assert.equal(failUpgradeRes.reason, 'schema_upgrade_failed');
    assert.match(String(failUpgradeRes.error || ''), /readonly/i);

    // 2b. Opening the existing ledger for writes via ensureSqliteLedgerMigratedSync rebuilds idx_calls_model_ts
    const migRes = storage.ensureSqliteLedgerMigratedSync(ledgerJsonPath, { readOnly: false });
    assert.equal(migRes.ok, true);
    assert.equal(migRes.schemaUpgraded, true);

    db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const rebuilt = db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_model_ts'"
        )
        .get();
      assert.equal(rebuilt?.name, 'idx_calls_model_ts');
      assert.match(String(rebuilt?.sql || ''), /\bcall_key\s+DESC\b/i);
    } finally {
      db.close();
    }

    // 3. Legacy 2-column idx_calls_model_ts (without call_key) is upgraded to 3-column index
    db = new DatabaseSync(sqlitePath);
    try {
      db.exec('DROP INDEX idx_calls_model_ts');
      db.exec(
        'CREATE INDEX idx_calls_model_ts ON calls(model_exact_id COLLATE NOCASE, timestamp DESC)'
      );
    } finally {
      db.close();
    }
    const rebuildLegacyRes = storage.ensureSqliteLedgerMigratedSync(ledgerJsonPath, {
      readOnly: false
    });
    assert.equal(rebuildLegacyRes.ok, true);
    assert.equal(rebuildLegacyRes.schemaUpgraded, true);
    db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const upgraded = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_model_ts'"
        )
        .get();
      assert.match(String(upgraded?.sql || ''), /\bcall_key\s+DESC\b/i);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SQLite bounded speed pruning matches full-scan JSON pruning across single-model, multi-model, mixed-case, interleaved non-speed, and null model_exact_id batches', () => {
  const sqlDir = makeTempDir('acv-speed-parity-sql-');
  const jsonDir = makeTempDir('acv-speed-parity-json-');
  try {
    const scopeA = 'acct_1111222233334444';
    const scopeB = 'acct_aaaa5555bbbb6666';
    const baseTs = 1766620800000;

    // Sequence of batches covering:
    // - mixed-case modelExactId for model A (limit = 3)
    // - interleaved non-speed calls between speed-bearing calls
    // - second model B (multi-model batch)
    // - calls with null model_exact_id column resolved via resolveStableModelId (modelId only)
    const batches = [
      [
        makeSpeedCall({
          callId: 'a-1',
          modelExactId: 'Claude-Sonnet-4-5',
          model: 'Claude-Sonnet-4-5',
          timestamp: baseTs + 1000,
          tps: 21,
          durationSec: 1.1,
          ttftSec: 0.2,
          streamingSec: 0.9,
          streamingTps: 24,
          origin: 'origin-a1',
          accountScopeKey: scopeA,
          accountAttributionConfidence: 'explicit_account_email',
          accountEmail: 'a@example.com'
        }),
        makeCall({
          callId: 'a-nonspeed-1',
          modelExactId: 'CLAUDE-SONNET-4-5',
          model: 'CLAUDE-SONNET-4-5',
          timestamp: baseTs + 1500
        }),
        makeSpeedCall({
          callId: 'a-2',
          modelExactId: 'CLAUDE-SONNET-4-5',
          model: 'CLAUDE-SONNET-4-5',
          timestamp: baseTs + 2000,
          tps: 22,
          durationSec: 1.2,
          origin: 'origin-a2',
          accountScopeKey: scopeB,
          accountAttributionConfidence: 'explicit_account_email',
          accountEmail: 'b@example.com'
        }),
        makeSpeedCall({
          callId: 'b-1',
          modelExactId: 'Gemini-3-Pro',
          model: 'Gemini-3-Pro',
          timestamp: baseTs + 2100,
          tps: 41
        })
      ],
      [
        makeCall({
          callId: 'a-nonspeed-2',
          modelExactId: 'claude-sonnet-4-5',
          model: 'claude-sonnet-4-5',
          timestamp: baseTs + 2500
        }),
        makeSpeedCall({
          callId: 'a-3',
          modelExactId: 'claude-sonnet-4-5',
          model: 'claude-sonnet-4-5',
          timestamp: baseTs + 3000,
          tps: 23,
          durationSec: 1.3
        }),
        makeSpeedCall({
          callId: 'b-2',
          modelExactId: 'GEMINI-3-PRO',
          model: 'GEMINI-3-PRO',
          timestamp: baseTs + 3100,
          tps: 42
        }),
        makeSpeedCall({
          callId: 'null-col-1',
          modelExactId: undefined,
          model: '',
          modelId: 'stable-only-model',
          timestamp: baseTs + 1000,
          tps: 51,
          durationSec: 2.1,
          origin: 'null-origin-1'
        }),
        makeSpeedCall({
          callId: 'null-col-2',
          modelExactId: undefined,
          model: '',
          modelId: 'STABLE-ONLY-MODEL',
          timestamp: baseTs + 2000,
          tps: 52,
          durationSec: 2.2
        }),
        makeSpeedCall({
          callId: 'null-col-3',
          modelExactId: undefined,
          model: '',
          modelId: 'stable-only-model',
          timestamp: baseTs + 3000,
          tps: 53,
          durationSec: 2.3
        })
      ],
      [
        makeCall({
          callId: 'a-nonspeed-3',
          modelExactId: 'Claude-SONNET-4-5',
          model: 'Claude-SONNET-4-5',
          timestamp: baseTs + 3500
        }),
        makeSpeedCall({
          callId: 'a-4',
          modelExactId: 'Claude-SONNET-4-5',
          model: 'Claude-SONNET-4-5',
          timestamp: baseTs + 4000,
          tps: 24,
          durationSec: 1.4
        }),
        makeSpeedCall({
          callId: 'a-5',
          modelExactId: 'claude-sonnet-4-5',
          model: 'claude-sonnet-4-5',
          timestamp: baseTs + 5000,
          tps: 25,
          durationSec: 1.5
        }),
        makeSpeedCall({
          callId: 'b-3',
          modelExactId: 'gemini-3-pro',
          model: 'gemini-3-pro',
          timestamp: baseTs + 4100,
          tps: 43
        }),
        makeSpeedCall({
          callId: 'b-4',
          modelExactId: 'Gemini-3-PRO',
          model: 'Gemini-3-PRO',
          timestamp: baseTs + 5100,
          tps: 44
        }),
        makeSpeedCall({
          callId: 'null-col-4',
          modelExactId: undefined,
          model: '',
          modelId: 'Stable-Only-Model',
          timestamp: baseTs + 4000,
          tps: 54,
          durationSec: 2.4
        })
      ]
    ];

    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      const sqlRes = collector.recordModelCalls(batch, {
        agDir: sqlDir,
        useSqlite: true,
        maxSpeedSamplesPerModel: 3,
        partitionSyncThrottleMs: i === batches.length - 1 ? 0 : 60000
      });
      const jsonRes = collector.recordModelCalls(batch, {
        agDir: jsonDir,
        disableSqlite: true,
        maxSpeedSamplesPerModel: 3
      });
      assert.equal(sqlRes.ok, true, sqlRes.error);
      assert.equal(jsonRes.ok, true, jsonRes.error);
    }

    const sqlLedger = collector.loadPricingLedger(sqlDir, { useSqlite: true });
    const jsonLedger = collector.loadPricingLedger(jsonDir, { disableSqlite: true });

    assert.deepEqual(
      normalizePruneSnapshot(sqlLedger.calls),
      normalizePruneSnapshot(jsonLedger.calls)
    );

    // Explicit assertions on evicted fields & speedArchive
    assert.equal(sqlLedger.calls['a-1'].tps, undefined);
    assert.equal(sqlLedger.calls['a-1'].durationSec, undefined);
    assert.equal(sqlLedger.calls['a-1'].ttftSec, undefined);
    assert.equal(sqlLedger.calls['a-1'].streamingSec, undefined);
    assert.equal(sqlLedger.calls['a-1'].streamingTps, undefined);
    assert.equal(sqlLedger.calls['a-1'].origin, undefined);
    assert.deepEqual(sqlLedger.calls['a-1'].speedArchive, {
      durationSec: 1.1,
      ttftSec: 0.2,
      streamingSec: 0.9,
      tps: 21,
      streamingTps: 24,
      origin: 'origin-a1'
    });
    assert.equal(sqlLedger.calls['a-2'].tps, undefined);
    assert.equal(sqlLedger.calls['a-2'].speedArchive.tps, 22);
    assert.equal(sqlLedger.calls['a-3'].tps, 23);
    assert.equal(sqlLedger.calls['a-4'].tps, 24);
    assert.equal(sqlLedger.calls['a-5'].tps, 25);

    assert.equal(sqlLedger.calls['b-1'].tps, undefined);
    assert.equal(sqlLedger.calls['b-1'].speedArchive.tps, 41);
    assert.equal(sqlLedger.calls['b-4'].tps, 44);

    assert.equal(sqlLedger.calls['null-col-1'].tps, undefined);
    assert.equal(sqlLedger.calls['null-col-1'].speedArchive.tps, 51);
    assert.equal(sqlLedger.calls['null-col-1'].speedArchive.origin, 'null-origin-1');
    assert.equal(sqlLedger.calls['null-col-4'].tps, 54);
  } finally {
    fs.rmSync(sqlDir, { recursive: true, force: true });
    fs.rmSync(jsonDir, { recursive: true, force: true });
  }
});

test('regression: interleaved speedArchive rows, lowered maxSpeedSamplesPerModel, backfill, model aliases, and equal-timestamp tie-breaking preserve exact pruning parity', () => {
  const sqlDir = makeTempDir('acv-speed-reg-sql-');
  const jsonDir = makeTempDir('acv-speed-reg-json-');
  try {
    const baseTs = 1766620800000;
    const sqlLedgerPath = path.join(sqlDir, 'pricing_ledger_v1.json');
    const jsonLedgerPath = path.join(jsonDir, 'pricing_ledger_v1.json');

    // 1. Interleaved speedArchive: [5000:speed, 4000:speed, 3000:speedArchive, 2000:speed]
    //    seeded directly via writeSqliteLedgerAllSync (simulating external sync / upsert / clock skew)
    const interleavedSeed = {
      'inter-5000': makeSpeedCall({
        callId: 'inter-5000',
        modelExactId: 'inter-model',
        model: 'inter-model',
        timestamp: baseTs + 5000,
        tps: 50
      }),
      'inter-4000': makeSpeedCall({
        callId: 'inter-4000',
        modelExactId: 'inter-model',
        model: 'inter-model',
        timestamp: baseTs + 4000,
        tps: 40
      }),
      'inter-3000-arch': makeCall({
        callId: 'inter-3000-arch',
        modelExactId: 'inter-model',
        model: 'inter-model',
        timestamp: baseTs + 3000,
        speedArchive: { durationSec: 2.0, tps: 30 }
      }),
      'inter-2000': makeSpeedCall({
        callId: 'inter-2000',
        modelExactId: 'inter-model',
        model: 'inter-model',
        timestamp: baseTs + 2000,
        tps: 20
      })
    };
    assert.equal(
      storage.writeSqliteLedgerAllSync(sqlLedgerPath, {
        version: '1.0.0',
        updatedAt: new Date(baseTs + 5000).toISOString(),
        calls: interleavedSeed
      }).ok,
      true
    );
    fs.writeFileSync(
      jsonLedgerPath,
      JSON.stringify({
        version: '1.0.0',
        updatedAt: new Date(baseTs + 5000).toISOString(),
        calls: interleavedSeed
      })
    );

    // Incoming 6000:speed with limit=3 must NOT stop at 3000:speedArchive and must prune 2000:speed
    const incoming6000 = [
      makeSpeedCall({
        callId: 'inter-6000',
        modelExactId: 'inter-model',
        model: 'inter-model',
        timestamp: baseTs + 6000,
        tps: 60
      })
    ];
    assert.equal(
      collector.recordModelCalls(incoming6000, {
        agDir: sqlDir,
        useSqlite: true,
        maxSpeedSamplesPerModel: 3
      }).ok,
      true
    );
    assert.equal(
      collector.recordModelCalls(incoming6000, {
        agDir: jsonDir,
        disableSqlite: true,
        maxSpeedSamplesPerModel: 3
      }).ok,
      true
    );

    let sqlLedger = collector.loadPricingLedger(sqlDir, { useSqlite: true });
    let jsonLedger = collector.loadPricingLedger(jsonDir, { disableSqlite: true });
    assert.deepEqual(
      normalizePruneSnapshot(sqlLedger.calls),
      normalizePruneSnapshot(jsonLedger.calls)
    );
    assert.equal(sqlLedger.calls['inter-2000'].tps, undefined);
    assert.equal(sqlLedger.calls['inter-2000'].speedArchive.tps, 20);
    assert.equal(sqlLedger.calls['inter-4000'].tps, 40);
    assert.equal(sqlLedger.calls['inter-5000'].tps, 50);
    assert.equal(sqlLedger.calls['inter-6000'].tps, 60);

    // 2. Backfill record arriving after monotonic state is established (limit=3)
    const backfillBatch = [
      makeSpeedCall({
        callId: 'inter-1500-backfill',
        modelExactId: 'inter-model',
        model: 'inter-model',
        timestamp: baseTs + 1500,
        tps: 15
      })
    ];
    assert.equal(
      collector.recordModelCalls(backfillBatch, {
        agDir: sqlDir,
        useSqlite: true,
        maxSpeedSamplesPerModel: 3
      }).ok,
      true
    );
    assert.equal(
      collector.recordModelCalls(backfillBatch, {
        agDir: jsonDir,
        disableSqlite: true,
        maxSpeedSamplesPerModel: 3
      }).ok,
      true
    );
    sqlLedger = collector.loadPricingLedger(sqlDir, { useSqlite: true });
    jsonLedger = collector.loadPricingLedger(jsonDir, { disableSqlite: true });
    assert.deepEqual(
      normalizePruneSnapshot(sqlLedger.calls),
      normalizePruneSnapshot(jsonLedger.calls)
    );
    assert.equal(sqlLedger.calls['inter-1500-backfill'].tps, undefined);
    assert.equal(sqlLedger.calls['inter-1500-backfill'].speedArchive.tps, 15);

    // 3. Lowering maxSpeedSamplesPerModel (from 5 down to 2)
    const lowerSeedBatch = [1, 2, 3, 4, 5].map((n) =>
      makeSpeedCall({
        callId: `lower-${n}`,
        modelExactId: 'lower-model',
        model: 'lower-model',
        timestamp: baseTs + n * 1000,
        tps: 10 + n
      })
    );
    assert.equal(
      collector.recordModelCalls(lowerSeedBatch, {
        agDir: sqlDir,
        useSqlite: true,
        maxSpeedSamplesPerModel: 5
      }).ok,
      true
    );
    assert.equal(
      collector.recordModelCalls(lowerSeedBatch, {
        agDir: jsonDir,
        disableSqlite: true,
        maxSpeedSamplesPerModel: 5
      }).ok,
      true
    );

    const lowerTriggerBatch = [
      makeSpeedCall({
        callId: 'lower-6',
        modelExactId: 'lower-model',
        model: 'lower-model',
        timestamp: baseTs + 6000,
        tps: 16
      })
    ];
    assert.equal(
      collector.recordModelCalls(lowerTriggerBatch, {
        agDir: sqlDir,
        useSqlite: true,
        maxSpeedSamplesPerModel: 2
      }).ok,
      true
    );
    assert.equal(
      collector.recordModelCalls(lowerTriggerBatch, {
        agDir: jsonDir,
        disableSqlite: true,
        maxSpeedSamplesPerModel: 2
      }).ok,
      true
    );
    sqlLedger = collector.loadPricingLedger(sqlDir, { useSqlite: true });
    jsonLedger = collector.loadPricingLedger(jsonDir, { disableSqlite: true });
    assert.deepEqual(
      normalizePruneSnapshot(sqlLedger.calls),
      normalizePruneSnapshot(jsonLedger.calls)
    );
    for (const oldKey of ['lower-1', 'lower-2', 'lower-3', 'lower-4']) {
      assert.equal(sqlLedger.calls[oldKey].tps, undefined);
      assert.ok(sqlLedger.calls[oldKey].speedArchive);
    }
    assert.equal(sqlLedger.calls['lower-5'].tps, 15);
    assert.equal(sqlLedger.calls['lower-6'].tps, 16);

    // 4. Model alias mismatch: old records stored under model_exact_id='legacy-alias'
    //    (with modelId='canon-a' so resolveStableModelId -> 'canon-a'), new write has
    //    modelExactId='canon-a', model=''
    const aliasOldBatch = [
      makeSpeedCall({
        callId: 'alias-1',
        modelExactId: undefined,
        model: 'legacy-alias',
        modelId: 'canon-a',
        timestamp: baseTs + 1000,
        tps: 71
      }),
      makeSpeedCall({
        callId: 'alias-2',
        modelExactId: undefined,
        model: 'legacy-alias',
        modelId: 'canon-a',
        timestamp: baseTs + 2000,
        tps: 72
      })
    ];
    assert.equal(
      collector.recordModelCalls(aliasOldBatch, {
        agDir: sqlDir,
        useSqlite: true,
        maxSpeedSamplesPerModel: 2
      }).ok,
      true
    );
    assert.equal(
      collector.recordModelCalls(aliasOldBatch, {
        agDir: jsonDir,
        disableSqlite: true,
        maxSpeedSamplesPerModel: 2
      }).ok,
      true
    );

    const aliasNewBatch = [
      makeSpeedCall({
        callId: 'alias-3',
        modelExactId: 'canon-a',
        model: '',
        timestamp: baseTs + 3000,
        tps: 73
      })
    ];
    assert.equal(
      collector.recordModelCalls(aliasNewBatch, {
        agDir: sqlDir,
        useSqlite: true,
        maxSpeedSamplesPerModel: 2
      }).ok,
      true
    );
    assert.equal(
      collector.recordModelCalls(aliasNewBatch, {
        agDir: jsonDir,
        disableSqlite: true,
        maxSpeedSamplesPerModel: 2
      }).ok,
      true
    );
    sqlLedger = collector.loadPricingLedger(sqlDir, { useSqlite: true });
    jsonLedger = collector.loadPricingLedger(jsonDir, { disableSqlite: true });
    assert.deepEqual(
      normalizePruneSnapshot(sqlLedger.calls),
      normalizePruneSnapshot(jsonLedger.calls)
    );
    assert.equal(sqlLedger.calls['alias-1'].tps, undefined);
    assert.equal(sqlLedger.calls['alias-1'].speedArchive.tps, 71);
    assert.equal(sqlLedger.calls['alias-2'].tps, 72);
    assert.equal(sqlLedger.calls['alias-3'].tps, 73);

    // 5. Same-timestamp deterministic ordering (call_key DESC tie-breaker)
    const tieTs = baseTs + 9000;
    const tieBatch = [
      makeSpeedCall({
        callId: 'tie-a',
        modelExactId: 'tie-model',
        model: 'tie-model',
        timestamp: tieTs,
        tps: 81
      }),
      makeSpeedCall({
        callId: 'tie-c',
        modelExactId: 'tie-model',
        model: 'tie-model',
        timestamp: tieTs,
        tps: 83
      }),
      makeSpeedCall({
        callId: 'tie-b',
        modelExactId: 'tie-model',
        model: 'tie-model',
        timestamp: tieTs,
        tps: 82
      }),
      makeSpeedCall({
        callId: 'tie-d',
        modelExactId: 'tie-model',
        model: 'tie-model',
        timestamp: tieTs,
        tps: 84
      })
    ];
    assert.equal(
      collector.recordModelCalls(tieBatch, {
        agDir: sqlDir,
        useSqlite: true,
        maxSpeedSamplesPerModel: 2
      }).ok,
      true
    );
    assert.equal(
      collector.recordModelCalls(tieBatch, {
        agDir: jsonDir,
        disableSqlite: true,
        maxSpeedSamplesPerModel: 2
      }).ok,
      true
    );
    sqlLedger = collector.loadPricingLedger(sqlDir, { useSqlite: true });
    jsonLedger = collector.loadPricingLedger(jsonDir, { disableSqlite: true });
    assert.deepEqual(
      normalizePruneSnapshot(sqlLedger.calls),
      normalizePruneSnapshot(jsonLedger.calls)
    );
    // call_key DESC keeps tie-d and tie-c, prunes tie-b and tie-a
    assert.equal(sqlLedger.calls['tie-d'].tps, 84);
    assert.equal(sqlLedger.calls['tie-c'].tps, 83);
    assert.equal(sqlLedger.calls['tie-b'].tps, undefined);
    assert.equal(sqlLedger.calls['tie-a'].tps, undefined);
  } finally {
    fs.rmSync(sqlDir, { recursive: true, force: true });
    fs.rmSync(jsonDir, { recursive: true, force: true });
  }
});

test('20,000-row hot ledger regression: bounded indexed lookup uses idx_calls_model_ts and avoids full-table scan', () => {
  const tmpDir = makeTempDir('acv-speed-prune-20k-');
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const sqlitePath = storage.getPricingLedgerSqlitePath(ledgerJsonPath);
    const totalRows = 20000;
    const modelCount = 10;
    const baseTs = 1766000000000;
    const calls = {};
    for (let i = 0; i < totalRows; i++) {
      const mIdx = i % modelCount;
      const rankInModel = Math.floor(i / modelCount);
      const isRecentSpeed = rankInModel >= totalRows / modelCount - 200;
      const modelId = `Model-Bench-${mIdx}`;
      const callId = `bench_${String(i).padStart(5, '0')}`;
      calls[callId] = isRecentSpeed
        ? makeSpeedCall({
            callId,
            cascadeId: `11111111-1111-4111-8111-${String(Math.floor(i / 20)).padStart(12, '0')}`,
            stepIndex: (i % 20) + 1,
            model: modelId,
            modelExactId: i % 2 === 0 ? modelId : modelId.toLowerCase(),
            timestamp: baseTs + i * 1000,
            tps: 30 + (i % 15)
          })
        : makeCall({
            callId,
            cascadeId: `11111111-1111-4111-8111-${String(Math.floor(i / 20)).padStart(12, '0')}`,
            stepIndex: (i % 20) + 1,
            model: modelId,
            modelExactId: modelId,
            timestamp: baseTs + i * 1000,
            speedArchive: {
              durationSec: 2.0,
              tps: 28
            }
          });
    }

    const writeRes = storage.writeSqliteLedgerAllSync(ledgerJsonPath, {
      version: '1.0.0',
      updatedAt: new Date(baseTs + totalRows * 1000).toISOString(),
      calls
    });
    assert.equal(writeRes.ok, true);

    // 1. Verify EXPLAIN QUERY PLAN on 20,000-row table uses idx_calls_model_ts without temp B-tree
    const db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const plan = db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT call_key, payload FROM calls WHERE model_exact_id = ? COLLATE NOCASE ORDER BY timestamp DESC, call_key DESC'
        )
        .all('model-bench-0')
        .map((r) => String(r.detail || ''))
        .join(' | ');
      assert.match(plan, /SEARCH calls USING INDEX idx_calls_model_ts \(model_exact_id=\?\)/i);
      assert.doesNotMatch(plan, /\bSCAN calls\b/i);
      assert.doesNotMatch(plan, /USE TEMP B-TREE FOR ORDER BY/i);
    } finally {
      db.close();
    }

    // 2. Compare scanned row counts: bounded indexed lookup vs full-table scan
    let seenSpeed = 0;
    const boundedRes = storage.forEachSqliteLedgerRecentHotCallsByModelsSync(
      ledgerJsonPath,
      ['model-bench-0'],
      { includeNullModelExactId: true },
      (rec) => {
        if (rec.durationSec != null || rec.tps != null) {
          seenSpeed += 1;
          if (seenSpeed >= 200) return false;
        }
        return true;
      }
    );
    assert.equal(boundedRes.ok, true);
    const fullRes = storage.forEachSqliteLedgerHotCallsSync(ledgerJsonPath, () => {});
    assert.equal(fullRes.ok, true);
    assert.equal(fullRes.scanned, totalRows);
    assert.ok(
      boundedRes.scanned <= 205,
      `Expected bounded scan <= 205 rows, got ${boundedRes.scanned}`
    );

    // 3. Steady-state recordModelCalls establishes speed_pruned_state and preserves exact 200 active samples
    for (let i = 0; i < 3; i++) {
      const tsBase = baseTs + (totalRows + 100 + i * 2) * 1000;
      const rNoSpeed = collector.recordModelCalls(
        [
          makeCall({
            callId: `live_nospeed_${i}`,
            cascadeId: `22222222-2222-4222-8222-${String(i + 1).padStart(12, '0')}`,
            stepIndex: 1,
            model: 'Model-Bench-0',
            modelExactId: 'Model-Bench-0',
            timestamp: tsBase
          })
        ],
        { agDir: tmpDir, useSqlite: true, partitionSyncThrottleMs: 600000 }
      );
      assert.equal(rNoSpeed.ok, true, rNoSpeed.error);

      const rSpeed = collector.recordModelCalls(
        [
          makeSpeedCall({
            callId: `live_speed_${i}`,
            cascadeId: `33333333-3333-4333-8333-${String(i + 1).padStart(12, '0')}`,
            stepIndex: 1,
            model: 'Model-Bench-0',
            modelExactId: 'MODEL-BENCH-0',
            timestamp: tsBase + 1000,
            tps: 50 + i
          })
        ],
        { agDir: tmpDir, useSqlite: true, partitionSyncThrottleMs: 600000 }
      );
      assert.equal(rSpeed.ok, true, rSpeed.error);
    }

    // Verify monotonic pruned state was persisted in ledger_meta for model-bench-0
    const metaDb = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const stateRow = metaDb
        .prepare('SELECT value FROM ledger_meta WHERE key = ?')
        .get('speed_pruned_state');
      const stateObj = JSON.parse(String(stateRow?.value || '{}'));
      assert.equal(stateObj['model-bench-0'], 200);
    } finally {
      metaDb.close();
    }

    // Confirm Model-Bench-0 remains pruned to exactly 200 active speed samples
    let activeSpeedCount = 0;
    const checkRes = storage.forEachSqliteLedgerRecentHotCallsByModelsSync(
      ledgerJsonPath,
      ['model-bench-0'],
      (rec) => {
        if (
          rec.durationSec != null ||
          rec.tps != null ||
          rec.ttftSec != null ||
          rec.streamingSec != null
        ) {
          activeSpeedCount += 1;
        }
        return true;
      }
    );
    assert.equal(checkRes.ok, true);
    assert.equal(activeSpeedCount, 200);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
