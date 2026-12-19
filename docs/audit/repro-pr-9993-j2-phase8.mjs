// #9993 B7 [317] and B8 [318]. Node-only replay, no corpus, web, or target input.
// node docs/audit/repro-pr-9993-j2-phase8.mjs [checkout-root]
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const root = process.argv[2] ? pathToFileURL(process.argv[2] + '/') : new URL('../../', import.meta.url);
const phase = file => import(new URL('js/decompiler/phase8/' + file + '.js',root));
const { fixture } = await import(new URL('tests/phase8/helpers/ir-fixtures.mjs',root));
const { SCCP_PASS, runSccpPass } = await phase('sccp');
const { seedAnalysisState, runPassTransaction } = await phase('transaction');
const { truncateFact } = await phase('range');
const { runStructuringPass, classifyEdge } = await phase('structuring');
let failed = 0;
function check(name, run) {
  try { console.log('ok',name,run() ?? ''); }
  catch (e) { failed++; console.log('FAIL',name,String(e.message).slice(0,180)); }
}
function analyze(f) {
  const state = seedAnalysisState(f.build());
  const pass = {descriptor:SCCP_PASS,run:runSccpPass};
  assert.equal(runPassTransaction(state,pass,{analysis:state},{}).committed,true);
  const facts = state.get('ranges');
  assert.equal(facts.completeness,'complete');
  return facts;
}
check('317 / inconsistent binary widths do not leak product, constant, or compatibility widths', () => {
  const widths = [1,8,16,32,64,128];
  let n = 0;
  for (const src of widths) {
    const f = fixture('width').block(0), x = f.opaque(src), results = [];
    for (const dst of widths) for (const op of ['and','or','xor','add']) {
      for (const mask of [0n,15n,256n]) results.push(f.binary(op,x,f.constant(mask,src),dst));
    }
    f.ret();
    const facts = analyze(f);
    for (const r of results) {
      const fact = facts.facts.get(r.id);
      assert.equal(fact.bits,r.bits);
      assert.equal(fact.valueId,r.id);
      assert.deepEqual(facts.ranges.get(r.id),fact.range);
      assert.equal(fact.range.bits,r.bits);
      assert.ok(fact.provenance.instructionIds.includes(r.def.origin.instructionIds[0]));
      assert.ok(!facts.constants.has(r.id) || facts.constants.get(r.id).bits === r.bits);
      n++;
    }
  }
  return n;
});
check('317 / a missing cast cannot prune a CFG arm only when the operand is unknown', () => {
  for (const explicit of [false,true]) for (const known of [true,false]) {
    const f = fixture('branch').block(0);
    const x = known ? f.constant(1n,16) : f.opaque(16);
    const z = f.binary('and',x,f.constant(0n,16),explicit ? 16 : 1);
    const cond = explicit ? f.cast('trunc',z,1) : z;
    f.conditionalBranch(cond,1,2);
    f.block(1).ret();
    f.block(2).ret();
    const facts = analyze(f);
    assert.deepEqual([...facts.unreachableBlockIndexes],explicit ? [1] : []);
    assert.equal(facts.constants.get(cond.id)?.value,explicit ? 0n : undefined);
  }
});
check('317 / explicit truncation retains bounded values, provenance and predicate width', () => {
  const f = fixture('declared-trunc').block(0);
  const x = f.opaque(16);
  const masked = f.binary('and',x,f.constant(15n,16),16);
  const narrow = f.cast('trunc',masked,8);
  const badCmp = f.binary('eq',x,f.constant(1n,16),8);
  f.ret();
  const facts = analyze(f);
  const get = r => facts.facts.get(r.id);
  assert.deepEqual([get(narrow).bits,get(narrow).range.lower,get(narrow).range.upper],[8,0n,15n]);
  assert.deepEqual([get(badCmp).bits,get(badCmp).status],[1,'malformed']);
  // B7's extra provenance option was ignored by the two-argument function.
  assert.deepEqual(truncateFact(get(masked),8,{provenance:false}),truncateFact(get(masked),8));
  assert.ok(get(narrow).provenance.instructionIds.includes(narrow.def.origin.instructionIds[0]));
});
check('318 / guard exit and other loop exits must agree before a break', () => {
  for (const [guards,others,target] of [
    [[],[4],'loop-break'], [[4],[4],'loop-break'], [[5],[4],'residual-goto'],
    [[4,5],[4],'residual-goto'], [[4],[4,5],'residual-goto'],
  ]) {
    const loop = {header:0,classification:'natural',guardBlock:0,exitEdges:[
      ...guards.map(to=>({from:0,to})),...others.map(to=>({from:1,to}))]};
    const ctx = {loopsByHeader:new Map(), innermostLoopOf:()=>loop, loopExitedBy:()=>loop};
    assert.equal(classifyEdge({from:1,to:4,kind:'branch'},ctx).construct,target);
    if (guards.length) assert.equal(classifyEdge({from:0,to:guards[0],kind:'branch'},ctx).construct,'loop-guard-exit');
  }
});
const conditional = (a,b,ipdom) => {
  const blocks = [{index:0,succ:[1,2]},{index:1,succ:[]},{index:2,succ:[]},{index:3,succ:[1,2]}];
  const analysis = new Map([['cfg',{blocks}],['dominators',{postDominators:[null,a,b],ipdom}]]);
  let facts;
  runStructuringPass({analysis},{},{stage:(_,v)=>{facts=v;}});
  assert.equal(facts.edges.length,4);
  return facts.edges;
};
check('318 / single-pass raw arrays, not quadratic scans', () => {
  let walks = 0;
  const a = Array.from({length:128},(_,i)=>200-i);
  const b = [95,99,103,181];
  Object.defineProperty(b,Symbol.iterator,{value:function*(){ walks++; yield* Array.prototype.values.call(this); }});
  assert.ok(conditional(a,b).every(e=>e.reason.endsWith('block 95')));
  assert.equal(walks,1);
});
check('318 / self-arm joins and absent evidence survive normalization', () => {
  const join = (a,b,ipdom) => assert.ok(conditional(a,b,ipdom).every(e=>e.reason.endsWith('block 2')));
  join([1,2],[2]);
  join(new Set([1,2]),new Set([2]));
  join(null,null,[null,2,null]);
  join(null,null,new Map([[1,2],[2,null]]));
  assert.ok(conditional(null,null).every(e=>e.reason.endsWith('unavailable')));
  assert.ok(conditional([1],[2]).every(e=>e.construct==='if-branch'));
});
check('318 / independent minimum-common-element oracle, arrays and sets in either order', () => {
  const subset = mask => [9,8,7,6].filter((_,i)=>mask & (1<<i));
  let n = 0;
  for (let l=0;l<16;l++) for (let r=0;r<16;r++) {
    const xs = [1,...subset(l)], ys = [2,...subset(r)];
    const common = Math.min(...xs.filter(x=>ys.includes(x)));
    for (const a of [xs,new Set(xs)]) for (const b of [ys,new Set(ys)]) {
      const edges = conditional(a,b);
      if (!Number.isFinite(common)) assert.ok(edges.every(e=>e.construct==='if-branch'));
      else assert.ok(edges.every(e=>e.reason.endsWith('block '+common)));
      n++;
    }
  }
  return n;
});
if (failed) process.exitCode=1;
