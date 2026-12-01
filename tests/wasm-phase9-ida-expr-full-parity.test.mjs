import test from 'node:test';
import assert from 'node:assert/strict';
import { tidyExpressions } from '../js/decompiler/ida-expr.js';
import { tidyExpressionsWasm } from '../js/decompiler/ida-expr-wasm-bridge.js';
import {
  resetAllTelemetry,
  getFallbackCounts,
} from '../js/core/wasm-telemetry.js';

function makeCase(lines, {
  params = new Map(),
  ret = 'void',
  sigCode = 'void sub_1000()',
  globalTypes = null,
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
  return { recs, declRecs, params, ret, sigRec, globalTypes };
}

function runParity(label, spec) {
  const jsIn = makeCase(spec.lines, spec);
  const wasmIn = makeCase(spec.lines, spec);

  // Force JS path
  const jsChanged = tidyExpressions(jsIn, { _engine: 'js' });

  // Force WASM path
  resetAllTelemetry();
  const wasmChanged = tidyExpressionsWasm(wasmIn, { _engine: 'wasm' });
  const stats = getFallbackCounts();

  assert.notEqual(wasmChanged, null, `${label}: WASM returned null (fallback: ${JSON.stringify(stats)})`);
  assert.equal(wasmChanged, jsChanged, `${label}: changed count mismatch (wasm=${wasmChanged}, js=${jsChanged})`);
  assert.equal(wasmIn.sigRec.code, jsIn.sigRec.code, `${label}: sigRec mismatch`);
  assert.equal(wasmIn.recs.length, jsIn.recs.length, `${label}: rec count mismatch`);
  for (let i = 0; i < jsIn.recs.length; i++) {
    assert.equal(wasmIn.recs[i].code, jsIn.recs[i].code, `${label}: line ${i} code mismatch`);
    assert.equal(wasmIn.recs[i].removed, jsIn.recs[i].removed, `${label}: line ${i} removed mismatch`);
    assert.equal(wasmIn.recs[i].cmt, jsIn.recs[i].cmt, `${label}: line ${i} cmt mismatch`);
  }
  return { jsIn, wasmIn, changed: wasmChanged };
}

test('Phase 9 parity: float + uint64_t preserves float32 vs double semantics', () => {
  runParity('float+u64', {
    ret: 'float',
    sigCode: 'float sub_1000(float a1, unsigned __int64 a2)',
    params: new Map([['a1', 'float'], ['a2', 'unsigned __int64']]),
    lines: [
      { code: 'float v2;', isDecl: true },
      'v2 = (float)(a1 + a2);',
      'return (float)(v2 + 1.50000000000000000000);',
    ],
  });
});

test('Phase 9 parity: Pass 1b-array rejects /= and >>= compound assignments on unsigned int arr[]', () => {
  const { wasmIn } = runParity('array-div-rsh', {
    ret: 'int',
    sigCode: 'int sub_1000(int a1)',
    params: new Map([['a1', 'int']]),
    lines: [
      'unsigned int arr[4];',
      'arr[0] = a1;',
      'arr[0] >>= 1;',
      'return (int)arr[0];',
    ],
  });
  assert.equal(wasmIn.recs[0].code, 'unsigned int arr[4];');
});

test('Phase 9 parity: printf %*d and %.*s format specifier alignment + non-int guard', () => {
  runParity('printf-star', {
    ret: 'int',
    sigCode: 'int sub_1000(int w, unsigned __int64 x, char *s)',
    params: new Map([['w', 'int'], ['x', 'unsigned __int64'], ['s', 'char *']]),
    lines: [
      'printf("%*d %.*s %d", (int)w, (unsigned int)x, (int)w, (char *)s, (int)x);',
      'return 0;',
    ],
  });
});

test('Phase 9 parity: 1-byte global_ cleanup in exact 2 contexts (arg & typed deref)', () => {
  const gt = new Map([['global_1000', 'unsigned __int8'], ['global_2000', 'unsigned __int32']]);
  runParity('global-1byte', {
    ret: 'void',
    sigCode: 'void sub_1000()',
    globalTypes: gt,
    lines: [
      'foo((unsigned __int64)&global_1000, (unsigned __int64)&global_2000);',
      'v1 = *(_DWORD *)((unsigned __int64)&global_1000 + 4);',
      'v2 = *(unsigned __int64 *)((unsigned __int64)&global_1000);',
      'v3 = (unsigned __int64)&global_1000 + 8;',
    ],
  });
});

test('Phase 9 parity: switch extension cast with closing brace and char return', () => {
  runParity('switch-and-char-ret', {
    ret: 'char',
    sigCode: 'char sub_1000(int a1)',
    params: new Map([['a1', 'int']]),
    lines: [
      { code: 'switch ((__int64)a1) {', indent: 1 },
      { code: 'case 0:', indent: 2 },
      { code: 'return (int)a1;', indent: 3 },
      { code: 'case 1:', indent: 2 },
      { code: 'return (char)a1;', indent: 3 },
      { code: '}', indent: 1 },
      { code: 'return 0;', indent: 1 },
    ],
  });
});

test('Phase 9 parity: Guard 2 preserves unused/write-only params and narrows used low-32 params', () => {
  const { wasmIn } = runParity('guard2-params', {
    ret: 'unsigned int',
    sigCode: 'unsigned int sub_1000(unsigned __int64 a1, unsigned __int64 a2)',
    params: new Map([['a1', 'unsigned __int64'], ['a2', 'unsigned __int64']]),
    lines: [
      'a2 = 0;',
      'return (unsigned int)a1;',
    ],
  });
  // a1 is read only as low-32 -> narrowed; a2 is write-only -> MUST remain unsigned __int64
  assert.match(wasmIn.sigRec.code, /unsigned int a1/);
  assert.match(wasmIn.sigRec.code, /unsigned __int64 a2/);
});

test('Phase 9 parity: deep nested expression (depth > 20) parses and tidies identically', () => {
  const expr = '(((((((((((((((((((((unsigned int)a1 + 1) + 2) + 3) + 4) + 5) + 6) + 7) + 8) + 9) + 10) + 11) + 12) + 13) + 14) + 15) + 16) + 17) + 18) + 19) + 20)';
  runParity('deep-nest', {
    ret: 'unsigned int',
    sigCode: 'unsigned int sub_1000(unsigned int a1)',
    params: new Map([['a1', 'unsigned int']]),
    lines: [`return ${expr};`],
  });
});

test('Phase 9 bridge safety: records fallbacks on invalid recs, decl mismatch, and oversized comment', () => {
  resetAllTelemetry();
  assert.equal(tidyExpressionsWasm({ recs: null, declRecs: [], params: new Map(), ret: 'void', sigRec: null }, { _engine: 'wasm' }), null);
  let stats = getFallbackCounts();
  assert.ok(stats['ida_expr_full:invalid_recs'] >= 1);

  resetAllTelemetry();
  const r0 = { code: 'int v1;', indent: 1 };
  const orphan = { code: 'int v2;', indent: 1 };
  assert.equal(tidyExpressionsWasm({ recs: [r0], declRecs: [orphan], params: new Map(), ret: 'void', sigRec: null }, { _engine: 'wasm' }), null);
  stats = getFallbackCounts();
  assert.ok(stats['ida_expr_full:decl_mismatch'] >= 1);

  resetAllTelemetry();
  const bigCmt = { code: 'return 0;', indent: -3, cmt: 'x'.repeat(70000) };
  assert.equal(tidyExpressionsWasm({ recs: [bigCmt], declRecs: [], params: new Map(), ret: 'int', sigRec: null }, { _engine: 'wasm' }), null);
  stats = getFallbackCounts();
  assert.ok(stats['ida_expr_full:cmt_len'] >= 1);
});
