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
