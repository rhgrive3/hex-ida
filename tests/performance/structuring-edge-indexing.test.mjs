import assert from 'node:assert/strict';
import test from 'node:test';

import { PASS_STAGES } from '../../js/decompiler/phase8/contract.js';
import { runPhase8Stage } from '../../js/decompiler/phase8/index.js';
import { fixture } from '../phase8/helpers/ir-fixtures.mjs';

function diamonds(count = 40) {
  const f = fixture('structuring-edge-indexing');
  for (let index = 0; index < count; index += 1) {
    const block = index * 3;
    const condition = f.block(block, { succ:[block + 1, block + 2] }).opaque(1);
    f.conditionalBranch(condition, block + 1, block + 2);
    f.block(block + 1, { succ:[block + 3] }).branch(block + 3);
    f.block(block + 2, { succ:[block + 3] }).branch(block + 3);
  }
  f.block(count * 3).ret();
  return f.build();
}

test('structuring indexes residual and constraint edges by source block for region projection', () => {
  const ir = diamonds();
  const originalFilter = Array.prototype.filter;
  let perRegionEdgeFilters = 0;
  Array.prototype.filter = function patchedFilter(callback, ...rest) {
    if (String(callback).includes('edge.from === index')) perRegionEdgeFilters += 1;
    return Reflect.apply(originalFilter, this, [callback, ...rest]);
  };
  let result;
  try {
    result = runPhase8Stage({ ir }, { stages:PASS_STAGES, timeBudgetMs:5000 });
  } finally {
    Array.prototype.filter = originalFilter;
  }
  const facts = result.analysis.get('structuredRegions');
  assert.equal(facts.completeness, 'complete');
  assert.equal(facts.regions.filter(region => region.kind === 'conditional').length, 40);
  assert.equal(perRegionEdgeFilters, 0,
    `structuring performed ${perRegionEdgeFilters} full edge filters while projecting regions`);
});


function serialLoops(count = 30) {
  const f = fixture('structuring-loop-indexing');
  f.block(0, { succ:[1] }).branch(1);
  for (let index = 0; index < count; index += 1) {
    const header = 1 + index * 2;
    const body = header + 1;
    const next = header + 2;
    const condition = f.block(header, { succ:[body, next] }).opaque(1);
    f.conditionalBranch(condition, body, next);
    f.block(body, { succ:[header] }).branch(header);
  }
  f.block(1 + count * 2).ret();
  return f.build();
}

test('loop region projection avoids full residual/constraint edge filters', () => {
  const ir = serialLoops();
  const originalFilter = Array.prototype.filter;
  let loopEdgeFilters = 0;
  Array.prototype.filter = function patchedFilter(callback, ...rest) {
    if (String(callback).includes('nodeSets.get(loop.header).has(edge.from)')) loopEdgeFilters += 1;
    return Reflect.apply(originalFilter, this, [callback, ...rest]);
  };
  let result;
  try { result = runPhase8Stage({ ir }, { stages:PASS_STAGES, timeBudgetMs:5000 }); }
  finally { Array.prototype.filter = originalFilter; }
  const facts = result.analysis.get('structuredRegions');
  assert.equal(facts.completeness, 'complete');
  assert.equal(facts.regions.filter(region => region.kind === 'loop').length, 30);
  assert.equal(loopEdgeFilters, 0,
    `loop region projection performed ${loopEdgeFilters} full edge filters`);
});

test('#9993 B8 shared post-dominators consume each array once per pass and keep arm joins', async () => {
  const { runStructuringPass } = await import('../../js/decompiler/phase8/structuring.js');
  const blocks = [
    {index:0, succ:[1,2]}, {index:1, succ:[]}, {index:2, succ:[]}, {index:3, succ:[1,2]},
  ];
  const run = (postDominators, ipdom) => {
    let facts;
    const analysis = new Map([['cfg', {blocks}], ['dominators', {postDominators,ipdom}]]);
    runStructuringPass({analysis}, {}, {stage:(_, value)=>{ facts=value; }});
    // Check both arms of each conditional, not unrelated accounting edges.
    return [[0,1], [0,2], [3,1], [3,2]].map(([from, to]) => {
      const edge = facts.edges.find(e => e.from === from && e.to === to);
      assert.ok(edge, `missing conditional edge ${from}->${to}`);
      return edge;
    });
  };
  const visits = [0,0];
  const observed = (values, i) => {
    Object.defineProperty(values,Symbol.iterator,{value:function* () {
      visits[i]++;
      yield* Array.prototype.values.call(this);
    }});
    return values;
  };
  const left = observed([1,900,701,37,29],0), right = observed([2,701,900,29,37],1);
  assert.ok(run([null,left,right]).every(e=>e.reason.endsWith('block 29')));
  assert.deepEqual(visits, [1,1], 'no repeated materialization or per-candidate RHS walk');
  // The same objects may represent different upstream facts on another pass.
  left.push(2);
  assert.ok(run([null,left,right]).every(e=>e.reason.endsWith('block 2')));
  assert.deepEqual(visits, [2,2], 'no stale global cache');
  assert.ok(run([null,new Set([1,2]),new Set([2])]).every(e=>e.reason.endsWith('block 2')));
  assert.ok(run([null,[1],[2]]).every(e=>e.construct==='if-branch'));
  assert.ok(run(null, new Map([[1,2],[2,null]])).every(e=>e.reason.endsWith('block 2')));
  assert.ok(run(null,null).every(e=>e.reason.endsWith('unavailable')));
});
