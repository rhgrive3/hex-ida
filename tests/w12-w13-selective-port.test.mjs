import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { rewriteTypedPointersWasm, wasmDecompileArm64Function } from '../js/core/hex-engine-bridge.js';
import { rewriteTypedPointersOnLines } from '../js/decompiler/ida-ptr-array-wasm-bridge.js';
import { idaStyleLines, liftReexecutableText } from '../js/decompiler/ida-style.js';
import { structureLoops } from '../js/decompiler/ida-structure.js';
import { polishLayout } from '../js/decompiler/ida-layout.js';
import { tidyExpressions } from '../js/decompiler/ida-expr.js';
import { tidyExpressionsWasm } from '../js/decompiler/ida-expr-wasm-bridge.js';
import { promoteStackSlots } from '../js/decompiler/ida-frame.js';
import { resetAllTelemetry, getFallbackCounts } from '../js/core/wasm-telemetry.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function findCCompiler() {
  for (const bin of ['gcc-14', 'gcc', 'clang']) {
    const res = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (res.status === 0) return bin;
  }
  return null;
}

function recsFromStructLines(lines) {
  return lines.map((line, idx) => {
    if (line === '') {
      return { src: { row: idx }, indent: 0, code: '', lits: [], cmt: '', kind: 'blank', blank: true, removed: false };
    }
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = Math.floor(m[1].length / 4);
    return {
      src: { row: idx },
      indent,
      code: m[2],
      lits: [],
      cmt: '',
      kind: 'stmt',
      blank: false,
      removed: false,
    };
  });
}

function fmtRecs(recs) {
  if (!recs) return null;
  return recs.map((r) => (r.blank ? '' : `${'    '.repeat(r.indent)}${r.code}`)).join('\n');
}

function makeLayoutRecs(lines) {
  return lines.map((line) => {
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = Math.floor(m[1].length / 4);
    const rest = m[2];
    const ci = rest.indexOf('//');
    const code = ci >= 0 ? rest.slice(0, ci).trimEnd() : rest;
    const cmt = ci >= 0 ? rest.slice(ci) : '';
    const blank = code.trim() === '' && cmt.trim() === '';
    return { src: null, indent, code, lits: [], cmt, kind: blank ? 'blank' : null, blank };
  });
}

function makeFrameBody(lines, baseIndent = 1) {
  return lines.map((line) => {
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = baseIndent + Math.floor(m[1].length / 2);
    const code = m[2];
    return {
      indent,
      code,
      lits: [],
      cmt: '',
      kind: /^(?:uint8_t\s+__hex_stack_frame|uint64\s+sp\s*=|uint|int|float|double|char|size_t|uintptr_t)\b/.test(code) ? 'decl' : 'stmt',
      blank: code.length === 0,
      removed: false,
    };
  });
}

function normFrameRecs(arr) {
  if (arr == null) return null;
  return arr.map((r) => {
    const o = { indent: r.indent, code: r.code, cmt: r.cmt ?? '', kind: r.kind, blank: !!r.blank, removed: !!r.removed };
    if ('frameSlot' in r) o.frameSlot = r.frameSlot;
    return o;
  });
}

function makeExprCase(lines, {
  params = new Map(),
  ret = 'void',
  sigCode = 'void sub_1000()',
  globalTypes = null,
  reexecutable = false,
} = {}) {
  const recs = lines.map((item) => {
    if (typeof item === 'string') {
      return { code: item, indent: 1, blank: item === '', removed: false, cmt: '' };
    }
    return {
      code: item.code ?? '',
      indent: item.indent ?? 1,
      blank: Boolean(item.blank),
      removed: Boolean(item.removed),
      cmt: item.cmt ?? '',
      isDecl: Boolean(item.isDecl),
    };
  });
  const declRecs = recs.filter((r) => r.isDecl);
  const sigRec = { code: sigCode };
  return { recs, declRecs, params, ret, sigRec, globalTypes, reexecutable };
}

function runExprJs(spec) {
  const prev = globalThis.__HEX_ENGINE_MODE__;
  globalThis.__HEX_ENGINE_MODE__ = 'js';
  try {
    const jsIn = makeExprCase(spec.lines, spec);
    const changed = tidyExpressions(jsIn);
    return { jsIn, changed };
  } finally {
    if (prev === undefined) delete globalThis.__HEX_ENGINE_MODE__;
    else globalThis.__HEX_ENGINE_MODE__ = prev;
  }
}

function assertExprParity(label, spec) {
  const { jsIn, changed: jsChanged } = runExprJs(spec);
  const wasmIn = makeExprCase(spec.lines, spec);
  resetAllTelemetry();
  const wasmChanged = tidyExpressionsWasm(wasmIn, { _engine: 'wasm' });
  const fb = getFallbackCounts();
  assert.notEqual(wasmChanged, null, `${label}: WASM returned null (fallback: ${JSON.stringify(fb)})`);
  assert.equal(wasmChanged, jsChanged, `${label}: changed count mismatch (wasm=${wasmChanged}, js=${jsChanged})`);
  assert.equal(wasmIn.sigRec.code, jsIn.sigRec.code, `${label}: sigRec mismatch`);
  assert.equal(wasmIn.recs.length, jsIn.recs.length, `${label}: rec count mismatch`);
  for (let i = 0; i < jsIn.recs.length; i += 1) {
    assert.equal(wasmIn.recs[i].code, jsIn.recs[i].code, `${label}: line ${i} code mismatch`);
    assert.equal(wasmIn.recs[i].removed, jsIn.recs[i].removed, `${label}: line ${i} removed mismatch`);
  }
  return { jsIn, wasmIn, changed: wasmChanged };
}

// ---------------------------------------------------------------------------
// 1. Source contract guards: zero compromise code
// ---------------------------------------------------------------------------
test('w12/w13 selective port source contracts: no compromise disguises or dead_inst sweep', () => {
  const frame = readRepoFile('cpp/src/decompiler/ir/ir_frame_display.cpp');
  assert.doesNotMatch(frame, /\blocal_buf\b/);

  const cEmitter = readRepoFile('cpp/src/decompiler/c_emitter.cpp');
  assert.doesNotMatch(cEmitter, /\bdead_inst\b/);

  const ptrArrayPass = readRepoFile('cpp/src/decompiler/arm64_ptr_array_pass.cpp');
  assert.doesNotMatch(ptrArrayPass, /\blocal_buf\b/);

  // #9903 moved TST and AND to the unified logical-immediate decoder.
  const decode = readRepoFile('cpp/src/decompiler/ir/arm64_decode.cpp');
  assert.match(decode, /opc == 3u \? DEC_FLAG_SETS_FLAGS : 0u/);
  assert.match(decode, /opc != 3u && rd == 31u\) \? DEC_FLAG_USES_SP : 0u/);
  // TST w0,#1 sets flags for CSET NE. AND wsp,w0,#1 writes SP instead.
  const emit = word => wasmDecompileArm64Function({
    words: [word, 0x1a9f07e0, 0xd65f03c0], baseAddr: 0x1000n, funcName: 'test_bit',
  });
  const tst = emit(0x7200001f).pseudocode;
  assert.match(tst, /return \(\(uint32_t\)a1 & 1\) != 0;/);
  assert.equal(emit(0x72000008).pseudocode, tst, 'unused ANDS result preserves the same flags');
  assert.equal(emit(0x1200001f), null, 'AND must not manufacture flags for CSET');
});

// ---------------------------------------------------------------------------
// 2. rewriteTypedPointersWasm & rewriteTypedPointersOnLines + idaStyleLines
// ---------------------------------------------------------------------------
test('rewriteTypedPointersWasm: typed pointer indexing and C11 safety guards', () => {
  const src = [
    'int sum_pair(int *p, void *vp, uint64_t x) {',
    '    int a = *(int *)((char *)p + 8);',
    '    int b = *(int *)((uintptr_t)p + 12);',
    '    uint64_t addr = (uintptr_t)p;',
    '    uint64_t hi = ((uint64_t)a) << 32;',
    '    int c = *(int *)((char *)vp + 4);',
    '    printf("%d %llu", (int)a, (unsigned long long)hi);',
    '    return a + b + c + (int)addr;',
    '}',
  ].join('\n');

  const out = rewriteTypedPointersWasm(src, false);
  assert.equal(typeof out, 'string', 'expected WASM rewrite output string');
  assert.match(out, /p\[2\]/);
  assert.match(out, /p\[3\]/);
  // (uintptr_t) cast on pointer->int must be strictly preserved
  assert.match(out, /\(uintptr_t\)p/);
  // shift-lhs cast must be preserved
  assert.match(out, /\(\(uint64_t\)a\)\s*<<\s*32/);
  // void * must not be turned into void pointer arithmetic `vp[...]`
  assert.doesNotMatch(out, /\bvp\[/);
  // varargs argument cast must be strictly preserved
  assert.match(out, /printf\("%d %llu",\s*\(int\)a,\s*\(unsigned long long\)hi\);/);

  // Unchanged clean function must return null
  const clean = [
    'int id(int x) {',
    '    return x;',
    '}',
  ].join('\n');
  assert.equal(rewriteTypedPointersWasm(clean, false), null);
});

test('rewriteTypedPointersOnLines: string arrays, object metadata preservation, and unchanged fallback', () => {
  const strLines = [
    'int load_idx(int *p) {',
    '    return *(int *)((char *)p + 8);',
    '}',
  ];
  const outStr = rewriteTypedPointersOnLines(strLines);
  assert.ok(Array.isArray(outStr));
  assert.equal(outStr.length, strLines.length);
  assert.match(outStr[1], /p\[2\]/);

  const objLines = [
    { text: 'int load_idx(int *p) {', addr: 0x1000n, kind: 'sig', row: 0 },
    { text: '    return *(int *)((char *)p + 8);', addr: 0x1004n, kind: 'stmt', row: 1 },
    { text: '}', addr: 0x1008n, kind: 'close', row: 2 },
  ];
  const outObj = rewriteTypedPointersOnLines(objLines);
  assert.ok(Array.isArray(outObj));
  assert.equal(outObj.length, objLines.length);
  assert.match(outObj[1].text, /p\[2\]/);
  assert.equal(outObj[0].addr, 0x1000n);
  assert.equal(outObj[0].kind, 'sig');
  assert.equal(outObj[1].addr, 0x1004n);
  assert.equal(outObj[1].kind, 'stmt');
  assert.equal(outObj[1].row, 1);
  assert.equal(outObj[2].addr, 0x1008n);
  assert.equal(outObj[2].kind, 'close');

  // Unchanged input returns original array reference unmodified
  const cleanLines = [
    { text: 'int id(int x) {', addr: 0x2000n, kind: 'sig', row: 0 },
    { text: '    return x;', addr: 0x2004n, kind: 'stmt', row: 1 },
    { text: '}', addr: 0x2008n, kind: 'close', row: 2 },
  ];
  const outClean = rewriteTypedPointersOnLines(cleanLines);
  assert.equal(outClean, cleanLines);

  // Disabled via option returns original array
  assert.equal(rewriteTypedPointersOnLines(objLines, { ptrArrayPass: false }), objLines);

  // Line-count-mismatch fallback: if rewritten text splits to a different line count
  // (e.g., an input element contains an embedded newline), return original array reference unchanged
  const multiLineElem = [
    { text: 'int load_idx(int *p) {\n    return *(int *)((char *)p + 8);', addr: 0x3000n, kind: 'stmt', row: 0 },
    { text: '}', addr: 0x3004n, kind: 'close', row: 1 },
  ];
  assert.equal(rewriteTypedPointersOnLines(multiLineElem), multiLineElem);

  // Empty array returns safely
  const empty = [];
  assert.deepStrictEqual(rewriteTypedPointersOnLines(empty), []);
});

test('idaStyleLines ptrArrayPass gating: active on default/auto, disabled on ptrArrayPass:false and explicit _engine:js/wasm', () => {
  const inputLines = [
    'int load_typed(int *p)',
    '{',
    '    int v1;',
    '    v1 = *(int *)((char *)p + 8);',
    '    return v1;',
    '}',
  ];

  const defaultRes = idaStyleLines(inputLines);
  const autoRes = idaStyleLines(inputLines, { _engine: 'auto' });
  const disabledRes = idaStyleLines(inputLines, { ptrArrayPass: false });
  const jsRes = idaStyleLines(inputLines, { _engine: 'js' });
  const wasmRes = idaStyleLines(inputLines, { _engine: 'wasm' });

  // Parity between explicit _engine:'js' and _engine:'wasm' must stay strictly intact
  assert.deepStrictEqual(wasmRes, jsRes, 'idaStyleLines _engine:wasm must match _engine:js');
  // Default and _engine:'auto' must agree
  assert.deepStrictEqual(autoRes.lines, defaultRes.lines);
  assert.match(defaultRes.lines.join('\n'), /p\[2\]/);
  // ptrArrayPass:false must match explicit wasm pipeline without trailing ptr-array pass
  assert.deepStrictEqual(disabledRes.lines, wasmRes.lines);
});

// ---------------------------------------------------------------------------
// 3. Pattern A3 while (1) structuring + safety guards + C++/JS 1:1 parity
// ---------------------------------------------------------------------------
test('Pattern A3 while(1) structuring: C++/JS 1:1 parity and safety guards', () => {
  const assertLoopParity = (label, lines, opts = {}) => {
    const jsOut = structureLoops(recsFromStructLines(lines), { ...opts, _engine: 'js' });
    resetAllTelemetry();
    const wasmOut = structureLoops(recsFromStructLines(lines), { ...opts, _engine: 'wasm' });
    const fb = getFallbackCounts();
    const structFbs = Object.entries(fb).filter(([k]) => k.startsWith('ida_structure_loops'));
    assert.equal(structFbs.length, 0, `${label}: unexpected WASM fallback ${JSON.stringify(structFbs)}`);
    const canonical = (out) => fmtRecs(out)?.replace(/^( *)while \( 1 \) \{$/gm, '$1while (1) {') ?? null;
    assert.equal(canonical(wasmOut), canonical(jsOut), `${label}: WASM diverged from JS`);
    return fmtRecs(wasmOut);
  };

  // Positive: single-ref unconditional back-edge goto at same indent -> structured loop
  const basicLoop = [
    '    L_spin:',
    '    v1 = step(v1);',
    '    if (v1 == 0) return 0;',
    '    goto L_spin;',
  ];
  for (const reexecutable of [false, true]) {
    const out = assertLoopParity(`a3-basic-reexec-${reexecutable}`, basicLoop, { reexecutable });
    assert.ok(out !== null, 'expected Pattern A3 to structure loop');
    assert.match(out, /\bwhile\s*\(/);
    assert.doesNotMatch(out, /\bgoto\s+L_spin;/);
  }

  // Negative 1: bare break targeting enclosing loop must NOT be wrapped into while(1)
  const bareBreak = [
    '    while (cond) {',
    '        L_inner:',
    '        v1 = step(v1);',
    '        if (v1 < 0) break;',
    '        goto L_inner;',
    '    }',
  ];
  const outBreak = assertLoopParity('a3-guard-bare-break', bareBreak);
  if (outBreak !== null) {
    assert.match(outBreak, /\bgoto\s+L_inner;/);
  }

  // Negative 2: bare continue targeting enclosing loop must NOT be wrapped into while(1)
  const bareContinue = [
    '    while (cond) {',
    '        L_cont:',
    '        v1 = step(v1);',
    '        if (v1 == 1) continue;',
    '        goto L_cont;',
    '    }',
  ];
  const outCont = assertLoopParity('a3-guard-bare-continue', bareContinue);
  if (outCont !== null) {
    assert.match(outCont, /\bgoto\s+L_cont;/);
  }

  // Negative 3: braceless if immediately before goto must NOT be wrapped
  const bracelessIf = [
    '    L_braceless:',
    '    v1 = step(v1);',
    '    if (v1 > 0)',
    '        goto L_braceless;',
  ];
  const outBraceless = assertLoopParity('a3-guard-braceless-if', bracelessIf);
  if (outBraceless !== null) {
    assert.doesNotMatch(outBraceless, /while \(1\)/);
    assert.match(outBraceless, /(?:\bgoto\s+L_braceless;|\bdo\s*\{[\s\S]*\}\s*while\s*\(v1 > 0\);)/);
  }

  // Negative 3b: braceless if immediately before label must NOT wrap label..goto into while(1)
  const labelBracelessIf = [
    '    if (cond)',
    '        L_lbl_braceless:',
    '        v1 = step(v1);',
    '        goto L_lbl_braceless;',
  ];
  const outLblBraceless = assertLoopParity('a3-guard-label-braceless-if', labelBracelessIf);
  if (outLblBraceless !== null) {
    assert.match(outLblBraceless, /\bgoto\s+L_lbl_braceless;/);
  }

  // Negative 3c: continue inside inner switch targets enclosing loop -> must NOT be wrapped
  const innerSwitchCont = [
    '    while (outer_cond) {',
    '        L_sw_cont:',
    '        switch (v1) {',
    '        case 1:',
    '            continue;',
    '        default:',
    '            return v1;',
    '        }',
    '        goto L_sw_cont;',
    '    }',
  ];
  const outSwCont = assertLoopParity('a3-guard-inner-switch-continue', innerSwitchCont);
  if (outSwCont !== null) {
    assert.match(outSwCont, /\bgoto\s+L_sw_cont;/);
  }

  // Positive with Allman-style inner switch: break inside Allman switch does NOT target outer loop
  const allmanInnerSwitch = [
    '    L_allman_sw:',
    '    switch (v1)',
    '    {',
    '    case 1:',
    '        v1 = 2;',
    '        break;',
    '    default:',
    '        return v1;',
    '    }',
    '    goto L_allman_sw;',
  ];
  const outAllmanSw = assertLoopParity('a3-allman-inner-switch-break-allowed', allmanInnerSwitch);
  assert.ok(outAllmanSw !== null);
  assert.match(outAllmanSw, /\bwhile\s*\(/);
  assert.doesNotMatch(outAllmanSw, /\bgoto\s+L_allman_sw;/);

  // Positive with nested switch: break inside inner switch does NOT target outer loop
  const innerSwitch = [
    '    L_sw:',
    '    switch (v1) {',
    '    case 1:',
    '        v1 = 2;',
    '        break;',
    '    default:',
    '        return v1;',
    '    }',
    '    goto L_sw;',
  ];
  const outSw = assertLoopParity('a3-inner-switch-break-allowed', innerSwitch);
  assert.ok(outSw !== null);
  assert.match(outSw, /\bwhile\s*\(/);
  assert.doesNotMatch(outSw, /\bgoto\s+L_sw;/);

  // Negative 4: multi-ref label must NOT be structured as Pattern A3
  const multiRef = [
    '    if (flag) goto L_multi;',
    '    L_multi:',
    '    v1 = step(v1);',
    '    if (v1 == 0) return 0;',
    '    goto L_multi;',
  ];
  const outMulti = assertLoopParity('a3-guard-multi-ref', multiRef);
  if (outMulti !== null) {
    assert.match(outMulti, /\bgoto\s+L_multi;/);
  }
});

// ---------------------------------------------------------------------------
// 4. Declaration grouping expansion (ida_layout_decls / ida-layout.js parity)
// ---------------------------------------------------------------------------
test('ida-layout declaration grouping: const-init scalars grouped, pointer * preserved, arrays/calls excluded, C++/JS parity', () => {
  const assertLayoutParity = (label, lines, opts = {}) => {
    const recs = makeLayoutRecs(lines);
    const jsRes = polishLayout(recs, { ...opts, _engine: 'js' });
    resetAllTelemetry();
    const wasmRes = polishLayout(recs, { ...opts, _engine: 'wasm' });
    const fb = getFallbackCounts();
    const layoutFbs = Object.entries(fb).filter(([k]) => k.startsWith('ida_layout_full'));
    assert.equal(layoutFbs.length, 0, `${label}: unexpected WASM fallback ${JSON.stringify(layoutFbs)}`);
    assert.deepStrictEqual(wasmRes, jsRes, `${label}: WASM diverged from JS`);
    return wasmRes;
  };

  const scalarInitLines = [
    'int sub_1000(int a)',
    '{',
    '    uint64 v1 = 0;',
    '    uint64 v2 = 0;',
    '    uint32_t v3 = 0;',
    '    uint32_t v4 = 0;',
    '    int *p1 = 0;',
    '    int *p2 = 0;',
    '    int arr[4] = {0};',
    '    int c1 = helper(a);',
    '    int c2 = helper(a + 1);',
    '    return (int)(v1 + v2 + v3 + v4 + arr[0] + c1 + c2 + (p1 == p2));',
    '}',
  ];

  for (const reexecutable of [false, true]) {
    const res = assertLayoutParity(`layout-group-init-reexec-${reexecutable}`, scalarInitLines, {
      reexecutable,
      groupInitDecls: true,
    });
    const text = res.map((r) => r.code).join('\n');
    // Same-type simple const-init scalars should group
    assert.match(text, /uint64 v1 = 0,\s*v2 = 0;/);
    assert.match(text, /uint32_t v3 = 0,\s*v4 = 0;/);
    // Pointer declarations, if grouped, must preserve `*` on every declarator (never `int *p1 = 0, p2 = 0;`)
    assert.doesNotMatch(text, /int \*p1 = 0,\s*p2 = 0;/);
    assert.match(text, /int \*p1 = 0,(?:\s*\*p2 = 0;|\n\s*int \*p2 = 0;)|int \*p1 = 0;\n\s*int \*p2 = 0;/);
    // Arrays and call initializers must NOT be merged together
    assert.match(text, /int arr\[4\] = \{0\};/);
    assert.match(text, /int c1 = helper\(a\);/);
    assert.match(text, /int c2 = helper\(a \+ 1\);/);
  }
});

// ---------------------------------------------------------------------------
// 5. Safe cast removal expansion (ida_expr_tidy / ida-expr.js parity)
// ---------------------------------------------------------------------------
test('ida-expr safe cast removal: redundant casts stripped, (uintptr_t)/varargs/shift-lhs protected, C++/JS parity', () => {
  for (const reexecutable of [false, true]) {
    const { wasmIn } = assertExprParity(`expr-safe-casts-reexec-${reexecutable}`, {
      ret: 'int',
      sigCode: 'int sub_1000(int a1, int *p, uint64_t x)',
      params: new Map([['a1', 'int'], ['p', 'int *'], ['x', 'uint64_t']]),
      reexecutable,
      lines: [
        { code: 'int v1;', isDecl: true },
        { code: 'uint64_t v2;', isDecl: true },
        { code: 'uint64_t v3;', isDecl: true },
        'v1 = (int)a1;',
        'v2 = (uintptr_t)p;',
        'v3 = ((uint64_t)a1) << 32;',
        'printf("%d %llu", v1, (unsigned long long)v1);',
        'return (int)v1;',
      ],
    });
    const out = wasmIn.recs.map((r) => r.code).join('\n');
    // Same-type identity cast removed
    assert.match(out, /v1 = a1;/);
    // (uintptr_t) pointer-to-int cast strictly preserved in C11 reexecutable mode
    if (reexecutable) assert.match(out, /\(uintptr_t\)p/);
    // shift-lhs cast strictly preserved
    assert.match(out, /\(uint64_t\)a1\s*<<\s*32/);
    // varargs widening argument cast strictly preserved
    assert.match(out, /printf\("%d %llu",\s*v1,\s*\(unsigned long long\)v1\);/);
  }
});

// ---------------------------------------------------------------------------
// 6. Bounded-escape 7 functions in ida_frame_match / ida-frame.js (C++/JS parity)
// ---------------------------------------------------------------------------
test('ida-frame bounded-escape 7 functions: partial stack promotion and C++/JS 1:1 parity', () => {
  const cases = [
    {
      name: 'posix_memalign',
      lines: [
        'uint8_t __hex_stack_frame[4096] = {0};',
        'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
        'sp = sp - 64;',
        '*(uint32_t *)((uintptr_t)(sp) + 32) = 0x11u;',
        'posix_memalign((void **)(uintptr_t)(sp + 16), 16, 64);',
        'x8 = *(uint32_t *)((uintptr_t)(sp) + 32);',
        'sp = sp + 64;',
        'return (int32_t)x8;',
      ],
    },
    {
      name: 'nanosleep',
      lines: [
        'uint8_t __hex_stack_frame[4096] = {0};',
        'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
        'sp = sp - 64;',
        '*(uint32_t *)((uintptr_t)(sp) + 40) = 0x22u;',
        'nanosleep((const void *)(uintptr_t)(sp + 16), 0);',
        'x8 = *(uint32_t *)((uintptr_t)(sp) + 40);',
        'sp = sp + 64;',
        'return (int32_t)x8;',
      ],
    },
    {
      name: '__memcpy_chk',
      lines: [
        'uint8_t __hex_stack_frame[4096] = {0};',
        'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
        'sp = sp - 64;',
        '*(uint32_t *)((uintptr_t)(sp) + 40) = 0x33u;',
        '__memcpy_chk((void *)(uintptr_t)(sp + 16), (const void *)(uintptr_t)a0, 16, 16);',
        'x8 = *(uint32_t *)((uintptr_t)(sp) + 40);',
        'sp = sp + 64;',
        'return (int32_t)x8;',
      ],
    },
    {
      name: '__memmove_chk',
      lines: [
        'uint8_t __hex_stack_frame[4096] = {0};',
        'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
        'sp = sp - 64;',
        '*(uint32_t *)((uintptr_t)(sp) + 40) = 0x44u;',
        '__memmove_chk((void *)(uintptr_t)(sp + 16), (const void *)(uintptr_t)a0, 16, 16);',
        'x8 = *(uint32_t *)((uintptr_t)(sp) + 40);',
        'sp = sp + 64;',
        'return (int32_t)x8;',
      ],
    },
    {
      name: '__memset_chk',
      lines: [
        'uint8_t __hex_stack_frame[4096] = {0};',
        'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
        'sp = sp - 64;',
        '*(uint32_t *)((uintptr_t)(sp) + 40) = 0x55u;',
        '__memset_chk((void *)(uintptr_t)(sp + 16), 0, 16, 16);',
        'x8 = *(uint32_t *)((uintptr_t)(sp) + 40);',
        'sp = sp + 64;',
        'return (int32_t)x8;',
      ],
    },
    {
      name: '__strncpy_chk',
      lines: [
        'uint8_t __hex_stack_frame[4096] = {0};',
        'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
        'sp = sp - 64;',
        '*(uint32_t *)((uintptr_t)(sp) + 40) = 0x66u;',
        '__strncpy_chk((char *)(uintptr_t)(sp + 16), (const char *)(uintptr_t)a0, 16, 16);',
        'x8 = *(uint32_t *)((uintptr_t)(sp) + 40);',
        'sp = sp + 64;',
        'return (int32_t)x8;',
      ],
    },
    {
      name: '__snprintf_chk',
      lines: [
        'uint8_t __hex_stack_frame[4096] = {0};',
        'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
        'sp = sp - 64;',
        '*(uint32_t *)((uintptr_t)(sp) + 40) = 0x77u;',
        '__snprintf_chk((char *)(uintptr_t)(sp + 16), 16, 0, 16, "%d", a0);',
        'x8 = *(uint32_t *)((uintptr_t)(sp) + 40);',
        'sp = sp + 64;',
        'return (int32_t)x8;',
      ],
    },
  ];

  for (const tc of cases) {
    const rJs = promoteStackSlots(makeFrameBody(tc.lines), 1, { _engine: 'js', reexecutable: true });
    resetAllTelemetry();
    const rWasm = promoteStackSlots(makeFrameBody(tc.lines), 1, { _engine: 'wasm', reexecutable: true });
    const fb = getFallbackCounts();
    const frameFbs = Object.entries(fb).filter(([k]) => k.startsWith('ida_frame_promote'));
    assert.equal(frameFbs.length, 0, `${tc.name}: unexpected WASM fallback ${JSON.stringify(frameFbs)}`);
    assert.deepStrictEqual(normFrameRecs(rWasm), normFrameRecs(rJs), `${tc.name}: WASM diverged from JS`);
    assert.ok(Array.isArray(rWasm), `${tc.name}: expected stack frame promotion`);
    const outText = rWasm.map((r) => r.code).join('\n');
    // Non-overlapping scalar slot must actually be promoted (no raw ((uintptr_t)(sp) + 32|40) remaining)
    assert.doesNotMatch(outText, /\(\(uintptr_t\)\(sp\)\s*\+\s*(?:32|40)\)/, `${tc.name}: expected scalar slot promotion`);
    assert.match(outText, /\blocal_(?:frame|var)_(?:20|28)\b/, `${tc.name}: expected promoted scalar local variable`);
    if (tc.name === 'posix_memalign') {
      assert.match(outText, /&local_var_10\b/, 'posix_memalign: expected touching.length===0 BYREF scalar promotion');
      assert.doesNotMatch(outText, /\bstack_buf\b/, 'posix_memalign: expected no stack_buf fallback');
    }
    // Never disguise stack buffer as local_buf
    assert.doesNotMatch(outText, /\blocal_buf\b/);
  }

  // ret_dead guard: when return value of __memcpy_chk is live (escapes), arg 0 must NOT be treated as bounded-only
  // so high-offset scalar slot sp + 40 stays inside stack_buf instead of promoting to local_frame_28
  const liveRetLines = [
    'uint8_t __hex_stack_frame[4096] = {0};',
    'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    'sp = sp - 64;',
    '*(uint32_t *)((uintptr_t)(sp) + 40) = 0x99u;',
    'x0 = __memcpy_chk((void *)(uintptr_t)(sp + 16), (const void *)(uintptr_t)a0, 16, 16);',
    'x8 = *(uint32_t *)((uintptr_t)(sp) + 40);',
    'sp = sp + 64;',
    'return x0 + x8;',
  ];
  const liveJs = promoteStackSlots(makeFrameBody(liveRetLines), 1, { _engine: 'js', reexecutable: true });
  resetAllTelemetry();
  const liveWasm = promoteStackSlots(makeFrameBody(liveRetLines), 1, { _engine: 'wasm', reexecutable: true });
  assert.ok(Array.isArray(liveWasm), '__memcpy_chk live-ret: expected non-null frame promotion result');
  assert.deepStrictEqual(normFrameRecs(liveWasm), normFrameRecs(liveJs), '__memcpy_chk live-ret parity');
  const liveText = liveWasm.map((r) => r.code).join('\n');
  assert.match(liveText, /\bstack_buf\b/, '__memcpy_chk live-ret: expected stack_buf retention');
  assert.doesNotMatch(liveText, /\blocal_frame_28\b/, '__memcpy_chk live-ret: sp+40 must NOT promote when arg 0 escapes via live return');

  // arg_idx == 1 (source buffer) is bounded even when return value is live
  const srcArgLiveRetLines = [
    'uint8_t __hex_stack_frame[4096] = {0};',
    'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    'sp = sp - 64;',
    '*(uint32_t *)((uintptr_t)(sp) + 40) = 0xAAu;',
    'x0 = __memcpy_chk((void *)(uintptr_t)a0, (const void *)(uintptr_t)(sp + 16), 16, 16);',
    'x8 = *(uint32_t *)((uintptr_t)(sp) + 40);',
    'sp = sp + 64;',
    'return x0 + x8;',
  ];
  const srcArgJs = promoteStackSlots(makeFrameBody(srcArgLiveRetLines), 1, { _engine: 'js', reexecutable: true });
  resetAllTelemetry();
  const srcArgWasm = promoteStackSlots(makeFrameBody(srcArgLiveRetLines), 1, { _engine: 'wasm', reexecutable: true });
  assert.ok(Array.isArray(srcArgWasm), '__memcpy_chk arg1 live-ret: expected non-null frame promotion result');
  assert.deepStrictEqual(normFrameRecs(srcArgWasm), normFrameRecs(srcArgJs), '__memcpy_chk arg1 live-ret parity');
  const srcArgText = srcArgWasm.map((r) => r.code).join('\n');
  assert.match(srcArgText, /\blocal_(?:frame|var)_28\b/, '__memcpy_chk arg1 live-ret: sp+40 should promote when stack slot is only source arg 1');
});

// ---------------------------------------------------------------------------
// 7. C11 -Werror=int-conversion compilation verification
// ---------------------------------------------------------------------------
test('C11 -Werror=int-conversion compilation safety of lifted + ptr-array-rewritten output', (t) => {
  const cc = findCCompiler();
  if (!cc) {
    t.skip('No C compiler (gcc-14/gcc/clang) available in PATH');
    return;
  }
  const pseudo = [
    'typedef __UINT64_TYPE__ uint64;',
    'int test_fn(int *p, uint64 x)',
    '{',
    '    uint64 v1 = 0;',
    '    uint64 v2 = 0;',
    '    int a = *(int *)((char *)p + 8);',
    '    v1 = (uintptr_t)p;',
    '    v2 = ((uint64)x) << 32;',
    '    return a + (int)(v1 ^ v2);',
    '}',
  ].join('\n');

  const lifted = liftReexecutableText(pseudo);
  assert.match(lifted.code, /p\[2\]/);
  assert.match(lifted.code, /\(uintptr_t\)p/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-w12-w13-c11-'));
  const cFile = path.join(tmpDir, 'check.c');
  try {
    const tu = `#include <stdint.h>\n${lifted.code}\n`;
    fs.writeFileSync(cFile, tu, 'utf8');
    const res = spawnSync(cc, ['-std=c11', '-Werror=int-conversion', '-fsyntax-only', cFile], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `${cc} failed:\n${res.stderr}\n---\n${tu}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
