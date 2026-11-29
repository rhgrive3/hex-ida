import test from 'node:test';
import assert from 'node:assert/strict';

import '../js/targets/architecture/riscv64/capstone-structured.js';
import { verifyProvenance } from '../tools/validation/semantic-v2/provenance.mjs';

test('R6-T03-1: verifyProvenance grounds cycle A <-> B with A -> R regardless of input order and sorts losses by code unit', () => {
  const root = { id: 'R', kind: 'root', origin: { instructionIds: ['insn-0'] } };
  const nodeA = { id: 'A', kind: 'ssa-phi', origin: { parentEntityIds: ['B', 'R'] } };
  const nodeB = { id: 'B', kind: 'ssa-phi', origin: { parentEntityIds: ['A'] } };

  const orderAB = verifyProvenance({ roots: [root], entities: [nodeA, nodeB] });
  assert.equal(orderAB.provenanceLossCount, 0, '[A, B] order must ground both A and B');

  const orderBA = verifyProvenance({ roots: [root], entities: [nodeB, nodeA] });
  assert.equal(orderBA.provenanceLossCount, 0, '[B, A] order must ground both A and B');

  // Ungrounded pure cycle still reports provenance loss
  const cycleX = { id: 'X', kind: 'ssa-phi', origin: { parentEntityIds: ['Y'] } };
  const cycleY = { id: 'Y', kind: 'ssa-phi', origin: { parentEntityIds: ['X'] } };
  const ungrounded = verifyProvenance({ roots: [root], entities: [cycleX, cycleY] });
  assert.equal(ungrounded.provenanceLossCount, 2);

  // Deterministic UTF-16 code-unit sort on losses (uppercase Z < lowercase a)
  const lossLower = { id: 'a-node', kind: 'k1', origin: { parentEntityIds: [] } };
  const lossUpper = { id: 'Z-node', kind: 'k1', origin: { parentEntityIds: [] } };
  const lossSameIdLower = { id: 'M-node', kind: 'a-kind', origin: { parentEntityIds: [] } };
  const lossSameIdUpper = { id: 'M-node', kind: 'Z-kind', origin: { parentEntityIds: [] } };
  const sorted = verifyProvenance({
    roots: [root],
    entities: [lossLower, lossSameIdLower, lossUpper, lossSameIdUpper],
  });
  assert.deepEqual(
    sorted.losses.map((l) => `${l.id}:${l.kind}`),
    ['M-node:Z-kind', 'M-node:a-kind', 'Z-node:k1', 'a-node:k1'],
    'losses must be sorted by UTF-16 code units (id, then kind)',
  );
});

test('R6-T09-1: riscv64 capstone-structured verifyVersion fails closed on _malloc OOM and frees only allocated pointers', () => {
  const { ABI, verifyVersion } = globalThis.HexRiscv64CapstoneStructured;

  // Case 1: first _malloc returns 0 -> throws, no cs_version/getValue, no _free(0)
  {
    const freed = [];
    let ccallCount = 0;
    let getValueCount = 0;
    const mockM = {
      _malloc: () => 0,
      _free: (ptr) => freed.push(ptr),
      ccall: () => { ccallCount += 1; return 0; },
      getValue: () => { getValueCount += 1; return 0; },
    };
    assert.throws(() => verifyVersion(mockM), /riscv64-capstone-version-alloc-failed/);
    assert.equal(ccallCount, 0);
    assert.equal(getValueCount, 0);
    assert.deepEqual(freed, [], 'must not call _free(0) when both allocations fail');
  }

  // Case 2: first _malloc succeeds (0x100), second returns 0 -> throws, frees ONLY 0x100
  {
    const freed = [];
    let allocCalls = 0;
    let ccallCount = 0;
    let getValueCount = 0;
    const mockM = {
      _malloc: () => (++allocCalls === 1 ? 0x100 : 0),
      _free: (ptr) => freed.push(ptr),
      ccall: () => { ccallCount += 1; return 0; },
      getValue: () => { getValueCount += 1; return 0; },
    };
    assert.throws(() => verifyVersion(mockM), /riscv64-capstone-version-alloc-failed/);
    assert.equal(ccallCount, 0);
    assert.equal(getValueCount, 0);
    assert.deepEqual(freed, [0x100], 'must free only the successfully allocated pointer');
  }

  // Case 3: both allocations succeed -> returns ABI version and frees both
  {
    const freed = [];
    let allocCalls = 0;
    const mem = new Map();
    const mockM = {
      _malloc: () => (++allocCalls === 1 ? 0x100 : 0x104),
      _free: (ptr) => freed.push(ptr),
      ccall: (_fn, _ret, _types, [majPtr, minPtr]) => {
        mem.set(majPtr, ABI.capstoneMajor);
        mem.set(minPtr, ABI.capstoneMinor);
        return 0;
      },
      getValue: (ptr) => mem.get(ptr),
    };
    const ver = verifyVersion(mockM);
    assert.deepEqual(ver, { major: ABI.capstoneMajor, minor: ABI.capstoneMinor });
    assert.deepEqual(freed, [0x100, 0x104]);
  }
});
