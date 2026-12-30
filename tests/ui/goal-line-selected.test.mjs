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

test('a tapped line keeps the solid background that its white text needs', () => {
  const css = read('css/native.css');
  const phone = css.indexOf('.app .ui-pseudocode-line.selected { background: var(--nt-select); color: var(--nt-select-text); }');
  assert.ok(phone > 0);
  assert.match(css.slice(phone, phone + 600), /\.product-ui-ready \.app \.ui-pseudocode-line\.selected\[role="button"\]:hover \{ background: var\(--nt-select\); \}/);
});
