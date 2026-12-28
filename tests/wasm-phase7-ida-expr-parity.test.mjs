import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import {
  getWasmCallCount,
  getFallbackCount,
  resetAllTelemetry,
} from '../js/core/hex-engine-bridge.js';

function setEngineMode(mode) {
  globalThis.HEX_ENGINE = mode;
}
import {
  parseTypeWasm,
  literalTypeWasm,
  tokenizeWasm,
  HEX_EXPR_PARSE_ERROR_SENTINEL,
} from '../js/decompiler/ida-expr-wasm-bridge.js';
import { parseType, tidyExpressions } from '../js/decompiler/ida-expr.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';

function runBoth(fn) {
  setEngineMode('js');
  resetAllTelemetry();
  const jsRes = fn();
  setEngineMode('wasm');
  resetAllTelemetry();
  const wasmRes = fn();
  const calls = getWasmCallCount('ida_expr') + getWasmCallCount('ida_expr_full') + getWasmCallCount('ida_style_full');
  const fallbacks = getFallbackCount('ida_expr');
  return { jsRes, wasmRes, calls, fallbacks };
}

test('Phase 7 WASM exports are present on hex_engine.wasm', () => {
  const ex = getHexEngineExports();
  assert.ok(ex);
  for (const name of [
    'hex_expr_parse_type',
    'hex_expr_literal_type',
    'hex_expr_tokenize',
    'hex_expr_tokenize_batch',
  ]) {
    assert.equal(typeof ex[name], 'function', `missing export ${name}`);
  }
});

test('Phase 7 parity: parseTypeWasm covers all INT_SPELL, ptr, fn-ptr, float, other', () => {
  setEngineMode('wasm');
  const cases = [
    ['unsigned __int64', { k: 'int', w: 64, s: false }],
    ['const volatile unsigned long long', { k: 'int', w: 64, s: false }],
    ['pthread_t', { k: 'int', w: 64, s: false }],
    ['ptrdiff_t', { k: 'int', w: 64, s: true }],
    ['unsigned', { k: 'int', w: 32, s: false }],
    ['signed int', { k: 'int', w: 32, s: true }],
    ['unsigned __int128', { k: 'int', w: 128, s: false }],
    ['__int128', { k: 'int', w: 128, s: true }],
    ['float', { k: 'float', w: 32 }],
    ['double', { k: 'float', w: 64 }],
    ['long double', { k: 'other', name: 'long double' }],
    ['char', { k: 'other', name: 'char' }],
    ['const char *', { k: 'ptr', to: 'char' }],
    ['char**', { k: 'ptr', to: 'char*' }],
    ['void (*)(int, char *)', { k: 'ptr', to: 'fn' }],
    ['int * const', { k: 'ptr', to: 'int' }],
    ['0const', { k: 'other', name: '0const' }],
    ['1volatile', { k: 'other', name: '1volatile' }],
  ];
  for (const [inp, expected] of cases) {
    assert.deepEqual(parseTypeWasm(inp), expected, `parseTypeWasm(${JSON.stringify(inp)})`);
    assert.deepEqual(parseType(inp), expected, `parseType(${JSON.stringify(inp)})`);
  }
});

test('Phase 7 parity: literalTypeWasm matches JS BigInt width ladder', () => {
  setEngineMode('wasm');
  assert.deepEqual(literalTypeWasm('0'), { k: 'int', w: 32, s: true });
  assert.deepEqual(literalTypeWasm('010'), { k: 'int', w: 32, s: true });
  assert.deepEqual(literalTypeWasm('2147483647'), { k: 'int', w: 32, s: true });
  assert.deepEqual(literalTypeWasm('2147483648'), { k: 'int', w: 64, s: true });
  assert.deepEqual(literalTypeWasm('0x80000000'), { k: 'int', w: 32, s: false });
  assert.deepEqual(literalTypeWasm('2147483648U'), { k: 'int', w: 32, s: false });
  assert.deepEqual(literalTypeWasm('1L'), { k: 'int', w: 64, s: true });
  assert.deepEqual(literalTypeWasm('1UL'), { k: 'int', w: 64, s: false });
  assert.deepEqual(literalTypeWasm('0x8000000000000000'), { k: 'int', w: 64, s: false });
  assert.deepEqual(literalTypeWasm('999999999999999999999999999'), { k: 'int', w: 64, s: false });
  assert.deepEqual(literalTypeWasm('not_a_num'), { k: 'unknown' });
});

test('Phase 7 parity: tokenizeWasm handles C++ :: / ::~, floats, strings, ops & ParseError', () => {
  setEngineMode('wasm');
  assert.deepEqual(tokenizeWasm('std::vector::~vector(x <<= 2, 1.5f, "hi\\n")'), [
    { t: 'id', v: 'std::vector::~vector' },
    { t: 'op', v: '(' },
    { t: 'id', v: 'x' },
    { t: 'op', v: '<<=' },
    { t: 'num', v: '2' },
    { t: 'op', v: ',' },
    { t: 'fnum', v: '1.5f' },
    { t: 'op', v: ',' },
    { t: 'str', v: '"hi\\n"' },
    { t: 'op', v: ')' },
  ]);
  assert.deepEqual(tokenizeWasm('0x1 + .5'), [
    { t: 'num', v: '0x1' },
    { t: 'op', v: '+' },
    { t: 'op', v: '.' },
    { t: 'num', v: '5' },
  ]);
  assert.equal(tokenizeWasm('a; b'), HEX_EXPR_PARSE_ERROR_SENTINEL);
  assert.equal(tokenizeWasm("'c'"), HEX_EXPR_PARSE_ERROR_SENTINEL);
  assert.equal(tokenizeWasm('123abc'), HEX_EXPR_PARSE_ERROR_SENTINEL);
  // A hex literal is one token too: `0x1.8p+1` is a float, never `0x1` and a rest.
  assert.deepEqual(tokenizeWasm('0x1.8p+1'), [{ t: 'fnum', v: '0x1.8p+1' }]);
  assert.equal(tokenizeWasm('0x1g + .5'), HEX_EXPR_PARSE_ERROR_SENTINEL);
});

test('Phase 7 Guard 2 intact & end-to-end idaStyleText / tidyExpressions parity', () => {
  const exprSrc = fs.readFileSync(new URL('../js/decompiler/ida-expr.js', import.meta.url), 'utf8');
  assert.ok(
    exprSrc.includes("if ((mode === 'low' || v.param) && !(uses.get(name) ?? []).some((u) => !isLhs(u.path))) return false;"),
    'Guard 2 L976 tryNarrow must remain intact'
  );
  assert.ok(
    exprSrc.includes("if ((mode === 'low' || v.param) && !(allUses.get(name) ?? []).some((u) => !isLhs(u.path))) continue;"),
    'Guard 2 L1027 cycle filter must remain intact'
  );

  const fn = [
    'uint64 sub_7000(uint64 a1, uint64 a2) {',
    '    uint64 v1 = (uint32_t)a1 + 1u;',
    '    uint32_t v2 = (uint32_t)(v1 + (uint32_t)0x10);',
    '    return v2;',
    '}',
  ].join('\n');
  const r = runBoth(() => idaStyleText(fn));
  assert.deepEqual(r.wasmRes, r.jsRes);
  assert.ok(r.calls >= 1, `expected ida_expr WASM calls >= 1, got ${r.calls}`);
  assert.equal(r.fallbacks, 0);
});
