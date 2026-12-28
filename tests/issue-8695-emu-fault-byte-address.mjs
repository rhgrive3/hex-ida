import assert from 'node:assert/strict';
import test from 'node:test';

import { Emulator } from '../js/emu.js';

function faultOf(promise) {
  return promise.then(
    (value) => ({ value }),
    (error) => ({ code: error?.code, address: error?.details?.address, page: error?.details?.page }),
  );
}

test('#8695 load preserves the first unaligned byte as fault address', async () => {
  const emu = new Emulator();
  const outcome = await faultOf(emu.load(0xfffn, 2));

  assert.equal(outcome.code, 'unmapped-memory');
  assert.equal(outcome.address, 0xfffn);
  assert.equal(outcome.page, 0n);
});

test('#8695 later pages report the first byte required in that page', async () => {
  const emu = new Emulator({
    read: async (page) => page === 0n ? new Uint8Array(4096) : new Uint8Array(),
  });
  const outcome = await faultOf(emu.load(0xfffn, 2));

  assert.equal(outcome.code, 'unmapped-memory');
  assert.equal(outcome.address, 0x1000n);
  assert.equal(outcome.page, 0x1000n);
});

test('#8695 store preserves the unaligned write byte as fault address', async () => {
  const emu = new Emulator();
  const outcome = await faultOf(emu.store(1n, 1, 0n));

  assert.equal(outcome.code, 'unmapped-memory');
  assert.equal(outcome.address, 1n);
  assert.equal(outcome.page, 0n);
});

test('REG-EMU-ACCESS-START reports the LDR address while retaining the failing byte', async () => {
  const start = 0x102924708n;
  const emu = new Emulator({
    read: async () => new Uint8Array(0x648),
    fetch: async () => ({ mn: 'ldr', ops: 'x0, [x8, #0x708]' }),
  });
  emu.setup(0x1005b1c88n, []);
  emu.set('x8', 0x102924000n);
  const step = await emu.step();
  assert.equal(step.code, 'unmapped-memory');
  assert.match(step.reason, /0x102924708\b/);
  assert.doesNotMatch(step.reason, /0x10292470f/i);
  assert.deepEqual(step.details, { address: start + 7n, accessStart: start, size: 8, access: 'read' });
  assert.deepEqual((await emu.step()).details, step.details, 'a repeated step preserves the failing byte');
  assert.deepEqual((await emu.run(1)).details, step.details);
  emu.setup(0x1005b1c88n, []);
  assert.equal(emu.faultDetails, null);
  await assert.rejects(emu.load(start, 8), error => {
    assert.equal(error.details.address, start + 7n, 'preserve #8695 byte provenance');
    assert.equal(error.details.accessStart, start);
    assert.equal(error.details.size, 8);
    return true;
  });
});

test('REG-EMU-ACCESS-START reports the start even when the next page is missing', async () => {
  const emu = new Emulator({ read: async page => page === 0n ? new Uint8Array(4096) : null });
  for (const access of [() => emu.load(0xffcn, 8), () => emu.dump(0xffcn, 8), () => emu.store(0xffcn, 8, 1n)]) {
    await assert.rejects(access(), error => {
      assert.equal(error.details.page, 0x1000n);
      assert.equal(error.details.accessStart, 0xffcn);
      assert.match(error.message, /0xffc\b/);
      return true;
    });
  }
  assert.equal(emu.mem.size, 0);
});

test('REG-EMU-IMAGE-PAGE: a partial write cannot supply the other bytes of an unresolved pointer', async () => {
  const bytes = new Uint8Array(4096);
  const mask = new Uint8Array(4096);
  mask.fill(2, 0x708, 0x710);
  const emu = new Emulator({
    read: async () => bytes,
    image: { readPage: async () => ({ bytes, mask }) },
  });
  const start = 0x102924708n;
  await assert.rejects(emu.load(start, 8), { code: 'unresolved-fixup', message: /0x102924708$/ });
  await emu.store(start, 4, 0x1234n);
  assert.equal(await emu.load(start, 4), 0x1234n);
  await assert.rejects(emu.dump(start, 8), { code: 'unresolved-fixup' });
  await assert.rejects(emu.store(start + 4n, 5, 0n), { code: 'unmapped-memory' });
  await assert.rejects(emu.load(start + 4n, 4), { code: 'unresolved-fixup' });
  await emu.store(start + 4n, 4, 0xaabbn);
  assert.equal(await emu.load(start, 8), 0xaabb00001234n);
});
