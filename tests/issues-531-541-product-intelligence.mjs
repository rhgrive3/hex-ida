import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHexToolRegistry } from '../js/ai/tools/registry.js';
import { autoAnalyze } from '../js/auto.js';

const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const ctx = fs.readFileSync(new URL('../js/ai/ui/hex-context-legacy.js', import.meta.url), 'utf8');
const panels = fs.readFileSync(new URL('../js/panels-base.js', import.meta.url), 'utf8');

assert.match(app, /this\.swiftModel = null;[\s\S]*this\.recognition = null;/, 'slice reset must invalidate Swift and recognition state');
// #531/#541: symbol readiness warms Swift. Objective-C metadata and
// recognition are demand-driven since cb0f31eb4.
const ready = app.match(/this\.symbolsReady = this\.analysisBaseSymbolsReady\.then\([\s\S]*?\}\)\.catch/)[0];
assert.match(ready, /this\.ensureSwift\(\{ priority: 'background' \}\)/);
assert.doesNotMatch(ready, /this\.ensure(?:Objc|Recognition)/);
assert.match(app, /await this\.ensureObjc\(sliceIndex, \{ priority: 'background', signal \}\)/);
assert.match(app, /knowledgeLimit[\s\S]*knowledge\?\.propagate\?\.\(records\[i\]\.fingerprint[\s\S]*knowledgeComplete/, 'global recognition must use a separate bounded KnowledgeDB reidentification budget');
assert.match(panels, /recognition = await app\.ensureRecognition[\s\S]*shapes, cryptoScan, recognition/, 'Auto Analysis must receive global recognition truth');
assert.match(ctx, /get knowledge\(\)/, 'AI context must expose KnowledgeDB');
assert.match(ctx, /async searchFunctions[\s\S]*app\.ensureRecognition/, 'AI function search must use product recognition ranking');
assert.match(ctx, /resolveSwiftDispatch/, 'AI context must expose Swift dispatch');
assert.match(ctx, /swiftRuntimeIndex: app\.swiftRuntime/, 'Decompiler context must receive Swift runtime index');

// #541: the typed Swift adapter remains available to the workbench.
// The AI registry now routes dispatch through a scoped query by callsite.
const {createHexAIContext} = await import('../js/ai/ui/hex-context.js');
const { buildSwiftRuntimeIndex, resolveSwiftDispatch } = await import('../js/swift.js');
const swiftModel = {
  complete:true,
  types:[{address:0x1000n,name:'T'}],
  protocols:[{address:0x2000n,name:'P'}],
  conformances:[{typeReferenceKind:0,typeRef:0x1000n,protocol:0x2000n,witnessTable:0x3000n}],
  witnessTables:[{address:0x3000n,entries:[{index:2,target:0x1234n}]}],
};
const index = buildSwiftRuntimeIndex(swiftModel);
const context = createHexAIContext({
  store:new Map(), swiftModel,
  resolveSwiftCall:call=>resolveSwiftDispatch(index,call),
});
const witness = {kind:'witness',typeName:'T',protocolName:'P',slot:2};
const swift = await context.resolveSwiftDispatch(witness);
assert.equal(swift.resolved.target,0x1234n);
assert.equal(swift.complete,true);
assert.equal((await context.resolveSwiftDispatch({...witness,slot:3})).resolved,null);
const request = {functionId:'0x1000',callSiteId:'call-1',families:['swift']};
const registry = createHexToolRegistry({
  analysisAuthority:'AnalysisQueryAPI',
  async runScopedAnalysis(method,input) {
    assert.equal(method,'dispatchTargets');
    assert.deepEqual(input,request);
    return {value:{candidates:swift.candidates.map(c=>({address:'0x'+c.target.toString(16)})),exact:false},completeness:'partial'};
  },
});
assert.equal(registry.has('resolve_dispatch_targets'),true);
assert.equal(createHexToolRegistry({}).has('resolve_dispatch_targets'),false);
const dispatched = await registry.execute('resolve_dispatch_targets',request,{scope:'binary'});
assert.deepEqual(dispatched.result.value.candidates,[{address:'0x1234'}]);
assert.equal(dispatched.result.value.exact,false);
assert.equal(dispatched.result.completeness,'partial');

const fakeProgram = {
  functionRange: (addr) => ({ start:addr, end:addr+4n }),
  statsOf: () => ({ total:1, numeric:0, store:0, load:0, cmp:0 }),
  callCountOf: () => 0,
  functionsReferencing: () => Object.assign([], { complete:true }),
  callCount:0, refCount:0, statsComplete:true, callsCapped:false, refsCapped:false,
};
const fakeSymbols = { functionCount:2, funcs:[0x1000n,0x2000n], functionAt:(a)=>({start:a,end:a+4n}), nameAt:()=>null };
const report = await autoAnalyze({
  strings:[], program:fakeProgram, symbols:fakeSymbols, region:{vmAddr:0x1000n,size:0x2000n}, deepLimit:0,
  recognition:{complete:true,scannedCount:2,total:2,knowledgeMatches:1,records:[
    {address:0x2000n,name:'App::reward',classification:'APPLICATION',score:0.95,confidence:0.9,knowledge:{names:['App::reward']}},
    {address:0x1000n,name:'swift_release',classification:'RUNTIME',score:0,confidence:0.9},
  ]},
});
assert.equal(report.notable[0].addr, 0x2000n, 'Auto Analysis should prioritize application recognition without hard-dropping fallback candidates');
assert.equal(report.stats.recognition.knowledgeMatches, 1);

console.log('issues #531/#541 product intelligence regressions: PASS');
