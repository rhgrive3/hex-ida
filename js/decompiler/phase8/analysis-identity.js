/**
 * Canonical identity for Phase 8 analysis products.
 *
 * A scalar artifact is only useful for the exact Semantic IR/SSA snapshot that
 * produced it.  This module owns the small identity boundary shared by SCCP,
 * GVN and induction; consumers do not invent a second stale-result check.
 */

import { stableDigest } from '../../core/identity/index.js';

const REQUIRED_FIELDS = Object.freeze([
  'binaryId', 'functionId', 'snapshotId', 'semanticIrId', 'ssaId', 'analyzerVersion',
]);

class ExactAnalysisIdentityBinding {
  #ir;
  #resolved;

  constructor(ir, resolved) {
    this.#ir = ir;
    this.#resolved = resolved;
    Object.freeze(this);
  }

  static resolve(binding, ir) {
    try {
      if (binding == null || typeof binding !== 'object' || !(#ir in binding) || binding.#ir !== ir) return null;
      return binding.#resolved;
    } catch {
      return null;
    }
  }
}

export function bindAnalysisIdentityToIr(ir, resolved) {
  if (ir == null || typeof ir !== 'object' || resolved?.valid !== true
      || !isValidatedAnalysisIdentity(resolved.identity)) return null;
  return new ExactAnalysisIdentityBinding(ir, resolved);
}

export function boundAnalysisIdentityForIr(binding, ir) {
  return ExactAnalysisIdentityBinding.resolve(binding, ir);
}

function token(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    // Reserve the scalar tags used for non-string IDs so a string such as
    // `bigint:1` cannot alias the canonical identity of 1n.
    return /^(?:bigint|number):/.test(text) ? `string:${text}` : text;
  }
  if (typeof value === 'bigint') return `bigint:${value}`;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? `number:${Object.is(value, -0) ? '-0' : value}` : null;
  if (value == null) return null;
  try {
    // IDs are occasionally represented by structured scalar handles. Use the
    // same collision-free typed encoding as the semantic graph; the generic
    // JSON digest would collapse null, NaN and Infinity into one spelling.
    return `id:${fastJsonGraphDigest(value)}`;
  } catch {
    return null;
  }
}

const NON_SEMANTIC_KEYS = new Set(['dst', 'uses']);
const NO_SKIPPED_KEYS = new Set();
const SKIP_ARTIFACT_KEY = new Set(['artifact']);
const SKIP_MFC_KEY = new Set(['memoryForwardingContext']);
const DEEPLY_FROZEN_CACHE = new WeakMap();
// Values in the existing validator's true-cache have only deeply immutable
// own data properties (no Map/Set/Date/accessor children). Keep their exact
// typed spelling weakly, and cap individual entries to avoid retaining giant
// strings beside large live graphs. Mutable/unvalidated data always re-encodes.
const FROZEN_IDENTITY_TEXT = new WeakMap();
const FROZEN_IDENTITY_BYTES = new WeakMap();
const FROZEN_STREAM_CHUNKS = new WeakMap();
const FROZEN_GRAPH_DIGEST = new WeakMap();
const FROZEN_IR_SHAPE_DATA = new WeakMap();
const DEEPLY_FROZEN_FINITE_CACHE = new WeakMap();
const MAX_CACHED_IDENTITY_TEXT = 16 * 1024;
const STREAM_CHUNK_TARGET = 64 * 1024;

function encodeChunkForFastFeed(text) {
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    if (text.charCodeAt(i) >= 256) return text;
  }
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

/* Semantic identity only accepts enumerable, own, data properties.  Reading a
 * getter while issuing an artifact ID would make identity depend on timing or
 * hidden state, while ignoring symbols/non-enumerables would let an in-place
 * semantic mutation reuse a stale product.  Arrays have one intrinsic
 * non-enumerable `length` descriptor; all other descriptors are required to be
 * explicit enumerable data. */
function semanticOwnKeys(value) {
  // Objects certified in DEEPLY_FROZEN_CACHE are frozen plain objects/arrays
  // whose own properties were already verified to be non-symbol enumerable data
  // properties; Object.keys returns the exact same key list without allocating
  // a property descriptor per key.
  if (DEEPLY_FROZEN_CACHE.get(value) === true) return Object.keys(value);
  const isArr = Array.isArray(value);
  const rawKeys = Reflect.ownKeys(value);
  const keys = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'symbol') throw new TypeError('identity-symbol-semantic-metadata');
    if (isArr && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor == null || !('value' in descriptor) || !descriptor.enumerable) {
      throw new TypeError('identity-unsupported-semantic-descriptor');
    }
    keys.push(key);
  }
  return keys;
}

function arrayIndexKey(key) {
  if (!/^(?:0|[1-9]\d*)$/.test(key)) return false;
  const number = Number(key);
  return Number.isSafeInteger(number) && number >= 0 && number < 0xffffffff && String(number) === key;
}

// The legacy projection keeps several indexes and compatibility views beside
// the canonical block/value graph.  They either contain back references to
// that graph (`instructions`, `args`, `byRow`, `locations`) or executable
// helpers (`defUse`), so walking them as semantic input would reject every
// product IR as cyclic/unsupported.  Their semantic content is represented by
// the block, instruction, value and origin shapes below; hashing the indexes a
// second time would also make identity depend on derived bookkeeping.
const DERIVED_IR_KEYS = new Set([
  'blocks', 'values', 'instructions', 'locations', 'byRow', 'args', 'reachable',
  'idom', 'dominators', 'ipdom', 'postDominators', 'stackSlots', 'loops', 'backEdges',
  'defUse', '_unknownStoreBarriers', '_branchConstraints', 'compat', 'memorySafety',
  'origin', ...NON_SEMANTIC_KEYS,
]);

// OriginSets produced by the canonical provenance owner are immutable data
// graphs.  Treat only a genuinely deeply-frozen plain graph as eligible for
// the origin table below: Object.freeze({ ids: [] }) is not enough because the
// nested array could still be changed after an identity was issued.  Rejecting
// accessors and host containers also keeps hostile metadata on the strict path.
function deeplyFrozen(value, active = new Set()) {
  if (value == null) return true;
  const t = typeof value;
  if (t === 'string' || t === 'boolean' || t === 'number' || t === 'bigint') return true;
  if (t !== 'object') return false;
  const cached = DEEPLY_FROZEN_CACHE.get(value);
  if (cached != null) return cached;
  if (!Object.isFrozen(value)) return false;
  const isArr = Array.isArray(value);
  if (!isArr) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
  }
  if (active.has(value)) return false;
  active.add(value);
  let result = true;
  try {
    const rawKeys = Reflect.ownKeys(value);
    for (let i = 0; i < rawKeys.length; i += 1) {
      const key = rawKeys[i];
      if (typeof key === 'symbol') {
        result = false;
        break;
      }
      if (isArr && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor == null || !('value' in descriptor) || !descriptor.enumerable
          || !deeplyFrozen(descriptor.value, active)) {
        result = false;
        break;
      }
    }
  } catch {
    result = false;
  }
  active.delete(value);
  if (result) DEEPLY_FROZEN_CACHE.set(value, true);
  return result;
}

function fastJsonTextDigest(text) {
  let hash0 = 0x811c9dc5 | 0;
  let hash1 = 0x9e3779b9 | 0;
  let hash2 = 0x243f6a88 | 0;
  let hash3 = 0xb7e15162 | 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    hash0 = Math.imul(hash0 ^ code, 0x01000193);
    hash1 = Math.imul(hash1 ^ code, 0x85ebca6b);
    hash2 = Math.imul(hash2 ^ code, 0xc2b2ae35);
    hash3 = Math.imul(hash3 ^ code, 0x27d4eb2f);
  }
  return [hash0 >>> 0, hash1 >>> 0, hash2 >>> 0, hash3 >>> 0].map((hash) => hash.toString(16).padStart(8, '0')).join('');
}

function fastFrozenOriginDigest(value) {
  return fastJsonGraphDigest(value);
}

function canonicalSortText(value) {
  // Sorting by the complete typed representation keeps semantically equivalent
  // Maps/Sets independent of insertion order even when two values happen to
  // share the short diagnostic digest used elsewhere in the identity.
  return typedIdentityText(value);
}

function typedIdentityText(root) {
  const active = new Set();
  // Shared sub-objects (definition shapes, ranges, metadata) recur thousands of
  // times in one IR shape. Nothing mutates during this synchronous call, so an
  // object's text is a pure function of the object: encode it once per call.
  const memo = new Map();
  const visit = (value) => {
    if (value != null && typeof value === 'object') {
      // Shared canonical metadata is often deep-frozen but reaches this serializer
      // through mutable wrapper roots, so origin handling may never have certified
      // it first. Certify frozen candidates lazily here: true is permanent and lets
      // later identity roots/calls reuse the exact typed text; mutable/shallow-frozen
      // graphs remain on the per-call memo path.
      const certifiedFrozen = DEEPLY_FROZEN_CACHE.get(value) === true
        || (Object.isFrozen(value) && deeplyFrozen(value));
      if (certifiedFrozen) {
        if (active.has(value)) throw new TypeError('identity-cyclic-semantic-metadata');
        const cached = FROZEN_IDENTITY_TEXT.get(value);
        if (cached !== undefined) return cached;
        const memoized = memo.get(value);
        if (memoized !== undefined) return memoized;
        const text = encode(value);
        memo.set(value, text);
        if (text.length <= MAX_CACHED_IDENTITY_TEXT) FROZEN_IDENTITY_TEXT.set(value, text);
        return text;
      }
      if (active.has(value)) throw new TypeError('identity-cyclic-semantic-metadata');
      const memoized = memo.get(value);
      if (memoized !== undefined) return memoized;
      const text = encode(value);
      memo.set(value, text);
      return text;
    }
    return encode(value);
  };
  const encode = (value) => {
    if (value === null) return 'null;';
    switch (typeof value) {
      case 'undefined':
        return 'undefined;';
      case 'function':
      case 'symbol':
        throw new TypeError('identity-invalid-semantic-metadata');
      case 'string': return `string:${value.length}:${value};`;
      case 'boolean': return value ? 'boolean:1;' : 'boolean:0;';
      case 'number': {
        if (!Number.isFinite(value)) throw new TypeError('identity-non-finite-number');
        return `number:${Object.is(value, -0) ? '-0' : String(value)};`;
      }
      case 'bigint': return `bigint:${value};`;
      default: break;
    }
    if (active.has(value)) throw new TypeError('identity-cyclic-semantic-metadata');
    active.add(value);
    try {
      const keys = semanticOwnKeys(value);
      const properties = (propertyKeys) => propertyKeys.length === 0 ? '' : `properties:${propertyKeys.length}{${propertyKeys.sort()
        .map((key) => `key:${key.length}:${key};${visit(value[key])}`).join('')}}`;
      if (Array.isArray(value)) {
        const len = value.length;
        if (keys.length === len && (len === 0 || keys[len - 1] === String(len - 1))) {
          let items = '';
          for (let index = 0; index < len; index += 1) items += visit(value[index]);
          return `array:${len}[${items}]`;
        }
        const ownKeys = new Set(keys);
        let items = '';
        for (let index = 0; index < len; index += 1) {
          const key = String(index);
          items += ownKeys.has(key) ? visit(value[key]) : 'hole;';
        }
        return `array:${len}[${items}]${properties(keys.filter((key) => !arrayIndexKey(key)))}`;
      }
      if (value instanceof Map) {
        const entries = [...value.entries()]
          .map(([key, item]) => `${visit(key)}=>${visit(item)}`)
          .sort();
        return `map:${entries.length}{${entries.join('')}}${properties(keys)}`;
      }
      if (value instanceof Set) {
        const values = [...value.values()].map(visit).sort();
        return `set:${values.length}{${values.join('')}}${properties(keys)}`;
      }
      if (value instanceof Date) {
        const iso = value.toISOString();
        return `date:${iso.length}:${iso};${properties(keys)}`;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError('identity-unsupported-semantic-metadata');
      }
      const sortedKeys = keys.sort();
      return `object:${sortedKeys.length}{${sortedKeys.map((key) => `key:${key.length}:${key};${visit(value[key])}`).join('')}}`;
    } finally {
      active.delete(value);
    }
  };
  return visit(root);
}

function fastJsonGraphDigest(root) {
  const rootFrozen = root != null && typeof root === 'object'
    && (DEEPLY_FROZEN_CACHE.get(root) === true || (Object.isFrozen(root) && deeplyFrozen(root)));
  if (rootFrozen) {
    const cachedDigest = FROZEN_GRAPH_DIGEST.get(root);
    if (cachedDigest !== undefined) return cachedDigest;
  }
  let hash0 = 0x811c9dc5 | 0;
  let hash1 = 0x9e3779b9 | 0;
  let hash2 = 0x243f6a88 | 0;
  let hash3 = 0xb7e15162 | 0;
  const feedText = (text) => {
    let h0 = hash0;
    let h1 = hash1;
    let h2 = hash2;
    let h3 = hash3;
    const len = text.length;
    const len4 = len - 3;
    let index = 0;
    for (; index < len4; index += 4) {
      let code = text.charCodeAt(index);
      h0 = Math.imul(h0 ^ code, 0x01000193);
      h1 = Math.imul(h1 ^ code, 0x85ebca6b);
      h2 = Math.imul(h2 ^ code, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ code, 0x27d4eb2f);
      code = text.charCodeAt(index + 1);
      h0 = Math.imul(h0 ^ code, 0x01000193);
      h1 = Math.imul(h1 ^ code, 0x85ebca6b);
      h2 = Math.imul(h2 ^ code, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ code, 0x27d4eb2f);
      code = text.charCodeAt(index + 2);
      h0 = Math.imul(h0 ^ code, 0x01000193);
      h1 = Math.imul(h1 ^ code, 0x85ebca6b);
      h2 = Math.imul(h2 ^ code, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ code, 0x27d4eb2f);
      code = text.charCodeAt(index + 3);
      h0 = Math.imul(h0 ^ code, 0x01000193);
      h1 = Math.imul(h1 ^ code, 0x85ebca6b);
      h2 = Math.imul(h2 ^ code, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ code, 0x27d4eb2f);
    }
    for (; index < len; index += 1) {
      const code = text.charCodeAt(index);
      h0 = Math.imul(h0 ^ code, 0x01000193);
      h1 = Math.imul(h1 ^ code, 0x85ebca6b);
      h2 = Math.imul(h2 ^ code, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ code, 0x27d4eb2f);
    }
    hash0 = h0;
    hash1 = h1;
    hash2 = h2;
    hash3 = h3;
  };
  const feedBytes = (bytes) => {
    let h0 = hash0;
    let h1 = hash1;
    let h2 = hash2;
    let h3 = hash3;
    const len = bytes.length;
    const len4 = len - 3;
    let i = 0;
    for (; i < len4; i += 4) {
      let c = bytes[i];
      h0 = Math.imul(h0 ^ c, 0x01000193);
      h1 = Math.imul(h1 ^ c, 0x85ebca6b);
      h2 = Math.imul(h2 ^ c, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ c, 0x27d4eb2f);
      c = bytes[i + 1];
      h0 = Math.imul(h0 ^ c, 0x01000193);
      h1 = Math.imul(h1 ^ c, 0x85ebca6b);
      h2 = Math.imul(h2 ^ c, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ c, 0x27d4eb2f);
      c = bytes[i + 2];
      h0 = Math.imul(h0 ^ c, 0x01000193);
      h1 = Math.imul(h1 ^ c, 0x85ebca6b);
      h2 = Math.imul(h2 ^ c, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ c, 0x27d4eb2f);
      c = bytes[i + 3];
      h0 = Math.imul(h0 ^ c, 0x01000193);
      h1 = Math.imul(h1 ^ c, 0x85ebca6b);
      h2 = Math.imul(h2 ^ c, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ c, 0x27d4eb2f);
    }
    for (; i < len; i += 1) {
      const c = bytes[i];
      h0 = Math.imul(h0 ^ c, 0x01000193);
      h1 = Math.imul(h1 ^ c, 0x85ebca6b);
      h2 = Math.imul(h2 ^ c, 0xc2b2ae35);
      h3 = Math.imul(h3 ^ c, 0x27d4eb2f);
    }
    hash0 = h0;
    hash1 = h1;
    hash2 = h2;
    hash3 = h3;
  };
  const feedChunk = (chunk) => {
    if (typeof chunk === 'string') feedText(chunk);
    else feedBytes(chunk);
  };
  const active = new Set();
  const buildFrozenChunks = (target) => {
    const chunks = [];
    let buffer = '';
    const flushBuffer = () => {
      if (buffer.length > 0) {
        chunks.push(buffer);
        buffer = '';
      }
    };
    const push = (text) => {
      if (text.length === 0) return;
      if (buffer.length + text.length >= STREAM_CHUNK_TARGET) {
        flushBuffer();
        if (text.length >= STREAM_CHUNK_TARGET) {
          chunks.push(text);
          return;
        }
      }
      buffer += text;
    };
    const pushEncoded = (encoded) => {
      if (typeof encoded === 'string') {
        push(encoded);
        return;
      }
      flushBuffer();
      chunks.push(encoded);
    };
    const emitValue = (value) => {
      if (value === null) { push('null;'); return; }
      switch (typeof value) {
        case 'undefined': push('undefined;'); return;
        case 'function':
        case 'symbol': throw new TypeError('identity-invalid-semantic-metadata');
        case 'string': push(`string:${value.length}:${value};`); return;
        case 'boolean': push(value ? 'boolean:1;' : 'boolean:0;'); return;
        case 'number':
          if (!Number.isFinite(value)) throw new TypeError('identity-non-finite-number');
          push(`number:${Object.is(value, -0) ? '-0' : String(value)};`);
          return;
        case 'bigint': push(`bigint:${value};`); return;
        default: break;
      }
      if (active.has(value)) throw new TypeError('identity-cyclic-semantic-metadata');
      const cachedText = FROZEN_IDENTITY_TEXT.get(value);
      if (cachedText !== undefined) { push(cachedText); return; }
      const cachedChunks = FROZEN_STREAM_CHUNKS.get(value);
      if (cachedChunks !== undefined) {
        for (let i = 0; i < cachedChunks.length; i += 1) pushEncoded(cachedChunks[i]);
        return;
      }
      if (value !== target) {
        let shouldSubChunk = false;
        if (Array.isArray(value)) {
          shouldSubChunk = value.length >= 16;
        } else {
          let keyCount = 0;
          for (const _ in value) {
            keyCount += 1;
            if (keyCount >= 2) { shouldSubChunk = true; break; }
          }
        }
        if (shouldSubChunk) {
          const subChunks = buildFrozenChunks(value);
          const smallText = FROZEN_IDENTITY_TEXT.get(value);
          if (smallText !== undefined) { push(smallText); return; }
          for (let i = 0; i < subChunks.length; i += 1) pushEncoded(subChunks[i]);
          return;
        }
      }
      active.add(value);
      try {
        const keys = semanticOwnKeys(value);
        const emitProps = (propertyKeys) => {
          if (propertyKeys.length === 0) return;
          push(`properties:${propertyKeys.length}{`);
          for (const key of propertyKeys.sort()) {
            push(`key:${key.length}:${key};`);
            emitValue(value[key]);
          }
          push('}');
        };
        if (Array.isArray(value)) {
          const len = value.length;
          if (keys.length === len && (len === 0 || keys[len - 1] === String(len - 1))) {
            push(`array:${len}[`);
            for (let index = 0; index < len; index += 1) emitValue(value[index]);
            push(']');
            return;
          }
          const ownKeys = new Set(keys);
          push(`array:${len}[`);
          for (let index = 0; index < len; index += 1) {
            const key = String(index);
            if (ownKeys.has(key)) emitValue(value[key]);
            else push('hole;');
          }
          push(']');
          emitProps(keys.filter((key) => !arrayIndexKey(key)));
          return;
        }
        if (value instanceof Map) {
          const entries = [...value.entries()]
            .map(([key, item]) => `${typedIdentityText(key)}=>${typedIdentityText(item)}`)
            .sort();
          push(`map:${entries.length}{`);
          for (const entry of entries) push(entry);
          push('}');
          emitProps(keys);
          return;
        }
        if (value instanceof Set) {
          const values = [...value.values()].map(typedIdentityText).sort();
          push(`set:${values.length}{`);
          for (const item of values) push(item);
          push('}');
          emitProps(keys);
          return;
        }
        if (value instanceof Date) {
          const iso = value.toISOString();
          push(`date:${iso.length}:${iso};`);
          emitProps(keys);
          return;
        }
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
          throw new TypeError('identity-unsupported-semantic-metadata');
        }
        const sortedKeys = keys.sort();
        push(`object:${sortedKeys.length}{`);
        for (const key of sortedKeys) {
          push(`key:${key.length}:${key};`);
          emitValue(value[key]);
        }
        push('}');
      } finally {
        active.delete(value);
      }
    };
    emitValue(target);
    if (chunks.length === 0 && buffer.length <= MAX_CACHED_IDENTITY_TEXT) {
      FROZEN_IDENTITY_TEXT.set(target, buffer);
      return [buffer];
    }
    flushBuffer();
    FROZEN_STREAM_CHUNKS.set(target, chunks);
    return chunks;
  };
  const stream = (value) => {
    if (value === null) { feedText('null;'); return; }
    switch (typeof value) {
      case 'undefined': feedText('undefined;'); return;
      case 'function':
      case 'symbol': throw new TypeError('identity-invalid-semantic-metadata');
      case 'string': feedText(`string:${value.length}:${value};`); return;
      case 'boolean': feedText(value ? 'boolean:1;' : 'boolean:0;'); return;
      case 'number':
        if (!Number.isFinite(value)) throw new TypeError('identity-non-finite-number');
        feedText(`number:${Object.is(value, -0) ? '-0' : String(value)};`);
        return;
      case 'bigint': feedText(`bigint:${value};`); return;
      default: break;
    }
    if (active.has(value)) throw new TypeError('identity-cyclic-semantic-metadata');
    const certifiedFrozen = DEEPLY_FROZEN_CACHE.get(value) === true
      || (Object.isFrozen(value) && deeplyFrozen(value));
    if (certifiedFrozen) {
      const cachedBytes = FROZEN_IDENTITY_BYTES.get(value);
      if (cachedBytes !== undefined) { feedChunk(cachedBytes); return; }
      const cachedText = FROZEN_IDENTITY_TEXT.get(value);
      if (cachedText !== undefined) {
        const encoded = cachedText.length >= 256 ? encodeChunkForFastFeed(cachedText) : cachedText;
        FROZEN_IDENTITY_BYTES.set(value, encoded);
        feedChunk(encoded);
        return;
      }
      const cachedChunks = FROZEN_STREAM_CHUNKS.get(value);
      if (cachedChunks !== undefined) {
        for (let i = 0; i < cachedChunks.length; i += 1) {
          if (typeof cachedChunks[i] === 'string' && cachedChunks[i].length >= 256) {
            cachedChunks[i] = encodeChunkForFastFeed(cachedChunks[i]);
          }
          feedChunk(cachedChunks[i]);
        }
        return;
      }
      if (value !== root) {
        const chunks = buildFrozenChunks(value);
        for (let i = 0; i < chunks.length; i += 1) feedChunk(chunks[i]);
        return;
      }
    }
    active.add(value);
    try {
      const keys = semanticOwnKeys(value);
      const streamProps = (propertyKeys) => {
        if (propertyKeys.length === 0) return;
        feedText(`properties:${propertyKeys.length}{`);
        for (const key of propertyKeys.sort()) {
          feedText(`key:${key.length}:${key};`);
          stream(value[key]);
        }
        feedText('}');
      };
      if (Array.isArray(value)) {
        const len = value.length;
        if (keys.length === len && (len === 0 || keys[len - 1] === String(len - 1))) {
          feedText(`array:${len}[`);
          for (let index = 0; index < len; index += 1) stream(value[index]);
          feedText(']');
          return;
        }
        const ownKeys = new Set(keys);
        feedText(`array:${len}[`);
        for (let index = 0; index < len; index += 1) {
          const key = String(index);
          if (ownKeys.has(key)) stream(value[key]);
          else feedText('hole;');
        }
        feedText(']');
        streamProps(keys.filter((key) => !arrayIndexKey(key)));
        return;
      }
      if (value instanceof Map) {
        const entries = [...value.entries()]
          .map(([key, item]) => `${typedIdentityText(key)}=>${typedIdentityText(item)}`)
          .sort();
        feedText(`map:${entries.length}{`);
        for (const entry of entries) feedText(entry);
        feedText('}');
        streamProps(keys);
        return;
      }
      if (value instanceof Set) {
        const values = [...value.values()].map(typedIdentityText).sort();
        feedText(`set:${values.length}{`);
        for (const item of values) feedText(item);
        feedText('}');
        streamProps(keys);
        return;
      }
      if (value instanceof Date) {
        const iso = value.toISOString();
        feedText(`date:${iso.length}:${iso};`);
        streamProps(keys);
        return;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError('identity-unsupported-semantic-metadata');
      }
      const sortedKeys = keys.sort();
      feedText(`object:${sortedKeys.length}{`);
      for (const key of sortedKeys) {
        feedText(`key:${key.length}:${key};`);
        stream(value[key]);
      }
      feedText('}');
    } finally {
      active.delete(value);
    }
  };
  stream(root);
  const digest = [hash0 >>> 0, hash1 >>> 0, hash2 >>> 0, hash3 >>> 0].map((hash) => hash.toString(16).padStart(8, '0')).join('');
  if (rootFrozen) FROZEN_GRAPH_DIGEST.set(root, digest);
  return digest;
}

/**
 * Convert the parts of the IR that affect scalar semantics to a deterministic
 * acyclic value.  Definitions contain back references (`dst`) and values keep
 * use lists, so hashing an IR object directly either recurses forever or makes
 * an identity depend on analysis bookkeeping.  Everything else is retained;
 * silently dropping a new semantic field would make stale artifacts look
 * current.
 */
function isDeeplyFrozenFinite(value, active = new Set()) {
  if (value == null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return false;
  const cached = DEEPLY_FROZEN_FINITE_CACHE.get(value);
  if (cached != null) return cached;
  if (!Object.isFrozen(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  if (active.has(value)) return false;
  active.add(value);
  let result = true;
  try {
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === 'symbol') { result = false; break; }
      if (Array.isArray(value) && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor == null || !('value' in descriptor) || !descriptor.enumerable
          || !isDeeplyFrozenFinite(descriptor.value, active)) {
        result = false;
        break;
      }
    }
  } catch {
    result = false;
  }
  active.delete(value);
  if (result) {
    DEEPLY_FROZEN_FINITE_CACHE.set(value, true);
    DEEPLY_FROZEN_CACHE.set(value, true);
  }
  return result;
}

function semanticObject(value, seen = new Set(), skip = NO_SKIPPED_KEYS, path = '$', memo = null) {
  if (value === null || typeof value === 'undefined' || typeof value === 'string' || typeof value === 'boolean'
      || typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('identity-non-finite-number');
    return value;
  }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError('identity-non-semantic-value');
  }
  if (seen.has(value)) throw new TypeError(`identity-cyclic-semantic-ir:${path}`);
  // The same origin/metadata object is frequently referenced by a value, its
  // definition and its containing instruction.  Reusing only the immutable
  // per-call canonical copy avoids an O(n²) walk while still rebuilding the
  // memo on every identity request, so mutations between requests are seen.
  const memoizable = memo != null && skip === NO_SKIPPED_KEYS;
  if (memoizable && memo.has(value)) return memo.get(value);
  if (skip === NO_SKIPPED_KEYS && isDeeplyFrozenFinite(value)) {
    if (memoizable) memo.set(value, value);
    return value;
  }
  seen.add(value);
  const ownKeys = semanticOwnKeys(value);
  const semanticProperties = (keys, propertyPath = path) => {
    const properties = {};
    for (const key of keys.sort()) {
      Object.defineProperty(properties, key, {
        value: semanticObject(value[key], seen, NO_SKIPPED_KEYS, `${propertyPath}.${key}`, memo),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return properties;
  };
  let result;
  if (Array.isArray(value)) {
    result = [];
    result.length = value.length;
    for (const key of ownKeys.sort()) {
      Object.defineProperty(result, key, {
        value: semanticObject(value[key], seen, NO_SKIPPED_KEYS,
          arrayIndexKey(key) ? `${path}[${Number(key)}]` : `${path}.${key}`, memo),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  } else if (value instanceof Map) {
    result = {
      type: 'Map',
      entries: [...value.entries()]
        .map(([key, item], index) => {
          const entry = [
            semanticObject(key, seen, NO_SKIPPED_KEYS, `${path}.mapKey[${index}]`, memo),
            semanticObject(item, seen, NO_SKIPPED_KEYS, `${path}.mapValue[${index}]`, memo),
          ];
          return [canonicalSortText(entry), entry];
        })
        .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
        .map((pair) => pair[1]),
    };
    if (ownKeys.length > 0) result.properties = semanticProperties(ownKeys);
  } else if (value instanceof Set) {
    result = {
      type: 'Set',
      values: [...value.values()]
        .map((item, index) => {
          const projected = semanticObject(item, seen, NO_SKIPPED_KEYS, `${path}.set[${index}]`, memo);
          return [canonicalSortText(projected), projected];
        })
        .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
        .map((pair) => pair[1]),
    };
    if (ownKeys.length > 0) result.properties = semanticProperties(ownKeys);
  } else if (value instanceof Date) {
    result = { type: 'Date', value: value.toISOString() };
    if (ownKeys.length > 0) result.properties = semanticProperties(ownKeys);
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('identity-unsupported-semantic-metadata');
    }
    result = {};
    for (const key of ownKeys.sort()) {
      if (skip.has(key)) continue;
      // A skip list describes this known wrapper object only.  Applying it to
      // nested `extra`/metadata objects would silently erase a semantic field
      // whose name happens to be `uses` or `dst`.
      Object.defineProperty(result, key, {
        value: semanticObject(value[key], seen, NO_SKIPPED_KEYS, `${path}.${key}`, memo),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  seen.delete(value);
  if (memoizable) memo.set(value, result);
  return result;
}

function metadataProjection(value, skip, path, memo) {
  if (value == null || typeof value !== 'object') return null;
  const projection = semanticObject(value, new Set(), skip, path, memo);
  return Object.keys(projection).length === 0 ? null : projection;
}

function semanticDigest(value, memo, digests, path, trustedFrozen = false) {
  if (value == null) return null;
  // Canonical origins are immutable.  Keep one deterministic reference per
  // unique origin during this walk and hash the complete table once at the end
  // of `irShape`; hashing each large provenance record at every use made loop
  // functions miss the fixed Phase 8 deadline.
  if (trustedFrozen && typeof value === 'object' && deeplyFrozen(value) && digests?.originRefs != null) {
    const existing = digests.originRefs.get(value);
    if (existing != null) return `origin:${existing}`;
    const index = digests.originValues.length;
    digests.originRefs.set(value, index);
    digests.originValues.push(value);
    return `origin:${index}`;
  }
  if (typeof value === 'object') {
    const cached = digests.get(value);
    if (cached != null) return cached;
    if (!trustedFrozen && !Array.isArray(value)) {
      const proto = Object.getPrototypeOf(value);
      if ((proto === Object.prototype || proto === null) && Object.hasOwn(value, 'memoryForwardingContext')) {
        const ctxDesc = Object.getOwnPropertyDescriptor(value, 'memoryForwardingContext');
        if (!ctxDesc || !('value' in ctxDesc) || !ctxDesc.enumerable) {
          throw new TypeError('identity-unsupported-semantic-descriptor');
        }
        const ctx = ctxDesc.value;
        if (ctx != null && typeof ctx === 'object' && !Array.isArray(ctx)) {
          const ctxProto = Object.getPrototypeOf(ctx);
          if ((ctxProto === Object.prototype || ctxProto === null) && Object.hasOwn(ctx, 'artifact')) {
            const artDesc = Object.getOwnPropertyDescriptor(ctx, 'artifact');
            if (!artDesc || !('value' in artDesc) || !artDesc.enumerable) {
              throw new TypeError('identity-unsupported-semantic-descriptor');
            }
            const artifact = artDesc.value;
            if (artifact != null && typeof artifact === 'object' && isDeeplyFrozenFinite(artifact)) {
              const rest = semanticObject(value, new Set(), SKIP_MFC_KEY, path, memo);
              const ctxFields = semanticObject(ctx, new Set([value]), SKIP_ARTIFACT_KEY, `${path}.memoryForwardingContext`, memo);
              const digest = `metadata-forwarding:${fastJsonGraphDigest({
                rest,
                ctxFields,
                artifactDigest: fastJsonGraphDigest(artifact),
              })}`;
              digests.set(value, digest);
              return digest;
            }
          }
        }
      }
    }
    // Ordinary Phase 8 metadata (`extra`, effect summaries, and proofs) is a
    // plain graph in the canonical IR.  Hashing it directly keeps the strict
    // rejection behavior while avoiding an intermediate semantic copy and the
    // JSON-safe allocation that made large loop functions miss their budget.
    try {
      const digest = `metadata:${fastJsonGraphDigest(value)}`;
      digests.set(value, digest);
      return digest;
    } catch {
      // Untrusted metadata with Maps/Sets/host objects or invalid values
      // (functions, symbols, NaN, cycles) must go through semanticObject.
      // Trusted frozen origins fall through to the legacy JSON fallback below.
      if (!trustedFrozen) {
        const canonical = semanticObject(value, new Set(), NO_SKIPPED_KEYS, path, memo);
        const digest = stableDigest(canonical);
        digests.set(value, digest);
        return digest;
      }
    }
  }
  // Canonical OriginSets are validated and deeply frozen by the producer.  A
  // direct digest avoids first copying several megabytes of repeated
  // provenance arrays on large functions.  Untrusted/mutable metadata still
  // takes the strict semantic walk, which rejects functions, symbols and
  // cycles instead of letting jsonSafe erase them.
  const canonical = trustedFrozen && typeof value === 'object' && Object.isFrozen(value)
    ? value : semanticObject(value, new Set(), NO_SKIPPED_KEYS, path, memo);
  const digest = stableDigest(canonical);
  if (typeof value === 'object') digests.set(value, digest);
  return digest;
}

function argumentShape(argument, memo, digests) {
  if (argument == null || typeof argument !== 'object') return { valueId: token(argument) };
  const shape = semanticObject(argument, new Set(), new Set(['value', 'origin', ...NON_SEMANTIC_KEYS]), '$.argument', memo);
  shape.valueId = token(argument.value?.id ?? argument.id);
  shape.originDigest = semanticDigest(argument.origin, memo, digests, '$.argument.origin', true);
  return shape;
}

function incomingShape(incoming, memo, digests) {
  if (incoming == null || typeof incoming !== 'object') return { valueId: token(incoming) };
  const shape = semanticObject(incoming, new Set(), new Set(['value', 'origin', ...NON_SEMANTIC_KEYS]), '$.incoming', memo);
  shape.valueId = token(incoming.value?.id ?? incoming.id);
  shape.originDigest = semanticDigest(incoming.origin, memo, digests, '$.incoming.origin', true);
  return shape;
}

// MemorySSA nodes are part of the projected IR, but their `prev`, `incoming`
// and `inst` fields point back into the same graph.  Keep the semantic keys and
// reference IDs while deliberately omitting those object edges; otherwise a
// valid loop with a memory phi is mistaken for malformed cyclic IR.
function memoryNodeShape(node, memo, digests) {
  if (node == null || typeof node !== 'object') return node ?? null;
  const shape = {
    kind: node.kind ?? null,
    key: node.key ?? null,
    definitionId: token(node.definitionId),
    regionId: token(node.regionId),
    block: node.block ?? null,
    reason: node.reason ?? null,
    unknownAlias: node.unknownAlias ?? null,
    aliasRelation: node.aliasRelation ?? null,
    instructionId: token(node.inst?.instructionId ?? node.inst?.id),
    previousId: token(node.prev?.definitionId),
    previousIds: Array.isArray(node.previous) ? node.previous.map((item) => token(item?.definitionId)) : null,
    incoming: Array.isArray(node.incoming) ? node.incoming.map((item) => ({
      from: item?.from ?? null,
      semanticPredecessorBlockId: token(item?.semanticPredecessorBlockId),
      definitionId: token(item?.node?.definitionId ?? item?.definitionId),
    })) : null,
    effectSummaryDigest: semanticDigest(node.effectSummary, memo, digests, '$.memory.effectSummary'),
    proofDigest: semanticDigest(node.proof, memo, digests, '$.memory.proof'),
    originDigest: semanticDigest(node.origin, memo, digests, '$.memory.origin', true),
  };
  const metadata = metadataProjection(node, new Set([
    'kind', 'key', 'definitionId', 'regionId', 'block', 'reason', 'unknownAlias', 'aliasRelation',
    'inst', 'prev', 'previous', 'incoming', 'effectSummary', 'proof', 'origin',
  ]), '$.memory.metadata', memo);
  if (metadata != null) shape.metadata = metadata;
  return shape;
}

function memoryLocationShape(location, memo, digests) {
  if (location == null || typeof location !== 'object') return location ?? null;
  const shape = {
    key: location.key ?? null,
    kind: location.kind ?? null,
    size: location.size ?? null,
    regionId: token(location.regionId),
    baseId: token(location.base?.id ?? location.base),
    indexId: token(location.index?.id ?? location.index),
    scale: location.scale ?? null,
    address: location.address == null ? null : semanticObject(location.address, new Set(), NO_SKIPPED_KEYS, '$.memory.address', memo),
    disp: location.disp == null ? null : semanticObject(location.disp, new Set(), NO_SKIPPED_KEYS, '$.memory.disp', memo),
    uncertaintyIdentityDigest: semanticDigest(location.uncertaintyIdentity, memo, digests, '$.memory.uncertainty'),
    originDigest: semanticDigest(location.origin, memo, digests, '$.memory.location.origin', true),
  };
  const metadata = metadataProjection(location, new Set([
    'key', 'kind', 'size', 'regionId', 'base', 'index', 'scale', 'address', 'disp',
    'uncertaintyIdentity', 'origin',
  ]), '$.memory.location.metadata', memo);
  if (metadata != null) shape.metadata = metadata;
  return shape;
}

function forwardingContextShape(definition, memo) {
  const desc = Object.getOwnPropertyDescriptor(definition, 'memoryForwardingContext');
  if (!desc || !('value' in desc) || !desc.enumerable) {
    throw new TypeError('identity-unsupported-semantic-descriptor');
  }
  const ctx = desc.value;
  const seen = new Set([definition]);
  if (ctx != null && typeof ctx === 'object' && !Array.isArray(ctx)) {
    const proto = Object.getPrototypeOf(ctx);
    if ((proto === Object.prototype || proto === null) && Object.hasOwn(ctx, 'artifact')) {
      const artDesc = Object.getOwnPropertyDescriptor(ctx, 'artifact');
      if (!artDesc || !('value' in artDesc) || !artDesc.enumerable) {
        throw new TypeError('identity-unsupported-semantic-descriptor');
      }
      const artifact = artDesc.value;
      if (artifact != null && typeof artifact === 'object' && isDeeplyFrozenFinite(artifact)) {
        if (seen.has(ctx)) throw new TypeError('identity-cyclic-semantic-ir:$.definition.memoryForwardingContext');
        const fields = semanticObject(ctx, seen, SKIP_ARTIFACT_KEY, '$.definition.memoryForwardingContext', memo);
        return {
          kind: 'forwarding-context-ref',
          fields,
          artifactDigest: fastJsonGraphDigest(artifact),
        };
      }
    }
  }
  return {
    kind: 'forwarding-context-raw',
    value: semanticObject(ctx, seen, NO_SKIPPED_KEYS, '$.definition.memoryForwardingContext', memo),
  };
}

function definitionShape(definition, extraSkip = [], memo = null, digests = null, definitionCache = null) {
  if (definition == null || typeof definition !== 'object') return null;
  const cacheKey = extraSkip.length === 0 ? '' : [...extraSkip].sort().join('\u0000');
  const cached = definitionCache?.get(definition)?.get(cacheKey);
  if (cached != null) return cached;
  const hasForwardingContext = !extraSkip.includes('memoryForwardingContext') && Object.hasOwn(definition, 'memoryForwardingContext');
  const shape = semanticObject(definition, new Set(), new Set([
    'args', 'incoming', 'addr', 'loc', 'conditionValue', 'selectorValue', 'returnTargetValue', 'extra', 'origin',
    'memUse', 'memDef', 'memDefs', 'memKills', 'reachingStore', 'unknownAliasBarrier',
    ...(hasForwardingContext ? ['memoryForwardingContext'] : []),
    ...NON_SEMANTIC_KEYS, ...extraSkip,
  ]), '$.definition', memo);
  if (hasForwardingContext) shape.memoryForwardingContext = forwardingContextShape(definition, memo);
  shape.args = Array.isArray(definition.args) ? definition.args.map((argument) => argumentShape(argument, memo, digests)) : null;
  shape.incoming = Array.isArray(definition.incoming)
    ? definition.incoming.map((incoming) => incomingShape(incoming, memo, digests)) : null;
  shape.addr = definition.addr == null
    ? null : semanticObject(definition.addr, new Set(), new Set(['base', 'index']), '$.definition.addr', memo);
  shape.addrBaseId = token(definition.addr?.base?.id ?? definition.addr?.base);
  shape.addrIndexId = token(definition.addr?.index?.id ?? definition.addr?.index);
  shape.conditionValueId = token(definition.conditionValue?.id);
  shape.selectorValueId = token(definition.selectorValue?.id);
  if (Object.hasOwn(definition, 'returnTargetValue')) shape.returnTargetValueId = token(definition.returnTargetValue?.id);
  shape.extraDigest = semanticDigest(definition.extra, memo, digests, '$.definition.extra');
  shape.originDigest = semanticDigest(definition.origin, memo, digests, '$.definition.origin', true);
  shape.location = memoryLocationShape(definition.loc, memo, digests);
  shape.memoryUse = memoryNodeShape(definition.memUse, memo, digests);
  shape.memoryDef = memoryNodeShape(definition.memDef, memo, digests);
  shape.memoryDefs = Array.isArray(definition.memDefs)
    ? definition.memDefs.map((node) => memoryNodeShape(node, memo, digests)) : null;
  shape.memoryKills = Array.isArray(definition.memKills)
    ? definition.memKills.map((location) => memoryLocationShape(location, memo, digests)) : null;
  shape.reachingStoreId = token(definition.reachingStore?.instructionId ?? definition.reachingStore?.id);
  shape.unknownAliasBarrierId = token(definition.unknownAliasBarrier?.instructionId ?? definition.unknownAliasBarrier?.id);
  if (definitionCache != null) {
    const entries = definitionCache.get(definition) ?? new Map();
    entries.set(cacheKey, shape);
    definitionCache.set(definition, entries);
  }
  return shape;
}

function valueShape(value, memo, digests, definitionCache) {
  if (value == null || typeof value !== 'object') return value ?? null;
  const shape = {
    id: token(value.id),
    bits: value.bits ?? null,
    kind: value.kind ?? null,
    signed: value.signed ?? null,
    constant: value.const ?? null,
    originDigest: semanticDigest(value.origin, memo, digests, '$.value.origin', true),
    definition: definitionShape(value.def, [], memo, digests, definitionCache),
  };
  const metadata = metadataProjection(value, new Set([
    'id', 'bits', 'kind', 'signed', 'const', 'origin', 'def', 'uses',
  ]), '$.value.metadata', memo);
  if (metadata != null) shape.metadata = metadata;
  return shape;
}

function instructionShape(instruction, memo, digests, definitionCache) {
  if (instruction == null || typeof instruction !== 'object') return instruction ?? null;
  const base = definitionShape(instruction, [], memo, digests, definitionCache);
  return base ? { ...base } : base;
}

function blockShape(block, memo, digests, definitionCache) {
  if (block == null || typeof block !== 'object') return block ?? null;
  const shape = semanticObject(block, new Set(), new Set(['insts', 'phis', 'memPhis', 'successorEdges', 'succ', 'pred', 'origin', ...NON_SEMANTIC_KEYS]), '$.block', memo);
  shape.index = block.index ?? null;
  shape.id = token(block.id);
  shape.succ = Array.isArray(block.succ) ? block.succ.map(token) : null;
  shape.pred = Array.isArray(block.pred) ? block.pred.map(token) : null;
  shape.successorEdges = Array.isArray(block.successorEdges)
    ? block.successorEdges.map((edge) => semanticObject(edge, new Set(), NO_SKIPPED_KEYS, '$.block.successorEdge', memo)) : null;
  shape.insts = Array.isArray(block.insts)
    ? block.insts.map((instruction) => instructionShape(instruction, memo, digests, definitionCache)) : null;
  shape.phis = Array.isArray(block.phis)
    ? block.phis.map((definition) => definitionShape(definition, [], memo, digests, definitionCache)) : null;
  shape.memPhis = Array.isArray(block.memPhis)
    ? block.memPhis.map((node) => memoryNodeShape(node, memo, digests)) : null;
  shape.originDigest = semanticDigest(block.origin, memo, digests, '$.block.origin', true);
  return shape;
}

function irShape(ir) {
  if (ir == null || typeof ir !== 'object') return null;
  try {
    const memo = new WeakMap();
    const digests = new WeakMap();
    digests.originRefs = new WeakMap();
    digests.originValues = [];
    const definitionCache = new WeakMap();
    const shape = semanticObject(ir, new Set(), DERIVED_IR_KEYS, '$', memo);
    shape.entry = token(ir.entry);
    shape.originDigest = semanticDigest(ir.origin, memo, digests, '$.origin', true);
    shape.blocks = Array.isArray(ir.blocks)
      ? ir.blocks.map((block) => blockShape(block, memo, digests, definitionCache))
        .sort((left, right) => { const a = String(left.index), b = String(right.index); return a < b ? -1 : a > b ? 1 : 0; }) : [];
    shape.values = Array.isArray(ir.values)
      ? ir.values.map((value) => valueShape(value, memo, digests, definitionCache))
        .sort((left, right) => { const a = String(left.id), b = String(right.id); return a < b ? -1 : a > b ? 1 : 0; }) : [];
    // Some canonical IR producers expose a flat instruction table in addition
    // to block-local `insts`. It is semantic input, not derived bookkeeping:
    // omitting it lets an in-place instruction mutation reuse a stale product.
    shape.instructions = ir.instructions == null
      ? null
      : Array.isArray(ir.instructions)
        ? ir.instructions.map((instruction) => instructionShape(instruction, memo, digests, definitionCache))
        : semanticObject(ir.instructions, new Set(), NO_SKIPPED_KEYS, '$.instructions', memo);
    // Loop/back-edge facts are canonical upstream inputs to widening.  Keep
    // their scalar shape when present, while avoiding Maps/Sets used only as
    // derived lookup caches in graph products.
    shape.backEdges = Array.isArray(ir.backEdges)
      ? ir.backEdges.map((edge) => semanticObject(edge, new Set(), NO_SKIPPED_KEYS, '$.backEdge', memo)) : [];
    shape.loops = Array.isArray(ir.loops)
      ? ir.loops.map((loop) => semanticObject(loop, new Set(), NO_SKIPPED_KEYS, '$.loop', memo)) : [];
    try {
      shape.originTableDigest = `origin-table:${fastFrozenOriginDigest(digests.originValues)}`;
    } catch {
      return null;
    }
    return shape;
  } catch {
    return null;
  }
}

const IDENTITY_SOURCE_KEYS = Object.freeze(['analysisIdentity', 'identity', 'artifactIdentity']);

function ownDataProperty(source, key) {
  if (source == null || typeof source !== 'object') return { present: false, value: undefined, malformed: false };
  try {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor == null) return { present: false, value: undefined, malformed: false };
    if (!('value' in descriptor) || !descriptor.enumerable) {
      return { present: true, value: undefined, malformed: true };
    }
    return { present: true, value: descriptor.value, malformed: false };
  } catch {
    return { present: true, value: undefined, malformed: true };
  }
}

function identitySourceEntries(context, ir) {
  return [context, ir].flatMap((source) => IDENTITY_SOURCE_KEYS.map((key) => ({
    source,
    key,
    ...ownDataProperty(source, key),
  })));
}

function unsupportedIdentityMetadata(entries) {
  return entries.some((entry) => {
    if (entry.malformed) return true;
    if (!entry.present || entry.value == null) return false;
    try {
      // Validate the complete candidate, including unknown metadata, before
      // reading any identity field. This rejects symbols, hidden descriptors,
      // accessors, cycles, and non-finite values instead of silently ignoring
      // them at the identity boundary.
      typedIdentityText(entry.value);
      return false;
    } catch {
      return true;
    }
  });
}

function sourceIdentity(entries) {
  return entries.find((entry) => !entry.malformed && entry.value != null)?.value ?? null;
}

function explicitlyMissingIdentity(entries) {
  return entries.some((entry) => entry.present && entry.value == null);
}

function field(candidate, ...names) {
  for (const name of names) {
    const property = ownDataProperty(candidate, name);
    if (property.malformed) return null;
    const value = token(property.value);
    if (value != null) return value;
  }
  return null;
}

function hasMalformedIdentityFields(candidate) {
  if (candidate == null) return false;
  if (typeof candidate !== 'object' || Array.isArray(candidate)) return true;
  const aliases = [
    ['binaryId'], ['functionId'], ['snapshotId'], ['semanticIrId', 'semanticIRId'],
    ['ssaId'], ['analyzerVersion', 'semanticSchemaVersion'],
  ];
  try {
    for (const names of aliases) {
      for (const name of names) {
        const property = ownDataProperty(candidate, name);
        if (!property.present) continue;
        if (property.malformed) return true;
        const raw = property.value;
        if (raw == null || token(raw) == null) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function sameKnownSourceFields(identity, source) {
  if (source == null || typeof source !== 'object' || Array.isArray(source)) return true;
  for (const name of REQUIRED_FIELDS) {
    const observed = name === 'semanticIrId' ? field(source, 'semanticIrId', 'semanticIRId') : name === 'analyzerVersion' ? field(source, 'analyzerVersion', 'semanticSchemaVersion') : field(source, name);
    if (observed != null && observed !== identity[name]) return false;
  }
  return true;
}

function shapeBinding(source) {
  return field(source, 'semanticIrShapeDigest', 'semanticIRShapeDigest', 'irShapeDigest', 'canonicalIrDigest', 'shapeDigest');
}

function sourceIsBoundToShape(source, identity, shapeDigest, shape) {
  if (source == null || typeof source !== 'object' || Array.isArray(source)) return true;
  const explicitBinding = shapeBinding(source);
  if (explicitBinding != null) return explicitBinding === shapeDigest;
  const suppliedSemantic = field(source, 'semanticIrId', 'semanticIRId');
  const suppliedSsa = field(source, 'ssaId');
  // Partial identity metadata is useful (for example a loader can know the
  // binary and snapshot before SSA exists).  Once a caller supplies semantic
  // or SSA IDs, however, accepting an arbitrary string would let a result from
  // another IR be laundered into this one.  The fallback IDs are deliberately
  // shape-bound and provide the deterministic proof when no upstream digest is
  // available.
  if (suppliedSemantic != null) {
    const expectedSemantic = `semantic-ir:${stableDigest({
      snapshotId: identity.snapshotId,
      functionId: identity.functionId,
      shapeDigest,
    })}`;
    if (suppliedSemantic !== expectedSemantic) return false;
  }
  if (suppliedSsa != null) {
    const expectedSemantic = suppliedSemantic ?? `semantic-ir:${stableDigest({
      snapshotId: identity.snapshotId,
      functionId: identity.functionId,
      shapeDigest,
    })}`;
    const expectedSsa = `ssa:${ssaIdentityDigest(expectedSemantic, shape.values)}`;
    if (suppliedSsa !== expectedSsa) return false;
  }
  return true;
}

function ssaIdentityDigest(semanticIrId, values) {
  try { return fastJsonGraphDigest({ semanticIrId, values }); }
  catch { return null; }
}

export function isValidatedAnalysisIdentity(identity) {
  if (identity == null || typeof identity !== 'object' || Array.isArray(identity)) return false;
  return REQUIRED_FIELDS.every((name) => {
    const property = ownDataProperty(identity, name);
    return !property.malformed && typeof property.value === 'string' && property.value.trim().length > 0;
  });
}

export function analysisIdentityMatches(observed, expected) {
  if (!isValidatedAnalysisIdentity(observed) || !isValidatedAnalysisIdentity(expected)) return false;
  return REQUIRED_FIELDS.every((name) => observed[name] === expected[name]);
}

/**
 * Resolve a validated identity from canonical IR metadata.  Existing fixtures
 * often carry no binary loader IDs, so the fallback is a deterministic digest
 * of the IR shape, never a wall-clock or architecture-name guess.
 */
export function canonicalAnalysisIdentity(context = {}) {
  const seededCfg = context?.analysis?.get?.('cfg') ?? null;
  const seededSsa = context?.analysis?.get?.('ssa') ?? null;
  const seededOrigins = context?.analysis?.get?.('origins') ?? null;
  const ir = context?.ir ?? (seededCfg != null || seededSsa != null ? {
    blocks: seededCfg?.blocks ?? [],
    entry: seededCfg?.entry ?? null,
    values: seededSsa?.values ?? [],
    origin: seededOrigins?.functionOrigin ?? null,
  } : null);
  const sourceEntries = identitySourceEntries(context, ir);
  if (unsupportedIdentityMetadata(sourceEntries)) {
    return { identity: null, valid: false, reason: 'analysis identity is malformed' };
  }
  const source = sourceIdentity(sourceEntries);
  if (explicitlyMissingIdentity(sourceEntries)) return { identity: null, valid: false, reason: 'analysis identity is null' };
  if (source != null && (typeof source !== 'object' || Array.isArray(source))) {
    return { identity: null, valid: false, reason: 'analysis identity is malformed' };
  }
  const irAnalysisIdentity = sourceEntries.find((entry) => entry.source === ir && entry.key === 'analysisIdentity')?.value;
  const irIdentity = sourceEntries.find((entry) => entry.source === ir && entry.key === 'identity')?.value;
  const irArtifactIdentity = sourceEntries.find((entry) => entry.source === ir && entry.key === 'artifactIdentity')?.value;
  const irSourceIdentity = irAnalysisIdentity ?? irIdentity ?? irArtifactIdentity ?? null;
  if (hasMalformedIdentityFields(source)
      || hasMalformedIdentityFields(irSourceIdentity)) {
    return { identity: null, valid: false, reason: 'analysis identity is malformed' };
  }
  const irFrozen = ir != null && typeof ir === 'object'
    && (DEEPLY_FROZEN_CACHE.get(ir) === true || (Object.isFrozen(ir) && deeplyFrozen(ir)));
  let cachedIrShape = irFrozen ? FROZEN_IR_SHAPE_DATA.get(ir) : undefined;
  let shape;
  let shapeDigest;
  if (cachedIrShape !== undefined) {
    shape = cachedIrShape.shape;
    shapeDigest = cachedIrShape.shapeDigest;
  } else {
    shape = irShape(ir);
    if (shape == null) return { identity: null, valid: false, reason: 'canonical Semantic IR identity is unavailable' };
    // `shape` is the acyclic plain projection assembled above. Use the same
    // width-preserving typed serializer as canonical origins; malformed values
    // fail closed instead of falling back to a lossy alternate representation.
    try { shapeDigest = `shape:${fastJsonGraphDigest(shape)}`; }
    catch { return { identity: null, valid: false, reason: 'canonical Semantic IR identity is unavailable' }; }
    if (irFrozen) FROZEN_IR_SHAPE_DATA.set(ir, { shape, shapeDigest });
  }
  const functionId = field(source, 'functionId') ?? field(ir, 'functionId') ?? `function:${shapeDigest}`;
  const binaryId = field(source, 'binaryId') ?? field(ir, 'binaryId') ?? `binary:${stableDigest({ functionId, shapeDigest })}`;
  const snapshotId = field(source, 'snapshotId') ?? field(ir, 'snapshotId') ?? `snapshot:${stableDigest({ binaryId, functionId, shapeDigest })}`;
  const semanticIrId = field(source, 'semanticIrId', 'semanticIRId') ?? field(ir, 'semanticIrId', 'semanticIRId')
    ?? `semantic-ir:${stableDigest({ snapshotId, functionId, shapeDigest })}`;
  const computedSsaDigest = ssaIdentityDigest(semanticIrId, shape.values);
  if (computedSsaDigest == null) return { identity: null, valid: false, reason: 'canonical SSA identity is unavailable' };
  const ssaId = field(source, 'ssaId') ?? field(ir, 'ssaId')
    ?? `ssa:${computedSsaDigest}`;
  const analyzerVersion = field(source, 'analyzerVersion', 'semanticSchemaVersion')
    ?? field(ir, 'analyzerVersion', 'semanticSchemaVersion') ?? 'phase8-analysis-v1';
  const identity = Object.freeze({ binaryId, functionId, snapshotId, semanticIrId, ssaId, analyzerVersion });
  if (!isValidatedAnalysisIdentity(identity)) return { identity: null, valid: false, reason: 'analysis identity fields are invalid' };
  if (!sameKnownSourceFields(identity, source) || !sameKnownSourceFields(identity, irSourceIdentity)
      || !sourceIsBoundToShape(source, identity, shapeDigest, shape)
      || !sourceIsBoundToShape(irSourceIdentity, identity, shapeDigest, shape)) {
    return { identity: null, valid: false, reason: 'analysis identity is stale for the Semantic IR' };
  }
  return { identity, valid: true, reason: null };
}

export { REQUIRED_FIELDS as ANALYSIS_IDENTITY_FIELDS, fastJsonTextDigest };
