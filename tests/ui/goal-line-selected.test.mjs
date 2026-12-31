/*
 * REG-GOAL-LINE-SELECTED: on a phone the selected line has white text. The line
 * a question leads to had an inline pale-orange background that covered the one
 * of the selection: white on #fef1de, contrast 1.1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

test('the mark of a goal line never paints over the selection', () => {
  const highlight = read('js/ui/product-base.js').match(/const applyGoalLineHighlight = [\s\S]*?\n  \};/)[0];
  assert.doesNotMatch(highlight, /\.style\b/, 'an inline style beats every rule of the selected line');
  for (const [, selector, body] of read('css/components.css').matchAll(/^([^{}\n]*hex-goal-highlight[^{}\n]*)\{([^}]*)\}/gm)) {
    if (/background/.test(body)) assert.match(selector, /:not\(\.selected\)/, selector);
  }
});

test('a tapped line keeps the background that its text needs, under the finger too', () => {
  // The text keeps its own colours on every width, so the mark is a tint. The
  // measured contrast of a tapped line: tests/ui/phone-mode-switch.browser.mjs.
  const [, selector, body] = read('css/screens/function.css').match(/([^{}]*\.ui-asm-row\)\.selected\.selected,[^{}]*)\{([^}]*)\}/);
  assert.match(selector, /\.app \.ui-pseudocode-line\.selected\[role="button"\]:hover\s*$/);
  assert.match(body, /background: color-mix\(in srgb, var\(--nt-tint\) 16%, transparent\);/);
  for (const file of ['css/native.css', 'css/components.css', 'css/theme.css', 'css/mobile.css', 'css/screens/function.css']) {
    for (const [, rule, value] of read(file).matchAll(/([^{}]*\.ui-pseudocode-line[^{}]*\.selected[^{}]*)\{([^}]*)\}/g)) {
      assert.doesNotMatch(value, /--nt-select\b|--nt-select-text/, `${file}: ${rule.trim()}`);
    }
  }
});
