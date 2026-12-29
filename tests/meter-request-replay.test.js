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

test('hydrateReplayContext preserves all 4 turns when stepIndex is null/non-integer and filters to step 0 when stepIndex is 0', () => {
  const turnState = {
    systemInstruction: { parts: [{ text: 'System rule 1' }, { text: 'System rule 2' }] },
    steps: [
      { stepIndex: 0, userInput: { items: [{ text: 'Turn 0 user' }] } },
      { stepIndex: 1, plannerResponse: { response: 'Turn 1 assistant' } },
      { stepIndex: 2, userInput: { items: [{ text: 'Turn 2 user' }] } },
      { stepIndex: 3, plannerResponse: { response: 'Turn 3 assistant' } }
    ]
  };

  for (const invalidStep of [
    null,
    undefined,
    '',
    '   ',
    false,
    true,
    -1,
    1.5,
    {},
    '1e2',
    '0x10',
    '+1',
    '1.0',
    Number.MAX_SAFE_INTEGER + 1,
    '9007199254740992'
  ]) {
    const res = replayMod.hydrateReplayContext({
      turnState,
      stepIndex: invalidStep,
      request: { cascadeId: 'cid-multi', stepIndex: invalidStep, model: 'gpt-4o' }
    });
    assert.equal(res.metadataOnly, false);
    assert.equal(res.stepIndex, null);
    assert.equal(res.baseline.stepIndex, null);
    assert.equal(res.systemInstruction, 'System rule 1\nSystem rule 2');
    assert.deepEqual(res.messages, [
      { role: 'user', text: 'Turn 0 user' },
      { role: 'assistant', text: 'Turn 1 assistant' },
      { role: 'user', text: 'Turn 2 user' },
      { role: 'assistant', text: 'Turn 3 assistant' }
    ]);
  }

  // stepIndex: 0 remains valid and distinct from null
  const stepZeroUser = replayMod.hydrateReplayContext({
    turnState,
    stepIndex: 0,
    request: { cascadeId: 'cid-multi', stepIndex: 0, model: 'gpt-4o' }
  });
  assert.equal(stepZeroUser.stepIndex, 0);
  assert.equal(stepZeroUser.baseline.stepIndex, 0);
  assert.deepEqual(stepZeroUser.messages, [{ role: 'user', text: 'Turn 0 user' }]);

  // When step 0 itself is an assistant response, targeting stepIndex: 0 omits step 0 assistant output
  const stepZeroAssistant = replayMod.hydrateReplayContext({
    turnState: {
      steps: [
        { stepIndex: 0, plannerResponse: { response: 'Step 0 assistant output' } },
        { stepIndex: 1, userInput: { userResponse: 'Later user turn' } }
      ]
    },
    stepIndex: 0,
    request: { cascadeId: 'cid-step0-assistant', stepIndex: 0 }
  });
  assert.equal(stepZeroAssistant.stepIndex, 0);
  assert.equal(stepZeroAssistant.metadataOnly, true);
  assert.deepEqual(stepZeroAssistant.messages, [{ role: 'user', text: '' }]);
});

test('hydrateReplayPayloadFromData fallback handles null stepIndex, userInput.items, and object systemInstruction parts', () => {
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;

  const turnState = {
    systemInstruction: {
      parts: [{ text: 'Follow project conventions.' }, { text: 'Ignored thought', thought: true }]
    },
    steps: [
      { stepIndex: 0, userInput: { items: [{ text: 'First question' }] } },
      { stepIndex: 1, plannerResponse: { response: 'First answer' } },
      { stepIndex: 2, userInput: { items: [{ text: 'Second question' }] } },
      { stepIndex: 3, plannerResponse: { response: 'Second answer' } }
    ]
  };

  const hydratedNull = mod.hydrateReplayPayloadFromData({
    turnState,
    stepIndex: null,
    request: { cascadeId: 'cid-fb', stepIndex: null, model: 'gpt-4o' }
  });
  assert.equal(hydratedNull.metadataOnly, false);
  assert.equal(hydratedNull.stepIndex, null);
  assert.equal(hydratedNull.baseline.stepIndex, null);
  assert.equal(hydratedNull.systemInstruction, 'Follow project conventions.');
  assert.deepEqual(structuredClone(hydratedNull.messages), [
    { role: 'user', text: 'First question' },
    { role: 'assistant', text: 'First answer' },
    { role: 'user', text: 'Second question' },
    { role: 'assistant', text: 'Second answer' }
  ]);

  const hydratedZero = mod.hydrateReplayPayloadFromData({
    turnState,
    stepIndex: 0,
    request: { cascadeId: 'cid-fb', stepIndex: 0, model: 'gpt-4o' }
  });
  assert.equal(hydratedZero.stepIndex, 0);
  assert.equal(hydratedZero.baseline.stepIndex, 0);
  assert.deepEqual(structuredClone(hydratedZero.messages), [
    { role: 'user', text: 'First question' }
  ]);
});

test('context-meter:replay-request hydrate-context IPC action loads host data, preserves local origin guard, and hydrates via request-replay.js', async () => {
  const meterMain = require('../lib/meter-main');
  const handlers = new Map();
  let timelineCalls = 0;
  let turnStateCalls = 0;

  meterMain.registerMeterIpcHandlers(
    {
      handle(channel, handler) {
        handlers.set(channel, handler);
      }
    },
    {
      collectSessionTimelineAsync: async (cid) => {
        timelineCalls += 1;
        return {
          cascadeId: cid,
          systemPrompt: 'Timeline fallback system prompt',
          turns: [{ stepIndex: 0, userPrompt: 'Timeline user turn' }]
        };
      },
      collectTurnState: async (_origin, cid) => {
        turnStateCalls += 1;
        return {
          cascadeId: cid,
          systemInstruction: { parts: [{ text: 'Host structured system prompt' }] },
          steps: [
            { stepIndex: 0, userInput: { items: [{ text: 'Host turn 0' }] } },
            { stepIndex: 1, plannerResponse: { response: 'Host turn 1' } },
            { stepIndex: 2, userInput: { items: [{ text: 'Host turn 2' }] } },
            { stepIndex: 3, plannerResponse: { response: 'Host turn 3' } }
          ]
        };
      }
    }
  );

  const replayHandler = handlers.get('context-meter:replay-request');
  assert.equal(typeof replayHandler, 'function');

  // Non-local origin must still be rejected
  await assert.rejects(
    () =>
      replayHandler(
        {
          senderFrame: { url: 'https://evil.example.com/', parent: null },
          sender: { getURL: () => 'https://evil.example.com/', mainFrame: null }
        },
        { action: 'hydrate-context', cascadeId: 'cid-host' }
      ),
    /仅允许本机主聊天窗口/
  );

  const localFrame = { url: 'http://127.0.0.1:43123/index.html', parent: null };
  const localEvent = {
    senderFrame: localFrame,
    sender: {
      id: 42,
      mainFrame: localFrame,
      getURL: () => localFrame.url
    }
  };

  // Without fallbackTimeline: loads both timeline and turnState
  const res = await replayHandler(localEvent, {
    action: 'hydrate-context',
    cascadeId: 'cid-host',
    stepIndex: null,
    request: { cascadeId: 'cid-host', stepIndex: null, model: 'gpt-4o' }
  });
  assert.equal(res.ok, true);
  assert.equal(timelineCalls, 1);
  assert.equal(turnStateCalls, 1);
  assert.equal(res.hydrated.metadataOnly, false);
  assert.equal(res.hydrated.stepIndex, null);
  assert.equal(res.hydrated.baseline.stepIndex, null);
  assert.equal(res.hydrated.systemInstruction, 'Host structured system prompt');
  assert.equal(res.hydrated.messages.length, 4);

  // With fallbackTimeline: skips host timeline fetch and still loads turnState
  const resWithFallback = await replayHandler(localEvent, {
    action: 'hydrate-context',
    cascadeId: 'cid-host',
    stepIndex: 0,
    request: { cascadeId: 'cid-host', stepIndex: 0, model: 'gpt-4o' },
    fallbackTimeline: { turns: [{ stepIndex: 0, userPrompt: 'Fallback turn' }] }
  });
  assert.equal(resWithFallback.ok, true);
  assert.equal(timelineCalls, 1);
  assert.equal(turnStateCalls, 2);
  assert.equal(resWithFallback.hydrated.stepIndex, 0);
  assert.deepEqual(resWithFallback.hydrated.messages, [{ role: 'user', text: 'Host turn 0' }]);

  // Invalid cascadeId type or excessive length must be rejected before host fetches
  const resNonStringCid = await replayHandler(localEvent, {
    action: 'hydrate-context',
    cascadeId: { bad: true }
  });
  assert.equal(resNonStringCid.ok, false);
  assert.equal(resNonStringCid.error, 'invalid_cascade_id');

  const resLongCid = await replayHandler(localEvent, {
    action: 'hydrate-context',
    cascadeId: 'a'.repeat(257)
  });
  assert.equal(resLongCid.ok, false);
  assert.equal(resLongCid.error, 'invalid_cascade_id');
  assert.equal(timelineCalls, 1);
  assert.equal(turnStateCalls, 2);
});

test('src/renderer/main.js hydrateReplayContextFromHost calls host hydrate-context IPC action first', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'main.js'), 'utf8');
  const startIdx = mainSrc.indexOf('async function hydrateReplayContextFromHost(');
  assert.ok(startIdx >= 0, 'hydrateReplayContextFromHost should exist in src/renderer/main.js');
  const snippet = mainSrc.slice(startIdx, startIdx + 1800);
  assert.match(snippet, /action:\s*'hydrate-context'/);
  assert.match(snippet, /api\.replayRequest\(/);
  assert.match(snippet, /fallbackTimeline/);
});

test('renderer replay drawer guards concurrent open races and close/dispose during pending hydration', async () => {
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;

  let renderCount = 0;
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
        renderCount += 1;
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
          slug: 'cv-claude',
          id: 'claude-sonnet',
          upstreamId: 'claude-sonnet',
          label: 'Claude',
          providerName: 'Anthropic'
        }
      ]
    })
  });

  // Case 1: Open request A (slow), immediately open request B (fast), then resolve A
  let resolveA;
  let resolveB;
  const openA = drawer.open({
    source: 'ledger',
    baseline: { callId: 'req-A', model: 'gpt-4o' },
    hydrate: () =>
      new Promise((resolve) => {
        resolveA = resolve;
      })
  });
  const openB = drawer.open({
    source: 'trace',
    baseline: { callId: 'req-B', model: 'claude-sonnet' },
    hydrate: () =>
      new Promise((resolve) => {
        resolveB = resolve;
      })
  });

  resolveB({
    systemInstruction: 'System B',
    messages: [{ role: 'user', text: 'Prompt B' }],
    tools: [{ name: 'tool_b', description: '', parameters: {} }],
    metadataOnly: false,
    baseline: { callId: 'req-B', model: 'claude-sonnet', modelLabel: 'Claude' }
  });
  await openB;

  assert.equal(drawer.getState().open, true);
  assert.equal(drawer.getState().loadingContext, false);
  assert.equal(drawer.getState().systemInstruction, 'System B');
  assert.equal(drawer.getState().messages[0].text, 'Prompt B');
  assert.equal(drawer.getState().baseline.callId, 'req-B');
  assert.equal(drawer.getState().selectedModel, 'cv-claude');

  const rendersAfterB = renderCount;
  // Now resolve stale A — must be completely ignored
  resolveA({
    systemInstruction: 'Stale System A',
    messages: [{ role: 'user', text: 'Stale Prompt A' }],
    tools: [],
    metadataOnly: true,
    baseline: { callId: 'req-A', model: 'gpt-4o', modelLabel: 'GPT-4o' }
  });
  await openA;

  assert.equal(drawer.getState().systemInstruction, 'System B');
  assert.equal(drawer.getState().messages[0].text, 'Prompt B');
  assert.equal(drawer.getState().metadataOnly, false);
  assert.equal(drawer.getState().baseline.callId, 'req-B');
  assert.equal(drawer.getState().selectedModel, 'cv-claude');
  assert.equal(renderCount, rendersAfterB);

  // Case 2: Close drawer while hydration is pending
  let resolveC;
  const openC = drawer.open({
    source: 'ledger',
    baseline: { callId: 'req-C' },
    hydrate: () =>
      new Promise((resolve) => {
        resolveC = resolve;
      })
  });
  await drawer.close();
  assert.equal(drawer.getState().open, false);
  assert.equal(drawer.getState().loadingContext, false);

  const rendersAfterClose = renderCount;
  resolveC({
    systemInstruction: 'Stale After Close',
    messages: [{ role: 'user', text: 'Should not write after close' }],
    tools: [],
    metadataOnly: false,
    baseline: { callId: 'req-C' }
  });
  await openC;

  assert.equal(drawer.getState().open, false);
  assert.equal(drawer.getState().systemInstruction, '');
  assert.equal(renderCount, rendersAfterClose);

  // Case 3: Dispose drawer while hydration is pending
  let resolveD;
  const openD = drawer.open({
    source: 'ledger',
    baseline: { callId: 'req-D' },
    hydrate: () =>
      new Promise((resolve) => {
        resolveD = resolve;
      })
  });
  drawer.dispose();
  assert.equal(drawer.getState().open, false);
  assert.equal(drawer.getState().disposed, true);
  assert.equal(drawer.getState().loadingContext, false);

  const rendersAfterDispose = renderCount;
  resolveD({
    systemInstruction: 'Stale After Dispose',
    messages: [{ role: 'user', text: 'Should not write after dispose' }],
    tools: [],
    metadataOnly: false,
    baseline: { callId: 'req-D' }
  });
  await openD;

  assert.equal(drawer.getState().open, false);
  assert.equal(drawer.getState().disposed, true);
  assert.equal(drawer.getState().systemInstruction, '');
  assert.equal(renderCount, rendersAfterDispose);
});

test('shared replay telemetry normalization aligns included-cache and cache-write flags across backend and renderer', () => {
  const metricsSpec = require('../lib/meter-metrics-spec');
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.__AGMetricsSpec = metricsSpec;
  vm.runInNewContext(drawerSrc, sandbox);
  const drawerMod = sandbox.AGRequestReplayDrawer;

  // Case 1: inputIncludesCache: true
  const includedCacheReq = {
    model: 'claude-sonnet-4-5',
    inputTokens: 10000,
    cacheReadTokens: 8000,
    outputTokens: 500,
    inputIncludesCache: true,
    costUSD: 0.0425
  };
  const backendBaseline = replayMod.buildBaselineMetrics(includedCacheReq);
  const rendererHydrated = drawerMod.hydrateReplayPayloadFromData({ request: includedCacheReq });

  assert.equal(backendBaseline.inputTokens, 2000);
  assert.equal(backendBaseline.cacheReadTokens, 8000);
  assert.equal(backendBaseline.outputTokens, 500);
  assert.equal(backendBaseline.totalTokens, 10500);
  assert.equal(backendBaseline.costUsd, 0.0425);

  assert.equal(rendererHydrated.baseline.inputTokens, 2000);
  assert.equal(rendererHydrated.baseline.cacheReadTokens, 8000);
  assert.equal(rendererHydrated.baseline.outputTokens, 500);
  assert.equal(rendererHydrated.baseline.totalTokens, 10500);
  assert.equal(rendererHydrated.baseline.costUsd, 0.0425);

  // Case 2: cacheCreationTokensIncluded & freshInputIncludesCacheWrite
  const cacheWriteReq = {
    model: 'claude-sonnet-4-5',
    inputTokens: 10000,
    cacheReadTokens: 5000,
    cacheCreationInputTokens: 2000,
    outputTokens: 400,
    inputIncludesCache: true,
    cacheCreationTokensIncluded: true
  };
  const cwBackend = replayMod.buildBaselineMetrics(cacheWriteReq);
  const cwRenderer = drawerMod.hydrateReplayPayloadFromData({ request: cacheWriteReq });
  assert.equal(cwBackend.inputTokens, 3000);
  assert.equal(cwBackend.cacheWriteTokens, 2000);
  assert.equal(cwBackend.totalTokens, 10400);
  assert.deepEqual(cwRenderer.baseline, cwBackend);

  // Case 3: freshInputIncludesCacheWrite without inputIncludesCache
  const freshWriteReq = {
    model: 'claude-sonnet-4-5',
    inputTokens: 4000,
    cacheReadTokens: 6000,
    cacheWriteTokens: 1500,
    outputTokens: 300,
    freshInputIncludesCacheWrite: true
  };
  const fwBackend = replayMod.buildBaselineMetrics(freshWriteReq);
  const fwRenderer = drawerMod.hydrateReplayPayloadFromData({ request: freshWriteReq });
  assert.equal(fwBackend.inputTokens, 2500);
  assert.equal(fwBackend.totalTokens, 10300);
  assert.deepEqual(fwRenderer.baseline, fwBackend);

  // Case 4: explicit uncachedInputTokens takes precedence
  const explicitUncachedReq = {
    model: 'gpt-4o',
    inputTokens: 10000,
    uncachedInputTokens: 1800,
    cacheReadTokens: 8200,
    outputTokens: 200
  };
  const euBackend = replayMod.buildBaselineMetrics(explicitUncachedReq);
  const euRenderer = drawerMod.hydrateReplayPayloadFromData({ request: explicitUncachedReq });
  assert.equal(euBackend.inputTokens, 1800);
  assert.equal(euBackend.totalTokens, 10200);
  assert.deepEqual(euRenderer.baseline, euBackend);
});

test('openRequestReplayFromLedger reads costDetail.costUSD and drawer.open preserves ledger cost and uncached input before and after async hydration', async () => {
  const metricsSpec = require('../lib/meter-metrics-spec');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'main.js'), 'utf8');
  const fnStart = mainSrc.indexOf('function openRequestReplayFromLedger(payload = {})');
  assert.ok(fnStart > 0, 'openRequestReplayFromLedger must exist in src/renderer/main.js');
  const fnEnd = mainSrc.indexOf('function openRequestReplayFromTrace(payload = {})', fnStart);
  assert.ok(fnEnd > fnStart, 'openRequestReplayFromTrace must follow openRequestReplayFromLedger');
  const ledgerEntrySrc = mainSrc.slice(fnStart, fnEnd);
  assert.equal(
    ledgerEntrySrc.includes('costDetail.totalCost'),
    false,
    'openRequestReplayFromLedger must not read undefined costDetail.totalCost'
  );
  assert.match(ledgerEntrySrc, /costDetail\.costUSD/);

  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.__AGMetricsSpec = metricsSpec;
  vm.runInNewContext(drawerSrc, sandbox);
  const drawerMod = sandbox.AGRequestReplayDrawer;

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
        const tagMatch = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
        const classMatch = sel.startsWith('.') ? sel.slice(1) : null;
        const visit = (node) => {
          for (const ch of node.children || []) {
            if (tagMatch && ch.tagName === tagMatch) return ch;
            if (
              classMatch &&
              String(ch.className || '')
                .split(/\s+/)
                .includes(classMatch)
            )
              return ch;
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

  function extractCompareRows(rootEl) {
    const table = rootEl.querySelector('.ag-replay-compare-table');
    if (!table) return [];
    const tbody = table.querySelector('tbody');
    if (!tbody) return [];
    return tbody.children.map((tr) => tr.children.map((td) => td.textContent));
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

  const drawer = drawerMod.createRequestReplayDrawer({
    document: fakeDoc,
    window: { addEventListener() {}, removeEventListener() {} },
    mountRoot: fakeDoc.body,
    lang: 'en',
    theme: 'dark',
    listModels: async () => ({ ok: true, models: [] })
  });

  // Execute openRequestReplayFromLedger in a sandbox wired to our drawer
  let resolveHydration = null;
  let capturedOpenPromise = null;
  const ledgerSandbox = {
    globalThis: { __AGMetricsSpec: metricsSpec },
    currentPanelLanguage: 'en',
    isLightWorkspaceThemeNow: () => false,
    getOrCreateRequestReplayDrawer: () => ({
      open(opts) {
        capturedOpenPromise = drawer.open(opts);
        return capturedOpenPromise;
      }
    }),
    hydrateReplayContextFromHost: ({ request }) =>
      new Promise((resolve) => {
        resolveHydration = () =>
          resolve(
            drawerMod.hydrateReplayPayloadFromData({
              request: {
                // Simulate raw record where costUsd is absent and inputTokens is raw 10000
                model: request.model,
                callId: 'call-hydrated-99',
                inputTokens: 10000,
                cacheReadTokens: 8000,
                outputTokens: 500,
                inputIncludesCache: true
              },
              turnState: {
                steps: [{ stepIndex: 0, userInput: { userResponse: 'Hydrated prompt' } }]
              }
            })
          );
      })
  };
  vm.runInNewContext(
    `${ledgerEntrySrc}; globalThis.__run = openRequestReplayFromLedger;`,
    ledgerSandbox
  );

  ledgerSandbox.globalThis.__run({
    record: {
      cascadeId: 'cid-cached',
      model: 'claude-sonnet-4-5',
      ttftSec: 0.42,
      durationSec: 1.85,
      inputTokens: 10000,
      cacheReadTokens: 8000,
      outputTokens: 500,
      inputIncludesCache: true
    },
    costDetail: {
      isPriced: true,
      costUSD: 0.0425,
      inp: 2000,
      cacheRead: 8000,
      outp: 500
    }
  });

  // Before async hydration completes: Original cost and tokens must already be exact
  const rowsBefore = extractCompareRows(drawer.elements.panel);
  const tokensRowBefore = rowsBefore.find((r) => r[0] === 'Input / Output Tokens');
  const costRowBefore = rowsBefore.find((r) => r[0] === 'Estimated Cost');
  assert.equal(tokensRowBefore[1], '2,000 / 500');
  assert.equal(costRowBefore[1], '$0.0425');
  assert.equal(drawer.getState().baseline.inputTokens, 2000);
  assert.equal(drawer.getState().baseline.costUsd, 0.0425);

  // Complete async hydration
  resolveHydration();
  await capturedOpenPromise;

  // After hydration: verified ledger cost & uncached input remain intact, missing fields filled
  const finalBaseline = drawer.getState().baseline;
  assert.equal(finalBaseline.inputTokens, 2000);
  assert.equal(finalBaseline.cacheReadTokens, 8000);
  assert.equal(finalBaseline.outputTokens, 500);
  assert.equal(finalBaseline.totalTokens, 10500);
  assert.equal(finalBaseline.costUsd, 0.0425);
  assert.equal(finalBaseline.callId, 'call-hydrated-99');

  const rowsAfter = extractCompareRows(drawer.elements.panel);
  const tokensRowAfter = rowsAfter.find((r) => r[0] === 'Input / Output Tokens');
  const costRowAfter = rowsAfter.find((r) => r[0] === 'Estimated Cost');
  assert.equal(tokensRowAfter[1], '2,000 / 500');
  assert.equal(costRowAfter[1], '$0.0425');

  drawer.dispose();
});

test('executeReplay returns null token counters and costUsd when stream omits usage, and drawer renders em-dash', async () => {
  const metricsSpec = require('../lib/meter-metrics-spec');
  const mock = await startMockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'data: ' +
        JSON.stringify({
          model: 'gpt-4o-mini-2026',
          choices: [{ delta: { content: 'No usage chunk here.' } }]
        }) +
        '\n\n'
    );
    res.write(
      'data: ' +
        JSON.stringify({
          model: 'gpt-4o-mini-2026',
          choices: [{ delta: {}, finish_reason: 'stop' }]
        }) +
        '\n\n'
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    const cfg = buildMockProviderConfig(mock.url);
    const models = replayMod.listReplayModels(cfg);
    const result = await replayMod.executeReplay({
      config: cfg,
      modelRef: models[0].slug,
      messages: [{ role: 'user', text: 'Reply without usage metadata' }]
    });

    assert.equal(result.ok, true);
    assert.equal(result.text, 'No usage chunk here.');
    assert.equal(result.metrics.inputTokens, null);
    assert.equal(result.metrics.outputTokens, null);
    assert.equal(result.metrics.cacheReadTokens, null);
    assert.equal(result.metrics.cacheWriteTokens, null);
    assert.equal(result.metrics.totalTokens, null);
    assert.equal(result.metrics.costUsd, null);
    assert.ok(result.metrics.ttftMs !== null && result.metrics.ttftMs >= 0);
    assert.ok(result.metrics.durationMs !== null && result.metrics.durationMs >= 0);

    // Verify drawer renders '—' in Replayed tokens and cost cells, and single-side null does not coerce to 0
    const drawerSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
      'utf8'
    );
    const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.__AGMetricsSpec = metricsSpec;
    vm.runInNewContext(drawerSrc, sandbox);
    const drawerMod = sandbox.AGRequestReplayDrawer;

    function makeEl(tag) {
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
        remove() {},
        addEventListener() {},
        removeEventListener() {},
        querySelector(sel) {
          const tagMatch = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
          const classMatch = sel.startsWith('.') ? sel.slice(1) : null;
          const visit = (node) => {
            for (const ch of node.children || []) {
              if (tagMatch && ch.tagName === tagMatch) return ch;
              if (
                classMatch &&
                String(ch.className || '')
                  .split(/\s+/)
                  .includes(classMatch)
              )
                return ch;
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

    const drawer = drawerMod.createRequestReplayDrawer({
      document: fakeDoc,
      window: { addEventListener() {}, removeEventListener() {} },
      mountRoot: fakeDoc.body,
      lang: 'en',
      theme: 'dark',
      listModels: async () => ({
        ok: true,
        models: [{ slug: 'cv-gpt4o', id: 'gpt-4o', upstreamId: 'gpt-4o', label: 'GPT-4o' }]
      }),
      executeReplay: async () => result
    });

    await drawer.open({
      source: 'ledger',
      baseline: { inputTokens: 1200, outputTokens: null, costUsd: 0.01 },
      hydrated: {
        systemInstruction: '',
        messages: [{ role: 'user', text: 'Test' }],
        tools: [],
        metadataOnly: false,
        baseline: {}
      }
    });
    await drawer.runReplay();

    const table = drawer.elements.panel.querySelector('.ag-replay-compare-table');
    const tbody = table.querySelector('tbody');
    const rows = tbody.children.map((tr) => tr.children.map((td) => td.textContent));
    const tokensRow = rows.find((r) => r[0] === 'Input / Output Tokens');
    const costRow = rows.find((r) => r[0] === 'Estimated Cost');
    // Single-side null renders '1,200 / —' (not '1,200 / 0')
    assert.equal(tokensRow[1], '1,200 / —');
    // Missing usage renders '—' in Replayed tokens & cost cells
    assert.equal(tokensRow[2], '—');
    assert.equal(costRow[2], '—');

    drawer.dispose();
  } finally {
    await mock.close();
  }
});

test('executeReplay returns ttftMs: null on empty stream while preserving durationMs, and drawer renders em-dash for TTFT', async () => {
  const metricsSpec = require('../lib/meter-metrics-spec');
  const mock = await startMockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    setTimeout(() => {
      res.write(
        'data: ' +
          JSON.stringify({
            model: 'gpt-4o-mini-2026',
            choices: [{ delta: {}, finish_reason: 'stop' }]
          }) +
          '\n\n'
      );
      res.write('data: [DONE]\n\n');
      res.end();
    }, 15);
  });

  try {
    const cfg = buildMockProviderConfig(mock.url);
    const models = replayMod.listReplayModels(cfg);
    const result = await replayMod.executeReplay({
      config: cfg,
      modelRef: models[0].slug,
      messages: [{ role: 'user', text: 'Return empty stream' }]
    });

    assert.equal(result.ok, true);
    assert.equal(result.text, '');
    assert.equal(result.reasoning, '');
    assert.equal(result.toolCalls.length, 0);
    assert.equal(result.metrics.ttftMs, null);
    assert.ok(typeof result.metrics.durationMs === 'number' && result.metrics.durationMs >= 0);

    const drawerSrc = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
      'utf8'
    );
    const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.__AGMetricsSpec = metricsSpec;
    vm.runInNewContext(drawerSrc, sandbox);
    const drawerMod = sandbox.AGRequestReplayDrawer;

    function makeEl(tag) {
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
        remove() {},
        addEventListener() {},
        removeEventListener() {},
        querySelector(sel) {
          const tagMatch = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
          const classMatch = sel.startsWith('.') ? sel.slice(1) : null;
          const visit = (node) => {
            for (const ch of node.children || []) {
              if (tagMatch && ch.tagName === tagMatch) return ch;
              if (
                classMatch &&
                String(ch.className || '')
                  .split(/\s+/)
                  .includes(classMatch)
              )
                return ch;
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

    const drawer = drawerMod.createRequestReplayDrawer({
      document: fakeDoc,
      window: { addEventListener() {}, removeEventListener() {} },
      mountRoot: fakeDoc.body,
      lang: 'en',
      theme: 'dark',
      listModels: async () => ({
        ok: true,
        models: [{ slug: 'cv-gpt4o', id: 'gpt-4o', upstreamId: 'gpt-4o', label: 'GPT-4o' }]
      }),
      executeReplay: async () => result
    });

    await drawer.open({
      source: 'ledger',
      baseline: { ttftMs: 420, durationMs: 1850 },
      hydrated: {
        systemInstruction: '',
        messages: [{ role: 'user', text: 'Test empty stream' }],
        tools: [],
        metadataOnly: false,
        baseline: {}
      }
    });
    await drawer.runReplay();

    const table = drawer.elements.panel.querySelector('.ag-replay-compare-table');
    const tbody = table.querySelector('tbody');
    const rows = tbody.children.map((tr) => tr.children.map((td) => td.textContent));
    const ttftRow = rows.find((r) => r[0] === 'TTFT');
    const durationRow = rows.find((r) => r[0] === 'Total Duration');
    assert.equal(ttftRow[1], '420ms');
    assert.equal(ttftRow[2], '—');
    assert.notEqual(durationRow[2], '—');

    drawer.dispose();
  } finally {
    await mock.close();
  }
});

test('normalizeReplayBaselineMetrics delegates to resolveCanonicalTokenRecord for Gemini, OpenAI nested details, and object cacheCreation', () => {
  const metricsSpec = require('../lib/meter-metrics-spec');

  // Gemini native fields
  const geminiBaseline = metricsSpec.normalizeReplayBaselineMetrics({
    model: 'gemini-2.5-pro',
    promptTokenCount: 10000,
    cachedContentTokenCount: 8000,
    candidatesTokenCount: 500
  });
  assert.equal(geminiBaseline.inputTokens, 2000);
  assert.equal(geminiBaseline.cacheReadTokens, 8000);
  assert.equal(geminiBaseline.cacheWriteTokens, null);
  assert.equal(geminiBaseline.outputTokens, 500);
  assert.equal(geminiBaseline.totalTokens, 10500);

  // OpenAI nested prompt_tokens_details / input_tokens_details
  const openaiBaseline = metricsSpec.normalizeReplayBaselineMetrics({
    model: 'gpt-4o',
    prompt_tokens: 12000,
    prompt_tokens_details: { cached_tokens: 9000, cache_write_tokens: 1000 },
    completion_tokens: 600
  });
  assert.equal(openaiBaseline.inputTokens, 2000);
  assert.equal(openaiBaseline.cacheReadTokens, 9000);
  assert.equal(openaiBaseline.cacheWriteTokens, 1000);
  assert.equal(openaiBaseline.outputTokens, 600);
  assert.equal(openaiBaseline.totalTokens, 12600);

  // Object-shaped cacheCreation
  const anthropicBaseline = metricsSpec.normalizeReplayBaselineMetrics({
    model: 'claude-sonnet-4-5',
    inputTokens: 5000,
    cacheCreation: { ephemeral_5m_input_tokens: 1200, ephemeral_1h_input_tokens: 800 },
    cacheCreationTokensIncluded: true,
    outputTokens: 400
  });
  assert.equal(anthropicBaseline.inputTokens, 3000);
  assert.equal(anthropicBaseline.cacheWriteTokens, 2000);
  assert.equal(anthropicBaseline.outputTokens, 400);
  assert.equal(anthropicBaseline.totalTokens, 5400);
});

test('stepIndex parsing strictly rejects negatives, whitespace strings, booleans, and floats across spec, backend, and drawer', () => {
  const metricsSpec = require('../lib/meter-metrics-spec');
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.__AGMetricsSpec = metricsSpec;
  vm.runInNewContext(drawerSrc, sandbox);
  const drawerMod = sandbox.AGRequestReplayDrawer;

  const invalidValues = [-1, '-1', '   ', '', null, undefined, true, false, 1.5, '2.5', {}, []];
  for (const val of invalidValues) {
    assert.equal(metricsSpec.parseNonNegInt(val), null, `expected null for ${JSON.stringify(val)}`);
    assert.equal(
      metricsSpec.normalizeReplayBaselineMetrics({ stepIndex: val }).stepIndex,
      null,
      `baseline stepIndex must be null for ${JSON.stringify(val)}`
    );
    assert.equal(
      replayMod.hydrateReplayContext({ request: { stepIndex: val } }).stepIndex,
      null,
      `backend hydrate stepIndex must be null for ${JSON.stringify(val)}`
    );
    assert.equal(
      drawerMod.hydrateReplayPayloadFromData({ request: { stepIndex: val } }).stepIndex,
      null,
      `drawer hydrate stepIndex must be null for ${JSON.stringify(val)}`
    );
  }

  assert.equal(metricsSpec.parseNonNegInt(0), 0);
  assert.equal(metricsSpec.parseNonNegInt('0'), 0);
  assert.equal(metricsSpec.parseNonNegInt(' 4 '), 4);
  assert.equal(metricsSpec.normalizeReplayBaselineMetrics({ stepIndex: 0 }).stepIndex, 0);
  assert.equal(metricsSpec.normalizeReplayBaselineMetrics({ stepIndex: ' 7 ' }).stepIndex, 7);
});

test('estimateReplayCostUsd and normalizeReplayExecutionMetrics stay aligned on under-reported prompt and partial usage', () => {
  const metricsSpec = require('../lib/meter-metrics-spec');

  // Under-reported promptTokens < cacheReadTokens + cacheWriteTokens:
  // both display and pricing must clamp uncached input to 0 (no double-charging promptTokens).
  const underReportedUsage = {
    promptTokenCount: 500,
    cachedContentTokenCount: 800,
    cacheWriteTokens: 200,
    candidatesTokenCount: 100
  };
  const execMetrics = metricsSpec.normalizeReplayExecutionMetrics({ usage: underReportedUsage });
  assert.equal(execMetrics.inputTokens, 0);
  assert.equal(execMetrics.cacheReadTokens, 800);
  assert.equal(execMetrics.cacheWriteTokens, 200);
  assert.equal(execMetrics.outputTokens, 100);
  assert.equal(execMetrics.totalTokens, 1100);

  const customPricingModel = {
    slug: 'cv-test',
    id: 'test-model',
    pricing: {
      input: 10,
      cache: 1,
      write: 2,
      output: 20
    }
  };
  const costUsd = replayMod.estimateReplayCostUsd(
    {},
    customPricingModel,
    'test-model',
    underReportedUsage
  );
  // Expected: (0 * 10 + 800 * 1 + 200 * 2 + 100 * 20) / 1e6 = (0 + 800 + 400 + 2000) / 1e6 = 0.0032
  assert.ok(Math.abs(costUsd - 0.0032) < 1e-9, `expected 0.0032, got ${costUsd}`);

  // Partial usage: promptTokenCount present, candidatesTokenCount missing, totalTokenCount missing
  const partialExec = metricsSpec.normalizeReplayExecutionMetrics({
    usage: { promptTokenCount: 1200 }
  });
  assert.equal(partialExec.inputTokens, 1200);
  assert.equal(partialExec.outputTokens, null);
  assert.equal(partialExec.totalTokens, 1200);
});

test('normalizeReplayBaselineMetrics and mergeReplayBaselineMetrics agree on totalTokens with inflated explicitTotal', () => {
  const metricsSpec = require('../lib/meter-metrics-spec');

  // Legacy double-counted explicit totalTokens (10000 + 8000 + 500 = 18500) on an included-cache record
  const cachedWithInflatedTotal = {
    model: 'claude-sonnet-4-5',
    inputTokens: 10000,
    cacheReadTokens: 8000,
    outputTokens: 500,
    inputIncludesCache: true,
    totalTokens: 18500
  };
  const normalized = metricsSpec.normalizeReplayBaselineMetrics(cachedWithInflatedTotal);
  const merged = metricsSpec.mergeReplayBaselineMetrics(normalized, { callId: 'call-1' });
  assert.equal(normalized.inputTokens, 2000);
  assert.equal(normalized.totalTokens, 10500);
  assert.equal(merged.totalTokens, 10500);
  assert.equal(merged.callId, 'call-1');

  // When only explicit totalTokens is provided (no component counters), preserve it across normalize and merge
  const totalOnly = metricsSpec.normalizeReplayBaselineMetrics({ totalTokens: 4321 });
  const totalOnlyMerged = metricsSpec.mergeReplayBaselineMetrics(totalOnly, { model: 'gpt-4o' });
  assert.equal(totalOnly.totalTokens, 4321);
  assert.equal(totalOnlyMerged.totalTokens, 4321);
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

function createReplayDrawerHarness(options = {}) {
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;

  const fakeDoc = {
    activeElement: null,
    head: null,
    body: null,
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
      selectionStart: 0,
      selectionEnd: 0,
      selectionDirection: 'none',
      children: [],
      style: {},
      focus() {
        fakeDoc.activeElement = el;
      },
      setSelectionRange(start, end, dir = 'none') {
        el.selectionStart = start;
        el.selectionEnd = end;
        el.selectionDirection = dir;
      },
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
        let cur = fakeDoc.activeElement;
        while (cur) {
          if (cur === el) {
            fakeDoc.activeElement = fakeDoc.body;
            break;
          }
          cur = cur.parentNode;
        }
        el.children = [];
        // Simulate browser resetting scrollTop when children are replaced
        el.scrollTop = 0;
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

  fakeDoc.head = makeEl('head');
  fakeDoc.body = makeEl('body');

  let eventHandler = null;
  const drawer = mod.createRequestReplayDrawer({
    document: fakeDoc,
    window: { addEventListener() {}, removeEventListener() {} },
    mountRoot: fakeDoc.body,
    lang: options.lang || 'en',
    theme: options.theme || 'dark',
    listModels: options.listModels,
    executeReplay: options.executeReplay,
    abortReplay: options.abortReplay || (async () => ({ ok: true, aborted: true })),
    onReplayEvent: (cb) => {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    }
  });

  return {
    mod,
    drawer,
    fakeDoc,
    emitReplayEvent: (evt) => eventHandler && eventHandler(evt)
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('renderer replay drawer guards open() async hydration against rapid switches and close()', async () => {
  const listCalls = [];
  const { drawer } = createReplayDrawerHarness({
    listModels: () => {
      const d = deferred();
      listCalls.push(d);
      return d.promise;
    }
  });

  // Case 1: open(A) pending -> open(B) pending -> A resolves first -> must NOT clear loadingContext or write A
  const hydrateA = deferred();
  const hydrateB = deferred();
  const openA = drawer.open({
    source: 'ledger',
    baseline: { model: 'model-a', ttftMs: 111 },
    hydrate: () => hydrateA.promise
  });
  const openB = drawer.open({
    source: 'trace',
    baseline: { model: 'model-b', ttftMs: 222 },
    hydrate: () => hydrateB.promise
  });

  assert.equal(listCalls.length, 2);
  listCalls[0].resolve({
    ok: true,
    models: [{ slug: 'model-a', id: 'model-a', upstreamId: 'model-a', label: 'Model A' }]
  });
  hydrateA.resolve({
    systemInstruction: 'System A',
    messages: [{ role: 'user', text: 'Prompt A' }],
    tools: [],
    metadataOnly: false,
    baseline: { model: 'model-a', ttftMs: 111 }
  });
  await openA;

  // B is still loading; A must not have overwritten B's state or loadingContext
  let st = drawer.getState();
  assert.equal(st.loadingContext, true);
  assert.equal(st.systemInstruction, '');
  assert.equal(st.messages[0].text, '');
  assert.equal(st.baseline.model, 'model-b');
  assert.equal(st.selectedModel, '');

  // Now resolve B
  listCalls[1].resolve({
    ok: true,
    models: [{ slug: 'model-b', id: 'model-b', upstreamId: 'model-b', label: 'Model B' }]
  });
  hydrateB.resolve({
    systemInstruction: 'System B',
    messages: [{ role: 'user', text: 'Prompt B' }],
    tools: [],
    metadataOnly: false,
    baseline: { model: 'model-b', ttftMs: 222 }
  });
  await openB;

  st = drawer.getState();
  assert.equal(st.loadingContext, false);
  assert.equal(st.systemInstruction, 'System B');
  assert.equal(st.messages[0].text, 'Prompt B');
  assert.equal(st.baseline.model, 'model-b');
  assert.equal(st.selectedModel, 'model-b');

  // Case 2: open(C) pending -> open(D) resolves -> C resolves later -> D stays intact
  const hydrateC = deferred();
  const hydrateD = deferred();
  const openC = drawer.open({
    source: 'ledger',
    baseline: { model: 'model-c' },
    hydrate: () => hydrateC.promise
  });
  const openD = drawer.open({
    source: 'trace',
    baseline: { model: 'model-d' },
    hydrate: () => hydrateD.promise
  });

  listCalls[3].resolve({
    ok: true,
    models: [{ slug: 'model-d', id: 'model-d', upstreamId: 'model-d', label: 'Model D' }]
  });
  hydrateD.resolve({
    systemInstruction: 'System D',
    messages: [{ role: 'user', text: 'Prompt D' }],
    tools: [],
    metadataOnly: false,
    baseline: { model: 'model-d', ttftMs: 444 }
  });
  await openD;

  listCalls[2].resolve({
    ok: true,
    models: [{ slug: 'model-c', id: 'model-c', upstreamId: 'model-c', label: 'Model C' }]
  });
  hydrateC.resolve({
    systemInstruction: 'System C',
    messages: [{ role: 'user', text: 'Prompt C' }],
    tools: [],
    metadataOnly: false,
    baseline: { model: 'model-c', ttftMs: 333 }
  });
  await openC;

  st = drawer.getState();
  assert.equal(st.loadingContext, false);
  assert.equal(st.systemInstruction, 'System D');
  assert.equal(st.messages[0].text, 'Prompt D');
  assert.equal(st.baseline.model, 'model-d');
  assert.equal(st.selectedModel, 'model-d');

  // Case 3: open(E) pending -> close() -> E resolves later -> must NOT overwrite closed state
  const hydrateE = deferred();
  const openE = drawer.open({
    source: 'ledger',
    baseline: { model: 'model-e' },
    hydrate: () => hydrateE.promise
  });
  await drawer.close();
  const closedSnapshot = drawer.getState();
  assert.equal(closedSnapshot.open, false);
  assert.equal(closedSnapshot.loadingContext, false);

  listCalls[4].resolve({
    ok: true,
    models: [{ slug: 'model-e', id: 'model-e', upstreamId: 'model-e', label: 'Model E' }]
  });
  hydrateE.resolve({
    systemInstruction: 'System E',
    messages: [{ role: 'user', text: 'Prompt E' }],
    tools: [],
    metadataOnly: false,
    baseline: { model: 'model-e', ttftMs: 555 }
  });
  await openE;

  st = drawer.getState();
  assert.equal(st.open, false);
  assert.equal(st.loadingContext, false);
  assert.equal(st.systemInstruction, closedSnapshot.systemInstruction);
  assert.deepEqual(st.messages, closedSnapshot.messages);
  assert.deepEqual(st.baseline, closedSnapshot.baseline);
  assert.equal(st.selectedModel, closedSnapshot.selectedModel);

  drawer.dispose();
});

test('renderer replay drawer distinguishes listModels errors from empty config and supports Retry without losing edited prompts', async () => {
  let mode = 'fail_res';
  const { drawer } = createReplayDrawerHarness({
    listModels: async () => {
      if (mode === 'fail_res') {
        return { ok: false, models: [], error: 'config_read_failed' };
      }
      if (mode === 'reject') {
        throw new Error('ipc_channel_closed');
      }
      if (mode === 'empty') {
        return { ok: true, models: [] };
      }
      return {
        ok: true,
        models: [
          {
            slug: 'cv-claude',
            id: 'claude-3-7',
            upstreamId: 'claude-3-7',
            label: 'Claude 3.7',
            providerName: 'Anthropic'
          }
        ]
      };
    }
  });

  // 1) { ok: false, error: 'config_read_failed' }
  await drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'Original system',
      messages: [{ role: 'user', text: 'Original message' }],
      tools: [],
      metadataOnly: false,
      baseline: {}
    }
  });

  const body = drawer.elements.body;
  let modelsErrEl = body.querySelector('[data-ag-replay-models-error]');
  assert.ok(modelsErrEl, 'expected model-load error banner');
  assert.match(modelsErrEl.children[0].textContent, /config_read_failed/);
  assert.equal(body.querySelector('[data-ag-replay-no-models]'), null);

  // User edits system prompt and message before clicking Retry
  const sysTa = body.querySelector('[data-ag-replay-system]');
  sysTa.value = 'User edited system';
  sysTa.dispatch('input');
  const msgTa = body.querySelector('[data-ag-replay-msg-index="0"]');
  msgTa.value = 'User edited message';
  msgTa.dispatch('input');

  // 2) Retry when listModels rejects -> still shows error banner with new error, preserves edits
  mode = 'reject';
  const retryBtn1 = body.querySelector('[data-ag-replay-retry-models]');
  assert.ok(retryBtn1);
  retryBtn1.dispatch('click');
  await new Promise((r) => setTimeout(r, 0));

  modelsErrEl = body.querySelector('[data-ag-replay-models-error]');
  assert.ok(modelsErrEl, 'expected model-load error banner after rejected listModels');
  assert.match(modelsErrEl.children[0].textContent, /ipc_channel_closed/);
  assert.equal(body.querySelector('[data-ag-replay-no-models]'), null);
  assert.equal(drawer.getState().systemInstruction, 'User edited system');
  assert.equal(drawer.getState().messages[0].text, 'User edited message');

  // 3) Retry succeeds -> clears error banner, selects model, preserves user-edited prompts
  mode = 'ok';
  const retryBtn2 = body.querySelector('[data-ag-replay-retry-models]');
  assert.ok(retryBtn2);
  retryBtn2.dispatch('click');
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(drawer.getState().modelsLoadError, '');
  assert.equal(drawer.getState().selectedModel, 'cv-claude');
  assert.equal(drawer.getState().systemInstruction, 'User edited system');
  assert.equal(drawer.getState().messages[0].text, 'User edited message');
  assert.equal(body.querySelector('[data-ag-replay-models-error]'), null);
  assert.equal(body.querySelector('[data-ag-replay-no-models]'), null);

  // 4) { ok: true, models: [] } renders data-ag-replay-no-models (and not models-error)
  mode = 'empty';
  await drawer.reloadModels();
  assert.equal(drawer.getState().modelsLoadError, '');
  assert.equal(body.querySelector('[data-ag-replay-models-error]'), null);
  assert.ok(body.querySelector('[data-ag-replay-no-models]'));

  drawer.dispose();
});

test('renderer replay drawer mounts persistent top alert banner with dismiss and preserves body.scrollTop across renders', async () => {
  const execCalls = [];
  const { drawer, emitReplayEvent } = createReplayDrawerHarness({
    listModels: async () => ({
      ok: true,
      models: [{ slug: 'cv-gpt4o', id: 'gpt-4o', upstreamId: 'gpt-4o', label: 'GPT-4o' }]
    }),
    executeReplay: (payload) => {
      const d = deferred();
      execCalls.push({ payload, ...d });
      return d.promise;
    }
  });

  await drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'Sys',
      messages: [{ role: 'user', text: '   ' }],
      tools: [],
      metadataOnly: false,
      baseline: {}
    }
  });

  const { panel, alertBanner, body } = drawer.elements;
  assert.equal(alertBanner.getAttribute('role'), 'alert');
  assert.equal(alertBanner.getAttribute('data-ag-replay-error'), 'true');
  assert.equal(alertBanner.hidden, true);
  // Verify alertBanner is mounted directly in panel between header (index 0) and body (index 2)
  assert.equal(panel.children[1], alertBanner);
  assert.equal(panel.children[2], body);

  // Simulate user scrolled down in a long session
  body.scrollTop = 240;

  // 1) Validation error from runReplay() renders in persistent top alert container and preserves scrollTop
  await drawer.runReplay();
  assert.equal(alertBanner.hidden, false);
  assert.match(alertBanner.children[0].textContent, /non-empty message/i);
  assert.equal(body.querySelector('[data-ag-replay-error]'), null);
  assert.equal(body.scrollTop, 240);

  // Dismiss button clears errorText and hides alert banner
  const dismissBtn = alertBanner.querySelector('[data-ag-replay-error-dismiss]');
  assert.ok(dismissBtn);
  dismissBtn.dispatch('click');
  assert.equal(drawer.getState().errorText, '');
  assert.equal(alertBanner.hidden, true);

  // 2) Streaming error event renders in persistent top alert container and preserves scrollTop
  const msgTa = body.querySelector('[data-ag-replay-msg-index="0"]');
  msgTa.value = 'Valid prompt';
  msgTa.dispatch('input');
  body.scrollTop = 315;

  const runPromise = drawer.runReplay();
  const activeId = drawer.getState().activeReplayId;
  assert.equal(body.scrollTop, 315);

  emitReplayEvent({ replayId: activeId, type: 'error', error: 'Upstream 502 Bad Gateway' });
  assert.equal(alertBanner.hidden, false);
  assert.equal(alertBanner.children[0].textContent, 'Upstream 502 Bad Gateway');
  assert.equal(body.querySelector('[data-ag-replay-error]'), null);
  assert.equal(body.scrollTop, 315);

  execCalls[0].resolve({ ok: false, error: 'Upstream 502 Bad Gateway' });
  await runPromise;

  drawer.dispose();
});

test('renderer replay drawer close() hides synchronously before slow abort, dispose() resets loading flags, and reloadModels() guards state.running', async () => {
  let listCount = 0;
  const listDeferreds = [];
  const abortDeferreds = [];
  const execDeferreds = [];
  const { drawer } = createReplayDrawerHarness({
    listModels: () => {
      listCount += 1;
      const d = deferred();
      listDeferreds.push(d);
      return d.promise;
    },
    executeReplay: () => {
      const d = deferred();
      execDeferreds.push(d);
      return d.promise;
    },
    abortReplay: () => {
      const d = deferred();
      abortDeferreds.push(d);
      return d.promise;
    }
  });

  // Open drawer with initial model
  const openP = drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'Sys',
      messages: [{ role: 'user', text: 'Hello' }],
      tools: [],
      metadataOnly: false,
      baseline: {}
    }
  });
  listDeferreds[0].resolve({
    ok: true,
    models: [
      { slug: 'model-initial', id: 'model-initial', upstreamId: 'model-initial', label: 'Initial' }
    ]
  });
  await openP;
  assert.equal(drawer.getState().selectedModel, 'model-initial');
  assert.equal(listCount, 1);

  // Start replay -> reloadModels() must be a no-op while state.running is true
  const runP = drawer.runReplay();
  assert.equal(drawer.getState().running, true);
  await drawer.reloadModels();
  assert.equal(listCount, 1, 'reloadModels must not invoke listModels while replay is running');
  assert.equal(drawer.getState().selectedModel, 'model-initial');

  // Double-click close() during slow abort: drawer hides synchronously on first call
  const closeP1 = drawer.close();
  assert.equal(drawer.getState().open, false);
  assert.equal(drawer.getState().loadingContext, false);
  assert.equal(drawer.getState().loadingModels, false);
  assert.equal(drawer.elements.backdrop.hidden, true);
  assert.equal(abortDeferreds.length, 1);

  // Second close() while first abort is still pending is a safe no-op
  await drawer.close();
  assert.equal(abortDeferreds.length, 1);
  assert.equal(drawer.getState().open, false);
  assert.equal(drawer.elements.backdrop.hidden, true);

  // reloadModels() during slow abort is also rejected because state.open is already false
  await drawer.reloadModels();
  assert.equal(listCount, 1);

  abortDeferreds[0].resolve({ ok: true, aborted: true });
  await closeP1;
  execDeferreds[0].resolve({ ok: false, cancelled: true });
  await runP;

  // Test in-flight reloadModels() discarded if replay starts before reload resolves
  const openP2 = drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'Sys',
      messages: [{ role: 'user', text: 'Second run' }],
      tools: [],
      metadataOnly: false,
      baseline: {}
    }
  });
  listDeferreds[1].resolve({
    ok: true,
    models: [
      { slug: 'model-stable', id: 'model-stable', upstreamId: 'model-stable', label: 'Stable' }
    ]
  });
  await openP2;

  const reloadInFlight = drawer.reloadModels();
  assert.equal(drawer.getState().loadingModels, true);
  const runP2 = drawer.runReplay();
  assert.equal(drawer.getState().running, true);

  listDeferreds[2].resolve({
    ok: true,
    models: [
      { slug: 'model-clobber', id: 'model-clobber', upstreamId: 'model-clobber', label: 'Clobber' }
    ]
  });
  await reloadInFlight;
  assert.equal(drawer.getState().selectedModel, 'model-stable');
  assert.equal(drawer.getState().models[0].slug, 'model-stable');
  assert.equal(drawer.getState().loadingModels, false);

  execDeferreds[1].resolve({ ok: true, text: 'Done' });
  await runP2;

  // Test dispose() synchronously resets loadingContext and loadingModels
  const pendingHydrate = deferred();
  const openP3 = drawer.open({
    source: 'ledger',
    hydrate: () => pendingHydrate.promise
  });
  assert.equal(drawer.getState().loadingContext, true);
  drawer.dispose();
  assert.equal(drawer.getState().disposed, true);
  assert.equal(drawer.getState().open, false);
  assert.equal(drawer.getState().loadingContext, false);
  assert.equal(drawer.getState().loadingModels, false);

  listDeferreds[3].resolve({ ok: true, models: [] });
  pendingHydrate.resolve(null);
  await openP3;
});

test('renderer replay drawer preserves textarea focus and cursor selection across async reloadModels() re-renders', async () => {
  const listDeferreds = [];
  const { drawer, fakeDoc } = createReplayDrawerHarness({
    listModels: () => {
      const d = deferred();
      listDeferreds.push(d);
      return d.promise;
    }
  });

  const openP = drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'System prompt',
      messages: [{ role: 'user', text: 'Drafting prompt text' }],
      tools: [],
      metadataOnly: false,
      baseline: {}
    }
  });
  listDeferreds[0].resolve({ ok: false, models: [], error: 'temporary_error' });
  await openP;

  const { body } = drawer.elements;
  body.scrollTop = 180;

  // Trigger async reloadModels(), then focus message textarea and set cursor selection while reload is in flight
  const reloadP = drawer.reloadModels();
  const msgTa = body.querySelector('[data-ag-replay-msg-index="0"]');
  assert.ok(msgTa);
  msgTa.focus();
  msgTa.setSelectionRange(4, 11, 'forward');
  assert.equal(fakeDoc.activeElement, msgTa);

  // Resolve reloadModels() -> triggers full render() with body.replaceChildren(frag)
  listDeferreds[1].resolve({
    ok: true,
    models: [{ slug: 'cv-gpt4o', id: 'gpt-4o', upstreamId: 'gpt-4o', label: 'GPT-4o' }]
  });
  await reloadP;

  const nextMsgTa = body.querySelector('[data-ag-replay-msg-index="0"]');
  assert.ok(nextMsgTa);
  assert.equal(
    fakeDoc.activeElement,
    nextMsgTa,
    'focus must be restored to the re-rendered textarea'
  );
  assert.equal(nextMsgTa.selectionStart, 4);
  assert.equal(nextMsgTa.selectionEnd, 11);
  assert.equal(nextMsgTa.selectionDirection, 'forward');
  assert.equal(body.scrollTop, 180);

  drawer.dispose();
});

test('renderer replay drawer batches streaming DOM updates on rAF with in-place TTFT, append-only tool calls, DocumentFragment diff, and lifecycle cancellation', async () => {
  const drawerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'request-replay-drawer.js'),
    'utf8'
  );
  let jsonStringifyCalls = 0;
  const instrumentedJSON = {
    parse: JSON.parse.bind(JSON),
    stringify(...args) {
      jsonStringifyCalls += 1;
      return JSON.stringify(...args);
    }
  };
  const sandbox = { window: {}, globalThis: {}, module: { exports: {} }, JSON: instrumentedJSON };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(drawerSrc, sandbox);
  const mod = sandbox.AGRequestReplayDrawer;

  let createdElementCount = 0;
  let tableReplaceWithCount = 0;
  const toolContainerReplaceChildrenCounts = new Map();

  function makeEl(tag) {
    createdElementCount += 1;
    const listeners = new Map();
    const attrs = new Map();
    let _textContent = '';
    let textContentWriteCount = 0;
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      scrollTop: 0,
      children: [],
      style: {},
      get textContent() {
        return _textContent;
      },
      set textContent(v) {
        textContentWriteCount += 1;
        _textContent = String(v ?? '');
      },
      get _textContentWriteCount() {
        return textContentWriteCount;
      },
      set _textContentWriteCount(v) {
        textContentWriteCount = v;
      },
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
        if (toolContainerReplaceChildrenCounts.has(el)) {
          toolContainerReplaceChildrenCounts.set(
            el,
            toolContainerReplaceChildrenCounts.get(el) + 1
          );
        }
        el.children = [];
        for (const n of nodes) el.appendChild(n);
      },
      replaceWith(next) {
        if (el.tagName === 'TABLE') {
          tableReplaceWithCount += 1;
        }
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

  const rafQueue = [];
  const cancelledRafIds = [];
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
      cancelledRafIds.push(id);
      const idx = rafQueue.findIndex((item) => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    }
  };
  const flushNextFrame = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const item of batch) item.fn();
  };

  let eventHandler = null;
  const execCalls = [];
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
        { slug: 'm-a', id: 'm-a', upstreamId: 'm-a', label: 'Model A' },
        { slug: 'm-b', id: 'm-b', upstreamId: 'm-b', label: 'Model B' },
        { slug: 'm-c', id: 'm-c', upstreamId: 'm-c', label: 'Model C' },
        { slug: 'm-d', id: 'm-d', upstreamId: 'm-d', label: 'Model D' }
      ]
    }),
    executeReplay: (payload) =>
      new Promise((resolve) => {
        execCalls.push({ payload, resolve });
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
      systemInstruction: 'Compare outputs.',
      messages: [{ role: 'user', text: 'Benchmark streaming.' }],
      tools: [],
      metadataOnly: false,
      baselineResponseText: 'Line 0\nBaseline line 1\nBaseline line 2',
      baseline: { modelLabel: 'Model A', ttftMs: 420, durationMs: 1200 }
    }
  });

  drawer.addVariantPane();
  drawer.addVariantPane();
  drawer.addVariantPane();
  assert.equal(drawer.getState().panes.length, 4);

  const runAllP = drawer.runAllPanes();
  const panes = drawer.getState().panes;
  assert.equal(panes.length, 4);

  const compareTableBefore = drawer.elements.panel.querySelector('table');
  assert.ok(compareTableBefore);
  const tbodyRows = compareTableBefore.children[1].children;
  const ttftRowCells = tbodyRows[1].children.slice(2);
  assert.equal(ttftRowCells.length, 4);

  const outputPres = panes.map((p) =>
    drawer.elements.panel.querySelector(`[data-ag-replay-output="${p.id}"]`)
  );
  for (const pre of outputPres) {
    assert.ok(pre);
    pre._textContentWriteCount = 0;
    const outBox = pre.parentNode;
    const toolWrap = outBox.children[outBox.children.length - 1];
    toolContainerReplaceChildrenCounts.set(toolWrap, 0);
  }
  for (const td of ttftRowCells) {
    td._textContentWriteCount = 0;
  }

  // Reset counters right before streaming starts
  createdElementCount = 0;
  tableReplaceWithCount = 0;
  jsonStringifyCalls = 0;

  // Phase 1: Verify single-frame coalescing and immediate getState() visibility
  for (let i = 0; i < 10; i += 1) {
    eventHandler({
      replayId: panes[0].activeReplayId,
      type: 'delta',
      text: `a${i} `,
      thought: `r${i} `,
      ttftMs: 111
    });
  }
  assert.equal(
    drawer.getState().panes[0].streamText,
    'a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 ',
    'getState() must reflect deltas immediately before rAF flushes'
  );
  assert.equal(rafQueue.length, 1, 'multiple deltas in one frame must schedule only one rAF');
  assert.equal(
    outputPres[0]._textContentWriteCount,
    0,
    'DOM must not be written before rAF flushes'
  );

  flushNextFrame();
  assert.equal(
    outputPres[0]._textContentWriteCount,
    1,
    '10 deltas in one frame must trigger at most 1 <pre>.textContent write'
  );
  assert.equal(ttftRowCells[0].textContent, '111ms');
  assert.equal(ttftRowCells[0]._textContentWriteCount, 1);

  // Phase 2: Deterministic 4-pane x 600-delta + 8 tool calls/pane benchmark (10 deltas/frame)
  const remainingDeltas = [590, 600, 600, 600];
  const toolIntervals = 75;
  const maxStep = 600;
  for (let step = 0; step < maxStep; step += 1) {
    for (let pIdx = 0; pIdx < 4; pIdx += 1) {
      if (step < remainingDeltas[pIdx]) {
        eventHandler({
          replayId: panes[pIdx].activeReplayId,
          type: 'delta',
          text: `t${pIdx}_${step} `,
          thought: step % 10 === 0 ? `th${pIdx}_${step} ` : '',
          ttftMs: 111 + pIdx * 10
        });
      }
      if ((step + 1) % toolIntervals === 0) {
        const tcIdx = (step + 1) / toolIntervals;
        eventHandler({
          replayId: panes[pIdx].activeReplayId,
          type: 'tool_call',
          toolCall: {
            name: `tool_${pIdx}_${tcIdx}`,
            args: { pane: pIdx, index: tcIdx, query: `q_${tcIdx}` }
          }
        });
      }
    }
    if ((step + 1) % 10 === 0) {
      flushNextFrame();
    }
  }
  flushNextFrame();

  assert.ok(
    createdElementCount < 300,
    `expected < 300 created DOM nodes during 4-pane streaming, got ${createdElementCount}`
  );
  assert.equal(
    tableReplaceWithCount,
    0,
    'compare table must not be replaced during streaming deltas'
  );
  assert.equal(
    drawer.elements.panel.querySelector('table'),
    compareTableBefore,
    'compare table DOM node identity must be preserved during streaming'
  );
  for (const [wrapEl, count] of toolContainerReplaceChildrenCounts.entries()) {
    assert.equal(count, 0, 'tool call container must not call replaceChildren() incrementally');
    // 1 header + 8 tool call cards
    assert.equal(wrapEl.children.length, 9);
    assert.match(wrapEl.children[0].textContent, /8/);
  }
  assert.equal(
    jsonStringifyCalls,
    32,
    `expected exactly 32 JSON.stringify calls for 32 tool calls, got ${jsonStringifyCalls}`
  );
  // Each pane's TTFT cell was updated only once when TTFT changed from null -> value
  for (let pIdx = 0; pIdx < 4; pIdx += 1) {
    assert.equal(ttftRowCells[pIdx].textContent, `${111 + pIdx * 10}ms`);
    assert.equal(ttftRowCells[pIdx]._textContentWriteCount, 1);
  }

  // Phase 3: DocumentFragment batching in renderDiffBoxContent
  drawer.setDiffConfig({
    enabled: true,
    leftKey: 'original',
    rightKey: `pane:${panes[0].id}`
  });
  const diffBox = drawer.elements.panel.querySelector('[data-ag-replay-diff-output="true"]');
  assert.ok(diffBox);
  let diffAppendCalls = 0;
  let diffFragmentAppends = 0;
  const origDiffAppend = diffBox.appendChild.bind(diffBox);
  diffBox.appendChild = (child) => {
    diffAppendCalls += 1;
    if (child && child._isFragment) diffFragmentAppends += 1;
    return origDiffAppend(child);
  };
  eventHandler({
    replayId: panes[0].activeReplayId,
    type: 'delta',
    text: '\nAdded line A\nAdded line B\nAdded line C'
  });
  flushNextFrame();
  flushNextFrame();
  assert.equal(diffAppendCalls, 1, 'diff rows must be attached in a single appendChild call');
  assert.equal(diffFragmentAppends, 1, 'diff rows must be batched inside a DocumentFragment');

  // Phase 4: done transitions reuse cached JSON.stringify strings (still 32 total)
  for (let pIdx = 0; pIdx < 4; pIdx += 1) {
    eventHandler({
      replayId: panes[pIdx].activeReplayId,
      type: 'done',
      metrics: { ttftMs: 111 + pIdx * 10, durationMs: 900 + pIdx * 50 }
    });
    execCalls[pIdx].resolve({ ok: true });
  }
  await runAllP;
  assert.equal(
    jsonStringifyCalls,
    32,
    'full render on done must reuse cached JSON.stringify output'
  );

  // Phase 5: close() and dispose() cancel pending output rAF so stale callbacks never write to detached DOM
  const runCloseP = drawer.runPane(panes[0].id);
  const closeReplayId = drawer.getState().panes[0].activeReplayId;
  const preBeforeClose = drawer.elements.panel.querySelector(
    `[data-ag-replay-output="${panes[0].id}"]`
  );
  preBeforeClose._textContentWriteCount = 0;
  eventHandler({ replayId: closeReplayId, type: 'delta', text: 'pending-before-close' });
  assert.equal(rafQueue.length, 1);
  const pendingCloseCallback = rafQueue[0].fn;
  const pendingCloseRafId = rafQueue[0].id;

  await drawer.close();
  assert.ok(
    cancelledRafIds.includes(pendingCloseRafId),
    'close() must cancel pending output animation frame'
  );
  assert.equal(rafQueue.length, 0);
  pendingCloseCallback();
  assert.equal(
    preBeforeClose._textContentWriteCount,
    0,
    'stale rAF callback must not write to detached DOM after close()'
  );
  execCalls[4].resolve({ ok: false, cancelled: true });
  await runCloseP;

  // Verify dispose() also cancels pending output rAF
  await drawer.open({
    source: 'ledger',
    hydrated: {
      systemInstruction: 'Dispose test',
      messages: [{ role: 'user', text: 'Hi' }],
      tools: [],
      metadataOnly: false,
      baseline: {}
    }
  });
  const runDisposeP = drawer.runReplay();
  const disposeReplayId = drawer.getState().activeReplayId;
  const preBeforeDispose = drawer.elements.panel.querySelector('[data-ag-replay-output="true"]');
  preBeforeDispose._textContentWriteCount = 0;
  eventHandler({ replayId: disposeReplayId, type: 'delta', text: 'pending-before-dispose' });
  assert.equal(rafQueue.length, 1);
  const pendingDisposeCallback = rafQueue[0].fn;
  const pendingDisposeRafId = rafQueue[0].id;

  drawer.dispose();
  assert.ok(
    cancelledRafIds.includes(pendingDisposeRafId),
    'dispose() must cancel pending output animation frame'
  );
  assert.equal(rafQueue.length, 0);
  pendingDisposeCallback();
  assert.equal(
    preBeforeDispose._textContentWriteCount,
    0,
    'stale rAF callback must not write to detached DOM after dispose()'
  );
  execCalls[5].resolve({ ok: false, cancelled: true });
  await runDisposeP;
});
