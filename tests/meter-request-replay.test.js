'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const replayMod = require('../lib/request-replay');
const customGenMod = require('../lib/custom-generation');
const runtimeManifest = require('../lib/runtime-manifest');

function buildMockProviderConfig(baseUrl, apiKey = 'sk-replay-secret-token-987654321') {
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

test('hydrateReplayContext extracts system prompt, scoped messages, tools, and baseline metrics', () => {
  const res = replayMod.hydrateReplayContext({
    stepIndex: 2,
    request: {
      cascadeId: 'cid-1',
      callId: 'call-1',
      model: 'gpt-4o',
      modelLabel: 'GPT-4o',
      ttftSec: 0.45,
      durationSec: 2.2,
      inputTokens: 1200,
      outputTokens: 320,
      costUsd: 0.0062
    },
    turnState: {
      systemPrompt: 'You are a careful debugger.',
      tools: [
        {
          functionDeclarations: [
            {
              name: 'read_file',
              description: 'Read a file from workspace',
              parameters: { type: 'object', properties: { path: { type: 'string' } } }
            }
          ]
        }
      ],
      steps: [
        { stepIndex: 0, userInput: { userResponse: 'Inspect auth.js' } },
        { stepIndex: 1, plannerResponse: { response: 'Reading auth.js now.' } },
        { stepIndex: 2, plannerResponse: { response: 'Old assistant output at target step' } },
        { stepIndex: 3, userInput: { userResponse: 'Later follow-up beyond target step' } }
      ]
    }
  });

  assert.equal(res.metadataOnly, false);
  assert.equal(res.systemInstruction, 'You are a careful debugger.');
  assert.equal(res.tools.length, 1);
  assert.equal(res.tools[0].name, 'read_file');
  assert.deepEqual(res.messages, [
    { role: 'user', text: 'Inspect auth.js' },
    { role: 'assistant', text: 'Reading auth.js now.' }
  ]);
  assert.equal(res.baseline.ttftMs, 450);
  assert.equal(res.baseline.durationMs, 2200);
  assert.equal(res.baseline.inputTokens, 1200);
  assert.equal(res.baseline.outputTokens, 320);
  assert.equal(res.baseline.costUsd, 0.0062);
});

test('hydrateReplayContext returns metadataOnly notice payload for historical rows without prompt text', () => {
  const res = replayMod.hydrateReplayContext({
    timeline: null,
    turnState: null,
    request: {
      cascadeId: 'old-cid',
      model: 'claude-sonnet-4-5',
      ttftSec: 1.1,
      durationSec: 4.5,
      inputTokens: 5000,
      outputTokens: 600
    }
  });

  assert.equal(res.metadataOnly, true);
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].role, 'user');
  assert.equal(res.messages[0].text, '');
  assert.equal(res.baseline.model, 'claude-sonnet-4-5');
  assert.equal(res.baseline.ttftMs, 1100);
});

test('listReplayModels returns configured active models without exposing raw API keys', () => {
  const secret = 'sk-super-secret-do-not-leak-123456';
  const cfg = buildMockProviderConfig('http://127.0.0.1:9999/v1', secret);
  const models = replayMod.listReplayModels(cfg);

  assert.ok(models.length >= 2);
  const serialized = JSON.stringify(models);
  assert.equal(serialized.includes(secret), false);
  for (const m of models) {
    assert.equal(Object.prototype.hasOwnProperty.call(m, 'key'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(m, 'apiKey'), false);
    assert.ok(m.slug);
    assert.ok(m.label);
  }
});

test('buildReplayGenerationBody redacts secrets across prompts and full outgoing tool schemas when redactSecrets is enabled', () => {
  const bearerFixture = 'fixture-bearer-secret-99887766';
  const apiKeyFixture = 'sk-proj-abc12345678901234567890';
  const anthropicKeyFixture = 'sk-ant-api03-1234567890abcdef1234567890';
  const jwtFixture = 'eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig123';
  const defaultObjSecret = 'raw-nested-api-key-fixture-5544';

  const secretMsg = `Use Bearer ${bearerFixture}, Bearer ${jwtFixture}, and ${apiKeyFixture}`;
  const inputTools = [
    {
      name: 'call_service',
      description: `Calls backend with Bearer ${bearerFixture}`,
      parameters: {
        type: 'object',
        properties: {
          x: {
            type: 'string',
            description: `Pass header Bearer ${bearerFixture}`,
            default: `Bearer ${bearerFixture}`,
            examples: [`Bearer ${bearerFixture}`, apiKeyFixture, 'safe-example']
          },
          nested: {
            type: 'object',
            properties: {
              y: {
                type: 'string',
                description: `Nested JWT ${jwtFixture}`,
                default: {
                  apiKey: defaultObjSecret,
                  header: `Bearer ${bearerFixture}`
                }
              }
            }
          }
        }
      }
    }
  ];

  const redacted = replayMod.buildReplayGenerationBody({
    systemInstruction: `API key ${anthropicKeyFixture}`,
    messages: [{ role: 'user', text: secretMsg }],
    tools: inputTools,
    temperature: 0.3,
    redactSecrets: true
  });

  const serialized = JSON.stringify(redacted.body);
  for (const fixture of [
    bearerFixture,
    apiKeyFixture,
    anthropicKeyFixture,
    jwtFixture,
    defaultObjSecret
  ]) {
    assert.equal(
      serialized.includes(fixture),
      false,
      `serialized replay payload must not contain fixture secret: ${fixture}`
    );
  }
  assert.ok(redacted.redactionStats.total >= 6);
  assert.equal(redacted.body.generationConfig.temperature, 0.3);
  assert.equal(
    redacted.body.tools[0].functionDeclarations[0].parameters.properties.x.examples[2],
    'safe-example'
  );
  // Input tool schema object must not be mutated in place
  assert.equal(
    inputTools[0].parameters.properties.x.description,
    `Pass header Bearer ${bearerFixture}`
  );

  const unredacted = replayMod.buildReplayGenerationBody({
    messages: [{ role: 'user', text: secretMsg }],
    tools: inputTools,
    redactSecrets: false
  });
  assert.equal(unredacted.body.contents[0].parts[0].text, secretMsg);
  assert.equal(
    unredacted.body.tools[0].functionDeclarations[0].parameters.properties.x.description,
    `Pass header Bearer ${bearerFixture}`
  );
  assert.equal(unredacted.redactionStats.total, 0);
});

test('buildReplayGenerationBody preserves field sensitivity across schema defaults, examples, and combinators while keeping metadata and opt-out intact', () => {
  const opaqueSecret = 'opaque-fixture-5544';
  const secondarySecret = 'opaque-token-7788';
  const inputTools = [
    {
      name: 'foo',
      description: 'Calls foo endpoint',
      parameters: {
        type: 'object',
        required: ['apiKey', 'region'],
        properties: {
          apiKey: {
            type: 'string',
            title: 'API Key',
            description: 'API key used to authenticate with foo',
            format: 'password',
            default: opaqueSecret,
            examples: [opaqueSecret]
          },
          authToken: {
            anyOf: [
              {
                type: 'string',
                example: secondarySecret,
                const: secondarySecret
              },
              { type: 'null' }
            ]
          },
          region: {
            type: 'string',
            description: 'Target deployment region',
            default: 'us-central1',
            examples: ['us-central1', 'europe-west1']
          }
        }
      }
    }
  ];

  const redacted = replayMod.buildReplayGenerationBody({
    messages: [{ role: 'user', text: 'hi' }],
    tools: inputTools,
    redactSecrets: true
  });

  const serialized = JSON.stringify(redacted.body);
  assert.equal(
    serialized.includes(opaqueSecret),
    false,
    'serialized replay body must not leak opaque secret from apiKey default/examples'
  );
  assert.equal(
    serialized.includes(secondarySecret),
    false,
    'serialized replay body must not leak opaque secret from combinator example/const'
  );

  const props = redacted.body.tools[0].functionDeclarations[0].parameters.properties;
  assert.equal(props.apiKey.type, 'string');
  assert.equal(props.apiKey.title, 'API Key');
  assert.equal(props.apiKey.description, 'API key used to authenticate with foo');
  assert.equal(props.apiKey.format, 'password');
  assert.equal(props.apiKey.default, '[REDACTED_SECRET]');
  assert.deepEqual(props.apiKey.examples, ['[REDACTED_SECRET]']);
  assert.equal(props.authToken.anyOf[0].type, 'string');
  assert.equal(props.authToken.anyOf[0].example, '[REDACTED_SECRET]');
  assert.equal(props.authToken.anyOf[0].const, '[REDACTED_SECRET]');
  assert.deepEqual(redacted.body.tools[0].functionDeclarations[0].parameters.required, [
    'apiKey',
    'region'
  ]);
  assert.equal(props.region.default, 'us-central1');
  assert.deepEqual(props.region.examples, ['us-central1', 'europe-west1']);
  assert.equal(redacted.redactionStats.total, 4);

  // Input schema must not be mutated
  assert.equal(inputTools[0].parameters.properties.apiKey.default, opaqueSecret);
  assert.deepEqual(inputTools[0].parameters.properties.apiKey.examples, [opaqueSecret]);

  // Opt-out behavior must remain intact
  const unredacted = replayMod.buildReplayGenerationBody({
    messages: [{ role: 'user', text: 'hi' }],
    tools: inputTools,
    redactSecrets: false
  });
  const unredactedSerialized = JSON.stringify(unredacted.body);
  assert.equal(unredactedSerialized.includes(opaqueSecret), true);
  assert.equal(unredactedSerialized.includes(secondarySecret), true);
  assert.equal(
    unredacted.body.tools[0].functionDeclarations[0].parameters.properties.apiKey.default,
    opaqueSecret
  );
  assert.deepEqual(
    unredacted.body.tools[0].functionDeclarations[0].parameters.properties.apiKey.examples,
    [opaqueSecret]
  );
  assert.equal(unredacted.redactionStats.total, 0);
});

test('custom-generation payload forwards temperature when compatible', () => {
  const p = customGenMod.payload(
    { id: 'gpt-4o', upstreamId: 'gpt-4o', protocol: 'chat', output: 4096 },
    {
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      generationConfig: { temperature: 0.4 }
    },
    true
  );
  assert.equal(p.temperature, 0.4);
});

test('executeReplay streams reasoning, text, tool calls, metrics, and pricing from configured provider', async () => {
  let receivedBody = null;
  let receivedAuth = '';
  const mock = await startMockServer(async (req, res) => {
    receivedAuth = String(req.headers.authorization || '');
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'data: ' +
        JSON.stringify({
          model: 'gpt-4o-mini-2026',
          choices: [{ delta: { reasoning_content: 'Step 1: analyze. ' } }]
        }) +
        '\n\n'
    );
    res.write(
      'data: ' +
        JSON.stringify({
          model: 'gpt-4o-mini-2026',
          choices: [{ delta: { content: 'Fixed response.' } }]
        }) +
        '\n\n'
    );
    res.write(
      'data: ' +
        JSON.stringify({
          model: 'gpt-4o-mini-2026',
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_abc',
                    function: { name: 'run_tests', arguments: '{"suite":"replay"}' }
                  }
                ]
              }
            }
          ]
        }) +
        '\n\n'
    );
    res.write(
      'data: ' +
        JSON.stringify({
          model: 'gpt-4o-mini-2026',
          choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }
        }) +
        '\n\n'
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    const cfg = buildMockProviderConfig(mock.url);
    const models = replayMod.listReplayModels(cfg);
    const target = models.find((m) => m.id === 'gpt-4o-mini');
    assert.ok(target);

    const streamedEvents = [];
    const result = await replayMod.executeReplay({
      config: cfg,
      modelRef: target.slug,
      systemInstruction: 'Be concise.',
      messages: [{ role: 'user', text: 'Replay this prompt' }],
      tools: [
        {
          name: 'run_tests',
          description: 'Run test suite',
          parameters: { type: 'object', properties: {} }
        }
      ],
      effort: 'low',
      temperature: 0.2,
      redactSecrets: true,
      onEvent: (evt) => streamedEvents.push(evt)
    });

    assert.equal(result.ok, true);
    assert.equal(result.telemetryTag, 'replay');
    assert.equal(result.text, 'Fixed response.');
    assert.equal(result.reasoning, 'Step 1: analyze. ');
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, 'run_tests');
    assert.deepEqual(result.toolCalls[0].args, { suite: 'replay' });
    assert.equal(result.metrics.inputTokens, 1000);
    assert.equal(result.metrics.outputTokens, 500);
    assert.equal(result.metrics.totalTokens, 1500);
    assert.ok(result.metrics.ttftMs >= 0);
    assert.ok(result.metrics.durationMs >= 0);
    assert.ok(Number.isFinite(result.metrics.costUsd) && result.metrics.costUsd > 0);

    assert.equal(receivedAuth, 'Bearer sk-replay-secret-token-987654321');
    assert.equal(receivedBody.temperature, 0.2);
    assert.equal(receivedBody.reasoning_effort, 'low');
    assert.ok(streamedEvents.some((e) => e.type === 'start'));
    assert.ok(streamedEvents.some((e) => e.type === 'delta' && e.thought));
    assert.ok(streamedEvents.some((e) => e.type === 'delta' && e.text));
    assert.ok(streamedEvents.some((e) => e.type === 'tool_call'));
    assert.ok(streamedEvents.some((e) => e.type === 'done'));
  } finally {
    await mock.close();
  }
});

test('executeReplay sanitizes upstream errors without leaking API keys or bearer tokens', async () => {
  const secret = 'sk-live-secret-key-999988887777';
  const mock = await startMockServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: `Invalid key ${secret} with header Bearer eyJhbGciOiJIUzI1NiJ9.leaktoken12345`
        }
      })
    );
  });

  try {
    const cfg = buildMockProviderConfig(mock.url, secret);
    const models = replayMod.listReplayModels(cfg);
    const result = await replayMod.executeReplay({
      config: cfg,
      modelRef: models[0].slug,
      messages: [{ role: 'user', text: 'test error sanitization' }]
    });

    assert.equal(result.ok, false);
    assert.equal(result.cancelled, false);
    assert.equal(result.providerStatus, 401);
    assert.equal(result.error.includes(secret), false);
    assert.equal(result.error.includes('leaktoken12345'), false);
    assert.ok(result.error.includes('[REDACTED]'));
  } finally {
    await mock.close();
  }
});

test('ReplayManager aborts an in-flight replay immediately', async () => {
  let upstreamClosed = false;
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Starting...' } }] }) + '\n\n'
    );
    req.on('close', () => {
      upstreamClosed = true;
    });
  });

  try {
    const cfg = buildMockProviderConfig(mock.url);
    const models = replayMod.listReplayModels(cfg);
    const manager = replayMod.createReplayManager();

    let gotFirstDelta;
    const firstDeltaPromise = new Promise((resolve) => {
      gotFirstDelta = resolve;
    });

    const runPromise = manager.runForSender('sender-1', {
      replayId: 'rp-abort-test',
      config: cfg,
      modelRef: models[0].slug,
      messages: [{ role: 'user', text: 'Stream slowly' }],
      onEvent: (evt) => {
        if (evt.type === 'delta') gotFirstDelta();
      }
    });

    await firstDeltaPromise;
    assert.equal(manager.hasActive('sender-1'), true);
    const aborted = manager.abortSender('sender-1', 'rp-abort-test');
    assert.equal(aborted, true);

    const res = await runPromise;
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(manager.hasActive('sender-1'), false);
    // Give socket close callback a tick to fire
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(upstreamClosed, true);
  } finally {
    await mock.close();
  }
});

test('host capabilities gate requestReplay off in IDE and live hosts, on in desktop', () => {
  const hostTransportSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'host-transport.js'),
    'utf8'
  );
  assert.match(hostTransportSrc, /requestReplay:\s*true/);
  assert.match(hostTransportSrc, /'\/replay-request':\s*'requestReplay'/);
  assert.match(hostTransportSrc, /'\/replay-abort':\s*'requestReplay'/);

  const ideBridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ide-bridge.js'), 'utf8');
  assert.match(ideBridgeSrc, /requestReplay:\s*false/);

  const liveHostSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'live-host.js'), 'utf8');
  assert.match(liveHostSrc, /requestReplay:\s*false/);
});

test('meter-main.js gates context-meter:replay-request and context-meter:replay-abort with isLocalMainFrameSender', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'meter-main.js'), 'utf8');
  const reqIdx = mainSrc.indexOf("ipcMain.handle('context-meter:replay-request'");
  assert.ok(reqIdx > 0, 'context-meter:replay-request handler must exist');
  const reqSlice = mainSrc.slice(reqIdx, reqIdx + 260);
  assert.match(reqSlice, /isLocalMainFrameSender\(event\)/);

  const abortIdx = mainSrc.indexOf("ipcMain.handle('context-meter:replay-abort'");
  assert.ok(abortIdx > 0, 'context-meter:replay-abort handler must exist');
  const abortSlice = mainSrc.slice(abortIdx, abortIdx + 260);
  assert.match(abortSlice, /isLocalMainFrameSender\(event\)/);
});

test('renderer replay drawer lifecycle: hydrate, edit, stream, cancel on close', async () => {
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;
  assert.ok(mod && typeof mod.createRequestReplayDrawer === 'function');

  // Minimal DOM stub for drawer verification
  function makeEl(tag) {
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      children: [],
      style: {},
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      appendChild(child) {
        if (child && child._isFragment) {
          for (const c of child.children) {
            c.parentNode = el;
            el.children.push(c);
          }
          child.children = [];
          return child;
        }
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      replaceChildren(...nodes) {
        el.children = [];
        for (const n of nodes) el.appendChild(n);
      },
      replaceWith(next) {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) {
          next.parentNode = el.parentNode;
          el.parentNode.children[idx] = next;
        }
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
      dispatch(type, ev = {}) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      querySelector(sel) {
        const attrMatch = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(sel);
        const tagMatch = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
        const idMatch = sel.startsWith('#') ? sel.slice(1) : null;
        const visit = (node) => {
          for (const ch of node.children || []) {
            if (idMatch && ch.id === idMatch) return ch;
            if (tagMatch && ch.tagName === tagMatch) return ch;
            if (attrMatch) {
              const val = ch.getAttribute(attrMatch[1]);
              if (val !== null && (attrMatch[2] === undefined || val === attrMatch[2])) return ch;
            }
            const nested = visit(ch);
            if (nested) return nested;
          }
          return null;
        };
        return visit(el);
      }
    };
    return el;
  }

  const fakeDoc = {
    head: makeEl('head'),
    body: makeEl('body'),
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(c) {
        this.children.push(c);
        return c;
      }
    })
  };

  let eventHandler = null;
  let abortedReplayId = '';
  let resolveExec = null;
  const drawer = mod.createRequestReplayDrawer({
    document: fakeDoc,
    window: { addEventListener() {}, removeEventListener() {} },
    mountRoot: fakeDoc.body,
    lang: 'en',
    theme: 'dark',
    listModels: async () => ({
      ok: true,
      models: [
        {
          slug: 'cv-gpt4o',
          id: 'gpt-4o',
          upstreamId: 'gpt-4o',
          label: 'GPT-4o',
          providerName: 'OpenAI'
        }
      ]
    }),
    executeReplay: (payload) =>
      new Promise((resolve) => {
        resolveExec = { payload, resolve };
      }),
    abortReplay: async ({ replayId }) => {
      abortedReplayId = replayId;
      return { ok: true, aborted: true };
    },
    onReplayEvent: (cb) => {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    }
  });

  await drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'Be helpful.',
      messages: [{ role: 'user', text: 'Original prompt' }],
      tools: [],
      metadataOnly: false,
      baseline: {
        modelLabel: 'GPT-4o',
        ttftMs: 500,
        durationMs: 1800,
        inputTokens: 100,
        outputTokens: 40,
        costUsd: 0.001
      }
    }
  });

  assert.equal(drawer.getState().open, true);
  assert.equal(drawer.getState().selectedModel, 'cv-gpt4o');
  assert.equal(drawer.getState().messages[0].text, 'Original prompt');

  // Start replay and simulate streaming delta
  const runPromise = drawer.runReplay();
  assert.equal(drawer.getState().running, true);
  const activeId = drawer.getState().activeReplayId;
  eventHandler({ replayId: activeId, type: 'delta', text: 'Hello ', ttftMs: 120 });
  assert.equal(drawer.getState().streamText, 'Hello ');

  // Closing the drawer while running must abort the active replay
  await drawer.close();
  assert.equal(abortedReplayId, activeId);
  assert.equal(drawer.getState().open, false);
  assert.equal(drawer.getState().running, false);

  resolveExec.resolve({ ok: false, cancelled: true });
  await runPromise;
  drawer.dispose();
});

test('requests-table and execution-trace expose Replay entry buttons wired to callbacks', () => {
  const reqTableSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'requests-table.js'),
    'utf8'
  );
  assert.match(reqTableSrc, /data-rt-replay-request/);
  assert.match(reqTableSrc, /options\.onReplayRequest/);

  const traceSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'execution-trace.js'),
    'utf8'
  );
  assert.match(traceSrc, /data-om-trace-replay/);
  assert.match(traceSrc, /st\.opts\.onReplayEvent/);
});

test('runtime-manifest includes request-replay.js and a clean staged INSTALL_ADDITIONS installation runs meter-main IPC setup', () => {
  assert.equal(runtimeManifest.CORE_DESKTOP_INSTALL_FILES.includes('request-replay.js'), true);
  assert.equal(runtimeManifest.CORE_SHARED_RUNTIME_FILES.includes('request-replay.js'), false);
  assert.equal(runtimeManifest.VSCODE_RUNTIME_FILES.includes('request-replay.js'), false);
  assert.equal(runtimeManifest.INSTALL_ADDITIONS.includes('request-replay.js'), true);
  assert.equal(runtimeManifest.RESTORE_ADDITIONS.includes('request-replay.js'), true);
  assert.equal(runtimeManifest.LIVE_RUNTIME_FILES.includes('request-replay.js'), true);
  assert.equal(runtimeManifest.NATIVE_PLUGIN_FILES.includes('request-replay.js'), true);
  assert.equal(runtimeManifest.COMMON_FILES.includes('request-replay.js'), true);

  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-replay-manifest-'));
  const libDir = path.join(__dirname, '..', 'lib');
  try {
    for (const fileName of runtimeManifest.INSTALL_ADDITIONS) {
      fs.copyFileSync(path.join(libDir, fileName), path.join(installDir, fileName));
    }

    const installedMain = require(path.join(installDir, 'meter-main.js'));
    assert.equal(typeof installedMain.registerMeterIpcHandlers, 'function');

    const handlers = new Map();
    installedMain.registerMeterIpcHandlers({
      handle(channel, handler) {
        handlers.set(channel, handler);
      }
    });

    assert.equal(typeof handlers.get('context-meter:replay-request'), 'function');
    assert.equal(typeof handlers.get('context-meter:replay-abort'), 'function');
  } finally {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(installDir)) {
        delete require.cache[key];
      }
    }
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test('renderer replay drawer guards async resolve and reject completions by request ID (cancel A -> start B -> settle A)', async () => {
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;

  function makeEl(tag) {
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      children: [],
      style: {},
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      appendChild(child) {
        if (child && child._isFragment) {
          for (const c of child.children) {
            c.parentNode = el;
            el.children.push(c);
          }
          child.children = [];
          return child;
        }
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      replaceChildren(...nodes) {
        el.children = [];
        for (const n of nodes) el.appendChild(n);
      },
      replaceWith(next) {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) {
          next.parentNode = el.parentNode;
          el.parentNode.children[idx] = next;
        }
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
      querySelector() {
        return null;
      }
    };
    return el;
  }

  const fakeDoc = {
    head: makeEl('head'),
    body: makeEl('body'),
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(c) {
        this.children.push(c);
        return c;
      }
    })
  };

  let eventHandler = null;
  const pendingCalls = [];
  const drawer = mod.createRequestReplayDrawer({
    document: fakeDoc,
    window: { addEventListener() {}, removeEventListener() {} },
    mountRoot: fakeDoc.body,
    lang: 'en',
    theme: 'dark',
    listModels: async () => ({
      ok: true,
      models: [
        {
          slug: 'cv-gpt4o',
          id: 'gpt-4o',
          upstreamId: 'gpt-4o',
          label: 'GPT-4o',
          providerName: 'OpenAI'
        }
      ]
    }),
    executeReplay: (payload) =>
      new Promise((resolve, reject) => {
        pendingCalls.push({ payload, resolve, reject });
      }),
    abortReplay: async () => ({ ok: true, aborted: true }),
    onReplayEvent: (cb) => {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    }
  });

  await drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'Be concise.',
      messages: [{ role: 'user', text: 'Test race' }],
      tools: [],
      metadataOnly: false,
      baseline: {}
    }
  });

  // Case 1: Cancel A, start B, then let A's promise resolve
  const runA = drawer.runReplay();
  const idA = drawer.getState().activeReplayId;
  assert.equal(pendingCalls.length, 1);
  await drawer.abortActiveReplay();
  assert.equal(drawer.getState().running, false);
  assert.equal(drawer.getState().activeReplayId, '');

  const runB = drawer.runReplay();
  const idB = drawer.getState().activeReplayId;
  assert.notEqual(idB, idA);
  assert.equal(drawer.getState().running, true);
  assert.equal(pendingCalls.length, 2);

  // Settle A (resolved) while B is running — must NOT clobber B
  pendingCalls[0].resolve({ ok: false, cancelled: true });
  await runA;
  assert.equal(drawer.getState().running, true);
  assert.equal(drawer.getState().activeReplayId, idB);

  // Subsequent events for B must still be accepted
  eventHandler({ replayId: idB, type: 'delta', text: 'Stream B chunk', ttftMs: 42 });
  assert.equal(drawer.getState().streamText, 'Stream B chunk');

  // Case 2: Cancel B, start C, then let B's promise reject — must NOT clobber C
  await drawer.abortActiveReplay();
  const runC = drawer.runReplay();
  const idC = drawer.getState().activeReplayId;
  assert.notEqual(idC, idB);
  assert.equal(drawer.getState().running, true);

  pendingCalls[1].reject(new Error('Stale B network failure'));
  await runB;
  assert.equal(drawer.getState().running, true);
  assert.equal(drawer.getState().activeReplayId, idC);
  assert.equal(drawer.getState().errorText, '');

  eventHandler({ replayId: idC, type: 'delta', text: 'Stream C chunk', ttftMs: 35 });
  assert.equal(drawer.getState().streamText, 'Stream C chunk');

  pendingCalls[2].resolve({ ok: true, text: 'Stream C chunk', metrics: { ttftMs: 35 } });
  await runC;
  assert.equal(drawer.getState().running, false);
  assert.equal(drawer.getState().activeReplayId, '');
  assert.equal(drawer.getState().streamText, 'Stream C chunk');

  drawer.dispose();
});

test('hydrateReplayContext and hydrateReplayPayloadFromData surface baselineResponseText from turnState, timeline, and request', () => {
  const fromSteps = replayMod.hydrateReplayContext({
    stepIndex: 2,
    request: { cascadeId: 'cid-base-1', model: 'gpt-4o' },
    turnState: {
      steps: [
        { stepIndex: 0, userInput: { userResponse: 'Explain closures' } },
        { stepIndex: 2, plannerResponse: { response: 'A closure captures lexical scope.' } }
      ]
    }
  });
  assert.equal(fromSteps.baselineResponseText, 'A closure captures lexical scope.');
  assert.deepEqual(fromSteps.messages, [{ role: 'user', text: 'Explain closures' }]);

  const fromRecent = replayMod.hydrateReplayContext({
    stepIndex: 1,
    timeline: {
      recentConversationTurns: [
        { stepIndex: 0, role: 'user', text: 'Hi' },
        { stepIndex: 1, role: 'assistant', text: 'Hello from recent turns' }
      ]
    }
  });
  assert.equal(fromRecent.baselineResponseText, 'Hello from recent turns');

  const fromTurns = replayMod.hydrateReplayContext({
    stepIndex: 4,
    timeline: {
      turns: [{ stepIndex: 4, userPrompt: 'Summarize', assistantResponse: 'Summary text here' }]
    }
  });
  assert.equal(fromTurns.baselineResponseText, 'Summary text here');

  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;

  const rendererHydrated = mod.hydrateReplayPayloadFromData({
    stepIndex: 2,
    turnState: {
      steps: [
        { stepIndex: 0, userInput: { userResponse: 'Explain closures' } },
        { stepIndex: 2, plannerResponse: { response: 'Renderer baseline assistant output' } }
      ]
    }
  });
  assert.equal(rendererHydrated.baselineResponseText, 'Renderer baseline assistant output');
});

test('ReplayManager supports concurrent replays per sender, enforces 4-replay cap, supports targeted abort and full-sender destroy cleanup', async () => {
  const openStreams = new Map();
  const mock = await startMockServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const tag = parsed?.messages?.find((m) => m.role === 'user')?.content || 'unknown';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'data: ' + JSON.stringify({ choices: [{ delta: { content: `start:${tag}` } }] }) + '\n\n'
    );
    openStreams.set(tag, { req, res, closed: false });
    req.on('close', () => {
      const entry = openStreams.get(tag);
      if (entry) entry.closed = true;
    });
  });

  function finishStream(tag, tailText) {
    const entry = openStreams.get(tag);
    if (!entry || entry.res.writableEnded) return;
    entry.res.write(
      'data: ' + JSON.stringify({ choices: [{ delta: { content: tailText } }] }) + '\n\n'
    );
    entry.res.write(
      'data: ' +
        JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
        }) +
        '\n\n'
    );
    entry.res.write('data: [DONE]\n\n');
    entry.res.end();
  }

  try {
    const cfg = buildMockProviderConfig(mock.url);
    const models = replayMod.listReplayModels(cfg);
    const manager = replayMod.createReplayManager();

    const startedTags = new Map();
    const waitStarted = (tag) =>
      new Promise((resolve) => {
        if (startedTags.get(tag) === true) return resolve();
        startedTags.set(tag, resolve);
      });

    const launch = (replayId, tag) =>
      manager.runForSender('win-1', {
        replayId,
        config: cfg,
        modelRef: models[0].slug,
        messages: [{ role: 'user', text: tag }],
        onEvent: (evt) => {
          if (evt.type === 'delta') {
            const cb = startedTags.get(tag);
            if (typeof cb === 'function') cb();
            startedTags.set(tag, true);
          }
        }
      });

    // Start 4 concurrent replays on the same sender
    const p1 = launch('rp-1', 't1');
    const p2 = launch('rp-2', 't2');
    const p3 = launch('rp-3', 't3');
    const p4 = launch('rp-4', 't4');
    await Promise.all([waitStarted('t1'), waitStarted('t2'), waitStarted('t3'), waitStarted('t4')]);

    assert.equal(manager.hasActive('win-1'), true);
    assert.equal(manager.getActiveCount('win-1'), 4);
    assert.equal(manager.hasActive('win-1', 'rp-1'), true);
    assert.equal(manager.hasActive('win-1', 'rp-4'), true);

    // 5th concurrent replay must be rejected with REPLAY_CONCURRENCY_LIMIT without aborting siblings
    const capEvents = [];
    const p5Res = await manager.runForSender('win-1', {
      replayId: 'rp-5',
      config: cfg,
      modelRef: models[0].slug,
      messages: [{ role: 'user', text: 't5' }],
      onEvent: (evt) => capEvents.push(evt)
    });
    assert.equal(p5Res.ok, false);
    assert.equal(p5Res.code, 'REPLAY_CONCURRENCY_LIMIT');
    assert.match(p5Res.error, /4/);
    assert.equal(
      capEvents.some((e) => e.type === 'error' && e.replayId === 'rp-5'),
      true
    );
    assert.equal(manager.getActiveCount('win-1'), 4);

    // Targeted abort of rp-2 must cancel only rp-2 while rp-1 finishes cleanly
    assert.equal(manager.abortSender('win-1', 'rp-2'), true);
    const res2 = await p2;
    assert.equal(res2.ok, false);
    assert.equal(res2.cancelled, true);
    assert.equal(manager.getActiveCount('win-1'), 3);
    assert.equal(manager.hasActive('win-1', 'rp-1'), true);

    finishStream('t1', '|done1');
    const res1 = await p1;
    assert.equal(res1.ok, true);
    assert.equal(res1.text, 'start:t1|done1');
    assert.equal(manager.getActiveCount('win-1'), 2);

    // Full-sender abort (omitting replayId, as on window destroy) cancels remaining rp-3 and rp-4
    assert.equal(manager.abortSender('win-1'), true);
    const [res3, res4] = await Promise.all([p3, p4]);
    assert.equal(res3.ok, false);
    assert.equal(res3.cancelled, true);
    assert.equal(res4.ok, false);
    assert.equal(res4.cancelled, true);
    assert.equal(manager.hasActive('win-1'), false);
    assert.equal(manager.getActiveCount('win-1'), 0);
  } finally {
    for (const entry of openStreams.values()) {
      try {
        entry.res.end();
      } catch {}
    }
    await mock.close();
  }
});

test('renderer replay drawer split-pane comparison: parallel Run All, per-pane prompt override, targeted cancel, compare table, and inline diff', async () => {
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;

  // Verify computeLineDiff directly
  const diffRows = mod.computeLineDiff('line1\nold line\nline3', 'line1\nnew line\nline3');
  assert.deepEqual(structuredClone(diffRows), [
    { type: 'eq', text: 'line1' },
    { type: 'del', text: 'old line' },
    { type: 'add', text: 'new line' },
    { type: 'eq', text: 'line3' }
  ]);

  function makeEl(tag) {
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      children: [],
      style: {},
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      appendChild(child) {
        if (child && child._isFragment) {
          for (const c of child.children) {
            c.parentNode = el;
            el.children.push(c);
          }
          child.children = [];
          return child;
        }
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      replaceChildren(...nodes) {
        el.children = [];
        for (const n of nodes) el.appendChild(n);
      },
      replaceWith(next) {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) {
          next.parentNode = el.parentNode;
          el.parentNode.children[idx] = next;
        }
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
      querySelector(sel) {
        const attrMatch = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(sel);
        const tagMatch = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
        const idMatch = sel.startsWith('#') ? sel.slice(1) : null;
        const visit = (node) => {
          for (const ch of node.children || []) {
            if (idMatch && ch.id === idMatch) return ch;
            if (tagMatch && ch.tagName === tagMatch) return ch;
            if (attrMatch) {
              const val = ch.getAttribute(attrMatch[1]);
              if (val !== null && (attrMatch[2] === undefined || val === attrMatch[2])) return ch;
            }
            const nested = visit(ch);
            if (nested) return nested;
          }
          return null;
        };
        return visit(el);
      }
    };
    return el;
  }

  const fakeDoc = {
    head: makeEl('head'),
    body: makeEl('body'),
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(c) {
        this.children.push(c);
        return c;
      }
    })
  };

  let eventHandler = null;
  const abortedIds = [];
  const execCalls = [];
  const drawer = mod.createRequestReplayDrawer({
    document: fakeDoc,
    window: { addEventListener() {}, removeEventListener() {} },
    mountRoot: fakeDoc.body,
    lang: 'en',
    theme: 'dark',
    listModels: async () => ({
      ok: true,
      models: [
        {
          slug: 'cv-gpt4o',
          id: 'gpt-4o',
          upstreamId: 'gpt-4o',
          label: 'GPT-4o',
          providerName: 'OpenAI'
        },
        {
          slug: 'cv-mini',
          id: 'gpt-4o-mini',
          upstreamId: 'gpt-4o-mini',
          label: 'GPT-4o Mini',
          providerName: 'OpenAI'
        }
      ]
    }),
    executeReplay: (payload) =>
      new Promise((resolve) => {
        execCalls.push({ payload, resolve });
      }),
    abortReplay: async ({ replayId }) => {
      abortedIds.push(replayId);
      return { ok: true, aborted: true };
    },
    onReplayEvent: (cb) => {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    }
  });

  await drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'Shared system instruction.',
      messages: [{ role: 'user', text: 'Compare outputs' }],
      tools: [],
      metadataOnly: false,
      baselineResponseText: 'Original baseline answer\nLine two original',
      baseline: {
        modelLabel: 'GPT-4o',
        ttftMs: 420,
        durationMs: 1600,
        inputTokens: 200,
        outputTokens: 80,
        costUsd: 0.002
      }
    }
  });

  // Single-pane default preserves non-split panel class and redactSecrets=true
  assert.equal(drawer.elements.panel.className, 'ag-replay-panel');
  assert.equal(drawer.getState().redactSecrets, true);
  assert.equal(drawer.getState().panes.length, 1);

  // Add a second variant pane with custom prompt override
  const paneB = drawer.addVariantPane({
    customPromptEnabled: true,
    systemInstruction: 'Variant B custom system prompt',
    messages: [{ role: 'user', text: 'Custom user prompt B' }]
  });
  assert.ok(paneB);
  assert.equal(paneB.model, 'cv-mini');
  assert.equal(drawer.elements.panel.className, 'ag-replay-panel ag-replay-panel--split');

  // Verify cap at 4 panes
  const paneC = drawer.addVariantPane();
  const paneD = drawer.addVariantPane();
  const paneE = drawer.addVariantPane();
  assert.ok(paneC && paneD);
  assert.equal(paneE, null);
  assert.equal(drawer.getState().panes.length, 4);
  await drawer.removeVariantPane(paneD.id);
  await drawer.removeVariantPane(paneC.id);
  assert.equal(drawer.getState().panes.length, 2);

  // Run All launches both panes concurrently
  const runAllPromise = drawer.runAllPanes();
  assert.equal(execCalls.length, 2);
  assert.equal(execCalls[0].payload.systemInstruction, 'Shared system instruction.');
  assert.equal(execCalls[1].payload.systemInstruction, 'Variant B custom system prompt');
  assert.equal(execCalls[0].payload.redactSecrets, true);
  assert.equal(execCalls[1].payload.redactSecrets, true);

  const [paneAState, paneBState] = drawer.getState().panes;
  assert.equal(paneAState.running, true);
  assert.equal(paneBState.running, true);

  // Stream into both panes independently without cross-talk
  eventHandler({
    replayId: paneAState.activeReplayId,
    type: 'delta',
    text: 'Original baseline answer\nLine two A',
    ttftMs: 150
  });
  eventHandler({
    replayId: paneBState.activeReplayId,
    type: 'delta',
    text: 'Original baseline answer\nLine two B',
    ttftMs: 90
  });
  assert.equal(drawer.getState().panes[0].streamText, 'Original baseline answer\nLine two A');
  assert.equal(drawer.getState().panes[1].streamText, 'Original baseline answer\nLine two B');

  // Cancel only Variant B while Variant A finishes cleanly
  await drawer.abortPane(paneB.id);
  assert.deepEqual(abortedIds, [paneBState.activeReplayId]);
  assert.equal(drawer.getState().panes[1].running, false);
  assert.equal(drawer.getState().panes[0].running, true);

  execCalls[1].resolve({ ok: false, cancelled: true });
  execCalls[0].resolve({
    ok: true,
    text: 'Original baseline answer\nLine two A',
    metrics: {
      actualModel: 'gpt-4o',
      ttftMs: 150,
      durationMs: 950,
      inputTokens: 200,
      outputTokens: 60,
      costUsd: 0.0011
    }
  });
  await runAllPromise;

  // Verify multi-column comparison table headers: Metric, Original, Variant A, Variant B
  const cmpEl = drawer.elements.panel.querySelector('[data-ag-replay-compare]');
  const tableEl = cmpEl.querySelector('table');
  const headerTexts = tableEl.children[0].children[0].children.map((th) => th.textContent);
  assert.deepEqual(headerTexts, ['Metric', 'Original', 'Variant A', 'Variant B']);

  // Enable inline diff comparing Original vs Variant A
  drawer.setDiffConfig({
    enabled: true,
    leftKey: 'original',
    rightKey: `pane:${drawer.getState().panes[0].id}`
  });
  const diffBox = drawer.elements.panel.querySelector('[data-ag-replay-diff-output]');
  assert.equal(diffBox.hidden, false);
  const diffLines = diffBox.children.map((n) => n.textContent);
  assert.deepEqual(diffLines, [
    '  Original baseline answer',
    '- Line two original',
    '+ Line two A'
  ]);

  // Verify closing drawer while both panes are running cancels all active panes
  abortedIds.length = 0;
  const runAll2 = drawer.runAllPanes();
  const activeIdsBeforeClose = drawer.getState().panes.map((p) => p.activeReplayId);
  assert.equal(activeIdsBeforeClose.filter(Boolean).length, 2);
  await drawer.close();
  assert.deepEqual(Array.from(abortedIds).sort(), Array.from(activeIdsBeforeClose).sort());
  assert.equal(drawer.getState().running, false);
  execCalls[2].resolve({ ok: false, cancelled: true });
  execCalls[3].resolve({ ok: false, cancelled: true });
  await runAll2;

  drawer.dispose();
});

test('parseNonNegInt prevents null/empty/whitespace/false stepIndex from coercing to 0 and leaking step 0 baselineResponseText', () => {
  const turnState = {
    steps: [
      { stepIndex: 0, plannerResponse: { response: 'Step 0 secret assistant output' } },
      { stepIndex: 1, userInput: { userResponse: 'Turn 1 user question' } },
      { stepIndex: 2, plannerResponse: { response: 'Turn 1 assistant reply' } }
    ]
  };
  const timeline = {
    recentConversationTurns: [
      { stepIndex: 0, role: 'assistant', text: 'Step 0 recent assistant output' },
      { stepIndex: 1, role: 'user', text: 'Turn 1 user question' }
    ]
  };

  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;

  for (const invalidStep of [null, undefined, '', '   ', false, -1, 1.5, {}]) {
    const hostRes = replayMod.hydrateReplayContext({
      stepIndex: invalidStep,
      request: { stepIndex: invalidStep },
      turnState,
      timeline
    });
    assert.equal(hostRes.stepIndex, null);
    assert.equal(hostRes.baselineResponseText, '');
    assert.equal(hostRes.messages.length, 3);

    const rendererRes = mod.hydrateReplayPayloadFromData({
      stepIndex: invalidStep,
      request: { stepIndex: invalidStep },
      turnState,
      timeline
    });
    assert.equal(rendererRes.stepIndex, null);
    assert.equal(rendererRes.baselineResponseText, '');
    assert.equal(rendererRes.messages.length, 3);
  }

  // Valid stepIndex: 0 remains valid and distinct from null
  const step0Host = replayMod.hydrateReplayContext({ stepIndex: 0, turnState });
  assert.equal(step0Host.stepIndex, 0);
  assert.equal(step0Host.baselineResponseText, 'Step 0 secret assistant output');

  const step0Renderer = mod.hydrateReplayPayloadFromData({ stepIndex: 0, turnState });
  assert.equal(step0Renderer.stepIndex, 0);
  assert.equal(step0Renderer.baselineResponseText, 'Step 0 secret assistant output');
});

test('ReplayManager ignores whitespace-only replayId in abortSender and hasActive instead of cancelling all replays', async () => {
  const openStreams = [];
  const mock = await startMockServer(async (req, res) => {
    for await (const _ch of req) {
      // drain
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }) + '\n\n');
    openStreams.push(res);
  });

  try {
    const cfg = buildMockProviderConfig(mock.url);
    const models = replayMod.listReplayModels(cfg);
    const manager = replayMod.createReplayManager();

    let started = null;
    const startedPromise = new Promise((resolve) => {
      started = resolve;
    });
    const runPromise = manager.runForSender('win-ws', {
      replayId: 'rp-keep',
      config: cfg,
      modelRef: models[0].slug,
      messages: [{ role: 'user', text: 'hello' }],
      onEvent: (evt) => {
        if (evt.type === 'delta' && started) {
          started();
          started = null;
        }
      }
    });
    await startedPromise;

    assert.equal(manager.hasActive('win-ws', '   '), false);
    assert.equal(manager.abortSender('win-ws', '   '), false);
    assert.equal(manager.hasActive('win-ws', 'rp-keep'), true);
    assert.equal(manager.getActiveCount('win-ws'), 1);

    assert.equal(manager.abortSender('win-ws'), true);
    const res = await runPromise;
    assert.equal(res.cancelled, true);
  } finally {
    for (const r of openStreams) {
      try {
        r.end();
      } catch {}
    }
    await mock.close();
  }
});

test('renderer replay drawer regressions: custom prompt toggle copies latest shared prompt, removeVariantPane handles async races, and streaming diff throttles while preserving scrollTop', async () => {
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = {
    window: {},
    globalThis: {},
    module: { exports: {} },
    setTimeout,
    clearTimeout
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;

  function makeEl(tag) {
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      scrollTop: 0,
      children: [],
      style: {},
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      appendChild(child) {
        if (child && child._isFragment) {
          for (const c of child.children) {
            c.parentNode = el;
            el.children.push(c);
          }
          child.children = [];
          return child;
        }
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      replaceChildren(...nodes) {
        el.scrollTop = 0;
        el.children = [];
        for (const n of nodes) el.appendChild(n);
      },
      replaceWith(next) {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) {
          next.parentNode = el.parentNode;
          el.parentNode.children[idx] = next;
        }
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
      dispatch(type) {
        for (const fn of listeners.get(type) || []) fn({ target: el });
      },
      querySelector(sel) {
        const attrMatch = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(sel);
        const tagMatch = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
        const idMatch = sel.startsWith('#') ? sel.slice(1) : null;
        const visit = (node) => {
          for (const ch of node.children || []) {
            if (idMatch && ch.id === idMatch) return ch;
            if (tagMatch && ch.tagName === tagMatch) return ch;
            if (attrMatch) {
              const val = ch.getAttribute(attrMatch[1]);
              if (val !== null && (attrMatch[2] === undefined || val === attrMatch[2])) return ch;
            }
            const nested = visit(ch);
            if (nested) return nested;
          }
          return null;
        };
        return visit(el);
      }
    };
    return el;
  }

  const fakeDoc = {
    head: makeEl('head'),
    body: makeEl('body'),
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => ({
      _isFragment: true,
      children: [],
      appendChild(c) {
        this.children.push(c);
        return c;
      }
    })
  };

  const rafQueue = [];
  let rafIdSeq = 0;
  const fakeWin = {
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(fn) {
      rafIdSeq += 1;
      rafQueue.push({ id: rafIdSeq, fn });
      return rafIdSeq;
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex((item) => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    }
  };
  const flushRaf = () => {
    while (rafQueue.length > 0) {
      const item = rafQueue.shift();
      item.fn();
    }
  };

  let eventHandler = null;
  const execCalls = [];
  const abortResolvers = new Map();

  const drawer = mod.createRequestReplayDrawer({
    document: fakeDoc,
    window: fakeWin,
    mountRoot: fakeDoc.body,
    lang: 'en',
    theme: 'dark',
    diffThrottleMs: 0,
    listModels: async () => ({
      ok: true,
      models: [
        {
          slug: 'cv-gpt4o',
          id: 'gpt-4o',
          upstreamId: 'gpt-4o',
          label: 'GPT-4o',
          providerName: 'OpenAI'
        },
        {
          slug: 'cv-mini',
          id: 'gpt-4o-mini',
          upstreamId: 'gpt-4o-mini',
          label: 'GPT-4o Mini',
          providerName: 'OpenAI'
        }
      ]
    }),
    executeReplay: (payload) =>
      new Promise((resolve) => {
        execCalls.push({ payload, resolve });
      }),
    abortReplay: ({ replayId }) =>
      new Promise((resolve) => {
        if (abortResolvers.has(replayId)) {
          abortResolvers.get(replayId)(() => resolve({ ok: true, aborted: true }));
        } else {
          resolve({ ok: true, aborted: true });
        }
      }),
    onReplayEvent: (cb) => {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    }
  });

  await drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'Original shared system prompt',
      messages: [{ role: 'user', text: 'Original shared message' }],
      tools: [],
      metadataOnly: false,
      baselineResponseText: 'Line 1\nOld line 2',
      baseline: { modelLabel: 'GPT-4o' }
    }
  });

  // Regression 1: addVariantPane + edit shared prompt + enable customPromptToggle copies latest systemInstruction & messages
  const paneB = drawer.addVariantPane();
  assert.ok(paneB);

  const sharedSysTa = drawer.elements.panel.querySelector('[data-ag-replay-system="true"]');
  sharedSysTa.value = 'Updated shared system prompt';
  sharedSysTa.dispatch('input');
  const sharedMsgTa = drawer.elements.panel.querySelector('[data-ag-replay-msg-index="0"]');
  sharedMsgTa.value = 'Updated shared message';
  sharedMsgTa.dispatch('input');

  const toggleB = drawer.elements.panel.querySelector(
    `[data-ag-replay-pane-prompt-toggle="${paneB.id}"]`
  );
  toggleB.checked = true;
  toggleB.dispatch('change');

  const paneBStateAfterToggle = drawer.getState().panes.find((p) => p.id === paneB.id);
  assert.equal(paneBStateAfterToggle.customPromptEnabled, true);
  assert.equal(paneBStateAfterToggle.systemInstruction, 'Updated shared system prompt');
  assert.deepEqual(structuredClone(paneBStateAfterToggle.messages), [
    { role: 'user', text: 'Updated shared message' }
  ]);

  // Toggling OFF and back ON preserves user's custom edits
  const paneBSysTa = drawer.elements.panel.querySelector(
    `[data-ag-replay-pane-system="${paneB.id}"]`
  );
  paneBSysTa.value = 'Custom B override';
  paneBSysTa.dispatch('input');
  const toggleB2 = drawer.elements.panel.querySelector(
    `[data-ag-replay-pane-prompt-toggle="${paneB.id}"]`
  );
  toggleB2.checked = false;
  toggleB2.dispatch('change');
  const toggleB3 = drawer.elements.panel.querySelector(
    `[data-ag-replay-pane-prompt-toggle="${paneB.id}"]`
  );
  toggleB3.checked = true;
  toggleB3.dispatch('change');
  assert.equal(
    drawer.getState().panes.find((p) => p.id === paneB.id).systemInstruction,
    'Custom B override'
  );

  // Regression 2: streaming diff coalesces burst deltas via rAF and preserves diffOutputWrapEl.scrollTop
  const paneAId = drawer.getState().panes[0].id;
  drawer.setDiffConfig({
    enabled: true,
    leftKey: 'original',
    rightKey: `pane:${paneAId}`
  });
  const runAPromise = drawer.runPane(paneAId);
  const activeAId = drawer.getState().panes[0].activeReplayId;

  const diffBox = drawer.elements.panel.querySelector('[data-ag-replay-diff-output="true"]');
  diffBox.scrollTop = 140;
  let diffRebuildCount = 0;
  const origReplaceChildren = diffBox.replaceChildren.bind(diffBox);
  diffBox.replaceChildren = (...nodes) => {
    diffRebuildCount += 1;
    return origReplaceChildren(...nodes);
  };

  for (let i = 0; i < 20; i += 1) {
    eventHandler({
      replayId: activeAId,
      type: 'delta',
      text: i === 0 ? 'Line 1\n' : `chunk-${i} `
    });
  }
  assert.equal(diffRebuildCount, 0, 'burst deltas must not rebuild diff synchronously');
  assert.equal(rafQueue.length, 1, 'burst deltas must coalesce into a single scheduled rAF');

  flushRaf();
  assert.equal(diffRebuildCount, 1);
  assert.equal(diffBox.scrollTop, 140, 'diff scrollTop must be preserved across streaming updates');

  // Finish pane A and verify full render also preserves diff scrollTop
  execCalls[0].resolve({ ok: true, text: drawer.getState().panes[0].streamText });
  await runAPromise;
  const diffBoxAfterDone = drawer.elements.panel.querySelector(
    '[data-ag-replay-diff-output="true"]'
  );
  assert.equal(diffBoxAfterDone.scrollTop, 140);

  // Regression 3a: concurrent removeVariantPane on both remaining panes never empties state.panes
  const runAllForRace = drawer.runAllPanes();
  const [p0Race, p1Race] = drawer.getState().panes;
  let finishAbort0 = null;
  let finishAbort1 = null;
  abortResolvers.set(p0Race.activeReplayId, (done) => {
    finishAbort0 = done;
  });
  abortResolvers.set(p1Race.activeReplayId, (done) => {
    finishAbort1 = done;
  });

  const rm0Promise = drawer.removeVariantPane(p0Race.id);
  const rm1Promise = drawer.removeVariantPane(p1Race.id);
  finishAbort0();
  finishAbort1();
  const [rm0Ok, rm1Ok] = await Promise.all([rm0Promise, rm1Promise]);
  assert.equal([rm0Ok, rm1Ok].filter(Boolean).length, 1);
  assert.equal(drawer.getState().panes.length, 1);

  execCalls[1].resolve({ ok: false, cancelled: true });
  execCalls[2].resolve({ ok: false, cancelled: true });
  await runAllForRace;

  // Regression 3b: removeVariantPane re-locates pane by reference after index shift during await
  const shiftPaneB = drawer.addVariantPane();
  const shiftPaneC = drawer.addVariantPane();
  assert.equal(drawer.getState().panes.length, 3);
  const runShiftC = drawer.runPane(shiftPaneC.id);
  const shiftCReplayId = drawer.getState().panes.find((p) => p.id === shiftPaneC.id).activeReplayId;
  let finishShiftCAbort = null;
  abortResolvers.set(shiftCReplayId, (done) => {
    finishShiftCAbort = done;
  });

  const rmShiftCPromise = drawer.removeVariantPane(shiftPaneC.id);
  // Remove the first pane while C's abort is in flight, shifting C's index from 2 to 1
  const firstPaneId = drawer.getState().panes[0].id;
  assert.equal(await drawer.removeVariantPane(firstPaneId), true);
  finishShiftCAbort();
  assert.equal(await rmShiftCPromise, true);
  assert.deepEqual(
    Array.from(drawer.getState().panes, (p) => p.id),
    [shiftPaneB.id]
  );
  execCalls[3].resolve({ ok: false, cancelled: true });
  await runShiftC;

  // Regression 3c: removeVariantPane does not delete a pane from a newly opened session
  const stalePane = drawer.addVariantPane();
  const runStale = drawer.runPane(stalePane.id);
  const staleReplayId = drawer.getState().panes.find((p) => p.id === stalePane.id).activeReplayId;
  const staleAbortFinishers = [];
  abortResolvers.set(staleReplayId, (done) => {
    staleAbortFinishers.push(done);
  });
  const rmStalePromise = drawer.removeVariantPane(stalePane.id);
  const reopenPromise = drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'New session',
      messages: [{ role: 'user', text: 'New msg' }],
      tools: [],
      metadataOnly: false,
      baseline: { modelLabel: 'GPT-4o' }
    }
  });
  // Finish reopen's abort first so state.panes is replaced by the new session before rmStalePromise resumes
  assert.equal(staleAbortFinishers.length, 2);
  staleAbortFinishers[1]();
  await reopenPromise;
  drawer.addVariantPane();
  const newSessionIds = Array.from(drawer.getState().panes, (p) => p.id);
  staleAbortFinishers[0]();
  assert.equal(await rmStalePromise, false);
  assert.deepEqual(
    Array.from(drawer.getState().panes, (p) => p.id),
    newSessionIds
  );
  execCalls[4].resolve({ ok: false, cancelled: true });
  await runStale;

  drawer.dispose();
});
