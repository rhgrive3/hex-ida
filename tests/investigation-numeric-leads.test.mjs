import test from 'node:test';
import assert from 'node:assert/strict';
import { __investigationInternalsForTests as service } from '../js/analysis/investigation-service.js';
import { formatCandidateReason } from '../js/ui/panels/investigation.js';

const normal = [{ addr:4n, score:30, reasons:[] }, { addr:8n, score:22, reasons:[] }, { addr:12n, score:4, reasons:[] }];
test('anonymous numeric evidence has visible slots but is not a pinpoint seed', () => {
  const result = service.withNumericLeads({ candidates:normal, total:60 }, { id:'level' },
    [{ addr:16n, site:20n }, { addr:16n, site:20n }, { addr:24n }, { addr:32n }], 3);
  assert.deepEqual(result.candidates.map(x => x.addr), [4n, 8n, 12n, 16n, 24n]);
  assert.deepEqual(result.semanticCandidates, normal);
  assert.equal(result.total, 60);
  assert.equal(result.numericLeadCount, 2);
  assert.equal(result.candidates[3].structuralOnly, true);
  assert.equal(result.candidates[3].score, 0);
  assert.match(formatCandidateReason(result.candidates[3].reasons[0]), /用途は未確認|purpose unverified/);
});

test('structural evidence cannot elevate existing confidence or leak across goals', () => {
  const ranked = { candidates:normal, total:60 };
  const result = service.withNumericLeads(ranked, { id:'score' }, [{ addr:8n, site:8n }], 3);
  assert.deepEqual(result.candidates.map(x => x.addr), [4n, 8n, 12n]);
  assert.equal(result.candidates[1].score, normal[1].score);
  assert.equal(result.candidates[1].reasons[0].points, 0);
  assert.equal(result.candidates[1].reasons[0].code, 'threshold-input-return');
  assert.deepEqual(normal[1].reasons, []);
  assert.equal(service.withNumericLeads(ranked, { id:'money' }, [{ addr:16n }], 3), ranked);
  assert.equal(service.withNumericLeads(ranked, { id:'level' }, [{ addr:16n }], 0), ranked);
});

test('numeric evidence reads the bound file and text region, not unbound cached bytes', async () => {
  const { buildWasmAnalysisInputs } = await import('../js/analysis/wasm-input-builder.js');
  const stub = {name:'__stub', section:'__stubs', exec:true, fileOffset:0, size:64, vmAddr:0x2000n};
  const text = {section:'__text', segment:'__TEXT', exec:true, fileOffset:64, size:64, vmAddr:0x2040n};
  const constants = {section:'__const', segment:'__TEXT', exec:false, fileOffset:128, size:64, vmAddr:0x2080n};
  const bytes = Uint8Array.from({length:192}, (_, i) => i);
  const blob = new Blob([bytes]);
  const app = {
    backend:{file:blob, image:{obsolete:true}},
    codeBytes:new Uint8Array([1, 2, 3]),
    dataSections:[{name:'obsolete', bytes:new Uint8Array(), va:0n}],
    store:{get:(key) => ({regions:[stub,text,constants], architecture:'arm64'})[key]},
  };
  const result = await buildWasmAnalysisInputs(app, { fileBackedOnly:true });
  assert.equal(result.textLo, 0x2000n);
  assert.equal(result.textVa, 0x2040n);
  assert.deepEqual(result.codeBytes, bytes.subarray(64, 128));
  assert.deepEqual(result.dataSections.map(s => [s.name, s.va, s.bytes]), [
    ['__TEXT.__const', 0x2080n, bytes.subarray(128)],
  ]);
});

test('numeric discovery can use a known next function as a scan window, not an extent claim', () => {
  const exact = { start:4n, end:8n };
  const program = {
    functionRange:(at) => at < 8n ? exact : null,
    functionStartOf:(at) => at >= 8n && at < 20n ? 8n : null,
    symbols:{nextFunctionStart:(at) => at === 8n ? 20n : null},
    callersOf:() => [],
  };
  const view = service.numericLeadProgram(program);
  assert.equal(view.functionRange(4n), exact);
  assert.deepEqual(view.functionRange(16n), { start:8n, end:20n });
  assert.equal(view.functionRange(20n), null);
  assert.equal(program.functionRange(16n), null);
});

test('numeric evidence never borrows bytes from a neighboring slice or uses an unbound VA', async () => {
  const { buildWasmAnalysisInputs } = await import('../js/analysis/wasm-input-builder.js');
  const code = {section:'__text', segment:'__TEXT', exec:true, fileOffset:64, size:32, vmAddr:0x2000n};
  const outOfSlice = {section:'__const', segment:'__TEXT', fileOffset:140, size:32, vmAddr:0x4000n};
  const writable = { ...outOfSlice, fileOffset:96, write:true };
  const file = new Blob([new Uint8Array(192)]);
  const app = {
    backend:{file},
    currentSlice:() => ({offset:64, size:64}),
    store:{get:(key) => ({regions:[code,outOfSlice,writable], architecture:'arm64'})[key]},
  };
  const bounded = await buildWasmAnalysisInputs(app, {fileBackedOnly:true});
  assert.equal(bounded.codeBytes.length, 32);
  assert.equal(bounded.dataSections, null);
  code.fileOffset = 104;
  assert.equal((await buildWasmAnalysisInputs(app, {fileBackedOnly:true})).codeBytes, null);
  code.fileOffset = 64;
  delete code.vmAddr;
  const unbound = await buildWasmAnalysisInputs(app, {fileBackedOnly:true});
  assert.equal(unbound.codeBytes, null);
  assert.equal(unbound.textVa, null);
});
