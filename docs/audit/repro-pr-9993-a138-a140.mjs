// A138/A139/A140. In-memory record ranges only. Run from repo root, or pass a local fixture root.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = name => import(pathToFileURL(resolve(process.argv[2] ?? '.', 'js/analysis/types/core', name)));
const { GlobalTypeMap } = await load('global-type-map.js');
const { TYPE_CONFIDENCE } = await load('safe-type-promote.js');
const confidence = TYPE_CONFIDENCE.USER_PINNED;
const map = new GlobalTypeMap();
const records = new Map();
const base = 0x20000000000001n;
let count = 0;
function set(start, size, arrayLen, stride) {
  const va = base + BigInt(start);
  const spec = { byteSize:size, arrayLen, elementStride:stride, confidence, shiftDelta:start - 25 };
  assert.equal(map.set(va, spec).ok, true);
  records.set(start, {size, arrayLen, stride});
}
function oracle() {
  const rests = GlobalTypeMap.fromNotesTypes(JSON.parse(JSON.stringify(map.toNotesTypes())));
  assert.deepEqual(rests.toNotesTypes(), map.toNotesTypes());
  for (let x = -1; x <= 128; ++x) {
    let nearest = -1;
    for (const [start, {size}] of records) {
      if (start <= x && x < start + size && start > nearest) nearest = start;
    }
    const target = base + BigInt(x);
    for (const candidate of [map, rests]) {
      const hit = candidate.queryAddress(target);
      const delta = x % 7 - 3;
      const shifted = candidate.queryShifted(target + BigInt(delta), delta);
      count += 1;
      if (nearest < 0) {
        assert.equal(hit, null);
        assert.equal(shifted, null);
        continue;
      }
      const {arrayLen, stride} = records.get(nearest);
      const offset = x - nearest;
      const owner = base + BigInt(nearest);
      assert.equal(hit.baseVa, owner);
      assert.equal(hit.offset, offset);
      const isArray = offset < stride * arrayLen;
      assert.equal(hit.isArray, isArray);
      assert.equal(hit.arrayIndex, isArray ? Math.floor(offset / stride) : null);
      assert.equal(hit.elementOffset, isArray ? offset % stride : offset);
      assert.equal(shifted.baseVa, owner);
      assert.equal(shifted.adjustedVa, target);
      assert.equal(shifted.memberOffset, offset + delta);
      assert.equal(candidate.addXref(target, x), candidate.get(owner));
      assert.equal(candidate.size, records.size);
    }
  }
  for (const [start, {size, arrayLen, stride}] of records) {
    const va = base + BigInt(start);
    for (let i = -1; i <= arrayLen; ++i) {
      const expected = 0 <= i && i < arrayLen && i * stride < size ? va + BigInt(i * stride) : null;
      assert.equal(map.queryArrayElement(va, i)?.elementVa ?? null, expected);
    }
  }
}
for (const args of [[0, 114, 8, 4], [8, 70, 4, 5], [13, 3, 2, 4], [25, 8, 0, 8], [16, 6, 3, 2]]) {
  set(...args);
  oracle();
}
let state = 19;
const rand = k => (state = Math.imul(1664525, state) + 1013904223 >>> 0) % k;
for (let i = 0; i < 128; ++i) {
  const start = rand(64);
  const va = base + BigInt(start);
  const record = records.get(start);
  if (record && i % 5 === 0) {
    assert.equal(map.delete(va), true);
    records.delete(start);
  } else if (record && i % 3 === 0) {
    assert.ok(map.set(va, { name: 'renamed-' + i, confidence }).ok);
  } else if (record && record.arrayLen && i % 3 === 1) {
    const size = 1 + rand(49);
    assert.ok(map.set(va, {byteSize:size, confidence}).ok);
    record.size = size;
  } else {
    set(start, 1 + rand(44), rand(7), 1 + rand(8));
  }
  oracle();
}
const edge = new GlobalTypeMap();
const size = Number.MAX_SAFE_INTEGER;
assert.ok(edge.set(base, {arrayLen:size, elementStride:1, confidence, shiftDelta:-15}).ok);
assert.equal(edge.queryAddress(base + BigInt(size - 1)).arrayIndex, size - 1);
assert.equal(edge.queryAddress(base + BigInt(size)), null);
assert.equal(edge.queryShifted(base + BigInt(size) + 1n, 2), null);
assert.equal(edge.queryShifted(base + 1n, Infinity), null);
assert.equal(edge.queryShifted(base + 1n, -Infinity), null);
assert.equal(edge.queryShifted('bad', 0), null);
assert.equal(edge.set(base, {arrayLen:size, elementStride:2, confidence}).reason, 'invalid_size');
assert.equal(edge.set(base, {name:'weaker'}).reason, 'user_pinned_protected');
assert.equal(edge.get(base).shiftDelta, -15);
const restore = GlobalTypeMap.fromNotesTypes({...edge.toNotesTypes(),'data:-1':{},'data:other':{},'data:':{},'data:99':null,'data:100':42,other:{}});
assert.equal(restore.size, 1);
assert.equal(restore.get(base).shiftDelta, -15);
assert.equal(edge.set(0, {arrayLen:2, elementStride:Infinity}).entry.elementStride, 1);
assert.equal(edge.set(7, {arrayLen:2}).entry.elementStride, 8);
console.log('A138–140:',count,'query+shift pairs (live and notes) and dimension/ownership controls passed');
