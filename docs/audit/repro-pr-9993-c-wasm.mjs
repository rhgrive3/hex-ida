import assert from 'node:assert/strict';
const load=file=>import(new URL('../../'+file, import.meta.url));
const {parseWasm,probeWasm}=await load('js/managed/wasm/parser.js');
const {liftWasmFunction}=await load('js/managed/wasm/lifter.js');
const {validateWasmFunctionTypes}=await load('js/managed/wasm/validator.js');
const {lowerVMEffectsToSemanticIr}=await load('js/managed/shared/bridge-v2.js');
const u=(...a)=>Uint8Array.from(a.flat(Infinity));
const wasm=(...s)=>u(0,97,115,109,1,0,0,0,s);
const sec=(n,a)=>[n,a.length,...a];
const I32=127,I64=126,F32=125,V128=123;
const mod=(bytes,results=[],mem=0)=>wasm(
  sec(1,[1,96,0,results.length,...results]),sec(3,[1,0]),sec(5,[1,mem,1]),
  sec(10,[1,bytes.length+2,0,...bytes,11]));
function fx(bytes,results=[],mem=0) { return parseWasm(mod(bytes,results,mem)); }
function validate(bytes,results=[],mem=0) { return validateWasmFunctionTypes(0,fx(bytes,results,mem)); }
function lift(bytes,results=[],mem=0) { return liftWasmFunction(0,fx(bytes,results,mem)); }
async function check(name,run) {
  try { console.log(name,'ok',await run()); } catch(e) { console.error(name,'failed',e);process.exitCode=1; }
}
await check(305,()=>{
  for(let op=0x30;op<=0x35;op++){
    const shift=(op-0x30)>>1;
    const bytes=[0x41,1,op,shift,0];
    assert.equal(WebAssembly.validate(mod(bytes,[I64])),true);
    assert.equal(validate(bytes,[I64]).complete,true);
    const b=lift(bytes,[I64]).bundles[1], m=b.memoryEffects[0];
    assert.deepEqual([m.byteWidth,m.sourceBits,m.resultBits,m.extension,b.producedValues[0].bits],
      [1<<shift,8<<shift,64,op%2?'zero':'sign',64]);
    assert.throws(()=>validate([0x41,1,op,shift+1,0],[I64]),/invalid-memory-alignment/);
    assert.throws(()=>validate(bytes,[I32]),/stack-type-mismatch/);
  }
  for (const [op,bits] of [[0x45,32],[0x50,64]]) {
    const a=lift([bits===32?0x41:0x42,7,op],[I32]);
    const [value,zero,eq]=a.bundles;
    assert.equal(new Set(a.bundles.map(b=>b.operationId)).size,4);
    assert.equal(Number(zero.producedValues[0].constant),0);
    assert.deepEqual([value.producedValues[0].bits,zero.producedValues[0].bits,eq.compare.operandBits,
      ...eq.consumedValues.map(v=>v.bits),eq.producedValues[0].bits],[bits,bits,bits,bits,bits,32]);
    assert.equal(eq.compare.arity,2);
    assert.equal(lowerVMEffectsToSemanticIr(a).semanticIr.completeness,'complete');
  }
  return '6 narrow loads + alignment/result negatives; i32/i64.eqz with explicit zero and 4 distinct op IDs';
});
await check(306,()=>{
  const direct=lift([0x41,7,0x42,4,0x0c,0],[I32,I64]).bundles[2];
  assert.deepEqual(direct.consumedValues.map(v=>v.bits),[64,32]);
  assert.equal(direct.controlEffects[0].kind,'return');
  const cond=lift([0x41,0,0x0d,0,1]);
  assert.equal(cond.bundles[1].controlEffects[0].targetOffset,5);
  assert.deepEqual(lowerVMEffectsToSemanticIr(cond).cfg.blocks[0].successors.map(e=>e.to).sort(),['bb_0x4','bb_0x5']);
  const joined=lift([0x41,0,0x0d,0]);
  assert.deepEqual(joined.bundles[1].controlEffects,[]);
  assert.equal(lowerVMEffectsToSemanticIr(joined).cfg.blocks.length,1);
  const nested=lift([2,0x40,0x41,0,0x0d,0,1,11,1]);
  assert.equal(nested.bundles[2].controlEffects[0].targetOffset,8);
  return 'two-value br as return; br_if converging vs distinct CFG, nested block continuation after end';
});
function leb(n) {
  const a=[];
  do { const x=Number(n&127n); n>>=7n; a.push(n?x|128:x); } while(n);
  return a;
}
const payload=Array.from({length:16},(_,n)=>n);
const vector=(type=V128,sub=12,data=payload)=>wasm(sec(6,[1,type,0,0xfd,sub,...data,11]));
await check(307,()=>{
  const bb=vector(),padded=u(21,22,bb.length,...bb,55);
  for(const input of [bb,bb.buffer,[...bb],new DataView(padded.buffer,3,bb.length),padded.subarray(3,-1)]){
    assert.equal(probeWasm(input).supported,true);
    assert.deepEqual([...parseWasm(input).globals[0].init.ops[0].value],payload);
  }
  assert.throws(()=>parseWasm(vector(V128,12,payload.slice(0,14))),/truncated-const-expr/);
  assert.throws(()=>parseWasm(vector(V128,11)),/unsupported-const-expr/);
  for (const defined of [true,false]) for(const capped of [false,true]){
    const section=n=>wasm(sec(defined?5:2,[1,...(defined?[]:[1,109,1,120,2]),...(capped?[5,1]:[4]),...leb(n)]));
    const limit=1n<<48n;
    const m=parseWasm(section(limit));
    assert.equal((defined?m.memories[0]:m.imports[0].desc)[capped?'max':'min'],limit);
    assert.throws(()=>parseWasm(section(limit+1n)),/memory-limits-page-limit/);
  }
  for(const n of [0,2])assert.throws(()=>fx([65,0,65,1,65,1,28,n,...Array(n).fill(I32),26]),/invalid-select-arity/);
  return '5 input forms (2 with nonzero offsets), SIMD immediate and truncation, four memory64 min/max pairs, select arity';
});
await check(308,()=>{
  assert.equal(WebAssembly.validate(vector()),true);
  assert.throws(()=>parseWasm(vector(I32)),/invalid-const-expr-result-type/);
  const prior=(mut,index)=>wasm(sec(6,[2,I32,mut,65,0,11,I32,0,35,index,11]));
  // #3756: immutable, already-defined globals are legal in this Core 3 profile.
  assert.equal(WebAssembly.validate(prior(0,0)),true);
  assert.equal(parseWasm(prior(0,0)).globals.length,2);
  for(const b of [prior(1,0),prior(0,1),wasm(sec(6,[2,I32,0,35,1,11,I32,0,65,1,11]))]) {
    assert.equal(WebAssembly.validate(b),false);
    assert.throws(()=>parseWasm(b),/invalid-const-expr-global/);
  }
  return 'SIMD type mismatch; Core 3 accepts previous immutable global, rejects mutable, self, forward (Node oracle)';
});
