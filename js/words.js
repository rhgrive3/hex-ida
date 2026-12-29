/*
 * ARM64 の 4 バイト語を、Capstone を通さずに直接読む層。
 *
 * ここが「テキストを見て推測する」から「バイナリ上の事実を読む」への転換点。
 * 逆アセンブル結果の文字列を正規表現で見るのではなく、命令語のビットそのものから
 *
 *   - この命令は関数を呼んでいるか（そしてどこを）
 *   - この命令はメモリを読んでいるか、書いているか
 *   - この命令は掛け算をしているか
 *   - この命令はどのアドレスを組み立てているか
 *
 * を判定する。文字列より速く（逆アセンブルの数十倍）、しかも根拠が明確になる。
 *
 * このファイルは worker（classic worker / importScripts）からも
 * node のテスト（ESM）からも読める形にしてある。import も export も書かず、
 * グローバルへ 1 つだけ生やす（macho.js と同じやり方）。
 *
 * 大原則: 分からない命令は KIND.OTHER のままにする。無理に分類しない。
 */
(function (global) {
  'use strict';

  /* ── 命令の種類 ─────────────────────────────────────────────
     1 語 = 1 バイトで持てるように、値は 0〜255 に収める。
     「関数ごとに掛け算が何回あるか」のような統計を、
     セクション全体ぶん持ち歩くために使う。 */

  const KIND = {
    OTHER: 0,        // 分類できなかった（＝分からない。埋めない）
    NOP: 1,          // nop / hint / bti / pac …
    ADRP: 2,         // アドレスの土台づくり (adrp / adr)
    MOVIMM: 3,       // 定数をレジスタへ (mov #imm / movz / movk / movn)
    MOVREG: 4,       // レジスタ間のコピー
    ARITH: 5,        // 足し算・引き算
    MUL: 6,          // 掛け算（madd / mul / smull …）
    DIV: 7,          // 割り算
    LOGIC: 8,        // and / orr / eor
    SHIFT: 9,        // シフト・ビット操作
    FARITH: 10,      // 小数の足し引き
    FMUL: 11,        // 小数の掛け算・割り算
    FCONV: 12,       // 整数 ⇄ 小数の変換
    SIMD: 13,        // まとめて計算する命令
    LOAD: 14,        // メモリから読む
    STORE: 15,       // メモリへ書く
    CMP: 16,         // 比較
    CONDBR: 17,      // 条件つき分岐
    BRANCH: 18,      // 無条件分岐
    CALL: 19,        // 関数呼び出し（行き先が分かる）
    INDCALL: 20,     // 関数呼び出し（行き先はレジスタ＝実行時に決まる）
    RET: 21,         // 呼び出し元へ戻る
    CSEL: 22,        // 条件で値を選ぶ
    ATOMIC: 23,      // 排他アクセス
    SYS: 24,         // システム命令
    TRAP: 25,        // brk / udf（ここには来ないはず、の印）
    LITERAL: 26,     // ldr literal（すぐ近くの定数を読む）
  };

  const KIND_NAME = Object.keys(KIND);

  const LSE_OP_NAMES = Object.freeze([
    'ldadd', 'ldclr', 'ldeor', 'ldset', 'ldsmax', 'ldsmin', 'ldumax', 'ldumin', 'swp',
  ]);

  /* ── ビット操作 ──────────────────────────────────────────────
     JS の & は符号つき 32 ビットを返す。bit31 が立つ命令（bl / ret など）を
     素朴に比較するといつまでも一致しないので、必ずここを通す。 */

  function masked(w, mask) { return (w & mask) >>> 0; }

  function signExtend(value, bits) {
    const sign = 1n << BigInt(bits - 1);
    return (value & (sign - 1n)) - (value & sign);
  }

  function signExtend32(value, bits) {
    const shift = 32 - bits;
    return (value << shift) >> shift;
  }

  /**
   * A64 の address は 64-bit の bit pattern であって符号つき JS BigInt ではない。
   * 低 address から下へ飛ぶ命令（B/BL/ADR/ADRP/LDR literal）を素朴に足すと
   * -4n のような負値になり、program scan の address truth として公開される
   * 値が 0xffff... 側の 64-bit target と食い違う (#4032)。
   */
  function canonical64(value) { return BigInt.asUintN(64, value); }

  const rd = (w) => w & 0x1f;
  const rn = (w) => (w >>> 5) & 0x1f;
  const rm = (w) => (w >>> 16) & 0x1f;

  const isPrefetchImmediate = (w) => masked(w, 0xffc00000) === 0xf9800000;
  const isPrefetchUnscaled = (w) => masked(w, 0xffe00c00) === 0xf8800000;
  const isPrefetchRegister = (w) => masked(w, 0xffe00c00) === 0xf8a00800 && ((w >>> 14) & 1) === 1;
  const isPrefetchLiteral = (w) => masked(w, 0x3b000000) === 0x18000000
    && ((w >>> 30) & 3) === 3 && ((w >>> 26) & 1) === 0;

  /* ── 分岐 ───────────────────────────────────────────────── */

  /** b / bl の飛び先。違う命令なら null。 */
  function branchImm26(w, pc) {
    if (masked(w, 0x7c000000) !== 0x14000000) return null;
    return canonical64(pc + BigInt(signExtend32(w & 0x3ffffff, 26) * 4));
  }

  function isCallImm(w) { return masked(w, 0xfc000000) === 0x94000000; }
  function isBranchImm(w) { return masked(w, 0xfc000000) === 0x14000000; }
  // Guard PR9993-B8-98-JS (tests/audit-9993-retsppc-imm16.test.mjs): RETAASPPC/RETABSPPC
  // keep M at bit 21 and imm16 in bits 20..5; 0xffdfe01f wrongly required imm16[15:8]==0,
  // so 0x5500201f (retaasppc #-1024, llvm-mc-18) was not a RET. Matches arm64_decode.cpp.
  function isRetSppcImm(w) { return masked(w, 0xffc0001f) === 0x5500001f; }
  function isRet(w) {
    return masked(w, 0xfffffc1f) === 0xd65f0000 ||
           masked(w, 0xfffffbff) === 0xd65f0bff ||
           isRetSppcImm(w) ||
           masked(w, 0xfffffbe0) === 0xd65f0be0;
  }

  function isPacWord(w) {
    // 1-source PAC/AUT/XPAC/PACIASPPC/PACIBSPPC
    if (masked(w, 0xffffe000) === 0xdac10000) return true;
    if (masked(w, 0xffffe3e0) === 0xdac123e0) return true;
    if (masked(w, 0xfffffbe0) === 0xdac143e0) return true;
    if (masked(w, 0xfffffbff) === 0xdac1a3fe) return true;
    // 2-source PACGA
    if (masked(w, 0xffe0fc00) === 0x9ac03000) return true;
    // HINT-space PAC/AUT/XPACLRI/PACM
    if (masked(w, 0xffffff1f) === 0xd503231f) return true;
    if (masked(w, 0xffffff3f) === 0xd503211f) return true;
    if (w === 0xd50320ff || w === 0xd50324ff) return true;
    // Authenticated branches & returns
    if (masked(w, 0xfffffbff) === 0xd65f0bff) return true;
    if (masked(w, 0xfffffbff) === 0xd69f0bff) return true;
    if (isRetSppcImm(w)) return true;
    if (masked(w, 0xfffffbe0) === 0xd65f0be0) return true;
    if (masked(w, 0xfffff81f) === 0xd61f081f) return true;
    if (masked(w, 0xfffff81f) === 0xd63f081f) return true;
    if (masked(w, 0xfffff800) === 0xd71f0800) return true;
    if (masked(w, 0xfffff800) === 0xd73f0800) return true;
    // Authenticated loads LDRAA/LDRAB
    if (masked(w, 0xff200400) === 0xf8200400) return true;
    return false;
  }
  function isBr(w) { return masked(w, 0xfffffc1f) === 0xd61f0000 || masked(w, 0xfffff81f) === 0xd61f081f || masked(w, 0xfffff800) === 0xd71f0800; }

  /** blr / blraa / blrab — 行き先が実行時に決まる呼び出し。 */
  function isIndirectCall(w) {
    if (masked(w, 0xfffffc1f) === 0xd63f0000) return true;         // blr
    if (masked(w, 0xfffff81f) === 0xd63f081f) return true;         // blraaz / blrabz
    if (masked(w, 0xfffff800) === 0xd73f0800) return true;         // blraa / blrab
    return false;
  }

  function isCondBranch(w) {
    if (masked(w, 0xff000010) === 0x54000000) return true;          // b.cond
    if (masked(w, 0x7e000000) === 0x34000000) return true;          // cbz / cbnz
    if (masked(w, 0x7e000000) === 0x36000000) return true;          // tbz / tbnz
    return false;
  }

  /** 条件つき分岐の飛び先。 */
  function condBranchTarget(w, pc) {
    if (masked(w, 0xff000010) === 0x54000000 || masked(w, 0x7e000000) === 0x34000000) {
      return canonical64(pc + BigInt(signExtend32((w >>> 5) & 0x7ffff, 19) * 4));
    }
    if (masked(w, 0x7e000000) === 0x36000000) {
      return canonical64(pc + BigInt(signExtend32((w >>> 5) & 0x3fff, 14) * 4));
    }
    return null;
  }

  /** ldr (literal) — 手近に置かれた定数を読む形。 */
  function literalTarget(w, pc) {
    if (masked(w, 0x3b000000) !== 0x18000000) return null;
    if (masked(w, 0xff000000) === 0xdc000000) return null;
    return canonical64(pc + BigInt(signExtend32((w >>> 5) & 0x7ffff, 19) * 4));
  }

  /** この語が「どこかのアドレスを指している」なら、その先。分からなければ null。 */
  function wordTarget(w, pc) {
    // PR #10197: 0x5500201f at 0x10000 authenticates against label 0xfc00.
    // The instruction remains a return (wave7-arm64-words-wasm-parity.test.mjs).
    if (isRetSppcImm(w)) return canonical64(pc - BigInt(((w >>> 5) & 0xffff) * 4));
    const b = branchImm26(w, pc);
    if (b !== null) return b;
    const c = condBranchTarget(w, pc);
    if (c !== null) return c;
    return literalTarget(w, pc);
  }

  /* ── アドレスの組み立て ─────────────────────────────────── */

  /** adr / adrp をほどく。{reg, value, page} か null。 */
  function pcRelTarget(w, pc) {
    if (masked(w, 0x1f000000) !== 0x10000000) return null;
    const imm = signExtend32((((w >>> 5) & 0x7ffff) << 2) | ((w >>> 29) & 3), 21);
    if (w & 0x80000000) return { reg: rd(w), value: canonical64((pc & ~0xfffn) + (BigInt(imm) << 12n)), page: true };
    return { reg: rd(w), value: canonical64(pc + BigInt(imm)), page: false };
  }

  /**
   * adrp の後ろに続いて、ページ内の位置を足す（あるいは読む）命令。
   *
   *   adrp x0, #page  →  add x0, x0, #off      … 場所そのもの
   *   adrp x8, #page  →  ldr x1, [x8, #off]    … その場所の中身
   *
   * 返すのは {rn, rd, imm, load}。組でないものは null。
   */
  function pairedOffset(w) {
    // ADD (immediate, 64-bit)。bit22 の sh は LSL #12 形式を選び、ADRP の後で
    // 4095 を超える page offset を表す正規の書き方。ここを shift 0 だけに
    // 限定すると、その組がまるごと ProgramIndex から落ちる (#3936)。
    if (((w >>> 23) & 0x1ff) === 0x122) {
      const shift = (w >>> 22) & 1;
      const imm = BigInt(((w >>> 10) & 0xfff) << (shift ? 12 : 0));
      return { rn: rn(w), rd: rd(w), imm, load: false };
    }
    // LDR/LDRB/LDRH/STR… (immediate, unsigned offset) — 倍率は転送サイズで決まる
    if (masked(w, 0x3b000000) === 0x39000000) {
      if (!singleTransferSizeOpcValid(w)) return null;
      const scale = transferScale(w);
      const isLoad = transferIsLoad(w);
      const prefetch = isPrefetchImmediate(w);
      return {
        rn: rn(w), rd: rd(w),
        imm: BigInt(((w >>> 10) & 0xfff) << scale),
        load: isLoad, store: !isLoad && !prefetch,
        prefetch,
        // SIMD/FP loads write vN/dN/sN, not xN/wN.  Consumers that track
        // general-purpose register provenance must not invalidate xN merely
        // because the architectural register number is encoded in the same bits.
        gpDest: !prefetch && ((w >>> 26) & 1) === 0,
      };
    }
    return null;
  }

  /**
   * 転送 1 回ぶんの大きさ（2 の何乗バイトか）。
   *
   * SIMD/浮動小数の 128 ビット転送 (str q0) は size ビットだけでは分からず、
   * opc の上位ビットも見る必要がある。ここを間違えると、
   * adrp + ldr で組み立てるアドレスがずれて、まったく別の場所を指してしまう。
   */
  function transferScale(w) {
    const size = (w >>> 30) & 3;
    const vector = ((w >>> 26) & 1) === 1;
    const opcHigh = (w >>> 23) & 1;
    return vector && opcHigh ? size + 4 : size;
  }

  function singleTransferSizeOpcValid(w) {
    const size = (w >>> 30) & 3;
    const vector = ((w >>> 26) & 1) === 1;
    const opc = (w >>> 22) & 3;
    if (!vector) {
      if (opc === 3 && size >= 2) return false;
      return true;
    }
    return transferScale(w) <= 4;
  }

  function isSingleTransferPrefetchBits(w) {
    return ((w >>> 26) & 1) === 0
      && ((w >>> 30) & 3) === 3
      && ((w >>> 22) & 3) === 2;
  }

  /**
   * その転送命令は読み出しか。
   *
   * 「bit 22 が 1 なら読み出し」は半分しか合っていない。整数の転送では
   * bit 23-22（opc）が 00 のときだけ書き込みで、01 / 10 / 11 はすべて読み出しになる。
   *
   *     ldrsw x8, [sp, #0xc]   … opc = 10 → 読み出し
   *
   * bit 22 だけを見ていると、これが**書き込みに見える**。符号つきの読み出しは
   * 配列の添字を取り出すところに山ほど出るので、ここを取り違えると
   * 「この関数はメモリに書いている」という説明が丸ごと逆になる。
   */
  function transferIsLoad(w) {
    if (isPrefetchImmediate(w) || isPrefetchUnscaled(w) || isPrefetchRegister(w)) return false;
    if (((w >>> 26) & 1) === 1) return ((w >>> 22) & 1) === 1;   // SIMD は bit 22 のみ
    return ((w >>> 22) & 3) !== 0;
  }

  /* ── メモリアクセス ─────────────────────────────────────── */

  /**
   * classifyWord 向けのゼロ割当メモリ分類ヘルパー。
   * memoryAccess(w) の判定条件・フォールスルー契約（pair の opc===3 や
   * LSE の opCode>=9 で非メモリ扱い＝KIND.OTHER を返し後続分類へ渡す）と
   * ビット単位で完全に一致する。
   */
  // HEX-AUDIT-R2-B-01: classic-worker mirror of arm64-insn-bits.js.
  function isLdaprPostIndex(w) { return masked(w, 0xbffffc00) === 0x99c00800; }
  function isLdapr(w) { return masked(w, 0x3ffffc00) === 0x38bfc000 || isLdaprPostIndex(w); }
  function isLdapurStlur(w) {
    if (masked(w, 0x3f200c00) !== 0x19000000) return false;
    const size = (w >>> 30) & 3;
    const opc = (w >>> 22) & 3;
    return !(opc === 2 && size === 3) && !(opc === 3 && size >= 2);
  }
  function isLdraaLdrab(w) { return masked(w, 0xff200400) === 0xf8200400; }

  function classifyMemoryKind(w) {
    if (isLdapr(w) || isLdapurStlur(w)) return KIND.ATOMIC;
    if (isLdraaLdrab(w)) return KIND.LOAD;
    const atomicClass = masked(w, 0x3f000000);
    if (atomicClass === 0x08000000) return KIND.ATOMIC;
    if (atomicClass === 0x38000000 && ((w >>> 21) & 1) === 1 && ((w >>> 10) & 3) === 0) {
      if (((w >>> 12) & 0xf) < LSE_OP_NAMES.length) return KIND.ATOMIC;
    }
    if (masked(w, 0x3a000000) === 0x28000000) {
      const opc = (w >>> 30) & 3;
      const vector = ((w >>> 26) & 1) === 1;
      const index = (w >>> 23) & 3;
      if (opc === 3 || (index === 0 && !vector && opc === 1)) return KIND.OTHER;
      return ((w >>> 22) & 1) === 1 ? KIND.LOAD : KIND.STORE;
    }
    if (masked(w, 0x3b000000) === 0x39000000) {
      if (!singleTransferSizeOpcValid(w) || isPrefetchImmediate(w)) return KIND.OTHER;
      return transferIsLoad(w) ? KIND.LOAD : KIND.STORE;
    }
    if (masked(w, 0x3b200000) === 0x38000000) {
      if (!singleTransferSizeOpcValid(w)
        || isSingleTransferPrefetchBits(w)
        || (((w >>> 26) & 1) === 1 && ((w >>> 10) & 3) === 2)) {
        return KIND.OTHER;
      }
      return transferIsLoad(w) ? KIND.LOAD : KIND.STORE;
    }
    if (masked(w, 0x3b200c00) === 0x38200800) {
      if (((w >>> 14) & 1) === 0 || !singleTransferSizeOpcValid(w) || isSingleTransferPrefetchBits(w)) {
        return KIND.OTHER;
      }
      return transferIsLoad(w) ? KIND.LOAD : KIND.STORE;
    }
    return KIND.OTHER;
  }

  /**
   * メモリを触る命令か。触るなら {load, size, pair, base, reg, disp}。
   * disp は分かるときだけ（レジスタ添字つきなら null）。
   */
  function memoryAccess(w) {
    if (isLdapr(w)) {
      const size = 1 << ((w >>> 30) & 3);
      const post = isLdaprPostIndex(w);
      const acquire = !post || rd(w) !== 31;
      return {
        load: true, store: false, atomic: true,
        acquire, release: false, gpDest: true,
        ordering: acquire ? 'acquire' : 'relaxed', atomicOp: acquire ? 'acquire-load' : null,
        size, elementSize: size,
        signed: false, signExtendTo: null,
        base: rn(w), reg: rd(w), disp: post ? BigInt(size) : 0n, mode: post ? 'post' : 'offset',
      };
    }
    if (isLdapurStlur(w)) {
      const sizeCode = (w >>> 30) & 3;
      const opc = (w >>> 22) & 3;
      const isLoad = opc !== 0;
      const size = 1 << sizeCode;
      const signed = isLoad && (opc === 2 || opc === 3);
      return {
        load: isLoad, store: !isLoad, atomic: true,
        acquire: isLoad, release: !isLoad, gpDest: true,
        ordering: isLoad ? 'acquire' : 'release',
        atomicOp: isLoad ? 'acquire-load' : 'release-store',
        size, elementSize: size,
        signed, signExtendTo: signed ? (opc === 2 ? 8 : 4) : null,
        base: rn(w), reg: rd(w), disp: BigInt(signExtend32((w >>> 12) & 0x1ff, 9)), mode: 'offset',
      };
    }
    if (isLdraaLdrab(w)) {
      const simm10 = (((w >>> 22) & 1) << 9) | ((w >>> 12) & 0x1ff);
      return {
        load: true, store: false, size: 8, elementSize: 8, gpDest: true,
        signed: false, signExtendTo: null,
        base: rn(w), reg: rd(w), disp: BigInt(signExtend32(simm10, 10) * 8),
        mode: ((w >>> 11) & 1) ? 'pre' : 'offset',
      };
    }
    const atomicClass = masked(w, 0x3f000000);

    // Exclusive/acquire-release/CAS share the 0x08 class. Decode the operation
    // shape before interpreting ordering bits: CAS/CASP are true RMW operations.
    if (atomicClass === 0x08000000) {
      const sizeCode = (w >>> 30) & 3;
      const bit23 = ((w >>> 23) & 1) === 1;
      const acquireBit = ((w >>> 22) & 1) === 1;
      const pairBit = ((w >>> 21) & 1) === 1;
      const rs = (w >>> 16) & 0x1f;
      const releaseBit = ((w >>> 15) & 1) === 1;
      const encodedRt2 = (w >>> 10) & 0x1f;
      const rt = rd(w);
      const base = rn(w);
      const ordering = (acquire, release) => acquire ? (release ? 'acq_rel' : 'acquire') : (release ? 'release' : 'relaxed');

      // CAS (byte/half/word/dword) uses bit23=1. CASP uses the same fixed Rt2
      // field with the low size encodings and bit23=0. Pair exclusives use the
      // high size encodings, so they remain distinguishable even when Rt2==31.
      const casPair = !bit23 && pairBit && encodedRt2 === 31 && sizeCode <= 1;
      const casSingle = bit23 && pairBit && encodedRt2 === 31;
      if (casSingle || casPair) {
        const elementSize = casPair ? (sizeCode === 0 ? 4 : 8) : (1 << sizeCode);
        const compareReg = rs;
        const valueReg = rt;
        const out = {
load: true, store: true, rmw: true, atomic: true,
atomicOp: casPair ? 'casp' : 'cas',
size: casPair ? elementSize * 2 : elementSize,
elementSize, pair: casPair,
base, reg: compareReg, compareReg, valueReg, resultReg: compareReg,
disp: 0n,
ordering: ordering(acquireBit, releaseBit),
acquire: acquireBit, release: releaseBit,
        };
        if (casPair) {
out.reg2 = (compareReg + 1) & 31;
out.compareReg2 = out.reg2;
out.resultReg2 = out.reg2;
out.valueReg2 = (valueReg + 1) & 31;
        }
        return out;
      }

      const load = acquireBit;
      const exclusive = !bit23;
      const pair = exclusive && pairBit;
      const elementSize = 1 << sizeCode;
      const out = {
        load, store: !load,
        size: pair ? elementSize * 2 : elementSize,
        elementSize, pair,
        base, reg: rt, disp: 0n, atomic: true,
        atomicOp: exclusive
? (pair ? (load ? 'exclusive-load-pair' : 'exclusive-store-pair') : (load ? 'exclusive-load' : 'exclusive-store'))
: (load ? 'acquire-load' : 'release-store'),
        ordering: exclusive ? ordering(load && releaseBit, !load && releaseBit) : (load ? 'acquire' : 'release'),
      };
      if (pair) out.reg2 = encodedRt2;
      if (exclusive && !load) out.statusReg = rs;
      return out;
    }

    // LSE atomic memory operations (LDADD/LDCLR/LDEOR/LDSET/LDSMAX/LDSMIN/
    // LDUMAX/LDUMIN/SWP). Bits 15:12 select the operation; LDAPR occupies a
    // different selector (0xc) and must not be mistaken for an RMW operation.
    if (atomicClass === 0x38000000 && ((w >>> 21) & 1) === 1 && ((w >>> 10) & 3) === 0) {
      const opCode = (w >>> 12) & 0xf;
      if (opCode < LSE_OP_NAMES.length) {
        const size = 1 << ((w >>> 30) & 3);
        const acquire = ((w >>> 23) & 1) === 1;
        const release = ((w >>> 22) & 1) === 1;
        const sourceReg = (w >>> 16) & 0x1f;
        const resultReg = rd(w);
        return {
load: true, store: true, rmw: true, atomic: true,
atomicOp: LSE_OP_NAMES[opCode], size, elementSize: size,
base: rn(w), reg: resultReg, sourceReg, valueReg: sourceReg, resultReg,
disp: 0n,
ordering: acquire ? (release ? 'acq_rel' : 'acquire') : (release ? 'release' : 'relaxed'),
acquire, release,
        };
      }
    }

    // Pair (ldp / stp / ldnp / stnp / ldpsw / stgp) — 7-bit signed scaled offset.
    if (masked(w, 0x3a000000) === 0x28000000) {
      const load = ((w >>> 22) & 1) === 1;
      const opc = (w >>> 30) & 3;
      const vector = ((w >>> 26) & 1) === 1;
      const index = (w >>> 23) & 3;
      const mode = index === 1 ? 'post' : index === 3 ? 'pre' : 'offset';
      if (opc === 3 || (index === 0 && !vector && opc === 1)) return null;
      // FEAT_MTE STGP: opc=01, VR=0, L=0. It stores two 64-bit registers plus
      // the allocation tag and scales its signed offset by the 16-byte tag
      // granule, not by 4 like an integer W pair (#3975).
      if (opc === 1 && !vector && !load) {
        const imm7 = signExtend32((w >>> 15) & 0x7f, 7);
        return {
          load: false, store: true, size: 16, elementSize: 8, pair: true, vector: false,
          signed: false, signExtendTo: null, tag: true,
          base: rn(w), reg: rd(w), reg2: (w >>> 10) & 0x1f, disp: BigInt(imm7 * 16), mode,
        };
      }
      const signedWordPair = !vector && load && opc === 1; // LDPSW: two 32-bit words -> X regs
      // Integer opc=0 => W pair, opc=1 => LDPSW, opc=2 => X pair.
      // SIMD opc=0/1/2 => S/D/Q pairs.
      const elementSize = vector ? (4 << opc) : (opc === 2 ? 8 : 4);
      const imm7 = signExtend32((w >>> 15) & 0x7f, 7);
      return {
        load, store: !load, size: elementSize * 2, elementSize, pair: true, vector,
        signed: signedWordPair, signExtendTo: signedWordPair ? 8 : null,
        base: rn(w), reg: rd(w), reg2: (w >>> 10) & 0x1f, disp: BigInt(imm7 * elementSize),
        mode,
      };
    }
    // Unsigned immediate (the most common scalar/SIMD form).
    if (masked(w, 0x3b000000) === 0x39000000) {
      if (!singleTransferSizeOpcValid(w)) return null;
      const scale = transferScale(w);
      const opc = (w >>> 22) & 3;
      const prefetch = isPrefetchImmediate(w);
      const load = !prefetch && transferIsLoad(w);
      const vector = ((w >>> 26) & 1) === 1;
      const signed = !vector && load && (opc === 2 || opc === 3);
      return {
        load, store: !load && !prefetch, size: 1 << scale, vector,
        signed, signExtendTo: signed ? (opc === 2 ? 8 : 4) : null,
        prefetch, gpDest: !prefetch && !vector, base: rn(w), reg: rd(w),
        disp: BigInt(((w >>> 10) & 0xfff) << scale),
      };
    }
    // Pre/post/unscaled immediate.
    if (masked(w, 0x3b200000) === 0x38000000) {
      if (!singleTransferSizeOpcValid(w)) return null;
      const kind = (w >>> 10) & 3;
      const opc = (w >>> 22) & 3;
      const prefetch = isSingleTransferPrefetchBits(w);
      if (prefetch && kind !== 0) return null;
      const vector = ((w >>> 26) & 1) === 1;
      if (vector && kind === 2) return null;
      const load = !prefetch && transferIsLoad(w);
      const signed = !vector && load && (opc === 2 || opc === 3);
      const imm9 = signExtend32((w >>> 12) & 0x1ff, 9);
      return {
        load, store: !load && !prefetch, size: 1 << transferScale(w), vector,
        signed, signExtendTo: signed ? (opc === 2 ? 8 : 4) : null,
        prefetch, base: rn(w), reg: rd(w),
        disp: BigInt(imm9), mode: kind === 1 ? 'post' : kind === 3 ? 'pre' : 'offset',
      };
    }
    if (masked(w, 0x3b200c00) === 0x38200800) {
      if (((w >>> 14) & 1) === 0 || !singleTransferSizeOpcValid(w)) return null;
      const opc = (w >>> 22) & 3;
      const prefetch = isSingleTransferPrefetchBits(w);
      const load = !prefetch && transferIsLoad(w);
      const vector = ((w >>> 26) & 1) === 1;
      const signed = !vector && load && (opc === 2 || opc === 3);
      return {
        load, store: !load && !prefetch, size: 1 << transferScale(w), vector,
        signed, signExtendTo: signed ? (opc === 2 ? 8 : 4) : null,
        prefetch, base: rn(w), reg: rd(w), disp: null, indexed: true,
      };
    }
    return null;
  }

  /* ── 計算 ───────────────────────────────────────────────── */

  function isAddSubImm(w) { return masked(w, 0x1f800000) === 0x11000000; }
  function isAddSubShifted(w) {
    if (masked(w, 0x1f200000) !== 0x0b000000) return false;
    if (((w >>> 22) & 3) === 3) return false;
    if (((w >>> 31) & 1) === 0 && ((w >>> 15) & 1) !== 0) return false;
    return true;
  }
  function isAddSubExtended(w) {
    if (masked(w, 0x1fe00000) !== 0x0b200000) return false;
    if (((w >>> 10) & 7) > 4) return false;
    return true;
  }
  function isLogicImm(w) { return masked(w, 0x1f800000) === 0x12000000; }
  // ORR (immediate) with ZR as the source is the architectural MOV #imm alias.
  // Capstone prints the alias, so semantic kind statistics must do the same.
  function isLogicalImmediateMove(w) {
    return isLogicImm(w) && ((w >>> 29) & 3) === 1 && rn(w) === 31;
  }
  function isLogicShifted(w) {
    if (masked(w, 0x1f000000) !== 0x0a000000) return false;
    if (((w >>> 31) & 1) === 0 && ((w >>> 15) & 1) !== 0) return false;
    return true;
  }
  function isMoveWide(w) {
    if (masked(w, 0x1f800000) !== 0x12800000) return false;
    const opc = (w >>> 29) & 3;
    if (opc === 1) return false;
    const is64 = ((w >>> 31) & 1) === 1;
    const hw = (w >>> 21) & 3;
    return is64 || hw < 2;
  }
  function isBitfield(w) { return masked(w, 0x1f800000) === 0x13000000; }
  function isDp3(w) {
    if (masked(w, 0x7f000000) !== 0x1b000000) return false;
    const sf = ((w >>> 31) & 1) !== 0;
    const op31 = (w >>> 21) & 7;
    return sf || op31 === 0;
  }
  function isDp2(w) { return masked(w, 0x7fe00000) === 0x1ac00000; }      // udiv / sdiv / lslv …
  function isCondSelect(w) { return masked(w, 0x3fe00000) === 0x1a800000; }
  function isFpCondSelect(w) { return masked(w, 0xff200c00) === 0x1e200c00; }
  function isCondCompare(w) { return masked(w, 0x3fe00000) === 0x3a400000; }
  function isFpDp2(w) { return masked(w, 0xff200c00) === 0x1e200800; }
  function isFpDp3(w) { return masked(w, 0xff200000) === 0x1f000000; }
  function isFpDp1(w) { return masked(w, 0xff207c00) === 0x1e204000; }
  function isFpCompare(w) { return masked(w, 0xff203c00) === 0x1e202000; }
  function isFpToInt(w) { return masked(w, 0x7f20fc00) === 0x1e200000; }
  function isFpImm(w) { return masked(w, 0xff201c00) === 0x1e201000; }
  // Fixed-point scalar SCVTF/UCVTF/FCVT* forms use the same conversion family
  // but keep the scale in imm6, so the ordinary scalar mask does not match.
  function isFpFixedConvert(w) { return masked(w, 0x7f200000) === 0x1e000000; }
  // Advanced-SIMD scalar SCVTF/UCVTF (e.g. scvtf s0, s0).  Ignore the U
  // (signed/unsigned) and precision bits while retaining the opcode family.
  function isSimdScalarIntFloatConvert(w) { return masked(w, 0xdf3ffc00) === 0x5e21d800; }
  // REG-FP-GP (scan-parallel-equivalence): FMOV D0,X2 preserves X0,
  // while FMOV X0,D2 overwrites it. Match writes_fp_dest_reg in ProgramScan.
  function writesFpDestination(w, kind) {
    // REG-STAGE1-ST1: the full decoder identifies NEON structure loads.
    // memoryAccess() does not model this family in the scalar JS fallback.
    if (kind === KIND.LOAD && masked(w, 0xbe000000) === 0x0c000000) return true;
    if (kind === KIND.LITERAL) return ((w >>> 26) & 1) !== 0;
    if (kind === KIND.MOVIMM) return isFpImm(w);
    if (kind === KIND.CSEL) return isFpCondSelect(w);
    // REG-FP-GP (tests/scan-parallel-equivalence.test.mjs): SMOV/UMOV
    // including MOV X10,V0.D[1] (0x4e183c0a) clobber the GP destination.
    // Ignore Q, imm5, the signed/unsigned selector and both registers.
    // A lane move to XZR discards the result and leaves SP untouched.
    if (kind === KIND.SIMD) return rd(w) === 31 || masked(w, 0xbfe0ec00) !== 0x0e002c00;
    if (kind !== KIND.FCONV) return kind === KIND.FARITH || kind === KIND.FMUL;
    if (isFpDp1(w) || isSimdScalarIntFloatConvert(w)) return true;
    const op = (w >>> 16) & 7;
    if (isFpFixedConvert(w)) return op === 2 || op === 3;
    return isFpToInt(w) && (op === 2 || op === 3 || op === 7);
  }
  // RBIT/REV*/CLZ/CLS are integer one-source bit transforms.
  function isIntegerOneSourceBitOp(w) { return masked(w, 0x7fe00000) === 0x5ac00000; }
  function isSvc(w) { return masked(w, 0xffe0001f) === 0xd4000001; }
  function isAdcSbc(w) { return masked(w, 0x1fe0fc00) === 0x1a000000; }
  function isExtr(w) {
    if (masked(w, 0x7fa00000) !== 0x13800000) return false;
    const sf = (w >>> 31) & 1;
    if (sf !== ((w >>> 22) & 1)) return false;
    return sf !== 0 || ((w >>> 10) & 0x3f) < 32;
  }
  function isPacWord(w) {
    if (masked(w, 0xffffe000) === 0xdac10000) return true;
    if (masked(w, 0xffffe3e0) === 0xdac123e0) return true;
    if (masked(w, 0xfffffbe0) === 0xdac143e0) return true;
    if (masked(w, 0xfffffbff) === 0xdac1a3fe) return true;
    if (masked(w, 0xffe0fc00) === 0x9ac03000) return true;
    if (masked(w, 0xffffff1f) === 0xd503231f) return true;
    if (masked(w, 0xffffff3f) === 0xd503211f) return true;
    if (w === 0xd50320ff || w === 0xd50324ff) return true;
    if (masked(w, 0xfffffbe0) === 0xd65f0be0) return true;
    if (masked(w, 0xffc0001f) === 0x5500001f) return true;
    if (masked(w, 0xfffffbff) === 0xd69f0bff) return true;
    if (masked(w, 0xfffff81f) === 0xd61f081f) return true;
    if (masked(w, 0xfffff81f) === 0xd63f081f) return true;
    if (masked(w, 0xfffff800) === 0xd71f0800) return true;
    if (masked(w, 0xfffff800) === 0xd73f0800) return true;
    if (masked(w, 0xff200400) === 0xf8200400) return true;
    return false;
  }

  /** cmp / cmn / tst — 「比較して、そのあと分岐する」形。 */
  function isCompare(w) {
    if (isAddSubImm(w) && ((w >>> 29) & 1) === 1 && rd(w) === 31) return true;      // cmp/cmn imm
    if (isAddSubShifted(w) && ((w >>> 29) & 1) === 1 && rd(w) === 31) return true;  // cmp/cmn reg
    if (isAddSubExtended(w) && ((w >>> 29) & 1) === 1 && rd(w) === 31) return true;
    if (isLogicShifted(w) && ((w >>> 29) & 3) === 3 && rd(w) === 31) return true;   // tst
    if (isLogicImm(w) && ((w >>> 29) & 3) === 3 && rd(w) === 31) return true;
    if (isCondCompare(w)) return true;                                             // ccmp / ccmn
    if (isFpCompare(w)) return true;                                               // fcmp
    return false;
  }

  /** cmp xN, #imm の即値。比較でなければ null。 */
  function compareImmediate(w) {
    if (!isAddSubImm(w) || ((w >>> 29) & 1) !== 1 || rd(w) !== 31) return null;
    const shift = ((w >>> 22) & 1) ? 12 : 0;
    const imm = BigInt(((w >>> 10) & 0xfff) << shift);
    const isSub = ((w >>> 30) & 1) === 1;
    return isSub ? imm : (imm === 0n ? 0n : -imm);
  }

  /** mul / madd / msub。掛け算は「値の計算」を示す強い手がかり。 */
  function isMultiply(w) {
    if (!isDp3(w)) return false;
    const op31 = (w >>> 21) & 7;
    const o0 = (w >>> 15) & 1;
    if (op31 === 0 || op31 === 1 || op31 === 5) return true;
    if (op31 === 2 || op31 === 6) return o0 === 0;
    return false;
  }

  function isDivide(w) {
    if (!isDp2(w)) return false;
    const opcode = (w >>> 10) & 0x3f;
    return opcode === 2 || opcode === 3;     // udiv / sdiv
  }

  function isShiftOp(w) {
    if (isBitfield(w)) return true;
    if (!isDp2(w)) return false;
    const opcode = (w >>> 10) & 0x3f;
    return opcode >= 8 && opcode <= 11;      // lslv / lsrv / asrv / rorv
  }

  /** 小数の掛け算・割り算（ダメージ計算などで出やすい）。 */
  function isFpMulDiv(w) {
    if (!isFpDp2(w)) return isFpDp3(w);      // fmadd / fmsub もここに入れる
    const opcode = (w >>> 12) & 0xf;
    return opcode === 0 || opcode === 1 || opcode === 8;   // fmul / fdiv / fnmul
  }

  function isFpAddSub(w) {
    if (!isFpDp2(w)) return false;
    const opcode = (w >>> 12) & 0xf;
    return opcode === 2 || opcode === 3 || opcode === 4 || opcode === 5;  // fadd/fsub/fmax/fmin
  }

  function isSimd(w) {
    if (masked(w, 0x9f000000) === 0x0e000000) return true;   // advanced SIMD (3 same など)
    if (masked(w, 0x9f000000) === 0x0f000000) return true;
    if (masked(w, 0xde000000) === 0x5e000000) return true;   // AdvSIMD scalar / SHA1 / SHA256
    if (masked(w, 0xff000000) === 0xce000000) return true;   // Crypto SHA512 / SHA3 / SM3 / SM4
    return false;
  }

  function isNop(w) {
    if (w === 0xd503201f) return true;                       // nop
    if (masked(w, 0xffffff3f) === 0xd503241f) return true;   // bti
    if (masked(w, 0xfffff01f) === 0xd503201f) return true;   // hint 全般
    if (w === 0xd503233f || w === 0xd503237f) return true;   // paciasp / pacibsp
    if (w === 0xd50323bf || w === 0xd50323ff) return true;   // autiasp / autibsp
    return false;
  }

  /** brk / udf — 「ここには来ないはず」の印（udf #0 = 0x00000000 を含む）。 */
  function isTrap(w) {
    if (masked(w, 0xffe0001f) === 0xd4200000) return true;          // brk #imm
    if (masked(w, 0xffff0000) === 0x00000000) return true;          // udf #imm
    return false;
  }

  function isSystem(w) { return masked(w, 0xffc00000) === 0xd5000000; }

  /**
   * 語 1 つを分類する。分からなければ KIND.OTHER。
   *
   * A64 公式トップレベル群 op0 = bits[28:25] で 16 バケットに分岐し、
   * 各バケット内で元の優先順位（cmp が subs より先、logical immediate move が
   * logic imm より先、pair opc===3 の非メモリ時は isSimd へフォールスルー等）を
   * 完全に保存して判定する。
   */
  function classifyWordJs(w) {
    switch ((w >>> 25) & 0xf) {
      case 0:
        return masked(w, 0xffff0000) === 0x00000000 ? KIND.TRAP : KIND.OTHER;
      case 2:
        return KIND.SIMD;
      case 4:
        return classifyMemoryKind(w);
      case 5:
        if (isAddSubShifted(w) || isAddSubExtended(w)) {
          if (((w >>> 29) & 1) === 1 && rd(w) === 31) return KIND.CMP;
          return KIND.ARITH;
        }
        if (isLogicShifted(w)) {
          const opc = (w >>> 29) & 3;
          if (opc === 3 && rd(w) === 31) return KIND.CMP;
          if (opc === 1 && rn(w) === 31 && ((w >>> 21) & 1) === 0 &&
              ((w >>> 22) & 3) === 0 && ((w >>> 10) & 0x3f) === 0) return KIND.MOVREG; // mov = orr xD,xzr,xM
          return KIND.LOGIC;
        }
        return KIND.OTHER;
      case 6: {
        // pair (0x28) の opc===3 は非メモリ（KIND.OTHER）を返すため、
        // 必ず後続の isSimd(w) へフォールスルーする。
        const memKind = classifyMemoryKind(w);
        if (memKind !== KIND.OTHER) return memKind;
        return isSimd(w) ? KIND.SIMD : KIND.OTHER;
      }
      case 7:
        return isSimd(w) ? KIND.SIMD : KIND.OTHER;
      case 8:
        if (masked(w, 0x1f000000) === 0x10000000) return KIND.ADRP;
        if (isAddSubImm(w)) {
          const sBit = (w >>> 29) & 1;
          if (sBit === 1 && rd(w) === 31) return KIND.CMP;
          /* add xD, xN, #0 は実質コピー。ただし S ビットが立っていれば
             旗を立てる計算なのでコピーとは呼べない。 */
          if (((w >>> 30) & 1) === 0 && ((w >>> 22) & 1) === 0 && ((w >>> 10) & 0xfff) === 0 && !sBit && (rn(w) === 31 || rd(w) === 31)) return KIND.MOVREG;
          return KIND.ARITH;
        }
        return KIND.OTHER;
      case 9:
        if (isLogicImm(w)) {
          const opc = (w >>> 29) & 3;
          if (opc === 3 && rd(w) === 31) return KIND.CMP;
          if (opc === 1 && rn(w) === 31) return KIND.MOVIMM;
          return KIND.LOGIC;
        }
        if (isMoveWide(w)) return KIND.MOVIMM;
        if (isBitfield(w)) return KIND.SHIFT;
        return KIND.OTHER;
      case 10:
        if (isNop(w)) return KIND.NOP;
        if (masked(w, 0xffe0001f) === 0xd4200000) return KIND.TRAP;
        if (isRet(w)) return KIND.RET;
        if (isCallImm(w)) return KIND.CALL;
        if (isRet(w)) return KIND.RET;
        if (isBranchImm(w)) return KIND.BRANCH;
        if (masked(w, 0xff000010) === 0x54000000 || masked(w, 0x7e000000) === 0x34000000) return KIND.CONDBR;
        if (isSvc(w) || isSystem(w)) return KIND.SYS;
        return KIND.OTHER;
      case 11:
        if (isCallImm(w)) return KIND.CALL;
        if (isIndirectCall(w)) return KIND.INDCALL;
        if (isRet(w)) return KIND.RET;
        if (isBranchImm(w) || isBr(w)) return KIND.BRANCH;
        if (masked(w, 0x7e000000) === 0x36000000) return KIND.CONDBR;
        return KIND.OTHER;
      case 12:
      case 14:
        if (masked(w, 0x3b000000) === 0x18000000) {
          if (masked(w, 0xff000000) === 0xdc000000) return KIND.OTHER;
          return isPrefetchLiteral(w) ? KIND.OTHER : KIND.LITERAL;
        }
        return classifyMemoryKind(w);
      case 13:
        if (isPacWord(w)) return KIND.SYS;
        if (isCondCompare(w)) return KIND.CMP;
        if (isMultiply(w)) return KIND.MUL;
        if (isDivide(w)) return KIND.DIV;
        if (isCondSelect(w)) return KIND.CSEL;
        if (isShiftOp(w) || isIntegerOneSourceBitOp(w)) return KIND.SHIFT;
        return KIND.OTHER;
      case 15:
        if (isFpCompare(w)) return KIND.CMP;
        if (isFpMulDiv(w)) return KIND.FMUL;
        if (isFpAddSub(w)) return KIND.FARITH;
        if (isFpToInt(w) || isFpFixedConvert(w) || isSimdScalarIntFloatConvert(w)) return KIND.FCONV;
        if (isFpDp1(w)) {
          /* FP one-source shares one encoding family. fabs/fneg/fsqrt are
             arithmetic; fcvt and the remaining conversion forms are conversions. */
          const op = (w >>> 15) & 0x3f;
          if (op === 1 || op === 2 || op === 3) return KIND.FARITH;
          return KIND.FCONV;
        }
        if (isFpImm(w)) return KIND.MOVIMM;
        if (isFpCondSelect(w)) return KIND.CSEL;
        if (isSimd(w)) return KIND.SIMD;
        return KIND.OTHER;
      default:
        return KIND.OTHER;
    }
  }

  /**
   * 詳しく読む版。UI から 1 命令だけ調べるときや、テストで使う。
   *
   * @param {number} w  4 バイトの語（リトルエンディアンで読んだもの）
   * @param {BigInt} pc その命令のアドレス
   */
  /* ── Unified WASM engine bridge (IIFE / classic-worker compatible) ── */

  let wasmBridge = null;
  let wasmBridgePromise = null;

  function isJsEngineForced() {
    if (typeof global !== 'undefined' && global) {
      const g = global.HEX_ENGINE ?? global.__HEX_ENGINE_MODE__;
      if (g != null && String(g).trim().toLowerCase() === 'js') return true;
    }
    if (typeof process !== 'undefined' && process && process.env && process.env.HEX_ENGINE != null) {
      if (String(process.env.HEX_ENGINE).trim().toLowerCase() === 'js') return true;
    }
    return false;
  }

  function setWasmBridge(bridge) {
    wasmBridge = (bridge && typeof bridge === 'object') ? bridge : null;
    return wasmBridge;
  }

  function getActiveWasmBridge() {
    if (isJsEngineForced()) return null;
    const bridge = wasmBridge || (global && global.__HEX_ENGINE_BRIDGE__) || null;
    if (!bridge) return null;
    if (typeof bridge.getEngineMode === 'function' && bridge.getEngineMode() === 'js') return null;
    return bridge;
  }

  let defaultWasmBridge = null;
  let wasmEngineApi = null;

  function initWasmBridge() {
    if (wasmBridge) return Promise.resolve(wasmBridge);
    if (wasmBridgePromise) return wasmBridgePromise;
    if (global?.__HEX_SCAN_BRIDGE__) {
      defaultWasmBridge = global.__HEX_SCAN_BRIDGE__;
      wasmBridge = defaultWasmBridge;
      return Promise.resolve(wasmBridge);
    }
    const bridgeSpec = './core/hex-engine-bridge.js';
    const wasmSpec = './core/hex-engine-wasm.js';
    try {
      wasmBridgePromise = Promise.all([
        import(bridgeSpec).catch(() => null),
        import(wasmSpec).catch(() => null),
      ]).then(([mod, wasmMod]) => {
        if (wasmMod && typeof wasmMod.getHexEngineExports === 'function') {
          wasmEngineApi = wasmMod;
        }
        if (mod && typeof mod.wasmDecodeArm64Word === 'function') {
          defaultWasmBridge = mod;
          wasmBridge = mod;
          return mod;
        }
        wasmBridgePromise = null;
        return null;
      }).catch(() => {
        wasmBridgePromise = null;
        return null;
      });
    } catch {
      wasmBridgePromise = null;
      return Promise.resolve(null);
    }
    return wasmBridgePromise;
  }

  // Opportunistically warm the bridge in ESM/browser runtimes without failing classic workers/vm.
  initWasmBridge();

  function buildDecodedFromWasm(w, pc, res) {
    const kind = res.kind;
    return {
      kind,
      kindName: KIND_NAME[kind] || 'OTHER',
      target: res.hasTarget ? res.target : null,
      pcRel: res.hasPcRel ? pcRelTarget(w, pc) : null,
      memory: res.hasMemory ? memoryAccess(w) : null,
      compareWith: res.hasCompareWith ? res.compareWith : null,
      rd: res.rd,
      rn: res.rn,
      rm: res.rm,
    };
  }

  function isExplicitWasmMode() {
    if (typeof global !== 'undefined' && global) {
      const g = global.HEX_ENGINE ?? global.__HEX_ENGINE_MODE__;
      if (g != null) return String(g).trim().toLowerCase() === 'wasm';
    }
    if (typeof process !== 'undefined' && process && process.env && process.env.HEX_ENGINE != null) {
      return String(process.env.HEX_ENGINE).trim().toLowerCase() === 'wasm';
    }
    return false;
  }

  function classifyWord(w) {
    // Single-word classification is ~80ns in JS vs ~1,100ns crossing JS<->WASM per word.
    // In auto mode, keep single-word classifyWord inline in JS (batch callers use classifyWordsBatch -> WASM);
    // honor explicit wasm mode and custom test bridges.
    const customBridge = (wasmBridge && wasmBridge !== defaultWasmBridge) || (!wasmBridge && global && global.__HEX_ENGINE_BRIDGE__ && global.__HEX_ENGINE_BRIDGE__ !== defaultWasmBridge);
    if (isExplicitWasmMode() || customBridge) {
      const bridge = getActiveWasmBridge();
      if (bridge && typeof bridge.wasmDecodeArm64Word === 'function') {
        const res = bridge.wasmDecodeArm64Word(w >>> 0, 0n);
        if (res && typeof res.kind === 'number') return res.kind;
      }
    }
    return classifyWordJs(w);
  }

  function decodeWordJs(w, pc) {
    const kind = classifyWordJs(w);
    const out = {
      kind,
      kindName: KIND_NAME[kind] || 'OTHER',
      target: null,       // 分岐・呼び出しの飛び先
      pcRel: null,        // adrp / adr が作るアドレス
      memory: null,       // メモリアクセスの詳細
      compareWith: null,  // cmp の相手が定数ならその値
      rd: rd(w), rn: rn(w), rm: rm(w),
    };
    out.target = wordTarget(w, pc);
    if (kind === KIND.ADRP) out.pcRel = pcRelTarget(w, pc);
    out.memory = memoryAccess(w);
    if (kind === KIND.CMP) out.compareWith = compareImmediate(w);
    return out;
  }

  function decodeWord(w, pc) {
    const bridge = getActiveWasmBridge();
    if (bridge && typeof bridge.wasmDecodeArm64Word === 'function') {
      const pcBig = typeof pc === 'bigint' ? pc : (pc == null ? 0n : BigInt(pc));
      const res = bridge.wasmDecodeArm64Word(w >>> 0, pcBig);
      if (res && typeof res.kind === 'number') {
        return buildDecodedFromWasm(w >>> 0, pcBig, res);
      }
    }
    return decodeWordJs(w, pc);
  }

  function decodeWordsBatch(words, basePc = 0n) {
    if (!words || typeof words.length !== 'number') return [];
    const count = words.length >>> 0;
    if (count === 0) return [];
    const basePcBig = typeof basePc === 'bigint' ? basePc : BigInt(basePc);
    const bridge = getActiveWasmBridge();
    if (bridge && typeof bridge.wasmDecodeArm64Batch === 'function') {
      const batch = bridge.wasmDecodeArm64Batch(words, basePcBig);
      if (Array.isArray(batch) && batch.length === count) {
        const out = new Array(count);
        for (let i = 0; i < count; i += 1) {
          out[i] = buildDecodedFromWasm(words[i] >>> 0, basePcBig + BigInt(i * 4), batch[i]);
        }
        return out;
      }
    }
    const out = new Array(count);
    for (let i = 0; i < count; i += 1) {
      out[i] = decodeWordJs(words[i] >>> 0, basePcBig + BigInt(i * 4));
    }
    return out;
  }

  function classifyWordsBatchFastWasm(words, count, out, bridge) {
    if (!wasmEngineApi || bridge !== defaultWasmBridge) return false;
    if (typeof wasmEngineApi.isWasmBulkMemorySupported === 'function' &&
        !wasmEngineApi.isWasmBulkMemorySupported()) {
      return false;
    }
    let ex = null;
    try {
      ex = wasmEngineApi.getHexEngineExports();
    } catch {
      return false;
    }
    if (!ex || !ex.memory ||
        typeof ex.hex_arm64_classify_batch !== 'function' ||
        typeof ex.hex_engine_scratch_reset !== 'function' ||
        typeof ex.hex_engine_scratch_alloc !== 'function') {
      return false;
    }
    const CHUNK_WORDS = 65536;
    const noteFastFallback = (reason, opts) => {
      if (bridge && typeof bridge.recordFallback === 'function') {
        bridge.recordFallback(`arm64_decode:${reason}`, opts);
      }
    };
    let isTrap = false;
    try {
      for (let offset = 0; offset < count; offset += CHUNK_WORDS) {
        const chunkLen = (count - offset) < CHUNK_WORDS ? (count - offset) : CHUNK_WORDS;
        ex.hex_engine_scratch_reset();
        const inPtr = ex.hex_engine_scratch_alloc(chunkLen * 4);
        const outPtr = ex.hex_engine_scratch_alloc(chunkLen);
        if (!inPtr || !outPtr) {
          noteFastFallback('scratch_oom');
          return false;
        }
        const inView = new Uint32Array(ex.memory.buffer, inPtr, chunkLen);
        if (words instanceof Uint32Array) {
          inView.set(words.subarray(offset, offset + chunkLen));
        } else {
          for (let i = 0; i < chunkLen; i += 1) inView[i] = words[offset + i] >>> 0;
        }
        const status = ex.hex_arm64_classify_batch(inPtr, chunkLen, outPtr);
        if (status !== 0) {
          noteFastFallback(`wasm_status_${status}`);
          return false;
        }
        out.set(new Uint8Array(ex.memory.buffer, outPtr, chunkLen), offset);
      }
      if (typeof bridge.recordWasmCall === 'function') {
        bridge.recordWasmCall('arm64_decode');
      }
      return true;
    } catch (err) {
      // REG-WASM-TRAP-STACK-CLEANUP (tests/audit-9993-batch-report.test.mjs): stack
      // exhaustion inside WASM is a RangeError. It used to keep the corrupt
      // instance, and the finally block then reset scratch on trapped exports.
      isTrap = typeof bridge.isWasmTrapError === 'function' ? bridge.isWasmTrapError(err)
        : err?.name === 'RuntimeError';
      if (isTrap && wasmEngineApi && typeof wasmEngineApi.invalidateHexEngineInstanceOnTrap === 'function') {
        wasmEngineApi.invalidateHexEngineInstanceOnTrap();
      }
      noteFastFallback(isTrap ? 'wasm_exception' : 'js_exception', { isWasmTrap: isTrap });
      return false;
    } finally {
      if (!isTrap) {
        try {
          ex.hex_engine_scratch_reset();
        } catch (resetErr) {
          noteFastFallback('scratch_reset_failed', resetErr);
        }
      }
    }
  }

  function classifyWordsBatch(words) {
    if (!words || typeof words.length !== 'number') return new Uint8Array(0);
    const count = words.length >>> 0;
    const out = new Uint8Array(count);
    if (count === 0) return out;
    const bridge = getActiveWasmBridge();
    if (bridge) {
      if (typeof bridge.wasmClassifyArm64Batch === 'function') {
        const kinds = bridge.wasmClassifyArm64Batch(words);
        if (kinds && typeof kinds.length === 'number' && kinds.length === count) {
          if (kinds instanceof Uint8Array) return kinds;
          for (let i = 0; i < count; i += 1) out[i] = kinds[i];
          return out;
        }
      }
      if (classifyWordsBatchFastWasm(words, count, out, bridge)) {
        return out;
      }
      if (typeof bridge.wasmDecodeArm64Batch === 'function') {
        const batch = bridge.wasmDecodeArm64Batch(words, 0n);
        if (Array.isArray(batch) && batch.length === count) {
          for (let i = 0; i < count; i += 1) out[i] = batch[i].kind;
          return out;
        }
      }
    }
    for (let i = 0; i < count; i += 1) out[i] = classifyWordJs(words[i] >>> 0);
    return out;
  }

  /* ── 関数の切れ目の手がかり ─────────────────────────────── */

  /** stp xN, xM, [sp, …] — スタックへの 2 本組の書き込み。プロローグの目印。 */
  /*
   * stp xN, xM, [sp, …] — 関数の入口でレジスタを退避する形。
   *
   * bit 25 を見落とすと `mov x20, x0`（orr x20, xzr, x0）まで当てはまってしまう。
   * これは例外処理の合流点によく出る命令なので、関数の先頭を推測するときに
   * 2 万か所以上の嘘の「関数の始まり」を生んでいた。
   */
  function isStpToSp(w) {
    return ((w >>> 30) & 3) === 2 &&        // 64 ビットの組
           ((w >>> 27) & 7) === 5 &&        // 組の読み書き
           ((w >>> 26) & 1) === 0 &&        // 整数（SIMD ではない）
           ((w >>> 25) & 1) === 0 &&        // ここが 1 なら別の命令
           ((w >>> 23) & 3) !== 0 &&        // stnp を除外
           ((w >>> 22) & 1) === 0 &&        // 書き込み
           rn(w) === 31;                    // 土台が sp
  }

  /** sub sp, sp, #imm — スタックの確保。 */
  function isSubSp(w) {
    return ((w >>> 23) & 0x1ff) === 0x1a2 && rn(w) === 31 && rd(w) === 31;
  }

  function looksLikePrologue(w) {
    return isStpToSp(w) || isSubSp(w) ||
           w === 0xd503245f || w === 0xd50324df ||     // bti c / bti jc (exclude bti j and bare bti)
           w === 0xd503233f || w === 0xd503237f;        // paciasp / pacibsp
  }

  /** 関数の終わりになりうる語（ret / 無条件 b / br / brk）。 */
  function looksLikeEnd(w) {
    return isRet(w) ||
           isBranchImm(w) ||
           isBr(w) ||
           masked(w, 0xffe0001f) === 0xd4200000;
  }

  global.Words = {
    KIND, KIND_NAME,
    masked, signExtend,
    branchImm26, condBranchTarget, literalTarget, wordTarget, pcRelTarget, pairedOffset,
    memoryAccess, compareImmediate, isPrefetchImmediate, isPrefetchUnscaled, isPrefetchRegister, isPrefetchLiteral,
    isCallImm, isBranchImm, isCondBranch, isIndirectCall, isRet, isBr,
    isCompare, isMultiply, isDivide, isShiftOp, isFpMulDiv, isFpAddSub, isFpCondSelect, isSimd, isMoveWide,
    isNop, writesFpDestination,
    isStpToSp, isSubSp, looksLikePrologue, looksLikeEnd,
    classifyWord, decodeWord, classifyWordsBatch, decodeWordsBatch,
    setWasmBridge, initWasmBridge, isExplicitWasmMode,
  };
})(typeof self !== 'undefined' ? self : globalThis);
