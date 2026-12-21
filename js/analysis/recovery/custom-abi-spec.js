// JS-parity __usercall / __userpurge custom ABI specification store & validator (§15.3).
// Architecture-specific register names are injected via DI archAdapter (INV-005).

export const ABI_LOC_KIND = Object.freeze({
  NONE: 0,
  GPR: 1,
  FPR_SIMD: 2,
  GPR_PAIR: 3,
  FPR_PAIR: 4,
  STACK: 5,
});

export const ABI_FLAGS = Object.freeze({
  USERPURGE: 1 << 0,
  VARIADIC: 1 << 1,
  CUSTOM_CLOBBER: 1 << 2,
  PRESERVE_ALL: 1 << 3,
});

export const ABI_LOC_FLAGS = Object.freeze({
  HIDDEN_THIS: 1 << 0,
  SRET: 1 << 1,
  SIGN_EXT: 1 << 2,
  ALLOW_FP_LR: 1 << 3,
});

export const MAX_CUSTOM_ABI_ARGS = 12;
export const CUSTOM_ABI_SPEC_BYTES = 192;
export const CUSTOM_ABI_PIN_MASK = 0x0007ffff;

// #9993 A115: an imported "oops" must never replace a valid edit at VA 0.
// Reject lossy keys before either storage or 64-bit export (fe-sweep-r4-track-07.test.mjs).
function toBigIntVa(v) {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || Object.is(v, -0)) return null;
    v = BigInt(v);
  } else if (typeof v === 'string') {
    // Ignore leading zeros; bound significant digits before calling BigInt.
    const m = /^\+?(?:0[xX]0*([\da-fA-F]{1,16})|0*(\d{1,20}))$/.exec(v.trim());
    if (!m) return null;
    v = BigInt(m[1] ? '0x' + m[1] : m[2]);
  }
  return typeof v === 'bigint' && v >= 0n && v <= 0xffffffffffffffffn ? v : null;
}

function emptyAbiLoc() {
  return {
    locKind: ABI_LOC_KIND.NONE,
    regId: 0xff,
    regIdHi: 0xff,
    byteWidth: 0,
    spOffset: 0,
    locFlags: 0,
  };
}

/**
 * Compute C++ HexCustomAbiSpec::ret_count (+0x0F) matching hex_manual_recovery.hpp:177:
 * NONE -> 0, GPR_PAIR/FPR_PAIR -> 2, GPR/FPR_SIMD/STACK -> 1.
 */
export function computeRetCount(retLoc) {
  const kind = Number(retLoc?.locKind ?? ABI_LOC_KIND.NONE);
  if (kind === ABI_LOC_KIND.NONE) return 0;
  if (kind === ABI_LOC_KIND.GPR_PAIR || kind === ABI_LOC_KIND.FPR_PAIR) return 2;
  if (
    kind === ABI_LOC_KIND.GPR ||
    kind === ABI_LOC_KIND.FPR_SIMD ||
    kind === ABI_LOC_KIND.STACK
  ) {
    return 1;
  }
  return 0;
}

function parseLocationToken(locExpr, archAdapter) {
  const raw = String(locExpr || '').trim();
  if (!raw) return { ok: false, reason: 'empty_location' };

  // Stack location: e.g. `0x10[sp]` or `16[sp]` or `[sp+0x10]`
  const stackMatch =
    /^(0x[0-9a-fA-F]+|\d+)\s*\[\s*sp\s*\]$/i.exec(raw) ||
    /^\[\s*sp\s*\+\s*(0x[0-9a-fA-F]+|\d+)\s*\]$/i.exec(raw);
  if (stackMatch) {
    const off = Number(stackMatch[1]);
    if (!Number.isInteger(off) || off < 0 || off > 4096) {
      return { ok: false, reason: 'invalid_stack_offset' };
    }
    return {
      ok: true,
      loc: {
        locKind: ABI_LOC_KIND.STACK,
        regId: 0xff,
        regIdHi: 0xff,
        byteWidth: 8,
        spOffset: off,
        locFlags: 0,
      },
    };
  }

  // Pair location: e.g. `x0:x1` or `v0:v1`
  if (raw.includes(':')) {
    const parts = raw.split(':').map((s) => s.trim());
    if (parts.length !== 2) return { ok: false, reason: 'invalid_pair_location' };
    const [loTok, hiTok] = parts;
    const loRes = parseLocationToken(loTok, archAdapter);
    const hiRes = parseLocationToken(hiTok, archAdapter);
    if (!loRes.ok || !hiRes.ok) return { ok: false, reason: 'invalid_pair_location' };
    if (loRes.loc.locKind !== hiRes.loc.locKind) return { ok: false, reason: 'mismatched_pair_kind' };
    if (loRes.loc.locKind === ABI_LOC_KIND.GPR) {
      return {
        ok: true,
        loc: {
          locKind: ABI_LOC_KIND.GPR_PAIR,
          regId: loRes.loc.regId,
          regIdHi: hiRes.loc.regId,
          byteWidth: 16,
          spOffset: 0,
          locFlags: loRes.loc.locFlags | hiRes.loc.locFlags,
        },
      };
    }
    if (loRes.loc.locKind === ABI_LOC_KIND.FPR_SIMD) {
      return {
        ok: true,
        loc: {
          locKind: ABI_LOC_KIND.FPR_PAIR,
          regId: loRes.loc.regId,
          regIdHi: hiRes.loc.regId,
          byteWidth: 16,
          spOffset: 0,
          locFlags: loRes.loc.locFlags | hiRes.loc.locFlags,
        },
      };
    }
    return { ok: false, reason: 'unsupported_pair_kind' };
  }

  // Register lookup via injected archAdapter (INV-005)
  if (!archAdapter || typeof archAdapter.parseRegister !== 'function') {
    return { ok: false, reason: 'missing_arch_adapter' };
  }
  const parsed = archAdapter.parseRegister(raw);
  if (!parsed) return { ok: false, reason: `unknown_register:${raw}` };
  if (parsed.isSp) {
    return { ok: false, reason: 'sp_not_allowed_as_reg_arg' };
  }
  return {
    ok: true,
    loc: {
      locKind: parsed.bank === 'fpr' ? ABI_LOC_KIND.FPR_SIMD : ABI_LOC_KIND.GPR,
      regId: parsed.regId,
      regIdHi: 0xff,
      byteWidth: parsed.byteWidth || 8,
      spOffset: 0,
      locFlags: parsed.isFpOrLr ? ABI_LOC_FLAGS.ALLOW_FP_LR : 0,
    },
  };
}

/**
 * Parse IDA-compatible `__usercall` / `__userpurge` signature string using DI `archAdapter`.
 * Example: `int64_t __usercall f@<x0>(void *ctx@<x20>, uint64_t key@<0x10[sp]>)`
 */
const C_TYPE_ONLY_KEYWORDS = new Set([
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned',
  'bool', '_Bool', 'const', 'volatile', 'restrict', 'struct', 'union', 'enum',
  'int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t',
  'int64_t', 'uint64_t', 'size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t',
  '__int8', '__int16', '__int32', '__int64',
]);

const C_TYPE_QUALIFIER_PREFIX = new Set([
  'const', 'volatile', 'restrict', 'signed', 'unsigned', 'long', 'short',
  'struct', 'union', 'enum', 'typename',
]);

function splitTopLevelCommas(str) {
  const parts = [];
  let depthParen = 0;
  let depthAngle = 0;
  let depthBracket = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '<') depthAngle++;
    else if (ch === '>') depthAngle = Math.max(0, depthAngle - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === ',' && depthParen === 0 && depthAngle === 0 && depthBracket === 0) {
      const piece = str.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function splitArgDeclTypeAndName(decl, index) {
  const fnPtrMatch = /\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/.exec(decl);
  if (fnPtrMatch) {
    return { argType: decl, argName: fnPtrMatch[1] };
  }
  const nameMatch = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(decl);
  if (!nameMatch) {
    return { argType: decl, argName: `a${index}` };
  }
  const candidate = nameMatch[1];
  const prefix = decl.slice(0, nameMatch.index).trim();
  if (!prefix) {
    return { argType: decl, argName: `a${index}` };
  }
  if (C_TYPE_ONLY_KEYWORDS.has(candidate)) {
    return { argType: decl, argName: `a${index}` };
  }
  const prefixTokens = prefix.split(/\s+/).filter(Boolean);
  if (prefixTokens.length > 0 && prefixTokens.every((t) => C_TYPE_QUALIFIER_PREFIX.has(t))) {
    return { argType: decl, argName: `a${index}` };
  }
  return { argType: prefix, argName: candidate };
}

export function parseUsercallSignature(signatureStr, archAdapter) {
  const text = String(signatureStr || '').trim();
  const headRe = /^(.+?)\s+(__usercall|__userpurge)\s+([A-Za-z_][A-Za-z0-9_]*)(?:@<([^>]+)>)?\s*\(/;
  const hm = headRe.exec(text);
  if (!hm) {
    return { ok: false, reason: 'invalid_usercall_syntax' };
  }
  const openIdx = hm[0].length - 1;
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) {
    return { ok: false, reason: 'invalid_usercall_syntax' };
  }
  const tail = text.slice(closeIdx + 1);
  const tailRe = /^(?:\s*__purge\(\s*(0x[0-9a-fA-F]+|\d+)\s*\))?\s*;?$/;
  const tm = tailRe.exec(tail);
  if (!tm) {
    return { ok: false, reason: 'invalid_usercall_syntax' };
  }

  const retTypeStr = hm[1].trim();
  const ccTok = hm[2];
  const funcName = hm[3];
  const retLocTok = hm[4] ? hm[4].trim() : null;
  const argsStr = text.slice(openIdx + 1, closeIdx).trim();
  const purgeBytes = tm[1] ? Number(tm[1]) : 0;

  let retLoc = emptyAbiLoc();
  if (retLocTok) {
    const r = parseLocationToken(retLocTok, archAdapter);
    if (!r.ok) return { ok: false, reason: `invalid_ret_loc:${r.reason}` };
    retLoc = r.loc;
  }

  const argLocs = [];
  const argTypes = [];
  const argNames = [];
  let isVariadic = false;

  if (argsStr.length > 0 && argsStr !== 'void') {
    const parts = splitTopLevelCommas(argsStr);
    for (const part of parts) {
      if (part === '...') {
        isVariadic = true;
        continue;
      }
      const am = /^(.+?)@<([^>]+)>$/.exec(part);
      if (!am) return { ok: false, reason: `missing_arg_location:${part}` };
      const decl = am[1].trim();
      const locRes = parseLocationToken(am[2].trim(), archAdapter);
      if (!locRes.ok) return { ok: false, reason: `invalid_arg_loc:${locRes.reason}` };
      const { argType, argName } = splitArgDeclTypeAndName(decl, argLocs.length);
      argLocs.push(locRes.loc);
      argTypes.push(argType);
      argNames.push(argName);
    }
  }

  let abiFlags = 0;
  if (ccTok === '__userpurge') abiFlags |= ABI_FLAGS.USERPURGE;
  if (isVariadic) abiFlags |= ABI_FLAGS.VARIADIC;

  return {
    ok: true,
    spec: {
      funcName,
      retTypeStr,
      abiFlags,
      spPurgeBytes: purgeBytes,
      argCount: argLocs.length,
      retCount: computeRetCount(retLoc),
      retLoc,
      retHexType: 0,
      clobberGpMask: 0,
      clobberFpMask: 0,
      argLocs,
      argTypes,
      argNames,
      argHexTypes: argLocs.map(() => 0),
    },
  };
}

/**
 * Fail-Closed validation per §15.3.
 */
export function validateCustomAbiSpec(spec, archAdapter = null) {
  if (!spec || typeof spec !== 'object') {
    return { ok: false, reason: 'invalid_spec' };
  }
  if ('funcVa' in spec && toBigIntVa(spec.funcVa) === null) {
    return { ok: false, reason: 'invalid_func_va' };
  }
  const argCount = Number(spec.argCount ?? spec.argLocs?.length ?? 0);
  if (!Number.isInteger(argCount) || argCount < 0 || argCount > MAX_CUSTOM_ABI_ARGS) {
    return { ok: false, reason: 'arg_count_out_of_range' };
  }
  const spPurgeBytes = Number(spec.spPurgeBytes ?? 0);
  if (!Number.isInteger(spPurgeBytes) || spPurgeBytes < 0 || spPurgeBytes > 65535 || spPurgeBytes % 16 !== 0) {
    return { ok: false, reason: 'sp_purge_not_16b_aligned' };
  }
  const abiFlags = Number(spec.abiFlags ?? 0);
  const KNOWN_ABI_FLAGS =
    ABI_FLAGS.USERPURGE | ABI_FLAGS.VARIADIC | ABI_FLAGS.CUSTOM_CLOBBER | ABI_FLAGS.PRESERVE_ALL;
  if (!Number.isInteger(abiFlags) || abiFlags < 0 || (abiFlags & ~KNOWN_ABI_FLAGS) !== 0) {
    return { ok: false, reason: 'invalid_abi_flags' };
  }
  if (
    (abiFlags & (ABI_FLAGS.CUSTOM_CLOBBER | ABI_FLAGS.PRESERVE_ALL)) ===
    (ABI_FLAGS.CUSTOM_CLOBBER | ABI_FLAGS.PRESERVE_ALL)
  ) {
    return { ok: false, reason: 'conflicting_abi_flags' };
  }
  if (spPurgeBytes > 0 && (abiFlags & ABI_FLAGS.USERPURGE) === 0) {
    return { ok: false, reason: 'sp_purge_requires_userpurge' };
  }

  const isFpOrLr = (reg) =>
    archAdapter && typeof archAdapter.isFrameOrLinkReg === 'function'
      ? Boolean(archAdapter.isFrameOrLinkReg(reg))
      : reg === 29 || reg === 30;

  // #9993, #10075 and #10091: reject invalid register widths before
  // projection. The defaults match writeAbiLoc. See v6-track07-dirty-cone-recovery.test.mjs.
  const isValidWidthForKind = (kind, width) => {
    if (kind === ABI_LOC_KIND.GPR) return width === 1 || width === 2 || width === 4 || width === 8;
    if (kind === ABI_LOC_KIND.GPR_PAIR || kind === ABI_LOC_KIND.FPR_PAIR) return width === 8 || width === 16;
    if (kind === ABI_LOC_KIND.FPR_SIMD || kind === ABI_LOC_KIND.STACK) {
      return width === 1 || width === 2 || width === 4 || width === 8 || width === 16;
    }
    return false;
  };

  const resolveLocWidth = (loc, kind) => {
    if (loc.byteWidth === undefined) {
      return kind === ABI_LOC_KIND.GPR_PAIR || kind === ABI_LOC_KIND.FPR_PAIR ? 16 : 8;
    }
    return Number(loc.byteWidth);
  };

  const validateLoc = (loc, isArg) => {
    if (!loc) return { ok: false, reason: 'missing_loc' };
    const kind = Number(loc.locKind ?? ABI_LOC_KIND.NONE);
    if (!Number.isInteger(kind) || kind < 0 || kind > ABI_LOC_KIND.STACK) {
      return { ok: false, reason: 'invalid_loc_kind' };
    }
    const locFlags = Number(loc.locFlags ?? 0);
    const KNOWN_LOC_FLAGS =
      ABI_LOC_FLAGS.HIDDEN_THIS | ABI_LOC_FLAGS.SRET | ABI_LOC_FLAGS.SIGN_EXT | ABI_LOC_FLAGS.ALLOW_FP_LR;
    if (!Number.isInteger(locFlags) || locFlags < 0 || (locFlags & ~KNOWN_LOC_FLAGS) !== 0) {
      return { ok: false, reason: 'invalid_loc_flags' };
    }
    if (kind === ABI_LOC_KIND.NONE) {
      return isArg ? { ok: false, reason: 'arg_loc_none_forbidden' } : { ok: true };
    }
    // #10091: do not coerce a malformed imported width (true becomes 1).
    if (loc.byteWidth !== undefined && typeof loc.byteWidth !== 'number') {
      return { ok: false, reason: 'invalid_byte_width' };
    }
    const width = resolveLocWidth(loc, kind);
    if (!Number.isInteger(width) || !isValidWidthForKind(kind, width)) {
      return { ok: false, reason: 'invalid_byte_width' };
    }
    if (kind === ABI_LOC_KIND.STACK) {
      const off = Number(loc.spOffset ?? -1);
      if (!Number.isInteger(off) || off < 0 || off > 4096 || off + width > 4096) {
        return { ok: false, reason: 'invalid_stack_offset' };
      }
      return { ok: true };
    }
    const r = Number(loc.regId);
    if (!Number.isInteger(r) || r < 0 || r > 31) {
      return { ok: false, reason: 'invalid_reg_id' };
    }
    const spRegId = archAdapter?.spRegId ?? 31;
    if ((kind === ABI_LOC_KIND.GPR || kind === ABI_LOC_KIND.GPR_PAIR) && r === spRegId) {
      return { ok: false, reason: 'sp_reg_forbidden' };
    }
    if (
      (kind === ABI_LOC_KIND.GPR || kind === ABI_LOC_KIND.GPR_PAIR) &&
      isFpOrLr(r) &&
      ((loc.locFlags ?? 0) & ABI_LOC_FLAGS.ALLOW_FP_LR) === 0
    ) {
      return { ok: false, reason: 'fp_lr_requires_allow_flag' };
    }
    if (kind === ABI_LOC_KIND.GPR_PAIR || kind === ABI_LOC_KIND.FPR_PAIR) {
      const rHi = Number(loc.regIdHi);
      if (!Number.isInteger(rHi) || rHi < 0 || rHi > 31 || rHi === r) {
        return { ok: false, reason: 'invalid_pair_hi_reg' };
      }
      if (kind === ABI_LOC_KIND.GPR_PAIR && rHi === spRegId) {
        return { ok: false, reason: 'sp_reg_forbidden' };
      }
      if (
        kind === ABI_LOC_KIND.GPR_PAIR &&
        isFpOrLr(rHi) &&
        ((loc.locFlags ?? 0) & ABI_LOC_FLAGS.ALLOW_FP_LR) === 0
      ) {
        return { ok: false, reason: 'fp_lr_requires_allow_flag' };
      }
    }
    return { ok: true };
  };

  if (spec.retLoc) {
    const rr = validateLoc(spec.retLoc, false);
    if (!rr.ok) return { ok: false, reason: `ret:${rr.reason}` };
  }

  const seenRegs = new Set();
  const seenStackSlots = [];
  const argLocs = spec.argLocs || [];
  for (let i = 0; i < argCount; i++) {
    const loc = argLocs[i];
    const ar = validateLoc(loc, true);
    if (!ar.ok) return { ok: false, reason: `arg${i}:${ar.reason}` };
    if (loc.locKind === ABI_LOC_KIND.GPR || loc.locKind === ABI_LOC_KIND.GPR_PAIR) {
      const k1 = `g:${loc.regId}`;
      if (seenRegs.has(k1)) return { ok: false, reason: `duplicate_register:${k1}` };
      seenRegs.add(k1);
      if (loc.locKind === ABI_LOC_KIND.GPR_PAIR) {
        const k2 = `g:${loc.regIdHi}`;
        if (seenRegs.has(k2)) return { ok: false, reason: `duplicate_register:${k2}` };
        seenRegs.add(k2);
      }
    } else if (loc.locKind === ABI_LOC_KIND.FPR_SIMD || loc.locKind === ABI_LOC_KIND.FPR_PAIR) {
      const k1 = `f:${loc.regId}`;
      if (seenRegs.has(k1)) return { ok: false, reason: `duplicate_register:${k1}` };
      seenRegs.add(k1);
      if (loc.locKind === ABI_LOC_KIND.FPR_PAIR) {
        const k2 = `f:${loc.regIdHi}`;
        if (seenRegs.has(k2)) return { ok: false, reason: `duplicate_register:${k2}` };
        seenRegs.add(k2);
      }
    } else if (loc.locKind === ABI_LOC_KIND.STACK) {
      const lo = Number(loc.spOffset);
      const hi = lo + resolveLocWidth(loc, ABI_LOC_KIND.STACK);
      for (const slot of seenStackSlots) {
        if (lo < slot.hi && slot.lo < hi) {
          return { ok: false, reason: `overlapping_stack_slot:${lo}` };
        }
      }
      seenStackSlots.push({ lo, hi });
    }
  }

  return { ok: true };
}

/**
 * Mirrors `hex_custom_abi_validate_and_project` (§15.3).
 */
export function projectCustomAbiToSig16(spec, inoutSig16 = {}, inoutPinMask = 0, archAdapter = null) {
  const check = validateCustomAbiSpec(spec, archAdapter);
  if (!check.ok) return { ok: false, reason: check.reason };

  let gpArgMask = 0;
  let fpArgMask = 0;
  const argCount = Number(spec.argCount ?? spec.argLocs?.length ?? 0);
  for (let i = 0; i < argCount; i++) {
    const loc = spec.argLocs[i];
    if (loc.locKind === ABI_LOC_KIND.GPR && loc.regId < 8) gpArgMask |= 1 << loc.regId;
    if (loc.locKind === ABI_LOC_KIND.GPR_PAIR) {
      if (loc.regId < 8) gpArgMask |= 1 << loc.regId;
      if (loc.regIdHi < 8) gpArgMask |= 1 << loc.regIdHi;
    }
    if (loc.locKind === ABI_LOC_KIND.FPR_SIMD && loc.regId < 8) fpArgMask |= 1 << loc.regId;
    if (loc.locKind === ABI_LOC_KIND.FPR_PAIR) {
      if (loc.regId < 8) fpArgMask |= 1 << loc.regId;
      if (loc.regIdHi < 8) fpArgMask |= 1 << loc.regIdHi;
    }
  }

  let retKind = 0;
  if (spec.retLoc) {
    if (spec.retLoc.locKind === ABI_LOC_KIND.GPR) retKind = 1;
    else if (spec.retLoc.locKind === ABI_LOC_KIND.FPR_SIMD) retKind = 2;
    else if (
      spec.retLoc.locKind === ABI_LOC_KIND.GPR_PAIR ||
      spec.retLoc.locKind === ABI_LOC_KIND.FPR_PAIR
    ) {
      retKind = 3;
    } else if (spec.retLoc.locKind === ABI_LOC_KIND.STACK) {
      retKind = 4;
    }
  }

  const nextSig16 = {
    ...inoutSig16,
    gpArgMask: gpArgMask & 0xff,
    fpArgMask: fpArgMask & 0xff,
    retInfo: ((inoutSig16.retInfo ?? 0) & ~0x0f) | (retKind & 0x0f),
    confidence: 255,
  };
  const nextPinMask = ((inoutPinMask >>> 0) | CUSTOM_ABI_PIN_MASK) >>> 0;

  return { ok: true, sig16: nextSig16, pinMask: nextPinMask };
}

function writeAbiLoc(dv, offset, loc) {
  const l = loc || emptyAbiLoc();
  const kind = (l.locKind ?? 0) & 0xff;
  const fallbackWidth =
    kind === ABI_LOC_KIND.NONE
      ? 0
      : (kind === ABI_LOC_KIND.GPR_PAIR || kind === ABI_LOC_KIND.FPR_PAIR ? 16 : 8);
  dv.setUint8(offset + 0, kind);
  dv.setUint8(offset + 1, (l.regId ?? 0xff) & 0xff);
  dv.setUint8(offset + 2, (l.regIdHi ?? 0xff) & 0xff);
  dv.setUint8(offset + 3, (l.byteWidth === undefined ? fallbackWidth : l.byteWidth) & 0xff);
  dv.setInt16(offset + 4, l.spOffset ?? 0, true);
  dv.setUint16(offset + 6, (l.locFlags ?? 0) & 0xffff, true);
}

/**
 * Export a validated CustomAbiSpec to exact 192B POD Uint8Array (§15.3 / hex_manual_recovery.hpp:172-186).
 */
export function exportCustomAbiWasm192(spec) {
  // Unbound parsed signatures omit funcVa; an explicit invalid value is not an omission.
  const va = 'funcVa' in spec ? toBigIntVa(spec.funcVa) : 0n;
  if (va === null) throw new RangeError('Invalid funcVa: expected an unsigned 64-bit VA');
  const buf = new ArrayBuffer(CUSTOM_ABI_SPEC_BYTES);
  const dv = new DataView(buf);
  dv.setBigUint64(0x00, va, true);
  dv.setUint32(0x08, (spec.abiFlags ?? 0) >>> 0, true);
  dv.setUint16(0x0c, (spec.spPurgeBytes ?? 0) & 0xffff, true);
  dv.setUint8(0x0e, Number(spec.argCount ?? spec.argLocs?.length ?? 0) & 0xff);
  dv.setUint8(0x0f, computeRetCount(spec.retLoc) & 0xff);
  writeAbiLoc(dv, 0x10, spec.retLoc);
  dv.setUint32(0x18, (spec.retHexType ?? 0) >>> 0, true);
  dv.setUint32(0x1c, (spec.clobberGpMask ?? 0) >>> 0, true);
  dv.setUint32(0x20, (spec.clobberFpMask ?? 0) >>> 0, true);
  dv.setUint32(0x24, 0, true);
  for (let i = 0; i < MAX_CUSTOM_ABI_ARGS; i++) {
    writeAbiLoc(dv, 0x28 + i * 8, spec.argLocs?.[i]);
    dv.setUint32(0x88 + i * 4, (spec.argHexTypes?.[i] ?? 0) >>> 0, true);
  }
  dv.setBigUint64(0xb8, 0n, true);
  return new Uint8Array(buf);
}

export class CustomAbiStore {
  constructor(options = {}) {
    this.archAdapter = options.archAdapter || null;
    /** @type {Map<bigint, object>} */
    this.specs = new Map();
  }

  set(funcVa, spec) {
    const vaBig = toBigIntVa(funcVa);
    const full = { ...spec, funcVa: vaBig, argCount: spec.argCount ?? spec.argLocs?.length ?? 0, retCount: computeRetCount(spec.retLoc) };
    const check = validateCustomAbiSpec(full, this.archAdapter);
    if (!check.ok) return { ok: false, reason: check.reason };
    this.specs.set(vaBig, full);
    return { ok: true, spec: full };
  }

  setFromSignature(funcVa, signatureStr) {
    const parsed = parseUsercallSignature(signatureStr, this.archAdapter);
    if (!parsed.ok) return parsed;
    return this.set(funcVa, parsed.spec);
  }

  get(funcVa) {
    return this.specs.get(toBigIntVa(funcVa)) || null;
  }

  delete(funcVa) {
    return this.specs.delete(toBigIntVa(funcVa));
  }

  validateAndProject(funcVa, inoutSig16 = {}, inoutPinMask = 0) {
    const spec = this.get(funcVa);
    if (!spec) return { ok: false, reason: 'not_found' };
    return projectCustomAbiToSig16(spec, inoutSig16, inoutPinMask, this.archAdapter);
  }

  get size() {
    return this.specs.size;
  }
}
