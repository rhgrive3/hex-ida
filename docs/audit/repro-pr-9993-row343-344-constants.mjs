// Metadata-only reconstruction on synthetic ordinary IR. No bytes executed.
// node docs/audit/repro-pr-9993-row343-344-constants.mjs (full history)
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';
const path='js/ir-core.js';
function fold(m,bits,left,right,op,modifier){
  const a={id:'a',bits,const:left}, b={id:'b',bits,const:right};
  const out={id:'out',bits,const:null};
  out.def={id:'line',op:m.OP.BIN,sub:op,args:[{value:a},{value:b,...modifier}],dst:out};
  const observed=m.propagateExactLegacyConstants({values:[out]});
  return {value:out.const,seen:observed?.records?.length};
}
const u=(n,w)=>n&((1n<<BigInt(w))-1n);
const view=(n,w)=>{const p=u(n,w),b=1n<<BigInt(w-1);return p>=b?p-(b<<1n):p;};
const sh=(w,v,k,n)=>{const p=u(v,w),s=BigInt(n);return k==='lsl'?u(p<<s,w):k==='lsr'?p>>s:k==='asr'?u(view(p,w)>>s,w):u((p>>s)|(p<<BigInt(w-n)),w);};
function modifierMatrix(m,expected) {
 let correct=0, total=0;
 for(const w of [8,16,32,64]) for(const k of ['lsl','lsr','asr','ror']) for(const n of [0,1,Math.min(5,w-1),w-1]) for(const v of [0n,1n,-1n,127n,0x8123456789abcdefn]){
  const actual=fold(m,w,3n,v,'add',{shift:{op:k,amount:n}}).value;
  if(actual===u(3n+sh(w,v,k,n),w))correct++;
  total++;
 }
 for(const w of [32,64]) for(const kind of ['uxtb','uxth','uxtw','sxtb','sxth','sxtw']) for(const n of [0,1,4]) {
  const width={b:8,h:16,w:32}[kind.at(-1)], v=0x82abcf7fn;
  const intermediate=kind.startsWith('s')?view(v,width):u(v,width);
  if(fold(m,w,5n,v,'add',{extend:{op:kind,amount:n}}).value===u(5n+(intermediate<<BigInt(n)),w))correct++;
  total++;
 }
 if(expected)assert.equal(correct,total);
 return {correct,total};
}
function controlTail(m,mnemonic,kind) {
 const ins=(row,mn)=>({row,address:0x1000n+4n*BigInt(row),mnemonic:mn,opstr:'',operands:[]});
 const nodes=[{index:0,startRow:0,endRow:0,succ:[{to:1,type:kind}]},{index:1,startRow:1,endRow:1,succ:[]}];
 const ir=m.buildIR({startAddress:0x1000n,instructions:[ins(0,mnemonic),ins(1,'ret')]},{cfg:{entry:0,nodes}});
 return ir.blocks[0].successorEdges?.[0]?.kind;
}
function plainWidths(m){
 let cases=0;
 for(const w of [1,8,16,32,64,128]) for(const sub of ['add','sub','mul','xor','shl','lshr']) {
  const a=(1n << BigInt(w+1))-1n,b=w===1?0n:1n;
  const expected=u(({add:()=>a+b,sub:()=>a-b,mul:()=>a*b,xor:()=>a^b,shl:()=>a<<b,lshr:()=>u(a,w)>>b})[sub](),w);
  assert.equal(fold(m,w,a,b,sub).value,expected);
  cases++;
 }
 for(const w of [0,129]) assert.equal(fold(m,w,4n,1n,'add').value,null);
 for(const w of [8,16,32,64,128]){
  assert.equal(fold(m,w,1n,BigInt(w),'shl').value,null);
  assert.equal(fold(m,w,1n,-1n,'lshr').value,null);
 }
 return cases;
}
const refs={b7base:'64aa023df436f1b17f23596ce0d7fa9d9badede9',b7src:'53890d15dd9f534e5a0a9da39f843b55c0a4c6b7',b8base:'7fd4d3082630c7be069983b861f6dcab9bced2d7',b8src:'bdb70d2b81c6a4f63efceea6160b796138a10b6f'};
for(const [k,r] of Object.entries(refs)){
 await withHistoricalModule(r,path,m=>{
  const result=modifierMatrix(m,k==='b7src');
  if(k==='b8src')assert.equal(plainWidths(m),36);
  console.log(k,blobOf(r,path),result);
 });
}
const m=await liveModule(path);
console.log('live widths',plainWidths(m),'modified cases',modifierMatrix(m,true));
assert.equal(controlTail(m,'placeholder','fallthrough'),'unknown');
assert.equal(controlTail(m,'nop','fallthrough'),'fallthrough');
assert.equal(fold(m,32,2n,3n,'add',{shift:{op:'lsl',amount:32}}).value,null);
console.log('ordinary/unknown CFG tail, explicit shifts and width bounds: pass');
