import { uuidHex } from './debug-identity.js';
import { ByteView } from './reader.js';
import { readBoundedRange } from './source.js';
import { trackSourceOperations } from './source-reader.js';
import { BinaryImage, functionSeed } from './model.js';
import { interruptChainedBindingSites, chainedPointerSites, parseChainedImports, parseChainedBindingSites, parseClassicBindings, parseExportTrie, resolveMachOPointer } from './macho-dyld.js';
import { MACHO_METADATA_LIMITS, createMachOMetadataBudget, ensureMachOMetadataBudget, markMachOMetadataPartial } from './macho-budget.js';
import { machoInstructionUnit } from './macho-instruction-unit.js';
import { cpuName, subtypeBase, cpuArchName, sliceArchName, selectDefaultFatSlice, validateFatSlice, validateFatContainer, probePastEndArm64SliceSync, parseInnerMachOHeader } from './macho-fat.js';
import { dyldCacheAuthority } from '../apple/dyld-cache.js';
import { malformedAppleCodeSignature, parseAppleCodeSignature } from '../apple/code-signature.js';
import { deepFreeze } from '../core/identity/index.js';
import { IncrementalSha256 } from '../cache/content-identity.js';
import { getEngineMode, wasmSha256Hash } from '../core/hex-engine-bridge.js';


const ISSUED_MACHO_IMAGES = new WeakMap();
const INTERNAL_RESIDENT_IDENTITY = Symbol('macho-resident-identity');
const MAX_CANONICAL_METADATA_READ_BYTES = 1024 * 1024;

/** Read-only parser issuance; callers cannot attach one to another image. */
export function machOImageAuthority(image) {
  return image && typeof image === 'object' ? ISSUED_MACHO_IMAGES.get(image) ?? null : null;
}

export function reissueMachOImageAuthority(clone, producer) {
  const authority = ISSUED_MACHO_IMAGES.get(producer);
  if (authority && clone && typeof clone === 'object') {
    ISSUED_MACHO_IMAGES.set(clone, authority);
  }
}

function boundIdentity(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function containerOffset(value) {
  if (value == null) return 0n;
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new TypeError('Mach-O container offset must be a non-negative safe integer or bigint');
}

const HEX_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const MAX_SAFE_BIGINT = 9007199254740991n;
const MAX_SAFE_NUM = 9007199254740991;
const FUNC_STARTS_SEED_OPTS = Object.freeze({ source: 'function_starts', confidence: 0.995 });
const UNWIND_SEED_OPTS = Object.freeze({ source: 'unwind', confidence: 0.95 });

function addrMapKey(addr) {
  return addr >= 0n && addr <= MAX_SAFE_BIGINT ? Number(addr) : addr;
}

let cachedUtf8LossyDecoder = undefined;
function getUtf8LossyDecoder() {
  if (cachedUtf8LossyDecoder === undefined) {
    try { cachedUtf8LossyDecoder = new TextDecoder('utf-8', { fatal: false }); }
    catch { cachedUtf8LossyDecoder = null; }
  }
  return cachedUtf8LossyDecoder;
}

const HAS_NODE_BUFFER = typeof Buffer === 'function' && typeof Buffer.from === 'function';

function decodeResidentUtf8(bytes, start, end, nodeBuf = null) {
  const len = end - start;
  if (len <= 0) return '';
  if (nodeBuf !== null) {
    let allAscii = true;
    for (let i = start; i < end; i++) {
      if (bytes[i] >= 0x80) { allAscii = false; break; }
    }
    if (allAscii) return nodeBuf.toString('latin1', start, end);
  } else if (len <= 16) {
    let out = '';
    for (let i = start; i < end; i++) {
      const c = bytes[i];
      if (c >= 0x80) {
        const dec = getUtf8LossyDecoder();
        if (dec) {
          try { return dec.decode(bytes.subarray(start, end)); } catch {}
        }
        let fallback = out;
        for (let j = i; j < end; j++) {
          const cj = bytes[j];
          fallback += cj >= 0x20 && cj <= 0x7e ? String.fromCharCode(cj) : '�';
        }
        return fallback;
      }
      out += String.fromCharCode(c);
    }
    return out;
  }
  const dec = getUtf8LossyDecoder();
  if (dec) {
    try { return dec.decode(bytes.subarray(start, end)); } catch {}
  }
  let out = '';
  for (let i = start; i < end; i++) {
    const c = bytes[i];
    out += c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : '�';
  }
  return out;
}

let cachedNodeCrypto = undefined;
function getNodeCrypto() {
  if (cachedNodeCrypto === undefined) {
    try {
      cachedNodeCrypto = (typeof process !== 'undefined' && typeof process?.getBuiltinModule === 'function')
        ? (process.getBuiltinModule('node:crypto') ?? null)
        : null;
    } catch {
      cachedNodeCrypto = null;
    }
  }
  return cachedNodeCrypto;
}

function digestBytesToHex(digest) {
  let hex = '';
  for (let i = 0; i < digest.length; i += 1) hex += HEX_TABLE[digest[i]];
  return hex;
}

function sameByteSlice(a, b) {
  return a === b || (
    a instanceof Uint8Array
    && b instanceof Uint8Array
    && a.buffer === b.buffer
    && a.byteOffset === b.byteOffset
    && a.byteLength === b.byteLength
  );
}

function residentDigest(bytes, engineOpts = undefined) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MACHO_METADATA_LIMITS.inputBytes) return null;
  const mode = getEngineMode(engineOpts);
  if (mode !== 'js' && mode !== 'wasm') {
    const nc = getNodeCrypto();
    if (nc && typeof nc.createHash === 'function') {
      try {
        return `bin_sha256_${nc.createHash('sha256').update(bytes).digest('hex')}`;
      } catch {}
    }
  }
  if (mode !== 'js' && typeof wasmSha256Hash === 'function') {
    const raw = wasmSha256Hash(bytes, engineOpts);
    if (raw instanceof Uint8Array && raw.length === 32) {
      return `bin_sha256_${digestBytesToHex(raw)}`;
    }
  }
  return `bin_sha256_${new IncrementalSha256(engineOpts).update(bytes).hexDigest()}`;
}

function sliceIdentity(binaryIdentity, bytes, offset, architecture, precomputedDigest = undefined, engineOpts = undefined) {
  const digest = precomputedDigest !== undefined ? precomputedDigest : residentDigest(bytes, engineOpts);
  if (!binaryIdentity || !digest) return null;
  return `slice_macho_${architecture}_${offset.toString(16)}_${bytes.byteLength.toString(16)}_${digest.slice('bin_sha256_'.length)}`;
}

function strictUnsignedBigInt(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
}

function malformedDeclaredCodeSignature(reason, details = {}) {
  return {
    source: 'LC_CODE_SIGNATURE',
    complete: false,
    cryptographicVerification: false,
    ...malformedAppleCodeSignature(reason, details),
  };
}

function metadataMappingSnapshot(mapping) {
  return {
    name: mapping.name,
    address: mapping.address,
    size: mapping.size,
    fileOffset: mapping.fileOffset,
    fileSize: mapping.fileSize,
    perms: { ...mapping.perms },
    flags: mapping.flags,
    source: mapping.source,
    ...(mapping.segment != null ? { segment: mapping.segment } : {}),
    ...(mapping.index != null ? { index: mapping.index } : {}),
  };
}

function snapshotAuthorityValue(value, seen = new WeakMap()) {
  if (value == null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return value.slice ? value.slice() : value;
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const item of value) out.push(snapshotAuthorityValue(item, seen));
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {};
  seen.set(value, out);
  for (const [key, child] of Object.entries(value)) out[key] = snapshotAuthorityValue(child, seen);
  return out;
}

function authoritySnapshot(value) {
  return value == null ? null : deepFreeze(snapshotAuthorityValue(value));
}

function canonicalResidentReader(bytes, sections, segments) {
  if (!(bytes instanceof Uint8Array)) return null;
  const mappings = [...sections, ...segments];
  const mappingAt = (address) => {
    let best = null;
    for (const mapping of mappings) {
      if (mapping.size > 0n && address >= mapping.address && address < mapping.address + mapping.size
        && (!best || mapping.size < best.size)) best = mapping;
    }
    return best;
  };
  const nextBoundary = (current, owner) => {
    const end = owner.address + owner.size;
    let next = null;
    for (const mapping of mappings) {
      if (mapping === owner || mapping.size <= 0n || mapping.address <= current || mapping.address >= end || mapping.size >= owner.size) continue;
      if (next === null || mapping.address < next) next = mapping.address;
    }
    return next;
  };
  return async (addressValue, sizeValue) => {
    let address = strictUnsignedBigInt(addressValue);
    let remaining = strictUnsignedBigInt(sizeValue);
    if (address == null || remaining == null || remaining > BigInt(MAX_CANONICAL_METADATA_READ_BYTES)) return null;
    const output = new Uint8Array(Number(remaining));
    let cursor = 0;
    while (remaining > 0n) {
      const owner = mappingAt(address);
      if (!owner) return null;
      const delta = address - owner.address;
      const vmAvailable = owner.size - delta;
      const boundary = nextBoundary(address, owner);
      const span = boundary == null || boundary - address > vmAvailable ? vmAvailable : boundary - address;
      if (span <= 0n) return null;
      const fileAvailable = delta < owner.fileSize && owner.fileSize - delta < span ? owner.fileSize - delta : delta < owner.fileSize ? span : 0n;
      const available = fileAvailable > 0n ? fileAvailable : span;
      const length = available < remaining ? available : remaining;
      if (length <= 0n || length > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      if (fileAvailable > 0n) {
        const offset = owner.fileOffset + delta;
        if (offset < 0n || offset > BigInt(bytes.length) || length > BigInt(bytes.length) - offset) return null;
        output.set(bytes.subarray(Number(offset), Number(offset + length)), cursor);
      }
      cursor += Number(length);
      address += length;
      remaining -= length;
    }
    return output;
  };
}

const S_MOD_INIT_FUNC_POINTERS = 0x9;
const S_MOD_TERM_FUNC_POINTERS = 0xa;
const S_INIT_FUNC_OFFSETS = 0x16;
const S_ATTR_PURE_INSTRUCTIONS = 0x80000000;
const S_INTERPOSING = 0x0d;
const N_PBUD = 0x0c;
const N_SECT = 0x0e;

export const DICE_KIND_DATA = 1;
export const DICE_KIND_JUMP_TABLE8 = 2;
export const DICE_KIND_JUMP_TABLE16 = 3;
export const DICE_KIND_JUMP_TABLE32 = 4;
export const DICE_KIND_ABS_JUMP_TABLE32 = 5;

export const DICE_KIND_NAMES = Object.freeze({
  [DICE_KIND_DATA]: 'DICE_KIND_DATA',
  [DICE_KIND_JUMP_TABLE8]: 'DICE_KIND_JUMP_TABLE8',
  [DICE_KIND_JUMP_TABLE16]: 'DICE_KIND_JUMP_TABLE16',
  [DICE_KIND_JUMP_TABLE32]: 'DICE_KIND_JUMP_TABLE32',
  [DICE_KIND_ABS_JUMP_TABLE32]: 'DICE_KIND_ABS_JUMP_TABLE32',
});

const LC_SEGMENT = 0x1;
const LC_SYMTAB = 0x2;
const LC_THREAD = 0x4;
const LC_UNIXTHREAD = 0x5;
const LC_DYSYMTAB = 0xb;
const LC_LOAD_DYLIB = 0xc;
const LC_ID_DYLIB = 0xd;
const LC_LOAD_WEAK_DYLIB = 0x80000018;
const LC_REEXPORT_DYLIB = 0x8000001f;
const LC_LAZY_LOAD_DYLIB = 0x20;
const LC_LOAD_UPWARD_DYLIB = 0x80000023;
const LC_SEGMENT_64 = 0x19;
const LC_UUID = 0x1b;
const LC_CODE_SIGNATURE = 0x1d;
const LC_DYLD_INFO = 0x22;
const LC_DYLD_INFO_ONLY = 0x80000022;
const LC_FUNCTION_STARTS = 0x26;
const LC_DATA_IN_CODE = 0x29;
const LC_VERSION_MIN_MACOSX = 0x24;
const LC_VERSION_MIN_IPHONEOS = 0x25;
const LC_MAIN = 0x80000028;
const LC_VERSION_MIN_TVOS = 0x2f;
const LC_VERSION_MIN_WATCHOS = 0x30;
const LC_BUILD_VERSION = 0x32;
const LC_ENCRYPTION_INFO = 0x21;
const LC_ENCRYPTION_INFO_64 = 0x2c;
const LC_DYLD_EXPORTS_TRIE = 0x80000033;
const LC_DYLD_CHAINED_FIXUPS = 0x80000034;
const ARM_THREAD_STATE = 1;
const ARM_THREAD_STATE_COUNT = 17;
const ARM_THREAD_STATE_PC_OFFSET = 60;
const ARM_THREAD_STATE64 = 6;
const ARM_THREAD_STATE64_COUNT = 68;
const ARM_THREAD_STATE64_PC_OFFSET = 256;
const X86_THREAD_STATE32 = 1;
const X86_THREAD_STATE32_COUNT = 16;
const X86_THREAD_STATE32_EIP_OFFSET = 40;
const X86_THREAD_STATE64 = 4;
const X86_THREAD_STATE64_COUNT = 42;
const X86_THREAD_STATE64_RIP_OFFSET = 128;

const DYLIB_COMMANDS = new Set([
  LC_LOAD_DYLIB, LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB,
  LC_LAZY_LOAD_DYLIB, LC_LOAD_UPWARD_DYLIB,
]);

export function parseMachO(input, opts = {}) {
  const bytes = new ByteView(input).bytes;
  const thinContainerOffset = containerOffset(opts.containerOffset);
  const engineOpts = opts?._engine != null ? { _engine: opts._engine } : undefined;
  const containerIdentity = residentDigest(bytes, engineOpts);
  const kind = machoKind(bytes);
  if (!kind) throw new Error('not a Mach-O file');
  if (kind.fat) {
    const selected = selectFatSlice(bytes, kind, opts.arch, opts);
    if (!selected) throw new Error('Mach-O universal binary has no readable slice');
    const sub = bytes.subarray(Number(selected.offset), Number(selected.offset + selected.size));
    const selectedArchitecture = sliceArchName(selected);
    const subDigest = sameByteSlice(sub, bytes) ? containerIdentity : residentDigest(sub, engineOpts);
    const image = parseThin(sub, {
      ...opts,
      containerOffset: selected.offset,
      [INTERNAL_RESIDENT_IDENTITY]: {
        binaryIdentity: containerIdentity,
        sliceIdentity: sliceIdentity(containerIdentity, sub, selected.offset, selectedArchitecture, subDigest, engineOpts),
        sliceDigest: subDigest,
        sliceBytes: sub,
      },
    }, bytes);
    image.metadata.fat = {
      slices: selected.all.map((s) => ({ arch: sliceArchName(s), cpu: s.cpu, subtype: s.subtype, offset: s.offset, size: s.size })),
      selected: { arch: sliceArchName(selected), cpu: selected.cpu, subtype: selected.subtype, offset: selected.offset, size: selected.size },
    };
    return image;
  }
  const littleEndian = kind.littleEndian;
  const header = new ByteView(bytes, { littleEndian });
  const cpu = header.i32(4), subtype = header.i32(8);
  return parseThin(bytes, {
    ...opts,
    containerOffset: thinContainerOffset,
    [INTERNAL_RESIDENT_IDENTITY]: {
      binaryIdentity: containerIdentity,
      sliceIdentity: sliceIdentity(containerIdentity, bytes, thinContainerOffset, cpuArchName(cpu, subtype), containerIdentity, engineOpts),
      sliceDigest: containerIdentity,
      sliceBytes: bytes,
    },
  });
}

// REG-T3-FAT-LAYOUT (tests/macho-large-image-metadata.test.mjs):
// VA 0x100 in the alternate slice maps to 0x4100 even if its nlist or
// fixups at 0x24000 are unreadable. Scan command headers only, then
// validate segment bodies with the same ownership rules as a full parse.
export async function readMachOSegmentLayout(source, slice, signal) {
  const read = (at, size) => readBoundedRange(source, slice.offset + BigInt(at), size, signal);
  const header = await read(0, Number(slice.size < 32n ? slice.size : 32n));
  const inner = parseInnerMachOHeader(header);
  validateFatSlice(slice, inner, source.size);
  const { bits, littleEndian } = inner;
  const view = new ByteView(header, { littleEndian });
  const count = view.u32(16);
  let at = bits === 64 ? 32 : 28;
  const end = at + view.u32(20);
  if (BigInt(end) > slice.size || count > (end - at) / 8) throw new Error('Invalid Mach-O layout command table');
  const layout = new BinaryImage(null, {
    format:'macho', bits, endian:littleEndian ? 'little' : 'big', arch:slice.arch,
    fileOffset:slice.offset, fileSize:slice.size, metadata:{ fat:{ selected:slice } },
  });
  const budget = createMachOMetadataBudget(layout, { signal });
  const order = [];
  for (let i = 0; i < count; i++) {
    if (at + 8 > end) throw new Error('Truncated Mach-O layout command');
    const command = new ByteView(await read(at, 8), { littleEndian });
    const cmd = command.u32(0), size = command.u32(4);
    if (size < 8 || at + size > end) throw new Error('Invalid Mach-O layout command size');
    const segment = cmd === LC_SEGMENT || cmd === LC_SEGMENT_64;
    if (!budget.take({ inputBytes:segment ? size : 8, records:1, operations:1 }, 'layout-command')) {
      throw new Error('Mach-O layout command budget exceeded');
    }
    if (segment) {
      // A missing section could conceal the zero-fill boundary at VA 0x104.
      // Never publish a partial layout as evidence of file-backed bytes.
      if ((cmd === LC_SEGMENT_64) !== (bits === 64)) throw new Error('Mach-O layout segment bitwidth mismatch');
      const body = new ByteView(await read(at, size), { littleEndian });
      const parse = bits === 64 ? parseSegment64 : parseSegment32;
      parse(body, 0, size, layout, order, budget);
      if (budget.stopped) throw new Error('Mach-O layout segment budget exceeded');
    }
    at += size;
  }
  if (at !== end) throw new Error('Mach-O layout command count mismatch');
  return layout.finalize();
}

function parseThin(bytes, opts, sourceRoot = undefined) {
  const kind = machoKind(bytes);
  if (!kind || kind.fat) throw new Error('not a thin Mach-O file');
  const r = new ByteView(bytes, { littleEndian: kind.littleEndian });
  const bits = kind.bits;
  const headerSize = bits === 64 ? 32 : 28;
  const cpu = r.i32(4);
  const subtype = r.i32(8);
  const filetype = r.u32(12);
  const ncmds = r.u32(16);
  const sizeofcmds = r.u32(20);
  const flags = r.u32(24);
  if (headerSize + sizeofcmds > r.length) throw new Error('Mach-O load commands exceed file');
  const commandEnd = headerSize + sizeofcmds;

  const arch = cpuArchName(cpu, subtype);
  const residentIdentity = opts[INTERNAL_RESIDENT_IDENTITY] ?? {};
  const dyldCacheBinding = dyldCacheAuthority(opts.dyldCache);
  const image = new BinaryImage(bytes, {
    format: 'macho', arch, bits,
    endian: kind.littleEndian ? 'little' : 'big',
    platform: 'apple', imageBase: 0n,
    fileOffset: containerOffset(opts.containerOffset),
    metadata: {
      cpu, subtype, cpuName: cpuName(cpu), subtypeBase: subtypeBase(subtype),
      subtypeName: arch === cpuName(cpu) ? String(subtypeBase(subtype)) : arch,
      filetype, flags, ncmds, sizeofcmds,
      ...(opts.dyldCache ? { dyldCache: opts.dyldCache } : {}),
    },
  });
  const metadataBudget = ensureMachOMetadataBudget(image, createMachOMetadataBudget(image, { signal: opts.signal, limits: opts.metadataLimits, pointersOnly: opts.pointersOnly }));
  trackSourceOperations(r.bytes, metadataBudget.used, sourceRoot);
  Object.defineProperty(metadataBudget, '__machoResidentIdentity', {
    value: { ...residentIdentity, architecture: arch, dyldCacheBinding },
    enumerable: false,
    configurable: false,
    writable: false,
  });

  const commands = [];
  const segmentOrder = [];
  const symtabs = [];
  const linkeditData = {};
  const dyldInfos = [];
  let loadCommandScanComplete = true;
  let processedLoadCommands = 0;
  let codeSignatureDeclarationCount = 0;
  let p = headerSize;
  const poisonSignatureDiscovery = (reason, commandOffset = p) => {
    loadCommandScanComplete = false;
    if (!image.metadata.codeSignature && !linkeditData.codeSignature) {
      image.metadata.codeSignature = malformedAppleCodeSignature('load-command-table-incomplete', {
        provenance: { commandOffset: BigInt(image.fileOffset) + BigInt(commandOffset), dataOffset: null, dataSize: null },
      });
    }
    markMachOMetadataPartial(image, reason);
  };
  for (let i = 0; i < ncmds; i++) {
    if (p + 8 > commandEnd) { poisonSignatureDiscovery('load-command-truncated'); image.warnings.push(`truncated load command ${i}`); break; }
    const cmd = r.u32(p);
    const cmdsize = r.u32(p + 4);
    if (cmd === LC_CODE_SIGNATURE) {
      codeSignatureDeclarationCount++;
      image.metadata.signatureState = 'code-signature-present';
    }
    if (cmdsize < 8 || p + cmdsize > commandEnd) {
      if (cmd === LC_CODE_SIGNATURE) {
        image.metadata.codeSignature = malformedDeclaredCodeSignature(
          codeSignatureDeclarationCount > 1 ? 'duplicate-code-signature-command' : 'load-command-size-invalid',
          {
            provenance: { commandOffset: BigInt(image.fileOffset) + BigInt(p), dataOffset: null, dataSize: null },
          },
        );
        linkeditData.codeSignature = null;
      }
      poisonSignatureDiscovery('load-command-invalid-size');
      image.warnings.push(`invalid load command ${i} size ${cmdsize}`);
      break;
    }
    if (!metadataBudget.take({ inputBytes:cmdsize, records:1, objects:1, operations:1, estimatedHeapBytes:64 }, 'load-command')) {
      poisonSignatureDiscovery('load-command-budget-exhausted');
      break;
    }
    commands.push({ cmd, offset: p, size: cmdsize });
    processedLoadCommands++;
    try {
      if (cmd === LC_SEGMENT_64) {
        if (bits !== 64) {
          markMachOMetadataPartial(image, 'segment-command-bitwidth-mismatch');
          image.warnings.push('LC_SEGMENT_64 is not valid in a 32-bit Mach-O image');
        } else parseSegment64(r, p, cmdsize, image, segmentOrder, metadataBudget);
      } else if (cmd === LC_SEGMENT) {
        if (bits !== 32) {
          markMachOMetadataPartial(image, 'segment-command-bitwidth-mismatch');
          image.warnings.push('LC_SEGMENT is not valid in a 64-bit Mach-O image');
        } else parseSegment32(r, p, cmdsize, image, segmentOrder, metadataBudget);
      }
      else if (cmd === LC_SYMTAB) {
        requireExactCommandSize(cmdsize, 24, 'LC_SYMTAB');
        symtabs.push({ symoff: r.u32(p + 8), nsyms: r.u32(p + 12), stroff: r.u32(p + 16), strsize: r.u32(p + 20) });
      }
      else if (DYLIB_COMMANDS.has(cmd) || cmd === LC_ID_DYLIB) {
        if (cmdsize < 24) throw new Error(`invalid dylib command size ${cmdsize}`);
        parseDylib(r, p, cmdsize, image, cmd === LC_ID_DYLIB);
      }
      else if (cmd === LC_UUID) {
        if (cmdsize >= 24) image.metadata.uuid = uuidHex(r.slice(p + 8, 16));
      }
      else if (cmd === LC_MAIN) {
        requireExactCommandSize(cmdsize, 24, 'LC_MAIN');
        linkeditData.main = { entryoff: r.u64(p + 8), stacksize: r.u64(p + 16) };
      }
      else if ((cmd === LC_THREAD || cmd === LC_UNIXTHREAD) && cmdsize >= 16) {
        const pc = parseThreadEntrypoint(r, p, cmdsize, cpu, bits);
        if (pc != null && linkeditData.threadEntry == null) linkeditData.threadEntry = pc;
      }
      else if (cmd === LC_VERSION_MIN_MACOSX || cmd === LC_VERSION_MIN_IPHONEOS || cmd === LC_VERSION_MIN_TVOS || cmd === LC_VERSION_MIN_WATCHOS) {
        requireExactCommandSize(cmdsize, 16, 'LC_VERSION_MIN');
        parseLegacyVersionMin(r, p, cmd, image);
      }
      else if (cmd === LC_CODE_SIGNATURE) {
        if (codeSignatureDeclarationCount > 1) {
          image.metadata.codeSignature = malformedDeclaredCodeSignature('duplicate-code-signature-command', {
            provenance: { commandOffset: BigInt(image.fileOffset) + BigInt(p), dataOffset: null, dataSize: null },
          });
          linkeditData.codeSignature = null;
          loadCommandScanComplete = false;
          markMachOMetadataPartial(image, 'duplicate-code-signature-command');
          image.warnings.push('duplicate LC_CODE_SIGNATURE declaration; signature structure is malformed');
        } else if (cmdsize !== 16) {
          image.metadata.codeSignature = malformedDeclaredCodeSignature('load-command-size-invalid', {
            provenance: { commandOffset: BigInt(image.fileOffset) + BigInt(p), dataOffset: null, dataSize: null },
          });
          loadCommandScanComplete = false;
          markMachOMetadataPartial(image, 'code-signature-command-malformed');
          image.warnings.push(`invalid LC_CODE_SIGNATURE size ${cmdsize}; signature structure is malformed`);
        } else {
          const declaration = dataCommand(r, p);
          const rangeValid = declaration.size > 0 && BigInt(declaration.offset) + BigInt(declaration.size) <= r.lengthBigInt;
          image.metadata.codeSignature = {
            source: 'LC_CODE_SIGNATURE', complete: rangeValid, cryptographicVerification: false,
            offset: declaration.offset, size: declaration.size, rangeValid,
          };
          if (!rangeValid) {
            loadCommandScanComplete = false;
            markMachOMetadataPartial(image, 'code-signature-range-invalid');
            image.warnings.push('LC_CODE_SIGNATURE data range is empty or exceeds file');
          } else linkeditData.codeSignature = { ...declaration, commandOffset: p };
        }
      }
      else if (cmd === LC_FUNCTION_STARTS) {
        requireExactCommandSize(cmdsize, 16, 'LC_FUNCTION_STARTS');
        linkeditData.functionStarts = dataCommand(r, p);
      }
      else if (cmd === LC_DATA_IN_CODE) {
        requireExactCommandSize(cmdsize, 16, 'LC_DATA_IN_CODE');
        linkeditData.dataInCode = dataCommand(r, p);
      }
      else if (cmd === LC_DYLD_CHAINED_FIXUPS) {
        requireExactCommandSize(cmdsize, 16, 'LC_DYLD_CHAINED_FIXUPS');
        linkeditData.chainedFixups = dataCommand(r, p);
      }
      else if (cmd === LC_DYLD_EXPORTS_TRIE) {
        requireExactCommandSize(cmdsize, 16, 'LC_DYLD_EXPORTS_TRIE');
        linkeditData.exportsTrie = dataCommand(r, p);
      }
      else if (cmd === LC_DYLD_INFO || cmd === LC_DYLD_INFO_ONLY) {
        requireExactCommandSize(cmdsize, 48, 'LC_DYLD_INFO');
        dyldInfos.push(parseDyldInfo(r, p));
      }
      else if (cmd === LC_BUILD_VERSION) {
        if (cmdsize < 24) throw new Error(`invalid LC_BUILD_VERSION size ${cmdsize}`);
        parseBuildVersion(r, p, cmdsize, image, metadataBudget);
      }
      else if (cmd === LC_ENCRYPTION_INFO || cmd === LC_ENCRYPTION_INFO_64) {
        // encryption_info_command is 20 bytes; the 64-bit variant adds a pad
        // field (24). cryptid != 0 marks an encrypted (App Store FairPlay)
        // image: the evidence must reach the descriptor instead of the
        // hardcoded encrypted:false (#4994).
        const expectedSize = cmd === LC_ENCRYPTION_INFO_64 ? 24 : 20;
        const cmdLabel = cmd === LC_ENCRYPTION_INFO_64 ? 'LC_ENCRYPTION_INFO_64' : 'LC_ENCRYPTION_INFO';
        requireExactCommandSize(cmdsize, expectedSize, cmdLabel);
        const cryptoff = r.u32(p + 8), cryptsize = r.u32(p + 12), cryptid = r.u32(p + 16);
        const cryptEnd = BigInt(cryptoff) + BigInt(cryptsize);
        if (cryptEnd > r.lengthBigInt) {
          markMachOMetadataPartial(image, 'encryption-crypt-range-out-of-file');
          image.warnings.push(`LC_ENCRYPTION_INFO crypt range ${cryptoff}+${cryptsize} exceeds ${r.lengthBigInt}-byte image`);
        } else if (linkeditData.encryption) markMachOMetadataPartial(image, 'duplicate-encryption-info-command');
        else linkeditData.encryption = { cryptoff, cryptsize, cryptid };
      }
    } catch (e) {
      if (e?.code === 'BINARY_SOURCE_RANGE_MISSING' || e?.code === 'MACHO_SEGMENT_VM_OVERLAP') throw e;
      if (cmd === LC_CODE_SIGNATURE) loadCommandScanComplete = false;
      markMachOMetadataPartial(image, `load-command-0x${cmd.toString(16)}-parse-error`);
      image.warnings.push(`load command 0x${cmd.toString(16)}: ${e.message}`);
    }
    p += cmdsize;
  }

  if (processedLoadCommands !== ncmds) loadCommandScanComplete = false;
  if (processedLoadCommands === ncmds && p !== commandEnd) {
    poisonSignatureDiscovery('load-command-count-size-mismatch', p);
    image.warnings.push(`Mach-O ncmds consumes ${p - headerSize} bytes but sizeofcmds declares ${sizeofcmds}`);
  }
  image.metadata.codeSignatureCommandsComplete = loadCommandScanComplete;

  image.metadata.loadCommands = commands.length;
  if (linkeditData.encryption) image.metadata.encryption = linkeditData.encryption;
  image.metadata.segmentOrder = segmentOrder.map((s) => s.name);
  const text = image.segments.find((s) => s.name === '__TEXT') || image.segments.find((s) => s.perms.execute) || image.segments[0];
  image.imageBase = text ? text.address : 0n;

  const cacheBudgetExhausted = opts.cacheBudgetExhausted === true;
  const readerLength = (typeof r.length === 'bigint' || (typeof r.length === 'number' && Number.isFinite(r.length)))
    ? BigInt(r.length)
    : null;
  const isWithinFileBounds = (error) => {
    if (readerLength === null || error?.offset == null || error?.length == null) return true;
    const off = BigInt(error.offset);
    const len = BigInt(error.length);
    return off >= 0n && len >= 0n && (off + len) <= readerLength;
  };
  const runOptionalCacheBounded = (reason, message, fn) => {
    try {
      return fn();
    } catch (error) {
      if (cacheBudgetExhausted && error?.code === 'BINARY_SOURCE_RANGE_MISSING' && isWithinFileBounds(error)) {
        markMachOMetadataPartial(image, reason);
        metadataBudget.warn(message);
        return false;
      }
      throw error;
    }
  };

  // REG-MACHO-POINTER-PASS (tests/chained-imports-unwind-budget.test.mjs):
  // 400 unrelated nlist entries can exhaust a 200-object recovery pass.
  // Only chain imports and sites are needed to answer a pointer lookup.
  const fullMetadata = opts.pointersOnly !== true;
  if (typeof r.bytes.prefetchRange === 'function' && !metadataBudget.stopped && !cacheBudgetExhausted) {
    prefetchMachOMetadata(r, image, segmentOrder, linkeditData, fullMetadata, metadataBudget, symtabs, dyldInfos);
  }
  if (fullMetadata && linkeditData.codeSignature && codeSignatureDeclarationCount === 1) {
    runOptionalCacheBounded(
      'code-signature:source-cache-budget',
      'Mach-O LC_CODE_SIGNATURE truncated by source cache limit',
      () => {
        const parsedCodeSignature = parseAppleCodeSignature(r.bytes, {
          dataOffset: linkeditData.codeSignature.offset,
          dataSize: linkeditData.codeSignature.size,
          commandOffset: BigInt(image.fileOffset) + BigInt(linkeditData.codeSignature.commandOffset),
          containerOffset: image.fileOffset,
        });
        image.metadata.codeSignatureStructure = parsedCodeSignature;
        // A declaration remains useful when its payload is opaque. Recognized
        // valid/malformed structures retain the richer Apple parser result, while
        // an unsupported magic value leaves the declaration DTO intact.
        if (parsedCodeSignature.status !== 'unsupported') {
          image.metadata.codeSignature = parsedCodeSignature;
        }
        if (parsedCodeSignature.status !== 'structurally-valid' && parsedCodeSignature.status !== 'unsupported') {
          markMachOMetadataPartial(image, 'code-signature-structure-incomplete');
          image.warnings.push(`code signature structure is ${parsedCodeSignature.status}; validity remains unknown`);
        }
        return true;
      },
    );
  }

  if (fullMetadata && linkeditData.dataInCode) {
    runOptionalCacheBounded(
      'data-in-code:source-cache-budget',
      'Mach-O LC_DATA_IN_CODE truncated by source cache limit',
      () => { parseDataInCode(r, linkeditData.dataInCode, image, metadataBudget); return true; },
    );
  }

  if (linkeditData.main) {
    image.entrypoint = image.offsetToAddress(linkeditData.main.entryoff);
    image.metadata.entrypointSource = 'LC_MAIN';
    if (image.entrypoint == null) {
      image.metadata.entrypointValid = false;
      markMachOMetadataPartial(image, 'entrypoint-unmapped');
      image.warnings.push(`Ignored LC_MAIN entrypoint offset 0x${linkeditData.main.entryoff.toString(16)} outside mapped file segments`);
    }
  } else if (linkeditData.threadEntry != null) {
    image.entrypoint = image.arch === 'arm' ? (linkeditData.threadEntry & ~1n) : linkeditData.threadEntry;
    image.metadata.entrypointSource = 'LC_UNIXTHREAD';
  }
  if (image.entrypoint != null && image.entrypoint !== 0n) {
    // The LC_UNIXTHREAD PC is an absolute address: unlike the LC_MAIN path
    // (whose entryoff maps through the file-backed table), it can land in a
    // segment's zero-fill tail, where no instruction byte exists. Require
    // executable/aligned mapping, LC_DATA_IN_CODE exclusion, and contiguous
    // file backing before calling it a valid entrypoint (#5555).
    if (image.isInstructionAllowed(image.entrypoint) && hasContiguousFileBackedInstruction(image, image.entrypoint)) {
      image.metadata.entrypointValid = true;
      image.functions.push(functionSeed(image.entrypoint, { source: 'entrypoint', confidence: 0.9 }));
    } else {
      image.metadata.entrypointValid = false;
      image.warnings.push(`Ignored ${image.metadata.entrypointSource || 'Mach-O'} entrypoint 0x${image.entrypoint.toString(16)} outside executable/aligned mapping`);
    }
  } else if (linkeditData.main && image.entrypoint === 0n) {
    image.metadata.entrypointValid = false;
    markMachOMetadataPartial(image, 'entrypoint-invalid');
    image.warnings.push('Ignored LC_MAIN entrypoint 0x0 outside executable/aligned mapping');
  }

  for (let i = 0; fullMetadata && i < symtabs.length; i++) {
    const st = symtabs[i];
    runOptionalCacheBounded(
      `symbols:${i}:source-cache-budget`,
      `Mach-O symbol table ${i} truncated by source cache limit`,
      () => { parseSymbolTable(r, st, image, bits, metadataBudget); return true; },
    );
  }
  if (fullMetadata && filetype === 1) {
    runOptionalCacheBounded(
      'object-relocations:source-cache-budget',
      'Mach-O object relocations truncated by source cache limit',
      () => { parseObjectRelocations(r, symtabs, image, bits, metadataBudget); return true; },
    );
  }
  const hadFunctionStarts = !!linkeditData.functionStarts;
  if (linkeditData.functionStarts && fullMetadata) {
    const ok = runOptionalCacheBounded(
      'function-starts:source-cache-budget',
      'Mach-O LC_FUNCTION_STARTS truncated by source cache limit',
      () => { parseFunctionStarts(r, linkeditData.functionStarts, image, metadataBudget); return true; },
    );
    // REG-RESULT-SYMTAB (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
    // A cache miss interrupts decoding before the stream can mark itself partial.
    if (!ok) {
      image.metadata.functionStarts.complete = false;
      image.metadata.functionStarts.partialReason = 'source-cache-budget';
    }
  }
  // REG-CHAINED-IMPORTS-UNWIND-BUDGET: an app with 249,727 compact-unwind and
  // function records left none of the shared 250,000 for its 2,843 chained
  // imports, so every import name was dropped and the reader was told the
  // import table is incomplete, although the file is intact. The table is small
  // and names everything the image calls: read it before the unwind entries.
  // Regression: tests/chained-imports-unwind-budget.test.mjs.
  let chainedImports = null;
  if (linkeditData.chainedFixups) {
    const ok = runOptionalCacheBounded(
      'chained-fixups:imports:source-cache-budget',
      'Mach-O chained fixups imports truncated by source cache limit',
      () => { chainedImports = parseChainedImports(r, linkeditData.chainedFixups, image, metadataBudget); return true; },
    );
    if (!ok) {
      chainedImports = null;
      if (image.metadata.chainedFixups) {
        image.metadata.chainedFixups.complete = false;
        image.metadata.chainedFixups.importsComplete = false;
        image.metadata.chainedFixups.bindingSitesComplete = false;
        image.metadata.chainedFixups.partialReason ||= 'source-cache-budget';
      } else {
        image.metadata.chainedFixups = {
          complete: false,
          symbolsComplete: false,
          importsComplete: false,
          bindingSitesComplete: false,
          partialReason: 'source-cache-budget',
        };
      }
    }
  }
  if (fullMetadata) {
    const ok = runOptionalCacheBounded(
      'compact-unwind:source-cache-budget',
      'Mach-O compact unwind table truncated by source cache limit',
      () => { parseCompactUnwind(r, image, metadataBudget); return true; },
    );
    // REG-MACHO-UNWIND-CUT (tests/chained-imports-unwind-budget.test.mjs):
    // a 2 KiB source cache can stop the walk before its own failure handler.
    if (!ok) {
      image.metadata.compactUnwind.complete = false;
      image.metadata.compactUnwind.partialReason ||= 'source-cache-budget';
    }
  }
  if (linkeditData.chainedFixups) {
    const command = { ...linkeditData.chainedFixups, bindingProgress:{} };
    const ok = runOptionalCacheBounded(
      'chained-fixups:bindings:source-cache-budget',
      'Mach-O chained fixups binding sites truncated by source cache limit',
      () => { parseChainedBindingSites(r, command, image, chainedImports, segmentOrder, metadataBudget); return true; },
    );
    // REG-T3-CHAIN-PREFIX (tests/chained-imports-unwind-budget.test.mjs):
    // after a late miss with a 36 KiB cache, preserve completed pages
    // and mark only the interrupted and unvisited suffix incomplete.
    if (!ok) interruptChainedBindingSites(image, segmentOrder, command.bindingProgress);
  }
  for (let i = 0; fullMetadata && i < dyldInfos.length; i++) {
    const info = dyldInfos[i];
    if (info.rebase.size > 0 && BigInt(info.rebase.offset) + BigInt(info.rebase.size) > r.lengthBigInt) {
      markMachOMetadataPartial(image, 'dyld-info-rebase-out-of-range');
      image.warnings.push(`LC_DYLD_INFO rebase range ${info.rebase.offset}+${info.rebase.size} exceeds ${r.lengthBigInt}-byte image`);
    }
    runOptionalCacheBounded(
      `dyld-info:${i}:bind:source-cache-budget`,
      'Mach-O LC_DYLD_INFO bind stream truncated by source cache limit',
      () => { parseClassicBindings(r, info.bind, image, segmentOrder, 'bind', metadataBudget); return true; },
    );
    runOptionalCacheBounded(
      `dyld-info:${i}:weak-bind:source-cache-budget`,
      'Mach-O LC_DYLD_INFO weak-bind stream truncated by source cache limit',
      () => { parseClassicBindings(r, info.weakBind, image, segmentOrder, 'weak-bind', metadataBudget); return true; },
    );
    runOptionalCacheBounded(
      `dyld-info:${i}:lazy-bind:source-cache-budget`,
      'Mach-O LC_DYLD_INFO lazy-bind stream truncated by source cache limit',
      () => { parseClassicBindings(r, info.lazyBind, image, segmentOrder, 'lazy-bind', metadataBudget); return true; },
    );
    if (!linkeditData.exportsTrie && info.export.size) {
      runOptionalCacheBounded(
        `dyld-info:${i}:export:source-cache-budget`,
        'Mach-O LC_DYLD_INFO export trie truncated by source cache limit',
        () => { parseExportTrie(r, info.export, image, metadataBudget); return true; },
      );
    }
  }
  if (fullMetadata && linkeditData.exportsTrie) {
    runOptionalCacheBounded(
      'exports-trie:source-cache-budget',
      'Mach-O LC_DYLD_EXPORTS_TRIE truncated by source cache limit',
      () => { parseExportTrie(r, linkeditData.exportsTrie, image, metadataBudget); return true; },
    );
  }
  if (fullMetadata) runOptionalCacheBounded(
    'interposing:source-cache-budget',
    'Mach-O interposing sections truncated by source cache limit',
    () => { parseInterposingSections(r, image, bits, metadataBudget); return true; },
  );
  if (fullMetadata) runOptionalCacheBounded(
    'mod-lifecycle:source-cache-budget',
    'Mach-O mod init/term functions truncated by source cache limit',
    () => { parseModLifecycleFunctions(r, image, bits, metadataBudget); return true; },
  );
  // REG-T3-INIT-ORDER (tests/chained-imports-unwind-budget.test.mjs):
  // at 2,066 records both binds must survive. At 2,067 the terminator
  // at BASE+0x804 gets priority over the initializer at BASE+0x800.
  if (fullMetadata) runOptionalCacheBounded(
    'init-func-offsets:source-cache-budget',
    'Mach-O init func offsets truncated by source cache limit',
    () => { parseInitFuncOffsets(r, image, metadataBudget); return true; },
  );

  const namesByAddr = new Map();
  const nameIndexEntries = image.symbols.length + image.exports.length;
  if (metadataBudget.take({ objects:nameIndexEntries, operations:nameIndexEntries, estimatedHeapBytes:nameIndexEntries*48 }, 'name-address-index')) {
    const syms = image.symbols;
    for (let i = 0, len = syms.length; i < len; i++) {
      const sym = syms[i];
      if (sym.defined && sym.address != null) namesByAddr.set(addrMapKey(sym.address), sym.name);
    }
    const exps = image.exports;
    for (let i = 0, len = exps.length; i < len; i++) {
      const ex = exps[i];
      if (ex.address != null) namesByAddr.set(addrMapKey(ex.address), ex.name);
    }
  }
  /* Issue #5275: an LC_FUNCTION_STARTS stream is closed-world exclusion
     evidence only when it was parsed to completion.  A partial/failed stream
     (truncated LEB, missing terminator, budget stop) — or a load command
     whose data never got parsed at all — cannot prove that its missing
     suffix contains no functions, so export-derived seeds must be kept. */
  const functionStartsAuthoritative = hadFunctionStarts && image.metadata.functionStarts?.complete === true;
  if (hadFunctionStarts && namesByAddr.size > 0) {
    const funcs = image.functions;
    for (let i = 0, len = funcs.length; i < len; i++) {
      const f = funcs[i];
      if (!f.name) f.name = namesByAddr.get(addrMapKey(f.address)) || null;
    }
  }
  if (functionStartsAuthoritative) {
    const funcs = image.functions;
    const fnLen = funcs.length;
    let hasExportSeed = false;
    for (let i = 0; i < fnLen; i++) {
      if (funcs[i].source === 'export') { hasExportSeed = true; break; }
    }
    if (hasExportSeed) {
      const exportAddrs = new Set();
      for (let i = 0; i < fnLen; i++) {
        const f = funcs[i];
        if (f.source === 'export') exportAddrs.add(addrMapKey(f.address));
      }
      const provenExports = new Set();
      for (let i = 0; i < fnLen; i++) {
        const f = funcs[i];
        if (f.source !== 'export') {
          const k = addrMapKey(f.address);
          if (exportAddrs.has(k)) provenExports.add(k);
        }
      }
      const filtered = [];
      for (let i = 0; i < fnLen; i++) {
        const f = funcs[i];
        if (f.source !== 'export' || provenExports.has(addrMapKey(f.address))) filtered.push(f);
      }
      image.functions = filtered;
    }
  } else if (hadFunctionStarts) {
    /* Partial stream: independent symbol evidence still seeds functions, but
       never duplicates a start the stream already recovered. */
    const seeded = new Set();
    for (let i = 0; i < image.functions.length; i++) seeded.add(addrMapKey(image.functions[i].address));
    for (const sym of image.symbols) {
      if (!sym.defined || sym.address == null || seeded.has(addrMapKey(sym.address))) continue;
      if (isSymbolFunctionCandidate(image, sym.address, false) && sym.name !== '__mh_execute_header' && metadataBudget.take({ objects:1, operations:1, estimatedHeapBytes:128 }, 'symbol-function-fallback')) image.functions.push(functionSeed(sym.address, { name: sym.name, source: 'symbol', confidence: 0.9 }));
    }
  } else {
    // REG-MACHO-OBJECT-BRANCH26: Clang MH_OBJECT places an ltmp0 section
    // anchor at the same address as the first externally or locally named
    // function. The canonical merge keeps the first equal-ranked name.
    // Preserve both raw symbols and both seeds' authority while putting
    // the actual name ahead of the temporary alias (see the worker's rule).
    const temporarySeeds = filetype === 1 ? [] : null;
    for (const sym of image.symbols) {
      if (!sym.defined || sym.address == null) continue;
      // A symbol is only a high-confidence function seed when its section is
      // explicitly S_ATTR_PURE_INSTRUCTIONS. S_ATTR_SOME_INSTRUCTIONS alone
      // only proves a mixed section contains some code, not this symbol (#5559).
      if (isSymbolFunctionCandidate(image, sym.address, true) && sym.name !== '__mh_execute_header' && metadataBudget.take({ objects:1, operations:1, estimatedHeapBytes:128 }, 'symbol-function-fallback')) {
        const seed = functionSeed(sym.address, { name: sym.name, source: 'symbol', confidence: 0.9 });
        if (temporarySeeds && sym.binding === 'local' && /^(?:ltmp|Ltmp|L_)\d*$/.test(sym.name)) temporarySeeds.push(seed);
        else image.functions.push(seed);
      }
    }
    if (temporarySeeds) for (const seed of temporarySeeds) image.functions.push(seed);
  }

  image.metadata.machoMetadata = metadataBudget.snapshot();
  const issued = image.finalize({ _consumeOwnedSeeds: true });
  const authoritySections = issued.sections.map(metadataMappingSnapshot);
  const authoritySegments = issued.segments.map(metadataMappingSnapshot);
  const residentBytes = issued.bytes instanceof Uint8Array ? issued.bytes : null;
  const engineOpts = opts?._engine != null ? { _engine: opts._engine } : undefined;
  const sourceDigest = (
    residentBytes !== null
    && residentIdentity.sliceDigest !== undefined
    && sameByteSlice(residentBytes, residentIdentity.sliceBytes)
  ) ? residentIdentity.sliceDigest : residentDigest(residentBytes, engineOpts);
  const contentMatches = () => sourceDigest !== null
    && issued.bytes === residentBytes
    && residentDigest(residentBytes, engineOpts) === sourceDigest;
  const createMetadataSource = () => {
    if (!contentMatches()) return null;
    const snapshot = residentBytes.slice();
    if (residentDigest(snapshot, engineOpts) !== sourceDigest) return null;
    return deepFreeze({ readAt: canonicalResidentReader(snapshot, authoritySections, authoritySegments) });
  };
  let rawBuildVersion = issued.metadata.buildVersion && typeof issued.metadata.buildVersion === 'object'
    ? {
      ...issued.metadata.buildVersion,
      ...(Array.isArray(issued.metadata.buildVersion.tools)
        ? { tools: issued.metadata.buildVersion.tools.map((t) => (t && typeof t === 'object' ? { ...t } : t)) }
        : {}),
    }
    : issued.metadata.buildVersion;
  let frozenBuildVersion;
  let hasFrozenBuildVersion = false;
  let frozenSections = null;
  let frozenSegments = null;
  let frozenChainedSites = null;
  let frozenDyldCacheBinding;
  let hasFrozenDyldCacheBinding = false;
  const authority = {
    binaryIdentity: boundIdentity(residentIdentity.binaryIdentity),
    sliceIdentity: boundIdentity(residentIdentity.sliceIdentity),
    architecture: issued.arch,
    get buildVersion() {
      if (!hasFrozenBuildVersion) {
        frozenBuildVersion = authoritySnapshot(rawBuildVersion);
        rawBuildVersion = null;
        hasFrozenBuildVersion = true;
      }
      return frozenBuildVersion;
    },
    fileOffset: issued.fileOffset,
    fileSize: issued.fileSize,
    imageBase: issued.imageBase,
    platform: issued.platform,
    get sections() {
      if (frozenSections === null) frozenSections = deepFreeze(authoritySections);
      return frozenSections;
    },
    get segments() {
      if (frozenSegments === null) frozenSegments = deepFreeze(authoritySegments);
      return frozenSegments;
    },
    createMetadataSource,
    sourceComplete: sourceDigest !== null,
    contentMatches,
    get machoMetadata() { return authoritySnapshot(issued.metadata.machoMetadata); },
    get codeSignatureCommandsComplete() { return issued.metadata.codeSignatureCommandsComplete === true; },
    get codeSignature() { return issued.metadata.codeSignatureStructure ?? issued.metadata.codeSignature ?? null; },
    get chainedFixups() { return authoritySnapshot(issued.metadata.chainedFixups); },
    get chainedSites() {
      if (frozenChainedSites === null) frozenChainedSites = deepFreeze(chainedPointerSites(issued));
      return frozenChainedSites;
    },
    dyldCache: opts.dyldCache ?? null,
    get dyldCacheBinding() {
      if (!hasFrozenDyldCacheBinding) {
        frozenDyldCacheBinding = authoritySnapshot(dyldCacheBinding);
        hasFrozenDyldCacheBinding = true;
      }
      return frozenDyldCacheBinding;
    },
  };
  ISSUED_MACHO_IMAGES.set(issued, Object.freeze(authority));
  return issued;
}

// REG-MACHO-DENSE-CHAINS (tests/chained-imports-unwind-budget.test.mjs).
// YWP took 23 parser passes, repeatedly building 293,794 function seeds before
// the next uncached chain page. Stage bounded spans after the load commands,
// before any large table is decoded. Only the regular parser publishes sites.
function prefetchMachOMetadata(r, image, segments, { chainedFixups: dc, functionStarts, exportsTrie }, fullMetadata, budget, symtabs, dyldInfos) {
  if (segments.length > 64 || image.sections.length > 1024) return;
  let remaining = BigInt(Math.min(16 * 1024 * 1024, budget.remaining('inputBytes')));
  const stage = (off, size, reserveReads = 0, batchReads = Infinity, optional = null) => {
    // REG-T3-DEMAND-FIRST (tests/chained-imports-unwind-budget.test.mjs):
    // a queued 64 KiB table counts against this pass even before it is
    // cached. Only inspect chained headers once their bytes are available.
    if (size <= 0n || size > remaining) return false;
    remaining -= size;
    return r.bytes.prefetchRange(off, size, reserveReads, batchReads, optional);
  };
  const link = segments.find(s => s.name === '__LINKEDIT');
  const valid = dc && dc.size >= 28 && dc.offset + dc.size <= r.length;
  // #10239: reserve demand reads for the first chain and a later bind.
  // REG-MACHO-SPARSE-LINK / REG-MACHO-SPARSE-SYMBOLS
  // (tests/chained-imports-unwind-budget.test.mjs): a 70 MiB LINKEDIT
  // cannot be staged whole. Fetch declared tables before replaying 4,096
  // nlist entries or 64 chain pages. All reads still use the sparse cache.
  const whole = fullMetadata && valid && link && link.fileOffset <= BigInt(dc.offset)
    && link.fileOffset + link.fileSize >= BigInt(dc.offset + dc.size)
    && link.fileSize <= remaining;
  if (whole) {
    if (!stage(link.fileOffset, link.fileSize, 2)) {
      // REG-T3-OPTIONAL-INIT (tests/chained-imports-unwind-budget.test.mjs):
      // the required fixups version starts LINKEDIT at 0x10000. Demand
      // it first so n_type at 0x10604 shares that read and the header
      // plus both chain pages still fit four reads without borrowing a retry.
      if (BigInt(dc.offset) === link.fileOffset) r.u32(dc.offset);
      return;
    }
  } else {
    if (valid && !stage(BigInt(dc.offset), BigInt(dc.size), 2)) return;
    if (fullMetadata) {
      for (const st of symtabs.slice(0, 8)) {
        const size = st.nsyms * (image.bits === 64 ? 16 : 12);
        if (st.symoff + size > r.length || st.stroff + st.strsize > r.length) continue;
        if (size >= 65536) stage(BigInt(st.symoff), BigInt(size), 2);
        // REG-T3-READ-RESERVE (tests/chained-imports-unwind-budget.test.mjs):
        // "_only" at 0x10001 and 1,023 N_STAB rows fit seven reads. Bring
        // in only the requested name window. A crossing name requests more.
        if (st.strsize >= 65536 && st.nsyms) stage(BigInt(st.stroff), BigInt(st.strsize), 2, 0);
      }
      if (functionStarts?.size >= 65536) stage(BigInt(functionStarts.offset), BigInt(functionStarts.size), 2);
    }
  }
  if (!valid) {
    const unwind = fullMetadata && image.sections.find(s => s.name === '__unwind_info');
    if (unwind?.fileSize >= 65536n) stage(unwind.fileOffset, unwind.fileSize, 2);
    return;
  }
  // REG-MACHO-LARGE-IMAGE (tests/macho-large-image-metadata.test.mjs):
  // A million one-byte starts exhaust the object budget before any chain.
  // Use the byte count as an upper bound only for speculative reads. If the
  // actual starts fit, the parser can still request the chain pages on demand.
  if (fullMetadata && functionStarts?.size > Math.min(budget.remaining('records'), budget.remaining('objects'))) return;
  if (r.u32(dc.offset) !== 0) return;
  const starts = dc.offset + r.u32(dc.offset + 4);
  if (starts + 4 + 4 * segments.length > dc.offset + dc.size || r.u32(starts) !== segments.length) return;
  const unwind = fullMetadata && image.sections.find(s => s.name === '__unwind_info');
  if (unwind) stage(unwind.fileOffset, unwind.fileSize);
  const init = fullMetadata && image.sections.find(s => (s.flags & 0xff) === S_INIT_FUNC_OFFSETS);
  // REG-T3-OPTIONAL-INIT (tests/chained-imports-unwind-budget.test.mjs):
  // at 2,066 records the binds can leave no record for the slot at
  // 0x4100. Offer its first word after the chain batch, never require it
  // until parseInitFuncOffsets has charged the corresponding record.
  let optional = init && init.fileSize >= 4n && init.fileSize <= remaining
    ? { start:init.fileOffset, end:init.fileOffset + 4n } : null;
  if (init) stage(init.fileOffset, init.fileSize);
  // REG-MACHO-DENSE-CHAINS (tests/chained-imports-unwind-budget.test.mjs):
  // coalesce contiguous __DATA_CONST and __DATA pages so the last bind
  // after 64 dense pages needs no second walk. Never bridge a file gap.
  let run = null;
  for (let i = 0; i < segments.length; ++i) {
    const rel = r.u32(starts + 4 + i * 4);
    const seg = segments[i];
    if (!rel) continue;
    if (seg.perms.execute || !seg.fileSize || starts + rel + 22 > dc.offset + dc.size) {
      optional = null;
      continue;
    }
    const p = starts + rel, size = r.u32(p), pageSize = r.u16(p + 4), pages = r.u16(p + 20);
    if ((pageSize !== 4096 && pageSize !== 16384) || 22 + pages * 2 > size || p + size > dc.offset + dc.size
        || r.u64(p + 8) !== seg.address - image.imageBase) {
      optional = null;
      continue;
    }
    const length = BigInt(pages * pageSize);
    const bytes = length < seg.fileSize ? length : seg.fileSize;
    if (run && run.offset + run.size === seg.fileOffset && run.size + bytes <= remaining) {
      run.size += bytes;
    } else {
      if (run && !stage(run.offset, run.size)) optional = null;
      run = { offset:seg.fileOffset, size:bytes };
    }
  }
  if (!run) return;
  // REG-T3-LIFECYCLE-RESERVE (tests/chained-imports-unwind-budget.test.mjs):
  // with 2,067 records, the fifth read belongs to the pointer at 0x4200.
  // Only probe 0x4100 if the chain batch and cache already cover all
  // earlier pointer sections. Defer to demand for separate dyld streams.
  if (optional && !dyldInfos.length && !exportsTrie) {
    for (const section of image.sections) {
      const type = section.flags & 0xff;
      if (type !== S_MOD_INIT_FUNC_POINTERS && type !== S_MOD_TERM_FUNC_POINTERS
          && type !== S_INTERPOSING && !(section.segment === '__DATA' && section.name === '__interpose')) continue;
      const start = section.fileOffset, end = start + section.fileSize;
      if (start >= run.offset && end <= run.offset + run.size) continue;
      if (r.bytes.missingSpans(start, end).length) { optional = null; break; }
    }
  } else optional = null;
  stage(run.offset, run.size, 0, Infinity, optional);
}

function validateMappedRange(label, address, size, fileOffset, fileSize, image) {
  const inputSize = BigInt(image.bytes?.length ?? image.fileSize ?? 0);
  const vmLimit = 1n << BigInt(image.bits);
  if (address >= vmLimit || size >= vmLimit || address > vmLimit - size) throw new Error(`${label} VM range exceeds ${image.bits}-bit address space`);
  if (fileSize > size) throw new Error(`${label} file size exceeds VM size`);
  if (fileOffset > inputSize || fileSize > inputSize - fileOffset) throw new Error(`${label} file range exceeds input`);
  return { vmEnd: address + size, fileEnd: fileOffset + fileSize };
}

function validateSectionRange(label, saddr, ssize, fileOffset, fileSize, seg, image, zeroFill, sflags = 0) {
  if (saddr < seg.address || saddr > seg.address + seg.size || ssize > seg.address + seg.size - saddr) throw new Error(`${label} VM range escapes parent segment`);
  if (!zeroFill && fileSize > 0n) {
    if (fileOffset < seg.fileOffset || fileOffset > seg.fileOffset + seg.fileSize || fileSize > seg.fileOffset + seg.fileSize - fileOffset) throw new Error(`${label} file range escapes parent segment`);
    // #8962 — Parent-segment byte provenance is authoritative for ordinary
    // file-backed sections. A section in a file-backed parent segment must
    // resolve each VM byte to the *same* file byte its parent maps at that
    // virtual address; that is, its file offset must equal
    // `seg.fileOffset + (saddr - seg.address)`. The independent containment
    // check above allows a section to claim different file bytes for the same
    // VM range. Because BinaryImage's narrower-mapping precedence (#970)
    // legitimately prefers the section over the segment when both describe
    // consistent bytes, a contradictory section silently redirects virtual
    // reads (and therefore `LC_MAIN`) to a different file span. Fail closed on
    // any such contradiction. Only S_REGULAR (SECTION_TYPE 0) sections are
    // covered: other section types (thread-local, attributes, `S_ATTR_OFF`,
    // and related) may legitimately not follow the ordinary file-backed
    // layout. A zero-fileSize section has no file provenance to enforce.
    if (seg.fileSize > 0n && fileSize > 0n && (sflags & 0xff) === 0) {
      const expectedFileOffset = seg.fileOffset + (saddr - seg.address);
      if (fileOffset !== expectedFileOffset) {
        const error = new Error(`${label} file offset 0x${fileOffset.toString(16)} contradicts parent segment ${seg.name || '?'} byte provenance at VM 0x${saddr.toString(16)} (expected 0x${expectedFileOffset.toString(16)})`);
        error.code = 'MACHO_SECTION_CONTRADICTS_PARENT_MAPPING';
        throw error;
      }
    }
    validateMappedRange(label, saddr, ssize, fileOffset, fileSize, image);
  } else if (!zeroFill && fileOffset > 0n) {
    const inputSize = BigInt(image.bytes?.length ?? image.fileSize ?? 0);
    if (fileOffset > inputSize) {
      markMachOMetadataPartial(image, 'section-file-offset-out-of-range');
      image.warnings.push(`${label} file offset 0x${fileOffset.toString(16)} exceeds input size`);
    }
  }
}

// A file-backed segment owns canonical bytes for [address, address + fileSize).
// Two file-backed segments whose ownership extents intersect must agree on the
// file offsets for the shared range, or the same VM address resolves to
// different bytes depending on load-command order (#7064). Fail closed instead
// of letting insertion order pick a winner.
function rejectAmbiguousSegmentOwnership(image, label, address, fileOffset, fileSize, size) {
  // A segment with no file-backed bytes is transparent: a zero-fill-only
  // mapping may legitimately overlap a file-backed segment. Once both
  // segments carry bytes, however, their complete VM extents are ownership
  // claims. Compare every sub-interval so a zero-fill tail cannot hide
  // another segment's file-backed bytes (#7064).
  if (fileSize === 0n) return;
  const newVmEnd = address + size;
  const newFileEnd = address + fileSize;
  for (const existing of image.segments) {
    if (existing.fileSize === 0n) continue;
    const existingVmEnd = existing.address + existing.size;
    const overlapStart = address > existing.address ? address : existing.address;
    const overlapEnd = newVmEnd < existingVmEnd ? newVmEnd : existingVmEnd;
    if (overlapStart >= overlapEnd) continue;
    const boundaries = [...new Set([
      overlapStart,
      overlapEnd,
      newFileEnd,
      existing.address + existing.fileSize,
    ].filter((point) => point > overlapStart && point < overlapEnd))].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    const points = [overlapStart, ...boundaries, overlapEnd];
    for (let i = 0; i + 1 < points.length; i++) {
      const point = points[i];
      const newFileBacked = point < newFileEnd;
      const oldFileBacked = point < existing.address + existing.fileSize
        && point >= existing.address;
      if (!newFileBacked && !oldFileBacked) continue;
      if (newFileBacked !== oldFileBacked) {
        const error = new Error(`${label} VM range overlaps segment ${existing.name || '?'} with ambiguous file/zero ownership`);
        error.code = 'MACHO_SEGMENT_VM_OVERLAP';
        throw error;
      }
      const newOffset = fileOffset + (point - address);
      const oldOffset = existing.fileOffset + (point - existing.address);
      if (newOffset !== oldOffset) {
        const error = new Error(`${label} VM range overlaps segment ${existing.name || '?'} with a different file mapping`);
        error.code = 'MACHO_SEGMENT_VM_OVERLAP';
        throw error;
      }
    }
  }
}

const MAX_OBJECT_SECTION_RELOCS = 200_000;
const MAX_RAW_SYMBOL_NAME_BYTES = 8 * 1024 * 1024;
const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_ARM64_32 = 0x0200000c;

function readRawMachOSymbolNames(r, symtabs, bits, budget = null, maxSymbols = 200_000, maxDecodedBytes = MAX_RAW_SYMBOL_NAME_BYTES) {
  const names = [];
  if (!Array.isArray(symtabs) || symtabs.length === 0) return names;
  const st = symtabs[0];
  const entrySize = bits === 64 ? 16 : 12;
  const nsyms = Math.min(st.nsyms >>> 0, maxSymbols);
  if (nsyms === 0 || st.symoff + nsyms * entrySize > r.length || st.stroff > r.length) return names;
  const strEnd = Math.min(r.length, st.stroff + (st.strsize >>> 0));
  const intern = new Map();
  let decodedBytes = 0;
  for (let i = 0; i < nsyms; i++) {
    if (budget && !budget.take({ inputBytes: entrySize, operations: 1 }, 'raw-symbol-entry')) break;
    const strx = r.u32(st.symoff + i * entrySize);
    if (strx > 0 && st.stroff + strx < strEnd) {
      if (intern.has(strx)) {
        names.push(intern.get(strx));
      } else {
        const remaining = maxDecodedBytes - decodedBytes;
        if (remaining <= 0) {
          names.push('');
          continue;
        }
        const strStart = st.stroff + strx;
        let maxLen = Math.min(strEnd - strStart, remaining);
        if (budget) {
          const remIn = budget.remaining('inputBytes');
          const remStr = Math.floor(budget.remaining('stringBytes') / 2);
          maxLen = Math.min(maxLen, remIn, remStr + 1);
          if (maxLen <= 0) {
            budget.take(remIn <= 0 ? { inputBytes: 1 } : { stringBytes: 1 }, 'raw-symbol-name');
            break;
          }
        }
        const decoded = r.cstring(strStart, maxLen);
        if (budget) {
          const strBytes = decoded.length * 2;
          if (!budget.take({ inputBytes: decoded.length + 1, stringBytes: strBytes, objects: 1, estimatedHeapBytes: strBytes + 32 }, 'raw-symbol-name')) {
            break;
          }
        }
        decodedBytes += decoded.length + 1;
        intern.set(strx, decoded);
        names.push(decoded);
      }
    } else {
      names.push('');
    }
  }
  return names;
}

// The relocation's symbol index identifies an exact table slot. A same-named
// definition elsewhere in the image must not turn an undefined link symbol
// into a concrete address; common symbols carry a size, not a definition.
function objectBranchSymbolDefinition(r, symtabs, sections, index, symbol) {
  const st = symtabs.length === 1 ? symtabs[0] : null;
  if (!st || index >= st.nsyms || st.symoff + st.nsyms * 16 > r.length
      || st.stroff + st.strsize > r.length || !/^[!-~]{1,256}$/.test(symbol || '')) return null;
  const pos = st.symoff + index * 16;
  const strx = r.u32(pos);
  if (strx === 0 || strx + symbol.length >= st.strsize || r.u8(st.stroff + strx + symbol.length) !== 0) return null;
  const type = r.u8(pos + 4), ordinal = r.u8(pos + 5), value = r.u64(pos + 8);
  if (type === 0x01 && ordinal === 0) return value === 0n ? 'undefined-external' : 'common';
  if ((type & ~0x11) !== 0x0e) return null;
  const owner = sections[ordinal - 1];
  return owner && value >= owner.address && value < owner.address + owner.size ? 'defined-in-object' : null;
}

function parseObjectRelocations(r, symtabs, image, bits, sharedBudget = null) {
  const budget = ensureMachOMetadataBudget(image, sharedBudget);
  const sectionsWithRelocs = image.sections.filter((sec) => sec && sec.nreloc > 0);
  if (sectionsWithRelocs.length === 0) return;
  const rawNames = readRawMachOSymbolNames(r, symtabs, bits, budget);
  const is64 = bits === 64;
  const arch = String(image.arch || image.architecture || '').toLowerCase();
  const isArm64 = arch === 'arm64'
    || arch === 'arm64e'
    || arch === 'arm64_32'
    || image.metadata?.cpu === CPU_TYPE_ARM64
    || image.metadata?.cpu === CPU_TYPE_ARM64_32;
  for (const sec of sectionsWithRelocs) {
    const reloff = sec.reloff >>> 0;
    const declared = sec.nreloc >>> 0;
    if (reloff >= r.length) {
      image.warnings.push(`section ${sec.name} relocation table at ${reloff} exceeds image size ${r.length}`);
      continue;
    }
    const maxFitting = Math.floor((r.length - reloff) / 8);
    if (declared > maxFitting) {
      image.warnings.push(`section ${sec.name} relocation table (${declared} entries) is truncated to ${maxFitting}`);
    }
    const count = Math.min(declared, maxFitting, MAX_OBJECT_SECTION_RELOCS);
    const baseAddr = typeof sec.address === 'bigint' ? sec.address : BigInt(sec.address ?? 0);
    const secSize = typeof sec.size === 'bigint' ? sec.size : BigInt(sec.size ?? 0);
    const maxAddr = is64 ? 0xffffffffffffffffn : 0xffffffffn;
    for (let i = 0; i < count; i++) {
      if (!budget.take({ records: 1, objects: 1, operations: 1, estimatedHeapBytes: 96 }, 'object-relocation')) break;
      const p = reloff + i * 8;
      const rawAddrU32 = r.u32(p);
      if (!is64 && (rawAddrU32 & 0x80000000) !== 0) continue;
      const rAddress = r.i32(p);
      if (rAddress < 0) continue;
      const rAddrBig = BigInt(rAddress);
      if (rAddrBig >= secSize || baseAddr + rAddrBig > maxAddr) {
        markMachOMetadataPartial(image, 'object-relocation-address-out-of-range');
        budget.warn(`section ${sec.name} relocation ${i} r_address 0x${rAddress.toString(16)} exceeds section bounds or ${bits}-bit address space`);
        continue;
      }
      const rInfo = r.u32(p + 4);
      const symbolIndex = r.littleEndian ? (rInfo & 0xffffff) : (rInfo >>> 8);
      const pcrel = !!((rInfo >>> (r.littleEndian ? 24 : 7)) & 1);
      const length = (rInfo >>> (r.littleEndian ? 25 : 5)) & 3;
      const extern = !!((rInfo >>> (r.littleEndian ? 27 : 4)) & 1);
      const type = r.littleEndian ? ((rInfo >>> 28) & 0xf) : (rInfo & 0xf);
      const isAddend = isArm64 && type === 10 && !extern;
      const addend = isAddend
        ? ((symbolIndex & 0x800000) ? (symbolIndex - 0x1000000) : symbolIndex)
        : 0;
      let symbol = null;
      if (isAddend) {
        symbol = null;
      } else if (extern) {
        const name = rawNames[symbolIndex];
        symbol = typeof name === 'string' && name.length > 0 ? name : null;
      } else if (symbolIndex >= 1 && symbolIndex <= image.sections.length) {
        const target = image.sections[symbolIndex - 1];
        if (target) {
          symbol = target.segment && target.name ? `${target.segment},${target.name}` : (target.name || null);
        }
      }
      const symbolDefinition = isArm64 && is64 && extern && type === 2 && symbol
        ? objectBranchSymbolDefinition(r, symtabs, image.sections, symbolIndex, symbol) : null;
      image.relocations.push({
        ...(symbolDefinition ? { symbolDefinition } : {}),
        address: baseAddr + BigInt(rAddress),
        section: sec.name || '',
        segment: sec.segment || '',
        type,
        extern,
        symbolIndex,
        symbol,
        ...(isAddend ? { isAddend: true, addend } : {}),
        pcrel,
        length,
      });
    }
  }
}

function parseSegment64(r, p, cmdsize, image, order, sharedBudget = null) {
  const budget = ensureMachOMetadataBudget(image, sharedBudget);
  if (cmdsize < 72) throw new Error(`invalid LC_SEGMENT_64 size ${cmdsize}`);
  const name = r.ascii(p + 8, 16);
  const address = r.u64(p + 24);
  const size = r.u64(p + 32);
  const fileOffset = r.u64(p + 40);
  const fileSize = r.u64(p + 48);
  const initprot = r.i32(p + 60);
  const nsects = r.u32(p + 64);
  if (nsects > Math.floor((cmdsize - 72) / 80)) throw new Error(`invalid section count ${nsects}`);
  const flags = r.u32(p + 68);
  if (!budget.take({ objects: 1, operations: 1 + image.segments.length, estimatedHeapBytes: 256 }, 'segment')) return;
  validateMappedRange(`segment ${name}`, address, size, fileOffset, fileSize, image);
  rejectAmbiguousSegmentOwnership(image, `segment ${name}`, address, fileOffset, fileSize, size);
  const seg = image.addSegment({ name, address, size, fileOffset, fileSize, perms: vmPerms(initprot), flags, source: 'LC_SEGMENT_64' });
  order.push(seg);
  let q = p + 72;
  for (let i = 0; i < nsects; i++, q += 80) {
    if (!budget.take({ objects: 1, operations: 1, estimatedHeapBytes: 320 }, 'segment-section')) break;
    r.check(q, 80);
    const sectname = r.ascii(q, 16);
    const segname = r.ascii(q + 16, 16);
    const saddr = r.u64(q + 32);
    const ssize = r.u64(q + 40);
    const offset = r.u32(q + 48);
    const align = r.u32(q + 52);
    if (align >= 64) {
      markMachOMetadataPartial(image, 'section-align-invalid');
      image.warnings.push(`section ${sectname} has invalid alignment exponent ${align}`);
    }
    const reloff = r.u32(q + 56);
    const nreloc = r.u32(q + 60);
    const sflags = r.u32(q + 64);
    const zeroFill = (sflags & 0xff) === 1 || (sflags & 0xff) === 0x0c || (sflags & 0xff) === 0x12;
    const sectionFileOffset = BigInt(offset), sectionFileSize = zeroFill ? 0n : ssize;
    validateSectionRange(`section ${sectname}`, saddr, ssize, sectionFileOffset, sectionFileSize, seg, image, zeroFill, sflags);
    const secType = sflags & 0xff;
    const isCodeSection = Boolean(sflags & (0x80000000 | 0x400)) || secType === 0x8;
    const basePerms = vmPerms(initprot);
    const secPerms = { ...basePerms, execute: basePerms.execute && isCodeSection };
    const sec = image.addSection({ name: sectname, segment: segname, address: saddr, size: ssize, fileOffset: sectionFileOffset, fileSize: sectionFileSize, perms: secPerms, flags: sflags, index: image.sections.length + 1 });
    if (sec && nreloc > 0) { sec.reloff = reloff; sec.nreloc = nreloc; }
  }
}

function requireExactCommandSize(actual, expected, label) {
  if (actual !== expected) throw new Error(`invalid ${label} size ${actual}; expected exactly ${expected}`);
}

function parseSegment32(r, p, cmdsize, image, order, sharedBudget = null) {
  const budget = ensureMachOMetadataBudget(image, sharedBudget);
  if (cmdsize < 56) throw new Error(`invalid LC_SEGMENT size ${cmdsize}`);
  const name = r.ascii(p + 8, 16);
  const address = BigInt(r.u32(p + 24));
  const size = BigInt(r.u32(p + 28));
  const fileOffset = BigInt(r.u32(p + 32));
  const fileSize = BigInt(r.u32(p + 36));
  const initprot = r.i32(p + 44);
  const nsects = r.u32(p + 48);
  if (nsects > Math.floor((cmdsize - 56) / 68)) throw new Error(`invalid section count ${nsects}`);
  const flags = r.u32(p + 52);
  if (!budget.take({ objects: 1, operations: 1 + image.segments.length, estimatedHeapBytes: 256 }, 'segment')) return;
  validateMappedRange(`segment ${name}`, address, size, fileOffset, fileSize, image);
  rejectAmbiguousSegmentOwnership(image, `segment ${name}`, address, fileOffset, fileSize, size);
  const seg = image.addSegment({ name, address, size, fileOffset, fileSize, perms: vmPerms(initprot), flags, source: 'LC_SEGMENT' });
  order.push(seg);
  let q = p + 56;
  for (let i = 0; i < nsects; i++, q += 68) {
    if (!budget.take({ objects: 1, operations: 1, estimatedHeapBytes: 320 }, 'segment-section')) break;
    r.check(q, 68);
    const sectname = r.ascii(q, 16);
    const segname = r.ascii(q + 16, 16);
    const saddr = BigInt(r.u32(q + 32));
    const ssize = BigInt(r.u32(q + 36));
    const offset = r.u32(q + 40);
    const align = r.u32(q + 44);
    if (align >= 64) {
      markMachOMetadataPartial(image, 'section-align-invalid');
      image.warnings.push(`section ${sectname} has invalid alignment exponent ${align}`);
    }
    const reloff = r.u32(q + 48);
    const nreloc = r.u32(q + 52);
    const sflags = r.u32(q + 56);
    const zeroFill = (sflags & 0xff) === 1 || (sflags & 0xff) === 0x0c || (sflags & 0xff) === 0x12;
    const sectionFileOffset = BigInt(offset), sectionFileSize = zeroFill ? 0n : ssize;
    validateSectionRange(`section ${sectname}`, saddr, ssize, sectionFileOffset, sectionFileSize, seg, image, zeroFill, sflags);
    const secType = sflags & 0xff;
    const isCodeSection = Boolean(sflags & (0x80000000 | 0x400)) || secType === 0x8;
    const basePerms = vmPerms(initprot);
    const secPerms = { ...basePerms, execute: basePerms.execute && isCodeSection };
    const sec = image.addSection({ name: sectname, segment: segname, address: saddr, size: ssize, fileOffset: sectionFileOffset, fileSize: sectionFileSize, perms: secPerms, flags: sflags, index: image.sections.length + 1 });
    if (sec && nreloc > 0) { sec.reloff = reloff; sec.nreloc = nreloc; }
  }
}

function parseDylib(r, p, cmdsize, image, isId) {
  const nameoff = r.u32(p + 8);
  if (nameoff < 24 || nameoff >= cmdsize) throw new Error(`invalid dylib name offset ${nameoff}`);
  const span = r.bytes.subarray(p + nameoff, p + cmdsize);
  if (span.indexOf(0) === -1) throw new Error('unterminated dylib name');
  const name = r.cstring(p + nameoff, cmdsize - nameoff);
  if (isId) image.metadata.installName = name;
  else if (name) image.libraries.push(name);
}
function parseBuildVersion(r, p, cmdsize, image, budget) {
  const ntools = r.u32(p + 20);
  const required = 24 + ntools * 8;
  if (!Number.isSafeInteger(required) || required > cmdsize) {
    throw new Error(`invalid LC_BUILD_VERSION ntools ${ntools}; requires at least ${required} bytes, got ${cmdsize}`);
  }
  const platform = r.u32(p + 8);
  const minos = r.u32(p + 12);
  const sdk = r.u32(p + 16);
  const tools = [];
  for (let i = 0; i < ntools; i++) {
    if (!budget.take({ records: 1, objects: 1, operations: 2, estimatedHeapBytes: 128 }, 'build-tool-version')) break;
    const q = p + 24 + i * 8, rawVersion = r.u32(q + 4);
    tools.push({ tool: r.u32(q), version: version32(rawVersion), rawVersion });
  }
  image.metadata.buildVersion = {
    platform, platformName: platformName(platform), minos: version32(minos), sdk: version32(sdk), source: 'LC_BUILD_VERSION',
    ntools, tools, toolsComplete: tools.length === ntools, provenanceVerified: false,
  };
  image.platform = platformName(platform) || image.platform;
}

function parseLegacyVersionMin(r, p, cmd, image) {
  if (image.metadata.buildVersion?.source === 'LC_BUILD_VERSION') return;
  const platform = cmd === LC_VERSION_MIN_MACOSX ? 1 : cmd === LC_VERSION_MIN_IPHONEOS ? 2 : cmd === LC_VERSION_MIN_TVOS ? 3 : 4;
  image.metadata.buildVersion = { platform, platformName: platformName(platform), minos: version32(r.u32(p + 8)), sdk: version32(r.u32(p + 12)), source: 'LC_VERSION_MIN' };
  image.platform = platformName(platform) || image.platform;
}

function parseThreadEntrypoint(r, p, cmdsize, cpu, bits) {
  const end = p + cmdsize;
  let q = p + 8;
  while (q + 8 <= end) {
    const flavor = r.u32(q);
    const count = r.u32(q + 4);
    const state = q + 8;
    const stateBytes = count * 4;
    if (!Number.isSafeInteger(stateBytes) || stateBytes < 0 || state + stateBytes > end) return null;
    const arch = cpuName(cpu);
    if ((arch === 'arm64' || arch === 'arm64_32') && flavor === ARM_THREAD_STATE64 && count === ARM_THREAD_STATE64_COUNT) return r.u64(state + ARM_THREAD_STATE64_PC_OFFSET);
    if (arch === 'x86_64' && flavor === X86_THREAD_STATE64 && count === X86_THREAD_STATE64_COUNT) return r.u64(state + X86_THREAD_STATE64_RIP_OFFSET);
    if (arch === 'x86' && bits === 32 && flavor === X86_THREAD_STATE32 && count >= X86_THREAD_STATE32_COUNT) return BigInt(r.u32(state + X86_THREAD_STATE32_EIP_OFFSET));
    if (arch === 'arm' && bits === 32 && flavor === ARM_THREAD_STATE && count === ARM_THREAD_STATE_COUNT) return BigInt(r.u32(state + ARM_THREAD_STATE_PC_OFFSET));
    q = state + stateBytes;
  }
  return null;
}

function parseDyldInfo(r, p) {
  return {
    rebase: { offset: r.u32(p + 8), size: r.u32(p + 12) },
    bind: { offset: r.u32(p + 16), size: r.u32(p + 20) },
    weakBind: { offset: r.u32(p + 24), size: r.u32(p + 28) },
    lazyBind: { offset: r.u32(p + 32), size: r.u32(p + 36) },
    export: { offset: r.u32(p + 40), size: r.u32(p + 44) },
  };
}

const INDIRECT_TARGET_INVALID = Symbol('indirect-target-invalid');
const INDIRECT_TARGET_STOP = Symbol('indirect-target-stop');

function parseSymbolTable(r, st, image, bits, sharedBudget = null) {
  const budget = ensureMachOMetadataBudget(image, sharedBudget);
  // Intern decoded N_INDR target strings by string-table offset so repeated
  // aliases share one immutable string instead of rescanning/redecoding and
  // retaining a fresh copy per record (the retained-target budget bypass).
  const indirectTargets = new Map();
  const ent = bits === 64 ? 16 : 12;
  if (st.symoff + st.nsyms * ent > r.length || st.stroff + st.strsize > r.length) {
    markMachOMetadataPartial(image, 'symbol-table-truncated');
    image.warnings.push('Mach-O symbol table is truncated'); return;
  }
  const knownSectionOrdinals = new Set();
  for (const section of image.sections) {
    if (section && section.index >= 1) knownSectionOrdinals.add(section.index);
  }
  let minUnterminatedStrx = Infinity;
  const strEnd = st.stroff + st.strsize;
  const isResident = r.view !== null && st.symoff + st.nsyms * ent <= r.bytes.byteLength && strEnd <= r.bytes.byteLength;
  const rBytes = isResident ? r.bytes : null;
  const rNodeBuf = (isResident && HAS_NODE_BUFFER) ? Buffer.from(rBytes.buffer, rBytes.byteOffset, rBytes.byteLength) : null;
  const rView = isResident ? r.view : null;
  const rLE = r.littleEndian;
  const symRecordCost = { inputBytes: ent, records: 1, objects: 1, operations: 2, estimatedHeapBytes: 224 };
  const symScanCost = { inputBytes: 0 };
  const symNameCost = { stringBytes: 0, estimatedHeapBytes: 0 };
  for (let i = 0; i < st.nsyms; i++) {
    if (!budget.take(symRecordCost, 'symbol-record')) break;
    const p = st.symoff + i * ent;
    const type = isResident ? rBytes[p + 4] : r.u8(p + 4);
    if (type & 0xe0) continue;
    const strx = isResident ? rView.getUint32(p, rLE) : r.u32(p);
    const sect = isResident ? rBytes[p + 5] : r.u8(p + 5);
    const desc = isResident ? rView.getUint16(p + 6, rLE) : r.u16(p + 6);
    const value = isResident
      ? (bits === 64 ? rView.getBigUint64(p + 8, rLE) : BigInt(rView.getUint32(p + 8, rLE)))
      : (bits === 64 ? r.u64(p + 8) : BigInt(r.u32(p + 8)));
    let name = '';
    if (strx >= st.strsize) {
      markMachOMetadataPartial(image, 'symbol-name-index-out-of-range');
      budget.warn(`Mach-O symbol ${i} has n_strx ${strx} outside string table`);
      continue;
    }
    // Bounded first-NUL scan rather than materializing the whole suffix: on a
    // sparse backing the old `subarray(strx, strsize).indexOf(0)` copied the
    // entire remaining string table once per symbol (O(nsyms x strsize), #8651).
    if (strx >= minUnterminatedStrx) {
      markMachOMetadataPartial(image, 'symbol-name-not-terminated');
      budget.warn(`Mach-O symbol ${i} name has no NUL terminator before string-table end`);
      continue;
    }
    const nameStart = st.stroff + strx;
    let nameEnd;
    if (isResident) {
      const idx = rBytes.indexOf(0, nameStart);
      nameEnd = (idx < 0 || idx >= strEnd) ? -1 : idx;
    } else {
      // REG-T3-PREFETCH (tests/chained-imports-unwind-budget.test.mjs):
      // demand the first byte of "_only" at 0x4001 before scanning. A
      // 4 KiB probe there would incorrectly require byte 0x5000 as well.
      if (r.bytes.prefetchRange && st.strsize >= 65536) r.u8(nameStart);
      nameEnd = r.findZero(nameStart, strEnd);
    }
    const scannedBytes = nameEnd < 0 ? (st.strsize - strx) : (nameEnd - nameStart + 1);
    symScanCost.inputBytes = scannedBytes;
    if (!budget.take(symScanCost, 'symbol-name-scan')) break;
    if (nameEnd < 0) {
      if (strx < minUnterminatedStrx) minUnterminatedStrx = strx;
      markMachOMetadataPartial(image, 'symbol-name-not-terminated');
      budget.warn(`Mach-O symbol ${i} name has no NUL terminator before string-table end`);
      continue;
    }
    // An empty name at n_strx==0 is the string-table sentinel, not a malformed
    // symbol. Keep the existing behavior for any other valid empty entry too.
    if (nameEnd === nameStart) continue;
    name = isResident ? decodeResidentUtf8(rBytes, nameStart, nameEnd, rNodeBuf) : r.decodeString(nameStart, nameEnd);
    if (!name) continue;
    const strBytes = name.length * 2;
    symNameCost.stringBytes = strBytes;
    symNameCost.estimatedHeapBytes = strBytes + 32;
    if (!budget.take(symNameCost, 'symbol-name')) break;
    const ntype = type & 0x0e;
    const external = !!(type & 1);
    if (ntype === 0x0a) {
      if (value > BigInt(Number.MAX_SAFE_INTEGER) || value >= BigInt(st.strsize)) {
        markMachOMetadataPartial(image, 'indirect-symbol-target-out-of-range');
        budget.warn(`Mach-O indirect symbol ${i} n_value ${value} is outside the string table`);
        continue;
      }
      const targetIndex = Number(value);
      let cached = indirectTargets.get(targetIndex);
      if (cached === undefined) {
        if (targetIndex >= minUnterminatedStrx) {
          cached = INDIRECT_TARGET_INVALID;
        } else {
          const targetStart = st.stroff + targetIndex;
          const maxScan = Math.min(strEnd - targetStart, budget.remaining('inputBytes'));
          let targetEnd = -1;
          if (maxScan > 0) {
            if (isResident) {
              const idx = rBytes.indexOf(0, targetStart);
              targetEnd = (idx < 0 || idx >= targetStart + maxScan) ? -1 : idx;
            } else {
              targetEnd = r.findZero(targetStart, targetStart + maxScan);
            }
          }
          const scannedBytes = targetEnd < 0 ? maxScan : (targetEnd - targetStart + 1);
          symScanCost.inputBytes = scannedBytes;
          if (targetEnd < 0 && targetStart + maxScan < strEnd) {
            if (scannedBytes > 0) budget.take(symScanCost, 'symbol-indirect-target-scan');
            if (!budget.stopped) budget.take({ inputBytes: 1 }, 'symbol-indirect-target-scan');
            cached = INDIRECT_TARGET_STOP;
          } else if (!budget.take(symScanCost, 'symbol-indirect-target-scan')) {
            cached = INDIRECT_TARGET_STOP;
          } else if (targetEnd < 0) {
            if (targetIndex < minUnterminatedStrx) minUnterminatedStrx = targetIndex;
            cached = INDIRECT_TARGET_INVALID;
          } else {
            const target = isResident ? decodeResidentUtf8(rBytes, targetStart, targetEnd, rNodeBuf) : r.decodeString(targetStart, targetEnd);
            if (target && !budget.take({
              stringBytes: target.length * 2,
              estimatedHeapBytes: target.length * 2 + 32,
            }, 'symbol-indirect-target')) cached = INDIRECT_TARGET_STOP;
            else cached = target;
          }
        }
        if (cached !== INDIRECT_TARGET_STOP) indirectTargets.set(targetIndex, cached);
      }
      if (cached === INDIRECT_TARGET_STOP) break;
      if (cached === INDIRECT_TARGET_INVALID) {
        markMachOMetadataPartial(image, 'indirect-symbol-target-not-terminated');
        budget.warn(`Mach-O indirect symbol ${i} target name has no NUL terminator before string-table end`);
        continue;
      }
      image.symbols.push({
        name,
        address: 0n,
        size: null,
        common: false,
        kind: 'indirect',
        indirectTarget: cached,
        binding: external ? 'global' : 'local',
        defined: false,
        sectionIndex: sect, desc, source: 'LC_SYMTAB',
      });
      continue;
    }
    const isUndefinedType = ntype === 0;
    const isPreboundUndefined = ntype === N_PBUD;
    const sectionOrdinalKnown = sect >= 1 && knownSectionOrdinals.has(sect);
    if (ntype === N_SECT && !sectionOrdinalKnown) {
      // Keep the newer specific reason while retaining the historical reason
      // consumed by the phase12 adversarial contract.
      markMachOMetadataPartial(image, 'symbol-invalid-section-index');
      markMachOMetadataPartial(image, 'symbol-section-index-out-of-range');
      budget.warn(`Mach-O section symbol ${i} n_sect ${sect} does not resolve to a parsed section`);
      continue;
    }
    // For N_UNDF with non-zero n_value, Mach-O defines a tentative/common
    // symbol: n_value is the requested byte size, never a VM address.
    const commonSymbol = isUndefinedType && value !== 0n;
    const undefinedSymbol = isUndefinedType && !commonSymbol;
    const sym = {
      name,
      address: (isUndefinedType || isPreboundUndefined) ? 0n : value,
      size: commonSymbol ? value : null,
      common: commonSymbol,
      kind: ntype === 0x0e ? 'section' : commonSymbol ? 'common' : (undefinedSymbol || isPreboundUndefined) ? 'undefined' : 'other',
      binding: external ? 'global' : 'local',
      defined: !isUndefinedType && !isPreboundUndefined,
      sectionIndex: sect, desc, source: 'LC_SYMTAB',
    };
    image.symbols.push(sym);
    if (undefinedSymbol && external) {
      const ordinal = (desc >>> 8) & 0xff;
      image.imports.push({ name, library: dylibForOrdinal(image, ordinal), ordinal, weak: !!(desc & 0x40), source: 'symbol-table', sites: [] });
    } else if (!isUndefinedType && !isPreboundUndefined && external && (ntype === N_SECT || value !== 0n)) {
      image.exports.push({ name, address: value, kind: 'symbol', source: 'symbol-table' });
    }
    void sect;
  }
}


function instructionWidthForArch(arch) {
  return machoInstructionUnit(arch);
}

function hasContiguousFileBackedInstruction(image, address) {
  const width = instructionWidthForArch(image.arch);
  if (width == null) return false;
  if (width > 1n && (address % width) !== 0n) return false;
  if (typeof image?.resolveVirtualMapping !== 'function') {
    const seg = typeof image?.segmentAt === 'function' ? image.segmentAt(address) : null;
    if (!seg || !seg.perms?.execute) return false;
    const backedEnd = seg.address + BigInt(seg.fileSize ?? seg.size ?? 0n);
    return address >= seg.address && address + width <= backedEnd;
  }
  const first = image.resolveVirtualMapping(address);
  if (!first || first.kind !== 'file' || first.offset == null || first.available < width) return false;
  for (let delta = 1n; delta < width; delta += 1n) {
    const next = image.resolveVirtualMapping(address + delta);
    if (!next || next.kind !== 'file' || next.offset !== first.offset + delta) return false;
  }
  return true;
}

function isSymbolFunctionCandidate(image, address, requirePureInstructions) {
  const sec = image.sectionAt(address);
  if (!sec || !sec.perms.execute) return false;
  if (requirePureInstructions && (sec.flags & S_ATTR_PURE_INSTRUCTIONS) === 0) return false;

  const instructionBytes = instructionWidthForArch(image.arch);
  if (instructionBytes == null) return false;
  if (instructionBytes > 1n && (address % instructionBytes) !== 0n) return false;
  if (sec.size < instructionBytes || address > sec.address + sec.size - instructionBytes) return false;

  // Symbol metadata remains visible even when it cannot be strengthened into
  // exact function evidence. The shared check covers ISA alignment, executable
  // ownership, contiguous file-backed bytes, and LC_DATA_IN_CODE exclusion (#8159).
  return image.isInstructionAllowed(address) && hasContiguousFileBackedInstruction(image, address);
}

function parseFunctionStarts(r, dc, image, sharedBudget = null) {
  const budget = ensureMachOMetadataBudget(image, sharedBudget);
  const status = image.metadata.functionStarts = { complete: true, recovered: 0, partialReason: null };
  if (!dc.size || dc.offset > r.length || dc.size > r.length - dc.offset) {
    status.complete = false;
    status.partialReason = 'invalid-or-truncated-payload';
    markMachOMetadataPartial(image, 'function-starts-invalid-payload');
    return;
  }
  let p = dc.offset;
  const end = dc.offset + dc.size;
  let addr = image.imageBase;
  const is32 = image.bits === 32;
  const maxAddress = is32 ? 0xffffffffn : 0xffffffffffffffffn;
  const maxSafeNum = is32 ? 0xffffffff : MAX_SAFE_NUM;
  const isArm32 = image.arch === 'arm';
  const unit = machoInstructionUnit(image.arch);
  if (unit == null) {
    status.complete = false;
    status.partialReason = 'unsupported-cpu-architecture';
    markMachOMetadataPartial(image, 'function-starts-unsupported-arch');
    return;
  }
  const alignment = unit;
  const alignMask = alignment > 1n ? alignment - 1n : 0n;
  const alignMaskNum = Number(alignMask);
  const width = unit;
  const widthNum = Number(width);
  const canFastPath = image.arch !== 'arm64ec' && typeof image.resolveVirtualMapping === 'function' && (!image.dataInCode || image.dataInCode.length === 0) && !(image.sections || []).some((s) => s?.source === 'unmapped-section');
  let fastRunLo = 0n;
  let fastRunHi = -1n;
  let fastRunLoNum = 0;
  let fastRunHiNum = -1;
  let addrIsSafe = addr >= 0n && addr <= MAX_SAFE_BIGINT;
  let addrNum = addrIsSafe ? Number(addr) : 0;
  const fnStartCost = { records: 1, operations: 1, estimatedHeapBytes: 32 };
  const fnStartOutCost = { inputBytes: 0, objects: 1, estimatedHeapBytes: 128 };
  const fnStartBatchCost = { inputBytes: 0, records: 0, objects: 0, operations: 0, estimatedHeapBytes: 0 };
  const isResident = r.view !== null && end <= r.bytes.byteLength;
  const hasCachedSpan = !isResident && typeof r.bytes?.cachedSpan === 'function';
  const rBytes = isResident ? r.bytes : null;
  let spanBuf = null;
  let spanBase = 0;
  let spanEnd = 0;
  const canBatchBudget = (isResident || hasCachedSpan) && budget.limits != null && budget.used != null && budget.limits.wallClockMs === Infinity && !budget.stopped;
  let batchCount = 0;
  let batchInputBytes = 0;
  let batchBudgetRemaining = 0;
  const flushBatch = () => {
    if (batchCount === 0) return true;
    fnStartBatchCost.inputBytes = batchInputBytes;
    fnStartBatchCost.records = batchCount;
    fnStartBatchCost.objects = batchCount;
    fnStartBatchCost.operations = batchCount;
    fnStartBatchCost.estimatedHeapBytes = batchCount * 160;
    batchCount = 0;
    batchInputBytes = 0;
    return budget.take(fnStartBatchCost, 'function-start-output');
  };
  const refillBatch = () => {
    if (!canBatchBudget || budget.stopped || budget.signal?.aborted) return 0;
    const lim = budget.limits;
    const u = budget.used;
    let safe = lim.records - u.records;
    const remOps = lim.operations - u.operations;
    if (remOps < safe) safe = remOps;
    const remObj = lim.objects - u.objects;
    if (remObj < safe) safe = remObj;
    const remHeap = Math.floor((lim.estimatedHeapBytes - u.estimatedHeapBytes) / 160);
    if (remHeap < safe) safe = remHeap;
    const remIn = Math.floor((lim.inputBytes - u.inputBytes) / 10);
    if (remIn < safe) safe = remIn;
    if (safe <= 0) return 0;
    const cap = budget.signal ? 1024 : 4096;
    return safe > cap ? cap : safe;
  };
  const functions = image.functions;
  let terminated = false;
  while (p < end) {
    let inBatch = false;
    if (batchBudgetRemaining > 0) {
      if (budget.signal?.aborted) {
        flushBatch();
        if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
      }
      inBatch = true;
    } else if (canBatchBudget) {
      if (batchCount > 0 && !flushBatch()) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
      batchBudgetRemaining = refillBatch();
      inBatch = batchBudgetRemaining > 0;
    }
    if (!inBatch) {
      if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
    }
    let ulebSmall = -1;
    let ulebVal = 0n;
    let ulebBytes = 0;
    let usedFastUleb = false;
    let buf = rBytes;
    let bufBase = 0;
    let bufEnd = end;
    if (!isResident && hasCachedSpan) {
      if (spanBuf === null || p < spanBase || p >= spanEnd) {
        const sp = r.bytes.cachedSpan(p, end);
        if (sp && sp.byteLength > 0) {
          spanBuf = sp;
          spanBase = p;
          spanEnd = p + sp.byteLength;
        } else {
          spanBuf = null;
          spanBase = 0;
          spanEnd = 0;
        }
      }
      if (spanBuf !== null) {
        buf = spanBuf;
        bufBase = spanBase;
        bufEnd = spanEnd;
      }
    }
    if (buf !== null) {
      const startP = p;
      let b = buf[p++ - bufBase];
      if (b < 0x80) {
        ulebSmall = b;
        ulebBytes = 1;
        usedFastUleb = true;
      } else {
        let small = b & 0x7f;
        let shift = 7;
        let wide = false;
        let lebError = null;
        let crossedSpan = false;
        for (let i = 1; i < 10; i++) {
          if (p >= bufEnd) {
            if (bufEnd < end) {
              crossedSpan = true;
              break;
            }
            lebError = `ULEB128 crosses bounded substream @ 0x${(r.base + BigInt(p)).toString(16)}`;
            break;
          }
          b = buf[p++ - bufBase];
          if (!wide) {
            if (shift < 28) {
              small |= (b & 0x7f) << shift;
              if (b < 0x80) { ulebSmall = small; ulebBytes = p - startP; break; }
              shift += 7;
              continue;
            }
            wide = true;
            ulebVal = BigInt(small);
          }
          ulebVal |= BigInt(b & 0x7f) << BigInt(shift);
          if (b < 0x80) { ulebBytes = p - startP; break; }
          shift += 7;
        }
        if (crossedSpan) {
          p = startP;
          ulebSmall = -1;
          ulebVal = 0n;
          ulebBytes = 0;
          spanBuf = null;
          spanBase = 0;
          spanEnd = 0;
        } else {
          usedFastUleb = true;
          if (lebError === null && ulebBytes === 0) {
            lebError = `ULEB128 is too long @ 0x${(r.base + BigInt(startP)).toString(16)}`;
          }
          if (lebError !== null) {
            if (inBatch) {
              flushBatch();
              if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
            }
            status.complete = false; status.partialReason = 'truncated-leb';
            image.warnings.push(`LC_FUNCTION_STARTS: ${lebError}`); break;
          }
        }
      }
    }
    if (!usedFastUleb) {
      let x;
      try { x = r.uleb(p, 10, end); }
      catch (e) {
        // A source restart also discards the unflushed prefix of this batch.
        // Account for those starts and the attempted decode before replay.
        if (inBatch) {
          flushBatch();
          if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
        }
        if (e?.code === 'BINARY_SOURCE_RANGE_MISSING') throw e;
        status.complete = false; status.partialReason = 'truncated-leb';
        image.warnings.push(`LC_FUNCTION_STARTS: ${e.message}`); break;
      }
      p = x.next;
      ulebVal = x.value;
      ulebBytes = x.bytes;
    }
    // Deltas have the same unsigned 64-bit domain in the resident fast
    // path, cached spans and cross-span BinaryReader fallback. A 10-byte
    // encoding with high payload bits is not a valid address delta.
    if (ulebBytes === 10 && ulebVal > 0xffffffffffffffffn) {
      if (inBatch) {
        flushBatch();
        if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
      }
      status.complete = false;
      status.partialReason = 'uleb-overflow';
      image.warnings.push(`LC_FUNCTION_STARTS: ULEB128 exceeds 64 bits @ 0x${(r.base + BigInt(p - ulebBytes)).toString(16)}`);
      break;
    }
    if (ulebSmall === 0 || (ulebSmall < 0 && ulebVal === 0n)) {
      if (inBatch) {
        flushBatch();
        if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
      }
      terminated = true;
      break;
    }
    let inFastRun = false;
    let fnAddr = addr;
    if (ulebSmall > 0 && addrIsSafe && addrNum <= maxSafeNum - ulebSmall) {
      addrNum += ulebSmall;
      const fnAddrNum = isArm32 ? (addrNum - (addrNum & 1)) : addrNum;
      inFastRun = canFastPath
        && fnAddrNum >= fastRunLoNum
        && fnAddrNum + widthNum <= fastRunHiNum
        && (alignMaskNum === 0 || (fnAddrNum & alignMaskNum) === 0);
      addr = BigInt(addrNum);
      fnAddr = isArm32 ? (addr & ~1n) : addr;
    } else {
      const delta = ulebSmall > 0 ? BigInt(ulebSmall) : ulebVal;
      if (addr < 0n || addr > maxAddress || delta > maxAddress - addr) {
        if (inBatch) {
          flushBatch();
          if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
        }
        status.complete = false; status.partialReason = 'address-overflow';
        image.warnings.push('LC_FUNCTION_STARTS address overflow'); break;
      }
      addr = addr + delta;
      fnAddr = isArm32 ? (addr & ~1n) : addr;
      addrIsSafe = addr >= 0n && addr <= MAX_SAFE_BIGINT;
      if (addrIsSafe) addrNum = Number(addr);
      inFastRun = canFastPath
        && fnAddr >= fastRunLo
        && fnAddr + width <= fastRunHi
        && (alignMask === 0n || (fnAddr & alignMask) === 0n);
    }
    if (!inFastRun) {
      const seg = image.segmentAt(fnAddr);
      const sec = image.sectionAt(fnAddr);
      if (!seg || !seg.perms.execute || (sec && !sec.perms?.execute) || (alignment > 1n && fnAddr % alignment !== 0n)) {
        if (inBatch) {
          flushBatch();
          if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
        }
        status.complete = false; status.partialReason = 'invalid-entry';
        image.warnings.push(`invalid LC_FUNCTION_STARTS entry 0x${fnAddr.toString(16)}`);
        break;
      }
      // A segment's vm size may exceed its file size; the difference is loader
      // zero-fill. A start without contiguous file-backed instruction bytes is
      // not static evidence and must not become a 0.995-confidence seed (#5551).
      if (!hasContiguousFileBackedInstruction(image, fnAddr)) {
        if (inBatch) {
          flushBatch();
          if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
        }
        status.complete = false; status.partialReason = 'invalid-entry';
        image.warnings.push(`invalid LC_FUNCTION_STARTS entry 0x${fnAddr.toString(16)} (no file-backed instruction bytes)`);
        break;
      }
      if (!image.isInstructionAllowed(fnAddr)) {
        if (inBatch) {
          flushBatch();
          if (!budget.take(fnStartCost, 'function-start-record')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
        }
        status.complete = false; status.partialReason = 'invalid-entry';
        image.warnings.push(`invalid LC_FUNCTION_STARTS entry 0x${fnAddr.toString(16)}`);
        break;
      }
      if (canFastPath) {
        // Compute a provably safe contiguous executable file-backed run [fastRunLo, fastRunHi)
        // bounded by the current virtual-mapping run, section/segment bounds, and owner fileSize.
        const vRuns = image._mappingLookups?.virtual?.runs;
        if (vRuns && vRuns.starts.length >= 2) {
          let lo = 0;
          let hi = vRuns.starts.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (vRuns.starts[mid] <= fnAddr) lo = mid + 1;
            else hi = mid;
          }
          if (lo > 0 && lo < vRuns.starts.length) {
            const runStart = vRuns.starts[lo - 1];
            const runEnd = vRuns.starts[lo];
            const owner = image._virtualMappingAt(fnAddr);
            const sec = image.sectionAt(fnAddr);
            if (owner && (!sec || sec.perms?.execute)) {
              const ownerFileEnd = owner.address + (owner.fileSize ?? 0n);
              const segEnd = seg.address + seg.size;
              let safeHi = runEnd < ownerFileEnd ? runEnd : ownerFileEnd;
              if (segEnd < safeHi) safeHi = segEnd;
              if (sec && sec.address + sec.size < safeHi) safeHi = sec.address + sec.size;
              let safeLo = runStart > seg.address ? runStart : seg.address;
              if (sec && sec.address > safeLo) safeLo = sec.address;
              if (fnAddr >= safeLo && fnAddr + width <= safeHi) {
                fastRunLo = safeLo;
                fastRunHi = safeHi;
                if (safeLo >= 0n && safeHi <= MAX_SAFE_BIGINT) {
                  fastRunLoNum = Number(safeLo);
                  fastRunHiNum = Number(safeHi);
                } else {
                  fastRunLoNum = 0;
                  fastRunHiNum = -1;
                }
              }
            }
          }
        }
      }
    }
    if (inBatch) {
      batchCount++;
      batchInputBytes += ulebBytes;
      batchBudgetRemaining--;
    } else {
      fnStartOutCost.inputBytes = ulebBytes;
      if (!budget.take(fnStartOutCost, 'function-start-output')) { status.complete = false; status.partialReason = 'metadata-budget'; break; }
    }
    functions.push(functionSeed(fnAddr, FUNC_STARTS_SEED_OPTS));
    status.recovered++;
  }
  if (batchCount > 0 && !flushBatch()) {
    status.complete = false;
    status.partialReason = 'metadata-budget';
  }
  if (!terminated && p >= end && status.complete) {
    status.complete = false; status.partialReason = 'missing-terminator';
    image.warnings.push('LC_FUNCTION_STARTS stream is missing its zero terminator');
  }
}

function dataCommand(r, p) { return { offset: r.u32(p + 8), size: r.u32(p + 12) }; }
function vmPerms(v) { return { read: !!(v & 1), write: !!(v & 2), execute: !!(v & 4) }; }
function dylibForOrdinal(image, ordinal) {
  if (ordinal === 0) return null;
  if (ordinal === -1 || ordinal === 0xff) return '<main-executable>';
  if (ordinal === -2 || ordinal === 0xfe) return '<flat-lookup>';
  if (ordinal === -3) return '<weak-lookup>';
  return ordinal > 0 ? image.libraries[ordinal - 1] || null : null;
}
function platformName(p) { return ({ 1: 'macOS', 2: 'iOS', 3: 'tvOS', 4: 'watchOS', 5: 'bridgeOS', 6: 'macCatalyst', 7: 'iOS-simulator', 8: 'tvOS-simulator', 9: 'watchOS-simulator', 10: 'driverKit', 11: 'visionOS', 12: 'visionOS-simulator' })[p] || `apple-platform-${p}`; }
function version32(v) { return `${(v >>> 16) & 0xffff}.${(v >>> 8) & 0xff}.${v & 0xff}`; }

function machoKind(bytes) {
  if (bytes.length < 4) return null;
  const r = new ByteView(bytes);
  const s = [r.u8(0), r.u8(1), r.u8(2), r.u8(3)].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (s === 'cefaedfe') return { fat: false, bits: 32, littleEndian: true };
  if (s === 'cffaedfe') return { fat: false, bits: 64, littleEndian: true };
  if (s === 'feedface') return { fat: false, bits: 32, littleEndian: false };
  if (s === 'feedfacf') return { fat: false, bits: 64, littleEndian: false };
  if (s === 'cafebabe') return { fat: true, bits: 32, littleEndian: false };
  if (s === 'cafebabf') return { fat: true, bits: 64, littleEndian: false };
  if (s === 'bebafeca') return { fat: true, bits: 32, littleEndian: true };
  if (s === 'bfbafeca') return { fat: true, bits: 64, littleEndian: true };
  return null;
}

function selectFatSlice(bytes, kind, preferredArch, opts = {}) {
  const r = new ByteView(bytes, { littleEndian: kind.littleEndian });
  const n = r.u32(4);
  if (n > 128) throw new Error(`unreasonable Mach-O slice count ${n}`);
  const entrySize = kind.bits === 64 ? 32 : 20;
  const tableSize = n * entrySize;
  if (8 + tableSize > bytes.length) throw new Error('Mach-O universal slice table is truncated');
  const all = [];
  let p = 8;
  for (let i = 0; i < n; i++) {
    if (kind.bits === 64) {
      const cpu = r.i32(p), subtype = r.i32(p + 4), offset = r.u64(p + 8), size = r.u64(p + 16), align = r.u32(p + 24);
      all.push({ cpu, subtype, offset, size, align }); p += 32;
    } else {
      const cpu = r.i32(p), subtype = r.i32(p + 4), offset = BigInt(r.u32(p + 8)), size = BigInt(r.u32(p + 12)), align = r.u32(p + 16);
      all.push({ cpu, subtype, offset, size, align }); p += 20;
    }
  }

  // #6317: probe past-end arm64 compatibility slice for FAT32
  if (kind.bits === 32) {
    const compat = probePastEndArm64SliceSync(r, n, bytes.length, (off, len) => {
      const start = Number(off);
      if (start < 0 || start + len > bytes.length) return null;
      return bytes.subarray(start, start + len);
    }, all);
    if (compat) all.push(compat);
  }

  // #6316: validate each slice
  const tableEnd = 8n + BigInt(n) * BigInt(kind.bits === 64 ? 32 : 20);
  const sliceOpts = { ...opts, tableEnd };
  for (const s of all) {
    const start = Number(s.offset);
    const headerLength = Math.min(32, Number(s.size));
    const headerBytes = (start >= 0 && headerLength >= 28 && start + headerLength <= bytes.length)
      ? bytes.subarray(start, start + headerLength)
      : null;
    const inner = parseInnerMachOHeader(headerBytes);
    validateFatSlice(s, inner, bytes.length, sliceOpts);
  }

  // #6314: validate container (duplicate architectures and slice range overlap)
  validateFatContainer(all, { fat64: kind.bits === 64 });

  // Explicit sliceIndex is authoritative, mirroring the source-backed path
  // (parseMachOSource): a resident parse must not silently fall back to the
  // architecture priority when a specific slice was requested, and the
  // architecture preference is only consulted without a sliceIndex (#5638).
  const sliceIndex = opts.sliceIndex;
  const requestedIndex = sliceIndex == null ? null : ((typeof sliceIndex === 'number' || (typeof sliceIndex === 'string' && sliceIndex.trim() !== '')) ? Number(sliceIndex) : NaN);
  if (requestedIndex != null && (!Number.isSafeInteger(requestedIndex) || requestedIndex < 0 || requestedIndex >= all.length)) {
    throw new Error(`requested Mach-O slice index ${opts.sliceIndex} is not present in the universal binary`);
  }
  const indexed = requestedIndex == null ? null : all[requestedIndex];
  const want = requestedIndex == null && preferredArch ? all.find((s) => sliceArchName(s) === preferredArch) : null;
  if (requestedIndex == null && preferredArch && !want) throw new Error(`requested Mach-O architecture ${preferredArch} is not present in the universal binary`);
  const chosen = indexed || want || selectDefaultFatSlice(all);
  return chosen ? { ...chosen, all } : null;
}
// Sorted image-relative LC_FUNCTION_STARTS, or empty when that table is absent
// or partial: an incomplete list must not cut a real function extent short.
function foldedFunctionStarts(image, imageBase) {
  if (image.metadata?.functionStarts?.complete !== true) return new Uint32Array(0);
  const offsets = new Uint32Array(image.functions.length);
  let count = 0;
  for (const seed of image.functions) {
    if (seed?.source !== 'function_starts') continue;
    const offset = seed.address - imageBase;
    if (offset >= 0n && offset <= 0xffffffffn) offsets[count++] = Number(offset);
  }
  return offsets.subarray(0, count).sort();
}

export function parseCompactUnwind(r, image, metadataBudget = null) {
  const sec = image.sections.find((s) => s.name === '__unwind_info' || s.name === '__TEXT,__unwind_info');
  if (!sec) return;

  const budget = ensureMachOMetadataBudget(image, metadataBudget);
  const status = image.metadata.compactUnwind = {
    present: true,
    complete: true,
    recovered: 0,
    invalidEntries: 0,
    partialReason: null,
  };
  const fail = (reason, warning = null, invalidEntry = false) => {
    status.complete = false;
    if (status.partialReason == null) status.partialReason = reason;
    if (invalidEntry) status.invalidEntries++;
    markMachOMetadataPartial(image, `compact-unwind:${reason}`);
    if (warning && !budget.signal?.aborted) budget.warn(`compact unwind: ${warning}`);
    return false;
  };
  const take = (cost, reason) => {
    if (budget.take(cost, `compact-unwind-${reason}`)) return true;
    fail('metadata-budget');
    return false;
  };
  const notFunctionStartMask = 0x80000000;

  if (sec.fileOffset == null || sec.fileSize == null || sec.fileSize < 28n) {
    fail('section-truncated', 'section is too small for the compact-unwind header');
    return;
  }
  const fileOff = Number(sec.fileOffset);
  const fileSize = Number(sec.fileSize);
  if (!Number.isSafeInteger(fileOff) || !Number.isSafeInteger(fileSize)
      || fileOff < 0 || fileSize < 28 || fileOff > r.length || fileSize > r.length - fileOff) {
    fail('section-range-invalid', 'section file range is outside the input');
    return;
  }
  if (!take({ inputBytes:28, records:1, operations:1, estimatedHeapBytes:64 }, 'header')) return;

  const version = r.u32(fileOff);
  if (version !== 1) {
    fail('unsupported-version', `unsupported version ${version}`);
    return;
  }
  const commonOff = r.u32(fileOff + 4);
  const commonCount = r.u32(fileOff + 8);
  const personalityOff = r.u32(fileOff + 12);
  const personalityCount = r.u32(fileOff + 16);
  const indexOff = r.u32(fileOff + 20);
  const indexCount = r.u32(fileOff + 24);
  const arrayFits = (offset, count, stride) => {
    if (!count) return offset === 0 || offset <= fileSize;
    const bytes = count * stride;
    return Number.isSafeInteger(bytes) && offset >= 28 && offset <= fileSize && bytes <= fileSize - offset;
  };
  if (!arrayFits(commonOff, commonCount, 4)) {
    fail('common-encodings-range-invalid', 'common encoding array escapes the section');
    return;
  }
  if (!arrayFits(personalityOff, personalityCount, 4)) {
    fail('personality-range-invalid', 'personality array escapes the section');
    return;
  }
  if (indexCount < 2) {
    fail('index-missing-sentinel', 'first-level index requires at least one page plus a sentinel');
    return;
  }
  const indexBytes = indexCount * 12;
  if (!Number.isSafeInteger(indexBytes) || indexOff < 28 || indexOff > fileSize || indexBytes > fileSize - indexOff) {
    fail('index-range-invalid', 'first-level index escapes the section');
    return;
  }
  const indexEnd = indexOff + indexBytes;
  const ancillaryBytes = commonCount * 4 + personalityCount * 4;
  if (!take({ inputBytes:indexBytes + ancillaryBytes, records:indexCount, operations:indexCount, estimatedHeapBytes:indexCount*40 }, 'index')) return;

  const indexes = [];
  const pageOffsets = new Set();
  for (let i = 0; i < indexCount; i++) {
    const e = fileOff + indexOff + i * 12;
    const functionOffset = r.u32(e);
    const pageOff = r.u32(e + 4);
    const lsdaOff = r.u32(e + 8);
    // REG-LLD-UNWIND-TAIL: the sentinel alone may equal its owner (below).
    if (i > 0 && (functionOffset < indexes[i - 1].functionOffset
      || (functionOffset === indexes[i - 1].functionOffset && i !== indexCount - 1))) {
      fail('index-order-invalid', 'first-level function offsets must be strictly increasing');
      return;
    }
    if (lsdaOff > fileSize) {
      fail('lsda-range-invalid', 'LSDA index offset escapes the section');
      return;
    }
    const sentinel = i === indexCount - 1;
    if (sentinel) {
      if (pageOff !== 0) {
        fail('sentinel-page-invalid', 'sentinel must not own a second-level page');
        return;
      }
    } else {
      if (!pageOff || pageOff < indexEnd || pageOff > fileSize - 8) {
        fail('page-range-invalid', `page ${i} header escapes or overlaps the first-level index`);
        return;
      }
      if (pageOffsets.has(pageOff)) {
        fail('page-offset-duplicate', `page ${i} reuses a second-level page offset`);
        return;
      }
      pageOffsets.add(pageOff);
    }
    indexes.push({ functionOffset, pageOff, lsdaOff });
  }

  const physicalPageOffsets = [...pageOffsets].sort((a, b) => a - b);
  const pageEndByOffset = new Map();
  for (let i = 0; i < physicalPageOffsets.length; i++) {
    const pageOff = physicalPageOffsets[i];
    const nextPhysical = physicalPageOffsets[i + 1] ?? fileSize;
    pageEndByOffset.set(pageOff, Math.min(fileSize, pageOff + 4096, nextPhysical));
  }
  let candCap = 64;
  let candStarts = new Uint32Array(candCap);
  let candEnds = new Uint32Array(candCap);
  let candEncodings = new Uint32Array(candCap);
  let candCount = 0;
  let openTailOffset = null;
  const ensureCandCap = (extra) => {
    const needed = candCount + extra;
    if (needed <= candCap) return;
    let newCap = candCap;
    while (newCap < needed) newCap = newCap < 1024 ? newCap * 2 : newCap + (newCap >>> 1);
    const ns = new Uint32Array(newCap); ns.set(candStarts); candStarts = ns;
    const ne = new Uint32Array(newCap); ne.set(candEnds); candEnds = ne;
    const nc = new Uint32Array(newCap); nc.set(candEncodings); candEncodings = nc;
    candCap = newCap;
  };
  const isResident = r.view !== null && fileOff + fileSize <= r.bytes.byteLength;
  const hasCachedSpan = !isResident && typeof r.bytes?.cachedSpan === 'function';
  const rView = isResident ? r.view : null;
  const rLE = r.littleEndian;
  let commonView = null;
  if (hasCachedSpan && commonCount > 0) {
    const commonBytes = commonCount * 4;
    const commonSpan = r.bytes.cachedSpan(fileOff + commonOff, fileOff + commonOff + commonBytes);
    if (commonSpan && commonSpan.byteLength >= commonBytes) {
      commonView = new DataView(commonSpan.buffer, commonSpan.byteOffset, commonSpan.byteLength);
    }
  }
  const pageHeaderCost = { inputBytes: 8, records: 1, operations: 1, estimatedHeapBytes: 32 };

  // Pass 1: decode second-level pages directly into flat TypedArrays with inline order/range checks.
  for (let i = 0; i < indexCount - 1; i++) {
    const lower = indexes[i].functionOffset;
    const upper = indexes[i + 1].functionOffset;
    const pageOff = indexes[i].pageOff;
    const pageEnd = pageEndByOffset.get(pageOff) ?? pageOff;
    const pageSpan = pageEnd - pageOff;
    if (pageSpan < 8 || !take(pageHeaderCost, 'page-header')) return;

    const pageAbs = fileOff + pageOff;
    let pView = rView;
    let pBase = pageAbs;
    if (hasCachedSpan) {
      const pageSpanBuf = r.bytes.cachedSpan(pageAbs, pageAbs + pageSpan);
      if (pageSpanBuf && pageSpanBuf.byteLength >= pageSpan) {
        pView = new DataView(pageSpanBuf.buffer, pageSpanBuf.byteOffset, pageSpanBuf.byteLength);
        pBase = 0;
      }
    }
    const kind = pView ? pView.getUint32(pBase, rLE) : r.u32(pageAbs);
    const pageBaseIdx = candCount;
    let count = 0;
    if (kind === 2) {
      const entryOff = pView ? pView.getUint16(pBase + 4, rLE) : r.u16(pageAbs + 4);
      count = pView ? pView.getUint16(pBase + 6, rLE) : r.u16(pageAbs + 6);
      const entryBytes = count * 8;
      if (!count || entryOff < 8 || !Number.isSafeInteger(entryBytes) || entryOff > pageSpan || entryBytes > pageSpan - entryOff) {
        fail('regular-page-range-invalid', `regular page ${i} entry array escapes its page`);
        return;
      }
      if (!take({ inputBytes:entryBytes, records:count, operations:count, estimatedHeapBytes:count*24 }, 'regular-entry')) return;
      ensureCandCap(count);
      const entriesBase = (pView ? pBase : pageAbs) + entryOff;
      for (let k = 0; k < count; k++) {
        const at = entriesBase + k * 8;
        candStarts[pageBaseIdx + k] = pView ? pView.getUint32(at, rLE) : r.u32(at);
        candEncodings[pageBaseIdx + k] = pView ? pView.getUint32(at + 4, rLE) : r.u32(at + 4);
      }
    } else if (kind === 3) {
      if (pageSpan < 12) {
        fail('compressed-page-header-truncated', `compressed page ${i} header is truncated`);
        return;
      }
      const entryOff = pView ? pView.getUint16(pBase + 4, rLE) : r.u16(pageAbs + 4);
      count = pView ? pView.getUint16(pBase + 6, rLE) : r.u16(pageAbs + 6);
      const encodingsOff = pView ? pView.getUint16(pBase + 8, rLE) : r.u16(pageAbs + 8);
      const encodingsCount = pView ? pView.getUint16(pBase + 10, rLE) : r.u16(pageAbs + 10);
      const entryBytes = count * 4;
      const encodingBytes = encodingsCount * 4;
      if (!count || entryOff < 12 || !Number.isSafeInteger(entryBytes) || entryOff > pageSpan || entryBytes > pageSpan - entryOff) {
        fail('compressed-page-range-invalid', `compressed page ${i} entry array escapes its page`);
        return;
      }
      if (encodingsCount && (encodingsOff < 12 || encodingsOff > pageSpan || encodingBytes > pageSpan - encodingsOff)) {
        fail('compressed-encodings-range-invalid', `compressed page ${i} encoding array escapes its page`);
        return;
      }
      if (encodingsCount && encodingsOff < entryOff + entryBytes) {
        fail('compressed-page-layout-invalid', `compressed page ${i} encoding array overlaps its entry array`);
        return;
      }
      if (!take({ inputBytes:entryBytes + encodingBytes, records:count, operations:count, estimatedHeapBytes:count*24 }, 'compressed-entry')) return;
      ensureCandCap(count);
      const encodingDomain = commonCount + encodingsCount;
      const entriesBase = (pView ? pBase : pageAbs) + entryOff;
      const commonBase = fileOff + commonOff;
      const localEncBase = (pView ? pBase : pageAbs) + encodingsOff;
      for (let k = 0; k < count; k++) {
        const entry = pView ? pView.getUint32(entriesBase + k * 4, rLE) : r.u32(entriesBase + k * 4);
        const encodingIndex = entry >>> 24;
        if (encodingIndex >= encodingDomain) {
          fail('compressed-encoding-index-invalid', `compressed page ${i} uses encoding index ${encodingIndex} outside ${encodingDomain}`, true);
          return;
        }
        const encoding = encodingIndex < commonCount
          ? (isResident ? rView.getUint32(commonBase + encodingIndex * 4, rLE) : commonView ? commonView.getUint32(encodingIndex * 4, rLE) : r.u32(commonBase + encodingIndex * 4))
          : (pView ? pView.getUint32(localEncBase + (encodingIndex - commonCount) * 4, rLE) : r.u32(localEncBase + (encodingIndex - commonCount) * 4));
        candStarts[pageBaseIdx + k] = (lower + (entry & 0x00ffffff)) >>> 0;
        candEncodings[pageBaseIdx + k] = encoding;
      }
    } else {
      fail('page-kind-unsupported', `second-level page ${i} has unsupported kind ${kind}`);
      return;
    }

    if (candStarts[pageBaseIdx] !== lower) {
      fail('page-first-entry-mismatch', `page ${i} first function offset does not match its first-level owner`, true);
      return;
    }
    for (let k = 0; k < count; k++) {
      const idx = pageBaseIdx + k;
      const functionOffset = candStarts[idx];
      // REG-LLD-UNWIND-TAIL (tests/loader-macho-unwind-tail.test.mjs): ld64.lld
      // gives a last function without unwind data a zero length, so main at
      // 0x14b8 equals the sentinel 0x14b8. Expected: 26 real entries survive
      // and main keeps its start. Only that final entry has no known extent;
      // any earlier entry at the boundary is still malformed.
      if (functionOffset === upper && i === indexCount - 2 && k === count - 1
        && (k === 0 || functionOffset > candStarts[idx - 1])) {
        openTailOffset = functionOffset;
        count = k;
        break;
      }
      if (functionOffset < lower || functionOffset >= upper) {
        fail('entry-out-of-range', `function offset 0x${functionOffset.toString(16)} escapes [0x${lower.toString(16)},0x${upper.toString(16)})`, true);
        return;
      }
      if (k > 0 && functionOffset <= candStarts[idx - 1]) {
        fail('entry-order-invalid', `page ${i} function offsets must be strictly increasing`, true);
        return;
      }
      const endOffset = (k + 1 < count) ? candStarts[idx + 1] : upper;
      if (endOffset <= functionOffset) {
        fail('entry-extent-invalid', `page ${i} produced a non-positive function extent`, true);
        return;
      }
      candEnds[idx] = endOffset;
    }
    candCount = pageBaseIdx + count;
  }

  // Pass 2: validate mappings with fastOffLo/fastOffHi run cache, then emit outputs.
  const textSeg = image.segments.find((s) => s.name === '__TEXT');
  const imageBase = textSeg ? textSeg.address : (image.segments[0] ? image.segments[0].address : 0n);
  const unit = machoInstructionUnit(image.arch);
  if (unit == null) {
    fail('unsupported-cpu-architecture', `compact unwind cannot emit exact function starts for unsupported architecture ${image.arch}`);
    return;
  }
  const alignment = unit;
  const alignMask = alignment > 1n ? alignment - 1n : 0n;
  const alignMaskNum = Number(alignMask);
  const baseAlignMod = alignMaskNum > 0 ? Number(imageBase & alignMask) : 0;
  const width = unit;
  const widthNum = Number(width);
  const canFastPath = image.arch !== 'arm64ec'
    && typeof image.resolveVirtualMapping === 'function'
    && (!image.dataInCode || image.dataInCode.length === 0)
    && !(image.sections || []).some((s) => s?.source === 'unmapped-section');
  let fastOffLo = 0;
  let fastOffHi = -1;

  const ownerIdxByEntry = new Int32Array(candCount);
  let currentOwnerIdx = -1;
  for (let i = 0; i < candCount; i++) {
    const startOff = candStarts[i];
    const endOff = candEnds[i];
    const inFastRun = canFastPath
      && startOff >= fastOffLo
      && endOff <= fastOffHi
      && startOff + widthNum <= fastOffHi
      && endOff > startOff
      && (alignMaskNum === 0 || ((baseAlignMod + startOff) & alignMaskNum) === 0);
    if (!inFastRun) {
      const start = imageBase + BigInt(startOff);
      const end = imageBase + BigInt(endOff);
      const seg = image.segmentAt(start);
      if (!seg || seg.perms?.execute !== true || (alignment > 1n && start % alignment !== 0n)) {
        fail('entry-mapping-invalid', `function offset 0x${startOff.toString(16)} is not executable/aligned`, true);
        return;
      }
      if (end <= start) {
        fail('entry-extent-invalid', `function offset 0x${startOff.toString(16)} has an invalid end`, true);
        return;
      }
      if (end > seg.address + seg.size || image.segmentAt(end - 1n) !== seg) {
        fail('entry-extent-mapping-invalid', `function range 0x${startOff.toString(16)}..0x${endOff.toString(16)} escapes its executable mapping`, true);
        return;
      }
      // #5571: vmsize > filesize segments zero-fill the tail. A unwind entry
      // whose bytes live past the segment's file-backed extent describes no
      // real code and must not become a 0.95-confidence function seed.
      if (end > seg.address + BigInt(seg.fileSize ?? seg.size ?? 0n)) {
        fail('entry-zero-fill-invalid', `function range 0x${startOff.toString(16)}..0x${endOff.toString(16)} extends into the executable zero-fill tail`, true);
        return;
      }
      if (!hasContiguousFileBackedInstruction(image, start)) {
        fail('entry-file-backing-invalid', `function offset 0x${startOff.toString(16)} lacks contiguous file-backed instruction bytes`, true);
        return;
      }
      if (typeof image?.isInstructionAllowed === 'function' && !image.isInstructionAllowed(start)) {
        fail('entry-data-in-code-invalid', `function offset 0x${startOff.toString(16)} overlaps LC_DATA_IN_CODE or is not an allowed instruction start`, true);
        return;
      }
      if (canFastPath) {
        const vRuns = image._mappingLookups?.virtual?.runs;
        if (vRuns && vRuns.starts.length >= 2) {
          const vStarts = vRuns.starts;
          let lo = 0, hi = vStarts.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (vStarts[mid] <= start) lo = mid + 1;
            else hi = mid;
          }
          if (lo > 0 && lo < vStarts.length) {
            const runStart = vStarts[lo - 1];
            const runEnd = vStarts[lo];
            const owner = image._virtualMappingAt(start);
            const sec = image.sectionAt(start);
            if (owner && (!sec || sec.perms?.execute)) {
              const ownerFileEnd = owner.address + (owner.fileSize ?? 0n);
              const segFileEnd = seg.address + BigInt(seg.fileSize ?? seg.size ?? 0n);
              const segEnd = seg.address + seg.size;
              let safeHi = runEnd < ownerFileEnd ? runEnd : ownerFileEnd;
              if (segEnd < safeHi) safeHi = segEnd;
              if (segFileEnd < safeHi) safeHi = segFileEnd;
              if (sec && sec.address + sec.size < safeHi) safeHi = sec.address + sec.size;
              let safeLo = runStart > seg.address ? runStart : seg.address;
              if (sec && sec.address > safeLo) safeLo = sec.address;
              // Clamp to segment boundaries so image.segmentAt(x) === seg for all x in [safeLo, safeHi)
              for (const other of image.segments) {
                if (other === seg || !other || other.size <= 0n) continue;
                if (other.address > start && other.address < safeHi) safeHi = other.address;
                const otherEnd = other.address + other.size;
                if (otherEnd > safeLo && otherEnd <= start) safeLo = otherEnd;
              }
              if (start >= safeLo && end <= safeHi && start + width <= safeHi) {
                const offLoBig = safeLo >= imageBase ? safeLo - imageBase : 0n;
                const offHiBig = safeHi >= imageBase ? safeHi - imageBase : -1n;
                if (offLoBig <= MAX_SAFE_BIGINT && offHiBig >= 0n && offHiBig <= MAX_SAFE_BIGINT) {
                  fastOffLo = Number(offLoBig);
                  fastOffHi = Number(offHiBig);
                } else {
                  fastOffLo = 0;
                  fastOffHi = -1;
                }
              }
            }
          }
        }
      }
    }
    const continuation = (candEncodings[i] & notFunctionStartMask) !== 0;
    if (continuation) {
      if (currentOwnerIdx < 0) {
        fail('continuation-owner-missing', `continuation range at 0x${startOff.toString(16)} has no preceding primary function`, true);
        return;
      }
      ownerIdxByEntry[i] = currentOwnerIdx;
    } else {
      currentOwnerIdx = i;
      ownerIdxByEntry[i] = -1;
    }
  }

  const baseSafe = imageBase >= 0n && imageBase <= MAX_SAFE_BIGINT - 0xffffffffn;
  const baseNum = baseSafe ? Number(imageBase) : 0;

  // Decode LSDA index entries delimited by adjacent first-level `lsdaOff` pointers.
  const lsdaEntries = [];
  const lsdaByFuncOffset = new Map();
  const lsdaByFunction = new Map();
  for (let i = 0; i < indexCount - 1; i++) {
    const lsdaStart = indexes[i].lsdaOff;
    const lsdaEnd = indexes[i + 1].lsdaOff;
    if (!lsdaStart || !lsdaEnd || lsdaEnd <= lsdaStart || lsdaEnd > fileSize) continue;
    const pairCount = Math.floor((lsdaEnd - lsdaStart) / 8);
    if (pairCount <= 0) continue;
    if (!take({ inputBytes: pairCount * 8, records: pairCount, operations: pairCount, estimatedHeapBytes: pairCount * 48 }, 'lsda')) return;
    for (let k = 0; k < pairCount; k++) {
      const at = fileOff + lsdaStart + k * 8;
      const fnOff = r.u32(at);
      const lsdaTargetOff = r.u32(at + 4);
      if (lsdaTargetOff === 0) continue;
      const functionStart = baseSafe ? BigInt(baseNum + fnOff) : imageBase + BigInt(fnOff);
      const lsda = baseSafe ? BigInt(baseNum + lsdaTargetOff) : imageBase + BigInt(lsdaTargetOff);
      if (!lsdaByFuncOffset.has(fnOff)) {
        lsdaByFuncOffset.set(fnOff, lsda);
        lsdaByFunction.set(functionStart, lsda);
      }
      lsdaEntries.push({
        functionStart,
        functionOffset: fnOff,
        lsda,
        lsdaOffset: lsdaTargetOff,
        pageIndex: i,
      });
    }
  }

  if (!take({ objects:candCount*2, operations:candCount, estimatedHeapBytes:candCount*256 }, 'output')) return;
  const unwindEntries = image.unwindEntries;
  const functions = image.functions;
  let lastPrimaryStart = 0n;
  const foldStarts = foldedFunctionStarts(image, imageBase);
  if (foldStarts.length && !take({ operations:foldStarts.length, estimatedHeapBytes:foldStarts.length*96 }, 'folded-ranges')) return;
  let nextStart = 0;
  for (let i = 0; i < candCount; i++) {
    const startOff = candStarts[i];
    const endOff = candEnds[i];
    const start = baseSafe ? BigInt(baseNum + startOff) : imageBase + BigInt(startOff);
    const end = baseSafe ? BigInt(baseNum + endOff) : imageBase + BigInt(endOff);
    const sizeBytes = endOff - startOff;
    const ownerIdx = ownerIdxByEntry[i];
    const lsda = lsdaByFuncOffset.get(startOff);
    if (ownerIdx < 0) {
      lastPrimaryStart = start;
      // REG-UNWIND-FOLDED-RANGE (tests/loader-macho-unwind-tail.test.mjs):
      // linkers fold neighbours that share one encoding, so a single entry
      // 0xa88..0xdb0 covered 13 functions. Expected: _sum_nodes ends at 0xb14.
      // LC_FUNCTION_STARTS proves the inner starts; without it the entry is
      // published unchanged.
      while (nextStart < foldStarts.length && foldStarts[nextStart] <= startOff) nextStart++;
      const firstInner = nextStart;
      while (nextStart < foldStarts.length && foldStarts[nextStart] < endOff) nextStart++;
      const pieces = nextStart - firstInner + 1;
      for (let k = 0; k < pieces; k++) {
        const pieceStart = k === 0 ? startOff : foldStarts[firstInner + k - 1];
        const pieceEnd = k === pieces - 1 ? endOff : foldStarts[firstInner + k];
        unwindEntries.push({
          start: k === 0 ? start : imageBase + BigInt(pieceStart),
          end: k === pieces - 1 ? end : imageBase + BigInt(pieceEnd),
          sizeBytes: pieceEnd - pieceStart,
          primary: true,
          source: 'compact-unwind',
          ...(pieces > 1 ? { folded: true } : {}),
          ...(k === 0 && lsda !== undefined ? { lsda } : {}),
        });
      }
      functions.push(functionSeed(start, UNWIND_SEED_OPTS));
    } else {
      unwindEntries.push({
        start,
        end,
        sizeBytes,
        primary: false,
        ownerStart: lastPrimaryStart,
        source: 'compact-unwind',
        ...(lsda !== undefined ? { lsda } : {}),
      });
    }
  }
  // The open tail is exact start evidence only; it never claims a range.
  if (openTailOffset != null) {
    const start = imageBase + BigInt(openTailOffset);
    if ((alignment <= 1n || start % alignment === 0n) && hasContiguousFileBackedInstruction(image, start)
      && image.isInstructionAllowed(start)) {
      functions.push(functionSeed(start, UNWIND_SEED_OPTS));
      status.openTailStart = start;
    }
  }
  status.recovered = candCount;
  status.lsdaCount = lsdaEntries.length;
  status.lsdaEntries = lsdaEntries;
  status.lsdaByFunction = lsdaByFunction;
  image.unwindLsdaEntries = lsdaEntries;
}


function importIdentityAtSite(image, address) {
  for (const imp of image.imports || []) {
    for (const site of imp?.sites || []) {
      if (site?.address !== address) continue;
      return {
        name: imp.name || null,
        library: imp.library || null,
        ordinal: Number.isSafeInteger(imp.ordinal) ? imp.ordinal : null,
        weak: !!imp.weak,
        source: imp.source || null,
      };
    }
  }
  return null;
}

function isInterposeInstructionAllowed(image, address) {
  return image.isInstructionAllowed(address) && hasContiguousFileBackedInstruction(image, address);
}

function parseInterposingSections(r, image, bits, metadataBudget) {
  const sections = image.sections.filter((section) =>
    (section.flags & 0xff) === S_INTERPOSING
    || (section.segment === '__DATA' && section.name === '__interpose'));
  if (sections.length === 0) return;

  image.metadata.interpose ||= [];
  const ptrSize = image.arch === 'arm64_32' ? 4 : bits === 64 ? 8 : 4;
  const tupleSize = ptrSize * 2;
  const tupleSizeBig = BigInt(tupleSize);
  const recoveredTargets = new Set();
  const importBySite = new Map();
  for (const imp of image.imports || []) {
    for (const site of imp?.sites || []) {
      if (!metadataBudget.take({ operations: 1 }, 'interpose-import-index')) break;
      if (site?.address != null && !importBySite.has(site.address)) {
        importBySite.set(site.address, {
          name: imp.name || null,
          library: imp.library || null,
          ordinal: Number.isSafeInteger(imp.ordinal) ? imp.ordinal : null,
          weak: !!imp.weak,
          source: imp.source || null,
        });
      }
    }
  }

  for (const sec of sections) {
    const provenance = (sec.flags & 0xff) === S_INTERPOSING ? 'S_INTERPOSING' : '__DATA,__interpose';
    if (sec.size % tupleSizeBig !== 0n) {
      metadataBudget.partial(
        'interpose:truncated-section',
        `Mach-O interpose section ${sec.segment || ''},${sec.name} size ${sec.size} is not a multiple of tuple width ${tupleSize}`,
      );
    }
    const count = Number(sec.size / tupleSizeBig);
    const secFileOffset = sec.fileOffset != null ? Number(sec.fileOffset) : null;
    const secFileSize = sec.fileSize != null ? Number(sec.fileSize) : 0;
    const fileAvailable = secFileOffset != null && Number.isSafeInteger(secFileOffset)
      && secFileOffset >= 0 && secFileOffset <= r.length
      ? Math.max(0, Math.min(secFileSize, r.length - secFileOffset)) : 0;
    const safeCount = Math.min(count, Math.floor(fileAvailable / tupleSize));
    if (safeCount < count) {
      metadataBudget.partial(
        'interpose:file-truncated',
        `Mach-O interpose section ${sec.segment || ''},${sec.name} file data is truncated or zero-fill`,
      );
    }

    for (let index = 0; index < safeCount; index += 1) {
      if (!metadataBudget.take({ inputBytes: tupleSize, records: 1, objects: 3, operations: 4, estimatedHeapBytes: 384 }, 'interpose')) break;
      const tupleAddress = sec.address + BigInt(index * tupleSize);
      const replacementSlotAddress = tupleAddress;
      const replaceeSlotAddress = tupleAddress + BigInt(ptrSize);
      const filePos = secFileOffset + index * tupleSize;
      const rawReplacement = ptrSize === 8 ? r.u64(filePos) : BigInt(r.u32(filePos));
      const rawReplacee = ptrSize === 8 ? r.u64(filePos + ptrSize) : BigInt(r.u32(filePos + ptrSize));
      const replacement = resolveMachOPointer(image, rawReplacement, { address: replacementSlotAddress });
      const replacee = resolveMachOPointer(image, rawReplacee, { address: replaceeSlotAddress });
      const replaceeImport = replacee == null ? (importBySite.get(replaceeSlotAddress) ?? null) : null;

      let failureReason = null;
      if (replacement == null) failureReason = 'replacement-unresolved';
      else if (!isInterposeInstructionAllowed(image, replacement)) failureReason = 'replacement-not-instruction';
      else if (replacee == null && replaceeImport == null) failureReason = 'replacee-unresolved';
      else if (replacee != null && !isInterposeInstructionAllowed(image, replacee)) failureReason = 'replacee-not-instruction';

      const valid = failureReason == null;
      image.metadata.interpose.push({
        section: sec.name,
        segment: sec.segment,
        source: provenance,
        tupleAddress,
        replacementSlotAddress,
        replaceeSlotAddress,
        rawReplacement,
        rawReplacee,
        replacement,
        replacee,
        replaceeImport,
        valid,
      });
      if (!valid) {
        metadataBudget.partial(
          `interpose:${failureReason}`,
          `Ignored Mach-O interpose tuple at 0x${tupleAddress.toString(16)}: ${failureReason}`,
        );
        continue;
      }
      const key = replacement.toString();
      if (recoveredTargets.has(key)) continue;
      recoveredTargets.add(key);
      image.functions.push(functionSeed(replacement, {
        source: 'interpose',
        confidence: 0.995,
        exactFunctionStart: true,
        functionStartEvidence: 'Mach-O S_INTERPOSING/__DATA,__interpose dyld replacement in validated executable mapping with file-backed instruction bytes',
        abiMetadata: { machoInterpose: true },
      }));
    }
  }
}

// REG-MACHO-OBJECT-CONSTRUCTORS (tests/loader-object-files.test.mjs): the
// constructor slots of a `.o` hold zero plus a relocation until it is linked,
// so its static initializer was reported as unresolved and stayed unnamed.
function objectPointerTargets(image) {
  if (image.metadata?.filetype !== 1) return null;
  const targets = new Map();
  for (const relocation of image.relocations) {
    // ARM64_RELOC_UNSIGNED, X86_64_RELOC_UNSIGNED and GENERIC_RELOC_VANILLA.
    if (relocation.type !== 0 || relocation.pcrel || !relocation.extern) continue;
    targets.set(relocation.address, targets.has(relocation.address) ? null : relocation.symbol);
  }
  const definitions = new Map();
  for (const symbol of image.symbols) {
    if (symbol.imported || typeof symbol.address !== 'bigint') continue;
    definitions.set(symbol.name, definitions.has(symbol.name) ? null : symbol.address);
  }
  for (const [slot, name] of targets) targets.set(slot, definitions.get(name) ?? null);
  return targets;
}

function parseModLifecycleFunctions(r, image, bits, metadataBudget) {
  const lifecycleSections = image.sections.filter((section) => {
    const type = section.flags & 0xff;
    return type === S_MOD_INIT_FUNC_POINTERS || type === S_MOD_TERM_FUNC_POINTERS;
  });
  if (lifecycleSections.length === 0) return;

  const arch = image.arch;
  const ptrSize = arch === 'arm64_32' ? 4 : bits === 64 ? 8 : 4;
  const ptrSizeBig = BigInt(ptrSize);
  const unit = machoInstructionUnit(arch);
  if (unit == null) {
    metadataBudget.partial('mod-lifecycle:unsupported-arch', `Unsupported Mach-O architecture ${arch} for lifecycle function pointers`);
    return;
  }
  const alignment = unit;
  const instructionBytes = unit;
  const recoveredInitializers = new Set();
  const recoveredTerminators = new Set();
  const objectTargets = objectPointerTargets(image);

  for (const sec of lifecycleSections) {
    const isTerminator = (sec.flags & 0xff) === S_MOD_TERM_FUNC_POINTERS;
    const metadataKey = isTerminator ? 'terminators' : 'initializers';
    const budgetLabel = isTerminator ? 'mod-term' : 'mod-init';
    const source = isTerminator ? 'terminator' : 'constructor';
    const noun = isTerminator ? 'terminator' : 'constructor';
    const evidence = isTerminator
      ? 'Mach-O S_MOD_TERM_FUNC_POINTERS loader-invoked terminator in validated executable mapping with file-backed instruction bytes'
      : 'Mach-O S_MOD_INIT_FUNC_POINTERS loader-invoked constructor in validated executable mapping with file-backed instruction bytes';
    const kindTargets = isTerminator ? recoveredTerminators : recoveredInitializers;
    image.metadata[metadataKey] ||= [];

    if (sec.size % ptrSizeBig !== 0n) {
      metadataBudget.partial(
        `${budgetLabel}:truncated-section`,
        `Mach-O section ${sec.name} size ${sec.size} is not a multiple of pointer width ${ptrSize}`,
      );
    }
    const count = Number(sec.size / ptrSizeBig);
    const secFileOffset = sec.fileOffset != null ? Number(sec.fileOffset) : null;
    const secFileSize = sec.fileSize != null ? Number(sec.fileSize) : 0;
    const fileAvailable = (secFileOffset != null && Number.isSafeInteger(secFileOffset) && secFileOffset >= 0 && secFileOffset <= r.length)
      ? Math.max(0, Math.min(secFileSize, r.length - secFileOffset))
      : 0;
    const safeCount = Math.min(count, Math.floor(fileAvailable / ptrSize));
    if (safeCount < count) {
      metadataBudget.partial(
        `${budgetLabel}:file-truncated`,
        `Mach-O section ${sec.name} file data is truncated or zero-fill`,
      );
    }

    for (let i = 0; i < safeCount; i++) {
      if (!metadataBudget.take({ inputBytes: ptrSize, records: 1, objects: 1, operations: 1, estimatedHeapBytes: 64 }, budgetLabel)) {
        break;
      }
      const slotVa = sec.address + BigInt(i * ptrSize);
      const slotFileOff = secFileOffset + i * ptrSize;
      const raw = ptrSize === 8 ? r.u64(slotFileOff) : BigInt(r.u32(slotFileOff));

      // Resolve under Mach-O pointer/rebase/chained-fixup authority.
      const definition = objectTargets?.get(slotVa);
      const resolved = definition != null ? definition + raw : resolveMachOPointer(image, raw, { address: slotVa });

      let isValid = false;
      const target = resolved;
      let failureReason = null;

      if (target == null) {
        failureReason = 'unmapped-or-unresolved';
      } else {
        const targetSec = image.sectionAt(target);
        const targetSeg = image.segmentAt(target);
        const isExecutable = Boolean(targetSec ? targetSec.perms?.execute : targetSeg?.perms?.execute);

        if (!isExecutable) {
          failureReason = 'non-executable';
        } else if (target % alignment !== 0n) {
          failureReason = 'misaligned';
        } else if (!hasContiguousFileBackedInstruction(image, target)) {
          failureReason = 'not-file-backed';
        } else if (!image.isInstructionAllowed(target)) {
          failureReason = 'data-in-code';
        } else {
          isValid = true;
        }
      }

      image.metadata[metadataKey].push({
        address: target,
        raw,
        slotAddress: slotVa,
        section: sec.name,
        valid: isValid,
      });

      if (isValid) {
        const targetStr = target.toString();
        if (!kindTargets.has(targetStr)) {
          kindTargets.add(targetStr);
          image.functions.push(functionSeed(target, {
            source,
            confidence: 0.95,
            exactFunctionStart: true,
            functionStartEvidence: evidence,
          }));
        }
      } else {
        metadataBudget.partial(
          `${budgetLabel}:${failureReason}`,
          `Ignored Mach-O ${noun} pointer at 0x${slotVa.toString(16)} (raw 0x${raw.toString(16)}): ${failureReason}`,
        );
      }
    }
  }
}


function parseInitFuncOffsets(r, image, metadataBudget) {
  const sections = image.sections.filter((section) => (section.flags & 0xff) === S_INIT_FUNC_OFFSETS);
  if (sections.length === 0) return;

  image.metadata.initializers ||= [];
  const entrySize = 4;
  const entrySizeBig = 4n;
  const arch = image.arch;
  const unit = machoInstructionUnit(arch);
  if (unit == null) {
    metadataBudget.partial('init-offsets:unsupported-arch', `Unsupported Mach-O architecture ${arch} for S_INIT_FUNC_OFFSETS`);
    return;
  }
  const alignment = unit;
  const instructionBytes = unit;
  const addressLimit = 1n << BigInt(image.bits);
  const recovered = new Set();

  for (const sec of sections) {
    if (sec.size % entrySizeBig !== 0n) {
      metadataBudget.partial(
        'init-offsets:truncated-section',
        `Mach-O section ${sec.name} size ${sec.size} is not a multiple of S_INIT_FUNC_OFFSETS entry width 4`,
      );
    }
    const declaredCount = sec.size / entrySizeBig;
    const secFileOffset = sec.fileOffset != null ? Number(sec.fileOffset) : null;
    const secFileSize = sec.fileSize != null ? BigInt(sec.fileSize) : 0n;
    const inputAvailable = secFileOffset != null && Number.isSafeInteger(secFileOffset)
      && secFileOffset >= 0 && secFileOffset <= r.length
      ? BigInt(r.length - secFileOffset)
      : 0n;
    const availableBytes = inputAvailable < secFileSize ? inputAvailable : secFileSize;
    const safeCountBig = declaredCount < availableBytes / entrySizeBig
      ? declaredCount : availableBytes / entrySizeBig;
    const safeCount = Number(safeCountBig);
    if (safeCountBig < declaredCount) {
      metadataBudget.partial(
        'init-offsets:file-truncated',
        `Mach-O section ${sec.name} S_INIT_FUNC_OFFSETS data is truncated or not file-backed`,
      );
    }

    for (let index = 0; index < safeCount; index += 1) {
      if (!metadataBudget.take({ inputBytes: entrySize, records: 1, objects: 1, operations: 1, estimatedHeapBytes: 64 }, 'init-offsets')) break;
      const slotAddress = sec.address + BigInt(index * entrySize);
      const raw = BigInt(r.u32(secFileOffset + index * entrySize));
      const sum = image.imageBase + raw;
      const target = sum < addressLimit ? sum : null;
      let valid = false;
      let failureReason = null;

      if (target == null) {
        failureReason = 'address-out-of-domain';
      } else {
        const targetSec = image.sectionAt(target);
        const targetSeg = image.segmentAt(target);
        const executable = Boolean(targetSec ? targetSec.perms?.execute : targetSeg?.perms?.execute);
        if (!targetSeg && !targetSec) {
          failureReason = 'unmapped';
        } else if (!executable) {
          failureReason = 'non-executable';
        } else if (target % alignment !== 0n) {
          failureReason = 'misaligned';
        } else if (!hasContiguousFileBackedInstruction(image, target)) {
          failureReason = 'not-file-backed';
        } else if (!image.isInstructionAllowed(target)) {
          failureReason = 'data-in-code';
        } else {
          valid = true;
        }
      }

      image.metadata.initializers.push({
        address: target,
        raw,
        slotAddress,
        section: sec.name,
        encoding: 'S_INIT_FUNC_OFFSETS',
        valid,
      });

      if (valid) {
        const key = target.toString();
        if (!recovered.has(key)) {
          recovered.add(key);
          image.functions.push(functionSeed(target, {
            source: 'constructor',
            confidence: 0.95,
            exactFunctionStart: true,
            functionStartEvidence: 'Mach-O S_INIT_FUNC_OFFSETS image-relative loader initializer in validated executable mapping with file-backed instruction bytes',
          }));
        }
      } else {
        metadataBudget.partial(
          `init-offsets:${failureReason}`,
          `Ignored Mach-O initializer offset at 0x${slotAddress.toString(16)} (raw 0x${raw.toString(16)}): ${failureReason}`,
        );
      }
    }
  }
}

function parseDataInCode(r, dc, image, metadataBudget) {
  const budget = ensureMachOMetadataBudget(image, metadataBudget);
  if (!dc || typeof dc.offset !== 'number' || typeof dc.size !== 'number') return;

  if (dc.offset > r.length || dc.size > r.length - dc.offset) {
    budget.partial('data-in-code:out-of-range', 'LC_DATA_IN_CODE data range exceeds input');
    return;
  }

  if (dc.size % 8 !== 0) {
    budget.partial('data-in-code:truncated', `LC_DATA_IN_CODE data size ${dc.size} is not a multiple of entry size 8`);
  }

  image.metadata.dataInCode = image.dataInCode;
  const count = Math.floor(dc.size / 8);

  for (let i = 0; i < count; i++) {
    if (!budget.take({ inputBytes: 8, records: 1, objects: 1, operations: 1, estimatedHeapBytes: 64 }, 'data-in-code')) {
      budget.partial('data-in-code:budget-exhausted', 'LC_DATA_IN_CODE metadata budget exhausted');
      break;
    }
    const entryPos = dc.offset + i * 8;
    const offset = r.u32(entryPos);
    const length = r.u16(entryPos + 4);
    const kind = r.u16(entryPos + 6);

    if (offset > r.length || length > r.length - offset) {
      budget.partial('data-in-code:entry-out-of-range', `data_in_code_entry offset 0x${offset.toString(16)} length ${length} exceeds Mach-O slice`);
      continue;
    }

    const address = image.offsetToAddress(BigInt(offset));
    const kindName = DICE_KIND_NAMES[kind] || `DICE_KIND_UNKNOWN_${kind}`;
    image.addDataInCodeEntry({
      offset,
      length,
      kind,
      kindName,
      address,
    });
  }
}
