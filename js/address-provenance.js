/*
 * Control-flow-aware provenance for ARM64 ADR/ADRP address construction.
 *
 * Classic-script shape on purpose: worker-legacy.js is a classic worker, while
 * Node regression tests load this file through vm just like words.js.
 */
(function (global) {
  'use strict';

  const DEFAULT_WINDOW = 4096;
  const CALLER_SAVED_LAST = 18;
  const LINK_REGISTER = 30;

  function asBigInt(value) {
    if (value == null) return null;
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || !/^(?:[+-]?[0-9]+|0[xX][0-9a-fA-F]+)$/.test(text)) return null;
    try { return BigInt(text); } catch { return null; }
  }

  function create(options) {
    const opts = options || {};
    const window = typeof opts.pairWindow === 'number' && Number.isFinite(opts.pairWindow)
      ? Math.max(0, Math.floor(opts.pairWindow))
      : DEFAULT_WINDOW;
    const words = opts.words || global.Words;
    if (!words || !words.KIND) throw new Error('AddressProvenance requires Words');

    const pageOf = new Array(32).fill(null);
    const pageAt = new Array(32).fill(-1);
    // Entry fallback can supply the first linear memory access. Only a
    // completed address (ADR or ADD) may also supply pointer arithmetic.
    const MATERIALIZED = 1, DERIVED = 2;
    const addressFlags = new Uint8Array(32);
    // Keep the LDR/CMP history across streaming read blocks.
    const history = new Uint32Array(8);
    let cursor = 0, currentWord = 0;
    const prior = distance => history[(cursor - distance) & 7];
    const entryFallbackOf = new Array(32).fill(null);
    const entryFallbackAt = new Array(32).fill(-1);
    // Only consulted for live, non-derived fallback values.
    const entryFallbackHeader = new Array(32).fill(null);
    // enter() advances monotonically, so normalize external boundaries once.
    // Boundary inputs are address collections (#3339): a bare string is not an
    // iterable of addresses and must not decompose into per-character garbage.
    const addressCollection = (value) => {
      if (value == null) return [];
      if (typeof value === 'string') throw new TypeError('address-provenance-boundary-collection-required');
      if (typeof value[Symbol.iterator] !== 'function') throw new TypeError('address-provenance-boundary-collection-required');
      return [...value];
    };
    // Entry-kill register lists are registers, not addresses, but they are an
    // external boundary shape too: a truthy non-iterable must fail with the
    // named contract error instead of leaking a raw for...of TypeError.
    const registerCollection = (value) => {
      if (value == null) return [];
      if (typeof value === 'string' || typeof value[Symbol.iterator] !== 'function') {
        throw new TypeError('address-provenance-entry-kill-registers-required');
      }
      return [...value];
    };
    const entryKillCollection = (value) => {
      if (value == null) return [];
      if (typeof value === 'string' || typeof value[Symbol.iterator] !== 'function') {
        throw new TypeError('address-provenance-entry-kills-required');
      }
      return [...value];
    };
    // Boundary elements are the exactness contract: a structured/malformed
    // element (non-numeric, structured, non-canonical string) must fail
    // closed with a named error instead of being silently filtered, which
    // deleted the function boundary itself and let ADR/ADRP provenance leak
    // past it (#5084).
    const canonicalBoundary = (value) => {
      const boundary = asBigInt(value);
      if (boundary == null) throw new TypeError('address-provenance-boundary-address-invalid');
      return boundary;
    };
    const functionStarts = addressCollection(opts.functionStarts)
      .map(canonicalBoundary)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const startCount = functionStarts.length;
    let startIndex = 0;
    const rangeStart = asBigInt(opts.rangeStart);
    const rangeEnd = asBigInt(opts.rangeEnd);

    function inRange(target) {
      if (target == null) return false;
      if (rangeStart != null && target < rangeStart) return false;
      if (rangeEnd != null && target >= rangeEnd) return false;
      return true;
    }

    // Full branch entries are retained for the existing forward-target contract.
    // Non-canonical elements fail closed; only the semantic out-of-range
    // filter remains after the boundary contract is enforced.
    const branchEntries = new Set(
      addressCollection(opts.branchEntries)
        .map(canonicalBoundary)
        .filter((target) => inRange(target)),
    );

    // A backward edge is discovered after its target was already visited by a
    // linear scanner. The prepass can seed only the registers that may have
    // been redefined on that loop path. This is strictly more precise than
    // clearing every register at every back-edge target: unchanged bases remain
    // valid, while loop-carried clobbers fail closed on the first visit.
    const entryKills = new Map();
    for (const item of entryKillCollection(opts.entryKills)) {
      if (!Array.isArray(item) || item.length < 2) continue;
      // Validate the register-collection shape before the range filter: the
      // shape is the boundary contract, the range is semantic filtering.
      const registers = registerCollection(item[1]);
      const target = asBigInt(item[0]);
      if (target == null || !inRange(target)) continue;
      const regs = new Set();
      for (const value of registers) {
        const reg = value;
        if (Number.isInteger(reg) && reg >= 0 && reg < 32) regs.add(reg);
      }
      if (regs.size) {
        const prior = entryKills.get(target);
        if (prior) {
          for (const reg of regs) prior.add(reg);
        } else {
          entryKills.set(target, regs);
        }
      }
    }
    let generation = 0;

    function clear() {
      pageOf.fill(null);
      pageAt.fill(-1);
      addressFlags.fill(0);
      entryFallbackOf.fill(null);
      entryFallbackAt.fill(-1);
      generation++;
    }

    function invalidate(reg, preserveEntryFallback = false) {
      const r = reg;
      if (!Number.isInteger(r) || r < 0 || r >= 32) return;
      pageOf[r] = null;
      pageAt[r] = -1;
      if (!preserveEntryFallback) {
        addressFlags[r] = 0;
        entryFallbackOf[r] = null;
        entryFallbackAt[r] = -1;
      }
    }

    function kill(reg) {
      invalidate(reg);
    }

    function note(reg, value, index, materialized = false) {
      const r = reg, at = index;
      if (!Number.isInteger(r) || r < 0 || r >= 32 || !Number.isSafeInteger(at) || at < 0) return;
      const v = asBigInt(value);
      if (v == null) { kill(r); return; }
      entryFallbackOf[r] = null;
      entryFallbackAt[r] = -1;
      addressFlags[r] = materialized ? MATERIALIZED : 0;
      pageOf[r] = v;
      pageAt[r] = at;
    }

    function base(reg, index, options) {
      const r = reg, at = index;
      if (!Number.isInteger(r) || r < 0 || r >= 32 || !Number.isInteger(at)) return null;
      const born = pageAt[r];
      if (born >= 0 && at >= born && at - born <= window) return pageOf[r];
      if (!options?.allowEntryFallback) return null;
      const fallbackBorn = entryFallbackAt[r];
      if (fallbackBorn < 0 || at < fallbackBorn || at - fallbackBorn > window) return null;
      return entryFallbackOf[r];
    }

    // REG-LOOP-FIRST-ADD (#10197, tests/scan-parallel-equivalence.test.mjs).
    // ADRP; ADD X10,#128; NOP; loop: ADD X10,#1; LDRB [X10] must
    // reference page+129 twice even though X10 changes on the back-edge.
    // #1900/#2117: a bare page cannot start a new chain at the merge.
    function resolvePair(pair, index) {
      const { rn, rd } = pair;
      // REG-PRFM-PRFOP (#10130, scan-parallel-equivalence): PRFM [x1]
      // uses prfop and must not assign a GP destination.
      const add = !pair.load && !pair.store && !pair.prefetch;
      // #10205 (scan-parallel-equivalence.test.mjs): ADRP; ADD; loop:
      // PRFM [X10] sees the adjacent original pointer, never a derived step.
      const initialPrefetch = pair.prefetch && addressFlags[rn] === MATERIALIZED &&
        entryFallbackAt[rn] === index - 1;
      const source = base(rn, index, {
        allowEntryFallback: pair.load || pair.store || initialPrefetch ||
          (add && rn < 31 && rd < 31 && (addressFlags[rn] & MATERIALIZED)),
      });
      if (source == null) return null;
      const full = BigInt.asUintN(64, source + pair.imm);
      if (add) {
        if (pageOf[rn] != null) {
          note(rd, full, index, true);
        } else {
          // #6225: a derived value remains fallback-only, with the original
          // window even for a self-ADD. Capture its birth before killing rd.
          const born = entryFallbackAt[rn];
          kill(rd);
          entryFallbackOf[rd] = full;
          entryFallbackAt[rd] = born;
          addressFlags[rd] = MATERIALIZED | DERIVED;
        }
      } else if (pair.load && pair.gpDest !== false) {
        kill(rd);
      }
      return full;
    }

    function scanIndexAt(pc) {
      if (rangeStart == null) return null;
      const delta = pc - rangeStart;
      if (delta < 0n || delta % 4n !== 0n) return null;
      const index = delta / 4n;
      return index <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(index) : null;
    }

    function markForwardEntry(target, pc) {
      if (target == null || target <= pc + 4n || !inRange(target)) return;
      branchEntries.add(target);
    }

    function endFirstVisit(keepDerived, header = null, kills = null) {
      for (let r = 0; r < 32; r++) {
        if (entryFallbackOf[r] == null) continue;
        // #10205 (scan-parallel-equivalence.test.mjs): an inner loop
        // writing X12 leaves the outer X10 pointer usable for its first
        // ADD (YWP 0x100c56fa8). Never carry a derived step this way.
        const derived = addressFlags[r] & DERIVED;
        if (!derived && header != null && header > entryFallbackHeader[r] && !kills?.has(r)) continue;
        if (!keepDerived && derived) kill(r);
        else addressFlags[r] &= ~MATERIALIZED;
      }
    }

    function enter(pcValue, word) {
      history[cursor] = currentWord;
      cursor = (cursor + 1) & 7;
      currentWord = word;
      const pc = asBigInt(pcValue);
      if (pc == null) return false;
      let fullBoundary = false;
      while (startIndex < startCount) {
        const start = functionStarts[startIndex];
        if (start < pc) { fullBoundary = true; startIndex++; continue; }
        if (start === pc) { fullBoundary = true; startIndex++; continue; }
        break;
      }
      if (branchEntries.delete(pc)) fullBoundary = true;
      if (fullBoundary) {
        clear();
        entryKills.delete(pc);
        return true;
      }
      const kills = entryKills.get(pc);
      if (kills) {
        endFirstVisit(false, pc, kills);
        const scanIndex = scanIndexAt(pc);
        for (const reg of kills) {
          const r = reg;
          // #289: direct xrefs discard loop-killed pages even when
          // adjacent. Only a completed chain may supply a first visit.
          if (opts.materializedEntryOnly && !addressFlags[r]) {
            kill(r);
            continue;
          }
          // #10205 (scan-parallel-equivalence.test.mjs): even an adjacent
          // ADR or ADRP+ADD must expire on a counted loop exit. Preserve
          // #6225's adjacent exact base exception for bare pages.
          if (!(addressFlags[r] & MATERIALIZED) && scanIndex != null &&
              pageOf[r] != null && pageAt[r] === scanIndex - 1) continue;
          if (Number.isInteger(r) && r >= 0 && r < 32 && pageOf[r] != null) {
            entryFallbackOf[r] = pageOf[r];
            entryFallbackAt[r] = pageAt[r];
            entryFallbackHeader[r] = pc;
          }
          invalidate(r, true);
        }
        entryKills.delete(pc);
        generation++;
        return true;
      }
      return false;
    }

    function killCallClobbered() {
      // AAPCS64 caller-clobbered argument/temporary registers are x0-x18.
      // BL/BLR additionally overwrite x30 architecturally with the return
      // address, so stale address provenance must never survive in LR.
      for (let reg = 0; reg <= CALLER_SAVED_LAST; reg++) kill(reg);
      kill(LINK_REGISTER);
    }

    function loadsGp(word, reg) {
      return reg !== 31 && reg === (word & 31) &&
        ((word & 0x3fc00000) === 0x39400000 ||
         ((word & 0x3fe00c00) === 0x38400400 && ((word >>> 5) & 31) !== reg));
    }

    // #10205 (scan-parallel-equivalence.test.mjs): MOV W11,#256;
    // LDRB W12,[X9]; CMP W11,W12; B.NE always skips the following ADD.
    // Look back at most six instructions before the load. Each MOVK
    // supersedes one halfword. CMP W only observes the low 32 bits.
    function exceedsLoadRange(load, reg) {
      const size = load >>> 30;
      if (size >= 2 || ((load & 0x3fe00c00) === 0x38400400 && ((load >>> 5) & 31) === reg)) return false;
      let outside = size === 0 ? 0xffffff00 : 0xffff0000;
      for (let distance = 3; distance <= 8 && outside; distance++) {
        const w = prior(distance);
        if (w === 0xd503201f) continue;
        const op = (w >>> 29) & 3, half = (w >>> 21) & 3;
        if ((w & 0x1f800000) !== 0x12800000 || (w & 31) !== reg ||
            op === 1 || (half >= 2 && !(w >>> 31))) break;
        const shift = half * 16;
        const value = half < 2 ? ((w >>> 5) & 0xffff) << shift : 0;
        if (op !== 3) return !!((op === 0 ? ~value : value) & outside); // MOVN/MOVZ
        if (value & outside) return true;
        if (half < 2) outside &= ~(0xffff << shift);
      }
      return false;
    }

    // #10205 (scan-parallel-equivalence.test.mjs): MOV W11,#3 followed
    // by TBNZ W11,#0,skip bypasses the ADD. Only keep arithmetic across
    // a forward B.EQ/B.NE if an unshifted CMP of distinct W registers
    // tests a fresh load, e.g. LDRB W12,[X9]; CMP W11,W12; B.NE.
    function comparesLoadedWord(branch) {
      const previousWord = prior(1), load = prior(2);
      if ((branch & 0xff00001e) !== 0x54000000 || (previousWord & 0xffe0fc1f) !== 0x6b00001f) return false;
      const rn = (previousWord >>> 5) & 31, rm = (previousWord >>> 16) & 31;
      if (rn === rm || rn === 31 || rm === 31 || !(loadsGp(load, rn) || loadsGp(load, rm))) return false;
      const other = (load & 31) === rn ? rm : rn;
      return (branch & 1) === 0 || !exceedsLoadRange(load, other);
    }

    function control(word, pcValue, kind) {
      const pc = asBigInt(pcValue);
      if (pc == null) { clear(); return { barrier: true, target: null }; }
      const K = words.KIND;
      if (kind === K.CALL || kind === K.INDCALL) {
        const target = kind === K.CALL ? words.branchImm26(word, pc) : null;
        if (kind === K.CALL) markForwardEntry(target, pc);
        killCallClobbered();
        return { barrier: false, call: true, target };
      }
      if (kind === K.CONDBR) {
        const target = words.condBranchTarget(word, pc);
        const rt = word & 31, previousWord = prior(1);
        const compareBranch = (word & 0x7e000000) === 0x34000000;
        const testsLoad = compareBranch && loadsGp(previousWord, rt);
        // REG-LOOP-FIRST-ADD (tests/scan-parallel-equivalence.test.mjs):
        // after three iterations of ADD X9,X9,#16 the exit cannot use +16.
        // CBZ/CBNZ testing a fresh GP load (LDRB W11,[X10],#1; CBNZ W11)
        // can fall through immediately, so retain it for memory uses only.
        if (target != null && target <= pc) {
          endFirstVisit(testsLoad, target);
        } else if (!testsLoad) {
          // MOV W10,#3; NOP; CBNZ W10,skip still bypasses the ADD.
          // Also admit an immediate test of a direct BL result in X0/W0
          // (YWP 0x10016679c), which can fall through on the first visit.
          const testsCall = compareBranch && rt === 0 && (previousWord >>> 26) === 0x25;
          if (!testsCall && !comparesLoadedWord(word)) endFirstVisit(false);
        }
        markForwardEntry(target, pc);
        return { barrier: false, conditional: true, target };
      }
      if (kind === K.BRANCH) {
        const target = words.branchImm26(word, pc);
        markForwardEntry(target, pc);
        clear();
        return { barrier: true, target };
      }
      if (kind === K.RET || kind === K.TRAP) {
        clear();
        return { barrier: true, target: null };
      }
      return { barrier: false, target: null };
    }

    return {
      enter, note, base, resolvePair, kill, clear, control,
      get generation() { return generation; },
      get pendingEntries() { return branchEntries.size + entryKills.size; },
      get branchEntryCount() { return branchEntries.size; },
      entryKillsSnapshot() { return entryKills.size > 0 ? entryKills : null; },
      get pairWindow() { return window; },
    };
  }

  global.AddressProvenance = Object.freeze({ create, DEFAULT_WINDOW, CALLER_SAVED_LAST, LINK_REGISTER });
})(typeof globalThis !== 'undefined' ? globalThis : self);
