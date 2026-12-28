import assert from 'node:assert/strict';
import test from 'node:test';
import { expr, sourceOf } from '../../../js/decompiler/ast/nodes.js';
import { fixture as irFixture } from '../helpers/ir-fixtures.mjs';
import { decompileSemantic, readSemanticControlRenderHistory, readSemanticControlLineHistory, INITIAL_CONTROL_RENDER_FORMS } from '../../../js/decompiler/semantic-core.js';
import { buildIR } from '../../../js/ir-core.js';
import { buildSemanticModel } from '../../../js/blocks.js';
import { enhanceSemanticDecompilation as enhanceCore } from '../../../js/decompiler/pipeline-core.js';
import { enhanceSemanticDecompilation as enhancePublic } from '../../../js/decompiler/pipeline.js';
import { applyPhase8Projection } from '../../../js/decompiler/phase8/projection.js';
import { buildRenderProvenance, validateRenderProvenance } from '../../../js/decompiler/phase8/render-provenance.js';
import { analysis } from './fixture.js';
import { AnalysisQueryAPI } from '../../../js/analysis/query/api.js';
import { createDecompilerNavigation } from '../../../js/ui/decompiler-provenance.js';
import { normalizeCompatibilityLine } from '../../../js/decompiler/switch.js';
import { BRANCH, validateRoadmapInventory } from '../../../tools/validation/analysis-roadmap/ownership.mjs';

const rules = map => map.ledger.filter(record => record.proof === 'observed-control-render-not-cfg-equivalence');
function fixture(kind, options = {}) {
  const owned = kind.startsWith('owned-');
  if (owned) kind = kind.slice(6);
  const f = irFixture('control_' + kind); f.block(0);
  let condition;
  if (owned) {
    const input = f.opaque(32); input.reg = 'x0';
    condition = f.binary('sub', input, f.constant(9n, 32), 1);
    condition.def.op = 'cmp'; condition.def.bits = 32;
  } else {
    condition = f.opaque(1); condition.reg = 'x0';
  }
  if (kind === 'one-sided') {
    f.conditionalBranch(condition, 1, 2); f.block(1); f.branch(2); f.block(2); f.ret();
  } else if (kind === 'if-else') {
    f.conditionalBranch(condition, 1, 2); f.block(1); f.branch(3); f.block(2); f.branch(3); f.block(3); f.ret();
  } else if (kind === 'loop' || kind === 'inverted-loop') {
    f.branch(1); f.block(1); f.conditionalBranch(condition, kind === 'loop' ? 2 : 3, kind === 'loop' ? 3 : 2);
    f.block(2); f.branch(1); f.block(3); f.ret();
  } else if (['nested-loop','nested-external-exit','nested-header-effect'].includes(kind)) {
    const inner = f.opaque(1); inner.reg = 'x1';
    f.branch(1); f.block(1); f.conditionalBranch(condition,2,5);
    f.block(2); f.branch(3); f.block(3);
    if (kind === 'nested-header-effect') f.store(inner,{locKind:'stack',locKey:'sp:-8',disp:-8,bits:8});
    f.conditionalBranch(inner,4,6);
    f.block(4);
    if (kind === 'nested-external-exit') f.conditionalBranch(condition,3,5);
    else f.branch(3);
    f.block(5); f.ret(); f.block(6); f.branch(1);
  } else if (kind === 'conditional-loop') {
    f.branch(1); f.block(1); f.conditionalBranch(condition, 2, 3); f.block(2); f.conditionalBranch(condition, 1, 3); f.block(3); f.ret();
  } else if (kind === 'changed-break') {
    f.branch(1);f.block(1);f.conditionalBranch(condition,2,5);f.block(2);f.conditionalBranch(condition,3,4);
    f.block(3);f.branch(1);f.block(4);f.branch(5);f.block(5);f.ret();
  } else if (kind === 'counted') {
    const init=f.constant(0n,32), limit=f.constant(4n,32);f.branch(1);f.block(1);
    const counter=f.phi([[0,init],[2,null]],32);counter.reg='x1';
    const predicate=f.binary('ult',counter,limit,1);f.conditionalBranch(predicate,2,3);f.block(2);
    const step=f.binary('add',counter,f.constant(1n,32),32);f.closePhi(counter,2,step);f.branch(1);f.block(3);f.ret();
  } else if (kind === 'branch-cycle') {
    f.branch(1);f.block(1);f.branch(0);
  } else if (kind === 'revisit') {
    f.conditionalBranch(condition,1,2);f.block(1);f.branch(2);f.block(2);f.conditionalBranch(condition,1,3);f.block(3);f.ret();
  } else if (kind === 'switch') {
    f.branch(1);f.block(1);f.branch(2);f.block(2);f.conditionalBranch(condition,0,1);
  } else if (kind === 'cfg-conditional') {
    // Keep this fixture genuinely unstructurable: one arm returns while the
    // other is a closed non-terminating SCC.  A pair of return arms is now a
    // proven terminal if/else and intentionally no longer reaches faithfulCfg.
    f.conditionalBranch(condition,1,2);f.block(1);f.ret();f.block(2);f.branch(2);
  } else if (kind === 'faithful') {
    f.conditionalBranch(condition, 1, 2); f.block(1); f.branch(3); f.block(2); f.ret();f.block(3);f.ret();
  } else if (kind === 'unsupported') {
    f.unknown(32); f.ret();
  } else throw Error('unknown fixture');
  const ir = f.build(); ir.instructions = ir.blocks.flatMap(block => block.insts);
  ir.instructions.forEach((inst, index) => {
    inst.id = 800 + index; inst.row = index; inst.address = 0x8000n + BigInt(index * 4);
    if (inst.op === 'unknown') inst.text = 'local_ab';
    if (inst.op === 'cbr' && kind !== 'faithful') inst.extra = { ...inst.extra, targetBlock:ir.blocks[inst.block].succ[0] };
    if (inst.op === 'cbr' && owned) inst.cond = 'eq';
  });
  for (const block of ir.blocks) { block.startRow=block.insts[0].row; block.endRow=block.insts.at(-1).row; }
  const model = { name:'control_' + kind, instructions:ir.instructions, calls:[] };
  const opts = { ir, deterministicTransforms:true, ...options };
  if (kind === 'switch') opts.switches=[{row:ir.instructions.at(-1).row,expr:'selector',cases:[{value:1,block:0}],defaultBlock:1}];
  if (kind === 'changed-break') opts.notes={nameOf() {
    // An actual supported callback changes the graph after its preimage was
    // observed. This rare break arm must emit normally but must NOT gain proof.
    const loop=ir.loops.find(loop=>loop.header===1);
    loop.nodes.add(4);loop.exits.delete(4);ir.ipdom[2]=3;return 'changed_break';
  }};
  const seed = decompileSemantic(model, opts);
  return { ir, model, opts, seed, condition };
}

test('actual initial control emitters retain selected canonical graph origins', () => {
  for (const [kind, expected] of [['one-sided', 'one-sided-if'], ['if-else', 'if-else'], ['loop', 'while-loop'],
    ['faithful', 'cfg-label'], ['unsupported', 'unsupported-statement']]) {
    const f = fixture(kind), history = readSemanticControlRenderHistory(f.seed);
    assert.ok(history, kind); assert.deepEqual(history.reasons, [], kind);
    const map = buildRenderProvenance({ result:f.seed, snapshotId:'control' });
    assert.ok(rules(map).some(record => record.rule === 'render-initial-' + expected), JSON.stringify({ kind, rules:rules(map).map(record=>record.rule), lines:f.seed.lines.map(line=>line.text) }));
    assert.ok(rules(map).every(record => record.renderedBinding === 'producer-bound' && record.producedRefs.length === 1), kind);
    assert.deepEqual(validateRenderProvenance(map).reasons, [], JSON.stringify({kind,reasons:map.reasons}));
  }
});

test('loop, residual, switch and faithful forms retain their actual distinct emitter events', () => {
  for(const [kind,expected] of [['loop',['while-loop','loop-continue']],['counted',['for-loop']],
    ['branch-cycle',['residual-branch-goto']],['revisit',['revisit-goto']],
    ['conditional-loop',['residual-conditional-goto','residual-false-goto']],
    ['switch',['switch-header','switch-case-goto','switch-default-goto']],
    ['cfg-conditional',['cfg-conditional-goto','cfg-false-goto']],['faithful',['cfg-label','cfg-branch-goto']]]){
    const f=fixture(kind),map=buildRenderProvenance({result:f.seed,snapshotId:'control'});
    const found=rules(map).map(record=>record.rule);
    for(const form of expected)assert.ok(found.includes('render-initial-'+form),JSON.stringify({kind,form,found,lines:f.seed.lines.map(line=>line.text)}));
    assert.ok(rules(map).every(record=>record.producedRefs.length===1),kind);
    assert.deepEqual(validateRenderProvenance(map).reasons,[],JSON.stringify({kind,reasons:map.reasons}));
  }
});

test('core/public consumers and actual condition replacement retain initial history across replay', () => {
  let replacements = 0;
  for (const enhance of [enhanceCore, enhancePublic]) for (const kind of ['one-sided', 'if-else', 'loop', 'faithful', 'unsupported', 'owned-inverted-loop']) {
    const f = fixture(kind), enhanced = enhance(f.seed, f.model, f.opts);
    let result = applyPhase8Projection(enhanced, analysis());
    assert.equal(result.renderProvenance.completeness, 'complete', JSON.stringify({kind,reasons:result.renderProvenance.reasons,binding:enhanced.expressionHistoryBinding}));
    assert.ok(rules(result.renderProvenance).every(record=>record.producedRefs.length), kind);
    replacements += rules(result.renderProvenance).filter(record=>record.rule === 'replace-initial-control-condition').length;
    const ledger = result.renderProvenance.ledger;
    result = applyPhase8Projection(result, analysis());
    assert.deepEqual(result.renderProvenance.ledger, ledger, kind);
  }
  assert.ok(replacements > 0, 'at least one actual owned condition spelling transition must run');
});

test('render-only projection preserves structured conditions rather than substituting raw taken-branch predicates', () => {
  for (const kind of ['one-sided', 'if-else', 'loop', 'conditional-loop', 'counted', 'cfg-conditional', 'faithful']) {
    const f = fixture(kind), canonical = structuredClone(f.ir);
    const enhanced = enhancePublic(f.seed, f.model, f.opts);
    const text = enhanced.pseudocode;
    const result = applyPhase8Projection(enhanced, analysis(), { preserveInitialSpelling:true });
    assert.equal(result.pseudocode, text, kind);
    assert.equal(enhanced.pseudocode, text, 'the input presentation stays unchanged');
    assert.ok(!rules(result.renderProvenance).some(record => record.rule === 'replace-initial-control-condition'), kind);
    assert.deepEqual(structuredClone(f.ir), canonical, kind);
  }
});

test('ordinary projection preserves an inverted loop predicate selected by the actual emitter', () => {
  const f = fixture('owned-inverted-loop'), canonical = structuredClone(f.ir);
  const initial = f.seed.lines.find(line => line.text.startsWith('while ('));
  assert.ok(initial);
  assert.equal(readSemanticControlLineHistory(initial,f.ir).selection.invert,true);
  const enhanced = enhancePublic(f.seed,f.model,f.opts);
  const output = applyPhase8Projection(enhanced,analysis());
  const loop = output.lines.find(line => line.text.startsWith('while ('));
  assert.match(loop.text,/^while \(!\(/,'the loop continues on the original false branch');
  assert.equal(output.renderProvenance.completeness,'complete');
  assert.ok(output.rewriteProof.some(record => record.rule === 'replace-initial-control-condition'
    && record.evidence.conditionInverted === true));
  assert.deepEqual(structuredClone(f.ir),canonical);
  const replay = applyPhase8Projection(output,analysis());
  assert.equal(replay.pseudocode,output.pseudocode);
  initial.text += ' changed';
  assert.equal(applyPhase8Projection(output,analysis()).renderProvenance.completeness,'incomplete');
});

test('actual branch text never consumes a foreign condition presented at the same row', () => {
  const f = fixture('owned-inverted-loop');
  const real = enhanceCore(f.seed, f.model, f.opts);
  const old = real.cAst.body.find(node => node.text.startsWith('while (')).text;
  const positive = fixture('owned-inverted-loop');
  const checked = applyPhase8Projection(enhanceCore(positive.seed, positive.model, positive.opts), analysis());
  assert.ok(checked.rewriteProof.some(record => record.rule === 'replace-initial-control-condition'));
  const foreign = {
    ...real.semanticAst.conditions[0],
    expression:expr.constant(0, 1, false, sourceOf({ address:0xface0n, row:999 })),
  };
  real.semanticAst.conditions[0] = foreign;
  const result = applyPhase8Projection(real, analysis());
  assert.equal(result.cAst.body.find(node => node.text.startsWith('while (')).text, old);
  assert.ok(!result.rewriteProof.some(record => record.rule === 'replace-initial-control-condition'));
  assert.ok(result.sourceMap.every(mapping => !mapping.source.addresses.includes(0xface0n)),
    'an unowned proposal must not create reverse-navigation origins');
});

test('nested natural loops retain each header, back edge and exit in the actual emitter', () => {
  const f = fixture('nested-loop'), canonical = structuredClone(f.ir);
  const headers = f.seed.lines.filter(line => line.text.startsWith('while ('));
  assert.equal(headers.length,2);
  assert.deepEqual(headers.map(line => line.indent),[1,2]);
  const selections = headers.map(line => readSemanticControlLineHistory(line,f.ir).selection);
  assert.deepEqual(selections.map(({header,bodyStart,exit}) => ({header,bodyStart,exit})),
    [{header:1,bodyStart:2,exit:5},{header:3,bodyStart:4,exit:6}]);
  assert.deepEqual(f.seed.lines.filter(line => line.text === 'continue;').map(line =>
    readSemanticControlLineHistory(line,f.ir).selection.target).sort(),[1,3]);
  assert.ok(!f.seed.lines.some(line => /\bgoto\b/.test(line.text)));
  const output = applyPhase8Projection(enhancePublic(f.seed,f.model,f.opts),analysis());
  assert.equal(output.renderProvenance.completeness,'complete');
  assert.deepEqual(structuredClone(f.ir),canonical);
  for (const kind of ['nested-external-exit','nested-header-effect']) {
    const unsafe = fixture(kind);
    assert.ok(!unsafe.seed.lines.some(line => readSemanticControlLineHistory(line,unsafe.ir)?.selection?.header === 3
      && line.text.startsWith('while (')),`${kind}: no inner loop without its complete emission preconditions`);
  }
});

test('copies and canonical graph mutations cannot reissue initial control ownership', () => {
  for (const mutate of [f=>{f.ir.blocks[0].succ.reverse();}, f=>{f.ir.ipdom[0]=-1;},
    f=>{f.ir.postDominators[0].index.tin[0]++;}, f=>{f.line.text+=' changed';}]) {
    const f=fixture('one-sided');f.line=f.seed.lines.find(line=>readSemanticControlLineHistory(line,f.ir));
    assert.ok(f.line); assert.ok(readSemanticControlLineHistory({...f.line},f.ir)===null);
    mutate(f);assert.ok(readSemanticControlLineHistory(f.line,f.ir)===null);
  }
});

test('a break emitted after an actual callback alters loop/join facts has no current producer binding', () => {
  const f=fixture('changed-break'),history=readSemanticControlRenderHistory(f.seed);
  assert.ok(f.seed.lines.some(line=>line.text==='break;'));
  assert.ok(history.records.some(record=>record.rule==='render-initial-loop-break'));
  assert.ok(history.reasons.includes('initial-control-binding-unavailable'));
  const map=buildRenderProvenance({result:f.seed,snapshotId:'control'});
  assert.equal(map.completeness,'incomplete');
  assert.ok(rules(map).filter(record=>record.rule==='render-initial-loop-break').every(record=>record.producedRefs.length===0));
});

test('loop membership and switch descriptors remain live inputs to their initial producer', () => {
  for(const kind of ['loop','switch']){
    const f=fixture(kind),line=f.seed.lines.find(line=>readSemanticControlLineHistory(line,f.ir));
    assert.ok(line);
    if(kind==='loop')f.ir.loops[0].nodes.delete(2);else f.opts.switches[0].cases[0].value=9;
    assert.ok(readSemanticControlLineHistory(line,f.ir)===null);
  }
});

test('budget and cancellation failures retain emitted output but withhold control bindings', () => {
  const baseline=fixture('one-sided').seed.lines.map(line=>line.text);
  for(const options of [{renderProvenanceBudget:{maxTransformRecords:0}},{renderProvenanceBindingBudget:{maxConsumers:0}},
    {renderProvenanceBindingBudget:{maxEdges:0}},{shouldAbort:()=>true}]){
    const f=fixture('one-sided',options);
    assert.deepEqual(f.seed.lines.map(line=>line.text),baseline);
    assert.equal(f.seed.semanticControlRenderHistory.completeness,'incomplete');
    assert.ok(f.seed.lines.every(line=>readSemanticControlLineHistory(line,f.ir)===null));
  }
});

test('copied result metadata cannot issue initial control history', () => {
  const f=fixture('one-sided'),result={...f.seed,lines:f.seed.lines.map(line=>({...line}))};
  assert.ok(readSemanticControlRenderHistory(result)===null);
  const map=buildRenderProvenance({result,snapshotId:'control'});
  assert.ok(map.reasons.includes('unavailable-initial-control-history'));
  assert.equal(rules(map).length,0);
});

test('the owned condition handoff rejects any extra callback write beside its exact text replacement', () => {
  const f=fixture('owned-inverted-loop'),enhanced=enhanceCore(f.seed,f.model,f.opts);
  const node=enhanced.cAst.body.find(node=>node.text.startsWith('while (')),before=node.text;
  let changed=false;
  const result=applyPhase8Projection(enhanced,analysis(),{shouldAbort(){
    if(!changed&&node.text!==before){node.indent++;changed=true;}return false;
  }});
  assert.equal(changed,true,'callback must run after the actual owned text write');
  assert.equal(result.renderProvenance.completeness,'incomplete');
  assert.ok(result.phase8Projection.history.reasons.includes('initial-control-handoff-unavailable'));
});

test('a stale or cancelled live condition handoff restores its exact source text before publication', () => {
  for (const mode of ['expression', 'slot', 'machine-input', 'late-finalization', 'late-real-row', 'cancel']) {
    const f = fixture('owned-inverted-loop');
    const result = enhanceCore(f.seed,f.model,f.opts);
    const node = result.cAst.body.find(node => node.text.startsWith('while (')), old = node.text;
    const proposal = result.semanticAst.conditions[0];
    const foreign = expr.constant(1, 1, false, sourceOf({ address:0xface0n, row:999 }));
    const other = fixture('owned-inverted-loop');
    const alternate = enhanceCore(other.seed,other.model,other.opts).semanticAst.conditions[0];
    let reached = false;
    const output = applyPhase8Projection(result, analysis(), { shouldAbort() {
      if (reached) return mode === 'cancel';
      if (node.text === old || ((mode === 'late-finalization' || mode === 'late-real-row') &&
          !new Error().stack?.includes('runFinalize'))) return false;
      reached = true;
      if (mode === 'expression' || mode === 'late-finalization') proposal.expression = foreign;
      else if (mode === 'slot') result.semanticAst.conditions[0] = { ...proposal, expression:foreign };
      else if (mode === 'late-real-row') result.semanticAst.conditions[0] = alternate;
      else if (mode === 'machine-input') f.ir.instructions.find(inst => inst.op === 'cmp').sub = 'and';
      return mode === 'cancel';
    }});
    assert.ok(reached, mode);
    assert.equal(node.text, old, mode + ' caller-owned control row');
    assert.equal(output.cAst.body.find(node => node.text.startsWith('while (')).text, old, mode);
    assert.ok(!output.rewriteProof?.some(record => record.rule === 'replace-initial-control-condition'), mode);
    assert.ok(!output.sourceMap?.some(entry => entry.source.addresses.includes(0xface0n)), mode);
    if (mode === 'expression' || mode === 'late-finalization') assert.equal(proposal.expression, foreign, mode);
    if (mode === 'late-real-row') assert.equal(result.semanticAst.conditions[0], alternate, mode);
  }
});

test('later replay cannot forget a mutation to the original emitter line or structural inputs', () => {
  for(const mutate of [f=>{f.line.text+=' changed';},f=>{f.ir.ipdom[0]=-1;}]){
    const f=fixture('one-sided');f.line=f.seed.lines.find(line=>readSemanticControlLineHistory(line,f.ir));
    let result=applyPhase8Projection(enhancePublic(f.seed,f.model,f.opts),analysis());
    assert.equal(result.renderProvenance.completeness,'complete');
    mutate(f);result=applyPhase8Projection(result,analysis());
    assert.equal(result.renderProvenance.completeness,'incomplete');
    assert.ok(result.phase8Projection.history.reasons.includes('unavailable-prior-projection-history'));
  }
});

test('query navigation binds an actual initial switch target and rejects stale snapshots', async () => {
  const f=fixture('switch'),result=applyPhase8Projection(enhancePublic(f.seed,f.model,f.opts),analysis());
  let epoch=1;
  const api=new AnalysisQueryAPI({currentIdentity:async()=>({binaryId:'control',projectRevision:1,analysisEpoch:epoch,artifactVersions:{}}),
    decompile:async()=>({value:{lines:result.lines,pseudocode:result.pseudocode,renderProvenance:result.renderProvenance},status:{completeness:'complete'}})});
  const query=await api.decompile(await api.snapshot(),'function');
  const navigation=createDecompilerNavigation(query,{currentSnapshot:()=>api.snapshot()});
  const selected=await navigation.selectOrigin('ir',String(f.ir.instructions[0].id));
  assert.equal(selected.state,'ready');assert.ok(selected.entities.length>0);
  assert.ok(selected.transforms.some(record=>record.rule==='render-initial-switch-case-goto'));
  epoch++;assert.equal((await navigation.selectOrigin('ir',String(f.ir.instructions[0].id))).reason,'stale-query-snapshot');
});

test('initial control history has one exact path in the canonical provenance runner subtree', () => {
  const files=['tests/phase8/provenance/control-render-history.test.mjs'];
  assert.deepEqual(validateRoadmapInventory(BRANCH,'phase8',files),files);
  assert.throws(()=>validateRoadmapInventory(BRANCH,'phase8',['tests/phase8/provenance/unowned-control-history.test.mjs']));
});

test('the initial control class denominator covers seventeen current producers and the invalidated break path', () => {
  const observed=new Set(),current=new Set();
  for(const kind of ['one-sided','if-else','loop','conditional-loop','counted','branch-cycle','revisit','switch','cfg-conditional','faithful','unsupported','changed-break']){
    const f=fixture(kind),history=readSemanticControlRenderHistory(f.seed);
    for(const record of history.records)if(record.phase==='initial-semantic-render')observed.add(record.rule.slice('render-initial-'.length));
    for(const line of f.seed.lines)for(const record of readSemanticControlLineHistory(line,f.ir)?.records||[])if(record.phase==='initial-semantic-render')current.add(record.rule.slice('render-initial-'.length));
  }
  assert.equal(INITIAL_CONTROL_RENDER_FORMS.length,18);
  assert.deepEqual([...observed].sort(),[...INITIAL_CONTROL_RENDER_FORMS].sort());
  assert.deepEqual([...current].sort(),INITIAL_CONTROL_RENDER_FORMS.filter(form=>form!=='loop-break').sort());
});

test('normal decoded branch and loop paths retain initial history through the public pipeline', () => {
  for(const input of [
    ['cbnz w0, #0x10000000c','mov w0, #0','ret','mov w1, #1','b #0x100000004'],
    ['mov w0, #0','cmp w0, #3','b.ge #0x100000014','add w0, w0, #1','b #0x100000004','ret'],
    ['cmp x0, #2','b.eq #0x100000010','mov x0, #1','b #0x100000014','mov x0, #2','ret'],
  ]){
    const rows=input.map((text,row)=>{const split=text.indexOf(' ');return{row,address:0x100000000n+BigInt(row*4),mn:split<0?text:text.slice(0,split),ops:split<0?'':text.slice(split+1)};});
    const rowOfAddress=address=>rows.find(row=>row.address===BigInt(address))?.row??null;
    const model=buildSemanticModel(rows,{rowOfAddress,startRow:0,endRow:rows.length-1});
    const ir=buildIR(model,{rowOfAddress,returnType:'int32',semanticMigrationMode:'semantic-v2-compat'});
    const opts={ir,rowOfAddress,deterministicTransforms:true};
    const seed=decompileSemantic(model,opts),history=readSemanticControlRenderHistory(seed);
    assert.ok(history.records.length>0);assert.deepEqual(history.reasons,[]);
    const result=applyPhase8Projection(enhancePublic(seed,model,opts),analysis());
    assert.equal(result.renderProvenance.completeness,'complete',JSON.stringify({input,reasons:result.renderProvenance.reasons}));
    assert.ok(rules(result.renderProvenance).length>0);
    assert.ok(rules(result.renderProvenance).every(record=>record.producedRefs.length>0));
    if (input[2] === 'b.ge #0x100000014') {
      const loop = result.lines.find(line => line.text.startsWith('while ('));
      assert.match(loop.text,/^while \(!\(.*>=/,'the decoded b.ge exit is negated in the continuing loop');
    }
  }
});

test('owned compatibility normalization retains an unsupported statement producer and its canonical preimage', () => {
  const f=fixture('unsupported'),line=f.seed.lines.find(line=>readSemanticControlLineHistory(line,f.ir));
  const original=readSemanticControlLineHistory(line,f.ir);assert.match(line.text,/local_ab/);
  normalizeCompatibilityLine(line,f.ir);assert.match(line.text,/var_AB/);
  assert.equal(readSemanticControlLineHistory(line,f.ir).records,original.records);
  f.ir.instructions.find(inst=>inst.op==='unknown').text='changed';
  assert.ok(readSemanticControlLineHistory(line,f.ir)===null);
});


import { fixture as _irFixtureRollback } from '../helpers/ir-fixtures.mjs';
import { decompileSemantic as _decompileSemanticRollback, reachingRegisterValue as _reachingRegisterValueRollback } from '../../../js/decompiler/semantic-core.js';
import { enhanceSemanticDecompilation as _enhanceCoreRollback } from '../../../js/decompiler/pipeline-core.js';
import { applyPhase8Projection as _applyPhase8ProjectionRollback } from '../../../js/decompiler/phase8/projection.js';
import { analysis as _analysisRollback } from './fixture.js';
import { expr as _exprRollback, sourceOf as _sourceOfRollback } from '../../../js/decompiler/ast/nodes.js';

function finalizeIr(f) {
  const ir = f.build();
  ir.instructions = ir.blocks.flatMap(b => b.insts);
  ir.instructions.forEach((inst, i) => {
    inst.id = 800 + i;
    inst.row = i;
    inst.address = 0x8000n + BigInt(i * 4);
    if (inst.op === 'cbr') {
      inst.cond = 'eq';
      inst.extra = { ...inst.extra, targetBlock: ir.blocks[inst.block].succ[0] };
    }
  });
  for (const b of ir.blocks) {
    b.startRow = b.insts[0].row;
    b.endRow = b.insts.at(-1).row;
  }
  return ir;
}

function makeOwnedLoop({ withDeadCall = false } = {}) {
  const f = _irFixtureRollback('owned_loop_rollback');
  f.block(0);
  const input = f.opaque(32); input.reg = 'x0';
  const condition = f.binary('sub', input, f.constant(9n, 32), 1);
  condition.def.op = 'cmp'; condition.def.bits = 32;
  if (withDeadCall) {
    const res = f.call('helper', [], 32);
    res.reg = 'x0';
  }
  f.branch(1);
  f.block(1);
  f.conditionalBranch(condition, 3, 2);
  f.block(2);
  f.branch(1);
  f.block(3);
  f.ret();
  const ir = finalizeIr(f);
  const model = {
    name: 'owned_loop_rollback',
    instructions: ir.instructions,
    calls: withDeadCall ? [{ row: 1, name: 'helper' }] : [],
  };
  const opts = { ir, deterministicTransforms: true };
  const seed = _decompileSemanticRollback(model, opts);
  const enhanced = _enhanceCoreRollback(seed, model, opts);
  const node = enhanced.cAst.body.find(n => n.text.startsWith('while ('));
  assert.ok(node, 'expected while node');
  return { f, ir, model, opts, enhanced, node, oldText: node.text };
}

test('reachingRegisterValue rejects rival def after use in self-loop without PHI', () => {
  const f = _irFixtureRollback('self_loop_no_phi_use');
  f.block(0);
  const v0 = f.binary('add', f.constant(0n, 32), f.constant(1n, 32), 32);
  v0.reg = 'x0';
  f.branch(1);
  f.block(1);
  const useInst = f.store(v0, { locKind: 'stack', locKey: 'sp:-8', disp: -8, bits: 32 });
  const v1 = f.binary('add', f.constant(0n, 32), f.constant(99n, 32), 32);
  v1.reg = 'x0';
  const cond = f.opaque(1); cond.reg = 'x1';
  f.conditionalBranch(cond, 1, 2);
  f.block(2);
  f.ret();
  const ir = finalizeIr(f);
  assert.equal(_reachingRegisterValueRollback(ir, useInst, 'x0', true), null);
});

test('reachingRegisterValue rejects rival def after use in 2-block cycle without PHI', () => {
  const f = _irFixtureRollback('two_block_cycle_no_phi_use');
  f.block(0);
  const v0 = f.binary('add', f.constant(0n, 32), f.constant(1n, 32), 32);
  v0.reg = 'x0';
  f.branch(1);
  f.block(1);
  const useInst = f.store(v0, { locKind: 'stack', locKey: 'sp:-8', disp: -8, bits: 32 });
  f.branch(2);
  f.block(2);
  const v1 = f.binary('add', f.constant(0n, 32), f.constant(99n, 32), 32);
  v1.reg = 'x0';
  const cond = f.opaque(1); cond.reg = 'x1';
  f.conditionalBranch(cond, 1, 3);
  f.block(3);
  f.ret();
  const ir = finalizeIr(f);
  assert.equal(_reachingRegisterValueRollback(ir, useInst, 'x0', true), null);
});

test('reachingRegisterValue keeps dominating def when acyclic block has rival after use', () => {
  const f = _irFixtureRollback('acyclic_after_use');
  f.block(0);
  const v0 = f.binary('add', f.constant(0n, 32), f.constant(1n, 32), 32);
  v0.reg = 'x0';
  f.branch(1);
  f.block(1);
  const useInst = f.store(v0, { locKind: 'stack', locKey: 'sp:-8', disp: -8, bits: 32 });
  const v1 = f.binary('add', f.constant(0n, 32), f.constant(99n, 32), 32);
  v1.reg = 'x0';
  f.ret();
  const ir = finalizeIr(f);
  assert.equal(_reachingRegisterValueRollback(ir, useInst, 'x0', true), v0);
});

test('projection rolls back node.text when an unexpected exception is thrown after mutation', () => {
  const { enhanced, node, oldText } = makeOwnedLoop();
  assert.throws(() => {
    _applyPhase8ProjectionRollback(enhanced, _analysisRollback(), {
      shouldAbort() {
        if (node.text !== oldText && new Error().stack?.includes('runFinalize')) {
          throw new Error('unexpected-post-mutation-error');
        }
        return false;
      },
    });
  }, /unexpected-post-mutation-error/);
  assert.equal(node.text, oldText, 'try/finally must restore caller node.text on throw');
});

test('projection rolls back node.text on proofRequested abort after mutation (:1239)', () => {
  const { enhanced, node, oldText } = makeOwnedLoop();
  let aborted = false;
  const output = _applyPhase8ProjectionRollback(enhanced, _analysisRollback(), {
    phase8RewritePlan: {},
    shouldAbort() {
      if (!aborted && node.text !== oldText && new Error().stack?.includes('applyPhase8ProjectionCore')) {
        aborted = true;
        return true;
      }
      return false;
    },
  });
  assert.equal(output, enhanced);
  assert.equal(node.text, oldText);
});

test('projection rolls back node.text on finalizeAborted when historyReasons becomes non-empty (:1353)', () => {
  const { enhanced, node, oldText } = makeOwnedLoop();
  let hit = false;
  const output = _applyPhase8ProjectionRollback(enhanced, _analysisRollback(), {
    shouldAbort() {
      if (hit) return true;
      if (node.text !== oldText && new Error().stack?.includes('prepareProjectionHistory')) {
        hit = true;
        return true;
      }
      return false;
    },
  });
  assert.ok(hit, 'expected prepareProjectionHistory abort callback');
  assert.equal(node.text, oldText);
  assert.ok(!output.rewriteProof?.some(r => r.rule === 'replace-initial-control-condition'));
});

test('projection rolls back node.text on requiresCompleteHistory cancel (:1355)', () => {
  const { enhanced, node, oldText } = makeOwnedLoop();
  let hit = false;
  const output = _applyPhase8ProjectionRollback(enhanced, _analysisRollback(), {
    shouldAbort() {
      if (hit) return true;
      if (node.text !== oldText && new Error().stack?.includes('runFinalize')) {
        hit = true;
        return true;
      }
      return false;
    },
  });
  assert.ok(hit, 'expected runFinalize abort callback');
  assert.equal(node.text, oldText);
  assert.ok(!output.rewriteProof?.some(r => r.rule === 'replace-initial-control-condition'));
});

test('projection retry pass returns original cleanly when controlsCurrent() fails twice (:1358-1362)', () => {
  const { enhanced, node, oldText } = makeOwnedLoop();
  const proposal = enhanced.semanticAst.conditions[0];
  let pass = 0;
  let lastSeenMutated = false;
  const output = _applyPhase8ProjectionRollback(enhanced, _analysisRollback(), {
    shouldAbort() {
      if (node.text !== oldText && new Error().stack?.includes('runFinalize')) {
        if (pass === 0) {
          pass = 1;
          proposal.row = 999; // invalidates controlsCurrent() on pass 1 and stays invalid on pass 2
        } else {
          lastSeenMutated = true;
        }
      }
      return false;
    },
  });
  assert.equal(pass, 1);
  assert.equal(node.text, oldText);
  assert.ok(!output.rewriteProof?.some(r => r.rule === 'replace-initial-control-condition'));
});

test('projection rolls back node.text on DCE staleness (:1238)', () => {
  const { enhanced, node, oldText } = makeOwnedLoop({ withDeadCall: true });
  let mutatedDce = false;
  const output = _applyPhase8ProjectionRollback(enhanced, _analysisRollback(), {
    shouldAbort() {
      if (!mutatedDce && node.text !== oldText) {
        mutatedDce = true;
        // Return true so currentDce() returns false if DCE plans were produced
        return true;
      }
      return false;
    },
  });
  assert.equal(node.text, oldText);
  assert.ok(!output.rewriteProof?.some(r => r.rule === 'replace-initial-control-condition'));
});
