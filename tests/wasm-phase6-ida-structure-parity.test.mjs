import test from 'node:test';
import assert from 'node:assert/strict';

import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { getWasmCallCount, getFallbackCount, resetAllTelemetry } from '../js/core/hex-engine-bridge.js';
import {
  findTopComparisonWasm,
  negateConditionWasm,
  analyseCfgWasm,
} from '../js/decompiler/ida-structure-wasm-bridge.js';
import { structureStateMachine, structureLoops } from '../js/decompiler/ida-structure.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';

function withEngineMode(mode, fn) {
  const prev = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = mode;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prev;
  }
}

function runBoth(fn) {
  resetAllTelemetry();
  const jsRes = withEngineMode('js', fn);
  resetAllTelemetry();
  const wasmRes = withEngineMode('wasm', fn);
  return {
    jsRes,
    wasmRes,
    calls: getWasmCallCount('ida_structure') + getWasmCallCount('ida_structure_full') + getWasmCallCount('ida_style_full'),
    fallbacks: getFallbackCount('ida_structure'),
  };
}

test('Phase 6 WASM exports are present on hex_engine.wasm', () => {
  const ex = getHexEngineExports();
  assert.ok(ex);
  for (const name of [
    'hex_struct_find_top_cmp',
    'hex_struct_negate_cond',
    'hex_struct_analyse_cfg',
  ]) {
    assert.equal(typeof ex[name], 'function', `missing export ${name}`);
  }
});

test('Phase 6 parity: findTopComparison & IEEE-754 NaN-safe negateCondition', () => {
  assert.deepEqual(findTopComparisonWasm('a >= b'), { k: 2, op: '>=' });
  assert.deepEqual(findTopComparisonWasm('(a << 2) < p->x'), { k: 9, op: '<' });
  assert.equal(findTopComparisonWasm('a < b && c > d'), null);
  assert.equal(findTopComparisonWasm('a ? b : c'), null);

  const isFloat = (n) => n === 'fval';
  assert.equal(negateConditionWasm('a >= b', isFloat), 'a < b');
  assert.equal(negateConditionWasm('!(a == b)', isFloat), 'a == b');
  assert.equal(negateConditionWasm('!flag', isFloat), 'flag');
  // IEEE-754 NaN safety: relational float NEVER flipped; equality ALWAYS flipped
  assert.equal(negateConditionWasm('fval < 1.0', isFloat), '!(fval < 1.0)');
  assert.equal(negateConditionWasm('d0 >= d1', isFloat), '!(d0 >= d1)');
  assert.equal(negateConditionWasm('fval == 0.0', isFloat), 'fval != 0.0');
  assert.equal(negateConditionWasm('sqrt(x) <= 2', isFloat), '!(sqrt(x) <= 2)');
  assert.equal(negateConditionWasm('(double)x < y', isFloat), '!((double)x < y)');
});

test('Phase 6 parity: analyseCfgWasm jump-threading, dominators & reducibility', () => {
  // 0 (empty goto 1) -> 1 (if -> 2, 3) -> 2 (goto 1 back-edge), 3 (end)
  const blocks = [
    { id: 0, items: [], term: { t: 'goto', to: 1 } },
    { id: 1, items: [{ code: 'x++;' }], term: { t: 'if', cond: 'x < 10', a: 2, b: 3 } },
    { id: 2, items: [{ code: 'sum += x;' }], term: { t: 'goto', to: 1 } },
    { id: 3, items: [{ code: 'return sum;' }], term: { t: 'end' } },
  ];
  const res = analyseCfgWasm(blocks, 0, () => false);
  assert.ok(res);
  assert.equal(res.entry, 1);
  assert.deepEqual(res.graph.rpo, [1, 3, 2]);
  assert.equal(res.graph.reducible, true);
  assert.equal(res.graph.dominates(1, 2), true);
  assert.equal(res.graph.backEdge(2, 1), true);
});

test('Phase 6 parity: structureStateMachine & structureLoops end-to-end match JS 1:1', () => {
  const smFunc = [
    'uint64 sub_6000(uint64 a1) {',
    '    uint64 x8 = 0;',
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (a1 < 10) {',
    '                __hex_state = 1u;',
    '                break;',
    '            }',
    '            __hex_state = 2u;',
    '            break;',
    '        case 1u:',
    '            x8 = x8 + a1;',
    '            a1 = a1 + 1;',
    '            __hex_state = 0u;',
    '            break;',
    '        case 2u:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
    '    return x8;',
    '}',
  ].join('\n');

  const r = runBoth(() => idaStyleText(smFunc));
  assert.deepEqual(r.wasmRes, r.jsRes);
  assert.ok(r.calls >= 1, `expected ida_structure calls >= 1, got ${r.calls}`);
  assert.equal(r.fallbacks, 0);
});

test('Phase 6 parity: analyseCfgWasm empty-goto 2-cycle memoization matches JS threadJumps', () => {
  const blocks = [
    { id: 0, items: [], term: { t: 'goto', to: 1 } },
    { id: 1, items: [], term: { t: 'goto', to: 0 } },
  ];
  const res = analyseCfgWasm(blocks, 0, () => false);
  assert.ok(res);
  assert.equal(res.entry, 1);
  assert.deepEqual(res.graph.rpo, [1]);
  assert.equal(blocks[0].term.to, 1);
  assert.equal(blocks[1].term.to, 1);
});

test('TEST-R6-004 WASM scratch allocations survive successive exported calls until reset', () => {
  const ex = getHexEngineExports();
  ex.hex_engine_scratch_reset();
  try {
    const first = ex.hex_engine_scratch_alloc(16);
    assert.ok(first > 0);
    const second = ex.hex_engine_scratch_alloc(8);
    assert.ok(second >= first + 16);
    ex.hex_engine_scratch_reset();
    assert.equal(ex.hex_engine_scratch_alloc(8), first);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});
