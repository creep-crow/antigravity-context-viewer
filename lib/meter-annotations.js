'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { withPricingDatabaseSync } = require('./meter-storage');

const DEFAULT_RUBRIC_KEY = 'user_feedback';
const MAX_NOTE_LENGTH = 4000;
const MAX_LABELS_COUNT = 20;
const MAX_LABEL_LENGTH = 64;
const MAX_NAME_LENGTH = 120;
const MAX_CALL_KEY_LENGTH = 512;

const DEFAULT_USER_FEEDBACK_SPEC = Object.freeze({
  boolean: {
    enabled: true,
    positiveLabel: 'thumbs_up',
    negativeLabel: 'thumbs_down'
  },
  numeric: {
    enabled: true,
    min: 1,
    max: 5,
    step: 1
  },
  categorical: {
    enabled: true,
    options: ['hallucination', 'wrong_tool', 'slow', 'incomplete', 'helpful', 'accurate']
  }
});

const BUILTIN_USER_FEEDBACK_CONFIG = Object.freeze({
  configKey: DEFAULT_RUBRIC_KEY,
  name: 'User Feedback',
  kind: 'composite',
  description:
    'Built-in rubric with thumbs up/down, 1-5 numeric rating, and categorical failure/quality labels.',
  spec: DEFAULT_USER_FEEDBACK_SPEC,
  isBuiltin: true
});

const VALID_ANNOTATION_FILTERS = Object.freeze(['all', 'annotated', 'positive', 'negative']);
const VALID_SCORE_TYPES = Object.freeze(['boolean', 'numeric', 'categorical', 'composite', 'note']);

function sanitizeBoundedText(raw, maxLen) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).replace(/\0/g, '');
  if (!maxLen || cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen);
}

function sanitizeNoteText(raw) {
  return sanitizeBoundedText(raw, MAX_NOTE_LENGTH).trim();
}

function normalizeCallKey(raw) {
  return sanitizeBoundedText(raw, MAX_CALL_KEY_LENGTH).trim();
}

function normalizeCascadeIdLower(raw) {
  return sanitizeBoundedText(raw, 256).trim().toLowerCase();
}

function normalizeStepIndex(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const iv = Math.floor(n);
  return iv >= 0 ? iv : null;
}

function normalizeScoreName(raw, fallback = DEFAULT_RUBRIC_KEY) {
  const s = sanitizeBoundedText(raw, MAX_NAME_LENGTH).trim();
  return s || fallback;
}

function normalizeConfigKey(raw) {
  const s = sanitizeBoundedText(raw, MAX_NAME_LENGTH).trim();
  return s || DEFAULT_RUBRIC_KEY;
}

function normalizeLabels(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? raw.split(/[,|]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (out.length >= MAX_LABELS_COUNT) break;
    const clean = sanitizeBoundedText(item, MAX_LABEL_LENGTH).trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function normalizeAnnotationFilter(raw) {
  const s = String(raw || 'all')
    .trim()
    .toLowerCase();
  return VALID_ANNOTATION_FILTERS.includes(s) ? s : 'all';
}

function resolveAnnotationsLedgerPath(options = {}) {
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

function isMissingTableError(err) {
  return /no such table/i.test(String(err?.message || ''));
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function rowToConfig(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    configKey: String(row.config_key || ''),
    name: String(row.name || row.config_key || ''),
    kind: String(row.kind || 'composite'),
    description: String(row.description || ''),
    spec: parseJsonSafe(row.spec_json, DEFAULT_USER_FEEDBACK_SPEC),
    isBuiltin: Boolean(row.is_builtin),
    createdAtMs: Number(row.created_at_ms || 0) || 0,
    updatedAtMs: Number(row.updated_at_ms || 0) || 0
  };
}

function rowToAnnotation(row) {
  if (!row || typeof row !== 'object') return null;
  const boolVal =
    row.boolean_value === null || row.boolean_value === undefined
      ? null
      : Number(row.boolean_value) !== 0;
  const numVal =
    row.numeric_value === null || row.numeric_value === undefined
      ? null
      : Number.isFinite(Number(row.numeric_value))
        ? Number(row.numeric_value)
        : null;
  const strVal =
    row.string_value === null || row.string_value === undefined ? null : String(row.string_value);
  const labels = normalizeLabels(parseJsonSafe(row.labels_json, []));
  const stepIdx = normalizeStepIndex(row.step_index);
  return {
    annotationId: String(row.annotation_id || ''),
    callKey: String(row.call_key || ''),
    cascadeIdLower: String(row.cascade_id_lower || ''),
    stepIndex: stepIdx,
    configKey: String(row.config_key || DEFAULT_RUBRIC_KEY),
    scoreName: String(row.score_name || DEFAULT_RUBRIC_KEY),
    scoreType: String(row.score_type || 'categorical'),
    booleanValue: boolVal,
    numericValue: numVal,
    stringValue: strVal,
    labels,
    note: String(row.note || ''),
    source: String(row.source || 'ui'),
    createdAtMs: Number(row.created_at_ms || 0) || 0,
    updatedAtMs: Number(row.updated_at_ms || 0) || 0
  };
}

function classifyAnnotationSentiment(summary) {
  if (!summary || typeof summary !== 'object') return '';
  const hasAny =
    summary.count > 0 ||
    summary.booleanValue !== null ||
    summary.numericValue !== null ||
    (Array.isArray(summary.labels) && summary.labels.length > 0) ||
    Boolean(summary.note);
  if (!hasAny) return '';
  if (summary.booleanValue === false) return 'negative';
  if (summary.booleanValue === true) return 'positive';
  if (summary.numericValue !== null && Number.isFinite(summary.numericValue)) {
    if (summary.numericValue <= 2) return 'negative';
    if (summary.numericValue >= 4) return 'positive';
  }
  return 'neutral';
}

function summarizeAnnotationsForCall(annotations) {
  const list = Array.isArray(annotations) ? annotations.filter(Boolean) : [];
  if (list.length === 0) {
    return {
      count: 0,
      booleanValue: null,
      numericValue: null,
      labels: [],
      note: '',
      sentiment: '',
      scoreSummary: '',
      scores: {},
      updatedAtMs: 0,
      annotations: []
    };
  }
  const ordered = list.slice().sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
  let booleanValue = null;
  let numericValue = null;
  let note = '';
  let updatedAtMs = 0;
  const labelSet = new Set();
  const labels = [];
  const scores = {};
  const summaryParts = [];

  for (const ann of ordered) {
    if ((ann.updatedAtMs || 0) > updatedAtMs) updatedAtMs = ann.updatedAtMs || 0;
    if (booleanValue === null && typeof ann.booleanValue === 'boolean') {
      booleanValue = ann.booleanValue;
    }
    if (
      numericValue === null &&
      typeof ann.numericValue === 'number' &&
      Number.isFinite(ann.numericValue)
    ) {
      numericValue = ann.numericValue;
    }
    if (!note && ann.note) {
      note = ann.note;
    }
    for (const lbl of ann.labels || []) {
      const k = String(lbl).toLowerCase();
      if (!labelSet.has(k)) {
        labelSet.add(k);
        labels.push(lbl);
      }
    }
    if (ann.stringValue && ann.configKey !== DEFAULT_RUBRIC_KEY) {
      scores[ann.scoreName] = ann.stringValue;
    } else if (ann.stringValue && !labelSet.has(ann.stringValue.toLowerCase())) {
      labelSet.add(ann.stringValue.toLowerCase());
      labels.push(ann.stringValue);
    }
    if (ann.scoreName && ann.scoreName !== DEFAULT_RUBRIC_KEY) {
      if (typeof ann.numericValue === 'number' && Number.isFinite(ann.numericValue)) {
        scores[ann.scoreName] = ann.numericValue;
      } else if (typeof ann.booleanValue === 'boolean') {
        scores[ann.scoreName] = ann.booleanValue;
      } else if (ann.stringValue) {
        scores[ann.scoreName] = ann.stringValue;
      }
    }
  }

  if (booleanValue === true) summaryParts.push('thumbs_up');
  else if (booleanValue === false) summaryParts.push('thumbs_down');
  if (numericValue !== null) {
    const isOneToFive = numericValue >= 1 && numericValue <= 5 && Number.isInteger(numericValue);
    summaryParts.push(isOneToFive ? `${numericValue}/5` : String(numericValue));
  }
  for (const [k, v] of Object.entries(scores)) {
    summaryParts.push(`${k}:${v}`);
  }

  const base = {
    count: ordered.length,
    booleanValue,
    numericValue,
    labels,
    note,
    scoreSummary: summaryParts.join(' · '),
    scores,
    updatedAtMs,
    annotations: ordered
  };
  base.sentiment = classifyAnnotationSentiment(base);
  return base;
}

function resolveCrossLinkFromCallsSync(db, callKey, cascadeIdLower, stepIndex) {
  let outCallKey = callKey;
  let outCascade = cascadeIdLower;
  let outStep = stepIndex;
  try {
    if (outCallKey && (!outCascade || outStep === null)) {
      const row = db
        .prepare(
          'SELECT call_key, cascade_id_lower, step_index FROM calls WHERE call_key = ? OR response_id = ? LIMIT 1'
        )
        .get(outCallKey, outCallKey);
      if (row) {
        if (!outCascade && row.cascade_id_lower) {
          outCascade = normalizeCascadeIdLower(row.cascade_id_lower);
        }
        if (outStep === null && row.step_index !== null && row.step_index !== undefined) {
          outStep = normalizeStepIndex(row.step_index);
        }
      }
    } else if (!outCallKey && outCascade && outStep !== null) {
      const rows = db
        .prepare(
          'SELECT call_key FROM calls WHERE cascade_id_lower = ? AND step_index = ? ORDER BY timestamp DESC LIMIT 2'
        )
        .all(outCascade, outStep);
      if (rows.length === 1 && rows[0] && rows[0].call_key) {
        outCallKey = normalizeCallKey(rows[0].call_key);
      }
    }
  } catch {}
  return { callKey: outCallKey, cascadeIdLower: outCascade, stepIndex: outStep };
}

function makeCascadeStepKey(cascadeIdLower, stepIndex) {
  const c = normalizeCascadeIdLower(cascadeIdLower);
  const s = normalizeStepIndex(stepIndex);
  if (!c || s === null) return '';
  return `${c}#${s}`;
}

function listAnnotationConfigs(options = {}) {
  const ledgerJsonPath = resolveAnnotationsLedgerPath(options);
  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const rows = db
          .prepare('SELECT * FROM annotation_configs ORDER BY is_builtin DESC, config_key ASC')
          .all();
        const configs = rows.map(rowToConfig).filter(Boolean);
        return {
          ok: true,
          configs: configs.length > 0 ? configs : [BUILTIN_USER_FEEDBACK_CONFIG]
        };
      } catch (err) {
        if (isMissingTableError(err)) {
          return { ok: true, configs: [BUILTIN_USER_FEEDBACK_CONFIG] };
        }
        throw err;
      }
    },
    options
  );
  if (!res || res.ok === false) {
    return {
      ok: true,
      configs: [BUILTIN_USER_FEEDBACK_CONFIG],
      ...(res?.reason ? { reason: res.reason } : {})
    };
  }
  return res;
}

function upsertAnnotationConfig(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const configKey = normalizeConfigKey(src.configKey || src.config_key || '');
  if (!configKey) return { ok: false, error: 'config_key_required' };
  const name = sanitizeBoundedText(src.name || configKey, MAX_NAME_LENGTH).trim() || configKey;
  const rawKind = String(src.kind || 'composite')
    .trim()
    .toLowerCase();
  const kind = VALID_SCORE_TYPES.includes(rawKind) ? rawKind : 'composite';
  const description = sanitizeBoundedText(src.description || '', 500).trim();
  const specObj = src.spec && typeof src.spec === 'object' ? src.spec : DEFAULT_USER_FEEDBACK_SPEC;
  const specJson = JSON.stringify(specObj);
  const nowMs = Date.now();
  const ledgerJsonPath = resolveAnnotationsLedgerPath(options);

  return withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      db.prepare(
        `
        INSERT INTO annotation_configs (
          config_key, name, kind, description, spec_json, is_builtin, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(config_key) DO UPDATE SET
          name = excluded.name,
          kind = excluded.kind,
          description = excluded.description,
          spec_json = excluded.spec_json,
          updated_at_ms = excluded.updated_at_ms
      `
      ).run(
        configKey,
        name,
        kind,
        description,
        specJson,
        configKey === DEFAULT_RUBRIC_KEY ? 1 : 0,
        nowMs,
        nowMs
      );
      const row = db
        .prepare('SELECT * FROM annotation_configs WHERE config_key = ?')
        .get(configKey);
      return { ok: true, config: rowToConfig(row) };
    },
    options
  );
}

function upsertRequestAnnotation(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const rawCallKey = normalizeCallKey(src.callKey ?? src.call_key ?? src.callId ?? '');
  const rawCascade = normalizeCascadeIdLower(
    src.cascadeIdLower ?? src.cascade_id_lower ?? src.cascadeId ?? src.sessionId ?? ''
  );
  const rawStep = normalizeStepIndex(src.stepIndex ?? src.step_index);

  if (!rawCallKey && !(rawCascade && rawStep !== null)) {
    return { ok: false, error: 'target_key_required' };
  }

  const configKey = normalizeConfigKey(src.configKey ?? src.config_key ?? DEFAULT_RUBRIC_KEY);
  const scoreName = normalizeScoreName(src.scoreName ?? src.score_name, configKey);
  const hasBool =
    (Object.hasOwn(src, 'booleanValue') && src.booleanValue !== undefined) ||
    (Object.hasOwn(src, 'boolean_value') && src.boolean_value !== undefined) ||
    (Object.hasOwn(src, 'scoreBoolean') && src.scoreBoolean !== undefined);
  const rawBool = src.booleanValue ?? src.boolean_value ?? src.scoreBoolean;
  const booleanValue =
    typeof rawBool === 'boolean'
      ? rawBool
      : rawBool === 1 || rawBool === 0
        ? Boolean(rawBool)
        : null;
  const hasNum =
    (Object.hasOwn(src, 'numericValue') && src.numericValue !== undefined) ||
    (Object.hasOwn(src, 'numeric_value') && src.numeric_value !== undefined) ||
    (Object.hasOwn(src, 'scoreNumeric') && src.scoreNumeric !== undefined);
  const rawNum = src.numericValue ?? src.numeric_value ?? src.scoreNumeric;
  const numericValue =
    rawNum !== null && rawNum !== undefined && rawNum !== '' && typeof rawNum !== 'boolean'
      ? Number.isFinite(Number(rawNum))
        ? Number(rawNum)
        : null
      : null;
  const hasStr =
    (Object.hasOwn(src, 'stringValue') && src.stringValue !== undefined) ||
    (Object.hasOwn(src, 'string_value') && src.string_value !== undefined);
  const rawStr = src.stringValue ?? src.string_value;
  const stringValue =
    rawStr !== null && rawStr !== undefined && String(rawStr).trim()
      ? sanitizeBoundedText(rawStr, 256).trim()
      : null;
  const hasLabels = Object.hasOwn(src, 'labels') && src.labels !== undefined;
  const labels = normalizeLabels(src.labels);
  const hasNote =
    (Object.hasOwn(src, 'note') && src.note !== undefined) ||
    (Object.hasOwn(src, 'comment') && src.comment !== undefined);
  const note = sanitizeNoteText(src.note ?? src.comment ?? '');
  const source = sanitizeBoundedText(src.source || 'ui', 32).trim() || 'ui';

  const explicitScoreTypeRaw = String(src.scoreType ?? src.score_type ?? '')
    .trim()
    .toLowerCase();
  const explicitScoreType = VALID_SCORE_TYPES.includes(explicitScoreTypeRaw)
    ? explicitScoreTypeRaw
    : '';

  const ledgerJsonPath = resolveAnnotationsLedgerPath(options);
  const nowMs = Date.now();

  return withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      const linked = resolveCrossLinkFromCallsSync(db, rawCallKey, rawCascade, rawStep);
      const callKey = linked.callKey;
      const cascadeIdLower = linked.cascadeIdLower;
      const stepIndex = linked.stepIndex;

      let existing = null;
      const explicitId = sanitizeBoundedText(
        src.annotationId ?? src.annotation_id ?? '',
        128
      ).trim();
      if (explicitId) {
        existing = db
          .prepare('SELECT * FROM request_annotations WHERE annotation_id = ?')
          .get(explicitId);
      }
      const isJudgeSource = source === 'llm_judge';
      if (!existing && callKey) {
        existing = db
          .prepare(
            isJudgeSource
              ? "SELECT * FROM request_annotations WHERE call_key = ? AND config_key = ? AND score_name = ? AND source = 'llm_judge' LIMIT 1"
              : "SELECT * FROM request_annotations WHERE call_key = ? AND config_key = ? AND score_name = ? AND source != 'llm_judge' LIMIT 1"
          )
          .get(callKey, configKey, scoreName);
      }
      if (!existing && cascadeIdLower && stepIndex !== null) {
        existing = db
          .prepare(
            isJudgeSource
              ? "SELECT * FROM request_annotations WHERE cascade_id_lower = ? AND step_index = ? AND (call_key IS NULL OR call_key = '') AND config_key = ? AND score_name = ? AND source = 'llm_judge' LIMIT 1"
              : "SELECT * FROM request_annotations WHERE cascade_id_lower = ? AND step_index = ? AND (call_key IS NULL OR call_key = '') AND config_key = ? AND score_name = ? AND source != 'llm_judge' LIMIT 1"
          )
          .get(cascadeIdLower, stepIndex, configKey, scoreName);
      }

      const existingAnn = existing ? rowToAnnotation(existing) : null;
      const finalBooleanValue = hasBool
        ? booleanValue
        : existingAnn
          ? existingAnn.booleanValue
          : null;
      const finalNumericValue = hasNum
        ? numericValue
        : existingAnn
          ? existingAnn.numericValue
          : null;
      const finalStringValue = hasStr ? stringValue : existingAnn ? existingAnn.stringValue : null;
      const finalLabels = hasLabels ? labels : existingAnn ? existingAnn.labels : [];
      const finalNote = hasNote ? note : existingAnn ? existingAnn.note : '';

      let scoreType = explicitScoreType;
      if (!scoreType) {
        const typeCount =
          (finalBooleanValue !== null ? 1 : 0) +
          (finalNumericValue !== null ? 1 : 0) +
          (finalStringValue !== null || finalLabels.length > 0 ? 1 : 0);
        if (typeCount > 1) scoreType = 'composite';
        else if (finalBooleanValue !== null) scoreType = 'boolean';
        else if (finalNumericValue !== null) scoreType = 'numeric';
        else if (finalStringValue !== null || finalLabels.length > 0) scoreType = 'categorical';
        else scoreType = 'note';
      }

      const annotationId =
        (existing && existing.annotation_id) ||
        explicitId ||
        `ann_${crypto.randomBytes(8).toString('hex')}`;
      const createdAtMs = (existing && Number(existing.created_at_ms)) || nowMs;
      const finalCallKey = callKey || (existing && existing.call_key) || '';
      const finalCascade = cascadeIdLower || (existing && existing.cascade_id_lower) || '';
      const finalStep =
        stepIndex !== null
          ? stepIndex
          : existing && existing.step_index !== null && existing.step_index !== undefined
            ? normalizeStepIndex(existing.step_index)
            : null;

      db.prepare(
        `
        INSERT INTO request_annotations (
          annotation_id, call_key, cascade_id_lower, step_index,
          config_key, score_name, score_type,
          boolean_value, numeric_value, string_value,
          labels_json, note, source, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(annotation_id) DO UPDATE SET
          call_key = excluded.call_key,
          cascade_id_lower = excluded.cascade_id_lower,
          step_index = excluded.step_index,
          config_key = excluded.config_key,
          score_name = excluded.score_name,
          score_type = excluded.score_type,
          boolean_value = excluded.boolean_value,
          numeric_value = excluded.numeric_value,
          string_value = excluded.string_value,
          labels_json = excluded.labels_json,
          note = excluded.note,
          source = excluded.source,
          updated_at_ms = excluded.updated_at_ms
      `
      ).run(
        annotationId,
        finalCallKey,
        finalCascade,
        finalStep,
        configKey,
        scoreName,
        scoreType,
        finalBooleanValue === null ? null : finalBooleanValue ? 1 : 0,
        finalNumericValue,
        finalStringValue,
        JSON.stringify(finalLabels),
        finalNote,
        source,
        createdAtMs,
        nowMs
      );

      const savedRow = db
        .prepare('SELECT * FROM request_annotations WHERE annotation_id = ?')
        .get(annotationId);
      const saved = rowToAnnotation(savedRow);

      const siblings = queryMatchingAnnotationsSync(db, finalCallKey, finalCascade, finalStep);
      return {
        ok: true,
        annotation: saved,
        summary: summarizeAnnotationsForCall(siblings)
      };
    },
    options
  );
}

function queryMatchingAnnotationsSync(db, callKey, cascadeIdLower, stepIndex) {
  const clauses = [];
  const params = [];
  if (callKey) {
    clauses.push('call_key = ?');
    params.push(callKey);
    if (cascadeIdLower && stepIndex !== null) {
      clauses.push(
        "(cascade_id_lower = ? AND step_index = ? AND (call_key IS NULL OR call_key = ''))"
      );
      params.push(cascadeIdLower, stepIndex);
    }
  } else if (cascadeIdLower && stepIndex !== null) {
    clauses.push('(cascade_id_lower = ? AND step_index = ?)');
    params.push(cascadeIdLower, stepIndex);
  }
  if (clauses.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT * FROM request_annotations WHERE ${clauses.join(' OR ')} ORDER BY updated_at_ms DESC`
    )
    .all(...params);
  return rows.map(rowToAnnotation).filter(Boolean);
}

function deleteRequestAnnotation(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const annotationId = sanitizeBoundedText(src.annotationId ?? src.annotation_id ?? '', 128).trim();
  const callKey = normalizeCallKey(src.callKey ?? src.call_key ?? src.callId ?? '');
  const cascadeIdLower = normalizeCascadeIdLower(
    src.cascadeIdLower ?? src.cascade_id_lower ?? src.cascadeId ?? src.sessionId ?? ''
  );
  const stepIndex = normalizeStepIndex(src.stepIndex ?? src.step_index);
  const configKey =
    src.configKey || src.config_key ? normalizeConfigKey(src.configKey ?? src.config_key) : '';
  const scoreName =
    src.scoreName || src.score_name ? normalizeScoreName(src.scoreName ?? src.score_name, '') : '';

  if (!annotationId && !callKey && !(cascadeIdLower && stepIndex !== null)) {
    return { ok: false, error: 'delete_target_required' };
  }

  const ledgerJsonPath = resolveAnnotationsLedgerPath(options);
  return withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      let deleted = 0;
      if (annotationId) {
        const info = db
          .prepare('DELETE FROM request_annotations WHERE annotation_id = ?')
          .run(annotationId);
        deleted = Number(info?.changes || 0);
      } else {
        const linked = resolveCrossLinkFromCallsSync(db, callKey, cascadeIdLower, stepIndex);
        const buildSuffix = (params) => {
          let suffix = '';
          if (configKey) {
            suffix += ' AND config_key = ?';
            params.push(configKey);
          }
          if (scoreName) {
            suffix += ' AND score_name = ?';
            params.push(scoreName);
          }
          return suffix;
        };
        if (linked.callKey) {
          const exactParams = [linked.callKey];
          const exactSql = `DELETE FROM request_annotations WHERE call_key = ?${buildSuffix(exactParams)}`;
          const exactInfo = db.prepare(exactSql).run(...exactParams);
          deleted = Number(exactInfo?.changes || 0);
          if (deleted === 0 && linked.cascadeIdLower && linked.stepIndex !== null) {
            const fallbackParams = [linked.cascadeIdLower, linked.stepIndex];
            const fallbackSql = `DELETE FROM request_annotations WHERE cascade_id_lower = ? AND step_index = ? AND (call_key IS NULL OR call_key = '')${buildSuffix(fallbackParams)}`;
            const fallbackInfo = db.prepare(fallbackSql).run(...fallbackParams);
            deleted = Number(fallbackInfo?.changes || 0);
          }
        } else if (linked.cascadeIdLower && linked.stepIndex !== null) {
          const stepParams = [linked.cascadeIdLower, linked.stepIndex];
          const stepSql = `DELETE FROM request_annotations WHERE cascade_id_lower = ? AND step_index = ? AND (call_key IS NULL OR call_key = '')${buildSuffix(stepParams)}`;
          const stepInfo = db.prepare(stepSql).run(...stepParams);
          deleted = Number(stepInfo?.changes || 0);
        }
      }
      return { ok: true, deleted };
    },
    options
  );
}

function listRequestAnnotations(query = {}, options = {}) {
  const q = query && typeof query === 'object' ? query : {};
  const callKey = normalizeCallKey(q.callKey ?? q.call_key ?? q.callId ?? '');
  const callKeys = Array.isArray(q.callKeys)
    ? Array.from(new Set(q.callKeys.map(normalizeCallKey).filter(Boolean))).slice(0, 1000)
    : [];
  const cascadeSteps = normalizeStepTargets(q.cascadeSteps ?? q.cascade_steps).slice(0, 400);
  const cascadeIdLower = normalizeCascadeIdLower(
    q.cascadeIdLower ?? q.cascade_id_lower ?? q.cascadeId ?? q.sessionId ?? ''
  );
  const stepIndex = normalizeStepIndex(q.stepIndex ?? q.step_index);
  const configKey =
    q.configKey || q.config_key ? normalizeConfigKey(q.configKey ?? q.config_key) : '';
  const statusFilter = normalizeAnnotationFilter(q.status ?? q.annotationFilter ?? 'all');
  const limitRaw = Number(q.limit);
  const isTargeted = Boolean(
    callKey ||
      callKeys.length > 0 ||
      cascadeSteps.length > 0 ||
      (cascadeIdLower && stepIndex !== null)
  );
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(5000, Math.floor(limitRaw))
      : isTargeted
        ? 5000
        : 2000;

  const ledgerJsonPath = resolveAnnotationsLedgerPath(options);
  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const where = [];
        const params = [];
        if (callKey && cascadeIdLower && stepIndex !== null) {
          where.push(
            "(call_key = ? OR (cascade_id_lower = ? AND step_index = ? AND (call_key IS NULL OR call_key = '')))"
          );
          params.push(callKey, cascadeIdLower, stepIndex);
        } else if (callKey) {
          where.push('call_key = ?');
          params.push(callKey);
        } else if (callKeys.length > 0 || cascadeSteps.length > 0) {
          const targetClauses = [];
          if (callKeys.length > 0) {
            targetClauses.push(`call_key IN (${callKeys.map(() => '?').join(',')})`);
            params.push(...callKeys);
          }
          if (cascadeSteps.length > 0) {
            const stepOrs = [];
            for (const target of cascadeSteps) {
              stepOrs.push('(cascade_id_lower = ? AND step_index = ?)');
              params.push(target.cascadeIdLower, target.stepIndex);
            }
            targetClauses.push(`(${stepOrs.join(' OR ')})`);
          }
          where.push(`(${targetClauses.join(' OR ')})`);
        } else if (cascadeIdLower && stepIndex !== null) {
          where.push('(cascade_id_lower = ? AND step_index = ?)');
          params.push(cascadeIdLower, stepIndex);
        } else if (cascadeIdLower) {
          where.push('cascade_id_lower = ?');
          params.push(cascadeIdLower);
        }
        if (configKey) {
          where.push('config_key = ?');
          params.push(configKey);
        }
        const sql = `SELECT * FROM request_annotations${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at_ms DESC LIMIT ?`;
        params.push(limit);
        const rows = db.prepare(sql).all(...params);
        const annotations = rows.map(rowToAnnotation).filter(Boolean);
        return buildListResult(annotations, statusFilter);
      } catch (err) {
        if (isMissingTableError(err)) {
          return buildListResult([], statusFilter);
        }
        throw err;
      }
    },
    options
  );
  if (!res || res.ok === false) {
    if (res?.reason === 'no_ledger') {
      return buildListResult([], statusFilter);
    }
    return {
      ok: false,
      error: res?.reason || 'list_annotations_failed',
      annotations: [],
      byCallKey: {},
      byCascadeStep: {}
    };
  }
  return res;
}

function buildListResult(annotations, statusFilter = 'all') {
  const groupedByCall = new Map();
  const groupedByStep = new Map();
  const groupedByUnboundStep = new Map();
  for (const ann of annotations) {
    if (ann.callKey) {
      if (!groupedByCall.has(ann.callKey)) groupedByCall.set(ann.callKey, []);
      groupedByCall.get(ann.callKey).push(ann);
    }
    const stepKey = makeCascadeStepKey(ann.cascadeIdLower, ann.stepIndex);
    if (stepKey) {
      if (!groupedByStep.has(stepKey)) groupedByStep.set(stepKey, []);
      groupedByStep.get(stepKey).push(ann);
      if (!ann.callKey) {
        if (!groupedByUnboundStep.has(stepKey)) groupedByUnboundStep.set(stepKey, []);
        groupedByUnboundStep.get(stepKey).push(ann);
      }
    }
  }

  const matchesFilter = (summary) => {
    if (statusFilter === 'all' || statusFilter === 'annotated') return summary.count > 0;
    if (statusFilter === 'positive') return summary.sentiment === 'positive';
    if (statusFilter === 'negative') return summary.sentiment === 'negative';
    return true;
  };

  const byCallKey = {};
  const keptIds = new Set();
  for (const [k, list] of groupedByCall.entries()) {
    const sum = summarizeAnnotationsForCall(list);
    if (matchesFilter(sum)) {
      byCallKey[k] = sum;
      for (const a of list) keptIds.add(a.annotationId);
    }
  }
  const byCascadeStep = {};
  for (const [k, list] of groupedByStep.entries()) {
    const sum = summarizeAnnotationsForCall(list);
    if (matchesFilter(sum)) {
      byCascadeStep[k] = sum;
      for (const a of list) keptIds.add(a.annotationId);
    }
  }
  const byUnboundCascadeStep = {};
  for (const [k, list] of groupedByUnboundStep.entries()) {
    const sum = summarizeAnnotationsForCall(list);
    if (matchesFilter(sum)) {
      byUnboundCascadeStep[k] = sum;
      for (const a of list) keptIds.add(a.annotationId);
    }
  }
  const filteredAnnotations =
    statusFilter === 'all' || statusFilter === 'annotated'
      ? annotations
      : annotations.filter((a) => keptIds.has(a.annotationId));

  return {
    ok: true,
    count: filteredAnnotations.length,
    annotations: filteredAnnotations,
    byCallKey,
    byCascadeStep,
    byUnboundCascadeStep
  };
}

const ANNOTATION_INDEX_PAGE_SIZE = 5000;
const ANNOTATION_KEY_CHUNK_SIZE = 400;
const ANNOTATION_STEP_CHUNK_SIZE = 200;

function normalizeStepTargets(rawSteps) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawSteps) {
    if (!item) continue;
    let cascadeIdLower = '';
    let stepIndex = null;
    if (typeof item === 'string') {
      const idx = item.lastIndexOf('#');
      if (idx > 0) {
        cascadeIdLower = normalizeCascadeIdLower(item.slice(0, idx));
        stepIndex = normalizeStepIndex(item.slice(idx + 1));
      }
    } else if (typeof item === 'object') {
      cascadeIdLower = normalizeCascadeIdLower(
        item.cascadeIdLower ?? item.cascade_id_lower ?? item.cascadeId ?? item.sessionId ?? ''
      );
      stepIndex = normalizeStepIndex(item.stepIndex ?? item.step_index);
    }
    if (!cascadeIdLower || stepIndex === null) continue;
    const key = `${cascadeIdLower}#${stepIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ cascadeIdLower, stepIndex });
  }
  return out;
}

function loadAnnotationsIndexSync(ledgerJsonPath, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const hasExplicitCallKeys = Array.isArray(opts.callKeys);
  const hasExplicitSteps = Array.isArray(opts.cascadeSteps);
  const targetedMode = hasExplicitCallKeys || hasExplicitSteps;

  const uniqueCallKeys = hasExplicitCallKeys
    ? Array.from(new Set(opts.callKeys.map(normalizeCallKey).filter(Boolean)))
    : [];
  const uniqueSteps = hasExplicitSteps ? normalizeStepTargets(opts.cascadeSteps) : [];

  if (targetedMode && uniqueCallKeys.length === 0 && uniqueSteps.length === 0) {
    return { byCallKey: {}, byCascadeStep: {}, byUnboundCascadeStep: {} };
  }

  const rawPageSize = Number(opts.pageSize);
  const pageSize =
    Number.isFinite(rawPageSize) && rawPageSize > 0
      ? Math.min(ANNOTATION_INDEX_PAGE_SIZE, Math.floor(rawPageSize))
      : ANNOTATION_INDEX_PAGE_SIZE;

  const resolvedPath = resolveAnnotationsLedgerPath({
    ...opts,
    ...(ledgerJsonPath ? { ledgerJsonPath } : {})
  });

  try {
    const res = withPricingDatabaseSync(
      resolvedPath,
      true,
      (db) => {
        try {
          const annotations = [];
          if (targetedMode) {
            const seenIds = new Set();
            const pushRows = (rows) => {
              for (const row of rows) {
                const ann = rowToAnnotation(row);
                if (!ann || (ann.annotationId && seenIds.has(ann.annotationId))) continue;
                if (ann.annotationId) seenIds.add(ann.annotationId);
                annotations.push(ann);
              }
            };
            for (let i = 0; i < uniqueCallKeys.length; i += ANNOTATION_KEY_CHUNK_SIZE) {
              const chunk = uniqueCallKeys.slice(i, i + ANNOTATION_KEY_CHUNK_SIZE);
              const placeholders = chunk.map(() => '?').join(',');
              const rows = db
                .prepare(
                  `SELECT * FROM request_annotations WHERE call_key IN (${placeholders}) ORDER BY updated_at_ms DESC`
                )
                .all(...chunk);
              pushRows(rows);
            }
            for (let i = 0; i < uniqueSteps.length; i += ANNOTATION_STEP_CHUNK_SIZE) {
              const chunk = uniqueSteps.slice(i, i + ANNOTATION_STEP_CHUNK_SIZE);
              const clauses = [];
              const params = [];
              for (const st of chunk) {
                clauses.push('(cascade_id_lower = ? AND step_index = ?)');
                params.push(st.cascadeIdLower, st.stepIndex);
              }
              const rows = db
                .prepare(
                  `SELECT * FROM request_annotations WHERE ${clauses.join(' OR ')} ORDER BY updated_at_ms DESC`
                )
                .all(...params);
              pushRows(rows);
            }
          } else {
            let lastRowId = 0;
            const stmt = db.prepare(
              'SELECT rowid AS _rowid, * FROM request_annotations WHERE rowid > ? ORDER BY rowid ASC LIMIT ?'
            );
            while (true) {
              const rows = stmt.all(lastRowId, pageSize);
              if (!rows || rows.length === 0) break;
              for (const row of rows) {
                const ann = rowToAnnotation(row);
                if (ann) annotations.push(ann);
              }
              lastRowId = Number(rows[rows.length - 1]._rowid || 0);
              if (rows.length < pageSize || !Number.isFinite(lastRowId) || lastRowId <= 0) break;
            }
          }
          return buildListResult(annotations, 'all');
        } catch (err) {
          if (isMissingTableError(err)) {
            return buildListResult([], 'all');
          }
          throw err;
        }
      },
      opts
    );
    if (!res || !res.ok) {
      return { byCallKey: {}, byCascadeStep: {}, byUnboundCascadeStep: {} };
    }
    return {
      byCallKey: res.byCallKey || {},
      byCascadeStep: res.byCascadeStep || {},
      byUnboundCascadeStep: res.byUnboundCascadeStep || {}
    };
  } catch {
    return { byCallKey: {}, byCascadeStep: {}, byUnboundCascadeStep: {} };
  }
}

function submitHttpRequestScores(rawCallKey, body = {}, options = {}) {
  const callKey = normalizeCallKey(rawCallKey);
  if (!callKey) {
    return { ok: false, statusCode: 400, error: 'call_key_required' };
  }
  const src = body && typeof body === 'object' ? body : {};
  const entries = [];

  if (src.scores && typeof src.scores === 'object' && !Array.isArray(src.scores)) {
    for (const [k, v] of Object.entries(src.scores)) {
      const scoreName = normalizeScoreName(k, '');
      if (!scoreName) continue;
      if (typeof v === 'boolean') {
        entries.push({
          scoreName,
          scoreType: 'boolean',
          booleanValue: v,
          numericValue: null,
          stringValue: null
        });
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        entries.push({
          scoreName,
          scoreType: 'numeric',
          booleanValue: null,
          numericValue: v,
          stringValue: null
        });
      } else if (typeof v === 'string' && v.trim()) {
        entries.push({
          scoreName,
          scoreType: 'categorical',
          booleanValue: null,
          numericValue: null,
          stringValue: sanitizeBoundedText(v, 256).trim()
        });
      } else {
        return { ok: false, statusCode: 400, error: `invalid_score_value:${scoreName}` };
      }
    }
  } else if (src.name !== undefined || src.score !== undefined || src.value !== undefined) {
    const scoreName = normalizeScoreName(src.name || src.scoreName, DEFAULT_RUBRIC_KEY);
    const val = src.value !== undefined ? src.value : src.score;
    if (typeof val === 'boolean') {
      entries.push({
        scoreName,
        scoreType: 'boolean',
        booleanValue: val,
        numericValue: null,
        stringValue: null
      });
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      entries.push({
        scoreName,
        scoreType: 'numeric',
        booleanValue: null,
        numericValue: val,
        stringValue: null
      });
    } else if (typeof val === 'string' && val.trim()) {
      entries.push({
        scoreName,
        scoreType: 'categorical',
        booleanValue: null,
        numericValue: null,
        stringValue: sanitizeBoundedText(val, 256).trim()
      });
    } else {
      return { ok: false, statusCode: 400, error: 'invalid_score_value' };
    }
  } else if (
    typeof src.booleanValue === 'boolean' ||
    (typeof src.numericValue === 'number' && Number.isFinite(src.numericValue)) ||
    (Array.isArray(src.labels) && src.labels.length > 0) ||
    (typeof src.note === 'string' && src.note.trim())
  ) {
    entries.push({
      scoreName: normalizeScoreName(src.scoreName, DEFAULT_RUBRIC_KEY),
      scoreType: 'composite',
      booleanValue: typeof src.booleanValue === 'boolean' ? src.booleanValue : null,
      numericValue:
        typeof src.numericValue === 'number' && Number.isFinite(src.numericValue)
          ? src.numericValue
          : null,
      stringValue:
        typeof src.stringValue === 'string' && src.stringValue.trim()
          ? sanitizeBoundedText(src.stringValue, 256).trim()
          : null
    });
  }

  if (entries.length === 0) {
    return { ok: false, statusCode: 400, error: 'scores_required' };
  }

  const sharedNote = sanitizeNoteText(src.note ?? src.comment ?? '');
  const sharedLabels = normalizeLabels(src.labels);
  const configKey = normalizeConfigKey(src.configKey ?? DEFAULT_RUBRIC_KEY);
  const saved = [];
  let latestSummary = null;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const res = upsertRequestAnnotation(
      {
        callKey,
        cascadeId: src.cascadeId,
        stepIndex: src.stepIndex,
        configKey,
        scoreName: e.scoreName,
        scoreType: e.scoreType,
        booleanValue: e.booleanValue,
        numericValue: e.numericValue,
        stringValue: e.stringValue,
        labels: i === 0 ? sharedLabels : [],
        note: i === 0 ? sharedNote : '',
        source: 'api'
      },
      options
    );
    if (!res || !res.ok) {
      return {
        ok: false,
        statusCode: 500,
        error: res?.error || res?.reason || 'score_save_failed'
      };
    }
    saved.push(res.annotation);
    latestSummary = res.summary;
  }

  return {
    ok: true,
    statusCode: 200,
    callKey,
    count: saved.length,
    annotations: saved,
    summary: latestSummary
  };
}

async function dispatchRequestAnnotationsAction(payload = {}, options = {}) {
  const req = payload && typeof payload === 'object' ? payload : {};
  const action = String(req.action || 'list')
    .trim()
    .toLowerCase();

  if (action === 'list_configs' || action === 'configs') {
    return listAnnotationConfigs(options);
  }
  if (action === 'upsert_config' || action === 'save_config') {
    return upsertAnnotationConfig(req.config || req, options);
  }
  if (action === 'list' || action === 'get' || action === 'query') {
    return listRequestAnnotations(req, options);
  }
  if (action === 'upsert' || action === 'save' || action === 'create' || action === 'update') {
    return upsertRequestAnnotation(req.annotation || req, options);
  }
  if (action === 'delete' || action === 'remove') {
    return deleteRequestAnnotation(req, options);
  }
  if (action === 'submit_scores' || action === 'score') {
    return submitHttpRequestScores(req.callKey ?? req.call_key ?? req.callId ?? '', req, options);
  }
  if (action === 'list_evaluator_templates' || action === 'list_templates') {
    const evalMod = require('./meter-evaluator');
    return evalMod.listEvaluatorTemplates(options);
  }
  if (action === 'get_evaluator_template' || action === 'get_template') {
    const evalMod = require('./meter-evaluator');
    return evalMod.getEvaluatorTemplate(req.templateKey ?? req.template_key ?? '', options);
  }
  if (
    action === 'upsert_evaluator_template' ||
    action === 'save_evaluator_template' ||
    action === 'save_template'
  ) {
    const evalMod = require('./meter-evaluator');
    return evalMod.upsertEvaluatorTemplate(req.template || req, options);
  }
  if (action === 'delete_evaluator_template' || action === 'delete_template') {
    const evalMod = require('./meter-evaluator');
    return evalMod.deleteEvaluatorTemplate(req.template || req, options);
  }
  if (action === 'list_evaluator_models') {
    const evalMod = require('./meter-evaluator');
    return evalMod.listEvaluatorModels(options);
  }
  if (action === 'evaluate_request' || action === 'evaluate') {
    const evalMod = require('./meter-evaluator');
    return evalMod.evaluateSingleRequest(req, options);
  }
  if (action === 'preview_batch_evaluation' || action === 'preview_batch') {
    const evalMod = require('./meter-evaluator');
    return evalMod.previewBatchEvaluation(req, options);
  }
  if (action === 'start_batch_evaluation' || action === 'start_batch') {
    const evalMod = require('./meter-evaluator');
    return evalMod.startBatchEvaluation(req, options);
  }
  if (action === 'get_evaluation_run' || action === 'get_run') {
    const evalMod = require('./meter-evaluator');
    return evalMod.getEvaluationRun(req.runId ?? req.run_id ?? '', options);
  }
  if (action === 'list_evaluation_runs' || action === 'list_runs') {
    const evalMod = require('./meter-evaluator');
    return evalMod.listEvaluationRuns(req, options);
  }
  if (action === 'cancel_evaluation_run' || action === 'cancel_run') {
    const evalMod = require('./meter-evaluator');
    return evalMod.cancelEvaluationRun(req.runId ?? req.run_id ?? '', options);
  }
  return { ok: false, error: `unsupported_action:${action}` };
}

module.exports = {
  DEFAULT_RUBRIC_KEY,
  MAX_NOTE_LENGTH,
  MAX_LABELS_COUNT,
  MAX_LABEL_LENGTH,
  DEFAULT_USER_FEEDBACK_SPEC,
  BUILTIN_USER_FEEDBACK_CONFIG,
  VALID_ANNOTATION_FILTERS,
  sanitizeNoteText,
  normalizeCallKey,
  normalizeCascadeIdLower,
  normalizeStepIndex,
  normalizeLabels,
  normalizeAnnotationFilter,
  makeCascadeStepKey,
  classifyAnnotationSentiment,
  summarizeAnnotationsForCall,
  listAnnotationConfigs,
  upsertAnnotationConfig,
  upsertRequestAnnotation,
  deleteRequestAnnotation,
  listRequestAnnotations,
  loadAnnotationsIndexSync,
  submitHttpRequestScores,
  dispatchRequestAnnotationsAction
};
