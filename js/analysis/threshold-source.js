// @ts-check
/**
 * Conservative ARM64 register-origin witnesses for an integer coefficient lookup.
 * A witness proves a register dependence at one call site, not a business label
 * or the arithmetic meaning of the producer's return value.
 */
import { decodeBrReg, decodeRegUsage, isPauthBlr, isRet } from './arm64-insn-bits.js';

/** @typedef {{start:bigint,end:bigint}} Range */
/** @typedef {{addr:bigint,site:bigint,keyArg:number,keyBits?:number}} Anchor */
/** @typedef {{functionRange:(address:bigint)=>Range|null,
 * callersOf:(address:bigint,options:{include:string[],limit:number})=>{addr?:bigint,from?:bigint,site:bigint}[]}} Graph */
/** @typedef {{addr:bigint,site:bigint,consumer:bigint,consumerSite:bigint,keyArg:number}} Witness */

const MAX_CODE_BYTES = 32 * 1024 * 1024;
const MAX_ANCHORS = 32;
const MAX_CALLERS_PER_ANCHOR = 24;
const MAX_CALLER_WORDS = 4096;
const MAX_TRANSFER_STEPS = 16384;
const GLOBAL_WORDS = 32768;
const MAX_RESULTS = 64;
const CALL_SAVED_FROM = 19;
const signed = (n, bits) => (n << (32 - bits)) >> (32 - bits);
const directOffset = (w) => signed(w & 0x03ffffff, 26);
const local = (i, n) => i >= 0 && i < n;
const bl = (w) => (w >>> 26) === 0x25;
const b = (w) => (w >>> 26) === 0x05;

function conditionalOffset(w) {
  if (((w & 0xff000010) >>> 0) === 0x54000000 || (w & 0x7e000000) === 0x34000000) {
    return signed((w >>> 5) & 0x7ffff, 19);
  }
  if ((w & 0x7e000000) === 0x36000000) return signed((w >>> 5) & 0x3fff, 14);
  return null;
}

function knownNoRegisterEffect(w) {
  // NOP and the low HINT encodings without architectural GPR writes. Do not
  // accept every HINT (PAuth has implicit writes to GPRs including x17/x30).
  return w === 0xd503201f;
}

function bitwiseCopy(w, keyBits) {
  // MOV Xd,Xm or MOV Wd,Wm, i.e. ORR d,ZR,m without shift or inversion.
  return ((w & 0x7fe0ffe0) === 0x2a0003e0 && (keyBits === 32 || w >>> 31))
    ? (w >>> 16) & 31
    : -1;
}

/** @param {{view:DataView,textLo:bigint,caller:bigint,range:Range,anchor:Anchor,
 * isExactStart:(address:bigint)=>boolean,remaining:{words:number,transfers:number},signal?:AbortSignal}} input
 * @returns {Witness[]} */
function traceCaller({ view, textLo, caller, range, anchor, isExactStart, remaining, signal }) {
  const bodyOff = Number(caller - textLo);
  const n = Number((range.end - caller) / 4n);
  if (n < 1 || n > MAX_CALLER_WORDS || remaining.words < n) return [];
  remaining.words -= n;
  const words = Array.from({ length:n }, (_, i) => view.getUint32(bodyOff + i * 4, true));
  const keyBits = anchor.keyBits === 32 ? 32 : 64;
  const siteOf = (i) => caller + BigInt(i * 4);
  const successors = [];
  const consume = [];
  // Stop before using a partially modeled CFG. In particular, an indirect
  // branch may jump into the middle of the claimed chain along another path.
  for (let i = 0; i < n; i++) {
    const w = words[i];
    const next = i + 1;
    const condition = conditionalOffset(w);
    if (bl(w) && siteOf(i + directOffset(w)) === anchor.addr) consume.push(i);
    if (isRet(w)) successors.push([]);
    else if (b(w)) {
      const j = i + directOffset(w);
      if (local(j, n)) successors.push([j]);
      else {
        const target = siteOf(j);
        const exact = isExactStart(target);
        successors.push(exact ? [] : null);
        if (exact && target === anchor.addr) consume.push(i);
      }
    } else if (condition != null) {
      const j = i + condition;
      if ((!local(j, n) && !isExactStart(siteOf(j))) || next >= n) successors.push(null);
      else successors.push(local(j, n) && j !== next ? [j, next] : [next]);
    } else {
      const controlGroup = ((w >>> 25) & 0x7) === 0x2;
      const usage = decodeRegUsage(w);
      const unresolved = decodeBrReg(w) >= 0 || (controlGroup && !usage.isCall && !knownNoRegisterEffect(w));
      successors.push(unresolved || next >= n ? null : [next]);
    }
  }
  if (!consume.length) return [];

  // Each element is a must-origin (producer instruction index + 1), or 0
  // for unknown. Unreached nodes use null; they are not a zero-valued join.
  const incoming = Array(n).fill(null);
  incoming[0] = new Int16Array(31);
  const pending = [0];
  const queued = new Uint8Array(n);
  queued[0] = 1;
  for (let head = 0; head < pending.length; head++) {
    if (head >= MAX_TRANSFER_STEPS || remaining.transfers-- <= 0 || signal?.aborted) return [];
    const i = pending[head];
    queued[i] = 0;
    if (!successors[i]) return [];
    if (!successors[i].length) continue;
    const w = words[i];
    const prior = incoming[i];
    const next = prior.slice();
    const copy = bitwiseCopy(w, keyBits);
    if (bl(w) || ((w & 0xfffffc1f) >>> 0) === 0xd63f0000 || isPauthBlr(w)) {
      next.fill(0, 0, CALL_SAVED_FROM);
      next[30] = 0;
      if (bl(w)) next[0] = i + 1;
    } else if (copy >= 0) {
      const dst = w & 31;
      if (dst < 31) next[dst] = copy === 31 ? 0 : prior[copy];
    } else if (!b(w) && conditionalOffset(w) == null && !knownNoRegisterEffect(w)) {
      const use = decodeRegUsage(w);
      if (!(use.gpWrite || use.gpRead || use.fpWrite || use.fpRead)) {
        // Decoder missing a known GPR write must not preserve a false origin.
        next.fill(0);
      } else {
        for (let r = 0; r < next.length; r++) if ((use.gpWrite >>> r) & 1) next[r] = 0;
      }
    }
    for (const j of successors[i]) {
      const old = incoming[j];
      let changed = false;
      if (!old) {
        incoming[j] = next.slice();
        changed = true;
      } else {
        for (let r = 0; r < old.length; r++) {
          if (old[r] && old[r] !== next[r]) { old[r] = 0; changed = true; }
        }
      }
      if (changed && !queued[j]) { queued[j] = 1; pending.push(j); }
    }
  }

  return consume.flatMap((i) => {
    const p = (incoming[i]?.[anchor.keyArg] ?? 0) - 1;
    if (p < 0 || p === i || !bl(words[p])) return [];
    const addr = siteOf(p + directOffset(words[p]));
    if (!isExactStart(addr) || addr === anchor.addr || addr === caller) return [];
    return [{ addr, site:siteOf(p), consumer:anchor.addr, consumerSite:siteOf(i), keyArg:anchor.keyArg }];
  });
}

/** @param {{codeBytes?:Uint8Array,textLo?:bigint,program?:Graph,anchors?:Anchor[],signal?:AbortSignal}} [input]
 * @returns {Witness[]} */
export function traceThresholdSources({ codeBytes, textLo, program, anchors, signal } = {}) {
  if (!(codeBytes instanceof Uint8Array) || codeBytes.length > MAX_CODE_BYTES ||
      typeof textLo !== 'bigint' || textLo < 0n || textLo % 4n ||
      typeof program?.functionRange !== 'function' || typeof program?.callersOf !== 'function' ||
      !Array.isArray(anchors)) return [];
  const textEnd = textLo + BigInt(codeBytes.length);
  const view = new DataView(codeBytes.buffer, codeBytes.byteOffset, codeBytes.byteLength);
  const exactRange = (addr) => {
    if (typeof addr !== 'bigint' || addr < textLo || addr >= textEnd || (addr - textLo) % 4n) return null;
    const r = program.functionRange(addr);
    return r?.start === addr && typeof r.end === 'bigint' && r.end > addr &&
      r.end <= textEnd && (r.end - addr) % 4n === 0n ? r : null;
  };
  const isExactStart = (addr) => exactRange(addr) != null;
  const results = [];
  const remaining = { words:GLOBAL_WORDS, transfers:GLOBAL_WORDS * 4 };
  const seen = new Set();
  for (const anchor of anchors.slice(0, MAX_ANCHORS)) {
    if (!anchor || !Number.isInteger(anchor.keyArg) || anchor.keyArg < 0 || anchor.keyArg > 7) continue;
    const anchorRange = exactRange(anchor.addr);
    if (!anchorRange || typeof anchor.site !== 'bigint' || anchor.site < anchor.addr ||
        anchor.site >= anchorRange.end || ((anchor.site - anchor.addr) % 4n) !== 0n) continue;
    if (signal?.aborted || remaining.words <= 0 || remaining.transfers <= 0) break;
    const callers = program.callersOf(anchor.addr, { include:['direct', 'tail'], limit:MAX_CALLERS_PER_ANCHOR });
    if (!Array.isArray(callers)) continue;
    const visited = new Set();
    for (const edge of callers.slice(0, MAX_CALLERS_PER_ANCHOR)) {
      if (signal?.aborted || remaining.words <= 0 || remaining.transfers <= 0) break;
      // ProgramIndex exposes addr as the caller's canonical address; older
      // adapters may still provide from. Contradictory aliases are not proof.
      if (edge?.addr != null && edge?.from != null && edge.addr !== edge.from) continue;
      const caller = edge?.addr ?? edge?.from;
      if (visited.has(caller)) continue;
      const range = exactRange(caller);
      if (!range || typeof edge.site !== 'bigint' || edge.site < caller || edge.site >= range.end ||
          ((edge.site - caller) % 4n) !== 0n) continue;
      const w = view.getUint32(Number(edge.site - textLo), true);
      if ((!bl(w) && !b(w)) || edge.site + BigInt(4 * directOffset(w)) !== anchor.addr) continue;
      visited.add(caller);
      for (const result of traceCaller({ view, textLo, caller, range, anchor, isExactStart, remaining, signal })) {
        const key = `${result.site}/${result.consumerSite}/${result.keyArg}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(result);
        if (results.length >= MAX_RESULTS) return results;
      }
    }
  }
  return results;
}
