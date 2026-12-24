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
const cliMonitor = require(path.join(ROOT_DIR, 'lib', 'meter-cli-monitor'));

test('Round 3-1: SQLite 热库+冷归档流式融合核算账号 API Value，冷归档后累计等值美元与 cacheCreationTokens 零缩水', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v1027-sqlcold-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const oldMs = nowMs - 45 * 86400 * 1000;
    const recentMs = nowMs - 2 * 3600 * 1000;

    const writeRes = storage.writeSqliteLedgerAllSync(ledgerJsonPath, {
      version: '1.0.0',
      updatedAt: new Date(nowMs).toISOString(),
      calls: {
        call_old_45d: {
          callId: 'call_old_45d',
          accountScopeKey: 'cold@example.com',
          model: 'claude-opus-5-5',
          inputTokens: 1_000_000,
          cacheCreationInputTokens: 2_000_000,
          cacheReadTokens: 10_000_000,
          outputTokens: 500_000,
          date: '2026-10-30',
          timestampMs: oldMs
        },
        call_recent_2h: {
          callId: 'call_recent_2h',
          accountScopeKey: 'cold@example.com',
          model: 'gemini-4-neon',
          inputTokens: 1_000_000,
          cacheReadTokens: 2_000_000,
          outputTokens: 100_000,
          date: '2026-12-14',
          timestampMs: recentMs
        }
      }
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.written, 2);

    const accounts = [{
      accountScopeKey: 'cold@example.com',
      email: 'cold@example.com',
      quotaSnapshot: {
        pools: [{
          poolKey: 'shared_gemini_main',
          buckets: [{ windowKey: 'weekly', remainingFraction: 0.9, resetAtMs: nowMs + 5 * 86400 * 1000 }]
        }]
      }
    }];

    const beforeSummary = collector.computeAccountApiUsageSummary(accounts, { stateDir: tmpDir, nowMs });
    assert.equal(beforeSummary['cold@example.com'].totalApiCostUsd, 30.8);
    assert.equal(beforeSummary['cold@example.com'].rolling7dApiCostUsd, 4.8);
    assert.equal(beforeSummary['cold@example.com'].tokenBreakdown.cacheCreationTokens, 2_000_000);

    const archRes = collector.archiveColdPricingLedger(tmpDir, { retentionDays: 30, nowMs });
    assert.equal(archRes.ok, true);
    assert.equal(archRes.archivedCount, 1);
    assert.equal(archRes.remainingCount, 1);

    const hotOnly = storage.readSqliteLedgerAllSync(ledgerJsonPath);
    const coldOnly = storage.readSqliteColdArchiveAllSync(ledgerJsonPath);
    assert.equal(Object.keys(hotOnly.calls).length, 1);
    assert.equal(Object.keys(coldOnly.calls).length, 1);

    const afterSummary = collector.computeAccountApiUsageSummary(accounts, { stateDir: tmpDir, nowMs: nowMs + 60000 });
    assert.equal(afterSummary['cold@example.com'].totalApiCostUsd, 30.8, '冷归档后累计 API 价值必须热冷合并零缩水');
    assert.equal(afterSummary['cold@example.com'].equivalentApiSpendUsd, 30.8);
    assert.equal(afterSummary['cold@example.com'].rolling7dApiCostUsd, 4.8);
    assert.equal(afterSummary['cold@example.com'].cacheSavingsUsd, 43.7);
    assert.equal(afterSummary['cold@example.com'].tokenBreakdown.cacheCreationTokens, 2_000_000);
    assert.equal(afterSummary['cold@example.com'].costBreakdown.cacheCreationUsd, 10.0);
    assert.equal(afterSummary['cold@example.com'].callCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Round 3-2: 损坏的 .sqlite 账本文件优雅降级回退 JSON 账本，不抛未捕获异常', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v1027-sqlcorrupt-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const sqlitePath = storage.getPricingLedgerSqlitePath(ledgerJsonPath);
    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);

    fs.writeFileSync(sqlitePath, 'NOT_A_VALID_SQLITE_DATABASE_HEADER_CORRUPT_BYTES', 'utf8');
    fs.writeFileSync(ledgerJsonPath, JSON.stringify({
      version: '1.0.0',
      updatedAt: new Date(nowMs).toISOString(),
      calls: {
        fallback_call_1: {
          callId: 'fallback_call_1',
          accountScopeKey: 'fallback@example.com',
          model: 'gemini-4-neon',
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          timestampMs: nowMs - 1800 * 1000
        }
      }
    }), 'utf8');

    assert.equal(storage.readSqliteLedgerAllSync(ledgerJsonPath), null);
    const streamRes = storage.forEachSqliteLedgerCallSync(ledgerJsonPath, () => {});
    assert.equal(streamRes.ok, false);

    const accounts = [{ accountScopeKey: 'fallback@example.com', email: 'fallback@example.com', quotaSnapshot: { pools: [] } }];
    const sum = collector.computeAccountApiUsageSummary(accounts, { stateDir: tmpDir, nowMs });
    assert.equal(sum['fallback@example.com'].totalApiCostUsd, 4.5);
    assert.equal(sum['fallback@example.com'].callCount, 1);
    assert.equal(sum['fallback@example.com'].partialHistory, false);
    assert.equal(Object.prototype.hasOwnProperty.call(sum['fallback@example.com'], 'coldArchiveError'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Round 3-3: 损坏冷归档文件向存储流、账号汇总与窗口汇总透传 partialHistory 与 coldArchiveError', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v1027-coldcorrupt-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const coldSqlPath = storage.getPricingLedgerColdArchivePath(ledgerJsonPath);
    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const recentMs = nowMs - 3600 * 1000;

    // 1 hot call: 1,500 tokens, $0.10 explicit priced cost
    const writeRes = storage.writeSqliteLedgerAllSync(ledgerJsonPath, {
      version: '1.0.0',
      updatedAt: new Date(nowMs).toISOString(),
      calls: {
        hot_call_1: {
          callId: 'hot_call_1',
          accountScopeKey: 'partial@example.com',
          model: 'gemini-4-neon',
          inputTokens: 1000,
          outputTokens: 500,
          totalTokens: 1500,
          costUSD: 0.1,
          isPriced: true,
          date: '2026-12-14',
          timestampMs: recentMs
        }
      }
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.written, 1);

    // Healthy hot-only installation (no cold archive file on disk)
    const absentCallRes = storage.forEachSqliteLedgerCallSync(ledgerJsonPath, () => {});
    assert.equal(absentCallRes.ok, true);
    assert.equal(absentCallRes.hotOk, true);
    assert.equal(absentCallRes.coldOk, false);
    assert.equal(absentCallRes.hasColdArchive, false);
    assert.equal(absentCallRes.coldArchiveFailed, false);
    assert.equal(absentCallRes.coldError, null);
    assert.equal(absentCallRes.scanned, 1);

    const accounts = [{
      accountScopeKey: 'partial@example.com',
      email: 'partial@example.com',
      quotaSnapshot: { pools: [] }
    }];

    const healthyAccountSum = collector.computeAccountApiUsageSummary(accounts, { stateDir: tmpDir, nowMs });
    assert.equal(healthyAccountSum['partial@example.com'].partialHistory, false);
    assert.equal(Object.prototype.hasOwnProperty.call(healthyAccountSum['partial@example.com'], 'coldArchiveError'), false);
    assert.equal(healthyAccountSum['partial@example.com'].totalTokens, 1500);
    assert.equal(healthyAccountSum['partial@example.com'].totalApiCostUsd, 0.1);

    const healthyWinSum = collector.summarizeAccountWindowUsage({
      agDir: tmpDir,
      accountScopeKey: 'partial@example.com',
      startMs: nowMs - 60 * 86400 * 1000,
      endMs: nowMs
    });
    assert.equal(healthyWinSum.partialHistory, false);
    assert.equal(Object.prototype.hasOwnProperty.call(healthyWinSum, 'coldArchiveError'), false);
    assert.equal(healthyWinSum.totalTokens, 1500);
    assert.equal(healthyWinSum.costUsd, 0.1);

    // Corrupt pricing_ledger_v1.cold-archive.sqlite
    fs.writeFileSync(coldSqlPath, 'CORRUPT_COLD_ARCHIVE_BYTES_NOT_SQLITE', 'utf8');

    const corruptCallRes = storage.forEachSqliteLedgerCallSync(ledgerJsonPath, () => {});
    assert.equal(corruptCallRes.ok, true);
    assert.equal(corruptCallRes.hotOk, true);
    assert.equal(corruptCallRes.coldOk, false);
    assert.equal(corruptCallRes.hasColdArchive, true);
    assert.equal(corruptCallRes.coldArchiveFailed, true);
    assert.equal(typeof corruptCallRes.coldError, 'string');
    assert.ok(corruptCallRes.coldError.length > 0);
    assert.equal(corruptCallRes.scanned, 1);

    // Strict requireColdArchive: true must fail ok when cold archive is corrupt
    const strictCallRes = storage.forEachSqliteLedgerCallSync(ledgerJsonPath, () => {}, { requireColdArchive: true });
    assert.equal(strictCallRes.ok, false);
    assert.equal(strictCallRes.hotOk, true);
    assert.equal(strictCallRes.coldOk, false);
    assert.equal(strictCallRes.hasColdArchive, true);
    assert.equal(strictCallRes.coldArchiveFailed, true);
    assert.ok(strictCallRes.coldError && strictCallRes.coldError.length > 0);

    // includeColdArchive: false must NOT report coldArchiveFailed
    const noColdCallRes = storage.forEachSqliteLedgerCallSync(ledgerJsonPath, () => {}, { includeColdArchive: false });
    assert.equal(noColdCallRes.ok, true);
    assert.equal(noColdCallRes.hasColdArchive, false);
    assert.equal(noColdCallRes.coldArchiveFailed, false);
    assert.equal(noColdCallRes.coldError, null);

    // Windowed reader with corrupt cold archive
    const corruptWinRes = storage.forEachSqliteLedgerCallsInWindowSync(
      ledgerJsonPath,
      {
        accountScopeKey: 'partial@example.com',
        startMs: nowMs - 60 * 86400 * 1000,
        endMs: nowMs,
        includeColdArchive: true,
        requireHot: true
      },
      () => {}
    );
    assert.equal(corruptWinRes.ok, true);
    assert.equal(corruptWinRes.hotOk, true);
    assert.equal(corruptWinRes.coldOk, false);
    assert.equal(corruptWinRes.hasColdArchive, true);
    assert.equal(corruptWinRes.coldArchiveFailed, true);
    assert.ok(corruptWinRes.coldError && corruptWinRes.coldError.length > 0);
    assert.equal(corruptWinRes.scanned, 1);

    const strictWinRes = storage.forEachSqliteLedgerCallsInWindowSync(
      ledgerJsonPath,
      {
        accountScopeKey: 'partial@example.com',
        startMs: nowMs - 60 * 86400 * 1000,
        endMs: nowMs,
        includeColdArchive: true,
        requireColdArchive: true
      },
      () => {}
    );
    assert.equal(strictWinRes.ok, false);
    assert.equal(strictWinRes.coldArchiveFailed, true);

    // Account summary & window summary return hot totals + partialHistory: true + coldArchiveError
    const partialAccountSum = collector.computeAccountApiUsageSummary(accounts, { stateDir: tmpDir, nowMs: nowMs + 60000 });
    assert.equal(partialAccountSum['partial@example.com'].totalTokens, 1500);
    assert.equal(partialAccountSum['partial@example.com'].totalApiCostUsd, 0.1);
    assert.equal(partialAccountSum['partial@example.com'].callCount, 1);
    assert.equal(partialAccountSum['partial@example.com'].partialHistory, true);
    assert.equal(typeof partialAccountSum['partial@example.com'].coldArchiveError, 'string');
    assert.ok(partialAccountSum['partial@example.com'].coldArchiveError.length > 0);

    const partialWinSum = collector.summarizeAccountWindowUsage({
      agDir: tmpDir,
      accountScopeKey: 'partial@example.com',
      startMs: nowMs - 60 * 86400 * 1000,
      endMs: nowMs
    });
    assert.equal(partialWinSum.totalTokens, 1500);
    assert.equal(partialWinSum.costUsd, 0.1);
    assert.equal(partialWinSum.requestCount, 1);
    assert.equal(partialWinSum.partialHistory, true);
    assert.equal(typeof partialWinSum.coldArchiveError, 'string');
    assert.ok(partialWinSum.coldArchiveError.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Round 3-4: 热库回退 JSON 分支下损坏冷归档同样透传 partialHistory 与 coldArchiveError', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v1027-fallbackcold-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const hotSqlPath = storage.getPricingLedgerSqlitePath(ledgerJsonPath);
    const coldSqlPath = storage.getPricingLedgerColdArchivePath(ledgerJsonPath);
    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);

    fs.writeFileSync(hotSqlPath, 'CORRUPT_HOT_SQLITE', 'utf8');
    fs.writeFileSync(coldSqlPath, 'CORRUPT_COLD_SQLITE', 'utf8');
    fs.writeFileSync(ledgerJsonPath, JSON.stringify({
      version: '1.0.0',
      updatedAt: new Date(nowMs).toISOString(),
      calls: {
        json_hot_call: {
          callId: 'json_hot_call',
          accountScopeKey: 'fallback-cold@example.com',
          model: 'gemini-4-neon',
          inputTokens: 1000,
          outputTokens: 500,
          totalTokens: 1500,
          costUSD: 0.1,
          isPriced: true,
          timestampMs: nowMs - 1800 * 1000
        }
      }
    }), 'utf8');

    const accounts = [{ accountScopeKey: 'fallback-cold@example.com', email: 'fallback-cold@example.com', quotaSnapshot: { pools: [] } }];
    const accSum = collector.computeAccountApiUsageSummary(accounts, { stateDir: tmpDir, nowMs });
    assert.equal(accSum['fallback-cold@example.com'].totalTokens, 1500);
    assert.equal(accSum['fallback-cold@example.com'].totalApiCostUsd, 0.1);
    assert.equal(accSum['fallback-cold@example.com'].partialHistory, true);
    assert.ok(accSum['fallback-cold@example.com'].coldArchiveError && accSum['fallback-cold@example.com'].coldArchiveError.length > 0);

    const winSum = collector.summarizeAccountWindowUsage({
      agDir: tmpDir,
      accountScopeKey: 'fallback-cold@example.com',
      startMs: nowMs - 60 * 86400 * 1000,
      endMs: nowMs
    });
    assert.equal(winSum.totalTokens, 1500);
    assert.equal(winSum.costUsd, 0.1);
    assert.equal(winSum.partialHistory, true);
    assert.ok(winSum.coldArchiveError && winSum.coldArchiveError.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Round 3-5: 健康冷归档下 partialHistory 为 false 且不含 coldArchiveError，CLI 文本在损坏冷归档时展示警告', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v1027-clicold-'));
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const coldSqlPath = storage.getPricingLedgerColdArchivePath(ledgerJsonPath);
    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const oldMs = nowMs - 45 * 86400 * 1000;
    const recentMs = nowMs - 3600 * 1000;

    storage.writeSqliteLedgerAllSync(ledgerJsonPath, {
      version: '1.0.0',
      updatedAt: new Date(nowMs).toISOString(),
      calls: {
        old_call: {
          callId: 'old_call',
          accountScopeKey: 'cli-cold@example.com',
          model: 'gemini-4-neon',
          inputTokens: 5000,
          outputTokens: 1000,
          totalTokens: 6000,
          costUSD: 0.5,
          isPriced: true,
          date: '2026-10-30',
          timestampMs: oldMs
        },
        new_call: {
          callId: 'new_call',
          accountScopeKey: 'cli-cold@example.com',
          model: 'gemini-4-neon',
          inputTokens: 1000,
          outputTokens: 500,
          totalTokens: 1500,
          costUSD: 0.1,
          isPriced: true,
          date: '2026-12-14',
          timestampMs: recentMs
        }
      }
    });

    const archRes = collector.archiveColdPricingLedger(tmpDir, { retentionDays: 30, nowMs });
    assert.equal(archRes.ok, true);
    assert.equal(archRes.archivedCount, 1);

    const accounts = [{ accountScopeKey: 'cli-cold@example.com', email: 'cli-cold@example.com', quotaSnapshot: { pools: [] } }];
    const healthyAccSum = collector.computeAccountApiUsageSummary(accounts, { stateDir: tmpDir, nowMs });
    assert.equal(healthyAccSum['cli-cold@example.com'].partialHistory, false);
    assert.equal(Object.prototype.hasOwnProperty.call(healthyAccSum['cli-cold@example.com'], 'coldArchiveError'), false);

    const healthyWinSum = collector.summarizeAccountWindowUsage({
      agDir: tmpDir,
      accountScopeKey: 'cli-cold@example.com',
      startMs: nowMs - 60 * 86400 * 1000,
      endMs: nowMs
    });
    assert.equal(healthyWinSum.partialHistory, false);
    assert.equal(Object.prototype.hasOwnProperty.call(healthyWinSum, 'coldArchiveError'), false);

    const healthyCli = await cliMonitor.queryCliUsage({
      period: 'all',
      agDir: tmpDir,
      agCliDir: path.join(tmpDir, 'no-cli'),
      stateDir: tmpDir,
      readOnly: true
    });
    assert.equal(healthyCli.ok, true);
    assert.equal(healthyCli.partialHistory, false);
    assert.equal(Object.prototype.hasOwnProperty.call(healthyCli, 'coldArchiveError'), false);
    const healthyCliText = cliMonitor.formatCliUsageText(healthyCli);
    assert.equal(healthyCliText.includes('Partial History'), false);

    // Corrupt cold archive and re-query via CLI
    fs.writeFileSync(coldSqlPath, 'BROKEN_COLD_ARCHIVE_PAYLOAD', 'utf8');
    const corruptCli = await cliMonitor.queryCliUsage({
      period: 'all',
      agDir: tmpDir,
      agCliDir: path.join(tmpDir, 'no-cli'),
      stateDir: tmpDir,
      readOnly: true
    });
    assert.equal(corruptCli.ok, true);
    assert.equal(corruptCli.partialHistory, true);
    assert.equal(corruptCli.coldArchiveFile, 'pricing_ledger_v1.cold-archive.sqlite');
    assert.ok(corruptCli.coldArchiveError && corruptCli.coldArchiveError.length > 0);
    const corruptCliText = cliMonitor.formatCliUsageText(corruptCli);
    assert.ok(corruptCliText.includes('Partial History'));
    assert.ok(corruptCliText.includes('pricing_ledger_v1.cold-archive.sqlite'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
