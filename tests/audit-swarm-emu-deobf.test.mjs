import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  HEX_EMU_MAX_STUB_LEN,
  HEX_EMU_PROT,
  HEX_EMU_STOP_REASON,
  HEX_EMU_STUB_KIND,
  MiniArm64Emu,
  runMiniArm64Emu,
} from '../js/targets/architecture/arm64/mini-arm64-emu.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function u32WordsToBytes(words) {
  const out = new Uint8Array(words.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return out;
}

// =============================================================================
// 1. JS MiniArm64Emu: prot.X check before WASM fast path
// =============================================================================
test('runMiniArm64Emu never routes non-executable (prot=R) segment to WASM fast path', () => {
  // movz x0, #0x42; ret
  const code = u32WordsToBytes([0xd2800840, 0xd65f03c0]);
  const res = runMiniArm64Emu(
    [{ va: 0x10000n, bytes: code, prot: HEX_EMU_PROT.R }],
    [],
    { _engine: 'wasm', preferWasm: true, entryVa: 0x10000n },
  );
  assert.equal(res.engine, 'js');
  assert.equal(res.stopReason, HEX_EMU_STOP_REASON.UNSUPPORTED_INSN);
  assert.equal(res.partialRun, true);
  assert.equal(res.stepsUsed, 0);
  assert.notEqual(res.x0, 0x42n);
});

// =============================================================================
// 2. JS MiniArm64Emu: flagsKnown tracking (B.cond / CSEL before flag-setting)
// =============================================================================
test('MiniArm64Emu halts with UNINIT_READ on B.cond/CSEL before flags are set, and honors initialFlags', () => {
  // b.eq +8; movz x0, #1; ret
  const bcondCode = u32WordsToBytes([0x54000040, 0xd2800020, 0xd65f03c0]);
  const uninitB = runMiniArm64Emu(
    [{ va: 0x10000n, bytes: bcondCode, prot: HEX_EMU_PROT.R | HEX_EMU_PROT.X }],
    [],
    { entryVa: 0x10000n },
  );
  assert.equal(uninitB.stopReason, HEX_EMU_STOP_REASON.UNINIT_READ);
  assert.equal(uninitB.partialRun, true);

  // Explicit initialFlags: { Z: 1 } allows B.EQ to take the branch cleanly
  const initFlagsB = runMiniArm64Emu(
    [{ va: 0x10000n, bytes: bcondCode, prot: HEX_EMU_PROT.R | HEX_EMU_PROT.X }],
    [],
    { entryVa: 0x10000n, initialFlags: { Z: 1 } },
  );
  assert.equal(initFlagsB.stopReason, HEX_EMU_STOP_REASON.RETURN_OK);
  assert.equal(initFlagsB.partialRun, false);
  assert.equal(initFlagsB.x0, null); // skipped movz x0, #1

  // csel x0, x1, x2, eq; ret (without prior flag-setting) -> UNINIT_READ
  const cselCode = u32WordsToBytes([0x9a820020, 0xd65f03c0]);
  const uninitCsel = runMiniArm64Emu(
    [{ va: 0x10000n, bytes: cselCode, prot: HEX_EMU_PROT.R | HEX_EMU_PROT.X }],
    [],
    { entryVa: 0x10000n, initialRegs: { 1: 10n, 2: 20n } },
  );
  assert.equal(uninitCsel.stopReason, HEX_EMU_STOP_REASON.UNINIT_READ);
  assert.equal(uninitCsel.partialRun, true);

  // After CMP (SUBS XZR, X1, #10), B.EQ and CSEL succeed
  const cmpThenB = u32WordsToBytes([
    0xf100283f, // cmp x1, #10
    0x9a820020, // csel x0, x1, x2, eq
    0xd65f03c0, // ret
  ]);
  const okRes = runMiniArm64Emu(
    [{ va: 0x10000n, bytes: cmpThenB, prot: HEX_EMU_PROT.R | HEX_EMU_PROT.X }],
    [],
    { entryVa: 0x10000n, initialRegs: { 1: 10n, 2: 20n } },
  );
  assert.equal(okRes.stopReason, HEX_EMU_STOP_REASON.RETURN_OK);
  assert.equal(okRes.x0, 10n);
});

// =============================================================================
// 3. JS MiniArm64Emu: strlen stub stops with STEP_LIMIT / partialRun when hitting HEX_EMU_MAX_STUB_LEN
// =============================================================================
test('MiniArm64Emu strlen stub reports STEP_LIMIT and partialRun=true when hitting HEX_EMU_MAX_STUB_LEN without NUL', () => {
  // blr x8; ret
  const code = u32WordsToBytes([0xd63f0100, 0xd65f03c0]);
  const nonTerm = new Uint8Array(HEX_EMU_MAX_STUB_LEN + 16);
  nonTerm.fill(0x41); // 'A', no NUL byte in first 4096 bytes

  const res = runMiniArm64Emu(
    [
      { va: 0x10000n, bytes: code, prot: HEX_EMU_PROT.R | HEX_EMU_PROT.X },
      { va: 0x20000n, bytes: nonTerm, prot: HEX_EMU_PROT.R },
    ],
    [{ va: 0x30000n, stubKind: HEX_EMU_STUB_KIND.STRLEN }],
    { entryVa: 0x10000n, flags: 0x01, initialRegs: { 0: 0x20000n, 8: 0x30000n } },
  );
  assert.equal(res.stopReason, HEX_EMU_STOP_REASON.STEP_LIMIT);
  assert.equal(res.partialRun, true);
  assert.notEqual(res.x0, BigInt(HEX_EMU_MAX_STUB_LEN));
});

// =============================================================================
// 4. JS MiniArm64Emu: per-byte writerInsnOff provenance on same CoW page
// =============================================================================
test('MiniArm64Emu preserves per-span writerInsnOff provenance for multiple writes on the same CoW page', () => {
  // insnOff 0x00: str x0, [x2, #0]     -> 0xf9000040
  // insnOff 0x04: nop                  -> 0xd503201f
  // insnOff 0x08: nop                  -> 0xd503201f
  // insnOff 0x0c: str x1, [x2, #0x100] -> 0xf9008041 (imm12 = 0x100/8 = 32 = 0x20 -> 0x20 << 10 = 0x8000)
  // insnOff 0x10: ret                  -> 0xd65f03c0
  const code = u32WordsToBytes([
    0xf9000040,
    0xd503201f,
    0xd503201f,
    0xf9008041,
    0xd65f03c0,
  ]);
  const emu = new MiniArm64Emu(
    [{ va: 0x10000n, bytes: code, prot: HEX_EMU_PROT.R | HEX_EMU_PROT.X }],
    [],
    { entryVa: 0x10000n, initialRegs: { 0: 0x4142434445464748n, 1: 0x3132333435363738n, 2: 0x20000n } },
  );
  const res = emu.run();
  assert.equal(res.stopReason, HEX_EMU_STOP_REASON.RETURN_OK);
  assert.equal(res.dirtySpans.length, 2);
  assert.equal(res.dirtySpans[0].va, 0x20000n);
  assert.equal(res.dirtySpans[0].writerInsnOff, 0x00, 'earlier span on same page must keep its own writerInsnOff');
  assert.equal(res.dirtySpans[1].va, 0x20100n);
  assert.equal(res.dirtySpans[1].writerInsnOff, 0x0c, 'later span on same page must record its own writerInsnOff');
});

// =============================================================================
// 5. C++ MiniArm64Emu & deobf_eval_arm64 native verification
// =============================================================================
test('C++ mini_arm64_emu & deobf_eval_arm64 pass soundness, uninit tracking, NZCV, and ARM64 integer op checks', () => {
  const baseTmp = path.resolve(REPO_ROOT, '..', 'artifacts');
  fs.mkdirSync(baseTmp, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(baseTmp, 'swarm_5_bin-'));
  const srcPath = path.join(tmpDir, 'verify.cpp');
  const binPath = path.join(tmpDir, 'verify');

  const cppHarness = `
#include "hex_deobf.hpp"
#include <cassert>
#include <cstdint>
#include <vector>

static std::vector<uint8_t> words(std::initializer_list<uint32_t> ws) {
  std::vector<uint8_t> out;
  for (uint32_t w : ws) {
    out.push_back(w & 0xFFu);
    out.push_back((w >> 8) & 0xFFu);
    out.push_back((w >> 16) & 0xFFu);
    out.push_back((w >> 24) & 0xFFu);
  }
  return out;
}

static constexpr uint32_t RET = 0xD65F03C0u;
static constexpr uint32_t NOP = 0xD503201Fu;

int main() {
  const uint64_t va = 0x100008000ULL;
  HexArm64EmuState emu;

  // (a) Uninit GPR read -> UNINIT_READ (HEX_ARM64_FAULT_MEM_OOB)
  {
    auto c = words({0x91000420u, RET}); // add x0, x1, #1
    assert(hex_arm64_emu_init(&emu, va, va, c.size(), 16) == HEX_OK);
    assert(hex_arm64_emu_run(&emu, c.data(), c.size()) == HEX_ERR_RESOURCE_LIMIT);
    assert(emu.fault_code == HEX_ARM64_FAULT_MEM_OOB);
  }

  // (b) Uninit stack read -> UNINIT_READ
  {
    auto c = words({0xF94003E0u, RET}); // ldr x0, [sp]
    assert(hex_arm64_emu_init(&emu, va, va, c.size(), 16) == HEX_OK);
    assert(hex_arm64_emu_run(&emu, c.data(), c.size()) == HEX_ERR_RESOURCE_LIMIT);
    assert(emu.fault_code == HEX_ARM64_FAULT_MEM_OOB);
  }

  // (c) Uninit NZCV in B.EQ, CSEL, CCMP -> UNINIT_READ
  {
    auto bq = words({0x54000040u, RET}); // b.eq +8
    assert(hex_arm64_emu_init(&emu, va, va, bq.size(), 16) == HEX_OK);
    assert(hex_arm64_emu_run(&emu, bq.data(), bq.size()) == HEX_ERR_RESOURCE_LIMIT);
    assert(emu.fault_code == HEX_ARM64_FAULT_MEM_OOB);

    auto cs = words({0xD2800021u, 0xD2800042u, 0x9A820020u, RET}); // movz x1,#1; movz x2,#2; csel x0,x1,x2,eq
    assert(hex_arm64_emu_init(&emu, va, va, cs.size(), 16) == HEX_OK);
    assert(hex_arm64_emu_run(&emu, cs.data(), cs.size()) == HEX_ERR_RESOURCE_LIMIT);
    assert(emu.fault_code == HEX_ARM64_FAULT_MEM_OOB);

    auto cc = words({0xD2800021u, 0xFA410820u, RET}); // movz x1,#1; ccmp x1,#1,#0,eq
    assert(hex_arm64_emu_init(&emu, va, va, cc.size(), 16) == HEX_OK);
    assert(hex_arm64_emu_run(&emu, cc.data(), cc.size()) == HEX_ERR_RESOURCE_LIMIT);
    assert(emu.fault_code == HEX_ARM64_FAULT_MEM_OOB);
  }

  // (d) CCMP, UDIV/SDIV, EXTR, REV/CLZ/RBIT, LSLV/LSRV/ASRV/RORV
  {
    auto c = words({
      0x9AC20820u, // udiv x0, x1, x2 (100 / 7 = 14)
      0x9AC50C83u, // sdiv x3, x4, x5 (-100 / 7 = -14)
      0x9AC22026u, // lslv x6, x1, x2 (100 << 7 = 12800)
      0x9AC224C7u, // lsrv x7, x6, x2 (12800 >> 7 = 100)
      0x9AC22888u, // asrv x8, x4, x2 (-100 >> 7 = -1)
      0x1ACC2D69u, // rorv w9, w11, w12 (0x12345678 ror 8 = 0x78123456)
      0x93C2402Au, // extr x10, x1, x2, #16
      0xDAC00D6Du, // rev x13, x11
      0xDAC0116Eu, // clz x14, x11
      0x5AC0016Fu, // rbit w15, w11
      0xF10018BFu, // cmp x5, #6 (7 != 6 -> Z=0)
      0xFA410824u, // ccmp x1, #1, #4 (Z=1), eq -> cond false -> sets Z=1
      0x9A9F0030u, // csel x16, x1, xzr, eq -> x16 = 100
      RET,
    });
    assert(hex_arm64_emu_init(&emu, va, va, c.size(), 64) == HEX_OK);
    emu.x[1] = 100ULL;
    emu.x[2] = 7ULL;
    emu.x[4] = static_cast<uint64_t>(-100LL);
    emu.x[5] = 7ULL;
    emu.x[11] = 0x12345678ULL;
    emu.x[12] = 8ULL;
    assert(hex_arm64_emu_run(&emu, c.data(), c.size()) == HEX_OK);
    assert(emu.x[0] == 14ULL);
    assert(static_cast<int64_t>(emu.x[3]) == -14LL);
    assert(emu.x[6] == 12800ULL);
    assert(emu.x[7] == 100ULL);
    assert(static_cast<int64_t>(emu.x[8]) == -1LL);
    assert(emu.x[9] == 0x78123456ULL);
    assert(emu.x[10] == (100ULL << 48));
    assert(emu.x[13] == 0x7856341200000000ULL);
    assert(emu.x[14] == 35ULL);
    assert(emu.x[15] == 0x1E6A2C48ULL);
    assert(emu.x[16] == 100ULL);
  }

  // (e) Opaque branch soundness: cmp x0, #0x123; b.eq MUST be UNKNOWN (not NEVER_TAKEN!)
  {
    HexOpaqueBranchResult r;
    auto c1 = words({0xF1048C1Fu, 0x54000040u, NOP, RET}); // cmp x0, #0x123; b.eq +8
    assert(hex_deobf_eval_opaque_branch(c1.data(), c1.size(), va, va, va + 4, 32, &r) == HEX_OK);
    assert(r.outcome == HEX_OPAQUE_UNKNOWN);

    // Tautology cmp x0, x0; b.eq +8 -> ALWAYS_TAKEN
    auto c2 = words({0xEB00001Fu, 0x54000040u, NOP, RET});
    assert(hex_deobf_eval_opaque_branch(c2.data(), c2.size(), va, va, va + 4, 32, &r) == HEX_OK);
    assert(r.outcome == HEX_OPAQUE_ALWAYS_TAKEN);
  }

  // (f) Indirect branch uninit propagation: add x2, x1, #0x1000; br x2 -> MUST NOT resolve 0x1000
  {
    HexIndirectTargetResult ir;
    auto c = words({0x91400422u, 0xD61F0040u}); // add x2, x1, #0x1000; br x2
    assert(hex_deobf_resolve_indirect_target(c.data(), c.size(), va, va, 0ULL, 32, &ir) == HEX_OK);
    assert(ir.resolved == 0u);
    assert(ir.target_va == 0ULL);
  }

  return 0;
}
`;

  try {
    fs.writeFileSync(srcPath, cppHarness, 'utf8');
    execFileSync('g++', [
      '-std=c++20',
      '-Wall',
      '-Wextra',
      '-Werror',
      `-I${path.join(REPO_ROOT, 'cpp', 'include')}`,
      path.join(REPO_ROOT, 'cpp', 'src', 'analysis', 'arm64_softfloat.cpp'),
      path.join(REPO_ROOT, 'cpp', 'src', 'analysis', 'mini_arm64_emu.cpp'),
      path.join(REPO_ROOT, 'cpp', 'src', 'analysis', 'deobf_eval_arm64.cpp'),
      srcPath,
      '-o',
      binPath,
    ], { stdio: 'pipe' });
    execFileSync(binPath, [], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
