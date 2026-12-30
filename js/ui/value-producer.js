// @ts-check
/*
 * Which instruction calculates the value that a store or a call hands on.
 *
 * REG-ANSWER-PATCH-SITE (tests/answer-patch-site.test.mjs): the money answer
 * of battlecats ends in `b 0x10000B8BC`, which stores the value. Its amount is
 * decided by `add w1, w8, w1` at 0x10000BB04, two instructions earlier. Only
 * straight-line code is followed. Anything not understood gives no answer.
 * Runs in JavaScript for the manual editor, for the reasons in patch-hazards.js.
 */

import { branchOffset, isCall, isExit, loadPatchContext } from './patch-hazards.js';

const MAX_STEPS = 24;

/** The register an instruction writes: { vector, number, copyOf, computed }, null for none, undefined if unknown. */
function written(w) {
  const rd = w & 31;
  const group = (w >>> 25) & 15;
  if ((w & 0xfffff01f) >>> 0 === 0xd503201f) return null; // nop and hints
  if ((group & 14) === 8 || (group & 7) === 5) {
    // cmp / tst discard the result, ccmp / ccmn hold flags there
    if (rd === 31 || (w & 0x1fe00000) === 0x1a400000) return null;
    // movk completes the constant that an earlier mov started
    if ((w & 0x7f800000) === 0x72800000) return null;
    // orr Rd, xzr, Rm
    if ((w & 0x7fe0ffe0) === 0x2a0003e0) return { vector: false, number: rd, copyOf: (w >>> 16) & 31 };
    // adr / adrp make addresses, not amounts
    return { vector: false, number: rd, computed: (w & 0x1f000000) !== 0x10000000 };
  }
  if ((w & 0x7f200000) === 0x1e200000) {
    const form = (w >>> 10) & 63;
    const opcode = (w >>> 16) & 7;
    if (form === 0) return { vector: opcode === 2 || opcode === 3 || opcode === 7, number: rd, computed: true };
    if ((form & 15) === 8 || (form & 3) === 1) return null; // fcmp / fccmp
    if ((w & 0xff3ffc00) >>> 0 === 0x1e204000) return { vector: true, number: rd, copyOf: (w >>> 5) & 31 };
    return { vector: true, number: rd, computed: true };
  }
  if ((w & 0x7f000000) === 0x1f000000) return { vector: true, number: rd, computed: true }; // fmadd …
  return undefined;
}

/** The registers a load or store touches, or null for another instruction. */
function memoryAccess(w) {
  if (((w >>> 25) & 5) !== 4) return null;
  const vector = !!((w >>> 26) & 1);
  const pair = (w & 0x3a000000) === 0x28000000;
  const single = (w & 0x3b000000) === 0x39000000 || (w & 0x3b200000) === 0x38000000 || (w & 0x3b200c00) === 0x38200800;
  if (!pair && !single) return undefined;
  const opc = (w >>> 22) & 3;
  const load = pair ? !!(opc & 1) : vector ? !!(opc & 1) : opc !== 0;
  const writeback = pair ? !!((w >>> 23) & 1) : (w & 0x3b200400) === 0x38000400;
  return { load, vector, registers: pair ? [w & 31, (w >>> 10) & 31] : [w & 31], base: writeback ? (w >>> 5) & 31 : -1 };
}

/**
 * @param {Uint32Array} words @param {number} at index of the store or call
 * @param {number} [argument] argument register that carries the value into a call
 * @returns {number} index of the producing instruction, or -1
 */
export function valueProducer(words, at, argument = 1) {
  if (!(at >= 0 && at < words.length)) return -1;
  const site = words[at];
  const access = memoryAccess(site);
  let vector = false, wanted = argument;
  if (access) {
    if (access.load || access.registers.length !== 1) return -1;
    [wanted] = access.registers;
    vector = access.vector;
  } else if (!isCall(site) && !(site >>> 26 === 5)) return -1;
  if (!vector && wanted === 31) return -1;
  const landing = new Set();
  for (let i = 0; i < words.length; i++) {
    const jump = branchOffset(words[i]);
    if (jump != null) landing.add(i + jump / 4);
  }
  for (let i = at - 1; i >= 0 && at - i <= MAX_STEPS; i--) {
    // Another path joins between the two: its value would be a different one.
    if (landing.has(i + 1)) return -1;
    const w = words[i];
    if (isCall(w) || isExit(w) || branchOffset(w) != null) return -1;
    const memory = memoryAccess(w);
    if (memory === undefined) return -1;
    if (memory) {
      if (memory.load && memory.vector === vector && memory.registers.includes(wanted)) return -1;
      if (!vector && memory.base === wanted) return -1;
      continue;
    }
    const result = written(w);
    if (result === undefined) return -1;
    if (!result || result.vector !== vector || result.number !== wanted) continue;
    if (result.copyOf == null) return result.computed ? i : -1;
    if (!vector && result.copyOf === 31) return i;
    wanted = result.copyOf;
  }
  return -1;
}

/**
 * Where to start editing for an instruction an answer names. A call is only
 * where the value is handed over, so the calculation before it comes first.
 * @param {any} app @param {bigint} address @param {number} [argument]
 * @returns {Promise<{ address: bigint, producer: bigint | null, call: boolean }>}
 */
export async function patchStart(app, address, argument = 1) {
  const context = await loadPatchContext(app, address);
  if (!context?.words) return { address, producer: null, call: false };
  const at = Number(address - context.start) / 4;
  const found = valueProducer(context.words, at, argument);
  const producer = found >= 0 ? context.start + BigInt(found * 4) : null;
  const w = context.words[at];
  const call = isCall(w) || w >>> 26 === 5;
  return { address: call && producer != null ? producer : address, producer, call };
}
