'use strict';

/*
 * The program index has a narrower string-xref contract than interactive
 * memory xrefs. Its long-standing/cross-binary oracle is the canonical
 * ADR/ADRP + ADD/scalar-load surface. Generic memoryAccess support added for
 * #814-#816 must remain available for data/field consumers, but pair,
 * exclusive and LSE accesses into literal string storage are memory accesses,
 * not canonical string-address references. Keep those supplemental edges out
 * of the program string index without weakening the new memory consumers.
 */
const __programStringSectionNames = new Set([
  '__objc_methname', '__objc_classname', '__oslogstring', '__objc_methtype',
]);

function __programStringRanges() {
  const ranges = [];
  const seen = new Set();
  for (const slice of slices || []) {
    for (const region of slice?.regions || []) {
      const section = String(region?.section || '');
      if (!section || (!section.includes('cstring') && !__programStringSectionNames.has(section))) continue;
      const start = BigInt(region.vmAddr ?? 0);
      const size = BigInt(region.size ?? 0);
      if (size <= 0n) continue;
      const key = `${start}:${size}:${section}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ranges.push({ start, end:start + size });
    }
  }
  return ranges;
}

// The JS and WASM paths of scanProgram both project these tags and filter
// supplemental references inline. No second pass over instructions is needed.
workerIndexPolicy.stringRanges = __programStringRanges;
workerIndexPolicy.canonicalKinds = true;
