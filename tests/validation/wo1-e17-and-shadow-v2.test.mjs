import test from 'node:test';
import assert from 'node:assert/strict';

import { postprocessWasmGeneralC } from '../../js/core/hex-engine-bridge.js';
import {
  WO1_METRIC_KEYS,
  extractWo1FunctionMetrics,
  compareQualityReportsV2,
} from '../../tools/decompiler/ir-quality-compare.mjs';

test('WO-1 E17: postprocessWasmGeneralC bypasses legacy JS post-processing when emitterId === 1', () => {
  const irV2Output = [
    'int64_t add_one(int64_t a1) {',
    '    int64_t v1 = a1 + 1;',
    '    return v1;',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(irV2Output, {
    emitterId: 1,
    rawName: 'add_one',
    functionPrototype: { returnType: 'uint64_t', args: [{ type: 'uint64_t', name: 'x' }] },
  });

  assert.equal(res.bypassedForIrV2, true);
  assert.equal(res.text, irV2Output, 'IR v2 output must pass through verbatim');
  assert.equal(res.addedLines, 0);
  assert.equal(res.bodyAddedLines, 0);
  assert.deepEqual(res.lines, irV2Output.split('\n'));
});

test('WO-1 E17: postprocessWasmGeneralC also honors emitMeta.emitterId === 1', () => {
  const irV2Output = 'void noop(void) {\n    return;\n}';
  const res = postprocessWasmGeneralC(irV2Output, { emitMeta: { emitterId: 1 } });
  assert.equal(res.bypassedForIrV2, true);
  assert.equal(res.text, irV2Output);
});

test('WO-1 Stage S-b: compareQualityReportsV2 evaluates undeclared_count, empty_blocks, unknown_arg_calls, and clang_fail', () => {
  assert.deepEqual(WO1_METRIC_KEYS, [
    'undeclared_count',
    'empty_blocks',
    'unknown_arg_calls',
    'clang_fail',
  ]);

  const goodC = 'int64_t f(int64_t a1) {\n  int64_t v1 = a1 + 1;\n  return v1;\n}\n';
  const badC = 'int64_t f(int64_t a1) {\n  if (a1) {}\n  return v99;\n}\n';

  const goodMetrics = extractWo1FunctionMetrics({ id: 'f', pseudocode: goodC }, { runClang: false });
  assert.equal(goodMetrics.undeclared_count, 0);
  assert.equal(goodMetrics.empty_blocks, 0);
  assert.equal(goodMetrics.unknown_arg_calls, 0);

  const badMetrics = extractWo1FunctionMetrics({ id: 'f', pseudocode: badC }, { runClang: false });
  assert.equal(badMetrics.undeclared_count, 1);
  assert.equal(badMetrics.empty_blocks, 1);

  const cmp = compareQualityReportsV2(
    { functions: [{ id: 'f', name: 'f', pseudocode: badC }] },
    { functions: [{ id: 'f', name: 'f', pseudocode: goodC }] },
    { runClang: false },
  );
  assert.equal(cmp.schema_version, 2);
  assert.equal(cmp.worse_function_count, 1);
  assert.equal(cmp.worse_ratio, 1);
  assert.ok(cmp.worse_functions[0].worse_metrics.includes('undeclared_count'));
  assert.ok(cmp.worse_functions[0].worse_metrics.includes('empty_blocks'));
});
