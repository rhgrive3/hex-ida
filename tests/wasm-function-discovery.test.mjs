import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as engine from '../js/core/scan-worker-bridge.js';
import { getWasmCallCount, getFallbackCount } from '../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

function loadWorker(bridge) {
  const ctx = vm.createContext({
    console, TextDecoder, TextEncoder, Uint8Array, Uint32Array, Int32Array, BigUint64Array,
    DataView, ArrayBuffer, Blob, setTimeout, clearTimeout, postMessage() {},
    __HEX_SCAN_BRIDGE__: bridge,
    importScripts(...names) {
      for (const name of names) {
        const code = fs.readFileSync(new URL('../js/' + name, import.meta.url), 'utf8');
        vm.runInContext(code, ctx, { filename:name });
      }
    },
  });
  ctx.self = ctx;
  ctx.importScripts('worker.js');
  return ctx;
}

const RET = 0xd65f03c0, BR = 0xd61f0100, NOP = 0xd503201f;
const STP = 0xa9bf7bfd, LDP = 0xa8c17bfd, FRAME = 0x910003fd;
const ADRP = 0x90000000, ADD = 0x91002000, LOAD = 0xf9400000;
const base = 0x100000000n;

async function discover(bridge, limit = 400000, cancel = false, autoWasm = false) {
  const w = loadWorker(bridge);
  const words = new Uint32Array(768).fill(NOP);
  words.set([0x94000008, 0x94000000, 0x54000060, 0x14000003, LOAD, RET, STP, FRAME, RET]);
  words.set([0x94000005, STP, FRAME, LDP, NOP, 0x17fffffd, RET, LOAD, RET], 57);
  words.set([STP, FRAME, LDP, 0x17ffff84, RET, 0xd503249f, RET, 0xd503245f], 123);
  words.set([ADRP, ADD, RET, ADRP, ADD, RET, 0xd69f0bff, RET, 0x4ddf81b5], 187);
  words.set([BR, LOAD, BR, LOAD, BR, LOAD, BR, LOAD, BR], 249);
  for (let i = 315; i < 334; i += 2) words.set([LOAD, 0x14000001], i);
  for (let i = 378; i < 402; i += 4) words.set([16, 8, 4, 4], i);
  words.set([RET, 0x13836d9f, 0xfa1703ff, RET, LOAD, RET], 447);
  words.set([LDP, ADD, 0x17fffe14, RET, LOAD, RET, 0x5500201f, LOAD], 505);
  words.set([0x94000000, 0xb4ffffe0, 0x37ffffc0, 0x14000000, 0x97fffffc], 574);
  words.set([0xf8408c08, 0xf9400108, BR, NOP], 688);

  const metadata = new BigUint64Array(72);
  // A vtable spans a batch boundary, then a gap breaks its authority.
  metadata.set([0n, base + 0x4010n, base + 40n, base + 44n, 0n, base + 48n], 29);
  w.binary = new Blob([words, metadata]);
  w.codeSize = BigInt(words.byteLength);
  w.limit = limit;
  w.cancel = cancel;
  w.autoWasm = autoWasm;
  const result = await vm.runInContext(`(async () => {
    file = binary;
    fileSize = BigInt(file.size);
    const code = { id:'code', fileOffset:0n, vmAddr:0x100000000n, size:codeSize,
      segment:'__TEXT', section:'__text', exec:true };
    const data = { id:'data', fileOffset:codeSize, vmAddr:0x100004000n, size:fileSize-codeSize,
      segment:'__DATA_CONST', section:'__const' };
    const slice = { regions:[code, data], info:{
      architecture:'arm64', filetype:1, isArm64:true, textVM:code.vmAddr,
      relocations:[{ segment:code.segment, section:code.section, address:code.vmAddr + 4n,
        type:2, pcrel:true, length:2 }],
    } };
    regions.set(code.id, code);
    slices = [slice];
    if (cancel) cancelledRequests.add('0:1');
    const result = await handle({t:'guessFunctions', regionId:'code', autoWasm, limit, requestId:1, epoch:0});
    if (cancel) return {cancelled:result.cancelled, cacheSize:__metaReadCacheByReq.size};
    const ev = await __functionEvidence(code, slice, 2, limit, 0);
    for (const [key, value] of Object.entries(ev)) {
      if (value?.forEach && !Array.isArray(value)) {
        const addrs = [];
        value.forEach(addr => addrs.push(addr));
        ev[key] = addrs;
      }
    }
    return {result, ev};
  })()`, w);
  return structuredClone(result);
}

test('REG-DISCOVERY-WINDOW: classic worker sparse scans preserve open windows, relocations and caps', async (t) => {
  const old = globalThis.HEX_ENGINE;
  t.after(() => { if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old; });
  globalThis.HEX_ENGINE = 'auto';
  const expected = await discover({});
  assert.equal(expected.ev.directCalls.includes(base + 4n), false);
  assert.ok(expected.ev.directCalls.includes(base + 574n * 4n));
  assert.ok(expected.ev.interiorFrameSetups.length >= 2);
  assert.ok(expected.ev.repeatedThunkStarts.length >= 3);
  assert.ok(expected.ev.repeatedDirectTailStarts.length >= 5);
  assert.ok(expected.ev.trapPeriodicGroups.length);
  assert.ok(expected.ev.structured.includes(base + 44n));
  assert.equal(expected.ev.structured.includes(base + 48n), false);

  const domains = ['function_discovery', 'function_evidence', 'function_metadata'];
  const before = domains.map(d => getWasmCallCount(d));
  const batch = { ...engine, DISCOVERY_SCAN_WORDS:64 };
  assert.deepEqual(await discover(batch), expected);
  const decisions = getWasmCallCount('function_decisions');
  assert.deepEqual(await discover(batch, 400000, false, true), expected);
  assert.ok(getWasmCallCount('function_decisions') >= decisions+2);
  domains.forEach((d, i) => assert.ok(getWasmCallCount(d) > before[i], d));
  assert.deepEqual(await discover(batch, 2), await discover({}, 2));
  assert.deepEqual(await discover(batch, 100, true), {cancelled:true, cacheSize:0});

  let attempts = 0;
  assert.deepEqual(await discover({ ...batch, wasmArm64FunctionDiscovery(...args) {
    return ++attempts % 2 === 0 ? null : engine.wasmArm64FunctionDiscovery(...args);
  }}), expected);
  assert.ok(attempts > 2);
  globalThis.HEX_ENGINE = 'js';
  const disabled = getFallbackCount('function_discovery:wasm_disabled');
  assert.deepEqual(await discover(batch), expected);
  assert.ok(getFallbackCount('function_discovery:wasm_disabled') > disabled);
  await assert.rejects(discover(batch, 400000, false, true), /AUTO_WASM_REQUIRED/);
});

test('REG-DISCOVERY-POINTERS: pointer formats, signed deltas, no wraparound or partial records', (t) => {
  const old = globalThis.HEX_ENGINE;
  t.after(() => { if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old; });
  globalThis.HEX_ENGINE = 'auto';
  const w = loadWorker({});
  const data = new BigUint64Array([0n, 4n, 5n, base, base + 4n, base + 8n,
    0x8000000000000004n, 0xc000000000000004n, 0x4000000000000004n, 0x1111000000000004n]);
  for (const fmt of [0, 1, 2, 6, 7, 9, 10, 12]) {
    const offsets = [];
    data.forEach((v, index) => {
      const ptr = w.sanitizeStubPointer(v, base, fmt);
      if (ptr != null && ptr >= base && ptr < base + 8n && !(ptr & 3n)) offsets.push(index * 8);
    });
    assert.deepEqual([...engine.wasmArm64FunctionMetadata(new Uint8Array(data.buffer),
      0n, base, base, base + 8n, 0, fmt)], offsets);
  }
  const scan = engine.wasmArm64FunctionMetadata;
  const delta = new Uint8Array(new Int32Array([-8, 4, 16, -1]).buffer);
  assert.deepEqual([...scan(delta, base + 8n, base, base, base + 8n, 1, 0)], [0]);
  assert.deepEqual([...scan(delta, base + 8n, base, base, base + 8n, 2, 0)], [0, 4]);
  assert.deepEqual([...scan(delta, base + 8n, base, base, base + 8n, 3, 0)], [4]);
  assert.deepEqual([...scan(delta, 0n, 0xfffffffffffffffcn, 0n, 8n, 3, 0)], []);
  assert.equal(scan(delta, 0n, base, 0n, 1n << 64n, 0, 0), null);
  assert.equal(scan(delta.subarray(0, 4), 0n, base, 0n, 16n, 0, 0), null);
});

test('REG-DISCOVERY-WINDOW: bound scratch and packed offsets even on dense input', (t) => {
  const old = globalThis.HEX_ENGINE;
  t.after(() => { if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old; });
  globalThis.HEX_ENGINE = 'auto';
  const scan = engine.wasmArm64FunctionDiscovery;
  const bytes = new Uint8Array(4 * 65536);
  const events = scan(bytes);
  assert.equal(events.length, 2 * 65536);
  assert.equal(events.at(-2) & 0xffff, 65535);
  assert.equal(scan(new Uint8Array(bytes.length + 4)), null);
  assert.equal(scan(bytes.subarray(1)), null);
  assert.equal(scan(new Uint8Array(new Uint32Array(4096).fill(NOP).buffer)).length, 12);
  const ex = getHexEngineExports();
  assert.equal(ex.hex_arm64_function_discovery(0, 1, 0, 0, 0), -1);
  assert.equal(ex.hex_arm64_function_discovery(-8, 3, 1, -8, 3), -1);
  assert.equal(ex.hex_arm64_function_metadata(-8, 4, 0n, 0n, 0n, 100n, 1, 0, -8, 4), -1);
});

test('REG-DISCOVERY-BITMAP: direct evidence preserves mixed windows and high addresses', async (t) => {
  const old = globalThis.HEX_ENGINE;
  t.after(() => { if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old; });
  globalThis.HEX_ENGINE = 'auto';
  const words = new Uint32Array(512).fill(NOP);
  // The first BL is relocated, the second one is real. B; RET must still
  // mark the RET boundary when B is handled as a bitmap-only event.
  words.set([0x94000000, 0x94000000, 0x14000002, RET, STP, FRAME, 0x54ffffc0], 32);
  words.set([LDP, 0x17fffffe, BR, LOAD, BR, LOAD, BR, LOAD, BR], 88);
  words.set([ADRP, ADD, RET, ADRP, ADD, RET, 0x14000001, NOP, 0x14000001], 150);
  words.set([16, 4, 4, 4, 16, 4, 4, 4, 16, 4, 4, 4, 16, 4, 4, 4], 180);
  words.set([0x96000000, 0x95ffffff, 0x14800000, 0xb4ffffe0, 0x37ffffc0], 250);

  const events = engine.wasmArm64FunctionDiscovery(new Uint8Array(words.buffer), true);
  const flags = new Map();
  for (let i = 0; i < events.length; i += 2) flags.set(events[i] & 0xffff, events[i]);
  assert.ok(flags.get(32) & (1 << 31));
  assert.ok(flags.get(34) & (1 << 31));
  assert.ok(flags.get(35) & (1 << 30));
  assert.ok(flags.get(89) & (1 << 27));
  assert.equal(flags.get(89) & (1 << 31), 0);
  assert.equal(flags.get(156) & (1 << 31), 0);
  assert.equal(flags.get(196) & (1 << 31), 0);

  async function collect(bridge, origin) {
    const worker = loadWorker(bridge);
    worker.origin = origin;
    worker.binary = new Blob([words]);
    return structuredClone(await vm.runInContext(`(async () => {
      file = binary;
      fileSize = BigInt(file.size);
      const region = { id:'code', vmAddr:origin, size:fileSize, fileOffset:0n };
      const slice = { regions:[region], info:{ filetype:1, isArm64:true,
        relocations:[{segment:'', section:'', address:origin + 128n, type:2, pcrel:true, length:2}] } };
      const ev = await __functionEvidence(region, slice, 1, 200000, 0);
      for (const key in ev) {
        if (ev[key]?.forEach && !Array.isArray(ev[key])) {
          const addrs = [];
          ev[key].forEach(addr => addrs.push(addr));
          ev[key] = addrs;
        }
      }
      return ev;
    })()`, worker));
  }
  for (const origin of [0n, (1n << 64n) - BigInt(words.byteLength), 1n << 64n]) {
    const reference = await collect({}, origin);
    assert.equal(reference.directCalls.includes(origin + 128n), false);
    assert.ok(reference.terminalStarts.includes(origin + 140n));
    for (const size of [63, 64, 512]) {
      assert.deepEqual(await collect({ ...engine, DISCOVERY_SCAN_WORDS:size }, origin), reference);
    }
  }
});
