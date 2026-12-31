import assert from 'node:assert/strict';
import { ByteSource } from '../../../js/binary/source.js';
import { CachedByteSource, ByteSourceCancelledError } from '../../../js/bytesource/cached.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function soleConsumerAbortCancelsProducer() {
  let calls = 0;
  let observedSignal = null;
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const source = {
    size: 4n,
    maxReadLength: 4,
    async read(_offset, _length, { signal } = {}) {
      calls++;
      observedSignal = signal ?? null;
      startedResolve();
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once:true });
      });
    },
  };
  const cached = new CachedByteSource(source, { pageSize:4, maxCachedBytes:4 });
  const controller = new AbortController();
  const pending = cached.read(0n, 4, { signal:controller.signal });
  await started;
  controller.abort();
  await assert.rejects(pending, ByteSourceCancelledError);
  assert.equal(calls, 1);
  assert.ok(observedSignal instanceof AbortSignal);
  assert.equal(observedSignal.aborted, true, 'last waiter cancellation must reach the page producer');
  assert.equal(cached.memoryStats().pendingReads, 0, 'abandoned producer must stop blocking retry');
  assert.equal(cached.memoryStats().bytesCached, 0);
}

async function oneCancelledWaiterDoesNotAbortSharedProducer() {
  let calls = 0;
  let observedSignal = null;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  const source = {
    size: 4n,
    maxReadLength: 4,
    async read(_offset, _length, { signal } = {}) {
      calls++;
      observedSignal = signal ?? null;
      startedResolve();
      await gate;
      return Uint8Array.of(1, 2, 3, 4);
    },
  };
  const cached = new CachedByteSource(source, { pageSize:4, maxCachedBytes:4 });
  const a = new AbortController();
  const pa = cached.read(0n, 4, { signal:a.signal });
  await started;
  const pb = cached.read(0n, 4);
  await tick();
  a.abort();
  await assert.rejects(pa, ByteSourceCancelledError);
  assert.equal(observedSignal.aborted, false, 'producer must remain alive while another waiter exists');
  assert.equal(cached.memoryStats().pendingReads, 1);
  release();
  assert.deepEqual([...await pb], [1, 2, 3, 4]);
  assert.equal(calls, 1, 'same-page waiters must remain single-flight');
  assert.equal(cached.memoryStats().bytesCached, 4);
}

async function allCancelledWaitersRetireHungEntryBeforeSettlement() {
  let calls = 0;
  let firstSignal = null;
  let releaseFirst;
  let firstStartedResolve;
  const firstStarted = new Promise((resolve) => { firstStartedResolve = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const source = {
    size: 4n,
    maxReadLength: 4,
    async read(_offset, _length, { signal } = {}) {
      calls++;
      if (calls === 1) {
        firstSignal = signal ?? null;
        firstStartedResolve();
        await firstGate;
        return Uint8Array.of(9, 9, 9, 9);
      }
      return Uint8Array.of(1, 2, 3, 4);
    },
  };
  const cached = new CachedByteSource(source, { pageSize:4, maxCachedBytes:4 });
  const a = new AbortController();
  const b = new AbortController();
  const pa = cached.read(0n, 4, { signal:a.signal });
  await firstStarted;
  const pb = cached.read(0n, 4, { signal:b.signal });
  await tick();
  a.abort();
  await assert.rejects(pa, ByteSourceCancelledError);
  assert.equal(firstSignal.aborted, false);
  b.abort();
  await assert.rejects(pb, ByteSourceCancelledError);
  assert.equal(firstSignal.aborted, true, 'last waiter must abort the old producer');
  assert.equal(cached.memoryStats().pendingReads, 0, 'retired hung entry must be evicted synchronously');

  const fresh = await cached.read(0n, 4);
  assert.deepEqual([...fresh], [1, 2, 3, 4]);
  assert.equal(calls, 2, 'fresh consumer must start a replacement producer immediately');

  releaseFirst();
  await tick();
  await tick();
  assert.deepEqual([...await cached.read(0n, 4)], [1, 2, 3, 4], 'late retired producer must not overwrite replacement cache state');
  assert.equal(calls, 2);
}

async function clearAbortsAndRevokesInflightProducer() {
  let calls = 0;
  let firstSignal = null;
  let releaseFirst;
  let firstStartedResolve;
  const firstStarted = new Promise((resolve) => { firstStartedResolve = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const source = {
    size: 4n,
    maxReadLength: 4,
    async read(_offset, _length, { signal } = {}) {
      calls++;
      if (calls === 1) {
        firstSignal = signal ?? null;
        firstStartedResolve();
        await firstGate;
        return Uint8Array.of(8, 8, 8, 8);
      }
      return Uint8Array.of(4, 3, 2, 1);
    },
  };
  const cached = new CachedByteSource(source, { pageSize:4, maxCachedBytes:4 });
  const stale = cached.read(0n, 4).catch((error) => error);
  await firstStarted;
  cached.clear();
  assert.equal(firstSignal.aborted, true, 'clear() must abort active page producers');
  assert.equal(cached.memoryStats().pendingReads, 0);
  assert.deepEqual([...await cached.read(0n, 4)], [4, 3, 2, 1]);
  releaseFirst();
  await stale;
  await tick();
  assert.deepEqual([...await cached.read(0n, 4)], [4, 3, 2, 1], 'pre-clear producer must not publish into the new generation');
  assert.equal(calls, 2);
}

async function borrowedViewsCannotCrossLogicalPages() {
  // Grow BETWEEN a cached lookup and its asynchronous consumption.
  for (const [Backing, grow] of [[ArrayBuffer, 'resize'], [SharedArrayBuffer, 'grow']]) {
    const buffers = [];
    const c = new CachedByteSource({size: 6n, async read(offset, length) {
      const b = new Backing(length, {maxByteLength: 8});
      buffers.push(b);
      const v = new Uint8Array(b);
      v.fill(Number(offset) + 10);
      return v;
    }}, {pageSize: 2, maxCachedBytes: 6});
    await c.readExactly(0, 2);
    const pending = c.readExactly(1, 4);
    buffers[0][grow](6);
    const live = new Uint8Array(buffers[0]); live.fill(99, 2); live[1] = 15;
    const result = await pending;
    assert.deepEqual([...result], [15, 12, 12, 14], 'append is not data from the next logical page');
    result[0] = 77;
    assert.equal((await c.readExactly(1n, 1))[0], 15, 'callers do not get a mutable cache view');
    assert.equal(c.memoryStats().bytesCached, 6);
  }
}

async function originalChargeSurvivesDetachedTail() {
  const data = Uint8Array.of(65,66,67,68,69,70);
  const backing = new Map(); let reads = 0;
  const c = new CachedByteSource({size: 6n, async read(offset, length) {
    reads++;
    const live = data.slice(Number(offset), Number(offset)+length);
    backing.set(offset, live.buffer);
    return live;
  }}, {pageSize:4, maxCachedBytes:4});
  await c.readExactly(4, 2);
  structuredClone(backing.get(4n), {transfer:[backing.get(4n)]});
  await c.readExactly(0, 4);
  assert.deepEqual([...await c.readExactly(0, 4)], [...data.subarray(0,4)]);
  assert.equal(c.memoryStats().bytesCached, 4);
  assert.equal(c.memoryStats().chunksCached, 1);
  assert.equal(reads, 2, 'a detached evicted tail cannot poison subsequent full-page admission');
  structuredClone(backing.get(0n), {transfer:[backing.get(0n)]});
  await Promise.all([c.readExactly(0, 1), c.readExactly(2, 1)]);
  assert.equal(reads, 3, 'stale-page replacement still coalesces');
}

async function cachePagesRemainExactAtLargeOffsets() {
  const size = 2n ** 93n + 41n, tag = i => Number(i % 251n);
  const c = new CachedByteSource({size, async read(offset,length) {
    return Uint8Array.from({length}, (_, i) => tag(offset + BigInt(i)));
  }}, {pageSize:17, maxCachedBytes:35});
  for (const offset of [0n, 4294967295n, 4294967296n, 2n**53n+1n, size-21n]) {
    const result = await c.readExactly(offset,21);
    assert.deepEqual([...result], Array.from({length:21},(_,i) => tag(offset + BigInt(i))));
    assert.ok(c.memoryStats().bytesCached <= 35);
  }
}

async function deferPrivateResultUntilFirstPage() {
  const Native = Uint8Array, n = 32768;
  let start, release, eager = 0, calls = 0;
  const started = new Promise(r => { start = r; }), gate = new Promise(r => { release = r; });
  const c = new CachedByteSource({size:BigInt(n), async read(_o, len) {
    calls++; start(); await gate; return new Native(len).fill(65);
  }}, {pageSize:n, maxCachedBytes:n});
  // Deterministic allocation observation, no GC threshold or process RSS assertion;
  // restore the constructor before releasing any real backend buffers.
  const pending = [];
  try {
    globalThis.Uint8Array = new Proxy(Native, {construct(target, args) {
      if (args[0] === n) eager++;
      return Reflect.construct(target, args);
    }});
    for (let i=0; i<8; i++) pending.push(c.readExactly(0, n));
    await started;
  } finally {
    globalThis.Uint8Array = Native;
    release();
  }
  const replies = await Promise.all(pending);
  assert.equal(eager, 0, 'a shared in-flight read must not eagerly allocate a whole private array per waiter');
  assert.equal(calls, 1);
  assert.equal(new Set(replies.map(v => v.buffer)).size, replies.length);
  replies[0][0] = 99; assert.equal(replies[1][0], 65);
}

async function shortResultDoesNotRetainUnneededCapacity() {
  const pageSize=64, size=4096;
  for (const [vanish, keep] of [[0,0], [0,7], [64,0], [64,3]]) {
    const buf = new ArrayBuffer(pageSize,{maxByteLength:pageSize}), live = new Uint8Array(buf);
    live.fill(77);
    let forward;
    const arrived = new Promise(r=>{forward=r;});
    // A legitimate page read resolves with the requested size. Revoke or
    // shrink its live view while the cache awaits the already-acquired page.
    const source = new class extends ByteSource {
      constructor(){ super(BigInt(size)); }
      async readExactly(o, n){
        if (o !== BigInt(vanish)) return new Uint8Array(n).fill(68);
        forward(); return live;
      }
    }();
    const c = new CachedByteSource(source, {pageSize,maxCachedBytes:128});
    const pending=c.read(0,size); await arrived; buf.resize(keep);
    const out=await pending;
    assert.deepEqual([...out], [...new Uint8Array(vanish).fill(68),...new Uint8Array(keep).fill(77)]);
    assert.equal(out.buffer.byteLength, vanish + keep, 'tiny prefix must not retain the rest of a large request');
  }
}
async function tailChargesFollowClearedGeometry() {
  const c = new CachedByteSource(new Uint8Array(13), {pageSize:4, maxCachedBytes:7});
  await c.read(0,1); c.clear();
  c.pageSize = 5;
  await c.readExactly(10,3); await c.readExactly(0,5);
  assert.equal(c.memoryStats().bytesCached, 5);
  assert.equal(c.memoryStats().chunksCached, 1);
  const mixed = new CachedByteSource(new Uint8Array(37), {pageSize:5, maxCachedBytes:7});
  await mixed.readExactly(10,5);
  mixed.pageSize = 7;
  await mixed.readExactly(28,7);
  assert.equal(mixed.memoryStats().bytesCached, 7, 'eviction releases each original charge');
}
async function inFlightRangeIsIndependentOfPageGeometry() {
  const src = Uint8Array.from({length:32}, (_,i) => i);
  for (const [oldSize, newSize, at, n] of [[5,4,4,9], [3,8,2,17], [7,3,5,21]]) {
    const c=new CachedByteSource(src, {pageSize:oldSize,maxCachedBytes:24});
    await c.readExactly(0, oldSize);
    const active=c.readExactly(at,n);
    c.clear(); c.pageSize = newSize;
    assert.deepEqual(await active, src.slice(at,at+n));
  }
}
await inFlightRangeIsIndependentOfPageGeometry();
await tailChargesFollowClearedGeometry();
await shortResultDoesNotRetainUnneededCapacity();

await borrowedViewsCannotCrossLogicalPages();
await originalChargeSurvivesDetachedTail();
await cachePagesRemainExactAtLargeOffsets();
await deferPrivateResultUntilFirstPage();

await soleConsumerAbortCancelsProducer();
await oneCancelledWaiterDoesNotAbortSharedProducer();
await allCancelledWaitersRetireHungEntryBeforeSettlement();
await clearAbortsAndRevokesInflightProducer();
console.log('cached-cancellation-lifecycle: PASS');
