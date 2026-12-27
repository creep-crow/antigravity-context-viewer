'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fileURLToPath } = require('url');

const FILE_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content'
]);

const DEFAULT_RULES = {
  denyRules: [
    {
      id: 'deny-disk-wipe',
      label: '磁盘格式化 / 分区破坏 (format / diskpart / dd / mkfs)',
      pattern: '(^|[\\s;|&])(format\\s+[a-z]:|diskpart|cipher\\s+/w|dd\\s+if=|mkfs\\b)',
      enabled: true
    },
    {
      id: 'deny-root-wipe',
      label: '系统盘或根目录递归删除 (rm -rf / 或删盘符根目录)',
      pattern:
        '(rm\\s+-[a-z]*r[a-z]*f[a-z]*\\s+(/|[a-z]:\\\\?\\s*$)|rd\\s+/s\\s+/q\\s+[a-z]:\\\\\\s*$|Remove-Item\\b.*[a-z]:\\\\["\']?\\s+.*-Recurse)',
      enabled: true
    }
  ],
  askRules: [
    {
      id: 'ask-recursive-delete',
      label: '递归或强制删除文件/目录 (rm -rf / Remove-Item -Recurse / rd /s)',
      pattern:
        '(\\brm\\s+-[a-z]*[rf]|\\bRemove-Item\\b.*-(Recurse|Force)|\\brd\\s+/s|\\brmdir\\s+/s|\\bdel\\s+/[sfq])',
      enabled: true
    },
    {
      id: 'ask-git-destructive',
      label: '高危 Git 操作 (push --force / reset --hard / clean -f / branch -D / rebase)',
      pattern:
        '\\bgit\\s+(push\\s+.*(--force|-f\\b|--force-with-lease)|reset\\s+--hard|clean\\s+-[a-z]*f|branch\\s+-D|rebase\\b)',
      enabled: true
    },
    {
      id: 'ask-remote-pipe-exec',
      label: '远程脚本下载并直接执行 (irm/curl/wget | iex/bash/sh)',
      pattern:
        '(irm|Invoke-RestMethod|Invoke-WebRequest|curl|wget)\\b.*\\|\\s*(iex|Invoke-Expression|bash|sh|pwsh|powershell)',
      enabled: true
    },
    {
      id: 'ask-system-reg-proc',
      label: '注册表/系统服务/强制杀进程/关机网络配置',
      pattern:
        '(\\breg\\s+(add|delete|import)|\\btaskkill\\s+/f|\\bsc(\\.exe)?\\s+(delete|stop|config)|\\bshutdown\\b|\\bbcdedit\\b|\\bnetsh\\b|\\bSet-ExecutionPolicy\\b)',
      enabled: true
    },
    {
      id: 'ask-sensitive-paths',
      label: '敏感凭据路径 (.ssh / .aws / .git-credentials / .env / 私钥)',
      pattern:
        '(\\.ssh[/\\\\]|\\.aws[/\\\\]|\\.git-credentials|(^|[/\\\\\\s"\'])\\.env(\\b|\\.)|id_rsa|id_ed25519)',
      enabled: true
    },
    {
      id: 'ask-global-pkg',
      label: '全局软件包安装或卸载 (npm -g / winget / choco / scoop)',
      pattern:
        '(\\bnpm\\s+(install|i|uninstall|rm)\\s+.*(-g|--global)|\\bwinget\\s+(install|uninstall|upgrade)|\\bchoco\\s+(install|uninstall)|\\bscoop\\s+(install|uninstall))',
      enabled: true
    }
  ],
  allowRules: [
    {
      id: 'allow-git-readonly',
      label: '只读 Git 检查 (status / diff / log / branch / show / rev-parse)',
      pattern: '^\\s*git\\s+(status|diff|log|branch|show|rev-parse|remote\\s+-v|ls-files)\\b',
      enabled: true
    },
    {
      id: 'allow-dev-build-test',
      label: '常见开发构建与测试命令 (npm/pnpm/yarn/pytest/python/node/go/cargo/dotnet)',
      pattern:
        '^\\s*(npm|pnpm|yarn|npx|pytest|python|py|node|go|cargo|dotnet)\\s+(test|run|build|check|lint|fmt|typecheck|--version|-v|list)\\b',
      enabled: true
    },
    {
      id: 'allow-pwsh-readonly',
      label: 'PowerShell 只读查询 (Get-ChildItem / Get-Content / Test-Path / Select-String)',
      pattern:
        '^\\s*(Get-ChildItem|Get-Content|Test-Path|Select-String|Get-Command|Get-Item|Get-Process|Write-Output)\\b',
      enabled: true
    }
  ]
};

function resolveStateDir(options = {}) {
  if (options && typeof options.stateDir === 'string' && options.stateDir.trim()) {
    return path.resolve(options.stateDir.trim());
  }
  if (process.env.AG_METER_STATE_DIR && process.env.AG_METER_STATE_DIR.trim()) {
    return path.resolve(process.env.AG_METER_STATE_DIR.trim());
  }
  const home = options.homeDir || os.homedir();
  if (process.platform === 'win32') {
    return path.join(
      process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
      'AntigravityContextMeter'
    );
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'AntigravityContextMeter');
  }
  return path.join(
    process.env.XDG_STATE_HOME || path.join(home, '.local', 'state'),
    'AntigravityContextMeter'
  );
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function loadEffectiveConfig(options = {}) {
  const stateDir = resolveStateDir(options);
  const modCfg = readJsonSafe(path.join(stateDir, 'modules.json'));
  const agCfg =
    modCfg && modCfg.modules && modCfg.modules.autoguard ? modCfg.modules.autoguard : {};
  const customRules = readJsonSafe(path.join(stateDir, 'autoguard_rules.json')) || {};
  const validModes = new Set(['smart', 'strict_auto', 'guard_only']);
  const mode = validModes.has(agCfg.mode) ? agCfg.mode : 'smart';
  return {
    stateDir,
    enabled: agCfg.enabled !== false,
    mode,
    protectOutsideWorkspace: agCfg.protectOutsideWorkspace !== false,
    denyRules: Array.isArray(customRules.denyRules)
      ? customRules.denyRules
      : DEFAULT_RULES.denyRules,
    askRules: Array.isArray(customRules.askRules) ? customRules.askRules : DEFAULT_RULES.askRules,
    allowRules: Array.isArray(customRules.allowRules)
      ? customRules.allowRules
      : DEFAULT_RULES.allowRules
  };
}

function extractToolTarget(toolCall) {
  const name = String(toolCall?.name || '').trim();
  const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  if (name === 'run_command') {
    const cmd = String(args.CommandLine ?? args.command ?? args.cmd ?? '').trim();
    return { kind: 'command', toolName: name, target: cmd };
  }
  if (FILE_WRITE_TOOLS.has(name)) {
    const filePath = String(
      args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.path ?? ''
    ).trim();
    return { kind: 'file', toolName: name, target: filePath };
  }
  return { kind: 'other', toolName: name, target: JSON.stringify(args).slice(0, 300) };
}

const MAX_SYMLINK_DEPTH = 40;
const MAX_NESTED_DEPTH = 8;
const MAX_SCAN_DEPTH = 64;

function toAbsolutePath(rawPath) {
  let p = String(rawPath || '').trim();
  if (!p) return '';
  if (/^file:\/\//i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      p = p.replace(/^file:\/\/\/?/i, '');
    }
  }
  return path.resolve(p);
}

function formatForCompare(absPath) {
  if (!absPath) return '';
  const parsedRoot = path.parse(absPath).root;
  const trimmed = absPath === parsedRoot ? absPath : absPath.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function normalizeForCompare(rawPath) {
  const abs = toAbsolutePath(rawPath);
  if (!abs) return '';
  return formatForCompare(abs);
}

function isPathWithinRoot(targetNorm, rootNorm) {
  if (!targetNorm || !rootNorm) return false;
  if (targetNorm === rootNorm) return true;
  const prefix = rootNorm.endsWith(path.sep) ? rootNorm : `${rootNorm}${path.sep}`;
  return targetNorm.startsWith(prefix);
}

function resolveCanonicalPath(rawPath, depth = 0) {
  if (depth > MAX_SYMLINK_DEPTH) {
    return { ok: false, path: '', errorCode: 'ELOOP' };
  }
  const abs = toAbsolutePath(rawPath);
  if (!abs) {
    return { ok: false, path: '', errorCode: 'EINVAL' };
  }
  try {
    return { ok: true, path: fs.realpathSync(abs) };
  } catch (err) {
    if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
      return { ok: false, path: '', errorCode: err?.code || 'ERR' };
    }
  }

  let cur = abs;
  const remaining = [];
  while (true) {
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (lstatErr) {
      if (!lstatErr || (lstatErr.code !== 'ENOENT' && lstatErr.code !== 'ENOTDIR')) {
        return { ok: false, path: '', errorCode: lstatErr?.code || 'ERR' };
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return { ok: true, path: abs, lexicalFallback: true };
      }
      remaining.push(path.basename(cur));
      cur = parent;
      continue;
    }

    if (st.isSymbolicLink()) {
      let linkTarget = '';
      let realParent = '';
      try {
        linkTarget = fs.readlinkSync(cur);
        if (process.platform === 'win32' && linkTarget.startsWith('\\\\?\\')) {
          linkTarget = linkTarget.startsWith('\\\\?\\UNC\\')
            ? `\\\\${linkTarget.slice(8)}`
            : linkTarget.slice(4);
        }
        realParent = fs.realpathSync(path.dirname(cur));
      } catch (linkErr) {
        return { ok: false, path: '', errorCode: linkErr?.code || 'ERR' };
      }
      const nextBase = path.resolve(realParent, linkTarget);
      const nextPath =
        remaining.length > 0 ? path.join(nextBase, ...[...remaining].reverse()) : nextBase;
      return resolveCanonicalPath(nextPath, depth + 1);
    }

    try {
      const realCur = fs.realpathSync(cur);
      const finalPath =
        remaining.length > 0 ? path.join(realCur, ...[...remaining].reverse()) : realCur;
      return { ok: true, path: finalPath };
    } catch (realErr) {
      return { ok: false, path: '', errorCode: realErr?.code || 'ERR' };
    }
  }
}

function isPathInsideWorkspaces(filePath, workspacePaths, homeDir = os.homedir()) {
  if (!filePath) return true;
  if (!Array.isArray(workspacePaths) || workspacePaths.length === 0) return true;
  const targetLexical = normalizeForCompare(filePath);
  if (!targetLexical) return true;

  const targetCanonicalRes = resolveCanonicalPath(filePath);
  if (!targetCanonicalRes.ok) return false;
  const targetCanonical = formatForCompare(targetCanonicalRes.path);
  if (!targetCanonical) return false;

  const safeRoots = [...workspacePaths, path.join(homeDir, '.gemini', 'antigravity')];

  let lexicalMatched = false;
  let canonicalMatched = false;

  for (const root of safeRoots) {
    const rootLexical = normalizeForCompare(root);
    if (!rootLexical) continue;

    const rootCanonicalRes = resolveCanonicalPath(root);
    if (!rootCanonicalRes.ok) continue;
    const rootCanonical = formatForCompare(rootCanonicalRes.path);
    if (!rootCanonical) continue;

    if (
      isPathWithinRoot(targetLexical, rootLexical) ||
      isPathWithinRoot(targetLexical, rootCanonical)
    ) {
      lexicalMatched = true;
    }
    if (isPathWithinRoot(targetCanonical, rootCanonical)) {
      canonicalMatched = true;
    }
    if (lexicalMatched && canonicalMatched) {
      return true;
    }
  }
  return false;
}

const COMMAND_WRAPPERS = new Set(['sudo', 'env', 'command', 'builtin', 'exec', 'nohup', 'time']);
const HAS_QUOTE_OR_METACHAR_RE = /["'|&;<>()$`\r\n]/;

function isWindowsPathLike(rawToken) {
  const s = String(rawToken || '');
  return (
    /^[a-zA-Z]:[\\/]/.test(s) ||
    /^\.{1,2}\\./.test(s) ||
    /^\.{1,2}\\$/.test(s) ||
    /^\\\\[^\\\s]+\\/.test(s)
  );
}

function peekUntilDelimiter(str, startIdx, delimiterRe) {
  let end = startIdx;
  while (end < str.length && !delimiterRe.test(str[end])) {
    end += 1;
  }
  return str.slice(startIdx, end);
}

function scanBacktickGroup(raw, openTickIdx, inDouble = false, scanDepth = 0) {
  if (scanDepth > MAX_SCAN_DEPTH) {
    return { ok: false, endIdx: raw.length, body: '' };
  }
  let j = openTickIdx + 1;
  let body = '';
  while (j < raw.length) {
    const c = raw[j];
    if (c === '\\') {
      if (j + 1 >= raw.length) {
        return { ok: false, endIdx: raw.length, body: '' };
      }
      const next = raw[j + 1];
      if (next === '$' || next === '`' || next === '\\' || (inDouble && next === '"')) {
        body += next;
      } else {
        body += c + next;
      }
      j += 2;
      continue;
    }
    if (c === '`') {
      return { ok: true, endIdx: j, body };
    }
    body += c;
    j += 1;
  }
  return { ok: false, endIdx: raw.length, body: '' };
}

function decodeAnsiCEscape(str, backslashIdx) {
  if (backslashIdx + 1 >= str.length) {
    return { ok: false, value: '', nextIdx: str.length, isControl: false };
  }
  const esc = str[backslashIdx + 1];
  switch (esc) {
    case "'":
      return { ok: true, value: "'", nextIdx: backslashIdx + 2, isControl: false };
    case '"':
      return { ok: true, value: '"', nextIdx: backslashIdx + 2, isControl: false };
    case '\\':
      return { ok: true, value: '\\', nextIdx: backslashIdx + 2, isControl: false };
    case '?':
      return { ok: true, value: '?', nextIdx: backslashIdx + 2, isControl: false };
    case 'a':
      return { ok: true, value: '\x07', nextIdx: backslashIdx + 2, isControl: true };
    case 'b':
      return { ok: true, value: '\b', nextIdx: backslashIdx + 2, isControl: true };
    case 'e':
    case 'E':
      return { ok: true, value: '\x1b', nextIdx: backslashIdx + 2, isControl: true };
    case 'f':
      return { ok: true, value: '\f', nextIdx: backslashIdx + 2, isControl: true };
    case 'n':
      return { ok: true, value: '\n', nextIdx: backslashIdx + 2, isControl: true };
    case 'r':
      return { ok: true, value: '\r', nextIdx: backslashIdx + 2, isControl: true };
    case 't':
      return { ok: true, value: '\t', nextIdx: backslashIdx + 2, isControl: true };
    case 'v':
      return { ok: true, value: '\v', nextIdx: backslashIdx + 2, isControl: true };
    default:
      break;
  }

  // Octal escape \nnn (1-3 octal digits)
  if (esc >= '0' && esc <= '7') {
    let end = backslashIdx + 1;
    while (end < str.length && end < backslashIdx + 4 && str[end] >= '0' && str[end] <= '7') {
      end += 1;
    }
    const code = parseInt(str.slice(backslashIdx + 1, end), 8) & 0xff;
    const isControl = code < 0x20 || code === 0x7f;
    return { ok: true, value: String.fromCharCode(code), nextIdx: end, isControl };
  }

  // Hex escape \xHH (1-2 hex digits)
  if (esc === 'x') {
    let end = backslashIdx + 2;
    while (end < str.length && end < backslashIdx + 4 && /[0-9a-fA-F]/.test(str[end])) {
      end += 1;
    }
    if (end === backslashIdx + 2) {
      return { ok: false, value: '', nextIdx: backslashIdx + 2, isControl: false };
    }
    const code = parseInt(str.slice(backslashIdx + 2, end), 16);
    const isControl = code < 0x20 || code === 0x7f;
    return { ok: true, value: String.fromCharCode(code), nextIdx: end, isControl };
  }

  // Unicode escape \uHHHH (1-4 hex digits) or \UHHHHHHHH (1-8 hex digits)
  if (esc === 'u' || esc === 'U') {
    const maxDigits = esc === 'u' ? 4 : 8;
    let end = backslashIdx + 2;
    while (end < str.length && end < backslashIdx + 2 + maxDigits && /[0-9a-fA-F]/.test(str[end])) {
      end += 1;
    }
    if (end === backslashIdx + 2) {
      return { ok: false, value: '', nextIdx: backslashIdx + 2, isControl: false };
    }
    const codePoint = parseInt(str.slice(backslashIdx + 2, end), 16);
    if (
      !Number.isFinite(codePoint) ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return { ok: false, value: '', nextIdx: end, isControl: false };
    }
    const isControl =
      codePoint < 0x20 || codePoint === 0x7f || (codePoint >= 0x80 && codePoint <= 0x9f);
    return { ok: true, value: String.fromCodePoint(codePoint), nextIdx: end, isControl };
  }

  // Control character escape \cX
  if (esc === 'c') {
    if (backslashIdx + 2 >= str.length) {
      return { ok: false, value: '', nextIdx: str.length, isControl: true };
    }
    const ctrlCh = str[backslashIdx + 2];
    if (ctrlCh === "'") {
      return { ok: false, value: '', nextIdx: backslashIdx + 2, isControl: true };
    }
    let nextIdx = backslashIdx + 3;
    let effectiveCh = ctrlCh;
    if (
      ctrlCh === '\\' &&
      backslashIdx + 3 < str.length &&
      (str[backslashIdx + 3] === '\\' || str[backslashIdx + 3] === "'")
    ) {
      effectiveCh = str[backslashIdx + 3];
      nextIdx = backslashIdx + 4;
    }
    const charCode = effectiveCh.toUpperCase().charCodeAt(0);
    const code = charCode === 0x3f ? 0x7f : charCode ^ 0x40;
    return {
      ok: true,
      value: String.fromCharCode(code & 0xff),
      nextIdx,
      isControl: true
    };
  }

  // Unrecognized escape in Bash $'...' stays literal (backslash + char)
  return { ok: true, value: `\\${esc}`, nextIdx: backslashIdx + 2, isControl: false };
}

function scanParenGroup(raw, openParenIdx, scanDepth = 0, options = {}) {
  if (scanDepth > MAX_SCAN_DEPTH) {
    return { ok: false, endIdx: raw.length };
  }
  const windowsPathCompat = options.windowsPathCompat !== false;
  let parenDepth = 1;
  let j = openParenIdx + 1;
  let innerSingle = false;
  let innerDouble = false;
  let innerAnsiC = false;
  let doubleQuoteContent = '';
  while (j < raw.length && parenDepth > 0) {
    const c = raw[j];
    const next = j + 1 < raw.length ? raw[j + 1] : '';
    if (innerAnsiC) {
      if (c === '\\') {
        if (j + 1 >= raw.length) {
          return { ok: false, endIdx: raw.length };
        }
        j += 2;
        continue;
      }
      if (c === "'") innerAnsiC = false;
      j += 1;
      continue;
    }
    if (innerSingle) {
      if (c === "'") innerSingle = false;
      j += 1;
      continue;
    }
    if (innerDouble) {
      if (c === '\\') {
        if (windowsPathCompat) {
          const quotedPreview = doubleQuoteContent + peekUntilDelimiter(raw, j, /["\r\n]/);
          if (isWindowsPathLike(quotedPreview)) {
            doubleQuoteContent += c;
            j += 1;
            continue;
          }
        }
        if (j + 1 < raw.length && '"\\$`\n'.includes(next)) {
          doubleQuoteContent += c + next;
          j += 2;
          continue;
        }
        doubleQuoteContent += c;
        j += 1;
        continue;
      } else if (c === '$' && next === '(') {
        const sub = scanParenGroup(raw, j + 1, scanDepth + 1, options);
        if (!sub.ok) return { ok: false, endIdx: raw.length };
        doubleQuoteContent += raw.slice(j, sub.endIdx + 1);
        j = sub.endIdx + 1;
        continue;
      } else if (c === '`') {
        const sub = scanBacktickGroup(raw, j, true, scanDepth + 1);
        if (!sub.ok) return { ok: false, endIdx: raw.length };
        doubleQuoteContent += raw.slice(j, sub.endIdx + 1);
        j = sub.endIdx + 1;
        continue;
      } else if (c === '"') {
        innerDouble = false;
        doubleQuoteContent = '';
        j += 1;
        continue;
      }
      doubleQuoteContent += c;
      j += 1;
      continue;
    }
    if (c === '$' && next === "'") {
      innerAnsiC = true;
      j += 2;
      continue;
    } else if (c === '$' && next === '"') {
      innerDouble = true;
      doubleQuoteContent = '';
      j += 2;
      continue;
    } else if (c === "'") {
      innerSingle = true;
    } else if (c === '"') {
      innerDouble = true;
      doubleQuoteContent = '';
    } else if (c === '\\' && j + 1 < raw.length) {
      j += 1;
    } else if (c === '`') {
      const sub = scanBacktickGroup(raw, j, false, scanDepth + 1);
      if (!sub.ok) return { ok: false, endIdx: raw.length };
      j = sub.endIdx + 1;
      continue;
    } else if (c === '(') {
      parenDepth += 1;
    } else if (c === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        return { ok: true, endIdx: j };
      }
    }
    j += 1;
  }
  return { ok: false, endIdx: raw.length };
}

function tokenizeAndNormalizeSegment(rawSegment, options = {}) {
  const treatBacktickAsEscape = options.treatBacktickAsEscape !== false;
  const windowsPathCompat = options.windowsPathCompat !== false;
  const s = String(rawSegment || '');
  const tokens = [];
  let i = 0;
  let unparseable = false;
  let hasAnsiCOrLocaleQuoting = false;
  let hasAnsiCControlEscape = false;

  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
    if (i >= s.length) break;

    const start = i;
    let value = '';
    let hadQuotesOrEscapes = false;
    let inSingle = false;
    let inDouble = false;
    let inAnsiC = false;
    let doubleQuoteContent = '';

    // Peek raw unquoted span to check if this token looks like a Windows path (e.g. C:\, .\foo, \\server\share\)
    const remaining = s.slice(start);
    const firstWs = remaining.search(/[ \t]/);
    const rawPreview = firstWs === -1 ? remaining : remaining.slice(0, firstWs);
    const preserveBackslash = windowsPathCompat && isWindowsPathLike(rawPreview);

    while (i < s.length) {
      const ch = s[i];

      if (inAnsiC) {
        if (ch === "'") {
          inAnsiC = false;
          i += 1;
        } else if (ch === '\\') {
          const decoded = decodeAnsiCEscape(s, i);
          if (!decoded.ok) {
            unparseable = true;
          } else {
            value += decoded.value;
          }
          if (decoded.isControl) {
            hasAnsiCControlEscape = true;
          }
          i = decoded.nextIdx;
        } else {
          const code = ch.charCodeAt(0);
          if (code < 0x20 || code === 0x7f) {
            hasAnsiCControlEscape = true;
          }
          value += ch;
          i += 1;
        }
        continue;
      }

      if (inSingle) {
        if (ch === "'") {
          inSingle = false;
          i += 1;
        } else {
          value += ch;
          i += 1;
        }
        continue;
      }

      if (inDouble) {
        if (ch === '"') {
          inDouble = false;
          doubleQuoteContent = '';
          i += 1;
        } else if (ch === '\\') {
          if (windowsPathCompat) {
            const quotedPreview = doubleQuoteContent + peekUntilDelimiter(s, i, /["\r\n]/);
            if (isWindowsPathLike(quotedPreview)) {
              value += ch;
              doubleQuoteContent += ch;
              i += 1;
              continue;
            }
          }
          if (i + 1 < s.length && '"\\$`\n'.includes(s[i + 1])) {
            hadQuotesOrEscapes = true;
            value += s[i + 1];
            doubleQuoteContent += ch + s[i + 1];
            i += 2;
          } else {
            value += ch;
            doubleQuoteContent += ch;
            i += 1;
          }
        } else if (ch === '$' && i + 1 < s.length && s[i + 1] === '(') {
          const sub = scanParenGroup(s, i + 1, 0, { windowsPathCompat });
          if (sub.ok) {
            const span = s.slice(i, sub.endIdx + 1);
            value += span;
            doubleQuoteContent += span;
            i = sub.endIdx + 1;
          } else {
            value += ch;
            doubleQuoteContent += ch;
            i += 1;
          }
        } else if (ch === '`') {
          if (treatBacktickAsEscape && i + 1 < s.length) {
            hadQuotesOrEscapes = true;
            value += s[i + 1];
            doubleQuoteContent += ch + s[i + 1];
            i += 2;
          } else if (!treatBacktickAsEscape) {
            const sub = scanBacktickGroup(s, i, true);
            if (sub.ok) {
              const span = s.slice(i, sub.endIdx + 1);
              value += span;
              doubleQuoteContent += span;
              i = sub.endIdx + 1;
            } else {
              value += ch;
              doubleQuoteContent += ch;
              i += 1;
            }
          } else {
            value += ch;
            doubleQuoteContent += ch;
            i += 1;
          }
        } else {
          value += ch;
          doubleQuoteContent += ch;
          i += 1;
        }
        continue;
      }

      if (ch === ' ' || ch === '\t') {
        break;
      }

      if (ch === '$' && i + 1 < s.length && s[i + 1] === "'") {
        inAnsiC = true;
        hadQuotesOrEscapes = true;
        hasAnsiCOrLocaleQuoting = true;
        i += 2;
        continue;
      }

      if (ch === '$' && i + 1 < s.length && s[i + 1] === '"') {
        inDouble = true;
        doubleQuoteContent = '';
        hadQuotesOrEscapes = true;
        hasAnsiCOrLocaleQuoting = true;
        i += 2;
        continue;
      }

      if (ch === "'") {
        inSingle = true;
        hadQuotesOrEscapes = true;
        i += 1;
        continue;
      }

      if (ch === '"') {
        inDouble = true;
        doubleQuoteContent = '';
        hadQuotesOrEscapes = true;
        i += 1;
        continue;
      }

      if (ch === '\\') {
        if (preserveBackslash) {
          value += ch;
          i += 1;
        } else if (i + 1 < s.length) {
          hadQuotesOrEscapes = true;
          value += s[i + 1];
          i += 2;
        } else {
          unparseable = true;
          i += 1;
        }
        continue;
      }

      if ((ch === '$' || ch === '<' || ch === '>') && i + 1 < s.length && s[i + 1] === '(') {
        const sub = scanParenGroup(s, i + 1, 0, { windowsPathCompat });
        if (sub.ok) {
          value += s.slice(i, sub.endIdx + 1);
          i = sub.endIdx + 1;
        } else {
          value += ch;
          i += 1;
        }
        continue;
      }

      if (ch === '`') {
        if (treatBacktickAsEscape) {
          hadQuotesOrEscapes = true;
          if (i + 1 < s.length) {
            value += s[i + 1];
            i += 2;
          } else {
            i += 1;
          }
        } else {
          const sub = scanBacktickGroup(s, i, false);
          if (sub.ok) {
            value += s.slice(i, sub.endIdx + 1);
            i = sub.endIdx + 1;
          } else {
            value += ch;
            i += 1;
          }
        }
        continue;
      }

      if (ch === '^' && i + 1 < s.length && s[i + 1] !== ' ' && s[i + 1] !== '\t') {
        hadQuotesOrEscapes = true;
        value += s[i + 1];
        i += 2;
        continue;
      }

      value += ch;
      i += 1;
    }

    if (inSingle || inDouble || inAnsiC) {
      unparseable = true;
    }

    tokens.push({
      raw: s.slice(start, i),
      value,
      hadQuotesOrEscapes
    });
  }

  return { tokens, unparseable, hasAnsiCOrLocaleQuoting, hasAnsiCControlEscape };
}

function getCommandBinaryIndex(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const val = tokens[idx].value;
    // Skip leading POSIX env assignments like FOO=bar
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(val)) {
      idx += 1;
      continue;
    }
    const lower = path.basename(val).toLowerCase();
    if (COMMAND_WRAPPERS.has(lower) && idx + 1 < tokens.length) {
      idx += 1;
      // Skip flags to wrappers (e.g. sudo -u root, env -i)
      while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return idx < tokens.length ? idx : 0;
}

function normalizeRmFlags(tokens, cmdIdx) {
  if (!tokens.length || cmdIdx >= tokens.length) return null;
  const cmdBase = path.basename(tokens[cmdIdx].value).toLowerCase();
  if (cmdBase !== 'rm') return null;

  const shortFlagSet = new Set();
  const longFlags = [];
  const positionals = [];
  let endOfFlags = false;

  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const val = tokens[i].value;
    if (!endOfFlags && val === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && val.startsWith('--')) {
      const lower = val.toLowerCase();
      if (lower === '--recursive') {
        shortFlagSet.add('r');
      } else if (lower === '--force') {
        shortFlagSet.add('f');
      } else {
        longFlags.push(val);
      }
      continue;
    }
    if (!endOfFlags && /^-[a-zA-Z]+$/.test(val)) {
      for (const ch of val.slice(1)) {
        const lower = ch.toLowerCase();
        shortFlagSet.add(lower === 'r' || lower === 'f' ? lower : ch);
      }
      continue;
    }
    positionals.push(val);
  }

  if (shortFlagSet.size === 0) return null;

  const ordered = [];
  if (shortFlagSet.has('r')) ordered.push('r');
  if (shortFlagSet.has('f')) ordered.push('f');
  for (const ch of shortFlagSet) {
    if (ch !== 'r' && ch !== 'f') ordered.push(ch);
  }

  const parts = ['rm', `-${ordered.join('')}`, ...longFlags, ...positionals];
  return parts.join(' ');
}

function computeSegmentViews(tokens) {
  const normalized = tokens
    .map((t) => t.value)
    .join(' ')
    .trim();
  const cmdIdx = getCommandBinaryIndex(tokens);

  let hasCommandObfuscation = false;
  if (tokens.length > 0 && tokens[0].hadQuotesOrEscapes) {
    hasCommandObfuscation = true;
  }
  if (tokens.length > cmdIdx && tokens[cmdIdx].hadQuotesOrEscapes) {
    hasCommandObfuscation = true;
  }

  const flagNormalized = normalizeRmFlags(tokens, cmdIdx);

  let binaryBasenameNormalized = null;
  if (tokens.length > cmdIdx) {
    const binVal = tokens[cmdIdx].value;
    if (/[\\/]/.test(binVal)) {
      const base = path.basename(binVal);
      if (base && base !== binVal) {
        const rest = tokens.slice(cmdIdx + 1).map((t) => t.value);
        binaryBasenameNormalized = [base, ...rest].join(' ').trim();
      }
    }
  }

  return {
    normalized,
    flagNormalized,
    binaryBasenameNormalized,
    hasCommandObfuscation
  };
}

function buildNormalizedSegment(rawSegment, options = {}) {
  const windowsPathCompat = options.windowsPathCompat !== false;
  const trimmed = String(rawSegment || '').trim();
  const { tokens, unparseable, hasAnsiCOrLocaleQuoting, hasAnsiCControlEscape } =
    tokenizeAndNormalizeSegment(trimmed, {
      treatBacktickAsEscape: false,
      windowsPathCompat
    });
  const posixView = computeSegmentViews(tokens);

  let hasCommandObfuscation = posixView.hasCommandObfuscation;
  let segHasAnsiCOrLocaleQuoting = hasAnsiCOrLocaleQuoting;
  let segHasAnsiCControlEscape = hasAnsiCControlEscape;
  const extraCandidates = [];
  if (trimmed.includes('`')) {
    const psRes = tokenizeAndNormalizeSegment(trimmed, {
      treatBacktickAsEscape: true,
      windowsPathCompat
    });
    const psView = computeSegmentViews(psRes.tokens);
    if (psView.hasCommandObfuscation) hasCommandObfuscation = true;
    if (psRes.hasAnsiCOrLocaleQuoting) segHasAnsiCOrLocaleQuoting = true;
    if (psRes.hasAnsiCControlEscape) segHasAnsiCControlEscape = true;
    if (psView.normalized) extraCandidates.push(psView.normalized);
    if (psView.flagNormalized) extraCandidates.push(psView.flagNormalized);
    if (psView.binaryBasenameNormalized) extraCandidates.push(psView.binaryBasenameNormalized);
  }

  return {
    raw: trimmed,
    tokens,
    normalized: posixView.normalized,
    flagNormalized: posixView.flagNormalized,
    binaryBasenameNormalized: posixView.binaryBasenameNormalized,
    extraCandidates,
    hasCommandObfuscation,
    hasAnsiCOrLocaleQuoting: segHasAnsiCOrLocaleQuoting,
    hasAnsiCControlEscape: segHasAnsiCControlEscape,
    unparseable
  };
}

function collectSegmentCandidates(parsedPass, targetList) {
  if (!parsedPass) return;
  if (parsedPass.fullNormalized) targetList.push(parsedPass.fullNormalized);
  for (const seg of parsedPass.segments) {
    if (seg.normalized) targetList.push(seg.normalized);
    if (seg.flagNormalized) targetList.push(seg.flagNormalized);
    if (seg.binaryBasenameNormalized) targetList.push(seg.binaryBasenameNormalized);
    if (seg.extraCandidates) {
      for (const extra of seg.extraCandidates) {
        targetList.push(extra);
      }
    }
  }
}

function parseShellCommandSinglePass(raw, options = {}) {
  const windowsPathCompat = options.windowsPathCompat !== false;
  const rawSegments = [];
  const operators = [];
  const nestedBodies = [];

  let current = '';
  let unquotedToken = '';
  let doubleQuoteContent = '';
  let inSingle = false;
  let inDouble = false;
  let inAnsiC = false;
  let hasChaining = false;
  let hasPipe = false;
  let hasBackground = false;
  let hasNewline = false;
  let hasSubstitution = false;
  let hasSubshell = false;
  let hasRedirection = false;
  let hasAnsiCOrLocaleQuoting = false;
  let hasAnsiCControlEscape = false;
  let unparseable = false;

  const pushSegment = (op) => {
    rawSegments.push(current);
    current = '';
    unquotedToken = '';
    if (op !== null) operators.push(op);
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = i + 1 < raw.length ? raw[i + 1] : '';

    if (inAnsiC) {
      if (ch === '\\') {
        if (i + 1 >= raw.length) {
          unparseable = true;
          current += ch;
          continue;
        }
        current += ch + next;
        i += 1;
        continue;
      }
      current += ch;
      if (ch === "'") inAnsiC = false;
      continue;
    }

    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {
      if (ch === '\\') {
        if (windowsPathCompat) {
          const quotedPreview = doubleQuoteContent + peekUntilDelimiter(raw, i, /["\r\n]/);
          if (isWindowsPathLike(quotedPreview)) {
            current += ch;
            doubleQuoteContent += ch;
            continue;
          }
        }
        if (i + 1 < raw.length && '"\\$`\n'.includes(next)) {
          current += ch + next;
          doubleQuoteContent += ch + next;
          i += 1;
          continue;
        }
      }
      if (ch === '$' && next === '(') {
        hasSubstitution = true;
        const sub = scanParenGroup(raw, i + 1, 0, { windowsPathCompat });
        if (!sub.ok) {
          unparseable = true;
          const span = raw.slice(i, sub.endIdx);
          current += span;
          doubleQuoteContent += span;
          i = sub.endIdx - 1;
        } else {
          const innerBody = raw.slice(i + 2, sub.endIdx).trim();
          if (innerBody) nestedBodies.push(innerBody);
          const span = raw.slice(i, sub.endIdx + 1);
          current += span;
          doubleQuoteContent += span;
          i = sub.endIdx;
        }
        continue;
      } else if (ch === '`') {
        hasSubstitution = true;
        const sub = scanBacktickGroup(raw, i, true);
        if (!sub.ok) {
          unparseable = true;
          current += ch;
          doubleQuoteContent += ch;
        } else {
          const innerBody = sub.body.trim();
          if (innerBody) nestedBodies.push(innerBody);
          const span = raw.slice(i, sub.endIdx + 1);
          current += span;
          doubleQuoteContent += span;
          i = sub.endIdx;
        }
        continue;
      }
      current += ch;
      if (ch === '"') {
        inDouble = false;
        doubleQuoteContent = '';
      } else {
        doubleQuoteContent += ch;
      }
      continue;
    }

    // Outside quotes
    if (ch === ' ' || ch === '\t') {
      unquotedToken = '';
      current += ch;
      continue;
    }

    if (ch === '$' && next === "'") {
      inAnsiC = true;
      hasAnsiCOrLocaleQuoting = true;
      unquotedToken = '';
      current += "$'";
      i += 1;
      continue;
    }

    if (ch === '$' && next === '"') {
      inDouble = true;
      hasAnsiCOrLocaleQuoting = true;
      doubleQuoteContent = '';
      unquotedToken = '';
      current += '$"';
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      unquotedToken = '';
      current += ch;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      doubleQuoteContent = '';
      unquotedToken = '';
      current += ch;
      continue;
    }

    if (ch === '\\') {
      if (windowsPathCompat) {
        const tokenPreview = unquotedToken + peekUntilDelimiter(raw, i, /[\s"'|&;<>()\r\n]/);
        if (isWindowsPathLike(tokenPreview)) {
          current += ch;
          unquotedToken += ch;
          continue;
        }
      }
      if (i + 1 < raw.length) {
        current += ch + next;
        unquotedToken += ch + next;
        i += 1;
      } else {
        unparseable = true;
        current += ch;
        unquotedToken += ch;
      }
      continue;
    }

    if (ch === '^' && next && next !== ' ' && next !== '\t' && next !== '\r' && next !== '\n') {
      current += ch + next;
      unquotedToken += ch + next;
      i += 1;
      continue;
    }

    if (ch === '`') {
      hasSubstitution = true;
      const sub = scanBacktickGroup(raw, i, false);
      if (!sub.ok) {
        unparseable = true;
        current += ch;
      } else {
        const innerBody = sub.body.trim();
        if (innerBody) nestedBodies.push(innerBody);
        current += raw.slice(i, sub.endIdx + 1);
        i = sub.endIdx;
      }
      continue;
    }

    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      hasSubstitution = true;
      // Extract inner body up to matching ')' for nested deny/ask inspection
      const sub = scanParenGroup(raw, i + 1, 0, { windowsPathCompat });
      if (!sub.ok) {
        unparseable = true;
        current += raw.slice(i, sub.endIdx);
        i = sub.endIdx - 1;
      } else {
        const innerBody = raw.slice(i + 2, sub.endIdx).trim();
        if (innerBody) nestedBodies.push(innerBody);
        current += raw.slice(i, sub.endIdx + 1);
        i = sub.endIdx;
      }
      continue;
    }

    if (ch === '(' || ch === ')') {
      hasSubshell = true;
      if (ch === '(') {
        // Also inspect inner subshell body
        const sub = scanParenGroup(raw, i, 0, { windowsPathCompat });
        if (sub.ok) {
          const innerBody = raw.slice(i + 1, sub.endIdx).trim();
          if (innerBody) nestedBodies.push(innerBody);
        } else {
          unparseable = true;
        }
      }
      current += ch;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      hasNewline = true;
      hasChaining = true;
      if (ch === '\r' && next === '\n') i += 1;
      pushSegment('\n');
      continue;
    }

    if (ch === '&' && next === '&') {
      hasChaining = true;
      i += 1;
      pushSegment('&&');
      continue;
    }

    if (ch === '|' && next === '|') {
      hasChaining = true;
      i += 1;
      pushSegment('||');
      continue;
    }

    if (ch === '|' && next === '&') {
      hasChaining = true;
      hasPipe = true;
      i += 1;
      pushSegment('|&');
      continue;
    }

    if (ch === ';') {
      hasChaining = true;
      pushSegment(';');
      continue;
    }

    if (ch === '|') {
      hasChaining = true;
      hasPipe = true;
      pushSegment('|');
      continue;
    }

    // Handle redirections containing & (e.g. &>, >&, <& , 2>&1) without mis-splitting as background &
    if (ch === '&' && next === '>') {
      hasRedirection = true;
      unquotedToken = '';
      current += '&>';
      i += 1;
      continue;
    }

    if (ch === '>' || ch === '<') {
      hasRedirection = true;
      unquotedToken = '';
      current += ch;
      if (next === '&' || next === '>' || next === '<') {
        current += next;
        i += 1;
        if (ch === '<' && next === '<' && raw[i + 1] === '<') {
          current += '<';
          i += 1;
        }
      }
      continue;
    }

    if (ch === '&') {
      hasChaining = true;
      hasBackground = true;
      pushSegment('&');
      continue;
    }

    current += ch;
    unquotedToken += ch;
  }

  if (inSingle || inDouble || inAnsiC) {
    unparseable = true;
  }

  rawSegments.push(current);

  const segments = [];
  const fullParts = [];
  let hasCommandObfuscation = false;

  for (let idx = 0; idx < rawSegments.length; idx += 1) {
    const trimmed = rawSegments[idx].trim();
    if (trimmed) {
      const seg = buildNormalizedSegment(trimmed, { windowsPathCompat });
      segments.push(seg);
      if (seg.hasCommandObfuscation) hasCommandObfuscation = true;
      if (seg.hasAnsiCOrLocaleQuoting) hasAnsiCOrLocaleQuoting = true;
      if (seg.hasAnsiCControlEscape) hasAnsiCControlEscape = true;
      if (seg.unparseable) unparseable = true;
      fullParts.push(seg.normalized);
    }
    if (idx < operators.length) {
      fullParts.push(operators[idx]);
    }
  }

  const fullNormalized = fullParts.join(' ').replace(/\s+/g, ' ').trim();
  const hasUnsafeShellSyntax =
    segments.length > 1 ||
    hasChaining ||
    hasPipe ||
    hasBackground ||
    hasNewline ||
    hasSubstitution ||
    hasSubshell ||
    hasRedirection ||
    hasAnsiCControlEscape ||
    unparseable;

  return {
    segments,
    operators,
    nestedBodies,
    fullNormalized,
    hasChaining,
    hasPipe,
    hasBackground,
    hasNewline,
    hasSubstitution,
    hasSubshell,
    hasRedirection,
    hasCommandObfuscation,
    hasAnsiCOrLocaleQuoting,
    hasAnsiCControlEscape,
    unparseable,
    hasUnsafeShellSyntax
  };
}

function parseShellCommand(rawCommand, depth = 0) {
  const raw = String(rawCommand || '');
  const winParsed = parseShellCommandSinglePass(raw, { windowsPathCompat: true });
  const runStrictPosixPass = raw.includes('\\') && HAS_QUOTE_OR_METACHAR_RE.test(raw);
  const posixParsed = runStrictPosixPass
    ? parseShellCommandSinglePass(raw, { windowsPathCompat: false })
    : null;

  let hasChaining = winParsed.hasChaining || Boolean(posixParsed && posixParsed.hasChaining);
  let hasPipe = winParsed.hasPipe || Boolean(posixParsed && posixParsed.hasPipe);
  let hasBackground = winParsed.hasBackground || Boolean(posixParsed && posixParsed.hasBackground);
  let hasNewline = winParsed.hasNewline || Boolean(posixParsed && posixParsed.hasNewline);
  let hasSubstitution =
    winParsed.hasSubstitution || Boolean(posixParsed && posixParsed.hasSubstitution);
  let hasSubshell = winParsed.hasSubshell || Boolean(posixParsed && posixParsed.hasSubshell);
  let hasRedirection =
    winParsed.hasRedirection || Boolean(posixParsed && posixParsed.hasRedirection);
  let hasCommandObfuscation =
    winParsed.hasCommandObfuscation || Boolean(posixParsed && posixParsed.hasCommandObfuscation);
  let hasAnsiCOrLocaleQuoting =
    winParsed.hasAnsiCOrLocaleQuoting ||
    Boolean(posixParsed && posixParsed.hasAnsiCOrLocaleQuoting);
  let hasAnsiCControlEscape =
    winParsed.hasAnsiCControlEscape || Boolean(posixParsed && posixParsed.hasAnsiCControlEscape);
  let unparseable = winParsed.unparseable || Boolean(posixParsed && posixParsed.unparseable);

  const alternateCandidates = [];
  if (posixParsed) {
    collectSegmentCandidates(posixParsed, alternateCandidates);
  }

  // Union nested bodies across both passes (deduplicated) before recursive parsing
  const nestedBodies = [];
  const seenBodies = new Set();
  const addBody = (body) => {
    if (!body || seenBodies.has(body)) return;
    seenBodies.add(body);
    nestedBodies.push(body);
  };
  for (const body of winParsed.nestedBodies) addBody(body);
  if (posixParsed) {
    for (const body of posixParsed.nestedBodies) addBody(body);
  }

  // Also parse nested bodies (from $(...) / `...` / (...) / <(...) / >(...)) for rule matching
  const nestedCandidates = [];
  if (nestedBodies.length > 0) {
    if (depth >= MAX_NESTED_DEPTH) {
      unparseable = true;
    } else {
      for (const body of nestedBodies) {
        const inner = parseShellCommand(body, depth + 1);
        if (inner.unparseable) unparseable = true;
        if (inner.hasCommandObfuscation) hasCommandObfuscation = true;
        if (inner.hasAnsiCOrLocaleQuoting) hasAnsiCOrLocaleQuoting = true;
        if (inner.hasAnsiCControlEscape) hasAnsiCControlEscape = true;
        collectSegmentCandidates(inner, nestedCandidates);
        if (inner.alternateCandidates) {
          for (const alt of inner.alternateCandidates) {
            nestedCandidates.push(alt);
          }
        }
        for (const deeper of inner.nestedCandidates) {
          nestedCandidates.push(deeper);
        }
      }
    }
  }

  const hasUnsafeShellSyntax =
    winParsed.segments.length > 1 ||
    Boolean(posixParsed && posixParsed.segments.length > 1) ||
    hasChaining ||
    hasPipe ||
    hasBackground ||
    hasNewline ||
    hasSubstitution ||
    hasSubshell ||
    hasRedirection ||
    hasAnsiCControlEscape ||
    unparseable;

  return {
    raw,
    segments: winParsed.segments,
    operators: winParsed.operators,
    fullNormalized: winParsed.fullNormalized,
    alternateCandidates,
    nestedCandidates,
    hasChaining,
    hasPipe,
    hasBackground,
    hasNewline,
    hasSubstitution,
    hasSubshell,
    hasRedirection,
    hasCommandObfuscation,
    hasAnsiCOrLocaleQuoting,
    hasAnsiCControlEscape,
    unparseable,
    hasUnsafeShellSyntax
  };
}

function buildRuleMatchCandidates(kind, target, parsedCmd, canonicalTarget = '') {
  const candidates = [];
  const seen = new Set();
  const add = (text) => {
    if (typeof text !== 'string') return;
    const t = text.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    candidates.push(t);
  };

  add(target);
  if (kind === 'file' && canonicalTarget) {
    add(canonicalTarget);
  }
  if (kind === 'command' && parsedCmd) {
    add(parsedCmd.fullNormalized);
    for (const seg of parsedCmd.segments) {
      add(seg.normalized);
      add(seg.flagNormalized);
      add(seg.binaryBasenameNormalized);
      if (seg.extraCandidates) {
        for (const extra of seg.extraCandidates) {
          add(extra);
        }
      }
    }
    if (parsedCmd.alternateCandidates) {
      for (const alt of parsedCmd.alternateCandidates) {
        add(alt);
      }
    }
    for (const nested of parsedCmd.nestedCandidates) {
      add(nested);
    }
  }
  return candidates;
}

function matchFirstRule(rules, targetText) {
  if (!targetText || !Array.isArray(rules)) return null;
  for (const rule of rules) {
    if (!rule || rule.enabled === false || typeof rule.pattern !== 'string' || !rule.pattern.trim())
      continue;
    try {
      const re = new RegExp(rule.pattern, 'i');
      if (re.test(targetText)) return rule;
    } catch {}
  }
  return null;
}

function matchFirstRuleAny(rules, candidates) {
  if (!Array.isArray(rules) || !Array.isArray(candidates) || candidates.length === 0) return null;
  for (const rule of rules) {
    if (!rule || rule.enabled === false || typeof rule.pattern !== 'string' || !rule.pattern.trim())
      continue;
    try {
      const re = new RegExp(rule.pattern, 'i');
      for (const candidate of candidates) {
        if (re.test(candidate)) return rule;
      }
    } catch {}
  }
  return null;
}

function evaluateToolCallPure(input, config = {}) {
  const { kind, toolName, target } = extractToolTarget(input?.toolCall);
  const workspacePaths = Array.isArray(input?.workspacePaths) ? input.workspacePaths : [];
  const cfg = {
    enabled: config.enabled !== false,
    mode: ['smart', 'strict_auto', 'guard_only'].includes(config.mode) ? config.mode : 'smart',
    protectOutsideWorkspace: config.protectOutsideWorkspace !== false,
    denyRules: Array.isArray(config.denyRules) ? config.denyRules : DEFAULT_RULES.denyRules,
    askRules: Array.isArray(config.askRules) ? config.askRules : DEFAULT_RULES.askRules,
    allowRules: Array.isArray(config.allowRules) ? config.allowRules : DEFAULT_RULES.allowRules
  };

  if (!cfg.enabled) {
    return {
      decision: 'allow',
      reason: 'Auto 智能审批已关闭，交由宿主默认策略处理',
      source: 'disabled',
      matchedRule: null,
      kind,
      toolName,
      target
    };
  }

  const parsedCmd = kind === 'command' ? parseShellCommand(target) : null;
  const canonicalRes = kind === 'file' && target ? resolveCanonicalPath(target) : null;
  const canonicalTarget = canonicalRes && canonicalRes.ok ? canonicalRes.path : '';
  const ruleCandidates = buildRuleMatchCandidates(kind, target, parsedCmd, canonicalTarget);

  const denyMatch = matchFirstRuleAny(cfg.denyRules, ruleCandidates);
  if (denyMatch) {
    return {
      decision: 'deny',
      reason: `[Auto Guard 硬拦截] 命中规则「${denyMatch.label || denyMatch.id}」`,
      source: 'deny_rule',
      matchedRule: denyMatch.label || denyMatch.id,
      kind,
      toolName,
      target
    };
  }

  const askMatch = matchFirstRuleAny(cfg.askRules, ruleCandidates);
  if (askMatch) {
    return {
      decision: 'force_ask',
      reason: `[Auto Guard 风险确认] 命中高危规则「${askMatch.label || askMatch.id}」，请人工确认`,
      source: 'ask_rule',
      matchedRule: askMatch.label || askMatch.id,
      kind,
      toolName,
      target
    };
  }

  if (kind === 'file' && canonicalRes && !canonicalRes.ok) {
    return {
      decision: 'force_ask',
      reason: `[Auto Guard 边界保护] 无法验证目标真实路径 (${target})，请人工确认`,
      source: 'outside_workspace',
      matchedRule: '工作区外文件修改保护',
      kind,
      toolName,
      target
    };
  }

  if (
    kind === 'file' &&
    cfg.protectOutsideWorkspace &&
    workspacePaths.length > 0 &&
    !isPathInsideWorkspaces(target, workspacePaths)
  ) {
    return {
      decision: 'force_ask',
      reason: `[Auto Guard 边界保护] 文件位于当前工作区外 (${target})，请人工确认`,
      source: 'outside_workspace',
      matchedRule: '工作区外文件修改保护',
      kind,
      toolName,
      target
    };
  }

  if (kind === 'command' && parsedCmd && parsedCmd.unparseable) {
    return {
      decision: 'force_ask',
      reason: '[Auto Guard 风险确认] 命令存在未闭合引号或无法安全解析的语法，请人工确认',
      source: 'shell_parse_error',
      matchedRule: '命令语法解析异常',
      kind,
      toolName,
      target
    };
  }

  if (cfg.mode === 'guard_only') {
    if (
      kind === 'command' &&
      parsedCmd &&
      (parsedCmd.hasCommandObfuscation ||
        (parsedCmd.hasUnsafeShellSyntax && parsedCmd.hasAnsiCOrLocaleQuoting))
    ) {
      return {
        decision: 'force_ask',
        reason: '[Auto Guard 风险确认] 命令包含混淆语法或 ANSI-C/本地化引号，请人工确认',
        source: 'shell_metachar_guard',
        matchedRule: 'Shell 元字符或命令混淆保护',
        kind,
        toolName,
        target
      };
    }
    return {
      decision: 'allow',
      reason: 'Auto Guard 仅高危护栏模式：未命中高危规则，交由宿主策略处理',
      source: 'guard_only',
      matchedRule: null,
      kind,
      toolName,
      target
    };
  }

  const canMatchAllowRules =
    kind !== 'command' ||
    (parsedCmd &&
      parsedCmd.segments.length === 1 &&
      !parsedCmd.hasUnsafeShellSyntax &&
      !parsedCmd.hasCommandObfuscation);

  const allowMatch = canMatchAllowRules ? matchFirstRule(cfg.allowRules, target) : null;
  if (allowMatch) {
    return {
      decision: 'auto_approve',
      reason: `[Auto Guard 自动放行] 命中安全白名单「${allowMatch.label || allowMatch.id}」`,
      source: 'allow_rule',
      matchedRule: allowMatch.label || allowMatch.id,
      kind,
      toolName,
      target
    };
  }

  if (kind === 'file') {
    return {
      decision: 'auto_approve',
      reason: '[Auto Guard 自动放行] 工作区内文件编辑',
      source: 'workspace_file',
      matchedRule: '工作区内文件修改',
      kind,
      toolName,
      target
    };
  }

  if (cfg.mode === 'strict_auto') {
    return {
      decision: 'force_ask',
      reason: '[Auto Guard 严格白名单] 命令未匹配安全白名单，请人工确认',
      source: 'strict_fallback',
      matchedRule: null,
      kind,
      toolName,
      target
    };
  }

  if (
    kind === 'command' &&
    parsedCmd &&
    (parsedCmd.hasUnsafeShellSyntax || parsedCmd.hasCommandObfuscation)
  ) {
    return {
      decision: 'force_ask',
      reason: '[Auto Guard 风险确认] 命令包含 Shell 链接/替换/重定向或命令名混淆语法，请人工确认',
      source: 'shell_metachar_guard',
      matchedRule: 'Shell 元字符或命令混淆保护',
      kind,
      toolName,
      target
    };
  }

  return {
    decision: 'auto_approve',
    reason: '[Auto Guard 智能放行] 未命中高危或越界规则',
    source: 'smart_default',
    matchedRule: null,
    kind,
    toolName,
    target
  };
}

function appendAuditEntrySafe(stateDir, entry) {
  try {
    const auditPath = path.join(stateDir, 'autoguard_audit.json');
    const current = readJsonSafe(auditPath);
    const list = Array.isArray(current) ? current : [];
    list.unshift({
      ts: new Date().toISOString(),
      toolName: entry.toolName || '',
      decision: entry.decision || 'allow',
      source: entry.source || '',
      matchedRule: entry.matchedRule || null,
      target: String(entry.target || '').slice(0, 220)
    });
    if (list.length > 60) list.length = 60;
    fs.mkdirSync(stateDir, { recursive: true });
    const tmp = `${auditPath}.tmp_${process.pid}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      fs.renameSync(tmp, auditPath);
    } catch {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
    }
  } catch {}
}

async function runCliHook() {
  let cfg = null;
  try {
    cfg = loadEffectiveConfig();
  } catch {
    process.stdout.write(
      JSON.stringify({
        decision: 'deny',
        reason: '[Auto Guard Fail-Closed] 配置读取异常，已主动拒绝工具调用'
      })
    );
    return;
  }

  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    if (!cfg.enabled) {
      process.stdout.write(JSON.stringify({ decision: 'allow', reason: '' }));
      return;
    }
    process.stdout.write(
      JSON.stringify({
        decision: 'deny',
        reason: '[Auto Guard Fail-Closed] 无法读取工具调用输入，已主动拒绝执行'
      })
    );
    return;
  }

  let input = {};
  try {
    if (raw && raw.trim()) input = JSON.parse(raw);
  } catch {
    if (!cfg.enabled) {
      process.stdout.write(JSON.stringify({ decision: 'allow', reason: 'Auto Guard disabled' }));
      return;
    }
    process.stdout.write(
      JSON.stringify({
        decision: 'deny',
        reason: '[Auto Guard Fail-Closed] 工具调用输入 JSON 无效，已主动拒绝执行'
      })
    );
    return;
  }

  try {
    const res = evaluateToolCallPure(input, cfg);
    if (cfg.enabled) {
      appendAuditEntrySafe(cfg.stateDir, res);
    }
    process.stdout.write(
      JSON.stringify({
        decision: res.decision,
        reason: res.reason
      })
    );
  } catch {
    if (!cfg.enabled) {
      process.stdout.write(JSON.stringify({ decision: 'allow', reason: '' }));
      return;
    }
    process.stdout.write(
      JSON.stringify({
        decision: 'deny',
        reason: '[Auto Guard Fail-Closed] 护栏求值异常，已主动拒绝工具调用'
      })
    );
  }
}

if (require.main === module) {
  void runCliHook();
}

module.exports = {
  DEFAULT_RULES,
  resolveStateDir,
  loadEffectiveConfig,
  extractToolTarget,
  resolveCanonicalPath,
  isPathInsideWorkspaces,
  parseShellCommand,
  evaluateToolCallPure,
  runCliHook
};
