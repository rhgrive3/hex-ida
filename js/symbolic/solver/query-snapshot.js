// @ts-check
import { ownDataEntries } from '../expr/data-boundary.js';
import { QUERY_METADATA_MAX_DEPTH, QUERY_METADATA_MAX_NODES } from '../verify/query.js';

function scaledSnapshotBudget(value, multiplier, extra) {
  const ceiling = Number.MAX_SAFE_INTEGER;
  return value > Math.floor((ceiling - extra) / multiplier)
    ? ceiling
    : value * multiplier + extra;
}

export function snapshotCanonicalQuery(query, maxExprNodes) {
  const maxNodes = scaledSnapshotBudget(maxExprNodes, 8, QUERY_METADATA_MAX_NODES + 64);
  const maxEdges = scaledSnapshotBudget(maxExprNodes, 16, QUERY_METADATA_MAX_NODES * 4 + 256);
  const maxDepth = scaledSnapshotBudget(maxExprNodes, 1, QUERY_METADATA_MAX_DEPTH + 16);
  const cloneContainer = (value) => Array.isArray(value)
    ? []
    : Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
  const root = cloneContainer(query);
  const copies = new WeakMap([[query, root]]);
  const pending = [{ source: query, target: root, depth: 0 }];
  let nodeCount = 1;
  let edgeCount = 0;

  while (pending.length) {
    const frame = pending.pop();
    if (frame.depth > maxDepth) throw new RangeError('solver-query-snapshot-budget-exceeded');
    const entries = ownDataEntries(frame.source, Math.max(0, maxEdges - edgeCount));
    edgeCount += entries.length;
    if (edgeCount > maxEdges) throw new RangeError('solver-query-snapshot-budget-exceeded');

    for (const [key, value] of entries) {
      let snapshot = value;
      if (value && typeof value === 'object') {
        snapshot = copies.get(value);
        if (!snapshot) {
          if (nodeCount >= maxNodes) throw new RangeError('solver-query-snapshot-budget-exceeded');
          const depth = frame.depth + 1;
          if (depth > maxDepth) throw new RangeError('solver-query-snapshot-budget-exceeded');
          snapshot = cloneContainer(value);
          copies.set(value, snapshot);
          nodeCount++;
          pending.push({ source: value, target: snapshot, depth });
        }
      }
      Object.defineProperty(frame.target, key, {
        value: snapshot,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return root;
}
