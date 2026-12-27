'use strict';

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const customModelsMod = require('./custom-models');
const customGenerationMod = require('./custom-generation');
const modelPricingMod = require('./model-pricing');
const { redactText, redactTranscriptValue, createRedactionStats } = require('./meter-redaction');

const VALID_EFFORT_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const MAX_REPLAY_MESSAGES = 120;
const MAX_REPLAY_SYSTEM_CHARS = 120000;
const MAX_REPLAY_MESSAGE_CHARS = 120000;
const MAX_REPLAY_TOOLS = 64;
const MAX_CONCURRENT_REPLAYS_PER_SENDER = 4;

function finiteNonNeg(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeEffort(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  return VALID_EFFORT_LEVELS.has(s) ? s : '';
}

function normalizeTemperature(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  if (n < 0 || n > 2) return null;
  return Math.round(n * 100) / 100;
}

function extractTextFromStepParts(parts) {
  if (!Array.isArray(parts)) return '';
  const out = [];
  for (const p of parts) {
    if (!p) continue;
    if (typeof p === 'string' && p.trim()) {
      out.push(p);
    } else if (typeof p === 'object' && typeof p.text === 'string' && p.text.trim() && !p.thought) {
      out.push(p.text);
    }
  }
  return out.join('\n').trim();
}

function extractToolDeclarationsFromSources(timeline, turnState) {
  const out = [];
  const seen = new Set();
  const pushTool = (t) => {
    if (!t || typeof t !== 'object' || out.length >= MAX_REPLAY_TOOLS) return;
    const name = String(t.name || t.function?.name || '').trim();
    if (!name || seen.has(name)) return;
    seen.add(name);
    const description = String(t.description || t.function?.description || '').trim();
    const parameters = t.parametersJsonSchema ||
      t.parameters ||
      t.input_schema ||
      t.function?.parameters || {
        type: 'object',
        properties: {}
      };
    out.push({ name, description, parameters });
  };

  const candidates = [
    turnState?.tools,
    turnState?.toolDeclarations,
    timeline?.tools,
    timeline?.toolDeclarations,
    timeline?.contextFromDb?.tools
  ];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (Array.isArray(item?.functionDeclarations)) {
        for (const fd of item.functionDeclarations) pushTool(fd);
      } else {
        pushTool(item);
      }
    }
  }
  return out;
}

function extractSystemInstructionFromSources(timeline, turnState, request) {
  const directCandidates = [
    request?.systemInstruction,
    request?.systemPrompt,
    turnState?.systemInstruction,
    turnState?.systemPrompt,
    timeline?.systemInstruction,
    timeline?.systemPrompt,
    timeline?.contextFromDb?.systemPrompt,
    timeline?.contextFromDb?.systemInstruction
  ];
  for (const cand of directCandidates) {
    if (typeof cand === 'string' && cand.trim()) {
      return cand.trim().slice(0, MAX_REPLAY_SYSTEM_CHARS);
    }
    if (cand && typeof cand === 'object' && Array.isArray(cand.parts)) {
      const joined = extractTextFromStepParts(cand.parts);
      if (joined) return joined.slice(0, MAX_REPLAY_SYSTEM_CHARS);
    }
  }
  const steps = Array.isArray(turnState?.steps)
    ? turnState.steps
    : Array.isArray(turnState?.tailSteps)
      ? turnState.tailSteps
      : [];
  for (const st of steps) {
    const sys = st?.systemPrompt || st?.systemInstruction || st?.metadata?.systemPrompt;
    if (typeof sys === 'string' && sys.trim()) {
      return sys.trim().slice(0, MAX_REPLAY_SYSTEM_CHARS);
    }
  }
  return '';
}

function normalizeMessageList(rawMessages) {
  const out = [];
  if (!Array.isArray(rawMessages)) return out;
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object' || out.length >= MAX_REPLAY_MESSAGES) continue;
    const rawRole = String(item.role || '').toLowerCase();
    const role = rawRole === 'assistant' || rawRole === 'model' ? 'assistant' : 'user';
    const text = String(item.text ?? item.content ?? '').trim();
    if (!text) continue;
    out.push({ role, text: text.slice(0, MAX_REPLAY_MESSAGE_CHARS) });
  }
  return out;
}

function extractMessagesFromTurnState(turnState, stepIndex) {
  const rawSteps = Array.isArray(turnState?.steps)
    ? turnState.steps
    : Array.isArray(turnState?.tailSteps)
      ? turnState.tailSteps
      : [];
  if (!rawSteps.length) return [];
  const stepOffset = Number.isInteger(Number(turnState?.stepOffset))
    ? Number(turnState.stepOffset)
    : 0;
  const maxStep = Number.isInteger(Number(stepIndex)) ? Number(stepIndex) : null;
  const messages = [];

  for (let i = 0; i < rawSteps.length; i += 1) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    const idx = Number.isInteger(Number(st.stepIndex)) ? Number(st.stepIndex) : stepOffset + i;
    if (maxStep !== null && idx > maxStep) break;

    const userText =
      (typeof st.userInput?.userResponse === 'string' ? st.userInput.userResponse : '') ||
      (typeof st.userInput?.text === 'string' ? st.userInput.text : '') ||
      extractTextFromStepParts(st.userInput?.items) ||
      (st.role === 'user' && typeof st.text === 'string' ? st.text : '');
    if (userText && userText.trim()) {
      messages.push({ role: 'user', text: userText.trim() });
      continue;
    }

    // When targeting a specific generation stepIndex, stop before that step's own assistant response
    // so the replay re-generates from the input context leading into that step.
    if (maxStep !== null && idx === maxStep) continue;

    const assistantText =
      (typeof st.plannerResponse?.response === 'string' ? st.plannerResponse.response : '') ||
      (typeof st.plannerResponse?.modifiedResponse === 'string'
        ? st.plannerResponse.modifiedResponse
        : '') ||
      (typeof st.plannerResponse?.text === 'string' ? st.plannerResponse.text : '') ||
      ((st.role === 'assistant' || st.role === 'model') && typeof st.text === 'string'
        ? st.text
        : '');
    if (assistantText && assistantText.trim()) {
      messages.push({ role: 'assistant', text: assistantText.trim() });
    }
  }
  return normalizeMessageList(messages);
}

function extractMessagesFromTimeline(timeline, stepIndex) {
  if (!timeline || typeof timeline !== 'object') return [];
  const maxStep = Number.isInteger(Number(stepIndex)) ? Number(stepIndex) : null;

  if (Array.isArray(timeline.recentConversationTurns) && timeline.recentConversationTurns.length) {
    const fromRecent = [];
    for (const tr of timeline.recentConversationTurns) {
      if (!tr || typeof tr !== 'object') continue;
      if (
        maxStep !== null &&
        Number.isInteger(Number(tr.stepIndex)) &&
        Number(tr.stepIndex) > maxStep
      ) {
        break;
      }
      const rawRole = String(tr.role || '').toLowerCase();
      const role = rawRole === 'assistant' || rawRole === 'model' ? 'assistant' : 'user';
      if (
        maxStep !== null &&
        Number.isInteger(Number(tr.stepIndex)) &&
        Number(tr.stepIndex) === maxStep &&
        role === 'assistant'
      ) {
        continue;
      }
      const text = String(tr.text || '').trim();
      if (text) fromRecent.push({ role, text });
    }
    if (fromRecent.length) return normalizeMessageList(fromRecent);
  }

  if (Array.isArray(timeline.turns) && timeline.turns.length) {
    const fromTurns = [];
    for (const t of timeline.turns) {
      if (!t || typeof t !== 'object') continue;
      const tStep = Number.isInteger(Number(t.stepIndex)) ? Number(t.stepIndex) : null;
      if (maxStep !== null && tStep !== null && tStep > maxStep) break;
      const userPrompt = String(t.fullText || t.userPrompt || t.prompt || t.preview || '').trim();
      if (userPrompt) fromTurns.push({ role: 'user', text: userPrompt });
      const assistantResp = String(t.assistantResponse || t.responsePreview || '').trim();
      if (assistantResp && (maxStep === null || tStep === null || tStep < maxStep)) {
        fromTurns.push({ role: 'assistant', text: assistantResp });
      }
    }
    if (fromTurns.length) return normalizeMessageList(fromTurns);
  }

  return [];
}

function buildBaselineMetrics(request = {}) {
  const ttftSec = finiteNonNeg(request.ttftSec);
  const ttftMs =
    finiteNonNeg(request.ttftMs) ?? (ttftSec !== null ? Math.round(ttftSec * 1000) : null);
  const durationSec = finiteNonNeg(request.durationSec);
  const durationMs =
    finiteNonNeg(request.durationMs) ??
    (durationSec !== null ? Math.round(durationSec * 1000) : null);
  const inputTokens = finiteNonNeg(request.inputTokens ?? request.promptTokens);
  const outputTokens = finiteNonNeg(request.outputTokens ?? request.completionTokens);
  const cacheReadTokens = finiteNonNeg(
    request.cacheReadTokens ?? request.cacheTokens ?? request.cachedContentTokenCount
  );
  const totalTokens =
    finiteNonNeg(request.totalTokens) ??
    (inputTokens !== null || outputTokens !== null
      ? (inputTokens || 0) + (cacheReadTokens || 0) + (outputTokens || 0)
      : null);
  const costUsd = finiteNonNeg(request.costUsd ?? request.estimatedCostUsd ?? request.costUSD);
  return {
    model: String(request.model || request.modelExactId || '').trim(),
    modelLabel: String(request.modelLabel || request.model || '').trim(),
    ttftMs,
    durationMs,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens,
    costUsd,
    status: String(request.status || '').trim(),
    error: request.error ? String(request.error) : '',
    callId: String(request.callId || '').trim(),
    cascadeId: String(request.cascadeId || '').trim(),
    stepIndex: Number.isInteger(Number(request.stepIndex)) ? Number(request.stepIndex) : null
  };
}

function extractAssistantTextFromStep(st) {
  if (!st || typeof st !== 'object') return '';
  const assistantText =
    (typeof st.plannerResponse?.response === 'string' ? st.plannerResponse.response : '') ||
    (typeof st.plannerResponse?.modifiedResponse === 'string'
      ? st.plannerResponse.modifiedResponse
      : '') ||
    (typeof st.plannerResponse?.text === 'string' ? st.plannerResponse.text : '') ||
    ((st.role === 'assistant' || st.role === 'model') && typeof st.text === 'string'
      ? st.text
      : '');
  return assistantText ? assistantText.trim() : '';
}

function extractBaselineResponseText(timeline, turnState, request, stepIndex) {
  const directCandidates = [
    request?.baselineResponseText,
    request?.assistantResponse,
    request?.responseText,
    request?.response
  ];
  for (const cand of directCandidates) {
    if (typeof cand === 'string' && cand.trim()) {
      return cand.trim().slice(0, MAX_REPLAY_MESSAGE_CHARS);
    }
  }

  const targetStep = Number.isInteger(Number(stepIndex)) ? Number(stepIndex) : null;
  if (targetStep === null) return '';

  const rawSteps = Array.isArray(turnState?.steps)
    ? turnState.steps
    : Array.isArray(turnState?.tailSteps)
      ? turnState.tailSteps
      : [];
  if (rawSteps.length) {
    const stepOffset = Number.isInteger(Number(turnState?.stepOffset))
      ? Number(turnState.stepOffset)
      : 0;
    for (let i = 0; i < rawSteps.length; i += 1) {
      const st = rawSteps[i];
      if (!st || typeof st !== 'object') continue;
      const idx = Number.isInteger(Number(st.stepIndex)) ? Number(st.stepIndex) : stepOffset + i;
      if (idx === targetStep) {
        const text = extractAssistantTextFromStep(st);
        if (text) return text.slice(0, MAX_REPLAY_MESSAGE_CHARS);
      }
    }
  }

  if (Array.isArray(timeline?.recentConversationTurns)) {
    for (const tr of timeline.recentConversationTurns) {
      if (!tr || typeof tr !== 'object') continue;
      if (!Number.isInteger(Number(tr.stepIndex)) || Number(tr.stepIndex) !== targetStep) continue;
      const rawRole = String(tr.role || '').toLowerCase();
      if (rawRole === 'assistant' || rawRole === 'model') {
        const text = String(tr.text || '').trim();
        if (text) return text.slice(0, MAX_REPLAY_MESSAGE_CHARS);
      }
    }
  }

  if (Array.isArray(timeline?.turns)) {
    for (const t of timeline.turns) {
      if (!t || typeof t !== 'object') continue;
      if (!Number.isInteger(Number(t.stepIndex)) || Number(t.stepIndex) !== targetStep) continue;
      const resp = String(t.assistantResponse || t.responsePreview || '').trim();
      if (resp) return resp.slice(0, MAX_REPLAY_MESSAGE_CHARS);
    }
  }

  return '';
}

function hydrateReplayContext({
  timeline = null,
  turnState = null,
  request = {},
  stepIndex = null
} = {}) {
  const targetStep =
    stepIndex !== null && stepIndex !== undefined && Number.isInteger(Number(stepIndex))
      ? Number(stepIndex)
      : Number.isInteger(Number(request?.stepIndex))
        ? Number(request.stepIndex)
        : null;

  const systemInstruction = extractSystemInstructionFromSources(timeline, turnState, request);
  const tools = extractToolDeclarationsFromSources(timeline, turnState);

  let messages = [];
  if (Array.isArray(request?.messages) && request.messages.length) {
    messages = normalizeMessageList(request.messages);
  }
  if (!messages.length) {
    messages = extractMessagesFromTurnState(turnState, targetStep);
  }
  if (!messages.length) {
    messages = extractMessagesFromTimeline(timeline, targetStep);
  }

  const metadataOnly = messages.length === 0;
  if (metadataOnly) {
    messages = [{ role: 'user', text: '' }];
  }

  const baselineResponseText = extractBaselineResponseText(
    timeline,
    turnState,
    request,
    targetStep
  );

  return {
    systemInstruction,
    messages,
    tools,
    metadataOnly,
    baseline: buildBaselineMetrics(request),
    baselineResponseText,
    stepIndex: targetStep
  };
}

function listReplayModels(config) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  const engine = customModelsMod.createModels(safeConfig);
  const activeModels =
    typeof engine.listActiveModels === 'function' ? engine.listActiveModels() : [];
  return activeModels.map((m) => ({
    slug: m.slug,
    family: m.family || '',
    id: m.id,
    upstreamId: m.upstreamId || m.id,
    label: m.label || m.id,
    providerId: m.providerId || '',
    providerName: m.providerName || '',
    protocol: m.protocol || 'chat',
    effort: m.effort || '',
    context: m.context || 128000,
    output: m.output || 8192,
    primary: Boolean(m.primary)
  }));
}

function resolveReplayModel(config, modelRef, overrides = {}) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  const engine = customModelsMod.createModels(safeConfig);
  const ref = String(modelRef || '').trim();
  if (!ref) {
    throw Object.assign(new Error('Target model is required'), { code: 'REPLAY_MODEL_REQUIRED' });
  }
  let selected = null;
  try {
    selected = engine.select({ model: ref });
  } catch {
    selected = null;
  }
  if (!selected) {
    const active = typeof engine.listActiveModels === 'function' ? engine.listActiveModels() : [];
    const fallbackMatch = active.find(
      (item) =>
        item.slug === ref ||
        item.family === ref ||
        item.id === ref ||
        item.upstreamId === ref ||
        item.label === ref
    );
    if (fallbackMatch) {
      selected = engine.select({ model: fallbackMatch.slug });
    }
  }
  if (!selected) {
    throw Object.assign(new Error(`Configured external model not found: ${ref}`), {
      code: 'REPLAY_MODEL_NOT_FOUND'
    });
  }
  const effort = normalizeEffort(overrides.effort);
  return {
    ...selected,
    ...(effort ? { effort, thinking: effort === 'none' ? false : selected.thinking } : {})
  };
}

const SCHEMA_VALUE_KEYWORDS = new Set(['default', 'example', 'examples', 'const', 'enum']);
const SCHEMA_PROPERTY_MAP_KEYWORDS = new Set(['properties', 'dependentSchemas']);
const SCHEMA_PASSTHROUGH_KEYWORDS = new Set([
  'items',
  'prefixItems',
  'additionalItems',
  'contains',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'additionalProperties'
]);

function redactSchemaString(value, fieldNames, redactionStats) {
  const names = Array.isArray(fieldNames) ? fieldNames : fieldNames ? [fieldNames] : [];
  for (const name of names) {
    if (!name) continue;
    const wrapped = redactTranscriptValue(
      { [name]: value },
      { redactSecrets: true, stats: redactionStats }
    );
    const values = Object.values(wrapped);
    const nextVal = values.length ? values[0] : value;
    if (nextVal !== value) {
      return nextVal;
    }
  }
  return redactText(value, { redactSecrets: true, stats: redactionStats }).text;
}

function appendFieldContext(fieldNames, key) {
  if (!key) return fieldNames;
  if (!fieldNames.length) return [key];
  if (fieldNames[0] === key) return fieldNames;
  return [key, ...fieldNames.filter((item) => item !== key)];
}

function redactToolSchemaValue(
  value,
  redactionStats,
  ancestors = new WeakSet(),
  context = { fieldNames: [], inValuePosition: false }
) {
  const fieldNames = Array.isArray(context?.fieldNames) ? context.fieldNames : [];
  const inValuePosition = context?.inValuePosition === true;
  if (typeof value === 'string') {
    return redactSchemaString(value, inValuePosition ? fieldNames : [], redactionStats);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (ancestors.has(value)) {
    return Array.isArray(value) ? [] : {};
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        redactToolSchemaValue(item, redactionStats, ancestors, { fieldNames, inValuePosition })
      );
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (
        !inValuePosition &&
        SCHEMA_PROPERTY_MAP_KEYWORDS.has(k) &&
        v &&
        typeof v === 'object' &&
        !Array.isArray(v)
      ) {
        if (ancestors.has(v)) {
          out[k] = {};
          continue;
        }
        ancestors.add(v);
        try {
          const propMap = {};
          for (const [propName, propSchema] of Object.entries(v)) {
            if (typeof propSchema === 'string') {
              propMap[propName] = redactSchemaString(propSchema, [propName], redactionStats);
            } else {
              propMap[propName] = redactToolSchemaValue(propSchema, redactionStats, ancestors, {
                fieldNames: [propName],
                inValuePosition: false
              });
            }
          }
          out[k] = propMap;
        } finally {
          ancestors.delete(v);
        }
        continue;
      }

      if (!inValuePosition && SCHEMA_VALUE_KEYWORDS.has(k)) {
        out[k] = redactToolSchemaValue(v, redactionStats, ancestors, {
          fieldNames,
          inValuePosition: true
        });
        continue;
      }

      if (!inValuePosition && SCHEMA_PASSTHROUGH_KEYWORDS.has(k)) {
        out[k] = redactToolSchemaValue(v, redactionStats, ancestors, {
          fieldNames,
          inValuePosition: false
        });
        continue;
      }

      if (typeof v === 'string') {
        const candidateNames = inValuePosition ? appendFieldContext(fieldNames, k) : [k];
        out[k] = redactSchemaString(v, candidateNames, redactionStats);
      } else {
        out[k] = redactToolSchemaValue(v, redactionStats, ancestors, {
          fieldNames: inValuePosition ? appendFieldContext(fieldNames, k) : [k],
          inValuePosition
        });
      }
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function buildReplayGenerationBody({
  systemInstruction = '',
  messages = [],
  tools = [],
  temperature = null,
  maxOutputTokens = null,
  redactSecrets = false
} = {}) {
  const redactionStats = createRedactionStats();
  const maybeRedact = (text) => {
    const raw = String(text ?? '');
    if (!redactSecrets || !raw) return raw;
    return redactText(raw, { redactSecrets: true, stats: redactionStats }).text;
  };

  const cleanSystem = maybeRedact(
    String(systemInstruction || '').slice(0, MAX_REPLAY_SYSTEM_CHARS)
  ).trim();
  const normalizedMessages = [];
  for (const item of Array.isArray(messages) ? messages : []) {
    if (!item || typeof item !== 'object' || normalizedMessages.length >= MAX_REPLAY_MESSAGES) {
      continue;
    }
    const rawRole = String(item.role || '').toLowerCase();
    const role = rawRole === 'assistant' || rawRole === 'model' ? 'model' : 'user';
    const text = maybeRedact(
      String(item.text ?? item.content ?? '').slice(0, MAX_REPLAY_MESSAGE_CHARS)
    );
    if (!text.trim()) continue;
    normalizedMessages.push({
      role,
      parts: [{ text }]
    });
  }

  if (!normalizedMessages.length) {
    throw Object.assign(new Error('At least one non-empty message is required to replay'), {
      code: 'REPLAY_EMPTY_MESSAGES'
    });
  }

  const body = {
    contents: normalizedMessages
  };
  if (cleanSystem) {
    body.systemInstruction = { parts: [{ text: cleanSystem }] };
  }
  const safeTools = Array.isArray(tools)
    ? tools
        .slice(0, MAX_REPLAY_TOOLS)
        .filter((t) => t && typeof t === 'object' && typeof t.name === 'string' && t.name.trim())
        .map((t) => ({
          name: t.name.trim(),
          description: maybeRedact(t.description || ''),
          parameters:
            t.parameters && typeof t.parameters === 'object'
              ? redactSecrets
                ? redactToolSchemaValue(t.parameters, redactionStats)
                : t.parameters
              : { type: 'object', properties: {} }
        }))
    : [];
  if (safeTools.length) {
    body.tools = [{ functionDeclarations: safeTools }];
  }

  const genCfg = {};
  const temp = normalizeTemperature(temperature);
  if (temp !== null) genCfg.temperature = temp;
  const maxOut = finiteNonNeg(maxOutputTokens);
  if (maxOut !== null && maxOut >= 1) genCfg.maxOutputTokens = Math.floor(maxOut);
  if (Object.keys(genCfg).length) {
    body.generationConfig = genCfg;
  }

  return {
    body,
    redactionStats
  };
}

function estimateReplayCostUsd(config, resolvedModel, actualModel, usage) {
  if (!usage || typeof usage !== 'object') return null;
  const usageForPricing = {
    inputTokens:
      Number(usage.promptTokenCount || 0) -
      Number(usage.cachedContentTokenCount || 0) -
      Number(usage.cacheWriteTokens || 0),
    cacheReadTokens: Number(usage.cachedContentTokenCount || 0),
    cacheCreationInputTokens: Number(usage.cacheWriteTokens || 0),
    outputTokens: Number(usage.candidatesTokenCount || 0)
  };
  if (usageForPricing.inputTokens < 0) {
    usageForPricing.inputTokens = Number(usage.promptTokenCount || 0);
  }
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
  const quoted = modelPricingMod.quote(pricing, usageForPricing, Date.now());
  return quoted && Number.isFinite(quoted.costUSD) ? quoted.costUSD : null;
}

function defaultReplayConnect(url, transport) {
  return transport === https ? https.globalAgent : http.globalAgent;
}

function createReplaySink({ onSseJson, onAbort }) {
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

async function executeReplay(params = {}) {
  const replayId = String(params.replayId || crypto.randomUUID());
  const config =
    params.config && typeof params.config === 'object'
      ? params.config
      : customModelsMod.readConfig(params.configPath);
  const resolvedModel = resolveReplayModel(config, params.modelRef, {
    effort: params.effort
  });
  const { body, redactionStats } = buildReplayGenerationBody({
    systemInstruction: params.systemInstruction,
    messages: params.messages,
    tools: params.tools,
    temperature: params.temperature,
    maxOutputTokens: params.maxOutputTokens,
    redactSecrets: params.redactSecrets === true
  });

  const onEvent = typeof params.onEvent === 'function' ? params.onEvent : () => {};
  const connect = typeof params.connect === 'function' ? params.connect : defaultReplayConnect;
  const startedAt = Date.now();
  let firstTokenAt = null;
  let actualModel = '';
  let latestUsage = null;
  const textParts = [];
  const reasoningParts = [];
  const toolCalls = [];

  const clientReq = Object.assign(new EventEmitter(), { aborted: false });
  const sink = createReplaySink({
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
        if (!part || typeof part !== 'object') continue;
        if (typeof part.text === 'string' && part.text.length > 0) {
          if (firstTokenAt === null) firstTokenAt = Date.now();
          const ttftMs = firstTokenAt - startedAt;
          if (part.thought === true) {
            reasoningParts.push(part.text);
            onEvent({
              replayId,
              type: 'delta',
              thought: part.text,
              ttftMs
            });
          } else {
            textParts.push(part.text);
            onEvent({
              replayId,
              type: 'delta',
              text: part.text,
              ttftMs
            });
          }
        } else if (part.functionCall && typeof part.functionCall === 'object') {
          if (firstTokenAt === null) firstTokenAt = Date.now();
          const tc = {
            id: part.functionCall.id || '',
            name: String(part.functionCall.name || ''),
            args: part.functionCall.args || {}
          };
          toolCalls.push(tc);
          onEvent({
            replayId,
            type: 'tool_call',
            toolCall: tc,
            ttftMs: firstTokenAt - startedAt
          });
        }
      }
    }
  });

  const handleAbort = () => {
    if (clientReq.aborted) return;
    clientReq.aborted = true;
    clientReq.emit('aborted');
    clientReq.emit('close');
    sink.destroy();
  };
  if (params.signal) {
    if (params.signal.aborted) {
      handleAbort();
    } else if (typeof params.signal.addEventListener === 'function') {
      params.signal.addEventListener('abort', handleAbort, { once: true });
    }
  }

  onEvent({
    replayId,
    type: 'start',
    model: resolvedModel.slug,
    modelLabel: resolvedModel.effectiveLabel || resolvedModel.label || resolvedModel.id,
    providerName: resolvedModel.providerName || resolvedModel.provider || '',
    redactionStats,
    telemetryTag: 'replay'
  });

  try {
    const finalUsage = await customGenerationMod.generate(
      resolvedModel,
      body,
      true,
      sink,
      connect,
      (meta) => {
        if (meta && typeof meta.actualModel === 'string' && meta.actualModel.trim()) {
          actualModel = meta.actualModel.trim();
        }
        if (meta && meta.usage && typeof meta.usage === 'object') {
          latestUsage = meta.usage;
        }
      },
      clientReq,
      { keepaliveIntervalMs: 0 }
    );
    const usage = finalUsage || latestUsage || null;
    const durationMs = Math.max(0, Date.now() - startedAt);
    const ttftMs = firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : durationMs;
    const promptTokens = Number(usage?.promptTokenCount || 0);
    const cacheReadTokens = Number(usage?.cachedContentTokenCount || 0);
    const cacheWriteTokens = Number(usage?.cacheWriteTokens || 0);
    const outputTokens = Number(usage?.candidatesTokenCount || 0);
    const inputTokens = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
    const totalTokens = Number(usage?.totalTokenCount || promptTokens + outputTokens);
    const costUsd = estimateReplayCostUsd(config, resolvedModel, actualModel, usage);

    const result = {
      ok: true,
      replayId,
      telemetryTag: 'replay',
      text: textParts.join(''),
      reasoning: reasoningParts.join(''),
      toolCalls,
      redactionStats,
      metrics: {
        model: resolvedModel.slug,
        actualModel: actualModel || resolvedModel.upstreamId || resolvedModel.id,
        modelLabel: resolvedModel.effectiveLabel || resolvedModel.label || resolvedModel.id,
        providerName: resolvedModel.providerName || resolvedModel.provider || '',
        ttftMs,
        durationMs,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        totalTokens,
        costUsd
      }
    };
    onEvent({ replayId, type: 'done', ...result });
    return result;
  } catch (err) {
    const cancelled = Boolean(
      clientReq.aborted || params.signal?.aborted || err?.name === 'AbortError'
    );
    const rawMsg = err?.providerMessage || err?.message || 'Replay request failed';
    const sanitizedError = cancelled
      ? 'Replay cancelled'
      : customGenerationMod.sanitizeProviderErrorSummary(rawMsg, resolvedModel.key) ||
        'Provider request failed';
    const errPayload = {
      ok: false,
      replayId,
      telemetryTag: 'replay',
      cancelled,
      error: sanitizedError,
      ...(Number.isInteger(err?.providerStatus) ? { providerStatus: err.providerStatus } : {})
    };
    onEvent({ replayId, type: 'error', ...errPayload });
    return errPayload;
  } finally {
    if (params.signal && typeof params.signal.removeEventListener === 'function') {
      params.signal.removeEventListener('abort', handleAbort);
    }
  }
}

function createReplayManager(options = {}) {
  const maxConcurrentPerSender =
    Number.isInteger(Number(options.maxConcurrentPerSender)) &&
    Number(options.maxConcurrentPerSender) >= 1
      ? Number(options.maxConcurrentPerSender)
      : MAX_CONCURRENT_REPLAYS_PER_SENDER;
  // Active replays per senderKey (e.g. Electron webContents sender.id): Map<senderKey, Map<replayId, { replayId, controller }>>
  const activeBySender = new Map();

  function abortSender(senderKey, replayId = '') {
    const senderMap = activeBySender.get(senderKey);
    if (!senderMap || senderMap.size === 0) return false;
    const targetId = String(replayId || '').trim();
    if (targetId) {
      const entry = senderMap.get(targetId);
      if (!entry) return false;
      senderMap.delete(targetId);
      if (senderMap.size === 0) activeBySender.delete(senderKey);
      try {
        entry.controller.abort();
      } catch {}
      return true;
    }
    const entries = Array.from(senderMap.values());
    activeBySender.delete(senderKey);
    for (const entry of entries) {
      try {
        entry.controller.abort();
      } catch {}
    }
    return entries.length > 0;
  }

  async function runForSender(senderKey, params = {}) {
    const replayId = String(params.replayId || crypto.randomUUID());
    let senderMap = activeBySender.get(senderKey);
    if (senderMap && senderMap.has(replayId)) {
      abortSender(senderKey, replayId);
      senderMap = activeBySender.get(senderKey);
    }
    if (senderMap && senderMap.size >= maxConcurrentPerSender) {
      const errPayload = {
        ok: false,
        replayId,
        telemetryTag: 'replay',
        cancelled: false,
        code: 'REPLAY_CONCURRENCY_LIMIT',
        error: `Maximum concurrent replays (${maxConcurrentPerSender}) reached for this window`
      };
      if (typeof params.onEvent === 'function') {
        try {
          params.onEvent({ replayId, type: 'error', ...errPayload });
        } catch {}
      }
      return errPayload;
    }
    if (!senderMap) {
      senderMap = new Map();
      activeBySender.set(senderKey, senderMap);
    }
    const controller = new AbortController();
    senderMap.set(replayId, { replayId, controller });
    try {
      return await executeReplay({
        ...params,
        replayId,
        signal: controller.signal
      });
    } finally {
      const currentMap = activeBySender.get(senderKey);
      const currentEntry = currentMap ? currentMap.get(replayId) : null;
      if (currentEntry && currentEntry.controller === controller) {
        currentMap.delete(replayId);
        if (currentMap.size === 0) {
          activeBySender.delete(senderKey);
        }
      }
    }
  }

  function hasActive(senderKey, replayId = '') {
    const senderMap = activeBySender.get(senderKey);
    if (!senderMap || senderMap.size === 0) return false;
    const targetId = String(replayId || '').trim();
    return targetId ? senderMap.has(targetId) : true;
  }

  function getActiveCount(senderKey) {
    const senderMap = activeBySender.get(senderKey);
    return senderMap ? senderMap.size : 0;
  }

  return {
    runForSender,
    abortSender,
    hasActive,
    getActiveCount
  };
}

module.exports = {
  MAX_CONCURRENT_REPLAYS_PER_SENDER,
  hydrateReplayContext,
  listReplayModels,
  resolveReplayModel,
  buildReplayGenerationBody,
  estimateReplayCostUsd,
  executeReplay,
  createReplayManager
};
