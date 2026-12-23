// @ts-check
/**
 * Bounded LRU helpers over a standard Map (insertion order = recency order).
 */

/**
 * Retrieve `key` from `map` and refresh its recency if present.
 * Returns `undefined` on a cache miss (preserving stored `null` values as hits).
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @returns {V | undefined}
 */
export function lruGet(map, key) {
  if (!map || !map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

/**
 * Insert or update `key` in `map`, evicting least-recently-used entries
 * until `map.size <= maxEntries`. When `canEvict` is provided, only entries
 * for which `canEvict(value)` returns truthy are evicted.
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 * @param {number} maxEntries
 * @param {((value: V) => boolean) | null} [canEvict]
 */
export function lruSet(map, key, value, maxEntries, canEvict = null) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size <= maxEntries) return;
  for (const [k, v] of map) {
    if (map.size <= maxEntries) break;
    if (k === key) continue;
    if (canEvict && !canEvict(v)) continue;
    map.delete(k);
  }
}
