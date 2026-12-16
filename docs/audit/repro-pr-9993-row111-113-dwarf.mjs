// #9993 rows 111–113. Semantic replay of normal debug declarations and the
// project's existing partial-record boundaries. No binary execution.
import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import {withHistoricalModule,liveModule} from './pr-9993-J3-base-loader.mjs';
const path='js/analysis/debug/dwarf.js';
const u8=(...xs)=>Uint8Array.from(xs.flat(Infinity));
const le=(v,n=4)=>Array.from({length:n},(_,i)=>Number((BigInt(v)>>BigInt(8*i))&255n));
const cstr=s=>[...Buffer.from(s),0];
const zeros=n=>Array(n).fill(0);
function leb(v,signed=false){
  let x=BigInt(v), out=[];
  for (;;) {
    let y=Number(x&127n); x>>=7n;
    const done=signed ? ((x===0n && !(y&64)) || (x===-1n && (y&64))) : x===0n;
    out.push(y|(done?0:128));
    if (done) return out;
  }
}
function info(die,{type=1,width=8,format=4,version=5}={}) {
  const extra=type===2||type===6 ? [le(0x1234n,8),le(format===4?24:40,format)] :
    type===4||type===5 ? le(0x5678n,8) : [];
  const hdr = version===5 ? [5,0,type,width,zeros(format),extra] : [4,0,zeros(format),width];
  const payload=u8(hdr,die);
  return u8(format===8?le(0xffffffff):[],le(payload.length,format),...payload);
}
const roots=[0,0x11,0x41,0x3c,0x4a,0x11,0x41];
function parse(m,type,tag=roots[type],width=8,format=4,version=5) {
  return m.parseDebugInfo({debug_info:info(1,{type,width,format,version}),debug_abbrev:u8(1,tag,0,0,0,0)});
}
function probe(m,sec,budget) {
  const p=new m.DwarfDebugInfoProvider();
  const r=p.probe({debugSections:sec,identity:{},endian:'little'},{budget});
  return {r,types:p.types(r).records,symbols:p.symbols(r).records};
}
function typed(m,tag,attrs=[],data=[],others=[],bytes=[]) {
  const abbrev=u8([1,0x11,1,0,0],[2,0x2e,0,3,8,0x49,0x13,0,0],
    [3,tag,0,attrs,0,0],others,0);
  // DIE offset: 11 header, 1 CU, 1 function, 2 'f', 4 ref => 19.
  const unit=info([1,2,cstr('f'),le(19),3,data,bytes,0],{version:4});
  return probe(m,{debug_info:unit,debug_abbrev:abbrev}).types[0]?.descriptor;
}
function symbols(m,low,high,kind=1) {
  const ab=u8([1,0x11,1,0,0],[2,0x2e,0,3,8,0x11,kind,0x12,1,0,0],0);
  const unit=info([1,2,cstr('f'),kind===1?le(low,8):leb(low,true),le(high,8),0],{version:4});
  return probe(m,{debug_info:unit,debug_abbrev:ab});
}
function compressed(m,values,budget) {
  const ab=u8([1,0x11,1,0,0],[2,0x2e,0,0x11,1,0x12,11,3,14,0,0],0);
  const unit=info([1,2,le(0x2000),4,le(0),0],{width:4});
  const strings=new Uint8Array(512);strings[0]=102;
  const stream=u8(cstr('ZLIB').slice(0,4),le(512,8).reverse(),...deflateSync(strings));
  return probe(m,{'.debug_info':values(unit),'.debug_abbrev':values(ab),'.zdebug_str':values(stream)},budget);
}
const versions=[['b6base','c0c2d426c'],['b6src','2544ec0872fd'],['b8base','7fd4d3082'],['b8src','bdb70d2b81c6'],['b9base','a9730140e'],['b9src','a38f600c5983']];

function check(m,mode) {
  const live=mode==='live', b6=mode==='b6src', b8=mode==='b8src', b9=mode==='b9src';
  const source=b6||b8||b9;
  const resolved = live || source;
  // #3810 and #10044: DW_UT_partial uses DW_TAG_partial_unit 0x3c,
  // not DW_TAG_string_type 0x12. Type/skeleton have type-specific headers.
  for (const size of [4,8]) for (let kind=1;kind<=6;++kind) {
    const valid = parse(m,kind,roots[kind],8,size);
    const expected = live || [1,5].includes(kind) || ((b8||b9) && kind!==3);
    assert.equal(valid.complete,expected,mode+' root '+kind);
    if (expected) {
      const extra=[0,0,8+size,0,8,8,8+size][kind];
      const offset=(size===4 ? 12 : 24)+extra;
      assert.equal(valid.dies.get(offset).tag,roots[kind]);
    }
    assert.equal(parse(m,kind,0x24,8,size).complete,!resolved,mode+' mismatched root');
  }
  assert.equal(parse(m,8,0x11).complete,!resolved);
  assert.equal(parse(m,3,0x3c,8,4,4).complete,live);
  assert.equal(parse(m,3,0x12,8,4,4).complete,!live);
  for (let width=0;width<=9;++width) {
    const expected=b6 ? width===4 || width===8 : (b8||live) ? width>0 && width<9 : true;
    assert.equal(parse(m,1,0x11,width).complete,expected,mode+' width '+width);
  }
  // Root completeness, not just the overall unit flag (#5237 and #5728).
  for (const [i,ab] of [[1,0x11,2,0,0,0],[1,0x11,0,0,0,1,0x11,0,0,0,0]].entries()) {
    const r=m.parseDebugInfo({debug_info:info(1,{version:4}),debug_abbrev:u8(ab)});
    assert.equal(r.complete,false);
    assert.equal(r.dies.get(11).complete,i===0 && !(b8||b9||live));
  }
  // A missing target with a resolved specification represents void. An
  // unresolved specification never proves void. Preserve known integer names.
  const aliases = typed(m,0x16,[3,8],cstr('V'));
  assert.deepEqual(aliases.claim.aliases,['V',(b6||live)?'void':'unknown']);
  assert.equal(aliases.complete,b6||live);
  for (const [tag,qual] of [[0x26,'const'],[0x35,'volatile']]) {
    const d=typed(m,tag);
    assert.equal(d.claim.name,qual+' '+((b6||live)?'void':'unknown'));
    assert.equal(d.complete,b6||live);
    const unavailable=typed(m,tag,[0x47,0x13],le(1234));
    assert.equal(unavailable.complete,false);
    assert.equal(unavailable.claim.name,qual+' unknown');
  }
  const alias=typed(m,0x16,[3,8,0x49,0x13],[cstr('T'),le(26)],
    [4,0x24,0,3,8,11,11,0x3e,11,0,0],[4,cstr('int'),4,5]);
  assert.deepEqual(alias.claim.aliases,['T','int']);
  assert.equal(alias.machine.widthBits,32);
  assert.equal(alias.complete,true);
  const cycle=typed(m,0x16,[3,8,0x49,0x13],[cstr('T'),le(19)]);
  assert.equal(cycle.complete,false);
  assert.equal(cycle.claim.name,b8||live?'unknown':'T');
  for (const declaration of [0,1]) {
    const d=typed(m,4,[3,8,11,11,0x3c,12],[cstr('E'),4,declaration]);
    assert.equal(d.complete,!declaration || !(b8||live));
    assert.equal(d.machine.widthBits,32);
  }
  const ordinary=symbols(m,0x10n,0x30n);
  assert.equal(ordinary.symbols[0].address,'0x10');
  assert.equal(ordinary.symbols[0].sizeBytes,32);
  const neg=symbols(m,-1n,5n,0xd);
  assert.equal(neg.r.parsed.complete,!(b8||b9||live));
  assert.equal(neg.symbols[0].descriptor.complete,!(b8||b9||live));
  assert.equal(neg.symbols[0].address,b8||b9||live?null:'0x-1');
  assert.equal(neg.symbols[0].sizeBytes,b9||live?null:6);
  // Explicit width of an address expression is distinct from DW_FORM_addr.
  for (const width of [4,8]) for (const endian of ['little','big']) {
    const max=(1n<<BigInt(width*8))-1n;
    const bytes=le(max-1n,width);
    if (endian==='big') bytes.reverse();
    const plus=n=>m.decodeDwarfLocation(u8(3,bytes,0x23,n),null,endian,width);
    assert.equal(plus(0).address,max-1n);
    assert.equal(plus(1).address,max);
    if (b9||live) assert.equal(plus(2),null);
    else assert.equal(plus(2).address,max+1n);
  }
  const min=-(2n**63n);
  // Cancel the large signed term before the final 32-bit display conversion:
  // this discriminates a correctly parsed signed term from an early null.
  for (const x of [-12n,min,min-1n]) {
    const at=m.decodeDwarfLocation(u8(0x8d,leb(x,true),0x23,leb(-x)));
    const accepted=x===-12n || (x===min ? resolved : b6||b8);
    if (accepted) assert.equal(at.offset,0);
    else assert.equal(at,null);
  }
  const missing=m.parseDebugInfo({});
  assert.equal(missing.complete,false);
  const array=()=>m.parseDebugInfo({debug_info:[0]});
  if (b8||live) assert.deepEqual(array().diagnostics,[live?'invalid .debug_info buffer':'missing .debug_info']);
  else assert.throws(array,TypeError);
  const wrappers=[x=>x,x=>({bytes:x}),x=>({bytes:x.buffer}),x=>{
    const b=new Uint8Array(x.length+2); b.set(x,1);
    return {bytes:new DataView(b.buffer,1,x.length)};
  },x=>({bytes:[...x]})];
  for (const [i,wrap] of wrappers.entries()) {
    const d=compressed(m,wrap,{maxBytesScanned:512});
    assert.equal(d.symbols[0]?.name,i===4&&(b8||live)?undefined:'f');
  }
  // #10044 distinguishes bytes scanned from bytes expanded. A tiny legal
  // string lookup under a scan limit must still work in a 512-byte section.
  const limited=cap=>compressed(m,x=>x,{maxBytesScanned:128,maxDecompressedBytes:cap});
  assert.equal(limited(512).symbols[0]?.name,b8?null:'f');
  const tooSmall=limited(128);
  assert.equal(tooSmall.symbols[0]?.name,b8||live?null:'f');
  if (live) assert.equal(tooSmall.r.status.stopReason,'budget-exhausted');
  console.log(mode,'roots=27 widths=10 abbreviations=2 type cases=9 PC pairs=2 addresses=12 SLEB=3 buffers=7 decompression=2');
}
for(const [mode,ref] of versions)await withHistoricalModule(ref,path,m=>check(m,mode));
check(await liveModule(path),'live');
