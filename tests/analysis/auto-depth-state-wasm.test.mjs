import test from 'node:test';
import assert from 'node:assert/strict';

import { scanDepthStateWasm } from '../../js/analysis/auto-depth-state-wasm.js';
import { findings } from '../../js/auto.js';
import { extraApiInfo } from '../../js/api-cross-binary-families.js';

test('scanDepthStateWasm returns empty result without requiring WASM when input is empty', () => {
  const res = scanDepthStateWasm([], null, []);
  assert.equal(res.total, 0);
  assert.deepEqual(res.matches, []);
});

test('scanDepthStateWasm enumerates real SymbolIndex addrs/names and fails closed with AUTO_WASM_REQUIRED', () => {
  const symbolIndexLike = {
    addrs: new BigUint64Array([0x1000n, 0x1004n]),
    names: ['glDepthFunc', 'glDepthMask'],
  };
  assert.throws(
    () => scanDepthStateWasm(symbolIndexLike, null, []),
    (err) => err?.code === 'AUTO_WASM_REQUIRED',
  );
});

test('auto.js findings() surfaces depth_state signal', () => {
  const strings = [
    { text: 'glDepthFunc', addr: 0x4000n, byteLen: 11 },
    { text: 'setDepthCompareFunction:', addr: 0x4010n, byteLen: 24 },
    { text: 'unrelated_text', addr: 0x4020n, byteLen: 14 },
  ];
  const program = {
    functionsReferencing: () => [{ addr: 0x5000n, site: 0x5010n }],
  };
  const symbols = {
    nameAt: () => 'render_pass',
  };
  const hits = findings(strings, program, symbols, 20);
  const depthHits = hits.filter((h) => h.id === 'depth_state');
  assert.equal(depthHits.length, 2);
  assert.equal(depthHits[0].status, 'referenced');
  assert.equal(depthHits[0].users[0].name, 'render_pass');
});

test('extraApiInfo exposes precise depth-state entries without misclassifying generic glEnable/glDisable', () => {
  assert.equal(extraApiInfo('glDepthFunc')?.id, 'gl_depth_func');
  assert.equal(extraApiInfo('glad_glDepthMask')?.id, 'gl_depth_mask');
  assert.equal(extraApiInfo('vkCmdSetDepthCompareOp')?.id, 'vk_depth_compare_op');
  assert.equal(extraApiInfo('OMSetDepthStencilState')?.id, 'd3d_om_set_depth_stencil_state');
  assert.equal(extraApiInfo('glEnable')?.id, 'opengl_es');
  assert.equal(extraApiInfo('glDisable')?.id, 'opengl_es');
  assert.equal(extraApiInfo('glDrawArrays')?.id, 'opengl_es');
});
