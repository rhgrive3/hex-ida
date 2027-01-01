// @ts-check
/*
 * What the reader has done to the source list (the sidebar): shown or hidden,
 * how wide, which places and sections it holds and in which order.
 *
 * This is a view over PRIMARY_NAV, never a second registry: a place that is
 * switched off keeps its route, its shortcut and its command. Whether the
 * functions are folded up under their title is `prefs.functionList`, as before.
 */
import { PRIMARY_NAV } from './registry.js';

export const SOURCE_LIST_KEY = 'hexviewer.source-list.v1';
export const WIDTH_MIN = 180;
export const WIDTH_MAX = 380;

/** Places of the first group. The four of PRIMARY_NAV are on by default. */
export const PLACES = Object.freeze([
  ...PRIMARY_NAV.map((item) => Object.freeze({ id: item.routeId, ja: item.label, en: item.labelEn, icon: item.routeId, route: item.route, primary: true })),
  Object.freeze({ id: 'bytes', ja: 'バイト検索', en: 'Find bytes', icon: 'structure', command: 'bytes', primary: false }),
  Object.freeze({ id: 'settings', ja: '設定', en: 'Settings', icon: 'settings', route: '/settings', primary: false }),
  Object.freeze({ id: 'advanced', ja: '高度な機能', en: 'Advanced / Lab', icon: 'advanced', route: '/advanced', primary: false }),
  Object.freeze({ id: 'learn', ja: '学ぶ', en: 'Learn', icon: 'learn', route: '/learn', primary: false }),
  Object.freeze({ id: 'help', ja: 'ヘルプ', en: 'Help', icon: 'help', route: '/help', primary: false }),
]);

/** Sections below them. `where` says when a section has something to show. */
export const SECTIONS = Object.freeze([
  Object.freeze({ id: 'scopes', ja: '索引の種類', en: 'Explorer categories', whereJa: '索引を開いているとき', whereEn: 'While Explorer is open', on: true }),
  Object.freeze({ id: 'bookmarks', ja: 'ブックマーク', en: 'Bookmarks', whereJa: 'ブックマークがあるとき', whereEn: 'Once something is bookmarked', on: true }),
  Object.freeze({ id: 'recent', ja: '最近開いた関数', en: 'Recent functions', whereJa: '', whereEn: '', on: false }),
  Object.freeze({ id: 'functions', ja: '関数一覧', en: 'Functions', whereJa: 'コードを開いているとき', whereEn: 'While Code is open', on: true }),
]);

/** @typedef {{ id: string, on: boolean }} SourceItem */
/** @typedef {{ open: boolean, width: number | null, map: boolean, places: SourceItem[], sections: SourceItem[] }} SourceList */

/** @returns {SourceList} */
export function defaultSourceList() {
  return {
    open: true,
    width: null,
    map: true,
    places: PLACES.map(({ id, primary }) => ({ id, on: primary })),
    sections: SECTIONS.map(({ id, on }) => ({ id, on })),
  };
}

const validItems = (items, known) => Array.isArray(items) && items.length <= known.length &&
  items.every((item) => item && Object.keys(item).length === 2 && typeof item.on === 'boolean' && known.some(({ id }) => id === item.id)) &&
  new Set(items.map((item) => item.id)).size === items.length;

export const validWidth = (width) => Number.isSafeInteger(width) && width >= WIDTH_MIN && width <= WIDTH_MAX;

const validList = (list) => list && Object.keys(list).length === 5 && typeof list.open === 'boolean' && typeof list.map === 'boolean' &&
  (list.width === null || validWidth(list.width)) && validItems(list.places, PLACES) && validItems(list.sections, SECTIONS);

/** An item this version added since the list was saved goes in with its default. */
const complete = (items, defaults) => [...items.map((item) => ({ ...item })), ...defaults.filter(({ id }) => !items.some((item) => item.id === id))];

/**
 * @param {Pick<Storage, 'getItem'>} storage
 * @returns {SourceList}
 * REG-SOURCE-LIST-STORE (tests/ui/source-list-layout.test.mjs): data that is
 * damaged or written by a newer version throws 'invalid'. The caller shows the
 * default list and must not save over it: `{"version":2,…}` replaced by a
 * default would lose what the newer version kept.
 */
export function readSourceList(storage) {
  const raw = storage.getItem(SOURCE_LIST_KEY);
  if (raw === null) return defaultSourceList();
  if (raw.length > 4096) throw new Error('invalid');
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('invalid'); }
  if (data?.version !== 1 || Object.keys(data).length !== 2 || !validList(data.list)) throw new Error('invalid');
  const { open, width, map, places, sections } = data.list;
  const defaults = defaultSourceList();
  return { open, width, map, places: complete(places, defaults.places), sections: complete(sections, defaults.sections) };
}

/**
 * Change some fields of what is stored now, not of what this window read when
 * it opened, so a second window keeps its own latest change of another field.
 * @param {Pick<Storage, 'getItem' | 'setItem'>} storage
 * @param {Partial<SourceList>} change
 */
export function saveSourceList(storage, change) {
  const list = { ...readSourceList(storage), ...change };
  if (!validList(list)) throw new Error('invalid');
  storage.setItem(SOURCE_LIST_KEY, JSON.stringify({ version: 1, list }));
  return list;
}

/**
 * REG-JAN01-R08 (general-settings-reliability.browser): only retry a
 * previously failed field if its saved basis is still current. A peer may
 * have confirmed a different place in the same ordered collection. Keep
 * that peer value and leave the conflicting local edit pending; unrelated
 * fields may still save, without inventing an item/order conflict policy.
 * @param {Pick<Storage, 'getItem' | 'setItem'>} storage
 * @param {Partial<SourceList>} change
 * @param {Partial<SourceList>} retryBasis
 */
export function retrySourceList(storage, change, retryBasis) {
  const latest = readSourceList(storage);
  const { change: safe, blocked } = reconcileSourceListPending(latest, change, retryBasis);
  for (const key of blocked) delete safe[key];
  const list = { ...latest, ...safe };
  if (!validList(list)) throw new Error('invalid');
  if (Object.keys(safe).length) storage.setItem(SOURCE_LIST_KEY, JSON.stringify({ version: 1, list }));
  return { list, blocked };
}

/**
 * REG-JAN01-REV03 (general-settings-reliability.browser): if a peer has
 * already confirmed the desired value, or the user has withdrawn a failed
 * field by returning to its original basis, there is no pending edit to
 * overlay or replay. Compare complete ordered collections without merging
 * independent item/order changes. Call only against validated saved state.
 * @param {SourceList} latest
 * @param {Partial<SourceList>} pending
 * @param {Partial<SourceList>} retryBasis
 */
export function reconcileSourceListPending(latest, pending, retryBasis) {
  const same = (a, b) => Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((item, i) => item.id === b[i].id && item.on === b[i].on)
    : a === b;
  const change = { ...pending };
  const blocked = [];
  for (const key of Object.keys(retryBasis)) {
    if (!Object.hasOwn(change, key)) continue;
    if (same(latest[key], change[key]) || same(retryBasis[key], change[key])) delete change[key];
    else if (!same(latest[key], retryBasis[key])) blocked.push(key);
  }
  return { change, blocked };
}

/** 「既定に戻す」. The only way unreadable data is dropped, and only on request. */
export function resetSourceList(storage) {
  storage.removeItem(SOURCE_LIST_KEY);
  return defaultSourceList();
}

/** Move one item by some places, without leaving the list. */
export function moveItem(items, id, by) {
  const from = items.findIndex((item) => item.id === id);
  if (from < 0) return items;
  const to = Math.max(0, Math.min(items.length - 1, from + by));
  if (to === from) return items;
  const next = items.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
