'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');

const otlp = require('../lib/meter-otlp-exporter');
const collector = require('../lib/meter-collector');
const ledgerExport = require('../lib/meter-ledger-export');
const storage = require('../lib/meter-storage');
const { calculateRequestApiCost } = require('../lib/meter-core');
const runtimeManifest = require('../lib/runtime-manifest');

function createTempDir(prefix = 'acv-otlp-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {}
}

function startMockOtlpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        let decodedStr = '';
        try {
          if (String(req.headers['content-encoding'] || '').toLowerCase() === 'gzip') {
            decodedStr = zlib.gunzipSync(rawBuf).toString('utf8');
          } else {
            decodedStr = rawBuf.toString('utf8');
          }
        } catch {
          decodedStr = rawBuf.toString('utf8');
        }
        let body = null;
        try {
          body = decodedStr ? JSON.parse(decodedStr) : null;
        } catch {
          body = null;
        }
        handler(req, res, { rawBuf, body, decodedStr });
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r()))
      });
    });
  });
}

function getAttrMap(attrs = []) {
  const map = {};
  for (const a of attrs) {
    if (!a || !a.key || !a.value) continue;
    if ('stringValue' in a.value) map[a.key] = a.value.stringValue;
    else if ('intValue' in a.value) map[a.key] = a.value.intValue;
    else if ('doubleValue' in a.value) map[a.key] = a.value.doubleValue;
    else if ('boolValue' in a.value) map[a.key] = a.value.boolValue;
  }
  return map;
}

test('runtime-manifest registers meter-otlp-exporter.js in CORE_SHARED_RUNTIME_FILES', () => {
  assert.ok(runtimeManifest.CORE_SHARED_RUNTIME_FILES.includes('meter-otlp-exporter.js'));
  assert.ok(runtimeManifest.INSTALL_ADDITIONS.includes('meter-otlp-exporter.js'));
  assert.ok(runtimeManifest.VSCODE_RUNTIME_FILES.includes('meter-otlp-exporter.js'));
});

test('OTLP traces and metrics payloads match buildExportLedgerRow normalization and mask PII', () => {
  const sampleRec = {
    callId: 'call_parity_001',
    sessionId: 'sess_abc123',
    sessionTitle: 'SECRET PROMPT: fix database password=my_super_secret',
    prompt: 'DO NOT EXPORT THIS PROMPT TEXT',
    responseText: 'DO NOT EXPORT THIS RESPONSE BODY',
    source: 'desktop',
    accountEmail: 'alice.engineer@example.com',
    model: 'gemini-2.5-pro',
    status: 'final',
    outcomeStatus: 'success',
    timestampMs: 1735100000000,
    inputTokens: 1200,
    cacheReadTokens: 8000,
    cacheCreationInputTokens: 500,
    outputTokens: 350,
    durationMs: 2400,
    ttftMs: 420
  };

  const ledgerRow = ledgerExport.buildExportLedgerRow(sampleRec, 'call_parity_001', {
    rawAccountScope: false,
    calculateCost: calculateRequestApiCost
  });
  const normalized = otlp.normalizeCallForOtlp(sampleRec, 'call_parity_001');
  assert.ok(normalized);

  assert.equal(normalized.inputTokens, ledgerRow.inputTokens);
  assert.equal(normalized.outputTokens, ledgerRow.outputTokens);
  assert.equal(normalized.cacheReadTokens, ledgerRow.cacheReadTokens);
  assert.equal(normalized.cacheWriteTokens, ledgerRow.cacheWriteTokens);
  assert.equal(normalized.durationMs, ledgerRow.durationMs);
  assert.equal(normalized.ttftMs, ledgerRow.ttftMs);
  assert.equal(normalized.costUsd, ledgerRow.costUsd);

  const tracesPayload = otlp.buildOtlpTracesPayload([normalized]);
  const span = tracesPayload.resourceSpans[0].scopeSpans[0].spans[0];
  assert.match(span.traceId, /^[0-9a-f]{32}$/);
  assert.match(span.spanId, /^[0-9a-f]{16}$/);
  assert.equal(span.kind, 3);
  assert.equal(span.status.code, 1);
  assert.equal(span.endTimeUnixNano, String(BigInt(1735100000000) * 1000000n));
  assert.equal(span.startTimeUnixNano, String(BigInt(1735100000000 - 2400) * 1000000n));

  const attrs = getAttrMap(span.attributes);
  assert.equal(attrs['gen_ai.system'], 'google');
  assert.equal(attrs['gen_ai.operation.name'], 'chat');
  assert.equal(attrs['gen_ai.request.model'], 'gemini-2.5-pro');
  assert.equal(attrs['gen_ai.usage.input_tokens'], String(ledgerRow.inputTokens));
  assert.equal(attrs['gen_ai.usage.output_tokens'], String(ledgerRow.outputTokens));
  assert.equal(attrs['gen_ai.usage.cache_read.input_tokens'], String(ledgerRow.cacheReadTokens));
  assert.equal(
    attrs['gen_ai.usage.cache_creation.input_tokens'],
    String(ledgerRow.cacheWriteTokens)
  );
  assert.equal(attrs['antigravity.duration_ms'], '2400');
  assert.equal(attrs['antigravity.ttft_ms'], '420');
  assert.equal(attrs['gen_ai.usage.cost'], ledgerRow.costUsd);
  assert.ok(attrs['enduser.id'], 'masked enduser.id should be present');
  assert.ok(!attrs['enduser.id'].includes('@'), 'enduser.id must not contain raw email');

  const serializedTraces = JSON.stringify(tracesPayload);
  assert.ok(!serializedTraces.includes('alice.engineer@example.com'));
  assert.ok(!serializedTraces.includes('DO NOT EXPORT THIS PROMPT TEXT'));
  assert.ok(!serializedTraces.includes('DO NOT EXPORT THIS RESPONSE BODY'));
  assert.ok(!serializedTraces.includes('my_super_secret'));

  const metricsPayload = otlp.buildOtlpMetricsPayload([normalized]);
  const metrics = metricsPayload.resourceMetrics[0].scopeMetrics[0].metrics;
  const metricNames = new Set(metrics.map((m) => m.name));
  assert.ok(metricNames.has('gen_ai.client.token.usage'));
  assert.ok(metricNames.has('antigravity.client.requests'));
  assert.ok(metricNames.has('antigravity.client.cost.usd'));
  assert.ok(metricNames.has('gen_ai.client.operation.duration'));
  assert.ok(metricNames.has('antigravity.client.ttft.duration'));
  assert.ok(metricNames.has('antigravity.client.cache.hit_ratio'));

  const serializedMetrics = JSON.stringify(metricsPayload);
  assert.ok(!serializedMetrics.includes('alice.engineer@example.com'));
  assert.ok(!serializedMetrics.includes('DO NOT EXPORT THIS PROMPT TEXT'));
});

test('OTEL environment variables override config and resolve traces/metrics endpoints cleanly', () => {
  const langfuseCfg = otlp.resolveEffectiveOtlpConfig(null, {
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://cloud.langfuse.com/api/public/otel/',
    OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic%20cGs6c2s=,x-custom-tag=team-alpha'
  });
  assert.equal(langfuseCfg.enabled, true);
  assert.equal(langfuseCfg.configuredViaEnv, true);
  assert.equal(langfuseCfg.tracesEndpoint, 'https://cloud.langfuse.com/api/public/otel/v1/traces');
  assert.equal(
    langfuseCfg.metricsEndpoint,
    'https://cloud.langfuse.com/api/public/otel/v1/metrics'
  );
  assert.equal(langfuseCfg.headers.Authorization, 'Basic cGs6c2s=');
  assert.equal(langfuseCfg.headers['x-custom-tag'], 'team-alpha');

  const explicitSignals = otlp.resolveEffectiveOtlpConfig(null, {
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://cloud.langfuse.com/api/public/otel/v1/traces'
  });
  assert.equal(explicitSignals.enabled, true);
  assert.equal(
    explicitSignals.tracesEndpoint,
    'https://cloud.langfuse.com/api/public/otel/v1/traces'
  );
  assert.equal(explicitSignals.metricsEndpoint, '');
  assert.equal(explicitSignals.exportTraces, true);
  assert.equal(explicitSignals.exportMetrics, false);

  const disabledCfg = otlp.resolveEffectiveOtlpConfig(
    { enabled: true, endpoint: 'http://127.0.0.1:4318' },
    { OTEL_SDK_DISABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' }
  );
  assert.equal(disabledCfg.enabled, false);
});

test('Header masking and mergeOtlpConfigWithExisting preserve secrets without leaking raw tokens', () => {
  const initial = otlp.mergeOtlpConfigWithExisting(
    {
      enabled: true,
      endpoint: 'https://otel.example.com/ingest?api_key=supersecretqueryval',
      headers: {
        Authorization: 'Bearer sk-live-998877665544',
        'x-api-key': 'dd-secret-key-12345'
      }
    },
    null
  );
  assert.equal(initial.ok, true);

  const pub = otlp.toPublicOtlpConfig(initial.config);
  assert.ok(!pub.headers.Authorization.includes('998877665544'));
  assert.ok(pub.headers.Authorization.includes(otlp.OTLP_MASK_MARKER));
  assert.ok(!pub.headers['x-api-key'].includes('dd-secret-key-12345'));
  assert.ok(!pub.endpoint.includes('supersecretqueryval'));

  const updated = otlp.mergeOtlpConfigWithExisting(
    {
      enabled: true,
      endpoint: pub.endpoint,
      headers: {
        Authorization: pub.headers.Authorization,
        'x-api-key': pub.headers['x-api-key']
      },
      batchSize: 25
    },
    initial.config
  );
  assert.equal(updated.ok, true);
  assert.equal(
    updated.config.endpoint,
    'https://otel.example.com/ingest?api_key=supersecretqueryval'
  );
  assert.equal(updated.config.headers.Authorization, 'Bearer sk-live-998877665544');
  assert.equal(updated.config.headers['x-api-key'], 'dd-secret-key-12345');
  assert.equal(updated.config.batchSize, 25);
});

test('SSRF guardrails allow loopback collectors and block metadata IPs, remote HTTP, credentials, and DNS rebinding', async () => {
  assert.equal(otlp.validateOtlpEndpointUrl('http://127.0.0.1:4318/v1/traces').ok, true);
  assert.equal(otlp.validateOtlpEndpointUrl('http://localhost:4318/v1/traces').ok, true);
  assert.equal(otlp.validateOtlpEndpointUrl('http://[::1]:4318/v1/traces').ok, true);
  assert.equal(otlp.validateOtlpEndpointUrl('https://otel.example.com/v1/traces').ok, true);

  assert.equal(
    otlp.validateOtlpEndpointUrl('http://otel.example.com/v1/traces').code,
    'https_required'
  );
  assert.equal(
    otlp.validateOtlpEndpointUrl('https://user:pass@otel.example.com/v1/traces').code,
    'credentials_forbidden'
  );
  assert.equal(
    otlp.validateOtlpEndpointUrl('https://metadata.google.internal/v1/traces').code,
    'ssrf_blocked_host'
  );
  assert.equal(
    otlp.validateOtlpEndpointUrl('https://instance-data.ec2.internal/v1/traces').code,
    'ssrf_blocked_host'
  );
  assert.equal(
    otlp.validateOtlpEndpointUrl('https://169.254.169.254/latest/meta-data').code,
    'ssrf_blocked_ip'
  );
  assert.equal(
    otlp.validateOtlpEndpointUrl('https://100.100.100.200/latest/meta-data').code,
    'ssrf_blocked_ip'
  );
  assert.equal(
    otlp.validateOtlpEndpointUrl('https://[fd00:ec2::254]/v1/traces').code,
    'ssrf_blocked_ip'
  );
  assert.equal(
    otlp.validateOtlpEndpointUrl('https://2130706433/v1/traces').code,
    'ip_obfuscation_forbidden'
  );

  const dnsRebindRes = await otlp.postOtlpJsonWithRetry(
    'https://rebind.example.com/v1/traces',
    {},
    { resourceSpans: [] },
    {
      useProxy: false,
      maxRetries: 0,
      dnsLookup: (_host, _opts, cb) => cb(null, '169.254.169.254', 4)
    }
  );
  assert.equal(dnsRebindRes.ok, false);
  assert.equal(dnsRebindRes.code, 'ssrf_blocked_ip');
  assert.equal(dnsRebindRes.retryable, false);
});

test('OTLP exporter posts traces & metrics over loopback HTTP and persists durable checkpoint across restarts', async () => {
  const tmpDir = createTempDir();
  const received = [];
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    received.push({
      path: req.url,
      contentType: req.headers['content-type'],
      contentEncoding: req.headers['content-encoding'] || '',
      auth: req.headers.authorization || '',
      body
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const rec1 = {
      callId: 'call_ckpt_001',
      cascadeId: 'sess_ckpt_1',
      model: 'gemini-2.5-pro',
      status: 'final',
      outcomeStatus: 'success',
      timestampMs: 1735200001000,
      inputTokens: 500,
      cacheReadTokens: 1000,
      outputTokens: 200,
      durationMs: 1200,
      ttftMs: 250,
      accountEmail: 'dev@example.com'
    };
    const rec2 = {
      callId: 'call_ckpt_002',
      cascadeId: 'sess_ckpt_1',
      model: 'gemini-2.5-pro',
      status: 'streaming',
      outcomeStatus: 'streaming',
      timestampMs: 1735200002000,
      inputTokens: 100,
      outputTokens: 10
    };

    const writeRes = await collector.recordModelCallsAsync([rec1, rec2], {
      agDir: tmpDir,
      disableOtlpExport: true
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.changed, true);

    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl,
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20tok_secret_123456',
      OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip'
    };

    const exporter1 = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const flush1 = await exporter1.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      baseRetryDelayMs: 5
    });
    assert.equal(flush1.ok, true);
    assert.equal(
      flush1.exportedCalls,
      1,
      'should export only finalized call and hold back streaming call'
    );
    assert.equal(received.length, 2, 'should send both /v1/traces and /v1/metrics');
    assert.equal(received[0].path, '/v1/traces');
    assert.equal(received[0].contentEncoding, 'gzip');
    assert.equal(received[0].auth, 'Bearer tok_secret_123456');
    assert.equal(received[0].body.resourceSpans[0].scopeSpans[0].spans.length, 1);
    assert.equal(received[1].path, '/v1/metrics');

    // Simulate host restart with a brand new OtlpBatchExporter instance
    const exporter2 = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const flushAfterRestart = await exporter2.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      baseRetryDelayMs: 5
    });
    assert.equal(flushAfterRestart.ok, true);
    assert.equal(
      flushAfterRestart.exportedCalls,
      0,
      'must not re-send previously acknowledged calls'
    );
    assert.equal(received.length, 2);

    // Finalize the previously streaming call and add a third finalized call
    const finalizeRes = await collector.recordModelCallsAsync(
      [
        { ...rec2, status: 'final', outcomeStatus: 'success', outputTokens: 180, durationMs: 900 },
        {
          callId: 'call_ckpt_003',
          cascadeId: 'sess_ckpt_2',
          model: 'claude-3-7-sonnet-20250219',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735200003000,
          inputTokens: 900,
          outputTokens: 300,
          durationMs: 1500
        }
      ],
      {
        agDir: tmpDir,
        disableOtlpExport: true
      }
    );
    assert.equal(finalizeRes.ok, true);

    const flush3 = await exporter2.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      baseRetryDelayMs: 5
    });
    assert.equal(flush3.ok, true);
    assert.equal(
      flush3.exportedCalls,
      2,
      'should export newly finalized calls without duplicating call 1'
    );
    assert.equal(received.length, 4);
    const exportedCallIds = received[2].body.resourceSpans[0].scopeSpans[0].spans.map(
      (s) => getAttrMap(s.attributes)['antigravity.call_id']
    );
    assert.deepEqual(exportedCallIds, ['call_ckpt_002', 'call_ckpt_003']);
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Collector HTTP 500 errors and timeouts trigger bounded retries without blocking recordModelCallsAsync', async () => {
  const tmpDir = createTempDir();
  let http500Hits = 0;
  const errServer = await startMockOtlpServer((_req, res) => {
    http500Hits += 1;
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Internal Collector Error Bearer secret_leak_token_999');
  });

  const stallSockets = new Set();
  const stallServer = http.createServer((_req, _res) => {
    // Intentionally never respond to trigger timeout
  });
  stallServer.on('connection', (sock) => {
    stallSockets.add(sock);
    sock.on('close', () => stallSockets.delete(sock));
  });
  await new Promise((r) => stallServer.listen(0, '127.0.0.1', r));
  const stallBaseUrl = `http://127.0.0.1:${stallServer.address().port}`;

  try {
    otlp.resetOtlpExporterForTest();
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');

    // recordModelCallsAsync must return immediately even when collector is stalling/failing
    const t0 = Date.now();
    const recRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_nonblock_001',
          model: 'gemini-2.5-flash',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735300001000,
          inputTokens: 250,
          outputTokens: 75,
          durationMs: 600
        }
      ],
      {
        agDir: tmpDir,
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: stallBaseUrl },
        otlpOptions: { timeoutMs: 500, maxRetries: 0, baseRetryDelayMs: 5 }
      }
    );
    const recordElapsedMs = Date.now() - t0;
    assert.equal(recRes.ok, true);
    assert.equal(recRes.changed, true);
    assert.ok(
      recordElapsedMs < 500,
      `recordModelCallsAsync must not block on collector timeout (took ${recordElapsedMs}ms)`
    );
    otlp.resetOtlpExporterForTest();

    // Verify bounded retries on HTTP 500
    const exporter = new otlp.OtlpBatchExporter({ maxPendingBatches: 2, debounceMs: 50 });
    const failRes = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig: { enabled: true, endpoint: errServer.baseUrl, maxRetries: 2, timeoutMs: 1000 },
      env: {},
      baseRetryDelayMs: 5,
      maxRetryDelayMs: 10
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, 'http_status');
    assert.equal(failRes.statusCode, 500);
    assert.equal(http500Hits, 3, 'should attempt initial request + 2 retries');

    const diag = exporter.getDiagnostics(
      {
        enabled: true,
        endpoint: errServer.baseUrl,
        headers: { Authorization: 'Bearer super_secret_header_value' }
      },
      {}
    );
    assert.equal(diag.lastErrorCode, 'http_status');
    assert.equal(diag.lastHttpStatus, 500);
    assert.equal(diag.failedBatchesCount, 1);
    assert.equal(
      diag.droppedBatchCount,
      0,
      'retryable HTTP 500 must not increment droppedBatchCount while queued for retry'
    );
    assert.ok(diag.nextRetryAt, 'retryable HTTP 500 must record nextRetryAt');
    assert.ok(exporter._flushTimer, 'retryable HTTP 500 must schedule a retry timer');
    assert.ok(
      !String(diag.lastErrorMessage || '').includes('secret_leak_token_999'),
      'error text must scrub auth tokens'
    );
    assert.ok(
      !JSON.stringify(diag).includes('super_secret_header_value'),
      'diagnostics must mask header secrets'
    );

    // Verify bounded queue drops excess pending batches cleanly
    const q1 = exporter.enqueueFlush({ agDir: tmpDir, ledgerJsonPath: ledgerPath });
    const q2 = exporter.enqueueFlush({ agDir: tmpDir, ledgerJsonPath: ledgerPath });
    const q3 = exporter.enqueueFlush({ agDir: tmpDir, ledgerJsonPath: ledgerPath });
    assert.equal(q1.queued, true);
    assert.equal(q2.queued, true);
    assert.equal(q3.dropped, true);
    assert.equal(exporter.getDiagnostics(null, {}).droppedBatchCount, 1);
    exporter.resetForTest();

    // Verify timeout handling with strict timeoutMs
    const timeoutRes = await otlp.postOtlpJsonWithRetry(
      `${stallBaseUrl}/v1/traces`,
      {},
      { resourceSpans: [] },
      { timeoutMs: 500, maxRetries: 1, baseRetryDelayMs: 5 }
    );
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.code, 'timeout');
    assert.equal(timeoutRes.attempts, 2);
  } finally {
    otlp.resetOtlpExporterForTest();
    for (const s of stallSockets) {
      try {
        s.destroy();
      } catch {}
    }
    await new Promise((r) => stallServer.close(() => r()));
    await errServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Settings persistence under loadCustomPlanSettings/saveCustomPlanSettings and testOtlpConnection work with masked secrets', async () => {
  const tmpDir = createTempDir();
  const mockServer = await startMockOtlpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  try {
    const settings = collector.loadCustomPlanSettings(tmpDir);
    settings.uiPreferences = settings.uiPreferences || {};
    settings.uiPreferences.otlpExporter = {
      enabled: true,
      endpoint: mockServer.baseUrl,
      headers: { Authorization: 'Basic cGtfMTIzOnNrXzQ1Ng==' },
      exportTraces: true,
      exportMetrics: true
    };
    const saved = collector.saveCustomPlanSettings(settings, tmpDir);
    assert.equal(saved, true);

    const reloaded = collector.loadCustomPlanSettings(tmpDir);
    assert.equal(reloaded.uiPreferences.otlpExporter.enabled, true);
    assert.equal(reloaded.uiPreferences.otlpExporter.endpoint, mockServer.baseUrl);
    assert.equal(
      reloaded.uiPreferences.otlpExporter.headers.Authorization,
      'Basic cGtfMTIzOnNrXzQ1Ng=='
    );

    const connRes = await collector.testOtlpExporterConnection(null, {
      agDir: tmpDir,
      env: {}
    });
    assert.equal(connRes.ok, true);
    assert.equal(connRes.statusCode, 200);
    assert.equal(connRes.tracesResult.ok, true);
    assert.equal(connRes.metricsResult.ok, true);
    assert.ok(
      !JSON.stringify(connRes).includes('cGtfMTIzOnNrXzQ1Ng=='),
      'testOtlpConnection must mask secrets'
    );
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('recordModelCallsAsync automatically streams finalized calls to OTEL_EXPORTER_OTLP_ENDPOINT asynchronously', async () => {
  const tmpDir = createTempDir();
  const receivedPaths = [];
  let resolveBoth;
  const bothReceived = new Promise((r) => {
    resolveBoth = r;
  });

  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    receivedPaths.push({ path: req.url, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
    if (receivedPaths.length >= 2) resolveBoth();
  });

  try {
    otlp.resetOtlpExporterForTest();
    const recRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_auto_hook_001',
          cascadeId: 'sess_auto_hook',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735400001000,
          inputTokens: 600,
          cacheReadTokens: 2000,
          outputTokens: 150,
          durationMs: 1100,
          ttftMs: 210
        }
      ],
      {
        agDir: tmpDir,
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl },
        otlpOptions: { baseRetryDelayMs: 5 }
      }
    );
    assert.equal(recRes.ok, true);
    assert.equal(recRes.changed, true);

    await Promise.race([
      bothReceived,
      new Promise((_r, rej) =>
        setTimeout(() => rej(new Error('Timed out waiting for automatic OTLP delivery')), 4000)
      )
    ]);
    await otlp.flushOtlpExportNow({
      agDir: tmpDir,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl }
    });

    const paths = receivedPaths.map((x) => x.path).sort();
    assert.deepEqual(paths, ['/v1/metrics', '/v1/traces']);
    const traceReq = receivedPaths.find((x) => x.path === '/v1/traces');
    const span = traceReq.body.resourceSpans[0].scopeSpans[0].spans[0];
    const attrs = getAttrMap(span.attributes);
    assert.equal(attrs['antigravity.call_id'], 'call_auto_hook_001');
    assert.equal(attrs['gen_ai.request.model'], 'gemini-2.5-pro');

    const status = collector.getOtlpExporterStatus({
      agDir: tmpDir,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl }
    });
    assert.equal(status.enabled, true);
    assert.ok(status.lastSuccessAt);
    assert.equal(status.exportedCallsCount, 1);
    assert.equal(status.lastErrorCode, null);
  } finally {
    otlp.resetOtlpExporterForTest();
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Explicit tracesEndpoint and metricsEndpoint honor exportTraces/exportMetrics disable flags', () => {
  const tracesDisabled = otlp.resolveEffectiveOtlpConfig(
    {
      enabled: true,
      exportTraces: false,
      tracesEndpoint: 'http://localhost:9999/v1/traces'
    },
    {}
  );
  assert.equal(tracesDisabled.exportTraces, false);
  assert.equal(tracesDisabled.tracesEndpoint, '');
  assert.equal(tracesDisabled.enabled, false);

  const metricsDisabled = otlp.resolveEffectiveOtlpConfig(
    {
      enabled: true,
      exportMetrics: false,
      metricsEndpoint: 'http://localhost:9999/v1/metrics'
    },
    {}
  );
  assert.equal(metricsDisabled.exportMetrics, false);
  assert.equal(metricsDisabled.metricsEndpoint, '');
  assert.equal(metricsDisabled.enabled, false);

  const onlyMetricsEnabled = otlp.resolveEffectiveOtlpConfig(
    {
      enabled: true,
      exportTraces: false,
      exportMetrics: true,
      tracesEndpoint: 'http://localhost:9999/v1/traces',
      metricsEndpoint: 'http://localhost:9999/v1/metrics'
    },
    {}
  );
  assert.equal(onlyMetricsEnabled.enabled, true);
  assert.equal(onlyMetricsEnabled.exportTraces, false);
  assert.equal(onlyMetricsEnabled.tracesEndpoint, '');
  assert.equal(onlyMetricsEnabled.exportMetrics, true);
  assert.equal(onlyMetricsEnabled.metricsEndpoint, 'http://localhost:9999/v1/metrics');

  const onlyTracesEnabled = otlp.resolveEffectiveOtlpConfig(
    {
      enabled: true,
      exportTraces: true,
      exportMetrics: false,
      tracesEndpoint: 'http://localhost:9999/v1/traces',
      metricsEndpoint: 'http://localhost:9999/v1/metrics'
    },
    {}
  );
  assert.equal(onlyTracesEnabled.enabled, true);
  assert.equal(onlyTracesEnabled.exportTraces, true);
  assert.equal(onlyTracesEnabled.tracesEndpoint, 'http://localhost:9999/v1/traces');
  assert.equal(onlyTracesEnabled.exportMetrics, false);
  assert.equal(onlyTracesEnabled.metricsEndpoint, '');

  const envExplicitRespectsDisable = otlp.resolveEffectiveOtlpConfig(
    { exportTraces: false, exportMetrics: false },
    {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:9999/v1/traces',
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://localhost:9999/v1/metrics'
    }
  );
  assert.equal(envExplicitRespectsDisable.exportTraces, false);
  assert.equal(envExplicitRespectsDisable.tracesEndpoint, '');
  assert.equal(envExplicitRespectsDisable.exportMetrics, false);
  assert.equal(envExplicitRespectsDisable.metricsEndpoint, '');
  assert.equal(envExplicitRespectsDisable.enabled, false);

  // Disabled saved config must not leak stored endpoints/headers into single-signal env overrides
  const envTracesOnlyWithDisabledStored = otlp.resolveEffectiveOtlpConfig(
    {
      enabled: false,
      endpoint: 'http://127.0.0.1:4318',
      metricsEndpoint: 'http://127.0.0.1:4318/v1/metrics',
      headers: { Authorization: 'Bearer disabled-stored-token' }
    },
    {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:9999/v1/traces'
    }
  );
  assert.equal(envTracesOnlyWithDisabledStored.enabled, true);
  assert.equal(envTracesOnlyWithDisabledStored.configuredViaEnv, true);
  assert.equal(envTracesOnlyWithDisabledStored.exportTraces, true);
  assert.equal(envTracesOnlyWithDisabledStored.tracesEndpoint, 'http://localhost:9999/v1/traces');
  assert.equal(envTracesOnlyWithDisabledStored.exportMetrics, false);
  assert.equal(envTracesOnlyWithDisabledStored.metricsEndpoint, '');
  assert.equal(envTracesOnlyWithDisabledStored.endpoint, '');
  assert.deepEqual(envTracesOnlyWithDisabledStored.headers, {});

  const envMetricsOnlyWithDisabledStored = otlp.resolveEffectiveOtlpConfig(
    {
      enabled: false,
      endpoint: 'http://127.0.0.1:4318',
      tracesEndpoint: 'http://127.0.0.1:4318/v1/traces',
      headers: { Authorization: 'Bearer disabled-stored-token' }
    },
    {
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://localhost:9999/v1/metrics'
    }
  );
  assert.equal(envMetricsOnlyWithDisabledStored.enabled, true);
  assert.equal(envMetricsOnlyWithDisabledStored.configuredViaEnv, true);
  assert.equal(envMetricsOnlyWithDisabledStored.exportTraces, false);
  assert.equal(envMetricsOnlyWithDisabledStored.tracesEndpoint, '');
  assert.equal(envMetricsOnlyWithDisabledStored.exportMetrics, true);
  assert.equal(
    envMetricsOnlyWithDisabledStored.metricsEndpoint,
    'http://localhost:9999/v1/metrics'
  );
  assert.equal(envMetricsOnlyWithDisabledStored.endpoint, '');
  assert.deepEqual(envMetricsOnlyWithDisabledStored.headers, {});
});

test('HTTP 200 OTLP partialSuccess records rejection and warning without marking full success or retrying', async () => {
  assert.equal(otlp.parseOtlpPartialSuccess('{}'), null);
  assert.equal(otlp.parseOtlpPartialSuccess(JSON.stringify({ partialSuccess: {} })), null);
  assert.equal(
    otlp.parseOtlpPartialSuccess(
      JSON.stringify({ partialSuccess: { rejectedSpans: '0', errorMessage: '' } })
    ),
    null
  );

  const parsedWarningOnly = otlp.parseOtlpPartialSuccess(
    JSON.stringify({ partialSuccess: { errorMessage: 'deprecated attribute' } })
  );
  assert.ok(parsedWarningOnly);
  assert.equal(parsedWarningOnly.rejectedCount, 0);
  assert.equal(parsedWarningOnly.errorMessage, 'deprecated attribute');

  const tmpDir = createTempDir();
  let traceHits = 0;
  let metricHits = 0;
  const mockServer = await startMockOtlpServer((req, res) => {
    if (req.url === '/v1/traces') {
      traceHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          partialSuccess: {
            rejectedSpans: '1',
            errorMessage: 'invalid span attribute Bearer secret_partial_tok_999'
          }
        })
      );
      return;
    }
    if (req.url === '/v1/metrics') {
      metricHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ partialSuccess: {} }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: { errorMessage: 'collector deprecation notice' } }));
  });

  try {
    // Direct transport call must return ok:false, non-retryable, and perform 0 retries
    const directRes = await otlp.postOtlpJsonWithRetry(
      `${mockServer.baseUrl}/v1/traces`,
      {},
      { resourceSpans: [] },
      { maxRetries: 3, baseRetryDelayMs: 5, timeoutMs: 2000 }
    );
    assert.equal(directRes.ok, false);
    assert.equal(directRes.code, 'partial_success');
    assert.equal(directRes.statusCode, 200);
    assert.equal(directRes.retryable, false);
    assert.equal(directRes.attempts, 1, 'must not blindly retry partialSuccess');
    assert.equal(traceHits, 1);
    assert.equal(directRes.partialSuccess.rejectedSpans, 1);
    assert.ok(directRes.error && directRes.error.includes('rejectedSpans=1'));
    assert.ok(!directRes.error.includes('secret_partial_tok_999'), 'must scrub secrets in warning');

    // Warning-only partialSuccess (0 rejected) succeeds with warning recorded
    const warnOnlyRes = await otlp.postOtlpJsonWithRetry(
      `${mockServer.baseUrl}/v1/warn-only`,
      {},
      { resourceSpans: [] },
      { maxRetries: 2, baseRetryDelayMs: 5, timeoutMs: 2000 }
    );
    assert.equal(warnOnlyRes.ok, true);
    assert.equal(warnOnlyRes.code, 'partial_success_warning');
    assert.equal(warnOnlyRes.statusCode, 200);
    assert.equal(warnOnlyRes.attempts, 1);
    assert.ok(warnOnlyRes.warning && warnOnlyRes.warning.includes('collector deprecation notice'));

    // Batch exporter flush must record rejection & warning, not mark fully successful, and not blindly retry
    traceHits = 0;
    metricHits = 0;
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const writeRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_partial_001',
          cascadeId: 'sess_partial',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735500001000,
          inputTokens: 400,
          outputTokens: 120,
          durationMs: 900
        },
        {
          callId: 'call_partial_002',
          cascadeId: 'sess_partial',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735500002000,
          inputTokens: 500,
          outputTokens: 150,
          durationMs: 1000
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeRes.ok, true);

    const exporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const flushRes = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig: { enabled: true, endpoint: mockServer.baseUrl, maxRetries: 3, timeoutMs: 2000 },
      env: {},
      baseRetryDelayMs: 5
    });
    assert.equal(flushRes.ok, false, 'partialSuccess batch must not report ok:true');
    assert.equal(flushRes.code, 'partial_success');
    assert.equal(flushRes.statusCode, 200);
    assert.equal(flushRes.exportedBatches, 0, 'must not count partialSuccess as a full batch');
    assert.equal(flushRes.partialSuccessBatches, 1);
    assert.equal(flushRes.rejectedSpans, 1);
    assert.equal(flushRes.exportedCalls, 1, 'should reflect 2 sent minus 1 rejected span');
    assert.ok(flushRes.warning && flushRes.warning.includes('rejectedSpans=1'));
    assert.ok(!flushRes.warning.includes('secret_partial_tok_999'));
    assert.equal(traceHits, 1, 'must not retry traces on partialSuccess');
    assert.equal(metricHits, 1, 'should still deliver metrics signal for the batch');

    const diag = exporter.getDiagnostics({ enabled: true, endpoint: mockServer.baseUrl }, {});
    assert.equal(diag.lastErrorCode, 'partial_success');
    assert.equal(diag.lastHttpStatus, 200);
    assert.equal(diag.exportedBatchesCount, 0);
    assert.equal(diag.partialSuccessBatchesCount, 1);
    assert.equal(diag.rejectedSpansCount, 1);
    assert.equal(diag.rejectedItemsCount, 1);
    assert.equal(diag.lastSuccessAt, null);
    assert.ok(diag.lastPartialSuccessAt);
    assert.ok(diag.lastWarningMessage && diag.lastWarningMessage.includes('rejectedSpans=1'));
    assert.ok(!diag.lastWarningMessage.includes('secret_partial_tok_999'));

    // Next flush must not re-send / blindly retry the already-processed partialSuccess batch
    const secondFlush = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig: { enabled: true, endpoint: mockServer.baseUrl, maxRetries: 3, timeoutMs: 2000 },
      env: {},
      baseRetryDelayMs: 5
    });
    assert.equal(secondFlush.ok, true);
    assert.equal(secondFlush.exportedCalls, 0);
    assert.equal(traceHits, 1, 'checkpoint must advance to avoid blindly retrying partialSuccess');
    assert.equal(metricHits, 1);
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Out-of-order late calls and historical CLI backfills export without being skipped', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl };
    const exporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });

    // Record fast newer call B first and flush it
    const writeFast = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_B_fast',
          cascadeId: 'sess_ooo_1',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735600020000,
          inputTokens: 300,
          outputTokens: 100,
          durationMs: 400
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeFast.ok, true);

    const flush1 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env
    });
    assert.equal(flush1.ok, true);
    assert.equal(flush1.exportedCalls, 1);
    assert.deepEqual(exportedCallIds, ['call_B_fast']);

    // Now insert an earlier-timestamp finalized call A (slow concurrent call or CLI backfill)
    const writeBackfill = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_A_late_backfill',
          cascadeId: 'sess_ooo_0',
          model: 'claude-3-7-sonnet-20250219',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735600005000,
          inputTokens: 800,
          outputTokens: 250,
          durationMs: 2100
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeBackfill.ok, true);

    const flush2 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env
    });
    assert.equal(flush2.ok, true);
    assert.equal(flush2.exportedCalls, 1);
    assert.deepEqual(exportedCallIds, ['call_B_fast', 'call_A_late_backfill']);

    // Subsequent flush must not duplicate either call
    const flush3 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env
    });
    assert.equal(flush3.ok, true);
    assert.equal(flush3.exportedCalls, 0);
    assert.deepEqual(exportedCallIds, ['call_B_fast', 'call_A_late_backfill']);
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Orphaned streaming row does not block other accounts, warns when stale, and exports once finalized', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl };
    const baseTs = 1735700000000;
    const orphanedStreaming = {
      callId: 'call_acctA_streaming',
      cascadeId: 'sess_acctA',
      accountEmail: 'alice@example.com',
      model: 'gemini-2.5-pro',
      status: 'streaming',
      outcomeStatus: 'streaming',
      timestampMs: baseTs,
      inputTokens: 120,
      outputTokens: 15
    };
    const finalizedOtherAcct = {
      callId: 'call_acctB_final',
      cascadeId: 'sess_acctB',
      accountEmail: 'bob@example.com',
      model: 'gemini-2.5-flash',
      status: 'final',
      outcomeStatus: 'success',
      timestampMs: baseTs + 5000,
      inputTokens: 400,
      outputTokens: 90,
      durationMs: 700
    };

    const writeRes = await collector.recordModelCallsAsync(
      [orphanedStreaming, finalizedOtherAcct],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeRes.ok, true);

    const exporter = new otlp.OtlpBatchExporter({
      debounceMs: 5,
      staleStreamingThresholdMs: 60000
    });

    // Flush before staleness threshold: account B exports, no stale warning yet
    const flushFresh = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      nowMs: baseTs + 10000
    });
    assert.equal(flushFresh.ok, true);
    assert.equal(flushFresh.exportedCalls, 1);
    assert.equal(flushFresh.skippedStreamingCount, 1);
    assert.equal(flushFresh.staleStreamingCount, 0);
    assert.deepEqual(exportedCallIds, ['call_acctB_final']);
    let diag = exporter.getDiagnostics(null, env);
    assert.equal(diag.skippedStreamingCount, 1);
    assert.equal(diag.staleStreamingCount, 0);
    assert.equal(diag.lastWarningMessage, null);

    // Flush after staleness threshold: non-fatal warning surfaces in diagnostics
    const flushStale = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      nowMs: baseTs + 120000
    });
    assert.equal(flushStale.ok, true);
    assert.equal(flushStale.exportedCalls, 0);
    assert.equal(flushStale.skippedStreamingCount, 1);
    assert.equal(flushStale.staleStreamingCount, 1);
    assert.ok(flushStale.warning && flushStale.warning.includes('stale'));
    diag = exporter.getDiagnostics(null, env);
    assert.equal(diag.skippedStreamingCount, 1);
    assert.equal(diag.staleStreamingCount, 1);
    assert.ok(diag.lastWarningMessage && diag.lastWarningMessage.includes('stale'));
    assert.equal(diag.lastErrorCode, null);

    // Later account A's streaming row transitions to finalized -> next flush exports it and clears warning
    const finalizeRes = await collector.recordModelCallsAsync(
      [
        {
          ...orphanedStreaming,
          status: 'final',
          outcomeStatus: 'success',
          outputTokens: 320,
          durationMs: 1400
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(finalizeRes.ok, true);

    const flushRecovered = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      nowMs: baseTs + 130000
    });
    assert.equal(flushRecovered.ok, true);
    assert.equal(flushRecovered.exportedCalls, 1);
    assert.equal(flushRecovered.skippedStreamingCount, 0);
    assert.equal(flushRecovered.staleStreamingCount, 0);
    assert.deepEqual(exportedCallIds, ['call_acctB_final', 'call_acctA_streaming']);
    diag = exporter.getDiagnostics(null, env);
    assert.equal(diag.skippedStreamingCount, 0);
    assert.equal(diag.staleStreamingCount, 0);
    assert.equal(diag.lastWarningMessage, null);
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Retryable HTTP 500 schedules automatic retry timer and recovers without new enqueueFlush, while HTTP 400 counts as dropped', async () => {
  const tmpDir = createTempDir();
  let mode = '500';
  const exportedCallIds = [];
  let resolveRecovered;
  const recoveredPromise = new Promise((r) => {
    resolveRecovered = r;
  });

  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (mode === '500') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('temporary collector outage');
      return;
    }
    if (mode === '400') {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('bad payload');
      return;
    }
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
    if (req.url === '/v1/metrics' && exportedCallIds.includes('call_retry_recover_001')) {
      resolveRecovered();
    }
  });

  const exporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });
  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const writeRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_retry_recover_001',
          cascadeId: 'sess_retry',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735800001000,
          inputTokens: 350,
          outputTokens: 120,
          durationMs: 800
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeRes.ok, true);

    const flushOpts = {
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig: { enabled: true, endpoint: mockServer.baseUrl, maxRetries: 0, timeoutMs: 2000 },
      env: {},
      baseRetryDelayMs: 40,
      maxRetryDelayMs: 60,
      randomFn: () => 0
    };

    const failRes = await exporter.flushPendingCalls(flushOpts);
    assert.equal(failRes.ok, false);
    assert.equal(failRes.statusCode, 500);

    const failDiag = exporter.getDiagnostics(flushOpts.storedConfig, {});
    assert.equal(failDiag.consecutiveFailures, 1);
    assert.equal(failDiag.droppedBatchCount, 0, 'retryable 500 must not count as dropped');
    assert.ok(failDiag.nextRetryAt, 'nextRetryAt must be populated on retryable failure');
    assert.ok(exporter._flushTimer, 'active retry timer must be scheduled on retryable failure');

    // Recover collector without calling enqueueFlush or flushPendingCalls again
    mode = '200';
    await Promise.race([
      recoveredPromise,
      new Promise((_r, rej) =>
        setTimeout(() => rej(new Error('Timed out waiting for automatic retry recovery')), 3000)
      )
    ]);

    // Wait for the in-flight retry flush promise to finish updating state
    if (exporter._activeFlushPromise) {
      await exporter._activeFlushPromise;
    }

    assert.deepEqual(exportedCallIds, ['call_retry_recover_001']);
    const recoveredDiag = exporter.getDiagnostics(flushOpts.storedConfig, {});
    assert.equal(recoveredDiag.consecutiveFailures, 0);
    assert.equal(recoveredDiag.nextRetryAt, null);
    assert.equal(recoveredDiag.lastErrorCode, null);
    assert.equal(recoveredDiag.exportedCallsCount, 1);

    // Non-retryable HTTP 400 must increment droppedBatchCount and NOT schedule a retry timer
    mode = '400';
    await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_nonretryable_400',
          cascadeId: 'sess_400',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735800002000,
          inputTokens: 200,
          outputTokens: 60,
          durationMs: 500
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    const badReqRes = await exporter.flushPendingCalls(flushOpts);
    assert.equal(badReqRes.ok, false);
    assert.equal(badReqRes.statusCode, 400);
    const badReqDiag = exporter.getDiagnostics(flushOpts.storedConfig, {});
    assert.equal(badReqDiag.droppedBatchCount, 1);
    assert.equal(badReqDiag.nextRetryAt, null);
    assert.equal(exporter._flushTimer, null);

    // Verify terminal 'dropped' disposition is persisted in SQLite
    const droppedRow = storage.withPricingDatabaseSync(
      ledgerPath,
      true,
      (db) =>
        db
          .prepare('SELECT status, rejected_count FROM otlp_export_state WHERE call_key = ?')
          .get('call_nonretryable_400'),
      { agDir: tmpDir }
    );
    assert.equal(droppedRow?.status, 'dropped');
    assert.equal(Number(droppedRow?.rejected_count || 0), 1);

    // Switch mock back to 200 and flush with no new rows: dropped call must NOT be re-sent
    mode = '200';
    const postDropFlush = await exporter.flushPendingCalls(flushOpts);
    assert.equal(postDropFlush.ok, true);
    assert.equal(postDropFlush.exportedCalls, 0);
    assert.deepEqual(exportedCallIds, ['call_retry_recover_001']);
  } finally {
    exporter.resetForTest();
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Orphaned streaming row with batchSize=1 and maxBatchesPerFlush=1 makes bounded progress across flushes and exports A once finalized', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const baseTs = 1735750000000;
    const streamingA = {
      callId: 'call_bounded_A_streaming',
      cascadeId: 'sess_bounded_A',
      accountEmail: 'alice@example.com',
      model: 'gemini-2.5-pro',
      status: 'streaming',
      outcomeStatus: 'streaming',
      timestampMs: baseTs,
      inputTokens: 150,
      outputTokens: 20
    };
    const finalizedB = {
      callId: 'call_bounded_B_final',
      cascadeId: 'sess_bounded_B',
      accountEmail: 'bob@example.com',
      model: 'gemini-2.5-flash',
      status: 'final',
      outcomeStatus: 'success',
      timestampMs: baseTs + 5000,
      inputTokens: 320,
      outputTokens: 80,
      durationMs: 650
    };

    const writeRes = await collector.recordModelCallsAsync([streamingA, finalizedB], {
      agDir: tmpDir,
      disableOtlpExport: true
    });
    assert.equal(writeRes.ok, true);

    const exporter = new otlp.OtlpBatchExporter({
      debounceMs: 5,
      maxBatchesPerFlush: 1,
      staleStreamingThresholdMs: 60000
    });
    const storedConfig = {
      enabled: true,
      endpoint: mockServer.baseUrl,
      batchSize: 1,
      maxRetries: 0,
      timeoutMs: 2000
    };

    // Flush 1 spends its 1-row budget on streaming A and saves scan cursor past A
    const flush1 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig,
      env: {},
      nowMs: baseTs + 10000
    });
    assert.equal(flush1.ok, true);
    assert.equal(flush1.exportedCalls, 0);
    assert.equal(flush1.skippedStreamingCount, 1);
    assert.deepEqual(exportedCallIds, []);

    // Flush 2 resumes after A and exports finalized B
    const flush2 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig,
      env: {},
      nowMs: baseTs + 20000
    });
    assert.equal(flush2.ok, true);
    assert.equal(flush2.exportedCalls, 1);
    assert.equal(flush2.exportedBatches, 1);
    assert.deepEqual(exportedCallIds, ['call_bounded_B_final']);

    // Flush 3 wraps back to A while still streaming and surfaces stale warning
    const flush3 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig,
      env: {},
      nowMs: baseTs + 120000
    });
    assert.equal(flush3.ok, true);
    assert.equal(flush3.exportedCalls, 0);
    assert.equal(flush3.skippedStreamingCount, 1);
    assert.equal(flush3.staleStreamingCount, 1);
    assert.ok(flush3.warning && flush3.warning.includes('stale'));

    // Finalize A: Flush 4 must export A cleanly without resending B
    const finalizeRes = await collector.recordModelCallsAsync(
      [
        {
          ...streamingA,
          status: 'final',
          outcomeStatus: 'success',
          outputTokens: 210,
          durationMs: 1200
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(finalizeRes.ok, true);

    const flush4 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig,
      env: {},
      nowMs: baseTs + 130000
    });
    assert.equal(flush4.ok, true);
    assert.equal(flush4.exportedCalls, 1);
    assert.equal(flush4.skippedStreamingCount, 0);
    assert.equal(flush4.staleStreamingCount, 0);
    assert.deepEqual(exportedCallIds, ['call_bounded_B_final', 'call_bounded_A_streaming']);
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Failure to persist otlp_export_state returns sqlite_write_failed instead of reporting export success', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const writeRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_mark_fail_001',
          cascadeId: 'sess_mark_fail',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735850001000,
          inputTokens: 250,
          outputTokens: 75,
          durationMs: 500
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeRes.ok, true);

    const exporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const storedConfig = {
      enabled: true,
      endpoint: mockServer.baseUrl,
      maxRetries: 0,
      timeoutMs: 2000
    };

    const failedMarkFlush = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig,
      env: {},
      markOtlpCallsExportedSync: () => ({
        ok: false,
        reason: 'SQLITE_READONLY',
        markedCount: 0
      })
    });
    assert.equal(failedMarkFlush.ok, false);
    assert.equal(failedMarkFlush.code, 'sqlite_write_failed');
    assert.equal(failedMarkFlush.exportedCalls, 0);
    assert.equal(failedMarkFlush.exportedBatches, 0);

    const failDiag = exporter.getDiagnostics(storedConfig, {});
    assert.equal(failDiag.lastErrorCode, 'sqlite_write_failed');
    assert.equal(failDiag.exportedCallsCount, 0);
    assert.equal(failDiag.exportedBatchesCount, 0);
    assert.equal(failDiag.lastSuccessAt, null);
    assert.equal(failDiag.failedBatchesCount, 1);

    // Once SQLite writes succeed again, the call is marked and subsequent flushes do not duplicate it
    const recoveredFlush = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig,
      env: {}
    });
    assert.equal(recoveredFlush.ok, true);
    assert.equal(recoveredFlush.exportedCalls, 1);
    assert.equal(recoveredFlush.exportedBatches, 1);

    const noOpFlush = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig,
      env: {}
    });
    assert.equal(noOpFlush.ok, true);
    assert.equal(noOpFlush.exportedCalls, 0);
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Upgrading from legacy otlp_export_checkpoint_v1 seeds state atomically without replaying historical calls', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const writeRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_hist_001',
          cascadeId: 'sess_hist',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735900001000,
          inputTokens: 200,
          outputTokens: 80,
          durationMs: 500
        },
        {
          callId: 'call_hist_002',
          cascadeId: 'sess_hist',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735900002000,
          inputTokens: 300,
          outputTokens: 90,
          durationMs: 600
        },
        {
          callId: 'call_new_003',
          cascadeId: 'sess_hist',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: 1735900003000,
          inputTokens: 400,
          outputTokens: 110,
          durationMs: 700
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeRes.ok, true);

    // Write a legacy otlp_export_checkpoint_v1 covering call_hist_001 and call_hist_002
    const ckptWrite = otlp.writeOtlpCheckpoint(
      ledgerPath,
      { lastTimestamp: 1735900002000, lastCallKey: 'call_hist_002', exportedCount: 2 },
      { agDir: tmpDir }
    );
    assert.equal(ckptWrite.ok, true);

    const exporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const flushRes = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl }
    });
    assert.equal(flushRes.ok, true);
    assert.equal(flushRes.exportedCalls, 1);
    assert.deepEqual(exportedCallIds, ['call_new_003']);

    // Verify historical rows are seeded in otlp_export_state and not re-exported on restart
    const exporter2 = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const flush2 = await exporter2.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl }
    });
    assert.equal(flush2.ok, true);
    assert.equal(flush2.exportedCalls, 0);
    assert.deepEqual(exportedCallIds, ['call_new_003']);
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Orphaned otlp_export_state rows are pruned when calls are deleted or archived', async () => {
  const tmpDir = createTempDir();
  const mockServer = await startMockOtlpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const oldTs = Date.now() - 400 * 24 * 60 * 60 * 1000;
    const recentTs = Date.now() - 1000;
    const writeRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_prune_old',
          cascadeId: 'sess_prune',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: oldTs,
          inputTokens: 100,
          outputTokens: 50,
          durationMs: 300
        },
        {
          callId: 'call_prune_del',
          cascadeId: 'sess_prune',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: recentTs,
          inputTokens: 100,
          outputTokens: 50,
          durationMs: 300
        },
        {
          callId: 'call_prune_keep',
          cascadeId: 'sess_prune',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: recentTs + 100,
          inputTokens: 100,
          outputTokens: 50,
          durationMs: 300
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeRes.ok, true);

    const exporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const flushRes = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl }
    });
    assert.equal(flushRes.ok, true);
    assert.equal(flushRes.exportedCalls, 3);

    const countStateRows = () =>
      storage.withPricingDatabaseSync(
        ledgerPath,
        true,
        (db) => Number(db.prepare('SELECT COUNT(*) AS cnt FROM otlp_export_state').get()?.cnt || 0),
        { agDir: tmpDir }
      );
    assert.equal(countStateRows(), 3);

    // 1. Deleting via upsertSqliteLedgerCallsSync prunes corresponding otlp_export_state row
    const delRes = storage.upsertSqliteLedgerCallsSync(
      ledgerPath,
      { upserts: [], deletes: ['call_prune_del'] },
      { agDir: tmpDir }
    );
    assert.equal(delRes.ok, true);
    assert.equal(countStateRows(), 2);

    // 2. Archiving old calls via archiveOldSqliteLedgerCallsSync prunes archived call's state row
    const archRes = storage.archiveOldSqliteLedgerCallsSync(ledgerPath, {
      agDir: tmpDir,
      retentionDays: 30
    });
    assert.equal(archRes.ok, true);
    assert.equal(archRes.archivedCount, 1);
    assert.equal(countStateRows(), 1);
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Capped backlog exceeding maxBatchesPerFlush schedules continuation flush and drains all remaining calls automatically', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  let resolveDrained;
  const drainedPromise = new Promise((resolve) => {
    resolveDrained = resolve;
  });

  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
      if (exportedCallIds.length >= 4 && resolveDrained) {
        resolveDrained();
        resolveDrained = null;
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  const exporter = new otlp.OtlpBatchExporter({ debounceMs: 10, maxBatchesPerFlush: 2 });
  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const baseTs = 1735910000000;
    const calls = ['call_cap_1', 'call_cap_2', 'call_cap_3', 'call_cap_4'].map((callId, idx) => ({
      callId,
      cascadeId: 'sess_cap',
      model: 'gemini-2.5-pro',
      status: 'final',
      outcomeStatus: 'success',
      timestampMs: baseTs + idx * 1000,
      inputTokens: 100 + idx,
      outputTokens: 40 + idx,
      durationMs: 300
    }));

    const writeRes = await collector.recordModelCallsAsync(calls, {
      agDir: tmpDir,
      disableOtlpExport: true
    });
    assert.equal(writeRes.ok, true);

    const flushOpts = {
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig: {
        enabled: true,
        endpoint: mockServer.baseUrl,
        batchSize: 1,
        maxRetries: 0,
        timeoutMs: 2000
      },
      env: {}
    };

    const firstRes = await exporter.flushPendingCalls(flushOpts);
    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.exportedCalls, 2);
    assert.deepEqual(exportedCallIds, ['call_cap_1', 'call_cap_2']);
    assert.ok(
      exporter._flushTimer,
      'continuation timer must be scheduled when backlog hits maxBatchesPerFlush'
    );

    await Promise.race([
      drainedPromise,
      new Promise((_r, rej) =>
        setTimeout(() => rej(new Error('Timed out waiting for continuation flush to drain')), 3000)
      )
    ]);

    if (exporter._activeFlushPromise) {
      await exporter._activeFlushPromise;
    }

    assert.deepEqual(exportedCallIds, ['call_cap_1', 'call_cap_2', 'call_cap_3', 'call_cap_4']);
    assert.equal(exporter._flushTimer, null);
    assert.deepEqual(exporter._scanCursor, {
      lastTimestamp: baseTs + 3000,
      lastCallKey: 'call_cap_4'
    });
    const diag = exporter.getDiagnostics(flushOpts.storedConfig, {});
    assert.equal(diag.exportedCallsCount, 4);
    assert.equal(diag.consecutiveFailures, 0);
  } finally {
    exporter.resetForTest();
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Non-retryable HTTP 400 drop schedules continuation flush for remaining pending calls and skips continuation on SQLite write failure', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  let resolveContinued;
  const continuedPromise = new Promise((resolve) => {
    resolveContinued = resolve;
  });

  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      const callIds = spans.map((s) => getAttrMap(s.attributes)['antigravity.call_id']);
      if (callIds.includes('call_400_bad_1') || callIds.includes('call_400_disk_fail')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'bad span payload' }));
        return;
      }
      exportedCallIds.push(...callIds);
      if (exportedCallIds.includes('call_400_good_2') && resolveContinued) {
        resolveContinued();
        resolveContinued = null;
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  const exporter = new otlp.OtlpBatchExporter({ debounceMs: 10, maxBatchesPerFlush: 5 });
  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const baseTs = 1735920000000;
    const writeRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_400_bad_1',
          cascadeId: 'sess_400_cont',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs,
          inputTokens: 120,
          outputTokens: 30,
          durationMs: 250
        },
        {
          callId: 'call_400_good_2',
          cascadeId: 'sess_400_cont',
          model: 'gemini-2.5-flash',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 1000,
          inputTokens: 200,
          outputTokens: 50,
          durationMs: 300
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeRes.ok, true);

    const flushOpts = {
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      storedConfig: {
        enabled: true,
        endpoint: mockServer.baseUrl,
        batchSize: 1,
        maxRetries: 0,
        timeoutMs: 2000
      },
      env: {}
    };

    const dropRes = await exporter.flushPendingCalls(flushOpts);
    assert.equal(dropRes.ok, false);
    assert.equal(dropRes.statusCode, 400);
    const dropDiag = exporter.getDiagnostics(flushOpts.storedConfig, {});
    assert.equal(dropDiag.droppedBatchCount, 1);
    assert.equal(dropDiag.nextRetryAt, null);
    assert.ok(
      exporter._flushTimer,
      'continuation timer must be scheduled when more pending calls remain after a 400 drop'
    );

    await Promise.race([
      continuedPromise,
      new Promise((_r, rej) =>
        setTimeout(() => rej(new Error('Timed out waiting for post-400 continuation flush')), 3000)
      )
    ]);

    if (exporter._activeFlushPromise) {
      await exporter._activeFlushPromise;
    }

    assert.deepEqual(exportedCallIds, ['call_400_good_2']);
    assert.equal(exporter._flushTimer, null);
    const recoveredDiag = exporter.getDiagnostics(flushOpts.storedConfig, {});
    assert.equal(recoveredDiag.consecutiveFailures, 0);
    assert.equal(recoveredDiag.exportedCallsCount, 1);

    // When SQLite fails to persist the dropped status, do NOT schedule a continuation timer
    await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_400_disk_fail',
          cascadeId: 'sess_400_disk_fail',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 2000,
          inputTokens: 100,
          outputTokens: 20,
          durationMs: 200
        },
        {
          callId: 'call_400_disk_fail_next',
          cascadeId: 'sess_400_disk_fail',
          model: 'gemini-2.5-flash',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 3000,
          inputTokens: 100,
          outputTokens: 20,
          durationMs: 200
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );

    const diskFailRes = await exporter.flushPendingCalls({
      ...flushOpts,
      markOtlpCallsExportedSync: () => ({ ok: false, reason: 'disk full' })
    });
    assert.equal(diskFailRes.ok, false);
    assert.equal(diskFailRes.code, 'sqlite_write_failed');
    assert.equal(
      exporter._flushTimer,
      null,
      'must not schedule continuation timer when persisting dropped status fails'
    );
  } finally {
    exporter.resetForTest();
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('querySqliteLedgerPendingOtlpCallsSync uses idx_calls_ts_key with no COALESCE, table scan, or temp B-tree sort', async () => {
  const tmpDir = createTempDir();
  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const baseTs = 1736000000000;
    const writeRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_plan_001',
          cascadeId: 'sess_plan',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs,
          inputTokens: 100,
          outputTokens: 50,
          durationMs: 300
        },
        {
          callId: 'call_plan_002',
          cascadeId: 'sess_plan',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 1000,
          inputTokens: 120,
          outputTokens: 60,
          durationMs: 350
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeRes.ok, true);
    const migRes = storage.ensureSqliteLedgerMigratedSync(ledgerPath, {
      agDir: tmpDir,
      force: true,
      readOnly: false
    });
    assert.equal(migRes.ok, true);

    const sqlitePath = storage.getPricingLedgerSqlitePath(ledgerPath);
    const DatabaseSync = storage.resolveSqliteDatabaseSync();
    const rawDb = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const idxRow = rawDb
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_ts_key'")
        .get();
      assert.ok(idxRow && typeof idxRow.sql === 'string', 'idx_calls_ts_key must exist');
      assert.match(idxRow.sql, /\(\s*timestamp\s*,\s*call_key\s*\)/i);

      const capturedSql = [];
      const proxyDb = {
        exec: (sql) => rawDb.exec(sql),
        prepare: (sql) => {
          if (/FROM\s+calls/i.test(sql)) {
            capturedSql.push(sql);
          }
          return rawDb.prepare(sql);
        }
      };

      const queryRes = storage.querySqliteLedgerPendingOtlpCallsSync(
        ledgerPath,
        {
          limit: 50,
          afterCursor: { lastTimestamp: baseTs, lastCallKey: 'call_plan_001' }
        },
        { agDir: tmpDir, db: proxyDb }
      );
      assert.equal(queryRes.ok, true);
      assert.equal(queryRes.rows.length, 1);
      assert.equal(queryRes.rows[0].callKey, 'call_plan_002');
      assert.equal(capturedSql.length, 1);

      const executedSql = capturedSql[0];
      assert.equal(
        /COALESCE\s*\(/i.test(executedSql),
        false,
        'cursor query must not wrap timestamp in COALESCE'
      );

      const planRows = rawDb
        .prepare(`EXPLAIN QUERY PLAN ${executedSql}`)
        .all(baseTs, 'call_plan_001', 51);
      const planDetails = planRows.map((r) => String(r.detail || '')).join('\n');
      assert.match(
        planDetails,
        /SEARCH c USING INDEX idx_calls_ts_key/i,
        `expected indexed seek on idx_calls_ts_key, got:\n${planDetails}`
      );
      assert.equal(
        /\bSCAN c\b/i.test(planDetails),
        false,
        `unexpected full table scan in query plan:\n${planDetails}`
      );
      assert.equal(
        /USE TEMP B-TREE FOR ORDER BY/i.test(planDetails),
        false,
        `unexpected temp B-tree sort in query plan:\n${planDetails}`
      );
    } finally {
      rawDb.close();
    }
  } finally {
    cleanupTempDir(tmpDir);
  }
});

test('Legacy SQLite DB without idx_calls_ts_key or otlp_scan_high_water_v1 and with NULL timestamps upgrades automatically', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const sqlitePath = storage.getPricingLedgerSqlitePath(ledgerPath);
    const DatabaseSync = storage.resolveSqliteDatabaseSync();

    // Create a legacy DB lacking idx_calls_ts_key and otlp_scan_high_water_v1, with a NULL timestamp row
    const legacyDb = new DatabaseSync(sqlitePath);
    try {
      legacyDb.exec(`
        CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
        CREATE INDEX idx_calls_ts ON calls(timestamp);
        CREATE TABLE otlp_export_state (
          call_key TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'exported',
          exported_at_ms INTEGER NOT NULL,
          rejected_count INTEGER NOT NULL DEFAULT 0
        );
      `);
      legacyDb
        .prepare('INSERT INTO ledger_meta (key, value) VALUES (?, ?)')
        .run('schema_version', '1');
      legacyDb
        .prepare('INSERT INTO ledger_meta (key, value) VALUES (?, ?)')
        .run('otlp_export_state_seeded_v1', '1');
      const legacyPayload = JSON.stringify({
        callId: 'call_legacy_null_ts',
        cascadeId: 'sess_legacy',
        model: 'gemini-2.5-pro',
        status: 'final',
        outcomeStatus: 'success',
        inputTokens: 150,
        outputTokens: 45,
        durationMs: 400
      });
      legacyDb
        .prepare(
          'INSERT INTO calls (call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'call_legacy_null_ts',
          'call_legacy_null_ts',
          'sess_legacy',
          0,
          'desktop',
          null,
          '',
          null,
          'gemini-2.5-pro',
          legacyPayload
        );
    } finally {
      legacyDb.close();
    }

    const exporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const flushRes = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl }
    });
    assert.equal(flushRes.ok, true);
    assert.equal(flushRes.exportedCalls, 1);
    assert.deepEqual(exportedCallIds, ['call_legacy_null_ts']);

    const verifyRes = storage.withPricingDatabaseSync(
      ledgerPath,
      true,
      (db) => {
        const idx = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_calls_ts_key'"
          )
          .get();
        const nullCount = Number(
          db.prepare('SELECT COUNT(*) AS cnt FROM calls WHERE timestamp IS NULL').get()?.cnt || 0
        );
        const tsVal = db
          .prepare('SELECT timestamp FROM calls WHERE call_key = ?')
          .get('call_legacy_null_ts')?.timestamp;
        return { hasIndex: Boolean(idx?.name === 'idx_calls_ts_key'), nullCount, tsVal };
      },
      { agDir: tmpDir }
    );
    assert.equal(verifyRes.hasIndex, true);
    assert.equal(verifyRes.nullCount, 0);
    assert.equal(verifyRes.tsVal, 0);
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Persistent high-water cursor stays at tail across idle flushes and rewinds on out-of-order writes', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl };
    const baseTs = 1736100000000;

    // Before OTLP ever runs, writes must not create otlp_scan_high_water_v1
    const write1 = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_hw_001',
          cascadeId: 'sess_hw',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 10000,
          inputTokens: 200,
          outputTokens: 80,
          durationMs: 500
        },
        {
          callId: 'call_hw_002',
          cascadeId: 'sess_hw',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 20000,
          inputTokens: 250,
          outputTokens: 90,
          durationMs: 550
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(write1.ok, true);
    const migRes = storage.ensureSqliteLedgerMigratedSync(ledgerPath, {
      agDir: tmpDir,
      force: true,
      readOnly: false
    });
    assert.equal(migRes.ok, true);
    const hwBefore = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir });
    assert.equal(hwBefore.ok, true);
    assert.equal(hwBefore.cursor, null);

    // Flush 1 exports both and persists high-water cursor at tail
    const exporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const flush1 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env
    });
    assert.equal(flush1.ok, true);
    assert.equal(flush1.exportedCalls, 2);

    const hwAfter1 = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir });
    assert.deepEqual(hwAfter1.cursor, {
      lastTimestamp: baseTs + 20000,
      lastCallKey: 'call_hw_002'
    });
    assert.deepEqual(exporter._scanCursor, hwAfter1.cursor);

    // Repeated idle flushes (including across exporter restart) keep cursor at tail
    const idle1 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env
    });
    assert.equal(idle1.ok, true);
    assert.equal(idle1.exportedCalls, 0);
    assert.deepEqual(exporter._scanCursor, hwAfter1.cursor);

    const restartedExporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const idle2 = await restartedExporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env
    });
    assert.equal(idle2.ok, true);
    assert.equal(idle2.exportedCalls, 0);
    assert.deepEqual(restartedExporter._scanCursor, hwAfter1.cursor);

    // Updating an already-exported call must NOT rewind high-water cursor
    const reUpsertExported = storage.upsertSqliteLedgerCallsSync(
      ledgerPath,
      {
        upserts: [
          {
            key: 'call_hw_001',
            value: {
              callId: 'call_hw_001',
              cascadeId: 'sess_hw',
              model: 'gemini-2.5-pro',
              status: 'final',
              outcomeStatus: 'success',
              timestampMs: baseTs + 10000,
              inputTokens: 200,
              outputTokens: 80,
              durationMs: 500
            }
          }
        ]
      },
      { agDir: tmpDir }
    );
    assert.equal(reUpsertExported.ok, true);
    const hwAfterExportedUpsert = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, {
      agDir: tmpDir
    });
    assert.deepEqual(hwAfterExportedUpsert.cursor, hwAfter1.cursor);

    // Inserting an unexported out-of-order call behind high-water rewinds the cursor
    const lateTs = baseTs + 5000;
    const backfillRes = storage.upsertSqliteLedgerCallsSync(
      ledgerPath,
      {
        upserts: [
          {
            key: 'call_hw_000_late',
            value: {
              callId: 'call_hw_000_late',
              cascadeId: 'sess_hw',
              model: 'gemini-2.5-pro',
              status: 'final',
              outcomeStatus: 'success',
              timestampMs: lateTs,
              inputTokens: 150,
              outputTokens: 40,
              durationMs: 300
            }
          }
        ]
      },
      { agDir: tmpDir }
    );
    assert.equal(backfillRes.ok, true);
    const hwRewound = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir });
    assert.deepEqual(hwRewound.cursor, { lastTimestamp: lateTs - 1, lastCallKey: '' });

    // Next flush picks up the late call and advances high-water back to the tail
    const flushBackfill = await restartedExporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env
    });
    assert.equal(flushBackfill.ok, true);
    assert.equal(flushBackfill.exportedCalls, 1);
    assert.deepEqual(exportedCallIds, ['call_hw_001', 'call_hw_002', 'call_hw_000_late']);

    const hwRestored = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir });
    assert.deepEqual(hwRestored.cursor, {
      lastTimestamp: baseTs + 20000,
      lastCallKey: 'call_hw_002'
    });
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('High-water cursor advances up to finalized rows before a streaming row, never past the streaming row', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      for (const s of spans) {
        exportedCallIds.push(getAttrMap(s.attributes)['antigravity.call_id']);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl };
    const baseTs = 1736200000000;

    const writeRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_mix_1_final',
          cascadeId: 'sess_mix',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 1000,
          inputTokens: 100,
          outputTokens: 50,
          durationMs: 300
        },
        {
          callId: 'call_mix_2_streaming',
          cascadeId: 'sess_mix',
          model: 'gemini-2.5-pro',
          status: 'streaming',
          outcomeStatus: 'streaming',
          timestampMs: baseTs + 2000,
          inputTokens: 120,
          outputTokens: 10
        },
        {
          callId: 'call_mix_3_final',
          cascadeId: 'sess_mix',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 3000,
          inputTokens: 180,
          outputTokens: 70,
          durationMs: 450
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeRes.ok, true);

    const exporter = new otlp.OtlpBatchExporter({ debounceMs: 5 });
    const flush1 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      nowMs: baseTs + 5000
    });
    assert.equal(flush1.ok, true);
    assert.equal(flush1.exportedCalls, 2);
    assert.equal(flush1.skippedStreamingCount, 1);
    assert.deepEqual(exportedCallIds, ['call_mix_1_final', 'call_mix_3_final']);

    // High-water must stop at call_mix_1_final (before streaming call_mix_2_streaming)
    const hw1 = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir });
    assert.deepEqual(hw1.cursor, {
      lastTimestamp: baseTs + 1000,
      lastCallKey: 'call_mix_1_final'
    });

    // Finalize call_mix_2_streaming -> next flush exports it and advances high-water to call_mix_3_final
    const finalizeRes = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_mix_2_streaming',
          cascadeId: 'sess_mix',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 2000,
          inputTokens: 120,
          outputTokens: 90,
          durationMs: 800
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(finalizeRes.ok, true);

    const flush2 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      nowMs: baseTs + 10000
    });
    assert.equal(flush2.ok, true);
    assert.equal(flush2.exportedCalls, 1);
    assert.equal(flush2.skippedStreamingCount, 0);
    assert.deepEqual(exportedCallIds, [
      'call_mix_1_final',
      'call_mix_3_final',
      'call_mix_2_streaming'
    ]);

    const hw2 = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir });
    assert.deepEqual(hw2.cursor, {
      lastTimestamp: baseTs + 3000,
      lastCallKey: 'call_mix_3_final'
    });
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Idle high-water cursor and persistent streaming rows do not schedule continuation; capped backlog and 4xx drops continue cleanly', async () => {
  const tmpDir = createTempDir();
  const exportedCallIds = [];
  let failBatchCallId = null;
  let requestCount = 0;
  const mockServer = await startMockOtlpServer((req, res, { body }) => {
    if (req.url === '/v1/traces') {
      requestCount += 1;
      const spans = body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans || [];
      const ids = spans.map((s) => getAttrMap(s.attributes)['antigravity.call_id']);
      if (failBatchCallId && ids.includes(failBatchCallId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad_request' }));
        return;
      }
      exportedCallIds.push(...ids);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ partialSuccess: {} }));
  });

  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: mockServer.baseUrl };
    const baseTs = 1736300000000;

    // 1. Caught-up idle flush with non-null persistedHighWater must NOT schedule continuation
    const write1 = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_cont_01',
          cascadeId: 'sess_cont',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 1000,
          inputTokens: 100,
          outputTokens: 50,
          durationMs: 300
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(write1.ok, true);

    const exporter = new otlp.OtlpBatchExporter({ debounceMs: 15, maxBatchesPerFlush: 1 });
    const flush1 = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      storedConfig: { batchSize: 1 }
    });
    assert.equal(flush1.ok, true);
    assert.equal(flush1.exportedCalls, 1);
    assert.ok(exporter._scanCursor !== null);
    assert.equal(exporter._flushTimer, null);
    assert.equal(exporter._pendingContinuation, false);

    // Explicit idle flush must also NOT schedule continuation or issue requests
    const reqCountBeforeIdle = requestCount;
    const idleFlush = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      storedConfig: { batchSize: 1 }
    });
    assert.equal(idleFlush.ok, true);
    assert.equal(idleFlush.exportedCalls, 0);
    assert.equal(exporter._flushTimer, null);
    assert.equal(exporter._pendingContinuation, false);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(requestCount, reqCountBeforeIdle);
    assert.equal(exporter._flushTimer, null);

    // 2. Single persistent streaming row at tail must NOT spin continuation
    const writeStream = await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_cont_stream',
          cascadeId: 'sess_cont',
          model: 'gemini-2.5-pro',
          status: 'streaming',
          outcomeStatus: 'streaming',
          timestampMs: baseTs + 2000,
          inputTokens: 80,
          outputTokens: 5
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    assert.equal(writeStream.ok, true);

    const streamFlush = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      storedConfig: { batchSize: 10 },
      nowMs: baseTs + 2500
    });
    assert.equal(streamFlush.ok, true);
    assert.equal(streamFlush.exportedCalls, 0);
    assert.equal(streamFlush.skippedStreamingCount, 1);
    assert.equal(exporter._flushTimer, null);
    assert.equal(exporter._pendingContinuation, false);

    // Finalize the streaming row before testing capped backlog + 4xx continuation
    await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_cont_stream',
          cascadeId: 'sess_cont',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 2000,
          inputTokens: 80,
          outputTokens: 40,
          durationMs: 400
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );
    await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      storedConfig: { batchSize: 10 }
    });

    // 3. Capped backlog (3 calls, batchSize=1, maxBatchesPerFlush=1) MUST schedule continuation and drain
    await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_cont_02',
          cascadeId: 'sess_cont',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 3000,
          inputTokens: 100,
          outputTokens: 30,
          durationMs: 250
        },
        {
          callId: 'call_cont_03',
          cascadeId: 'sess_cont',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 4000,
          inputTokens: 100,
          outputTokens: 30,
          durationMs: 250
        },
        {
          callId: 'call_cont_04',
          cascadeId: 'sess_cont',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 5000,
          inputTokens: 100,
          outputTokens: 30,
          durationMs: 250
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );

    const firstCapped = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      storedConfig: { batchSize: 1 }
    });
    assert.equal(firstCapped.ok, true);
    assert.equal(firstCapped.exportedCalls, 1);
    assert.ok(exporter._flushTimer !== null);

    // Wait for debounced continuations to drain all remaining calls and then stop
    for (let i = 0; i < 40 && !exportedCallIds.includes('call_cont_04'); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(exportedCallIds.includes('call_cont_02'));
    assert.ok(exportedCallIds.includes('call_cont_03'));
    assert.ok(exportedCallIds.includes('call_cont_04'));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(exporter._flushTimer, null);

    // 4. Non-retryable 4xx drop with remaining calls schedules continuation and exports next call
    failBatchCallId = 'call_cont_05_bad';
    await collector.recordModelCallsAsync(
      [
        {
          callId: 'call_cont_05_bad',
          cascadeId: 'sess_cont',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 6000,
          inputTokens: 100,
          outputTokens: 30,
          durationMs: 250
        },
        {
          callId: 'call_cont_06_good',
          cascadeId: 'sess_cont',
          model: 'gemini-2.5-pro',
          status: 'final',
          outcomeStatus: 'success',
          timestampMs: baseTs + 7000,
          inputTokens: 100,
          outputTokens: 30,
          durationMs: 250
        }
      ],
      { agDir: tmpDir, disableOtlpExport: true }
    );

    const dropFlush = await exporter.flushPendingCalls({
      agDir: tmpDir,
      ledgerJsonPath: ledgerPath,
      env,
      storedConfig: { batchSize: 1 }
    });
    assert.equal(dropFlush.ok, false);
    assert.equal(dropFlush.statusCode, 400);
    assert.ok(exporter._flushTimer !== null);

    for (let i = 0; i < 40 && !exportedCallIds.includes('call_cont_06_good'); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(exportedCallIds.includes('call_cont_06_good'));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(exporter._flushTimer, null);
    exporter.resetForTest();
  } finally {
    await mockServer.close();
    cleanupTempDir(tmpDir);
  }
});

test('Direct read-only querySqliteLedgerPendingOtlpCallsSync on pre-upgrade DB includes NULL timestamp rows', () => {
  const tmpDir = createTempDir();
  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const sqlitePath = storage.getPricingLedgerSqlitePath(ledgerPath);
    const { DatabaseSync } = require('node:sqlite');

    const db = new DatabaseSync(sqlitePath);
    try {
      db.exec(`
        CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
        CREATE TABLE otlp_export_state (
          call_key TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'exported',
          exported_at_ms INTEGER NOT NULL,
          rejected_count INTEGER NOT NULL DEFAULT 0
        );
      `);
      db.prepare('INSERT INTO ledger_meta (key, value) VALUES (?, ?)').run('schema_version', '1');
      db.prepare('INSERT INTO ledger_meta (key, value) VALUES (?, ?)').run(
        'otlp_export_state_seeded_v1',
        '1'
      );
      const payload = JSON.stringify({
        callId: 'call_pre_null',
        cascadeId: 'sess_pre',
        model: 'gemini-2.5-pro',
        status: 'final',
        outcomeStatus: 'success',
        inputTokens: 100,
        outputTokens: 40,
        durationMs: 200
      });
      db.prepare(
        `INSERT INTO calls (call_key, response_id, cascade_id_lower, step_index, source, account_scope_key, date, timestamp, model_exact_id, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'call_pre_null',
        '',
        'sess_pre',
        0,
        'desktop',
        null,
        '',
        null,
        'gemini-2.5-pro',
        payload
      );
    } finally {
      db.close();
    }

    // Direct read-only queries BEFORE ensureSqliteOtlpExportStateInitializedSync must not drop NULL timestamp rows
    const q1 = storage.querySqliteLedgerPendingOtlpCallsSync(
      ledgerPath,
      { limit: 10, afterCursor: { lastTimestamp: 0, lastCallKey: '' } },
      { agDir: tmpDir }
    );
    assert.equal(q1.ok, true);
    assert.deepEqual(
      q1.rows.map((r) => r.callKey),
      ['call_pre_null']
    );

    const q2 = storage.querySqliteLedgerPendingOtlpCallsSync(
      ledgerPath,
      { limit: 10, afterCursor: null },
      { agDir: tmpDir }
    );
    assert.equal(q2.ok, true);
    assert.deepEqual(
      q2.rows.map((r) => r.callKey),
      ['call_pre_null']
    );
  } finally {
    cleanupTempDir(tmpDir);
  }
});

test('Write-path rewind tracker handles writeSqliteLedgerAllSync, syncExternalJsonIntoSqliteDb, ensureSqliteLedgerMigratedSync, and UTF-8 cursor order', () => {
  const tmpDir = createTempDir();
  try {
    const ledgerPath = path.join(tmpDir, 'pricing_ledger_v1.json');
    const baseTs = 1736400000000;
    const makeRec = (callId, ts) => ({
      callId,
      cascadeId: 'sess_rw',
      model: 'gemini-2.5-pro',
      status: 'final',
      outcomeStatus: 'success',
      timestampMs: ts,
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 300
    });

    // Seed initial DB and set high-water cursor at baseTs + 20000
    const initWrite = storage.writeSqliteLedgerAllSync(
      ledgerPath,
      {
        version: '1.0.0',
        updatedAt: new Date(baseTs + 20000).toISOString(),
        calls: {
          call_rw_20: makeRec('call_rw_20', baseTs + 20000)
        }
      },
      { agDir: tmpDir }
    );
    assert.equal(initWrite.ok, true);
    assert.equal(
      storage.markSqliteOtlpCallsExportedSync(
        ledgerPath,
        [{ callKey: 'call_rw_20', status: 'exported', exportedAtMs: baseTs + 21000 }],
        { agDir: tmpDir }
      ).ok,
      true
    );
    const adv1 = storage.advanceSqliteOtlpScanHighWaterSync(
      ledgerPath,
      { lastTimestamp: baseTs + 20000, lastCallKey: 'call_rw_20' },
      null,
      { agDir: tmpDir }
    );
    assert.equal(adv1.ok, true);
    assert.equal(adv1.advanced, true);

    // 1. writeSqliteLedgerAllSync with an unexported earlier call must rewind high-water
    const writeAllRes = storage.writeSqliteLedgerAllSync(
      ledgerPath,
      {
        version: '1.0.0',
        updatedAt: new Date(baseTs + 22000).toISOString(),
        calls: {
          call_rw_05: makeRec('call_rw_05', baseTs + 5000),
          call_rw_20: makeRec('call_rw_20', baseTs + 20000)
        }
      },
      { agDir: tmpDir }
    );
    assert.equal(writeAllRes.ok, true);
    const hwAfterWriteAll = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir });
    assert.deepEqual(hwAfterWriteAll.cursor, { lastTimestamp: baseTs + 5000 - 1, lastCallKey: '' });

    // Restore high-water to baseTs + 20000
    assert.equal(
      storage.markSqliteOtlpCallsExportedSync(
        ledgerPath,
        [{ callKey: 'call_rw_05', status: 'exported', exportedAtMs: baseTs + 22000 }],
        { agDir: tmpDir }
      ).ok,
      true
    );
    assert.equal(
      storage.advanceSqliteOtlpScanHighWaterSync(
        ledgerPath,
        { lastTimestamp: baseTs + 20000, lastCallKey: 'call_rw_20' },
        hwAfterWriteAll.cursor,
        { agDir: tmpDir }
      ).advanced,
      true
    );

    // 2. syncExternalJsonIntoSqliteDb (triggered via ensureSqliteLedgerMigratedSync when external JSON changes) must rewind
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: '1.0.0',
        updatedAt: new Date(baseTs + 23000).toISOString(),
        calls: {
          call_rw_03_ext: makeRec('call_rw_03_ext', baseTs + 3000),
          call_rw_20: makeRec('call_rw_20', baseTs + 20000)
        }
      }),
      'utf8'
    );
    const extSyncRes = storage.ensureSqliteLedgerMigratedSync(ledgerPath, {
      agDir: tmpDir,
      force: true,
      readOnly: false
    });
    assert.equal(extSyncRes.ok, true);
    assert.equal(extSyncRes.syncedExternalJson, true);
    const hwAfterExtSync = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir });
    assert.deepEqual(hwAfterExtSync.cursor, { lastTimestamp: baseTs + 3000 - 1, lastCallKey: '' });

    // 3. ensureSqliteLedgerMigratedSync initial migration (when schema_version != '1' but high-water exists) must rewind
    const migDir = createTempDir();
    try {
      const migLedgerPath = path.join(migDir, 'pricing_ledger_v1.json');
      const migSqlitePath = storage.getPricingLedgerSqlitePath(migLedgerPath);
      fs.writeFileSync(
        migLedgerPath,
        JSON.stringify({
          version: '1.0.0',
          updatedAt: new Date(baseTs + 24000).toISOString(),
          calls: {
            call_mig_01: makeRec('call_mig_01', baseTs + 4000)
          }
        }),
        'utf8'
      );
      const { DatabaseSync } = require('node:sqlite');
      const preDb = new DatabaseSync(migSqlitePath);
      try {
        preDb.exec(`
          CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT INTO ledger_meta (key, value) VALUES ('otlp_scan_high_water_v1', '${JSON.stringify(
            {
              lastTimestamp: baseTs + 20000,
              lastCallKey: 'call_mig_99'
            }
          )}');
        `);
      } finally {
        preDb.close();
      }
      const migRes = storage.ensureSqliteLedgerMigratedSync(migLedgerPath, {
        agDir: migDir,
        force: true,
        readOnly: false
      });
      assert.equal(migRes.ok, true);
      assert.equal(migRes.migrated, true);
      const hwAfterMig = storage.readSqliteOtlpScanHighWaterSync(migLedgerPath, { agDir: migDir });
      assert.deepEqual(hwAfterMig.cursor, { lastTimestamp: baseTs + 4000 - 1, lastCallKey: '' });
    } finally {
      cleanupTempDir(migDir);
    }

    // 4. UTF-8 byte-order parity with SQLite BINARY for supplementary chars (U+1F600 > U+E000 in UTF-8, opposite in UTF-16)
    const utf8Ts = baseTs + 30000;
    const highKey = 'call_\u{1F600}'; // UTF-8 starts with 0xF0
    const lowerKey = 'call_\uE000'; // UTF-8 starts with 0xEE (< 0xF0 in SQLite BINARY, > 0xD83D in JS UTF-16)
    assert.equal(
      storage.upsertSqliteLedgerCallsSync(
        ledgerPath,
        { upserts: [{ key: highKey, value: makeRec(highKey, utf8Ts) }] },
        { agDir: tmpDir }
      ).ok,
      true
    );
    assert.equal(
      storage.markSqliteOtlpCallsExportedSync(
        ledgerPath,
        [{ callKey: highKey, status: 'exported', exportedAtMs: utf8Ts + 1000 }],
        { agDir: tmpDir }
      ).ok,
      true
    );
    const currentHw = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir }).cursor;
    assert.equal(
      storage.advanceSqliteOtlpScanHighWaterSync(
        ledgerPath,
        { lastTimestamp: utf8Ts, lastCallKey: highKey },
        currentHw,
        { agDir: tmpDir }
      ).advanced,
      true
    );

    // Inserting lowerKey at same utf8Ts is < highKey in SQLite UTF-8 BINARY order, so it MUST rewind!
    assert.equal(
      storage.upsertSqliteLedgerCallsSync(
        ledgerPath,
        { upserts: [{ key: lowerKey, value: makeRec(lowerKey, utf8Ts) }] },
        { agDir: tmpDir }
      ).ok,
      true
    );
    const hwAfterUtf8 = storage.readSqliteOtlpScanHighWaterSync(ledgerPath, { agDir: tmpDir });
    assert.deepEqual(hwAfterUtf8.cursor, { lastTimestamp: utf8Ts - 1, lastCallKey: '' });
  } finally {
    cleanupTempDir(tmpDir);
  }
});
