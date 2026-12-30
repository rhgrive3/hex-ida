// @ts-check
/*
 * What an ARM64 edit breaks around itself.
 *
 * REG-PATCH-HAZARDS (tests/patch-hazards.test.mjs): the patch editors only
 * checked that the typed text assembles. In battlecats, `mov w1, #999999` at
 * 0x10000BB04 silently took the place of the following `add sp, sp, #0x10`,
 * and one-tap NOP at the start of that function removed `sub sp, sp, #0x10`.
 * Both leave the stack shifted for the caller. Every way to stage an
 * instruction edit asks here first, and a 'danger' needs a second yes.
 *
 * This runs in JavaScript on purpose: it answers one manual keystroke about one
 * function, must work in the explicit JS mode, and decides nothing by itself.
 */

import { assemble, overlayVirtualPatches } from '../patch.js';
import { parseOperands } from '../arm64.js';
import { pick } from '../i18n.js';

/** Larger functions are checked at the edited instructions only. */
const MAX_FUNCTION_BYTES = 1 << 20;

const signed = (value, bits) => (value << (32 - bits)) >> (32 - bits);

/** @typedef {{ delta?: number, base?: number, unknown?: boolean }} StackEffect */

/** How one instruction moves sp: by `delta`, or to x`base` + `delta`. @returns {StackEffect | null} */
function stackEffect(w) {
  if ((w & 0x1f) === 31 && ((w & 0xff800000) >>> 0 === 0x91000000 || (w & 0xff800000) >>> 0 === 0xd1000000)) {
    const imm = ((w >>> 10) & 0xfff) * ((w >>> 22) & 1 ? 4096 : 1);
    const delta = (w >>> 30) & 1 ? -imm : imm;
    const rn = (w >>> 5) & 31;
    return rn === 31 ? { delta } : { base: rn, delta };
  }
  // add/sub (extended register), and/orr/eor (immediate) into sp
  if ((w & 0x1f) === 31 && (((w & 0xbfe00000) >>> 0) === 0x8b200000
    || (((w & 0x9f800000) >>> 0) === 0x92000000 && ((w >>> 29) & 3) !== 3))) return { unknown: true };
  if (((w >>> 5) & 31) !== 31) return null;
  // stp/ldp with writeback
  if ((w & 0x3a800000) === 0x28800000) {
    const opc = w >>> 30, simd = (w >>> 26) & 1;
    return { delta: signed((w >>> 15) & 0x7f, 7) * (simd ? 4 << opc : opc === 2 ? 8 : 4) };
  }
  // str/ldr with writeback
  if ((w & 0x3b200400) === 0x38000400) return { delta: signed((w >>> 12) & 0x1ff, 9) };
  // SIMD structure load/store, post-index
  if ((w & 0xbe800000) >>> 0 === 0x0c800000) return { unknown: true };
  return null;
}

/** Whether the instruction saves (+1) or reloads (-1) x30 on the stack. */
function linkEffect(w) {
  if (((w >>> 5) & 31) !== 31) return 0;
  const pair = (w & 0xfe000000) >>> 0 === 0xa8000000 && ((w & 31) === 30 || ((w >>> 10) & 31) === 30);
  const single = (w & 0xff000000) >>> 0 === 0xf9000000 || ((w & 0xff200000) >>> 0 === 0xf8000000);
  if (!pair && !(single && (w & 31) === 30)) return 0;
  return (w >>> 22) & 1 ? -1 : 1;
}

/**
 * Where the instruction saves or reloads x30, as `+slot` or `-slot`: bytes from
 * sp at the access. How sp itself moves is stackEffect().
 */
function linkSlot(w) {
  const effect = linkEffect(w);
  if (!effect) return null;
  let slot;
  if ((w & 0xfe000000) >>> 0 === 0xa8000000) slot = (((w >>> 23) & 3) === 1 ? 0 : signed((w >>> 15) & 0x7f, 7) * 8) + ((w & 31) === 30 ? 0 : 8);
  else if ((w & 0xff000000) >>> 0 === 0xf9000000) slot = ((w >>> 10) & 0xfff) * 8;
  else slot = ((w >>> 10) & 3) === 1 ? 0 : signed((w >>> 12) & 0x1ff, 9);
  return (effect > 0 ? '+' : '-') + slot;
}

const registerBranch = (w) => ((w & 0xfe000000) >>> 0 === 0xd6000000 ? (w >>> 21) & 15 : -1);
export const isCall = (w) => w >>> 26 === 0x25 || registerBranch(w) === 1 || registerBranch(w) === 9;
const isReturn = (w) => registerBranch(w) === 2;
const isTrap = (w) => (w & 0xffe0001f) >>> 0 === 0xd4200000 || w >>> 16 === 0;
export const isExit = (w) => w >>> 26 === 5 || (registerBranch(w) >= 0 && !isCall(w)) || isTrap(w);

/** Byte distance of a direct branch that is not a call, or null. */
export function branchOffset(w) {
  if (w >>> 26 === 5) return signed(w & 0x3ffffff, 26) * 4;
  if ((w & 0xff000000) >>> 0 === 0x54000000 || (w & 0x7e000000) === 0x34000000) return signed((w >>> 5) & 0x7ffff, 19) * 4;
  if ((w & 0x7e000000) === 0x36000000) return signed((w >>> 5) & 0x3fff, 14) * 4;
  return null;
}

/**
 * The stack on every path from the function start to instruction `at`.
 * `depth` is the number of bytes in use; null when no direct path leads there
 * or sp was computed. `saved` says whether x30 is kept on the stack, and
 * `called` whether a call has overwritten the register since.
 * @param {Uint32Array} words @param {number} at
 * @returns {{ depth: number | null, saved: boolean, called: boolean } | null}
 */
export function stackStateAt(words, at) {
  const seen = new Uint8Array(words.length);
  const work = [{ i: 0, depth: /** @type {number | null} */ (0), frame: /** @type {number | null} */ (null), saved: false, called: false }];
  while (work.length) {
    let { i, depth, frame, saved, called } = /** @type {any} */ (work.pop());
    for (; i >= 0 && i < words.length && !seen[i]; i++) {
      if (i === at) return { depth, saved, called };
      seen[i] = 1;
      const w = words[i];
      if ((w & 0xff8003ff) >>> 0 === 0x910003fd) frame = depth == null ? null : depth - ((w >>> 10) & 0xfff);
      const move = stackEffect(w);
      if (move?.unknown) depth = null;
      else if (move?.base != null) depth = move.base === 29 && frame != null ? frame - (move.delta ?? 0) : null;
      else if (move && depth != null) depth -= move.delta ?? 0;
      const link = linkEffect(w);
      if (link) saved = link > 0;
      if (link < 0) called = false;
      if (isCall(w)) called = true;
      const jump = branchOffset(w);
      if (jump != null) work.push({ i: i + jump / 4, depth, frame, saved, called });
      if (isExit(w)) break;
    }
  }
  return null;
}

/** @param {Uint8Array | null | undefined} bytes */
export function instructionWords(bytes) {
  const out = new Uint32Array(Math.floor((bytes?.length ?? 0) / 4));
  for (let i = 0; i < out.length; i++) {
    const b = /** @type {Uint8Array} */ (bytes);
    out[i] = (b[i * 4] | (b[i * 4 + 1] << 8) | (b[i * 4 + 2] << 16) | (b[i * 4 + 3] << 24)) >>> 0;
  }
  return out;
}

/** Total movement of sp up to the first exit, or null when it is computed. */
function movement(words) {
  let sum = 0;
  const sets = [];
  for (const w of words) {
    const move = stackEffect(w);
    if (move?.unknown || move?.base != null) sets.push(w);
    else sum += move?.delta ?? 0;
    if (isExit(w)) break;
  }
  return sum + '/' + sets.join();
}

const hexAddr = (value) => '0x' + BigInt(value).toString(16).toUpperCase();

/** Values close to `mov Rd, #n` that still fit in one instruction. */
function shortValues(line) {
  const m = /^mov\s+([wx]\d+)\s*,(.+)$/i.exec(String(line || '').trim());
  const value = m && /** @type {any} */ (parseOperands(m[2])[0])?.value;
  if (typeof value !== 'bigint' || value < 0x10000n || value > 0xffffffffn) return [];
  const low = value & ~0xffffn;
  return [low, low + 0x10000n].filter((n) => assemble(`mov ${m?.[1]}, #${n}`, 0n).bytes?.length === 4);
}

/**
 * @param {{
 *   addr: bigint, bytes: Uint8Array, original?: Uint8Array | null,
 *   context?: { start: bigint, end: bigint, words: Uint32Array | null } | null,
 *   statements?: string[] | null, lost?: string[],
 * }} edit `original` holds the bytes the edit replaces, `statements` the
 *   instructions the person wrote, and `lost` the text of the replaced ones.
 * @returns {{ level: 'danger' | 'warn', code: string, text: string }[]}
 */
export function patchHazards({ addr, bytes, original = null, context = null, statements = null, lost = [] }) {
  const out = /** @type {{ level: 'danger' | 'warn', code: string, text: string }[]} */ ([]);
  const next = instructionWords(bytes);
  if (!next.length || bytes.length % 4) return out;
  const danger = (code, ja, en) => out.push({ level: 'danger', code, text: pick(ja, en) });
  const inside = context && addr >= context.start && addr < context.end;
  const at = inside ? Number(addr - context.start) / 4 : -1;
  const words = inside ? context.words : null;
  const before = words ? words.subarray(at, at + next.length) : instructionWords(original);
  const exit = next.findIndex(isExit);
  const done = exit >= 0 ? next.subarray(0, exit + 1) : next;
  // A constant return at the entry never reaches the rest of the function.
  const replacesFunction = at === 0 && exit >= 0 && isReturn(next[exit]);

  if (statements && next.length > statements.length && !replacesFunction) {
    const gone = lost.slice(statements.length, next.length).filter(Boolean).join(' / ');
    const near = statements.length === 1 ? shortValues(statements[0]).map((n) => '#' + n).join(', ') : '';
    danger('expanded',
      `1 命令では書けないため ${next.length} 命令になり、次の ${next.length - statements.length} 命令${gone ? `（${gone}）` : ''}も消えます。${near ? `1 命令で書ける近い値: ${near}` : ''}`,
      `This does not fit in one instruction. It becomes ${next.length} and also replaces the next ${next.length - statements.length}${gone ? ` (${gone})` : ''}. ${near ? `Nearby values that fit: ${near}` : ''}`.trim());
  }
  if (inside && addr + BigInt(bytes.length) > context.end) {
    danger('past-end', '関数の終わりを越えて、次の関数まで書き換えます。', 'Runs past the end of the function and replaces the start of the next one.');
  }
  if (!before.length) return out;
  const same = before.length === next.length && next.every((w, i) => w === before[i]);
  if (same) return out;

  const state = words ? stackStateAt(words, at) : null;
  const target = exit >= 0 ? branchOffset(next[exit]) : null;
  const outside = (offset, index) => {
    if (offset == null || !inside) return false;
    const to = addr + BigInt(index * 4 + offset);
    return to < context.start || to >= context.end;
  };
  const leaves = exit >= 0 && (isReturn(next[exit]) || outside(target, exit));
  const wasExit = exit >= 0 && exit < before.length && (isReturn(before[exit]) || outside(branchOffset(before[exit]), exit));
  const moved = movement(done);
  const slots = [...done].map(linkSlot).filter(Boolean);
  // REG-PATCH-LINK (tests/patch-hazards.test.mjs, PR #10261 comment 5094964296):
  // nop over `stp x29, x30, [sp, #0x10]` or its reload moves no sp and was staged
  // without a question, and then the function returns to a wrong address.
  const linkLost = () => danger('return-address',
    '戻り先（x30）の保存か復元がなくなります。関数を抜けるときに元の場所へ戻れず、クラッシュします。',
    'The return address (x30) is no longer saved or restored here. The function cannot return to its caller, so it crashes.');

  if (replacesFunction || (leaves && !wasExit)) {
    const rest = moved.endsWith('/') ? Number(moved.slice(0, -1)) : null;
    if (state?.depth != null && rest != null && state.depth - rest !== 0) {
      danger('leaves-frame',
        `関数の途中で抜けますが、スタックが ${state.depth - rest} バイトずれたままです。元の値も戻らないため、呼び出し元でクラッシュします。`,
        `Leaves the function while the stack is still off by ${state.depth - rest} bytes, so the caller crashes.`);
    } else if (state?.saved && state.called && !slots.some((slot) => slot?.startsWith('-'))) {
      linkLost();
    } else if (!replacesFunction && (state?.depth == null || rest == null)) {
      out.push({ level: 'warn', code: 'leaves-unknown', text: pick('関数の途中で抜けます。スタックや保存した値を戻す命令を飛ばしていないか確かめてください。',
        'Leaves in the middle of the function. Check that it does not skip the instructions that restore the stack.') });
    }
  } else if (moved !== movement(exit >= 0 ? before.subarray(0, exit + 1) : before)) {
    danger('stack',
      'スタックポインタ（sp）を動かす命令が変わります。関数を抜けるときに位置がずれ、クラッシュします。',
      'Changes an instruction that moves the stack pointer (sp). The stack no longer matches when the function returns, so it crashes.');
  } else if (!(inside && exit >= 0 && next[exit] >>> 26 === 5 && !leaves)
    && [...(exit >= 0 ? before.subarray(0, exit + 1) : before)].map(linkSlot).some((slot) => slot && !slots.includes(slot))) {
    // A branch to another place in this function may reach another reload.
    linkLost();
  }

  const after = words?.[at + next.length];
  const lastNew = next[next.length - 1], lastOld = before[next.length - 1];
  // PR #10261 comment 5094964307: `mov w1, #0xff00ff` assembles to
  // `orr w1, wzr, #0xff00ff`, not to a wide move. It loads a constant as well.
  const constant = (w) => w != null && (((w >>> 23) & 0x3f) === 0x25 || (w & 0x7f8003e0) >>> 0 === 0x320003e0);
  if (after != null && ((after >>> 23) & 0xff) === 0xe5 && constant(lastOld) && constant(lastNew)
    && (lastOld & 31) === (Number(after) & 31) && (lastNew & 31) === (Number(after) & 31)) {
    // `mov w1, #5` over the first half of a mov + movk pair still loads the
    // upper half, so the register does not hold what was typed.
    const typed = /^mov\s/i.test(String(statements?.[statements.length - 1] ?? ''));
    const upper = '#0x' + ((Number(after) >>> 5) & 0xffff).toString(16) + ', lsl #' + ((Number(after) >>> 21) & 3) * 16;
    out.push({ level: typed ? 'danger' : 'warn', code: 'half-constant', text: pick(
      `次の movk（${upper}）が値の一部を上書きするので、入力した値にはなりません。movk も合わせて書き換えてください。`,
      `The next instruction, movk (${upper}), replaces part of the value, so the register does not hold what you typed. Change the movk too.`) });
  }

  if (exit < 0) {
    const last = before.length - 1;
    const lostExit = before.findIndex((w, i) => isReturn(w) || (w >>> 26 === 5 && outside(branchOffset(w), i)));
    const atEnd = inside && addr + BigInt(next.length * 4) >= context.end && isExit(before[last]);
    if (lostExit >= 0 || atEnd) {
      danger('falls-through',
        '関数を抜ける命令が消えます。そのまま次のコードへ進んでしまいます。',
        'Removes the instruction that leaves the function. Execution runs on into the code that follows.');
    }
  }

  const calls = done.findIndex((w, i) => isCall(w) && !(i < before.length && isCall(before[i])));
  if (calls >= 0 && state && !state.saved && !done.subarray(0, calls).some((w) => linkEffect(w) > 0)) {
    danger('return-address',
      'ここでは戻り先（x30）がまだ保存されていません。呼び出しを入れると、元の場所へ戻れなくなります。',
      'The return address (x30) is not saved here. A call overwrites it, so the function cannot return.');
  }

  if (words && next.length > 1 && !replacesFunction) {
    for (let i = 0; i < words.length; i++) {
      if (i >= at && i < at + next.length) continue;
      const jump = branchOffset(words[i]);
      const to = jump == null ? -1 : i + jump / 4;
      if (to <= at || to >= at + next.length || next[to - at] === before[to - at]) continue;
      danger('jumped-into',
        `${hexAddr(context.start + BigInt(i * 4))} の分岐が、書き換える範囲の途中（${hexAddr(context.start + BigInt(to * 4))}）へ飛んできます。`,
        `The branch at ${hexAddr(context.start + BigInt(i * 4))} lands in the middle of this edit (${hexAddr(context.start + BigInt(to * 4))}).`);
      break;
    }
  }
  return out;
}

/**
 * The function an edit is made in, up to the next known function start.
 * REG-PATCH-RANGE (tests/patch-hazards.test.mjs): LC_FUNCTION_STARTS lists no
 * ends, so functionAt() answers null in the middle of all 121,217 functions of
 * battlecats. The editor then took 0x10000BB0C for a function start, offered
 * "always return 1" there, and never warned about running into the next one.
 * @param {any} symbols @param {bigint} addr
 * @returns {{ start: bigint, end: bigint | null } | null}
 */
export function editedFunction(symbols, addr) {
  const start = symbols?.functionAt?.(addr)?.start ?? symbols?.functionStartAt?.(addr);
  if (start == null) return null;
  return { start: BigInt(start), end: symbols.functionAt?.(BigInt(start))?.end ?? symbols.nextFunctionStart?.(addr) ?? null };
}

/** Whether to offer edits that replace a whole function at `addr`. @param {any} symbols @param {bigint} addr */
export function startsFunction(symbols, addr) {
  const range = editedFunction(symbols, addr);
  return range ? range.start === addr : !(symbols?.functionCount > 0);
}

/**
 * The function around `addr` with the other staged edits applied, for
 * patchHazards. Edits that start at `addr` are being replaced, so they are not.
 * @param {any} app @param {bigint} addr
 */
export async function loadPatchContext(app, addr) {
  const range = editedFunction(app?.symbols, addr);
  if (range?.end == null) return null;
  const start = BigInt(range.start), end = BigInt(range.end);
  if (addr < start || addr >= end || (addr - start) % 4n) return null;
  const size = Number(end - start);
  if (size > MAX_FUNCTION_BYTES) return { start, end, words: null };
  try {
    const read = await app.backend.readAt(start, size);
    if (!read?.found || read.bytes?.length !== size) return { start, end, words: null };
    const others = (app.patches?.list?.() ?? []).filter((item) => item.addr == null || BigInt(item.addr) !== addr);
    const bytes = overlayVirtualPatches({ list: () => others, size: others.length }, app.store?.get?.('regions') ?? [], start, Uint8Array.from(read.bytes));
    return { start, end, words: instructionWords(bytes) };
  } catch {
    // The edit itself can still be judged from its own bytes.
    return { start, end, words: null };
  }
}
