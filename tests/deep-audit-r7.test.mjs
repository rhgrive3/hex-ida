import test from 'node:test';
import assert from 'node:assert/strict';

import { probeWasm } from '../js/managed/wasm/parser-core.js';
import '../js/targets/architecture/x86_64/capstone-structured.js';

test('R7-T03-1: probeWasm decodes 32-bit version field as unsigned (uint32) and keeps version 1 valid', () => {
  const vMax = probeWasm(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0xff, 0xff, 0xff, 0xff]));
  assert.equal(vMax.supported, false);
  assert.equal(vMax.reason, 'unsupported-version');
  assert.equal(vMax.formatVersion, '4294967295');

  const vHighBit = probeWasm(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x00, 0x00, 0x00, 0x80]));
  assert.equal(vHighBit.supported, false);
  assert.equal(vHighBit.reason, 'unsupported-version');
  assert.equal(vHighBit.formatVersion, '2147483648');

  const v1 = probeWasm(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  assert.equal(v1.supported, true);
  assert.equal(v1.formatVersion, '1');
});

test('R7-T05-1: x86_64 capstone-structured verifyVersion fails closed on _malloc OOM and frees only allocated pointers', () => {
  const { ABI, verifyVersion } = globalThis.HexX86CapstoneStructured;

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
    assert.throws(() => verifyVersion(mockM), /x86-capstone-version-alloc-failed/);
    assert.equal(ccallCount, 0);
    assert.equal(getValueCount, 0);
    assert.deepEqual(freed, [], 'must not call _free(0) when both allocations fail');
  }

  // Case 2: first _malloc succeeds (0x200), second returns 0 -> throws, frees ONLY 0x200
  {
    const freed = [];
    let allocCalls = 0;
    let ccallCount = 0;
    let getValueCount = 0;
    const mockM = {
      _malloc: () => (++allocCalls === 1 ? 0x200 : 0),
      _free: (ptr) => freed.push(ptr),
      ccall: () => { ccallCount += 1; return 0; },
      getValue: () => { getValueCount += 1; return 0; },
    };
    assert.throws(() => verifyVersion(mockM), /x86-capstone-version-alloc-failed/);
    assert.equal(ccallCount, 0);
    assert.equal(getValueCount, 0);
    assert.deepEqual(freed, [0x200], 'must free only the successfully allocated pointer');
  }

  // Case 3: both succeed -> returns ABI version and frees both
  {
    const freed = [];
    let allocCalls = 0;
    const mem = new Map();
    const mockM = {
      _malloc: () => (++allocCalls === 1 ? 0x200 : 0x204),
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
    assert.deepEqual(freed, [0x200, 0x204]);
  }
});
