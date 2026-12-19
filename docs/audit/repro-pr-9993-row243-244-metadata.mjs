// #9993: normal, typed directory records only. Blank .text storage, no
// executable file, callback invocation or malformed-input testing.
// The source-origin check below complements, not replaces, the public replay.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {withHistoricalModule,liveModule,gitShow} from './pr-9993-J3-base-loader.mjs';
import {BinaryImage} from '../../js/binary/model.js';
import {ByteView} from '../../js/binary/reader.js';
function make(m, machine=0x8664,bits=64) {
  const bytes=new Uint8Array(0x4000), dv=new DataView(bytes.buffer), w=bits/8;
  const base=bits===32?0x400000n:0x140000000n;
  const image=new BinaryImage(bytes,{imageBase:base,format:'PE',arch:m.peMachineName(machine),
    bits,metadata:{machine,sizeOfImage:bytes.length}});
  image.addSection({name:'.text',address:base+0x1000n,fileOffset:0x1000n,size:0x1000n,index:1,perms:{read:true,execute:true}});
  image.addSection({name:'.data',address:base+0x2000n,fileOffset:0x2000n,size:0x2000n,index:2,perms:{read:true,write:true}});
  const r=new ByteView(bytes);
  function words(at,...values){values.forEach((v,i)=>dv.setUint32(at+4*i,v,true));}
  function ptr(at,v){if(w===8) dv.setBigUint64(at,v,true);else dv.setUint32(at,Number(v),true);}
  function ascii(at,v){bytes.set(new TextEncoder().encode(v),at);}
  return {r,image,bytes,dv,base,ptr,w,words,ascii};
}
function meta(m,machine,bits) {
  const {image,r,dv,base,ptr,words,ascii,w}=make(m,machine,bits);
  const d=(rva,size)=>({rva,size});
  words(0x2000,0x2300,0,0,0x2200,0x2400);
  words(0x2100,1,0x2200,0x2500,0x2400,0x2300);
  ascii(0x2200,'example.dll');
  ptr(0x2300,(1n<<BigInt(bits-1))|123n);
  ptr(0x2300+w,0x2600n);
  dv.setUint16(0x2600,7,true);
  ascii(0x2602,'add');
  m.parseImports(r,d(0x2000,40),image);
  m.parseDelayImports(r,d(0x2100,64),image);
  words(0x2700,0x2000,12);
  dv.setUint16(0x2708,(bits===32?3:10)*4096+0x400,true);
  m.parseBaseRelocations(r,d(0x2700,12),image,machine);
  ascii(0x2800,'sum'); words(0x2808,0x80,0x00200001);dv.setUint8(0x2810,2);
  ascii(0x2812,'total');words(0x281a,0x48,2);dv.setUint8(0x2822,3);
  words(0x2824,4);m.parseCoffSymbols(r,0x2800,2,image);
  ptr(0x2900+3*w,base+0x2a00n);ptr(0x2a00,base+0x1100n);ptr(0x2a00+w,base+0x1180n);
  m.parseTlsDirectory(r,d(0x2900,bits===64?40:24),image);
  const size=bits===64?148:92;
  words(0x2b00,size);ptr(0x2b00+size-4-2*w,base+0x2c00n);ptr(0x2b00+size-4-w,2n);
  words(0x2c00,0x1100,0x1180);
  m.parseLoadConfig(r,d(0x2b00,size),image);
  return image;
}
function exceptions(m,machine) {
  const {image,r,words}=make(m,machine);
  if(machine===0x8664) {
    words(0x2000,0x1100,0x1140,0x2500,0x1180,0x11c0,0x2510,0x1200,0x1220,0x2500);
    words(0x2500,1); words(0x2510,0x21,0x1100,0x1140,0x2500);
    m.parseExceptionFunctions(r,{rva:0x2000,size:36},image,machine);
  } else {
    words(0x2000,0x1100,0x41,0x1180,0x42,0x1200,0x2500);
    words(0x2500,16+(1<<22)+(1<<27),15,0xe4);
    m.parseExceptionFunctions(r,{rva:0x2000,size:24},image,machine);
  }
  return image;
}
function strings(m,bits,limit,legacy) {
  const {image,r,words,ptr,ascii}=make(m,bits===64?0x8664:0x14c,bits);
  words(0x2000,0x2300,0,0,0x2200,0x2400);
  ascii(0x2200,'name.dll');
  ptr(0x2300,0x2600n);
  ascii(0x2602,'addition');
  if(legacy) r.findZero=undefined;
  const budget=m.createPEMetadataBudget(image,{limits:{stringBytes:limit}});
  m.parseImports(r,{rva:0x2000,size:40},image,budget);
  return [budget.stopped,image.libraries.length,image.imports.length,budget.used.stringBytes];
}
const path='js/binary/pe-loader-core.js';
const base6='c0c2d426c',source6='2544ec0872fd',base8='7fd4d3082',source8='bdb70d2b81c6';
function check(m,label) {
  const before=label===base6 || label===base8;
  for(const [machine,bits] of [[0x8664,64],[0x014c,32],[0xaa64,64],[0xa641,64],
    [0xa64e,64],[0x01c0,32],[0x01c4,32],[0x5032,32],[0x5064,64]]) {
    const i=meta(m,machine,bits),base=i.imageBase;
    assert.deepEqual(i.warnings,[]);
    assert.equal(i.metadata.peMetadata.complete,true);
    assert.deepEqual(i.imports.map(x=>[x.library,x.name,x.ordinal,x.source]),[
      ...['PE-import','PE-delay-import'].flatMap(source=>[
        ['example.dll','#123',123,source],['example.dll','add',null,source],
      ]),
    ]);
    assert.deepEqual(i.symbols.map(x=>[x.name,x.defined,x.address-base]),[
      ['sum',true,0x1080n],['total',true,0x2048n]]);
    assert.deepEqual(i.relocations.map(x=>[x.address-base,x.type]),[[0x2400n,bits===32?3:10]]);
    const addresses=[base+0x1100n,base+0x1180n];
    assert.deepEqual(i.metadata.tls.callbacks,addresses);
    assert.deepEqual(i.metadata.loadConfig.guardCFFunctions,addresses);
    assert.deepEqual(i.functions.map(x=>[x.source,x.address]),[
      ['symbol',base+0x1080n], ...['tls-callback','guard-cf'].flatMap(s=>addresses.map(a=>[s,a]))]);
  }
  for(const machine of [0x8664,0xaa64]) {
    const i=exceptions(m,machine),d=i.metadata.exceptionDirectory;
    assert.deepEqual(i.warnings,[]);
    assert.equal(d.count,3);
    assert.equal(d.invalidRecords,0);
    assert.deepEqual(d.fragments.map(f=>[f.address-i.imageBase,f.size]),[[0x1180n,64n]]);
    const x64=machine===0x8664;
    const start=[0x1100n,64n];
    assert.deepEqual(i.functions.map(f=>[f.address-i.imageBase,f.size]),[
      start,...(before&&x64?[start]:[]),[0x1200n,x64?32n:64n]]);
  }
  // A normal library + name pair; vary only the caller-supplied label budget.
  for(const bits of [32,64]) for(const legacy of [false,true]) for(const limit of [14,16,30,32]) {
    const stop=(label===source8||label==='live') && limit<32;
    const names=Number(limit>=16)+Number(limit===32);
    assert.deepEqual(strings(m,bits,limit,legacy),[stop,Number(limit>=16),Number(limit===32),16*names]);
  }
  console.log(label,'9 machine layouts, 2 unwind directories, 16 string quotas/readers PASS');
}
for(const key of [base6,source6,base8,source8]) await withHistoricalModule(key,path,m=>check(m,key));
check(await liveModule(path),'live');

// For code not exercised by ordinary inputs, trace every novel, nonblank source
// line within its owning function. Only listed reconciliations may differ.
function scoped(text) {
  let fn='';
  const lines=new Map();
  for(const line of text.split('\n')) {
    fn=line.match(/^(?:export )?function (\w+)\(/)?.[1]??fn;
    if(line.trim()) lines.set(fn+'\t'+line,{fn,line});
  }
  return lines;
}
const live=readFileSync(new URL('../../'+path,import.meta.url),'utf8');
const current=scoped(live);
function partition(base,source) {
  const b=scoped(gitShow(base,path)),s=scoped(gitShow(source,path));
  const newly=[...s.keys()].filter(k=>!b.has(k));
  const other=newly.filter(k=>!current.has(k)).map(k=>s.get(k));
  console.log(source,'function-local additions',newly.length,'exact',newly.length-other.length);
  return other;
}
const b6=partition(base6,source6);
assert.equal(b6.length,1);
assert.equal(b6[0].fn,'parseCoffSymbols');
assert.ok(b6[0].line.trim().startsWith('if(addrOverflow)'));
assert.ok(live.includes('else '+b6[0].line.trim())); // after B8 section check
const b8=partition(base8,source8);
const counts={};
for(const {fn,line} of b8) {
  counts[fn]=(counts[fn]??0)+1;
  if(fn==='parseImports'||fn==='parseDelayImports') {
    // Inputs are BigInt. In an if condition 0n is false and every other
    // BigInt is true, so an explicit !== 0n comparison is redundant.
    assert.ok(line.includes('image.bits===32&&(raw&ordinalMask)!==0n&&(raw&0x7fff0000n)!==0n'));
    assert.ok([...current.values()].some(x=>x.fn===fn &&
      x.line.includes('image.bits===32&&(raw&ordinalMask)&&((raw&0x7fff0000n)!==0n)')));
  } else if(fn==='parseExceptionFunctions') {
    // B6 tracks full primary ranges and treats identical ones as a single
    // seed, instead of B8's address-only Set. The valid chain above exercises this.
    assert.ok(line.includes('seededPrimaryBegins'));
    assert.ok(live.includes('prev.begin===primary.begin&&prev.finish===primary.finish'));
    assert.ok(live.includes('!primaryDuplicate'));
  } else if(fn==='parseCoffSymbols') {
    // The section and value checks both survive: B6 computes address up
    // front, then B8 checks SectionNumber before the B6 overflow branch.
    if(line.includes('sectionByIndex.get(secNo)')) assert.ok(live.includes(line.trim()));
    else {
      for(const str of ['const address=sec?sec.address+BigInt(value):0n;',
        'valueInSection=!!(sec&&sec.size!=null&&BigInt(value)<BigInt(sec.size))',
        'if(derivedFunction&&executable&&fileBacked&&address)']) {
        assert.ok(line.includes(str) && live.includes(str));
      }
      assert.ok(live.includes('defined:secNo>0&&!!sec&&valueInSection'));
    }
  } else {
    // Prefer B6's common PE machine helper over B8's two separate tables.
    // ARM (0x01c0) is distinct from ARMNT/Thumb-2 (0x01c4); ARM64EC/X
    // can include x64 regions (js/binary/pe-chpe.js), so do not impose
    // a universal 4-byte Arm64 granularity from a hybrid file tag alone.
    // https://learn.microsoft.com/en-us/windows/win32/debug/pe-format
    // https://learn.microsoft.com/en-us/windows/arm/arm64ec
    // https://learn.microsoft.com/en-us/windows/arm/arm64x-pe
    assert.ok(fn==='parseTlsDirectory'||fn==='parseLoadConfig');
    assert.ok(line.includes('image.metadata?.machine'));
    assert.ok([...current.values()].some(x=>x.fn===fn&&x.line.includes('peInstructionAlignment(image.metadata?.machine)')));
  }
}
assert.deepEqual(counts,{parseImports:1,parseExceptionFunctions:2,parseCoffSymbols:2,
  parseDelayImports:1,parseTlsDirectory:1,parseLoadConfig:2});
