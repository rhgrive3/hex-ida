/*
 * 型（データの種類）。
 *
 * バイナリの中では、どのバイトも同じ「ただの数」です。0x41 が文字の 'A' なのか、
 * 数の 65 なのか、他の場所を指す矢印なのかは書いてありません。
 * それでも命令の使い方から、かなりの確度で決められます:
 *
 *   ldrb w0, [x1]      … 1 バイトだけ読んでいる  → 8 ビットの値
 *   ldrsw x0, [x1]     … 4 バイトを符号つきで    → int32
 *   ldr  x0, [x1]      … 8 バイト                → 64 ビット、たいていポインタ
 *   その x0 を [x0, #8] のベースに使った → やはりポインタ
 *   fmov / fadd で触った                 → 小数
 *
 * ここは「そう決めた根拠」も一緒に返します。断定できないものは 'unknown'。
 *
 * 構造体（struct）も扱います。IDA でいう Structures ウィンドウで、
 *   1. 命令の使い方から自動で組み立てる  → recoverStruct()
 *   2. 自分で作って名前を付ける          → TypeStore
 * の両方ができます。
 */

import { normalizeExternalSymbol } from './decompiler/call-prototypes.js';

/* ── 基本の型 ───────────────────────────────────────────── */

export const BASIC_TYPES = [
  { name: 'int8',    size: 1, signed: true,  ja: '1 バイトの整数（符号あり）' },
  { name: 'uint8',   size: 1, signed: false, ja: '1 バイトの整数（0〜255）' },
  { name: 'int16',   size: 2, signed: true,  ja: '2 バイトの整数' },
  { name: 'uint16',  size: 2, signed: false, ja: '2 バイトの整数（正のみ）' },
  { name: 'int32',   size: 4, signed: true,  ja: '4 バイト整数（通常の int）' },
  { name: 'uint32',  size: 4, signed: false, ja: '4 バイトの整数（正のみ）' },
  { name: 'int64',   size: 8, signed: true,  ja: '8 バイトの整数（long）' },
  { name: 'uint64',  size: 8, signed: false, ja: '8 バイトの整数（正のみ）' },
  { name: 'float',   size: 4, float: true,   ja: '4 バイトの小数' },
  { name: 'double',  size: 8, float: true,   ja: '8 バイトの小数' },
  { name: 'vector128', size: 16, vector: true, ja: '16 バイトの SIMD / ベクトル値' },
  { name: 'bool',    size: 1, ja: '真偽（0 か 1）' },
  { name: 'char *',  size: 8, pointer: true, ja: '文字列の先頭を指す矢印' },
  { name: 'void *',  size: 8, pointer: true, ja: '何かを指す矢印' },
  { name: 'id',      size: 8, pointer: true, ja: 'Objective-C のオブジェクト' },
  { name: 'SEL',     size: 8, pointer: true, ja: 'Objective-C のメソッド名' },
];

const BY_NAME = new Map(BASIC_TYPES.map((t) => [t.name, t]));

/** 型の名前 → 大きさ（バイト）。分からなければ 8（ポインタ相当）。 */
const STANDARD_C_TYPE_SIZES = Object.freeze({
  uint8_t: 1, int8_t: 1, uint16_t: 2, int16_t: 2,
  uint32_t: 4, int32_t: 4, uint64_t: 8, int64_t: 8,
  size_t: 8, ssize_t: 8, intptr_t: 8, uintptr_t: 8, ptrdiff_t: 8,
  char: 1, 'signed char': 1, 'unsigned char': 1,
  // #9993 batch 8: signed short is a 2-byte type, not the unknown-type fallback.
  short: 2, 'signed short': 2, 'unsigned short': 2, 'short int': 2, 'signed short int': 2, 'unsigned short int': 2,
  int: 4, 'unsigned int': 4, 'signed int': 4,
  long: 8, 'unsigned long': 8, 'long int': 8, 'unsigned long int': 8,
  'long long': 8, 'unsigned long long': 8,
  float: 4, double: 8, bool: 1, _Bool: 1,
});

export function sizeOfType(name) {
  if (typeof name !== 'string') return 8;
  const trimmed = name.trim().replace(/^const\s+/, '').trim();
  const t = BY_NAME.get(trimmed);
  if (t) return t.size;
  const clean = typeof name === 'string' ? name.trim().replace(/^(?:const|volatile)\s+/, '') : '';
  if (Object.hasOwn(STANDARD_C_TYPE_SIZES, clean)) return STANDARD_C_TYPE_SIZES[clean];
  if (/\*$/.test(clean)) return 8;
  return 8;
}

/** 型の名前を日本語で言い換える。 */
export function typeJa(name) {
  const t = BY_NAME.get(name);
  if (t) return t.ja;
  if (/\*$/.test(name || '')) return (name.replace(/\s*\*$/, '')) + ' を指す矢印';
  return name || '不明';
}

/** 読み書きの幅と符号から、いちばん素直な型を選ぶ。 */
export function typeFromAccess(bytes, { signed = false, float = false, vector = false, pointer = false } = {}) {
  if (pointer) return 'void *';
  if (vector || (float && bytes === 16)) return 'vector128';
  if (float) return bytes === 4 ? 'float' : 'double';
  const n = bytes || 8;
  if (n === 1) return signed ? 'int8' : 'uint8';
  if (n === 2) return signed ? 'int16' : 'uint16';
  if (n === 4) return signed ? 'int32' : 'uint32';
  return signed ? 'int64' : 'uint64';
}

/** ニーモニックから読み書きの幅・符号・小数かどうかを読み取る。 */
export function accessShape(mnemonic) {
  const b = (mnemonic || '').toLowerCase();
  if (/^(ldrsb|ldursb)/.test(b)) return { bytes: 1, signed: true };
  if (/^(ldrsh|ldursh)/.test(b)) return { bytes: 2, signed: true };
  if (/^(ldrsw|ldursw)/.test(b)) return { bytes: 4, signed: true };
  if (/^(ldrb|strb|ldurb|sturb)/.test(b)) return { bytes: 1, signed: false };
  if (/^(ldrh|strh|ldurh|sturh)/.test(b)) return { bytes: 2, signed: false };
  if (!/^(ldr|str|ldur|stur|ldp|stp|ldnp|stnp)/.test(b)) return null;
  return { bytes: 0, signed: false };   // 幅はレジスタ名（w/x/s/d）を見て決める
}

/** レジスタ名から幅を決める。w0 → 4、x0 → 8、s0 → 4(小数)、d0 → 8(小数)。
 *  Register presentation text is producer-owned untrusted data: only a
 *  primitive string may be interpreted as register evidence (#5660). */
export function widthOfRegisterName(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim().toLowerCase();
  if (/^w\d+$|^wzr$/.test(s)) return { bytes: 4 };
  if (/^x\d+$|^xzr$|^sp$/.test(s)) return { bytes: 8 };
  if (/^b\d+$/.test(s)) return { bytes: 1 };
  if (/^h\d+$/.test(s)) return { bytes: 2 };
  if (/^s\d+$/.test(s)) return { bytes: 4, float: true };
  if (/^d\d+$/.test(s)) return { bytes: 8, float: true };
  if (/^q\d+$|^v\d+(?:\.[0-9]+[bhsd])?$/.test(s)) return { bytes: 16, vector: true };
  return null;
}

// REG-FMOV-PACKED-BITS (arm64-scalar-entry-bits.test.mjs). FMOV W0,S1
// after LDR Q1,[X0] reads the low word, even when it encodes a NaN.
// Only the equal-width GP/S and GP/D transfers have this representation.
// Check the exact word too when the model includes one (D[1] is different).
export function arm64FmovTransfer(insn) {
  if (insn.data || insn.parseError || insn.unknownMnemonic) return null;
  if (insn.mnemonic !== 'fmov' || !Array.isArray(insn.ops) || insn.ops.length !== 2) return null;
  const [dst, src] = insn.ops;
  const toGp = dst?.cls === 'gp';
  const gp = toGp ? dst : src, fp = toGp ? src : dst;
  if (gp?.k !== 'reg' || gp.cls !== 'gp' || fp?.k !== 'reg' || fp.cls !== 'fp' ||
      !Number.isInteger(gp.num) || gp.num < 0 || gp.num > 30 ||
      !Number.isInteger(fp.num) || fp.num < 0 || fp.num > 31 ||
      (gp.bits !== 32 && gp.bits !== 64) || gp.bits !== fp.bits) return null;
  const wide = gp.bits === 64;
  if (gp.text !== (wide ? 'x' : 'w') + gp.num || fp.text !== (wide ? 'd' : 's') + fp.num) return null;
  const word = (wide ? 0x9e660000 : 0x1e260000) + (toGp ? 0 : 0x10000) + src.num * 32 + dst.num;
  if (insn.word != null && insn.word !== word) return null;
  const x = 'x' + gp.num, v = 'v' + fp.num;
  if (!Array.isArray(insn.reads) || !Array.isArray(insn.writes) ||
      insn.reads.length !== 1 || insn.reads[0] !== (toGp ? v : x) ||
      insn.writes.length !== 1 || insn.writes[0] !== (toGp ? x : v)) return null;
  return { toGp, x, v, bits: gp.bits };
}

/* ── 型の推定 ───────────────────────────────────────────── */

/*
 * 1 か所の使われ方 = 1 つの証拠。集めてから多数決する。
 * 「8 バイトで読んで、それをベースにまた読んでいる」が揃えば、
 * 単なる 64 ビット整数ではなくポインタだと言い切れる。
 */
function newEvidence() { return { bytes: new Map(), signed: 0, unsigned: 0, float: 0, vector: 0, pointer: 0, text: 0, objc: 0, notes: [] }; }

function noteSize(evi, bytes) {
  if (!bytes) return;
  evi.bytes.set(bytes, (evi.bytes.get(bytes) || 0) + 1);
}

function decide(evi) {
  let bytes = 0, best = 0;
  for (const [b, n] of evi.bytes) if (n > best) { best = n; bytes = b; }
  if (evi.text >= 1) return { type: 'char *', conf: 0.9 };
  if (evi.objc >= 1) return { type: 'id', conf: 0.85 };
  if (evi.pointer >= 1) return { type: 'void *', conf: bytes === 8 ? 0.8 : 0.6 };
  if (evi.vector >= 1) return { type: 'vector128', conf: bytes === 16 ? 0.88 : 0.7 };
  if (evi.float >= 1) return { type: bytes === 4 ? 'float' : 'double', conf: 0.8 };
  if (!bytes) return { type: 'unknown', conf: 0.2 };
  return { type: typeFromAccess(bytes, { signed: evi.signed > evi.unsigned }), conf: 0.65 };
}

// REG-10194-FRAME (issue-5660-types-legacy-register-text-strict):
// STP FP,LR,[SP,#-16]! and LDP FP,LR,[SP],#16 reference the same
// frame record. Exclude only these accesses, never the whole SP slot.
function frameRecordAccesses(insns) {
  const records = new Set();
  const saved = new Map();
  // Only consider the contiguous register-save sequence at entry. A
  // matching pair later in the body can be an ordinary local array.
  const preserved = reg => typeof reg === 'string' && /^x(?:19|2[0-8])$/.test(reg);
  let frameSize = 0n;
  let prologue = true;
  for (const insn of insns) {
    const m = insn.memory;
    const first = insn.ops?.[0]?.text, second = insn.ops?.[1]?.text;
    const pair = m?.stack && m.base === 'sp' && m.size === 16 && !m.indexed &&
      typeof m.disp === 'bigint' && ((first === 'x29' && second === 'x30') ||
        (preserved(first) && preserved(second) && first !== second));
    if (prologue && pair && insn.mnemonic === 'stp') {
      if (m.mode === 'pre' && m.disp === m.writebackDisp && m.disp <= -16n && m.disp % 16n === 0n) {
        saved.clear();
        frameSize = -m.disp;
        saved.set(0n, insn);
        continue;
      }
      if (m.mode === 'offset' && m.disp >= 0n && m.disp + 16n <= frameSize) {
        saved.set(m.disp, insn);
        continue;
      }
    }
    if (prologue && !saved.size) {
      if (['bti','paciasp','pacibsp','nop'].includes(insn.mnemonic)) continue;
      const allocation = insn.ops?.[2]?.value;
      if (insn.mnemonic === 'sub' && first === 'sp' && second === 'sp' &&
          typeof allocation === 'bigint' && allocation > 0n && allocation % 16n === 0n) {
        frameSize = allocation;
        continue;
      }
    }
    prologue = false;
    const store = pair && insn.mnemonic === 'ldp' && saved.get(m.disp);
    if (store && store.ops[0].text === first && store.ops[1].text === second &&
        ((store.memory.mode === 'pre' && m.mode === 'post' && m.writebackDisp === -store.memory.disp) ||
         (store.memory.mode === 'offset' && m.mode === 'offset'))) {
      records.add(store);
      records.add(insn);
      saved.delete(m.disp);
    }
    if (insn.writes?.includes('sp') || insn.isReturn) saved.clear();
  }
  return records;
}

/**
 * 関数 1 つぶんの型推定。
 *
 * @param {{argRegs?: Array<number>, calls?: Array<{name?: string, row?: number}>, facts?: any, instructions?: Array<any>}} model  blocks.js の Semantic Model
 * @returns {{args:Array, locals:Array, ret:{type:string,conf:number,why:Array,source?:string}}}
 *   args   [{reg:'x0', index:0, type, conf, why:[]}]
 *   locals [{slot:'sp+16', offset, type, conf, why:[]}]
 *   ret    {type, conf, why:[]}
 */
export function inferTypes(model) {
  const args = new Map();     // 'x0' -> evidence
  const locals = new Map();   // 'sp+16' -> evidence
  const retEvi = newEvidence();
  const insns = model && model.instructions ? model.instructions : [];

  const argEvi = (reg) => {
    if (!args.has(reg)) args.set(reg, newEvidence());
    return args.get(reg);
  };
  const localEvi = (slot) => {
    if (!locals.has(slot)) locals.set(slot, newEvidence());
    return locals.get(slot);
  };
  const argRegs = new Set((model && model.argRegs ? model.argRegs : []).map((n) => 'x' + n));

  // 引数レジスタの「同じ値のまま移された先」を追う（x0 → x19 が典型）
  const alias = new Map();          // reg -> 引数の reg
  for (const r of argRegs) alias.set(r, r);
  const gprView = (value) => {
    const text = typeof value === 'string' ? value : (value && typeof value.text === 'string' ? value.text : null);
    if (typeof text !== 'string') return null;
    const m = /^([wx])(\d+)$/.exec(text.toLowerCase());
    return m ? { reg: 'x' + Number(m[2]), bits: m[1] === 'x' ? 64 : 32 } : null;
  };
  const canonicalGpr = (value) => gprView(value)?.reg || null;

  const frameRecords = frameRecordAccesses(insns);
  for (const insn of insns) {
    const base = (insn.mnemonic || '').toLowerCase();
    const ops = Array.isArray(insn.ops) ? insn.ops : [];
    const reads = Array.isArray(insn.reads) ? insn.reads : [];
    const writes = Array.isArray(insn.writes) ? insn.writes : [];
    let copyDest = null, copyOwner = null;

    /* Proven full-width GP-register MOV is the only operation that preserves entry identity. */
    if (base === 'mov' && ops.length >= 2 &&
        ops[0] && ops[0].k === 'reg' && ops[1] && ops[1].k === 'reg') {
      const dst = gprView(ops[0]);
      const src = gprView(ops[1]);
      copyDest = dst?.reg || null;
      copyOwner = dst?.bits === 64 && src?.bits === 64 ? (alias.get(src.reg) || null) : null;
    }

    const finishAliases = () => {
      for (const written of insn.writes || []) {
        const reg = canonicalGpr(written);
        if (reg) alias.delete(reg);
      }
      if (insn.isCall) {
        // AAPCS64: x0-x18 are caller-saved. x0 in particular becomes a return
        // value and must never retain the entry-argument identity.
        for (let i = 0; i <= 18; i++) alias.delete('x' + i);
      }
      if (copyDest) {
        if (copyOwner) alias.set(copyDest, copyOwner);
        else alias.delete(copyDest);
      }
    };

    /* メモリの読み書き。幅と符号がここで分かる */
    if (insn.memory && !frameRecords.has(insn)) {
      const m = insn.memory;
      const shape = accessShape(base) || {};
      const wide = ops[0] && ops[0].k === 'reg' ? widthOfRegisterName(ops[0].text) : null;
      const bytes = shape.bytes || m.size || (wide ? wide.bytes : 0);

      if (m.stack && m.disp != null) {
        const slot = m.base + (m.disp < 0n ? '-' : '+') + (m.disp < 0n ? -m.disp : m.disp).toString();
        const e = localEvi(slot);
        noteSize(e, bytes);
        if (shape.signed) e.signed++; else e.unsigned++;
        if (wide && wide.vector) e.vector++;
        else if (wide && wide.float) e.float++;
        e.notes.push({ row: insn.row, why: (m.kind === 'load' ? '読み出し' : '書き込み') + ' ' + bytes + ' バイト' });
      } else if (m.base) {
        // ベースに使われている = そのレジスタはポインタ
        const owner = alias.get(m.base);
        if (owner) {
          const e = argEvi(owner);
          e.pointer++;
          e.notes.push({ row: insn.row, why: '[' + m.base + ', …] のベースに使っている → 何かを指している' });
        }
      }
      // 読んだ先のレジスタは、幅だけ分かる
      if (m.kind === 'load' && writes.length) {
        const owner = alias.get(writes[0]);
        if (owner) {
          const e = argEvi(owner);
          noteSize(e, bytes);
        }
      }
      finishAliases();
      continue;
    }

    /* 小数の命令に出てきたら小数 */
    // REG-FMOV-PACKED-BITS: FMOV D1,X0 reads an integer argument.
    // Inferring double loses low bits of 0x7ff0000000000001 before STR Q1.
    // Regression: arm64-scalar-entry-bits.test.mjs.
    const move = arm64FmovTransfer(insn);
    if (move && !move.toGp) {
      const owner = alias.get(move.x);
      // Keep the full X argument. A W read narrows at the FMOV and
      // does not rule out other uses of the upper word.
      if (owner) noteSize(argEvi(owner), 8);
    } else if (/^f/.test(base) || insn.category === 'float') {
      for (const r of reads) {
        const owner = alias.get(r);
        if (owner) argEvi(owner).float++;
      }
    }

    /* 呼び出しの引数。よく知られた API なら型はそこから来る */
    if (insn.isCall || insn.isTailCall || insn.tailCall) {
      const name = insn.callTarget != null && model.calls
        ? (model.calls.find((c) => c.row === insn.row) || {}).name : null;
      // free consumes a pointer. Attribute that evidence only to a proven
      // full-width entry argument, never to a clobbered or computed value.
      if (normalizeExternalSymbol(name) === 'free') {
        const owner = alias.get('x0');
        if (owner) {
          const e = argEvi(owner);
          e.pointer++;
          noteSize(e, 8);
          e.notes.push({ row: insn.row, why: 'free: pointer argument' });
        }
      }
      if (name && /objc_msgSend/.test(name)) {
        const owner = alias.get('x0');
        if (owner) {
          const e = argEvi(owner);
          e.objc++;
          e.notes.push({ row: insn.row, why: 'objc_msgSend の第 1 引数 → Objective-C のオブジェクト' });
        }
      }
      if (name && /(?:^|_)(?:str(?:len|cmp|cpy|cat)|printf|puts|NSLog)(?:\b|$)/.test(name)) {
        const owner = alias.get('x0');
        if (owner) {
          const e = argEvi(owner);
          e.text++;
          e.notes.push({ row: insn.row, why: name + ' に渡している → 文字列' });
        }
      }
    }

    finishAliases();
  }

  /* 戻り値: 最後に x0 / w0 / s0 / d0 / v0 に何を入れて帰るか */
  for (let i = insns.length - 1; i >= 0; i--) {
    const insn = insns[i];
    const ops = Array.isArray(insn.ops) ? insn.ops : [];
    const writes = Array.isArray(insn.writes) ? insn.writes : [];
    const writesGpRet = writes.includes('x0');
    const writesFpRet = writes.includes('v0') || writes.includes('d0') || writes.includes('s0');
    if (!writesGpRet && !writesFpRet) continue;
    const base = (insn.mnemonic || '').toLowerCase();
    // FMOV into W0/X0 is a bit transfer into the integer return bank.
    if (base === 'fmov' && writesGpRet && !writesFpRet && ops[0]?.cls === 'gp') {
      noteSize(retEvi, ops[0].bits === 32 ? 4 : 8);
      retEvi.unsigned++;
    }
    else if (/^f/.test(base) && !/^fcvt(?:[mpznas][su]|zs|zu)/.test(base)) {
      retEvi.float++;
      const w = ops[0] && ops[0].text ? widthOfRegisterName(ops[0].text) : null;
      noteSize(retEvi, w ? w.bytes : 8);
    }
    else if (/^fcvt(?:[mpzna]s|zs)$/.test(base)) { retEvi.signed++; const w = ops[0] && ops[0].text ? widthOfRegisterName(ops[0].text) : null; noteSize(retEvi, w ? w.bytes : 4); }
    else if (/^fcvt(?:[mpzna]u|zu)$/.test(base)) { retEvi.unsigned++; const w = ops[0] && ops[0].text ? widthOfRegisterName(ops[0].text) : null; noteSize(retEvi, w ? w.bytes : 4); }
    else if (insn.memory) noteSize(retEvi, insn.memory.size || 8);
    else if (ops[0] && ops[0].text) {
      const w = widthOfRegisterName(ops[0].text);
      if (w) {
        noteSize(retEvi, w.bytes);
        if (w.vector) retEvi.vector++;
        else if (w.float) retEvi.float++;
      }
    } else noteSize(retEvi, 8);
    if (insn.isCall) {
      const callName = insn.callTarget != null && model.calls
        ? (model.calls.find((c) => c.row === insn.row) || {}).name : null;
      if (callName && /(?:^|_)(?:malloc|calloc|realloc|strdup|strndup|fopen|mmap|objc_msgSend)(?:\b|$)/.test(callName)) {
        retEvi.pointer++;
      }
    }
    retEvi.notes.push({ row: insn.row, why: '帰る直前に x0 を作っている行' });
    break;
  }

  const outArgs = [];
  for (const [reg, e] of args) {
    if (!argRegs.has(reg)) continue;
    const d = decide(e);
    outArgs.push({ reg, index: Number(reg.slice(1)), type: d.type, conf: d.conf, why: e.notes.slice(0, 4) });
  }
  for (const n of (model && model.argRegs ? model.argRegs : [])) {
    if (!outArgs.some((a) => a.index === n)) {
      outArgs.push({ reg: 'x' + n, index: n, type: 'unknown', conf: 0.2, why: [] });
    }
  }
  outArgs.sort((a, b) => a.index - b.index);

  const outLocals = [];
  for (const [slot, e] of locals) {
    const d = decide(e);
    const m = /([-+])(\d+)$/.exec(slot);
    outLocals.push({
      slot,
      offset: m ? (m[1] === '-' ? -Number(m[2]) : Number(m[2])) : 0,
      type: d.type, conf: d.conf, why: e.notes.slice(0, 4),
    });
  }
  outLocals.sort((a, b) => a.offset - b.offset);

  const retDecided = decide(retEvi);
  const hasRet = (model && model.facts ? model.facts.setsReturnValue : false) || retEvi.notes.length > 0;
  return {
    args: outArgs,
    locals: outLocals,
    ret: hasRet ? { type: retDecided.type, conf: retDecided.conf, why: retEvi.notes }
                : { type: 'void', conf: 0.6, why: [{ why: '帰る前に x0 を作っていない' }] },
  };
}

/**
 * 関数のシグネチャ（C 風の 1 行）。
 *   int64 sub_100A3C0(void *a1, int32 a2)
 */
export function signatureOf(name, types, notes, funcAddr) {
  const rt = (notes && notes.typeOf(funcAddr, 'ret')) || (types.ret ? types.ret.type : 'void');
  const byIdx = new Map();
  let maxIdx = -1;
  for (const a of types.args) {
    byIdx.set(a.index, a);
    if (a.index > maxIdx) maxIdx = a.index;
  }
  const args = [];
  for (let i = 0; i <= maxIdx; i++) {
    const a = byIdx.get(i);
    const t = (notes && notes.typeOf(funcAddr, 'a' + i)) || (!a || a.type === 'unknown' ? 'int64' : a.type);
    const n = (notes && notes.varName(funcAddr, 'a' + i)) || ('a' + (i + 1));
    args.push(t + ' ' + n);
  }
  return (rt === 'unknown' ? 'int64' : rt) + ' ' + (name || 'sub') + '(' + (args.length ? args.join(', ') : 'void') + ')';
}

/* ── 構造体 ─────────────────────────────────────────────── */

// REG-STRUCT-PCREL (review-923-shard-02): exact address values are
// intentionally lost at joins and after a second ADD. For this manual
// inspector only, retain a possible PC origin, never a guessed address.
// Reuse the model's decoded reads/writes and CFG. Each GP register can
// enter each block once, including on back edges.
function possiblePageAccesses(model) {
  const excluded = new Set();
  const blocks = model?.basicBlocks;
  if (!blocks?.length || !model.blockSuccessors) return excluded;
  const byRow = new Map(model.instructions.map(i => [i.row, i]));
  const incoming = blocks.map(() => new Set());
  const pending = new Set([0]);
  const reached = new Set([0]);
  for (const index of pending) {
    pending.delete(index);
    const regs = new Set(incoming[index]);
    for (const row of blocks[index].rows) {
      const insn = byRow.get(row);
      if (!insn) continue;
      const m = insn.memory;
      if (m && regs.has(m.base)) excluded.add(insn);
      if (insn.isCall) {
        for (let n = 0; n <= 18; n++) regs.delete('x' + n);
      }
      const address = !m && !insn.isCall && (
        /^(?:adr|adrp)$/i.test(insn.mnemonic) || insn.reads.some(r => regs.has(r)));
      for (const w of insn.writes) {
        // A pointer loaded from a slot has a new origin. Writeback preserves the base.
        if (address && w.startsWith('x')) regs.add(w);
        else if (!m || w !== m.base || m.writebackDisp == null) regs.delete(w);
      }
    }
    for (const next of model.blockSuccessors[index] || []) {
      if (!incoming[next]) continue;
      if (!reached.has(next)) { reached.add(next); pending.add(next); }
      for (const r of regs) if (!incoming[next].has(r)) {
        incoming[next].add(r);
        pending.add(next);
      }
    }
  }
  return excluded;
}

/**
 * 命令の使い方から構造体を組み立てる。
 *
 * ある関数の中で `x19` が [x19, #0x10] / [x19, #0x18] のように使われていたら、
 * x19 は「0x10 と 0x18 に何かが入っている箱」を指しています。
 * それを 1 つの型としてまとめたものが struct です。
 *
 * @param {object} model
 * @param {string} reg  たどりたいレジスタ（例 'x19'）。省略時はいちばん使われているもの。
 */
export function recoverStruct(model, reg) {
  // REG-STRUCT-PCREL: filter individual accesses before both ranking and
  // layout. A later mov x8,x0 can reuse the same register for an argument.
  // Regression: tests/review-923-shard-02.test.mjs.
  const excluded = possiblePageAccesses(model);
  const insns = (model?.instructions || []).filter(i => i.memory && !i.memory.stack && !excluded.has(i) &&
    !i.memory.pcRelativeBase && i.memory.base && i.memory.disp != null);
  const counts = new Map();
  for (const insn of insns) {
    counts.set(insn.memory.base, (counts.get(insn.memory.base) || 0) + 1);
  }
  let target = reg;
  if (!target) {
    let best = 0;
    for (const [r, n] of counts) if (n > best) { best = n; target = r; }
  }
  if (!target) return null;

  const members = new Map();
  for (const insn of insns) {
    const m = insn.memory;
    if (m.base !== target) continue;
    const off = Number(m.disp);
    const size = m.size || 8;
    const cur = members.get(off);
    const shape = accessShape((insn.mnemonic || '').toLowerCase()) || {};
    const entry = cur || { offset: off, size, reads: 0, writes: 0, rows: [], signed: !!shape.signed };
    entry.size = Math.max(entry.size, size);
    if (m.kind === 'load') entry.reads++; else entry.writes++;
    if (entry.rows.length < 6) entry.rows.push(insn.row);
    members.set(off, entry);
  }
  if (!members.size) return null;

  const list = Array.from(members.values()).sort((a, b) => a.offset - b.offset);
  for (const m of list) {
    m.type = typeFromAccess(m.size, { signed: m.signed });
    m.name = m.offset < 0 ? 'field_neg_' + Math.abs(m.offset).toString(16).toUpperCase() : 'field_' + m.offset.toString(16).toUpperCase();
  }
  let maxEnd = 0;
  for (const m of list) maxEnd = Math.max(maxEnd, m.offset + m.size);
  return {
    base: target,
    name: 'struct_' + target,
    size: maxEnd,
    members: list,
    generated: true,
  };
}

/**
 * 自分で作る構造体の置き場。NoteStore に保存されるので、開き直しても残る。
 */
export class TypeStore {
  constructor(notes) {
    this.notes = notes || null;
    this.structs = notes && Array.isArray(notes.structs) ? notes.structs : [];
    this.lastPersisted = true;
  }

  list() { return this.structs; }

  get(name) { return this.structs.find((s) => s.name === name) || null; }

  add(name, members) {
    const clean = (name || '').replace(/[^\w$]/g, '_').slice(0, 60) || ('struct_' + (this.structs.length + 1));
    if (this.get(clean)) return this.get(clean);
    const s = { name: clean, members: members || [], size: 0 };
    this.recomputeSize(s);
    this.structs.push(s);
    this.persist();
    return s;
  }

  /** 自動で組み立てたものを、名前を付けて取り込む。 */
  adopt(recovered, name) {
    if (!recovered) return null;
    const s = this.add(name || recovered.name,
      recovered.members.map((m) => ({ offset: m.offset, size: m.size, type: m.type, name: m.name })));
    return s;
  }

  // #9993: reading an old fields-only record must not mutate or save it.
  // Regression: tests/audit-9993-saved-settings.test.mjs
  membersOf(s) {
    return Array.isArray(s.members) ? s.members : (Array.isArray(s.fields) ? s.fields : []);
  }

  // #9993: imports can append a second Prefs. An editor belongs to the
  // selected object, never a same-name replacement after a refresh.
  // Regression: tests/pass3-track-f-ui-platform.test.mjs (list selection)
  hasRecord(s) {
    return (!this.notes || this.notes.structs === this.structs) && this.structs.includes(s);
  }

  renameMember(s, member, name) {
    if (!this.hasRecord(s) || !this.membersOf(s).includes(member)) return false;
    s.members = this.membersOf(s);
    member.name = name;
    this._saveMemberChange(s, member.offset, member);
    return true;
  }

  removeRecord(s) {
    if (!this.hasRecord(s)) return false;
    this.structs = this.structs.filter(row => row !== s);
    this.persist();
    return true;
  }

  _saveMemberChange(s, offset, member) {
    if (member) s.members.sort((a, b) => a.offset - b.offset);
    // JSON reopens the two arrays as separate objects. Mirror only the edited
    // offset, preserving unrelated legacy records and their extra properties.
    if (Array.isArray(s.fields) && s.fields !== s.members) {
      if (member) {
        const previous = s.fields.find((f) => f.offset === offset);
        if (previous) Object.assign(previous, member);
        else s.fields.push({ ...member });
        s.fields.sort((a, b) => a.offset - b.offset);
      } else {
        s.fields = s.fields.filter((f) => f.offset !== offset);
      }
    }
    this.recomputeSize(s);
    this.persist();
  }

  setMember(structName, offset, patch) {
    const s = this.get(structName);
    if (!s) return null;
    const members = this.membersOf(s);
    s.members = members;
    let m = members.find((x) => x.offset === offset);
    if (!m) { m = { offset, size: 8, type: 'int64', name: offset < 0 ? 'field_neg_' + Math.abs(offset).toString(16) : 'field_' + offset.toString(16) }; members.push(m); }
    Object.assign(m, patch || {});
    if (patch && patch.type && patch.size == null) m.size = sizeOfType(patch.type);
    this._saveMemberChange(s, offset, m);
    return m;
  }

  removeMember(structName, offset) {
    const s = this.get(structName);
    if (!s) return;
    s.members = this.membersOf(s).filter((m) => m.offset !== offset);
    this._saveMemberChange(s, offset, null);
  }

  remove(name) {
    this.structs = this.structs.filter((s) => s.name !== name);
    this.persist();
  }

  memberAt(structName, offset) {
    const s = this.get(structName);
    if (!s) return null;
    const members = this.membersOf(s);
    return members.find((m) => offset >= m.offset && offset < m.offset + (m.size || 8)) || null;
  }

  memberSpan(s) {
    let end = 0;
    for (const m of this.membersOf(s)) end = Math.max(end, m.offset + (m.size || 8));
    return end;
  }

  recomputeSize(s) {
    s.size = this.memberSpan(s);
  }

  persist() {
    if (!this.notes) { this.lastPersisted = true; return true; }
    this.notes.structs = this.structs;
    this.notes.dirty = true;
    const ok = this.notes.save();
    this.lastPersisted = ok;
    if (!ok) {
      const error = new Error('TypeStore could not persist the structure change');
      error.name = 'PersistenceError';
      error.code = this.notes.lastSaveError?.code || 'STORAGE_ERROR';
      error.cause = this.notes.lastSaveError || null;
      throw error;
    }
    return true;
  }

  /** C のヘッダとして書き出す。 */
  toC(name) {
    const s = this.get(name);
    if (!s) return '';
    return structToC(s);
  }
}

/** 構造体 1 つを C のかたちの文字列にする（保存していないものにも使える）。 */
export function structToC(s) {
  if (!s || typeof s !== 'object') return '';
  const name = typeof s.name === 'string' && s.name ? s.name : 'anonymous';
  const rawMembers = Array.isArray(s.members) ? s.members : (Array.isArray(s.fields) ? s.fields : []);
  const negative = [];
  const positive = [];
  for (const m of rawMembers) {
    if (!m || typeof m !== 'object') continue;
    if (Number.isFinite(m.offset) && m.offset < 0) negative.push(m);
    else positive.push(m);
  }
  const lines = [];
  for (const m of negative) {
    lines.push('// negative offset -0x' + Math.abs(m.offset).toString(16).toUpperCase() + ': ' + m.type + ' ' + m.name + ';');
  }
  lines.push('struct ' + name + ' {');
  let cursor = 0;
  for (const m of positive) {
    const offset = Number.isFinite(m.offset) ? m.offset : cursor;
    if (offset > cursor) lines.push('    uint8 pad_' + cursor.toString(16) + '[' + (offset - cursor) + '];');
    lines.push('    ' + m.type + ' ' + m.name + ';' + '   // +0x' + offset.toString(16).toUpperCase());
    cursor = Math.max(cursor, offset + (m.size || 8));
  }
  const size = s.size != null ? s.size : cursor;
  lines.push('};   // 全体で ' + size + ' バイト');
  return lines.join('\n');
}
