import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSemanticModel } from '../js/blocks.js';
import { buildIR, OP } from '../js/ir.js';
import { uniqueReachableMergePredecessorIndex } from '../js/decompiler/passes/stack-join-arm-proof.js';
import { decompile } from '../js/decompile.js';

const pipe=fs.readFileSync('js/decompiler/pipeline-core.js','utf8');
const sem=fs.readFileSync('js/decompiler/semantic-core.js','utf8');
const loop=fs.readFileSync('js/decompiler/loop-repair.js','utf8');
const ir=fs.readFileSync('js/architecture/compat/ir-core-arm64-aapcs64-v1.js','utf8');
const pretty=fs.readFileSync('js/decompiler/pretty/c.js','utf8');

assert.doesNotMatch(pipe,/if \(d\.negate\)/);
assert.match(pipe,/d\.extra\?\.negate/);
// The stack-PHI pass now shares its arm proof with stack-return recovery.
// Exercise the real proof. Predecessor order differs from successor order.
const phi=fs.readFileSync('js/decompiler/passes/stack-phi-recovery.js','utf8');
assert.match(phi,/if \(yes == null \|\| !successors\.includes\(yes\)\) return \{ yes: null, no: null, exact: false \}/);
assert.match(phi,/sharedControllerForMerge\(ir, mergeBlock, predecessors/);
assert.match(phi,/incoming\[control\.yesIndex\], incoming\[control\.noIndex\]/);
const arms=fs.readFileSync('js/decompiler/passes/stack-join-arm-proof.js','utf8');
assert.match(arms,/yesIndex < 0 \|\| noIndex < 0 \|\| yesIndex === noIndex/);
assert.match(arms,/candidates\[0\]\.depth === candidates\[1\]\.depth\) return null/);
assert.doesNotMatch(arms,/candidates\.sort\(\(a, b\) => b\.row - a\.row\)/);
const arm = (edges, successor) => uniqueReachableMergePredecessorIndex({
  blocks:edges.map((succ,index) => ({ index, succ })),
}, 0, successor, 3, [2,1]);
const diamond = [[1,2],[3],[3],[]];
assert.equal(arm(diamond, 1), 1);
assert.equal(arm(diamond, 2), 0);
assert.equal(arm(diamond, 4), -1);
assert.equal(arm([[1,2,3],[3],[3],[]], 1), -1);
assert.equal(arm([[1,1],[3],[3],[]], 1), -1);
assert.equal(arm([[1,2],[3,2],[3],[]], 1), -1);
assert.equal(arm([[1,2],[3],[3,1],[]], 2), -1);

assert.match(ir,/addressDispOp/);
assert.match(ir,/writebackDispOp/);
assert.match(ir,/mem\?\.mode === 'post' \|\| \(mem && mem\.base && !mem\.index\) \? 0n/);
assert.match(ir,/value: writebackDisp/);
assert.doesNotMatch(ir,/if \(irCache\.has\(model\)\)/);
assert.match(ir,/function irConfigurationKey/);
assert.match(ir,/prototypeRevision/);
assert.match(ir,/evidenceGeneration/);

const ret=sem.slice(sem.indexOf('function returnValueAt'),sem.indexOf('function feedsReturn'));
assert.doesNotMatch(ret,/candidate=reachingRegisterValue/);
assert.match(ret,/return reg \? reachingRegisterValue/);
const pret=pipe.slice(pipe.indexOf('function returnValueAt(inst, state, priorSelection = null)'),pipe.indexOf('function semanticFacts'));
assert.doesNotMatch(pret,/candidate=reachingRegisterValue/);
assert.match(pret,/return \(reg \? reachingRegisterValue.*: null\) \?\? priorSelection/);
const faithful=sem.slice(sem.indexOf('function faithfulCfg'));
assert.match(faithful,/const rv = returnValueAt\(term, ctx\)/);

assert.match(pretty,/export function integerText/);
assert.match(sem,/import \{ integerText \}/);
assert.match(sem,/return integerText\(v, bits, signed\)/);
assert.match(sem,/d\.extra\?\.widen/);
assert.match(sem,/__arm64_ubfiz/);
assert.match(sem,/bitfieldKind === 'bfxil'/);
assert.match(sem,/cmp\.sub !== 'sub'/);
assert.match(loop,/renderNZCVCondition/);

function make(lines) {
  const base=0x100000000n;
  const raw=lines.map((text,row)=>{const p=text.indexOf(' ');return {row,address:base+BigInt(row*4),mn:p<0?text:text.slice(0,p),ops:p<0?'':text.slice(p+1)}});
  const rowOfAddress=(addr)=>Number((BigInt(addr)-base)/4n);
  return {model:buildSemanticModel(raw,{startRow:0,endRow:raw.length-1,rowOfAddress}),rowOfAddress,base};
}

// #130: unknown/void must not become a value return merely because x0 was
// defined in the RET block; trusted ABI/type evidence may select x0.
{
  const {model,rowOfAddress,base}=make(['mov x0, #7','ret']);
  // #130 concerns the RET's ABI input. The renderer may independently
  // infer a value after MOV, but a declared void function never returns it.
  const retArgs = options => buildIR(model,{rowOfAddress,...options}).instructions.find(i=>i.op===OP.RET).args;
  assert.equal(retArgs({}).length, 0);
  assert.equal(retArgs({returnType:'void'}).length, 0);
  assert.equal(retArgs({returnType:'int64'}).at(0)?.value?.reg, 'x0');
  const unknown=decompile(model,{addr:base,name:'void_ret',returnType:'void',rowOfAddress,beginner:false});
  assert.match(unknown.pseudocode,/return;/);
  assert.doesNotMatch(unknown.pseudocode,/return\s+(?:7|0x7)\s*;/i,unknown.pseudocode);
  const trusted=decompile(model,{addr:base,name:'known_ret',rowOfAddress,returnType:'int64',beginner:false});
  assert.match(trusted.pseudocode,/return\s+(?:7|0x7)\s*;/i,trusted.pseudocode);
}

console.log('decompiler/IR open issue batch 1 guards passed');
