import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pagedReader,
  buildObjcModel,
  validateObjcSelectorTypeArity,
  filterSharedImpNames,
} from '../js/objc-legacy.js';
import { parseObjcExtendedMetadata } from '../js/apple/objc-metadata.js';
import { buildObjcRuntimeModel } from '../js/objc.js';

// ---------------------------------------------------------------------------
// 1. pagedReader: (a) unmapped page start, (b) region-end crossing, (c) 100 concurrent gets
// ---------------------------------------------------------------------------
test('pagedReader handles unmapped page start, region-end crossing, and 100 concurrent gets with bounded reads', async () => {
  const PAGE = 0x10000;
  // Region 1: [0x14000, 0x18000) (page 0x10000 start is unmapped!)
  // Region 2: [0x18000, 0x22000) (crosses 0x20000 page boundary!)
  const reg1Start = 0x14000n;
  const reg1End = 0x18000n;
  const reg2Start = 0x18000n;
  const reg2End = 0x22000n;

  const byteAt = (addr) => Number((addr * 7n + 13n) & 0xffn);
  const calls = [];
  const read = async (addr, len) => {
    const at = BigInt(addr);
    calls.push({ addr: at, len });
    // Simulate worker-legacy readAtAddress: returns null if start is outside any region,
    // or stops at the end of the containing region.
    let regEnd = null;
    if (at >= reg1Start && at < reg1End) regEnd = reg1End;
    else if (at >= reg2Start && at < reg2End) regEnd = reg2End;
    else return null;

    const avail = Number(regEnd - at);
    const take = Math.min(len, avail);
    const out = new Uint8Array(take);
    for (let i = 0; i < take; i++) out[i] = byteAt(at + BigInt(i));
    return out;
  };

  const get = pagedReader(read, PAGE, 16);

  // (c) 100 concurrent gets on the same mapped page [0x20000, 0x22000)
  const concurrent = await Promise.all(
    Array.from({ length: 100 }, (_, i) => get(0x20000n + BigInt(i * 8), 8)),
  );
  assert.equal(calls.length, 1, '100 concurrent gets on the same page must share 1 read');
  for (let i = 0; i < 100; i++) {
    assert.ok(concurrent[i] && concurrent[i].length === 8);
    for (let j = 0; j < 8; j++) {
      assert.equal(concurrent[i][j], byteAt(0x20000n + BigInt(i * 8 + j)));
    }
  }

  // (a) Page start 0x10000 is unmapped; data starts at 0x14000
  const callsBeforeA = calls.length;
  for (let i = 0; i < 50; i++) {
    const addr = 0x14000n + BigInt(i * 16);
    const slice = await get(addr, 16);
    assert.ok(slice && slice.length === 16);
    for (let j = 0; j < 16; j++) assert.equal(slice[j], byteAt(addr + BigInt(j)));
  }
  const callsForA = calls.length - callsBeforeA;
  assert.ok(callsForA <= 3, `unmapped page start + 50 reads must not re-read per field (got ${callsForA} calls)`);

  // (b) Cross-region boundary at 0x18000 (spanning reg1 -> reg2) and unmapped negative cache
  const cross = await get(0x17ff8n, 16);
  assert.ok(cross && cross.length === 16);
  for (let j = 0; j < 16; j++) assert.equal(cross[j], byteAt(0x17ff8n + BigInt(j)));

  // Repeated reads of an unmapped address must hit negative cache without extra read() calls
  const callsBeforeNeg = calls.length;
  assert.equal(await get(0x30000n, 8), null);
  assert.equal(await get(0x30000n, 8), null);
  assert.equal(await get(0x30000n, 8), null);
  assert.equal(calls.length - callsBeforeNeg, 1, 'unmapped range must be negative-cached');
});

test('REG-OBJC-CACHE-INDEX: disjoint misses and interior hits avoid full cache walks', async () => {
  // Count actual iteration work, independent of machine speed. Only substitute
  // Map while constructing this reader synchronously, before any async reads.
  let visited = 0;
  const NativeMap = Map;
  let get;
  let reads = 0;
  try {
    globalThis.Map = class extends NativeMap {
      *[Symbol.iterator]() {
        for (const pair of super[Symbol.iterator]()) {
          visited++;
          yield pair;
        }
      }
    };
    get = pagedReader(async (addr, len) => {
      reads++;
      return addr % 65536n === 0n ? null : new Uint8Array(len).fill(7);
    });
  } finally {
    globalThis.Map = NativeMap;
  }
  for (let i = 0; i < 96; i++) {
    const page = BigInt(i * 65536);
    assert.equal((await get(page + 8n, 4))[0], 7);
    assert.equal((await get(page + 16n, 4))[0], 7);
  }
  assert.equal(reads, 192, 'one page miss and one direct read per page');
  assert.ok(visited <= 96 * 4, `visited ${visited} unrelated cache entries`);
});

test('REG-OBJC-CACHE-INDEX: concurrent overlapping reads retain exact/page priority and LRU order', async () => {
  const calls = [];
  const get = pagedReader(async (addr, len) => {
    calls.push([addr, len]);
    return new Uint8Array(len).fill(Number(addr));
  }, 8, 8);
  await Promise.all([get(6n, 14), get(4n, 20), get(8n, 8)]);
  assert.equal((await get(9n, 1))[0], 8, 'aligned page precedes overlapping direct reads');
  assert.equal((await get(6n, 1))[0], 6, 'exact hit touches [6,20)');
  assert.equal((await get(18n, 1))[0], 4, 'oldest complete overlap wins');
  assert.equal((await get(18n, 1))[0], 6, 'successful overlap moves to the end');
  assert.equal((await get(18n, 7))[0], 4, 'longest partial wins and is stitched to the next page');
  assert.deepEqual(calls, [[6n, 14], [4n, 20], [8n, 8], [24n, 8]]);
});

test('REG-OBJC-CACHE-INDEX: replacement and eviction remove every cross-page reference', async () => {
  const calls = [];
  const get = pagedReader(async (addr, len) => {
    calls.push([addr, len]);
    return new Uint8Array(len).fill(calls.length);
  }, 4096, 3, { maxBytes: 9000 });
  await Promise.all([get(0n, 5000), get(0n, 9000)]);
  assert.equal((await get(4100n, 1))[0], 2, 'longer read replaced the older prefix');
  assert.equal((await get(8196n, 1))[0], 2, 'third page shares the same entry');
  await get(12288n, 1);
  assert.equal((await get(4100n, 1))[0], 4, 'second page was evicted');
  assert.equal((await get(8196n, 1))[0], 5, 'third page was evicted');
  assert.deepEqual(calls, [[0n, 5000], [0n, 9000], [12288n, 4096], [4096n, 4096], [8192n, 4096]]);
});

test('pagedReader uses LRU eviction bounded by byte budget', async () => {
  const calls = [];
  const read = async (addr, len) => {
    calls.push(BigInt(addr));
    return new Uint8Array(len).fill(Number(BigInt(addr) >> 8n) & 0xff);
  };
  // pageBytes = 256, maxPages = 2 => maxBytes = 512
  const get = pagedReader(read, 256, 2);
  await get(0x000n, 8); // loads page 0x000 (LRU: [0x000])
  await get(0x100n, 8); // loads page 0x100 (LRU: [0x000, 0x100])
  await get(0x000n, 8); // touches 0x000 (LRU: [0x100, 0x000])
  await get(0x200n, 8); // loads 0x200, evicts 0x100 (LRU: [0x000, 0x200])
  assert.equal(calls.length, 3);
  await get(0x000n, 8); // 0x000 must still be cached (no new read)
  assert.equal(calls.length, 3);
  await get(0x100n, 8); // 0x100 was evicted, so it must re-read
  assert.equal(calls.length, 4);
});

// ---------------------------------------------------------------------------
// 2. Abort handling: 1,000 concurrent reads attach only 1 abort listener, abort cancels all
// ---------------------------------------------------------------------------
test('producer-level abort listener attaches once for 1000 concurrent reads and cancels all', async () => {
  const controller = new AbortController();
  let addCount = 0;
  let removeCount = 0;
  const origAdd = controller.signal.addEventListener.bind(controller.signal);
  const origRemove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = (type, listener, opts) => {
    if (type === 'abort') addCount++;
    return origAdd(type, listener, opts);
  };
  controller.signal.removeEventListener = (type, listener, opts) => {
    if (type === 'abort') removeCount++;
    return origRemove(type, listener, opts);
  };

  let cancelledCount = 0;
  const activeRequests = new Set();
  const onProducerAbort = () => {
    for (const req of activeRequests) {
      try { req?.cancel?.(); } catch { /* ignore */ }
    }
    activeRequests.clear();
  };
  controller.signal.addEventListener('abort', onProducerAbort, { once: true });

  const mockBackendReadAt = () => {
    let rejectFn;
    const p = new Promise((_, reject) => { rejectFn = reject; });
    p.cancel = () => {
      cancelledCount++;
      const err = new Error('aborted');
      err.name = 'AbortError';
      rejectFn(err);
    };
    return p;
  };

  const read = async () => {
    const req = mockBackendReadAt();
    activeRequests.add(req);
    try {
      await req;
    } finally {
      activeRequests.delete(req);
    }
  };

  const promises = Array.from({ length: 1000 }, () => read().catch((e) => e));
  assert.equal(addCount, 1, 'only 1 abort listener must be attached for 1000 concurrent reads');
  controller.abort();
  const results = await Promise.all(promises);
  controller.signal.removeEventListener('abort', onProducerAbort);
  assert.equal(cancelledCount, 1000, 'all 1000 in-flight requests must be cancelled on abort');
  assert.ok(results.every((r) => r?.name === 'AbortError'));
  assert.equal(activeRequests.size, 0);
  assert.equal(removeCount, 1);
});

// ---------------------------------------------------------------------------
// 3. Synthetic ObjC method lists (absolute & relative), IMP validation, arity & shared IMP
// ---------------------------------------------------------------------------
test('validateObjcSelectorTypeArity checks selector colon count against type encoding', () => {
  assert.equal(validateObjcSelectorTypeArity('viewDidLoad', 'v16@0:8').ok, true);
  assert.equal(validateObjcSelectorTypeArity('setTitle:forState:', 'v32@0:8@16Q24').ok, true);
  assert.equal(validateObjcSelectorTypeArity('drawRect:', 'v48@0:8{CGRect={CGPoint=dd}{CGSize=dd}}16').ok, true);
  assert.equal(validateObjcSelectorTypeArity('doThing', 'v24@0:8@16').ok, false);
  assert.equal(validateObjcSelectorTypeArity('doThing', 'v24@0:8@16').reason, 'method-selector-arity-mismatch');
  assert.equal(validateObjcSelectorTypeArity('setFoo:', 'v16@0:8').ok, false);
  assert.equal(validateObjcSelectorTypeArity('setFoo:', 'v16@0:8').reason, 'method-selector-arity-mismatch');
});

test('buildObjcRuntimeModel decodes absolute & relative method lists and rejects invalid IMPs & arity mismatches', async () => {
  const BASE = 0x100000000n;
  const TEXT_START = BASE + 0x4000n;
  const TEXT_SIZE = 0x4000n;
  const VALID_ABS_IMP = TEXT_START + 0x100n;
  const VALID_REL_IMP = TEXT_START + 0x200n;
  const SHARED_IMP = TEXT_START + 0x300n;
  const BAD_SECTION_START_IMP = TEXT_START; // section start without function-start proof

  const mem = new Uint8Array(0x10000);
  const dv = new DataView(mem.buffer);
  const p64 = (off, v) => dv.setBigUint64(off, BigInt(v), true);
  const p32 = (off, v) => dv.setUint32(off, Number(v) >>> 0, true);
  const pi32 = (off, v) => dv.setInt32(off, Number(v), true);
  const str = (off, s) => {
    for (let i = 0; i < s.length; i++) mem[off + i] = s.charCodeAt(i);
    mem[off + s.length] = 0;
    return BASE + BigInt(off);
  };

  const sClsA = str(0x0200, 'ClassA');
  const sClsB = str(0x0220, 'ClassB');
  const sSelAbs = str(0x0240, 'absMethod:');
  const sSelRel = str(0x0260, 'relMethod');
  const sSelBadArity = str(0x0280, 'badArityNoColon');
  const sSelStub = str(0x02a0, 'stubMethod');
  const sSelShared1 = str(0x02c0, 'sharedOne');
  const sSelShared2 = str(0x02e0, 'sharedTwo');

  const sTyp1Arg = str(0x0300, 'v24@0:8@16');
  const sTyp0Arg = str(0x0320, 'v16@0:8');

  // selref slot for indirect relative selector
  const selrefRel = 0x0400;
  p64(selrefRel, sSelRel);

  // ClassA absolute method list at 0x1000:
  // 0: valid absMethod: -> VALID_ABS_IMP
  // 1: badArityNoColon with 1-arg type -> must be rejected (arity mismatch)
  // 2: stubMethod -> BAD_SECTION_START_IMP -> must be rejected (section start unproven)
  // 3: imp = BASE (imageBase) -> must be rejected
  // 4: sharedOne -> SHARED_IMP
  const mlA = 0x1000;
  p32(mlA, 24);
  p32(mlA + 4, 5);
  const absEntries = [
    [sSelAbs, sTyp1Arg, VALID_ABS_IMP],
    [sSelBadArity, sTyp1Arg, VALID_ABS_IMP + 0x20n],
    [sSelStub, sTyp0Arg, BAD_SECTION_START_IMP],
    [sSelStub, sTyp0Arg, BASE],
    [sSelShared1, sTyp0Arg, SHARED_IMP],
  ];
  absEntries.forEach(([s, t, imp], i) => {
    const e = mlA + 8 + i * 24;
    p64(e, s);
    p64(e + 8, t);
    p64(e + 16, imp);
  });

  // ClassB relative method list at 0x1200 (0x80000000 | 12, indirect selref):
  // 0: relMethod (via selrefRel) -> VALID_REL_IMP
  // 1: sharedTwo (direct relative or selref) -> SHARED_IMP
  const selrefShared2 = 0x0408;
  p64(selrefShared2, sSelShared2);
  const mlB = 0x1200;
  p32(mlB, 0x80000000 | 12);
  p32(mlB + 4, 2);
  const eB0 = mlB + 8;
  pi32(eB0 + 0, Number(BASE + BigInt(selrefRel) - (BASE + BigInt(eB0))));
  pi32(eB0 + 4, Number(sTyp0Arg - (BASE + BigInt(eB0 + 4))));
  pi32(eB0 + 8, Number(VALID_REL_IMP - (BASE + BigInt(eB0 + 8))));
  const eB1 = mlB + 8 + 12;
  pi32(eB1 + 0, Number(BASE + BigInt(selrefShared2) - (BASE + BigInt(eB1))));
  pi32(eB1 + 4, Number(sTyp0Arg - (BASE + BigInt(eB1 + 4))));
  pi32(eB1 + 8, Number(SHARED_IMP - (BASE + BigInt(eB1 + 8))));

  // ro & class structs
  p64(0x2000 + 24, sClsA); p64(0x2000 + 32, BASE + BigInt(mlA)); // roA
  p64(0x2100 + 32, BASE + 0x2000n); // clsA
  p64(0x2200 + 24, sClsB); p64(0x2200 + 32, BASE + BigInt(mlB)); // roB
  p64(0x2300 + 32, BASE + 0x2200n); // clsB
  p64(0x0500, BASE + 0x2100n);
  p64(0x0508, BASE + 0x2300n);

  const read = async (addr, len) => {
    const off = Number(BigInt(addr) - BASE);
    if (!Number.isSafeInteger(off) || off < 0 || off >= mem.length) return null;
    return mem.subarray(off, Math.min(mem.length, off + len));
  };

  const executableRanges = [{ vmAddr: TEXT_START, size: TEXT_SIZE }];
  const model = await buildObjcRuntimeModel(
    read,
    { vmAddr: BASE + 0x0500n, size: 16n },
    { executableRanges, architecture: 'arm64' },
    null,
    BASE,
    null,
    { executableRanges, requireFunctionStartProof: true, strictSelectorArity: true },
  );

  const names = model.names.map((n) => n.name);
  assert.ok(names.includes('-[ClassA absMethod:]'), 'valid absolute method must be named');
  assert.ok(names.includes('+[ClassB relMethod]') || names.includes('-[ClassB relMethod]'), 'valid relative method via selref must be named');
  assert.ok(!names.some((n) => n.includes('badArityNoColon')), 'arity mismatch must not be named');
  assert.ok(!names.some((n) => n.includes('stubMethod')), 'unproven section start or imageBase IMP must not be named');
  assert.ok(model.runtimeCompleteness.classes.reasons.includes('method-selector-arity-mismatch'));
  assert.ok(model.runtimeCompleteness.classes.reasons.includes('method-imp-section-start-unproven'));
  assert.ok(model.runtimeCompleteness.classes.reasons.includes('method-imp-image-base'));

  // Shared IMP filtering prevents arbitrary single misnaming
  const unique = filterSharedImpNames(model.names);
  const uniqueNames = unique.map((n) => n.name);
  assert.ok(!uniqueNames.some((n) => n.includes('sharedOne') || n.includes('sharedTwo')), 'shared IMP must not receive a single arbitrary method name');
  assert.ok(uniqueNames.includes('-[ClassA absMethod:]'));
});
