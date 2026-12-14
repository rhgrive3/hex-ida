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
