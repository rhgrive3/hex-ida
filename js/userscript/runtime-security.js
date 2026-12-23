import { HMAC_PURPOSES, derivePurposeHmacKey, hmacSha256 } from './hmac-key-derivation.js';

export function validateRuntimeBootstrap(input, { buildId } = {}) {
  if (!input || typeof input !== 'object') return 'invalid-bootstrap-request';
  if (!tokenString(input.nonce, 16, 128) || !tokenString(input.requestId, 12, 128) || !tokenString(input.sessionIdentity, 12, 128)) return 'invalid-identity';
  if (!/^2\.0\.\d{1,10}$/.test(String(input.loaderVersion || ''))) return 'unsupported-loader';
  if (input.buildId !== buildId) return 'wrong-build';
  const jwk = input.clientPublicKey;
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !tokenString(jwk.x, 20, 128) || !tokenString(jwk.y, 20, 128)) return 'invalid-client-key';
  return null;
}

export async function signRuntimeSession(payload, signingKey) {
  const encoded = encodeBase64URL(utf8(JSON.stringify(payload)));
  const derivedKey = await derivePurposeHmacKey(signingKey, HMAC_PURPOSES.RUNTIME_SESSION);
  const signature = await hmacSha256(encoded, derivedKey);
  return `${encoded}.${encodeBase64URL(signature)}`;
}

export async function verifyRuntimeSession(value, signingKey, { now = Date.now(), requireUnexpired = true, allowLegacyKey = false } = {}) {
  const parts = String(value).split('.'); if (parts.length !== 2) return null;
  // #5206: a malformed Base64URL signature part throws InvalidCharacterError
  // from atob(); authentication failure must be reported as null (403 path),
  // never as an escaping exception (500 path). The payload decode below is
  // already inside its own try.
  let actual;
  try { actual = decodeBase64URL(parts[1]); } catch { return null; }
  // One signed session has exactly one accepted spelling: reject signatures
  // whose unused trailing Base64URL bits are non-zero.
  if (encodeBase64URL(actual) !== parts[1]) return null;
  // T03-3: verify against the HKDF purpose-separated key first; only allow the
  // legacy raw master key during rollover when explicitly permitted.
  let derivedKey;
  try { derivedKey = await derivePurposeHmacKey(signingKey, HMAC_PURPOSES.RUNTIME_SESSION); } catch { return null; }
  let verified = constantTimeBytes(await hmacSha256(parts[0], derivedKey), actual);
  if (!verified && allowLegacyKey) {
    verified = constantTimeBytes(await hmacSha256(parts[0], signingKey), actual);
  }
  if (!verified) return null;
  try {
    if (!parts[0]) return null;
    const payloadBytes = decodeBase64URL(parts[0]);
    if (encodeBase64URL(payloadBytes) !== parts[0]) return null;
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (payload?.v !== 1 || !tokenString(payload.sid, 8, 128) || !tokenString(payload.bid, 8, 128) || !tokenString(payload.rid, 8, 128)) return null;
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
    if (requireUnexpired && (!Number.isFinite(now) || payload.exp <= Math.floor(now / 1000))) return null;
    return payload;
  } catch { return null; }
}

export function publicRuntimeManifest(value) { const { assetPath: _private, ...safe } = value || {}; return safe; }
export function encodeBase64URL(bytes) { let binary = ''; for (const value of bytes) binary += String.fromCharCode(value); return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, ''); }
export function decodeBase64URL(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
    throw new Error('Invalid Base64URL encoding');
  }
  const raw = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(raw + '='.repeat((4 - raw.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
export function constantTimeBytes(a, b) { if (a.length !== b.length) return false; let diff = 0; for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]; return diff === 0; }

function tokenString(value, min, max) { return typeof value === 'string' && value.length >= min && value.length <= max && /^[A-Za-z0-9._~-]+$/.test(value); }
function utf8(value) { return new TextEncoder().encode(String(value)); }
