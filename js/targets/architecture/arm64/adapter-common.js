// @ts-check
// Keep these helpers independent of the emulator and the WASM bridge so the
// signature, thunk and slicing adapters can also load on their own.
export function arm64CodeBytes(codeBytes) {
  return codeBytes instanceof Uint8Array ? codeBytes : new Uint8Array(codeBytes || 0);
}

export function signExtend(val, bits) {
  const shift = 32 - bits;
  return (val << shift) >> shift;
}

export function signExtendBig(val, bits) {
  return BigInt.asIntN(bits, BigInt(val));
}

export function isPrintableAscii(byte) {
  return (byte >= 0x20 && byte <= 0x7e) || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

export function evalCond(cond, flags, fallback = false) {
  const { N, Z, C, V } = flags;
  switch (cond & 0xf) {
    case 0x0: return Z === 1;
    case 0x1: return Z === 0;
    case 0x2: return C === 1;
    case 0x3: return C === 0;
    case 0x4: return N === 1;
    case 0x5: return N === 0;
    case 0x6: return V === 1;
    case 0x7: return V === 0;
    case 0x8: return C === 1 && Z === 0;
    case 0x9: return C === 0 || Z === 1;
    case 0xa: return N === V;
    case 0xb: return N !== V;
    case 0xc: return Z === 0 && N === V;
    case 0xd: return Z === 1 || N !== V;
    case 0xe: return true;
    case 0xf: return true;
    default: return fallback;
  }
}
