'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  withPricingDatabaseSync,
  upsertSqliteLedgerCallsSync,
  getPricingLedgerSqlitePath
} = require('../lib/meter-storage');
const { upsertRequestAnnotation, listRequestAnnotations } = require('../lib/meter-annotations');
const {
  MAX_REPLAY_MESSAGES,
  MAX_REPLAY_SYSTEM_CHARS,
  MAX_REPLAY_MESSAGE_CHARS,
  MAX_REPLAY_TOOLS,
  extractPromptVariables,
  substitutePromptVariables,
  computeLineDiff,
  listPrompts,
  getPrompt,
  listPromptVersions,
  savePromptVersion,
  assignPromptLabel,
  removePromptLabel,
  diffPromptVersions,
  deletePrompt,
  dispatchPromptLibraryAction
} = require('../lib/meter-prompt-library');
const runtimeManifest = require('../lib/runtime-manifest');

function createTempLedgerPath(prefix = 'acv-prompt-lib-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const ledgerJsonPath = path.join(dir, 'pricing_ledger_v1.json');
  return { dir, ledgerJsonPath, sqlitePath: getPricingLedgerSqlitePath(ledgerJsonPath) };
}

function makeFakeDom() {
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
        const all = el.querySelectorAll(sel);
        return all.length ? all[0] : null;
      },
      querySelectorAll(sel) {
        const attrMatch = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(sel);
        const tagMatch = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null;
        const idMatch = sel.startsWith('#') ? sel.slice(1) : null;
        const hits = [];
        const visit = (node) => {
          for (const ch of node.children || []) {
            if (idMatch && ch.id === idMatch) hits.push(ch);
            else if (tagMatch && ch.tagName === tagMatch) hits.push(ch);
            else if (attrMatch) {
              const val = ch.getAttribute(attrMatch[1]);
              if (val !== null && (attrMatch[2] === undefined || val === attrMatch[2])) {
                hits.push(ch);
              }
            }
            visit(ch);
          }
        };
        visit(el);
        return hits;
      }
    };
    return el;
  }

  return {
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
}

test('1. initLedgerSqliteSchema creates prompts and prompt_versions tables additively without losing existing ledger or annotation rows', () => {
  const { dir, ledgerJsonPath, sqlitePath } = createTempLedgerPath('acv-prompt-schema-');
  try {
    // Seed existing calls and annotations
    const seedRes = upsertSqliteLedgerCallsSync(ledgerJsonPath, {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
      upserts: [
        {
          key: 'call_existing_1',
          value: {
            callId: 'call_existing_1',
            model: 'gpt-4o',
            timestamp: Date.now(),
            inputTokens: 120,
            outputTokens: 45
          }
        }
      ]
    });
    assert.equal(seedRes.ok, true);

    const annRes = upsertRequestAnnotation(
      {
        callKey: 'call_existing_1',
        booleanValue: true,
        note: 'Great response'
      },
      { ledgerJsonPath }
    );
    assert.equal(annRes.ok, true);

    // Simulate legacy DB by dropping prompt tables, then reopening via withPricingDatabaseSync
    const { DatabaseSync } = require('node:sqlite');
    const rawDb = new DatabaseSync(sqlitePath);
    try {
      rawDb.exec('DROP TABLE IF EXISTS prompt_versions; DROP TABLE IF EXISTS prompts;');
    } finally {
      rawDb.close();
    }

    // Read on legacy DB degrades gracefully
    const emptyList = listPrompts({}, { ledgerJsonPath });
    assert.equal(emptyList.ok, true);
    assert.deepEqual(emptyList.prompts, []);

    // Write triggers initLedgerSqliteSchema migration
    const checkSchema = withPricingDatabaseSync(ledgerJsonPath, false, (db) => {
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('prompts', 'prompt_versions') ORDER BY name"
        )
        .all()
        .map((r) => r.name);
      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_prompt%' ORDER BY name"
        )
        .all()
        .map((r) => r.name);
      const callRow = db
        .prepare('SELECT call_key FROM calls WHERE call_key = ?')
        .get('call_existing_1');
      return { tables, indexes, callRow };
    });

    assert.deepEqual(checkSchema.tables, ['prompt_versions', 'prompts']);
    assert.ok(checkSchema.indexes.includes('idx_prompts_name'));
    assert.ok(checkSchema.indexes.includes('idx_prompt_versions_prompt_ver'));
    assert.equal(checkSchema.callRow.call_key, 'call_existing_1');

    const anns = listRequestAnnotations({ callKey: 'call_existing_1' }, { ledgerJsonPath });
    assert.equal(anns.ok, true);
    assert.equal(anns.annotations.length, 1);
    assert.equal(anns.annotations[0].note, 'Great response');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. SQLite CRUD, immutable versioning, and replay size bounds enforcement', () => {
  const { dir, ledgerJsonPath } = createTempLedgerPath('acv-prompt-crud-');
  try {
    // Create v1
    const v1Res = savePromptVersion(
      {
        name: 'code-reviewer',
        description: 'Reviews PR diffs',
        systemInstruction: 'You are a strict {{language}} reviewer.',
        messages: [{ role: 'user', text: 'Review this diff:\n{{diff}}' }],
        tools: [
          {
            name: 'read_file',
            description: 'Reads a file',
            parameters: { type: 'object', properties: {} }
          }
        ],
        modelSettings: { model: 'cv-gpt4o', effort: 'high', temperature: 0.2 },
        commitNote: 'Initial reviewer prompt',
        label: 'staging',
        requireNew: true
      },
      { ledgerJsonPath }
    );
    assert.equal(v1Res.ok, true);
    assert.equal(v1Res.prompt.name, 'code-reviewer');
    assert.equal(v1Res.prompt.latestVersion, 1);
    assert.deepEqual(v1Res.prompt.labels, { latest: 1, staging: 1 });
    assert.equal(v1Res.version.version, 1);
    assert.deepEqual(v1Res.version.variables, ['language', 'diff']);

    // Creating duplicate name with requireNew fails
    const dupRes = savePromptVersion(
      { name: 'code-reviewer', systemInstruction: 'Dup', messages: [], requireNew: true },
      { ledgerJsonPath }
    );
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.error, 'prompt_name_exists');

    // Save v2 appends an immutable new version without mutating v1
    const v2Res = savePromptVersion(
      {
        promptId: v1Res.prompt.promptId,
        systemInstruction: 'You are a strict {{language}} security reviewer.\nFocus on auth.',
        messages: [{ role: 'user', text: 'Audit this diff for {{repo}}:\n{{diff}}' }],
        modelSettings: { model: 'cv-gpt4o', effort: 'max', temperature: 0.1 },
        commitNote: 'Add security focus and repo variable',
        requireExisting: true
      },
      { ledgerJsonPath }
    );
    assert.equal(v2Res.ok, true);
    assert.equal(v2Res.prompt.latestVersion, 2);
    assert.deepEqual(v2Res.prompt.labels, { latest: 2, staging: 1 });
    assert.equal(v2Res.version.version, 2);
    assert.deepEqual(v2Res.version.variables, ['language', 'repo', 'diff']);

    // Verify v1 is completely intact
    const getV1 = getPrompt({ promptId: v1Res.prompt.promptId, version: 1 }, { ledgerJsonPath });
    assert.equal(getV1.ok, true);
    assert.equal(getV1.version.systemInstruction, 'You are a strict {{language}} reviewer.');
    assert.equal(getV1.version.messages[0].text, 'Review this diff:\n{{diff}}');
    assert.equal(getV1.version.commitNote, 'Initial reviewer prompt');
    assert.equal(getV1.versions.length, 2);

    // Enforce replay size bounds
    const oversizedSystem = 'S'.repeat(MAX_REPLAY_SYSTEM_CHARS + 500);
    const oversizedMessages = Array.from({ length: MAX_REPLAY_MESSAGES + 10 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: i === 0 ? 'M'.repeat(MAX_REPLAY_MESSAGE_CHARS + 500) : `msg-${i}`
    }));
    const oversizedTools = Array.from({ length: MAX_REPLAY_TOOLS + 10 }, (_, i) => ({
      name: `tool_${i}`,
      description: `desc ${i}`
    }));

    const boundedRes = savePromptVersion(
      {
        name: 'bounded-template',
        systemInstruction: oversizedSystem,
        messages: oversizedMessages,
        tools: oversizedTools
      },
      { ledgerJsonPath }
    );
    assert.equal(boundedRes.ok, true);
    assert.equal(boundedRes.version.systemInstruction.length, MAX_REPLAY_SYSTEM_CHARS);
    assert.equal(boundedRes.version.messages.length, MAX_REPLAY_MESSAGES);
    assert.equal(boundedRes.version.messages[0].text.length, MAX_REPLAY_MESSAGE_CHARS);
    assert.equal(boundedRes.version.tools.length, MAX_REPLAY_TOOLS);

    // Delete removes prompt and all versions
    const delRes = deletePrompt({ promptId: boundedRes.prompt.promptId }, { ledgerJsonPath });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);
    const afterDel = getPrompt({ promptId: boundedRes.prompt.promptId }, { ledgerJsonPath });
    assert.equal(afterDel.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Label assignment, moving labels across versions, and loading by label', () => {
  const { dir, ledgerJsonPath } = createTempLedgerPath('acv-prompt-labels-');
  try {
    const v1 = savePromptVersion(
      { name: 'triage-bot', systemInstruction: 'v1 sys', messages: [{ role: 'user', text: 'v1' }] },
      { ledgerJsonPath }
    );
    const v2 = savePromptVersion(
      {
        promptId: v1.prompt.promptId,
        systemInstruction: 'v2 sys',
        messages: [{ role: 'user', text: 'v2' }]
      },
      { ledgerJsonPath }
    );
    assert.equal(v2.version.version, 2);

    // Assign production -> v1
    const assign1 = assignPromptLabel(
      { promptId: v1.prompt.promptId, label: 'production', version: 1 },
      { ledgerJsonPath }
    );
    assert.equal(assign1.ok, true);
    assert.equal(assign1.prompt.labels.production, 1);

    const byProd1 = getPrompt({ name: 'triage-bot', label: 'production' }, { ledgerJsonPath });
    assert.equal(byProd1.ok, true);
    assert.equal(byProd1.version.version, 1);
    assert.equal(byProd1.version.systemInstruction, 'v1 sys');

    // Move production -> v2
    const assign2 = assignPromptLabel(
      { promptId: v1.prompt.promptId, label: 'production', version: 2 },
      { ledgerJsonPath }
    );
    assert.equal(assign2.ok, true);
    assert.equal(assign2.prompt.labels.production, 2);

    const byProd2 = getPrompt({ name: 'triage-bot', label: 'production' }, { ledgerJsonPath });
    assert.equal(byProd2.ok, true);
    assert.equal(byProd2.version.version, 2);
    assert.equal(byProd2.version.systemInstruction, 'v2 sys');

    // Search filter by label
    const filtered = listPrompts({ label: 'production' }, { ledgerJsonPath });
    assert.equal(filtered.ok, true);
    assert.equal(filtered.prompts.length, 1);
    assert.equal(filtered.prompts[0].name, 'triage-bot');

    // Removing latest is forbidden; removing production succeeds
    const rmLatest = removePromptLabel(
      { promptId: v1.prompt.promptId, label: 'latest' },
      { ledgerJsonPath }
    );
    assert.equal(rmLatest.ok, false);
    const rmProd = removePromptLabel(
      { promptId: v1.prompt.promptId, label: 'production' },
      { ledgerJsonPath }
    );
    assert.equal(rmProd.ok, true);
    assert.equal(rmProd.prompt.labels.production, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Variable extraction, substitution, and version line diff accuracy', () => {
  const vars = extractPromptVariables('Role: {{role}}, Locale: {{ locale }}', [
    { role: 'user', text: 'Hello {{user_name}}, check {{role}} on {{env.name}}' }
  ]);
  assert.deepEqual(vars, ['role', 'locale', 'user_name', 'env.name']);

  const template = 'Hello {{user_name}}, deploy to {{env.name}} ({{unset_var}})';
  const rendered = substitutePromptVariables(template, {
    user_name: 'Alice',
    'env.name': 'prod',
    unset_var: ''
  });
  assert.equal(rendered, 'Hello Alice, deploy to prod ({{unset_var}})');
  // Original template string is untouched
  assert.equal(template, 'Hello {{user_name}}, deploy to {{env.name}} ({{unset_var}})');

  const diff = computeLineDiff('line1\nold-line\nline3', 'line1\nnew-line-a\nnew-line-b\nline3');
  assert.equal(diff.summary.added, 2);
  assert.equal(diff.summary.removed, 1);
  assert.equal(diff.summary.unchanged, 2);
  assert.ok(diff.lines.some((l) => l.type === 'remove' && l.text === 'old-line'));
  assert.ok(diff.lines.some((l) => l.type === 'add' && l.text === 'new-line-a'));
  assert.ok(diff.lines.some((l) => l.type === 'add' && l.text === 'new-line-b'));
});

test('5. Secret redaction pipeline runs on save when redactSecrets is active', () => {
  const { dir, ledgerJsonPath } = createTempLedgerPath('acv-prompt-redact-');
  try {
    const fakeKey = 'sk-live-AbCdEfGhIjKlMnOpQrStUvWxYz123456';
    const fakeBearer =
      'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123';

    const redactedSave = savePromptVersion(
      {
        name: 'secret-safe-prompt',
        systemInstruction: `Use {{service}} with key ${fakeKey}`,
        messages: [{ role: 'user', text: `Auth header: ${fakeBearer}` }],
        tools: [
          {
            name: 'call_api',
            description: `Calls endpoint with ${fakeKey}`,
            parameters: {
              type: 'object',
              properties: {
                api_key: { type: 'string', default: fakeKey }
              }
            }
          }
        ],
        redactSecrets: true
      },
      { ledgerJsonPath }
    );

    assert.equal(redactedSave.ok, true);
    assert.ok(redactedSave.redactionStats.total >= 2, 'should record redactions');
    assert.equal(redactedSave.version.systemInstruction.includes(fakeKey), false);
    assert.equal(redactedSave.version.systemInstruction.includes('{{service}}'), true);
    assert.equal(redactedSave.version.messages[0].text.includes('eyJhbGci'), false);
    assert.equal(JSON.stringify(redactedSave.version.tools).includes(fakeKey), false);

    // Verify stored SQLite value is redacted
    const reloaded = getPrompt({ promptId: redactedSave.prompt.promptId }, { ledgerJsonPath });
    assert.equal(reloaded.version.systemInstruction.includes(fakeKey), false);
    assert.equal(reloaded.version.messages[0].text.includes('eyJhbGci'), false);

    // When redactSecrets is false, content is saved verbatim
    const unredactedSave = savePromptVersion(
      {
        name: 'raw-prompt',
        systemInstruction: `Raw ${fakeKey}`,
        messages: [{ role: 'user', text: 'hello' }],
        redactSecrets: false
      },
      { ledgerJsonPath }
    );
    assert.equal(unredactedSave.ok, true);
    assert.equal(unredactedSave.redactionStats.total, 0);
    assert.equal(unredactedSave.version.systemInstruction.includes(fakeKey), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('6. Preload bridge, meter-main IPC gate, live-host route, and runtime-manifest registration', async () => {
  // Runtime manifest registration
  for (const listName of [
    'CORE_SHARED_RUNTIME_FILES',
    'INSTALL_ADDITIONS',
    'RESTORE_ADDITIONS',
    'LIVE_RUNTIME_FILES',
    'NATIVE_PLUGIN_FILES',
    'COMMON_FILES',
    'VSCODE_RUNTIME_FILES'
  ]) {
    assert.equal(
      runtimeManifest[listName].includes('meter-prompt-library.js'),
      true,
      `${listName} must include meter-prompt-library.js`
    );
  }

  // Preload exposure in modular-installer.js
  const installerSrc = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'modular-installer.js'),
    'utf8'
  );
  assert.match(
    installerSrc,
    /promptLibrary:\s*\(payload\)\s*=>\s*electron_1\.ipcRenderer\.invoke\("context-meter:prompt-library",\s*payload\)/
  );

  // IPC handler in meter-main.js guarded by isLocalMainFrameSender
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'meter-main.js'), 'utf8');
  const idx = mainSrc.indexOf("ipcMain.handle('context-meter:prompt-library'");
  assert.ok(idx > 0, 'meter-main.js must register context-meter:prompt-library');
  const slice = mainSrc.slice(idx, idx + 600);
  assert.match(slice, /isLocalMainFrameSender\(event\)/);
  assert.match(slice, /dispatchPromptLibraryAction/);

  // Live host route in lib/live-host.js
  const liveHostSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'live-host.js'), 'utf8');
  assert.ok(liveHostSrc.includes("'/prompt-library'"), 'live-host.js must allow /prompt-library');
  assert.ok(
    liveHostSrc.includes("routePath === '/prompt-library'"),
    'live-host.js must route /prompt-library'
  );

  // Action dispatcher roundtrip
  const { dir, ledgerJsonPath } = createTempLedgerPath('acv-prompt-dispatch-');
  try {
    const createRes = await dispatchPromptLibraryAction(
      {
        action: 'create',
        name: 'dispatch-test',
        systemInstruction: 'v1',
        messages: [{ role: 'user', text: 'hi' }]
      },
      { ledgerJsonPath }
    );
    assert.equal(createRes.ok, true);
    const v2Res = await dispatchPromptLibraryAction(
      {
        action: 'save_version',
        promptId: createRes.prompt.promptId,
        systemInstruction: 'v2',
        messages: [{ role: 'user', text: 'hi v2' }]
      },
      { ledgerJsonPath }
    );
    assert.equal(v2Res.ok, true);
    const diffRes = await dispatchPromptLibraryAction(
      {
        action: 'diff',
        promptId: createRes.prompt.promptId,
        fromVersion: 1,
        toVersion: 2
      },
      { ledgerJsonPath }
    );
    assert.equal(diffRes.ok, true);
    assert.ok(diffRes.diff.summary.added > 0);
    assert.ok(diffRes.diff.summary.removed > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('7. Request Replay drawer lifecycle: save, reopen & load, new version diff, restore, and {{variable}} substitution without mutating template', async () => {
  const { dir, ledgerJsonPath } = createTempLedgerPath('acv-prompt-drawer-');
  try {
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

    const fakeDoc = makeFakeDom();
    let lastExecutedPayload = null;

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
      executeReplay: async (payload) => {
        lastExecutedPayload = payload;
        return { ok: true, text: 'Replay response OK' };
      },
      abortReplay: async () => ({ ok: true }),
      promptLibrary: (payload) => dispatchPromptLibraryAction(payload, { ledgerJsonPath })
    });

    // Open drawer with initial prompt containing {{variables}}
    await drawer.open({
      source: 'ledger',
      hydrated: {
        systemInstruction: 'You are a {{role}} assistant.',
        messages: [{ role: 'user', text: 'Summarize {{topic}} in 3 bullets.' }],
        tools: [],
        metadataOnly: false,
        baseline: { modelLabel: 'GPT-4o' }
      }
    });

    // Detected {{variable}} inputs should render immediately
    const roleInput = drawer.elements.panel.querySelector('[data-ag-replay-var-input="role"]');
    const topicInput = drawer.elements.panel.querySelector('[data-ag-replay-var-input="topic"]');
    assert.ok(roleInput, 'should render input for {{role}}');
    assert.ok(topicInput, 'should render input for {{topic}}');

    // Save as Prompt v1 via footer button + inline form
    assert.equal(drawer.elements.savePromptBtn.hidden, false);
    assert.equal(drawer.elements.saveVersionBtn.hidden, true);
    drawer.elements.savePromptBtn.dispatch('click');
    const nameInp = drawer.elements.panel.querySelector('[data-ag-replay-save-name="true"]');
    const lblInp = drawer.elements.panel.querySelector('[data-ag-replay-save-label="true"]');
    const noteInp = drawer.elements.panel.querySelector('[data-ag-replay-save-note="true"]');
    assert.ok(nameInp && lblInp && noteInp);
    nameInp.value = 'summary-template';
    nameInp.dispatch('input');
    lblInp.value = 'staging';
    lblInp.dispatch('input');
    noteInp.value = 'Initial version';
    noteInp.dispatch('input');

    const saveV1 = await drawer.savePrompt({ mode: 'new' });
    assert.equal(saveV1.ok, true);
    assert.equal(drawer.getState().activePromptName, 'summary-template');
    assert.equal(drawer.getState().activePromptVersion, 1);
    assert.equal(drawer.elements.saveVersionBtn.hidden, false);

    // Close and reopen drawer (simulating a new debugging session)
    await drawer.close();
    await drawer.open({
      source: 'ledger',
      hydrated: {
        systemInstruction: '',
        messages: [{ role: 'user', text: '' }],
        tools: [],
        metadataOnly: true,
        baseline: {}
      }
    });
    assert.equal(drawer.getState().systemInstruction, '');
    assert.equal(drawer.getState().prompts.length, 1);

    // Load saved template by promptId
    const loaded = await drawer.loadPrompt({ promptId: saveV1.prompt.promptId });
    assert.equal(loaded.ok, true);
    assert.equal(drawer.getState().systemInstruction, 'You are a {{role}} assistant.');
    assert.equal(drawer.getState().messages[0].text, 'Summarize {{topic}} in 3 bullets.');
    assert.equal(drawer.getState().selectedModel, 'cv-gpt4o');

    // Fill variable inputs and run replay -> payload gets substituted values while stored template remains intact
    const roleInp2 = drawer.elements.panel.querySelector('[data-ag-replay-var-input="role"]');
    const topicInp2 = drawer.elements.panel.querySelector('[data-ag-replay-var-input="topic"]');
    roleInp2.value = 'security';
    roleInp2.dispatch('input');
    topicInp2.value = 'OAuth2 PKCE';
    topicInp2.dispatch('input');

    await drawer.runReplay();
    assert.ok(lastExecutedPayload);
    assert.equal(lastExecutedPayload.systemInstruction, 'You are a security assistant.');
    assert.equal(lastExecutedPayload.messages[0].text, 'Summarize OAuth2 PKCE in 3 bullets.');
    // Template text in state must remain unchanged
    assert.equal(drawer.getState().systemInstruction, 'You are a {{role}} assistant.');
    assert.equal(drawer.getState().messages[0].text, 'Summarize {{topic}} in 3 bullets.');

    // Edit system instruction and save as immutable version 2
    const sysTa = drawer.elements.panel.querySelector('[data-ag-replay-system="true"]');
    sysTa.value = 'You are a senior {{role}} architect.\nAlways cite risks.';
    sysTa.dispatch('input');

    const saveV2 = await drawer.savePrompt({
      mode: 'version',
      commitNote: 'Add risk citation rule'
    });
    assert.equal(saveV2.ok, true);
    assert.equal(drawer.getState().activePromptVersion, 2);

    // Open history & inspect diff between v1 and v2
    const histBtn = drawer.elements.panel.querySelector('[data-ag-replay-history-btn="true"]');
    histBtn.dispatch('click');
    const diff = await drawer.loadPromptDiff(1, 2);
    assert.ok(diff && diff.summary.added >= 2 && diff.summary.removed >= 1);
    const addedLines = drawer.elements.panel.querySelectorAll('[data-ag-replay-diff-type="add"]');
    const removedLines = drawer.elements.panel.querySelectorAll(
      '[data-ag-replay-diff-type="remove"]'
    );
    assert.ok(addedLines.length >= 2, 'diff view should render added lines');
    assert.ok(removedLines.length >= 1, 'diff view should render removed lines');

    // Assign production label to v2
    const lblRes = await drawer.assignPromptLabel('production', 2);
    assert.equal(lblRes.ok, true);
    assert.equal(drawer.getState().activePromptLabels.production, 2);

    // Restore v1 into editor
    const restoreV1 = await drawer.loadPrompt({ promptId: saveV1.prompt.promptId, version: 1 });
    assert.equal(restoreV1.ok, true);
    assert.equal(drawer.getState().activePromptVersion, 1);
    assert.equal(drawer.getState().systemInstruction, 'You are a {{role}} assistant.');

    drawer.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
