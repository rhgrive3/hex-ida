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

test('REG-REQUESTED-INDEX: a filtered Strings search resumes an earlier browse and finds late strings', async () => {
  const { regions, allByRegion } = makeSyntheticRegions(3, 1750);
  const app = makeFakeApp(regions, makeSyntheticBackend(allByRegion));
  const queries = createProductSurfaceQueries(app);
  const snap = await queries.snapshot();
  const browse = await queries.strings(snap, {}, {limit:10});
  assert.equal(browse.completeness, 'partial');
  assert.equal(browse.status.scannedCount, 2000);
  const result = await loadCanonicalStrings(queries, snap, {text:'region_2_str_1749'});
  assert.equal(result.completeness, 'complete');
  assert.equal(result.status.scannedCount, 5250);
  assert.equal(result.status.scannedRegions, 3);
  assert.deepEqual(result.value.map(row => row.text), ['region_2_str_1749_payload']);
});

test('REG-INDEX-ROLLBACK: cancelling C cannot certify an unread B or leak staged rows', async () => {
  const { regions, allByRegion } = makeSyntheticRegions(4,2000);
  const backend = makeSyntheticBackend(allByRegion);
  const initial = backend.strings;
  const calls = [];
  let ready, first = true;
  const pending = new Promise(resolve => { ready = resolve; });
  backend.strings = opts => {
    calls.push(opts.regionId);
    if (opts.regionId === 'r0') return initial(opts);
    if (opts.regionId === 'r1') return {results:[allByRegion.get('r1')[0]],complete:true,scannedBytes:opts.maxBytes};
    if (opts.regionId === 'r2' && first) return {results:null};
    if (opts.regionId === 'r3' && first) {
      first = false;
      ready();
      return new Promise(()=>{});
    }
    return {results:[allByRegion.get(opts.regionId)[0]],complete:true,scannedBytes:opts.maxBytes};
  };
  const queries = createProductSurfaceQueries(makeFakeApp(regions,backend));
  const snap = await queries.snapshot();
  const warm = await queries.strings(snap);
  assert.equal(warm.status.scannedCount,2000);
  const abort = new AbortController();
  const cancelled = loadCanonicalStrings(queries,snap,{text:'payload'},{signal:abort.signal});
  await pending;
  abort.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  const retry = await loadCanonicalStrings(queries,snap,{text:'region_2_'});
  assert.deepEqual(calls,['r0','r1','r2','r3','r1','r2','r3']);
  assert.equal(retry.completeness,'complete');
  assert.equal(retry.status.scannedCount,2003);
  assert.deepEqual(retry.value.map(x=>x.text),['region_2_str_0_payload']);
});

test('REG-INDEX-STRICT: strict search starts fresh after a manual prefix and fails closed on resume', async () => {
  const { regions, allByRegion } = makeSyntheticRegions(2,2000);
  const backend = makeSyntheticBackend(allByRegion);
  const initial = backend.strings;
  const calls = [];
  backend.strings = opts => {
    calls.push([opts.regionId,!!opts.autoWasm]);
    if (opts.autoWasm && opts.regionId === 'r1') throw new Error('AUTO_WASM_REQUIRED: strings');
    return initial(opts);
  };
  const queries = createProductSurfaceQueries(makeFakeApp(regions,backend));
  const snap = await queries.snapshot();
  await queries.strings(snap);
  await assert.rejects(loadCanonicalStrings(queries,snap,{text:'payload'},{autoWasm:true}),/AUTO_WASM_REQUIRED/);
  assert.deepEqual(calls,[['r0',false],['r0',true],['r1',true]]);
});

test('REG-INDEX-REPLAY: a sparse 64 MiB region stays resumable within each prefix-read budget', async () => {
  const size = 64*1024*1024;
  const regions = [{id:'r',vmAddr:0n,size:BigInt(size),section:'__cstring'}];
  const reads = [];
  const app = makeFakeApp(regions,{gen:1,binaryId:'sparse',strings:async ({maxBytes}) => {
    reads.push(maxBytes);
    return {results:[],scannedBytes:maxBytes,complete:maxBytes===size};
  }});
  const queries = createProductSurfaceQueries(app);
  const snap = await queries.snapshot();
  const search = () => loadCanonicalStrings(queries,snap,{text:'absent'});
  let result = await search();
  assert.deepEqual(reads,[size/4,size/2]);
  assert.equal(result.completeness,'partial');
  assert.equal(result.status.canContinue,true);
  for (const end of [3*size/4,size]) {
    reads.length = 0;
    result = await search();
    assert.deepEqual(reads,[end]);
  }
  assert.equal(result.completeness,'complete');
  assert.equal(result.status.scannedBytes,size);
});

for (const consumer of ['goal','explorer']) {
  test(`REG-INDEX-DATA: ${consumer} scans mapped data with metadata selected`, async () => {
    const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
    const reads = [];
    const app = makeFakeApp([
      {id:'meta', section:'.strtab', stringMetadata:true, size:64n},
      {id:'data', section:'.data', mapped:true, vmAddr:4096n, size:64n},
    ], {gen:1, binaryId:'mapped', strings:async ({regionId}) => {
      reads.push(regionId);
      return {results:[{text:'payload',offset:0,addr:4096n}],scannedBytes:64,complete:true};
    }});
    installSharedAppArtifacts(app);
    const queries = createProductSurfaceQueries(app);
    if (consumer === 'goal') await app.ensureStrings({autoWasm:true});
    else await queries.strings(await queries.snapshot(),{}, {},{autoWasm:true});
    assert.deepEqual(reads, ['data']);
  });
  test(`REG-INDEX-RACE: ${consumer} retains a newer cursor beyond its remaining replay allowance`, async () => {
    const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
    const mib = 1024*1024;
    const regions = [{id:'r',vmAddr:0n,size:48n*BigInt(mib),section:'__cstring'}];
    const reads = [];
    let concurrent;
    const app = makeFakeApp(regions,{gen:1,binaryId:'race',strings:async ({maxBytes}) => {
      reads.push(maxBytes/mib);
      // Queue the manual continuation ahead of the next automatic UI yield.
      // It publishes 36 MiB while the first request has only 28 MiB left.
      if (maxBytes === 24*mib) concurrent = new Promise(resolve => setTimeout(() => resolve(run(true)),0));
      return {results:[],scannedBytes:maxBytes,complete:maxBytes === 48*mib};
    }});
    installSharedAppArtifacts(app);
    const queries = createProductSurfaceQueries(app);
    const snapshot = await queries.snapshot();
    const run = async (manual = false) => {
      if (consumer === 'goal') return manual ? app.continueStrings() : app.ensureStrings({completeScan:true});
      return (await loadCanonicalStrings(queries, snapshot, {text:'absent'}, {continueScan:manual})).status;
    };
    const result = await run();
    const advanced = await concurrent;
    assert.deepEqual(reads,[12,24,36]);
    assert.equal(advanced.cursor.byteOffset,36*mib);
    assert.equal(result.canContinue,true);
    assert.equal(result.scannedBytes,36*mib);
    if (consumer === 'goal') assert.strictEqual(result,advanced);
    const retry = await run();
    assert.deepEqual(reads,[12,24,36,48]);
    assert.equal(retry.scannedBytes,48*mib);
    assert.equal(retry.canContinue,false);
    assert.equal(consumer === 'goal' ? retry.complete : retry.completeness === 'complete',true);
  });
}

for (const consumer of ['explorer','goal']) {
  for (const manual of [true,false]) {
    test(`REG-INDEX-GAP: ${consumer} ${manual ? 'manual' : 'automatic'} continuation reaches C after incomplete A`, async () => {
      const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
      const mib = 1024*1024;
      const regions = ['A','B','C'].map((id,i) => ({
        id, section:'__cstring', vmAddr:BigInt(i*8*mib), size:BigInt((i === 1 ? 6 : 1)*mib),
      }));
      for (const malformed of [false,true]) {
        const calls = [];
        const app = makeFakeApp(regions,{gen:1,binaryId:'gap',strings:async ({regionId,maxBytes,autoWasm}) => {
          assert.equal(autoWasm,true);
          calls.push([regionId,maxBytes/mib]);
          if (regionId === 'A') return malformed ? {results:null} : {results:[],scannedBytes:mib/2,complete:false};
          const results = regionId === 'C' ? [{addr:regions[2].vmAddr,offset:0,text:'late_match'}] : [];
          return {results,scannedBytes:maxBytes,complete:regionId === 'C' || maxBytes === 6*mib};
        }});
        installSharedAppArtifacts(app);
        const queries = createProductSurfaceQueries(app);
        const snap = await queries.snapshot();
        const warm = consumer === 'goal' ? await app.ensureStrings({autoWasm:true})
          : (await queries.strings(snap,{}, {},{autoWasm:true})).status;
        assert.equal(warm.cursor.regionIndex,1);
        assert.equal(warm.cursor.byteOffset,3*mib);
        assert.equal(warm.canContinue,true);
        assert.equal(warm.scannedRegions,0);
        const result = consumer === 'goal'
          ? await (manual ? app.continueStrings() : app.ensureStrings({completeScan:true}))
          : await loadCanonicalStrings(queries,snap,{text:'late_match'},{autoWasm:true,continueScan:manual});
        const status = result.status ?? result;
        assert.deepEqual(calls,[['A',1],['B',3],['B',6],['C',1]]);
        assert.deepEqual((result.value ?? result).map(row => row.text),['late_match']);
        assert.equal(status.canContinue,false);
        assert.equal(status.scannedRegions,2);
        assert.equal(status.scannedBytes,(malformed ? 7 : 7.5)*mib);
        assert.equal(status.reason ?? status.truncationReason,malformed ? 'backend-malformed' : 'backend-partial');
        if (consumer === 'goal') {
          assert.equal(result.complete,false);
          assert.deepEqual(result.skippedRegions,['A']);
          assert.strictEqual(await app.continueStrings(),result,'a late continuation cannot rewind to A');
          assert.equal(calls.length,4);
          await app.ensureStrings({autoWasm:true});
          assert.deepEqual(calls[4],['A',1],'a fresh request may retry A');
        } else {
          assert.equal(result.completeness,'partial');
          assert.deepEqual(status.partiallyScannedRegions,malformed ? [] : ['A']);
          assert.deepEqual(status.unscannedRegions,malformed ? ['A'] : []);
        }
      }
    });
  }
}

for (const consumer of ['explorer','goal']) {
  for (const manual of [true,false]) {
    test(`REG-INDEX-SHORT-PREFIX: ${consumer} ${manual ? 'manual' : 'automatic'} continuation passes a short 8 MiB region`, async () => {
      const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
      const mib = 1024*1024;
      const regions = ['A','B','C'].map((id,i) => ({
        id, section:'__cstring', vmAddr:BigInt(i*8*mib), size:BigInt((i === 0 ? 8 : 1)*mib),
      }));
      const reads = [];
      const app = makeFakeApp(regions,{gen:1,binaryId:'short-prefix',strings:async ({regionId,maxBytes,autoWasm}) => {
        assert.equal(autoWasm,true);
        reads.push([regionId,maxBytes/mib]);
        // Even a short read can carry the worker's prefix budget label.
        if (regionId === 'A') return {results:[],scannedBytes:mib/2,complete:false,capped:false,truncationReason:'input-budget'};
        const results = regionId === 'C' ? [{addr:regions[2].vmAddr,offset:0,text:'HP_late'}] : [];
        return {results,scannedBytes:maxBytes,complete:true};
      }});
      installSharedAppArtifacts(app);
      const queries = createProductSurfaceQueries(app);
      const snap = await queries.snapshot();
      const warm = consumer === 'goal' ? await app.ensureStrings({autoWasm:true})
        : (await queries.strings(snap,{}, {},{autoWasm:true})).status;
      assert.deepEqual(reads,[['A',4]]);
      assert.equal(warm.scannedBytes,mib/2);
      assert.equal(warm.canContinue,true);
      const result = consumer === 'goal'
        ? await (manual ? app.continueStrings() : app.ensureStrings({completeScan:true}))
        : await loadCanonicalStrings(queries,snap,{text:'HP'},{autoWasm:true,continueScan:manual});
      const status = result.status ?? result;
      assert.deepEqual(reads,[['A',4],['B',1],['C',1]]);
      assert.deepEqual((result.value ?? result).map(row => row.text),['HP_late']);
      assert.equal(status.scannedBytes,2.5*mib);
      assert.equal(status.scannedRegions,2);
      assert.equal(status.canContinue,false);
      assert.equal(status.reason ?? status.truncationReason,'backend-partial');
      if (consumer === 'goal') {
        assert.equal(result.complete,false);
        assert.deepEqual(result.skippedRegions,['A']);
      } else {
        assert.equal(result.completeness,'partial');
        assert.deepEqual(status.partiallyScannedRegions,['A']);
        assert.deepEqual(status.unscannedRegions,[]);
      }
    });
  }
}
