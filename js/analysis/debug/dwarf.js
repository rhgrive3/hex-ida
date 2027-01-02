// @ts-check
/**
 * P7-5a — DWARF provider.
 *
 * Reads a practical subset of DWARF 4 and 5: the abbreviation table, the
 * compilation-unit DIE tree, and the string sections. That is enough to produce
 * function symbols and the type records the TypeConstraintGraph consumes, which
 * is what proves the boundary.
 *
 * Everything outside that subset is reported as an explicit diagnostic and an
 * incomplete status rather than being skipped silently. A DWARF form this
 * reader does not understand means the attribute is *unknown*, and the record
 * it belongs to must not claim to be complete.
 *
 * Identity comes from the ELF build id (`.note.gnu.build-id`) or, for split
 * debug files, from `.gnu_debuglink` and its CRC32. Filename equality is never
 * accepted — the provider contract rejects it outright.
 */

import { parseELF as parseELFImage } from '../../binary/elf.js';
import { Unzlib } from '../../vendor/fflate.js';
import { parseMachO as parseMachOImage } from '../../binary/macho-core.js';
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

export const DWARF_PROVIDER_ID = 'phase7.debug.dwarf';
export const DWARF_PROVIDER_VERSION = '1.0.0';

// DWARF tags this reader models. Anything else becomes a diagnostic.
const DW_TAG = Object.freeze({
  array_type: 0x01,
  structure_type: 0x13,
  union_type: 0x17,
  class_type: 0x02,
  enumeration_type: 0x04,
  formal_parameter: 0x05,
  lexical_block: 0x0b,
  member: 0x0d,
  pointer_type: 0x0f,
  reference_type: 0x10,
  compile_unit: 0x11,
  partial_unit: 0x3c,
  type_unit: 0x41,
  skeleton_unit: 0x4a,
  inheritance: 0x1c,
  inlined_subroutine: 0x1d,
  subrange_type: 0x21,
  base_type: 0x24,
  const_type: 0x26,
  subprogram: 0x2e,
  variable: 0x34,
  typedef: 0x16,
  volatile_type: 0x35,
  subroutine_type: 0x15,
  ptr_to_member_type: 0x1f,
  restrict_type: 0x37,
  unspecified_type: 0x3b,
  rvalue_reference_type: 0x42,
  atomic_type: 0x47,
  unspecified_parameters: 0x18,
  enumerator: 0x28,
});

const SUPPORTED_DW_TAGS = new Set(Object.values(DW_TAG));

const DW_AT = Object.freeze({
  location: 0x02,
  name: 0x03,
  byte_size: 0x0b,
  stmt_list: 0x10,
  low_pc: 0x11,
  high_pc: 0x12,
  language: 0x13,
  comp_dir: 0x1b,
  const_value: 0x1c,
  inline: 0x20,
  upper_bound: 0x2f,
  abstract_origin: 0x31,
  producer: 0x25,
  prototyped: 0x27,
  address_class: 0x33,
  artificial: 0x34,
  calling_convention: 0x36,
  count: 0x37,
  data_member_location: 0x38,
  declaration: 0x3c,
  variable_parameter: 0x4b,
  encoding: 0x3e,
  external: 0x3f,
  frame_base: 0x40,
  specification: 0x47,
  type: 0x49,
  ranges: 0x55,
  str_offsets_base: 0x72,
  addr_base: 0x73,
  rnglists_base: 0x74,
  containing_type: 0x1d,
  entry_pc: 0x52,
  trampoline: 0x56,
  signature: 0x69,
  linkage_name: 0x6e,
  gnu_dwo_id: 0x2131,
});

const DW_FORM = Object.freeze({
  addr: 0x01, block2: 0x03, block4: 0x04, data2: 0x05, data4: 0x06, data8: 0x07,
  string: 0x08, block: 0x09, block1: 0x0a, data1: 0x0b, flag: 0x0c, sdata: 0x0d,
  strp: 0x0e, udata: 0x0f, ref_addr: 0x10, ref1: 0x11, ref2: 0x12, ref4: 0x13,
  ref8: 0x14, ref_udata: 0x15, indirect: 0x16, sec_offset: 0x17, exprloc: 0x18,
  flag_present: 0x19, strx: 0x1a, addrx: 0x1b, ref_sup4: 0x1c, strp_sup: 0x1d,
  data16: 0x1e, line_strp: 0x1f, ref_sig8: 0x20, implicit_const: 0x21,
  loclistx: 0x22, rnglistx: 0x23, ref_sup8: 0x24,
  strx1: 0x25, strx2: 0x26, strx3: 0x27, strx4: 0x28,
  addrx1: 0x29, addrx2: 0x2a, addrx3: 0x2b, addrx4: 0x2c,
  // Pre-standard split DWARF 4 and dwz supplementary files (GCC, Clang).
  gnu_addr_index: 0x1f01, gnu_str_index: 0x1f02, gnu_ref_alt: 0x1f20, gnu_strp_alt: 0x1f21,
});

// DWARF5 address forms carry a zero-based index into the unit's `.debug_addr`
// address array (#6184), not an address themselves.
const ADDRX_FORMS = Object.freeze([DW_FORM.addrx, DW_FORM.addrx1, DW_FORM.addrx2, DW_FORM.addrx3, DW_FORM.addrx4, DW_FORM.gnu_addr_index]);
const ADDRX_FORM_SET = new Set(ADDRX_FORMS);
/** Forms whose resolved value is an absolute address (direct or addrx-resolved). */
const ADDRESS_CLASS_FORMS = Object.freeze([DW_FORM.addr, ...ADDRX_FORMS]);
const ADDRESS_CLASS_FORM_SET = new Set(ADDRESS_CLASS_FORMS);
// DWARF5 indexed string forms resolve through `.debug_str_offsets` after the
// attribute list is read, because DW_AT_str_offsets_base may arrive on the unit
// root that owns them.
const STRX_FORMS = Object.freeze([DW_FORM.strx, DW_FORM.strx1, DW_FORM.strx2, DW_FORM.strx3, DW_FORM.strx4, DW_FORM.gnu_str_index]);
const STRX_FORM_SET = new Set(STRX_FORMS);
/** The largest extent the canonical DebugRecord `sizeBytes` domain can hold. */
const MAX_EXACT_DEBUG_EXTENT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Reads one parsed DWARF value in the integer domain, or null when the form that
 * produced it was not numeric at all.
 *
 * A hostile abbreviation table may bind an address-valued attribute to a form
 * whose parsed value is a block or a string. Coercing that with `BigInt()`/
 * `Number()` throws out of the provider instead of yielding missing evidence.
 */
function bigNumeric(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  return null;
}

/**
 * Converts one DWARF extent to the canonical `sizeBytes` domain: a non-negative
 * safe integer, or null when it cannot be represented exactly.
 */
function exactDebugExtent(value) {
  const magnitude = bigNumeric(value);
  if (magnitude == null || magnitude < 0n || magnitude > MAX_EXACT_DEBUG_EXTENT) return null;
  return Number(magnitude);
}

/**
 * The BigInt distance between two parsed DWARF values, or null when either side
 * is not numeric. A missing extent is unknown evidence, never a coercion.
 */
function debugExtentBetween(low, high) {
  const base = bigNumeric(low);
  const end = bigNumeric(high);
  return base == null || end == null ? null : end - base;
}
// References that must never be interpreted as numeric DIE offsets in the
// current `.debug_info` object. Supplementary references need a separately
// identity-validated debug object (#4206), while ref_sig8 belongs to the
// type-signature namespace rather than the section-offset namespace (#4240).
// Until those resolvers exist, both classes fail closed on numeric collisions.
const NON_CURRENT_DIE_OFFSET_REFERENCE_FORMS = Object.freeze([DW_FORM.ref_sup4, DW_FORM.ref_sup8, DW_FORM.ref_sig8, DW_FORM.gnu_ref_alt]);
const DEFAULT_MAX_ADDR_CONTRIBUTION_SCANS = 65536;
const DEFAULT_MAX_STR_OFFSETS_CONTRIBUTION_SCANS = 65536;

const DW_LANG_GO = 0x16;

const DW_UT = Object.freeze({
  compile: 0x01,
  type: 0x02,
  partial: 0x03,
  skeleton: 0x04,
  split_compile: 0x05,
  split_type: 0x06,
});

/** DW_ATE base-type encodings, mapped to the machine layer's classes. */
const ENCODING_CLASS = Object.freeze({
  0x02: 'boolean', 0x04: 'float', 0x05: 'integer', 0x06: 'integer',
  0x07: 'integer', 0x08: 'integer', 0x0d: 'integer', 0x0e: 'integer',
});

// Abbreviation parsing is independent of the DIE-record budget. Keep explicit
// parser-local ceilings so a large `.debug_abbrev` cannot consume unbounded CPU
// or memory before the first DIE is charged (#3932).
const DEFAULT_MAX_ABBREV_DECLARATIONS = 65_536;
const DEFAULT_MAX_ABBREV_ATTRIBUTES = 1_048_576;
// Abbreviation *application* is a separate resource from abbreviation parsing:
// one reused declaration multiplies its attribute list across every DIE that
// cites it, and zero-byte forms such as DW_FORM_flag_present add retained state
// without consuming a single scanned byte (#8752).
const DEFAULT_MAX_DIE_ATTRIBUTE_ENTRIES = 500_000;
// Section-backed string aliases are bounded by retained decoded output, not by
// scan bytes: a scan budget lets the same physical string be decoded and kept
// once per aliasing DIE (#8733).
const DEFAULT_MAX_DECODED_STRING_BYTES = 8 * 1024 * 1024;
// V8 retains JS strings as UTF-16, so two bytes per decoded code unit is the
// conservative proxy for one retained decoded string.
const DECODED_STRING_BYTES_PER_CHAR = 2;
// One cache entry is itself retained state, so it is charged too.
const DECODED_STRING_ENTRY_OVERHEAD_BYTES = 64;
// Preflight decoding uses bounded transient chunks; the full JS string is only
// materialized after its exact UTF-16 footprint has been admitted (#8739).
const STRING_DECODE_PREFLIGHT_CHUNK_BYTES = 64 * 1024;
const BYTE_BUDGET_DIAGNOSTIC = 'byte budget exhausted';
const BYTE_BUDGET_ERROR_CODE = 'dwarf-byte-budget-exhausted';
const STRING_BUDGET_DIAGNOSTIC = 'decoded string budget exhausted';
const STRING_BUDGET_ERROR_CODE = 'dwarf-string-budget-exhausted';
const ATTRIBUTE_BUDGET_DIAGNOSTIC = 'attribute materialization budget exhausted';
const ATTRIBUTE_BUDGET_ERROR_CODE = 'dwarf-attribute-budget-exhausted';

function resolveDebugEndian(endian) {
  if (endian == null) return 'little';
  return endian === 'little' || endian === 'big' ? endian : null;
}

function isByteBudgetError(error) {
  return error?.code === BYTE_BUDGET_ERROR_CODE;
}

function createChargedBudget(maxUnits, errorCode) {
  let used = 0;
  return {
    get exhausted() { return used >= maxUnits; },
    charge(count) {
      if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('dwarf-invalid-byte-charge');
      if (count > maxUnits - used) {
        const error = new RangeError(errorCode);
        error.code = errorCode;
        throw error;
      }
      used += count;
    },
  };
}

function createByteBudget(maxBytesScanned) {
  return createChargedBudget(maxBytesScanned, BYTE_BUDGET_ERROR_CODE);
}

function createDecodedStringBudget(maxDecodedStringBytes) {
  return createChargedBudget(maxDecodedStringBytes, STRING_BUDGET_ERROR_CODE);
}

function createAttributeEntryBudget(maxAttributeEntries) {
  return createChargedBudget(maxAttributeEntries, ATTRIBUTE_BUDGET_ERROR_CODE);
}

/** The stable diagnostic for one budget-exhaustion error, or null for anything else. */
function budgetDiagnostic(error) {
  if (error?.code === BYTE_BUDGET_ERROR_CODE) return BYTE_BUDGET_DIAGNOSTIC;
  if (error?.code === STRING_BUDGET_ERROR_CODE) return STRING_BUDGET_DIAGNOSTIC;
  if (error?.code === ATTRIBUTE_BUDGET_ERROR_CODE) return ATTRIBUTE_BUDGET_DIAGNOSTIC;
  return null;
}

function pushBudgetDiagnostic(diagnostics, error) {
  const diagnostic = budgetDiagnostic(error);
  if (diagnostic && !diagnostics.includes(diagnostic)) diagnostics.push(diagnostic);
  return diagnostic != null;
}

class Cursor {
  constructor(bytes, offset = 0, byteBudget = null, endian = 'little') {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = offset;
    this.byteBudget = byteBudget;
    this.littleEndian = endian === 'little';
    // Reads must not walk past a caller-declared end (a compilation-unit
    // boundary, #1860). `subarray()` silently clamps an out-of-range end, so a
    // short block would otherwise read nothing, advance the offset anyway, and
    // slip through every truncation check.
    this.limit = bytes.length;
  }

  get eof() { return this.offset >= this.limit; }

  charge(count) { this.byteBudget?.charge(count); }

  u8() {
    if (this.offset + 1 > this.limit) throw new RangeError('dwarf-read-past-limit');
    this.charge(1);
    const value = this.view.getUint8(this.offset);
    this.offset += 1;
    return value;
  }

  u16() {
    if (this.offset + 2 > this.limit) throw new RangeError('dwarf-read-past-limit');
    this.charge(2);
    const value = this.view.getUint16(this.offset, this.littleEndian);
    this.offset += 2;
    return value;
  }

  u32() {
    if (this.offset + 4 > this.limit) throw new RangeError('dwarf-read-past-limit');
    this.charge(4);
    const value = this.view.getUint32(this.offset, this.littleEndian);
    this.offset += 4;
    return value;
  }

  u64() {
    if (this.offset + 8 > this.limit) throw new RangeError('dwarf-read-past-limit');
    this.charge(8);
    const value = this.view.getBigUint64(this.offset, this.littleEndian);
    this.offset += 8;
    return value;
  }

  uleb() {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const byte = this.u8();
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7n;
      if (shift > 128n) throw new RangeError('dwarf-uleb-too-long');
    }
    return result;
  }

  abbrevCode() {
    // DWARF abbreviation codes are ULEB128. Keep the declaration and DIE
    // lookup keys exact, including adjacent values above Number.MAX_SAFE_INTEGER.
    const code = this.uleb();
    if (code > 0xffffffffffffffffn) throw new RangeError('dwarf-uleb-too-long');
    return code;
  }

  sleb() {
    let result = 0n;
    let shift = 0n;
    let byte;
    do {
      byte = this.u8();
      result |= BigInt(byte & 0x7f) << shift;
      shift += 7n;
      if (shift > 128n) throw new RangeError('dwarf-sleb-too-long');
    } while (byte & 0x80);
    if (shift < 128n && (byte & 0x40)) result -= 1n << shift;
    return result;
  }

  skip(count) {
    if (!Number.isSafeInteger(count) || count < 0 || this.offset + count > this.limit) {
      throw new RangeError('dwarf-read-past-limit');
    }
    this.charge(count);
    this.offset += count;
  }

  /** Bounded slice: fails closed rather than silently clamping (#1860). */
  slice(count) {
    if (this.offset + count > this.limit) throw new RangeError('dwarf-read-past-limit');
    this.charge(count);
    const out = this.bytes.subarray(this.offset, this.offset + count);
    this.offset += count;
    return out;
  }
}

/**
 * Reads a NUL-terminated string from a string section.
 *
 * A section-backed string is only valid when the offset points inside the
 * section *and* a NUL terminator follows before its end (#1861). Anything else
 * returns `null`, which callers propagate as an unresolved attribute instead of
 * silently decoding an empty or unterminated span.
 */
function decodedUtf16CodeUnits(bytes, start, end) {
  const decoder = new TextDecoder('utf8');
  let codeUnits = 0;
  for (let at = start; at < end; at += STRING_DECODE_PREFLIGHT_CHUNK_BYTES) {
    const next = Math.min(end, at + STRING_DECODE_PREFLIGHT_CHUNK_BYTES);
    // Streaming preserves UTF-8 sequences split at a chunk boundary while each
    // temporary decoded string remains bounded by the fixed chunk size.
    codeUnits += decoder.decode(bytes.subarray(at, next), { stream: next < end }).length;
  }
  return codeUnits;
}

function decodeSectionString(bytes, offset, byteBudget = null, decodedBudget = null) {
  if (!bytes || offset < 0 || offset >= bytes.length) return null;
  let end = offset;
  let ascii = true;
  while (end < bytes.length) {
    byteBudget?.charge(1);
    if (bytes[end] === 0) break;
    if (bytes[end] >= 0x80) ascii = false;
    end += 1;
  }
  if (end === bytes.length) return null;

  if (decodedBudget) {
    // Count the exact retained UTF-16 footprint with bounded transient chunks,
    // reserve it, and only then allow the one full TextDecoder allocation.
    const codeUnits = ascii ? end - offset : decodedUtf16CodeUnits(bytes, offset, end);
    decodedBudget.charge(codeUnits * DECODED_STRING_BYTES_PER_CHAR);
  }
  return new TextDecoder('utf8').decode(bytes.subarray(offset, end));
}

/**
 * Resolves section-backed string references for one parse run.
 *
 * DWARF string forms are table *references*: nothing in the format limits how
 * many DIEs may alias one physical string, so decoding on every reference turns
 * a ~70 KiB section into hundreds of retained copies of the same string (#8733).
 * Every resolution is therefore cached under its own section namespace, and the
 * retained decoded output — plus the cache entry that holds it — is charged
 * against an explicit budget. A cached failure stays a failure: an out-of-range
 * or unterminated reference is never published as a valid string (#1861).
 */
function createStringResolver(byteBudget, maxDecodedStringBytes) {
  const decodedBudget = createDecodedStringBudget(maxDecodedStringBytes);
  const namespaces = new Map();
  return {
    /** Scan cost still belongs to the shared `.debug_info`/section scan budget. */
    chargeScan(count) { byteBudget?.charge(count); },
    decodedBudget,
    get decodedExhausted() { return decodedBudget.exhausted; },
    resolve(namespace, bytes, offset) {
      if (!bytes || !Number.isSafeInteger(offset) || offset < 0) return null;
      let cache = namespaces.get(namespace);
      if (!cache || cache.bytes !== bytes) {
        cache = { bytes, byOffset: new Map() };
        namespaces.set(namespace, cache);
      }
      if (cache.byOffset.has(offset)) return cache.byOffset.get(offset);
      // Reserve the retained cache entry before any potentially large decode.
      // decodeSectionString then reserves the exact UTF-16 payload before the
      // full TextDecoder allocation. Negative cached results retain only this
      // fixed entry charge.
      decodedBudget.charge(DECODED_STRING_ENTRY_OVERHEAD_BYTES);
      const value = decodeSectionString(bytes, offset, byteBudget, decodedBudget);
      cache.byOffset.set(offset, value);
      return value;
    },
  };
}

/** Parses one `.debug_abbrev` table with shared per-parse budgets. */
function parseAbbrev(bytes, tableOffset, state = null) {
  const table = new Map();
  // DWARF §7.5.3: an abbreviation code is unique within one table. A duplicate
  // declaration makes the DIE→declaration mapping ambiguous, so the table is
  // marked malformed and its duplicates must not silently overwrite (#5728).
  let duplicateCode = false;
  // DWARF v5 Table 7.4: the child determination encodes exactly
  // DW_CHILDREN_no (0x00) or DW_CHILDREN_yes (0x01). Any other byte collapses
  // to a legal value under a boolean read and must fail the table closed
  // instead (#5237).
  let invalidChildByte = false;
  if (!bytes || tableOffset >= bytes.length) return { table, stopReason: null, duplicateCode, invalidChildByte };
  const cursor = new Cursor(bytes, tableOffset, state?.byteBudget ?? null);
  try {
    while (!cursor.eof) {
      if (state?.isCancelled?.()) return { table: null, stopReason: 'cancelled' };
      const code = cursor.abbrevCode();
      if (code === 0n) break;
      if (state) {
        state.declarations += 1;
        if (state.declarations > state.maxDeclarations) return { table: null, stopReason: 'declaration-budget' };
      }
      const tag = Number(cursor.uleb());
      const childByte = cursor.u8();
      if (childByte > 1) invalidChildByte = true;
      const hasChildren = childByte === 1;
      const attributes = [];
      for (;;) {
        if (state?.isCancelled?.()) return { table: null, stopReason: 'cancelled' };
        const attribute = Number(cursor.uleb());
        const form = Number(cursor.uleb());
        const implicitConst = form === DW_FORM.implicit_const ? cursor.sleb() : null;
        if (attribute === 0 && form === 0) break;
        if (state) {
          state.attributes += 1;
          if (state.attributes > state.maxAttributes) return { table: null, stopReason: 'attribute-budget' };
        }
        attributes.push({ attribute, form, implicitConst });
      }
      if (table.has(code)) duplicateCode = true;
      else table.set(code, { tag, hasChildren, attributes });
    }
  } catch (error) {
    if (isByteBudgetError(error)) return { table: null, stopReason: 'byte-budget' };
    throw error;
  }
  return { table, stopReason: null, duplicateCode, invalidChildByte };
}

/** Reads a bounded little-endian unsigned integer of exactly `width` bytes. */
function readUnsignedWidth(cursor, width) {
  if (!Number.isInteger(width) || width < 1 || width > 8) throw new RangeError('dwarf-address-size-unsupported');
  let value = 0n;
  if (cursor.littleEndian) {
    for (let index = 0; index < width; index += 1) value |= BigInt(cursor.u8()) << BigInt(index * 8);
  } else {
    for (let index = 0; index < width; index += 1) value = (value << 8n) | BigInt(cursor.u8());
  }
  return value;
}

/**
 * Reads one attribute value.
 *
 * Returns `{ value, unsupported }`. An unsupported form is *not* an exception:
 * the DIE keeps its other attributes and records that one is unknown, which is
 * how a partially understood record stays honest instead of being dropped.
 */
const MAX_INDIRECT_FORM_DEPTH = 16;

function readForm(cursor, form, unit, sections, implicitConst, strings, attributeBudget = null, decodedBudget = null) {
  let currentForm = form;
  let currentImplicit = implicitConst;
  let indirectDepth = 0;
  while (currentForm === DW_FORM.indirect) {
    indirectDepth += 1;
    if (indirectDepth > MAX_INDIRECT_FORM_DEPTH) {
      return { value: null, unsupported: true, fatal: true, form: DW_FORM.indirect };
    }
    attributeBudget?.charge(1);
    const actual = Number(cursor.uleb());
    currentImplicit = actual === DW_FORM.implicit_const ? cursor.sleb() : null;
    currentForm = actual;
  }
  const result = readFormDirect(cursor, currentForm, unit, sections, currentImplicit, strings, decodedBudget);
  return indirectDepth > 0 ? { ...result, form: result.form ?? currentForm } : result;
}

function readFormDirect(cursor, currentForm, unit, sections, currentImplicit, strings, decodedBudget) {
  switch (currentForm) {
    case DW_FORM.addr: {
      // DW_FORM_addr occupies exactly the CU's address size, which the DWARF
      // spec does not restrict to 4/8: reading any other width desyncs every
      // following attribute (#5305).
      const width = unit.addressSize;
      if (!Number.isSafeInteger(width) || width < 1 || width > 8) return { value: null, unsupported: true, fatal: true };
      return { value: readUnsignedWidth(cursor, width) };
    }
    case DW_FORM.data1: case DW_FORM.ref1: case DW_FORM.strx1: case DW_FORM.addrx1: case DW_FORM.flag:
      return { value: BigInt(cursor.u8()) };
    case DW_FORM.data2: case DW_FORM.ref2: case DW_FORM.strx2: case DW_FORM.addrx2:
      return { value: BigInt(cursor.u16()) };
    case DW_FORM.strx3: case DW_FORM.addrx3:
      return { value: readUnsignedWidth(cursor, 3) };
    case DW_FORM.data4: case DW_FORM.ref4: case DW_FORM.strx4: case DW_FORM.addrx4:
      return { value: BigInt(cursor.u32()) };
    case DW_FORM.ref_sup4:
      cursor.u32();
      return { value: null, unsupported: true };
    case DW_FORM.data8: case DW_FORM.ref8:
      return { value: cursor.u64() };
    case DW_FORM.ref_sig8:
      return { value: null, unsupported: true, signature: cursor.u64() };
    case DW_FORM.gnu_ref_alt: case DW_FORM.gnu_strp_alt:
      if (unit.offsetSize === 8) cursor.u64(); else cursor.u32();
      return { value: null, unsupported: true };
    case DW_FORM.ref_sup8:
      cursor.u64();
      return { value: null, unsupported: true };
    case DW_FORM.data16: return { value: cursor.slice(16) };
    case DW_FORM.sdata: return { value: cursor.sleb() };
    case DW_FORM.udata: case DW_FORM.ref_udata: case DW_FORM.strx: case DW_FORM.addrx:
    case DW_FORM.loclistx: case DW_FORM.rnglistx:
    case DW_FORM.gnu_addr_index: case DW_FORM.gnu_str_index:
      return { value: cursor.uleb() };
    case DW_FORM.string: {
      const start = cursor.offset;
      let end = start;
      while (end < cursor.limit) {
        cursor.charge(1);
        if (cursor.bytes[end] === 0) break;
        end += 1;
      }
      if (end === cursor.limit) throw new RangeError('dwarf-read-past-limit');
      if (decodedBudget) {
        const codeUnits = decodedUtf16CodeUnits(cursor.bytes, start, end);
        decodedBudget.charge(codeUnits * DECODED_STRING_BYTES_PER_CHAR);
      }
      const text = new TextDecoder('utf8').decode(cursor.bytes.subarray(start, end));
      cursor.offset = end + 1;
      return { value: text };
    }
    case DW_FORM.strp: {
      const offset = unit.offsetSize === 8 ? Number(cursor.u64()) : cursor.u32();
      const text = sections.debug_str ? strings.resolve('debug_str', sections.debug_str, offset) : null;
      return { value: text, unsupported: !sections.debug_str || text == null };
    }
    case DW_FORM.line_strp: {
      const offset = unit.offsetSize === 8 ? Number(cursor.u64()) : cursor.u32();
      const text = sections.debug_line_str
        ? strings.resolve('debug_line_str', sections.debug_line_str, offset)
        : null;
      return { value: text, unsupported: !sections.debug_line_str || text == null };
    }
    case DW_FORM.ref_addr:
      return { value: unit.version === 2
        ? readUnsignedWidth(cursor, unit.addressSize)
        : (unit.offsetSize === 8 ? cursor.u64() : BigInt(cursor.u32())) };
    case DW_FORM.sec_offset:
      return { value: unit.offsetSize === 8 ? cursor.u64() : BigInt(cursor.u32()) };
    case DW_FORM.strp_sup:
      if (unit.offsetSize === 8) cursor.u64(); else cursor.u32();
      return { value: null, unsupported: true };
    case DW_FORM.exprloc: case DW_FORM.block: {
      const length = Number(cursor.uleb());
      return { value: cursor.slice(length) };
    }
    case DW_FORM.block1: return { value: cursor.slice(cursor.u8()) };
    case DW_FORM.block2: return { value: cursor.slice(cursor.u16()) };
    case DW_FORM.block4: return { value: cursor.slice(cursor.u32()) };
    case DW_FORM.flag_present: return { value: 1n };
    case DW_FORM.implicit_const: return { value: currentImplicit };
    default:
      // An unrecognised form has an unknown length, so the DIE stream cannot be
      // resynchronised. The unit stops here and reports itself incomplete.
      return { value: null, unsupported: true, fatal: true };
  }
}

/** Parses one validated DWARF5 `.debug_str_offsets` contribution. */
function strOffsetsContributionAt(table, start, littleEndian = true) {
  if (!table || !Number.isSafeInteger(start) || start < 0 || start + 4 > table.length) return null;
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const initialLength = view.getUint32(start, littleEndian);
  let length;
  let lengthFieldSize;
  let entrySize;
  if (initialLength === 0xffffffff) {
    if (start + 12 > table.length) return null;
    const wideLength = view.getBigUint64(start + 4, littleEndian);
    if (wideLength > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    length = Number(wideLength);
    lengthFieldSize = 12;
    entrySize = 8;
  } else {
    if (initialLength >= 0xfffffff0) return null;
    length = initialLength;
    lengthFieldSize = 4;
    entrySize = 4;
  }
  // version(2) + padding(2); the padding field is reserved and must be zero.
  if (length < 4) return null;
  const bodyStart = start + lengthFieldSize;
  const end = bodyStart + length;
  if (!Number.isSafeInteger(end) || end > table.length) return null;
  const entriesStart = bodyStart + 4;
  if (view.getUint16(bodyStart, littleEndian) !== 5 || view.getUint16(bodyStart + 2, littleEndian) !== 0) return null;
  if ((end - entriesStart) % entrySize !== 0) return null;
  return { start, entriesStart, end, entrySize };
}

/** Finds the contribution whose zeroth string-offset entry is `base`. */
function strOffsetsContributionAtBase(table, base, expectedOffsetSize, state = null, littleEndian = true) {
  if (!table || !Number.isSafeInteger(base) || base < 0 || base > table.length) return null;
  const cacheKey = `${base}:${expectedOffsetSize}`;
  if (state?.cache?.has(cacheKey)) return state.cache.get(cacheKey);
  // REG-DWARF-LINEAR-CONTRIBUTIONS: see debugAddrContributionAtBase.
  const walk = state ? (state.walk ||= { next: 0, seen: new Map() }) : { next: 0, seen: new Map() };
  const known = walk.seen.get(base);
  let start = walk.next;
  let resolved = known?.entrySize === expectedOffsetSize ? known : null;
  while (known == null && start <= base && start < table.length) {
    if (state && state.scans >= state.maxScans) {
      state.exhausted = true;
      break;
    }
    if (state) state.scans += 1;
    const contribution = strOffsetsContributionAt(table, start, littleEndian);
    if (!contribution) break;
    walk.seen.set(contribution.entriesStart, contribution);
    walk.next = contribution.end;
    if (base === contribution.entriesStart) {
      resolved = contribution.entrySize === expectedOffsetSize ? contribution : null;
      break;
    }
    // A base inside a contribution but not at its zeroth entry is not the
    // authority described by that contribution header. Scanning from the
    // section start prevents embedded entry bytes from impersonating a header.
    if (base >= contribution.start && base < contribution.end) break;
    start = contribution.end;
  }
  if (state?.cache) state.cache.set(cacheKey, resolved);
  return resolved;
}

/** Resolves the string for a DW_FORM_strx index through `.debug_str_offsets`. */
function strxString(index, unit, sections, contributionState = null, strings = null) {
  const table = sections.debug_str_offsets;
  if (!table || !sections.debug_str || !strings) return null;
  const entrySize = unit.offsetSize;
  let contribution;
  let base = unit.strOffsetsBase;
  // The pre-standard split format has bare offsets with no contribution header.
  if (unit.version < 5) {
    if (!unit.split) return null;
    contribution = { end: table.length };
    base = 0;
  } else
  if (base == null) {
    // Split DWARF object files may omit the base because their contribution is
    // not link-concatenated. Without package-index context, only a single
    // section-wide contribution can be bound safely (#4237).
    if (unit.version !== 5 || (unit.unitType !== DW_UT.split_compile && unit.unitType !== DW_UT.split_type)) return null;
    contribution = strOffsetsContributionAt(table, 0, unit.littleEndian);
    if (!contribution || contribution.entrySize !== entrySize || contribution.end !== table.length) return null;
    base = contribution.entriesStart;
  } else {
    contribution = strOffsetsContributionAtBase(table, base, entrySize, contributionState, unit.littleEndian);
    if (!contribution) return null;
  }
  const indexNumber = Number(index);
  if (!Number.isSafeInteger(indexNumber) || indexNumber < 0) return null;
  const relative = indexNumber * entrySize;
  if (!Number.isSafeInteger(relative)) return null;
  const at = base + relative;
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(at + entrySize) || at + entrySize > contribution.end) return null;
  strings.chargeScan(entrySize);
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const rawOffset = entrySize === 8 ? view.getBigUint64(at, unit.littleEndian) : BigInt(view.getUint32(at, unit.littleEndian));
  if (rawOffset > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return strings.resolve('debug_str', sections.debug_str, Number(rawOffset));
}

/**
 * Finds the `.debug_addr` contribution whose first address entry is `base`.
 *
 * DW_AT_addr_base names the first entry, not the contribution header. Walking
 * contribution lengths from the section start lets addrx resolution prove that
 * the base is not a header/interior offset and binds it to the header fields
 * that define the entry layout (#6184).
 */
function debugAddrContributionAtBase(table, base, state = null, littleEndian = true, sharedTable = false) {
  if (!table || !Number.isSafeInteger(base) || base < 0 || base > table.length) return null;
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  // REG-DWARF-LINEAR-CONTRIBUTIONS (tests/loader-dwarf-sections.test.mjs): each
  // unit has its own base. Walking from the section start for every one spent
  // the 4,096-header budget at unit 90 of a 189-unit Go binary, and 6,100 of
  // its 6,144 functions lost their address. One walk serves all bases.
  const walk = state ? (state.walk ||= { next: 0, seen: new Map() }) : { next: 0, seen: new Map() };
  if (walk.seen.has(base)) return walk.seen.get(base);
  // REG-DWARF-GO-SHARED-ADDR (tests/loader-dwarf-sections.test.mjs): the Go
  // linker writes one contribution for the program and lets every unit's
  // base point at its own first entry inside it.
  const holds = (c) => sharedTable && base > c.entriesStart && base < c.end && (base - c.entriesStart) % c.addressSize === 0;
  if (base < walk.next) {
    for (const c of sharedTable ? walk.seen.values() : []) if (holds(c)) return c;
    return null;
  }
  let offset = walk.next;
  while (offset <= base && offset < table.length) {
    if (state && state.scans >= state.maxScans) {
      state.exhausted = true;
      return null;
    }
    if (state) state.scans += 1;
    if (offset + 4 > table.length) return null;
    state?.byteBudget?.charge(4);
    const initialLength = view.getUint32(offset, littleEndian);
    let length;
    let lengthFieldSize;
    if (initialLength === 0xffffffff) {
      if (offset + 12 > table.length) return null;
      state?.byteBudget?.charge(8);
      const wideLength = view.getBigUint64(offset + 4, littleEndian);
      if (wideLength > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      length = Number(wideLength);
      lengthFieldSize = 12;
    } else {
      // 0xfffffff0..0xfffffffe are reserved initial-length encodings.
      if (initialLength >= 0xfffffff0) return null;
      length = initialLength;
      lengthFieldSize = 4;
    }
    // version(2) + address_size(1) + segment_selector_size(1)
    if (length < 4) return null;
    const bodyStart = offset + lengthFieldSize;
    const end = bodyStart + length;
    if (!Number.isSafeInteger(end) || end > table.length) return null;
    const entriesStart = bodyStart + 4;
    if (entriesStart > end) return null;
    state?.byteBudget?.charge(4);
    const contribution = {
      entriesStart,
      end,
      version: view.getUint16(bodyStart, littleEndian),
      addressSize: view.getUint8(bodyStart + 2),
      segmentSelectorSize: view.getUint8(bodyStart + 3),
    };
    walk.seen.set(entriesStart, contribution);
    walk.next = end;
    if (base === entriesStart) return contribution;
    // A base inside this contribution but not at its first entry is not the
    // authority described by this header (including header/interior offsets).
    if (base >= offset && base < end) return holds(contribution) ? contribution : null;
    offset = end;
  }
  return null;
}

/** Resolves a DW_FORM_addrx* index through a validated DWARF5 `.debug_addr` contribution. */
function addrxAddress(index, unit, sections, state = null) {
  const table = sections.debug_addr;
  const base = unit.addrBase;
  let contribution;
  if (unit.version < 5) {
    // GNU split DWARF 4: DW_AT_GNU_addr_base of the skeleton, no header.
    if (!unit.split || !table || base == null) return null;
    contribution = { version: 5, addressSize: unit.addressSize, segmentSelectorSize: 0, end: table.length };
  } else
  if (state?.cache?.has(base)) {
    contribution = state.cache.get(base);
  } else {
    // The shared state is charged by contribution header below, not once per
    // lookup: a late base may otherwise make a fresh full-section walk for
    // every distinct CU and exceed the global work budget (#6184).
    contribution = debugAddrContributionAtBase(table, base, state, unit.littleEndian, unit.language === DW_LANG_GO);
    if (state?.cache) state.cache.set(base, contribution);
  }
  if (!contribution
      || contribution.version !== 5
      || contribution.addressSize !== unit.addressSize
      || contribution.addressSize < 1
      || contribution.addressSize > 8
      || contribution.segmentSelectorSize !== 0) return null;
  const indexNumber = Number(index);
  if (!Number.isSafeInteger(indexNumber) || indexNumber < 0) return null;
  const entrySize = contribution.addressSize;
  const relative = indexNumber * entrySize;
  if (!Number.isSafeInteger(relative)) return null;
  const at = base + relative;
  if (!Number.isSafeInteger(at) || at + entrySize > contribution.end) return null;
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  let value = 0n;
  for (let i = 0; i < entrySize; i += 1) {
    state?.byteBudget?.charge(1);
    const byte = BigInt(view.getUint8(at + i));
    value = unit.littleEndian ? (value | (byte << BigInt(8 * i))) : ((value << 8n) | byte);
  }
  return value;
}

// REG-RET-X0-CU-RANGES (tests/dwarf-and-rename-wiring.test.mjs).
// Only a direct four-byte function extent may use this CU coverage check.
// #5731: do not invent a low_pc or mark a range-only DIE complete.
const retCuIntervals = new WeakMap();
function readRetCuIntervals(table, target, byteBudget, endian) {
  // DWARF32 v5, one bounded contribution with no offset table. Scan from
  // the header to reject sec_offset into the payload of another list.
  if (!(table instanceof Uint8Array) || table.length > 65536 || target == null ||
      target < 12n || target >= BigInt(table.length)) return null;
  const r = new Cursor(table, 0, byteBudget, endian);
  if (r.u32() !== table.length - 4 || r.u16() !== 5 || r.u8() !== 8 ||
      r.u8() !== 0 || r.u32() !== 0) return null;
  const intervals = [];
  while (!r.eof) {
    const selected = r.offset === Number(target);
    if (!selected && r.offset > Number(target)) return null;
    let base = null;
    while (true) {
      const op = r.u8();
      if (op === 0) break;
      if (op === 5) { base = r.u64(); continue; } // DW_RLE_base_address
      let start, end;
      if (op === 4 && base != null) { // DW_RLE_offset_pair
        start = base + r.uleb();
        end = base + r.uleb();
      } else if (op === 7) { // DW_RLE_start_length
        start = r.u64();
        end = start + r.uleb();
      } else return null;
      if (start > end || end > 0xffffffffffffffffn) return null;
      if (selected && start !== end) {
        if (intervals.length >= 64 || intervals.some(([lo, hi]) => start < hi && end > lo)) return null;
        intervals.push([start, end]);
      }
    }
    if (selected) return intervals;
  }
  return null;
}

/**
 * Walks `.debug_info` and returns the DIE forest.
 *
 * DIEs are kept flat, keyed by their section offset, with a `parent` link. That
 * is what DW_AT_type references need, and it avoids building a deep object
 * graph for a structure that is already addressed by offset.
 *
 * `skeletons` marks the input as split DWARF (`.dwo`) and maps each unit's dwo
 * id to the skeleton facts the executable keeps (`{ addrBase }`). `typesOffset`
 * is where a DWARF 4 `.debug_types` section was appended to `.debug_info`.
 *
 * @param {Partial<Record<keyof typeof DEBUG_DEFAULT_BUDGET, number>> & {
 *   maxAbbrevDeclarations?: number, maxAbbrevAttributes?: number,
 *   maxDecodedStringBytes?: number, maxDieAttributeEntries?: number,
 *   maxAddrContributionScans?: number
 * }} [budget]
 */
export function parseDebugInfo(sections, budget = DEBUG_DEFAULT_BUDGET, { signal = null, endian = null, skeletons = null, typesOffset = null } = {}) {
  const info = sections.debug_info;
  const diagnostics = [];
  const dies = new Map();
  if (!(info instanceof Uint8Array)) {
    const reason = info == null ? 'missing .debug_info' : 'invalid .debug_info buffer';
    return { dies, units: [], diagnostics: [reason], complete: false, cancelled: false };
  }
  const resolvedEndian = resolveDebugEndian(endian);
  if (resolvedEndian == null) return { dies, units: [], diagnostics: ['debug image byte order unavailable'], complete: false, cancelled: false };
  const littleEndian = resolvedEndian === 'little';
  // Missing or malformed budgets fall back to explicit defaults, never disable
  // a cap: comparisons against undefined/NaN are always false (#5352, #3932,
  // #5604). maxRecords merges over the shared provider defaults; the abbrev
  // caps use their own DWARF-specific defaults.
  const { maxBytesScanned, maxRecords, maxDepth } = resolveDebugBudget(budget);
  const maxAbbrevDeclarations = Number.isSafeInteger(budget?.maxAbbrevDeclarations) && budget.maxAbbrevDeclarations > 0
    ? budget.maxAbbrevDeclarations
    : DEFAULT_MAX_ABBREV_DECLARATIONS;
  const maxAbbrevAttributes = Number.isSafeInteger(budget?.maxAbbrevAttributes) && budget.maxAbbrevAttributes > 0
    ? budget.maxAbbrevAttributes
    : DEFAULT_MAX_ABBREV_ATTRIBUTES;
  const maxDecodedStringBytes = Number.isSafeInteger(budget?.maxDecodedStringBytes) && budget.maxDecodedStringBytes > 0
    ? budget.maxDecodedStringBytes
    : DEFAULT_MAX_DECODED_STRING_BYTES;
  const maxDieAttributeEntries = Number.isSafeInteger(budget?.maxDieAttributeEntries) && budget.maxDieAttributeEntries > 0
    ? budget.maxDieAttributeEntries
    : DEFAULT_MAX_DIE_ATTRIBUTE_ENTRIES;

  const units = [];
  const typeUnits = new Map();          // type signature -> DIE offset
  const pendingSignatures = [];         // attributes waiting for that map
  const structurallyMalformedUnits = new Set();
  let rangeRoot = null;
  const byteBudget = createByteBudget(maxBytesScanned);
  const strings = createStringResolver(byteBudget, maxDecodedStringBytes);
  const attributeBudget = createAttributeEntryBudget(maxDieAttributeEntries);
  const cursor = new Cursor(info, 0, byteBudget, resolvedEndian);
  const abbrevCache = new Map();
  const requestedAddrContributionScans = Number.isSafeInteger(budget?.maxAddrContributionScans)
    && budget.maxAddrContributionScans > 0
    ? budget.maxAddrContributionScans
    : DEFAULT_MAX_ADDR_CONTRIBUTION_SCANS;
  const addrContributionState = {
    cache: new Map(),
    byteBudget,
    maxScans: Math.max(1, Math.min(requestedAddrContributionScans, DEFAULT_MAX_ADDR_CONTRIBUTION_SCANS, maxRecords)),
    scans: 0,
    exhausted: false,
  };
  const strOffsetsContributionState = {
    cache: new Map(),
    maxScans: Math.max(1, Math.min(DEFAULT_MAX_STR_OFFSETS_CONTRIBUTION_SCANS, maxRecords)),
    scans: 0,
    exhausted: false,
  };
  const abbrevState = {
    declarations: 0,
    attributes: 0,
    byteBudget,
    maxDeclarations: maxAbbrevDeclarations,
    maxAttributes: maxAbbrevAttributes,
    isCancelled: () => signal?.aborted === true,
  };
  let recordCount = 0;
  let foreignUnits = 0;
  let complete = true;
  let cancelled = false;

  while (cursor.offset + 11 <= info.length) {
    if (abbrevState.isCancelled()) {
      diagnostics.push('debug parse cancelled');
      complete = false;
      cancelled = true;
      break;
    }
    const unitStart = cursor.offset;
    let length;
    let offsetSize = 4;
    let version;
    let abbrevOffset;
    let addressSize;
    let unitType = 0x01;
    let unitEnd;
    try {
      length = cursor.u32();
      if (length === 0xffffffff) {
        if (cursor.offset + 8 > info.length) {
          diagnostics.push(`truncated compilation unit at 0x${unitStart.toString(16)}`);
          complete = false;
          break;
        }
        length = Number(cursor.u64());
        offsetSize = 8;
      }
      if (length === 0 || cursor.offset + length > info.length) {
        diagnostics.push(`truncated compilation unit at 0x${unitStart.toString(16)}`);
        complete = false;
        break;
      }
      unitEnd = cursor.offset + length;
      cursor.limit = unitEnd;   // attribute reads are unit-local (#1860)
      // The declared unit length must contain the complete common header.
      // Section-level availability does not authorize reads across this unit's
      // own declared boundary (#4038).
      if (cursor.offset + 2 > unitEnd) {
        diagnostics.push(`truncated compilation unit at 0x${unitStart.toString(16)}`);
        complete = false;
        cursor.offset = unitEnd;
        cursor.limit = info.length;
        continue;
      }
      version = cursor.u16();
      const commonHeaderRemainder = version >= 5 ? 2 + offsetSize : offsetSize + 1;
      if (cursor.offset + commonHeaderRemainder > unitEnd) {
        diagnostics.push(`truncated compilation unit at 0x${unitStart.toString(16)}`);
        complete = false;
        cursor.offset = unitEnd;
        cursor.limit = info.length;
        continue;
      }
      if (version >= 5) {
        unitType = cursor.u8();
        addressSize = cursor.u8();
        abbrevOffset = offsetSize === 8 ? Number(cursor.u64()) : cursor.u32();
      } else {
        abbrevOffset = offsetSize === 8 ? Number(cursor.u64()) : cursor.u32();
        addressSize = cursor.u8();
      }
    } catch (error) {
      if (isByteBudgetError(error)) {
        diagnostics.push(BYTE_BUDGET_DIAGNOSTIC);
        complete = false;
        break;
      }
      throw error;
    }
    if (version < 2 || version > 5) {
      diagnostics.push(`unsupported DWARF version ${version} at 0x${unitStart.toString(16)}`);
      complete = false;
      cursor.offset = unitEnd;
      cursor.limit = info.length;   // the unit-end advance itself is not unit-local
      continue;
    }
    // #10044: DW_FORM_addr supports every width from one to eight bytes.
    // The three-byte regression is in dwarf5-unit-type-header-3810.test.mjs.
    if (addressSize < 1 || addressSize > 8) {
      diagnostics.push(`unsupported DWARF address size ${addressSize} at 0x${unitStart.toString(16)}`);
      complete = false;
      cursor.offset = unitEnd;
      cursor.limit = info.length;
      continue;
    }

    // DWARF5 extends the common unit header according to unit_type. These bytes
    // are metadata, not DIE abbreviation codes (#3810). Reads stay unit-local so
    // truncated type signatures/type_offsets/dwo_ids fail closed.
    let typeSignature = null, typeOffset = null, dwoId = null;
    if (version === 4 && typesOffset != null && unitStart >= typesOffset) {
      unitType = DW_UT.type;
      try {
        typeSignature = cursor.u64();
        typeOffset = offsetSize === 8 ? Number(cursor.u64()) : cursor.u32();
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        diagnostics.push(isByteBudgetError(error) ? BYTE_BUDGET_DIAGNOSTIC : `truncated type unit header at 0x${unitStart.toString(16)}`);
        complete = false;
        break;
      }
    }
    if (version === 5) {
      const validUnitType = unitType === DW_UT.compile
        || unitType === DW_UT.type
        || unitType === DW_UT.partial
        || unitType === DW_UT.skeleton
        || unitType === DW_UT.split_compile
        || unitType === DW_UT.split_type;
      if (!validUnitType) {
        diagnostics.push(`unsupported DWARF5 unit type 0x${unitType.toString(16)} at 0x${unitStart.toString(16)}`);
        complete = false;
        cursor.offset = unitEnd;
        cursor.limit = info.length;
        continue;
      }
      try {
        if (unitType === DW_UT.type || unitType === DW_UT.split_type) {
          typeSignature = cursor.u64();
          typeOffset = offsetSize === 8 ? Number(cursor.u64()) : cursor.u32();
        } else if (unitType === DW_UT.skeleton || unitType === DW_UT.split_compile) {
          dwoId = cursor.u64();
        }
      } catch (error) {
        if (isByteBudgetError(error)) {
          diagnostics.push(BYTE_BUDGET_DIAGNOSTIC);
          complete = false;
          break;
        }
        diagnostics.push(`truncated DWARF5 unit header at 0x${unitStart.toString(16)}`);
        complete = false;
        cursor.offset = unitEnd;
        cursor.limit = info.length;
        continue;
      }
    }

    /**
     * @type {{
     *   start: number, version: number, addressSize: number, offsetSize: number, abbrevOffset: number,
     *   unitType: number, strOffsetsBase: number | null, addrBase: number | null, littleEndian: boolean,
     *   split?: boolean, dwoId?: bigint | null, root?: number, language?: number, rangesUnsupportedReported?: boolean
     * }}
     */
    const unit = { start: unitStart, version, addressSize, offsetSize, abbrevOffset, unitType, strOffsetsBase: null, addrBase: null, littleEndian,
      ...(skeletons ? { split: true } : {}), ...(dwoId != null ? { dwoId } : {}) };
    if (typeSignature != null && !typeUnits.has(typeSignature)) typeUnits.set(typeSignature, unitStart + typeOffset);
    // REG-DWARF-FOREIGN-SPLIT-UNIT (tests/loader-dwarf-sections.test.mjs): one
    // `.dwo` can hold units of several builds. A unit no skeleton names is not
    // read: its types would describe another program and spend the budget.
    if (skeletons && dwoId != null && !skeletons.has(dwoId)) {
      foreignUnits += 1;
      cursor.offset = unitEnd;
      cursor.limit = info.length;
      continue;
    }
    if (skeletons && dwoId != null) unit.addrBase = skeletons.get(dwoId)?.addrBase ?? null;
    let abbrev;
    let duplicateCode = false;
    let invalidChildByte = false;
    if (abbrevCache.has(abbrevOffset)) {
      const cached = abbrevCache.get(abbrevOffset);
      abbrev = cached.table;
      duplicateCode = cached.duplicateCode;
      invalidChildByte = cached.invalidChildByte ?? false;
    } else {
      let parsedAbbrev;
      try {
        parsedAbbrev = parseAbbrev(sections.debug_abbrev, abbrevOffset, abbrevState);
      } catch (error) {
        const boundedReadFailure = error instanceof RangeError
          && ['dwarf-read-past-limit', 'dwarf-uleb-too-long', 'dwarf-sleb-too-long'].includes(error.message);
        if (!boundedReadFailure) throw error;
        const malformed = error.message !== 'dwarf-read-past-limit';
        diagnostics.push(`${malformed ? 'malformed' : 'truncated'} abbreviation table for unit at 0x${unitStart.toString(16)}`);
        complete = false;
        cursor.offset = unitEnd;
        cursor.limit = info.length;
        continue;
      }
      if (parsedAbbrev.stopReason != null) {
        complete = false;
        if (parsedAbbrev.stopReason === 'cancelled') {
          diagnostics.push('debug parse cancelled');
          cancelled = true;
        } else if (parsedAbbrev.stopReason === 'declaration-budget') {
          diagnostics.push('abbreviation declaration budget exhausted');
        } else if (parsedAbbrev.stopReason === 'byte-budget') {
          diagnostics.push(BYTE_BUDGET_DIAGNOSTIC);
        } else {
          diagnostics.push('abbreviation attribute budget exhausted');
        }
        break;
      }
      abbrev = parsedAbbrev.table;
      duplicateCode = parsedAbbrev.duplicateCode;
      invalidChildByte = parsedAbbrev.invalidChildByte;
      abbrevCache.set(abbrevOffset, { table: abbrev, duplicateCode, invalidChildByte });
    }
    if (abbrev.size === 0) {
      diagnostics.push(`no abbreviations for unit at 0x${unitStart.toString(16)}`);
      complete = false;
      cursor.offset = unitEnd;
      cursor.limit = info.length;   // the unit-end advance itself is not unit-local
      continue;
    }
    if (duplicateCode) {
      diagnostics.push(`duplicate abbreviation code in table at 0x${abbrevOffset.toString(16)}`);
      complete = false;
    }
    if (invalidChildByte) {
      // DWARF v5 Table 7.4: only 0x00/0x01 are child determination encodings;
      // anything else made the declaration structure unreliable (#5237).
      diagnostics.push(`abbreviation table at 0x${abbrevOffset.toString(16)} has an invalid child determination byte`);
      complete = false;
    }

    const stack = [];
    let rootDie = null;
    let foreign = false;
    let unitComplete = true;
    // A structural violation (wrong root tag, extra top-level DIE) fails the
    // unit closed but does not stop the walk: later DIE offsets and their
    // facts stay available, and only the completeness claim is withheld.
    let unitStructurallyMalformed = false;
    while (cursor.offset < unitEnd) {
      if (abbrevState.isCancelled()) {
        diagnostics.push('debug parse cancelled');
        complete = false;
        unitComplete = false;
        cancelled = true;
        break;
      }
      if (recordCount >= maxRecords) {
        diagnostics.push('record budget exhausted');
        complete = false;
        unitComplete = false;
        break;
      }
      const dieOffset = cursor.offset;
      let code;
      try {
        code = cursor.abbrevCode();
      } catch (error) {
        if (isByteBudgetError(error)) {
          diagnostics.push(BYTE_BUDGET_DIAGNOSTIC);
          complete = false;
          unitComplete = false;
          break;
        }
        // A DIE header that overruns the unit is the same truncation as an
        // attribute read past the boundary (#1860): fail closed, do not resync.
        const why = error instanceof RangeError && error.message === 'dwarf-uleb-too-long'
          ? 'malformed DIE abbreviation code'
          : 'read past unit boundary';
        diagnostics.push(`${why} at 0x${dieOffset.toString(16)}`);
        complete = false;
        unitComplete = false;
        break;
      }
      if (code === 0n) {
        // DWARF4 §2.3 / v5 §2.3: sibling chains terminate with a null entry.
        // A null entry with no open sibling chain is structure nobody declared,
        // not a no-op (#5244).
        if (stack.length === 0) {
          diagnostics.push(`unmatched null DIE entry at 0x${dieOffset.toString(16)}`);
          complete = false;
          unitComplete = false;
          continue;
        }
        // A complete abbreviation does not imply its child list terminated.
        dies.get(stack.pop()).childrenComplete = true;
        continue;
      }
      if (stack.length >= maxDepth) {
        diagnostics.push('depth budget exhausted');
        complete = false;
        unitComplete = false;
        break;
      }
      const declaration = abbrev.get(code);
      if (!declaration) {
        diagnostics.push(`unknown abbreviation code ${code} at 0x${dieOffset.toString(16)}`);
        complete = false;
        unitComplete = false;
        break;
      }
      const tagSupported = SUPPORTED_DW_TAGS.has(declaration.tag);
      if (!tagSupported) {
        diagnostics.push(`unsupported tag 0x${declaration.tag.toString(16)} at 0x${dieOffset.toString(16)}`);
        complete = false;
      }
      // A .debug_info compilation unit roots at exactly one DW_TAG_compile_unit
      // or DW_TAG_partial_unit DIE (DWARF4 §7.5). Any other root tag, or a
      // second top-level DIE, is a structure the format cannot express (#5251).
      // The unit fails closed; the remaining DIEs keep parsing so their facts
      // stay available without the result ever claiming completeness. DWARF5
      // roots are a per-unit-type contract and are validated separately.
      if (stack.length === 0) {
        if (rootDie == null) {
          rootDie = dieOffset;
          unit.root = dieOffset;
          let validRoot = false;
          if (version < 5) {
            validRoot = declaration.tag === DW_TAG.compile_unit || declaration.tag === DW_TAG.partial_unit
              || (unitType === DW_UT.type && declaration.tag === DW_TAG.type_unit);
          } else if (unitType === DW_UT.compile || unitType === DW_UT.split_compile) {
            validRoot = declaration.tag === DW_TAG.compile_unit;
          } else if (unitType === DW_UT.partial) {
            validRoot = declaration.tag === DW_TAG.partial_unit;
          } else if (unitType === DW_UT.skeleton) {
            validRoot = declaration.tag === DW_TAG.skeleton_unit;
          } else if (unitType === DW_UT.type || unitType === DW_UT.split_type) {
            validRoot = declaration.tag === DW_TAG.type_unit;
          }
          if (!validRoot) {
            diagnostics.push(
              version < 5
                ? `unit at 0x${unitStart.toString(16)} does not start with a compilation or partial unit DIE (tag 0x${declaration.tag.toString(16)})`
                : `DWARF5 unit at 0x${unitStart.toString(16)} has unexpected root DIE tag 0x${declaration.tag.toString(16)} for unit type 0x${unitType.toString(16)}`
            );
            complete = false;
            unitStructurallyMalformed = true;
          }
        } else {
          diagnostics.push(`multiple top-level DIEs in unit at 0x${unitStart.toString(16)}`);
          complete = false;
          unitStructurallyMalformed = true;
        }
      }
      const attributes = new Map();
      // Keep the first declaration for deterministic decoding, but never
      // publish a DIE from an ambiguous abbreviation table as complete
      // evidence (#5728).
      let dieComplete = !duplicateCode && !invalidChildByte && tagSupported;
      // #8733 (tests/phase7/debug/issue-8733-dwarf-strp-alias-budget.test.mjs):
      // A direct string offset is resolved in readForm. Avoid allocating a
      // second iterator and key/value pairs for each already-resolved DIE.
      let deferred = false;
      let signatures = null;
      try {
        for (let i = 0; i < declaration.attributes.length; i++) {
          const spec = declaration.attributes[i];
          // The declaration parse was bounded once per abbreviation table; this
          // is the bound on applying it. Zero-byte forms create the same
          // retained per-DIE state as a wide form, so they are charged too.
          attributeBudget.charge(1);
          const read = readForm(cursor, spec.form, unit, sections, spec.implicitConst, strings, attributeBudget, strings.decodedBudget);
          const resolvedForm = read.form ?? spec.form;
          if (read.signature != null) {
            (signatures ||= []).push({ attribute: spec.attribute, signature: read.signature });
          } else if (read.unsupported) {
            dieComplete = false;
            diagnostics.push(`unsupported form 0x${resolvedForm.toString(16)} at 0x${dieOffset.toString(16)}`);
            if (read.fatal) { unitComplete = false; break; }
          }
          // strx forms need the unit's str_offsets base, which may appear in this
          // very DIE, so they are resolved after the whole attribute list is read.
          deferred ||= STRX_FORM_SET.has(resolvedForm) || ADDRX_FORM_SET.has(resolvedForm)
            || (spec.attribute === DW_AT.location && resolvedForm === DW_FORM.exprloc);
          attributes.set(spec.attribute, { form: resolvedForm, value: read.value });
        }
      } catch (error) {
        if (pushBudgetDiagnostic(diagnostics, error)) {
          complete = false;
          unitComplete = false;
          break;
        }
        // A read past the unit boundary (a block whose declared length overruns
        // the unit, #1860) is a truncation, not an exception to propagate: the
        // unit fails closed with a diagnostic, like any other truncated record.
        diagnostics.push(`read past unit boundary at 0x${dieOffset.toString(16)}`);
        complete = false;
        unitComplete = false;
      }
      if (!unitComplete) { complete = false; break; }

      if (attributes.has(DW_AT.str_offsets_base)) {
        const rawBig = bigNumeric(attributes.get(DW_AT.str_offsets_base).value);
        const base = rawBig != null && rawBig >= 0n && rawBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rawBig) : null;
        unit.strOffsetsBase = base;
        if (base == null) {
          dieComplete = false;
          unitComplete = false;
          complete = false;
        }
      }
      if (stack.length === 0) unit.language = Number(attributes.get(DW_AT.language)?.value ?? 0);
      if (attributes.has(DW_AT.addr_base)) {
        const rawBig = bigNumeric(attributes.get(DW_AT.addr_base).value);
        const base = rawBig != null && rawBig >= 0n && rawBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rawBig) : null;
        // addr_base is a section offset in bytes: it must land inside
        // `.debug_addr` past its header, or no addrx entry can resolve (#6184).
        unit.addrBase = base != null && sections.debug_addr && base <= sections.debug_addr.length
          ? base
          : null;
        if (base == null) {
          dieComplete = false;
          unitComplete = false;
          complete = false;
        }
      }
      if (skeletons && unit.dwoId == null && attributes.has(DW_AT.gnu_dwo_id)) {
        unit.dwoId = bigNumeric(attributes.get(DW_AT.gnu_dwo_id).value);
        if (!skeletons.has(unit.dwoId)) { foreign = true; break; }
        unit.addrBase = skeletons.get(unit.dwoId)?.addrBase ?? null;
      }
      try {
        if (deferred) for (const [attribute, entry] of attributes) {
          // Deferred index resolution is per-DIE work too: charging it keeps a
          // small-byte form from moving the same amplification sideways (#8752).
          if (STRX_FORM_SET.has(entry.form) || ADDRX_FORM_SET.has(entry.form)) attributeBudget.charge(1);
          // REG-DWARF-SCALAR-ADDRX: a whole DW_OP_addrx location, optionally
          // moved by DW_OP_plus_uconst (a member of a merged global). Never
          // treat the index itself as an address or discard another suffix.
          if (declaration.tag === DW_TAG.variable && attribute === DW_AT.location &&
              (unit.addressSize === 8 || unit.addressSize === 4) && unit.addrBase != null &&
              (entry.form === DW_FORM.exprloc || entry.form === DW_FORM.block1) && entry.value instanceof Uint8Array &&
              (entry.value[0] === DW_OP.addrx || entry.value[0] === DW_OP.gnu_addr_index)) {
            attributeBudget.charge(1);
            const index = readExprUleb(entry.value, 1);
            const add = index && entry.value[index.next] === DW_OP.plus_uconst ? readExprUleb(entry.value, index.next + 1) : null;
            if (index && (add ?? index).next === entry.value.length) {
              const addr = addrxAddress(index.value, unit, sections, addrContributionState);
              if (addr != null) entry.indexedAddress = BigInt.asUintN(unit.addressSize * 8, addr + (add?.value ?? 0n));
              if (add) entry.indexedOffset = true;
            }
          }
          if (STRX_FORM_SET.has(entry.form)) {
            const resolved = strxString(entry.value, unit, sections, strOffsetsContributionState, strings);
            attributes.set(attribute, { form: entry.form, value: resolved });
            if (resolved == null) {
              // A string-table index that cannot be bound to a validated
              // contribution is unknown evidence, not merely a nameless DIE.
              // Fail the parse closed so provider-level status cannot remain
              // complete while an indexed string was unresolved (#4237).
              dieComplete = false;
              complete = false;
              diagnostics.push(`unresolved DW_FORM_strx index ${entry.value} at 0x${dieOffset.toString(16)}`);
              if (strOffsetsContributionState.exhausted) {
                const diagnostic = 'debug_str_offsets contribution scan budget exhausted';
                if (!diagnostics.includes(diagnostic)) diagnostics.push(diagnostic);
              }
            }
          } else if (ADDRX_FORM_SET.has(entry.form)) {
            // addrx forms are indices into `.debug_addr`, not addresses (#6184).
            // An unresolvable index stays unknown (null) and marks the DIE
            // partial: publishing the raw index as an address would point
            // consumers at a function start that does not exist.
            const resolved = unit.version >= 5 || unit.split ? addrxAddress(entry.value, unit, sections, addrContributionState) : null;
            attributes.set(attribute, { form: entry.form, value: resolved, addressForm: resolved != null });
            if (resolved == null) {
              // An address the parser cannot establish must make the whole unit's
              // evidence partial, not only the DIE: a raw index must never be
              // published as a PC (#6184).
              dieComplete = false;
              complete = false;
              diagnostics.push(`unresolved DW_FORM_addrx index ${entry.value} at 0x${dieOffset.toString(16)}`);
              if (addrContributionState.exhausted) {
                const diagnostic = 'debug_addr contribution scan budget exhausted';
                if (!diagnostics.includes(diagnostic)) diagnostics.push(diagnostic);
              }
            }
          }
        }
      } catch (error) {
        if (!pushBudgetDiagnostic(diagnostics, error)) {
          throw error;
        }
        complete = false;
        unitComplete = false;
      }
      if (!unitComplete) { complete = false; break; }
      // DW_AT_ranges carries non-contiguous address evidence in
      // .debug_rnglists/.debug_ranges. No resolver exists for either format,
      // so a DIE that locates its code only through a range list cannot claim
      // complete evidence: the DIE stays incomplete (no fabricated address)
      // and the parse result never reports complete (#5731). Sibling DIEs
      // keep parsing so their facts remain available.
      if (attributes.has(DW_AT.ranges)) {
        if (dieComplete && declaration.tag === DW_TAG.compile_unit && !stack.length &&
            unit.version === 5 && unit.offsetSize === 4 && unit.addressSize === 8 &&
            attributes.get(DW_AT.ranges)?.form === DW_FORM.sec_offset &&
            attributes.get(DW_AT.low_pc)?.form === DW_FORM.addr &&
            attributes.get(DW_AT.low_pc).value === 0n && !attributes.has(DW_AT.high_pc)) {
          rangeRoot = dieOffset;
        }
        dieComplete = false;
        complete = false;
        if (!unit.rangesUnsupportedReported) {
          diagnostics.push('DW_AT_ranges range lists (.debug_rnglists/.debug_ranges) are not resolvable; affected DIEs stay incomplete');
          unit.rangesUnsupportedReported = true;
        }
      }

      const lowPcEntry = attributes.get(DW_AT.low_pc);
      const highPcEntry = attributes.get(DW_AT.high_pc);
      // DW_AT_low_pc is an address. A form that yields a block or a string has
      // no address meaning at all, and the provider must not publish a DIE whose
      // address symbols() cannot render (#8814).
      const lowPcNum = lowPcEntry?.value != null ? bigNumeric(lowPcEntry.value) : null;
      if (lowPcEntry?.value != null && (lowPcNum == null || lowPcNum < 0n)) {
        dieComplete = false;
        complete = false;
        diagnostics.push(`DW_AT_low_pc is not an address at 0x${dieOffset.toString(16)}`);
      }
      // An address-class DW_AT_high_pc is an absolute end address, not an
      // unsigned size. A reversed range is malformed debug evidence: keep the
      // DIE for pagination/diagnostics, but withhold completeness so it cannot
      // become an exact function extent (#4232).
      if (lowPcEntry?.value != null && highPcEntry?.value != null && ADDRESS_CLASS_FORM_SET.has(highPcEntry.form)) {
        const highPcNum = bigNumeric(highPcEntry.value);
        const extent = (lowPcNum != null && lowPcNum >= 0n && highPcNum != null && highPcNum >= 0n)
          ? debugExtentBetween(lowPcEntry.value, highPcEntry.value)
          : null;
        if (extent == null || extent < 0n || extent > MAX_EXACT_DEBUG_EXTENT) {
          dieComplete = false;
          complete = false;
          diagnostics.push(extent != null && extent < 0n
            ? `DW_AT_high_pc precedes DW_AT_low_pc at 0x${dieOffset.toString(16)}`
            : `DW_AT_high_pc range exceeds exact size bounds at 0x${dieOffset.toString(16)}`);
        }
      } else if (highPcEntry?.value != null && !ADDRESS_CLASS_FORM_SET.has(highPcEntry.form)) {
        // DWARF4 §3.3.5: a constant-class DW_AT_high_pc *is* the extent — an
        // offset from low_pc. It still has to be representable in the canonical
        // DebugRecord sizeBytes domain, or the provider would publish evidence
        // it cannot convert when a consumer lists symbols (#8814).
        if (exactDebugExtent(highPcEntry.value) == null) {
          dieComplete = false;
          complete = false;
          diagnostics.push(`DW_AT_high_pc constant extent exceeds exact size bounds at 0x${dieOffset.toString(16)}`);
        }
      }

      const die = {
        offset: dieOffset,
        tag: declaration.tag,
        attributes,
        parent: stack.length ? stack[stack.length - 1] : null,
        unit,
        complete: dieComplete && !signatures,
        childrenComplete: !declaration.hasChildren,
        children: [],
      };
      dies.set(dieOffset, die);
      recordCount += 1;
      if (signatures) pendingSignatures.push({ die, signatures, complete: dieComplete });
      if (die.parent != null) dies.get(die.parent)?.children.push(dieOffset);
      if (declaration.hasChildren) stack.push(dieOffset);
    }
    if (foreign) {
      // DWARF 4 keeps the id on the root DIE, which is not stored yet.
      foreignUnits += 1;
      cursor.offset = unitEnd;
      cursor.limit = info.length;
      continue;
    }
    // A unit whose bytes exactly fill its declared length can still end with a
    // child/sibling chain that was never closed by its terminating null entry;
    // physical truncation and structural truncation are different defects and
    // both must withhold completeness (#5244).
    if (unitComplete && stack.length > 0) {
      diagnostics.push(`unterminated DIE tree at end of unit at 0x${unitStart.toString(16)}`);
      unitStructurallyMalformed = true;
      unitComplete = false;
      complete = false;
    }
    if (unitStructurallyMalformed) {
      unitComplete = false;
      structurallyMalformedUnits.add(unit);
    }
    if (!unitComplete) complete = false;
    units.push(unit);
    cursor.offset = unitEnd;
    cursor.limit = info.length;   // the unit-end advance itself is not unit-local
    if (cancelled) break;
    if (byteBudget.exhausted) {
      if (cursor.offset < info.length) {
        if (!diagnostics.includes(BYTE_BUDGET_DIAGNOSTIC)) diagnostics.push(BYTE_BUDGET_DIAGNOSTIC);
        complete = false;
      }
      break;
    }
    // A decoded-string or attribute-materialization budget hit stops the whole
    // parse, not just one unit: a reused string alias or a reused wide
    // abbreviation would otherwise refill the allowance once per unit (#8733,
    // #8752). Exact-fit input that consumed no further unit stays complete,
    // like the shared byte budget.
    if (strings.decodedExhausted || attributeBudget.exhausted) {
      if (cursor.offset < info.length) {
        for (const [exhausted, diagnostic] of [
          [strings.decodedExhausted, STRING_BUDGET_DIAGNOSTIC],
          [attributeBudget.exhausted, ATTRIBUTE_BUDGET_DIAGNOSTIC],
        ]) {
          if (exhausted && !diagnostics.includes(diagnostic)) diagnostics.push(diagnostic);
        }
        complete = false;
      }
      break;
    }
  }

  if (complete && cursor.offset < info.length) {
    diagnostics.push(`truncated compilation unit at 0x${cursor.offset.toString(16)}`);
    complete = false;
  }

  // #10044: a compile unit with a non-unit root or a second top-level DIE
  // must not publish authoritative records. Keep unaffected units complete.
  // Regression: tests/phase7/debug/dwarf5-unit-type-header-3810.test.mjs.
  if (structurallyMalformedUnits.size > 0) {
    for (const die of dies.values()) {
      if (structurallyMalformedUnits.has(die.unit)) die.complete = false;
    }
  }
  // Optional coverage is read once, only after a complete root traversal.
  // A read failure, incomplete unit or exhausted shared byte budget leaves
  // the range witness absent. Other consumers still see #5731 partial data.
  // DW_FORM_ref_sig8 names a type by signature. It binds only to a type unit of
  // this very input; an unmatched one stays unknown (#4240).
  for (const { die, signatures, complete: ownComplete } of pendingSignatures) {
    let resolved = true;
    for (const { attribute, signature } of signatures) {
      const target = typeUnits.get(signature);
      if (target != null && dies.has(target)) {
        die.attributes.set(attribute, { form: DW_FORM.ref_addr, value: BigInt(target) });
        // A unit keeps a nameless declaration in place of a type it moved out.
        if (attribute === DW_AT.signature) die.signatureTarget = dies.get(target);
      }
      else {
        resolved = false;
        complete = false;
        diagnostics.push(`unsupported form 0x${DW_FORM.ref_sig8.toString(16)} at 0x${die.offset.toString(16)}`);
      }
    }
    die.complete = ownComplete && resolved;
  }
  if (foreignUnits) dropUnusedTypeUnits(dies, units);
  const root = dies.get(rangeRoot);
  if (root?.childrenComplete && units.length === 1 && !structurallyMalformedUnits.size &&
      !cancelled && cursor.offset === info.length && !signal?.aborted) {
    try {
      const intervals = readRetCuIntervals(sections.debug_rnglists,
        bigNumeric(attributeValue(root, DW_AT.ranges)), byteBudget, resolvedEndian);
      if (intervals?.length) retCuIntervals.set(root, intervals);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      diagnostics.push(isByteBudgetError(error) ? BYTE_BUDGET_DIAGNOSTIC : 'invalid CU range list');
    }
  }
  const rangesOf = (die) => {
    try {
      return dieCodeRanges(die, dies, sections, addrContributionState);
    } catch (error) {
      if (error instanceof RangeError) return null;
      throw error;
    }
  };
  return { dies, units, diagnostics, complete, cancelled, rangesOf };
}

/** Beside foreign units, a type unit counts only when an accepted unit refers to it. */
function dropUnusedTypeUnits(dies, units) {
  const isType = (unit) => unit.unitType === DW_UT.type || unit.unitType === DW_UT.split_type;
  const byUnit = new Map();
  for (const die of dies.values()) {
    const list = byUnit.get(die.unit);
    if (list) list.push(die); else byUnit.set(die.unit, [die]);
  }
  const used = new Set(units.filter((unit) => !isType(unit))), queue = [...used];
  while (queue.length) {
    for (const die of byUnit.get(queue.pop()) || []) {
      for (const { form, value } of die.attributes.values()) {
        const owner = form === DW_FORM.ref_addr && typeof value === 'bigint' ? dies.get(Number(value))?.unit : null;
        if (owner && !used.has(owner)) { used.add(owner); queue.push(owner); }
      }
    }
  }
  for (const [offset, die] of dies) if (!used.has(die.unit)) dies.delete(offset);
  units.splice(0, units.length, ...units.filter((unit) => used.has(unit)));
}

const MAX_RANGE_ENTRIES = 4096;

/**
 * Code intervals of a DIE described by DW_AT_ranges, in list order, or null.
 *
 * REG-DWARF-SPLIT-FUNCTION (tests/loader-dwarf-optimized.test.mjs): GCC -O2
 * moves `cold` blocks away, so `main` has DW_AT_ranges and no DW_AT_low_pc.
 * Its name and prototype were dropped. The DIE itself stays incomplete (#5731);
 * this only answers where its code is.
 */
function dieCodeRanges(die, dies, sections, addrState) {
  const entry = die?.attributes?.get(DW_AT.ranges);
  const unit = die?.unit;
  const value = bigNumeric(entry?.value);
  if (!entry || value == null || value < 0n || ![4, 8].includes(unit.addressSize)) return null;
  const root = dies.get(unit.root);
  const modern = unit.version >= 5;
  const table = modern ? sections.debug_rnglists : sections.debug_ranges;
  if (!(table instanceof Uint8Array)) return null;
  let at = Number(value);
  if (entry.form === DW_FORM.rnglistx) {
    // The base names the offset array; its entries are relative to the base.
    const named = bigNumeric(attributeValue(root, DW_AT.rnglists_base));
    const base = named != null ? Number(named) : unit.split || unit.unitType === DW_UT.split_compile ? (unit.offsetSize === 8 ? 20 : 12) : null;
    if (base == null) return null;
    const slot = new Cursor(table, base + at * unit.offsetSize, null, unit.littleEndian ? 'little' : 'big');
    at = base + (unit.offsetSize === 8 ? Number(slot.u64()) : slot.u32());
  }
  if (!Number.isSafeInteger(at) || at < 0 || at >= table.length) return null;
  const r = new Cursor(table, at, null, unit.littleEndian ? 'little' : 'big');
  const address = () => readUnsignedWidth(r, unit.addressSize);
  const indexed = () => addrxAddress(r.uleb(), unit, sections, addrState);
  const mask = unit.addressSize === 8 ? 0xffffffffffffffffn : 0xffffffffn;
  let base = bigNumeric(attributeValue(root, DW_AT.low_pc)) ?? 0n;
  const out = [];
  for (let i = 0; i < MAX_RANGE_ENTRIES; i += 1) {
    let start = null, end = null;
    if (!modern) {
      const lo = address(), hi = address();
      if (lo === 0n && hi === 0n) return out;
      if (lo === mask) { base = hi; continue; }
      start = base + lo; end = base + hi;
    } else {
      const op = r.u8();
      if (op === 0) return out;                                            // end_of_list
      if (op === 1) { base = indexed(); if (base == null) return null; continue; } // base_addressx
      if (op === 5) { base = address(); continue; }                          // base_address
      if (op === 2) { start = indexed(); end = indexed(); }                  // startx_endx
      else if (op === 3) { start = indexed(); end = r.uleb(); end = start == null ? null : start + end; } // startx_length
      else if (op === 4) { start = base + r.uleb(); end = base + r.uleb(); } // offset_pair
      else if (op === 6) { start = address(); end = address(); }             // start_end
      else if (op === 7) { start = address(); end = start + r.uleb(); }      // start_length
      else return null;
      if (start == null || end == null) return null;
    }
    if (start > end || end > mask + 1n) return null;
    if (start !== end) out.push([start, end]);
  }
  return null;
}

/** Entry address of a concrete subprogram, from low_pc or its range list. */
export function subprogramEntry(die, parsed) {
  const low = bigNumeric(attributeValue(die, DW_AT.low_pc));
  if (low != null) return low >= 0n ? low : null;
  if (!die.attributes.has(DW_AT.ranges)) return null;
  const ranges = parsed.rangesOf?.(die);
  if (!ranges?.length) return null;
  const entry = die.attributes.get(DW_AT.entry_pc);
  const value = bigNumeric(entry?.value);
  // DWARF5 2.18: an address, or an offset from the first range.
  if (value != null) return ADDRESS_CLASS_FORM_SET.has(entry.form) ? value : ranges[0][0] + value;
  return ranges[0][0];
}

function attributeValue(die, attribute) {
  return die.attributes.get(attribute)?.value ?? null;
}

// DW_FORM_flag carries an explicit value; presence alone is not truth.
function attributeFlag(die, attribute) {
  const value = attributeValue(die, attribute);
  return value != null && value !== 0n && value !== 0 && value !== false;
}

function attributeName(die, dies) {
  const value = attributeValue(die, DW_AT.name);
  if (typeof value === 'string') return value;
  // A defining DIE inherits name (and other declaration attributes) from the
  // declaration it specifies (#5738).
  const inherited = dies ? effectiveAttribute(die, DW_AT.name, dies) : null;
  return inherited && typeof inherited.entry.value === 'string' ? inherited.entry.value : null;
}

/** Preserves current-object reference dispatch while blocking external namespaces. */
function currentDebugInfoReferenceTarget(entry, owner, dies) {
  if (!entry || entry.value == null || NON_CURRENT_DIE_OFFSET_REFERENCE_FORMS.includes(entry.form)) return null;
  const rawBig = bigNumeric(entry.value);
  if (rawBig == null || rawBig < 0n || rawBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const raw = Number(rawBig);
  const isUnitRelative = [DW_FORM.ref1, DW_FORM.ref2, DW_FORM.ref4, DW_FORM.ref8, DW_FORM.ref_udata].includes(entry.form);
  const target = dies.get(isUnitRelative && owner.unit ? owner.unit.start + raw : raw);
  return target?.signatureTarget ?? target ?? null;
}

/** Resolves one DW_AT_specification target, honoring reference namespaces. */
function specificationTarget(die, dies) {
  const attr = die.attributes.get(DW_AT.specification) ?? die.attributes.get(DW_AT.abstract_origin);
  return currentDebugInfoReferenceTarget(attr, die, dies);
}

/**
 * Resolves the complete DW_AT_specification chain used for inherited
 * attributes. A missing target, cycle, or chain that would require more than
 * eight specification hops is unresolved and therefore cannot authorize a
 * complete descriptor (#5738).
 */
function resolveSpecificationChain(die, dies) {
  const chain = [die];
  const seen = new Set([die.offset]);
  let current = die;
  for (let depth = 0; current.attributes.has(DW_AT.specification) || current.attributes.has(DW_AT.abstract_origin); depth += 1) {
    if (depth >= 8) return { resolved: false, chain };
    const target = specificationTarget(current, dies);
    if (!target || !target.complete || seen.has(target.offset)) return { resolved: false, chain };
    chain.push(target);
    seen.add(target.offset);
    current = target;
  }
  return { resolved: true, chain };
}

/**
 * Reads an attribute from a DIE, falling back through its DW_AT_specification
 * chain (DWARF v5 §2.13/§3.3.5: a defining DIE need not repeat attributes
 * already present on the non-defining declaration it specifies).
 *
 * Returns `{ entry, owner }` where `owner` is the DIE the attribute was found
 * on (unit-relative reference forms resolve against the owner's unit), or
 * null when neither the DIE nor a fully resolved specification chain carries
 * the attribute. Direct attributes always take precedence.
 */
function effectiveAttribute(die, attribute, dies) {
  const direct = die.attributes.get(attribute);
  if (direct) return { entry: direct, owner: die };
  const resolution = resolveSpecificationChain(die, dies);
  if (!resolution.resolved) return null;
  for (const owner of resolution.chain.slice(1)) {
    const inherited = owner.attributes.get(attribute);
    if (inherited) return { entry: inherited, owner };
  }
  return null;
}

/** A DIE's specification chain must resolve completely before it is complete. */
function specificationResolved(die, dies) {
  const res = resolveSpecificationChain(die, dies);
  return res.resolved && res.chain.every((entry) => entry.complete);
}

function referencedType(die, dies) {
  const effective = effectiveAttribute(die, DW_AT.type, dies);
  if (!effective) return null;
  return currentDebugInfoReferenceTarget(effective.entry, effective.owner, dies);
}

/**
 * Renders a DWARF type DIE as a nominal type name plus its machine facts.
 *
 * Qualifier and typedef chains are followed with a depth limit, because DWARF
 * type graphs can be cyclic through pointer members and a naive walk would not
 * terminate.
 */
function nonNegativeSafeInteger(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  return null;
}

function byteSizeToWidthBits(byteSize) {
  if (byteSize == null) return null;
  const widthBits = byteSize * 8;
  return Number.isSafeInteger(widthBits) && widthBits >= 0 ? widthBits : null;
}

/** @returns {{name:string, complete:boolean, cyclic?:boolean, widthBits?:number|null, class?:string|null, aliases?:string[], sizeBytes?:number|null, isAggregate?:boolean, isUnion?:boolean, dims?:number[], elementType?:string, function?:boolean, returns?:string, parameters?:string}} */
function describeType(die, dies, depth = 0, seen = new Set(), work = { left: 512 }) {
  // Function types branch, so a depth limit alone does not bound a hostile DAG.
  if (!die || (work.left -= 1) < 0) return { name: 'unknown', complete: false };
  if (seen.has(die.offset)) return { name: 'unknown', complete: false, cyclic: true };
  // #10044: reaching T34's traversal limit does not invalidate its known
  // typedef name (issue-5738-dwarf-specification-inheritance.test.mjs).
  if (depth > 32) return { name: 'unknown', complete: false };
  seen.add(die.offset);
  const name = attributeName(die, dies);
  const rawByteSize = attributeValue(die, DW_AT.byte_size);
  const byteSize = nonNegativeSafeInteger(rawByteSize);

  switch (die.tag) {
    case DW_TAG.base_type: {
      const rawEncoding = attributeValue(die, DW_AT.encoding);
      const encoding = rawEncoding == null ? null : Number(rawEncoding);
      const encodingClass = encoding != null
        && Object.prototype.hasOwnProperty.call(ENCODING_CLASS, encoding)
        ? ENCODING_CLASS[encoding]
        : 'unknown';
      const widthBits = byteSizeToWidthBits(byteSize);
      return {
        name: name ?? 'base',
        widthBits,
        class: encodingClass,
        complete: widthBits != null && encodingClass !== 'unknown' && die.complete,
      };
    }
    case DW_TAG.pointer_type:
    case DW_TAG.reference_type:
    case DW_TAG.rvalue_reference_type: {
      const suffix = die.tag === DW_TAG.reference_type ? '&' : die.tag === DW_TAG.rvalue_reference_type ? '&&' : '*';
      const specificationComplete = specificationResolved(die, dies);
      const effectiveType = effectiveAttribute(die, DW_AT.type, dies);
      const explicitWidthBits = byteSizeToWidthBits(byteSize);
      const byteSizeValid = rawByteSize == null || explicitWidthBits != null;
      const widthBits = rawByteSize == null ? die.unit.addressSize * 8 : explicitWidthBits;

      // DW_AT_type may be omitted for a genuine void pointer.  That absence is
      // authoritative only when the specification chain itself is resolved;
      // otherwise a missing inherited type would be indistinguishable from
      // a legal void pointee (#4657).
      if (!effectiveType) {
        return {
          name: specificationComplete ? `void ${suffix}` : `unknown ${suffix}`,
          widthBits,
          class: 'pointer',
          complete: die.complete && specificationComplete && byteSizeValid,
        };
      }

      const targetDie = currentDebugInfoReferenceTarget(effectiveType.entry, effectiveType.owner, dies);
      const target = describeType(targetDie, dies, depth + 1, seen, work);
      return {
        name: target.function ? `${target.returns} (${suffix})(${target.parameters})` : `${target.name} ${suffix}`,
        widthBits,
        class: 'pointer',
        complete: die.complete && specificationComplete && byteSizeValid && target.complete,
      };
    }
    case DW_TAG.typedef: {
      const specificationComplete = specificationResolved(die, dies);
      const effectiveType = effectiveAttribute(die, DW_AT.type, dies);
      const target = !effectiveType
        ? (specificationComplete ? { name: 'void', widthBits: null, class: 'void', complete: true } : { name: 'unknown', complete: false })
        : describeType(currentDebugInfoReferenceTarget(effectiveType.entry, effectiveType.owner, dies), dies, depth + 1, seen, work);
      if (target.cyclic) return { name: 'unknown', complete: false, cyclic: true };
      return {
        name: name ?? target.name,
        aliases: [name, target.name].filter(Boolean),
        widthBits: target.widthBits ?? null,
        class: target.class ?? null,
        complete: die.complete && specificationComplete && target.complete,
      };
    }
    case DW_TAG.ptr_to_member_type: {
      // Itanium ABI: a data member pointer is one ptrdiff_t, a member function
      // pointer two words. Neither is an ordinary pointer.
      const owner = currentDebugInfoReferenceTarget(die.attributes.get(DW_AT.containing_type), die, dies);
      const ownerName = attributeName(owner ?? die, dies);
      const target = describeType(referencedType(die, dies), dies, depth + 1, seen, work);
      const words = target.function ? 2 : 1;
      if (!ownerName || target.name === 'unknown') return { name: 'unknown', complete: false };
      return {
        name: target.function ? `${target.returns} (${ownerName}::*)(${target.parameters})` : `${target.name} ${ownerName}::*`,
        widthBits: byteSize != null ? byteSize * 8 : die.unit.addressSize * 8 * words,
        class: 'member-pointer',
        complete: die.complete && target.complete,
      };
    }
    case DW_TAG.unspecified_type:
      return { name: name ?? 'unknown', widthBits: die.unit.addressSize * 8, class: 'pointer', complete: die.complete && name != null };
    case DW_TAG.const_type: case DW_TAG.volatile_type: case DW_TAG.restrict_type: case DW_TAG.atomic_type: {
      const specificationComplete = specificationResolved(die, dies);
      const effectiveType = effectiveAttribute(die, DW_AT.type, dies);
      const target = !effectiveType
        ? (specificationComplete ? { name: 'void', complete: true } : { name: 'unknown', complete: false })
        : describeType(currentDebugInfoReferenceTarget(effectiveType.entry, effectiveType.owner, dies), dies, depth + 1, seen, work);
      if (target.cyclic) return { name: 'unknown', complete: false, cyclic: true };
      const complete = target.complete && die.complete && specificationComplete;
      // `restrict` promises something about aliasing, not about the value.
      if (die.tag === DW_TAG.restrict_type) return { ...target, complete };
      if (die.tag === DW_TAG.atomic_type) return { ...target, name: `_Atomic(${target.name})`, complete };
      const qualifier = die.tag === DW_TAG.const_type ? 'const' : 'volatile';
      // A qualifier of the pointer itself is written after the star.
      if (target.class === 'pointer' && /[*&]$/.test(target.name)) return { ...target, name: `${target.name} ${qualifier}`, complete };
      return { ...target, name: `${qualifier} ${target.name}`, complete: target.complete && die.complete && specificationComplete };
    }
    case DW_TAG.structure_type: case DW_TAG.class_type: case DW_TAG.union_type: {
      const keyword = die.tag === DW_TAG.union_type ? 'union' : die.tag === DW_TAG.class_type ? 'class' : 'struct';
      return {
        name: name ? (die.unit.language === DW_LANG_GO ? name : `${keyword} ${name}`) : `${keyword} <anonymous>`,
        sizeBytes: byteSize,
        // A DW_AT_declaration DIE is a forward declaration: it names the type
        // but says nothing about its layout, so it is not a complete fact.
        complete: die.complete && !attributeFlag(die, DW_AT.declaration) && byteSize != null,
        isAggregate: true,
        isUnion: die.tag === DW_TAG.union_type,
      };
    }
    case DW_TAG.enumeration_type: {
      const widthBits = byteSizeToWidthBits(byteSize);
      const byteSizeValid = rawByteSize == null || widthBits != null;
      return { name: name ? `enum ${name}` : 'enum <anonymous>', widthBits, class: 'integer', complete: die.complete && !attributeFlag(die, DW_AT.declaration) && byteSizeValid };
    }
    case DW_TAG.array_type: {
      const element = describeType(referencedType(die, dies), dies, depth + 1, seen, work);
      const dims = [];
      let allDimsKnown = true;
      for (const childOff of die.children || []) {
        const child = dies.get(childOff);
        if (!child || child.tag !== DW_TAG.subrange_type) continue;
        const count = nonNegativeSafeInteger(attributeValue(child, DW_AT.count));
        const upper = nonNegativeSafeInteger(attributeValue(child, DW_AT.upper_bound));
        if (count != null && count > 0) dims.push(count);
        else if (upper != null && upper >= 0 && upper < Number.MAX_SAFE_INTEGER) dims.push(upper + 1);
        else allDimsKnown = false;
      }
      if (element.class === 'array' && Array.isArray(element.dims) && element.dims.length > 0) {
        dims.push(...element.dims);
      }
      const baseElemName = element.class === 'array' && element.elementType ? element.elementType : element.name;
      const dimSuffix = allDimsKnown && dims.length > 0 ? dims.map((d) => `[${d}]`).join('') : '[]';
      return {
        name: `${baseElemName}${dimSuffix}`,
        class: 'array',
        dims: allDimsKnown ? dims : [],
        elementType: baseElemName,
        complete: false,
      };
    }
    case DW_TAG.subroutine_type: {
      const returned = referencedType(die, dies);
      const returns = die.attributes.has(DW_AT.type) ? describeType(returned, dies, depth + 1, new Set(seen), work) : { name: 'void', complete: true };
      const parameters = [];
      let complete = die.complete && returns.complete;
      for (const offset of die.children || []) {
        const child = dies.get(offset);
        if (child?.tag === DW_TAG.unspecified_parameters) { parameters.push('...'); continue; }
        if (child?.tag !== DW_TAG.formal_parameter) continue;
        // `this` of a member function type belongs to the `T::*` spelling.
        if (attributeFlag(child, DW_AT.artificial)) continue;
        if (parameters.length >= 64) { complete = false; break; }
        const parameter = describeType(referencedType(child, dies), dies, depth + 1, new Set(seen), work);
        parameters.push(parameter.name === 'unknown' ? 'uint64' : parameter.name);
        complete &&= parameter.complete;
      }
      // `function` marks the two halves a declarator has to be written between.
      return {
        name: 'subroutine', class: 'code', complete, function: true,
        returns: returns.name === 'unknown' ? 'uint64' : returns.name, parameters: parameters.join(', ') || 'void',
      };
    }
    default:
      return { name: name ?? 'unknown', complete: false };
  }
}

function toAddress(value) {
  const magnitude = bigNumeric(value);
  return magnitude == null || magnitude < 0n ? null : `0x${magnitude.toString(16)}`;
}

/**
 * Computes an ELF build id from `.note.gnu.build-id`.
 *
 * Returns null when the note is absent — which becomes `identity-unavailable`,
 * not a match.
 */
export function readBuildId(noteSection, { endian = null } = {}) {
  if (!noteSection || noteSection.length < 16) return null;
  const resolvedEndian = resolveDebugEndian(endian);
  if (resolvedEndian == null) return null;
  const littleEndian = resolvedEndian === 'little';
  const view = new DataView(noteSection.buffer, noteSection.byteOffset, noteSection.byteLength);
  let offset = 0;
  while (offset + 12 <= noteSection.length) {
    const nameSize = view.getUint32(offset, littleEndian);
    const descSize = view.getUint32(offset + 4, littleEndian);
    const type = view.getUint32(offset + 8, littleEndian);
    const nameStart = offset + 12;
    if (nameSize > noteSection.length - nameStart) return null;
    const paddedNameSize = Math.ceil(nameSize / 4) * 4;
    if (paddedNameSize > noteSection.length - nameStart) return null;
    const descStart = nameStart + paddedNameSize;
    if (descSize > noteSection.length - descStart) return null;
    const descEnd = descStart + descSize;
    // The owner name lives inside the declared nameSize: alignment padding
    // past it must not serve as the terminator (#5301).
    let nameEnd = nameStart;
    while (nameEnd < nameStart + nameSize && nameEnd < noteSection.length && noteSection[nameEnd] !== 0) nameEnd += 1;
    const name = nameEnd < nameStart + nameSize && nameEnd < noteSection.length
      ? new TextDecoder('utf8').decode(noteSection.subarray(nameStart, nameEnd))
      : null;
    // NT_GNU_BUILD_ID
    if (type === 3 && name === 'GNU') {
      if (descSize === 0) return null;
      return [...noteSection.subarray(descStart, descEnd)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    offset = descEnd + ((4 - (descSize & 3)) & 3);
  }
  return null;
}

/** CRC-32 as used by `.gnu_debuglink`. */
export function gnuDebugLinkCrc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc ^= bytes[index];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Parses `.gnu_debuglink`: a NUL-terminated name followed by a CRC32. */
export function readDebugLink(section, { endian = null } = {}) {
  if (!section || section.length < 5) return null;
  const resolvedEndian = resolveDebugEndian(endian);
  if (resolvedEndian == null) return null;
  const littleEndian = resolvedEndian === 'little';
  let nulOffset = 0;
  while (nulOffset < section.length && section[nulOffset] !== 0) nulOffset += 1;
  if (nulOffset === section.length) return null;
  const name = new TextDecoder('utf8').decode(section.subarray(0, nulOffset));
  const crcOffset = (nulOffset + 4) & ~3;
  if (crcOffset + 4 > section.length) return null;
  const view = new DataView(section.buffer, section.byteOffset, section.byteLength);
  return { name, crc32: view.getUint32(crcOffset, littleEndian) >>> 0 };
}

/**
 * A CRC-verified split-debug companion is an ELF that carries the .debug_*
 * sections the stripped binary lacks. Verification alone is not restoration:
 * after the identity matches, the companion's DWARF sections must become the
 * parse source or the split-debug configuration loses every symbol/type
 * (#5461). Anything that is not a readable ELF simply yields no sections.
 */
export function companionDebugSections(companion) {
  if (!(companion instanceof Uint8Array) || companion.length < 28) return null;

  // ELF split-debug companion (.debug_*)
  if (companion.length >= 64 && companion[0] === 0x7f && companion[1] === 0x45 && companion[2] === 0x4c && companion[3] === 0x46) {
    let parsed;
    try {
      parsed = parseELFImage(companion);
    } catch {
      return null;
    }
    const out = {};
    for (const section of parsed.sections) {
      if ((!section.name?.startsWith('.debug_') && !section.name?.startsWith('.zdebug_')) || section.type === 8) continue;
      const start = Number(section.fileOffset);
      const size = Number(section.fileSize);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || size <= 0 || start < 0 || start + size > companion.length) continue;
      out[section.name] = companion.slice(start, start + size);
    }
    return Object.keys(out).length ? out : null;
  }

  // Mach-O / .dSYM companion (__DWARF segment, __debug_* sections)
  const magic = ((companion[0] | (companion[1] << 8) | (companion[2] << 16) | (companion[3] << 24)) >>> 0);
  const isMachO = magic === 0xfeedface || magic === 0xcefaedfe
    || magic === 0xfeedfacf || magic === 0xcffaedfe
    || magic === 0xcafebabe || magic === 0xbebafeca
    || magic === 0xcafebabf || magic === 0xbfbafeca;
  if (!isMachO) return null;

  let parsed;
  try {
    parsed = parseMachOImage(companion);
  } catch {
    return null;
  }
  const out = {};
  for (const section of parsed?.sections || []) {
    if (section.segment !== '__DWARF' || typeof section.name !== 'string' || !section.name.startsWith('__debug_')) continue;
    const start = Number(section.fileOffset);
    const size = Number(section.fileSize ?? section.size);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || size <= 0 || start < 0 || start + size > companion.length) continue;
    const canonicalName = section.name === '__debug_str_offs'
      ? '.debug_str_offsets'
      : `.${section.name.slice(2)}`;
    out[canonicalName] = companion.slice(start, start + size);
  }
  return Object.keys(out).length ? out : null;
}

const dwarfPageCache = new WeakMap();

function getDwarfPageBucket(parsed, dies) {
  let bucket = dwarfPageCache.get(parsed);
  if (!bucket || bucket.diesRef !== dies || bucket.dieCount !== dies.size) {
    bucket = { diesRef: dies, dieCount: dies.size, symbolDies: null, typedDies: null };
    dwarfPageCache.set(parsed, bucket);
  }
  return bucket;
}

export class DwarfDebugInfoProvider extends DebugInfoProvider {
  constructor() {
    super({ id: DWARF_PROVIDER_ID, version: DWARF_PROVIDER_VERSION, ecosystem: 'dwarf' });
  }

  /**
   * Determines the identity verdict and parses the DIE forest.
   *
   * `image.debugSections` are the sections of the debug source; `image.identity`
   * carries what the *binary* expects. The two are compared explicitly.
   */
  probe(image, { budget = DEBUG_DEFAULT_BUDGET, signal = null } = {}) {
    const sections = image?.debugSections ?? {};
    const diagnostics = [];
    const status = (completeness, stopReason) => createAnalysisStatus({
      snapshotId: image?.snapshotId ?? 'snapshot-unbound',
      analyzerId: DWARF_PROVIDER_ID,
      analyzerVersion: DWARF_PROVIDER_VERSION,
      completeness,
      stopReason,
    });

    if (signal?.aborted) {
      return createDebugProviderResult({
        ecosystem: 'dwarf',
        identity: { verdict: 'unsupported', providerId: this.id, providerVersion: this.version, method: 'cancelled' },
        status: status('partial', 'cancelled'),
      });
    }

    const endian = resolveDebugEndian(image?.endian);
    if (endian == null) {
      const diagnostic = 'debug image byte order unavailable';
      const parsed = { dies: new Map(), units: [], diagnostics: [diagnostic], complete: false, cancelled: false };
      const result = createDebugProviderResult({
        ecosystem: 'dwarf',
        identity: { verdict: 'identity-unavailable', providerId: this.id, providerVersion: this.version, expected: image?.identity?.buildId ?? null, observed: null, method: 'byte-order-unavailable', detail: diagnostic },
        sections: [], counts: { dies: 0, units: 0 }, diagnostics: [diagnostic], status: status('partial', 'evidence-missing'),
      });
      return Object.freeze({ ...result, parsed });
    }

    const expected = image?.identity?.buildId ?? null;
    const observed = readBuildId(sections['.note.gnu.build-id'] ?? sections.note_gnu_build_id, { endian });
    const debugLink = readDebugLink(sections['.gnu_debuglink'] ?? sections.gnu_debuglink, { endian });

    let verdict = 'identity-unavailable';
    let method = 'unavailable';
    let expectedIdentity = expected;
    let observedIdentity = observed;
    let detail = null;

    if (expected != null && observed != null) {
      method = 'gnu-build-id';
      verdict = expected === observed ? 'matched-authoritative' : 'identity-mismatch';
      if (verdict === 'identity-mismatch') detail = 'build id of the debug source does not match the binary';
    } else if (debugLink != null) {
      // Split debug info: the binary points at a companion file by CRC. Without
      // the companion's bytes there is nothing to verify.
      method = 'gnu-debuglink-crc32';
      const companion = image?.companionBytes ?? null;
      if (companion == null) {
        verdict = 'companion-missing';
        detail = `debug link names ${debugLink.name} but the companion file was not supplied`;
        expectedIdentity = `crc32:${debugLink.crc32.toString(16)}`;
        observedIdentity = null;
      } else {
        const actual = gnuDebugLinkCrc32(companion);
        expectedIdentity = `crc32:${debugLink.crc32.toString(16)}`;
        observedIdentity = `crc32:${actual.toString(16)}`;
        verdict = actual === debugLink.crc32 ? 'matched-authoritative' : 'identity-mismatch';
        if (verdict === 'identity-mismatch') detail = 'companion debug file CRC does not match the debug link';
      }
    } else if (expected == null && observed == null) {
      verdict = 'identity-unavailable';
      detail = 'neither the binary nor the debug source carries a build identity';
    } else {
      verdict = 'identity-unavailable';
      detail = expected == null ? 'binary carries no build id' : 'debug source carries no build id';
    }

    // Split debug: once the companion is CRC-verified, its .debug_* sections
    // become the parse source for everything the stripped binary lacks. The
    // identity verdict is unaffected by whether the extraction succeeds
    // (#5461).
    let parseSource = sections;
    if (verdict === 'matched-authoritative' && method === 'gnu-debuglink-crc32') {
      const companionSections = companionDebugSections(image?.companionBytes ?? null);
      if (companionSections) {
        parseSource = { ...sections };
        for (const [name, sectionBytes] of Object.entries(companionSections)) {
          const withoutDot = name.slice(1);
          if (parseSource[name] == null && parseSource[withoutDot] == null) parseSource[name] = sectionBytes;
        }
      }
    }

    const normalized = normalizeSections(parseSource, {
      endian,
      maxBytes: resolveDebugBudget(budget).maxDecompressedBytes,
      diagnostics,
    });
    if (!normalized.debug_info) {
      diagnostics.push('no .debug_info section');
    }
    const parsed = parseDebugInfo(normalized, budget, { signal, endian });
    diagnostics.push(...parsed.diagnostics);
    const budgetExhausted = diagnostics.some((diagnostic) => diagnostic.includes('budget exhausted'));

    const result = createDebugProviderResult({
      ecosystem: 'dwarf',
      identity: {
        // Cancellation is an authority boundary, not merely a partial status.
        // A matched build must not keep hard-fact authority after parsing stops
        // before the debug source has been fully validated (#3932).
        verdict: parsed.cancelled ? 'unsupported' : verdict,
        providerId: this.id,
        providerVersion: this.version,
        expected: expectedIdentity,
        observed: observedIdentity,
        method: parsed.cancelled ? 'cancelled' : method,
        detail: parsed.cancelled ? 'debug parsing cancelled before completion' : detail,
      },
      sections: Object.keys(normalized).filter((key) => normalized[key] != null),
      counts: { dies: parsed.dies.size, units: parsed.units.length },
      diagnostics,
      status: parsed.complete && diagnostics.length === 0
        ? status('complete', null)
        : status('partial', parsed.cancelled ? 'cancelled' : budgetExhausted ? 'budget-exhausted' : 'evidence-missing'),
    });
    // The parsed forest travels with the result rather than being re-parsed by
    // every reader; it is not part of the frozen contract surface.
    return Object.freeze({ ...result, parsed });
  }

  /** Function and variable symbols, paged. */
  symbols(result, { cursor = null, pageSize = DEBUG_DEFAULT_PAGE_SIZE } = {}) {
    const dies = result.parsed?.dies;
    if (!dies) return createDebugPage({ records: [] });
    const bucket = getDwarfPageBucket(result.parsed, dies);
    if (!bucket.symbolDies) {
      const list = [];
      for (const die of dies.values()) {
        if (die.tag === DW_TAG.subprogram || die.tag === DW_TAG.variable) list.push(die);
      }
      bucket.symbolDies = list;
    }
    const ordered = bucket.symbolDies;
    return page(ordered, cursor, pageSize, (die) => {
      const lowPc = attributeValue(die, DW_AT.low_pc);
      const highPc = attributeValue(die, DW_AT.high_pc);
      const isFunction = die.tag === DW_TAG.subprogram;
      // DW_AT_high_pc is an offset from low_pc when its form is a constant, and
      // an absolute address when its form is an address class (DW_FORM_addr or
      // an addrx form resolved through .debug_addr, #6184).
      const highForm = die.attributes.get(DW_AT.high_pc)?.form;
      const highIsAddress = ADDRESS_CLASS_FORM_SET.has(highForm);
      // Record construction cannot reject an unrepresentable extent later: the
      // canonical sizeBytes domain is a safe non-negative integer, so the
      // conversion is validated here and an out-of-domain extent stays unknown
      // instead of throwing during pagination (#8814).
      const lowPcNum = bigNumeric(lowPc);
      const highPcNum = bigNumeric(highPc);
      const absoluteRange = highIsAddress && lowPcNum != null && lowPcNum >= 0n && highPcNum != null && highPcNum >= 0n ? debugExtentBetween(lowPc, highPc) : null;
      const sizeBytes = highPc == null
        ? null
        : highIsAddress
          ? exactDebugExtent(absoluteRange)
          : exactDebugExtent(highPc);
      const descriptor = {
        isFunction,
        external: attributeFlag(die, DW_AT.external),
        complete: die.complete && specificationResolved(die, dies),
      };
      // DW_AT_external is inherited through DW_AT_specification, but a direct
      // flag (including an explicit false) always wins. Other boolean flags
      // remain DIE-local at their call sites.
      const effectiveExternal = effectiveAttribute(die, DW_AT.external, dies);
      if (effectiveExternal?.owner && effectiveExternal.owner !== die) {
        descriptor.external = attributeFlag(effectiveExternal.owner, DW_AT.external);
      }
      return createDebugRecord({
        kind: 'symbol',
        entityId: `dwarf_die_${die.offset}`,
        name: attributeName(die, dies),
        address: toAddress(lowPc),
        sizeBytes,
        descriptor,
        providerId: result.providerId,
        providerVersion: result.providerVersion,
        buildIdentity: result.identity.observed,
        evidenceIds: [`dwarf:die:${die.offset}`],
      });
    });
  }

  /** Type records for the TypeConstraintGraph, paged. */
  types(result, { cursor = null, pageSize = DEBUG_DEFAULT_PAGE_SIZE } = {}) {
    const dies = result.parsed?.dies;
    if (!dies) return createDebugPage({ records: [] });
    const bucket = getDwarfPageBucket(result.parsed, dies);
    if (!bucket.typedDies) {
      const list = [];
      for (const die of dies.values()) {
        if ((die.tag === DW_TAG.subprogram || die.tag === DW_TAG.variable || die.tag === DW_TAG.formal_parameter)
          && effectiveAttribute(die, DW_AT.type, dies) != null) {
          list.push(die);
        }
      }
      bucket.typedDies = list;
    }
    const typed = bucket.typedDies;
    return page(typed, cursor, pageSize, (die) => {
      const described = describeType(referencedType(die, dies), dies);
      return createDebugRecord({
        kind: 'type',
        entityId: `dwarf_die_${die.offset}`,
        name: attributeName(die, dies),
        descriptor: {
          layer: 'nominal',
          claim: { name: described.name, aliases: described.aliases ?? [] },
          machine: described.widthBits == null ? null : { widthBits: described.widthBits, class: described.class },
          complete: Boolean(die.complete && described.complete && specificationResolved(die, dies)),
        },
        providerId: result.providerId,
        providerVersion: result.providerVersion,
        buildIdentity: result.identity.observed,
        evidenceIds: [`dwarf:die:${die.offset}`],
      });
    });
  }
}

const ELF_SHF_COMPRESSED = 0x800;
const ELFCOMPRESS_ZLIB = 1;
const DWARF_DEFAULT_MAX_DECOMPRESSED_BYTES = DEBUG_DEFAULT_BUDGET.maxDecompressedBytes;

function isZlibHeader(bytes, offset) {
  if (!bytes || offset + 2 > bytes.length) return false;
  const cmf = bytes[offset];
  const flg = bytes[offset + 1];
  if ((cmf & 0x0f) !== 8 || (cmf >>> 4) > 7) return false;
  return (((cmf << 8) | flg) % 31) === 0;
}

function unzlibBounded(compressed, expectedSize, cap, onBudgetExhausted) {
  if (expectedSize > cap) {
    onBudgetExhausted();
    return null;
  }
  const chunks = [];
  let total = 0;
  let failed = false;
  try {
    const inflater = new Unzlib((chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > cap) {
        failed = true;
        return;
      }
      chunks.push(chunk);
    });
    // Bound temporary expansion as well as the retained output.
    for (let offset = 0; offset < compressed.length && !failed; offset += 4096) {
      const end = Math.min(offset + 4096, compressed.length);
      inflater.push(compressed.subarray(offset, end), end === compressed.length);
    }
  } catch {
    return null;
  }
  if (failed) {
    onBudgetExhausted();
    return null;
  }
  if (total !== expectedSize) return null;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function maybeDecompressDwarfSection(raw, { isZdebug, endian, maxBytes, onBudgetExhausted }) {
  if (raw == null) return null;
  let bytes = null;
  let forceShfCompressed = false;
  if (raw instanceof Uint8Array) {
    bytes = raw;
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (typeof raw === 'object' && raw.bytes != null) {
    const inner = raw.bytes;
    if (inner instanceof Uint8Array) {
      bytes = inner;
    } else if (ArrayBuffer.isView(inner)) {
      bytes = new Uint8Array(inner.buffer, inner.byteOffset, inner.byteLength);
    } else if (inner instanceof ArrayBuffer) {
      bytes = new Uint8Array(inner);
    } else {
      return null;
    }
    forceShfCompressed = raw.compressed === true || (Number(raw.flags ?? raw.sh_flags ?? 0) & ELF_SHF_COMPRESSED) !== 0;
  } else {
    return null;
  }
  if (bytes.length === 0) return bytes;

  // GNU .zdebug_* format: 'ZLIB' + uint64be uncompressedSize + zlib payload
  if (
    bytes.length >= 12
    && bytes[0] === 0x5a && bytes[1] === 0x4c && bytes[2] === 0x49 && bytes[3] === 0x42
  ) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sizeBig = dv.getBigUint64(4, false);
    return unzlibBounded(bytes.subarray(12), Number(sizeBig), maxBytes, onBudgetExhausted);
  }
  if (isZdebug) return null;

  // ELF SHF_COMPRESSED: Elf64_Chdr (24B: u32 type, u32 rsv, u64 size, u64 align) or Elf32_Chdr (12B: u32 type, u32 size, u32 align)
  const le = endian !== 'big';
  const tryChdr = (hdrSize) => {
    if (bytes.length <= hdrSize + 2) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const chType = dv.getUint32(0, le);
    if (chType !== ELFCOMPRESS_ZLIB) return null;
    if (!isZlibHeader(bytes, hdrSize)) return null;
    let uncompSize;
    if (hdrSize === 24) {
      const rsv = dv.getUint32(4, le);
      if (rsv !== 0) return null;
      const szBig = dv.getBigUint64(8, le);
      uncompSize = Number(szBig);
    } else {
      uncompSize = dv.getUint32(4, le);
    }
    return unzlibBounded(bytes.subarray(hdrSize), uncompSize, maxBytes, onBudgetExhausted);
  };

  if (forceShfCompressed) {
    return tryChdr(24) ?? tryChdr(12) ?? null;
  }
  // Auto-detect raw Elf64_Chdr / Elf32_Chdr when ch_type === ELFCOMPRESS_ZLIB and payload is valid zlib
  if (bytes.length > 26 && isZlibHeader(bytes, 24)) {
    const res64 = tryChdr(24);
    if (res64) return res64;
  }
  if (bytes.length > 14 && isZlibHeader(bytes, 12)) {
    const res32 = tryChdr(12);
    if (res32) return res32;
  }
  return bytes;
}

/** Accepts `.debug_info`, `.zdebug_info`, `__debug_info` (Mach-O/dSYM), and `debug_info` spellings for section keys. */
export function normalizeSections(sections, { endian = 'little', maxBytes = DWARF_DEFAULT_MAX_DECOMPRESSED_BYTES, diagnostics = /** @type {string[]} */ ([]) } = {}) {
  const out = {};
  // #10044: a 512-byte string table can expose its first name under a
  // 128-byte scan budget. Only decompression is subject to the expansion cap.
  // Regression: tests/phase7/debug/dwarf5-unit-type-header-3810.test.mjs.
  const cap = Number.isSafeInteger(maxBytes) && maxBytes > 0
    ? Math.min(maxBytes, DWARF_DEFAULT_MAX_DECOMPRESSED_BYTES)
    : DWARF_DEFAULT_MAX_DECOMPRESSED_BYTES;
  const onBudgetExhausted = () => {
    const reason = 'DWARF decompression budget exhausted';
    if (!diagnostics.includes(reason)) diagnostics.push(reason);
  };
  const options = { endian, maxBytes: cap, onBudgetExhausted };
  for (const key of ['debug_info', 'debug_abbrev', 'debug_str', 'debug_line_str', 'debug_str_offsets', 'debug_line', 'debug_addr', 'debug_rnglists', 'debug_loclists', 'debug_ranges', 'debug_loc', 'debug_types']) {
    const zkey = `z${key}`;
    const raw = sections[key] ?? sections[`.${key}`] ?? sections[`__${key}`] ?? null;
    if (raw != null) {
      out[key] = maybeDecompressDwarfSection(raw, { ...options, isZdebug: false });
    } else {
      const zraw = sections[zkey] ?? sections[`.${zkey}`] ?? sections[`__${zkey}`] ?? null;
      out[key] = zraw != null ? maybeDecompressDwarfSection(zraw, { ...options, isZdebug: true }) : null;
    }
  }
  if (out.debug_str_offsets == null && sections.__debug_str_offs != null) {
    out.debug_str_offsets = maybeDecompressDwarfSection(sections.__debug_str_offs, { ...options, isZdebug: false });
  }
  return out;
}


export const DW_OP = Object.freeze({
  addr: 0x03,
  addrx: 0xa1,
  gnu_addr_index: 0xfb,
  plus_uconst: 0x23,
  reg0: 0x50,
  reg29: 0x6d,
  reg31: 0x6f,
  breg0: 0x70,
  breg29: 0x8d,
  breg31: 0x8f,
  fbreg: 0x91,
  call_frame_cfa: 0x9c,
});

function readExprUleb(bytes, pos) {
  let result = 0n;
  let shift = 0n;
  let i = pos;
  while (i < bytes.length) {
    const b = bytes[i++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result, next: i };
    shift += 7n;
    if (shift > 64n) return null;
  }
  return null;
}

function readExprSleb(bytes, pos) {
  let result = 0n;
  let shift = 0n;
  let i = pos;
  let b = 0;
  while (i < bytes.length) {
    b = bytes[i++];
    result |= BigInt(b & 0x7f) << shift;
    shift += 7n;
    if ((b & 0x80) === 0) {
      if ((b & 0x40) !== 0) result -= 1n << shift;
      if (result < -(1n << 63n) || result > (1n << 63n) - 1n) return null;
      return { value: result, next: i };
    }
    if (shift > 64n) return null;
  }
  return null;
}

function readExprAddress(bytes, pos, addressSize, littleEndian) {
  if (addressSize !== 4 && addressSize !== 8) return null;
  if (pos + addressSize > bytes.length) return null;
  let value = 0n;
  if (littleEndian) {
    for (let k = 0; k < addressSize; k += 1) {
      value |= BigInt(bytes[pos + k]) << BigInt(k * 8);
    }
  } else {
    for (let k = 0; k < addressSize; k += 1) {
      value = (value << 8n) | BigInt(bytes[pos + k]);
    }
  }
  return { value, next: pos + addressSize };
}

function toSafeSignedInt32(big) {
  if (typeof big !== 'bigint') return null;
  if (big < -0x80000000n || big > 0x7fffffffn) return null;
  return Number(big);
}

/**
 * Decodes a single-expression DWARF `DW_AT_frame_base` block into a canonical
 * frame-base descriptor `{ base: 'cfa'|'sp_post'|'fp', offset: number }` or null.
 */
export function decodeDwarfFrameBase(exprBytes, endian = 'little') {
  if (!(exprBytes instanceof Uint8Array) || exprBytes.length === 0) return null;
  const loc = decodeDwarfLocation(exprBytes, null, endian);
  if (!loc) return null;
  if (loc.kind === 'frame_base' || loc.kind === 'stack') {
    return { base: loc.base, offset: loc.offset };
  }
  if (loc.kind === 'reg' && loc.base) {
    return { base: loc.base, offset: 0 };
  }
  return null;
}

/**
 * Decodes a single-expression DWARF location (`DW_AT_location` / `DW_AT_frame_base`).
 * Supports `DW_OP_fbreg`, `DW_OP_breg0..31`, `DW_OP_reg0..31` (including `reg29`/`reg31`),
 * `DW_OP_call_frame_cfa`, `DW_OP_addr`, and optional trailing `DW_OP_plus_uconst`.
 * Fails closed (returns null) on unsupported or multi-piece expressions.
 */
export function decodeDwarfLocation(exprBytes, frameBaseInfo = null, endian = 'little', addressSize = 8) {
  if (!(exprBytes instanceof Uint8Array) || exprBytes.length === 0) return null;
  const resolvedEndian = resolveDebugEndian(endian);
  if (resolvedEndian == null) return null;
  const littleEndian = resolvedEndian === 'little';

  const op = exprBytes[0];
  let pos = 1;
  let result = null;

  if (op === DW_OP.call_frame_cfa) {
    result = { kind: 'frame_base', base: 'cfa', offset: 0 };
  } else if (op === DW_OP.addr) {
    const addrRead = readExprAddress(exprBytes, pos, addressSize, littleEndian);
    if (!addrRead) return null;
    pos = addrRead.next;
    let addr = addrRead.value;
    if (pos < exprBytes.length && exprBytes[pos] === DW_OP.plus_uconst) {
      const add = readExprUleb(exprBytes, pos + 1);
      if (!add) return null;
      addr += add.value;
      pos = add.next;
    }
    if (pos !== exprBytes.length) return null;
    const maxAddr = addressSize === 4 ? 0xFFFFFFFFn : 0xFFFFFFFFFFFFFFFFn;
    if (addr < 0n || addr > maxAddr) return null;
    return { kind: 'addr', address: addr, addrHex: addr.toString(16) };
  } else if (op >= DW_OP.reg0 && op <= DW_OP.reg31) {
    if (pos !== exprBytes.length) return null;
    const reg = op - DW_OP.reg0;
    const base = reg === 31 ? 'sp_post' : reg === 29 ? 'fp' : null;
    return base ? { kind: 'reg', reg, base, offset: 0 } : { kind: 'reg', reg };
  } else if (op >= DW_OP.breg0 && op <= DW_OP.breg31) {
    const offRead = readExprSleb(exprBytes, pos);
    if (!offRead) return null;
    pos = offRead.next;
    let offBig = offRead.value;
    if (pos < exprBytes.length && exprBytes[pos] === DW_OP.plus_uconst) {
      const add = readExprUleb(exprBytes, pos + 1);
      if (!add) return null;
      offBig += add.value;
      pos = add.next;
    }
    if (pos !== exprBytes.length) return null;
    const off = toSafeSignedInt32(offBig);
    if (off == null) return null;
    const reg = op - DW_OP.breg0;
    if (reg === 31) return { kind: 'stack', base: 'sp_post', offset: off, reg };
    if (reg === 29) return { kind: 'stack', base: 'fp', offset: off, reg };
    return { kind: 'breg', reg, offset: off };
  } else if (op === DW_OP.fbreg) {
    const offRead = readExprSleb(exprBytes, pos);
    if (!offRead) return null;
    pos = offRead.next;
    let offBig = offRead.value;
    if (pos < exprBytes.length && exprBytes[pos] === DW_OP.plus_uconst) {
      const add = readExprUleb(exprBytes, pos + 1);
      if (!add) return null;
      offBig += add.value;
      pos = add.next;
    }
    if (pos !== exprBytes.length) return null;
    const fbBase = frameBaseInfo?.base ?? 'cfa';
    const fbOff = Number.isSafeInteger(frameBaseInfo?.offset) ? BigInt(frameBaseInfo.offset) : 0n;
    const off = toSafeSignedInt32(fbOff + offBig);
    if (off == null) return null;
    return { kind: 'stack', base: fbBase, offset: off };
  } else {
    return null;
  }

  if (pos < exprBytes.length && exprBytes[pos] === DW_OP.plus_uconst) {
    const add = readExprUleb(exprBytes, pos + 1);
    if (!add) return null;
    const off = toSafeSignedInt32(BigInt(result.offset) + add.value);
    if (off == null) return null;
    result.offset = off;
    pos = add.next;
  }
  if (pos !== exprBytes.length) return null;
  return result;
}

export { DEBUG_DEFAULT_BUDGET };

// REG-DWARF-ARM64-RET-X0: only real, direct, complete DWARF evidence can
// prove the live-in parameter of a bare RET. The consumer independently
// verifies the target architecture, instruction bytes and decoded boundary.
const DWARF_IDENTITY_SCALARS = new Map([
  ['signed char', [1, 0x06]], ['unsigned char', [1, 0x08]],
  ['short', [2, 0x05]], ['short int', [2, 0x05]],
  ['unsigned short', [2, 0x07]], ['short unsigned int', [2, 0x07]],
  ['int', [4, 0x05]], ['unsigned int', [4, 0x07]],
]);

// REG-RET-X0-LOCALS (tests/dwarf-and-rename-wiring.test.mjs). A
// compiler can retain optimized-out locals alongside the sole X0 formal.
// Accept only complete local leaves and one lexical level containing them.
// In particular, never treat a variadic marker or missing DIE as a local.
function singleRetFormal(fn, param, dies) {
  if (!fn?.complete || !fn.childrenComplete || fn.tag !== DW_TAG.subprogram ||
      !param?.complete || param.tag !== DW_TAG.formal_parameter || param.unit !== fn.unit ||
      param.parent !== fn.offset || fn.children[0] !== param.offset || param.children?.length ||
      param.childrenComplete === false || param.attributes.has(DW_AT.artificial) ||
      param.attributes.has(DW_AT.specification) || fn.attributes.has(DW_AT.specification) ||
      attributeFlag(fn, DW_AT.declaration) || fn.attributes.has(DW_AT.ranges)) return false;
  const local = (child, parent) => child?.complete && child.childrenComplete &&
    child.unit === fn.unit && child.parent === parent.offset &&
    child.tag === DW_TAG.variable && child.children.length === 0;
  for (let k = 1; k < fn.children.length; k++) {
    const child = dies.get(fn.children[k]);
    if (local(child, fn)) continue;
    if (!child?.complete || !child.childrenComplete || child.unit !== fn.unit ||
        child.parent !== fn.offset || child.tag !== DW_TAG.lexical_block ||
        !child.children.every(off => local(dies.get(off), child))) return false;
  }
  return true;
}

function dwarfRetX0Evidence(die, dies, lowPc, paramDie) {
  if ((die.unit?.version !== 4 && die.unit?.version !== 5) ||
      die.unit?.addressSize !== 8 || !singleRetFormal(die, paramDie, dies)) return null;
  let signature = die;
  let formal = paramDie;
  // GCC emits a concrete PC range and direct X0 location but places the
  // signature on an abstract inline definition. Require both local links
  // to agree on the same function. Never inherit a range or a location.
  if (die.attributes.has(DW_AT.abstract_origin) || paramDie.attributes.has(DW_AT.abstract_origin)) {
    const origin = (owner) => {
      const ref = owner.attributes.get(DW_AT.abstract_origin);
      if (![DW_FORM.ref1, DW_FORM.ref2, DW_FORM.ref4, DW_FORM.ref8, DW_FORM.ref_udata].includes(ref?.form)) return null;
      return currentDebugInfoReferenceTarget(ref, owner, dies);
    };
    signature = origin(die);
    formal = origin(paramDie);
    if (!singleRetFormal(signature, formal, dies) || signature.unit !== die.unit ||
        signature.parent !== die.parent || ![1, 3].includes(Number(attributeValue(signature, DW_AT.inline))) ||
        signature.attributes.has(DW_AT.abstract_origin) || formal.attributes.has(DW_AT.abstract_origin) ||
        signature.attributes.has(DW_AT.low_pc) || signature.attributes.has(DW_AT.high_pc) ||
        formal.attributes.has(DW_AT.location) || die.attributes.has(DW_AT.calling_convention) ||
        die.attributes.has(DW_AT.prototyped) || die.attributes.has(DW_AT.type) || die.attributes.has(DW_AT.name) ||
        paramDie.attributes.has(DW_AT.type) || paramDie.attributes.has(DW_AT.name)) return null;
  }
  if (!attributeFlag(signature, DW_AT.prototyped)) return null;
  const cu = dies.get(die.parent);
  const covered = cu?.complete || retCuIntervals.get(cu)?.some(([lo, hi]) =>
    lowPc >= lo && lowPc + 4n <= hi);
  const language = covered && cu.unit === die.unit && cu.tag === DW_TAG.compile_unit
    ? Number(attributeValue(cu, DW_AT.language)) : null;
  // Known C languages only; nonstandard/unknown calling conventions have
  // no evidence that the callee returns through the platform's GP bank.
  const callConvention = attributeValue(signature, DW_AT.calling_convention);
  if ((callConvention != null && Number(callConvention) !== 1) ||
      (language !== 0x01 && language !== 0x02 && language !== 0x0c &&
       language !== 0x1d && language !== 0x2c)) return null;
  // Never promote a range-dependent location list, register expression
  // with a piece/offset, or a location inherited from an abstract DIE.
  const location = paramDie.attributes.get(DW_AT.location);
  if (location?.form !== DW_FORM.exprloc || !(location.value instanceof Uint8Array) ||
      location.value.length !== 1 || location.value[0] !== DW_OP.reg0) return null;
  const hi = die.attributes.get(DW_AT.high_pc);
  const hiValue = bigNumeric(hi?.value);
  if (!ADDRESS_CLASS_FORM_SET.has(die.attributes.get(DW_AT.low_pc)?.form) ||
      hiValue == null || hiValue < 0n) return null;
  const addressForm = ADDRESS_CLASS_FORM_SET.has(hi.form);
  if (!addressForm && hi.form !== DW_FORM.data1 && hi.form !== DW_FORM.data2 &&
      hi.form !== DW_FORM.data4 && hi.form !== DW_FORM.data8 &&
      hi.form !== DW_FORM.udata && hi.form !== DW_FORM.sdata &&
      hi.form !== DW_FORM.implicit_const) return null;
  if ((addressForm ? hiValue - lowPc : hiValue) !== 4n) return null;

  const type = localDwarfType(signature, dies, DW_TAG.base_type);
  const paramType = localDwarfType(formal, dies, DW_TAG.base_type);
  // REG-RET-NARROW (#10101): int -> short/signed char on AAPCS64
  // may be a bare RET. Require both real scalar DIEs, not just their names.
  const narrow = paramType?.complete === true && paramType.unit === die.unit &&
    paramType.tag === DW_TAG.base_type && attributeValue(paramType, DW_AT.name) === 'int' &&
    Number(attributeValue(paramType, DW_AT.byte_size)) === 4 &&
    Number(attributeValue(paramType, DW_AT.encoding)) === 5;
  if (!type || (type !== paramType && !narrow) || type.tag !== DW_TAG.base_type ||
      type.complete !== true || type.unit !== die.unit) return null;
  const typeName = attributeValue(type, DW_AT.name);
  const scalar = DWARF_IDENTITY_SCALARS.get(typeName);
  if (!scalar || Number(attributeValue(type, DW_AT.byte_size)) !== scalar[0] ||
      Number(attributeValue(type, DW_AT.encoding)) !== scalar[1]) return null;
  const name = attributeValue(signature, DW_AT.name);
  const paramName = attributeValue(formal, DW_AT.name);
  if (typeof name !== 'string' || typeof paramName !== 'string' ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(paramName)) return null;
  if (type !== paramType && !['short', 'short int', 'signed char'].includes(typeName)) return null;
  return { address: lowPc.toString(), type: typeName, paramName,
    ...(type !== paramType ? { inputType:'int' } : {}) };
}

function linkedCDefinition(die, dies, lowPc) {
  if (die.complete !== true || die.childrenComplete !== true || ![4, 5].includes(die.unit?.version) ||
      die.unit?.addressSize !== 8 || lowPc <= 0n || (lowPc & 3n) !== 0n ||
      !attributeFlag(die, DW_AT.prototyped) || attributeFlag(die, DW_AT.declaration) ||
      die.attributes.has(DW_AT.abstract_origin) || die.attributes.has(DW_AT.specification) ||
      die.attributes.has(DW_AT.ranges)) return null;
  const cu = dies.get(die.parent);
  const language = cu?.complete === true && cu.tag === DW_TAG.compile_unit && cu.unit === die.unit
    ? Number(attributeValue(cu, DW_AT.language)) : 0;
  const cc = attributeValue(die, DW_AT.calling_convention);
  if (![0x01, 0x02, 0x0c, 0x1d, 0x2c].includes(language) || (cc != null && Number(cc) !== 1)) return null;

  const name = attributeValue(die, DW_AT.name);
  const hi = die.attributes.get(DW_AT.high_pc);
  const highValue = bigNumeric(hi?.value);
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
      !ADDRESS_CLASS_FORM_SET.has(die.attributes.get(DW_AT.low_pc)?.form) ||
      highValue == null || highValue <= 0n) return null;
  const absoluteHi = ADDRESS_CLASS_FORM_SET.has(hi.form);
  if (!absoluteHi && ![DW_FORM.data1, DW_FORM.data2, DW_FORM.data4, DW_FORM.data8,
    DW_FORM.udata, DW_FORM.sdata, DW_FORM.implicit_const].includes(hi.form)) return null;
  const size = absoluteHi ? highValue - lowPc : highValue;
  if (size < 4n || size > 16384n || (size & 3n) !== 0n) return null;

  return { name, size:Number(size) };
}

function localDwarfType(owner, dies, tag) {
  const ref = owner?.attributes.get(DW_AT.type);
  if (![DW_FORM.ref1, DW_FORM.ref2, DW_FORM.ref4, DW_FORM.ref8, DW_FORM.ref_udata].includes(ref?.form)) return null;
  const t = currentDebugInfoReferenceTarget(ref, owner, dies);
  return t?.complete && t.unit === owner.unit && t.tag === tag &&
    !t.attributes.has(DW_AT.abstract_origin) && !t.attributes.has(DW_AT.specification) ? t : null;
}

// A local C definition declares a homogeneous scalar FP calling convention.
// Do not trust rendered type names, inherited/variadic formals or guessed return
// banks. Additional scalar outputs (e.g. HFA returns) are not covered here.
function linkedScalarFpCall(die, dies, definition, formals) {
  if (!definition || !formals?.length || formals.length > 8 ||
      die.children.length !== formals.length) return null;
  const t = localDwarfType(die, dies, DW_TAG.base_type);
  if (!t || Number(attributeValue(t, DW_AT.encoding)) !== 4) return null; // DW_ATE_float
  const type = attributeValue(t, DW_AT.name);
  if ((type !== 'float' && type !== 'double') ||
      Number(attributeValue(t, DW_AT.byte_size)) !== (type === 'double' ? 8 : 4)) return null;
  if (!formals.every((p, i) => p.complete === true && p.parent === die.offset &&
      p.unit === die.unit && p.offset === die.children[i] &&
      !p.attributes.has(DW_AT.artificial) && !p.attributes.has(DW_AT.abstract_origin) &&
      !p.attributes.has(DW_AT.specification) && localDwarfType(p, dies, DW_TAG.base_type) === t)) return null;
  return { ...definition, abi:'scalar-' + type, argCount:formals.length };
}

function hasSignedIntResult(die, dies) {
  const t = localDwarfType(die, dies, DW_TAG.base_type);
  return t && attributeValue(t, DW_AT.name) === 'int' &&
    Number(attributeValue(t, DW_AT.encoding)) === 5 && Number(attributeValue(t, DW_AT.byte_size)) === 4;
}

// REG-MCP-DWARF-FORWARDED-OPERANDS: forward_three passes live-in x0..x2 to
// three_spill without writing them in the caller. A rendered type name or
// formal count alone is not proof: the variadic example also has a count.
// Admit only explicit complete C LP64 GP scalars, independently checked
// against the actual static executable and BL instruction by the consumer.
function dwarfLinkedGpCallEvidence(die, dies, definition, paramDies) {
  if (!definition || !paramDies?.length || paramDies.length > 8 || die.children.length < paramDies.length) return null;
  const { name, size } = definition;
  // REG-DWARF-CALL-ABI (tests/hex-ida-mcp.test.mjs). The byte-count
  // loop in int measure(const char *s) also declares a local. Only the
  // leading formal is an argument. Reject unspecified parameters, missing
  // children and inherited types before trusting X0 and the W0 result.
  if (paramDies.length === 1 && hasSignedIntResult(die, dies)) {
    const p = paramDies[0];
    if (p.offset !== die.children[0] || !p.complete || p.parent !== die.offset || p.unit !== die.unit ||
        p.attributes.has(DW_AT.abstract_origin) || p.attributes.has(DW_AT.specification) ||
        p.attributes.has(DW_AT.artificial) || die.children.slice(1).some(off => {
          const child = dies.get(off);
          return !child?.complete || child.parent !== die.offset || child.tag !== DW_TAG.variable;
        })) return null;
    const ptr = localDwarfType(p, dies, DW_TAG.pointer_type);
    const elt = localDwarfType(localDwarfType(ptr, dies, DW_TAG.const_type), dies, DW_TAG.base_type);
    if (!elt || ptr.attributes.has(DW_AT.address_class) ||
        Number(attributeValue(ptr, DW_AT.byte_size) ?? 8) !== 8 ||
        attributeValue(elt, DW_AT.name) !== 'char' || Number(attributeValue(elt, DW_AT.byte_size)) !== 1 ||
        ![6, 8].includes(Number(attributeValue(elt, DW_AT.encoding)))) return null;
    return { name, argCount:1, size:Number(size), abi:'int-const-char-pointer' };
  }
  if (die.children.length !== paramDies.length) return null;
  const isUnsignedGp64 = (owner) => {
    for (let depth = 0; depth < 8; depth++) {
      const ref = owner.attributes.get(DW_AT.type);
      if (![DW_FORM.ref1, DW_FORM.ref2, DW_FORM.ref4, DW_FORM.ref8, DW_FORM.ref_udata].includes(ref?.form)) return false;
      const type = currentDebugInfoReferenceTarget(ref, owner, dies);
      if (!type || type.complete !== true || type.unit !== die.unit) return false;
      if (type.tag === DW_TAG.base_type) {
        return Number(attributeValue(type, DW_AT.byte_size)) === 8 && Number(attributeValue(type, DW_AT.encoding)) === 0x07
          && /^(?:unsigned long(?: long)?(?: int)?|long(?: long)? unsigned int)$/.test(attributeValue(type, DW_AT.name));
      }
      if (type.tag !== DW_TAG.typedef || type.attributes.has(DW_AT.abstract_origin) ||
          type.attributes.has(DW_AT.specification)) return false;
      owner = type;
    }
    return false;
  };
  if (!isUnsignedGp64(die)) return null;
  for (let i = 0; i < paramDies.length; i++) {
    const p = paramDies[i];
    // All children must be these explicit formals in order. In particular a
    // DW_TAG_unspecified_parameters child prevents variadic admission.
    if (p.complete !== true || p.unit !== die.unit || p.parent !== die.offset ||
        die.children[i] !== p.offset || p.attributes.has(DW_AT.abstract_origin) ||
        p.attributes.has(DW_AT.specification) || p.attributes.has(DW_AT.artificial) ||
        !isUnsignedGp64(p)) return null;
  }
  return { name, argCount:paramDies.length, size:Number(size) };
}

// REG-DWARF-GP-FORMAL-BITS: only local, complete C integer declarations.
function linkedIntegerFormals(die, dies, definition, formals) {
  if (!definition || !formals?.length || formals.length > 8 || die.children.length < formals.length) return null;
  const integer = owner => {
    for (let depth = 0; depth < 8; depth++) {
      const t = localDwarfType(owner, dies, DW_TAG.base_type);
      if (t) {
        const bytes = Number(attributeValue(t, DW_AT.byte_size));
        const enc = Number(attributeValue(t, DW_AT.encoding));
        if (![1, 2, 4, 8].includes(bytes) || ![5, 6, 7, 8].includes(enc)) return null;
        return (enc === 5 || enc === 6 ? '' : 'u') + 'int' + bytes * 8 + '_t';
      }
      owner = localDwarfType(owner, dies, DW_TAG.typedef);
      if (!owner) return null;
    }
    return null;
  };
  const returnType = integer(die);
  if (!returnType) return null;
  const params = [];
  for (let i = 0; i < formals.length; i++) {
    const p = formals[i];
    if (!p.complete || p.unit !== die.unit || p.parent !== die.offset ||
        p.offset !== die.children[i] || p.attributes.has(DW_AT.artificial) ||
        p.attributes.has(DW_AT.abstract_origin) || p.attributes.has(DW_AT.specification)) return null;
    const type = integer(p);
    if (!type) return null;
    params.push(type);
  }
  for (const off of die.children.slice(formals.length)) {
    const child = dies.get(off);
    if (!child?.complete || child.parent !== die.offset || child.tag !== DW_TAG.variable) return null;
  }
  return { ...definition, returnType, params };
}

/**
 * Formals the machine function really receives.
 *
 * REG-DWARF-CONSTPROP (tests/loader-dwarf-optimized.test.mjs): GCC's
 * `helper.constprop.0` takes only `a`; `b` stays listed with a constant value.
 * Counting it would shift every later argument register.
 */
export function receivedFormals(die, formals, dies) {
  if (!formals?.length || !die.attributes.has(DW_AT.abstract_origin)) return formals;
  const root = dies.get(die.unit?.root);
  const producer = root ? attributeValue(root, DW_AT.producer) : null;
  if (typeof producer !== 'string' || !producer.startsWith('GNU ')) return formals;
  return formals.filter((p) => !p.attributes.has(DW_AT.const_value) || p.attributes.has(DW_AT.location));
}

function isVariadic(die, dies) {
  return resolveSpecificationChain(die, dies).chain.some((owner) => (owner.children || [])
    .some((offset) => dies.get(offset)?.tag === DW_TAG.unspecified_parameters));
}

/** C declarator: `int (*)(int)` and `cb` become `int (*cb)(int)`. */
function declare(type, name) {
  const open = /\((?:[A-Za-z_]\w*::)?[*&]+\)\(/.exec(type);
  if (!open) return `${type} ${name}`;
  const at = open.index + open[0].length - 2;
  return type.slice(0, at) + name + type.slice(at);
}

/**
 * Extracts function prototypes keyed by decimal address string from a parsed
 * DWARF DIE forest (`parseDebugInfo` output).
 *
 * Returns `{ [addrDecimalString]: { name, returnType, params: [{ name, type }], signature } }`.
 */
export function extractFunctionPrototypes(parsed) {
  const out = {};
  const dies = parsed?.dies;
  if (!(dies instanceof Map) || dies.size === 0) return out;

  const paramsByParent = new Map();
  for (const die of dies.values()) {
    if (die.tag === DW_TAG.formal_parameter && die.parent != null) {
      let list = paramsByParent.get(die.parent);
      if (!list) {
        list = [];
        paramsByParent.set(die.parent, list);
      }
      list.push(die);
    }
  }

  for (const die of dies.values()) {
    if (die.tag !== DW_TAG.subprogram) continue;
    const lowPcBig = subprogramEntry(die, parsed);
    if (lowPcBig == null) continue;
    // REG-DWARF-THUNK-VOID (tests/loader-dwarf-cxx.test.mjs): Clang describes a
    // vtable thunk by a nameless artificial DIE. It says nothing about the
    // parameters, so `void (void)` would be an invented prototype.
    if (attributeName(die, dies) == null
        && (attributeFlag(die, DW_AT.artificial) || die.attributes.has(DW_AT.trampoline))) continue;

    let returnType = 'void';
    const typeAttr = effectiveAttribute(die, DW_AT.type, dies);
    if (typeAttr) {
      const typeDie = currentDebugInfoReferenceTarget(typeAttr.entry, typeAttr.owner, dies);
      const described = describeType(typeDie, dies);
      returnType = (described?.name && described.name !== 'unknown') ? described.name : 'uint64';
    }

    let paramDies = paramsByParent.get(die.offset) || null;
    if (!paramDies || paramDies.length === 0) {
      const spec = resolveSpecificationChain(die, dies);
      if (spec.resolved) {
        for (let i = 1; i < spec.chain.length; i += 1) {
          const inherited = paramsByParent.get(spec.chain[i].offset);
          if (inherited && inherited.length > 0) {
            paramDies = inherited;
            break;
          }
        }
      }
    }

    if (paramDies && paramDies === paramsByParent.get(die.offset)) paramDies = receivedFormals(die, paramDies, dies);
    // Go lists results as formals with DW_AT_variable_parameter set.
    if (paramDies && die.unit.language === DW_LANG_GO) {
      const results = paramDies.filter((p) => attributeFlag(p, DW_AT.variable_parameter))
        .map((p) => { const { name } = describeType(referencedType(p, dies), dies); return name === 'unknown' ? 'uint64' : name; });
      if (results.length) returnType = results.length === 1 ? results[0] : `(${results.join(', ')})`;
      paramDies = paramDies.filter((p) => !attributeFlag(p, DW_AT.variable_parameter));
    }
    const params = [];
    if (paramDies) {
      for (let i = 0; i < paramDies.length; i += 1) {
        const pDie = paramDies[i];
        const pName = attributeName(pDie, dies) || `arg${i}`;
        const pTypeDie = referencedType(pDie, dies);
        const pDesc = describeType(pTypeDie, dies);
        const pType = (pDesc?.name && pDesc.name !== 'unknown') ? pDesc.name : 'uint64';
        params.push({ name: pName, type: pType });
      }
    }

    const fnName = attributeName(die, dies) || null;
    const variadic = isVariadic(die, dies);
    const paramList = [...params.map((param) => declare(param.type, param.name)), ...(variadic ? ['...'] : [])].join(', ') || 'void';
    const signature = fnName ? `${returnType} ${fnName}(${paramList})` : `${returnType}(${paramList})`;

    const addrKey = lowPcBig.toString();
    const isDecl = attributeFlag(die, DW_AT.declaration);
    const hadEntry = Object.prototype.hasOwnProperty.call(out, addrKey);
    if (isDecl && hadEntry) continue;
    const dwarfRetX0 = !hadEntry && paramDies?.length === 1
      ? dwarfRetX0Evidence(die, dies, lowPcBig, paramDies[0])
      : null;
    const definition = !hadEntry ? linkedCDefinition(die, dies, lowPcBig) : null;
    const dwarfIntegerFormals = linkedIntegerFormals(die, dies, definition, paramDies);
    const dwarfLinkedScalarFpCall = linkedScalarFpCall(die, dies, definition, paramDies);
    const dwarfLinkedGpCall = dwarfLinkedGpCallEvidence(die, dies, definition, paramDies);
    // REG-ELF-ENTRY-DATA: no inherited formals, unspecified parameters
    // or unknown children may be mistaken for an explicit void(void).
    const dwarfVoidEntry = definition && !typeAttr && !paramDies && die.children.every(off => {
      const child = dies.get(off);
      // DW_TAG_call_site expressions are not decoded. Only the tag is
      // needed to distinguish a call from a formal in this closed list.
      return child?.parent === die.offset && child.unit === die.unit && child.childrenComplete &&
        ((child.complete && child.tag === DW_TAG.variable) || child.tag === 0x48);
    }) ? definition : null;
    // REG-DWARF-CALL-ABI: the sibling branch must agree with an independently
    // witnessed caller return type, not just a post-processed signature.
    const dwarfIntResult = definition && hasSignedIntResult(die, dies) ? definition : null;
    out[addrKey] = {
      name: fnName,
      returnType,
      params,
      signature,
      ...(variadic ? { variadic } : {}),
      ...(dwarfRetX0 ? { dwarfRetX0 } : {}),
      ...(dwarfVoidEntry ? { dwarfVoidEntry } : {}),
      ...(dwarfIntResult ? { dwarfIntResult } : {}),
      ...(dwarfIntegerFormals ? { dwarfIntegerFormals } : {}),
      ...(dwarfLinkedScalarFpCall ? { dwarfLinkedScalarFpCall } : {}),
      ...(dwarfLinkedGpCall ? { dwarfLinkedGpCall } : {}),
    };
  }
  return out;
}
