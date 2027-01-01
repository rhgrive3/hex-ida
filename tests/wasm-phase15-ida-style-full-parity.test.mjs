import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  idaStyleLines,
  idaStyleText,
  liftReexecutableLines,
  liftReexecutableText,
} from '../js/decompiler/ida-style.js';
import {
  resetAllTelemetry,
  getWasmCallCounts,
  getWasmCallCount,
  getFallbackCounts,
} from '../js/core/wasm-telemetry.js';

const MICRO_HELPER_KEYS = [
  'ida_expr',
  'ida_expr_full',
  'ida_structure_full',
  'ida_webs_full',
  'ida_frame_full',
  'ida_pointers_full',
  'ida_layout_full',
];

function assertTextParity(name, pseudoC, options = {}) {
  const jsOut = idaStyleText(pseudoC, { ...options, _engine: 'js' });

  resetAllTelemetry();
  const wasmOut = idaStyleText(pseudoC, { ...options, _engine: 'wasm' });
  const fbs = getFallbackCounts();
  const styleFbs = Object.entries(fbs).filter(([k]) => k.startsWith('ida_style_full'));
  assert.equal(styleFbs.length, 0, `${name}: unexpected ida_style_full fallback: ${JSON.stringify(styleFbs)}`);
  assert.deepStrictEqual(wasmOut, jsOut, `${name}: idaStyleText WASM diverged from JS`);
  return { wasmOut, calls: getWasmCallCounts(), fbs };
}

function assertReexecParity(name, pseudoC, options = {}) {
  const jsOut = liftReexecutableText(pseudoC, { ...options, _engine: 'js' });

  resetAllTelemetry();
  const wasmOut = liftReexecutableText(pseudoC, { ...options, _engine: 'wasm' });
  const fbs = getFallbackCounts();
  const styleFbs = Object.entries(fbs).filter(([k]) => k.startsWith('ida_style_full'));
  assert.equal(styleFbs.length, 0, `${name}: unexpected reexecutable fallback: ${JSON.stringify(styleFbs)}`);
  assert.deepStrictEqual(wasmOut, jsOut, `${name}: liftReexecutableText WASM diverged from JS`);
  return { wasmOut, calls: getWasmCallCounts(), fbs };
}

// ============================================================================
// 1. WASM Export & Zero-Import Verification
// ============================================================================

test('Phase 15 WASM module exports hex_ida_style_core with 0 external imports', () => {
  const bytes = fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url));
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'WASM module must have 0 external imports');
  const names = WebAssembly.Module.exports(mod).map((e) => e.name);
  assert.ok(names.includes('hex_ida_style_core'), 'hex_ida_style_core must be exported');
});

// ============================================================================
// 2. Abnormal & Boundary Inputs + Non-Destructive Guarantee
// ============================================================================

test('Phase 15 parity: abnormal/boundary inputs and non-destructive guarantee', () => {
  for (const [label, input] of [
    ['null', null],
    ['empty-array', []],
    ['no-function', ['// header only', 'extern uint64 foo(uint64 a);', '']],
  ]) {
    const snap = input ? JSON.stringify(input) : null;
    const jsRes = idaStyleLines(input, { _engine: 'js' });
    resetAllTelemetry();
    const wasmRes = idaStyleLines(input, { _engine: 'wasm' });
    assert.deepStrictEqual(wasmRes, jsRes, `${label}: diverged`);
    if (snap !== null) {
      assert.equal(JSON.stringify(input), snap, `${label}: mutated input array`);
    }
  }

  // K&R signature on opening line
  const knrSrc = [
    'uint64 knr_add(uint64 x0, uint64 x1) {',
    '    uint64 x8 = x0 + x1;',
    '    return x8;',
    '}',
  ].join('\n');
  assertTextParity('knr-signature', knrSrc);

  // Non-destructive check on object-array input
  const objLines = [
    { kind: 'sig', indent: 0, text: 'uint64 fn_keep(uint64 x0, uint64 x1)', row: 1, addr: 0x1000n, note: 'entry', _origIdx: 0 },
    { kind: 'stmt', indent: 0, text: '{', row: 1, addr: 0x1000n, note: null, _origIdx: 1 },
    { kind: 'decl', indent: 1, text: 'uint64 x8 = 0;', row: 2, addr: 0x1004n, note: 'd0', _origIdx: 2 },
    { kind: 'stmt', indent: 1, text: 'x8 = x0 + x1;', row: 3, addr: 0x1008n, note: 'add', _origIdx: 3 },
    { kind: 'stmt', indent: 1, text: 'return x8;', row: 4, addr: 0x100cn, note: 'ret', _origIdx: 4 },
    { kind: 'stmt', indent: 0, text: '}', row: 4, addr: 0x100cn, note: null, _origIdx: 5 },
  ];
  const snapObj = objLines.map((o) => ({ ...o }));
  const jsObj = idaStyleLines(objLines, { _engine: 'js' });
  resetAllTelemetry();
  const wasmObj = idaStyleLines(objLines, { _engine: 'wasm' });
  assert.deepStrictEqual(objLines, snapObj, 'input object lines must not be mutated');
  assert.deepStrictEqual(wasmObj, jsObj, 'object lines metadata parity');
});

// ============================================================================
// 3. Full Pipeline Parity: FIND / SUM / SM_SUM / FRAME / Magic Div / NZCV / Switch / C++ / POSIX / Multi-Fn TU
// ============================================================================

const SAMPLE_FIND = `
#include <stdint.h>
typedef uint64_t uint64;
extern uint64 __stack_chk_guard;

uint64 find_byte(uint64 x0, uint64 x1, uint64 x2)
{
    uint64 x8 = 0;
    uint64 x9 = 0;
    while (1) {
        if ((int64_t)x8 >= (int64_t)x1) {
            return -1LL;
        }
        x9 = *(uint8_t *)((uintptr_t)(x0) + x8);
        if ((uint32_t)x9 == (uint32_t)x2) {
            return x8;
        }
        x8 = x8 + 1;
    }
}
`.trim();

const SAMPLE_SUM = `
uint64 sum_u32(uint64 x0, uint64 x1)
{
    uint64 x8 = 0;
    uint64 x9 = 0;
    if (x1 == 0) {
        return 0;
    }
    do {
        uint32_t w10 = *(uint32_t *)((uintptr_t)(x0) + (x8 << 2));
        x9 = x9 + (uint64)w10;
        x8 = x8 + 1;
    } while (x8 < x1);
    return x9;
}
`.trim();

const SAMPLE_SM_SUM = `
uint64 sm_sum(uint64 x0, uint64 x1)
{
    uint32_t __hex_state = 0;
    uint64 x8 = 0;
    uint64 x9 = 0;
    while (1) {
        switch (__hex_state) {
            case 0:
                if (x1 == 0) {
                    __hex_state = 2;
                    break;
                }
                __hex_state = 1;
                break;
            case 1:
                x9 = x9 + *(uint32_t *)((uintptr_t)(x0) + (x8 << 2));
                x8 = x8 + 1;
                if (x8 < x1) {
                    __hex_state = 1;
                    break;
                }
                __hex_state = 2;
                break;
            case 2:
                return x9;
        }
    }
}
`.trim();

const SAMPLE_FRAME = `
uint64 frame_local_sum(uint64 x0, uint64 x1)
{
    uint8_t __hex_stack_frame[64] = { 0 };
    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
    sp = sp - 32;
    *(uint64 *)((uintptr_t)(sp) + 8) = x0;
    *(uint64 *)((uintptr_t)(sp) + 16) = x1;
    uint64 x8 = *(uint64 *)((uintptr_t)(sp) + 8);
    uint64 x9 = *(uint64 *)((uintptr_t)(sp) + 16);
    sp = sp + 32;
    return x8 + x9;
}
`.trim();

const SAMPLE_MAGIC_DIV_NZCV = `
uint64 div10_nzcv(uint64 x0)
{
    uint64 x8 = ((unsigned __int128)x0 * 0xCCCCCCCCCCCCCCCDULL) >> 64;
    uint64 x9 = x8 >> 3;
    int __hex_nzcv_n = 0;
    int __hex_nzcv_z = (x9 == 0);
    int __hex_nzcv_c = 0;
    int __hex_nzcv_v = 0;
    if (__hex_nzcv_z) {
        return 1;
    }
    return x9;
}
`.trim();

const SAMPLE_SWITCH_CHAIN = `
uint64 classify_code(uint64 x0)
{
    uint32_t w0 = (uint32_t)x0;
    if (w0 == 1) {
        return 10;
    } else if (w0 == 2) {
        return 20;
    } else if (w0 == 3) {
        return 30;
    } else if (w0 == 4) {
        return 40;
    } else {
        return 0;
    }
}
`.trim();

const SAMPLE_CPP_TEMPLATE = `
uint64 _ZN3FooI3BarE3getEi(uint64 x0, uint64 x1)
{
    uint64 x8 = *(uint64 *)((uintptr_t)(x0) + 16);
    return x8 + x1;
}
`.trim();

const SAMPLE_POSIX_MULTI_TU = `
extern uint64 fork(uint64 a0, uint64 a1);
extern uint64 getpid(uint64 a0);
extern uint64 close(uint64 a0, uint64 a1);

static uint64 sub_1000(uint64 x0)
{
    uint64 x8 = *(uint64 *)((uintptr_t)(x0) + 8);
    return x8 + 1;
}

uint64 entry_posix(uint64 x0)
{
    uint64 p = fork(x0, 0);
    if (p == 0) {
        uint64 pid = getpid(x0);
        close(pid, 0);
        return sub_1000(x0);
    }
    return p;
}
`.trim();

test('Phase 15 parity: full pipeline across FIND, SUM, SM_SUM, FRAME, magic div, NZCV, switch, C++ template, POSIX arity & multi-fn TU', () => {
  for (const [name, src] of [
    ['FIND', SAMPLE_FIND],
    ['SUM', SAMPLE_SUM],
    ['SM_SUM', SAMPLE_SM_SUM],
    ['FRAME', SAMPLE_FRAME],
    ['MAGIC_DIV_NZCV', SAMPLE_MAGIC_DIV_NZCV],
    ['SWITCH_CHAIN', SAMPLE_SWITCH_CHAIN],
    ['CPP_TEMPLATE', SAMPLE_CPP_TEMPLATE],
    ['POSIX_MULTI_TU', SAMPLE_POSIX_MULTI_TU],
  ]) {
    const { calls } = assertTextParity(name, src);
    assert.ok((calls.ida_style_full || 0) >= 1, `${name}: expected ida_style_full WASM call`);
  }
});

// ============================================================================
// 4. Object-Array Metadata Preservation (idaStyleLines deepStrictEqual)
// ============================================================================

test('Phase 15 parity: idaStyleLines preserves object metadata (row/addr/note/_origIdx/kind/indent)', () => {
  const lines = [
    { kind: 'comment', indent: 0, text: '// top banner', row: 0, addr: 0x2000n, note: 'hdr', _origIdx: 0 },
    { kind: 'sig', indent: 0, text: 'uint64 meta_fn(uint64 x0, uint64 x1)', row: 1, addr: 0x2004n, note: 'sig', _origIdx: 1 },
    { kind: 'stmt', indent: 0, text: '{', row: 1, addr: 0x2004n, note: null, _origIdx: 2 },
    { kind: 'decl', indent: 1, text: 'uint64 x8 = *(uint64 *)((uintptr_t)(x0) + 8);', row: 2, addr: 0x2008n, note: 'ld', _origIdx: 3 },
    { kind: 'stmt', indent: 1, text: 'if (x8 == 0) {', row: 3, addr: 0x200cn, note: 'br', _origIdx: 4 },
    { kind: 'stmt', indent: 2, text: 'return x1;', row: 4, addr: 0x2010n, note: 'ret0', _origIdx: 5 },
    { kind: 'stmt', indent: 1, text: '}', row: 4, addr: 0x2010n, note: null, _origIdx: 6 },
    { kind: 'stmt', indent: 1, text: 'return x8 + x1;', row: 5, addr: 0x2014n, note: 'ret1', _origIdx: 7 },
    { kind: 'stmt', indent: 0, text: '}', row: 5, addr: 0x2014n, note: null, _origIdx: 8 },
  ];

  const jsRes = idaStyleLines(lines, { _engine: 'js' });
  resetAllTelemetry();
  const wasmRes = idaStyleLines(lines, { _engine: 'wasm' });
  assert.deepStrictEqual(wasmRes, jsRes, 'idaStyleLines object output must match JS deeply');
  assert.ok(getWasmCallCount('ida_style_full') >= 1, 'expected ida_style_full call for object lines');
  const styleFbs = Object.entries(getFallbackCounts()).filter(([k]) => k.startsWith('ida_style_full'));
  assert.equal(styleFbs.length, 0);
});

// ============================================================================
// 5. Reexecutable Mode Parity (liftReexecutableText & liftReexecutableLines)
// ============================================================================

test('Phase 15 parity: liftReexecutableText and liftReexecutableLines', () => {
  for (const [name, src] of [
    ['reexec-FIND', SAMPLE_FIND],
    ['reexec-FRAME', SAMPLE_FRAME],
    ['reexec-POSIX-TU', SAMPLE_POSIX_MULTI_TU],
  ]) {
    const { calls } = assertReexecParity(name, src);
    assert.ok((calls.ida_style_full || 0) >= 1, `${name}: expected ida_style_full WASM call`);
  }

  const rawLines = SAMPLE_POSIX_MULTI_TU.split('\n');
  const jsLines = liftReexecutableLines(rawLines, { _engine: 'js' });
  resetAllTelemetry();
  const wasmLines = liftReexecutableLines(rawLines, { _engine: 'wasm' });
  assert.deepStrictEqual(wasmLines, jsLines, 'liftReexecutableLines parity');
});

// ============================================================================
// 6. All Option Combinations, Callbacks & Custom Hooks
// ============================================================================

test('Phase 15 parity: all option combinations, stringAt, symbolFor, globalTypes, custom stages, _engine=js', () => {
  const stringSrc = `
#define global_1A2F (__hex_global_1A2F_buf[0])
extern uint64 puts(uint64 a0);

uint64 greet(uint64 x0)
{
    puts((const char *)0x400100);
    uint64 x8 = *(uint64 *)((uintptr_t)(x0) + 16);
    if (x8 != 0) {
        return x8;
    } else {
        return 0;
    }
}
`.trim();

  const optionCases = [
    ['hideCompilePrelude-false', SAMPLE_FIND, { hideCompilePrelude: false }],
    ['hideHelpers-false', SAMPLE_POSIX_MULTI_TU, { hideHelpers: false }],
    ['structure-false', SAMPLE_SUM, { structure: false }],
    ['promoteFrame-false', SAMPLE_FRAME, { promoteFrame: false }],
    ['splitVariables-false', SAMPLE_FIND, { splitVariables: false }],
    ['tidyExpressions-false', SAMPLE_MAGIC_DIV_NZCV, { tidyExpressions: false }],
    ['allmanBraces-true', SAMPLE_SUM, { allmanBraces: true }],
    ['neonDup-true', SAMPLE_SUM, { neonDup: true }],
    ['workBudget-low', SAMPLE_SM_SUM, { workBudget: 50 }],
    ['globalTypes-map', stringSrc, { globalTypes: new Map([['global_1A2F', 'unsigned __int8']]) }],
    ['stringAt-cb', stringSrc, { stringAt: (lit) => (lit === '0x400100' ? 'hello world' : null) }],
    ['symbolFor-cb', SAMPLE_POSIX_MULTI_TU, { symbolFor: (addr) => (addr === 0x1000n ? 'read_next_field' : null) }],
  ];

  for (const [label, src, opts] of optionCases) {
    assertTextParity(label, src, opts);
  }

  // Custom stage hook must safely bypass WASM full-core and match JS
  const customStageOpts = {
    stages: {
      annotateNames: ({ recs }) => recs,
    },
  };
  const jsCustom = idaStyleText(SAMPLE_SUM, { ...customStageOpts, _engine: 'js' });
  resetAllTelemetry();
  const wasmCustom = idaStyleText(SAMPLE_SUM, { ...customStageOpts, _engine: 'wasm' });
  assert.deepStrictEqual(wasmCustom, jsCustom, 'custom stage hook parity');
  assert.equal(getWasmCallCount('ida_style_full'), 0, 'custom stage hook should bypass ida_style_full');

  // Explicit _engine: 'js' must not call ida_style_full
  resetAllTelemetry();
  const jsOnly = idaStyleText(SAMPLE_SUM, { _engine: 'js' });
  assert.equal(getWasmCallCount('ida_style_full'), 0, '_engine=js must not invoke ida_style_full');
  assert.ok(typeof jsOnly.code === 'string' && jsOnly.code.length > 0);
});

// ============================================================================
// 7. JS<->WASM Boundary Round-Trip Reduction Assertion
// ============================================================================

test('Phase 15 telemetry: ida_style_full fires with 0 fallbacks and drastically reduces JS<->WASM boundary round-trips', () => {
  // Baseline: legacy JS orchestration (bypass full-core via no-op stage hook so sub-stages run via individual WASM bridges)
  resetAllTelemetry();
  const legacyRes = idaStyleText(SAMPLE_FIND, {
    _engine: 'wasm',
    stages: { annotateNames: ({ recs }) => recs },
  });
  assert.ok(legacyRes.applied);
  const legacyCounts = getWasmCallCounts();
  const legacyTotal = Object.values(legacyCounts).reduce((acc, n) => acc + n, 0);

  // Full-core in-WASM chaining
  resetAllTelemetry();
  const res = idaStyleText(SAMPLE_FIND, { _engine: 'wasm' });
  assert.ok(res.applied);
  const counts = getWasmCallCounts();
  const fbs = getFallbackCounts();
  const fullTotal = Object.values(counts).reduce((acc, n) => acc + n, 0);

  assert.equal(Object.keys(fbs).length, 0, `expected 0 total fallbacks, got ${JSON.stringify(fbs)}`);
  assert.ok((counts.ida_style_full || 0) >= 1, `expected ida_style_full >= 1, got ${JSON.stringify(counts)}`);

  let microTotal = 0;
  for (const k of MICRO_HELPER_KEYS) microTotal += counts[k] || 0;
  assert.equal(
    microTotal,
    0,
    `expected 0 legacy micro-helper boundary calls when ida_style_full chains in-WASM, got ${JSON.stringify(counts)}`,
  );
  // Outer TU recFromLine + mid-stage JS annotateNames still invoke mask/unmask via ida_passes,
  // but all 8 in-WASM chained stages add 0 micro-helper or stage boundary round-trips.
  assert.ok(
    (counts.ida_passes || 0) < (legacyCounts.ida_passes || 0) / 3,
    `expected ida_passes to drop by >66% (full=${counts.ida_passes} vs legacy=${legacyCounts.ida_passes})`,
  );
  assert.ok(
    fullTotal < legacyTotal / 2,
    `expected dramatic boundary round-trip reduction (full=${fullTotal} vs legacy=${legacyTotal}): full=${JSON.stringify(counts)} legacy=${JSON.stringify(legacyCounts)}`,
  );
});

// ============================================================================
// 7b. Round 1 Coverage Expansion: workBudget=0, >600-line 1-shot, UTF-8/Emoji,
//     Layout Passthrough, symbolFor Guards, Custom Stage Variants & C++ Regressions
// ============================================================================

test('Phase 15 parity: workBudget=0 and >620-line function (1-shot auto-chain, 0 fallbacks)', () => {
  // workBudget: 0 must be distinguished from omitted workBudget via HEX_STYLE_OPT_HAS_WORK_BUDGET
  assertTextParity('workBudget-zero', SAMPLE_SM_SUM, { workBudget: 0 });
  assertTextParity('workBudget-zero-find', SAMPLE_FIND, { workBudget: 0 });

  // 620+ line function (> 600 annotateNames gate -> 1-shot COMPLETED_ALL in WASM with 0 fallbacks)
  const bigLines = [
    'uint64 big_fn_620(uint64 x0, uint64 x1)',
    '{',
    '    uint64 x8 = x0;',
  ];
  for (let i = 0; i < 625; i++) {
    bigLines.push(`    x8 = x8 + ${(i & 31) + 1};`);
  }
  bigLines.push('    return x8 + x1;');
  bigLines.push('}');
  const bigSrc = bigLines.join('\n');

  const { calls, fbs } = assertTextParity('big-625-lines', bigSrc);
  assert.equal(calls.ida_style_full, 1, `expected single 1-shot ida_style_full call for >600 lines, got ${JSON.stringify(calls)}`);
  assert.equal(Object.keys(fbs).length, 0, `expected 0 fallbacks for >600 lines, got ${JSON.stringify(fbs)}`);
});

test('Phase 15 parity: non-ASCII/emoji strings & comments, __hexlit, state non-leak, nested decls & layout passthrough', () => {
  const unicodeSrc = [
    'extern uint64 puts(uint64 a0);',
    'uint64 unicode_fn(uint64 x0, uint64 x1)',
    '{',
    '    // 日本語コメント 🚀✨',
    '    uint64 x8 = x0 + 1; // 値チェック 🎯',
    '    uint64 x9 = x1 + 2; // 絵文字 🧪',
    '    puts("こんにちは世界🌍 __hexlit0__");',
    '    if (x8 > x9) {',
    '        uint64 x10 = x8 - x9;',
    '        return x10;',
    '    } else {',
    '        return x9;',
    '    }',
    '}',
  ].join('\n');

  // Consecutive calls verify no scratch / arena / telemetry state leaks across invocations
  assertTextParity('unicode-emoji-1', unicodeSrc);
  assertTextParity('unicode-emoji-2', unicodeSrc);

  // Layout passthrough & formatting options
  const layoutCases = [
    ['allmanBraces-false', SAMPLE_SUM, { allmanBraces: false }],
    ['skipFlattenElse-true', SAMPLE_SWITCH_CHAIN, { skipFlattenElse: true }],
    ['alignComments-true', unicodeSrc, { alignComments: true }],
    ['elideBraces-false', unicodeSrc, { elideBraces: false }],
    ['maxVarsPerLine-2', SAMPLE_FRAME, { maxVarsPerLine: 2 }],
    ['sortDecls-false', SAMPLE_FRAME, { sortDecls: false }],
    ['foldDeclInit-false', SAMPLE_FRAME, { foldDeclInit: false }],
    ['groupInitDecls-true', SAMPLE_FRAME, { groupInitDecls: true }],
  ];
  for (const [label, src, opts] of layoutCases) {
    assertTextParity(label, src, opts);
  }

  // symbolFor guards: throwing callback, keyword collision, type-word collision, existing-name collision
  const symSrc = [
    'static uint64 sub_1000(uint64 x0) { return x0 + 1; }',
    'static uint64 sub_2000(uint64 x0) { return x0 + 2; }',
    'static uint64 sub_3000(uint64 x0) { return x0 + 3; }',
    'static uint64 sub_4000(uint64 x0) { return x0 + 4; }',
    'uint64 caller_sym(uint64 x0)',
    '{',
    '    uint64 existing = sub_1000(x0);',
    '    return existing + sub_2000(x0) + sub_3000(x0) + sub_4000(x0);',
    '}',
  ].join('\n');
  assertTextParity('symbolFor-guards', symSrc, {
    hideHelpers: false,
    symbolFor: (addr) => {
      if (addr === 0x1000n) throw new Error('boom');
      if (addr === 0x2000n) return 'return';     // keyword
      if (addr === 0x3000n) return 'uint64';     // type word
      if (addr === 0x4000n) return 'existing';   // existing identifier collision
      return null;
    },
  });
});

test('Phase 15 parity: custom stage hook return variants ({ recs }, { body }, null, undefined, throw)', () => {
  const variants = [
    ['hook-recs-obj', { stages: { annotateNames: ({ recs }) => ({ recs }) } }],
    ['hook-body-obj', { stages: { annotateNames: ({ recs }) => ({ body: recs }) } }],
    ['hook-null', { stages: { annotateNames: () => null } }],
    ['hook-undefined', { stages: { annotateNames: () => undefined } }],
    ['hook-throw', { stages: { annotateNames: () => { throw new Error('stage failure'); } } }],
  ];
  for (const [label, opts] of variants) {
    const jsOut = idaStyleText(SAMPLE_SUM, { ...opts, _engine: 'js' });
    resetAllTelemetry();
    const wasmOut = idaStyleText(SAMPLE_SUM, { ...opts, _engine: 'wasm' });
    assert.deepStrictEqual(wasmOut, jsOut, `${label}: diverged`);
    assert.equal(getWasmCallCount('ida_style_full'), 0, `${label}: custom stage must bypass ida_style_full`);
  }
});

test('Phase 15 parity: Round 1 C++ regression cases', () => {
  // 1. Masking constant return (`return 0x6667 & 0xFFFF;`)
  const regMaskRet = [
    'uint64 mask_ret(uint64 x0)',
    '{',
    '    if (x0 == 0) {',
    '        return 0x6667 & 0xFFFF;',
    '    }',
    '    return x0;',
    '}',
  ].join('\n');
  assertTextParity('reg-mask-ret', regMaskRet);

  // 2. Consecutive constant add folding (`v1 = a1 + 4; v1 = v1 + 8;`)
  const regConsecAdd = [
    'uint64 consec_add(uint64 a1)',
    '{',
    '    uint64 v1 = 0;',
    '    v1 = a1 + 4;',
    '    v1 = v1 + 8;',
    '    return v1;',
    '}',
  ].join('\n');
  assertTextParity('reg-consec-add', regConsecAdd);

  // 3. Negated int comparison + float comparison (`if (!(i < n) && f > 0.0)`)
  const regFloatNeg = [
    'uint64 cmp_int_float(int i, int n, double f)',
    '{',
    '    if (!(i < n) && f > 0.0) {',
    '        return 1;',
    '    }',
    '    return 0;',
    '}',
  ].join('\n');
  assertTextParity('reg-float-neg', regFloatNeg);

  // 4. `case 1:` containing `foldIfElseReturn` + `++i;` compound/increment
  const regCaseFold = [
    'uint64 case_fold(uint64 x0, uint64 x1)',
    '{',
    '    uint64 i = 0;',
    '    uint64 res = 0;',
    '    switch ((uint32_t)x0) {',
    '        case 1:',
    '            ++i;',
    '            if (x1 > 0) {',
    '                res = i + 10;',
    '            } else {',
    '                res = i + 20;',
    '            }',
    '            return res;',
    '        default:',
    '            return 0;',
    '    }',
    '}',
  ].join('\n');
  assertTextParity('reg-case-fold-inc', regCaseFold);

  // 5. Non-string `{ text: 123 }` object line input
  const nonStrObjLines = [
    { kind: 'sig', indent: 0, text: 'uint64 non_str_fn(uint64 x0)', row: 0, addr: 0x3000n, note: null, _origIdx: 0 },
    { kind: 'stmt', indent: 0, text: '{', row: 0, addr: 0x3000n, note: null, _origIdx: 1 },
    { kind: 'comment', indent: 1, text: 123, row: 1, addr: 0x3004n, note: 'num', _origIdx: 2 },
    { kind: 'stmt', indent: 1, text: 'return x0 + 1;', row: 2, addr: 0x3008n, note: null, _origIdx: 3 },
    { kind: 'stmt', indent: 0, text: '}', row: 2, addr: 0x3008n, note: null, _origIdx: 4 },
  ];
  const jsNonStr = idaStyleLines(nonStrObjLines, { _engine: 'js' });
  resetAllTelemetry();
  const wasmNonStr = idaStyleLines(nonStrObjLines, { _engine: 'wasm' });
  assert.deepStrictEqual(wasmNonStr, jsNonStr, 'reg-non-str-obj-line parity');
});

test('Phase 15 preserves signed assignment before division of an unsigned or widened sum', () => {
  const display = (rhs, type = 'int', prefix = [], divisor = 2, parameter = 'int') => {
    const src = [
      `${type} midpoint(${parameter} lo, int hi)`,
      '{',
      ...prefix,
      `    ${type} t2;`,
      `    t2 = ${rhs};`,
      `    return t2 / ${divisor};`,
      '}',
    ].join('\n');
    resetAllTelemetry();
    const out = idaStyleText(src, { _engine: 'wasm' });
    assert.ok(getWasmCallCount('ida_style_full') >= 1, 'must exercise native style core');
    assert.ok(!Object.keys(getFallbackCounts()).some((k) => k.startsWith('ida_style_full')));
    return out.code;
  };

  // At lo = -5 and hi = -2, inlining the u32 sum would produce 2147483644,
  // not -3. Other expressions must still be eligible for inlining.
  for (const [rhs, prefix, divisor = 2, parameter = 'int'] of [
    ['(uint32_t)lo + hi'],
    ['lo + (uint32_t)hi'],
    ['((uint32_t)lo + hi)'],
    ['(uint32_t)v1 + t1', ['    int v1, t1;', '    v1 = lo;', '    t1 = hi;']],
    ['(uint32_t)lo + (uint32_t)hi'],
    ['(uint32_t)lo + 1'],
    ['1u + (uint32_t)lo'],
    ['lo + 1u'],
    ['lo + 1UL', [], 3],
    ['1uL + lo', [], 3],
    ['lo + 1ULL', [], 3],
    ['1LU + lo', [], 3],
    ['lo + 1llU', [], 3],
    ['1LLU + (uint32_t)lo', [], 3],
    ['lo + 1L', [], 3],
    ['1LL + lo', [], 3],
    ['lo + 1l', [], 3],
    ['1ll + lo', [], 3],
    ['lo + 1u', [], 2, 'int16_t'],
    ['1U + lo', [], 2, 'int8_t'],
    ['lo + 1LL', [], 3, 'int64_t'],
    ['lo + 1', [], 3, 'int64_t'],
    ['lo + 1', [], 3, 'uint32_t'],
    ['1 + lo', [], 3, 'uint64_t'],
    ['hi + lo', [], 3, 'uint32_t'],
    ['lo + 0x80000000'],
    ['020000000000 + lo'],
    ['lo + 2147483648', [], 3],
    ['3000000000 + lo', [], 3],
    ['lo + (uint32_t)1'],
    ['(uint32_t)1 + lo'],
    ['(uint32_t)0x80000000 + lo'],
  ]) {
    const code = display(rhs, 'int', prefix, divisor, parameter);
    const boundaries = [...code.matchAll(/\bint\s+(\w+)\s*(?:;\s*\1\s*)?=/g)];
    assert.ok(
      boundaries.some(([, name]) => new RegExp(`\\b${name}\\s*/\\s*${divisor}\\b`).test(code)),
      `missing signed assignment before division for ${rhs}:\n${code}`,
    );
  }
  assert.doesNotMatch(display('(uint32_t)lo + hi', 'uint32_t'), /\bt2\b/);
  assert.doesNotMatch(display('(uint32_t)lo < (uint32_t)hi'), /\bt2\b/);
  for (const rhs of ['lo + 1', 'lo + 2147483647', 'lo + 0x7FFFFFFF', '017777777777 + lo']) {
    assert.doesNotMatch(display(rhs), /\bt2\b/, `signed-int sum can still inline: ${rhs}`);
  }
  assert.doesNotMatch(display('lo + 1LL', 'int64_t'), /\bt2\b/);
});

// ============================================================================
// 8. Real Binary 50-Function Parity Gate (/tmp/bainary-test/bainary-test)
// ============================================================================

const REAL_BIN_PATH = '/tmp/bainary-test/bainary-test';

test('Phase 15 real-binary 50-function parity: idaStyleText + liftReexecutableText with 0 fallbacks', async (t) => {
  if (!fs.existsSync(REAL_BIN_PATH)) {
    t.skip(`real binary fixture not found at ${REAL_BIN_PATH}`);
    return;
  }

  const { openBinary } = await import('./harness.mjs');
  const { decompileSemantic } = await import('../js/decompiler/semantic.js');

  const world = await openBinary(REAL_BIN_PATH, { objc: false, strings: false });
  const picked = world.program.mostCalled(50).map((x) => x.addr);
  assert.ok(picked.length >= 1, 'expected at least 1 eligible function from real binary');

  resetAllTelemetry();
  let tested = 0;
  for (const addr of picked) {
    const analysis = await world.analyze(addr);
    if (!analysis) continue;
    const res = decompileSemantic(analysis, {
      name: world.symbols.nameAt?.(addr) || `sub_${addr.toString(16)}`,
      symbols: world.symbols,
    });
    const pseudoC = typeof res === 'string'
      ? res
      : (res?.text ?? res?.lines?.map((l) => (typeof l === 'string' ? l : (l.text ?? ''))).join('\n'));
    if (!pseudoC || !pseudoC.includes('{')) continue;

    const jsNormal = idaStyleText(pseudoC, { _engine: 'js' });
    const wasmNormal = idaStyleText(pseudoC, { _engine: 'wasm' });
    assert.deepStrictEqual(wasmNormal, jsNormal, `real-bin idaStyleText mismatch at 0x${addr.toString(16)}`);

    const jsReexec = liftReexecutableText(pseudoC, { _engine: 'js' });
    const wasmReexec = liftReexecutableText(pseudoC, { _engine: 'wasm' });
    assert.deepStrictEqual(wasmReexec, jsReexec, `real-bin liftReexecutableText mismatch at 0x${addr.toString(16)}`);

    tested++;
  }

  assert.ok(tested > 0, 'expected >0 decompiled real-binary functions tested');
  assert.ok(getWasmCallCount('ida_style_full') >= tested, 'expected ida_style_full to execute across real binary functions');
  const styleFbs = Object.entries(getFallbackCounts()).filter(
    ([k]) => k.startsWith('ida_style_full') && k !== 'ida_style_full:wasm_disabled',
  );
  assert.equal(styleFbs.length, 0, `expected 0 ida_style_full fallbacks on real binary, got ${JSON.stringify(styleFbs)}`);
});

test('REG-PHASE15-ABI', () => {
  const source = `void f(uint64 a1)
{
*(uint32_t *)(uintptr_t)(a1) = 2;
}`;
  const { wasmOut } = assertReexecParity('ABI', source);
  assert.match(wasmOut.code, /^void f\(uint64 a1\)/);
  assert.match(wasmOut.code, /\*\(uint32_t \*\)a1 = 2;/);
});

test('REG-PHASE15-SCOPE', () => {
  const source = `uint64 f(uint64 a1, uint64 a2)
{
uint64 addr;
addr = a1 + 32;
if (a2 == 1) { foo(); bar(); goto loc_B; }
*(uint128 *)((uintptr_t)(addr) - 16) = a2;
return addr + 32;
loc_B:
return 0;
}`;
  const { wasmOut } = assertReexecParity('SCOPE', source);
  assert.match(wasmOut.code, /\*\(uint128 \*\)\(addr - 16\)/);
});

test('REG-PHASE15-ALIAS', () => {
  const source = `uint64 f(uint64 a1, uint64 a2)
{
uint64 val;
uint64 ptr;
*(uint8_t *)((uintptr_t)(a1) + 200) = a2;
if (a2 == 0) {
ptr = *(uint64_t *)((uintptr_t)(a1) + 56);
val = *(uint8_t *)((uintptr_t)(a1) + 202);
return val + ptr;
}
return 0;
}`;
  const { wasmOut } = assertReexecParity('ALIAS', source);
  assert.match(wasmOut.code, /uint8_t \*a1_p2 = \(uint8_t \*\)a1;\n\nuint/);
});

test('REG-PHASE15-ALIAS-DECL retains the local type after a pointer alias is prepended', () => {
  for (const type of ['uint64_t', 'int32_t', 'uint32_t', 'uint32']) {
    const source = `uint64 f(uint64 a1)
{
${type} value;
value = *(uint32_t *)((uintptr_t)(a1) + 8);
*(uint32_t *)((uintptr_t)(a1) + 8)--;
if ((uint32_t)value == 1) {
return 0;
}
return a1;
}`;
    const { wasmOut } = assertReexecParity(`ALIAS-DECL ${type}`, source);
    assert.match(wasmOut.code, /uint32_t \*s_a1 = \(uint32_t \*\)a1;\n +\w+ value;/);
    const operand = type === 'uint32_t' || type === 'uint32' ? 'value' : '(uint32_t)value';
    assert.ok(wasmOut.code.includes(`if ( ${operand} == 1 )`), wasmOut.code);
  }
});

test('REG-PHASE15-ALIAS-EXPR does not infer a pointer type from a multiplication', () => {
  const source = `extern uint64 value;
extern uint64 foo;
extern void sink(uint32);
void *f(uint64 a1)
{
foo * value;
sink(*(uint32_t *)((uintptr_t)(a1) + 8));
*(uint32_t *)((uintptr_t)(a1) + 8)--;
return (void *)value;
}`;
  const shadowed = source.replace('extern uint64 foo;\n', '')
    .replace('f(uint64 a1)', 'f(uint64 a1, uint64 size_t)').replace('foo * value;', 'size_t * value;');
  for (const input of [source, shadowed]) {
    const { wasmOut } = assertReexecParity('ALIAS-EXPR', input);
    assert.match(wasmOut.code, /return \(void \*\)value;/);
  }
});

test('REG-PHASE15-STRUCT', () => {
  const source = `uint64 f(uint64 a1)
{
uint64 val;
val = *(uint8_t *)((uintptr_t)a1 + 23);
foo(a1->field_8);
return val + *(uint64_t *)a1;
}`;
  const { wasmOut } = assertTextParity('STRUCT', source);
  assert.doesNotMatch(wasmOut.code, /typedef struct/);
  assert.match(wasmOut.code, /a1->field_8/);
});

test('REG-PHASE15-BACKEDGE', () => {
  const source = `void f(uint64 a1)
{
loc_A:
a1 = read_next(a1);
if (a1 != 0) goto loc_F;
goto loc_A;
__asm("br x2");
loc_F:
finish(a1);
}`;
  const { wasmOut } = assertReexecParity('BACKEDGE', source);
  assert.match(wasmOut.code, /while \( 1 \)[^]*goto loc_F;[^]*__asm/);
  assert.match(assertTextParity('display', source).wasmOut.code, /while \( 1 \)/);
});

test('REG-IDA-REGISTER-ADDRESS: retain the pointer conversion in a saved integer register', () => {
  const input = `uint32 readbyte(void *a1, int64 a2)
{
    uint64 x0;
    uint64 x9;
    x0 = a1;
    x9 = x0 + a2;
    use(x0);
    return *(uint8_t *)x9;
}`;
  assert.match(assertTextParity('pointer register', input).wasmOut.code, /v1 = \(uintptr_t\)a1;/);
  const scalar = input.replace('void *a1', 'int64 a1');
  assert.match(assertTextParity('integer register', scalar).wasmOut.code, /v1 = a1;/);
});

test('REG-IDA-BODY-INDENT: two-space declarations and nested calls keep their depth in WASM', () => {
  for (const indent of ['  ', '    ', '\t']) {
    const src = [
      'uint64 count(uint64 a1) {',
      indent + 'uint64 x8 = 0;',
      indent + 'x8 = a1;',
      indent + 'if (a1) {',
      indent.repeat(2) + 'log(x8);',
      indent + '}',
      indent + 'return x8;',
      '}',
    ].join('\n');
    for (const check of [assertTextParity, assertReexecParity]) {
      const { wasmOut, calls } = check(JSON.stringify(indent), src);
      assert.ok(calls.ida_style_full >= 1);
      assert.match(wasmOut.code, /^        log\(\w+\);$/m);
      assert.match(wasmOut.code, /^    return \w+;$/m);
    }
  }
});

test('Phase 15: folding a local preserves return metadata and both source rows', () => {
  const lines = ['uint64 f(uint64 a1)', '{', 'uint64 x8 = 0;', 'x8 = a1 + 1;', 'return x8;', '}']
    .map((text, i) => ({
      text, kind: ['sig', 'stmt', 'decl', 'stmt', 'return', 'stmt'][i],
      indent: i >= 2 && i <= 4 ? 1 : 0,
      row: i + 1, addr: 0x1000n + BigInt(i * 4), note: 'note' + i, _origIdx: i,
    }));
  const expected = {
    ...lines[4], text: 'return a1 + 1;',
    source: { addresses: [0x1010n, 0x100cn], rows: [5, 4] },
  };
  for (const _engine of ['js', 'wasm']) {
    resetAllTelemetry();
    const out = idaStyleLines(lines, { _engine });
    assert.deepStrictEqual(out.lines.find((l) => l.kind === 'return'), expected);
    assert.equal(getWasmCallCount('ida_style_full') > 0, _engine === 'wasm');
  }
});
