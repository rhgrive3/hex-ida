// Inert caption fixtures only. Compile just the display pass, not a checked-in blob:
// clang++ --target=wasm32 -std=c++20 -Os -nostdlib -fno-exceptions -fno-rtti -mbulk-memory -Wl,--no-entry -Wl,--allow-undefined -Wl,--export=__heap_base -Icpp/include cpp/src/decompiler/clean_view_wasm.cpp -o /tmp/captions.wasm
// node docs/audit/repro-pr-9993-clean-captions.mjs /tmp/captions.wasm
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { demangleSymbol, detectMangleKind } from '../../js/analysis/types/core/symbol-demangler.js';
import { elideDeadStackSpills, foldCalleeSavedStackSpills } from '../../js/decompiler/clean-view.js';
import { refineAppleSwiftDecompile } from '../../js/decompiler/apple-arc-swift-pass.js';

// Supply only the imported allocator and symbol names. The production bridge
// serializes the rows, and the newly built C++ pass produces all native captions.
globalThis.__HEX_ENGINE_WASM_BYTES__ = readFileSync(new URL('../../wasm/hex_engine.wasm', import.meta.url));
const encoder = new TextEncoder(), decoder = new TextDecoder();
const text = (p, n) => decoder.decode(new Uint8Array(wasm.memory.buffer, p, n));
function alloc(n) {
  const p = cursor;
  cursor += (n + 7) & ~7;
  assert.ok(cursor <= wasm.memory.buffer.byteLength);
  return p;
}
const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(process.argv[2])), { env: {
  hex_engine_scratch_alloc: alloc,
  hex_demangle_in_buf_ptr: () => input, hex_demangle_in_buf_cap: () => 2048,
  hex_demangle_out_buf_ptr: () => output, hex_demangle_out_buf_cap: () => 8192,
  hex_demangle_out_len_ptr: () => length,
  hex_demangle_detect_kind: (p, n) => detectMangleKind(text(p, n)),
  hex_demangle_symbol(p, n, out, cap, len) {
    const label = demangleSymbol(text(p, n));
    if (!label) return 1;
    const bytes = encoder.encode(label);
    assert.ok(bytes.length < cap);
    new Uint8Array(wasm.memory.buffer, out, bytes.length).set(bytes);
    new DataView(wasm.memory.buffer).setUint32(len, bytes.length, true);
    return 0;
  },
} }).exports;
wasm.memory.grow(128);
let cursor = wasm.__heap_base.value;
const input = alloc(2048), output = alloc(8192), length = alloc(4), base = cursor;
const fixture = { ...wasm, hex_engine_scratch_alloc: alloc, hex_engine_scratch_reset() { cursor = base; } };
const bridge = new URL('../../js/decompiler/clean-view-wasm-bridge.js?caption-check', import.meta.url);
const hooks = registerHooks({
  resolve(name, ctx, next) {
    if (ctx.parentURL === bridge.href && name === './ida-stages-wasm-bridge.js') {
      return { shortCircuit: true, url: 'data:text/javascript,export const getWasmExports=(_a,_b,o)=>o.fixture;' };
    }
    return next(name, ctx);
  },
});
const cv = await import(bridge).finally(() => hooks.deregister());
const js = { _engine: 'js' };
let checks = 0;
function check(lines, flags, expected, stats = {}) {
  let reference;
  if (flags & cv.HEX_CV_FLAG_ELIDE_DEAD_SPILLS) reference = elideDeadStackSpills(lines, js);
  else if (flags & cv.HEX_CV_FLAG_FOLD_CALLEE_SAVED) reference = foldCalleeSavedStackSpills(lines, js);
  else {
    const result = refineAppleSwiftDecompile(lines.join('\n'), {
      ...js, emitSummary: false, rewriteObjcStubs: false, annotateSwiftAbi: false,
      demangleCalls: Boolean(flags & cv.HEX_CV_FLAG_APPLE_DEMANGLE),
      foldArcNoise: Boolean(flags & cv.HEX_CV_FLAG_APPLE_FOLD_ARC),
    });
    reference = { lines: result.code.split('\n'), stats: result.stats };
  }
  const actual = cv.runCleanViewWasm(lines, flags, null, { fixture });
  assert.ok(actual, 'no JS fallback');
  assert.deepEqual(reference.lines, expected);
  assert.deepEqual(actual.lines, expected);
  for (const [key, count] of Object.entries(stats)) {
    assert.equal(reference.stats[key], count, key);
    assert.equal(actual.stats[key], count, key);
  }
  checks++;
}
const dead = cv.HEX_CV_FLAG_ELIDE_DEAD_SPILLS, fold = cv.HEX_CV_FLAG_FOLD_CALLEE_SAVED;
const apple = cv.HEX_CV_FLAG_REFINE_APPLE_SWIFT | cv.HEX_CV_FLAG_APPLE_NO_SUMMARY;
for (const [note, empty] of [['/* first */ // next', true], ['/* first */ /* next */', true],
    ['/* first */ view(); /* next */', false], ['/* open', false], ['// example', true], ['/* one */\v/* next */', false]]) {
  const rows = ['End:', note, '}'];
  check(rows, dead, empty ? ['End:', '  ;', note, '}'] : rows);
  const objects = rows.map((text, row) => ({ text, row, indent: 2, kind: 'stmt', note: '見出し' }));
  const blank = { kind: 'stmt', indent: 3, text: ';', row: null, addr: null, note: null, _origIdx: -1 };
  check(objects, dead | cv.HEX_CV_FLAG_USES_LINE_OBJECTS, empty ? [objects[0], blank, ...objects.slice(1)] : objects);
}
for (const header of ['case 1:', 'default:', 'exit :']) {
  check([header, '}'], dead, [header, '  ;', '}']);
}
function checkCastNames(pure, names, foldRows = pure) {
  for (const name of names) {
    const arg = '(' + name + ')(item)';
    const rows = ['Title', 'int var_a;', 'var_a = ' + arg + ';', 'End'];
    check(rows, dead, foldRows ? ['Title', 'End'] : rows, { deadSpillsElided: +foldRows, deadDeclsElided: +foldRows });
    const arc = ['Title', 'objc_release(' + arg + ');', 'End'];
    check(arc, apple | cv.HEX_CV_FLAG_APPLE_FOLD_ARC, pure ? ['Title', 'End'] : arc, { arcLinesRemoved: +pure });
  }
}
checkCastNames(true, ['unsigned long', 'int', 'uint32_t', 'const Item *const', 'Item const *', 'struct Widget *', '__int64', 'id']);
checkCastNames(false, ['choose', 'interest', 'uintLabel', 'select_t', '*choose', '(choose)', 'menu[i]', 'menu.pick']);
for (const gap of [' ', '\t', '\r', '\v', '\f']) {
  const rows = ['Title', 'var_a = (choose)' + gap + '(item);', 'End'];
  check(rows, dead, rows, { deadSpillsElided: 0 });
}
const names = Array.from({ length: 257 }, (_, i) => 'var_' + i);
const dense = ['var_0 = item;', 'var_256 = item;', 'view(' + names.join(', ') + ');', 'var_unused = item;'];
check(dense, dead, dense.slice(0, -1), { deadSpillsElided: 1 });
const macro = ['#define CAPTION ' + String.fromCharCode(92) + '  ', 'var_a = item;', 'var_b = item;'];
check(macro, dead, macro.slice(0, -1), { deadSpillsElided: 1 });
const save = '  *(uint64 *)((uintptr_t)(sp) + 0x10) = x19;';
const restore = '  x19 = *(uint64 *)((uintptr_t)(sp) + 0x10);';
for (const label of ['here:', 'here :', 'here: visit();', 'here : visit();']) {
  const body = ['void f() {', save, label, restore, 'if (done) goto end; goto here;', 'end:', 'return;', '}'];
  check(body, fold, body, { calleeSavedSpillsFolded: 0 });
}
const simple = ['void f() {', save, '  visit();', restore, '  return;', '}'];
for (const extra of [[], ['struct Next {', '  int x19;', '};']]) {
  const rows = simple.concat(extra);
  const summary = '  /* [Clean View: folded 2 callee-saved prologue/epilogue spill ops] */';
  check(rows, fold, [simple[0], summary, simple[2], ...simple.slice(4), ...extra], { calleeSavedSpillsFolded: 2 });
}
for (const [key, name] of [['_Z3addii', 'add'], ['?add@@YAHHH@Z', 'add'], ['?sum@Widget@@QEAAHH@Z', 'Widget::sum'],
    ['_$s5MyApp6LoaderC4loadySSSiKF', 'MyApp.Loader.load'], ['_$s5MyApp4MathV3absySdSdFZ', 'MyApp.Math.abs']]) {
  const literal = '"' + key + '" // ' + key;
  check([key + ' (value);', key, literal], apple | cv.HEX_CV_FLAG_APPLE_DEMANGLE,
    [name + ' (value);', demangleSymbol(key), literal], { symbolsDemangled: 2 });
}
// C type-specifier order is flexible, but signs, widths and arbitrary
// identifiers cannot be combined freely. Check both display passes.
checkCastNames(true, [
  'int unsigned', 'int long', 'int short', 'char signed', 'char unsigned', 'double long',
  'int long long unsigned', 'int const long', 'int long *', 'long double', 'unsigned int',
  'int const', 'long long unsigned int', 'signed char', 'unsigned __int64', '__int128 unsigned',
  'signed short', 'short int signed', 'long long', 'long const unsigned *const',
]);
// Volatile assignments are always visible, independently of the cast type.
checkCastNames(true, ['int volatile long', 'long const unsigned *volatile'], false);
checkCastNames(false, [
  'intake', 'longer', 'short_t', 'signedness', 'Tag long', 'unsigned Label *',
  'short long', 'long long long', 'signed unsigned', 'int unsigned unsigned', 'char short',
  'double long long', 'unsigned double', 'long float', 'int int', 'struct Node long *',
  'uint32_t long', 'char long *', 'int * long', 'unsigned __int256',
]);
console.log('Clean captions:', checks, 'JS + freshly built C++/WASM checks passed');
