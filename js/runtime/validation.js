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

export function optionalText(value) {
  return value == null ? null : String(value);
}

export function isSharedArrayBuffer(value) {
  return typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer;
}

export function invalidExternalSignal() {
  return new DebugAdapterError('invalid-signal', 'signal must be AbortSignal-compatible');
}

// #4300 platform operations capture a pre-abort reason and coerce aborted.
// #4331 provider operations require a boolean and defer reason access until
// cancellation. Read each caller-owned getter once, in the original order.
/** @param {any} value @param {'platform' | 'provider'} [policy] */
export function externalSignalAuthority(value, policy = 'provider') {
  if (value == null) return null;
  if (typeof value !== 'object' && typeof value !== 'function') throw invalidExternalSignal();
  let addEventListener, removeEventListener, aborted, reason;
  try {
    addEventListener = value.addEventListener;
    removeEventListener = value.removeEventListener;
    aborted = value.aborted;
    if (policy === 'platform' && aborted) reason = value.reason;
  } catch {
    throw invalidExternalSignal();
  }
  if (typeof addEventListener !== 'function' || typeof removeEventListener !== 'function') throw invalidExternalSignal();
  if (policy === 'platform') {
    return { signal: value, addEventListener, removeEventListener, aborted: !!aborted, reason: reason ?? 'cancelled' };
  }
  if (typeof aborted !== 'boolean') throw invalidExternalSignal();
  return { signal: value, addEventListener, removeEventListener, aborted };
}

export function currentSignalAborted(authority) {
  let aborted;
  try { aborted = authority.signal.aborted; }
  catch { throw invalidExternalSignal(); }
  if (typeof aborted !== 'boolean') throw invalidExternalSignal();
  return aborted;
}
