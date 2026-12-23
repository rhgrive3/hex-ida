import { AuthError } from './primitives.js';
import { HMAC_PURPOSES, derivePurposeHmacKey, hmacSha256 } from '../../userscript/hmac-key-derivation.js';

export const AI_CAPABILITY_HEADER = 'x-hex-ai-capability';
export const AI_CAPABILITY_AUDIENCE = 'hex-ai-provider';
export const AI_CAPABILITY_TTL_MS = 60_000;

const BUILD_ID = /^[A-Za-z0-9._~-]{8,128}$/;
const SUBJECT = /^[a-f0-9]{64}$/;

export async function mintAICapability({ signingKey, buildId, subject, now = Date.now(), sessionExpiresAt = Infinity } = {}) {
  const key = normalizeKey(signingKey);
  if (!key || !BUILD_ID.test(String(buildId || '')) || !SUBJECT.test(String(subject || ''))) throw new TypeError('ai-capability-config-invalid');
  const nowMs = Number(now);
  const sessionExpiryMs = Number(sessionExpiresAt);
  if (!Number.isFinite(nowMs) || Number.isNaN(sessionExpiryMs) || sessionExpiryMs <= nowMs) {
    throw new AuthError('unauthenticated', 401);
  }
  const issuedAt = Math.floor(nowMs / 1000);
  const expiryMs = Math.min(nowMs + AI_CAPABILITY_TTL_MS, sessionExpiryMs);
  const maxExpiresAt = issuedAt + Math.floor(AI_CAPABILITY_TTL_MS / 1000);
  const expiresAt = Math.min(maxExpiresAt, Math.max(issuedAt + 1, Math.floor(expiryMs / 1000)));
  const nonce = new Uint8Array(16); crypto.getRandomValues(nonce);
  // T03-3: separate HKDF keys for signing vs subject binding.
  const [signKey, subjectKey] = await Promise.all([
    derivePurposeHmacKey(key, HMAC_PURPOSES.AI_CAPABILITY_SIGN),
    derivePurposeHmacKey(key, HMAC_PURPOSES.AI_CAPABILITY_SUBJECT),
  ]);
  const sessionBinding = encodeBase64URL((await hmacSha256(`session:${subject}`, subjectKey)).slice(0, 16));
  const payload = {
    v: 1,
    aud: AI_CAPABILITY_AUDIENCE,
    bid: String(buildId),
    sid: sessionBinding,
    iat: issuedAt,
    exp: expiresAt,
    jti: encodeBase64URL(nonce),
  };
  const encoded = encodeBase64URL(new TextEncoder().encode(JSON.stringify(payload)));
  const signature = await hmacSha256(encoded, signKey);
  return { capability: `${encoded}.${encodeBase64URL(signature)}`, expiresAt: Math.min(expiresAt * 1000, sessionExpiryMs) };
}

/**
 * @param {unknown} value
 * @param {{ signingKey?: Uint8Array | null, buildId?: string, now?: number, subject?: string, requireSubject?: boolean, allowLegacyKey?: boolean }} [options]
 */
export async function verifyAICapability(value, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  // T03-2a: fail closed by requiring bound subject verification by default.
  const { signingKey, buildId, now = Date.now(), subject, requireSubject = true, allowLegacyKey = false } = opts;
  const key = normalizeKey(signingKey);
  if (!key || !BUILD_ID.test(String(buildId || '')) || typeof value !== 'string' || value.length > 2048) return null;
  const parts = value.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  let actual;
  try { actual = decodeBase64URL(parts[1]); } catch { return null; }
  const [signKey, subjectKey] = await Promise.all([
    derivePurposeHmacKey(key, HMAC_PURPOSES.AI_CAPABILITY_SIGN),
    derivePurposeHmacKey(key, HMAC_PURPOSES.AI_CAPABILITY_SUBJECT),
  ]);
  let usedLegacy = false;
  let sigValid = constantTimeBytes(await hmacSha256(parts[0], signKey), actual);
  if (!sigValid && allowLegacyKey) {
    sigValid = constantTimeBytes(await hmacSha256(parts[0], key), actual);
    if (sigValid) usedLegacy = true;
  }
  if (!sigValid) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64URL(parts[0])));
    const nowSeconds = Math.floor(Number(now) / 1000);
    if (payload?.v !== 1 || payload.aud !== AI_CAPABILITY_AUDIENCE || payload.bid !== buildId) return null;
    if (!/^[A-Za-z0-9_-]{22}$/.test(String(payload.sid || '')) || typeof payload.jti !== 'string' || payload.jti.length < 16 || payload.jti.length > 64) return null;
    if (!Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) || payload.exp <= nowSeconds || payload.iat > nowSeconds + 5 || payload.exp - payload.iat > Math.ceil(AI_CAPABILITY_TTL_MS / 1000)) return null;
    if (requireSubject || Object.hasOwn(opts, 'subject')) {
      if (typeof subject !== 'string' || !SUBJECT.test(subject)) return null;
      // Never mix legacy signature with derived subject binding or vice versa.
      const bindingKey = usedLegacy ? key : subjectKey;
      const expectedBinding = encodeBase64URL((await hmacSha256(`session:${subject}`, bindingKey)).slice(0, 16));
      let diff = 0;
      if (payload.sid.length !== expectedBinding.length) return null;
      for (let i = 0; i < payload.sid.length; i++) diff |= payload.sid.charCodeAt(i) ^ expectedBinding.charCodeAt(i);
      if (diff !== 0) return null;
    }
    return payload;
  } catch { return null; }
}

function normalizeKey(value) {
  if (!(value instanceof Uint8Array) || value.byteLength < 32) return null;
  return value;
}
function constantTimeBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]; return diff === 0;
}
function encodeBase64URL(bytes) {
  let binary = ''; for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}
function decodeBase64URL(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(value || ''))) throw new TypeError('invalid-base64url');
  const raw = String(value).replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(raw + '='.repeat((4 - raw.length % 4) % 4));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  // Reject non-canonical spellings (non-zero unused trailing bits). Otherwise
  // one signed token has several accepted encodings.
  if (encodeBase64URL(bytes) !== String(value)) throw new TypeError('non-canonical-base64url');
  return bytes;
}
