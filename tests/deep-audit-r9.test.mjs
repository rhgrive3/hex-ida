import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveStrippedCxxRtti } from '../js/analysis/cxx/stripped-rtti-resolver.js';
import { scanSourceStrings } from '../js/bytesource/strings.js';
import { MemoryByteSource } from '../js/binary/source.js';
import { IndexedDbTilStorage } from '../js/analysis/types/core/til-storage.js';

function writeCString(buf, off, str) {
  for (let i = 0; i < str.length; i++) buf[off + i] = str.charCodeAt(i);
  buf[off + str.length] = 0;
}

function encodeChainedOffset64(va, imageBase) {
  return (va - imageBase) & 0xfffffffffn;
}

function encodeChainedBind64(ordinal) {
  return (1n << 63n) | (BigInt(ordinal) & 0xffffffn);
}

describe('R9-T04-1: stripped-rtti-resolver cyclic inheritance dominator check', () => {
  function runCycleWithUnrelatedTest(encoding) {
    const imageBase = 0x100000000n;
    const textLo = 0x100001000n;
    const textHi = 0x100010000n;
    const cstrVa = 0x100020000n;
    const constVa = 0x100030000n;

    const bytes = new Uint8Array(0x4000);
    const dv = new DataView(bytes.buffer);
    const cstrOff = 0x0000;
    const constOff = 0x1000;

    writeCString(bytes, cstrOff + 0x00, '1A');
    writeCString(bytes, cstrOff + 0x10, '1B');
    writeCString(bytes, cstrOff + 0x20, '1C');
    writeCString(bytes, cstrOff + 0x30, '4Base');
    writeCString(bytes, cstrOff + 0x40, '7Derived');

    const tiAVa = constVa + 0x000n;
    const tiBVa = constVa + 0x040n;
    const tiCVa = constVa + 0x080n;
    const tiBaseVa = constVa + 0x0c0n;
    const tiDerivedVa = constVa + 0x100n;

    const encPtr = (va) => (encoding === 'chained_offset' ? encodeChainedOffset64(va, imageBase) : va);
    const encVptrSi = encoding === 'chained_offset' ? encodeChainedBind64(2) : 0x100040010n;
    const encVptrClass = encoding === 'chained_offset' ? encodeChainedBind64(1) : 0x100040000n;

    // A -> B (cycle)
    dv.setBigUint64(constOff + 0x000, encVptrSi, true);
    dv.setBigUint64(constOff + 0x008, encPtr(cstrVa + 0x00n), true);
    dv.setBigUint64(constOff + 0x010, encPtr(tiBVa), true);

    // B -> A (cycle)
    dv.setBigUint64(constOff + 0x040, encVptrSi, true);
    dv.setBigUint64(constOff + 0x048, encPtr(cstrVa + 0x10n), true);
    dv.setBigUint64(constOff + 0x050, encPtr(tiAVa), true);

    // C (unrelated root class)
    dv.setBigUint64(constOff + 0x080, encVptrClass, true);
    dv.setBigUint64(constOff + 0x088, encPtr(cstrVa + 0x20n), true);

    // Normal hierarchy: Derived -> Base
    dv.setBigUint64(constOff + 0x0c0, encVptrClass, true);
    dv.setBigUint64(constOff + 0x0c8, encPtr(cstrVa + 0x30n), true);

    dv.setBigUint64(constOff + 0x100, encVptrSi, true);
    dv.setBigUint64(constOff + 0x108, encPtr(cstrVa + 0x40n), true);
    dv.setBigUint64(constOff + 0x110, encPtr(tiBaseVa), true);

    const fnSharedWithCycle = 0x100002000n;
    const fnNormalInherited = 0x100002040n;

    const vtAOff = 0x200;
    const vtBOff = 0x220;
    const vtCOff = 0x240;
    const vtBaseOff = 0x260;
    const vtDerivedOff = 0x280;

    dv.setBigUint64(constOff + vtAOff, encPtr(fnSharedWithCycle), true);
    dv.setBigUint64(constOff + vtBOff, encPtr(fnSharedWithCycle), true);
    dv.setBigUint64(constOff + vtCOff, encPtr(fnSharedWithCycle), true);
    dv.setBigUint64(constOff + vtBaseOff, encPtr(fnNormalInherited), true);
    dv.setBigUint64(constOff + vtDerivedOff, encPtr(fnNormalInherited), true);

    const image = {
      bytes,
      imageBase,
      sections: [
        { name: '__cstring', segname: '__TEXT', addr: cstrVa, size: 0x1000, offset: cstrOff, fileSize: 0x1000 },
        { name: '__const', segname: '__DATA_CONST', addr: constVa, size: 0x2000, offset: constOff, fileSize: 0x2000 },
      ],
    };

    const res = resolveStrippedCxxRtti({
      vtables: [
        { vtableOff: vtAOff, va: constVa + BigInt(vtAOff), entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiAVa, encoding },
        { vtableOff: vtBOff, va: constVa + BigInt(vtBOff), entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiBVa, encoding },
        { vtableOff: vtCOff, va: constVa + BigInt(vtCOff), entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiCVa, encoding },
        { vtableOff: vtBaseOff, va: constVa + BigInt(vtBaseOff), entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiBaseVa, encoding },
        { vtableOff: vtDerivedOff, va: constVa + BigInt(vtDerivedOff), entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiDerivedVa, encoding },
      ],
      image,
      imageBase,
      textLo,
      textHi,
      pointerFormat: 6,
    });

    const cycleLink = res.byFunction.get(fnSharedWithCycle);
    assert.ok(cycleLink, `expected function link for ${encoding}`);
    assert.equal(cycleLink.isShared, true, `${encoding}: function shared across cyclic {A,B} + unrelated C must be shared`);
    assert.equal(cycleLink.primaryOwner, null, `${encoding}: must not falsely assign primaryOwner to unrelated C`);
    assert.deepEqual(cycleLink.sharedOwners, ['A', 'B', 'C']);

    const normalLink = res.byFunction.get(fnNormalInherited);
    assert.ok(normalLink, `expected normal inherited link for ${encoding}`);
    assert.equal(normalLink.isShared, false, `${encoding}: normal Base <- Derived inheritance must still resolve to Base`);
    assert.equal(normalLink.primaryOwner, 'Base');
  }

  it('marks function shared across cyclic {A->B->A} and unrelated C as isShared:true on chained_offset fast path', () => {
    runCycleWithUnrelatedTest('chained_offset');
  });

  it('marks function shared across cyclic {A->B->A} and unrelated C as isShared:true on absolute slow path', () => {
    runCycleWithUnrelatedTest('absolute');
  });
});

describe('R9-T06-1: scanUtf16Parity1FromEvenLE trailing surrogate pair handling', () => {
  function buildImage(bytes) {
    return {
      bytes,
      format: 'raw',
      endian: 'little',
      fileSize: BigInt(bytes.length),
      size: BigInt(bytes.length),
      sections: [],
      segments: [],
      offsetToAddress(offset) { return offset; },
    };
  }

  it('extracts trailing UTF-16LE surrogate pair at parity 1 on even byteOffset odd-length buffer', async () => {
    // Prefix byte 0x00 at offset 0, then UTF-16LE "ABCD😀" (12 bytes) at offsets 1..12 -> total len = 13 (odd).
    const payload = new Uint8Array([
      0x00,
      0x41, 0x00, // A
      0x42, 0x00, // B
      0x43, 0x00, // C
      0x44, 0x00, // D
      0x3d, 0xd8, // high surrogate 0xD83D
      0x00, 0xde, // low surrogate 0xDE00 -> 😀 (U+1F600)
    ]);
    assert.equal(payload.byteOffset % 2, 0, 'even byteOffset triggers scanUtf16Parity1FromEvenLE');
    assert.equal(payload.length, 13);

    const evenRes = await scanSourceStrings(buildImage(payload), new MemoryByteSource(payload), {
      utf8: false,
      utf16: true,
      utf16le: true,
      utf16be: false,
      minLength: 4,
    });

    // Compare against odd byteOffset view (which uses scanUtf16ParityGeneric).
    const padded = new Uint8Array(payload.length + 1);
    padded.set(payload, 1);
    const oddSlice = padded.subarray(1);
    assert.equal(oddSlice.byteOffset % 2, 1, 'odd byteOffset triggers scanUtf16ParityGeneric');
    const oddRes = await scanSourceStrings(buildImage(oddSlice), new MemoryByteSource(oddSlice), {
      utf8: false,
      utf16: true,
      utf16le: true,
      utf16be: false,
      minLength: 4,
    });

    const evenUtf16 = evenRes.results.filter((r) => r.encoding === 'utf16le');
    const oddUtf16 = oddRes.results.filter((r) => r.encoding === 'utf16le');
    assert.equal(evenUtf16.length, 1);
    assert.equal(evenUtf16[0].text, 'ABCD😀');
    assert.equal(evenUtf16[0].byteLength, 12);
    assert.equal(evenUtf16[0].fileOffset, 1n);
    assert.deepEqual(evenUtf16, oddUtf16);
  });

  it('stops cleanly without advancing on an unpaired trailing surrogate at parity 1', async () => {
    // Prefix 0x00, "ABCD", then high surrogate 0xD83D followed by non-surrogate 'E' (0x0045).
    const payload = new Uint8Array([
      0x00,
      0x41, 0x00,
      0x42, 0x00,
      0x43, 0x00,
      0x44, 0x00,
      0x3d, 0xd8,
      0x45, 0x00,
    ]);
    const res = await scanSourceStrings(buildImage(payload), new MemoryByteSource(payload), {
      utf8: false,
      utf16: true,
      utf16le: true,
      utf16be: false,
      minLength: 4,
    });
    const utf16 = res.results.filter((r) => r.encoding === 'utf16le');
    assert.equal(utf16.length, 1);
    assert.equal(utf16[0].text, 'ABCD');
    assert.equal(utf16[0].byteLength, 8);
    assert.equal(utf16[0].fileOffset, 1n);
  });
});

describe('R9-T08-1: IndexedDbTilStorage._open() retry safety after synchronous open() throw', () => {
  it('does not poison _dbPromise when indexedDB.open throws synchronously and succeeds on retry', async () => {
    let openCalls = 0;
    const fakeDb = { name: 'hex-til-cache-v1', objectStoreNames: { contains: () => true } };
    const fakeIdb = {
      open() {
        openCalls += 1;
        if (openCalls === 1) {
          throw new Error('transient synchronous IDB open failure');
        }
        const req = {
          result: fakeDb,
          error: null,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };

    const storage = new IndexedDbTilStorage({ indexedDBImpl: fakeIdb });

    await assert.rejects(
      () => storage._open(),
      /transient synchronous IDB open failure/,
    );
    assert.equal(storage._dbPromise, null, '_dbPromise must remain null after synchronous throw');

    const db = await storage._open();
    assert.strictEqual(db, fakeDb, 'second _open() attempt must succeed');
    assert.equal(openCalls, 2);
  });
});
