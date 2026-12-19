// #9993: compare the frozen audit edits against the active module contracts.
// node docs/audit/repro-pr-9993-a01.mjs [row] [alternate-primary-file]
// Resolve alternate-primary-file from the caller's working directory. An alternate
// JS module resolves its own relative imports from its location, not this checkout.
// For row 100, use a trusted local tree with its dependencies, not a lone file:
// node docs/audit/repro-pr-9993-a01.mjs 100 ../other-tree/js/ai/interaction/omnibox.js
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [select, alt, ...extra] = process.argv.slice(2);
if (extra.length || (alt !== undefined && !alt.trim())) {
  throw new Error('Expected [row] [alternate-primary-file]');
}
const file = path => new URL('../../' + path, import.meta.url);
let count = 0;
const eq = (x, y) => { assert.deepEqual(x,y); count++; };
const reject = (f, expected) => { assert.throws(f, expected); count++; };
async function verify(id, primary, fn) {
  if (select !== undefined && select !== String(id)) return;
  const start = count;
  // Explicit file() references stay here; relative imports inside an alternate follow it.
  await fn(alt === undefined ? file(primary) : pathToFileURL(resolve(alt)));
  assert.ok(count > start);
  console.log('A'+id+': PASS',count-start,'checks');
}

await verify(99, 'index.html', async source => {
  const { buildFrameSrcdoc } = await import(file('js/sandbox.js'));
  const frame = buildFrameSrcdoc();
  const inline = [...frame.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/ig)];
  eq(inline.length,1);
  const token = "'sha256-" + createHash('sha256').update(inline[0][1]).digest('base64') + "'";
  const html = readFileSync(source,'utf8');
  const script = html.match(/Content-Security-Policy" content="[^"]*?script-src ([^;]+)/)[1].split(/\s+/);
  eq(script.filter(s=>s.startsWith("'sha256-")), [token]);
  eq(script.includes("'unsafe-inline'"),false);
  eq(script.includes("'unsafe-eval'"),false);
});
await verify(100, 'js/ai/interaction/omnibox.js', async source => {
  const {scoreSearchMatch: score} = await import(source);
  for (const [name,query,expected] of [
    ['İ_foo','foo',300], ['İİHTTPHeader','Header',300], ['İ_fooBar','foo',300],
    ['İ_insidex','inside',100], ['İ_foo.İfoo','foo',300], ['İİ1Bar','bar',300],
    ['İ_foo','İ',310], ['testFooBar','foo',300], ['İ','i\u0307',400],
    ['abc','ab',200], ['abc','b',100], ['abc','no',0],
  ]) eq(score(name,query),expected);
});
await verify(114, 'js/analysis/recovery/custom-abi-spec.js', async source => {
  const {validateCustomAbiSpec: check, parseUsercallSignature: parse, exportCustomAbiWasm192: emit} =
    await import(source);
  const adapter = { parseRegister: token => ({bank: 'gpr',regId: Number(token.slice(1))}) };
  eq(parse('int __usercall f@<x0:x1>(void)', adapter).ok,true);
  eq(parse('int __usercall f@<x0:x1:x2>(void)', adapter).ok,false);
  eq(check({argLocs:[{locKind:0}]}).ok,false);
  eq(check({retLoc:{locKind:0}}).ok,true);
  for (const locKind of [1,2,3,4,5]) {
    const loc = {locKind,regId:1,regIdHi:2,spOffset:8};
    const widths = locKind===1?[1,2,4,8]:[3,4].includes(locKind)?[8,16]:[1,2,4,8,16];
    for (const byteWidth of [0,1,2,3,4,8,16,32]) {
      const aloc = {...loc,byteWidth};
      eq(check({argLocs:[aloc]}).ok,widths.includes(byteWidth));
      eq(check({retLoc:aloc}).ok,widths.includes(byteWidth));
    }
    eq(emit({argLocs:[loc]})[0x2b], [3,4].includes(locKind)?16:8);
  }
  for (const reg of [29,30]) for (const loc of [
    {locKind:1,regId:reg}, {locKind:3,regId:2,regIdHi:reg},
  ]) for (const locFlags of [0,8]) {
    eq(check({retLoc:{...loc,locFlags}}).ok,Boolean(locFlags));
    eq(check({argLocs:[{...loc,locFlags}]}).ok,Boolean(locFlags));
  }
  for (const a of [1,2,4,8,16]) for (const b of [1,2,4,8,16]) for (const shift of [-b,1-b,0,a-1,a]) {
    const argLocs = [{locKind:5,spOffset:32,byteWidth:a}, {locKind:5,spOffset:32+shift,byteWidth:b}];
    eq(check({argLocs}).ok,shift <= -b || shift >= a);
  }
  eq(check({spPurgeBytes:65536,abiFlags:1}).ok,false);
});
await verify(115, 'js/analysis/recovery/custom-abi-spec.js', async source => {
  const {validateCustomAbiSpec: check, exportCustomAbiWasm192: emit} = await import(source);
  for (const funcVa of [NaN, Infinity, -Infinity, '', '  ', 'oops', 64.75, -1n, 2n ** 64n,
    '18446744073709551616', '0x10000000000000000', 2 ** 53, null, undefined, false, [0]]) {
    reject(() => emit({funcVa}), /funcVa/);
    eq(check({funcVa}).ok,false);
  }
  for (const [funcVa, expected] of [[0,0n], [0n,0n], ['0',0n], ['0x0',0n], ['0x42',66n],
    [' 0X42 ',66n], [66n,66n], ['18446744073709551615',0xffffffffffffffffn]]) {
    eq(check({funcVa}).ok,true);
    eq(new DataView(emit({funcVa}).buffer).getBigUint64(0,true),expected);
  }
  eq(new DataView(emit({}).buffer).getBigUint64(0,true),0n);
  for (const abiFlags of [0,1]) for (const spPurgeBytes of [0,16,65520,65535,65536,-16]) {
    eq(check({spPurgeBytes,abiFlags}).ok,spPurgeBytes===0 || (abiFlags===1 && [16,65520].includes(spPurgeBytes)));
  }
});
await verify(116, 'js/analysis/recovery/func-chunk-table.js', async source => {
  const { FuncChunkTable: Table, FUNC_CHUNK_KIND: Kind } = await import(source);
  const t = new Table();
  for (const bad of [-1,-3n,Number.MAX_SAFE_INTEGER+1,'', '  ',1.5]) reject(()=>t.lookupOwner(bad),/VA/);
  const owner=0x1010n;
  eq(t.attachChunk(owner,{startVa:0x1000n,endVa:owner,chunkKind:Kind.COLD_BLOCK,isPrimary:false}).ok,true);
  eq(t.attachChunk(owner,{startVa:owner,endVa:0x1050n,chunkKind:Kind.PRIMARY,isPrimary:true}).ok,true);
  // Canonical A08-17 supersedes the old split policy: retain the interior entry VA and promote the merged range.
  const {chunks,mergedCount} = t.mergeAdjacentRanges(owner);
  eq(mergedCount,1); eq(chunks.length,1); eq(chunks[0].isPrimary,true);
  eq(chunks[0].chunkKind,Kind.PRIMARY); eq(chunks[0].ownerFuncVa,owner);
  const raw = t.exportChunksWasm32(); const buf = new Uint8Array(raw.length+16); buf.set(raw,8);
  for (const view of [new DataView(buf.buffer,8,32),new Uint32Array(buf.buffer,8,8), raw.buffer, raw]) {
    const copy=Table.importChunksWasm32(view);
    eq(copy.lookupOwner(owner).ownerFuncVa, owner); eq(copy.lookupOwner(0x1000n).ownerFuncVa,owner);
    eq(copy.lookupOwner(0x1050n),null); eq(copy.exportChunksWasm32(),raw);
  }
  reject(()=>Table.importChunksWasm32([]),TypeError);
  reject(()=>Table.importChunksWasm32(buf.subarray(8,39)),/buffer size/);
});
for (const id of [121,122,123]) await verify(id, 'js/analysis/signature/hex-sig-pack.js', async source => {
  const {encodeHsig1Pack: enc,decodeHsig1Pack: dec,computeHsig1Checksum: checksum} = await import(source);
  const pack = (arch,prologueLen,symbolName='f') => enc({entries:[{arch,prologueLen,symbolName}]});
  if (id===121) {
    for (const arch of ['xyz',3,'riscv64']) reject(()=>pack(arch,4),/unknown arch/);
    for (const arch of [undefined,null,'aarch64','arm64e','arm64',1]) eq(dec(pack(arch,4)).entries[0].arch,1);
    for (const len of [-1,0,3,4.5,33,NaN]) reject(()=>pack(1,len),/invalid prologueLen/);
  }
  if (id===122) {
    const longest='界'.repeat(21845); eq(dec(pack(1,4,longest)).entries[0].nameLen,65535);
    reject(()=>pack(1,4,longest+'x'),/uint16/);
  }
  for (let len = 4; len <= 32; ++len) {
    eq(dec(pack('x64',len)).entries[0].prologueLen,len);
    if (len%4===0) { eq(dec(pack('arm64',len)).entries[0].prologueLen,len); continue; }
    reject(()=>pack(1,len),/align/);
    const blob = pack(1,4);
    blob[32+0x17]=len;
    new DataView(blob.buffer).setUint32(0x1c,checksum(blob),true);
    reject(()=>dec(blob),/align/);
  }
});
if (!count) throw new Error('Unknown audit row: ' + select);
