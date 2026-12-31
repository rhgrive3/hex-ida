// @ts-check
// Readers of the relocated words published by relocatedPointerSlots()
// (elf-relocation-target.js). Kept apart from the loader so the main thread
// can use them without fetching the ELF parser.

/** @import { relocatedPointerSlots } from './elf-relocation-target.js' */
/** @import { cxxRuntimeSlots } from './cxx-runtime-slots.js' */

/**
 * Optional loader columns on image slices and the data sections they supply.
 * @typedef {{
 *   relocatedSlots?: NonNullable<ReturnType<typeof relocatedPointerSlots>>,
 *   cxxRuntimeSlots?: NonNullable<ReturnType<typeof cxxRuntimeSlots>>
 * }} LoaderSlots
 */

/** Index of the first slot at or after `address`. */
function lowerBound(addresses, address) {
  let lo = 0, hi = addresses.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (addresses[mid] < address) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** Slot indexes [first, last) with an address in [from, to]. */
export function relocatedSlotRange(slots, from, to) {
  return [lowerBound(slots.addresses, from), lowerBound(slots.addresses, to + 1n)];
}

/** The pointer the loader leaves at `address`, or null when no slot covers it. */
export function relocatedPointerAt(slots, address, raw = 0n) {
  if (!slots || typeof address !== 'bigint') return null;
  const i = lowerBound(slots.addresses, address);
  if (i >= slots.addresses.length || slots.addresses[i] !== address) return null;
  const value = slots.values[i] + (slots.inPlace[i] ? raw : 0n);
  return BigInt.asUintN(slots.bytes * 8, value);
}

/**
 * Rewrite the slots of `bytes`, which starts at `va`, to what the loader leaves
 * at the image's preferred address. The caller must own `bytes`: a cached page
 * is also what the hex view shows. In-place addends come from `file`, the
 * unmodified bytes, so overlapping sections cannot add one twice.
 */
export function writeRelocatedPointers(bytes, va, slots, file = bytes) {
  if (!slots || !(bytes instanceof Uint8Array) || typeof va !== 'bigint') return;
  const { addresses, values, inPlace, bytes:width, littleEndian } = slots;
  const last = va + BigInt(bytes.length) - BigInt(width);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const original = new DataView(file.buffer, file.byteOffset, file.byteLength);
  for (let i = lowerBound(addresses, va); i < addresses.length && addresses[i] <= last; i += 1) {
    const at = Number(addresses[i] - va);
    if (width === 8) view.setBigUint64(at, values[i], littleEndian);
    else view.setUint32(at, (Number(values[i]) + (inPlace[i] ? original.getUint32(at, littleEndian) : 0)) >>> 0, littleEndian);
  }
}
