// @ts-check
// Page metadata is exact only when the producer supplied a nonnegative
// safe integer. Keep numeric strings and null distinct from zero (#4153).
export function safeCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
