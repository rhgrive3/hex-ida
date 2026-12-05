// @ts-check
const LOSS = 'unmodeled-arm64-simd-int-to-fp';

function isScalarSimdIntegerToFp(word) {
  // A64 scalar AdvSIMD SCVTF/UCVTF (S/D source and result register views).
  // The GP-source scalar instructions have a different encoding.
  return word != null && ((word & 0xdfbffc00) >>> 0) === 0x5e21d800;
}

function usesScalarSimdIntegerToFp(insn) {
  const word = insn?.word;
  const encoded = Number.isInteger(word) && word >= 0 && word <= 0xffffffff;
  const bytes = insn?.rawBytes ?? insn?.bytes;
  const hasBytes = (bytes instanceof Uint8Array || Array.isArray(bytes)) &&
    bytes.length === 4 && bytes.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255);
  if (encoded || hasBytes) {
    // A64 instruction bytes are little-endian, irrespective of data endian.
    return (encoded && isScalarSimdIntegerToFp(word)) ||
      (hasBytes && isScalarSimdIntegerToFp(bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)));
  }
  // A decoded-only row must distinguish register banks too. Do not block the
  // GP form or guess from the mnemonic in the absence of operand evidence.
  const mnemonic = insn?.mn ?? insn?.mnemonic;
  if (typeof mnemonic !== 'string' || !/^(?:scvtf|ucvtf)$/i.test(mnemonic) || insn?.parseError) return false;
  if (Array.isArray(insn?.ops) && insn.ops.length === 2) {
    const [dst, src] = insn.ops;
    return dst?.k === 'reg' && dst.cls === 'fp' && src?.k === 'reg' && src.cls === 'fp' &&
      (dst.bits === 32 || dst.bits === 64) && src.bits === dst.bits;
  }
  const operands = [insn?.operands, insn?.ops, insn?.opStr].find(value => typeof value === 'string');
  return operands !== undefined &&
    /^\s*([sd])(?:[0-9]|[12][0-9]|3[01])\s*,\s*\1(?:[0-9]|[12][0-9]|3[01])\s*$/i.test(operands);
}

// The JS scalar renderer cannot yet recover the integer view of a SIMD
// input (including after an S-register write). A numeric conversion of a
// C float or a guessed function prototype would be misleading executable C.
export function withholdUnmodeledArm64SimdConversion(result, instructions, arch) {
  // Successful native calls return before these publication routes. A flag
  // copied from a caller-supplied compatibility snapshot is not native proof.
  if (!result || !['arm64', 'arm64e', 'arm64_32'].includes(arch) ||
      !Array.isArray(instructions) || !instructions.some(usesScalarSimdIntegerToFp)) return result;
  const truncated = result.truncated === true || result.completeness === 'truncated' ||
    result.status?.completeness === 'truncated';
  return {
    pseudocode:'',
    lines:[],
    sourceMap:[],
    warnings:[...(Array.isArray(result.warnings) ? result.warnings : []), LOSS],
    evidence:[],
    semantic:false,
    ...(result.aborted === true ? { aborted:true } : {}),
    ...(truncated
      ? { truncated:true, completeness:'truncated' }
      : { unsupported:true, completeness:'unsupported' }),
    lossReasons:[...new Set([
      ...(Array.isArray(result.lossReasons) ? result.lossReasons : []),
      ...(Array.isArray(result.status?.lossReasons) ? result.status.lossReasons : []),
      LOSS,
    ])],
  };
}
