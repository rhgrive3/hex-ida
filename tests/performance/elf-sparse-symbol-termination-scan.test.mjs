import assert from 'node:assert/strict';
import test from 'node:test';

import { parseELF } from '../../js/binary/elf-loader.js';
import { SparseByteBuffer } from '../../js/binary/source-reader.js';

function buildElf64WithManySymbols({ symbolCount = 2000, strtabSize = 2 * 1024 * 1024 } = {}) {
  const ehdrSize = 64;
  const phdrSize = 56;
  const shdrSize = 64;

  // Sections:
  // 0: NULL
  // 1: .text (executable, 0x1000..0x9000)
  // 2: .symtab
  // 3: .strtab (large: strtabSize bytes)
  // 4: .shstrtab
  const shstrtabBytes = Buffer.from('\0.text\0.symtab\0.strtab\0.shstrtab\0', 'utf8');
  const textSize = Math.max(0x1000, symbolCount * 4);
  const symEntSize = 24;
  const symtabSize = (symbolCount + 1) * symEntSize;

  const textOff = 0x1000;
  const symtabOff = textOff + ((textSize + 0xfff) & ~0xfff);
  const strtabOff = symtabOff + ((symtabSize + 0xfff) & ~0xfff);
  const shstrtabOff = strtabOff + ((strtabSize + 0xfff) & ~0xfff);
  const shdrOff = shstrtabOff + ((shstrtabBytes.length + 0xf) & ~0xf);
  const totalSize = shdrOff + 5 * shdrSize;

  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);

  // ELF64 header (AArch64, LE, ET_DYN)
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  view.setUint16(16, 3, true); // ET_DYN
  view.setUint16(18, 183, true); // EM_AARCH64
  view.setUint32(20, 1, true);
  view.setBigUint64(24, 0x1000n, true); // e_entry
  view.setBigUint64(32, BigInt(ehdrSize), true); // e_phoff
  view.setBigUint64(40, BigInt(shdrOff), true); // e_shoff
  view.setUint16(52, ehdrSize, true);
  view.setUint16(54, phdrSize, true);
  view.setUint16(56, 1, true); // e_phnum
  view.setUint16(58, shdrSize, true);
  view.setUint16(60, 5, true); // e_shnum
  view.setUint16(62, 4, true); // e_shstrndx

  // PT_LOAD covering .text
  view.setUint32(ehdrSize + 0, 1, true); // PT_LOAD
  view.setUint32(ehdrSize + 4, 5, true); // PF_R | PF_X
  view.setBigUint64(ehdrSize + 8, BigInt(textOff), true);
  view.setBigUint64(ehdrSize + 16, 0x1000n, true);
  view.setBigUint64(ehdrSize + 24, 0x1000n, true);
  view.setBigUint64(ehdrSize + 32, BigInt(textSize), true);
  view.setBigUint64(ehdrSize + 40, BigInt(textSize), true);
  view.setBigUint64(ehdrSize + 48, 0x1000n, true);

  // Fill .text with AArch64 RET (0xd65f03c0)
  for (let off = 0; off < textSize; off += 4) {
    view.setUint32(textOff + off, 0xd65f03c0, true);
  }

  // Populate .strtab and .symtab
  let strCursor = 1;
  const enc = new TextEncoder();
  const expectedNames = [];
  for (let i = 1; i <= symbolCount; i++) {
    const name = `fn_sparse_symbol_${i}`;
    expectedNames.push(name);
    const encoded = enc.encode(name);
    buf.set(encoded, strtabOff + strCursor);
    buf[strtabOff + strCursor + encoded.length] = 0;

    const p = symtabOff + i * symEntSize;
    view.setUint32(p + 0, strCursor, true); // st_name
    buf[p + 4] = (1 << 4) | 2; // STB_GLOBAL | STT_FUNC
    buf[p + 5] = 0;
    view.setUint16(p + 6, 1, true); // .text
    view.setBigUint64(p + 8, 0x1000n + BigInt((i - 1) * 4), true); // st_value
    view.setBigUint64(p + 16, 4n, true); // st_size

    strCursor += encoded.length + 1;
  }

  // .shstrtab
  buf.set(shstrtabBytes, shstrtabOff);

  const writeShdr = (idx, nameOff, type, flags, addr, offset, size, link, info, addralign, entsize) => {
    const p = shdrOff + idx * shdrSize;
    view.setUint32(p + 0, nameOff, true);
    view.setUint32(p + 4, type, true);
    view.setBigUint64(p + 8, flags, true);
    view.setBigUint64(p + 16, addr, true);
    view.setBigUint64(p + 24, offset, true);
    view.setBigUint64(p + 32, size, true);
    view.setUint32(p + 40, link, true);
    view.setUint32(p + 44, info, true);
    view.setBigUint64(p + 48, addralign, true);
    view.setBigUint64(p + 56, entsize, true);
  };

  writeShdr(0, 0, 0, 0n, 0n, 0n, 0n, 0, 0, 0n, 0n);
  writeShdr(1, 1, 1, 6n, 0x1000n, BigInt(textOff), BigInt(textSize), 0, 0, 16n, 0n);
  writeShdr(2, 7, 2, 0n, 0n, BigInt(symtabOff), BigInt(symtabSize), 3, 1, 8n, BigInt(symEntSize));
  writeShdr(3, 15, 3, 0n, 0n, BigInt(strtabOff), BigInt(strtabSize), 0, 0, 1n, 0n);
  writeShdr(4, 23, 3, 0n, 0n, BigInt(shstrtabOff), BigInt(shstrtabBytes.length), 0, 0, 1n, 0n);

  return { bytes: buf, expectedNames };
}

test('ELF sparse symbol termination scan avoids O(nsyms * 1 MiB) copy amplification', () => {
  const { bytes, expectedNames } = buildElf64WithManySymbols({
    symbolCount: 2000,
    strtabSize: 2 * 1024 * 1024,
  });

  const sparse = new SparseByteBuffer(BigInt(bytes.byteLength));
  sparse.add(0n, bytes);

  // Instrument SparseByteBuffer.subarray to measure total copied bytes during parseELF.
  let copiedBytes = 0;
  let maxSingleCopy = 0;
  const origSubarray = sparse.subarray.bind(sparse);
  sparse.subarray = (start, end) => {
    const out = origSubarray(start, end);
    copiedBytes += out.byteLength;
    if (out.byteLength > maxSingleCopy) maxSingleCopy = out.byteLength;
    return out;
  };

  const t0 = performance.now();
  const image = parseELF(sparse);
  const elapsedMs = performance.now() - t0;

  assert.equal(image.arch, 'arm64');
  assert.equal(image.symbols.length, expectedNames.length);
  assert.equal(image.symbols[0].name, expectedNames[0]);
  assert.equal(image.symbols[expectedNames.length - 1].name, expectedNames[expectedNames.length - 1]);

  // Previously: 2000 symbols * 1 MiB = ~2 GiB copied.
  // With findZero (4 KiB scan window) + decodeString: < 20 MiB copied and max single copy <= 4 KiB.
  assert.ok(
    maxSingleCopy <= 4096,
    `expected max single sparse subarray copy <= 4096 bytes, got ${maxSingleCopy}`,
  );
  assert.ok(
    copiedBytes < 32 * 1024 * 1024,
    `expected bounded sparse copy amplification (< 32 MiB), got ${copiedBytes} bytes`,
  );
  assert.ok(
    elapsedMs < 5000,
    `expected fast sparse symbol parse (< 5000ms), took ${elapsedMs.toFixed(1)}ms`,
  );
});
