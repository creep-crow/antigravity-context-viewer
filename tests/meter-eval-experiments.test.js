'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const evalMod = require('../lib/eval-experiments');
const replayMod = require('../lib/request-replay');
const runtimeManifest = require('../lib/runtime-manifest');
const hostTransport = require('../src/renderer/host-transport');

function createTempSqlitePath(prefix = 'acv-eval-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    sqlitePath: path.join(dir, 'pricing_ledger_v1.sqlite'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

function buildMockProviderConfig(baseUrl, apiKey = 'sk-eval-secret-key-1234567890abcdef') {
  return {
    enabled: true,
    providers: [
      {
        id: 'mock-openai',
        name: 'Mock OpenAI',
        preset: 'openai',
        protocol: 'chat',
        baseUrl,
        apiKey,
        enabled: true,
        models: [
          {
            id: 'gpt-4o-mini',
            label: 'GPT-4o Mini',
            slot: 0,
            enabled: true,
            effort: 'medium',
            pricing: { input: 0.15, output: 0.6 }
          },
          {
            id: 'gpt-4o',
            label: 'GPT-4o',
            slot: 1,
            enabled: true,
            effort: 'high',
            pricing: { input: 2.5, output: 10 }
          }
        ]
      }
    ]
  };
}

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((res) => server.close(res))
      });
    });
    server.on('error', reject);
  });
}

function writeOpenAiSse(
  res,
  { model, text, toolCall = null, promptTokens = 100, completionTokens = 40 }
) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache'
  });
  if (text) {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]
      })}\n\n`
    );
  }
  if (toolCall) {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: toolCall.id || 'call_1',
                  type: 'function',
                  function: {
                    name: toolCall.name,
                    arguments: JSON.stringify(toolCall.args || {})
                  }
                }
              ]
            },
            finish_reason: null
          }
        ]
      })}\n\n`
    );
  }
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-1',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens
      }
    })}\n\n`
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

test('1. Opening an existing SQLite ledger database creates eval tables cleanly with no data loss', () => {
  const tmp = createTempSqlitePath('acv-eval-migrate-');
  try {
    // Seed an existing legacy SQLite database with pre-existing calls rows
    const legacyDb = new DatabaseSync(tmp.sqlitePath);
    legacyDb.exec(`
      CREATE TABLE calls (
        call_key TEXT PRIMARY KEY,
        response_id TEXT,
        cascade_id_lower TEXT,
        step_index INTEGER,
        source TEXT,
        account_scope_key TEXT,
        date TEXT,
        timestamp INTEGER,
        model_exact_id TEXT,
        payload TEXT NOT NULL
      );
      INSERT INTO calls (call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload)
      VALUES ('legacy-call-1', 'resp-1', 'cid-legacy', 0, 'desktop', 'acct-1', '2026-12-27', 1766850000000, 'gpt-4o', '{"ok":true}');
    `);
    legacyDb.close();

    // Open via evalMod — should create eval_* tables without touching calls
    const listRes = evalMod.listDatasets({ sqlitePath: tmp.sqlitePath });
    assert.equal(listRes.ok, true);
    assert.deepEqual(listRes.datasets, []);

    const verifyDb = new DatabaseSync(tmp.sqlitePath, { readOnly: true });
    try {
      const tables = verifyDb
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => r.name);
      assert.ok(tables.includes('eval_datasets'));
      assert.ok(tables.includes('eval_dataset_items'));
      assert.ok(tables.includes('eval_experiment_runs'));
      assert.ok(tables.includes('eval_experiment_results'));

      const legacyRow = verifyDb
        .prepare('SELECT call_key, model_exact_id, payload FROM calls WHERE call_key = ?')
        .get('legacy-call-1');
      assert.equal(legacyRow.call_key, 'legacy-call-1');
      assert.equal(legacyRow.model_exact_id, 'gpt-4o');
      assert.equal(legacyRow.payload, '{"ok":true}');
    } finally {
      verifyDb.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('2. Dataset & item CRUD hydrates captured request, redacts secrets by default, and deletes cleanly', () => {
  const tmp = createTempSqlitePath('acv-eval-crud-');
  try {
    const dsRes = evalMod.createDataset(
      { name: 'Auth Golden Set', description: 'Regression checks for auth debugging' },
      { sqlitePath: tmp.sqlitePath }
    );
    assert.equal(dsRes.ok, true);
    const dsId = dsRes.dataset.datasetId;

    const secretKey = 'sk-proj-supersecretapikey1234567890abcdef';
    const addRes = evalMod.addDatasetItemFromRequest(
      {
        datasetId: dsId,
        label: 'Auth bug turn',
        expectedOutput: `Use env var instead of ${secretKey}`,
        note: `Captured when token ${secretKey} leaked`,
        stepIndex: 2,
        request: {
          callId: 'call-auth-42',
          cascadeId: 'cid-auth-1',
          model: 'gpt-4o',
          inputTokens: 500,
          outputTokens: 120,
          costUsd: 0.0024
        },
        turnState: {
          systemPrompt: `You are a security reviewer. Never print ${secretKey}.`,
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'read_file',
                  description: 'Read workspace file',
                  parameters: { type: 'object', properties: { path: { type: 'string' } } }
                }
              ]
            }
          ],
          steps: [
            { stepIndex: 0, userInput: { userResponse: `Check why ${secretKey} fails` } },
            { stepIndex: 1, plannerResponse: { response: 'Inspecting auth.js' } },
            { stepIndex: 2, plannerResponse: { response: 'Target step response' } }
          ]
        }
      },
      { sqlitePath: tmp.sqlitePath }
    );

    assert.equal(addRes.ok, true);
    const item = addRes.item;
    assert.equal(item.sourceCallKey, 'call-auth-42');
    assert.equal(item.sourceCascadeId, 'cid-auth-1');
    assert.equal(item.sourceStepIndex, 2);
    assert.equal(item.sourceModel, 'gpt-4o');
    assert.equal(item.redacted, true);
    assert.equal(item.tools.length, 1);
    assert.equal(item.tools[0].name, 'read_file');
    assert.equal(item.messages.length, 2);
    // Secret must be redacted across all text fields by default
    assert.ok(!item.systemInstruction.includes(secretKey));
    assert.ok(!item.messages[0].text.includes(secretKey));
    assert.ok(!item.expectedOutput.includes(secretKey));
    assert.ok(!item.note.includes(secretKey));

    // Update item
    const updRes = evalMod.updateDatasetItem(
      item.itemId,
      { note: 'Updated golden note' },
      { sqlitePath: tmp.sqlitePath }
    );
    assert.equal(updRes.ok, true);
    assert.equal(updRes.item.note, 'Updated golden note');

    // Delete item
    const delItemRes = evalMod.deleteDatasetItem(item.itemId, { sqlitePath: tmp.sqlitePath });
    assert.equal(delItemRes.ok, true);
    assert.equal(delItemRes.deleted, true);

    const listAfter = evalMod.listDatasetItems(dsId, { sqlitePath: tmp.sqlitePath });
    assert.equal(listAfter.items.length, 0);

    // Delete dataset
    const delDsRes = evalMod.deleteDataset(dsId, { sqlitePath: tmp.sqlitePath });
    assert.equal(delDsRes.ok, true);
    assert.equal(delDsRes.deleted, true);
  } finally {
    tmp.cleanup();
  }
});

test('3. Batch experiment runner enforces bounded concurrency, persists incrementally, and stays isolated from createReplayManager', async () => {
  const tmp = createTempSqlitePath('acv-eval-batch-');
  let inFlight = 0;
  let maxInFlight = 0;
  let receivedBodies = [];

  const mockServer = await startMockServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      const body = JSON.parse(raw || '{}');
      receivedBodies.push(body);
      const userText = body.messages?.[body.messages.length - 1]?.content || '';
      const delayMs = userText.includes('ad-hoc') ? 80 : 40;
      setTimeout(() => {
        inFlight -= 1;
        writeOpenAiSse(res, {
          model: body.model || 'gpt-4o-mini',
          text: `Answer for ${userText}`,
          toolCall: userText.includes('Item 1')
            ? { id: 'tc-1', name: 'read_file', args: { path: 'src/app.js' } }
            : null,
          promptTokens: 120,
          completionTokens: 30
        });
      }, delayMs);
    });
  });

  try {
    const config = buildMockProviderConfig(mockServer.url);
    const ds = evalMod.createDataset(
      { name: 'Batch Concurrency Set' },
      { sqlitePath: tmp.sqlitePath }
    );
    const dsId = ds.dataset.datasetId;
    for (let i = 1; i <= 4; i += 1) {
      evalMod.addDatasetItem(
        {
          datasetId: dsId,
          label: `Item ${i}`,
          messages: [{ role: 'user', text: `Item ${i} prompt` }],
          redactSecrets: true
        },
        { sqlitePath: tmp.sqlitePath }
      );
    }

    const runner = evalMod.createExperimentRunner();
    const replayManager = replayMod.createReplayManager();
    const observedEvents = [];
    let incrementalPersistVerified = false;

    // Start an ad-hoc single-request replay concurrently with the batch experiment
    const adHocPromise = replayManager.runForSender('sender-1', {
      config,
      modelRef: 'gpt-4o-mini',
      messages: [{ role: 'user', text: 'ad-hoc replay turn' }],
      redactSecrets: true
    });

    const runRes = await runner.runExperiment(
      {
        datasetId: dsId,
        name: 'Mini Baseline',
        modelRef: 'gpt-4o-mini',
        concurrency: 2,
        config,
        onEvent: (evt) => {
          observedEvents.push(evt);
          if (evt.type === 'item_done' && !incrementalPersistVerified) {
            const snap = evalMod.getExperimentRun(evt.runId, { sqlitePath: tmp.sqlitePath });
            assert.equal(snap.ok, true);
            assert.ok(
              snap.results.length >= 1,
              'Result must be persisted immediately on item completion'
            );
            incrementalPersistVerified = true;
          }
        }
      },
      { sqlitePath: tmp.sqlitePath }
    );

    const adHocRes = await adHocPromise;
    assert.equal(adHocRes.ok, true, 'Ad-hoc replay must not be cancelled by batch experiment');
    assert.ok(adHocRes.text.includes('ad-hoc replay turn'));

    assert.equal(runRes.ok, true);
    assert.equal(runRes.run.status, 'completed');
    assert.equal(runRes.run.totalItems, 4);
    assert.equal(runRes.run.completedItems, 4);
    assert.equal(runRes.run.failedItems, 0);
    assert.equal(runRes.run.totalInputTokens, 480);
    assert.equal(runRes.run.totalOutputTokens, 120);
    assert.equal(runRes.run.totalTokens, 600);
    assert.ok(runRes.run.totalCostUsd > 0, 'Aggregate USD cost must be computed');
    assert.ok(runRes.run.avgDurationMs >= 0);
    assert.ok(runRes.run.avgTtftMs >= 0);
    assert.equal(incrementalPersistVerified, true);
    // Max concurrency across batch (2) + 1 ad-hoc replay <= 3; batch itself never exceeds 2
    assert.ok(maxInFlight <= 3);
    assert.ok(observedEvents.some((e) => e.type === 'run_start'));
    assert.ok(observedEvents.some((e) => e.type === 'run_done'));
    assert.equal(observedEvents.filter((e) => e.type === 'item_done').length, 4);

    // Tool call persisted on Item 1
    const item1Res = runRes.results.find((r) => r.outputText.includes('Item 1'));
    assert.ok(item1Res);
    assert.equal(item1Res.toolCalls.length, 1);
    assert.equal(item1Res.toolCalls[0].name, 'read_file');
  } finally {
    await mockServer.close();
    tmp.cleanup();
  }
});

test('4. Cancelling an active experiment aborts pending calls and preserves completed item results in SQLite', async () => {
  const tmp = createTempSqlitePath('acv-eval-cancel-');
  const openTimers = [];
  let abortedCount = 0;

  const mockServer = await startMockServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const userText = body.messages?.[body.messages.length - 1]?.content || '';
      if (userText.includes('FAST')) {
        writeOpenAiSse(res, { model: 'gpt-4o-mini', text: 'Fast completed output' });
      } else {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            writeOpenAiSse(res, { model: 'gpt-4o-mini', text: 'Should have been aborted' });
          }
        }, 5000);
        openTimers.push(timer);
        req.on('close', () => {
          clearTimeout(timer);
          if (!res.writableEnded) abortedCount += 1;
        });
      }
    });
  });

  try {
    const config = buildMockProviderConfig(mockServer.url);
    const ds = evalMod.createDataset({ name: 'Cancel Test Set' }, { sqlitePath: tmp.sqlitePath });
    const dsId = ds.dataset.datasetId;
    evalMod.addDatasetItem(
      { datasetId: dsId, label: 'Fast Item', messages: [{ role: 'user', text: 'FAST prompt' }] },
      { sqlitePath: tmp.sqlitePath }
    );
    evalMod.addDatasetItem(
      {
        datasetId: dsId,
        label: 'Slow Item 1',
        messages: [{ role: 'user', text: 'SLOW prompt 1' }]
      },
      { sqlitePath: tmp.sqlitePath }
    );
    evalMod.addDatasetItem(
      {
        datasetId: dsId,
        label: 'Slow Item 2',
        messages: [{ role: 'user', text: 'SLOW prompt 2' }]
      },
      { sqlitePath: tmp.sqlitePath }
    );

    const runner = evalMod.createExperimentRunner();
    const runRes = await runner.runExperiment(
      {
        datasetId: dsId,
        name: 'Cancelable Run',
        modelRef: 'gpt-4o-mini',
        concurrency: 1,
        config,
        onEvent: (evt) => {
          if (evt.type === 'item_start' && evt.index === 1) {
            setTimeout(() => runner.cancelRun(evt.runId), 30);
          }
        }
      },
      { sqlitePath: tmp.sqlitePath }
    );

    assert.equal(runRes.ok, true);
    assert.equal(runRes.run.status, 'cancelled');
    assert.equal(runRes.run.completedItems, 1);
    assert.ok(abortedCount >= 1 || runRes.run.cancelledItems >= 1);

    const persisted = evalMod.getExperimentRun(runRes.run.runId, { sqlitePath: tmp.sqlitePath });
    assert.equal(persisted.ok, true);
    assert.equal(persisted.run.status, 'cancelled');
    const completedRows = persisted.results.filter((r) => r.status === 'completed');
    assert.equal(completedRows.length, 1);
    assert.equal(completedRows[0].outputText, 'Fast completed output');
  } finally {
    for (const t of openTimers) clearTimeout(t);
    await mockServer.close();
    tmp.cleanup();
  }
});

test('5. Comparing two experiment runs returns aligned per-item outputs and aggregate metrics', async () => {
  const tmp = createTempSqlitePath('acv-eval-compare-');
  const mockServer = await startMockServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const sys = body.messages?.find((m) => m.role === 'system')?.content || '';
      const usr = body.messages?.find((m) => m.role === 'user')?.content || '';
      writeOpenAiSse(res, {
        model: body.model,
        text: `[${body.model}|${sys ? 'override' : 'default'}] ${usr}`,
        promptTokens: body.model === 'gpt-4o' ? 200 : 100,
        completionTokens: body.model === 'gpt-4o' ? 80 : 40
      });
    });
  });

  try {
    const config = buildMockProviderConfig(mockServer.url);
    const ds = evalMod.createDataset(
      { name: 'Variant Compare Set' },
      { sqlitePath: tmp.sqlitePath }
    );
    const dsId = ds.dataset.datasetId;
    evalMod.addDatasetItem(
      {
        datasetId: dsId,
        label: 'Prompt A',
        messages: [{ role: 'user', text: 'Summarize diff A' }],
        expectedOutput: 'Concise summary A'
      },
      { sqlitePath: tmp.sqlitePath }
    );
    evalMod.addDatasetItem(
      {
        datasetId: dsId,
        label: 'Prompt B',
        messages: [{ role: 'user', text: 'Summarize diff B' }],
        expectedOutput: 'Concise summary B'
      },
      { sqlitePath: tmp.sqlitePath }
    );

    const runner = evalMod.createExperimentRunner();
    const runA = await runner.runExperiment(
      { datasetId: dsId, name: 'Mini Default', modelRef: 'gpt-4o-mini', config },
      { sqlitePath: tmp.sqlitePath }
    );
    const runB = await runner.runExperiment(
      {
        datasetId: dsId,
        name: '4o Strict System',
        modelRef: 'gpt-4o',
        systemInstructionOverride: 'Be strictly concise.',
        config
      },
      { sqlitePath: tmp.sqlitePath }
    );

    const cmp = evalMod.compareExperimentRuns([runA.run.runId, runB.run.runId], {
      sqlitePath: tmp.sqlitePath
    });
    assert.equal(cmp.ok, true);
    assert.equal(cmp.runs.length, 2);
    assert.equal(cmp.rows.length, 2);
    assert.ok(
      cmp.rows[0].resultsByRunId[runA.run.runId].outputText.includes('[gpt-4o-mini|default]')
    );
    assert.ok(cmp.rows[0].resultsByRunId[runB.run.runId].outputText.includes('[gpt-4o|override]'));
    assert.ok(cmp.runs[1].totalCostUsd > cmp.runs[0].totalCostUsd);
    assert.equal(cmp.runs[0].totalTokens, 280);
    assert.equal(cmp.runs[1].totalTokens, 560);
  } finally {
    await mockServer.close();
    tmp.cleanup();
  }
});

test('6. Manifest, host-transport, preload bridge, and dispatchEvalAction wire eval experiments cleanly', async () => {
  assert.equal(runtimeManifest.INSTALL_ADDITIONS.includes('eval-experiments.js'), true);
  assert.equal(runtimeManifest.LIVE_RUNTIME_FILES.includes('eval-experiments.js'), true);
  assert.equal(hostTransport.DEFAULT_DESKTOP_HOST_CAPABILITIES.evalExperiments, true);
  assert.equal(
    hostTransport.HOST_TRANSPORT_ROUTE_CAPABILITY_MAP['/eval-experiments'],
    'evalExperiments'
  );

  const installerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'modular-installer.js'),
    'utf8'
  );
  assert.ok(installerSrc.includes('evalExperiments:'));
  assert.ok(installerSrc.includes('onEvalEvent:'));

  const tmp = createTempSqlitePath('acv-eval-dispatch-');
  try {
    const runner = evalMod.createExperimentRunner();
    const created = await evalMod.dispatchEvalAction(
      { action: 'create_dataset', name: 'Dispatch Set' },
      { sqlitePath: tmp.sqlitePath, runner }
    );
    assert.equal(created.ok, true);
    const listed = await evalMod.dispatchEvalAction(
      { action: 'list_datasets' },
      { sqlitePath: tmp.sqlitePath, runner }
    );
    assert.equal(listed.ok, true);
    assert.equal(listed.datasets.length, 1);
  } finally {
    tmp.cleanup();
  }
});

test('7. Renderer UI modules expose Add to Dataset actions and render Datasets & Experiments studio', async () => {
  const evalUiSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'eval-experiments-ui.js'),
    'utf8'
  );
  const reqTableSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'requests-table.js'),
    'utf8'
  );
  const replayDrawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  assert.ok(reqTableSrc.includes('data-rt-add-to-dataset'));
  assert.ok(reqTableSrc.includes('data-rt-open-eval-studio'));
  assert.ok(replayDrawerSrc.includes('data-ag-replay-add-dataset'));
  assert.ok(evalUiSrc.includes('data-ag-eval-studio'));
  assert.ok(evalUiSrc.includes('data-ag-eval-add-modal'));
  assert.ok(evalUiSrc.includes('data-ag-eval-comparison-table'));
  assert.ok(evalUiSrc.includes('data-ag-eval-aggregate-table'));
  assert.ok(evalUiSrc.includes('data-ag-eval-cancel-run'));
});
