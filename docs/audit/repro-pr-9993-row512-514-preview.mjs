// PR #9993, ledger indexes 512 and 514. Display-only: no patch is applied.
// Keep row 511's ARM64 partial-word contract and row 513's whole-byte tokens.
// Run from a full checkout: node docs/audit/repro-pr-9993-row512-514-preview.mjs
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';
const file = 'js/ui/patch-studio-model.js';
const addr = 0x100000010n;
const data = [0x1f, 0x20, 0x03, 0xd5, 0xaa, 0xbb];
const bytes = Uint8Array.from(data);
const empty = {rows: [], warnings: []};
const view = (m, opts) => m.planPatchPreview({addr, bytes, ...opts});
const raw = (m, text) => m.buildPatchInput('hex', text, addr);

function b5(m, historicBase) {
  for (const s of ['1F 20 03 D5','0X1f,0x20 03D5','1f2003d5']) {
    const built = raw(m,s);
    assert.equal(built.ok,true);
    assert.deepEqual([...built.bytes],data.slice(0,4));
  }
  for (const s of ['1F 20 03 D5 zz','0x,','1F 20']) assert.equal(raw(m,s).ok,false);
  assert.equal(raw(m,'1F0x2003D5').ok,historicBase);
  for (const arch of ['x86_64','riscv64','other']) {
    const p = view(m,{arch, originals:[{mnemonic:'data', operands:'demo', bytes}]});
    if (historicBase) {
      assert.equal(p.rows.length,2);
      assert.match(p.rows[0].after,/^\.inst /);
      continue;
    }
    assert.equal(p.rows.length,1);
    assert.equal(p.rows[0].address,addr);
    assert.equal(p.rows[0].before,'data demo');
    assert.equal(p.rows[0].after,'.byte 0x1f, 0x20, 0x03, 0xd5, 0xaa, 0xbb');
    assert.equal(p.rows[0].hex,'1F 20 03 D5 AA BB');
    assert.equal(p.rows[0].unchanged,true);
    assert.equal(p.warnings.length,1);
    assert.equal(view(m,{arch,lines:['data'], originals:[]}).rows[0].after,'data');
    assert.equal(view(m,{arch,availableBytes:5}).warnings.filter(w=>w.level==='danger').length,1);
    assert.deepEqual(view(m,{arch,bytes:new Uint8Array()}),empty);
  }
  for (const arch of ['arm64','ARM64E','aarch64',undefined]) {
    const p = view(m,{arch});
    assert.deepEqual(p.rows.map(r=>r.address),[addr,addr+4n]);
    assert.equal(p.rows[0].after,'.inst 0xd503201f');
  }
}
function b8(m, mode) {
  if (mode==='base') {
    assert.throws(()=>m.planPatchPreview(),TypeError);
    assert.throws(()=>view(m,{addr:null}),TypeError);
    assert.throws(()=>view(m,{bytes:data}),TypeError);
    assert.match(view(m,{}).warnings[0].text,/8 bytes|8 バイト/);
    return;
  }
  assert.deepEqual(m.planPatchPreview(),empty);
  assert.deepEqual(view(m,{bytes:[]}),empty);
  assert.deepEqual(view(m,{bytes:undefined}),empty);
  for (const key of [undefined,null]) {
    const p = view(m,{addr:key});
    // B8 discarded this preview. B4 explicitly supplies a relative base of
    // zero. Live keeps the latter convention; never conflate the two.
    if (mode==='src') assert.deepEqual(p,empty);
    else assert.deepEqual(p.rows.map(r=>r.address),[0n,4n]);
  }
  for (const n of [5,6,7,8]) {
    const a = [...data,0xcc,0xdd].slice(0,n);
    for (const b of [a,new Uint8Array(a),new Uint16Array(a)]) {
      const p = view(m,{bytes:b,availableBytes:n,functionEnd:addr+BigInt(n)});
      const suffix = a.slice(4);
      const fmt = suffix.map(x=>x.toString(16).toUpperCase()).join(' ');
      const word = suffix.reverse().map(x=>x.toString(16)).join('').padStart(8,'0');
      assert.deepEqual(p.rows.map(r=>r.hex),['1F 20 03 D5',fmt]);
      assert.equal(p.rows[0].after,'.inst 0xd503201f');
      assert.equal(p.rows[1].after, mode==='src' && n<8 ? '.byte '+fmt : '.inst 0x'+word);
      assert.equal(p.warnings.length,2);
      assert.match(p.warnings[0].text,new RegExp(n+' (bytes|バイト)'));
      assert.match(p.warnings[1].text,/last instruction|最後の命令/);
      const danger = view(m,{bytes:b,availableBytes:n-1,functionEnd:addr+BigInt(n),lines:['first','tail']});
      assert.deepEqual(danger.rows.map(r=>r.after),['first','tail']);
      assert.equal(danger.warnings[1].level,'danger');
      assert.match(danger.warnings[1].text,/1 (bytes|バイト)/);
    }
  }
}
const live = await liveModule(file);
for (const [version, commit] of [['B5 base','572e8e61e'],['B5 src','5d087eddcdec'],['B8 base','7fd4d3082'],['B8 src','bdb70d2b81c6'],['B4 src','72ed8f6a483e']]) {
  await withHistoricalModule(commit,file,m=>{
    if(version.startsWith('B5')) b5(m,version.endsWith('base'));
    if(version.startsWith('B8')) b8(m,version.endsWith('base')?'base':'src');
    if(version==='B4 src') {
      for(const key of [undefined,null,addr]) {
        const opts = {addr:key};
        assert.deepEqual(view(m,opts),view(live,opts),'B4 relative addresses and partial-word fallback');
      }
    }
  });
  console.log(version,blobOf(commit,file),'verified');
}
b5(live,false);
b8(live,'live');
assert.equal(raw(live,'0x1F2 0x003D5').ok,false);
console.log('512: B5 retained. 514: B8 byte counts and normalized views retained; B4 fallback/relative preview retained instead of two incompatible B8 conventions.');
