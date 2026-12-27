'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  createRedactionStats,
  redactText,
  redactTranscriptValue
} = require('../lib/meter-redaction');
const { exportSessionTranscriptAsync } = require('../lib/meter-session-export');
const { batchExportSessions } = require('../lib/meter-session-batch');
const runtimeManifest = require('../lib/runtime-manifest');

function buildSampleSecrets() {
  const ya29 = ['ya29', 'a0AfH6SM_sample_oauth_token_987654'].join('.');
  const refresh = ['1/', '/0gSampleRefreshToken_ABCDEF123456'].join('');
  const gocspx = ['GOCSPX', 'SampleClientSecret_98765'].join('-');
  const skKey = ['sk', 'proj', 'SampleOpenAiKey1234567890'].join('-');
  const ghpKey = ['ghp', 'SampleGitHubToken1234567890'].join('_');
  const aizaKey = ['AIza', 'SySampleGoogleApiKey12345678'].join('');
  const jwt = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkRldiJ9',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  ].join('.');
  const bearerVal = 'OpaqueBearerTokenValue987654';
  const basicVal = 'dXNlcjpwYXNzMTIzNDU2';
  const privateKey = [
    ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
    'MIIEowIBAAKCAQEAsampleBodyLine1234567890',
    ['-----END', 'RSA PRIVATE KEY-----'].join(' ')
  ].join('\n');
  const email = ['alice.dev', 'example.org'].join('@');
  const posixPath = ['/Users', 'alice', 'projects', 'secret-app', 'config.env'].join('/');
  const winPath = ['C:', 'Users', 'alice', 'Desktop', 'creds.txt'].join('\\');

  return {
    ya29,
    refresh,
    gocspx,
    skKey,
    ghpKey,
    aizaKey,
    jwt,
    bearerVal,
    basicVal,
    privateKey,
    email,
    posixPath,
    winPath
  };
}

function writeSecretTranscriptFixture(tmpDir, cid, secrets) {
  const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');

  const lines = [
    {
      role: 'user',
      createdAt: '2026-05-01T10:00:00.000Z',
      text: [
        `Debug OAuth with ${secrets.ya29} and ${secrets.refresh}`,
        `Contact ${secrets.email} at ${secrets.posixPath}`,
        '```bash',
        `curl -H "Authorization: Bearer ${secrets.bearerVal}" "https://api.example.test/v1?api_key=querySecretVal99" --token cliFlagSecret88`,
        '```'
      ].join('\n'),
      attachments: [
        {
          kind: 'file',
          name: 'creds.txt',
          path: secrets.winPath
        }
      ]
    },
    {
      role: 'assistant',
      createdAt: '2026-05-01T10:00:05.000Z',
      model: 'gemini-2.5-pro',
      thinking: `Inspecting client secret ${secrets.gocspx} and JWT ${secrets.jwt}`,
      toolCalls: [
        {
          name: 'run_command',
          args: {
            command: `OPENAI_API_KEY="${secrets.skKey}" node test.js`,
            max_tokens: 4096,
            client_secret: 'inlineSecretVal77'
          }
        }
      ],
      toolOutputs: [
        {
          output: `GitHub=${secrets.ghpKey}\nGoogle=${secrets.aizaKey}\nBasic ${secrets.basicVal}\n${secrets.privateKey}`
        }
      ],
      text: `Done! Replaced ${secrets.skKey} and kept formatting:\n\n## Summary\n\n- Check \`max_tokens: 4096\``,
      compactionSummary: `Compacted session containing ${secrets.ya29}`,
      error: `Auth failed for Bearer ${secrets.bearerVal}`
    }
  ];

  // Use native Antigravity transcript step format recognized by parseTranscriptForExportAsync
  const nativeSteps = [
    {
      step_index: 1,
      type: 'USER_INPUT',
      created_at: '2026-05-01T10:00:00.000Z',
      content: `<USER_REQUEST>\n${lines[0].text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n${secrets.winPath}\n</ADDITIONAL_METADATA>`
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-05-01T10:00:05.000Z',
      model: 'gemini-2.5-pro',
      thinking: lines[1].thinking,
      tool_calls: [
        {
          name: 'run_command',
          args: lines[1].toolCalls[0].args
        }
      ],
      content: lines[1].text
    },
    {
      step_index: 3,
      type: 'GENERIC',
      created_at: '2026-05-01T10:00:06.000Z',
      content: lines[1].toolOutputs[0].output
    },
    {
      step_index: 4,
      type: 'COMPACTION_SUMMARY',
      created_at: '2026-05-01T10:00:07.000Z',
      content: lines[1].compactionSummary
    },
    {
      step_index: 5,
      type: 'ERROR_MESSAGE',
      created_at: '2026-05-01T10:00:08.000Z',
      content: lines[1].error
    }
  ];

  const rawJsonl = `${nativeSteps.map((s) => JSON.stringify(s)).join('\n')}\n`;
  fs.writeFileSync(transcriptPath, rawJsonl, 'utf8');
  return { transcriptPath, rawJsonl };
}

test('1. redactText redacts all credential categories while preserving Markdown, JSON, and LLM token metrics', () => {
  const s = buildSampleSecrets();
  const jsonPayload = JSON.stringify(
    {
      access_token: s.ya29,
      refresh_token: s.refresh,
      client_secret: s.gocspx,
      openai_key: s.skKey,
      github_token: s.ghpKey,
      google_key: s.aizaKey,
      jwt: s.jwt,
      auth: `Bearer ${s.bearerVal}`,
      basic: `Basic ${s.basicVal}`,
      custom_secret: 'mySuperSecretValue99',
      max_tokens: 4096,
      input_tokens: 1200,
      tokens: 500
    },
    null,
    2
  );

  const input = [
    '# Heading',
    '',
    '```json',
    jsonPayload,
    '```',
    '',
    `curl --api-key "cliSecret1234" "https://api.example.test/?token=urlSecret5678"`,
    s.privateKey,
    `Email: ${s.email}`,
    `Paths: ${s.posixPath} and ${s.winPath}`
  ].join('\n');

  const stats = createRedactionStats();
  const res = redactText(input, { redactSecrets: true, redactPiiAndPaths: false, stats });

  for (const secret of [
    s.ya29,
    s.refresh,
    s.gocspx,
    s.skKey,
    s.ghpKey,
    s.aizaKey,
    s.jwt,
    s.bearerVal,
    s.basicVal,
    'mySuperSecretValue99',
    'cliSecret1234',
    'urlSecret5678',
    'MIIEowIBAAKCAQEAsampleBodyLine1234567890'
  ]) {
    assert.equal(res.text.includes(secret), false, `Expected secret to be redacted: ${secret}`);
  }

  // Preserves structure, headings, code fences, valid JSON, and LLM token metrics
  assert.ok(res.text.startsWith('# Heading\n\n```json\n'));
  const fenceMatch = res.text.match(/```json\n([\s\S]*?)\n```/);
  assert.ok(fenceMatch, 'JSON code fence should remain intact');
  const parsedJson = JSON.parse(fenceMatch[1]);
  assert.equal(parsedJson.max_tokens, 4096);
  assert.equal(parsedJson.input_tokens, 1200);
  assert.equal(parsedJson.tokens, 500);
  assert.equal(parsedJson.access_token, '[REDACTED_TOKEN]');
  assert.equal(parsedJson.jwt, '[REDACTED_JWT]');
  assert.equal(parsedJson.openai_key, '[REDACTED_API_KEY]');
  assert.equal(parsedJson.custom_secret, '[REDACTED_SECRET]');

  // Emails and paths preserved when redactPiiAndPaths is false
  assert.ok(res.text.includes(s.email));
  assert.ok(res.text.includes(s.posixPath));
  assert.ok(res.text.includes(s.winPath));

  // Stats recorded
  assert.ok(stats.total >= 12);
  assert.ok(stats.categories.privateKeys >= 1);
  assert.ok(stats.categories.oauthTokens >= 3);
  assert.ok(stats.categories.jwts >= 1);
  assert.ok(stats.categories.apiKeys >= 3);
  assert.ok(stats.categories.authHeaders >= 2);
  assert.ok(stats.categories.cliFlags >= 1);
  assert.ok(stats.categories.querySecrets >= 1);
  assert.ok(stats.categories.envSecrets >= 1);

  // PII and paths masked when redactPiiAndPaths is true
  const piiStats = createRedactionStats();
  const piiRes = redactText(input, {
    redactSecrets: true,
    redactPiiAndPaths: true,
    stats: piiStats
  });
  assert.equal(piiRes.text.includes(s.email), false);
  assert.equal(piiRes.text.includes(s.posixPath), false);
  assert.equal(piiRes.text.includes(s.winPath), false);
  assert.ok(piiRes.text.includes('[REDACTED_EMAIL]'));
  assert.ok(piiRes.text.includes('[REDACTED_PATH]'));
  assert.equal(piiStats.categories.emails, 1);
  assert.equal(piiStats.categories.paths, 2);

  // Verbatim passthrough when both disabled
  const rawRes = redactText(input, { redactSecrets: false, redactPiiAndPaths: false });
  assert.equal(rawRes.text, input);
  assert.equal(rawRes.stats.total, 0);
});

test('2. exportSessionTranscriptAsync redacts Markdown, HTML, PDF print-HTML, and Copy Markdown by default without touching transcript.jsonl', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-redact-export-'));
  try {
    const cid = 'redact-session-01';
    const secrets = buildSampleSecrets();
    const { transcriptPath, rawJsonl } = writeSecretTranscriptFixture(tmpDir, cid, secrets);

    const commonPayload = {
      conversationId: cid,
      sessionTitle: `Debug ${secrets.ya29}`,
      includeThinking: true,
      includeTools: true,
      returnContent: true
    };

    const mdRes = await exportSessionTranscriptAsync(
      { ...commonPayload, format: 'md' },
      { appDataDir: tmpDir }
    );
    const htmlRes = await exportSessionTranscriptAsync(
      { ...commonPayload, format: 'html' },
      { appDataDir: tmpDir }
    );
    const pdfPrintRes = await exportSessionTranscriptAsync(
      { ...commonPayload, format: 'pdf' },
      { appDataDir: tmpDir }
    );
    const copyMdRes = await exportSessionTranscriptAsync(
      { ...commonPayload, format: 'md', useSaveDialog: false, returnContent: true },
      { appDataDir: tmpDir }
    );

    for (const [label, res, body] of [
      ['md', mdRes, mdRes.content],
      ['html', htmlRes, htmlRes.content],
      ['pdf-print', pdfPrintRes, pdfPrintRes.printHtml],
      ['copy-md', copyMdRes, copyMdRes.content]
    ]) {
      assert.equal(res.ok, true, `${label} export should succeed`);
      assert.ok(
        res.redactionStats && res.redactionStats.total > 0,
        `${label} should report redactionStats`
      );
      assert.equal(res.title.includes(secrets.ya29), false, `${label} title should be redacted`);
      for (const sec of [
        secrets.ya29,
        secrets.refresh,
        secrets.gocspx,
        secrets.skKey,
        secrets.ghpKey,
        secrets.aizaKey,
        secrets.jwt,
        secrets.bearerVal,
        secrets.basicVal,
        'querySecretVal99',
        'cliFlagSecret88',
        'inlineSecretVal77'
      ]) {
        assert.equal(body.includes(sec), false, `${label} should redact ${sec}`);
      }
      // Emails & paths remain unmasked when redactPiiAndPaths is default (false)
      assert.ok(
        body.includes(secrets.email),
        `${label} should keep email when redactPiiAndPaths is false`
      );
    }

    // With redactPiiAndPaths: true, emails and attachment/local paths are also masked
    const piiMdRes = await exportSessionTranscriptAsync(
      { ...commonPayload, format: 'md', redactPiiAndPaths: true },
      { appDataDir: tmpDir }
    );
    assert.equal(piiMdRes.content.includes(secrets.email), false);
    assert.equal(piiMdRes.content.includes(secrets.posixPath), false);
    assert.equal(piiMdRes.content.includes(secrets.winPath), false);
    assert.ok(piiMdRes.redactionStats.categories.emails >= 1);
    assert.ok(piiMdRes.redactionStats.categories.paths >= 1);

    // With redactSecrets: false, original secrets are exported verbatim
    const rawMdRes = await exportSessionTranscriptAsync(
      { ...commonPayload, format: 'md', redactSecrets: false, redactPiiAndPaths: false },
      { appDataDir: tmpDir }
    );
    assert.equal(rawMdRes.redactionStats.total, 0);
    assert.ok(rawMdRes.content.includes(secrets.ya29));
    assert.ok(rawMdRes.content.includes(secrets.skKey));
    assert.ok(rawMdRes.content.includes(secrets.ghpKey));
    assert.ok(rawMdRes.content.includes(secrets.jwt));

    // Source transcript.jsonl on disk is never modified
    assert.equal(fs.readFileSync(transcriptPath, 'utf8'), rawJsonl);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. batchExportSessions supports default-on redaction and opt-out across md, html, and json formats', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-redact-batch-'));
  try {
    const cid = 'batch-redact-01';
    const secrets = buildSampleSecrets();
    writeSecretTranscriptFixture(tmpDir, cid, secrets);

    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const batchOpts = { appDataDirs: [tmpDir], stateDir };

    for (const format of ['md', 'html', 'json']) {
      const redactedRes = await batchExportSessions(
        {
          sessionIds: [cid],
          format,
          includeThinking: true,
          includeTools: true,
          returnContent: true
        },
        batchOpts
      );
      assert.equal(redactedRes.ok, true, `batch ${format} should succeed`);
      assert.ok(redactedRes.redactionStats && redactedRes.redactionStats.total > 0);
      assert.equal(
        redactedRes.content.includes(secrets.ya29),
        false,
        `batch ${format} should redact ya29`
      );
      assert.equal(
        redactedRes.content.includes(secrets.skKey),
        false,
        `batch ${format} should redact sk-*`
      );
      assert.equal(
        redactedRes.content.includes(secrets.ghpKey),
        false,
        `batch ${format} should redact ghp_*`
      );

      const unredactedRes = await batchExportSessions(
        {
          sessionIds: [cid],
          format,
          includeThinking: true,
          includeTools: true,
          redactSecrets: false,
          returnContent: true
        },
        batchOpts
      );
      assert.equal(unredactedRes.ok, true);
      assert.equal(unredactedRes.redactionStats.total, 0);
      assert.ok(
        unredactedRes.content.includes(secrets.ya29),
        `batch ${format} unredacted should preserve ya29`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Share & Export modal defaults redactSecrets ON, redactPiiAndPaths OFF, passes options, and shows redacted count in status banner', async () => {
  const code = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'session-export.js'),
    'utf8'
  );

  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.id = '';
      this.className = '';
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this.textContent = '';
      this._innerHTML = '';
      this.isConnected = true;
      this.classList = {
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = Array.from(set).join(' ');
        },
        toggle: (cls, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          const has = set.has(cls);
          const next = force === undefined ? !has : Boolean(force);
          if (next) set.add(cls);
          else set.delete(cls);
          this.className = Array.from(set).join(' ');
          return next;
        }
      };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') this.id = String(v);
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      this.isConnected = false;
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      }
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    async trigger(ev, eventObj = {}) {
      for (const fn of this.listeners.get(ev) || []) {
        await fn(eventObj);
      }
    }
    set innerHTML(html) {
      this._innerHTML = String(html || '');
      this._elementsById = new Map();
      const tagRe = /<(input|button|div|span|label)\b([^>]*)>/gi;
      let match;
      while ((match = tagRe.exec(this._innerHTML))) {
        const tag = match[1];
        const attrs = match[2];
        const idMatch = /\bid="([^"]+)"/i.exec(attrs);
        if (idMatch) {
          const el = new MiniElement(tag);
          el.id = idMatch[1];
          if (/\bchecked\b/i.test(attrs)) el.checked = true;
          if (/\bhidden\b/i.test(attrs)) el.hidden = true;
          if (/\bdisabled\b/i.test(attrs)) el.disabled = true;
          const valMatch = /\bvalue="([^"]*)"/i.exec(attrs);
          if (valMatch) el.value = valMatch[1];
          this._elementsById.set(el.id, el);
        }
      }
    }
    get innerHTML() {
      return this._innerHTML;
    }
    querySelector(sel) {
      if (sel.startsWith('#')) {
        const id = sel.slice(1);
        if (this._elementsById && this._elementsById.has(id)) return this._elementsById.get(id);
        for (const ch of this.children) {
          const found = ch.querySelector(sel);
          if (found) return found;
        }
      }
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }

  const body = new MiniElement('body');
  const copiedTexts = [];
  const doc = {
    body,
    documentElement: new MiniElement('html'),
    head: new MiniElement('head'),
    createElement: (tag) => new MiniElement(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  const win = {
    document: doc,
    navigator: {
      clipboard: {
        writeText: async (txt) => {
          copiedTexts.push(txt);
        }
      }
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    addEventListener: () => {},
    removeEventListener: () => {}
  };

  const sandbox = { window: win, document: doc, globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);

  const exportCalls = [];
  const controller = sandbox.AGSessionExport.createSessionExportController({
    win,
    doc,
    lang: 'en',
    theme: 'dark',
    getSessionId: () => 'session-modal-test',
    getSessionTitle: () => 'Debug OAuth token refresh flow',
    runExport: async (payload) => {
      exportCalls.push(payload);
      if (payload.returnContent) {
        return {
          ok: true,
          content: '# Redacted markdown',
          redactionStats: { total: 1, categories: { emails: 1 } }
        };
      }
      return {
        ok: true,
        savedPath: '/tmp/exported.pdf',
        redactionStats: { total: 4, categories: { oauthTokens: 2, apiKeys: 1, paths: 1 } }
      };
    }
  });

  controller.openExportModal({ sessionId: 'session-modal-test' });
  const modalHost = body.children.find((c) => c.id === 'ag-session-export-modal-host');
  assert.ok(modalHost, 'Modal host should be mounted');

  const chkSecrets = modalHost.querySelector('#ag-se-chk-redact-secrets');
  const chkPii = modalHost.querySelector('#ag-se-chk-redact-pii');
  const statusEl = modalHost.querySelector('#ag-se-status');
  const submitBtn = modalHost.querySelector('#ag-se-submit');
  const copyMdBtn = modalHost.querySelector('#ag-se-copy-md');

  assert.equal(chkSecrets.checked, true, 'Secret redaction switch must be ON by default');
  assert.equal(chkPii.checked, false, 'Emails and local paths checkbox must be OFF by default');

  // 1. Default export sends redactSecrets: true, redactPiiAndPaths: false and reports count
  await submitBtn.trigger('click');
  assert.equal(exportCalls[0].redactSecrets, true);
  assert.equal(exportCalls[0].redactPiiAndPaths, false);
  assert.ok(
    statusEl.textContent.includes('4 sensitive items redacted'),
    `Status should include accurate redacted count, got: ${statusEl.textContent}`
  );
  assert.equal(
    statusEl.textContent.includes('secrets redacted'),
    false,
    'English summary should not mislabel masked paths/emails as secrets'
  );

  // 2. Copy Markdown sends the same redaction settings and reports singular count accurately
  chkPii.checked = true;
  await copyMdBtn.trigger('click');
  assert.equal(exportCalls[1].format, 'md');
  assert.equal(exportCalls[1].redactSecrets, true);
  assert.equal(exportCalls[1].redactPiiAndPaths, true);
  assert.equal(copiedTexts[0], '# Redacted markdown');
  assert.ok(
    statusEl.textContent.includes('1 sensitive item redacted'),
    `Status should include singular redacted count, got: ${statusEl.textContent}`
  );

  // 3. Turning off secret redaction passes redactSecrets: false
  chkSecrets.checked = false;
  chkPii.checked = false;
  await submitBtn.trigger('click');
  assert.equal(exportCalls[2].redactSecrets, false);
  assert.equal(exportCalls[2].redactPiiAndPaths, false);

  controller.dispose();
});

test('5. redactText and redactTranscriptValue redact unprefixed secret keys and non-numeric token values while preserving numeric token counts and counters', () => {
  const passStats = createRedactionStats();
  const passRes = redactText('password=example-pass', { stats: passStats });
  assert.equal(passRes.text, 'password=[REDACTED_SECRET]');
  assert.equal(passStats.total, 1);
  assert.equal(passStats.categories.envSecrets, 1);

  const apiKeyStats = createRedactionStats();
  const apiKeyRes = redactText('API_KEY=example-key', { stats: apiKeyStats });
  assert.equal(apiKeyRes.text, 'API_KEY=[REDACTED_SECRET]');
  assert.equal(apiKeyStats.total, 1);
  assert.equal(apiKeyStats.categories.envSecrets, 1);

  const jsonInput = '{"token":"demovalue","secret":"demovalue","api_key":"demovalue"}';
  const jsonStats = createRedactionStats();
  const jsonRes = redactText(jsonInput, { stats: jsonStats });
  assert.deepEqual(JSON.parse(jsonRes.text), {
    token: '[REDACTED_SECRET]',
    secret: '[REDACTED_SECRET]',
    api_key: '[REDACTED_SECRET]'
  });
  assert.equal(jsonStats.total, 3);
  assert.equal(jsonStats.categories.envSecrets, 3);

  // Unquoted token assignment and non-numeric tokens value are redacted
  const unquotedStats = createRedactionStats();
  const unquotedRes = redactText('token=demovalue\nsecret: my-demo-secret', {
    stats: unquotedStats
  });
  assert.equal(unquotedRes.text, 'token=[REDACTED_SECRET]\nsecret: [REDACTED_SECRET]');
  assert.equal(unquotedStats.total, 2);
  assert.equal(unquotedStats.categories.envSecrets, 2);

  // Numeric token counts remain untouched
  const numericInput = '{"token":42,"tokens":500,"max_tokens":4096,"input_tokens":1200}';
  const numericStats = createRedactionStats();
  const numericRes = redactText(numericInput, { stats: numericStats });
  assert.equal(numericRes.text, numericInput);
  assert.equal(numericStats.total, 0);

  // Structured object redaction also redacts secret keys with non-numeric string values
  const objStats = createRedactionStats();
  const objRes = redactTranscriptValue(
    {
      token: 'demovalue',
      secret: 'demovalue',
      api_key: 'demovalue',
      password: 'example-pass',
      tokens: 500,
      max_tokens: 4096
    },
    { redactSecrets: true, stats: objStats }
  );
  assert.deepEqual(objRes, {
    token: '[REDACTED_SECRET]',
    secret: '[REDACTED_SECRET]',
    api_key: '[REDACTED_SECRET]',
    password: '[REDACTED_SECRET]',
    tokens: 500,
    max_tokens: 4096
  });
  assert.equal(objStats.total, 4);
  assert.equal(objStats.categories.envSecrets, 4);
});

test('6. runtime-manifest registers meter-redaction.js and an installed copy assembled strictly from INSTALL_ADDITIONS loads export and batch modules', () => {
  assert.equal(runtimeManifest.CORE_SHARED_RUNTIME_FILES.includes('meter-redaction.js'), true);
  assert.equal(runtimeManifest.INSTALL_ADDITIONS.includes('meter-redaction.js'), true);
  assert.equal(runtimeManifest.RESTORE_ADDITIONS.includes('meter-redaction.js'), true);
  assert.equal(runtimeManifest.LIVE_RUNTIME_FILES.includes('meter-redaction.js'), true);
  assert.equal(runtimeManifest.NATIVE_PLUGIN_FILES.includes('meter-redaction.js'), true);
  assert.equal(runtimeManifest.COMMON_FILES.includes('meter-redaction.js'), true);
  assert.equal(runtimeManifest.VSCODE_RUNTIME_FILES.includes('meter-redaction.js'), true);

  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-install-manifest-'));
  const libDir = path.join(__dirname, '..', 'lib');
  try {
    for (const fileName of runtimeManifest.INSTALL_ADDITIONS) {
      fs.copyFileSync(path.join(libDir, fileName), path.join(installDir, fileName));
    }

    const installedExportPath = path.join(installDir, 'meter-session-export.js');
    const installedBatchPath = path.join(installDir, 'meter-session-batch.js');
    const installedExport = require(installedExportPath);
    const installedBatch = require(installedBatchPath);

    assert.equal(typeof installedExport.exportSessionTranscriptAsync, 'function');
    assert.equal(typeof installedExport.renderTranscriptMarkdown, 'function');
    assert.equal(typeof installedBatch.batchExportSessions, 'function');

    const stats = installedExport.renderTranscriptMarkdown(
      {
        title: 'API_KEY=example-key',
        totalTurns: 1,
        turns: [
          {
            turnNumber: 1,
            models: [],
            userText: 'password=example-pass',
            attachments: [],
            thinkingParts: [],
            toolEvents: [],
            assistantParts: [{ markdown: '{"token":"demovalue"}' }],
            compactionSummaries: [],
            errors: []
          }
        ]
      },
      { redactSecrets: true }
    );
    assert.equal(stats.includes('example-key'), false);
    assert.equal(stats.includes('example-pass'), false);
    assert.equal(stats.includes('demovalue'), false);
  } finally {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(installDir)) {
        delete require.cache[key];
      }
    }
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test('7. Batch dock export panel renders inline privacy toggles, forwards flags, disables during busy writes, refreshes locales in place, and formats redaction summaries', async () => {
  const batchUi = require(
    path.join(__dirname, '..', 'src', 'renderer', 'session-batch-manager.js')
  );

  function makeMockNode(tagName, doc) {
    const attrs = new Map();
    const listeners = new Map();
    let _text = '';
    const el = {
      nodeType: 1,
      tagName: String(tagName || 'DIV').toUpperCase(),
      ownerDocument: doc,
      parentElement: null,
      children: [],
      style: {},
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      title: '',
      type: '',
      className: '',
      id: '',
      isConnected: false,
      get textContent() {
        return this.children.length > 0 ? this.children.map((c) => c.textContent).join('') : _text;
      },
      set textContent(v) {
        _text = String(v ?? '');
        this.children = [];
      },
      set innerHTML(v) {
        _text = String(v || '').replace(/<[^>]+>/g, '');
        this.children = [];
      },
      setAttribute(k, v) {
        const sv = String(v);
        attrs.set(k, sv);
        if (k === 'id') this.id = sv;
        if (k === 'class') this.className = sv;
      },
      getAttribute(k) {
        if (k === 'id' && this.id) return this.id;
        if (k === 'class' && this.className) return this.className;
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        if (!child) return child;
        if (child.parentElement) child.parentElement.removeChild(child);
        child.parentElement = this;
        this.children.push(child);
        const setConn = (node, connected) => {
          node.isConnected = connected;
          for (const c of node.children || []) setConn(c, connected);
        };
        setConn(child, this.isConnected);
        return child;
      },
      insertBefore(child, ref) {
        if (!child) return child;
        if (child.parentElement) child.parentElement.removeChild(child);
        child.parentElement = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        const setConn = (node, connected) => {
          node.isConnected = connected;
          for (const c of node.children || []) setConn(c, connected);
        };
        setConn(child, this.isConnected);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentElement = null;
        child.isConnected = false;
        return child;
      },
      remove() {
        if (this.parentElement) this.parentElement.removeChild(this);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        const event = {
          type: ev?.type || '',
          target: this,
          preventDefault() {},
          stopPropagation() {},
          ...ev
        };
        for (const fn of Array.from(listeners.get(event.type) || [])) fn(event);
        return event;
      },
      click() {
        if (this.disabled) return;
        this.dispatchEvent({ type: 'click', target: this });
      },
      matches(sel) {
        return String(sel)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .some((part) => {
            if (part.startsWith('#')) return this.id === part.slice(1);
            if (part.startsWith('.')) return this.className.split(/\s+/).includes(part.slice(1));
            const attrMatch = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
            if (attrMatch) {
              const val = this.getAttribute(attrMatch[1]);
              return attrMatch[2] === undefined ? val !== null : val === attrMatch[2];
            }
            return this.tagName === part.toUpperCase();
          });
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const ch of node.children || []) {
            if (ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 320, bottom: 40, width: 320, height: 40 };
      }
    };
    return el;
  }

  const doc = {
    head: null,
    body: null,
    activeElement: null,
    createElement(tag) {
      return makeMockNode(tag, doc);
    },
    getElementById(id) {
      return doc.head.querySelector(`#${id}`) || doc.body.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener() {},
    removeEventListener() {}
  };
  doc.head = makeMockNode('head', doc);
  doc.body = makeMockNode('body', doc);
  doc.head.isConnected = true;
  doc.body.isConnected = true;

  const list = doc.createElement('div');
  list.setAttribute('data-testid', 'conversation-list-sidebar');
  for (const sid of ['sess-a', 'sess-b']) {
    const row = doc.createElement('div');
    row.setAttribute('data-testid', 'conversation-row-sidebar');
    row.setAttribute('data-cascade-id', sid);
    row.textContent = `Session ${sid}`;
    list.appendChild(row);
  }
  doc.body.appendChild(list);

  const win = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout
  };

  const actionCalls = [];
  const toasts = [];
  let pendingExportResolve = null;
  let nextExportResponse = {
    ok: true,
    exportedCount: 2,
    bundlePath: '/tmp/batch-export.md',
    redactionStats: { total: 3, categories: { apiKeys: 1, emails: 1, paths: 1 } }
  };

  const ctrl = batchUi.createSessionBatchController({
    document: doc,
    window: win,
    lang: 'en',
    theme: 'dark',
    invokeBatchAction: async (payload) => {
      actionCalls.push(payload);
      if (payload.action === 'export') {
        if (pendingExportResolve === 'defer') {
          return await new Promise((resolve) => {
            pendingExportResolve = () => resolve(nextExportResponse);
          });
        }
        return nextExportResponse;
      }
      return { ok: true };
    },
    onFeedback: (payload) => {
      toasts.push({
        msg: typeof payload === 'string' ? payload : payload?.message,
        level: payload?.tone,
        res: payload?.detail
      });
    }
  });

  ctrl.start();
  ctrl.enterSelectionMode();
  ctrl.selectSession('sess-a');
  ctrl.selectSession('sess-b');

  const dockEl = doc.querySelector('[data-testid="ag-batch-action-dock"]');
  const exportBtn = doc.querySelector('[data-testid="ag-batch-act-export"]');
  const exportPanel = doc.querySelector('[data-testid="ag-batch-export-panel"]');
  assert.ok(dockEl && exportBtn && exportPanel, 'Batch dock and export panel should exist');
  assert.equal(exportPanel.hidden, true);

  // Open export panel
  exportBtn.click();
  assert.equal(exportPanel.hidden, false);

  const privacyRow = exportPanel.querySelector('[data-testid="ag-batch-export-privacy"]');
  const chkSecrets = exportPanel.querySelector('[data-testid="ag-batch-export-redact-secrets"]');
  const chkPii = exportPanel.querySelector('[data-testid="ag-batch-export-redact-pii"]');
  const mdBtn = exportPanel.querySelector('[data-testid="ag-batch-export-md"]');
  const htmlBtn = exportPanel.querySelector('[data-testid="ag-batch-export-html"]');
  const jsonBtn = exportPanel.querySelector('[data-testid="ag-batch-export-json"]');

  assert.ok(privacyRow && chkSecrets && chkPii && mdBtn && htmlBtn && jsonBtn);
  assert.equal(
    exportPanel.children[0],
    privacyRow,
    'Privacy toggles should render above format buttons'
  );
  assert.equal(chkSecrets.checked, true, 'Secret redaction must default to ON');
  assert.equal(chkPii.checked, false, 'Email and path masking must default to OFF');

  // 1. Default export sends redactSecrets: true, redactPiiAndPaths: false and appends accurate English summary
  mdBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(actionCalls[0].action, 'export');
  assert.equal(actionCalls[0].format, 'md');
  assert.equal(actionCalls[0].redactSecrets, true);
  assert.equal(actionCalls[0].redactPiiAndPaths, false);
  assert.equal(toasts[0].msg, 'Exported 2 conversations (MD) · 3 sensitive items redacted');
  assert.equal(toasts[0].msg.includes('secrets redacted'), false);

  // 2. Toggle PII ON + busy-state disabling during in-flight export + singular summary
  exportBtn.click();
  chkPii.checked = true;
  chkPii.dispatchEvent({ type: 'change' });
  nextExportResponse = {
    ok: true,
    exportedCount: 2,
    bundlePath: '/tmp/batch-export.html',
    redactionStats: { total: 1, categories: { paths: 1 } }
  };
  pendingExportResolve = 'defer';
  htmlBtn.click();

  assert.equal(
    chkSecrets.disabled,
    true,
    'Secret toggle must be disabled while export is in flight'
  );
  assert.equal(chkPii.disabled, true, 'PII toggle must be disabled while export is in flight');
  assert.equal(mdBtn.disabled, true, 'Format buttons must be disabled while export is in flight');
  assert.equal(htmlBtn.disabled, true);
  assert.equal(jsonBtn.disabled, true);
  assert.equal(chkSecrets.parentElement.getAttribute('data-disabled'), 'true');
  assert.equal(chkPii.parentElement.getAttribute('data-disabled'), 'true');

  pendingExportResolve();
  pendingExportResolve = null;
  await new Promise((r) => setImmediate(r));

  assert.equal(chkSecrets.disabled, false, 'Secret toggle must re-enable after export completes');
  assert.equal(chkPii.disabled, false, 'PII toggle must re-enable after export completes');
  assert.equal(mdBtn.disabled, false);
  assert.equal(actionCalls[1].format, 'html');
  assert.equal(actionCalls[1].redactSecrets, true);
  assert.equal(actionCalls[1].redactPiiAndPaths, true);
  assert.equal(toasts[1].msg, 'Exported 2 conversations (HTML) · 1 sensitive item redacted');

  // 3. Opt out (redactSecrets: false, redactPiiAndPaths: false) with total: 0 omits redaction suffix
  exportBtn.click();
  chkSecrets.checked = false;
  chkSecrets.dispatchEvent({ type: 'change' });
  chkPii.checked = false;
  chkPii.dispatchEvent({ type: 'change' });
  nextExportResponse = {
    ok: true,
    exportedCount: 2,
    bundlePath: '/tmp/batch-export.json',
    redactionStats: { total: 0, categories: {} }
  };
  jsonBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(actionCalls[2].format, 'json');
  assert.equal(actionCalls[2].redactSecrets, false);
  assert.equal(actionCalls[2].redactPiiAndPaths, false);
  assert.equal(toasts[2].msg, 'Exported 2 conversations (JSON)');

  // 4. Locale switching updates labels & tooltips in place without recreating dockEl
  ctrl.setLang('zh-CN');
  assert.equal(
    doc.querySelector('[data-testid="ag-batch-action-dock"]'),
    dockEl,
    'Dock must not be recreated on locale change'
  );
  assert.equal(chkSecrets.parentElement.textContent, '脱敏密钥与凭据');
  assert.equal(chkPii.parentElement.textContent, '遮罩邮箱与本地路径');
  assert.ok(chkSecrets.parentElement.title.includes('API Key'));
  assert.ok(chkPii.parentElement.title.includes('邮箱'));

  nextExportResponse = {
    ok: true,
    exportedCount: 2,
    bundlePath: '/tmp/batch-export-zh.md',
    redactionStats: { total: 5, categories: { apiKeys: 3, emails: 2 } }
  };
  exportBtn.click();
  mdBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(toasts[3].msg, '已批量导出 2 个会话 (MD) · 已脱敏 5 处敏感信息');

  ctrl.setLang('zh-TW');
  assert.equal(
    doc.querySelector('[data-testid="ag-batch-action-dock"]'),
    dockEl,
    'Dock must not be recreated on zh-TW switch'
  );
  assert.equal(chkSecrets.parentElement.textContent, '脫敏金鑰與憑證');
  assert.equal(chkPii.parentElement.textContent, '遮罩電子郵件與本機路徑');

  nextExportResponse = {
    ok: true,
    exportedCount: 2,
    bundlePath: '/tmp/batch-export-tw.md',
    redactionStats: { total: 1, categories: { paths: 1 } }
  };
  exportBtn.click();
  mdBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(toasts[4].msg, '已批次匯出 2 個工作階段 (MD) · 已脫敏 1 處敏感資訊');

  ctrl.dispose();
});

test('8. redactText and redactTranscriptValue preserve telemetry token keys, duration metrics, and --session flags while redacting genuine secrets', () => {
  const telemetryObj = {
    timeToFirstToken: '320ms',
    time_to_first_token: '1.25s',
    cacheReadInputTokens: '12.5k',
    cache_creation_input_tokens: '2048',
    tokensPerSecond: '48.5 tok/s',
    tokenizer: 'cl100k_base',
    promptTokenCount: 1500,
    cachedContentTokenCount: 800,
    token_latency: '140ms',
    token_duration: '0.85 s'
  };

  const telemetryText = [
    JSON.stringify(telemetryObj, null, 2),
    'node cli.js export --session sess-2026-01 --format md',
    'acv --session=sess-2026-02 status'
  ].join('\n');

  const cleanStats = createRedactionStats();
  const cleanRes = redactText(telemetryText, { redactSecrets: true, stats: cleanStats });
  assert.equal(cleanRes.text, telemetryText);
  assert.equal(cleanStats.total, 0);

  const cleanObjStats = createRedactionStats();
  const cleanObjRes = redactTranscriptValue(telemetryObj, {
    redactSecrets: true,
    stats: cleanObjStats
  });
  assert.deepEqual(cleanObjRes, telemetryObj);
  assert.equal(cleanObjStats.total, 0);

  // Genuine secrets and --session-token / --session-secret flags must still be redacted
  const secretText = [
    '{"token":"realTokenValue","access_token":"realAccessVal","session_token":"realSessionTok","apiKey":"realApiKeyVal","read_token":"realReadTok"}',
    'curl --session sess-keep-me --session-token secretSessTok99 --session-secret=secretSessSec88'
  ].join('\n');
  const secretStats = createRedactionStats();
  const secretRes = redactText(secretText, { redactSecrets: true, stats: secretStats });

  assert.equal(secretRes.text.includes('realTokenValue'), false);
  assert.equal(secretRes.text.includes('realAccessVal'), false);
  assert.equal(secretRes.text.includes('realSessionTok'), false);
  assert.equal(secretRes.text.includes('realApiKeyVal'), false);
  assert.equal(secretRes.text.includes('realReadTok'), false);
  assert.equal(secretRes.text.includes('secretSessTok99'), false);
  assert.equal(secretRes.text.includes('secretSessSec88'), false);
  assert.ok(secretRes.text.includes('--session sess-keep-me'));
  assert.equal(secretStats.categories.envSecrets, 5);
  assert.equal(secretStats.categories.cliFlags, 2);
  assert.equal(secretStats.total, 7);
});

test('9. Windows home paths in tool arguments and pre-serialized JSON are masked across Markdown, HTML, and JSON exports', async () => {
  const winProjectPath = ['C:', 'Users', 'alice', 'secret-project', 'config.json'].join('\\');
  const escapedJsonSnippet = JSON.stringify({ file: winProjectPath });

  // Pre-serialized JSON string with doubled backslashes is masked by redactText
  const escapedStats = createRedactionStats();
  const escapedRes = redactText(escapedJsonSnippet, {
    redactSecrets: true,
    redactPiiAndPaths: true,
    stats: escapedStats
  });
  assert.equal(escapedRes.text.includes('alice'), false);
  assert.deepEqual(JSON.parse(escapedRes.text), { file: '[REDACTED_PATH]' });
  assert.equal(escapedStats.categories.paths, 1);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-redact-winpath-'));
  try {
    const cid = 'winpath-toolargs-01';
    const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    const steps = [
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: '2026-05-02T10:00:00.000Z',
        content: `<USER_REQUEST>\nInspect config with --session sess-win-01\n</USER_REQUEST>`
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-05-02T10:00:05.000Z',
        model: 'gemini-2.5-pro',
        tool_calls: [
          {
            name: 'read_file',
            args: {
              path: winProjectPath,
              timeToFirstToken: '240ms',
              cacheReadInputTokens: 1200,
              cache_creation_input_tokens: 450,
              tokensPerSecond: '62.3',
              tokenizer: 'o200k_base'
            }
          },
          {
            name: 'raw_json_tool',
            args: escapedJsonSnippet
          }
        ],
        content: `Loaded telemetry cleanly.`
      }
    ];

    fs.writeFileSync(transcriptPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');

    // Single-session Markdown and HTML exports with redactPiiAndPaths: true
    const mdRes = await exportSessionTranscriptAsync(
      {
        conversationId: cid,
        format: 'md',
        includeTools: true,
        redactSecrets: true,
        redactPiiAndPaths: true,
        returnContent: true
      },
      { appDataDir: tmpDir }
    );
    const htmlRes = await exportSessionTranscriptAsync(
      {
        conversationId: cid,
        format: 'html',
        includeTools: true,
        redactSecrets: true,
        redactPiiAndPaths: true,
        returnContent: true
      },
      { appDataDir: tmpDir }
    );

    for (const [label, res] of [
      ['md', mdRes],
      ['html', htmlRes]
    ]) {
      assert.equal(res.ok, true, `${label} export should succeed`);
      assert.equal(res.content.includes('alice'), false, `${label} must mask Windows home path`);
      assert.equal(
        res.content.includes('secret-project'),
        false,
        `${label} must mask Windows subpath`
      );
      assert.ok(res.content.includes('[REDACTED_PATH]'), `${label} should include [REDACTED_PATH]`);
      assert.ok(res.content.includes('sess-win-01'), `${label} should preserve --session value`);
      assert.ok(res.content.includes('240ms'), `${label} should preserve timeToFirstToken`);
      assert.ok(res.content.includes('o200k_base'), `${label} should preserve tokenizer`);
      assert.equal(
        res.redactionStats.categories.paths,
        2,
        `${label} should count both tool arg path redactions`
      );
      assert.equal(
        res.redactionStats.total,
        2,
        `${label} should not inflate redactionStats with telemetry false positives`
      );
    }

    // Batch exports across md, html, json
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    for (const format of ['md', 'html', 'json']) {
      const batchRes = await batchExportSessions(
        {
          sessionIds: [cid],
          format,
          includeTools: true,
          redactSecrets: true,
          redactPiiAndPaths: true,
          returnContent: true
        },
        { appDataDirs: [tmpDir], stateDir }
      );
      assert.equal(batchRes.ok, true, `batch ${format} should succeed`);
      assert.equal(
        batchRes.content.includes('alice'),
        false,
        `batch ${format} must mask Windows home path`
      );
      assert.ok(
        batchRes.content.includes('[REDACTED_PATH]'),
        `batch ${format} should include [REDACTED_PATH]`
      );
      assert.ok(
        batchRes.content.includes('o200k_base'),
        `batch ${format} should preserve tokenizer telemetry`
      );
      assert.equal(batchRes.redactionStats.categories.paths, 2);
      assert.equal(batchRes.redactionStats.total, 2);
    }

    // Both redaction flags disabled preserves tool args verbatim with zero redactions
    const rawMdRes = await exportSessionTranscriptAsync(
      {
        conversationId: cid,
        format: 'md',
        includeTools: true,
        redactSecrets: false,
        redactPiiAndPaths: false,
        returnContent: true
      },
      { appDataDir: tmpDir }
    );
    assert.equal(rawMdRes.ok, true);
    assert.equal(rawMdRes.redactionStats.total, 0);
    assert.ok(rawMdRes.content.includes('alice'));
    assert.ok(rawMdRes.content.includes('secret-project'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. timing/percentage-like values remain redacted on CLI flags, query params, and non-telemetry credentials', () => {
  const cliStats = createRedactionStats();
  const cliRes = redactText('--password 12345ms --api-key 7890s --token 100%', {
    redactSecrets: true,
    stats: cliStats
  });
  assert.equal(
    cliRes.text,
    '--password [REDACTED_SECRET] --api-key [REDACTED_SECRET] --token [REDACTED_SECRET]'
  );
  assert.equal(cliStats.categories.cliFlags, 3);
  assert.equal(cliStats.total, 3);

  const queryStats = createRedactionStats();
  const queryRes = redactText(
    'https://example.test/api?api_key=7890s&password=12345ms&token=100%',
    {
      redactSecrets: true,
      stats: queryStats
    }
  );
  assert.equal(
    queryRes.text,
    'https://example.test/api?api_key=[REDACTED_SECRET]&password=[REDACTED_SECRET]&token=[REDACTED_SECRET]'
  );
  assert.equal(queryStats.categories.querySecrets, 3);
  assert.equal(queryStats.total, 3);

  const kvStats = createRedactionStats();
  const kvRes = redactText(
    '{"password":"12345ms","api_key":"7890s","token":"100%","token_latency":"140ms","token_duration":"0.85 s","token_time":"realSecretVal"}',
    { redactSecrets: true, stats: kvStats }
  );
  assert.deepEqual(JSON.parse(kvRes.text), {
    password: '[REDACTED_SECRET]',
    api_key: '[REDACTED_SECRET]',
    token: '[REDACTED_SECRET]',
    token_latency: '140ms',
    token_duration: '0.85 s',
    token_time: '[REDACTED_SECRET]'
  });
  assert.equal(kvStats.categories.envSecrets, 4);
  assert.equal(kvStats.total, 4);

  const objStats = createRedactionStats();
  const objRes = redactTranscriptValue(
    {
      password: '12345ms',
      api_key: '7890s',
      token: '100%',
      token_latency: '140ms',
      token_duration: '0.85 s',
      token_time: 'realSecretVal'
    },
    { redactSecrets: true, stats: objStats }
  );
  assert.deepEqual(objRes, {
    password: '[REDACTED_SECRET]',
    api_key: '[REDACTED_SECRET]',
    token: '[REDACTED_SECRET]',
    token_latency: '140ms',
    token_duration: '0.85 s',
    token_time: '[REDACTED_SECRET]'
  });
  assert.equal(objStats.categories.envSecrets, 4);
  assert.equal(objStats.total, 4);
});

test('11. structured tool arg object keys with emails, POSIX paths, and Windows paths are redacted across MD, HTML, and JSON exports', async () => {
  const winKeyPath = ['C:', 'Users', 'alice', 'key-file.js'].join('\\');
  const winValPath = ['C:', 'Users', 'alice', 'secret-project', 'config.json'].join('\\');
  const nestedEscapedJson = JSON.stringify({ file: winValPath });

  // Direct redactTranscriptValue redacts keys and disambiguates colliding redacted keys
  const directStats = createRedactionStats();
  const directRes = redactTranscriptValue(
    {
      'a@example.org': 'first',
      'b@example.org': 'second',
      '/home/example/file.js': 'posix-entry',
      [winKeyPath]: 'win-entry',
      nested: {
        'nested@example.org': nestedEscapedJson
      }
    },
    { redactSecrets: true, redactPiiAndPaths: true, stats: directStats }
  );
  assert.deepEqual(directRes, {
    '[REDACTED_EMAIL]': 'first',
    '[REDACTED_EMAIL]_2': 'second',
    '[REDACTED_PATH]': 'posix-entry',
    '[REDACTED_PATH]_2': 'win-entry',
    nested: {
      '[REDACTED_EMAIL]': '{"file":"[REDACTED_PATH]"}'
    }
  });
  assert.equal(directStats.categories.emails, 3);
  assert.equal(directStats.categories.paths, 3);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-redact-keys-'));
  try {
    const cid = 'redact-toolarg-keys-01';
    const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    const steps = [
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: '2026-05-03T10:00:00.000Z',
        content: '<USER_REQUEST>\nCheck file map\n</USER_REQUEST>'
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-05-03T10:00:05.000Z',
        model: 'gemini-2.5-pro',
        tool_calls: [
          {
            name: 'apply_patch',
            args: {
              'a@example.org': 'owner',
              '/home/example/file.js': 'modified',
              [winKeyPath]: nestedEscapedJson
            }
          }
        ],
        content: 'Updated file map.'
      }
    ];

    fs.writeFileSync(transcriptPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');

    const mdRes = await exportSessionTranscriptAsync(
      {
        conversationId: cid,
        format: 'md',
        includeTools: true,
        redactSecrets: true,
        redactPiiAndPaths: true,
        returnContent: true
      },
      { appDataDir: tmpDir }
    );
    const htmlRes = await exportSessionTranscriptAsync(
      {
        conversationId: cid,
        format: 'html',
        includeTools: true,
        redactSecrets: true,
        redactPiiAndPaths: true,
        returnContent: true
      },
      { appDataDir: tmpDir }
    );
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const jsonBatchRes = await batchExportSessions(
      {
        sessionIds: [cid],
        format: 'json',
        includeTools: true,
        redactSecrets: true,
        redactPiiAndPaths: true,
        returnContent: true
      },
      { appDataDirs: [tmpDir], stateDir }
    );

    for (const [label, res] of [
      ['md', mdRes],
      ['html', htmlRes],
      ['batch-json', jsonBatchRes]
    ]) {
      assert.equal(res.ok, true, `${label} export should succeed`);
      assert.equal(res.content.includes('a@example.org'), false, `${label} must redact email key`);
      assert.equal(
        res.content.includes('/home/example/file.js'),
        false,
        `${label} must redact POSIX path key`
      );
      assert.equal(res.content.includes('alice'), false, `${label} must redact Windows paths`);
      assert.equal(
        res.content.includes('secret-project'),
        false,
        `${label} must redact escaped Windows path value`
      );
      assert.ok(
        res.content.includes('[REDACTED_EMAIL]'),
        `${label} should contain [REDACTED_EMAIL]`
      );
      assert.ok(res.content.includes('[REDACTED_PATH]'), `${label} should contain [REDACTED_PATH]`);
      assert.equal(res.redactionStats.categories.emails, 1, `${label} email count`);
      assert.equal(res.redactionStats.categories.paths, 3, `${label} path count`);
      assert.equal(res.redactionStats.total, 4, `${label} total count`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12. redactTranscriptValue and transcript exports mask full secret-key values containing emails, paths, or mixed plaintext', async () => {
  const s = buildSampleSecrets();
  const winSecretVal = ['C:', 'Users', 'alice', 'Desktop', 'plainSecret456'].join('\\');
  const posixSecretVal = ['prefix', '/Users', 'alice', 'secret-dir', 'mySecretKey123'].join('/');
  const emailSecretVal = `${s.email}:mySuperSecretPass99`;
  const mixedSecretVal = `prefix-${s.skKey}-suffix`;

  const stats = createRedactionStats();
  const res = redactTranscriptValue(
    {
      password: emailSecretVal,
      api_key: posixSecretVal,
      secret: winSecretVal,
      token: mixedSecretVal,
      access_token: s.ya29,
      openai_api_key: s.skKey,
      auth_token: `Bearer ${s.bearerVal}`,
      token_latency: '140ms',
      max_tokens: 4096
    },
    { redactSecrets: true, redactPiiAndPaths: true, stats }
  );

  assert.deepEqual(res, {
    password: '[REDACTED_SECRET]',
    api_key: '[REDACTED_SECRET]',
    secret: '[REDACTED_SECRET]',
    token: '[REDACTED_SECRET]',
    access_token: '[REDACTED_TOKEN]',
    openai_api_key: '[REDACTED_API_KEY]',
    auth_token: 'Bearer [REDACTED_AUTH]',
    token_latency: '140ms',
    max_tokens: 4096
  });
  assert.equal(stats.categories.envSecrets, 4);
  assert.equal(stats.categories.oauthTokens, 1);
  assert.equal(stats.categories.apiKeys, 1);
  assert.equal(stats.categories.authHeaders, 1);
  assert.equal(stats.categories.emails, 0);
  assert.equal(stats.categories.paths, 0);
  assert.equal(stats.total, 7);

  // Also verify rendered Markdown and HTML exports do not leak plaintext secrets in tool args
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-redact-secret-pii-'));
  try {
    const cid = 'redact-secret-pii-01';
    const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    const steps = [
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: '2026-05-04T10:00:00.000Z',
        content: '<USER_REQUEST>\nVerify credential tool args\n</USER_REQUEST>'
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-05-04T10:00:05.000Z',
        model: 'gemini-2.5-pro',
        tool_calls: [
          {
            name: 'deploy_service',
            args: {
              password: emailSecretVal,
              api_key: posixSecretVal,
              secret: winSecretVal,
              token: mixedSecretVal
            }
          }
        ],
        content: 'Deployment check finished.'
      }
    ];
    fs.writeFileSync(
      transcriptPath,
      `${steps.map((st) => JSON.stringify(st)).join('\n')}\n`,
      'utf8'
    );

    for (const format of ['md', 'html']) {
      const expRes = await exportSessionTranscriptAsync(
        {
          conversationId: cid,
          format,
          includeTools: true,
          redactSecrets: true,
          redactPiiAndPaths: true,
          returnContent: true
        },
        { appDataDir: tmpDir }
      );
      assert.equal(expRes.ok, true, `${format} export should succeed`);
      for (const leaked of [
        'mySuperSecretPass99',
        'mySecretKey123',
        'plainSecret456',
        s.skKey,
        s.email,
        'alice'
      ]) {
        assert.equal(expRes.content.includes(leaked), false, `${format} must not leak ${leaked}`);
      }
      assert.equal(expRes.redactionStats.categories.envSecrets, 4);
      assert.equal(expRes.redactionStats.categories.emails, 0);
      assert.equal(expRes.redactionStats.categories.paths, 0);
      assert.equal(expRes.redactionStats.total, 4);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('13. batchExportSessions JSON per-file and bundle outputs honor includeThinking and includeTools without counting excluded content', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-batch-json-filter-'));
  try {
    const cid = 'batch-json-filter-01';
    const s = buildSampleSecrets();
    const logsDir = path.join(tmpDir, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    const steps = [
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: '2026-05-05T10:00:00.000Z',
        content: '<USER_REQUEST>\nSummarize deployment status\n</USER_REQUEST>'
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-05-05T10:00:05.000Z',
        model: 'gemini-2.5-pro',
        thinking: `PRIVATE_THINKING_NOTE with ${s.ya29}`,
        tool_calls: [
          {
            name: 'inspect_env',
            args: {
              api_key: s.skKey,
              note: 'PRIVATE_TOOL_ARG'
            }
          }
        ],
        content: 'PUBLIC_ASSISTANT_ANSWER'
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: '2026-05-05T10:00:06.000Z',
        content: 'PRIVATE_TOOL_OUTPUT'
      }
    ];
    fs.writeFileSync(
      transcriptPath,
      `${steps.map((st) => JSON.stringify(st)).join('\n')}\n`,
      'utf8'
    );

    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const batchOpts = { appDataDirs: [tmpDir], stateDir, allowedBaseDirs: [tmpDir] };

    // 1. Both includeThinking and includeTools false (per-file + bundle)
    const outDirNone = path.join(tmpDir, 'out-none');
    const noneRes = await batchExportSessions(
      {
        sessionIds: [cid],
        format: 'json',
        outputDir: outDirNone,
        bundle: true,
        returnContent: true,
        includeThinking: false,
        includeTools: false
      },
      batchOpts
    );
    assert.equal(noneRes.ok, true);
    assert.equal(noneRes.files.length, 1);
    assert.equal(noneRes.redactionStats.total, 0);

    const perFileNone = JSON.parse(fs.readFileSync(noneRes.files[0].savedPath, 'utf8'));
    const bundleNone = JSON.parse(noneRes.content);
    const bundleDiskNone = JSON.parse(fs.readFileSync(noneRes.bundlePath, 'utf8'));

    for (const [label, turns] of [
      ['per-file', perFileNone.turns],
      ['bundle-inline', bundleNone.sessions[0].turns],
      ['bundle-disk', bundleDiskNone.sessions[0].turns]
    ]) {
      assert.equal(turns.length, 1, `${label} should have 1 turn`);
      assert.deepEqual(turns[0].thinkingParts, [], `${label} should strip thinkingParts`);
      assert.deepEqual(turns[0].toolEvents, [], `${label} should strip toolEvents`);
      assert.equal(turns[0].assistantParts[0].markdown, 'PUBLIC_ASSISTANT_ANSWER');
    }
    assert.equal(noneRes.content.includes('PRIVATE_THINKING_NOTE'), false);
    assert.equal(noneRes.content.includes('PRIVATE_TOOL_ARG'), false);
    assert.equal(noneRes.content.includes('PRIVATE_TOOL_OUTPUT'), false);

    // 2. includeThinking: true, includeTools: false
    const thinkOnlyRes = await batchExportSessions(
      {
        sessionIds: [cid],
        format: 'json',
        returnContent: true,
        includeThinking: true,
        includeTools: false
      },
      batchOpts
    );
    assert.equal(thinkOnlyRes.ok, true);
    const thinkOnlyJson = JSON.parse(thinkOnlyRes.content);
    assert.equal(thinkOnlyJson.sessions[0].turns[0].thinkingParts.length, 1);
    assert.ok(
      thinkOnlyJson.sessions[0].turns[0].thinkingParts[0].text.includes('PRIVATE_THINKING_NOTE')
    );
    assert.equal(thinkOnlyRes.content.includes(s.ya29), false);
    assert.deepEqual(thinkOnlyJson.sessions[0].turns[0].toolEvents, []);
    assert.equal(thinkOnlyRes.content.includes('PRIVATE_TOOL_OUTPUT'), false);
    assert.equal(thinkOnlyRes.redactionStats.categories.oauthTokens, 1);
    assert.equal(thinkOnlyRes.redactionStats.categories.apiKeys, 0);
    assert.equal(thinkOnlyRes.redactionStats.total, 1);

    // 3. includeThinking: false, includeTools: true
    const toolsOnlyRes = await batchExportSessions(
      {
        sessionIds: [cid],
        format: 'json',
        returnContent: true,
        includeThinking: false,
        includeTools: true
      },
      batchOpts
    );
    assert.equal(toolsOnlyRes.ok, true);
    const toolsOnlyJson = JSON.parse(toolsOnlyRes.content);
    assert.deepEqual(toolsOnlyJson.sessions[0].turns[0].thinkingParts, []);
    assert.equal(toolsOnlyRes.content.includes('PRIVATE_THINKING_NOTE'), false);
    assert.equal(toolsOnlyJson.sessions[0].turns[0].toolEvents.length, 2);
    assert.equal(toolsOnlyRes.content.includes('PRIVATE_TOOL_OUTPUT'), true);
    assert.equal(toolsOnlyRes.content.includes(s.skKey), false);
    assert.equal(toolsOnlyRes.redactionStats.categories.oauthTokens, 0);
    assert.equal(toolsOnlyRes.redactionStats.categories.apiKeys, 1);
    assert.equal(toolsOnlyRes.redactionStats.total, 1);

    // 4. Both includeThinking and includeTools true (per-file + bundle)
    const outDirBoth = path.join(tmpDir, 'out-both');
    const bothRes = await batchExportSessions(
      {
        sessionIds: [cid],
        format: 'json',
        outputDir: outDirBoth,
        bundle: true,
        returnContent: true,
        includeThinking: true,
        includeTools: true
      },
      batchOpts
    );
    assert.equal(bothRes.ok, true);
    const perFileBoth = JSON.parse(fs.readFileSync(bothRes.files[0].savedPath, 'utf8'));
    const bundleBoth = JSON.parse(bothRes.content);
    for (const turns of [perFileBoth.turns, bundleBoth.sessions[0].turns]) {
      assert.equal(turns[0].thinkingParts.length, 1);
      assert.equal(turns[0].toolEvents.length, 2);
    }
    assert.equal(bothRes.redactionStats.categories.oauthTokens, 1);
    assert.equal(bothRes.redactionStats.categories.apiKeys, 1);
    assert.equal(bothRes.redactionStats.total, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
