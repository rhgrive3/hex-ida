// @ts-check
import { DebugAdapterError } from '../debug/adapter.js';

export const COMPLETENESS_RANK = Object.freeze({ unsupported: 0, truncated: 1, partial: 2, bounded: 3, complete: 4 });

/** @param {unknown} value @param {string} code @param {string} [message] */
export function required(value, code, message) {
  if (typeof value !== 'string') throw new DebugAdapterError(code, message || code);
  const text = value.trim();
  if (!text) throw new DebugAdapterError(code, message || code);
  return text;
}
