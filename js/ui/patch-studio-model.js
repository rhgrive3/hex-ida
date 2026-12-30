// @ts-check
/*
 * Patch Studio model — the pure part of the instruction patch editor.
 *
 * The editor UI (tools-base.js showPatchEditor) shows three things, all
 * computed here so they can be tested without a DOM:
 *
 *   1. one-tap actions for the instruction under the cursor
 *      (Binary Ninja-style Never / Always / Invert branch, skip call,
 *      return 0 / 1 / -1, NOP …),
 *   2. a live build of what the user types (assembly or hex) into bytes,
 *   3. a before → after preview with warnings (instructions overwritten,
 *      function end crossed, PAC instructions removed …).
 */

import { assemble, parseHexBytes, isHexBytes, hexOf, decodeArm64PatchWord, patchSourceStatements } from '../patch.js';
import { invertedConditionName } from '../patch-arm64-asm.js';
import { parseOperands, brief } from '../arm64.js';
import { pick, lang } from '../i18n.js';
import { patchHazards } from './patch-hazards.js';

const PAC_MNEMONICS = new Set(['paciasp', 'pacibsp', 'autiasp', 'autibsp', 'paciaz', 'pacibz', 'autiaz', 'autibz', 'retaa', 'retab', 'braa', 'brab', 'blraa', 'blrab', 'braaz', 'brabz', 'blraaz', 'blrabz', 'eretaa', 'eretab', 'pacia', 'pacib', 'autia', 'autib', 'xpaclri']);

function hexAddr(v) { const b = BigInt(v); return b < 0n ? '-0x' + (-b).toString(16) : '0x' + b.toString(16); }
function targetOfOperand(op) {
  if (!op) return null;
  if (op.k === 'imm') return op.value;
  const m = /^#?(0x[0-9a-f]+)$/i.exec(String(op.text || ''));
  return m ? BigInt(m[1]) : null;
}

/** Instruction kind used to pick quick actions. */
export function instructionKind(mnemonic) {
  const mn = String(mnemonic || '').toLowerCase();
  if (/^b\.\w+$/.test(mn)) return 'cond-branch';
  if (mn === 'cbz' || mn === 'cbnz' || mn === 'tbz' || mn === 'tbnz') return 'cond-branch';
  if (mn === 'bl' || mn === 'blr' || /^blra/.test(mn)) return 'call';
  if (mn === 'b' || mn === 'br' || /^bra/.test(mn)) return 'jump';
  if (mn === 'ret' || mn === 'retaa' || mn === 'retab') return 'return';
  if (mn === 'nop') return 'nop';
  return 'other';
}

/**
 * Bilingual one-tap actions for the instruction at `addr`.
 * @param {{mnemonic?:string, operands?:string}|null} insn
 * @param {{addr?:bigint|null, availableBytes?:number, atFunctionStart?:boolean, arch?:string}} [opts]
 * Each action: { id, label, detail, text, hex?, group, bytes }.
 * Order: the most common choice for that instruction comes first, and
 * "nop" is always offered.
 */
export function patchQuickActions(insn, opts = {}) {
  const { addr = null, availableBytes = 4, atFunctionStart = false, arch = 'arm64' } = (opts && typeof opts === 'object') ? opts : {};
  const a = String(arch || '').toLowerCase();
  const out = [];
  if (a === 'x86_64' || a === 'x64' || a === 'amd64') {
    out.push({ id: 'nop', group: 'basic', label: pick('何もしない（nop）', 'NOP'), detail: '90', text: '90', hex: true });
    if (atFunctionStart) {
      out.push({ id: 'always_false', group: 'return', label: pick('常に 0 を返す', 'Always return 0'), detail: 'xor eax, eax; ret', text: '31 C0 C3', hex: true });
      out.push({ id: 'always_true', group: 'return', label: pick('常に 1 を返す', 'Always return 1'), detail: 'mov eax, 1; ret', text: 'B8 01 00 00 00 C3', hex: true });
    }
    return out;
  }
  const mn = String(insn?.mnemonic || '').toLowerCase();
  const opsText = String(insn?.operands || '');
  const ops = parseOperands(opsText.toLowerCase());
  const kind = instructionKind(mn);
  const nopLabel = kind === 'cond-branch'
    ? pick('決して飛ばない（nop）', 'Never branch (nop)')
    : kind === 'call'
      ? pick('この呼び出しを飛ばす（nop）', 'Skip this call (nop)')
      : pick('この命令を何もしない（nop）にする', 'Replace with nop');
  const nopDetail = kind === 'cond-branch'
    ? pick('条件に関係なく、いつも次の行へ進みます。', 'Always falls through to the next instruction.')
    : kind === 'call'
      ? pick('関数を呼ばずに先へ進みます（戻り値 x0 はそのまま）。', 'Continues without calling (x0 keeps its old value).')
      : pick('この 1 命令だけを消します。', 'Removes just this one instruction.');
  const nop = { id: 'nop', group: 'basic', label: nopLabel, detail: nopDetail, text: 'nop' };

  if (kind === 'cond-branch') {
    let invertText = null;
    let target = null;
    const bc = /^b\.(\w+)$/.exec(mn);
    if (bc) {
      target = targetOfOperand(ops[0]);
      const inv = invertedConditionName(bc[1]);
      if (inv && target != null) invertText = `b.${inv} ${hexAddr(target)}`;
    } else if (mn === 'cbz' || mn === 'cbnz') {
      target = targetOfOperand(ops[1]);
      if (ops[0]?.k === 'reg' && target != null) invertText = `${mn === 'cbz' ? 'cbnz' : 'cbz'} ${ops[0].text}, ${hexAddr(target)}`;
    } else {
      target = targetOfOperand(ops[2]);
      const bit = ops[1]?.k === 'imm' ? ops[1].value : null;
      if (ops[0]?.k === 'reg' && bit != null && target != null) invertText = `${mn === 'tbz' ? 'tbnz' : 'tbz'} ${ops[0].text}, #${bit}, ${hexAddr(target)}`;
    }
    if (invertText) out.push({ id: 'invert', group: 'branch', label: pick('条件を反対にする', 'Invert branch'), detail: invertText, text: invertText });
    if (target != null) out.push({ id: 'always', group: 'branch', label: pick('いつも飛ぶ', 'Always branch'), detail: `b ${hexAddr(target)}`, text: `b ${hexAddr(target)}` });
    out.push(nop);
  } else {
    out.push(nop);
  }
  if (kind === 'call') {
    out.push({ id: 'ret0', group: 'call', label: pick('呼び出しをやめて 0 を返す', 'Skip call, result 0'), detail: 'mov w0, #0', text: 'mov w0, #0' });
    out.push({ id: 'ret1', group: 'call', label: pick('呼び出しをやめて 1 を返す', 'Skip call, result 1'), detail: 'mov w0, #1', text: 'mov w0, #1' });
    out.push({ id: 'retNeg1', group: 'call', label: pick('呼び出しをやめて -1 を返す', 'Skip call, result -1'), detail: 'mov x0, #-1', text: 'mov x0, #-1' });
  }
  if (kind === 'return') out.push({ id: 'brk', group: 'debug', label: pick('ここで止める（brk #0）', 'Trap here (brk #0)'), detail: pick('通ったか確かめる印です。', 'A marker to see whether execution reaches here.'), text: 'brk #0' });
  if (availableBytes >= 8 && atFunctionStart) {
    out.push({ id: 'always_true', group: 'return', label: pick('関数を常に true（1）で終了させる', 'Function always returns true (1)'), detail: 'mov w0, #1; ret', text: 'mov w0, #1; ret', bytes: 8 });
    out.push({ id: 'always_false', group: 'return', label: pick('関数を常に false（0）で終了させる', 'Function always returns false (0)'), detail: 'mov w0, #0; ret', text: 'mov w0, #0; ret', bytes: 8 });
    out.push({ id: 'always_neg1', group: 'return', label: pick('関数を常に -1 で終わらせる', 'Function always returns -1'), detail: 'mov x0, #-1; ret', text: 'mov x0, #-1; ret', bytes: 8 });
    out.push({ id: 'always_void', group: 'return', label: pick('関数を即座に終了させる（ret）', 'Return immediately (ret)'), detail: 'ret', text: 'ret' });
  }
  void addr;
  return out;
}

/**
 * Build bytes from editor input.
 * mode 'asm' → assemble; mode 'hex' → raw bytes (multiple of 4 for ARM64).
 * Returns { ok:true, bytes, lines, kind } or { ok:false, error, line? }.
 */
export function buildPatchInput(mode, text, addr, opts = {}) {
  const { resolveSymbol = null, alignment = 4 } = /** @type {any} */ ((opts && typeof opts === 'object') ? opts : {});
  const raw = String(text ?? '');
  if (!raw.trim()) return { ok: false, empty: true, error: pick('命令を入力してください。', 'Type an instruction.') };
  if (mode === 'hex') {
    // Accept "1F 20 03 D5", "1F2003D5 C0035FD6", "0x1F,0x20,…": bytes in file order.
    const tokens = raw.trim().split(/[\s,]+/).filter(Boolean);
    // #9993: every editor token must represent whole bytes; patch-file import requires two digits per separated token.
    if (!tokens.length || tokens.some((tok) => !/^(?:0x)?(?:[0-9a-f]{2})+$/i.test(tok))) {
      return { ok: false, error: pick('16 進のバイト列として読めません（例: 1F 20 03 D5）。', 'Not valid hex bytes (e.g. 1F 20 03 D5).') };
    }
    const compact = tokens.map((tok) => tok.replace(/^0x/i, '')).join('');
    if (!/^[0-9a-f]+$/i.test(compact) || compact.length % 2 || !isHexBytes(compact)) return { ok: false, error: pick('16 進のバイト列として読めません（例: 1F 20 03 D5）。', 'Not valid hex bytes (e.g. 1F 20 03 D5).') };
    const bytes = parseHexBytes(compact);
    if (!bytes || !bytes.length) return { ok: false, error: pick('16 進のバイト列として読めません。', 'Not valid hex bytes.') };
    if (alignment > 1 && bytes.length % alignment !== 0) {
      return { ok: false, error: pick(`${alignment} バイト単位（${alignment * 2} 桁の倍数）で入力してください。現在は ${bytes.length} バイトです。`, `Enter a multiple of ${alignment} bytes (${alignment * 2} hex digits). You have ${bytes.length}.`) };
    }
    const lines = [];
    for (let k = 0; k + 4 <= bytes.length; k += 4) {
      const w = (bytes[k] | (bytes[k + 1] << 8) | (bytes[k + 2] << 16) | (bytes[k + 3] << 24)) >>> 0;
      const dec = decodeArm64PatchWord(w, BigInt(addr) + BigInt(k));
      lines.push(dec ? `${dec.mn}${dec.ops ? ' ' + dec.ops : ''}` : null);
    }
    return { ok: true, bytes, lines, kind: 'hex' };
  }
  const built = assemble(raw, addr, resolveSymbol ? { resolveSymbol } : {});
  if (built.error) return { ok: false, error: pick(built.error, built.errorEn || built.error), line: built.line ?? null };
  return { ok: true, bytes: built.bytes, lines: built.lines, sources: built.sources, statements: patchSourceStatements(raw), kind: 'asm' };
}

/** Text to prefill the editor with for an instruction or an existing patch. @param {any} insn @param {any} activePatch */
export function editorSeedText(insn, activePatch) {
  if (activePatch) {
    if (typeof activePatch.source === 'string' && activePatch.source.trim()) return activePatch.source;
    if (Array.isArray(activePatch.lines) && activePatch.lines.length) return activePatch.lines.join('\n');
    if (typeof activePatch.text === 'string' && activePatch.text.trim()) {
      return isHexBytes(activePatch.text) ? activePatch.text : patchSourceStatements(activePatch.text).join('\n');
    }
  }
  if (!insn || !insn.mnemonic) return '';
  return (insn.mnemonic + (insn.operands ? ' ' + insn.operands : '')).trim();
}

/**
 * Before → after rows and warnings for a candidate.
 * originals: [{ address, mnemonic, operands }] for addr, addr+4, … (may be shorter).
 */
export function planPatchPreview(opts = {}) {
  const { addr = 0n, bytes = null, lines = [], originals = [], availableBytes = Infinity, functionEnd = null, arch = 'arm64', context = null, statements = null } = /** @type {any} */ ((opts && typeof opts === 'object') ? opts : {});
  const safeBytes = bytes instanceof Uint8Array ? bytes : (Array.isArray(bytes) || ArrayBuffer.isView(bytes) ? Uint8Array.from(/** @type {any} */ (bytes)) : new Uint8Array(0));
  const safeOriginals = Array.isArray(originals) ? originals : [];
  const rows = [];
  const warnings = [];
  const isArm64 = /^(?:arm64|arm64e|aarch64)$/i.test(String(arch || 'arm64'));
  const base = BigInt(addr ?? 0n);
  const n = isArm64 ? Math.ceil(safeBytes.length / 4) : (safeBytes.length ? 1 : 0);
  if (!isArm64) {
    if (safeBytes.length) {
      const orig = safeOriginals[0] || null;
      const afterText = lines?.[0] || null;
      const byteList = Array.from(safeBytes, (b) => `0x${b.toString(16).padStart(2, '0')}`).join(', ');
      rows.push({
        explain: afterText ? explainPatchLine(afterText, base) : '',
        address: base,
        before: orig ? `${orig.mnemonic || '?'}${orig.operands ? ' ' + orig.operands : ''}` : '…',
        after: afterText || `.byte ${byteList}`,
        hex: hexOf(safeBytes),
        unchanged: !!(orig && orig.bytes && hexOf(orig.bytes) === hexOf(safeBytes)),
      });
    }
  } else {
    for (let k = 0; k < n; k++) {
      const at = base + BigInt(k * 4);
      const orig = safeOriginals[k] || null;
      const slice = safeBytes.subarray(k * 4, Math.min(safeBytes.length, k * 4 + 4));
      const afterText = lines?.[k] || null;
      rows.push({
        explain: afterText ? explainPatchLine(afterText, at) : '',
        address: at,
        before: orig ? `${orig.mnemonic || '?'}${orig.operands ? ' ' + orig.operands : ''}` : '…',
        after: lines?.[k] || `.inst 0x${(((slice[0] | ((slice[1] || 0) << 8) | ((slice[2] || 0) << 16) | ((slice[3] || 0) << 24)) >>> 0)).toString(16).padStart(8, '0')}`,
        hex: hexOf(slice),
        unchanged: !!(orig && orig.bytes && hexOf(orig.bytes) === hexOf(slice)),
      });
    }
  }
  if (n > 1) {
    warnings.push({ level: 'info', text: pick(`この位置から ${n} 命令（${safeBytes.length} バイト）を上書きします。下の「前」の列が置き換え対象です。`, `Overwrites ${n} instructions (${safeBytes.length} bytes) starting here. The "Before" column shows what is replaced.`) });
  }
  if (safeBytes.length > availableBytes) {
    warnings.push({ level: 'danger', text: pick(`関数（またはセクション）の終端を ${safeBytes.length - availableBytes} バイト超えます。隣接する関数が破損します。`, `Runs ${safeBytes.length - availableBytes} bytes past the end of the function (or section) and corrupts the next one.`) });
  } else if (functionEnd != null && base + BigInt(safeBytes.length) === BigInt(functionEnd) && n > 1) {
    warnings.push({ level: 'info', text: pick('関数の最後の命令まで書き換えます。', 'Patches up to the last instruction of the function.') });
  }
  if (isArm64 && safeBytes.length) {
    const known = safeOriginals.slice(0, n).filter((o) => o?.bytes?.length === 4);
    const original = known.length === n ? Uint8Array.from(known.flatMap((o) => [...o.bytes])) : null;
    const lost = rows.map((row) => row.before);
    // "past-end" is already reported above, with the number of bytes.
    warnings.push(...patchHazards({ addr: base, bytes: safeBytes, original, context, statements, lost }).filter((hazard) => hazard.code !== 'past-end'));
  }
  const removedPac = safeOriginals.slice(0, n).filter((o) => o && PAC_MNEMONICS.has(String(o.mnemonic || '').toLowerCase())).map((o) => o.mnemonic);
  if (removedPac.length) {
    warnings.push({ level: 'warn', text: pick(`ポインタ認証（PAC）命令 ${removedPac.join(', ')} を削除します。対になる命令も合わせないと arm64e ではクラッシュします。`, `Removes pointer-authentication instruction(s) ${removedPac.join(', ')}. On arm64e the matching sign/auth pair must change too or the app will crash.`) });
  }
  if (rows.length && rows.every((r) => r.unchanged)) {
    warnings.push({ level: 'info', text: pick('元の命令と同じバイトです（変化なし）。', 'Same bytes as the original (no change).') });
  }
  return { rows, warnings };
}

/** 1 命令の意味を、いまの言語で 1 行にする（分からなければ空）。 */
export function explainPatchLine(line, address = null) {
  const text = String(line || '').trim();
  if (!text || text.startsWith('.inst')) return '';
  const sp = text.indexOf(' ');
  const mn = sp < 0 ? text : text.slice(0, sp);
  const ops = sp < 0 ? '' : text.slice(sp + 1).trim();
  try { return String(brief(mn, ops, lang(), address != null ? { address: BigInt(address) } : undefined) || ''); } catch { return ''; }
}

/**
 * 入力が 16 進のバイト列に見えるか（行内エディタは自動で切り替える）。
 * "1F2003D5", "1F 20 03 D5", "0x1F,0x20,0x03,0xD5" は 16 進。"add" や "bead" は命令扱い。
 */
export function looksLikeHexInput(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  if (/^(?:0x)?[0-9a-f]{8}(?:[\s,]+(?:0x)?[0-9a-f]{8})*$/i.test(raw)) return true;
  return /^(?:0x)?[0-9a-f]{2}(?:[\s,]+(?:0x)?[0-9a-f]{2}){3,}$/i.test(raw);
}
