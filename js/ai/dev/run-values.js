// @ts-check
export function normalizeTimestamp(value) {
  const text = String(value);
  if (!Number.isFinite(Date.parse(text))) throw new TypeError(`Invalid timestamp: ${value}`);
  return text;
}

export function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
