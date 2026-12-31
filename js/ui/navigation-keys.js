// @ts-check
import { persistPrefFields } from '../state.js';

// Product navigation only. Never turn persisted strings into commands or routes.
// The only additional keys offered are unmodified letters unclaimed by the app.
// Native browser shortcuts, editor bindings, IME and modal controls stay intact.
export const NAV_KEYS = Object.freeze(['h', 'j', 'k', 'l', 'm', 'o', 'u']);
export const NAV_ACTIONS = Object.freeze([
  { id: 'search', ja: '検索 / ジャンプ', en: 'Search / Jump', keys: ['/', 'g'] },
  { id: 'help', ja: 'ヘルプ / ショートカット', en: 'Help / Shortcuts', keys: ['?'] },
  { id: 'settings', ja: '設定', en: 'Settings', keys: [] },
  { id: 'results', ja: '結果', en: 'Results', keys: [] },
]);
const ids = new Set(NAV_ACTIONS.map(a => a.id));

export function readNavBindings(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const used = new Set();
  for (const { id } of NAV_ACTIONS) {
    if (!Object.hasOwn(raw, id)) continue;
    const value = raw[id];
    if (value !== 'off' && (!NAV_KEYS.includes(value) || used.has(value))) continue;
    out[id] = value;
    used.add(value);
  }
  return out;
}

export function changeNavBinding(raw, id, value) {
  const next = readNavBindings(raw);
  if (!ids.has(id)) return null;
  if (value === 'default') delete next[id];
  else {
    if (value !== 'off' && (!NAV_KEYS.includes(value) ||
      Object.entries(next).some(([other, key]) => other !== id && key === value))) return null;
    next[id] = value;
  }
  return next;
}

export function navActionKeys(bindings, action) {
  const value = bindings[action.id];
  return value === 'off' ? [] : value ? [value] : action.keys;
}

export function navigationKey(event, raw) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat ||
    event.ctrlKey || event.metaKey || event.altKey || event.getModifierState?.('AltGraph')) return '';
  const key = String(event.key || '').toLowerCase();
  // '?' and '/' may need Shift on different layouts. Do not take shifted letters.
  if (event.shiftKey && key !== '?' && key !== '/') return '';
  if (key !== '/' && key !== '?' && key !== 'g' && !NAV_KEYS.includes(key)) return '';
  const bindings = readNavBindings(raw);
  return NAV_ACTIONS.find(a => navActionKeys(bindings, a).includes(key))?.id || '';
}


// Older tabs may have a stale binding map. Read, validate and merge just the
// requested action; serialize concurrent shortcut edits on Web Locks browsers.
export async function saveNavigationBinding(prefs, id, value = 'default') {
  const commit = () => {
    let live, unavailable = false;
    const saved = persistPrefFields(current => {
      live = readNavBindings(current.navigationKeys);
      if (id === null) return { navigationKeys: undefined }; // explicit reset
      const next = changeNavBinding(live, id, value);
      if (!next) { unavailable = true; return null; }
      live = next;
      return { navigationKeys: next };
    }, prefs);
    if (!saved && !unavailable) return 'failed'; // keep prior active mapping on error
    if (id === null) delete prefs.navigationKeys;
    else prefs.navigationKeys = live; // also refresh stale UI on a conflict
    return unavailable ? 'unavailable' : 'saved';
  };
  try {
    const locks = globalThis.navigator?.locks;
    return locks ? await locks.request('hexviewer.navigation-keys.v1', commit) : commit();
  } catch { return 'failed'; }
}
