// @ts-check
import { cilMetadataToken } from './metadata-layout.js';
import { readInternedCilHeapString } from './metadata-string-cache.js';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function createMetadataReader(bytes, view, layout, stringsStream, admission) {
  const { rowCounts, tableOffsets, rowSizes } = layout;
  const index = (pos, width) => width === 2 ? view.getUint16(pos, true) : view.getUint32(pos, true);
  const text = value => {
    // Preserve minimal metadata with an absent optional heap and null names.
    if (value === 0) return null;
    if (!stringsStream || value >= stringsStream.size) throw new TypeError('cil-definition-string-index-invalid');
    return readInternedCilHeapString(bytes, stringsStream, admission, value, utf8);
  };
  const readRows = (table, decode) => {
    // #8704: both definitions and manifest rows charge the same budget
    // before allocating the table, then charge work per decoded row.
    const count = rowCounts[table] || 0;
    if (count) admission?.chargeObjects(count);
    return Array.from({ length: count }, (_, i) => {
      const rid = i + 1, pos = tableOffsets[table] + i * rowSizes[table];
      admission?.chargeOperations(1);
      return { rid, token: cilMetadataToken(table, rid), ...decode(pos) };
    });
  };
  return { index, text, readRows };
}
