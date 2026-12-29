// @ts-check
import { AIError } from './schema.js';

// Staleness checks and approved mutations must validate identical bytes.
// Number coercion would accept strings, booleans and null (#6171).
function checkedBytes(value) {
  if (!Array.isArray(value) && !(value instanceof Uint8Array)) {
    throw new AIError('invalid_tool_call', 'Mutation bytes must be an Array or Uint8Array.');
  }
  const raw = Array.from(value);
  for (const byte of raw) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new AIError('invalid_tool_call', 'Mutation contains a non-byte value.');
    }
  }
  return raw;
}

export function proposalBytes(value) {
  return Array.from(checkedBytes(value));
}

export function byteArray(value) {
  return Uint8Array.from(checkedBytes(value));
}

export function equalBytes(a, b) {
  return a?.length === b?.length && Array.from(a).every((value, index) => value === b[index]);
}

export function proposalTarget(target) { return target && typeof target === 'object' ? { ...target } : { address: target }; }
