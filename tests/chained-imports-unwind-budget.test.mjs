// REG-CHAINED-IMPORTS-UNWIND-BUDGET: 249,727 unwind records of an intact 44 MB
// app used up the shared metadata budget, all 2,843 chained imports were
// dropped and the reader was told the import table is incomplete.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMachO } from '../js/binary/macho.js';
import { buildObjcImage } from './helpers/objc-macho-image.mjs';

const { bytes } = buildObjcImage({ unwindPages: 8 });

test('the fixture is complete under the default limits', () => {
  const image = parseMachO(bytes);
  assert.equal(image.metadata.compactUnwind.recovered, 128);
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, true);
  assert.equal(image.imports.length, 4);
});

test('unwind entries cannot spend the budget of the chained import names', () => {
  const image = parseMachO(bytes, { metadataLimits: { records: 60 } });
  assert.equal(image.metadata.compactUnwind.partialReason, 'metadata-budget');
  assert.equal(image.metadata.chainedFixups.importsComplete, true);
  assert.deepEqual(image.imports.map((entry) => entry.name).slice(0, 2), ['_OBJC_CLASS_$_NSString', '___CFConstantStringClassReference']);
  // What really is missing is still reported.
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, false);
  assert.ok(image.warnings.some((warning) => /shared metadata budget/.test(warning)));
  assert.ok(!image.warnings.some((warning) => /import table is incomplete/.test(warning)));
});
