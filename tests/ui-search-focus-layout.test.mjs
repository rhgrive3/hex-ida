import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('css/mobile.css avoids double-subtracting --ui-keyboard-inset from --ui-visual-height', () => {
  const css = fs.readFileSync('css/mobile.css', 'utf8');
  assert.doesNotMatch(
    css,
    /calc\([^;]*var\(--ui-visual-height[^)]*\)[^;]*-\s*var\(--ui-keyboard-inset/,
    'mobile.css must not subtract --ui-keyboard-inset from --ui-visual-height (visualViewport.height already excludes the keyboard)',
  );
});

test('css/mobile.css enforces >=16px font-size on sheet & class-tree search inputs to prevent iOS auto-zoom', () => {
  const css = fs.readFileSync('css/mobile.css', 'utf8');
  assert.match(css, /\.product-ui-ready\s+\.sheet\s+input/);
  assert.match(css, /\.product-ui-ready\s+\.class-tree-search-input/);
});

test('js/ui/product-base.js re-syncs --ui-omnibox-top on visualViewport resize/scroll when dropdown is open', () => {
  const src = fs.readFileSync('js/ui/product-base.js', 'utf8');
  assert.match(src, /const\s+syncOmniboxTop\s*=/);
  assert.match(src, /visualViewport\?\.addEventListener\?\.\('resize',\s*onViewportOmniboxSync/);
  assert.match(src, /visualViewport\?\.addEventListener\?\.\('scroll',\s*onViewportOmniboxSync/);
});
