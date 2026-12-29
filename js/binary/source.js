const DEFAULT_MAX_READ_LENGTH = 16 * 1024 * 1024;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export class ByteSourceError extends Error {
  constructor(message, code = 'BYTE_SOURCE_ERROR') {
    super(message);
    this.name = 'ByteSourceError';
    this.code = code;
  }
}

export class ByteSourceRangeError extends ByteSourceError {
  constructor(message, { offset = null, length = null, size = null, shortRead = false } = {}) {
    super(message, 'BYTE_SOURCE_RANGE_ERROR');
    this.name = 'ByteSourceRangeError';
    this.offset = offset;
    this.length = length;
    this.size = size;
    if (shortRead) this.shortRead = true;
  }
}

export class ByteSourceLimitError extends ByteSourceError {
  constructor(message) {
    super(message, 'BYTE_SOURCE_LIMIT_ERROR');
    this.name = 'ByteSourceLimitError';
  }
}

export function nonNegativeBigInt(value, label = 'value') {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new ByteSourceRangeError(`${label} must be non-negative`);
    return value;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ByteSourceRangeError(`${label} must be a non-negative safe integer or bigint`);
  }
  return BigInt(value);
}

export function safeNumber(value, label = 'value') {
  const n = nonNegativeBigInt(value, label);
  if (n > MAX_SAFE_BIGINT) throw new ByteSourceLimitError(`${label} exceeds JavaScript's safe integer range`);
  return Number(n);
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === 'function') {
    signal.throwIfAborted();
  }
  if (signal.reason !== undefined) throw signal.reason;
  const error = new Error('ByteSource read was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  throw error;
}

function asBytes(value, label = 'read result') {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new ByteSourceError(`${label} must be a Uint8Array, ArrayBuffer, or ArrayBufferView`);
}

function effectiveMaxReadLength(requested, parentLimit = null) {
  if (requested == null) return parentLimit ?? DEFAULT_MAX_READ_LENGTH;
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new ByteSourceLimitError('maxReadLength must be a positive safe integer');
  }
  if (parentLimit == null) return requested;
  return Math.min(requested, parentLimit);
}

function validateSourceRange(size, offset, length, limit) {
  const o = nonNegativeBigInt(offset, 'read offset');
  const n64 = nonNegativeBigInt(length, 'read length');
  if (limit != null && n64 > BigInt(limit)) {
    throw new ByteSourceLimitError(`read length ${n64} exceeds the ${limit}-byte limit`);
  }
  if (o > size || n64 > size - o) {
    throw new ByteSourceRangeError('read outside source', { offset: o, length: n64, size });
  }
  return { offset: o, length: safeNumber(n64, 'read length') };
}

export class ByteSource {
  constructor(size, { maxReadLength = DEFAULT_MAX_READ_LENGTH } = {}) {
    this.size = nonNegativeBigInt(size, 'source size');
    if (!Number.isSafeInteger(maxReadLength) || maxReadLength <= 0) {
      throw new ByteSourceLimitError('maxReadLength must be a positive safe integer');
    }
    this.maxReadLength = maxReadLength;
  }

  validateRange(offset, length) {
    return validateSourceRange(this.size, offset, length, this.maxReadLength);
  }

  async read(_offset, _length, _options = {}) {
    throw new ByteSourceError('ByteSource.read() is not implemented');
  }

  async readExactly(offset, length, options = {}) {
    const range = this.validateRange(offset, length);
    throwIfAborted(options.signal);
    const bytes = asBytes(await this.read(range.offset, range.length, options));
    throwIfAborted(options.signal);
    if (bytes.byteLength !== range.length) {
      throw new ByteSourceRangeError(`truncated read: expected ${range.length} bytes, received ${bytes.byteLength}`, {
        offset: range.offset, length: BigInt(range.length), size: this.size, shortRead: bytes.byteLength < range.length,
      });
    }
    return bytes;
  }

  subrange(offset, length) {
    return new SubrangeByteSource(this, offset, length);
  }
}

export class MemoryByteSource extends ByteSource {
  constructor(input, options = {}) {
    const bytes = asBytes(input, 'memory source');
    super(BigInt(bytes.byteLength), options);
    this.bytes = bytes;
  }

  async read(offset, length, options = {}) {
    const range = this.validateRange(offset, length);
    throwIfAborted(options.signal);
    const start = safeNumber(range.offset, 'read offset');
    return this.bytes.subarray(start, start + range.length);
  }
}

export class BlobByteSource extends ByteSource {
  constructor(blob, options = {}) {
    if (typeof Blob === 'undefined' || !(blob instanceof Blob)) throw new TypeError('BlobByteSource expects a Blob or File');
    super(BigInt(blob.size), options);
    this.blob = blob;
  }

  async read(offset, length, options = {}) {
    const range = this.validateRange(offset, length);
    throwIfAborted(options.signal);
    const start = safeNumber(range.offset, 'Blob read offset');
    const end = safeNumber(range.offset + BigInt(range.length), 'Blob read end offset');
    const bytes = new Uint8Array(await this.blob.slice(start, end).arrayBuffer());
    throwIfAborted(options.signal);
    return bytes;
  }
}

export class SubrangeByteSource extends ByteSource {
  constructor(parent, offset, length, options = {}) {
    const base = asByteSource(parent);
    const start = nonNegativeBigInt(offset, 'subrange offset');
    const size = nonNegativeBigInt(length, 'subrange length');
    if (start > base.size || size > base.size - start) {
      throw new ByteSourceRangeError('subrange outside source', { offset: start, length: size, size: base.size });
    }
    super(size, { maxReadLength: effectiveMaxReadLength(options.maxReadLength, base.maxReadLength) });
    this.parent = base;
    this.offset = start;
  }

  async read(offset, length, options = {}) {
    const range = this.validateRange(offset, length);
    return this.parent.readExactly(this.offset + range.offset, range.length, options);
  }
}

class DelegatingByteSource extends ByteSource {
  constructor(source, options = {}) {
    const parentLimit = source.maxReadLength == null
      ? null
      : effectiveMaxReadLength(source.maxReadLength);
    super(source.size, { maxReadLength: effectiveMaxReadLength(options.maxReadLength, parentLimit) });
    this.delegate = source;
  }

  async read(offset, length, options = {}) {
    const range = this.validateRange(offset, length);
    throwIfAborted(options.signal);
    const bytes = asBytes(await this.delegate.read(range.offset, range.length, options));
    throwIfAborted(options.signal);
    if (bytes.byteLength !== range.length) {
      throw new ByteSourceRangeError(`truncated read: expected ${range.length} bytes, received ${bytes.byteLength}`, {
        offset: range.offset, length: BigInt(range.length), size: this.size, shortRead: bytes.byteLength < range.length,
      });
    }
    return bytes;
  }
}

export function asByteSource(input, options = {}) {
  if (input instanceof ByteSource) {
    const requested = options?.maxReadLength;
    return requested == null || requested === input.maxReadLength ? input : new DelegatingByteSource(input, options);
  }
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) return new MemoryByteSource(input, options);
  if (typeof Blob !== 'undefined' && input instanceof Blob) return new BlobByteSource(input, options);
  if (input && (typeof input.size === 'bigint' || Number.isSafeInteger(input.size)) && typeof input.read === 'function') {
    return new DelegatingByteSource(input, options);
  }
  throw new TypeError('Expected bytes, Blob/File, or an object with size and async read(offset, length)');
}

// #5896, #6129 and REG-ELF-PREFETCH-READS (tests/performance/large-file-stability.test.mjs).
// A table may span thousands of pages. Copy each directly into the result so
// assembling the last page never requires retaining all previous inputs.
export async function readBoundedRange(source, offset, length, signal, limit = source.maxReadLength) {
  limit = effectiveMaxReadLength(limit, source.maxReadLength);
  if (length <= limit) {
    return source.readExactly(offset, length, { signal });
  }
  // REG-SPLIT-RANGE (tests/performance/large-file-stability.test.mjs):
  // A 2.5-byte span on a two-byte source used to read a page before failing.
  // Check the whole span and normalize numeric offsets before allocation.
  const span = validateSourceRange(source.size, offset, length, null);
  throwIfAborted(signal);
  const out = new Uint8Array(span.length);
  for (let done = 0; done < span.length; done += limit) {
    const take = Math.min(limit, span.length - done);
    out.set(await source.readExactly(span.offset + BigInt(done), take, { signal }), done);
  }
  return out;
}

export async function readExactly(source, offset, length, options = {}) {
  return asByteSource(source).readExactly(offset, length, options);
}

export { DEFAULT_MAX_READ_LENGTH };
