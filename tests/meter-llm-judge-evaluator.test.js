'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  upsertSqliteLedgerCallsSync,
  querySqliteLedgerPageSync,
  withPricingDatabaseSync
} = require('../lib/meter-storage');
const {
  DEFAULT_USER_FEEDBACK_SPEC,
  upsertAnnotationConfig,
  upsertRequestAnnotation,
  listRequestAnnotations,
  dispatchRequestAnnotationsAction
} = require('../lib/meter-annotations');
const evalMod = require('../lib/meter-evaluator');
const runtimeManifest = require('../lib/runtime-manifest');
const { createLiveRequestHandler } = require('../lib/live-host');
const requestsTable = require('../src/renderer/requests-table');

function makeTempLedger() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-llm-judge-'));
  const ledgerJsonPath = path.join(dir, 'pricing-ledger.json');
  return {
    dir,
    ledgerJsonPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

function buildMockProviderConfig(baseUrl, apiKey = 'sk-judge-provider-secret-99887766') {
  return {
    enabled: true,
    providers: [
      {
        id: 'mock-judge-provider',
        name: 'Mock Judge Provider',
        preset: 'openai',
        protocol: 'chat',
        baseUrl,
        apiKey,
        enabled: true,
        models: [
          {
            id: 'gpt-4o-mini',
            label: 'GPT-4o Mini Judge',
            slot: 0,
            enabled: true,
            pricing: { input: 0.15, output: 0.6 }
          },
          {
            id: 'gpt-4o',
            label: 'GPT-4o Judge',
            slot: 1,
            enabled: true,
            pricing: { input: 2.5, output: 10 }
          }
        ]
      }
    ]
  };
}

function startMockJudgeServer(responder) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString('utf8');
      });
      req.on('end', async () => {
        let parsed = null;
        try {
          parsed = JSON.parse(body);
        } catch {}
        await responder(req, res, parsed, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((done) => server.close(done))
      });
    });
    server.on('error', reject);
  });
}

function sendOpenAiSseJson(
  res,
  contentText,
  usage = { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 }
) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  const chunk1 = {
    id: 'chatcmpl-judge-1',
    object: 'chat.completion.chunk',
    model: 'gpt-4o-mini',
    choices: [{ index: 0, delta: { role: 'assistant', content: contentText }, finish_reason: null }]
  };
  const chunk2 = {
    id: 'chatcmpl-judge-1',
    object: 'chat.completion.chunk',
    model: 'gpt-4o-mini',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage
  };
  res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function seedCalls(ledgerJsonPath, calls) {
  const res = upsertSqliteLedgerCallsSync(ledgerJsonPath, {
    version: '1.0.0',
    updatedAt: new Date().toISOString(),
    upserts: calls.map((c) => ({ key: c.callId, value: c }))
  });
  assert.equal(res.ok, true);
}

test('1. SQLite schema creates evaluator_templates and evaluation_runs and seeds 3 built-in templates', () => {
  const tmp = makeTempLedger();
  try {
    seedCalls(tmp.ledgerJsonPath, [
      {
        callId: 'call-seed-1',
        cascadeId: 'cid-1',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        timestamp: Date.now(),
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150
      }
    ]);

    const tplRes = evalMod.listEvaluatorTemplates({ ledgerJsonPath: tmp.ledgerJsonPath });
    assert.equal(tplRes.ok, true);
    const keys = tplRes.templates.map((t) => t.templateKey);
    assert.ok(keys.includes('builtin_correctness'));
    assert.ok(keys.includes('builtin_hallucination'));
    assert.ok(keys.includes('builtin_tool_use'));
    for (const t of tplRes.templates) {
      assert.equal(t.configKey, 'user_feedback');
      assert.equal(t.isBuiltin, true);
    }

    const tables = withPricingDatabaseSync(tmp.ledgerJsonPath, true, (db) =>
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('evaluator_templates', 'evaluation_runs') ORDER BY name"
        )
        .all()
        .map((r) => r.name)
    );
    assert.deepEqual(tables, ['evaluation_runs', 'evaluator_templates']);
  } finally {
    tmp.cleanup();
  }
});

test('2. Evaluator template CRUD validates rubric binding, model slug, and built-in delete protection', () => {
  const tmp = makeTempLedger();
  try {
    const cfg = buildMockProviderConfig('http://127.0.0.1:9999/v1');
    const modelsRes = evalMod.listEvaluatorModels({ config: cfg });
    assert.equal(modelsRes.ok, true);
    assert.ok(modelsRes.models.length >= 2);
    const validSlug = modelsRes.models[0].slug;

    // Missing prompt rejected
    const missingPrompt = evalMod.upsertEvaluatorTemplate(
      { templateKey: 'custom_bad', name: 'Bad', userPromptTemplate: '' },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(missingPrompt.ok, false);
    assert.equal(missingPrompt.error, 'user_prompt_template_required');

    // Missing rubric rejected
    const missingRubric = evalMod.upsertEvaluatorTemplate(
      {
        templateKey: 'custom_bad_rubric',
        name: 'Bad Rubric',
        configKey: 'nonexistent_rubric',
        userPromptTemplate: 'Grade {{output}}'
      },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(missingRubric.ok, false);
    assert.equal(missingRubric.error, 'rubric_config_not_found');

    // Invalid model slug rejected
    const badModel = evalMod.upsertEvaluatorTemplate(
      {
        templateKey: 'custom_bad_model',
        name: 'Bad Model',
        configKey: 'user_feedback',
        modelSlug: 'nonexistent-model-xyz',
        userPromptTemplate: 'Grade {{output}}'
      },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(badModel.ok, false);
    assert.equal(badModel.error, 'invalid_model_slug');

    // Create custom rubric and bind template to it
    const rubricRes = upsertAnnotationConfig(
      {
        configKey: 'code_quality',
        name: 'Code Quality',
        kind: 'composite',
        spec: DEFAULT_USER_FEEDBACK_SPEC
      },
      { ledgerJsonPath: tmp.ledgerJsonPath }
    );
    assert.equal(rubricRes.ok, true);

    const created = evalMod.upsertEvaluatorTemplate(
      {
        templateKey: 'custom_code_review',
        name: 'Custom Code Review',
        description: 'Checks code safety',
        configKey: 'code_quality',
        modelSlug: validSlug,
        systemPrompt: 'Return JSON only.',
        userPromptTemplate: 'Review {{input}} -> {{output}}'
      },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(created.ok, true);
    assert.equal(created.template.templateKey, 'custom_code_review');
    assert.equal(created.template.configKey, 'code_quality');
    assert.equal(created.template.modelSlug, validSlug);
    assert.equal(created.template.isBuiltin, false);

    // Edit custom template
    const edited = evalMod.upsertEvaluatorTemplate(
      {
        templateKey: 'custom_code_review',
        name: 'Custom Code Review v2',
        configKey: 'code_quality',
        modelSlug: validSlug,
        userPromptTemplate: 'Review v2 {{output}}'
      },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(edited.ok, true);
    assert.equal(edited.template.name, 'Custom Code Review v2');

    // Built-in delete protected
    const delBuiltin = evalMod.deleteEvaluatorTemplate(
      { templateKey: 'builtin_correctness' },
      { ledgerJsonPath: tmp.ledgerJsonPath }
    );
    assert.equal(delBuiltin.ok, false);
    assert.equal(delBuiltin.error, 'builtin_template_protected');

    // Delete custom template succeeds
    const delCustom = evalMod.deleteEvaluatorTemplate(
      { templateKey: 'custom_code_review' },
      { ledgerJsonPath: tmp.ledgerJsonPath }
    );
    assert.equal(delCustom.ok, true);
    assert.equal(delCustom.deleted, 1);
  } finally {
    tmp.cleanup();
  }
});

test('3. Single-call evaluation redacts secrets & PII before outbound generate() and persists llm_judge annotation alongside manual UI rating', async () => {
  const tmp = makeTempLedger();
  const capturedBodies = [];
  const server = await startMockJudgeServer((_req, res, parsed, rawBody) => {
    capturedBodies.push({ parsed, rawBody });
    sendOpenAiSseJson(
      res,
      '```json\n{"booleanValue": true, "numericValue": 5, "labels": ["accurate", "helpful"], "reasoning": "Grounded and accurate answer."}\n```'
    );
  });

  try {
    const cfg = buildMockProviderConfig(server.url);
    const callId = 'call-redact-1';
    seedCalls(tmp.ledgerJsonPath, [
      {
        callId,
        cascadeId: 'cid-redact',
        stepIndex: 1,
        model: 'claude-sonnet-4-5',
        timestamp: Date.now(),
        inputTokens: 200,
        outputTokens: 80,
        totalTokens: 280,
        input:
          'My API key is sk-live-secret1234567890abcdef and email is alice@example.com in /Users/alice/secrets.env',
        output:
          'Confirmed token Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123 at C:\\Users\\alice\\config.json',
        toolCalls: [
          {
            name: 'read_file',
            args: { path: '/home/alice/id_rsa', api_key: 'sk-proj-toolsecret9876543210' }
          }
        ]
      }
    ]);

    // Save a manual UI annotation first
    const manualRes = upsertRequestAnnotation(
      {
        callKey: callId,
        configKey: 'user_feedback',
        scoreName: 'user_feedback',
        booleanValue: false,
        numericValue: 2,
        labels: ['incomplete'],
        note: 'Manual human review',
        source: 'ui'
      },
      { ledgerJsonPath: tmp.ledgerJsonPath }
    );
    assert.equal(manualRes.ok, true);

    // Run LLM judge evaluation
    const evalRes = await evalMod.evaluateSingleRequest(
      {
        callKey: callId,
        templateKey: 'builtin_correctness'
      },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(evalRes.ok, true, evalRes.message || evalRes.error);
    assert.equal(evalRes.annotation.source, 'llm_judge');
    assert.equal(evalRes.annotation.booleanValue, true);
    assert.equal(evalRes.annotation.numericValue, 5);
    assert.deepEqual(evalRes.annotation.labels, ['accurate', 'helpful']);
    assert.equal(evalRes.annotation.note, 'Grounded and accurate answer.');
    assert.equal(evalRes.telemetry.telemetryTag, 'llm_judge');
    assert.ok(evalRes.redactionStats.total > 0);

    // Verify outbound request had ZERO raw secrets, emails, or home paths
    assert.equal(capturedBodies.length, 1);
    const outbound = capturedBodies[0].rawBody;
    assert.equal(outbound.includes('sk-live-secret1234567890abcdef'), false);
    assert.equal(outbound.includes('sk-proj-toolsecret9876543210'), false);
    assert.equal(outbound.includes('alice@example.com'), false);
    assert.equal(outbound.includes('/Users/alice/secrets.env'), false);
    assert.equal(outbound.includes('/home/alice/id_rsa'), false);
    assert.equal(outbound.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.ok(outbound.includes('[REDACTED_'));

    // Verify both UI and llm_judge annotations coexist on the same request
    const listRes = listRequestAnnotations(
      { callKey: callId },
      { ledgerJsonPath: tmp.ledgerJsonPath }
    );
    assert.equal(listRes.ok, true);
    const sources = listRes.annotations.map((a) => a.source).sort();
    assert.deepEqual(sources, ['llm_judge', 'ui']);
  } finally {
    await server.close();
    tmp.cleanup();
  }
});

test('4. Malformed or out-of-range judge JSON fails cleanly without saving partial annotations', async () => {
  const tmp = makeTempLedger();
  let mode = 'malformed';
  const server = await startMockJudgeServer((_req, res) => {
    if (mode === 'malformed') {
      sendOpenAiSseJson(res, 'This is not JSON at all, sorry!');
    } else if (mode === 'out_of_range') {
      sendOpenAiSseJson(
        res,
        JSON.stringify({
          booleanValue: true,
          numericValue: 99,
          labels: ['accurate'],
          reasoning: 'Too high'
        })
      );
    }
  });

  try {
    const cfg = buildMockProviderConfig(server.url);
    const callId = 'call-bad-json-1';
    seedCalls(tmp.ledgerJsonPath, [
      {
        callId,
        cascadeId: 'cid-bad',
        stepIndex: 0,
        model: 'gpt-4o',
        timestamp: Date.now(),
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150
      }
    ]);

    const res1 = await evalMod.evaluateSingleRequest(
      { callKey: callId, templateKey: 'builtin_correctness' },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(res1.ok, false);
    assert.match(res1.error, /invalid_judge_output/);

    mode = 'out_of_range';
    const res2 = await evalMod.evaluateSingleRequest(
      { callKey: callId, templateKey: 'builtin_correctness' },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(res2.ok, false);
    assert.match(res2.error, /invalid_judge_output:numeric_above_max/);

    // Confirm no partial annotation was saved
    const listRes = listRequestAnnotations(
      { callKey: callId },
      { ledgerJsonPath: tmp.ledgerJsonPath }
    );
    assert.equal(listRes.annotations.length, 0);
  } finally {
    await server.close();
    tmp.cleanup();
  }
});

test('5. Batch evaluation enforces concurrency cap, tracks progress, integrates with ledger filters, and supports cancellation', async () => {
  const tmp = makeTempLedger();
  let inFlight = 0;
  let maxInFlight = 0;
  let callIndex = 0;
  let delayMs = 30;

  const server = await startMockJudgeServer(async (_req, res) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const myIdx = ++callIndex;
    await new Promise((r) => setTimeout(r, delayMs));
    inFlight -= 1;
    if (myIdx === 2) {
      // Simulate one failed item with malformed JSON
      sendOpenAiSseJson(res, 'broken{json');
      return;
    }
    const isPos = myIdx % 2 === 1;
    sendOpenAiSseJson(
      res,
      JSON.stringify({
        booleanValue: isPos,
        numericValue: isPos ? 5 : 1,
        labels: isPos ? ['accurate'] : ['hallucination'],
        reasoning: `Batch grade #${myIdx}`
      })
    );
  });

  try {
    const cfg = buildMockProviderConfig(server.url);
    const now = Date.now();
    const seededCalls = Array.from({ length: 6 }, (_, i) => ({
      callId: `call-batch-${i + 1}`,
      cascadeId: `cid-batch-${i + 1}`,
      stepIndex: 0,
      model: i < 4 ? 'claude-sonnet-4-5' : 'gemini-2.5-flash',
      timestamp: now - i * 1000,
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      input: `Prompt ${i + 1}`,
      output: `Response ${i + 1}`
    }));
    seedCalls(tmp.ledgerJsonPath, seededCalls);

    // Preview filtered batch (only claude-sonnet-4-5 -> 4 requests)
    const preview = evalMod.previewBatchEvaluation(
      { filter: { models: ['claude-sonnet-4-5'] } },
      { ledgerJsonPath: tmp.ledgerJsonPath }
    );
    assert.equal(preview.ok, true);
    assert.equal(preview.estimatedCount, 4);

    // Start batch with concurrency=2
    const startRes = await evalMod.startBatchEvaluation(
      {
        templateKey: 'builtin_hallucination',
        filter: { models: ['claude-sonnet-4-5'] },
        concurrency: 2
      },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(startRes.ok, true);
    assert.ok(startRes.runId);

    await evalMod.waitForEvaluationRun(startRes.runId);
    const runRes = evalMod.getEvaluationRun(startRes.runId, { ledgerJsonPath: tmp.ledgerJsonPath });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.run.status, 'completed');
    assert.equal(runRes.run.totalCount, 4);
    assert.equal(runRes.run.completedCount, 3);
    assert.equal(runRes.run.failedCount, 1);
    assert.equal(runRes.run.telemetryTag, 'llm_judge');
    assert.ok(maxInFlight <= 2, `Expected maxInFlight <= 2, got ${maxInFlight}`);

    // Confirm primary calls table still has only the 6 original user calls (judge telemetry isolated)
    const callsCount = withPricingDatabaseSync(
      tmp.ledgerJsonPath,
      true,
      (db) => db.prepare('SELECT COUNT(*) AS c FROM calls').get().c
    );
    assert.equal(callsCount, 6);

    // Confirm existing ledger filters return judge-scored requests
    const annotatedPage = querySqliteLedgerPageSync(
      tmp.ledgerJsonPath,
      { annotationFilter: 'annotated', limit: 50 },
      {}
    );
    assert.equal(annotatedPage.totalCount, 3);

    const positivePage = querySqliteLedgerPageSync(
      tmp.ledgerJsonPath,
      { annotationFilter: 'positive', limit: 50 },
      {}
    );
    assert.ok(positivePage.totalCount >= 1);

    const negativePage = querySqliteLedgerPageSync(
      tmp.ledgerJsonPath,
      { annotationFilter: 'negative', limit: 50 },
      {}
    );
    assert.ok(negativePage.totalCount >= 1);

    // Test explicit cancellation
    delayMs = 150;
    const cancelStart = await evalMod.startBatchEvaluation(
      {
        templateKey: 'builtin_tool_use',
        callKeys: seededCalls.map((c) => c.callId),
        concurrency: 1
      },
      { ledgerJsonPath: tmp.ledgerJsonPath, config: cfg }
    );
    assert.equal(cancelStart.ok, true);
    await new Promise((r) => setTimeout(r, 40));
    const cancelRes = evalMod.cancelEvaluationRun(cancelStart.runId, {
      ledgerJsonPath: tmp.ledgerJsonPath
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.run.status, 'canceled');
    await evalMod.waitForEvaluationRun(cancelStart.runId);
    const afterCancel = evalMod.getEvaluationRun(cancelStart.runId, {
      ledgerJsonPath: tmp.ledgerJsonPath
    });
    assert.equal(afterCancel.run.status, 'canceled');
    assert.ok(afterCancel.run.completedCount < 6);
  } finally {
    await server.close();
    tmp.cleanup();
  }
});

test('6. dispatchRequestAnnotationsAction, HTTP /request-annotations, and runtime-manifest expose evaluator actions', async () => {
  const tmp = makeTempLedger();
  try {
    assert.ok(runtimeManifest.CORE_SHARED_RUNTIME_FILES.includes('meter-evaluator.js'));

    const listRes = await dispatchRequestAnnotationsAction(
      { action: 'list_evaluator_templates' },
      { ledgerJsonPath: tmp.ledgerJsonPath }
    );
    assert.equal(listRes.ok, true);
    assert.ok(listRes.templates.length >= 3);

    const saveRes = await dispatchRequestAnnotationsAction(
      {
        action: 'upsert_evaluator_template',
        template: {
          templateKey: 'dispatch_tpl',
          name: 'Dispatch Template',
          configKey: 'user_feedback',
          userPromptTemplate: 'Check {{output}}'
        }
      },
      { ledgerJsonPath: tmp.ledgerJsonPath }
    );
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.template.templateKey, 'dispatch_tpl');

    // Test HTTP GET /request-annotations?action=list_evaluator_templates
    const secret = 'test-live-token-judge';
    const origin = 'http://127.0.0.1:4321';
    const handler = createLiveRequestHandler({
      secret,
      getAllowedOrigins: () => new Set([origin])
    });
    const httpServer = http.createServer(handler);
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    try {
      const port = httpServer.address().port;
      const bodyText = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/request-annotations?action=list_evaluator_templates',
            method: 'GET',
            headers: {
              Origin: origin,
              'x-ag-context-token': secret,
              Connection: 'close'
            }
          },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve({ statusCode: res.statusCode, data }));
          }
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(bodyText.statusCode, 200);
      const parsed = JSON.parse(bodyText.data);
      assert.equal(parsed.ok, true);
      assert.ok(Array.isArray(parsed.templates) && parsed.templates.length >= 3);
    } finally {
      httpServer.closeAllConnections?.();
      await new Promise((r) => httpServer.close(r));
    }
  } finally {
    tmp.cleanup();
  }
});

test('7. RequestsTable UI renders judge vs human badges, detail Evaluate action, template editor modal, and batch progress bar with cancel', async () => {
  // Minimal mock DOM matching requests-table.js expectations
  class MockClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    add(...cls) {
      cls.forEach((c) => c && this.set.add(c));
      this.el._className = [...this.set].join(' ');
    }
    remove(...cls) {
      cls.forEach((c) => this.set.delete(c));
      this.el._className = [...this.set].join(' ');
    }
    toggle(c, force) {
      if (force === true) this.set.add(c);
      else if (force === false) this.set.delete(c);
      else if (this.set.has(c)) this.set.delete(c);
      else this.set.add(c);
      this.el._className = [...this.set].join(' ');
    }
    contains(c) {
      return this.set.has(c);
    }
  }
  class MockEl {
    constructor(tag, doc) {
      this.tagName = String(tag).toUpperCase();
      this.ownerDocument = doc;
      this.children = [];
      this.attrs = new Map();
      this.listeners = new Map();
      this.style = {
        setProperty() {},
        removeProperty() {},
        getPropertyValue() {
          return '';
        }
      };
      this._className = '';
      this.classList = new MockClassList(this);
      this._textContent = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.isConnected = true;
      this.clientWidth = 1200;
      this.parentElement = null;
      this.parentNode = null;
    }
    get childNodes() {
      return this.children;
    }
    get options() {
      return this.children;
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this.classList.set = new Set(
        String(v || '')
          .split(/\s+/)
          .filter(Boolean)
      );
      this._className = [...this.classList.set].join(' ');
    }
    get textContent() {
      return this.children.length
        ? this.children.map((c) => c.textContent).join('')
        : this._textContent;
    }
    set textContent(v) {
      this.children = [];
      this._textContent = v == null ? '' : String(v);
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this.attrs.has(k);
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild?.(child);
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      const idx = this.children.indexOf(ref);
      child.parentElement = this;
      child.parentNode = this;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentElement = null;
      child.parentNode = null;
    }
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) {
        if (n && n.tagName === '#DOCUMENT-FRAGMENT') {
          for (const fc of n.children.slice()) this.appendChild(fc);
        } else if (n) {
          this.appendChild(n);
        }
      }
    }
    contains(target) {
      if (target === this) return true;
      for (const c of this.children) {
        if (c.contains && c.contains(target)) return true;
      }
      return false;
    }
    closest() {
      return null;
    }
    focus() {}
    remove() {
      this.parentNode?.removeChild?.(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(
        type,
        list.filter((f) => f !== fn)
      );
    }
    dispatchEvent(ev) {
      const list = (this.listeners.get(ev.type) || []).slice();
      for (const fn of list) fn(ev);
    }
    click() {
      this.dispatchEvent({
        type: 'click',
        stopPropagation() {},
        preventDefault() {},
        target: this
      });
    }
    attachShadow() {
      const sr = new MockEl('#shadow-root', this.ownerDocument);
      this.shadowRoot = sr;
      return sr;
    }
    querySelectorAll(sel) {
      const out = [];
      const attrMatch = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      const walk = (node) => {
        for (const c of node.children || []) {
          if (attrMatch) {
            const val = c.getAttribute(attrMatch[1]);
            if (attrMatch[2] !== undefined ? val === attrMatch[2] : val !== null) out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const doc = {
    hidden: false,
    createElement(tag) {
      return new MockEl(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new MockEl(tag, doc);
    },
    createDocumentFragment() {
      return new MockEl('#document-fragment', doc);
    },
    addEventListener() {},
    removeEventListener() {}
  };
  const win = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  const container = new MockEl('div', doc);

  let evaluatedCalls = [];
  let savedTemplates = [];
  let canceledRuns = [];

  const mockAnnotationsApi = {
    list: async () => ({
      ok: true,
      byCallKey: {
        'call-ui-1': {
          count: 2,
          booleanValue: true,
          numericValue: 5,
          labels: ['accurate'],
          note: 'Human approved',
          sentiment: 'positive',
          annotations: [
            {
              annotationId: 'ann-human-1',
              callKey: 'call-ui-1',
              configKey: 'user_feedback',
              scoreName: 'user_feedback',
              booleanValue: false,
              numericValue: 2,
              labels: ['incomplete'],
              note: 'Human review note',
              source: 'ui'
            },
            {
              annotationId: 'ann-judge-1',
              callKey: 'call-ui-1',
              configKey: 'user_feedback',
              scoreName: 'judge_correctness',
              booleanValue: true,
              numericValue: 5,
              labels: ['accurate'],
              note: 'Judge reasoning text',
              source: 'llm_judge'
            }
          ]
        }
      },
      byCascadeStep: {}
    }),
    listConfigs: async () => ({
      ok: true,
      configs: [
        { configKey: 'user_feedback', name: 'User Feedback', spec: DEFAULT_USER_FEEDBACK_SPEC }
      ]
    }),
    listTemplates: async () => ({
      ok: true,
      templates: evalMod.BUILTIN_EVALUATOR_TEMPLATES.slice()
    }),
    listEvaluatorModels: async () => ({
      ok: true,
      models: [{ slug: 'gpt-4o-mini', label: 'GPT-4o Mini', providerName: 'OpenAI' }]
    }),
    upsertTemplate: async (tpl) => {
      savedTemplates.push(tpl);
      return { ok: true, template: { ...tpl, isBuiltin: false } };
    },
    evaluateRequest: async (req) => {
      evaluatedCalls.push(req);
      return {
        ok: true,
        summary: {
          count: 2,
          booleanValue: true,
          numericValue: 4,
          labels: ['helpful'],
          note: 'Fresh judge reasoning',
          sentiment: 'positive',
          annotations: [
            {
              annotationId: 'ann-judge-2',
              callKey: req.callKey,
              configKey: 'user_feedback',
              scoreName: 'judge_correctness',
              booleanValue: true,
              numericValue: 4,
              labels: ['helpful'],
              note: 'Fresh judge reasoning',
              source: 'llm_judge'
            }
          ]
        }
      };
    },
    previewBatchEvaluation: async () => ({ ok: true, estimatedCount: 12 }),
    startBatchEvaluation: async () => ({
      ok: true,
      runId: 'eval_ui_run_1',
      run: {
        runId: 'eval_ui_run_1',
        status: 'running',
        totalCount: 12,
        completedCount: 2,
        failedCount: 0
      }
    }),
    getEvaluationRun: async () => ({
      ok: true,
      run: {
        runId: 'eval_ui_run_1',
        status: 'running',
        totalCount: 12,
        completedCount: 4,
        failedCount: 0
      }
    }),
    cancelEvaluationRun: async (runId) => {
      canceledRuns.push(runId);
      return {
        ok: true,
        run: { runId, status: 'canceled', totalCount: 12, completedCount: 4, failedCount: 0 }
      };
    }
  };

  const table = requestsTable.createRequestsTable(container, {
    document: doc,
    window: win,
    lang: 'en',
    annotationsApi: mockAnnotationsApi,
    initialRecords: [
      {
        callId: 'call-ui-1',
        cascadeId: 'cid-ui-1',
        stepIndex: 0,
        model: 'claude-sonnet-4-5',
        timestamp: Date.now(),
        inputTokens: 120,
        outputTokens: 60,
        totalTokens: 180
      }
    ]
  });

  await new Promise((r) => setTimeout(r, 20));
  const root = table.root;

  // 1. Both human and judge badges render side by side on the same row
  const humanBadge = root.querySelector('[data-rt-ann-badge="true"]');
  const judgeBadge = root.querySelector('[data-rt-judge-badge="true"]');
  assert.ok(humanBadge, 'Human annotation badge should be rendered');
  assert.ok(judgeBadge, 'Judge annotation badge should be rendered');
  assert.ok(judgeBadge.textContent.includes('Judge'));

  // 2. Expand row -> Evaluate button works
  const firstRow = root.querySelector('[data-rt-row-key]');
  assert.ok(firstRow);
  firstRow.click();
  const evalRunBtn = root.querySelector('[data-rt-eval-run="true"]');
  assert.ok(evalRunBtn, 'Detail panel should include Evaluate button');
  evalRunBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(evaluatedCalls.length, 1);
  assert.equal(evaluatedCalls[0].callKey, 'call-ui-1');

  // 3. Open toolbar modal -> preview batch count -> start batch -> progress bar visible -> cancel works
  const openBtn = root.querySelector('[data-rt-action="open-evaluator"]');
  assert.ok(openBtn);
  openBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  const previewEl = root.querySelector('[data-rt-eval-batch-preview="true"]');
  assert.ok(previewEl && previewEl.textContent.includes('12'));

  // Switch to Templates tab and save a custom template
  const tplTab = root.querySelector('[data-rt-eval-tab="templates"]');
  tplTab.click();
  const keyInp = root.querySelector('[data-rt-eval-tpl-key="true"]');
  const nameInp = root.querySelector('[data-rt-eval-tpl-name="true"]');
  const promptInp = root.querySelector('[data-rt-eval-tpl-prompt="true"]');
  keyInp.value = 'my_ui_judge';
  nameInp.value = 'My UI Judge';
  promptInp.value = 'Grade {{output}}';
  const saveTplBtn = root.querySelector('[data-rt-eval-tpl-save="true"]');
  saveTplBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(savedTemplates.length, 1);
  assert.equal(savedTemplates[0].templateKey, 'my_ui_judge');

  // Switch back to Batch tab and start batch
  const batchTab = root.querySelector('[data-rt-eval-tab="batch"]');
  batchTab.click();
  await new Promise((r) => setTimeout(r, 20));
  const startBatchBtn = root.querySelector('[data-rt-eval-batch-start="true"]');
  startBatchBtn.click();
  await new Promise((r) => setTimeout(r, 20));

  const progressEl = root.querySelector('[data-rt-eval-progress="true"]');
  assert.equal(progressEl.hidden, false);
  const cancelBtn = root.querySelector('[data-rt-eval-cancel="true"]');
  cancelBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(canceledRuns, ['eval_ui_run_1']);

  table.destroy();
});
