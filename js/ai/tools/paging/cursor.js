function fnv1a(text, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function randomSecret() {
  try {
    if (globalThis.crypto?.getRandomValues) {
      const bytes = new Uint32Array(4);
      globalThis.crypto.getRandomValues(bytes);
      return Array.from(bytes, (n) => n.toString(36)).join('-');
    }
  } catch {}
  // clock-ok: cursor ID suffix / pagination TTL expiry
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function macFor(secret, body) {
  const a = fnv1a(`${secret}\u0000${body}`, 0x811c9dc5);
  const b = fnv1a(`${body}\u0000${secret}`, 0x9e3779b9);
  return `${a.toString(36).padStart(7, '0')}${b.toString(36).padStart(7, '0')}`;
}

function encodeBody(value) {
  return encodeURIComponent(JSON.stringify(value));
}

function decodeBody(value) {
  return JSON.parse(decodeURIComponent(value));
}

export class CursorCodec {
  constructor({ secret = randomSecret(), maxAgeMs = 30 * 60 * 1000 } = {}) {
    this.secret = String(secret);
    this.maxAgeMs = Math.max(1000, Number(maxAgeMs) || 30 * 60 * 1000);
  }

  encode(payload) {
    // clock-ok: cursor ID suffix / pagination TTL expiry
    const body = encodeBody({ ...payload, issuedAt: Date.now() });
    return `c1.${body}.${macFor(this.secret, body)}`;
  }

  decode(cursor, { bindingKey = null, kind = null } = {}) {
    const text = String(cursor || '');
    const first = text.indexOf('.');
    const last = text.lastIndexOf('.');
    if (!text.startsWith('c1.') || first !== 2 || last <= first + 1) throw new Error('invalid-cursor');
    const body = text.slice(first + 1, last);
    const mac = text.slice(last + 1);
    if (!mac || mac !== macFor(this.secret, body)) throw new Error('invalid-cursor');
    let payload;
    try { payload = decodeBody(body); } catch { throw new Error('invalid-cursor'); }
    if (!payload || typeof payload !== 'object') throw new Error('invalid-cursor');
    if (kind != null && payload.kind !== kind) throw new Error('cursor-kind-mismatch');
    if (bindingKey != null && payload.bindingKey !== bindingKey) throw new Error('stale-cursor');
    const issuedAt = Number(payload.issuedAt || 0);
    // clock-ok: cursor ID suffix / pagination TTL expiry
    if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > this.maxAgeMs || issuedAt - Date.now() > 60_000) {
      throw new Error('stale-cursor');
    }
    return payload;
  }
}

const IDENTITY_DEPTH_LIMIT = 1024;

export function stableSerialize(value, depth = 0, ancestors = null) {
  if (depth > IDENTITY_DEPTH_LIMIT) throw new TypeError('identity-serialize-depth-limit');
  if (typeof value === 'bigint') return JSON.stringify(`0x${value.toString(16)}`);
  if (value === undefined) return 'undefined';
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const path = enterAncestorPath(value, ancestors);
    try {
      return `[${value.map((item) => stableSerialize(item, depth + 1, path)).join(',')}]`;
    } finally {
      path.delete(value);
    }
  }
  if (typeof value === 'object') {
    const path = enterAncestorPath(value, ancestors);
    try {
      const keys = Object.keys(value).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key], depth + 1, path)}`).join(',')}}`;
    } finally {
      path.delete(value);
    }
  }
  return JSON.stringify(String(value));
}

function enterAncestorPath(value, ancestors) {
  const path = ancestors || new Set();
  if (path.has(value)) throw new TypeError('identity-serialize-cycle');
  path.add(value);
  return path;
}

export function shortHash(value) {
  const text = typeof value === 'string' ? value : stableSerialize(value);
  const a = fnv1a(text, 0x811c9dc5);
  const b = fnv1a(text, 0x9e3779b9);
  return `${a.toString(36).padStart(7, '0')}${b.toString(36).padStart(7, '0')}`;
}
