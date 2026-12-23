/**
 * SDK Batch Compiler: compiles mixed C headers (.h/.hpp), Apple .tbd stubs,
 * Swift .swiftinterface files, and OSS JSON / GDT-exported type manifests
 * (or .zip archives) into compressed TIL1 packs with dependency-ordered compilation,
 * Tarjan SCC cycle handling, pre-inflation Zip Bomb/symlink/traversal defense,
 * and multi-chunk local TID rebasing to TIL_NS.PACK_MIN (0x1000).
 * Spec: hex_ida_beyond_ida_design.md §18.3
 * INV-005: ZERO imports from js/targets/architecture/.
 */

import {
  TIL_PRIM,
  TIL_PRIM_BITS,
  TIL_TYPE_INVALID,
  TIL_NS,
  HEX_KIND,
  HEX_SCALAR_AUX,
  TYPE_QUAL,
  CALL_CONV,
  SIG_FLAG,
  makeHexTypeId,
} from './til-lite-data.js';
import { compileTil1, validateTil1Buffer } from './til-binary-compiler.js';
import { preprocessC11Header, parseLocalTypesHeader, compileParsedHeaderToIr } from './c11-header-parser.js';
import { parseTbd, tbdToSdkIrUnit } from './tbd-parser.js';
import { parseSwiftInterface, swiftInterfaceToSdkIrUnit } from './swiftinterface-parser.js';
import { sha256HexSync } from './til-storage.js';

export const BATCH_SECURITY_LIMITS = Object.freeze({
  MAX_FILES: 4096,
  MAX_SINGLE_FILE_BYTES: 16 * 1024 * 1024,
  MAX_TOTAL_BYTES: 128 * 1024 * 1024,
  MAX_ZIP_RATIO: 100,
  ZIP_BOMB_MIN_BYTES: 1 * 1024 * 1024,
  MAX_INCLUDE_DEPTH: 32,
  MAX_TYPES_PER_PACK: 2560,
  MAX_ENTRIES_PER_PACK: 65535,
});

let cachedFflate = null;
async function getFflate(injected) {
  if (injected) return injected;
  if (!cachedFflate) {
    cachedFflate = await import('../../../vendor/fflate.js');
  }
  return cachedFflate;
}

/**
 * Validates a relative SDK file path against path traversal, absolute paths,
 * Windows drive letters, and NUL/control characters (§18.3).
 */
export function validateSdkFilePath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, error: 'Empty file path' };
  }
  if (/[\x00-\x1f\x7f]/.test(filePath)) {
    return { ok: false, error: `Control or NUL character in path '${filePath}'` };
  }
  const normalized = filePath.replace(/\\/g, '/');
  if (normalized.startsWith('/')) {
    return { ok: false, error: `Absolute path rejected: '${filePath}'` };
  }
  if (/^[A-Za-z]:/.test(normalized)) {
    return { ok: false, error: `Windows drive letter path rejected: '${filePath}'` };
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      return { ok: false, error: `Path traversal '..' rejected: '${filePath}'` };
    }
  }
  return { ok: true, normalized };
}

/**
 * Scans the ZIP Central Directory before decompression to reject Unix symlinks (S_IFLNK = 0120000).
 */
export function assertNoZipSymlinks(bytes) {
  const len = bytes.byteLength;
  if (len < 22) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // Locate End of Central Directory (PK\x05\x06)
  const searchStart = Math.max(0, len - 65557);
  let eocdOff = -1;
  for (let i = len - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff === -1) return;

  const cdSize = view.getUint32(eocdOff + 12, true);
  const cdOff = view.getUint32(eocdOff + 16, true);
  if (cdOff >= len || cdOff + cdSize > len) return;

  const decoder = new TextDecoder('utf-8');
  let pos = cdOff;
  const end = cdOff + cdSize;
  while (pos + 46 <= end) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const externalAttr = view.getUint32(pos + 38, true);
    const unixMode = (externalAttr >>> 16) & 0xFFFF;
    if ((unixMode & 0xF000) === 0xA000) {
      const name = pos + 46 + nameLen <= len
        ? decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen))
        : '<unknown>';
      throw new Error(`Security violation in ZIP: symlink (S_IFLNK) rejected for '${name}'`);
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
}

// ---------------------------------------------------------------------------
// OSS JSON / Ghidra GDT-exported manifest -> SdkIrUnit
// ---------------------------------------------------------------------------
const SIMPLE_TYPE_MAP = new Map([
  ['void', TIL_PRIM.VOID],
  ['bool', TIL_PRIM.BOOL],
  ['_Bool', TIL_PRIM.BOOL],
  ['BOOL', TIL_PRIM.BOOL],
  ['char', TIL_PRIM.I8],
  ['signed char', TIL_PRIM.I8],
  ['unsigned char', TIL_PRIM.U8],
  ['int8_t', TIL_PRIM.I8],
  ['uint8_t', TIL_PRIM.U8],
  ['short', TIL_PRIM.I16],
  ['short int', TIL_PRIM.I16],
  ['signed short', TIL_PRIM.I16],
  ['signed short int', TIL_PRIM.I16],
  ['unsigned short', TIL_PRIM.U16],
  ['unsigned short int', TIL_PRIM.U16],
  ['int16_t', TIL_PRIM.I16],
  ['uint16_t', TIL_PRIM.U16],
  ['int', TIL_PRIM.I32],
  ['signed', TIL_PRIM.I32],
  ['signed int', TIL_PRIM.I32],
  ['int32_t', TIL_PRIM.I32],
  ['uint32_t', TIL_PRIM.U32],
  ['unsigned', TIL_PRIM.U32],
  ['unsigned int', TIL_PRIM.U32],
  ['long', TIL_PRIM.I64],
  ['long int', TIL_PRIM.I64],
  ['signed long', TIL_PRIM.I64],
  ['signed long int', TIL_PRIM.I64],
  ['unsigned long', TIL_PRIM.U64],
  ['unsigned long int', TIL_PRIM.U64],
  ['long long', TIL_PRIM.I64],
  ['long long int', TIL_PRIM.I64],
  ['signed long long', TIL_PRIM.I64],
  ['signed long long int', TIL_PRIM.I64],
  ['unsigned long long', TIL_PRIM.U64],
  ['unsigned long long int', TIL_PRIM.U64],
  ['int64_t', TIL_PRIM.I64],
  ['uint64_t', TIL_PRIM.U64],
  ['size_t', TIL_PRIM.U64],
  ['ssize_t', TIL_PRIM.I64],
  ['uintptr_t', TIL_PRIM.U64],
  ['intptr_t', TIL_PRIM.I64],
  ['ptrdiff_t', TIL_PRIM.I64],
  ['float', TIL_PRIM.F32],
  ['double', TIL_PRIM.F64],
  ['long double', TIL_PRIM.F64],
  ['id', TIL_PRIM.OBJC_ID],
  ['SEL', TIL_PRIM.OBJC_SEL],
]);

function parseTypeStringToHex(typeStr, typeNameToTid, typeNameToMeta = null) {
  if (typeof typeStr === 'number') return typeStr >>> 0;
  let s = String(typeStr || 'void').trim();
  let isConst = false;
  if (s.startsWith('const ')) {
    isConst = true;
    s = s.slice(6).trim();
  }
  let ptrDepth = 0;
  while (s.endsWith('*')) {
    ptrDepth++;
    s = s.slice(0, -1).trim();
  }
  if (s.startsWith('const ')) {
    isConst = true;
    s = s.slice(6).trim();
  }
  const explicitEnum = /^enum\s+/.test(s);
  s = s.replace(/^(?:struct|union|enum)\s+/, '').trim();
  if (SIMPLE_TYPE_MAP.has(s)) {
    return makeHexTypeId({ baseTilId: SIMPLE_TYPE_MAP.get(s), ptrDepth, isConst });
  }
  if (typeNameToTid.has(s)) {
    const meta = typeNameToMeta ? typeNameToMeta.get(s) : null;
    const kindTag = meta ? meta.kind : (explicitEnum ? HEX_KIND.SCALAR : HEX_KIND.STRUCT);
    const auxMeta = meta?.auxMeta ?? 0;
    return makeHexTypeId({ baseTilId: typeNameToTid.get(s), ptrDepth, isConst: isConst || meta?.isConst, kindTag, auxMeta });
  }
  return makeHexTypeId({ baseTilId: TIL_PRIM.VOID, ptrDepth, isConst });
}

// #9993: JSON exporters encode out-of-range enum integers as text.
// Crossing Number first loses the low bits before the TIL1 BigInt writer.
// Regression: deep-audit-r2-track-04.test.mjs, GDT integer round trip.
function gdtInteger(value) {
  if (typeof value !== 'string') return value ?? 0;
  const text = value.trim();
  if (!/^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(text)) return value;
  const exact = BigInt(text.replace(/^[+-]/, '')) * (text.startsWith('-') ? -1n : 1n);
  return Number.isSafeInteger(Number(exact)) ? Number(exact) : exact;
}

const arrayOrEmpty = value => Array.isArray(value) ? value : [];
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function gdtJsonToSdkIrUnit(jsonInput, { moduleName = 'oss-gdt', baseTid = TIL_NS.PACK_MIN } = {}) {
  const doc = typeof jsonInput === 'string' ? JSON.parse(jsonInput) : jsonInput;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new TypeError('sdk-batch-compiler: GDT JSON input must be a non-null object');
  }
  let nextTid = baseTid;
  const allocateTid = () => {
    if (!Number.isInteger(nextTid) || nextTid < 1 || nextTid >= TIL_TYPE_INVALID) {
      throw new RangeError('GDT pre-chunk type IDs must fit below the invalid TID sentinel');
    }
    return nextTid++;
  };
  const typeNameToTid = new Map();
  const typeNameToMeta = new Map();
  const types = [];
  const structLayouts = [];
  const enums = [];

  for (const s of arrayOrEmpty(doc.structs)) {
    if (!isRecord(s) || !s.name) continue;
    const tid = allocateTid();
    typeNameToTid.set(s.name, tid);
    typeNameToMeta.set(s.name, { kind: HEX_KIND.STRUCT, auxMeta: 0 });
    types.push({
      tid,
      name: s.name,
      kind: HEX_KIND.STRUCT,
      bits: (s.size || 0) * 8,
      byteSize: s.size || 0,
      qualifiers: 0,
      pointeeTid: 0,
    });
  }

  for (const e of arrayOrEmpty(doc.enums)) {
    if (!isRecord(e) || !e.name) continue;
    const tid = allocateTid();
    typeNameToTid.set(e.name, tid);
    const auxMeta = e.isBitmask ? HEX_SCALAR_AUX.BITMASK : HEX_SCALAR_AUX.ENUM;
    typeNameToMeta.set(e.name, { kind: HEX_KIND.SCALAR, auxMeta });
    types.push({
      tid,
      name: e.name,
      kind: HEX_KIND.SCALAR,
      bits: Number.isSafeInteger(e.size) && e.size > 0 ? e.size * 8 : 32,
      qualifiers: TYPE_QUAL.SIGNED | (e.isBitmask ? TYPE_QUAL.BITMASK : TYPE_QUAL.ENUM),
      pointeeTid: TIL_PRIM.I32,
    });
    enums.push({
      tid,
      name: e.name,
      isBitmask: Boolean(e.isBitmask),
      items: (Array.isArray(e.items) ? e.items : arrayOrEmpty(e.values)).filter(it => isRecord(it) && it.name).map((it) => ({
        name: it.name,
        value: gdtInteger(it.value),
      })),
    });
  }

  const pendingTypedefs = [];
  for (const td of arrayOrEmpty(doc.typedefs)) {
    if (!isRecord(td) || !td.name || typeNameToTid.has(td.name)) continue;
    const tid = allocateTid();
    typeNameToTid.set(td.name, tid);
    typeNameToMeta.set(td.name, { kind: HEX_KIND.SCALAR, auxMeta: 0 });
    pendingTypedefs.push({ td, tid });
  }
  // #9993: resolve each typedef chain in dependency order, but emit the
  // original order/identity (including forward links). The old fixpoint
  // discarded inherited width and const and scanned a reverse chain N times.
  // Regression: deep-audit-r2-track-04.test.mjs, GDT forward aliases.
  const bitsByTid = new Map(types.map(t => [t.tid, t.bits]));
  const pendingByTid = new Map(pendingTypedefs.map(item => [item.tid, item]));
  const targetOf = td => parseTypeStringToHex(td.target ?? td.type ?? 'void', typeNameToTid, typeNameToMeta);
  for (const root of pendingTypedefs) {
    const stack = [];
    let item = root;
    while (item && pendingByTid.delete(item.tid)) {
      stack.push(item);
      item = pendingByTid.get(targetOf(item.td) & 0xFFFF);
    }
    while (stack.length) {
      const { td, tid } = stack.pop();
      const target = targetOf(td);
      const base = target & 0xFFFF;
      const pointer = ((target >>> 16) & 7) !== 0;
      const bits = Number.isSafeInteger(td.size) && td.size > 0 ? td.size * 8
        : pointer ? 64 : bitsByTid.get(base) ?? TIL_PRIM_BITS[base] ?? 64;
      bitsByTid.set(tid, bits);
      typeNameToMeta.set(td.name, {
        kind: (target >>> 21) & 7,
        auxMeta: target >>> 24,
        isConst: Boolean(target & (1 << 19)),
        pointeeTid: base,
      });
    }
  }
  for (const { td, tid } of pendingTypedefs) {
    const meta = typeNameToMeta.get(td.name);
    types.push({
      tid,
      name: td.name,
      kind: meta.kind,
      bits: bitsByTid.get(tid),
      qualifiers: meta.isConst ? TYPE_QUAL.CONST : 0,
      pointeeTid: meta.pointeeTid,
    });
  }

  for (const s of arrayOrEmpty(doc.structs)) {
    if (!isRecord(s) || !s.name || !Array.isArray(s.members)) continue;
    const tid = typeNameToTid.get(s.name);
    structLayouts.push({
      tid,
      name: s.name,
      totalSize: s.size || 0,
      members: s.members.filter(isRecord).map((m) => ({
        offset: m.offset || 0,
        name: m.name || '',
        hexType: parseTypeStringToHex(m.type || 'uint8_t', typeNameToTid, typeNameToMeta),
        size: m.size || 0,
        bfLsb: m.bfLsb || 0,
        bfWidth: m.bfWidth || 0,
      })),
    });
  }

  const functions = arrayOrEmpty(doc.functions).filter((f) => isRecord(f) && f.name).map((f) => ({
    name: f.name,
    retHexType: parseTypeStringToHex(f.retHexType ?? f.returnType ?? 'void', typeNameToTid, typeNameToMeta),
    paramHexTypes: (Array.isArray(f.paramHexTypes) ? f.paramHexTypes : arrayOrEmpty(f.params)).map((p) =>
      parseTypeStringToHex(p && typeof p === 'object' ? p.type : p, typeNameToTid, typeNameToMeta)
    ),
    flags: (f.isVariadic ? SIG_FLAG.VARIADIC : 0) | (f.flags || 0),
    fmtArgIdx: f.fmtArgIdx !== undefined ? f.fmtArgIdx : 0xFF,
    callConv: f.callConv || CALL_CONV.AAPCS64,
  }));

  return {
    kind: 'gdt-json',
    moduleName: doc.moduleName || doc.name || moduleName,
    imports: arrayOrEmpty(doc.requires),
    types,
    functions,
    selectors: arrayOrEmpty(doc.selectors).filter(s => isRecord(s) && s.name),
    enums,
    structLayouts,
  };
}

// ---------------------------------------------------------------------------
// Tarjan SCC + Topological Ordering over file dependencies
// ---------------------------------------------------------------------------
function topologicalOrderWithScc(nodes, getDeps) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of getDeps(v)) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      sccs.push(scc);
    }
  }

  for (const n of nodes) {
    if (!indices.has(n)) strongConnect(n);
  }
  const ordered = [];
  const cycles = [];
  for (const scc of sccs) {
    if (scc.length > 1) cycles.push(scc);
    for (const item of scc) ordered.push(item);
  }
  return { ordered, cycles };
}

/**
 * Extracts files from a ZIP archive with PRE-INFLATION path traversal, symlink (S_IFLNK),
 * file count, single/cumulative size, and Zip Bomb ratio validation (prevents OOM).
 */
export async function extractSdkZipFiles(zipBytes, {
  fflate = null,
  maxFiles = BATCH_SECURITY_LIMITS.MAX_FILES,
  maxSingleFileBytes = BATCH_SECURITY_LIMITS.MAX_SINGLE_FILE_BYTES,
  maxTotalBytes = BATCH_SECURITY_LIMITS.MAX_TOTAL_BYTES,
  maxZipRatio = BATCH_SECURITY_LIMITS.MAX_ZIP_RATIO,
  zipBombMinBytes = BATCH_SECURITY_LIMITS.ZIP_BOMB_MIN_BYTES,
} = {}) {
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
  // 1. Pre-scan Central Directory for Unix symlinks (S_IFLNK)
  assertNoZipSymlinks(bytes);

  const ff = await getFflate(fflate);
  let fileCount = 0;
  let totalOriginalBytes = 0;

  // 2. Pre-inflation filter runs BEFORE fflate allocates/inflates any entry
  const entries = ff.unzipSync(bytes, {
    filter(file) {
      if (file.name.endsWith('/')) return false; // skip directory entry
      const pathCheck = validateSdkFilePath(file.name);
      if (!pathCheck.ok) {
        throw new Error(`Security violation in ZIP: ${pathCheck.error}`);
      }
      if (file.name === '__proto__' || pathCheck.normalized.split('/').includes('__proto__')) {
        throw new Error(`Security violation in ZIP: unsafe entry name '${file.name}' rejected`);
      }
      fileCount++;
      if (fileCount > maxFiles) {
        throw new Error(`ZIP contains too many files (${fileCount} > ${maxFiles})`);
      }
      const origSize = Number(file.originalSize ?? 0);
      const compSize = Number(file.size ?? 0);
      if (!Number.isFinite(origSize) || origSize < 0 || !Number.isFinite(compSize) || compSize < 0) {
        throw new Error(`Invalid ZIP entry size for '${file.name}'`);
      }
      if (origSize > maxSingleFileBytes) {
        throw new Error(`File '${file.name}' exceeds max single file size (${origSize} > ${maxSingleFileBytes})`);
      }
      totalOriginalBytes += origSize;
      if (totalOriginalBytes > maxTotalBytes) {
        throw new Error(`ZIP extracted size exceeds limit (${totalOriginalBytes} > ${maxTotalBytes})`);
      }
      if (
        (origSize > zipBombMinBytes && (compSize === 0 || origSize / compSize > maxZipRatio)) ||
        (totalOriginalBytes > zipBombMinBytes && bytes.byteLength > 0 && totalOriginalBytes / bytes.byteLength > maxZipRatio)
      ) {
        throw new Error(`Zip Bomb detected before inflation for '${file.name}' (ratio > ${maxZipRatio}:1)`);
      }
      return true;
    },
  });

  // 3. Post-inflation verification (defense in depth against spoofed ZIP headers)
  const decoder = new TextDecoder('utf-8');
  const files = [];
  let actualTotal = 0;
  for (const [rawName, contentBytes] of Object.entries(entries)) {
    const pathCheck = validateSdkFilePath(rawName);
    if (!pathCheck.ok) {
      throw new Error(`Security violation in ZIP: ${pathCheck.error}`);
    }
    if (contentBytes.byteLength > maxSingleFileBytes) {
      throw new Error(`File '${rawName}' actual size exceeds max single file size`);
    }
    actualTotal += contentBytes.byteLength;
    if (actualTotal > maxTotalBytes) {
      throw new Error(`ZIP actual extracted size exceeds ${maxTotalBytes} bytes`);
    }
    if (actualTotal > zipBombMinBytes && bytes.byteLength > 0 && actualTotal / bytes.byteLength > maxZipRatio) {
      throw new Error(`Zip Bomb detected after inflation (ratio > ${maxZipRatio}:1)`);
    }
    files.push({
      path: pathCheck.normalized,
      content: decoder.decode(contentBytes),
    });
  }

  return files;
}

// ---------------------------------------------------------------------------
// Multi-chunk splitting with transitive dependency closure & 0x1000 TID rebasing
// ---------------------------------------------------------------------------
function isPackLocalTid(tid) {
  return Number.isInteger(tid) && tid >= TIL_NS.PACK_MIN && tid < TIL_TYPE_INVALID;
}

function buildRebasedChunk({
  id,
  seedTypes,
  functions,
  selectors,
  allTypesByTid,
  allEnumsByTid,
  allLayoutsByTid,
}) {
  // 1. Collect all local TIDs referenced by seedTypes, functions, selectors, and transitively by layouts/pointeeTids
  const neededTids = new Set();
  const queue = [];

  const enqueueTid = (tid) => {
    if (isPackLocalTid(tid) && !neededTids.has(tid) && allTypesByTid.has(tid)) {
      neededTids.add(tid);
      queue.push(tid);
    }
  };

  for (const t of seedTypes) enqueueTid(t.tid);
  for (const f of functions) {
    enqueueTid(f._retRefTid ?? (f.retHexType & 0xFFFF));
    const params = f.paramHexTypes || [];
    const pRefs = f._paramRefTids;
    for (let idx = 0; idx < params.length; idx++) {
      enqueueTid((pRefs && pRefs[idx] != null) ? pRefs[idx] : (params[idx] & 0xFFFF));
    }
  }
  for (const s of selectors) {
    enqueueTid(s._retRefTid ?? (s.retHexType & 0xFFFF));
    const params = s.paramHexTypes || [];
    const pRefs = s._paramRefTids;
    for (let idx = 0; idx < params.length; idx++) {
      enqueueTid((pRefs && pRefs[idx] != null) ? pRefs[idx] : (params[idx] & 0xFFFF));
    }
  }

  // Transitive closure over pointeeTid and structLayout member types
  while (queue.length > 0) {
    const curTid = queue.shift();
    const typeDesc = allTypesByTid.get(curTid);
    if (typeDesc && typeDesc.pointeeTid) {
      enqueueTid(typeDesc.pointeeTid);
    }
    const layout = allLayoutsByTid.get(curTid);
    if (layout) {
      for (const m of (layout.members || [])) {
        enqueueTid(m._refTid ?? (m.hexType & 0xFFFF));
      }
    }
  }

  // 2. Re-number all local TIDs in this chunk sequentially from TIL_NS.PACK_MIN (0x1000)
  const orderedOldTids = Array.from(neededTids).sort((a, b) => a - b);
  const tidMap = new Map();
  let nextTid = TIL_NS.PACK_MIN;
  for (const oldTid of orderedOldTids) {
    tidMap.set(oldTid, nextTid++);
  }

  const remapTid = (tid) => {
    if (tidMap.has(tid)) return tidMap.get(tid);
    return tid & 0xFFFF;
  };
  const remapHex = (hex, refTid = null) => {
    const v = hex >>> 0;
    const key = refTid != null ? refTid : (v & 0xFFFF);
    if (tidMap.has(key)) {
      return ((v & 0xFFFF0000) | (tidMap.get(key) & 0xFFFF)) >>> 0;
    }
    return v;
  };

  // 3. Emit rebased types, functions, selectors, enums, and structLayouts
  const rebasedTypes = orderedOldTids.map((oldTid) => {
    const t = allTypesByTid.get(oldTid);
    return {
      ...t,
      tid: tidMap.get(oldTid),
      pointeeTid: remapTid(t.pointeeTid),
    };
  });

  const rebasedFunctions = functions.map((f) => {
    const { _retRefTid, _paramRefTids, _fromStub, ...rest } = f;
    return {
      ...rest,
      retHexType: remapHex(f.retHexType, _retRefTid),
      paramHexTypes: (f.paramHexTypes || []).map((p, idx) =>
        remapHex(p, _paramRefTids ? _paramRefTids[idx] : null)
      ),
    };
  });

  const rebasedSelectors = selectors.map((s) => {
    const { _retRefTid, _paramRefTids, ...rest } = s;
    return {
      ...rest,
      retHexType: remapHex(s.retHexType, _retRefTid),
      paramHexTypes: (s.paramHexTypes || []).map((p, idx) =>
        remapHex(p, _paramRefTids ? _paramRefTids[idx] : null)
      ),
    };
  });

  const rebasedEnums = [];
  const rebasedLayouts = [];
  for (const oldTid of orderedOldTids) {
    const e = allEnumsByTid.get(oldTid);
    if (e) {
      rebasedEnums.push({ ...e, tid: tidMap.get(oldTid) });
    }
    const l = allLayoutsByTid.get(oldTid);
    if (l) {
      rebasedLayouts.push({
        ...l,
        tid: tidMap.get(oldTid),
        members: (l.members || []).map((m) => {
          const { _refTid, ...mRest } = m;
          return {
            ...mRest,
            hexType: remapHex(m.hexType, _refTid),
          };
        }),
      });
    }
  }

  return {
    id,
    types: rebasedTypes,
    functions: rebasedFunctions,
    selectors: rebasedSelectors,
    enums: rebasedEnums,
    structLayouts: rebasedLayouts,
  };
}

/**
 * Batch-compiles mixed SDK sources (C headers, .tbd, .swiftinterface, OSS JSON/GDT)
 * into one or more verified (and optionally gzip-compressed) TIL1 binary packs.
 */
export async function compileSdkBatch(inputs, {
  packId = 'local-sdk',
  version = '1.0.0',
  compress = true,
  fflate = null,
  abiAdapter = null,
  target = null,
  platform = null,
  os = null,
  arch = null,
  predefinedMacros = null,
  maxTypesPerPack = BATCH_SECURITY_LIMITS.MAX_TYPES_PER_PACK,
  maxEntriesPerPack = BATCH_SECURITY_LIMITS.MAX_ENTRIES_PER_PACK,
  matchRules = null,
} = {}) {
  const rawMaxTypes = Number(maxTypesPerPack);
  const safeMaxTypesPerPack = Number.isFinite(rawMaxTypes) && rawMaxTypes >= 1
    ? Math.min(BATCH_SECURITY_LIMITS.MAX_TYPES_PER_PACK, Math.floor(rawMaxTypes))
    : BATCH_SECURITY_LIMITS.MAX_TYPES_PER_PACK;
  const rawMaxEntries = Number(maxEntriesPerPack);
  const safeMaxEntriesPerPack = Number.isFinite(rawMaxEntries) && rawMaxEntries >= 1
    ? Math.min(BATCH_SECURITY_LIMITS.MAX_ENTRIES_PER_PACK, Math.floor(rawMaxEntries))
    : BATCH_SECURITY_LIMITS.MAX_ENTRIES_PER_PACK;

  const fileList = Array.isArray(inputs) ? inputs : [];
  if (fileList.length > BATCH_SECURITY_LIMITS.MAX_FILES) {
    throw new Error(`Too many input files (${fileList.length} > ${BATCH_SECURITY_LIMITS.MAX_FILES})`);
  }

  let totalChars = 0;
  const validatedFiles = [];
  const byBasename = new Map();
  const byPath = new Map();

  for (const f of fileList) {
    const check = validateSdkFilePath(f.path);
    if (!check.ok) {
      throw new Error(`Invalid SDK file path: ${check.error}`);
    }
    const content = typeof f.content === 'string'
      ? f.content
      : new TextDecoder('utf-8').decode(f.content);
    if (content.length > BATCH_SECURITY_LIMITS.MAX_SINGLE_FILE_BYTES) {
      throw new Error(`File '${check.normalized}' exceeds max single file size`);
    }
    totalChars += content.length;
    if (totalChars > BATCH_SECURITY_LIMITS.MAX_TOTAL_BYTES) {
      throw new Error('Total SDK input size exceeds limit');
    }
    const entry = { path: check.normalized, content, kind: detectFileKind(check.normalized) };
    validatedFiles.push(entry);
    byPath.set(entry.path, entry);
    const base = entry.path.split('/').pop();
    if (!byBasename.has(base)) byBasename.set(base, entry.path);
  }

  const parsedUnits = new Map();
  const depsByPath = new Map();

  for (const f of validatedFiles) {
    if (f.kind === 'c-header') {
      // PR9993-DUPINC (tests/deep-audit-track-04.test.mjs): dependency
      // discovery needs only active include directives. Do not build or
      // retain one AST per file before parsing the ordered headers together.
      const { includes } = preprocessC11Header(f.content, { abiAdapter, target, platform, os, arch, predefinedMacros });
      // PR #9993: 2,000 headers reaching a common header with 120,000
      // duplicate includes should visit one resolved edge per traversal.
      // Preserve validation and first-seen edge order (PR9993-DUPINC in
      // tests/deep-audit-track-04.test.mjs). Review PRRT_kwDOTzQT387B5rms:
      // compute the fallback basename only on an exact-path miss, so a
      // repeated exact include allocates no split array per occurrence.
      const deps = new Set();
      // Only identical, already validated spellings can share resolution.
      // Never normalize or collapse a new spelling before validation.
      const validatedIncludes = new Set();
      for (const inc of includes) {
        if (validatedIncludes.has(inc.path)) continue;
        const incCheck = validateSdkFilePath(inc.path);
        if (!incCheck.ok) {
          throw new Error(`Unsafe #include '${inc.path}' in '${f.path}': ${incCheck.error}`);
        }
        validatedIncludes.add(inc.path);
        const resolved = byPath.has(incCheck.normalized)
          ? incCheck.normalized
          : byBasename.get(incCheck.normalized.split('/').pop());
        if (resolved !== undefined) deps.add(resolved);
      }
      depsByPath.set(f.path, [...deps]);
      parsedUnits.set(f.path, { kind: 'c-header', path: f.path });
    } else if (f.kind === 'tbd') {
      const parsed = parseTbd(f.content);
      depsByPath.set(f.path, []);
      parsedUnits.set(f.path, { kind: 'tbd', parsed, path: f.path });
    } else if (f.kind === 'swiftinterface') {
      const parsed = parseSwiftInterface(f.content);
      depsByPath.set(f.path, []);
      parsedUnits.set(f.path, { kind: 'swiftinterface', parsed, path: f.path });
    } else if (f.kind === 'gdt-json') {
      depsByPath.set(f.path, []);
      parsedUnits.set(f.path, { kind: 'gdt-json', raw: f.content, path: f.path });
    }
  }

  const allPaths = Array.from(parsedUnits.keys()).sort();
  const { ordered, cycles } = topologicalOrderWithScc(allPaths, (p) => depsByPath.get(p) || []);

  const cHeaderSources = [];
  const cHeaderPaths = [];
  const otherUnits = [];
  const tbdMetadata = [];

  for (const p of ordered) {
    const u = parsedUnits.get(p);
    if (u.kind === 'c-header') {
      const safeCommentPath = p.replace(/\*\//g, '* /');
      const normalizedContent = String(byPath.get(p).content ?? '').replace(/\r\n?/g, '\n');
      cHeaderSources.push(`/* ${safeCommentPath} */\n${normalizedContent}`);
      cHeaderPaths.push(p);
    } else if (u.kind === 'tbd') {
      otherUnits.push(tbdToSdkIrUnit(u.parsed));
      tbdMetadata.push({
        installName: u.parsed.installName,
        currentVersion: u.parsed.currentVersion,
        targets: u.parsed.targets,
        objcClasses: u.parsed.objcClasses,
      });
    } else if (u.kind === 'swiftinterface') {
      otherUnits.push(swiftInterfaceToSdkIrUnit(u.parsed));
    } else if (u.kind === 'gdt-json') {
      otherUnits.push(gdtJsonToSdkIrUnit(u.raw, { moduleName: p.replace(/\.json$/i, '') }));
    }
  }

  const mergedTypes = [];
  const mergedFunctions = new Map();
  const mergedSelectors = new Map();
  const mergedEnums = [];
  const mergedLayouts = [];
  // PR #9993 PRRT_kwDOTzQT387CHCvw: `enum Mode { M_A = EXTERNAL_BASE, M_B, M_C, M_D = 7 }`
  // carries omittedItems in IR (5943a44d) but the public batch result dropped them, making
  // the sparse enum indistinguishable from a complete one. Surface only those enum-omission
  // diagnostics (never unrelated parse diagnostics, never fail-closed); regression in
  // tests/c11-header-9993-attribute-enum.test.mjs.
  const enumOmissionDiagnostics = [];
  const seenEnumOmissions = new Set();
  let nextLocalTid = TIL_NS.PACK_MIN;

  function mergeUnit(irUnit) {
    const tidMap = new Map();
    const unitTypes = irUnit.types || [];
    for (const t of unitTypes) {
      if (nextLocalTid >= 0xFFFF) {
        throw new Error(`SDK batch exceeds maximum addressable pre-chunk type IDs (${0xFFFF - TIL_NS.PACK_MIN})`);
      }
      const newTid = nextLocalTid++;
      tidMap.set(t.tid, newTid);
    }
    for (const t of unitTypes) {
      const newTid = tidMap.get(t.tid);
      const remappedPointee = t.pointeeTid && tidMap.has(t.pointeeTid)
        ? tidMap.get(t.pointeeTid)
        : t.pointeeTid;
      mergedTypes.push({ ...t, tid: newTid, pointeeTid: remappedPointee });
    }
    const remapHexWithRef = (hex) => {
      const v = hex >>> 0;
      const base = v & 0xFFFF;
      if (tidMap.has(base)) {
        const mapped = tidMap.get(base);
        return { hex: ((v & 0xFFFF0000) | (mapped & 0xFFFF)) >>> 0, refTid: mapped };
      }
      return { hex: v, refTid: null };
    };
    const voidRetHex = makeHexTypeId({ baseTilId: TIL_PRIM.VOID });
    for (const f of (irUnit.functions || [])) {
      const existing = mergedFunctions.get(f.name);
      // A typed void(void) still carries flags and calling convention
      // which an untyped export-only stub cannot supply (#9993, GDT).
      const fromStub = irUnit.kind === 'tbd';
      if (fromStub && existing && !existing._fromStub) continue;
      const retMapped = remapHexWithRef(f.retHexType);
      const paramMapped = (f.paramHexTypes || []).map(remapHexWithRef);
      const remappedRet = retMapped.hex;
      const remappedParams = paramMapped.map((p) => p.hex);
      if (
        existing &&
        remappedParams.length === 0 &&
        (existing.paramHexTypes.length > 0 || (remappedRet === voidRetHex && existing.retHexType !== voidRetHex))
      ) {
        continue;
      }
      mergedFunctions.set(f.name, {
        ...f,
        _fromStub: fromStub,
        retHexType: remappedRet,
        _retRefTid: retMapped.refTid,
        paramHexTypes: remappedParams,
        _paramRefTids: paramMapped.map((p) => p.refTid),
      });
    }
    for (const s of (irUnit.selectors || [])) {
      const retMapped = remapHexWithRef(s.retHexType);
      const paramMapped = (s.paramHexTypes || []).map(remapHexWithRef);
      mergedSelectors.set(s.name, {
        ...s,
        retHexType: retMapped.hex,
        _retRefTid: retMapped.refTid,
        paramHexTypes: paramMapped.map((p) => p.hex),
        _paramRefTids: paramMapped.map((p) => p.refTid),
      });
    }
    for (const e of (irUnit.enums || [])) {
      mergedEnums.push({ ...e, tid: tidMap.get(e.tid) ?? e.tid });
      if (Array.isArray(e.omittedItems)) {
        for (const item of e.omittedItems) {
          const key = `${e.name}.${item}`;
          if (seenEnumOmissions.has(key)) continue;
          seenEnumOmissions.add(key);
          enumOmissionDiagnostics.push({
            message: `Unresolved enum constant ${key}`,
            enumName: e.name,
            item,
          });
        }
      }
    }
    for (const l of (irUnit.structLayouts || [])) {
      mergedLayouts.push({
        ...l,
        tid: tidMap.get(l.tid) ?? l.tid,
        members: (l.members || []).map((m) => {
          const mapped = remapHexWithRef(m.hexType);
          return { ...m, hexType: mapped.hex, _refTid: mapped.refTid };
        }),
      });
    }
  }

  if (cHeaderSources.length > 0) {
    // Track directed #include reachability so headers that merely share a common
    // dependency stay independent, while any two headers reachable from a common
    // translation unit are treated as co-visible.
    const pathToUnitId = new Map(cHeaderPaths.map((hp, i) => [hp, i]));
    const unitIncludedBy = Array.from({ length: cHeaderPaths.length }, (_, i) => new Set([i]));
    for (let start = 0; start < cHeaderPaths.length; start++) {
      const visited = new Set([start]);
      const stack = [start];
      while (stack.length > 0) {
        const cur = stack.pop();
        for (const dep of (depsByPath.get(cHeaderPaths[cur]) || [])) {
          const depId = pathToUnitId.get(dep);
          if (depId !== undefined && !visited.has(depId)) {
            visited.add(depId);
            unitIncludedBy[depId].add(start);
            stack.push(depId);
          }
        }
      }
    }
    const sourceUnitScopes = [];
    let currentLine = 1;
    for (let i = 0; i < cHeaderSources.length; i++) {
      sourceUnitScopes.push({ startLine: currentLine, scopeId: i });
      const lines = cHeaderSources[i].split('\n').length;
      currentLine += lines + 1;
    }
    const combinedParsed = parseLocalTypesHeader(cHeaderSources.join('\n\n'), { abiAdapter, target, platform, os, arch, predefinedMacros, sourceUnitScopes, unitIncludedBy });
    const cIr = compileParsedHeaderToIr(combinedParsed, {
      packId,
      baseTid: TIL_NS.PACK_MIN,
      localTidRelative: true,
    });
    mergeUnit(cIr);
  }
  for (const unit of otherUnits) {
    mergeUnit(unit);
  }

  // Split into chunks with full transitive dependency closure & 0x1000 TID rebasing
  const allFuncs = Array.from(mergedFunctions.values());
  const allSels = Array.from(mergedSelectors.values());
  const allTypesByTid = new Map(mergedTypes.map((t) => [t.tid, t]));
  const allEnumsByTid = new Map(mergedEnums.map((e) => [e.tid, e]));
  const allLayoutsByTid = new Map(mergedLayouts.map((l) => [l.tid, l]));

  const chunks = [];
  if (mergedTypes.length <= safeMaxTypesPerPack && allFuncs.length <= safeMaxEntriesPerPack && allSels.length <= safeMaxEntriesPerPack) {
    chunks.push(
      buildRebasedChunk({
        id: packId,
        seedTypes: mergedTypes,
        functions: allFuncs,
        selectors: allSels,
        allTypesByTid,
        allEnumsByTid,
        allLayoutsByTid,
      })
    );
  } else {
    const numChunks = Math.max(
      Math.ceil(mergedTypes.length / safeMaxTypesPerPack),
      Math.ceil(allFuncs.length / safeMaxEntriesPerPack),
      Math.ceil(allSels.length / safeMaxEntriesPerPack),
      1
    );
    const funcsPerChunk = Math.max(1, Math.ceil(allFuncs.length / numChunks));
    const typesPerChunk = Math.max(1, Math.ceil(mergedTypes.length / numChunks));
    const selsPerChunk = Math.max(1, Math.ceil(allSels.length / numChunks));
    for (let c = 0; c < numChunks; c++) {
      const tSlice = mergedTypes.slice(c * typesPerChunk, (c + 1) * typesPerChunk);
      const fSlice = allFuncs.slice(c * funcsPerChunk, (c + 1) * funcsPerChunk);
      const sSlice = allSels.slice(c * selsPerChunk, (c + 1) * selsPerChunk);
      chunks.push(
        buildRebasedChunk({
          id: `${packId}-part${c + 1}`,
          seedTypes: tSlice,
          functions: fSlice,
          selectors: sSlice,
          allTypesByTid,
          allEnumsByTid,
          allLayoutsByTid,
        })
      );
    }
  }

  const ff = compress ? await getFflate(fflate) : null;
  const packs = [];

  for (const chunk of chunks) {
    const tilBytes = compileTil1({
      packId: chunk.id,
      isCore: false,
      localTidRelative: true,
      types: chunk.types,
      functions: chunk.functions,
      selectors: chunk.selectors,
      enums: chunk.enums,
      structLayouts: chunk.structLayouts,
    });
    const validation = validateTil1Buffer(tilBytes);
    if (!validation.ok) {
      throw new Error(`Batch compiler produced invalid TIL1 for '${chunk.id}': ${validation.error}`);
    }
    const gzBytes = ff ? ff.gzipSync(tilBytes, { level: 6, mtime: 0 }) : null;
    const rawSha256 = sha256HexSync(tilBytes);
    const gzSha256 = gzBytes ? sha256HexSync(gzBytes) : null;

    packs.push({
      packId: chunk.id,
      version,
      tilBytes,
      gzBytes,
      rawBytes: tilBytes.byteLength,
      gzBytesLen: gzBytes ? gzBytes.byteLength : 0,
      sha256: rawSha256,
      gzSha256,
      checksumFnv32: validation.header.checksumFnv32,
      entryCount: validation.header.entryCount,
      selCount: validation.header.selCount,
      typeCount: validation.header.typeCount,
      meta: {
        packId: chunk.id,
        version,
        source: 'local-compiled',
        tbdLibraries: tbdMetadata,
        matchRules: matchRules || undefined,
      },
    });
  }

  return {
    packId,
    version,
    fileCount: validatedFiles.length,
    cyclesDetected: cycles,
    diagnostics: enumOmissionDiagnostics,
    packs,
  };
}

function detectFileKind(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tbd')) return 'tbd';
  if (lower.endsWith('.swiftinterface')) return 'swiftinterface';
  if (lower.endsWith('.json')) return 'gdt-json';
  return 'c-header';
}
