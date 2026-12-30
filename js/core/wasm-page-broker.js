// @ts-check
/**
 * Central JS WASM Page Broker (Phase 8a).
 *
 * Sole authorized owner of `WebAssembly.Memory.prototype.grow` and
 * post-grow `memory.buffer` view re-acquisition across `js/`.
 */

import { isRetiredEngine, isUnifiedEngineMemory } from './wasm-scratch.js';
import { WASM_MAX_MEMORY_BYTES } from './budgets/runtime-profile.js';

export const WASM_PAGE_BYTES = 65536;
/** Linear-memory ceiling of the unified engine (scripts/build-wasm.mjs). */
export { WASM_MAX_MEMORY_BYTES };
export const DEFAULT_MOBILE_SOFT_LIMIT_BYTES = WASM_MAX_MEMORY_BYTES;
export const DEFAULT_DESKTOP_SOFT_LIMIT_BYTES = WASM_MAX_MEMORY_BYTES;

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

const MAX_WASM32_ADDR = 0xffffffff;

/**
 * @param {number} value
 * @param {number} align
 * @returns {number}
 */
function alignUp(value, align) {
  const aligned = Math.ceil(value / align) * align;
  if (!Number.isSafeInteger(aligned) || aligned < 0 || aligned > MAX_WASM32_ADDR) {
    throw makeBrokerError('WASM_MEMORY_OVERFLOW', `Aligned pointer ${aligned} overflows 32-bit WASM address space`);
  }
  return aligned;
}

// REG-WASM-RETIRED (tests/wasm-trap-recovery.test.mjs): a lease may
// outlive a trapped engine. Refuse every new view, including no-grow reads.
function assertLive(memory) {
  if (isRetiredEngine(memory)) {
    throw makeBrokerError('WASM_ENGINE_RETIRED', 'WASM memory belongs to a retired engine');
  }
}

export class WasmPageBroker {
  /**
   * @param {WebAssembly.Memory} memory
   * @param {{ heapBase?: number, softLimitBytes?: number }} [opts]
   */
  constructor(memory, opts = {}) {
    assertLive(memory);
    if (!memory || typeof memory.grow !== 'function' || !memory.buffer) {
      throw makeBrokerError('WASM_MEMORY_INVALID', 'WasmPageBroker requires a valid WebAssembly.Memory');
    }
    this._memory = memory;
    // #9993: capacity-only calls can create the singleton before the module
    // reserves its pages. Zero means "choose a base on the first lease".
    this._heapBase = Number.isFinite(opts.heapBase) && /** @type {number} */ (opts.heapBase) > 0
      ? alignUp(/** @type {number} */ (opts.heapBase), 8)
      : 0;
    // REG-WASM-PROFILE (tests/wasm-memory-ceiling.test.mjs): a 256 MiB
    // override cannot raise the unified module above its linker maximum.
    // A08-20 (tests/audit-fix-lane07.test.mjs): standalone memories
    // can have a different maximum and accept larger explicit budgets.
    this._maxBytes = isUnifiedEngineMemory(memory) ? WASM_MAX_MEMORY_BYTES : MAX_WASM32_ADDR + 1;
    this._softLimitBytes =
      Number.isFinite(opts.softLimitBytes) && /** @type {number} */ (opts.softLimitBytes) >= WASM_PAGE_BYTES
        ? Math.min(this._maxBytes, /** @type {number} */ (opts.softLimitBytes))
        : DEFAULT_MOBILE_SOFT_LIMIT_BYTES;
    this._generation = 0;
    this._lastBuffer = memory.buffer;
    this._cursor = this._heapBase;
    /** @type {Set<{ ptr: number, len: number, tag: string, released: boolean }>} */
    this._activeLeases = new Set();
  }

  _syncGeneration() {
    assertLive(this._memory);
    const cur = this._memory.buffer;
    if (cur !== this._lastBuffer) {
      this._lastBuffer = cur;
      this._generation += 1;
    }
  }

  /** @returns {ArrayBuffer} */
  get buffer() {
    this._syncGeneration();
    return this._memory.buffer;
  }

  /** @returns {number} */
  get byteLength() {
    this._syncGeneration();
    return this._memory.buffer.byteLength;
  }

  /** @returns {number} */
  get generation() {
    this._syncGeneration();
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
    this._softLimitBytes = Math.min(this._maxBytes, Math.floor(limitBytes));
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
    this._syncGeneration();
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
      if (this._memory.buffer.byteLength >= needed) {
        this._lastBuffer = this._memory.buffer;
        this._generation += 1;
        return this._memory.buffer;
      }
      throw makeBrokerError(
        'WASM_MEMORY_GROW_FAILED',
        `WASM memory.grow(${deltaPages}) failed for ${tag}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { tag, requestedBytes: needed, softLimitBytes: this._softLimitBytes },
      );
    }
    if (typeof prevPages === 'number' && prevPages < 0) {
      if (this._memory.buffer.byteLength >= needed) {
        this._lastBuffer = this._memory.buffer;
        this._generation += 1;
        return this._memory.buffer;
      }
      throw makeBrokerError(
        'WASM_MEMORY_GROW_FAILED',
        `WASM memory.grow(${deltaPages}) returned ${prevPages} for ${tag}`,
        { tag, requestedBytes: needed, softLimitBytes: this._softLimitBytes },
      );
    }
    this._lastBuffer = this._memory.buffer;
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
    if (!Number.isInteger(align) || align < 1 || (align & (align - 1)) !== 0 || align > WASM_PAGE_BYTES) {
      throw makeBrokerError('WASM_MEMORY_INVALID_ALIGN', `Invalid lease alignment: ${align}`, { tag });
    }
    const base = this._heapBase || Math.max(WASM_PAGE_BYTES, this.byteLength);
    const ptr = alignUp(this._cursor || base, align);
    if (ptr === 0) {
      throw makeBrokerError('WASM_MEMORY_OVERFLOW', `Lease "${tag}" resolved to null pointer 0`, { tag });
    }
    const end = ptr + size;
    if (!Number.isSafeInteger(end) || end > MAX_WASM32_ADDR) {
      throw makeBrokerError('WASM_MEMORY_OVERFLOW', `Lease "${tag}" end ${end} overflows 32-bit WASM address space`, { tag, requestedBytes: size });
    }
    this.ensureCapacity(end, tag);
    this._heapBase = base;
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
        return broker.buffer;
      },
      /** @returns {Uint8Array} */
      u8() {
        assertActive();
        return new Uint8Array(broker.buffer, ptr, size);
      },
      /** @returns {Uint32Array} */
      u32() {
        assertActive();
        if ((ptr & 3) !== 0) {
          throw makeBrokerError('WASM_MEMORY_UNALIGNED', `Lease "${tag}" ptr ${ptr} is not 4-byte aligned for u32()`, { tag });
        }
        return new Uint32Array(broker.buffer, ptr, size >>> 2);
      },
      /** @returns {DataView} */
      dataView() {
        assertActive();
        return new DataView(broker.buffer, ptr, size);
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
  assertLive(memory);
  let broker = BROKERS.get(memory);
  if (!broker) {
    broker = new WasmPageBroker(memory, opts);
    BROKERS.set(memory, broker);
  } else {
    if (Number.isFinite(opts?.heapBase) && /** @type {number} */ (opts.heapBase) > 0) {
      const requestedBase = alignUp(/** @type {number} */ (opts.heapBase), 8);
      if (requestedBase > broker._heapBase) {
        broker._heapBase = requestedBase;
        if (broker._cursor < broker._heapBase) {
          broker._cursor = broker._heapBase;
        }
      }
    }
    if (Number.isFinite(opts?.softLimitBytes) && /** @type {number} */ (opts.softLimitBytes) > broker._softLimitBytes) {
      broker.setSoftLimitBytes(/** @type {number} */ (opts.softLimitBytes));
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
  return !isRetiredEngine(memory) && getPageBroker(memory).tryEnsureCapacity(neededBytes, tag).ok;
}
