/**
 * HEX-DB Session Persistence & Auto-Restore
 *
 * Persists user-authored edits (renames, types, comments, vars, bookmarks,
 * deletion tombstones, v2 recovery deltas) and lightweight analysis metadata
 * into a dedicated HEX-DB shard (`session_state`, non-colliding with OPFS
 * `delta_wal.hdb`) keyed by `session:v1:${binaryKey}`.
 *
 * Contracts:
 * - Zero synchronous I/O on construction or `attachBinary()` (preserves
 *   `loaderOpenLatency +0 ms`).
 * - Non-destructive restore: never overwrites existing `app.notes` /
 *   `app.bookmarks` / v2 delta entries, respects `NoteStore._snapshotState`
 *   (`'tombstone'` skips, `'valid'` supplements only `0x...` types + bookmarks
 *   + v2Delta + meta), never pollutes `NoteStore._localDirty` (writes directly
 *   to Maps rather than `setName`/`setComment`), and prevents resurrection of
 *   deleted notes/types/bookmarks via tombstones and `localDirty*` sets.
 * - Defers restore when `app.notes === EMPTY_NOTES` until `hex:notes-attached`.
 * - Enforces 512 KiB UTF-8 payload cap before `hexdb.put()`.
 */

import { folderFields } from '../../project/limits.js';
import { EMPTY_NOTES } from '../../names.js';
import { recordFallback } from '../../core/wasm-telemetry.js';

export const STACK_MAP_KEY_RE = /^((?:0x[0-9a-f]+|\d+))(?::(sp|fp)(?::(-?(?:0x[0-9a-f]+|\d+)))?)?$/i;

export function parseSignedIntOrHex(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^-0x[0-9a-f]+$/i.test(s)) {
    const n = -Number(s.slice(1));
    return Number.isSafeInteger(n) ? n : null;
  }
  if (/^(?:0x[0-9a-f]+|-?\d+)$/i.test(s)) {
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

const isBlank = (v) => v == null || String(v).trim() === '';
const FP_REL_FLAG = 8; // HEX_STACK_FLAG_FP_REL

// REG-RECOVERY-CANONICAL: file import, bundle import, session restore and the
// workbench each read recovery records, but the registries read canonical
// fields only. Without one shared form, `0x1000:fp:16` with slotFlags 0 replaced
// the SP slot at 16, `offset: 12` restored as shift 0, and a blank `fnVa` hid a
// valid address. Canonical fields win; aliases and map keys only fill gaps.
// Regression: tests/audit-t02-export-overlay.test.mjs.
function canonicalRecoveryRecord(kind, record, key = null) {
  const out = { ...record };
  for (const field of ['fnVa', 'funcVa']) if (field in out && isBlank(out[field])) delete out[field];
  if (kind === 'customAbis') {
    if (out.funcVa == null && out.fnVa == null && key != null) out.funcVa = key;
  } else if (kind === 'stackSlotOverrides') {
    const m = key == null ? null : STACK_MAP_KEY_RE.exec(key);
    if (m && out.funcVa == null && out.fnVa == null) out.funcVa = m[1];
    const fpFlag = (Number(out.slotFlags ?? 0) & FP_REL_FLAG) !== 0;
    if (out.fpRel === undefined && (m?.[2] || fpFlag)) out.fpRel = fpFlag || m[2].toLowerCase() === 'fp';
    const parsed = parseSignedIntOrHex(out.offset) ?? parseSignedIntOrHex(m?.[3]);
    if (out.spOffset == null && parsed !== null) out.spOffset = parsed;
    if (out.fpRel && out.slotFlags != null) out.slotFlags = (Number(out.slotFlags) | FP_REL_FLAG) >>> 0;
  } else if (kind === 'shiftedPtrs') {
    if (typeof out.varKey !== 'string' || isBlank(out.varKey)) {
      const varKey = typeof out.key === 'string' && !isBlank(out.key) ? out.key : key;
      if (varKey != null) out.varKey = varKey;
    }
    const parsed = parseSignedIntOrHex(out.offset);
    if (out.shiftOffset == null && parsed !== null) out.shiftOffset = parsed;
  }
  return out;
}

/**
 * Array or keyed-map collection to an array of canonical records. Entries that
 * are not records are kept, so validators can still report them.
 * @param {'customAbis' | 'stackSlotOverrides' | 'shiftedPtrs'} kind
 * @param {unknown} collection
 * @returns {any[]}
 */
export function canonicalRecoveryCollection(kind, collection) {
  const one = (value, key) => (isPlainObject(value) ? canonicalRecoveryRecord(kind, value, key) : value);
  if (Array.isArray(collection)) return collection.map((value) => one(value, null));
  if (!isPlainObject(collection)) return [];
  return Object.entries(collection)
    .filter(([key]) => !UNSAFE_KEYS.has(key))
    .map(([key, value]) => one(value, key));
}

export const SESSION_SHARD = 'session_state';
export const SESSION_SCHEMA_VERSION = 1;
export const MAX_SESSION_BYTES = 512 * 1024;
export const DEFAULT_SESSION_DEBOUNCE_MS = 800;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const NOTE_KIND_TO_SECTION = Object.freeze({
  name: 'names',
  names: 'names',
  comment: 'comments',
  comments: 'comments',
  type: 'types',
  types: 'types',
  var: 'vars',
  vars: 'vars',
});

export function sessionStorageKey(binaryKey) {
  return `session:v1:${String(binaryKey ?? '')}`;
}

function toBigIntSafe(raw) {
  if (raw == null) return null;
  if (typeof raw === 'bigint') return raw >= 0n ? raw : null;
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    try {
      const b = BigInt(s);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  return null;
}

function toBookmarkDecimalKey(raw) {
  const big = toBigIntSafe(raw);
  return big == null ? null : big.toString(10);
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function mapToPlainObject(map) {
  const out = {};
  if (!(map instanceof Map)) return out;
  for (const [k, v] of map.entries()) {
    const ks = String(k);
    if (UNSAFE_KEYS.has(ks)) continue;
    if (typeof v === 'string' && v.length > 0) {
      out[ks] = v;
    }
  }
  return out;
}

function serializeBookmarks(bookmarkStore) {
  if (!bookmarkStore) return [];
  const rawList = typeof bookmarkStore.list === 'function'
    ? bookmarkStore.list()
    : (bookmarkStore.items instanceof Map ? Array.from(bookmarkStore.items.values()) : []);
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const big = toBigIntSafe(item.addr);
    if (big == null) continue;
    out.push({
      addr: `0x${big.toString(16)}`,
      name: item.name != null && String(item.name).trim() ? String(item.name).trim().slice(0, 120) : null,
      note: item.note != null ? String(item.note).slice(0, 500).trim() : '',
      ...folderFields(item.folder),
      tag: item.tag != null ? String(item.tag).slice(0, 40).trim() : '',
      createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : 0,
    });
  }
  return out;
}

function hydrateBookmarkItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const big = toBigIntSafe(raw.addr);
  if (big == null) return null;
  return {
    addr: big,
    name: raw.name != null && String(raw.name).trim() ? String(raw.name).trim().slice(0, 120) : null,
    note: raw.note != null ? String(raw.note).slice(0, 500).trim() : '',
    ...folderFields(raw.folder),
    tag: raw.tag != null ? String(raw.tag).slice(0, 40).trim() : '',
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
  };
}

function sanitizeKeyArray(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (item == null) continue;
    const s = String(item);
    if (!s || UNSAFE_KEYS.has(s)) continue;
    out.push(s);
  }
  return out;
}

export function encodeSessionSnapshot(snapshot, { maxBytes = MAX_SESSION_BYTES } = {}) {
  const cap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_SESSION_BYTES;
  const replacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
  let bytes;
  try {
    bytes = TEXT_ENCODER.encode(JSON.stringify(snapshot, replacer));
  } catch (err) {
    return { ok: false, bytes: null, reason: 'serialize_error', error: err };
  }
  if (bytes.byteLength <= cap) {
    return { ok: true, bytes, byteLength: bytes.byteLength, trimmedMeta: false };
  }
  if (snapshot && typeof snapshot === 'object' && snapshot.meta != null) {
    try {
      const withoutMeta = { ...snapshot, meta: null };
      const trimmedBytes = TEXT_ENCODER.encode(JSON.stringify(withoutMeta, replacer));
      if (trimmedBytes.byteLength <= cap) {
        return { ok: true, bytes: trimmedBytes, byteLength: trimmedBytes.byteLength, trimmedMeta: true };
      }
      return { ok: false, bytes: null, reason: 'payload_too_large', byteLength: trimmedBytes.byteLength };
    } catch (err) {
      return { ok: false, bytes: null, reason: 'serialize_error', error: err };
    }
  }
  return { ok: false, bytes: null, reason: 'payload_too_large', byteLength: bytes.byteLength };
}

export function decodeSessionSnapshot(raw) {
  if (raw == null) return null;
  let bytes = null;
  if (raw instanceof Uint8Array) {
    bytes = raw;
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (typeof raw === 'string') {
    if (raw.length === 0 || raw.length > MAX_SESSION_BYTES * 2) return null;
    if (TEXT_ENCODER.encode(raw).byteLength > MAX_SESSION_BYTES * 2) return null;
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) && parsed.version === SESSION_SCHEMA_VERSION ? parsed : null;
    } catch {
      return null;
    }
  } else {
    return null;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SESSION_BYTES * 2) return null;
  try {
    const text = TEXT_DECODER.decode(bytes);
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed) || parsed.version !== SESSION_SCHEMA_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

function makeEmptyTombstones() {
  return {
    names: new Set(),
    comments: new Set(),
    types: new Set(),
    vars: new Set(),
    bookmarks: new Set(),
  };
}

function makeZeroCounts() {
  return { renames: 0, types: 0, comments: 0, vars: 0, bookmarks: 0, v2Delta: 0 };
}

function mergeV2DeltaNonDestructive(current, incoming) {
  if (!isPlainObject(incoming)) return { merged: null, addedCount: 0 };
  const base = isPlainObject(current) ? current : {};
  let addedCount = 0;

  const displayHints = {};
  if (isPlainObject(base.displayHints)) {
    for (const [k, v] of Object.entries(base.displayHints)) {
      if (!UNSAFE_KEYS.has(k)) displayHints[k] = v;
    }
  }
  if (isPlainObject(incoming.displayHints)) {
    for (const [k, v] of Object.entries(incoming.displayHints)) {
      if (UNSAFE_KEYS.has(k)) continue;
      if (!Object.prototype.hasOwnProperty.call(displayHints, k)) {
        displayHints[k] = v;
        addedCount++;
      }
    }
  }

  const pinnedMasks = {};
  if (isPlainObject(base.pinnedMasks)) {
    for (const [k, v] of Object.entries(base.pinnedMasks)) {
      if (!UNSAFE_KEYS.has(k)) pinnedMasks[k] = v;
    }
  }
  if (isPlainObject(incoming.pinnedMasks)) {
    for (const [k, v] of Object.entries(incoming.pinnedMasks)) {
      if (UNSAFE_KEYS.has(k)) continue;
      if (!Object.prototype.hasOwnProperty.call(pinnedMasks, k)) {
        pinnedMasks[k] = v;
        addedCount++;
      }
    }
  }

  // AUDIT-T02-MAP-KEYS: recovery collections may be arrays or keyed maps.
  // Regression: tests/audit-t02-export-overlay.test.mjs
  const mergeArray = (baseColl, incColl, keyFn, kind = null) => {
    const entries = (coll) => (kind ? canonicalRecoveryCollection(kind, coll) : (Array.isArray(coll) ? coll : []))
      .filter((x) => x && typeof x === 'object' && !Array.isArray(x))
      .map((x) => ({ ...x }));
    const out = entries(baseColl);
    const seen = new Set(out.map(keyFn));
    for (const item of entries(incColl)) {
      const k = keyFn(item);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
      addedCount++;
    }
    return out;
  };
  // The registries key functions by numeric address: 0x1000 and 4096 are one.
  const functionId = (o) => {
    const va = o?.funcVa ?? o?.fnVa ?? '';
    try { return String(va).trim() ? BigInt(va).toString() : ''; } catch { return String(va); }
  };

  const manualSegments = mergeArray(
    base.manualSegments,
    incoming.manualSegments,
    (s) => `${String(s?.startVa ?? '')}|${String(s?.size ?? s?.byteLen ?? 0)}|${String(s?.name ?? '')}`,
  );
  const funcChunks = mergeArray(
    base.funcChunks,
    incoming.funcChunks,
    (c) => `${String(c?.ownerVa ?? c?.ownerFnVa ?? c?.funcVa ?? '')}|${String(c?.startVa ?? '')}|${String(c?.endVa ?? '')}`,
  );
  const customAbis = mergeArray(
    base.customAbis,
    incoming.customAbis,
    functionId,
    'customAbis',
  );
  // AUDIT-T02-STACK-FP-REL: C++ keys stack overrides by (fn_va, fp_rel, sp_offset)
  // (cpp/src/recovery/custom_abi_spec.cpp: stack_key_less / HEX_STACK_FLAG_FP_REL = 8).
  // Regression: tests/audit-t02-export-overlay.test.mjs
  const stackFpRelBit = (o) => (o?.fpRel || ((Number(o?.slotFlags ?? 0) & FP_REL_FLAG) !== 0) ? 1 : 0);
  const stackSlotOverrides = mergeArray(
    base.stackSlotOverrides,
    incoming.stackSlotOverrides,
    (o) => `${functionId(o)}|${stackFpRelBit(o)}|${String(o?.spOffset ?? '')}`,
    'stackSlotOverrides',
  );
  // One spec per (function, variable) in ShiftedPtrRegistry: a snapshot with
  // another offset must not replace the live one.
  const shiftedPtrs = mergeArray(
    base.shiftedPtrs,
    incoming.shiftedPtrs,
    (p) => `${functionId(p)}|${String(p?.varKey ?? '').trim()}`,
    'shiftedPtrs',
  );

  if (addedCount === 0) return { merged: null, addedCount: 0 };
  return {
    merged: {
      displayHints,
      pinnedMasks,
      manualSegments,
      funcChunks,
      customAbis,
      stackSlotOverrides,
      shiftedPtrs,
    },
    addedCount,
  };
}

export class HexDbSessionPersistence {
  constructor(options = {}) {
    this._app = options.app || null;
    this._getHexdb = typeof options.getHexdb === 'function'
      ? options.getHexdb
      : () => options.hexdb || null;
    this._exportV2Delta = typeof options.exportV2Delta === 'function' ? options.exportV2Delta : null;
    this._importV2Delta = typeof options.importV2Delta === 'function' ? options.importV2Delta : null;
    this._exportMeta = typeof options.exportMeta === 'function' ? options.exportMeta : null;
    this._onRestoreMeta = typeof options.onRestoreMeta === 'function' ? options.onRestoreMeta : null;
    this._enqueueHexdbOp = typeof options.enqueueHexdbOp === 'function' ? options.enqueueHexdbOp : null;
    this._debounceMs = Number.isFinite(Number(options.debounceMs)) && Number(options.debounceMs) >= 0
      ? Number(options.debounceMs)
      : DEFAULT_SESSION_DEBOUNCE_MS;
    this._maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : MAX_SESSION_BYTES;
    this._eventTarget = options.eventTarget !== undefined
      ? options.eventTarget
      : (typeof globalThis.document !== 'undefined' ? globalThis.document : null);
    this._dispatchEventImpl = typeof options.dispatchEvent === 'function'
      ? options.dispatchEvent
      : null;
    this._onSaveError = typeof options.onSaveError === 'function'
      ? options.onSaveError
      : null;

    this._binaryKey = null;
    this._disposed = false;
    this._isRestoring = false;
    this._saveTimer = null;
    this._dirtyPending = false;
    this._lastSaveError = null;
    // The database lifecycle queue may not have started a requested write yet.
    this._queuedSaves = new Set();
    this._saveGeneration = 0;

    this._localDirtyKeys = new Set();
    this._localDirtyBookmarks = new Set();
    this._localDirtyV2Delta = false;
    this._tombstones = makeEmptyTombstones();
    this._bookmarksCleared = false;
    this._notesCleared = false;
    this._pendingSnapshot = null;

    this._unsubNotes = null;
    this._subscribedNotesRef = null;
    this._unsubBookmarks = null;
    this._subscribedBookmarksRef = null;
    this._eventsBound = false;

    this._onTypeChanged = (ev) => this._handleTypeChanged(ev?.detail ?? ev);
    this._onNotesAttached = () => this._handleNotesAttached();
  }

  get lastSaveError() {
    return this._lastSaveError;
  }

  get binaryKey() {
    return this._binaryKey;
  }

  get disposed() {
    return this._disposed;
  }

  hasPendingSave() {
    return Boolean(!this._disposed && this._binaryKey &&
      (this._saveTimer != null || this._dirtyPending || this._queuedSaves.size > 0));
  }

  _clearSaveTimer() {
    if (this._saveTimer != null) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
  }

  _bindDocumentEvents() {
    if (this._eventsBound || !this._eventTarget || typeof this._eventTarget.addEventListener !== 'function') {
      return;
    }
    this._eventTarget.addEventListener('hex:type-changed', this._onTypeChanged);
    this._eventTarget.addEventListener('hex:notes-attached', this._onNotesAttached);
    this._eventsBound = true;
  }

  _unbindDocumentEvents() {
    if (!this._eventsBound || !this._eventTarget || typeof this._eventTarget.removeEventListener !== 'function') {
      this._eventsBound = false;
      return;
    }
    try { this._eventTarget.removeEventListener('hex:type-changed', this._onTypeChanged); } catch { recordFallback('session-persistence:catch_L382'); /* ignore */ }
    try { this._eventTarget.removeEventListener('hex:notes-attached', this._onNotesAttached); } catch { recordFallback('session-persistence:catch_L383'); /* ignore */ }
    this._eventsBound = false;
  }

  _detachStoreSubscriptions() {
    this._saveGeneration++;
    this._queuedSaves.clear();
    if (typeof this._unsubNotes === 'function') {
      try { this._unsubNotes(); } catch { recordFallback('session-persistence:catch_L389'); /* ignore */ }
    }
    this._unsubNotes = null;
    this._subscribedNotesRef = null;

    if (typeof this._unsubBookmarks === 'function') {
      try { this._unsubBookmarks(); } catch { recordFallback('session-persistence:catch_L395'); /* ignore */ }
    }
    this._unsubBookmarks = null;
    this._subscribedBookmarksRef = null;
  }

  _attachNotesSubscription() {
    const notes = this._app?.notes;
    if (notes === this._subscribedNotesRef) return;
    if (typeof this._unsubNotes === 'function') {
      try { this._unsubNotes(); } catch { recordFallback('session-persistence:catch_L405'); /* ignore */ }
      this._unsubNotes = null;
      this._subscribedNotesRef = null;
    }
    // Even an empty or read-only store identifies this document until reattachment.
    this._subscribedNotesRef = notes;
    if (!notes || notes === EMPTY_NOTES || typeof notes.subscribe !== 'function') return;
    this._unsubNotes = notes.subscribe((ev) => this._handleNotesChange(ev));
  }

  _attachBookmarksSubscription() {
    const bookmarks = this._app?.bookmarks;
    if (bookmarks === this._subscribedBookmarksRef) return;
    if (typeof this._unsubBookmarks === 'function') {
      try { this._unsubBookmarks(); } catch { recordFallback('session-persistence:catch_L418'); /* ignore */ }
      this._unsubBookmarks = null;
      this._subscribedBookmarksRef = null;
    }
    this._subscribedBookmarksRef = bookmarks;
    if (!bookmarks || typeof bookmarks.subscribe !== 'function') return;
    this._unsubBookmarks = bookmarks.subscribe((ev) => this._handleBookmarkChange(ev));
  }

  _handleNotesChange(ev) {
    if (this._disposed || this._isRestoring || !this._binaryKey || !ev) return;
    if (ev.remote || ev.kind === 'remote-sync') return;
    if (ev.kind === 'clear') {
      this._notesCleared = true;
      this._dirtyPending = true;
      this.scheduleSave();
      return;
    }
    const section = NOTE_KIND_TO_SECTION[ev.kind];
    if (!section) return;
    const rawKey = ev.detail?.key;
    if (rawKey != null) {
      const k = String(rawKey);
      if (!UNSAFE_KEYS.has(k)) {
        this._localDirtyKeys.add(`${section}:${k}`);
        const val = ev.detail?.value;
        if (val == null || val === '') {
          this._tombstones[section].add(k);
        } else {
          this._tombstones[section].delete(k);
        }
      }
    }
    this._dirtyPending = true;
    this.scheduleSave();
  }

  _handleBookmarkChange(ev) {
    if (this._disposed || this._isRestoring || !this._binaryKey || !ev) return;
    const type = ev.type;
    if (type === 'restore') return;
    if (type === 'clear') {
      this._bookmarksCleared = true;
      this._tombstones.bookmarks.clear();
      this._dirtyPending = true;
      this.scheduleSave();
      return;
    }
    if (type === 'folders') {
      for (const addr of ev.addrs) {
        const key = toBookmarkDecimalKey(addr);
        this._localDirtyBookmarks.add(key);
        this._tombstones.bookmarks.delete(key);
      }
      this._dirtyPending = true;
      this.scheduleSave();
      return;
    }
    if (type === 'add' || type === 'update') {
      const k = toBookmarkDecimalKey(ev.addr ?? ev.item?.addr);
      if (k) {
        this._localDirtyBookmarks.add(k);
        this._tombstones.bookmarks.delete(k);
      }
      this._dirtyPending = true;
      this.scheduleSave();
      return;
    }
    if (type === 'remove') {
      const k = toBookmarkDecimalKey(ev.addr ?? ev.item?.addr);
      if (k) {
        this._localDirtyBookmarks.add(k);
        this._tombstones.bookmarks.add(k);
      }
      this._dirtyPending = true;
      this.scheduleSave();
    }
  }

  _handleTypeChanged(detail) {
    if (this._disposed || this._isRestoring || !this._binaryKey || !detail || typeof detail !== 'object') {
      return;
    }
    const deletedKeys = Array.isArray(detail.deletedKeys) ? detail.deletedKeys : [];
    const updatedKeys = Array.isArray(detail.updatedKeys) ? detail.updatedKeys : [];
    const deletedKeySet = new Set();
    for (const rawKey of deletedKeys) {
      if (rawKey == null) continue;
      const k = String(rawKey);
      if (!k || UNSAFE_KEYS.has(k)) continue;
      deletedKeySet.add(k);
      this._localDirtyKeys.add(`types:${k}`);
      this._tombstones.types.add(k);
    }
    for (const rawKey of updatedKeys) {
      if (rawKey == null) continue;
      const k = String(rawKey);
      if (!k || UNSAFE_KEYS.has(k)) continue;
      this._localDirtyKeys.add(`types:${k}`);
      if (!deletedKeySet.has(k)) {
        this._tombstones.types.delete(k);
      }
    }
    if (detail.addr != null) {
      const k = typeof detail.addr === 'bigint'
        ? `0x${detail.addr.toString(16)}`
        : String(detail.addr);
      if (k && !UNSAFE_KEYS.has(k)) {
        this._localDirtyKeys.add(`types:${k}`);
        if (detail.afterType == null || detail.afterType === '') {
          this._tombstones.types.add(k);
        } else if (!deletedKeySet.has(k)) {
          this._tombstones.types.delete(k);
        }
      }
    }
    this._dirtyPending = true;
    this.scheduleSave();
  }

  _handleNotesAttached() {
    if (this._disposed || !this._binaryKey) return;
    this._attachNotesSubscription();
    this._attachBookmarksSubscription();
    const pending = this._pendingSnapshot;
    if (!pending) return;
    if (pending.binaryKey !== this._binaryKey) {
      this._pendingSnapshot = null;
      return;
    }
    const notes = this._app?.notes;
    if (!notes || notes === EMPTY_NOTES) return;
    this._pendingSnapshot = null;
    const restored=this.applySessionSnapshot(pending.snapshot, { binaryKey: pending.binaryKey });
    if(restored?.then) void restored.catch(error=>{ recordFallback('session-persistence:notes-seed-failed',error); });
  }

  _emitRestoredEvent(binaryKey, counts) {
    const detail = { binaryKey, counts: { ...counts } };
    if (this._dispatchEventImpl) {
      try { this._dispatchEventImpl('hex:session-restored', detail); } catch { recordFallback('session-persistence:catch_L547'); /* ignore */ }
      return;
    }
    if (this._eventTarget && typeof this._eventTarget.dispatchEvent === 'function') {
      try {
        const EvCtor = typeof globalThis.CustomEvent === 'function' ? globalThis.CustomEvent : null;
        const ev = EvCtor ? new EvCtor('hex:session-restored', { detail }) : { type: 'hex:session-restored', detail };
        this._eventTarget.dispatchEvent(ev);
      } catch { recordFallback('session-persistence:catch_L555'); /* ignore */ }
    }
  }

  _notifySaveFailure(detail) {
    const payload = {
      binaryKey: detail.binaryKey ?? this._binaryKey,
      reason: detail.reason || 'save_failed',
      byteLength: detail.byteLength,
      error: detail.error ?? null,
      at: Date.now(),
    };
    this._lastSaveError = payload;
    recordFallback(`session-persistence:save_failed:${payload.reason}`);
    if (this._onSaveError) {
      try { this._onSaveError(payload); } catch { recordFallback('session-persistence:onSaveError_threw'); }
    }
    if (this._dispatchEventImpl) {
      try { this._dispatchEventImpl('hex:session-save-error', payload); } catch { recordFallback('session-persistence:dispatchSaveError_threw'); }
      return;
    }
    if (this._eventTarget && typeof this._eventTarget.dispatchEvent === 'function') {
      try {
        const EvCtor = typeof globalThis.CustomEvent === 'function' ? globalThis.CustomEvent : null;
        const ev = EvCtor ? new EvCtor('hex:session-save-error', { detail: payload }) : { type: 'hex:session-save-error', detail: payload };
        this._eventTarget.dispatchEvent(ev);
      } catch { recordFallback('session-persistence:emitSaveError_threw'); }
    }
  }

  attachBinary(binaryKey) {
    if (this._disposed || !binaryKey) return;
    const key = String(binaryKey);
    if (this._binaryKey === key) {
      this._attachNotesSubscription();
      this._attachBookmarksSubscription();
      this._bindDocumentEvents();
      return;
    }
    this._clearSaveTimer();
    this._dirtyPending = false;
    this._lastSaveError = null;
    this._binaryKey = key;
    this._localDirtyKeys.clear();
    this._localDirtyBookmarks.clear();
    this._localDirtyV2Delta = false;
    this._tombstones = makeEmptyTombstones();
    this._bookmarksCleared = false;
    this._notesCleared = false;
    this._pendingSnapshot = null;

    this._detachStoreSubscriptions();
    this._attachNotesSubscription();
    this._attachBookmarksSubscription();
    this._bindDocumentEvents();
  }

  detachBinary() {
    this._clearSaveTimer();
    this._dirtyPending = false;
    this._lastSaveError = null;
    this._binaryKey = null;
    this._pendingSnapshot = null;
    this._localDirtyKeys.clear();
    this._localDirtyBookmarks.clear();
    this._localDirtyV2Delta = false;
    this._tombstones = makeEmptyTombstones();
    this._bookmarksCleared = false;
    this._notesCleared = false;
    this._detachStoreSubscriptions();
  }

  notifyDeltaChanged() {
    if (this._disposed || this._isRestoring || !this._binaryKey) return;
    this._localDirtyV2Delta = true;
    this._dirtyPending = true;
    this.scheduleSave();
  }

  scheduleSave() {
    if (this._disposed || this._isRestoring || !this._binaryKey) return;
    this._dirtyPending = true;
    this._clearSaveTimer();
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      void this.flush().catch(() => {
        recordFallback('session-persistence:scheduled_flush_rejected');
      });
    }, this._debounceMs);
    this._saveTimer?.unref?.();
  }

  // #10298 REG-SESSION-ONLY-OWNER: dirty drafts in explicitly unbacked
  // stores have no primary snapshot to merge or replace. Keep their session
  // capture and per-entry, non-destructive restore independent of the primary
  // seed gate. Ordinary memo-only pending backups retain their stricter path.
  _sessionOnlyNotes(notes) {
    return notes !== EMPTY_NOTES && notes?.hasSessionOnlyNotesMirror === true &&
      notes.canCaptureNotesMirror !== false;
  }

  _mirrorReady(attachedStores) {
    const notes = attachedStores ? this._subscribedNotesRef : this._app?.notes;
    return notes?.canCaptureNotesMirror !== false && (this._sessionOnlyNotes(notes) ||
      notes?.canRestoreNotesFromMirror !== false || notes.hasAuthoritativeNoteSnapshot === true);
  }

  _pendingNotesMirrorReady(attachedStores) {
    const notes = attachedStores ? this._subscribedNotesRef : this._app?.notes;
    return notes?.canCapturePendingNotesMirror === true && !this._notesCleared &&
      !this._bookmarksCleared && !this._localDirtyBookmarks.size && !this._localDirtyV2Delta &&
      [...this._localDirtyKeys].every(k=>k.startsWith('comments:'));
  }

  _pendingNotesMirrorSnapshot(snapshot) {
    return {
      version:snapshot.version, binaryKey:snapshot.binaryKey, updatedAt:snapshot.updatedAt,
      notes:{comments:snapshot.notes.comments},
      tombstones:{comments:snapshot.tombstones.comments},
    };
  }

  captureSnapshot({ binaryKey = this._binaryKey, attachedStores = false, automaticNotes = false } = {}) {
    const key = binaryKey != null ? String(binaryKey) : '';
    // A pending edit belongs to the stores attached to its key. App may already
    // have cleared or replaced its stores before the workbench flushes them.
    const notes = attachedStores ? this._subscribedNotesRef : this._app?.notes;
    const hasRealNotes = Boolean(notes && notes !== EMPTY_NOTES);
    const entries = (key) => (automaticNotes ? notes?.persistenceEntries?.(key) : null) ?? notes?.[key];
    const notesPayload = {
      names: hasRealNotes ? mapToPlainObject(entries('names')) : {},
      comments: hasRealNotes ? mapToPlainObject(entries('comments')) : {},
      types: hasRealNotes ? mapToPlainObject(entries('types')) : {},
      vars: hasRealNotes ? mapToPlainObject(entries('vars')) : {},
    };
    const bookmarks = serializeBookmarks(attachedStores ? this._subscribedBookmarksRef : this._app?.bookmarks);
    const v2Delta = this._exportV2Delta ? this._exportV2Delta() : null;
    const meta = this._exportMeta ? this._exportMeta() : null;

    // REG-SESSION-PREATTACH-DELETE (#10298, tests/ordinary-session-persistence-regressions.test.mjs):
    // edits before attachBinary never reached our listener. Carry explicit
    // deletes into both save paths without changing the live tombstones.
    const deletedNotes = {
      names: new Set(this._tombstones.names),
      comments: new Set(this._tombstones.comments),
      types: new Set(this._tombstones.types),
      vars: new Set(this._tombstones.vars),
    };
    // REG-PENDING-PREATTACH-DELETE: a missing primary can only back up
    // memos. Carry their deletions too so a conflicting prior memo blocks
    // the merge instead of silently coming back on the next open.
    const sessionOnly = this._sessionOnlyNotes(notes);
    if (notes?._localDirty instanceof Map && (sessionOnly || notes.canCapturePendingNotesMirror === true)) {
      for (const edit of notes._localDirty.values()) {
        if (!sessionOnly && edit?.kind !== 'comments') continue;
        if (edit?.deleted === true && Object.hasOwn(deletedNotes, edit.kind) &&
            typeof edit.key === 'string' && edit.key && !UNSAFE_KEYS.has(edit.key)) {
          deletedNotes[edit.kind].add(edit.key);
        }
      }
    }
    const liveBookmarkKeys = new Set(bookmarks.map((b) => toBookmarkDecimalKey(b.addr)).filter(Boolean));
    return {
      version: SESSION_SCHEMA_VERSION,
      binaryKey: key,
      updatedAt: Date.now(),
      notes: notesPayload,
      bookmarks,
      tombstones: {
        names: Array.from(deletedNotes.names).filter((k) => !Object.hasOwn(notesPayload.names, k)),
        comments: Array.from(deletedNotes.comments).filter((k) => !Object.hasOwn(notesPayload.comments, k)),
        types: Array.from(deletedNotes.types).filter((k) => !Object.hasOwn(notesPayload.types, k)),
        vars: Array.from(deletedNotes.vars).filter((k) => !Object.hasOwn(notesPayload.vars, k)),
        bookmarks: Array.from(this._tombstones.bookmarks).filter((k) => !liveBookmarkKeys.has(k)),
      },
      bookmarksCleared: Boolean(this._bookmarksCleared && bookmarks.length === 0),
      v2Delta: isPlainObject(v2Delta) ? v2Delta : null,
      meta: isPlainObject(meta) ? meta : null,
    };
  }

  // REG-SESSION-CONFIRMED-SUPPLEMENT: the ordinary missing-primary restore
  // gate is stricter than the existing non-destructive valid-primary
  // supplement. Keep the latter only for an authoritative capturable
  // non-atomic snapshot; its existing branch never restores ordinary memos.
  _confirmedNotesSupplement(notes) {
    return notes?._snapshotState === 'valid' && notes.requiresAtomicMirrorSeed !== true
      && notes.hasAuthoritativeNoteSnapshot === true && notes.canCaptureNotesMirror === true;
  }

  _savePayload(binaryKey, bytes, pendingNotesMirror = false) {
    return {
      binaryKey, shard: SESSION_SHARD, key: sessionStorageKey(binaryKey), bytes,
      deferred: pendingNotesMirror || this._pendingSnapshot?.binaryKey === binaryKey,
      pendingNotesMirror,
      snapshotState: this._subscribedNotesRef?._snapshotState,
      canRestoreNotesFromMirror: this._subscribedNotesRef?.canRestoreNotesFromMirror !== false,
      sessionOnlyNotes: this._sessionOnlyNotes(this._subscribedNotesRef),
      confirmedNotesSupplement: this._confirmedNotesSupplement(this._subscribedNotesRef),
      notesCleared: this._notesCleared,
      bookmarksCleared: this._bookmarksCleared,
      localDelta: this._localDirtyV2Delta,
    };
  }

  // A document can close before its initial read. Reuse the ordinary restore
  // rules in isolated maps: don't reattach an old viewer or mutate live stores.
  mergePendingSave(payload, previous) {
    const local = decodeSessionSnapshot(payload.bytes);
    if (!local || !previous || (previous.binaryKey && previous.binaryKey !== payload.binaryKey)) return null;
    // #10298 REG-SESSION-ONLY-BACKUP-READ: the only durable owner cannot
    // adopt an unkeyed or unrelated prior envelope as a verified backup.
    if (payload.sessionOnlyNotes && previous.binaryKey !== payload.binaryKey) return null;
    if (payload.pendingNotesMirror) {
      // The secondary-only receipt must never choose between two distinct
      // ordinary memo values, nor silently discard a prior ordinary memo.
      if (previous.binaryKey!==payload.binaryKey ||
          (previous.notes!=null&&!isPlainObject(previous.notes)) ||
          (previous.notes?.comments!=null&&!isPlainObject(previous.notes.comments)) ||
          (previous.tombstones!=null&&!isPlainObject(previous.tombstones)) ||
          (previous.tombstones?.comments!=null&&!Array.isArray(previous.tombstones.comments))) return null;
      const prior = previous.notes?.comments || {};
      if (Object.entries(prior).some(([k,v])=>UNSAFE_KEYS.has(k)||typeof v!=='string')) return null;
      const current = local.notes?.comments || {};
      const deleted = new Set(sanitizeKeyArray(local.tombstones?.comments));
      for (const [k,v] of Object.entries(prior)) {
        if (deleted.has(k) || (Object.hasOwn(current,k)&&current[k]!==v)) return null;
      }
      const priorDeleted = previous.tombstones?.comments || [];
      const priorDeletedKeys = new Set(sanitizeKeyArray(priorDeleted));
      if (Object.keys(current).some(k=>priorDeletedKeys.has(k))) return null;
      // This receipt is strictly for ordinary memos. Keep the existing
      // validated envelope and every other field verbatim; never use stale
      // local non-memo values as input to the general detached merge.
      const merged = {
        ...previous, updatedAt:local.updatedAt,
        notes:{...previous.notes, comments:{...prior,...current}},
        tombstones:{...previous.tombstones, comments:[...new Set([...priorDeleted,...deleted])]},
      };
      const encoded = encodeSessionSnapshot(merged,{maxBytes:this._maxBytes});
      return encoded.ok&&!encoded.trimmedMeta?encoded.bytes:null;
    }
    const notes = { names: new Map(), comments: new Map(), types: new Map(), vars: new Map() };
    const app = { notes, bookmarks: { items: new Map() } };
    const scratch = new HexDbSessionPersistence({
      app, eventTarget: null,
      exportV2Delta: () => local.v2Delta,
      importV2Delta: delta => { local.v2Delta = delta; },
      exportMeta: () => local.meta,
    });
    const context = { binaryKey: payload.binaryKey };
    scratch.applySessionSnapshot(local, context);
    notes._snapshotState = payload.snapshotState;
    notes.canRestoreNotesFromMirror = payload.canRestoreNotesFromMirror !== false;
    // Carry the captured receipt, not a later live store's authority.
    Object.assign(notes, {
      hasAuthoritativeNoteSnapshot: payload.confirmedNotesSupplement === true,
      hasSessionOnlyNotesMirror: payload.sessionOnlyNotes === true,
      canCaptureNotesMirror: payload.confirmedNotesSupplement === true || payload.sessionOnlyNotes === true,
    });
    scratch._notesCleared = payload.notesCleared;
    scratch._bookmarksCleared = payload.bookmarksCleared;
    scratch._localDirtyV2Delta = payload.localDelta;
    scratch.applySessionSnapshot(previous, context);
    return encodeSessionSnapshot(scratch.captureSnapshot(context), { maxBytes: this._maxBytes }).bytes;
  }

  takePendingSavePayload() {
    if (!this.hasPendingSave()) return null;
    this._clearSaveTimer();
    // Hand off the last encoded snapshot unless another edit superseded it.
    // Retiring the queued callbacks also protects an immediate same-key reopen.
    const latest = Array.from(this._queuedSaves).at(-1) ?? null;
    this._queuedSaves.clear();
    if (latest && !this._dirtyPending) return latest;
    const binaryKey = this._binaryKey;
    const mirrorReady = this._mirrorReady(true);
    const pendingNotesMirror = !mirrorReady && this._pendingNotesMirrorReady(true);
    if (!mirrorReady && !pendingNotesMirror) {
      this._notifySaveFailure({ binaryKey, reason: 'notes_mirror_not_ready' });
      return latest;
    }
    const snapshot = this.captureSnapshot({ binaryKey, attachedStores: true, automaticNotes: true });
    const backupSnapshot = pendingNotesMirror ? this._pendingNotesMirrorSnapshot(snapshot) : snapshot;
    const encoded = encodeSessionSnapshot(backupSnapshot, { maxBytes: this._maxBytes });
    if (!encoded.ok || !encoded.bytes) return latest;
    this._dirtyPending = false;
    return this._savePayload(binaryKey, encoded.bytes, pendingNotesMirror);
  }

  async flush({ hexdb = null } = {}) {
    const attachedStores = this.hasPendingSave();
    this._clearSaveTimer();
    if (this._disposed || !this._binaryKey) {
      this._dirtyPending = false;
      return { ok: false, reason: 'inactive' };
    }
    const binaryKey = this._binaryKey;
    const pendingNotes = attachedStores ? this._subscribedNotesRef : this._app?.notes;
    const sessionOnlyNotes = this._sessionOnlyNotes(pendingNotes);
    const mirrorReady = this._mirrorReady(attachedStores);
    const pendingNotesMirror = !mirrorReady && this._pendingNotesMirrorReady(attachedStores);
    if (!mirrorReady && !pendingNotesMirror) {
      this._dirtyPending = true;
      this._notifySaveFailure({ binaryKey, reason: 'notes_mirror_not_ready' });
      return { ok: false, reason: 'notes_mirror_not_ready' };
    }
    const generation = ++this._saveGeneration;
    const isLatest = () => !this._disposed && this._binaryKey === binaryKey && this._saveGeneration === generation;
    this._dirtyPending = false;
    let snapshot;
    try {
      snapshot = this.captureSnapshot({ binaryKey, attachedStores, automaticNotes: true });
    } catch (err) {
      if (isLatest()) {
        this._dirtyPending = true;
        this._notifySaveFailure({ binaryKey, reason: 'serialize_error', error: err });
      }
      return { ok: false, reason: 'serialize_error', error: err };
    }
    const backupSnapshot = pendingNotesMirror ? this._pendingNotesMirrorSnapshot(snapshot) : snapshot;
    let encoded = encodeSessionSnapshot(backupSnapshot, { maxBytes: this._maxBytes });
    if (!encoded.ok || !encoded.bytes) {
      const reason = encoded.reason || 'encode_failed';
      if (isLatest()) {
        this._dirtyPending = true;
        this._notifySaveFailure({ binaryKey, reason, byteLength: encoded.byteLength, error: encoded.error });
      }
      return { ok: false, reason, byteLength: encoded.byteLength };
    }
    const storageKey = sessionStorageKey(binaryKey);
    const queued = this._enqueueHexdbOp && !hexdb ? this._savePayload(binaryKey, encoded.bytes, pendingNotesMirror) : null;
    const sessionOnlyPayload = sessionOnlyNotes ? queued ?? this._savePayload(binaryKey, encoded.bytes) : null;
    const performPut = async (restoredAfterCapture = false) => {
      // Once started, a put is already ordered before close and must not replay.
      const retired = queued && !this._queuedSaves.delete(queued);
      if (retired || this._disposed || this._binaryKey !== binaryKey) {
        return { ok: false, reason: 'stale_binary' };
      }
      const client = hexdb || this._getHexdb();
      if (!client || typeof client.put !== 'function') {
        if (isLatest()) {
          this._dirtyPending = true;
          this._notifySaveFailure({ binaryKey, reason: 'hexdb_unavailable' });
        }
        return { ok: false, reason: 'hexdb_unavailable' };
      }
      let captured = queued;
      const failed = () => {
        if (isLatest()) {
          this._dirtyPending = true;
          this._notifySaveFailure({binaryKey,reason:'notes_mirror_not_ready'});
        }
        return {ok:false,reason:'notes_mirror_not_ready'};
      };
      if (pendingNotesMirror) {
        // Required read-before-write for this secondary-only draft. No
        // primary save callback, live restore or guessed conflict winner.
        if(typeof client.get!=='function')return failed();
        let raw;
        try { raw=await client.get(SESSION_SHARD,storageKey); }
        catch(error){recordFallback('session-persistence:pending-notes-backup-read',error);return failed();}
        if(!isLatest()||pendingNotes?.canCapturePendingNotesMirror!==true)return failed();
        if(raw!=null){
          const previous=decodeSessionSnapshot(raw);
          const merged=this.mergePendingSave(captured??this._savePayload(binaryKey,encoded.bytes,true),previous);
          if(!merged)return failed();
          encoded.bytes=merged;
        }
        captured=null;
      }
      if (!pendingNotesMirror && restoredAfterCapture && isLatest() && this._mirrorReady(true)) {
        // Only the last save may coalesce a later edit. On an oversized edit
        // keep the earlier encodable save and leave the new edit pending.
        const refreshed = this.captureSnapshot({ binaryKey, attachedStores: true, automaticNotes: true });
        const latest = encodeSessionSnapshot(refreshed, { maxBytes: this._maxBytes });
        if (latest.ok && latest.bytes) {
          encoded = latest;
          captured = null;
          this._clearSaveTimer();
          this._dirtyPending = false;
        } else {
          this._dirtyPending = true;
        }
      }
      let previous = captured?.previous ?? (this._pendingSnapshot?.binaryKey === binaryKey
        ? this._pendingSnapshot.snapshot : null);
      if (sessionOnlyNotes) {
        // #10298 REG-SESSION-ONLY-BACKUP-READ: an intentionally unbacked
        // note owner has only this session backup. A write-only or unreadable
        // client cannot prove that replacing the previous envelope is safe.
        // Capture the ownership/clear flags before awaiting I/O. Ordered
        // workbench saves already started may finish on their old document;
        // an unordered direct save must not proceed after a newer generation.
        const payload = captured ?? (restoredAfterCapture && isLatest()
          ? this._savePayload(binaryKey, encoded.bytes) : sessionOnlyPayload);
        if (!payload?.sessionOnlyNotes || typeof client.get !== 'function') return failed();
        let raw;
        try { raw = await client.get(SESSION_SHARD, storageKey); }
        catch (error) { recordFallback('session-persistence:session-only-backup-read', error); return failed(); }
        if (!queued && !isLatest()) return failed();
        if (raw != null) {
          const merged = this.mergePendingSave(payload, decodeSessionSnapshot(raw));
          if (!merged) return failed();
          encoded.bytes = merged;
        }
        // The fresh read supersedes any envelope observed during hydration.
        previous = null;
      }
      if (previous && !pendingNotesMirror) {
        const merged = this.mergePendingSave(captured ?? this._savePayload(binaryKey, encoded.bytes), previous);
        if (!merged) {
          if (isLatest()) {
            this._dirtyPending = true;
            this._notifySaveFailure({ binaryKey, reason: 'merge_failed' });
          }
          return { ok: false, reason: 'merge_failed' };
        }
        encoded.bytes = merged;
      }
      try {
        await client.put(SESSION_SHARD, storageKey, encoded.bytes);
      } catch (err) {
        if (isLatest()) {
          this._dirtyPending = true;
          this._notifySaveFailure({ binaryKey, reason: 'write_failed', byteLength: encoded.bytes.byteLength, error: err });
        }
        throw err;
      }
      if (isLatest()) {
        this._lastSaveError = null;
      }
      return { ok: true, bytes: encoded.bytes.byteLength, trimmedMeta: encoded.trimmedMeta };
    };
    if (queued) {
      this._queuedSaves.add(queued);
      try {
        return await this._enqueueHexdbOp(performPut);
      } finally {
        this._queuedSaves.delete(queued);
      }
    }
    return performPut();
  }

  async restoreForBinary(binaryKey, { hexdb = null, generationCheck = null } = {}) {
    if (this._disposed || !binaryKey) {
      return { restored: false, counts: makeZeroCounts() };
    }
    const key = String(binaryKey);
    const client = hexdb || this._getHexdb();
    if (!client || typeof client.get !== 'function') {
      return { restored: false, counts: makeZeroCounts() };
    }
    let raw;
    try {
      raw = await client.get(SESSION_SHARD, sessionStorageKey(key));
    } catch {
      return { restored: false, readFailed: true, counts: makeZeroCounts() };
    }
    if (this._disposed || this._binaryKey !== key || (typeof generationCheck === 'function' && generationCheck() === false)) {
      return { restored: false, counts: makeZeroCounts() };
    }
    const snapshot = decodeSessionSnapshot(raw);
    if (!snapshot || (snapshot.binaryKey && snapshot.binaryKey !== key)) {
      // A missing record is empty; an unreadable or unrelated one is not.
      return { restored: false, readFailed: raw != null, counts: makeZeroCounts() };
    }
    // Each queued save predates this read, even if it is handed off after the
    // viewer has hydrated. Share the snapshot until the queued writes retire.
    for (const queued of this._queuedSaves) {
      if (queued.binaryKey === key) {
        queued.deferred = true;
        queued.previous = snapshot;
      }
    }
    return this.applySessionSnapshot(snapshot, { binaryKey: key });
  }

  applySessionSnapshot(snapshot, { binaryKey = this._binaryKey, atomicNotesDone = false, seededNotes = null } = {}) {
    const counts = makeZeroCounts();
    let restoredVars = 0;
    if (this._disposed || !isPlainObject(snapshot) || snapshot.version !== SESSION_SCHEMA_VERSION) {
      return { restored: false, counts };
    }
    const key = binaryKey != null ? String(binaryKey) : (snapshot.binaryKey ? String(snapshot.binaryKey) : '');
    if (key && snapshot.binaryKey && snapshot.binaryKey !== key) {
      return { restored: false, counts };
    }

    const notes = this._app?.notes;
    if (this._app && (!notes || notes === EMPTY_NOTES)) {
      this._pendingSnapshot = { snapshot, binaryKey: key };
      this._bindDocumentEvents();
      return { restored: false, deferred: true, counts };
    }

    if (!atomicNotesDone && notes?.requiresAtomicMirrorSeed && notes.canRestoreNotesFromMirror && !this._notesCleared) {
      const guard=()=>!this._disposed&&this._app?.notes===notes&&this._binaryKey===key;
      const seed = { tombstones:new Map() };
      for (const section of ['names','comments','types','vars']) {
        const excluded = new Set([...sanitizeKeyArray(snapshot.tombstones?.[section]),...this._tombstones[section]]);
        seed[section] = new Map();
        if (isPlainObject(snapshot.notes?.[section])) for (const [k,v] of Object.entries(snapshot.notes[section])) {
          if (!UNSAFE_KEYS.has(k)&&!excluded.has(k)&&!this._localDirtyKeys.has(section+':'+k)&&typeof v==='string'&&v)
            seed[section].set(k,v);
        }
        for (const k of excluded) if (!UNSAFE_KEYS.has(k)) seed.tombstones.set(section+':'+k,{});
      }
      return notes.restoreNotesFromMirror(seed,{guard}).then(receipt=>{
        if(!guard())return {restored:false,counts};
        return this.applySessionSnapshot(snapshot,{binaryKey:key,atomicNotesDone:true,
          seededNotes:receipt.seeded&&receipt.refreshed?seed:null});
      });
    }
    if (notes && notes._snapshotState === 'tombstone') {
      return { restored: false, skipped: 'notes_tombstone', counts };
    }

    const isValidNotesSnapshot = Boolean(notes && notes._snapshotState === 'valid');
    const snapTombstones = {
      names: new Set(sanitizeKeyArray(snapshot.tombstones?.names)),
      comments: new Set(sanitizeKeyArray(snapshot.tombstones?.comments)),
      types: new Set(sanitizeKeyArray(snapshot.tombstones?.types)),
      vars: new Set(sanitizeKeyArray(snapshot.tombstones?.vars)),
      bookmarks: new Set(sanitizeKeyArray(snapshot.tombstones?.bookmarks)),
    };

    // Preserve persisted tombstones for keys not locally modified in this session.
    for (const section of ['names', 'comments', 'types', 'vars']) {
      for (const k of snapTombstones[section]) {
        if (!this._localDirtyKeys.has(`${section}:${k}`)) {
          this._tombstones[section].add(k);
        }
      }
    }
    for (const bk of snapTombstones.bookmarks) {
      if (!this._localDirtyBookmarks.has(bk)) {
        this._tombstones.bookmarks.add(bk);
      }
    }

    const restoredNames = [];
    this._isRestoring = true;
    try {
      if (seededNotes) {
        for (const [section,countName] of [['names','renames'],['comments','comments'],['types','types'],['vars',null]]) {
          for (const [k,v] of seededNotes[section]) if (notes[section]?.get(k)===v) {
            if (countName) counts[countName]++;
            else restoredVars++;
            if(section==='names')restoredNames.push([k,v]);
          }
        }
      }
      if (notes && !this._notesCleared && notes.requiresAtomicMirrorSeed !== true
          && (notes.canRestoreNotesFromMirror !== false || this._sessionOnlyNotes(notes) || this._confirmedNotesSupplement(notes))) {
        const snapNotes = isPlainObject(snapshot.notes) ? snapshot.notes : {};
        const canApplyEntry = (section, k) => {
          if (UNSAFE_KEYS.has(k)) return false;
          if (snapTombstones[section].has(k) || this._tombstones[section].has(k)) return false;
          if (this._localDirtyKeys.has(`${section}:${k}`)) return false;
          if (notes._localDirty instanceof Map && notes._localDirty.has(`${section}:${k}`)) return false;
          return true;
        };

        if (!isValidNotesSnapshot) {
          if (notes.names instanceof Map && isPlainObject(snapNotes.names)) {
            for (const [k, v] of Object.entries(snapNotes.names)) {
              if (typeof v !== 'string' || !v) continue;
              if (!canApplyEntry('names', k) || notes.names.has(k)) continue;
              notes.names.set(k, v);
              restoredNames.push([k, v]);
              counts.renames++;
            }
          }
          if (notes.comments instanceof Map && isPlainObject(snapNotes.comments)) {
            for (const [k, v] of Object.entries(snapNotes.comments)) {
              if (typeof v !== 'string' || !v) continue;
              if (!canApplyEntry('comments', k) || notes.comments.has(k)) continue;
              notes.comments.set(k, v);
              counts.comments++;
            }
          }
          if (notes.vars instanceof Map && isPlainObject(snapNotes.vars)) {
            for (const [k, v] of Object.entries(snapNotes.vars)) {
              if (typeof v !== 'string' || !v) continue;
              if (!canApplyEntry('vars', k) || notes.vars.has(k)) continue;
              notes.vars.set(k, v);
              counts.vars++;
              restoredVars++;
            }
          }
          if (notes.types instanceof Map && isPlainObject(snapNotes.types)) {
            for (const [k, v] of Object.entries(snapNotes.types)) {
              if (typeof v !== 'string' || !v) continue;
              if (!canApplyEntry('types', k) || notes.types.has(k)) continue;
              notes.types.set(k, v);
              counts.types++;
            }
          }
        } else if (notes.types instanceof Map && isPlainObject(snapNotes.types)) {
          // notes._snapshotState === 'valid': only supplement 0x... hex-keyed types non-destructively.
          for (const [k, v] of Object.entries(snapNotes.types)) {
            if (typeof v !== 'string' || !v) continue;
            if (!k.startsWith('0x') && !k.startsWith('0X')) continue;
            if (!canApplyEntry('types', k) || notes.types.has(k)) continue;
            notes.types.set(k, v);
            counts.types++;
          }
        }
      }

      // Non-destructive bookmark restore
      const bookmarks = this._app?.bookmarks;
      if (
        bookmarks
        && bookmarks.items instanceof Map
        && !this._bookmarksCleared
        && !snapshot.bookmarksCleared
        && Array.isArray(snapshot.bookmarks)
      ) {
        const maxEntries = Number.isSafeInteger(bookmarks._maxEntries) && bookmarks._maxEntries > 0
          ? bookmarks._maxEntries
          : 2000;
        for (const rawItem of snapshot.bookmarks) {
          const hydrated = hydrateBookmarkItem(rawItem);
          if (!hydrated) continue;
          const dk = hydrated.addr.toString(10);
          if (snapTombstones.bookmarks.has(dk) || this._tombstones.bookmarks.has(dk)) continue;
          if (this._localDirtyBookmarks.has(dk)) continue;
          if (bookmarks.items.has(dk)) continue;
          if (bookmarks.items.size >= maxEntries) break;
          bookmarks.items.set(dk, hydrated);
          counts.bookmarks++;
        }
      }

      // Non-destructive v2Delta restore (skip if local v2Delta was already mutated before late hydration)
      if (!this._localDirtyV2Delta && isPlainObject(snapshot.v2Delta) && this._exportV2Delta && this._importV2Delta) {
        const currentV2 = this._exportV2Delta();
        const { merged, addedCount } = mergeV2DeltaNonDestructive(currentV2, snapshot.v2Delta);
        if (merged && addedCount > 0) {
          this._importV2Delta(merged);
          counts.v2Delta += addedCount;
        }
      }

      // Lightweight analysis metadata restore
      if (isPlainObject(snapshot.meta) && this._onRestoreMeta) {
        try { this._onRestoreMeta(snapshot.meta); } catch { recordFallback('session-persistence:catch_L874'); /* ignore */ }
      }

      // Sync restored names to app.symbols and app.viewer
      if (restoredNames.length > 0 && this._app) {
        const symbols = this._app.symbols;
        if (symbols && typeof symbols.rename === 'function') {
          for (const [k, name] of restoredNames) {
            const addr = toBigIntSafe(k);
            if (addr != null) {
              try { symbols.rename(addr, name); } catch { recordFallback('session-persistence:catch_L884'); /* ignore */ }
            }
          }
        }
        if (typeof this._app.viewer?.setSymbols === 'function' && symbols) {
          try { this._app.viewer.setSymbols(symbols); } catch { recordFallback('session-persistence:catch_L889'); /* ignore */ }
        }
      }
    } finally {
      this._isRestoring = false;
    }

    const total = counts.renames + counts.types + counts.comments + restoredVars + counts.bookmarks + counts.v2Delta;
    if (total > 0) {
      this._emitRestoredEvent(key, counts);
      return { restored: true, counts };
    }
    return { restored: false, counts };
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.detachBinary();
    this._unbindDocumentEvents();
  }
}

export function createSessionPersistence(options = {}) {
  return new HexDbSessionPersistence(options);
}
