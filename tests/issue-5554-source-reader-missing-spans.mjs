import test from 'node:test';
import assert from 'node:assert/strict';

import { SparseByteBuffer, parseSourceRanges } from '../js/binary/source-reader.js';

// #5554: SourceRangeMissingError reports offset..(offset+length) spanning to
// the END of the parser's requested range even when that range's tail is
// already cached. The reader used to keep reading from the error offset and
// re-fetched the already-cached tail against the cache budget, throwing
// ByteSourceLimitError although every required byte was in the cache.

test('#5554 missingSpans reports only the genuinely uncached subranges', () => {
  const buffer = new SparseByteBuffer(100n);
  buffer.add(50n, new Uint8Array(50).fill(0xcd));
  assert.deepEqual(buffer.missingSpans(0n, 100n), [{ start: 0n, end: 50n }],
    'the cached tail [50,100) must not appear as missing');
  assert.deepEqual(buffer.missingSpans(0n, 100n).length, 1);
});

test('#5554 a chunk beyond the requested range must not duplicate the tail gap', () => {
  // Reviewer counterexample: cached chunk [20,30) lies entirely after the
  // requested range [0,10). The tail gap must be returned exactly once.
  const buffer = new SparseByteBuffer(30n);
  buffer.add(20n, new Uint8Array(10));
  assert.deepEqual(buffer.missingSpans(0n, 10n), [{ start: 0n, end: 10n }]);
  assert.deepEqual(buffer.missingSpans(0n, 30n), [{ start: 0n, end: 20n }]);
  assert.deepEqual(buffer.missingSpans(25n, 30n), [], 'fully covered range');
});

test('#5554 multiple cached chunks yield every gap exactly once, in order', () => {
  const buffer = new SparseByteBuffer(100n);
  buffer.add(10n, new Uint8Array(10));
  buffer.add(50n, new Uint8Array(20));
  assert.deepEqual(buffer.missingSpans(0n, 100n), [
    { start: 0n, end: 10n },
    { start: 20n, end: 50n },
    { start: 70n, end: 100n },
  ]);
});

test('#5554 a duplicate span fetch still fails closed at a real budget exhaustion', async () => {
  // The budget itself stays authoritative: once the cache is at its limit
  // and the parser still needs MORE bytes, the limit error must fire.
  const SIZE = 60n;
  const source = {
    size: SIZE,
    maxReadLength: 64,
    async readExactly(offset, length) {
      return new Uint8Array(Number(length)).fill(0xab);
    },
  };
  const parser = (sparse) => {
    const data = sparse.subarray(0n, SIZE);
    return { data, metadata: {}, attachSource() {} };
  };
  await assert.rejects(
    parseSourceRanges(source, parser, {}, {
      pageSize: 50,
      maxPageSize: 50,
      maxCachedBytes: 10, // too small for the 60 bytes the parser needs
    }),
    (error) => error.name === 'ByteSourceLimitError',
    'a genuinely unsatisfiable budget must still fail closed',
  );
});

test('#5554 a satisfied parser restart does not consume reads', async () => {
  const SIZE = 100n;
  let reads = 0;
  const source = {
    size: SIZE,
    maxReadLength: 64,
    async readExactly(offset, length) {
      reads += 1;
      return new Uint8Array(Number(length)).fill(0xab);
    },
  };
  const parser = (sparse) => {
    const data = sparse.subarray(0n, SIZE);
    return { data, metadata: {}, attachSource() {} };
  };
  // Tail pre-cached + exact budget: the old code re-read the cached tail and
  // threw; the fix must neither throw nor spend a second read.
  const image = await parseSourceRanges(source, parser, {}, {
    pageSize: 50,
    maxPageSize: 50,
    maxCachedBytes: 100,
    initial: [{ offset: 50n, bytes: new Uint8Array(50).fill(0xcd) }],
  });
  assert.equal(image.data.length, 100);
  assert.equal(reads, 1, 'no redundant fetch for the cached tail');
  assert.equal(image.metadata.sourceReads.requests, 1);
});

test('#5554 a fully cached range has no missing spans', () => {
  const buffer = new SparseByteBuffer(10n);
  buffer.add(0n, new Uint8Array(10));
  assert.deepEqual(buffer.missingSpans(0n, 10n), []);
});

test('#5554 a fully-cached-tail budget does not trigger a spurious limit error', async () => {
  const SIZE = 100n;
  let reads = 0;
  const source = {
    size: SIZE,
    maxReadLength: 64,
    async readExactly(offset, length) {
      reads += 1;
      const bytes = new Uint8Array(Number(length));
      bytes.fill(0xab);
      return bytes;
    },
  };
  const parser = (sparse) => {
    const data = sparse.subarray(0n, SIZE);
    return { data, metadata: {}, attachSource() {} };
  };
  // The tail [50,100) is pre-cached; the budget (100) is exactly consumed
  // after the first gap [0,50) is filled. The old loop then tried to re-read
  // the cached tail and threw ByteSourceLimitError.
  const image = await parseSourceRanges(source, parser, {}, {
    pageSize: 50,
    maxPageSize: 50,
    maxCachedBytes: 100,
    initial: [{ offset: 50n, bytes: new Uint8Array(50).fill(0xcd) }],
  });
  assert.equal(image.data.length, 100);
  assert.equal(reads, 1, 'only the genuinely missing gap may be fetched');
});

test('#5554 multiple gaps are fetched once each and merge into one buffer', async () => {
  const SIZE = 120n;
  const fetched = [];
  const source = {
    size: SIZE,
    maxReadLength: 64,
    async readExactly(offset, length) {
      fetched.push([offset, Number(length)]);
      return new Uint8Array(Number(length)).fill(0xab);
    },
  };
  const parser = (sparse) => {
    const data = sparse.subarray(0n, SIZE);
    return { data, metadata: {}, attachSource() {} };
  };
  // Pre-cache two islands so the parser sees three gaps: [0,20), [40,60), [80,120).
  const image = await parseSourceRanges(source, parser, {}, {
    pageSize: 20,
    maxPageSize: 20,
    maxCachedBytes: 120,
    initial: [
      { offset: 20n, bytes: new Uint8Array(20).fill(0xcd) },
      { offset: 60n, bytes: new Uint8Array(20).fill(0xcd) },
    ],
  });
  assert.equal(image.data.length, 120);
  // Every fetched byte must land in a genuinely missing span: no fetch may
  // overlap the pre-cached islands.
  for (const [offset, length] of fetched) {
    const start = BigInt(offset);
    const end = start + BigInt(length);
    const overlaps = (island) => start < island[1] && island[0] < end;
    assert.ok(!overlaps([20n, 40n]) && !overlaps([60n, 80n]),
      `fetch [${start},${end}) must not overlap a cached island`);
  }
  const fetchedBytes = fetched.reduce((sum, [, length]) => sum + length, 0);
  assert.equal(fetchedBytes, 80, 'exactly the 80 missing bytes are fetched');
});

test('#5554 byte-level read tracking still charges real fetches', async () => {
  const SIZE = 120n;
  let reads = 0;
  const source = {
    size: SIZE,
    maxReadLength: 64,
    async readExactly(offset, length) {
      reads += 1;
      return new Uint8Array(Number(length)).fill(0xab);
    },
  };
  const parser = (sparse) => {
    const data = sparse.subarray(0n, SIZE);
    return { data, metadata: {}, attachSource() {} };
  };
  const image = await parseSourceRanges(source, parser, {}, {
    pageSize: 50,
    maxPageSize: 50,
    maxCachedBytes: 120,
  });
  assert.equal(image.data.length, 120);
  assert.ok(reads >= 3, 'uncached data is still fetched');
  assert.equal(image.metadata.sourceReads.requests, reads,
    'read accounting covers every real fetch');
});

for (const [length, maxReads] of [[16n, 4096], [8n, 2]]) test('REG-T3-HINT-PREFIX: a transient failure at 22 still fills [20,26) before the second pass with ' + maxReads + ' reads', async () => {
  const bytes = Uint8Array.from({ length:64 }, (_, i) => i);
  for (const prefetch of [false, true]) {
    let failed = false;
    const source = { size:64n, maxReadLength:4, async readExactly(offset,n) {
      if (offset === 22n && !failed) {
        failed = true;
        throw new Error('transient read at 22');
      }
      return bytes.slice(Number(offset), Number(offset)+n);
    } };
    const image = await parseSourceRanges(source, sparse => {
      sparse.prefetchRange?.(18n,length);
      return { data:sparse.subarray(20n,26n), metadata:{}, attachSource() {} };
    }, {}, { pageSize:4, maxParserPasses:2, maxReads, prefetch });
    assert.deepEqual(image.data, bytes.slice(20,26));
    assert.equal(image.metadata.sourceReads.parserPasses, 2);
  }
});

test('REG-T3-HINT-ALLOWANCE: a covering hint leaves a read for the next required range', async () => {
  const reads = [];
  const source = { size:64n, maxReadLength:4, async readExactly(offset,n) {
    reads.push(offset);
    return new Uint8Array(n).fill(Number(offset));
  } };
  const image = await parseSourceRanges(source, sparse => {
    sparse.prefetchRange?.(18n,16n);
    sparse.subarray(20n,26n);
    return { data:sparse.subarray(48n,52n), metadata:{}, attachSource() {} };
  }, {}, { pageSize:4, maxReads:4, maxParserPasses:3 });
  assert.deepEqual(image.data, new Uint8Array(4).fill(48));
  assert.deepEqual(reads, [18n,22n,48n]);
});

test('REG-T3-READ-RESERVE: three reads must cover [20,26) and [48,52) even if a hint at 22 fails', async () => {
  const bytes = Uint8Array.from({ length:64 }, (_, i) => i);
  const reads = [];
  const source = { size:64n, maxReadLength:4, async readExactly(offset,n) {
    reads.push(offset);
    if (offset === 22n && reads.filter(off => off === 22n).length === 1) throw new Error('transient');
    return bytes.slice(Number(offset), Number(offset)+n);
  } };
  const image = await parseSourceRanges(source, sparse => {
    sparse.prefetchRange?.(18n,16n);
    return { first:sparse.subarray(20n,26n), next:sparse.subarray(48n,52n), metadata:{}, attachSource() {} };
  }, {}, { pageSize:4, maxReads:3, maxParserPasses:3 });
  assert.deepEqual(image.first, bytes.slice(20,26));
  assert.deepEqual(image.next, bytes.slice(48,52));
  assert.deepEqual(reads, [20n,24n,48n]);
});

test('REG-T3-ALIGNED-HINT: an aligned 8-byte hint cannot displace the required read at 56', async () => {
  const bytes = Uint8Array.from({ length:64 }, (_,i) => i);
  for (const prefetch of [false,true]) {
    const reads = [];
    const source = { size:64n, maxReadLength:8, async readExactly(offset,n) {
      reads.push([Number(offset),n]);
      if (offset === 20n && n === 8) throw new Error('unsupported wide read');
      return bytes.slice(Number(offset),Number(offset)+n);
    } };
    const image = await parseSourceRanges(source, sparse => {
      sparse.prefetchRange?.(20n,8n);
      const data = [20n,48n,56n].map(off => sparse.subarray(off,off+4n));
      return { data, metadata:{}, attachSource() {} };
    }, {}, { pageSize:4, maxPageSize:8, maxReads:3, maxParserPasses:4, prefetch });
    assert.deepEqual(image.data, [20,48,56].map(off => bytes.slice(off,off+4)));
    assert.deepEqual(reads, [[20,4],[48,4],[56,4]]);
  }
});

test('REG-T3-BATCH-RESERVE: a widened batch cannot spend the reads reserved for 48 and 56', async () => {
  for (const start of [18n,20n]) {
    const reads = [];
    const source = { size:64n, maxReadLength:8, async readExactly(offset,n) {
      reads.push([Number(offset),n]);
      if (n === 8) throw new Error('unsupported batch');
      return new Uint8Array(n).fill(Number(offset));
    } };
    const image = await parseSourceRanges(source, sparse => {
      sparse.prefetchRange?.(start,8n,2,1);
      const data = [20n,48n,56n].map(off => sparse.subarray(off,off+4n)[0]);
      return { data, metadata:{}, attachSource() {} };
    }, {}, { pageSize:4, maxPageSize:8, maxReads:3, maxParserPasses:4 });
    assert.deepEqual(image.data, [20,48,56]);
    assert.deepEqual(reads, [[20,4],[48,4],[56,4]]);
  }
});
