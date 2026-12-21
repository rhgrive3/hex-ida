import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryTilStorage, IndexedDbTilStorage } from '../../js/analysis/types/core/til-storage.js';
import { createTilAutoLoader, resolveSafePackUrl, selectTilPacksForBinary } from '../../js/analysis/types/core/til-auto-loader.js';

const manifest = packs => ({schema:'til-hub-manifest/v1', formatVersion:1, packs});
const pack = id => ({id, file:id+'.til1', matchRules:{platforms:['linux']}});
const binaryMeta = {platform:'linux',arch:'arm64'};

test('164 checks architecture on direct and transitive requests', () => {
  const dep = {...pack('dep'), archs:['x86_64']};
  const via = {...pack('via'), requires:['dep']};
  const wrong = {...pack('wrong'), matchRules:{platforms:['linux'],archs:['x86_64']}};
  const select = packs => selectTilPacksForBinary(manifest(packs), binaryMeta, {maxPacks:5}).map(p=>p.id);
  assert.deepEqual(select([via, dep, wrong, pack('valid')]), ['valid']);
  assert.deepEqual(select([via, {...dep, archs:['any']}]), ['dep','via']);
});

test('164 separate payload and gzip digest identities', () => {
  const raw = 'a'.repeat(64), gz = 'b'.repeat(64);
  for (const [url, gzSha256, expected] of [['abc.til1.gz',null,null],['abc.til1.gz',gz,gz],['abc.til1',gz,raw]]) {
    const p = resolveSafePackUrl('til-hub',{url,sha256:raw,gzSha256});
    assert.equal(p.expectedSha256,expected);
    assert.equal(p.expectedRawSha256,raw);
  }
});

test('164 interrupted load retains an existing mount and rolls back only the new one', async () => {
  const ac = new AbortController(), removed = [], slots = {};
  const mgr = {
    async loadPackWithFallback(packId) {
      const reloaded = packId === 'keep', slot = reloaded ? 'A' : 'B';
      const entry = slots[slot] = {packId,lastAccess:1};
      if (!reloaded) ac.abort();
      return {mounted:true,slot,entry,reloaded};
    },
    getMountedSlots:()=>slots,
    unmountSlot(slot){removed.push(slot);delete slots[slot];},
  };
  const loader = createTilAutoLoader({tilPackManager:mgr,
    fetchManifest:async()=>manifest([{...pack('keep'),priority:10},{...pack('remove'),priority:1}])});
  const result = await loader.run({binaryMeta,signal:ac.signal});
  assert.equal(ac.signal.aborted,true);
  assert.deepEqual(result.loadedPacks,[]);
  assert.deepEqual(removed,['B']);
  assert.equal(slots.A.packId,'keep');
});

test('172 isolated memory snapshots and disabled LRU', async () => {
  const cache = new MemoryTilStorage({maxEntries:1,maxBytes:4});
  const input = Uint8Array.of(1,2,3), meta={version:1};
  await cache.put('k',input,meta);
  input[0]=9; meta.version=7;
  const item=await cache.get('k');
  item.bytes[1]=8; item.meta.version=5;
  const reread=await cache.get('k');
  assert.deepEqual([...reread.bytes],[1,2,3]);
  assert.equal(reread.meta.version,1);
  cache.maxEntries=0;
  assert.equal(await cache.put('next',input),false);
  assert.equal(cache.totalBytes,0);
  assert.equal(await cache.get('k'),null);
});

// Deterministic IDB request / transaction boundary; no network or browser required.
function controlledStorage() {
  const cache = new IndexedDbTilStorage({maxBytes:2}), writes = [];
  const requests={};
  const store={
    get:k=>requests[k]={}, getAll:()=>requests.all={},
    delete:key=>writes.push(key), clear:()=>writes.push('*'), put:entry=>writes.push(entry),
  };
  let tx;
  cache._open=async()=>({transaction:()=>tx={objectStore:()=>store}});
  return {cache,writes,tx:()=>tx,reply(key,result){
    const r=requests[key]; r.result=result;r.onsuccess();
  }};
}

for (const n of [172,173]) {
  test(n+' LRU replacement is deferred until put commits; abort keeps old access stamp', async () => {
    for (const commit of [false,true]) {
      const {cache,reply,tx,writes}=controlledStorage();
      cache._lastAccessCache.set('old',11);
      const input=Uint8Array.of(6,7);
      const pending=cache.put('new',input);
      await Promise.resolve();
      reply('all',[{key:'old',size:1,lastAccess:1}]);
      if (n===172) input.fill(9); // Snapshot ownership is the batch-8 requirement.
      assert.deepEqual(writes[0],'old');
      assert.deepEqual([...writes[1].bytes],[6,7]);
      assert.deepEqual([...cache._lastAccessCache],[['old',11]]);
      if (commit) {
        tx().oncomplete(); assert.equal(await pending,true);
        assert.deepEqual([...cache._lastAccessCache.keys()],['new']);
      } else {
        tx().onabort(); await assert.rejects(pending);
        assert.deepEqual([...cache._lastAccessCache],[['old',11]]);
      }
    }
  });
}

test('172 delete distinguishes absence; delete and clear abort preserve LRU', async () => {
  for (const kind of ['delete','clear','missing']) {
    const {cache,reply,tx,writes}=controlledStorage();
    cache._lastAccessCache.set('old',11);
    const pending = kind==='clear' ? cache.clear() : cache.delete('old');
    await Promise.resolve();
    if (kind!=='clear') reply('old',kind==='missing'?undefined:{key:'old'});
    assert.deepEqual([...cache._lastAccessCache],[['old',11]]);
    if (kind==='missing') {
      tx().oncomplete(); assert.equal(await pending,false); assert.deepEqual(writes,[]);
    } else {
      tx().onabort(); await assert.rejects(pending);
      assert.deepEqual([...cache._lastAccessCache],[['old',11]]);
    }
  }
});

test('173 malformed records miss without touching LRU; offset view returns exact bytes', async () => {
  const {cache,reply}=controlledStorage();
  for (const bad of [null, {}, {bytes:{}}, {bytes:'abc'}]) {
    const pending=cache.get('k');await Promise.resolve();reply('k',bad);
    assert.equal(await pending,null);assert.equal(cache._lastAccessCache.size,0);
  }
  const input=Uint8Array.of(255,3,4,255);
  const pending=cache.get('k');await Promise.resolve();reply('k',{bytes:new DataView(input.buffer,1,2)});
  assert.deepEqual([...(await pending).bytes],[3,4]);
  assert.equal(cache._lastAccessCache.size,1);
});
