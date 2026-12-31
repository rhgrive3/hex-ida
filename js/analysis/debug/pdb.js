/**
 * P7-5b — PDB provider.
 *
 * A second debug ecosystem behind the *same* boundary. That is the point of
 * this checkpoint: DWARF working is not the phase, and a PDB backend with its
 * own private route into type recovery would defeat the boundary entirely
 * (§11.1 step 6).
 *
 * Reads the MSF container, the PDB info stream (identity), the symbol record
 * stream (S_PUB32 / S_GPROC32 / S_LPROC32), the section header stream, and a
 * practical subset of TPI leaf records. Everything outside that subset is
 * reported as a diagnostic and keeps the result incomplete.
 *
 * Identity is the PDB GUID and age compared against the RSDS entry in the PE
 * debug directory. A matching filename proves nothing and is never accepted.
 */

import { createAnalysisStatus } from '../status.js';
import {
  DEBUG_DEFAULT_BUDGET,
  DEBUG_DEFAULT_PAGE_SIZE,
  DebugInfoProvider,
  createDebugPage,
  mapDebugPage as page,
  createDebugProviderResult,
  createDebugRecord,
  resolveDebugBudget,
} from './provider.js';

export const PDB_PROVIDER_ID = 'phase7.debug.pdb';
export const PDB_PROVIDER_VERSION = '1.2.0';

const MSF_MAGIC = 'Microsoft C/C++ MSF 7.00\r\n\u001aDS\0\0\0';
const MSF_BLOCK_SIZES = Object.freeze([512, 1024, 2048, 4096]);

/** CodeView symbol record kinds this provider models. */
const S_PUB32 = 0x110e;
const S_LPROC32 = 0x110f;
const S_GPROC32 = 0x1110;
const S_LPROC32_ID = 0x1146;
const S_GPROC32_ID = 0x1147;

/** TPI leaf kinds this provider models. */
const LF_MODIFIER = 0x1001;
const LF_POINTER = 0x1002;
const LF_PROCEDURE = 0x1008;
const LF_ARGLIST = 0x1201;
const LF_FIELDLIST = 0x1203;
const LF_INDEX = 0x1404;
const LF_STRUCTURE = 0x1505;
const LF_CLASS = 0x1504;
const LF_UNION = 0x1506;
const LF_INTERFACE = 0x1519;
const LF_BITFIELD = 0x1205;
const LF_ENUM = 0x1507;
const LF_ENUMERATE = 0x1502;
const LF_ARRAY = 0x1503;
const LF_MEMBER = 0x150d;
const LF_STMEMBER = 0x150e;
/** Field-list children of a C++ class, and the records they name. */
const LF_BCLASS = 0x1400;
const LF_BINTERFACE = 0x151a;
const LF_VBCLASS = 0x1401;
const LF_IVBCLASS = 0x1402;
const LF_VFUNCTAB = 0x1409;
const LF_METHOD = 0x150f;
const LF_NESTTYPE = 0x1510;
const LF_ONEMETHOD = 0x1511;
const LF_NESTTYPEEX = 0x1512;
const LF_FRIENDCLS = 0x140a;
const LF_FRIENDFCN = 0x150c;
const LF_VFUNCOFF = 0x140c;
const LF_MEMBERMODIFY = 0x1513;
const LF_MFUNCTION = 0x1009;
const LF_METHODLIST = 0x1206;

/** CodeView LF_MODIFIER flags. These are independent bits, not an enum. */
const MODIFIER_CONST = 0x0001;
const MODIFIER_VOLATILE = 0x0002;
const MODIFIER_UNALIGNED = 0x0004;
const MODIFIER_KNOWN_MASK = MODIFIER_CONST | MODIFIER_VOLATILE | MODIFIER_UNALIGNED;

/** CodeView ClassOptions used by tag records, including LF_ENUM. */
const CLASS_OPTION_NESTED = 0x0008;
const CLASS_OPTION_FORWARD_REFERENCE = 0x0080;
const CLASS_OPTION_SCOPED = 0x0100;
const CLASS_OPTION_HAS_UNIQUE_NAME = 0x0200;
// LLVM's current ClassOptions set: all other bits are semantically unknown here.
const CLASS_OPTIONS_KNOWN_MASK = 0x27ff;
// The `hfa` bits of CV_prop_t in cvinfo.h: cl sets them on a class of floats such
// as `TMatrix<float>` (REG-PDB-ARRAY). They say nothing about an enum.
const CLASS_OPTIONS_HFA = 0x1800;

/** CV_PUBSYMFLAGS: bit 1 marks a function. */
const CVPSF_FUNCTION = 0x00000002;

/**
 * Built-in type indices below 0x1000. Only the common ones are named; anything
 * else is reported as `unknown` rather than guessed.
 */
const PRIMITIVE_TYPES = Object.freeze({
  // cvinfo.h names T_SHORT, T_LONG, T_QUAD, T_BOOL08, ...: what clang and cl emit
  // for `short`, `long`, `__int64` and `bool` (REG-PDB-CLASS-CHILDREN).
  0x0008: { name: 'HRESULT', widthBits: 32, class: 'integer' },
  0x0011: { name: 'short', widthBits: 16, class: 'integer' },
  0x0012: { name: 'long', widthBits: 32, class: 'integer' },
  0x0013: { name: '__int64', widthBits: 64, class: 'integer' },
  0x0021: { name: 'unsigned short', widthBits: 16, class: 'integer' },
  0x0022: { name: 'unsigned long', widthBits: 32, class: 'integer' },
  0x0023: { name: 'unsigned __int64', widthBits: 64, class: 'integer' },
  0x0030: { name: 'bool', widthBits: 8, class: 'boolean' },
  0x0031: { name: '__bool16', widthBits: 16, class: 'boolean' },
  0x0032: { name: '__bool32', widthBits: 32, class: 'boolean' },
  0x0033: { name: '__bool64', widthBits: 64, class: 'boolean' },
  0x007a: { name: 'char16_t', widthBits: 16, class: 'integer' },
  0x007b: { name: 'char32_t', widthBits: 32, class: 'integer' },
  0x007c: { name: 'char8_t', widthBits: 8, class: 'integer' },
  0x0003: { name: 'void', widthBits: 0, class: 'void' },
  0x0010: { name: 'char', widthBits: 8, class: 'integer' },
  0x0020: { name: 'unsigned char', widthBits: 8, class: 'integer' },
  0x0068: { name: 'int8_t', widthBits: 8, class: 'integer' },
  0x0069: { name: 'uint8_t', widthBits: 8, class: 'integer' },
  0x0070: { name: 'char', widthBits: 8, class: 'integer' },
  0x0071: { name: 'wchar_t', widthBits: 16, class: 'integer' },
  0x0072: { name: 'int16_t', widthBits: 16, class: 'integer' },
  0x0073: { name: 'uint16_t', widthBits: 16, class: 'integer' },
  0x0074: { name: 'int', widthBits: 32, class: 'integer' },
  0x0075: { name: 'unsigned', widthBits: 32, class: 'integer' },
  0x0076: { name: 'int64_t', widthBits: 64, class: 'integer' },
  0x0077: { name: 'uint64_t', widthBits: 64, class: 'integer' },
  0x0040: { name: 'float', widthBits: 32, class: 'float' },
  0x0041: { name: 'double', widthBits: 64, class: 'float' },
});

function bytesOf(value) {
  if (value == null) return null;
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

function cstring(bytes, offset, limit = bytes.length) {
  let end = offset;
  while (end < limit && bytes[end] !== 0) end += 1;
  return new TextDecoder('utf8').decode(bytes.subarray(offset, end));
}

function cstringWithNext(bytes, offset, limit = bytes.length) {
  let end = offset;
  while (end < limit && bytes[end] !== 0) end += 1;
  if (end >= limit) return null;
  return {
    value: new TextDecoder('utf8').decode(bytes.subarray(offset, end)),
    next: end + 1,
  };
}

export function createPdbByteBudget(maxBytesScanned) {
  let remaining = maxBytesScanned;
  let exhausted = false;
  let stopContext = null;
  return {
    consume(byteLength, context) {
      if (byteLength === 0) return true;
      if (exhausted) return false;
      if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > remaining) {
        exhausted = true;
        stopContext = context ?? 'PDB data';
        return false;
      }
      remaining -= byteLength;
      return true;
    },
    get exhausted() { return exhausted; },
    get stopContext() { return stopContext; },
    get remaining() { return remaining; },
  };
}

function createPdbRecordBudget(maxRecords) {
  let remaining = maxRecords;
  let exhausted = false;
  let stopContext = null;
  return {
    consume(context) {
      if (exhausted) return false;
      if (remaining <= 0) {
        exhausted = true;
        stopContext = context ?? 'PDB records';
        return false;
      }
      remaining -= 1;
      return true;
    },
    get exhausted() { return exhausted; },
    get stopContext() { return stopContext; },
    get remaining() { return remaining; },
  };
}

/** Reads the MSF superblock and stream directory. */
export function parseMsf(bytes, byteBudget = null) {
  const data = bytesOf(bytes);
  if (!data || data.length < 56) return { streams: [], diagnostics: ['file too small for an MSF superblock'], complete: false };
  if (byteBudget && !byteBudget.consume(56, 'MSF superblock')) {
    return { streams: [], diagnostics: ['PDB byte budget exhausted while reading the MSF superblock'], complete: false };
  }
  const magic = new TextDecoder('latin1').decode(data.subarray(0, MSF_MAGIC.length));
  if (magic !== MSF_MAGIC) return { streams: [], diagnostics: ['not an MSF 7.00 container'], complete: false };

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const blockSize = view.getUint32(32, true);
  /* MSF's FreeBlockMapBlock selects which of blocks 1/2 holds the active free
     block map; the LLVM MSF format documentation allows only those two values
     (#5672). */
  const freeBlockMapBlock = view.getUint32(36, true);
  const numBlocks = view.getUint32(40, true);
  const numDirectoryBytes = view.getUint32(44, true);
  const blockMapAddr = view.getUint32(52, true);
  if (!MSF_BLOCK_SIZES.includes(blockSize)) {
    return { streams: [], diagnostics: ['invalid MSF block size'], complete: false };
  }
  if (freeBlockMapBlock !== 1 && freeBlockMapBlock !== 2) {
    return { streams: [], diagnostics: [`invalid MSF free block map index ${freeBlockMapBlock}`], complete: false };
  }
  /* NumBlocks is the total block count of the on-disk file (LLVM MSF format
     documentation): NumBlocks * BlockSize must equal the file size, not
     merely stay within one block of it (#5665). A missing trailing block
     would let streams reference unreadable data while reporting complete. */
  if (numBlocks * blockSize !== data.length) {
    return { streams: [], diagnostics: ['MSF block count does not match the file size'], complete: false };
  }
  if (numDirectoryBytes < 4) {
    return { streams: [], diagnostics: ['MSF stream directory is truncated'], complete: false };
  }

  const readBlock = (index) => {
    const start = index * blockSize;
    if (start + blockSize > data.length) return null;
    return data.subarray(start, start + blockSize);
  };
  const concatBlocks = (indices, byteLength) => {
    if (indices.length * blockSize < byteLength) return null;
    const out = new Uint8Array(byteLength);
    let written = 0;
    for (const index of indices) {
      const block = readBlock(index);
      if (!block) return null;
      const take = Math.min(blockSize, byteLength - written);
      out.set(block.subarray(0, take), written);
      written += take;
      if (written >= byteLength) break;
    }
    return written === byteLength ? out : null;
  };

  // The directory is itself stored in blocks whose indices live in the block map.
  const directoryBlockCount = Math.ceil(numDirectoryBytes / blockSize);
  const mapBlock = readBlock(blockMapAddr);
  if (!mapBlock) return { streams: [], diagnostics: ['MSF block map is out of range'], complete: false };
  const mapView = new DataView(mapBlock.buffer, mapBlock.byteOffset, mapBlock.byteLength);
  const directoryBlocks = [];
  for (let index = 0; index < directoryBlockCount; index += 1) {
    if ((index + 1) * 4 > mapBlock.length) break;
    if (byteBudget && !byteBudget.consume(4, 'MSF directory block map')) {
      return { streams: [], diagnostics: ['PDB byte budget exhausted while reading the MSF directory block map'], complete: false };
    }
    directoryBlocks.push(mapView.getUint32(index * 4, true));
  }
  if (directoryBlocks.length * blockSize < numDirectoryBytes) {
    return { streams: [], diagnostics: ['MSF stream directory is truncated'], complete: false };
  }
  if (byteBudget && !byteBudget.consume(numDirectoryBytes, 'MSF stream directory')) {
    return { streams: [], diagnostics: ['PDB byte budget exhausted while reading the MSF stream directory'], complete: false };
  }
  const directory = concatBlocks(directoryBlocks, numDirectoryBytes);
  if (!directory) return { streams: [], diagnostics: ['MSF stream directory is truncated'], complete: false };

  const directoryView = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
  const numStreams = directoryView.getUint32(0, true);
  const sizes = [];
  let cursor = 4;
  for (let index = 0; index < numStreams; index += 1) {
    if (cursor + 4 > directory.length) return { streams: [], diagnostics: ['MSF directory sizes are truncated'], complete: false };
    const size = directoryView.getUint32(cursor, true);
    // 0xffffffff marks a stream that does not exist.
    sizes.push(size === 0xffffffff ? 0 : size);
    cursor += 4;
  }
  const streams = [];
  for (let index = 0; index < numStreams; index += 1) {
    const count = Math.ceil(sizes[index] / blockSize);
    const blocks = [];
    for (let block = 0; block < count; block += 1) {
      if (cursor + 4 > directory.length) return { streams, diagnostics: ['MSF directory block list is truncated'], complete: false };
      blocks.push(directoryView.getUint32(cursor, true));
      cursor += 4;
    }
    streams.push({
      index,
      size: sizes[index],
      read: () => {
        if (sizes[index] === 0) return new Uint8Array(0);
        if (blocks.some((blockIndex) => blockIndex * blockSize + blockSize > data.length)) return null;
        if (byteBudget && !byteBudget.consume(sizes[index], `MSF stream ${index}`)) return null;
        return concatBlocks(blocks, sizes[index]);
      },
    });
  }
  return { streams, blockSize, diagnostics: [], complete: true };
}

export function guidString(bytes, offset) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const d1 = view.getUint32(offset, true);
  const d2 = view.getUint16(offset + 4, true);
  const d3 = view.getUint16(offset + 6, true);
  const rest = [...bytes.subarray(offset + 8, offset + 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${d1.toString(16).padStart(8, '0')}-${d2.toString(16).padStart(4, '0')}-${d3.toString(16).padStart(4, '0')}-${rest.slice(0, 4)}-${rest.slice(4)}`.toUpperCase();
}

/** Stream 1: version, signature, age, GUID. */
export function parsePdbInfoStream(bytes) {
  if (!bytes || bytes.length < 28) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    version: view.getUint32(0, true),
    signature: view.getUint32(4, true),
    age: view.getUint32(8, true),
    guid: guidString(bytes, 12),
  };
}

/**
 * DBI header (NewDBIHdr).
 *
 * The substream sizes matter as much as the stream indices: the optional debug
 * header, which names the section-header stream, sits after all of them, and
 * getting one size wrong silently points at the wrong stream.
 */
export const DBI_HEADER_SIZE = 64;
const DBI_MIN_VERSION_HEADER = 19990903;

export function parseDbiHeader(bytes) {
  if (!bytes || bytes.length < DBI_HEADER_SIZE) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const versionSignature = view.getInt32(0, true);
  const versionHeader = view.getUint32(4, true);
  // A length-only check can turn a corrupt stream 3 into authoritative DBI
  // provenance. Match the native PDB reader's minimum structural gate before
  // using its age or stream indices for symbol authority.
  if (versionSignature !== -1 || versionHeader < DBI_MIN_VERSION_HEADER) return null;
  const moduleSubstreamSize = view.getInt32(24, true);
  const sectionContributionSize = view.getInt32(28, true);
  const sectionMapSize = view.getInt32(32, true);
  const sourceInfoSize = view.getInt32(36, true);
  const typeServerMapSize = view.getInt32(40, true);
  const optionalDbgHeaderSize = view.getInt32(48, true);
  const ecSubstreamSize = view.getInt32(52, true);
  const substreamSizes = [
    moduleSubstreamSize,
    sectionContributionSize,
    sectionMapSize,
    sourceInfoSize,
    typeServerMapSize,
    optionalDbgHeaderSize,
    ecSubstreamSize,
  ];
  if (substreamSizes.some((size) => size < 0)) return null;
  const declaredLength = DBI_HEADER_SIZE
    + substreamSizes.reduce((total, size) => total + size, 0);
  if (declaredLength !== bytes.length) return null;
  return {
    versionSignature,
    versionHeader,
    age: view.getUint32(8, true),
    globalStreamIndex: view.getUint16(12, true),
    publicStreamIndex: view.getUint16(16, true),
    symRecordStreamIndex: view.getUint16(20, true),
    moduleSubstreamSize,
    sectionContributionSize,
    sectionMapSize,
    sourceInfoSize,
    typeServerMapSize,
    optionalDbgHeaderSize,
    ecSubstreamSize,
  };
}

/**
 * Module entries from the DBI module substream.
 *
 * Procedure symbols with type indices live in per-module streams, not in the
 * global symbol record stream, so reaching them means walking this list.
 */
export function parseModuleInfo(bytes, dbi) {
  const modules = [];
  // A silently truncated scan is indistinguishable from an empty module list
  // unless the scan reports its own completeness (#5746/#5744): missing module
  // entries mean missing per-module procedure symbols, so the caller must not
  // treat the provider evidence as complete.
  let complete = true;
  if (!dbi || dbi.moduleSubstreamSize <= 0) return { modules, complete };
  // A declared module substream with no backing bytes is truncated evidence,
  // not a complete empty list (#5746/#5744).
  if (!bytes) return { modules, complete: false };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declaredEnd = DBI_HEADER_SIZE + dbi.moduleSubstreamSize;
  const end = Math.min(declaredEnd, bytes.length);
  if (end < declaredEnd) complete = false;
  let offset = DBI_HEADER_SIZE;
  while (offset + 64 <= end) {
    // ModInfo::ModuleSymStream is uint16_t. Treat only 0xffff as the PDB nil
    // sentinel; the upper half of the 16-bit namespace contains valid stream
    // indices and must not become negative through a signed read (#4431).
    const streamIndex = view.getUint16(offset + 34, true);
    const symbolByteSize = view.getUint32(offset + 36, true);
    const moduleNameEntry = cstringWithNext(bytes, offset + 64, end);
    if (!moduleNameEntry) { complete = false; break; }
    const objectNameEntry = cstringWithNext(bytes, moduleNameEntry.next, end);
    if (!objectNameEntry) { complete = false; break; }
    let cursor = objectNameEntry.next;
    // Entries are aligned to 4 bytes.
    cursor = (cursor + 3) & ~3;
    if (cursor <= offset || cursor > end) { complete = false; break; }
    modules.push({
      streamIndex,
      symbolByteSize,
      moduleName: moduleNameEntry.value,
      objectName: objectNameEntry.value,
    });
    offset = cursor;
  }
  if (end - offset >= 4 || (offset === DBI_HEADER_SIZE && end > offset)) complete = false;
  return { modules, complete };
}

/** PE section headers, as stored in the PDB's section-header stream. */
function parseSectionHeaderStream(bytes) {
  const headers = [];
  if (!bytes) return { headers, complete: false, trailingBytes: 0 };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset + 40 <= bytes.length; offset += 40) {
    headers.push({
      name: cstring(bytes, offset, offset + 8),
      virtualSize: view.getUint32(offset + 8, true),
      virtualAddress: view.getUint32(offset + 12, true),
      sizeOfRawData: view.getUint32(offset + 16, true),
    });
  }
  const trailingBytes = bytes.length % 40;
  return { headers, complete: trailingBytes === 0, trailingBytes };
}

export function parseSectionHeaders(bytes) {
  return parseSectionHeaderStream(bytes).headers;
}

/**
 * PE/COFF virtual extent of a section: VirtualSize is authoritative, falling
 * back to SizeOfRawData for the zero-VirtualSize legacy case (Microsoft
 * PE/COFF spec: a section occupies max(VirtualSize, SizeOfRawData) bytes of
 * its VA window; a VirtualSize of 0 means the field was never populated).
 */
function sectionVirtualExtent(header) {
  if (!header) return 0;
  const declared = header.virtualSize >>> 0;
  const raw = header.sizeOfRawData >>> 0;
  return declared > 0 ? declared : raw;
}

/**
 * Walks a CodeView symbol record stream.
 *
 * Records are length-prefixed, so an unrecognised kind can be skipped safely —
 * unlike DWARF forms, which have no self-describing length.
 */
function parseSymbolRecordsWithBudget(bytes, recordBudget, context) {
  const symbols = [];
  const unmodelled = new Set();
  if (!bytes) return { symbols, unmodelled, complete: false };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const length = view.getUint16(offset, true);
    if (length < 2) break;
    const kind = view.getUint16(offset + 2, true);
    const end = offset + 2 + length;
    if (end > bytes.length) break;
    if (!recordBudget.consume(context)) break;

    // Fixed-field reads are confined to the record's own end (#1845): a short
    // known-kind record must fail closed instead of reading the next record's
    // bytes as its fields, or faulting past the stream end.
    const fieldEnd = kind === S_PUB32 ? offset + 14
      : (kind === S_GPROC32 || kind === S_LPROC32 || kind === S_GPROC32_ID || kind === S_LPROC32_ID)
        ? offset + 38
        : end;
    if (fieldEnd > end) break;
    if (kind === S_PUB32) {
      const nameEntry = cstringWithNext(bytes, offset + 14, end);
      if (!nameEntry) break;
      const flags = view.getUint32(offset + 4, true);
      symbols.push({
        kind: 'public',
        flags,
        isFunction: (flags & CVPSF_FUNCTION) !== 0,
        offsetInSegment: view.getUint32(offset + 8, true),
        segment: view.getUint16(offset + 12, true),
        sizeBytes: null,
        name: nameEntry.value,
        recordOffset: offset,
      });
    } else if (kind === S_GPROC32 || kind === S_LPROC32 || kind === S_GPROC32_ID || kind === S_LPROC32_ID) {
      // PROCSYM32: parent/end/next (12) + length/dbgStart/dbgEnd (12) +
      // type-or-ID index (4) + offset (4) + segment (2) + flags (1) + name.
      // S_*PROC32 carries a TPI TypeIndex; S_*PROC32_ID carries an IPI FuncId.
      // Until this provider models IPI LF_FUNC_ID/LF_MFUNC_ID, preserve that
      // namespace distinction and withhold type authority rather than aliasing
      // the numeric FuncId into an unrelated TPI record (#4630).
      const nameEntry = cstringWithNext(bytes, offset + 39, end);
      if (!nameEntry) break;
      const typeOrIdIndex = view.getUint32(offset + 28, true);
      const isIdProcedure = kind === S_GPROC32_ID || kind === S_LPROC32_ID;
      if (isIdProcedure) unmodelled.add(kind);
      symbols.push({
        kind: 'procedure',
        isFunction: true,
        sizeBytes: view.getUint32(offset + 16, true),
        ...(isIdProcedure ? { typeIndex: null, functionIdIndex: typeOrIdIndex } : { typeIndex: typeOrIdIndex }),
        offsetInSegment: view.getUint32(offset + 32, true),
        segment: view.getUint16(offset + 36, true),
        name: nameEntry.value,
        recordOffset: offset,
      });
    } else {
      unmodelled.add(kind);
    }
    offset = end;
  }
  return { symbols, unmodelled, complete: offset >= bytes.length };
}

export function parseSymbolRecords(bytes, budget = DEBUG_DEFAULT_BUDGET) {
  const { maxRecords } = resolveDebugBudget(budget);
  return parseSymbolRecordsWithBudget(
    bytes,
    createPdbRecordBudget(maxRecords),
    'symbol record stream',
  );
}

/**
 * LF_STRUCTURE, LF_CLASS, LF_UNION and LF_INTERFACE; null when it is cut short.
 * A broken LF_INTERFACE is skipped like a record of an unknown kind, as before
 * REG-PDB-CLASS-CHILDREN, so the types behind it stay readable.
 */
function parseAggregate(view, bytes, leaf, body, end) {
  if (body + (leaf === LF_UNION ? 10 : 18) > end) return null;
  const count = view.getUint16(body, true);
  const properties = view.getUint16(body + 2, true);
  // LF_UNION carries MemberCount/Properties/FieldList/Size/Name just like
  // LF_STRUCTURE/LF_CLASS (only Size sits at a different offset): dropping
  // its FieldList index severed every union from its member layout (#6045).
  const fieldList = view.getUint32(body + 4, true);
  const sizeOffset = leaf === LF_UNION ? body + 8 : body + 16;
  const numeric = readNumeric(view, bytes, sizeOffset, end);
  if (!numeric || !Number.isSafeInteger(numeric.value) || numeric.value < 0) return null;
  const { value: sizeBytes, next } = numeric;
  // Type names are NUL-terminated: a record that ends without one is
  // truncated, not a complete type with a shorter name (#5265).
  const nameEntry = cstringWithNext(bytes, next, end);
  if (!nameEntry) return null;
  let uniqueName = null;
  if ((properties & CLASS_OPTION_HAS_UNIQUE_NAME) !== 0) {
    const uniqueNameEntry = cstringWithNext(bytes, nameEntry.next, end);
    if (!uniqueNameEntry) return null;
    uniqueName = uniqueNameEntry.value;
  }
  const knownProperties = (properties & ~(CLASS_OPTIONS_KNOWN_MASK | CLASS_OPTIONS_HFA)) === 0;
  const keyword = leaf === LF_UNION ? 'union' : leaf === LF_CLASS ? 'class'
    : leaf === LF_INTERFACE ? '__interface' : 'struct';
  return {
    leaf, kind: 'aggregate', keyword,
    // Bit 7 of the property field marks a forward reference: it names the
    // type but carries no layout, so it is not a complete fact.
    forwardReference: (properties & CLASS_OPTION_FORWARD_REFERENCE) !== 0,
    knownProperties,
    properties,
    memberCount: count,
    fieldList,
    sizeBytes,
    name: nameEntry.value,
    uniqueName,
  };
}

/** Walks the TPI stream's leaf records. */
function parseTpiStreamWithBudget(bytes, recordBudget, context, signal = null) {
  const types = new Map();
  const unmodelled = new Set();
  // Why a field list does not back a whole type, by reason.
  const fieldListIssues = new Map();
  if (!bytes || bytes.length < 56) return { types, unmodelled, fieldListIssues, complete: false, firstIndex: 0x1000 };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = view.getUint32(4, true);
  const firstIndex = view.getUint32(8, true);
  const lastIndex = view.getUint32(12, true);
  const typeRecordBytes = view.getUint32(16, true);
  if (headerSize < 56 || headerSize > bytes.length || firstIndex < 0x1000) {
    return { types, unmodelled, fieldListIssues, complete: false, firstIndex };
  }
  // The header owns the record range: record data starts at HeaderSize and
  // covers exactly TypeRecordBytes bytes, and the declared index window
  // (TypeIndexEnd - TypeIndexBegin) must match what is actually parsed.
  // Anything past that range is not a type record and must never become one
  // (#5845).
  const typeDataStart = headerSize;
  const typeDataEnd = typeDataStart + typeRecordBytes;
  if (typeRecordBytes > bytes.length - typeDataStart) {
    return { types, unmodelled, fieldListIssues, complete: false, firstIndex };
  }
  const expectedCount = lastIndex >= firstIndex ? lastIndex - firstIndex : -1;
  if (expectedCount < 0) {
    return { types, unmodelled, fieldListIssues, complete: false, firstIndex };
  }
  let offset = typeDataStart;
  let index = firstIndex;
  let fieldListsComplete = true;
  let enumFieldListsComplete = true;
  const continuations = new Map();
  const unsettled = [];

  while (offset + 4 <= typeDataEnd && index - firstIndex < expectedCount) {
    const length = view.getUint16(offset, true);
    if (length < 2) break;
    const leaf = view.getUint16(offset + 2, true);
    const end = offset + 2 + length;
    if (end > typeDataEnd) break;
    if (!recordBudget.consume(context)) break;
    const body = offset + 4;

    // Fixed-field reads are confined to the record's own end (#1845): a short
    // known-leaf record must fail closed instead of reading the next record's
    // bytes as its fields, or faulting past the stream end.
    const bodyEnd = {
      [LF_STRUCTURE]: body + 18, [LF_CLASS]: body + 18, [LF_UNION]: body + 10,
      [LF_POINTER]: body + 8, [LF_MODIFIER]: body + 6, [LF_PROCEDURE]: body + 12,
      [LF_ARRAY]: body + 8, [LF_ENUM]: body + 12,
    }[leaf] ?? end;
    if (bodyEnd > end) break;

    const aggregate = leaf === LF_STRUCTURE || leaf === LF_CLASS || leaf === LF_UNION || leaf === LF_INTERFACE
      ? parseAggregate(view, bytes, leaf, body, end) : null;
    if (aggregate) {
      if (!aggregate.knownProperties) unmodelled.add(leaf);
      types.set(index, aggregate);
    } else if (leaf === LF_STRUCTURE || leaf === LF_CLASS || leaf === LF_UNION) {
      break;
    } else if (leaf === LF_POINTER) {
      types.set(index, { leaf, kind: 'pointer', referent: view.getUint32(body, true), attributes: view.getUint32(body + 4, true) });
    } else if (leaf === LF_MODIFIER) {
      types.set(index, { leaf, kind: 'modifier', underlying: view.getUint32(body, true), modifiers: view.getUint16(body + 4, true) });
    } else if (leaf === LF_PROCEDURE) {
      types.set(index, {
        leaf, kind: 'procedure',
        returnType: view.getUint32(body, true),
        callingConvention: view.getUint8(body + 4),
        functionOptions: view.getUint8(body + 5),
        parameterCount: view.getUint16(body + 6, true),
        argumentList: view.getUint32(body + 8, true),
      });
    } else if (leaf === LF_ARRAY) {
      const numeric = readNumeric(view, bytes, body + 8, end);
      if (!numeric || !Number.isSafeInteger(numeric.value) || numeric.value < 0) break;
      const nameEntry = cstringWithNext(bytes, numeric.next, end);
      if (!nameEntry) break;
      const { value: sizeBytes } = numeric;
      types.set(index, { leaf, kind: 'array', elementType: view.getUint32(body, true), sizeBytes, name: nameEntry.value });
    } else if (leaf === LF_BITFIELD && end >= body + 6) {
      types.set(index, {
        leaf, kind: 'bit-field', underlying: view.getUint32(body, true),
        bitSize: view.getUint8(body + 4), bitOffset: view.getUint8(body + 5),
      });
    } else if (leaf === LF_ENUM) {
      // LF_ENUM is a TagRecord: NumEnumerators, Properties, UnderlyingType,
      // FieldListType, Name, and (when HasUniqueName is set) UniqueName.
      // Retaining only UnderlyingType made a recognized record render as
      // `unknown`, while also skipping structural validation of its names
      // (#4058).
      const memberCount = view.getUint16(body, true);
      const properties = view.getUint16(body + 2, true);
      const underlying = view.getUint32(body + 4, true);
      const fieldList = view.getUint32(body + 8, true);
      const nameEntry = cstringWithNext(bytes, body + 12, end);
      if (!nameEntry) break;
      let uniqueName = null;
      if ((properties & CLASS_OPTION_HAS_UNIQUE_NAME) !== 0) {
        const uniqueNameEntry = cstringWithNext(bytes, nameEntry.next, end);
        if (!uniqueNameEntry) break;
        uniqueName = uniqueNameEntry.value;
      }
      const knownProperties = (properties & ~CLASS_OPTIONS_KNOWN_MASK) === 0;
      if (!knownProperties) unmodelled.add(leaf);
      types.set(index, {
        leaf, kind: 'enum', memberCount, properties, underlying, fieldList,
        name: nameEntry.value, uniqueName,
        complete: knownProperties && (properties & CLASS_OPTION_FORWARD_REFERENCE) === 0,
      });
    } else if (leaf === LF_FIELDLIST) {
      const fieldList = parseFieldList(view, bytes, body, end, unmodelled);
      if (!fieldList.complete) fieldListsComplete = false;
      if (fieldList.malformedLink) countFieldListIssue(fieldListIssues, 'malformed');
      const linked = fieldList.next != null;
      if (linked) continuations.set(index, { target: fieldList.next, complete: fieldList.complete });
      const { members, statics, enumerators, bases, virtualBases, vtablePointer, declared, references } = fieldList;
      types.set(index, {
        leaf, kind: 'field-list', members, statics, enumerators, bases, virtualBases, vtablePointer, declared,
        direct: members.length + statics.length, inherited: bases.length + virtualBases.length,
        complete: fieldList.complete && !linked,
      });
      // Compilers write a record before the ones that name it, so only what
      // points forward has to wait. Keeping every reference of a 128 MB stream
      // of LF_VFUNCTAB took 1.9 GB.
      const later = references.filter((reference) => !referenceIsBacked(types, reference));
      if (later.length) {
        const last = firstIndex + expectedCount;
        const hopeless = later.some((reference) => !(referenceTarget(reference) > index && referenceTarget(reference) < last));
        unsettled.push({ list: index, references: hopeless ? null : later });
      }
    } else if (leaf === LF_ARGLIST) {
      // Historical fixtures contain a leaf-only LF_ARGLIST. Preserve the
      // record boundary/stream walk, but never let that shape prove an exact
      // procedure signature because it does not carry a count.
      if (body + 4 > end) {
        types.set(index, { leaf, kind: 'arg-list', arguments: [], complete: false });
        offset = end;
        index += 1;
        continue;
      }
      const count = view.getUint32(body, true);
      const argumentBytes = count * 4;
      if (!Number.isSafeInteger(argumentBytes) || argumentBytes > end - (body + 4)) break;
      const arguments_ = [];
      for (let cursor = body + 4; cursor < body + 4 + argumentBytes; cursor += 4) {
        arguments_.push(view.getUint32(cursor, true));
      }
      types.set(index, { leaf, kind: 'arg-list', arguments: arguments_, complete: true });
    } else {
      unmodelled.add(leaf);
      types.set(index, { leaf, kind: 'unmodelled', ...(leaf === LF_METHODLIST && { methods: countMethodList(types, view, body, end) }) });
    }
    offset = end;
    index += 1;
  }
  // REG-PDB-CLASS-CHILDREN: a base or method backs a whole class only when the
  // record it names is there and of that kind. PDB-CLASS (metadata-engine-bindings)
  // names `short` as a base and a method type the stream does not have.
  for (const { list, references } of unsettled) {
    if (signal?.aborted) { fieldListsComplete = false; break; }
    if (references?.every((reference) => referenceIsBacked(types, reference))) continue;
    const link = continuations.get(list);
    if (link) link.complete = false;
    types.get(list).complete = false;
    fieldListsComplete = false;
    countFieldListIssue(fieldListIssues, 'unbacked-reference');
  }
  if (!linkFieldLists(types, continuations, fieldListIssues, signal)) fieldListsComplete = false;

  // LF_ENUM completeness also depends on the referenced LF_FIELDLIST: a
  // non-forward enum is not authoritative unless the reference resolves to a
  // complete enum-only field list whose LF_ENUMERATE count agrees with
  // NumEnumerators. Resolve after the stream walk so forward TypeIndex
  // references are handled without record-order assumptions (#4058).
  for (const record of types.values()) {
    if (record.kind !== 'enum' || record.complete !== true) continue;
    const noMembers = record.memberCount === 0 && record.fieldList === 0;
    const fields = record.fieldList === 0 ? null : types.get(record.fieldList);
    const fieldListMatches = noMembers || (
      fields?.kind === 'field-list'
      && fields.complete === true
      && fieldListCount(fields, 'declared') === 0
      && countMatches(fieldListCount(fields, 'enumerators'), record.memberCount)
    );
    if (!fieldListMatches) {
      record.complete = false;
      enumFieldListsComplete = false;
    }
  }

  // REG-PDB-LF-INDEX: a type with another count is not published, so its stream
  // is not whole either. `struct D : A { int b; }` declaring 3 is such a type.
  // Lists of nothing but LF_MEMBER keep the older rule: only the type is refused.
  for (const record of types.values()) {
    if (record.kind !== 'aggregate' || record.forwardReference) continue;
    const fields = types.get(record.fieldList);
    if (fields?.complete && (fields.continuation || fields.declared !== fields.members?.length)
      && !completeAggregateFields(record, fields)) {
      countFieldListIssue(fieldListIssues, 'count-mismatch');
      fieldListsComplete = false;
    }
  }

  // REG-PDB-FORWARD-EXTENT (#10294): an unread suffix can hold a second
  // definition of F. Only a complete record walk can prove uniqueness.
  const scanned = offset === typeDataEnd && index - firstIndex === expectedCount;
  if (!scanned) definitionsByTypes.set(types, null);

  // An incomplete field-list child (unsupported subrecord) fails the stream
  // closed (#5773). Complete also only when the declared record extent was
  // fully consumed and the parsed record count matches TypeIndexEnd -
  // TypeIndexBegin; trailing bytes beyond TypeRecordBytes (e.g. hash data)
  // are not type records and do not block completeness (#5845).
  return {
    types,
    unmodelled,
    fieldListIssues,
    complete: scanned && fieldListsComplete && enumFieldListsComplete,
    firstIndex,
  };
}

export function parseTpiStream(bytes, budget = DEBUG_DEFAULT_BUDGET) {
  const { maxRecords } = resolveDebugBudget(budget);
  return parseTpiStreamWithBudget(
    bytes,
    createPdbRecordBudget(maxRecords),
    'TPI stream',
  );
}

/**
 * REG-PDB-ENUM-64: a value a JS number cannot hold exactly is kept as a BigInt.
 * It is the number in the record: clang 18 writes `-1` of an `__int64` enum as
 * 2^64 - 1, so its sign follows from the underlying type of the LF_ENUM.
 */
function bigNumeric(value) {
  return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT
    ? { value: Number(value) } : { value: null, exact: value };
}

/**
 * CodeView numeric leaves: a value below 0x8000 is the value itself; otherwise
 * the value's width is encoded in the leaf.
 *
 * Fixed-size leaves beyond 0x8004 (REAL32/64, QUADWORD/UQUADWORD, REAL80/128,
 * REAL48) carry payloads that must be consumed; anything else has no known
 * shape here and fails closed so the record desyncs loudly instead of
 * decoding its payload as the next field (#5262).
 */
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = -MAX_SAFE_BIGINT;
const NUMERIC_TAIL_BYTES = {
  0x8005: 4, 0x8006: 8, 0x8007: 10, 0x8008: 16, 0x8009: 8, 0x800a: 8, 0x800b: 6,
};
function readNumeric(view, bytes, offset, end = bytes.length) {
  if (offset + 2 > end) return null;
  const raw = view.getUint16(offset, true);
  if (raw < 0x8000) return { value: raw, next: offset + 2 };
  const tail = raw === 0x8000 ? 1
    : (raw === 0x8001 || raw === 0x8002) ? 2
      : (raw === 0x8003 || raw === 0x8004) ? 4
        : NUMERIC_TAIL_BYTES[raw] ?? null;
  if (tail == null) return null;
  if (offset + 2 + tail > end) return null;
  switch (raw) {
    case 0x8000: return { value: view.getInt8(offset + 2), next: offset + 3 };
    case 0x8001: return { value: view.getInt16(offset + 2, true), next: offset + 4 };
    case 0x8002: return { value: view.getUint16(offset + 2, true), next: offset + 4 };
    case 0x8003: return { value: view.getInt32(offset + 2, true), next: offset + 6 };
    case 0x8004: return { value: view.getUint32(offset + 2, true), next: offset + 6 };
    case 0x8005: return { value: view.getFloat32(offset + 2, true), next: offset + 6 };
    case 0x8006: return { value: view.getFloat64(offset + 2, true), next: offset + 10 };
    case 0x8009: {
      const quad = view.getBigInt64(offset + 2, true);
      return { ...bigNumeric(quad), next: offset + 10 };
    }
    case 0x800a: {
      const uquad = view.getBigUint64(offset + 2, true);
      return { ...bigNumeric(uquad), next: offset + 10 };
    }
    // REAL80/REAL128/REAL48 have no exact JS number: consume the payload so
    // the record stays in sync, but report no value.
    case 0x8007:
    case 0x8008:
    case 0x800b: return { value: null, next: offset + 2 + tail };
    default: return null;
  }
}

/**
 * Parses the field-list children whose shapes this provider can validate.
 * LF_MEMBER supplies aggregate layout facts, LF_STMEMBER a static member that
 * has no offset; LF_ENUMERATE supplies enum member authority. The other children
 * of a class are counted and checked (parseClassChild). LF_INDEX names the list
 * that holds the rest (linkFieldLists). A child of any other kind cannot be
 * skipped reliably, so the list is incomplete instead of publishing a partial
 * child set as exact evidence (#5773/#4058).
 */
function parseFieldList(view, bytes, start, end, unmodelled) {
  const members = [];
  const statics = [];
  const enumerators = [];
  const bases = [];
  const virtualBases = [];
  const references = [];
  let vtablePointer = false;
  let others = 0;
  let offset = start;
  let complete = true;
  let next = null;
  let malformedLink = false;
  while (offset + 2 <= end) {
    const leaf = view.getUint16(offset, true);
    let nameEntry = null;
    if (leaf === LF_INDEX) {
      // REG-PDB-LF-INDEX (issue-5773 test): { u16 leaf, u16 zero, u32 index }
      // ends the list on a 4-byte boundary. It may be the only child: clang 18
      // does that when the first member name nearly fills a record.
      if (offset + 8 !== end || ((offset - start) & 3) !== 0 || view.getUint16(offset + 2, true) !== 0) {
        malformedLink = true;
        complete = false;
        break;
      }
      next = view.getUint32(offset + 4, true);
      offset = end;
      break;
    }
    if (leaf === LF_MEMBER) {
      if (offset + 8 > end) { complete = false; break; }
      const typeIndex = view.getUint32(offset + 4, true);
      const numeric = readNumeric(view, bytes, offset + 8, end);
      if (!numeric || !Number.isSafeInteger(numeric.value) || numeric.value < 0) { complete = false; break; }
      const { value: fieldOffset, next } = numeric;
      nameEntry = cstringWithNext(bytes, next, end);
      if (!nameEntry) { complete = false; break; }
      members.push({ name: nameEntry.value, typeIndex, offset: fieldOffset });
    } else if (leaf === LF_ENUMERATE) {
      // LF_ENUMERATE = leaf, CV_fldattr_t, numeric value, NUL name. The
      // enumerator value is retained so later consumers cannot mistake a
      // counted-but-unparsed child for validated member authority.
      if (offset + 4 > end) { complete = false; break; }
      const attributes = view.getUint16(offset + 2, true);
      const numeric = readNumeric(view, bytes, offset + 4, end);
      const value = numeric && ('exact' in numeric ? numeric.exact : numeric.value);
      if (typeof value !== 'bigint' && !Number.isSafeInteger(value)) { complete = false; break; }
      nameEntry = cstringWithNext(bytes, numeric.next, end);
      if (!nameEntry) { complete = false; break; }
      enumerators.push({ name: nameEntry.value, value, attributes });
    } else {
      const child = parseClassChild(view, bytes, leaf, offset, end);
      nameEntry = child;
      if (child?.valid && fillerIsWhole(bytes, child.next, start, end)) {
        if (child.staticMember) statics.push(child.staticMember);
        else others += child.count;
        if (child.base) bases.push(child.base);
        if (child.virtualBase) virtualBases.push(child.virtualBase);
        if (child.vtablePointer) vtablePointer = true;
        references.push(...child.references);
      } else {
        // PDB-CLASS (tests/metadata-engine-bindings.test.mjs): the members after
        // such a child stay readable, but the list is not authoritative.
        unmodelled.add(leaf);
        complete = false;
        if (!child) break;
      }
    }
    // Records are padded to a 4-byte boundary with 0xf1..0xf3 filler.
    // A 0xf1..0xff byte at an already 4-byte aligned position is invalid (#HEX-381).
    let cursor = nameEntry.next;
    const rem = (cursor - start) & 3;
    if (rem === 0 && cursor < end && bytes[cursor] >= 0xf1 && bytes[cursor] <= 0xff) {
      complete = false;
      break;
    }
    let padCount = 0;
    while (cursor < end && ((cursor - start) & 3) !== 0 && bytes[cursor] >= 0xf1 && bytes[cursor] <= 0xff && padCount < 3) {
      cursor += 1;
      padCount += 1;
    }
    if (cursor <= offset) { complete = false; break; }
    offset = cursor;
  }
  return {
    members, statics, enumerators, bases, virtualBases, vtablePointer, references,
    declared: members.length + statics.length + others,
    complete: complete && offset === end, next, malformedLink,
  };
}

/** CV_fldattr_t: only a method that introduces a vtable slot stores its offset. */
function introducesVirtual(attributes) {
  const property = (attributes >> 2) & 7;
  return property === 4 || property === 6;
}

/**
 * REG-PDB-CLASS-CHILDREN (issue-5773 test): the children clang 18 and cvinfo.h
 * define next to LF_MEMBER. `struct V1 { virtual void f(); int v; }` starts with
 * LF_VFUNCTAB and `struct VB : virtual A` with LF_VBCLASS; both lost every
 * member behind them. `count` is what the child adds to the declared elements.
 *
 * Returns null when the end of the child is unknown, and `valid: false` when it
 * is known but a field contradicts the format.
 */
function parseClassChild(view, bytes, leaf, offset, end) {
  if (offset + 8 > end) return null;
  const second = view.getUint16(offset + 2, true);
  const typeIndex = view.getUint32(offset + 4, true);
  const exact = (numeric) => Number.isSafeInteger(numeric.value) && numeric.value >= 0;
  const named = (at, valid, rest) => {
    const name = cstringWithNext(bytes, at, end);
    return name && { next: name.next, valid, count: 1, references: [], ...rest(name.value) };
  };
  switch (leaf) {
    case LF_STMEMBER:
      return named(offset + 8, true, (name) => ({ staticMember: { name, typeIndex } }));
    case LF_BCLASS: case LF_BINTERFACE: {
      const at = readNumeric(view, bytes, offset + 8, end);
      return at && {
        next: at.next, valid: exact(at), count: 1,
        base: { typeIndex, offset: at.value },
        references: [reference(EXPECT_AGGREGATE, typeIndex)],
      };
    }
    case LF_VBCLASS: case LF_IVBCLASS: {
      const pointerOffset = offset + 12 <= end ? readNumeric(view, bytes, offset + 12, end) : null;
      const tableIndex = pointerOffset && readNumeric(view, bytes, pointerOffset.next, end);
      return tableIndex && {
        next: tableIndex.next, valid: exact(pointerOffset) && exact(tableIndex), count: 1,
        virtualBase: { typeIndex, pointerOffset: pointerOffset.value, tableIndex: tableIndex.value, indirect: leaf === LF_IVBCLASS },
        references: [
          reference(EXPECT_AGGREGATE, typeIndex),
          reference(EXPECT_POINTER, view.getUint32(offset + 8, true)),
        ],
      };
    }
    case LF_VFUNCTAB:
      return { next: offset + 8, valid: second === 0, count: 1, vtablePointer: true, references: [reference(EXPECT_POINTER, typeIndex)] };
    case LF_VFUNCOFF: // a vtable pointer at another offset, which follows as an i32
      return offset + 12 <= end ? {
        next: offset + 12, valid: second === 0 && view.getInt32(offset + 8, true) >= 0, count: 1,
        vtablePointer: true, references: [reference(EXPECT_POINTER, typeIndex)],
      } : null;
    case LF_FRIENDCLS:
      return { next: offset + 8, valid: second === 0, count: 1, references: [reference(EXPECT_ANY, typeIndex)] };
    case LF_FRIENDFCN:
      return named(offset + 8, second === 0, () => ({ references: [reference(EXPECT_ANY, typeIndex)] }));
    case LF_MEMBERMODIFY: // new access for a member of a base
      return named(offset + 8, true, () => ({ references: [reference(EXPECT_AGGREGATE, typeIndex)] }));
    case LF_NESTTYPE: case LF_NESTTYPEEX:
      return named(offset + 8, leaf === LF_NESTTYPEEX || second === 0, () => ({ references: [reference(EXPECT_ANY, typeIndex)] }));
    case LF_METHOD: // one name, `second` overloads
      return named(offset + 8, second > 0, () => ({ count: second, references: [reference(second, typeIndex)] }));
    case LF_ONEMETHOD:
      return named(offset + (introducesVirtual(second) ? 12 : 8), true, () => ({ references: [reference(EXPECT_METHOD, typeIndex)] }));
    default:
      return null;
  }
}

/**
 * In #5773 a record cut to `0e 15 00 00` before an LF_MEMBER reads as a static
 * member "t" of type 0x150d; the missing f3 f2 f1 filler gives it away.
 */
function fillerIsWhole(bytes, next, start, end) {
  const filler = -(next - start) & 3;
  for (let i = 0; i < filler; i += 1) {
    if (next + i >= end || bytes[next + i] !== 0xf0 + filler - i) return false;
  }
  return true;
}

/**
 * Entries of an LF_METHODLIST: { u16 attributes, u16 zero, u32 type, [u32] }.
 * Null when one of them names no LF_MFUNCTION before the list.
 */
function countMethodList(types, view, body, end) {
  let count = 0;
  let offset = body;
  while (offset + 8 <= end && view.getUint16(offset + 2, true) === 0
    && types.get(view.getUint32(offset + 4, true))?.leaf === LF_MFUNCTION) {
    offset += introducesVirtual(view.getUint16(offset, true)) ? 12 : 8;
    count += 1;
  }
  return offset === end ? count : null;
}

/** What a child names, in one number: an overload count (1..65535) or a kind. */
const EXPECT_ANY = 0x10000;
const EXPECT_AGGREGATE = 0x10001;
const EXPECT_POINTER = 0x10002;
const EXPECT_METHOD = 0x10003;
const reference = (expect, typeIndex) => typeIndex * 0x20000 + expect;
const referenceTarget = (value) => Math.floor(value / 0x20000);

function referenceIsBacked(types, value) {
  const typeIndex = referenceTarget(value);
  const expect = value % 0x20000;
  const record = types.get(typeIndex);
  switch (expect) {
    case EXPECT_AGGREGATE: return record?.kind === 'aggregate';
    case EXPECT_POINTER: return record?.kind === 'pointer' || (typeIndex >= 0x0400 && typeIndex < 0x0800);
    case EXPECT_METHOD: return record?.leaf === LF_MFUNCTION;
    case EXPECT_ANY: return record != null || (typeIndex > 0 && typeIndex < 0x1000);
    default: return record?.methods === expect;
  }
}

function countFieldListIssue(issues, reason) {
  issues.set(reason, (issues.get(reason) ?? 0) + 1);
}

/**
 * REG-PDB-LF-INDEX: joins every list with the one its LF_INDEX names. A clang 18
 * struct of 4000 members with 40-character names has 1255 of them in the first
 * record; the rest were lost. Each record keeps its own members, `continuation`
 * names the next record and holds the counts behind it, so a shared tail is
 * neither copied nor visited twice.
 *
 * A linked list arrives here as incomplete and becomes complete only when
 * everything behind it is. Runs after the stream walk (a link may point either
 * way) and without recursion: a stream can chain more records than the stack
 * holds. Returns false when a list stays incomplete or the caller cancelled.
 */
function linkFieldLists(types, continuations, issues, signal) {
  const settled = new Set();
  let allComplete = true;
  for (const start of continuations.keys()) {
    const path = [];
    const position = new Map();
    let index = start;
    while (continuations.has(index) && !settled.has(index) && !position.has(index)) {
      position.set(index, path.length);
      path.push(index);
      index = continuations.get(index).target;
    }
    // Every list on a cycle keeps only its own members, whichever came first.
    const cycleStart = position.get(index) ?? path.length;
    for (let i = path.length - 1; i >= 0; i -= 1) {
      if (signal?.aborted) return false;
      settled.add(path[i]);
      const record = types.get(path[i]);
      const { target, complete } = continuations.get(path[i]);
      const rest = types.get(target);
      const issue = i >= cycleStart ? 'cycle' : !rest ? 'missing' : rest.kind !== 'field-list' ? 'not-a-field-list' : null;
      if (issue) countFieldListIssue(issues, issue);
      else {
        record.continuation = {
          fieldList: target,
          records: 1 + (rest.continuation?.records ?? 0),
          declared: fieldListCount(rest, 'declared'),
          direct: fieldListCount(rest, 'direct'),
          inherited: fieldListCount(rest, 'inherited'),
          enumerators: fieldListCount(rest, 'enumerators'),
        };
        record.complete = complete && rest.complete;
      }
      if (!record.complete) allComplete = false;
    }
  }
  return allComplete;
}

/** Children of a list, with those behind its LF_INDEX. */
function fieldListCount(fields, key) {
  const own = key === 'enumerators' ? fields.enumerators.length : fields[key];
  return own + (fields.continuation?.[key] ?? 0);
}

/**
 * REG-PDB-LF-INDEX: the declared count has 16 bits, so clang 18 writes 70000
 * members as 4464. Only a count that cannot be written whole is compared so.
 */
function countMatches(count, declared) {
  return count === declared || (count > 0xffff && (count & 0xffff) === declared);
}

/** The records of one field list in order; linkFieldLists admits no cycle. */
export function* fieldListSegments(types, fields) {
  let segment = fields?.kind === 'field-list' ? fields : null;
  while (segment) {
    yield segment;
    segment = segment.continuation ? types.get(segment.continuation.fieldList) : null;
  }
}

// #10044: a two-member aggregate with one parsed field is incomplete in
// both the type descriptor and the layout publication path.
// Regression: tests/phase7/debug/issue-6045-pdb-union-fieldlist.test.mjs.
export function completeAggregateFields(record, fields) {
  return (record.memberCount === 0 && !record.fieldList) || (
    fields?.kind === 'field-list'
    && fields.complete === true
    && fieldListCount(fields, 'enumerators') === 0
    // struct Plain { static int count; int first; } declares 2, not 1.
    && countMatches(fieldListCount(fields, 'declared'), record.memberCount)
  );
}

const TYPE_RENDER_CYCLE_REASON = 'type-render-cycle';
const TYPE_RENDER_DEPTH_REASON = 'type-render-depth-limit';
const TYPE_RENDER_WORK_REASON = 'type-render-work-budget';
const TYPE_RENDER_OUTPUT_REASON = 'type-render-output-budget';
const SPLIT_FIELD_LIST_REASON = 'split-field-list-budget';

function unknownTypeDescriptor() {
  return { name: 'unknown', complete: false };
}

function createTypeRenderContext({
  maxDepth = DEBUG_DEFAULT_BUDGET.maxDepth,
  maxTypeWork = DEBUG_DEFAULT_BUDGET.maxTypeWork,
  maxTypeOutputChars = DEBUG_DEFAULT_BUDGET.maxTypeOutputChars,
} = {}) {
  const context = {
    maxDepth: Number.isSafeInteger(maxDepth) && maxDepth >= 0
      ? maxDepth : DEBUG_DEFAULT_BUDGET.maxDepth,
    maxTypeWork: Number.isSafeInteger(maxTypeWork) && maxTypeWork > 0
      ? maxTypeWork : DEBUG_DEFAULT_BUDGET.maxTypeWork,
    maxTypeOutputChars: Number.isSafeInteger(maxTypeOutputChars) && maxTypeOutputChars > 0
      ? maxTypeOutputChars : DEBUG_DEFAULT_BUDGET.maxTypeOutputChars,
    work: 0,
    outputChars: 0,
    memo: new Map(),
    active: new Set(),
    cycleCount: 0,
    reasons: new Set(),
    exhaustedReason: null,
  };

  context.addReason = (reason) => {
    context.reasons.add(reason);
  };
  context.exhaust = (reason) => {
    context.reasons.add(reason);
    if (context.exhaustedReason == null) context.exhaustedReason = reason;
  };
  context.admitWork = () => {
    if (context.exhaustedReason != null) return false;
    if (context.work >= context.maxTypeWork) {
      context.exhaust(TYPE_RENDER_WORK_REASON);
      return false;
    }
    context.work += 1;
    return true;
  };
  context.admitName = (parts) => {
    if (context.exhaustedReason != null) return null;
    let length = 0;
    for (const part of parts) {
      if (typeof part !== 'string' || !Number.isSafeInteger(part.length)) {
        context.exhaust(TYPE_RENDER_OUTPUT_REASON);
        return null;
      }
      length += part.length;
      if (length > context.maxTypeOutputChars) {
        context.exhaust(TYPE_RENDER_OUTPUT_REASON);
        return null;
      }
    }
    if (context.outputChars > context.maxTypeOutputChars - length) {
      context.exhaust(TYPE_RENDER_OUTPUT_REASON);
      return null;
    }
    const name = parts.join('');
    context.outputChars += name.length;
    return name;
  };
  return context;
}

function renderTypeIndex(index, types, depth, context) {
  if (!context.admitWork()) return unknownTypeDescriptor();
  if (!Number.isSafeInteger(index) || index < 0 || index > 0xffffffff) {
    return unknownTypeDescriptor();
  }
  if (!Number.isSafeInteger(depth) || depth < 0 || depth > context.maxDepth) {
    context.addReason(TYPE_RENDER_DEPTH_REASON);
    return unknownTypeDescriptor();
  }

  const activeKey = String(index);
  if (context.active.has(activeKey)) {
    context.cycleCount += 1;
    context.addReason(TYPE_RENDER_CYCLE_REASON);
    return unknownTypeDescriptor();
  }
  const cacheKey = activeKey + ':' + depth;
  const cached = context.memo.get(cacheKey);
  if (cached) return cached;

  const cycleBefore = context.cycleCount;
  context.active.add(activeKey);
  const finish = (descriptor) => {
    if (context.cycleCount === cycleBefore && context.exhaustedReason == null) {
      context.memo.set(cacheKey, descriptor);
    }
    return descriptor;
  };
  try {
    if (index < 0x1000) {
      const primitive = PRIMITIVE_TYPES[index];
      if (primitive) return finish({ ...primitive, complete: true });
      // The high nibble (bits 8..11) of a primitive index encodes an indirection mode:
      // 0x0400: NearPointer32, 0x0500: FarPointer32, 0x0600: NearPointer64, 0x0700: NearPointer128
      const mode = index & 0x0f00;
      if (mode === 0x0400 || mode === 0x0500 || mode === 0x0600 || mode === 0x0700) {
        const widthBits = (mode === 0x0400 || mode === 0x0500) ? 32 : (mode === 0x0600) ? 64 : 128;
        const target = renderTypeIndex(index & 0x00ff, types, depth + 1, context);
        if (context.exhaustedReason != null) return finish(unknownTypeDescriptor());
        const isKnown = target.name !== 'unknown' && target.complete;
        const name = isKnown ? context.admitName([target.name, ' *']) : 'unknown *';
        return finish(name == null
          ? unknownTypeDescriptor()
          : { name, widthBits, class: 'pointer', complete: isKnown });
      }
      return finish(unknownTypeDescriptor());
    }

    const record = types?.get(index);
    if (!record) return finish(unknownTypeDescriptor());
    if (record.kind === 'aggregate') {
      const keyword = typeof record.keyword === 'string' ? record.keyword : 'unknown';
      const sourceName = record.name ? record.name : '<anonymous>';
      if (typeof sourceName !== 'string') return finish(unknownTypeDescriptor());
      const name = context.admitName([keyword, ' ', sourceName]);
      const declared = definitionOf(types, record);
      const fields = record.fieldList ? types?.get(record.fieldList) : null;
      return finish(name == null
        ? unknownTypeDescriptor()
        : {
          name,
          sizeBytes: declared?.definition.sizeBytes ?? record.sizeBytes,
          isAggregate: true,
          complete: declared ? declared.proven
            : !record.forwardReference && record.knownProperties !== false && completeAggregateFields(record, fields) && record.sizeBytes != null,
        });
    }
    if (record.kind === 'pointer') {
      const target = renderTypeIndex(record.referent, types, depth + 1, context);
      if (context.exhaustedReason != null) return finish(unknownTypeDescriptor());
      const attrs = typeof record.attributes === 'number' ? record.attributes : 0;
      const sizeBytes = (attrs >> 13) & 0x3f;
      const pointerKind = attrs & 0x1f;
      const pointerMode = (attrs >> 5) & 0x07;
      let widthBits = sizeBytes > 0 ? sizeBytes * 8 : null;
      if (widthBits == null) {
        if (pointerKind === 0x0a || pointerKind === 0x0b) widthBits = 32;
        else if (pointerKind === 0x0c) widthBits = 64;
      }
      const isContradictory = sizeBytes > 0 && (
        ((pointerKind === 0x0a || pointerKind === 0x0b) && sizeBytes !== 4) ||
        (pointerKind === 0x0c && sizeBytes !== 8)
      );
      const unsupportedMode = pointerMode === 2 || pointerMode === 3 || pointerMode > 4;
      const isMalformed = widthBits == null || widthBits === 0 || isContradictory;
      const sigil = pointerMode === 1 ? '&' : (pointerMode === 4 ? '&&' : ' *');
      const qualifiers = [];
      if (attrs & 0x0400) qualifiers.push('const');
      if (attrs & 0x0200) qualifiers.push('volatile');
      if (attrs & 0x0800) qualifiers.push('unaligned');
      if (attrs & 0x1000) qualifiers.push('restrict');
      const nameParts = [target.name, sigil];
      if (qualifiers.length > 0) nameParts.push(' ', qualifiers.join(' '));
      const name = context.admitName(nameParts);
      return finish(name == null
        ? unknownTypeDescriptor()
        : {
          name,
          widthBits: isMalformed ? null : widthBits,
          class: 'pointer',
          complete: !isMalformed && !unsupportedMode && target.complete,
        });
    }
    // Only the type of a member or a variable has an extent of its own. #4210: an
    // array inside a signature stays `int[]`.
    const array = depth === 0 ? arrayBehind(types, index, context) : null;
    if (array) return finish(renderArray(array, types, context));
    if (record.kind === 'modifier') {
      const target = renderTypeIndex(record.underlying, types, depth + 1, context);
      if (context.exhaustedReason != null) return finish(unknownTypeDescriptor());
      const modifiers = record.modifiers;
      const validModifiers = Number.isSafeInteger(modifiers) && modifiers >= 0 && modifiers <= 0xffff;
      const qualifiers = [];
      if (validModifiers && (modifiers & MODIFIER_CONST)) qualifiers.push('const');
      if (validModifiers && (modifiers & MODIFIER_VOLATILE)) qualifiers.push('volatile');
      if (validModifiers && (modifiers & MODIFIER_UNALIGNED)) qualifiers.push('unaligned');
      // A future CodeView flag must not be dropped while retaining complete:true:
      // the rendered name is useful context, but the modifier set is not fully
      // understood and therefore cannot support an exact type claim.
      const hasUnknownModifiers = !validModifiers || (modifiers & ~MODIFIER_KNOWN_MASK) !== 0;
      const prefix = qualifiers.length ? qualifiers.join(' ') + ' ' : '';
      const name = context.admitName([prefix, target.name]);
      return finish(name == null
        ? unknownTypeDescriptor()
        : { ...target, name, complete: target.complete && !hasUnknownModifiers });
    }
    if (record.kind === 'procedure') {
      const returns = renderTypeIndex(record.returnType, types, depth + 1, context);
      if (context.exhaustedReason != null) return finish(unknownTypeDescriptor());
      const argumentList = types?.get(record.argumentList);
      const hasArgumentList = argumentList?.kind === 'arg-list'
        && argumentList.complete === true
        && Array.isArray(argumentList.arguments);
      let canonicalArgumentIndices = hasArgumentList;
      const remainingWork = context.maxTypeWork - context.work;
      if (canonicalArgumentIndices && argumentList.arguments.length > remainingWork) {
        context.exhaust(TYPE_RENDER_WORK_REASON);
        return finish(unknownTypeDescriptor());
      }
      if (canonicalArgumentIndices) {
        for (let i = 0; i < argumentList.arguments.length; i += 1) {
          if (!Object.prototype.hasOwnProperty.call(argumentList.arguments, i)
            || !Number.isSafeInteger(argumentList.arguments[i])
            || argumentList.arguments[i] < 0
            || argumentList.arguments[i] > 0xffffffff) {
            canonicalArgumentIndices = false;
            break;
          }
        }
      }
      const arguments_ = [];
      if (canonicalArgumentIndices) {
        for (const argument of argumentList.arguments) {
          const described = renderTypeIndex(argument, types, depth + 1, context);
          if (context.exhaustedReason != null) return finish(unknownTypeDescriptor());
          arguments_.push(described);
        }
      }
      const validParameterCount = Number.isSafeInteger(record.parameterCount)
        && record.parameterCount >= 0 && record.parameterCount <= 0xffff;
      // Calling convention/function-option semantics are not rendered yet. Only
      // the canonical near-C/no-options encoding can therefore support an exact
      // textual signature; other encodings remain useful context but fail closed.
      const canonicalProcedureAttributes = record.callingConvention === 0 && record.functionOptions === 0;
      const argumentsComplete = canonicalArgumentIndices
        && validParameterCount
        && argumentList.arguments.length === record.parameterCount
        && arguments_.every((argument) => argument.complete === true);
      const parts = [returns.name, ' (*)('];
      if (canonicalArgumentIndices) {
        for (let i = 0; i < arguments_.length; i += 1) {
          if (i > 0) parts.push(', ');
          parts.push(arguments_[i].name);
        }
      }
      parts.push(')');
      const name = context.admitName(parts);
      return finish(name == null
        ? unknownTypeDescriptor()
        : {
          name,
          class: 'code',
          complete: returns.complete && argumentsComplete && canonicalProcedureAttributes,
        });
    }
    // Only a member has a storage unit of its own.
    if (record.kind === 'bit-field' && depth === 0) return finish(renderBitField(record, types, context));
    if (record.kind === 'array') {
      const element = renderTypeIndex(record.elementType, types, depth + 1, context);
      if (context.exhaustedReason != null) return finish(unknownTypeDescriptor());
      const name = context.admitName([element.name, '[]']);
      return finish(name == null
        ? unknownTypeDescriptor()
        : { name, sizeBytes: record.sizeBytes, class: 'array', complete: false });
    }
    if (record.kind === 'enum') {
      const underlying = renderTypeIndex(record.underlying, types, depth + 1, context);
      if (context.exhaustedReason != null) return finish(unknownTypeDescriptor());
      // CodeView enumerations have an integral underlying machine type. Do not
      // launder a malformed/unknown target into authoritative enum width/class.
      const integralUnderlying = underlying.complete === true
        // REG-PDB-ENUM-BOOL: `enum class E : bool` has one byte.
        && (underlying.class === 'integer' || underlying.class === 'boolean')
        && Number.isSafeInteger(underlying.widthBits)
        && underlying.widthBits > 0;
      const sourceName = record.name ? record.name : '<anonymous>';
      if (typeof sourceName !== 'string') return finish(unknownTypeDescriptor());
      const name = context.admitName(['enum ', sourceName]);
      const declared = definitionOf(types, record);
      return finish(name == null
        ? unknownTypeDescriptor()
        : {
          name,
          widthBits: integralUnderlying ? underlying.widthBits : undefined,
          class: integralUnderlying ? 'integer' : undefined,
          complete: integralUnderlying && (declared
            ? declared.definition.underlying === record.underlying && declared.proven
            : record.complete === true),
        });
    }
    return finish(unknownTypeDescriptor());
  } finally {
    context.active.delete(activeKey);
  }
}

/** The declared type of a bit-field, or null when it cannot have bits. */
function bitFieldUnit({ underlying }, types, context) {
  // A plain unit costs no more than the unknown it replaces: 2100 bit-fields took
  // the names of a structure behind them.
  const { work } = context;
  const unit = renderTypeIndex(underlying, types, 1, context);
  if (context.exhaustedReason != null) return null;
  if (underlying < 0x1000 || (types.get(underlying)?.kind === 'enum' && types.get(underlying).underlying < 0x1000)) context.work = work;
  return (unit.class === 'integer' || unit.class === 'boolean') && unit.widthBits > 0 ? unit : null;
}

function describeBitField({ bitSize, bitOffset }, unit, context) {
  const name = context.admitName([unit.name, ` : ${bitSize}`]);
  return name == null ? unknownTypeDescriptor()
    : { name, sizeBytes: unit.widthBits / 8, class: 'bit-field', bitOffset, bitSize, complete: unit.complete };
}

/**
 * REG-PDB-BIT-FIELD: `unsigned b : 5;` at bit 3 was an `unknown` at the offset of
 * its storage unit. A field that leaves the unit is refused: on its own the record
 * cannot be told from a broken one. placeBitFields() has the structure to ask.
 */
function renderBitField(record, types, context) {
  const unit = bitFieldUnit(record, types, context);
  return unit && record.bitSize > 0 && record.bitOffset + record.bitSize <= unit.widthBits
    ? describeBitField(record, unit, context) : unknownTypeDescriptor();
}

/** LF_BITFIELD has one byte for the position and one for the width. */
const BIT_FIELD_RANGE = 256;
const MAX_BIT_CANDIDATES = 8;

/**
 * REG-PDB-BIT-POSITION: where the bit-fields of a structure are. `shown` has the
 * rendered `type` of each of `members`, and one with bits gets
 *
 *   bits: { startBit, bitSize, firstByte, byteLength, unitBits }
 *
 * counted from the start of the structure. `unitBits` is the width of the declared
 * type, which says nothing about the bytes the field occupies: with
 * -mno-ms-bitfields clang packs `unsigned a:28, b:7;` without regard to it and
 * writes b as bit 28 of an unsigned at offset 0. Such a field is accepted when it
 * ends inside the structure.
 *
 * Position and width are stored modulo 256. Six packed 60-bit fields have the sixth
 * at bit 300, and the record says 44: every position that fits is a candidate. A
 * member cannot reach the next one if they are in order. If they are not, there is a
 * union without a name, a field behind bit 255 or a broken record, and any place up
 * to the end of the structure may be meant. A field inside its unit is still exact
 * then, as cl writes them: `bits` alone says that the position is not proven.
 *
 * Even members in order may be the arms of a union without a name: `union { struct {
 * u64 a:20, :64, :64, :64, :64; unsigned b:20; }; struct { u64 :64; int z; }; }` has b
 * at bit 276 and is written as bit 20, before z. `startBit` is then what the order
 * says, with the reason `member-order`, and a field outside its unit is not exact.
 */
export function placeBitFields(types, record, members, shown, renderContext = null) {
  if (!members.some((member) => types.get(member.typeIndex)?.kind === 'bit-field')) return;
  const context = renderContext ?? createTypeRenderContext();
  const sizeBits = record.sizeBytes * 8;
  if (!Number.isSafeInteger(sizeBits)) return;
  const fields = [];
  let packed = false;
  let broken = false;
  for (const [index, member] of members.entries()) {
    const field = types.get(member.typeIndex);
    if (field?.kind !== 'bit-field') continue;
    const { type: rendered } = shown[index];
    const inUnit = rendered.class === 'bit-field';
    const { work } = context; // paid when the member was rendered
    const unit = inUnit ? null : bitFieldUnit(field, types, context);
    // Without the type of one field the layout of the others is not known either.
    if (context.exhaustedReason != null) return;
    context.work = work;
    const start = member.offset * 8 + field.bitOffset;
    if ((!inUnit && !unit) || !(field.bitSize > 0) || start + field.bitSize > sizeBits) { broken = true; continue; }
    const type = unit ? describeBitField(field, unit, context) : rendered;
    if (context.exhaustedReason != null) return;
    if (unit) packed = true;
    fields.push({ index, type, inUnit, start, bitSize: field.bitSize });
  }
  const { conflict, bounds } = spanMembers(record, members, shown, fields, broken, sizeBits);
  const inOrder = !conflict && record.keyword !== 'union';
  for (const [at, { index, type, inUnit, start, bitSize }] of fields.entries()) {
    const member = shown[index];
    const room = bounds[at] - start - bitSize;
    const positions = (bits) => 1 + Math.max(0, Math.floor(bits / BIT_FIELD_RANGE));
    const count = positions(room);
    const possible = positions(sizeBits - start - bitSize);
    const unitBits = type.sizeBytes * 8;
    if (count === 1) {
      const firstByte = Math.floor(start / 8);
      member.bits = { startBit: start, bitSize, firstByte, byteLength: Math.floor((start + bitSize - 1) / 8) - firstByte + 1, unitBits };
    } else member.bits = { startBit: null, bitSize, unitBits };
    if (possible > 1) {
      // Those the order allows if they are several, else all that fit the structure.
      const listed = count > 1 ? count : possible;
      member.bits.candidates = Array.from({ length: Math.min(listed, MAX_BIT_CANDIDATES) }, (_, k) => start + k * BIT_FIELD_RANGE);
      member.bits.candidateCount = listed;
    }
    const reason = count > 1 ? 'position-modulo-256' : conflict && !inUnit ? 'conflict' : possible > 1 ? 'member-order' : null;
    if (reason) member.bits.reason = reason;
    const open = reason === 'member-order' ? !inUnit : reason && (packed || inOrder);
    member.type = open ? { ...type, complete: false } : type;
  }
}

/**
 * How far each bit-field could reach: to the next member of a structure in order,
 * to the end of any other. A union has no order to break.
 */
function spanMembers(record, members, shown, fields, broken, sizeBits) {
  const union = record.keyword === 'union';
  const starts = new Map(fields.map((field) => [field.index, field]));
  let end = 0;
  let conflict = broken;
  for (const [index, { offset }] of members.entries()) {
    const field = starts.get(index);
    const { type } = shown[index];
    const start = field?.start ?? offset * 8;
    if (!union && start < end) { conflict = true; break; }
    end = start + (field?.bitSize ?? type.widthBits ?? (type.sizeBytes ?? 0) * 8);
  }
  const bounds = [];
  let next = sizeBits; // the first offset behind the one being looked at
  let from = null;
  for (let index = members.length - 1, at = fields.length - 1; !union && !conflict && index >= 0; index -= 1) {
    const { offset } = members[index];
    if (from != null && offset < from) next = Math.min(from * 8, sizeBits);
    from = offset;
    if (at >= 0 && fields[at].index === index) { bounds[at] = next; at -= 1; }
  }
  return { conflict, bounds: bounds.length ? bounds : fields.map(() => sizeBits) };
}

/** The array a type is, with the qualifiers of its LF_MODIFIER records, or null. */
function arrayBehind(types, typeIndex, context, depth = 0) {
  let record = types.get(typeIndex);
  let prefix = '';
  for (; record?.kind === 'modifier'; depth += 1) {
    const { modifiers } = record;
    if (depth >= context.maxDepth || !Number.isSafeInteger(modifiers) || (modifiers & ~MODIFIER_KNOWN_MASK) !== 0) return null;
    prefix += `${modifiers & MODIFIER_CONST ? 'const ' : ''}${modifiers & MODIFIER_VOLATILE ? 'volatile ' : ''}${modifiers & MODIFIER_UNALIGNED ? 'unaligned ' : ''}`;
    record = types.get(record.underlying);
  }
  return record?.kind === 'array' ? { record, prefix, depth } : null;
}

/**
 * REG-PDB-ARRAY: LF_ARRAY has the size of the whole array, so `int x[10]` is 40
 * bytes of a 4-byte type. A bound that does not follow stays `[]`, as in
 * `int tail[][3]`, and the type is not exact.
 *
 * `typedef int Row[4]; const Row x[5];` has a modifier between its arrays. The
 * outer bound is still the first one: `const int[5][4]`.
 */
function renderArray({ record, prefix, depth }, types, context) {
  const open = { name: 'unknown', sizeBytes: record.sizeBytes, class: 'array', dims: [], complete: false };
  const count = (size, unit) => (size > 0 && unit > 0 && size % unit === 0 ? size / unit : null);
  const dims = [];
  let qualifiers = prefix;
  let outer = null;
  let last = record;
  // Free of charge: the walk is as short as a type may be deep, and its cost took
  // 277 names from a structure of 1300 members like `int m[N][2][3]`.
  // REG-PDB-ARRAY-DEPTH (#10294): int[2][3] needs two edges to int.
  // Charge each array and intervening modifier against the same depth.
  for (;;) {
    if (depth >= context.maxDepth) {
      context.addReason(TYPE_RENDER_DEPTH_REASON);
      return open;
    }
    const inner = arrayBehind(types, last.elementType, context, depth + 1);
    if (!inner) break;
    depth = inner.depth;
    dims.push(count(last.sizeBytes, inner.record.sizeBytes));
    qualifiers += inner.prefix;
    outer = last;
    last = inner.record;
  }
  const element = renderTypeIndex(last.elementType, types, depth + 1, context);
  if (context.exhaustedReason != null) return unknownTypeDescriptor();
  dims.push(count(last.sizeBytes, element.widthBits ? element.widthBits / 8 : element.sizeBytes));
  const known = dims.every((dim) => dim != null);
  // REG-PDB-VECTOR: clang writes a vector as an array. Three of 3 floats have 48
  // bytes, since each is padded to 16, and so has `float[4][3]`: both are the same
  // record, which one structure of each shares after the linker. Nothing in it, nor
  // the compilers a PDB lists, says which it was (docs/ENGINE_METADATA.md).
  let padded = 1;
  while (padded < last.sizeBytes) padded *= 2;
  const vectorLength = dims.at(-1);
  const vector = outer != null && vectorLength != null && padded !== last.sizeBytes && outer.sizeBytes > 0
    && outer.sizeBytes % padded === 0 && ['integer', 'float', 'boolean'].includes(element.class);
  const ambiguity = vector && dims.slice(0, -2).every((dim) => dim != null) ? {
    reason: 'padded-vector',
    candidates: [...(known ? [{ dims }] : []),
      { dims: [...dims.slice(0, -2), outer.sizeBytes / padded], vectorLength, vectorBytes: padded }],
  } : null;
  const name = context.admitName([qualifiers, element.name, dims.map((dim) => `[${dim ?? ''}]`).join('')]);
  return name == null ? unknownTypeDescriptor() : {
    name, sizeBytes: record.sizeBytes, class: 'array', dims: known ? dims : [], elementType: `${qualifiers}${element.name}`,
    complete: known && !vector && element.complete, ...(ambiguity && { ambiguity }),
  };
}

/** Definitions of one type table; null when several share the name. */
const definitionsByTypes = new WeakMap();

function indexDefinitions(types) {
  const unique = new Map();
  const named = new Map();
  for (const type of types.values()) {
    if ((type.kind !== 'aggregate' && type.kind !== 'enum') || isDeclaration(type)) continue;
    if (type.uniqueName) unique.set(type.uniqueName, unique.has(type.uniqueName) ? null : type);
    if (type.name) named.set(type.name, named.has(type.name) ? null : type);
  }
  return { unique, named, declared: new Map() };
}

const isDeclaration = (type) => type.forwardReference === true || ((type.properties ?? 0) & CLASS_OPTION_FORWARD_REFERENCE) !== 0;

/**
 * REG-PDB-FORWARD: the one definition a declaration may stand for and whether that
 * is proven, or null. Kept for each declaration, since a name may have 64 KB. A
 * member, pointer or parameter names the declaration `struct Node;`, which has no
 * size, even when the PDB has the definition. A PDB may hold several types of one
 * name, as the MSVC sample does for `<unnamed-tag>`: none of them is used then.
 */
function definitionOf(types, record) {
  if (!types || !isDeclaration(record)) return null;
  if (!definitionsByTypes.has(types)) definitionsByTypes.set(types, indexDefinitions(types));
  const definitions = definitionsByTypes.get(types);
  if (!definitions) return null;
  const { unique, named, declared } = definitions;
  if (!declared.has(record)) {
    const definition = findDefinition(record, unique, named);
    declared.set(record, definition && { definition, proven: provenDefinition(types, record, definition) });
  }
  return declared.get(record);
}

function findDefinition(record, unique, named) {
  const found = record.uniqueName ? unique.get(record.uniqueName)
    : /<unnamed|<anonymous|__unnamed/.test(record.name) ? null : named.get(record.name);
  if (!found || found.kind !== record.kind || found.name !== record.name) return null;
  // `class Node;` may declare a struct, but never a union.
  const same = record.uniqueName ? (found.keyword === 'union') === (record.keyword === 'union')
    : !found.uniqueName && found.keyword === record.keyword;
  return same ? found : null;
}

// Names two files may use for different types. clang 18 writes the same
// `.?AUL@?1??f@@YAHXZ@` for a local type of two static functions f, `<lambda_0>`
// for the first lambda of each file, `?A0x9B872663` for an unnamed namespace in two
// files called v.cpp, `<unnamed-type-v>` for the type of a static v and `$1?tbl@@`
// for a template over a static tbl. cl adds a hash of the file to a local name.
const FILE_LOCAL_NAME = /<unnamed-|<lambda_(?![0-9a-f]{32}>)|@\?(?:\d|[A-P]+@)\?|\?A(?:0x|@@)|\$(?:[1EFGHIJ]\?|M)/;
const FILE_HASH = /`[0-9a-f]{8}$/;
// `struct Outer { struct { int a; } v; }` is no local type: a class has one v.
const UNNAMED_MEMBER_TYPE = /^\.?\?A(?:W4|[TUV])<unnamed-(?:type|enum)-(?!\$S)[^>]*>/;

/**
 * The same for the `_ZTS` names of MinGW: `_ZTS3$_0`, `_ZTSZL1fvE1L`,
 * `_ZTSN12_GLOBAL__N_11HE`. `_ZTS4Zone` has its Z in an identifier, so those are
 * stepped over. What this does not know, such as an expression, counts as local.
 */
function isFileLocalItanium(name) {
  const known = /L[a-z]n?\d+E|[STA][0-9A-Z]*_/y; // literals, substitutions, bounds
  const length = /\d+/y;
  for (let at = 4; at < name.length;) {
    known.lastIndex = length.lastIndex = at;
    if (known.test(name)) { at = known.lastIndex; continue; }
    const digits = length.exec(name)?.[0];
    if (digits) {
      const end = length.lastIndex + Number(digits);
      const identifier = name.slice(length.lastIndex, end);
      if (end > name.length || !/^[A-Za-z_]\w*$/.test(identifier) || identifier.startsWith('_GLOBAL__N_')) return true;
      at = end;
    } else if (/[$ZXL]|U[lt]|D[TtvBOF]/y.test(name.slice(at, at + 2))) return true;
    else at += 1;
  }
  return false;
}

function isFileLocal({ uniqueName, properties = 0 }) {
  if (uniqueName.startsWith('_ZTS')) return (properties & CLASS_OPTION_SCOPED) !== 0 || isFileLocalItanium(uniqueName);
  const name = properties & CLASS_OPTION_NESTED ? uniqueName.replace(UNNAMED_MEMBER_TYPE, '') : uniqueName;
  return !FILE_HASH.test(name) && ((properties & CLASS_OPTION_SCOPED) !== 0 || FILE_LOCAL_NAME.test(name));
}

/**
 * A definition that is whole, and is that of the declaration by the unique name the
 * compiler wrote for this purpose. clang writes none in C, where two files may each
 * have their own `struct Node`, one of them only declared: that size is shown, but
 * the type is not exact. A declaration with a size or members contradicts itself.
 */
function provenDefinition(types, declaration, definition) {
  const { uniqueName, properties = 0 } = declaration;
  if (!uniqueName || isFileLocal(declaration)) return false;
  if (declaration.memberCount || declaration.fieldList || declaration.sizeBytes) return false;
  if (definition.kind === 'enum') return (properties & ~CLASS_OPTIONS_KNOWN_MASK) === 0 && definition.complete === true;
  return declaration.knownProperties !== false && definition.knownProperties !== false && definition.sizeBytes != null
      && completeAggregateFields(definition, types.get(definition.fieldList));
}

/** Renders a TPI type index as a nominal name plus machine facts. */
export function describeTypeIndex(index, types, depth = 0, maxDepth = DEBUG_DEFAULT_BUDGET.maxDepth) {
  const context = createTypeRenderContext({ maxDepth });
  const startDepth = Number.isSafeInteger(depth) && depth >= 0 ? depth : 0;
  return renderTypeIndex(index, types, startDepth, context);
}

function typeRenderOutcome(context) {
  if (context.reasons.size === 0) return null;
  const reasons = [...context.reasons];
  const budgetExhausted = context.exhaustedReason != null;
  const incompleteReason = budgetExhausted
    ? 'pdb-type-render-budget'
    : reasons.includes(TYPE_RENDER_CYCLE_REASON)
      ? 'pdb-type-cycle'
      : reasons.includes(TYPE_RENDER_DEPTH_REASON)
        ? 'pdb-type-depth-limit'
        : 'pdb-type-render-incomplete';
  const diagnostic = 'PDB type rendering incomplete: ' + reasons.join(', ')
    + ' (work ' + context.work + '/' + context.maxTypeWork
    + ', output ' + context.outputChars + '/' + context.maxTypeOutputChars + ' chars)';
  return Object.freeze({
    incompleteReason,
    diagnostic,
    budgetExhausted,
    reasons: Object.freeze(reasons),
    work: context.work,
    maxWork: context.maxTypeWork,
    outputChars: context.outputChars,
    maxOutputChars: context.maxTypeOutputChars,
  });
}

function typeRenderStatus(result, outcome) {
  return createAnalysisStatus({
    snapshotId: result?.status?.snapshotId ?? 'snapshot-unbound',
    analyzerId: result?.providerId ?? PDB_PROVIDER_ID,
    analyzerVersion: result?.providerVersion ?? PDB_PROVIDER_VERSION,
    completeness: outcome.budgetExhausted ? 'truncated' : 'partial',
    stopReason: outcome.budgetExhausted ? 'budget-exhausted' : 'evidence-missing',
  });
}

function attachTypeRenderOutcome(value, result, context) {
  const outcome = typeRenderOutcome(context);
  if (!outcome) return value;
  if (result?.parsed && !Object.isFrozen(result.parsed)) result.parsed.typeRender = outcome;
  const status = typeRenderStatus(result, outcome);
  if (Array.isArray(value)) {
    Object.defineProperties(value, {
      incompleteReason: { value: outcome.incompleteReason, enumerable: false },
      diagnostics: { value: Object.freeze([outcome.diagnostic]), enumerable: false },
      status: { value: status, enumerable: false },
      typeRender: { value: outcome, enumerable: false },
    });
    return value;
  }
  return Object.freeze({
    ...value,
    incompleteReason: outcome.incompleteReason,
    diagnostics: Object.freeze([outcome.diagnostic]),
    status,
    typeRender: outcome,
  });
}

const UINT64_MAX = (1n << 64n) - 1n;

function canonicalImageBase(value) {
  // BinaryImage exposes PE ImageBase as bigint. Do not coerce strings or
  // objects here: this value becomes address authority, so malformed caller
  // input must fail closed rather than manufacture an absolute VA (#4219).
  return typeof value === 'bigint' && value >= 0n && value <= UINT64_MAX ? value : null;
}

function expectedCodeViewIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const guid = value.guid;
  const age = value.age;
  if (typeof guid !== 'string') return null;
  const normalizedGuid = guid.trim().toUpperCase();
  if (!/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(normalizedGuid)) return null;
  if (typeof age !== 'number' || !Number.isSafeInteger(age) || age < 0 || age > 0xffffffff) return null;
  return `${normalizedGuid}/${age}`;
}

export class PdbDebugInfoProvider extends DebugInfoProvider {
  constructor() {
    super({ id: PDB_PROVIDER_ID, version: PDB_PROVIDER_VERSION, ecosystem: 'pdb' });
  }

  /**
   * `image.pdbBytes` is the PDB file; `image.identity.codeView` is the RSDS
   * record from the PE debug directory: `{ guid, age, path }`.
   */
  probe(image, { budget = DEBUG_DEFAULT_BUDGET, signal = null } = {}) {
    const status = (completeness, stopReason) => createAnalysisStatus({
      snapshotId: image?.snapshotId ?? 'snapshot-unbound',
      analyzerId: PDB_PROVIDER_ID,
      analyzerVersion: PDB_PROVIDER_VERSION,
      completeness,
      stopReason,
    });

    if (signal?.aborted) {
      return createDebugProviderResult({
        ecosystem: 'pdb',
        identity: { verdict: 'unsupported', providerId: this.id, providerVersion: this.version, method: 'cancelled' },
        status: status('partial', 'cancelled'),
      });
    }

    const expectedCodeView = image?.identity?.codeView ?? null;
    const pdbBytes = bytesOf(image?.pdbBytes);
    const diagnostics = [];
    const resolvedBudget = resolveDebugBudget(budget);
    const byteBudget = createPdbByteBudget(resolvedBudget.maxBytesScanned);
    const recordBudget = createPdbRecordBudget(resolvedBudget.maxRecords);

    if (!pdbBytes) {
      return createDebugProviderResult({
        ecosystem: 'pdb',
        identity: {
          verdict: 'companion-missing',
          providerId: this.id, providerVersion: this.version,
          method: 'codeview-guid-age',
          expected: expectedCodeViewIdentity(expectedCodeView),
          observed: null,
          detail: expectedCodeView?.path
            ? `the binary references a PDB but its bytes were not supplied`
            : 'no PDB was supplied',
        },
        status: status('unsupported', 'dependency-missing'),
      });
    }

    const msf = parseMsf(pdbBytes, byteBudget);
    diagnostics.push(...msf.diagnostics);
    if (!msf.complete || msf.streams.length < 4) {
      const budgetExhausted = byteBudget.exhausted;
      const detail = budgetExhausted
        ? `PDB byte budget exhausted while reading ${byteBudget.stopContext ?? 'the MSF container'}`
        : 'the PDB container could not be read';
      if (budgetExhausted && !diagnostics.includes(detail)) diagnostics.push(detail);
      return createDebugProviderResult({
        ecosystem: 'pdb',
        identity: {
          verdict: budgetExhausted ? 'identity-unavailable' : 'unsupported',
          providerId: this.id, providerVersion: this.version,
          method: 'codeview-guid-age', detail,
        },
        diagnostics,
        status: budgetExhausted ? status('truncated', 'budget-exhausted') : status('unsupported', 'unsupported-input'),
      });
    }

    const info = parsePdbInfoStream(msf.streams[1].read());
    const observed = info ? `${info.guid}/${info.age}` : null;
    const expected = expectedCodeViewIdentity(expectedCodeView);

    let verdict;
    let detail = null;
    if (expected == null || observed == null) {
      verdict = 'identity-unavailable';
      detail = expected == null
        ? (expectedCodeView == null
          ? 'the binary carries no CodeView debug directory entry'
          : 'the binary CodeView GUID/age is malformed')
        : 'the PDB has no info stream';
    } else if (expected === observed) {
      verdict = 'matched-authoritative';
    } else {
      verdict = 'identity-mismatch';
      detail = 'PDB GUID/age does not match the binary CodeView record';
    }

    const dbiBytes = msf.streams[3]?.read();
    const dbi = parseDbiHeader(dbiBytes);
    const symbolStream = dbi && dbi.symRecordStreamIndex < msf.streams.length
      ? msf.streams[dbi.symRecordStreamIndex].read()
      : null;
    const symbols = parseSymbolRecordsWithBudget(symbolStream, recordBudget, 'global symbol stream');
    // The DBI header is part of the identity/authority boundary: matching
    // CodeView and Info Stream data must not launder symbols from a missing or
    // truncated DBI into authoritative evidence (#6042).
    if (verdict === 'matched-authoritative' && dbi == null) {
      verdict = 'identity-unavailable';
      detail = 'PDB DBI header is missing or truncated';
      symbols.complete = false;
      diagnostics.push(detail);
    } else if (info && dbi && dbi.age !== info.age) {
      // The DBI stream header repeats the PDB Info stream age. An internally
      // inconsistent PDB must not stay authoritative: the DBI picks the
      // symbol/module/section-header streams the readers trust (#6042).
      diagnostics.push(`PDB DBI stream age ${dbi.age} does not match the info stream age ${info.age}`);
      symbols.complete = false;
      if (verdict === 'matched-authoritative') {
        verdict = 'identity-mismatch';
        detail = 'PDB DBI stream age is inconsistent with the info stream age';
      }
    }

    // Procedure symbols live in the per-module streams. Each module stream
    // begins with a 4-byte signature before its symbol records.
    const moduleInfo = parseModuleInfo(dbiBytes, dbi);
    const modules = moduleInfo.modules;
    if (!moduleInfo.complete) {
      symbols.complete = false;
      diagnostics.push('DBI module substream is malformed: the module list is incomplete');
    }
    for (const module of modules) {
      if (signal?.aborted) {
        return createDebugProviderResult({
          ecosystem: 'pdb',
          identity: { verdict: 'unsupported', providerId: this.id, providerVersion: this.version, method: 'cancelled' },
          status: status('partial', 'cancelled'),
        });
      }
      const declaredSize = module.symbolByteSize;
      if (module.streamIndex === 0xffff) {
        // A nil ModuleSymStream is valid for modules with no private symbols
        // (declaredSize === 0 or 4-byte signature only); any other declared
        // size is malformed or missing evidence.
        if (declaredSize !== 0 && declaredSize !== 4) symbols.complete = false;
        continue;
      }
      if (declaredSize < 4) {
        symbols.complete = false;
        continue;
      }
      if (module.streamIndex >= msf.streams.length) {
        symbols.complete = false;
        continue;
      }
      const moduleBytes = msf.streams[module.streamIndex].read();
      if (!moduleBytes) {
        symbols.complete = false;
        continue;
      }
      if (declaredSize > moduleBytes.length) {
        symbols.complete = false;
        continue;
      }
      // The module stream is [4-byte signature][symbols][C11][C13]... with the
      // symbol range exactly [4, SymByteSize): SymByteSize == 4 is the valid
      // boundary meaning zero symbol bytes, not a cue to scan line info as
      // symbol records (#5276).
      const moduleSymbols = parseSymbolRecordsWithBudget(
        moduleBytes.subarray(4, declaredSize),
        recordBudget,
        `module symbol stream ${module.streamIndex}`,
      );
      symbols.complete = symbols.complete && moduleSymbols.complete;
      for (const symbol of moduleSymbols.symbols) {
        if (symbol.kind !== 'procedure') continue;
        symbols.symbols.push({ ...symbol, recordOffset: `${module.streamIndex}:${symbol.recordOffset}` });
      }
      for (const kind of moduleSymbols.unmodelled) symbols.unmodelled.add(kind);
    }

    if (signal?.aborted) {
      return createDebugProviderResult({
        ecosystem: 'pdb',
        identity: { verdict: 'unsupported', providerId: this.id, providerVersion: this.version, method: 'cancelled' },
        status: status('partial', 'cancelled'),
      });
    }
    const tpi = parseTpiStreamWithBudget(msf.streams[2]?.read(), recordBudget, 'TPI stream', signal);
    if (signal?.aborted) {
      return createDebugProviderResult({
        ecosystem: 'pdb',
        identity: { verdict: 'unsupported', providerId: this.id, providerVersion: this.version, method: 'cancelled' },
        status: status('partial', 'cancelled'),
      });
    }
    const sectionHeaderStream = parseSectionHeaderStream(findSectionHeaderStream(msf, dbi, dbiBytes));
    const sectionHeaders = sectionHeaderStream.headers;
    const imageBase = canonicalImageBase(image?.imageBase);

    if (byteBudget.exhausted) {
      const budgetDetail = `PDB byte budget exhausted while reading ${byteBudget.stopContext ?? 'PDB data'}`;
      if (!diagnostics.includes(budgetDetail)) diagnostics.push(budgetDetail);
      verdict = 'identity-unavailable';
      detail = budgetDetail;
      symbols.complete = false;
      tpi.complete = false;
    }

    if (recordBudget.exhausted) {
      const budgetDetail = `PDB record budget exhausted while reading ${recordBudget.stopContext ?? 'PDB records'}`;
      if (!diagnostics.includes(budgetDetail)) diagnostics.push(budgetDetail);
      symbols.complete = false;
      tpi.complete = false;
    }

    if (symbols.unmodelled.size) {
      diagnostics.push(`unmodelled CodeView symbol kinds: ${[...symbols.unmodelled].map((kind) => `0x${kind.toString(16)}`).slice(0, 8).join(', ')}`);
    }
    if (tpi.unmodelled.size) {
      diagnostics.push(`unmodelled TPI leaf kinds: ${[...tpi.unmodelled].map((leaf) => `0x${leaf.toString(16)}`).slice(0, 8).join(', ')}`);
    }
    if (tpi.fieldListIssues.size) {
      diagnostics.push(`LF_FIELDLIST evidence incomplete: ${[...tpi.fieldListIssues].map(([reason, count]) => `${reason} (${count})`).join(', ')}`);
    }
    if (!sectionHeaders.length) diagnostics.push('no section header stream: symbol addresses stay unresolved');
    if (!sectionHeaderStream.complete && sectionHeaderStream.trailingBytes > 0) {
      diagnostics.push(`section header stream is truncated: ${sectionHeaderStream.trailingBytes} trailing bytes`);
    }
    if (imageBase == null) diagnostics.push('PE image base unavailable or invalid: PDB symbol addresses stay unresolved');

    const result = createDebugProviderResult({
      ecosystem: 'pdb',
      identity: {
        verdict,
        providerId: this.id,
        providerVersion: this.version,
        expected,
        observed,
        method: 'codeview-guid-age',
        detail,
      },
      sections: ['pdb-info', 'dbi', 'tpi', 'symbol-records'],
      counts: { streams: msf.streams.length, symbols: symbols.symbols.length, types: tpi.types.size, modules: modules.length },
      diagnostics,
      status: byteBudget.exhausted || recordBudget.exhausted
        ? status('truncated', 'budget-exhausted')
        : symbols.complete && tpi.complete && diagnostics.length === 0
          ? status('complete', null)
          : status('partial', 'evidence-missing'),
    });
    return Object.freeze({
      ...result,
      parsed: {
        info,
        dbi,
        symbols,
        tpi,
        sectionHeaders,
        imageBase,
        maxRecords: resolvedBudget.maxRecords,
        maxDepth: resolvedBudget.maxDepth,
        maxTypeWork: resolvedBudget.maxTypeWork,
        maxTypeOutputChars: resolvedBudget.maxTypeOutputChars,
      },
    });
  }

  symbols(result, { cursor = null, pageSize = DEBUG_DEFAULT_PAGE_SIZE } = {}) {
    const parsed = result.parsed;
    if (!parsed) return createDebugPage({ records: [] });
    const headers = parsed.sectionHeaders;
    const ordered = parsed.symbols.symbols;
    return page(ordered, cursor, pageSize, (symbol) => {
      // Segment indices are one-based. An absolute address needs both the
      // PDB section-header RVA and the PE image base; either authority missing
      // leaves the record unresolved rather than publishing an RVA as a VA
      // (#4219). The CodeView offset must also stay inside the section's
      // virtual extent, otherwise it is corrupt evidence (#5678).
      const header = headers[symbol.segment - 1] ?? null;
      const extent = sectionVirtualExtent(header);
      // A procedure whose declared size runs past the section extent is
      // corrupt evidence too: the start may be in bounds, but the span it
      // claims is not backed by that section (#5678).
      const inBounds = symbol.offsetInSegment < extent
        && (symbol.sizeBytes == null || symbol.offsetInSegment + symbol.sizeBytes <= extent);
      const rva = header && inBounds
        ? BigInt(header.virtualAddress) + BigInt(symbol.offsetInSegment)
        : null;
      const absoluteAddress = rva != null && parsed.imageBase != null
        ? parsed.imageBase + rva
        : null;
      const address = absoluteAddress != null && absoluteAddress <= UINT64_MAX
        ? `0x${absoluteAddress.toString(16)}`
        : null;
      return createDebugRecord({
        kind: 'symbol',
        entityId: `pdb_sym_${symbol.recordOffset}`,
        name: symbol.name,
        address,
        sizeBytes: symbol.sizeBytes,
        descriptor: {
          isFunction: symbol.isFunction === true,
          segment: symbol.segment,
          offsetInSegment: symbol.offsetInSegment,
          complete: address != null,
        },
        providerId: result.providerId,
        providerVersion: result.providerVersion,
        buildIdentity: result.identity.observed,
        evidenceIds: [`pdb:sym:${symbol.recordOffset}`],
      });
    });
  }

  types(result, { cursor = null, pageSize = DEBUG_DEFAULT_PAGE_SIZE } = {}) {
    const parsed = result.parsed;
    if (!parsed) return createDebugPage({ records: [] });
    const renderContext = createTypeRenderContext({
      maxDepth: parsed.maxDepth ?? DEBUG_DEFAULT_BUDGET.maxDepth,
      maxTypeWork: parsed.maxTypeWork ?? DEBUG_DEFAULT_BUDGET.maxTypeWork,
      maxTypeOutputChars: parsed.maxTypeOutputChars ?? DEBUG_DEFAULT_BUDGET.maxTypeOutputChars,
    });
    // Procedures carry the type index that names a function's signature; that
    // is the record the type graph can actually use.
    const typed = typedSymbolsForPdb(parsed);
    const typePage = page(typed, cursor, pageSize, (symbol) => {
      const described = renderTypeIndex(symbol.typeIndex, parsed.tpi.types, 0, renderContext);
      return createDebugRecord({
        kind: 'type',
        entityId: 'pdb_sym_' + symbol.recordOffset,
        name: symbol.name,
        descriptor: {
          layer: 'nominal',
          claim: { name: described.name, aliases: [] },
          machine: described.widthBits == null ? null : { widthBits: described.widthBits, class: described.class },
          complete: described.complete,
        },
        providerId: result.providerId,
        providerVersion: result.providerVersion,
        buildIdentity: result.identity.observed,
        evidenceIds: ['pdb:type:' + symbol.typeIndex],
      });
    });
    return attachTypeRenderOutcome(typePage, result, renderContext);
  }

  /** Aggregate layouts, for the structural type layer. */
  aggregates(result) {
    const parsed = result.parsed;
    if (!parsed) return [];
    const renderContext = createTypeRenderContext({
      maxDepth: parsed.maxDepth ?? DEBUG_DEFAULT_BUDGET.maxDepth,
      maxTypeWork: parsed.maxTypeWork ?? DEBUG_DEFAULT_BUDGET.maxTypeWork,
      maxTypeOutputChars: parsed.maxTypeOutputChars ?? DEBUG_DEFAULT_BUDGET.maxTypeOutputChars,
    });
    const whole = [];
    for (const [index, record] of parsed.tpi.types) {
      if (record.kind !== 'aggregate' || record.forwardReference || !record.fieldList) continue;
      const fields = parsed.tpi.types.get(record.fieldList);
      if (completeAggregateFields(record, fields)) whole.push({ index, record, fields, layout: null });
    }
    const describe = ({ index, record, fields }) => {
      const segments = [...fieldListSegments(parsed.tpi.types, fields)];
      const listed = segments.flatMap((segment) => segment.members);
      const members = listed.map((member) => ({
        name: member.name,
        offset: member.offset,
        type: renderTypeIndex(member.typeIndex, parsed.tpi.types, 0, renderContext),
      }));
      placeBitFields(parsed.tpi.types, record, listed, members, renderContext);
      return {
        typeIndex: index,
        name: record.name,
        sizeBytes: record.sizeBytes,
        members,
        // Not part of the object: they have a type but no offset.
        staticMembers: segments.flatMap((segment) => segment.statics.map((member) => ({
          name: member.name,
          type: renderTypeIndex(member.typeIndex, parsed.tpi.types, 0, renderContext),
        }))),
        // Parts of the object that are not members of its own.
        bases: segments.flatMap((segment) => segment.bases.map(({ typeIndex, offset }) => ({
          offset, type: renderTypeIndex(typeIndex, parsed.tpi.types, 0, renderContext),
        }))),
        virtualBases: segments.flatMap((segment) => segment.virtualBases.map(({ typeIndex, ...rest }) => ({
          ...rest, type: renderTypeIndex(typeIndex, parsed.tpi.types, 0, renderContext),
        }))),
        hasVtablePointer: segments.some((segment) => segment.vtablePointer),
      };
    };
    // REG-PDB-LF-INDEX: the kinds that could be read earlier come first, or one
    // `Wide` of 4096 ints takes the type budget and `Small` after it gets three
    // `unknown` types; so did 4200 small classes before `struct Late`. The copies
    // of split types are limited too: 2000 types can share one chain of 20000
    // records. One that does not fit costs only itself.
    const passes = [[], [], [], []];
    for (const entry of whole) {
      const { fields } = entry;
      const direct = fieldListCount(fields, 'declared') === fieldListCount(fields, 'direct');
      passes[!direct ? 3 : fields.continuation ? 2 : fields.statics.length ? 1 : 0].push(entry);
    }
    let copies = parsed.maxRecords ?? DEBUG_DEFAULT_BUDGET.maxRecords;
    // REG-PDB-SHARED-COPIES (#10294): a single unsplit field list can
    // back thousands of classes. Its first layout is bounded by the input;
    // charge subsequent copies even after the type renderer runs out of work.
    const copied = new Set();
    const skipped = new Set();
    for (const entry of passes.flat()) {
      const { fields } = entry;
      if (fields.continuation || copied.has(fields)) {
        const cost = fieldListCount(fields, 'direct') + fieldListCount(fields, 'inherited') + 1 + (fields.continuation?.records ?? 0);
        if (cost > copies) {
          skipped.add(fields.continuation ? SPLIT_FIELD_LIST_REASON : 'shared-field-list-budget');
          continue;
        }
        copies -= cost;
      } else {
        copied.add(fields);
      }
      entry.layout = describe(entry);
    }
    for (const reason of skipped) renderContext.exhaust(reason);
    const out = whole.filter((entry) => entry.layout).map((entry) => entry.layout);
    return attachTypeRenderOutcome(out, result, renderContext);
  }
}

/**
 * The section header stream index lives after the DBI's variable-size
 * substreams, in the optional debug header. Walking there needs the substream
 * sizes, which is why the DBI header is parsed first.
 */
function findSectionHeaderStream(msf, dbi, dbiBytes) {
  if (!dbi || !dbiBytes) return null;
  const view = new DataView(dbiBytes.buffer, dbiBytes.byteOffset, dbiBytes.byteLength);
  const precedingSubstreamSizes = [
    dbi.moduleSubstreamSize,
    dbi.sectionContributionSize,
    dbi.sectionMapSize,
    dbi.sourceInfoSize,
    dbi.typeServerMapSize,
    dbi.ecSubstreamSize,
  ];
  // These fields are signed in the DBI header. Reject malformed sizes before
  // summing them: a negative component could move the optional header into
  // earlier bytes and make unrelated data look like stream-index authority.
  if (precedingSubstreamSizes.some((size) =>
    !Number.isSafeInteger(size) || size < 0)) return null;
  const optionalHeaderOffset = DBI_HEADER_SIZE
    + dbi.moduleSubstreamSize
    + dbi.sectionContributionSize
    + dbi.sectionMapSize
    + dbi.sourceInfoSize
    + dbi.typeServerMapSize
    + dbi.ecSubstreamSize;
  if (!Number.isSafeInteger(optionalHeaderOffset)
    || optionalHeaderOffset < DBI_HEADER_SIZE
    || optionalHeaderOffset > dbiBytes.length) return null;
  const optionalDbgHeaderSize = Number(dbi.optionalDbgHeaderSize);
  if (!Number.isSafeInteger(optionalDbgHeaderSize) || optionalDbgHeaderSize < 0) return null;
  const optionalHeaderEnd = optionalHeaderOffset + optionalDbgHeaderSize;
  if (!Number.isSafeInteger(optionalHeaderEnd)
    || optionalHeaderEnd > dbiBytes.length) return null;
  // The optional debug header is an array of stream indices; index 5 is the
  // original section header stream. Reading it requires the DBI header to
  // actually declare that entry: beyond the declared extent the bytes belong
  // to other substreams and must never mint section mapping authority (#5822).
  if (optionalDbgHeaderSize < (5 + 1) * 2) return null;
  const entryOffset = optionalHeaderOffset + 5 * 2;
  if (entryOffset + 2 > dbiBytes.length) return null;
  const streamIndex = view.getUint16(entryOffset, true);
  if (streamIndex === 0xffff || streamIndex >= msf.streams.length) return null;
  return msf.streams[streamIndex].read();
}

const pdbTypedSymbolsCache = new WeakMap();

function typedSymbolsForPdb(parsed) {
  const symbols = parsed.symbols.symbols;
  const cached = pdbTypedSymbolsCache.get(parsed);
  if (cached && cached.symbolsRef === symbols && cached.count === symbols.length) {
    return cached.typed;
  }
  const typed = symbols.filter((symbol) => symbol.kind === 'procedure' && symbol.typeIndex);
  pdbTypedSymbolsCache.set(parsed, { symbolsRef: symbols, count: symbols.length, typed });
  return typed;
}
