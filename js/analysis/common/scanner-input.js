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

export { readU32LE } from '../../core/byte-view.js';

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

export const U64_MAX = 0xffffffffffffffffn;

// Zero is a null reference. Validate the slot before adding the signed
// displacement so neither step can wrap around the address space.
/** @param {bigint} dataVa @param {number} off @param {number} disp */
export function resolveRelative32Va(dataVa, off, disp) {
  if (disp === 0) return null;
  const uoff = BigInt(off);
  if (uoff > U64_MAX - dataVa) return null;
  const slotVa = dataVa + uoff;
  if (disp < 0) {
    const mag = BigInt(-disp);
    if (mag > slotVa) return null;
    return slotVa - mag;
  }
  const pos = BigInt(disp);
  if (pos > U64_MAX - slotVa) return null;
  return slotVa + pos;
}
