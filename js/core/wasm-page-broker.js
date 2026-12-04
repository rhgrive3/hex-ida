// @ts-check
/**
 * Central JS WASM Page Broker (Phase 8a).
 *
 * Sole authorized owner of `WebAssembly.Memory.prototype.grow` and
 * post-grow `memory.buffer` view re-acquisition across `js/`.
 */

export const WASM_PAGE_BYTES = 65536;
export const DEFAULT_MOBILE_SOFT_LIMIT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_DESKTOP_SOFT_LIMIT_BYTES = 256 * 1024 * 1024;

/**
 * @typedef {Object} WasmBrokerError
 * @property {string} code
 * @property {string} message
 * @property {string} [tag]
 * @property {number} [requestedBytes]
 * @property {number} [softLimitBytes]
 */

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 * @returns {Error & WasmBrokerError}
 */
function makeBrokerError(code, message, extra = {}) {
  const err = /** @type {Error & WasmBrokerError} */ (new Error(message));
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * @param {number} value
 * @param {number} align
 * @returns {number}
 */
function isPowerOfTwoAlign(align) {
  return Number.isSafeInteger(align) && align >= 1 && align <= 0x40000000 && (align & (align - 1)) === 0;
}

function alignUp(value, align) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw makeBrokerError('WASM_MEMORY_INVALID_SIZE', `Invalid alignment value: ${value}`);
  }
  if (!isPowerOfTwoAlign(align)) {
    throw makeBrokerError('WASM_MEMORY_INVALID_ALIGN', `Invalid alignment: ${align}`);
  }
  const rem = value % align;
  const aligned = rem === 0 ? value : value + (align - rem);
  if (!Number.isSafeInteger(aligned) || aligned < value) {
    throw makeBrokerError('WASM_MEMORY_INVALID_SIZE', `Alignment overflow: ${value} (align ${align})`);
  }
  return aligned;
}

export class WasmPageBroker {
  /**
   * @param {WebAssembly.Memory} memory
   * @param {{ heapBase?: number, softLimitBytes?: number }} [opts]
   */
  constructor(memory, opts = {}) {
    if (!memory || typeof memory.grow !== 'function' || !memory.buffer) {
      throw makeBrokerError('WASM_MEMORY_INVALID', 'WasmPageBroker requires a valid WebAssembly.Memory');
    }
    this._memory = memory;
    const defaultHeapBase = Math.max(WASM_PAGE_BYTES, memory.buffer.byteLength);
    const rawHeapBase =
      opts.heapBase != null && Number.isFinite(opts.heapBase) && /** @type {number} */ (opts.heapBase) > 0
        ? Math.floor(/** @type {number} */ (opts.heapBase))
        : defaultHeapBase;
    this._heapBase = alignUp(rawHeapBase, 8);
    this._softLimitBytes =
      Number.isFinite(opts.softLimitBytes) && /** @type {number} */ (opts.softLimitBytes) >= WASM_PAGE_BYTES
        ? /** @type {number} */ (opts.softLimitBytes)
        : DEFAULT_MOBILE_SOFT_LIMIT_BYTES;
    this._generation = 0;
    this._cursor = this._heapBase;
    /** @type {Set<{ ptr: number, len: number, tag: string, released: boolean }>} */
    this._activeLeases = new Set();
  }

  /** @returns {ArrayBuffer} */
  get buffer() {
    return this._memory.buffer;
  }

  /** @returns {number} */
  get byteLength() {
    return this._memory.buffer.byteLength;
  }

  /** @returns {number} */
  get generation() {
    return this._generation;
  }

  /** @returns {number} */
  get softLimitBytes() {
    return this._softLimitBytes;
  }

  /** @returns {number} */
  get activeLeaseCount() {
    return this._activeLeases.size;
  }

  /**
   * @param {number} limitBytes
   */
  setSoftLimitBytes(limitBytes) {
    if (!Number.isFinite(limitBytes) || limitBytes < WASM_PAGE_BYTES) {
      throw makeBrokerError('WASM_MEMORY_INVALID_LIMIT', `Invalid softLimitBytes: ${limitBytes}`);
    }
    this._softLimitBytes = Math.floor(limitBytes);
  }

  /**
   * Ensure linear memory has at least `neededBytes` bytes.
   * Throws a structured error on soft-limit violation or grow failure.
   * @param {number} neededBytes
   * @param {string} [tag]
   * @returns {ArrayBuffer}
   */
  ensureCapacity(neededBytes, tag = 'unknown') {
    const needed = Math.ceil(Number(neededBytes));
    if (!Number.isFinite(needed) || needed < 0) {
      throw makeBrokerError('WASM_MEMORY_INVALID_SIZE', `Invalid memory request (${neededBytes}) for ${tag}`, {
        tag,
        requestedBytes: neededBytes,
      });
    }
    const curBytes = this._memory.buffer.byteLength;
    if (needed <= curBytes) {
      return this._memory.buffer;
    }
    if (needed > this._softLimitBytes) {
      throw makeBrokerError(
        'WASM_MEMORY_SOFT_LIMIT',
        `WASM memory request ${needed} B exceeds soft limit ${this._softLimitBytes} B (${tag})`,
        { tag, requestedBytes: needed, softLimitBytes: this._softLimitBytes },
      );
    }
    const deltaPages = Math.ceil((needed - curBytes) / WASM_PAGE_BYTES);
    let prevPages;
    try {
      prevPages = this._memory.grow(deltaPages);
    } catch (cause) {
      throw makeBrokerError(
        'WASM_MEMORY_GROW_FAILED',
        `WASM memory.grow(${deltaPages}) failed for ${tag}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { tag, requestedBytes: needed, softLimitBytes: this._softLimitBytes },
      );
    }
    if (typeof prevPages === 'number' && prevPages < 0) {
      throw makeBrokerError(
        'WASM_MEMORY_GROW_FAILED',
        `WASM memory.grow(${deltaPages}) returned ${prevPages} for ${tag}`,
        { tag, requestedBytes: needed, softLimitBytes: this._softLimitBytes },
      );
    }
    this._generation += 1;
    if (this._memory.buffer.byteLength < needed) {
      throw makeBrokerError(
        'WASM_MEMORY_GROW_FAILED',
        `WASM memory byteLength ${this._memory.buffer.byteLength} < needed ${needed} after grow (${tag})`,
        { tag, requestedBytes: needed, softLimitBytes: this._softLimitBytes },
      );
    }
    return this._memory.buffer;
  }

  /**
   * Non-throwing variant of `ensureCapacity`.
   * @param {number} neededBytes
   * @param {string} [tag]
   * @returns {{ ok: true, buffer: ArrayBuffer } | { ok: false, error: Error & WasmBrokerError }}
   */
  tryEnsureCapacity(neededBytes, tag = 'unknown') {
    try {
      const buffer = this.ensureCapacity(neededBytes, tag);
      return { ok: true, buffer };
    } catch (err) {
      return { ok: false, error: /** @type {Error & WasmBrokerError} */ (err) };
    }
  }

  /**
   * Acquire a bounded linear-memory lease above `heapBase`.
   * Always re-acquires fresh views from `memory.buffer` so post-grow detachment is safe.
   * @param {number} bytes
   * @param {string} [tag]
   * @param {number} [align]
   */
  acquire(bytes, tag = 'lease', align = 8) {
    const rawSize = Number(bytes);
    if (!Number.isFinite(rawSize) || rawSize < 0) {
      throw makeBrokerError('WASM_MEMORY_INVALID_SIZE', `Invalid lease size: ${bytes}`, { tag, requestedBytes: bytes });
    }
    const size = Math.ceil(rawSize);
    if (!Number.isSafeInteger(size)) {
      throw makeBrokerError('WASM_MEMORY_INVALID_SIZE', `Invalid lease size: ${bytes}`, { tag, requestedBytes: bytes });
    }
    const powerAlign = isPowerOfTwoAlign(align) ? align : 8;
    const ptr = alignUp(this._cursor, powerAlign);
    const end = ptr + size;
    if (!Number.isSafeInteger(end) || ptr < this._heapBase || end < ptr) {
      throw makeBrokerError('WASM_MEMORY_INVALID_SIZE', `Lease address overflow for ${tag}`, { tag, requestedBytes: size });
    }
    this.ensureCapacity(end, tag);
    this._cursor = end;

    const record = { ptr, len: size, tag, released: false };
    this._activeLeases.add(record);
    const broker = this;

    const assertActive = () => {
      if (record.released) {
        throw makeBrokerError('WASM_LEASE_RELEASED', `Lease "${tag}" used after release`, { tag });
      }
    };

    return {
      ptr,
      len: size,
      tag,
      /** @returns {ArrayBuffer} */
      buffer() {
        assertActive();
        return broker._memory.buffer;
      },
      /** @returns {Uint8Array} */
      u8() {
        assertActive();
        return new Uint8Array(broker._memory.buffer, ptr, size);
      },
      /** @returns {Uint32Array} */
      u32() {
        assertActive();
        return new Uint32Array(broker._memory.buffer, ptr, size >>> 2);
      },
      /** @returns {DataView} */
      dataView() {
        assertActive();
        return new DataView(broker._memory.buffer, ptr, size);
      },
      release() {
        if (record.released) return;
        record.released = true;
        broker._activeLeases.delete(record);
        if (broker._activeLeases.size === 0) {
          broker._cursor = broker._heapBase;
        } else {
          let maxEnd = broker._heapBase;
          for (const active of broker._activeLeases) {
            const activeEnd = active.ptr + active.len;
            if (activeEnd > maxEnd) maxEnd = activeEnd;
          }
          broker._cursor = maxEnd;
        }
      },
    };
  }
}

/** @type {WeakMap<WebAssembly.Memory, WasmPageBroker>} */
const BROKERS = new WeakMap();

/**
 * Retrieve (or lazily create) the singleton WasmPageBroker for a given WebAssembly.Memory.
 * @param {WebAssembly.Memory} memory
 * @param {{ heapBase?: number, softLimitBytes?: number }} [opts]
 * @returns {WasmPageBroker}
 */
export function getPageBroker(memory, opts = {}) {
  let broker = BROKERS.get(memory);
  if (!broker) {
    broker = new WasmPageBroker(memory, opts);
    BROKERS.set(memory, broker);
  } else {
    if (Number.isFinite(opts?.softLimitBytes) && opts.softLimitBytes > broker._softLimitBytes) {
      broker._softLimitBytes = opts.softLimitBytes;
    }
    if (
      broker._activeLeases.size === 0 &&
      opts?.heapBase != null &&
      Number.isFinite(opts.heapBase) &&
      opts.heapBase > broker._heapBase
    ) {
      broker._heapBase = alignUp(Math.floor(opts.heapBase), 8);
      if (broker._cursor < broker._heapBase) {
        broker._cursor = broker._heapBase;
      }
    }
  }
  return broker;
}

/**
 * Ensure `memory` has at least `neededBytes`, throwing structured error on failure.
 * @param {WebAssembly.Memory} memory
 * @param {number} neededBytes
 * @param {string} [tag]
 * @returns {ArrayBuffer}
 */
export function ensureWasmMemoryCapacity(memory, neededBytes, tag = 'unknown') {
  return getPageBroker(memory).ensureCapacity(neededBytes, tag);
}

/**
 * Non-throwing helper returning boolean capacity status.
 * @param {WebAssembly.Memory} memory
 * @param {number} neededBytes
 * @param {string} [tag]
 * @returns {boolean}
 */
export function tryEnsureWasmMemoryCapacity(memory, neededBytes, tag = 'unknown') {
  return getPageBroker(memory).tryEnsureCapacity(neededBytes, tag).ok;
}
