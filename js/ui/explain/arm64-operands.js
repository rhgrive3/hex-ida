// Presentation compatibility adapter: parses Capstone-style operand text for
// beginner UI only. This module is NOT the canonical machine-semantic decoder.
import { isJa, pick } from "../../i18n.js";

const REG_RE = /^(?:([wx])(\d{1,2})|(wzr|xzr)|(wsp|sp)|(lr|fp)|([bhsdq])(\d{1,2})|(v(\d{1,2})(?:\.(\d*[bhsdq]))?))$/i;
const SHIFT_RE = /^(lsl|lsr|asr|ror|msl)(?:\s+#(-?(?:0x[0-9a-f]+|\d+)))?$/i;
const EXT_RE = /^(uxtb|uxth|uxtw|uxtx|sxtb|sxth|sxtw|sxtx)(?:\s+#(-?(?:0x[0-9a-f]+|\d+)))?$/i;
const IMM_RE = /^#(-?)(0x[0-9a-f]+|\d+(?:\.\d+)?)$/i;
const COND_RE = /^(eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al|nv)$/i;
const VEC_ELEM_RE = /^v(\d{1,2})\.([bhsd])\[(\d+)\]$/i;

function splitTop(s) {
  const out = [];
  let depth = 0, cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") { if (depth > 0) depth--; }
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function bigOf(text) {
  try {
    if (/^-0x/i.test(text)) return -BigInt(text.slice(1));
    if (/^0x/i.test(text)) return BigInt(text);
    if (/\./.test(text)) return null;              // 浮動小数点リテラル
    return BigInt(text);
  } catch { return null; }
}

function parseImm(text) {
  const m = IMM_RE.exec(text);
  if (!m) return null;
  const neg = m[1] === "-";
  if (/\./.test(m[2])) {
    const f = parseFloat(m[2]);
    return { k: "imm", text, value: null, float: neg ? -f : f };
  }
  const v = bigOf(m[2]);
  if (v == null) return null;
  return { k: "imm", text, value: neg ? -v : v };
}

function signedMemoryDisplacement(op) {
  if (!op || op.k !== "imm" || op.value == null || !/^#0x[0-9a-f]+$/i.test(op.text)) return op;
  const raw = op.value;
  if (raw < (1n << 63n) || raw > ((1n << 64n) - 1n)) return op;
  return { ...op, value: BigInt.asIntN(64, raw) };
}

function parseReg(text) {
  const m = REG_RE.exec(text);
  if (!m) return null;
  const t = text.toLowerCase();
  if (m[1]) {
    const n = parseInt(m[2], 10);
    // AArch64 general-purpose names are X0..X30 / W0..W30: encoding 31 is
    // SP or ZR, which have their own spellings handled below (#5340).
    if (n > 30) return null;
    return { k: "reg", text: t, cls: "gp", bits: m[1].toLowerCase() === "x" ? 64 : 32, num: n };
  }
  if (m[3]) return { k: "reg", text: t, cls: "zr", bits: t[0] === "x" ? 64 : 32, num: 31 };
  if (m[4]) return { k: "reg", text: t, cls: "sp", bits: t === "sp" ? 64 : 32, num: 31 };
  if (m[5]) return { k: "reg", text: t, cls: "gp", bits: 64, num: t === "lr" ? 30 : 29 };
  if (m[6]) {
    const bits = { b: 8, h: 16, s: 32, d: 64, q: 128 }[m[6].toLowerCase()];
    const n = parseInt(m[7], 10);
    if (n > 31) return null;
    return { k: "reg", text: t, cls: "fp", bits, num: n };
  }
  if (m[8]) {
    const n = parseInt(m[9], 10);
    if (n > 31) return null;
    // AdvSIMD arrangements are a closed set; an arbitrary lane count such as
    // .0b / .99b / .2q names no architected vector shape (#5449).
    const arr = m[10] || null;
    if (arr && !/^(8b|16b|4h|8h|2s|4s|1d|2d)$/i.test(arr)) return null;
    return { k: "reg", text: t, cls: "vec", bits: 128, num: n, arr };
  }
  return null;
}

/** "[x1, #0x10]!" などを 1 つのメモリオペランドにする。 */
function parseMem(text) {
  // A missing closing bracket must not be silently completed (#5348).
  const bang = text.endsWith("!");
  const core = bang ? text.slice(0, -1) : text;
  if (!core.startsWith("[") || !core.endsWith("]")) return null;
  const inner = core.slice(1, -1);
  const parts = splitTop(inner);
  if (!parts.length) return null;
  const base = parseReg(parts[0]);
  if (!base) return null;
  // An A64 address base is a 64-bit general-purpose register or SP: SIMD/FP
  // registers can be transferred data but never form an address (#5342).
  // #9993: WSP is a 32-bit data register, not a 64-bit address base.
  if (!((base.cls === "gp" || base.cls === "sp") && base.bits === 64)) return null;
  const mem = { k: "mem", text, base, index: null, disp: null, addressDisp: null, writebackDisp: null, shift: null, mode: bang ? "pre" : "offset" };
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    const imm = signedMemoryDisplacement(parseImm(p));
    // A second immediate / index register names no valid addressing form:
    // keep the operand rejected instead of rewriting it to another address (#5351).
    if (imm) { if (mem.disp) return null; mem.disp = imm; mem.addressDisp = imm; continue; }
    const reg = parseReg(p);
    if (reg) { if (mem.index) return null; mem.index = reg; continue; }
    const sh = SHIFT_RE.exec(p) || EXT_RE.exec(p);
    if (sh) {
      if (!mem.index || mem.shift) return null;
      const rawAmt = sh[2] != null ? bigOf(sh[2]) : null;
      if (sh[2] != null && (rawAmt == null || rawAmt < 0n || rawAmt > BigInt(Number.MAX_SAFE_INTEGER))) return null;
      mem.shift = { op: sh[1].toLowerCase(), amount: rawAmt != null ? Number(rawAmt) : null };
    }
    // Keep unsupported address modifiers visible to the caller instead of
    // silently presenting the remaining components as a different address
    // (#4872, e.g. SVE's "MUL VL").
    else return null;
  }
  if (mem.mode === "pre" && mem.disp) mem.writebackDisp = mem.disp;
  return mem;
}

function isPostIndexRegister(op) {
  return op?.k === "reg" && op.cls === "gp" && op.bits === 64 &&
    Number.isInteger(op.num) && op.num >= 0 && op.num <= 30;
}

function isStructureRegisterList(op) {
  return op?.k === "list" && op.regs.length >= 1 && op.regs.length <= 4 &&
    op.regs.every((reg) => reg.k === "reg" && reg.cls === "vec");
}

/**
 * Capstone の operand 文字列を配列にする。
 * 直前のオペランドに掛かる shift/extend は、そのオペランドの .shift に畳み込む。
 */
export function parseOperands(str) {
  const out = [];
  if (!str) return out;
  for (const raw of splitTop(str)) {
    if (!raw) continue;
    if (raw[0] === "[") {
      const mem = parseMem(raw);
      out.push(mem || { k: "other", text: raw });
      continue;
    }
    if (raw[0] === "{") {
      const regs = splitTop(raw.replace(/^\{/, "").replace(/\}$/, "")).map((r) => parseReg(r) || { k: "other", text: r });
      out.push({ k: "list", text: raw, regs });
      continue;
    }
    const sh = SHIFT_RE.exec(raw) || EXT_RE.exec(raw);
    if (sh && out.length && !out[out.length - 1].shift) {
      const rawAmt = sh[2] != null ? bigOf(sh[2]) : null;
      if (sh[2] == null || (rawAmt != null && rawAmt >= 0n && rawAmt <= BigInt(Number.MAX_SAFE_INTEGER))) {
        out[out.length - 1].shift = { op: sh[1].toLowerCase(), amount: rawAmt != null ? Number(rawAmt) : null };
        continue;
      }
    }
    const imm = parseImm(raw);
    if (imm) { out.push(imm); continue; }
    const ve = VEC_ELEM_RE.exec(raw);
    if (ve) {
      const num = parseInt(ve[1], 10);
      const size = ve[2].toLowerCase();
      const index = parseInt(ve[3], 10);
      const laneCount = { b: 16, h: 8, s: 4, d: 2 }[size];
      if (num <= 31 && index < laneCount) { out.push({ k: "elem", text: raw, num, size: ve[2], index }); continue; }
    }
    const reg = parseReg(raw);
    if (reg) { out.push(reg); continue; }
    if (COND_RE.test(raw)) { out.push({ k: "cond", text: raw.toLowerCase() }); continue; }
    out.push({ k: "other", text: raw });
  }
  // 後置インデックス: "[x1], #8" は 2 つに割れているので戻す。
  for (let i = 0; i < out.length - 1; i++) {
    const mem = out[i];
    const next = out[i + 1];
    if (mem.k !== "mem" || mem.mode !== "offset" || mem.disp != null ||
        mem.index != null || mem.text.endsWith("!")) continue;
    if (next.k === "imm") {
      // 直後が即値で、かつ元の文字列で "]" のあとにコンマが来ていた場合のみ。
      mem.writebackDisp = signedMemoryDisplacement(next);
      mem.addressDisp = null;
      mem.disp = null;
      mem.mode = "post";
      out.splice(i + 1, 1);
      continue;
    }
    // parseOperands() has no mnemonic. Restrict register post-index folding to
    // the valid AdvSIMD structure-register-list shape so unrelated "mem, reg"
    // forms and malformed brace lists remain fail-closed (#4105).
    if (i > 0 && isStructureRegisterList(out[i - 1]) && isPostIndexRegister(next)) {
      mem.writebackReg = next;
      mem.addressDisp = null;
      mem.disp = null;
      mem.mode = "post";
      out.splice(i + 1, 1);
    }
  }
  return out;
}

export function absHex(v) {
  return (v < 0n ? "-" : "") + (v < 0n ? -v : v).toString(16).toUpperCase();
}

/** 10 進を必ず添える。0x20 → "0x20（10進で 32）" */
export function immText(op) {
  if (!op) return "";
  if (op.float != null) return String(op.float);
  const v = op.value;
  if (v == null) return op.text;
  const dec = v.toString(10);
  if (v > -10n && v < 10n) return dec;
  if (/^#-?0x/i.test(op.text)) {
    const hex = (v < 0n ? "-0x" : "0x") + (v < 0n ? -v : v).toString(16).toUpperCase();
    return isJa() ? hex + "（10進で " + dec + "）" : hex + " (" + dec + ")";
  }
  return dec;
}

/** 擬似コードに埋める短い形。小さい数は 10 進、大きい数は 16 進。 */
export function immShort(op) {
  if (!op) return "";
  if (op.float != null) return String(op.float);
  const v = op.value;
  if (v == null) return op.text.replace(/^#/, "");
  const a = v < 0n ? -v : v;
  if (a >= 0x10000n) return (v < 0n ? "-0x" : "0x") + a.toString(16).toUpperCase();
  return v.toString(10);
}

function shiftExpr(sh) {
  if (!sh || sh.amount == null) return "";
  const n = sh.amount;
  switch (sh.op) {
    case "lsl": return " << " + n;
    case "lsr": return " >> " + n;
    case "asr": return " >>a " + n;
    case "ror": return " ror " + n;
    default: return " << " + n;
  }
}

const EXTEND_OPS = new Set(["uxtb", "uxth", "uxtw", "uxtx", "sxtb", "sxth", "sxtw", "sxtx"]);

function modifiedValueExpr(text, sh) {
  if (!sh) return text;
  if (!EXTEND_OPS.has(sh.op)) return text + shiftExpr(sh);
  const extended = sh.op + "(" + text + ")";
  return sh.amount != null ? extended + " << " + sh.amount : extended;
}

export function memExpr(m) {
  let s = m.base.text;
  if (m.index) {
    const index = modifiedValueExpr(m.index.text, m.shift);
    // A shifted index is evaluated before it is added to the base. Keep that
    // order explicit in the beginner-facing expression (the machine decoder's
    // address semantics are independent of this presentation adapter).
    const needsGrouping = m.shift && m.shift.amount != null;
    s += " + " + (needsGrouping ? "(" + index + ")" : index);
  } else if (m.disp && m.disp.value != null && m.disp.value !== 0n && m.mode !== "post") {
    s += (m.disp.value < 0n ? " - " : " + ") + immShort({ ...m.disp, value: m.disp.value < 0n ? -m.disp.value : m.disp.value });
  }
  return s;
}

/** 擬似コードの中で使う短い表記。 */
export function opShort(op) {
  if (!op) return "";
  switch (op.k) {
    case "reg": return modifiedValueExpr(op.text, op.shift);
    case "imm": return immShort(op) + (op.shift ? shiftExpr(op.shift) : "");
    case "mem": return "[" + memExpr(op) + "]";
    case "cond": return op.text;
    case "list": return op.text;
    default: return op.text;
  }
}

const CONDS = {
  eq: { ja: "等しいとき", en: "equal", expr: "==" },
  ne: { ja: "等しくないとき", en: "not equal", expr: "!=" },
  cs: { ja: "符号なしで「以上」のとき", en: "unsigned ≥", expr: ">=u" },
  hs: { ja: "符号なしで「以上」のとき", en: "unsigned ≥", expr: ">=u" },
  cc: { ja: "符号なしで「より小さい」とき", en: "unsigned <", expr: "<u" },
  lo: { ja: "符号なしで「より小さい」とき", en: "unsigned <", expr: "<u" },
  mi: { ja: "結果がマイナスのとき", en: "negative", expr: "< 0" },
  pl: { ja: "結果が 0 以上のとき", en: "zero or positive", expr: ">= 0" },
  vs: { ja: "桁があふれたとき", en: "overflow", expr: "overflow" },
  vc: { ja: "桁があふれなかったとき", en: "no overflow", expr: "no overflow" },
  hi: { ja: "符号なしで「より大きい」とき", en: "unsigned >", expr: ">u" },
  ls: { ja: "符号なしで「以下」のとき", en: "unsigned ≤", expr: "<=u" },
  ge: { ja: "符号ありで「以上」のとき", en: "signed ≥", expr: ">=" },
  lt: { ja: "符号ありで「より小さい」とき", en: "signed <", expr: "<" },
  gt: { ja: "符号ありで「より大きい」とき", en: "signed >", expr: ">" },
  le: { ja: "符号ありで「以下」のとき", en: "signed ≤", expr: "<=" },
  al: { ja: "いつでも", en: "always", expr: "always" },
  nv: { ja: "いつでも", en: "always", expr: "always" },
};

export function condInfo(name) {
  const key = typeof name === "string" ? name.toLowerCase() : "";
  const c = Object.hasOwn(CONDS, key) ? CONDS[key] : null;
  if (!c) return null;
  return { ja: c.ja, en: c.en, expr: c.expr, text: pick(c.ja, c.en) };
}

/**
 * 初心者向けオペランド説明。
 * C やアセンブリの前提知識なしで読める平易な日本語（summary）を先頭に出し、
 * 生のレジスタ名や 16 進表記は副次情報（technical）に分離する。
 */
export function describeOperandPlain(op) {
  if (!op) return { kind: "other", summary: pick("不明な値", "unknown value"), technical: "" };
  switch (op.k) {
    case "reg": {
      if (op.cls === "sp") {
        return { kind: "reg", summary: pick("一時作業エリアの位置", "local work area pointer"), technical: op.text };
      }
      if (op.cls === "zr") {
        return { kind: "reg", summary: pick("常に 0（ゼロ）", "always 0"), technical: op.text };
      }
      if (op.cls === "gp") {
        if (op.num === 0) {
          return { kind: "reg", summary: pick("1 番目の入力データ（戻り値にも使用）", "1st input (also return value)"), technical: op.text };
        }
        if (op.num >= 1 && op.num <= 7) {
          return { kind: "reg", summary: pick((op.num + 1) + "番目の入力データ", "input #" + (op.num + 1)), technical: op.text };
        }
        if (op.num >= 19 && op.num <= 28) {
          return { kind: "reg", summary: pick("処理中に保持している値", "value kept across steps"), technical: op.text };
        }
        if (op.num === 29) {
          return { kind: "reg", summary: pick("一時変数の基準位置", "local variable base"), technical: op.text };
        }
        if (op.num === 30) {
          return { kind: "reg", summary: pick("呼び出し元への戻り先", "return address to caller"), technical: op.text };
        }
        return { kind: "reg", summary: pick("一時的な計算用の値", "temporary value"), technical: op.text };
      }
      if (op.cls === "fp") {
        if (op.num <= 7) {
          return { kind: "reg", summary: pick((op.num + 1) + "番目の小数データ", "decimal input #" + (op.num + 1)), technical: op.text };
        }
        if (op.num >= 8 && op.num <= 15) {
          return { kind: "reg", summary: pick("処理中に保持している小数値", "carried decimal value"), technical: op.text };
        }
        return { kind: "reg", summary: pick("一時的な小数値", "temporary decimal value"), technical: op.text };
      }
      return { kind: "reg", summary: pick("複数の数値をまとめたデータ", "packed multi-value data"), technical: op.text };
    }
    case "imm": {
      if (op.float != null) {
        return { kind: "imm", summary: pick("固定の小数 " + op.float, "fixed decimal " + op.float), technical: op.text };
      }
      const dec = op.value != null ? op.value.toString(10) : op.text.replace(/^#/, "");
      return { kind: "imm", summary: pick("固定の数値 " + dec, "fixed number " + dec), technical: op.text };
    }
    case "mem": {
      const base = op.base;
      const technical = "[" + memExpr(op) + "]";
      if (base && (base.cls === "sp" || (base.cls === "gp" && base.num === 29))) {
        return { kind: "mem", summary: pick("この関数の中の一時変数", "a temporary variable in this function"), technical };
      }
      if (base && base.cls === "gp" && base.num === 0) {
        if (op.disp && op.disp.value != null && op.disp.value !== 0n) {
          if (op.disp.value < 0n) {
            const absDec = (-op.disp.value).toString(10);
            return {
              kind: "mem",
              summary: pick("このオブジェクトの手前 " + absDec + " バイトの位置（-" + absDec + " バイト）", "memory " + absDec + " bytes before this object (byte -" + absDec + ")"),
              technical,
            };
          }
          const absDec = op.disp.value.toString(10);
          return {
            kind: "mem",
            summary: pick("このオブジェクトの属性（先頭から " + absDec + " バイト目）", "a property of this object (byte " + absDec + ")"),
            technical,
          };
        }
        return { kind: "mem", summary: pick("このオブジェクトのデータ", "data of this object"), technical };
      }
      if (base && base.cls === "gp" && base.num >= 1 && base.num <= 7) {
        return {
          kind: "mem",
          summary: pick((base.num + 1) + "番目の入力データの属性", "a property of input #" + (base.num + 1)),
          technical,
        };
      }
      return { kind: "mem", summary: pick("メモリ上のデータ", "data in memory"), technical };
    }
    case "cond": {
      const info = condInfo(op.text);
      return { kind: "cond", summary: info ? info.text : op.text, technical: op.text };
    }
    case "elem":
      return {
        kind: "elem",
        summary: pick("まとめデータの " + (op.index + 1) + " 番目の要素", "element #" + (op.index + 1) + " of packed data"),
        technical: op.text,
      };
    case "list":
      return {
        kind: "list",
        summary: pick((op.regs ? op.regs.length : 0) + " 個のまとめデータ", (op.regs ? op.regs.length : 0) + " packed data items"),
        technical: op.text,
      };
    default:
      return { kind: op.k || "other", summary: pick("その他の指定", "other operand"), technical: op.text || "" };
  }
}

/** Capstone 形式のオペランド文字列を、初心者向けの平易な説明配列に変換する。 */
export function explainOperandsForBeginner(operandStr) {
  return parseOperands(operandStr).map(describeOperandPlain);
}

// Shared by the synchronous instruction editor and its plain-language explanation.
// No operand truncation: only ISA-representable immediates are accepted.
export function moviImmediate(d, imm) {
  const arr = d?.cls === 'vec' ? d.arr : d?.cls === 'fp' && d.bits === 64 ? 'd' : null;
  if (!arr || d.shift || imm?.k !== 'imm' || typeof imm.value !== 'bigint') return null;
  const v = imm.value, sh = imm.shift;
  const q = ['16b', '8h', '4s', '2d'].includes(arr) ? 1 : 0;
  if (arr === 'd' || arr === '2d') {
    if (sh || v < -(1n << 63n) || v >= 1n << 64n) return null;
    const value = BigInt.asUintN(64, v);
    let imm8 = 0;
    for (let i = 0; i < 8; i++) {
      const byte = Number((value >> BigInt(8 * i)) & 255n);
      if (byte !== 0 && byte !== 255) return null;
      if (byte) imm8 |= 1 << i;
    }
    return { q, op: 1, cmode: 14, imm8, value };
  }
  if (v < 0n || v > 255n || (sh && !['lsl', 'msl'].includes(sh.op))) return null;
  const amount = sh ? sh.amount : 0, msl = sh?.op === 'msl';
  let cmode;
  if (arr === '8b' || arr === '16b') {
    if (sh) return null;
    cmode = 14;
  } else if (arr === '4h' || arr === '8h') {
    if (msl || ![0,8].includes(amount)) return null;
    cmode = 8 + amount / 4;
  } else if (arr === '2s' || arr === '4s') {
    if (!(msl ? [8,16] : [0,8,16,24]).includes(amount)) return null;
    cmode = msl ? 11 + amount / 8 : amount / 4;
  } else return null;
  const bits = BigInt(amount);
  return { q, op: 0, cmode, imm8: Number(v), value: (v << bits) | (msl ? (1n << bits) - 1n : 0n) };
}
