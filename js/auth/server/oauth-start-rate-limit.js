// @ts-check
import { AuthError, hash } from './primitives.js';

export const OAUTH_START_WINDOW_MS = 60_000;
export const OAUTH_START_MAX_REQUESTS = 30;
const BUCKET = 'oauth-start-window';
const NOT_AVAILABLE = 'oauth-start-rate-limit-unavailable';

function normalizeClientIp(value) {
  const raw = value?.trim();
  if (!raw || raw.length > 45) return null;
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(raw)
      && raw.split('.').every((part) => Number(part) <= 255)) return raw;
  if (!raw.includes(':') || !/^[0-9a-f:.]+$/i.test(raw)) return null;
  try {
    const canonical = new URL('http://[' + raw + ']/').hostname.slice(1, -1);
    // Map an IPv4-mapped IPv6 address to the same client key as its IPv4 form.
    const mapped = canonical.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (!mapped) return canonical;
    const high = Number.parseInt(mapped[1], 16), low = Number.parseInt(mapped[2], 16);
    return [high >>> 8, high & 255, low >>> 8, low & 255].join('.');
  } catch { return null; }
}

/** Use only Cloudflare's edge-provided client identity, not forwarding headers. */
export async function checkDistributedOAuthStartRateLimit(request, namespace) {
  const client = normalizeClientIp(request.headers.get('cf-connecting-ip'));
  if (!client || !namespace) throw new AuthError(NOT_AVAILABLE, 503);
  // No raw client address in object names, stored values, or diagnostic output.
  const key = await hash('hex-oauth-start-v1:' + client);
  let result;
  try {
    // #10174: older namespaces expose only idFromName/get. Consult the
    // same bucket once, never retry failed RPCs (oauth-start-rate-limit.test).
    const stub = typeof namespace.getByName === 'function'
      ? namespace.getByName(key) : namespace.get(namespace.idFromName(key));
    result = await stub.consume();
  } catch { throw new AuthError(NOT_AVAILABLE, 503); }
  if (result === null) return null;
  if (!Number.isSafeInteger(result) || result < 1 || result > OAUTH_START_WINDOW_MS / 1000) {
    throw new AuthError(NOT_AVAILABLE, 503);
  }
  return result;
}

function readBucket(value) {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value?.resetAt)
      || !Number.isSafeInteger(value?.count) || value.count < 1 || value.count > OAUTH_START_MAX_REQUESTS) {
    throw new Error('Invalid OAuth start limiter state.');
  }
  return value;
}

export function consumeOAuthStartWindow(storage, clock = Date.now) { // clock-ok: Durable Object alarms require Unix epoch milliseconds.
  return storage.transaction(async (txn) => {
    const previous = readBucket(await txn.get(BUCKET));
    const now = clock();
    if (!previous || previous.resetAt <= now) {
      const resetAt = now + OAUTH_START_WINDOW_MS;
      await txn.put(BUCKET, { count: 1, resetAt });
      await txn.setAlarm(resetAt);
      return null;
    }
    if (previous.count >= OAUTH_START_MAX_REQUESTS) {
      return Math.min(OAUTH_START_WINDOW_MS / 1000, Math.max(1, Math.ceil((previous.resetAt - now) / 1000)));
    }
    await txn.put(BUCKET, { count: previous.count + 1, resetAt: previous.resetAt });
    return null;
  });
}

export function pruneOAuthStartWindow(storage, clock = Date.now) { // clock-ok: compare persisted alarm deadlines across restarts.
  return storage.transaction(async (txn) => {
    const previous = readBucket(await txn.get(BUCKET));
    if (!previous) return;
    if (previous.resetAt <= clock()) await txn.delete(BUCKET);
    else await txn.setAlarm(previous.resetAt);
  });
}
