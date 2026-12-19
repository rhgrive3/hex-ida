import test from 'node:test';
import assert from 'node:assert/strict';

import '../js/words.js';
import { semanticAbiAdapter } from '../js/analysis/semantic-function-base.js';
import { libraryIndexFor } from '../js/analysis/library-code.js';
import { createAutoAnalysisQueue } from '../js/analysis/deobf/auto-analysis-queue.js';
import { gdtJsonToSdkIrUnit, compileSdkBatch, BATCH_SECURITY_LIMITS } from '../js/analysis/types/core/sdk-batch-compiler.js';
import { TIL_PRIM, TYPE_QUAL, HEX_KIND, HEX_SCALAR_AUX, unpackHexTypeId } from '../js/analysis/types/core/til-lite-data.js';
import { parseTil1Buffer } from '../js/analysis/types/core/til-binary-compiler.js';

const { KIND, classifyWord, isPrefetchLiteral } = globalThis.Words;

// R2-T4-1: js/words.js:610 — PRFM (literal) must be classified as KIND.OTHER, not KIND.LITERAL
test('R2-T4-1: classifyWord() returns KIND.OTHER for ARM64 PRFM (literal) while keeping LDR (literal) as KIND.LITERAL', () => {
  // PRFM PLDL1KEEP, #0  -> opc=11, V=0, bits[29:24]=011000 -> 0xd8000000
  const prfmLit = 0xd8000000 >>> 0;
  assert.equal(isPrefetchLiteral(prfmLit), true);
  assert.equal(classifyWord(prfmLit), KIND.OTHER);

  // LDR X0, #0 -> opc=01, V=0 -> 0x58000000
  const ldrLit64 = 0x58000000 >>> 0;
  assert.equal(isPrefetchLiteral(ldrLit64), false);
  assert.equal(classifyWord(ldrLit64), KIND.LITERAL);
});

// R2-T4-2: js/analysis/semantic-function-base.js:810 — hiddenResultPointer: null must not throw TypeError
test('R2-T4-2: semanticAbiAdapter.returnLocations handles indirect return with hiddenResultPointer: null safely', () => {
  const abiPlugin = {
    id: 'test-abi-r2-t4-2',
    architecture: 'arm64',
    classifyReturn: () => ({
      abiId: 'test-abi-r2-t4-2',
      indirect: true,
      hiddenResultPointer: null,
      resultLocation: 'memory',
      completeness: 'exact',
      canonical: true,
      evidence: { source: 'test' },
    }),
  };
  const adapter = semanticAbiAdapter(abiPlugin, { architecture: 'arm64' });
  let res;
  assert.doesNotThrow(() => {
    res = adapter.returnLocations?.({ type: 'struct Big' }) ?? adapter.returnRegister?.({ type: 'struct Big' });
  });
  assert.ok(res == null || (Array.isArray(res) && res.length === 0));
});

// R2-T4-3: js/analysis/library-code.js:134-167 — pre-aborted signal throws AbortError and mid-yield fields/cxxRtti change recomputes
test('R2-T4-3: libraryIndexFor rejects pre-aborted signal even for small func lists and detects mid-yield fields change', async () => {
  const ac = new AbortController();
  ac.abort();
  const smallApp = {
    symbols: {
      gen: 1,
      funcs: [0x1000n, 0x1040n],
      nameAt: () => 'std::string::size()',
    },
    fields: null,
  };
  await assert.rejects(
    () => libraryIndexFor(smallApp, { signal: ac.signal }),
    (err) => err?.name === 'AbortError',
  );

  // Mid-yield fields mutation (> 4096 funcs) must trigger recomputation rather than caching hybrid index
  const count = 4100;
  const funcs = new Array(count);
  for (let i = 0; i < count; i++) funcs[i] = BigInt(0x10000 + i * 4);
  let calls = 0;
  const oldFields = {
    ownersOf: () => [],
  };
  const newFields = {
    ownersOf: () => [{ className: 'Reachability' }],
  };
  const app = {
    symbols: {
      gen: 1,
      funcs,
      nameAt: (addr) => {
        calls++;
        if (calls === 4096 && app.fields === oldFields) {
          app.fields = newFields;
        }
        return `sub_${addr.toString(16)}`;
      },
    },
    fields: oldFields,
  };
  const index = await libraryIndexFor(app);
  assert.equal(index.foldedCount, count, 'all functions should reflect newFields after stale recomputation');
});

// R2-T4-4: js/analysis/deobf/auto-analysis-queue.js — abort/stale in load/deobf/stl catch exits immediately without spurious errors or yield
test('R2-T4-4: auto-analysis-queue does not record spurious errors or yield when aborted during load/deobf/stl', async () => {
  const ac = new AbortController();
  let yieldCount = 0;
  const queue = createAutoAnalysisQueue({
    runDeobfuscationPass: async () => null,
    yieldFn: async () => { yieldCount++; },
  });

  const res = await queue.run({
    candidates: [
      { vaHex: '0x1000', score: 100 },
      { vaHex: '0x2000', score: 90 },
    ],
    loadCandidateInput: async () => {
      ac.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
    signal: ac.signal,
  });
  assert.equal(res.status, 'aborted');
  assert.equal(res.errors.length, 0, 'abort during load must not record a spurious error');
  assert.equal(res.skipped, 0, 'abort during load must not increment skipped');
  assert.equal(yieldCount, 0, 'abort during load must not await doYield');

  // Also verify abort during deobf stage does not record spurious error
  const ac2 = new AbortController();
  const queue2 = createAutoAnalysisQueue({
    runDeobfuscationPass: async () => {
      ac2.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
    yieldFn: async () => { yieldCount++; },
  });
  const res2 = await queue2.run({
    candidates: [{ vaHex: '0x3000', score: 100, cfg: { blocks: [] } }],
    signal: ac2.signal,
  });
  assert.equal(res2.status, 'aborted');
  assert.equal(res2.errors.length, 0, 'abort during deobf must not record a spurious error');
});

// R2-T4-5: js/analysis/types/core/sdk-batch-compiler.js:251 — null entry in params must not throw TypeError
test('R2-T4-5: gdtJsonToSdkIrUnit tolerates null parameter entries without throwing TypeError', () => {
  const doc = {
    moduleName: 'test-mod',
    functions: [
      {
        name: 'foo',
        returnType: 'int',
        params: [null, { type: 'uint64_t' }, 'void *'],
      },
    ],
  };
  let unit;
  assert.doesNotThrow(() => {
    unit = gdtJsonToSdkIrUnit(doc);
  });
  assert.equal(unit.functions.length, 1);
  assert.equal(unit.functions[0].paramHexTypes.length, 3);
});

const gdtInput = (path, data) => ({ path, content: JSON.stringify(data) });
const parseGdtBatch = async (inputs, options = {}) => {
  const { packs } = await compileSdkBatch(inputs, { compress: false, ...options });
  return packs.map(p => parseTil1Buffer(p.tilBytes, { tidBase: 0x1000, tidCap: p.typeCount }));
};

test('#9993 146 GDT extended struct, scalar spellings and enum/bitmask tags survive member and signature lowering', () => {
  const ir = gdtJsonToSdkIrUnit({
    structs: [{name:'Big',size:80,members:[{type:'enum Flag',name:'flag',size:4}]}],
    enums: [{name:'Flag',isBitmask:true,items:[{name:'High',value:9007199254740993n}]},{name:'Mode'}],
    functions: [{name:'test',returnType:'enum Mode',params:[{type:'unsigned short int'},'unsigned long long',
      'intptr_t','_Bool','signed char','unsigned','const struct Big *','long double','ptrdiff_t']}],
  });
  assert.equal(ir.types[0].bits,640);
  assert.equal(ir.types[0].byteSize,80);
  assert.equal(ir.enums[0].items[0].value,9007199254740993n);
  assert.equal(unpackHexTypeId(ir.structLayouts[0].members[0].hexType).auxMeta, HEX_SCALAR_AUX.BITMASK);
  const f=ir.functions[0], ret=unpackHexTypeId(f.retHexType);
  assert.equal(ret.kindTag,HEX_KIND.SCALAR);
  assert.equal(ret.auxMeta,HEX_SCALAR_AUX.ENUM);
  assert.deepEqual(f.paramHexTypes.map(t=>t&65535),[TIL_PRIM.U16,TIL_PRIM.U64,TIL_PRIM.I64,TIL_PRIM.BOOL,
    TIL_PRIM.I8,TIL_PRIM.U32,ir.types[0].tid,TIL_PRIM.F64,TIL_PRIM.I64]);
  assert.equal(unpackHexTypeId(f.paramHexTypes[6]).isConst,true);
});

test('#9993 146 GDT rejects exhaustion before the invalid TID sentinel aliases another type', () => {
  const structs=[{name:'Last'}];
  assert.equal(gdtJsonToSdkIrUnit({structs},{baseTid:65534}).types[0].tid,65534);
  assert.throws(()=>gdtJsonToSdkIrUnit({structs,enums:[{name:'Beyond'}]},{baseTid:65534}),/type IDs|TID/);
});

test('#9993 147 GDT ignores malformed nested collections without shifting valid argument positions', () => {
  const ir=gdtJsonToSdkIrUnit({
    structs:[null,{name:'Row',members:[null,{name:'field',type:'int'}]}],typedefs:{},
    enums:[{name:'E',items:[null,{}, {name:'ok',value:2}]}],functions:[null,
      {name:'ok',paramHexTypes:{},params:[null,'short']},{name:'empty',params:{}}],
  });
  assert.equal(ir.structLayouts[0].members.length,1);
  assert.deepEqual(ir.enums[0].items,[{name:'ok',value:2}]);
  assert.deepEqual(ir.functions.map(f=>f.paramHexTypes.length),[2,0]);
  assert.equal(ir.functions[0].paramHexTypes[1]&65535,TIL_PRIM.I16);
});

test('#9993 147 GDT preserves integer strings through the actual binary pack and recovers extended width', async () => {
  const [p]=await parseGdtBatch([gdtInput('e.json',{
    structs:[{name:'Big',size:80}],enums:[{name:'Code',size:8,items:[
      {name:'big',value:'0x20000000000001'},{name:'negative',value:'-9007199254740993'},{name:'small',value:'2'}]}],
  })]);
  assert.equal(p.types.find(t=>t.name==='Big').bits,640);
  assert.equal(p.types.find(t=>t.name==='Code').bits,64);
  assert.deepEqual(p.enums[0].items.map(i=>i.value),[9007199254740993n,-9007199254740993n,2]);
});

test('#9993 147 GDT forward aliases propagate width, const and enum tag, without collapsing type identity', () => {
  const ir=gdtJsonToSdkIrUnit({
    enums:[{name:'Code',size:2}],
    typedefs:[{name:'A',target:'B'},{name:'B',target:'const enum Code'},
      {name:'C',target:'uint8_t'},{name:'D',target:'C *'},{name:'E',target:'C',size:3}],
    functions:[{name:'take',returnType:'A',params:['C','D','E']}],
  });
  const [code,a,b,c,d,e]=ir.types;
  assert.deepEqual([code,a,b,c,d,e].map(t=>t.bits),[16,16,16,8,64,24]);
  assert.equal(a.pointeeTid,b.tid);
  assert.equal(b.pointeeTid,code.tid);
  assert.ok(a.qualifiers & TYPE_QUAL.CONST);
  const r=unpackHexTypeId(ir.functions[0].retHexType);
  assert.equal(r.baseTilId,a.tid);
  assert.equal(r.auxMeta,HEX_SCALAR_AUX.ENUM);
  assert.equal(r.isConst,true);
});

test('#9993 147 GDT functions, selectors and member types rebase together even with colliding source TIDs', async () => {
  const inputs=['A','B'].map(n=>gdtInput(n+'.json',{
    structs:[{name:n+'Row',size:8,members:[{name:'cell',type:n+'Cell *',size:8}]},{name:n+'Cell',size:4}],
    functions:[{name:'get'+n,returnType:n+'Row',params:[n+'Cell *']}],
    selectors:[{name:'Box.'+n+':',retHexType:0x201000,paramHexTypes:[0x211001]}],
  }));
  const chunks=await parseGdtBatch(inputs,{maxTypesPerPack:2,maxEntriesPerPack:1.4});
  assert.equal(chunks.length,2);
  for(const p of chunks) {
    const n=p.functions[0].name.slice(-1);
    assert.deepEqual(p.types.map(t=>t.name),[n+'Row',n+'Cell']);
    assert.equal(p.functions[0].paramHexTypes[0]&65535,4097);
    assert.equal(p.selectors[0].retHexType&65535,4096);
    assert.equal(p.selectors[0].paramHexTypes[0]&65535,4097);
    assert.equal(p.structLayouts[0].members[0].hexType&65535,4097);
  }
  assert.equal((await parseGdtBatch(inputs,{maxTypesPerPack:0,maxEntriesPerPack:NaN})).length,1);
  assert.equal(BATCH_SECURITY_LIMITS.ZIP_BOMB_MIN_BYTES,1048576);
});

test('#9993 148 GDT forward struct chains resolve in either declaration order, retaining immediate TIDs', () => {
  const defs=[{name:'First',target:'Next'},{name:'Next',target:'struct Last'}];
  for (const typedefs of [defs,defs.slice().reverse()]) {
    const ir=gdtJsonToSdkIrUnit({structs:[{name:'Last',size:4}],typedefs,functions:[{name:'fetch',returnType:'First'}]});
    const a=ir.types.find(t=>t.name==='First'), b=ir.types.find(t=>t.name==='Next');
    assert.equal(a.kind, HEX_KIND.STRUCT);
    assert.equal(a.pointeeTid,b.tid);
    assert.equal(b.pointeeTid,ir.types[0].tid);
    assert.equal(unpackHexTypeId(ir.functions[0].retHexType).kindTag,HEX_KIND.STRUCT);
  }
});

test('#9993 148 a stub cannot erase typed zero-argument or typed non-empty prototypes, regardless of input order', async () => {
  for(const before of [true,false]) {
    const typed=gdtInput((before?'a':'z')+'.json',{functions:[{name:'zero',returnType:'int'},{name:'one',params:['int']},{name:'nothing',flags:2}]});
    const stub={path:'lib.tbd',content:'--- !tapi-tbd-v4\ninstall-name: /lib/lib.dylib\nexports:\n  - symbols: [ _zero, _one, _nothing, _missing ]\n...\n'};
    const [p]=await parseGdtBatch([typed,stub]);
    const fn=name=>p.functions.find(f=>f.name===name);
    assert.equal(fn('zero').retHexType&65535,TIL_PRIM.I32);
    assert.equal(fn('one').paramHexTypes.length,1);
    assert.equal(fn('nothing').flags&2,2);
    assert.ok(fn('missing'));
  }
});

test('#9993 148 a comment boundary in a header path cannot alter that header declaration', async () => {
  const [p]=await parseGdtBatch([{path:'folder*/abc.h',content:'int take(int a);'}]);
  assert.equal(p.functions[0].name,'take');
  assert.equal(p.functions[0].paramHexTypes.length,1);
});
