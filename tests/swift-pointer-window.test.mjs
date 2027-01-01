/** REG-POINTER-ROUND-TRIPS: metadata pointers are resolved one block per message. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPointerWindowResolver } from '../js/apple/pointer-window.js';

// A loader that owns some storage words as fixups and rejects all others.
function fixture({ start = 0x10010n, words = 2000 } = {}) {
  const bytes = new Uint8Array(words * 8), view = new DataView(bytes.buffer);
  const truth = new Map();
  for (let i = 0; i < words; i++) {
    const raw = i % 7 === 0 ? 0n : 0x8000000000000000n + BigInt(i);
    view.setBigUint64(i * 8, raw, true);
    truth.set(start + BigInt(i * 8), i % 3 ? 0x100000000n + BigInt(i) * 16n : null);
  }
  const calls = { many:0, one:0, named:0, reads:[] };
  const answer = (raw, address) => raw ? truth.get(address) ?? null : null;
  const nameOf = (raw, address) => raw && truth.get(address) === null ? 'import_' + address.toString(16) : null;
  const end = start + BigInt(bytes.length);
  return { start, words, view, calls, answer, nameOf, io:{
    async read(address, length) {
      calls.reads.push([address, length]);
      if (address < start || address + BigInt(length) > end) return null;
      const at = Number(address - start);
      return bytes.subarray(at, at + length);
    },
    async resolveMany({ addresses, raws }) {
      calls.many++;
      const targets = Array.from(raws, (raw, i) => answer(raw, addresses[i]));
      return { resolved:Uint8Array.from(targets, t => +(t != null)), targets:BigUint64Array.from(targets, t => t ?? 0n),
        imports:Array.from(raws, (raw, i) => [i, nameOf(raw, addresses[i])]).filter(([, name]) => name) };
    },
    async resolveOne(raw, { address }) { calls.one++; return answer(raw, address); },
    async importOne(raw, { address }) { calls.named++; return nameOf(raw, address); },
    boundsOf:address => address >= start && address < end ? { start, end } : null,
  } };
}

test('a table of 2,000 words takes one message per block and keeps every answer', async () => {
  const f = fixture(), { resolve } = createPointerWindowResolver(f.io);
  for (let i = 0; i < f.words; i++) {
    const address = f.start + BigInt(i * 8), raw = f.view.getBigUint64(i * 8, true);
    if (raw) assert.equal(await resolve(raw, { address }), f.answer(raw, address), 'word ' + i);
  }
  assert.equal(f.calls.one, 0);
  assert.ok(f.calls.many <= 5, `${f.calls.many} messages for ${f.words} words`);
});

test('concurrent requests for one block share its message', async () => {
  const f = fixture(), { resolve } = createPointerWindowResolver(f.io);
  await Promise.all(Array.from({ length:100 }, (_, i) =>
    resolve(f.view.getBigUint64(i * 8, true) || 1n, { address:f.start + BigInt(i * 8) })));
  assert.equal(f.calls.many, 1);
});

test('a word that differs from the stored one is resolved by itself', async () => {
  const f = fixture(), { resolve } = createPointerWindowResolver(f.io);
  assert.equal(await resolve(0x1234n, { address:f.start + 8n }), f.answer(0x1234n, f.start + 8n));
  assert.equal(f.calls.one, 1);
});

test('misaligned, address-free and unreadable requests keep the single path', async () => {
  const f = fixture(), { resolve } = createPointerWindowResolver({ ...f.io, read:async () => null });
  await resolve(5n, { address:f.start + 1n });
  await resolve(5n, {});
  await resolve(5n, { address:f.start + 8n });
  assert.equal(f.calls.one, 3);
  assert.equal(f.calls.many, 0);
});

test('a cancelled block read cancels the request instead of looking unresolved', async () => {
  const f = fixture(), abort = Object.assign(new Error('stop'), { name:'AbortError' });
  const { resolve } = createPointerWindowResolver({ ...f.io, read:async () => { throw abort; } });
  await assert.rejects(resolve(5n, { address:f.start + 8n }), { name:'AbortError' });
});

test('import names come with the block and keep the single path for a differing word', async () => {
  const f = fixture(), { resolve, importName } = createPointerWindowResolver(f.io);
  for (let i = 0; i < f.words; i++) {
    const address = f.start + BigInt(i * 8), raw = f.view.getBigUint64(i * 8, true);
    if (!raw) continue;
    await resolve(raw, { address });
    assert.equal(await importName(raw, { address }), f.nameOf(raw, address), 'word ' + i);
  }
  assert.equal(f.calls.named, 0);
  assert.ok(f.calls.many <= 5, `${f.calls.many} messages`);
  assert.equal(await importName(0x1234n, { address:f.start }), f.nameOf(0x1234n, f.start));
  assert.equal(f.calls.named, 1);
});

test('a worker that sends no names is asked for the single word', async () => {
  const f = fixture(), { importName } = createPointerWindowResolver({ ...f.io,
    async resolveMany(request) { const { imports, ...reply } = await f.io.resolveMany(request); return reply; } });
  assert.equal(await importName(f.view.getBigUint64(24, true), { address:f.start + 24n }), 'import_' + (f.start + 24n).toString(16));
  assert.equal(f.calls.named, 1);
});

test('a block message that fails leaves every word to its own request', async () => {
  const f = fixture(), { resolve, importName } = createPointerWindowResolver({ ...f.io,
    async resolveMany() { f.calls.many++; throw new Error('worker request failed'); } });
  await Promise.all([1, 3].map(async i => {
    const address = f.start + BigInt(i * 8), raw = f.view.getBigUint64(i * 8, true);
    const [target, name] = await Promise.all([resolve(raw, { address }), importName(raw, { address })]);
    assert.equal(target, f.answer(raw, address));
    assert.equal(name, f.nameOf(raw, address));
  }));
  assert.deepEqual([f.calls.many, f.calls.one, f.calls.named], [1, 2, 2]);
});

test('REG-T3-WINDOW: unresolved rows in a shared partial batch use single-word resolution and retry', async () => {
  const f = fixture({ words:4 });
  let batches = 0;
  const resolver = createPointerWindowResolver({ ...f.io, async resolveMany(request) {
    if (++batches > 1) return f.io.resolveMany(request);
    return { resolved:new Uint8Array(4), targets:new BigUint64Array(4), imports:[], complete:false, reasons:['pointer-chains-error'] };
  } });
  const address = f.start + 8n, raw = f.view.getBigUint64(8, true);
  const lookup = () => resolver.resolve(raw, { address });
  const name = () => resolver.importName(f.view.getBigUint64(24, true), { address:f.start + 24n });
  const expected = [f.answer(raw, address), 'import_10028'];
  assert.deepEqual(await Promise.all([lookup(), name()]), expected);
  assert.deepEqual([batches, f.calls.one, f.calls.named], [1, 1, 1]);
  assert.deepEqual(await Promise.all([lookup(), name()]), expected);
  assert.deepEqual([batches, f.calls.one, f.calls.named], [2, 1, 1]);
});

test('REG-T3-WINDOW: a rejected window is evicted before another lookup', async () => {
  const f = fixture({ words:4 });
  let attempts = 0;
  const resolver = createPointerWindowResolver({ ...f.io, async resolveMany(request) {
    if (++attempts === 1) throw new Error('transient');
    return f.io.resolveMany(request);
  } });
  const address = f.start + 8n, raw = f.view.getBigUint64(8, true);
  for (let i=0; i<3; i++) assert.equal(await resolver.resolve(raw, { address }), f.answer(raw, address));
  assert.deepEqual([attempts, f.calls.one], [2, 1]);
});

test('REG-SWIFT-POINTER-PASS: keep proven rows only, retry every unknown word within a stable partial pass', async () => {
  const f = fixture({ words:4 });
  const resolver = createPointerWindowResolver({ ...f.io, async resolveMany(request) {
    const reply = await f.io.resolveMany(request);
    reply.resolved[2] = 0;
    return { ...reply, complete:false, partial:true, stablePass:true };
  } });
  const word = i => f.view.getBigUint64(i*8, true);
  const addr = i => f.start + BigInt(i*8);
  for (let i=0; i<2; i++) {
    assert.equal(await resolver.resolve(word(1), { address:addr(1) }), f.answer(word(1), addr(1)));
    assert.equal(await resolver.resolve(word(2), { address:addr(2) }), f.answer(word(2), addr(2)));
    assert.equal(await resolver.importName(word(3), { address:addr(3) }), f.nameOf(word(3), addr(3)));
  }
  await resolver.resolve(17n, { address:addr(1) });
  assert.deepEqual([f.calls.many, f.calls.one, f.calls.named], [1,3,0]);
});
