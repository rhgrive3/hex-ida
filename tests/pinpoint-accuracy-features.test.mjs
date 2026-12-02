import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const NEW_FEATURES = [
  'pinpoint-full',
  'pinpoint-partial-full',
  'pinpoint-exact-identity',
  'pinpoint-typeclass',
  'pinpoint-verdict',
  'pinpoint-cxx',
  'pinpoint-swift',
];

test('accuracy-base.mjs declares all 7 new §3.6 pinpoint features without removing legacy ones', () => {
  const src = fs.readFileSync(path.join(HERE, 'accuracy-base.mjs'), 'utf8');
  const ids = [...src.matchAll(/\bfeature\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(ids.includes('pinpoint'), 'legacy pinpoint feature must remain');
  assert.ok(ids.includes('pinpoint-partial'), 'legacy pinpoint-partial feature must remain');
  for (const id of NEW_FEATURES) {
    assert.ok(ids.includes(id), `accuracy-base.mjs must declare feature('${id}')`);
  }
  assert.equal(new Set(ids).size, ids.length, 'feature ids in accuracy-base.mjs must be unique');
});

test('accuracy-partitions.json pinpoint partitions cover legacy 2 + new 7 features without duplicates', () => {
  const partitions = JSON.parse(fs.readFileSync(path.join(HERE, 'accuracy-partitions.json'), 'utf8'));
  const pinpointFeatures = Object.entries(partitions)
    .filter(([k]) => k === 'pinpoint' || k.startsWith('pinpoint-'))
    .flatMap(([, list]) => list);
  assert.equal(new Set(pinpointFeatures).size, pinpointFeatures.length, 'pinpoint partition features must be disjoint');
  assert.deepEqual(
    [...pinpointFeatures].sort(),
    ['pinpoint', 'pinpoint-partial', ...NEW_FEATURES].sort(),
  );
});

test('accuracy-gate.mjs preserves BattleCats/TsumTsum 1.0 floors and adds new floors + YWP pinpoint gates', () => {
  const src = fs.readFileSync(path.join(HERE, 'accuracy-gate.mjs'), 'utf8');
  const bcBlock = src.slice(src.indexOf("name: 'BattleCats'"), src.indexOf("name: 'YWP'"));
  const ywpBlock = src.slice(src.indexOf("name: 'YWP'"), src.indexOf("name: 'TsumTsum'"));
  const tsumBlock = src.slice(src.indexOf("name: 'TsumTsum'"));

  for (const [name, block] of [['BattleCats', bcBlock], ['TsumTsum', tsumBlock]]) {
    assert.match(block, /\bpinpoint:\s*1\b/, `${name} legacy pinpoint floor must stay 1`);
    assert.match(block, /'pinpoint-partial':\s*1\b/, `${name} legacy pinpoint-partial floor must stay 1`);
    for (const id of ['pinpoint-full', 'pinpoint-partial-full', 'pinpoint-exact-identity', 'pinpoint-typeclass', 'pinpoint-verdict']) {
      assert.ok(block.includes(`'${id}':`), `${name} must gate ${id}`);
    }
  }
  for (const id of NEW_FEATURES) {
    assert.ok(ywpBlock.includes(`'${id}':`), `YWP must gate ${id}`);
  }
});
