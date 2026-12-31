/* Binary patching and the small ARM64 patch assembler. */
import { parseOperands } from './arm64.js';
import { ARM64_PATCH_MNEMONICS, encodeArm64Extended, encodeMovImmediate } from './patch-arm64-asm.js';

export function instructionPatchArchitectureSupported(value) {
  const architecture = String(value || '').toLowerCase();
  return architecture === 'arm64' || architecture === 'arm64e';
}

function integerBigInt(value, name) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError(`${name} must be an integer`);
    return BigInt(value);
  }
  if (typeof value === 'string' && value.trim()) {
    try { return BigInt(value.trim()); } catch { /* handled below */ }
  }
  throw new TypeError(`${name} must be an integer`);
}
function canonicalAddress(value) { try { return integerBigInt(value, 'address').toString(); } catch { return null; } }

// Patch bytes are literal integers 0..255: TypedArray conversion would coerce
// schema-invalid values (256 -> 0, -1 -> 255, 1.5 -> 1, '1' -> 1) into a
// different valid byte, so the stored patch would no longer match the
// caller's request (#5311). Existing Uint8Array input is copied as-is.
function patchBytes(value, name) {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array of integers 0..255 or a Uint8Array`);
  const out = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const byte = value[i];
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new TypeError(`${name}[${i}] must be an integer 0..255`);
    }
    out[i] = byte;
  }
  return out;
}

export class PatchSet {
  constructor() { this.items = new Map(); this.disabled = new Map(); this.version = 0; }
  /** Number of active (enabled) patches — what export / emulation apply. */
  get size() { return this.items.size; }
  /** Active + parked (disabled) patches. */
  get totalSize() { return this.items.size + this.disabled.size; }

  add(fileOffset, before, after, meta) {
    const offset = integerBigInt(fileOffset, 'fileOffset');
    if (offset < 0n) throw new RangeError('fileOffset must be non-negative');
    const beforeBytes = patchBytes(before, 'before');
    const afterBytes = patchBytes(after, 'after');
    if (!beforeBytes.length || beforeBytes.length !== afterBytes.length) throw new RangeError('patch before/after must have the same non-zero length');
    const end = offset + BigInt(afterBytes.length);
    for (const item of this.items.values()) {
      const itemEnd = item.offset + BigInt(item.after.length);
      if (offset < itemEnd && item.offset < end && item.offset !== offset) throw new Error(`patch overlaps existing patch at +${item.offset.toString(16)}`);
    }
    const key = offset.toString();
    // meta may only carry descriptive metadata: the validated structural fields
    // are always applied last so caller meta can never overwrite the guard that
    // apply() relies on (e.g. an emptied `before`) (#5791). The own-key
    // defineProperty copy also keeps a `__proto__` meta key from retargeting
    // the stored item.
    const item = {};
    for (const [metaKey, metaValue] of Object.entries(meta || {})) {
      Object.defineProperty(item, metaKey, { value: metaValue, enumerable: true, writable: true, configurable: true });
    }
    Object.assign(item, { offset, before: beforeBytes, after: afterBytes });
    this.items.set(key, item);
    this.disabled.delete(key);
    this.version++;
  }

  remove(fileOffset) { const key = integerBigInt(fileOffset, 'fileOffset').toString(); this.items.delete(key); this.disabled.delete(key); this.version++; }
  clear() { this.items.clear(); this.disabled.clear(); this.version++; }
  /** Active patches only, sorted by file offset (export / emulator / views use this). */
  list() { return sortByOffset(Array.from(this.items.values())); }
  /** Disabled (parked) patches, sorted by file offset. */
  listDisabled() { return sortByOffset(Array.from(this.disabled.values())); }
  /** Every patch with an `enabled` flag, for patch managers. */
  listAll() {
    return sortByOffset([
      ...Array.from(this.items.values(), (item) => ({ item, enabled: true })),
      ...Array.from(this.disabled.values(), (item) => ({ item, enabled: false })),
    ].map(({ item, enabled }) => Object.assign(Object.create(null), item, { enabled })));
  }
  isEnabled(fileOffset) { return this.items.has(integerBigInt(fileOffset, 'fileOffset').toString()); }
  /**
   * Park or re-activate a patch without losing it. Re-enabling fails closed
   * when an active patch now overlaps the same bytes.
   */
  setEnabled(fileOffset, enabled) {
    const key = integerBigInt(fileOffset, 'fileOffset').toString();
    if (enabled) {
      const item = this.disabled.get(key);
      if (!item) return this.items.has(key);
      const end = item.offset + BigInt(item.after.length);
      for (const other of this.items.values()) {
        const otherEnd = other.offset + BigInt(other.after.length);
        if (item.offset < otherEnd && other.offset < end) throw new Error(`patch overlaps existing patch at +${other.offset.toString(16)}`);
      }
      this.disabled.delete(key);
      this.items.set(key, item);
      this.version++;
      return true;
    }
    const item = this.items.get(key);
    if (!item) return this.disabled.has(key);
    this.items.delete(key);
    this.disabled.set(key, item);
    this.version++;
    return true;
  }
  /** Add a patch directly in the parked (disabled) state (session restore). */
  addDisabled(fileOffset, before, after, meta) {
    const probe = new PatchSet();
    probe.add(fileOffset, before, after, meta);
    const [item] = probe.list();
    const key = item.offset.toString();
    this.items.delete(key);
    this.disabled.set(key, item);
    this.version++;
  }
  at(fileOffset) { return this.items.get(integerBigInt(fileOffset, 'fileOffset').toString()) || null; }
  /** Active or disabled patch at an exact file offset. */
  anyAt(fileOffset) { const key = integerBigInt(fileOffset, 'fileOffset').toString(); return this.items.get(key) || this.disabled.get(key) || null; }
  /** Active patch covering a file offset (not only starting at it). */
  covering(fileOffset) {
    let off;
    try { off = integerBigInt(fileOffset, 'fileOffset'); } catch { return null; }
    for (const it of this.items.values()) if (off >= it.offset && off < it.offset + BigInt(it.after.length)) return it;
    return null;
  }
  byAddress(addr) { const wanted = canonicalAddress(addr); if (wanted == null) return null; for (const it of this.items.values()) if (it.addr != null && canonicalAddress(it.addr) === wanted) return it; return null; }

  async apply(file) {
    if (!file || typeof file.slice !== 'function' || !Number.isFinite(Number(file.size))) throw new TypeError('patch source must be a Blob/File');
    const patches = this.list();
    const parts = [];
    let cursor = 0;
    for (const it of patches) {
      const at = Number(it.offset);
      if (!Number.isSafeInteger(at) || at < 0 || at + it.after.length > file.size) throw new Error('書き換え位置がファイルの範囲外です: +' + it.offset.toString(16));
      const actual = new Uint8Array(await file.slice(at, at + it.before.length).arrayBuffer());
      if (actual.length !== it.before.length) throw new Error('元のバイトを検証できません: +' + it.offset.toString(16));
      for (let i = 0; i < it.before.length; i++) if (actual[i] !== it.before[i]) throw new Error('元のバイトが変わっています: +' + it.offset.toString(16));
      if (cursor < at) parts.push(file.slice(cursor, at));
      parts.push(it.after);
      cursor = at + it.after.length;
    }
    if (cursor < file.size) parts.push(file.slice(cursor));
    return new Blob(parts, { type: 'application/octet-stream' });
  }
}

const displayCache = new WeakMap();

/** Per-word display text of a staged patch (`lines` meta, else `text`, else decoded). */
export function patchWordTexts(item) {
  const count = Math.floor((item?.after?.length || 0) / 4);
  const out = [];
  const lines = Array.isArray(item?.lines) ? item.lines : (typeof item?.text === 'string' && !isHexBytes(item.text) ? patchSourceStatements(item.text) : null);
  const usable = lines && lines.length === count ? lines : null;
  for (let k = 0; k < count; k++) {
    if (usable) {
      const line = String(usable[k]).trim();
      const sp = line.indexOf(' ');
      out.push(sp < 0 ? { mn: line, ops: '' } : { mn: line.slice(0, sp), ops: line.slice(sp + 1).trim() });
      continue;
    }
    const b = item.after;
    const w = (b[k * 4] | (b[k * 4 + 1] << 8) | (b[k * 4 + 2] << 16) | (b[k * 4 + 3] << 24)) >>> 0;
    let at = 0n;
    try { at = item.addr != null ? BigInt(item.addr) + BigInt(k * 4) : 0n; } catch { at = 0n; }
    const dec = decodeArm64PatchWord(w, at);
    out.push(dec ? { mn: dec.mn, ops: dec.ops } : { mn: '.inst', ops: '0x' + w.toString(16).padStart(8, '0') });
  }
  return out;
}

/**
 * What a disassembly row should show for a patched address: `{ mn, ops, bytes,
 * first, offset }` for active patches with a known address, else null.
 * Cached per PatchSet version so the viewer hot path is a map lookup.
 */
export function patchedInstructionDisplay(patchSet, address) {
  if (!patchSet || !(patchSet.items?.size > 0) || address == null) return null;
  let cache = displayCache.get(patchSet);
  if (!cache || cache.version !== patchSet.version) {
    const map = new Map();
    for (const item of patchSet.items.values()) {
      if (item.addr == null) continue;
      let base;
      try { base = BigInt(item.addr); } catch { continue; }
      const texts = patchWordTexts(item);
      texts.forEach((t, k) => {
        map.set((base + BigInt(k * 4)).toString(), { mn: t.mn, ops: t.ops, bytes: item.after.subarray(k * 4, k * 4 + 4), first: k === 0, offset: item.offset });
      });
    }
    cache = { version: patchSet.version, map };
    displayCache.set(patchSet, cache);
  }
  let key;
  try { key = BigInt(address).toString(); } catch { return null; }
  return cache.map.get(key) || null;
}

function sortByOffset(items) { return items.sort((a, b) => (a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : 0)); }

const CONDS = ['eq', 'ne', 'cs', 'cc', 'mi', 'pl', 'vs', 'vc', 'hi', 'ls', 'ge', 'lt', 'gt', 'le', 'al', 'nv'];
const COND_ALIASES = Object.freeze({ hs: 'cs', lo: 'cc' });

/** `mvo` for `mov`: two neighbouring letters swapped. Other near words can be real instructions. */
function nearMnemonic(mn) {
  for (let i = 0; i + 1 < mn.length; i++) {
    const swapped = mn.slice(0, i) + mn[i + 1] + mn[i] + mn.slice(i + 2);
    if (swapped !== mn && ARM64_PATCH_MNEMONICS.includes(swapped)) return swapped;
  }
  return null;
}

/**
 * Split patch source into instruction statements. `;` and newlines separate
 * statements; `//` starts a comment (kept out of the encoded text).
 */
export function patchSourceStatements(text) {
  return String(text || '')
    .split(/\n/)
    .flatMap((line) => line.replace(/\/\/.*$/, '').split(';'))
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Assemble one or more ARM64 instructions at `at`.
 *
 * Returns `{ bytes, lines }` where `lines[i]` is the canonical text of the
 * 32-bit word at `bytes[i*4]` (pseudo-instructions such as a large `mov`
 * expand into several lines), or `{ error, errorEn?, line? }`.
 * `options.resolveSymbol(name)` lets branch / adr / literal targets use symbol
 * names (`bl _strlen`).
 */
export function assemble(text, at, options = {}) {
  const parts = patchSourceStatements(text);
  if (!parts.length) return { error: '命令が空です。', errorEn: 'No instruction.' };
  const base = BigInt.asUintN(64, BigInt(at ?? 0n));
  const words = [];
  const lines = [];
  const sources = [];
  for (let i = 0; i < parts.length; i++) {
    const built = assembleOne(parts[i], BigInt.asUintN(64, base + BigInt(words.length * 4)), options);
    if (built.error) {
      if (parts.length === 1) return built;
      return { error: `${i + 1} 命令目（${parts[i]}）: ${built.error}`, errorEn: `Instruction ${i + 1} (${parts[i]}): ${built.errorEn || built.error}`, line: i };
    }
    const n = built.bytes.length / 4;
    for (let k = 0; k < n; k++) {
      words.push(built.bytes[k * 4] | (built.bytes[k * 4 + 1] << 8) | (built.bytes[k * 4 + 2] << 16) | (built.bytes[k * 4 + 3] << 24));
      lines.push(built.lines?.[k] || parts[i].toLowerCase().replace(/\s+/g, ' '));
      sources.push(i);
    }
  }
  const out = new Uint8Array(words.length * 4);
  words.forEach((w, k) => { out[k * 4] = w & 0xff; out[k * 4 + 1] = (w >>> 8) & 0xff; out[k * 4 + 2] = (w >>> 16) & 0xff; out[k * 4 + 3] = (w >>> 24) & 0xff; });
  return { bytes: out, lines, sources };
}

function assembleOne(text, at, options = {}) {
  const res = assembleOneRaw(text, at, options);
  if (res.bytes && !res.lines) {
    const orig = String(text || '').trim().replace(/\s+/g, ' ');
    const src = orig.toLowerCase();
    const sp = src.indexOf(' ');
    res.lines = [symbolCaseLine(orig, src, parseOperands(sp < 0 ? '' : src.slice(sp + 1)))];
  }
  return res;
}

function assembleOneRaw(text, at, options = {}) {
  const orig = String(text || '').trim().replace(/\s+/g, ' ');
  const src = orig.toLowerCase();
  if (!src) return { error: '命令が空です。', errorEn: 'No instruction.' };
  const sp = src.indexOf(' '); const mn = sp < 0 ? src : src.slice(0, sp); const rest = sp < 0 ? '' : src.slice(sp + 1); const ops = parseOperands(rest);
  // Symbol operands (`bl _objcMsgSend`) are case-sensitive: keep their original
  // spelling while registers / mnemonics stay case-insensitive.
  const line = symbolCaseLine(orig, src, ops);
  // Surplus operands change the requested instruction (e.g. `ret x0` into the
  // x30 default) or are silently dropped by handlers that only read the leading
  // operands — validate the exact arity per supported mnemonic first (#5795).
  const arityError = checkOperandArity(mn, ops);
  if (arityError) return arityError;
  if (mn === 'nop') return word(0xD503201F);
  if (mn !== 'mov' && mn !== 'movz' && mn !== 'movn' && (mn === 'ret' || mn === 'brk' || mn === 'b' || mn === 'bl' || mn === 'cbz' || mn === 'cbnz' || mn === 'tbz' || mn === 'tbnz' || /^b\.\w+$/.test(mn))) {
    if (ops.some((op) => op && op.shift)) return { error: `${mn} ではシフト・拡張指定は使えません。`, errorEn: `${mn}: shift/extend is not allowed.` };
  }
  if (mn === 'ret') {
    if (ops.length === 0) return word(0xD65F03C0);
    const reg = regInfo(ops[0]);
    if (!reg || reg.sp || reg.zr || reg.bits !== 64) return { error: 'ret の右側は 64 ビット汎用レジスタ（x0〜x30）で指定してください。', errorEn: 'ret expects a 64-bit general-purpose register (x0–x30).' };
    return word(0xD65F0000 | (reg.num << 5));
  }
  if (mn === 'brk') { const imm = immOf(ops[0]); if (imm == null || imm < 0n || imm > 0xFFFFn) return { error: 'brk の値は 0〜0xFFFF です。', errorEn: 'brk immediate must be 0–0xFFFF.' }; return word(0xD4200000 | (Number(imm) << 5)); }
  if (mn === 'mov' || mn === 'movz' || mn === 'movn') {
    const dst = regInfo(ops[0]); const d = dst && dst.num; const imm = immOf(ops[1]);
    if (d == null) return { error: '書き込み先のレジスタが読めません。', errorEn: 'Cannot read destination register.' };
    // MOVZ / MOVN have no register-source form. Falling through to the register
    // MOV encoding silently rewrote the mnemonic (#5798).
    if ((mn === 'movz' || mn === 'movn') && imm == null) return { error: `${mn} の右側は即値（#0〜#65535）で指定してください。`, errorEn: `${mn} expects an immediate (#0–#65535) as its second operand.` };
    const shiftError = checkMoveWideShift(mn, ops, dst.bits);
    if (shiftError) return shiftError;
    const hw = ops[1].shift ? Number(ops[1].shift.amount) / 16 : 0;
    if (mn === 'movn') {
      if (imm < 0n || imm > 0xFFFFn) return { error: 'movn の即値は 0〜65535 で指定してください。', errorEn: 'movn immediate must be 0–65535.' };
      if (dst.sp) return { error: 'SP へ即値を直接 movn することはできません。', errorEn: 'Cannot movn an immediate directly into SP.' };
      const sf = dst.bits === 64 ? 1 : 0;
      return word((sf << 31) | (0x25 << 23) | (hw << 21) | (Number(imm) << 5) | d);
    }
    if (imm != null) {
      if (dst.sp) return { error: 'SP へ即値を直接 mov することはできません。', errorEn: 'Cannot mov an immediate directly into SP.' };
      const sf = dst.bits === 64 ? 1 : 0;
      if (mn === 'mov' && imm < 0n && imm >= -0x10000n) {
        const inv = Number(-1n - imm);
        return word((sf << 31) | (0x25 << 23) | (inv << 5) | d);
      }
      if ((imm < 0n || imm > 0xFFFFn) && mn === 'mov') {
        const wide = encodeMovImmediate(dst, imm);
        if (wide.error) return wide;
        return wordsOf(wide);
      }
      if (imm < 0n || imm > 0xFFFFn) return { error: 'movz の値は 0〜65535 です（大きな値は mov を使うと自動で分割します）。', errorEn: 'movz takes 0–65535 (use mov for larger values; it expands automatically).' };
      return word((sf << 31) | (0xA5 << 23) | (hw << 21) | (Number(imm) << 5) | d);
    }
    const srcReg = regInfo(ops[1]); const m = srcReg && srcReg.num;
    if (m == null) return { error: 'mov の右側が読めません。', errorEn: 'Cannot read source operand for mov.' };
    if (dst.bits !== srcReg.bits) return { error: 'mov の左右は同じ幅（w同士 / x同士）で指定してください。', errorEn: 'mov source and destination registers must have the same width (both w or both x).' };
    const sf = dst.bits === 64 ? 1 : 0;
    if (dst.sp || srcReg.sp) { if (dst.zr || srcReg.zr) return { error: 'SP と ZR の間は mov できません。', errorEn: 'Cannot mov between SP and ZR.' }; return word((sf << 31) | 0x11000000 | (m << 5) | d); }
    return word((sf << 31) | (0x150 << 21) | (m << 16) | (31 << 5) | d);
  }
  if (mn === 'b' || mn === 'bl') {
    const target = branchTarget(ops[0], options); if (target == null) return { error: '飛び先のアドレスが読めません（0x… の形で書いてください）。', errorEn: 'Cannot read the branch target (write it as 0x… or a symbol name).' };
    if ((target - at) % 4n !== 0n) return { error: '飛び先は 4 バイト境界で指定してください。', errorEn: 'Branch target must be 4-byte aligned.' };
    const delta = (target - at) / 4n; if (delta < -(1n << 25n) || delta >= (1n << 25n)) return { error: '飛び先が遠すぎます（±128 MB まで）。', errorEn: 'Branch target out of range (±128 MB).' };
    return word(((mn === 'bl' ? 1 : 0) << 31) | (0x05 << 26) | Number(BigInt.asUintN(26, delta)));
  }
  if (mn === 'cbz' || mn === 'cbnz') {
    const rt = regInfo(ops[0]);
    if (!rt || rt.sp) return { error: `${mn} の 1 つ目は汎用レジスタ（w0〜w30 / x0〜x30）で指定してください。`, errorEn: `${mn} first operand must be a general-purpose register (w0–w30 / x0–x30).` };
    const target = branchTarget(ops[1], options); if (target == null) return { error: '飛び先のアドレスが読めません（0x… の形で書いてください）。', errorEn: 'Cannot read the branch target.' };
    if ((target - at) % 4n !== 0n) return { error: '飛び先は 4 バイト境界で指定してください。', errorEn: 'Branch target must be 4-byte aligned.' };
    const delta = (target - at) / 4n; if (delta < -(1n << 18n) || delta >= (1n << 18n)) return { error: '条件分岐の飛び先が遠すぎます（±1 MB まで）。', errorEn: 'Conditional branch target out of range (±1 MB).' };
    const sf = rt.bits === 64 ? 1 : 0;
    const op = mn === 'cbnz' ? 1 : 0;
    return word((sf << 31) | (0x34 << 24) | (op << 24) | (Number(BigInt.asUintN(19, delta)) << 5) | rt.num);
  }
  if (mn === 'tbz' || mn === 'tbnz') {
    const rt = regInfo(ops[0]);
    if (!rt || rt.sp) return { error: `${mn} の 1 つ目は汎用レジスタ（w0〜w30 / x0〜x30）で指定してください。`, errorEn: `${mn} first operand must be a general-purpose register (w0–w30 / x0–x30).` };
    const bit = immOf(ops[1]);
    const maxBit = rt.bits === 64 ? 63n : 31n;
    if (bit == null || bit < 0n || bit > maxBit) return { error: `${mn} のビット番号は 0〜${maxBit} で指定してください。`, errorEn: `${mn} bit index must be 0–${maxBit}.` };
    const target = branchTarget(ops[2], options); if (target == null) return { error: '飛び先のアドレスが読めません（0x… の形で書いてください）。', errorEn: 'Cannot read the branch target.' };
    if ((target - at) % 4n !== 0n) return { error: '飛び先は 4 バイト境界で指定してください。', errorEn: 'Branch target must be 4-byte aligned.' };
    const delta = (target - at) / 4n; if (delta < -(1n << 13n) || delta >= (1n << 13n)) return { error: `${mn} の飛び先が遠すぎます（±32 KB まで）。`, errorEn: `${mn} branch target out of range (±32 KB).` };
    const bitNum = Number(bit);
    const b5 = (bitNum >>> 5) & 1;
    const b40 = bitNum & 0x1F;
    const op = mn === 'tbnz' ? 1 : 0;
    return word((b5 << 31) | (0x36 << 24) | (op << 24) | (b40 << 19) | (Number(BigInt.asUintN(14, delta)) << 5) | rt.num);
  }
  const bc = /^b\.(\w+)$/.exec(mn);
  if (bc) {
    const condName = COND_ALIASES[bc[1]] || bc[1];
    const cond = CONDS.indexOf(condName); if (cond < 0) return { error: '未対応の条件です: ' + bc[1], errorEn: 'Unknown condition code: ' + bc[1] };
    const target = branchTarget(ops[0], options); if (target == null) return { error: '飛び先のアドレスが読めません。', errorEn: 'Cannot read the branch target.' };
    if ((target - at) % 4n !== 0n) return { error: '飛び先は 4 バイト境界で指定してください。', errorEn: 'Branch target must be 4-byte aligned.' };
    const delta = (target - at) / 4n; if (delta < -(1n << 18n) || delta >= (1n << 18n)) return { error: '条件分岐の飛び先が遠すぎます（±1 MB まで）。', errorEn: 'Conditional branch target out of range (±1 MB).' };
    return word((0x54 << 24) | (Number(BigInt.asUintN(19, delta)) << 5) | cond);
  }
  const ext = encodeArm64Extended(mn, ops, at, options, line);
  if (ext) return ext.error ? ext : wordsOf(ext);
  const near = nearMnemonic(mn);
  if (near) return { error: `このアセンブラは ${mn} に対応していません。${near} の打ち間違いではありませんか？`, errorEn: `The assembler does not support ${mn}. Did you mean ${near}?` };
  return { error: 'このアセンブラは ' + mn + ' に対応していません。16 進で直接指定してください。', errorEn: `The assembler does not support ${mn}. Enter raw hex bytes instead.` };
}

function symbolCaseLine(orig, src, ops) {
  if (!ops.some((op) => op && op.k === 'other')) return src;
  const sp = orig.indexOf(' ');
  const origOps = sp < 0 ? [] : parseOperands(orig.slice(sp + 1));
  if (origOps.length !== ops.length) return src;
  let line = src;
  ops.forEach((op, i) => {
    if (!op || op.k !== 'other' || origOps[i]?.k !== 'other') return;
    line = line.replace(op.text, origOps[i].text);
    op.text = origOps[i].text;
  });
  return line;
}

function wordsOf(res) {
  const out = new Uint8Array(res.words.length * 4);
  res.words.forEach((w, k) => { out[k * 4] = w & 0xff; out[k * 4 + 1] = (w >>> 8) & 0xff; out[k * 4 + 2] = (w >>> 16) & 0xff; out[k * 4 + 3] = (w >>> 24) & 0xff; });
  return { bytes: out, lines: res.lines };
}

function branchTarget(op, options) {
  const direct = immOf(op);
  if (direct != null) return direct;
  if (!op || op.k !== 'other' || typeof options?.resolveSymbol !== 'function') return null;
  const m = /^([A-Za-z_.$][\w.$@]*)(?:\s*([+-])\s*(0x[0-9a-f]+|\d+))?$/i.exec(op.text);
  if (!m) return null;
  let base = null;
  try { base = options.resolveSymbol(m[1]); } catch { base = null; }
  if (base == null) return null;
  try { base = BigInt(base); } catch { return null; }
  if (!m[2]) return base;
  return m[2] === '+' ? base + BigInt(m[3]) : base - BigInt(m[3]);
}

/** Decode a 32-bit ARM64 instruction word produced by the patch assembler. */
export function decodeArm64PatchWord(wordVal, at = 0n) {
  const u = wordVal >>> 0;
  const pc = BigInt.asUintN(64, BigInt(at ?? 0n));
  if (u === 0xD503201F) return { mn: 'nop', ops: '' };
  if (((u & 0xFFFFFC1F) >>> 0) === 0xD65F0000) {
    const rn = (u >>> 5) & 0x1F;
    return { mn: 'ret', ops: rn === 30 ? '' : 'x' + rn };
  }
  if (((u & 0xFFE0001F) >>> 0) === 0xD4200000) {
    const imm = (u >>> 5) & 0xFFFF;
    return { mn: 'brk', ops: '#0x' + imm.toString(16) };
  }
  if ((u & 0x7F800000) === 0x52800000 || (u & 0x7F800000) === 0x12800000) {
    const isMovz = (u & 0x7F800000) === 0x52800000;
    const sf = (u >>> 31) & 1;
    const hw = (u >>> 21) & 3;
    if (!sf && hw >= 2) return null;
    const imm16 = (u >>> 5) & 0xFFFF;
    const rd = u & 0x1F;
    const p = sf ? 'x' : 'w';
    const reg = rd === 31 ? p + 'zr' : p + rd;
    const shift = hw ? ', lsl #' + (hw * 16) : '';
    return { mn: isMovz ? 'movz' : 'movn', ops: `${reg}, #0x${imm16.toString(16)}${shift}` };
  }
  if ((u & 0x7FE0FFE0) === 0x2A0003E0) {
    const sf = (u >>> 31) & 1;
    const rm = (u >>> 16) & 0x1F;
    const rd = u & 0x1F;
    const p = sf ? 'x' : 'w';
    return { mn: 'mov', ops: `${rd === 31 ? p + 'zr' : p + rd}, ${rm === 31 ? p + 'zr' : p + rm}` };
  }
  if ((u & 0x7FFFFC00) === 0x11000000) {
    const sf = (u >>> 31) & 1;
    const rn = (u >>> 5) & 0x1F;
    const rd = u & 0x1F;
    if (rd === 31 || rn === 31) {
      const p = sf ? 'x' : 'w';
      const spName = sf ? 'sp' : 'wsp';
      return { mn: 'mov', ops: `${rd === 31 ? spName : p + rd}, ${rn === 31 ? spName : p + rn}` };
    }
  }
  if ((u & 0x7C000000) === 0x14000000) {
    const isBl = (u >>> 31) & 1;
    const imm26 = u & 0x03FFFFFF;
    const signed = imm26 & 0x02000000 ? imm26 - 0x04000000 : imm26;
    const target = BigInt.asUintN(64, pc + BigInt(signed) * 4n);
    return { mn: isBl ? 'bl' : 'b', ops: '#0x' + target.toString(16) };
  }
  if (((u & 0xFF000010) >>> 0) === 0x54000000) {
    const cond = CONDS[u & 0x0F];
    if (!cond) return null;
    const imm19 = (u >>> 5) & 0x7FFFF;
    const signed = imm19 & 0x40000 ? imm19 - 0x80000 : imm19;
    const target = BigInt.asUintN(64, pc + BigInt(signed) * 4n);
    return { mn: 'b.' + cond, ops: '#0x' + target.toString(16) };
  }
  if ((u & 0x7E000000) === 0x34000000) {
    const sf = (u >>> 31) & 1;
    const op = (u >>> 24) & 1;
    const imm19 = (u >>> 5) & 0x7FFFF;
    const rt = u & 0x1F;
    const signed = imm19 & 0x40000 ? imm19 - 0x80000 : imm19;
    const target = BigInt.asUintN(64, pc + BigInt(signed) * 4n);
    const p = sf ? 'x' : 'w';
    const reg = rt === 31 ? p + 'zr' : p + rt;
    return { mn: op ? 'cbnz' : 'cbz', ops: `${reg}, #0x${target.toString(16)}` };
  }
  if ((u & 0x7E000000) === 0x36000000) {
    const b5 = (u >>> 31) & 1;
    const op = (u >>> 24) & 1;
    const b40 = (u >>> 19) & 0x1F;
    const bit = (b5 << 5) | b40;
    const imm14 = (u >>> 5) & 0x3FFF;
    const rt = u & 0x1F;
    const signed = imm14 & 0x2000 ? imm14 - 0x4000 : imm14;
    const target = BigInt.asUintN(64, pc + BigInt(signed) * 4n);
    const p = b5 ? 'x' : 'w';
    const reg = rt === 31 ? p + 'zr' : p + rt;
    return { mn: op ? 'tbnz' : 'tbz', ops: `${reg}, #${bit}, #0x${target.toString(16)}` };
  }
  return null;
}

function word(v) { const out = new Uint8Array(4); out[0] = v & 0xff; out[1] = (v >>> 8) & 0xff; out[2] = (v >>> 16) & 0xff; out[3] = (v >>> 24) & 0xff; return { bytes: out }; }
function checkOperandArity(mn, ops) {
  if (mn === 'nop') return ops.length === 0 ? null : { error: 'nop はオペランドを取りません。', errorEn: 'nop takes no operands.' };
  if (mn === 'ret') return ops.length <= 1 ? null : { error: 'ret は 0 個または 1 個のオペランド（x0〜x30、省略時は x30）で指定してください。', errorEn: 'ret takes 0 or 1 operand (x0–x30).' };
  if (mn === 'brk') return ops.length === 1 ? null : { error: 'brk は即値 1 個（#0〜#65535）で指定してください。', errorEn: 'brk takes 1 immediate operand (#0–#65535).' };
  if (mn === 'mov' || mn === 'movz' || mn === 'movn') {
    if (ops.length === 2) return null;
    if (mn === 'movz') return { error: 'movz はレジスタと即値（#0〜#65535）で指定してください。', errorEn: 'movz takes a register and an immediate (#0–#65535).' };
    if (mn === 'movn') return { error: 'movn はレジスタと即値（#0〜#65535）で指定してください。', errorEn: 'movn takes a register and an immediate (#0–#65535).' };
    return { error: 'mov はレジスタ 2 個か、レジスタと即値（#-65536〜#65535）で指定してください。', errorEn: 'mov takes 2 registers, or a register and an immediate (#-65536–#65535).' };
  }
  if (mn === 'b' || mn === 'bl') return ops.length === 1 ? null : (mn === 'b'
    ? { error: 'b は飛び先 1 個で指定してください。', errorEn: 'b takes 1 branch target.' }
    : { error: 'bl は飛び先 1 個で指定してください。', errorEn: 'bl takes 1 branch target.' });
  if (mn === 'cbz' || mn === 'cbnz') return ops.length === 2 ? null : { error: `${mn} はレジスタと飛び先の 2 個で指定してください。`, errorEn: `${mn} takes 2 operands: a register and a branch target.` };
  if (mn === 'tbz' || mn === 'tbnz') return ops.length === 3 ? null : { error: `${mn} はレジスタ・ビット番号・飛び先の 3 個で指定してください。`, errorEn: `${mn} takes 3 operands: a register, bit index, and branch target.` };
  if (/^b\.\w+$/.test(mn)) return ops.length === 1 ? null : { error: '条件分岐は飛び先 1 個で指定してください。', errorEn: 'Conditional branch takes 1 branch target.' };
  return null;
}
function checkMoveWideShift(mn, ops, dstBits) {
  const movErr = { error: 'mov はレジスタ 2 個か、レジスタと即値（#-65536〜#65535）で指定してください。', errorEn: 'mov takes 2 registers, or a register and an immediate (#-65536–#65535).' };
  const wideErr = { error: `${mn} はレジスタと即値（#0〜#65535）に LSL #0/#16/#32/#48（W 形式は #0/#16）を指定してください。`, errorEn: `${mn} takes a register and an immediate (#0–#65535) with LSL #0/#16/#32/#48 (W forms: #0/#16).` };
  const err = mn === 'mov' ? movErr : wideErr;
  if (ops[0] && ops[0].shift) return err;
  const sh = ops[1] && ops[1].shift;
  if (!sh) return null;
  if (mn === 'mov') return err;
  if (sh.op !== 'lsl' || !Number.isInteger(sh.amount) || sh.amount < 0 || sh.amount > 48 || sh.amount % 16 !== 0) return err;
  if (dstBits === 32 && sh.amount > 16) return err;
  return null;
}
function regNum(op) { if (!op || op.k !== 'reg') return null; if (op.cls === 'zr' || op.cls === 'sp') return 31; if (op.cls !== 'gp') return null; return op.num; }
function regInfo(op) { const num = regNum(op); if (num == null) return null; return { num, bits: op.bits === 32 ? 32 : 64, sp: op.cls === 'sp', zr: op.cls === 'zr' }; }
function immOf(op) { if (!op) return null; if (op.k === 'imm') return op.value; if (op.k === 'other' && /^0x[0-9a-f]+$/.test(op.text)) return BigInt(op.text); return null; }

export function suggestPatches(mn, opsStr, addr, options = {}) {
  const arch = String(options?.arch || '').toLowerCase();
  const base = (mn || '').toLowerCase(); const out = [];
  if (arch === 'x86_64' || arch === 'x64' || arch === 'amd64') {
    out.push({ id: 'nop', label: '何もしない（nop / 90）', why: '1 バイトの nop で置き換えます。', text: '90', hex: true });
    if (options?.atFunctionStart !== false) {
      out.push({ id: 'always_false', label: '常に 0 を返す（xor eax, eax; ret）', why: '戻り値 0 で即座に終了します。', text: '31 C0 C3', hex: true });
      out.push({ id: 'always_true', label: '常に 1 を返す（mov eax, 1; ret）', why: '戻り値 1 で即座に終了します。', text: 'B8 01 00 00 00 C3', hex: true });
      out.push({ id: 'always_9999', label: '常に 9999 を返す（mov eax, 9999; ret）', why: '数値系関数のテスト用に 9999 を返します。', text: 'B8 0F 27 00 00 C3', hex: true });
      out.push({ id: 'always_neg1', label: '常に -1 を返す（mov eax, -1; ret）', why: '戻り値 -1 で即座に終了します。', text: 'B8 FF FF FF FF C3', hex: true });
    }
    void addr; return out;
  }
  out.push({ id: 'nop', label: 'この命令を何もしない（nop）にする', why: '呼び出しやチェックを 1 つ飛ばして、どう変わるか試すときに使います。', text: 'nop' });
  const cond = /^b\.(\w+)$/.exec(base);
  if (cond) {
    const invTable = Object.assign(Object.create(null), { eq: 'ne', ne: 'eq', lt: 'ge', ge: 'lt', gt: 'le', le: 'gt', hi: 'ls', ls: 'hi', hs: 'lo', lo: 'hs', cs: 'cc', cc: 'cs', mi: 'pl', pl: 'mi', vs: 'vc', vc: 'vs' });
    const inv = invTable[cond[1]];
    const target = targetOf(opsStr);
    if (inv && target != null) {
      out.push({ id: 'invert', label: '条件を反対にする（b.' + cond[1] + ' → b.' + inv + '）', why: '「合っていたら通す」を「間違っていたら通す」に入れ替えます。判定の効き目を確かめられます。', text: 'b.' + inv + ' 0x' + target.toString(16) });
      out.push({ id: 'always', label: 'いつも飛ぶようにする（b）', why: '条件を無視して、必ず飛び先へ進みます。', text: 'b 0x' + target.toString(16) });
    }
  }
  if (base === 'cbz' || base === 'cbnz') {
    const ops = parseOperands(String(opsStr || '').toLowerCase());
    const reg = ops[0] && ops[0].k === 'reg' ? ops[0].text : null;
    const target = immOf(ops[1]) ?? targetOf(opsStr);
    const inv = base === 'cbz' ? 'cbnz' : 'cbz';
    if (reg && target != null) {
      out.push({ id: 'invert', label: `条件を反対にする（${base} → ${inv}）`, why: '0 かどうかでの分岐条件を逆転させて、判定の効き目を確かめます。', text: `${inv} ${reg}, 0x${target.toString(16)}` });
      out.push({ id: 'always', label: 'いつも飛ぶようにする（b）', why: 'レジスタの値に関わらず、必ず飛び先へ進みます。', text: 'b 0x' + target.toString(16) });
    }
  }
  if (base === 'tbz' || base === 'tbnz') {
    const ops = parseOperands(String(opsStr || '').toLowerCase());
    const reg = ops[0] && ops[0].k === 'reg' ? ops[0].text : null;
    const bit = immOf(ops[1]);
    const target = immOf(ops[2]) ?? targetOf(ops[2]?.text);
    const inv = base === 'tbz' ? 'tbnz' : 'tbz';
    if (reg && bit != null && target != null) {
      out.push({ id: 'invert', label: `条件を反対にする（${base} → ${inv}）`, why: 'ビットが立っているかどうかの分岐条件を逆転させます。', text: `${inv} ${reg}, #${bit}, 0x${target.toString(16)}` });
      out.push({ id: 'always', label: 'いつも飛ぶようにする（b）', why: 'ビットの値に関わらず、必ず飛び先へ進みます。', text: 'b 0x' + target.toString(16) });
    }
  }
  if (base === 'bl' || base === 'blr') {
    out.push({ id: 'ret0', label: '呼び出しをやめて戻り値を 0 に置き換える（mov w0, #0／元の呼び出し先は実行されません）', why: 'その関数を呼ばずに「失敗（0）」を返させます。チェック関数を無効にするときの定番です。', text: 'mov w0, #0' });
    out.push({ id: 'ret1', label: '呼び出しをやめて 1 を返す（mov w0, #1）', why: 'その関数を呼ばずに「成功（1）」を返させます。', text: 'mov w0, #1' });
    out.push({ id: 'retNeg1', label: '呼び出しをやめて -1（32 ビット）を返す（movn w0, #0）', why: 'その関数を呼ばずに 32 ビットの「エラー（-1）」を返させます（64 ビット戻り値では movn x0, #0 が必要です）。', text: 'movn w0, #0' });
  }
  if (base === 'ret') out.push({ id: 'brk', label: 'ここで止める（brk #0）', why: '通ったかどうかを確かめるための印です。', text: 'brk #0' });
  const availableBytes = Number(options?.availableBytes || 0);
  if (availableBytes >= 8 && options?.atFunctionStart !== false) {
    out.push({ id: 'always_true', label: '常に true（1）を返す（mov w0, #1; ret）', why: 'この位置から先を実行せず、戻り値 1（true）で即座に関数を終了します（2 命令 / 8 バイト）。', text: 'mov w0, #1; ret', bytes: 8 });
    out.push({ id: 'always_false', label: '常に false（0）を返す（mov w0, #0; ret）', why: 'この位置から先を実行せず、戻り値 0（false）で即座に関数を終了します（2 命令 / 8 バイト）。', text: 'mov w0, #0; ret', bytes: 8 });
    out.push({ id: 'always_9999', label: '常に 9999 を返す（mov w0, #9999; ret）', why: '数値系関数のテスト用に 9999 を返して終了します（2 命令 / 8 バイト）。', text: 'mov w0, #9999; ret', bytes: 8 });
    out.push({ id: 'always_neg1', label: '常に -1（32 ビット）を返す（movn w0, #0; ret）', why: 'この位置から先を実行せず、32 ビット戻り値 -1 で即座に関数を終了します（2 命令 / 8 バイト。64 ビット戻り値では movn x0, #0 が必要です）。', text: 'movn w0, #0; ret', bytes: 8 });
  }
  void addr; return out;
}

function targetOf(opsStr) { const m = /#?(0x[0-9a-f]+)/i.exec(opsStr || ''); return m ? BigInt(m[1]) : null; }
export function parseHexBytes(text) { const raw = String(text || '').trim(); if (!isHexBytes(raw)) return null; const clean = raw.replace(/0x/gi, '').replace(/[\s,]+/g, ''); if (!clean.length || clean.length % 2) return null; const out = new Uint8Array(clean.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16); return out; }
export function isHexBytes(text) { const raw = String(text || '').trim(); if (!raw) return false; if (/^(?:0x)?[0-9a-f]+$/i.test(raw)) { const s = raw.replace(/^0x/i, ''); return s.length > 0 && s.length % 2 === 0; } return /^(?:0x)?[0-9a-f]{2}(?:[\s,]+(?:0x)?[0-9a-f]{2})+$/i.test(raw); }

export function validatePatchRange(region, addr, length, fileSize, instruction = true) {
  if (!region) return { error: 'コードのセクションが見つかりません。', errorEn: 'Code section not found.' };
  let a;
  try { a = integerBigInt(addr, 'address'); } catch { return { error: 'アドレスが不正です。', errorEn: 'Invalid address.' }; }
  const n = length;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) return { error: '書き換える長さが不正です。', errorEn: 'Invalid patch length.' };
  if (instruction && ((a - region.vmAddr) % 4n !== 0n || n !== 4)) return { error: '命令の位置と長さは 4 バイト境界で指定してください。', errorEn: 'Instruction address and length must be 4-byte aligned.' };
  const rel = a - region.vmAddr; if (rel < 0n || rel + BigInt(n) > region.size) return { error: 'アドレスがコードのセクション範囲外です。', errorEn: 'Address is outside the code section.' };
  const offset = region.fileOffset + rel;
  let totalSize = null;
  if (fileSize != null) {
    try { totalSize = integerBigInt(fileSize, 'fileSize'); } catch { return { error: 'ファイルサイズが不正です。', errorEn: 'Invalid file size.' }; }
    if (totalSize < 0n) return { error: 'ファイルサイズが不正です。', errorEn: 'Invalid file size.' };
  }
  if (offset < 0n || (totalSize != null && offset + BigInt(n) > totalSize)) return { error: '書き換え位置がファイル範囲外です。', errorEn: 'Patch offset is outside the file bounds.' };
  return { ok: true, fileOffset: offset };
}

export function validateMultiInstructionPatchRange(region, addr, length, fileSize) {
  if (!region) return { error: 'コードのセクションが見つかりません。', errorEn: 'Code section not found.' };
  let a;
  try { a = integerBigInt(addr, 'address'); } catch { return { error: 'アドレスが不正です。', errorEn: 'Invalid address.' }; }
  const n = length;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 4 || n % 4 !== 0) {
    return { error: '命令の長さは 4 バイトの倍数で指定してください。', errorEn: 'Instruction length must be a multiple of 4 bytes.' };
  }
  if ((a - region.vmAddr) % 4n !== 0n) return { error: '命令の位置は 4 バイト境界で指定してください。', errorEn: 'Instruction address must be 4-byte aligned.' };
  return validatePatchRange(region, a, n, fileSize, false);
}

export function hexOf(bytes) { return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' '); }

function toBigIntSafe(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string' && value.trim()) {
    try { return BigInt(value.trim()); } catch { return null; }
  }
  return null;
}

export function patchVirtualAddress(item, regions) {
  if (!item) return null;
  if (item.addr != null) return toBigIntSafe(item.addr);
  if (item.offset == null) return null;
  const off = toBigIntSafe(item.offset);
  if (off == null) return null;
  for (const r of regions || []) {
    if (!r || r.zerofill || r.nobits || r.fileOffset == null || r.vmAddr == null || r.size == null) continue;
    const fileSize = r.fileSize != null ? toBigIntSafe(r.fileSize) : null;
    if (r.fileSize != null && (fileSize == null || fileSize <= 0n)) continue;
    const fileStart = toBigIntSafe(r.fileOffset);
    const vmAddr = toBigIntSafe(r.vmAddr);
    const size = fileSize ?? toBigIntSafe(r.size);
    if (fileStart != null && vmAddr != null && size != null && size > 0n && off >= fileStart && off < fileStart + size) {
      return vmAddr + (off - fileStart);
    }
  }
  return null;
}

export function overlayFilePatches(patches, fileBytes) {
  if (!(fileBytes instanceof Uint8Array) || !fileBytes.length || !patches || typeof patches.list !== 'function' || !(patches.size > 0)) {
    return fileBytes;
  }
  const lenBig = BigInt(fileBytes.length);
  let out = null;
  for (const item of patches.list()) {
    if (!item?.after?.length || item.offset == null) continue;
    let off;
    try { off = BigInt(item.offset); } catch { continue; }
    const end = off + BigInt(item.after.length);
    if (end <= 0n || off >= lenBig) continue;
    if (!out) out = Uint8Array.from(fileBytes);
    const lo = off > 0n ? off : 0n;
    const hi = end < lenBig ? end : lenBig;
    for (let cur = lo; cur < hi; cur++) {
      out[Number(cur)] = item.after[Number(cur - off)];
    }
  }
  return out || fileBytes;
}

export function overlayVirtualPatches(patches, regions, addr, bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || !patches || typeof patches.list !== 'function' || !(patches.size > 0)) {
    return bytes;
  }
  let start;
  try { start = BigInt(addr); } catch { return bytes; }
  const end = start + BigInt(bytes.length);
  let out = null;
  for (const item of patches.list()) {
    if (!item?.after?.length) continue;
    const patchStart = patchVirtualAddress(item, regions);
    if (patchStart == null) continue;
    const patchEnd = patchStart + BigInt(item.after.length);
    if (patchEnd <= start || patchStart >= end) continue;
    if (!out) out = Uint8Array.from(bytes);
    const lo = patchStart > start ? patchStart : start;
    const hi = patchEnd < end ? patchEnd : end;
    for (let cur = lo; cur < hi; cur++) {
      out[Number(cur - start)] = item.after[Number(cur - patchStart)];
    }
  }
  return out || bytes;
}

const patchedBackendCache = new WeakMap();

export function patchedBackendFor(backend, patches, regions = []) {
  if (!backend || !patches || typeof patches.list !== 'function' || !(patches.size > 0)) {
    return backend;
  }
  const version = patches.version ?? 0;
  const size = patches.size ?? 0;
  const cached = patchedBackendCache.get(backend);
  if (cached && cached.patches === patches && cached.version === version && cached.size === size && cached.regions === regions) {
    return cached.wrapper;
  }
  const regionList = Array.isArray(regions) ? regions : [];
  const regionById = new Map();
  for (const r of regionList) {
    if (r && r.id != null) {
      regionById.set(r.id, r);
      regionById.set(String(r.id), r);
    }
  }
  const activeItems = patches.list();
  const patchRanges = activeItems
    .filter((it) => it?.after?.length)
    .map((it) => {
      const start = patchVirtualAddress(it, regionList);
      return start == null ? null : { item: it, start, end: start + BigInt(it.after.length) };
    })
    .filter(Boolean);

  const patchedFetchChunk = async (regionId, chunkIdx, needText, opts) => {
    const entry = await backend.fetchChunk(regionId, chunkIdx, needText, opts);
    if (!entry || !patchRanges.length) return entry;
    const region = regionById.get(regionId) ?? regionById.get(String(regionId));
    if (!region || region.vmAddr == null) return entry;
    const vmAddr = BigInt(region.vmAddr);
    const chunkBaseRow = BigInt(chunkIdx) * 1024n;
    const chunkStartAddr = vmAddr + chunkBaseRow * 4n;
    const rowCount = Array.isArray(entry.mn) ? entry.mn.length : (entry.bytes instanceof Uint8Array ? Math.floor(entry.bytes.length / 4) : 1024);
    const chunkEndAddr = chunkStartAddr + BigInt(rowCount) * 4n;
    const overlapping = patchRanges.filter((pr) => pr.end > chunkStartAddr && pr.start < chunkEndAddr);
    if (!overlapping.length) return entry;
    const out = { ...entry };
    if (entry.bytes instanceof Uint8Array) {
      out.bytes = overlayVirtualPatches(patches, regionList, chunkStartAddr, entry.bytes);
    }
    if (Array.isArray(entry.mn)) out.mn = entry.mn.slice();
    if (Array.isArray(entry.ops)) out.ops = entry.ops.slice();
    for (const pr of overlapping) {
      const loRow = pr.start > chunkStartAddr ? Number((pr.start - chunkStartAddr) / 4n) : 0;
      const hiRow = pr.end < chunkEndAddr ? Number((pr.end - chunkStartAddr + 3n) / 4n) : rowCount;
      for (let idx = Math.max(0, loRow); idx < Math.min(rowCount, hiRow); idx++) {
        const rowAddr = chunkStartAddr + BigInt(idx * 4);
        let disp = patchedInstructionDisplay(patches, rowAddr);
        if (!disp && out.bytes instanceof Uint8Array && idx * 4 + 4 <= out.bytes.length) {
          const w = (out.bytes[idx * 4] | (out.bytes[idx * 4 + 1] << 8) | (out.bytes[idx * 4 + 2] << 16) | (out.bytes[idx * 4 + 3] << 24)) >>> 0;
          const dec = decodeArm64PatchWord(w, rowAddr);
          disp = dec ? { mn: dec.mn, ops: dec.ops } : { mn: '.inst', ops: '0x' + w.toString(16).padStart(8, '0') };
        }
        if (disp) {
          if (out.mn) out.mn[idx] = disp.mn;
          if (out.ops) out.ops[idx] = disp.ops;
        }
      }
    }
    return out;
  };

  const patchedReadAt = async (addr, len, text, opts) => {
    const res = await backend.readAt(addr, len, text, opts);
    if (!res || !res.found || !(res.bytes instanceof Uint8Array)) return res;
    const patched = overlayVirtualPatches(patches, regionList, addr, res.bytes);
    return patched === res.bytes ? res : { ...res, bytes: patched };
  };

  const patchedReadBytes = typeof backend.readBytes === 'function'
    ? async (addr, len) => {
        const raw = await backend.readBytes(addr, len);
        return raw instanceof Uint8Array ? overlayVirtualPatches(patches, regionList, addr, raw) : raw;
      }
    : null;

  const patchedReadByte = typeof backend.readByte === 'function'
    ? async (addr) => {
        const raw = await backend.readByte(addr);
        if (typeof raw !== 'number') return raw;
        const patched = overlayVirtualPatches(patches, regionList, addr, new Uint8Array([raw]));
        return patched[0];
      }
    : null;

  const patchedDisassembleAt = typeof backend.disassembleAt === 'function'
    ? async (addr, options = {}) => {
        if (typeof backend._disassembleBytes === 'function' && backend.formatId !== 'macho') {
          const architecture = options.architecture || backend.platformInfo?.capability?.architecture || 'arm64';
          const support = typeof backend.probeArchitectures === 'function' ? await backend.probeArchitectures() : null;
          if (support && !support?.support?.[architecture]) return { supported: false, architecture, instructions: [] };
          const requestedLength = Number(Math.min(1024 * 1024, options.length || 4096));
          const read = await patchedReadAt(addr, requestedLength, false, options);
          if (!read?.found) return { supported: true, architecture, instructions: [], found: false };
          const readLength = Number(read.bytes?.length ?? 0);
          const readComplete = readLength >= requestedLength;
          const result = await backend._disassembleBytes(read.bytes, addr, architecture, backend.gen, {
            priority: options.priority,
            signal: options.signal,
            transferredOwnedBytes: false,
          });
          return { supported: true, architecture, found: true, region: read.region ?? null, fileOffset: read.fileOffset ?? null, ...result, requestedLength, readLength, readComplete };
        }
        const decoded = await backend.disassembleAt(addr, options);
        if (!decoded?.found || !Array.isArray(decoded.instructions)) return decoded;
        const instructions = decoded.instructions.map((insn) => {
          if (insn?.address == null) return insn;
          const disp = patchedInstructionDisplay(patches, insn.address);
          if (!disp) return insn;
          return { ...insn, mnemonic: disp.mn, opStr: disp.ops, operands: disp.ops };
        });
        return { ...decoded, instructions };
      }
    : null;

  const wrapper = new Proxy(backend, {
    get(target, prop) {
      if (prop === 'fetchChunk') return patchedFetchChunk;
      if (prop === 'readAt') return patchedReadAt;
      if (prop === 'readBytes' && patchedReadBytes) return patchedReadBytes;
      if (prop === 'readByte' && patchedReadByte) return patchedReadByte;
      if (prop === 'disassembleAt' && patchedDisassembleAt) return patchedDisassembleAt;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  patchedBackendCache.set(backend, { patches, version, size, regions, wrapper });
  return wrapper;
}
