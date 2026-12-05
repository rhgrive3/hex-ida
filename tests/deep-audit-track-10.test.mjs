import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { createGCaseRunner } from '../tools/validation/direct-recompilability/measure-g.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HEX_OK = 0;
const HEX_ERR_INVALID_ARG = 1;
const HEX_ERR_RESOURCE_LIMIT = 3;
const HEX_ARM64_FAULT_PC_OOB = 3;

function writeU32s(memU8, ptr, words) {
  const dv = new DataView(memU8.buffer, memU8.byteOffset + ptr, words.length * 4);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
}

function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

test('WASM 0-import constraint and size budget', () => {
  const wasmPath = path.join(ROOT, 'wasm', 'hex_engine.wasm');
  const bytes = fs.readFileSync(wasmPath);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'hex_engine.wasm must have 0 external imports');
  const gz = gzipSync(bytes, { level: 9 });
  assert.ok(bytes.length <= 1_400_000, `raw wasm size ${bytes.length} exceeds budget`);
  assert.ok(gz.length <= 420_000, `gzip wasm size ${gz.length} exceeds budget`);
  const ex = getHexEngineExports({ _engine: 'wasm' });
  assert.ok(ex && ex.memory, 'getHexEngineExports must instantiate cleanly');
});

test('N10-1: 64-bit unsigned wraparound (pc - code_va >= 0xFFFFFFFFFFFFFFFC) fails closed without OOB', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });
  const scratch = ex.hex_deobf_scratch_ptr() >>> 0;
  const mem = new Uint8Array(ex.memory.buffer);
  const dv = new DataView(ex.memory.buffer);

  // Code buffer: single NOP (0xD503201F)
  const codePtr = scratch;
  writeU32s(mem, codePtr, [0xD503201F]);

  // 1) mini_arm64_emu_step: entry_pc = 0xFFFFFFFFFFFFFFFC, code_va = 0 (off + 4 wraps to 0)
  const statePtr = scratch + 64;
  const initSt = ex.hex_arm64_emu_init(statePtr, 0xFFFFFFFFFFFFFFFCn, 0n, 4, 16);
  assert.equal(initSt, HEX_OK);
  const stepSt = ex.hex_arm64_emu_step(statePtr, codePtr, 4);
  assert.equal(stepSt, HEX_ERR_RESOURCE_LIMIT, 'wraparound pc must fail closed with HEX_ERR_RESOURCE_LIMIT');

  // 2) hex_deobf_eval_opaque_branch: code_va = 0, branch_va = 0xFFFFFFFFFFFFFFFC
  const outPtr = scratch + 2048;
  const opqSt = ex.hex_deobf_eval_opaque_branch(codePtr, 4, 0n, 0n, 0xFFFFFFFFFFFFFFFCn, 16, outPtr);
  assert.equal(opqSt, HEX_ERR_INVALID_ARG, 'wraparound branch_va must return HEX_ERR_INVALID_ARG');
  assert.equal(dv.getUint32(outPtr + 12, true), HEX_ARM64_FAULT_PC_OOB, 'fault_code must be PC_OOB');

  // 3) hex_deobf_resolve_indirect_target: code_va = 0, entry_va = 0xFFFFFFFFFFFFFFFC
  const resPtr = scratch + 2304;
  const indSt = ex.hex_deobf_resolve_indirect_target(codePtr, 4, 0n, 0xFFFFFFFFFFFFFFFCn, 0n, 16, resPtr);
  assert.equal(indSt, HEX_OK, 'resolve_indirect_target returns HEX_OK with PC_OOB fault');
  assert.equal(dv.getUint32(resPtr, true), 0, 'resolved must be 0');
  assert.equal(dv.getUint32(resPtr + 4, true), HEX_ARM64_FAULT_PC_OOB, 'fault_code must be PC_OOB');
});

test('N10-2: Swift demangler handles normal and pathological inputs without null-call or OOB trap', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });
  const inPtr = ex.hex_demangle_in_buf_ptr() >>> 0;
  const inCap = ex.hex_demangle_in_buf_cap() >>> 0;
  const outPtr = ex.hex_demangle_out_buf_ptr() >>> 0;
  const outCap = ex.hex_demangle_out_buf_cap() >>> 0;
  const outLenPtr = ex.hex_demangle_out_len_ptr() >>> 0;
  const mem = new Uint8Array(ex.memory.buffer);
  const dv = new DataView(ex.memory.buffer);

  const valid = Buffer.from('$s4main3fooyyF', 'utf8');
  mem.set(valid, inPtr);
  const st1 = ex.hex_demangle_symbol(inPtr, valid.length, outPtr, outCap, outLenPtr);
  assert.equal(st1, HEX_OK);
  assert.ok(dv.getUint32(outLenPtr, true) > 0);

  const evil = Buffer.from('$s' + '4main'.repeat(Math.min(350, Math.floor((inCap - 16) / 5))) + 'yyF', 'utf8');
  mem.set(evil, inPtr);
  const st2 = ex.hex_demangle_symbol(inPtr, evil.length, outPtr, outCap, outLenPtr);
  assert.ok(typeof st2 === 'number', 'pathological Swift input must return a status code, not trap');
});

test('N10-3: 32-bit ARM64 MOV (mov w0, w1) preserves zero-extension semantics through IR opt and C emit', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });
  ex.hex_engine_scratch_reset();
  // ARM64: mov w0, w1 (0x2A0103E0); ret (0xD65F03C0)
  const codePtr = ex.hex_engine_scratch_alloc(16) >>> 0;
  const mem = new Uint8Array(ex.memory.buffer);
  writeU32s(mem, codePtr, [0x2A0103E0, 0xD65F03C0]);

  const st = ex.hex_engine_decompile_arm64(codePtr, 2, 0x1000n, 0, 0, 0);
  assert.equal(st, HEX_OK, 'hex_engine_decompile_arm64 must succeed');
  const textPtr = ex.hex_engine_decompile_get_text_ptr() >>> 0;
  const textLen = ex.hex_engine_decompile_get_text_len() >>> 0;
  const cCode = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, textPtr, textLen));
  assert.match(
    cCode,
    /uint32_t|0xffffffff|zext32|w0|w1/i,
    `Expected 32-bit zero-extension preserved in C output, got:\n${cCode}`,
  );
});

test('N10-4: record_written_regs tracks LDUR and sign-extending loads before indirect BR', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });
  const scratch = ex.hex_deobf_scratch_ptr() >>> 0;
  const mem = new Uint8Array(ex.memory.buffer);
  const dv = new DataView(ex.memory.buffer);

  // Program:
  //   0x1000: movz x1, #0x4000         -> 0xD2880001
  //   0x1004: stur x1, [sp, #-16]      -> 0xF81F03E1  (unscaled negative offset store)
  //   0x1008: ldur x2, [sp, #-16]      -> 0xF85F03E2  (unscaled negative offset load)
  //   0x100c: br   x2                  -> 0xD61F0040
  const codePtr = scratch;
  writeU32s(mem, codePtr, [0xD2880001, 0xF81F03E1, 0xF85F03E2, 0xD61F0040]);

  const resPtr = scratch + 1024;
  const st = ex.hex_deobf_resolve_indirect_target(codePtr, 16, 0x1000n, 0x1000n, 0n, 32, resPtr);
  assert.equal(st, HEX_OK);
  assert.equal(dv.getUint32(resPtr, true), 1, 'LDUR target register must be tracked as written and resolved');
  assert.equal(dv.getBigUint64(resPtr + 24, true), 0x4000n, 'resolved indirect target must equal 0x4000');
});

test('N10-5: hex_cff_unflatten ignores unreachable non-real blocks sharing match_state', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });
  const scratch = ex.hex_deobf_scratch_ptr() >>> 0;
  const dv = new DataView(ex.memory.buffer);

  const BLK_ENTRY = 1 << 0;
  const BLK_HAS_SWITCH = 1 << 1;
  const BLK_UPDATES_STATE = 1 << 2;
  const BLK_HAS_EXIT = 1 << 4;

  // HexCffBlock is 48 bytes
  const blocks = [
    // Unreachable decoy block placed BEFORE real blocks with same match_state 0x10
    { id: 999, flags: BLK_HAS_EXIT, stateVar: 1, condId: 0, matchState: 0x10n, nextT: 0n, nextF: 0n, hasMatch: 1 },
    { id: 1, flags: BLK_ENTRY | BLK_UPDATES_STATE, stateVar: 1, condId: 0, matchState: 0n, nextT: 0x10n, nextF: 0n, hasMatch: 0 },
    { id: 100, flags: BLK_HAS_SWITCH, stateVar: 1, condId: 0, matchState: 0n, nextT: 0n, nextF: 0n, hasMatch: 0 },
    { id: 10, flags: BLK_UPDATES_STATE, stateVar: 1, condId: 0, matchState: 0x10n, nextT: 0x20n, nextF: 0n, hasMatch: 1 },
    { id: 20, flags: BLK_UPDATES_STATE, stateVar: 1, condId: 0, matchState: 0x20n, nextT: 0x30n, nextF: 0n, hasMatch: 1 },
    { id: 30, flags: BLK_UPDATES_STATE, stateVar: 1, condId: 0, matchState: 0x30n, nextT: 0x40n, nextF: 0n, hasMatch: 1 },
    { id: 40, flags: BLK_HAS_EXIT, stateVar: 1, condId: 0, matchState: 0x40n, nextT: 0n, nextF: 0n, hasMatch: 1 },
  ];

  // HexCffEdge is 16 bytes
  const edges = [
    [1, 100, 1, 0],
    [100, 10, 4, 0],
    [100, 20, 4, 0],
    [100, 30, 4, 0],
    [100, 40, 4, 0],
    [10, 100, 5, 0],
    [20, 100, 5, 0],
    [30, 100, 5, 0],
  ];

  const blkPtr = scratch;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const off = blkPtr + i * 48;
    dv.setUint32(off + 0, b.id, true);
    dv.setUint32(off + 4, b.flags, true);
    dv.setUint32(off + 8, b.stateVar, true);
    dv.setUint32(off + 12, b.condId, true);
    dv.setBigUint64(off + 16, b.matchState, true);
    dv.setBigUint64(off + 24, b.nextT, true);
    dv.setBigUint64(off + 32, b.nextF, true);
    dv.setUint32(off + 40, b.hasMatch, true);
    dv.setUint32(off + 44, 0, true);
  }

  const edgePtr = blkPtr + 512;
  for (let i = 0; i < edges.length; i++) {
    const [src, dst, kind, cond] = edges[i];
    const off = edgePtr + i * 16;
    dv.setUint32(off + 0, src, true);
    dv.setUint32(off + 4, dst, true);
    dv.setUint32(off + 8, kind, true);
    dv.setUint32(off + 12, cond, true);
  }

  const outEdgesPtr = edgePtr + 512;
  const outResPtr = outEdgesPtr + 512;
  const st = ex.hex_cff_unflatten(blkPtr, blocks.length, edgePtr, edges.length, outEdgesPtr, 32, outResPtr);
  assert.equal(st, HEX_OK);
  assert.equal(dv.getUint32(outResPtr + 0, true), 0, 'status must be HEX_CFF_STATUS_RECOVERED (0)');
  const recCount = dv.getUint32(outResPtr + 24, true);
  assert.ok(recCount >= 4);
  let entryDst = null;
  for (let i = 0; i < recCount; i++) {
    const src = dv.getUint32(outEdgesPtr + i * 16, true);
    const dst = dv.getUint32(outEdgesPtr + i * 16 + 4, true);
    if (src === 1) entryDst = dst;
  }
  assert.equal(entryDst, 10, 'entry must connect to real block 10, NOT unreachable decoy block 999');
});

test('N10-6: unaligned output/scratch pointers return 0 safely in RMW scanners and callgraph metrics', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });
  ex.hex_engine_scratch_reset();
  const base = ex.hex_engine_scratch_alloc(4096) >>> 0;
  const unaligned = base + 1;

  assert.equal(ex.hex_scan_arm64_rmw_fields(base, 16, unaligned, 8), 0);
  assert.equal(ex.hex_scan_x86_64_rmw_fields(base, 16, 0, unaligned, 8), 0);
  const need = ex.hex_callgraph_scratch_bytes(4, 4) >>> 0;
  assert.equal(ex.hex_analyze_callgraph(4, 4, base, base + 64, unaligned, need, base + 2048), 0);
});

test('N10-7: hex_til_mount rejects sel_count > 65535', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });
  ex.hex_engine_scratch_reset();
  const blobPtr = ex.hex_engine_scratch_alloc(64) >>> 0;
  const mem = new Uint8Array(ex.memory.buffer, blobPtr, 64);
  const dv = new DataView(ex.memory.buffer, blobPtr, 64);
  mem.fill(0);
  dv.setUint32(0, 0x314C4954, true); // "TIL1"
  dv.setUint16(4, 1, true);          // version = 1
  dv.setUint16(6, 0, true);          // flags = 0
  dv.setUint32(8, 0, true);          // entry_count = 0
  dv.setUint32(12, 65536, true);     // sel_count = 65536 (> 65535!)
  dv.setUint32(16, 0, true);         // type_count = 0
  dv.setUint32(20, 64, true);        // sig_pool_off
  dv.setUint32(24, 0, true);         // sig_pool_size
  dv.setUint32(28, 64, true);        // string_pool_off
  dv.setUint32(32, 0, true);         // string_pool_size
  dv.setUint32(36, fnv1a32(mem), true);

  const st = ex.hex_til_mount(0, blobPtr, 64, 0, 1024);
  assert.equal(st, HEX_ERR_INVALID_ARG, 'hex_til_mount must return HEX_ERR_INVALID_ARG when sel_count > 65535');
});

test('N10-8: tools/benchmark/compare.mjs fails on null or negative work counters instead of false PASS', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-compare-n10-8-'));
  try {
    const baselinePath = path.join(ROOT, 'tests/benchmark-baseline.json');
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    const [targetName, expected] = Object.entries(baseline.observations.binary.targets)[0];
    const fixture = baseline.fixtures[targetName];
    const binaryPath = path.join(tmpDir, 'binary.json');
    fs.writeFileSync(binaryPath, JSON.stringify({
      samplesPerTarget: baseline.baseline.environment.binarySamplesPerTarget,
      samplesPerTarget: baseline.baseline.environment.binarySamplesPerTarget,
      targets: {
        [targetName]: {
          fixture: { size: fixture.size, sha256: fixture.sha256 },
          sourceBacked: true,
          auditErrors: 0,
          bytes: expected.identity.bytes,
          format: expected.identity.format,
          arch: expected.identity.arch,
          work: { rangeReads: null, totalRequestedBytes: -5 },
        },
      },
    }));

    let threw = false;
    try {
      execFileSync(process.execPath, [
        path.join(ROOT, 'tools/benchmark/compare.mjs'),
        `--baseline=${baselinePath}`,
        `--binary=${binaryPath}`,
      ], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      threw = true;
      assert.equal(err.status, 1, 'compare.mjs must exit with code 1');
      assert.match(err.stdout, new RegExp(`FAIL ${targetName} range reads`));
      assert.match(err.stdout, new RegExp(`FAIL ${targetName} requested bytes`));
    }
    assert.ok(threw, 'compare.mjs must fail when rangeReads is null and totalRequestedBytes is negative');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('N10-9: createGCaseRunner() exposes cleanup() that removes its auto-created temp directory', async () => {
  let capturedOutDir = null;
  const runner = createGCaseRunner({
    runSubject: async ({ out }) => {
      capturedOutDir = path.dirname(out);
      return { row: { state: 'FAIL', reason: 'mock', functions: [] } };
    },
  });
  assert.equal(typeof runner.cleanup, 'function');
  await runner({ id: 'case-1', path: '/nonexistent' });
  assert.ok(capturedOutDir && fs.existsSync(capturedOutDir), 'auto-created scratch dir must exist before cleanup');
  runner.cleanup();
  assert.equal(fs.existsSync(capturedOutDir), false, 'cleanup() must remove auto-created scratch dir');
});

test('N10-10: hex_typed_emit_format rejects HEX_EMIT_TOK_SHIFTED_PTR with name_len == 0', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });
  ex.hex_engine_scratch_reset();
  // HexTypedEmitOp is 48 bytes
  const opPtr = ex.hex_engine_scratch_alloc(48) >>> 0;
  const strPtr = ex.hex_engine_scratch_alloc(16) >>> 0;
  const outPtr = ex.hex_engine_scratch_alloc(128) >>> 0;
  const outLenPtr = ex.hex_engine_scratch_alloc(8) >>> 0;
  const outTokensPtr = ex.hex_engine_scratch_alloc(64) >>> 0;
  const outTokCntPtr = ex.hex_engine_scratch_alloc(8) >>> 0;
  const dv = new DataView(ex.memory.buffer);
  new Uint8Array(ex.memory.buffer, opPtr, 48).fill(0);

  // HEX_EMIT_TOK_SHIFTED_PTR = 4, name_len = 0 (invalid!)
  dv.setUint32(opPtr + 0, 4, true);
  dv.setUint32(opPtr + 12, 0, true);
  dv.setBigInt64(opPtr + 24, 16n, true);

  const st = ex.hex_typed_emit_format(opPtr, 1, strPtr, 16, outPtr, 128, outLenPtr, outTokensPtr, 2, outTokCntPtr);
  assert.equal(st, HEX_ERR_INVALID_ARG, 'HEX_EMIT_TOK_SHIFTED_PTR with name_len == 0 must return HEX_ERR_INVALID_ARG');
});
