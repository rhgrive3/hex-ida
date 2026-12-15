// REG-UI-ADDRBAR-OVERFLOW: on a 375px phone the code view's address bar
// (0x002101A8 ☆ .text Xrefs Patch Find bytes) cut the last pill to "Find by"
// with no sign that the bar scrolls sideways. Expected: while controls are
// hidden past the right edge the bar is marked data-overflow-end="true" and
// its right edge fades; when everything fits, or once scrolled to the end, it
// is "false" and nothing fades. The horizontal-scroll design (A1-b) is kept.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { addrbarHidesContentAtEnd } from '../js/ui/product-base.js';

test('REG-UI-ADDRBAR-OVERFLOW: hidden-end predicate', () => {
  // Values measured in Chromium for prog.elf at iPhone SE width.
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 320, scrollWidth: 416, scrollLeft: 0 }), true);
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 320, scrollWidth: 416, scrollLeft: 96 }), false);
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 320, scrollWidth: 416, scrollLeft: 95.5 }), false, 'sub-pixel remainder is not hidden content');
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 1366, scrollWidth: 1366, scrollLeft: 0 }), false);
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 0, scrollWidth: 416, scrollLeft: 0 }), false, 'a hidden bar is not marked');
  assert.equal(addrbarHidesContentAtEnd(null), false);
});

test('REG-UI-ADDRBAR-OVERFLOW: wiring and CSS fade', () => {
  const src = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(src, /addrbar\.dataset\.overflowEnd = addrbarHidesContentAtEnd\(addrbar\)/);
  assert.match(src, /addrbar\.addEventListener\?\.\('scroll', syncAddrbarOverflow/);
  assert.match(src, /detachFns\.push\(\(\) => addrbar\.removeEventListener\?\.\('scroll', syncAddrbarOverflow\)\)/);
  const css = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.addrbar\[data-overflow-end="true"\] \{[^}]*mask-image: linear-gradient\(to right, #000 calc\(100% - 36px\), transparent\);/);
  // A1-b: the bar still scrolls horizontally.
  assert.match(css, /\.addrbar\s*\{[^}]*overflow-x:\s*auto;/);
});
