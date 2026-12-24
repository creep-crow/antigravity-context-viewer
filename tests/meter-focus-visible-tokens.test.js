'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const STYLES_PATH = path.join(ROOT, 'src', 'renderer', 'styles.css');
const PACK_A_PATH = path.join(ROOT, 'src', 'renderer', 'fsp-proto', 'proto-pack-a.css');
const PACK_B_PATH = path.join(ROOT, 'src', 'renderer', 'fsp-proto', 'proto-pack-b.css');
const ASSEMBLE_PATH = path.join(ROOT, 'scripts', 'assemble-fsp-protos.js');
const BUILT_RENDERER_PATH = path.join(ROOT, 'lib', 'meter-renderer.js');

function hexToRgb(hex) {
  const clean = hex.replace(/^#/, '');
  assert.equal(clean.length, 6, `Expected 6-digit hex color, got ${hex}`);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

test('dark and light :host blocks define shared --ag-focus-ring-* tokens with >= 3:1 WCAG 1.4.11 contrast', () => {
  const css = fs.readFileSync(STYLES_PATH, 'utf8');

  const darkFocusMatch = css.match(
    /--ag-focus-ring-color:\s*var\(--ag-host-accent,\s*var\(--primary,\s*(#[0-9a-fA-F]{6})\)\);\s*--ag-focus-ring-width:\s*2px;\s*--ag-focus-ring-offset:\s*2px;\s*--ag-toolbar-border-focus:\s*var\(--ag-focus-ring-color\);/
  );
  assert.ok(darkFocusMatch, 'dark :host must define --ag-focus-ring-{color,width,offset} and wire --ag-toolbar-border-focus');
  const darkHex = darkFocusMatch[1];
  assert.ok(contrastRatio(darkHex, '#181818') >= 3.0, `dark focus ring ${darkHex} vs #181818 must be >= 3:1`);
  assert.ok(contrastRatio(darkHex, '#27272a') >= 3.0, `dark focus ring ${darkHex} vs #27272a must be >= 3:1`);

  const lightSectionIdx = css.indexOf(':host([data-theme="light"]:not([data-panel-tone="dark"])),\n    :host([data-panel-tone="light"]) {\n      --ag-toolbar-fg:');
  assert.ok(lightSectionIdx > 0, 'light :host token block must exist');
  const lightBlock = css.slice(lightSectionIdx, lightSectionIdx + 800);
  const lightFocusMatch = lightBlock.match(
    /--ag-focus-ring-color:\s*var\(--ag-host-accent,\s*var\(--primary,\s*(#[0-9a-fA-F]{6})\)\);\s*--ag-focus-ring-width:\s*2px;\s*--ag-focus-ring-offset:\s*2px;\s*--ag-toolbar-border-focus:\s*var\(--ag-focus-ring-color\);/
  );
  assert.ok(lightFocusMatch, 'light :host must define --ag-focus-ring-{color,width,offset} and wire --ag-toolbar-border-focus');
  const lightHex = lightFocusMatch[1];
  assert.ok(contrastRatio(lightHex, '#ffffff') >= 3.0, `light focus ring ${lightHex} vs #ffffff must be >= 3:1`);
  assert.ok(contrastRatio(lightHex, '#f4f4f5') >= 3.0, `light focus ring ${lightHex} vs #f4f4f5 must be >= 3:1`);

  assert.doesNotMatch(css, /--ag-toolbar-border-focus:\s*var\(--primary,\s*rgba\(128,\s*128,\s*128,\s*0\.45\)\)/);
  assert.doesNotMatch(css, /--ag-toolbar-border-focus:\s*rgba\(0,\s*0,\s*0,\s*0\.35\)/);
});

test('shared :focus-visible rule covers select, .ctx-model-select, .dock-aux-session-select, .cp-fmt-summary, and input[type="range"]', () => {
  const css = fs.readFileSync(STYLES_PATH, 'utf8');
  assert.match(
    css,
    /select:focus-visible,\s*\.ctx-model-select:focus-visible,\s*\.dock-aux-session-select:focus-visible,\s*\.cp-fmt-summary:focus-visible,\s*input\[type="range"\]:focus-visible\s*\{\s*outline:\s*var\(--ag-focus-ring-width,\s*2px\)\s+solid\s+var\(--ag-focus-ring-color\);\s*outline-offset:\s*var\(--ag-focus-ring-offset,\s*2px\);\s*\}/
  );
  assert.doesNotMatch(css, /input\[type="range"\]:focus-visible\s*\{\s*outline:\s*none;\s*\}/);
});

test('fullscreen panel input focus rules are mirrored across styles.css and fsp-proto packs and satisfy BANNED_PURPLE_RE', () => {
  const styles = fs.readFileSync(STYLES_PATH, 'utf8');
  const packA = fs.readFileSync(PACK_A_PATH, 'utf8');
  const packB = fs.readFileSync(PACK_B_PATH, 'utf8');
  const assembleSrc = fs.readFileSync(ASSEMBLE_PATH, 'utf8');

  const purpleReMatch = assembleSrc.match(/const BANNED_PURPLE_RE = (\/.+\/[a-z]*);/);
  assert.ok(purpleReMatch, 'BANNED_PURPLE_RE must exist in scripts/assemble-fsp-protos.js');
  const bannedPurpleRe = eval(purpleReMatch[1]);

  assert.equal(bannedPurpleRe.test(packA), false, 'proto-pack-a.css must not violate BANNED_PURPLE_RE');
  assert.equal(bannedPurpleRe.test(packB), false, 'proto-pack-b.css must not violate BANNED_PURPLE_RE');

  const fspBegin = styles.indexOf('/* === BEGIN FSP_PROTO_CSS === */');
  const fspEnd = styles.indexOf('/* === END FSP_PROTO_CSS === */');
  assert.ok(fspBegin > 0 && fspEnd > fspBegin, 'FSP_PROTO_CSS block must exist in styles.css');
  const fspBlock = styles.slice(fspBegin, fspEnd);
  assert.equal(bannedPurpleRe.test(fspBlock), false, 'FSP_PROTO_CSS block in styles.css must not violate BANNED_PURPLE_RE');

  for (const [name, src] of [['styles.css', styles], ['proto-pack-a.css', packA]]) {
    assert.match(
      src,
      /#fsp-root input:not\(\[type="checkbox"\]\):focus:not\(:focus-visible\)/,
      `${name} must only suppress non-focus-visible pointer focus on #fsp-root inputs`
    );
    assert.doesNotMatch(
      src,
      /#fsp-root input:not\(\[type="checkbox"\]\):focus-visible/,
      `${name} must not suppress :focus-visible on standalone #fsp-root inputs`
    );
    assert.match(
      src,
      /#fsp-pbar \.fsp-padd-inline:has\(input:focus-visible\),\s*\.fsp-pbar \.fsp-padd-inline:has\(input:focus-visible\)\s*\{\s*outline:\s*2px solid var\(--fsp-ink\);\s*outline-offset:\s*-1px;\s*\}/,
      `${name} must highlight .fsp-padd-inline with 2px var(--fsp-ink) on :has(input:focus-visible)`
    );
  }

  for (const [name, src] of [['styles.css', styles], ['proto-pack-b.css', packB]]) {
    assert.match(
      src,
      /#fsp-card-execution-trace \.srch:has\(input:focus-visible\)\s*\{\s*outline:\s*2px solid var\(--fsp-ink,\s*var\(--ink\)\);\s*outline-offset:\s*1px;\s*\}/,
      `${name} must highlight #fsp-card-execution-trace .srch with 2px var(--fsp-ink) on :has(input:focus-visible)`
    );
  }

  assert.doesNotMatch(styles, /\.fsp-root input:not\(\[type="checkbox"\]\):focus-visible\s*\{\s*outline:\s*none/);

  // Verify built renderer bundle includes the new tokens and shared :focus-visible rule
  const built = fs.readFileSync(BUILT_RENDERER_PATH, 'utf8');
  assert.ok(built.includes('--ag-focus-ring-color'), 'lib/meter-renderer.js must contain --ag-focus-ring-color');
  assert.ok(built.includes('.cp-fmt-summary:focus-visible'), 'lib/meter-renderer.js must contain .cp-fmt-summary:focus-visible');
});
