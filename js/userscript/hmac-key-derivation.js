// @ts-check
// Purpose-separated HMAC-SHA256 key derivation via HKDF-SHA256 (RFC 5869).
// Keeps runtime session tokens, AI capability signatures, and AI capability
// subject bindings cryptographically domain-separated even when bootstrapped
// from one master signing secret.

export const HMAC_PURPOSES = Object.freeze({
  RUNTIME_SESSION: 'hex-hmac-v1:runtime-session',
  AI_CAPABILITY_SIGN: 'hex-hmac-v1:ai-capability-sign',
  AI_CAPABILITY_SUBJECT: 'hex-hmac-v1:ai-capability-subject',
});

const HKDF_ZERO_SALT = new Uint8Array(32);

/**
 * @param {Uint8Array} rawMasterKey
 * @param {string} purpose
 */
export async function derivePurposeHmacKey(rawMasterKey, purpose) {
  if (!(rawMasterKey instanceof Uint8Array) || rawMasterKey.byteLength < 32) {
    throw new TypeError('hkdf-master-key-invalid');
  }
  if (typeof purpose !== 'string' || !purpose) {
    throw new TypeError('hkdf-purpose-invalid');
  }
  const baseKey = await crypto.subtle.importKey('raw', /** @type {BufferSource} */ (rawMasterKey), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_ZERO_SALT,
      info: new TextEncoder().encode(purpose),
    },
    baseKey,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * @param {unknown} value
 * @param {Uint8Array} rawKey
 */
export async function hmacSha256(value, rawKey) {
  const key = await crypto.subtle.importKey('raw', /** @type {BufferSource} */ (rawKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(value))));
}
