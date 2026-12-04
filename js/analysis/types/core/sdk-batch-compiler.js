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
  TIL_NS,
  HEX_KIND,
  HEX_SCALAR_AUX,
  TYPE_QUAL,
  CALL_CONV,
  SIG_FLAG,
  makeHexTypeId,
} from './til-lite-data.js';
import { compileTil1, validateTil1Buffer } from './til-binary-compiler.js';
import { parseLocalTypesHeader, compileParsedHeaderToIr } from './c11-header-parser.js';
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
  ['char', TIL_PRIM.I8],
  ['int8_t', TIL_PRIM.I8],
  ['uint8_t', TIL_PRIM.U8],
  ['int16_t', TIL_PRIM.I16],
  ['uint16_t', TIL_PRIM.U16],
  ['int', TIL_PRIM.I32],
  ['int32_t', TIL_PRIM.I32],
  ['uint32_t', TIL_PRIM.U32],
  ['unsigned int', TIL_PRIM.U32],
  ['long', TIL_PRIM.I64],
  ['int64_t', TIL_PRIM.I64],
  ['uint64_t', TIL_PRIM.U64],
  ['size_t', TIL_PRIM.U64],
  ['ssize_t', TIL_PRIM.I64],
  ['float', TIL_PRIM.F32],
  ['double', TIL_PRIM.F64],
  ['id', TIL_PRIM.OBJC_ID],
  ['SEL', TIL_PRIM.OBJC_SEL],
]);

const SIMPLE_TYPE_BITS = new Map([
  ['void', 0],
  ['bool', 8],
  ['char', 8],
  ['int8_t', 8],
  ['uint8_t', 8],
  ['int16_t', 16],
  ['uint16_t', 16],
  ['int', 32],
  ['int32_t', 32],
  ['uint32_t', 32],
  ['unsigned int', 32],
  ['long', 64],
  ['int64_t', 64],
  ['uint64_t', 64],
  ['size_t', 64],
  ['ssize_t', 64],
  ['float', 32],
  ['double', 64],
  ['id', 64],
  ['SEL', 64],
]);

const MAX_SAFE_ENUM_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_ENUM_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function parseEnumItemValue(rawVal) {
  if (typeof rawVal === 'bigint') {
    return rawVal >= MIN_SAFE_ENUM_BIGINT && rawVal <= MAX_SAFE_ENUM_BIGINT ? Number(rawVal) : rawVal;
  }
  if (typeof rawVal === 'string' && /^-?(?:0x[0-9a-fA-F]+|\d+)$/.test(rawVal.trim())) {
    try {
      const b = BigInt(rawVal.trim());
      return b >= MIN_SAFE_ENUM_BIGINT && b <= MAX_SAFE_ENUM_BIGINT ? Number(b) : b;
    } catch {
      return 0;
    }
  }
  return Number(rawVal ?? 0);
}

function parseTypeStringInfo(typeStr, typeMetaByName) {
  if (typeof typeStr === 'number') {
    const hex = typeStr >>> 0;
    const ptrDepth = (hex >>> 16) & 0x07;
    return {
      hex,
      kind: (hex >>> 21) & 0x07,
      auxMeta: (hex >>> 24) & 0xFF,
      bits: ptrDepth > 0 ? 64 : 32,
      isConst: ((hex >>> 19) & 1) !== 0,
    };
  }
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
  s = s.replace(/^(?:struct|union|enum)\s+/, '').trim();
  if (SIMPLE_TYPE_MAP.has(s)) {
    const baseTilId = SIMPLE_TYPE_MAP.get(s);
    const hex = makeHexTypeId({ baseTilId, ptrDepth, isConst });
    const bits = ptrDepth > 0 ? 64 : (SIMPLE_TYPE_BITS.get(s) ?? 32);
    return { hex, kind: HEX_KIND.SCALAR, auxMeta: HEX_SCALAR_AUX.NORMAL, bits, isConst };
  }
  if (typeMetaByName.has(s)) {
    const meta = typeMetaByName.get(s);
    const hex = makeHexTypeId({
      baseTilId: meta.tid,
      ptrDepth,
      isConst: isConst || meta.isConst,
      kindTag: meta.kind,
      auxMeta: meta.auxMeta || 0,
    });
    const bits = ptrDepth > 0 ? 64 : meta.bits;
    return { hex, kind: meta.kind, auxMeta: meta.auxMeta || 0, bits, isConst: isConst || meta.isConst };
  }
  const hex = makeHexTypeId({ baseTilId: TIL_PRIM.VOID, ptrDepth, isConst });
  return { hex, kind: HEX_KIND.SCALAR, auxMeta: 0, bits: ptrDepth > 0 ? 64 : 0, isConst };
}

function parseTypeStringToHex(typeStr, typeMetaByName) {
  return parseTypeStringInfo(typeStr, typeMetaByName).hex;
}

export function gdtJsonToSdkIrUnit(jsonInput, { moduleName = 'oss-gdt', baseTid = TIL_NS.PACK_MIN } = {}) {
  let doc;
  try {
    doc = typeof jsonInput === 'string' ? JSON.parse(jsonInput) : jsonInput;
  } catch {
    doc = null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return {
      kind: 'gdt-json',
      moduleName,
      imports: [],
      types: [],
      functions: [],
      selectors: [],
      enums: [],
      structLayouts: [],
    };
  }
  let nextTid = baseTid;
  const typeMetaByName = new Map();
  const types = [];
  const structLayouts = [];
  const enums = [];

  const rawStructs = Array.isArray(doc.structs) ? doc.structs : [];
  const rawEnums = Array.isArray(doc.enums) ? doc.enums : [];
  const rawTypedefs = Array.isArray(doc.typedefs) ? doc.typedefs : [];
  const rawFunctions = Array.isArray(doc.functions) ? doc.functions : [];

  for (const s of rawStructs) {
    if (!s || typeof s !== 'object' || !s.name) continue;
    const tid = nextTid++;
    const bits = Math.min(255, (s.size || 0) * 8);
    typeMetaByName.set(s.name, { tid, kind: HEX_KIND.STRUCT, bits, auxMeta: 0, isConst: false });
    types.push({
      tid,
      name: s.name,
      kind: HEX_KIND.STRUCT,
      bits,
      qualifiers: 0,
      pointeeTid: 0,
    });
  }

  for (const e of rawEnums) {
    if (!e || typeof e !== 'object' || !e.name) continue;
    const tid = nextTid++;
    const bits = Math.min(255, Math.max(8, (e.size || 4) * 8));
    const auxMeta = e.isBitmask ? HEX_SCALAR_AUX.BITMASK : HEX_SCALAR_AUX.ENUM;
    typeMetaByName.set(e.name, { tid, kind: HEX_KIND.SCALAR, bits, auxMeta, isConst: false });
    types.push({
      tid,
      name: e.name,
      kind: HEX_KIND.SCALAR,
      bits,
      qualifiers: TYPE_QUAL.SIGNED | (e.isBitmask ? TYPE_QUAL.BITMASK : TYPE_QUAL.ENUM),
      pointeeTid: TIL_PRIM.I32,
    });
    const rawItems = Array.isArray(e.items) ? e.items : (Array.isArray(e.values) ? e.values : []);
    enums.push({
      tid,
      name: e.name,
      isBitmask: Boolean(e.isBitmask),
      items: rawItems
        .filter((it) => it && typeof it === 'object' && it.name)
        .map((it) => ({
          name: it.name,
          value: parseEnumItemValue(it.value),
        })),
    });
  }

  for (const td of rawTypedefs) {
    if (!td || typeof td !== 'object' || !td.name || typeMetaByName.has(td.name)) continue;
    const tid = nextTid++;
    const targetInfo = parseTypeStringInfo(td.target || td.type || 'void', typeMetaByName);
    const tdBits = td.size ? Math.min(255, td.size * 8) : targetInfo.bits;
    typeMetaByName.set(td.name, {
      tid,
      kind: targetInfo.kind,
      bits: tdBits,
      auxMeta: targetInfo.auxMeta,
      isConst: targetInfo.isConst,
    });
    types.push({
      tid,
      name: td.name,
      kind: targetInfo.kind,
      bits: tdBits,
      qualifiers: targetInfo.isConst ? TYPE_QUAL.CONST : 0,
      pointeeTid: targetInfo.hex & 0xFFFF,
    });
  }

  for (const s of rawStructs) {
    if (!s || typeof s !== 'object' || !s.name || !Array.isArray(s.members)) continue;
    const meta = typeMetaByName.get(s.name);
    if (!meta) continue;
    structLayouts.push({
      tid: meta.tid,
      name: s.name,
      totalSize: s.size || 0,
      members: s.members
        .filter((m) => m && typeof m === 'object')
        .map((m) => ({
          offset: m.offset || 0,
          name: m.name || '',
          hexType: parseTypeStringToHex(m.type || 'uint8_t', typeMetaByName),
          size: m.size || 0,
          bfLsb: m.bfLsb || 0,
          bfWidth: m.bfWidth || 0,
        })),
    });
  }

  const functions = rawFunctions.filter((f) => f && typeof f === 'object' && f.name).map((f) => ({
    name: f.name,
    retHexType: parseTypeStringToHex(f.retHexType ?? f.returnType ?? 'void', typeMetaByName),
    paramHexTypes: (Array.isArray(f.paramHexTypes) ? f.paramHexTypes : (Array.isArray(f.params) ? f.params : [])).map((p) =>
      parseTypeStringToHex(p && typeof p === 'object' ? p.type : p, typeMetaByName)
    ),
    flags: (f.isVariadic ? SIG_FLAG.VARIADIC : 0) | (f.flags || 0),
    fmtArgIdx: f.fmtArgIdx !== undefined ? f.fmtArgIdx : 0xFF,
    callConv: f.callConv || CALL_CONV.AAPCS64,
  }));

  return {
    kind: 'gdt-json',
    moduleName: doc.moduleName || doc.name || moduleName,
    imports: doc.requires || [],
    types,
    functions,
    selectors: doc.selectors || [],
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
      fileCount++;
      if (fileCount > maxFiles) {
        throw new Error(`ZIP contains too many files (${fileCount} > ${maxFiles})`);
      }
      const origSize = file.originalSize >>> 0;
      const compSize = file.size >>> 0;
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
  return typeof tid === 'number' && Number.isFinite(tid) && tid >= TIL_NS.PACK_MIN;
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
      const parsed = parseLocalTypesHeader(f.content, { abiAdapter });
      const deps = [];
      for (const inc of parsed.includes) {
        const incCheck = validateSdkFilePath(inc.path);
        if (!incCheck.ok) {
          throw new Error(`Unsafe #include '${inc.path}' in '${f.path}': ${incCheck.error}`);
        }
        if (byPath.has(incCheck.normalized)) deps.push(incCheck.normalized);
        else if (byBasename.has(incCheck.normalized.split('/').pop())) {
          deps.push(byBasename.get(incCheck.normalized.split('/').pop()));
        }
      }
      depsByPath.set(f.path, deps);
      parsedUnits.set(f.path, { kind: 'c-header', parsed, path: f.path });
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
  const otherUnits = [];
  const tbdMetadata = [];

  for (const p of ordered) {
    const u = parsedUnits.get(p);
    if (u.kind === 'c-header') {
      cHeaderSources.push(`/* ${p} */\n${byPath.get(p).content}`);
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
  let nextLocalTid = TIL_NS.PACK_MIN;

  function mergeUnit(irUnit) {
    const tidMap = new Map();
    const unitTypes = irUnit.types || [];
    for (const t of unitTypes) {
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
    const isStubUnit = irUnit.kind === 'tbd';
    for (const f of (irUnit.functions || [])) {
      const existing = mergedFunctions.get(f.name);
      if (existing) {
        // Never allow a .tbd stub to clobber a typed declaration (including 0-arg C prototypes)
        if (isStubUnit && !existing._fromStub) continue;
        if (existing.paramHexTypes.length > 0 && (f.paramHexTypes || []).length === 0) continue;
      }
      const retMapped = remapHexWithRef(f.retHexType);
      const paramMapped = (f.paramHexTypes || []).map(remapHexWithRef);
      mergedFunctions.set(f.name, {
        ...f,
        retHexType: retMapped.hex,
        _retRefTid: retMapped.refTid,
        paramHexTypes: paramMapped.map((p) => p.hex),
        _paramRefTids: paramMapped.map((p) => p.refTid),
        _fromStub: isStubUnit,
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
    const combinedParsed = parseLocalTypesHeader(cHeaderSources.join('\n\n'), { abiAdapter });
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
  if (mergedTypes.length <= safeMaxTypesPerPack && allFuncs.length <= safeMaxEntriesPerPack) {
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
      1
    );
    const funcsPerChunk = Math.max(1, Math.ceil(allFuncs.length / numChunks));
    const typesPerChunk = Math.max(1, Math.ceil(mergedTypes.length / numChunks));
    for (let c = 0; c < numChunks; c++) {
      const tSlice = mergedTypes.slice(c * typesPerChunk, (c + 1) * typesPerChunk);
      const fSlice = allFuncs.slice(c * funcsPerChunk, (c + 1) * funcsPerChunk);
      const sSlice = c === 0 ? allSels : [];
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
