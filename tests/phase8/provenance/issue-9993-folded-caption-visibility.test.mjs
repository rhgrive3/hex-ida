import assert from 'node:assert/strict';
import test from 'node:test';
import { refineAppleSwiftDecompile } from '../../../js/decompiler/apple-arc-swift-pass.js';

// Only compare presentation of hand-written lines. Never run their contents.
function display(text, options = {}) {
  return refineAppleSwiftDecompile(text, {
    _engine: 'js', rewriteObjcStubs: false, demangleCalls: false,
    annotateSwiftAbi: false, emitSummary: false, ...options,
  });
}
function check(line, fold) {
  const source = ['Title', '  ' + line, 'End'].join('\n');
  const result = display(source);
  assert.equal(result.code, fold ? 'Title\nEnd' : source, line);
  assert.equal(result.stats.arcLinesRemoved, Number(fold), line);
  assert.equal(result.stats.arcOpsFolded, Number(fold), line);
}

test('#9993 B235 simple type labels with grouped text can still be folded', () => {
  for (const name of ['unsigned long', 'const char *', 'id', '__int64', 'uint32_t', 'size_t']) {
    check('objc_release((' + name + ') (item));', true);
    check('swift_release((' + name + ')(item));', true);
  }
});

test('#9993 B235 an indexed selection followed by parentheses keeps its entire line', () => {
  for (const gap of ['', ' ', '\t']) {
    check('objc_release(menu[i]' + gap + '(item));', false);
    check('swift_release(menu[i]' + gap + '(item));', false);
    check('objc_storeStrong(&menu[i]' + gap + '(item), nil);', false);
  }
});

test('#9993 B235 parentheses around a meaningful name are not a type label', () => {
  for (const arg of ['(choose)(item)', '(*choose) (item)', '((choose))(item)', '(menu.pick)(item)', '(menu[i])(item)']) {
    check('objc_release(' + arg + ');', false);
  }
});

test('#9993 B235 do not infer a type from the spelling of an unknown name alone', () => {
  for (const name of ['interest', 'uintLabel', 'select_t']) {
    check('objc_release((' + name + ')(item));', false);
  }
});

test('#9993 B235 side effects, disabled folding and surrounding text stay visible', () => {
  for (const arg of ['choose(item)', 'item++', 'item = other', '(int)(next())', '(id)(item++)']) {
    check('objc_release(' + arg + ');', false);
  }
  const visible = 'Header\n  objc_release((id)(item));\nEnd';
  assert.equal(display(visible, {foldArcNoise:false}).code, visible);
  const context = 'if (enabled)\n  objc_release((id)(item));\n// objc_release(item);';
  assert.equal(display(context).code, context);
  check('objc_release(menu[i]);', true);
  check('objc_release((id)(menu[i]));', true);
});

test('#9993 B235 keep a label, indentation and an accurate summary when one adjacent line is hidden', () => {
  const input = ['Header', '  objc_release((id)(item));', '  objc_release(menu[i](item));', 'Tail:', '  swift_release((id)(item));', '}'];
  const result = display(input.join('\n'), { emitSummary: true });
  assert.deepEqual(result.code.split('\n'), [
    'Header', input[2], 'Tail:', '  ;', '  /* [ARC/Swift: folded 2 retain/release ops (1 lines elided)] */', '}',
  ]);
  assert.equal(result.stats.arcLinesRemoved, 1);
  assert.equal(result.stats.arcOpsFolded, 2);
});

test('#9993 B235 whitespace between the selector and the grouped text cannot hide a meaningful line', () => {
  for (const gap of ['\r', '\v', '\f', '\u00a0', '\u3000', ' \t\u2003 ', '/* note */']) {
    check('objc_release((choose)' + gap + '(item));', false);
    check('swift_release(menu[i]' + gap + '(item));', false);
    check('objc_storeStrong(&menu[i]' + gap + '(item), nil);', false);
    check('objc_release((id)' + gap + '(menu[i]));', true);
  }
});
