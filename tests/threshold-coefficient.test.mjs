import test from 'node:test';
import assert from 'node:assert/strict';
import { findThresholdCoefficientsWasm } from '../js/analysis/auto-threshold-wasm.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { findThresholdCoefficients as reference } from '../js/analysis/threshold-coefficient.js';

async function findThresholdCoefficients(input) {
  const before=getWasmCallCount('auto_threshold');
  const native=await findThresholdCoefficientsWasm(input);
  assert.ok(getWasmCallCount('auto_threshold')>before);
  assert.deepEqual(native,await reference(input));
  return native;
}

const base = 0x109004000n;
const table = base + 0x1000n;
const arg = 4, key = 24, pointer = 11, threshold = 17;
const scale = 13, intermediate = 20, otherFactor = 3;
const NOP = 0xd503201f;
const RET = 0xd65f03c0;
const branch = (d, condition) => 0x54000000 | ((d & 0x7ffff) << 5) | condition;
const jump = (d) => 0x14000000 | (d & 0x3ffffff);
const move = (reg, src) => 0xaa0003e0 | (src << 16) | reg;
const adrp = (reg) => 0xb0000000 | reg;
const addImm = (dest, src, imm) => 0x91000000 | (imm << 10) | (src << 5) | dest;
const ldrPost = (dest, src, bytes, wide) => (wide ? 0xf8400400 : 0xb8400400) | (bytes << 12) | (src << 5) | dest;
const ldurFloat = (dest, src, disp, wide) => (wide ? 0xfc400000 : 0xbc400000) | ((disp & 511) << 12) | (src << 5) | dest;
const mul = (dest, left, right, wide) => (wide ? 0x1e600800 : 0x1e200800) | (right << 16) | (left << 5) | dest;
const fcvt = (dest, src, wide) => (wide ? 0x9e790000 : 0x1e390000) | (src << 5) | dest;

function setup({ wide = false, binary = null, values = null, area = '.rodata.strange', wrongBound = false, signal } = {}) {
  const stride = wide ? 24 : 12;
  const cases = values ?? (wide ? [[-10n, 0.125], [19n, -1.25], [104n, 4], [0x7fffffffffffffffn, 10]]
    : [[1227, 2.75], [321, 2], [49, 1.5], [0, 1]]);
  const constData = new Uint8Array(stride * cases.length);
  const dv = new DataView(constData.buffer);
  for (let i = 0; i < cases.length; i++) {
    const [key, coef] = cases[i];
    if (wide) { dv.setBigInt64(i * stride, key, true); dv.setFloat64(i * stride + stride - 8, coef, true); }
    else { dv.setUint32(i * stride, key, true); dv.setFloat32(i * stride + stride - 4, coef, true); }
  }
  let words = [
    0xd503233f, // paciasp
    move(key, arg), // preserve ABI argument across calls
    0x94000008, // BL to opaque helper; model ABI register clobber, not its body
    branch(10, 0), // early-return path bypasses the entire lookup
    adrp(pointer),
    addImm(pointer, pointer, 0),
    NOP, // no dependence on the materialization, load and compare being adjacent
    ldrPost(threshold, pointer, stride, wide),
    NOP,
    (wide ? 0xeb00001f : 0x6b00001f) | (threshold << 16) | (key << 5), // cmp key, threshold
    branch(-3, wide ? 12 : 3), // signed ascending or unsigned descending, reversed operands
    ldurFloat(scale, pointer, wide ? -8 : -4, wide),
    mul(intermediate, otherFactor, scale, wide),
    fcvt(2, intermediate, wide),
    RET,
  ];
  if (binary) words = binary(words) ?? words;
  const codeBytes = new Uint8Array(words.length * 4);
  const code = new DataView(codeBytes.buffer);
  words.forEach((w, i) => code.setUint32(4 * i, w, true));
  return {
    codeBytes,
    textLo:base,
    dataSections:[{ name:area, va:table, bytes:constData }],
    signal,
    program:{ functionRange:() => ({ start:base, end:base + BigInt(wrongBound ? 11 * 4 : 4 * words.length) }) },
  };
}

test('finds structurally linked key argument and unsigned descending float table ending in zero', async () => {
  assert.deepEqual(await findThresholdCoefficients(setup()), [{
    addr:base, site:base + 28n, table, keyArg:arg, keyBits:32, rowCount:4, conversionSite:base + 52n,
  }]);
});

test('handles independently encoded signed ascending 64-bit keys, doubles and padded records', async () => {
  const results = await findThresholdCoefficients(setup({ wide:true }));
  assert.equal(results[0]?.keyBits, 64);
  assert.equal(results[0]?.keyArg, arg);
  assert.equal(results[0]?.rowCount, 4);
});

test('rejects a disconnected conversion, even when otherwise identical instructions exist', async () => {
  const input = setup({binary(words) { words[13] = fcvt(2, otherFactor, false); }});
  assert.deepEqual(await findThresholdCoefficients(input), []);
  const overwritten = setup({binary(words) { words.splice(13, 0, 0x1e2e1000 | intermediate); }});
  assert.deepEqual(await findThresholdCoefficients(overwritten), []);
});

test('requires matching table base and a definite entry arg along all branches', async () => {
  for (const binary of [
    (w) => { w[4] = adrp(pointer - 1); },
    (w) => { w[3] = branch(4, 0); }, // alternate edge skipping table materialization
    (w) => { w[3] = branch(6, 0); }, // alternate edge entering the comparison
    (w) => { w[6] = move(key, 0); }, // argument is caller-saved and was clobbered by the BL
    (w) => { w[6] = jump(2); }, // bypass the key load
    (w) => { w[6] = 0xd61f0200; }, // unresolved indirect jump
  ]) assert.deepEqual(await findThresholdCoefficients(setup({ binary })), []);
});

test('requires a bounded function range and one non-writable constant section', async () => {
  assert.deepEqual(await findThresholdCoefficients(setup({ wrongBound:true })), []);
  assert.deepEqual(await findThresholdCoefficients(setup({ area:'.data' })), []);
  const overlap = setup();
  overlap.dataSections.push({ ...overlap.dataSections[0], name:'.data' });
  assert.deepEqual(await findThresholdCoefficients(overlap), []);
  overlap.dataSections[1].va += 10n; // second section starts inside the verified footprint
  assert.deepEqual(await findThresholdCoefficients(overlap), []);
});

test('rejects incomplete or inconsistent table bytes instead of assigning a semantic confidence', async () => {
  for (const values of [
    [[112, 3], [222, 2], [0, 1]],
    [[222, 3], [112, 2], [2, 1]],
    [[222, 3], [112, NaN], [0, 1]],
    [[222, 3], [112, Infinity], [0, 1]],
    [[222, 3], [112, 3e-43], [0, 1]],
  ]) assert.deepEqual(await findThresholdCoefficients(setup({ values })), []);
});

test('honors cancellation before the producer runs', async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(findThresholdCoefficients(setup({ signal })), { name:'AbortError' });
});

test('REG-AUTO-STRUCTURE: anonymous evidence is available without a preset or domain claim', async () => {
  const {__investigationInternalsForTests:service} = await import('../js/analysis/investigation-service.js');
  const input = setup({wide:true});
  const program = {...input.program,callersOf:()=>[]};
  const options = {...input,architecture:'arm64',textVa:base,textLo:base-64n};
  const leads = await service.overviewStructuralLeads(options,program);
  assert.equal(leads.length,1);
  assert.equal(leads[0].addr,base);
  assert.equal(leads[0].reasons[0].code,'threshold-coefficient');
  assert.equal(leads[0].structuralOnly,true);
  assert.equal(leads[0].score,0);
  assert.equal(leads[0].goal,undefined);
  assert.deepEqual(await service.overviewStructuralLeads({...options,architecture:'x86_64'},program),[]);
  assert.deepEqual(await service.overviewStructuralLeads({...options,dataSections:[]},program),[]);
  await assert.rejects(service.overviewStructuralLeads(options,program,AbortSignal.abort()),{name:'AbortError'});
});

test('REG-THRESHOLD-BATCH: loop across a window boundary, cancellation and a predecessor on a remote page', async () => {
  const input = setup({area:'__TEXT.__const', binary(w) {
    w[3] = branch(2100 - 3, 0);
    while (w.length < 2100) w.push(NOP);
    w.push(jump(4 - 2100));
  }});
  const shift = 1024 * 1024 - 40;
  const codeBytes = new Uint8Array(shift + input.codeBytes.length);
  codeBytes.set(input.codeBytes, shift);
  input.codeBytes = codeBytes;
  input.textLo -= BigInt(shift);
  assert.equal((await findThresholdCoefficients(input))[0]?.site, base + 28n);

  const controller = new AbortController();
  const pending = findThresholdCoefficientsWasm({...input, signal:controller.signal});
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
});

test('REG-THRESHOLD-BATCH: entry and trial budgets are independent', async () => {
  for (const accepted of [false, true]) {
    const input = setup({area:accepted ? '.rdata' : '.data'});
    const copies = new Uint8Array(64 * 140);
    for (let i = 0; i < copies.length; i += 64) copies.set(input.codeBytes, i);
    input.codeBytes = copies;
    let ranges = 0;
    input.program.functionRange = site => {
      ranges++;
      return {start:site - 28n, end:site + 32n};
    };
    const result = await findThresholdCoefficients(input);
    assert.equal(result.length, accepted ? 32 : 0);
    assert.equal(ranges, 2 * (accepted ? 32 : 129)); // Native and manual.
  }
});

test('REG-THRESHOLD-BATCH: a wrapped ADRP cannot alias a constant section', async () => {
  const input = setup();
  input.textLo = 0xfffffffffffff000n;
  input.dataSections[0].va = 0n;
  input.program.functionRange = () => ({start:input.textLo, end:input.textLo + 60n});
  assert.deepEqual(await findThresholdCoefficients(input), []);
});

test('REG-THRESHOLD-BATCH: automatic discovery never retries in JS', async () => {
  const saved = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    await assert.rejects(findThresholdCoefficientsWasm(setup()), {code:'AUTO_WASM_REQUIRED'});
  } finally {
    if (saved === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = saved;
  }
});
