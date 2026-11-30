import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  formatCleanViewLines,
  formatCleanViewText,
  elideDeadStackSpills,
  foldCalleeSavedStackSpills,
} from '../../js/decompiler/clean-view.js';
import {
  decodeCString,
  cStringLiteral,
  literalAddresses,
  stringRegionFor,
  loadStringLiterals,
  stringLookup,
} from '../../js/decompiler/string-literals.js';
import { explainDecompiledLine, withLineNotes } from '../../js/decompiler/line-notes.js';
import { eliminateAvoidableGotos } from '../../js/decompiler/goto-closure.js';

test('string-literals: decodeCString handles ASCII fast path, UTF-8 multibyte, and control-byte rejection', () => {
  const enc = new TextEncoder();
  const z = (s) => {
    const b = enc.encode(s);
    const out = new Uint8Array(b.length + 1);
    out.set(b);
    return out;
  };
  assert.equal(decodeCString(z('hello %d\n\t')), 'hello %d\n\t');
  assert.equal(decodeCString(z('テスト文字列')), 'テスト文字列');
  assert.equal(decodeCString(z('---...!!!')), null);
  assert.equal(decodeCString(new Uint8Array([0x41, 0x01, 0x42, 0x00])), null);
  assert.equal(decodeCString(new Uint8Array([0x41, 0x7f, 0x00])), null);
  assert.equal(decodeCString(new Uint8Array([0x41, 0x42])), null);
});

test('string-literals: cStringLiteral fast path and escape path match C spelling', () => {
  assert.equal(cStringLiteral('plain text 123'), '"plain text 123"');
  assert.equal(cStringLiteral('a\\b"c\nd\re\tf'), '"a\\\\b\\"c\\nd\\re\\tf"');
});

test('string-literals: stringRegionFor binary search (non-overlapping), overlap fallback, and array mutation safety', () => {
  const regions = [
    { vmAddr: 0x4000n, size: 0x1000n, fileOffset: 0x400n, exec: false, write: false },
    { vmAddr: 0x1000n, size: 0x1000n, fileOffset: 0x100n, exec: false, write: false },
    { vmAddr: 0x2000n, size: 0x1000n, fileOffset: 0x200n, exec: true, write: false }, // exec -> ignored
    { vmAddr: 0x3000n, size: 0x1000n, fileOffset: 0x300n, exec: false, write: true }, // write -> ignored
  ];
  assert.deepEqual(stringRegionFor(regions, 0x1500n), { start: 0x1000n, size: 0x1000n, off: 0x100n });
  assert.deepEqual(stringRegionFor(regions, 0x4fffn), { start: 0x4000n, size: 0x1000n, off: 0x400n });
  assert.equal(stringRegionFor(regions, 0x2500n), null);
  assert.equal(stringRegionFor(regions, 0x3500n), null);
  assert.equal(stringRegionFor(regions, 0x5000n), null);

  // Mutating the array invalidates cached length and sees the new region.
  regions.push({ vmAddr: 0x6000n, size: 0x200n, fileOffset: 0x600n, exec: false, write: false });
  assert.deepEqual(stringRegionFor(regions, 0x6100n), { start: 0x6000n, size: 0x200n, off: 0x600n });

  // Overlapping regions preserve first-match order.
  const overlapping = [
    { vmAddr: 0x1000n, size: 0x2000n, fileOffset: 0x100n, exec: false, write: false },
    { vmAddr: 0x1800n, size: 0x1000n, fileOffset: 0x999n, exec: false, write: false },
  ];
  assert.deepEqual(stringRegionFor(overlapping, 0x1900n), { start: 0x1000n, size: 0x2000n, off: 0x100n });
});

test('string-literals: stringLookup bounded cache remains accurate across >1000 distinct queries', () => {
  const map = new Map();
  for (let i = 0; i < 1200; i++) {
    map.set(BigInt(0x10000 + i * 8), `str_${i}`);
  }
  const lookup = stringLookup(map);
  assert.equal(typeof lookup, 'function');
  for (let i = 0; i < 1200; i++) {
    const hex = (0x10000 + i * 8).toString(16);
    assert.equal(lookup(`0x${hex}ULL`), `str_${i}`);
    assert.equal(lookup(`&global_${hex}`), `str_${i}`);
    assert.equal(lookup(BigInt(0x10000 + i * 8)), `str_${i}`);
  }
  assert.equal(lookup('not_an_addr'), null);
});

test('line-notes: fast stripComment preserves // inside string literals and self-op avoids dynamic RegExp', () => {
  const urlNote = explainDecompiledLine('printf("https://example.com/a//b"); // trailing comment');
  assert.ok(urlNote && urlNote.en.includes('printf'));

  const addSelf = explainDecompiledLine('x0 = x0 + 8;');
  assert.equal(addSelf?.en, 'add 8 to x0');

  const shlSelf = explainDecompiledLine('v_1 = v_1 << 3;');
  assert.equal(shlSelf?.en, 'shift v_1 left by 3');

  const strMap = new Map([[0x4000n, 'hello world']]);
  const withStr = explainDecompiledLine('puts((const char *)0x4000ULL);', { stringAt: stringLookup(strMap) });
  assert.ok(withStr?.en.includes('"hello world"'));
});

test('clean-view: Apple/Swift fast-path tracks multi-line block comments and labels accurately', () => {
  const input = [
    'int foo(void *x) {',
    '  /* start comment',
    '  objc_release(x);',
    '  end comment */',
    '  int a = 1;',
    '  objc_release(x);',
    '  return a;',
    '}',
  ];
  const res = formatCleanViewLines(input);
  // The objc_release inside block comment must remain; the real one must be elided.
  assert.equal(res.stats.arcLinesRemoved, 1);
  assert.ok(res.lines.some((l) => l.includes('/* start comment')));
  assert.ok(res.lines.some((l) => l.includes('objc_release(x);')));
  assert.ok(res.lines.some((l) => l.includes('[ARC/Swift: folded 1 retain/release ops')));
});

test('clean-view: bounded SSA regex cache handles >300 distinct local_mXXXX variables cleanly', () => {
  const lines = ['void f(void) {'];
  for (let i = 0; i < 320; i++) {
    const hex = i.toString(16);
    lines.push(`  uint64_t local_m${hex};`);
  }
  lines.push('  uint64_t local_x19;');
  lines.push('  local_m0 = local_x19;');
  lines.push('  local_x19 = local_m0;');
  lines.push('  return;');
  lines.push('}');
  const res = foldCalleeSavedStackSpills(lines);
  assert.equal(res.stats.calleeSavedSpillsFolded, 2);
});

test('goto-closure: fast exit on goto/label-free function returns identical object and ignores braces in strings', () => {
  const plainLines = [
    { kind: 'sig', indent: 0, text: 'int f(int a) {' },
    { kind: 'stmt', indent: 1, text: 'puts("{ not a brace }"); // }' },
    { kind: 'stmt', indent: 1, text: 'return a + 1;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const input = { lines: plainLines, ir: { blocks: [], loops: [] }, semantic: true };
  const stats = {};
  const out = eliminateAvoidableGotos(input, {}, stats);
  assert.equal(out, input);
  assert.equal(stats.scanSteps, plainLines.length);

  // Guard block containing braces inside string literals must still balance and fold.
  const guarded = {
    lines: [
      { kind: 'sig', indent: 0, text: 'int g(int a) {' },
      { kind: 'stmt', indent: 1, text: 'if (a == 0) goto loc_100;' },
      { kind: 'stmt', indent: 1, text: 'puts("{{{ unbalanced in string");' },
      { kind: 'label', indent: 0, text: 'loc_100:' },
      { kind: 'stmt', indent: 1, text: 'return a;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ],
    ir: { blocks: [], loops: [] },
    semantic: true,
    warnings: ['1 control-flow edge(s) remain explicit because a safe source structure was not proven.'],
  };
  const gStats = {};
  const gOut = eliminateAvoidableGotos(guarded, {}, gStats);
  assert.equal(gStats.guardBlocks, 1);
  assert.equal(gOut.warnings.length, 0);
});

test('scalability: 2000-line function completes all 4 presentation/closure modules well within budget', async () => {
  const lines = [{ kind: 'sig', indent: 0, text: 'int big(int a) {' }];
  for (let i = 0; i < 1997; i++) {
    lines.push({ kind: 'stmt', indent: 1, text: `v${i % 16} = v${(i + 1) % 16} + ${i};` });
  }
  lines.push({ kind: 'stmt', indent: 1, text: 'return a;' });
  lines.push({ kind: 'ctrl', indent: 0, text: '}' });

  const t0 = performance.now();
  const cv = formatCleanViewLines(lines);
  const ln = withLineNotes(cv.lines, 'ja');
  const addrs = literalAddresses(cv.lines);
  const gc = eliminateAvoidableGotos({ lines: cv.lines, ir: { blocks: [], loops: [] }, semantic: true });
  const elapsedMs = performance.now() - t0;

  assert.equal(cv.lines.length, lines.length);
  assert.equal(ln.length, lines.length);
  assert.equal(addrs.length, 0);
  assert.equal(gc.lines.length, lines.length);
  assert.ok(elapsedMs < 2000, `2000-line pipeline took ${elapsedMs.toFixed(1)}ms`);

  // Also check loadStringLiterals on empty address set is near-instant.
  const loaded = await loadStringLiterals(new Uint8Array(64), [], cv.lines);
  assert.equal(loaded.size, 0);

  // Smoke check formatCleanViewText and elideDeadStackSpills
  const txt = formatCleanViewText('int f(void) {\n  int var_1;\n  var_1 = 42;\n  return 0;\n}');
  assert.equal(txt.stats.deadSpillsElided, 1);
  assert.equal(elideDeadStackSpills(['int x = 1;']).stats.deadSpillsElided, 0);
});
