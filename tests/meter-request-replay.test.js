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
