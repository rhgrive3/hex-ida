// #9993 [436] B9, [437] B5, [438] B7. Node-only synthetic SSA replay.
// node docs/audit/repro-pr-9993-j2-ssa.mjs [checkout-root]
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const root = process.argv[2] ? pathToFileURL(process.argv[2] + '/') : new URL('../../', import.meta.url);
const { buildSemanticSsa } = await import(new URL('js/semantics/ssa/build.js',root));
const { validateSemanticSsa } = await import(new URL('js/semantics/ssa/validate.js',root));
let failed = 0;
function check(name, run) {
  try { console.log('ok',name,run() ?? ''); }
  catch (e) { failed++; console.log('FAIL',name,String(e.message).slice(0,180)); }
}
const origin = { operationIds:['test'] };
const type = widthBits => ({kind:'bitvector',widthBits});
const ref = key => ({key,kind:'logical-state',scope:'function'});
const seed = (id,variableKey = null,kind='entry') =>
  ({id,kind,machineType:type(32),variableKey,sourceEntityId:'input:'+id,origin});
const read = (id,blockId='entry',key='A',outputs=[id+'Value']) =>
  ({id,kind:'state-read',blockId,inputs:[],outputs,variable:ref(key),origin});
const write = (id,blockId='entry',key='A') =>
  ({id,kind:'state-write',blockId,inputs:['source'],outputs:[],variable:ref(key),origin});
const unknown = {id:'clobber',kind:'unknown-state-write',blockId:'entry',inputs:[],outputs:[],
  completeness:'unknown',unknown:{reason:'unknown state',categories:['state']},origin};
const gap = {...unknown.unknown,detail:{nodeId:'clobber'}};
const diamond = [['entry','l','conditional-true'],['entry','r','conditional-false'],['l','join'],['r','join']];
function example(nodes,{edges=[],seeds=[seed('A0','A')],unknowns=[]}={}) {
  const blocks = [...new Set(['entry',...edges.map(e=>e[1]),...nodes.map(n=>n.blockId)])];
  const common = {functionId:'reaching',entryBlockId:'entry'};
  const ir = {...common,contractVersion:'2.0.0',schemaVersion:2,nodes,origin,unknowns,
    completeness:unknowns.length ? 'partial':'complete',
    blocks:blocks.map(id=>({id,nodeIds:nodes.filter(n=>n.blockId===id).map(n=>n.id),origin})),
    values:[...seeds,seed('source'),...nodes.flatMap(n=>n.outputs.map(id=>({id,kind:'definition',
      machineType:type(id==='wide'?64:32),definitionNodeId:n.id,sourceEntityId:'output:'+id,origin})))]};
  const cfg = {...common,blocks:blocks.map(id=>({id,successors:edges.filter(e=>e[0]===id).map(([,to,kind='branch'])=>({to,kind}))}))};
  const ssa = buildSemanticSsa(ir,cfg);
  validateSemanticSsa(ssa,ir,cfg);
  const copy = structuredClone(ssa);
  const use = name => copy.uses.find(u=>u.proof.kind==='renamed-use' && u.sourceEntityId===name);
  const def = name => copy.definitions.find(d=>d.variableKey && d.sourceEntityId===name);
  function reject(pattern) { assert.throws(()=>validateSemanticSsa(copy,ir,cfg),pattern); }
  return {copy,use,def,reject};
}
for(const early of [false,true]) check('436 / same spelling for unknown seed and unknown write, early read='+early,()=>{
  const inputs = [[...(early?[read('early')]:[]),unknown,read('late')],{unknowns:[gap],seeds:[seed('clobber','A','unknown')]}];
  const {copy,use} = example(...inputs);
  const id = kind=>copy.definitions.find(d=>d.proof.kind===kind).valueId;
  assert.notEqual(id('entry-seed'),id('unknown-state-definition'));
  if(early) assert.equal(use('early').valueId,id('entry-seed'));
  assert.equal(use('late').valueId,id('unknown-state-definition'));
  assert.deepEqual(copy,example(...inputs).copy);
});
check('436 / explicit undef and absent seed are distinct across snapshots',()=>{
  const explicit=example([read('r')],{seeds:[seed('entry','A','undef')]});
  const implicit=example([read('r')],{seeds:[]});
  assert.notEqual(explicit.use('r').valueId,implicit.use('r').valueId);
});
const stale = /stale-reaching-definition|killed-by-intervening-definition/;
const missing = /missing-(?:ir-)?(?:use|definition)/;
function substitute(data,from,err=stale) {
  data.use('r').valueId=data.def(from).valueId;
  data.reject(err);
}
check('437 / same-block overwritten definition',()=>substitute(example([write('a'),write('b'),read('r')]),'a'));
check('437 / state-write with no subsequent read still requires a definition',()=>{
  const {copy,reject} = example([write('a')]);
  copy.definitions=copy.definitions.filter(d=>d.sourceEntityId!=='a');
  reject(missing);
});
check('437 / scalar definition cannot substitute for state definition',()=>{
  const {copy,def,reject} = example([write('a')]);
  def('a').variableKey=null;
  reject(missing);
});
check('438 / dominating write in source, intermediate or use block',()=>{
  for(const at of ['entry','mid','exit']) substitute(example([write('a'),write('b',at),read('r','exit')],
    {edges:[['entry','mid'],['mid','exit']]}),'a');
});
check('438 / merge phi kills the entry value',()=>substitute(example([write('a','l'),read('r','join')],{edges:diamond}),'A0'));
check('438 / same-width other variable cannot stand in for A',()=>substitute(example([write('b','entry','B'),read('r')]),'b',/use-variable-mismatch/));
check('438 / state observation needs each output, not just its node',()=>{
  const {copy,reject} = example([read('r','entry','A',['one','two','wide'])]);
  assert.equal(copy.uses.length,3);
  copy.uses=copy.uses.filter(u=>u.proof.sourceSemanticValueId!=='two');
  reject(missing);
});
for(const kind of ['call','intrinsic']) check('438 / '+kind+' dedup, read-before-write and missing read',()=>{
  const summary={stateReads:[ref('A'),ref('A'),ref('B')],stateWrites:[ref('A')],determinism:'deterministic',
    memoryRead:{scope:'none'},memoryWrite:{scope:'none'},
    ...(kind==='call'?{summarySource:'fixture',completeness:'complete',noreturn:false,mayThrow:false,targetEntityIds:['noop']}:{symbolicDetail:'available'})};
  const n={id:'s',kind,blockId:'entry',inputs:[],outputs:[],origin,[kind]:summary,...(kind==='intrinsic'?{operator:'test'}:{})};
  const {copy,reject,use,def}=example([write('w'),n,read('r')]);
  assert.equal(use('r').valueId,def('s').valueId);
  assert.equal(copy.uses.find(u=>u.sourceEntityId==='s' && u.proof.variableIdentity?.key==='A').valueId,def('w').valueId);
  copy.uses=copy.uses.filter(u=>u.proof.variableIdentity?.key!=='B');
  reject(missing);
});
check('438 / located and unlocated unknown writes supersede a concrete value',()=>{
  substitute(example([write('a'),unknown,read('r')],{unknowns:[gap]}),'a');
  substitute(example([write('a'),read('r')],{unknowns:[unknown.unknown]}),'a');
});
check('438 / redefinitions in siblings do not escape, type variants and unreachable blocks remain valid',()=>{
  example([write('w','l'),read('r','r'),read('dead','detached'),read('joinR','join','A',['one','wide'])],{edges:diamond});
});
check('436 / unknown scalar whose id spells a later node is still live on entry',()=>{
  example([{...write('w','entry','B'),inputs:['clobber']},unknown],{seeds:[seed('clobber',null,'unknown')],unknowns:[gap]});
});
check('438 / a typed summary requires all variants, not two reads of one type',()=>{
  const n={id:'s',kind:'intrinsic',blockId:'entry',inputs:[],outputs:[],origin,operator:'test',
    intrinsic:{stateReads:[ref('A')],determinism:'deterministic',memoryRead:{scope:'none'},memoryWrite:{scope:'none'},symbolicDetail:'available'}};
  const {copy,reject}=example([read('r','entry','A',['one','wide']),n]);
  assert.equal(copy.uses.length,4);
  copy.uses=copy.uses.filter(u=>!(u.sourceEntityId==='s' && u.proof.machineType.widthBits===64));
  reject(missing);
});
check('438 / use types must follow individual output ids',()=>{
  const {copy,reject}=example([read('r','entry','A',['one','wide'])]);
  const [a,b]=copy.uses;
  [a.proof.sourceSemanticValueId,b.proof.sourceSemanticValueId]=[b.proof.sourceSemanticValueId,a.proof.sourceSemanticValueId];
  reject(/use-type-mismatch|missing-ir-use/);
});
check('438 / fast identity checks do not discard additional proof fields',()=>{
  const x=example([read('r')]);
  x.use('r').proof.variableIdentity.physicalIdentity={kind:'register',registerId:'other'};
  x.reject(/use-variable-mismatch/);
  const y=example([read('r')]);
  y.use('r').proof.machineType.laneCount=2;
  y.reject(/use-type-mismatch/);
});
if(failed) process.exitCode=1;
