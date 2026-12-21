// A129 (batch 8): ordinary synthetic field, aggregate and nominal declarations.
// From repo root: HEX_ENGINE=js node docs/audit/repro-pr-9993-a129.mjs [trusted-local-tree-root]
// Alternate roots must contain the modules and all their relative imports.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const load = file => import(pathToFileURL(resolve(process.argv[2] ?? '.', 'js/analysis/types', file)));
const { createTypeClaim, claimsConflict } = await load('constraints.js');
const { TypeConstraintGraph, reconstructStructuralType } = await load('graph.js');
const failures = [];
const groups = {};
function check(group, name, assertion) {
  const bucket = groups[group] ??= { checks: 0, pass: 0 };
  ++bucket.checks;
  try { assertion(); ++bucket.pass; }
  catch (e) { failures.push({ group, name, reason: e.message }); }
}
const field = (name, offset, size, attrs = {}) => ({
  name, offset, sizeBytes: size, alignBytes: size,
  memberType: { kind: 'integer', widthBits: size * 8 }, ...attrs,
});
const tail = (offset, name = 'extra') => ({
  name, offset, sizeBytes: 0, alignBytes: 1,
  memberType: { kind: 'array', length: 0, strideBytes: 1, elementType: { kind: 'integer', widthBits: 8 } },
});
const list = (...members) => ({ kind: 'union', members });
const union = f => ({ kind: 'union', ...f });
const struct = (...members) => ({ kind: 'struct', members });
const claim = (descriptor, layer = 'structural') => ({ entityId: 'fruit', layer, descriptor });
const a = field('apple', 0, 4), b = field('pear', 0, 2), c = field('lime', 0, 8);
const next = field('pear', 4, 4);
const shape = f => [f.name ?? f.fieldName ?? null, Number(f.offset ?? 0), Number(f.sizeBytes),
  Number(f.alignBytes), (f.memberType ?? f.type).kind, (f.memberType ?? f.type).widthBits ?? null].join(':');
const ok = (kind, size, members) => ({ kind, size, members });
const deny = null;

function pair(group, name, first, second, expected, layer = 'structural') {
  for (const [side, descriptors] of [['ab', [first, second]], ['ba', [second, first]]]) {
    const label = name + ' / ' + side;
    const entries = descriptors.map(d => claim(d, layer));
    check(group, label + ' / direct', () => {
      const [left, right] = entries.map(createTypeClaim);
      assert.equal(claimsConflict(left, right), expected === deny);
    });
    check(group, label + ' / graph', () => {
      const original = structuredClone(entries);
      const g = new TypeConstraintGraph({ snapshotId: 'orchard' });
      entries.forEach((entry, i) => g.addHardConstraint({
        kind: 'user-declared', origin: 'user-approved', claim: entry, evidenceIds: ['e' + i],
      }));
      const result = g.solveEntity('fruit').layers[layer];
      assert.deepEqual(entries, original);
      if (expected === deny) {
        assert.equal(result.contradictions.length, 1);
        assert.equal(result.selected, null);
        if (layer === 'structural') assert.equal(reconstructStructuralType(g, 'fruit').kind, 'unknown');
        return;
      }
      assert.equal(result.contradictions.length, 0);
      assert.equal(result.confidence, 'certain');
      if (layer === 'nominal') {
        assert.equal(result.selected.descriptor.namespace, 'market');
        if (first.name !== second.name) {
          for (const label of [first.name, second.name]) assert.ok(result.selected.descriptor.aliases.includes(label));
        }
        return;
      }
      const r = reconstructStructuralType(g, 'fruit');
      assert.equal(result.selected.descriptor.kind, expected.kind);
      assert.equal(r.kind, expected.kind);
      assert.equal(r.sizeBytes, expected.size);
      assert.deepEqual(r.members.map(shape).sort(), expected.members.map(shape).sort());
      if (expected.extra) expected.extra(result.selected.descriptor);
    });
  }
}

// 1–2, 5: zero length is legal for an array, not an ordinary field. A zero
// interval at the exclusive end of a non-empty member does not overlap it.
for (const d of [tail(4), struct(a, tail(4)), { ...tail(4), totalSizeBytes: 0 }]) {
  check('zero-extent', 'array ' + JSON.stringify(d), () => createTypeClaim(claim(d)));
}
for (const d of [{ ...a, sizeBytes: 0 }, { ...tail(4), memberType: { kind: 'array', length: 1 } }]) {
  check('zero-extent', 'ordinary ' + JSON.stringify(d),
    () => assert.throws(() => createTypeClaim(claim(d)), /structural-size-invalid/));
}
for (const offset of [0, 1, 3, 4, 5]) {
  const t = tail(offset);
  const expected = offset < 4 ? deny : ok('struct', offset === 4 ? 4 : 8, [a, t]);
  pair('zero-extent', 'field ' + offset, a, t, expected);
  pair('zero-extent', 'lists ' + offset, struct(a), struct(t), expected);
}
pair('zero-extent', 'same zero distinct name', tail(4), tail(4, 'other'), deny);
pair('zero-extent', 'different zero positions', tail(4), tail(8), ok('struct', 8, [tail(4), tail(8)]));

// 3–4, 6: union identity, origin and aggregate alignment checks. Field
// fragments without a kind only learn their aggregate during comparison.
pair('union', 'common alternative', list(a, b), list(b, c), ok('union', 8, [a, b, c]));
pair('union', 'single and list', list(a, b), c, ok('union', 8, [a, b, c]));
pair('union', 'two singles', union(a), union(b), ok('union', 4, [a, b]));
pair('union', 'same name type', list(a, b), list({ ...a, memberType: { kind: 'float', widthBits: 32 } }), deny);
pair('union', 'same name facts', list({ ...a, unit: 'g' }), list({ ...a, unit: 'kg' }), deny);
pair('union', 'omitted origin', list({ name: 'apple', sizeBytes: 4, alignBytes: 4, memberType: a.memberType }), b, ok('union', 4, [a, b]));
for (const [name, first, second] of [
  ['same name', union(a), union({ ...a, offset: 4 })],
  ['distinct names', union(a), union(next)],
  ['displaced field', list(a), next],
  ['displaced explicit field', list(a), union(next)],
  ['untagged list', list(a), { members: [next] }],
  ['empty list', list(), next],
  ['declaration alone', { kind: 'union' }, next],
  ['both displaced', union({ ...a, offset: 4 }), union(next)],
]) pair('origin', name, first, second, deny);
pair('origin', 'spelled zero', list(a), { ...b, offset: '0' }, ok('union', 4, [a, b]));
for (const [kind, wrap] of [['struct', struct], ['union', list]]) {
  const whole = { kind, sizeBytes: 8, alignBytes: 4 };
  pair('align', kind + ' excessive', whole, c, deny);
  pair('align', kind + ' excessive list', whole, wrap(c), deny);
  pair('align', kind + ' fits', whole, a, ok(kind, 8, [a]));
}

// 6: a matching type is insufficient when other explicit same-slot facts conflict.
pair('facts', 'name', a, field('pear', 0, 4), deny);
pair('facts', 'fieldName', { ...a, fieldName: 'apple' }, { ...a, fieldName: 'pear' }, deny);
pair('facts', 'units', { ...a, unit: 'g' }, { ...a, unit: 'kg' }, deny);
pair('facts', 'nested units', { ...a, format: { unit: 'g' } }, { ...a, format: { unit: 'kg' } }, deny);
pair('facts', 'width', a, { ...a, sizeBytes: 8 }, deny);
pair('facts', 'alignment', a, { ...a, alignBytes: 2 }, deny);
pair('facts', 'disjoint', a, next, ok('struct', 8, [a, next]));
pair('facts', 'one-sided additions', { ...a, format: { unit: 'kg' } },
  { ...a, offset: '0', sizeBytes: '4', format: { decimals: 2 } },
  { ...ok('struct', 4, [a]), extra: d => assert.deepEqual(d.members[0].format, { unit: 'kg', decimals: 2 }) });

// 7: nominal spellings, aliases and unrelated names must retain namespace evidence.
const fruit = { name: 'Apple', namespace: 'market' }, short = { name: 'A', namespace: 'market' };
for (const [name, first, second, conflict] of [
  ['matching', fruit, { name: 'Apple' }, false],
  ['different namespace', fruit, { ...fruit, namespace: 'tree' }, true],
  ['alias', { ...fruit, aliases: ['A'] }, short, false],
  ['alias different namespace', { ...fruit, aliases: ['A'] }, { ...short, namespace: 'tree' }, true],
  ['unrelated', fruit, short, true],
  ['string is not aliases', { ...fruit, aliases: 'AB' }, short, true],
  ['object is not aliases', { ...fruit, aliases: { code: 'A' } }, short, true],
  ['different flags', { ...fruit, stable: true }, { ...fruit, stable: false }, true],
  ['different nested facts', { ...fruit, variant: { rank: 1 } }, { ...fruit, variant: { rank: 2 } }, true],
]) pair('nominal', name, first, second, conflict ? deny : {}, 'nominal');

const checks = Object.values(groups).reduce((sum, group) => sum + group.checks, 0);
console.log(JSON.stringify({ checks, pass: checks - failures.length, groups, failures }, null, 2));
if (failures.length) process.exitCode = 1;
