// @ts-check
import { fail } from '../../core/validation.js';

// ECMA-335 II.23.2. Unsigned encodings must be minimal (#7557). Signed
// array bounds perform the minimality check after interpreting the sign.
export function readCompressed(bytes, offset, code, checkMinimal = true) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length) fail(code);
  const b0 = bytes[offset];
  if ((b0 & 0x80) === 0) return { value:b0, next:offset + 1 };
  if ((b0 & 0xc0) === 0x80) {
    if (offset + 1 >= bytes.length) fail(code);
    const value = ((b0 & 0x3f) << 8) | bytes[offset + 1];
    if (checkMinimal && value < 0x80) fail(code);
    return { value, next:offset + 2 };
  }
  if ((b0 & 0xe0) === 0xc0) {
    if (offset + 3 >= bytes.length) fail(code);
    const value = ((b0 & 0x1f) * 0x1000000) + (bytes[offset + 1] << 16)
      + (bytes[offset + 2] << 8) + bytes[offset + 3];
    if (checkMinimal && value < 0x4000) fail(code);
    return { value, next:offset + 4 };
  }
  fail(code);
}

export function readCompressedUnsigned(bytes, offset, code) {
  if (!(bytes instanceof Uint8Array)) fail(code);
  return readCompressed(bytes, offset, code);
}

function readCompressedSigned(bytes, offset, code) {
  const parsed = readCompressed(bytes, offset, code, false);
  const width = parsed.next - offset;
  const u = parsed.value;
  let value;
  if (width === 1) {
    value = (u & 1) ? ((u >> 1) | ~0x3f) : (u >> 1);
  } else if (width === 2) {
    value = (u & 1) ? ((u >> 1) - 8192) : (u >> 1);
    if (value >= -64 && value <= 63) fail(code);
  } else {
    value = (u & 1) ? ((u >>> 1) - 268435456) : (u >>> 1);
    if (value >= -8192 && value <= 8191) fail(code);
  }
  return { next: parsed.next, value };
}

// The base metadata scan validates the shape without materializing its lists.
// Full type identity includes every size and signed lower bound (#7706).
export function parseArrayShape(bytes, offset, code, collect = true) {
  let parsed = readCompressed(bytes, offset, code);
  const rank = parsed.value;
  if (rank < 1) fail(code);
  parsed = readCompressed(bytes, parsed.next, code);
  const sizeCount = parsed.value;
  if (sizeCount > rank) fail(code);
  const sizes = collect ? [] : null;
  let pos = parsed.next;
  for (let i = 0; i < sizeCount; i++) {
    const size = readCompressed(bytes, pos, code);
    sizes?.push(size.value);
    pos = size.next;
  }
  parsed = readCompressed(bytes, pos, code);
  const lowerBoundCount = parsed.value;
  if (lowerBoundCount > rank) fail(code);
  const lowerBounds = collect ? [] : null;
  pos = parsed.next;
  for (let i = 0; i < lowerBoundCount; i++) {
    const bound = readCompressedSigned(bytes, pos, code);
    lowerBounds?.push(bound.value);
    pos = bound.next;
  }
  return { next: pos, shape: collect ? { rank, sizes, lowerBounds } : null };
}
