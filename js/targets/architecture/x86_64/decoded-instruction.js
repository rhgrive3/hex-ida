import { x86RegisterDescriptor } from './registers.js';
import { canonicalX86ConditionCode } from './effects/flags.js';

export const X86_DECODED_INSTRUCTION_CONTRACT_VERSION = 'x86-64-decoded-instruction/v1';
export const X86_DECODER_SEMANTIC_VERSION = 'capstone-5-x86-structured-v2';
export const X86_DECODE_MODES = Object.freeze(['long-64']);

const OPERAND_TYPES = new Set(['register','immediate','memory','invalid']);
const ACCESS = new Set(['read','write','read-write','unknown']);
// Capstone's SKIPDATA contract emits the sentinel instruction ID 0 for bytes
// it could not decode; the structured bridge publishes those records with
// `detailStatus:'skipdata'` (#6058). The sentinel is only ever valid together
// with that status — a normal instruction keeps its positive ID requirement.
const SKIPDATA_DETAIL_STATUS = 'skipdata';
const DETAIL_STATUSES = new Set(['complete','unavailable','partial','malformed',SKIPDATA_DETAIL_STATUS]);
const SEGMENT_REGISTERS = new Set(['cs','ds','es','fs','gs','ss']);
const J_ONLY_CONDITION_CODES = new Set(['cxz','ecxz','rcxz']);
const X86_64_ARCHITECTURE_ID = 'x86_64';

function x86ArchitectureIdentityOf(input) {
  for (const value of [input.architecture, input.architectureId]) {
    if (value == null) continue;
    if (typeof value !== 'string' || value.trim().toLowerCase() !== X86_64_ARCHITECTURE_ID) {
      throw new TypeError('x86-decoded-instruction-architecture-mismatch');
    }
  }
  return X86_64_ARCHITECTURE_ID;
}
// Per-decode-mode legal effective address sizes. 64-bit mode supports 64-bit
// and 0x67-prefixed 32-bit addressing only; 16-bit addresses are unsupported.
const ADDRESS_SIZE_BITS_BY_MODE = Object.freeze({ 'long-64': Object.freeze([32, 64]) });

// Numeric fields at the decoder trust boundary accept only exact primitive
// numeric evidence. `Number()`/`BigInt()` coercion would let booleans, arrays
// and arbitrary objects mint canonical length/address/width authority
// (`Number(true)===1`, `BigInt(['16'])===16n`) and promote malformed provider
// records into valid structured instructions (#5040).
function integer(value, code, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(code);
  }
  return value;
}

function skipdataInstructionCode(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || !Object.is(value, 0)) {
    throw new TypeError('x86-decoded-instruction-id-required');
  }
  return value;
}

const NUMERIC_TEXT = /^-?(?:0x[0-9a-f]+|\d+)$/i;

function bigint(value, code) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string') {
    const textValue = value.trim();
    if (NUMERIC_TEXT.test(textValue)) {
      try {
        return textValue.startsWith('-') ? -BigInt(textValue.slice(1)) : BigInt(textValue);
      } catch { /* fall through to reject */ }
    }
  }
  throw new TypeError(code);
}

function text(value, code, { empty = false } = {}) {
  if (typeof value !== 'string') throw new TypeError(code);
  const out = value.trim();
  if (!empty && !out) throw new TypeError(code);
  return out;
}

// Semantic allow-list tokens at the decoder trust boundary must be primitive
// strings: `String()` coercion would let arbitrary objects/arrays mint
// canonical `register`/`write`/`long-64` authority from `toString()`.
function token(value, code) {
  if (typeof value !== 'string') throw new TypeError(code);
  return value;
}

function instructionIdOf(value) {
  if (value == null) return value;
  if (typeof value !== 'string') throw new TypeError('x86-decoded-instruction-invalid-instruction-id');
  const instructionId = value.trim();
  if (!instructionId) throw new TypeError('x86-decoded-instruction-invalid-instruction-id');
  return instructionId;
}

function detailStatusOf(value, detailAvailable) {
  const status = value == null ? (detailAvailable === true ? 'complete' : 'unavailable') : value;
  if (typeof status !== 'string' || !DETAIL_STATUSES.has(status)) {
    throw new TypeError('x86-decoded-instruction-invalid-detail-status');
  }
  // Both availability fields may be supplied; when they are, they must agree.
  // A contradiction (`complete`+false / `unavailable`+true) is an input
  // schema violation, not a preference to resolve: an explicit
  // `detailStatus:'unavailable'` that survives as `detailAvailable:true`
  // would carry unavailable detail into the structured exact path (#6046).
  if (value != null && detailAvailable != null && detailAvailable !== (status === 'complete')) {
    throw new TypeError('x86-decoded-instruction-detail-availability-conflict');
  }
  return status;
}

function conditionCodeOf(value, instructionFamily) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new TypeError('x86-decoded-instruction-invalid-condition-code');
  const code = value.toLowerCase();
  // The producer derives `detail.conditionCode` from the opcode family
  // (je -> e, jne -> ne, ...). When both are present they are redundant
  // evidence for the same fact: a contradiction would let
  // `liftX86ControlEffects` invert the branch predicate (JE acting on
  // !ZF), so it fails closed at the canonical boundary (#5981).
  const family = typeof instructionFamily === 'string' ? instructionFamily.toLowerCase() : null;
  let conditionBearing = false;
  if (family) {
    for (const prefix of ['cmov', 'set', 'j']) {
      if (!family.startsWith(prefix) || family === 'jmp') continue;
      const suffix = family.slice(prefix.length);
      if (!suffix) break;
      const expected = canonicalX86ConditionCode(suffix);
      if (expected == null) {
        if (prefix === 'j') {
          conditionBearing = true;
          if (code !== suffix) throw new TypeError('x86-decoded-instruction-condition-code-family-mismatch');
        }
        break;
      }
      conditionBearing = true;
      const stated = canonicalX86ConditionCode(code);
      if (stated !== expected) {
        throw new TypeError('x86-decoded-instruction-condition-code-family-mismatch');
      }
      break;
    }
    if (!conditionBearing) throw new TypeError('x86-decoded-instruction-unexpected-condition-code');
  }
  return code;
}

function addressSizeBitsOf(value, mode) {
  const allowed = ADDRESS_SIZE_BITS_BY_MODE[mode];
  const size = integer(value, 'x86-decoded-instruction-invalid-address-size', { min:1, max:64 });
  if (!allowed || !allowed.includes(size)) throw new TypeError('x86-decoded-instruction-invalid-address-size');
  return size;
}

function bytesOf(input, length) {
  // `rawBytes` are the authoritative machine instruction bytes, so every element
  // must be a genuine byte. Typed conversion coercion (`Uint8Array.from`) remaps
  // out-of-domain input into a different canonical encoding (`400`→`144`,
  // `'144'`→`144`, `144.9`→`144`, `-112`→`144`, `true`→`01`), laundering
  // malformed provider evidence into exact `rawBytes` (#8786). Mirror the strict
  // byte-domain rule already applied to prefix bytes (`prefixBytesOf`) and to the
  // RISC-V canonical rawBytes (#6009): accept only a genuine (cross-realm)
  // `Uint8Array`, or a plain `Array` whose every own element is an integer
  // `0..0xff`; `null`/`undefined` stay an empty sequence (length check below).
  if (input == null) {
    throw new TypeError('x86-decoded-instruction-byte-length-mismatch');
  }
  let isUint8 = input instanceof Uint8Array;
  if (!isUint8 && ArrayBuffer.isView(input)) {
    let tag = null;
    try { tag = TYPED_ARRAY_TAG_GETTER?.call(input) ?? null; } catch { tag = null; }
    isUint8 = tag === 'Uint8Array';
  }
  if (isUint8) {
    if (input.length !== length) throw new TypeError('x86-decoded-instruction-byte-length-mismatch');
    const bytes = new Uint8Array(length);
    bytes.set(input);
    return bytes;
  }
  if (!Array.isArray(input)) {
    throw new TypeError('x86-decoded-instruction-invalid-raw-bytes');
  }
  if (input.length !== length) throw new TypeError('x86-decoded-instruction-byte-length-mismatch');
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    const desc = Object.getOwnPropertyDescriptor(input, index);
    if (!desc || !Object.hasOwn(desc, 'value')) throw new TypeError('x86-decoded-instruction-invalid-raw-bytes');
    const byte = desc.value;
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 0xff) {
      throw new TypeError('x86-decoded-instruction-invalid-raw-bytes');
    }
    bytes[index] = byte;
  }
  return bytes;
}

function accessOf(value) {
  const access = token(value ?? 'unknown', 'x86-decoded-instruction-invalid-access');
  if (!ACCESS.has(access)) throw new TypeError('x86-decoded-instruction-invalid-access');
  return access;
}

function segmentOf(value) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new TypeError('x86-decoded-instruction-invalid-memory-segment');
  const segment = value.toLowerCase();
  if (!SEGMENT_REGISTERS.has(segment)) throw new TypeError('x86-decoded-instruction-invalid-memory-segment');
  return segment;
}

const SUPPLEMENTARY_REGISTER_PATTERNS = Object.freeze([
  [/^st\([0-7]\)$/, 80, 'x87'],
  [/^mm[0-7]$/, 64, 'mmx'],
  [/^k[0-7]$/, null, 'mask'],
  [/^xmm(?:1[6-9]|2[0-9]|3[01])$/, 128, 'vector'],
  [/^ymm(?:1[6-9]|2[0-9]|3[01])$/, 256, 'vector'],
  [/^zmm(?:[0-9]|[12][0-9]|3[01])$/, 512, 'vector'],
  [/^bnd[0-3]$/, 128, 'bounds'],
  [/^cr(?:[0-9]|1[0-5])$/, 64, 'control-register'],
  [/^dr(?:[0-9]|1[0-5])$/, 64, 'debug-register'],
  [/^(?:cs|ds|es|fs|gs|ss)$/, 16, 'segment'],
  [/^fpsw$/, 16, 'x87-status'],
  [/^fpcw$/, 16, 'x87-control'],
]);

function supplementaryRegisterShape(value, hintedWidthBits) {
  const name = String(typeof value === 'object' ? (value?.id ?? value?.name ?? value?.registerId ?? '') : value ?? '').trim().toLowerCase();
  const hinted = Number(hintedWidthBits);
  const width = Number.isSafeInteger(hinted) && hinted > 0 ? hinted : null;
  for (let i = 0; i < SUPPLEMENTARY_REGISTER_PATTERNS.length; i++) {
    const [pattern, bits, kind] = SUPPLEMENTARY_REGISTER_PATTERNS[i];
    if (pattern.test(name)) return { name, bits: bits === null ? (width || 64) : bits, kind };
  }
  return null;
}

function registerOf(value, code, { decoderRegisterCode = null, widthBits = null } = {}) {
  const descriptor = x86RegisterDescriptor(value);
  if (descriptor) return descriptor;
  const decoderCode = Number(decoderRegisterCode);
  const shape = Number.isSafeInteger(decoderCode) && decoderCode > 0 ? supplementaryRegisterShape(value, widthBits) : null;
  if (!shape) throw new TypeError(code);
  return Object.freeze({
    id:shape.name,
    physicalId:shape.name,
    physicalBits:shape.bits,
    viewBits:shape.bits,
    lsb:0,
    writePolicy:'replace',
    kind:'decoder-supplementary',
    architecturalKind:shape.kind,
    modeled:false,
    decoderSupplementary:true,
    decoderRegisterCode:decoderCode,
  });
}

function normalizeOperand(input, index, mode, instructionAddressSizeBits = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('x86-decoded-instruction-invalid-operand');
  const type = token(input.type ?? input.kind ?? 'invalid', 'x86-decoded-instruction-invalid-operand-type').toLowerCase();
  if (!OPERAND_TYPES.has(type)) throw new TypeError('x86-decoded-instruction-invalid-operand-type');
  const rawWidthBits = input.widthBits === 0 ? null : input.widthBits;
  const widthBits = rawWidthBits == null ? null : integer(rawWidthBits, 'x86-decoded-instruction-invalid-operand-width', { min:1, max:4096 });
  const common = { index, type, access:accessOf(input.access), widthBits };
  if (type === 'register') {
    let register = registerOf(input.register ?? input.registerId ?? input.name, 'x86-decoded-instruction-unknown-register', { decoderRegisterCode:input.registerCode ?? input.register?.decoderRegisterCode, widthBits });
    if (widthBits != null && widthBits !== register.viewBits) {
      if (register.kind === 'opmask' && register.physicalBits === 64 && widthBits <= 64) {
        register = Object.freeze({ ...register, viewBits:widthBits, writePolicy:'decoder-dependent-opmask-width', decoderNarrowView:true });
      } else throw new TypeError('x86-decoded-instruction-register-width-mismatch');
    }
    return Object.freeze({ ...common, widthBits:register.viewBits, register });
  }
  if (type === 'immediate') {
    return Object.freeze({
      ...common,
      value:bigint(input.value, 'x86-decoded-instruction-invalid-immediate'),
      ...(input.encodedWidthBits == null ? {} : { encodedWidthBits:integer(input.encodedWidthBits, 'x86-decoded-instruction-invalid-immediate-width', { min:1, max:64 }) }),
    });
  }
  if (type === 'memory') {
    const raw = input.memory && typeof input.memory === 'object' ? input.memory : input;
    const base = raw.base == null ? null : registerOf(raw.base, 'x86-decoded-instruction-unknown-memory-base', { decoderRegisterCode:raw.baseCode ?? raw.base?.decoderRegisterCode, widthBits:raw.base?.viewBits });
    const indexRegister = raw.index == null ? null : registerOf(raw.index, 'x86-decoded-instruction-unknown-memory-index', { decoderRegisterCode:raw.indexCode ?? raw.index?.decoderRegisterCode, widthBits:raw.index?.viewBits });
    const segment = segmentOf(raw.segment);
    const scale = raw.scale == null ? 1 : integer(raw.scale, 'x86-decoded-instruction-invalid-memory-scale', { min:1, max:8 });
    if (![1,2,4,8].includes(scale)) throw new TypeError('x86-decoded-instruction-invalid-memory-scale');
    return Object.freeze({
      ...common,
      memory:Object.freeze({
        base,
        index:indexRegister,
        scale,
        displacement:bigint(raw.displacement ?? raw.disp ?? 0, 'x86-decoded-instruction-invalid-displacement'),
        segment,
        // Unstated operand sizes inherit the instruction-level address size.
        addressSizeBits:addressSizeBitsOf(raw.addressSizeBits ?? instructionAddressSizeBits ?? 64, mode),
      }),
    });
  }
  return Object.freeze(common);
}

const TYPED_ARRAY_TAG_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)?.get;

function prefixBytesOf(input, code, maxLength = 15) {
  if (input == null) return new Uint8Array();
  if (ArrayBuffer.isView(input)) {
    let tag = null;
    try { tag = TYPED_ARRAY_TAG_GETTER?.call(input) ?? null; } catch { tag = null; }
    if (tag !== 'Uint8Array') throw new TypeError(code);
    if (input.length > maxLength) throw new TypeError(code);
    const bytes = new Uint8Array(input.length);
    for (let index = 0; index < input.length; index += 1) bytes[index] = input[index];
    return bytes;
  }
  if (!Array.isArray(input)) throw new TypeError(code);
  if (input.length > maxLength) throw new TypeError(code);
  const bytes = new Uint8Array(input.length);
  for (let index = 0; index < input.length; index += 1) {
    const desc = Object.getOwnPropertyDescriptor(input, index);
    if (!desc || !Object.hasOwn(desc, 'value')) throw new TypeError(code);
    const byte = desc.value;
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 0xff) {
      throw new TypeError(code);
    }
    bytes[index] = byte;
  }
  return bytes;
}

const LEGACY_PREFIX_BYTES = new Set([0xf0, 0xf2, 0xf3, 0x2e, 0x36, 0x3e, 0x26, 0x64, 0x65, 0x66, 0x67]);

function rawRexByte(rawBytes) {
  if (!rawBytes || rawBytes.length === 0) return null;
  let cursor = 0;
  while (cursor < rawBytes.length && LEGACY_PREFIX_BYTES.has(rawBytes[cursor])) cursor += 1;
  if (cursor < rawBytes.length && rawBytes[cursor] >= 0x40 && rawBytes[cursor] <= 0x4f) {
    return rawBytes[cursor];
  }
  return null;
}

function normalizePrefixState(input = {}, rawBytes = null) {
  const legacy = prefixBytesOf(input.legacy, 'x86-decoded-instruction-invalid-legacy-prefix-byte');
  if (legacy.length > 4) throw new TypeError('x86-decoded-instruction-too-many-legacy-prefixes');
  // REX prefixes occupy exactly 0x40-0x4F (Intel SDM Vol. 2A, opcode map
  // 40H-4FH): any other byte is not a REX prefix and must never be retained
  // as canonical prefix authority (#6037).
  let rex = input.rex == null ? null : integer(input.rex, 'x86-decoded-instruction-invalid-rex', { min:0x40, max:0x4f });
  const vector = input.vector == null ? null : Object.freeze({
    kind:text(input.vector.kind, 'x86-decoded-instruction-vector-prefix-kind'),
    bytes:prefixBytesOf(input.vector.bytes, 'x86-decoded-instruction-invalid-vector-prefix-byte'),
  });
  // Capstone synthesizes rex=0x40 on VEX/EVEX instructions even when no REX
  // byte exists in rawBytes. Preserve rex only if an actual REX byte is present.
  if (vector != null && rex != null && rawBytes != null && rawRexByte(rawBytes) == null) {
    rex = null;
  }
  return Object.freeze({ legacy, rex, vector });
}

/** @param {Record<string, any>} [input] */
export function createX86DecodedInstruction(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('x86-decoded-instruction-required');
  const contractVersion = input.contractVersion ?? X86_DECODED_INSTRUCTION_CONTRACT_VERSION;
  if (contractVersion !== X86_DECODED_INSTRUCTION_CONTRACT_VERSION) throw new TypeError('x86-decoded-instruction-contract-version-mismatch');
  const length = integer(input.length ?? input.size, 'x86-decoded-instruction-invalid-length', { min:1, max:15 });
  const mode = text(input.mode ?? 'long-64', 'x86-decoded-instruction-mode-required');
  if (!X86_DECODE_MODES.includes(mode)) throw new TypeError('x86-decoded-instruction-mode-unsupported');
  const instructionFamily = text(input.instructionFamily ?? input.family, 'x86-decoded-instruction-family-required');
  const rawDetail = input.detail && typeof input.detail === 'object' ? input.detail : {};
  const rawOperands = rawDetail.operands ?? input.structuredOperands ?? (Array.isArray(input.operands) ? input.operands : []);
  if (!Array.isArray(rawOperands)) throw new TypeError('x86-decoded-instruction-invalid-operand-count');
  if (rawOperands.length > 64) throw new TypeError('x86-decoded-instruction-invalid-operand-count');
  const operands = rawOperands.map((operand, index) => normalizeOperand(
    operand,
    index,
    mode,
    (() => {
      const stated = rawDetail.addressSizeBits ?? input.detail?.addressSizeBits;
      return stated == null || stated === 0 ? null : stated;
    })(),
  ));
  const operandCount = integer(rawDetail.operandCount ?? input.operandCount ?? operands.length, 'x86-decoded-instruction-invalid-operand-count', { max:64 });
  if (operandCount !== operands.length) throw new TypeError('x86-decoded-instruction-operand-count-mismatch');
  // Strip provider-zero/nullish address-size metadata from the copied detail.
  // It means "not stated" and must not survive the raw detail spread as
  // canonical width authority.
  const { addressSizeBits:rawAddressSizeBits, ...detailWithoutAddressSizeBits } = rawDetail;
  // `detailStatus` is the single authority for decoder-detail availability.
  // Only canonical primitive status tokens are accepted: structured values
  // must never acquire exact-detail authority through String() coercion.
  // Legacy detailAvailable-only callers still map to complete/unavailable.
  const detailStatus = detailStatusOf(input.detailStatus, input.detailAvailable);
  const rawBytes = bytesOf(input.rawBytes ?? input.bytes, length);
  const architecture = x86ArchitectureIdentityOf(input);
  const result = {
    ...input,
    architecture,
    architectureId:architecture,
    contractVersion,
    decoderSemanticVersion:text(input.decoderSemanticVersion ?? X86_DECODER_SEMANTIC_VERSION, 'x86-decoder-semantic-version-required'),
    address:bigint(input.address, 'x86-decoded-instruction-address-required'),
    length,
    size:length,
    // The authoritative encoding must never share mutable storage with a
    // caller: `Object.freeze` cannot seal typed-array elements, so every read
    // publishes a fresh defensive copy.
    get rawBytes() { return rawBytes.slice(); },
    mode,
    instructionId:instructionIdOf(input.instructionId),
    // SKIPDATA is the one Capstone contract where instruction ID 0 is the
    // architectural sentinel: admit it only when the record's detail status
    // is exactly `skipdata` (which also forces `detailAvailable:false`), and
    // only as exactly 0 — a non-zero ID with skipdata status is a schema
    // contradiction. Every normal instruction keeps the positive-ID rule.
    instructionCode:detailStatus === SKIPDATA_DETAIL_STATUS
      ? skipdataInstructionCode(input.instructionCode ?? input.id)
      : integer(input.instructionCode ?? input.id, 'x86-decoded-instruction-id-required', { min:1 }),
    instructionFamily,
    decoderContractVersion:contractVersion,
    detailStatus,
    detail:Object.freeze({
      ...detailWithoutAddressSizeBits,
      // The provider leaves addressSizeBits 0 when Capstone does not populate
      // `addr_size` (no memory operand); 0 is "not stated", not a width.
      ...(rawAddressSizeBits == null || rawAddressSizeBits === 0
        ? {}
        : { addressSizeBits:addressSizeBitsOf(rawAddressSizeBits, mode) }),
      prefixes:normalizePrefixState(rawDetail.prefixes ?? input.prefixes, rawBytes),
      operandCount,
      operands:Object.freeze(operands),
      implicitReads:Object.freeze((rawDetail.implicitReads ?? input.implicitReads ?? []).map((value, index) => registerOf(value, 'x86-decoded-instruction-unknown-implicit-read', { decoderRegisterCode:rawDetail.implicitReadCodes?.[index] }))),
      implicitWrites:Object.freeze((rawDetail.implicitWrites ?? input.implicitWrites ?? []).map((value, index) => registerOf(value, 'x86-decoded-instruction-unknown-implicit-write', { decoderRegisterCode:rawDetail.implicitWriteCodes?.[index] }))),
      conditionCode:conditionCodeOf(rawDetail.conditionCode ?? input.conditionCode, instructionFamily),
    }),
    detailAvailable:detailStatus === 'complete',
    mnemonic:String(input.mnemonic ?? ''),
    opStr:String(input.opStr ?? input.operandString ?? ''),
  };
  const frozen = Object.freeze(result);
  CANONICAL_X86_DECODED.add(frozen);
  return frozen;
}

const CANONICAL_X86_DECODED = new WeakSet();

export function isCanonicalX86DecodedInstruction(value) {
  return value != null && typeof value === 'object' && CANONICAL_X86_DECODED.has(value);
}

export function x86DecodedInstructionIsStructured(input) {
  try { return createX86DecodedInstruction(input).detailAvailable; } catch { return false; }
}
