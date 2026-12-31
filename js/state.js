/*
 * Application state. The UI reads from here, never from the DOM.
 * Nothing in this file touches the document.
 */

const DEFAULTS = {
  file: null,            // File handle (never uploaded, never mutated)
  fileInfo: null,        // { name, size, format, slices[], raw, warnings[] }
  sliceIndex: -1,        // index into fileInfo.slices, -1 for raw-only files
  architecture: null,    // 'ARM64' | 'x86_64' | …
  canDisassemble: false,
  regions: [],           // navigable regions of the active slice
  currentRegion: null,
  currentAddress: null,  // BigInt — top of the viewport
  displayMode: 'asm',    // 'asm' | 'hex'
  hexJoined: false,
  searchQuery: '',
  searchKind: 'asm',     // 'asm' | 'hex' | 'addr'
  selectedRow: -1,
  selectionStart: -1,    // inclusive row range while picking a range to copy
  selectionEnd: -1,
  theme: 'system',       // 'system' | 'light' | 'dark'
  symbolsGen: 0,
  symbolsReady: false,
};

// #9993: bound one synchronous notification cascade; a listener toggling
// a value indefinitely must not hang the UI (issue-9573 regression suite).
const MAX_NOTIFICATION_PATCHES = 1024;
const FORBIDDEN_STATE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// REG-APP-DIAGNOSTICS: the banner and the on-demand list must agree when
// only the active slice reports damage. See ux-persistence-recovery-interop.
export function fileIntegrityDiagnostics(info, slice) {
  const truncated = Boolean(info?.truncated || slice?.info?.truncated || slice?.truncated);
  const seen = new Set();
  let reported = false;
  for (const source of [info?.warnings, slice?.warnings, slice?.info?.diagnostics, slice?.error ? [slice.error] : null]) {
    if (!Array.isArray(source)) continue;
    reported = true;
    for (const item of source) {
      const text = String(item || '').trim();
      if (text) seen.add(text);
    }
  }
  return { warnings: [...seen], truncated, reported: reported || truncated };
}

function defaultState() {
  return { ...DEFAULTS, regions: [] };
}

function invokeListener(fn, state, patch) {
  try {
    const result = fn(state, patch);
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => { /* listener isolation */ });
    }
  } catch { /* listener isolation */ }
}

export class Store {
  constructor() {
    this.state = defaultState();
    this.listeners = new Set();
    this._notifying = false;
    this._pendingPatches = [];
  }
  get(key) { return Object.hasOwn(this.state, key) ? this.state[key] : undefined; }
  set(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
    const keys = Object.keys(patch);
    for (const k of keys) {
      if (FORBIDDEN_STATE_KEYS.has(k)) throw new TypeError('state-key-invalid');
    }
    let changed = false;
    // Apply only properties explicitly provided by the patch.
    for (const k of keys) {
      if (!Object.is(this.state[k], patch[k])) { this.state[k] = patch[k]; changed = true; }
    }
    if (changed) this._notify(patch);
  }
  // A listener may synchronously update state. Finish delivering the current
  // patch before broadcasting the resulting patch, including reset events.
  _notify(patch) {
    if (this._pendingPatches.length >= MAX_NOTIFICATION_PATCHES) return;
    this._pendingPatches.push(patch);
    if (this._notifying) return;
    this._notifying = true;
    try {
      for (let i = 0; i < this._pendingPatches.length && i < MAX_NOTIFICATION_PATCHES; i++) {
        const current = this._pendingPatches[i];
        for (const fn of [...this.listeners]) {
          if (this.listeners.has(fn)) invokeListener(fn, this.state, current);
        }
      }
    } finally {
      this._pendingPatches.length = 0;
      this._notifying = false;
    }
  }
  subscribe(fn) {
    if (typeof fn !== 'function') throw new TypeError('state-listener-invalid');
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  reset() {
    const fresh = defaultState();
    const prev = this.state;
    const patch = { ...fresh };
    let changed = false;
    for (const k of Object.keys(prev)) {
      if (!Object.hasOwn(fresh, k)) {
        delete prev[k];
        patch[k] = undefined;
        changed = true;
      }
    }
    for (const k of Object.keys(fresh)) {
      if (!Object.is(prev[k], fresh[k])) {
        prev[k] = fresh[k];
        changed = true;
      }
    }
    if (changed) this._notify(patch);
  }
}

/* ── Persisted preferences (theme, hex grouping) ─────────────── */

const PREF_KEY = 'hexviewer.prefs.v1';

export function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (!raw) return {};
    const p = JSON.parse(raw);
    if (!p || typeof p !== 'object' || Array.isArray(p)) return {};
    const out = {};
    for (const key of Object.keys(p)) {
      if (FORBIDDEN_STATE_KEYS.has(key)) continue;
      out[key] = p[key];
    }
    return out;
  } catch { return {}; }
}

export function savePrefs(prefs) {
  try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); return true; } catch { return false; }
}

// REG-LAYOUT-PROFILE: another tab may have changed unrelated settings since
// this App loaded. Do not republish a stale complete prefs object, nor replace
// malformed/unreadable storage with defaults on a partial update.
export function persistPrefFields(fields, initial = {}) {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    const current = raw === null ? initial : JSON.parse(raw);
    if (!current || typeof current !== 'object' || Array.isArray(current)) return false;
    // A nested edit must be validated against the same record it updates.
    const patch = typeof fields === 'function' ? fields(current) : fields;
    return patch != null && savePrefs({...current, ...patch});
  } catch { return false; }
}
