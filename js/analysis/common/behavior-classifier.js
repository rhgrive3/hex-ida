// @ts-check

export const BEHAVIOR_CATEGORY = Object.freeze({
  NONE: 0,
  DRAIN: 1,
  ACCUM: 2,
  RATIO: 3,
  CRYPTO: 4,
  ACCESSOR: 5,
});

export function makeInvalidBehaviorResult({ truncated = false, unsupportedArch = false } = {}) {
  return {
    valid: false,
    drainScore: 0,
    accumScore: 0,
    ratioScore: 0,
    cryptoScore: 0,
    accessorScore: 0,
    topCategory: BEHAVIOR_CATEGORY.NONE,
    insnCount: 0,
    flags: 0,
    engine: 'js',
    truncated,
    unsupportedArch,
  };
}

/** @param {number} count @param {number} weight */
export function satMul1000(count, weight) {
  if (count <= 0 || weight <= 0) return 0;
  const prod = count * weight;
  return prod > 1000 ? 1000 : prod;
}
