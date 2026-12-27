import assert from 'node:assert/strict';
import test from 'node:test';
import { BASE, buildObjcImage } from '../../helpers/objc-macho-image.mjs';

import { createAppRuntimeIO } from '../../../js/runtime/app-runtime.js';

function makeApp(architecture) {
  let fetchCalls = 0;
  const app = {
    store: {
      get(key) {
        if (key === 'regions') {
          return [{ id:'text', exec:true, vmAddr:0x1000n, size:0x100n }];
        }
        if (key === 'architecture') return architecture;
        return null;
      },
    },
    backend: {
      async readAt() {
        return { found:false, bytes:null };
      },
      async fetchChunk() {
        fetchCalls += 1;
        return { mn:['nop', 'ret'], ops:['', ''] };
      },
    },
    symbols:null,
  };
  return { app, fetchCalls:() => fetchCalls };
}

for (const architecture of ['arm64', 'arm64e', 'aarch64']) {
  const { app, fetchCalls } = makeApp(architecture);
  const io = createAppRuntimeIO(app);

  assert.deepEqual(await io.fetch(0x1000n), { mn:'nop', ops:'' });
  assert.deepEqual(await io.fetch(0x1004n), { mn:'ret', ops:'' });

  for (const address of [
    0x1001n, 0x1002n, 0x1003n,
    0x1005n, 0x1006n, 0x1007n,
  ]) {
    assert.equal(
      await io.fetch(address),
      null,
      `${architecture} must reject misaligned instruction address ${address.toString(16)}`,
    );
  }

  assert.equal(fetchCalls(), 2, `${architecture} must not fetch decoder chunks for rejected PCs`);
}

{
  const { app, fetchCalls } = makeApp('x86_64');
  const io = createAppRuntimeIO(app);
  assert.equal(await io.fetch(0x1000n), null);
  assert.equal(await io.fetch(0x1001n), null);
  assert.equal(fetchCalls(), 0, 'unsupported architectures must remain fail-closed before decode');
}

// REG-EMU-IMAGE-PAGE: the worker clips each read to its own section. A page
// can contain a short prefix, a hole and more than one live data section.
{
  const { traceAppFunction, resetAppRuntime } = await import('../../../js/runtime/app-runtime.js');
  const { Emulator } = await import('../../../js/emu.js');
  const data = [
    { segment: '__DATA_CONST', section: '__const', vmAddr: 0x3000n, size: 8n, value: 5 },
    { segment: '__DATA_CONST', section: '__cfstring', vmAddr: 0x3020n, size: 32n, value: 6 },
    { segment: '__DATA', section: '__data', vmAddr: 0x3040n, size: 8n, value: 7 },
    { segment: '__DATA', section: '__bss', vmAddr: 0x3050n, size: 8n, zerofill: true, value: 8 },
  ];
  const app = {
    store: new Map([['architecture', 'arm64'], ['fileInfo', { hash: 'image-page' }],
      ['regions', [{ id: 'text', vmAddr: 0x1000n, size: 8n, exec: true }, ...data]]]),
    backend: {
      fetchChunk: async () => ({ mn: ['ldr', 'ret'], ops: ['x0, [x1]', ''] }),
      async readAt(addr, n) {
        const r = data.find(d => d.vmAddr === addr);
        return r && !r.zerofill ? { found: true, bytes: new Uint8Array(Math.min(n, Number(r.size))).fill(r.value) } : { found: false };
      },
    },
  };
  const io = createAppRuntimeIO(app);
  const emu = new Emulator(io);
  assert.equal(await emu.load(0x3040n, 8), 0x0707070707070707n);
  assert.equal(await emu.load(0x3000n, 1), 5n);
  assert.equal(await emu.load(0x3020n, 1), 6n);
  assert.equal(await io.fetch(0x3040n), null);
  await assert.rejects(emu.dump(0x3008n, 1), { code: 'unmapped-memory' });
  await assert.rejects(emu.store(0x3007n, 2, 0n), { code: 'unmapped-memory' });
  assert.equal(await emu.load(0x3007n, 1), 5n);
  await assert.rejects(emu.load(0x3050n, 1), { code: 'unmapped-memory' });
  try {
    const run = options => traceAppFunction(app, 0x1000n, { args: [0n, 0x3040n], ...options });
    const { observation } = await run({});
    assert.equal(observation.stop.kind, 'return');
    assert.equal(observation.returnValue, 0x0707070707070707n);
    assert.equal((await run({ memoryMappings: [] })).observation.stop.code, 'oob');
    assert.equal((await run({ globals: [] })).observation.stop.code, 'oob');
    app.backend.fetchChunk = async () => ({ mn: ['str', 'ret'], ops: ['x0, [x1]', ''] });
    assert.equal((await run({})).observation.stop.code, 'permission');
    app.backend.fetchChunk = async () => ({ mn: ['ldr', 'ret'], ops: ['x0, [x1]', ''] });
    app.store.set('fileInfo', { hash: 'partial-image', slices: [{ info: { commands: [{ cmd: 0x80000034 }] } }] });
    const fault = await run({ args: [0n, 0x3020n] });
    assert.equal(fault.observation.stop.kind, 'fault');
    assert.equal(fault.observation.stop.code, 'unresolved-fixup');
    assert.equal(fault.observation.returns.length, 0);
  } finally {
    await resetAppRuntime(app);
  }
}

console.log('runtime app ARM64 alignment #4592: PASS');

function fixtureApp(mutate) {
  const { bytes, address } = buildObjcImage();
  mutate?.(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), address);
  const regions = [
    { id: 'code', vmAddr: BASE + 0x800n, size: 16n, exec: true },
    { segment: '__TEXT', section: '__cstring', vmAddr: BASE + 0x1030n, size: 10n },
    { segment: '__DATA', section: '__cfstring', vmAddr: address.cfAscii, size: 32n },
    { segment: '__DATA', section: '__objc_data', vmAddr: address.classObject, size: 80n },
  ];
  const fileInfo = { hash: 'fixture', slices: [{ info: { commands: [{ cmd: 0x80000034 }] } }] };
  const app = {
    store: new Map(Object.entries({ architecture: 'arm64', file: new Blob([bytes]), fileInfo, regions, sliceIndex: 0 })),
    backend: {
      fetchChunk: async () => ({ mn: ['ldr', 'ret'], ops: ['x0, [x1]', ''] }),
      readAt: async (a, n) => ({ found: true, bytes: bytes.slice(Number(a - BASE), Number(a - BASE) + n) }),
    },
  };
  return { app, address, entry: regions[0].vmAddr };
}

test('REG-EMU-REBASE: mixed records contain both fixups and ordinary words', async () => {
  const { traceAppFunction, resetAppRuntime } = await import('../../../js/runtime/app-runtime.js');
  const { app, address, entry } = fixtureApp();
  try {
    const run = addr => traceAppFunction(app, entry, { args: [0n, addr] });
    assert.equal((await run(address.classObject)).observation.returnValue, 0n);
    const { observation } = await run(address.classObject + 32n);
    assert.equal(observation.stop.kind, 'return');
    assert.equal(observation.returnValue, address.ro);
  } finally { await resetAppRuntime(app); }
});

test('REG-EMU-REBASE: an addend bind inside a mixed record never leaks its encoded value', async () => {
  const { traceAppFunction, resetAppRuntime } = await import('../../../js/runtime/app-runtime.js');
  const { app, address, entry } = fixtureApp((view, slots) => {
    const off = Number(slots.classObject - BASE) + 32;
    const next = view.getBigUint64(off, true) & (0xfffn << 51n);
    view.setBigUint64(off, next | (1n << 63n) | (1n << 24n), true);
  });
  try {
    const { observation } = await traceAppFunction(app, entry, { args:[0n, address.classObject + 32n] });
    assert.equal(observation.stop.code, 'unresolved-fixup');
    assert.equal(observation.returns.length, 0);
  } finally { await resetAppRuntime(app); }
});

test('REG-EMU-CFSTRING: follow a rebase to the first byte of a __TEXT literal', async () => {
  const { traceAppFunction, resetAppRuntime } = await import('../../../js/runtime/app-runtime.js');
  const { app, address, entry } = fixtureApp();
  app.backend.fetchChunk = async () => ({ mn: ['ldr', 'ldrb', 'ret'], ops: ['x0, [x1]', 'w0, [x0]', ''] });
  try {
    const { observation } = await traceAppFunction(app, entry, { args: [0n, address.cfAscii + 16n] });
    assert.equal(observation.stop.kind, 'return');
    assert.equal(observation.returnValue, 85n); // 'U' of URL
  } finally { await resetAppRuntime(app); }
});

test('REG-EMU-CANCEL: abort cancels the pending section read without publishing a page', async () => {
  const { Emulator } = await import('../../../js/emu.js');
  const { app, address, entry } = fixtureApp();
  let started, finish, cancels = 0;
  const ready = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  pending.cancel = () => { cancels++; };
  app.backend.readAt = () => { started(); return pending; };
  const emu = new Emulator(createAppRuntimeIO(app));
  emu.setup(entry, [0n, address.classObject]);
  const controller = new AbortController();
  const step = emu.step({ signal: controller.signal });
  await ready;
  controller.abort();
  await assert.rejects(step, { name: 'AbortError' });
  finish({ found: true, bytes: new Uint8Array(32) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancels, 1);
  assert.equal(emu.loaded.size, 0);
});
