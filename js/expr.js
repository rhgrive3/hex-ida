/*
 * 式の復元 — 命令の列を、1 本の「計算」に戻す層。
 *
 * これまでこのツールは、命令を 1 行ずつ正確に説明できた。できなかったのは
 * **数行をまとめて 1 つの意味にする**ことで、そのせいで画面にはこう出ていた。
 *
 *     x8 = (int32)x25 * (int32)x0;
 *     x9 |= 0xA3D7 << 48;
 *     __asm("smulh x8, x8, x9");
 *     __asm("smaddl x8, w25, w0, x8");
 *     x25 = (x8 >> 6) + (x8 >> 63);
 *
 * 5 行のうち 4 行が意味を持たない中間結果で、読む人は何も受け取れない。
 * この 5 行が言っているのは、たった 1 つのことでしかない。
 *
 *     x25 = x25 * x0 / 100;
 *
 * ここはその変換を担う。やることは 3 つ。
 *
 *   1. 値の出どころをレジスタではなく **値そのもの** で持つ（SSA 風の値グラフ）。
 *      x8 が何回上書きされようと、「この行の x8」は 1 つの値に決まる。
 *   2. その値を式の木にして、代数と **コンパイラの定型** で畳む。
 *      定数の掛け算、シフトでの掛け算、魔法数による割り算、余り、飽和…
 *   3. 読める形の文字列にする。
 *
 * 2 の「コンパイラの定型」がこの層の肝になる。割り算は遅いので、コンパイラは
 * `n / 100` を「魔法数を掛けて上位を取って右へずらす」に置き換える。元が割り算
 * だったことは、掛けている数と、ずらし幅から **逆算で確かめられる** — 推測ではない。
 * ここを知らないと、割り算をしている関数はすべて「よく分からない掛け算」に見える。
 *
 * きまりは他のファイルと同じ。日本語は 1 文字も作らない。作るのは構造と式だけ。
 * 分からないものは opaque なノード（レジスタ名のまま）で残す。埋めない。
 */

/* ────────────────────────────────────────────────────────────
   ノード
   ──────────────────────────────────────────────────────────── */

/*
 * k:
 *   const   定数            v: BigInt
 *   arg     関数の引数      n: 0..7
 *   reg     出どころ不明    reg, row  ← いちばん大事。埋めないための逃げ場
 *   mem     メモリの中身    baseReg, base(ノード), disp, index, scale, size, signed, stack
 *   call    呼び出しの戻り値 row, name, target, args, sel
 *   addr    アドレス        addr, sym
 *   str     文字列          addr, text
 *   bin     二項演算        op, a, b
 *   un      単項演算        op, a
 *   sel     条件で選ぶ      cc, a, b, cmp
 */

import { arm64FmovTransfer } from './types-legacy.js';
import { knownCallSignature } from './decompiler/call-prototypes.js';

const MAX_DEPTH = 22;      // これより深い木は読めないので、途中で切って reg に戻す
const MAX_NODES = 160;     // 1 つの式が抱えてよいノード数

function node(k, extra) { return Object.assign({ k }, extra); }

export function constNode(v) { return node('const', { v: BigInt(v) }); }
export function floatNode(v, bits = 64) {
  const value = Number(v);
  return Number.isFinite(value) ? node('float', { v: value, bits: Number(bits || 64) }) : null;
}
export function regNode(reg, row) { return node('reg', { reg, row: row == null ? -1 : row }); }

const ZERO = constNode(0n);

export function isConst(n) { return !!n && n.k === 'const'; }
export function constOf(n) { return n && n.k === 'const' ? n.v : null; }

/** 木の大きさ。深すぎる式を切り捨てるのに使う。 */
export function sizeOf(n, seen) {
  if (!n) return 0;
  const s = seen || new Set();
  const stack = [n];
  let total = 0;
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || s.has(cur)) continue;
    s.add(cur);
    total += 1;
    const ch = childrenOf(cur);
    for (let i = ch.length - 1; i >= 0; i--) {
      if (ch[i] && !s.has(ch[i])) stack.push(ch[i]);
    }
  }
  return total;
}

function childrenOf(n) {
  if (!n) return [];
  switch (n.k) {
    case 'bin': return [n.a, n.b];
    case 'un': return [n.a];
    case 'sel': return [n.a, n.b].concat(n.predicate ? [n.predicate] : [], n.cmp ? [n.cmp.a, n.cmp.b].filter(Boolean) : []);
    case 'flagcond': return [n.a, n.b].filter(Boolean);
    case 'mem': return [n.base, n.index].filter(Boolean);
    case 'call': return (n.args || []).map((a) => a.value).filter(Boolean);
    default: return [];
  }
}

function depthOf(n, d, memo = new Map()) {
  if (!n || d > MAX_DEPTH) return d;
  if (memo.has(n)) return Math.min(MAX_DEPTH + 1, d + memo.get(n));
  memo.set(n, MAX_DEPTH + 1);
  let height = 0;
  for (const c of childrenOf(n)) {
    const childDepth = depthOf(c, d + 1, memo);
    height = Math.max(height, childDepth - d);
    if (d + height > MAX_DEPTH) {
      memo.set(n, height);
      return d + height;
    }
  }
  memo.set(n, height);
  return d + height;
}

/** 深すぎる／大きすぎる式は、そのレジスタの名前に戻す（嘘をつくよりよい）。 */
function bounded(n, reg, row) {
  if (!n) return regNode(reg, row);
  if (depthOf(n, 0) > MAX_DEPTH || sizeOf(n) > MAX_NODES) {
    // Keep the cut definition so sign-fix folding can still see a magic division.
    const cut = regNode(reg, row);
    cut.cutDef = n;
    return cut;
  }
  return n;
}

/* ────────────────────────────────────────────────────────────
   組み立て（ここで畳む）
   ──────────────────────────────────────────────────────────── */

const MASK = { 8: 0xffn, 16: 0xffffn, 32: 0xffffffffn, 64: (1n << 64n) - 1n };

function wrap(v, bits) {
  const m = MASK[bits] || MASK[64];
  let x = v & m;
  const sign = 1n << BigInt(bits - 1);
  if (x >= sign) x -= (m + 1n);
  return x;
}

/** a と b が同じ値か（構造で比べる）。 */
export function same(a, b) {
  if (a === b) return true;
  if (!a || !b || a.k !== b.k) return false;
  const memo = new Map();
  const stack = [[a, b]];
  let steps = 0;
  const MAX_SAME_STEPS = 4096;
  while (stack.length) {
    if (++steps > MAX_SAME_STEPS) return false;
    const [x, y] = stack.pop();
    if (x === y) continue;
    if (!x || !y || x.k !== y.k) return false;
    let seenB = memo.get(x);
    if (seenB && seenB.has(y)) continue;
    if (!seenB) { seenB = new Set(); memo.set(x, seenB); }
    seenB.add(y);
    switch (x.k) {
      case 'const': if (x.v !== y.v) return false; break;
      case 'float': if (!Object.is(x.v, y.v) || x.bits !== y.bits) return false; break;
      case 'arg': if (x.n !== y.n) return false; break;
      case 'reg': if (x.reg !== y.reg || x.row !== y.row) return false; break;
      case 'addr': if (x.addr !== y.addr) return false; break;
      case 'str': if (x.addr !== y.addr) return false; break;
      case 'un':
        if (x.op !== y.op) return false;
        stack.push([x.a, y.a]);
        break;
      case 'bin':
        if (x.op !== y.op || (x.bits || 64) !== (y.bits || 64)) return false;
        stack.push([x.b, y.b], [x.a, y.a]);
        break;
      case 'call': if (x.row !== y.row) return false; break;
      case 'mem':
        if (x.baseReg !== y.baseReg || x.disp !== y.disp || x.size !== y.size ||
            x.signed !== y.signed || x.resultBits !== y.resultBits || x.extension !== y.extension ||
            x.memoryVersion !== y.memoryVersion || x.scale !== y.scale ||
            JSON.stringify(x.indexShift || null) !== JSON.stringify(y.indexShift || null) ||
            (!!x.base !== !!y.base) || (!!x.index !== !!y.index)) return false;
        if (x.index) stack.push([x.index, y.index]);
        if (x.base) stack.push([x.base, y.base]);
        break;
      default: return false;
    }
  }
  return true;
}

const COMMUTATIVE = new Set(['add', 'mul', 'and', 'or', 'xor']);

/** 二項演算を 1 つ作る。ここで定数畳みと定型の畳み込みをすべて済ませる。 */
export function bin(op, a, b, bits) {
  if (!a || !b) return null;
  const w = bits || 64;
  const ca = constOf(a), cb = constOf(b);

  /* ── 定数どうし ── */
  if (ca != null && cb != null) {
    const v = foldConst(op, ca, cb, w);
    if (v != null) return constNode(wrap(v, w));
  }

  /* ── 交換法則: 定数は右へ寄せる（後の照合を素直にするため） ── */
  if (COMMUTATIVE.has(op) && ca != null && cb == null) return bin(op, b, a, bits);

  /* ── 単位元・吸収元 ── */
  if (cb != null) {
    if ((op === 'add' || op === 'sub' || op === 'or' || op === 'xor' ||
         op === 'shl' || op === 'shr' || op === 'sar' || op === 'ror') && cb === 0n) return a;
    if ((op === 'mul' || op === 'sdiv' || op === 'udiv') && cb === 1n) return a;
    if (op === 'mul' && cb === 0n) return ZERO;
    if (op === 'and' && cb === 0n) return ZERO;
    if ((op === 'sdiv' || op === 'udiv') && cb === 0n) return ZERO;
    if ((op === 'smod' || op === 'umod' || op === 'srem' || op === 'urem') && cb === 0n) return null;
  }
  if (op === 'sub' && same(a, b)) return ZERO;
  if (op === 'xor' && same(a, b)) return ZERO;
  if ((op === 'and' || op === 'or') && same(a, b)) return a;

  /* ── シフトは掛け算・割り算に直す ──
     `x << 1` のままだと、開発者が書き残した「基ダ×2」と照合できない。
     ビット演算として意味があるのは幅の広いずらしだけなので、
     小さいものだけを算術に寄せる。 */
  if (op === 'shl' && cb != null && cb > 0n && cb <= 16n) {
    return bin('mul', a, constNode(1n << cb), bits);
  }

  /* ── x + (x << k) → x * (2^k + 1) ──
     コンパイラは「× 5」を掛け算では書かない。この 1 行を知らないと、
     `x * 5` が全部「よく分からないずらしと足し算」になる。 */
  const sa = asShiftedSelf(a, b);
  if (sa && (op === 'add' || op === 'sub')) {
    const f = op === 'add' ? sa.fa + sa.fb : sa.fa - sa.fb;
    if (f !== 0n) return bin('mul', sa.base, constNode(f), bits);
    return ZERO;
  }

  /* ── (x * c1) * c2 → x * (c1*c2) ── */
  if (op === 'mul' && cb != null && a.k === 'bin' && a.op === 'mul' && (a.bits || 64) === w) {
    const inner = constOf(a.b);
    if (inner != null) return bin('mul', a.a, constNode(wrap(inner * cb, w)), bits);
  }
  /* ── (x + c1) + c2 → x + (c1+c2) ── */
  if ((op === 'add' || op === 'sub') && cb != null && a.k === 'bin' &&
      (a.op === 'add' || a.op === 'sub') && (a.bits || 64) === w) {
    const inner = constOf(a.b);
    if (inner != null) {
      const lhs = a.op === 'add' ? inner : -inner;
      const rhs = op === 'add' ? cb : -cb;
      const sum = wrap(lhs + rhs, w);
      if (sum === 0n) return a.a;
      return node('bin', { op: sum > 0n ? 'add' : 'sub', a:a.a,
        b:constNode(sum > 0n ? sum : -sum), ...(w === 32 ? { bits:32 } : {}) });
    }
  }
  /* ── x - (x / d) * d → x % d ── */
  if (op === 'sub' && b && b.k === 'bin' && b.op === 'mul') {
    const q = b.a, d = constOf(b.b);
    if (d != null && q && q.k === 'bin' && (q.op === 'sdiv' || q.op === 'udiv') &&
        constOf(q.b) === d && same(q.a, a) && (q.bits || 64) === w && (b.bits || 64) === w) {
      return node('bin', { op: q.op === 'sdiv' ? 'smod' : 'umod', a, b:constNode(d),
        ...(w === 32 ? { bits:32 } : {}) });
    }
  }
  /* Nested fixed-width division is deliberately not reassociated: the first
     division's rounding/wrap is architectural state (notably INT_MIN / -1). */

  return node('bin', bits === 32 ? { op, a, b, bits: 32 } : { op, a, b });
}

/** `x + (x << k)` の形か。基になっている値と、両辺の倍率を返す。 */
function asShiftedSelf(a, b) {
  const fa = selfFactor(a), fb = selfFactor(b);
  if (!fa || !fb) return null;
  if (!same(fa.base, fb.base)) return null;
  return { base: fa.base, fa: fa.f, fb: fb.f };
}

/** 「ある値の定数倍」なら、その値と倍率。 */
function selfFactor(n) {
  if (!n) return null;
  if (n.k === 'bin' && n.op === 'mul') {
    const c = constOf(n.b);
    if (c != null) return { base: n.a, f: c };
  }
  if (n.k === 'bin' && n.op === 'shl') {
    const c = constOf(n.b);
    if (c != null && c >= 0n && c < 64n) return { base: n.a, f: 1n << c };
  }
  if (n.k === 'const') return null;
  return { base: n, f: 1n };
}

function foldConst(op, a, b, w) {
  switch (op) {
    case 'add': return a + b;
    case 'sub': return a - b;
    case 'mul': return a * b;
    case 'and': return a & b;
    case 'or': return a | b;
    case 'xor': return a ^ b;
    case 'shl': {
      const width = w || 64;
      return b >= 0n && b < BigInt(width) ? a << b : null;
    }
    case 'sar': {
      const width = w || 64;
      return b >= 0n && b < BigInt(width) ? BigInt.asIntN(width, a) >> b : null;
    }
    case 'shr': {
      const width = w || 64;
      if (!(b >= 0n && b < BigInt(width))) return null;
      const m = MASK[width] || MASK[64];
      return (a & m) >> b;
    }
    case 'sdiv': {
      const lhs = BigInt.asIntN(w, a), rhs = BigInt.asIntN(w, b);
      return rhs === 0n ? 0n : truncDiv(lhs, rhs);
    }
    case 'udiv': {
      const lhs = BigInt.asUintN(w, a), rhs = BigInt.asUintN(w, b);
      return rhs === 0n ? 0n : lhs / rhs;
    }
    case 'smod':
    case 'srem': {
      const width = w || 64;
      const lhs = BigInt.asIntN(width, a), rhs = BigInt.asIntN(width, b);
      return rhs === 0n ? null : lhs - truncDiv(lhs, rhs) * rhs;
    }
    case 'umod':
    case 'urem': {
      const lhs = BigInt.asUintN(w, a), rhs = BigInt.asUintN(w, b);
      return rhs === 0n ? null : lhs % rhs;
    }
    default: return null;
  }
}

/** C と同じ「0 へ向かって切り捨てる」割り算。 */
function truncDiv(a, b) {
  const q = a / b;
  return q;                     // BigInt の / はすでに 0 方向へ切り捨てる
}

const IDEMPOTENT_UN_OPS = new Set([
  'sxt8', 'sxt16', 'sxt32', 'sxt64',
  'uxt8', 'uxt16', 'uxt32', 'uxt64',
]);

export function un(op, a) {
  if (!a) return null;
  const c = constOf(a);
  if (c != null) {
    switch (op) {
      case 'neg': return constNode(wrap(-c, 64));
      case 'not': return constNode(~c);
      case 'sxt8': return constNode(wrap(c, 8));
      case 'sxt16': return constNode(wrap(c, 16));
      case 'sxt32': return constNode(wrap(c, 32));
      case 'uxt8': return constNode(c & 0xffn);
      case 'uxt16': return constNode(c & 0xffffn);
      case 'uxt32': return constNode(c & 0xffffffffn);
      case 'sxt64': return constNode(wrap(c, 64));
      case 'uxt64': return constNode(c & MASK[64]);
      default: break;
    }
  }
  if (op === 'neg' && a.k === 'un' && a.op === 'neg') return a.a;
  if (op === 'not' && a.k === 'un' && a.op === 'not') return a.a;
  // 同じ幅への変換を重ねても意味は増えない（冪等な幅変換のみ重複吸収）
  if (IDEMPOTENT_UN_OPS.has(op) && a.k === 'un' && a.op === op) return a;
  if (op === 'sxt32' && a.k === 'un' && (a.op === 'sxt32' || a.op === 'sxt16' || a.op === 'sxt8')) return a;
  return node('un', { op, a });
}

/* ────────────────────────────────────────────────────────────
   コンパイラの定型: 魔法数による割り算
   ────────────────────────────────────────────────────────────

   割り算は掛け算の 20 倍以上遅いので、割る数が決まっているとき
   コンパイラは必ずこう書き換える。

       n / 100   →   M = 0x51EB851F を掛けて、上位を取り、37 ビット右へずらす

   逆にたどるには、掛けた数 M とずらし幅 s から

       d = ceil(2^(w+s) / M)   の逆

   を求めればよい。求めた d から M を作り直して一致すれば、
   それは「d で割っていた」ことの証明になる（偶然そうなることはない）。 */

/** 積の上位を取って s だけずらしている形から、割る数を逆算する。 */
export function divisorFromMagic(magic, shift, width) {
  if (magic == null || shift == null) return null;
  const w = BigInt(width);
  const s = BigInt(shift);
  if (s < 0n || s > 63n) return null;
  const m = BigInt(magic);
  if (m <= 1n) return null;
  const p = 1n << (w + s);
  if (m > p) return null;
  // いちばん近い整数の割る数
  const d = (p + m / 2n) / m;
  /*
   * 割る数は「人が書いた数」でしかありえない。ここを 32 ビットいっぱいまで
   * 認めていると、`(a * 17) >> 3` のような、割り算ではないただのずらしまで
   * 「20 億で割っている」と読んでしまう。実際のプログラムに出てくる割る数は
   * せいぜい数万なので、そこで切る。
   */
  if (d < 2n || d > 0x100000n) return null;
  // 作り直して一致するか。ここが「確かめた」の中身。
  const back = (p + d - 1n) / d;          // ceil(2^(w+s) / d)
  if (back !== m) return null;
  return d;
}

/* ────────────────────────────────────────────────────────────
   値グラフ
   ──────────────────────────────────────────────────────────── */

/* 呼び出しで壊れるレジスタ（AAPCS64）。 */
const CALL_CLOBBER = /^(x([0-9]|1[0-7])|v[0-7]|v1[6-9]|v2[0-9]|v3[0-1])$/;

function regKeyOf(op) {
  if (!op || op.k !== 'reg') return null;
  if (op.cls === 'zr') return 'zr';
  if (op.cls === 'sp') return 'sp';
  if (op.cls === 'gp') return 'x' + op.num;
  if (op.cls === 'fp' || op.cls === 'vec') return 'v' + op.num;
  return null;
}

function regBits(op) { return op && op.bits ? op.bits : 64; }

const GP_EXTENSIONS = { sxtb:'sxt8', sxth:'sxt16', sxtw:'sxt32', uxtb:'uxt8', uxth:'uxt16', uxtw:'uxt32' };

/** オペランドに掛かっている shift/extend を式に反映する。 */
function applyShift(n, sh, bits, packedGp = false) {
  if (!n || !sh) return n;
  const amount = sh.amount == null ? 0 : BigInt(sh.amount);
  switch (sh.op) {
    case 'lsl': return bin('shl', n, constNode(amount), bits);
    case 'lsr': return bin('shr', n, constNode(amount), bits);
    case 'asr': return bin('sar', n, constNode(amount), bits);
    case 'ror': return bin('ror', n, constNode(amount), bits);
    case 'uxtb': case 'uxth': case 'uxtw': case 'uxtx':
    case 'sxtb': case 'sxth': case 'sxtw': case 'sxtx': {
      const ext = GP_EXTENSIONS[sh.op];
      let value = ext ? un(ext, n) : n;
      // REG-FMOV-EXTENDED (arm64-scalar-entry-bits.test.mjs). With
      // X9=1, ADD X0,X9,W8,SXTW must return 0x80000000 at INT32_MAX.
      // Extend first, then shift and add in the unsigned operation width.
      if (packedGp && (bits === 32 || bits === 64)) value = un(bits === 64 ? 'uxt64' : 'uxt32', value);
      return amount ? bin('shl', value, constNode(amount), bits) : value;
    }
    default: return n;
  }
}

function signExtendExtractedField(n, width, bits) {
  const fieldBits = Number(width), destinationBits = Number(bits);
  if (!Number.isSafeInteger(fieldBits) || !Number.isSafeInteger(destinationBits) || fieldBits < 1 || fieldBits > destinationBits) return null;
  const c = constOf(n);
  if (c != null) return constNode(BigInt.asIntN(fieldBits, BigInt.asUintN(fieldBits, c)));
  if (fieldBits === destinationBits) return n;
  const sign = bin('shr', n, constNode(BigInt(fieldBits - 1)), destinationBits);
  const correction = bin('mul', sign, constNode(1n << BigInt(fieldBits)), destinationBits);
  return bin('sub', n, correction, destinationBits);
}

const BIN_MN = {
  add: 'add', adds: 'add', sub: 'sub', subs: 'sub',
  adc: 'adc', adcs: 'adc', sbc: 'sbc', sbcs: 'sbc',
  mul: 'mul', sdiv: 'sdiv', udiv: 'udiv',
  and: 'and', ands: 'and', orr: 'or', eor: 'xor',
  lsl: 'shl', lslv: 'shl', lsr: 'shr', lsrv: 'shr', asr: 'sar', asrv: 'sar',
  ror: 'ror', rorv: 'ror',
  fadd: 'fadd', fsub: 'fsub', fmul: 'fmul', fdiv: 'fdiv',
};

/**
 * 関数 1 つぶんの値グラフを組み立てる。
 *
 * @param {object} model buildSemanticModel の結果
 * @param {object} [opts]
 * @param {Function} [opts.symbolFor]
 * @param {Function} [opts.textAt]
 * @param {Function} [opts.knownCallSignature]
 * @param {boolean} [opts.mutableMemoryBases]
 * @param {ReadonlySet<string>} [opts.packedFmov] Locally proven integer SIMD carriers.
 * @returns {{at, defAt, rows, memWrites, returns}}
 *   at(row, reg)    その行に入る時点で reg が持っていた値（ノード）
 *   defAt(row, reg) その行が作った値
 */
export function buildValues(model, opts) {
  const o = opts || {};
  const insns = (model && model.instructions) || [];
  const joins = joinInfo(model, insns);
  const callRows = new Map();
  for (const c of (model && model.calls) || []) callRows.set(c.row, c);
  const textOf = new Map();
  const rodataRows = new Set();
  for (const r of (model && model.addressRefs) || []) {
    if (r.text != null) textOf.set(r.row, { text: r.text, addr: r.addr, load: !!r.load, viaPointer: !!r.viaPointer });
    if (r.load && r.bytes) rodataRows.add(r.row);
  }
  const lastRow = insns.length ? insns[insns.length - 1].row : 0;
  const savedSlots = new Set();
  const calleeSavedOnly = (insn) => {
    const r = (insn.ops || []).filter((x) => x.k === 'reg');
    return r.length > 0 && r.every((x) => x.cls === 'gp' && x.num >= 19 && x.num <= 30);
  };
  for (const insn of insns) {
    const m = insn.memory;
    if (!m || !m.stack || m.kind !== 'store' || m.disp == null) continue;
    if (!/^(stp|str|stur)$/.test((insn.mnemonic || '').toLowerCase())) continue;
    if (calleeSavedOnly(insn)) savedSlots.add((m.base || m.baseReg || 'sp') + ':' + m.disp.toString());
  }
  const isEpilogueCalleeRestore = (insn) => {
    const b = (insn.mnemonic || '').toLowerCase();
    const m = insn.memory;
    if (!m || !m.stack || m.kind !== 'load' || !/^(ldp|ldr|ldur)$/.test(b)) return false;
    if (!calleeSavedOnly(insn)) return false;
    const r = (insn.ops || []).filter((x) => x.k === 'reg');
    const atEdge = insn.row >= lastRow - 8;
    const frameish = m.mode === 'pre' || m.mode === 'post' ||
      r.some((x) => x.cls === 'gp' && (x.num === 29 || x.num === 30));
    const restoring = m.disp != null && savedSlots.has((m.base || m.baseReg || 'sp') + ':' + m.disp.toString());
    return atEdge || frameish || restoring;
  };
  const adrpWriteCounts = new Map();
  const singleDefAdrpRegs = new Set();
  for (const insn of insns) {
    if (isEpilogueCalleeRestore(insn)) continue;
    const b = (insn.mnemonic || '').toLowerCase();
    for (const w of insn.writes || []) {
      if (!w || w === 'nzcv' || w === 'sp' || w === 'zr') continue;
      adrpWriteCounts.set(w, (adrpWriteCounts.get(w) || 0) + 1);
      if (b === 'adrp') singleDefAdrpRegs.add(w);
    }
  }
  for (const r of Array.from(singleDefAdrpRegs)) {
    if (adrpWriteCounts.get(r) !== 1) singleDefAdrpRegs.delete(r);
  }

  const regs = new Map();          // regKey -> ノード
  const stack = new Map();         // 'x29+16' -> ノード
  const reads = new Map();         // row -> {reg: ノード}
  const defs = new Map();          // row -> {reg: ノード}
  const nodeDef = new Map();       // ノード -> {row, reg} どの命令が作った値か
  const highProductPinnedDefs = new Set(); // effectful producers stay at their first actual definition
  const memWrites = [];            // 場所への書き込み（あとで「何を保存したか」に使う）
  const returns = [];              // ret 時点の x0

  /*
   * 一度でも自分で書いたレジスタかどうか。合流点で値を忘れたあとに
   * 「引数だ」と言い直してしまわないために持つ。x0 は self でも引数でもあるが、
   * 関数の途中で作り直されたあとの x0 を「引数」と呼ぶのは、はっきり嘘になる。
   */
  /*
   * 直前にフラグを立てた比較。条件つき代入（csel）を式にするのに要る。
   * 合流点で捨てる（どちらの道の比較か分からなくなるため）。
   */
  let flags = null;
  // Non-stack memory value identity changes at every possible clobber.
  let memoryEpoch = 0;

  /*
   * sp は本体の途中では動かないか。
   *
   * 動かないなら、合流点でも sp だけは忘れてよい理由がない。忘れていたころ、
   * 同じ置き場の番地が 2 通りの式で出ていた。
   *
   *   sub_10000477C(sp - 264, …)   ← sp を追えている側（関数に入った時点の sp から）
   *   sub_10000477C(sp + 192, …)   ← 合流で忘れた側（いまの sp から）
   *
   * どちらも同じ 1 つの置き場を指しているのに、名前を付けようがなくなる。
   * `sub sp, sp, x8` のように可変長で動かす関数だけ、これまでどおり忘れる。
   */
  const spStable = insns.every((insn) => {
    const d = insn.ops && insn.ops[0];
    if (!d || d.k !== 'reg' || d.cls !== 'sp') return true;
    const imm = insn.ops[2];
    return !!(imm && imm.k === 'imm' && imm.value != null);
  });

  const everWritten = new Set();
  const get = (key, row) => {
    if (!key || key === 'zr') return ZERO;
    const v = regs.get(key);
    if (v) return v;
    // 誰も書いていない x0〜x7 は、呼び出し元から渡された値
    const m = /^x([0-7])$/.exec(key);
    const fresh = (m && !everWritten.has(key)) ? node('arg', { n: Number(m[1]) }) : regNode(key, row);
    regs.set(key, fresh);
    return fresh;
  };
  const dependsOnRegOrCall = (val, targetReg) => {
    if (!val) return false;
    let hit = false;
    walk(val, (x) => {
      if (hit) return;
      if (x.k === 'reg' && x.reg === targetReg) { hit = true; return; }
      // A captured base expression is authoritative; walk() checks its actual register dependencies.
      // A legacy renderer can assign the same mutable name to different definitions;
      // it must retain the old conservative invalidation until it versions those names.
      if (x.k === 'mem' && (!x.base ||
          /** @type {{mutableMemoryBases?: boolean}} */ (o).mutableMemoryBases === true) &&
          x.baseReg === targetReg) { hit = true; return; }
      if (x.k === 'call') {
        const d = nodeDef.get(x);
        if (d && d.reg === targetReg) hit = true;
      }
    });
    return hit;
  };
  const dependsOnCallClobber = (val) => {
    if (!val) return false;
    let hit = false;
    walk(val, (x) => {
      if (hit) return;
      if (x.k === 'reg' && CALL_CLOBBER.test(x.reg || '')) { hit = true; return; }
      if (x.k === 'call') {
        const d = nodeDef.get(x);
        if (d && CALL_CLOBBER.test(d.reg || '')) hit = true;
      }
    });
    return hit;
  };
  const hasNonRodataMem = (val) => {
    if (!val) return false;
    let hit = false;
    walk(val, (x) => {
      if (hit) return;
      if (x.k === 'mem' && !(x.row != null && rodataRows.has(x.row))) hit = true;
    });
    return hit;
  };
  const evictReg = (otherKey, otherVal, row, clobberedReg = null) => {
    const replacement = regNode(otherKey, row);
    const staleMemBase = !!(clobberedReg && otherVal && otherVal.k === 'mem' && otherVal.baseReg === clobberedReg);
    if (!staleMemBase) {
      if (otherVal && otherVal.k !== 'reg') replacement.prevDef = otherVal;
      else if (otherVal && otherVal.prevDef) replacement.prevDef = otherVal.prevDef;
    }
    if (clobberedReg) replacement.clobberedReg = clobberedReg;
    regs.set(otherKey, replacement);
  };
  const invalidateDependents = (writtenKey, row) => {
    if (!writtenKey || writtenKey === 'zr') return;
    if (writtenKey === 'sp' && spStable) return;
    for (const [otherKey, otherVal] of Array.from(regs.entries())) {
      if (otherKey === writtenKey) continue;
      if (dependsOnRegOrCall(otherVal, writtenKey)) {
        evictReg(otherKey, otherVal, row, writtenKey);
      } else if (otherVal?.k === 'reg' && otherVal.cutDef && dependsOnRegOrCall(otherVal.cutDef, writtenKey)) {
        // The cut definition reads a register that now holds another value.
        const { cutDef, ...rest } = otherVal;
        void cutDef;
        regs.set(otherKey, rest);
      }
    }
  };
  const invalidateMemDependents = (row) => {
    for (const [otherKey, otherVal] of Array.from(regs.entries())) {
      if (!otherVal || otherVal.k === 'reg') continue;
      if (hasNonRodataMem(otherVal)) {
        evictReg(otherKey, otherVal, row);
      }
    }
  };
  const set = (key, v, row, skipInvalidate) => {
    if (!key || key === 'zr') return;
    /*
     * 割り算の定型は 3〜5 命令にまたがるので、値を置く直前にたたむ。
     * ここでたたんでおくと、その先の式にも割り算の形のまま伝わる。
     */
    regs.set(key, bounded(foldMagic(v, 0), key, row));
    if (!skipInvalidate) invalidateDependents(key, row);
  };

  /** オペランド 1 つを式にする。 */
  const valueOf = (op, row, bits) => {
    if (!op) return null;
    if (op.k === 'imm') {
      if (op.value == null) return op.float != null ? floatNode(op.float, bits) : null;
      return applyShift(constNode(op.value), op.shift, bits);
    }
    if (op.k === 'reg') {
      const key = regKeyOf(op);
      let v = get(key, row);
      // w レジスタとして読むときは下 32 ビットだけ
      if (op.bits === 32 && op.cls === 'gp') v = narrow32(v);
      // REG-FMOV-WX-WIDTH (arm64-scalar-entry-bits.test.mjs). Reading
      // X8 after FMOV W8,S0 must widen the low word before arithmetic.
      // Casting only the final sum loses the carry from UINT32_MAX + 1.
      const packedGp = !!o.packedFmov?.size && op.cls === 'gp';
      if (packedGp && op.bits === 64 && v.k === 'un' && NARROW_EXTENSIONS.has(v.op)) v = un('uxt64', v);
      return applyShift(v, op.shift, bits, packedGp);
    }
    return null;
  };

  const stackSlotEligible = (m) => !!(m && m.stack && m.disp != null && !m.indexed);
  const stackSlotKey = (base, disp, size) => `${base}+${BigInt(disp).toString()}:s${Number(size)}`;
  const stackRead = (m, disp, size) => {
    if (!stackSlotEligible(m)) return null;
    const entry = stack.get(stackSlotKey(m.base, disp, size));
    return entry ? entry.value : null;
  };
  const stackWrite = (m, disp, size, value) => {
    if (!stackSlotEligible(m)) return;
    const start = BigInt(disp), end = start + BigInt(size);
    for (const [key, entry] of Array.from(stack.entries())) {
      if (entry.base !== m.base) continue;
      if (start < entry.end && entry.start < end) stack.delete(key);
    }
    stack.set(stackSlotKey(m.base, start, size), { base:m.base, start, end, size:Number(size), value });
  };

  for (let i = 0; i < insns.length; i++) {
    const insn = insns[i];
    const base = String(insn.mnemonic || '').toLowerCase();
    const row = insn.row;

    /*
     * 合流点。ここから先は、手前のどの道を通って来たか分からない。
     * 値を持ち越すと「片方の道でだけ正しい式」を事実として出すことになる。
     * スタックの置き場は関数の中で意味が変わらないので残す。
     */
    const join = joins.get(row);
    if (join) {
      stack.clear();
      flags = null;               // どの道を通って来たか分からない ＝ 比較の結果も分からない
      const keepSp = spStable ? regs.get('sp') : null;
      const keepAdrp = [];
      for (const r of singleDefAdrpRegs) {
        const v = regs.get(r);
        if (v && v.k === 'addr' && v.partial) keepAdrp.push([r, v]);
      }
      if (join.all) {
        const keepConst = [];
        if (join.preserveConst && join.loopWritten) {
          for (const [r, v] of regs) {
            if (v && v.k === 'const' && !join.loopWritten.has(r)) keepConst.push([r, v]);
          }
        }
        regs.clear();
        for (const [r, v] of keepAdrp) regs.set(r, v);
        for (const [r, v] of keepConst) regs.set(r, v);
        if (join.loopWritten) {
          for (let a = 0; a <= 7; a++) {
            if (join.loopWritten.has('x' + a)) everWritten.add('x' + a);
          }
        }
      } else {
        for (const k of Array.from(regs.keys())) if (join.killed.has(k)) regs.delete(k);
      }
      if (keepSp) regs.set('sp', keepSp);
    }

    /*
     * その行に入る時点での値を記録する。読んだレジスタだけでなく、
     * **書き換えるレジスタの「前の値」** も残す。
     *
     *   add x25, x9, x8, lsr #63
     *
     * この行は x25 を読んでいない。それでも「この行の直前の x25」が言えないと、
     * 持ち回っている値（＝関数がずっと作り変えている値）を 1 本も追えない。
     * 実際、ここを読んだレジスタだけにしていたころ、積算値の検出は常に空だった。
     */
    const snapshot = {};
    for (const r of insn.reads) snapshot[r] = get(r, row);
    for (const w of insn.writes) if (!(w in snapshot)) snapshot[w] = get(w, row);
    /*
     * 呼び出しはオペランドを持たない（`bl` の 1 語だけ）。それでも実際には
     * x0〜x7 を読む。ここで記録しておかないと、「この呼び出しに何を渡したか」に
     * 誰も答えられない — 擬似 C の引数がレジスタ名のままになる。
     */
    if (insn.isCall || insn.isTailCall || insn.tailCall) {
      for (let a = 0; a <= 7; a++) {
        snapshot['x' + a] = get('x' + a, row);
        snapshot['v' + a] = get('v' + a, row);
      }
    }
    if (insn.isReturn && regs.has('v0')) snapshot['v0'] = regs.get('v0');
    reads.set(row, snapshot);
    for (const w of insn.writes) everWritten.add(w);
    if (insn.isCall) {
      for (let a = 0; a <= 17; a++) everWritten.add('x' + a);
      for (let a = 0; a <= 7; a++) everWritten.add('v' + a);
      for (let a = 16; a <= 31; a++) everWritten.add('v' + a);
    }

    if (insn.data) {
      for (const w of insn.writes) {
        regs.delete(w);
        invalidateDependents(w, row);
      }
      continue;
    }

    const made = {};
    const emit = (key, v, skipInvalidate) => {
      if (!key || key === 'zr' || !v) return;
      // A write to Wn architecturally clears Xn[63:32]. Keep that fact in the
      // value graph instead of letting stale upper bits survive.
      const writtenOp = insn.ops && insn.ops[0];
      if (writtenOp && writtenOp.k === 'reg' && writtenOp.cls === 'gp' && writtenOp.bits === 32 && key === regKeyOf(writtenOp)) {
        v = un('uxt32', v);
      }
      set(key, v, row, skipInvalidate);
      made[key] = regs.get(key);
      // どの命令がこの値を作ったか。擬似 C が「変数として残すか、埋め込むか」を決めるのに要る。
      if (!nodeDef.has(made[key])) nodeDef.set(made[key], { row, reg: key });
    };

    /* ── 呼び出し ── */
    if (insn.isCall) {
      memoryEpoch++;
      flags = null; // NZCV is caller-clobbered and cannot be reused after a call.
      const call = callRows.get(row);
      const args = [];
      for (let a = 0; a <= 7; a++) {
        const v = regs.get('x' + a);
        if (v) args.push({ index: a, value: v });
      }
      /*
       * うしろに付いている「触っていないレジスタ」は、引数ではない。
       *
       *   sub_10041B644(0, a3, *(uint32 *)(sp - 372), x3, x4, x5, x6, x7)
       *                                               ^^^^^^^^^^^^^^^^^^
       * x3〜x7 はこの関数が受け取ったものが入ったままで、この呼び出しのために
       * 用意されたものではない。引数の数は分からないが、「用意していないもの」は
       * 引数でないと言い切れる。分からないものを並べるより、出さないほうが正しい。
       */
      while (args.length) {
        const last = args[args.length - 1];
        const v = last.value;
        const untouched = (v.k === 'arg' && v.n === last.index) ||
          (v.k === 'reg' && v.reg === 'x' + last.index);
        if (!untouched) break;
        args.pop();
      }
      const name = call ? call.name : null;
      const resolvedName = name || (insn.callTarget != null && typeof o.symbolFor === 'function' ? o.symbolFor(insn.callTarget) : null);
      const resolveSig = typeof o.knownCallSignature === 'function' ? o.knownCallSignature : knownCallSignature;
      const sig = resolvedName ? resolveSig(resolvedName) : null;
      const isFpRet = !!(sig && (sig.retType === 'float' || sig.retType === 'double'));
      const ret = node('call', {
        row, name: name || null,
        target: insn.callTarget != null ? insn.callTarget : null,
        sel: call ? call.selector || null : null,
        args,
      });
      /*
       * 呼び出し先にスタックの番地を渡していたら、その先で書き換えられている。
       *
       *   add x0, sp, #0xc0 ; bl <std::string の組み立て>
       *
       * ここで置き場の中身を覚えたままにしていると、あとの `ldr x0, [sp, #0xc0]`
       * に、呼び出しの **前** に入っていた値が出る。まるで違うことを言うので、
       * 番地が外へ出た時点で置き場の記憶は捨てる。
       */
      if (args.some((a) => escapesStack(a.value))) stack.clear();
      for (const k of Array.from(regs.keys())) {
        if (CALL_CLOBBER.test(k)) regs.delete(k);
      }
      for (const [otherKey, otherVal] of Array.from(regs.entries())) {
        if (dependsOnCallClobber(otherVal)) {
          evictReg(otherKey, otherVal, row, 'call');
        }
      }
      invalidateMemDependents(row);
      const retReg = isFpRet ? 'v0' : 'x0';
      emit(retReg, ret);
      defs.set(row, made);
      continue;
    }

    /* ── アドレス ── */
    if (base === 'adrp' || base === 'adr') {
      const t = insn.pcRelTarget;
      const dst = insn.writes[0];
      if (dst && t != null) {
        const txt = base === 'adr' ? textOf.get(row) : null;
        emit(dst, txt ? node('str', { addr: t, text: txt.text }) : node('addr', { addr: t, partial: base === 'adrp' }));
      } else if (dst) {
        regs.delete(dst);
        invalidateDependents(dst, row);
      }
      defs.set(row, made);
      continue;
    }

    /* ── メモリ ── */
    if (insn.memory) {
      const m = insn.memory;
      const memOp = insn.ops.find((x) => x.k === 'mem');
      const slot = stackSlotEligible(m);
      if (m.kind === 'load') {
        const txt = textOf.get(row);
        const dstOps = insn.ops.filter((x) => x.k === 'reg');
        const pair = base === 'ldp' || base === 'ldpsw' || base === 'ldnp';
        const list = pair ? dstOps.slice(0, 2) : dstOps.slice(0, 1);
        const elemSize = pair ? m.size / 2 : m.size;
        // Pair destinations are committed after both addresses are read. Keep
        // the pre-instruction base/index values stable even if Rt/Rt2 aliases
        // the address registers.
        const baseValBefore = m.base ? regs.get(m.base) : null;
        const indexValBefore = m.index ? regs.get(m.index) : null;
        const skipInv = isEpilogueCalleeRestore(insn);
        list.forEach((dop, k) => {
          const key = regKeyOf(dop);
          if (!key || key === m.base && memOp && (memOp.mode === 'pre' || memOp.mode === 'post')) return;
          const step = pair ? BigInt(k * elemSize) : 0n;
          const effectiveDisp = (m.disp ?? 0n) + step;
          let v = null;
          if (txt && k === 0 && dop.cls !== 'fp' && dop.cls !== 'vec' && (!txt.load || txt.viaPointer)) v = node('str', { addr: txt.addr, text: txt.text });
          else if (slot) {
            v = stackRead(m, effectiveDisp, elemSize);
          }
          if (!v) {
            const baseVal = baseValBefore;
            // Guard (REG-INDEXED-LOAD-ADDR): `adrp x8; add x8; ldr x26,[x8,x25]`
            // with x25 = 0,8,16 in a loop was one fixed address, `*(uint64 *)
            // 0x102475A70`, so every turn read element 0. An indexed access has
            // no single address; expected `*(uint64 *)(&table + x25)`.
            // Regression: tests/decompiler/legacy-memory-access-fidelity.test.mjs
            const absolute = !m.index && baseVal && (baseVal.k === 'addr' || baseVal.k === 'str') && baseVal.addr != null
              ? baseVal.addr + effectiveDisp : null;
            v = node('mem', {
              baseReg: m.base,
              /*
               * 置き場（[sp, #N] / [x29, #N]）は、番地の式を持たない。
               *
               * sp を合流点でも忘れないようにしたとき、置き場の読み書きが
               * どれも `*(uint32 *)((sp - 400) + 28)` という **木** を抱えるようになり、
               * 1 つの式が大きくなりすぎて（MAX_NODES）レジスタ名に潰れた。
               * ÷100 の段が式として出なくなり、文言との一致が 93% → 78% に落ちた。
               * 置き場は baseReg と disp だけで 1 つに決まるので、木は要らない。
               */
              base: ((m.stack && !m.index) || baseVal == null || (baseVal.k === 'reg' && !baseVal.prevDef)) ? null : baseVal,
              disp: effectiveDisp === 0n ? null : effectiveDisp,
              index: m.index ? applyShift(indexValBefore || regNode(m.index, row), memOp && memOp.shift, 64) : null,
              indexShift: memOp && memOp.shift ? { ...memOp.shift } : null,
              scale: m.scale ?? null,
              size: pair ? m.size / 2 : m.size,
              resultBits: regBits(dop),
              extension: /^(ldrs|ldurs|ldpsw)/.test(base) ? 'sign' : (regBits(dop) === 32 ? 'zero' : null),
              signed: /^(ldrs|ldurs|ldpsw)/.test(base),
              memoryVersion: (m.volatile || m.atomic || /^(ldar|ldaxr|ldxr)/.test(base)) ? `ordered:${row}` : memoryEpoch,
              stack: !!m.stack, addr: absolute, row,
            });
          }
          emit(key, v, skipInv);
        });
        // 後置・前置インデックスはベースも進む
        if (memOp && (memOp.mode === 'pre' || memOp.mode === 'post') && m.base && m.writebackDisp != null) {
          emit(m.base, bin('add', baseValBefore || regNode(m.base, row), constNode(m.writebackDisp), 64), skipInv);
        }
      } else {
        memoryEpoch++;
        const baseValBefore = m.base ? get(m.base, row) : null;
        const indexValBefore = m.index ? get(m.index, row) : null;
        const srcs = insn.ops.filter((x) => x.k === 'reg' && (!insn.writes.includes(regKeyOf(x)) || insn.reads.includes(regKeyOf(x))));
        const pair = base === 'stp' || base === 'stnp';
        const list = pair ? srcs.slice(0, 2) : srcs.slice(0, 1);
        const elemSize = pair ? m.size / 2 : m.size;
        // REG-INDEXED-STACK-SLOT: `str x1,[sp,#8]; str x2,[sp,x0]; ldr x0,[sp,#8]`
        // returned x1. A store to an unknown slot may overwrite any of them, and
        // so may one through a pointer into the frame.
        // Regression: tests/decompiler/legacy-memory-access-fidelity.test.mjs
        if (!slot && (m.stack || escapesStack(baseValBefore))) stack.clear();
        list.forEach((sop, k) => {
          const v = valueOf(sop, row, regBits(sop));
          const step = pair ? BigInt(k * elemSize) : 0n;
          const effectiveDisp = (m.disp ?? 0n) + step;
          if (slot) stackWrite(m, effectiveDisp, elemSize, v);
          memWrites.push({
            row, address: insn.address, baseReg: m.base,
            base: baseValBefore,
            disp: effectiveDisp === 0n ? null : effectiveDisp,
            size: elemSize, stack: !!m.stack,
            index: m.index || null,
            indexVal: indexValBefore,
            value: v,
          });
        });
        if (memOp && (memOp.mode === 'pre' || memOp.mode === 'post') && m.base && m.writebackDisp != null) {
          emit(m.base, bin('add', baseValBefore || get(m.base, row), constNode(m.writebackDisp), 64));
        }
        invalidateMemDependents(row);
      }
      defs.set(row, made);
      continue;
    }

    if (insn.isReturn) {
      returns.push({
        row,
        address: insn.address,
        value: regs.get('x0') || null,
        fpValue: regs.has('v0') ? regs.get('v0') : null,
      });
      defs.set(row, made);
      continue;
    }

    /* ── 演算 ── */
    const dst = insn.writes.length ? insn.writes[0] : null;
    const dstOp = insn.ops[0];
    const bits = regBits(dstOp);
    const A = () => valueOf(insn.ops[1], row, bits);
    const B = () => valueOf(insn.ops[2], row, bits);
    /* 末尾に s の付く演算（subs / adds / ands / adcs / sbcs …）もフラグを立てる。 */
    const prevFlags = flags;
    const knownFlagWriter = /^(subs|adds|ands|bics|negs|adcs|sbcs|ngcs|cmp|cmn|tst|fcmp|fcmpe|ccmp|ccmn)$/.test(base);
    const unsupportedFlagWriter = /^(rmif|setf8|setf16)$/.test(base);
    if (unsupportedFlagWriter) flags = null;
    if (/^(subs|adds|ands|bics|negs|adcs|sbcs|ngcs)$/.test(base)) {
      flags = (base === 'negs' || base === 'ngcs') ? { op: base, a: ZERO, b: A(), bits } : { op: base, a: A(), b: B(), bits };
    }
    // Unknown instructions explicitly reported as writing NZCV must invalidate
    // the remembered predicate even when their mnemonic is not in our table.
    if (!knownFlagWriter && (insn.writes || []).includes('nzcv')) flags = null;

    if (base === 'mov' || base === 'fmov' || base === 'movz') {
      const txt = textOf.get(row);
      const srcOp = insn.ops[1];
      const isFpOrVecDst = !!(dstOp && (dstOp.cls === 'fp' || dstOp.cls === 'vec'));
      const isFpOrVecSrc = !!(srcOp && srcOp.k === 'reg' && (srcOp.cls === 'fp' || srcOp.cls === 'vec'));
      const isGpDst = !!(dstOp && dstOp.cls === 'gp');
      const isGpSrc = !!(srcOp && srcOp.k === 'reg' && (srcOp.cls === 'gp' || srcOp.cls === 'zr'));
      // REG-FMOV-PACKED-BITS: LDR Q1,[X0]; FMOV W0,S1 of 1 returns 1,
      // not 0x3f800000. Use the legacy renderer’s proven integer storage
      // for both directions (arm64-scalar-entry-bits.test.mjs).
      const move = o.packedFmov?.size && arm64FmovTransfer(insn);
      if (move && o.packedFmov.has(move.v)) {
        const op = move.bits === 32 ? 'uxt32' : 'uxt64';
        const input = valueOf(srcOp, row, move.bits);
        const converted = un(op, input);
        // #10308: ADD W8; FMOV S1,W8; STR Q1; overwrite S1; return W8.
        // The cast may be idempotent, but the two writable registers are
        // distinct definitions. Never name the source node after the copy.
        // Regression: arm64-scalar-entry-bits.test.mjs, packed FMOV.
        // A newly narrowed W-operand already owns its cast node. Wrap
        // only an existing register definition, not that transient cast;
        // the all-encoding source-edge proof requires an exact input.
        const sharedRegister = converted === input && input === get(regKeyOf(srcOp), row);
        emit(dst, sharedRegister ? node('un', {op, a:input}) : converted);
      } else if (base === 'fmov' && isFpOrVecDst && isGpSrc) {
        const w = (regBits(srcOp) === 32 || regBits(dstOp) === 32) ? 32 : 64;
        emit(dst, un(w === 32 ? 'bitcast_u32_f32' : 'bitcast_u64_f64', valueOf(srcOp, row, w)));
      } else if (base === 'fmov' && isGpDst && isFpOrVecSrc) {
        const w = (regBits(dstOp) === 32 || regBits(srcOp) === 32) ? 32 : 64;
        // FMOV after EOR.8B transfers a vector's low integer bits. A
        // conversion through double would round the bits before the move.
        let vectorBits = false;
        if (w === 64 && ((insn.word & 0xfffffc00) >>> 0) === 0x9e660000) {
          // The loop tail may contain a counter update and a conditional
          // branch before FMOV. Stop at any other entry or vector write.
          for (let j = i - 1; j >= Math.max(0, i - 4); --j) {
            const prev = insns[j];
            if (joins.has(insns[j + 1].row) || prev.data || prev.isCall || prev.isReturn ||
                prev.unknownMnemonic || prev.parseError || (prev.isBranch && !prev.isConditional)) break;
            if (!prev.writes.includes(regKeyOf(srcOp))) continue;
            vectorBits = prev.mnemonic === 'eor' && ((prev.word & 0xffe0fc00) >>> 0) === 0x2e201c00 &&
              (prev.word & 31) === ((insn.word >>> 5) & 31);
            break;
          }
        }
        emit(dst, un(vectorBits ? 'uxt64' : w === 32 ? 'bitcast_f32_u32' : 'bitcast_f64_u64',
          valueOf(srcOp, row, w)));
      } else if (dstOp?.k === 'elem' && dstOp.size === 'b' && dstOp.index === 0 &&
                 isGpSrc && !join &&
                 (insn.word & 0xfffffc00) === 0x4e011c00 &&
                 (insns[i - 1]?.word & 0xffffffe0) === 0x6f00e400 &&
                 (insns[i - 1].word & 31) === (insn.word & 31)) {
        // INS Vd.B[0], Wn immediately following MOVI Vd.2D, #0.
        emit(dst, bin('and', valueOf(srcOp, row, 32), constNode(255n), 32));
      } else {
        emit(dst, (txt && !isFpOrVecDst) ? node('str', { addr: txt.addr, text: txt.text }) : valueOf(srcOp, row, bits));
      }
    } else if (base === 'movn') {
      emit(dst, un('not', valueOf(insn.ops[1], row, bits)));
    } else if (base === 'movk') {
      /*
       * 16 ビットずつ定数を組み立てている途中。
       * 手前が定数のままなら、その場で合成して 1 つの数にする。
       * ここを「不明」にしていたころ、魔法数（＝割り算の証拠）が
       * 1 つ残らず読めなかった。
       */
      const prev = regs.get(dst);
      const imm = insn.ops[1];
      const sh = imm && imm.shift && imm.shift.amount ? BigInt(imm.shift.amount) : 0n;
      if (prev && prev.k === 'const' && imm && imm.value != null) {
        const cleared = prev.v & ~(0xffffn << sh);
        emit(dst, constNode(wrap(cleared | ((imm.value & 0xffffn) << sh), 64)));
      } else if (dst) {
        regs.delete(dst);
        invalidateDependents(dst, row);
      }
    } else if (base === 'add' && insn.ops[2] && insn.ops[2].k === 'imm') {
      // adrp と組でアドレスを完成させる形
      const src = regs.get(regKeyOf(insn.ops[1]));
      if (src && src.k === 'addr' && src.partial && insn.ops[2].value != null) {
        const full = src.addr + insn.ops[2].value;
        const txt = textOf.get(row);
        emit(dst, txt ? node('str', { addr: full, text: txt.text })
          : node('addr', { addr: full, partial: false, sym: o.symbolFor ? o.symbolFor(full) : null }));
      } else emit(dst, bin('add', A(), B(), bits));
    } else if (base === 'sbc' || base === 'sbcs' || base === 'adc' || base === 'adcs') {
      const isSub = base === 'sbc' || base === 'sbcs';
      const op = isSub ? 'sub' : 'add';
      const a = A(), b = B();
      let expr = null;
      if (prevFlags && prevFlags.a && prevFlags.b) {
        const cc = isSub ? 'lo' : 'hs';
        const known = conditionFromNzcv(nzcvForConstants(prevFlags), cc);
        if (known != null) {
          expr = bin(op, bin(op, a, b, bits), known ? constNode(1n) : ZERO, bits);
        } else {
          const cmp = compareCompatible(prevFlags);
          if (cmp) {
            const carryTerm = node('sel', { cc, cmp, predicate: null, a: constNode(1n), b: ZERO });
            expr = bin(op, bin(op, a, b, bits), carryTerm, bits);
          } else if (prevFlags.op === 'adds' || prevFlags.op === 'cmn') {
            const prevBits = Math.max(1, Math.min(64, Number(prevFlags.bits) || 64));
            const sum = bin('add', prevFlags.a, prevFlags.b, prevBits);
            const carryTerm = node('sel', { cc: isSub ? 'hs' : 'lo', cmp: { op: 'cmp', a: sum, b: prevFlags.a, bits: prevBits }, predicate: null, a: constNode(1n), b: ZERO });
            expr = bin(op, bin(op, a, b, bits), carryTerm, bits);
          }
        }
      }
      emit(dst, expr || bin(BIN_MN[base] || op, a, b, bits));
    } else if (BIN_MN[base]) {
      const variableShift = /^(lslv|lsrv|asrv|rorv)$/.test(base);
      const rhs = variableShift ? bin('and', B(), constNode(BigInt(bits - 1)), bits) : B();
      emit(dst, bin(BIN_MN[base], A(), rhs, bits));
    } else if (base === 'bic' || base === 'bics') {
      emit(dst, bin('and', A(), un('not', B()), bits));
    } else if (base === 'orn') {
      emit(dst, bin('or', A(), un('not', B()), bits));
    } else if (base === 'eon') {
      emit(dst, bin('xor', A(), un('not', B()), bits));
    } else if (base === 'neg' || base === 'negs' || base === 'ngc' || base === 'ngcs') {
      emit(dst, un(base.startsWith('ngc') ? 'ngc' : 'neg', A()));
    } else if (base === 'fneg') {
      emit(dst, node('un', { op: 'fneg', a: A() }));
    } else if (base === 'fabs') {
      emit(dst, node('un', { op: 'fabs', a: A() }));
    } else if (base === 'mvn') {
      emit(dst, un('not', A()));
    } else if (base === 'madd') {
      emit(dst, bin('add', valueOf(insn.ops[3], row, bits), bin('mul', A(), B(), bits), bits));
    } else if (base === 'fmadd') {
      emit(dst, bin('fadd', valueOf(insn.ops[3], row, bits), bin('fmul', A(), B(), bits), bits));
    } else if (base === 'msub') {
      emit(dst, bin('sub', valueOf(insn.ops[3], row, bits), bin('mul', A(), B(), bits), bits));
    } else if (base === 'fmsub') {
      emit(dst, bin('fsub', valueOf(insn.ops[3], row, bits), bin('fmul', A(), B(), bits), bits));
    } else if (base === 'mneg') {
      emit(dst, un('neg', bin('mul', A(), B(), bits)));
    } else if (base === 'smull' || base === 'umull') {
      const ext = base === 'smull' ? 'sxt32' : 'uxt32';
      const wide = base === 'smull' ? 'sxt64' : 'uxt64';
      emit(dst, bin('mul', un(wide, un(ext, valueOf(insn.ops[1], row, 32))), un(wide, un(ext, valueOf(insn.ops[2], row, 32))), 64));
    } else if (base === 'smaddl' || base === 'umaddl') {
      const ext = base === 'smaddl' ? 'sxt32' : 'uxt32';
      const wide = base === 'smaddl' ? 'sxt64' : 'uxt64';
      emit(dst, bin('add', valueOf(insn.ops[3], row, 64),
        bin('mul', un(wide, un(ext, valueOf(insn.ops[1], row, 32))), un(wide, un(ext, valueOf(insn.ops[2], row, 32))), 64), 64));
    } else if (base === 'smsubl' || base === 'umsubl') {
      const ext = base === 'smsubl' ? 'sxt32' : 'uxt32';
      const wide = base === 'smsubl' ? 'sxt64' : 'uxt64';
      emit(dst, bin('sub', valueOf(insn.ops[3], row, 64),
        bin('mul', un(wide, un(ext, valueOf(insn.ops[1], row, 32))), un(wide, un(ext, valueOf(insn.ops[2], row, 32))), 64), 64));
    } else if (base === 'smulh' || base === 'umulh') {
      // 積の上位 64 ビット。単体では意味を持たないので、印を付けて持ち回る。
      // A distinct physical source retains the captured value even if writing
      // the high half destroys one of the source expression's dependencies.
      // Pin its own reaching definition instead of substituting a stale input.
      const retained = [];
      const highOperand = (op, value) => {
        if (base !== 'smulh' || op?.k !== 'reg' || op.cls !== 'gp' || op.bits !== 64 ||
            op.shift || !dst || dst === 'zr') return value;
        const key = regKeyOf(op);
        if (!key || key === 'zr' || key === dst || value?.k === 'reg' || nodeDef.get(value)?.reg !== key ||
            !dependsOnRegOrCall(value, dst)) return value;
        const effects = new Set();
        let unproven = false;
        let hasInlineEffect = false;
        const retainEffect = (producer) => {
          const origin = nodeDef.get(producer);
          if (!origin || (producer.k === 'mem' && producer.row != null && producer.row !== origin.row)) {
            unproven = true;
          } else effects.add(producer);
        };
        walk(value, n => {
          if (n.k === 'mem' || n.k === 'call') {
            hasInlineEffect = true;
            retainEffect(n);
          }
          if (n.k === 'reg' && (n.prevDef || n.cutDef)) {
            // A store may seal an earlier load in a real carrier, and a call
            // result saved into another register still carries that exact
            // completed call value after caller-saved registers are clobbered.
            if (!n.cutDef && ((!n.clobberedReg && n.prevDef?.k === 'mem') ||
                (n.clobberedReg !== n.reg && n.prevDef?.k === 'call'))) {
              retainEffect(n.prevDef);
            } else {
              unproven = true;
            }
          }
        });
        if (unproven) return value;
        const snapshot = regNode(key, row);
        snapshot.prevDef = value;
        snapshot.clobberedReg = dst;
        snapshot.highProductSnapshot = true;
        if (effects.size) {
          // Direct exact 64-bit loads/calls and pure 64-bit arithmetic whose
          // only effectful dependencies are already sealed in live registers
          // are materialized once in `key` and safe to reference twice.
          if ((value.k === 'mem' && value.size === 8) || value.k === 'call' ||
              (!hasInlineEffect && value.k === 'bin' && (value.bits || 64) === 64)) {
            snapshot.highProductPinnedCarrier = true;
          }
          highProductPinnedDefs.add(value);
          for (const producer of effects) highProductPinnedDefs.add(producer);
          retained.push([key, snapshot]);
        }
        return snapshot;
      };
      const mulHighA = highOperand(insn.ops[1], A());
      const mulHighB = highOperand(insn.ops[2], B());
      const mulHigh = node('bin', { op: base === 'smulh' ? 'smulh' : 'umulh', a: mulHighA, b: mulHighB });
      if (dst && dst !== 'zr' &&
          (dependsOnRegOrCall(mulHighA, dst) || dependsOnRegOrCall(mulHighB, dst))) {
        mulHigh.selfClobberedInput = true;
      }
      emit(dst, mulHigh);
      // SMULH did not write these source registers. Keep their original
      // producer attached even when an overwritten address dependency would
      // otherwise evict a load and discard its provenance.
      for (const [key, snapshot] of retained) regs.set(key, snapshot);
    } else if (base === 'sxtb' || base === 'sxth' || base === 'sxtw' ||
               base === 'uxtb' || base === 'uxth' || base === 'uxtw') {
      emit(dst, un(GP_EXTENSIONS[base], valueOf(insn.ops[1], row, 64)));
    } else if (base === 'ubfx' || base === 'sbfx') {
      const lsb = insn.ops[2] && insn.ops[2].value != null ? insn.ops[2].value : 0n;
      const width = insn.ops[3] && insn.ops[3].value != null ? insn.ops[3].value : 0n;
      const destinationWidth = BigInt(bits);
      if (lsb < 0n || width <= 0n || lsb >= destinationWidth || width > destinationWidth - lsb) {
        if (dst) {
          regs.delete(dst);
          invalidateDependents(dst, row);
        }
      } else {
        const shifted = bin('shr', A(), constNode(lsb), bits);
        const extracted = width === destinationWidth ? shifted : bin('and', shifted, constNode((1n << width) - 1n), bits);
        emit(dst, base === 'sbfx' ? signExtendExtractedField(extracted, width, bits) : extracted);
      }
    } else if (base === 'fsqrt') {
      const isF32 = dstOp && (dstOp.bits === 32 || /^s\d+$/i.test(String(dstOp.text || '').trim()));
      emit(dst, node('un', { op: isF32 ? 'sqrtf' : 'sqrt', a: A() }));
    } else if (/^frint[anmpz]$/.test(base)) {
      const isF32 = dstOp && (dstOp.bits === 32 || /^s\d+$/i.test(String(dstOp.text || '').trim()));
      const fnBase = { frinta: 'round', frintn: 'round', frintm: 'floor', frintp: 'ceil', frintz: 'trunc' }[base];
      emit(dst, node('un', { op: isF32 ? fnBase + 'f' : fnBase, a: A() }));
    } else if (/^fcvt[mpna][su]$/.test(base)) {
      const srcOp = insn.ops[1];
      const isSrcF32 = srcOp && (srcOp.bits === 32 || /^s\d+$/i.test(String(srcOp.text || '').trim()));
      const fnBase = { m: 'floor', p: 'ceil', n: 'round', a: 'round' }[base[4]];
      const fn = isSrcF32 ? fnBase + 'f' : fnBase;
      const isSigned = base[5] === 's';
      const castOp = (isSigned ? 'sxt' : 'uxt') + (bits === 32 ? '32' : '64');
      emit(dst, un(castOp, node('un', { op: fn, a: valueOf(srcOp, row, isSrcF32 ? 32 : 64) })));
    } else if (base === 'csel' || base === 'csinc' || base === 'csinv' || base === 'csneg' ||
               base === 'cset' || base === 'csetm' || base === 'cinc' || base === 'cinv' || base === 'cneg') {
      emit(dst, selectNode(insn, row, valueOf, bits, flags));
    } else if (base === 'ccmp' || base === 'ccmn') {
      // CCMP/CCMN writes compare flags only when its condition is true and an
      // encoded NZCV literal otherwise. Treating it as CMP invents a predicate.
      // Until the flag state is represented as a conditional value, forget it.
      flags = null;
    } else if (base === 'cmp' || base === 'cmn' || base === 'tst' || base === 'fcmp' ||
               base === 'fcmpe') {
      /*
       * フラグだけで、値は作らない。ただし **何と何を比べたか** は覚えておく。
       *
       * ここを捨てていたころ、csel から作った式の条件は `flag_ne` としか
       * 書けなかった。`x22 = flag_ne ? flag_ne ? result : flag_lt ? result : 1 : result;`
       * のような行になり、条件つきの代入はどれも読めなかった。
       * 比べた 2 つを持っておけば `x22 = (result < 1) ? 1 : result;` と書ける。
       */
      const cbits = regBits(insn.ops[0]);
      flags = {
        op: base,
        a: valueOf(insn.ops[0], row, cbits),
        b: insn.ops[1] ? valueOf(insn.ops[1], row, cbits) : ZERO,
        bits: cbits,
      };
    } else if (insn.writes.length) {
      for (const w of insn.writes) {
        regs.delete(w);
        invalidateDependents(w, row);
      }
    }

    defs.set(row, made);
  }

  const rowAddress = new Map();
  for (const insn of insns) if (insn.address != null) rowAddress.set(insn.row, insn.address);

  return {
    reads, defs, memWrites, returns, nodeDef, rowAddress, joins, highProductPinnedDefs,
    /** その行に入る時点での reg の値。 */
    at(row, reg) {
      const s = reads.get(row);
      return (s && s[reg]) || null;
    },
    /** その行が作った値。 */
    defAt(row, reg) {
      const d = defs.get(row);
      return (d && d[reg]) || null;
    },
    finalRegs: regs,
  };
}

/**
 * Start rows of the blocks that no direct branch or fall-through enters (the
 * function entry excluded): targets of an unresolved `br xN`, landing pads.
 *
 * Guard (REG-INDIRECT-BRANCH-ORPHANS): after `br x9` of a jump table that was
 * not recovered, the case blocks had no incoming edge. Registers they read were
 * dead before the branch, and the clean-up passes deleted the blocks, calls
 * included. Example: 0x1012c43a4 `br x9` with cases 0x1012c43a8.. calling
 * sub_1012C4418; expected: every case block stays and is reached by a goto.
 * Regression: tests/decompiler/legacy-indirect-branch-targets.test.mjs
 */
export function blocksWithoutDirectEntry(model) {
  const blocks = (model && model.basicBlocks) || [];
  if (blocks.length < 2) return [];
  const byRow = new Map();
  const rowAt = new Map();
  for (const insn of model.instructions || []) {
    byRow.set(insn.row, insn);
    if (insn.address != null) rowAt.set(insn.address.toString(), insn.row);
  }
  const entered = new Set([blocks[0].startRow]);
  for (const insn of byRow.values()) {
    if (!insn.isBranch || insn.isCall || insn.branchTarget == null) continue;
    const row = rowAt.get(insn.branchTarget.toString());
    if (row != null) entered.add(row);
  }
  for (let i = 0; i + 1 < blocks.length; i++) {
    let last = null;
    for (const row of blocks[i].rows) {
      const insn = byRow.get(row);
      if (insn && !insn.data) last = insn;
    }
    const leaves = last && (last.isReturn || last.isTailCall ||
      (last.isBranch && !last.isCall && !last.isConditional));
    if (!leaves) entered.add(blocks[i + 1].startRow);
  }
  return blocks.map((b) => b.startRow).filter((row) => !entered.has(row));
}

/** `br xN` whose destination is not known and that is not a proven tail call. */
export function isUnresolvedIndirectBranch(insn) {
  return !!insn && insn.isBranch === true && !insn.isCall && !insn.isTailCall && !insn.isReturn &&
    insn.branchTarget == null && /^br(?:a[ab]z?)?$/i.test(insn.mnemonic || '');
}

/*
 * 合流点で、何を忘れなければいけないか。
 *
 * ここを「全部忘れる」にしていたころ、いちばん多い形でつまずいていた。
 *
 *     asr  x25, x23, #7
 *     ldrsb w8, [sp, #0x6f]
 *     tbz  w8, #0x1f, +3          ← 後片付けを飛ばすだけの分岐
 *     ldr  x0, [sp, #0x58]
 *     bl   _ZdlPv
 *     add  x25, x25, x23, lsr #63 ← ここが合流点。割り算はここで完成する
 *
 * 飛ばされる 2 行は x25 も x23 も触らない。つまり **どちらの道を通っても
 * x25 と x23 は同じ**で、忘れる理由がない。それでも全部忘れていたので、
 * 割り算が 1 つに戻らず「上位を取って 7 ずらす」という無意味な行が残っていた。
 *
 * 飛ばされうる範囲を求めて、そこで書き換えられるレジスタだけを忘れる。
 * 後ろへ戻る分岐（ループ）や、飛び先を追えない分岐が混ざっていたら、
 * 分からないので全部忘れる（安全側）。
 */
function joinInfo(model, insns) {
  const out = new Map();
  const blocks = (model && model.basicBlocks) || [];
  const joinRows = blocks.filter((b) => b.isJoin).map((b) => b.startRow);
  // Such a block is entered from somewhere unknown, never from the block printed
  // above it, so no register value may be carried into it.
  for (const row of blocksWithoutDirectEntry(model)) out.set(row, { all: true });
  if (!joinRows.length) return out;

  const rowOf = new Map();          // 行番号 → insns の添字
  const rowAt = new Map();          // アドレス → 行番号
  insns.forEach((insn, i) => {
    rowOf.set(insn.row, i);
    if (insn.address != null) rowAt.set(insn.address.toString(), insn.row);
  });

  /* どの行から、どの行へ跳んでいるか。 */
  const sources = new Map();
  let hasIndirect = false;
  for (const insn of insns) {
    if (!insn.isBranch || insn.isCall || insn.isReturn) continue;
    if (insn.branchTarget == null) { hasIndirect = true; continue; }
    const target = rowAt.get(insn.branchTarget.toString());
    if (target == null) continue;                 // 関数の外へ跳んでいる
    if (!sources.has(target)) sources.set(target, []);
    sources.get(target).push(insn.row);
  }

  /* 各行が書き換えるレジスタ（呼び出しは壊すレジスタも含める）。 */
  const kills = insns.map((insn) => {
    const set = new Set(insn.writes);
    if (insn.isCall) {
      for (let a = 0; a <= 17; a++) set.add('x' + a);
      for (let a = 0; a <= 7; a++) set.add('v' + a);
      for (let a = 16; a <= 31; a++) set.add('v' + a);
    }
    return set;
  });

  /* 自然ループ判定用の基本ブロック前任集合 preds を構築する（間接分岐なし時）。 */
  const blockOfRow = new Map();
  const blockInsns = [];
  const preds = [];
  if (!hasIndirect && blocks.length > 0) {
    for (let bi = 0; bi < blocks.length; bi++) {
      blockInsns.push([]);
      preds.push(new Set());
    }
    const sortedBlocks = blocks
      .map((b, bi) => ({ bi, start: b.startRow, end: b.endRow }))
      .sort((x, y) => x.start - y.start || x.end - y.end || x.bi - y.bi);
    for (let i = 0; i < insns.length; i++) {
      const r = insns[i].row;
      let l = 0, h = sortedBlocks.length - 1, cand = -1;
      while (l <= h) {
        const m = (l + h) >> 1;
        if (sortedBlocks[m].start <= r) { cand = m; l = m + 1; }
        else h = m - 1;
      }
      for (let k = cand; k >= 0 && sortedBlocks[k].start <= r; k--) {
        if (r <= sortedBlocks[k].end) {
          const bi = sortedBlocks[k].bi;
          blockOfRow.set(r, bi);
          blockInsns[bi].push(i);
          break;
        }
      }
    }
    for (let bi = 0; bi < blocks.length; bi++) {
      const idxs = blockInsns[bi];
      let term = null;
      for (let k = idxs.length - 1; k >= 0; k--) {
        const insn = insns[idxs[k]];
        if (insn && !insn.data) { term = insn; break; }
      }
      // ブロック内の直接分岐エッジをすべて前任集合に反映する
      for (let k = 0; k < idxs.length; k++) {
        const insn = insns[idxs[k]];
        if (!insn || !insn.isBranch || insn.isCall || insn.isReturn || insn.branchTarget == null) continue;
        const tRow = rowAt.get(insn.branchTarget.toString());
        if (tRow == null) continue;
        const tBi = blockOfRow.get(tRow);
        if (tBi != null) preds[tBi].add(bi);
      }
      // フォールスルーエッジ
      const fallsThrough = !term || (!term.isReturn && !term.isTailCall && (!term.isBranch || term.isCall || term.isConditional));
      if (fallsThrough && bi + 1 < blocks.length) {
        preds[bi + 1].add(bi);
      }
    }
  }

  for (const row of joinRows) {
    const from = sources.get(row) || [];
    if (!from.length || hasIndirect) { out.set(row, { all: true }); continue; }
    let lo = row;
    let hi = row;
    let backwards = false;
    for (const s of from) {
      if (s >= row) { backwards = true; hi = Math.max(hi, s); }
      lo = Math.min(lo, s);
    }
    if (backwards) {
      const hdrBi = blockOfRow.get(row);
      let irreducible = hdrBi == null;
      const loopBlocks = new Set();
      if (!irreducible) {
        loopBlocks.add(hdrBi);
        const queue = [];
        for (const s of from) {
          if (s < row) continue;
          const srcBi = blockOfRow.get(s);
          if (srcBi == null) { irreducible = true; break; }
          if (srcBi === 0 && hdrBi !== 0) { irreducible = true; break; }
          if (!loopBlocks.has(srcBi)) {
            loopBlocks.add(srcBi);
            queue.push(srcBi);
          }
        }
        while (queue.length > 0 && !irreducible) {
          const cur = queue.shift();
          if (cur === 0 && hdrBi !== 0) { irreducible = true; break; }
          for (const p of preds[cur]) {
            if (p === hdrBi) continue;
            if (p === 0 && hdrBi !== 0) { irreducible = true; break; }
            if (!loopBlocks.has(p)) {
              loopBlocks.add(p);
              queue.push(p);
            }
          }
        }
      }
      const loopWritten = new Set();
      let fwdOk = true;
      if (!irreducible) {
        for (const bi of loopBlocks) {
          for (const idx of blockInsns[bi]) {
            for (const k of kills[idx]) loopWritten.add(k);
          }
        }
        if (lo < row) {
          const fa = rowOf.get(lo), fb = rowOf.get(row);
          if (fa == null || fb == null || fb - fa > 400) {
            fwdOk = false;
          } else {
            for (let i = fa; i < fb; i++) for (const k of kills[i]) loopWritten.add(k);
          }
        }
      } else {
        const a = rowOf.get(row), b = rowOf.get(hi);
        if (a != null && b != null) {
          for (let i = a; i <= b; i++) for (const k of kills[i]) loopWritten.add(k);
        }
      }
      out.set(row, { all: true, loopWritten, preserveConst: !irreducible && fwdOk });
      continue;
    }
    const a = rowOf.get(lo), b = rowOf.get(row);
    if (a == null || b == null || b - a > 400) { out.set(row, { all: true }); continue; }
    const killed = new Set();
    for (let i = a; i < b; i++) for (const k of kills[i]) killed.add(k);
    out.set(row, { all: false, killed });
  }
  return out;
}

/** その式は「スタックの番地そのもの」を含んでいるか。 */
function escapesStack(n) {
  let hit = false;
  walk(n, (x) => {
    if (x.k === 'reg' && (x.reg === 'sp' || x.reg === 'x29')) hit = true;
  });
  return hit;
}

/** w レジスタとして読む＝下 32 ビットだけ。 */
function narrow32(v) {
  if (!v) return v;
  if (v.k === 'const') return constNode(v.v & 0xffffffffn);
  if (v.k === 'un' && v.op === 'uxt32') return v;
  return un('uxt32', v);
}

function nzcvForConstants(flags) {
  if (!flags || !flags.a || !flags.b) return null;
  const av = constOf(flags.a), bv = constOf(flags.b);
  if (av == null || bv == null) return null;
  const bits = Math.max(1, Math.min(64, Number(flags.bits) || 64));
  const width = BigInt(bits), mask = (1n << width) - 1n, sign = 1n << (width - 1n);
  const a = BigInt.asUintN(bits, av), b = BigInt.asUintN(bits, bv);
  let result = 0n, c = false, v = false;
  if (flags.op === 'adds' || flags.op === 'cmn') {
    const full = a + b; result = full & mask; c = full > mask; v = ((~(a ^ b) & (a ^ result) & sign) !== 0n);
  } else if (flags.op === 'subs' || flags.op === 'cmp' || flags.op === 'negs') {
    result = (a - b) & mask; c = a >= b; v = (((a ^ b) & (a ^ result) & sign) !== 0n);
  } else if (flags.op === 'ands' || flags.op === 'tst') {
    result = a & b;
  } else if (flags.op === 'bics') {
    result = a & ((~b) & mask);
  } else return null;
  return { n:(result & sign) !== 0n, z:result === 0n, c, v };
}

function conditionFromNzcv(f, cc) {
  if (!f || !cc) return null;
  const { n,z,c,v } = f;
  switch (cc) {
    case 'eq': return z; case 'ne': return !z;
    case 'cs': case 'hs': return c; case 'cc': case 'lo': return !c;
    case 'mi': return n; case 'pl': return !n; case 'vs': return v; case 'vc': return !v;
    case 'hi': return c && !z; case 'ls': return !c || z;
    case 'ge': return n === v; case 'lt': return n !== v;
    case 'gt': return !z && n === v; case 'le': return z || n !== v;
    case 'al': case 'nv': return true; default: return null;
  }
}

function compareCompatible(flags) {
  if (!flags || !flags.a || !flags.b) return null;
  if (['cmp','subs','negs','fcmp','fcmpe'].includes(flags.op)) {
    return { op: flags.op, a: flags.a, b: flags.b, bits: Math.max(1, Math.min(64, Number(flags.bits) || 64)) };
  }
  return null;
}

function flagConditionNode(flags, cc) {
  if (!flags || !flags.a || !flags.b || !cc) return null;
  if (!['adds','cmn','ands','tst','bics','adcs','sbcs','ngcs'].includes(flags.op)) return null;
  return node('flagcond', { cc, producer:flags.op, bits:Math.max(1, Math.min(64, Number(flags.bits) || 64)), a:flags.a, b:flags.b, semantics:'aarch64-nzcv-exact' });
}

function selectNode(insn, row, valueOf, bits, flags) {
  const ops = insn.ops;
  const ccOp = ops.length ? ops[ops.length - 1] : null;
  const cond = ccOp && ccOp.k === 'cond' ? ccOp.text : null;
  const base = String(insn.mnemonic).toLowerCase();
  const cmp = compareCompatible(flags);
  const predicate = cmp ? null : flagConditionNode(flags, cond);
  const known = conditionFromNzcv(nzcvForConstants(flags), cond);
  if (base === 'cset' || base === 'csetm') {
    const on = constNode(base === 'csetm' ? -1n : 1n);
    if (known != null) return known ? on : ZERO;
    return node('sel', { cc:cond, cmp, predicate, a:on, b:ZERO });
  }
  const a = valueOf(ops[1], row, bits);
  const b = ops[2] && ops[2].k !== 'cond' ? valueOf(ops[2], row, bits) : a;
  if (base === 'cinc') {
    const inc = bin('add', a, constNode(1n), bits);
    if (known != null) return known ? inc : a;
    return node('sel', { cc:cond, cmp, predicate, a:inc, b:a });
  }
  if (base === 'cinv') {
    const inv = un('not', a);
    if (known != null) return known ? inv : a;
    return node('sel', { cc:cond, cmp, predicate, a:inv, b:a });
  }
  if (base === 'cneg') {
    const neg = un('neg', a);
    if (known != null) return known ? neg : a;
    return node('sel', { cc:cond, cmp, predicate, a:neg, b:a });
  }
  let alt = b;
  if (base === 'csinc') alt = bin('add', b, constNode(1n), bits);
  else if (base === 'csinv') alt = un('not', b);
  else if (base === 'csneg') alt = un('neg', b);
  if (known != null) return known ? a : alt;
  if (same(a, alt)) return a;
  const mm = minMaxOf(cond, cmp, a, alt);
  if (mm) return mm;
  return node('sel', { cc:cond, cmp, predicate, a, b:alt });
}

/** cond ? a : b が min / max の形になっていれば、その 1 つのノードにする。 */
function minMaxOf(cc, cmp, a, b) {
  if (!cc || !cmp || !cmp.a || !cmp.b) return null;
  const isFp = cmp.op === 'fcmp' || cmp.op === 'fcmpe';
  const LOW = { lt: 'min', le: 'min', gt: 'max', ge: 'max', lo: 'umin', ls: 'umin', hi: 'umax', hs: 'umax' };
  const op = LOW[cc];
  if (!op) return null;
  if (isFp && (op === 'umin' || op === 'umax')) return null;
  const flip = { min: 'max', max: 'min', umin: 'umax', umax: 'umin' };
  const isSigned32 = (op === 'min' || op === 'max') && cmp.bits === 32 && cmp.op !== 'fcmp' && cmp.op !== 'fcmpe';
  const signed32 = (x) => (isSigned32 && constOf(x) == null ? un('sxt32', stripPatternUxt32(x)) : x);
  /* 「小さければ左」なら min、「小さければ右」なら max（大小が入れ替わる）。 */
  if (same(cmp.a, a) && same(cmp.b, b)) return node('bin', { op, a: signed32(a), b: signed32(b) });
  if (same(cmp.a, b) && same(cmp.b, a)) return node('bin', { op: flip[op], a: signed32(b), b: signed32(a) });
  return null;
}

/* ────────────────────────────────────────────────────────────
   仕上げ: 魔法数の割り算をたたむ
   ────────────────────────────────────────────────────────────

   ここは値グラフを作ったあとに、木の形として当てる。
   3 命令にまたがるうえ、途中の形が何通りもあるので、
   組み立ての最中に当てるより、できあがった木を見た方が確実。 */

/**
 * 式の中の「魔法数による割り算」を、ふつうの割り算に戻す。
 * 当てはまらなければ元の木をそのまま返す（無理に当てない）。
 */
export function foldMagic(n, depth, memo = new Map()) {
  if (!n || (depth || 0) > MAX_DEPTH) return n;
  if (memo.has(n)) return memo.get(n);
  const d = (depth || 0) + 1;
  let res = n;

  if (n.k === 'bin') {
    if (n.op === 'add') {
      const fixed = signFix(n.a, n.b, n.bits) || signFix(n.b, n.a, n.bits);
      if (fixed) { memo.set(n, fixed); return fixed; }
    }
    const a = foldMagic(n.a, d, memo), b = foldMagic(n.b, d, memo);
    const cur = (a === n.a && b === n.b) ? n : { ...n, a, b };
    const solo = soloMagic(cur);
    res = solo || cur;
  } else if (n.k === 'un') {
    const a = foldMagic(n.a, d, memo);
    res = a === n.a ? n : un(n.op, a);
  } else if (n.k === 'sel') {
    const a = foldMagic(n.a, d, memo), b = foldMagic(n.b, d, memo);
    res = (a === n.a && b === n.b) ? n : node('sel', { cc: n.cc, a, b, cmp: n.cmp, predicate: n.predicate });
  } else if (n.k === 'mem' && n.index) {
    const idx = foldMagic(n.index, d, memo);
    res = idx === n.index ? n : Object.assign({}, n, { index: idx });
  }
  memo.set(n, res);
  return res;
}

/** 右へずらす連なりを 1 つにまとめる。`(X >> 32) >> 5` は `X >> 37`。 */
function unwrapShift(n) {
  if (!n || n.k !== 'bin' || (n.op !== 'shr' && n.op !== 'sar')) return null;
  const expectedOp = n.op, bits = n.bits || 64;
  let inner = n, shift = 0n;
  while (inner && inner.k === 'bin' && inner.op === expectedOp && (inner.bits || 64) === bits) {
    const k = constOf(inner.b);
    if (k == null || k <= 0n || k >= BigInt(bits)) break;
    shift += k;
    inner = inner.a;
    if (shift >= BigInt(bits)) return null;
  }
  return shift > 0n ? { inner, shift } : null;
}

function directPositiveSignedHigh(n) {
  if (!n || n.k !== 'bin' || n.op !== 'smulh' || (n.bits || 64) !== 64) return null;
  const hi = magicHigh(n);
  return hi && hi.m > 0n && hi.m < (1n << 63n) ? hi : null;
}

function plainIntegerLeaf(n) {
  return (n?.k === 'arg' || n?.k === 'reg') &&
    !n.prevDef && !n.cutDef && !n.clobberedReg && !n.highProductSnapshot;
}

function stableSignedDividend(n) {
  return plainIntegerLeaf(n) || (n?.k === 'reg' && n.highProductSnapshot &&
    n.highProductPinnedCarrier && !n.cutDef);
}

function stableNonnegativeSignedDividend(n) {
  if (n?.k !== 'bin' || (n.bits || 64) !== 64) return false;
  const stableInput = x => x?.k === 'arg' && plainIntegerLeaf(x);
  const a = constOf(n.a), b = constOf(n.b);
  const maskOK = mask => mask != null && mask >= 0n && mask <= 0x7fffffffffffffffn;
  // A 64-bit AND with a cleared top bit, or a nonzero full-width
  // logical right shift, is nonnegative without inspecting the argument.
  if (n.op === 'and') return (stableInput(n.a) && maskOK(b)) || (stableInput(n.b) && maskOK(a));
  return n.op === 'shr' && stableInput(n.a) && b != null && b >= 1n && b <= 63n;
}

/** 符号直しの付かない、素の「掛けてずらす」割り算。 */
function soloMagic(n) {
  if (!n || n.k !== 'bin') return null;
  // An arithmetic shift is floor division; it only agrees with truncation
  // here when the full signed dividend is proven nonnegative by UXTW.
  if (n.op === 'sar') {
    const u = (n.bits || 64) === 64 ? unwrapShift(n) : null;
    if (u?.inner?.selfClobberedInput) return null;
    const hi = u && directPositiveSignedHigh(u.inner);
    if (!hi) return null;
    // An eager rewrite may make both the quotient and a later correction
    // use the same dividend. Only re-read stable named storage; never
    // expand a load, call, register cut, or other hidden producer.
    if (hi.n?.k === 'un' && hi.n.op === 'uxt32') {
      if (!plainIntegerLeaf(stripPatternUxt32(hi.n.a))) return null;
      return asMagicDivision(u.inner, u.shift, 'sdiv');
    }
    if (stableNonnegativeSignedDividend(hi.n)) return asMagicDivision(u.inner, u.shift, 'sdiv');
    if (!stableSignedDividend(hi.n)) return null;
    const div = asMagicDivision(u.inner, u.shift, 'sdiv');
    if (!div) return null;
    // The proven reciprocal rounds down one more than truncation on every
    // negative input, including exact negative multiples of the divisor.
    return bin('sub', div, bin('shr', hi.n, constNode(63n), 64), 64);
  }
  if (n.op !== 'shr') return null;
  const u = unwrapShift(n);
  if (!u) return null;
  const signedProduct = magicProduct(u.inner);
  if (signedProduct?.n?.op === 'sxt64') return null;
  if (u.inner.op === 'smulh' || (u.inner.op === 'add' &&
      (u.inner.a?.op === 'smulh' || u.inner.b?.op === 'smulh'))) return null;
  return asMagicDivision(u.inner, u.shift, 'udiv');
}

function boundedDiagnosticExtensions(n, all = false) {
  let current = n, steps = 0;
  while (current?.k === 'un' && (all ? /^(sxt|uxt)/.test(current.op) : current.op === 'uxt32')) {
    if (steps++ >= MAX_NODES) return null;
    current = current.a;
  }
  return current;
}

// Diagnostic classes describe retained expression shape, not permission
// to evaluate a derived operand twice or to change its C arithmetic.
function signedDivisionCarrierKind(n) {
  if (n?.k === 'reg' && n.highProductSnapshot && n.highProductPinnedCarrier) return 'pinned-direct';
  if (stableNonnegativeSignedDividend(n) || (n?.k === 'un' && n.op === 'uxt32' &&
      plainIntegerLeaf(boundedDiagnosticExtensions(n.a)))) return 'known-nonnegative-pure';
  const done = new Set(), active = new Set();
  const isPure = x => {
    if (!x || active.has(x) || x.prevDef || x.cutDef || x.clobberedReg) return false;
    if (done.has(x)) return true;
    if (done.size + active.size >= 32) return false;
    if (x.k === 'const' || (x.k === 'arg' && plainIntegerLeaf(x))) {
      done.add(x);
      return true;
    }
    active.add(x);
    let ok = false;
    if (x.k === 'bin' && (x.bits || 64) === 64 &&
        ['add', 'sub', 'mul', 'and', 'or', 'xor', 'shl', 'shr', 'sar'].includes(x.op)) {
      ok = isPure(x.a) && isPure(x.b);
    } else if (x.k === 'un' && ['sxt8', 'sxt16', 'sxt32', 'uxt8', 'uxt16', 'uxt32'].includes(x.op)) {
      ok = isPure(x.a);
    }
    active.delete(x);
    if (ok) done.add(x);
    return ok;
  };
  return isPure(n) ? 'other-pure' : 'opaque/effectful';
}

// Optional diagnostic only: compare the historical direct signed shape on the
// retained node, without marking it as a division or deciding what an input does.
// The inferred literal only stays inside the matcher for correlation.
export function diagnoseDirectSignedDivision(n) {
  if (n?.k !== 'bin') return null;
  const oldCandidate = shifted => {
    if (shifted?.k !== 'bin' || shifted.op !== 'sar' || (shifted.bits || 64) !== 64) return null;
    const unwrapped = unwrapShift(shifted);
    const high = unwrapped && directPositiveSignedHigh(unwrapped.inner);
    if (!high) return null;
    const divisor = divisorFromMagic(high.m, unwrapped.shift, 64);
    return divisor ? { ...unwrapped, high, divisor } : null;
  };
  const roundOK = candidate => asMagicDivision(candidate.inner, candidate.shift, 'sdiv') != null;
  if (n.op === 'sar') {
    const d = oldCandidate(n);
    if (!d || !boundedDiagnosticExtensions(d.high.n) || soloMagic(n)) return null;
    const reason = d.inner.selfClobberedInput ? 'self-clobbered-input'
      : !roundOK(d) ? 'rounding-bound'
      : d.high.n?.op === 'uxt32' ? 'nonnegative-derived'
      : 'uncorrected-signed-floor';
    return { divisor: d.divisor, reason, carrierKind: signedDivisionCarrierKind(d.high.n) };
  }
  if (n.op === 'add') {
    for (const [rawShifted, rawSign] of [[n.a, n.b], [n.b, n.a]]) {
      const shifted = boundedDiagnosticExtensions(rawShifted), sign = boundedDiagnosticExtensions(rawSign);
      const d = oldCandidate(shifted);
      if (!d || sign?.k !== 'bin' || sign.op !== 'shr' ||
          ![31n, 63n].includes(constOf(sign.b)) ||
          !same(d.inner, boundedDiagnosticExtensions(sign.a, true)) ||
          signFix(rawShifted, rawSign, n.bits)) continue;
      const reason = d.inner.selfClobberedInput ? 'self-clobbered-input'
        : roundOK(d) ? 'correction-width-identity'
        : 'rounding-bound';
      return { divisor: d.divisor, reason, carrierKind: signedDivisionCarrierKind(d.high.n) };
    }
  }
  return null;
}

function stripPatternUxt32(n) {
  let cur = n;
  while (cur && cur.k === 'un' && cur.op === 'uxt32') cur = cur.a;
  return cur;
}

/** `(X >> s) + (X >>> 63)` の形なら、X を割り算として読み直す。 */
function signFix(shifted, signBit, addBits) {
  // These exact full-width subjects all have zero sign bit after a
  // proved nonnegative dividend divided by a positive signed literal.
  if ((addBits || 64) === 64 && shifted?.k === 'bin' && shifted.op === 'sdiv' &&
      (shifted.bits || 64) === 64 && stableNonnegativeSignedDividend(shifted.a) &&
      (constOf(shifted.b) || 0n) > 0n && constOf(shifted.b) <= 0x7fffffffffffffffn &&
      signBit?.k === 'bin' && signBit.op === 'shr' && (signBit.bits || 64) === 64 &&
      constOf(signBit.b) === 63n) {
    const high = directPositiveSignedHigh(signBit.a);
    if (signBit.a === shifted || signBit.a === shifted.a || high?.n === shifted.a) return shifted;
  }
  // A normalized full-width signed floor quotient already contains the
  // negative adjustment. Cancel it only for the same captured sign bit.
  if ((addBits || 64) === 64 && shifted?.k === 'bin' && shifted.op === 'sub' &&
      (shifted.bits || 64) === 64 && signBit?.k === 'bin' && signBit.op === 'shr' &&
      (signBit.bits || 64) === 64 && constOf(signBit.b) === 63n) {
    const div = shifted.a, bias = shifted.b, d = constOf(shifted.a?.b);
    if (div?.k === 'bin' && div.op === 'sdiv' && (div.bits || 64) === 64 &&
        d != null && d >= 2n && d <= 0x7fffffffffffffffn && stableSignedDividend(div.a) &&
        bias?.k === 'bin' && bias.op === 'shr' && (bias.bits || 64) === 64 &&
        bias.a === div.a && constOf(bias.b) === 63n) {
      const highWithSameSign = directPositiveSignedHigh(signBit.a);
      if (signBit.a === div.a || signBit.a === shifted || highWithSameSign?.n === div.a) return div;
    }
  }
  // The signed high product is already the floor when the reciprocal does
  // not require an extra shift. Accept only correction from this exact,
  // full-width high product and keep the same signed reciprocal proof.
  if ((addBits || 64) === 64 && signBit?.k === 'bin' && signBit.op === 'shr' &&
      (signBit.bits || 64) === 64 && constOf(signBit.b) === 63n && signBit.a === shifted) {
    const high = directPositiveSignedHigh(shifted);
    if (high && plainIntegerLeaf(high.n)) {
      const div = asMagicDivision(shifted, 0n, 'sdiv');
      if (div) return div;
    }
  }
  const inputShifted = shifted, inputSignBit = signBit;
  shifted = stripPatternUxt32(shifted);
  signBit = stripPatternUxt32(signBit);
  // A register cut for size still holds its definition; keep width conversions intact.
  if (signBit?.k === 'reg' && signBit.cutDef) signBit = signBit.cutDef;
  // A 32-bit add ignores the upper half, so the zero extension of a W-register write does not matter there.
  if (shifted?.k === 'reg' && shifted.cutDef) shifted = addBits === 32 ? stripPatternUxt32(shifted.cutDef) : shifted.cutDef;
  if (!shifted || !signBit) return null;
  if (shifted.k !== 'bin' || (shifted.op !== 'sar' && shifted.op !== 'mul')) return null;
  if (signBit.k !== 'bin' || signBit.op !== 'shr') return null;
  const w = constOf(signBit.b);
  if (w !== BigInt((signBit.bits || 64) - 1)) return null;

  // 右へずらしている側の中身と、ずらし幅
  let inner = shifted, shift = 0n;
  if (shifted.op === 'sar') {
    const s = constOf(shifted.b);
    if (s == null || s <= 0n || s >= BigInt(shifted.bits || 64)) return null;
    inner = stripPatternUxt32(shifted.a); shift = s;
  } else {
    // shl → mul に直したあとに sar が消えている形は扱わない
    return null;
  }
  /*
   * ずらしが 2 命令に割れている形。こちらのほうがよく出る。
   *
   *   smull x8, w8, w23        ; 64 ビットの積
   *   lsr   x10, x8, #0x20     ; 上位 32 ビットを取り出す
   *   add   w1, w8, w10, asr #5 ; そこからさらに 5 ずらす
   *
   * 合わせて 37 ずらしたのと同じ。ここをつなげないと、
   * いちばん普通の「100 で割る」が 1 つも戻せない。
   */
  const chain = unwrapShift(inner);
  if (chain) {
    // Only LSR64 #32 followed by ASR32 reinterprets the extracted high word
    // with its original sign. LSR64 followed by ASR64 has lost that sign.
    if (inner.op !== shifted.op || (inner.bits || 64) !== (shifted.bits || 64)) {
      if (inner.op !== 'shr' || (inner.bits || 64) !== 64 || shifted.bits !== 32 ||
          constOf(inner.b) !== 32n || chain.shift !== 32n) return null;
      // ASR W zero-extends into X; only a 32-bit add ignores that upper half.
      if (addBits !== 32) return null;
    } else if (shifted.bits === 32) return null;
    inner = chain.inner; shift += chain.shift;
  } else if (shifted.bits === 32) return null;
  const sameShiftSign = shifted.op === 'sar' &&
    (shifted.bits || 64) === (signBit.bits || 64) &&
    same(shifted, signBit.a);
  // With a positive signed multiplier, the high half's sign is exactly
  // the original signed dividend's sign. Accept that same full-width
  // dividend as the correction source, but not a W alias or an add-self.
  const hi = shifted === inputShifted && signBit === inputSignBit &&
    shifted.a === inner && (addBits || 64) === 64 && (shifted.bits || 64) === 64 &&
    (signBit.bits || 64) === 64 && w === 63n ? directPositiveSignedHigh(inner) : null;
  const sameDividendSign = hi != null && hi.n === signBit.a;
  if (!same(inner, signBit.a) && !sameShiftSign && !sameDividendSign) return null;

  const product = w === 63n && shift >= 32n && shift <= 63n ? magicProduct(inner) : null;
  if (product && product.m >= -0x80000000n && product.m < 0n
      && product.n?.op === 'sxt64' && product.n.a?.op === 'sxt32') {
    const magnitude = -product.m;
    const divisor = divisorFromMagic(magnitude, shift - 32n, 32);
    const scale = 1n << shift;
    // The approximation must not cross the next integer anywhere in the signed input range.
    if (divisor && magnitude * divisor > scale &&
        (magnitude * divisor - scale) * (1n << 31n) < scale) {
      return un('neg', bin('sdiv', product.n, constNode(divisor), 64));
    }
  }
  const div = asMagicDivision(inner, shift);
  if (div) return div;
  /* Post-shift sign-bit addition `(x >> shift) + (x >>> 63)` is not equivalent
   * to signed division `x / (1 << shift)` for negative multiples of `2^shift`. */
  return null;
}

/** smull で作った 64 ビットの積（`n * 大きな定数`）なら、掛けられた値。 */
function magicProduct(n) {
  if (!n || n.k !== 'bin' || n.op !== 'mul') return null;
  /*
   * 魔法数はいつも 2^30 級とは限らない。÷1000 の 32 ビット形は 0x10624DD3
   * （2^28 くらい）で、2^30 で切っていたころ、この形の符号直しだけが
   * `+ ((int32)x8 * 0x10624DD3 >> 63)` として行に残っていた。
   * どのみち「同じ値を割っている割り算が隣にある」ことを確かめてから落とすので、
   * ここは広めに取ってよい。
   */
  const big = (v) => v != null && (v > 0x1000000n || v < -0x1000000n);
  const cb = constOf(n.b), ca = constOf(n.a);
  if (big(cb)) return { m: cb, n: n.a };
  if (big(ca)) return { m: ca, n: n.b };
  return null;
}

function dropSignExt(n) {
  let cur = n;
  while (cur && cur.k === 'un' && /^(sxt|uxt)/.test(cur.op)) cur = cur.a;
  return cur;
}

/**
 * 「魔法数を掛けて上位を取った値」を、割り算に戻す。
 *
 * 形は 3 通りある。
 *   smulh(n, M)                    → 上位 64。 幅 64
 *   smulh(n, M) + n                → M が 2^63 以上のときの補正つき
 *   n * M（64 ビットの積） >> 32   → smull で作った 64 ビットの積
 */
function asMagicDivision(inner, shift, op) {
  const kind = op || 'sdiv';
  if (!inner) return null;
  /*
   * A signed sign-fixed quotient equals truncating division only if the magic
   * overshoots 2^(width+shift) by a small positive amount. An exact product
   * (delta 0) adds 1 for negative multiples; a large delta crosses the next integer.
   */
  const signedRoundingOk = (m, d, width, s) => {
    if (kind !== 'sdiv') return true;
    const p = 1n << (BigInt(width) + BigInt(s));
    const delta = m * d - p;
    // The bound is reached only at the minimum input, where the floor and the sign bit still give the quotient.
    return delta > 0n && delta * (1n << BigInt(width - 1)) <= p;
  };

  // smulh(n, M) [+ n]
  let core = inner, plusSelf = false;
  if (core.k === 'bin' && core.op === 'add') {
    const hi = magicHigh(core.a), other = core.b;
    if (hi && same(dropSignExt(hi.n), dropSignExt(other))) { core = core.a; plusSelf = true; }
    else {
      const hi2 = magicHigh(core.b);
      if (hi2 && same(dropSignExt(hi2.n), dropSignExt(core.a))) { core = core.b; plusSelf = true; }
    }
  }
  const hi = magicHigh(core);
  if (hi) {
    if (core.selfClobberedInput) return null;
    // New full-width snapshots only admit the direct signed path below,
    // whose width and rounding are proved. Do not extend the weaker
    // unsigned or add-self recognizers to a previously unreachable shape.
    if (hi.n?.highProductSnapshot && (kind !== 'sdiv' || plusSelf || core.op !== 'smulh')) return null;
    let m = hi.m;
    if (plusSelf || kind === 'udiv') {
      // 補正つき・または符号なし umulh ＝ 魔法数は符号なしで読む
      if (m < 0n) m = BigInt.asUintN(64, m);
    } else if (m < 0n) return null;
    const d = divisorFromMagic(m, shift, 64);
    // The signed bound holds only for a signed high product.
    if (d && !plusSelf && kind === 'sdiv' && core.op !== 'smulh') return null;
    if (d && !plusSelf && !signedRoundingOk(m, d, 64, shift)) return null;
    return d ? bin(kind, hi.n, constNode(d), 64) : null;
  }

  // 64 ビットの積を s だけずらしている（smull の結果）
  if (core.k === 'bin' && core.op === 'mul' && shift >= 32n) {
    // A signed fold needs a dividend proven to be a sign-extended 32-bit value (SMULL, not UMULL or MUL).
    const sext32 = (x) => x?.k === 'un' && (x.op === 'sxt32' || (x.op === 'sxt64' && x.a?.k === 'un' && x.a.op === 'sxt32'));
    if (kind === 'sdiv' && !sext32(core.a) && !sext32(core.b)) return null;
    const c = constOf(core.b);
    const n = core.a;
    if (c != null && c > 0n) {
      const d = divisorFromMagic(c, shift - 32n, 32);
      if (d && signedRoundingOk(c, d, 32, shift - 32n)) return bin(kind, n, constNode(d), 64);
    }
    const c2 = constOf(core.a);
    if (c2 != null && c2 > 0n) {
      const d = divisorFromMagic(c2, shift - 32n, 32);
      if (d && signedRoundingOk(c2, d, 32, shift - 32n)) return bin(kind, core.b, constNode(d), 64);
    }
  }
  return null;
}

/** smulh / umulh の形なら、掛けた相手（魔法数）と掛けられた値。 */
function magicHigh(n) {
  if (!n || n.k !== 'bin') return null;
  if (n.op !== 'smulh' && n.op !== 'umulh') return null;
  const cb = constOf(n.b), ca = constOf(n.a);
  if (cb != null) return { m: cb, n: n.a };
  if (ca != null) return { m: ca, n: n.b };
  return null;
}

/* ────────────────────────────────────────────────────────────
   文字にする
   ──────────────────────────────────────────────────────────── */

const PREC = {
  min: 14, max: 14, umin: 14, umax: 14,
  or: 4, xor: 5, and: 6, shl: 8, shr: 8, sar: 8, ror: 8,
  add: 9, sub: 9, adc: 9, sbc: 9, fadd: 9, fsub: 9, mul: 10, fmul: 10, fdiv: 10, sdiv: 10, udiv: 10, smod: 10, umod: 10, srem: 10, urem: 10,
  smulh: 10, umulh: 10,
};
const SYM = {
  add: '+', sub: '-', adc: '+', sbc: '-', fadd: '+', fsub: '-', mul: '*', fmul: '*', fdiv: '/', sdiv: '/', udiv: '/', smod: '%', umod: '%', srem: '%', urem: '%',
  and: '&', or: '|', xor: '^', shl: '<<', shr: '>>', sar: '>>',
};

function hexOf(v) {
  const neg = v < 0n;
  const a = neg ? -v : v;
  if (a < 4096n) return (neg ? '-' : '') + a.toString(10);
  return (neg ? '-0x' : '0x') + a.toString(16).toUpperCase();
}

/**
 * 式を C 風の文字列にする。
 *
 * @param {object} n
 * @param {object} [opts]
 *   nameOf(node)  そのノードに人が付けた名前があれば返す（フィールド名など）
 *   symbolFor(addr)
 *   maxLen        これを超えたら「…」で止める
 */
const DEFAULT_MAX_RENDER_CHARS = 65536;

export function render(n, opts) {
  const o = opts || {};
  const maxLen = Number.isFinite(o.maxLen) && o.maxLen > 0 ? Math.floor(o.maxLen) : 0;
  const hardLimit = maxLen || DEFAULT_MAX_RENDER_CHARS;
  const budget = { remaining: Math.max(hardLimit, 256), chars: 0, maxChars: hardLimit, truncated: false };
  const out = emit(n, 0, { ...o, _budget: budget }, 0);
  // PR #9993 B4 / 337: maxLen=1 or 2 must not produce a three-character
  // ellipsis. Keep the existing marker and prefix at ordinary widths.
  if (out.length > hardLimit) {
    return hardLimit < 3 ? '.'.repeat(hardLimit) : out.slice(0, hardLimit - 3) + '...';
  }
  return out;
}

function emit(n, prec, o, depth) {
  if (!n) return '0 /* unknown */';
  if (depth > MAX_DEPTH) return '0 /* truncated */';
  if (o._budget) {
    if (o._budget.remaining <= 0 || o._budget.chars >= o._budget.maxChars) {
      o._budget.truncated = true;
      return '...';
    }
    o._budget.remaining -= 1;
  }
  if (o.nameOf) {
    const custom = o.nameOf(n);
    if (custom) return custom;
  }
  switch (n.k) {
    case 'const': return hexOf(n.v);
    case 'float': return Number.isInteger(n.v) ? n.v.toFixed(1) : String(n.v);
    case 'arg': return 'a' + (n.n + 1);
    case 'reg': return n.reg;
    case 'str': return '"' + escapeText(n.text) + '"';
    case 'addr': {
      const sym = n.sym || (o.symbolFor ? o.symbolFor(n.addr) : null);
      if (sym) return '&' + sym;
      if (!n.partial && n.addr != null && n.addr >= 0x1000n) {
        return '(uintptr_t)&global_' + n.addr.toString(16).toUpperCase();
      }
      return '0x' + n.addr.toString(16).toUpperCase();
    }
    case 'mem': return emitMem(n, o, depth);
    case 'call': return emitCall(n, o, depth);
    case 'un': return emitUn(n, prec, o, depth);
    case 'sel': {
      const s = emit(n.a, 3, o, depth + 1) + ' : ' + emit(n.b, 3, o, depth + 1);
      const c = n.cmp ? condSymbol(n.cc, n.cmp, o, depth) : (n.predicate ? emitFlagCondition(n.predicate, o, depth) : (n.cc ? condSymbol(n.cc, null, o, depth) : 'cond'));
      const t = c + ' ? ' + s;
      return prec > 3 ? '(' + t + ')' : t;
    }
    case 'bin': {
      /* min / max / ror / smulh / umulh は C の中置き演算子にないので、関数の形で出す。 */
      if (n.op === 'min' || n.op === 'max' || n.op === 'umin' || n.op === 'umax'
          || n.op === 'ror' || n.op === 'smulh' || n.op === 'umulh') {
        return n.op + '(' + emit(n.a, 0, o, depth + 1) + ', ' + emit(n.b, 0, o, depth + 1) + ')';
      }
      const p = PREC[n.op] || 9;
      const bits = n.bits === 32 ? 32 : 64;
      const signedOp = n.op === 'sdiv' || n.op === 'smod' || n.op === 'srem';
      const unsignedOp = n.op === 'udiv' || n.op === 'umod' || n.op === 'urem';
      // LSL (including its small-shift-to-MUL rewrite) and integer
      // multiplication are modulo 2^width, never signed C overflow.
      // Also keep a signed arithmetic result from leaking its C type into
      // a subsequent integer add/subtract. Leave unrelated address display
      // alone; an address expression is not necessarily an integer value.
      const safeWideningMul = n.op === 'mul' && bits === 64
        && isWidenedNarrowOperand(n.a) && isWidenedNarrowOperand(n.b);
      const modular = (n.op === 'mul' && !safeWideningMul) || ((n.op === 'add' || n.op === 'sub') &&
        (hasSignedArithmeticResult(n.a) || hasSignedArithmeticResult(n.b)));
      const la = n.op === 'shr' || n.op === 'shl' || modular
        ? emitIntegerOperand(n.a, bits, false, o, depth + 1)
        : signedOp || n.op === 'sar' ? emitIntegerOperand(n.a, bits, true, o, depth + 1)
        : unsignedOp ? emitIntegerOperand(n.a, bits, false, o, depth + 1)
        : emit(n.a, p, o, depth + 1);
      if (o._budget) o._budget.chars += la?.length ?? 0;
      // In a modular operation whose left operand is already cast to uintN_t,
      // a small non-negative literal converts to that type by the usual
      // arithmetic conversions, so `(uint64_t)(x) * 5` keeps the same value.
      const rv = modular && !signedOp && !unsignedOp && constOf(n.a) == null ? constOf(n.b) : null;
      const plainLiteral = rv != null && rv >= 0n && rv <= 2147483647n;
      const rb = plainLiteral ? emit(n.b, p + 1, o, depth + 1)
        : signedOp || unsignedOp || modular
        ? emitIntegerOperand(n.b, bits, signedOp, o, depth + 1)
        : emit(n.b, p + 1, o, depth + 1);
      if (o._budget) o._budget.chars += rb?.length ?? 0;
      const t = la + ' ' + (SYM[n.op] || n.op) + ' ' + rb;
      return p < prec ? '(' + t + ')' : t;
    }
    default: return '0 /* unknown */';
  }
}

// Detect the signed expression boundary without walking whole address DAGs.
function hasSignedArithmeticResult(n) {
  return n?.k === 'bin' && ['sar', 'sdiv', 'srem', 'smod'].includes(n.op);
}

// C's usual arithmetic conversions must not choose the signedness of an
// architectural operation. Cast the complete operand, not its first token.
function emitIntegerOperand(n, bits, signed, o, depth) {
  const v = constOf(n);
  // Small literals have an int type and cannot turn a signed operation unsigned.
  // The nonliteral operand supplies the width; keep common divisors readable.
  if (signed && v != null && v >= -2147483647n && v <= 2147483647n) {
    return emit(n, 11, o, depth);
  }
  // An explicit extension to the same width and signedness already has
  // the required C type (uint32 = uint32_t, ...); do not cast it twice.
  if (n?.op === SAME_TYPE_EXTENSION[(signed ? 's' : 'u') + bits]) {
    return emit(n, 11, o, depth);
  }
  const ty = (signed ? 'int' : 'uint') + bits + '_t';
  return '(' + ty + ')(' + emit(n, 0, o, depth) + ')';
}

const SAME_TYPE_EXTENSION = { s32: 'sxt32', u32: 'uxt32', s64: 'sxt64', u64: 'uxt64' };
const NARROW_EXTENSIONS = new Set(['sxt8', 'sxt16', 'sxt32', 'uxt8', 'uxt16', 'uxt32']);

// A 64-bit product of two operands widened from at most 32 bits cannot
// overflow int64 (|x*y| <= 2^62) or uint64, so it needs no modular cast.
function isWidenedNarrowOperand(n) {
  return (n?.op === 'sxt64' || n?.op === 'uxt64') && NARROW_EXTENSIONS.has(n.a?.op);
}

function emitUn(n, prec, o, depth) {
  const inner = emit(n.a, 11, o, depth + 1);
  switch (n.op) {
    case 'neg':
      // Negating a signed minimum is undefined in C; the machine wraps.
      if (hasSignedArithmeticResult(n.a)) return '-(uint64_t)(' + inner + ')';
      return inner.startsWith('-') ? '-(' + inner + ')' : '-' + inner;
    case 'fneg': return inner.startsWith('-') ? '-(' + inner + ')' : '-' + inner;
    case 'fabs': return 'fabs(' + emit(n.a, 0, o, depth + 1) + ')';
    case 'not': return '~' + inner;
    case 'sxt8': return '(int8)' + inner;
    case 'sxt16': return '(int16)' + inner;
    case 'sxt32': return '(int32)' + inner;
    case 'uxt8': return '(uint8)' + inner;
    case 'uxt16': return '(uint16)' + inner;
    case 'uxt32': return '(uint32)' + inner;
    case 'sxt64': return '(int64)' + inner;
    case 'uxt64': return '(uint64)' + inner;
    case 'bitcast_u32_f32': return '((union { uint32_t u; float f; }){ .u = (uint32_t)(' + inner + ') }.f)';
    case 'bitcast_u64_f64': return '((union { uint64_t u; double f; }){ .u = (uint64_t)(' + inner + ') }.f)';
    case 'bitcast_f32_u32': return '((union { float f; uint32_t u; }){ .f = (float)(' + inner + ') }.u)';
    case 'bitcast_f64_u64': return '((union { double f; uint64_t u; }){ .f = (double)(' + inner + ') }.u)';
    default: void prec; return n.op + '(' + inner + ')';
  }
}

function emitMem(n, o, depth) {
  const loaded = text => n.extension === 'sign' && (n.resultBits === 32 || n.resultBits === 64)
    ? `(uint${n.resultBits}_t)(int${n.resultBits}_t)(int${n.size * 8}_t)(${text})` : text;
  if (o.memName) {
    const custom = o.memName(n);
    if (custom) return loaded(custom);
  }
  const type = typeName(n.size, n.signed);
  if (n.addr != null) {
    const sym = o.symbolFor ? o.symbolFor(n.addr) : null;
    if (sym) return loaded(sym);
    return loaded('*(' + type + ' *)0x' + n.addr.toString(16).toUpperCase());
  }
  /*
   * 住所は式として組み立ててから文字にする。そうしないと
   * `*(uint32 *)((sp - 400) + 28)` のように、足し算がほどけないまま出てしまう。
   */
  let addr = n.base || regNode(n.baseReg || 'unknown_base', n.row);
  if (n.index) addr = bin('add', addr, n.index, 64);
  if (n.disp != null && n.disp !== 0n) addr = bin('add', addr, constNode(n.disp), 64);
  return loaded('*(' + type + ' *)(' + emit(addr, 0, o, depth + 1) + ')');
}

function emitCall(n, o, depth) {
  const label = (o.callName && o.callName(n)) || n.name ||
    (n.target != null ? 'sub_' + n.target.toString(16).toUpperCase() : 'unknown_call');
  const args = (n.args || []).map((a) => emit(a.value, 0, o, depth + 1));
  return label + '(' + args.join(', ') + ')';
}

function emitFlagCondition(predicate, o, depth) {
  if (!predicate || predicate.k !== 'flagcond') return 'flag_unknown';
  const producer = String(predicate.producer || 'unknown'), bits = Number(predicate.bits || 64);
  const a = emit(predicate.a, 0, o, depth + 1), b = emit(predicate.b, 0, o, depth + 1);
  if (producer === 'cmn') {
    const sum = `(${a} + ${b})`;
    const unsignedTy = bits === 32 ? 'uint32' : 'uint64';
    const signedTy = bits === 32 ? 'int32' : 'int64';
    switch (predicate.cc) {
      case 'eq': return `((${unsignedTy})${sum} == 0)`;
      case 'ne': return `((${unsignedTy})${sum} != 0)`;
      case 'mi': return `((${signedTy})${sum} < 0)`;
      case 'pl': return `((${signedTy})${sum} >= 0)`;
      default: break;
    }
  }
  if (producer === 'ands' || producer === 'tst' || producer === 'bics') {
    const res = producer === 'bics' ? `((${a}) & ~(${b}))` : `((${a}) & (${b}))`;
    const signedTy = bits === 32 ? 'int32' : 'int64';
    switch (predicate.cc) {
      case 'eq': return `(${res} == 0)`;
      case 'ne': return `(${res} != 0)`;
      case 'mi': return `((${signedTy})${res} < 0)`;
      case 'pl': return `((${signedTy})${res} >= 0)`;
      default: break;
    }
  }
  const stem = `${producer}${bits}(${a}, ${b})`;
  const n=`N_${stem}`, z=`Z_${stem}`, c=`C_${stem}`, v=`V_${stem}`;
  switch (predicate.cc) {
    case 'eq': return z; case 'ne': return `!${z}`;
    case 'cs': case 'hs': return c; case 'cc': case 'lo': return `!${c}`;
    case 'mi': return n; case 'pl': return `!${n}`; case 'vs': return v; case 'vc': return `!${v}`;
    case 'hi': return `${c} && !${z}`; case 'ls': return `!${c} || ${z}`;
    case 'ge': return `${n} == ${v}`; case 'lt': return `${n} != ${v}`;
    case 'gt': return `!${z} && ${n} == ${v}`; case 'le': return `${z} || ${n} != ${v}`;
    default: return `nzcv_${stem}.${predicate.cc || 'unknown'}`;
  }
}

function condSymbol(cc, cmp, o, depth) {
  const ops = {
    eq: '==', ne: '!=', lt: '<', le: '<=', gt: '>', ge: '>=',
    lo: '<', ls: '<=', hi: '>', hs: '>=', cc: '<', cs: '>=',
  };
  const unsignedOps = { lo: '<', ls: '<=', hi: '>', hs: '>=', cc: '<', cs: '>=' };
  if (cmp && cmp.a) {
    const isFp = cmp.op === 'fcmp' || cmp.op === 'fcmpe';
    const bits = Number(cmp.bits) === 32 ? 32 : 64;
    if (cc === 'mi' || cc === 'pl') {
      if (isFp) {
        const lhs = emit(cmp.a, 7, o, depth + 1);
        const rhs = cmp.b ? emit(cmp.b, 8, o, depth + 1) : '0';
        return cc === 'mi' ? (lhs + ' < ' + rhs) : ('!(' + lhs + ' < ' + rhs + ')');
      }
      const lhs = emit(cmp.a, 9, o, depth + 1);
      const rhs = cmp.b ? emit(cmp.b, 10, o, depth + 1) : '0';
      const signedCast = bits === 32 ? 'int32' : 'int64';
      return '((' + signedCast + ')(' + lhs + ' - ' + rhs + ') ' + (cc === 'mi' ? '< 0' : '>= 0') + ')';
    }
    if (cc === 'vs' || cc === 'vc') {
      const lhs = emit(cmp.a, 11, o, depth + 1);
      const rhs = cmp.b ? emit(cmp.b, 11, o, depth + 1) : '0';
      if (isFp) {
        return cc === 'vs'
          ? '((' + lhs + ' != ' + lhs + ') || (' + rhs + ' != ' + rhs + '))'
          : '((' + lhs + ' == ' + lhs + ') && (' + rhs + ' == ' + rhs + '))';
      }
      const uType = bits === 32 ? 'uint32' : 'uint64';
      const shift = bits === 32 ? 31 : 63;
      const ov = '(((((' + uType + ')(' + lhs + ') ^ (' + uType + ')(' + rhs + ')) & ((' + uType + ')(' + lhs + ') ^ ((' + uType + ')(' + lhs + ') - (' + uType + ')(' + rhs + ')))) >> ' + shift + ') & 1)';
      return cc === 'vs' ? ov : '(!' + ov + ')';
    }
    if (cc === 'al' || cc === 'nv') return '1';
    if (!isFp && unsignedOps[cc]) {
      const unsignedCast = bits === 32 ? '(uint32)' : '(uint64)';
      const lhs = unsignedCast + emit(cmp.a, 11, o, depth + 1);
      const rhs = unsignedCast + (cmp.b ? emit(cmp.b, 11, o, depth + 1) : '0');
      return lhs + ' ' + unsignedOps[cc] + ' ' + rhs;
    }
    if (!isFp && (cc === 'lt' || cc === 'le' || cc === 'gt' || cc === 'ge')) {
      const aStr = emitIntegerOperand(cmp.a, bits, true, o, depth + 1);
      const bStr = cmp.b ? emitIntegerOperand(cmp.b, bits, true, o, depth + 1) : '0';
      return aStr + ' ' + ops[cc] + ' ' + bStr;
    }
    return emit(cmp.a, 7, o, depth + 1) + ' ' + (ops[cc] || cc) + ' ' +
      (cmp.b ? emit(cmp.b, 8, o, depth + 1) : '0');
  }
  return 'flag_' + cc;
}

export function typeName(size, signed) {
  const t = { 1: 'int8', 2: 'int16', 4: 'int32', 8: 'int64', 16: 'int128' }[size] || 'int64';
  return signed === false ? t.replace('int', 'uint') : t;
}

// Input is the string scanner's display form (tab/CR/LF already written as
// \t, \r, \n); keep those escapes instead of doubling their backslash.
function escapeText(s) {
  return String(s == null ? '' : s).slice(0, 90)
    .replace(/\\(?![nrt])/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
    .replace(/[\x00-\x1f\x7f]/g, (ch) => '\\' + ch.charCodeAt(0).toString(8).padStart(3, '0'));
}

/* ────────────────────────────────────────────────────────────
   式を歩く
   ──────────────────────────────────────────────────────────── */

/** 式の中の全ノードを訪ねる（同じノードは 1 回だけ）。 */
export function walk(n, fn, seen) {
  if (!n) return;
  const s = seen || new Set();
  const stack = [n];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || s.has(cur)) continue;
    s.add(cur);
    fn(cur);
    const ch = childrenOf(cur);
    for (let i = ch.length - 1; i >= 0; i--) {
      if (ch[i] && !s.has(ch[i])) stack.push(ch[i]);
    }
  }
}

/** 式に含まれる定数を集める（照合に使う）。 */
export function constantsIn(n) {
  const out = [];
  walk(n, (x) => { if (x.k === 'const') out.push(x.v); });
  return out;
}

/** 式に含まれる呼び出しを集める。 */
export function callsIn(n) {
  const out = [];
  walk(n, (x) => { if (x.k === 'call') out.push(x); });
  return out;
}

/** 式に含まれるメモリ参照を集める。 */
export function memsIn(n) {
  const out = [];
  walk(n, (x) => { if (x.k === 'mem') out.push(x); });
  return out;
}
