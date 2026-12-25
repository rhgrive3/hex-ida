import { runAutoBatch, requireAutoBatch, autoWasmRequired } from '../core/wasm-auto-batch.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { parseOperands } from '../arm64.js';
import { fnv64ByteView, fnv64Hex } from '../core/identity/fnv64.js';

const FNV_OFFSET_LOW = 0x84222325;
const FNV_OFFSET_HIGH = 0xcbf29ce4;
const SHARED_TEXT_ENCODER = new TextEncoder();
const SORTED_FROZEN_ARRAYS = new WeakSet();
// REG-RECOGNITION-SPARSE (auto-appmap-features-classifier-hygiene.test.mjs).
// An unnamed function often has seven empty evidence lists. Only the arrays
// frozen here may be shared: callers can still edit semantic and ObjC lists.
const EMPTY_SORTED = Object.freeze([]);
SORTED_FROZEN_ARRAYS.add(EMPTY_SORTED);
function freezeSorted(arr) {
  if (arr.length === 0) return EMPTY_SORTED;
  Object.freeze(arr);
  SORTED_FROZEN_ARRAYS.add(arr);
  return arr;
}
export const FUNCTION_FINGERPRINT_VERSION = 4;
// Bump when comparison weights, floors, caps or identity labels change.
export const FUNCTION_FINGERPRINT_COMPARISON_VERSION = '1.0.0';
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const RELOCATION_INTEGER_PATTERN = /^[+-]?(?:0[xX][0-9a-fA-F]+|[0-9]+)$/;

export class FingerprintVersionError extends Error {
  constructor(version, schema) {
    super(`unsupported ${schema || 'fingerprint'} version: ${version}; current version is ${FUNCTION_FINGERPRINT_VERSION}`);
    this.name = 'FingerprintVersionError';
    this.code = 'unsupported-fingerprint-version';
    this.version = version;
    this.schema = schema || null;
  }
}

function hashBytes(bytes) {
  if (!bytes || !bytes.length) return null;
  const { low, high } = fnv64ByteView(bytes);
  return fnv64Hex(low, high);
}
function hashText(text) {
  if (!text) return null;
  if (typeof text !== 'string') return hashBytes(SHARED_TEXT_ENCODER.encode(String(text)));
  let low = FNV_OFFSET_LOW;
  let high = FNV_OFFSET_HIGH;
  for (let i = 0, n = text.length; i < n; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x80) return hashBytes(SHARED_TEXT_ENCODER.encode(text));
    low ^= code;
    const carry = ((low >>> 16) * 0x1b3 + (((low & 0xffff) * 0x1b3) >>> 16)) >>> 16;
    high = (Math.imul(high, 0x1b3) + (low << 8) + carry) | 0;
    low = Math.imul(low, 0x1b3);
  }
  return fnv64Hex(low, high);
}
function canonicalFingerprintBytes(value) {
  if (value == null) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (!Array.isArray(value) || value.some((byte) => typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    throw new TypeError('function-fingerprint-bytes-invalid');
  }
  return Uint8Array.from(value);
}
function stable(value, active = new Set()) {
  if (value == null) return 'null';
  if (typeof value === 'bigint') return JSON.stringify({ $bigint: value.toString(), $type: 'bigint' });
  if (typeof value !== 'object') return JSON.stringify(value);
  if (active.has(value)) throw new TypeError('function-fingerprint-cyclic-value');
  active.add(value);
  try {
    if (Array.isArray(value)) return '[' + value.map((item) => stable(item, active)).join(',') + ']';
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stable(value[k], active)).join(',') + '}';
  } finally {
    active.delete(value);
  }
}
export function canonicalFingerprintAddress(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError('function-fingerprint-address-invalid');
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^(?:0[xX][0-9a-fA-F]+|[+-]?[0-9]+)$/.test(trimmed)) throw new TypeError('function-fingerprint-address-invalid');
    return BigInt(trimmed);
  }
  throw new TypeError('function-fingerprint-address-invalid');
}
function uniq(values) {
  if (!values || (Array.isArray(values) && values.length === 0)) return [];
  return [...new Set(values.filter((v) => v != null && String(v).length).map((v) => String(v)))].sort();
}
function numericUniq(values) {
  if (!values || (Array.isArray(values) && values.length === 0)) return [];
  return [...new Set(values.filter((v) => v != null).map((v) => typeof v === 'bigint' ? v.toString() : String(v)))].sort();
}
// Inspect the local records directly, without building an array of all
// fields for every sparse fingerprint. Numeric zero remains evidence.
function hasEvidence(record) {
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const v = record[key];
    if (Array.isArray(v) ? v.length : v != null) return true;
  }
  return false;
}
function nonEmptyHash(value) {
  if (value == null) return null;
  if (Array.isArray(value) && value.length === 0) return null;
  if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) return null;
  return hashText(stable(value));
}

// Relocation coordinates are authority-bearing metadata: only primitive exact
// integers may become mask ranges. In particular, do not let Number() invoke
// Array/Object coercion (e.g. ['0'] -> 0) at this identity boundary.
function primitiveRelocationInteger(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string' && value === value.trim() && RELOCATION_INTEGER_PATTERN.test(value)) {
    try { return BigInt(value); } catch {}
  }
  return null;
}

function safeRelocationNumber(value) {
  const integer = primitiveRelocationInteger(value);
  return integer == null || integer < -MAX_SAFE_BIGINT || integer > MAX_SAFE_BIGINT ? null : Number(integer);
}

function isRelocationRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function relocationType(value) {
  if (!isRelocationRecord(value)) return null;
  const type = value.type ?? value.relocationType ?? value.kind;
  return typeof type === 'string' ? type : null;
}

function fingerprintSchema(value) {
  return value?.schema === 'hex.function-fingerprint' || value?.schema === 'hex.function-fingerprint-fast' ? value.schema : null;
}

export function assertFingerprintCompatible(value) {
  const schema = fingerprintSchema(value);
  if (!schema) return value;
  const version = value.version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new FingerprintVersionError(version, schema);
  if (version > FUNCTION_FINGERPRINT_VERSION) throw new FingerprintVersionError(version, schema);
  return value;
}

const IGNORABLE_MNEMONICS = new Set(['nop', 'bti', 'paciasp', 'pacibsp', 'autiasp', 'autibsp', 'xpaclri']);
const BRANCH_MNEMONICS = /^(b(\.|$)|bl$|blr$|cbn?z$|tbn?z$)/;
const ADDRESS_MNEMONICS = /^(adrp?|ldr|str|ldp|stp)$/;
const REGEX_REG = /\b([xwvsdqhb])(\d{1,2})\b/gi;

function registerFamily(cls) { return /^[xw]$/i.test(cls) ? 'gpr' : 'vec'; }
function normalizeRegisters(text, options = {}) {
  const registerMap = options.registerMap instanceof Map ? options.registerMap : new Map();
  const registerCounters = options.registerCounters instanceof Map ? options.registerCounters : new Map();
  return text.replace(REGEX_REG, (_m, cls, number) => {
    const family = registerFamily(cls), key = `${family}:${number}`;
    let id = registerMap.get(key);
    if (id == null) {
      id = registerCounters.get(family) || 0;
      registerCounters.set(family, id + 1);
      registerMap.set(key, id);
    }
    return `${cls.toLowerCase()}R${id}`;
  });
}

function canonicalRegister(op, options) {
  if (!op) return '?';
  const text = String(op.text || '').toLowerCase();
  if (text === 'fp' || text === 'x29') return 'FP';
  if (text === 'lr' || text === 'x30') return 'LR';
  if (text === 'sp' || text === 'wsp') return 'SP';
  if (text === 'xzr' || text === 'wzr') return text.toUpperCase();
  return normalizeRegisters(text, options);
}

function numericOther(op) {
  const text = String(op?.text || '').trim();
  if (!/^[#]?[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(text)) return null;
  const stripped = text.replace(/^#/, '');
  const sign = stripped[0] === '-' || stripped[0] === '+' ? stripped[0] : '';
  const body = sign ? stripped.slice(1) : stripped;
  try {
    const value = BigInt(body);
    return sign === '-' ? -value : value;
  } catch { return null; }
}

/* Structured immediate payloads are authority-bearing fingerprint material:
   only canonical primitives may mint a constant — bigint, finite safe-integer
   number, or a canonical integer string. BigInt() coercion would launder
   booleans, arrays and structured values into real immediates, and
   non-coercible shapes would throw (#5036). */
function canonicalIntegerValue(raw) {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return BigInt(raw);
  if (typeof raw === 'string') {
    const text = raw.trim();
    // BigInt() rejects signed hex ('-0x10'), so split an optional sign from
    // the magnitude before parsing and reapply it afterwards (#5036).
    const match = /^([+-]?)(0[xX][0-9a-fA-F]+|\d+)$/.exec(text);
    if (match) {
      try {
        const magnitude = BigInt(match[2]);
        return match[1] === '-' ? -magnitude : magnitude;
      } catch { return null; }
    }
  }
  return null;
}

const STRUCTURED_SHIFT_OPERATIONS = new Set(['lsl', 'lsr', 'asr', 'ror', 'msl', 'uxtb', 'uxth', 'uxtw', 'uxtx', 'sxtb', 'sxth', 'sxtw', 'sxtx']);
const STRUCTURED_CONDITION_PATTERN = /^(?:eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al|nv)$/i;
const STRUCTURED_MEMORY_MODES = new Set(['offset', 'pre', 'post']);

function isStructuredRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Validate only fields whose implicit String()/Number() coercion can collapse
// structured evidence onto a valid canonical operand. Numeric immediate payloads
// deliberately retain the newer #5036 contract: malformed value/float fields
// fall back to text instead of making the entire instruction disappear.
function validStructuredShift(shift) {
  if (shift == null) return true;
  if (!isStructuredRecord(shift)) return false;
  if (shift.op != null && (typeof shift.op !== 'string' || !STRUCTURED_SHIFT_OPERATIONS.has(shift.op.toLowerCase()))) return false;
  return shift.amount == null || (typeof shift.amount === 'number' && Number.isSafeInteger(shift.amount));
}

function optionalStructuredText(record, key) {
  return !Object.hasOwn(record, key) || record[key] == null || typeof record[key] === 'string';
}

function validRegisterLike(value) {
  return isStructuredRecord(value)
    && optionalStructuredText(value, 'text')
    && validStructuredShift(value.shift);
}

function validImmediateLike(value) {
  return isStructuredRecord(value)
    && optionalStructuredText(value, 'text')
    && !(value.value != null && value.float != null)
    && validStructuredShift(value.shift);
}

function validStructuredOperand(op) {
  if (!isStructuredRecord(op) || typeof op.k !== 'string') return false;
  switch (op.k) {
    case 'reg':
      return typeof op.text === 'string' && op.text.length > 0 && validStructuredShift(op.shift);
    case 'imm':
      return validImmediateLike(op);
    case 'cond':
      return typeof op.text === 'string' && STRUCTURED_CONDITION_PATTERN.test(op.text);
    case 'mem':
      return optionalStructuredText(op, 'text')
        && validRegisterLike(op.base)
        && (op.index == null || validRegisterLike(op.index))
        && (op.disp == null || validImmediateLike(op.disp))
        && (op.addressDisp == null || validImmediateLike(op.addressDisp))
        && (op.writebackDisp == null || validImmediateLike(op.writebackDisp))
        && validStructuredShift(op.shift)
        && (!Object.hasOwn(op, 'mode') || op.mode == null || (typeof op.mode === 'string' && STRUCTURED_MEMORY_MODES.has(op.mode)));
    case 'list':
      return optionalStructuredText(op, 'text')
        && Array.isArray(op.regs)
        && op.regs.every(validRegisterLike);
    case 'elem':
    case 'other':
      return typeof op.text === 'string' && op.text.length > 0;
    default:
      return false;
  }
}

function validStructuredOperands(operands) {
  return Array.isArray(operands) && operands.every(validStructuredOperand);
}

function hasInvalidStructuredOperands(instructions) {
  return Array.isArray(instructions) && instructions.some((instruction) => (
    isStructuredRecord(instruction)
      && Object.hasOwn(instruction, 'parsedOperands')
      && !validStructuredOperands(instruction.parsedOperands)
  ));
}

function canonicalImmediate(op) {
  if (op?.float != null) {
    return typeof op.float === 'number' && Number.isFinite(op.float) ? String(op.float) : String(op?.text || '');
  }
  const value = op?.value != null ? canonicalIntegerValue(op.value) : numericOther(op);
  return value == null ? String(op?.text || '') : '#' + value.toString(10);
}

function canonicalShift(shift) {
  if (!shift || !shift.op) return '';
  return shift.amount == null ? shift.op : `${shift.op} #${Number(shift.amount)}`;
}

function canonicalMem(op, options) {
  const base = canonicalRegister(op.base, options);
  if ((base === 'SP' || base === 'FP') && op.disp) return `[${base},@stack]${op.mode === 'pre' ? '!' : op.mode === 'post' ? ',@post' : ''}`;
  const parts = [base];
  if (op.index) parts.push(canonicalRegister(op.index, options));
  if (op.disp) parts.push(canonicalImmediate(op.disp));
  if (op.shift) parts.push(canonicalShift(op.shift));
  let text = '[' + parts.join(',') + ']';
  if (op.mode === 'pre') text += '!';
  else if (op.mode === 'post') text += ',@post';
  return text;
}

function canonicalOperand(op, mnemonic, index, options) {
  const isBranchTarget = BRANCH_MNEMONICS.test(mnemonic) && index === (mnemonic.startsWith('cb') ? 1 : mnemonic.startsWith('tb') ? 2 : 0);
  const isAddressValue = /^adrp?$/.test(mnemonic) && index === 1;
  const rawNumeric = op?.k === 'imm' ? canonicalIntegerValue(op.value) : numericOther(op);
  if ((isBranchTarget || isAddressValue) && rawNumeric != null) return isBranchTarget ? '@branch' : '@address';
  if (ADDRESS_MNEMONICS.test(mnemonic) && op?.k !== 'mem' && rawNumeric != null && BigInt(rawNumeric < 0n ? -rawNumeric : rawNumeric) >= 0x1000n) return '@address';
  if (op?.k === 'reg') return canonicalRegister(op, options) + (op.shift ? ',' + canonicalShift(op.shift) : '');
  if (op?.k === 'imm') return canonicalImmediate(op) + (op.shift ? ',' + canonicalShift(op.shift) : '');
  if (op?.k === 'mem') return canonicalMem(op, options);
  if (op?.k === 'cond') return String(op.text || '').toLowerCase();
  if (op?.k === 'list') return '{' + (op.regs || []).map((r) => canonicalOperand(r, mnemonic, index, options)).join(',') + '}';
  if (op?.k === 'elem') return String(op.text || '').toLowerCase();
  const text = String(op?.text || '').replace(/\b(fp|x29)\b/gi, 'FP').replace(/\b(lr|x30)\b/gi, 'LR').replace(/\bsp\b/gi, 'SP');
  return normalizeRegisters(text, options);
}

function normalizeInstructionList(instructions = [], options = {}) {
  if (Array.isArray(instructions) && instructions.length === 0) return [];
  const shared = { ...options, registerMap:new Map(), registerCounters:new Map() };
  return instructions.map((x) => normalizeInstruction(x, shared)).filter(Boolean);
}
function normalizeInstructionBag(instructions = [], options = {}) {
  if (Array.isArray(instructions) && instructions.length === 0) return [];
  return instructions.map((x) => normalizeInstruction(x, { ...options, registerMap:new Map(), registerCounters:new Map() })).filter(Boolean);
}

export function normalizeInstruction(instruction, options = {}) {
  let mnemonic, operandText, structured = null;
  if (typeof instruction === 'string') {
    const m = /^\s*([a-z0-9.]+)\s*(.*)$/i.exec(instruction);
    mnemonic = (m?.[1] || '').toLowerCase();
    operandText = m?.[2] || '';
  } else {
    mnemonic = String(instruction?.mnemonic || instruction?.op || '').toLowerCase();
    if (isStructuredRecord(instruction) && Object.hasOwn(instruction, 'parsedOperands')) {
      if (!validStructuredOperands(instruction.parsedOperands)) return null;
      structured = instruction.parsedOperands;
    }
    operandText = typeof instruction?.operands === 'string' ? instruction.operands : String(instruction?.opStr ?? '');
  }
  if (!mnemonic) return null;
  if (options.ignoreCompilerNoise !== false && IGNORABLE_MNEMONICS.has(mnemonic)) return null;
  const parsed = structured || parseOperands(operandText);
  const normalizedOperands = parsed.map((op, index) => canonicalOperand(op, mnemonic, index, options));
  // Stack-frame size is compiler layout noise, not function identity. Preserve
  // the v3 contract when using the v4 structured-operand canonicalizer.
  if (/^(add|sub)$/.test(mnemonic) && normalizedOperands[0] === 'SP' && normalizedOperands[1] === 'SP' &&
      parsed[2] && (parsed[2].k === 'imm' || numericOther(parsed[2]) != null)) normalizedOperands[2] = '@frame';
  const normalized = normalizedOperands.join(', ');
  return { mnemonic, operands: normalized.replace(/\s+/g, ' ').trim() };
}

function inferredRelocationWidth(raw, architecture = 'unknown') {
  if (!isRelocationRecord(raw)) return null;
  if (raw.width != null || raw.size != null) {
    const width = primitiveRelocationInteger(raw.width ?? raw.size);
    return width != null && width > 0n && width <= 16n ? Number(width) : null;
  }
  const length = raw.length ?? raw.r_length;
  if (length != null) {
    const n = primitiveRelocationInteger(length);
    if (n != null && n >= 0n && n <= 4n) return 1 << Number(n);
    return null;
  }
  const rawArchitecture = raw.architecture ?? raw.arch;
  const rawType = raw.type ?? raw.relocationType ?? raw.kind;
  if ((rawArchitecture != null && typeof rawArchitecture !== 'string')
    || (rawType != null && typeof rawType !== 'string')) return null;
  const arch = String(rawArchitecture || architecture || '').toLowerCase();
  const type = String(rawType || '').toLowerCase();
  if (/arm64|aarch64/.test(arch)) {
    if (/branch26|page21|pageoff12|got_load_page|got_load_pageoff|pointer_to_got|tlvp_load_page|tlvp_load_pageoff|addend/.test(type)) return 4;
    if (/unsigned|authenticated_pointer|pointer64|abs64/.test(type)) return 8;
  }
  if (/x86_64|amd64/.test(arch)) {
    if (/branch|signed|got|subtractor/.test(type)) return 4;
    if (/unsigned|pointer64|abs64/.test(type)) return 8;
  }
  if (/arm|thumb/.test(arch) && /branch|vanilla|sectdiff/.test(type)) return 4;
  return null;
}

function safeIterable(value) {
  if (value == null || typeof value === 'string') return [];
  return typeof value[Symbol.iterator] === 'function' ? value : [];
}

function normalizeRelocationsDetailed(bytes, relocationOffsets = [], relocationRanges = [], architecture = 'unknown', { copyIfUnmodified = true } = {}) {
  if (!bytes || !bytes.length) return { bytes:null, unknown:[], masked:[] };
  const iterOffsets = safeIterable(relocationOffsets);
  const iterRanges = safeIterable(relocationRanges);
  const hasOffsets = Array.isArray(iterOffsets) ? iterOffsets.length > 0 : true;
  const hasRanges = Array.isArray(iterRanges) ? iterRanges.length > 0 : true;
  if (!hasOffsets && !hasRanges) {
    const out = copyIfUnmodified
      ? (bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes))
      : (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    return { bytes:out, unknown:[], masked:[] };
  }
  let out = copyIfUnmodified
    ? (bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes))
    : (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  let copied = copyIfUnmodified || !(bytes instanceof Uint8Array);
  const ranges = [];
  for (const raw of iterOffsets) ranges.push(isRelocationRecord(raw) ? raw : { offset:raw });
  for (const raw of iterRanges) ranges.push(isRelocationRecord(raw) ? raw : { offset:raw });
  const unknown = [], masked = [];
  for (const raw of ranges) {
    const offset = safeRelocationNumber(raw.offset);
    const width = inferredRelocationWidth(raw, architecture);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= out.length) {
      unknown.push({ offset, type: relocationType(raw) });
      continue;
    }
    if (!Number.isSafeInteger(width) || width <= 0) { unknown.push({ offset, type: relocationType(raw) }); continue; }
    if (!copied) { out = out.slice(); copied = true; }
    const end = Math.min(out.length, offset + width);
    out.fill(0, offset, end);
    masked.push({ offset, width:end - offset });
  }
  return { bytes:out, unknown, masked };
}

export function normalizeRelocations(bytes, relocationOffsets = [], relocationRanges = [], architecture = 'unknown') {
  return normalizeRelocationsDetailed(bytes, relocationOffsets, relocationRanges, architecture).bytes;
}

function stratifiedByteSample(bytes, maxBytes = 256) {
  if (!bytes?.length) return [];
  if (bytes.length <= maxBytes) return Array.from(bytes);
  const first = Math.floor(maxBytes / 3), middle = Math.floor(maxBytes / 3), last = maxBytes - first - middle;
  const middleStart = Math.max(first, Math.floor((bytes.length - middle) / 2));
  const endStart = bytes.length - last;
  return [...bytes.subarray(0, first), ...bytes.subarray(middleStart, middleStart + middle), ...bytes.subarray(endStart)];
}

function cfgShape(cfg = {}) {
  const blocks = Array.isArray(cfg.blocks) ? cfg.blocks.length : Math.max(0, Number(cfg.blocks || 0));
  const edges = Array.isArray(cfg.edges) ? cfg.edges.length : Math.max(0, Number(cfg.edges || 0));
  const exits = Array.isArray(cfg.exits) ? cfg.exits.length : Math.max(0, Number(cfg.exits || 0));
  const loops = Array.isArray(cfg.loops) ? cfg.loops.length : Math.max(0, Number(cfg.loops || 0));
  const calls = Math.max(0, Number(cfg.calls || 0));
  return { blocks, edges, exits, loops, calls };
}
function blockHashes(cfg = {}) {
  if (!Array.isArray(cfg.blocks)) return [];
  if (cfg.blocks.some((block) => hasInvalidStructuredOperands(block?.instructions || block?.insns || []))) return [];
  return cfg.blocks.map((block) => {
    const instructions = normalizeInstructionList(block.instructions || block.insns || []);
    const descriptor = {
      instructions: instructions.map((x) => x.mnemonic),
      operands: instructions.map((x) => x.operands),
      successors: Array.isArray(block.successors) ? block.successors.length : Number(block.outDegree || 0),
    };
    return hashText(stable(descriptor));
  }).filter(Boolean).sort();
}
function semanticShape(input = {}) {
  const sem = input.semantic || input.irSemantic || {};
  return {
    reads: uniq(sem.reads ?? input.reads), writes: uniq(sem.writes ?? input.writes),
    rmw: uniq(sem.rmw ?? input.rmw), calls: uniq(sem.calls ?? input.semanticCalls),
    returnOrigin: sem.returnOrigin ?? input.returnOrigin ?? null,
    fieldShape: uniq(sem.fieldShape ?? input.fieldAccessShape),
    controlFlow: sem.controlFlow ?? input.semanticControlFlow ?? null,
    thresholds: numericUniq(sem.thresholds ?? input.thresholds),
    operations: uniq(sem.operations ?? input.operations),
  };
}
function stackShape(input = {}) {
  const stack = input.stackShape || input.stack || {};
  if (!stack || (typeof stack === 'object' && !Object.keys(stack).length)) return null;
  return {
    frameSize: stack.frameSize == null ? null : Number(stack.frameSize),
    saved: uniq(stack.savedRegisters || stack.saved),
    locals: stack.locals == null ? null : Number(stack.locals),
    args: stack.args == null ? null : Number(stack.args),
  };
}

// REG-RECOGNITION-BATCH (wasm-auto-evidence.test.mjs). Component digests
// feed the outer hash, so keep two passes and preserve lexical field order.
// Each transfer is bounded even if a symbol carries an enormous identifier.
function hashTexts(texts, strict) {
  const result = new Array(texts.length);
  for (let base = 0; base < texts.length;) {
    let count = 0, capacity = 0;
    while (base + count < texts.length && count < 8192) {
      const bytes = 8 + 3 * texts[base + count].length;
      if (capacity + bytes > 1024 * 1024) break;
      capacity += bytes;
      count++;
    }
    const ok = count && runAutoBatch('auto_fingerprints', 'hex_auto_fingerprint_texts', capacity,
      (hash, buffer, ptr) => {
        const data = new Uint8Array(buffer, ptr, capacity);
        const words = new Uint32Array(buffer, ptr, count * 2);
        let pos = count * 8;
        for (let i = 0; i < count; ++i) {
          const text = texts[base + i];
          const { read, written } = SHARED_TEXT_ENCODER.encodeInto(text, data.subarray(pos));
          if (read !== text.length) return null;
          words[2 * i] = written;
          pos += written;
        }
        if (hash(ptr, pos, count) !== 0) return null;
        for (let i = 0; i < count; ++i) result[base + i] = fnv64Hex(words[2 * i], words[2 * i + 1]);
        return true;
      });
    if (!ok) {
      if (strict) autoWasmRequired('auto_fingerprints', 'hex_auto_fingerprint_texts');
      if (!count) count = 1;
      for (let i = 0; i < count; ++i) result[base + i] = hashText(texts[base + i]);
    }
    base += count;
  }
  return result;
}

// The automatic symbol index contains no bytes, instructions or CFG.
// Preserve v4's public shape, including independent mutable evidence lists.
// Only encoding scalar inputs and projecting the native digest happen here.
export function symbolHashes(functions) {
  const results=[];
  let start=0;
  while (start<functions.length) {
    const rows=[];
    let capacity=0;
    while (start+rows.length<functions.length && rows.length<4096) {
      const f=functions[start+rows.length];
      const fields=[f.objc?.class ? JSON.stringify(f.objc.class) : '',
        f.swift?.typeDescriptor ? JSON.stringify(f.swift.typeDescriptor) : '',JSON.stringify(f.size)];
      const bytes=12+3*(fields[0].length+fields[1].length+fields[2].length);
      if (rows.length && capacity+bytes>1048576) break;
      if (bytes>4194304) autoWasmRequired('auto_fingerprints','symbol-size');
      rows.push(fields);
      capacity+=bytes;
    }
    const data=new Uint8Array(capacity);
    const header=new Uint32Array(data.buffer,0,3*rows.length);
    let pos=header.byteLength;
    for (const [i,fields] of rows.entries()) {
      for (const [j,text] of fields.entries()) {
        if (!text) continue;
        const {written}=SHARED_TEXT_ENCODER.encodeInto(text,data.subarray(pos));
        header[3*i+j]=written;
        pos+=written;
      }
    }
    requireAutoBatch('auto_fingerprints','hex_auto_symbol_fingerprints',pos,(run,buffer,ptr)=>{
      new Uint8Array(buffer,ptr,pos).set(data.subarray(0,pos));
      if (run(ptr,pos,rows.length)) return null;
      header.set(new Uint32Array(buffer,ptr,header.length));
      return true;
    });
    for (let i=0;i<rows.length;++i) {
      results.push(header[3*i+2]?fnv64Hex(header[3*i],header[3*i+1]):null);
    }
    start+=rows.length;
  }
  return results;
}

export function symbolFingerprints(functions) {
  const hashes = symbolHashes(functions);
  return functions.map((f,i) => projectSymbolFingerprint(f,hashes[i]));
}

export function projectSymbolFingerprint(f, hash) {
  const empty = EMPTY_SORTED;
  return Object.freeze({
    schema:'hex.function-fingerprint',version:FUNCTION_FINGERPRINT_VERSION,
    address:canonicalFingerprintAddress(f.address),name:f.name||null,architecture:'unknown',size:f.size,
    exactBytesHash:null,byteHash:null,normalizedBytesHash:null,normalizedByteHash:null,byteSample:[],
    instructionSequenceHash:null,instructionBagHash:null,normalizedOperandsHash:null,
    normalizedOperandBagHash:null,cfgHash:null,basicBlockHashes:empty,semanticHash:null,irHash:null,
    cfg:{blocks:0,edges:0,exits:0,loops:0,calls:0},
    semantic:{reads:[],writes:[],rmw:[],calls:[],returnOrigin:null,fieldShape:[],controlFlow:null,thresholds:[],operations:[]},
    constants:empty,strings:empty,imports:empty,calls:empty,callees:[],callers:[],fieldAccessShape:empty,
    stackShape:null,runtimeMetadata:empty,
    objc:{class:f.objc?.class||null,selector:null,methodKind:null,selectors:[],ivars:[],protocols:[],categories:[],messageSendProfile:[]},
    swift:{typeDescriptor:f.swift?.typeDescriptor||null,conformances:[],witnessUsage:[],vtableUsage:[],metadataAccessors:[],runtimeCalls:[],metadata:[]},
    relocationNormalization:Object.freeze({confidence:1,masked:0,unknown:0}),
    hash,
  });
}

export function fingerprintFunctions(functions, strict = false) {
  if (strict && getEngineMode() === 'js') autoWasmRequired('auto_fingerprints', 'hex_auto_fingerprint_texts');
  if (getEngineMode() === 'js') return functions.map(fn => fingerprintFunction(fn));
  const result = new Array(functions.length);
  for (let start = 0; start < functions.length; start += 2048) {
    const pending = [], texts = [];
    const end = Math.min(start + 2048, functions.length);
    for (let i = start; i < end; ++i) {
      result[i] = makeFingerprint(functions[i], {}, { pending, texts });
    }
    const components = hashTexts(texts, strict);
    const outer = [];
    for (const entry of pending) {
      const { record, fields } = entry;
      if (entry.objcIndex >= 0) fields.objc = components[entry.objcIndex];
      if (entry.swiftIndex >= 0) fields.swift = components[entry.swiftIndex];
      outer.push(stable({architecture:record.architecture, size:record.size, components:fields}));
    }
    const hashes = hashTexts(outer, strict);
    for (let i = 0; i < pending.length; ++i) {
      pending[i].record.hash = hashes[i];
      Object.freeze(pending[i].record);
    }
  }
  return result;
}

export function fingerprintFunction(fn = {}, options = {}) {
  return makeFingerprint(fn, options, null);
}

function makeFingerprint(fn = {}, options, batch) {
  assertFingerprintCompatible(fn);
  if (fn?.schema === 'hex.function-fingerprint' && fn.version === FUNCTION_FINGERPRINT_VERSION && options.includeSemantic !== false) return fn;
  const bytes = canonicalFingerprintBytes(fn.bytes);
  const architecture = String(fn.architecture || fn.arch || 'unknown').toLowerCase();
  const relocation = normalizeRelocationsDetailed(bytes, fn.relocationOffsets, fn.relocationRanges, architecture, { copyIfUnmodified: false });
  const normalizedBytes = relocation.bytes;
  const instructionInput = Array.isArray(fn.instructions) ? fn.instructions : [];
  const structuredOperandsValid = !hasInvalidStructuredOperands(instructionInput);
  const instructions = structuredOperandsValid ? normalizeInstructionList(instructionInput, fn.normalization) : [];
  const mnemonics = instructions.map((x) => x.mnemonic);
  const operands = instructions.map((x) => `${x.mnemonic} ${x.operands}`.trim());
  const bagOperands = structuredOperandsValid ? normalizeInstructionBag(instructionInput, fn.normalization).map((x) => `${x.mnemonic} ${x.operands}`.trim()) : [];
  const cfg = cfgShape(fn.cfg);
  const blocks = freezeSorted(blockHashes(fn.cfg));
  const semantic = options.includeSemantic === false ? semanticShape({}) : semanticShape(fn);
  const strings = freezeSorted(uniq(fn.strings)), imports = freezeSorted(uniq(fn.imports)), calls = freezeSorted(uniq(fn.calls)), callees = uniq(fn.callees), callers = uniq(fn.callers);
  const constants = freezeSorted(numericUniq(fn.constants)), fields = freezeSorted(uniq([...(fn.fieldAccessShape || []), ...(semantic.fieldShape || [])])), selectors = uniq(fn.objcSelectors ?? fn.selectors), swiftMetadata = uniq(fn.swiftMetadata);
  const runtimeMetadata = freezeSorted(uniq(fn.runtimeMetadata)), stack = stackShape(fn);
  const objc = { class: fn.objcClass || fn.objc?.class || null, selector: fn.objcSelector || fn.objc?.selector || null, methodKind: fn.objcMethodKind || fn.objc?.methodKind || null, selectors: uniq([...(selectors || []), ...(fn.objc?.selectors || [])]), ivars: uniq(fn.objcIvars || fn.objc?.ivars), protocols: uniq(fn.objcProtocols || fn.objc?.protocols), categories: uniq(fn.objcCategories || fn.objc?.categories), messageSendProfile: uniq(fn.objcMessageSendProfile || fn.messageSendProfile || fn.objc?.messageSendProfile) };
  const swift = { typeDescriptor: fn.swiftTypeDescriptor || fn.swift?.typeDescriptor || null, conformances: uniq(fn.swiftConformances || fn.swift?.conformances), witnessUsage: uniq(fn.swiftWitnessUsage || fn.swift?.witnessUsage), vtableUsage: uniq(fn.swiftVtableUsage || fn.swift?.vtableUsage), metadataAccessors: uniq(fn.swiftMetadataAccessors || fn.swift?.metadataAccessors), runtimeCalls: uniq(fn.swiftRuntimeCalls || fn.swift?.runtimeCalls), metadata: uniq([...(swiftMetadata || []), ...(fn.swift?.metadata || [])]) };
  const rawSize = fn.size != null ? Number(fn.size) : NaN;
  const size = Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : Math.max(0, Number(bytes?.length ?? 0));
  const exactBytesHash = bytes?.length ? hashBytes(bytes) : (fn.exactBytesHash || fn.byteHash || null);
  const normalizedBytesHash = normalizedBytes?.length
    ? (relocation.masked.length === 0 ? exactBytesHash : hashBytes(normalizedBytes))
    : (fn.normalizedBytesHash || fn.normalizedByteHash || null);
  const instructionSequenceHash = structuredOperandsValid && mnemonics.length ? nonEmptyHash(mnemonics) : (structuredOperandsValid ? (fn.instructionSequenceHash || null) : null);
  const instructionBagHash = structuredOperandsValid && mnemonics.length ? nonEmptyHash([...mnemonics].sort()) : (structuredOperandsValid ? (fn.instructionBagHash || null) : null);
  const normalizedOperandsHash = structuredOperandsValid && operands.length ? nonEmptyHash(operands) : (structuredOperandsValid ? (fn.normalizedOperandsHash || null) : null);
  const normalizedOperandBagHash = structuredOperandsValid && bagOperands.length ? nonEmptyHash([...bagOperands].sort()) : (structuredOperandsValid ? (fn.normalizedOperandBagHash || null) : null);
  const cfgHash = (cfg.blocks || cfg.edges || cfg.exits || cfg.loops || cfg.calls) ? nonEmptyHash({ cfg, blocks }) : (fn.cfgHash || null);
  const semanticHash = options.includeSemantic === false ? null : (hasEvidence(semantic) ? nonEmptyHash(semantic) : (fn.semanticHash || fn.irHash || null));
  const objcIndex = batch && hasEvidence(objc) ? batch.texts.push(stable(objc)) - 1 : -1;
  const swiftIndex = batch && hasEvidence(swift) ? batch.texts.push(stable(swift)) - 1 : -1;
  const components = {
    normalizedBytesHash, instructionSequenceHash, instructionBagHash, normalizedOperandsHash, normalizedOperandBagHash, cfgHash, semanticHash,
    strings: strings.length ? nonEmptyHash(strings) : null,
    imports: imports.length ? nonEmptyHash(imports) : null,
    calls: calls.length ? nonEmptyHash(calls) : null,
    constants: constants.length ? nonEmptyHash(constants) : null,
    objc: !batch && hasEvidence(objc) ? nonEmptyHash(objc) : null,
    swift: !batch && hasEvidence(swift) ? nonEmptyHash(swift) : null,
  };
  const hasHash = objcIndex !== -1 || swiftIndex !== -1 || Object.values(components).some(Boolean);
  const hash = !batch && hasHash ? nonEmptyHash({ architecture, size, components }) : null;
  const preservedReloc = !bytes?.length && fn?.relocationNormalization && typeof fn.relocationNormalization === 'object'
    ? fn.relocationNormalization
    : null;
  const relocationNormalization = preservedReloc
    ? Object.freeze({
        confidence: typeof preservedReloc.confidence === 'number' && Number.isFinite(preservedReloc.confidence)
          ? Math.max(0, Math.min(1, preservedReloc.confidence))
          : 1,
        masked: Math.max(0, Number(preservedReloc.masked) || 0),
        unknown: Math.max(0, Number(preservedReloc.unknown) || 0),
      })
    : Object.freeze({
        confidence: relocation.unknown.length ? 0.65 : 1,
        masked: relocation.masked.length,
        unknown: relocation.unknown.length,
      });
  const record = {
    schema: 'hex.function-fingerprint', version: FUNCTION_FINGERPRINT_VERSION,
    address: canonicalFingerprintAddress(fn.address), name: fn.name || null, architecture, size,
    exactBytesHash, byteHash: exactBytesHash, normalizedBytesHash, normalizedByteHash: normalizedBytesHash,
    byteSample: normalizedBytes ? stratifiedByteSample(normalizedBytes) : Array.from(fn.byteSample || []),
    instructionSequenceHash, instructionBagHash, normalizedOperandsHash, normalizedOperandBagHash, cfgHash, basicBlockHashes: blocks, semanticHash, irHash: semanticHash,
    cfg, semantic, constants, strings, imports, calls, callees, callers, fieldAccessShape: fields, stackShape: stack,
    runtimeMetadata, objc, swift, relocationNormalization,
    hash,
  };
  if (batch && hasHash) {
    batch.pending.push({ record, fields:components, objcIndex, swiftIndex });
    return record;
  }
  return Object.freeze(record);
}

export function fingerprintFunctionFast(fn = {}) {
  assertFingerprintCompatible(fn);
  if (fn?.schema === 'hex.function-fingerprint-fast' && fn.version === FUNCTION_FINGERPRINT_VERSION) return fn;
  const source = fn?.schema === 'hex.function-fingerprint' ? fingerprintFunction(fn) : null;
  if (source) {
    return Object.freeze({ schema:'hex.function-fingerprint-fast', version:FUNCTION_FINGERPRINT_VERSION, address:source.address, name:source.name, architecture:source.architecture, size:source.size,
      exactBytesHash:source.exactBytesHash, byteHash:source.byteHash, normalizedBytesHash:source.normalizedBytesHash, normalizedByteHash:source.normalizedByteHash,
      instructionSequenceHash:source.instructionSequenceHash, instructionBagHash:source.instructionBagHash, normalizedOperandsHash:source.normalizedOperandsHash, normalizedOperandBagHash:source.normalizedOperandBagHash,
      cfgHash:source.cfgHash, cfg:source.cfg, strings:(source.strings||[]).slice(0,4), imports:(source.imports||[]).slice(0,4), semanticHash:source.semanticHash || null,
      relocationNormalization:source.relocationNormalization,
      objc:{ selector:source.objc?.selector || null }, swift:{ typeDescriptor:source.swift?.typeDescriptor || null } });
  }
  const bytes = canonicalFingerprintBytes(fn.bytes);
  const architecture = String(fn.architecture || fn.arch || 'unknown').toLowerCase();
  const relocation = normalizeRelocationsDetailed(bytes, fn.relocationOffsets, fn.relocationRanges, architecture, { copyIfUnmodified: false });
  const normalizedBytes = relocation.bytes;
  const instructionInput = Array.isArray(fn.instructions) ? fn.instructions : [];
  const structuredOperandsValid = !hasInvalidStructuredOperands(instructionInput);
  const instructions = structuredOperandsValid ? normalizeInstructionList(instructionInput, fn.normalization) : [];
  const mnemonics = instructions.map((x) => x.mnemonic), operands = instructions.map((x) => `${x.mnemonic} ${x.operands}`.trim());
  const bagOperands = structuredOperandsValid ? normalizeInstructionBag(instructionInput, fn.normalization).map((x) => `${x.mnemonic} ${x.operands}`.trim()) : [];
  const cfg = cfgShape(fn.cfg), blocks = blockHashes(fn.cfg);
  const rawSize = fn.size != null ? Number(fn.size) : NaN;
  const size = Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : Math.max(0, Number(bytes?.length ?? 0));
  const exactBytesHash = bytes?.length ? hashBytes(bytes) : (fn.exactBytesHash || fn.byteHash || null);
  const normalizedBytesHash = normalizedBytes?.length
    ? (relocation.masked.length === 0 ? exactBytesHash : hashBytes(normalizedBytes))
    : (fn.normalizedBytesHash || fn.normalizedByteHash || null);
  const instructionSequenceHash = structuredOperandsValid && mnemonics.length ? nonEmptyHash(mnemonics) : (structuredOperandsValid ? (fn.instructionSequenceHash || null) : null);
  const instructionBagHash = structuredOperandsValid && mnemonics.length ? nonEmptyHash([...mnemonics].sort()) : (structuredOperandsValid ? (fn.instructionBagHash || null) : null);
  const normalizedOperandsHash = structuredOperandsValid && operands.length ? nonEmptyHash(operands) : (structuredOperandsValid ? (fn.normalizedOperandsHash || null) : null);
  const normalizedOperandBagHash = structuredOperandsValid && bagOperands.length ? nonEmptyHash([...bagOperands].sort()) : (structuredOperandsValid ? (fn.normalizedOperandBagHash || null) : null);
  const cfgHash = (cfg.blocks || cfg.edges || cfg.exits || cfg.loops || cfg.calls) ? nonEmptyHash({cfg,blocks}) : (fn.cfgHash || null);
  return Object.freeze({ schema:'hex.function-fingerprint-fast', version:FUNCTION_FINGERPRINT_VERSION,
    address:canonicalFingerprintAddress(fn.address), name:fn.name||null, architecture, size, exactBytesHash, byteHash:exactBytesHash, normalizedBytesHash, normalizedByteHash:normalizedBytesHash,
    instructionSequenceHash, instructionBagHash, normalizedOperandsHash, normalizedOperandBagHash, cfgHash, cfg,
    strings:uniq(fn.strings).slice(0,4), imports:uniq(fn.imports).slice(0,4), semanticHash:null,
    relocationNormalization:(!bytes?.length && fn?.relocationNormalization && typeof fn.relocationNormalization === 'object'
      ? Object.freeze({
          confidence: typeof fn.relocationNormalization.confidence === 'number' && Number.isFinite(fn.relocationNormalization.confidence)
            ? Math.max(0, Math.min(1, fn.relocationNormalization.confidence))
            : 1,
          masked: Math.max(0, Number(fn.relocationNormalization.masked) || 0),
          unknown: Math.max(0, Number(fn.relocationNormalization.unknown) || 0),
        })
      : Object.freeze({ confidence:relocation.unknown.length ? 0.65 : 1, masked:relocation.masked.length, unknown:relocation.unknown.length })),
    objc:{selector:fn.objcSelector||fn.objc?.selector||null}, swift:{typeDescriptor:fn.swiftTypeDescriptor||fn.swift?.typeDescriptor||null} });
}

function jaccardSorted(a, b) {
  let i = 0, j = 0, sizeA = 0, sizeB = 0, hit = 0;
  const na = a.length, nb = b.length;
  while (i < na && j < nb) {
    const va = a[i], vb = b[j];
    if (va === vb) {
      hit += 1; sizeA += 1; sizeB += 1;
      do { i += 1; } while (i < na && a[i] === va);
      do { j += 1; } while (j < nb && b[j] === vb);
    } else if (va < vb) {
      sizeA += 1;
      do { i += 1; } while (i < na && a[i] === va);
    } else {
      sizeB += 1;
      do { j += 1; } while (j < nb && b[j] === vb);
    }
  }
  while (i < na) {
    const va = a[i]; sizeA += 1;
    do { i += 1; } while (i < na && a[i] === va);
  }
  while (j < nb) {
    const vb = b[j]; sizeB += 1;
    do { j += 1; } while (j < nb && b[j] === vb);
  }
  return hit / (sizeA + sizeB - hit || 1);
}
function jaccard(a, b) {
  if (!a?.length || !b?.length) return null;
  if (SORTED_FROZEN_ARRAYS.has(a) && SORTED_FROZEN_ARRAYS.has(b)) return jaccardSorted(a, b);
  const A = new Set(a), B = new Set(b); let hit = 0;
  for (const x of A) if (B.has(x)) hit++;
  return hit / (A.size + B.size - hit || 1);
}
function ratio(a, b) {
  a = Number(a || 0); b = Number(b || 0);
  if (!(a > 0) || !(b > 0)) return null;
  return Math.min(a, b) / Math.max(a, b);
}
function byteSampleSimilarity(a, b) {
  if (!a?.length || !b?.length) return null;
  const n = Math.max(a.length, b.length); let same = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] === b[i]) same++;
  return same / n;
}
function cfgSimilarity(a, b) {
  const keys = ['blocks', 'edges', 'exits', 'loops', 'calls'];
  const scores = keys.map((k) => ratio(a?.[k], b?.[k])).filter((x) => x != null);
  return scores.length ? scores.reduce((s, x) => s + x, 0) / scores.length : null;
}
function profileBag(profile = {}) {
  if (!profile) return null;
  let out = null;
  for (const key in profile) {
    if (!Object.hasOwn(profile, key)) continue;
    const value = profile[key];
    if (Array.isArray(value)) {
      if (!value.length) continue;
      if (out === null) out = [];
      for (let i = 0; i < value.length; i += 1) out.push(`${key}:${value[i]}`);
    } else if (value != null) {
      const s = String(value);
      if (!s.length) continue;
      if (out === null) out = [];
      out.push(`${key}:${s}`);
    }
  }
  if (out === null) return null;
  out.sort();
  return out;
}
function add(evidence, signal, value, weight, group, exact = false) {
  if (value == null || Number.isNaN(value)) return;
  evidence.push({ signal, value: Math.max(0, Math.min(1, value)), weight, group, exact });
}

export function compareFingerprints(left, right) {
  const a = fingerprintFunction(left), b = fingerprintFunction(right);
  if (a.architecture !== 'unknown' && b.architecture !== 'unknown' && a.architecture !== b.architecture) {
    return { confidence: 0, identity: 'unrelated', reasons: ['architecture-mismatch'], evidence: [{ signal: 'architecture-mismatch', value: 0, weight: 1, group: 'hard' }] };
  }
  if (a.exactBytesHash && b.exactBytesHash && Number.isFinite(a.size) && a.size > 0 && a.size === b.size && a.exactBytesHash === b.exactBytesHash) {
    return { confidence: 1, identity: 'exact', reasons: ['exact-bytes'], evidence: [{ signal: 'exact-bytes', value: 1, weight: 1, group: 'bytes', exact: true }] };
  }
  const evidence = [];
  const relocationConfidence = Math.min(a.relocationNormalization?.confidence ?? 1, b.relocationNormalization?.confidence ?? 1);
  const normalizedExact = !!a.normalizedBytesHash && a.normalizedBytesHash === b.normalizedBytesHash && Number.isFinite(a.size) && a.size > 0 && a.size === b.size;
  add(evidence, 'normalized-bytes', normalizedExact ? relocationConfidence : null, 0.46, 'bytes', normalizedExact && relocationConfidence === 1);
  if (!normalizedExact) add(evidence, 'byte-similarity', byteSampleSimilarity(a.byteSample, b.byteSample), 0.16, 'byte-sample');
  add(evidence, 'instruction-sequence', a.instructionSequenceHash && b.instructionSequenceHash ? (a.instructionSequenceHash === b.instructionSequenceHash ? 1 : 0) : null, 0.24, 'instruction');
  add(evidence, 'instruction-bag', a.instructionBagHash && b.instructionBagHash ? (a.instructionBagHash === b.instructionBagHash ? 1 : 0) : null, 0.10, 'instruction');
  add(evidence, 'normalized-operands', a.normalizedOperandsHash && b.normalizedOperandsHash ? (a.normalizedOperandsHash === b.normalizedOperandsHash ? 1 : 0) : null, 0.12, 'instruction');
  add(evidence, 'normalized-operand-bag', a.normalizedOperandBagHash && b.normalizedOperandBagHash ? (a.normalizedOperandBagHash === b.normalizedOperandBagHash ? 1 : 0) : null, 0.08, 'instruction');
  add(evidence, 'semantic-ir', a.semanticHash && b.semanticHash ? (a.semanticHash === b.semanticHash ? 1 : 0) : null, 0.38, 'semantic', a.semanticHash === b.semanticHash);
  add(evidence, 'cfg-shape', cfgSimilarity(a.cfg, b.cfg), 0.12, 'cfg');
  add(evidence, 'basic-blocks', jaccard(a.basicBlockHashes, b.basicBlockHashes), 0.08, 'cfg');
  add(evidence, 'strings', jaccard(a.strings, b.strings), 0.06, 'context');
  add(evidence, 'imports', jaccard(a.imports, b.imports), 0.06, 'context');
  add(evidence, 'calls', jaccard(a.calls, b.calls), 0.05, 'context');
  add(evidence, 'constants', jaccard(a.constants, b.constants), 0.05, 'context');
  add(evidence, 'field-shape', jaccard(a.fieldAccessShape, b.fieldAccessShape), 0.06, 'semantic-context');
  add(evidence, 'objc-profile', jaccard(profileBag(a.objc), profileBag(b.objc)), 0.08, 'runtime');
  add(evidence, 'swift-profile', jaccard(profileBag(a.swift), profileBag(b.swift)), 0.08, 'runtime');
  add(evidence, 'runtime-metadata', jaccard(a.runtimeMetadata, b.runtimeMetadata), 0.06, 'runtime');
  add(evidence, 'size', ratio(a.size, b.size), 0.04, 'shape');

  // Aggregate by group in first-seen order without intermediate Map/Array/closure churn.
  const groupNames = [];
  const groupMaxW = [];
  const groupSumW = [];
  const groupSumVW = [];
  let strongMask = 0;
  let semanticExact = false;
  let instructionExact = false;
  let normalizedOperandsExact = false;
  for (let i = 0; i < evidence.length; i += 1) {
    const e = evidence[i];
    const g = e.group;
    let gi = -1;
    for (let k = 0; k < groupNames.length; k += 1) {
      if (groupNames[k] === g) { gi = k; break; }
    }
    if (gi < 0) {
      groupNames.push(g);
      groupMaxW.push(e.weight);
      groupSumW.push(e.weight);
      groupSumVW.push(e.value * e.weight);
    } else {
      if (e.weight > groupMaxW[gi]) groupMaxW[gi] = e.weight;
      groupSumW[gi] += e.weight;
      groupSumVW[gi] += e.value * e.weight;
    }
    if (e.value >= 0.9) {
      if (g === 'bytes') strongMask |= 1;
      else if (g === 'instruction') strongMask |= 2;
      else if (g === 'semantic') strongMask |= 4;
      else if (g === 'cfg') strongMask |= 8;
    }
    if (e.value === 1) {
      if (e.signal === 'semantic-ir') semanticExact = true;
      else if (e.signal === 'instruction-sequence') instructionExact = true;
      else if (e.signal === 'normalized-operands') normalizedOperandsExact = true;
    }
  }
  let weighted = 0, total = 0;
  for (let k = 0; k < groupNames.length; k += 1) {
    const groupWeight = groupMaxW[k];
    const signalWeight = groupSumW[k];
    const groupValue = signalWeight ? groupSumVW[k] / signalWeight : 0;
    weighted += groupValue * groupWeight;
    total += groupWeight;
  }
  let confidence = total ? weighted / total : 0;
  const strongPositiveCount = (strongMask & 1) + ((strongMask >> 1) & 1) + ((strongMask >> 2) & 1) + ((strongMask >> 3) & 1);
  if (strongPositiveCount === 0) confidence = Math.min(confidence, 0.59);
  if (normalizedExact && relocationConfidence === 1) confidence = Math.max(confidence, 0.985);
  if (semanticExact && strongPositiveCount >= 2) confidence = Math.max(confidence, 0.9);
  if (instructionExact && normalizedOperandsExact && strongPositiveCount >= 2) confidence = Math.max(confidence, 0.86);
  if (!normalizedExact && strongPositiveCount < 2) confidence = Math.min(confidence, 0.77);
  if (relocationConfidence < 1 && strongPositiveCount < 2) confidence = Math.min(confidence, 0.7);
  confidence = Math.max(0, Math.min(1, confidence));

  let identity = 'unrelated';
  if (normalizedExact && relocationConfidence === 1) identity = 'normalized-identical';
  else if (semanticExact && strongPositiveCount >= 2 && confidence >= 0.88) identity = 'semantic-equivalent';
  else if (confidence >= 0.78 && strongPositiveCount >= 2) identity = 'probable-same';
  else if (confidence >= 0.55) identity = 'similar';
  const reasons = evidence.filter((e) => e.value >= 0.75).sort((x, y) => y.weight * y.value - x.weight * x.value).map((e) => e.signal);
  return { confidence, identity, reasons, evidence };
}

export function coarseTokens(fp) {
  assertFingerprintCompatible(fp);
  if (!fp?.schema || Number(fp.version || 0) < FUNCTION_FINGERPRINT_VERSION) fp = fingerprintFunctionFast(fp);
  const out = [];
  if (fp.normalizedBytesHash) out.push('nb:' + fp.normalizedBytesHash);
  if (fp.semanticHash) out.push('sem:' + fp.semanticHash);
  if (fp.instructionSequenceHash) out.push('ins:' + fp.instructionSequenceHash);
  if (fp.instructionBagHash) out.push('ib:' + fp.instructionBagHash);
  if (fp.normalizedOperandsHash) out.push('ops:' + fp.normalizedOperandsHash);
  if (fp.normalizedOperandBagHash) out.push('ob:' + fp.normalizedOperandBagHash);
  if (fp.cfgHash) out.push('cfg:' + fp.cfgHash);
  if (fp.objc?.selector) out.push('objc:' + fp.objc.selector);
  for (const x of (fp.strings || []).slice(0, 2)) out.push('str:' + x);
  for (const x of (fp.imports || []).slice(0, 2)) out.push('imp:' + x);
  if (fp.swift?.typeDescriptor) out.push('swift:' + fp.swift.typeDescriptor);
  if (fp.size > 0) out.push('sz:' + Math.floor(Math.log2(Math.max(1, fp.size))));
  return out;
}
