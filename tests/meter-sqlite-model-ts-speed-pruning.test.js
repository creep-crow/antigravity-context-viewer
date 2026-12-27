'use strict';
process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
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

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

test('SQLite schema creates idx_calls_model_ts on new and existing ledgers and EXPLAIN QUERY PLAN uses it', () => {
  const tmpDir = makeTempDir('acv-model-ts-idx-');
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const sqlitePath = storage.getPricingLedgerSqlitePath(ledgerJsonPath);

    // 1. New SQLite ledger gets idx_calls_model_ts automatically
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
        /ON\s+calls\s*\(\s*model_exact_id\s+COLLATE\s+NOCASE\s*,\s*timestamp\s+DESC\s*\)/i
      );

      const eqPlan = db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT call_key, payload FROM calls WHERE model_exact_id = ? COLLATE NOCASE ORDER BY timestamp DESC'
        )
        .all('claude-sonnet-4-5')
        .map((r) => String(r.detail || ''))
        .join(' | ');
      assert.match(eqPlan, /SEARCH calls USING INDEX idx_calls_model_ts \(model_exact_id=\?\)/i);
      assert.doesNotMatch(eqPlan, /\bSCAN calls\b/i);
      assert.doesNotMatch(eqPlan, /USE TEMP B-TREE FOR ORDER BY/i);

      const nullPlan = db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT call_key, payload FROM calls WHERE model_exact_id IS NULL ORDER BY timestamp DESC'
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

    // Opening the existing ledger for writes via ensureSqliteLedgerMigratedSync rebuilds idx_calls_model_ts
    const migRes = storage.ensureSqliteLedgerMigratedSync(ledgerJsonPath, { readOnly: false });
    assert.equal(migRes.ok, true);

    db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const rebuilt = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_model_ts'"
        )
        .get();
      assert.equal(rebuilt?.name, 'idx_calls_model_ts');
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

test('20,000-row hot ledger benchmark: bounded indexed lookup avoids full-table scan and meets latency target', () => {
  const tmpDir = makeTempDir('acv-speed-prune-20k-');
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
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

    // 1. Compare bounded indexed lookup vs full-table scan
    const boundedSamplesMs = [];
    let boundedScanned = 0;
    for (let run = 0; run < 5; run++) {
      let seenSpeed = 0;
      const t0 = performance.now();
      const res = storage.forEachSqliteLedgerRecentHotCallsByModelsSync(
        ledgerJsonPath,
        ['model-bench-0'],
        { includeNullModelExactId: true },
        (rec) => {
          if (rec.durationSec != null || rec.tps != null) {
            seenSpeed += 1;
            if (seenSpeed >= 201) return false;
          } else if (rec.speedArchive && seenSpeed >= 200) {
            return false;
          }
          return true;
        }
      );
      boundedSamplesMs.push(performance.now() - t0);
      assert.equal(res.ok, true);
      boundedScanned = res.scanned;
    }

    const fullSamplesMs = [];
    let fullScanned = 0;
    for (let run = 0; run < 3; run++) {
      const t0 = performance.now();
      const res = storage.forEachSqliteLedgerHotCallsSync(ledgerJsonPath, () => {});
      fullSamplesMs.push(performance.now() - t0);
      assert.equal(res.ok, true);
      fullScanned = res.scanned;
    }

    const boundedMedianMs = median(boundedSamplesMs);
    const fullMedianMs = median(fullSamplesMs);

    assert.equal(fullScanned, totalRows);
    assert.ok(boundedScanned <= 205, `Expected bounded scan <= 205 rows, got ${boundedScanned}`);
    assert.ok(
      boundedMedianMs < 15,
      `Expected bounded lookup median < 15ms (target <5ms), got ${boundedMedianMs.toFixed(2)}ms`
    );
    assert.ok(
      fullMedianMs > boundedMedianMs * 5,
      `Expected >5x speedup over full scan (bounded=${boundedMedianMs.toFixed(2)}ms, full=${fullMedianMs.toFixed(2)}ms)`
    );

    // 2. Compare end-to-end recordModelCalls latency (with speed vs without speed)
    // Warm up throttled partition sync once before measuring steady-state write latency.
    const warmupRes = collector.recordModelCalls(
      [
        makeCall({
          callId: 'live_warmup',
          cascadeId: '22222222-2222-4222-8222-000000000000',
          stepIndex: 1,
          model: 'Model-Bench-0',
          modelExactId: 'Model-Bench-0',
          timestamp: baseTs + (totalRows + 50) * 1000
        })
      ],
      { agDir: tmpDir, useSqlite: true, partitionSyncThrottleMs: 600000 }
    );
    assert.equal(warmupRes.ok, true, warmupRes.error);

    const nonSpeedLatencies = [];
    const speedLatencies = [];
    for (let i = 0; i < 5; i++) {
      const tsBase = baseTs + (totalRows + 100 + i * 2) * 1000;
      const tNoSpeed = performance.now();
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
      nonSpeedLatencies.push(performance.now() - tNoSpeed);
      assert.equal(rNoSpeed.ok, true, rNoSpeed.error);

      const tSpeed = performance.now();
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
      speedLatencies.push(performance.now() - tSpeed);
      assert.equal(rSpeed.ok, true, rSpeed.error);
    }

    const noSpeedMedian = median(nonSpeedLatencies);
    const speedMedian = median(speedLatencies);
    // Speed write should stay close to non-speed write (well below full-scan overhead)
    assert.ok(
      speedMedian < noSpeedMedian + fullMedianMs * 0.4,
      `Expected speed recordModelCalls (${speedMedian.toFixed(2)}ms) to avoid full-scan overhead (noSpeed=${noSpeedMedian.toFixed(2)}ms, fullScan=${fullMedianMs.toFixed(2)}ms)`
    );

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
