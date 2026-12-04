import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const viewerJs = fs.readFileSync(new URL('../js/viewer.js', import.meta.url), 'utf8');
const panelsBaseJs = fs.readFileSync(new URL('../js/panels-base.js', import.meta.url), 'utf8');
const productBaseJs = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
const primitivesJs = fs.readFileSync(new URL('../js/ui/primitives.js', import.meta.url), 'utf8');
const componentsCss = fs.readFileSync(new URL('../css/components.css', import.meta.url), 'utf8');

test('js/viewer.js suppresses trailing synthesized click after touch long-press', () => {
  assert.match(viewerJs, /let swallowTrailingClick = false;/);
  assert.match(viewerJs, /swallowTrailingClick = true;/);
  assert.match(viewerJs, /document\.addEventListener\('click',\s*swallowClick,\s*docOpts\)/);
  assert.match(viewerJs, /document\.addEventListener\('pointerdown',\s*clearTrailing,\s*docPassiveOpts\)/);
});

test('js/panels-base.js renderDetail exposes Rename, Bookmark, and ARM64 quick patches for touch users', () => {
  const detailMatch = panelsBaseJs.match(/function renderDetail\([\s\S]*?\nfunction prevRow\(/);
  assert.ok(detailMatch, 'renderDetail must exist in js/panels-base.js');
  const body = detailMatch[0];
  assert.match(body, /showRename\(app,\s*functionStartOf\(app,\s*d\.address\)\)/);
  assert.match(body, /app\.bookmarks\.toggle\?\.\(d\.address/);
  assert.match(body, /quickPatchAt\(app,\s*d\.address,\s*'invert',\s*insnObj\)/);
  assert.match(body, /quickPatchAt\(app,\s*d\.address,\s*'nop',\s*insnObj\)/);
});

test('js/ui/product-base.js supports touch long-press on Back and Forward history buttons and cleans up listeners', () => {
  assert.match(productBaseJs, /const bindHistoryMenuTriggers = \(btn, direction\) => \{/);
  assert.match(productBaseJs, /bindHistoryMenuTriggers\(backBtn,\s*-1\);/);
  assert.match(productBaseJs, /bindHistoryMenuTriggers\(forwardBtn,\s*1\);/);
  assert.match(productBaseJs, /historyMenuAc\?\.abort\?\.\(\);/);
});

test('css/components.css and js/ui/primitives.js provide horizontal tab scroll cue', () => {
  assert.match(
    componentsCss,
    /\.product-ui-ready\s+\.ui-tabs,\s*\.product-ui-ready\s+\.ui-scope-tabs\s*\{\s*scroll-snap-type:\s*x\s+proximity;\s*scroll-padding-inline:\s*24px;\s*\}/,
  );
  assert.match(componentsCss, /calc\(100% - 48px\),\s*transparent/);
  const stripMatch = primitivesJs.match(/export function scrollStrip\([\s\S]*?\n\}/);
  assert.ok(stripMatch, 'scrollStrip must exist in js/ui/primitives.js');
  assert.match(stripMatch[0], /root\.addEventListener\('scroll',\s*update,\s*\{\s*passive:\s*true\s*\}\);\s*update\(\);/);
});
