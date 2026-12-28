import { pick } from '../i18n.js';
import { brief, categoryOf, explain, isImmediateBranchMnemonic } from '../arm64.js';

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
