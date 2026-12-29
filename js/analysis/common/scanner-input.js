// @ts-check

// Keep the original backing store, including the byte range of non-byte views.
/** @param {unknown} bytes */
export function toU8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return null;
}

/** @param {{engine?: unknown, _engine?: unknown}} opts */
export function normalizeEngineOpts(opts) {
  if (!opts || typeof opts !== 'object') return null;
  if (opts.engine != null && opts._engine == null) {
    return { ...opts, _engine: opts.engine };
  }
  return opts;
}

/** @param {{__heap_base?: number | {value: number}}} ex */
export function getStandaloneHeapBase(ex) {
  const hb = ex.__heap_base;
  let base = 65536;
  if (typeof hb === 'number' && Number.isFinite(hb) && (hb >>> 0) > 0) {
    base = hb >>> 0;
  } else if (hb && typeof hb !== 'number' && typeof hb.value === 'number' && Number.isFinite(hb.value) && (hb.value >>> 0) > 0) {
    base = hb.value >>> 0;
  }
  return ((base + 7) & ~7) >>> 0;
}

/** @param {Uint8Array} u8 @param {number} off */
export function readU32LE(u8, off) {
  return (
    u8[off]
    | (u8[off + 1] << 8)
    | (u8[off + 2] << 16)
    | (u8[off + 3] << 24)
  ) >>> 0;
}

/** @param {number} v */
export function popcount8(v) {
  let x = v & 0xFF;
  let c = 0;
  while (x) {
    x &= (x - 1);
    c++;
  }
  return c;
}
