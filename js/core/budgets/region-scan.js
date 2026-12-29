// @ts-check

/** @param {number} remaining @param {bigint} size @param {bigint} remainingBytes */
export function splitLimit(remaining, size, remainingBytes) {
  if (!(remaining > 0) || remainingBytes <= 0n) return 0;
  return Math.max(1, Math.min(remaining, Number((BigInt(remaining) * size + remainingBytes - 1n) / remainingBytes)));
}

// Region bytes advance once per request, even on failure. Only successful
// scans debit result slots, so unused capacity carries over to later regions.
export function createProgramScanBudget(regions, limits) {
  let calls = limits.calls, refs = limits.refs, kinds = limits.kindWords;
  let remainingBytes = regions.reduce((sum, region) => sum + BigInt(region.size), 0n);
  return {
    nextRegion(size) {
      const share = {
        callLimit:splitLimit(calls, size, remainingBytes),
        refLimit:splitLimit(refs, size, remainingBytes),
        kindLimit:splitLimit(kinds, size, remainingBytes),
      };
      remainingBytes -= size;
      return share;
    },
    consume(scan) {
      calls = Math.max(0, calls - Number(scan.callCount ?? scan.callFrom?.length ?? 0));
      refs = Math.max(0, refs - Number(scan.refCount ?? scan.refFrom?.length ?? 0));
      kinds = Math.max(0, kinds - Number(scan.kindsCovered ?? scan.kinds?.length ?? 0));
    },
  };
}
