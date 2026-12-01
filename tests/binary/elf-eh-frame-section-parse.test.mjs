import assert from 'node:assert/strict';
import test from 'node:test';

import { parseELF } from '../../js/binary/elf-loader.js';
import { prefetchELFRanges } from '../../js/binary/elf-prefetch.js';
import { parseEhFrameSection } from '../../js/binary/elf-unwind.js';
import { BinaryImage } from '../../js/binary/model.js';
import { ByteView } from '../../js/binary/reader.js';
import { asByteSource } from '../../js/binary/source.js';

function buildEhFrameBytes(ehFrameAddr, records) {
  // Records: array of { kind: 'cie', augmentation: 'zR' | 'zBR' | '', fdeEncoding: 0x1b }
  //       or { kind: 'fde', cieIndex: number, initial: bigint, range: bigint }
  const chunks = [];
  const cieOffsets = [];
  let cursor = 0;

  for (const rec of records) {
    if (rec.kind === 'cie') {
      const aug = rec.augmentation ?? 'zR';
      const fdeEnc = rec.fdeEncoding ?? 0x1b; // DW_EH_PE_pcrel | DW_EH_PE_sdata4
      const body = [];
      // CIE_id = 0 (4 bytes)
      body.push(0, 0, 0, 0);
      // version = 1
      body.push(1);
      // augmentation string + NUL
      for (let i = 0; i < aug.length; i++) body.push(aug.charCodeAt(i));
      body.push(0);
      // code_align = 4 (uleb), data_align = -8 (sleb: 0x78), return_reg = 30 (x30)
      body.push(4, 0x78, 30);
      if (aug.startsWith('z')) {
        // augmentation data: length 1, fdeEncoding
        body.push(1, fdeEnc);
      }
      // Pad to 4-byte alignment
      while (body.length % 4 !== 0) body.push(0);
      const record = new Uint8Array(4 + body.length);
      const dv = new DataView(record.buffer);
      dv.setUint32(0, body.length, true);
      record.set(body, 4);
      cieOffsets.push(cursor);
      chunks.push(record);
      cursor += record.length;
    } else if (rec.kind === 'fde') {
      const cieOff = cieOffsets[rec.cieIndex ?? 0];
      const fdeStart = cursor;
      const ciePtrFieldOff = fdeStart + 4;
      const cieDelta = ciePtrFieldOff - cieOff;
      const initFieldAddr = ehFrameAddr + BigInt(fdeStart + 8);
      const pcRelDelta = Number(rec.initial - initFieldAddr);
      const rangeVal = Number(rec.range);
      // body: cieDelta(4) + initial(4, sdata4 pcrel) + range(4, sdata4) + augLen(1 = 0) + pad(3) = 16 bytes
      const record = new Uint8Array(4 + 16);
      const dv = new DataView(record.buffer);
      dv.setUint32(0, 16, true);
      dv.setUint32(4, cieDelta, true);
      dv.setInt32(8, pcRelDelta, true);
      dv.setInt32(12, rangeVal, true);
      record[16] = 0; // augmentation length 0
      chunks.push(record);
      cursor += record.length;
    }
  }

  // Zero-length terminator
  chunks.push(new Uint8Array(4));
  cursor += 4;

  const out = new Uint8Array(cursor);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function buildStrippedStaticAarch64ElfWithEhFrame(functions) {
  const ehdrSize = 64;
  const phdrSize = 56;
  const shdrSize = 64;

  const textAddr = 0x400000n;
  const textOff = 0x1000;
  const textSize = 0x1000;
  const ehFrameAddr = 0x401000n;
  const ehFrameOff = 0x2000;

  const ehRecords = [
    { kind: 'cie', augmentation: 'zR', fdeEncoding: 0x1b },
    ...functions.slice(0, 2).map((fn) => ({ kind: 'fde', cieIndex: 0, initial: fn.address, range: fn.size })),
    { kind: 'cie', augmentation: 'zBR', fdeEncoding: 0x1b },
    ...functions.slice(2).map((fn) => ({ kind: 'fde', cieIndex: 1, initial: fn.address, range: fn.size })),
  ];
  const ehFrameBytes = buildEhFrameBytes(ehFrameAddr, ehRecords);

  const shstrtabBytes = Buffer.from('\0.text\0.eh_frame\0.shstrtab\0', 'utf8');
  const shstrtabOff = ehFrameOff + ((ehFrameBytes.length + 0xf) & ~0xf);
  const shdrOff = shstrtabOff + ((shstrtabBytes.length + 0xf) & ~0xf);
  const totalSize = shdrOff + 4 * shdrSize;

  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);

  // ELF64 ET_EXEC EM_AARCH64, no .eh_frame_hdr, no .symtab
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  view.setUint16(16, 2, true); // ET_EXEC
  view.setUint16(18, 183, true); // EM_AARCH64
  view.setUint32(20, 1, true);
  view.setBigUint64(24, textAddr, true);
  view.setBigUint64(32, BigInt(ehdrSize), true);
  view.setBigUint64(40, BigInt(shdrOff), true);
  view.setUint16(52, ehdrSize, true);
  view.setUint16(54, phdrSize, true);
  view.setUint16(56, 2, true); // 2 PT_LOAD segments (RX text, R eh_frame)
  view.setUint16(58, shdrSize, true);
  view.setUint16(60, 4, true);
  view.setUint16(62, 3, true);

  // PT_LOAD 0: .text (RX)
  view.setUint32(ehdrSize + 0, 1, true);
  view.setUint32(ehdrSize + 4, 5, true);
  view.setBigUint64(ehdrSize + 8, BigInt(textOff), true);
  view.setBigUint64(ehdrSize + 16, textAddr, true);
  view.setBigUint64(ehdrSize + 24, textAddr, true);
  view.setBigUint64(ehdrSize + 32, BigInt(textSize), true);
  view.setBigUint64(ehdrSize + 40, BigInt(textSize), true);
  view.setBigUint64(ehdrSize + 48, 0x1000n, true);

  // PT_LOAD 1: .eh_frame (R)
  const p1 = ehdrSize + phdrSize;
  view.setUint32(p1 + 0, 1, true);
  view.setUint32(p1 + 4, 4, true);
  view.setBigUint64(p1 + 8, BigInt(ehFrameOff), true);
  view.setBigUint64(p1 + 16, ehFrameAddr, true);
  view.setBigUint64(p1 + 24, ehFrameAddr, true);
  view.setBigUint64(p1 + 32, BigInt(ehFrameBytes.length), true);
  view.setBigUint64(p1 + 40, BigInt(ehFrameBytes.length), true);
  view.setBigUint64(p1 + 48, 0x1000n, true);

  // Fill .text with AArch64 RET instructions
  for (let off = 0; off < textSize; off += 4) {
    view.setUint32(textOff + off, 0xd65f03c0, true);
  }
  buf.set(ehFrameBytes, ehFrameOff);
  buf.set(shstrtabBytes, shstrtabOff);

  const writeShdr = (idx, nameOff, type, flags, addr, offset, size) => {
    const p = shdrOff + idx * shdrSize;
    view.setUint32(p + 0, nameOff, true);
    view.setUint32(p + 4, type, true);
    view.setBigUint64(p + 8, flags, true);
    view.setBigUint64(p + 16, addr, true);
    view.setBigUint64(p + 24, offset, true);
    view.setBigUint64(p + 32, size, true);
    view.setUint32(p + 40, 0, true);
    view.setUint32(p + 44, 0, true);
    view.setBigUint64(p + 48, 8n, true);
    view.setBigUint64(p + 56, 0n, true);
  };

  writeShdr(0, 0, 0, 0n, 0n, 0n, 0n);
  writeShdr(1, 1, 1, 6n, textAddr, BigInt(textOff), BigInt(textSize));
  writeShdr(2, 7, 1, 2n, ehFrameAddr, BigInt(ehFrameOff), BigInt(ehFrameBytes.length));
  writeShdr(3, 17, 3, 0n, 0n, BigInt(shstrtabOff), BigInt(shstrtabBytes.length));

  return { bytes: buf, ehFrameOff, ehFrameSize: ehFrameBytes.length };
}

test('parseEhFrameSection recovers exact function starts and sizes from .eh_frame without .eh_frame_hdr', () => {
  const expected = [
    { address: 0x400000n, size: 0x40n },
    { address: 0x400040n, size: 0x80n },
    { address: 0x4000c0n, size: 0x24n },
    { address: 0x400100n, size: 0x60n },
  ];
  const { bytes } = buildStrippedStaticAarch64ElfWithEhFrame(expected);

  const image = parseELF(bytes);
  assert.equal(image.arch, 'arm64');
  assert.equal(image.symbols.length, 0, 'stripped binary has no symbols');
  assert.equal(image.metadata.ehFrameHeader, undefined, 'no .eh_frame_hdr present');
  assert.equal(image.metadata.ehFrameSection?.validation, 'verified');
  assert.equal(image.metadata.ehFrameSection?.cies, 2);
  assert.equal(image.metadata.ehFrameSection?.fdes, expected.length);
  assert.equal(image.metadata.ehFrameSection?.recoveredFunctions, expected.length);
  assert.equal(image.metadata.ehFrameSection?.terminated, true);

  const unwindFns = image.functions.filter((f) => f.source === 'unwind');
  assert.equal(unwindFns.length, expected.length);
  for (const exp of expected) {
    const fn = unwindFns.find((f) => f.address === exp.address);
    assert.ok(fn, `missing unwind function at 0x${exp.address.toString(16)}`);
    assert.equal(fn.size, exp.size, `size mismatch at 0x${exp.address.toString(16)}`);
    assert.equal(fn.exactFunctionStart, true);
  }
});

test('parseEhFrameSection stops cleanly at zero-length terminator and skips invalid trailing bytes', () => {
  const ehAddr = 0x2000n;
  const ehBytes = buildEhFrameBytes(ehAddr, [
    { kind: 'cie', augmentation: 'zR', fdeEncoding: 0x1b },
    { kind: 'fde', cieIndex: 0, initial: 0x1000n, range: 0x20n },
  ]);
  const full = new Uint8Array(0x2000 + ehBytes.length + 16);
  // Put AArch64 RET in .text at file offset 0x1000
  const dv = new DataView(full.buffer);
  for (let i = 0; i < 0x100; i += 4) dv.setUint32(0x1000 + i, 0xd65f03c0, true);
  full.set(ehBytes, 0x2000);
  // Garbage after terminator should never be parsed
  full.fill(0xff, 0x2000 + ehBytes.length);

  const image = new BinaryImage(full, { format: 'elf', arch: 'arm64', bits: 64, endian: 'little' });
  image.addSegment({
    name: 'LOAD0', address: 0x1000n, size: 0x100n, fileOffset: 0x1000n, fileSize: 0x100n,
    perms: { read: true, write: false, execute: true }, source: 'PT_LOAD',
  });
  image.addSection({
    name: '.text', address: 0x1000n, size: 0x100n, fileOffset: 0x1000n, fileSize: 0x100n,
    perms: { read: true, write: false, execute: true },
  });

  parseEhFrameSection(
    new ByteView(full, { littleEndian: true }),
    { name: '.eh_frame', addr: ehAddr, offset: 0x2000n, size: BigInt(ehBytes.length + 16) },
    image,
    64,
    null,
  );

  assert.equal(image.metadata.ehFrameSection?.terminated, true);
  assert.equal(image.metadata.ehFrameSection?.validatedEntries, 1);
  assert.equal(image.functions.length, 1);
  assert.equal(image.functions[0].address, 0x1000n);
  assert.equal(image.functions[0].size, 0x20n);
  assert.equal(image.functions[0].exactFunctionStart, true);
});

test('prefetchELFRanges includes .eh_frame as a lower-priority candidate when .eh_frame_hdr is absent', async () => {
  const { bytes, ehFrameOff, ehFrameSize } = buildStrippedStaticAarch64ElfWithEhFrame([
    { address: 0x400000n, size: 0x40n },
    { address: 0x400040n, size: 0x80n },
  ]);
  const source = asByteSource(bytes);
  const prefetched = await prefetchELFRanges(source, bytes.subarray(0, 16), { maxCachedBytes: 1024 * 1024 });

  const coversEhFrame = prefetched.some((chunk) => {
    const start = Number(chunk.offset);
    const end = start + chunk.bytes.byteLength;
    return start <= ehFrameOff && end >= ehFrameOff + ehFrameSize;
  });
  assert.equal(coversEhFrame, true, 'expected prefetchELFRanges to cover .eh_frame when .eh_frame_hdr is absent');
});
