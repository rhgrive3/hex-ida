// @ts-check
import { stableStringify } from '../core/identity/index.js';
import { canonicalRecoveryCollection } from './hexdb/session-persistence.js';

// REG-DELTA-REPLACE (tests/ui/project-settings-import.browser.mjs).
// A delta file is a replacement snapshot. Comparing just savedCount misses
// both an edit at an existing address and swapping one bookmark for another.
const itemKey = {
  bookmarks: item => item.addr,
  patches: item => item.offset,
  structs: item => item.name,
  projectAnnotations: item => item.id,
  manualSegments: item => item.startVa,
  funcChunks: item => [item.ownerVa, item.startVa],
  customAbis: item => item.fnVa ?? item.funcVa,
  stackSlotOverrides: item => [item.fnVa ?? item.funcVa, item.fpRel, item.spOffset],
  shiftedPtrs: item => [item.fnVa ?? item.funcVa, item.varKey],
};

function items(field, value, recovery = false) {
  if (field === 'customAbis' || field === 'stackSlotOverrides' || field === 'shiftedPtrs') {
    value = canonicalRecoveryCollection(field, value);
  }
  if (!Array.isArray(value)) return new Map(Object.entries(value || {}));
  const result = new Map();
  const occurrences = new Map();
  for (const [index, item] of value.entries()) {
    const key = item && itemKey[field]?.(item);
    const id = key == null ? null : stableStringify(key);
    // Keep unnamed and repeated items in the count instead of collapsing them.
    if (recovery && (id == null || result.has(id))) {
      // Unnamed annotations in two independent snapshots may share an index.
      const content = stableStringify(item);
      const occurrence = occurrences.get(content) || 0;
      occurrences.set(content, occurrence + 1);
      result.set('#' + occurrence + ':' + content, item);
    } else {
      result.set(id == null || result.has(id) ? '#' + index : id, item);
    }
  }
  return result;
}

// #10290 (ui-resilience-errors-and-locks): replay only edits made while
// waiting for the primary. An empty initial view is not a deletion of the
// entire backup. Reuse the same keys as the explicit import preview.
export function mergePendingEdits(field, baseline, live, saved) {
  const before = items(field, baseline, true);
  const after = items(field, live, true);
  const merged = items(field, saved, true);
  for (const key of before.keys()) if (!after.has(key)) merged.delete(key);
  for (const [key, item] of after) {
    if (!before.has(key) || stableStringify(before.get(key)) !== stableStringify(item)) merged.set(key, item);
  }
  return Array.isArray(live) ? Array.from(merged.values()) : Object.fromEntries(merged);
}

export function deltaReplacementSummary(current, incoming) {
  const summary = { added: 0, overwritten: 0, deleted: 0, fields: [] };
  for (const field of new Set([...Object.keys(current), ...Object.keys(incoming)])) {
    const before = items(field, current[field]);
    const after = items(field, incoming[field]);
    let added = 0, overwritten = 0, deleted = 0;
    for (const [key, value] of before) {
      if (!after.has(key)) deleted++;
      else if (stableStringify(value) !== stableStringify(after.get(key))) overwritten++;
    }
    for (const key of after.keys()) if (!before.has(key)) added++;
    if (added || overwritten || deleted) {
      summary.fields.push(field);
      summary.added += added;
      summary.overwritten += overwritten;
      summary.deleted += deleted;
    }
  }
  return summary;
}
