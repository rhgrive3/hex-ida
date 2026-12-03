import { stableDigest, stableDigestBytes } from '../core/identity/index.js';
import { createRebuildTransaction } from './transaction-v2.js';

/**
 * Small, deliberately conservative format-aware rebuild adapter.
 *
 * The transaction engine is intentionally format agnostic.  This adapter is
 * the production contract for conservative format-aware mutations that F6 can
 * prove without relocating code or re-encoding loader state:
 *   - ELF64 .comment contents (a non-allocatable section), and
 *   - appending one non-loaded ELF64 SHT_NOBITS section when the existing
 *     section-name table has exact in-place room for the new name,
 *   - increasing the PE32/PE32+ .text virtual size within the existing
 *     section-alignment bucket, without moving file bytes,
 *   - the PE COFF timestamp (a fixed-width file-header field).
 *   - a Mach-O 64 LC_VERSION_MIN_MACOSX version field.
 *
 * It never rewrites instructions, relocations, bindings, imports, exports,
 * unwind/debug records, or signatures.  The fixed-size operations prove those
 * regions byte-identical with an independent source/output object report, and
 * reject signed or build-identified inputs whose identity would become stale.
 * Unsupported images fail closed.
 */

export const FORMAT_SAFE_REBUILD_SCHEMA = 'hex-format-safe-rebuild/v1';

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
const PE_MAGIC = [0x4d, 0x5a];
const PE_SIGNATURE = [0x50, 0x45, 0x00, 0x00];
const MACHO64_MAGIC = 0xfeedfacf;
const MACHO_X86_64_CPU = 0x01000007;
const MACHO_ARM64_CPU = 0x0100000c;
const MACHO_LC_SEGMENT_64 = 0x19;
const MACHO_SECTION_TYPE = 0xff;
const MACHO_S_ZEROFILL = 0x1;
const MACHO_S_GB_ZEROFILL = 0xc;
const MACHO_S_THREAD_LOCAL_ZEROFILL = 0x12;
const MACHO64_HEADER_SIZE = 32;
const LC_VERSION_MIN_MACOSX = 0x24;
const LC_CODE_SIGNATURE = 0x1d;
const ELF_X86_64_MACHINE = 0x3e;
const PE_I386_MACHINE = 0x14c;
const PE_AMD64_MACHINE = 0x8664;
const ELF64_HEADER_SIZE = 64;
const ELF64_SECTION_HEADER_SIZE = 64;
const ELF_SHT_NOBITS = 8;
const ELF_SHT_NOTE = 7;
const PE_SECTION_HEADER_SIZE = 40;
const MAX_FORMAT_IMAGE_BYTES = 128 * 1024 * 1024;

function fail(code) {
  throw new TypeError(code);
}

function bytesOf(value, code = 'format-safe-bytes-required') {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 0xff)) return Uint8Array.from(value);
  fail(code);
}

function digestBytes(value) {
  return `bytes:${stableDigestBytes(bytesOf(value))}`;
}

function sameBytes(left, right) {
  const a = bytesOf(left);
  const b = bytesOf(right);
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}

function hasPrefix(value, prefix, offset = 0) {
  const source = bytesOf(value);
  return prefix.every((byte, index) => source[offset + index] === byte);
}

function ensureRange(bytes, offset, length, code = 'format-safe-range-invalid') {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset > bytes.length - length) fail(code);
}

function dataView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function u16(bytes, offset) {
  ensureRange(bytes, offset, 2);
  return dataView(bytes).getUint16(offset, true);
}

function u32(bytes, offset) {
  ensureRange(bytes, offset, 4);
  return dataView(bytes).getUint32(offset, true);
}

function u64(bytes, offset) {
  ensureRange(bytes, offset, 8);
  return dataView(bytes).getBigUint64(offset, true);
}

function boundedNumber(value, code = 'format-safe-offset-invalid') {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) fail(code);
  return Number(value);
}

function text(bytes) {
  let result = '';
  for (const byte of bytes) {
    if (byte === 0) break;
    result += String.fromCharCode(byte);
  }
  return result;
}

function bytesDigestMasked(bytes, offset, length) {
  const masked = bytesOf(bytes);
  ensureRange(masked, offset, length);
  return stableDigestBytes(masked, 0, masked.length, offset, offset + length);
}

function bytesDigestMaskedRanges(bytes, ranges) {
  const masked = bytesOf(bytes);
  for (const { offset, length } of ranges) {
    ensureRange(masked, offset, length);
    masked.fill(0, offset, offset + length);
  }
  return stableDigestBytes(masked);
}

function elfSections(bytes, header) {
  const sections = [];
  for (let index = 0; index < header.sectionCount; index++) {
    const offset = header.sectionTableOffset + index * ELF64_SECTION_HEADER_SIZE;
    const nameOffset = u32(bytes, offset);
    const type = u32(bytes, offset + 4);
    const flags = u64(bytes, offset + 8);
    const address = u64(bytes, offset + 16);
    const fileOffset = boundedNumber(u64(bytes, offset + 24));
    const size = boundedNumber(u64(bytes, offset + 32));
    const link = u32(bytes, offset + 40);
    const info = u32(bytes, offset + 44);
    const alignment = u64(bytes, offset + 48);
    const entrySize = u64(bytes, offset + 56);
    if (type === 8) {
      // SHT_NOBITS sections (normally .bss) have a memory size but occupy no
      // bytes in the file.  Only the notional file offset is bounded.
      if (fileOffset > bytes.length) fail('format-safe-elf-nobits-file-range-invalid');
    } else ensureRange(bytes, fileOffset, size, 'format-safe-elf-section-range-invalid');
    sections.push({
      index,
      nameOffset,
      name: null,
      type,
      flags: flags.toString(),
      address: address.toString(),
      offset: fileOffset,
      size,
      link,
      info,
      alignment: alignment.toString(),
      entrySize: entrySize.toString(),
      data: type === 8 ? new Uint8Array() : bytes.slice(fileOffset, fileOffset + size),
    });
  }
  if (header.sectionNameIndex >= sections.length) fail('format-safe-elf-section-name-table-invalid');
  const names = sections[header.sectionNameIndex];
  if (names.type !== 3) fail('format-safe-elf-section-name-table-type-invalid');
  for (const section of sections) {
    if (section.nameOffset >= names.size) fail('format-safe-elf-section-name-offset-invalid');
    section.name = text(names.data.slice(section.nameOffset));
  }
  return sections;
}

function parseElf(bytes) {
  if (bytes.length > MAX_FORMAT_IMAGE_BYTES) fail('format-safe-image-budget-exceeded');
  ensureRange(bytes, 0, ELF64_HEADER_SIZE, 'format-safe-elf-header-truncated');
  if (!hasPrefix(bytes, ELF_MAGIC) || bytes[4] !== 2 || bytes[5] !== 1) fail('format-safe-elf64-little-endian-required');
  const header = {
    type: u16(bytes, 16),
    machine: u16(bytes, 18),
    version: u32(bytes, 20),
    entry: u64(bytes, 24).toString(),
    programHeaderOffset: boundedNumber(u64(bytes, 32)),
    sectionTableOffset: boundedNumber(u64(bytes, 40)),
    flags: u32(bytes, 48),
    headerSize: u16(bytes, 52),
    programHeaderSize: u16(bytes, 54),
    programHeaderCount: u16(bytes, 56),
    sectionHeaderSize: u16(bytes, 58),
    sectionCount: u16(bytes, 60),
    sectionNameIndex: u16(bytes, 62),
  };
  if (header.machine !== ELF_X86_64_MACHINE) fail('format-safe-elf-architecture-unsupported');
  if (header.headerSize !== ELF64_HEADER_SIZE || header.sectionHeaderSize !== ELF64_SECTION_HEADER_SIZE) fail('format-safe-elf-header-size-invalid');
  if (header.programHeaderCount > 0 && header.programHeaderSize !== 56) fail('format-safe-elf-program-header-size-invalid');
  ensureRange(bytes, header.programHeaderOffset, header.programHeaderSize * header.programHeaderCount, 'format-safe-elf-program-table-invalid');
  ensureRange(bytes, header.sectionTableOffset, header.sectionHeaderSize * header.sectionCount, 'format-safe-elf-section-table-invalid');
  const sections = elfSections(bytes, header);
  const comment = sections.find((section) => section.name === '.comment');
  if (!comment || comment.type !== 1 || (BigInt(comment.flags) & 0x2n) !== 0n || comment.size < 2) fail('format-safe-elf-comment-target-unavailable');
  const signatureSensitiveSections = sections.filter((section) => section.type === ELF_SHT_NOTE || /(?:build-id|signature|sigstore|ima)/i.test(section.name));
  return {
    format: 'elf',
    architecture: 'x86_64',
    header,
    sections,
    target: comment,
    programHeadersDigest: stableDigest(Array.from(bytes.slice(header.programHeaderOffset, header.programHeaderOffset + header.programHeaderSize * header.programHeaderCount))),
    sectionTableDigest: stableDigest(Array.from(bytes.slice(header.sectionTableOffset, header.sectionTableOffset + header.sectionHeaderSize * header.sectionCount))),
    maskedFileDigest: bytesDigestMasked(bytes, comment.offset, comment.size),
    signatureState: signatureSensitiveSections.length === 0 ? 'unsigned' : 'signature-or-build-identity-present',
  };
}

function peSections(bytes, header) {
  const sections = [];
  for (let index = 0; index < header.sectionCount; index++) {
    const offset = header.sectionTableOffset + index * PE_SECTION_HEADER_SIZE;
    const name = text(bytes.slice(offset, offset + 8));
    const virtualSize = u32(bytes, offset + 8);
    const virtualAddress = u32(bytes, offset + 12);
    const rawSize = u32(bytes, offset + 16);
    const rawOffset = u32(bytes, offset + 20);
    const characteristics = u32(bytes, offset + 36);
    if (rawSize > 0) ensureRange(bytes, rawOffset, rawSize, 'format-safe-pe-section-range-invalid');
    sections.push({ index, name, virtualSize, virtualAddress, rawSize, rawOffset, characteristics, data: rawSize > 0 ? bytes.slice(rawOffset, rawOffset + rawSize) : new Uint8Array() });
  }
  return sections;
}

function parsePe(bytes) {
  if (bytes.length > MAX_FORMAT_IMAGE_BYTES) fail('format-safe-image-budget-exceeded');
  ensureRange(bytes, 0, 0x40, 'format-safe-pe-dos-header-truncated');
  if (!hasPrefix(bytes, PE_MAGIC)) fail('format-safe-pe-dos-signature-invalid');
  const peOffset = u32(bytes, 0x3c);
  ensureRange(bytes, peOffset, 24, 'format-safe-pe-header-truncated');
  if (!hasPrefix(bytes, PE_SIGNATURE, peOffset)) fail('format-safe-pe-signature-invalid');
  const machine = u16(bytes, peOffset + 4);
  const sectionCount = u16(bytes, peOffset + 6);
  const timestamp = u32(bytes, peOffset + 8);
  const optionalHeaderSize = u16(bytes, peOffset + 20);
  const optionalOffset = peOffset + 24;
  ensureRange(bytes, optionalOffset, optionalHeaderSize, 'format-safe-pe-optional-header-truncated');
  const optionalMagic = u16(bytes, optionalOffset);
  if (machine === PE_I386_MACHINE && optionalMagic !== 0x10b) fail('format-safe-pe32-optional-header-invalid');
  if (machine === PE_AMD64_MACHINE && optionalMagic !== 0x20b) fail('format-safe-pe32plus-optional-header-invalid');
  if (![PE_I386_MACHINE, PE_AMD64_MACHINE].includes(machine)) fail('format-safe-pe-architecture-unsupported');
  if (optionalHeaderSize < (optionalMagic === 0x10b ? 96 : 112)) fail('format-safe-pe-optional-header-too-small');
  const imageBase = optionalMagic === 0x10b ? BigInt(u32(bytes, optionalOffset + 28)) : u64(bytes, optionalOffset + 24);
  const optional = {
    magic: optionalMagic,
    entryRva: u32(bytes, optionalOffset + 16),
    imageBase: imageBase.toString(),
    sectionAlignment: u32(bytes, optionalOffset + 32),
    fileAlignment: u32(bytes, optionalOffset + 36),
    sizeOfImage: u32(bytes, optionalOffset + 56),
    sizeOfHeaders: u32(bytes, optionalOffset + 60),
    subsystem: u16(bytes, optionalOffset + 68),
    numberOfRvaAndSizes: u32(bytes, optionalOffset + (optionalMagic === 0x10b ? 92 : 108)),
  };
  const dataDirectoryOffset = optionalOffset + (optionalMagic === 0x10b ? 96 : 112);
  let certificateTableOffset = 0;
  let certificateTableSize = 0;
  if (optional.numberOfRvaAndSizes > 4) {
    /* Microsoft PE/COFF: probing the Data Directory must not read past
     * SizeOfOptionalHeader. NumberOfRvaAndSizes alone is not a boundary
     * authority — with a minimal header the Certificate Table entry would
     * alias section-table bytes (#5568). The optional header was already
     * range-checked in-file, so header containment implies file bounds. */
    if (dataDirectoryOffset + 5 * 8 > optionalOffset + optionalHeaderSize) fail('format-safe-pe-data-directory-truncated');
    certificateTableOffset = u32(bytes, dataDirectoryOffset + 4 * 8);
    certificateTableSize = u32(bytes, dataDirectoryOffset + 4 * 8 + 4);
    if ((certificateTableOffset === 0) !== (certificateTableSize === 0)) fail('format-safe-pe-certificate-directory-invalid');
    if (certificateTableSize > 0) ensureRange(bytes, certificateTableOffset, certificateTableSize, 'format-safe-pe-certificate-range-invalid');
  }
  const sectionTableOffset = optionalOffset + optionalHeaderSize;
  ensureRange(bytes, sectionTableOffset, sectionCount * PE_SECTION_HEADER_SIZE, 'format-safe-pe-section-table-invalid');
  const header = { peOffset, machine, sectionCount, timestamp, optionalHeaderSize, optionalOffset, sectionTableOffset, optional };
  const sections = peSections(bytes, header);
  const checkSum = u32(bytes, optionalOffset + 64);
  return {
    format: 'pe',
    architecture: machine === PE_I386_MACHINE ? 'x86' : 'x86_64',
    header,
    sections,
    checkSum,
    target: { name: 'COFF.TimeDateStamp', offset: peOffset + 8, size: 4, data: bytes.slice(peOffset + 8, peOffset + 12) },
    maskedFileDigest: bytesDigestMasked(bytes, peOffset + 8, 4),
    signatureState: certificateTableSize === 0 ? 'unsigned' : 'authenticode-present',
  };
}

function parseMacho(bytes) {
  if (bytes.length > MAX_FORMAT_IMAGE_BYTES) fail('format-safe-image-budget-exceeded');
  ensureRange(bytes, 0, MACHO64_HEADER_SIZE, 'format-safe-macho64-header-truncated');
  if (u32(bytes, 0) !== MACHO64_MAGIC) fail('format-safe-macho64-little-endian-required');
  const cpuType = u32(bytes, 4);
  const architecture = cpuType === MACHO_X86_64_CPU ? 'x86_64' : cpuType === MACHO_ARM64_CPU ? 'arm64' : null;
  if (!architecture) fail('format-safe-macho-architecture-unsupported');
  const header = {
    cpuType,
    cpuSubtype: u32(bytes, 8),
    fileType: u32(bytes, 12),
    loadCommandCount: u32(bytes, 16),
    loadCommandsSize: u32(bytes, 20),
    flags: u32(bytes, 24),
    reserved: u32(bytes, 28),
  };
  ensureRange(bytes, MACHO64_HEADER_SIZE, header.loadCommandsSize, 'format-safe-macho-load-commands-range-invalid');
  const commandsEnd = MACHO64_HEADER_SIZE + header.loadCommandsSize;
  const loadCommands = [];
  const sections = [];
  const segments = [];
  let offset = MACHO64_HEADER_SIZE;
  let target = null;
  let hasCodeSignature = false;
  for (let index = 0; index < header.loadCommandCount; index++) {
    ensureRange(bytes, offset, 8, 'format-safe-macho-load-command-truncated');
    const command = u32(bytes, offset);
    const size = u32(bytes, offset + 4);
    if (size < 8 || size % 8 !== 0 || offset > commandsEnd - size) fail('format-safe-macho-load-command-size-invalid');
    const entry = { index, command, offset, size, digest: stableDigest(Array.from(bytes.slice(offset, offset + size))) };
    if (command === LC_CODE_SIGNATURE) hasCodeSignature = true;
    if (command === MACHO_LC_SEGMENT_64) {
      if (size < 72) fail('format-safe-macho-segment-command-invalid');
      const segmentName = text(bytes.slice(offset + 8, offset + 24));
      const vmaddr = boundedNumber(u64(bytes, offset + 24));
      const vmsize = boundedNumber(u64(bytes, offset + 32));
      const fileOffset = boundedNumber(u64(bytes, offset + 40));
      const fileSize = boundedNumber(u64(bytes, offset + 48));
      const sectionCount = u32(bytes, offset + 64);
      if (size !== 72 + sectionCount * 80) fail('format-safe-macho-segment-section-table-invalid');
      ensureRange(bytes, fileOffset, fileSize, 'format-safe-macho-segment-file-range-invalid');
      const segment = { commandIndex: index, name: segmentName, vmaddr, vmsize, fileOffset, fileSize, sectionCount };
      segments.push(segment);
      for (let sectionIndex = 0; sectionIndex < sectionCount; sectionIndex++) {
        const sectionOffset = offset + 72 + sectionIndex * 80;
        const name = text(bytes.slice(sectionOffset, sectionOffset + 16));
        const sectionSegment = text(bytes.slice(sectionOffset + 16, sectionOffset + 32));
        const address = boundedNumber(u64(bytes, sectionOffset + 32));
        const sectionSize = boundedNumber(u64(bytes, sectionOffset + 40));
        const dataOffset = u32(bytes, sectionOffset + 48);
        const alignment = u32(bytes, sectionOffset + 52);
        const relocationOffset = u32(bytes, sectionOffset + 56);
        const relocationCount = u32(bytes, sectionOffset + 60);
        const flags = u32(bytes, sectionOffset + 64);
        const reserved1 = u32(bytes, sectionOffset + 68);
        const reserved2 = u32(bytes, sectionOffset + 72);
        const reserved3 = u32(bytes, sectionOffset + 76);
        const sectionType = flags & MACHO_SECTION_TYPE;
        const zeroFill = sectionType === MACHO_S_ZEROFILL || sectionType === MACHO_S_GB_ZEROFILL || sectionType === MACHO_S_THREAD_LOCAL_ZEROFILL;
        if (!zeroFill && sectionSize > 0) ensureRange(bytes, dataOffset, sectionSize, 'format-safe-macho-section-range-invalid');
        sections.push({
          index: sections.length,
          commandIndex: index,
          segmentIndex: segments.length - 1,
          segment: sectionSegment,
          name,
          address,
          size: sectionSize,
          offset: dataOffset,
          alignment,
          relocationOffset,
          relocationCount,
          flags,
          reserved1,
          reserved2,
          reserved3,
          data: zeroFill ? new Uint8Array() : bytes.slice(dataOffset, dataOffset + sectionSize),
          headerOffset: sectionOffset,
        });
      }
    }
    if (command === LC_VERSION_MIN_MACOSX) {
      if (size !== 16 || target) fail('format-safe-macho-version-command-invalid');
      target = { name: 'LC_VERSION_MIN_MACOSX.version', command, commandIndex: index, offset: offset + 8, size: 4, data: bytes.slice(offset + 8, offset + 12), originalVersion: u32(bytes, offset + 8), sdkVersion: u32(bytes, offset + 12) };
      entry.digest = bytesDigestMasked(bytes.slice(offset, offset + size), 8, 4);
    }
    loadCommands.push(entry);
    offset += size;
  }
  if (offset !== commandsEnd) fail('format-safe-macho-load-command-count-invalid');
  if (!target) fail('format-safe-macho-version-target-unavailable');
  return {
    format: 'macho', architecture, header, loadCommands, sections, segments, target,
    maskedFileDigest: bytesDigestMasked(bytes, target.offset, target.size),
    signatureState: hasCodeSignature ? 'code-signature-present' : 'unsigned',
  };
}

function parseImage(value) {
  const bytes = bytesOf(value);
  if (bytes.length >= 4 && u32(bytes, 0) === MACHO64_MAGIC) return parseMacho(bytes);
  if (hasPrefix(bytes, ELF_MAGIC)) return parseElf(bytes);
  if (hasPrefix(bytes, PE_MAGIC)) return parsePe(bytes);
  fail('format-safe-image-format-unrecognized');
}

function snapshot(image) {
  const base = {
    schema: FORMAT_SAFE_REBUILD_SCHEMA,
    format: image.format,
    architecture: image.architecture,
    maskedFileDigest: image.maskedFileDigest,
    signatureState: image.signatureState,
    sections: image.sections.map((section) => ({
      index: section.index,
      name: section.name,
      type: section.type ?? null,
      flags: section.flags ?? null,
      address: section.address ?? null,
      offset: section.offset ?? section.rawOffset ?? null,
      size: section.size ?? section.rawSize ?? null,
      link: section.link ?? null,
      info: section.info ?? null,
      alignment: section.alignment ?? null,
      entrySize: section.entrySize ?? null,
      virtualSize: section.virtualSize ?? null,
      virtualAddress: section.virtualAddress ?? null,
      characteristics: section.characteristics ?? null,
    })),
  };
  if (image.format === 'elf') {
    return { ...base, header: image.header, programHeadersDigest: image.programHeadersDigest, sectionTableDigest: image.sectionTableDigest };
  }
  if (image.format === 'macho') return { ...base, header: image.header, loadCommands: image.loadCommands, segments: image.segments };
  return { ...base, header: { ...image.header, timestamp: null } };
}

function expectedArchitecture(format, architecture) {
  const normalized = String(architecture || '').toLowerCase();
  if (format === 'elf' && normalized === 'x86_64') return normalized;
  if (format === 'pe' && ['x86', 'x86_64'].includes(normalized)) return normalized;
  if (format === 'macho' && ['x86_64', 'arm64'].includes(normalized)) return normalized;
  fail('format-safe-architecture-unsupported');
}

function utf8(value) {
  const encoder = new TextEncoder();
  return encoder.encode(String(value ?? ''));
}

function changed(left, right) {
  return !sameBytes(left, right);
}

function integerInRange(value, minimum, maximum, code) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) fail(code);
  return number;
}

function littleEndianBytes(length, write) {
  const result = new Uint8Array(length);
  write(new DataView(result.buffer));
  return result;
}

function alignUp(value, alignment) {
  return Math.ceil(value / alignment) * alignment;
}

function elfNobitsLayoutPlan(source, image, mutation) {
  const name = String(mutation.name ?? '.bss');
  if (name !== '.bss') fail('format-safe-elf-nobits-name-unsupported');
  if (image.sections.some((section) => section.name === name)) fail('format-safe-elf-nobits-name-duplicate');
  if (image.header.sectionCount >= 0xffff) fail('format-safe-elf-section-count-exhausted');
  const size = integerInRange(mutation.size, 1, 0x10000000, 'format-safe-elf-nobits-size-invalid');
  const alignment = integerInRange(mutation.alignment ?? 8, 1, 0x100000, 'format-safe-elf-nobits-alignment-invalid');
  if ((alignment & (alignment - 1)) !== 0) fail('format-safe-elf-nobits-alignment-invalid');
  const names = image.sections[image.header.sectionNameIndex];
  if (image.header.sectionNameIndex !== image.header.sectionCount - 1) fail('format-safe-elf-section-name-table-not-terminal');
  const encodedName = utf8(`${name}\0`);
  const nameOffset = names.offset + names.size;
  if (nameOffset + encodedName.length !== image.header.sectionTableOffset) fail('format-safe-elf-section-name-space-unavailable');
  if (source.length !== image.header.sectionTableOffset + image.header.sectionCount * ELF64_SECTION_HEADER_SIZE) fail('format-safe-elf-section-table-not-terminal');
  if ((source.length + ELF64_SECTION_HEADER_SIZE) % alignment !== 0) fail('format-safe-elf-nobits-offset-alignment-invalid');
  if (source.slice(nameOffset, nameOffset + encodedName.length).some((byte) => byte !== 0)) fail('format-safe-elf-section-name-space-not-zero');
  for (const section of image.sections) {
    if (section.type === ELF_SHT_NOBITS || section.index === image.header.sectionNameIndex || section.size <= 0) continue;
    if (section.offset < nameOffset + encodedName.length && nameOffset < section.offset + section.size) {
      fail('format-safe-elf-section-name-space-overlap');
    }
  }

  const sectionHeader = new Uint8Array(ELF64_SECTION_HEADER_SIZE);
  const sectionView = new DataView(sectionHeader.buffer);
  sectionView.setUint32(0, names.size, true);
  sectionView.setUint32(4, ELF_SHT_NOBITS, true);
  sectionView.setBigUint64(24, BigInt(source.length + ELF64_SECTION_HEADER_SIZE), true);
  sectionView.setBigUint64(32, BigInt(size), true);
  sectionView.setBigUint64(48, BigInt(alignment), true);

  const namesHeaderOffset = image.header.sectionTableOffset + image.header.sectionNameIndex * ELF64_SECTION_HEADER_SIZE;
  const operations = [
    {
      id: 'format-safe:elf:nobits:section-count',
      offset: 60,
      before: source.slice(60, 62),
      after: littleEndianBytes(2, (view) => view.setUint16(0, image.header.sectionCount + 1, true)),
    },
    {
      id: 'format-safe:elf:nobits:name',
      offset: nameOffset,
      before: source.slice(nameOffset, nameOffset + encodedName.length),
      after: encodedName,
    },
    {
      id: 'format-safe:elf:nobits:string-table-size',
      offset: namesHeaderOffset + 32,
      before: source.slice(namesHeaderOffset + 32, namesHeaderOffset + 40),
      after: littleEndianBytes(8, (view) => view.setBigUint64(0, BigInt(names.size + encodedName.length), true)),
    },
    {
      id: 'format-safe:elf:nobits:section-header',
      offset: source.length,
      before: new Uint8Array(),
      after: sectionHeader,
    },
  ].map((operation) => ({
    ...operation,
    provenance: {
      source: 'format-safe-rebuild-adapter',
      schema: FORMAT_SAFE_REBUILD_SCHEMA,
      mutationKind: mutation.kind,
      section: name,
    },
  }));
  return {
    operations,
    safeState: {
      schema: FORMAT_SAFE_REBUILD_SCHEMA,
      kind: mutation.kind,
      section: name,
      type: 'SHT_NOBITS',
      size,
      alignment,
      sourceSectionCount: image.header.sectionCount,
      outputSectionCount: image.header.sectionCount + 1,
      sectionNameOffset: names.size,
      sectionHeaderOffset: source.length,
    },
  };
}

function peSectionVirtualSizePlan(source, image, mutation) {
  if (image.format !== 'pe') fail('format-safe-pe-layout-format-mismatch');
  const sectionName = String(mutation.section ?? '.text');
  if (sectionName !== '.text') fail('format-safe-pe-layout-section-unsupported');
  const target = image.sections.find((section) => section.name === sectionName);
  if (!target || target.index !== 0) fail('format-safe-pe-layout-target-unavailable');
  const sectionAlignment = image.header.optional.sectionAlignment;
  const fileAlignment = image.header.optional.fileAlignment;
  if (!Number.isSafeInteger(sectionAlignment) || sectionAlignment < 1 || (sectionAlignment & (sectionAlignment - 1)) !== 0
    || !Number.isSafeInteger(fileAlignment) || fileAlignment < 1 || (fileAlignment & (fileAlignment - 1)) !== 0 || sectionAlignment < fileAlignment) {
    fail('format-safe-pe-layout-alignment-invalid');
  }
  const originalSizeOfImage = image.header.optional.sizeOfImage;
  const imageEnd = image.sections.reduce((end, section) => Math.max(end, section.virtualAddress + Math.max(section.virtualSize, section.rawSize)), 0);
  if (originalSizeOfImage !== alignUp(imageEnd, sectionAlignment)) fail('format-safe-pe-layout-size-of-image-invalid');
  const requestedSize = integerInRange(mutation.virtualSize, target.virtualSize + 1, 0x10000000, 'format-safe-pe-layout-virtual-size-invalid');
  const originalBucket = alignUp(target.virtualAddress + target.virtualSize, sectionAlignment);
  const outputBucket = alignUp(target.virtualAddress + requestedSize, sectionAlignment);
  if (originalBucket !== outputBucket) fail('format-safe-pe-layout-alignment-bucket-invalid');
  const targetStart = target.virtualAddress;
  const targetNewEnd = target.virtualAddress + requestedSize;
  for (const section of image.sections) {
    if (section === target) continue;
    const otherStart = section.virtualAddress;
    const otherEnd = section.virtualAddress + Math.max(section.virtualSize, section.rawSize, 1);
    if (targetStart < otherEnd && otherStart < targetNewEnd) {
      fail('format-safe-pe-layout-section-overlap');
    }
  }
  const sectionHeaderOffset = image.header.sectionTableOffset + target.index * PE_SECTION_HEADER_SIZE;
  return {
    operations: [{
      id: 'format-safe:pe:section-virtual-size',
      offset: sectionHeaderOffset + 8,
      before: source.slice(sectionHeaderOffset + 8, sectionHeaderOffset + 12),
      after: littleEndianBytes(4, (view) => view.setUint32(0, requestedSize, true)),
      provenance: {
        source: 'format-safe-rebuild-adapter',
        schema: FORMAT_SAFE_REBUILD_SCHEMA,
        mutationKind: mutation.kind,
        section: sectionName,
        originalVirtualSize: target.virtualSize,
        virtualSize: requestedSize,
      },
    }],
    safeState: {
      schema: FORMAT_SAFE_REBUILD_SCHEMA,
      kind: mutation.kind,
      section: sectionName,
      sourceSectionCount: image.header.sectionCount,
      outputSectionCount: image.header.sectionCount,
      sectionIndex: target.index,
      sectionHeaderOffset,
      virtualAddress: target.virtualAddress,
      rawSize: target.rawSize,
      originalVirtualSize: target.virtualSize,
      virtualSize: requestedSize,
      sectionAlignment,
      fileAlignment,
      originalSizeOfImage,
      outputSizeOfImage: originalSizeOfImage,
    },
  };
}

function machoSectionSizePlan(source, image, mutation) {
  if (image.format !== 'macho' || image.architecture !== 'x86_64') fail('format-safe-macho-layout-unsupported');
  const segmentName = String(mutation.segment ?? '__TEXT');
  const sectionName = String(mutation.section ?? '__text');
  if (segmentName !== '__TEXT' || sectionName !== '__text') fail('format-safe-macho-layout-section-unsupported');
  const target = image.sections.find((section) => section.segment === segmentName && section.name === sectionName);
  if (!target) fail('format-safe-macho-layout-target-unavailable');
  const segment = image.segments.find((item) => item.commandIndex === target.commandIndex);
  if (!segment || segment.sectionCount !== 2) fail('format-safe-macho-layout-segment-invalid');
  const segmentFileEnd = segment.fileOffset + segment.fileSize;
  if (target.offset < segment.fileOffset || target.offset + target.size > segmentFileEnd) {
    fail('format-safe-macho-layout-source-file-range-invalid');
  }
  if (target.address < segment.vmaddr || target.address + target.size > segment.vmaddr + segment.vmsize) {
    fail('format-safe-macho-layout-source-vm-range-invalid');
  }
  const isZeroFillSection = (section) => {
    const secType = section.flags & MACHO_SECTION_TYPE;
    return secType === MACHO_S_ZEROFILL || secType === MACHO_S_GB_ZEROFILL || secType === MACHO_S_THREAD_LOCAL_ZEROFILL;
  };
  /* Mach-O section file offsets and VM addresses are independent invariants:
     extending within the file gap can still drive the section's VM range into
     the next section's address range. Sections are identified by their owning
     LC_SEGMENT_64 command (commandIndex), not by the segment name string, and
     the source state must be overlap-free against every same-segment section
     before any extension is planned (#5001). */
  const segmentSections = image.sections.filter((section) => section.commandIndex === target.commandIndex);
  for (const section of segmentSections) {
    if (section === target || !section.size) continue;
    if (!isZeroFillSection(section) && section.offset < target.offset + target.size && target.offset < section.offset + section.size) {
      fail('format-safe-macho-layout-source-overlap');
    }
    if (section.address < target.address + target.size && target.address < section.address + section.size) {
      fail('format-safe-macho-layout-source-vm-overlap');
    }
  }
  const next = segmentSections
    .filter((section) => section !== target && !isZeroFillSection(section) && (section.offset > target.offset || (target.size === 0 && section.size > 0 && section.offset === target.offset)))
    .sort((left, right) => left.offset - right.offset)[0];
  const nextSectionOffset = Math.min(next?.offset ?? segmentFileEnd, segmentFileEnd);
  if (target.offset + target.size > nextSectionOffset) fail('format-safe-macho-layout-source-overlap');
  let availableGap = nextSectionOffset - (target.offset + target.size);
  const nextByAddress = segmentSections
    .filter((section) => section !== target && (section.address > target.address || (target.size === 0 && section.size > 0 && section.address === target.address)))
    .sort((left, right) => left.address - right.address)[0];
  if (nextByAddress) {
    const availableVmGap = nextByAddress.address - (target.address + target.size);
    if (availableVmGap < availableGap) availableGap = availableVmGap;
  }
  const segmentVmAvailable = (segment.vmaddr + segment.vmsize) - (target.address + target.size);
  if (segmentVmAvailable < availableGap) availableGap = segmentVmAvailable;
  const requestedSize = integerInRange(mutation.size, target.size + 1, target.size + availableGap, 'format-safe-macho-layout-size-invalid');
  for (const section of segmentSections) {
    if (section === target || !section.size) continue;
    if (!isZeroFillSection(section) && section.offset < target.offset + requestedSize && target.offset < section.offset + section.size) {
      fail('format-safe-macho-layout-source-overlap');
    }
    if (section.address < target.address + requestedSize && target.address < section.address + section.size) {
      fail('format-safe-macho-layout-source-vm-overlap');
    }
  }
  const sectionHeaderOffset = target.headerOffset;
  return {
    operations: [{
      id: 'format-safe:macho:section-size',
      offset: sectionHeaderOffset + 40,
      before: source.slice(sectionHeaderOffset + 40, sectionHeaderOffset + 48),
      after: littleEndianBytes(8, (view) => view.setBigUint64(0, BigInt(requestedSize), true)),
      provenance: {
        source: 'format-safe-rebuild-adapter',
        schema: FORMAT_SAFE_REBUILD_SCHEMA,
        mutationKind: mutation.kind,
        segment: segmentName,
        section: sectionName,
        originalSize: target.size,
        size: requestedSize,
      },
    }],
    safeState: {
      schema: FORMAT_SAFE_REBUILD_SCHEMA,
      kind: mutation.kind,
      segment: segmentName,
      section: sectionName,
      sourceSectionCount: image.sections.length,
      outputSectionCount: image.sections.length,
      segmentSectionCount: segment.sectionCount,
      segmentCommandIndex: segment.commandIndex,
      segmentCommandName: segment.name,
      segmentFileOffset: segment.fileOffset,
      segmentFileSize: segment.fileSize,
      sectionIndex: target.index,
      sectionHeaderOffset,
      sectionOffset: target.offset,
      nextSectionOffset,
      originalSize: target.size,
      size: requestedSize,
    },
  };
}

function reject(reason, detail = null) {
  return Object.freeze({ ok: false, status: 'rejected', reason, ...(detail == null ? {} : { detail: String(detail) }) });
}

/**
 * Create a transaction for a supported conservative format mutation.
 *
 * The source is inspected before the transaction is created, so a synthetic
 * byte array or a wrong format cannot be promoted by merely labelling it.
 */
export function createFormatSafeRebuildTransaction(input = {}) {
  const source = bytesOf(input.source);
  if (source.length === 0 || source.length > MAX_FORMAT_IMAGE_BYTES) fail('format-safe-source-budget-invalid');
  const format = String(input.format || '').toLowerCase();
  if (!['elf', 'macho', 'pe'].includes(format)) fail('format-safe-format-unsupported');
  const architecture = expectedArchitecture(format, input.architecture);
  const image = parseImage(source);
  if (image.format !== format || image.architecture !== architecture) fail('format-safe-source-identity-mismatch');
  if (image.signatureState !== 'unsigned') fail('format-safe-signed-or-build-identified-input-unsupported');
  if (format === 'pe' && image.checkSum !== 0) fail('format-safe-pe-checksum-nonzero-unsupported');
  const mutation = input.mutation;
  if (!mutation || typeof mutation !== 'object' || Array.isArray(mutation)) fail('format-safe-mutation-required');
  let operations;
  let safeState;
  if (mutation.kind === 'elf-comment') {
    if (format !== 'elf') fail('format-safe-mutation-format-mismatch');
    const tag = String(mutation.tag ?? '');
    const encoded = utf8(tag);
    if (encoded.length === 0 || encoded.length >= image.target.size) fail('format-safe-elf-comment-tag-too-large');
    const after = new Uint8Array(image.target.size);
    after.set(encoded);
    const before = image.target.data;
    if (!changed(before, after)) fail('format-safe-mutation-no-change');
    operations = [{ id: 'format-safe:elf:.comment', offset: image.target.offset, before, after, provenance: { source: 'format-safe-rebuild-adapter', schema: FORMAT_SAFE_REBUILD_SCHEMA, mutationKind: mutation.kind, section: '.comment', tag } }];
    safeState = { schema: FORMAT_SAFE_REBUILD_SCHEMA, kind: mutation.kind, section: '.comment', offset: image.target.offset, size: image.target.size, replacementDigest: digestBytes(after), signaturePolicy:'unsigned-input-required' };
  } else if (mutation.kind === 'elf-add-nobits-section') {
    if (format !== 'elf') fail('format-safe-mutation-format-mismatch');
    ({ operations, safeState } = elfNobitsLayoutPlan(source, image, mutation));
  } else if (mutation.kind === 'pe-section-virtual-size') {
    if (format !== 'pe') fail('format-safe-mutation-format-mismatch');
    ({ operations, safeState } = peSectionVirtualSizePlan(source, image, mutation));
  } else if (mutation.kind === 'macho-section-size') {
    if (format !== 'macho') fail('format-safe-mutation-format-mismatch');
    ({ operations, safeState } = machoSectionSizePlan(source, image, mutation));
  } else if (mutation.kind === 'macho-min-version') {
    if (format !== 'macho') fail('format-safe-mutation-format-mismatch');
    const version = Number(mutation.version);
    if (!Number.isSafeInteger(version) || version < 0 || version > 0xffffffff) fail('format-safe-macho-version-invalid');
    const before = image.target.data;
    const after = new Uint8Array(4);
    new DataView(after.buffer).setUint32(0, version, true);
    if (!changed(before, after)) fail('format-safe-mutation-no-change');
    operations = [{ id: 'format-safe:macho:min-version', offset: image.target.offset, before, after, provenance: { source: 'format-safe-rebuild-adapter', schema: FORMAT_SAFE_REBUILD_SCHEMA, mutationKind: mutation.kind, command: image.target.name, version } }];
    safeState = { schema: FORMAT_SAFE_REBUILD_SCHEMA, kind: mutation.kind, command: image.target.name, commandIndex: image.target.commandIndex, offset: image.target.offset, size: 4, originalVersion: image.target.originalVersion, replacementVersion: version, sdkVersion: image.target.sdkVersion, signaturePolicy:'unsigned-input-required' };
  } else if (mutation.kind === 'pe-timestamp') {
    if (format !== 'pe') fail('format-safe-mutation-format-mismatch');
    const timestamp = Number(mutation.timestamp);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > 0xffffffff) fail('format-safe-pe-timestamp-invalid');
    const before = image.target.data;
    const after = new Uint8Array(4);
    new DataView(after.buffer).setUint32(0, timestamp, true);
    if (!changed(before, after)) fail('format-safe-mutation-no-change');
    operations = [{ id: 'format-safe:pe:timestamp', offset: image.target.offset, before, after, provenance: { source: 'format-safe-rebuild-adapter', schema: FORMAT_SAFE_REBUILD_SCHEMA, mutationKind: mutation.kind, field: 'COFF.TimeDateStamp', timestamp } }];
    safeState = { schema: FORMAT_SAFE_REBUILD_SCHEMA, kind: mutation.kind, field: 'COFF.TimeDateStamp', offset: image.target.offset, size: 4, originalTimestamp: image.header.timestamp, replacementTimestamp: timestamp, signaturePolicy:'unsigned-input-required' };
  } else fail('format-safe-mutation-kind-unsupported');
  const sourceHash = input.sourceHash == null ? digestBytes(source) : String(input.sourceHash);
  if (sourceHash !== digestBytes(source)) fail('format-safe-source-hash-mismatch');
  return createRebuildTransaction({
    binaryId: input.binaryId,
    sourceHash,
    format,
    architecture,
    loaderVersion: input.loaderVersion,
    operations,
    impact: { layoutMoving: ['elf-add-nobits-section', 'pe-section-virtual-size', 'macho-section-size'].includes(mutation.kind), sections: [safeState.section || safeState.field || safeState.command], relocationBindings: [] },
    expectedOriginalState: { sourceHash, formatSafe: safeState },
    ...(input.discoveryArtifact == null ? {} : { discoveryArtifact: input.discoveryArtifact }),
    additionalValidators: ['format-invariants'],
    requireIndependentOracle: true,
  });
}

/**
 * Validator callback for validateRebuildTransaction.  It checks the exact
 * operation, re-parses both images, and compares a whole-file digest masked
 * only at the supported metadata field.  Any header/table/section mutation or
 * format change therefore fails closed.
 */
export function validateFormatSafeMutation({ transaction, original, output } = {}) {
  try {
    const source = bytesOf(original);
    const candidate = bytesOf(output);
    if (!transaction || transaction.schemaVersion !== 'hex-rebuild-transaction-v2') return reject('format-safe-transaction-invalid');
    const format = String(transaction.format || '').toLowerCase();
    const architecture = expectedArchitecture(format, transaction.architecture);
    const sourceImage = parseImage(source);
    const outputImage = parseImage(candidate);
    if (sourceImage.format !== format || outputImage.format !== format || sourceImage.architecture !== architecture || outputImage.architecture !== architecture) return reject('format-safe-format-identity-mismatch');
    if (sourceImage.signatureState !== 'unsigned') return reject('format-safe-signed-or-build-identified-input-unsupported');
    if (format === 'pe' && (sourceImage.checkSum !== 0 || outputImage.checkSum !== 0)) return reject('format-safe-pe-checksum-nonzero-unsupported');
    if (digestBytes(source) !== transaction.sourceHash) return reject('format-safe-source-hash-mismatch');
    const safeState = transaction.expectedOriginalState?.formatSafe;
    if (!safeState || safeState.schema !== FORMAT_SAFE_REBUILD_SCHEMA) return reject('format-safe-state-missing');
    if (safeState.kind === 'elf-add-nobits-section') {
      if (format !== 'elf' || transaction.operations?.length !== 4 || transaction.impact?.layoutMoving !== true) return reject('format-safe-elf-layout-operation-invalid');
      const expected = elfNobitsLayoutPlan(source, sourceImage, safeState);
      const canonicalExpectedOperations = expected.operations.map((operation) => ({
        ...operation,
        offset: String(operation.offset),
        before: Array.from(operation.before),
        after: Array.from(operation.after),
        address: null,
      }));
      if (stableDigest(transaction.operations) !== stableDigest(canonicalExpectedOperations)) return reject('format-safe-operation-bytes-mismatch');
      if (candidate.length !== source.length + ELF64_SECTION_HEADER_SIZE) return reject('format-safe-elf-layout-size-mismatch');
      if (outputImage.header.sectionCount !== safeState.outputSectionCount || sourceImage.header.sectionCount !== safeState.sourceSectionCount) return reject('format-safe-elf-section-count-mismatch');
      const appended = outputImage.sections.at(-1);
      if (!appended || appended.name !== safeState.section || appended.type !== ELF_SHT_NOBITS || appended.size !== safeState.size
        || appended.alignment !== String(safeState.alignment) || appended.flags !== '0' || appended.address !== '0'
        || appended.offset !== candidate.length) return reject('format-safe-elf-nobits-section-mismatch');
      if (stableDigest(sourceImage.sections.slice(0, -1)) !== stableDigest(outputImage.sections.slice(0, -2))) return reject('format-safe-elf-existing-sections-changed');
      const sourceNames = sourceImage.sections[sourceImage.header.sectionNameIndex];
      const outputNames = outputImage.sections[outputImage.header.sectionNameIndex];
      const appendedNameBytes = expected.operations[1].after;
      if (!sourceNames || !outputNames
        || outputNames.size !== sourceNames.size + appendedNameBytes.length
        || outputNames.data.length < sourceNames.size
        || !sameBytes(sourceNames.data.subarray(0, sourceNames.size), outputNames.data.subarray(0, sourceNames.size))
        || !sameBytes(outputNames.data.subarray(sourceNames.size), appendedNameBytes)) {
        return reject('format-safe-elf-name-table-mismatch');
      }
      const comparableSourceNames = { ...sourceNames, size: outputNames.size, data: outputNames.data };
      if (stableDigest(comparableSourceNames) !== stableDigest(outputNames)) return reject('format-safe-elf-name-table-mismatch');
      const inPlaceRanges = expected.operations.slice(0, 3).map((operation) => ({
        offset: operation.offset,
        length: operation.after.length,
      }));
      if (bytesDigestMaskedRanges(source, inPlaceRanges) !== bytesDigestMaskedRanges(candidate.subarray(0, source.length), inPlaceRanges)) {
        return reject('format-safe-elf-unchanged-bytes-differ');
      }
      if (!sameBytes(candidate.subarray(source.length), expected.operations[3].after)) {
        return reject('format-safe-elf-nobits-section-mismatch');
      }
      if (digestBytes(source) !== transaction.sourceHash) return reject('format-safe-source-hash-mismatch');
      return Object.freeze({
        ok: true,
        status: 'passed',
        format,
        architecture,
        mutationKind: safeState.kind,
        changed: true,
        sourceDigest: digestBytes(source),
        outputDigest: digestBytes(candidate),
        layoutEvidence: Object.freeze({ sectionCount: outputImage.header.sectionCount, section: Object.freeze({ name: appended.name, type: 'SHT_NOBITS', size: appended.size, alignment: Number(appended.alignment) }) }),
      });
    }
    if (safeState.kind === 'pe-section-virtual-size') {
      if (format !== 'pe' || transaction.operations?.length !== 1 || transaction.impact?.layoutMoving !== true) return reject('format-safe-pe-layout-operation-invalid');
      const expected = peSectionVirtualSizePlan(source, sourceImage, safeState);
      const canonicalExpectedOperations = expected.operations.map((operation) => ({
        ...operation,
        offset: String(operation.offset),
        before: Array.from(operation.before),
        after: Array.from(operation.after),
        address: null,
      }));
      if (stableDigest(transaction.operations) !== stableDigest(canonicalExpectedOperations)) return reject('format-safe-operation-bytes-mismatch');
      if (candidate.length !== source.length || outputImage.header.sectionCount !== sourceImage.header.sectionCount) return reject('format-safe-pe-layout-size-mismatch');
      if (sourceImage.header.optional.sizeOfImage !== safeState.originalSizeOfImage || outputImage.header.optional.sizeOfImage !== safeState.outputSizeOfImage) return reject('format-safe-pe-size-of-image-mismatch');
      const target = outputImage.sections[safeState.sectionIndex];
      if (!target || target.name !== safeState.section || target.virtualAddress !== safeState.virtualAddress
        || target.rawSize !== safeState.rawSize || target.virtualSize !== safeState.virtualSize) return reject('format-safe-pe-layout-section-mismatch');
      for (let index = 0; index < sourceImage.sections.length; index++) {
        const before = sourceImage.sections[index];
        const after = outputImage.sections[index];
        if (!after || before.name !== after.name || before.virtualAddress !== after.virtualAddress || before.rawSize !== after.rawSize
          || before.rawOffset !== after.rawOffset || before.characteristics !== after.characteristics
          || (index !== safeState.sectionIndex && before.virtualSize !== after.virtualSize)
          || !sameBytes(before.data, after.data)) return reject('format-safe-pe-existing-sections-changed');
      }
      const maskedSourceDigest = bytesDigestMasked(source, safeState.sectionHeaderOffset + 8, 4);
      const maskedOutputDigest = bytesDigestMasked(candidate, safeState.sectionHeaderOffset + 8, 4);
      if (maskedSourceDigest !== maskedOutputDigest) return reject('format-safe-pe-unchanged-bytes-differ');
      return Object.freeze({
        ok: true,
        status: 'passed',
        format,
        architecture,
        mutationKind: safeState.kind,
        changed: true,
        sourceDigest: digestBytes(source),
        outputDigest: digestBytes(candidate),
        layoutEvidence: Object.freeze({
          sectionCount: outputImage.header.sectionCount,
          section: Object.freeze({
            index: target.index,
            name: target.name,
            virtualAddress: target.virtualAddress,
            rawSize: target.rawSize,
            originalVirtualSize: safeState.originalVirtualSize,
            virtualSize: target.virtualSize,
            sectionAlignment: safeState.sectionAlignment,
            sizeOfImage: outputImage.header.optional.sizeOfImage,
          }),
        }),
      });
    }
    if (safeState.kind === 'macho-section-size') {
      if (format !== 'macho' || transaction.operations?.length !== 1 || transaction.impact?.layoutMoving !== true) return reject('format-safe-macho-layout-operation-invalid');
      let expected;
      try { expected = machoSectionSizePlan(source, sourceImage, safeState); }
      catch (error) { return reject(String(error?.message || 'format-safe-macho-layout-plan-invalid')); }
      const canonicalExpectedOperations = expected.operations.map((operation) => ({
        ...operation,
        offset: String(operation.offset),
        before: Array.from(operation.before),
        after: Array.from(operation.after),
        address: null,
      }));
      if (stableDigest(transaction.operations) !== stableDigest(canonicalExpectedOperations)) return reject('format-safe-operation-bytes-mismatch');
      if (candidate.length !== source.length || outputImage.sections.length !== sourceImage.sections.length) return reject('format-safe-macho-layout-size-mismatch');
      const target = outputImage.sections[safeState.sectionIndex];
      if (!target || target.segment !== safeState.segment || target.name !== safeState.section || target.offset !== safeState.sectionOffset
        || target.size !== safeState.size) return reject('format-safe-macho-layout-section-mismatch');
      const sourceTarget = sourceImage.sections[safeState.sectionIndex];
      for (let index = 0; index < sourceImage.sections.length; index++) {
        const before = sourceImage.sections[index];
        const after = outputImage.sections[index];
        const expectedData = index === safeState.sectionIndex ? source.slice(before.offset, before.offset + after.size) : before.data;
        if (!after || before.segment !== after.segment || before.name !== after.name || before.address !== after.address
          || before.offset !== after.offset || before.alignment !== after.alignment || before.relocationOffset !== after.relocationOffset
          || before.relocationCount !== after.relocationCount || before.flags !== after.flags || before.reserved1 !== after.reserved1
          || before.reserved2 !== after.reserved2 || before.reserved3 !== after.reserved3
          || (index !== safeState.sectionIndex && before.size !== after.size) || !sameBytes(expectedData, after.data)) {
          return reject('format-safe-macho-existing-sections-changed');
        }
      }
      const sourceSegment = sourceImage.segments.find((item) => item.commandIndex === safeState.segmentCommandIndex);
      const outputSegment = outputImage.segments.find((item) => item.commandIndex === safeState.segmentCommandIndex);
      if (!sourceSegment || !outputSegment || sourceSegment.name !== outputSegment.name || sourceSegment.fileOffset !== outputSegment.fileOffset
        || sourceSegment.fileSize !== outputSegment.fileSize || sourceSegment.sectionCount !== outputSegment.sectionCount
        || sourceSegment.vmaddr !== outputSegment.vmaddr || sourceSegment.vmsize !== outputSegment.vmsize) return reject('format-safe-macho-segment-changed');
      const maskedSourceDigest = bytesDigestMasked(source, safeState.sectionHeaderOffset + 40, 8);
      const maskedOutputDigest = bytesDigestMasked(candidate, safeState.sectionHeaderOffset + 40, 8);
      if (maskedSourceDigest !== maskedOutputDigest) return reject('format-safe-macho-unchanged-bytes-differ');
      if (!sourceTarget || sourceTarget.size !== safeState.originalSize || target.size !== safeState.size) return reject('format-safe-macho-layout-size-mismatch');
      return Object.freeze({
        ok: true,
        status: 'passed',
        format,
        architecture,
        mutationKind: safeState.kind,
        changed: true,
        sourceDigest: digestBytes(source),
        outputDigest: digestBytes(candidate),
        layoutEvidence: Object.freeze({
          sectionCount: outputImage.sections.length,
          segment: Object.freeze({ commandIndex: outputSegment.commandIndex, name: safeState.segment, fileOffset: outputSegment.fileOffset, fileSize: outputSegment.fileSize, sectionCount: outputSegment.sectionCount }),
          section: Object.freeze({ index: target.index, segment: target.segment, name: target.name, offset: target.offset, originalSize: sourceTarget.size, size: target.size, nextSectionOffset: safeState.nextSectionOffset }),
        }),
      });
    }
    if (transaction.operations?.length !== 1) return reject('format-safe-operation-count-invalid');
    const operation = transaction.operations[0];
    const offset = Number(BigInt(operation.offset));
    if (offset !== sourceImage.target.offset || operation.before.length !== sourceImage.target.size || operation.after.length !== sourceImage.target.size) return reject('format-safe-operation-target-mismatch');
    if (!sameBytes(operation.before, sourceImage.target.data) || !sameBytes(operation.after, candidate.slice(offset, offset + operation.after.length))) return reject('format-safe-operation-bytes-mismatch');
    if (!changed(operation.before, operation.after)) return reject('format-safe-mutation-no-change');
    if (digestBytes(source) !== transaction.sourceHash) return reject('format-safe-source-hash-mismatch');
    if (sourceImage.maskedFileDigest !== outputImage.maskedFileDigest) return reject('format-safe-unchanged-bytes-differ');
    if (stableDigest(snapshot(sourceImage)) !== stableDigest(snapshot(outputImage))) return reject('format-safe-structure-invariant-mismatch');
    if (safeState.offset !== offset || safeState.size !== operation.after.length) return reject('format-safe-state-missing');
    if (safeState.kind === 'elf-comment') {
      if (format !== 'elf' || safeState.section !== '.comment' || sourceImage.target.name !== '.comment' || digestBytes(operation.after) !== safeState.replacementDigest) return reject('format-safe-elf-state-mismatch');
    } else if (safeState.kind === 'macho-min-version') {
      if (format !== 'macho' || safeState.command !== 'LC_VERSION_MIN_MACOSX.version' || sourceImage.target.commandIndex !== safeState.commandIndex || sourceImage.target.originalVersion !== safeState.originalVersion || outputImage.target.originalVersion !== safeState.replacementVersion || sourceImage.target.sdkVersion !== safeState.sdkVersion || outputImage.target.sdkVersion !== safeState.sdkVersion) return reject('format-safe-macho-state-mismatch');
    } else if (safeState.kind === 'pe-timestamp') {
      if (format !== 'pe' || safeState.field !== 'COFF.TimeDateStamp' || sourceImage.header.timestamp !== safeState.originalTimestamp || outputImage.header.timestamp !== safeState.replacementTimestamp) return reject('format-safe-pe-state-mismatch');
    } else return reject('format-safe-state-kind-unsupported');
    return Object.freeze({
      ok: true, status: 'passed', format, architecture, mutationKind: safeState.kind, changed: true,
      sourceDigest: digestBytes(source), outputDigest: digestBytes(candidate),
      preservationEvidence: Object.freeze({
        complete:true,
        signaturePolicy:'unsigned-input-required',
        unchangedBytesExceptTarget:true,
        unchangedStructure:true,
        units:Object.freeze(['layout-and-structure','relocations-and-bindings','branch-ranges','unwind-and-debug','imports-and-exports','signature-consequence']),
      }),
    });
  } catch (error) {
    return reject('format-safe-parse-or-invariant-failure', error?.message || error);
  }
}

export function inspectFormatSafeImage(value) {
  const image = parseImage(bytesOf(value));
  return Object.freeze({ format: image.format, architecture: image.architecture, target: Object.freeze({ name: image.target.name || image.target.field, offset: image.target.offset, size: image.target.size }), snapshot: Object.freeze(snapshot(image)) });
}
