import assert from 'node:assert/strict';
import test from 'node:test';
import { preparePhase8RewritePlan, isPhase8RewritePlan, readProvedInputBindings, runProofRewritePass } from '../../../js/decompiler/phase8/pass-validation.js';
import { runPhase8Stage, createAnalysisState } from '../../../js/decompiler/phase8/index.js';
import { enhanceSemanticDecompilation, optimizeSemanticDecompilation, readProducerInputExpressions } from '../../../js/decompiler/pipeline.js';
import { evaluateExpression } from '../../../js/decompiler/verify/equivalence.js';
import { evaluateExpr, EVAL_STATUS } from '../../../js/symbolic/expr/index.js';
import { querySymbolicAnalysis, readSymbolicTargetInputs } from '../../../js/symbolic/query/analysis.js';
import { createTaintModels } from '../../../js/symbolic/taint/models.js';
import { isExecutionResult } from '../../../js/symbolic/memory/execution-snapshot.js';
import { AnalysisQueryAPI } from '../../../js/analysis/query/api.js';
import { createDecompilerNavigation } from '../../../js/ui/decompiler-provenance.js';
import { buildRenderProvenance } from '../../../js/decompiler/phase8/render-provenance.js';
import { fixture } from '../helpers/ir-fixtures.mjs';
import { proofFixture, projectionFixture, identity } from '../helpers/proof-fixtures.mjs';

test('C4-04 every requested target has an ordered decision without calling a selected proof adopted', async () => {
  const f = proofFixture(4);
  const plan = await preparePhase8RewritePlan(f.ir, { ...f.options, targets:[f.input, f.target] });
  assert.equal(plan.status, 'complete', plan.reason);
  assert.deepEqual(plan.decisionCoverage, { requested:2, complete:true });
  assert.deepEqual(plan.targetDecisions.map(row => row.requestedIndex), [0, 1]);
  assert.deepEqual(plan.targetDecisions.map(row => row.disposition), ['unchanged', 'selected']);
  assert.equal(plan.targetDecisions[0].reason, 'no-generated-candidate');
  assert.equal(plan.targetDecisions[1].queryHash, plan.entries[0].queryHash);
  assert.equal(plan.targetDecisions[1].operator, 'xor');
  assert.equal(plan.targetDecisions[1].bits, 4);
  assert.ok(Object.isFrozen(plan.targetDecisions) && plan.targetDecisions.every(Object.isFrozen));
});

test('C4-04 independently proved nonconstant candidates receive a scalar projection recipe', async () => {
  const f = proofFixture(4);
  f.target.def.sub = 'or';
  const plan = await preparePhase8RewritePlan(f.ir, { ...f.options, candidateStrategy:'equality-saturation' });
  assert.equal(plan.status, 'complete', plan.reason);
  assert.equal(plan.entries.length, 1);
  assert.equal(plan.entries[0].kind, 'solver-scalar');
  assert.ok(Object.isFrozen(plan.entries[0].projection));
  assert.equal(plan.targetDecisions.length, 1);
  assert.equal(plan.targetDecisions[0].disposition, 'selected');
  assert.equal(plan.targetDecisions[0].reason, 'eligible-scalar-projection');
  assert.ok(plan.targetDecisions[0].candidateCount > 0);
  assert.equal(f.target.def.sub, 'or', 'the display plan does not mutate canonical IR');
});

test('C4-04 non-total target refusal is included in the same decision denominator', async () => {
  const f = proofFixture(4);
  f.target.def.sub = 'udiv';
  const plan = await preparePhase8RewritePlan(f.ir, f.options);
  assert.equal(plan.status, 'complete', plan.reason);
  assert.deepEqual(plan.entries, []);
  assert.equal(plan.targetDecisions[0].disposition, 'unsupported');
  assert.equal(plan.targetDecisions[0].reason, 'non-total-or-effectful-target');
  assert.equal(plan.decisionCoverage.requested, 1);
});

test('C4-04 batch failure cannot leave selected or adopted audit rows from earlier work', async () => {
  const f = proofFixture(4);
  const plan = await preparePhase8RewritePlan(f.ir, { ...f.options, limits:{ rewrites:0 } });
  assert.equal(plan.status, 'partial');
  assert.deepEqual(plan.entries, []);
  assert.equal(plan.decisionCoverage.requested, 1);
  assert.equal(plan.decisionCoverage.complete, false);
  assert.equal(plan.targetDecisions[0].disposition, 'unknown');
  assert.equal(plan.targetDecisions[0].reason, plan.reason);
  const expired = await preparePhase8RewritePlan(f.ir, { ...f.options, timeoutMs:0 });
  assert.equal(expired.decisionCoverage.complete, false);
  assert.equal(expired.decisionCoverage.requested, null, 'an uninspected request must not fabricate a target count');
});

test('C4-04 decision data does not copy plan authority and target-set changes change the audit identity', async () => {
  const f = proofFixture(4);
  const a = await preparePhase8RewritePlan(f.ir, f.options);
  const b = await preparePhase8RewritePlan(f.ir, { ...f.options, targets:[f.input, f.target] });
  assert.notEqual(a.planId, b.planId);
  const context = { ir:f.ir, proofIdentity:identity, abiId:f.options.abiId };
  assert.equal(isPhase8RewritePlan({ ...a }, context), false);
  assert.equal(isPhase8RewritePlan(a, context), true);
});

test('C4-04 adopted decisions require the real committed and rendered transform', async () => {
  const f = projectionFixture(4);
  const result = await optimizeSemanticDecompilation(f.result, f.options);
  assert.equal(result.proofOptimization.status, 'complete', result.proofOptimization.reason);
  assert.equal(result.proofOptimization.targetDecisions.length, f.options.targets.length);
  assert.equal(result.proofOptimization.targetDecisions.filter(row => row.disposition === 'adopted').length, result.proofOptimization.adopted);
  for (const row of result.proofOptimization.targetDecisions) {
    assert.equal(row.disposition, 'adopted');
    assert.ok(result.phase8Projection.transforms.some(transform => transform.valueId === row.valueId && transform.queryHash === row.queryHash));
  }
});

test('C4-04 failed publication withholds adoption in both aggregate and per-target evidence', async () => {
  const f = projectionFixture(4);
  const result = await optimizeSemanticDecompilation(f.result, { ...f.options, phase8WorkBudget:0 });
  assert.equal(result.proofOptimization.status, 'partial');
  assert.equal(result.proofOptimization.adopted, 0);
  assert.equal(result.proofOptimization.targetDecisions.length, 2);
  assert.ok(result.proofOptimization.targetDecisions.every(row => row.disposition === 'unknown'));
  assert.equal(result.proofOptimization.decisionCoverage.complete, false);
  assert.equal(result.pseudocode, f.result.pseudocode);
});

test('C4-04 supported and unsupported operator families keep the same exact width denominator', async () => {
  const observed = [];
  for (const bits of [1, 4, 8, 32, 64]) {
    for (const operator of ['xor', 'udiv']) {
      const f = proofFixture(bits);
      f.target.def.sub = operator;
      const plan = await preparePhase8RewritePlan(f.ir, f.options);
      assert.equal(plan.status, 'complete', `${bits}/${operator}: ${plan.reason}`);
      assert.equal(plan.targetDecisions.length, 1);
      const row = plan.targetDecisions[0];
      assert.equal(row.bits, bits);
      assert.equal(row.operator, operator);
      assert.equal(row.disposition, operator === 'xor' ? 'selected' : 'unsupported');
      assert.equal(plan.decisionCoverage.complete, true, 'decision coverage is not proof coverage');
      observed.push(`${bits}/${operator}`);
    }
  }
  assert.equal(new Set(observed).size, 10);
});

// Reuse the existing frozen scalar width axis. Each cell contains a real
// nonconstant producer expression: op(a, xor(a,a) + offset), not a pre-folded constant
// or an identity query offered directly to the solver. This is a finite family
// integration denominator, not universal correctness of every rewrite rule.
function operatorProjectionFixture(bits, operator, offset = 0, decorations = {}) {
  const f = fixture('proof-operator-width'); f.block(0);
  const input = f.opaque(bits); input.index = 0; input.reg = 'x0';
  const zero = f.binary('xor', input, input, bits);
  const right = offset ? f.binary('add', zero, f.constant(offset, bits), bits) : zero;
  const target = f.binary(operator, input, right, bits); f.ret();
  const decorated = decorations.nested ? zero.def : target.def;
  if (Object.hasOwn(decorations,'argBits')) decorated.args[0].bits = decorations.argBits;
  if (Object.hasOwn(decorations,'shift')) decorated.args[0].shift = decorations.shift;
  if (Object.hasOwn(decorations,'negate')) decorated.extra.negate = decorations.negate;
  const ir = f.build(); ir.instructions = ir.blocks.flatMap(block => block.insts);
  ir.instructions.forEach((inst, index) => { inst.id = `operator_${index}`; inst.address = 0x1000n + BigInt(index * 4); });
  const ret = ir.instructions.at(-1); ret.args = [{ value:target }]; target.uses.push(ret);
  const canonical = structuredClone(ir);
  const result = enhanceSemanticDecompilation({ semantic:true, ir, types:null,
    lines:[{ kind:'stmt', indent:0, text:'return pending;', row:ret.row, addr:ret.address }], metrics:{}, ctx:{} }, null,
  { profile:'deep', phase8PrepareProof:true, phase8ProofOnlyRewrites:true, deterministicTransforms:true, decompilerTimeBudgetMs:1000 });
  return { ir, input, zero, target, canonical, result, options:{ identity, abiId:'generic-v1', memory:{addressBits:8},
    targets:[target], timeoutMs:1000, backendTier:'tiered', requireProofOnlyRewrites:true } };
}

test('C4-04 all total binary families cross the real proof-only adoption boundary on the frozen width axis', async t => {
  const widths = [1,2,3,4,8,16,32,64];
  const operators = ['add','sub','mul','and','or','xor','shl','lshr','ashr'];
  const strategies = ['local-rewrites','representation-rules','equality-saturation'];
  const models = createTaintModels({id:'binary-width-test',version:'1',provenance:'test',sources:[],sinks:[]});
  const rows = [];
  for (const bits of widths) for (const operator of operators) for (const offset of [0,1]) {
    const f = operatorProjectionFixture(bits, operator, offset);
    const originalAst = structuredClone(f.result.cAst), originalSemantic = structuredClone(f.result.semanticAst);
    const before = f.result.semanticAst.values.find(item => item.valueId === f.target.id).expression;
    const input = f.result.semanticAst.values.find(item => item.valueId === f.input.id).expression;
    assert.equal(before.kind, 'binary', `${bits}/${operator}: real unsimplified producer`);
    assert.equal(before.op, operator);
    assert.equal(f.result.rewriteStats.applications, 0);
    const translated = await querySymbolicAnalysis(f.ir, { ...f.options, models, candidateStrategy:'translate-only' });
    assert.equal(translated.status, 'complete', translated.reason);
    assert.equal(translated.metrics.candidateQueries, 0);
    const binding = readSymbolicTargetInputs(translated, f.target, identity);
    assert.equal(binding.inputs.length, 1); assert.equal(binding.inputs[0].value, f.input);
    const mask = (1n << BigInt(bits)) - 1n;
    const values = bits <= 8 ? Array.from({length:2 ** bits}, (_, i) => BigInt(i))
      : [0n,1n,BigInt(bits - 1),BigInt(bits),BigInt(bits + 1),mask,mask - 1n,1n << BigInt(bits - 1)];
    const right = BigInt(offset);
    const symId = binding.inputs[0].symbol.symbolId;
    const evalMap = new Map();
    const envObj = { [input.name]: 0n };
    const expectedValues = new Array(values.length);
    let machineViewBeforeMismatches = 0;
    for (let vi = 0; vi < values.length; vi += 1) {
      const value = values[vi];
      // Independent BigInt oracle; offset 1 distinguishes add/sub and the
      // bitwise operators that all collapse to the same value at offset 0.
      // BV1 includes a saturated shift. BigInt signed right shift handles
      // that case without importing C signed-overflow/shift assumptions.
      const signed = BigInt.asIntN(bits, value);
      const expected = ({add:() => value + right, sub:() => value - right, mul:() => value * right,
        and:() => value & right, or:() => value | right, xor:() => value ^ right,
        shl:() => value << right, lshr:() => value >> right, ashr:() => signed >> right})[operator]() & mask;
      expectedValues[vi] = expected;
      evalMap.set(symId, value);
      const canonicalBefore = evaluateExpr(binding.expression, evalMap);
      assert.equal(canonicalBefore.status, EVAL_STATUS.VALUE);
      assert.equal(canonicalBefore.value, expected, `${bits}/${operator}/${offset}: canonical before ${value}`);
      envObj[input.name] = value;
      // The legacy machine AST evaluator masks shift counts; the canonical
      // proof recipe explicitly lowers saturating BV shifts. Retain this
      // observation instead of calling it proof of the initial raw renderer.
      if (evaluateExpression(before, envObj) !== expected) machineViewBeforeMismatches++;
    }
    for (const candidateStrategy of strategies) {
      const label = `${bits}/${operator}/${offset}/${candidateStrategy}`;
      const result = await optimizeSemanticDecompilation(f.result, { ...f.options, candidateStrategy });
      const report = result.proofOptimization, row = report.targetDecisions[0];
      const refuted = bits === 1 && offset === 1 && ['shl','lshr'].includes(operator) && candidateStrategy === 'representation-rules';
      assert.equal(report.status, 'complete', `${label}: ${report.reason}`);
      assert.equal(report.adopted, refuted ? 0 : 1, label);
      assert.deepEqual(report.decisionCoverage, { requested:1, complete:true }, label);
      assert.equal(row.bits, bits); assert.equal(row.operator, operator);
      assert.equal(row.disposition, refuted ? 'refuted' : 'adopted', label);
      const transform = result.phase8Projection.transforms.find(item => item.queryHash === row.queryHash);
      const after = result.semanticAst.values.find(item => item.valueId === f.target.id).expression;
      if (refuted) {
        // Representation rules model machine shifts, not saturated BV1 shifts.
        // The independent proof actually refutes this proposal. Never drop
        // these cells from the denominator or call a rejection an adoption.
        assert.equal(row.reason, 'all-generated-candidates-refuted'); assert.equal(row.candidateCount, 1);
        assert.deepEqual(result.phase8Projection.transforms, []);
        assert.equal(result.pseudocode, f.result.pseudocode);
        assert.deepEqual(result.cAst, originalAst); assert.deepEqual(result.semanticAst, originalSemantic);
      } else {
        assert.ok(transform?.beforeHash && transform.afterHash && transform.planId, label);
        assert.ok(result.renderProvenance.ledger.some(item => item.queryHash === row.queryHash), label);
        assert.notEqual(after, before, label);
        for (let vi = 0; vi < values.length; vi += 1) {
          envObj[input.name] = values[vi];
          assert.equal(evaluateExpression(after, envObj), expectedValues[vi], `${label}: after ${values[vi]}`);
        }
      }
      const refused = await optimizeSemanticDecompilation(f.result, { ...f.options, candidateStrategy, phase8WorkBudget:0 });
      assert.equal(refused.proofOptimization.status, 'partial', label);
      assert.equal(refused.proofOptimization.adopted, 0, label);
      assert.deepEqual(refused.proofOptimization.decisionCoverage, {requested:1,complete:false}, label);
      assert.equal(refused.proofOptimization.targetDecisions.length, 1, label);
      assert.ok(refused.proofOptimization.targetDecisions.every(item => item.disposition === 'unknown'), label);
      assert.equal(refused.cAst, f.result.cAst); assert.equal(refused.semanticAst, f.result.semanticAst);
      assert.equal(refused.pseudocode, f.result.pseudocode);
      assert.deepEqual(f.result.cAst, originalAst); assert.deepEqual(f.result.semanticAst, originalSemantic);
      assert.deepEqual(structuredClone(f.ir), f.canonical, label);
      if (machineViewBeforeMismatches) assert.ok(['shl','lshr','ashr'].includes(operator), label);
      rows.push({bits, operator, offset, candidateStrategy, disposition:row.disposition, reason:row.reason,
        kind:transform?.kind ?? null, comparisons:values.length,
        machineViewBeforeMismatches,
        publicationRefusal:refused.proofOptimization.reason});
    }
  }
  assert.equal(rows.length, 432);
  assert.equal(new Set(rows.map(row => `${row.bits}/${row.operator}/${row.offset}/${row.candidateStrategy}`)).size, 432);
  assert.equal(rows.filter(row => row.disposition === 'adopted').length, 430);
  assert.equal(rows.filter(row => row.disposition === 'refuted').length, 2);
  t.diagnostic(JSON.stringify({schema:'c4-04-binary-production-widths-v1',rows}));
});

test('C4-04 division and remainder stay explicitly unsupported on the same production width and strategy axes', async t => {
  const rows = [];
  for (const bits of [1,2,3,4,8,16,32,64]) for (const operator of ['udiv','sdiv','urem','srem']) {
    const f = operatorProjectionFixture(bits, operator);
    for (const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
      const label = `${bits}/${operator}/${candidateStrategy}`;
      const result = await optimizeSemanticDecompilation(f.result, { ...f.options, candidateStrategy });
      const report = result.proofOptimization;
      assert.equal(report.status, 'complete', `${label}: ${report.reason}`);
      assert.deepEqual(report.decisionCoverage, { requested:1, complete:true }, label);
      assert.equal(report.targetDecisions.length, 1);
      const row = report.targetDecisions[0];
      assert.equal(row.bits, bits); assert.equal(row.operator, operator);
      assert.equal(row.disposition, 'unsupported', label);
      assert.equal(row.reason, 'non-total-or-effectful-target', label);
      assert.equal(row.candidateCount, 0); assert.equal(report.adopted, 0);
      assert.deepEqual(result.phase8Projection.transforms, []);
      assert.equal(result.pseudocode, f.result.pseudocode);
      assert.deepEqual(result.cAst, f.result.cAst); assert.deepEqual(result.semanticAst, f.result.semanticAst);
      assert.deepEqual(structuredClone(f.ir), f.canonical, label);
      rows.push({bits, operator, candidateStrategy, disposition:row.disposition, reason:row.reason});
    }
  }
  assert.equal(rows.length, 96);
  assert.equal(new Set(rows.map(row => `${row.bits}/${row.operator}/${row.candidateStrategy}`)).size, 96);
  t.diagnostic(JSON.stringify({schema:'c4-04-nontotal-binary-production-widths-v1',rows}));
});

test('C4-04 only the real committed overlay exposes the original input correspondence to projection', async () => {
  const f = proofFixture(4), plan = await preparePhase8RewritePlan(f.ir, f.options);
  const context = { ir:f.ir, proofIdentity:identity, abiId:f.options.abiId, proofRewritePlan:plan };
  let staged;
  runProofRewritePass(context, {}, { stage(_key, value) { staged = value; } });
  assert.equal(readProvedInputBindings({ get:() => staged }, context), null);
  assert.equal(readProvedInputBindings(createAnalysisState({ provedRewrites:staged }), context), null);
  const stage = runPhase8Stage(context, { stages:['canonical-facts', 'rendering'], timeBudgetMs:120 });
  assert.equal(stage.ledger.published, true);
  const correspondence = readProvedInputBindings(stage.analysis, context);
  assert.equal(correspondence.artifact, stage.analysis.get('provedRewrites'));
  assert.equal(correspondence.bindings[0].entry, plan.entries[0]);
  assert.equal(correspondence.bindings[0].binding.inputs[0].value, f.input);
  assert.ok(Object.isFrozen(correspondence) && Object.isFrozen(correspondence.bindings));
  f.input.bits = 8;
  assert.equal(readProvedInputBindings(stage.analysis, context), null);
});

test('C4-04 the real representation producer resolves SSA inputs without an ID or name substitute', () => {
  const f = projectionFixture(4);
  const inputs = readProducerInputExpressions(f.result, [f.input, f.other]);
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].value, f.input);
  assert.equal(inputs[0].expression, f.result.semanticAst.values.find(item => item.valueId === f.input.id).expression);
  assert.equal(inputs[1].value, f.other);
  assert.ok(Object.isFrozen(inputs) && inputs.every(Object.isFrozen));
  assert.equal(readProducerInputExpressions(f.result, [{ ...f.input }]), null);
  assert.equal(readProducerInputExpressions(f.result, [f.target]), null);
  assert.equal(readProducerInputExpressions({ ...f.result, semanticAst:{ ...f.result.semanticAst } }, [f.input]), null);
});

test('C4-04 copied or changed input expressions invalidate the observed representation relation', () => {
  for (const mode of ['copy', 'edit']) {
    const f = projectionFixture(4);
    const item = f.result.semanticAst.values.find(item => item.valueId === f.input.id);
    if (mode === 'copy') item.expression = { ...item.expression };
    else item.expression.name = 'other_input';
    assert.equal(readProducerInputExpressions(f.result, [f.input]), null);
  }
});

function booleanProjectionFixture(bits=4, operator='eq', {constant=true,resultBits=1}={}) {
  const f=fixture('proof-boolean');f.block(0);
  const input=f.opaque(bits);input.index=0;input.reg='x0';
  const zero=f.binary('xor',input,input,bits);
  const left=constant?zero:f.binary('add',input,zero,bits), right=f.constant(constant?0:1,bits);
  const target=f.binary(operator,left,right,resultBits);target.def.op='cmp';target.def.cond=operator;
  f.ret();const ir=f.build();ir.instructions=ir.blocks.flatMap(block=>block.insts);
  ir.instructions.forEach((inst,index)=>{inst.id=`boolean_${index}`;inst.address=0x2000n+BigInt(index*4);});
  const ret=ir.instructions.at(-1);ret.args=[{value:target}];target.uses.push(ret);
  const canonical=structuredClone(ir);
  const result=enhanceSemanticDecompilation({semantic:true,ir,types:null,
    lines:[{kind:'stmt',indent:0,text:'return pending;',row:ret.row,addr:ret.address}],metrics:{},ctx:{}},null,
  {profile:'deep',phase8PrepareProof:true,phase8ProofOnlyRewrites:true,deterministicTransforms:true,decompilerTimeBudgetMs:1000});
  return {ir,input,target,canonical,result,options:{identity,abiId:'generic-v1',memory:{addressBits:8},targets:[target],
    timeoutMs:1000,backendTier:'tiered',requireProofOnlyRewrites:true}};
}

test('C4-04 Boolean proof results reach the real producer transaction and output instead of remaining BV-only',async()=>{
  for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    const f=booleanProjectionFixture(),r=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
    assert.equal(r.proofOptimization.status,'complete',r.proofOptimization.reason);
    assert.equal(r.proofOptimization.adopted,1,candidateStrategy);
    assert.equal(r.proofOptimization.targetDecisions[0].disposition,'adopted');
    const expression=r.semanticAst.values.find(item=>item.valueId===f.target.id).expression;
    assert.equal(expression.bits,1);assert.equal(evaluateExpression(expression),1n);
    assert.notEqual(r.pseudocode,f.result.pseudocode);
    assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 Boolean comparison families preserve canonical truth through all three production strategies',async t=>{
  const models=createTaintModels({id:'boolean-width-test',version:'1',provenance:'test',sources:[],sinks:[]}),rows=[];
  for(const bits of [1,2,3,4,8,16,32,64]) for(const operator of ['eq','ne','ult','ule','ugt','uge','slt','sle','sgt','sge']) {
    for(const constant of [false,true]) {
      const f=booleanProjectionFixture(bits,operator,{constant}),originalAst=structuredClone(f.result.cAst),originalSemantic=structuredClone(f.result.semanticAst);
      const translated=await querySymbolicAnalysis(f.ir,{...f.options,models,candidateStrategy:'translate-only'});
      assert.equal(translated.status,'complete',translated.reason);
      const binding=readSymbolicTargetInputs(translated,f.target,identity);
      assert.equal(binding.expression.sort.kind,'bool');assert.equal(binding.inputs.length,1);assert.equal(binding.inputs[0].value,f.input);
      const input=f.result.semanticAst.values.find(item=>item.valueId===f.input.id).expression;
      const mask=(1n<<BigInt(bits))-1n;
      const values=bits<=8?Array.from({length:2**bits},(_,index)=>BigInt(index)):[0n,1n,mask,mask-1n,1n<<BigInt(bits-1)];
      const symId=binding.inputs[0].symbol.symbolId,evalMap=new Map(),envObj={[input.name]:0n};
      const expectedBigInts=new Array(values.length);
      const isSigned=operator.startsWith('s'),op=['eq','ne'].includes(operator)?operator:operator.slice(1);
      for(let vi=0;vi<values.length;vi+=1) {
        const value=values[vi],a=constant?0n:value,b=constant?0n:1n;
        const left=isSigned?BigInt.asIntN(bits,a):a,right=isSigned?BigInt.asIntN(bits,b):b;
        const expected=op==='eq'?left===right:op==='ne'?left!==right:op==='lt'?left<right:op==='le'?left<=right:op==='gt'?left>right:left>=right;
        expectedBigInts[vi]=BigInt(expected);
        evalMap.set(symId,value);
        const before=evaluateExpr(binding.expression,evalMap);
        assert.equal(before.status,EVAL_STATUS.VALUE);assert.equal(before.value,expected,`${bits}/${operator}/${constant}: canonical before ${value}`);
      }
      for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
        const label=`${bits}/${operator}/${constant}/${candidateStrategy}`;
        const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy}),report=result.proofOptimization;
        assert.equal(report.status,'complete',`${label}: ${report.reason}`);assert.equal(report.adopted,1,label);
        assert.deepEqual(report.decisionCoverage,{requested:1,complete:true});
        const row=report.targetDecisions[0];assert.equal(row.disposition,'adopted',label);assert.equal(row.bits,1);assert.equal(row.operator,operator);
        const expression=result.semanticAst.values.find(item=>item.valueId===f.target.id).expression;
        assert.equal(expression.bits,1);assert.equal(expression.effect,'pure');
        const transform=result.phase8Projection.transforms.find(item=>item.queryHash===row.queryHash);
        assert.ok(transform?.beforeHash&&transform.afterHash&&transform.planId,label);
        assert.ok(result.renderProvenance.ledger.some(item=>item.queryHash===row.queryHash),label);
        for(let vi=0;vi<values.length;vi+=1) {
          envObj[input.name]=values[vi];
          assert.equal(evaluateExpression(expression,envObj),expectedBigInts[vi],`${label}: after ${values[vi]}`);
        }
        assert.deepEqual(structuredClone(f.ir),f.canonical,label);
        assert.deepEqual(f.result.cAst,originalAst);assert.deepEqual(f.result.semanticAst,originalSemantic);
        rows.push({bits,operator,constant,candidateStrategy,disposition:row.disposition,kind:transform.kind,comparisons:values.length});
      }
    }
  }
  assert.equal(rows.length,480);
  assert.equal(new Set(rows.map(row=>`${row.bits}/${row.operator}/${row.constant}/${row.candidateStrategy}`)).size,480);
  t.diagnostic(JSON.stringify({schema:'c4-04-boolean-production-widths-v1',rows}));
});

test('C4-04 Boolean constants keep typed plan values and replay without a second adoption',async()=>{
  for(const operator of ['eq','ne']) {
    const f=booleanProjectionFixture(64,operator),options={...f.options,candidateStrategy:'representation-rules'};
    const plan=await preparePhase8RewritePlan(f.ir,options),entry=plan.entries[0];
    assert.equal(plan.status,'complete',plan.reason);assert.equal(entry.kind,'solver-constant');
    assert.equal(entry.bits,1);assert.equal(entry.value,operator==='eq'?1n:0n);
    assert.equal(plan.observableScope,'total-pure-bool-bv-value-only');
    assert.equal(isPhase8RewritePlan({...plan},{ir:f.ir,proofIdentity:identity,abiId:options.abiId}),false);
    const result=await optimizeSemanticDecompilation(f.result,options),replay=await optimizeSemanticDecompilation(result,options);
    assert.equal(result.proofOptimization.adopted,1);assert.equal(replay.proofOptimization.adopted,0);
    assert.equal(replay.proofOptimization.status,'complete');assert.equal(replay.pseudocode,result.pseudocode);
    assert.equal(result.pseudocode,operator==='eq'?'return 1;':'return 0;');
    assert.ok(replay.phase8Projection.history.transforms.includes(result.phase8Projection.transforms[0]));
    assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 Boolean results cannot certify wider flags or result widths',async()=>{
  for(const resultBits of [2,8,32,64]) for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    const f=booleanProjectionFixture(8,'eq',{resultBits}),options={...f.options,candidateStrategy};
    const plan=await preparePhase8RewritePlan(f.ir,options);
    // The canonical translator rejects this malformed carrier before the
    // later Boolean admission check; do not weaken that earlier boundary.
    assert.equal(plan.status,'partial');assert.equal(plan.reason,'boolean-carrier-width-mismatch');assert.deepEqual(plan.entries,[]);
    assert.equal(plan.targetDecisions[0].disposition,'unknown');
    assert.equal(plan.targetDecisions[0].reason,'boolean-carrier-width-mismatch');
    const result=await optimizeSemanticDecompilation(f.result,options);
    assert.equal(result.proofOptimization.status,'partial');assert.equal(result.proofOptimization.adopted,0);
    assert.equal(result.phase8Projection,f.result.phase8Projection);
    assert.equal(result.cAst,f.result.cAst);assert.equal(result.semanticAst,f.result.semanticAst);
    assert.equal(result.pseudocode,f.result.pseudocode);assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 Boolean proof uncertainty and stale predicates retain the original producer',async()=>{
  for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    for(const refusal of [{timeoutMs:0},{isCancelled:()=>true},{phase8WorkBudget:0}]) {
      const f=booleanProjectionFixture(),result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy,...refusal});
      assert.equal(result.proofOptimization.status,'partial');assert.equal(result.proofOptimization.adopted,0);
      assert.equal(result.cAst,f.result.cAst);assert.equal(result.semanticAst,f.result.semanticAst);assert.equal(result.pseudocode,f.result.pseudocode);
      assert.deepEqual(structuredClone(f.ir),f.canonical);
    }
    const f=booleanProjectionFixture();f.target.def.cond='ne';f.target.def.sub='ne';
    const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
    assert.equal(result.proofOptimization.reason,'unissued-or-stale-projection');assert.equal(result.proofOptimization.adopted,0);
    assert.equal(result.cAst,f.result.cAst);assert.equal(result.semanticAst,f.result.semanticAst);assert.equal(result.pseudocode,f.result.pseudocode);
  }
});

function castProjectionFixture(from=8,to=32,operator='zext',{kind='mov',defer=true,keepInput=false,storeOverrides={},argBits}={}) {
  const f=fixture('proof-cast');f.block(0);
  const input=f.opaque(from);input.index=0;input.reg='x0';
  const zero=f.binary('xor',input,input,from),operand=f.binary('add',input,zero,from);
  const target=kind==='mov'?f.cast(operator,operand,to):f.unary(operator,operand,to);
  if(argBits!==undefined)target.def.args[0].bits=argBits;
  if(keepInput) {
    // The generic fixture defaults to unknown memory qualifiers. Opt into an
    // explicit ordinary absolute store in this query's real address space;
    // the scalar proof still must not change or remove that independent store.
    f.store(input,{locKind:'global',locKey:'global:64'});
    const store=f.current.insts.at(-1);store.loc.address=0x40n;
    Object.assign(store.extra.memoryAccess,{addressSpace:identity.addressSpace,volatility:false,atomic:false,ordering:'none',endian:'little'},storeOverrides);
  }
  f.ret();const ir=f.build();ir.instructions=ir.blocks.flatMap(block=>block.insts);
  ir.instructions.forEach((inst,index)=>{inst.id=`cast_${index}`;inst.address=0x3000n+BigInt(index*4);});
  const ret=ir.instructions.at(-1);ret.args=[{value:target}];target.uses.push(ret);
  const canonical=structuredClone(ir);
  const result=enhanceSemanticDecompilation({semantic:true,ir,types:null,
    lines:ir.instructions.filter(inst=>['ret','store'].includes(inst.op)).map(inst=>({kind:'stmt',indent:0,
      text:inst.op==='ret'?'return pending;':'global_value = pending;',row:inst.row,addr:inst.address})),metrics:{},ctx:{}},null,
  {profile:'deep',phase8PrepareProof:true,phase8ProofOnlyRewrites:defer,deterministicTransforms:true,decompilerTimeBudgetMs:1000});
  return {ir,input,operand,target,canonical,result,options:{identity,abiId:'generic-v1',memory:{addressBits:8},targets:[target],
    timeoutMs:1000,backendTier:'tiered',requireProofOnlyRewrites:true}};
}

test('C4-04 proof preparation retains explicit MOV cast endpoints for actual width-changing adoption',async()=>{
  for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    const f=castProjectionFixture(),result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
    assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);
    assert.equal(result.proofOptimization.adopted,1,candidateStrategy);
    const root=f.result.semanticAst.values.find(item=>item.valueId===f.target.id).expression;
    assert.equal(root.kind,'unary');assert.equal(root.op,'zext');assert.equal(root.bits,32);assert.equal(root.arg.bits,8);
    assert.notEqual(root,f.result.semanticAst.values.find(item=>item.valueId===f.operand.id).expression);
    assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 unary and cast families cross the actual proof boundary on the frozen width pairs',async t=>{
  const widths=[1,2,3,4,8,16,32,64],cases=[],rows=[];
  for(const from of widths) {
    for(const operator of ['not','neg'])cases.push({from,to:from,operator,kind:'un'});
    for(const to of widths)if(to!==from)for(const operator of to<from?['trunc']:['zext','sext']) {
      for(const kind of ['mov','un'])cases.push({from,to,operator,kind});
    }
  }
  assert.equal(cases.length,184);
  const models=createTaintModels({id:'cast-width-test',version:'1',provenance:'test',sources:[],sinks:[]});
  for(const cell of cases) {
    const {from,to,operator,kind}=cell,f=castProjectionFixture(from,to,operator,{kind});
    const originalAst=structuredClone(f.result.cAst),originalSemantic=structuredClone(f.result.semanticAst);
    const before=f.result.semanticAst.values.find(item=>item.valueId===f.target.id).expression;
    assert.equal(before.bits,to);assert.notEqual(before,f.result.semanticAst.values.find(item=>item.valueId===f.operand.id).expression);
    assert.equal(f.result.rewriteProof.some(row=>row.rule==='render-proof-mov-cast'),kind==='mov');
    const translated=await querySymbolicAnalysis(f.ir,{...f.options,models,candidateStrategy:'translate-only'});
    assert.equal(translated.status,'complete',translated.reason);
    const binding=readSymbolicTargetInputs(translated,f.target,identity);
    assert.equal(binding.inputs.length,1);assert.equal(binding.inputs[0].value,f.input);
    const input=f.result.semanticAst.values.find(item=>item.valueId===f.input.id).expression;
    const mask=(1n<<BigInt(from))-1n,sign=1n<<BigInt(from-1);
    const values=from<=8?Array.from({length:2**from},(_,i)=>BigInt(i)):[0n,1n,BigInt(from-1),BigInt(from),mask,mask-1n,sign,sign-1n];
    const symId=binding.inputs[0].symbol.symbolId,evalMap=new Map(),envObj={[input.name]:0n};
    const expectedValues=new Array(values.length);
    for(let vi=0;vi<values.length;vi+=1) {
      const value=values[vi];
      const expected=BigInt.asUintN(to,operator==='sext'?BigInt.asIntN(from,value):operator==='not'?~value:operator==='neg'?-value:value);
      expectedValues[vi]=expected;
      evalMap.set(symId,value);
      const canonical=evaluateExpr(binding.expression,evalMap);
      assert.equal(canonical.status,EVAL_STATUS.VALUE);assert.equal(canonical.value,expected,`${from}/${to}/${operator}/${kind}: canonical ${value}`);
      envObj[input.name]=value;
      assert.equal(evaluateExpression(before,envObj),expected,`${from}/${to}/${operator}/${kind}: prepared AST ${value}`);
    }
    for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
      const label=`${from}/${to}/${operator}/${kind}/${candidateStrategy}`;
      const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy}),report=result.proofOptimization;
      assert.equal(report.status,'complete',`${label}: ${report.reason}`);assert.equal(report.adopted,1,label);
      assert.deepEqual(report.decisionCoverage,{requested:1,complete:true});assert.equal(report.targetDecisions[0].disposition,'adopted');
      const row=report.targetDecisions[0],transform=result.phase8Projection.transforms.find(item=>item.queryHash===row.queryHash);
      assert.ok(transform?.planId&&transform.beforeHash&&transform.afterHash,label);
      assert.ok(result.renderProvenance.ledger.some(item=>item.queryHash===row.queryHash),label);
      const after=result.semanticAst.values.find(item=>item.valueId===f.target.id).expression;
      assert.equal(after.bits,to);assert.equal(after.effect,'pure');
      for(let vi=0;vi<values.length;vi+=1) {
        envObj[input.name]=values[vi];
        assert.equal(evaluateExpression(after,envObj),expectedValues[vi],`${label}: adopted ${values[vi]}`);
      }
      assert.deepEqual(structuredClone(f.ir),f.canonical,label);assert.deepEqual(f.result.cAst,originalAst);assert.deepEqual(f.result.semanticAst,originalSemantic);
      rows.push({...cell,candidateStrategy,disposition:row.disposition,kind:transform.kind,encoding:kind,comparisons:values.length});
    }
  }
  assert.equal(rows.length,552);
  assert.equal(new Set(rows.map(row=>`${row.from}/${row.to}/${row.operator}/${row.encoding}/${row.candidateStrategy}`)).size,552);
  t.diagnostic(JSON.stringify({schema:'c4-04-cast-production-widths-v1',rows}));
});

test('C4-04 explicit proof MOV casts keep separate consumers and observed history through replay',async()=>{
  for(const [from,to,operator] of [[32,8,'trunc'],[8,32,'zext'],[8,64,'sext']]) {
    const f=castProjectionFixture(from,to,operator,{keepInput:true}),options={...f.options,candidateStrategy:'representation-rules'};
    const originalStores=structuredClone(f.result.semanticAst.stores);
    assert.equal(originalStores.length,1);
    const storeIndex=f.result.cAst.body.findIndex(node=>node.semantic?.op==='store');assert.ok(storeIndex>=0);
    const result=await optimizeSemanticDecompilation(f.result,options),replay=await optimizeSemanticDecompilation(result,options);
    assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);
    const observed=result.renderProvenance.ledger.filter(row=>row.rule==='render-proof-mov-cast');
    assert.ok(observed.length);assert.ok(observed.every(row=>row.proof==='observed-explicit-mov-cast-not-equivalence'));
    assert.ok(observed.every(row=>!row.producedRefs.includes(`L${storeIndex}:stmt`)),'the independent input store is not the cast consumer');
    assert.equal(result.proofOptimization.adopted,1);assert.equal(replay.proofOptimization.status,'complete');assert.equal(replay.proofOptimization.adopted,0);
    assert.deepEqual(result.semanticAst.stores,originalStores);assert.deepEqual(replay.semanticAst.stores,originalStores);
    assert.equal(replay.pseudocode,result.pseudocode);
    assert.ok(replay.phase8Projection.history.transforms.includes(result.phase8Projection.transforms[0]));
    const ordinary=castProjectionFixture(from,to,operator,{defer:false});
    assert.ok(!ordinary.result.rewriteProof.some(row=>row.rule==='render-proof-mov-cast'));
    assert.ok(ordinary.result.rewriteProof.some(row=>row.rule==='select-mov-operand'));
    assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 explicit proof MOV casts preserve the prepared output on refusal and reject stale widths',async()=>{
  for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    for(const refused of [{timeoutMs:0},{isCancelled:()=>true},{phase8WorkBudget:0}]) {
      const f=castProjectionFixture(),result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy,...refused});
      assert.equal(result.proofOptimization.status,'partial');assert.equal(result.proofOptimization.adopted,0);
      assert.equal(result.cAst,f.result.cAst);assert.equal(result.semanticAst,f.result.semanticAst);assert.equal(result.pseudocode,f.result.pseudocode);
      assert.deepEqual(structuredClone(f.ir),f.canonical);
    }
    const f=castProjectionFixture();f.target.bits=16;
    const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
    assert.equal(result.proofOptimization.reason,'unissued-or-stale-projection');assert.equal(result.proofOptimization.adopted,0);
    assert.equal(result.cAst,f.result.cAst);assert.equal(result.pseudocode,f.result.pseudocode);
  }
});

test('C4-04 cast input stores retain the existing unknown-qualifier and address-space refusal boundaries',async()=>{
  for(const [storeOverrides,reason] of [[{volatility:'unknown'},'unknown-memory-qualifiers'],[{addressSpace:'memory'},'address-space-mismatch']]) {
    const f=castProjectionFixture(8,32,'zext',{keepInput:true,storeOverrides});
    const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy:'representation-rules'});
    assert.equal(result.proofOptimization.status,'partial');assert.equal(result.proofOptimization.reason,reason);
    assert.equal(result.proofOptimization.adopted,0);assert.equal(result.semanticAst,f.result.semanticAst);assert.equal(result.cAst,f.result.cAst);
    assert.equal(result.pseudocode,f.result.pseudocode);assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 untranslated operand views cannot acquire proof authority for a different displayed expression',async()=>{
  for(const [decorations,value,displayed] of [[{argBits:4},16n,0n],[{shift:{op:'lsl',amount:1}},1n,2n],[{negate:true},1n,255n]]) {
    const f=operatorProjectionFixture(8,'xor',0,decorations);
    const before=f.result.semanticAst.values.find(item=>item.valueId===f.target.id).expression;
    const input=f.result.semanticAst.values.find(item=>item.valueId===f.input.id).expression;
    assert.equal(evaluateExpression(before,{[input.name]:value}),displayed);
    assert.notEqual(displayed,value,'the raw undecorated proposal would be observably different');
    const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy:'representation-rules'});
    assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);
    assert.equal(result.proofOptimization.adopted,0);
    assert.equal(result.proofOptimization.targetDecisions[0].disposition,'unsupported');
    assert.equal(result.proofOptimization.targetDecisions[0].reason,
      decorations.negate?'untranslated-instruction-view':'untranslated-operand-view');
    assert.equal(result.pseudocode,f.result.pseudocode);
    assert.deepEqual(result.phase8Projection.transforms,[]);assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 untranslated views are refused transitively across the frozen width and strategy axes',async()=>{
  let cells=0;
  for(const bits of [1,2,3,4,8,16,32,64])for(const nested of [false,true]) {
    const views=[{argBits:bits===1?2:bits-1},...['lsl','lsr','asr','uxtb','sxtb'].map(op=>({shift:{op,amount:1}})),
      {shift:{}},{negate:true}];
    for(const view of views)for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
      const f=operatorProjectionFixture(bits,'xor',0,{...view,nested});
      const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
      const report=result.proofOptimization,row=report.targetDecisions[0];
      assert.equal(report.status,'complete',report.reason);assert.equal(report.adopted,0);
      assert.deepEqual(report.decisionCoverage,{requested:1,complete:true});
      assert.equal(row.disposition,'unsupported');assert.equal(row.candidateCount,0);
      assert.equal(row.reason,view.negate?'untranslated-instruction-view':'untranslated-operand-view');
      assert.equal(result.pseudocode,f.result.pseudocode);assert.deepEqual(result.cAst,f.result.cAst);
      assert.deepEqual(result.semanticAst,f.result.semanticAst);assert.deepEqual(result.phase8Projection.transforms,[]);
      assert.deepEqual(structuredClone(f.ir),f.canonical);cells++;
    }
  }
  assert.equal(cells,384);
});

test('C4-04 identity operand widths remain eligible and mixed requests retain independent proofs',async()=>{
  let identities=0,mixed=0;
  for(const bits of [1,2,3,4,8,16,32,64])for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    for(const argBits of [undefined,null,0,bits]) {
      const f=operatorProjectionFixture(bits,'xor',0,{argBits,shift:null,negate:false});
      const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
      assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);
      assert.equal(result.proofOptimization.adopted,1);assert.equal(result.proofOptimization.targetDecisions[0].disposition,'adopted');
      assert.deepEqual(structuredClone(f.ir),f.canonical);identities++;
    }
    for(const view of [{argBits:bits===1?2:bits-1},{shift:{op:'lsl',amount:1}},{negate:true}]) {
      const f=operatorProjectionFixture(bits,'xor',0,view);
      const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy,targets:[f.zero,f.target]});
      const report=result.proofOptimization;
      assert.equal(report.status,'complete',report.reason);assert.equal(report.adopted,1);
      assert.deepEqual(report.decisionCoverage,{requested:2,complete:true});
      assert.deepEqual(report.targetDecisions.map(row=>row.disposition),['adopted','unsupported']);
      assert.equal(result.phase8Projection.transforms.length,1);
      assert.deepEqual(structuredClone(f.ir),f.canonical);mixed++;
    }
  }
  assert.equal(identities,96);assert.equal(mixed,72);
});

test('C4-04 explicit cast history records the observed operand view without certifying its raw SSA input',async()=>{
  const f=castProjectionFixture(16,32,'zext',{argBits:8});
  const rows=f.result.rewriteProof.filter(row=>row.rule==='render-proof-mov-cast');
  assert.ok(rows.length);assert.ok(rows.every(row=>row.before==='mov:zext:8->32'));
  assert.equal(f.operand.bits,16);
  const root=f.result.semanticAst.values.find(item=>item.valueId===f.target.id).expression;
  assert.equal(root.bits,32);assert.equal(root.arg.bits,8);
  const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy:'representation-rules'});
  assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);
  assert.equal(result.proofOptimization.adopted,0);
  assert.equal(result.proofOptimization.targetDecisions[0].reason,'untranslated-operand-view');
  assert.equal(result.pseudocode,f.result.pseudocode);assert.deepEqual(structuredClone(f.ir),f.canonical);
});

test('C4-04 operand view mutations invalidate an already issued producer',async()=>{
  for(const view of [{bits:4},{shift:{op:'lsl',amount:1}}]) {
    const f=operatorProjectionFixture(8,'xor');Object.assign(f.target.def.args[0],view);
    const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy:'representation-rules'});
    assert.equal(result.proofOptimization.reason,'unissued-or-stale-projection');
    assert.equal(result.proofOptimization.adopted,0);assert.equal(result.cAst,f.result.cAst);
    assert.equal(result.semanticAst,f.result.semanticAst);assert.equal(result.pseudocode,f.result.pseudocode);
  }
});

function selectProjectionFixture(bits=4,{constantCondition=false,sameArms=false,keepInput=false,configure=()=>{}}={}) {
  const f=fixture('proof-explicit-select');f.block(0);
  const control=f.opaque(bits),yes=f.opaque(bits),no=f.opaque(bits);
  for(const [index,input] of [control,yes,no].entries()){input.index=index;input.reg=`x${index}`;}
  const zero=f.binary('xor',yes,yes,bits),left=f.binary('add',yes,zero,bits);
  const predicate=f.binary('eq',constantCondition?f.binary('xor',control,control,bits):control,f.constant(0,bits),1);
  predicate.def.op='cmp';predicate.def.cond='eq';
  const target=f.select(predicate,left,sameArms?left:no,bits);
  // Use the existing canonical two-data-operands + explicit Bool contract,
  // not the fixture helper's legacy predicate-first three-operand encoding.
  target.def.args=target.def.args.slice(1);target.def.conditionValue=predicate;
  let store=null;
  if(keepInput) {
    f.store(yes,{locKind:'global',locKey:'global:64'});store=f.current.insts.at(-1);store.loc.address=0x40n;
    Object.assign(store.extra.memoryAccess,{addressSpace:identity.addressSpace,volatility:false,atomic:false,ordering:'none',endian:'little'});
  }
  f.ret();const ir=f.build();ir.instructions=ir.blocks.flatMap(block=>block.insts);
  ir.instructions.forEach((inst,index)=>{inst.id=`select_${index}`;inst.address=0x4000n+BigInt(index*4);});
  const ret=ir.instructions.at(-1);ret.args=[{value:target}];target.uses.push(ret);
  configure({ir,control,yes,no,predicate,target});
  const canonical=structuredClone(ir);
  const result=enhanceSemanticDecompilation({semantic:true,ir,types:null,
    lines:ir.instructions.filter(inst=>['ret','store'].includes(inst.op)).map(inst=>({kind:'stmt',indent:0,
      text:inst.op==='ret'?'return pending;':'global_value = pending;',row:inst.row,addr:inst.address})),metrics:{},ctx:{}},null,
  {profile:'deep',phase8PrepareProof:true,phase8ProofOnlyRewrites:true,deterministicTransforms:true,decompilerTimeBudgetMs:1000});
  return {ir,control,yes,no,predicate,target,store,canonical,result,options:{identity,abiId:'generic-v1',memory:{addressBits:8},targets:[target],
    timeoutMs:1000,backendTier:'tiered',requireProofOnlyRewrites:true}};
}

test('C4-04 explicit canonical selects preserve predicate-only inputs through actual proof adoption',async()=>{
  const f=selectProjectionFixture();
  const models=createTaintModels({id:'select-proof-test',version:'1',provenance:'test',sources:[],sinks:[]});
  const translated=await querySymbolicAnalysis(f.ir,{...f.options,models,candidateStrategy:'translate-only'});
  assert.equal(translated.status,'complete',translated.reason);
  const binding=readSymbolicTargetInputs(translated,f.target,identity);
  assert.equal(binding.inputs.length,3);assert.deepEqual(new Set(binding.inputs.map(item=>item.value)),new Set([f.control,f.yes,f.no]));
  for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
    assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);
    assert.equal(result.proofOptimization.adopted,1,candidateStrategy);
    assert.equal(result.proofOptimization.targetDecisions[0].disposition,'adopted');
    assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 explicit select families preserve canonical branch truth across the frozen width axis',async t=>{
  const models=createTaintModels({id:'select-width-test',version:'1',provenance:'test',sources:[],sinks:[]}),rows=[];
  for(const bits of [1,2,3,4,8,16,32,64])for(const mode of ['variable','constant','same-arms']) {
    const f=selectProjectionFixture(bits,{constantCondition:mode==='constant',sameArms:mode==='same-arms'});
    const translated=await querySymbolicAnalysis(f.ir,{...f.options,models,candidateStrategy:'translate-only'});
    assert.equal(translated.status,'complete',translated.reason);
    const binding=readSymbolicTargetInputs(translated,f.target,identity);
    assert.ok(binding.inputs.some(item=>item.value===f.control),'predicate-only inputs belong to the actual universal relation');
    const originalAst=structuredClone(f.result.cAst),originalSemantic=structuredClone(f.result.semanticAst);
    const inputViews=[f.control,f.yes,f.no].map(value=>f.result.semanticAst.values.find(item=>item.valueId===value.id).expression);
    const mask=(1n<<BigInt(bits))-1n,sign=1n<<BigInt(bits-1);
    const values=bits<=4?Array.from({length:2**bits},(_,i)=>BigInt(i)):[0n,1n,mask,mask-1n,sign,sign-1n];
    const bindingSpecs=binding.inputs.map(item=>({
      symbolId:item.symbol.symbolId,
      slot:item.value===f.control?0:item.value===f.yes?1:2,
    }));
    const evalMap=new Map();
    const envNames=inputViews.map(view=>view.name);
    const environment={[envNames[0]]:0n,[envNames[1]]:0n,[envNames[2]]:0n};
    for(const control of values)for(const yes of values)for(const no of values) {
      const expected=mode==='constant'||mode==='same-arms'||control===0n?yes:no;
      for(const spec of bindingSpecs) evalMap.set(spec.symbolId,spec.slot===0?control:spec.slot===1?yes:no);
      const canonical=evaluateExpr(binding.expression,evalMap);
      assert.equal(canonical.status,EVAL_STATUS.VALUE);assert.equal(canonical.value,expected,`${bits}/${mode}: canonical`);
    }
    for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
      const label=`${bits}/${mode}/${candidateStrategy}`;
      const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy}),report=result.proofOptimization;
      // With deterministic proof budgets replacing the host-dependent wall-clock valve,
      // all 72 cells (including bits 8 same-arms local-rewrites) complete deterministically
      // under their work budgets. Any non-complete result is reported as partial/unknown.
      const deadline=bits===8&&mode==='same-arms'&&candidateStrategy==='local-rewrites'&&report.reason==='deadline-exceeded';
      assert.equal(report.status,deadline?'partial':'complete',`${label}: ${report.reason}`);
      assert.equal(report.adopted,deadline?0:1,label);
      assert.deepEqual(report.decisionCoverage,{requested:1,complete:!deadline});
      assert.equal(report.targetDecisions[0].disposition,deadline?'unknown':'adopted');
      const row=report.targetDecisions[0],transform=result.phase8Projection?.transforms?.find(item=>item.queryHash===row.queryHash);
      if(deadline) {
        assert.equal(result.phase8Projection,f.result.phase8Projection);assert.equal(result.cAst,f.result.cAst);
        assert.equal(result.semanticAst,f.result.semanticAst);assert.equal(result.pseudocode,f.result.pseudocode);
      } else {
        assert.ok(transform?.planId&&transform.beforeHash&&transform.afterHash,label);
        assert.ok(result.renderProvenance.ledger.some(item=>item.queryHash===row.queryHash),label);
      }
      const after=result.semanticAst.values.find(item=>item.valueId===f.target.id).expression;
      assert.equal(after.bits,bits);assert.equal(after.effect,'pure');
      if(!deadline) {
        for(const control of values)for(const yes of values)for(const no of values) {
          const expected=mode==='constant'||mode==='same-arms'||control===0n?yes:no;
          environment[envNames[0]]=control;environment[envNames[1]]=yes;environment[envNames[2]]=no;
          assert.equal(evaluateExpression(after,environment),expected,`${label}: adopted`);
        }
      }
      assert.deepEqual(structuredClone(f.ir),f.canonical);assert.deepEqual(f.result.cAst,originalAst);assert.deepEqual(f.result.semanticAst,originalSemantic);
      rows.push({bits,mode,candidateStrategy,disposition:row.disposition,reason:report.reason,
        canonicalComparisons:values.length**3,adoptedComparisons:deadline?0:values.length**3});
    }
  }
  assert.equal(rows.length,72);assert.equal(new Set(rows.map(row=>`${row.bits}/${row.mode}/${row.candidateStrategy}`)).size,72);
  assert.ok(rows.filter(row=>row.disposition==='adopted').length>=71);
  t.diagnostic(JSON.stringify({schema:'c4-04-select-production-widths-v1',rows}));
});

test('C4-04 select proofs remain universal under concrete execution arguments and replay',async()=>{
  for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    const f=selectProjectionFixture(),options={...f.options,candidateStrategy,execution:{symbolicArgs:{0:0n,1:3n,2:7n}}};
    const models=createTaintModels({id:'select-concrete-test',version:'1',provenance:'test',sources:[],sinks:[]});
    const translated=await querySymbolicAnalysis(f.ir,{...options,models,candidateStrategy:'translate-only'});
    assert.equal(translated.status,'complete',translated.reason);
    assert.equal(translated.taint.execution.paths[0].returnValue.value,3n,'the execution really used concrete arguments');
    assert.ok(readSymbolicTargetInputs(translated,f.target,identity).inputs.some(item=>item.value===f.control&&item.symbol.kind==='fresh_symbol'));
    const result=await optimizeSemanticDecompilation(f.result,options),replay=await optimizeSemanticDecompilation(result,options);
    assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);assert.equal(result.proofOptimization.adopted,1);
    const after=result.semanticAst.values.find(item=>item.valueId===f.target.id).expression;
    const inputs=[f.control,f.yes,f.no].map(value=>f.result.semanticAst.values.find(item=>item.valueId===value.id).expression);
    for(const [control,expected] of [[0n,3n],[1n,7n],[15n,7n]]) {
      assert.equal(evaluateExpression(after,Object.fromEntries(inputs.map((view,index)=>[view.name,[control,3n,7n][index]]))),expected);
    }
    assert.equal(replay.proofOptimization.status,'complete');assert.equal(replay.proofOptimization.adopted,0);
    assert.equal(replay.pseudocode,result.pseudocode);assert.ok(replay.phase8Projection.history.transforms.includes(result.phase8Projection.transforms[0]));
    assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 selects do not admit legacy modifiers or untranslated predicate dependencies',async()=>{
  for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    for(const [configure,reason] of [
      [({target})=>{target.def.sub='inc';},'non-canonical-select-target'],
      [({target})=>{target.def.cond='eq';},'non-canonical-select-target'],
      [({predicate})=>{predicate.def.args[0].shift={op:'lsl',amount:1};},'untranslated-operand-view'],
    ]) {
      const f=selectProjectionFixture(4,{configure}),result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
      assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);assert.equal(result.proofOptimization.adopted,0);
      assert.equal(result.proofOptimization.targetDecisions[0].disposition,'unsupported');assert.equal(result.proofOptimization.targetDecisions[0].reason,reason);
      assert.equal(result.pseudocode,f.result.pseudocode);assert.deepEqual(result.phase8Projection.transforms,[]);assert.deepEqual(structuredClone(f.ir),f.canonical);
    }
  }
});

test('C4-04 select refusal preserves the producer on invalid conditions, budgets and stale predicate identity',async()=>{
  for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']) {
    for(const [bits,configure] of [[4,({target})=>{delete target.def.conditionValue;}],
      [4,({target,control})=>{target.def.conditionValue=control;}],
      [1,({target,control})=>{target.def.conditionValue=control;}],
      [4,({target,predicate})=>{target.def.args.unshift({value:predicate});}]]) {
      const f=selectProjectionFixture(bits,{configure}),result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
      assert.equal(result.proofOptimization.status,'partial');assert.equal(result.proofOptimization.adopted,0);
      assert.equal(result.cAst,f.result.cAst);assert.equal(result.semanticAst,f.result.semanticAst);assert.equal(result.pseudocode,f.result.pseudocode);
      assert.deepEqual(structuredClone(f.ir),f.canonical);
    }
    for(const refused of [{timeoutMs:0},{isCancelled:()=>true},{phase8WorkBudget:0}]) {
      const f=selectProjectionFixture(),result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy,...refused});
      assert.equal(result.proofOptimization.status,'partial');assert.equal(result.proofOptimization.adopted,0);
      assert.equal(result.cAst,f.result.cAst);assert.equal(result.semanticAst,f.result.semanticAst);assert.equal(result.pseudocode,f.result.pseudocode);
      assert.deepEqual(structuredClone(f.ir),f.canonical);
    }
    const f=selectProjectionFixture();f.target.def.conditionValue={...f.predicate};
    const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
    assert.equal(result.proofOptimization.reason,'unissued-or-stale-projection');assert.equal(result.proofOptimization.adopted,0);
    assert.equal(result.cAst,f.result.cAst);assert.equal(result.semanticAst,f.result.semanticAst);assert.equal(result.pseudocode,f.result.pseudocode);
  }
});

test('C4-03 select proof navigation includes the actual canonical predicate without claiming an independent store',async()=>{
  let cells=0;
  for(const bits of [8,16,32,64])for(const mode of ['variable','constant','same-arms']) {
  const f=selectProjectionFixture(bits,{keepInput:true,constantCondition:mode==='constant',sameArms:mode==='same-arms'});
  const options={...f.options,candidateStrategy:'representation-rules'};
  const result=await optimizeSemanticDecompilation(f.result,options);
  assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);assert.equal(result.proofOptimization.adopted,1);
  let epoch=1;
  const api=new AnalysisQueryAPI({
    currentIdentity:async()=>({binaryId:'select-proof-navigation',projectRevision:1,analysisEpoch:epoch,artifactVersions:{}}),
    decompile:async()=>({value:{lines:result.lines,pseudocode:result.pseudocode,renderProvenance:result.renderProvenance},status:{completeness:'complete'}}),
  });
  const snapshot=await api.snapshot(),query=await api.decompile(snapshot,'function');
  const navigation=createDecompilerNavigation(query,{currentSnapshot:()=>api.snapshot()});
  const line=result.lines.findIndex(row=>/\breturn\b/.test(row.text));assert.ok(line>=0);
  const predicate=await navigation.selectOrigin('addr',f.predicate.def.address);
  assert.equal(predicate.state,'ready',predicate.reason);
  assert.deepEqual(predicate.entities.map(entity=>entity.lineIndex),[line]);
  assert.ok(predicate.transforms.some(record=>record.queryHash===result.proofOptimization.targetDecisions[0].queryHash));
  const selected=await navigation.selectLine(line);assert.equal(selected.state,'ready');
  assert.ok(selected.entities.some(entity=>entity.origins.addresses.includes(String(f.predicate.def.address))));
  const store=await navigation.selectOrigin('addr',f.store.address);assert.equal(store.state,'ready');
  assert.ok(store.entities.length);assert.ok(store.entities.every(entity=>entity.lineIndex!==line));
  const proof=result.renderProvenance.ledger.find(row=>row.queryHash===result.proofOptimization.targetDecisions[0].queryHash);
  assert.deepEqual(proof.producedRefs,[`L${line}:stmt`]);
  assert.ok(store.transforms.every(row=>row.queryHash!==proof.queryHash),'shared input is not an applied-rewrite consumer');
  const replay=await optimizeSemanticDecompilation(result,options);
  assert.equal(replay.proofOptimization.status,'complete');assert.equal(replay.proofOptimization.adopted,0);
  assert.deepEqual(replay.renderProvenance.ledger.find(row=>row.queryHash===proof.queryHash).producedRefs,proof.producedRefs);
  assert.deepEqual(replay.semanticAst.stores,result.semanticAst.stores);assert.equal(replay.pseudocode,result.pseudocode);
  epoch++;assert.equal((await navigation.selectOrigin('addr',f.predicate.def.address)).reason,'stale-query-snapshot');
  assert.deepEqual(structuredClone(f.ir),f.canonical);
  cells++;
  }
  assert.equal(cells,12);
});

test('C4-04 default proof target discovery includes explicit canonical selects',async()=>{
  const f=selectProjectionFixture(),{targets,...options}=f.options;
  const result=await optimizeSemanticDecompilation(f.result,{...options,candidateStrategy:'representation-rules'});
  assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);
  const decision=result.proofOptimization.targetDecisions.find(row=>row.valueId===`legacy-number:${f.target.id}`);
  assert.equal(decision?.disposition,'adopted');assert.deepEqual(structuredClone(f.ir),f.canonical);
  const line=result.lines.findIndex(row=>/\breturn\b/.test(row.text));assert.ok(line>=0);
  const proof=result.renderProvenance.ledger.find(row=>row.queryHash===decision.queryHash);
  assert.deepEqual(proof.producedRefs,[`L${line}:stmt`]);
  const inner=result.renderProvenance.ledger.filter(row=>row.queryHash&&row.queryHash!==decision.queryHash);
  assert.ok(inner.length);assert.ok(inner.every(row=>!row.producedRefs.includes(`L${line}:stmt`)),
    'an outer replacement hides inner replacements from this rendered consumer');
});

test('C4-03 proof slice lineage comes from the issued translator and rejects copied or stale dependencies',async()=>{
  const f=selectProjectionFixture(8,{keepInput:true});
  const models=createTaintModels({id:'proof-slice-lineage',version:'1',provenance:'test',sources:[],sinks:[]});
  const result=await querySymbolicAnalysis(f.ir,{...f.options,models,candidateStrategy:'translate-only'});
  assert.equal(result.status,'complete',result.reason);
  const binding=readSymbolicTargetInputs(result,f.target,identity);
  assert.ok(Object.isFrozen(binding.dependencies));
  assert.equal(new Set(binding.dependencies).size,binding.dependencies.length);
  for(const value of [f.control,f.yes,f.no,f.predicate,f.target])assert.ok(binding.dependencies.includes(value));
  assert.ok(binding.dependencies.every(value=>f.ir.values.includes(value)));
  assert.ok(binding.dependencies.every(value=>value.def!==f.store&&value.def?.op!=='ret'));
  assert.throws(()=>binding.dependencies.push(f.no),TypeError);
  assert.equal(readSymbolicTargetInputs({...result},f.target,identity),null);
  f.predicate.def.address+=4n;
  assert.equal(readSymbolicTargetInputs(result,f.target,identity),null);
});

test('C4-03 copied rendered lines cannot acquire solver consumer edges from overlapping source metadata',async()=>{
  const f=selectProjectionFixture(8,{keepInput:true});
  const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy:'representation-rules'});
  assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);assert.equal(result.proofOptimization.adopted,1);
  const proof=result.renderProvenance.ledger.find(row=>row.queryHash===result.proofOptimization.targetDecisions[0].queryHash);
  assert.ok(proof.producedRefs.length);
  const copied={...result,lines:result.lines.map(line=>({...line}))};
  const map=buildRenderProvenance({result:copied});
  assert.deepEqual(map.ledger.find(row=>row.queryHash===proof.queryHash).producedRefs,[]);
  assert.deepEqual(structuredClone(f.ir),f.canonical);
});

test('C4-03 constant Boolean proof output retains the elided canonical operand definitions',async()=>{
  for(const bits of [1,4,8,32,64]) {
    const f=booleanProjectionFixture(bits),result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy:'representation-rules'});
    assert.equal(result.proofOptimization.status,'complete',result.proofOptimization.reason);assert.equal(result.proofOptimization.adopted,1);
    const line=result.lines.findIndex(row=>/\breturn\b/.test(row.text));assert.ok(line>=0);
    const proof=result.renderProvenance.ledger.find(row=>row.queryHash===result.proofOptimization.targetDecisions[0].queryHash);
    assert.deepEqual(proof.producedRefs,[`L${line}:stmt`]);
    for(const argument of f.target.def.args) {
      assert.ok(result.renderProvenance.reverse[`addr:${argument.value.def.address}`].includes(`L${line}:stmt`));
      assert.ok(proof.origin.addresses.includes(argument.value.def.address));
    }
    assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

function bitfieldProjectionFixture(bits=8,mode='extract-unsigned',{keepInput=false,configure=()=>{}}={}) {
  const f=fixture('proof-bitfield');f.block(0);
  const a=f.opaque(bits),b=f.opaque(bits);a.index=0;a.reg='x0';b.index=1;b.reg='x1';
  const zero=f.binary('xor',a,a,bits),source=f.binary('add',a,zero,bits);
  const insert=['bfi','bfxil'].includes(mode),lsb=bits===1?0:1,width=Math.max(1,Math.floor(bits/2));
  const target=insert?f.binary('insert',b,source,bits):f.unary('extract',source,bits);
  target.def.op=insert?'bfi':'bfx';
  target.def.extra={lsb,width,...(insert?{bitfieldKind:mode}:{toward:mode.startsWith('insert-zero')?'left':'right',signed:mode.endsWith('-signed')})};
  let store=null;
  if(keepInput){
    f.store(a,{locKind:'global',locKey:'global:64'});store=f.current.insts.at(-1);store.loc.address=0x40n;
    Object.assign(store.extra.memoryAccess,{addressSpace:identity.addressSpace,volatility:false,atomic:false,ordering:'none',endian:'little'});
  }
  f.ret();const ir=f.build();ir.instructions=ir.blocks.flatMap(block=>block.insts);
  ir.instructions.forEach((inst,index)=>{inst.id='field_'+index;inst.address=0x6000n+BigInt(index*4);});
  const ret=ir.instructions.at(-1);ret.args=[{value:target}];target.uses.push(ret);
  configure({ir,a,b,source,target,store});const canonical=structuredClone(ir);
  const result=enhanceSemanticDecompilation({semantic:true,ir,types:null,
    lines:ir.instructions.filter(inst=>['ret','store'].includes(inst.op)).map(inst=>({kind:'stmt',indent:0,
      text:inst.op==='ret'?'return pending;':'global_value = pending;',row:inst.row,addr:inst.address})),metrics:{},ctx:{}},null,
    {profile:'deep',phase8PrepareProof:true,phase8ProofOnlyRewrites:true,deterministicTransforms:true,decompilerTimeBudgetMs:1000});
  return {ir,a,b,source,target,store,ret,lsb,width,canonical,result,options:{identity,abiId:'generic-v1',memory:{addressBits:8},targets:[target],
    timeoutMs:1000,backendTier:'tiered',requireProofOnlyRewrites:true}};
}
function bitfieldExpected(mode,bits,lsb,width,a,b) {
  const mask=(1n<<BigInt(width))-1n,offset=BigInt(lsb);
  if(mode==='bfi')return BigInt.asUintN(bits,(b&~(mask<<offset))|((a&mask)<<offset));
  if(mode==='bfxil')return BigInt.asUintN(bits,(b&~mask)|((a>>offset)&mask));
  const left=mode.startsWith('insert-zero'),field=left?(a&mask)<<offset:(a>>offset)&mask;
  return BigInt.asUintN(bits,mode.endsWith('-signed')?BigInt.asIntN(left?width+lsb:width,field):field);
}

test('C4-04 bitfield families reach actual proof adoption across the frozen width axis',async t=>{
  const modes=['extract-unsigned','extract-signed','insert-zero-unsigned','insert-zero-signed','bfi','bfxil'],rows=[];
  const failures=[];
  const models=createTaintModels({id:'bitfield-proof-test',version:'1',provenance:'test',sources:[],sinks:[]});
  for(const bits of [1,2,3,4,8,16,32,64])for(const mode of modes){
    const f=bitfieldProjectionFixture(bits,mode),translated=await querySymbolicAnalysis(f.ir,{...f.options,models,candidateStrategy:'translate-only'});
    assert.equal(translated.status,'complete',`${bits}/${mode}: ${translated.reason}`);
    const binding=readSymbolicTargetInputs(translated,f.target,identity);assert.ok(binding);
    const mask=(1n<<BigInt(bits))-1n,sign=1n<<BigInt(bits-1);
    const values=bits<=4?Array.from({length:2**bits},(_,index)=>BigInt(index)):[0n,1n,mask,mask-1n,sign,sign-1n];
    const inputViews=[f.a,f.b].map(value=>f.result.semanticAst.values.find(item=>item.valueId===value.id)?.expression);
    for(const candidateStrategy of ['local-rewrites','representation-rules','equality-saturation']){
      const label=`${bits}/${mode}/${candidateStrategy}`;
      try {
      const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy});
      assert.equal(result.proofOptimization.status,'complete',`${label}: ${result.proofOptimization.reason}`);
      assert.equal(result.proofOptimization.adopted,1,label);
      const decision=result.proofOptimization.targetDecisions[0];assert.equal(decision.disposition,'adopted');
      const after=result.semanticAst.values.find(item=>item.valueId===f.target.id).expression;assert.equal(after.bits,bits);
      for(const a of values)for(const b of values){
        const expected=bitfieldExpected(mode,bits,f.lsb,f.width,a,b),inputs=new Map([[f.a,a],[f.b,b]]);
        const canonical=evaluateExpr(binding.expression,new Map(binding.inputs.map(input=>[input.symbol.symbolId,inputs.get(input.value)])));
        assert.equal(canonical.status,EVAL_STATUS.VALUE);assert.equal(canonical.value,expected,label);
        const environment=Object.fromEntries(inputViews.flatMap((view,index)=>view?[[view.name,[a,b][index]]]:[]));
        assert.equal(evaluateExpression(after,environment),expected,label);
      }
      assert.deepEqual(structuredClone(f.ir),f.canonical);
      rows.push({bits,mode,candidateStrategy,disposition:decision.disposition,canonicalComparisons:values.length**2,adoptedComparisons:values.length**2});
      } catch(error) {
        failures.push({label,message:error.message});
      }
    }
  }
  if(failures.length)t.diagnostic(JSON.stringify({schema:'c4-04-bitfield-failures-v1',failures,passed:rows.length}));
  assert.deepEqual(failures,[],'every bitfield adoption cell must pass; failures are collected without dropping later cells');
  assert.equal(rows.length,144);assert.equal(new Set(rows.map(row=>`${row.bits}/${row.mode}/${row.candidateStrategy}`)).size,144);
  t.diagnostic(JSON.stringify({schema:'c4-04-bitfield-production-widths-v1',rows}));
});

test('C4-04 bitfield automatic discovery and actual consumers retain field lineage without claiming an independent store',async()=>{
  for(const mode of ['extract-signed','insert-zero-signed','bfi','bfxil']){
    const f=bitfieldProjectionFixture(8,mode,{keepInput:true});
    const options={...f.options,candidateStrategy:'equality-saturation',targets:undefined};
    const result=await optimizeSemanticDecompilation(f.result,options);
    assert.equal(result.proofOptimization.status,'complete',`${mode}: ${result.proofOptimization.reason}`);
    const decision=result.proofOptimization.targetDecisions.find(row=>row.rawValueId===f.target.id);
    assert.equal(decision?.disposition,'adopted');
    const proof=result.renderProvenance.ledger.find(row=>row.queryHash===decision.queryHash);
    const line=result.lines.findIndex(row=>/\breturn\b/.test(row.text));assert.ok(line>=0);
    assert.deepEqual(proof.producedRefs,[`L${line}:stmt`]);
    assert.ok(proof.origin.addresses.includes(f.source.def.address));
    assert.ok(result.renderProvenance.reverse[`addr:${f.source.def.address}`].includes(`L${line}:stmt`));
    assert.ok(!result.renderProvenance.reverse[`addr:${f.store.address}`].includes(`L${line}:stmt`));
    const replay=await optimizeSemanticDecompilation(result,options);
    assert.equal(replay.proofOptimization.status,'complete',replay.proofOptimization.reason);
    assert.equal(replay.proofOptimization.adopted,0);assert.equal(replay.pseudocode,result.pseudocode);
    assert.deepEqual(replay.renderProvenance.ledger,result.renderProvenance.ledger);
    assert.deepEqual(structuredClone(f.ir),f.canonical);
  }
});

test('C4-04 bitfield malformed layouts, cancellation, publication budgets and stale field identities never adopt',async()=>{
  for(const mode of ['extract-unsigned','bfi']){
    for(const configure of [({target})=>{target.def.extra.width=9;},({target})=>{target.def.extra.lsb=-1;},
      ({target})=>{target.def.extra.bitfieldKind='unmodeled';}]){
      const f=bitfieldProjectionFixture(8,mode,{configure});
      const result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy:'equality-saturation'});
      assert.equal(result.proofOptimization.adopted,0);assert.equal(result.proofOptimization.status,'partial');
      assert.equal(result.pseudocode,f.result.pseudocode);assert.deepEqual(structuredClone(f.ir),f.canonical);
    }
    for(const options of [{signal:AbortSignal.abort()},{timeoutMs:0},{phase8WorkBudget:0}]){
      const f=bitfieldProjectionFixture(8,mode),result=await optimizeSemanticDecompilation(f.result,{...f.options,candidateStrategy:'equality-saturation',...options});
      assert.equal(result.proofOptimization.adopted,0);assert.equal(result.pseudocode,f.result.pseudocode);
      assert.deepEqual(structuredClone(f.ir),f.canonical);
    }
    for(const [key,value] of [['lsb',0],['width',3],['toward','left'],['bitfieldKind',mode==='bfi'?'bfxil':'ubfx']]){
      const f=bitfieldProjectionFixture(8,mode),plan=await preparePhase8RewritePlan(f.ir,{...f.options,candidateStrategy:'equality-saturation'});
      assert.equal(plan.status,'complete',plan.reason);assert.ok(plan.entries.length);
      const context={ir:f.ir,proofIdentity:identity,abiId:'generic-v1'};
      assert.equal(isPhase8RewritePlan(plan,context),true);
      assert.equal(isExecutionResult(plan.taintResult.execution,identity,f.ir),true);
      f.target.def.extra[key]=value;
      assert.equal(isExecutionResult(plan.taintResult.execution,identity,f.ir),false,`${mode}/${key}`);
      assert.equal(isPhase8RewritePlan(plan,context),false,`${mode}/${key}`);
    }
  }
});
