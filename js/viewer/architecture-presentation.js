import { pick } from '../i18n.js';
import { brief, categoryOf, explain, isBranch, isCall, isImmediateBranchMnemonic } from '../arm64.js';

function normalizeArchitecture(value) { return String(value || '').trim().toLowerCase(); }

export function instructionCategory(architecture, mnemonic) {
  const arch = normalizeArchitecture(architecture);
  if (arch === 'arm64' || arch === 'arm64e') return categoryOf(mnemonic);
  return '';
}

export function instructionNote(architecture, { mnemonic, operands, address, style, context, previous = null } = {}) {
  const arch = normalizeArchitecture(architecture);
  if (arch !== 'arm64' && arch !== 'arm64e') return '';
  const base = String(mnemonic || '').toLowerCase();
  const cat = categoryOf(base);
  if ((base === 'add' || cat === 'load' || cat === 'store') && previous && /^adrp$/i.test(previous.mnemonic || '')) {
    const e = explain(mnemonic, operands, address, {
      ...(context || {}),
      prev: { mn: previous.mnemonic, ops: previous.operands || '', address: previous.address ?? null },
    });
    let text = style === 'pseudo' ? e.pseudo
      : style === 'both' ? e.pseudo + '   — ' + e.title
      : (e.summary || e.title);
    const resolvedTarget = e.target ?? e.dataTarget;
    if (resolvedTarget != null && (e.target != null || style === 'pseudo' || style === 'both')) {
      const name = context?.symbolFor?.(resolvedTarget);
      text += '  → ' + (name || '0x' + resolvedTarget.toString(16).toUpperCase());
    }
    return text.replace(/\s+/g, ' ').trim();
  }
  return brief(mnemonic, operands, style, context || {}, address);
}

export function supportsBeginnerInstructionNotes(architecture) {
  const arch = normalizeArchitecture(architecture);
  return arch === 'arm64' || arch === 'arm64e';
}

/**
 * Whether `mnemonic` is a direct, immediate-target branch for `architecture`.
 * PR #10074 (tests/phase5/viewer/fixed-width-regression.test.mjs): the viewer
 * must reach ARM64 mnemonic knowledge only through this owned presentation
 * boundary, never by importing ../arm64.js directly.
 * @param {string} architecture
 * @param {string} mnemonic
 */
export function isImmediateBranchInstruction(architecture, mnemonic) {
  const arch = normalizeArchitecture(architecture);
  if (arch !== 'arm64' && arch !== 'arm64e') return false;
  return isImmediateBranchMnemonic(mnemonic);
}

/**
 * How a direct jump inside a function leaves its line: 'always', 'maybe' (on a
 * condition), or '' for calls and everything that is not a jump.
 * @param {string} architecture
 * @param {string} mnemonic
 */
export function directJumpKind(architecture, mnemonic) {
  const arch = normalizeArchitecture(architecture);
  const mn = String(mnemonic || '').toLowerCase();
  if (arch === 'arm64' || arch === 'arm64e') {
    if (mn === 'b') return 'always';
    return mn !== 'bl' && isImmediateBranchMnemonic(mn) ? 'maybe' : '';
  }
  if (arch === 'x86_64') {
    if (/^jmpq?$/.test(mn)) return 'always';
    return /^(?:j[a-z]{1,4}|loop(?:n?e)?)$/.test(mn) ? 'maybe' : '';
  }
  return '';
}

/**
 * The address an instruction names, for the pane that explains the selected
 * line: where a jump or call goes, or the data an adrp pair reaches.
 * @param {string} architecture
 * @param {{ mnemonic: string, operands: string, address: any, previous?: any, context?: any }} instruction
 * @returns {{ address: bigint, jump: boolean } | null}
 */
export function instructionTarget(architecture, { mnemonic, operands, address, previous = null, context } ) {
  const arch = normalizeArchitecture(architecture);
  const literal = () => {
    const last = String(operands || '').split(',').pop()?.trim() || '';
    return /^#?0x[0-9a-f]+$/i.test(last) ? BigInt(last.replace(/^#/, '')) : null;
  };
  if (arch === 'arm64' || arch === 'arm64e') {
    if (isBranch(mnemonic) || isCall(mnemonic)) {
      const to = literal();
      return to == null ? null : { address: to, jump: true };
    }
    const cat = categoryOf(mnemonic);
    const pair = previous && /^adrp$/i.test(previous.mnemonic || '');
    if (!/^adrp?$/i.test(mnemonic) && !(pair && (/^add$/i.test(mnemonic) || cat === 'load' || cat === 'store'))) return null;
    const e = explain(mnemonic, operands, address, {
      ...(context || {}),
      prev: pair ? { mn: previous.mnemonic, ops: previous.operands || '', address: previous.address ?? null } : null,
    });
    const to = e.target ?? e.dataTarget;
    return to == null ? null : { address: BigInt(to), jump: false };
  }
  if (arch === 'x86_64' && (directJumpKind(arch, mnemonic) || /^callq?$/i.test(mnemonic))) {
    const to = literal();
    return to == null ? null : { address: to, jump: true };
  }
  return null;
}

// REG-X86-NOTES (tests/phase5/viewer/viewer-variable.test.mjs). Use only
// opcode identities from the structured Capstone WASM decode. A bare "mov"
// in a text listing is insufficient to choose an architecture or operands.
// These are localized captions only, never instruction effects or targets.
const x86Captions = new Map([
  ['endbr64', ['間接分岐の着地点を示す', 'Mark a landing point for indirect jumps and calls']],
  ['nop', ['何もしない', 'Do nothing']],
  ['hlt', ['CPU の実行を一時停止する', 'Halt the processor until it is woken']],
  ['mov', ['右の値を左にコピーする', 'Copy the right value to the left operand']],
  ['movabs', ['値をコピーする（64 ビットの定数または絶対アドレス）', 'Copy a value using a 64-bit constant or absolute address']],
  ['movzx', ['上位ビットを 0 で埋めてコピーする', 'Copy the value and fill the upper bits with zeros']],
  ['movsx', ['符号を保って幅を広げてコピーする', 'Copy the value, extending its sign']],
  ['movsxd', ['符号を保ってコピーする', 'Copy the signed value, preserving its sign']],
  ['cdqe', ['EAX の符号を保って RAX に広げる', 'Extend signed EAX to 64 bits in RAX']],
  ['lea', ['メモリを読まずにアドレスを計算する', 'Calculate the address without reading memory']],
  ['push', ['値をスタックに積む', 'Push the value onto the stack']],
  ['pop', ['スタックの先頭から値を取り出す', 'Take the top value off the stack']],
  ['leave', ['スタックフレームを解放して元のフレームポインタを戻す', 'Discard this stack frame and restore the previous frame pointer']],
  ['ret', ['スタック上の戻り先へ戻る', 'Return to the address saved on the stack']],
  ['call', ['戻り先を保存して関数を呼ぶ', 'Save the return address and call the function']],
  ['jmp', ['指定した場所へ移動する', 'Jump to the destination']],
  ['cmp', ['差を保存せずに 2 つの値を比較する', 'Compare two values without storing the difference']],
  ['test', ['ビットごとの論理積でフラグを更新する', 'Test which bits are set in both values, updating only flags']],
  ['je', ['結果がゼロなら移動する（比較では等しいとき）', 'Jump if zero, or equal after a comparison']],
  ['jne', ['結果がゼロでなければ移動する（比較では異なるとき）', 'Jump if nonzero, or unequal after a comparison']],
  ['js', ['符号フラグが立っていれば移動する', 'Jump if the sign flag is set']],
  ['jns', ['符号フラグが立っていなければ移動する', 'Jump if the sign flag is clear']],
  ['jg', ['符号付き比較で大きければ移動する', 'Jump if greater (signed comparison)']],
  ['jge', ['符号付き比較で以上なら移動する', 'Jump if greater or equal (signed comparison)']],
  ['jl', ['符号付き比較で小さければ移動する', 'Jump if less (signed comparison)']],
  ['jle', ['符号付き比較で以下なら移動する', 'Jump if less or equal (signed comparison)']],
  ['ja', ['符号なし比較で大きければ移動する', 'Jump if greater (unsigned comparison)']],
  ['jae', ['符号なし比較で以上なら移動する', 'Jump if greater or equal (unsigned comparison)']],
  ['jb', ['符号なし比較で小さければ移動する', 'Jump if less (unsigned comparison)']],
  ['jbe', ['符号なし比較で以下なら移動する', 'Jump if less or equal (unsigned comparison)']],
  ['cmovg', ['符号付き比較で大きければコピーする', 'Copy if greater (signed comparison)']],
  ['sete', ['ゼロフラグが立っていれば 1、そうでなければ 0 を入れる', 'Write 1 if the zero flag is set, otherwise 0']],
  ['setne', ['ゼロフラグが立っていなければ 1、そうでなければ 0 を入れる', 'Write 1 if the zero flag is clear, otherwise 0']],
  ['add', ['右の値を左に加える', 'Add the right value to the left operand']],
  ['sub', ['左から右の値を引く', 'Subtract the right value from the left operand']],
  ['inc', ['値に 1 を加える', 'Add one to the value']],
  ['dec', ['値から 1 を引く', 'Subtract one from the value']],
  ['imul', ['符号付き整数を掛ける', 'Multiply signed integers']],
  ['mul', ['符号なし整数を掛ける', 'Multiply unsigned integers']],
  ['and', ['両方が 1 のビットだけを残す', 'Keep only bits set in both values']],
  ['or', ['どちらかが 1 のビットを立てる', 'Set bits present in either value']],
  ['xor', ['異なるビットだけを 1 にする', 'Set only the bits that differ']],
  ['shl', ['ビットを左にずらし、下位に 0 を入れる', 'Shift left, filling low bits with zeros']],
  ['shr', ['ビットを右にずらし、上位に 0 を入れる', 'Shift right, filling high bits with zeros']],
  ['sar', ['符号を保ってビットを右にずらす', 'Shift right, preserving the sign']],
]);

// REG-X86-NOTE-STYLE (tests/ui/pseudocode-light-view.test.mjs): show the
// actual style without changing a saved ARM64 preference such as "both".
export function plainInstructionStyleHint(architecture) {
  return normalizeArchitecture(architecture) === 'x86_64'
    ? pick('x86_64 の命令は文章でのみ解説します。', 'x86_64 instruction notes use plain language only.')
    : null;
}

export function variableInstructionNote(architecture, decoded) {
  if (architecture !== 'x86_64' || decoded?.architecture !== architecture || !decoded.detailAvailable) return '';
  if (decoded.opcodeName === 'call' && decoded.detail?.operands?.[0]?.type === 'memory') {
    return pick('メモリに保存されたアドレスの関数を呼ぶ', 'Call the function whose address is stored in memory');
  }
  const pair = x86Captions.get(decoded.opcodeName);
  return pair ? pick(pair[0], pair[1]) : '';
}

/* ── branch lanes ────────────────────────────────────────────────────────
 * (In this module because the startup graph is full: issue-2622.)
 *
 * Where the arrow of a jump stands beside the code.
 *
 * REG-BRANCH-LANES (tests/ui/branch-lanes.test.mjs): the lanes used to be dealt
 * out among the rows on screen, so the loop at 0x100000468 -> 0x100000458 of
 * the sample stood in another lane after every few pixels of scrolling, and an
 * end that left the screen was drawn as if the jump stopped there.
 *
 * The lane of a jump now depends only on the block of code that holds the jump
 * itself: neither the scroll position, nor which other blocks happen to be in
 * memory, can move it. Blocks are the chunks the listing already decodes.
 *
 *   - Inside a block the shortest jumps are placed first, next to the text.
 *     Jumps to the same line share one line.
 *   - A jump that crosses into the next or the previous block has a lane of its
 *     own. Two such lanes are enough: with BRANCH_REACH at most half a block,
 *     the jumps across one border never meet those across the next.
 *   - What is too far, leaves the function, or finds no free lane is a stub:
 *     a short arrow at the jump itself that says up or down.
 */

/** The longest jump drawn from end to end, in rows. */
export const BRANCH_REACH = 128;
/** Lanes for jumps inside a block, from the text outwards. */
export const INNER_LANES = 4;
/** One more for jumps down into the next block, one for jumps back up. */
export const DOWN_LANE = INNER_LANES;
export const UP_LANE = INNER_LANES + 1;

/**
 * @typedef {{ from: number, to: number | null, down: boolean, always: boolean }} Jump
 *   Rows count from the first row of the block; `to` may lie outside it, and is
 *   null when the destination is not part of this function.
 * @typedef {{ lane: number, to: number, down: boolean, always: boolean, low: number, high: number, from: number[], sure: Set<number> }} Line
 *   `sure` has the starts that always jump; `always` says that one of them does.
 * @typedef {{ lines: Line[], stubs: Jump[], targets: Set<number> }} BranchLayout
 */

/**
 * @param {Jump[]} jumps
 * @param {number} size rows in the block
 * @returns {BranchLayout}
 */
export function layoutBranches(jumps, size) {
  /** @type {Line[]} */ const lines = [];
  /** @type {Jump[]} */ const stubs = [];
  /** @type {Set<number>} */ const targets = new Set();
  /** @type {Line[][]} */ const lanes = Array.from({ length: UP_LANE + 1 }, () => []);
  const near = [];
  for (const jump of jumps) {
    if (jump.to === jump.from) continue;
    if (jump.to == null || Math.abs(jump.to - jump.from) > BRANCH_REACH) stubs.push(jump);
    else near.push(/** @type {Jump & { to: number }} */ (jump));
  }
  near.sort((a, b) => Math.abs(a.to - a.from) - Math.abs(b.to - b.from) || a.from - b.from);
  for (const jump of near) {
    const { from, to, down, always } = jump;
    targets.add(to);
    const low = Math.min(from, to), high = Math.max(from, to);
    const first = to < 0 ? UP_LANE : to >= size ? DOWN_LANE : 0;
    const last = to < 0 || to >= size ? first : INNER_LANES - 1;
    const free = (lane, self = null) => lanes[lane].every(line => line === self || line.high < low || line.low > high);
    let placed = false;
    for (let lane = first; lane <= last && !placed; lane++) {
      const same = lanes[lane].find(line => line.to === to && line.down === down);
      if (!same || !free(lane, same)) continue;
      same.low = Math.min(same.low, low);
      same.high = Math.max(same.high, high);
      same.always ||= always;
      same.from.push(from);
      if (always) same.sure.add(from);
      placed = true;
    }
    for (let lane = first; lane <= last && !placed; lane++) {
      if (!free(lane)) continue;
      const line = { lane, to, down, always, low, high, from: [from], sure: new Set(always ? [from] : []) };
      lanes[lane].push(line);
      lines.push(line);
      placed = true;
    }
    if (!placed) stubs.push(jump);
  }
  return { lines, stubs, targets };
}
