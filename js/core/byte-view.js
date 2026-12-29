// @ts-check
// Callers establish the available byte range before reading a word.
/** @param {Uint8Array} u8 @param {number} off */
export function readU32LE(u8, off) {
  return (
    u8[off]
    | (u8[off + 1] << 8)
    | (u8[off + 2] << 16)
    | (u8[off + 3] << 24)
  ) >>> 0;
}
