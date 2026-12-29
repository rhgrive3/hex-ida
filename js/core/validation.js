// @ts-check
export function fail(code) { throw new TypeError(code); }

export function object(value, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code);
  return value;
}

export function array(value, code) {
  if (!Array.isArray(value)) fail(code);
  return value;
}

export function nonEmpty(value, code) {
  if (typeof value !== 'string') fail(code);
  const text = value.trim();
  if (!text) fail(code);
  return text;
}

export function nonNegativeInteger(value, code) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail(code);
  return value;
}

export function positiveInteger(value, code) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) fail(code);
  return value;
}

export function optionalPositiveInteger(value, code) {
  return value == null ? null : positiveInteger(value, code);
}

export function enumValue(value, set, code) {
  const text = nonEmpty(value, code);
  if (!set.has(text)) fail(code);
  return text;
}

export function assertAllowedKeys(input, allowed, code) {
  for (const key of Object.keys(input)) if (!allowed.has(key)) fail(`${code}:${key}`);
}

// Signed machine values accept BigInt literal forms, but never coerce objects.
// Address and mapping callers retain their own grammar and sign checks.
/** @param {unknown} value */
export function exactIntegerOrNull(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  try { return BigInt(value.trim()); } catch { return null; }
}

// Display and evidence lists stringify entries before filtering. Canonical
// identity lists instead require non-empty strings at the source.
export function sortedStringValues(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(String).filter(Boolean))].sort();
}

// Status and artifact IDs require primitive strings. Type constraints supply
// their own normalizer for the legacy coercible evidence IDs.
export function sortedIds(values, code, normalize = nonEmpty) {
  if (values == null) return [];
  if (!Array.isArray(values)) fail(code);
  return [...new Set(values.map((value) => normalize(value, code)))].sort();
}

export function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
