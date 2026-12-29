// @ts-check
import { RangeReader } from '../bytesource/range-reader.js';
import { recordFallback } from '../core/wasm-telemetry.js';

export function explicitBigInt(value, code) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError(code);
    return BigInt(value);
  }
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && value.trim()) return BigInt(value);
  throw new TypeError(code);
}

export function compareSourceOperations(a, b) {
  return BigInt(a.offset) < BigInt(b.offset) ? -1 : BigInt(a.offset) > BigInt(b.offset) ? 1
    : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// #4980: validate before Uint8Array.from can silently wrap or coerce input bytes.
export function checkedArrayBytes(value, code) {
  for (const byte of value) {
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 0xff) throw new TypeError(code);
  }
  return Uint8Array.from(value);
}

function isSizedSliceSource(source) {
  return source && typeof source === 'object' && typeof source.slice === 'function'
    && Number.isSafeInteger(source.size) && source.size >= 0;
}

// #8796: an admissible length is available from primitive source metadata
// (typed views, ArrayBuffers, arrays, RangeReader, and a Blob's declared size)
// before any whole-binary read, so an explicit or default output budget can be
// admitted before the source is materialized and hashed.
export function declaredSourceLength(source) {
  if (source instanceof RangeReader) return source.size;
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    return Number.isSafeInteger(source.size) && source.size >= 0 ? source.size : null;
  }
  if (isSizedSliceSource(source)) {
    return source.size;
  }
  if (source instanceof Uint8Array || source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return source.byteLength;
  if (Array.isArray(source)) return source.length;
  return null;
}

// Legacy and transaction readers have different byte ownership and diagnostic names.
export function createSourceReader(defaultMaxBytes, materialize, { prefix = '', limitEvent = 'rebuild:source_size_limit' } = {}) {
  function checkLimit(size, maxBytes) {
    if (size != null && size > maxBytes) {
      recordFallback(limitEvent);
      const err = new RangeError(prefix + `source-size-limit-exceeded: ${size} > ${maxBytes}`);
      throw Object.assign(err, { code: 'SOURCE_SIZE_LIMIT' });
    }
  }

  async function readBoundedWithRangeReader(reader, maxBytes, signal) {
    const total = reader.size;
    checkLimit(total, maxBytes);
    if (total === 0) return new Uint8Array(0);
    const out = new Uint8Array(total);
    const step = Math.max(64 * 1024, Math.min(reader.maxPageSize || 2 * 1024 * 1024, total));
    for (let offset = 0; offset < total; offset += step) {
      if (signal?.aborted) {
        const err = new Error(prefix + 'cancelled-during-read');
        err.name = 'AbortError';
        throw err;
      }
      const len = Math.min(step, total - offset);
      const chunk = await reader.read(offset, len, { signal });
      if (!(chunk instanceof Uint8Array) || chunk.byteLength !== len) {
        const err = new Error(prefix + `source-truncated-at-offset: offset=${offset} expected=${len} got=${chunk?.byteLength ?? 0}`);
        throw Object.assign(err, { code: 'SOURCE_TRUNCATED' });
      }
      out.set(chunk, offset);
    }
    return out;
  }

  return async function sourceBytes(source, { maxBytes = defaultMaxBytes, signal = null } = {}) {
    if (signal?.aborted) {
      const err = new Error(prefix + 'cancelled-before-read');
      err.name = 'AbortError';
      throw err;
    }
    const declared = declaredSourceLength(source);
    checkLimit(declared, maxBytes);
    if (source instanceof RangeReader) {
      return readBoundedWithRangeReader(source, maxBytes, signal);
    }
    if ((typeof Blob !== 'undefined' && source instanceof Blob)
      || isSizedSliceSource(source)) {
      const ownedReader = RangeReader.fromBlob(source);
      try {
        return await readBoundedWithRangeReader(ownedReader, maxBytes, signal);
      } finally {
        ownedReader.clear();
      }
    }
    return materialize(source);
  };
}
