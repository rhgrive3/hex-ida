import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const mobileCss = fs.readFileSync(path.join(ROOT, 'css/mobile.css'), 'utf8');
const componentsCss = fs.readFileSync(path.join(ROOT, 'css/components.css'), 'utf8');
const tokensCss = fs.readFileSync(path.join(ROOT, 'css/tokens.css'), 'utf8');
const panelCss = fs.readFileSync(path.join(ROOT, 'css/ai/panel.css'), 'utf8');

function parseTokenNum(css, name) {
  const m = css.match(new RegExp(`${name}\\s*:\\s*(\\d+)`));
  return m ? Number(m[1]) : NaN;
}

function relLum(hex) {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(full.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relLum(hexA);
  const l2 = relLum(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('R4-T1-01: full-screen mobile AI panel stays below sheets and backdrops', () => {
  // css/mobile.css must not promote .ai-panel[data-layout="full"] to --ui-z-sheet (70),
  // which would paint on top of #overlays .sheet due to later DOM order.
  assert.doesNotMatch(
    mobileCss,
    /\.ai-panel\[data-layout="full"\][^}]*z-index\s*:\s*var\(--ui-z-(?:sheet|backdrop|popover|dialog|toast)\)/,
  );

  // .ai-panel keeps --ui-z-inspector, strictly between sticky chrome and sheet/backdrop overlays.
  assert.match(panelCss, /\.ai-panel\s*\{[^}]*z-index\s*:\s*var\(--ui-z-inspector\)/);
  const zSticky = parseTokenNum(tokensCss, '--ui-z-sticky');
  const zInspector = parseTokenNum(tokensCss, '--ui-z-inspector');
  const zBackdrop = parseTokenNum(tokensCss, '--ui-z-backdrop');
  const zSheet = parseTokenNum(tokensCss, '--ui-z-sheet');
  assert.ok(zSticky < zInspector, `expected sticky (${zSticky}) < inspector (${zInspector})`);
  assert.ok(zInspector < zBackdrop, `expected inspector (${zInspector}) < backdrop (${zBackdrop})`);
  assert.ok(zBackdrop < zSheet, `expected backdrop (${zBackdrop}) < sheet (${zSheet})`);
});

test('R4-T1-02: class-tree source badges have accessible dark-mode contrast overrides', () => {
  const darkSurface2Match = tokensCss.match(/:root\[data-theme="dark"\][\s\S]*?--ui-surface-2\s*:\s*(#[0-9a-fA-F]{3,6})/);
  assert.ok(darkSurface2Match, 'dark --ui-surface-2 token must exist');
  const darkSurface2 = darkSurface2Match[1];

  // Both explicit dark theme and system prefers-color-scheme: dark must override both badge rules.
  const cxxExplicit = componentsCss.match(/:root\[data-theme="dark"\]\s+\.class-tree-src-cxx-rtti\s*\{[^}]*color\s*:\s*(#[0-9a-fA-F]{3,6})/);
  const objcExplicit = componentsCss.match(/:root\[data-theme="dark"\]\s+\.class-tree-src-objc,\s*:root\[data-theme="dark"\]\s+\.class-tree-src-swift\s*\{[^}]*color\s*:\s*(#[0-9a-fA-F]{3,6})/);
  assert.ok(cxxExplicit, 'explicit dark-mode override for .class-tree-src-cxx-rtti must exist');
  assert.ok(objcExplicit, 'explicit dark-mode override for .class-tree-src-objc/.class-tree-src-swift must exist');

  assert.match(
    componentsCss,
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?:root:not\(\[data-theme="light"\]\)\s+\.class-tree-src-cxx-rtti\s*\{[^}]*color\s*:\s*#[0-9a-fA-F]{3,6}/,
  );
  assert.match(
    componentsCss,
    /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?:root:not\(\[data-theme="light"\]\)\s+\.class-tree-src-objc,\s*:root:not\(\[data-theme="light"\]\)\s+\.class-tree-src-swift\s*\{[^}]*color\s*:\s*#[0-9a-fA-F]{3,6}/,
  );

  // Verify WCAG AA (>= 4.5:1) contrast on dark --ui-surface-2 background.
  const cxxContrast = contrastRatio(cxxExplicit[1], darkSurface2);
  const objcContrast = contrastRatio(objcExplicit[1], darkSurface2);
  assert.ok(cxxContrast >= 4.5, `expected cxx-rtti dark contrast >= 4.5, got ${cxxContrast.toFixed(2)}`);
  assert.ok(objcContrast >= 4.5, `expected objc/swift dark contrast >= 4.5, got ${objcContrast.toFixed(2)}`);
});

test('modified stylesheets maintain balanced braces', () => {
  for (const [name, content] of [['css/mobile.css', mobileCss], ['css/components.css', componentsCss]]) {
    let depth = 0;
    for (const ch of content) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      assert.ok(depth >= 0, `${name} has stray closing brace`);
    }
    assert.equal(depth, 0, `${name} has unclosed brace`);
  }
});
