import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { corpusDigest } from '../tools/validation/phase6/build-verification-corpus.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HEX_OK = 0;
const HEX_ERR_OOM = 2;

function buildMinimalElf64(totalSize, sectionCount = 2) {
  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);
  // ELF64 little-endian header (64 bytes)
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46; // \x7fELF
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf[6] = 1; // EV_CURRENT
  dv.setUint16(16, 2, true);      // e_type = ET_EXEC
  dv.setUint16(18, 183, true);    // e_machine = EM_AARCH64
  dv.setUint32(20, 1, true);      // e_version = 1
  dv.setBigUint64(24, 0x1000n, true); // e_entry
  dv.setBigUint64(32, 0n, true);  // e_phoff
  const shoff = 64;
  dv.setBigUint64(40, BigInt(shoff), true); // e_shoff
  dv.setUint16(52, 64, true);     // e_ehsize
  dv.setUint16(58, 64, true);     // e_shentsize
  dv.setUint16(60, sectionCount, true); // e_shnum
  dv.setUint16(62, 0, true);      // e_shstrndx = SHN_UNDEF

  // Section 1: SHT_PROGBITS (section 0 is SHT_NULL)
  if (sectionCount >= 2) {
    const s1 = shoff + 64;
    dv.setUint32(s1 + 4, 1, true);          // sh_type = SHT_PROGBITS
    dv.setBigUint64(s1 + 8, 6n, true);      // sh_flags = SHF_ALLOC | SHF_EXECINSTR
    dv.setBigUint64(s1 + 16, 0x1000n, true); // sh_addr
    dv.setBigUint64(s1 + 24, 64n, true);    // sh_offset
    dv.setBigUint64(s1 + 32, 4n, true);     // sh_size
  }
  return buf;
}

test('WASM 0-import constraint and size budget', () => {
  const bytes = fs.readFileSync(path.join(ROOT, 'wasm', 'hex_engine.wasm'));
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'hex_engine.wasm must have 0 external imports');
  const gz = gzipSync(bytes, { level: 9 });
  assert.ok(bytes.length <= 1_400_000, `raw wasm size ${bytes.length} exceeds budget`);
  assert.ok(gz.length <= 420_000, `gzip wasm size ${gz.length} exceeds budget`);
});

test('R2-T10-1: hex_image_open rolls back image arena when section allocation fails with OOM', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });
  ex.hex_engine_init();
  ex.hex_engine_scratch_reset();

  // Allocate a nearly-1MiB ELF64 in scratch (outside image arena) so alloc_bytes(len, 16)
  // succeeds inside the 1MiB image arena (HEX_ENGINE_IMAGE_ARENA_BYTES), leaving too little
  // space for 4 HexSectionInfo structs.
  const almostFullLen = 1024 * 1024 - 64;
  const bigElf = buildMinimalElf64(almostFullLen, 4);
  const bigPtr = ex.hex_engine_scratch_alloc(almostFullLen) >>> 0;
  assert.ok(bigPtr > 0, 'scratch allocation for test ELF must succeed');
  new Uint8Array(ex.memory.buffer, bigPtr, almostFullLen).set(bigElf);
  const handlePtr = ex.hex_engine_scratch_alloc(8) >>> 0;

  const stFail = ex.hex_image_open(bigPtr, almostFullLen, handlePtr);
  assert.equal(stFail, HEX_ERR_OOM, 'oversized section table must fail with HEX_ERR_OOM');

  // If image arena was properly rolled back, opening a small valid ELF must succeed!
  ex.hex_engine_scratch_reset();
  const smallElf = buildMinimalElf64(256, 2);
  const smallPtr = ex.hex_engine_scratch_alloc(256) >>> 0;
  new Uint8Array(ex.memory.buffer, smallPtr, 256).set(smallElf);
  const smallHandlePtr = ex.hex_engine_scratch_alloc(8) >>> 0;
  const stOk = ex.hex_image_open(smallPtr, 256, smallHandlePtr);
  assert.equal(stOk, HEX_OK, 'subsequent hex_image_open must succeed after failed open rollback');

  const h = new DataView(ex.memory.buffer).getUint32(smallHandlePtr, true);
  assert.equal(ex.hex_image_close(h), HEX_OK);
});

test('R2-T10-2: tools/validation/reexec/subject.mjs runs main() when invoked via relative path', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools/validation/reexec/subject.mjs'), 'utf8');
  assert.equal(src.includes('file://${process.argv[1]}'), false);
  assert.ok(src.includes('pathToFileURL(path.resolve(process.argv[1])).href'));

  // Invoke via relative path with no arguments: main() MUST execute and emit JSON / non-zero exit
  // (previously it silently exited 0 with empty stdout!).
  const res = spawnSync(process.execPath, ['tools/validation/reexec/subject.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.notEqual(res.status, 0, 'relative-path invocation without args must execute main() and exit non-zero');
});

test('R2-T10-3: deterministic code-point sorting (no localeCompare) in source-manifest and phase6 corpusDigest', () => {
  for (const rel of [
    'tools/validation/performance-local/source-manifest.mjs',
    'tools/validation/phase6/build-verification-corpus.mjs',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(src.includes('.localeCompare('), false, `${rel} must not use localeCompare`);
  }

  // Verify corpusDigest is order-invariant under deterministic code-point sort
  const d1 = corpusDigest({
    corpusId: 'test',
    source: { sha256: '00' },
    fixtures: [
      { id: 'a-case', sha256: '11' },
      { id: 'B-case', sha256: '22' },
    ],
  });
  const d2 = corpusDigest({
    corpusId: 'test',
    source: { sha256: '00' },
    fixtures: [
      { id: 'B-case', sha256: '22' },
      { id: 'a-case', sha256: '11' },
    ],
  });
  assert.equal(d1, d2);
});

test('R2-T10-4: phase5 and phase6 corpus builders do not eagerly call mkdtempSync in default args', () => {
  for (const rel of [
    'tools/validation/phase5/build-verification-corpus.mjs',
    'tools/validation/phase6/build-verification-corpus.mjs',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(
      /outDir\s*=\s*fs\.mkdtempSync/.test(src),
      false,
      `${rel} must not invoke mkdtempSync inside default parameter initializer`,
    );
    assert.ok(src.includes('fs.rmSync('), `${rel} must clean up auto-created temp dir on failure`);
  }
});
