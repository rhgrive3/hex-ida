import assert from 'node:assert/strict';
import test from 'node:test';
import { traceThresholdSources } from '../js/analysis/threshold-source.js';
import { ProgramIndex } from '../js/program.js';

const base = 0x100000000n;
const producer = 0x100;
const consumer = 0x120;
const other = 0x140;
const mov = (dst, src, narrow = false) => (narrow ? 0x2a0003e0 : 0xaa0003e0) | (src << 16) | dst;
const blr = 0xd63f0100;
const nop = 0xd503201f;
const ret = 0xd65f03c0;
const branch = (opcode, pc, to) => opcode | (((to - pc) / 4) & 0x03ffffff);
const call = (pc, to) => branch(0x94000000, pc, to);
const tail = (pc, to) => branch(0x14000000, pc, to);
const cbz = (pc, to, reg) => 0xb4000000 | ((((to - pc) / 4) & 0x7ffff) << 5) | reg;
const va = (off) => base + BigInt(off);

function fixture(words, site, { keyBits, callerEnd = words.length * 4, producerStart = producer } = {}) {
  // Deliberately exercise a nonzero Uint8Array byteOffset.
  const bytes = new Uint8Array(8 + 0x160).subarray(8);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  for (const [i, w] of words.entries()) view.setUint32(i * 4, w, true);
  const functionRange = (addr) => {
    const off = Number(addr - base);
    return [[0, callerEnd], [producerStart, producer + 4], [consumer, consumer + 12], [other, other + 4]]
      .map(([start,end]) => ({start:va(start),end:va(end)})).find((f) => f.start <= addr && f.end > addr && off >= 0);
  };
  return { codeBytes:bytes, textLo:base, anchors:[{ addr:va(consumer), site:va(consumer + 4), keyArg:1, keyBits }],
    program:{ functionRange, callersOf:() => [{ addr:base, site:va(site) }] } };
}

test('finds a must-origin across alternate control flow and an indirect call', () => {
  const words = [call(0,producer), mov(22,0), cbz(8,16,5), blr, mov(1,22), call(20,consumer), ret];
  assert.deepEqual(traceThresholdSources(fixture(words,20)), [
    { addr:va(producer), site:base, consumer:va(consumer), consumerSite:va(20), keyArg:1 },
  ]);
});

test('rejects a bypass or one-path conflicting overwrite, including W/X alias writes', () => {
  assert.deepEqual(traceThresholdSources(fixture([cbz(0,12,5), call(4,producer), mov(22,0),
    mov(1,22), call(16,consumer), ret],16)), []);
  assert.deepEqual(traceThresholdSources(fixture([call(0,producer), mov(22,0), cbz(8,16,5),
    mov(22,31,true), mov(1,22), call(20,consumer), ret],20,{keyBits:32})), []);
  assert.deepEqual(traceThresholdSources(fixture([call(0,producer), mov(22,0), cbz(8,16,5),
    call(12,other), mov(1,0), call(20,consumer), ret],20)), []);
});

test('kills caller-saved registers across opaque calls and unknown instructions', () => {
  assert.deepEqual(traceThresholdSources(fixture([call(0,producer), mov(10,0), blr,
    mov(1,10), call(16,consumer), ret],16)), []);
  assert.deepEqual(traceThresholdSources(fixture([call(0,producer), mov(22,0), 0xffffffff,
    mov(1,22), call(16,consumer), ret],16)), []);
  assert.deepEqual(traceThresholdSources(fixture([call(0,producer), mov(22,0), 0xd61f0100,
    mov(1,22), call(16,consumer), ret],16)), []);
});

test('accepts tail transfers and narrow copies only when width matches the proven key', () => {
  const words = [call(0,producer), mov(22,0,true), nop, mov(1,22,true), tail(16,consumer)];
  assert.deepEqual(traceThresholdSources(fixture(words,16)), []);
  assert.equal(traceThresholdSources(fixture(words,16,{keyBits:32}))[0]?.consumerSite, va(16));
});

test('does not trust stale edge hints, interior producer targets, or truncated ranges', () => {
  const words = [call(0,producer), mov(1,0), call(8,consumer), ret];
  assert.deepEqual(traceThresholdSources(fixture(words,4)), []);
  assert.deepEqual(traceThresholdSources(fixture(words,8,{producerStart:producer-4})), []);
  assert.deepEqual(traceThresholdSources(fixture(words,8,{callerEnd:12})), []);
});

test('does not reject harmless unreachable alignment bytes, but honors abort', () => {
  const words = [call(0,producer), mov(1,0), call(8,consumer), ret, 0xffffffff, nop];
  const input = fixture(words,8);
  assert.equal(traceThresholdSources(input).length, 1);
  assert.deepEqual(traceThresholdSources({ ...input, signal:AbortSignal.abort() }), []);
});


test('real ProgramIndex edges and addr-only adapters preserve the same register-origin witness', () => {
  const words=[call(0,producer),mov(1,0),call(8,consumer),ret];
  const input=fixture(words,8);
  const expected=[{addr:va(producer),site:base,consumer:va(consumer),consumerSite:va(8),keyArg:1}];
  assert.deepEqual(traceThresholdSources(input),expected);
  const symbols={functionCount:4,functionAt:input.program.functionRange};
  const program=new ProgramIndex({callCount:2,callFrom:BigUint64Array.from([base,va(8)]),
    callTo:BigUint64Array.from([va(producer),va(consumer)]),callKind:Uint8Array.from([0,0])},
    symbols,{id:'text',vmAddr:base,size:BigInt(input.codeBytes.length)});
  const rows=program.callersOf(va(consumer),{include:['direct','tail'],limit:24});
  assert.equal(rows[0].addr,base);
  assert.deepEqual(traceThresholdSources({...input,program}),expected);
  assert.deepEqual(traceThresholdSources({...input,program:{functionRange:input.program.functionRange,callersOf:()=>[{from:base,site:va(8)}]}}),expected);
  assert.deepEqual(traceThresholdSources({...input,program:{functionRange:input.program.functionRange,callersOf:()=>[{addr:base,from:va(other),site:va(8)}]}}),[]);
});

test('automatic threshold sources preserve conservative CFG joins, widths and caller evidence in WASM', async () => {
  const {traceThresholdSourcesWasm} = await import('../js/analysis/auto-threshold-sources.js');
  const {getWasmCallCount} = await import('../js/core/wasm-telemetry.js');
  const before = getWasmCallCount('auto_threshold_sources');
  const input = fixture([call(0,producer),mov(22,0),cbz(8,16,5),blr,mov(1,22),call(20,consumer),ret],20);
  const repeated = {...input,anchors:[...input.anchors,...input.anchors],program:{...input.program,
    callersOf:() => [{addr:base,site:va(20)},{from:base,site:va(20)}]}};
  const tailBody = [call(0,producer),mov(22,0,true),mov(1,22,true),tail(12,consumer)];
  const cases = [
    input, repeated, {...input,signal:AbortSignal.abort()},
    {...input,program:{...input.program,callersOf:()=>[{addr:base,from:va(other),site:va(20)}]}},
    fixture([cbz(0,12,5),call(4,producer),mov(22,0),mov(1,22),call(16,consumer),ret],16),
    fixture([call(0,producer),mov(22,0),cbz(8,16,5),mov(22,31,true),mov(1,22),call(20,consumer),ret],20),
    fixture([call(0,producer),mov(10,0),blr,mov(1,10),call(16,consumer),ret],16),
    fixture([call(0,producer),mov(22,0),0xffffffff,mov(1,22),call(16,consumer),ret],16),
    fixture([call(0,producer),mov(1,0),cbz(8,4,5),call(12,consumer),ret],12),
    fixture([call(0,producer),mov(1,0),call(8,consumer),ret],8,{producerStart:producer-4}),
    fixture([call(0,producer),mov(1,0),call(8,consumer),ret],8,{callerEnd:12}),
    fixture(tailBody,12),fixture(tailBody,12,{keyBits:32}),
  ];
  for (const c of cases) assert.deepEqual(traceThresholdSourcesWasm(c),traceThresholdSources(c));
  assert.equal(traceThresholdSourcesWasm(repeated).length,1);
  assert.ok(getWasmCallCount('auto_threshold_sources')>before);
  const previous=globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE='js';
    assert.throws(() => traceThresholdSourcesWasm(input),{code:'AUTO_WASM_REQUIRED'});
  } finally {
    if (previous===undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=previous;
  }
});
