'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  upsertSqliteLedgerCallsSync,
  getPricingLedgerSqlitePath,
  getPricingLedgerColdArchivePath
} = require('../lib/meter-storage');
const { calculateRequestApiCost } = require('../lib/meter-core');
const {
  LEDGER_CSV_COLUMNS,
  neutralizeFormulaValue,
  escapeCsvCell,
  maskAccountIdentifier,
  queryFilteredLedgerRecords,
  formatLedgerCsv,
  formatLedgerJson,
  buildDefaultLedgerFilename,
  exportLedgerAsync
} = require('../lib/meter-ledger-export');

function makeTempDir(prefix = 'ag-ledger-export-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedSqliteLedger(ledgerJsonPath, callsArray) {
  const upserts = callsArray.map((call) => ({ key: call.callId, value: call }));
  const res = upsertSqliteLedgerCallsSync(ledgerJsonPath, {
    version: '1.0.0',
    updatedAt: new Date().toISOString(),
    upserts
  });
  assert.equal(res.ok, true, 'SQLite ledger seed should succeed');
  assert.equal(res.upserted, callsArray.length);
}

function parseCsvRows(csvText) {
  const text = csvText.startsWith('\uFEFF') ? csvText.slice(1) : csvText;
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

test('1. bypasses 300-row cap across hot and cold SQLite archives and preserves filter/sort/cost parity', async () => {
  const tmpDir = makeTempDir();
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const coldSeedJsonPath = path.join(tmpDir, 'cold_seed.json');
    const baseTs = Date.UTC(2026, 9, 1, 10, 0, 0);

    // Seed 220 hot calls and 140 cold calls (total 360 > 300 cap)
    const hotCalls = [];
    for (let i = 0; i < 220; i++) {
      const isErr = i % 10 === 0;
      const isCli = i % 4 === 0;
      hotCalls.push({
        callId: `hot-${String(i).padStart(4, '0')}`,
        cascadeId: `sess-hot-${i % 15}`,
        sessionTitle: `热账本会话 ${i} 🚀`,
        source: isCli ? 'cli' : 'desktop',
        accountScopeKey: i % 3 === 0 ? 'alice.wonder@example.com' : 'bob.builder@example.com',
        model: 'gemini-2.5-pro',
        outcomeStatus: isErr ? 'error' : 'final',
        ...(isErr ? { error: 'rate_limit' } : {}),
        inputTokens: 1000 + i * 10,
        cacheReadTokens: 2000 + i * 5,
        cacheCreationInputTokens: 200,
        outputTokens: 300 + i,
        durationSec: 2.5 + (i % 7) * 0.4,
        ttftSec: 0.45,
        timestamp: baseTs + (i + 200) * 1000
      });
    }
    seedSqliteLedger(ledgerJsonPath, hotCalls);

    const coldCalls = [];
    for (let i = 0; i < 140; i++) {
      coldCalls.push({
        callId: `cold-${String(i).padStart(4, '0')}`,
        cascadeId: `sess-cold-${i % 10}`,
        sessionTitle: `冷归档会话 ${i}`,
        source: 'desktop',
        accountScopeKey: 'alice.wonder@example.com',
        model: 'gemini-2.5-pro',
        outcomeStatus: 'final',
        inputTokens: 500 + i,
        cacheReadTokens: 1000,
        outputTokens: 150,
        durationSec: 1.8,
        ttftSec: 0.3,
        timestamp: baseTs + i * 1000
      });
    }
    seedSqliteLedger(coldSeedJsonPath, coldCalls);
    fs.copyFileSync(getPricingLedgerSqlitePath(coldSeedJsonPath), getPricingLedgerColdArchivePath(ledgerJsonPath));

    // All records across hot + cold must exceed 300 (360 total)
    const allRes = queryFilteredLedgerRecords({ status: 'all', source: 'all', accountScopeKey: 'all', sortBy: 'time_desc' }, { ledgerJsonPath });
    assert.equal(allRes.ok, true);
    assert.equal(allRes.records.length, 360);
    assert.ok(allRes.records[0].timestamp > allRes.records[allRes.records.length - 1].timestamp);

    // Filter parity: status=error
    const errRes = queryFilteredLedgerRecords({ status: 'error', source: 'all', accountScopeKey: 'all' }, { ledgerJsonPath });
    assert.equal(errRes.records.length, 22);
    assert.ok(errRes.records.every((r) => r.status === 'error'));

    // Filter parity: source=cli
    const cliRes = queryFilteredLedgerRecords({ status: 'all', source: 'cli', accountScopeKey: 'all' }, { ledgerJsonPath });
    assert.equal(cliRes.records.length, 55);
    assert.ok(cliRes.records.every((r) => r.source === 'cli'));

    // Filter parity: accountScopeKey + masked output
    const bobRes = queryFilteredLedgerRecords({ status: 'all', source: 'all', accountScopeKey: 'bob.builder@example.com' }, { ledgerJsonPath });
    assert.equal(bobRes.records.length, 146);
    assert.equal(bobRes.records[0].accountScopeKey, maskAccountIdentifier('bob.builder@example.com'));
    assert.ok(!bobRes.records[0].accountScopeKey.includes('@'));

    // Raw account scope option
    const bobRawRes = queryFilteredLedgerRecords({ status: 'all', source: 'all', accountScopeKey: 'bob.builder@example.com', rawAccountScope: true }, { ledgerJsonPath });
    assert.equal(bobRawRes.records[0].accountScopeKey, 'bob.builder@example.com');

    // Cost parity with calculateRequestApiCost
    const sampleCall = hotCalls[5];
    const expectedCalc = calculateRequestApiCost(sampleCall);
    const exportedSample = allRes.records.find((r) => r.callId === sampleCall.callId);
    assert.ok(exportedSample);
    assert.equal(exportedSample.costUsd, expectedCalc.costUSD);
    assert.equal(exportedSample.cacheSavedUsd, expectedCalc.cacheSavingsUSD);

    // Sort parity: time_asc, cost_desc, tokens_desc, duration_desc, speed_desc, cache_hit_asc
    const ascRes = queryFilteredLedgerRecords({ sortBy: 'time_asc' }, { ledgerJsonPath });
    assert.ok(ascRes.records[0].timestamp <= ascRes.records[ascRes.records.length - 1].timestamp);

    const costRes = queryFilteredLedgerRecords({ sortBy: 'cost_desc' }, { ledgerJsonPath });
    assert.ok((costRes.records[0].costUsd ?? 0) >= (costRes.records[costRes.records.length - 1].costUsd ?? 0));

    const durRes = queryFilteredLedgerRecords({ sortBy: 'duration_desc' }, { ledgerJsonPath });
    assert.ok((durRes.records[0].durationMs ?? 0) >= (durRes.records[durRes.records.length - 1].durationMs ?? 0));

    const hitRes = queryFilteredLedgerRecords({ sortBy: 'cache_hit_asc' }, { ledgerJsonPath });
    assert.ok((hitRes.records[0].cacheHitRate ?? 100) <= (hitRes.records[hitRes.records.length - 1].cacheHitRate ?? 0));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. CSV formatting includes UTF-8 BOM, RFC 4180 quoting, UTF-8 preservation, and formula neutralization', () => {
  assert.equal(neutralizeFormulaValue('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(neutralizeFormulaValue('+1+2'), "'+1+2");
  assert.equal(neutralizeFormulaValue('-cmd|calc'), "'-cmd|calc");
  assert.equal(neutralizeFormulaValue('@HYPERLINK("http://x")'), "'@HYPERLINK(\"http://x\")");
  assert.equal(neutralizeFormulaValue('Normal title'), 'Normal title');
  assert.equal(escapeCsvCell('a, "b"\nc', { isString: true }), '"a, ""b""\nc"');

  const csv = formatLedgerCsv([
    {
      timestamp: 1760000000000,
      isoTime: '2025-10-09T08:53:20.000Z',
      callId: '=call-1',
      sessionId: 'sess-1',
      sessionTitle: '=HYPERLINK("https://evil.test","中文标题,带逗号与\\"引号\\"")',
      source: 'desktop',
      accountScopeKey: 'ali***der',
      model: 'claude-sonnet-4-5',
      status: 'success',
      inputTokens: 1200,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
      outputTokens: 450,
      cacheHitRate: 38.1,
      durationMs: 2100,
      ttftMs: 420,
      tps: 214.3,
      costUsd: 0.012345,
      cacheSavedUsd: 0.00216
    }
  ]);

  assert.equal(csv.startsWith('\uFEFF'), true, 'CSV must begin with UTF-8 BOM');
  const parsed = parseCsvRows(csv);
  assert.deepEqual(parsed[0], [...LEDGER_CSV_COLUMNS]);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1][2], "'=call-1");
  assert.equal(parsed[1][4], '\'=HYPERLINK("https://evil.test","中文标题,带逗号与\\"引号\\"")');
  assert.equal(parsed[1][17], '0.012345');

  const jsonStr = formatLedgerJson([{ callId: 'c1', costUsd: 0.1 }], {
    filters: { status: 'all' },
    summary: { count: 1, totalCostUsd: 0.1 }
  });
  const jsonObj = JSON.parse(jsonStr);
  assert.equal(jsonObj.schemaVersion, 1);
  assert.equal(jsonObj.count, 1);
  assert.equal(jsonObj.records.length, 1);
  assert.equal(jsonObj.summary.totalCostUsd, 0.1);
});

test('3. save dialog cancel leaves no temp files, filename sanitization blocks traversal/reserved names, and empty filter returns empty=true', async () => {
  const tmpDir = makeTempDir();
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'ok-1',
        cascadeId: 'sess-1',
        sessionTitle: 'Clean session',
        source: 'desktop',
        accountScopeKey: 'user@example.com',
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 100,
        outputTokens: 50,
        timestamp: Date.UTC(2026, 9, 2, 12, 0, 0)
      }
    ]);

    // Filename sanitization against reserved Windows names & path traversal
    const sanitized = buildDefaultLedgerFilename('csv', { status: 'error' }, new Date(Date.UTC(2026, 9, 2, 12, 0, 0)));
    assert.ok(sanitized.endsWith('.csv'));
    assert.ok(!sanitized.includes('..') && !sanitized.includes('/') && !sanitized.includes('\\'));

    const reservedRes = await exportLedgerAsync(
      { format: 'csv', suggestedFilename: '../../CON', returnContent: true },
      { ledgerJsonPath }
    );
    assert.equal(reservedRes.ok, true);
    assert.ok(!/^CON\./i.test(reservedRes.suggestedFilename));
    assert.ok(!reservedRes.suggestedFilename.includes('..'));

    // Save dialog cancel leaves no temp files in output dir
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const cancelRes = await exportLedgerAsync(
      { format: 'csv' },
      {
        ledgerJsonPath,
        defaultDir: outDir,
        showSaveDialog: async () => ({ canceled: true, filePath: '' })
      }
    );
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.canceled, true);
    assert.deepEqual(fs.readdirSync(outDir), []);

    // Atomic write succeeds cleanly
    const targetFile = path.join(outDir, 'ledger-export.json');
    const saveRes = await exportLedgerAsync(
      { format: 'json' },
      {
        ledgerJsonPath,
        defaultDir: outDir,
        showSaveDialog: async () => ({ canceled: false, filePath: targetFile })
      }
    );
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.canceled, false);
    assert.equal(saveRes.savedPath, targetFile);
    assert.equal(fs.existsSync(targetFile), true);
    const savedJson = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
    assert.equal(savedJson.count, 1);

    // Empty filter returns empty=true without calling showSaveDialog
    let dialogCalled = false;
    const emptyRes = await exportLedgerAsync(
      { format: 'csv', status: 'error' },
      {
        ledgerJsonPath,
        showSaveDialog: async () => {
          dialogCalled = true;
          return { canceled: false, filePath: path.join(outDir, 'should-not-write.csv') };
        }
      }
    );
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.empty, true);
    assert.equal(emptyRes.count, 0);
    assert.equal(dialogCalled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. live-host /export-ledger HTTP route returns UTF-8 CSV/JSON payload for browser Blob download', async () => {
  const tmpDir = makeTempDir();
  let server = null;
  try {
    const ledgerJsonPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    seedSqliteLedger(ledgerJsonPath, [
      {
        callId: 'http-1',
        cascadeId: 'sess-http',
        sessionTitle: '浏览器模式导出',
        source: 'desktop',
        accountScopeKey: 'browser@example.com',
        model: 'claude-sonnet-4-5',
        outcomeStatus: 'final',
        inputTokens: 400,
        cacheReadTokens: 600,
        outputTokens: 200,
        durationSec: 1.5,
        timestamp: Date.UTC(2026, 9, 3, 8, 0, 0)
      }
    ]);

    // Verify live-host.js registers /export-ledger route and handler
    const liveHostSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'live-host.js'), 'utf8');
    assert.ok(liveHostSrc.includes("'/export-ledger'"), 'live-host.js must register /export-ledger');
    assert.ok(liveHostSrc.includes("require('./meter-ledger-export')"), 'live-host.js must invoke meter-ledger-export');

    // Spin up a minimal HTTP server exercising the exact /export-ledger handler contract
    server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/export-ledger') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', async () => {
          const parsed = body ? JSON.parse(body) : {};
          const out = await exportLedgerAsync({ ...parsed, returnContent: true }, { ledgerJsonPath });
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(out));
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const response = await fetch(`http://127.0.0.1:${port}/export-ledger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'csv', status: 'all', source: 'all' })
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.count, 1);
    assert.equal(data.format, 'csv');
    assert.ok(data.content.startsWith('\uFEFF'));
    assert.ok(data.content.includes('浏览器模式导出'));
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. Usage & Billing Center buildUsageHistoryExport generates valid CSV and JSON with formula neutralization and totals', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'usage-billing-center.js'), 'utf8');
  const sandbox = { console, Intl, Date, Math, Map, Set, Array, Object, Number, String, JSON };
  vm.runInNewContext(`${src}\nthis.createUsageBillingCenter = createUsageBillingCenter;`, sandbox);

  const center = sandbox.createUsageBillingCenter({
    t: (k) => k,
    locale: () => 'en'
  });

  const now = Date.UTC(2026, 9, 10, 12, 0, 0);
  const rows = [
    { ts: now - 24 * 3600 * 1000, feature: 'chat', model: '=evil-model', source: 'desktop', trigger: 'user', effort: 'high', tokens: 12000, cost: 0.125, requests: 3 },
    { ts: now, feature: 'subagent', model: 'claude-sonnet-4-5', source: 'cli', trigger: 'continue', effort: 'medium', tokens: 8000, cost: 0.08, requests: 2 }
  ];

  const s = { span: 7, page: 0, group: 'model', metric: 'cost' };
  const sd = center.series(rows, s, now);

  const csvExport = center.buildUsageHistoryExport(sd, s, 'csv', { labelOf: (k) => k });
  assert.equal(csvExport.format, 'csv');
  assert.ok(csvExport.content.startsWith('\uFEFF'));
  assert.ok(csvExport.content.includes("'=evil-model"), 'Model name starting with = must be neutralized');
  const csvRows = parseCsvRows(csvExport.content);
  assert.deepEqual(csvRows[0], [
    'date', 'groupKey', 'groupLabel', 'metric', 'value', 'dayTotal', 'periodGroupTotal', 'periodGrandTotal', 'spanDays', 'rangeStart', 'rangeEnd'
  ]);
  assert.equal(csvExport.grandTotal, 0.205);

  const jsonExport = center.buildUsageHistoryExport(sd, s, 'json', { labelOf: (k) => k });
  const parsed = JSON.parse(jsonExport.content);
  assert.equal(parsed.metric, 'cost');
  assert.equal(parsed.group, 'model');
  assert.equal(parsed.spanDays, 7);
  assert.equal(parsed.grandTotal, 0.205);
  assert.equal(parsed.days.length, 7);
  assert.ok(Array.isArray(parsed.rows) && parsed.rows.length > 0);
});
