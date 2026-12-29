// @ts-check
export function rotateRightElement(value, amount, widthBits) {
  const width = BigInt(widthBits);
  const shift = BigInt(amount % widthBits);
  const mask = (1n << width) - 1n;
  if (shift === 0n) return value & mask;
  return ((value >> shift) | (value << (width - shift))) & mask;
}

export function replicateElement(value, elementBits, widthBits) {
  let result = 0n;
  for (let offset = 0; offset < widthBits; offset += elementBits) result |= value << BigInt(offset);
  return BigInt.asUintN(widthBits, result);
}

export function singleWideMoveEncodable(pattern, widthBits) {
  const value = BigInt.asUintN(widthBits, pattern);
  const widthMask = (1n << BigInt(widthBits)) - 1n;
  for (let shift = 0; shift < widthBits; shift += 16) {
    const laneMask = 0xffffn << BigInt(shift);
    if ((value & (widthMask ^ laneMask)) === 0n) return true;
    const inverted = (~value) & widthMask;
    if ((inverted & (widthMask ^ laneMask)) === 0n) return true;
  }
  return false;
}
