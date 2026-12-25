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

test('preset scans reuse the bound file bytes until the file, slice, or regions change', async () => {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const { compileGoal } = await import('../js/goalc.js');
  const { ProgramIndex } = await import('../js/program.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const text = {id:'text', section:'__text', segment:'__TEXT', exec:true, fileOffset:0, size:0x40, vmAddr:0x2000n};
  const symbols = new SymbolIndex({ funcs:[0x2000n], regions:[text] });
  const program = new ProgramIndex({ regions:[text] }, symbols, text);
  const reads = [];
  const fileOf = (length) => {
    const blob = new Blob([new Uint8Array(length)]);
    return { size:blob.size, slice(start, end) { reads.push([start, end]); return blob.slice(start, end); } };
  };
  const state = { regions:[text], architecture:'arm64', sliceIndex:0 };
  const app = {
    backend:{ gen:1, file:fileOf(0x40) }, symbols, program,
    store:{ get:(key) => state[key] ?? null }, codeRegion:() => text,
    analysisQueries:{ binaryInfo:async () => ({}) },
  };
  const investigation = new InvestigationService(app);
  const { captureAnalysisBinding, completenessFor } = service;
  investigation.prepareGoal = async (goal) => {
    const context = { snapshotId:'s', snapshot:{ snapshotId:'s' }, strings:Object.assign([], { complete:true }),
      program, symbols, region:text, shapes:null, fields:null, goal,
      binding:captureAnalysisBinding(app, { program }) };
    context.completeness = completenessFor(context);
    return Object.freeze(context);
  };
  const run = (presetId) => investigation.investigate(compileGoal('', { presetId }).goal, { budget:{ pinpoint:0 } });

  await run('score');
  const first = reads.length;
  assert.ok(first > 0, 'the first threshold scan reads the bound file');
  await run('score');
  await run('hp');
  assert.equal(reads.length, first, 'later presets for the same binding do not re-read the file');

  state.regions = [{ ...text }];
  await run('score');
  assert.ok(reads.length > first, 'a new region table is a cache miss');
  const second = reads.length;
  app.backend.file = fileOf(0x40);
  await run('score');
  assert.ok(reads.length > second, 'a different file is a cache miss');
});

test('REG-STRUCTURAL-BINDING: an architecture change invalidates an in-flight overview', async () => {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const { ProgramIndex } = await import('../js/program.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const region = {id:'code',section:'.text',exec:true,fileOffset:0,size:64n,vmAddr:0x1000n};
  const state = {architecture:'arm64',regions:[region],sliceIndex:0};
  const symbols = new SymbolIndex({funcs:[0x1000n],regions:state.regions});
  const program = new ProgramIndex({regions:state.regions},symbols,region);
  let change = false;
  const app = {
    backend:{gen:1,file:new Blob([new Uint8Array(64)])},symbols,program,
    codeRegion:()=>region,store:{get:key=>state[key] ?? null},ensureRecognition:async()=>null,
    analysisQueries:{binaryInfo:async()=>{if(change)state.architecture='x86_64';return {};}},
  };
  const investigation = new InvestigationService(app);
  investigation.prepareGoal = async goal => ({
    snapshotId:'s',snapshot:{snapshotId:'s'},strings:[],program,symbols,region,goal,
    binding:service.captureAnalysisBinding(app,{program}),completeness:{complete:true,reasons:[]},
  });
  const initial = await investigation.overview();
  assert.deepEqual(initial.report.structuralLeads,[]);
  change = true;
  await assert.rejects(investigation.overview(),{code:'ANALYSIS_SNAPSHOT_STALE'});
  assert.equal(service.analysisBindingCurrent(app,initial.context.binding),false);
});

test('REG-OVERVIEW-RAW: overview reads the bound slice once, preserving file-only boundaries', async () => {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const { ProgramIndex } = await import('../js/program.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const region = {id:'code',section:'.text',exec:true,fileOffset:0,size:64n,vmAddr:0x1000n};
  const data = {section:'.rodata',fileOffset:64,size:64n,vmAddr:0x1100n};
  const state = {architecture:'arm64',regions:[region,data,{...data,write:true,fileOffset:128}],sliceIndex:0};
  const symbols = new SymbolIndex({funcs:[0x1000n],regions:state.regions});
  const program = new ProgramIndex({regions:state.regions},symbols,region);
  const bytes = Uint8Array.from({length:192},(_,i)=>i);
  const blob = new Blob([bytes]);
  let reads = 0;
  const file = {size:blob.size,slice(start,end){ ++reads; return blob.slice(start,end); }};
  const app = {
    backend:{gen:1,file},symbols,program,
    codeRegion:()=>region,store:{get:key=>state[key] ?? null},ensureRecognition:async()=>null,
    analysisQueries:{binaryInfo:async()=>({})},
  };
  const investigation = new InvestigationService(app);
  investigation.prepareGoal = async goal => ({
    snapshotId:'s',snapshot:{snapshotId:'s'},strings:[],program,symbols,region,goal,
    binding:service.captureAnalysisBinding(app,{program}),completeness:{complete:true,reasons:[]},
  });
  const result = await investigation.overview();
  assert.deepEqual(result.report.structuralLeads,[]);
  assert.equal(reads,1);
  assert.deepEqual(investigation.fileBackedInput.input.codeBytes,bytes.subarray(0,64));
  assert.deepEqual(investigation.fileBackedInput.input.dataSections.map(section=>section.bytes),[bytes.subarray(64,128)]);
});

test('REG-OVERVIEW-RAW: packed file projection excludes unbound code, writable and neighboring slices', async () => {
  const { buildWasmAnalysisInputs } = await import('../js/analysis/wasm-input-builder.js');
  const text = {section:'.text',exec:true,fileOffset:0,size:64n,vmAddr:0x1000n};
  const data = {section:'.rodata',fileOffset:64,size:64n,vmAddr:0x1100n};
  const size = 34*1024*1024;
  const regions = [text,data,{...data,write:true,fileOffset:128},{...data,fileOffset:size}];
  const app = {
    currentSlice:()=>({offset:0,size}),
    backend:{file:{size:size+64,slice:(start,end)=>new Blob([new Uint8Array(end-start).fill(9)])}},
    store:{get:key=>({architecture:'arm64',regions})[key]},
  };
  const options = {autoWasm:true,captureFileProjection:true};
  const expected = await buildWasmAnalysisInputs(app,{autoWasm:true,fileBackedOnly:true});
  const full = await buildWasmAnalysisInputs(app,options);
  assert.deepEqual(full.fileProjection,service.compactFileBackedProjection(expected,true));
  assert.equal(full.fileProjection.dataSections.length,1);
  assert.equal(full.dataSections.length,3);
  const wrongRegion = {...text,section:'__stubs',fileOffset:128};
  assert.equal((await buildWasmAnalysisInputs(app,{...options,region:wrongRegion})).fileProjection,null);
  app.codeBytes = new Uint8Array(64);
  assert.equal((await buildWasmAnalysisInputs(app,options)).fileProjection,null);
  delete app.codeBytes;
  text.fileOffset = size;
  assert.equal((await buildWasmAnalysisInputs(app,options)).fileProjection,null);
});
