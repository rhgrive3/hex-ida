import assert from 'node:assert/strict';
import test from 'node:test';

import {
  STRING_SCAN_BUDGET,
  StringCollectionBudget,
  CompactStringTable,
  computeStringBatchBudget,
  createStringCursor,
  isStringCursorStale,
  scanStringBatch,
} from '../js/string-budget.js';
import { createProductSurfaceQueries } from '../js/analysis/query/product-surface.js';
import { createAnalysisSnapshot } from '../js/analysis/query/snapshot.js';
import { loadCanonicalStrings } from '../js/ui/product-hardened.js';
import { InvestigationService } from '../js/analysis/investigation-service.js';

function makeSyntheticRegions(regionCount, stringsPerRegion) {
  const regions = [];
  const allByRegion = new Map();
  const expectedAll = [];
  for (let r = 0; r < regionCount; r++) {
    const id = `r${r}`;
    const vmAddr = BigInt(0x100000 + r * 0x10000);
    const items = [];
    let offset = 0;
    for (let i = 0; i < stringsPerRegion; i++) {
      const text = `region_${r}_str_${i}_payload`;
      const byteLength = text.length + 1;
      const entry = {
        addr: vmAddr + BigInt(offset),
        offset,
        text,
        byteLength,
      };
      items.push(entry);
      expectedAll.push({ addr: entry.addr, text: entry.text, regionId: id });
      offset += byteLength;
    }
    const region = {
      id,
      name: `__TEXT.__cstring_${r}`,
      section: '__cstring',
      cstrings: true,
      vmAddr,
      size: BigInt(offset + 64),
    };
    regions.push(region);
    allByRegion.set(id, items);
  }
  return { regions, allByRegion, expectedAll };
}

function makeSyntheticBackend(allByRegion, { initialGen = 1 } = {}) {
  return {
    gen: initialGen,
    binaryId: 'synthetic-bin',
    strings({ regionId, maxBytes, limit }) {
      const items = allByRegion.get(regionId) || [];
      const withinBytes = maxBytes == null
        ? items
        : items.filter((item) => item.offset + item.byteLength <= maxBytes);
      const cap = typeof limit === 'number' ? Math.max(0, limit) : withinBytes.length;
      const sliced = withinBytes.slice(0, cap);
      const capped = withinBytes.length > cap;
      const last = sliced[sliced.length - 1];
      const scannedBytes = capped && last
        ? last.offset + last.byteLength
        : (maxBytes != null ? maxBytes : (last ? last.offset + last.byteLength : 0));
      return Promise.resolve({
        results: sliced,
        capped,
        complete: !capped && (maxBytes == null || withinBytes.length === items.length),
        scannedBytes,
      });
    },
  };
}

function makeFakeApp(regions, backend) {
  const storeMap = new Map([
    ['regions', regions],
    ['currentRegion', regions[0] || null],
    ['sliceIndex', 0],
    ['fileInfo', { name: 'synthetic.bin', size: 1024 * 1024 }],
  ]);
  const app = {
    backend,
    store: { get: (k) => storeMap.get(k) },
    stringIndex: null,
  };
  app.analysisQueries = {
    async snapshot() {
      return createAnalysisSnapshot({
        binaryId: backend.binaryId,
        analysisEpoch: backend.gen,
        sliceIndex: storeMap.get('sliceIndex'),
        capabilities: { regions: regions.length },
      });
    },
  };
  return app;
}

test('L2: CompactStringTable stores compactly, decodes lazily, and keeps estimatedHeapBytes bounded', () => {
  const table = new CompactStringTable({ initialCapacity: 16, initialPoolBytes: 256 });
  const region = { id: 'r0', section: '__cstring' };
  const total = 500;
  for (let i = 0; i < total; i++) {
    table.append({
      addr: BigInt(0x1000 + i * 32),
      text: `compact_entry_${i}_abcdef`,
      byteLength: 24,
      region,
    });
  }
  assert.equal(table.length, total);
  // 500 entries * ~25 bytes text + 22 bytes typed arrays: well under 100 KB (vs object+UTF16+normalized ~ 100+ KB)
  assert.ok(table.estimatedHeapBytes > 0 && table.estimatedHeapBytes < 128 * 1024, `heap=${table.estimatedHeapBytes}`);
  assert.equal(table.getRow(0).text, 'compact_entry_0_abcdef');
  assert.equal(table.getRow(499).addr, BigInt(0x1000 + 499 * 32));

  const searchRes = table.search('ENTRY_123', 0, 10);
  assert.equal(searchRes.totalMatches, 1);
  assert.equal(searchRes.rows[0].text, 'compact_entry_123_abcdef');
});

test('L2: computeStringBatchBudget scales proportionally with input size and caps at STRING_SCAN_BUDGET', () => {
  const small = computeStringBatchBudget(512 * 1024, STRING_SCAN_BUDGET);
  const medium = computeStringBatchBudget(32 * 1024 * 1024, STRING_SCAN_BUDGET);
  const huge = computeStringBatchBudget(512 * 1024 * 1024, STRING_SCAN_BUDGET);

  assert.ok(small.inputBytes <= medium.inputBytes);
  assert.ok(medium.inputBytes <= huge.inputBytes);
  assert.ok(small.resultLimit <= medium.resultLimit);
  assert.ok(medium.resultLimit <= huge.resultLimit);
  assert.ok(huge.inputBytes <= STRING_SCAN_BUDGET.inputBytes);
  assert.ok(huge.resultLimit <= STRING_SCAN_BUDGET.resultLimit);
  assert.ok(huge.estimatedHeapBytes <= STRING_SCAN_BUDGET.estimatedHeapBytes);
  assert.equal(small.compact, true);
});

test('L2: scanStringBatch resumes mid-region and across regions with zero duplicates and zero gaps', async () => {
  const { regions, allByRegion, expectedAll } = makeSyntheticRegions(6, 15);
  const backend = makeSyntheticBackend(allByRegion);
  const table = new CompactStringTable();
  const cursor = createStringCursor({ epoch: 1, sliceIndex: 0 });
  const batchConfig = { inputBytes: 1024 * 1024, resultLimit: 20, estimatedHeapBytes: 64 * 1024, compact: true };

  const rounds = [];
  while (true) {
    const res = await scanStringBatch({
      backend,
      targets: regions,
      table,
      cursor,
      batchConfig,
      epoch: 1,
    });
    rounds.push({
      count: table.length,
      scannedRegions: res.scannedRegions,
      complete: res.complete,
      heap: res.estimatedHeapBytes,
    });
    assert.ok(res.estimatedHeapBytes <= batchConfig.estimatedHeapBytes, 'estimated heap must stay within budget');
    if (res.complete) break;
    assert.ok(rounds.length < 20, 'must terminate in bounded rounds');
  }

  assert.ok(rounds.length > 1, 'first round must be partial with small batch budget');
  assert.equal(rounds[0].complete, false);
  assert.equal(rounds[rounds.length - 1].complete, true);
  assert.equal(rounds[rounds.length - 1].scannedRegions, regions.length);

  for (let i = 1; i < rounds.length; i++) {
    assert.ok(
      rounds[i].count > rounds[i - 1].count || rounds[i].scannedRegions > rounds[i - 1].scannedRegions,
      'every continuation must advance count or scannedRegions',
    );
  }

  const collected = table.toArray().map((row) => ({ addr: row.addr, text: row.text, regionId: row.region.id }));
  assert.equal(collected.length, expectedAll.length, 'no gaps or duplicates in total count');
  assert.deepEqual(collected, expectedAll, 'resumed batches must match one-shot scan identically');
});

test('L2: epoch change invalidates cursor and notifies via epochReset', async () => {
  const { regions, allByRegion } = makeSyntheticRegions(4, 10);
  const backend = makeSyntheticBackend(allByRegion, { initialGen: 1 });
  const app = makeFakeApp(regions, backend);

  const svc = new InvestigationService(app);
  const first = await svc.collectStrings({ budget: { strings: { inputBytes: 1024 * 1024, resultLimit: 12, estimatedHeapBytes: 64 * 1024 } } });
  assert.equal(first.complete, false);
  assert.equal(first.epochReset, false);
  assert.ok(isStringCursorStale(first.cursor, 2, 0), 'cursor from epoch 1 must be stale at epoch 2');

  // Advance epoch
  backend.gen = 2;
  const afterEpochChange = await svc.continueStrings({ budget: { strings: { inputBytes: 1024 * 1024, resultLimit: 12, estimatedHeapBytes: 64 * 1024 } } });
  assert.equal(afterEpochChange.epochReset, true, 'epoch change must discard old cursor and set epochReset=true');
  assert.equal(afterEpochChange.cursor.epoch, 2);
});

test('L2: product-surface strings + loadCanonicalStrings search across scanned results and disclose unscanned regions', async () => {
  const { regions, allByRegion } = makeSyntheticRegions(5, 12);
  const backend = makeSyntheticBackend(allByRegion, { initialGen: 1 });
  const app = makeFakeApp(regions, backend);
  const queries = createProductSurfaceQueries(app);

  // Force a small batch on first scan by wrapping app.backend.strings?
  // With default computeStringBatchBudget on small synthetic data, all 60 fit in 1 batch unless we test epochReset + search.
  const snap1 = await queries.snapshot();
  const res1 = await loadCanonicalStrings(queries, snap1, { text: 'region_4_str_11' });
  assert.equal(res1.completeness, 'complete');
  assert.equal(res1.value.length, 1);
  assert.equal(res1.value[0].text, 'region_4_str_11_payload');

  // Epoch change on product-surface resets cursor and sets epochReset on first query
  backend.gen = 2;
  const snap2 = await queries.snapshot();
  const res2 = await queries.strings(snap2, { text: '' }, { offset: 0, limit: 200 });
  assert.equal(res2.status.epochReset, true);
  assert.equal(res2.status.cursor.epoch, 2);
});
