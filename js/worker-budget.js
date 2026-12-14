/* Shared hard limits for the classic analysis worker. */
(function installHexWorkerBudget(root) {
  const MiB = 1024 * 1024;
  root.HexWorkerBudget = Object.freeze({
    PROGRAM_INDEX_BYTES: 96 * MiB,
    /*
     * Function discovery already had a 400k output/data-candidate ceiling.
     * #555 added a shared cap for the previously-unbounded post-terminal and
     * branch-evidence collections. Give those two independently useful,
     * bounded cohorts one aggregate 800k pool instead of letting the existing
     * metadata candidates consume the entire new budget before code scanning.
     */
    FUNCTION_AUX_SLOTS: 800_000,
    SUPPLEMENTAL_READ_BYTES: 32 * MiB,
    SUPPLEMENTAL_RESIDENT_BYTES: 8 * MiB,
    SUPPLEMENTAL_REGIONS: 128,
    SUPPLEMENTAL_NAMES: 80_000,
    SUPPLEMENTAL_STRING_BYTES: 8 * MiB,
    SUPPLEMENTAL_OPERATIONS: 2_000_000,
    // Wall-clock stops made parse output depend on host speed. Work is strictly
    // bounded by the deterministic count/byte/operation limits; a wall-clock
    // stop applies only when an explicit wallClockMs limit is provided.
    SUPPLEMENTAL_WALL_MS: Infinity,
    createSupplementalBudget(options = {}) {
      const limits = options?.limits || options || {};
      const now = typeof limits.now === 'function'
        ? limits.now
        : (typeof options?.now === 'function' ? options.now : Date.now);
      const start = now();
      const rawWallMs = limits.maxWallMs !== undefined
        ? limits.maxWallMs
        : (limits.wallClockMs !== undefined ? limits.wallClockMs : options?.wallClockMs);
      // An omitted wall-clock limit is deterministic/unbounded. An explicit
      // malformed limit must not silently disable the caller's requested cap.
      const maxWallMs = rawWallMs === undefined
        ? Infinity
        : (typeof rawWallMs === 'number' && !Number.isNaN(rawWallMs) && rawWallMs >= 0
          ? rawWallMs : 0);
      const numLimit = (val, fallback) => {
        if (val === undefined) return fallback;
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return 0;
        return Math.min(Math.floor(val), Number.MAX_SAFE_INTEGER);
      };
      const maxRead = numLimit(limits.read, 32 * MiB);
      const maxResident = numLimit(limits.resident, 8 * MiB);
      const maxRegions = numLimit(limits.regions, 128);
      const maxNames = numLimit(limits.names, 80_000);
      const maxStrings = numLimit(limits.strings, 8 * MiB);
      const maxOperations = numLimit(limits.operations, 2_000_000);
      const used = { read:0, resident:0, regions:0, names:0, strings:0, operations:0 };
      let truncated = false;
      let truncationReason = null;
      const markTruncated = (reason) => {
        truncated = true;
        if (!truncationReason) truncationReason = reason;
      };
      const checkWall = () => {
        const current = now();
        if (typeof start !== 'number' || !Number.isFinite(start) || typeof current !== 'number' || !Number.isFinite(current)) {
          markTruncated('budget:wall-clock');
          return false;
        }
        if (Number.isFinite(maxWallMs) && current - start > maxWallMs) {
          markTruncated('budget:wall-clock');
          return false;
        }
        return true;
      };
      const take = (key, amount, limit) => {
        if (typeof amount !== 'number') return false;
        const n = amount;
        if (!Number.isFinite(n) || n < 0) return false;
        if (!checkWall()) return false;
        if (n > limit - used[key]) {
          markTruncated(`budget:${key}`);
          return false;
        }
        used[key] += n; return true;
      };
      return {
        get truncated() { return truncated; },
        get truncationReason() { return truncationReason; },
        markTruncated,
        takeRead:(n)=>take('read',n,maxRead), takeResident:(n)=>take('resident',n,maxResident),
        /*
         * Release must be as strict as take. Only a finite positive primitive
         * number may be returned to resident accounting (#1337, #3291).
         */
        releaseResident(n){ if(typeof n!=='number'||!Number.isFinite(n)||n<=0) return; used.resident=Math.max(0,used.resident-n); },
        takeRegion:(n=1)=>take('regions',n,maxRegions), takeName:(n=1)=>take('names',n,maxNames),
        takeString:(n)=>take('strings',n,maxStrings), takeOperation:(n=1)=>take('operations',n,maxOperations),
        expired:()=>!checkWall(), snapshot:()=>({...used,elapsedMs:now()-start,truncated,truncationReason}),
      };
    },
    functionAuxLimit(requested) {
      const n = typeof requested === 'number' && Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 0;
      return Math.min(800_000, Math.max(32_768, n * 2));
    },
    withinProgramBudget(currentBytes, temporaryBytes) {
      return typeof currentBytes === 'number' && Number.isFinite(currentBytes)
        && typeof temporaryBytes === 'number' && Number.isFinite(temporaryBytes)
        && currentBytes >= 0 && temporaryBytes >= 0
        && currentBytes + temporaryBytes <= 96 * MiB;
    },
  });
})(globalThis);
