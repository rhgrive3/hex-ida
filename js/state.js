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

const FORBIDDEN_STATE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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
  get(key) { return this.state[key]; }
  _notify(patch) {
    this._pendingPatches.push(patch);
    if (this._notifying) return;
    this._notifying = true;
    try {
      while (this._pendingPatches.length) {
        const currentPatch = this._pendingPatches.shift();
        for (const fn of [...this.listeners]) {
          if (this.listeners.has(fn)) invokeListener(fn, this.state, currentPatch);
        }
      }
    } finally {
      this._notifying = false;
    }
  }
  set(patch) {
    if (!patch || typeof patch !== 'object') return;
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
  subscribe(fn) {
    if (typeof fn !== 'function') throw new TypeError('state-listener-invalid');
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  reset() {
    const next = defaultState();
    const patch = { ...next };
    let changed = false;
    for (const k of Object.keys(this.state)) {
      if (!Object.prototype.hasOwnProperty.call(next, k)) {
        delete this.state[k];
        patch[k] = undefined;
        changed = true;
      }
    }
    for (const k of Object.keys(next)) {
      if (!Object.is(this.state[k], next[k])) {
        this.state[k] = next[k];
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
    return (p && typeof p === 'object' && !Array.isArray(p)) ? p : {};
  } catch { return {}; }
}

export function savePrefs(prefs) {
  try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { /* private mode */ }
}
