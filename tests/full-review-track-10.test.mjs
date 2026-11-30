import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { getHexEngineExports, resetHexEngineForTest } from '../js/core/hex-engine-wasm.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEX_OK = 0;
const HEX_ERR_INVALID_ARG = 1;

function fnv1a32Pack(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = (i >= 0x1c && i < 0x20) ? 0 : bytes[i];
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function fnv1a64Bytes(bytes) {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= BigInt(bytes[i]);
    h = (h * prime) & mask;
  }
  return h;
}

function buildMinimalElf64(totalSize) {
  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);
  // EI_MAG = 0x7f 'E' 'L' 'F', ELFCLASS64 (2), ELFDATA2LSB (1), EV_CURRENT (1)
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2;
  buf[5] = 1;
  buf[6] = 1;
  dv.setUint16(16, 2, true); // e_type = ET_EXEC
  dv.setUint16(18, 183, true); // e_machine = EM_AARCH64
  dv.setUint32(20, 1, true); // e_version
  dv.setBigUint64(24, 0x400000n, true); // e_entry
  dv.setUint16(52, 64, true); // e_ehsize
  return buf;
}

function buildValidHsig1Pack(patternBytes, symName = 'test_fn') {
  const nameBytes = new TextEncoder().encode(symName + '\0');
  const entriesOff = 32;
  const entrySize = 96;
  const strPoolOff = entriesOff + entrySize;
  const totalSize = strPoolOff + nameBytes.length;
  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);

  // Header (32B)
  buf[0] = 0x48; buf[1] = 0x53; buf[2] = 0x49; buf[3] = 0x47; // "HSIG"
  dv.setUint16(0x04, 1, true); // version
  dv.setUint16(0x06, 1, true); // arch_mask = ARM64
  dv.setUint32(0x08, 1, true); // entry_count
  dv.setUint32(0x0c, entriesOff, true);
  dv.setUint32(0x10, strPoolOff, true);
  dv.setUint32(0x14, nameBytes.length, true);
  dv.setUint32(0x18, totalSize, true);

  // Entry 0 (96B)
  const hash64 = fnv1a64Bytes(patternBytes);
  dv.setBigUint64(entriesOff + 0x00, hash64, true);
  dv.setUint32(entriesOff + 0x08, 0, true); // name_off
  dv.setUint16(entriesOff + 0x0c, symName.length, true); // name_len
  dv.setUint16(entriesOff + 0x14, 0, true); // flags
  buf[entriesOff + 0x16] = 1; // arch = ARM64
  buf[entriesOff + 0x17] = patternBytes.length; // prologue_len
  dv.setUint16(entriesOff + 0x18, patternBytes.length, true); // min_func_len
  dv.setUint16(entriesOff + 0x1a, 1, true); // lib_id
  dv.setUint16(entriesOff + 0x1c, 900, true); // base_confidence
  for (let i = 0; i < patternBytes.length; i += 1) {
    buf[entriesOff + 0x20 + i] = patternBytes[i];
    buf[entriesOff + 0x40 + i] = 0xff;
  }

  // String pool
  buf.set(nameBytes, strPoolOff);

  // Checksum
  dv.setUint32(0x1c, fnv1a32Pack(buf), true);
  return buf;
}

test('Track 10 WASM artifact invariants: 0 imports and within raw/gzip budgets', () => {
  const wasmBytes = fs.readFileSync(path.join(ROOT, 'wasm/hex_engine.wasm'));
  const mod = new WebAssembly.Module(wasmBytes);
  assert.deepEqual(WebAssembly.Module.imports(mod), []);
  const maxRaw = Math.floor(1.65 * 1024 * 1024);
  const maxGzip = 600 * 1024;
  const gzipLen = gzipSync(wasmBytes, { level: 9 }).length;
  assert.ok(wasmBytes.length <= maxRaw, `raw ${wasmBytes.length} > ${maxRaw}`);
  assert.ok(gzipLen <= maxGzip, `gzip ${gzipLen} > ${maxGzip}`);
});

test('T10-1: cfg_engine, loop_engine, and type_arena use disjoint memory regions without aliasing __heap_base', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  assert.ok(ex);

  const heapBase = ex.get_heap_base() >>> 0;
  assert.equal(ex.hex_type_arena_init(), HEX_OK);
  const slotPtr = ex.hex_type_arena_alloc_slot(0, 4096) >>> 0;
  assert.ok(slotPtr >= heapBase, `type_arena slot (${slotPtr}) should reside at/above __heap_base (${heapBase})`);

  // Write a canary pattern into type_arena slot 0
  const mem = new Uint8Array(ex.memory.buffer);
  for (let i = 0; i < 64; i += 1) mem[slotPtr + i] = (0xa5 ^ i) & 0xff;

  // Run CFG analysis
  ex.cfg_reset();
  const cfgOffPtr = ex.cfg_alloc(12) >>> 0;
  const cfgDstPtr = ex.cfg_alloc(8) >>> 0;
  assert.ok(cfgOffPtr > 0 && cfgOffPtr < heapBase, `cfg_alloc (${cfgOffPtr}) must use dedicated static arena below __heap_base (${heapBase})`);
  const dv1 = new DataView(ex.memory.buffer);
  // 2-node loop: 0 -> 1, 1 -> 0
  dv1.setUint32(cfgOffPtr + 0, 0, true);
  dv1.setUint32(cfgOffPtr + 4, 1, true);
  dv1.setUint32(cfgOffPtr + 8, 2, true);
  dv1.setInt32(cfgDstPtr + 0, 1, true);
  dv1.setInt32(cfgDstPtr + 4, 0, true);
  assert.equal(ex.cfg_analyze(2, cfgOffPtr, cfgDstPtr, 0, 0), HEX_OK);
  const cfgReachPtr = ex.cfg_get_result_ptr(0) >>> 0;
  assert.ok(cfgReachPtr > 0 && cfgReachPtr < heapBase);

  // Run Loop analysis while CFG results and type_arena are live
  ex.hex_loop_reset();
  const loopOffPtr = ex.hex_loop_alloc(12) >>> 0;
  const loopDstPtr = ex.hex_loop_alloc(8) >>> 0;
  assert.ok(loopOffPtr > 0 && loopOffPtr < heapBase, `hex_loop_alloc (${loopOffPtr}) must use dedicated static arena below __heap_base (${heapBase})`);
  assert.notEqual(loopOffPtr, cfgOffPtr, 'cfg_engine and loop_engine must not share the same base address');
  const dv2 = new DataView(ex.memory.buffer);
  dv2.setUint32(loopOffPtr + 0, 0, true);
  dv2.setUint32(loopOffPtr + 4, 1, true);
  dv2.setUint32(loopOffPtr + 8, 2, true);
  dv2.setInt32(loopDstPtr + 0, 1, true);
  dv2.setInt32(loopDstPtr + 4, 0, true);
  assert.equal(ex.hex_loop_analyze(2, loopOffPtr, loopDstPtr, 0, 0, 0, 0), HEX_OK);
  assert.equal(ex.hex_loop_get_ptr(3), 1, 'should detect 1 natural loop');

  // Verify CFG results and type_arena canary remain completely intact
  const memAfter = new Uint8Array(ex.memory.buffer);
  assert.equal(memAfter[cfgReachPtr + 0], 1);
  assert.equal(memAfter[cfgReachPtr + 1], 1);
  for (let i = 0; i < 64; i += 1) {
    assert.equal(memAfter[slotPtr + i], (0xa5 ^ i) & 0xff, `type_arena canary corrupted at byte ${i}`);
  }
});

test('T10-H1: hex_hexsig_mount rejects entries_off > pack_len without uint32 underflow or OOB read', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  ex.hex_engine_scratch_reset();

  const pack = new Uint8Array(64);
  const dv = new DataView(pack.buffer);
  pack[0] = 0x48; pack[1] = 0x53; pack[2] = 0x49; pack[3] = 0x47; // "HSIG"
  dv.setUint16(0x04, 1, true); // version
  dv.setUint16(0x06, 1, true); // arch_mask = ARM64
  dv.setUint32(0x08, 1, true); // entry_count = 1
  dv.setUint32(0x0c, 0xffffffa0, true); // entries_off > pack_len (8B aligned, wraps entries_end to 0)
  dv.setUint32(0x10, 32, true); // str_pool_off
  dv.setUint32(0x14, 0, true); // str_pool_len
  dv.setUint32(0x18, 64, true); // total_size
  dv.setUint32(0x1c, fnv1a32Pack(pack), true);

  const ptr = ex.hex_engine_scratch_alloc(64) >>> 0;
  new Uint8Array(ex.memory.buffer).set(pack, ptr);
  const st = ex.hex_hexsig_mount(ptr, 64);
  assert.equal(st, HEX_ERR_INVALID_ARG);
});

test('T10-H2: hex_scan_high_entropy_windows handles huge step without uint32 overflow or infinite loop', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  ex.hex_engine_scratch_reset();

  const dataPtr = ex.hex_engine_scratch_alloc(64) >>> 0;
  const outPtr = ex.hex_engine_scratch_alloc(128) >>> 0;
  const mem = new Uint8Array(ex.memory.buffer);
  for (let i = 0; i < 64; i += 1) mem[dataPtr + i] = (i * 7 + 13) & 0xff;

  const hits = ex.hex_scan_high_entropy_windows(dataPtr, 64, 32, 0xfffffff0, 0, outPtr, 16);
  assert.equal(hits, 1);
  const dv = new DataView(ex.memory.buffer);
  assert.equal(dv.getUint32(outPtr, true), 0);
});

test('T10-H3: hex_image_close reclaims g_image_arena when all handles are closed', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  const elfSize = 900 * 1024; // 900 KiB; 4x = 3.6 MiB > 2 MiB fixed arena
  const elf = buildMinimalElf64(elfSize);

  for (let iter = 0; iter < 4; iter += 1) {
    ex.hex_engine_scratch_reset();
    const inPtr = ex.hex_image_alloc_input(elfSize) >>> 0;
    assert.ok(inPtr > 0, `hex_image_alloc_input failed on iteration ${iter}`);
    new Uint8Array(ex.memory.buffer).set(elf, inPtr);
    const handlePtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    const openSt = ex.hex_image_open(inPtr, elfSize, handlePtr);
    assert.equal(openSt, HEX_OK, `hex_image_open failed on iteration ${iter} with status ${openSt}`);
    const handle = new DataView(ex.memory.buffer).getUint32(handlePtr, true);
    assert.ok(handle > 0);
    assert.equal(ex.hex_image_close(handle), HEX_OK);
  }
});

test('T10-H4: hex_identity_reset and hex_image_scratch_reset clear g_rodata_ptr to prevent Use-After-Reset', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();

  // ARM64 function at 0x10000:
  //   ADRP X0, #0x20000   -> 0x90000080 (imm = 0x10 pages = 0x10000; 0x10000 + 0x10000 = 0x20000)
  //   LDR  X0, [X0]       -> 0xf9400000
  //   RET                 -> 0xd65f03c0
  const words = new Uint32Array([0x90000080, 0xf9400000, 0xd65f03c0]);

  function decompileWithReset(resetFn, allocFn) {
    ex.hex_engine_scratch_reset();
    const roPtr = ex.hex_engine_scratch_alloc(16) >>> 0;
    const dv = new DataView(ex.memory.buffer);
    dv.setBigUint64(roPtr, 0x1122334455667788n, true);
    ex.hex_engine_decompile_set_rodata_slice(0x20000, 0, roPtr, 16);

    // Reset shared scratch via the alternate subsystem reset
    resetFn();

    // Overwrite reused scratch memory with a different sentinel value
    const reusePtr = allocFn(16) >>> 0;
    assert.equal(reusePtr, roPtr, 'reused scratch should start at the same base after reset');
    new DataView(ex.memory.buffer).setBigUint64(reusePtr, 0xdeadbeefcafebaben, true);

    const codePtr = ex.hex_engine_scratch_alloc(words.byteLength) >>> 0;
    new Uint8Array(ex.memory.buffer).set(new Uint8Array(words.buffer), codePtr);
    const st = ex.hex_engine_decompile_arm64(codePtr, words.length, 0x10000n, 0, 0, 0);
    assert.equal(st, HEX_OK);
    const txtPtr = ex.hex_engine_decompile_get_text_ptr() >>> 0;
    const txtLen = ex.hex_engine_decompile_get_text_len() >>> 0;
    const text = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, txtPtr, txtLen));
    assert.ok(!text.toLowerCase().includes('deadbeefcafebabe'), `dangling rodata leaked reused scratch: ${text}`);
  }

  decompileWithReset(() => ex.hex_identity_reset(), (n) => ex.hex_identity_alloc(n));
  decompileWithReset(() => ex.hex_image_scratch_reset(), (n) => ex.hex_image_scratch_alloc(n));
});

test('T10-M1: hex_hexsig_mount copies into HEX_ARENA_SLOT_HSIG1 and enforces arena_generation', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  ex.hex_type_arena_init();
  ex.hex_engine_scratch_reset();

  // Simple 8-byte ARM64 sequence: MOV X0, #1 (0xd2800020); RET (0xd65f03c0)
  const code = new Uint8Array(8);
  const cdv = new DataView(code.buffer);
  cdv.setUint32(0, 0xd2800020, true);
  cdv.setUint32(4, 0xd65f03c0, true);
  const pack = buildValidHsig1Pack(code, 'my_sig_fn');

  const scratchPackPtr = ex.hex_engine_scratch_alloc(pack.length) >>> 0;
  new Uint8Array(ex.memory.buffer).set(pack, scratchPackPtr);
  assert.equal(ex.hex_hexsig_mount(scratchPackPtr, pack.length), HEX_OK);

  // Destroy caller's scratch copy completely
  new Uint8Array(ex.memory.buffer).fill(0, scratchPackPtr, scratchPackPtr + pack.length);
  ex.hex_engine_scratch_reset();

  // Match must still succeed from owned HEX_ARENA_SLOT_HSIG1 copy
  const codePtr = ex.hex_engine_scratch_alloc(8) >>> 0;
  const resPtr = ex.hex_engine_scratch_alloc(32) >>> 0;
  new Uint8Array(ex.memory.buffer).set(code, codePtr);
  assert.equal(ex.hex_hexsig_match_fn(codePtr, 8, 1, resPtr), HEX_OK);
  const resDv = new DataView(ex.memory.buffer);
  assert.equal(resDv.getUint32(resPtr + 8, true), 0, 'expected entry_index 0');
  assert.equal(resDv.getUint8(resPtr + 0x1c), 1, 'expected HEX_SIG_MATCH_PROLOGUE');

  // Resetting HEX_ARENA_SLOT_HSIG1 (slot 4) must invalidate the mounted pack via arena_generation
  assert.equal(ex.hex_type_arena_reset_slot(4), HEX_OK);
  assert.equal(ex.hex_hexsig_match_fn(codePtr, 8, 1, resPtr), HEX_ERR_INVALID_ARG);
});

test('T10-M2: cfg_reset and failed cfg_analyze zero g_wasm_result', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();

  ex.cfg_reset();
  const offPtr = ex.cfg_alloc(8) >>> 0;
  const dv = new DataView(ex.memory.buffer);
  dv.setUint32(offPtr + 0, 0, true);
  dv.setUint32(offPtr + 4, 0, true);
  assert.equal(ex.cfg_analyze(1, offPtr, 0, 0, 0), HEX_OK);
  assert.ok((ex.cfg_get_result_ptr(0) >>> 0) !== 0);
  assert.equal(ex.cfg_get_result_ptr(14), 1);

  // cfg_reset must zero all result fields
  ex.cfg_reset();
  assert.equal(ex.cfg_get_result_ptr(0), 0);
  assert.equal(ex.cfg_get_result_ptr(14), 0);

  // Re-run valid analysis then trigger a failing cfg_analyze
  const offPtr2 = ex.cfg_alloc(8) >>> 0;
  const dv2 = new DataView(ex.memory.buffer);
  dv2.setUint32(offPtr2 + 0, 0, true);
  dv2.setUint32(offPtr2 + 4, 0, true);
  assert.equal(ex.cfg_analyze(1, offPtr2, 0, 0, 0), HEX_OK);
  assert.ok((ex.cfg_get_result_ptr(0) >>> 0) !== 0);

  assert.equal(ex.cfg_analyze(1, 1, 0, 0, 0), HEX_ERR_INVALID_ARG);
  assert.equal(ex.cfg_get_result_ptr(0), 0);
  assert.equal(ex.cfg_get_result_ptr(14), 0);
});

test('T10-M3: CLI entrypoints use pathToFileURL instead of file:// template interpolation', () => {
  const ghidraSrc = fs.readFileSync(path.join(ROOT, 'tools/decompiler/ghidra-diff.mjs'), 'utf8');
  const policySrc = fs.readFileSync(path.join(ROOT, 'tools/validation/generated-output-policy.mjs'), 'utf8');
  assert.ok(ghidraSrc.includes('pathToFileURL(path.resolve(process.argv[1])).href'));
  assert.ok(!ghidraSrc.includes('file://${process.argv[1]}'));
  assert.ok(policySrc.includes('pathToFileURL(path.resolve(process.argv[1])).href'));
  assert.ok(!policySrc.includes('file://${process.argv[1]}'));

  const run = spawnSync(process.execPath, [path.join(ROOT, 'tools/validation/generated-output-policy.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_EVENT_NAME: '', GITHUB_HEAD_REF: '', GITHUB_BASE_REF: '' },
  });
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), 'enforce');
});

test('T10-L1 & T10-L2: fetch-large-fixtures enforces stream size cap early and tmp-2891.py is removed', () => {
  const fetchSrc = fs.readFileSync(path.join(ROOT, 'tools/fetch-large-fixtures.mjs'), 'utf8');
  assert.match(fetchSrc, /if\s*\(\s*received\s*>\s*fixture\.size\s*\)[\s\S]{0,160}controller\.error\(/);
  assert.equal(fs.existsSync(path.join(ROOT, 'tools/tmp-2891.py')), false);
});
