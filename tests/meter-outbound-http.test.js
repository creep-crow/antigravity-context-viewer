'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { URL } = require('node:url');

const outbound = require('../lib/meter-outbound-http');
const webhook = require('../lib/meter-webhook');
const otlp = require('../lib/meter-otlp-exporter');
const configSync = require('../lib/meter-config-sync');
const runtimeManifest = require('../lib/runtime-manifest');

test('meter-outbound-http: runtime manifest includes meter-outbound-http.js across all targets', () => {
  assert.equal(runtimeManifest.CORE_SHARED_RUNTIME_FILES.includes('meter-outbound-http.js'), true);
  assert.equal(runtimeManifest.INSTALL_ADDITIONS.includes('meter-outbound-http.js'), true);
  assert.equal(runtimeManifest.RESTORE_ADDITIONS.includes('meter-outbound-http.js'), true);
  assert.equal(runtimeManifest.LIVE_RUNTIME_FILES.includes('meter-outbound-http.js'), true);
  assert.equal(runtimeManifest.NATIVE_PLUGIN_FILES.includes('meter-outbound-http.js'), true);
  assert.equal(runtimeManifest.COMMON_FILES.includes('meter-outbound-http.js'), true);
  assert.equal(runtimeManifest.VSCODE_RUNTIME_FILES.includes('meter-outbound-http.js'), true);
});

test('meter-outbound-http: isBlockedMetadataHostname blocks cloud metadata hosts and permits normal domains', () => {
  const blocked = [
    'metadata.google.internal',
    'sub.metadata.google.internal.',
    'METADATA.GOOG',
    'metadata.nic.google',
    'metadata.azure.internal',
    'metadata.azure.com',
    'metadata.azure.cn',
    'metadata.aws.internal',
    'instance-data',
    'instance-data.ec2.internal',
    'metadata',
    'metadata.internal',
    'metadata.tencentyun.com',
    'metadata.aliyun.com',
    'metadata.alicloud.com'
  ];
  for (const host of blocked) {
    assert.equal(
      outbound.isBlockedMetadataHostname(host),
      true,
      `expected metadata host to be blocked: ${host}`
    );
  }
  assert.equal(outbound.isBlockedMetadataHostname(''), false);
  assert.equal(outbound.isBlockedMetadataHostname('api.example.com'), false);
  assert.equal(outbound.isBlockedMetadataHostname('127.0.0.1'), false);
});

test('meter-outbound-http: parseIpv6AddressBytes parses compressed, full, and IPv4-embedded IPv6', () => {
  const loopback = outbound.parseIpv6AddressBytes('::1');
  assert.ok(loopback instanceof Uint8Array);
  assert.equal(loopback.length, 16);
  assert.equal(loopback[15], 1);
  assert.equal(
    loopback.slice(0, 15).every((b) => b === 0),
    true
  );

  const mapped = outbound.parseIpv6AddressBytes('::ffff:169.254.169.254');
  assert.ok(mapped instanceof Uint8Array);
  assert.deepEqual(Array.from(mapped.slice(10)), [0xff, 0xff, 169, 254, 169, 254]);

  assert.equal(outbound.parseIpv6AddressBytes('127.0.0.1'), null);
  assert.equal(outbound.parseIpv6AddressBytes('not-an-ip'), null);
});

test('meter-outbound-http: isBlockedSsrfIpAddress respects strictIpv4Loopback for webhook/OTLP vs WebDAV', () => {
  // Loopback disallowed
  assert.equal(outbound.isBlockedSsrfIpAddress('127.0.0.1', false), true);
  assert.equal(outbound.isBlockedSsrfIpAddress('127.0.0.2', false), true);
  assert.equal(outbound.isBlockedSsrfIpAddress('::1', false), true);

  // Strict IPv4 loopback (default true: webhook / OTLP)
  assert.equal(
    outbound.isBlockedSsrfIpAddress('127.0.0.1', true, { strictIpv4Loopback: true }),
    false
  );
  assert.equal(
    outbound.isBlockedSsrfIpAddress('127.0.0.2', true, { strictIpv4Loopback: true }),
    true
  );
  assert.equal(
    outbound.isBlockedSsrfIpAddress('::ffff:127.0.0.2', true, { strictIpv4Loopback: true }),
    true
  );
  assert.equal(webhook.isBlockedTargetIpAddress('127.0.0.1', true), false);
  assert.equal(webhook.isBlockedTargetIpAddress('127.0.0.2', true), true);

  // Non-strict IPv4 loopback (WebDAV config sync allows 127.0.0.0/8)
  assert.equal(
    outbound.isBlockedSsrfIpAddress('127.0.0.1', true, { strictIpv4Loopback: false }),
    false
  );
  assert.equal(
    outbound.isBlockedSsrfIpAddress('127.0.0.2', true, { strictIpv4Loopback: false }),
    false
  );
  assert.equal(
    outbound.isBlockedSsrfIpAddress('::ffff:127.0.0.2', true, { strictIpv4Loopback: false }),
    false
  );
  assert.equal(configSync.isBlockedWebDavSsrfIp('127.0.0.2', true), false);

  // Metadata, link-local, multicast, unspecified, zone IDs always blocked
  for (const ip of [
    '0.0.0.0',
    '169.254.169.254',
    '100.100.100.200',
    '224.0.0.1',
    'fd00:ec2::254',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    '64:ff9b::169.254.169.254',
    '::ffff:0.0.0.1',
    'fe80::1%eth0'
  ]) {
    assert.equal(outbound.isBlockedSsrfIpAddress(ip, true), true, `should block ${ip}`);
    assert.equal(
      outbound.isBlockedSsrfIpAddress(ip, true, { strictIpv4Loopback: false }),
      true,
      `should block ${ip} even with strictIpv4Loopback=false`
    );
  }

  // Public IPs allowed
  assert.equal(outbound.isBlockedSsrfIpAddress('93.184.216.34', false), false);
  assert.equal(outbound.isBlockedSsrfIpAddress('2606:4700:4700::1111', false), false);
});

test('meter-outbound-http: precheckOutboundDnsSsrf handles callback, Promise, timeout, and fail-closed/open modes', async () => {
  const metaRes = await outbound.precheckOutboundDnsSsrf('metadata.google.internal', false);
  assert.equal(metaRes.ok, false);
  assert.equal(metaRes.reason, 'metadata_hostname');

  const cbBlocked = await outbound.precheckOutboundDnsSsrf('evil.example.test', false, {
    lookupFn: (_host, _opts, cb) => cb(null, [{ address: '169.254.169.254', family: 4 }])
  });
  assert.equal(cbBlocked.ok, false);
  assert.equal(cbBlocked.reason, 'blocked_dns_ip');

  const promiseAllowed = await outbound.precheckOutboundDnsSsrf('ok.example.test', false, {
    lookupFn: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }])
  });
  assert.equal(promiseAllowed.ok, true);
  assert.deepEqual(promiseAllowed.addresses, ['93.184.216.34']);

  const failClosedErr = await outbound.precheckOutboundDnsSsrf('err.example.test', false, {
    lookupFn: (_host, _opts, cb) => cb(new Error('ENOTFOUND')),
    failClosedOnLookupError: true
  });
  assert.equal(failClosedErr.ok, false);
  assert.equal(failClosedErr.reason, 'lookup_failed');

  const failOpenErr = await outbound.precheckOutboundDnsSsrf('err.example.test', false, {
    lookupFn: (_host, _opts, cb) => cb(new Error('ENOTFOUND')),
    failClosedOnLookupError: false
  });
  assert.equal(failOpenErr.ok, true);
  assert.equal(failOpenErr.reason, 'lookup_failed');

  const failClosedEmpty = await outbound.precheckOutboundDnsSsrf('empty.example.test', false, {
    lookupFn: (_host, _opts, cb) => cb(null, []),
    failClosedOnLookupError: true
  });
  assert.equal(failClosedEmpty.ok, false);
  assert.equal(failClosedEmpty.reason, 'no_addresses');

  let slowTimer = null;
  const failClosedTimeout = await outbound.precheckOutboundDnsSsrf('slow.example.test', false, {
    lookupFn: (_host, _opts, cb) => {
      slowTimer = setTimeout(() => cb(null, []), 500);
    },
    timeoutMs: 30,
    maxTimeoutMs: 50,
    failClosedOnLookupError: true
  });
  if (slowTimer) clearTimeout(slowTimer);
  assert.equal(failClosedTimeout.ok, false);
  assert.equal(failClosedTimeout.reason, 'timeout');
});

test('meter-outbound-http: destroySocketSafe attaches error handler and destroys active socket safely', () => {
  const sock = new EventEmitter();
  sock.destroyed = false;
  let destroyCalls = 0;
  sock.destroy = () => {
    destroyCalls += 1;
    sock.destroyed = true;
    sock.emit('error', new Error('ignore me'));
  };

  outbound.destroySocketSafe(sock);
  assert.equal(destroyCalls, 1);

  // Already destroyed socket is a no-op
  outbound.destroySocketSafe(sock);
  assert.equal(destroyCalls, 1);
  outbound.destroySocketSafe(null);
});

test('meter-outbound-http: resolveOutboundProxyRoute handles loopback bypass, NO_PROXY, invalid proxy, and valid proxy', async () => {
  const mockProxyMod = {
    isLoopbackHost: (h) => h === '127.0.0.1' || h === 'localhost',
    resolveEffectiveProxyForRequest: ({ proxyUrl }) =>
      proxyUrl
        ? {
            enabled: true,
            httpProxy: proxyUrl,
            noProxy: 'bypass.local',
            proxySource: 'explicit_proxy',
            strict: true
          }
        : { enabled: false, httpProxy: null, noProxy: '', proxySource: 'direct', strict: false },
    matchesNoProxy: (host, list) => String(list || '').includes(host),
    parseAndValidateProxyUrl: (url) =>
      url === 'http://127.0.0.1:7890'
        ? { ok: true, scheme: 'http', host: '127.0.0.1', port: 7890 }
        : { ok: false, error: 'Invalid proxy URL' }
  };

  const loopbackRoute = await outbound.resolveOutboundProxyRoute(
    '127.0.0.1',
    true,
    Date.now() + 5000,
    { _proxyMod: mockProxyMod, proxyUrl: 'http://127.0.0.1:7890' }
  );
  assert.equal(loopbackRoute.useTunnel, false);

  const bypassedRoute = await outbound.resolveOutboundProxyRoute(
    'bypass.local',
    false,
    Date.now() + 5000,
    { _proxyMod: mockProxyMod, proxyUrl: 'http://127.0.0.1:7890' }
  );
  assert.equal(bypassedRoute.useTunnel, false);
  assert.equal(bypassedRoute.bypassed, true);

  const invalidRoute = await outbound.resolveOutboundProxyRoute(
    'api.example.com',
    false,
    Date.now() + 5000,
    { _proxyMod: mockProxyMod, proxyUrl: 'bad://proxy' }
  );
  assert.equal(invalidRoute.useTunnel, false);
  assert.equal(invalidRoute.strict, true);
  assert.equal(invalidRoute.invalidProxyError, 'Invalid proxy URL');

  const validRoute = await outbound.resolveOutboundProxyRoute(
    'api.example.com',
    false,
    Date.now() + 5000,
    { _proxyMod: mockProxyMod, proxyUrl: 'http://127.0.0.1:7890' }
  );
  assert.equal(validRoute.useTunnel, true);
  assert.equal(validRoute.strict, true);
  assert.equal(validRoute.parsedProxy.port, 7890);
});

test('meter-outbound-http: postOutboundJson handles gzip decoding, partial-success hook, and retryable status', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/gzip-partial') {
      const payload = zlib.gzipSync(
        Buffer.from(
          JSON.stringify({
            partialSuccess: { rejectedSpans: 2, errorMessage: 'dropped spans' }
          })
        )
      );
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip'
      });
      res.end(payload);
      return;
    }
    if (req.url === '/status-408') {
      res.writeHead(408, { 'Content-Type': 'text/plain' });
      res.end('request timeout');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const gzipRes = await outbound.postOutboundJson(
    new URL(`http://127.0.0.1:${port}/gzip-partial`),
    true,
    { 'Content-Type': 'application/json' },
    Buffer.from('{}'),
    3000,
    {
      useProxy: false,
      maxBodyCaptureBytes: 16384,
      gunzipResponse: true,
      parsePartialSuccess: otlp.parseOtlpPartialSuccess
    }
  );
  assert.equal(gzipRes.ok, false);
  assert.equal(gzipRes.code, 'partial_success');
  assert.equal(gzipRes.statusCode, 200);
  assert.equal(gzipRes.partialSuccess.rejectedSpans, 2);

  const status408Otlp = await otlp.postSingleOtlpJson(
    new URL(`http://127.0.0.1:${port}/status-408`),
    true,
    { 'Content-Type': 'application/json' },
    Buffer.from('{}'),
    3000,
    { useProxy: false }
  );
  assert.equal(status408Otlp.ok, false);
  assert.equal(status408Otlp.code, 'http_status');
  assert.equal(status408Otlp.retryable, true);

  const status408Default = await outbound.postOutboundJson(
    new URL(`http://127.0.0.1:${port}/status-408`),
    true,
    { 'Content-Type': 'application/json' },
    '{}',
    3000,
    { useProxy: false }
  );
  assert.equal(status408Default.ok, false);
  assert.equal(status408Default.retryable, false);
});
