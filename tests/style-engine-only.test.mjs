/** REG-STYLE-ENGINE-ONLY: a style pass that the engine declines is not repeated in JavaScript on ARM64. */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { getFallbackCounts, getWasmCallCount, resetAllTelemetry } from '../js/core/wasm-telemetry.js';

// The engine is created at the first call: give it a style pass that can fail.
let broken = null;
const RealInstance = WebAssembly.Instance;
WebAssembly.Instance = function (module, imports) {
  const exports = { ...new RealInstance(module, imports).exports };
  const style = exports.hex_ida_style_core;
  exports.hex_ida_style_core = args => broken ? broken() : style(args);
  return { exports };
};

// More text than the engine's scratch budget holds.
const big = ['uint64_t huge(uint64_t a1)', '{', ...Array.from({ length:9000 }, (_, i) => `    *(uint32_t*)((uintptr_t)a1 + ${i * 4}) = (uint32_t)(a1 + ${i}) ^ 0x12345678u;`), '    return a1;', '}'];

test('the engine\'s own text stays when the style pass has no room', () => {
  resetAllTelemetry();
  const out = idaStyleLines(big, { engineOnly:true });
  assert.equal(out.styleSkipped, 'arena-limit');
  assert.equal(out.applied, false);
  assert.deepEqual(out.lines, big);
  assert.deepEqual(getFallbackCounts(), {});
});

test('REG-STYLE-ARENA: the engine has room to style a function of 600 lines', () => {
  const lines = ['uint64_t f(uint64_t a1)', '{', ...big.slice(2, 602), '    return a1;', '}'];
  assert.equal(idaStyleLines(lines, { engineOnly:true }).applied, true);
});

test('REG-STYLE-RECLAIM: 60 linked labels fit, because each structuring pass gives its space back', () => {
  const steps = Array.from({ length:60 }, (_, i) => [`L_${i}:`, `    if (a1 == ${i}u) {`, `        sub_${1000 + i}(a1);`, `        goto L_${i + 1};`, '    }',
    `    if (a1 > ${i + 5}u) {`, `        a1 = a1 - ${i + 3}u;`, `        goto L_${i};`, '    }', `    sub_${3000 + i}(a1);`]).flat();
  const out = idaStyleLines(['uint64_t f(uint64_t a1)', '{', ...steps, 'L_60:', '    return a1;', '}'], { autoWasm:true, reexecutable:true });
  assert.equal(out.styleSkipped, undefined);
  assert.equal(out.applied, true);
  for (let i = 0; i < 60; i++) for (const call of [`sub_${1000 + i}(a1)`, `sub_${3000 + i}(a1)`])
    assert.ok(out.lines.some(line => line.includes(call)), call);
});

test('an ordinary function is styled as before', () => {
  const lines = ['uint64_t f(void* a1)', '{', '    return *(uint64_t*)((uintptr_t)a1 + 8);', '}'];
  assert.deepEqual(idaStyleLines(lines, { engineOnly:true }), idaStyleLines(lines));
  assert.equal(idaStyleLines(lines, { engineOnly:true }).applied, true);
});

const bitcast = ['uint64_t f(uint32_t a1)', '{', '    float v1;', '    v1 = ((union { uint32_t from; float to; }){ .from = a1 }).to;', '    if (v1 > 1.0f) {', '        sub_10(((union { float from; uint32_t to; }){ .from = v1 }).to);', '    }', '    return a1;', '}'];
const shadow = ['uint64_t f(uint64_t a1)', '{', '    uint64_t v1 = a1 + 1;', '    if (a1 != 0) {', '        uint64_t v1 = a1 * 3;', '        sub_10(v1);', '    }', '    return v1;', '}'];

test('REG-STYLE-INLINE-UNION: members of an inline union are not local variables', () => {
  for (const options of [{ engineOnly:true }, { autoWasm:true, reexecutable:true }]) {
    resetAllTelemetry();
    const out = idaStyleLines(bitcast, options);
    assert.equal(out.styleSkipped, undefined, JSON.stringify(options));
    assert.equal(out.applied, true);
    assert.equal(out.lines.join('\n').match(/\(union \{ [\w ]+ from; [\w ]+ to; \}\)\{ \.from = \w+ \}\)\.to/g)?.length, 2);
    assert.ok(getWasmCallCount('ida_style_full') > 0);
    assert.deepEqual(getFallbackCounts(), {});
  }
});

test('a call through a pointer and the members of a local struct are no declarations', () => {
  const call = ['uint64_t f(uint64_t* a1)', '{', '    if (a1 != 0) {', '        sub_10(*a1);', '    }', '    return 1;', '}'];
  const frame = ['uint64_t f(uint64_t a1)', '{', '    struct stack_frame {', '        uint8_t local_10[16];', '    } frame;', '    sub_10(&frame, a1);', '    return 1;', '}'];
  for (const lines of [call, frame]) for (const options of [{ engineOnly:true }, { autoWasm:true, reexecutable:true }]) {
    const out = idaStyleLines(lines, options);
    assert.equal(out.styleSkipped, undefined, lines[2]);
    assert.equal(out.applied, true);
    assert.ok(out.lines.some(line => line.includes(lines === call ? 'sub_10(*a1)' : 'local_10[16]')));
  }
  const pointer = ['uint64_t f(uint64_t a1)', '{', '    if (a1) {', '        void (*a1)(void) = 0;', '        a1();', '    }', '    return 1;', '}'];
  assert.equal(idaStyleLines(pointer, { autoWasm:true, reexecutable:true }).styleSkipped, 'guarded-scope');
});

test('REG-STYLE-ENGINE-ONLY: a lost note about arguments is not repaired in JavaScript', () => {
  const lines = ['extern uint64_t sub_10(/* arguments unknown */);', 'uint64_t f(uint64_t a1)', '{', '    uint64_t t1 = sub_10(a1);', '    return t1;', '}'];
  resetAllTelemetry();
  idaStyleLines(lines, { engineOnly:true, hideCompilePrelude:true });
  assert.deepEqual(getFallbackCounts(), {});
});

test('a declaration that shadows another one keeps the engine\'s text', () => {
  const inline = [...shadow.slice(0, 3), '    if (a1 != 0) { uint64_t v1 = a1 * 3; sub_10(v1); }', ...shadow.slice(7)];
  const typed = [...shadow.slice(0, 3), '    if (a1 != 0) { union { uint64_t a; double b; } v1 = { a1 }; sub_10(v1.a); }', ...shadow.slice(7)];
  const plain = [...shadow.slice(0, 4), '        union { uint64_t a; double b; } v1 = { a1 };', '        sub_10(v1.a);', ...shadow.slice(6)];
  const quoted = [...shadow.slice(0, 3), '    if (a1 != 0) { puts("union {"); uint64_t v1 = a1 * 3; sub_10(v1); }', ...shadow.slice(7)];
  for (const lines of [shadow, inline, typed, plain, quoted]) for (const options of [{ engineOnly:true }, { autoWasm:true, reexecutable:true }]) {
    const out = idaStyleLines(lines, options);
    assert.equal(out.styleSkipped, 'guarded-scope');
    assert.deepEqual(out.lines, lines);
  }
  assert.equal(idaStyleLines(shadow, { engineOnly:true, _engine:'js' }).styleSkipped, undefined);
});

test('REG-STYLE-HELPER-SCOPE: a helper that keeps its text does not hold back the function being read', () => {
  const helper = ['static uint64_t __hex_help(uint64_t a, uint64_t b)', '{', '    uint64_t r = 0;',
    '    if (a) {', '        uint64_t v = a * 3;', '        r = v;', '    }',
    '    if (b) {', '        uint64_t v = b * 5;', '        r ^= v;', '    }', '    return r;', '}'];
  const unit = [...helper, '', 'uint64_t f(uint64_t a1)', '{', '    return *(uint64_t*)((uintptr_t)__hex_help(a1, 2) + 8);', '}'];
  const lifted = idaStyleLines(unit, { autoWasm:true, reexecutable:true });
  assert.equal(lifted.styleSkipped, undefined);
  assert.deepEqual(lifted.lines.slice(0, helper.length), helper);
  assert.notDeepEqual(lifted.lines.slice(helper.length), unit.slice(helper.length));
  assert.equal(idaStyleLines(unit, { engineOnly:true }).styleSkipped, undefined);
  assert.equal(idaStyleLines(helper, { engineOnly:true }).styleSkipped, 'guarded-scope');
});

test('an engine that stops while styling is not answered in JavaScript', () => {
  for (const fault of [() => -9, () => { throw new WebAssembly.RuntimeError('unreachable'); }]) {
    broken = fault;
    resetAllTelemetry();
    const lines = shadow.toSpliced(3, 4);
    const out = idaStyleLines(lines, { engineOnly:true });
    broken = null;
    assert.equal(out.styleSkipped, 'engine-error');
    assert.equal(out.applied, false);
    assert.deepEqual(out.lines, lines);
    assert.ok(Object.keys(getFallbackCounts()).some(name => name.startsWith('ida_style_full:')));
    assert.equal(idaStyleLines(lines, { engineOnly:true }).applied, true, 'the next function is styled again');
  }
});

test('the ARM64 screen asks for the engine only', () => {
  const read = name => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
  assert.match(read('../js/ui/product-base.js'), /engineOnly: engineRequired\(app\)/);
  assert.match(read('../js/ui/decompiler-provenance.js'), /engineOnly: options\.engineOnly === true/);
  assert.match(read('../js/ui/decompiler-provenance-sheet.js'), /engineOnly:engineRequired\(app\)/);
  assert.match(read('../js/tools-base.js'), /engineOnly: engineRequired\(app\),\n\s*\}\);\n\s*if \(styled\.styleSkipped\)/);
});
