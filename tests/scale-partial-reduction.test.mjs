import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseELF } from '../js/binary/elf.js';
import { proveFunctionEnd } from '../js/analysis/function-end-proof.js';

function makeRange(start, end, extra = {}) {
  return {
    ok: true,
    start,
    end,
    complete: false,
    reason: 'function-end-unproven',
    provenance: 'macho-function-starts+analysis-window',
    ...extra,
  };
}

function makeModel(specs, start = 0x1000n) {
  const instructions = specs.map(([mnemonic, operands, extra = {}], i) => {
    const address = start + BigInt(i * 4);
    const base = {
      row: i,
      address,
      size: 4,
      mnemonic,
      operands,
      ...extra,
    };
    if (mnemonic === 'b' && extra.branchTarget == null && /^#?0x/i.test(operands)) {
      base.branchTarget = BigInt(operands.replace(/^#/, ''));
    }
    return base;
  });
  return {
    truncated: false,
    startRow: 0,
    endRow: Math.max(0, instructions.length - 1),
    instructions,
    calls: [],
    jumpTables: [],
  };
}

function buildMinimalAarch64ElfWithJmprelAndTlsdesc({ relaCount = 4, putTlsdescInJmprel = true } = {}) {
  // Layout (file offsets = VAs for PT_LOAD 0..0x3000):
  // 0x000..0x040: Elf64_Ehdr
  // 0x040..0x0b0: 2x Elf64_Phdr (PT_LOAD RX/RWX 0..0x3000, PT_DYNAMIC)
  // 0x200..0x240: .dynstr ("\0printf\0__tls_get\0")
  // 0x300..0x348: .dynsym (3x 24B: undef, printf, __tls_get)
  // 0x400..0x460: .rela.dyn (relaCount * 24B)
  // 0x800..0x848: .rela.plt (2x or 1x 24B: JUMP_SLOT at got[3]=0x2018, optional TLSDESC at got[4]=0x2020)
  // 0x900..0x930: .plt (32B PLT0 + 16B PLT1)
  // 0xa00..0xae0: .dynamic (DT_STRTAB, DT_SYMTAB, DT_STRSZ, DT_SYMENT, DT_PLTGOT, DT_JMPREL, DT_PLTRELSZ, DT_PLTREL, DT_RELA, DT_RELASZ, DT_RELAENT, DT_NULL)
  // 0x2000..0x2030: .got.plt (got[0..2]=0, got[3]=0x900 PLT0, got[4..5]=0)
  const size = 0x3000;
  const buf = Buffer.alloc(size, 0);

  const w16 = (off, v) => buf.writeUInt16LE(v, off);
  const w32 = (off, v) => buf.writeUInt32LE(v >>> 0, off);
  const w64 = (off, v) => buf.writeBigUInt64LE(BigInt(v), off);

  // Elf64_Ehdr
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
  buf[4] = 2; buf[5] = 1; buf[6] = 1; // ELFCLASS64, LSB, EV_CURRENT
  w16(16, 3); // ET_DYN
  w16(18, 183); // EM_AARCH64
  w32(20, 1);
  w64(32, 0x40n); // e_phoff
  w16(52, 64); w16(54, 56); w16(56, 2); // ehsize, phentsize, phnum

  // Phdr 0: PT_LOAD (PF_R | PF_W | PF_X = 7)
  w32(0x40, 1); w32(0x44, 7);
  w64(0x48, 0n); w64(0x50, 0n); w64(0x58, 0n);
  w64(0x60, BigInt(size)); w64(0x68, BigInt(size)); w64(0x70, 0x1000n);

  // Phdr 1: PT_DYNAMIC
  const dynOff = 0xa00;
  const dynEntries = 12;
  w32(0x78, 2); w32(0x7c, 6);
  w64(0x80, BigInt(dynOff)); w64(0x88, BigInt(dynOff)); w64(0x90, BigInt(dynOff));
  w64(0x98, BigInt(dynEntries * 16)); w64(0xa0, BigInt(dynEntries * 16)); w64(0xa8, 8n);

  // .dynstr at 0x200
  const dynstr = Buffer.from('\0printf\0__tls_get\0');
  dynstr.copy(buf, 0x200);

  // .dynsym at 0x300 (sym 1: printf @ str 1, sym 2: __tls_get @ str 8)
  w32(0x318, 1); buf[0x318 + 4] = (1 << 4) | 2; // STB_GLOBAL | STT_FUNC
  w32(0x330, 8); buf[0x330 + 4] = (1 << 4) | 6; // STB_GLOBAL | STT_TLS

  // .rela.dyn at 0x400 (R_AARCH64_RELATIVE = 1027)
  for (let i = 0; i < relaCount; i++) {
    const o = 0x400 + i * 24;
    w64(o, BigInt(0x2100 + i * 8));
    w64(o + 8, 1027n);
    w64(o + 16, 0x900n);
  }

  // .rela.plt at 0x800
  const pltRelCount = putTlsdescInJmprel ? 2 : 1;
  w64(0x800, 0x2018n); // got[3]
  w64(0x808, (1n << 32n) | 1026n); // sym 1, R_AARCH64_JUMP_SLOT
  if (putTlsdescInJmprel) {
    w64(0x818, 0x2020n);
    w64(0x820, (2n << 32n) | 1031n); // sym 2, R_AARCH64_TLSDESC
  }

  // .plt at 0x900 (PLT0 = 32B, PLT1 = 16B)
  // PLT0: stp x16, x30, [sp, #-16]!; adrp x16, page(0x2010); ldr x17, [x16, #0x10]; add x16, x16, #0x10; br x17; 3x nop
  // Note: page(0x904) = 0x0, target page = 0x2000 => imm = +2 pages (immlo=2, immhi=0)
  const adrpPlt0 = (0x90000000 | (2 << 29) | 16) >>> 0;
  const ldrX17FromX16Off16 = (0xf9400000 | ((16 / 8) << 10) | (16 << 5) | 17) >>> 0;
  const addX16X16Off16 = (0x91000000 | (16 << 10) | (16 << 5) | 16) >>> 0;
  const brX17 = (0xd61f0000 | (17 << 5)) >>> 0;
  w32(0x900, 0xa9bf7bf0);
  w32(0x904, adrpPlt0);
  w32(0x908, ldrX17FromX16Off16);
  w32(0x90c, addX16X16Off16);
  w32(0x910, brX17);
  w32(0x914, 0xd503201f);
  w32(0x918, 0xd503201f);
  w32(0x91c, 0xd503201f);

  // PLT1 at 0x920 -> got[3] = 0x2018 (off = 0x18)
  const adrpPlt1 = (0x90000000 | (2 << 29) | 16) >>> 0;
  const ldrX17FromX16Off24 = (0xf9400000 | ((24 / 8) << 10) | (16 << 5) | 17) >>> 0;
  const addX16X16Off24 = (0x91000000 | (24 << 10) | (16 << 5) | 16) >>> 0;
  w32(0x920, adrpPlt1);
  w32(0x924, ldrX17FromX16Off24);
  w32(0x928, addX16X16Off24);
  w32(0x92c, brX17);

  // got[3] initialized to PLT0 (0x900)
  w64(0x2018, 0x900n);

  // .dynamic
  const dyn = [
    [5n, 0x200n], // DT_STRTAB
    [6n, 0x300n], // DT_SYMTAB
    [10n, BigInt(dynstr.length)], // DT_STRSZ
    [11n, 24n], // DT_SYMENT
    [3n, 0x2000n], // DT_PLTGOT
    [23n, 0x800n], // DT_JMPREL
    [2n, BigInt(pltRelCount * 24)], // DT_PLTRELSZ
    [20n, 7n], // DT_PLTREL = DT_RELA
    [7n, 0x400n], // DT_RELA
    [8n, BigInt(relaCount * 24)], // DT_RELASZ
    [9n, 24n], // DT_RELAENT
    [0n, 0n], // DT_NULL
  ];
  dyn.forEach(([t, v], idx) => {
    w64(dynOff + idx * 16, t);
    w64(dynOff + idx * 16 + 8, v);
  });

  return buf;
}

test('W1: ELF dynamic relocations decode DT_JMPREL before DT_RELA and separate R_AARCH64_TLSDESC', () => {
  const buf = buildMinimalAarch64ElfWithJmprelAndTlsdesc({ relaCount: 4, putTlsdescInJmprel: true });
  const img = parseELF(new Uint8Array(buf));
  const pltSyms = (img.symbols || []).filter((s) => s.source === 'elf-plt-structure');
  assert.equal(pltSyms.length, 1);
  assert.equal(pltSyms[0].name, 'printf');
  assert.equal(pltSyms[0].address, 0x920n);
  assert.equal(pltSyms[0].gotAddress, 0x2018n);
});

test('W1: DT_JMPREL PLT symbols survive even when DT_RELA exceeds relocation budget', () => {
  const buf = buildMinimalAarch64ElfWithJmprelAndTlsdesc({ relaCount: 16, putTlsdescInJmprel: true });
  // Trigger budget stop during DT_RELA while DT_JMPREL (48B) is already decoded
  const img = parseELF(new Uint8Array(buf), {
    relocationLimits: { maxInputBytes: 256, maxSteps: 1000, maxOutputRecords: 1000, maxOutputBytes: 1 << 20 },
  });
  const pltSyms = (img.symbols || []).filter((s) => s.source === 'elf-plt-structure');
  assert.equal(pltSyms.length, 1);
  assert.equal(pltSyms[0].name, 'printf');
});

test('W3: proveFunctionEnd supports expanded noreturn patterns, 1-hop stripped noreturn, epilogue tail call, and Swift async continuation', () => {
  // 1. Expanded NORETURN_PATTERNS
  for (const symName of [
    'llvm::report_fatal_error',
    '_ZN4llvm18report_fatal_errorERKNS_5TwineEb',
    'swift_Concurrency_fatalError',
    'swift_reportError',
    '__assert_fail',
  ]) {
    const model = makeModel([
      ['mov', 'x0, #1'],
      ['bl', '#0x2000', { callTarget: 0x2000n }],
    ]);
    model.calls.push({ row: 1, name: symName });
    const proof = proveFunctionEnd(model, makeRange(0x1000n, 0x1008n));
    assert.equal(proof.proven, true, `${symName} should prove noreturn`);
  }

  // 2. 1-hop stripped noreturn propagation (prologue + brk #1 at 0x1100)
  {
    const bytes = new Uint8Array(0x300);
    const dv = new DataView(bytes.buffer);
    // 0x1100: stp x29, x30, [sp, #-16]! ; 0xa9bf7bfd
    dv.setUint32(0x100, 0xa9bf7bfd, true);
    // 0x1104: brk #1 ; 0xd4200020
    dv.setUint32(0x104, 0xd4200020, true);

    const model = makeModel([
      ['mov', 'x0, #0'],
      ['bl', '#0x1100', { callTarget: 0x1100n }],
    ]);
    const proof = proveFunctionEnd(model, makeRange(0x1000n, 0x1008n, {
      region: { vmAddr: 0x1000n, bytes },
    }));
    assert.equal(proof.proven, true);
    assert.equal(proof.provenEnd, 0x1008n);
  }

  // 3. Epilogue indirect tail call (ldp x29, x30, [sp], #16; br x8)
  {
    const model = makeModel([
      ['ldr', 'x8, [x0, #8]'],
      ['ldp', 'x29, x30, [sp], #0x10'],
      ['br', 'x8'],
    ]);
    const proof = proveFunctionEnd(model, makeRange(0x1000n, 0x100cn));
    assert.equal(proof.proven, true);
    assert.equal(proof.provenEnd, 0x100cn);
  }

  // 4. Swift async continuation (ldp x22, x0, [x22]; br x0)
  {
    const model = makeModel([
      ['ldp', 'x22, x0, [x22]'],
      ['br', 'x0'],
    ]);
    const proof = proveFunctionEnd(model, makeRange(0x1000n, 0x1008n));
    assert.equal(proof.proven, true);
    assert.equal(proof.provenEnd, 0x1008n);
  }

  // 5. Unresolved jump-table br x9 must remain unproven (fail-closed)
  {
    const model = makeModel([
      ['adrp', 'x8, #0x2000'],
      ['ldrsw', 'x9, [x8, x9, lsl #2]'],
      ['add', 'x9, x8, x9'],
      ['ldp', 'x29, x30, [sp], #0x10'],
      ['br', 'x9'],
    ]);
    const proof = proveFunctionEnd(model, makeRange(0x1000n, 0x1014n));
    assert.deepEqual(proof, { proven: false, reason: 'function-end-unproven' });
  }
});

test('m-scale.mjs reports partialByReason, partialByCombo, partialMarkerCounts, unsupportedInsns, partialSamples', () => {
  const bin = '/working_dir/c_1c89f9c4918aca1b/artifacts/baseline/run-46660131993/fx-apple/swift_arm64.stripped';
  if (!fs.existsSync(bin)) return; // skip cleanly in CI if baseline artifact dir absent
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-mscale-'));
  const outPath = path.join(tmpDir, 'mscale.json');
  try {
    execFileSync('node', ['tools/measure-arm64/m-scale.mjs', bin, '30', outPath], { stdio: 'pipe' });
    const json = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(json.state, 'PASS');
  assert.equal(json.sampled, 30);
  assert.ok(Array.isArray(json.partialByReason));
  assert.ok(Array.isArray(json.partialByCombo));
  assert.ok(json.partialMarkerCounts && typeof json.partialMarkerCounts.argumentsUnknownText === 'number');
  assert.ok(Array.isArray(json.unsupportedInsns));
  assert.ok(json.partialSamples && typeof json.partialSamples === 'object');
  // Verify descending sort
    for (let i = 1; i < json.partialByReason.length; i++) {
      assert.ok(json.partialByReason[i - 1].count >= json.partialByReason[i].count);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('proveFunctionEnd recognizes __clang_call_terminate noreturn call', () => {
  const model = makeModel([
    ['mov', 'x0, #1'],
    ['bl', '#0x2000', { callTarget: 0x2000n }],
  ]);
  model.calls.push({ row: 1, name: '__clang_call_terminate' });
  const proof = proveFunctionEnd(model, makeRange(0x1000n, 0x1008n));
  assert.equal(proof.proven, true);
  assert.equal(proof.provenEnd, 0x1008n);
});
