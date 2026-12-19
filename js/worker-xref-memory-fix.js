'use strict';

/*
 * Add the memory forms from issues #814-#816 without replacing the hardened
 * xref scanner installed by worker-fixes.js.  The control boundaries,
 * ADR/ADRP provenance window, register invalidation and existing pairedOffset
 * path below intentionally remain byte-for-byte equivalent to that scanner;
 * memoryAccess() only contributes additional proven memory hits.  This keeps
 * the existing cross-binary xref set monotonic while covering pair/exclusive/
 * LSE operands that pairedOffset() cannot describe.
 */

/*
 * The program index has a narrower string-xref contract than interactive
 * memory xrefs. Its long-standing/cross-binary oracle is the canonical
 * ADR/ADRP + ADD/scalar-load surface. Generic memoryAccess support added for
 * #814-#816 must remain available for data/field consumers, but pair,
 * exclusive and LSE accesses into literal string storage are memory accesses,
 * not canonical string-address references. Keep those supplemental edges out
 * of the program string index without weakening the new memory consumers.
 */
const __scanProgramWithExtendedMemoryRefs = scanProgram;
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

function __inProgramStringRange(addr, ranges) {
  for (const range of ranges) if (addr >= range.start && addr < range.end) return true;
  return false;
}

async function __isSupplementalMemoryRef(region, site) {
  if (site < region.vmAddr || site + 4n > region.vmAddr + region.size) return false;
  const off = Number(site - region.vmAddr);
  if (!Number.isSafeInteger(off) || off < 0) return false;
  const raw = await readRange(region.fileOffset + BigInt(off), 4);
  if (raw.length < 4) return false;
  const word = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, true);

  // These are the pre-existing canonical program-reference routes. Never
  // filter them; current-main accuracy is defined over exactly this surface.
  const rel = Words.pcRelTarget(word, site);
  if (rel && !rel.page) return false;
  if (Words.pairedOffset(word)) return false;
  if (Words.classifyWord(word) === Words.KIND.LITERAL) return false;

  // Any remaining indexed edge emitted by scanProgram can only come from the
  // supplemental generic memoryAccess route introduced for #814-#816.
  return Words.memoryAccess(word) != null;
}

scanProgram = async function scanProgramCanonicalStringRefs(args) {
  const result = await __scanProgramWithExtendedMemoryRefs(args);
  // #9993 ratchet: the cancelled scanProgram variant has no `refCount`/`ref*`;
  // the `in` check narrows to the success variant (absent refCount returned before).
  if (!result || result.cancelled || !('refCount' in result) || !result.refCount) return result;
  if (typeof __inlineStringRefFilteredResults !== 'undefined' && __inlineStringRefFilteredResults.has(result)) {
    return result;
  }

  const region = regions.get(args.regionId);
  const stringRanges = __programStringRanges();
  if (!region || !stringRanges.length) return result;

  const count = Math.min(
    Number(result.refCount) || 0,
    result.refFrom?.length || 0,
    result.refTo?.length || 0,
    result.refKind?.length || 0,
  );
  if (!count) return result;

  const keep = new Uint8Array(count);
  let kept = 0;
  let changed = false;
  for (let i = 0; i < count; i++) {
    if (cancelled(args.requestId, args.epoch)) return { cancelled:true, __transfer:[] };
    const target = result.refTo[i];
    let drop = false;
    if (__inProgramStringRange(target, stringRanges)) {
      drop = await __isSupplementalMemoryRef(region, result.refFrom[i]);
    }
    if (drop) {
      changed = true;
    } else {
      keep[i] = 1;
      kept++;
    }
  }
  if (!changed) return result;

  const refFrom = new BigUint64Array(kept);
  const refTo = new BigUint64Array(kept);
  const refKind = new Uint8Array(kept);
  for (let i = 0, j = 0; i < count; i++) {
    if (!keep[i]) continue;
    refFrom[j] = result.refFrom[i];
    refTo[j] = result.refTo[i];
    refKind[j] = result.refKind[i];
    j++;
  }

  result.refFrom = refFrom;
  result.refTo = refTo;
  result.refKind = refKind;
  result.refCount = kept;
  result.__transfer = [
    result.callFrom.buffer, result.callTo.buffer,
    refFrom.buffer, refTo.buffer, refKind.buffer,
    result.kinds.buffer,
  ];
  return result;
};

findXrefs = async function findXrefsCanonicalMemory({ regionId, target, limit, requestId, epoch }) {
  const region = regions.get(regionId);
  if (!region) throw new Error('Unknown region.');
  const want = canonicalAddress(target);
  const cap = Math.min(Number(limit) || 2000, 2000);
  const total = Number(region.size);
  const out = [];
  const pageOf = new Array(32).fill(null);
  const pageAt = new Int32Array(32); pageAt.fill(-1);
  let index = 0, pos = 0;

  const pushHit = (byteOff, pc, kind) => {
    out.push({ row:byteOff / 4, addr:pc, kind });
    return out.length >= cap;
  };

  while (pos < total && out.length < cap) {
    if (cancelled(requestId, epoch)) return { results:out, cancelled:true, capped:false };
    const blk = await readRange(region.fileOffset + BigInt(pos), Math.min(1024 * 1024, total - pos));
    if (blk.length < 4) break;
    const words = Math.floor(blk.length / 4);
    const dv = new DataView(blk.buffer, blk.byteOffset, words * 4);

    for (let i = 0; i < words; i++, index++) {
      const w = dv.getUint32(i * 4, true);
      const byteOff = pos + i * 4;
      const pc = region.vmAddr + BigInt(byteOff);
      const direct = Words.wordTarget(w, pc);
      if (direct != null && direct === want && pushHit(byteOff, pc, Words.classifyWord(w) === Words.KIND.LITERAL ? 'load' : 'branch')) break;

      /* Preserve worker-fixes.js control-boundary semantics exactly. */
      if (__controlBoundary(w)) {
        __clearPages(pageOf, pageAt);
        continue;
      }

      const rel = Words.pcRelTarget(w, pc);
      if (rel) {
        if (rel.reg < 31) {
          pageOf[rel.reg] = rel.value;
          pageAt[rel.reg] = index;
        }
        if (!rel.page && rel.value === want && pushHit(byteOff, pc, 'address')) break;
        continue;
      }

      /* Preserve the pre-existing ADRP+ADD/ordinary unsigned-offset route. */
      const pair = Words.pairedOffset(w);
      let propagated = -1;
      if (pair && pageOf[pair.rn] != null && index - pageAt[pair.rn] <= __XREF_PAIR_WINDOW) {
        const full = BigInt.asUintN(64, pageOf[pair.rn] + pair.imm);
        if (full === want && pushHit(byteOff, pc, pair.load ? 'load' : pair.store ? 'store' : 'address')) break;
        if (!pair.load && !pair.store && !pair.prefetch) {
          if (pair.rd < 31) {
            pageOf[pair.rd] = full;
            pageAt[pair.rd] = index;
            propagated = pair.rd;
          }
        } else if (pair.load && pair.gpDest !== false && pair.rd < 31) {
          pageOf[pair.rd] = null;
          pageAt[pair.rd] = -1;
        }
      }

      /*
       * memoryAccess is supplemental only.  If pairedOffset already describes
       * the same ordinary scalar access, it remains authoritative above.  The
       * new route therefore cannot delete an existing xref; it only surfaces
       * memory shapes pairedOffset cannot represent.
       */
      const mem = Words.memoryAccess(w);
      if (mem && !pair && !mem.indexed && mem.disp != null &&
          pageOf[mem.base] != null && index - pageAt[mem.base] <= __XREF_PAIR_WINDOW) {
        const first = mem.mode === 'post' ? pageOf[mem.base] : BigInt.asUintN(64, pageOf[mem.base] + mem.disp);
        const hitKind = mem.rmw ? 'rmw' : mem.load ? 'load' : 'store';
        if (first === want && pushHit(byteOff, pc, hitKind)) break;

        // LDP/STP/LDPSW transfer the second element at the next element-size
        // address.  size is the whole pair; elementSize is decoder-authoritative.
        if (mem.pair && Number.isSafeInteger(mem.elementSize) && mem.elementSize > 0) {
          const second = BigInt.asUintN(64, first + BigInt(mem.elementSize));
          if (second === want && pushHit(byteOff, pc, hitKind)) break;
        }
      }
      if (mem) {
        if (mem.load && !mem.vector && mem.pair && mem.reg2 != null && mem.reg2 < 31) {
          pageOf[mem.reg2] = null;
          pageAt[mem.reg2] = -1;
        }
        if ((mem.mode === 'pre' || mem.mode === 'post') && mem.base != null && mem.base < 31) {
          pageOf[mem.base] = null;
          pageAt[mem.base] = -1;
        }
        if (mem.statusReg != null && mem.statusReg < 31) {
          pageOf[mem.statusReg] = null;
          pageAt[mem.statusReg] = -1;
        }
      }

      /* Preserve the original register-provenance invalidation contract. */
      if (__writesLowReg(w)) {
        const d = w & 31;
        if (d < 31 && d !== propagated) {
          pageOf[d] = null;
          pageAt[d] = -1;
        }
      }
    }

    pos += words * 4;
    scanProgress(requestId, epoch, pos, total, out.length);
    await yieldToQueue();
  }
  return { results:out, cancelled:false, capped:out.length >= cap };
};