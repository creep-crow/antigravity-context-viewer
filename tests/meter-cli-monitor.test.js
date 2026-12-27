'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Writable } = require('node:stream');

const collector = require('../lib/meter-collector');
const core = require('../lib/meter-core');
const launcher = require('../lib/meter-cli-launcher');
const cliMonitor = require('../lib/meter-cli-monitor');
const { registerMeterIpcHandlers } = require('../lib/meter-main');

test('node cli.js usage 口径与面板 collectTokenHistoryAsync 严格对账且严格只读', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-elv58-usage-'));
  const agDir = path.join(tmpDir, 'ag');
  const cliDir = path.join(tmpDir, 'cli');
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(agDir, { recursive: true });
  fs.mkdirSync(cliDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    const now = new Date();
    const tToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 1, 0);
    const tYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12, 0, 0);
    const tOldMonth = new Date(now.getFullYear(), now.getMonth() - 2, 10, 12, 0, 0);
    const todayKey = collector.formatLocalDateKey(tToday);
    const yesterdayKey = collector.formatLocalDateKey(tYesterday);
    const oldMonthKey = collector.formatLocalDateKey(tOldMonth);

    const scopeA = collector.buildAccountScopeKey('alice@example.com');
    const scopeB = collector.buildAccountScopeKey('bob@example.com');
    fs.writeFileSync(
      path.join(stateDir, 'accounts_v1.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          [scopeA]: { accountScopeKey: scopeA, email: 'alice@example.com' },
          [scopeB]: { accountScopeKey: scopeB, email: 'bob@example.com' }
        }
      })
    );

    const deskBrain1 = path.join(
      agDir,
      'brain',
      '11111111-1111-4111-8111-111111111111',
      '.system_generated',
      'logs'
    );
    const deskBrain2 = path.join(
      agDir,
      'brain',
      '33333333-3333-4333-8333-333333333333',
      '.system_generated',
      'logs'
    );
    const cliBrain1 = path.join(
      cliDir,
      'brain',
      '22222222-2222-4222-8222-222222222222',
      '.system_generated',
      'logs'
    );
    fs.mkdirSync(deskBrain1, { recursive: true });
    fs.mkdirSync(deskBrain2, { recursive: true });
    fs.mkdirSync(cliBrain1, { recursive: true });

    fs.writeFileSync(
      path.join(deskBrain1, 'transcript.jsonl'),
      JSON.stringify({
        created_at: tToday.toISOString(),
        step_index: 1,
        responseId: 'c_today_desk',
        model: 'gemini-4-hydrogen',
        chatModel: { modelDisplayName: 'Gemini 4 Hydrogen' },
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 300
      }) + '\n'
    );
    fs.writeFileSync(
      path.join(cliBrain1, 'transcript.jsonl'),
      JSON.stringify({
        created_at: tYesterday.toISOString(),
        step_index: 1,
        responseId: 'c_yest_cli',
        model: 'claude-opus-5-5',
        chatModel: { modelDisplayName: 'Claude Opus 5.5' },
        input_tokens: 400,
        cache_read_tokens: 100,
        output_tokens: 150
      }) + '\n'
    );
    fs.writeFileSync(
      path.join(deskBrain2, 'transcript.jsonl'),
      JSON.stringify({
        created_at: tOldMonth.toISOString(),
        step_index: 1,
        responseId: 'c_old_unattr',
        model: 'gemini-4-hydrogen',
        chatModel: { modelDisplayName: 'Gemini 4 Hydrogen' },
        input_tokens: 5000,
        cache_read_tokens: 0,
        output_tokens: 1000
      }) + '\n'
    );

    const calls = {
      c_today_desk: {
        callId: 'c_today_desk',
        cascadeId: '11111111-1111-4111-8111-111111111111',
        stepIndex: 1,
        source: 'desktop',
        model: 'gemini-4-hydrogen',
        modelLabel: 'Gemini 4 Hydrogen',
        inputTokens: 1000,
        cacheReadTokens: 2000,
        outputTokens: 300,
        totalTokens: 3300,
        date: todayKey,
        created_at: tToday.toISOString(),
        accountScopeKey: scopeA,
        accountAttributionConfidence: 'explicit_account_email',
        attributionRepairVersion: 'elv89-v3'
      },
      c_yest_cli: {
        callId: 'c_yest_cli',
        cascadeId: '22222222-2222-4222-8222-222222222222',
        stepIndex: 1,
        source: 'cli',
        model: 'claude-opus-5-5',
        modelLabel: 'Claude Opus 5.5',
        inputTokens: 400,
        cacheReadTokens: 100,
        outputTokens: 150,
        totalTokens: 650,
        date: yesterdayKey,
        created_at: tYesterday.toISOString(),
        accountScopeKey: scopeB,
        accountAttributionConfidence: 'explicit_account_email',
        attributionRepairVersion: 'elv89-v3'
      },
      c_old_unattr: {
        callId: 'c_old_unattr',
        cascadeId: '33333333-3333-4333-8333-333333333333',
        stepIndex: 1,
        source: 'desktop',
        model: 'gemini-4-hydrogen',
        modelLabel: 'Gemini 4 Hydrogen',
        inputTokens: 5000,
        cacheReadTokens: 0,
        outputTokens: 1000,
        totalTokens: 6000,
        date: oldMonthKey,
        created_at: tOldMonth.toISOString(),
        accountAttributionConfidence: 'unattributed',
        unattributedReason: 'before_account_tracking',
        attributionRepairVersion: 'elv89-v3'
      }
    };
    const ledgerPath = path.join(agDir, 'pricing_ledger_v1.json');
    fs.writeFileSync(ledgerPath, JSON.stringify({ version: 1, calls }, null, 2));
    const ledgerBefore = fs.readFileSync(ledgerPath, 'utf8');

    const panelHistory = await collector.collectTokenHistoryAsync({
      agDir,
      agCliDir: cliDir,
      stateDir,
      wslRoots: [],
      force: true,
      readOnly: true
    });

    const allRes = await cliMonitor.queryCliUsage({
      period: 'all',
      agDir,
      agCliDir: cliDir,
      stateDir,
      wslRoots: [],
      now
    });
    assert.equal(allRes.ok, true);
    assert.equal(allRes.totals.totalTokens, panelHistory.summary.grandTotalTokens);
    assert.equal(allRes.totals.inputTokens, panelHistory.summary.totalInputTokens);
    assert.equal(allRes.totals.cacheTokens, panelHistory.summary.totalCacheTokens);
    assert.equal(allRes.totals.outputTokens, panelHistory.summary.totalOutputTokens);
    assert.equal(allRes.totals.steps, panelHistory.summary.totalSteps);

    const todayRes = await cliMonitor.queryCliUsage({
      period: 'today',
      agDir,
      agCliDir: cliDir,
      stateDir,
      wslRoots: [],
      now
    });
    assert.equal(todayRes.totals.totalTokens, panelHistory.summary.todayTokens);
    assert.equal(todayRes.totals.totalTokens, 3300);

    const weekRes = await cliMonitor.queryCliUsage({
      period: 'week',
      agDir,
      agCliDir: cliDir,
      stateDir,
      wslRoots: [],
      now
    });
    assert.equal(weekRes.totals.totalTokens, 3300 + 650);

    const monthRes = await cliMonitor.queryCliUsage({
      period: 'month',
      agDir,
      agCliDir: cliDir,
      stateDir,
      wslRoots: [],
      now
    });
    assert.equal(monthRes.totals.totalTokens, panelHistory.summary.monthTokens);

    const aliceRes = await cliMonitor.queryCliUsage({
      period: 'all',
      account: 'alice@example.com',
      agDir,
      agCliDir: cliDir,
      stateDir,
      wslRoots: [],
      now
    });
    assert.equal(aliceRes.totals.totalTokens, panelHistory.usageByAccount[scopeA].totalTokens);
    assert.equal(aliceRes.totals.totalTokens, 3300);

    const unattrRes = await cliMonitor.queryCliUsage({
      period: 'all',
      account: 'unattributed',
      agDir,
      agCliDir: cliDir,
      stateDir,
      wslRoots: [],
      now
    });
    assert.equal(unattrRes.totals.totalTokens, panelHistory.unattributedUsage.totalTokens);
    assert.equal(unattrRes.totals.totalTokens, 6000);

    const modelRes = await cliMonitor.queryCliUsage({
      period: 'all',
      model: 'opus',
      agDir,
      agCliDir: cliDir,
      stateDir,
      wslRoots: [],
      now
    });
    assert.equal(modelRes.totals.totalTokens, 650);

    assert.equal(fs.readFileSync(ledgerPath, 'utf8'), ledgerBefore);
    assert.equal(
      fs.readdirSync(agDir).filter((f) => f.includes('.bak') || f.includes('archive')).length,
      0
    );

    const proc = spawnSync(
      process.execPath,
      [
        path.join(__dirname, '..', 'cli.js'),
        'usage',
        '--all',
        '--json',
        '--ag-dir',
        agDir,
        '--cli-dir',
        cliDir,
        '--state-dir',
        stateDir
      ],
      { encoding: 'utf8', env: { ...process.env, AG_METER_TEST_MODE: '1' } }
    );
    assert.equal(proc.status, 0, proc.stderr);
    const parsed = JSON.parse(proc.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.totals.totalTokens, 9950);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('& CLI 上下文隔离: 多 CLI 并发会话区分、按模型自定义上下文立即保存/重启生效边界与监视器常驻退出', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-elv59-mon-'));
  const agDir = path.join(tmpDir, 'ag');
  const cliDir = path.join(tmpDir, 'cli');
  const stateDir = path.join(tmpDir, 'state');
  const projA = path.join(tmpDir, 'projA');
  const projB = path.join(tmpDir, 'projB');
  fs.mkdirSync(agDir, { recursive: true });
  fs.mkdirSync(
    path.join(cliDir, 'brain', 'aaaaaaaa-0000-0000-0000-000000000001', '.system_generated', 'logs'),
    { recursive: true }
  );
  fs.mkdirSync(
    path.join(cliDir, 'brain', 'bbbbbbbb-0000-0000-0000-000000000002', '.system_generated', 'logs'),
    { recursive: true }
  );
  fs.mkdirSync(path.join(cliDir, 'presence'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  try {
    const saveA = cliMonitor.saveCliModelContextPreference({
      model: 'gemini-4-hydrogen',
      mode: 'fixed',
      limitTokens: 512000,
      stateDir,
      agCliDir: cliDir
    });
    assert.equal(saveA.ok, true);
    assert.equal(saveA.savedImmediately, true);
    assert.equal(saveA.effectiveTiming.cliProcess, 'after_restart');
    assert.equal(saveA.effectiveTiming.desktopRenderer, 'next_request');

    const saveB = cliMonitor.saveCliModelContextPreference({
      model: 'claude-opus-5-5',
      mode: 'fixed',
      limitTokens: 300000,
      stateDir,
      agCliDir: cliDir
    });
    assert.equal(saveB.ok, true);
    assert.equal(saveB.savedImmediately, true);

    const budgetA = cliMonitor.resolveCliModelContextBudget('gemini-4-hydrogen', {
      stateDir,
      agCliDir: cliDir
    });
    const budgetB = cliMonitor.resolveCliModelContextBudget('claude-opus-5-5', {
      stateDir,
      agCliDir: cliDir
    });
    assert.equal(budgetA.limitTokens, 512000);
    assert.equal(budgetB.limitTokens, 300000);

    const tA = path.join(
      cliDir,
      'brain',
      'aaaaaaaa-0000-0000-0000-000000000001',
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    const tB = path.join(
      cliDir,
      'brain',
      'bbbbbbbb-0000-0000-0000-000000000002',
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    fs.writeFileSync(
      tA,
      JSON.stringify({ step_index: 0, content: `Command Working Directory: ${projA}` }) + '\n'
    );
    fs.writeFileSync(
      tB,
      JSON.stringify({ step_index: 0, content: `Command Working Directory: ${projB}` }) + '\n'
    );
    const nowMs = Date.now();
    const lockA = path.join(cliDir, 'presence', 'aaaaaaaa-0000-0000-0000-000000000001.lock');
    const lockB = path.join(cliDir, 'presence', 'bbbbbbbb-0000-0000-0000-000000000002.lock');
    fs.writeFileSync(lockA, '');
    fs.writeFileSync(lockB, '');
    fs.utimesSync(tA, new Date(nowMs - 5000), new Date(nowMs - 5000));
    fs.utimesSync(lockA, new Date(nowMs - 5000), new Date(nowMs - 5000));
    fs.utimesSync(tB, new Date(nowMs - 2000), new Date(nowMs - 2000));
    fs.utimesSync(lockB, new Date(nowMs - 2000), new Date(nowMs - 2000));
    fs.writeFileSync(
      path.join(agDir, 'pricing_ledger_v1.json'),
      JSON.stringify({
        version: 1,
        calls: {
          cli_a_1: {
            callId: 'cli_a_1',
            cascadeId: 'aaaaaaaa-0000-0000-0000-000000000001',
            source: 'cli',
            model: 'gemini-4-hydrogen',
            modelLabel: 'Gemini 4 Hydrogen',
            inputTokens: 120000,
            cacheReadTokens: 80000,
            outputTokens: 5000,
            totalTokens: 205000,
            timestamp: nowMs - 5000,
            date: collector.formatLocalDateKey(new Date(nowMs))
          },
          cli_b_1: {
            callId: 'cli_b_1',
            cascadeId: 'bbbbbbbb-0000-0000-0000-000000000002',
            source: 'cli',
            model: 'claude-opus-5-5',
            modelLabel: 'Claude Opus 5.5',
            inputTokens: 45000,
            cacheReadTokens: 15000,
            outputTokens: 3000,
            totalTokens: 63000,
            timestamp: nowMs - 2000,
            date: collector.formatLocalDateKey(new Date(nowMs))
          }
        }
      })
    );

    const scanAll = cliMonitor.scanCliSessions({ agDir, agCliDir: cliDir, stateDir, nowMs });
    assert.equal(scanAll.sessionCount, 2);
    const sessB = scanAll.sessions.find((s) => s.sessionId.startsWith('bbbbbbbb'));
    const sessA = scanAll.sessions.find((s) => s.sessionId.startsWith('aaaaaaaa'));
    assert.equal(sessA.contextUsedTokens, 205000);
    assert.equal(sessA.contextLimitTokens, 512000);
    assert.equal(sessA.cwd, path.resolve(projA));
    assert.equal(sessB.contextUsedTokens, 63000);
    assert.equal(sessB.contextLimitTokens, 300000);
    assert.equal(sessB.cwd, path.resolve(projB));

    const scanOnlyA = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs,
      sessionFilter: 'aaaaaaaa'
    });
    assert.equal(scanOnlyA.sessionCount, 1);
    assert.equal(scanOnlyA.sessions[0].sessionId, 'aaaaaaaa-0000-0000-0000-000000000001');

    const chunks = [];
    const outStream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      }
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const monRes = await cliMonitor.runCliMonitor({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs,
      compact: true,
      intervalMs: 250,
      handleSignals: false,
      signal: ac.signal,
      stdout: outStream
    });
    assert.equal(monRes.ok, true);
    assert.ok(chunks.join('').includes('[AG CLI bbbbbbbb]'));
    assert.ok(chunks.join('').includes('共 2 会话'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('双路径启动验证 (PowerShell 直启 wrapper 与插件 IPC 入口) 及按模型多会话环境隔离', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-elv33-dual-'));
  const binDir = path.join(tmpDir, 'proxy-bin');
  const realBinDir = path.join(tmpDir, 'real-bin');
  const stateDir = path.join(tmpDir, 'state');
  const wsA = path.join(tmpDir, 'wsA');
  const wsB = path.join(tmpDir, 'wsB');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(realBinDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  try {
    const fakeExe = path.join(realBinDir, 'agy.exe');
    fs.writeFileSync(fakeExe, 'MZstub', 'utf8');
    const wrapperCmd = path.join(binDir, 'agy.cmd');
    fs.writeFileSync(wrapperCmd, `@echo off\r\n"${fakeExe}" %*\r\n`, 'utf8');

    cliMonitor.saveCliModelContextPreference({
      model: 'gemini-4-hydrogen',
      mode: 'fixed',
      limitTokens: 512000,
      stateDir
    });
    cliMonitor.saveCliModelContextPreference({
      model: 'claude-opus-5-5',
      mode: 'fixed',
      limitTokens: 256000,
      stateDir
    });

    const detected = launcher.resolveCliExecutable(null, {
      platform: 'win32',
      homeDir: tmpDir,
      env: { USERPROFILE: tmpDir, LOCALAPPDATA: tmpDir, APPDATA: tmpDir, PATH: binDir }
    });
    assert.equal(detected.ok, true);
    assert.equal(path.resolve(detected.cliPath), path.resolve(wrapperCmd));
    assert.equal(path.resolve(detected.exePath), path.resolve(fakeExe));

    const dryA = await launcher.launchCliSession({
      cliPath: detected.cliPath,
      cwd: wsA,
      model: 'gemini-4-hydrogen',
      sessionId: 'sess-alpha',
      stateDir,
      dryRun: true
    });
    const dryB = await launcher.launchCliSession({
      cliPath: detected.cliPath,
      cwd: wsB,
      model: 'claude-opus-5-5',
      sessionId: 'sess-beta',
      stateDir,
      dryRun: true
    });
    assert.equal(dryA.env.AG_CONTEXT_LIMIT, '512000');
    assert.equal(dryA.env.AG_CLI_SESSION_ID, 'sess-alpha');
    assert.equal(dryB.env.AG_CONTEXT_LIMIT, '256000');
    assert.equal(dryB.env.AG_CLI_SESSION_ID, 'sess-beta');

    const cliRun = spawnSync(
      process.execPath,
      [
        path.join(__dirname, '..', 'cli.js'),
        'launch-cli',
        '--cli-path',
        wrapperCmd,
        '--cwd',
        wsA,
        '--model',
        'gemini-4-hydrogen',
        '--state-dir',
        stateDir,
        '--dry-run',
        '--json'
      ],
      { encoding: 'utf8', env: { ...process.env, AG_METER_TEST_MODE: '1' } }
    );
    assert.equal(cliRun.status, 0, cliRun.stderr);
    const cliOut = JSON.parse(cliRun.stdout);
    assert.equal(cliOut.ok, true);
    assert.equal(cliOut.env.AG_CONTEXT_LIMIT, '512000');

    const handlers = {};
    registerMeterIpcHandlers(
      {
        handle: (ch, fn) => {
          handlers[ch] = fn;
        }
      },
      {}
    );
    const localFrame = { url: 'https://127.0.0.1:5173/' };
    const ev = { senderFrame: localFrame, sender: { mainFrame: localFrame } };
    const ipcRes = await handlers['context-meter:launch-cli'](ev, {
      cliPath: wrapperCmd,
      cwd: wsB,
      model: 'claude-opus-5-5',
      stateDir,
      dryRun: true
    });
    assert.equal(ipcRes.ok, true);
    assert.equal(ipcRes.cwd, wsB);
    assert.equal(ipcRes.model, 'claude-opus-5-5');
    assert.equal(ipcRes.env.AG_CONTEXT_LIMIT, '256000');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readOnly: true 严格零写零删 — usage 与 monitor 不触发备份清理、账本写回或归档落盘', async () => {
  const crypto = require('node:crypto');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-ro-guard-'));
  try {
    const agDir = path.join(tmpDir, 'antigravity');
    const agCliDir = path.join(tmpDir, 'antigravity-cli');
    const stateDir = path.join(tmpDir, 'state');
    const cliUuid = '44444444-4444-4444-8444-444444444444';
    fs.mkdirSync(path.join(agDir, 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(agCliDir, 'brain', cliUuid, '.system_generated', 'logs'), {
      recursive: true
    });
    fs.mkdirSync(stateDir, { recursive: true });

    const ledgerPath = path.join(agDir, 'pricing_ledger_v1.json');
    const ledgerBody = JSON.stringify(
      {
        version: '1.0.0',
        updatedAt: '2026-11-19T12:00:00.000Z',
        calls: {
          'ro-call-1': {
            callId: 'ro-call-1',
            cascadeId: cliUuid,
            stepIndex: 1,
            model: 'gemini-4-hydrogen:high',
            inputTokens: 1200,
            cacheReadTokens: 800,
            outputTokens: 300,
            totalTokens: 2300,
            date: '2026-11-19',
            timestamp: Date.parse('2026-11-19T12:00:00.000Z'),
            source: 'cli',
            accountScopeKey: collector.buildAccountScopeKey('ro-tester@example.com'),
            accountAttributionConfidence: 'live_confirmed_account',
            attributionRepairVersion: 'elv89-v1',
            created_at: '2026-11-19T12:00:00.000Z'
          }
        }
      },
      null,
      2
    );
    fs.writeFileSync(ledgerPath, ledgerBody, 'utf8');
    fs.writeFileSync(path.join(agDir, 'custom_plan_settings.json'), '{broken json', 'utf8');

    for (let i = 1; i <= 6; i++) {
      fs.writeFileSync(
        `${ledgerPath}.bak-pre-elv89-${1795100000000 + i * 1000}`,
        ledgerBody,
        'utf8'
      );
    }

    fs.writeFileSync(
      path.join(agDir, 'token_usage_archive_v1.json'),
      JSON.stringify({
        firstUseDate: '2026-11-18',
        dailyMap: { '2026-11-18': { total: 500, input: 300, output: 100, cache: 100, steps: 1 } },
        maxConversations: 1
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(agCliDir, 'brain', cliUuid, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          responseId: 'ro-call-1',
          created_at: '2026-11-19T12:00:00.000Z',
          model: 'gemini-4-hydrogen-high',
          chatModel: { modelDisplayName: 'Gemini 4 Hydrogen (High)' },
          input_tokens: 1200,
          cache_read_tokens: 800,
          output_tokens: 300
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          responseId: 'ro-call-2',
          created_at: '2026-11-19T12:05:00.000Z',
          model: 'gemini-4-hydrogen-high',
          chatModel: { modelDisplayName: 'Gemini 4 Hydrogen (High)' },
          input_tokens: 400,
          cache_read_tokens: 100,
          output_tokens: 50
        })
      ].join('\n') + '\n',
      'utf8'
    );
    const roScope = collector.buildAccountScopeKey('ro-tester@example.com');
    fs.writeFileSync(
      path.join(stateDir, 'accounts_v1.json'),
      JSON.stringify({
        version: 1,
        accounts: { [roScope]: { accountScopeKey: roScope, email: 'ro-tester@example.com' } },
        accountSessions: [
          { accountScopeKey: roScope, startMs: 0, endMs: Date.now() + 86400000, verified: true }
        ]
      }),
      'utf8'
    );

    const snapshotTree = (rootDir) => {
      const entries = {};
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          const rel = path.relative(rootDir, full);
          if (ent.isDirectory()) {
            walk(full);
          } else {
            const buf = fs.readFileSync(full);
            const st = fs.statSync(full);
            entries[rel] = {
              size: st.size,
              mtimeMs: st.mtimeMs,
              sha256: crypto.createHash('sha256').update(buf).digest('hex')
            };
          }
        }
      };
      walk(rootDir);
      return entries;
    };

    const beforeSnap = snapshotTree(tmpDir);

    const collectorRes = await collector.collectTokenHistoryAsync({
      agDir,
      agCliDir,
      stateDir,
      wslRoots: [],
      force: true,
      readOnly: true
    });
    assert.ok(collectorRes.summary.grandTotalTokens >= 2300);

    const usageRes = await cliMonitor.queryCliUsage({
      agDir,
      agCliDir,
      stateDir,
      wslRoots: [],
      period: 'all'
    });
    assert.equal(usageRes.ok, true);
    assert.equal(usageRes.readOnly, true);

    const chunks = [];
    const monRes = await cliMonitor.runCliMonitor({
      agDir,
      agCliDir,
      stateDir,
      once: true,
      json: true,
      stdout: { write: (s) => chunks.push(s), isTTY: false }
    });
    assert.equal(monRes.ok, true);

    const cliRun = spawnSync(
      process.execPath,
      [
        path.join(__dirname, '..', 'cli.js'),
        'usage',
        '--all',
        '--json',
        '--ag-dir',
        agDir,
        '--cli-dir',
        agCliDir,
        '--state-dir',
        stateDir
      ],
      { encoding: 'utf8', env: { ...process.env, AG_METER_TEST_MODE: '1' } }
    );
    assert.equal(cliRun.status, 0, cliRun.stderr);
    const cliJson = JSON.parse(cliRun.stdout);
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.readOnly, true);

    const afterSnap = snapshotTree(tmpDir);
    assert.deepEqual(
      afterSnap,
      beforeSnap,
      'readOnly: true 下任何路径都不允许新增、删除或修改目录内文件'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1 修复验证 1: CLI --state-dir 严格隔离 custom_plan_v1.json，不读写默认 ~/.gemini/antigravity 配置', () => {
  const crypto = require('node:crypto');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-p1-statedir-'));
  try {
    const fakeHome = path.join(tmpDir, 'fake-home');
    const fakeAgDir = path.join(fakeHome, '.gemini', 'antigravity');
    const customStateDir = path.join(tmpDir, 'isolated-state');
    const cliDir = path.join(tmpDir, 'isolated-cli');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(fakeAgDir, { recursive: true });
    fs.mkdirSync(customStateDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const sentinelPath = path.join(fakeAgDir, 'custom_plan_v1.json');
    const sentinelContent = JSON.stringify(
      {
        version: '1.1.0',
        updatedAt: '2026-01-01T00:00:00.000Z',
        lastAccount: 'default',
        accounts: {},
        uiPreferences: {},
        contextPreferences: {
          'sentinel-only-model': {
            modelId: 'sentinel-only-model',
            label: 'sentinel-only-model',
            mode: 'fixed',
            limitTokens: 321000,
            updatedAt: '2026-01-01T00:00:00.000Z'
          },
          'gemini-4-hydrogen-high': {
            modelId: 'gemini-4-hydrogen-high',
            label: 'gemini-4-hydrogen-high',
            mode: 'fixed',
            limitTokens: 999000,
            updatedAt: '2026-01-01T00:00:00.000Z'
          }
        }
      },
      null,
      2
    );
    fs.writeFileSync(sentinelPath, sentinelContent, 'utf8');
    const sentinelStatBefore = fs.statSync(sentinelPath);
    const sentinelHashBefore = crypto
      .createHash('sha256')
      .update(fs.readFileSync(sentinelPath))
      .digest('hex');

    const realHome = process.env.USERPROFILE || os.homedir();
    const realPlanPath = path.join(realHome, '.gemini', 'antigravity', 'custom_plan_v1.json');
    const realExistedBefore = fs.existsSync(realPlanPath);
    const realHashBefore = realExistedBefore
      ? crypto.createHash('sha256').update(fs.readFileSync(realPlanPath)).digest('hex')
      : null;

    const wrapperCmd =
      process.platform === 'win32'
        ? path.join(tmpDir, 'agy-dummy.cmd')
        : path.join(tmpDir, 'agy-dummy');
    fs.writeFileSync(wrapperCmd, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', {
      mode: 0o755
    });

    const isoEnv = {
      ...process.env,
      AG_METER_TEST_MODE: '1',
      USERPROFILE: fakeHome,
      HOME: fakeHome,
      AG_DIR: ''
    };
    delete isoEnv.AG_DIR;

    const cliJs = path.join(__dirname, '..', 'cli.js');

    const setRes = spawnSync(
      process.execPath,
      [
        cliJs,
        'context-set',
        '--model',
        'gemini-4-hydrogen-high',
        '--mode',
        'fixed',
        '--limit',
        '256000',
        '--state-dir',
        customStateDir,
        '--cli-dir',
        cliDir,
        '--json'
      ],
      { encoding: 'utf8', env: isoEnv, windowsHide: true }
    );
    assert.equal(setRes.status, 0, setRes.stderr);
    const setJson = JSON.parse(setRes.stdout);
    assert.equal(setJson.ok, true);

    const isolatedPlanPath = path.join(customStateDir, 'custom_plan_v1.json');
    assert.equal(
      fs.existsSync(isolatedPlanPath),
      true,
      '--state-dir 目录下应生成隔离 custom_plan_v1.json'
    );
    const isolatedData = JSON.parse(fs.readFileSync(isolatedPlanPath, 'utf8'));
    assert.equal(isolatedData.contextPreferences['gemini-4-hydrogen-high'].limitTokens, 256000);
    assert.equal(isolatedData.contextPreferences['sentinel-only-model'], undefined);

    const statusRes = spawnSync(
      process.execPath,
      [
        cliJs,
        'context-status',
        '--model',
        'gemini-4-hydrogen-high',
        '--state-dir',
        customStateDir,
        '--cli-dir',
        cliDir,
        '--json'
      ],
      { encoding: 'utf8', env: isoEnv, windowsHide: true }
    );
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(
      statusJson.contextPreferences['sentinel-only-model'],
      undefined,
      'context-status 不得泄露默认 HOME 偏好'
    );
    assert.equal(statusJson.selectedModelBudget.limitTokens, 256000);

    const launchRes = spawnSync(
      process.execPath,
      [
        cliJs,
        'launch-cli',
        '--cli-path',
        wrapperCmd,
        '--cwd',
        wsDir,
        '--model',
        'gemini-4-hydrogen-high',
        '--state-dir',
        customStateDir,
        '--dry-run',
        '--json'
      ],
      { encoding: 'utf8', env: isoEnv, windowsHide: true }
    );
    assert.equal(launchRes.status, 0, launchRes.stderr);
    const launchJson = JSON.parse(launchRes.stdout);
    assert.equal(launchJson.ok, true);
    assert.equal(launchJson.env.AG_CONTEXT_LIMIT, '256000');

    const launchSentinelRes = spawnSync(
      process.execPath,
      [
        cliJs,
        'launch-cli',
        '--cli-path',
        wrapperCmd,
        '--cwd',
        wsDir,
        '--model',
        'sentinel-only-model',
        '--state-dir',
        customStateDir,
        '--dry-run',
        '--json'
      ],
      { encoding: 'utf8', env: isoEnv, windowsHide: true }
    );
    assert.equal(launchSentinelRes.status, 0, launchSentinelRes.stderr);
    const launchSentinelJson = JSON.parse(launchSentinelRes.stdout);
    assert.equal(
      launchSentinelJson.modelContextPreference,
      null,
      '传入 --state-dir 时 launch-cli 不得读取默认 HOME 偏好'
    );
    assert.equal(launchSentinelJson.env.AG_CONTEXT_LIMIT, undefined);

    const sentinelStatAfter = fs.statSync(sentinelPath);
    const sentinelHashAfter = crypto
      .createHash('sha256')
      .update(fs.readFileSync(sentinelPath))
      .digest('hex');
    assert.equal(sentinelHashAfter, sentinelHashBefore);
    assert.equal(sentinelStatAfter.mtimeMs, sentinelStatBefore.mtimeMs);

    const realExistedAfter = fs.existsSync(realPlanPath);
    assert.equal(realExistedAfter, realExistedBefore);
    if (realExistedBefore) {
      const realHashAfter = crypto
        .createHash('sha256')
        .update(fs.readFileSync(realPlanPath))
        .digest('hex');
      assert.equal(realHashAfter, realHashBefore);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1 修复验证 2: 沙箱 ASAR 安装注入 dist/meter-cli-monitor.js 且与工作区逐字节一致', async () => {
  const { builtinAsar } = require('../lib/asar-engine');
  const { install } = require('../lib/install');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-p1-asar-mon-'));
  const keys = [
    'AG_METER_TEST_MODE',
    'AG_METER_STATE_DIR',
    'APPDATA',
    'LOCALAPPDATA',
    'HOME',
    'USERPROFILE'
  ];
  const prevEnv = {};
  for (const k of keys) prevEnv[k] = process.env[k];

  try {
    const sbHome = path.join(tmpDir, 'home');
    const sbState = path.join(tmpDir, 'state');
    const sbAppData = path.join(tmpDir, 'appdata');
    const sbLocal = path.join(tmpDir, 'localappdata');
    const hostSrc = path.join(tmpDir, 'host-src');
    const hostDist = path.join(hostSrc, 'dist');
    fs.mkdirSync(sbHome, { recursive: true });
    fs.mkdirSync(sbState, { recursive: true });
    fs.mkdirSync(sbAppData, { recursive: true });
    fs.mkdirSync(sbLocal, { recursive: true });
    fs.mkdirSync(hostDist, { recursive: true });

    fs.writeFileSync(
      path.join(hostSrc, 'package.json'),
      JSON.stringify(
        {
          name: 'antigravity-test-host',
          version: '2.33.0',
          main: 'dist/utils.js'
        },
        null,
        2
      )
    );
    fs.writeFileSync(
      path.join(hostDist, 'utils.js'),
      `'use strict';
function setupNodeWrapper(env) { return env; }
function createWindow(win, url) {
    void win.loadURL(url);
}
exports.setupNodeWrapper = setupNodeWrapper;
exports.createWindow = createWindow;
exports.getHubWindows = () => [];
`
    );
    fs.writeFileSync(
      path.join(hostDist, 'preload.js'),
      `'use strict';
const { contextBridge } = require('electron');
contextBridge.exposeInMainWorld('__HOST__', {});
`
    );

    const sandboxAsar = path.join(tmpDir, 'app.asar');
    await builtinAsar.createPackage(hostSrc, sandboxAsar);

    process.env.AG_METER_TEST_MODE = '1';
    process.env.AG_METER_STATE_DIR = sbState;
    process.env.APPDATA = sbAppData;
    process.env.LOCALAPPDATA = sbLocal;
    process.env.HOME = sbHome;
    process.env.USERPROFILE = sbHome;

    await install({ path: sandboxAsar, customAsarPath: sandboxAsar });

    const extractedMonitor = builtinAsar.extractFile(sandboxAsar, 'dist/meter-cli-monitor.js');
    const workspaceMonitor = fs.readFileSync(
      path.join(__dirname, '..', 'lib', 'meter-cli-monitor.js')
    );
    assert.equal(
      extractedMonitor.equals(workspaceMonitor),
      true,
      'app.asar 内 dist/meter-cli-monitor.js 必须与工作区逐字节一致'
    );

    for (const coreFile of [
      'meter-renderer.js',
      'meter-core.js',
      'meter-collector.js',
      'meter-cli-launcher.js',
      'meter-context-unlock.js'
    ]) {
      const extBuf = builtinAsar.extractFile(sandboxAsar, `dist/${coreFile}`);
      const wsBuf = fs.readFileSync(path.join(__dirname, '..', 'lib', coreFile));
      assert.equal(
        extBuf.equals(wsBuf),
        true,
        `app.asar 内 dist/${coreFile} 必须与工作区逐字节一致`
      );
    }
  } finally {
    for (const k of keys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('14. CLI 按模型自定义上下文上限：product:* 偏好优先级、A/B 模型隔离、持久化与 600K 来源', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-ctx-model-'));
  try {
    const cliDir = path.join(tmpDir, 'cli');
    const agDir = path.join(tmpDir, 'ag');
    const stateDir = path.join(tmpDir, 'state');
    const sessionA = 'aaaa1111-1111-1111-1111-111111111111';
    const sessionB = 'bbbb2222-2222-2222-2222-222222222222';
    fs.mkdirSync(path.join(cliDir, 'brain', sessionA, '.system_generated', 'logs'), {
      recursive: true
    });
    fs.mkdirSync(path.join(cliDir, 'brain', sessionB, '.system_generated', 'logs'), {
      recursive: true
    });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    fs.writeFileSync(
      path.join(cliDir, 'settings.json'),
      JSON.stringify({ contextWindow: '600K' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(stateDir, 'custom_plan_v1.json'),
      JSON.stringify({
        contextScopeMode: 'per_model',
        contextPreferences: {
          'product:google:gemini-3.8-flash': { mode: 'fixed', limitTokens: 512000 },
          'product:google:gemini-4-hydrogen': { mode: 'fixed', limitTokens: 256000 }
        }
      }),
      'utf8'
    );

    const transcriptA = path.join(
      cliDir,
      'brain',
      sessionA,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    const transcriptB = path.join(
      cliDir,
      'brain',
      sessionB,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );
    fs.writeFileSync(
      transcriptA,
      JSON.stringify({
        step_index: 1,
        type: 'MODEL_RESPONSE',
        model: 'MODEL_PLACEHOLDER_M318',
        usage: { input_tokens: 97000, cache_read_input_tokens: 0, output_tokens: 600 }
      }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      transcriptB,
      JSON.stringify({
        step_index: 1,
        type: 'MODEL_RESPONSE',
        model: 'gemini-4-hydrogen',
        usage: { input_tokens: 64000, cache_read_input_tokens: 0, output_tokens: 400 }
      }) + '\n',
      'utf8'
    );

    const budgetInitial = cliMonitor.resolveCliModelContextBudget(
      ['MODEL_PLACEHOLDER_M318', 'Gemini 3.8 Flash (High)'],
      {
        agCliDir: cliDir,
        stateDir
      }
    );
    assert.equal(budgetInitial.limitTokens, 512000);
    assert.match(budgetInitial.budgetSource, /^per_model_pref:/);

    fs.writeFileSync(
      path.join(stateDir, 'custom_plan_v1.json'),
      JSON.stringify({
        contextScopeMode: 'per_model',
        contextPreferences: {
          'product:google:gemini-4-hydrogen': { mode: 'fixed', limitTokens: 256000 }
        }
      }),
      'utf8'
    );
    const budgetFromSettings = cliMonitor.resolveCliModelContextBudget(
      ['MODEL_PLACEHOLDER_M318', 'Gemini 3.8 Flash (High)'],
      {
        agCliDir: cliDir,
        stateDir
      }
    );
    assert.equal(budgetFromSettings.limitTokens, 600000);
    assert.equal(budgetFromSettings.budgetSource, 'cli_settings_contextWindow');

    const saveRes = cliMonitor.saveCliModelContextPreference({
      model: 'Gemini 3.8 Flash (High)',
      mode: 'fixed',
      limitTokens: '400K',
      agCliDir: cliDir,
      stateDir,
      syncCliSettings: false
    });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.limitTokens, 400000);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(cliDir, 'settings.json'), 'utf8')).contextWindow,
      '600K'
    );

    const scan1 = cliMonitor.scanCliSessions({ agDir, agCliDir: cliDir, stateDir });
    const sA1 = scan1.sessions.find((s) => s.sessionId === sessionA);
    const sB1 = scan1.sessions.find((s) => s.sessionId === sessionB);
    assert.equal(sA1.contextLimitTokens, 400000);
    assert.match(sA1.contextLimitSource, /^per_model_pref:/);
    assert.equal(sA1.contextPercent, 24.4);
    assert.equal(sB1.contextLimitTokens, 256000);
    assert.equal(sB1.contextPercent, 25.2);

    delete require.cache[require.resolve('../lib/meter-cli-monitor')];
    const cliMonitorReloaded = require('../lib/meter-cli-monitor');
    const scanReloaded = cliMonitorReloaded.scanCliSessions({ agDir, agCliDir: cliDir, stateDir });
    const sAReloaded = scanReloaded.sessions.find((s) => s.sessionId === sessionA);
    assert.equal(sAReloaded.contextLimitTokens, 400000);
    assert.equal(
      cliMonitorReloaded.formatCliStatusLine(sAReloaded).includes('24.4% (97.6K/400.0K(偏好))'),
      true
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('15. CLI 底部 tok/s：复用桌面口径、流式实时更新、结束后保留、无样本显示 — tok/s 与切会话同步', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-speed-'));
  try {
    const cliDir = path.join(tmpDir, 'cli');
    const agDir = path.join(tmpDir, 'ag');
    const stateDir = path.join(tmpDir, 'state');
    const sStream = '11111111-1111-1111-1111-111111111111';
    const sDone = '22222222-2222-2222-2222-222222222222';
    const sSparse = '33333333-3333-3333-3333-333333333333';
    for (const sid of [sStream, sDone, sSparse]) {
      fs.mkdirSync(path.join(cliDir, 'brain', sid, '.system_generated', 'logs'), {
        recursive: true
      });
    }
    fs.mkdirSync(path.join(cliDir, 'presence'), { recursive: true });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const nowMs = Date.now();
    fs.writeFileSync(
      path.join(cliDir, 'brain', sDone, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 162,
        type: 'MODEL_RESPONSE',
        model: 'gemini-3.8-flash-high',
        created_at: '2026-11-21T00:23:12Z',
        usage: { input_tokens: 50000, output_tokens: 1186 }
      }) + '\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(cliDir, 'brain', sStream, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 3,
        type: 'MODEL_RESPONSE',
        model: 'gemini-4-hydrogen',
        created_at: new Date(nowMs - 4000).toISOString(),
        usage: { input_tokens: 12500, output_tokens: 480 }
      }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(cliDir, 'presence', `${sStream}.lock`),
      JSON.stringify({ pid: process.pid }),
      'utf8'
    );

    fs.writeFileSync(
      path.join(cliDir, 'brain', sSparse, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'MODEL_RESPONSE',
        model: 'gemini-3.8-flash-high',
        created_at: '2026-11-21T00:10:00Z',
        usage: { input_tokens: 1000, output_tokens: 5 }
      }) + '\n',
      'utf8'
    );

    const ledgerPath = path.join(agDir, 'pricing_ledger_v1.json');
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({
        calls: {
          [`${sDone}#162`]: {
            callId: `${sDone}#162`,
            cascadeId: sDone,
            stepIndex: 162,
            source: 'cli',
            model: 'gemini-3.8-flash-high',
            created_at: '2026-11-21T00:23:12Z',
            inputTokens: 50000,
            outputTokens: 1186,
            ttftSec: 4.34,
            streamingSec: 4.58,
            durationSec: 8.92,
            streamingTps: 259,
            tps: 133,
            status: 'final'
          },
          [`${sStream}#3`]: {
            callId: `${sStream}#3`,
            cascadeId: sStream,
            stepIndex: 3,
            source: 'cli',
            model: 'gemini-4-hydrogen',
            created_at: new Date(nowMs - 4000).toISOString(),
            timestamp: nowMs - 4000,
            inputTokens: 12500,
            outputTokens: 480,
            ttftSec: 1.0,
            status: 'streaming'
          }
        }
      }),
      'utf8'
    );

    const scan = cliMonitor.scanCliSessions({ agDir, agCliDir: cliDir, stateDir });
    const doneRow = scan.sessions.find((s) => s.sessionId === sDone);
    const streamRow = scan.sessions.find((s) => s.sessionId === sStream);
    const sparseRow = scan.sessions.find((s) => s.sessionId === sSparse);

    const expectedDesktopEval = core.evaluateGenerationExperience({
      status: 'final',
      outcomeStatus: 'final',
      outputTokens: 1186,
      ttftSec: 4.34,
      streamingSec: 4.58,
      totalDurationSec: 8.92,
      streamSpeed: 259,
      overallTps: 133
    });
    assert.equal(doneRow.speedTokPerSec, expectedDesktopEval.streamSpeed);
    assert.match(
      cliMonitor.formatCliStatusLine(doneRow),
      new RegExp(`${expectedDesktopEval.streamSpeed} tok/s`)
    );

    assert.ok(streamRow.speedTokPerSec > 0, '流式样本应实时计算 tok/s');
    assert.equal(sparseRow.speedTokPerSec, null);
    assert.match(cliMonitor.formatCliStatusLine(sparseRow), /— tok\/s/);

    assert.notEqual(
      cliMonitor.formatCliStatusLine(doneRow),
      cliMonitor.formatCliStatusLine(sparseRow)
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('16. 大于 64 KiB 的长 transcript 流式全量扫描、mtime/size 缓存命中与失效、及畸形行容错', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-full-stream-'));
  cliMonitor.clearCliMonitorScanCacheForTest();
  try {
    const cliDir = path.join(tmpDir, 'cli');
    const agDir = path.join(tmpDir, 'ag');
    const stateDir = path.join(tmpDir, 'state');
    const sid = '55555555-5555-4555-8555-555555555555';
    const logsDir = path.join(cliDir, 'brain', sid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const tPath = path.join(logsDir, 'transcript.jsonl');
    const baseMs = Date.UTC(2026, 11, 24, 10, 0, 0);
    const pad = '长文本填充_'.repeat(680);
    const lines = [];
    for (let turn = 0; turn < 12; turn += 1) {
      lines.push(
        JSON.stringify({
          step_index: turn * 2,
          type: 'USER_INPUT',
          created_at: new Date(baseMs + turn * 2000).toISOString(),
          content: `Turn ${turn + 1}: ${pad}`
        })
      );
      if (turn === 5) {
        lines.push('{malformed json line without closing brace');
      }
      lines.push(
        JSON.stringify({
          step_index: turn * 2 + 1,
          type: 'MODEL_RESPONSE',
          model: 'claude-sonnet-4-6',
          created_at: new Date(baseMs + turn * 2000 + 1000).toISOString(),
          usage: {
            input_tokens: 2000,
            cache_creation_input_tokens: 3000,
            cache_read_tokens: 4000,
            output_tokens: 1000
          }
        })
      );
    }
    fs.writeFileSync(tPath, lines.join('\n') + '\n', 'utf8');
    const fileStat = fs.statSync(tPath);
    assert.ok(fileStat.size > 65536, `fixture should exceed 64 KiB, got ${fileStat.size}`);

    const resolvedTPath =
      process.platform === 'win32' ? path.resolve(tPath).toLowerCase() : path.resolve(tPath);
    let openCount = 0;
    const origOpenSync = fs.openSync;
    fs.openSync = function patchedOpenSync(targetPath, ...rest) {
      const norm =
        process.platform === 'win32'
          ? path.resolve(String(targetPath)).toLowerCase()
          : path.resolve(String(targetPath));
      if (norm === resolvedTPath) openCount += 1;
      return origOpenSync.call(fs, targetPath, ...rest);
    };

    try {
      const scan1 = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 30000
      });
      const row1 = scan1.sessions.find((s) => s.sessionId === sid);
      assert.ok(row1);
      assert.equal(row1.turnCount, 12);
      assert.equal(row1.stepCount, 24);
      assert.equal(row1.sessionTotalTokens, 120000);
      assert.equal(row1.sessionInputTokens, 24000);
      assert.equal(row1.sessionCacheCreationTokens, 36000);
      assert.equal(row1.sessionCacheTokens, 48000);
      assert.equal(row1.sessionOutputTokens, 12000);
      assert.equal(row1.contextUsedTokens, 10000);

      const opensAfterFirst = openCount;
      assert.ok(opensAfterFirst >= 1, 'initial cold scan should open transcript.jsonl');
      const statsAfterFirst = cliMonitor.getCliMonitorScanCacheStats();
      assert.equal(statsAfterFirst.misses, 1);
      assert.equal(statsAfterFirst.hits, 0);

      const scan2 = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 31000
      });
      const row2 = scan2.sessions.find((s) => s.sessionId === sid);
      assert.equal(
        openCount,
        opensAfterFirst,
        'cached scan of unchanged transcript must perform zero file reads'
      );
      const statsAfterSecond = cliMonitor.getCliMonitorScanCacheStats();
      assert.equal(statsAfterSecond.hits, 1);
      assert.equal(statsAfterSecond.misses, 1);
      assert.equal(row2.turnCount, 12);
      assert.equal(row2.stepCount, 24);
      assert.equal(row2.sessionTotalTokens, 120000);
      assert.equal(row2.contextUsedTokens, 10000);

      const detail1 = cliMonitor.getSessionDetail({
        sessionId: sid,
        source: 'cli',
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 31000
      });
      assert.equal(detail1.ok, true);
      assert.equal(detail1.turnCount, 12);
      assert.equal(detail1.stepCount, 24);
      assert.equal(detail1.sessionTotalTokens, 120000);
      assert.equal(detail1.sessionInputTokens, 24000);
      assert.equal(detail1.sessionCacheCreationTokens, 36000);
      assert.equal(detail1.sessionCacheTokens, 48000);
      assert.equal(detail1.sessionOutputTokens, 12000);
      assert.equal(detail1.contextUsedTokens, 10000);
      assert.equal(detail1.cacheHitRate, row1.cacheHitRate);

      fs.appendFileSync(
        tPath,
        [
          JSON.stringify({
            step_index: 24,
            type: 'USER_INPUT',
            created_at: new Date(baseMs + 25000).toISOString(),
            content: 'Turn 13 follow-up'
          }),
          JSON.stringify({
            step_index: 25,
            type: 'MODEL_RESPONSE',
            model: 'claude-sonnet-4-6',
            created_at: new Date(baseMs + 26000).toISOString(),
            usage: {
              input_tokens: 3000,
              cache_creation_input_tokens: 2000,
              cache_read_tokens: 5500,
              output_tokens: 1500
            }
          })
        ].join('\n') + '\n',
        'utf8'
      );

      const scan3 = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 32000
      });
      const row3 = scan3.sessions.find((s) => s.sessionId === sid);
      assert.ok(cliMonitor.getCliMonitorScanCacheStats().invalidations >= 1);
      assert.equal(row3.turnCount, 13);
      assert.equal(row3.stepCount, 26);
      assert.equal(row3.sessionTotalTokens, 132000);
      assert.equal(row3.contextUsedTokens, 12000);

      const detail2 = cliMonitor.getSessionDetail({
        sessionId: sid,
        source: 'cli',
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 32000
      });
      assert.equal(detail2.ok, true);
      assert.equal(detail2.turnCount, 13);
      assert.equal(detail2.stepCount, 26);
      assert.equal(detail2.sessionTotalTokens, 132000);
      assert.equal(detail2.contextUsedTokens, 12000);
    } finally {
      fs.openSync = origOpenSync;
    }
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('17. getSessionDetail latestCw 来源判定：账本会话不重复计入 cacheCreationTokens，纯 transcript 回退会话完整计入', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-cw-provenance-'));
  cliMonitor.clearCliMonitorScanCacheForTest();
  try {
    const cliDir = path.join(tmpDir, 'cli');
    const agDir = path.join(tmpDir, 'ag');
    const stateDir = path.join(tmpDir, 'state');
    const sidLedger = '66666666-6666-4666-8666-666666666666';
    const sidTranscriptOnly = '77777777-7777-4777-8777-777777777777';
    fs.mkdirSync(path.join(cliDir, 'brain', sidLedger, '.system_generated', 'logs'), {
      recursive: true
    });
    fs.mkdirSync(path.join(cliDir, 'brain', sidTranscriptOnly, '.system_generated', 'logs'), {
      recursive: true
    });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const nowMs = Date.UTC(2026, 11, 24, 11, 0, 0);

    fs.writeFileSync(
      path.join(agDir, 'pricing_ledger_v1.json'),
      JSON.stringify({
        version: 1,
        calls: {
          'ledger-cw-call-1': {
            callId: 'ledger-cw-call-1',
            cascadeId: sidLedger,
            stepIndex: 1,
            source: 'cli',
            model: 'claude-sonnet-4-6',
            modelLabel: 'Claude Sonnet 4.6',
            inputTokens: 2000,
            cacheCreationInputTokens: 3000,
            cacheReadTokens: 4000,
            outputTokens: 1000,
            totalTokens: 10000,
            timestamp: nowMs - 1000,
            created_at: new Date(nowMs - 1000).toISOString(),
            date: collector.formatLocalDateKey(new Date(nowMs))
          }
        }
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cliDir, 'brain', sidLedger, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date(nowMs - 2000).toISOString(),
        content: 'Ledger-backed turn'
      }) + '\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(
        cliDir,
        'brain',
        sidTranscriptOnly,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      ),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(nowMs - 2000).toISOString(),
          content: 'Transcript-only turn'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'MODEL_RESPONSE',
          model: 'claude-sonnet-4-6',
          created_at: new Date(nowMs - 1000).toISOString(),
          usage: {
            input_tokens: 2000,
            cache_creation_input_tokens: 3000,
            cache_read_tokens: 4000,
            output_tokens: 1000
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const ledgerDetail = cliMonitor.getSessionDetail({
      sessionId: sidLedger,
      source: 'cli',
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs
    });
    assert.equal(ledgerDetail.ok, true);
    assert.ok(
      ledgerDetail.timeline.calls.length > 0,
      'ledger session should have non-empty flatCalls'
    );
    assert.equal(
      ledgerDetail.contextUsedTokens,
      10000,
      'ledger session must not double-count cacheCreationTokens'
    );
    assert.equal(ledgerDetail.sessionTotalTokens, 10000);

    const transcriptDetail = cliMonitor.getSessionDetail({
      sessionId: sidTranscriptOnly,
      source: 'cli',
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs
    });
    assert.equal(transcriptDetail.ok, true);
    assert.equal(
      transcriptDetail.timeline.calls.length,
      0,
      'transcript-only session should have empty flatCalls'
    );
    assert.equal(
      transcriptDetail.contextUsedTokens,
      10000,
      'transcript fallback must include cacheCreationTokens in contextUsedTokens'
    );
    assert.equal(transcriptDetail.sessionTotalTokens, 10000);
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('partial-window labeling in formatCliStatusLine and renderCliMonitorFrame', () => {
  const partialSession = {
    shortId: 'abc12345',
    status: 'active',
    model: 'gemini-2.5-pro',
    modelLabel: 'Gemini 2.5 Pro',
    contextUsedTokens: 10000,
    contextLimitTokens: 200000,
    contextPercent: 5,
    sessionTotalTokens: 60000,
    requestCount: 6,
    transcriptTruncated: true,
    sessionTotalIsPartial: true,
    sessionTotalScope: 'partial_tail',
    turnCount: 5,
    stepCount: 0,
    cacheHitRate: 50
  };
  const partialStatusLine = cliMonitor.formatCliStatusLine(partialSession, { columns: 160 });
  assert.ok(
    partialStatusLine.includes('累计 60.0K+ tok(部分)'),
    `truncated window must label partial total accurately, got: ${partialStatusLine}`
  );
  const partialFrame = cliMonitor.renderCliMonitorFrame({
    scannedAt: '2026-12-25T00:00:00Z',
    agCliDir: '/tmp/cli',
    sessions: [partialSession]
  });
  assert.ok(
    partialFrame.includes('累计: 60.0K+(部分) (6+ 次)'),
    `monitor frame must label partial total & request count, got: ${partialFrame}`
  );
  const unknownTruncatedLine = cliMonitor.formatCliStatusLine(
    {
      ...partialSession,
      sessionTotalTokens: 0
    },
    { columns: 160 }
  );
  assert.ok(
    unknownTruncatedLine.includes('累计 未知(已截断)'),
    `truncated window without usage totals must label unknown total, got: ${unknownTruncatedLine}`
  );
});

test('18. getSessionDetail 区分累计用量与最新上下文：两轮不等长纯 transcript（无账本）累计 11000、上下文 2000 且与 scanCliSessions 一致', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-unequal-turns-'));
  cliMonitor.clearCliMonitorScanCacheForTest();
  try {
    const cliDir = path.join(tmpDir, 'cli');
    const agDir = path.join(tmpDir, 'ag');
    const stateDir = path.join(tmpDir, 'state');
    const sid = '88888888-8888-4888-8888-888888888888';
    const logsDir = path.join(cliDir, 'brain', sid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const nowMs = Date.now();
    const tPath = path.join(logsDir, 'transcript.jsonl');

    // Turn 1: 8900 input + 100 output = 9000
    fs.writeFileSync(
      tPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(nowMs - 4000).toISOString(),
          content: 'Turn 1'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'MODEL_RESPONSE',
          model: 'claude-sonnet-4-6',
          created_at: new Date(nowMs - 3000).toISOString(),
          usage: { input_tokens: 8900, output_tokens: 100 }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const detailTurn1 = cliMonitor.getSessionDetail({
      sessionId: sid,
      source: 'cli',
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs
    });
    assert.equal(detailTurn1.ok, true);
    assert.equal(detailTurn1.contextUsedTokens, 9000);
    assert.equal(detailTurn1.sessionTotalTokens, 9000);
    assert.equal(detailTurn1.sessionTokenTotals?.totalTokens, 9000);
    assert.equal(detailTurn1.timeline.sessionTokenTotals?.totalTokens, 9000);
    assert.equal(detailTurn1.requestCount, 1);

    const scanTurn1 = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs
    });
    const listRow1 = scanTurn1.sessions.find((s) => s.sessionId === sid);
    assert.ok(listRow1);
    assert.equal(listRow1.contextUsedTokens, 9000);
    assert.equal(listRow1.sessionTotalTokens, 9000);
    assert.equal(listRow1.requestCount, 1);
    assert.equal(listRow1.sessionTotalIsPartial, false);
    assert.equal(listRow1.sessionTotalScope, 'full_transcript');
    const statusLine1 = cliMonitor.formatCliStatusLine(listRow1, { columns: 160 });
    assert.ok(
      statusLine1.includes('累计 9.0K tok'),
      `Turn 1 status line should show 9.0K total, got: ${statusLine1}`
    );

    // Append Turn 2: 1900 input + 100 output = 2000 (smaller than Turn 1)
    fs.appendFileSync(
      tPath,
      [
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          created_at: new Date(nowMs - 2000).toISOString(),
          content: 'Turn 2'
        }),
        JSON.stringify({
          step_index: 3,
          type: 'MODEL_RESPONSE',
          model: 'claude-sonnet-4-6',
          created_at: new Date(nowMs - 1000).toISOString(),
          usage: { input_tokens: 1900, output_tokens: 100 }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const detailTurn2 = cliMonitor.getSessionDetail({
      sessionId: sid,
      source: 'cli',
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: nowMs + 1000
    });
    assert.equal(detailTurn2.ok, true);
    assert.equal(
      detailTurn2.contextUsedTokens,
      2000,
      'contextUsedTokens must reflect latest turn (2000)'
    );
    assert.equal(
      detailTurn2.sessionTotalTokens,
      11000,
      'sessionTotalTokens must accumulate both turns (9000 + 2000 = 11000)'
    );
    assert.equal(detailTurn2.sessionInputTokens, 10800);
    assert.equal(detailTurn2.sessionOutputTokens, 200);
    assert.equal(
      detailTurn2.sessionTokenTotals?.totalTokens,
      11000,
      'sessionTokenTotals.totalTokens must equal cumulative 11000'
    );
    assert.equal(
      detailTurn2.timeline.sessionTokenTotals?.totalTokens,
      11000,
      'timeline.sessionTokenTotals.totalTokens must equal cumulative 11000'
    );
    assert.equal(
      detailTurn2.requestCount,
      2,
      'getSessionDetail requestCount must reflect both turns'
    );

    const scanTurn2 = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: nowMs + 1000
    });
    const listRow2 = scanTurn2.sessions.find((s) => s.sessionId === sid);
    assert.ok(listRow2);
    assert.equal(
      listRow2.contextUsedTokens,
      2000,
      'scanCliSessions contextUsedTokens must reflect latest turn (2000)'
    );
    assert.equal(
      listRow2.sessionTotalTokens,
      11000,
      'scanCliSessions sessionTotalTokens must match getSessionDetail (11000)'
    );
    assert.equal(listRow2.sessionInputTokens, 10800);
    assert.equal(listRow2.sessionOutputTokens, 200);
    assert.equal(listRow2.requestCount, 2, 'scanCliSessions requestCount must reflect both turns');
    assert.equal(listRow2.transcriptTruncated, false);
    assert.equal(listRow2.sessionTotalIsPartial, false);
    assert.equal(listRow2.sessionTotalScope, 'full_transcript');
    const statusLine2 = cliMonitor.formatCliStatusLine(listRow2, { columns: 160 });
    assert.ok(
      statusLine2.includes('累计 11.0K tok'),
      `Turn 2 status line must display 11.0K cumulative total, got: ${statusLine2}`
    );
    const frame2 = cliMonitor.renderCliMonitorFrame(scanTurn2);
    assert.ok(
      frame2.includes('累计: 11.0K (2 次)'),
      `monitor frame must display 11.0K total and 2 requests, got: ${frame2}`
    );
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('19. 大体积 transcript 追加增量读取：冷扫后热扫 0 字节、追加 16 KiB 仅增量读取新尾部且累计准确，覆写触发全量重扫', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-incremental-scan-'));
  cliMonitor.clearCliMonitorScanCacheForTest();
  try {
    const cliDir = path.join(tmpDir, 'cli');
    const agDir = path.join(tmpDir, 'ag');
    const stateDir = path.join(tmpDir, 'state');
    const sid = '99999999-9999-4999-8999-999999999999';
    const logsDir = path.join(cliDir, 'brain', sid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const baseMs = Date.UTC(2026, 11, 25, 10, 0, 0);
    const tPath = path.join(logsDir, 'transcript.jsonl');
    const pad = 'x'.repeat(8000);
    const lines = [];
    const initialTurns = 150; // ~1.25 MB
    for (let i = 0; i < initialTurns; i++) {
      lines.push(
        JSON.stringify({
          step_index: i * 2,
          type: 'USER_INPUT',
          created_at: new Date(baseMs + i * 1000).toISOString(),
          content: `Turn ${i + 1} ${pad}`
        }),
        JSON.stringify({
          step_index: i * 2 + 1,
          type: 'MODEL_RESPONSE',
          model: 'claude-sonnet-4-6',
          created_at: new Date(baseMs + i * 1000 + 500).toISOString(),
          usage: { input_tokens: 900, output_tokens: 100 }
        })
      );
    }
    fs.writeFileSync(tPath, lines.join('\n') + '\n', 'utf8');
    const initialSize = fs.statSync(tPath).size;
    assert.ok(initialSize > 1000000, `fixture should exceed 1 MB, got ${initialSize}`);

    const resolvedTPath =
      process.platform === 'win32' ? path.resolve(tPath).toLowerCase() : path.resolve(tPath);
    const trackedFds = new Set();
    let totalSyncReadBytes = 0;
    const origOpenSync = fs.openSync;
    const origReadSync = fs.readSync;
    const origCloseSync = fs.closeSync;
    fs.openSync = function patchedOpenSync(targetPath, ...rest) {
      const fd = origOpenSync.call(fs, targetPath, ...rest);
      const norm =
        process.platform === 'win32'
          ? path.resolve(String(targetPath)).toLowerCase()
          : path.resolve(String(targetPath));
      if (norm === resolvedTPath) trackedFds.add(fd);
      return fd;
    };
    fs.readSync = function patchedReadSync(fd, ...rest) {
      const n = origReadSync.call(fs, fd, ...rest);
      if (trackedFds.has(fd) && n > 0) totalSyncReadBytes += n;
      return n;
    };
    fs.closeSync = function patchedCloseSync(fd, ...rest) {
      trackedFds.delete(fd);
      return origCloseSync.call(fs, fd, ...rest);
    };

    try {
      // 1. Cold scan
      const scan1 = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 200000
      });
      const row1 = scan1.sessions.find((s) => s.sessionId === sid);
      assert.ok(row1);
      assert.equal(row1.sessionTotalTokens, initialTurns * 1000);
      assert.equal(row1.requestCount, initialTurns);

      // 2. Warm scan -> 0 bytes read
      totalSyncReadBytes = 0;
      const scan2 = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 201000
      });
      assert.equal(totalSyncReadBytes, 0, 'warm scan must read 0 bytes');
      assert.equal(
        scan2.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
        initialTurns * 1000
      );

      // 3. Append ~16 KiB -> incremental read must read << full file size
      const appendPayload =
        [
          JSON.stringify({
            step_index: initialTurns * 2,
            type: 'USER_INPUT',
            created_at: new Date(baseMs + 202000).toISOString(),
            content: `Appended turn ${'y'.repeat(16000)}`
          }),
          JSON.stringify({
            step_index: initialTurns * 2 + 1,
            type: 'MODEL_RESPONSE',
            model: 'claude-sonnet-4-6',
            created_at: new Date(baseMs + 202500).toISOString(),
            usage: { input_tokens: 1900, output_tokens: 100 }
          })
        ].join('\n') + '\n';
      fs.appendFileSync(tPath, appendPayload, 'utf8');
      const appendBytes = Buffer.byteLength(appendPayload, 'utf8');

      totalSyncReadBytes = 0;
      const scan3 = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 203000
      });
      const row3 = scan3.sessions.find((s) => s.sessionId === sid);
      assert.equal(row3.sessionTotalTokens, initialTurns * 1000 + 2000);
      assert.equal(row3.requestCount, initialTurns + 1);
      assert.equal(row3.contextUsedTokens, 2000);
      assert.ok(
        totalSyncReadBytes <= appendBytes + 4096,
        `incremental append scan must read only new bytes (+ prefix check), read ${totalSyncReadBytes} vs appended ${appendBytes} (full ${initialSize + appendBytes})`
      );

      // 4. Rewrite file from scratch (different prefix) -> must fall back to full rescan accurately
      const rewrittenPayload =
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            created_at: new Date(baseMs + 204000).toISOString(),
            content: 'Rewritten session'
          }),
          JSON.stringify({
            step_index: 1,
            type: 'MODEL_RESPONSE',
            model: 'claude-sonnet-4-6',
            created_at: new Date(baseMs + 204500).toISOString(),
            usage: { input_tokens: 4500, output_tokens: 500 }
          })
        ].join('\n') + '\n';
      fs.writeFileSync(tPath, rewrittenPayload, 'utf8');
      const scan4 = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 205000
      });
      const row4 = scan4.sessions.find((s) => s.sessionId === sid);
      assert.equal(row4.sessionTotalTokens, 5000);
      assert.equal(row4.requestCount, 1);
    } finally {
      fs.openSync = origOpenSync;
      fs.readSync = origReadSync;
      fs.closeSync = origCloseSync;
    }
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Test 20: same-prefix same-length edits, atomic replacement, and in-place rewrites invalidate incremental transcript cache while retaining append fast path', () => {
  cliMonitor.clearCliMonitorScanCacheForTest();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-same-prefix-'));
  try {
    const cliDir = path.join(tmpDir, 'ag-cli');
    const agDir = path.join(tmpDir, 'ag');
    const stateDir = path.join(tmpDir, 'state');
    const sid = '88888888-8888-4888-8888-888888888888';
    const logsDir = path.join(cliDir, 'brain', sid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const baseMs = Date.UTC(2026, 11, 25, 11, 0, 0);
    const tPath = path.join(logsDir, 'transcript.jsonl');
    const sharedPrefixUserLine = JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: new Date(baseMs).toISOString(),
      content: `Shared prefix longer than 256 bytes: ${'p'.repeat(320)}`
    });
    const turn1Line = JSON.stringify({
      step_index: 1,
      type: 'MODEL_RESPONSE',
      model: 'claude-sonnet-4-6',
      created_at: new Date(baseMs + 1000).toISOString(),
      usage: { input_tokens: 8000, output_tokens: 1000 }
    });
    const turn2Original = JSON.stringify({
      step_index: 2,
      type: 'MODEL_RESPONSE',
      model: 'claude-sonnet-4-6',
      created_at: new Date(baseMs + 2000).toISOString(),
      usage: { input_tokens: 1800, output_tokens: 200 }
    });
    const turn2EditedSameLen = JSON.stringify({
      step_index: 2,
      type: 'MODEL_RESPONSE',
      model: 'claude-sonnet-4-6',
      created_at: new Date(baseMs + 2000).toISOString(),
      usage: { input_tokens: 4800, output_tokens: 200 }
    });
    const turn3Line = JSON.stringify({
      step_index: 3,
      type: 'MODEL_RESPONSE',
      model: 'claude-sonnet-4-6',
      created_at: new Date(baseMs + 3000).toISOString(),
      usage: { input_tokens: 2700, output_tokens: 300 }
    });

    const originalContent = [sharedPrefixUserLine, turn1Line, turn2Original].join('\n') + '\n';
    const editedSameLenContent =
      [sharedPrefixUserLine, turn1Line, turn2EditedSameLen].join('\n') + '\n';
    const replacedExpandedContent =
      [sharedPrefixUserLine, turn1Line, turn2EditedSameLen, turn3Line].join('\n') + '\n';

    assert.equal(
      Buffer.byteLength(editedSameLenContent, 'utf8'),
      Buffer.byteLength(originalContent, 'utf8'),
      'edited fixture must have identical byte length'
    );
    assert.equal(
      originalContent.slice(0, 256),
      editedSameLenContent.slice(0, 256),
      'first 256 bytes must be identical'
    );

    // 1. Baseline 9000 + 2000 = 11000
    fs.writeFileSync(tPath, originalContent, 'utf8');
    const tBaseSec = Math.floor(baseMs / 1000);
    fs.utimesSync(tPath, tBaseSec, tBaseSec);
    const scanInitial = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 10000
    });
    assert.equal(scanInitial.sessions.find((s) => s.sessionId === sid).sessionTotalTokens, 11000);

    // 2. Same-length in-place edit (9000 + 5000 = 14000) with advanced mtime -> must NOT stay at 11000
    fs.writeFileSync(tPath, editedSameLenContent, 'utf8');
    fs.utimesSync(tPath, tBaseSec + 5, tBaseSec + 5);
    const scanSameLenWarm = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 20000
    });
    assert.equal(
      scanSameLenWarm.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
      14000,
      'warm scan must reflect same-length in-place edit'
    );

    cliMonitor.clearCliMonitorScanCacheForTest();
    const scanSameLenCold = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 21000
    });
    assert.equal(
      scanSameLenCold.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
      14000
    );

    // 3. Atomic replacement under same prefix with growth: 9000 + 2000 -> atomic replace with 9000 + 5000 + 3000 = 17000
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.writeFileSync(tPath, originalContent, 'utf8');
    fs.utimesSync(tPath, tBaseSec + 10, tBaseSec + 10);
    const scanBeforeAtomic = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 30000
    });
    assert.equal(
      scanBeforeAtomic.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
      11000
    );

    const atomicTmpPath = `${tPath}.atomic.tmp`;
    fs.writeFileSync(atomicTmpPath, replacedExpandedContent, 'utf8');
    fs.utimesSync(atomicTmpPath, tBaseSec + 15, tBaseSec + 15);
    fs.renameSync(atomicTmpPath, tPath);

    const scanAtomicWarm = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 35000
    });
    assert.equal(
      scanAtomicWarm.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
      17000,
      'warm scan must invalidate on atomic replacement and return 17000'
    );

    cliMonitor.clearCliMonitorScanCacheForTest();
    const scanAtomicCold = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 36000
    });
    assert.equal(
      scanAtomicCold.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
      17000
    );

    // 4. Same-inode in-place rewrite with growth under same prefix -> boundary continuity check catches it
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.writeFileSync(tPath, originalContent, 'utf8');
    fs.utimesSync(tPath, tBaseSec + 20, tBaseSec + 20);
    const scanBeforeInPlaceGrow = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 40000
    });
    assert.equal(
      scanBeforeInPlaceGrow.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
      11000
    );

    fs.writeFileSync(tPath, replacedExpandedContent, 'utf8');
    fs.utimesSync(tPath, tBaseSec + 25, tBaseSec + 25);
    const scanInPlaceGrowWarm = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 45000
    });
    assert.equal(
      scanInPlaceGrowWarm.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
      17000,
      'warm scan must detect boundary mismatch on same-inode growing rewrite'
    );

    // 5. Append fast path still works after boundary verification
    const turn4Payload =
      JSON.stringify({
        step_index: 4,
        type: 'MODEL_RESPONSE',
        model: 'claude-sonnet-4-6',
        created_at: new Date(baseMs + 46000).toISOString(),
        usage: { input_tokens: 900, output_tokens: 100 }
      }) + '\n';
    fs.appendFileSync(tPath, turn4Payload, 'utf8');
    fs.utimesSync(tPath, tBaseSec + 30, tBaseSec + 30);
    const scanAppended = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 50000
    });
    assert.equal(scanAppended.sessions.find((s) => s.sessionId === sid).sessionTotalTokens, 18000);
    assert.equal(scanAppended.sessions.find((s) => s.sessionId === sid).requestCount, 4);
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Test 21: in-place middle edit followed by append does not leave cached totals stale while retaining bounded ordinary append reads', () => {
  cliMonitor.clearCliMonitorScanCacheForTest();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-mixed-edit-append-'));
  try {
    const cliDir = path.join(tmpDir, 'ag-cli');
    const agDir = path.join(tmpDir, 'ag');
    const stateDir = path.join(tmpDir, 'state');
    const sid = '99999999-9999-4999-8999-999999999999';
    const logsDir = path.join(cliDir, 'brain', sid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const baseMs = Date.UTC(2026, 11, 25, 12, 0, 0);
    const tPath = path.join(logsDir, 'transcript.jsonl');

    // Part A: Exact reviewer repro — 2 turns (9000 + 2000) with 320-char USER_INPUT before each response.
    // Edit 9000 -> 6000 in place AND append a 3000-token turn. Prefix & boundary 256-byte samples are unchanged.
    const userMsg1 = JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: new Date(baseMs).toISOString(),
      content: 'u'.repeat(320)
    });
    const resp1Orig = JSON.stringify({
      step_index: 1,
      type: 'MODEL_RESPONSE',
      model: 'claude-sonnet-4-6',
      created_at: new Date(baseMs + 1000).toISOString(),
      usage: { input_tokens: 8000, output_tokens: 1000 }
    });
    const resp1Edited = JSON.stringify({
      step_index: 1,
      type: 'MODEL_RESPONSE',
      model: 'claude-sonnet-4-6',
      created_at: new Date(baseMs + 1000).toISOString(),
      usage: { input_tokens: 5000, output_tokens: 1000 }
    });
    const userMsg2 = JSON.stringify({
      step_index: 2,
      type: 'USER_INPUT',
      created_at: new Date(baseMs + 2000).toISOString(),
      content: 'v'.repeat(320)
    });
    const resp2 = JSON.stringify({
      step_index: 3,
      type: 'MODEL_RESPONSE',
      model: 'claude-sonnet-4-6',
      created_at: new Date(baseMs + 3000).toISOString(),
      usage: { input_tokens: 1800, output_tokens: 200 }
    });
    const userMsg3 = JSON.stringify({
      step_index: 4,
      type: 'USER_INPUT',
      created_at: new Date(baseMs + 4000).toISOString(),
      content: 'w'.repeat(320)
    });
    const resp3 = JSON.stringify({
      step_index: 5,
      type: 'MODEL_RESPONSE',
      model: 'claude-sonnet-4-6',
      created_at: new Date(baseMs + 5000).toISOString(),
      usage: { input_tokens: 2700, output_tokens: 300 }
    });

    const initialSmall = [userMsg1, resp1Orig, userMsg2, resp2].join('\n') + '\n';
    const mixedEditSmall =
      [userMsg1, resp1Edited, userMsg2, resp2, userMsg3, resp3].join('\n') + '\n';
    const initialSmallLen = Buffer.byteLength(initialSmall, 'utf8');
    assert.equal(initialSmall.slice(0, 256), mixedEditSmall.slice(0, 256));
    assert.equal(
      initialSmall.slice(initialSmallLen - 256, initialSmallLen),
      mixedEditSmall.slice(initialSmallLen - 256, initialSmallLen)
    );

    const tBaseSec = Math.floor(baseMs / 1000);
    fs.writeFileSync(tPath, initialSmall, 'utf8');
    fs.utimesSync(tPath, tBaseSec, tBaseSec);
    const scanSmall1 = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 10000
    });
    assert.equal(scanSmall1.sessions.find((s) => s.sessionId === sid).sessionTotalTokens, 11000);

    // Edit in-place in the same file (9000 -> 6000) and append 3000-token turn -> 6000 + 2000 + 3000 = 11000
    fs.writeFileSync(tPath, mixedEditSmall, 'utf8');
    fs.utimesSync(tPath, tBaseSec + 5, tBaseSec + 5);
    const scanSmallWarm = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 15000
    });
    assert.equal(
      scanSmallWarm.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
      11000,
      'warm scan must return 11000 (not stale 14000) after in-place edit + append'
    );

    cliMonitor.clearCliMonitorScanCacheForTest();
    const scanSmallCold = cliMonitor.scanCliSessions({
      agDir,
      agCliDir: cliDir,
      stateDir,
      nowMs: baseMs + 16000
    });
    assert.equal(scanSmallCold.sessions.find((s) => s.sessionId === sid).sessionTotalTokens, 11000);

    // Part B: Large (>1 MB) transcript — ordinary append stays bounded, and even an adversarial
    // middle edit + append avoiding prefix/midpoint/boundary samples converges via bounded revalidation.
    cliMonitor.clearCliMonitorScanCacheForTest();
    const largeTurns = 40;
    const pad = 'x'.repeat(28000);
    const largeLines = [];
    for (let i = 0; i < largeTurns; i += 1) {
      largeLines.push(
        JSON.stringify({
          step_index: i * 2,
          type: 'USER_INPUT',
          created_at: new Date(baseMs + i * 1000).toISOString(),
          content: `Large turn ${i}: ${pad}`
        })
      );
      largeLines.push(
        JSON.stringify({
          step_index: i * 2 + 1,
          type: 'MODEL_RESPONSE',
          model: 'claude-sonnet-4-6',
          created_at: new Date(baseMs + i * 1000 + 500).toISOString(),
          usage: { input_tokens: 9000, output_tokens: 1000 }
        })
      );
    }
    const largeInitialContent = largeLines.join('\n') + '\n';
    fs.writeFileSync(tPath, largeInitialContent, 'utf8');
    fs.utimesSync(tPath, tBaseSec + 20, tBaseSec + 20);
    const largeInitialSize = fs.statSync(tPath).size;
    assert.ok(largeInitialSize > 1024 * 1024, 'large fixture should exceed 1 MiB');

    const resolvedTPath =
      process.platform === 'win32' ? path.resolve(tPath).toLowerCase() : path.resolve(tPath);
    const trackedFds = new Set();
    let totalSyncReadBytes = 0;
    const origOpenSync = fs.openSync;
    const origReadSync = fs.readSync;
    const origCloseSync = fs.closeSync;

    fs.openSync = function patchedOpenSync(targetPath, ...rest) {
      const fd = origOpenSync.call(fs, targetPath, ...rest);
      const norm =
        process.platform === 'win32'
          ? path.resolve(String(targetPath)).toLowerCase()
          : path.resolve(String(targetPath));
      if (norm === resolvedTPath) trackedFds.add(fd);
      return fd;
    };
    fs.readSync = function patchedReadSync(fd, ...rest) {
      const n = origReadSync.call(fs, fd, ...rest);
      if (trackedFds.has(fd) && n > 0) totalSyncReadBytes += n;
      return n;
    };
    fs.closeSync = function patchedCloseSync(fd, ...rest) {
      trackedFds.delete(fd);
      return origCloseSync.call(fs, fd, ...rest);
    };

    try {
      // Cold scan
      const scanLarge1 = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 100000
      });
      assert.equal(
        scanLarge1.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
        largeTurns * 10000
      );

      // Ordinary append must stay bounded
      const ordinaryAppend =
        JSON.stringify({
          step_index: largeTurns * 2 + 1,
          type: 'MODEL_RESPONSE',
          model: 'claude-sonnet-4-6',
          created_at: new Date(baseMs + 101000).toISOString(),
          usage: { input_tokens: 2700, output_tokens: 300 }
        }) + '\n';
      fs.appendFileSync(tPath, ordinaryAppend, 'utf8');
      fs.utimesSync(tPath, tBaseSec + 25, tBaseSec + 25);
      const ordinaryAppendBytes = Buffer.byteLength(ordinaryAppend, 'utf8');

      totalSyncReadBytes = 0;
      const scanLargeAppend = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 102000
      });
      assert.equal(
        scanLargeAppend.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
        largeTurns * 10000 + 3000
      );
      assert.ok(
        totalSyncReadBytes <= ordinaryAppendBytes + 4096,
        `ordinary append read must stay bounded: read ${totalSyncReadBytes} vs appended ${ordinaryAppendBytes}`
      );

      // Adversarial edit at turn 3 (avoids prefix, midpoint, and boundary samples) + append
      const editedLines = [...largeLines];
      editedLines[3 * 2 + 1] = JSON.stringify({
        step_index: 3 * 2 + 1,
        type: 'MODEL_RESPONSE',
        model: 'claude-sonnet-4-6',
        created_at: new Date(baseMs + 3 * 1000 + 500).toISOString(),
        usage: { input_tokens: 6000, output_tokens: 1000 }
      });
      const extraAppend =
        JSON.stringify({
          step_index: largeTurns * 2 + 3,
          type: 'MODEL_RESPONSE',
          model: 'claude-sonnet-4-6',
          created_at: new Date(baseMs + 103000).toISOString(),
          usage: { input_tokens: 1700, output_tokens: 300 }
        }) + '\n';
      const mixedLargeContent = editedLines.join('\n') + '\n' + ordinaryAppend + extraAppend;
      fs.writeFileSync(tPath, mixedLargeContent, 'utf8');
      fs.utimesSync(tPath, tBaseSec + 30, tBaseSec + 30);

      // Expected total: (largeTurns * 10000 - 3000) + 3000 + 2000 = largeTurns * 10000 + 2000
      const expectedMixedTotal = largeTurns * 10000 + 2000;

      // After bounded TTL revalidation (nowMs + 70s), warm scan MUST converge to expectedMixedTotal
      const scanRevalidated = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 170000
      });
      assert.equal(
        scanRevalidated.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
        expectedMixedTotal,
        'bounded revalidation must correct mixed edit + append totals on large files'
      );

      // After full revalidation, subsequent warm scan returns to 0-byte exact cache hit
      totalSyncReadBytes = 0;
      const scanPostRevalWarm = cliMonitor.scanCliSessions({
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs: baseMs + 250000
      });
      assert.equal(totalSyncReadBytes, 0, 'warm scan after full revalidation must read 0 bytes');
      assert.equal(
        scanPostRevalWarm.sessions.find((s) => s.sessionId === sid).sessionTotalTokens,
        expectedMixedTotal
      );
    } finally {
      fs.openSync = origOpenSync;
      fs.readSync = origReadSync;
      fs.closeSync = origCloseSync;
    }
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('18. 统一 Token 归一化跨面一致性：scanCliSessions、getSessionDetail、core、ledger-export 与浏览器内联 computeCacheHitRate 全口径对齐', () => {
  const vm = require('node:vm');
  const ledgerExport = require('../lib/meter-ledger-export');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-unify-norm-'));
  cliMonitor.clearCliMonitorScanCacheForTest();
  try {
    const cliDir = path.join(tmpDir, 'cli');
    const agDir = path.join(tmpDir, 'ag');
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
    const fixtures = [
      {
        name: 'disjoint',
        sid: '11111111-1111-4111-8111-111111111111',
        expectedHitRate: 16.7,
        call: {
          callId: 'norm-call-disjoint',
          cascadeId: '11111111-1111-4111-8111-111111111111',
          stepIndex: 1,
          source: 'cli',
          model: 'claude-sonnet-4-6',
          modelLabel: 'Claude Sonnet 4.6',
          inputTokens: 4000,
          cacheCreationInputTokens: 6000,
          cacheReadTokens: 2000,
          outputTokens: 500,
          timestamp: nowMs - 4000,
          created_at: new Date(nowMs - 4000).toISOString(),
          date: collector.formatLocalDateKey(new Date(nowMs))
        }
      },
      {
        name: 'numeric_cacheCreationTokensIncluded',
        sid: '22222222-2222-4222-8222-222222222222',
        expectedHitRate: 16.7,
        call: {
          callId: 'norm-call-num-cw',
          cascadeId: '22222222-2222-4222-8222-222222222222',
          stepIndex: 1,
          source: 'cli',
          model: 'claude-sonnet-4-6',
          modelLabel: 'Claude Sonnet 4.6',
          inputTokens: 10000,
          cacheCreationInputTokens: 6000,
          cacheCreationTokensIncluded: 6000,
          cacheReadTokens: 2000,
          outputTokens: 500,
          timestamp: nowMs - 3000,
          created_at: new Date(nowMs - 3000).toISOString(),
          date: collector.formatLocalDateKey(new Date(nowMs))
        }
      },
      {
        name: 'freshInputIncludesCacheWrite',
        sid: '33333333-3333-4333-8333-333333333333',
        expectedHitRate: 16.7,
        call: {
          callId: 'norm-call-fresh-cw',
          cascadeId: '33333333-3333-4333-8333-333333333333',
          stepIndex: 1,
          source: 'cli',
          model: 'claude-sonnet-4-6',
          modelLabel: 'Claude Sonnet 4.6',
          inputTokens: 10000,
          cacheCreationInputTokens: 6000,
          freshInputIncludesCacheWrite: true,
          cacheReadTokens: 2000,
          outputTokens: 500,
          timestamp: nowMs - 2000,
          created_at: new Date(nowMs - 2000).toISOString(),
          date: collector.formatLocalDateKey(new Date(nowMs))
        }
      },
      {
        name: 'boolean_inputIncludesCache_and_cacheCreationTokensIncluded',
        sid: '44444444-4444-4444-8444-444444444444',
        expectedHitRate: 66.7,
        call: {
          callId: 'norm-call-full-incl',
          cascadeId: '44444444-4444-4444-8444-444444444444',
          stepIndex: 1,
          source: 'cli',
          model: 'claude-sonnet-4-6',
          modelLabel: 'Claude Sonnet 4.6',
          inputTokens: 12000,
          cacheCreationInputTokens: 2000,
          cacheReadTokens: 8000,
          outputTokens: 500,
          inputIncludesCache: true,
          cacheCreationTokensIncluded: true,
          timestamp: nowMs - 1000,
          created_at: new Date(nowMs - 1000).toISOString(),
          date: collector.formatLocalDateKey(new Date(nowMs))
        }
      },
      {
        name: 'snake_case_cache_read_input_tokens_alias',
        sid: '55555555-5555-4555-8555-555555555555',
        expectedHitRate: 66.7,
        call: {
          callId: 'norm-call-snake-alias',
          cascadeId: '55555555-5555-4555-8555-555555555555',
          stepIndex: 1,
          source: 'cli',
          model: 'claude-sonnet-4-6',
          modelLabel: 'Claude Sonnet 4.6',
          input_tokens: 2000,
          cache_creation_input_tokens: 2000,
          cache_read_input_tokens: 8000,
          output_tokens: 500,
          timestamp: nowMs - 500,
          created_at: new Date(nowMs - 500).toISOString(),
          date: collector.formatLocalDateKey(new Date(nowMs))
        }
      },
      {
        name: 'uncachedInputTokens_with_numeric_cacheCreationTokensIncluded',
        sid: '66666666-6666-4666-8666-666666666666',
        expectedHitRate: 66.7,
        call: {
          callId: 'norm-call-uncached-num-cw',
          cascadeId: '66666666-6666-4666-8666-666666666666',
          stepIndex: 1,
          source: 'cli',
          model: 'claude-sonnet-4-6',
          modelLabel: 'Claude Sonnet 4.6',
          uncachedInputTokens: 2000,
          cacheCreationTokensIncluded: 2000,
          cacheReadTokens: 8000,
          outputTokens: 500,
          timestamp: nowMs - 250,
          created_at: new Date(nowMs - 250).toISOString(),
          date: collector.formatLocalDateKey(new Date(nowMs))
        }
      }
    ];

    const callsMap = {};
    for (const fx of fixtures) {
      callsMap[fx.call.callId] = fx.call;
      const logDir = path.join(cliDir, 'brain', fx.sid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date(nowMs - 5000).toISOString(),
          content: fx.name
        }) + '\n',
        'utf8'
      );
    }
    fs.writeFileSync(
      path.join(agDir, 'pricing_ledger_v1.json'),
      JSON.stringify({ version: 1, calls: callsMap }),
      'utf8'
    );

    const scan = cliMonitor.scanCliSessions({ agDir, agCliDir: cliDir, stateDir, nowMs });

    // Verify computeCacheHitRate.toString() executes cleanly in a standalone browser-like VM context
    const browserFn = vm.runInNewContext(
      `(${cliMonitor.computeCacheHitRate.toString()})`,
      Object.create(null)
    );

    for (const fx of fixtures) {
      const ledgerNorm = ledgerExport.resolveNormalizedLedgerTokens(fx.call);
      const exportRow = ledgerExport.buildExportLedgerRow(fx.call, fx.call.callId);
      const grouped = core.groupSessionCallsByTurns([], [fx.call], {
        cascadeId: fx.sid,
        sessionSource: 'cli'
      });
      const scanned = scan.sessions.find((s) => s.sessionId === fx.sid);
      const detail = cliMonitor.getSessionDetail({
        sessionId: fx.sid,
        source: 'cli',
        agDir,
        agCliDir: cliDir,
        stateDir,
        nowMs
      });

      assert.ok(scanned, `${fx.name}: scanCliSessions should find session`);
      assert.equal(detail.ok, true, `${fx.name}: getSessionDetail should succeed`);

      // Total tokens = 12500 across all four surfaces
      assert.equal(
        ledgerNorm.totalTokens,
        12500,
        `${fx.name}: resolveNormalizedLedgerTokens totalTokens`
      );
      assert.equal(
        grouped.sessionTokenTotals.totalTokens,
        12500,
        `${fx.name}: core.groupSessionCallsByTurns totalTokens`
      );
      assert.equal(
        grouped.sessionTokenTotals.isConsistent,
        true,
        `${fx.name}: sessionTokenTotals.isConsistent`
      );
      assert.equal(
        scanned.sessionTotalTokens,
        12500,
        `${fx.name}: scanCliSessions sessionTotalTokens`
      );
      assert.equal(
        scanned.contextUsedTokens,
        12500,
        `${fx.name}: scanCliSessions contextUsedTokens`
      );
      assert.equal(
        detail.sessionTotalTokens,
        12500,
        `${fx.name}: getSessionDetail sessionTotalTokens`
      );
      assert.equal(
        detail.contextUsedTokens,
        12500,
        `${fx.name}: getSessionDetail contextUsedTokens`
      );

      // Cache hit rate parity across all surfaces + standalone browser computeCacheHitRate
      assert.equal(
        exportRow.cacheHitRate,
        fx.expectedHitRate,
        `${fx.name}: buildExportLedgerRow cacheHitRate`
      );
      assert.equal(
        grouped.cacheSummary.cacheReadPct,
        fx.expectedHitRate,
        `${fx.name}: core cacheSummary`
      );
      assert.equal(
        scanned.cacheHitRate,
        fx.expectedHitRate,
        `${fx.name}: scanCliSessions cacheHitRate`
      );
      assert.equal(
        detail.cacheHitRate,
        fx.expectedHitRate,
        `${fx.name}: getSessionDetail cacheHitRate`
      );
      assert.equal(
        cliMonitor.computeCacheHitRate(fx.call),
        fx.expectedHitRate,
        `${fx.name}: computeCacheHitRate`
      );
      assert.equal(
        browserFn(fx.call),
        fx.expectedHitRate,
        `${fx.name}: browser computeCacheHitRate.toString()`
      );
    }
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseTranscriptTailSummary normalizes inputIncludesCache, cacheCreationTokensIncluded, and explicit totalTokens via shared canonical spec', () => {
  const metricsSpec = require('../lib/meter-metrics-spec');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-tail-norm-'));
  try {
    // Single inputIncludesCache record -> 10500 total tokens and 80% cache hit rate
    const singlePath = path.join(tmpDir, 'single-inclusive.jsonl');
    fs.writeFileSync(
      singlePath,
      JSON.stringify({
        step_index: 1,
        created_at: '2026-12-27T10:00:00Z',
        model: 'gemini-2.5-pro',
        inputTokens: 10000,
        cacheReadTokens: 8000,
        outputTokens: 500,
        inputIncludesCache: true
      }) + '\n',
      'utf8'
    );
    const singleTail = cliMonitor.parseTranscriptTailSummary(singlePath, {
      full: true,
      bypassCache: true
    });
    assert.equal(singleTail.lastUsage.inputTokens, 2000);
    assert.equal(singleTail.lastUsage.cacheCreationTokens, 0);
    assert.equal(singleTail.lastUsage.cacheTokens, 8000);
    assert.equal(singleTail.lastUsage.outputTokens, 500);
    assert.equal(singleTail.lastUsage.totalTokens, 10500);
    assert.equal(singleTail.sessionUsage.totalTokens, 10500);
    assert.equal(cliMonitor.computeCacheHitRate(singleTail.lastUsage), 80);
    assert.equal(metricsSpec.computeTurnCacheHitRate(singleTail.lastUsage).hitPct, 80);

    // Two-record inclusive + cacheCreationTokensIncluded transcript -> 18800 session total, 8300 last turn
    const twoRecPath = path.join(tmpDir, 'two-record-repro1.jsonl');
    fs.writeFileSync(
      twoRecPath,
      [
        JSON.stringify({
          step_index: 1,
          created_at: '2026-12-27T10:00:00Z',
          model: 'gemini-2.5-pro',
          usage: {
            inputTokens: 10000,
            cacheReadTokens: 8000,
            outputTokens: 500,
            inputIncludesCache: true
          }
        }),
        JSON.stringify({
          step_index: 2,
          created_at: '2026-12-27T10:01:00Z',
          model: 'claude-sonnet-4-6',
          usage: {
            inputTokens: 6000,
            cacheCreationInputTokens: 4000,
            cacheCreationTokensIncluded: true,
            cacheReadTokens: 2000,
            outputTokens: 300
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );
    const twoTail = cliMonitor.parseTranscriptTailSummary(twoRecPath, {
      full: true,
      bypassCache: true
    });
    assert.equal(twoTail.sessionUsage.totalTokens, 18800);
    assert.equal(twoTail.lastUsage.totalTokens, 8300);
    assert.equal(twoTail.lastUsage.inputTokens, 2000);
    assert.equal(twoTail.lastUsage.cacheCreationTokens, 4000);
    assert.equal(twoTail.lastUsage.cacheTokens, 2000);
    assert.equal(twoTail.lastUsage.outputTokens, 300);
    assert.equal(twoTail.lastModelStep.totalTokens, 8300);

    // Explicit totalTokens override: applied only when >= normalized sum, never using raw sum
    const explicitPath = path.join(tmpDir, 'explicit-total.jsonl');
    fs.writeFileSync(
      explicitPath,
      [
        JSON.stringify({
          step_index: 1,
          created_at: '2026-12-27T10:00:00Z',
          model: 'gemini-2.5-pro',
          inputIncludesCache: true,
          usage: {
            inputTokens: 10000,
            cacheReadTokens: 8000,
            outputTokens: 500,
            totalTokens: 11200
          }
        }),
        JSON.stringify({
          step_index: 2,
          created_at: '2026-12-27T10:01:00Z',
          model: 'gemini-2.5-pro',
          usage: {
            inputTokens: 10000,
            cacheReadTokens: 8000,
            outputTokens: 500,
            inputIncludesCache: true,
            totalTokens: 9000
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );
    const explicitTail = cliMonitor.parseTranscriptTailSummary(explicitPath, {
      full: true,
      bypassCache: true
    });
    // Record 1: explicit 11200 >= normalized 10500 -> 11200; Record 2: explicit 9000 < normalized 10500 -> 10500
    assert.equal(explicitTail.sessionUsage.totalTokens, 21700);
    assert.equal(explicitTail.lastUsage.totalTokens, 10500);
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('multi-root CLI transcripts: scanCliSessions and getSessionDetail match 300/3 in both root orders and preserve ledger override', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cli-multiroot-reqcount-'));
  try {
    const agDir = path.join(tmpDir, 'ag-dir');
    const stateDir = path.join(tmpDir, 'state');
    const olderRoot = path.join(tmpDir, 'cli-older');
    const newerRoot = path.join(tmpDir, 'cli-newer');
    const sid = 'sess-multiroot-reqcount-001';
    const olderLogDir = path.join(olderRoot, 'brain', sid, '.system_generated', 'logs');
    const newerLogDir = path.join(newerRoot, 'brain', sid, '.system_generated', 'logs');
    fs.mkdirSync(agDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(olderLogDir, { recursive: true });
    fs.mkdirSync(newerLogDir, { recursive: true });

    const nowMs = Date.now();
    const olderTsMs = nowMs - 60_000;
    const newerTsMs = nowMs - 10_000;

    const olderTranscript = path.join(olderLogDir, 'transcript.jsonl');
    const newerTranscript = path.join(newerLogDir, 'transcript.jsonl');

    const olderLines = [
      JSON.stringify({
        step_index: 1,
        type: 'MODEL_RESPONSE',
        model: 'claude-sonnet-4-6',
        created_at: new Date(olderTsMs).toISOString(),
        usage: { input_tokens: 80, output_tokens: 20 }
      })
    ].join('\n');

    const newerLines = [
      JSON.stringify({
        step_index: 1,
        type: 'MODEL_RESPONSE',
        model: 'claude-sonnet-4-6',
        created_at: new Date(newerTsMs - 2000).toISOString(),
        usage: { input_tokens: 80, output_tokens: 20 }
      }),
      JSON.stringify({
        step_index: 2,
        type: 'MODEL_RESPONSE',
        model: 'claude-sonnet-4-6',
        created_at: new Date(newerTsMs - 1000).toISOString(),
        usage: { input_tokens: 70, output_tokens: 30 }
      }),
      JSON.stringify({
        step_index: 3,
        type: 'MODEL_RESPONSE',
        model: 'claude-sonnet-4-6',
        created_at: new Date(newerTsMs).toISOString(),
        usage: { input_tokens: 60, output_tokens: 40 }
      })
    ].join('\n');

    fs.writeFileSync(olderTranscript, `${olderLines}\n`, 'utf8');
    fs.writeFileSync(newerTranscript, `${newerLines}\n`, 'utf8');
    fs.utimesSync(olderTranscript, olderTsMs / 1000, olderTsMs / 1000);
    fs.utimesSync(newerTranscript, newerTsMs / 1000, newerTsMs / 1000);

    const rootOrders = [
      { label: '[older, newer]', dirs: [olderRoot, newerRoot] },
      { label: '[newer, older]', dirs: [newerRoot, olderRoot] }
    ];

    for (const order of rootOrders) {
      cliMonitor.clearCliMonitorScanCacheForTest();
      const scan = cliMonitor.scanCliSessions({
        agDir,
        agCliDirs: order.dirs,
        stateDir,
        nowMs,
        bypassCache: true
      });
      const scanned = scan.sessions.find((s) => s.sessionId === sid);
      assert.ok(scanned, `${order.label}: scanCliSessions should find session`);
      assert.equal(
        scanned.sessionTotalTokens,
        300,
        `${order.label}: scanCliSessions sessionTotalTokens`
      );
      assert.equal(scanned.requestCount, 3, `${order.label}: scanCliSessions requestCount`);

      const detail = cliMonitor.getSessionDetail({
        sessionId: sid,
        source: 'cli',
        agDir,
        agCliDirs: order.dirs,
        stateDir,
        nowMs
      });
      assert.equal(detail.ok, true, `${order.label}: getSessionDetail should succeed`);
      assert.equal(
        detail.sessionTotalTokens,
        300,
        `${order.label}: getSessionDetail sessionTotalTokens`
      );
      assert.equal(detail.requestCount, 3, `${order.label}: getSessionDetail requestCount`);
    }

    // Subsequent ledger override must still take precedence over transcript counts/totals in both orders
    const ledgerPath = path.join(agDir, 'pricing_ledger_v1.json');
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        calls: {
          'cli-override-1': {
            source: 'cli',
            cascadeId: sid,
            stepIndex: 1,
            model: 'claude-sonnet-4-6',
            timestampMs: newerTsMs + 1000,
            inputTokens: 200,
            outputTokens: 50,
            totalTokens: 250
          },
          'cli-override-2': {
            source: 'cli',
            cascadeId: sid,
            stepIndex: 2,
            model: 'claude-sonnet-4-6',
            timestampMs: newerTsMs + 2000,
            inputTokens: 210,
            outputTokens: 40,
            totalTokens: 250
          }
        }
      }),
      'utf8'
    );

    for (const order of rootOrders) {
      cliMonitor.clearCliMonitorScanCacheForTest();
      const scan = cliMonitor.scanCliSessions({
        agDir,
        agCliDirs: order.dirs,
        stateDir,
        nowMs: nowMs + 5000,
        bypassCache: true
      });
      const scanned = scan.sessions.find((s) => s.sessionId === sid);
      assert.ok(scanned, `${order.label} (ledger): scanCliSessions should find session`);
      assert.equal(
        scanned.sessionTotalTokens,
        500,
        `${order.label} (ledger): ledger total should override transcripts`
      );
      assert.equal(
        scanned.requestCount,
        2,
        `${order.label} (ledger): ledger requestCount should override transcripts`
      );
      assert.equal(
        scanned.sessionTotalScope,
        'ledger',
        `${order.label} (ledger): sessionTotalScope should be ledger`
      );
    }
  } finally {
    cliMonitor.clearCliMonitorScanCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
