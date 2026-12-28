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
  // PR #10225: test both the freshly built export and explicit unavailability.
  const result = scanDepthStateWasm(symbolIndexLike, null, []);
  assert.equal(result.matches[0]?.name, symbolIndexLike.names[0]);
  assert.equal(result.matches[0]?.addr, symbolIndexLike.addrs[0]);
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(
      () => scanDepthStateWasm(symbolIndexLike, null, []),
      (err) => err?.code === 'AUTO_WASM_REQUIRED',
    );
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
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

test('PR #10225: automatic findings use string xrefs even after a full page of symbols', async () => {
  const { autoAnalyze } = await import('../../js/auto.js');
  const symbols = { addrs: new BigUint64Array(131072), names: Array(131072).fill('x'), nameAt: () => 'renderer', functions: () => [] };
  const program = {
    functionsReferencing: (addr, size) => addr === 0x6000n && size === 11n ? [{addr:0x4000n, site:0x4010n}] : [],
    callersOf: () => [], calleesOf: () => [], functionRange: () => null,
  };
  const report = await autoAnalyze({
    strings: [{text:'glDepthFunc', addr:0x6000n, byteLength:11}, {text:'glEnable', addr:0x6100n}],
    symbols, program, deepLimit:0, goals:[],
  });
  assert.equal(report.depthState.total, 1);
  const findings = report.findings.filter(item => item.id === 'depth_state');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].status, 'referenced');
  assert.equal(findings[0].users[0].name, 'renderer');
});

test('PR #10225: a required engine error during caller lookup cannot be hidden', () => {
  const program = { callersOf() { throw Object.assign(new Error('required'), {code:'AUTO_WASM_REQUIRED'}); } };
  assert.throws(() => scanDepthStateWasm([{addr:1n, name:'glDepthFunc'}], program), {code:'AUTO_WASM_REQUIRED'});
});

test('PR #10225: a later referenced string precedes both graphics caps, with native span validation', async () => {
  const { autoAnalyze } = await import('../../js/auto.js');
  const symbols = {
    addrs: BigUint64Array.from({length:70}, (_, i) => BigInt(i + 1)),
    names: Array(70).fill('glDepthMask'), nameAt: () => 'render', functions: () => [],
  };
  const probes = [];
  const program = {
    functionsReferencing(addr, size) {
      if (addr === 0x5000n || addr === 0x6000n) probes.push([addr,size]);
      return addr === 0x6000n && size === 11n ? [{addr:0x4000n, site:0x4010n}] : [];
    },
    callersOf: () => [], calleesOf: () => [], functionRange: () => null,
  };
  const strings = [{text:'glDepthFunc', addr:0x5000n, byteLength:80}, {text:'glDepthFunc', addr:0x6000n, byteLength:11}];
  const direct = scanDepthStateWasm(symbols, program, strings, {maxMatches:1});
  assert.deepEqual(probes, [[0x6000n, 11n]]);
  assert.equal(direct.matches[0].addr, 0x6000n);
  const report = await autoAnalyze({strings, symbols, program, deepLimit:0, goals:[]});
  assert.equal(report.depthState.total, 64);
  assert.equal(report.depthState.byKind.depthFunc, 1);
  assert.equal(report.depthState.byKind.depthWrite, 63);
  assert.equal(report.depthState.matches[0].addr, 0x6000n);
  const hits = report.findings.filter(f => f.id === 'depth_state');
  assert.equal(hits.length, 12);
  assert.equal(hits[0].status, 'referenced');
  assert.equal(hits[0].addr, 0x6000n);
});
