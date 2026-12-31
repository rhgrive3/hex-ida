// @ts-check
// How the reader wants the index lists to look. Display preferences only, kept
// in this browser: nothing here belongs to a file or a project.
import { uiRoot } from '../ui-root.js';

export const INDEX_VIEW_KEY = 'hexviewer.index-view.v1';
export const INDEX_VIEW_EVENT = 'hex:index-view-changed';
export const DENSITIES = ['compact', 'standard', 'roomy'];
/** `last` keeps what the reader used last (REG-INDEX-VIEW). */
export const OPEN_FILTERS = ['last', 'all', 'saved', 'edited'];
export const OPEN_SORTS = ['last', 'address', 'name', 'size', 'size-asc', 'priority'];

/** The columns after the name, in their first order. `off` ones start hidden. */
export const INDEX_COLUMN_IDS = {
  functions: ['address', 'size', 'calls', 'pseudocode', 'star'],
  strings: ['address', 'section', 'refs', 'star'],
  classes: ['kind'],
  data: ['address', 'section', 'refs', 'star'],
  external: ['address', 'refs', 'star'],
  sections: ['address', 'size'],
};
const OFF = { functions: ['calls'] };

/** @returns {any} */
export function defaultIndexView() {
  return { density: 'standard', inferred: true, memo: true, openFilter: 'last', openSort: 'last', columns: {} };
}

/** The order and the hidden columns of one index. */
export function scopeColumns(view, scope) {
  const saved = view?.columns?.[scope];
  const known = INDEX_COLUMN_IDS[scope] || [];
  return saved ? { order: [...saved.order], hidden: [...saved.hidden] } : { order: [...known], hidden: [...(OFF[scope] || [])] };
}

const isSet = (list, known) => Array.isArray(list) && list.every(id => known.includes(id)) && new Set(list).size === list.length;
function validColumns(columns) {
  return !!columns && typeof columns === 'object' && !Array.isArray(columns) && Object.keys(columns).every(scope => {
    const known = Object.hasOwn(INDEX_COLUMN_IDS, scope) ? INDEX_COLUMN_IDS[scope] : null;
    const entry = columns[scope];
    return known && entry && Object.keys(entry).length === 2
      && isSet(entry.order, known) && entry.order.length === known.length && isSet(entry.hidden, known);
  });
}
function validView(view) {
  return !!view && typeof view === 'object' && Object.keys(view).length === 6
    && DENSITIES.includes(view.density) && typeof view.inferred === 'boolean' && typeof view.memo === 'boolean'
    && OPEN_FILTERS.includes(view.openFilter) && OPEN_SORTS.includes(view.openSort) && validColumns(view.columns);
}

/** Throws `invalid` for data this version cannot read. */
export function parseIndexView(raw) {
  if (raw === null || raw === undefined) return defaultIndexView();
  if (raw.length > 4096) throw new Error('invalid');
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('invalid'); }
  if (data?.version !== 1 || Object.keys(data).length !== 2 || !validView(data.view)) throw new Error('invalid');
  return data.view;
}

const storageOf = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };

/** The saved view, or the default one while the saved data cannot be read. */
export function readIndexView(storage = storageOf()) {
  try { return parseIndexView(storage?.getItem(INDEX_VIEW_KEY) ?? null); } catch { return defaultIndexView(); }
}

/**
 * REG-INDEX-VIEW (tests/ui/index-view.test.mjs): data written by a newer or a
 * damaged version is never replaced by a change to one switch. The caller shows
 * `invalid`; only an explicit reset moves that data aside.
 */
export function saveIndexView(change, storage = storageOf()) {
  if (!storage) throw new Error('storage');
  const view = { ...parseIndexView(storage.getItem(INDEX_VIEW_KEY)), ...change };
  if (!validView(view)) throw new Error('invalid');
  storage.setItem(INDEX_VIEW_KEY, JSON.stringify({ version: 1, view }));
  announce(view);
  return view;
}

export function saveScopeColumns(scope, { order, hidden }, storage = storageOf()) {
  if (!storage) throw new Error('storage');
  const { columns } = parseIndexView(storage.getItem(INDEX_VIEW_KEY));
  return saveIndexView({ columns: { ...columns, [scope]: { order, hidden } } }, storage);
}

/** Back to the first view. Unreadable data is kept beside it, not thrown away. */
export function resetIndexView(storage = storageOf()) {
  if (!storage) throw new Error('storage');
  const raw = storage.getItem(INDEX_VIEW_KEY);
  try { parseIndexView(raw); } catch { storage.setItem(INDEX_VIEW_KEY + '.unreadable', raw); }
  storage.removeItem(INDEX_VIEW_KEY);
  const view = defaultIndexView();
  announce(view);
  return view;
}

/** css/screens/library.css sets --index-row-h from this attribute. */
export function applyIndexDensity(view = readIndexView()) {
  const root = uiRoot();
  if (!root?.dataset) return;
  if (view.density === 'standard') delete root.dataset.indexDensity;
  else root.dataset.indexDensity = view.density;
}

function announce(view) {
  applyIndexDensity(view);
  if (typeof document === 'undefined' || typeof CustomEvent !== 'function') return;
  document.dispatchEvent(new CustomEvent(INDEX_VIEW_EVENT, { detail: view }));
}
