import { ARTIFACT_NOT_APPLICABLE_VERSION, createArtifactDescriptor, createArtifactStore } from '../core/artifacts/index.js';
import { assertWorldScope } from '../core/identity/world.js';
import { createEntityId, createSliceId } from '../core/identity/index.js';
import { AnalysisScheduler } from '../core/scheduler/index.js';
import { BudgetExceededError } from '../core/budgets/index.js';
import { createSchedulerBudget } from '../core/budgets/scheduler-budget.js';

export const ANALYSIS_ORCHESTRATION_ROUTE = Object.freeze({
  CURRENT: 'current',
  ARTIFACT: 'artifact',
});

export const WORKER_CACHE_MIGRATION_VERSION = 'hex-worker-cache-migration-v1';
const LEGACY_WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION = 'hex-worker-analysis-payload-v1';
export const WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION = 'hex-worker-analysis-payload-v2';

// #8738: byte-domain payload fields at or above this size are kept as raw
// Uint8Array views in the in-memory envelope instead of being eagerly boxed
// into per-element JS arrays. encodeArtifactPayload (js/core/artifacts/
// contracts.js) streams the identical canonical decimal text from the view, so
// the stored bytes, payload checksum, and artifact identity are unchanged.
const STREAMED_VIEW_MIN_BYTES = 64 * 1024;
// Requests whose encoded payload carries at least this many raw view bytes get
// their post-produce encoding/persistence materialization charged against the
// scheduler's residentBytes budget, so an oversized result returns a bounded
// BudgetExceededError before the allocations instead of a V8 heap abort.
const PAYLOAD_CHARGE_MIN_VIEW_BYTES = 1024 * 1024;
const PAYLOAD_TEXT_ENCODER = new TextEncoder();
const PAYLOAD_TEXT_DECODER = new TextDecoder('utf-8', { fatal:true });
const COMPACT_ARRAY_MIN_LENGTH = 1024;
const INTERNED_PROVENANCE_MAX_UNIQUE = 4096;
const WORKER_ANALYSIS_CHUNK_MANIFEST_CODEC = 'hex-worker-analysis-chunk-manifest-v1';
const SINGLE_ARTIFACT_MAX_RAW_BYTES = 10 * 1024 * 1024;
const CHUNK_TARGET_RAW_BYTES = 3 * 1024 * 1024;
const ARRAY_SLOT_RESIDENT_BYTES = 8;

function bytePayloadField(buffer, byteOffset, byteLength) {
  const bytes = new Uint8Array(buffer, byteOffset, byteLength);
  return bytes.byteLength >= STREAMED_VIEW_MIN_BYTES ? bytes : Array.from(bytes);
}
export const CURRENT_WORKER_ANALYSIS_PRODUCER_ID = 'hex-current-worker-analysis';

const CANONICAL_BINARY_ID = /^bin_sha256_[0-9a-f]{64}$/i;
const CANONICAL_SLICE_ID = /^slice_[0-9a-f]{32}$/i;
const CANONICAL_ENTITY_ID = /^entity_[0-9a-f]{32}$/i;
const TYPED_ARRAYS = new Map([
  ['Int8Array', globalThis.Int8Array],
  ['Uint8Array', globalThis.Uint8Array],
  ['Uint8ClampedArray', globalThis.Uint8ClampedArray],
  ['Int16Array', globalThis.Int16Array],
  ['Uint16Array', globalThis.Uint16Array],
  ['Int32Array', globalThis.Int32Array],
  ['Uint32Array', globalThis.Uint32Array],
  ['Float32Array', globalThis.Float32Array],
  ['Float64Array', globalThis.Float64Array],
  ['BigInt64Array', globalThis.BigInt64Array],
  ['BigUint64Array', globalThis.BigUint64Array],
].filter(([, ctor]) => typeof ctor === 'function'));
const TYPED_ARRAY_PROTO = typeof globalThis.Uint8Array === 'function'
  ? Object.getPrototypeOf(globalThis.Uint8Array.prototype)
  : null;
const TYPED_ARRAY_BUFFER_GETTER = TYPED_ARRAY_PROTO
  ? Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'buffer')?.get
  : null;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = TYPED_ARRAY_PROTO
  ? Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'byteOffset')?.get
  : null;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = TYPED_ARRAY_PROTO
  ? Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, 'byteLength')?.get
  : null;
const DATA_VIEW_BUFFER_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get;
const DATA_VIEW_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')?.get;
const DATA_VIEW_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get;

function required(value, code) {
  if (typeof value !== 'string') throw new TypeError(code);
  const text = value.trim();
  if (!text) throw new TypeError(code);
  return text;
}

function abortError(signal) {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError');
}

export function requireCanonicalBinaryId(value) {
  const binaryId = required(value, 'analysis-artifact-canonical-binary-id-required');
  if (!CANONICAL_BINARY_ID.test(binaryId)) throw new TypeError('analysis-artifact-canonical-binary-id-invalid');
  return binaryId.toLowerCase();
}

export function normalizeAnalysisRoute(route) {
  if (typeof route !== 'string') {
    throw new TypeError(`analysis-orchestration-route-invalid:${route == null ? '<empty>' : '<non-string>'}`);
  }
  const value = route.trim();
  if (value === ANALYSIS_ORCHESTRATION_ROUTE.CURRENT || value === ANALYSIS_ORCHESTRATION_ROUTE.ARTIFACT) return value;
  throw new TypeError(`analysis-orchestration-route-invalid:${value || '<empty>'}`);
}

function invalidPayloadNode() {
  throw new TypeError('analysis-artifact-payload-node-invalid');
}

function exactPayloadKeys(value, expected) {
  let keys;
  try { keys = Reflect.ownKeys(value); }
  catch { invalidPayloadNode(); }
  if (keys.length !== expected.length || expected.some((key) => !keys.includes(key))) invalidPayloadNode();
}

// Sparse arrays have no JSON-stable representation in this codec. Keep the
// pre-existing direct in-memory round-trip contract, but never treat an
// unbranded (for example, JSON-reloaded) sparse wire array as canonical.
const IN_MEMORY_SPARSE_ARRAYS = new WeakSet();

function wireArray(value, { dense = true } = {}) {
  if (!Array.isArray(value)) invalidPayloadNode();
  let keys;
  try { keys = Reflect.ownKeys(value); }
  catch { invalidPayloadNode(); }
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(key)) invalidPayloadNode();
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index >= value.length || String(index) !== key) invalidPayloadNode();
  }
  if (dense) {
    for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i)) invalidPayloadNode();
  }
  return value;
}

const CANONICAL_BIGINT = /^(?:0|[1-9][0-9]*|-[1-9][0-9]*)$/;
function canonicalBigInt(value) {
  if (typeof value !== 'string' || !CANONICAL_BIGINT.test(value)) invalidPayloadNode();
  return BigInt(value);
}

function canonicalByteArray(value) {
  if (!Array.isArray(value)) invalidPayloadNode();
  const len = value.length;
  if (len <= 4096) {
    const entries = wireArray(value);
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      const entry = entries[i];
      if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0 || entry > 255) invalidPayloadNode();
      out[i] = entry;
    }
    return out;
  }
  if (Object.getOwnPropertySymbols(value).length !== 0) invalidPayloadNode();
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    if (!Object.hasOwn(value, i)) invalidPayloadNode();
    const entry = value[i];
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0 || entry > 255) invalidPayloadNode();
    out[i] = entry;
  }
  return out;
}

function canonicalBytes(value) {
  if (ArrayBuffer.isView(value)) {
    // #8738: large byte-domain fields may arrive as raw Uint8Array/DataView
    // views straight from the encoder. Consumers derive `.buffer` (array-buffer)
    // or `new DataView(bytes.buffer)` (data-view) from the result, so a partial
    // view must collapse to a dedicated exact-extent copy.
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return bytes.slice();
  }
  return canonicalByteArray(value);
}

function canonicalBytesView(value) {
  if (ArrayBuffer.isView(value)) {
    return value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return canonicalByteArray(value);
}

function tryEncodePackedStrings(input, i) {
  const n = input.length;
  let estBytes = 0;
  for (let k = 0; k < n; k += 1) {
    const entry = input[k];
    if (typeof entry !== 'string') return null;
    estBytes += entry.length;
  }
  let data = new Uint8Array(Math.max(estBytes + 64, 64));
  const offsetBuf = new ArrayBuffer((n + 1) * 4);
  const offsetView = new DataView(offsetBuf);
  let pos = 0;
  for (let k = 0; k < n; k += 1) {
    const entry = input[k];
    offsetView.setUint32(k * 4, pos, true);
    const maxNeeded = entry.length * 3 + 4;
    if (pos + maxNeeded > data.byteLength) {
      let nextCap = data.byteLength * 2;
      while (nextCap < pos + maxNeeded) nextCap *= 2;
      if (nextCap > 0xffffffff) return null;
      const grown = new Uint8Array(nextCap);
      grown.set(data.subarray(0, pos));
      data = grown;
    }
    if (entry.length > 0) {
      const { read, written } = PAYLOAD_TEXT_ENCODER.encodeInto(entry, data.subarray(pos));
      if (read !== entry.length) return null;
      pos += written;
      if (pos > 0xffffffff) return null;
    }
  }
  offsetView.setUint32(n * 4, pos, true);
  return {
    t:'packed-strings',
    i,
    n,
    d:bytePayloadField(data.buffer, 0, pos),
    o:bytePayloadField(offsetBuf, 0, offsetBuf.byteLength),
  };
}

function provenanceEntryKey(entry, active, references) {
  if (entry === null) return 'N';
  if (typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (active.has(entry) || references.has(entry)) return null;
  const proto = Object.getPrototypeOf(entry);
  if (proto !== Object.prototype && proto !== null) return null;
  let ownKeys;
  try { ownKeys = Reflect.ownKeys(entry); }
  catch { return null; }
  if (ownKeys.length > 16) return null;
  const stringKeys = [];
  for (let k = 0; k < ownKeys.length; k += 1) {
    const key = ownKeys[k];
    if (typeof key !== 'string') return null;
    const desc = Object.getOwnPropertyDescriptor(entry, key);
    if (!desc || !desc.enumerable || !('value' in desc)) return null;
    const val = desc.value;
    const valType = typeof val;
    if (val !== null && valType !== 'undefined' && valType !== 'boolean' && valType !== 'string'
      && !(valType === 'number' && Number.isFinite(val) && !Object.is(val, -0))) {
      return null;
    }
    stringKeys.push(key);
  }
  stringKeys.sort();
  let keyText = proto === null ? '0:' : '1:';
  for (let k = 0; k < stringKeys.length; k += 1) {
    const prop = stringKeys[k];
    const val = entry[prop];
    const valTag = val === null ? 'null' : typeof val === 'undefined' ? 'undef' : `${typeof val}:${JSON.stringify(val)}`;
    keyText += `${JSON.stringify(prop)}=${valTag};`;
  }
  return keyText;
}

function tryEncodeInternedProvenance(input, i, active, references, encode) {
  const n = input.length;
  const keyToIndex = new Map();
  const uniqueValues = [];
  const rawIndices = new Uint16Array(n);
  for (let k = 0; k < n; k += 1) {
    const key = provenanceEntryKey(input[k], active, references);
    if (key === null) return null;
    let idx = keyToIndex.get(key);
    if (idx === undefined) {
      idx = uniqueValues.length;
      if (idx >= INTERNED_PROVENANCE_MAX_UNIQUE || (idx + 1) * 4 > n) return null;
      keyToIndex.set(key, idx);
      uniqueValues.push(input[k]);
    }
    rawIndices[k] = idx;
  }
  if (uniqueValues.length === 0) return null;
  // Clone template objects before encoding so interning never mutates/pollutes the shared `references` map.
  const encodedTable = uniqueValues.map((entry) => {
    if (entry === null) return encode(null);
    const clone = Object.getPrototypeOf(entry) === null
      ? Object.assign(Object.create(null), entry)
      : { ...entry };
    return encode(clone);
  });
  const width = uniqueValues.length <= 256 ? 1 : 2;
  const indexBuf = new ArrayBuffer(n * width);
  if (width === 1) {
    const bytes = new Uint8Array(indexBuf);
    for (let k = 0; k < n; k += 1) bytes[k] = rawIndices[k];
  } else {
    const dv = new DataView(indexBuf);
    for (let k = 0; k < n; k += 1) dv.setUint16(k * 2, rawIndices[k], true);
  }
  return {
    t:'interned-provenance',
    i,
    n,
    w:width,
    p:encodedTable,
    x:bytePayloadField(indexBuf, 0, indexBuf.byteLength),
  };
}

const INTEGER_TYPED_ARRAY_RANGES = new Map([
  ['Int8Array', [-128, 127]],
  ['Uint8Array', [0, 255]],
  ['Uint8ClampedArray', [0, 255]],
  ['Int16Array', [-32768, 32767]],
  ['Uint16Array', [0, 65535]],
  ['Int32Array', [-2147483648, 2147483647]],
  ['Uint32Array', [0, 4294967295]],
]);

function encodeFloatTypedArrayValue(value) {
  if (Number.isNaN(value)) return 'nan';
  if (value === Infinity) return 'infinity';
  if (value === -Infinity) return '-infinity';
  if (Object.is(value, -0)) return '-0';
  return value;
}

function canonicalFloatTypedArrayValue(value) {
  if (typeof value === 'string') {
    if (value === 'nan') return NaN;
    if (value === 'infinity') return Infinity;
    if (value === '-infinity') return -Infinity;
    if (value === '-0') return -0;
    invalidPayloadNode();
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) invalidPayloadNode();
  return value;
}

function canonicalTypedArrayValues(name, value) {
  if (ArrayBuffer.isView(value)) {
    // #8738: the encoder keeps only byte-domain root views unboxed; every other
    // element domain (signed, float, bigint) arrives as the canonical value list.
    if (name !== 'Uint8Array' && name !== 'Uint8ClampedArray') invalidPayloadNode();
    return value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  const entries = wireArray(value);
  const integerRange = INTEGER_TYPED_ARRAY_RANGES.get(name);
  if (integerRange) {
    const [min, max] = integerRange;
    for (const entry of entries) {
      if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < min || entry > max) invalidPayloadNode();
    }
    return entries;
  }
  if (name === 'Float32Array') {
    return entries.map((entry) => {
      const parsed = canonicalFloatTypedArrayValue(entry);
      const canonical = new Float32Array([parsed])[0];
      if (!(Number.isNaN(parsed) && Number.isNaN(canonical)) && !Object.is(parsed, canonical)) invalidPayloadNode();
      return parsed;
    });
  }
  if (name === 'Float64Array') return entries.map(canonicalFloatTypedArrayValue);
  if (name === 'BigInt64Array' || name === 'BigUint64Array') {
    const min = name === 'BigInt64Array' ? -(1n << 63n) : 0n;
    const max = name === 'BigInt64Array' ? (1n << 63n) - 1n : (1n << 64n) - 1n;
    return entries.map((entry) => {
      const parsed = canonicalBigInt(entry);
      if (parsed < min || parsed > max) invalidPayloadNode();
      return parsed;
    });
  }
  invalidPayloadNode();
}

function canonicalReferenceId(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) invalidPayloadNode();
  return value;
}

function canonicalNonNegativeSafeInteger(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) invalidPayloadNode();
  return value;
}

function isWorkerPayloadBuffer(value) {
  return value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer);
}

function workerPayloadBufferLength(value) {
  let length;
  try { length = value.byteLength; }
  catch { invalidPayloadNode(); }
  if (!Number.isSafeInteger(length) || length < 0) invalidPayloadNode();
  return length;
}

/**
 * Lossless transport codec for existing worker results. ArtifactStore v1 uses
 * canonical JSON, while current workers legitimately return BigInt and typed
 * arrays. The codec preserves those public result types without changing the
 * semantic producer or inventing another artifact identity.
 */
export function encodeWorkerAnalysisPayload(value, { rejectSparseArrays = false } = {}) {
  const active = new WeakSet();
  const references = new WeakMap();
  let nextReferenceId = 0;
  const encode = (input, options = null) => {
    const root = options?.root === true;
    if (input === null) return { t:'null' };
    if (input === undefined) return { t:'undefined' };
    const type = typeof input;
    if (type === 'string') return { t:'string', v:input };
    if (type === 'boolean') return { t:'boolean', v:input };
    if (type === 'bigint') return { t:'bigint', v:input.toString() };
    if (type === 'number') {
      if (Number.isNaN(input)) return { t:'number', v:'nan' };
      if (input === Infinity) return { t:'number', v:'infinity' };
      if (input === -Infinity) return { t:'number', v:'-infinity' };
      if (Object.is(input, -0)) return { t:'number', v:'-0' };
      return { t:'number', v:input };
    }
    if (type !== 'object') throw new TypeError(`analysis-artifact-payload-type-unsupported:${type}`);
    if (active.has(input)) throw new TypeError('analysis-artifact-payload-cyclic');
    if (references.has(input)) return { t:'ref', i:references.get(input) };

    let dataViewBuffer = null;
    try { dataViewBuffer = DATA_VIEW_BUFFER_GETTER?.call(input) ?? null; }
    catch { /* not a DataView; typed-array detection follows */ }
    const typedArray = !dataViewBuffer && ArrayBuffer.isView(input);
    if (dataViewBuffer || typedArray) {
      let buffer;
      let byteOffset;
      let byteLength;
      try {
        buffer = dataViewBuffer || TYPED_ARRAY_BUFFER_GETTER.call(input);
        byteOffset = (dataViewBuffer ? DATA_VIEW_BYTE_OFFSET_GETTER : TYPED_ARRAY_BYTE_OFFSET_GETTER).call(input);
        byteLength = (dataViewBuffer ? DATA_VIEW_BYTE_LENGTH_GETTER : TYPED_ARRAY_BYTE_LENGTH_GETTER).call(input);
      } catch {
        throw new TypeError('analysis-artifact-payload-view-invalid');
      }
      if (root) {
        const i = nextReferenceId++;
        references.set(input, i);
        active.add(input);
        try {
          if (dataViewBuffer) return { t:'data-view', i, v:bytePayloadField(buffer, byteOffset, byteLength) };
          const name = input.constructor?.name;
          const ctor = TYPED_ARRAYS.get(name);
          if (!ctor) throw new TypeError(`analysis-artifact-typed-array-unsupported:${String(name)}`);
          const bigint = name === 'BigInt64Array' || name === 'BigUint64Array';
          const float = name === 'Float32Array' || name === 'Float64Array';
          if (!bigint && !float && (name === 'Uint8Array' || name === 'Uint8ClampedArray')) {
            return { t:'typed-array', i, c:name, v:bytePayloadField(buffer, byteOffset, byteLength) };
          }
          return { t:'typed-array', i, c:name, v:Array.from(input, (entry) => bigint ? entry.toString() : float ? encodeFloatTypedArrayValue(entry) : entry) };
        } finally {
          active.delete(input);
        }
      }
      const backing = encode(buffer);
      const i = nextReferenceId++;
      references.set(input, i);
      active.add(input);
      try {
        if (dataViewBuffer) return { t:'data-view', i, b:backing, o:byteOffset, l:byteLength };
        const name = input.constructor?.name;
        const ctor = TYPED_ARRAYS.get(name);
        const bytesPerElement = ctor?.BYTES_PER_ELEMENT;
        if (!ctor || !Number.isSafeInteger(bytesPerElement) || bytesPerElement <= 0 || byteLength % bytesPerElement !== 0) {
          throw new TypeError(`analysis-artifact-typed-array-unsupported:${String(name)}`);
        }
        return {
          t:'typed-array',
          i,
          c:name,
          b:backing,
          o:byteOffset,
          l:byteLength / bytesPerElement,
        };
      } finally {
        active.delete(input);
      }
    }

    const i = nextReferenceId++;
    references.set(input, i);
    active.add(input);
    try {
      if (input instanceof Date) return { t:'date', i, v:input.toISOString() };
      if (input instanceof ArrayBuffer) return { t:'array-buffer', i, v:bytePayloadField(input, 0, input.byteLength) };
      if (typeof SharedArrayBuffer === 'function' && input instanceof SharedArrayBuffer) {
        return { t:'shared-array-buffer', i, v:bytePayloadField(input, 0, input.byteLength) };
      }
      if (input instanceof Map) {
        return { t:'map', i, v:[...input.entries()].map(([key, entry]) => [encode(key), encode(entry)]) };
      }
      if (input instanceof Set) return { t:'set', i, v:[...input.values()].map(encode) };
      if (Array.isArray(input)) {
        let sparse = false;
        for (let index = 0; index < input.length; index++) {
          if (!Object.hasOwn(input, index)) {
            sparse = true;
            if (rejectSparseArrays) throw new TypeError('analysis-artifact-payload-sparse-array-unsupported');
          }
        }
        if (!sparse && input.length >= COMPACT_ARRAY_MIN_LENGTH) {
          const packedStrings = tryEncodePackedStrings(input, i);
          if (packedStrings !== null) return packedStrings;
          const internedProvenance = tryEncodeInternedProvenance(input, i, active, references, encode);
          if (internedProvenance !== null) return internedProvenance;
        }
        const entries = input.map(encode);
        if (sparse) IN_MEMORY_SPARSE_ARRAYS.add(entries);
        return { t:'array', i, v:entries };
      }
      const proto = Object.getPrototypeOf(input);
      if (proto !== Object.prototype && proto !== null) throw new TypeError(`analysis-artifact-object-prototype-unsupported:${input.constructor?.name || 'unknown'}`);
      return {
        t:'object',
        i,
        n:proto === null,
        v:Object.keys(input).sort().map((key) => [key, encode(input[key])]),
      };
    } finally {
      active.delete(input);
    }
  };
  return { codec:WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION, root:encode(value, { root:true }) };
}

export function decodeWorkerAnalysisPayload(payload, { rejectSparseArrays = false } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('analysis-artifact-payload-codec-mismatch');
  }
  try { exactPayloadKeys(payload, ['codec', 'root']); }
  catch { throw new TypeError('analysis-artifact-payload-codec-mismatch'); }
  const referenceAware = payload.codec === WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION;
  const legacy = payload.codec === LEGACY_WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION;
  if ((!referenceAware && !legacy) || !payload.root) {
    throw new TypeError('analysis-artifact-payload-codec-mismatch');
  }
  const references = new Map();
  const activeReferences = new Set();
  let nextReferenceId = 0;
  const register = (node, out, keys) => {
    if (legacy) {
      exactPayloadKeys(node, keys);
      return out;
    }
    exactPayloadKeys(node, [...keys, 'i']);
    const i = canonicalReferenceId(node.i);
    if (i !== nextReferenceId || references.has(i)) invalidPayloadNode();
    nextReferenceId++;
    references.set(i, out);
    activeReferences.add(i);
    return out;
  };
  const complete = (node, out) => {
    if (!legacy) activeReferences.delete(node.i);
    return out;
  };
  const decode = (node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node) || typeof node.t !== 'string') invalidPayloadNode();
    switch (node.t) {
      case 'null':
        exactPayloadKeys(node, ['t']);
        return null;
      case 'undefined':
        exactPayloadKeys(node, ['t']);
        return undefined;
      case 'string':
        exactPayloadKeys(node, ['t', 'v']);
        if (typeof node.v !== 'string') invalidPayloadNode();
        return node.v;
      case 'boolean':
        exactPayloadKeys(node, ['t', 'v']);
        if (typeof node.v !== 'boolean') invalidPayloadNode();
        return node.v;
      case 'bigint':
        exactPayloadKeys(node, ['t', 'v']);
        return canonicalBigInt(node.v);
      case 'number':
        exactPayloadKeys(node, ['t', 'v']);
        if (typeof node.v === 'string') {
          if (node.v === 'nan') return NaN;
          if (node.v === 'infinity') return Infinity;
          if (node.v === '-infinity') return -Infinity;
          if (node.v === '-0') return -0;
          invalidPayloadNode();
        }
        if (typeof node.v !== 'number' || !Number.isFinite(node.v) || Object.is(node.v, -0)) invalidPayloadNode();
        return node.v;
      case 'ref': {
        if (!referenceAware) invalidPayloadNode();
        exactPayloadKeys(node, ['t', 'i']);
        const i = canonicalReferenceId(node.i);
        if (!references.has(i)) invalidPayloadNode();
        if (activeReferences.has(i)) throw new TypeError('analysis-artifact-payload-cyclic');
        return references.get(i);
      }
      case 'date': {
        if (typeof node.v !== 'string') invalidPayloadNode();
        const date = new Date(node.v);
        let iso;
        try { iso = date.toISOString(); }
        catch { invalidPayloadNode(); }
        if (iso !== node.v) invalidPayloadNode();
        return complete(node, register(node, date, ['t', 'v']));
      }
      case 'array-buffer': {
        const out = canonicalBytes(node.v).buffer;
        return complete(node, register(node, out, ['t', 'v']));
      }
      case 'shared-array-buffer': {
        if (!referenceAware || typeof SharedArrayBuffer !== 'function') invalidPayloadNode();
        const bytes = canonicalBytes(node.v);
        let out;
        try {
          out = new SharedArrayBuffer(bytes.byteLength);
          new Uint8Array(out).set(bytes);
        } catch {
          invalidPayloadNode();
        }
        return complete(node, register(node, out, ['t', 'v']));
      }
      case 'data-view': {
        if (Object.hasOwn(node, 'b')) {
          if (!referenceAware) invalidPayloadNode();
          exactPayloadKeys(node, ['t', 'i', 'b', 'o', 'l']);
          const backing = decode(node.b);
          if (!isWorkerPayloadBuffer(backing)) invalidPayloadNode();
          const byteOffset = canonicalNonNegativeSafeInteger(node.o);
          const byteLength = canonicalNonNegativeSafeInteger(node.l);
          const bufferLength = workerPayloadBufferLength(backing);
          if (byteOffset > bufferLength || byteLength > bufferLength - byteOffset) invalidPayloadNode();
          let out;
          try { out = new DataView(backing, byteOffset, byteLength); }
          catch { invalidPayloadNode(); }
          return complete(node, register(node, out, ['t', 'b', 'o', 'l']));
        }
        const bytes = canonicalBytes(node.v);
        return complete(node, register(node, new DataView(bytes.buffer), ['t', 'v']));
      }
      case 'typed-array': {
        if (typeof node.c !== 'string') invalidPayloadNode();
        const ctor = TYPED_ARRAYS.get(node.c);
        if (!ctor) throw new TypeError(`analysis-artifact-typed-array-unsupported:${node.c}`);
        if (Object.hasOwn(node, 'b')) {
          if (!referenceAware) invalidPayloadNode();
          exactPayloadKeys(node, ['t', 'i', 'c', 'b', 'o', 'l']);
          const bytesPerElement = ctor.BYTES_PER_ELEMENT;
          const backing = decode(node.b);
          if (!isWorkerPayloadBuffer(backing) || !Number.isSafeInteger(bytesPerElement) || bytesPerElement <= 0) invalidPayloadNode();
          const byteOffset = canonicalNonNegativeSafeInteger(node.o);
          const length = canonicalNonNegativeSafeInteger(node.l);
          const bufferLength = workerPayloadBufferLength(backing);
          if (byteOffset % bytesPerElement !== 0
            || byteOffset > bufferLength
            || length > Math.floor((bufferLength - byteOffset) / bytesPerElement)) invalidPayloadNode();
          let out;
          try { out = new ctor(backing, byteOffset, length); }
          catch { invalidPayloadNode(); }
          return complete(node, register(node, out, ['t', 'c', 'b', 'o', 'l']));
        }
        const out = new ctor(canonicalTypedArrayValues(node.c, node.v));
        return complete(node, register(node, out, ['t', 'c', 'v']));
      }
      case 'map': {
        const out = register(node, new Map(), ['t', 'v']);
        for (const pair of wireArray(node.v)) {
          const tuple = wireArray(pair);
          if (tuple.length !== 2) invalidPayloadNode();
          const key = decode(tuple[0]);
          if (out.has(key)) invalidPayloadNode();
          out.set(key, decode(tuple[1]));
        }
        return complete(node, out);
      }
      case 'set': {
        const out = register(node, new Set(), ['t', 'v']);
        for (const entry of wireArray(node.v)) {
          const value = decode(entry);
          if (out.has(value)) invalidPayloadNode();
          out.add(value);
        }
        return complete(node, out);
      }
      case 'array': {
        const allowInMemorySparse = referenceAware && !rejectSparseArrays && IN_MEMORY_SPARSE_ARRAYS.has(node.v);
        const entries = wireArray(node.v, { dense:referenceAware && !allowInMemorySparse });
        const out = register(node, new Array(entries.length), ['t', 'v']);
        for (let i = 0; i < entries.length; i++) {
          if (Object.hasOwn(entries, i)) out[i] = decode(entries[i]);
        }
        return complete(node, out);
      }
      case 'packed-strings': {
        if (!referenceAware) invalidPayloadNode();
        const n = canonicalNonNegativeSafeInteger(node.n);
        const dataBytes = canonicalBytesView(node.d);
        const offsetBytes = canonicalBytesView(node.o);
        if (offsetBytes.byteLength !== (n + 1) * 4) invalidPayloadNode();
        const out = register(node, new Array(n), ['t', 'n', 'd', 'o']);
        const dv = new DataView(offsetBytes.buffer, offsetBytes.byteOffset, offsetBytes.byteLength);
        if (dv.getUint32(0, true) !== 0) invalidPayloadNode();
        for (let idx = 0; idx < n; idx += 1) {
          const start = dv.getUint32(idx * 4, true);
          const end = dv.getUint32((idx + 1) * 4, true);
          if (end < start || end > dataBytes.byteLength) invalidPayloadNode();
          if (start === end) {
            out[idx] = '';
          } else {
            try { out[idx] = PAYLOAD_TEXT_DECODER.decode(dataBytes.subarray(start, end)); }
            catch { invalidPayloadNode(); }
          }
        }
        if (dv.getUint32(n * 4, true) !== dataBytes.byteLength) invalidPayloadNode();
        return complete(node, out);
      }
      case 'interned-provenance': {
        if (!referenceAware) invalidPayloadNode();
        const n = canonicalNonNegativeSafeInteger(node.n);
        if (node.w !== 1 && node.w !== 2) invalidPayloadNode();
        const indexBytes = canonicalBytesView(node.x);
        if (indexBytes.byteLength !== n * node.w) invalidPayloadNode();
        const out = register(node, new Array(n), ['t', 'n', 'w', 'p', 'x']);
        const rawTable = wireArray(node.p);
        const maxEntries = node.w === 1 ? 256 : 65536;
        if (rawTable.length === 0 || rawTable.length > maxEntries) invalidPayloadNode();
        const table = rawTable.map((entry) => decode(entry));
        for (let k = 0; k < table.length; k += 1) {
          const entry = table[k];
          if (entry !== null) {
            if (typeof entry !== 'object' || Array.isArray(entry)) invalidPayloadNode();
            const proto = Object.getPrototypeOf(entry);
            if (proto !== Object.prototype && proto !== null) invalidPayloadNode();
          }
        }
        if (node.w === 1) {
          for (let idx = 0; idx < n; idx += 1) {
            const tableIdx = indexBytes[idx];
            if (tableIdx >= table.length) invalidPayloadNode();
            const template = table[tableIdx];
            if (template === null) out[idx] = null;
            else if (Object.getPrototypeOf(template) === null) out[idx] = Object.assign(Object.create(null), template);
            else out[idx] = { ...template };
          }
        } else {
          const dv = new DataView(indexBytes.buffer, indexBytes.byteOffset, indexBytes.byteLength);
          for (let idx = 0; idx < n; idx += 1) {
            const tableIdx = dv.getUint16(idx * 2, true);
            if (tableIdx >= table.length) invalidPayloadNode();
            const template = table[tableIdx];
            if (template === null) out[idx] = null;
            else if (Object.getPrototypeOf(template) === null) out[idx] = Object.assign(Object.create(null), template);
            else out[idx] = { ...template };
          }
        }
        return complete(node, out);
      }
      case 'object': {
        if (typeof node.n !== 'boolean') invalidPayloadNode();
        const out = register(node, node.n ? Object.create(null) : {}, ['t', 'n', 'v']);
        let previous = null;
        let index = 0;
        for (const pair of wireArray(node.v)) {
          const tuple = wireArray(pair);
          if (tuple.length !== 2 || typeof tuple[0] !== 'string') invalidPayloadNode();
          const [key, entry] = tuple;
          if (index > 0 && previous >= key) invalidPayloadNode();
          previous = key;
          index++;
          Object.defineProperty(out, key, { value:decode(entry), enumerable:true, configurable:true, writable:true });
        }
        return complete(node, out);
      }
      default: throw new TypeError(`analysis-artifact-payload-node-unsupported:${node.t}`);
    }
  };
  return decode(payload.root);
}

// #8738: encodeArtifactPayload and the post-write store validation transiently
// materialize a few times the payload's canonical size even after the streaming
// fixes. For results dominated by byte payloads, charge that work against the
// scheduler's residentBytes budget up front so an oversized publication is
// rejected with a bounded BudgetExceededError before the allocations, mirroring
// how producers already charge their own results. Small results stay untouched
// to keep the charge free of measurable overhead.
function walkWorkerEnvelopeForCharge(root, state, seen) {
  const stack = [root];
  while (stack.length && !state.stopped) {
    const value = stack.pop();
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'string') state.textBytes += value.length;
      state.nodes += 1;
      if (state.nodes > 4 * 1024 * 1024) state.stopped = true;
      continue;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      try {
        state.viewBytes += Number(value.byteLength) || 0;
      } catch {
        state.stopped = true;
      }
      state.nodes += 1;
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);
    state.nodes += 1;
    if (state.nodes > 4 * 1024 * 1024) { state.stopped = true; break; }
    if (value instanceof Map) {
      for (const [key, entry] of value) { stack.push(entry, key); }
    } else if (value instanceof Set) {
      for (const entry of value) stack.push(entry);
    } else if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) stack.push(value[i]);
    } else {
      const keys = Object.keys(value);
      for (let i = keys.length - 1; i >= 0; i--) stack.push(value[keys[i]]);
    }
  }
}

function measureWorkerEnvelopeMaterialization(envelope) {
  const state = { viewBytes:0, textBytes:0, nodes:0, stopped:false };
  walkWorkerEnvelopeForCharge(envelope, state, new WeakSet());
  const estimatedBytes = state.viewBytes + state.textBytes * 2 + state.nodes * 32;
  const chargeBytes = state.viewBytes >= PAYLOAD_CHARGE_MIN_VIEW_BYTES || estimatedBytes >= PAYLOAD_CHARGE_MIN_VIEW_BYTES
    ? 4096 + state.viewBytes * 4 + state.textBytes * 4 + state.nodes * 32
    : 0;
  return { ...state, estimatedBytes, chargeBytes };
}

function chargeWorkerPayloadMaterialization(budget, envelope) {
  if (typeof budget?.consume !== 'function') return;
  const measured = measureWorkerEnvelopeMaterialization(envelope);
  if (measured.chargeBytes > 0) {
    budget.consume('residentBytes', measured.chargeBytes);
  }
  if (measured.stopped) {
    throw new TypeError('analysis-artifact-payload-charge-aborted');
  }
}

function isChunkedManifestEnvelope(payload) {
  return payload !== null
    && typeof payload === 'object'
    && !Array.isArray(payload)
    && payload.codec === WORKER_ANALYSIS_CHUNK_MANIFEST_CODEC;
}

function createChunkArtifactDescriptor(parentDescriptor, { chunkKind, chunkIndex, totalChunks }) {
  const versions = parentDescriptor.versions || {};
  const relevant = (value) => value != null && value !== ARTIFACT_NOT_APPLICABLE_VERSION;
  return createArtifactDescriptor({
    binaryId:parentDescriptor.binaryId,
    sliceId:parentDescriptor.sliceId,
    entityId:parentDescriptor.entityId,
    artifactKind:`${parentDescriptor.artifactKind}:chunk:${chunkKind}`,
    producerId:parentDescriptor.producerId,
    producerVersion:parentDescriptor.producerVersion,
    versions:{
      loader:versions.loader,
      architectureSemantic:versions.architectureSemantic,
      abiSemantic:versions.abiSemantic,
      semanticSchema:versions.semanticSchema,
      platform:versions.platform,
      runtime:versions.runtime,
      plugin:versions.plugin,
      provider:versions.provider,
    },
    relevance:{
      loader:relevant(versions.loader),
      architectureSemantic:relevant(versions.architectureSemantic),
      abiSemantic:relevant(versions.abiSemantic),
      semanticSchema:relevant(versions.semanticSchema),
      platform:relevant(versions.platform),
      runtime:relevant(versions.runtime),
      plugin:relevant(versions.plugin),
      provider:relevant(versions.provider),
      runtimeSnapshot:parentDescriptor.runtimeSnapshotId != null,
    },
    runtimeSnapshotId:parentDescriptor.runtimeSnapshotId,
    config:{
      parentArtifactId:parentDescriptor.artifactId,
      chunkKind,
      chunkIndex,
      totalChunks,
    },
    keyExtras:{
      migrationContract:WORKER_CACHE_MIGRATION_VERSION,
      payloadCodec:WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
      chunkManifestCodec:WORKER_ANALYSIS_CHUNK_MANIFEST_CODEC,
    },
    originRefs:parentDescriptor.originRefs || [],
  });
}

function isDenseStringArray(value) {
  if (!Array.isArray(value) || value.length < COMPACT_ARRAY_MIN_LENGTH) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i) || typeof value[i] !== 'string') return false;
  }
  return true;
}

function estimateStringArrayPackedBytes(arr) {
  let bytes = (arr.length + 1) * 4;
  for (let i = 0; i < arr.length; i += 1) {
    bytes += typeof arr[i] === 'string' ? arr[i].length : 8;
  }
  return bytes;
}

function isChunkableAnalysisObject(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return false;
  return Array.isArray(raw.names) || ArrayBuffer.isView(raw.addrs);
}

function planChunkedAnalysisFields(raw) {
  if (!isChunkableAnalysisObject(raw)) return null;
  const keys = Object.keys(raw).sort();
  const bufferCounts = new Map();
  let totalEstimatedBytes = 0;

  for (const key of keys) {
    const value = raw[key];
    if (ArrayBuffer.isView(value)) {
      bufferCounts.set(value.buffer, (bufferCounts.get(value.buffer) || 0) + 1);
      totalEstimatedBytes += value.byteLength;
    } else if (Array.isArray(value) && value.length >= COMPACT_ARRAY_MIN_LENGTH) {
      if (typeof value[0] === 'string') {
        totalEstimatedBytes += estimateStringArrayPackedBytes(value);
      } else {
        totalEstimatedBytes += value.length * 128;
      }
    }
  }

  if (totalEstimatedBytes <= SINGLE_ARTIFACT_MAX_RAW_BYTES) return null;

  const chunkedFields = [];
  const chunkedKeySet = new Set();
  for (const key of keys) {
    const value = raw[key];
    if (isDenseStringArray(value) && estimateStringArrayPackedBytes(value) > CHUNK_TARGET_RAW_BYTES) {
      const ranges = [];
      let start = 0;
      while (start < value.length) {
        let end = start;
        let acc = 4;
        while (end < value.length) {
          const str = value[end];
          let strBytes = 0;
          for (let ci = 0; ci < str.length; ci += 1) {
            const c = str.charCodeAt(ci);
            if (c < 0x80) strBytes += 1;
            else if (c < 0x800) strBytes += 2;
            else if (c >= 0xd800 && c <= 0xdbff && ci + 1 < str.length) {
              const next = str.charCodeAt(ci + 1);
              if (next >= 0xdc00 && next <= 0xdfff) { strBytes += 4; ci += 1; }
              else strBytes += 3;
            } else strBytes += 3;
          }
          const nextCost = strBytes + 4;
          if (end > start && acc + nextCost > CHUNK_TARGET_RAW_BYTES) break;
          acc += nextCost;
          end += 1;
        }
        ranges.push([start, end]);
        start = end;
      }
      chunkedFields.push({ name:key, kind:'array', length:value.length, ranges });
      chunkedKeySet.add(key);
    } else if (ArrayBuffer.isView(value) && !(value instanceof DataView)
      && TYPED_ARRAYS.has(value.constructor?.name)
      && value.byteOffset === 0
      && value.byteLength === value.buffer.byteLength
      && bufferCounts.get(value.buffer) === 1
      && value.byteLength >= 256 * 1024) {
      const bpe = value.BYTES_PER_ELEMENT || 1;
      const maxElems = Math.max(1, Math.floor(CHUNK_TARGET_RAW_BYTES / bpe));
      const ranges = [];
      for (let start = 0; start < value.length; start += maxElems) {
        ranges.push([start, Math.min(value.length, start + maxElems)]);
      }
      chunkedFields.push({ name:key, kind:'typed-array', ctor:value.constructor.name, length:value.length, ranges });
      chunkedKeySet.add(key);
    } else if (Array.isArray(value) && value.length >= 8192) {
      let dense = true;
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.hasOwn(value, i)) { dense = false; break; }
      }
      if (dense) {
        const maxElems = 16384;
        const ranges = [];
        for (let start = 0; start < value.length; start += maxElems) {
          ranges.push([start, Math.min(value.length, start + maxElems)]);
        }
        chunkedFields.push({ name:key, kind:'array', length:value.length, ranges });
        chunkedKeySet.add(key);
      }
    }
  }

  if (chunkedFields.length === 0) return null;
  return { chunkedFields, chunkedKeySet };
}

async function publishChunkedAnalysisManifest({ store, descriptor, raw, plan, context, completeness, creation }) {
  const { chunkedFields, chunkedKeySet } = plan;
  const baseObj = Object.getPrototypeOf(raw) === null ? Object.create(null) : {};
  for (const key of Object.keys(raw).sort()) {
    if (chunkedKeySet.has(key)) continue;
    Object.defineProperty(baseObj, key, {
      value:raw[key],
      enumerable:true,
      configurable:true,
      writable:true,
    });
  }

  const baseEnvelope = encodeWorkerAnalysisPayload(baseObj, { rejectSparseArrays:true });
  const manifestFields = [];
  let peakChunkCharge = 0;

  for (const field of chunkedFields) {
    const source = raw[field.name];
    const totalChunks = field.ranges.length;
    const chunks = [];
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      context.budget?.checkCancelled?.();
      if (context.signal?.aborted) throw abortError(context.signal);
      const [start, end] = field.ranges[chunkIndex];
      const slice = source.slice(start, end);
      const chunkEnvelope = encodeWorkerAnalysisPayload({ chunk:slice }, { rejectSparseArrays:true });
      const measured = measureWorkerEnvelopeMaterialization(chunkEnvelope);
      if (typeof context.budget?.consume === 'function' && measured.chargeBytes > peakChunkCharge) {
        context.budget.consume('residentBytes', measured.chargeBytes - peakChunkCharge);
        peakChunkCharge = measured.chargeBytes;
      }
      if (measured.stopped) throw new TypeError('analysis-artifact-payload-charge-aborted');

      const chunkKind = field.name;
      const childDescriptor = createChunkArtifactDescriptor(descriptor, { chunkKind, chunkIndex, totalChunks });
      await store.publish(childDescriptor, chunkEnvelope, {
        signal:context.signal,
        completeness,
        creation:{
          ...(creation || {}),
          migrationContract:WORKER_CACHE_MIGRATION_VERSION,
          payloadCodec:WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
          chunkManifestCodec:WORKER_ANALYSIS_CHUNK_MANIFEST_CODEC,
          parentArtifactId:descriptor.artifactId,
          chunkKind,
          chunkIndex,
          totalChunks,
        },
      });
      chunks.push({ chunkKind, chunkIndex, totalChunks, start, end, artifactId:childDescriptor.artifactId });
    }
    manifestFields.push({
      name:field.name,
      kind:field.kind,
      ...(field.ctor ? { ctor:field.ctor } : {}),
      length:field.length,
      chunks,
    });
  }

  const manifestEnvelope = {
    codec:WORKER_ANALYSIS_CHUNK_MANIFEST_CODEC,
    payloadCodec:WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
    nullProto:Object.getPrototypeOf(raw) === null,
    base:baseEnvelope,
    fields:manifestFields,
  };
  chargeWorkerPayloadMaterialization(context.budget, manifestEnvelope);
  return manifestEnvelope;
}

// R2-H-02: a cached result with two 32 B destinations and 48 B remaining
// must fail before either join allocation (chunk-hydration-resident-budget).
// Count the joined destinations plus owned decoded values. The chunk's wire
// envelope and temporary slices need only one slot in the running peak.
function prepareChunkHydrationFields(manifest) {
  let bytes = 0;
  const fields = [];
  for (const field of manifest.fields) {
    if (!field || typeof field.name !== 'string' || !Array.isArray(field.chunks)) {
      throw new TypeError('analysis-artifact-chunk-manifest-invalid');
    }
    const length = canonicalNonNegativeSafeInteger(field.length);
    let ctor;
    let elementBytes = ARRAY_SLOT_RESIDENT_BYTES;
    if (field.kind === 'typed-array') {
      ctor = TYPED_ARRAYS.get(field.ctor);
      if (!ctor) throw new TypeError(`analysis-artifact-typed-array-unsupported:${String(field.ctor)}`);
      elementBytes = ctor.BYTES_PER_ELEMENT;
    } else {
      if (field.kind !== 'array' || length > 0xffffffff) throw new TypeError('analysis-artifact-chunk-manifest-invalid');
      ctor = Array;
    }
    bytes += length * elementBytes;
    if (!Number.isSafeInteger(bytes)) throw new TypeError('analysis-artifact-chunk-manifest-invalid');
    fields.push({ field, length, ctor, elementBytes });
  }
  return { fields, bytes };
}

function estimateArrayChunkHydration(envelope, count, recordBytes) {
  const entries = envelope?.root?.t === 'object' ? envelope.root.v : null;
  const node = Array.isArray(entries) ? entries.find(pair => Array.isArray(pair) && pair[0] === 'chunk')?.[1] : null;
  // ArtifactStore has parsed the canonical JSON, so packed byte fields are
  // ordinary number arrays here, not the views that the publisher measures.
  // Price the expanded strings/copies instead of mistaking each encoded byte
  // for a separately retained object. The decoder still validates the codec.
  if (node?.t === 'packed-strings' && Array.isArray(node.d) && Array.isArray(node.o)) {
    if (node.n !== count) throw new TypeError('analysis-artifact-chunk-length-mismatch');
    // UTF-8 lead bytes C4+ start a code point that doesn't fit in Latin-1.
    const wide = node.d.some(byte => byte >= 0xc4);
    return { retained:count * 16 + node.d.length * (wide ? 2 : 1), scratch:node.d.length + node.o.length };
  }
  if (node?.t === 'interned-provenance' && Array.isArray(node.p)) {
    if (node.n !== count) throw new TypeError('analysis-artifact-chunk-length-mismatch');
    const slots = node.p.reduce((max, item) => item?.t === 'object' && Array.isArray(item.v) ? Math.max(max, item.v.length) : max, 0);
    const table = measureWorkerEnvelopeMaterialization(node.p);
    if (table.stopped) throw new TypeError('analysis-artifact-payload-charge-aborted');
    return { retained:count * Math.max(32, slots * ARRAY_SLOT_RESIDENT_BYTES) + table.estimatedBytes,
      scratch:node.x?.length ?? recordBytes };
  }
  const measured = measureWorkerEnvelopeMaterialization(envelope);
  if (measured.stopped) throw new TypeError('analysis-artifact-payload-charge-aborted');
  return { retained:measured.estimatedBytes, scratch:recordBytes };
}

async function hydrateChunkedAnalysisManifest(store, parentDescriptor, manifest, { signal, reserve }) {
  if (signal?.aborted) throw abortError(signal);
  if (!isChunkedManifestEnvelope(manifest) || !Array.isArray(manifest.fields) || !manifest.base) {
    throw new TypeError('analysis-artifact-chunk-manifest-invalid');
  }
  const { fields, bytes } = prepareChunkHydrationFields(manifest);
  let retainedBytes = bytes;
  if (reserve) {
    reserve(bytes);
    const baseCost = measureWorkerEnvelopeMaterialization(manifest.base);
    if (baseCost.stopped) throw new TypeError('analysis-artifact-payload-charge-aborted');
    retainedBytes += baseCost.estimatedBytes;
    reserve(retainedBytes);
  }
  const baseObj = decodeWorkerAnalysisPayload(manifest.base, { rejectSparseArrays:true });
  if (baseObj === null || typeof baseObj !== 'object' || Array.isArray(baseObj)) {
    throw new TypeError('analysis-artifact-chunk-manifest-invalid');
  }
  const out = manifest.nullProto ? Object.assign(Object.create(null), baseObj) : { ...baseObj };

  for (const { field, length, ctor, elementBytes } of fields) {
    const target = new ctor(length);

    let expectedStart = 0;
    for (const chunk of field.chunks) {
      if (signal?.aborted) throw abortError(signal);
      if (!chunk || typeof chunk !== 'object') {
        throw new TypeError('analysis-artifact-chunk-manifest-invalid');
      }
      let start;
      let end;
      try {
        start = canonicalNonNegativeSafeInteger(chunk.start);
        end = canonicalNonNegativeSafeInteger(chunk.end);
      } catch {
        throw new TypeError('analysis-artifact-chunk-manifest-invalid');
      }
      if (start !== expectedStart || end <= start || end > length) {
        throw new TypeError('analysis-artifact-chunk-manifest-invalid');
      }
      const childDescriptor = createChunkArtifactDescriptor(parentDescriptor, {
        chunkKind:chunk.chunkKind,
        chunkIndex:chunk.chunkIndex,
        totalChunks:chunk.totalChunks,
      });
      if (childDescriptor.artifactId !== chunk.artifactId) {
        throw new TypeError('analysis-artifact-chunk-id-mismatch');
      }
      const expectedLen = end - start;
      const sliceBytes = expectedLen * elementBytes;
      reserve?.(retainedBytes + sliceBytes);
      const hit = await store.get(childDescriptor, signal ? { signal } : undefined);
      if (signal?.aborted) throw abortError(signal);
      // An owner cancelled during the read must not turn a transient
      // miss into a cache invalidation or regeneration.
      reserve?.(retainedBytes + sliceBytes);
      if (hit?.status !== 'hit') {
        throw new TypeError('analysis-artifact-chunk-missing');
      }
      // The store already parsed decimal JSON. Count the transient unpacking
      // representation, not another serialized copy. ArtifactStore retains
      // and evicts its wire cache independently.
      if (reserve && field.kind === 'array') {
        const estimate = estimateArrayChunkHydration(hit.payload, expectedLen, hit.record?.payloadSize ?? 0);
        retainedBytes += estimate.retained;
        reserve(retainedBytes + sliceBytes + estimate.scratch);
      }
      const decodedChunk = decodeWorkerAnalysisPayload(hit.payload, { rejectSparseArrays:true });
      const slice = decodedChunk?.chunk;
      if (!slice || slice.length !== expectedLen) {
        throw new TypeError('analysis-artifact-chunk-length-mismatch');
      }
      if (field.kind === 'typed-array') {
        target.set(slice, start);
      } else {
        for (let i = 0; i < expectedLen; i += 1) {
          target[start + i] = slice[i];
        }
      }
      expectedStart = end;
    }
    if (expectedStart !== length) {
      throw new TypeError('analysis-artifact-chunk-manifest-invalid');
    }

    Object.defineProperty(out, field.name, {
      value:target,
      enumerable:true,
      configurable:true,
      writable:true,
    });
  }
  return out;
}

/**
 * Bind the scheduler's cancellation signal to the existing worker request.
 * The worker remains the only semantic producer; cancellation only controls
 * whether its result is accepted/published.
 */
export function awaitCancellableProducer(operation, signal) {
  const promise = Promise.resolve(operation);
  if (!signal) return promise;

  let cancelled = false;
  const cancelProducer = () => {
    if (cancelled) return;
    cancelled = true;
    try { operation?.cancel?.(); } catch { /* cancellation reason remains authoritative */ }
  };

  if (signal.aborted) {
    cancelProducer();
    promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      cancelProducer();
      finish(reject, abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once:true });
    if (signal.aborted) onAbort();
    promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

/**
 * Build the migration descriptor through the canonical P4 ArtifactId contract.
 * The legacy FNV/cache key is intentionally not accepted as BinaryId. Slice and
 * entity identities are generated through the frozen P4 identity API unless an
 * already-canonical identity is supplied.
 */
export function createWorkerAnalysisArtifactDescriptor(input = {}) {
  return createBoundWorkerAnalysisArtifactDescriptor({ ...input, dependencyScope: null }, requireCanonicalBinaryId(input.binaryId));
}

/** Local immutable sources are scoped identities, NOT fake whole-file SHA256s.
 * This internal boundary requires a host-created world and binds that world's
 * generation into the existing artifact key. It does not weaken the legacy
 * content-addressed descriptor API or permit cross-session source reuse.
 */
export function createScopedWorkerAnalysisArtifactDescriptor(input = {}, world) {
  assertWorldScope(world);
  const binaryId = required(input.binaryId, 'analysis-scoped-binary-required');
  const requestedSliceId = input.sliceId == null
    ? createSliceId({ binaryId, index: input.sliceIndex ?? 0, architecture: input.architecture ?? 'unknown' })
    : required(input.sliceId, 'analysis-scoped-slice-required').toLowerCase();
  const member = world.binarySet.find((entry) => entry.binaryId === binaryId && entry.sliceId === requestedSliceId);
  if (!member) throw new TypeError('analysis-scoped-source-outside-world');
  if (CANONICAL_BINARY_ID.test(binaryId)) {
    if (binaryId !== binaryId.toLowerCase()) throw new TypeError('analysis-scoped-binary-not-canonical');
  } else if (!/^local_immutable_[0-9a-f]{32}$/.test(binaryId)
    || member.sourceIdentity.kind !== 'local-immutable'
    || member.sourceIdentity.sourceInstance !== binaryId) {
    throw new TypeError('analysis-scoped-source-binding-invalid');
  }
  const descriptor = createBoundWorkerAnalysisArtifactDescriptor({ ...input,
    config: { ...(input.config ?? {}), scopedWorldId: world.id, scopedGeneration: world.generation },
    keyExtras: { ...(input.keyExtras ?? {}), sourceIdentityKind: member.sourceIdentity.kind,
      scopedIdentityContract: 'host-bound-local-immutable/v1' },
  }, binaryId);
  if (descriptor.sliceId !== member.sliceId) throw new TypeError('analysis-scoped-slice-mismatch');
  return descriptor;
}

function createBoundWorkerAnalysisArtifactDescriptor(input, binaryId) {
  const artifactKind = required(input.artifactKind ?? 'worker-analysis-result', 'analysis-artifact-kind-required');
  const architecture = required(input.architecture ?? 'unknown', 'analysis-artifact-architecture-required');
  // Canonical identity must have exactly one text representation. The
  // generated slice/entity ids are lowercase hex (stableDigest toString(16)),
  // so caller-supplied canonical ids are case-normalized here the same way
  // requireCanonicalBinaryId() normalizes binaryId: accepting both cases while
  // letting them collapse onto the same identity material would fork the
  // canonical namespace and mint distinct ArtifactIds for the same slice.
  const sliceId = input.sliceId == null
    ? createSliceId({ binaryId, index:input.sliceIndex ?? 0, architecture })
    : required(input.sliceId, 'analysis-artifact-slice-id-required').toLowerCase();
  if (!CANONICAL_SLICE_ID.test(sliceId)) throw new TypeError('analysis-artifact-slice-id-not-canonical');
  const entityId = input.entityId == null
    ? createEntityId({ binaryId, sliceId, kind:'worker-analysis', identity:{ artifactKind, sliceIndex:input.sliceIndex ?? 0 } })
    : required(input.entityId, 'analysis-artifact-entity-id-required').toLowerCase();
  if (!CANONICAL_ENTITY_ID.test(entityId)) throw new TypeError('analysis-artifact-entity-id-not-canonical');

  return createArtifactDescriptor({
    binaryId,
    sliceId,
    entityId,
    artifactKind,
    producerId:required(input.producerId ?? CURRENT_WORKER_ANALYSIS_PRODUCER_ID, 'analysis-artifact-producer-id-required'),
    producerVersion:required(input.producerVersion, 'analysis-artifact-producer-version-required'),
    versions:{
      loader:required(input.loaderVersion, 'analysis-artifact-loader-version-required'),
      architectureSemantic:required(input.architectureSemanticVersion, 'analysis-artifact-architecture-version-required'),
      abiSemantic:required(input.abiSemanticVersion, 'analysis-artifact-abi-version-required'),
      semanticSchema:required(input.semanticSchemaVersion, 'analysis-artifact-schema-version-required'),
    },
    config:input.config ?? {},
    keyExtras:{
      ...(input.keyExtras ?? {}),
      migrationContract:WORKER_CACHE_MIGRATION_VERSION,
      payloadCodec:WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
    },
    upstreamArtifactIds:input.upstreamArtifactIds ?? [],
    ...(input.dependencyScope ? { dependencyScope: input.dependencyScope } : {}),
    originRefs:input.originRefs ?? [],
  });
}

/**
 * P4 migration runtime. It uses the canonical ArtifactStore and the canonical
 * AnalysisScheduler only. If no store is injected, persistence is strict:
 * unavailable IndexedDB is an error, never a silent old-route fallback.
 */
export class ArtifactAnalysisOrchestrator {
  constructor({ store = null, scheduler = null, storeOptions = {}, schedulerOptions = {} } = {}) {
    if (storeOptions.allowMemoryFallback === true && !store && !scheduler?.store) {
      throw new TypeError('analysis-artifact-memory-fallback-requires-explicit-store');
    }
    const resolvedStore = store || scheduler?.store || createArtifactStore({ ...storeOptions, allowMemoryFallback:false });
    if (scheduler && scheduler.store !== resolvedStore) throw new TypeError('analysis-artifact-scheduler-store-mismatch');
    this.store = resolvedStore;
    this.scheduler = scheduler || new AnalysisScheduler({ store:resolvedStore, ...schedulerOptions });
    this.metrics = {
      requests:0,
      producerInvocations:0,
      coldPublishes:0,
      warmReuses:0,
      failures:0,
      cancellations:0,
      budgetExhaustions:0,
    };
    this._countedColdPublishRecords = new WeakSet();
  }

  request({ descriptor, produce, signal = null, budget = null, priority = 'current', completeness = 'complete', validate = null, creation = null, _chunkRegenerateRetry = false } = {}) {
    if (!descriptor?.artifactId) return Promise.reject(new TypeError('analysis-artifact-descriptor-required'));
    if (typeof produce !== 'function') return Promise.reject(new TypeError('analysis-artifact-producer-required'));
    this.metrics.requests++;

    let hasValidated = false;
    let validatedPayload;
    let validatedRecordId = null;
    let validatedCreatedAt;
    let producedByThisRequest = false;
    let hydrationBudget;
    let hydrationPeak = 0;
    // Use the scheduler's ResourceBudget defaults and ancestor limits.
    // A plain limit belongs to each consumer, not the shared producer task;
    // a supplied ResourceBudget remains the caller's common owner.
    const getHydrationBudget = () => hydrationBudget ??= createSchedulerBudget(budget, this.scheduler.defaultBudget);
    const hydrate = (payload, hydrationSignal, owner) => hydrateChunkedAnalysisManifest(this.store, descriptor, payload, {
      signal:hydrationSignal,
      // Only the consumer of a cache hit pays for hydration. Cold publishing
      // is already producer-budgeted and must not fail a coalesced producer
      // on the first consumer's warm-cache limits.
      reserve:owner === null ? null : (bytes) => {
        owner.checkCancelled();
        if (bytes > hydrationPeak) {
          owner.consume('residentBytes', bytes - hydrationPeak);
          hydrationPeak = bytes;
        }
      },
    });

    const request = this.scheduler.request({
      descriptor,
      signal,
      budget,
      priority,
      completeness,
      validate:typeof validate === 'function'
        ? async (encodedPayload, record, context) => {
          hasValidated = false;
          validatedPayload = undefined;
          validatedRecordId = null;
          validatedCreatedAt = undefined;
          let decoded;
          let owner = null;
          if (isChunkedManifestEnvelope(encodedPayload)) {
            if (context?.reused === true) owner = getHydrationBudget();
            try { decoded = await hydrate(encodedPayload, context?.signal ?? signal, owner); }
            catch (err) {
              if (err instanceof BudgetExceededError || err?.name === 'AbortError' || (context?.signal ?? signal)?.aborted) throw err;
              owner?.checkCancelled();
              return false;
            }
          } else {
            decoded = decodeWorkerAnalysisPayload(encodedPayload, { rejectSparseArrays:true });
          }
          const verdict = await validate(decoded, record, context);
          owner?.checkCancelled();
          if (verdict === true) {
            validatedPayload = decoded;
            validatedRecordId = record?.artifactId ?? null;
            validatedCreatedAt = record?.createdAt;
            hasValidated = true;
          }
          return verdict;
        }
        : null,
      creation:{
        ...(creation || {}),
        migrationContract:WORKER_CACHE_MIGRATION_VERSION,
        payloadCodec:WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
        sourceRoute:ANALYSIS_ORCHESTRATION_ROUTE.CURRENT,
      },
      produce:async (context) => {
        producedByThisRequest = true;
        hasValidated = false;
        validatedPayload = undefined;
        validatedRecordId = null;
        validatedCreatedAt = undefined;
        this.metrics.producerInvocations++;
        const raw = await produce(context);
        const chunkPlan = typeof this.store?.publish === 'function' && typeof this.store?.get === 'function'
          ? planChunkedAnalysisFields(raw)
          : null;
        if (chunkPlan !== null) {
          return publishChunkedAnalysisManifest({
            store:this.store,
            descriptor,
            raw,
            plan:chunkPlan,
            context,
            completeness,
            creation,
          });
        }
        const envelope = encodeWorkerAnalysisPayload(raw, { rejectSparseArrays:true });
        chargeWorkerPayloadMaterialization(context.budget, envelope);
        return envelope;
      },
    });

    return request.then(async (result) => {
      const chunked = isChunkedManifestEnvelope(result.payload);
      const useValidated = result.reused === true
        && hasValidated
        && (!chunked || hydrationBudget !== undefined)
        && validatedRecordId !== null
        && result.record?.artifactId === validatedRecordId
        && (validatedCreatedAt === undefined || result.record?.createdAt === validatedCreatedAt);
      let payload;
      if (useValidated) {
        if (chunked) {
          if (signal?.aborted) throw abortError(signal);
          hydrationBudget.checkCancelled();
        }
        payload = validatedPayload;
      } else if (chunked) {
        // A cold validation copy is no longer needed. Drop our reference so
        // the two sequential hydrations do not retain two joins.
        validatedPayload = undefined;
        const owner = result.reused ? getHydrationBudget() : null;
        try {
          payload = await hydrate(result.payload, signal, owner);
          // A cancel queued by the last child read can happen after the last
          // reservation but before the hydrated result reaches the caller.
          if (owner !== null) {
            if (signal?.aborted) throw abortError(signal);
            owner.checkCancelled();
          }
        } catch (chunkErr) {
          if (result.reused && !_chunkRegenerateRetry && chunkErr instanceof TypeError && String(chunkErr.message).includes('analysis-artifact-chunk-missing')) {
            if (signal?.aborted) throw abortError(signal);
            owner?.checkCancelled();
            try { await this.store.delete(descriptor.artifactId); } catch {}
            try { this.store.evictHot?.(descriptor.artifactId); } catch (evictErr) { console.warn?.('[artifact-orchestration] evictHot failed:', evictErr); }
            return this.request(/** @type {any} */ ({
              descriptor, produce, signal, budget, priority, completeness, validate, creation, _chunkRegenerateRetry: true,
            }));
          }
          throw chunkErr;
        }
      } else {
        payload = decodeWorkerAnalysisPayload(result.payload, { rejectSparseArrays:true });
      }
      if (result.reused) {
        this.metrics.warmReuses++;
      } else if (result.record && typeof result.record === 'object') {
        if (!this._countedColdPublishRecords.has(result.record)) {
          this._countedColdPublishRecords.add(result.record);
          this.metrics.coldPublishes++;
        }
      } else if (producedByThisRequest) {
        this.metrics.coldPublishes++;
      }
      hasValidated = false;
      validatedPayload = undefined;
      validatedRecordId = null;
      validatedCreatedAt = undefined;
      return { ...result, payload, ...(result.reused && hydrationBudget ? { budget:hydrationBudget.snapshot() } : {}) };
    }).catch((error) => {
      this.metrics.failures++;
      if (error?.name === 'AbortError') this.metrics.cancellations++;
      if (error instanceof BudgetExceededError || error?.code === 'budget-exhausted') this.metrics.budgetExhaustions++;
      throw error;
    });
  }

  stats() {
    return Object.freeze({
      migrationVersion:WORKER_CACHE_MIGRATION_VERSION,
      payloadCodecVersion:WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
      ...this.metrics,
      scheduler:this.scheduler.stats(),
      store:this.store.stats(),
    });
  }

  async close() {
    await this.store.close();
  }
}
