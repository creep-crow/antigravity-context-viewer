'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const { withPricingDatabaseSync, querySqliteLedgerPageSync } = require('./meter-storage');
const { redactText, redactTranscriptValue, createRedactionStats } = require('./meter-redaction');
const customModelsMod = require('./custom-models');
const customGenerationMod = require('./custom-generation');
const modelPricingMod = require('./model-pricing');

const LLM_JUDGE_SOURCE = 'llm_judge';
const LLM_JUDGE_TELEMETRY_TAG = 'llm_judge';
const DEFAULT_BATCH_CONCURRENCY = 3;
const MAX_BATCH_CONCURRENCY = 5;
const DEFAULT_CALL_TIMEOUT_MS = 30000;
const MIN_CALL_TIMEOUT_MS = 1000;
const MAX_CALL_TIMEOUT_MS = 120000;
const MAX_BATCH_LIMIT = 500;
const MAX_TEMPLATE_KEY_LENGTH = 120;
const MAX_TEMPLATE_NAME_LENGTH = 160;
const MAX_PROMPT_LENGTH = 32000;
const MAX_EXTRACTED_SECTION_CHARS = 24000;

const DEFAULT_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['booleanValue', 'numericValue', 'labels', 'reasoning'],
  properties: {
    booleanValue: { type: 'boolean' },
    numericValue: { type: 'integer', minimum: 1, maximum: 5 },
    labels: {
      type: 'array',
      items: {
        type: 'string',
        enum: ['hallucination', 'wrong_tool', 'slow', 'incomplete', 'helpful', 'accurate']
      }
    },
    reasoning: { type: 'string' }
  }
});

const BUILTIN_EVALUATOR_TEMPLATES = Object.freeze([
  Object.freeze({
    templateKey: 'builtin_correctness',
    name: 'Correctness',
    description:
      'Grades factual accuracy, completeness, and helpfulness of the assistant response.',
    configKey: 'user_feedback',
    scoreName: 'judge_correctness',
    modelSlug: '',
    systemPrompt:
      'You are an impartial LLM-as-a-judge evaluator grading response correctness. Respond ONLY with a valid JSON object matching the required schema: {"booleanValue": boolean, "numericValue": 1-5, "labels": string[], "reasoning": string}. Allowed labels: hallucination, wrong_tool, slow, incomplete, helpful, accurate.',
    userPromptTemplate:
      'Evaluate the correctness and helpfulness of the assistant response.\n\n[Request Input]\n{{input}}\n\n[Assistant Output]\n{{output}}\n\n[Tool Calls]\n{{tool_calls}}\n\n[Metadata]\n{{metadata}}\n\nReturn JSON with booleanValue (true if correct, false otherwise), numericValue (1-5), labels (subset of allowed rubric labels), and concise reasoning.',
    outputSchema: DEFAULT_OUTPUT_SCHEMA,
    temperature: 0,
    maxOutputTokens: 1024,
    isBuiltin: true
  }),
  Object.freeze({
    templateKey: 'builtin_hallucination',
    name: 'Hallucination Detection',
    description:
      'Detects fabricated facts, unsupported claims, or invented APIs/symbols in the assistant response.',
    configKey: 'user_feedback',
    scoreName: 'judge_hallucination',
    modelSlug: '',
    systemPrompt:
      'You are an impartial LLM-as-a-judge evaluator specializing in hallucination detection. Respond ONLY with a valid JSON object matching the required schema: {"booleanValue": boolean, "numericValue": 1-5, "labels": string[], "reasoning": string}. Set booleanValue=true when grounded with no hallucination, false when hallucinated. Allowed labels: hallucination, wrong_tool, slow, incomplete, helpful, accurate.',
    userPromptTemplate:
      'Inspect the assistant response for hallucinations, fabricated APIs, or unsupported claims relative to the input.\n\n[Request Input]\n{{input}}\n\n[Assistant Output]\n{{output}}\n\n[Tool Calls]\n{{tool_calls}}\n\n[Metadata]\n{{metadata}}\n\nReturn JSON with booleanValue (true if grounded/no hallucination, false if hallucinated), numericValue (1=severe hallucination to 5=fully grounded), labels (include "hallucination" if detected, "accurate" if grounded), and concise reasoning.',
    outputSchema: DEFAULT_OUTPUT_SCHEMA,
    temperature: 0,
    maxOutputTokens: 1024,
    isBuiltin: true
  }),
  Object.freeze({
    templateKey: 'builtin_tool_use',
    name: 'Tool-Use Accuracy',
    description:
      'Evaluates whether tool selection, parameters, and handling of tool results are accurate.',
    configKey: 'user_feedback',
    scoreName: 'judge_tool_use',
    modelSlug: '',
    systemPrompt:
      'You are an impartial LLM-as-a-judge evaluator specializing in agent tool-use accuracy. Respond ONLY with a valid JSON object matching the required schema: {"booleanValue": boolean, "numericValue": 1-5, "labels": string[], "reasoning": string}. Allowed labels: hallucination, wrong_tool, slow, incomplete, helpful, accurate.',
    userPromptTemplate:
      'Evaluate whether the assistant selected appropriate tools, passed valid arguments, and used tool outputs properly.\n\n[Request Input]\n{{input}}\n\n[Assistant Output]\n{{output}}\n\n[Tool Calls]\n{{tool_calls}}\n\n[Metadata]\n{{metadata}}\n\nReturn JSON with booleanValue (true if tool usage is accurate, false otherwise), numericValue (1-5), labels (include "wrong_tool" or "incomplete" when applicable, "accurate"/"helpful" when good), and concise reasoning.',
    outputSchema: DEFAULT_OUTPUT_SCHEMA,
    temperature: 0,
    maxOutputTokens: 1024,
    isBuiltin: true
  })
]);

const activeBatchRuns = new Map();

function sanitizeBounded(raw, maxLen) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).replace(/\0/g, '');
  if (!maxLen || cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen);
}

function normalizeTemplateKey(raw) {
  const cleaned = sanitizeBounded(raw, MAX_TEMPLATE_KEY_LENGTH)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned;
}

function clampConcurrency(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_BATCH_CONCURRENCY;
  return Math.min(MAX_BATCH_CONCURRENCY, Math.max(1, Math.floor(n)));
}

function clampTimeoutMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CALL_TIMEOUT_MS;
  return Math.min(MAX_CALL_TIMEOUT_MS, Math.max(MIN_CALL_TIMEOUT_MS, Math.floor(n)));
}

function resolveEvaluatorLedgerPath(options = {}) {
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
  return '';
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function rowToTemplate(row) {
  if (!row || typeof row !== 'object') return null;
  const outputSchema = safeJsonParse(row.output_schema_json, DEFAULT_OUTPUT_SCHEMA);
  return {
    templateKey: String(row.template_key || ''),
    name: String(row.name || row.template_key || ''),
    description: String(row.description || ''),
    configKey: String(row.config_key || 'user_feedback'),
    scoreName: String(row.score_name || row.template_key || ''),
    modelSlug: String(row.model_slug || ''),
    systemPrompt: String(row.system_prompt || ''),
    userPromptTemplate: String(row.user_prompt_template || ''),
    outputSchema:
      outputSchema && typeof outputSchema === 'object' ? outputSchema : DEFAULT_OUTPUT_SCHEMA,
    temperature:
      row.temperature !== null &&
      row.temperature !== undefined &&
      Number.isFinite(Number(row.temperature))
        ? Number(row.temperature)
        : 0,
    maxOutputTokens:
      row.max_output_tokens !== null &&
      row.max_output_tokens !== undefined &&
      Number.isFinite(Number(row.max_output_tokens))
        ? Number(row.max_output_tokens)
        : 1024,
    isBuiltin: Number(row.is_builtin) === 1,
    createdAtMs: Number(row.created_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0
  };
}

function rowToRun(row) {
  if (!row || typeof row !== 'object') return null;
  const filter = safeJsonParse(row.filter_json, {});
  const items = safeJsonParse(row.items_json, []);
  return {
    runId: String(row.run_id || ''),
    templateKey: String(row.template_key || ''),
    modelSlug: String(row.model_slug || ''),
    status: String(row.status || 'pending'),
    filter: filter && typeof filter === 'object' ? filter : {},
    totalCount: Number(row.total_count) || 0,
    completedCount: Number(row.completed_count) || 0,
    failedCount: Number(row.failed_count) || 0,
    telemetryTag: String(row.telemetry_tag || LLM_JUDGE_TELEMETRY_TAG),
    totalInputTokens: Number(row.total_input_tokens) || 0,
    totalOutputTokens: Number(row.total_output_tokens) || 0,
    estimatedCostUsd:
      row.estimated_cost_usd !== null &&
      row.estimated_cost_usd !== undefined &&
      Number.isFinite(Number(row.estimated_cost_usd))
        ? Number(row.estimated_cost_usd)
        : null,
    errorSummary: String(row.error_summary || ''),
    items: Array.isArray(items) ? items : [],
    createdAtMs: Number(row.created_at_ms) || 0,
    startedAtMs: row.started_at_ms ? Number(row.started_at_ms) : null,
    finishedAtMs: row.finished_at_ms ? Number(row.finished_at_ms) : null,
    updatedAtMs: Number(row.updated_at_ms) || 0
  };
}

function readCustomModelsConfig(options = {}) {
  if (options.config && typeof options.config === 'object') {
    return options.config;
  }
  try {
    return customModelsMod.readConfig(options.configPath);
  } catch {
    return { enabled: false, providers: [] };
  }
}

function listEvaluatorModels(options = {}) {
  const cfg = readCustomModelsConfig(options);
  try {
    const engine = customModelsMod.createModels(cfg);
    const active = typeof engine.listActiveModels === 'function' ? engine.listActiveModels() : [];
    const models = active.map((m) => ({
      slug: m.slug,
      family: m.family || '',
      id: m.id,
      upstreamId: m.upstreamId || m.id,
      label: m.label || m.id,
      providerId: m.providerId || '',
      providerName: m.providerName || '',
      protocol: m.protocol || 'chat',
      context: m.context || 128000,
      output: m.output || 8192,
      primary: Boolean(m.primary)
    }));
    return { ok: true, models };
  } catch {
    return { ok: true, models: [] };
  }
}

function resolveJudgeModel(config, modelRef) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  const engine = customModelsMod.createModels(safeConfig);
  const active = typeof engine.listActiveModels === 'function' ? engine.listActiveModels() : [];
  const ref = String(modelRef || '').trim();

  if (!ref) {
    const primary = active.find((m) => m.primary) || active[0] || null;
    if (!primary) {
      throw Object.assign(new Error('No configured judge model available'), {
        code: 'EVALUATOR_MODEL_REQUIRED'
      });
    }
    return engine.select({ model: primary.slug });
  }

  let selected = null;
  try {
    selected = engine.select({ model: ref });
  } catch {
    selected = null;
  }
  if (!selected) {
    const match = active.find(
      (item) =>
        item.slug === ref ||
        item.family === ref ||
        item.id === ref ||
        item.upstreamId === ref ||
        item.label === ref
    );
    if (match) {
      selected = engine.select({ model: match.slug });
    }
  }
  if (!selected) {
    throw Object.assign(new Error(`Configured judge model not found: ${ref}`), {
      code: 'EVALUATOR_MODEL_NOT_FOUND'
    });
  }
  return selected;
}

function listEvaluatorTemplates(options = {}) {
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);
  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const rows = db
          .prepare('SELECT * FROM evaluator_templates ORDER BY is_builtin DESC, template_key ASC')
          .all();
        const templates = rows.map(rowToTemplate).filter(Boolean);
        return {
          ok: true,
          templates: templates.length > 0 ? templates : BUILTIN_EVALUATOR_TEMPLATES.slice()
        };
      } catch (err) {
        if (/no such table/i.test(String(err?.message || ''))) {
          return { ok: true, templates: BUILTIN_EVALUATOR_TEMPLATES.slice() };
        }
        throw err;
      }
    },
    options
  );
  if (!res || res.ok === false) {
    return {
      ok: true,
      templates: BUILTIN_EVALUATOR_TEMPLATES.slice(),
      ...(res?.reason ? { reason: res.reason } : {})
    };
  }
  return res;
}

function getEvaluatorTemplate(templateKey, options = {}) {
  const key = normalizeTemplateKey(templateKey);
  if (!key) return { ok: false, error: 'template_key_required' };
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);
  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const row = db.prepare('SELECT * FROM evaluator_templates WHERE template_key = ?').get(key);
        if (!row) return { ok: false, error: 'template_not_found' };
        return { ok: true, template: rowToTemplate(row) };
      } catch (err) {
        if (/no such table/i.test(String(err?.message || ''))) {
          const builtin = BUILTIN_EVALUATOR_TEMPLATES.find((t) => t.templateKey === key);
          return builtin
            ? { ok: true, template: builtin }
            : { ok: false, error: 'template_not_found' };
        }
        throw err;
      }
    },
    options
  );
  return res || { ok: false, error: 'template_not_found' };
}

function upsertEvaluatorTemplate(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const rawName = sanitizeBounded(src.name || '', MAX_TEMPLATE_NAME_LENGTH).trim();
  const templateKey = normalizeTemplateKey(src.templateKey ?? src.template_key ?? rawName);
  if (!templateKey) {
    return { ok: false, error: 'template_key_required' };
  }
  const name = rawName || templateKey;
  const description = sanitizeBounded(src.description || '', 600).trim();
  const configKey =
    sanitizeBounded(src.configKey ?? src.config_key ?? 'user_feedback', 120).trim() ||
    'user_feedback';
  const scoreName =
    sanitizeBounded(src.scoreName ?? src.score_name ?? templateKey, 120).trim() || templateKey;
  const modelSlug = sanitizeBounded(src.modelSlug ?? src.model_slug ?? '', 256).trim();
  const systemPrompt = sanitizeBounded(
    src.systemPrompt ?? src.system_prompt ?? '',
    MAX_PROMPT_LENGTH
  ).trim();
  const userPromptTemplate = sanitizeBounded(
    src.userPromptTemplate ?? src.user_prompt_template ?? '',
    MAX_PROMPT_LENGTH
  ).trim();

  if (!userPromptTemplate) {
    return { ok: false, error: 'user_prompt_template_required' };
  }

  const rawTemp = src.temperature;
  const temperature =
    rawTemp !== null && rawTemp !== undefined && rawTemp !== '' && Number.isFinite(Number(rawTemp))
      ? Math.min(2, Math.max(0, Number(rawTemp)))
      : 0;
  const rawMaxOut = src.maxOutputTokens ?? src.max_output_tokens;
  const maxOutputTokens =
    rawMaxOut !== null &&
    rawMaxOut !== undefined &&
    rawMaxOut !== '' &&
    Number.isFinite(Number(rawMaxOut))
      ? Math.min(16384, Math.max(64, Math.floor(Number(rawMaxOut))))
      : 1024;

  const outputSchemaObj =
    src.outputSchema && typeof src.outputSchema === 'object'
      ? src.outputSchema
      : src.output_schema && typeof src.output_schema === 'object'
        ? src.output_schema
        : DEFAULT_OUTPUT_SCHEMA;

  if (modelSlug && options.validateModel !== false) {
    const cfg = readCustomModelsConfig(options);
    const active = listEvaluatorModels({ ...options, config: cfg }).models || [];
    if (active.length > 0) {
      try {
        resolveJudgeModel(cfg, modelSlug);
      } catch {
        return { ok: false, error: 'invalid_model_slug' };
      }
    }
  }

  const nowMs = Date.now();
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);
  return withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      const rubricRow = db
        .prepare('SELECT config_key FROM annotation_configs WHERE config_key = ?')
        .get(configKey);
      if (!rubricRow) {
        return { ok: false, error: 'rubric_config_not_found' };
      }

      const existing = db
        .prepare('SELECT is_builtin, created_at_ms FROM evaluator_templates WHERE template_key = ?')
        .get(templateKey);
      const isBuiltin = existing ? Number(existing.is_builtin) : 0;
      const createdAtMs = existing ? Number(existing.created_at_ms) || nowMs : nowMs;

      db.prepare(
        `
        INSERT INTO evaluator_templates (
          template_key, name, description, config_key, score_name, model_slug,
          system_prompt, user_prompt_template, output_schema_json,
          temperature, max_output_tokens, is_builtin, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(template_key) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          config_key = excluded.config_key,
          score_name = excluded.score_name,
          model_slug = excluded.model_slug,
          system_prompt = excluded.system_prompt,
          user_prompt_template = excluded.user_prompt_template,
          output_schema_json = excluded.output_schema_json,
          temperature = excluded.temperature,
          max_output_tokens = excluded.max_output_tokens,
          updated_at_ms = excluded.updated_at_ms
      `
      ).run(
        templateKey,
        name,
        description,
        configKey,
        scoreName,
        modelSlug,
        systemPrompt,
        userPromptTemplate,
        JSON.stringify(outputSchemaObj),
        temperature,
        maxOutputTokens,
        isBuiltin,
        createdAtMs,
        nowMs
      );

      const savedRow = db
        .prepare('SELECT * FROM evaluator_templates WHERE template_key = ?')
        .get(templateKey);
      return { ok: true, template: rowToTemplate(savedRow) };
    },
    options
  );
}

function deleteEvaluatorTemplate(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const templateKey = normalizeTemplateKey(src.templateKey ?? src.template_key ?? '');
  if (!templateKey) {
    return { ok: false, error: 'template_key_required' };
  }
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);
  return withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      const existing = db
        .prepare('SELECT template_key, is_builtin FROM evaluator_templates WHERE template_key = ?')
        .get(templateKey);
      if (!existing) {
        return { ok: false, error: 'template_not_found' };
      }
      if (Number(existing.is_builtin) === 1) {
        return { ok: false, error: 'builtin_template_protected' };
      }
      const info = db
        .prepare('DELETE FROM evaluator_templates WHERE template_key = ?')
        .run(templateKey);
      return { ok: true, deleted: Number(info?.changes || 0), templateKey };
    },
    options
  );
}

function formatSectionValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim().slice(0, MAX_EXTRACTED_SECTION_CHARS);
  try {
    return JSON.stringify(val, null, 2).slice(0, MAX_EXTRACTED_SECTION_CHARS);
  } catch {
    return String(val).slice(0, MAX_EXTRACTED_SECTION_CHARS);
  }
}

function extractRequestForEvaluation(record = {}, extraContext = {}) {
  const rec = record && typeof record === 'object' ? record : {};
  const ctx = extraContext && typeof extraContext === 'object' ? extraContext : {};

  let inputVal =
    ctx.input ?? ctx.prompt ?? rec.input ?? rec.prompt ?? rec.userPrompt ?? rec.requestText ?? null;
  if (!inputVal && Array.isArray(ctx.messages || rec.messages)) {
    const msgs = ctx.messages || rec.messages;
    inputVal = msgs
      .filter(
        (m) => m && typeof m === 'object' && String(m.role || '').toLowerCase() !== 'assistant'
      )
      .map((m) => `${m.role || 'user'}: ${m.text ?? m.content ?? ''}`)
      .join('\n\n');
  }

  let outputVal =
    ctx.output ??
    ctx.response ??
    rec.output ??
    rec.response ??
    rec.assistantResponse ??
    rec.responseText ??
    null;
  if (!outputVal && Array.isArray(ctx.messages || rec.messages)) {
    const msgs = ctx.messages || rec.messages;
    const assistantMsgs = msgs.filter(
      (m) =>
        m &&
        typeof m === 'object' &&
        (String(m.role || '').toLowerCase() === 'assistant' ||
          String(m.role || '').toLowerCase() === 'model')
    );
    if (assistantMsgs.length) {
      outputVal = assistantMsgs.map((m) => String(m.text ?? m.content ?? '')).join('\n\n');
    }
  }

  const toolCalls = ctx.toolCalls ?? rec.toolCalls ?? rec.tools ?? [];
  const metadata = {
    callId: rec.callId || rec.callKey || '',
    cascadeId: rec.cascadeId || rec.sessionId || '',
    stepIndex: rec.stepIndex ?? null,
    model: rec.model || rec.modelExactId || rec.modelLabel || '',
    status: rec.status || (rec.error ? 'error' : 'success'),
    error: rec.error || '',
    inputTokens: rec.inputTokens ?? rec.promptTokens ?? null,
    outputTokens: rec.outputTokens ?? rec.completionTokens ?? null,
    durationSec: rec.e2eDurationSec ?? rec.durationSec ?? null
  };

  return {
    input: inputVal !== null && inputVal !== undefined ? inputVal : '',
    output: outputVal !== null && outputVal !== undefined ? outputVal : '',
    toolCalls: Array.isArray(toolCalls) ? toolCalls : toolCalls ? [toolCalls] : [],
    metadata
  };
}

function redactEvaluationPayload(extracted = {}) {
  const stats = createRedactionStats();
  const redactOpts = { redactSecrets: true, redactPiiAndPaths: true, stats };

  const redactedInputVal =
    typeof extracted.input === 'string'
      ? redactText(extracted.input, redactOpts).text
      : redactTranscriptValue(extracted.input, redactOpts);
  const redactedOutputVal =
    typeof extracted.output === 'string'
      ? redactText(extracted.output, redactOpts).text
      : redactTranscriptValue(extracted.output, redactOpts);
  const redactedToolsVal = redactTranscriptValue(extracted.toolCalls || [], redactOpts);
  const redactedMetadataVal = redactTranscriptValue(extracted.metadata || {}, redactOpts);

  return {
    input: formatSectionValue(redactedInputVal) || '(no captured input text)',
    output: formatSectionValue(redactedOutputVal) || '(no captured output text)',
    toolCalls:
      Array.isArray(redactedToolsVal) && redactedToolsVal.length > 0
        ? formatSectionValue(redactedToolsVal)
        : '(none)',
    metadata: formatSectionValue(redactedMetadataVal),
    redactionStats: stats
  };
}

function renderJudgePrompt(template, redactedPayload) {
  const stats = createRedactionStats();
  const redactOpts = { redactSecrets: true, redactPiiAndPaths: true, stats };
  const rawSystem = String(template?.systemPrompt || '').trim();
  const rawUserTpl = String(template?.userPromptTemplate || '').trim();

  const vars = {
    input: redactedPayload?.input || '',
    output: redactedPayload?.output || '',
    tool_calls: redactedPayload?.toolCalls || '(none)',
    toolCalls: redactedPayload?.toolCalls || '(none)',
    metadata: redactedPayload?.metadata || '{}'
  };

  const renderedUser = rawUserTpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : ''
  );

  // Defense-in-depth: run redactText on the final outbound prompt strings as well.
  const finalSystem = rawSystem ? redactText(rawSystem, redactOpts).text : '';
  const finalUser = redactText(renderedUser, redactOpts).text;

  return {
    systemInstruction: finalSystem,
    userPrompt: finalUser,
    promptRedactionStats: stats
  };
}

function extractJsonObjectText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return '';

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim();
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return text.slice(firstBrace, lastBrace + 1).trim();
  }
  return text;
}

function parseJudgeOutput(rawText, rubricSpec = null) {
  const candidate = extractJsonObjectText(rawText);
  if (!candidate) {
    return { ok: false, error: 'invalid_judge_output:empty_response' };
  }

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    return {
      ok: false,
      error: `invalid_judge_output:malformed_json:${err?.message || 'parse_error'}`
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'invalid_judge_output:expected_json_object' };
  }

  const spec = rubricSpec && typeof rubricSpec === 'object' ? rubricSpec : null;

  let booleanValue = null;
  const rawBool =
    parsed.booleanValue !== undefined
      ? parsed.booleanValue
      : parsed.boolean_value !== undefined
        ? parsed.boolean_value
        : parsed.pass !== undefined
          ? parsed.pass
          : parsed.passed;
  if (rawBool !== undefined && rawBool !== null) {
    if (typeof rawBool !== 'boolean') {
      return { ok: false, error: 'invalid_judge_output:boolean_must_be_boolean' };
    }
    booleanValue = rawBool;
  }

  let numericValue = null;
  const rawNum =
    parsed.numericValue !== undefined
      ? parsed.numericValue
      : parsed.numeric_value !== undefined
        ? parsed.numeric_value
        : parsed.score !== undefined
          ? parsed.score
          : parsed.rating;
  if (rawNum !== undefined && rawNum !== null && rawNum !== '') {
    if (typeof rawNum === 'boolean' || !Number.isFinite(Number(rawNum))) {
      return { ok: false, error: 'invalid_judge_output:numeric_must_be_number' };
    }
    numericValue = Number(rawNum);
    if (spec?.numeric?.enabled !== false && spec?.numeric) {
      const min = Number(spec.numeric.min);
      const max = Number(spec.numeric.max);
      if (Number.isFinite(min) && numericValue < min) {
        return { ok: false, error: `invalid_judge_output:numeric_below_min:${min}` };
      }
      if (Number.isFinite(max) && numericValue > max) {
        return { ok: false, error: `invalid_judge_output:numeric_above_max:${max}` };
      }
    }
  }

  let stringValue = null;
  const rawStr = parsed.stringValue ?? parsed.string_value ?? parsed.category ?? parsed.label;
  if (rawStr !== undefined && rawStr !== null && String(rawStr).trim()) {
    stringValue = sanitizeBounded(rawStr, 256).trim();
  }

  const rawLabels = parsed.labels ?? parsed.categories;
  const labels = [];
  if (rawLabels !== undefined && rawLabels !== null) {
    if (!Array.isArray(rawLabels)) {
      return { ok: false, error: 'invalid_judge_output:labels_must_be_array' };
    }
    const allowedMap =
      Array.isArray(spec?.categorical?.options) && spec.categorical.options.length > 0
        ? new Map(spec.categorical.options.map((opt) => [String(opt).toLowerCase(), String(opt)]))
        : null;
    const seen = new Set();
    for (const item of rawLabels) {
      const clean = sanitizeBounded(item, 64).trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      const canonical = allowedMap && allowedMap.has(lower) ? allowedMap.get(lower) : clean;
      if (!seen.has(lower)) {
        seen.add(lower);
        labels.push(canonical);
      }
    }
  }

  const reasoning = sanitizeBounded(
    parsed.reasoning ?? parsed.explanation ?? parsed.rationale ?? parsed.note ?? '',
    4000
  ).trim();

  if (
    booleanValue === null &&
    numericValue === null &&
    stringValue === null &&
    labels.length === 0
  ) {
    return { ok: false, error: 'invalid_judge_output:no_score_fields' };
  }

  return {
    ok: true,
    parsed: {
      booleanValue,
      numericValue,
      stringValue,
      labels,
      reasoning
    }
  };
}

function estimateJudgeCostUsd(config, resolvedModel, actualModel, usage) {
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = Number(usage.promptTokenCount || 0);
  const cacheReadTokens = Number(usage.cachedContentTokenCount || 0);
  const cacheWriteTokens = Number(usage.cacheWriteTokens || 0);
  const outputTokens = Number(usage.candidatesTokenCount || 0);
  const inputTokens = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);

  let pricing = resolvedModel?.pricing || null;
  if (!pricing) {
    try {
      const matcher = modelPricingMod.index(config || {});
      const matched = matcher({
        model: resolvedModel?.slug || resolvedModel?.id || '',
        responseModel: actualModel || resolvedModel?.upstreamId || resolvedModel?.id || ''
      });
      if (matched?.pricing) pricing = matched.pricing;
    } catch {}
  }
  if (!pricing) {
    pricing =
      modelPricingMod.lookupBuiltInRate(actualModel || '') ||
      modelPricingMod.lookupBuiltInRate(resolvedModel?.upstreamId || '') ||
      modelPricingMod.lookupBuiltInRate(resolvedModel?.id || '') ||
      null;
  }
  if (!pricing) return null;
  const quoted = modelPricingMod.quote(
    pricing,
    {
      inputTokens,
      cacheReadTokens,
      cacheCreationInputTokens: cacheWriteTokens,
      outputTokens
    },
    Date.now()
  );
  return quoted && Number.isFinite(quoted.costUSD) ? quoted.costUSD : null;
}

function defaultConnect(url, transport) {
  return transport === https ? https.globalAgent : http.globalAgent;
}

function createJudgeSseSink({ onSseJson, onAbort }) {
  const emitter = new EventEmitter();
  let buffer = '';
  const sink = Object.assign(emitter, {
    headersSent: false,
    writableEnded: false,
    writableFinished: false,
    writableNeedDrain: false,
    destroyed: false,
    writeHead(_statusCode, _headers) {
      sink.headersSent = true;
    },
    write(chunk) {
      if (sink.destroyed || sink.writableEnded) return false;
      const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
      buffer += str;
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const lines = block.split(/\r?\n/);
        const dataLines = [];
        for (const line of lines) {
          if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length) {
          try {
            const parsed = JSON.parse(dataLines.join('\n'));
            onSseJson(parsed);
          } catch {}
        }
      }
      return true;
    },
    end(chunk) {
      if (chunk) sink.write(chunk);
      sink.writableEnded = true;
      sink.writableFinished = true;
      sink.emit('finish');
    },
    destroy() {
      if (sink.destroyed) return;
      sink.destroyed = true;
      sink.emit('close');
      if (typeof onAbort === 'function') onAbort();
    }
  });
  return sink;
}

async function invokeJudgeModel({
  resolvedModel,
  config,
  systemInstruction,
  userPrompt,
  temperature,
  maxOutputTokens,
  timeoutMs,
  signal,
  connect,
  generateFn
}) {
  const body = {
    contents: [
      {
        role: 'user',
        parts: [{ text: userPrompt }]
      }
    ],
    generationConfig: {
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0,
      maxOutputTokens: Number.isFinite(Number(maxOutputTokens)) ? Number(maxOutputTokens) : 1024
    }
  };
  if (systemInstruction) {
    body.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  const textParts = [];
  let actualModel = '';
  let latestUsage = null;
  let timedOut = false;

  const clientReq = Object.assign(new EventEmitter(), { aborted: false });
  const sink = createJudgeSseSink({
    onSseJson: (parsed) => {
      const resp = parsed?.response;
      if (!resp || typeof resp !== 'object') return;
      if (typeof resp.modelVersion === 'string' && resp.modelVersion.trim()) {
        actualModel = resp.modelVersion.trim();
      }
      if (resp.usageMetadata && typeof resp.usageMetadata === 'object') {
        latestUsage = resp.usageMetadata;
      }
      const parts = resp.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) return;
      for (const part of parts) {
        if (part && typeof part === 'object' && typeof part.text === 'string' && !part.thought) {
          textParts.push(part.text);
        }
      }
    }
  });

  const triggerAbort = () => {
    if (clientReq.aborted) return;
    clientReq.aborted = true;
    clientReq.emit('aborted');
    clientReq.emit('close');
    sink.destroy();
  };

  if (signal) {
    if (signal.aborted) {
      throw Object.assign(new Error('Evaluation canceled'), { code: 'EVALUATION_CANCELED' });
    }
    if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', triggerAbort, { once: true });
    }
  }

  const effectiveTimeoutMs = clampTimeoutMs(timeoutMs);
  const timer = setTimeout(() => {
    timedOut = true;
    triggerAbort();
  }, effectiveTimeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  const gen = typeof generateFn === 'function' ? generateFn : customGenerationMod.generate;
  const conn = typeof connect === 'function' ? connect : defaultConnect;

  try {
    const finalUsage = await gen(
      resolvedModel,
      body,
      true,
      sink,
      conn,
      (meta) => {
        if (meta && typeof meta.actualModel === 'string' && meta.actualModel.trim()) {
          actualModel = meta.actualModel.trim();
        }
        if (meta && meta.usage && typeof meta.usage === 'object') {
          latestUsage = meta.usage;
        }
      },
      clientReq,
      { keepaliveIntervalMs: 0, telemetryTag: LLM_JUDGE_TELEMETRY_TAG }
    );

    if (timedOut) {
      throw Object.assign(new Error(`Judge call timed out after ${effectiveTimeoutMs}ms`), {
        code: 'EVALUATION_TIMEOUT'
      });
    }
    if (signal?.aborted) {
      throw Object.assign(new Error('Evaluation canceled'), { code: 'EVALUATION_CANCELED' });
    }

    const usage = finalUsage || latestUsage || null;
    const inputTokens = Number(usage?.promptTokenCount || 0);
    const outputTokens = Number(usage?.candidatesTokenCount || 0);
    const costUsd = estimateJudgeCostUsd(config, resolvedModel, actualModel, usage);

    return {
      rawText: textParts.join(''),
      telemetry: {
        telemetryTag: LLM_JUDGE_TELEMETRY_TAG,
        model: resolvedModel.slug || resolvedModel.id || '',
        actualModel: actualModel || resolvedModel.upstreamId || resolvedModel.id || '',
        inputTokens,
        outputTokens,
        totalTokens: Number(usage?.totalTokenCount || inputTokens + outputTokens),
        costUsd
      }
    };
  } catch (err) {
    if (timedOut) {
      throw Object.assign(new Error(`Judge call timed out after ${effectiveTimeoutMs}ms`), {
        code: 'EVALUATION_TIMEOUT'
      });
    }
    if (signal?.aborted || err?.code === 'EVALUATION_CANCELED') {
      throw Object.assign(new Error('Evaluation canceled'), { code: 'EVALUATION_CANCELED' });
    }
    const rawMsg = err?.message || String(err);
    const sanitized =
      typeof customGenerationMod.sanitizeProviderErrorSummary === 'function'
        ? customGenerationMod.sanitizeProviderErrorSummary(rawMsg)
        : redactText(rawMsg, { redactSecrets: true, redactPiiAndPaths: true }).text;
    throw Object.assign(new Error(sanitized || 'Judge inference failed'), {
      code: err?.code || 'EVALUATION_INFERENCE_FAILED'
    });
  } finally {
    clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', triggerAbort);
    }
  }
}

function loadCallRecordFromSqlite(callKey, options = {}) {
  const key = sanitizeBounded(callKey, 512).trim();
  if (!key) return null;
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);
  return withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const row = db
          .prepare(
            'SELECT call_key, cascade_id_lower, step_index, model_exact_id, payload FROM calls WHERE call_key = ? OR response_id = ? LIMIT 1'
          )
          .get(key, key);
        if (!row) return null;
        const parsed = safeJsonParse(row.payload, {});
        return {
          ...parsed,
          callId: parsed.callId || row.call_key,
          callKey: row.call_key,
          cascadeId: parsed.cascadeId || row.cascade_id_lower || '',
          stepIndex: parsed.stepIndex ?? row.step_index ?? null,
          modelExactId: parsed.modelExactId || row.model_exact_id || ''
        };
      } catch {
        return null;
      }
    },
    options
  );
}

function loadRubricConfigSpec(configKey, options = {}) {
  const annMod = require('./meter-annotations');
  const res = annMod.listAnnotationConfigs(options);
  const configs = Array.isArray(res?.configs) ? res.configs : [];
  const found = configs.find((c) => c.configKey === configKey);
  return found?.spec || annMod.DEFAULT_USER_FEEDBACK_SPEC;
}

async function evaluateSingleRequest(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const callKey = sanitizeBounded(src.callKey ?? src.call_key ?? src.callId ?? '', 512).trim();
  const cascadeId = sanitizeBounded(src.cascadeId ?? src.sessionId ?? '', 256).trim();
  const stepIndex = src.stepIndex ?? src.step_index ?? null;
  if (!callKey && !(cascadeId && stepIndex !== null && stepIndex !== undefined)) {
    return { ok: false, error: 'target_key_required' };
  }

  const templateKey = normalizeTemplateKey(
    src.templateKey ?? src.template_key ?? 'builtin_correctness'
  );
  const tplRes = getEvaluatorTemplate(templateKey, options);
  if (!tplRes.ok || !tplRes.template) {
    return { ok: false, error: tplRes.error || 'template_not_found' };
  }
  const template = tplRes.template;

  const config = readCustomModelsConfig(options);
  const requestedModelRef = String(
    src.modelSlug ?? src.model_slug ?? src.model ?? template.modelSlug ?? ''
  ).trim();
  let resolvedModel;
  try {
    resolvedModel = resolveJudgeModel(config, requestedModelRef);
  } catch (err) {
    return {
      ok: false,
      error: err?.code || 'evaluator_model_unavailable',
      message: err?.message || ''
    };
  }

  const storedCall = callKey ? loadCallRecordFromSqlite(callKey, options) : null;
  const mergedRecord = {
    ...(storedCall && typeof storedCall === 'object' ? storedCall : {}),
    ...(src.request && typeof src.request === 'object' ? src.request : {}),
    callId: callKey || storedCall?.callId || src.request?.callId || '',
    cascadeId: cascadeId || storedCall?.cascadeId || src.request?.cascadeId || '',
    stepIndex:
      stepIndex !== null && stepIndex !== undefined
        ? stepIndex
        : (storedCall?.stepIndex ?? src.request?.stepIndex ?? null)
  };

  const extracted = extractRequestForEvaluation(mergedRecord, {
    input: src.input,
    output: src.output,
    messages: src.messages,
    toolCalls: src.toolCalls
  });
  const redacted = redactEvaluationPayload(extracted);
  const rendered = renderJudgePrompt(template, redacted);

  let judgeRes;
  try {
    judgeRes = await invokeJudgeModel({
      resolvedModel,
      config,
      systemInstruction: rendered.systemInstruction,
      userPrompt: rendered.userPrompt,
      temperature: src.temperature ?? template.temperature,
      maxOutputTokens: src.maxOutputTokens ?? template.maxOutputTokens,
      timeoutMs: src.timeoutMs ?? options.timeoutMs,
      signal: src.signal || options.signal,
      connect: options.connect,
      generateFn: options.generateFn
    });
  } catch (err) {
    return {
      ok: false,
      error: err?.code || 'evaluation_failed',
      message: err?.message || 'Judge call failed',
      telemetryTag: LLM_JUDGE_TELEMETRY_TAG
    };
  }

  const rubricSpec = loadRubricConfigSpec(template.configKey, options);
  const parsedRes = parseJudgeOutput(judgeRes.rawText, rubricSpec);
  if (!parsedRes.ok) {
    return {
      ok: false,
      error: parsedRes.error,
      message: `Malformed judge output: ${parsedRes.error}`,
      telemetry: judgeRes.telemetry,
      redactionStats: redacted.redactionStats
    };
  }

  const annMod = require('./meter-annotations');
  const saveRes = annMod.upsertRequestAnnotation(
    {
      callKey: mergedRecord.callId,
      cascadeId: mergedRecord.cascadeId,
      stepIndex: mergedRecord.stepIndex,
      configKey: template.configKey,
      scoreName: template.scoreName || template.templateKey,
      booleanValue: parsedRes.parsed.booleanValue,
      numericValue: parsedRes.parsed.numericValue,
      stringValue: parsedRes.parsed.stringValue,
      labels: parsedRes.parsed.labels,
      note: parsedRes.parsed.reasoning,
      source: LLM_JUDGE_SOURCE
    },
    options
  );

  if (!saveRes || !saveRes.ok) {
    return {
      ok: false,
      error: saveRes?.error || 'annotation_save_failed',
      telemetry: judgeRes.telemetry
    };
  }

  return {
    ok: true,
    callKey: mergedRecord.callId,
    templateKey: template.templateKey,
    annotation: saveRes.annotation,
    summary: saveRes.summary,
    parsed: parsedRes.parsed,
    telemetry: judgeRes.telemetry,
    redactionStats: redacted.redactionStats
  };
}

function resolveBatchTargets(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const limit = Math.min(MAX_BATCH_LIMIT, Math.max(1, Number(src.limit) || MAX_BATCH_LIMIT));

  if (Array.isArray(src.callKeys) && src.callKeys.length > 0) {
    const seen = new Set();
    const targets = [];
    for (const raw of src.callKeys) {
      const ck = sanitizeBounded(raw, 512).trim();
      if (!ck || seen.has(ck)) continue;
      seen.add(ck);
      targets.push({ callKey: ck });
      if (targets.length >= limit) break;
    }
    return {
      targets,
      totalMatching: targets.length,
      filter: { callKeys: targets.map((t) => t.callKey) }
    };
  }

  const filter = src.filter && typeof src.filter === 'object' ? src.filter : {};
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);
  const page = querySqliteLedgerPageSync(ledgerJsonPath, { ...filter, offset: 0, limit }, options);
  const records = Array.isArray(page?.records) ? page.records : [];
  const targets = records
    .map((r) => ({
      callKey: String(r.callId || r.callKey || '').trim(),
      cascadeId: String(r.cascadeId || r.sessionId || '').trim(),
      stepIndex: r.stepIndex ?? null,
      request: r
    }))
    .filter((t) => t.callKey);

  return {
    targets,
    totalMatching: Number(page?.totalCount) || targets.length,
    filter
  };
}

function previewBatchEvaluation(payload = {}, options = {}) {
  const resolved = resolveBatchTargets(payload, options);
  return {
    ok: true,
    estimatedCount: resolved.targets.length,
    totalMatching: resolved.totalMatching,
    maxBatchLimit: MAX_BATCH_LIMIT
  };
}

function updateRunInSqlite(runId, patch, options = {}) {
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);
  const nowMs = Date.now();
  return withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      const existing = db.prepare('SELECT * FROM evaluation_runs WHERE run_id = ?').get(runId);
      if (!existing) return null;
      const nextStatus = patch.status !== undefined ? patch.status : existing.status;
      const completedCount =
        patch.completedCount !== undefined ? patch.completedCount : existing.completed_count;
      const failedCount =
        patch.failedCount !== undefined ? patch.failedCount : existing.failed_count;
      const totalInputTokens =
        patch.totalInputTokens !== undefined ? patch.totalInputTokens : existing.total_input_tokens;
      const totalOutputTokens =
        patch.totalOutputTokens !== undefined
          ? patch.totalOutputTokens
          : existing.total_output_tokens;
      const estimatedCostUsd =
        patch.estimatedCostUsd !== undefined ? patch.estimatedCostUsd : existing.estimated_cost_usd;
      const errorSummary =
        patch.errorSummary !== undefined ? patch.errorSummary : existing.error_summary;
      const itemsJson =
        patch.items !== undefined ? JSON.stringify(patch.items) : existing.items_json;
      const finishedAtMs =
        patch.finishedAtMs !== undefined ? patch.finishedAtMs : existing.finished_at_ms;

      db.prepare(
        `
        UPDATE evaluation_runs
        SET status = ?, completed_count = ?, failed_count = ?,
            total_input_tokens = ?, total_output_tokens = ?, estimated_cost_usd = ?,
            error_summary = ?, items_json = ?, finished_at_ms = ?, updated_at_ms = ?
        WHERE run_id = ?
      `
      ).run(
        nextStatus,
        completedCount,
        failedCount,
        totalInputTokens,
        totalOutputTokens,
        estimatedCostUsd,
        errorSummary,
        itemsJson,
        finishedAtMs,
        nowMs,
        runId
      );
      const updated = db.prepare('SELECT * FROM evaluation_runs WHERE run_id = ?').get(runId);
      return rowToRun(updated);
    },
    options
  );
}

function getEvaluationRun(runId, options = {}) {
  const id = sanitizeBounded(runId, 128).trim();
  if (!id) return { ok: false, error: 'run_id_required' };
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);
  return withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const row = db.prepare('SELECT * FROM evaluation_runs WHERE run_id = ?').get(id);
        if (!row) return { ok: false, error: 'run_not_found' };
        return { ok: true, run: rowToRun(row) };
      } catch (err) {
        if (/no such table/i.test(String(err?.message || ''))) {
          return { ok: false, error: 'run_not_found' };
        }
        throw err;
      }
    },
    options
  );
}

function listEvaluationRuns(payload = {}, options = {}) {
  const limit = Math.min(100, Math.max(1, Number(payload?.limit) || 20));
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);
  return withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const rows = db
          .prepare('SELECT * FROM evaluation_runs ORDER BY created_at_ms DESC LIMIT ?')
          .all(limit);
        return { ok: true, runs: rows.map(rowToRun).filter(Boolean) };
      } catch (err) {
        if (/no such table/i.test(String(err?.message || ''))) {
          return { ok: true, runs: [] };
        }
        throw err;
      }
    },
    options
  );
}

function cancelEvaluationRun(runId, options = {}) {
  const id = sanitizeBounded(runId, 128).trim();
  if (!id) return { ok: false, error: 'run_id_required' };
  const active = activeBatchRuns.get(id);
  if (active && active.controller && !active.controller.signal.aborted) {
    active.controller.abort();
  }
  const updated = updateRunInSqlite(id, { status: 'canceled', finishedAtMs: Date.now() }, options);
  if (!updated) {
    return { ok: false, error: 'run_not_found' };
  }
  return { ok: true, run: updated };
}

async function startBatchEvaluation(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const templateKey = normalizeTemplateKey(
    src.templateKey ?? src.template_key ?? 'builtin_correctness'
  );
  const tplRes = getEvaluatorTemplate(templateKey, options);
  if (!tplRes.ok || !tplRes.template) {
    return { ok: false, error: tplRes.error || 'template_not_found' };
  }
  const template = tplRes.template;

  const config = readCustomModelsConfig(options);
  const requestedModelRef = String(
    src.modelSlug ?? src.model_slug ?? src.model ?? template.modelSlug ?? ''
  ).trim();
  let resolvedModel;
  try {
    resolvedModel = resolveJudgeModel(config, requestedModelRef);
  } catch (err) {
    return {
      ok: false,
      error: err?.code || 'evaluator_model_unavailable',
      message: err?.message || ''
    };
  }

  const { targets, filter } = resolveBatchTargets(src, options);
  const concurrency = clampConcurrency(src.concurrency);
  const timeoutMs = clampTimeoutMs(src.timeoutMs ?? options.timeoutMs);
  const runId = `eval_${crypto.randomBytes(8).toString('hex')}`;
  const nowMs = Date.now();
  const ledgerJsonPath = resolveEvaluatorLedgerPath(options);

  const initialStatus = targets.length === 0 ? 'completed' : 'running';
  const initialRun = withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      db.prepare(
        `
        INSERT INTO evaluation_runs (
          run_id, template_key, model_slug, status, filter_json,
          total_count, completed_count, failed_count, telemetry_tag,
          total_input_tokens, total_output_tokens, estimated_cost_usd,
          error_summary, items_json, created_at_ms, started_at_ms, finished_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, 0, 0, 0, '', '[]', ?, ?, ?, ?)
      `
      ).run(
        runId,
        template.templateKey,
        resolvedModel.slug || resolvedModel.id || requestedModelRef,
        initialStatus,
        JSON.stringify(filter || {}),
        targets.length,
        LLM_JUDGE_TELEMETRY_TAG,
        nowMs,
        nowMs,
        targets.length === 0 ? nowMs : null,
        nowMs
      );
      const row = db.prepare('SELECT * FROM evaluation_runs WHERE run_id = ?').get(runId);
      return rowToRun(row);
    },
    options
  );

  if (targets.length === 0) {
    return { ok: true, runId, run: initialRun };
  }

  const controller = new AbortController();
  const itemResults = [];
  let completedCount = 0;
  let failedCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let hasCost = false;
  let lastError = '';
  let nextIdx = 0;

  const runWorker = async () => {
    while (true) {
      if (controller.signal.aborted) break;
      const idx = nextIdx++;
      if (idx >= targets.length) break;
      const target = targets[idx];
      const res = await evaluateSingleRequest(
        {
          callKey: target.callKey,
          cascadeId: target.cascadeId,
          stepIndex: target.stepIndex,
          request: target.request,
          templateKey: template.templateKey,
          modelSlug: resolvedModel.slug || resolvedModel.id || requestedModelRef,
          timeoutMs,
          signal: controller.signal
        },
        { ...options, config }
      );

      if (controller.signal.aborted) break;

      if (res.telemetry) {
        totalInputTokens += Number(res.telemetry.inputTokens || 0);
        totalOutputTokens += Number(res.telemetry.outputTokens || 0);
        if (res.telemetry.costUsd !== null && Number.isFinite(Number(res.telemetry.costUsd))) {
          totalCostUsd += Number(res.telemetry.costUsd);
          hasCost = true;
        }
      }

      if (res.ok) {
        completedCount += 1;
        itemResults.push({
          callKey: target.callKey,
          status: 'completed',
          annotationId: res.annotation?.annotationId || ''
        });
      } else {
        failedCount += 1;
        lastError = res.message || res.error || 'evaluation_failed';
        itemResults.push({
          callKey: target.callKey,
          status: 'failed',
          error: res.error || 'evaluation_failed',
          message: res.message || ''
        });
      }

      updateRunInSqlite(
        runId,
        {
          completedCount,
          failedCount,
          totalInputTokens,
          totalOutputTokens,
          estimatedCostUsd: hasCost ? Number(totalCostUsd.toFixed(6)) : null,
          errorSummary: lastError,
          items: itemResults.slice(-200)
        },
        options
      );
    }
  };

  const workerCount = Math.min(concurrency, targets.length);
  const runPromise = Promise.all(Array.from({ length: workerCount }, () => runWorker()))
    .then(() => {
      const finalStatus = controller.signal.aborted
        ? 'canceled'
        : completedCount === 0 && failedCount > 0
          ? 'failed'
          : 'completed';
      updateRunInSqlite(
        runId,
        {
          status: finalStatus,
          completedCount,
          failedCount,
          totalInputTokens,
          totalOutputTokens,
          estimatedCostUsd: hasCost ? Number(totalCostUsd.toFixed(6)) : null,
          errorSummary: lastError,
          items: itemResults.slice(-200),
          finishedAtMs: Date.now()
        },
        options
      );
    })
    .catch((err) => {
      updateRunInSqlite(
        runId,
        {
          status: controller.signal.aborted ? 'canceled' : 'failed',
          errorSummary: err?.message || 'batch_evaluation_failed',
          finishedAtMs: Date.now()
        },
        options
      );
    })
    .finally(() => {
      activeBatchRuns.delete(runId);
    });

  activeBatchRuns.set(runId, { controller, promise: runPromise });

  if (src.awaitCompletion === true) {
    await runPromise;
    const finalRes = getEvaluationRun(runId, options);
    return { ok: true, runId, run: finalRes.run || initialRun };
  }

  return { ok: true, runId, run: initialRun };
}

async function waitForEvaluationRun(runId) {
  const active = activeBatchRuns.get(String(runId || ''));
  if (active && active.promise) {
    await active.promise;
  }
}

module.exports = {
  LLM_JUDGE_SOURCE,
  LLM_JUDGE_TELEMETRY_TAG,
  DEFAULT_BATCH_CONCURRENCY,
  MAX_BATCH_CONCURRENCY,
  DEFAULT_CALL_TIMEOUT_MS,
  MAX_BATCH_LIMIT,
  DEFAULT_OUTPUT_SCHEMA,
  BUILTIN_EVALUATOR_TEMPLATES,
  listEvaluatorTemplates,
  getEvaluatorTemplate,
  upsertEvaluatorTemplate,
  deleteEvaluatorTemplate,
  listEvaluatorModels,
  extractRequestForEvaluation,
  redactEvaluationPayload,
  renderJudgePrompt,
  parseJudgeOutput,
  evaluateSingleRequest,
  previewBatchEvaluation,
  startBatchEvaluation,
  getEvaluationRun,
  listEvaluationRuns,
  cancelEvaluationRun,
  waitForEvaluationRun
};
