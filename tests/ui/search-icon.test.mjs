/*
 * REG-SEARCH-ICON: on a phone the search field is a 40px button that hides its
 * overflow. After one search it stayed scrolled by 32px, and the magnifier was
 * out of sight until a reload. The handler itself runs here on a small stand-in.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../../js/ui/product-base.js', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('  const showGlyph = '), source.indexOf("  let dropdownItems = [];"));

function field() {
  const events = {}, input = {};
  const form = { scrollLeft:32, contains:(node) => node === input, addEventListener:(name, run) => { events[name] = run; } };
  const document = { activeElement:input };
  new Function('form', 'document', 'setTimeout', body)(form, document, (run) => run());
  return { events, form, document };
}

test('the magnifier comes back when the search field is left', () => {
  const { events, form, document } = field();
  events.scroll();
  assert.equal(form.scrollLeft, 32, 'the text may scroll while it is being typed');
  document.activeElement = null;
  events.focusout();
  assert.equal(form.scrollLeft, 0);
  form.scrollLeft = 32;
  events.scroll();
  assert.equal(form.scrollLeft, 0, 'a late scroll of the browser is undone as well');
});
