import assert from 'node:assert/strict';
import test from 'node:test';

import { expr, sourceOf } from '../../../js/decompiler/ast/nodes.js';
import { fixture as irFixture } from '../helpers/ir-fixtures.mjs';
import { decompileSemantic, readSemanticControlLineHistory } from '../../../js/decompiler/semantic-core.js';
import { enhanceSemanticDecompilation } from '../../../js/decompiler/pipeline-core.js';
import { applyPhase8Projection } from '../../../js/decompiler/phase8/projection.js';

function source(row) {
  return sourceOf({ row, address:0x1000n + BigInt(row) * 4n, evidence:[{ reason:'issue-5289-fixture' }] });
}

function condition(row, name, value) {
  return {
    kind:'SemanticCondition',
    row,
    address:0x1000n + BigInt(row) * 4n,
    ir:value,
    expression:expr.compare(
      'eq',
      expr.variable(name, 32, false, source(row)),
      expr.constant(value, 32, false, source(row)),
      false,
      source(row),
    ),
  };
}

function resultWithConditions(conditions, row = 42) {
  const nodeSource = source(row);
  return {
    semantic:true,
    semanticAst:{ values:[], stores:[], calls:[], conditions, inputs:[], outputs:[] },
    cAst:{
      kind:'CProgram',
      body:[{ kind:'ctrl', indent:1, text:'if (original_condition) {', source:nodeSource, semantic:null }],
      source:sourceOf(),
    },
    metrics:{ rawAssemblyFallbacks:0, gotos:0, temporaries:0, redundantCasts:0, structured:true },
  };
}

const analysis = { get() { return { completeness:'complete', loops:[] }; } };

test('issue #5289 keeps a row ambiguous after three conditions instead of selecting the third', () => {
  const conditions = [
    condition(42, 'a', 1),
    condition(42, 'b', 2),
    condition(42, 'c', 3),
  ];
  const projected = applyPhase8Projection(resultWithConditions(conditions), analysis);

  assert.match(projected.pseudocode, /if \(original_condition\) \{/);
  assert.doesNotMatch(projected.pseudocode, /\bc == 3\b/);
});

// Two actual nested loops with distinct comparisons, both continuing on
// the untaken branch. The initial source spells the inverse predicate
// directly, whereas projection prints the negated canonical condition.
function ownedLoops() {
  const f = irFixture('owned_loop_row'); f.block(0);
  const input = f.opaque(32); input.reg = 'x0';
  const inner = f.opaque(32); inner.reg = 'x1';
  const compare = (value, k) => {
    const flag = f.binary('sub', value, f.constant(k, 32), 1);
    flag.def.op = 'cmp'; flag.def.bits = 32;
    return flag;
  };
  const outerFlag = compare(input, 5n), innerFlag = compare(inner, 9n);
  f.branch(1); f.block(1); f.conditionalBranch(outerFlag, 5, 2);
  f.block(2); f.branch(3);
  f.block(3); f.conditionalBranch(innerFlag, 6, 4);
  f.block(4); f.branch(3);
  f.block(5); f.ret();
  f.block(6); f.branch(1);
  const ir = f.build();
  ir.instructions = ir.blocks.flatMap(block => block.insts);
  ir.instructions.forEach((inst, row) => {
    inst.id = row + 1; inst.row = row; inst.address = 0x1000n + BigInt(row * 4);
    if (inst.op === 'cbr') {
      inst.cond = 'eq';
      inst.extra = { targetBlock:ir.blocks[inst.block].succ[0] };
    }
  });
  for (const block of ir.blocks) {
    block.startRow = block.insts[0].row;
    block.endRow = block.insts.at(-1).row;
  }
  const model = { name:'owned_loop_row', instructions:ir.instructions, calls:[] };
  const options = { ir, deterministicTransforms:true };
  const seed = decompileSemantic(model, options);
  const initial = seed.lines.filter(line => line.text.startsWith('while ('));
  assert.equal(initial.length, 2);
  assert.ok(initial.every(line => readSemanticControlLineHistory(line, ir)?.selection?.invert));
  const value = enhanceSemanticDecompilation(seed, model, options);
  const originals = value.cAst.body.filter(node => node.text.startsWith('while ('));
  assert.equal(originals.length, 2);
  return { value, originals };
}

test('owned conditions are unique for one proposal and fail closed for every multiplicity >= 2', () => {
  for (const count of [1, 2, 3, 4, 5]) {
    const { value, originals } = ownedLoops();
    const row = value.semanticAst.conditions[0].row;
    for (let i = 1; i < count; i++) value.semanticAst.conditions.push(condition(row, 'foreign_' + i, 1));
    const projected = applyPhase8Projection(value, analysis);
    const loops = projected.cAst.body.filter(node => node.text.startsWith('while ('));
    assert.equal(loops.length, 2);
    if (count === 1) assert.match(loops[0].text, /^while \(!\(.* == 5\)\) \{/);
    else assert.equal(loops[0].text, originals[0].text, 'ambiguous row '+count);
    assert.match(loops[1].text, /^while \(!\(.* == 9\)\) \{/);
  }
});

test('ambiguous proposal order cannot affect the other, unique owned loop', () => {
  for (const reverse of [false, true]) {
    const { value, originals } = ownedLoops();
    const a = value.semanticAst.conditions[0], b = value.semanticAst.conditions[1];
    const disputed = [a, condition(a.row,'second', 2), condition(a.row,'third', 3)];
    if (reverse) disputed.reverse();
    value.semanticAst.conditions = [...disputed, b];
    const projected = applyPhase8Projection(value, analysis);
    const loops = projected.cAst.body.filter(node => node.text.startsWith('while ('));
    assert.equal(loops.length, 2);
    assert.equal(loops[0].text, originals[0].text);
    assert.match(loops[1].text, /^while \(!\(.* == 9\)\) \{/);
    assert.ok(!projected.pseudocode.includes('second') && !projected.pseudocode.includes('third'));
  }
});

test('late invalidation of one owned loop preserves the independent valid handoff', () => {
  const { value, originals } = ownedLoops();
  const before = originals.map(node => node.text);
  const bad = value.semanticAst.conditions[0];
  const foreign = expr.constant(0, 1, false, source(900));
  let reached = false;
  const outcome = applyPhase8Projection(value, analysis, { shouldAbort() {
    if (!reached && originals.every((node, i) => node.text !== before[i]) &&
        new Error().stack?.includes('runFinalize')) {
      reached = true;
      bad.expression = foreign;
    }
    return false;
  }});
  assert.ok(reached, 'mutate after both real text writes, during publication');
  const loops = outcome.cAst.body.filter(node => node.text.startsWith('while ('));
  assert.equal(loops.length, 2);
  assert.equal(loops[0].text, before[0]);
  assert.match(loops[1].text, /^while \(!\(.* == 9\)\) \{/);
  assert.equal(bad.expression, foreign, 'undo only the owned writes, not caller data');
  assert.equal(outcome.rewriteProof.filter(record => record.rule === 'replace-initial-control-condition').length, 1);
  assert.ok(outcome.sourceMap.every(entry => !entry.source.rows.includes(900)));
});
