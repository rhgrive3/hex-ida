// @ts-check
// A declared 128-bit integer result spans more than the one GP return value
// modeled by the JS projections. A wide-looking C type alone proves nothing
// about preservation of the upper bits. The native path owns its own proof.
export function markUnprovenArm64WideReturn(result, prototype, architecture) {
  if (!result || !['arm64', 'arm64e', 'arm64_32'].includes(architecture)) return result;
  // Strip only whole-token scalar qualifiers. Do not erase pointer, array,
  // or function declarators, which do not return a pair of GP integers.
  const tokens = typeof prototype?.returnType === 'string'
    ? prototype.returnType.trim().toLowerCase().split(/\s+/)
        .filter(token => !/^(?:const|volatile|restrict|__const|__const__|__volatile|__volatile__|__restrict|__restrict__|_atomic)$/.test(token))
    : [];
  const builtin = tokens.includes('__int128') && (tokens.length === 1 ||
    (tokens.length === 2 && tokens.some(token => token === 'signed' || token === 'unsigned')));
  const alias = tokens.length === 1 && /^(?:(?:__)?u?int128_t|u?int128)$/.test(tokens[0]);
  if (!builtin && !alias) return result;
  const prior = result.completeness ?? result.status?.completeness;
  const unavailable = result.unsupported === true || result.truncated === true ||
    result.status?.completeness === 'unsupported' || result.status?.completeness === 'truncated';
  return {
    ...result,
    partial: true,
    ...(!unavailable && (prior == null || prior === 'complete') ? { completeness:'partial' } : {}),
    lossReasons: [...new Set([
      ...(Array.isArray(result.lossReasons) ? result.lossReasons : []),
      ...(Array.isArray(result.status?.lossReasons) ? result.status.lossReasons : []),
      'unmodeled-arm64-wide-integer-return',
    ])],
  };
}
