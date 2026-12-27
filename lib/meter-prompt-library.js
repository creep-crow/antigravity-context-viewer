'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { withPricingDatabaseSync } = require('./meter-storage');
const { redactText, redactTranscriptValue, createRedactionStats } = require('./meter-redaction');

// Replay payload bounds matching lib/request-replay.js
const MAX_REPLAY_MESSAGES = 120;
const MAX_REPLAY_SYSTEM_CHARS = 120000;
const MAX_REPLAY_MESSAGE_CHARS = 120000;
const MAX_REPLAY_TOOLS = 64;

const MAX_PROMPT_NAME_LENGTH = 120;
const MAX_PROMPT_DESCRIPTION_LENGTH = 500;
const MAX_COMMIT_NOTE_LENGTH = 1000;
const MAX_LABEL_LENGTH = 64;
const MAX_LABELS_PER_PROMPT = 20;
const MAX_VARIABLES_COUNT = 64;
const MAX_DIFF_LINES = 2000;

const VALID_EFFORT_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const VARIABLE_TOKEN_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g;

function sanitizeBoundedText(raw, maxLen) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).replace(/\0/g, '');
  if (!maxLen || cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen);
}

function normalizePromptName(raw) {
  return sanitizeBoundedText(raw, MAX_PROMPT_NAME_LENGTH).trim();
}

function normalizePromptLabel(raw) {
  const cleaned = sanitizeBoundedText(raw, MAX_LABEL_LENGTH)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned;
}

function normalizePromptId(raw) {
  return sanitizeBoundedText(raw, 128).trim();
}

function normalizeVersionNumber(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

function normalizeMessages(rawMessages) {
  const out = [];
  if (!Array.isArray(rawMessages)) return out;
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object' || out.length >= MAX_REPLAY_MESSAGES) continue;
    const rawRole = String(item.role || '').toLowerCase();
    const role = rawRole === 'assistant' || rawRole === 'model' ? 'assistant' : 'user';
    const text = sanitizeBoundedText(item.text ?? item.content ?? '', MAX_REPLAY_MESSAGE_CHARS);
    out.push({ role, text });
  }
  return out;
}

function normalizeTools(rawTools) {
  const out = [];
  if (!Array.isArray(rawTools)) return out;
  const seen = new Set();
  for (const item of rawTools) {
    if (!item || typeof item !== 'object' || out.length >= MAX_REPLAY_TOOLS) continue;
    const name = sanitizeBoundedText(item.name || item.function?.name || '', 128).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = sanitizeBoundedText(
      item.description || item.function?.description || '',
      4000
    ).trim();
    const parameters = item.parametersJsonSchema ||
      item.parameters ||
      item.input_schema ||
      item.function?.parameters || {
        type: 'object',
        properties: {}
      };
    out.push({ name, description, parameters });
  }
  return out;
}

function normalizeModelSettings(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  const model = sanitizeBoundedText(
    raw.model || raw.modelRef || raw.selectedModel || '',
    200
  ).trim();
  if (model) out.model = model;
  const effort = String(raw.effort || '')
    .trim()
    .toLowerCase();
  if (VALID_EFFORT_LEVELS.has(effort)) out.effort = effort;
  if (
    raw.temperature !== null &&
    raw.temperature !== undefined &&
    raw.temperature !== '' &&
    typeof raw.temperature !== 'boolean'
  ) {
    const t = Number(raw.temperature);
    if (Number.isFinite(t) && t >= 0 && t <= 2) {
      out.temperature = Math.round(t * 100) / 100;
    }
  }
  return out;
}

function extractPromptVariables(systemInstruction, messages) {
  const seen = new Set();
  const out = [];
  const scan = (text) => {
    if (typeof text !== 'string' || !text) return;
    VARIABLE_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = VARIABLE_TOKEN_RE.exec(text)) !== null) {
      const name = m[1];
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
      if (out.length >= MAX_VARIABLES_COUNT) return;
    }
  };
  scan(systemInstruction);
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (out.length >= MAX_VARIABLES_COUNT) break;
      scan(msg?.text ?? msg?.content ?? '');
    }
  }
  return out;
}

function substitutePromptVariables(text, values = {}, options = {}) {
  if (typeof text !== 'string' || !text) return '';
  const map = values && typeof values === 'object' ? values : {};
  const replaceEmpty = options.replaceEmpty === true;
  return text.replace(VARIABLE_TOKEN_RE, (fullMatch, name) => {
    if (!Object.hasOwn(map, name)) return fullMatch;
    const rawVal = map[name];
    if (rawVal === undefined || rawVal === null) return fullMatch;
    const strVal = String(rawVal);
    if (!replaceEmpty && strVal === '') return fullMatch;
    return strVal;
  });
}

function applyPromptRedaction(systemInstruction, messages, tools, redactSecrets) {
  const stats = createRedactionStats();
  if (!redactSecrets) {
    return { systemInstruction, messages, tools, redactionStats: stats };
  }
  const safeSystem = redactText(systemInstruction, { redactSecrets: true, stats }).text;
  const safeMessages = messages.map((m) => ({
    role: m.role,
    text: redactText(m.text, { redactSecrets: true, stats }).text
  }));
  const safeTools = tools.map((t) => ({
    name: t.name,
    description: t.description
      ? redactText(t.description, { redactSecrets: true, stats }).text
      : '',
    parameters:
      t.parameters && typeof t.parameters === 'object'
        ? redactTranscriptValue(t.parameters, { redactSecrets: true, stats })
        : t.parameters
  }));
  return {
    systemInstruction: safeSystem,
    messages: safeMessages,
    tools: safeTools,
    redactionStats: stats
  };
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function isMissingTableError(err) {
  return /no such table/i.test(String(err?.message || ''));
}

function resolvePromptLibraryLedgerPath(options = {}) {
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

function parseLabelsMap(rawJson) {
  const parsed = parseJsonSafe(rawJson, {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    const lbl = normalizePromptLabel(k);
    const ver = normalizeVersionNumber(v);
    if (lbl && ver !== null) out[lbl] = ver;
  }
  return out;
}

function rowToPrompt(row) {
  if (!row || typeof row !== 'object') return null;
  const labels = parseLabelsMap(row.labels_json);
  const latestVersion = Number(row.latest_version || 0) || 0;
  if (latestVersion > 0 && !labels.latest) {
    labels.latest = latestVersion;
  }
  return {
    promptId: String(row.prompt_id || ''),
    name: String(row.name || ''),
    description: String(row.description || ''),
    labels,
    latestVersion,
    createdAtMs: Number(row.created_at_ms || 0) || 0,
    updatedAtMs: Number(row.updated_at_ms || 0) || 0
  };
}

function rowToVersion(row, labelsMap = {}) {
  if (!row || typeof row !== 'object') return null;
  const version = Number(row.version || 0) || 0;
  const assignedLabels = Object.entries(labelsMap)
    .filter(([, v]) => v === version)
    .map(([k]) => k);
  return {
    versionId: String(row.version_id || ''),
    promptId: String(row.prompt_id || ''),
    version,
    systemInstruction: String(row.system_instruction || ''),
    messages: normalizeMessages(parseJsonSafe(row.messages_json, [])),
    tools: normalizeTools(parseJsonSafe(row.tools_json, [])),
    modelSettings: normalizeModelSettings(parseJsonSafe(row.model_settings_json, {})),
    variables: Array.isArray(parseJsonSafe(row.variables_json, []))
      ? parseJsonSafe(row.variables_json, []).map((v) => String(v))
      : [],
    commitNote: String(row.commit_note || ''),
    labels: assignedLabels,
    createdAtMs: Number(row.created_at_ms || 0) || 0
  };
}

function findPromptRowSync(db, query = {}) {
  const promptId = normalizePromptId(query.promptId || query.prompt_id || '');
  const name = normalizePromptName(query.name || '');
  if (promptId) {
    return db.prepare('SELECT * FROM prompts WHERE prompt_id = ? LIMIT 1').get(promptId) || null;
  }
  if (name) {
    return db.prepare('SELECT * FROM prompts WHERE name = ? LIMIT 1').get(name) || null;
  }
  return null;
}

function computeLineDiff(fromText, toText) {
  const oldLines = String(fromText ?? '').length === 0 ? [] : String(fromText).split(/\r?\n/);
  const newLines = String(toText ?? '').length === 0 ? [] : String(toText).split(/\r?\n/);

  const a = oldLines.slice(0, MAX_DIFF_LINES);
  const b = newLines.slice(0, MAX_DIFF_LINES);
  const n = a.length;
  const m = b.length;

  // Trim common prefix and suffix to keep DP compact
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) {
    suffix += 1;
  }

  const midA = a.slice(prefix, n - suffix);
  const midB = b.slice(prefix, m - suffix);
  const rows = midA.length;
  const cols = midB.length;

  const lines = [];
  for (let i = 0; i < prefix; i++) {
    lines.push({ type: 'equal', text: a[i], oldLine: i + 1, newLine: i + 1 });
  }

  if (rows === 0 && cols > 0) {
    for (let j = 0; j < cols; j++) {
      lines.push({ type: 'add', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
    }
  } else if (cols === 0 && rows > 0) {
    for (let i = 0; i < rows; i++) {
      lines.push({ type: 'remove', text: midA[i], oldLine: prefix + i + 1, newLine: null });
    }
  } else if (rows > 0 && cols > 0) {
    // Guard against huge quadratic table by falling back to simple block diff if > 500k cells
    if (rows * cols <= 500000) {
      const dp = Array.from({ length: rows + 1 }, () => new Int32Array(cols + 1));
      for (let i = rows - 1; i >= 0; i--) {
        for (let j = cols - 1; j >= 0; j--) {
          if (midA[i] === midB[j]) {
            dp[i][j] = dp[i + 1][j + 1] + 1;
          } else {
            dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < rows && j < cols) {
        if (midA[i] === midB[j]) {
          lines.push({
            type: 'equal',
            text: midA[i],
            oldLine: prefix + i + 1,
            newLine: prefix + j + 1
          });
          i += 1;
          j += 1;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          lines.push({ type: 'remove', text: midA[i], oldLine: prefix + i + 1, newLine: null });
          i += 1;
        } else {
          lines.push({ type: 'add', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
          j += 1;
        }
      }
      while (i < rows) {
        lines.push({ type: 'remove', text: midA[i], oldLine: prefix + i + 1, newLine: null });
        i += 1;
      }
      while (j < cols) {
        lines.push({ type: 'add', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
        j += 1;
      }
    } else {
      for (let i = 0; i < rows; i++) {
        lines.push({ type: 'remove', text: midA[i], oldLine: prefix + i + 1, newLine: null });
      }
      for (let j = 0; j < cols; j++) {
        lines.push({ type: 'add', text: midB[j], oldLine: null, newLine: prefix + j + 1 });
      }
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oldIdx = n - suffix + s;
    const newIdx = m - suffix + s;
    lines.push({ type: 'equal', text: a[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const item of lines) {
    if (item.type === 'add') added += 1;
    else if (item.type === 'remove') removed += 1;
    else unchanged += 1;
  }

  return {
    lines,
    summary: { added, removed, unchanged }
  };
}

function formatVersionForDiff(ver) {
  const parts = [];
  parts.push('# System Instruction');
  parts.push(ver.systemInstruction || '');
  parts.push('');
  parts.push('# Messages');
  const msgs = Array.isArray(ver.messages) ? ver.messages : [];
  for (let i = 0; i < msgs.length; i++) {
    parts.push(`[${i + 1}:${msgs[i].role}]`);
    parts.push(msgs[i].text || '');
  }
  const settings = ver.modelSettings || {};
  if (Object.keys(settings).length > 0) {
    parts.push('');
    parts.push('# Model Settings');
    parts.push(JSON.stringify(settings, null, 2));
  }
  if (Array.isArray(ver.tools) && ver.tools.length > 0) {
    parts.push('');
    parts.push(`# Tools (${ver.tools.length})`);
    for (const t of ver.tools) {
      parts.push(`- ${t.name}${t.description ? `: ${t.description}` : ''}`);
    }
  }
  return parts.join('\n');
}

function listPrompts(query = {}, options = {}) {
  const ledgerJsonPath = resolvePromptLibraryLedgerPath(options);
  const search = sanitizeBoundedText(query?.query || query?.search || '', 120)
    .trim()
    .toLowerCase();
  const filterLabel = normalizePromptLabel(query?.label || '');
  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const rows = db
          .prepare('SELECT * FROM prompts ORDER BY updated_at_ms DESC, name ASC')
          .all();
        const latestStmt = db.prepare(
          'SELECT version, variables_json, commit_note, created_at_ms FROM prompt_versions WHERE prompt_id = ? AND version = ? LIMIT 1'
        );
        const prompts = [];
        for (const r of rows) {
          const item = rowToPrompt(r);
          if (!item) continue;
          if (search) {
            const hay =
              `${item.name} ${item.description} ${Object.keys(item.labels).join(' ')}`.toLowerCase();
            if (!hay.includes(search)) continue;
          }
          if (filterLabel && !Object.hasOwn(item.labels, filterLabel)) {
            continue;
          }
          const latestRow = latestStmt.get(item.promptId, item.latestVersion);
          if (latestRow) {
            item.latestCommitNote = String(latestRow.commit_note || '');
            item.variables = Array.isArray(parseJsonSafe(latestRow.variables_json, []))
              ? parseJsonSafe(latestRow.variables_json, [])
              : [];
          } else {
            item.latestCommitNote = '';
            item.variables = [];
          }
          prompts.push(item);
        }
        return { ok: true, prompts };
      } catch (err) {
        if (isMissingTableError(err)) {
          return { ok: true, prompts: [] };
        }
        throw err;
      }
    },
    options
  );
  if (!res || res.ok === false) {
    return {
      ok: true,
      prompts: [],
      ...(res?.reason ? { reason: res.reason } : {})
    };
  }
  return res;
}

function getPrompt(query = {}, options = {}) {
  const ledgerJsonPath = resolvePromptLibraryLedgerPath(options);
  const req = query && typeof query === 'object' ? query : {};
  const requestedVersion = normalizeVersionNumber(req.version);
  const requestedLabel = normalizePromptLabel(req.label || '');

  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const promptRow = findPromptRowSync(db, req);
        if (!promptRow) {
          return { ok: false, error: 'prompt_not_found' };
        }
        const prompt = rowToPrompt(promptRow);
        let targetVersion = requestedVersion;
        if (targetVersion === null && requestedLabel) {
          if (Object.hasOwn(prompt.labels, requestedLabel)) {
            targetVersion = prompt.labels[requestedLabel];
          } else {
            return { ok: false, error: `label_not_found:${requestedLabel}` };
          }
        }
        if (targetVersion === null) {
          targetVersion = prompt.labels.latest || prompt.latestVersion;
        }

        const versionRow = db
          .prepare('SELECT * FROM prompt_versions WHERE prompt_id = ? AND version = ? LIMIT 1')
          .get(prompt.promptId, targetVersion);
        if (!versionRow) {
          return { ok: false, error: 'prompt_version_not_found' };
        }

        const versionRows = db
          .prepare(
            'SELECT version_id, prompt_id, version, variables_json, commit_note, created_at_ms FROM prompt_versions WHERE prompt_id = ? ORDER BY version DESC'
          )
          .all(prompt.promptId);

        const versions = versionRows.map((vr) => {
          const vNum = Number(vr.version || 0) || 0;
          return {
            versionId: String(vr.version_id || ''),
            promptId: String(vr.prompt_id || ''),
            version: vNum,
            variables: Array.isArray(parseJsonSafe(vr.variables_json, []))
              ? parseJsonSafe(vr.variables_json, [])
              : [],
            commitNote: String(vr.commit_note || ''),
            labels: Object.entries(prompt.labels)
              .filter(([, val]) => val === vNum)
              .map(([k]) => k),
            createdAtMs: Number(vr.created_at_ms || 0) || 0
          };
        });

        return {
          ok: true,
          prompt,
          version: rowToVersion(versionRow, prompt.labels),
          versions
        };
      } catch (err) {
        if (isMissingTableError(err)) {
          return { ok: false, error: 'prompt_not_found' };
        }
        throw err;
      }
    },
    options
  );
  return res || { ok: false, error: 'prompt_read_failed' };
}

function listPromptVersions(query = {}, options = {}) {
  const ledgerJsonPath = resolvePromptLibraryLedgerPath(options);
  const req = query && typeof query === 'object' ? query : {};
  const includeContent = req.includeContent === true;

  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const promptRow = findPromptRowSync(db, req);
        if (!promptRow) {
          return { ok: false, error: 'prompt_not_found' };
        }
        const prompt = rowToPrompt(promptRow);
        const rows = db
          .prepare('SELECT * FROM prompt_versions WHERE prompt_id = ? ORDER BY version DESC')
          .all(prompt.promptId);
        const versions = rows.map((r) => {
          const full = rowToVersion(r, prompt.labels);
          if (includeContent) return full;
          return {
            versionId: full.versionId,
            promptId: full.promptId,
            version: full.version,
            variables: full.variables,
            commitNote: full.commitNote,
            labels: full.labels,
            createdAtMs: full.createdAtMs
          };
        });
        return { ok: true, prompt, versions };
      } catch (err) {
        if (isMissingTableError(err)) {
          return { ok: false, error: 'prompt_not_found' };
        }
        throw err;
      }
    },
    options
  );
  return res || { ok: false, error: 'prompt_versions_read_failed' };
}

function savePromptVersion(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const promptIdInput = normalizePromptId(src.promptId || src.prompt_id || '');
  const nameInput = normalizePromptName(src.name || '');
  const requireNew = src.requireNew === true;
  const requireExisting = src.requireExisting === true;

  if (!promptIdInput && !nameInput) {
    return { ok: false, error: 'prompt_name_required' };
  }

  const rawSystem = sanitizeBoundedText(src.systemInstruction || '', MAX_REPLAY_SYSTEM_CHARS);
  const rawMessages = normalizeMessages(src.messages);
  const rawTools = normalizeTools(src.tools);
  const modelSettings = normalizeModelSettings(src.modelSettings || src.model_settings || {});
  const commitNote = sanitizeBoundedText(
    src.commitNote || src.commit_note || '',
    MAX_COMMIT_NOTE_LENGTH
  ).trim();
  const description = sanitizeBoundedText(
    src.description || '',
    MAX_PROMPT_DESCRIPTION_LENGTH
  ).trim();
  const redactSecrets = src.redactSecrets === true;

  const extraLabels = [];
  if (typeof src.label === 'string' && src.label.trim()) {
    const lbl = normalizePromptLabel(src.label);
    if (lbl) extraLabels.push(lbl);
  }
  if (Array.isArray(src.labels)) {
    for (const rawLbl of src.labels) {
      const lbl = normalizePromptLabel(rawLbl);
      if (lbl && !extraLabels.includes(lbl)) extraLabels.push(lbl);
    }
  }

  const redacted = applyPromptRedaction(rawSystem, rawMessages, rawTools, redactSecrets);
  const variables = extractPromptVariables(redacted.systemInstruction, redacted.messages);

  const ledgerJsonPath = resolvePromptLibraryLedgerPath(options);
  const nowMs = Date.now();

  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      let existingRow = null;
      if (promptIdInput) {
        existingRow =
          db.prepare('SELECT * FROM prompts WHERE prompt_id = ? LIMIT 1').get(promptIdInput) ||
          null;
      }
      if (!existingRow && nameInput) {
        existingRow =
          db.prepare('SELECT * FROM prompts WHERE name = ? LIMIT 1').get(nameInput) || null;
      }

      if (requireNew && existingRow) {
        return { ok: false, error: 'prompt_name_exists' };
      }
      if (requireExisting && !existingRow) {
        return { ok: false, error: 'prompt_not_found' };
      }

      let promptId;
      let nextVersion;
      let labelsMap;

      if (!existingRow) {
        if (!nameInput) {
          return { ok: false, error: 'prompt_name_required' };
        }
        promptId = `prm_${crypto.randomBytes(8).toString('hex')}`;
        nextVersion = 1;
        labelsMap = { latest: 1 };
        for (const lbl of extraLabels) {
          if (Object.keys(labelsMap).length >= MAX_LABELS_PER_PROMPT) break;
          labelsMap[lbl] = 1;
        }
        db.prepare(
          `
          INSERT INTO prompts (
            prompt_id, name, description, labels_json, latest_version, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          promptId,
          nameInput,
          description,
          JSON.stringify(labelsMap),
          nextVersion,
          nowMs,
          nowMs
        );
      } else {
        promptId = String(existingRow.prompt_id);
        const maxRow = db
          .prepare('SELECT MAX(version) AS max_ver FROM prompt_versions WHERE prompt_id = ?')
          .get(promptId);
        const currentMax = Math.max(
          Number(existingRow.latest_version || 0) || 0,
          Number(maxRow?.max_ver || 0) || 0
        );
        nextVersion = currentMax + 1;
        labelsMap = parseLabelsMap(existingRow.labels_json);
        labelsMap.latest = nextVersion;
        for (const lbl of extraLabels) {
          if (
            !Object.hasOwn(labelsMap, lbl) &&
            Object.keys(labelsMap).length >= MAX_LABELS_PER_PROMPT
          ) {
            continue;
          }
          labelsMap[lbl] = nextVersion;
        }
        const nextDesc = description || String(existingRow.description || '');
        db.prepare(
          `
          UPDATE prompts
          SET description = ?, labels_json = ?, latest_version = ?, updated_at_ms = ?
          WHERE prompt_id = ?
        `
        ).run(nextDesc, JSON.stringify(labelsMap), nextVersion, nowMs, promptId);
      }

      const versionId = `pv_${crypto.randomBytes(8).toString('hex')}`;
      db.prepare(
        `
        INSERT INTO prompt_versions (
          version_id, prompt_id, version, system_instruction, messages_json, tools_json,
          model_settings_json, variables_json, commit_note, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      ).run(
        versionId,
        promptId,
        nextVersion,
        redacted.systemInstruction,
        JSON.stringify(redacted.messages),
        JSON.stringify(redacted.tools),
        JSON.stringify(modelSettings),
        JSON.stringify(variables),
        commitNote,
        nowMs
      );

      const updatedPromptRow = db
        .prepare('SELECT * FROM prompts WHERE prompt_id = ? LIMIT 1')
        .get(promptId);
      const insertedVersionRow = db
        .prepare('SELECT * FROM prompt_versions WHERE version_id = ? LIMIT 1')
        .get(versionId);

      const prompt = rowToPrompt(updatedPromptRow);
      const version = rowToVersion(insertedVersionRow, prompt.labels);
      return {
        ok: true,
        prompt,
        version,
        redactionStats: redacted.redactionStats
      };
    },
    options
  );
  return res || { ok: false, error: 'prompt_save_failed' };
}

function assignPromptLabel(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const label = normalizePromptLabel(src.label || '');
  const version = normalizeVersionNumber(src.version);
  if (!label) return { ok: false, error: 'label_required' };
  if (version === null) return { ok: false, error: 'version_required' };

  const ledgerJsonPath = resolvePromptLibraryLedgerPath(options);
  const nowMs = Date.now();

  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      const promptRow = findPromptRowSync(db, src);
      if (!promptRow) return { ok: false, error: 'prompt_not_found' };
      const promptId = String(promptRow.prompt_id);
      const versionRow = db
        .prepare('SELECT version FROM prompt_versions WHERE prompt_id = ? AND version = ? LIMIT 1')
        .get(promptId, version);
      if (!versionRow) return { ok: false, error: 'prompt_version_not_found' };

      const labelsMap = parseLabelsMap(promptRow.labels_json);
      if (
        !Object.hasOwn(labelsMap, label) &&
        Object.keys(labelsMap).length >= MAX_LABELS_PER_PROMPT
      ) {
        return { ok: false, error: 'max_labels_exceeded' };
      }
      labelsMap[label] = version;
      db.prepare('UPDATE prompts SET labels_json = ?, updated_at_ms = ? WHERE prompt_id = ?').run(
        JSON.stringify(labelsMap),
        nowMs,
        promptId
      );
      const updated = db.prepare('SELECT * FROM prompts WHERE prompt_id = ? LIMIT 1').get(promptId);
      return { ok: true, prompt: rowToPrompt(updated) };
    },
    options
  );
  return res || { ok: false, error: 'assign_label_failed' };
}

function removePromptLabel(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const label = normalizePromptLabel(src.label || '');
  if (!label) return { ok: false, error: 'label_required' };
  if (label === 'latest') return { ok: false, error: 'cannot_remove_latest_label' };

  const ledgerJsonPath = resolvePromptLibraryLedgerPath(options);
  const nowMs = Date.now();

  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      const promptRow = findPromptRowSync(db, src);
      if (!promptRow) return { ok: false, error: 'prompt_not_found' };
      const promptId = String(promptRow.prompt_id);
      const labelsMap = parseLabelsMap(promptRow.labels_json);
      delete labelsMap[label];
      db.prepare('UPDATE prompts SET labels_json = ?, updated_at_ms = ? WHERE prompt_id = ?').run(
        JSON.stringify(labelsMap),
        nowMs,
        promptId
      );
      const updated = db.prepare('SELECT * FROM prompts WHERE prompt_id = ? LIMIT 1').get(promptId);
      return { ok: true, prompt: rowToPrompt(updated) };
    },
    options
  );
  return res || { ok: false, error: 'remove_label_failed' };
}

function diffPromptVersions(query = {}, options = {}) {
  const req = query && typeof query === 'object' ? query : {};
  const fromVerNum = normalizeVersionNumber(req.fromVersion ?? req.from_version);
  const toVerNum = normalizeVersionNumber(req.toVersion ?? req.to_version);
  if (fromVerNum === null || toVerNum === null) {
    return { ok: false, error: 'versions_required' };
  }

  const ledgerJsonPath = resolvePromptLibraryLedgerPath(options);
  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    true,
    (db) => {
      try {
        const promptRow = findPromptRowSync(db, req);
        if (!promptRow) return { ok: false, error: 'prompt_not_found' };
        const prompt = rowToPrompt(promptRow);
        const fromRow = db
          .prepare('SELECT * FROM prompt_versions WHERE prompt_id = ? AND version = ? LIMIT 1')
          .get(prompt.promptId, fromVerNum);
        const toRow = db
          .prepare('SELECT * FROM prompt_versions WHERE prompt_id = ? AND version = ? LIMIT 1')
          .get(prompt.promptId, toVerNum);
        if (!fromRow || !toRow) return { ok: false, error: 'prompt_version_not_found' };

        const fromVersion = rowToVersion(fromRow, prompt.labels);
        const toVersion = rowToVersion(toRow, prompt.labels);
        const fromText = formatVersionForDiff(fromVersion);
        const toText = formatVersionForDiff(toVersion);
        const diff = computeLineDiff(fromText, toText);

        return {
          ok: true,
          prompt,
          fromVersion,
          toVersion,
          diff
        };
      } catch (err) {
        if (isMissingTableError(err)) {
          return { ok: false, error: 'prompt_not_found' };
        }
        throw err;
      }
    },
    options
  );
  return res || { ok: false, error: 'prompt_diff_failed' };
}

function deletePrompt(payload = {}, options = {}) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const ledgerJsonPath = resolvePromptLibraryLedgerPath(options);
  const res = withPricingDatabaseSync(
    ledgerJsonPath,
    false,
    (db) => {
      const promptRow = findPromptRowSync(db, src);
      if (!promptRow) return { ok: false, error: 'prompt_not_found' };
      const promptId = String(promptRow.prompt_id);
      db.prepare('DELETE FROM prompt_versions WHERE prompt_id = ?').run(promptId);
      db.prepare('DELETE FROM prompts WHERE prompt_id = ?').run(promptId);
      return { ok: true, deleted: true, promptId };
    },
    options
  );
  return res || { ok: false, error: 'prompt_delete_failed' };
}

async function dispatchPromptLibraryAction(payload = {}, options = {}) {
  const req = payload && typeof payload === 'object' ? payload : {};
  const action = String(req.action || 'list')
    .trim()
    .toLowerCase();

  if (action === 'list' || action === 'search') {
    return listPrompts(req, options);
  }
  if (action === 'get' || action === 'load') {
    return getPrompt(req, options);
  }
  if (action === 'list_versions' || action === 'versions') {
    return listPromptVersions(req, options);
  }
  if (action === 'create') {
    return savePromptVersion({ ...req, requireNew: true }, options);
  }
  if (action === 'save_version' || action === 'new_version') {
    return savePromptVersion({ ...req, requireExisting: true }, options);
  }
  if (action === 'save') {
    return savePromptVersion(req, options);
  }
  if (action === 'set_label' || action === 'assign_label') {
    return assignPromptLabel(req, options);
  }
  if (action === 'remove_label' || action === 'delete_label') {
    return removePromptLabel(req, options);
  }
  if (action === 'diff' || action === 'compare') {
    return diffPromptVersions(req, options);
  }
  if (action === 'delete' || action === 'remove') {
    return deletePrompt(req, options);
  }
  return { ok: false, error: `unsupported_action:${action}` };
}

module.exports = {
  MAX_REPLAY_MESSAGES,
  MAX_REPLAY_SYSTEM_CHARS,
  MAX_REPLAY_MESSAGE_CHARS,
  MAX_REPLAY_TOOLS,
  MAX_PROMPT_NAME_LENGTH,
  normalizePromptName,
  normalizePromptLabel,
  extractPromptVariables,
  substitutePromptVariables,
  computeLineDiff,
  formatVersionForDiff,
  listPrompts,
  getPrompt,
  listPromptVersions,
  savePromptVersion,
  assignPromptLabel,
  removePromptLabel,
  diffPromptVersions,
  deletePrompt,
  dispatchPromptLibraryAction
};
