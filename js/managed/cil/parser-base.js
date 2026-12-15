import { deepFreeze } from '../../core/identity/index.js';
import { createManagedImageId, createManagedModuleId } from '../shared/identity.js';
import { CLI_HEADER_SIZE, validateCliHeaderSize } from './cli-header.js';
import { validateMetadataTableValidMask } from './metadata-layout.js';
import { createCilMetadataAdmission, isCilMetadataResourceLimit, isCilMetadataBudgetConfigError } from './metadata-budget.js';

function fail(code) { throw new TypeError(code); }

const CLI_DIRECTORY_INDEX = 14;
const METHOD_DEF_TABLE = 0x06;
const STANDALONE_SIG_TABLE = 0x11;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const UTF8_DECODER = new TextDecoder('utf-8');
const ASCII_DECODER = new TextDecoder('ascii');

function checkedRange(bytes, offset, size, code) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 || offset > bytes.length - size) {
    fail(code);
  }
  return { offset, size, end: offset + size };
}

function readU32(view, offset, code = 'cil-truncated-structure') {
  if (offset < 0 || offset + 4 > view.byteLength) fail(code);
  return view.getUint32(offset, true);
}

function readU16(view, offset, code = 'cil-truncated-structure') {
  if (offset < 0 || offset + 2 > view.byteLength) fail(code);
  return view.getUint16(offset, true);
}

export function align4(offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) fail('cil-offset-invalid');
  const remainder = offset % 4;
  const aligned = remainder === 0 ? offset : offset + (4 - remainder);
  if (!Number.isSafeInteger(aligned)) fail('cil-offset-overflow');
  return aligned;
}

function parseStringsHeap(bytes, offset, size, admission = null) {
  checkedRange(bytes, offset, size, 'cil-metadata-strings-out-of-bounds');
  if (size < 1 || bytes[offset] !== 0) fail('cil-invalid-strings-heap-zero-entry');
  const strings = [];
  let position = offset;
  const end = offset + size;
  while (position < end) {
    admission?.chargeOperations(1);
    const start = position;
    const maxStringBytes = admission?.limits?.maxStringBytes;
    while (position < end && bytes[position] !== 0) {
      position++;
      if (maxStringBytes != null && (position - start) > maxStringBytes) {
        admission.chargeStringBytes(position - start);
      }
    }
    const byteLength = position - start;
    if (byteLength > 0) admission?.chargeStringBytes(byteLength);
    let value;
    try {
      value = STRICT_UTF8_DECODER.decode(bytes.subarray(start, position));
    } catch {
      fail('cil-invalid-strings-utf8');
    }
    if (position < end) position++;
    if (value) strings.push(value);
  }
  return strings;
}


function readPeCliLayout(bytes, view) {
  if (bytes.length < 64 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return null;
  const peOffset = readU32(view, 0x3c, 'cil-truncated-pe-header');
  if (peOffset + 24 > bytes.length || bytes[peOffset] !== 0x50 || bytes[peOffset + 1] !== 0x45 || bytes[peOffset + 2] !== 0 || bytes[peOffset + 3] !== 0) {
    return null;
  }

  const sectionCount = readU16(view, peOffset + 6, 'cil-truncated-pe-coff-header');
  const optionalSize = readU16(view, peOffset + 20, 'cil-truncated-pe-coff-header');
  const optionalOffset = peOffset + 24;
  if (optionalSize < 2 || optionalOffset + optionalSize > bytes.length) return null;
  const optionalEnd = optionalOffset + optionalSize;
  const magic = readU16(view, optionalOffset, 'cil-truncated-pe-optional-header');
  let numberOfRvaAndSizesOffset;
  let dataDirectoryOffset;
  if (magic === 0x10b) {
    numberOfRvaAndSizesOffset = optionalOffset + 92;
    dataDirectoryOffset = optionalOffset + 96;
  } else if (magic === 0x20b) {
    numberOfRvaAndSizesOffset = optionalOffset + 108;
    dataDirectoryOffset = optionalOffset + 112;
  } else {
    return null;
  }
  if (numberOfRvaAndSizesOffset + 4 > optionalEnd) return null;
  const numberOfRvaAndSizes = readU32(view, numberOfRvaAndSizesOffset);
  if (numberOfRvaAndSizes <= CLI_DIRECTORY_INDEX || dataDirectoryOffset + (CLI_DIRECTORY_INDEX + 1) * 8 > optionalEnd) {
    return Object.freeze({ cliPresent: false });
  }

  const sectionTableOffset = optionalEnd;
  const sections = [];
  for (let index = 0; index < sectionCount; index++) {
    const sectionOffset = sectionTableOffset + index * 40;
    checkedRange(bytes, sectionOffset, 40, 'cil-truncated-pe-section-table');
    const virtualSize = readU32(view, sectionOffset + 8);
    const virtualAddress = readU32(view, sectionOffset + 12);
    const rawSize = readU32(view, sectionOffset + 16);
    const rawOffset = readU32(view, sectionOffset + 20);
    if (rawSize > 0) checkedRange(bytes, rawOffset, rawSize, 'cil-pe-section-out-of-bounds');
    sections.push({ virtualSize, virtualAddress, rawSize, rawOffset });
  }

  function mapRva(rva, size = 1, code = 'cil-rva-unmapped') {
    if (!Number.isSafeInteger(rva) || !Number.isSafeInteger(size) || rva < 0 || size < 0) fail(code);
    for (const section of sections) {
      const span = Math.max(section.virtualSize, section.rawSize);
      if (rva < section.virtualAddress || rva >= section.virtualAddress + span) continue;
      const delta = rva - section.virtualAddress;
      if (delta > section.rawSize || size > section.rawSize - delta) fail(code);
      const fileOffset = section.rawOffset + delta;
      checkedRange(bytes, fileOffset, size, code);
      return fileOffset;
    }
    fail(code);
  }

  const cliDirectoryOffset = dataDirectoryOffset + CLI_DIRECTORY_INDEX * 8;
  const cliRva = readU32(view, cliDirectoryOffset, 'cil-truncated-cli-directory');
  const cliSize = readU32(view, cliDirectoryOffset + 4, 'cil-truncated-cli-directory');
  if (cliRva === 0 || cliSize < CLI_HEADER_SIZE) return Object.freeze({ cliPresent: false });
  const cliOffset = mapRva(cliRva, CLI_HEADER_SIZE, 'cil-cli-header-unmapped');
  const cliHeaderSize = validateCliHeaderSize(
    readU32(view, cliOffset, 'cil-truncated-cli-header'),
    cliSize,
  );
  mapRva(cliRva, cliHeaderSize, 'cil-cli-header-unmapped');
  const metadataRva = readU32(view, cliOffset + 8, 'cil-truncated-cli-header');
  const metadataSize = readU32(view, cliOffset + 12, 'cil-truncated-cli-header');
  if (metadataRva === 0 || metadataSize < 20) fail('cil-cli-metadata-directory-invalid');
  const metadataOffset = mapRva(metadataRva, metadataSize, 'cil-cli-metadata-unmapped');
  // ECMA-335 II.25.3.3: CLI Flags (+16) and the EntryPointToken union field
  // (+20) are the managed entry authority. Dropping them left the application
  // root unrecoverable and accepted clearly invalid entry tokens (#7735).
  const cliFlags = readU32(view, cliOffset + 16, 'cil-truncated-cli-header');
  const entryPointToken = readU32(view, cliOffset + 20, 'cil-truncated-cli-header');
  // II.25.3.3.1: the 32BITREQUIRED (0x2) bit is the loader's native
  // pointer-width authority and must reach the canonical image (#7775).
  // II.25.2.2: a 32BITREQUIRED image must also carry IMAGE_FILE_32BIT_MACHINE
  // in the COFF characteristics. A contradiction is a malformed image, not a
  // preference to resolve.
  const characteristics = readU16(view, peOffset + 22, 'cil-truncated-pe-coff-header');
  const machine32 = (characteristics & 0x0100) !== 0;
  const requires32Bit = (cliFlags & 0x00000002) !== 0;
  if (requires32Bit && !machine32) fail('cil-32bitrequired-machine-characteristic-mismatch');
  // 64-bit authority: PE32+ (0x20b optional-header magic) without 32BITREQUIRED.
  const requires64Bit = !requires32Bit && readU16(view, optionalOffset, 'cil-truncated-pe-optional-header') === 0x20b;
  // The CLI Resources directory (+24/+28) anchors embedded manifest resource
  // payloads. Without it the ManifestResource rows cannot be resolved to
  // bytes and embedded data vanishes from the canonical image (#7753).
  const resourcesRva = readU32(view, cliOffset + 24, 'cil-truncated-cli-header');
  const resourcesSize = readU32(view, cliOffset + 28, 'cil-truncated-cli-header');
  const resources = resourcesRva === 0 || resourcesSize === 0 ? null : {
    rva: resourcesRva,
    offset: mapRva(resourcesRva, resourcesSize, 'cil-resources-directory-unmapped'),
    size: resourcesSize,
  };
  return Object.freeze({
    cliPresent: true,
    mapRva,
    cliOffset,
    cliSize,
    metadataOffset,
    metadataSize,
    cliFlags,
    entryPointToken,
    requires32Bit,
    requires64Bit,
    resources,
  });
}

function codedIndexSize(rowCounts, tables, tagBits) {
  const maxRows = Math.max(...tables.map((table) => rowCounts[table] || 0));
  return maxRows < (1 << (16 - tagBits)) ? 2 : 4;
}

function tableIndexSize(rowCounts, table) {
  return (rowCounts[table] || 0) < 0x10000 ? 2 : 4;
}

function metadataRowSize(table, rowCounts, heapSizes) {
  const stringIndexSize = (heapSizes & 0x01) !== 0 ? 4 : 2;
  const guidIndexSize = (heapSizes & 0x02) !== 0 ? 4 : 2;
  const blobIndexSize = (heapSizes & 0x04) !== 0 ? 4 : 2;
  switch (table) {
    case 0x00: // Module
      return 2 + stringIndexSize + guidIndexSize * 3;
    case 0x01: // TypeRef
      return codedIndexSize(rowCounts, [0x00, 0x01, 0x1a, 0x23], 2) + stringIndexSize * 2;
    case 0x02: // TypeDef
      return 4 + stringIndexSize * 2
        + codedIndexSize(rowCounts, [0x01, 0x02, 0x1b], 2)
        + tableIndexSize(rowCounts, 0x04)
        + tableIndexSize(rowCounts, METHOD_DEF_TABLE);
    case 0x03: // FieldPtr
      return tableIndexSize(rowCounts, 0x04);
    case 0x04: // Field
      return 2 + stringIndexSize + blobIndexSize;
    case 0x05: // MethodPtr
      return tableIndexSize(rowCounts, METHOD_DEF_TABLE);
    case METHOD_DEF_TABLE: // MethodDef
      return 4 + 2 + 2 + stringIndexSize + blobIndexSize + tableIndexSize(rowCounts, rowCounts[0x07] ? 0x07 : 0x08);
    case 0x07: // ParamPtr
      return tableIndexSize(rowCounts, 0x08);
    case 0x08: // Param
      return 2 + 2 + stringIndexSize;
    case 0x09: // InterfaceImpl
      return tableIndexSize(rowCounts, 0x02)
        + codedIndexSize(rowCounts, [0x01, 0x02, 0x1b], 2);
    case 0x0a: // MemberRef
      return codedIndexSize(rowCounts, [0x02, 0x01, 0x1a, 0x06, 0x1b], 3)
        + stringIndexSize + blobIndexSize;
    case 0x0b: // Constant
      return 2 + codedIndexSize(rowCounts, [0x04, 0x08, 0x17], 2) + blobIndexSize;
    case 0x0c: // CustomAttribute
      return codedIndexSize(
        rowCounts,
        [0x06, 0x04, 0x01, 0x02, 0x08, 0x09, 0x0a, 0x00, 0x0e, 0x17, 0x14, 0x11, 0x1a, 0x1b, 0x20, 0x23, 0x26, 0x27, 0x28, 0x2a, 0x2c, 0x2b],
        5,
      ) + codedIndexSize(rowCounts, [0x06, 0x0a], 3) + blobIndexSize;
    case 0x0d: // FieldMarshal
      return codedIndexSize(rowCounts, [0x04, 0x08], 1) + blobIndexSize;
    case 0x0e: // DeclSecurity
      return 2 + codedIndexSize(rowCounts, [0x02, 0x06, 0x20], 2) + blobIndexSize;
    case 0x0f: // ClassLayout
      return 2 + 4 + tableIndexSize(rowCounts, 0x02);
    case 0x10: // FieldLayout
      return 4 + tableIndexSize(rowCounts, 0x04);
    case STANDALONE_SIG_TABLE: // StandAloneSig
      return blobIndexSize;
    default:
      fail(`cil-metadata-table-unsupported:${table}`);
  }
}

function readHeapIndex(view, offset, size, code) {
  return size === 2 ? readU16(view, offset, code) : readU32(view, offset, code);
}

function parseMetadataTables(bytes, view, tableStream, stringStream = null) {
  if (!tableStream) fail('cil-metadata-tables-missing');
  checkedRange(bytes, tableStream.offset, tableStream.size, 'cil-metadata-tables-out-of-bounds');
  if (tableStream.size < 24) fail('cil-metadata-tables-truncated');
  const start = tableStream.offset;
  const end = start + tableStream.size;
  const heapSizes = bytes[start + 6];
  const validLow = BigInt(readU32(view, start + 8, 'cil-metadata-tables-truncated'));
  const validHigh = BigInt(readU32(view, start + 12, 'cil-metadata-tables-truncated'));
  const valid = validLow | (validHigh << 32n);
  validateMetadataTableValidMask(valid);
  const rowCounts = new Array(64).fill(0);
  let pos = start + 24;
  for (let table = 0; table < 64; table++) {
    if ((valid & (1n << BigInt(table))) === 0n) continue;
    if (pos + 4 > end) fail('cil-metadata-row-counts-truncated');
    rowCounts[table] = readU32(view, pos, 'cil-metadata-row-counts-truncated');
    pos += 4;
  }

  const methodRvas = [];
  const standAloneSigBlobIndexes = [];
  let moduleName = null;
  const blobIndexSize = (heapSizes & 0x04) !== 0 ? 4 : 2;
  for (let table = 0; table <= STANDALONE_SIG_TABLE; table++) {
    const rows = rowCounts[table] || 0;
    if (rows === 0) continue;
    const rowSize = metadataRowSize(table, rowCounts, heapSizes);
    if (!Number.isSafeInteger(rowSize) || rowSize < 1 || rows > Math.floor((end - pos) / rowSize)) {
      fail('cil-metadata-table-data-truncated');
    }
    if (table === 0x00 && rows > 0) {
      if (stringStream) {
        const nameIdx = readHeapIndex(view, pos + 2, (heapSizes & 0x01) !== 0 ? 4 : 2, 'cil-metadata-module-name-truncated');
        if (nameIdx > 0 && nameIdx < stringStream.size) {
          const sStart = stringStream.offset + nameIdx;
          const sEnd = stringStream.offset + stringStream.size;
          let sPos = sStart;
          while (sPos < sEnd && bytes[sPos] !== 0) sPos++;
          if (sPos < sEnd) {
            try { moduleName = UTF8_DECODER.decode(bytes.subarray(sStart, sPos)); } catch {}
          }
        }
      }
    } else if (table === METHOD_DEF_TABLE) {
      for (let row = 0; row < rows; row++) {
        methodRvas.push(readU32(view, pos + row * rowSize, 'cil-metadata-method-row-truncated'));
      }
    } else if (table === STANDALONE_SIG_TABLE) {
      for (let row = 0; row < rows; row++) {
        standAloneSigBlobIndexes.push(
          readHeapIndex(view, pos + row * rowSize, blobIndexSize, 'cil-metadata-standalone-signature-row-truncated'),
        );
      }
    }
    pos += rows * rowSize;
  }
  // Row counts for tables beyond the legacy scan limit (catch-type token RID
  // validation reaches TypeRef at 0x01 / TypeSpec at 0x1b) (#7606).
  const typeDefOrRefCounts = { typeDef: rowCounts[0x02] || 0, typeRef: rowCounts[0x01] || 0, typeSpec: rowCounts[0x1b] || 0 };
  return Object.freeze({ methodRvas, standAloneSigBlobIndexes, typeDefOrRefCounts, moduleName });
}

function readSignatureCompressed(bytes, offset, code = 'cil-invalid-local-var-signature') {
  let parsed;
  try {
    parsed = readCompressedInt(bytes, offset);
  } catch {
    fail(code);
  }
  const b0 = bytes[offset];
  if (((b0 & 0xc0) === 0x80 && parsed.value < 0x80)
    || ((b0 & 0xe0) === 0xc0 && parsed.value < 0x4000)) {
    fail(code);
  }
  return parsed;
}

function parseTypeDefOrRefEncoded(bytes, offset, code, typeDefOrRefCounts = null, allowTypeSpec = true) {
  const parsed = readSignatureCompressed(bytes, offset, code);
  const tag = parsed.value & 0x03;
  const rid = parsed.value >>> 2;
  if (tag > 2 || rid < 1 || (!allowTypeSpec && tag === 2)) fail(code);
  if (typeDefOrRefCounts) {
    const rowCount = tag === 0 ? typeDefOrRefCounts.typeDef : tag === 1 ? typeDefOrRefCounts.typeRef : typeDefOrRefCounts.typeSpec;
    if (rowCount != null && rid > rowCount) fail(code);
  }
  return parsed.nextOffset;
}

function consumeCustomMods(bytes, offset, code, typeDefOrRefCounts = null) {
  let pos = offset;
  while (bytes[pos] === 0x1f || bytes[pos] === 0x20) {
    pos = parseTypeDefOrRefEncoded(bytes, pos + 1, code, typeDefOrRefCounts);
  }
  return pos;
}

function readSignatureCompressedSigned(bytes, offset, code = 'cil-invalid-local-var-signature') {
  let parsed;
  try {
    parsed = readCompressedInt(bytes, offset);
  } catch {
    fail(code);
  }
  const width = parsed.nextOffset - offset;
  const u = parsed.value;
  let value;
  if (width === 1) {
    value = (u & 1) ? ((u >> 1) - 64) : (u >> 1);
  } else if (width === 2) {
    value = (u & 1) ? ((u >> 1) - 8192) : (u >> 1);
    if (value >= -64 && value <= 63) fail(code);
  } else {
    value = (u & 1) ? ((u >>> 1) - 268435456) : (u >>> 1);
    if (value >= -8192 && value <= 8191) fail(code);
  }
  return { value, nextOffset: parsed.nextOffset };
}

function parseArrayShape(bytes, offset, code) {
  let parsed = readSignatureCompressed(bytes, offset, code);
  const rank = parsed.value;
  if (rank < 1) fail(code);
  parsed = readSignatureCompressed(bytes, parsed.nextOffset, code);
  const sizes = parsed.value;
  if (sizes > rank) fail(code);
  let pos = parsed.nextOffset;
  for (let index = 0; index < sizes; index++) {
    pos = readSignatureCompressed(bytes, pos, code).nextOffset;
  }
  parsed = readSignatureCompressed(bytes, pos, code);
  const lowerBounds = parsed.value;
  if (lowerBounds > rank) fail(code);
  pos = parsed.nextOffset;
  for (let index = 0; index < lowerBounds; index++) {
    pos = readSignatureCompressedSigned(bytes, pos, code).nextOffset;
  }
  return pos;
}

function parseSignatureType(bytes, offset, code = 'cil-invalid-local-var-signature', depth = 0, typeDefOrRefCounts = null) {
  if (depth > 32 || offset >= bytes.length) fail(code);
  let pos = consumeCustomMods(bytes, offset, code, typeDefOrRefCounts);
  if (pos >= bytes.length) fail(code);
  const elementType = bytes[pos++];

  if ([
    0x02, // BOOLEAN
    0x03, // CHAR
    0x04, // I1
    0x05, // U1
    0x06, // I2
    0x07, // U2
    0x08, // I4
    0x09, // U4
    0x0a, // I8
    0x0b, // U8
    0x0c, // R4
    0x0d, // R8
    0x0e, // STRING
    0x18, // I
    0x19, // U
    0x1c, // OBJECT
  ].includes(elementType)) {
    return pos;
  }

  if (elementType === 0x11 || elementType === 0x12) { // VALUETYPE / CLASS
    return parseTypeDefOrRefEncoded(bytes, pos, code, typeDefOrRefCounts);
  }
  if (elementType === 0x13 || elementType === 0x1e) { // VAR / MVAR
    return readSignatureCompressed(bytes, pos, code).nextOffset;
  }
  if (elementType === 0x0f) { // PTR
    pos = consumeCustomMods(bytes, pos, code, typeDefOrRefCounts);
    if (bytes[pos] === 0x01) return pos + 1; // PTR VOID
    return parseSignatureType(bytes, pos, code, depth + 1, typeDefOrRefCounts);
  }
  if (elementType === 0x1d) { // SZARRAY
    pos = consumeCustomMods(bytes, pos, code, typeDefOrRefCounts);
    return parseSignatureType(bytes, pos, code, depth + 1, typeDefOrRefCounts);
  }
  if (elementType === 0x14) { // ARRAY
    pos = parseSignatureType(bytes, pos, code, depth + 1, typeDefOrRefCounts);
    return parseArrayShape(bytes, pos, code);
  }
  if (elementType === 0x15) { // GENERICINST
    if (bytes[pos] !== 0x11 && bytes[pos] !== 0x12) fail(code);
    pos = parseTypeDefOrRefEncoded(bytes, pos + 1, code, typeDefOrRefCounts, false);
    const count = readSignatureCompressed(bytes, pos, code);
    if (count.value < 1) fail(code);
    pos = count.nextOffset;
    for (let index = 0; index < count.value; index++) {
      pos = parseSignatureType(bytes, pos, code, depth + 1, typeDefOrRefCounts);
    }
    return pos;
  }
  if (elementType === 0x1b) { // FNPTR
    return parseMethodSignature(bytes, pos, code, depth + 1, typeDefOrRefCounts);
  }
  fail(code);
}

function parseReturnType(bytes, offset, code, depth, typeDefOrRefCounts = null) {
  let pos = consumeCustomMods(bytes, offset, code, typeDefOrRefCounts);
  if (bytes[pos] === 0x01 || bytes[pos] === 0x16) return pos + 1; // VOID / TYPEDBYREF
  if (bytes[pos] === 0x10) pos = consumeCustomMods(bytes, pos + 1, code, typeDefOrRefCounts); // BYREF
  return parseSignatureType(bytes, pos, code, depth, typeDefOrRefCounts);
}

function parseParamType(bytes, offset, code, depth, typeDefOrRefCounts = null) {
  let pos = consumeCustomMods(bytes, offset, code, typeDefOrRefCounts);
  if (bytes[pos] === 0x16) return pos + 1; // TYPEDBYREF
  if (bytes[pos] === 0x10) pos = consumeCustomMods(bytes, pos + 1, code, typeDefOrRefCounts); // BYREF
  return parseSignatureType(bytes, pos, code, depth, typeDefOrRefCounts);
}

function parseMethodSignature(bytes, offset, code, depth, typeDefOrRefCounts = null) {
  if (depth > 32 || offset >= bytes.length) fail(code);
  const callConv = bytes[offset++];
  const kind = callConv & 0x0f;
  if (![0x00, 0x01, 0x02, 0x03, 0x04, 0x05].includes(kind) || (callConv & 0x80) !== 0) fail(code);
  if ((callConv & 0x10) !== 0) {
    const gen = readSignatureCompressed(bytes, offset, code);
    if (gen.value < 1) fail(code);
    offset = gen.nextOffset;
  }
  const count = readSignatureCompressed(bytes, offset, code);
  offset = parseReturnType(bytes, count.nextOffset, code, depth + 1, typeDefOrRefCounts);
  let sentinelSeen = false;
  for (let index = 0; index < count.value; index++) {
    if (bytes[offset] === 0x41) { // SENTINEL
      if (kind !== 0x05 || sentinelSeen) fail(code);
      sentinelSeen = true;
      offset += 1;
    }
    offset = parseParamType(bytes, offset, code, depth + 1, typeDefOrRefCounts);
  }
  return offset;
}

function validateLocalVarSignature(blob, typeDefOrRefCounts = null) {
  const code = 'cil-invalid-local-var-signature';
  if (!(blob instanceof Uint8Array) || blob.length < 2 || blob[0] !== 0x07) fail(code);
  const count = readSignatureCompressed(blob, 1, code);
  if (count.value < 1 || count.value > 0xfffe) fail(code);
  let pos = count.nextOffset;

  for (let index = 0; index < count.value; index++) {
    pos = consumeCustomMods(blob, pos, code, typeDefOrRefCounts);
    let constrained = false;
    while (blob[pos] === 0x45) { // PINNED
      constrained = true;
      pos += 1;
      pos = consumeCustomMods(blob, pos, code, typeDefOrRefCounts);
    }
    if (!constrained && blob[pos] === 0x16) { // TYPEDBYREF
      pos += 1;
      continue;
    }
    if (blob[pos] === 0x10) pos = consumeCustomMods(blob, pos + 1, code, typeDefOrRefCounts); // BYREF
    pos = parseSignatureType(blob, pos, code, 0, typeDefOrRefCounts);
  }
  if (pos !== blob.length) fail(code);
}

function localVarSignatureBlob(bytes, token, metadataInfo) {
  if ((token >>> 24) !== STANDALONE_SIG_TABLE) fail('cil-invalid-local-var-sig-token');
  const rid = token & 0x00ffffff;
  if (rid < 1 || rid > metadataInfo.standAloneSigBlobIndexes.length) {
    fail('cil-local-var-sig-row-missing');
  }
  const blobStream = metadataInfo.blobStream;
  if (!blobStream) fail('cil-local-var-sig-blob-heap-missing');
  const blobIndex = metadataInfo.standAloneSigBlobIndexes[rid - 1];
  if (!Number.isSafeInteger(blobIndex) || blobIndex < 1 || blobIndex >= blobStream.size) {
    fail('cil-local-var-sig-blob-missing');
  }
  checkedRange(bytes, blobStream.offset, blobStream.size, 'cil-metadata-blob-out-of-bounds');
  const heap = bytes.subarray(blobStream.offset, blobStream.offset + blobStream.size);
  const lengthInfo = readSignatureCompressed(heap, blobIndex, 'cil-local-var-sig-blob-invalid');
  const { value:length, nextOffset } = lengthInfo;
  if (!Number.isSafeInteger(length) || nextOffset > heap.length - length) {
    fail('cil-local-var-sig-blob-invalid');
  }
  if (length < 1) fail('cil-local-var-sig-blob-missing');
  return heap.subarray(nextOffset, nextOffset + length);
}

function parseMetadataRoot(bytes, view, metadataOffset, metadataSize, { headerOnly = false, admission = null } = {}) {
  checkedRange(bytes, metadataOffset, metadataSize, 'cil-metadata-root-out-of-bounds');
  const metadataEnd = metadataOffset + metadataSize;
  if (readU32(view, metadataOffset, 'cil-metadata-root-truncated') !== 0x424a5342) fail('cil-metadata-signature-invalid');
  const versionLength = readU32(view, metadataOffset + 12, 'cil-metadata-root-truncated');
  const versionStart = metadataOffset + 16;
  if (versionLength > metadataEnd - versionStart) fail('cil-metadata-version-truncated');
  const versionBytes = bytes.subarray(versionStart, versionStart + versionLength);
  const runtimeVersion = UTF8_DECODER.decode(versionBytes).replace(/\0+$/, '');
  const flagsOffset = metadataOffset + align4((versionStart + versionLength) - metadataOffset);
  if (flagsOffset + 4 > metadataEnd) fail('cil-metadata-stream-header-truncated');
  const streamCount = readU16(view, flagsOffset + 2, 'cil-metadata-stream-header-truncated');
  let streamPos = flagsOffset + 4;
  const streams = [];
  for (let stream = 0; stream < streamCount; stream++) {
    if (streamPos + 8 > metadataEnd) fail('cil-metadata-stream-header-truncated');
    const relativeOffset = readU32(view, streamPos, 'cil-metadata-stream-header-truncated');
    const size = readU32(view, streamPos + 4, 'cil-metadata-stream-header-truncated');
    streamPos += 8;
    const nameStart = streamPos;
    while (streamPos < metadataEnd && bytes[streamPos] !== 0) streamPos++;
    if (streamPos >= metadataEnd) fail('cil-metadata-stream-name-truncated');
    const name = ASCII_DECODER.decode(bytes.subarray(nameStart, streamPos));
    streamPos = metadataOffset + align4((streamPos + 1) - metadataOffset);
    if (relativeOffset > metadataSize || size > metadataSize - relativeOffset) fail('cil-metadata-stream-out-of-bounds');
    streams.push({ name, offset: metadataOffset + relativeOffset, size });
  }

  const stringStream = streams.find((stream) => stream.name === '#Strings');
  const tableStream = streams.find((stream) => stream.name === '#~' || stream.name === '#-');
  const blobStream = streams.find((stream) => stream.name === '#Blob') ?? null;
  if (headerOnly) {
    return Object.freeze({ runtimeVersion, strings: [], moduleName: null, methodRvas: [], standAloneSigBlobIndexes: [], typeDefOrRefCounts: null, blobStream });
  }
  const strings = stringStream ? parseStringsHeap(bytes, stringStream.offset, stringStream.size, admission) : [];
  const tables = parseMetadataTables(bytes, view, tableStream, stringStream);
  return Object.freeze({
    runtimeVersion,
    strings,
    moduleName: tables.moduleName,
    methodRvas: tables.methodRvas,
    standAloneSigBlobIndexes: tables.standAloneSigBlobIndexes,
    typeDefOrRefCounts: tables.typeDefOrRefCounts,
    blobStream,
  });
}

function parseRawMetadataRootHeader(bytes, view, metadataOffset, metadataSize) {
  checkedRange(bytes, metadataOffset, metadataSize, 'cil-metadata-root-out-of-bounds');
  const metadataEnd = metadataOffset + metadataSize;
  if (readU32(view, metadataOffset, 'cil-metadata-root-truncated') !== 0x424a5342) fail('cil-metadata-signature-invalid');
  checkedRange(bytes, metadataOffset, 16, 'cil-metadata-root-truncated');
  const versionLength = readU32(view, metadataOffset + 12, 'cil-metadata-root-truncated');
  if (versionLength === 0) fail('cil-metadata-version-empty');
  const versionStart = metadataOffset + 16;
  if (versionLength > metadataEnd - versionStart) fail('cil-metadata-version-truncated');
  const runtimeVersion = UTF8_DECODER.decode(bytes.subarray(versionStart, versionStart + versionLength)).replace(/\0+$/, '');
  if (!runtimeVersion.trim()) fail('cil-metadata-version-empty');

  const flagsOffset = metadataOffset + align4((versionStart + versionLength) - metadataOffset);
  if (flagsOffset + 4 > metadataEnd) fail('cil-metadata-stream-header-truncated');
  const streamCount = readU16(view, flagsOffset + 2, 'cil-metadata-stream-header-truncated');
  if (streamCount === 0) fail('cil-metadata-stream-missing');
  let streamPos = flagsOffset + 4;
  const streams = [];
  const names = new Set();
  for (let stream = 0; stream < streamCount; stream++) {
    if (streamPos + 8 > metadataEnd) fail('cil-metadata-stream-header-truncated');
    const relativeOffset = readU32(view, streamPos, 'cil-metadata-stream-header-truncated');
    const size = readU32(view, streamPos + 4, 'cil-metadata-stream-header-truncated');
    streamPos += 8;
    const nameStart = streamPos;
    while (streamPos < metadataEnd && bytes[streamPos] !== 0) streamPos++;
    if (streamPos >= metadataEnd) fail('cil-metadata-stream-name-truncated');
    if (streamPos === nameStart) fail('cil-metadata-stream-name-empty');
    const nameBytes = bytes.subarray(nameStart, streamPos);
    if (nameBytes.some((byte) => byte < 0x21 || byte > 0x7e)) fail('cil-metadata-stream-name-invalid');
    const name = ASCII_DECODER.decode(nameBytes);
    if (names.has(name)) fail('cil-metadata-stream-name-duplicate');
    names.add(name);
    streamPos = metadataOffset + align4((streamPos + 1) - metadataOffset);
    if (streamPos > metadataEnd) fail('cil-metadata-stream-header-truncated');
    if (relativeOffset > metadataSize || size > metadataSize - relativeOffset) fail('cil-metadata-stream-out-of-bounds');
    streams.push({ name, offset: metadataOffset + relativeOffset, size });
  }
  return { runtimeVersion, streams };
}

function findRawMetadataRoot(bytes, view) {
  let firstStructuralError = null;
  for (let offset = 0; offset <= bytes.length - 4; offset += 4) {
    if (bytes[offset] !== 0x42 || bytes[offset + 1] !== 0x53 || bytes[offset + 2] !== 0x4a || bytes[offset + 3] !== 0x42) continue;
    try {
      return { offset, ...parseRawMetadataRootHeader(bytes, view, offset, bytes.length - offset) };
    } catch (error) {
      // Keep typed errors for callers of the low-level parser when a root
      // declares a version but is truncated or malformed. A marker with a
      // zero-length version is not a plausible raw metadata root.
      if (firstStructuralError == null && offset + 16 <= bytes.length
          && readU32(view, offset + 12, 'cil-metadata-root-truncated') > 0) {
        firstStructuralError = error;
      }
    }
  }
  if (firstStructuralError) throw firstStructuralError;
  return null;
}

function exceptionClauseKind(flags) {
  switch (flags) {
    case 0: return 'catch';
    case 1: return 'filter';
    case 2: return 'finally';
    case 4: return 'fault';
    default: fail('cil-invalid-exception-clause-flags');
  }
}

function validateExceptionClauseRange(clause, codeSize, metadataInfo = null) {
  const rangeInCode = (offset, length) => Number.isSafeInteger(offset)
    && Number.isSafeInteger(length)
    && offset >= 0
    && length > 0
    && offset < codeSize
    && length <= codeSize - offset;

  if (!rangeInCode(clause.tryOffset, clause.tryLength)
      || !rangeInCode(clause.handlerOffset, clause.handlerLength)) {
    fail('cil-invalid-exception-clause-range');
  }
  const tryEnd = clause.tryOffset + clause.tryLength;
  const handlerEnd = clause.handlerOffset + clause.handlerLength;
  if (clause.tryOffset < handlerEnd && clause.handlerOffset < tryEnd) {
    fail('cil-invalid-exception-clause-overlap');
  }

  if (clause.kind === 'filter') {
    const filterOffset = clause.classTokenOrFilter;
    // Match the canonical verifier: filter code is [filterOffset, handlerOffset).
    if (!Number.isSafeInteger(filterOffset) || filterOffset < 0 || filterOffset >= clause.handlerOffset) {
      fail('cil-invalid-exception-filter-offset');
    }
  }
  if (clause.kind === 'catch') {
    // ECMA-335 II.25.4.6: a catch clause's ClassToken is a TypeDefOrRefOrSpec
    // metadata token. Any other table (e.g. a MethodDef token) is invalid EH
    // metadata and must not surface as a spec-valid catch type (#7606).
    const CATCH_TOKEN_TABLES = new Set([0x01, 0x02, 0x1b]);
    const token = clause.classTokenOrFilter;
    const table = token >>> 24;
    if (!CATCH_TOKEN_TABLES.has(table)) fail('cil-invalid-catch-token-kind');
    if (metadataInfo) {
      const counts = metadataInfo.typeDefOrRefCounts ?? {};
      const rowCount = table === 0x02 ? counts.typeDef : table === 0x01 ? counts.typeRef : counts.typeSpec;
      if (rowCount != null) {
        const rid = token & 0x00ffffff;
        if (rid < 1 || rid > rowCount) fail('cil-invalid-catch-token-rid');
      }
    }
  }
  return clause;
}

function parseMethodBody(bytes, view, offset, metadataInfo = null) {
  checkedRange(bytes, offset, 1, 'cil-method-body-unmapped');
  const headerByte = bytes[offset];
  if ((headerByte & 0x03) === 0x02) {
    const codeSize = headerByte >> 2;
    if (codeSize < 1) fail('cil-empty-method-body');
    checkedRange(bytes, offset + 1, codeSize, 'cil-tiny-method-body-truncated');
    return {
      headerOffset: offset,
      codeOffset: offset + 1,
      isTiny: true,
      maxStack: 8,
      codeSize,
      bytecode: bytes.subarray(offset + 1, offset + 1 + codeSize),
      exceptionClauses: [],
    };
  }

  const flags = readU16(view, offset, 'cil-fat-method-header-truncated');
  if ((flags & 0x03) !== 0x03) fail('cil-invalid-method-header');
  if (offset % 4 !== 0) fail('cil-fat-method-header-unaligned');
  const headerSize = (flags >> 12) * 4;
  if (headerSize < 12 || headerSize % 4 !== 0) fail('cil-invalid-fat-method-header');
  checkedRange(bytes, offset, headerSize, 'cil-fat-method-header-truncated');
  const maxStack = readU16(view, offset + 2, 'cil-fat-method-header-truncated');
  const codeSize = readU32(view, offset + 4, 'cil-fat-method-header-truncated');
  if (codeSize < 1) fail('cil-empty-method-body');
  const localVarSigTok = readU32(view, offset + 8, 'cil-fat-method-header-truncated');
  if (localVarSigTok !== 0) {
    if ((localVarSigTok >>> 24) !== STANDALONE_SIG_TABLE) fail('cil-invalid-local-var-sig-token');
    if (!metadataInfo) fail('cil-local-var-sig-metadata-unavailable');
    validateLocalVarSignature(localVarSignatureBlob(bytes, localVarSigTok, metadataInfo), metadataInfo.typeDefOrRefCounts);
  }
  const codeOffset = offset + headerSize;
  checkedRange(bytes, codeOffset, codeSize, 'cil-fat-method-body-truncated');
  const bytecode = bytes.subarray(codeOffset, codeOffset + codeSize);
  const exceptionClauses = [];

  if ((flags & 0x08) !== 0) {
    let extraOffset = align4(codeOffset + codeSize);
    let moreSections = true;
    let sectionCount = 0;
    let totalChainedBytes = 0;
    const MAX_METHOD_EXTRA_SECTIONS = 64;
    const MAX_METHOD_EXTRA_SECTION_BYTES = 65536;

    while (moreSections) {
      sectionCount++;
      if (sectionCount > MAX_METHOD_EXTRA_SECTIONS) {
        fail('cil-method-extra-sections-exceeded');
      }
      checkedRange(bytes, extraOffset, 4, 'cil-method-extra-section-truncated');
      const kind = bytes[extraOffset];
      const isFat = (kind & 0x40) !== 0;
      let dataSize;
      if (isFat) {
        dataSize = bytes[extraOffset + 1]
          | (bytes[extraOffset + 2] << 8)
          | (bytes[extraOffset + 3] << 16);
      } else {
        dataSize = bytes[extraOffset + 1];
        if (bytes[extraOffset + 2] !== 0 || bytes[extraOffset + 3] !== 0) {
          fail('cil-invalid-method-extra-section');
        }
      }
      if (dataSize < 4) fail('cil-invalid-method-extra-section');
      totalChainedBytes += dataSize;
      if (totalChainedBytes > MAX_METHOD_EXTRA_SECTION_BYTES) {
        fail('cil-method-extra-section-bytes-exceeded');
      }
      checkedRange(bytes, extraOffset, dataSize, 'cil-method-extra-section-truncated');
      if ((kind & 0x3f) !== 0x01) fail('cil-unsupported-method-extra-section');

      const clauseSize = isFat ? 24 : 12;
      if ((dataSize - 4) % clauseSize !== 0) fail('cil-invalid-method-clause-size');
      const clauseCount = (dataSize - 4) / clauseSize;
      for (let clause = 0; clause < clauseCount; clause++) {
        const clauseOffset = extraOffset + 4 + clause * clauseSize;
        let parsedClause;
        if (clauseSize === 24) {
          const clauseFlags = readU32(view, clauseOffset, 'cil-fat-method-clause-truncated');
          parsedClause = {
            kind: exceptionClauseKind(clauseFlags),
            tryOffset: readU32(view, clauseOffset + 4, 'cil-fat-method-clause-truncated'),
            tryLength: readU32(view, clauseOffset + 8, 'cil-fat-method-clause-truncated'),
            handlerOffset: readU32(view, clauseOffset + 12, 'cil-fat-method-clause-truncated'),
            handlerLength: readU32(view, clauseOffset + 16, 'cil-fat-method-clause-truncated'),
            classTokenOrFilter: readU32(view, clauseOffset + 20, 'cil-fat-method-clause-truncated'),
          };
        } else {
          const clauseFlags = readU16(view, clauseOffset, 'cil-small-method-clause-truncated');
          parsedClause = {
            kind: exceptionClauseKind(clauseFlags),
            tryOffset: readU16(view, clauseOffset + 2, 'cil-small-method-clause-truncated'),
            tryLength: bytes[clauseOffset + 4],
            handlerOffset: readU16(view, clauseOffset + 5, 'cil-small-method-clause-truncated'),
            handlerLength: bytes[clauseOffset + 7],
            classTokenOrFilter: readU32(view, clauseOffset + 8, 'cil-small-method-clause-truncated'),
          };
        }
        exceptionClauses.push(validateExceptionClauseRange(parsedClause, codeSize, metadataInfo));
      }

      moreSections = (kind & 0x80) !== 0;
      if (moreSections) {
        const nextOffset = align4(extraOffset + dataSize);
        if (nextOffset <= extraOffset) fail('cil-invalid-method-extra-section');
        extraOffset = nextOffset;
      }
    }
  }

  return {
    headerOffset: offset,
    codeOffset,
    isTiny: false,
    maxStack,
    codeSize,
    localVarSigTok,
    bytecode,
    exceptionClauses,
  };
}

function normalizeCilBytes(bytes) {
  if (!bytes) return null;
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (Array.isArray(bytes)) return Uint8Array.from(bytes);
  return null;
}

export function probeCil(bytes, options = {}) {
  const u8 = normalizeCilBytes(bytes);
  if (!u8 || u8.length < 64) return { supported: false, confidence: 0, reason: 'too-small' };

  // A PE image is CLI only when its optional-header CLI directory resolves
  // through a section to a structurally valid CLI header and metadata root.
  // Never let an unrelated BSJB byte sequence promote a native PE image.
  if (u8[0] === 0x4d && u8[1] === 0x5a) {
    try {
      const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      const layout = readPeCliLayout(u8, view);
      if (layout?.cliPresent) {
        const headerOnly = options?.headerOnly === true;
        // An explicit budget is validated even for header probes. No budget
        // is allocated on the default header-only path or consumed by it.
        const admission = options?.metadataAdmission ?? (headerOnly && options?.metadataBudget == null
          ? null : createCilMetadataAdmission(options?.metadataBudget ?? {}));
        parseMetadataRoot(u8, view, layout.metadataOffset, layout.metadataSize, {
          headerOnly,
          admission,
        });
        return { supported: true, confidence: 1.0, formatVersion: 'pe-cli', vmSpecEdition: 'clr-v4' };
      }
      return { supported: false, confidence: 0, reason: layout?.cliPresent === false ? 'cli-directory-missing' : 'invalid-pe-cli' };
    } catch (error) {
      if (isCilMetadataResourceLimit(error)) {
        return { supported: false, confidence: 0, reason: error.code, status: 'resource-limited', resourceLimited: true };
      }
      if (isCilMetadataBudgetConfigError(error)) throw error;
      if (error?.message === 'cil-invalid-strings-utf8') {
        return { supported: false, confidence: 0, reason: error.message };
      }
      return { supported: false, confidence: 0, reason: 'malformed-pe-cli' };
    }
  }

  // Retain only structurally valid raw metadata roots for the deliberately
  // minimal Phase 11 fixture. Real PE images are handled exclusively above.
  try {
    if (findRawMetadataRoot(u8, new DataView(u8.buffer, u8.byteOffset, u8.byteLength))) {
      return { supported: true, confidence: 0.9, formatVersion: 'cli-ecma-335', vmSpecEdition: 'clr-v4' };
    }
  } catch {
    // A malformed candidate is not authority to classify arbitrary bytes as CIL.
  }

  return { supported: false, confidence: 0, reason: 'invalid-signature' };
}

export function readCompressedInt(bytes, offset) {
  if (!bytes || !Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length) fail('cil-truncated-compressed-int');
  const b0 = bytes[offset];
  if ((b0 & 0x80) === 0) {
    return { value: b0, nextOffset: offset + 1 };
  } else if ((b0 & 0xc0) === 0x80) {
    if (offset + 1 >= bytes.length) fail('cil-truncated-compressed-int');
    return { value: ((b0 & 0x3f) << 8) | bytes[offset + 1], nextOffset: offset + 2 };
  } else if ((b0 & 0xe0) === 0xc0) {
    if (offset + 3 >= bytes.length) fail('cil-truncated-compressed-int');
    return {
      value: ((b0 & 0x1f) << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3],
      nextOffset: offset + 4,
    };
  }
  fail('cil-invalid-compressed-int');
}

export function parseCil(bytes, options = {}) {
  const u8 = normalizeCilBytes(bytes);
  if (!u8) fail('cil-unsupported-binary');
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const admission = options.metadataAdmission ?? createCilMetadataAdmission(options.metadataBudget ?? {});
  const probe = probeCil(u8, { headerOnly: true, metadataAdmission: admission });
  if (!probe.supported) {
    // The public frontend gates on probeCil. Keep the low-level parser's
    // precise truncation/descriptor errors for plausible raw roots while a
    // bare marker (including one with a zero-length version) stays rejected.
    if (!(u8[0] === 0x4d && u8[1] === 0x5a)) findRawMetadataRoot(u8, view);
    fail('cil-unsupported-binary');
  }

  const types = [];
  const methods = [];
  const fields = [];
  let strings = [];
  let runtimeVersion = 'v4.0.30319';

  // Real PE/CLI images must resolve the metadata through the optional-header
  // CLI data directory.  The synthetic Phase 11 fixture predates this path,
  // so retain its direct BSJB compatibility path below without using it for
  // structurally valid assemblies.
  const peCli = readPeCliLayout(u8, view);
  if (peCli?.cliPresent === false) fail('cil-cli-directory-missing');
  let bsjbOffset = peCli?.metadataOffset ?? -1;
  let metadataInfo = null;
  if (peCli?.cliPresent) {
    metadataInfo = parseMetadataRoot(u8, view, peCli.metadataOffset, peCli.metadataSize, { admission });
    strings = [...metadataInfo.strings];
    runtimeVersion = metadataInfo.runtimeVersion || runtimeVersion;
  } else {
    const rawRoot = findRawMetadataRoot(u8, view);
    if (rawRoot) {
      bsjbOffset = rawRoot.offset;
      runtimeVersion = rawRoot.runtimeVersion || runtimeVersion;
      const stringStream = rawRoot.streams.find((stream) => stream.name === '#Strings');
      if (stringStream) strings = parseStringsHeap(u8, stringStream.offset, stringStream.size, admission);
    }
  }

  const methodBodies = [];
  if (metadataInfo && peCli?.cliPresent) {
    const seenOffsets = new Set();
    for (const methodRva of metadataInfo.methodRvas) {
      if (methodRva === 0) continue; // abstract or P/Invoke method
      const methodOffset = peCli.mapRva(methodRva, 1, 'cil-method-rva-unmapped');
      if (seenOffsets.has(methodOffset)) continue;
      seenOffsets.add(methodOffset);
      methodBodies.push(parseMethodBody(u8, view, methodOffset, metadataInfo));
    }
  } else {
    // Compatibility for the deliberately minimal Phase 11 fixture, which has
    // a BSJB marker but no PE optional header or CLI metadata tables.  This is
    // never used for a structurally valid PE/CLI image.
    const startScan = bsjbOffset >= 0 ? bsjbOffset + 0x60 : 0x100;
    for (let offset = startScan; offset < u8.length; offset++) {
      const headerByte = u8[offset];
      if ((headerByte & 0x03) !== 0x02 && (headerByte & 0x0f) !== 0x03) continue;
      try {
        const body = parseMethodBody(u8, view, offset);
        if (!body.bytecode.some((byte) => byte === 0x2a)) continue;
        methodBodies.push(body);
        offset += body.isTiny ? body.codeSize : body.codeSize + 12;
      } catch {
        // The compatibility fixture is intentionally sparse; ignore bytes
        // that do not form a complete legacy method body.
      }
    }
  }

  const moduleName = metadataInfo?.moduleName || 'Assembly.dll';
  const binaryId = options.binaryId || 'cil-binary';
  const imageId = createManagedImageId(binaryId);
  const moduleId = createManagedModuleId(imageId, moduleName);

  // Managed entrypoint authority (ECMA-335 II.15.4.1.2 / II.25.3.3). The
  // COMIMAGE_FLAGS_NATIVE_ENTRYPOINT (0x00000010) branch stores a native RVA
  // in the union field, not a metadata token: it is preserved verbatim and
  // never validated as a token (#7735).
  const NATIVE_ENTRYPOINT_FLAG = 0x00000010;
  const cliFlags = peCli?.cliPresent ? peCli.cliFlags : null;
  const rawEntryPointToken = peCli?.cliPresent ? peCli.entryPointToken : null;
  const isNativeEntryPoint = cliFlags != null && (cliFlags & NATIVE_ENTRYPOINT_FLAG) !== 0;
  const entryTokenTable = rawEntryPointToken == null ? null : rawEntryPointToken >>> 24;
  const entryTokenRid = rawEntryPointToken == null ? null : rawEntryPointToken & 0x00ffffff;
  const entryTargetKind = rawEntryPointToken == null || rawEntryPointToken === 0
    ? null
    : isNativeEntryPoint
      ? 'native-rva'
      : entryTokenTable === METHOD_DEF_TABLE
        ? 'method-def'
        : entryTokenTable === 0x26 ? 'file' : null;
  if (entryTargetKind === null && rawEntryPointToken != null && rawEntryPointToken !== 0) {
    // A managed entry token must name a MethodDef or File row; anything else
    // is invalid metadata and must not pass as a spec-valid image (#7735).
    fail('cil-entrypoint-token-kind-invalid');
  }
  if (entryTargetKind === 'method-def') {
    const methodRow = metadataInfo?.methodRvas?.[entryTokenRid - 1];
    if (!Number.isSafeInteger(entryTokenRid) || entryTokenRid < 1 || methodRow === undefined) {
      fail('cil-entrypoint-methoddef-row-missing');
    }
  }
  if (entryTargetKind === 'file') {
    // File-row presence is validated by the metadata overlay when the table
    // is decoded; here the RID must at least be a plausible nonzero index.
    if (!Number.isSafeInteger(entryTokenRid) || entryTokenRid < 1) {
      fail('cil-entrypoint-file-row-missing');
    }
  }

  return deepFreeze({
    imageId,
    moduleId,
    moduleName,
    formatVersion: 'cli-ecma-335',
    vmSpecEdition: runtimeVersion,
    // Native pointer-width authority from the CLI header flags (#7775):
    // `32BITREQUIRED` means the image only loads in a 32-bit process, so
    // native-size values (`O`, `&`, `native int`) are 32-bit there. PE32+
    // without 32BITREQUIRED is a known 64-bit target. Any other case leaves
    // the width unresolved rather than fabricating 64.
    requires32Bit: peCli?.requires32Bit === true,
    requires64Bit: peCli?.requires64Bit === true,
    cliFlags: peCli?.cliFlags ?? null,
    types,
    methods,
    fields,
    strings,
    methodBodies,
    ...(cliFlags != null ? { cliFlags } : {}),
    ...(rawEntryPointToken != null ? {
      entryPointToken: rawEntryPointToken,
      ...(entryTargetKind != null ? { entryTargetKind } : {}),
      ...(entryTargetKind === 'method-def' ? {
        entryMethodToken: `0x${rawEntryPointToken.toString(16).padStart(8, '0')}`,
      } : {}),
      ...(isNativeEntryPoint ? { nativeEntryPointRva: rawEntryPointToken } : {}),
    } : {}),
    ...(peCli?.resources ? {
      resources: deepFreeze({ rva: peCli.resources.rva, size: peCli.resources.size, fileOffset: peCli.resources.offset }),
    } : {}),
    rawBytes: u8,
  });
}
