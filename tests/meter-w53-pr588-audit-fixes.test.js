'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const uiThemeGate = require(path.join(ROOT, 'scripts', 'check-ui-theme-tokens.js'));
const buildRendererMod = require(path.join(ROOT, 'scripts', 'build-renderer.js'));
const AGSidebarRecent = require(path.join(ROOT, 'src', 'renderer', 'sidebar-recent.js'));
const { CdpClient, findBrowserExecutable, waitForPageReady } = require(path.join(ROOT, 'tests', 'host-settings-browser-fixture.js'));

function scanOrdinaryCommentsLexical(src) {
  const SLASH = 47;
  const STAR = 42;
  const BACKSLASH = 92;
  const NEWLINE = 10;
  const SQUOTE = 39;
  const DQUOTE = 34;
  const BACKTICK = 96;
  const DOLLAR = 36;
  const LBRACE = 123;
  const RBRACE = 125;

  const htmlOpen = String.fromCharCode(60, 33, 45, 45);
  const htmlClose = String.fromCharCode(45, 45, 62);
  const blockOpen = String.fromCharCode(47, 42);
  const blockClose = String.fromCharCode(42, 47);

  const isDirectiveText = (txt) => (
    /@(?:ag-ide-exclude-(?:start|end)|INSERT_[A-Z0-9_]+)/.test(txt)
    || /BEGIN FSP_PROTO|END FSP_PROTO|MIT License|Permission is hereby granted/i.test(txt)
  );

  const hits = [];
  let i = 0;
  let line = 1;
  const len = src.length;
  let prevTokenType = 'start';
  let prevWord = '';
  const templateBraceStack = [];
  const regexPrefixWords = new Set([
    'return', 'throw', 'case', 'delete', 'void', 'typeof',
    'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do'
  ]);
  const canStartRegex = () => (
    prevTokenType === 'start'
    || prevTokenType === 'punct'
    || (prevTokenType === 'word' && regexPrefixWords.has(prevWord))
  );

  const scanTemplateChunk = (chunk, startLine) => {
    let pos = 0;
    while (pos < chunk.length) {
      const hIdx = chunk.indexOf(htmlOpen, pos);
      if (hIdx === -1) break;
      const hEnd = chunk.indexOf(htmlClose, hIdx + 4);
      const raw = hEnd >= 0 ? chunk.slice(hIdx, hEnd + 3) : chunk.slice(hIdx, hIdx + 48);
      if (!isDirectiveText(raw)) {
        const nlCount = (chunk.slice(0, hIdx).match(/\n/g) || []).length;
        hits.push({ line: startLine + nlCount, kind: 'template_html', text: raw.slice(0, 80) });
      }
      pos = hEnd >= 0 ? hEnd + 3 : chunk.length;
    }
    pos = 0;
    while (pos < chunk.length) {
      const cIdx = chunk.indexOf(blockOpen, pos);
      if (cIdx === -1) break;
      const cEnd = chunk.indexOf(blockClose, cIdx + 2);
      const raw = cEnd >= 0 ? chunk.slice(cIdx, cEnd + 2) : chunk.slice(cIdx, cIdx + 48);
      if (!isDirectiveText(raw)) {
        const nlCount = (chunk.slice(0, cIdx).match(/\n/g) || []).length;
        hits.push({ line: startLine + nlCount, kind: 'template_block', text: raw.slice(0, 80) });
      }
      pos = cEnd >= 0 ? cEnd + 2 : chunk.length;
    }
  };

  const readTemplateSegment = () => {
    const chunkStart = i;
    const chunkStartLine = line;
    while (i < len) {
      const code = src.charCodeAt(i);
      if (code === BACKSLASH) {
        if (i + 1 < len && src.charCodeAt(i + 1) === NEWLINE) line += 1;
        i += 2;
        continue;
      }
      if (code === NEWLINE) {
        line += 1;
        i += 1;
        continue;
      }
      if (code === BACKTICK) {
        scanTemplateChunk(src.slice(chunkStart, i), chunkStartLine);
        i += 1;
        prevTokenType = 'value';
        prevWord = '';
        return;
      }
      if (code === DOLLAR && i + 1 < len && src.charCodeAt(i + 1) === LBRACE) {
        scanTemplateChunk(src.slice(chunkStart, i), chunkStartLine);
        i += 2;
        templateBraceStack.push(0);
        prevTokenType = 'punct';
        prevWord = '';
        return;
      }
      i += 1;
    }
  };

  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === NEWLINE) { line += 1; i += 1; continue; }
    if (c === 32 || c === 9 || c === 13) { i += 1; continue; }
    if (c === SQUOTE || c === DQUOTE) {
      const q = c;
      i += 1;
      while (i < len) {
        const sc = src.charCodeAt(i);
        if (sc === BACKSLASH) {
          if (i + 1 < len && src.charCodeAt(i + 1) === NEWLINE) line += 1;
          i += 2;
          continue;
        }
        if (sc === NEWLINE) line += 1;
        i += 1;
        if (sc === q) break;
      }
      prevTokenType = 'value';
      prevWord = '';
      continue;
    }
    if (c === BACKTICK) {
      i += 1;
      readTemplateSegment();
      continue;
    }
    if (c === LBRACE) {
      if (templateBraceStack.length > 0) templateBraceStack[templateBraceStack.length - 1] += 1;
      i += 1;
      prevTokenType = 'punct';
      prevWord = '';
      continue;
    }
    if (c === RBRACE) {
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        i += 1;
        readTemplateSegment();
        continue;
      }
      if (templateBraceStack.length > 0) templateBraceStack[templateBraceStack.length - 1] -= 1;
      i += 1;
      prevTokenType = 'close';
      prevWord = '';
      continue;
    }
    if (c === SLASH && i + 1 < len) {
      const next = src.charCodeAt(i + 1);
      if (next === SLASH) {
        const nl = src.indexOf('\n', i + 2);
        const raw = nl >= 0 ? src.slice(i, nl) : src.slice(i);
        if (!isDirectiveText(raw)) hits.push({ line, kind: 'line', text: raw.slice(0, 80) });
        i = nl >= 0 ? nl : len;
        continue;
      }
      if (next === STAR) {
        const startLine = line;
        const end = src.indexOf(blockClose, i + 2);
        const raw = end >= 0 ? src.slice(i, end + 2) : src.slice(i);
        if (!isDirectiveText(raw)) hits.push({ line: startLine, kind: 'block', text: raw.slice(0, 80) });
        for (const ch of raw) if (ch === '\n') line += 1;
        i = end >= 0 ? end + 2 : len;
        continue;
      }
      if (canStartRegex()) {
        i += 1;
        let inClass = false;
        while (i < len) {
          const rc = src.charCodeAt(i);
          if (rc === BACKSLASH) { i += 2; continue; }
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === SLASH && !inClass) {
            i += 1;
            while (i < len && /[a-z]/i.test(src[i])) i += 1;
            break;
          }
          if (rc === NEWLINE) { line += 1; break; }
          i += 1;
        }
        prevTokenType = 'value';
        prevWord = '';
        continue;
      }
    }
    if (/[A-Za-z0-9_$]/.test(src[i])) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      prevWord = src.slice(start, i);
      prevTokenType = 'word';
      continue;
    }
    const ch = src[i];
    i += 1;
    prevTokenType = (ch === ')' || ch === ']') ? 'close' : 'punct';
    prevWord = '';
  }
  return hits;
}

function parseRgbCss(raw) {
  const m = String(raw || '').trim().match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4])
  };
}

function compositeOver(fg, bg) {
  const a = Math.max(0, Math.min(1, fg.a));
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1
  };
}

function relativeLuminance(rgb) {
  const toLinear = (v) => {
    const s = Math.max(0, Math.min(255, v)) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function extractTokenFiveLineCssFromMain() {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'main.js'), 'utf8');
  const start = mainSrc.indexOf('#composer-status-bar .token-five-line-card {');
  const end = mainSrc.indexOf('#composer-status-bar .csb-speed-text,', start);
  assert.ok(start > 0 && end > start, 'Expected .token-five-line-card CSS block in src/renderer/main.js');
  return mainSrc.slice(start, end);
}

test('F-01: check-ui-theme-tokens rejects git option injection (--output) without modifying outside files and hardens CLI parsing', () => {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-w53-f01-'));
  const repoDir = path.join(sandboxDir, 'repo');
  const outsideVictim = path.join(sandboxDir, 'outside-victim.json');
  const originalPayload = '{"secret":"ORIGINAL_INTACT_DATA"}';
  const scriptPath = path.join(ROOT, 'scripts', 'check-ui-theme-tokens.js');

  try {
    fs.mkdirSync(path.join(repoDir, 'src', 'renderer'), { recursive: true });
    fs.writeFileSync(outsideVictim, originalPayload, 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'renderer', 'a.js'), 'const a = 1;\n', 'utf8');

    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'renderer', 'a.js'), 'const a = "background: #1c1d20;";\n', 'utf8');

    assert.throws(
      () => uiThemeGate.auditUiThemeDiff({ rootDir: repoDir, diffBase: `--output=${outsideVictim}` }),
      /Invalid or unsafe --diff-base value/
    );
    assert.equal(fs.readFileSync(outsideVictim, 'utf8'), originalPayload, 'Outside victim file must remain byte-for-byte untouched');

    assert.throws(
      () => uiThemeGate.validateAndNormalizeDiffBase(repoDir, 'HEAD..--output=foo'),
      /Invalid or unsafe --diff-base value/
    );
    assert.throws(
      () => uiThemeGate.validateAndNormalizeDiffBase(repoDir, 'HEAD..-badflag'),
      /Invalid or unsafe git diff base revision/
    );
    assert.throws(
      () => uiThemeGate.validateAndNormalizeDiffBase(repoDir, 'HEAD...a..b'),
      /Invalid or unsafe git diff base revision/
    );
    assert.throws(
      () => uiThemeGate.validateAndNormalizeDiffBase(repoDir, 'HEAD --stat'),
      /Invalid or unsafe --diff-base value/
    );
    assert.throws(
      () => uiThemeGate.validateAndNormalizeDiffBase(repoDir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'),
      /not a valid commit/
    );
    assert.equal(uiThemeGate.validateAndNormalizeDiffBase(repoDir, 'HEAD'), 'HEAD');

    const cliAttack = spawnSync(
      process.execPath,
      [scriptPath, `--diff-base=--output=${outsideVictim}`],
      { cwd: repoDir, encoding: 'utf8', windowsHide: true }
    );
    assert.notEqual(cliAttack.status, 0, 'CLI must reject --diff-base=--output=...');
    assert.equal(fs.readFileSync(outsideVictim, 'utf8'), originalPayload, 'CLI attack must not touch outside victim file');

    const badArgCases = [
      ['--diff-base'],
      ['--diff-base='],
      ['--diff-base', '-v'],
      ['--diff-base', '--output=x.txt'],
      ['--unknown-flag']
    ];
    for (const args of badArgCases) {
      const res = spawnSync(process.execPath, [scriptPath, ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        windowsHide: true
      });
      assert.notEqual(res.status, 0, `Expected non-zero exit code for CLI args: ${args.join(' ')}`);
    }

    const strictRes = spawnSync(process.execPath, [scriptPath, '--strict', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(strictRes.status, 0, `Expected --strict to succeed, stderr=${strictRes.stderr}`);
    assert.equal(JSON.parse(strictRes.stdout).ok, true);
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
});

test('F-02: Governance docs have zero forbidden terms and build-renderer strict mode propagates errors without bracketed CLI tags', () => {
  const forbiddenTerms = [
    '\u5220\u9664\u6ce8\u91ca',
    '0 \u6ce8\u91ca',
    'AI \u6ce8\u91ca',
    '\u6e05\u7406\u6ce8\u91ca',
    '\u65e0\u4eba\u503c\u5b88',
    'unat' + 'tended',
    'auton' + 'omous',
    'hands' + '-off',
    'Pro' + ' Max',
    'elviscjn' + '-cjn',
    'Antigravity' + 'ContextMeter',
    '\u5f7b\u5e95',
    '\u675c\u7edd',
    '\u9a7e\u9a76\u8231',
    '\u6b66\u5668\u5e93'
  ];
  const docs = [
    '.github/pull_request_template.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
    'docs/UI_COMPONENT_SPEC.md'
  ];
  for (const rel of docs) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8').toLowerCase();
    for (const term of forbiddenTerms) {
      assert.equal(
        content.includes(term.toLowerCase()),
        false,
        `${rel} must not contain forbidden term`
      );
    }
  }

  const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build-renderer.js'), 'utf8');
  assert.equal(buildSrc.includes('[UI \u914d\u8272\u63d0\u9192]'), false);
  assert.equal(buildSrc.includes('  - [${v.rule}]'), false);
  assert.match(buildSrc, /UI \u914d\u8272\u63d0\u793a:/);

  const checkerResolved = require.resolve(path.join(ROOT, 'scripts', 'check-ui-theme-tokens.js'));
  const origCacheEntry = require.cache[checkerResolved];
  const origExitCode = process.exitCode;
  const origConsoleError = console.error;
  const capturedErrors = [];
  console.error = (...args) => capturedErrors.push(args.join(' '));

  try {
    require.cache[checkerResolved] = {
      id: checkerResolved,
      filename: checkerResolved,
      loaded: true,
      exports: {}
    };
    process.exitCode = 0;
    const invalidRes = buildRendererMod.runNonBlockingUiThemeAdvisory({ strict: true });
    assert.equal(invalidRes.ok, false);
    assert.equal(invalidRes.error, 'INVALID_CHECKER_MODULE');
    assert.equal(process.exitCode, 1);

    process.exitCode = 0;
    const nonStrictInvalid = buildRendererMod.runNonBlockingUiThemeAdvisory({ strict: false });
    assert.equal(nonStrictInvalid.ok, true);
    assert.equal(nonStrictInvalid.skipped, true);
    assert.equal(process.exitCode, 0);

    require.cache[checkerResolved] = {
      id: checkerResolved,
      filename: checkerResolved,
      loaded: true,
      exports: {
        auditUiThemeTokens() {
          throw new Error('simulated checker crash');
        }
      }
    };
    process.exitCode = 0;
    const throwRes = buildRendererMod.runNonBlockingUiThemeAdvisory({ strict: true });
    assert.equal(throwRes.ok, false);
    assert.match(throwRes.error, /simulated checker crash/);
    assert.equal(process.exitCode, 1);
    assert.ok(capturedErrors.some((msg) => msg.includes('simulated checker crash')));

    process.exitCode = 0;
    const nonStrictThrow = buildRendererMod.runNonBlockingUiThemeAdvisory({ strict: false });
    assert.equal(nonStrictThrow.ok, true);
    assert.equal(nonStrictThrow.skipped, true);
    assert.equal(process.exitCode, 0);
  } finally {
    console.error = origConsoleError;
    process.exitCode = origExitCode;
    if (origCacheEntry) require.cache[checkerResolved] = origCacheEntry;
    else delete require.cache[checkerResolved];
  }
});

test('F-04: solidifySampledCssBg premultiplies translucent surfaces across CSS color formats and rejects low-alpha values', () => {
  const solidDarkComma = AGSidebarRecent.solidifySampledCssBg('rgba(30, 31, 34, 0.78)', false);
  assert.match(solidDarkComma, /^rgb\(\d+,\s*\d+,\s*\d+\)$/);
  assert.equal(AGSidebarRecent.parseCssColorAlpha(solidDarkComma), 1);

  const solidLightComma = AGSidebarRecent.solidifySampledCssBg('rgba(240, 242, 245, 0.8)', true);
  assert.equal(solidLightComma, 'rgb(243, 245, 247)');
  assert.equal(AGSidebarRecent.parseCssColorAlpha(solidLightComma), 1);

  const solidModernSpace = AGSidebarRecent.solidifySampledCssBg('rgb(30 31 34 / 0.78)', false);
  assert.equal(solidModernSpace, solidDarkComma);

  const solidModernPct = AGSidebarRecent.solidifySampledCssBg('rgb(30 31 34 / 80%)', false);
  assert.match(solidModernPct, /^rgb\(\d+,\s*\d+,\s*\d+\)$/);
  assert.equal(AGSidebarRecent.parseCssColorAlpha(solidModernPct), 1);

  const solidSrgb = AGSidebarRecent.solidifySampledCssBg('color(srgb 0.2 0.2 0.2 / 0.8)', false);
  assert.match(solidSrgb, /^rgb\(\d+,\s*\d+,\s*\d+\)$/);
  assert.equal(AGSidebarRecent.parseCssColorAlpha(solidSrgb), 1);

  const solidHex8 = AGSidebarRecent.solidifySampledCssBg('#1e1f22cc', false);
  assert.match(solidHex8, /^rgb\(\d+,\s*\d+,\s*\d+\)$/);
  assert.equal(AGSidebarRecent.parseCssColorAlpha(solidHex8), 1);

  const solidHex4 = AGSidebarRecent.solidifySampledCssBg('#222c', true);
  assert.match(solidHex4, /^rgb\(\d+,\s*\d+,\s*\d+\)$/);
  assert.equal(AGSidebarRecent.parseCssColorAlpha(solidHex4), 1);

  assert.equal(AGSidebarRecent.solidifySampledCssBg('rgb(49, 55, 66)', false), 'rgb(49, 55, 66)');
  assert.equal(AGSidebarRecent.solidifySampledCssBg('rgba(30, 31, 34, 0.5)', false), '');
  assert.equal(AGSidebarRecent.solidifySampledCssBg('transparent', false), '');
});

test('F-03 / F-04 / F-05: Real Headless Chromium E2E verifies cross-polarity contrast >= 4.5:1, lite-mode blur removal, and opaque sampled submenu bg', async () => {
  const browserInfo = findBrowserExecutable();
  const browserPath = typeof browserInfo === 'string' ? browserInfo : browserInfo?.path;
  assert.ok(browserPath, 'Expected local Chrome/Edge executable for real Chromium E2E');

  const tflCss = extractTokenFiveLineCssFromMain();
  const sidebarRecentSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'sidebar-recent.js'), 'utf8');

  const pageHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  :root {
    --foreground: #ececef;
    --muted-foreground: #a1a1aa;
    --border: rgba(255, 255, 255, 0.14);
    --popover: #1e1e1e;
    --popover-foreground: #eeeeee;
  }
  body {
    margin: 0;
    padding: 40px;
    background: #141518;
    font-family: system-ui, sans-serif;
  }
  #composer-status-bar {
    position: relative;
    margin-top: 260px;
    width: 320px;
    height: 28px;
  }
  ${tflCss}
  .native-translucent-menu {
    position: fixed;
    left: 24px;
    top: 24px;
    width: 220px;
    padding: 6px;
    background: rgba(30, 31, 34, 0.78);
    color: rgb(236, 236, 239);
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 10px;
  }
  .external-blur-override .ag-sbr-submenu {
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    transition: opacity 0.2s ease;
  }
  .external-blur-override .ag-sbr-step-btn,
  .external-blur-override .ag-sbr-menu-entry {
    transition: background-color 0.12s ease;
  }
</style>
</head>
<body class="external-blur-override">
  <div id="native-menu" class="native-translucent-menu" role="menu" data-radix-popover-content="true">
    <button role="menuitem">Group by Project</button>
    <button role="menuitem">Sort by Last activity</button>
    <button role="menuitem">Filter</button>
    <button role="menuitemcheckbox" aria-checked="true">Auto pin</button>
    <button role="menuitem">Advanced</button>
  </div>
  <div id="composer-status-bar">
    <div id="tfl-card" class="token-five-line-card">
      <div id="tfl-hdr" class="tfl-hdr">Session Tokens</div>
      <div id="tfl-sep" class="tfl-sep"></div>
      <div class="tfl-row tfl-bold" id="tfl-bold-row">
        <span id="tfl-label" class="tfl-label">Input</span>
        <span id="tfl-val" class="tfl-val">12,345</span>
      </div>
    </div>
  </div>
  <script src="/sidebar-recent.js"></script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    if (req.url === '/sidebar-recent.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(sidebarRecentSrc);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-w53-cdp-'));
  let proc = null;
  let cdp = null;

  try {
    proc = spawn(browserPath, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `http://127.0.0.1:${port}/`
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('CDP startup timeout')), 15000);
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      proc.stderr.on('data', onData);
      proc.stdout.on('data', onData);
      proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Browser exited early (${code})`)); });
    });

    const targets = await new Promise((resolve, reject) => {
      const listUrl = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '/json/list');
      http.get(listUrl, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      }).on('error', reject);
    });
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    assert.ok(pageTarget, 'Expected page target');
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await waitForPageReady(cdp, 'document.readyState === "complete" && Boolean(window.AGSidebarRecent)');

    const metrics = await cdp.evaluate(`(() => {
      const root = document.documentElement;
      const setVars = (obj) => {
        for (const [k, v] of Object.entries(obj)) {
          if (v === null) root.style.removeProperty(k);
          else root.style.setProperty(k, v);
        }
      };

      const ctrl = window.AGSidebarRecent.createSidebarRecentController({
        document,
        window,
        theme: 'dark',
        lang: 'en',
        enabled: true,
        limit: 10
      });
      ctrl.start();
      ctrl.scanNativeCustomizerMenus();
      const entry = document.querySelector('[data-ag-recent-menu-entry="true"]');
      entry.click();

      const snapshot = () => {
        const tflCard = document.getElementById('tfl-card');
        const tflHdr = document.getElementById('tfl-hdr');
        const tflBold = document.getElementById('tfl-bold-row');
        const tflLabel = document.getElementById('tfl-label');
        const tflVal = document.getElementById('tfl-val');
        const submenu = ctrl.getSubmenuEl();
        const hintBox = submenu.querySelector('.ag-sbr-hint-box');
        const stepBtn = submenu.querySelector('.ag-sbr-step-btn');
        const csCard = getComputedStyle(tflCard);
        const csSub = getComputedStyle(submenu);
        const csHint = getComputedStyle(hintBox);
        const csStep = getComputedStyle(stepBtn);
        const csEntry = getComputedStyle(entry);
        return {
          tflBg: csCard.backgroundColor,
          tflBackdrop: csCard.backdropFilter,
          tflTransition: csCard.transitionDuration,
          tflHdrFg: getComputedStyle(tflHdr).color,
          tflBoldFg: getComputedStyle(tflBold).color,
          tflLabelFg: getComputedStyle(tflLabel).color,
          tflValFg: getComputedStyle(tflVal).color,
          subTheme: submenu.getAttribute('data-theme'),
          subSource: submenu.getAttribute('data-surface-source'),
          subBg: csSub.backgroundColor,
          subBackdrop: csSub.backdropFilter,
          subTransition: csSub.transitionDuration,
          stepTransition: csStep.transitionDuration,
          entryTransition: csEntry.transitionDuration,
          hintBg: csHint.backgroundColor,
          hintFg: csHint.color
        };
      };

      setVars({
        '--foreground': '#ececef',
        '--muted-foreground': '#a1a1aa',
        '--border': 'rgba(255, 255, 255, 0.14)',
        '--ag-custom-panel-bg': '#ffffff',
        '--ag-panel-popover-bg': '#ffffff',
        '--ag-panel-popover-fg': '#18181b',
        '--ag-panel-popover-fg-secondary': '#27272a',
        '--ag-panel-popover-fg-muted': '#52525b',
        '--ag-host-border': '#d4d4d8',
        '--ag-host-control-border': '#d4d4d8'
      });
      root.setAttribute('data-ag-popover-tone', 'light');
      window.dispatchEvent(new Event('ag-host-theme-palette-change'));
      const darkHostLightCustom = snapshot();

      ctrl.setTheme('light');
      setVars({
        '--foreground': '#18181b',
        '--muted-foreground': '#52525b',
        '--border': 'rgba(15, 23, 42, 0.14)',
        '--ag-custom-panel-bg': '#18181b',
        '--ag-panel-popover-bg': '#18181b',
        '--ag-panel-popover-fg': '#f4f4f5',
        '--ag-panel-popover-fg-secondary': '#e4e4e7',
        '--ag-panel-popover-fg-muted': '#a1a1aa',
        '--ag-host-border': '#3f3f46',
        '--ag-host-control-border': '#3f3f46'
      });
      root.setAttribute('data-ag-popover-tone', 'dark');
      window.dispatchEvent(new Event('ag-host-theme-palette-change'));
      const lightHostDarkCustom = snapshot();

      root.setAttribute('data-ag-lite-mode', 'true');
      window.dispatchEvent(new Event('ag-lite-mode-change'));
      const liteModeCustom = snapshot();

      ctrl.setTheme('dark');
      setVars({
        '--ag-custom-panel-bg': null
      });
      root.removeAttribute('data-ag-popover-tone');
      window.dispatchEvent(new Event('ag-lite-mode-change'));
      const nativeTranslucentLite = snapshot();

      ctrl.dispose();
      return { darkHostLightCustom, lightHostDarkCustom, liteModeCustom, nativeTranslucentLite };
    })()`);

    const assertCrossPolarityContrast = (snap, expectedTone, label) => {
      assert.equal(snap.subTheme, expectedTone, `${label}: submenu data-theme must match data-ag-popover-tone`);
      assert.equal(snap.subSource, 'theme-engine', `${label}: custom panel bg must use theme-engine source`);
      const cardBg = parseRgbCss(snap.tflBg);
      assert.ok(cardBg && cardBg.a === 1, `${label}: tfl card bg must be opaque`);
      for (const [k, rawFg] of [
        ['tflHdrFg', snap.tflHdrFg],
        ['tflBoldFg', snap.tflBoldFg],
        ['tflLabelFg', snap.tflLabelFg],
        ['tflValFg', snap.tflValFg]
      ]) {
        const fg = parseRgbCss(rawFg);
        assert.ok(fg, `${label}: parse ${k}`);
        const ratio = contrastRatio(compositeOver(fg, cardBg), cardBg);
        assert.ok(ratio >= 4.5, `${label}: ${k} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1`);
      }

      const subBg = parseRgbCss(snap.subBg);
      const hintBgRaw = parseRgbCss(snap.hintBg);
      const hintFgRaw = parseRgbCss(snap.hintFg);
      assert.ok(subBg && hintBgRaw && hintFgRaw);
      const hintEffectiveBg = compositeOver(hintBgRaw, subBg);
      const hintRatio = contrastRatio(compositeOver(hintFgRaw, hintEffectiveBg), hintEffectiveBg);
      assert.ok(hintRatio >= 4.5, `${label}: .ag-sbr-hint-box contrast ${hintRatio.toFixed(2)}:1 must be >= 4.5:1`);
    };

    assertCrossPolarityContrast(metrics.darkHostLightCustom, 'light', 'darkHost+lightCustom');
    assertCrossPolarityContrast(metrics.lightHostDarkCustom, 'dark', 'lightHost+darkCustom');

    assert.equal(metrics.liteModeCustom.tflBackdrop, 'none', 'Lite mode must disable backdrop-filter on .token-five-line-card');
    assert.equal(metrics.liteModeCustom.tflTransition, '0s', 'Lite mode must disable transition on .token-five-line-card');
    assert.equal(metrics.liteModeCustom.subBackdrop, 'none', 'Lite mode must disable backdrop-filter on .ag-sbr-submenu');
    assert.equal(metrics.liteModeCustom.subTransition, '0s', 'Lite mode must disable transition on .ag-sbr-submenu');
    assert.equal(metrics.liteModeCustom.stepTransition, '0s', 'Lite mode must disable transition on .ag-sbr-step-btn');
    assert.equal(metrics.liteModeCustom.entryTransition, '0s', 'Lite mode must disable transition on .ag-sbr-menu-entry');

    assert.equal(metrics.nativeTranslucentLite.subSource, 'native-menu');
    assert.equal(metrics.nativeTranslucentLite.subTheme, 'dark');
    assert.equal(metrics.nativeTranslucentLite.subBackdrop, 'none');
    const sampledBg = parseRgbCss(metrics.nativeTranslucentLite.subBg);
    assert.ok(sampledBg, `Expected parseable rgb bg, got ${metrics.nativeTranslucentLite.subBg}`);
    assert.equal(sampledBg.a, 1, `Sampled translucent native menu bg must solidify to alpha === 1, got ${metrics.nativeTranslucentLite.subBg}`);
  } finally {
    try { await cdp?.close?.(); } catch { }
    try { if (proc && proc.pid) process.kill(proc.pid); } catch { }
    try { server.close(); } catch { }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { }
  }
});

test('F-06: check-ui-theme-tokens catches multiline comma overlay selectors and template.html incremental diff regressions with zero false positives', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acv-w53-f06-'));
  try {
    const rendererDir = path.join(tmpDir, 'src', 'renderer');
    fs.mkdirSync(rendererDir, { recursive: true });
    fs.writeFileSync(path.join(rendererDir, 'multiline-bad.js'), `
      const css = \`
        .my-custom-popover,
        .my-card-inner {
          position: fixed;
          background: #1c1d20;
        }
      \`;
    `, 'utf8');
    fs.writeFileSync(path.join(rendererDir, 'multiline-good.js'), `
      const css = \`
        @media (max-width: 600px) {
          .safe-popover,
          .safe-card-inner {
            position: fixed;
            background: var(--ag-panel-popover-bg, #1c1d20);
          }
        }
        @keyframes modalFade {
          from { opacity: 0; }
          to { opacity: 1; }
        }
      \`;
    `, 'utf8');

    const scanRes = uiThemeGate.auditUiThemeTokens({ rootDir: tmpDir, rendererDir, checkDocs: false });
    assert.equal(scanRes.ok, false);
    assert.equal(scanRes.violations.length, 1, `Expected exactly 1 multiline overlay violation, got ${JSON.stringify(scanRes.violations)}`);
    assert.equal(scanRes.violations[0].rule, 'UNTHEMED_FIXED_OVERLAY_SURFACE');
    assert.equal(scanRes.violations[0].file, 'src/renderer/multiline-bad.js');

    const htmlDiff = [
      'diff --git a/src/renderer/template.html b/src/renderer/template.html',
      '+++ b/src/renderer/template.html',
      '@@ -100,0 +101,6 @@',
      '+  <select id="raw-picker"><option>1</option></select>',
      '+  background: var(--popover, #1e1e1e);',
      '+  <div style="background: var(--popover, #1e1e1e)">bad</div>',
      '+  <select data-ag-themed-select="true"><option>ok</option></select>',
      '+  <div style="background: var(--ag-panel-popover-bg, #1e1e1e)">ok</div>'
    ].join('\n');

    const diffRes = uiThemeGate.auditUiThemeDiff({ diffText: htmlDiff });
    assert.equal(diffRes.ok, false);
    assert.equal(diffRes.addedLinesChecked, 5);
    assert.equal(diffRes.violations.length, 3, `Expected 3 template.html diff violations, got ${JSON.stringify(diffRes.violations)}`);
    const rules = diffRes.violations.map((v) => v.rule).sort();
    assert.deepEqual(rules, [
      'DIFF_BARE_HOST_POPOVER_VAR',
      'DIFF_BARE_HOST_POPOVER_VAR',
      'DIFF_RAW_SELECT_ELEMENT'
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Lexical 0-ordinary-comment gate across all touched JS files in PR #588 and W53-4 audit fixes', () => {
  const touchedJsFiles = [
    'scripts/check-ui-theme-tokens.js',
    'scripts/build-renderer.js',
    'src/renderer/main.js',
    'src/renderer/sidebar-recent.js',
    'tests/meter-sidebar-recent-submenu-theme-and-ui-gate.test.js',
    'tests/meter-w53-pr588-audit-fixes.test.js'
  ];
  for (const rel of touchedJsFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const hits = scanOrdinaryCommentsLexical(src);
    assert.equal(
      hits.length,
      0,
      `${rel} must contain 0 ordinary comments, found ${hits.length}: ${JSON.stringify(hits.slice(0, 5))}`
    );
  }
});
