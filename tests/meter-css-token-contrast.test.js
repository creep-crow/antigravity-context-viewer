'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SIDECAR_CSS_PATH = path.join(ROOT, 'sidecars', 'panel', 'sidecar-ui.css');
const RENDERER_CSS_PATH = path.join(ROOT, 'src', 'renderer', 'styles.css');

function parseColor(raw) {
  const value = String(raw || '').trim();
  const hexMatch = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    let hex = hexMatch[1];
    if (hex.length === 3) {
      hex = hex.split('').map((c) => c + c).join('');
    }
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: 1
    };
  }
  const rgbaMatch = value.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/i
  );
  if (rgbaMatch) {
    return {
      r: Number(rgbaMatch[1]),
      g: Number(rgbaMatch[2]),
      b: Number(rgbaMatch[3]),
      a: rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4])
    };
  }
  throw new Error(`Unsupported CSS color value: "${value}"`);
}

function compositeOver(fg, bg) {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1
  };
}

function relativeLuminance(rgb) {
  const linearize = (channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b);
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractDeclarations(blockBody) {
  const map = new Map();
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match;
  while ((match = re.exec(blockBody)) !== null) {
    map.set(match[1], match[2].trim());
  }
  return map;
}

function extractRuleBlock(css, selectorPattern) {
  const re = new RegExp(`${selectorPattern}\\s*\\{([\\s\\S]*?)\\}`, 'm');
  const match = css.match(re);
  assert.ok(match, `Expected CSS rule matching ${selectorPattern}`);
  return match[1];
}

function extractFallbackLiteral(value) {
  const trimmed = String(value || '').trim();
  if (/^(#[0-9a-f]{3,6}|rgba?\([^)]+\))$/i.test(trimmed)) {
    return trimmed;
  }
  const colorMatches = trimmed.match(/#[0-9a-f]{6}|#[0-9a-f]{3}|rgba?\([^)]+\)/gi);
  assert.ok(colorMatches && colorMatches.length > 0, `Expected fallback color literal in "${trimmed}"`);
  return colorMatches[colorMatches.length - 1];
}

function parseSidecarTokens(css) {
  const rootBody = extractRuleBlock(css, ':root');
  const rootDecls = extractDeclarations(rootBody);
  const dark = new Map();
  const light = new Map();
  for (const [key, val] of rootDecls.entries()) {
    if (key.startsWith('--sc-dark-')) {
      dark.set(`--sc-${key.slice('--sc-dark-'.length)}`, val);
    } else if (key.startsWith('--sc-light-')) {
      light.set(`--sc-${key.slice('--sc-light-'.length)}`, val);
    }
  }
  return { rootDecls, dark, light };
}

function assertContrast(label, fg, bg, minRatio) {
  const ratio = contrastRatio(fg, bg);
  assert.ok(
    ratio >= minRatio,
    `${label}: contrast ${ratio.toFixed(2)}:1 is below WCAG 2.2 threshold ${minRatio.toFixed(1)}:1`
  );
}

test('1. sidecars/panel/sidecar-ui.css dark and light tokens pass WCAG 2.2 SC 1.4.3 and SC 1.4.11', () => {
  const css = fs.readFileSync(SIDECAR_CSS_PATH, 'utf8');
  const { dark, light } = parseSidecarTokens(css);

  // Dark theme pairs
  const darkCard = parseColor(dark.get('--sc-card'));
  const darkInput = parseColor(dark.get('--sc-input-bg'));
  const darkAccent = parseColor(dark.get('--sc-accent'));
  const darkAccentHover = parseColor(dark.get('--sc-accent-hover'));
  const darkAccentFg = parseColor(dark.get('--sc-accent-fg'));
  const darkAccentText = parseColor(dark.get('--sc-accent-text'));
  const darkAccentSoftOverCard = compositeOver(parseColor(dark.get('--sc-accent-soft')), darkCard);
  const darkDanger = parseColor(dark.get('--sc-danger'));
  const darkDangerSoftOverCard = compositeOver(parseColor(dark.get('--sc-danger-soft')), darkCard);
  const darkBorderStrong = parseColor(dark.get('--sc-border-strong'));

  assertContrast('sidecar dark --sc-accent / --sc-accent-fg', darkAccent, darkAccentFg, 4.5);
  assertContrast('sidecar dark --sc-accent focus outline / --sc-card', darkAccent, darkCard, 3.0);
  assertContrast('sidecar dark --sc-accent-hover / --sc-accent-fg', darkAccentHover, darkAccentFg, 4.5);
  assertContrast('sidecar dark --sc-accent-text / --sc-card', darkAccentText, darkCard, 4.5);
  assertContrast('sidecar dark --sc-accent-text / --sc-accent-soft', darkAccentText, darkAccentSoftOverCard, 4.5);
  assertContrast('sidecar dark --sc-danger / --sc-danger-soft', darkDanger, darkDangerSoftOverCard, 4.5);
  assertContrast('sidecar dark --sc-border-strong / --sc-card', compositeOver(darkBorderStrong, darkCard), darkCard, 3.0);
  assertContrast('sidecar dark --sc-border-strong / --sc-input-bg', compositeOver(darkBorderStrong, darkInput), darkInput, 3.0);

  // Light theme pairs
  const lightBg = parseColor(light.get('--sc-bg'));
  const lightCard = parseColor(light.get('--sc-card'));
  const lightInput = parseColor(light.get('--sc-input-bg'));
  const lightWarn = parseColor(light.get('--sc-warn'));
  const lightWarnSoftOverCard = compositeOver(parseColor(light.get('--sc-warn-soft')), lightCard);
  const lightOk = parseColor(light.get('--sc-ok'));
  const lightOkSoftOverCard = compositeOver(parseColor(light.get('--sc-ok-soft')), lightCard);
  const lightDanger = parseColor(light.get('--sc-danger'));
  const lightDangerSoftOverCard = compositeOver(parseColor(light.get('--sc-danger-soft')), lightCard);
  const lightAccent = parseColor(light.get('--sc-accent'));
  const lightAccentFg = parseColor(light.get('--sc-accent-fg'));
  const lightAccentText = parseColor(light.get('--sc-accent-text'));
  const lightBorderStrong = parseColor(light.get('--sc-border-strong'));

  assertContrast('sidecar light --sc-warn / --sc-warn-soft', lightWarn, lightWarnSoftOverCard, 4.5);
  assertContrast('sidecar light --sc-warn / --sc-card', lightWarn, lightCard, 4.5);
  assertContrast('sidecar light --sc-ok / --sc-ok-soft', lightOk, lightOkSoftOverCard, 4.5);
  assertContrast('sidecar light --sc-ok / --sc-card', lightOk, lightCard, 4.5);
  assertContrast('sidecar light --sc-danger / --sc-danger-soft', lightDanger, lightDangerSoftOverCard, 4.5);
  assertContrast('sidecar light --sc-accent-text / --sc-card', lightAccentText, lightCard, 4.5);
  assertContrast('sidecar light --sc-accent / --sc-accent-fg', lightAccent, lightAccentFg, 4.5);
  assertContrast('sidecar light --sc-border-strong / --sc-card', compositeOver(lightBorderStrong, lightCard), lightCard, 3.0);
  assertContrast('sidecar light --sc-border-strong / --sc-input-bg', compositeOver(lightBorderStrong, lightInput), lightInput, 3.0);
  assertContrast('sidecar light --sc-border-strong / --sc-bg', compositeOver(lightBorderStrong, lightBg), lightBg, 3.0);
});

test('2. sidecars/panel/sidecar-ui.css defines light tokens once without duplication and uses --sc-accent-text', () => {
  const css = fs.readFileSync(SIDECAR_CSS_PATH, 'utf8');

  const mediaLightMatch = css.match(/@media\s*\(prefers-color-scheme:\s*light\)\s*\{([\s\S]*?\n)\}/);
  assert.ok(mediaLightMatch, 'Expected @media (prefers-color-scheme: light) block');
  const mediaDecls = extractDeclarations(mediaLightMatch[1]);
  assert.ok(
    !mediaDecls.has('--sc-bg') && !mediaDecls.has('--sc-warn') && !mediaDecls.has('--sc-border-strong'),
    '@media (prefers-color-scheme: light) should toggle shared light tokens instead of duplicating palette variables'
  );

  const explicitLightBlock = extractRuleBlock(
    css,
    'html\\[data-theme="light"\\],\\s*html\\.light,\\s*body\\.vscode-light'
  );
  const explicitDecls = extractDeclarations(explicitLightBlock);
  assert.ok(
    !explicitDecls.has('--sc-bg') && !explicitDecls.has('--sc-warn') && !explicitDecls.has('--sc-border-strong'),
    'html[data-theme="light"] / html.light / body.vscode-light should toggle shared light tokens instead of duplicating palette variables'
  );

  assert.match(
    css,
    /details\[open\]\s*>\s*summary\s+\.cv-chevron\s*\{[^}]*color:\s*var\(--sc-accent-text\)/,
    'details[open] > summary .cv-chevron must use var(--sc-accent-text)'
  );
});

test('3. src/renderer/styles.css dark and light :host, .fsp-root, and .csb-daily-note tokens pass WCAG 2.2 AA', () => {
  const css = fs.readFileSync(RENDERER_CSS_PATH, 'utf8');

  const darkHostMatch = css.match(/:host\s*\{\s*--ag-toolbar-fg:[\s\S]*?\n\s*\}/);
  assert.ok(darkHostMatch, 'Expected dark :host token block');
  const darkHost = extractDeclarations(darkHostMatch[0]);

  const lightHostMatch = css.match(
    /:host\(\[data-theme="light"\]:not\(\[data-panel-tone="dark"\]\)\),\s*:host\(\[data-panel-tone="light"\]\)\s*\{\s*--ag-toolbar-fg:[\s\S]*?\n\s*\}/
  );
  assert.ok(lightHostMatch, 'Expected light :host token block');
  const lightHost = extractDeclarations(lightHostMatch[0]);

  const fspLightBlock = extractRuleBlock(
    css,
    ':host\\(\\[data-theme="light"\\]:not\\(\\[data-panel-tone="dark"\\]\\)\\)\\s+\\.fsp-root,[^{]*'
  );
  const fspLight = extractDeclarations(fspLightBlock);

  const darkPanelBg = parseColor(extractFallbackLiteral(darkHost.get('--ag-bg-panel-default')));
  const lightPanelBg = parseColor(extractFallbackLiteral(lightHost.get('--ag-bg-panel-default')));
  const lightFspBg = parseColor(extractFallbackLiteral(fspLight.get('--fsp-bg')));

  const accentBg = parseColor(extractFallbackLiteral(darkHost.get('--ag-accent-bg')));
  const accentFg = parseColor(extractFallbackLiteral(darkHost.get('--ag-accent-fg')));
  assertContrast('renderer --ag-accent-bg / --ag-accent-fg', accentBg, accentFg, 4.5);

  const darkAccent = parseColor(extractFallbackLiteral(darkHost.get('--ag-token-accent-default')));
  const darkAccentTint = compositeOver({ ...darkAccent, a: 0.14 }, darkPanelBg);
  assertContrast('renderer dark --ag-token-accent-default / dark panel', darkAccent, darkPanelBg, 4.5);
  assertContrast('renderer dark --ag-token-accent-default / 14% tint', darkAccent, darkAccentTint, 4.5);

  const lightAccent = parseColor(extractFallbackLiteral(lightHost.get('--ag-token-accent-default')));
  assertContrast('renderer light --ag-token-accent-default / light panel', lightAccent, lightPanelBg, 4.5);
  assertContrast('renderer light --ag-token-accent-default / light fsp bg', lightAccent, lightFspBg, 4.5);

  const darkMuted = parseColor(extractFallbackLiteral(darkHost.get('--ag-text-muted')));
  const lightMuted = parseColor(extractFallbackLiteral(lightHost.get('--ag-text-muted')));
  assertContrast('renderer dark --ag-text-muted / dark panel', darkMuted, darkPanelBg, 4.5);
  assertContrast('renderer light --ag-text-muted / light panel', lightMuted, lightPanelBg, 4.5);

  const darkBtnBorder = parseColor(extractFallbackLiteral(darkHost.get('--ag-btn-border')));
  const lightBtnBorder = parseColor(extractFallbackLiteral(lightHost.get('--ag-btn-border')));
  assertContrast('renderer dark --ag-btn-border / dark panel', compositeOver(darkBtnBorder, darkPanelBg), darkPanelBg, 3.0);
  assertContrast('renderer light --ag-btn-border / light panel', compositeOver(lightBtnBorder, lightPanelBg), lightPanelBg, 3.0);
  assertContrast('renderer light --ag-btn-border / light fsp bg', compositeOver(lightBtnBorder, lightFspBg), lightFspBg, 3.0);

  const fspMuted = parseColor(extractFallbackLiteral(fspLight.get('--fsp-m')));
  const fspCache = parseColor(extractFallbackLiteral(fspLight.get('--fsp-t')));
  const fspThinkingStrong = parseColor(extractFallbackLiteral(fspLight.get('--ag-viz-thinking-strong')));
  const fspOutputStrong = parseColor(extractFallbackLiteral(fspLight.get('--ag-viz-output-strong')));
  assertContrast('renderer light .fsp-root --fsp-m / --fsp-bg', fspMuted, lightFspBg, 4.5);
  assertContrast('renderer light .fsp-root --fsp-t / --fsp-bg', fspCache, lightFspBg, 4.5);
  assertContrast('renderer light .fsp-root --ag-viz-thinking-strong / --fsp-bg', fspThinkingStrong, lightFspBg, 4.5);
  assertContrast('renderer light .fsp-root --ag-viz-output-strong / --fsp-bg', fspOutputStrong, lightFspBg, 4.5);

  const dailyNoteMatch = css.match(
    /:host\(\[data-theme="light"\]\)\s+\.csb-daily-note,\s*:host\(\[data-panel-tone="light"\]\)\s+\.csb-daily-note\s*\{\s*color:\s*([^;]+);/
  );
  assert.ok(dailyNoteMatch, 'Expected light .csb-daily-note color rule');
  const dailyNoteColor = parseColor(dailyNoteMatch[1]);
  assertContrast('renderer light .csb-daily-note / light fsp bg', dailyNoteColor, lightFspBg, 4.5);
});

test('4. src/renderer/styles.css removes raw #3274f6 fallbacks and wires --ag-accent-bg/--ag-accent-fg', () => {
  const css = fs.readFileSync(RENDERER_CSS_PATH, 'utf8');
  assert.doesNotMatch(
    css,
    /#3274f6/i,
    'src/renderer/styles.css must not retain raw #3274f6 fallbacks'
  );

  const retryBtnBlock = extractRuleBlock(css, '\\.ag-om-aux-retry-btn');
  assert.match(retryBtnBlock, /var\(--ag-accent-bg\)/, '.ag-om-aux-retry-btn must reference --ag-accent-bg');
  assert.match(retryBtnBlock, /var\(--ag-accent-fg\)/, '.ag-om-aux-retry-btn must reference --ag-accent-fg');
});
