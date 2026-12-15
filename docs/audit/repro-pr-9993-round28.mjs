// Exact-source audit replay, synthetic memory growth outcomes, not full WASM integration.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const source = readFileSync(fileURLToPath(new URL('../../js/core/wasm-page-broker.js', import.meta.url)), 'utf8');
if (!process.argv[2]) throw Error('Pass historical source file extracted from Git blob 5da905ec39508acf4904a6f039e95298049a7d75');
const historical = readFileSync(process.argv[2], 'utf8');
function blob(s) { const b=Buffer.from(s); return createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex'); }
if (blob(source) !== '50e64d5ef1f37ce0a04176d3a0f16ed4bf2f378b' || blob(historical) !== '5da905ec39508acf4904a6f039e95298049a7d75') throw Error('source blob mismatch');
function verify(source,oldSource){const load=s=>Function(s.replace(/\bexport /g,"")+"\nreturn WasmPageBroker;")();const Current=load(source),Original=load(oldSource);let n=0;const eq=(a,b,msg)=>{if(a!==b)throw Error(msg+': '+a+' != '+b);n++};for(const [name,C] of [["current",Current],["original",Original]])for(const mode of ["throw","negative","success"]){for(const enough of [true,false]){const memory={buffer:new ArrayBuffer(65536),grow(){if(enough)this.buffer=new ArrayBuffer(131072);if(mode==="throw")throw Error("synthetic grow failure");return mode==="negative"?-1:1;}};const b=new C(memory);let result,error;try{result=b.ensureCapacity(131072,"audit");}catch(e){error=e;}if(enough){eq(result,memory.buffer,name+" buffer");eq(error,undefined,name+" no error");eq(b._generation,1,name+" raw generation");if(name==="current"){eq(b.generation,1,"no double generation");eq(b.buffer,memory.buffer,"fresh getter");eq(b.generation,1,"stable generation");}}else{eq(error?.code,"WASM_MEMORY_GROW_FAILED",name+" insufficient");eq(result,undefined,name+" no result");}}}return n}
const n=verify(source,historical);if(n!==39)throw Error('unexpected assertion count');console.log(n+' assertions passed');
