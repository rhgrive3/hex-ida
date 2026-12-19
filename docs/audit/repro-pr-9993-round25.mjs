// Manual exact-snapshot audit replay. Executes existing canonical test section 7 with synthetic localStorage, not full test suite.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {TextEncoder,TextDecoder} from 'node:util';
function read(path,expected){const b=readFileSync(new URL('../../'+path,import.meta.url));assert.equal(createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex'),expected);return b.toString('utf8')}

async function verify(tests,source,Encoder,assert) {
  const api=Function("recordFallback","TextEncoder",source.replace(/^import .*;\s*$/gm,"").replace(/\bexport /g,"")+"\nreturn DeltaSessionStore;")(()=>{},Encoder);
  const start=tests.indexOf("function createMemoryLocalStorage("),end=tests.indexOf("function createMockIndexedDB(",start);
  const begin=tests.indexOf("/* ── 7. C1:"),finish=tests.indexOf("/* ── 8.",begin);
  if([start,end,begin,finish].some(i=>i<0))throw Error("source markers missing");
  let n=0;
  const counted={equal(...args){assert.equal(...args);n++},ok(...args){assert.ok(...args);n++},deepEqual(...args){assert.deepEqual(...args);n++}};
  const Buffer={byteLength(text){return new Encoder().encode(text).byteLength}};
  await Function("DeltaSessionStore","Buffer","assert","return (async()=>{"+tests.slice(start,end)+tests.slice(begin,finish)+"})()")(api,Buffer,counted);
  return n;
}

const n=await verify(read('tests/delta-session.mjs','1f0a4bcd87b9daf0a17748e9c73e7b5e5c3e10ed'),read('js/cache/delta-session.js','7b4362b8ef621e15f172935bddb9e84a217725d0'),TextEncoder,assert);assert.equal(n,54);console.log(n+' assertions passed');

function verifyCycles(source,assert) {
  const sanitize=Function("recordFallback",source.replace(/^import .*;\s*$/gm,"").replace(/\bexport /g,"")+"\nreturn sanitizeJsonValue;")(()=>{});
  let n=0;
  const eq=(a,b)=>{assert.deepEqual(a,b);n++};
  const array=[];array.push(array);
  const object={name:"a"};object.self=object;
  const shared={x:7};const a={};const b={a};a.b=b;
  const mix=[];const map=new Map([["mix",mix]]);mix.push(map);
  const set=new Set();set.add(set);
  const nested={x:[shared,shared],y:shared};
  for(const [value,want] of [[array,[null]],[object,{name:"a",self:null}],[a,{b:{a:null}}],[mix,[{mix:null}]],[set,[null]],[nested,{x:[{x:7},{x:7}],y:{x:7}}],[{a:undefined,b:()=>{},c:new Uint8Array(2),d:3},{d:3}]])eq(sanitize(value),want);
  const seen=new WeakSet();eq(sanitize(object,0,seen),{name:"a",self:null});eq(seen.has(object),false);eq(sanitize(object,0,seen),{name:"a",self:null});
  return n;
}

const cycles=verifyCycles(read('js/cache/delta-session.js','7b4362b8ef621e15f172935bddb9e84a217725d0'),assert);assert.equal(cycles,10);console.log(cycles+' cycle assertions passed');

async function verifyMemory(memorySource,walSource,Encoder,Decoder,assert) {
  const wal=Function("TextEncoder","TextDecoder",walSource.replace(/\bexport /g,"")+"\nreturn {HexDbWal,WAL_DEFAULT_MAX_BYTES,WAL_OP_PUT,WAL_OP_DEL,crc32c};")(Encoder,Decoder);
  const C=Function("TextEncoder","HexDbWal","WAL_DEFAULT_MAX_BYTES","WAL_OP_PUT","WAL_OP_DEL","crc32c",memorySource.replace(/^import .*;\s*$/gm,"").replace(/\bexport /g,"")+"\nreturn HexDbMemoryBackend;")(Encoder,wal.HexDbWal,wal.WAL_DEFAULT_MAX_BYTES,wal.WAL_OP_PUT,wal.WAL_OP_DEL,wal.crc32c);
  let n=0;const eq=(a,b)=>{assert.deepEqual(a,b);n++};
  for(const limit of [0,1,3,5,10,NaN,Infinity,-1,"3"]){
    const m=new C({maxBytes:1000});await m.open({binaryKey:"a"});
    await m.put("s","empty",new Uint8Array(0));await m.put("s","first",new Uint8Array(2));await m.put("s","second",new Uint8Array(3));
    const target=Number.isFinite(Number(limit))?Math.max(0,Number(limit)):0;
    const keys=target===0?[]:target<3?[]:target<5?["second"]:["empty","first","second"];
    const expected=target===0||target<3?5:target<5?2:0;
    eq(m.evictToBytes(limit),expected);eq(await m.listKeys("s"),keys);let st=await m.stats();eq(st.totalBytes,5-expected);eq(st.entryCount,keys.length);eq(st.evictedCount,3-keys.length);eq(st.degraded,keys.length!==3);
  }
  for(const max of [1,3,100]){
    const m=new C({maxBytes:1000,walMaxBytes:10000});await m.open({binaryKey:"a"});await m.put("s","x",new Uint8Array(2));await m.put("s","y",new Uint8Array(3));await m.checkpoint();let oldWal=m._wal;
    await m.open({binaryKey:"a",maxBytes:max,walMaxBytes:999});eq(m._wal===oldWal,true);eq(m._wal.maxBytes,999);let st=await m.stats();eq(st.totalBytes,max<3?0:max<5?3:5);eq(st.checkpointCount,1);
    await m.open({binaryKey:"b"});st=await m.stats();eq(st.binaryKey,"b");eq(st.entryCount,0);eq(st.totalBytes,0);eq(st.walLsn,0);eq(st.walBytes,0);eq(st.evictedCount,0);eq(st.checkpointCount,0);eq(st.degraded,false);eq(m._wal===oldWal,false);eq(m._wal.maxBytes,999);eq(await m.get("s","y"),null);
  }
  return n;
}

const memoryChecks=await verifyMemory(read('js/cache/hexdb/hexdb-memory.js','08115482de69538524c58ec517fd670cb01baf70'),read('js/cache/hexdb/hexdb-wal.js','c170aa9ec1ef1ee9a28d23c128af122e4fbca7ee'),TextEncoder,TextDecoder,assert);assert.equal(memoryChecks,99);console.log(memoryChecks+' memory assertions passed');
