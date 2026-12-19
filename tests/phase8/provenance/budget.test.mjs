import assert from 'node:assert/strict';
import test from 'node:test';

import { applyPhase8Projection } from '../../../js/decompiler/phase8/projection.js';
import { buildRenderProvenance } from '../../../js/decompiler/phase8/render-provenance.js';
import { analysis, expr, resultWith, source } from './fixture.js';

function largeChainResult(depth) {
  let expression = expr.variable('a1', 64, true, source(1));
  let bits = 64;
  for (let index = 0; index < depth; index += 1) {
    bits = Math.floor(bits / 2);
    expression = expr.unary('trunc', expression, bits, false, source(index + 2, index + 2));
  }
  return resultWith(expression);
}

test('P8-PROV the ledger budget truncates explicitly and never silently', () => {
  const result = applyPhase8Projection(largeChainResult(24), analysis(), {
    renderProvenanceBudget:{ maxTransformRecords:4 },
  });
  const provenance = result.renderProvenance;
  assert.ok(provenance.ledger.length <= 4, 'ledger must respect the cap');
  assert.equal(provenance.budget.truncated, true, 'overflow must be explicit');
  assert.ok(provenance.budget.truncatedScopes.includes('ledger'));
  assert.ok(provenance.reasons.includes('truncated'));
  assert.equal(provenance.completeness, 'incomplete');
  assert.ok(provenance.transformCount > provenance.ledger.length, 'truncated records are counted, not lost silently');

  const validation = { reasons:provenance.reasons };
  assert.ok(validation.reasons.includes('truncated'));
});

test('P8-PROV the per-entity origin budget truncates the rewritten entity explicitly', () => {
  const result = applyPhase8Projection(largeChainResult(24), analysis(), {
    renderProvenanceBudget:{ maxOriginsPerEntity:2 },
  });
  const provenance = result.renderProvenance;
  assert.equal(provenance.budget.truncated, true);
  assert.ok(provenance.budget.truncatedScopes.includes('origins'));

  const rewritten = Object.values(provenance.entities)
    .find((entity) => Array.isArray(entity.recordRefs) && entity.recordRefs.length > 0);
  assert.ok(rewritten, 'fixture must exercise an entity fed by an actual projection transform');
  const retainedOrigins = rewritten.origins.rows.length
    + rewritten.origins.addresses.length
    + rewritten.origins.ir.length
    + rewritten.origins.ssaRefs.length;
  assert.equal(retainedOrigins, 2, 'known rewritten entity must hit the configured origin cap exactly');
  assert.equal(rewritten.complete, false, 'a truncated rewritten entity must not claim completeness');
  assert.ok(rewritten.reasons.includes('truncated'));
  assert.equal(provenance.completeness, 'incomplete');
});

test('#9993 audit B258: structural display roles do not conceal lost origins', () => {
  for (const [kind, text, structural] of [
    ['sig', 'int sample()', true],
    ['decl', 'int item;', true],
    ['ctrl', '}', true],
    ['ctrl', 'loc_A:', true],
    ['ctrl', 'if (ok) goto loc_A;', false],
    ['stmt', 'return 1;', false],
  ]) {
    for (const [origin, cap, truncated] of [[null, 1, false], [source(1), 1, true], [source(1), 8, false]]) {
      const map = buildRenderProvenance({
        result: {semantic:true, ir:{values:[], blocks:[]}, lines:[{kind, text, source:origin}]},
        snapshotId: 'bounded-structural-presentation',
        budget: {maxOriginsPerEntity:cap},
      });
      const item = Object.values(map.entities)[0];
      assert.equal(item.role, structural && (truncated || !origin) ? 'structural' : 'semantic', text);
      assert.equal(item.complete, !truncated && (!!origin || structural), text);
      assert.equal(item.reasons.includes('truncated'), truncated, text);
      assert.equal(item.reasons.includes('provenance-loss'), !item.complete, text);
      assert.equal(map.completeness, item.complete ? 'complete' : 'incomplete', text);
    }
  }
});
