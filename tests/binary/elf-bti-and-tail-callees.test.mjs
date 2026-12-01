import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import '../../js/words.js';
import { SymbolIndex } from '../../js/symbols.js';
import {
  HEXSIG_ARCH_ARM64,
  HEXSIG_ENTRY_FLAGS,
} from '../../js/analysis/signature/hex-sig-extractor.js';
import { encodeHsig1Pack } from '../../js/analysis/signature/hex-sig-pack.js';
import { HEXSIG_HUB_SCHEMA } from '../../js/analysis/signature/hexsig-hub-loader.js';
import { ensureHexSigWasmReady } from '../../js/core/hex-engine-bridge.js';
import {
  stripArm64LandingPads,
  normalizeArm64Slice,
  loadLocalArm64Packs,
  runLocalHexSigScan,
} from '../../js/analysis/signature/hexsig-wasm-runner.js';

const { Words } = globalThis;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function wordsToBytes(words) {
  const out = new Uint8Array(words.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return out;
}

test('Words.looksLikePrologue accepts bti c and bti jc, but rejects bti j and bare bti', () => {
  assert.equal(Words.looksLikePrologue(0xd503245f), true, 'bti c must be accepted as prologue');
  assert.equal(Words.looksLikePrologue(0xd50324df), true, 'bti jc must be accepted as prologue');
  assert.equal(Words.looksLikePrologue(0xd503249f), false, 'bti j (jump-table target) must NOT be accepted as prologue');
  assert.equal(Words.looksLikePrologue(0xd503241f), false, 'bare bti must NOT be accepted as prologue');
  assert.equal(Words.looksLikePrologue(0xd503233f), true, 'paciasp remains accepted');
  assert.equal(Words.looksLikePrologue(0xd503237f), true, 'pacibsp remains accepted');
});

test('worker-fixes and worker-fixes-base match both __eh_frame and .eh_frame', () => {
  for (const rel of ['js/worker-fixes.js', 'js/worker-fixes-base.js']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(
      src,
      /\(r\.section === '__eh_frame' \|\| r\.section === '\.eh_frame'\)/,
      `${rel} must match both Mach-O __eh_frame and ELF .eh_frame`
    );
  }
});

test('SymbolIndex.functionCountIn returns O(log N) counts per region', () => {
  const regionA = { id: '.text', vmAddr: 0x1000n, size: 0x400n, exec: true };
  const regionB = { id: '.plt', vmAddr: 0x2000n, size: 0x200n, exec: true };
  const emptyRegion = { id: '.init', vmAddr: 0x3000n, size: 0x100n, exec: true };
  const sym = new SymbolIndex({
    funcs: new BigUint64Array([0x1000n, 0x1100n, 0x13f0n, 0x2000n, 0x2080n]),
    regions: [regionA, regionB, emptyRegion],
  });

  assert.equal(sym.functionCountIn(regionA), 3);
  assert.equal(sym.functionCountIn(regionB), 2);
  assert.equal(sym.functionCountIn(emptyRegion), 0);
  assert.equal(sym.functionCountIn(null), 5);
  assert.equal(sym.functionCountIn({ vmAddr: 0x1000n, size: 0n }), 0);
});

test('SymbolIndex._containmentBound bounds section-tail functions to region end (capped at 0x40000n)', () => {
  const regionA = { id: '.text', vmAddr: 0x1000n, size: 0x400n, exec: true };
  const regionB = { id: '.fini', vmAddr: 0x2000n, size: 0x80000n, exec: true };
  const sym = new SymbolIndex({
    funcs: new BigUint64Array([0x1000n, 0x1200n, 0x2000n]),
    regions: [regionA, regionB],
  });

  // Non-tail function bounds at next function start in same region
  assert.equal(sym._containmentBound(0), 0x1200n);
  assert.equal(sym.functionWindowBound(0x1000n), 0x1200n);

  // Tail function of regionA (next function is in regionB) bounds at regionA end
  assert.equal(sym._containmentBound(1), 0x1400n);
  assert.equal(sym.functionWindowBound(0x1200n), 0x1400n);

  // Tail function of regionB (last overall, region size > 0x40000n) is capped at start + 0x40000n
  assert.equal(sym._containmentBound(2), 0x2000n + 0x40000n);
  assert.equal(sym.functionWindowBound(0x2000n), 0x2000n + 0x40000n);

  // functionStartAt preserves strict containment (does not claim mid-function ownership from region end)
  assert.equal(sym.functionStartAt(0x1200n), 0x1200n);
  assert.equal(sym.functionStartAt(0x1240n), null);
});

test('runLocalHexSigScan matches synthetic arm64 functions with and without leading bti c / paciasp and relocated immediates', async () => {
  // Synthetic arm64 function body (8 instructions = 32 bytes):
  //   stp x29, x30, [sp, #-32]!
  //   mov x29, sp
  //   adrp x1, #0x0       (relocation-sensitive imm21)
  //   add x1, x1, #0x10   (relocation-sensitive imm12 paired with adrp x1)
  //   bl #0x0             (relocation-sensitive imm26)
  //   cmp x0, #0
  //   ldp x29, x30, [sp], #32
  //   ret
  const baseBodyWords = [
    0xa9be7bfd, // stp x29, x30, [sp, #-32]!
    0x910003fd, // mov x29, sp
    0x90000001, // adrp x1, #0
    0x91004021, // add x1, x1, #0x10
    0x94000000, // bl #0
    0xf100001f, // cmp x0, #0
    0xa8c27bfd, // ldp x29, x30, [sp], #32
    0xd65f03c0, // ret
  ];
  const baseBytes = wordsToBytes(baseBodyWords);
  await ensureHexSigWasmReady();
  const norm = normalizeArm64Slice(baseBytes, 32);

  // Build temporary HSIG1 pack containing this synthetic signature
  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, 'tests/.tmp-hexsig-'));
  try {
    const rawPack = encodeHsig1Pack({
      archMask: HEXSIG_ARCH_ARM64,
      entries: [{
        symbolName: 'synth_glibc_probe',
        arch: HEXSIG_ARCH_ARM64,
        prologueLen: norm.length,
        minFuncLen: norm.length,
        pattern: norm.pattern,
        mask: norm.mask,
        prologueHash64: norm.patternHash64,
        flags: HEXSIG_ENTRY_FLAGS.NONE,
        libId: 0,
        baseConfidence: 920,
      }],
    });
    const gzPack = gzipSync(rawPack);
    fs.writeFileSync(path.join(tmpDir, 'synth-arm64.hsig1.gz'), gzPack);
    fs.writeFileSync(path.join(tmpDir, 'manifest.json'), JSON.stringify({
      schema: HEXSIG_HUB_SCHEMA,
      format: 'HSIG1',
      packs: [{
        packId: 'synth-arm64',
        file: 'synth-arm64.hsig1.gz',
        arch: 'arm64',
        archMask: HEXSIG_ARCH_ARM64,
        format: 'elf',
        platforms: ['linux'],
        vendor: 'Test',
        libKind: 'libc',
        libName: 'synth',
        libId: 0,
      }],
    }));

    // Variant 1: exact base body
    const v1 = baseBytes;
    // Variant 2: leading `bti c` + mutated adrp/add/bl immediates (simulating Ubuntu 24.04 relocation & BTI)
    const relocatedWords = [
      0xd503245f, // bti c
      0xa9be7bfd,
      0x910003fd,
      0xb0001241, // adrp x1, <different page>
      0x91123421, // add x1, x1, <different page offset>
      0x94001234, // bl <different target>
      0xf100001f,
      0xa8c27bfd,
      0xd65f03c0,
    ];
    const v2 = wordsToBytes(relocatedWords);
    // Variant 3: leading `bti c` + `paciasp` + relocated immediates
    const v3 = wordsToBytes([0xd503245f, 0xd503233f, ...relocatedWords.slice(1)]);
    // Variant 4: already named function (must NOT be overwritten)
    const v4 = baseBytes;
    // Variant 5: unrelated function (must NOT match)
    const v5 = wordsToBytes([
      0xd2800020, 0xd2800041, 0x8b010000, 0xd65f03c0,
      0xd2800020, 0xd2800041, 0x8b010000, 0xd65f03c0,
    ]);

    const mem = new Map([
      [0x1000n, v1],
      [0x1100n, v2],
      [0x1200n, v3],
      [0x1300n, v4],
      [0x1400n, v5],
    ]);

    const sym = new SymbolIndex({
      addrs: new BigUint64Array([0x1300n]),
      kinds: new Uint8Array([1]),
      flags: new Uint8Array([1]),
      names: ['user_existing_name'],
      funcs: new BigUint64Array([0x1000n, 0x1100n, 0x1200n, 0x1300n, 0x1400n]),
      regions: [{ id: '.text', vmAddr: 0x1000n, size: 0x1000n, exec: true }],
    });

    const app = {
      symbols: sym,
      backend: {
        async readAt(addr) {
          return mem.get(BigInt(addr)) || null;
        },
      },
    };

    const res = await runLocalHexSigScan(app, { hubDir: tmpDir });
    assert.equal(res.skippedNamed, 1);
    assert.equal(res.matched, 3);
    assert.equal(res.applied, 3);
    assert.equal(sym.nameAt(0x1000n), 'synth_glibc_probe');
    assert.equal(sym.nameAt(0x1100n), 'synth_glibc_probe');
    assert.equal(sym.nameAt(0x1200n), 'synth_glibc_probe');
    assert.equal(sym.nameAt(0x1300n), 'user_existing_name', 'must not overwrite existing non-generic name');
    assert.equal(sym.nameAt(0x1400n), null, 'unrelated function must not match');

    const prov = sym.nameEvidence(0x1100n);
    assert.equal(prov?.source, 'hexsig');
    assert.equal(prov?.confirmed, false);

    // Also verify stripArm64LandingPads skips up to 2 landing pads
    assert.equal(stripArm64LandingPads(v3).skippedCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generated dist/hexsig-hub glibc-arm64 pack loads cleanly and contains core glibc/libm symbols', async () => {
  const idx = await loadLocalArm64Packs();
  assert.ok(idx.packs.length >= 1, 'expected at least 1 glibc-arm64 pack');
  assert.ok(idx.entries.length >= 1500, `expected >= 1500 entries, got ${idx.entries.length}`);
  const names = new Set(idx.entries.map((e) => e.symbolName));
  for (const expected of ['strlen', 'strcmp', 'malloc', 'free', 'sin', 'cos']) {
    assert.ok(names.has(expected), `expected ${expected} in glibc-arm64 pack`);
  }
});
