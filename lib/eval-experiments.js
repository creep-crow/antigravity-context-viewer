'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { withPricingDatabaseSync } = require('./meter-storage');
const { createRedactionStats, redactText } = require('./meter-redaction');
const replayMod = require('./request-replay');
const customModelsMod = require('./custom-models');

const MAX_DATASET_NAME_LEN = 120;
const MAX_DATASET_DESC_LEN = 2000;
const MAX_ITEM_LABEL_LEN = 200;
const MAX_NOTE_LEN = 4000;
const MAX_EXPECTED_OUTPUT_LEN = 64 * 1024;
const MAX_SYSTEM_LEN = 128 * 1024;
const MAX_MESSAGE_TEXT_LEN = 128 * 1024;
const MAX_MESSAGES_PER_ITEM = 100;
const MAX_TOOLS_PER_ITEM = 64;
const MAX_CONCURRENCY = 8;
const DEFAULT_CONCURRENCY = 2;
const MAX_RUN_EVENTS_BUFFER = 500;

function sanitizeText(raw, maxLen = 0) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).replace(/\0/g, '');
  if (maxLen > 0 && cleaned.length > maxLen) return cleaned.slice(0, maxLen);
  return cleaned;
}

function finiteNonNeg(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeStepIndex(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const iv = Math.floor(n);
  return iv >= 0 ? iv : null;
}

function normalizeConcurrency(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(n)));
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function resolveEvalLedgerPath(options = {}) {
  if (typeof options.ledgerJsonPath === 'string' && options.ledgerJsonPath.trim()) {
    return path.resolve(options.ledgerJsonPath.trim());
  }
  if (typeof options.sqlitePath === 'string' && options.sqlitePath.trim()) {
    return '';
  }
  try {
    const { getPricingLedgerPath } = require('./meter-collector');
    if (typeof getPricingLedgerPath === 'function') {
      return path.resolve(getPricingLedgerPath(options.agDir || options.stateDir));
    }
  } catch {}
  if (options.agDir) return path.resolve(options.agDir, 'pricing_ledger_v1.json');
  if (process.env.AG_DIR) return path.resolve(process.env.AG_DIR, 'pricing_ledger_v1.json');
  const home = process.env.USERPROFILE || os.homedir();
  return path.resolve(home, '.gemini', 'antigravity', 'pricing_ledger_v1.json');
}

function buildDbOptions(options = {}) {
  const dbOpts = {};
  if (typeof options.sqlitePath === 'string' && options.sqlitePath.trim()) {
    dbOpts.sqlitePath = path.resolve(options.sqlitePath.trim());
  }
  if (options.db && typeof options.db.prepare === 'function') {
    dbOpts.db = options.db;
  }
  return dbOpts;
}

function redactRecursiveValue(value, stats, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactText(value, { redactSecrets: true, stats }).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursiveValue(item, stats, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactRecursiveValue(v, stats, depth + 1);
    }
    return out;
  }
  return value;
}

function normalizeAndRedactItemPayload(input = {}) {
  const shouldRedact = input.redactSecrets !== false;
  const stats = createRedactionStats();
  const maybeRedact = (text, maxLen = 0) => {
    const raw = sanitizeText(text, maxLen);
    if (!shouldRedact || !raw) return raw;
    return redactText(raw, { redactSecrets: true, stats }).text;
  };

  const systemInstruction = maybeRedact(input.systemInstruction || '', MAX_SYSTEM_LEN).trim();
  const rawMessages = Array.isArray(input.messages) ? input.messages : [];
  const messages = [];
  for (const m of rawMessages) {
    if (!m || typeof m !== 'object' || messages.length >= MAX_MESSAGES_PER_ITEM) continue;
    const rawRole = String(m.role || '').toLowerCase();
    const role = rawRole === 'assistant' || rawRole === 'model' ? 'assistant' : 'user';
    const text = maybeRedact(m.text ?? m.content ?? '', MAX_MESSAGE_TEXT_LEN);
    messages.push({ role, text });
  }
  if (!messages.length) {
    messages.push({ role: 'user', text: '' });
  }

  const rawTools = Array.isArray(input.tools) ? input.tools : [];
  const tools = rawTools
    .slice(0, MAX_TOOLS_PER_ITEM)
    .filter((t) => t && typeof t === 'object' && typeof t.name === 'string' && t.name.trim())
    .map((t) => ({
      name: sanitizeText(t.name, 128).trim(),
      description: maybeRedact(t.description || '', 4000),
      parameters:
        t.parameters && typeof t.parameters === 'object'
          ? shouldRedact
            ? redactRecursiveValue(t.parameters, stats)
            : t.parameters
          : { type: 'object', properties: {} }
    }));

  const expectedOutput = maybeRedact(input.expectedOutput || '', MAX_EXPECTED_OUTPUT_LEN).trim();
  const note = maybeRedact(input.note || '', MAX_NOTE_LEN).trim();
  const label = maybeRedact(input.label || '', MAX_ITEM_LABEL_LEN).trim();

  return {
    label,
    systemInstruction,
    messages,
    tools,
    expectedOutput,
    note,
    redacted: shouldRedact,
    redactionStats: stats
  };
}

function rowToDataset(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    datasetId: String(row.dataset_id || ''),
    name: String(row.name || ''),
    description: String(row.description || ''),
    itemCount: Number(row.item_count || 0) || 0,
    runCount: Number(row.run_count || 0) || 0,
    createdAtMs: Number(row.created_at_ms || 0) || 0,
    updatedAtMs: Number(row.updated_at_ms || 0) || 0
  };
}

function rowToDatasetItem(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    itemId: String(row.item_id || ''),
    datasetId: String(row.dataset_id || ''),
    label: String(row.label || ''),
    sourceCallKey: String(row.source_call_key || ''),
    sourceCascadeId: String(row.source_cascade_id || ''),
    sourceStepIndex: normalizeStepIndex(row.source_step_index),
    sourceModel: String(row.source_model || ''),
    systemInstruction: String(row.system_instruction || ''),
    messages: parseJsonSafe(row.messages_json, []),
    tools: parseJsonSafe(row.tools_json, []),
    expectedOutput: String(row.expected_output || ''),
    note: String(row.note || ''),
    baseline: parseJsonSafe(row.baseline_json, {}),
    redacted: Number(row.redacted) !== 0,
    createdAtMs: Number(row.created_at_ms || 0) || 0,
    updatedAtMs: Number(row.updated_at_ms || 0) || 0
  };
}

function rowToExperimentRun(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    runId: String(row.run_id || ''),
    datasetId: String(row.dataset_id || ''),
    name: String(row.name || ''),
    status: String(row.status || 'queued'),
    modelRef: String(row.model_ref || ''),
    modelLabel: String(row.model_label || ''),
    providerName: String(row.provider_name || ''),
    systemInstructionOverride: String(row.system_instruction_override || ''),
    effort: String(row.effort || ''),
    temperature:
      row.temperature === null || row.temperature === undefined ? null : Number(row.temperature),
    maxOutputTokens:
      row.max_output_tokens === null || row.max_output_tokens === undefined
        ? null
        : Number(row.max_output_tokens),
    redactSecrets: Number(row.redact_secrets) !== 0,
    concurrency: Number(row.concurrency || DEFAULT_CONCURRENCY) || DEFAULT_CONCURRENCY,
    totalItems: Number(row.total_items || 0) || 0,
    completedItems: Number(row.completed_items || 0) || 0,
    failedItems: Number(row.failed_items || 0) || 0,
    cancelledItems: Number(row.cancelled_items || 0) || 0,
    totalDurationMs: Number(row.total_duration_ms || 0) || 0,
    avgDurationMs:
      row.avg_duration_ms === null || row.avg_duration_ms === undefined
        ? null
        : Number(row.avg_duration_ms),
    avgTtftMs:
      row.avg_ttft_ms === null || row.avg_ttft_ms === undefined ? null : Number(row.avg_ttft_ms),
    totalInputTokens: Number(row.total_input_tokens || 0) || 0,
    totalOutputTokens: Number(row.total_output_tokens || 0) || 0,
    totalTokens: Number(row.total_tokens || 0) || 0,
    totalCostUsd:
      row.total_cost_usd === null || row.total_cost_usd === undefined
        ? null
        : Number(row.total_cost_usd),
    errorSummary: String(row.error_summary || ''),
    createdAtMs: Number(row.created_at_ms || 0) || 0,
    startedAtMs:
      row.started_at_ms === null || row.started_at_ms === undefined
        ? null
        : Number(row.started_at_ms),
    finishedAtMs:
      row.finished_at_ms === null || row.finished_at_ms === undefined
        ? null
        : Number(row.finished_at_ms),
    updatedAtMs: Number(row.updated_at_ms || 0) || 0
  };
}

function rowToExperimentResult(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    resultId: String(row.result_id || ''),
    runId: String(row.run_id || ''),
    datasetId: String(row.dataset_id || ''),
    itemId: String(row.item_id || ''),
    status: String(row.status || 'completed'),
    outputText: String(row.output_text || ''),
    reasoningText: String(row.reasoning_text || ''),
    toolCalls: parseJsonSafe(row.tool_calls_json, []),
    actualModel: String(row.actual_model || ''),
    modelLabel: String(row.model_label || ''),
    providerName: String(row.provider_name || ''),
    ttftMs: row.ttft_ms === null || row.ttft_ms === undefined ? null : Number(row.ttft_ms),
    durationMs:
      row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    inputTokens:
      row.input_tokens === null || row.input_tokens === undefined ? null : Number(row.input_tokens),
    outputTokens:
      row.output_tokens === null || row.output_tokens === undefined
        ? null
        : Number(row.output_tokens),
    cacheReadTokens:
      row.cache_read_tokens === null || row.cache_read_tokens === undefined
        ? null
        : Number(row.cache_read_tokens),
    cacheWriteTokens:
      row.cache_write_tokens === null || row.cache_write_tokens === undefined
        ? null
        : Number(row.cache_write_tokens),
    totalTokens:
      row.total_tokens === null || row.total_tokens === undefined ? null : Number(row.total_tokens),
    costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
    redactedCount: Number(row.redacted_count || 0) || 0,
    errorSummary: String(row.error_summary || ''),
    createdAtMs: Number(row.created_at_ms || 0) || 0,
    updatedAtMs: Number(row.updated_at_ms || 0) || 0
  };
}

function listDatasets(options = {}) {
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const rows = db
        .prepare(
          `
          SELECT
            d.*,
            (SELECT COUNT(*) FROM eval_dataset_items i WHERE i.dataset_id = d.dataset_id) AS item_count,
            (SELECT COUNT(*) FROM eval_experiment_runs r WHERE r.dataset_id = d.dataset_id) AS run_count
          FROM eval_datasets d
          ORDER BY d.updated_at_ms DESC, d.created_at_ms DESC
          `
        )
        .all();
      return { ok: true, datasets: rows.map(rowToDataset).filter(Boolean) };
    },
    dbOpts
  );
  return res && res.ok ? res : { ok: false, datasets: [], error: res?.reason || 'db_error' };
}

function getDataset(datasetId, options = {}) {
  const id = sanitizeText(datasetId, 128).trim();
  if (!id) return { ok: false, error: 'dataset_id_required' };
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const dRow = db
        .prepare(
          `
          SELECT
            d.*,
            (SELECT COUNT(*) FROM eval_dataset_items i WHERE i.dataset_id = d.dataset_id) AS item_count,
            (SELECT COUNT(*) FROM eval_experiment_runs r WHERE r.dataset_id = d.dataset_id) AS run_count
          FROM eval_datasets d
          WHERE d.dataset_id = ?
          `
        )
        .get(id);
      if (!dRow) return { ok: false, error: 'dataset_not_found' };
      const itemRows = db
        .prepare(
          `
          SELECT * FROM eval_dataset_items
          WHERE dataset_id = ?
          ORDER BY created_at_ms ASC, item_id ASC
          `
        )
        .all(id);
      const runRows = db
        .prepare(
          `
          SELECT * FROM eval_experiment_runs
          WHERE dataset_id = ?
          ORDER BY created_at_ms DESC
          `
        )
        .all(id);
      return {
        ok: true,
        dataset: rowToDataset(dRow),
        items: itemRows.map(rowToDatasetItem).filter(Boolean),
        runs: runRows.map(rowToExperimentRun).filter(Boolean)
      };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function createDataset(input = {}, options = {}) {
  const name = sanitizeText(input.name, MAX_DATASET_NAME_LEN).trim();
  if (!name) return { ok: false, error: 'dataset_name_required' };
  const description = sanitizeText(input.description || '', MAX_DATASET_DESC_LEN).trim();
  const datasetId = sanitizeText(input.datasetId || `ds_${crypto.randomUUID()}`, 128).trim();
  const now = Date.now();
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      db.prepare(
        `
        INSERT INTO eval_datasets (dataset_id, name, description, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?)
        `
      ).run(datasetId, name, description, now, now);
      return {
        ok: true,
        dataset: {
          datasetId,
          name,
          description,
          itemCount: 0,
          runCount: 0,
          createdAtMs: now,
          updatedAtMs: now
        }
      };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function updateDataset(datasetId, patch = {}, options = {}) {
  const id = sanitizeText(datasetId, 128).trim();
  if (!id) return { ok: false, error: 'dataset_id_required' };
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const now = Date.now();
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const existing = db.prepare('SELECT * FROM eval_datasets WHERE dataset_id = ?').get(id);
      if (!existing) return { ok: false, error: 'dataset_not_found' };
      const name =
        patch.name !== undefined
          ? sanitizeText(patch.name, MAX_DATASET_NAME_LEN).trim()
          : String(existing.name || '');
      if (!name) return { ok: false, error: 'dataset_name_required' };
      const description =
        patch.description !== undefined
          ? sanitizeText(patch.description, MAX_DATASET_DESC_LEN).trim()
          : String(existing.description || '');
      db.prepare(
        `
        UPDATE eval_datasets
        SET name = ?, description = ?, updated_at_ms = ?
        WHERE dataset_id = ?
        `
      ).run(name, description, now, id);
      const updated = db
        .prepare(
          `
          SELECT
            d.*,
            (SELECT COUNT(*) FROM eval_dataset_items i WHERE i.dataset_id = d.dataset_id) AS item_count,
            (SELECT COUNT(*) FROM eval_experiment_runs r WHERE r.dataset_id = d.dataset_id) AS run_count
          FROM eval_datasets d
          WHERE d.dataset_id = ?
          `
        )
        .get(id);
      return { ok: true, dataset: rowToDataset(updated) };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function deleteDataset(datasetId, options = {}) {
  const id = sanitizeText(datasetId, 128).trim();
  if (!id) return { ok: false, error: 'dataset_id_required' };
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      db.prepare('DELETE FROM eval_experiment_results WHERE dataset_id = ?').run(id);
      db.prepare('DELETE FROM eval_experiment_runs WHERE dataset_id = ?').run(id);
      db.prepare('DELETE FROM eval_dataset_items WHERE dataset_id = ?').run(id);
      const info = db.prepare('DELETE FROM eval_datasets WHERE dataset_id = ?').run(id);
      return { ok: true, deleted: Number(info?.changes || 0) > 0 };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function listDatasetItems(datasetId, options = {}) {
  const id = sanitizeText(datasetId, 128).trim();
  if (!id) return { ok: false, items: [], error: 'dataset_id_required' };
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const rows = db
        .prepare(
          `
          SELECT * FROM eval_dataset_items
          WHERE dataset_id = ?
          ORDER BY created_at_ms ASC, item_id ASC
          `
        )
        .all(id);
      return { ok: true, items: rows.map(rowToDatasetItem).filter(Boolean) };
    },
    dbOpts
  );
  return res && res.ok ? res : { ok: false, items: [], error: res?.reason || 'db_error' };
}

function addDatasetItem(input = {}, options = {}) {
  const datasetId = sanitizeText(input.datasetId, 128).trim();
  if (!datasetId) return { ok: false, error: 'dataset_id_required' };
  const normalized = normalizeAndRedactItemPayload(input);
  const itemId = sanitizeText(input.itemId || `item_${crypto.randomUUID()}`, 128).trim();
  const sourceCallKey = sanitizeText(input.sourceCallKey || input.callId || '', 512).trim();
  const sourceCascadeId = sanitizeText(input.sourceCascadeId || input.cascadeId || '', 256).trim();
  const sourceStepIndex = normalizeStepIndex(input.sourceStepIndex ?? input.stepIndex);
  const sourceModel = sanitizeText(input.sourceModel || input.model || '', 256).trim();
  const baselineObj =
    input.baseline && typeof input.baseline === 'object' && !Array.isArray(input.baseline)
      ? input.baseline
      : {};
  const fallbackLabel =
    normalized.label ||
    (normalized.messages[0]?.text ? normalized.messages[0].text.slice(0, 80).trim() : '') ||
    sourceCallKey ||
    itemId;
  const now = Date.now();
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const ds = db
        .prepare('SELECT dataset_id FROM eval_datasets WHERE dataset_id = ?')
        .get(datasetId);
      if (!ds) return { ok: false, error: 'dataset_not_found' };
      db.prepare(
        `
        INSERT INTO eval_dataset_items (
          item_id, dataset_id, label, source_call_key, source_cascade_id, source_step_index,
          source_model, system_instruction, messages_json, tools_json, expected_output,
          note, baseline_json, redacted, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      ).run(
        itemId,
        datasetId,
        fallbackLabel,
        sourceCallKey,
        sourceCascadeId,
        sourceStepIndex,
        sourceModel,
        normalized.systemInstruction,
        JSON.stringify(normalized.messages),
        JSON.stringify(normalized.tools),
        normalized.expectedOutput,
        normalized.note,
        JSON.stringify(baselineObj),
        normalized.redacted ? 1 : 0,
        now,
        now
      );
      db.prepare('UPDATE eval_datasets SET updated_at_ms = ? WHERE dataset_id = ?').run(
        now,
        datasetId
      );
      const row = db.prepare('SELECT * FROM eval_dataset_items WHERE item_id = ?').get(itemId);
      return {
        ok: true,
        item: rowToDatasetItem(row),
        redactionStats: normalized.redactionStats
      };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function addDatasetItemFromRequest(input = {}, options = {}) {
  const hydrated = replayMod.hydrateReplayContext({
    timeline: input.timeline || null,
    turnState: input.turnState || null,
    request: input.request || {},
    stepIndex: input.stepIndex ?? input.request?.stepIndex ?? null
  });
  const req = input.request && typeof input.request === 'object' ? input.request : {};
  const systemInstruction =
    typeof input.systemInstruction === 'string' && input.systemInstruction.length > 0
      ? input.systemInstruction
      : hydrated.systemInstruction;
  const messages =
    Array.isArray(input.messages) && input.messages.length > 0 ? input.messages : hydrated.messages;
  const tools = Array.isArray(input.tools) && input.tools.length > 0 ? input.tools : hydrated.tools;

  return addDatasetItem(
    {
      datasetId: input.datasetId,
      itemId: input.itemId,
      label: input.label || input.sessionTitle || '',
      sourceCallKey:
        input.sourceCallKey || req.callKey || req.callId || hydrated.baseline?.callId || '',
      sourceCascadeId: input.sourceCascadeId || req.cascadeId || hydrated.baseline?.cascadeId || '',
      sourceStepIndex: input.sourceStepIndex ?? hydrated.stepIndex,
      sourceModel:
        input.sourceModel || req.model || req.modelExactId || hydrated.baseline?.model || '',
      systemInstruction,
      messages,
      tools,
      expectedOutput: input.expectedOutput || '',
      note: input.note || '',
      baseline: input.baseline || hydrated.baseline || {},
      redactSecrets: input.redactSecrets !== false
    },
    options
  );
}

function updateDatasetItem(itemId, patch = {}, options = {}) {
  const id = sanitizeText(itemId, 128).trim();
  if (!id) return { ok: false, error: 'item_id_required' };
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const now = Date.now();
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const existing = db.prepare('SELECT * FROM eval_dataset_items WHERE item_id = ?').get(id);
      if (!existing) return { ok: false, error: 'item_not_found' };
      const shouldRedact = patch.redactSecrets !== false;
      const stats = createRedactionStats();
      const maybeRedact = (text, maxLen) => {
        const cleaned = sanitizeText(text, maxLen);
        if (!shouldRedact || !cleaned) return cleaned;
        return redactText(cleaned, { redactSecrets: true, stats }).text;
      };
      const label =
        patch.label !== undefined
          ? maybeRedact(patch.label, MAX_ITEM_LABEL_LEN).trim()
          : String(existing.label || '');
      const expectedOutput =
        patch.expectedOutput !== undefined
          ? maybeRedact(patch.expectedOutput, MAX_EXPECTED_OUTPUT_LEN).trim()
          : String(existing.expected_output || '');
      const note =
        patch.note !== undefined
          ? maybeRedact(patch.note, MAX_NOTE_LEN).trim()
          : String(existing.note || '');
      db.prepare(
        `
        UPDATE eval_dataset_items
        SET label = ?, expected_output = ?, note = ?, updated_at_ms = ?
        WHERE item_id = ?
        `
      ).run(label, expectedOutput, note, now, id);
      db.prepare('UPDATE eval_datasets SET updated_at_ms = ? WHERE dataset_id = ?').run(
        now,
        existing.dataset_id
      );
      const updated = db.prepare('SELECT * FROM eval_dataset_items WHERE item_id = ?').get(id);
      return { ok: true, item: rowToDatasetItem(updated) };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function deleteDatasetItem(itemId, options = {}) {
  const id = sanitizeText(itemId, 128).trim();
  if (!id) return { ok: false, error: 'item_id_required' };
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const now = Date.now();
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const existing = db
        .prepare('SELECT dataset_id FROM eval_dataset_items WHERE item_id = ?')
        .get(id);
      if (!existing) return { ok: true, deleted: false };
      db.prepare('DELETE FROM eval_experiment_results WHERE item_id = ?').run(id);
      const info = db.prepare('DELETE FROM eval_dataset_items WHERE item_id = ?').run(id);
      db.prepare('UPDATE eval_datasets SET updated_at_ms = ? WHERE dataset_id = ?').run(
        now,
        existing.dataset_id
      );
      return { ok: true, deleted: Number(info?.changes || 0) > 0 };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function listExperimentRuns(datasetId = '', options = {}) {
  const id = sanitizeText(datasetId, 128).trim();
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const rows = id
        ? db
            .prepare(
              `
              SELECT * FROM eval_experiment_runs
              WHERE dataset_id = ?
              ORDER BY created_at_ms DESC
              `
            )
            .all(id)
        : db
            .prepare(
              `
              SELECT * FROM eval_experiment_runs
              ORDER BY created_at_ms DESC
              LIMIT 200
              `
            )
            .all();
      return { ok: true, runs: rows.map(rowToExperimentRun).filter(Boolean) };
    },
    dbOpts
  );
  return res && res.ok ? res : { ok: false, runs: [], error: res?.reason || 'db_error' };
}

function getExperimentRun(runId, options = {}) {
  const id = sanitizeText(runId, 128).trim();
  if (!id) return { ok: false, error: 'run_id_required' };
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const runRow = db.prepare('SELECT * FROM eval_experiment_runs WHERE run_id = ?').get(id);
      if (!runRow) return { ok: false, error: 'run_not_found' };
      const resultRows = db
        .prepare(
          `
          SELECT * FROM eval_experiment_results
          WHERE run_id = ?
          ORDER BY created_at_ms ASC
          `
        )
        .all(id);
      return {
        ok: true,
        run: rowToExperimentRun(runRow),
        results: resultRows.map(rowToExperimentResult).filter(Boolean)
      };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function deleteExperimentRun(runId, options = {}) {
  const id = sanitizeText(runId, 128).trim();
  if (!id) return { ok: false, error: 'run_id_required' };
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      db.prepare('DELETE FROM eval_experiment_results WHERE run_id = ?').run(id);
      const info = db.prepare('DELETE FROM eval_experiment_runs WHERE run_id = ?').run(id);
      return { ok: true, deleted: Number(info?.changes || 0) > 0 };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function computeRunAggregatesFromResults(results) {
  let completedItems = 0;
  let failedItems = 0;
  let cancelledItems = 0;
  let totalDurationMs = 0;
  let durationCount = 0;
  let totalTtftMs = 0;
  let ttftCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let hasCost = false;

  for (const r of results) {
    if (r.status === 'completed') completedItems += 1;
    else if (r.status === 'cancelled') cancelledItems += 1;
    else failedItems += 1;

    if (r.durationMs !== null && Number.isFinite(r.durationMs)) {
      totalDurationMs += r.durationMs;
      durationCount += 1;
    }
    if (r.ttftMs !== null && Number.isFinite(r.ttftMs)) {
      totalTtftMs += r.ttftMs;
      ttftCount += 1;
    }
    if (r.inputTokens !== null && Number.isFinite(r.inputTokens)) {
      totalInputTokens += r.inputTokens;
    }
    if (r.outputTokens !== null && Number.isFinite(r.outputTokens)) {
      totalOutputTokens += r.outputTokens;
    }
    if (r.totalTokens !== null && Number.isFinite(r.totalTokens)) {
      totalTokens += r.totalTokens;
    }
    if (r.costUsd !== null && Number.isFinite(r.costUsd)) {
      totalCostUsd += r.costUsd;
      hasCost = true;
    }
  }

  return {
    completedItems,
    failedItems,
    cancelledItems,
    totalDurationMs: Math.round(totalDurationMs),
    avgDurationMs: durationCount > 0 ? Math.round(totalDurationMs / durationCount) : null,
    avgTtftMs: ttftCount > 0 ? Math.round(totalTtftMs / ttftCount) : null,
    totalInputTokens: Math.round(totalInputTokens),
    totalOutputTokens: Math.round(totalOutputTokens),
    totalTokens: Math.round(totalTokens),
    totalCostUsd: hasCost ? Number(totalCostUsd.toFixed(6)) : null
  };
}

function compareExperimentRuns(runIds = [], options = {}) {
  const cleanIds = Array.from(
    new Set(
      (Array.isArray(runIds) ? runIds : []).map((x) => sanitizeText(x, 128).trim()).filter(Boolean)
    )
  );
  if (!cleanIds.length) {
    return { ok: false, error: 'run_ids_required' };
  }
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const res = withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      const runs = [];
      const resultsByRun = new Map();
      let datasetId = '';
      for (const id of cleanIds) {
        const rRow = db.prepare('SELECT * FROM eval_experiment_runs WHERE run_id = ?').get(id);
        if (!rRow) continue;
        const run = rowToExperimentRun(rRow);
        if (!datasetId) datasetId = run.datasetId;
        runs.push(run);
        const resRows = db
          .prepare(
            'SELECT * FROM eval_experiment_results WHERE run_id = ? ORDER BY created_at_ms ASC'
          )
          .all(id);
        const byItem = new Map();
        for (const rr of resRows) {
          const parsed = rowToExperimentResult(rr);
          if (parsed) byItem.set(parsed.itemId, parsed);
        }
        resultsByRun.set(run.runId, byItem);
      }
      if (!runs.length) return { ok: false, error: 'runs_not_found' };

      const itemRows = datasetId
        ? db
            .prepare(
              'SELECT * FROM eval_dataset_items WHERE dataset_id = ? ORDER BY created_at_ms ASC, item_id ASC'
            )
            .all(datasetId)
        : [];
      const items = itemRows.map(rowToDatasetItem).filter(Boolean);

      const rows = items.map((item) => {
        const cells = {};
        for (const run of runs) {
          cells[run.runId] = resultsByRun.get(run.runId)?.get(item.itemId) || null;
        }
        return {
          item,
          resultsByRunId: cells
        };
      });

      return {
        ok: true,
        datasetId,
        runs,
        rows
      };
    },
    dbOpts
  );
  return res && typeof res === 'object' ? res : { ok: false, error: 'db_error' };
}

function persistExperimentResultAndAggregates(runId, datasetId, itemId, resultObj, options = {}) {
  const ledgerPath = resolveEvalLedgerPath(options);
  const dbOpts = buildDbOptions(options);
  const now = Date.now();
  const resultId = `res_${crypto.randomUUID()}`;
  return withPricingDatabaseSync(
    ledgerPath,
    false,
    (db) => {
      db.prepare(
        `
        INSERT INTO eval_experiment_results (
          result_id, run_id, dataset_id, item_id, status, output_text, reasoning_text,
          tool_calls_json, actual_model, model_label, provider_name, ttft_ms, duration_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens,
          cost_usd, redacted_count, error_summary, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, item_id) DO UPDATE SET
          status = excluded.status,
          output_text = excluded.output_text,
          reasoning_text = excluded.reasoning_text,
          tool_calls_json = excluded.tool_calls_json,
          actual_model = excluded.actual_model,
          model_label = excluded.model_label,
          provider_name = excluded.provider_name,
          ttft_ms = excluded.ttft_ms,
          duration_ms = excluded.duration_ms,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          cache_read_tokens = excluded.cache_read_tokens,
          cache_write_tokens = excluded.cache_write_tokens,
          total_tokens = excluded.total_tokens,
          cost_usd = excluded.cost_usd,
          redacted_count = excluded.redacted_count,
          error_summary = excluded.error_summary,
          updated_at_ms = excluded.updated_at_ms
        `
      ).run(
        resultId,
        runId,
        datasetId,
        itemId,
        resultObj.status,
        sanitizeText(resultObj.outputText || ''),
        sanitizeText(resultObj.reasoningText || ''),
        JSON.stringify(Array.isArray(resultObj.toolCalls) ? resultObj.toolCalls : []),
        sanitizeText(resultObj.actualModel || '', 256),
        sanitizeText(resultObj.modelLabel || '', 256),
        sanitizeText(resultObj.providerName || '', 256),
        resultObj.ttftMs,
        resultObj.durationMs,
        resultObj.inputTokens,
        resultObj.outputTokens,
        resultObj.cacheReadTokens,
        resultObj.cacheWriteTokens,
        resultObj.totalTokens,
        resultObj.costUsd,
        Number(resultObj.redactedCount || 0) || 0,
        sanitizeText(resultObj.errorSummary || '', 2000),
        now,
        now
      );

      const allRows = db
        .prepare('SELECT * FROM eval_experiment_results WHERE run_id = ?')
        .all(runId)
        .map(rowToExperimentResult)
        .filter(Boolean);
      const agg = computeRunAggregatesFromResults(allRows);
      db.prepare(
        `
        UPDATE eval_experiment_runs
        SET
          completed_items = ?,
          failed_items = ?,
          cancelled_items = ?,
          total_duration_ms = ?,
          avg_duration_ms = ?,
          avg_ttft_ms = ?,
          total_input_tokens = ?,
          total_output_tokens = ?,
          total_tokens = ?,
          total_cost_usd = ?,
          updated_at_ms = ?
        WHERE run_id = ?
        `
      ).run(
        agg.completedItems,
        agg.failedItems,
        agg.cancelledItems,
        agg.totalDurationMs,
        agg.avgDurationMs,
        agg.avgTtftMs,
        agg.totalInputTokens,
        agg.totalOutputTokens,
        agg.totalTokens,
        agg.totalCostUsd,
        now,
        runId
      );

      const savedRow = db
        .prepare('SELECT * FROM eval_experiment_results WHERE run_id = ? AND item_id = ?')
        .get(runId, itemId);
      const runRow = db.prepare('SELECT * FROM eval_experiment_runs WHERE run_id = ?').get(runId);
      return {
        ok: true,
        result: rowToExperimentResult(savedRow),
        run: rowToExperimentRun(runRow)
      };
    },
    dbOpts
  );
}

function createExperimentRunner() {
  const activeRuns = new Map();
  const eventHistoryByRun = new Map();

  function recordEvent(runId, evt) {
    let list = eventHistoryByRun.get(runId);
    if (!list) {
      list = [];
      eventHistoryByRun.set(runId, list);
    }
    const stamped = { ...evt, seq: list.length + 1, ts: Date.now() };
    list.push(stamped);
    if (list.length > MAX_RUN_EVENTS_BUFFER) {
      list.splice(0, list.length - MAX_RUN_EVENTS_BUFFER);
    }
    return stamped;
  }

  function getRunEvents(runId, afterSeq = 0) {
    const list = eventHistoryByRun.get(String(runId || '')) || [];
    const minSeq = Number(afterSeq || 0) || 0;
    return list.filter((e) => e.seq > minSeq);
  }

  function cancelRun(runId) {
    const id = String(runId || '').trim();
    const entry = activeRuns.get(id);
    if (!entry) return false;
    entry.cancelled = true;
    try {
      entry.controller.abort();
    } catch {}
    return true;
  }

  function hasActiveRun(runId) {
    return activeRuns.has(String(runId || '').trim());
  }

  function getActiveRunIds() {
    return Array.from(activeRuns.keys());
  }

  async function runExperiment(params = {}, options = {}) {
    const datasetId = sanitizeText(params.datasetId, 128).trim();
    if (!datasetId) return { ok: false, error: 'dataset_id_required' };
    const modelRef = sanitizeText(params.modelRef || params.model || '', 256).trim();
    if (!modelRef) return { ok: false, error: 'model_ref_required' };

    const dsRes = getDataset(datasetId, options);
    if (!dsRes.ok) return { ok: false, error: dsRes.error || 'dataset_not_found' };
    const items = Array.isArray(dsRes.items) ? dsRes.items : [];
    if (!items.length) return { ok: false, error: 'dataset_empty' };

    const config =
      params.config && typeof params.config === 'object'
        ? params.config
        : customModelsMod.readConfig(params.configPath || options.configPath);
    let resolvedMeta = { label: modelRef, providerName: '' };
    try {
      const resolved = replayMod.resolveReplayModel(config, modelRef, {
        effort: params.effort || ''
      });
      resolvedMeta = {
        label: resolved.effectiveLabel || resolved.label || resolved.id || modelRef,
        providerName: resolved.providerName || resolved.provider || ''
      };
    } catch (err) {
      return { ok: false, error: err?.message || 'invalid_model_ref' };
    }

    const runId = sanitizeText(params.runId || `run_${crypto.randomUUID()}`, 128).trim();
    const runName = sanitizeText(
      params.name || `${resolvedMeta.label} (${items.length})`,
      160
    ).trim();
    const systemInstructionOverride = sanitizeText(
      params.systemInstructionOverride || '',
      MAX_SYSTEM_LEN
    );
    const effort = sanitizeText(params.effort || '', 32).trim();
    const temperature = finiteNonNeg(params.temperature);
    const maxOutputTokens = finiteNonNeg(params.maxOutputTokens);
    const redactSecrets = params.redactSecrets !== false;
    const concurrency = normalizeConcurrency(params.concurrency);
    const now = Date.now();

    const ledgerPath = resolveEvalLedgerPath(options);
    const dbOpts = buildDbOptions(options);
    const initRes = withPricingDatabaseSync(
      ledgerPath,
      false,
      (db) => {
        db.prepare(
          `
          INSERT INTO eval_experiment_runs (
            run_id, dataset_id, name, status, model_ref, model_label, provider_name,
            system_instruction_override, effort, temperature, max_output_tokens,
            redact_secrets, concurrency, total_items, created_at_ms, started_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
        ).run(
          runId,
          datasetId,
          runName,
          modelRef,
          resolvedMeta.label,
          resolvedMeta.providerName,
          systemInstructionOverride,
          effort,
          temperature,
          maxOutputTokens !== null ? Math.floor(maxOutputTokens) : null,
          redactSecrets ? 1 : 0,
          concurrency,
          items.length,
          now,
          now,
          now
        );
        const row = db.prepare('SELECT * FROM eval_experiment_runs WHERE run_id = ?').get(runId);
        return { ok: true, run: rowToExperimentRun(row) };
      },
      dbOpts
    );
    if (!initRes || !initRes.ok) {
      return { ok: false, error: initRes?.reason || 'run_init_failed' };
    }

    const controller = new AbortController();
    const runEntry = { runId, datasetId, controller, cancelled: false };
    activeRuns.set(runId, runEntry);

    const onEvent = typeof params.onEvent === 'function' ? params.onEvent : () => {};
    const emit = (evt) => {
      const stamped = recordEvent(runId, evt);
      try {
        onEvent(stamped);
      } catch {}
    };

    emit({
      type: 'run_start',
      runId,
      datasetId,
      run: initRes.run,
      totalItems: items.length,
      concurrency
    });

    const executeReplayFn =
      typeof params.executeReplayFn === 'function'
        ? params.executeReplayFn
        : replayMod.executeReplay;

    let nextIndex = 0;

    async function workerLoop() {
      while (nextIndex < items.length) {
        if (runEntry.cancelled || controller.signal.aborted) break;
        const idx = nextIndex;
        nextIndex += 1;
        const item = items[idx];

        emit({
          type: 'item_start',
          runId,
          datasetId,
          itemId: item.itemId,
          index: idx,
          totalItems: items.length
        });

        const effectiveSystem = systemInstructionOverride.trim()
          ? systemInstructionOverride
          : item.systemInstruction;

        let replayRes;
        try {
          replayRes = await executeReplayFn({
            replayId: `${runId}:${item.itemId}`,
            config,
            configPath: params.configPath || options.configPath,
            modelRef,
            systemInstruction: effectiveSystem,
            messages: item.messages,
            tools: item.tools,
            effort,
            temperature,
            maxOutputTokens,
            redactSecrets,
            signal: controller.signal,
            connect: params.connect
          });
        } catch (err) {
          replayRes = {
            ok: false,
            cancelled: Boolean(runEntry.cancelled || controller.signal.aborted),
            error: err?.message || 'Experiment item failed'
          };
        }

        if (replayRes && replayRes.ok) {
          const m = replayRes.metrics || {};
          const saved = persistExperimentResultAndAggregates(
            runId,
            datasetId,
            item.itemId,
            {
              status: 'completed',
              outputText: replayRes.text || '',
              reasoningText: replayRes.reasoning || '',
              toolCalls: Array.isArray(replayRes.toolCalls) ? replayRes.toolCalls : [],
              actualModel: m.actualModel || m.model || modelRef,
              modelLabel: m.modelLabel || resolvedMeta.label,
              providerName: m.providerName || resolvedMeta.providerName,
              ttftMs: finiteNonNeg(m.ttftMs),
              durationMs: finiteNonNeg(m.durationMs),
              inputTokens: finiteNonNeg(m.inputTokens),
              outputTokens: finiteNonNeg(m.outputTokens),
              cacheReadTokens: finiteNonNeg(m.cacheReadTokens),
              cacheWriteTokens: finiteNonNeg(m.cacheWriteTokens),
              totalTokens: finiteNonNeg(m.totalTokens),
              costUsd: finiteNonNeg(m.costUsd),
              redactedCount: Number(
                replayRes.redactionStats?.total ?? replayRes.redactionStats?.totalRedacted ?? 0
              ),
              errorSummary: ''
            },
            options
          );
          emit({
            type: 'item_done',
            runId,
            datasetId,
            itemId: item.itemId,
            index: idx,
            totalItems: items.length,
            result: saved?.result || null,
            run: saved?.run || null
          });
        } else {
          const isCancelled = Boolean(
            replayRes?.cancelled || runEntry.cancelled || controller.signal.aborted
          );
          const saved = persistExperimentResultAndAggregates(
            runId,
            datasetId,
            item.itemId,
            {
              status: isCancelled ? 'cancelled' : 'error',
              outputText: '',
              reasoningText: '',
              toolCalls: [],
              actualModel: '',
              modelLabel: resolvedMeta.label,
              providerName: resolvedMeta.providerName,
              ttftMs: null,
              durationMs: null,
              inputTokens: null,
              outputTokens: null,
              cacheReadTokens: null,
              cacheWriteTokens: null,
              totalTokens: null,
              costUsd: null,
              redactedCount: 0,
              errorSummary: isCancelled
                ? 'Experiment cancelled'
                : sanitizeText(replayRes?.error || 'Provider request failed', 2000)
            },
            options
          );
          emit({
            type: 'item_done',
            runId,
            datasetId,
            itemId: item.itemId,
            index: idx,
            totalItems: items.length,
            result: saved?.result || null,
            run: saved?.run || null
          });
          if (isCancelled) break;
        }
      }
    }

    const workerCount = Math.min(concurrency, items.length);
    const workers = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(workerLoop());
    }

    try {
      await Promise.all(workers);
    } finally {
      activeRuns.delete(runId);
    }

    const finalStatus = runEntry.cancelled || controller.signal.aborted ? 'cancelled' : 'completed';
    const finishedAt = Date.now();
    const finalRes = withPricingDatabaseSync(
      ledgerPath,
      false,
      (db) => {
        db.prepare(
          `
          UPDATE eval_experiment_runs
          SET status = ?, finished_at_ms = ?, updated_at_ms = ?
          WHERE run_id = ?
          `
        ).run(finalStatus, finishedAt, finishedAt, runId);
        const runRow = db.prepare('SELECT * FROM eval_experiment_runs WHERE run_id = ?').get(runId);
        const resultRows = db
          .prepare(
            'SELECT * FROM eval_experiment_results WHERE run_id = ? ORDER BY created_at_ms ASC'
          )
          .all(runId);
        return {
          ok: true,
          run: rowToExperimentRun(runRow),
          results: resultRows.map(rowToExperimentResult).filter(Boolean)
        };
      },
      dbOpts
    );

    emit({
      type: finalStatus === 'cancelled' ? 'run_cancelled' : 'run_done',
      runId,
      datasetId,
      run: finalRes?.run || null,
      results: finalRes?.results || []
    });

    return finalRes && finalRes.ok
      ? finalRes
      : { ok: false, error: finalRes?.reason || 'run_finalize_failed' };
  }

  return {
    runExperiment,
    cancelRun,
    hasActiveRun,
    getActiveRunIds,
    getRunEvents
  };
}

async function dispatchEvalAction(payload = {}, options = {}) {
  const req = payload && typeof payload === 'object' ? payload : {};
  const action = String(req.action || '').trim();
  const runner = options.runner || null;

  switch (action) {
    case 'list_datasets':
      return listDatasets(options);
    case 'get_dataset':
      return getDataset(req.datasetId, options);
    case 'create_dataset':
      return createDataset(req, options);
    case 'update_dataset':
      return updateDataset(req.datasetId, req, options);
    case 'delete_dataset':
      return deleteDataset(req.datasetId, options);
    case 'list_items':
      return listDatasetItems(req.datasetId, options);
    case 'add_item':
      return addDatasetItem(req, options);
    case 'add_item_from_request':
      return addDatasetItemFromRequest(req, options);
    case 'update_item':
      return updateDatasetItem(req.itemId, req, options);
    case 'delete_item':
      return deleteDatasetItem(req.itemId, options);
    case 'list_runs':
      return listExperimentRuns(req.datasetId || '', options);
    case 'get_run':
      return getExperimentRun(req.runId, options);
    case 'delete_run':
      return deleteExperimentRun(req.runId, options);
    case 'compare_runs':
      return compareExperimentRuns(req.runIds, options);
    case 'list_models': {
      try {
        const cfg = customModelsMod.readConfig(options.configPath);
        return { ok: true, models: replayMod.listReplayModels(cfg) };
      } catch (err) {
        return { ok: false, models: [], error: err?.message || 'list_models_failed' };
      }
    }
    case 'start_run': {
      if (!runner) return { ok: false, error: 'experiment_runner_unavailable' };
      const variants =
        Array.isArray(req.variants) && req.variants.length > 0
          ? req.variants
          : [
              {
                name: req.name,
                modelRef: req.modelRef || req.model,
                systemInstructionOverride: req.systemInstructionOverride || '',
                effort: req.effort || '',
                temperature: req.temperature,
                maxOutputTokens: req.maxOutputTokens
              }
            ];
      const runOptions = { ...options };
      const startedRuns = [];
      for (const variant of variants) {
        const runId = `run_${crypto.randomUUID()}`;
        const runPromise = runner.runExperiment(
          {
            runId,
            datasetId: req.datasetId,
            name: variant.name || '',
            modelRef: variant.modelRef || variant.model || '',
            systemInstructionOverride: variant.systemInstructionOverride || '',
            effort: variant.effort || '',
            temperature: variant.temperature,
            maxOutputTokens: variant.maxOutputTokens,
            redactSecrets: req.redactSecrets !== false,
            concurrency: req.concurrency,
            configPath: options.configPath,
            onEvent: options.onEvent
          },
          runOptions
        );
        if (req.wait === true) {
          const done = await runPromise;
          startedRuns.push(done);
        } else {
          runPromise.catch(() => {});
          startedRuns.push({ ok: true, runId, status: 'running' });
        }
      }
      return {
        ok: true,
        runs: startedRuns,
        runId: startedRuns[0]?.run?.runId || startedRuns[0]?.runId || ''
      };
    }
    case 'cancel_run': {
      if (!runner) return { ok: false, error: 'experiment_runner_unavailable' };
      const aborted = runner.cancelRun(req.runId);
      return { ok: true, aborted, runId: String(req.runId || '') };
    }
    case 'get_run_events': {
      if (!runner) return { ok: false, events: [], error: 'experiment_runner_unavailable' };
      return {
        ok: true,
        runId: String(req.runId || ''),
        active: runner.hasActiveRun(req.runId),
        events: runner.getRunEvents(req.runId, req.afterSeq || 0)
      };
    }
    default:
      return { ok: false, error: `unknown_eval_action:${action}` };
  }
}

module.exports = {
  listDatasets,
  getDataset,
  createDataset,
  updateDataset,
  deleteDataset,
  listDatasetItems,
  addDatasetItem,
  addDatasetItemFromRequest,
  updateDatasetItem,
  deleteDatasetItem,
  listExperimentRuns,
  getExperimentRun,
  deleteExperimentRun,
  compareExperimentRuns,
  computeRunAggregatesFromResults,
  createExperimentRunner,
  dispatchEvalAction
};
