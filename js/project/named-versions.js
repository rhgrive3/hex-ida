// @ts-check
// Browser storage only. The existing project serializer owns the schema and byte limit.
import { serializeHexProject, encodedByteLength } from './index.js';
import { MAX_PROJECT_BYTES } from './limits.js';
import { NOTES_STORE_PROJECTS } from '../platform/notes-idb.js';

const encoder = new TextEncoder();
const MAX_VERSIONS = 32;
const MAX_UNIQUE_BYTES = 4 * MAX_PROJECT_BYTES;
const key = (owner, kind, id = '') => JSON.stringify(['hex.named-versions.v1', owner, kind, id]);
const fail = code => Object.assign(new Error(code), { code });
const sections = new Set(['user', 'analysis', 'navigation', 'findings']);

async function digest(bytes) {
  const sum=await globalThis.crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(sum), x=>x.toString(16).padStart(2,'0')).join('');
}

// Split at stable collection boundaries: changing one comment does not copy the
// names, findings or the rest of the project. Raw file bytes are never involved.
export function serializeVersionProject(project) {
  // Named local versions restore the document, never the reader's global
  // display preferences. Portable .hexproj import/export keeps its own policy.
  return serializeHexProject({...project,analysis:{...project.analysis,settings:{}}},{compact:true});
}
export async function packVersion(text) {
  if (typeof text !== 'string' || text.length > MAX_PROJECT_BYTES || encodedByteLength(text) > MAX_PROJECT_BYTES)
    throw fail('HEX_PROJECT_TOO_LARGE');
  const raw = JSON.parse(text);
  if (raw.format !== 'hexproj' || !raw.binary?.hash || raw.binary.embedded !== false) throw fail('HEX_VERSION_INVALID');
  const values = [];
  for (const [field, value] of Object.entries(raw)) {
    if (sections.has(field)) {
      for (const [sub, entry] of Object.entries(value)) values.push([[field, sub], entry]);
      if (!Object.keys(value).length) values.push([[field], value]);
    } else values.push([[field], value]);
  }
  const unique = new Map(), refs = [];
  for (const [path, value] of values) {
    const payload = JSON.stringify(value), bytes = encoder.encode(payload);
    const hash = await digest(bytes);
    refs.push({ path, hash, bytes: bytes.length });
    unique.set(hash, payload);
  }
  return { refs, unique, manifestDigest:await digest(encoder.encode(JSON.stringify(refs))) };
}

export function unpackVersion(refs, parts) {
  const raw = Object.create(null), whole = new Set();
  for (const { path, hash } of refs) {
    const payload = parts.get(hash);
    if (!Array.isArray(path) || ![1,2].includes(path.length) || typeof payload !== 'string') throw fail('HEX_VERSION_INCOMPLETE');
    if (path.length === 2 && (!sections.has(path[0]) || whole.has(path[0]))) throw fail('HEX_VERSION_INCOMPLETE');
    if (path.length === 1) whole.add(path[0]);
    const dest = path.length === 2 ? (raw[path[0]] ??= Object.create(null)) : raw;
    const field = path[path.length - 1];
    if (Object.hasOwn(dest, field)) throw fail('HEX_VERSION_INCOMPLETE');
    dest[field] = JSON.parse(payload);
  }
  return JSON.stringify(raw);
}

const heads = rows => rows.map(({ id, name, at }) => ({ id, name, at }));
const refsByHash = rows => new Map(rows.flatMap(row => row.refs.map(r => [r.hash, r.bytes])));
function namedTransaction(db, owner, mode, guard, run) {
  if (!owner) throw fail('HEX_WORKSPACE_STALE');
  return new Promise((resolve, reject) => {
    guard();
    const tx = db.transaction(NOTES_STORE_PROJECTS, mode), store = tx.objectStore(NOTES_STORE_PROJECTS);
    let result, cause;
    const abort = err => { cause = err; tx.abort(); };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(cause || tx.error || fail('HEX_VERSION_STORAGE'));
    const get = store.get(key(owner, 'manifest'));
    get.onsuccess = () => {
      try {
        guard();
        run(store, get.result?.versions || [], value => { result = value; }, abort);
      } catch (err) { abort(err); }
    };
  });
}
export const listVersions = (db, owner, guard) => namedTransaction(db, owner, 'readonly', guard,
  (_store, rows, done) => done(heads(rows)));

export function saveVersion(db, owner, name, packed, guard) {
  const label = String(name || '').trim();
  if (!label || label.length > 80) throw fail('HEX_VERSION_NAME');
  const id = crypto.randomUUID(), at = Date.now(); // clock-ok: user-visible save timestamp only.
  return namedTransaction(db, owner, 'readwrite', guard, (store, rows, done) => {
    if (rows.length >= MAX_VERSIONS) throw fail('HEX_VERSION_FULL');
    const prior = refsByHash(rows), next = [{ id, name: label, at, refs:packed.refs, manifestDigest:packed.manifestDigest }, ...rows];
    if ([...refsByHash(next).values()].reduce((sum, n) => sum + n, 0) > MAX_UNIQUE_BYTES) throw fail('HEX_VERSION_FULL');
    for (const [hash, payload] of packed.unique) {
      if (!prior.has(hash)) store.put({projectKey:key(owner,'part',hash), payload});
    }
    store.put({projectKey:key(owner,'manifest'), versions:next});
    done(heads(next));
  });
}

export async function readVersion(db, owner, id, guard) {
  const {refs,parts,manifestDigest}=await namedTransaction(db, owner, 'readonly', guard, (store, rows, done, abort) => {
    const row = rows.find(entry => entry.id === id);
    if (!row) throw fail('HEX_VERSION_MISSING');
    if (!Array.isArray(row.refs) || !row.refs.length || row.refs.length>256 || row.refs.some(r =>
        !r || !Array.isArray(r.path) || ![1,2].includes(r.path.length) || r.path.some(k=>typeof k!=='string'||k.length>100) ||
        !/^[a-f0-9]{64}$/.test(r.hash) || !Number.isSafeInteger(r.bytes) || r.bytes<0) ||
        row.refs.reduce((sum,r)=>sum+r.bytes,0)>MAX_PROJECT_BYTES) throw fail('HEX_VERSION_INCOMPLETE');
    const hashes = refsByHash([row]), parts = new Map();
    for (const hash of hashes.keys()) {
      const req = store.get(key(owner, 'part', hash));
      req.onsuccess = () => {
        try {
          if (typeof req.result?.payload !== 'string' || req.result.payload.length>hashes.get(hash)) throw fail('HEX_VERSION_INCOMPLETE');
          parts.set(hash, req.result.payload);
          if (parts.size === hashes.size) done({refs:row.refs,parts,manifestDigest:row.manifestDigest});
        } catch (err) { abort(err); }
      };
    }
  });
  // WebCrypto is asynchronous: verify outside the completed IDB transaction.
  if (await digest(encoder.encode(JSON.stringify(refs)))!==manifestDigest) throw fail('HEX_VERSION_INCOMPLETE');
  const sizes=new Map(refs.map(r=>[r.hash,r.bytes]));
  for (const [hash,payload] of parts) {
    const bytes=encoder.encode(payload);
    if(bytes.length!==sizes.get(hash) || await digest(bytes)!==hash)throw fail('HEX_VERSION_INCOMPLETE');
  }
  guard();
  const raw=unpackVersion(refs,parts);
  if(raw.length>MAX_PROJECT_BYTES || encodedByteLength(raw)>MAX_PROJECT_BYTES)throw fail('HEX_PROJECT_TOO_LARGE');
  return raw;
}

export function deleteVersion(db, owner, id, guard) {
  return namedTransaction(db, owner, 'readwrite', guard, (store, rows, done) => {
    const next = rows.filter(row => row.id !== id);
    if (next.length === rows.length) throw fail('HEX_VERSION_MISSING');
    const live = refsByHash(next);
    for (const hash of refsByHash(rows).keys()) if (!live.has(hash)) store.delete(key(owner, 'part', hash));
    if (next.length) store.put({projectKey:key(owner,'manifest'), versions:next});
    else store.delete(key(owner,'manifest'));
    done(heads(next));
  });
}
