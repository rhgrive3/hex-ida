import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createWasmInventory,compareWasmInventories,prepareWasmOutputs} from '../../tools/ci/wasm-inventory.mjs';
import {chooseActualPartition} from '../../tools/ci/cache-contract.mjs';
import {selectEntries} from '../../tools/validation/run-registry.mjs';
test('Dockerfile shell-form RUN and installer syntax are valid and closure required',()=>{
 const text=fs.readFileSync(new URL('../../tools/ci/toolchains/Dockerfile',import.meta.url),'utf8');
 const lines=text.split('\n');const idx=lines.findIndex(l=>l.startsWith('RUN '));assert.ok(idx>=0);
 let command=lines[idx].slice(4),i=idx;
 while(lines[i].endsWith('\\')){i++;assert.ok(i<lines.length);command+='\n'+lines[i];}
 assert.ok(lines.slice(i+1).every(l=>l.trim()===''||l.startsWith('#')));
 assert.equal(command.match(/\/bin\/bash \/tmp\/install\.sh/g)?.length,1);
 assert.ok(command.includes('"$APT_SNAPSHOT" "$PACKAGE_LOCK" "$PACKAGE_CLOSURE_SHA256"'));
 assert.equal(spawnSync('bash',['-n','-c',command]).status,0);
 for(const script of ['install.sh','snapshot-apt.sh','resolve-lock.sh','build-shadow.sh'])assert.equal(spawnSync('bash',['-n',new URL('../../tools/ci/toolchains/'+script,import.meta.url).pathname]).status,0);
});
test('producer inventory detects missing required and disappearing optional outputs',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-wasm-inventory-'));
 try{
  const write=(rel,s='bytes')=>{const p=path.join(root,rel);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,s);};
  write('wasm/hex_engine.wasm');
  assert.throws(()=>createWasmInventory(root,['hex-engine']),/missing generated output/);
  write('js/core/hex-engine-wasm.js');
  const reference=createWasmInventory(root,['hex-engine']);
  write('wasm/byte-search.wasm','stale');
  assert.deepEqual(createWasmInventory(root,['hex-engine']),reference);
  write('wasm/byte_search.c');assert.throws(()=>createWasmInventory(root,['hex-engine']),/missing or unexpected/);
  assert.throws(()=>createWasmInventory(root,['hex-engine','byte-search']),/missing generated output/);
  write('js/platform/byte-search-wasm.js');
  const optional=createWasmInventory(root,['hex-engine','byte-search']);
  assert.throws(()=>compareWasmInventories(reference,optional));
  write('wasm/byte-search.wasm','new');assert.throws(()=>compareWasmInventories(optional,createWasmInventory(root,['hex-engine','byte-search'])));
  fs.rmSync(path.join(root,'wasm/byte_search.c'));
  assert.throws(()=>compareWasmInventories(optional,createWasmInventory(root,['hex-engine'])));
  // A successful no-op builder cannot be certified from a previous stage.
  prepareWasmOutputs(root);
  assert.throws(()=>createWasmInventory(root,['hex-engine']),/missing generated output/);
  assert.equal(fs.existsSync(path.join(root,'wasm/byte-search.wasm')),false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('actual selector finds three feasible shards when two are overloaded',()=>{
 const tests=[{path:'a',runner:'node-test',lane:'pr-fast'},{path:'b',runner:'node-test',lane:'pr-fast'},{path:'c',runner:'node-test',lane:'pr-fast',serial:true}];
 const registries=[{file:'fixture',owner:'fixture',tests}];
 const timings={ok:true,durations:new Map([['a',400000],['b',350000]]),fallbackMs:375000};
 const entries=[{id:'a',p95Ms:800000,serial:false},{id:'b',p95Ms:700000,serial:false},{id:'c',p95Ms:30000,serial:true}];
 const opts={slots:2,queueMs:180000,setupMs:30000,maxShardMs:840000,maxShards:3};
 const partition=n=>Array.from({length:n},(_,i)=>selectEntries({lane:'pr-fast',registries,timings,shard:(i+1)+'/'+n}).map(e=>e.path));
 assert.equal(chooseActualPartition(entries,{...opts,maxShards:2},partition),null);
 const plan=chooseActualPartition(entries,opts,partition);
 assert.equal(plan.shards.length,3);assert.equal(Math.max(...plan.actualPredictedMs),830000);
 assert.throws(()=>chooseActualPartition(entries,opts,()=>[['a','b','b']]),/coverage mismatch/);
});
