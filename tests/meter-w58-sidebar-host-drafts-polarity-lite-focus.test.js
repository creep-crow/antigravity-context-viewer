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
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { CdpClient, findBrowserExecutable } = require(path.join(ROOT, 'tests', 'host-settings-browser-fixture.js'));

const W58_WHITELIST_FILES = [
  'src/renderer/sidebar-recent.js',
  'src/renderer/sidebar-account.js',
  'src/renderer/host-settings.js',
  'src/renderer/composer-drafts.js',
  'tests/meter-w58-sidebar-host-drafts-polarity-lite-focus.test.js'
];

function scanJsOrdinaryComments(src) {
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

  const isAllowedDirective = (txt) => (
    /@(?:ag-ide-exclude-(?:start|end)|INSERT_[A-Z0-9_]+)|(?:BEGIN|END)\s+FSP_PROTO|MIT License|Copyright\s*\(c\)/i.test(txt)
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
      if (!isAllowedDirective(raw)) {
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
      if (!isAllowedDirective(raw)) {
        const nlCount = (chunk.slice(0, cIdx).match(/\n/g) || []).length;
        hits.push({ line: startLine + nlCount, kind: 'template_css', text: raw.slice(0, 80) });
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
        if (!isAllowedDirective(raw)) hits.push({ line, kind: 'line', text: raw.slice(0, 80) });
        i = nl >= 0 ? nl : len;
        continue;
      }
      if (next === STAR) {
        const startLine = line;
        const end = src.indexOf(blockClose, i + 2);
        const raw = end >= 0 ? src.slice(i, end + 2) : src.slice(i);
        if (!isAllowedDirective(raw)) hits.push({ line: startLine, kind: 'block', text: raw.slice(0, 80) });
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

function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Expected valid PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idatParts = [];
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  assert.equal(bitDepth, 8, 'Expected 8-bit PNG');
  const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : 0);
  assert.ok(bpp === 3 || bpp === 4, `Unsupported PNG colorType=${colorType}`);
  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * 4);
  const prevRow = Buffer.alloc(stride);
  const curRow = Buffer.alloc(stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = inflated[rowStart];
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[rowStart + 1 + x];
      const a = x >= bpp ? curRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 255;
      else if (filter === 2) val = (raw + b) & 255;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 255;
      else if (filter === 4) val = (raw + paeth(a, b, c)) & 255;
      curRow[x] = val;
    }
    for (let px = 0; px < width; px += 1) {
      const srcIdx = px * bpp;
      const dstIdx = (y * width + px) * 4;
      out[dstIdx] = curRow[srcIdx];
      out[dstIdx + 1] = curRow[srcIdx + 1];
      out[dstIdx + 2] = curRow[srcIdx + 2];
      out[dstIdx + 3] = bpp === 4 ? curRow[srcIdx + 3] : 255;
    }
    curRow.copy(prevRow);
  }
  return { width, height, data: out };
}

function srgbRelLum(r, g, b) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function wcagRatioRgb(r1, g1, b1, r2, g2, b2) {
  const l1 = srgbRelLum(r1, g1, b1);
  const l2 = srgbRelLum(r2, g2, b2);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

async function measureDualFrameContrast(cdp, key, selectorFnJs) {
  const rect = await cdp.evaluate(`(() => {
    const el = (${selectorFnJs})();
    if (!el) return null;
    if (typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {}
    }
    const r = el.getBoundingClientRect();
    if (!r || r.width < 1 || r.height < 1) return null;
    return {
      x: Math.max(0, Math.floor(r.left) - 1),
      y: Math.max(0, Math.floor(r.top) - 1),
      width: Math.max(2, Math.ceil(r.width) + 2),
      height: Math.max(2, Math.ceil(r.height) + 2)
    };
  })()`);
  assert.ok(rect, `Target element not found or invisible for ${key}`);

  await cdp.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const shot1 = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 }
  });

  await cdp.evaluate(`(() => {
    const el = (${selectorFnJs})();
    if (!el) return;
    el.__w58PrevColor = el.style.color;
    el.__w58PrevFill = el.style.fill;
    el.__w58PrevVis = el.style.visibility;
    const tag = String(el.tagName || '').toUpperCase();
    const isIcon = tag === 'SVG' || el.classList?.contains?.('sa-chevron') || el.classList?.contains?.('sa-opt-check');
    if (isIcon) {
      el.style.setProperty('visibility', 'hidden', 'important');
    } else {
      el.style.setProperty('color', 'transparent', 'important');
      for (const s of Array.from(el.querySelectorAll?.('svg') || [])) {
        s.__w58PrevVis = s.style.visibility;
        s.style.setProperty('visibility', 'hidden', 'important');
      }
    }
  })()`);
  await cdp.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  const shot2 = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 }
  });

  await cdp.evaluate(`(() => {
    const el = (${selectorFnJs})();
    if (!el) return;
    el.style.removeProperty('color');
    el.style.removeProperty('visibility');
    if (el.__w58PrevColor) el.style.color = el.__w58PrevColor;
    if (el.__w58PrevVis) el.style.visibility = el.__w58PrevVis;
    for (const s of Array.from(el.querySelectorAll?.('svg') || [])) {
      s.style.removeProperty('visibility');
      if (s.__w58PrevVis) s.style.visibility = s.__w58PrevVis;
    }
  })()`);

  const png1 = decodePng(Buffer.from(shot1.data, 'base64'));
  const png2 = decodePng(Buffer.from(shot2.data, 'base64'));
  assert.equal(png1.width, png2.width, `Frame width mismatch for ${key}`);
  assert.equal(png1.height, png2.height, `Frame height mismatch for ${key}`);

  const ratios = [];
  let maxRatio = 1;
  let bestFg = null;
  let bestBg = null;
  const totalPx = png1.width * png1.height;
  for (let p = 0; p < totalPx; p += 1) {
    const idx = p * 4;
    const r1 = png1.data[idx];
    const g1 = png1.data[idx + 1];
    const b1 = png1.data[idx + 2];
    const r2 = png2.data[idx];
    const g2 = png2.data[idx + 1];
    const b2 = png2.data[idx + 2];
    const diff = Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2);
    if (diff < 8) continue;
    const ratio = wcagRatioRgb(r1, g1, b1, r2, g2, b2);
    ratios.push(ratio);
    if (ratio > maxRatio) {
      maxRatio = ratio;
      bestFg = [r1, g1, b1];
      bestBg = [r2, g2, b2];
    }
  }
  ratios.sort((a, b) => a - b);
  const p90Ratio = ratios.length > 0 ? ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * 0.9))] : 1;
  return {
    key,
    diffPixels: ratios.length,
    maxRatio: Number(maxRatio.toFixed(3)),
    p90Ratio: Number(p90Ratio.toFixed(3)),
    fg: bestFg,
    bg: bestBg
  };
}

async function withHeadlessChromium(html, routes, fn) {
  const { path: browserPath } = findBrowserExecutable();
  if (!browserPath) return { skipped: true };

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    if (reqPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(routes, reqPath)) {
      const entry = routes[reqPath];
      res.writeHead(200, { 'Content-Type': entry.contentType || 'application/javascript; charset=utf-8' });
      res.end(entry.body);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-w58-chrome-'));
  let proc = null;
  let cdp = null;
  try {
    const args = [
      '--headless=new',
      '--force-color-profile=srgb',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1440,960',
      '--remote-debugging-port=0',
      `http://127.0.0.1:${port}/`
    ];
    proc = spawn(browserPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let wsUrl = '';
    const deadline = Date.now() + 20000;
    await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const onData = (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          wsUrl = m[1];
          cleanup();
          resolve();
        }
      };
      const onExit = (code) => {
        cleanup();
        reject(new Error(`Browser exited early (${code}): ${stderrBuf.slice(0, 400)}`));
      };
      const timer = setInterval(() => {
        if (Date.now() > deadline) {
          cleanup();
          reject(new Error(`Timed out waiting for DevTools URL: ${stderrBuf.slice(0, 400)}`));
        }
      }, 100);
      const cleanup = () => {
        clearInterval(timer);
        proc.stderr?.off('data', onData);
        proc.off('exit', onExit);
      };
      proc.stderr?.on('data', onData);
      proc.on('exit', onExit);
    });

    const dbgPort = new URL(wsUrl).port;
    let pageTarget = null;
    for (let i = 0; i < 60; i += 1) {
      const list = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${dbgPort}/json`, (r) => {
          let buf = '';
          r.on('data', (d) => { buf += d.toString('utf8'); });
          r.on('end', () => {
            try { resolve(JSON.parse(buf)); } catch (e) { reject(e); }
          });
        }).on('error', reject);
      });
      pageTarget = (Array.isArray(list) ? list : []).find((x) => x.type === 'page' && String(x.url || '').includes(`127.0.0.1:${port}`));
      if (pageTarget?.webSocketDebuggerUrl) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected headless Chromium page target');

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    const exceptions = [];
    const layerTreeSnapshots = [];
    cdp.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (msg.method === 'Runtime.exceptionThrown') {
          exceptions.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'exception');
        } else if (msg.method === 'LayerTree.layerTreeDidChange' && Array.isArray(msg.params?.layers)) {
          layerTreeSnapshots.push(msg.params.layers);
        }
      } catch { }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 960,
      deviceScaleFactor: 2,
      mobile: false
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
    });

    let ready = false;
    for (let i = 0; i < 160; i += 1) {
      ready = await cdp.evaluate('document.readyState === "complete" && Boolean(window.__W58_READY__)');
      if (ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const bootErr = await cdp.evaluate('window.__W58_BOOT_ERR__ || null');
    assert.equal(bootErr, null, `Boot error: ${bootErr}`);
    assert.equal(ready, true, `Page did not reach ready state; exceptions=${JSON.stringify(exceptions)}`);

    const result = await fn(cdp, { layerTreeSnapshots, exceptions });
    return { skipped: false, result };
  } finally {
    if (cdp) {
      try { cdp.close(); } catch { }
    }
    if (proc) {
      try { proc.kill('SIGKILL'); } catch { }
    }
    await new Promise((resolve) => server.close(resolve));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { }
  }
}

async function dispatchKey(cdp, key, code, vkCode, modifiers = 0) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    modifiers,
    key,
    code,
    windowsVirtualKeyCode: vkCode,
    nativeVirtualKeyCode: vkCode
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    modifiers,
    key,
    code,
    windowsVirtualKeyCode: vkCode,
    nativeVirtualKeyCode: vkCode
  });
}

function buildModuleRoutes() {
  return {
    '/context-settings-ui.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/context-settings-ui.js'), 'utf8') },
    '/host-settings-nav-align.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/host-settings-nav-align.js'), 'utf8') },
    '/host-settings.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/host-settings.js'), 'utf8') },
    '/plan-page-redesign.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/plan-page-redesign.js'), 'utf8') },
    '/sidebar-account.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/sidebar-account.js'), 'utf8') },
    '/sidebar-recent.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/sidebar-recent.js'), 'utf8') },
    '/composer-drafts.js': { body: fs.readFileSync(path.join(ROOT, 'src/renderer/composer-drafts.js'), 'utf8') }
  };
}

function buildHarnessHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <title>W58-1 Sidebar Host Settings Drafts Audit</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 1440px;
      height: 960px;
      overflow: hidden;
      font-family: "Segoe UI", system-ui, sans-serif;
      background: var(--background, #18181c);
      color: var(--foreground, #f4f4f5);
    }
    #shell {
      display: grid;
      grid-template-columns: 280px 1fr;
      width: 1440px;
      height: 960px;
    }
    [data-testid="left-sidebar"] {
      display: flex;
      flex-direction: column;
      width: 280px;
      height: 960px;
      background: var(--sidebar, #18181c);
      border-right: 1px solid rgba(128, 128, 128, 0.18);
      padding: 8px;
      gap: 8px;
      overflow: hidden;
    }
    #sidebar-outer-scroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    #sidebar-scroll {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    #sidebar-footer {
      flex: 0 0 auto;
      padding-top: 6px;
      border-top: 1px solid rgba(128, 128, 128, 0.16);
    }
    #main-stage {
      display: flex;
      flex-direction: column;
      padding: 12px 16px;
      gap: 10px;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
    }
    #host-settings-modal {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      border-radius: 12px;
      border: 1px solid rgba(128, 128, 128, 0.22);
      background: var(--background, #18181c);
      overflow: hidden;
    }
    #hs-split-row {
      display: grid;
      grid-template-columns: 200px 1fr;
      flex: 1 1 auto;
      min-height: 0;
      overflow: hidden;
    }
    [data-testid="settings-sidebar"] {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 10px;
      border-right: 1px solid rgba(128, 128, 128, 0.16);
      overflow-y: auto;
    }
    #hs-content-pane {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      overflow: auto;
      padding: 0;
    }
    #agent-permissions {
      padding: 12px 16px;
    }
    .surface-composer {
      flex: 0 0 auto;
      border: 1px solid rgba(128, 128, 128, 0.24);
      border-radius: 10px;
      padding: 10px 12px;
      min-height: 54px;
      background: var(--background, #18181c);
    }
    [data-lexical-editor="true"] {
      min-height: 28px;
      outline: none;
    }
  </style>
</head>
<body>
  <div id="shell">
    <aside data-testid="left-sidebar">
      <div id="sidebar-outer-scroll">
        <div id="sidebar-scroll" data-testid="conversation-list-sidebar">
          <div data-index="0" data-testid="spacer-section-pinned" style="height:12px;"></div>
          <div id="native-conv-list" data-testid="conversation-list">
            <div data-testid="conversation-item" data-cascade-id="sess-alpha">
              <span data-testid="conversation-title">Alpha Session</span>
            </div>
            <div data-testid="conversation-item" data-cascade-id="sess-beta">
              <span data-testid="conversation-title">Beta Session</span>
            </div>
          </div>
        </div>
      </div>
      <div id="sidebar-footer">
        <button id="native-settings-btn" type="button" data-testid="settings-button">Settings</button>
      </div>
    </aside>

    <main id="main-stage">
      <div id="host-settings-modal" role="dialog" aria-label="Settings">
        <div id="hs-split-row">
          <nav data-testid="settings-sidebar">
            <button id="settings-nav-item-agent" data-testid="settings-nav-item-agent" type="button" role="tab" aria-selected="true">Agent</button>
            <button id="settings-nav-item-editor" data-testid="settings-nav-item-editor" type="button" role="tab" aria-selected="false">Editor</button>
          </nav>
          <div id="hs-content-pane">
            <div id="agent-permissions">
              <div class="agy-card">
                <p>Native Agent Permissions</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div id="models-source-home" hidden>
        <div id="pane-ctx-models">
          <div class="ctx-status-bar">
            <span class="key-pill pill-ok">Connected</span>
            <span class="key-pill pill-warn">Rate Warning</span>
            <span class="key-pill pill-danger">Auth Expired</span>
            <span class="key-pill pill-info">Proxy Active</span>
          </div>
          <div class="ctx-model-list">
            <div class="ctx-model-row">
              <span class="ctx-product-row-name">Gemini 4 Pro</span>
              <span class="ctx-model-quota-chip" data-quota-state="available">5h 82%</span>
              <span class="ctx-model-quota-chip" data-quota-state="low">5h 18%</span>
              <span class="ctx-model-quota-chip" data-quota-state="exhausted">5h 0%</span>
              <span class="ctx-model-quota-chip" data-quota-state="unknown">--</span>
            </div>
          </div>
          <div class="unlock-actions-row">
            <button id="w58-unlock-primary" class="unlock-btn unlock-btn-primary" type="button">Unlock Models</button>
          </div>
        </div>
      </div>

      <div class="surface-composer" data-testid="agent-input-box">
        <div id="main-editor" data-lexical-editor="true" contenteditable="true" role="textbox"></div>
      </div>
    </main>
  </div>

  <script>window.module = undefined; window.exports = undefined;</script>
  <script src="/context-settings-ui.js"></script>
  <script src="/host-settings-nav-align.js"></script>
  <script src="/host-settings.js"></script>
  <script src="/plan-page-redesign.js"></script>
  <script src="/sidebar-account.js"></script>
  <script src="/sidebar-recent.js"></script>
  <script src="/composer-drafts.js"></script>
  <script>
    (function () {
      try {
        const PRESET_VARS = {
          A: {
            hostTheme: 'dark',
            panelTone: 'light',
            hostBg: '#18181c',
            sidebarBg: '#18181c',
            hostFg: '#f4f4f5',
            mutedFg: '#9ca3af',
            vars: {
              '--ag-custom-panel-bg': '#ffffff',
              '--ag-panel-card': '#f7f7f9',
              '--ag-panel-surface': '#f2f3f6',
              '--ag-panel-elevated': '#ffffff',
              '--ag-panel-inset': '#f3f4f7',
              '--ag-panel-popover-bg': '#ffffff',
              '--ag-panel-popover-fg': '#18181b',
              '--ag-panel-popover-fg-secondary': '#3f3f46',
              '--ag-panel-popover-fg-muted': '#52525b',
              '--ag-panel-row-bg': '#f4f5f8',
              '--ag-host-bg': '#ffffff',
              '--ag-host-theme-bg': '#ffffff',
              '--ag-host-card': '#ffffff',
              '--ag-host-fg': '#18181b',
              '--ag-host-fg-secondary': '#3f3f46',
              '--ag-host-fg-muted': '#52525b',
              '--ag-host-border': 'rgba(24, 24, 27, 0.14)',
              '--ag-host-control-border': 'rgba(24, 24, 27, 0.22)',
              '--ag-host-accent': '#3b82f6',
              '--ag-host-accent-fg': '#111114',
              '--ag-host-accent-border': '#2563eb',
              '--ag-host-accent-text': '#3570d2'
            }
          },
          B: {
            hostTheme: 'light',
            panelTone: 'dark',
            hostBg: '#ffffff',
            sidebarBg: '#f8f9fa',
            hostFg: '#18181b',
            mutedFg: '#71717a',
            vars: {
              '--ag-custom-panel-bg': '#18181c',
              '--ag-panel-card': '#222226',
              '--ag-panel-surface': '#26262b',
              '--ag-panel-elevated': '#2a2a2f',
              '--ag-panel-inset': '#141418',
              '--ag-panel-popover-bg': '#313134',
              '--ag-panel-popover-fg': '#ececef',
              '--ag-panel-popover-fg-secondary': '#c5c5c8',
              '--ag-panel-popover-fg-muted': '#a1a1aa',
              '--ag-panel-row-bg': '#242429',
              '--ag-host-bg': '#18181c',
              '--ag-host-theme-bg': '#18181c',
              '--ag-host-card': '#222226',
              '--ag-host-fg': '#ececef',
              '--ag-host-fg-secondary': '#c5c5c8',
              '--ag-host-fg-muted': '#a1a1aa',
              '--ag-host-border': 'rgba(255, 255, 255, 0.14)',
              '--ag-host-control-border': 'rgba(255, 255, 255, 0.22)',
              '--ag-host-accent': '#3b82f6',
              '--ag-host-accent-fg': '#111114',
              '--ag-host-accent-border': '#60a5fa',
              '--ag-host-accent-text': '#3f85f6'
            }
          },
          STOCK_DARK: {
            hostTheme: 'dark',
            panelTone: '',
            hostBg: '#18181c',
            sidebarBg: '#18181c',
            hostFg: '#f4f4f5',
            mutedFg: '#9ca3af',
            vars: {
              '--ag-custom-panel-bg': '',
              '--ag-panel-popover-bg': '#242429',
              '--ag-panel-popover-fg': '#ececef',
              '--ag-panel-popover-fg-secondary': '#c5c5c8',
              '--ag-panel-popover-fg-muted': '#a1a1aa',
              '--ag-panel-row-bg': '#242429',
              '--ag-host-bg': '#18181c',
              '--ag-host-card': '#1e1f24',
              '--ag-host-fg': '#ececef',
              '--ag-host-fg-secondary': '#c5c5c8',
              '--ag-host-fg-muted': '#a1a1aa',
              '--ag-host-border': 'rgba(255, 255, 255, 0.14)',
              '--ag-host-control-border': 'rgba(255, 255, 255, 0.22)',
              '--ag-host-accent': '#3b82f6',
              '--ag-host-accent-fg': '#111114',
              '--ag-host-accent-border': '#60a5fa',
              '--ag-host-accent-text': '#3b82f6'
            }
          },
          STOCK_LIGHT: {
            hostTheme: 'light',
            panelTone: '',
            hostBg: '#ffffff',
            sidebarBg: '#f8f9fa',
            hostFg: '#18181b',
            mutedFg: '#71717a',
            vars: {
              '--ag-custom-panel-bg': '',
              '--ag-panel-popover-bg': '#ffffff',
              '--ag-panel-popover-fg': '#18181b',
              '--ag-panel-popover-fg-secondary': '#3f3f46',
              '--ag-panel-popover-fg-muted': '#52525b',
              '--ag-panel-row-bg': '#f4f5f8',
              '--ag-host-bg': '#ffffff',
              '--ag-host-card': '#f4f4f6',
              '--ag-host-fg': '#18181b',
              '--ag-host-fg-secondary': '#3f3f46',
              '--ag-host-fg-muted': '#52525b',
              '--ag-host-border': 'rgba(24, 24, 27, 0.14)',
              '--ag-host-control-border': 'rgba(24, 24, 27, 0.22)',
              '--ag-host-accent': '#3b82f6',
              '--ag-host-accent-fg': '#111114',
              '--ag-host-accent-border': '#2563eb',
              '--ag-host-accent-text': '#3570d2'
            }
          }
        };

        let currentPresetKey = 'A';
        function syncThemeTargetMock(el) {
          if (!el) return;
          const p = PRESET_VARS[currentPresetKey];
          el.setAttribute('data-theme', p.hostTheme);
          if (p.panelTone) el.setAttribute('data-panel-tone', p.panelTone);
          else el.removeAttribute('data-panel-tone');
          for (const [k, v] of Object.entries(p.vars)) {
            if (v) el.style.setProperty(k, v);
            else el.style.removeProperty(k);
          }
        }

        function applyPreset(key) {
          currentPresetKey = key;
          const p = PRESET_VARS[key];
          const root = document.documentElement;
          root.setAttribute('data-theme', p.hostTheme);
          if (p.panelTone) root.setAttribute('data-ag-popover-tone', p.panelTone);
          else root.removeAttribute('data-ag-popover-tone');
          root.style.setProperty('--background', p.hostBg);
          root.style.setProperty('--sidebar', p.sidebarBg);
          root.style.setProperty('--foreground', p.hostFg);
          root.style.setProperty('--muted-foreground', p.mutedFg);
          for (const [k, v] of Object.entries(p.vars)) {
            if (v) root.style.setProperty(k, v);
            else root.style.removeProperty(k);
          }
          window.dispatchEvent(new CustomEvent('ag-host-theme-palette-change', { detail: { preset: key } }));
          if (window.__W58_RECENT__) window.__W58_RECENT__.setTheme(p.hostTheme);
          if (window.__W58_DRAFTS__) window.__W58_DRAFTS__.setTheme(p.hostTheme);
          if (window.__W58_HOST_SETTINGS__) window.__W58_HOST_SETTINGS__.syncThemeToPageHost();
        }

        const saState = {
          lang: 'zh-CN',
          accounts: [
            {
              accountId: 'acc-1',
              name: 'Primary User',
              email: 'primary.account@example.com',
              isActive: true,
              tierCode: 'PRO',
              planLabel: 'PRO',
              hasRefreshToken: true,
              quotaSnapshot: {
                pools: [{
                  poolKey: 'gemini_main',
                  title: 'Gemini Pro',
                  buckets: [
                    { windowKey: '5h', remainingFraction: 0.72, countdownText: '2h 15m' },
                    { windowKey: 'weekly', remainingFraction: 0.58, countdownText: '4d 6h' }
                  ]
                }]
              }
            },
            {
              accountId: 'acc-2',
              name: 'Expired Backup',
              email: 'expired.backup@example.com',
              isActive: false,
              authInvalid: true,
              hasRefreshToken: false,
              tierCode: 'FREE',
              planLabel: 'FREE'
            }
          ],
          quotaView: {
            currentModel: { productLabel: 'Gemini 4 Pro', poolKey: 'gemini_main' },
            pools: [{
              poolKey: 'gemini_main',
              title: 'Gemini Pro',
              buckets: [
                { windowKey: '5h', remainingFraction: 0.72, countdownText: '2h 15m' },
                { windowKey: 'weekly', remainingFraction: 0.58, countdownText: '4d 6h' }
              ]
            }]
          }
        };

        const saCtrl = window.createSidebarAccountController({
          t: (k) => {
            const map = {
              'sidebarAccount.title': 'Accounts',
              'sidebarAccount.authExpired': 'Expired',
              'sidebarAccount.reauthInline': 'Re-auth',
              'sidebarAccount.language': 'Language',
              'sidebarAccount.chooseLanguage': 'Choose Language',
              'sidebarAccount.searchLanguages': 'Search languages',
              'common.close': 'Close',
              'sidebarAccount.quota5h': '5h Quota',
              'sidebarAccount.quotaWeekly': 'Weekly Quota',
              'sidebarAccount.manageUsage': 'Manage Usage'
            };
            return map[k] || k;
          },
          getState: () => saState,
          syncThemeTarget: syncThemeTargetMock,
          onSelectLanguage: (code) => { saState.lang = code; },
          onAddAccount: async () => ({ ok: true }),
          onRefreshActive: async () => ({ ok: false, error: 'Token refresh failed: check network' })
        });
        saCtrl.start({ watchDom: false });

        const nativeSettingsSnapshot = {
          settings: {
            panelLanguage: 'zh-CN',
            proxyUrl: 'http://127.0.0.1:7890/very/long/proxy/endpoint/segment/alpha/beta/gamma',
            updateProxyMode: 'custom',
            updateProxyUrl: 'http://127.0.0.1:7891/custom/update/proxy/endpoint/segment/delta/epsilon',
            hostInstallPath: 'C:/Program Files/Antigravity/resources/app/long/install/directory/path/target'
          },
          status: {}
        };

        const hsCtrl = window.createHostSettingsController({
          t: (k) => k,
          syncThemeTarget: syncThemeTargetMock,
          buildNativeSettingsPageCss: window.AGContextSettingsUI.buildNativeSettingsPageCss,
          buildNativeSettingsPageHtml: window.AGContextSettingsUI.buildNativeSettingsPageHtml,
          initContextSettingsUI: window.AGContextSettingsUI.initContextSettingsUI,
          renderContextSettingsUI: window.AGContextSettingsUI.renderContextSettingsUI,
          setContextSettingsView: window.AGContextSettingsUI.setContextSettingsView,
          buildCompactionProgressPageHtml: window.AGContextSettingsUI.buildCompactionProgressPageHtml,
          renderCompactionProgressPage: window.AGContextSettingsUI.renderCompactionProgressPage,
          buildHostAccountsPageHtml: window.AGContextSettingsUI.buildHostAccountsPageHtml,
          initHostAccountsPage: window.AGContextSettingsUI.initHostAccountsPage,
          renderHostAccountsPage: window.AGContextSettingsUI.renderHostAccountsPage,
          buildComposerGlowPageHtml: window.AGContextSettingsUI.buildComposerGlowPageHtml,
          initComposerGlowPage: window.AGContextSettingsUI.initComposerGlowPage,
          renderComposerGlowPage: window.AGContextSettingsUI.renderComposerGlowPage,
          getSnapshot: () => ({ rendererVersion: '1.1.93', backendVersion: '1.1.93', strictUpdateState: { stage: 'idle' } }),
          getNativeSettingsSnapshot: () => nativeSettingsSnapshot,
          getCompactionProgressSnapshot: () => ({ phase: 'idle', pct: 45, events: [] }),
          getAccountsPageSnapshot: () => ({
            lang: 'zh-CN',
            activeAccountEmail: 'primary.account@example.com',
            accounts: saState.accounts
          }),
          getComposerGlowSnapshot: () => ({
            lang: 'zh-CN',
            config: { enabled: true, style: 'comet', trigger: 'always', colorPreset: 'video' }
          }),
          getModelsPaneElement: () => document.getElementById('pane-ctx-models'),
          personalInstructions: async (req) => (
            req && req.action === 'read'
              ? { ok: true, text: 'Always keep answers concise.' }
              : { ok: true }
          ),
          usageBillingCenter: {
            mount(el) {
              el.innerHTML = '<div id="ub-stub">Usage Billing</div>';
              return { render() {}, destroy() { el.innerHTML = ''; } };
            }
          }
        });
        hsCtrl.start({ watchDom: false });
        hsCtrl.syncModalMount();

        const recentSessions = [
          { id: 'sess-alpha', cascadeId: 'sess-alpha', title: 'Alpha Session', groupLabel: 'RepoA', lastActiveMs: Date.now() - 10000, lastUserPromptMs: Date.now() - 10000 },
          { id: 'sess-beta', cascadeId: 'sess-beta', title: 'Beta Session', groupLabel: 'RepoA', lastActiveMs: Date.now() - 20000, lastUserPromptMs: Date.now() - 20000 },
          { id: 'sess-gamma', cascadeId: 'sess-gamma', title: 'Gamma Session', groupLabel: 'RepoA', lastActiveMs: Date.now() - 30000, lastUserPromptMs: Date.now() - 30000 }
        ];
        const sbrCtrl = window.AGSidebarRecent.createSidebarRecentController({
          document,
          window,
          theme: 'dark',
          lang: 'zh-CN',
          enabled: true,
          limit: 5,
          getFallbackCandidates: () => recentSessions
        });
        sbrCtrl.start();
        sbrCtrl.syncAll();

        const draftMem = new Map();
        const draftStorage = {
          getItem: (k) => (draftMem.has(k) ? draftMem.get(k) : null),
          setItem: (k, v) => { draftMem.set(k, String(v)); },
          removeItem: (k) => { draftMem.delete(k); }
        };
        const longPreviewText = Array.from({ length: 18 }, (_, i) => 'Draft preview line ' + (i + 1) + ' with extra text for scroll check.').join('\\n');
        draftStorage.setItem('ag_composer_drafts_cache_v1', JSON.stringify({
          'draft:new:default': {
            text: longPreviewText,
            updatedAt: Date.now() - 30000,
            charCount: longPreviewText.length,
            files: [{ id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', name: 'spec-screenshot.png', size: 24576 }]
          }
        }));
        const draftsCtrl = window.AGComposerDrafts.createComposerDraftsController({
          document,
          window,
          storage: draftStorage,
          enabled: true,
          lang: 'zh-CN',
          theme: 'dark',
          enableScopePoll: false,
          policy: { includeAttachments: true, maxAgeDays: 7, maxMiB: 25, autoSaveSeconds: 5 },
          resolveScopeKey: () => 'draft:new:default',
          syncThemeTarget: syncThemeTargetMock
        });
        draftsCtrl.start();

        window.__W58_SA__ = saCtrl;
        window.__W58_HOST_SETTINGS__ = hsCtrl;
        window.__W58_RECENT__ = sbrCtrl;
        window.__W58_DRAFTS__ = draftsCtrl;
        window.__W58_APPLY_PRESET__ = applyPreset;
        window.__W58_DRAFT_STORAGE__ = draftStorage;
        window.__W58_LONG_PREVIEW__ = longPreviewText;
        applyPreset('A');
        window.__W58_READY__ = true;
      } catch (err) {
        window.__W58_BOOT_ERR__ = (err && err.stack) || String(err);
        window.__W58_READY__ = true;
      }
    })();
  </script>
</body>
</html>`;
}

test('W58-1 1/4: 5 个白名单文件词法级普通注释计数严格为 0', () => {
  for (const rel of W58_WHITELIST_FILES) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `Missing whitelisted file: ${rel}`);
    const src = fs.readFileSync(abs, 'utf8');
    const hits = scanJsOrdinaryComments(src);
    assert.deepEqual(hits, [], `${rel} must contain 0 ordinary comments, found: ${JSON.stringify(hits.slice(0, 5))}`);
  }
});

test('W58-1 2/4: 无头 Chromium (DPR=2) 双帧 PNG 差分验证 AC-1.1 ~ AC-1.3 跨极性对比度与焦点环', async (t) => {
  const routes = buildModuleRoutes();
  const res = await withHeadlessChromium(buildHarnessHtml(), routes, async (cdp) => {
    const report = { A: {}, B: {}, stockDark: {}, stockLight: {} };

    const checkPolaritySuite = async (presetKey) => {
      await cdp.evaluate(`(() => {
        window.__W58_APPLY_PRESET__('${presetKey}');
        const hs = window.__W58_HOST_SETTINGS__;
        const sa = window.__W58_SA__;
        const sbr = window.__W58_RECENT__;
        sa.closeQuotaCard(false, true);
        sa.closeMenu(false, true);
        const sticky = sbr.getStickyBarEl();
        if (sticky) {
          sticky.setAttribute('data-active', 'true');
          sticky.style.height = '32px';
          sticky.style.opacity = '1';
        }
        hs.activateHostPage({ page: 'models' });
        hs.syncThemeToPageHost();
      })()`);
      await new Promise((r) => setTimeout(r, 120));

      const out = {};
      out.saHostPanelTone = await cdp.evaluate('window.__W58_SA__.getHostElement().getAttribute("data-panel-tone")');
      out.saName = await measureDualFrameContrast(cdp, `${presetKey}:sa-name`, '() => window.__W58_SA__.getShadowRoot().getElementById("ag-sa-name")');
      out.saPlan = await measureDualFrameContrast(cdp, `${presetKey}:sa-plan`, '() => window.__W58_SA__.getShadowRoot().getElementById("ag-sa-plan")');
      out.saSub = await measureDualFrameContrast(cdp, `${presetKey}:sa-sub`, '() => window.__W58_SA__.getShadowRoot().getElementById("ag-sa-sub")');
      out.saChevron = await measureDualFrameContrast(cdp, `${presetKey}:sa-chevron`, '() => window.__W58_SA__.getShadowRoot().getElementById("ag-sa-chevron")');

      out.sbrHeaderCount = await measureDualFrameContrast(cdp, `${presetKey}:sbr-header-count`, '() => document.querySelector("[data-testid=ag-sidebar-recent-count]")');
      out.sbrStickyCount = await measureDualFrameContrast(cdp, `${presetKey}:sbr-sticky-count`, '() => document.querySelector("[data-testid=ag-sbr-sticky-count]")');

      out.mdPillOk = await measureDualFrameContrast(cdp, `${presetKey}:md-pill-ok`, '() => window.__W58_HOST_SETTINGS__.getModelsPageRoot().querySelector(".key-pill.pill-ok")');
      out.mdPillWarn = await measureDualFrameContrast(cdp, `${presetKey}:md-pill-warn`, '() => window.__W58_HOST_SETTINGS__.getModelsPageRoot().querySelector(".key-pill.pill-warn")');
      out.mdPillDanger = await measureDualFrameContrast(cdp, `${presetKey}:md-pill-danger`, '() => window.__W58_HOST_SETTINGS__.getModelsPageRoot().querySelector(".key-pill.pill-danger")');
      out.mdPillInfo = await measureDualFrameContrast(cdp, `${presetKey}:md-pill-info`, '() => window.__W58_HOST_SETTINGS__.getModelsPageRoot().querySelector(".key-pill.pill-info")');
      out.mdQuotaAvail = await measureDualFrameContrast(cdp, `${presetKey}:md-quota-avail`, '() => window.__W58_HOST_SETTINGS__.getModelsPageRoot().querySelector(".ctx-model-quota-chip[data-quota-state=available]")');
      out.mdQuotaLow = await measureDualFrameContrast(cdp, `${presetKey}:md-quota-low`, '() => window.__W58_HOST_SETTINGS__.getModelsPageRoot().querySelector(".ctx-model-quota-chip[data-quota-state=low]")');
      out.mdQuotaExh = await measureDualFrameContrast(cdp, `${presetKey}:md-quota-exh`, '() => window.__W58_HOST_SETTINGS__.getModelsPageRoot().querySelector(".ctx-model-quota-chip[data-quota-state=exhausted]")');
      out.mdQuotaUnk = await measureDualFrameContrast(cdp, `${presetKey}:md-quota-unk`, '() => window.__W58_HOST_SETTINGS__.getModelsPageRoot().querySelector(".ctx-model-quota-chip[data-quota-state=unknown]")');
      out.mdUnlockPrimary = await measureDualFrameContrast(cdp, `${presetKey}:md-unlock-primary`, '() => window.__W58_HOST_SETTINGS__.getModelsPageRoot().getElementById("w58-unlock-primary")');

      await cdp.evaluate(`(() => {
        const hs = window.__W58_HOST_SETTINGS__;
        hs.activateHostPage({ page: 'accounts' });
        const acRoot = hs.getAccountsPageRoot();
        const refBtn = acRoot.getElementById('ag-ac-btn-refresh-all') || acRoot.getElementById('ag-ac-btn-refresh');
        if (refBtn) {
          refBtn.classList.add('ag-ac-refresh-progress-btn', 'is-refresh-done');
          refBtn.textContent = 'Refresh Complete';
        }
        let cancelBtn = acRoot.getElementById('ag-ac-btn-refresh-cancel');
        if (!cancelBtn) {
          cancelBtn = document.createElement('button');
          cancelBtn.id = 'ag-ac-btn-refresh-cancel';
          cancelBtn.className = 'ag-ns-btn ag-ac-cancel-pill';
          cancelBtn.textContent = 'Cancel';
          (refBtn?.parentElement || acRoot.querySelector('#ag-ac-root')).appendChild(cancelBtn);
        }
        cancelBtn.hidden = false;
        cancelBtn.style.display = 'inline-flex';
      })()`);
      await new Promise((r) => setTimeout(r, 80));
      out.acRefreshDone = await measureDualFrameContrast(cdp, `${presetKey}:ac-refresh-done`, '() => window.__W58_HOST_SETTINGS__.getAccountsPageRoot().querySelector(".ag-ac-refresh-progress-btn.is-refresh-done")');
      out.acCancelPill = await measureDualFrameContrast(cdp, `${presetKey}:ac-cancel-pill`, '() => window.__W58_HOST_SETTINGS__.getAccountsPageRoot().querySelector(".ag-ac-cancel-pill")');

      await cdp.evaluate(`(() => {
        const sa = window.__W58_SA__;
        sa.openMenu();
        const popSr = sa.getPopoverShadowRoot();
        const fb = popSr.getElementById('ag-sa-feedback');
        const fbTxt = popSr.getElementById('ag-sa-feedback-text');
        if (fb && fbTxt) {
          fb.hidden = false;
          fb.setAttribute('data-tone', 'error');
          fb.classList.add('is-error');
          fbTxt.textContent = 'Token refresh failed';
        }
      })()`);
      await new Promise((r) => setTimeout(r, 340));
      out.saOptEmail = await measureDualFrameContrast(cdp, `${presetKey}:sa-opt-email`, '() => window.__W58_SA__.getPopoverShadowRoot().querySelector(".sa-opt-row.is-active .sa-opt-email")');
      out.saOptCheck = await measureDualFrameContrast(cdp, `${presetKey}:sa-opt-check`, '() => window.__W58_SA__.getPopoverShadowRoot().querySelector(".sa-opt-row.is-active .sa-opt-check")');
      out.saAuthTag = await measureDualFrameContrast(cdp, `${presetKey}:sa-auth-tag`, '() => window.__W58_SA__.getPopoverShadowRoot().querySelector(".sa-opt-auth-tag")');
      out.saReauth = await measureDualFrameContrast(cdp, `${presetKey}:sa-reauth`, '() => window.__W58_SA__.getPopoverShadowRoot().querySelector(".sa-opt-reauth-inline")');
      out.saError = await measureDualFrameContrast(cdp, `${presetKey}:sa-error`, '() => window.__W58_SA__.getPopoverShadowRoot().getElementById("ag-sa-feedback-text")');

      await cdp.evaluate('window.__W58_SA__.getPopoverShadowRoot().getElementById("ag-sa-act-language").click()');
      await new Promise((r) => setTimeout(r, 240));
      out.saLwCount = await measureDualFrameContrast(cdp, `${presetKey}:sa-lw-count`, '() => window.__W58_SA__.getPopoverShadowRoot().getElementById("ag-sa-lw-count")');
      out.saLwSub = await measureDualFrameContrast(cdp, `${presetKey}:sa-lw-sub`, '() => window.__W58_SA__.getPopoverShadowRoot().querySelector(".sa-lw-item.is-focused .sa-lw-sub")');

      await cdp.evaluate(`(() => {
        window.__W58_SA__.closeMenu(false, true);
        window.__W58_SA__.openQuotaCard();
      })()`);
      await new Promise((r) => setTimeout(r, 320));
      out.saQuotaTitle = await measureDualFrameContrast(cdp, `${presetKey}:sa-quota-title`, '() => window.__W58_SA__.getQuotaPortalShadowRoot().getElementById("ag-sa-quota-card-title")');
      await cdp.evaluate('window.__W58_SA__.closeQuotaCard(false, true)');

      out.cdPrimary = await measureDualFrameContrast(cdp, `${presetKey}:cd-primary`, '() => document.getElementById("ag-composer-drafts-host").shadowRoot.querySelector("[data-testid=ag-composer-draft-restore]")');
      out.cdDanger = await measureDualFrameContrast(cdp, `${presetKey}:cd-danger`, '() => document.getElementById("ag-composer-drafts-host").shadowRoot.querySelector("[data-testid=ag-composer-draft-discard]")');

      await cdp.evaluate('document.getElementById("ag-composer-drafts-host").shadowRoot.querySelector("[data-testid=ag-composer-draft-restore]").click()');
      await new Promise((r) => setTimeout(r, 80));
      out.cdDialogBg = await cdp.evaluate(`(() => {
        const dlg = document.getElementById("ag-composer-drafts-host").shadowRoot.querySelector("dialog.ag-cd-files");
        return dlg ? getComputedStyle(dlg).backgroundColor : null;
      })()`);
      out.cdDialogTitle = await measureDualFrameContrast(cdp, `${presetKey}:cd-dialog-title`, '() => document.getElementById("ag-composer-drafts-host").shadowRoot.querySelector("dialog.ag-cd-files p")');
      out.cdDialogTotal = await measureDualFrameContrast(cdp, `${presetKey}:cd-dialog-total`, '() => document.getElementById("ag-composer-drafts-host").shadowRoot.querySelector("dialog.ag-cd-files .ag-cd-file-total")');
      await cdp.evaluate(`(() => {
        const dlg = document.getElementById("ag-composer-drafts-host").shadowRoot.querySelector("dialog.ag-cd-files");
        if (dlg && dlg.open) dlg.close();
      })()`);

      return out;
    };

    report.A = await checkPolaritySuite('A');
    report.B = await checkPolaritySuite('B');

    const livePaletteSync = await cdp.evaluate(`(() => {
      window.__W58_APPLY_PRESET__('A');
      window.__W58_SA__.openMenu();
      const popHost = window.__W58_SA__.getPopoverHostElement();
      const beforeTone = popHost.getAttribute('data-panel-tone');
      window.__W58_APPLY_PRESET__('B');
      const afterTone = popHost.getAttribute('data-panel-tone');
      window.__W58_SA__.closeMenu(false, true);
      return { beforeTone, afterTone };
    })()`);

    for (const [label, key] of [['stockDark', 'STOCK_DARK'], ['stockLight', 'STOCK_LIGHT']]) {
      await cdp.evaluate(`window.__W58_APPLY_PRESET__('${key}')`);
      await new Promise((r) => setTimeout(r, 80));
      report[label].cdPrimary = await measureDualFrameContrast(cdp, `${key}:cd-primary`, '() => document.getElementById("ag-composer-drafts-host").shadowRoot.querySelector("[data-testid=ag-composer-draft-restore]")');
      report[label].cdDanger = await measureDualFrameContrast(cdp, `${key}:cd-danger`, '() => document.getElementById("ag-composer-drafts-host").shadowRoot.querySelector("[data-testid=ag-composer-draft-discard]")');
    }

    await cdp.evaluate(`(() => {
      window.__W58_HOST_SETTINGS__.deactivateHostPage();
      window.__W58_HOST_SETTINGS__.syncModalMount();
      const editBtn = document.querySelector(".ag-personal-instructions button");
      if (editBtn) editBtn.click();
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    await dispatchKey(cdp, 'ArrowRight', 'ArrowRight', 39);
    const piFocusRing = await cdp.evaluate(`(() => {
      const ta = document.querySelector(".ag-personal-instructions textarea");
      if (!ta) return { found: false };
      const cs = getComputedStyle(ta);
      return {
        found: true,
        matchesFocusVisible: ta.matches(':focus-visible'),
        outlineStyle: cs.outlineStyle,
        outlineWidth: cs.outlineWidth
      };
    })()`);

    await cdp.evaluate('window.__W58_RECENT__.startInlineRename("sess-alpha")');
    await new Promise((r) => setTimeout(r, 40));
    await dispatchKey(cdp, 'ArrowRight', 'ArrowRight', 39);
    const renameFocusRing = await cdp.evaluate(`(() => {
      const inp = document.querySelector("input[data-testid=ag-sbr-rename-input]");
      if (!inp) return { found: false };
      const cs = getComputedStyle(inp);
      return {
        found: true,
        matchesFocusVisible: inp.matches(':focus-visible'),
        boxShadow: cs.boxShadow,
        outlineStyle: cs.outlineStyle
      };
    })()`);
    await dispatchKey(cdp, 'Escape', 'Escape', 27);

    return { report, livePaletteSync, piFocusRing, renameFocusRing };
  });

  if (res.skipped) {
    t.skip('No local Chromium/Edge executable available');
    return;
  }

  const { report, livePaletteSync, piFocusRing, renameFocusRing } = res.result;

  assert.equal(livePaletteSync.beforeTone, 'light');
  assert.equal(livePaletteSync.afterTone, 'dark');

  for (const preset of ['A', 'B']) {
    const r = report[preset];
    assert.equal(r.saHostPanelTone, null, `Preset ${preset}: transparent sidebar account host must not hold data-panel-tone`);
    const textChecks = [
      'saName', 'saPlan', 'saSub', 'sbrHeaderCount', 'sbrStickyCount',
      'mdPillOk', 'mdPillWarn', 'mdPillDanger', 'mdPillInfo',
      'mdQuotaAvail', 'mdQuotaLow', 'mdQuotaExh', 'mdQuotaUnk', 'mdUnlockPrimary',
      'acRefreshDone', 'acCancelPill',
      'saOptEmail', 'saAuthTag', 'saReauth', 'saError', 'saLwCount', 'saLwSub', 'saQuotaTitle',
      'cdPrimary', 'cdDanger', 'cdDialogTitle', 'cdDialogTotal'
    ];
    for (const k of textChecks) {
      const m = r[k];
      assert.ok(m.diffPixels > 0, `Preset ${preset} ${k} must render visible pixels`);
      assert.ok(m.maxRatio >= 4.5, `Preset ${preset} ${k} contrast ${m.maxRatio}:1 < 4.5:1 (fg=${JSON.stringify(m.fg)}, bg=${JSON.stringify(m.bg)})`);
    }
    for (const iconKey of ['saChevron', 'saOptCheck']) {
      const m = r[iconKey];
      assert.ok(m.diffPixels > 0, `Preset ${preset} ${iconKey} must render visible icon pixels`);
      assert.ok(m.maxRatio >= 3.0, `Preset ${preset} ${iconKey} icon contrast ${m.maxRatio}:1 < 3.0:1 (fg=${JSON.stringify(m.fg)}, bg=${JSON.stringify(m.bg)})`);
    }
    assert.equal(r.cdDialogBg, preset === 'A' ? 'rgb(255, 255, 255)' : 'rgb(49, 49, 52)');
  }

  for (const stockKey of ['stockDark', 'stockLight']) {
    assert.ok(report[stockKey].cdPrimary.maxRatio >= 4.5, `${stockKey} cdPrimary=${report[stockKey].cdPrimary.maxRatio}:1 < 4.5:1`);
    assert.ok(report[stockKey].cdDanger.maxRatio >= 4.5, `${stockKey} cdDanger=${report[stockKey].cdDanger.maxRatio}:1 < 4.5:1`);
  }

  assert.equal(piFocusRing.found, true);
  assert.notEqual(piFocusRing.outlineStyle, 'none', 'Personal instructions textarea:focus-visible must show outline');
  assert.notEqual(piFocusRing.outlineWidth, '0px');

  assert.equal(renameFocusRing.found, true);
  assert.notEqual(renameFocusRing.boxShadow, 'none', 'Inline rename input:focus-visible must show focus ring box-shadow');
});

test('W58-1 3/4: 无头 Chromium 验证 AC-2.1 轻量模式冷启动与热切换下的属性同步、动画清零与 GPU 合成层卸载', async (t) => {
  const routes = buildModuleRoutes();
  const res = await withHeadlessChromium(buildHarnessHtml(), routes, async (cdp, ctx) => {
    await cdp.send('LayerTree.enable');

    const inspectLiteSnapshot = async (phase) => {
      await cdp.evaluate(`(() => {
        const hs = window.__W58_HOST_SETTINGS__;
        hs.activateHostPage({ page: 'usage-billing' });
        hs.activateHostPage({ page: 'compaction' });
        hs.activateHostPage({ page: 'models' });
        hs.activateHostPage({ page: 'composer-glow' });
        hs.activateHostPage({ page: 'accounts' });
        const acRoot = hs.getAccountsPageRoot();
        const refBtn = acRoot.getElementById('ag-ac-btn-refresh-all') || acRoot.getElementById('ag-ac-btn-refresh');
        if (refBtn) {
          refBtn.classList.add('ag-ac-refresh-progress-btn', 'is-running');
          if (!refBtn.querySelector('svg')) refBtn.innerHTML = '<svg width="14" height="14"><circle cx="7" cy="7" r="5"/></svg>';
        }
        hs.activateHostPage({ page: 'settings', view: 'subpage', subpage: 'topbar' });
        const sa = window.__W58_SA__;
        sa.openMenu();
        sa.getPopoverShadowRoot().getElementById('ag-sa-act-language').click();
        window.__W58_DRAFTS__.setLang('${phase === 'cold' ? 'en' : 'zh-CN'}');
      })()`);
      await cdp.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
      await new Promise((r) => setTimeout(r, 120));

      const domState = await cdp.evaluate(`(() => {
        const hs = window.__W58_HOST_SETTINGS__;
        const hosts = [
          hs.getPageHost(),
          hs.getCompactPageHost(),
          hs.getAccountsPageHost(),
          hs.getModelsPageHost(),
          hs.getComposerGlowPageHost(),
          hs.getUsageBillingPageHost(),
          document.getElementById('ag-composer-drafts-host')
        ];
        const liteAttrs = hosts.map((h) => ({ id: h?.id || null, lite: h?.getAttribute?.('data-ag-lite-mode') || null }));

        const roots = [
          document,
          hs.getPageRoot(),
          hs.getCompactPageRoot(),
          hs.getAccountsPageRoot(),
          hs.getModelsPageRoot(),
          hs.getComposerGlowPageRoot(),
          window.__W58_SA__.getShadowRoot(),
          window.__W58_SA__.getPopoverShadowRoot(),
          window.__W58_SA__.getQuotaPortalShadowRoot(),
          document.getElementById('ag-composer-drafts-host')?.shadowRoot
        ].filter(Boolean);

        const runningInf = [];
        const runningEntry = [];
        for (const r of roots) {
          const anims = typeof r.getAnimations === 'function' ? r.getAnimations({ subtree: true }) : [];
          for (const a of anims) {
            const name = String(a.animationName || '');
            const timing = a.effect && typeof a.effect.getTiming === 'function' ? a.effect.getTiming() : null;
            if (a.playState === 'running' && timing && timing.iterations === Infinity) {
              runningInf.push(name || 'inf');
            }
            if (a.playState === 'running' && (name === 'ag-hs-page-enter' || name === 'agCdIn')) {
              runningEntry.push(name);
            }
          }
        }

        const popSr = window.__W58_SA__.getPopoverShadowRoot();
        const popEl = popSr.getElementById('ag-sa-popover');
        const vpEl = popSr.getElementById('ag-sa-lw-viewport');
        const lwItems = Array.from(popSr.querySelectorAll('.sa-lw-item')).filter((el) => getComputedStyle(el).display !== 'none');
        const lw3dItems = lwItems.filter((el) => getComputedStyle(el).transform.includes('matrix3d(')).length;

        return {
          liteAttrs,
          runningInf,
          runningEntry,
          popTransform: popEl ? getComputedStyle(popEl).transform : null,
          vpPerspective: vpEl ? getComputedStyle(vpEl).perspective : null,
          lwVisibleCount: lwItems.length,
          lw3dItems
        };
      })()`);

      const latestLayers = ctx.layerTreeSnapshots[ctx.layerTreeSnapshots.length - 1] || [];
      const badReasons = [];
      for (const layer of latestLayers) {
        if (!layer.layerId) continue;
        let reasonsRes = null;
        try {
          reasonsRes = await cdp.send('LayerTree.compositingReasons', { layerId: layer.layerId });
        } catch { continue; }
        const ids = Array.isArray(reasonsRes?.compositingReasonIds) ? reasonsRes.compositingReasonIds : [];
        const forbidden = ids.filter((id) => (
          id === 'backdropFilter'
          || id === 'BackdropFilter'
          || id === 'activeTransformAnimation'
          || id === 'ActiveTransformAnimation'
          || id === 'willChangeTransform'
          || id === 'WillChangeTransform'
          || id === 'trivial3DTransform'
          || id === 'Trivial3DTransform'
        ));
        if (forbidden.length > 0) {
          badReasons.push({ layerId: layer.layerId, reasons: forbidden, width: layer.width, height: layer.height });
        }
      }
      return { domState, badReasons };
    };

    await cdp.evaluate(`(() => {
      document.documentElement.setAttribute('data-ag-lite-mode', 'true');
      window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: true } }));
    })()`);
    const hotToggle = await inspectLiteSnapshot('hot');

    await cdp.evaluate(`(() => {
      window.__W58_SA__.closeMenu(false, true);
      document.documentElement.removeAttribute('data-ag-lite-mode');
      window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: false } }));
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    await cdp.evaluate(`(() => {
      document.documentElement.setAttribute('data-ag-lite-mode', 'true');
      window.__W58_HOST_SETTINGS__.syncThemeToPageHost();
      window.__W58_SA__.syncLiteModeActive();
      window.dispatchEvent(new CustomEvent('ag-lite-mode-change', { detail: { enabled: true } }));
    })()`);
    const coldLike = await inspectLiteSnapshot('cold');

    return { hotToggle, coldLike };
  });

  if (res.skipped) {
    t.skip('No local Chromium/Edge executable available');
    return;
  }

  for (const [label, snap] of [['hotToggle', res.result.hotToggle], ['coldLike', res.result.coldLike]]) {
    for (const item of snap.domState.liteAttrs) {
      assert.equal(item.lite, 'true', `${label}: host ${item.id} must sync data-ag-lite-mode="true"`);
    }
    assert.deepEqual(snap.domState.runningInf, [], `${label}: expected 0 running infinite animations`);
    assert.deepEqual(snap.domState.runningEntry, [], `${label}: expected 0 ag-hs-page-enter / agCdIn animations`);
    assert.equal(snap.domState.popTransform, 'none', `${label}: .sa-popover must drop 3D transform`);
    assert.equal(snap.domState.vpPerspective, 'none', `${label}: #ag-sa-lw-viewport perspective must be none`);
    assert.ok(snap.domState.lwVisibleCount > 0, `${label}: language wheel items should be visible`);
    assert.equal(snap.domState.lw3dItems, 0, `${label}: .sa-lw-item must not use matrix3d in lite mode`);
    assert.deepEqual(snap.badReasons, [], `${label}: unexpected GPU compositing layers: ${JSON.stringify(snap.badReasons)}`);
  }
});

test('W58-1 4/4: 无头 Chromium 验证 AC-3.1 ~ AC-3.3 轮询滚动与反向选区保持、回焦与 inert 隔离', async (t) => {
  const routes = buildModuleRoutes();
  const res = await withHeadlessChromium(buildHarnessHtml(), routes, async (cdp) => {
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
    });
    await cdp.evaluate(`(() => {
      const hs = window.__W58_HOST_SETTINGS__;
      hs.activateHostPage({ page: 'settings', view: 'subpage', subpage: 'network' });
      hs.renderPage();
    })()`);
    await new Promise((r) => setTimeout(r, 80));

    const inputSpecs = [
      { id: 'ag-ns-input-proxyUrl', subpage: 'network', flatTab: 'kernel' },
      { id: 'ag-ns-input-updateProxyUrl', subpage: 'updates', flatTab: 'about' },
      { id: 'ag-ns-input-hostInstallPath', subpage: 'updates', flatTab: 'kernel' }
    ];
    const inputResults = {};
    for (const spec of inputSpecs) {
      const { id, subpage, flatTab } = spec;
      await cdp.evaluate(`(() => {
        const hs = window.__W58_HOST_SETTINGS__;
        hs.activateHostPage({ page: 'settings', view: 'subpage', subpage: '${subpage}' });
        hs.renderPage();
        const root = hs.getPageRoot();
        const tabBtn = root.getElementById('ag-ns-flat-tab-${flatTab}') || root.querySelector('[data-ag-ns-flat-trigger="${flatTab}"]');
        if (tabBtn) tabBtn.click();
      })()`);
      await new Promise((r) => setTimeout(r, 60));
      const setup = await cdp.evaluate(`(() => {
        const root = window.__W58_HOST_SETTINGS__.getPageRoot();
        const inp = root.getElementById('${id}');
        if (!inp) return { found: false };
        let cur = inp.parentElement;
        while (cur && cur !== root) {
          if (cur.tagName === 'DETAILS') cur.open = true;
          cur = cur.parentElement;
        }
        inp.style.width = '180px';
        inp.style.minWidth = '180px';
        inp.style.maxWidth = '180px';
        inp.value = 'http://127.0.0.1:7890/abcdefghijklmnopqrstuvwxyz/0123456789/extra-long-segment-for-scroll-test';
        inp.focus();
        inp.setSelectionRange(10, 32, 'backward');
        inp.scrollLeft = 90;
        window.__W58_REF_INPUT__ = inp;
        return {
          found: true,
          beforeScrollLeft: inp.scrollLeft,
          beforeDir: inp.selectionDirection,
          scrollWidth: inp.scrollWidth,
          clientWidth: inp.clientWidth
        };
      })()`);
      assert.equal(setup.found, true, `Expected input #${id}`);

      const afterPoll = await cdp.evaluate(`(() => {
        const hs = window.__W58_HOST_SETTINGS__;
        hs.renderPage();
        hs.renderPage();
        const root = hs.getPageRoot();
        const inp = root.getElementById('${id}');
        return {
          sameNode: inp === window.__W58_REF_INPUT__,
          focused: root.activeElement === inp,
          scrollLeft: inp.scrollLeft,
          selStart: inp.selectionStart,
          selEnd: inp.selectionEnd,
          selDir: inp.selectionDirection
        };
      })()`);

      await dispatchKey(cdp, 'ArrowLeft', 'ArrowLeft', 37, 8);
      const afterShiftLeft = await cdp.evaluate(`(() => {
        const inp = window.__W58_HOST_SETTINGS__.getPageRoot().getElementById('${id}');
        return {
          selStart: inp.selectionStart,
          selEnd: inp.selectionEnd,
          selDir: inp.selectionDirection
        };
      })()`);

      inputResults[id] = { setup, afterPoll, afterShiftLeft };
    }

    const hiddenPagesInert = await cdp.evaluate(`(() => {
      const hs = window.__W58_HOST_SETTINGS__;
      hs.activateHostPage({ page: 'settings', view: 'hub' });
      const pages = [
        hs.getPageHost(),
        hs.getCompactPageHost(),
        hs.getAccountsPageHost(),
        hs.getModelsPageHost(),
        hs.getComposerGlowPageHost()
      ].filter(Boolean);
      return pages.map((p) => ({ id: p.id, hidden: Boolean(p.hidden), inert: Boolean(p.inert) }));
    })()`);

    const saFocusAndInert = await cdp.evaluate(`(async () => {
      const sa = window.__W58_SA__;
      sa.openMenu();
      const popSr = sa.getPopoverShadowRoot();
      const popEl = popSr.getElementById('ag-sa-popover');
      const accView = popSr.getElementById('ag-sa-accounts-view');
      const langBtn = popSr.getElementById('ag-sa-act-language');
      langBtn.click();
      const mainInertWhileWheelOpen = Boolean(accView?.inert);

      const closeBtn = popSr.getElementById('ag-sa-lw-close');
      closeBtn.click();
      await new Promise((r) => setTimeout(r, 220));
      const activeAfterCloseBtn = popSr.activeElement?.id || null;
      const docTagAfterCloseBtn = document.activeElement?.tagName || null;
      const mainInertAfterCloseBtn = Boolean(accView?.inert);

      langBtn.click();
      const backBtn = popSr.getElementById('ag-sa-lw-back');
      backBtn.click();
      await new Promise((r) => setTimeout(r, 220));
      const activeAfterBackBtn = popSr.activeElement?.id || null;

      sa.closeMenu(false, false);
      const popInertDuringClose = Boolean(popEl?.inert);
      const popClosingClass = popEl?.classList?.contains('is-closing');
      await new Promise((r) => setTimeout(r, 240));
      const popInertAfterClose = Boolean(popEl?.inert);

      sa.openQuotaCard();
      const quotaCard = sa.getQuotaPortalShadowRoot().getElementById('ag-sa-quota-card');
      const quotaInertWhileOpen = Boolean(quotaCard?.inert);
      sa.closeQuotaCard(false, false);
      const quotaInertDuringClose = Boolean(quotaCard?.inert);
      await new Promise((r) => setTimeout(r, 230));
      const quotaInertAfterClose = Boolean(quotaCard?.inert);

      return {
        mainInertWhileWheelOpen,
        activeAfterCloseBtn,
        docTagAfterCloseBtn,
        mainInertAfterCloseBtn,
        activeAfterBackBtn,
        popInertDuringClose,
        popClosingClass,
        popInertAfterClose,
        quotaInertWhileOpen,
        quotaInertDuringClose,
        quotaInertAfterClose
      };
    })()`);

    const sbrResults = {};
    await cdp.evaluate('window.__W58_RECENT__.startInlineRename("sess-alpha")');
    await dispatchKey(cdp, 'Escape', 'Escape', 27);
    sbrResults.afterEsc = await cdp.evaluate(`(() => ({
      tag: document.activeElement?.tagName || null,
      isRow: Boolean(document.activeElement?.classList?.contains('ag-sbr-row')),
      cascadeId: document.activeElement?.getAttribute?.('data-cascade-id') || null
    }))()`);

    await cdp.evaluate(`(() => {
      const inp = window.__W58_RECENT__.startInlineRename("sess-alpha");
      if (inp) inp.value = "Alpha Renamed";
    })()`);
    await dispatchKey(cdp, 'Enter', 'Enter', 13);
    sbrResults.afterEnter = await cdp.evaluate(`(() => ({
      tag: document.activeElement?.tagName || null,
      isRow: Boolean(document.activeElement?.classList?.contains('ag-sbr-row')),
      cascadeId: document.activeElement?.getAttribute?.('data-cascade-id') || null
    }))()`);

    await cdp.evaluate(`(() => {
      const hdr = document.querySelector('[data-testid="ag-sidebar-recent-header"]');
      hdr.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      const sub = window.__W58_RECENT__.getSubmenuEl();
      const limitInp = document.createElement('input');
      limitInp.type = 'text';
      limitInp.className = 'ag-sbr-limit-input';
      limitInp.setAttribute('data-testid', 'ag-sbr-limit-input');
      limitInp.value = '10';
      sub.appendChild(limitInp);
      limitInp.focus();
      limitInp.setSelectionRange(0, 1, 'backward');
      window.__W58_SUBMENU_REF_INP__ = limitInp;
      window.__W58_RECENT__.syncAll();
    })()`);
    sbrResults.submenuPoll = await cdp.evaluate(`(() => {
      const inp = window.__W58_SUBMENU_REF_INP__;
      return {
        stillFocused: document.activeElement === inp,
        selStart: inp.selectionStart,
        selEnd: inp.selectionEnd,
        selDir: inp.selectionDirection
      };
    })()`);

    await dispatchKey(cdp, 'Tab', 'Tab', 9);
    sbrResults.tabWrapFromLast = await cdp.evaluate(`(() => {
      const sub = window.__W58_RECENT__.getSubmenuEl();
      const firstBtn = sub.querySelector('button, input:not([type="hidden"]), [role="switch"]');
      return {
        insideSubmenu: sub.contains(document.activeElement),
        wrappedToFirst: document.activeElement === firstBtn
      };
    })()`);

    await dispatchKey(cdp, 'Tab', 'Tab', 9, 8);
    sbrResults.shiftTabWrapFromFirst = await cdp.evaluate(`(() => {
      const sub = window.__W58_RECENT__.getSubmenuEl();
      return {
        insideSubmenu: sub.contains(document.activeElement),
        wrappedToLast: document.activeElement === window.__W58_SUBMENU_REF_INP__
      };
    })()`);
    await dispatchKey(cdp, 'Escape', 'Escape', 27);

    const draftsResults = await cdp.evaluate(`(async () => {
      const host = document.getElementById('ag-composer-drafts-host');
      const sr = host.shadowRoot;
      const previewBtn = sr.querySelector('[data-testid="ag-composer-draft-preview"]');
      const previewBox = sr.querySelector('[data-testid="ag-composer-draft-preview-box"]');
      previewBtn.click();
      previewBox.scrollTop = 22;
      previewBtn.focus();

      window.__W58_DRAFTS__.setLang('en');

      const hostAfter = document.getElementById('ag-composer-drafts-host');
      const srAfter = hostAfter.shadowRoot;
      const previewBtnAfter = srAfter.querySelector('[data-testid="ag-composer-draft-preview"]');
      const previewBoxAfter = srAfter.querySelector('[data-testid="ag-composer-draft-preview-box"]');
      const wrapAfter = srAfter.querySelector('.ag-cd-wrap');

      const langRefreshState = {
        previewHidden: Boolean(previewBoxAfter?.hidden),
        previewScrollTop: Number(previewBoxAfter?.scrollTop || 0),
        focusedTestId: srAfter.activeElement?.getAttribute?.('data-testid') || null,
        ariaExpanded: previewBtnAfter?.getAttribute?.('aria-expanded') || null
      };

      const restoreBtn = srAfter.querySelector('[data-testid="ag-composer-draft-restore"]');
      restoreBtn.click();
      const dlg = srAfter.querySelector('dialog.ag-cd-files');
      const wrapInertWhileDialogOpen = Boolean(wrapAfter?.inert);
      const dialogOpen = Boolean(dlg?.open);
      dlg?.close();
      await new Promise((r) => setTimeout(r, 40));
      const wrapInertAfterDialogClose = Boolean(wrapAfter?.inert);
      const focusAfterDialogClose = srAfter.activeElement?.getAttribute?.('data-testid') || null;

      return {
        langRefreshState,
        wrapInertWhileDialogOpen,
        dialogOpen,
        wrapInertAfterDialogClose,
        focusAfterDialogClose
      };
    })()`);

    return { inputResults, hiddenPagesInert, saFocusAndInert, sbrResults, draftsResults };
  });

  if (res.skipped) {
    t.skip('No local Chromium/Edge executable available');
    return;
  }

  const { inputResults, hiddenPagesInert, saFocusAndInert, sbrResults, draftsResults } = res.result;

  for (const [id, r] of Object.entries(inputResults)) {
    assert.equal(r.setup.beforeScrollLeft, 90, `#${id} should start at scrollLeft=90`);
    assert.equal(r.afterPoll.sameNode, true, `#${id} must keep same DOM node across renderPage()`);
    assert.equal(r.afterPoll.focused, true, `#${id} must remain focused across renderPage()`);
    assert.equal(r.afterPoll.scrollLeft, 90, `#${id} scrollLeft must stay 90 across renderPage()`);
    assert.equal(r.afterPoll.selStart, 10, `#${id} selectionStart must remain 10`);
    assert.equal(r.afterPoll.selEnd, 32, `#${id} selectionEnd must remain 32`);
    assert.equal(r.afterPoll.selDir, 'backward', `#${id} selectionDirection must remain backward`);
    assert.equal(r.afterShiftLeft.selStart, 9, `#${id} Shift+ArrowLeft must expand selection leftward to 9`);
    assert.equal(r.afterShiftLeft.selEnd, 32, `#${id} Shift+ArrowLeft must keep selectionEnd at 32`);
    assert.equal(r.afterShiftLeft.selDir, 'backward', `#${id} Shift+ArrowLeft must preserve backward direction`);
  }

  assert.ok(hiddenPagesInert.length >= 5);
  for (const p of hiddenPagesInert) {
    assert.equal(p.inert, p.hidden, `Host settings page ${p.id} inert (${p.inert}) must match hidden (${p.hidden})`);
  }

  assert.equal(saFocusAndInert.mainInertWhileWheelOpen, true);
  assert.equal(saFocusAndInert.activeAfterCloseBtn, 'ag-sa-act-language');
  assert.notEqual(saFocusAndInert.docTagAfterCloseBtn, 'BODY');
  assert.equal(saFocusAndInert.mainInertAfterCloseBtn, false);
  assert.equal(saFocusAndInert.activeAfterBackBtn, 'ag-sa-act-language');
  assert.equal(saFocusAndInert.popClosingClass, true);
  assert.equal(saFocusAndInert.popInertDuringClose, true);
  assert.equal(saFocusAndInert.popInertAfterClose, true);
  assert.equal(saFocusAndInert.quotaInertWhileOpen, false);
  assert.equal(saFocusAndInert.quotaInertDuringClose, true);
  assert.equal(saFocusAndInert.quotaInertAfterClose, true);

  assert.equal(sbrResults.afterEsc.isRow, true);
  assert.equal(sbrResults.afterEsc.cascadeId, 'sess-alpha');
  assert.notEqual(sbrResults.afterEsc.tag, 'BODY');
  assert.equal(sbrResults.afterEnter.isRow, true);
  assert.equal(sbrResults.afterEnter.cascadeId, 'sess-alpha');
  assert.notEqual(sbrResults.afterEnter.tag, 'BODY');
  assert.equal(sbrResults.submenuPoll.stillFocused, true);
  assert.equal(sbrResults.submenuPoll.selStart, 0);
  assert.equal(sbrResults.submenuPoll.selEnd, 1);
  assert.equal(sbrResults.submenuPoll.selDir, 'backward');
  assert.equal(sbrResults.tabWrapFromLast.insideSubmenu, true);
  assert.equal(sbrResults.tabWrapFromLast.wrappedToFirst, true);
  assert.equal(sbrResults.shiftTabWrapFromFirst.insideSubmenu, true);
  assert.equal(sbrResults.shiftTabWrapFromFirst.wrappedToLast, true);

  assert.equal(draftsResults.langRefreshState.previewHidden, false);
  assert.equal(draftsResults.langRefreshState.previewScrollTop, 22);
  assert.equal(draftsResults.langRefreshState.focusedTestId, 'ag-composer-draft-preview');
  assert.equal(draftsResults.langRefreshState.ariaExpanded, 'true');
  assert.equal(draftsResults.dialogOpen, true);
  assert.equal(draftsResults.wrapInertWhileDialogOpen, true);
  assert.equal(draftsResults.wrapInertAfterDialogClose, false);
  assert.equal(draftsResults.focusAfterDialogClose, 'ag-composer-draft-restore');
});
