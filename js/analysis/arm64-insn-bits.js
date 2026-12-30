/**
 * Shared ARM64 instruction bit-level decoder and RMW core.
 * 1:1 parity implementation of cpp/include/arm64_insn_bits.hpp for JS fallbacks.
 * Zero external dependencies.
 */

export const INSN_CLASS = Object.freeze({
  OTHER: 0,
  ARITH: 1,
  MULDIV: 2,
  BITWISE: 3,
  FP_SIMD: 4,
  LOAD: 5,
  STORE: 6,
  COND_BR: 7,
  UNCOND_BR: 8,
  CALL_DIR: 9,
  CALL_IND: 10,
  CRYPTO_SYS: 11,
});

export function readU32LE(u8, off) {
  return ((u8[off]) |
    (u8[off + 1] << 8) |
    (u8[off + 2] << 16) |
    (u8[off + 3] << 24)) >>> 0;
}

export function isHwCrypto(w) {
  w = w >>> 0;
  if (((w & 0xFF3E0C00) >>> 0) === 0x4E280800) {
    const op = (w >>> 12) & 0x1F;
    if (op >= 4 && op <= 7) return true;
  }
  if (((w & 0xFF208C00) >>> 0) === 0x5E000000) return true;
  if (((w & 0xFF3E0C00) >>> 0) === 0x5E280800) return true;
  if (((w & 0xFF000000) >>> 0) === 0xCE000000) return true;
  if (((w & 0x7FE0E000) >>> 0) === 0x1AC04000) return true;
  return false;
}

export function isRet(w) {
  w = w >>> 0;
  return (((w & 0xFFFFFC1F) >>> 0) === 0xD65F0000) ||
    // REG-PAC-SCAN (tiny-func-classifier.test.mjs): RETAASPPC #-1024
    // and RETAASPPC X16 terminate a function like RETAA.
    ((w & 0xFFC0001F) >>> 0) === 0x5500001F ||
    ((w & 0xFFFFFBE0) >>> 0) === 0xD65F0BE0;
}

// REG-PAC-REGS (tiny-func-classifier.test.mjs): PACIA1716 implicitly
// replaces X17. Mirror pauth_destination in arm64_insn_bits.hpp.
function pauthDestination(w) {
  if (((w & 0xffffff3f) >>> 0) === 0xd503211f) return 17;
  if (((w & 0xffffff1f) >>> 0) === 0xd503231f || w === 0xd50320ff) return 30;
  if (((w & 0xffffe000) >>> 0) === 0xdac10000 || ((w & 0xffffe3e0) >>> 0) === 0xdac123e0 ||
      ((w & 0xfffffbe0) >>> 0) === 0xdac143e0 || ((w & 0xfffffbff) >>> 0) === 0xdac1a3fe ||
      ((w & 0xffe0fc00) >>> 0) === 0x9ac03000) return w & 31;
  return 32;
}

export function isPauthBr(w) {
  w = w >>> 0;
  return ((w & 0xFFFFF81F) >>> 0) === 0xD61F081F ||
    ((w & 0xFFFFF800) >>> 0) === 0xD71F0800;
}

export function decodeBrReg(w) {
  w = w >>> 0;
  if (((w & 0xFFFFFC1F) >>> 0) === 0xD61F0000 || isPauthBr(w)) {
    return (w >>> 5) & 31;
  }
  return -1;
}

export function isPauthBlr(w) {
  w = w >>> 0;
  return ((w & 0xFFFFF81F) >>> 0) === 0xD63F081F ||
    ((w & 0xFFFFF800) >>> 0) === 0xD73F0800;
}

export function isCallOrRet(w) {
  w = w >>> 0;
  if (((w & 0xFC000000) >>> 0) === 0x94000000) return true;
  if (((w & 0xFFFFFC1F) >>> 0) === 0xD63F0000) return true;
  if (isPauthBlr(w)) return true;
  return isRet(w);
}

export function isUncondBranch(w) {
  w = w >>> 0;
  if (((w & 0xFC000000) >>> 0) === 0x14000000) return true;
  return decodeBrReg(w) >= 0;
}

export function isCondBranch(w) {
  w = w >>> 0;
  if (((w & 0xFF000010) >>> 0) === 0x54000000) return true;
  if (((w & 0x7E000000) >>> 0) === 0x34000000) return true;
  if (((w & 0x7E000000) >>> 0) === 0x36000000) return true;
  return false;
}

export function isNeonStructLdst(w) {
  w = w >>> 0;
  return ((w & 0xBFBF0000) >>> 0) === 0x0C000000 ||
    ((w & 0xBFA00000) >>> 0) === 0x0C800000 ||
    ((w & 0xBF9F0000) >>> 0) === 0x0D000000 ||
    ((w & 0xBF800000) >>> 0) === 0x0D800000;
}

// PR #10197, REG-NEON-USAGE (tests/scan-parallel-equivalence.test.mjs).
// Match decode_neon_struct before recording any operands. 0x0c001000 has
// no register list and 0x0d00e000 would be an unallocated replicate store.
function decodeNeonStructList(w) {
  const size = (w >>> 10) & 3;
  if (!(w & 0x01000000)) {
    const opcode = (w >>> 12) & 15;
    const interleaved = opcode === 0 || opcode === 4 || opcode === 8;
    if (interleaved && size === 3 && !(w & 0x40000000)) return null;
    switch (opcode) {
      case 0: case 2: return { count:4, lane:false };
      case 4: case 6: return { count:3, lane:false };
      case 7: return { count:1, lane:false };
      case 8: case 10: return { count:2, lane:false };
      default: return null;
    }
  }
  const opcode = (w >>> 13) & 7;
  const scale = opcode >>> 1;
  const s = (w >>> 12) & 1;
  if (scale === 1 && (size & 1)) return null;
  if (scale === 2 && (size > 1 || (size === 1 && s))) return null;
  if (scale === 3 && (!(w & 0x00400000) || s)) return null;
  const count = 1 + ((opcode & 1) << 1) + ((w >>> 21) & 1);
  return { count, lane:scale !== 3 };
}

// REG-EXTR: reserved W shifts (#32..63) and CSEL with S=1 must
// preserve the base register. See audit-fix-lane04.test.mjs.
function isExtr(w) {
  const sf = w >>> 31;
  return (w & 0x7fa00000) === 0x13800000 && sf === ((w >>> 22) & 1) &&
    (sf !== 0 || !(w & 0x8000));
}

// DEC-R10-001/002: match is_bitfield and is_logic_imm for GP usage.
function isBitfield(w) {
  const sf = w >>> 31;
  return (w & 0x1f800000) === 0x13000000 && ((w >>> 29) & 3) !== 3 &&
    sf === ((w >>> 22) & 1) && (sf !== 0 || !(w & 0x00208000));
}

function isLogicImm(w) {
  if ((w & 0x1f800000) !== 0x12000000) return false;
  const n = (w >>> 22) & 1;
  const bits = (n << 6) | (~(w >>> 10) & 63);
  return n <= (w >>> 31) && (bits & (bits - 1)) !== 0;
}

function isCondSelect(w) {
  return (w & 0x3fe00800) === 0x1a800000;
}

// HEX-AUDIT-R2-B-01: only the word/dword LDAPR forms have post-index.
export function isLdaprPostIndex(w) {
  return ((w & 0xBFFFFC00) >>> 0) === 0x99C00800;
}

export function isLdaprInsn(w) {
  w = w >>> 0;
  return ((w & 0x3FFFFC00) >>> 0) === 0x38BFC000 || isLdaprPostIndex(w);
}

export function isLdapurStlurInsn(w) {
  w = w >>> 0;
  if (((w & 0x3F200C00) >>> 0) !== 0x19000000) return false;
  const size = (w >>> 30) & 3;
  const opc = (w >>> 22) & 3;
  return !(opc === 2 && size === 3) && !(opc === 3 && size >= 2);
}

export function isLdraaLdrabInsn(w) {
  w = w >>> 0;
  return ((w & 0xFF200400) >>> 0) === 0xF8200400;
}

export function decodeImmMem(w) {
  w = w >>> 0;
  const isUnsignedOff = ((w & 0x3B000000) >>> 0) === 0x39000000;
  const idxMode = (w >>> 10) & 3;
  const isImm9Off = ((w & 0x3B200000) >>> 0) === 0x38000000 &&
    (idxMode === 0 || idxMode === 1 || idxMode === 3);
  if (!isUnsignedOff && !isImm9Off) return null;

  const size = (w >>> 30) & 3;
  const v = (w >>> 26) & 1;
  const opc = (w >>> 22) & 3;

  let width = 0;
  let isStore = false;
  if (v === 0) {
    if (opc === 0) {
      isStore = true;
      width = 1 << size;
    } else if (opc === 1) {
      isStore = false;
      width = 1 << size;
    } else if (opc === 2) {
      if (size === 3) return null;
      isStore = false;
      width = 1 << size;
    } else {
      if (size >= 2) return null;
      isStore = false;
      width = 1 << size;
    }
  } else {
    const scale = size | ((opc & 2) ? 4 : 0);
    if (scale > 4) return null;
    isStore = (opc & 1) === 0;
    width = 1 << scale;
  }

  let disp = 0;
  if (isUnsignedOff) {
    const imm12 = (w >>> 10) & 0xFFF;
    disp = (imm12 * width) | 0;
  } else {
    let imm9 = (w >>> 12) & 0x1FF;
    if (imm9 & 0x100) imm9 |= ~0x1FF;
    disp = imm9 | 0;
  }

  const effectiveIdxMode = isUnsignedOff ? 0 : idxMode;
  return {
    valid: true,
    isStore,
    isFloat: v !== 0,
    width,
    rt: w & 31,
    rn: (w >>> 5) & 31,
    disp,
    idxMode: effectiveIdxMode,
    writeback: !isUnsignedOff && (idxMode === 1 || idxMode === 3),
    isPostIndex: !isUnsignedOff && idxMode === 1,
  };
}

export function decodeRegOffsetLoad(w) {
  w = w >>> 0;
  if (((w & 0x3B200C00) >>> 0) !== 0x38200800) return null;
  if (((w >>> 14) & 1) === 0) return null;
  if ((w & 0x04000000) !== 0) return null;
  const size = (w >>> 30) & 3;
  const opc = (w >>> 22) & 3;
  if (opc === 0) return null;
  if (opc === 2 && size === 3) return null;
  if (opc === 3 && size >= 2) return null;
  return {
    rt: w & 31,
    rn: (w >>> 5) & 31,
    rm: (w >>> 16) & 31,
    width: 1 << size,
  };
}

export function decodeArithAddSub(w) {
  w = w >>> 0;
  if (((w & 0x1F800000) >>> 0) === 0x11000000) {
    const rd = w & 31;
    if (rd === 31) return null;
    return {
      isSub: ((w >>> 30) & 1) !== 0,
      isFloat: false,
      rd,
      rn: (w >>> 5) & 31,
      rm: 31,
      hasRm: false,
    };
  }
  if (((w & 0x1F200000) >>> 0) === 0x0B000000 && ((w >>> 22) & 3) !== 3) {
    const rd = w & 31;
    if (rd === 31) return null;
    return {
      isSub: ((w >>> 30) & 1) !== 0,
      isFloat: false,
      rd,
      rn: (w >>> 5) & 31,
      rm: (w >>> 16) & 31,
      hasRm: true,
    };
  }
  if (((w & 0x1FE00000) >>> 0) === 0x0B200000) {
    const rd = w & 31;
    if (rd === 31) return null;
    return {
      isSub: ((w >>> 30) & 1) !== 0,
      isFloat: false,
      rd,
      rn: (w >>> 5) & 31,
      rm: (w >>> 16) & 31,
      hasRm: true,
    };
  }
  if (((w & 0xFF20EC00) >>> 0) === 0x1E202800) {
    const ftype = (w >>> 22) & 3;
    const opcode = (w >>> 12) & 0xF;
    if (ftype <= 1 && (opcode === 2 || opcode === 3)) {
      return {
        isSub: opcode === 3,
        isFloat: true,
        rd: w & 31,
        rn: (w >>> 5) & 31,
        rm: (w >>> 16) & 31,
        hasRm: true,
      };
    }
  }
  return null;
}

export function isClampOrCond(w) {
  w = w >>> 0;
  if (isCondSelect(w)) return true;
  if (((w & 0xFF200C00) >>> 0) === 0x1E200C00) return true;
  if (((w & 0xFF20CC00) >>> 0) === 0x1E204800) {
    const op = (w >>> 12) & 0xF;
    if (op >= 4 && op <= 7) return true;
  }
  if (((w & 0x3F80001F) >>> 0) === 0x3100001F) return true;
  if (((w & 0x3F20001F) >>> 0) === 0x2B00001F) return true;
  if (((w & 0xFF20FC07) >>> 0) === 0x1E202000) return true;
  return isCondBranch(w);
}

export function decodeCmpImm(w) {
  w = w >>> 0;
  if (((w & 0x7F80001F) >>> 0) !== 0x7100001F) return null;
  const rn = (w >>> 5) & 31;
  const imm12 = (w >>> 10) & 0xFFF;
  const sh = (w >>> 22) & 1;
  return { rn, imm: sh ? (imm12 << 12) : imm12 };
}

export function decodeBHiHs(w) {
  w = w >>> 0;
  if (((w & 0xFF000010) >>> 0) !== 0x54000000) return null;
  const cond = w & 0xF;
  if (cond === 8) return { isHi: true };
  if (cond === 2) return { isHi: false };
  return null;
}

export function decodeAdrp(w) {
  w = w >>> 0;
  if (((w & 0x9F000000) >>> 0) !== 0x90000000) return null;
  const immhi = (w >>> 5) & 0x7FFFF;
  const immlo = (w >>> 29) & 3;
  let imm = BigInt((immhi << 2) | immlo);
  if (imm & (1n << 20n)) imm -= (1n << 21n);
  return { rd: w & 31, pageDelta: imm << 12n };
}

export function decodeAdr(w) {
  w = w >>> 0;
  if (((w & 0x9F000000) >>> 0) !== 0x10000000) return null;
  const immhi = (w >>> 5) & 0x7FFFF;
  const immlo = (w >>> 29) & 3;
  let imm = BigInt((immhi << 2) | immlo);
  if (imm & (1n << 20n)) imm -= (1n << 21n);
  return { rd: w & 31, delta: imm };
}

export function decodeAddImm(w) {
  w = w >>> 0;
  if (((w & 0x7F800000) >>> 0) !== 0x11000000) return null;
  const imm12 = (w >>> 10) & 0xFFF;
  const sh = (w >>> 22) & 1;
  return {
    rd: w & 31,
    rn: (w >>> 5) & 31,
    imm: sh ? (imm12 << 12) : imm12,
  };
}

export function isStpFpLr(w) {
  w = w >>> 0;
  return (((w & 0xFFC07FFF) >>> 0) === 0xA9807BFD) ||
    (((w & 0xFFC07FFF) >>> 0) === 0xA9007BFD);
}

export function decodeSubSpImm(w) {
  w = w >>> 0;
  if (((w & 0xFF8003FF) >>> 0) !== 0xD10003FF) return -1;
  const imm12 = (w >>> 10) & 0xFFF;
  const sh = (w >>> 22) & 1;
  return sh ? (imm12 << 12) : imm12;
}

// C2 (part3-c2.test.mjs): share classification and register masks
// for literal loads, LSE operations and flag-only conditional compares.
function isLdrLiteral(w) {
  return (w & 0x3b000000) === 0x18000000 && (w >>> 30) !== 3;
}

function isLseRmw(w) {
  return (w & 0x3f200c00) === 0x38200000 && ((w >>> 12) & 15) < 9;
}

export function classifyInsn(w) {
  w = w >>> 0;
  if (isHwCrypto(w) || pauthDestination(w) < 32 || w === 0xd50324ff) return INSN_CLASS.CRYPTO_SYS;
  if (((w & 0xFFE0001F) >>> 0) === 0xD4000001) return INSN_CLASS.CRYPTO_SYS;
  if (((w & 0xFC000000) >>> 0) === 0x94000000) return INSN_CLASS.CALL_DIR;
  if (((w & 0xFFFFFC1F) >>> 0) === 0xD63F0000 || isPauthBlr(w)) {
    return INSN_CLASS.CALL_IND;
  }
  if (isCondBranch(w)) return INSN_CLASS.COND_BR;
  if (isUncondBranch(w) || isRet(w)) return INSN_CLASS.UNCOND_BR;

  if (isLdrLiteral(w)) return INSN_CLASS.LOAD;
  if (isLseRmw(w)) return (w & 0x0080801f) === 31 ? INSN_CLASS.STORE : INSN_CLASS.LOAD;
  const unaryOp = (w >>> 10) & 63;
  if ((w & 0x7fff0000) === 0x5ac00000 && unaryOp <= 5 && (unaryOp !== 3 || (w >>> 31))) {
    return INSN_CLASS.BITWISE;
  }
  const mem = decodeImmMem(w);
  if (mem) return mem.isStore ? INSN_CLASS.STORE : INSN_CLASS.LOAD;
  if (decodeRegOffsetLoad(w)) return INSN_CLASS.LOAD;
  if (((w & 0x3B200C00) >>> 0) === 0x38200800) {
    if (((w >>> 14) & 1) === 0) return INSN_CLASS.OTHER;
    const size = (w >>> 30) & 3;
    const v = (w >>> 26) & 1;
    const opc = (w >>> 22) & 3;
    if (v === 0) {
      if ((opc === 2 && size === 3) || (opc === 3 && size >= 2)) {
        return INSN_CLASS.OTHER;
      }
      return opc === 0 ? INSN_CLASS.STORE : INSN_CLASS.LOAD;
    }
    const scale = size | ((opc & 2) ? 4 : 0);
    if (scale > 4) return INSN_CLASS.OTHER;
    return (opc & 1) === 0 ? INSN_CLASS.STORE : INSN_CLASS.LOAD;
  }
  if (((w & 0x3B200400) >>> 0) === 0x38000400) {
    const size = (w >>> 30) & 3;
    const v = (w >>> 26) & 1;
    const opc = (w >>> 22) & 3;
    if (v === 0) {
      if ((opc === 2 && size === 3) || (opc === 3 && size >= 2)) {
        return INSN_CLASS.OTHER;
      }
      return opc === 0 ? INSN_CLASS.STORE : INSN_CLASS.LOAD;
    }
    const scale = size | ((opc & 2) ? 4 : 0);
    if (scale > 4) return INSN_CLASS.OTHER;
    return (opc & 1) === 0 ? INSN_CLASS.STORE : INSN_CLASS.LOAD;
  }
  if (isLdaprInsn(w) || isLdraaLdrabInsn(w)) return INSN_CLASS.LOAD;
  if (isLdapurStlurInsn(w)) {
    return (((w >>> 22) & 3) === 0) ? INSN_CLASS.STORE : INSN_CLASS.LOAD;
  }
  if (isNeonStructLdst(w)) {
    if (!decodeNeonStructList(w)) return INSN_CLASS.OTHER;
    return (((w >>> 22) & 1) !== 0) ? INSN_CLASS.LOAD : INSN_CLASS.STORE;
  }
  if (((w & 0x3A000000) >>> 0) === 0x28000000) {
    const opc = (w >>> 30) & 3;
    const isFp = ((w >>> 26) & 1) !== 0;
    const mode = (w >>> 23) & 3;
    if (opc === 3 || (!isFp && opc === 1 && mode === 0)) return INSN_CLASS.OTHER;
    return ((w >>> 22) & 1) ? INSN_CLASS.LOAD : INSN_CLASS.STORE;
  }

  if (((w & 0x1E000000) >>> 0) === 0x1E000000 ||
      ((w & 0x0F000000) >>> 0) === 0x0E000000 ||
      ((w & 0x5E000000) >>> 0) === 0x4E000000) {
    return INSN_CLASS.FP_SIMD;
  }
  if (((w & 0x1F000000) >>> 0) === 0x1B000000 ||
      ((w & 0x7FE0F800) >>> 0) === 0x1AC00800) {
    return INSN_CLASS.MULDIV;
  }
  if (((w & 0x1F800000) >>> 0) === 0x11000000 ||
      ((w & 0x1F000000) >>> 0) === 0x0B000000 ||
      ((w & 0x1FE0FC00) >>> 0) === 0x1A000000) {
    return INSN_CLASS.ARITH;
  }
  if (((w & 0x1F000000) >>> 0) === 0x0A000000) {
    const opc = (w >>> 29) & 3;
    const N = (w >>> 21) & 1;
    const rn = (w >>> 5) & 31;
    if (opc === 1 && N === 0 && rn === 31) return INSN_CLASS.OTHER;
    return INSN_CLASS.BITWISE;
  }
  if (((w & 0x1F800000) >>> 0) === 0x12000000) {
    const opc = (w >>> 29) & 3;
    const rn = (w >>> 5) & 31;
    if (opc === 1 && rn === 31) return INSN_CLASS.OTHER;
    return INSN_CLASS.BITWISE;
  }
  if (((w & 0x1F800000) >>> 0) === 0x13000000 ||
      ((w & 0x7FE0F000) >>> 0) === 0x1AC02000 ||
      isExtr(w)) {
    return INSN_CLASS.BITWISE;
  }
  return INSN_CLASS.OTHER;
}

// Match the target decoder's scalar integer/FP transfer checks.
// Only D[1] is allocated for type 2. W/D and X/S FMOV are reserved.
function isFpIntTransfer(w) {
  const type = (w >>> 22) & 3;
  const op = (w >>> 16) & 31;
  const sf = w >>> 31;
  if ((w & 0x7f20fc00) === 0x1e200000) {
    if (type === 2) return sf !== 0 && (op === 14 || op === 15);
    if (op === 30) return !sf && type === 1;
    if (op === 6 || op === 7) return type === 3 || sf === type;
    return op < 6 || (op & 7) < 2;
  }
  return (w & 0x7f200000) === 0x1e000000 && type !== 2 &&
    ((op & 30) === 2 || (op & 30) === 24) && (sf !== 0 || (w & 0x8000) !== 0);
}

export function decodeRegUsage(w) {
  w = w >>> 0;
  const u = {
    gpRead: 0,
    gpWrite: 0,
    fpRead: 0,
    fpWrite: 0,
    gpBaseRead: 0,
    retWriteKind: 0,
    isCall: false,
    isRet: false,
    isBranch: false,
  };
  const addGpR = (r) => { if (r < 31) u.gpRead = (u.gpRead | (1 << r)) >>> 0; };
  const addGpW = (r, is64) => {
    if (r < 31) {
      u.gpWrite = (u.gpWrite | (1 << r)) >>> 0;
      if (r === 0) u.retWriteKind = is64 ? 2 : 1;
    }
  };
  const addFpR = (r) => { if (r < 32) u.fpRead = (u.fpRead | (1 << r)) >>> 0; };
  const addFpW = (r, is64) => {
    if (r < 32) {
      u.fpWrite = (u.fpWrite | (1 << r)) >>> 0;
      if (r === 0) u.retWriteKind = is64 ? 4 : 3;
    }
  };

  const pac = pauthDestination(w);
  if (pac < 32) {
    addGpW(pac, true);
    if (((w & 0xffe0fc00) >>> 0) === 0x9ac03000) {
      addGpR((w >>> 5) & 31);
      addGpR((w >>> 16) & 31);
    } else {
      addGpR(pac);
      if (((w & 0xffffff3f) >>> 0) === 0xd503211f) addGpR(16);
      if (((w & 0xffffe000) >>> 0) === 0xdac10000) addGpR((w >>> 5) & 31);
    }
    return u;
  }
  if (isRet(w)) {
    u.isRet = true;
    // REG-PAC-LINK (tiny-func-classifier.test.mjs): RETAASPPCR X16
    // reads X16 and LR. The immediate return reads only LR.
    if (((w & 0xfffffbe0) >>> 0) === 0xd65f0be0) {
      addGpR(30);
      addGpR(w & 31);
    } else if (((w & 0xffc0001f) >>> 0) === 0x5500001f) addGpR(30);
    return u;
  }
  if (((w & 0xFC000000) >>> 0) === 0x94000000) { u.isCall = true; return u; }
  if (((w & 0xFFFFFC1F) >>> 0) === 0xD63F0000 || isPauthBlr(w)) {
    u.isCall = true;
    addGpR((w >>> 5) & 31);
    // REG-PAC-LINK: BLRAA X9,X10 and BLRAAZ X9 both replace LR.
    if (isPauthBlr(w)) addGpW(30, true);
    if (isPauthBlr(w) && (w & 0x01000000) !== 0) {
      addGpR(w & 31);
    }
    return u;
  }
  if (((w & 0xFC000000) >>> 0) === 0x14000000) { u.isBranch = true; return u; }
  if (((w & 0xFFFFFC1F) >>> 0) === 0xD61F0000 || isPauthBr(w)) {
    u.isBranch = true;
    addGpR((w >>> 5) & 31);
    if (isPauthBr(w) && (w & 0x01000000) !== 0) {
      addGpR(w & 31);
    }
    return u;
  }
  if (((w & 0xFF000010) >>> 0) === 0x54000000) { u.isBranch = true; return u; }
  if (((w & 0x7E000000) >>> 0) === 0x34000000 || ((w & 0x7E000000) >>> 0) === 0x36000000) {
    u.isBranch = true;
    addGpR(w & 31);
    return u;
  }

  const mem = decodeImmMem(w);
  if (mem) {
    if (mem.rn < 31) {
      u.gpRead = (u.gpRead | (1 << mem.rn)) >>> 0;
      u.gpBaseRead = (u.gpBaseRead | (1 << mem.rn)) >>> 0;
      if (mem.writeback) {
        u.gpWrite = (u.gpWrite | (1 << mem.rn)) >>> 0;
      }
    }
    if (mem.isStore) {
      if (mem.isFloat) addFpR(mem.rt);
      else addGpR(mem.rt);
    } else {
      const isSigned64 = !mem.isFloat && (((w >>> 22) & 3) === 2);
      if (mem.isFloat) addFpW(mem.rt, mem.width >= 8);
      else addGpW(mem.rt, mem.width >= 8 || isSigned64);
    }
    return u;
  }

  // B10-010: LDXR X19,[X1] and FMOV X19,D0 overwrite a pending
  // ADRP page. See wasm-xref-linker.test.mjs for the reverse controls.
  if ((w & 0x3f000000) === 0x08000000) {
    const ordered = (w & 0x00800000) !== 0;
    const load = (w & 0x00400000) !== 0;
    const pair = (w & 0x00200000) !== 0;
    const size = w >>> 30;
    const rs = (w >>> 16) & 31, rt = w & 31, rt2 = (w >>> 10) & 31;
    if (ordered) {
      if (rt2 !== 31 || (!pair && rs !== 31)) return u;
    } else if (pair && size < 2) {
      if (rt2 !== 31 || ((rs | rt) & 1)) return u;
    } else if ((!pair && rt2 !== 31) || (load && rs !== 31)) {
      return u;
    }
    addGpR((w >>> 5) & 31);
    u.gpBaseRead = u.gpRead;
    if (pair && (ordered || size < 2)) {
      const is64 = ordered ? size === 3 : size === 1;
      addGpR(rs);
      addGpR(rt);
      addGpW(rs, is64);
      if (!ordered) {
        addGpR(rs + 1);
        addGpR(rt + 1);
        addGpW(rs + 1, is64);
      }
    } else if (load) {
      addGpW(rt, size === 3);
      if (pair) addGpW(rt2, size === 3);
    } else {
      addGpR(rt);
      if (pair) addGpR(rt2);
      if (!ordered) addGpW(rs, false);
    }
    return u;
  }
  if (isLseRmw(w)) {
    addGpR((w >>> 5) & 31);
    u.gpBaseRead = u.gpRead;
    addGpR((w >>> 16) & 31);
    addGpW(w & 31, (w >>> 30) === 3);
    return u;
  }
  if (isFpIntTransfer(w)) {
    const op = (w >>> 16) & 31;
    const type = (w >>> 22) & 3;
    const rn = (w >>> 5) & 31, rd = w & 31;
    if (op === 2 || op === 3 || op === 7 || op === 15) {
      addGpR(rn);
      if (op === 15) addFpR(rd);
      addFpW(rd, type === 1 || type === 2);
    } else {
      addFpR(rn);
      addGpW(rd, (w >>> 31) !== 0);
    }
    return u;
  }

  // ARM64-R3D1-002: MRS/SYSL define Rt, MSR/SYS read it.
  if (((w & 0xffc00000) >>> 0) === 0xd5000000 && (w & 0x00180000)) {
    if (w & 0x00200000) addGpW(w & 31, true);
    else addGpR(w & 31);
    return u;
  }
  if (isLdrLiteral(w)) {
    if (w & 0x04000000) addFpW(w & 31, (w >>> 30) !== 0);
    else addGpW(w & 31, (w >>> 30) !== 0);
    return u;
  }

  // PR #10197, REG-OFFSET-USAGE (tests/scan-parallel-equivalence.test.mjs).
  // STR Q0,[X2,X3,LSL #4] reads V0 and both GPs. Only X2 is the base.
  // Reuse classification to exclude PRFM and reserved options and scales.
  if ((w & 0x3b200c00) === 0x38200800) {
    const kind = classifyInsn(w);
    if (kind !== INSN_CLASS.LOAD && kind !== INSN_CLASS.STORE) return u;
    const rt = w & 31;
    addGpR((w >>> 5) & 31);
    u.gpBaseRead = u.gpRead;
    addGpR((w >>> 16) & 31);
    const vector = (w & 0x04000000) !== 0;
    if (kind === INSN_CLASS.STORE) {
      if (vector) addFpR(rt);
      else addGpR(rt);
    } else if (vector) {
      addFpW(rt, (w >>> 30) === 3 || (w & 0x00800000) !== 0);
    } else {
      addGpW(rt, (w >>> 30) === 3 || ((w >>> 22) & 3) === 2);
    }
    return u;
  }

  if (isLdaprInsn(w)) {
    const rn = (w >>> 5) & 31;
    const rt = w & 31;
    const post = isLdaprPostIndex(w);
    if (rn < 31) {
      u.gpRead = (u.gpRead | (1 << rn)) >>> 0;
      u.gpBaseRead = (u.gpBaseRead | (1 << rn)) >>> 0;
      if (post) addGpW(rn, true);
    }
    addGpW(rt, ((w >>> 30) & 3) === 3);
    // HEX-AUDIT-R2-B-01: constrained overlapping writeback does not prove X0's width.
    if (post && rn === 0 && rt === 0) u.retWriteKind = 0;
    return u;
  }
  if (isLdapurStlurInsn(w)) {
    const rn = (w >>> 5) & 31;
    const rt = w & 31;
    const size = (w >>> 30) & 3;
    const opc = (w >>> 22) & 3;
    if (rn < 31) {
      u.gpRead = (u.gpRead | (1 << rn)) >>> 0;
      u.gpBaseRead = (u.gpBaseRead | (1 << rn)) >>> 0;
    }
    if (opc === 0) addGpR(rt);
    else addGpW(rt, size === 3 || opc === 2);
    return u;
  }
  if (isLdraaLdrabInsn(w)) {
    const rn = (w >>> 5) & 31;
    const rt = w & 31;
    if (rn < 31) {
      u.gpRead = (u.gpRead | (1 << rn)) >>> 0;
      u.gpBaseRead = (u.gpBaseRead | (1 << rn)) >>> 0;
      // REG-AUTH-WB: LDRAA X1,[X0,#8]! writes X0 unless overlapping (part3-c2).
      if (w & 0x800) addGpW(rn, true);
    }
    addGpW(rt, true);
    if ((w & 0x800) && rn === 0 && rt === 0) u.retWriteKind = 0;
    return u;
  }

  if (isNeonStructLdst(w)) {
    const list = decodeNeonStructList(w);
    if (!list) return u;
    const rn = (w >>> 5) & 31;
    const rt = w & 31;
    const isLoad = ((w >>> 22) & 1) !== 0;
    const isPost = ((w >>> 23) & 1) !== 0;
    if (rn < 31) {
      u.gpRead = (u.gpRead | (1 << rn)) >>> 0;
      u.gpBaseRead = (u.gpBaseRead | (1 << rn)) >>> 0;
      if (isPost) u.gpWrite = (u.gpWrite | (1 << rn)) >>> 0;
    }
    if (isPost) addGpR((w >>> 16) & 31);
    // 0x4cc64bff wraps from V31 to V0,V1. Lane loads preserve other lanes.
    for (let i = 0; i < list.count; ++i) {
      const reg = (rt + i) & 31;
      if (isLoad) addFpW(reg, true);
      if (!isLoad || list.lane) addFpR(reg);
    }
    return u;
  }

  if (((w & 0x3A000000) >>> 0) === 0x28000000) {
    const rt = w & 31;
    const rn = (w >>> 5) & 31;
    const rt2 = (w >>> 10) & 31;
    const isLoad = ((w >>> 22) & 1) !== 0;
    const isFp = ((w >>> 26) & 1) !== 0;
    const opc = (w >>> 30) & 3;
    const mode = (w >>> 23) & 3;
    if (opc === 3 || (!isFp && opc === 1 && mode === 0)) return u;
    const is64 = opc !== 0;
    if (rn < 31) {
      u.gpRead = (u.gpRead | (1 << rn)) >>> 0;
      u.gpBaseRead = (u.gpBaseRead | (1 << rn)) >>> 0;
    }
    if (mode === 1 || mode === 3) {
      addGpW(rn, true);
    }
    if (isLoad) {
      if (isFp) { addFpW(rt, is64); addFpW(rt2, is64); }
      else { addGpW(rt, is64); addGpW(rt2, is64); }
    } else {
      if (isFp) { addFpR(rt); addFpR(rt2); }
      else { addGpR(rt); addGpR(rt2); }
    }
    return u;
  }

  if (((w & 0x1F800000) >>> 0) === 0x12800000) {
    const is64 = ((w >>> 31) & 1) !== 0;
    const opc = (w >>> 29) & 3;
    const hw = (w >>> 21) & 3;
    if (opc === 1 || (!is64 && hw >= 2)) return u;
    const rd = w & 31;
    if (opc === 3) addGpR(rd);
    addGpW(rd, is64);
    return u;
  }

  if (((w & 0x1F000000) >>> 0) === 0x10000000) {
    addGpW(w & 31, true);
    return u;
  }

  if (((w & 0x1F800000) >>> 0) === 0x11000000) {
    const is64 = ((w >>> 31) & 1) !== 0;
    addGpR((w >>> 5) & 31);
    addGpW(w & 31, is64);
    return u;
  }

  if (((w & 0x1F000000) >>> 0) === 0x0B000000 || ((w & 0x1F000000) >>> 0) === 0x0A000000) {
    const is64 = ((w >>> 31) & 1) !== 0;
    addGpR((w >>> 5) & 31);
    addGpR((w >>> 16) & 31);
    addGpW(w & 31, is64);
    return u;
  }

  if ((w & 0x3fe00410) === 0x3a400000) {
    addGpR((w >>> 5) & 31);
    if (!(w & 0x800)) addGpR((w >>> 16) & 31);
    return u;
  }
  const bitfield = isBitfield(w);
  if (isLogicImm(w) || bitfield) {
    if (bitfield && ((w >>> 29) & 3) === 1) addGpR(w & 31);
    const is64 = ((w >>> 31) & 1) !== 0;
    addGpR((w >>> 5) & 31);
    addGpW(w & 31, is64);
    return u;
  }

  // ADC / ADCS / SBC / SBCS
  if (((w & 0x1FE0FC00) >>> 0) === 0x1A000000) {
    const is64 = ((w >>> 31) & 1) !== 0;
    addGpR((w >>> 5) & 31);
    addGpR((w >>> 16) & 31);
    addGpW(w & 31, is64);
    return u;
  }

  // EXTR (Extract register / ROR immediate)
  if (isExtr(w)) {
    const is64 = ((w >>> 31) & 1) !== 0;
    addGpR((w >>> 5) & 31);
    addGpR((w >>> 16) & 31);
    addGpW(w & 31, is64);
    return u;
  }

  const op = (w >>> 10) & 63;
  const unary = (w & 0x7fff0000) === 0x5ac00000 && op <= 8 && (op !== 3 || (w >>> 31) !== 0);
  const crc = (w & 0x7fe0e000) === 0x1ac04000 && ((op & 3) === 3) === Boolean(w >>> 31);
  if (unary || (w & 0x7ff00000) === 0x11c00000 || crc) {
    addGpR((w >>> 5) & 31);
    if (crc) addGpR((w >>> 16) & 31);
    addGpW(w & 31, !crc && (w >>> 31) !== 0);
    return u;
  }

  if (((w & 0x1F000000) >>> 0) === 0x1B000000 ||
      ((w & 0x7FE0F800) >>> 0) === 0x1AC00800 ||
      (w & 0x7fe0f000) === 0x1ac02000 || (w & 0x7fe0f000) === 0x1ac06000 ||
      isCondSelect(w)) {
    const is64 = ((w >>> 31) & 1) !== 0;
    addGpR((w >>> 5) & 31);
    addGpR((w >>> 16) & 31);
    if (((w & 0x1F000000) >>> 0) === 0x1B000000) {
      const op31 = (w >>> 21) & 7;
      if (op31 === 0 || op31 === 1 || op31 === 5) {
        addGpR((w >>> 10) & 31);
      }
    }
    addGpW(w & 31, is64);
    return u;
  }

  // PR #10197, REG-FP-USAGE (tests/scan-parallel-equivalence.test.mjs).
  // FMADD S0,S1,S2,S3 consumes Ra too. FCSEL reads both candidates.
  // Type 3 is half precision. Type 2 and unallocated opcodes have no effects.
  const madd = (w & 0xff000000) === 0x1f000000;
  const fpClass = w & 0xff200c00;
  if (madd || fpClass === 0x1e200c00 ||
      (fpClass === 0x1e200800 && ((w >>> 12) & 15) <= 8)) {
    const ftype = (w >>> 22) & 3;
    if (ftype !== 2) {
      addFpR((w >>> 5) & 31);
      addFpR((w >>> 16) & 31);
      if (madd) addFpR((w >>> 10) & 31);
      addFpW(w & 31, ftype === 1);
      return u;
    }
  }

  if (((w & 0xFF207C00) >>> 0) === 0x1E204000) {
    const ftype = (w >>> 22) & 3;
    const opcode = (w >>> 15) & 0x3F;
    if (opcode >= 4 && opcode <= 7) {
      const dstOpc = opcode & 3;
      if (ftype !== dstOpc && ftype !== 2 && dstOpc !== 2) {
        addFpR((w >>> 5) & 31);
        addFpW(w & 31, dstOpc === 1);
        return u;
      }
    } else if (ftype !== 2 && opcode !== 13 && (opcode < 16 || (opcode <= 19 && ftype !== 3))) {
      addFpR((w >>> 5) & 31);
      addFpW(w & 31, ftype === 1);
      return u;
    }
  }

  if (((w & 0xFF20FC07) >>> 0) === 0x1E202000) {
    const ftype = (w >>> 22) & 3;
    if (ftype !== 2) {
      addFpR((w >>> 5) & 31);
      if (((w >>> 3) & 1) === 0) addFpR((w >>> 16) & 31);
      return u;
    }
  }

  if (((w & 0xFF201FE0) >>> 0) === 0x1E201000) {
    const ftype = (w >>> 22) & 3;
    if (ftype !== 2) {
      addFpW(w & 31, ftype === 1);
      return u;
    }
  }

  return u;
}

export function scanArm64RmwCore(u8, maxOut = 4096, collectHits = true) {
  const summary = { total: 0, clampedSub: 0, unclampedSub: 0, addRmw: 0 };
  const hits = collectHits ? [] : null;
  if (!u8 || u8.length < 4) return { hits: hits || [], summary };
  if (collectHits && maxOut <= 0) return { hits: [], summary };

  const MAX_PENDING = 16;
  const MAX_WINDOW_BYTES = 64;
  const pending = new Array(MAX_PENDING);
  for (let i = 0; i < MAX_PENDING; i++) pending[i] = { active: false };

  const limit = u8.length & ~3;
  const clearAll = () => {
    for (let i = 0; i < MAX_PENDING; i++) pending[i].active = false;
  };

  for (let off = 0; off < limit; off += 4) {
    const w = readU32LE(u8, off);

    for (let i = 0; i < MAX_PENDING; i++) {
      if (pending[i].active && (off - pending[i].loadOff) > MAX_WINDOW_BYTES) {
        pending[i].active = false;
      }
    }

    if (isCallOrRet(w) || isUncondBranch(w)) {
      clearAll();
      continue;
    }

    if (isClampOrCond(w)) {
      for (let i = 0; i < MAX_PENDING; i++) {
        if (pending[i].active) pending[i].clamped = true;
      }
    }

    const mem = decodeImmMem(w);
    if (mem) {
      if (!mem.isStore) {
        if (!mem.isFloat && mem.rt < 31) {
          for (let i = 0; i < MAX_PENDING; i++) {
            if (pending[i].active && pending[i].baseReg === mem.rt) {
              pending[i].active = false;
            }
          }
        }
        if (mem.rn !== 31 && mem.rn !== 29 && (mem.isFloat || mem.rt !== 31)) {
          let slot = -1;
          let oldestOff = 0xFFFFFFFF;
          let oldestIdx = 0;
          for (let i = 0; i < MAX_PENDING; i++) {
            if (pending[i].active && pending[i].isFloat === mem.isFloat && pending[i].valReg === mem.rt) {
              slot = i;
              break;
            }
            if (!pending[i].active && slot < 0) slot = i;
            if (pending[i].active && pending[i].loadOff < oldestOff) {
              oldestOff = pending[i].loadOff;
              oldestIdx = i;
            }
          }
          if (slot < 0) slot = oldestIdx;
          pending[slot] = {
            active: true,
            isFloat: mem.isFloat,
            valReg: mem.rt,
            baseReg: mem.rn,
            width: mem.width,
            opKind: 0,
            clamped: false,
            disp: mem.disp,
            loadOff: off,
            arithOff: 0,
            unitStep: false,
          };
        }
      } else {
        for (let i = 0; i < MAX_PENDING; i++) {
          const p = pending[i];
          if (!p.active || p.opKind === 0) continue;
          if (p.isFloat !== mem.isFloat) continue;
          if (p.baseReg !== mem.rn || p.disp !== mem.disp) continue;
          if (p.valReg !== mem.rt) continue;

          let clamped = p.clamped;
          if (!clamped) {
            for (let la = off + 4; la < limit && la <= off + 12; la += 4) {
              const lw = readU32LE(u8, la);
              if (isCallOrRet(lw) || isUncondBranch(lw)) break;
              if (isClampOrCond(lw)) {
                clamped = true;
                break;
              }
            }
          }

          summary.total++;
          if (p.opKind === 1) {
            if (clamped) summary.clampedSub++;
            else summary.unclampedSub++;
          } else {
            summary.addRmw++;
          }
          if (hits && hits.length < maxOut) {
            // REG-NAME-UNIT-STEP: see RmwHit::flags in arm64_insn_bits.hpp.
            const flags = (clamped ? 1 : 0) | (p.isFloat ? 2 : 0) | (p.unitStep ? 16 : 0);
            hits.push({
              loadOff: p.loadOff,
              storeOff: off,
              arithOff: p.arithOff,
              disp: p.disp,
              baseReg: p.baseReg,
              opKind: p.opKind,
              clamped,
              isFloat: p.isFloat,
              width: p.width,
              flags,
            });
          }
          p.active = false;
          break;
        }
      }
      continue;
    }

    const arith = decodeArithAddSub(w);
    if (arith) {
      if (!arith.isFloat && arith.rd < 31) {
        for (let i = 0; i < MAX_PENDING; i++) {
          if (pending[i].active && pending[i].baseReg === arith.rd) pending[i].active = false;
        }
      }
      for (let i = 0; i < MAX_PENDING; i++) {
        const p = pending[i];
        if (!p.active || p.isFloat !== arith.isFloat) continue;
        const matchRn = arith.rn === p.valReg;
        const matchRm = arith.hasRm && arith.rm === p.valReg;
        if ((arith.isSub && matchRn) || (!arith.isSub && (matchRn || matchRm))) {
          p.valReg = arith.rd;
          p.unitStep = p.opKind === 0 && ((w & 0x1FFFFC00) >>> 0) === 0x11000400;
          p.opKind = arith.isSub ? 1 : 2;
          p.arithOff = off;
        }
      }
      continue;
    }

    if (isCondSelect(w)) {
      const crd = w & 31;
      const crn = (w >>> 5) & 31;
      const crm = (w >>> 16) & 31;
      if (crd < 31) {
        for (let i = 0; i < MAX_PENDING; i++) {
          if (pending[i].active && pending[i].baseReg === crd) pending[i].active = false;
        }
        for (let i = 0; i < MAX_PENDING; i++) {
          if (pending[i].active && !pending[i].isFloat &&
              (pending[i].valReg === crn || pending[i].valReg === crm)) {
            pending[i].unitStep = false;
            pending[i].valReg = crd;
            pending[i].clamped = true;
          }
        }
      }
      continue;
    }
    if (((w & 0xFF200C00) >>> 0) === 0x1E200C00 ||
        (((w & 0xFF20CC00) >>> 0) === 0x1E204800 && (((w >>> 12) & 0xF) >= 4 && ((w >>> 12) & 0xF) <= 7))) {
      const crd = w & 31;
      const crn = (w >>> 5) & 31;
      const crm = (w >>> 16) & 31;
      for (let i = 0; i < MAX_PENDING; i++) {
        if (pending[i].active && pending[i].isFloat &&
            (pending[i].valReg === crn || pending[i].valReg === crm)) {
          pending[i].valReg = crd;
          pending[i].clamped = true;
        }
      }
      continue;
    }

    const ru = decodeRegUsage(w);
    if (ru.gpWrite !== 0) {
      for (let i = 0; i < MAX_PENDING; i++) {
        if (pending[i].active && pending[i].baseReg < 31 &&
            ((ru.gpWrite >>> pending[i].baseReg) & 1) !== 0) {
          pending[i].active = false;
        }
      }
    }
  }

  return { hits: hits || [], summary };
}
