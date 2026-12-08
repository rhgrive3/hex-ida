// @ts-check
/**
 * Structural discovery of a scalar, native constant-section threshold/coefficient
 * lookup. This reports a likely numeric processing body, never a domain label
 * or provenance of the other factors. Unsupported lowering stays unknown.
 */
import { decodeAddImm, decodeAdr, decodeAdrp, decodeImmMem, decodeRegUsage,
  isCondBranch, isRet, isUncondBranch, readU32LE } from './arm64-insn-bits.js';
import { MAX_CODE_BYTES } from './wasm-input-builder.js';

const MAX_PREFIX_WORDS = 2048;
const MAX_TABLE_ROWS = 256;
const MAX_CANDIDATES = 32;
const MAX_CFG_TRIALS = 128;
const NOP = 0xd503201f;
const match = (word, mask, value) => ((word & mask) >>> 0) === value;
const signed = (value, bits) => (value << (32 - bits)) >> (32 - bits);
const gp = (word, at) => (word >>> at) & 31;

function branchTarget(word, at) {
  if (match(word, 0xfc000000, 0x14000000)) return at + signed(word & 0x3ffffff, 26) * 4;
  if (match(word, 0x7e000000, 0x36000000)) return at + signed((word >>> 5) & 0x3fff, 14) * 4;
  if (isCondBranch(word)) return at + signed((word >>> 5) & 0x7ffff, 19) * 4;
  return null;
}

/** Recover integer entry argument and table pointer on every modeled edge into the loop.
 * @param {(offset:number)=>number} read
 * @param {bigint} va
 * @param {number} start
 * @param {number} end
 * @param {number} loop
 * @param {number} branch
 */
function stateAtLoop(read, va, start, end, loop, branch) {
  // Integer tokens 0–7 stand for the input's full width, 8–15 for its low word.
  // BigInt tokens stand for known virtual addresses; null is unknown.
  /** @type {Array<number | bigint | null>} */
  const entry = Array.from({ length:31 }, (_, i) => i < 8 ? i : null);
  const states = new Map([[start, entry]]);
  const pending = [start];
  for (let cursor = 0; cursor < pending.length; cursor++) {
    // Every merge either creates a new state or turns at least one value
    // unknown. Still bound work for unusual/malformed control flow.
    if (cursor >= MAX_PREFIX_WORDS * 4) return null;
    const pc = pending[cursor];
    if (pc === loop) continue;
    const next = states.get(pc).slice();
    const w = read(pc);
    if (isRet(w)) continue;
    const conditional = isCondBranch(w);
    if (conditional || isUncondBranch(w)) {
      const target = branchTarget(w, pc);
      if (target == null) return null; // unknown indirect jump could reach the loop
      if (!merge(target, next)) return null;
      if (conditional && !merge(pc + 4, next)) return null;
      continue;
    }
    const use = decodeRegUsage(w);
    if (use.isCall) {
      next.fill(null, 0, 19); // caller-saved x0–x18
      next[30] = null;
    } else {
      const adr = decodeAdr(w), page = decodeAdrp(w);
      const add = (w >>> 31) === 1 ? decodeAddImm(w) : null;
      const rd = w & 31;
      const fullMov = match(w, 0xffe0ffe0, 0xaa0003e0);
      const wordMov = match(w, 0xffe0ffe0, 0x2a0003e0);
      /** @type {number|bigint|null} */
      let assignment = null;
      if (fullMov || wordMov) {
        const src = next[gp(w, 16)];
        assignment = fullMov ? src ?? null : typeof src === 'number' ? (src & 7) + 8 : null;
      } else if (adr) assignment = va + BigInt(pc) + adr.delta;
      else if (page) assignment = ((va + BigInt(pc)) & ~0xfffn) + page.pageDelta;
      else if (add) {
        const src = next[add.rn];
        if (typeof src === 'bigint') assignment = src + BigInt(add.imm);
      }

      if (use.gpWrite) {
        for (let r = 0; r < 31; r++) if (use.gpWrite & (1 << r)) next[r] = null;
      } else if (!(use.gpRead || use.fpRead || use.fpWrite || w === NOP ||
          w === 0xd503233f || w === 0xd503237f || // PACIASP / PACIBSP
          match(w, 0x7fbffc00, 0x1e270000))) { // FMOV from W/X to S/D
        // No trustworthy register effect from the shared decoder.
        next.fill(null);
      }
      // Supported PAC hints operate on LR; never keep LR as a known address.
      if (w === 0xd503233f || w === 0xd503237f) next[30] = null;
      if (rd < 31 && assignment != null) next[rd] = assignment;
    }
    if (!merge(pc + 4, next)) return null;
  }
  return states.get(loop) ?? null;

  function merge(to, values) {
    if (to < start || to >= end) return true; // exit/tail edge
    if (to > loop && to <= branch) return false; // interior/successor entry is not this modeled lookup
    const prev = states.get(to);
    if (!prev) { states.set(to, values.slice()); pending.push(to); return true; }
    const after = prev.map((v, i) => Object.is(v, values[i]) ? v : null);
    if (after.some((v, i) => v !== prev[i])) { states.set(to, after); pending.push(to); }
    return true;
  }
}

/** @param {Array<{name:string,va:bigint|null,bytes:Uint8Array}>} sections */
function tableRows(sections, address, load, coeff, stepDirection, signedKeys) {
  // Only named constant sections supported by the input adapter.
  // The table bytes must all be uniquely resident in one section.
  const residents = sections.filter((s) => typeof s?.va === 'bigint' && s.bytes instanceof Uint8Array);
  const sectionsAt = residents.filter((s) => address >= s.va && address < s.va + BigInt(s.bytes.length));
  if (sectionsAt.length !== 1 ||
      !/^(?:__TEXT[.,]__const|\.rodata(?:\..*)?|\.rdata(?:\..*)?)$/.test(sectionsAt[0].name)) return 0;
  const { bytes, va } = sectionsAt[0];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = Number(address - va), previous = null, hasNormal = false;
  const unsignedMax = (1n << BigInt(8 * load.width)) - 1n;
  const signedMin = -(1n << BigInt(8 * load.width - 1));
  const terminator = stepDirection < 0 ? (signedKeys ? signedMin : 0n) :
    (signedKeys ? -signedMin - 1n : unsignedMax);
  for (let row = 0; row < MAX_TABLE_ROWS && at + load.disp <= view.byteLength; row++, at += load.disp) {
    const value = load.width === 8
      ? signedKeys ? view.getBigInt64(at, true) : view.getBigUint64(at, true)
      : BigInt(signedKeys ? view.getInt32(at, true) : view.getUint32(at, true));
    if (previous != null && (stepDirection < 0 ? value >= previous : value <= previous)) return 0;
    const field = at + load.disp + coeff.disp;
    const f = coeff.width === 8 ? view.getFloat64(field, true) : view.getFloat32(field, true);
    const minNormal = coeff.width === 8 ? 2 ** -1022 : 2 ** -126;
    if (!Number.isFinite(f) || (f !== 0 && Math.abs(f) < minNormal)) return 0;
    hasNormal ||= f !== 0;
    if (value === terminator) {
      const endAddress = address + BigInt((row + 1) * load.disp);
      const overlaps = residents.some((s) => s !== sectionsAt[0] && s.va < endAddress &&
        s.va + BigInt(s.bytes.length) > address);
      return row >= 2 && hasNormal && !overlaps ? row + 1 : 0;
    }
    previous = value;
  }
  return 0;
}

/** Follow scalar FP dependencies in one fallthrough block. */
function findConversion(read, branch, end, load) {
  const limit = Math.min(end, branch + 4 + 12 * 4);
  let coeff = null, coefficientLive = false, derived = 0;
  for (let pc = branch + 4; pc < limit; pc += 4) {
    const w = read(pc), use = decodeRegUsage(w);
    if (use.isBranch || use.isRet || use.isCall || (use.gpWrite & (1 << load.rn))) return null;
    const mem = decodeImmMem(w);
    if (!coeff && mem?.isFloat && !mem.isStore && !mem.writeback &&
        mem.rn === load.rn && (mem.width === 4 || mem.width === 8) &&
        load.disp + mem.disp >= load.width && mem.disp + mem.width <= 0) {
      coeff = mem;
      coefficientLive = true;
      continue;
    }
    if (!coeff) {
      if (!(use.gpRead || use.gpWrite || use.fpRead || use.fpWrite || w === NOP)) return null;
      continue;
    }
    const sizeBit = coeff.width === 8 ? 0x00400000 : 0;
    if (match(w, 0x7ffe0000, (0x1e380000 | sizeBit)) && (w & 31) < 31 &&
        (derived & (1 << gp(w, 5)))) return { coeff, convert:pc };
    const inputBits = (1 << gp(w, 5)) | (1 << gp(w, 16));
    const multiplied = match(w, 0xffe0fc00, 0x1e200800 | sizeBit) &&
      Boolean(inputBits & ((coefficientLive ? 1 << coeff.rt : 0) | derived));
    if (use.fpWrite & (1 << coeff.rt)) {
      // If an intervening instruction overwrites the source, only the previous
      // calculated dependences may survive it.
      coefficientLive = false;
    }
    if (!(use.gpRead || use.gpWrite || use.fpRead || use.fpWrite || w === NOP)) return null;
    derived &= ~use.fpWrite;
    if (multiplied) derived |= 1 << (w & 31);
  }
  return null;
}

/**
 * @param {{codeBytes:Uint8Array|null,textLo:bigint|null,dataSections:Array<{name:string,va:bigint|null,bytes:Uint8Array}>|null,program:{functionRange:(addr:bigint)=>({start:bigint,end:bigint|null}|null)},signal?:AbortSignal|null}} input
 */
export async function findThresholdCoefficients({ codeBytes, textLo, dataSections, program, signal }) {
  signal?.throwIfAborted();
  if (!(codeBytes instanceof Uint8Array) || typeof textLo !== 'bigint' ||
      (textLo & 3n) !== 0n || !dataSections?.length || !program?.functionRange) return [];
  const end = Math.min(codeBytes.length, MAX_CODE_BYTES) & ~3;
  const read = (/** @type {number} */ pc) => readU32LE(codeBytes, pc);
  const output = [];
  let trials = 0;
  for (let branch = 0; branch + 4 < end; branch += 4) {
    if (branch && (branch & 0xfffff) === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0)); // clock-ok: cooperative yield to UI and cancellation
      signal?.throwIfAborted();
    }
    const w = read(branch), condition = w & 15;
    if (!match(w, 0xff000010, 0x54000000) || ![3, 8, 11, 12].includes(condition)) continue;
    const loop = branchTarget(w, branch);
    if (loop == null || loop < 0 || branch - loop < 8 || branch - loop > 32) continue;
    const load = decodeImmMem(read(loop));
    if (!load?.isPostIndex || load.isStore || load.isFloat || (load.width !== 4 && load.width !== 8) ||
        load.rt === load.rn || load.rt === 31 || load.rn === 31 ||
        load.disp < load.width + 4 || load.disp > 256 || (load.disp & 3) !== 0) continue;
    let at = loop + 4;
    while (at < branch && read(at) === NOP) at += 4;
    if (at >= branch) continue;
    const cmp = read(at);
    if (!match(cmp, 0xffe0fc1f, load.width === 8 ? 0xeb00001f : 0x6b00001f)) continue;
    const lhs = gp(cmp, 5), rhs = gp(cmp, 16);
    const flipped = lhs !== load.rt;
    const key = flipped ? lhs : rhs;
    if (lhs === rhs || (flipped && rhs !== load.rt) || key === load.rn || key === 31) continue;
    for (at += 4; at < branch && read(at) === NOP; at += 4) { /* Preserve flags. */ }
    if (at !== branch) continue;

    const va = textLo + BigInt(loop), fn = program.functionRange(va);
    if (typeof fn?.start !== 'bigint' || typeof fn?.end !== 'bigint' || fn.start < textLo ||
        fn.end > textLo + BigInt(end) || fn.start >= va || fn.end <= textLo + BigInt(branch + 4) ||
        ((fn.start | fn.end) & 3n) !== 0n) continue;
    const start = Number(fn.start - textLo), fnEnd = Number(fn.end - textLo);
    if (loop - start > MAX_PREFIX_WORDS * 4) continue;
    const conversion = findConversion(read, branch, fnEnd, load);
    if (!conversion) continue;
    if (++trials > MAX_CFG_TRIALS) break;
    const state = stateAtLoop(read, textLo, start, fnEnd, loop, branch);
    const origin = state?.[key], table = state?.[load.rn];
    if (typeof origin !== 'number' || (load.width === 8 && origin >= 8) ||
        typeof table !== 'bigint') continue;
    const descending = (condition === 8 || condition === 12) !== flipped;
    const rowCount = tableRows(dataSections, table, load, conversion.coeff, descending ? -1 : 1,
      condition === 11 || condition === 12);
    if (!rowCount) continue;
    output.push({ addr:fn.start, site:va, table, keyArg:origin & 7,
      keyBits:load.width * 8, rowCount, conversionSite:textLo + BigInt(conversion.convert) });
    if (output.length >= MAX_CANDIDATES) break;
  }
  return output;
}
