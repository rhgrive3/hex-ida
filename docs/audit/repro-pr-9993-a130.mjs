// Frozen row A130, batch 9. Synthetic overlapping declarations only.
// Run from repo root, or supply a local root containing js/ and its dependencies.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const load = file => import(pathToFileURL(resolve(process.argv[2] ?? '.', 'js/analysis/types', file)));
const { createTypeClaim, claimsConflict } = await load('constraints.js');
const { TypeConstraintGraph, reconstructStructuralType } = await load('graph.js');
const field = (name, size, extra = {}) => ({
  offset: 0, sizeBytes: size, alignBytes: size, ...(name == null ? {} : { fieldName: name }),
  memberType: { kind: 'integer', widthBits: 8 * size }, ...extra,
});
const list = (...members) => ({ kind: 'union', members });
const one = member => ({ kind: 'union', ...member });
const struct = (...members) => ({ kind: 'struct', members });
const claim = descriptor => ({ entityId: 'fruit', layer: 'structural', descriptor });
const red = field('red', 4), blue = field('blue', 2), green = field('green', 8);
const aliasRed = field(null, 4, { name: 'red' });
const { offset: _, ...implicitRed } = red;
const unnamed4 = field(null, 4), unnamed2 = field(null, 2);
const expected = (size, members, kind = 'union', align = size) => ({ kind, size, align, members });
const deny = null;
const cases = [
  ['lists', list(red, blue), list(green, red), expected(8, [red, blue, green])],
  ['permuted lists', list(blue, red), list(red, green), expected(8, [red, blue, green])],
  ['list and field', list(red, blue), green, expected(8, [red, blue, green])],
  ['list and explicit member', list(red, blue), one(green), expected(8, [red, blue, green])],
  ['name fallback', list(red, blue), list(aliasRed, green), expected(8, [red, blue, green])],
  ['different anonymous lists', list(unnamed2), list(unnamed4), expected(4, [unnamed2, unnamed4])],
  ['different anonymous fields', one(unnamed2), one(unnamed4), expected(4, [unnamed2, unnamed4])],
  ['different names', one(red), one(blue), expected(4, [red, blue])],
  ['name versus fieldName', one(aliasRed), one(blue), expected(4, [red, blue])],
  ['named union and field', one(red), blue, expected(4, [red, blue])],
  ['duplicate normalization', list(red, blue), list(blue, red, red), expected(4, [red, blue])],
  ['compatible partial facts', list({offset: 0, sizeBytes: 4, fieldName: 'red'}, blue), red, expected(4, [red, blue])],
  ['explicit owner bound', { ...list(red), sizeBytes: 8, alignBytes: 4 }, blue, expected(8, [red, blue], 'union', 4)],
  ['name fallback discrepancy', list(aliasRed), list({ ...red, alignBytes: 2 }), deny],
  ['mixed single width', one(red), one(unnamed2), deny],
  ['same single width mismatch', one(red), one(field('red', 8)), deny],
  ['same single alignment mismatch', one(red), one({ ...red, alignBytes: 2 }), deny],
  ['same single type mismatch', one(red), one({ ...red, memberType: { kind: 'float', widthBits: 32 } }), deny],
  ['different offset', list(red, blue), { ...red, offset: 2 }, deny],
  ['implicit zero versus offset two', list(implicitRed, blue), { ...red, offset: 2 }, deny],
  ['unequal declared integer type', list(red, blue), list({ ...red, memberType: { ...red.memberType, signed: true } }), deny],
  ['same name width', list(red, blue), list(field('red', 8)), deny],
  ['same name alignment', list(red, blue), list({ ...red, alignBytes: 2 }), deny],
  ['same name type', list(red, blue), list({ ...red, memberType: { kind: 'float', widthBits: 32 } }), deny],
  ['same name facts', list({ ...red, format: { unit: 'kg' } }), list({ ...red, format: { unit: 'g' } }), deny],
  ['missing width', list(red, blue), { fieldName: 'green', offset: 0 }, deny],
  ['aggregate size mismatch', { ...list(red), sizeBytes: 4 }, green, deny],
  ['aggregate alignment mismatch', { ...list(red), alignBytes: 4 }, green, deny],
  ['struct remains disjoint', struct(red), struct({ ...blue, offset: 4 }), expected(8, [red, { ...blue, offset: 4 }], 'struct', 4)],
  ['struct overlap', struct(red), struct(blue), deny],
  ['internal struct overlap', struct(red, blue), { ...green, offset: 8 }, deny],
  ['union not struct', list(red), struct(red), deny],
];

const failures = [];
let checks = 0;
function verify(name, run) {
  ++checks;
  try { run(); } catch (e) { failures.push({ name, reason: e.message }); }
}
function shape(member) {
  return JSON.stringify([member.fieldName ?? member.name ?? null, member.offset, member.sizeBytes,
    member.alignBytes, (member.type ?? member.memberType).kind, (member.type ?? member.memberType).widthBits]);
}

for (const [name, a, b, wanted] of cases) {
  for (const [order, descriptors] of [['ab', [a, b]], ['ba', [b, a]]]) {
    const id = name + ' / ' + order;
    verify(id + ' / direct', () => {
      const [left, right] = descriptors.map(d => createTypeClaim(claim(d)));
      assert.equal(claimsConflict(left, right), wanted === deny);
    });
    verify(id + ' / graph', () => {
      const original = structuredClone(descriptors);
      const graph = new TypeConstraintGraph({ snapshotId: 'orchard' });
      descriptors.forEach((d, i) => graph.addHardConstraint({
        kind: 'user-declared', origin: 'user-approved', claim: claim(d), evidenceIds: ['e' + i],
      }));
      const solved = graph.solveEntity('fruit').layers.structural;
      const actual = reconstructStructuralType(graph, 'fruit');
      assert.deepEqual(descriptors, original);
      if (wanted === deny) {
        assert.equal(solved.contradictions.length, 1);
        assert.equal(solved.selected, null);
        assert.equal(actual.kind, 'unknown');
        return;
      }
      assert.equal(solved.contradictions.length, 0);
      assert.equal(solved.confidence, 'certain');
      assert.equal(solved.selected.descriptor.kind, wanted.kind);
      assert.equal(actual.kind, wanted.kind);
      assert.equal(actual.sizeBytes, wanted.size);
      assert.equal(actual.alignBytes, wanted.align);
      assert.deepEqual(actual.members.map(shape).sort(), wanted.members.map(shape).sort());
    });
  }
}
console.log(JSON.stringify({ pairs: cases.length, checks, pass: checks - failures.length, failures }, null, 2));
if (failures.length) process.exitCode = 1;
