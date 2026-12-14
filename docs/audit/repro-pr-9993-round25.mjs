// Manual exact-snapshot audit replay. Executes existing canonical test section 7 with synthetic localStorage, not full test suite.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {TextEncoder} from 'node:util';
function read(path,expected){const b=readFileSync(new URL('../../'+path,import.meta.url));assert.equal(createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex'),expected);return b.toString('utf8')}

async function verify(tests,source,Encoder,assert) {
  const api=Function("recordFallback","TextEncoder",source.replace(/^import .*;\s*$/gm,"").replace(/\bexport /g,"")+"\nreturn DeltaSessionStore;")(()=>{},Encoder);
  const start=tests.indexOf("function createMemoryLocalStorage("),end=tests.indexOf("function createMockIndexedDB(",start);
  const begin=tests.indexOf("/* ── 7. C1:"),finish=tests.indexOf("// Define the fixtures",begin);
  if([start,end,begin,finish].some(i=>i<0))throw Error("source markers missing");
  let n=0;
  const counted={equal(...args){assert.equal(...args);n++},ok(...args){assert.ok(...args);n++},deepEqual(...args){assert.deepEqual(...args);n++}};
  const Buffer={byteLength(text){return new Encoder().encode(text).byteLength}};
  await Function("DeltaSessionStore","Buffer","assert","return (async()=>{"+tests.slice(start,end)+tests.slice(begin,finish)+"})()")(api,Buffer,counted);
  return n;
}

const n=await verify(read('tests/delta-session.mjs','1f0a4bcd87b9daf0a17748e9c73e7b5e5c3e10ed'),read('js/cache/delta-session.js','7b4362b8ef621e15f172935bddb9e84a217725d0'),TextEncoder,assert);assert.equal(n,22);console.log(n+' assertions passed');

function verifyCycles(source) {
  const sanitize=Function("recordFallback",source.replace(/^import .*;\s*$/gm,"").replace(/\bexport /g,"")+"\nreturn sanitizeJsonValue;")(()=>{});
  let n=0;
  const eq=(a,b)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw Error("cycle fixture mismatch");n++};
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

const cycles=verifyCycles(read('js/cache/delta-session.js','7b4362b8ef621e15f172935bddb9e84a217725d0'));assert.equal(cycles,10);console.log(cycles+' cycle assertions passed');
