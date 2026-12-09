import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const specs=[
 {id:'hex-engine',source:null,outputs:['wasm/hex_engine.wasm','js/core/hex-engine-wasm.js']},
 {id:'byte-search',source:'wasm/byte_search.c',outputs:['wasm/byte-search.wasm','js/platform/byte-search-wasm.js']},
 {id:'string-scan',source:'wasm/string_scan.c',outputs:['wasm/string-scan.wasm','js/bytesource/string-scan-wasm.js']},
 {id:'sat-solver',source:'wasm/sat_solver.c',outputs:['wasm/sat-solver.wasm','js/symbolic/solver/sat-wasm.js']},
 {id:'fnv64',source:'wasm/fnv64.c',outputs:['wasm/fnv64.wasm','js/core/identity/fnv64-wasm.js']},
];
// Only called in isolated shadow builds; no production build clears outputs.
export function prepareWasmOutputs(root){
 root=fs.realpathSync(root);
 for(const spec of specs)for(const rel of spec.outputs){
  const p=path.join(root,rel),dir=path.dirname(p);
  if(!fs.existsSync(dir))continue;
  if(fs.realpathSync(dir)!==dir)throw Error('symlinked output parent: '+rel);
  fs.rmSync(p,{force:true});
 }
}
export function createWasmInventory(root,built){
 if(!Array.isArray(built)||new Set(built).size!==built.length||built.some(id=>!specs.some(s=>s.id===id)))throw Error('invalid build inventory');
 return {schema:'hex-wasm-build-inventory-v1',groups:specs.map(s=>{
  const present=s.source===null||fs.existsSync(path.join(root,s.source));
  if(built.includes(s.id)!==present)throw Error('build group missing or unexpected: '+s.id);
  return {id:s.id,present,outputs:present?s.outputs.map(rel=>{
   const p=path.join(root,rel);
   if(!fs.existsSync(p)||!fs.lstatSync(p).isFile())throw Error('missing generated output: '+rel);
   const bytes=fs.readFileSync(p);
   if(!bytes.length)throw Error('empty generated output: '+rel);
   return {path:rel,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  }):[]};
 })};
}
export function validateWasmInventory(v){
 if(v?.schema!=='hex-wasm-build-inventory-v1'||!Array.isArray(v.groups)||v.groups.length!==specs.length)throw Error('invalid inventory schema');
 for(let i=0;i<specs.length;i++){
  const s=specs[i],g=v.groups[i];
  if(g?.id!==s.id||typeof g.present!=='boolean'||(!s.source&&!g.present)||!Array.isArray(g.outputs)||g.outputs.length!==(g.present?s.outputs.length:0))throw Error('missing or invalid group '+s.id);
  for(let j=0;j<g.outputs.length;j++){
   const o=g.outputs[j];
   if(o?.path!==s.outputs[j]||!Number.isSafeInteger(o.bytes)||o.bytes<=0||!(/^[a-f0-9]{64}$/.test(o.sha256)))throw Error('invalid output '+s.outputs[j]);
  }
 }
 return v;
}
export function compareWasmInventories(reference,candidate){
 validateWasmInventory(reference);validateWasmInventory(candidate);
 assert.deepEqual(candidate,reference,'WASM output inventory or bytes changed');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 const files=process.argv.slice(2);
 if(files.length<2)throw Error('reference and candidate required');
 const [a,...rest]=files.map(f=>JSON.parse(fs.readFileSync(f,'utf8')));
 for(const b of rest)compareWasmInventories(a,b);
 console.log('WASM build inventories and output digests match');
}
