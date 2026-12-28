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
  const calls = { many:0, one:0, reads:[] };
  const answer = (raw, address) => raw ? truth.get(address) ?? null : null;
  const end = start + BigInt(bytes.length);
  return { start, words, view, calls, answer, io:{
    async read(address, length) {
      calls.reads.push([address, length]);
      if (address < start || address + BigInt(length) > end) return null;
      const at = Number(address - start);
      return bytes.subarray(at, at + length);
    },
    async resolveMany({ addresses, raws }) {
      calls.many++;
      const targets = Array.from(raws, (raw, i) => answer(raw, addresses[i]));
      return { resolved:Uint8Array.from(targets, t => +(t != null)), targets:BigUint64Array.from(targets, t => t ?? 0n) };
    },
    async resolveOne(raw, { address }) { calls.one++; return answer(raw, address); },
    boundsOf:address => address >= start && address < end ? { start, end } : null,
  } };
}

test('a table of 2,000 words takes one message per block and keeps every answer', async () => {
  const f = fixture(), resolve = createPointerWindowResolver(f.io);
  for (let i = 0; i < f.words; i++) {
    const address = f.start + BigInt(i * 8), raw = f.view.getBigUint64(i * 8, true);
    if (raw) assert.equal(await resolve(raw, { address }), f.answer(raw, address), 'word ' + i);
  }
  assert.equal(f.calls.one, 0);
  assert.ok(f.calls.many <= 5, `${f.calls.many} messages for ${f.words} words`);
});

test('concurrent requests for one block share its message', async () => {
  const f = fixture(), resolve = createPointerWindowResolver(f.io);
  await Promise.all(Array.from({ length:100 }, (_, i) =>
    resolve(f.view.getBigUint64(i * 8, true) || 1n, { address:f.start + BigInt(i * 8) })));
  assert.equal(f.calls.many, 1);
});

test('a word that differs from the stored one is resolved by itself', async () => {
  const f = fixture(), resolve = createPointerWindowResolver(f.io);
  assert.equal(await resolve(0x1234n, { address:f.start + 8n }), f.answer(0x1234n, f.start + 8n));
  assert.equal(f.calls.one, 1);
});

test('misaligned, address-free and unreadable requests keep the single path', async () => {
  const f = fixture(), resolve = createPointerWindowResolver({ ...f.io, read:async () => null });
  await resolve(5n, { address:f.start + 1n });
  await resolve(5n, {});
  await resolve(5n, { address:f.start + 8n });
  assert.equal(f.calls.one, 3);
  assert.equal(f.calls.many, 0);
});

test('a cancelled block read cancels the request instead of looking unresolved', async () => {
  const f = fixture(), abort = Object.assign(new Error('stop'), { name:'AbortError' });
  const resolve = createPointerWindowResolver({ ...f.io, read:async () => { throw abort; } });
  await assert.rejects(resolve(5n, { address:f.start + 8n }), { name:'AbortError' });
});
