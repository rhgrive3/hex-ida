/*
 * CFG reachability proof of function end for binaries whose loader metadata
 * supplies function start addresses without exact extents (e.g. Mach-O
 * LC_FUNCTION_STARTS).
 *
 * Static range contracts (`validatedFunctionRange` / `rangeFor`) intentionally
 * remain `complete: false, reason: 'function-end-unproven'`. After decoding
 * instructions within `[start, windowEnd)`, this module inspects the entry-
 * reachable CFG and promotes to `proven: true` ONLY when every reachable
 * path stays strictly within `[start, windowEnd)`, executes only decoded
 * instructions, and terminates in a closed exit.
 */

const RET_MN_RE = /^(?:ret|retaa|retab|retaasppc|retabsppc|retaasppcr|retabsppcr)$/;
const TRAP_MN_RE = /^(?:brk|udf)$/;
const CALL_MN_RE = /^(?:bl|blr|blraa|blrab|blraaz|blrabz)$/;
const INDIRECT_BRANCH_MN_RE = /^(?:br|braa|brab|braaz|brabz)$/;
const COND_BRANCH_MN_RE = /^(?:b\.[a-z]{2}|cbz|cbnz|tbz|tbnz)$/;
const X16_OR_X17_OP_RE = /^\s*x(?:16|17)\b/i;
const X16_OR_X17_DEST_RE = /^\s*[xw](?:16|17)\b/i;
const REG_INDEXED_MEM_RE = /\[\s*[xw]\d+\s*,\s*[xw]\d+/i;
const REG_ADD_TO_X16_17_RE = /^\s*[xw](?:16|17)\s*,\s*[xw]\d+\s*,\s*[xw]\d+/i;
const IMM_ADD_TO_X16_17_RE = /^\s*x(?:16|17)\s*,\s*x(?:16|17)\s*,\s*#/i;
const GOT_LDR_TO_X16_17_RE = /^\s*x(?:16|17)\s*,\s*\[\s*x(?:16|17)(?:\s*,\s*#[^\]]+)?\s*\]/i;
const LITERAL_LDR_TO_X16_17_RE = /^\s*x(?:16|17)\s*,\s*(?:#|0x|[a-z_])/i;
const DISQUALIFYING_COMPUTE_MN_RE = /^(?:sub|subs|madd|msub|mul|lsl|lsr|asr|orr|and|eor|bfm|ubfm|sbfm|addg|subg)$/;
const COMPUTED_LOAD_MN_RE = /^(?:ldr|ldrb|ldrh|ldrsb|ldrsh|ldrsw|ldur|ldurb|ldurh|ldursb|ldursh|ldursw)$/;
const CONTROL_FLOW_STOP_MN_RE = /^(?:b|b\.[a-z]{2}|cbz|cbnz|tbz|tbnz|bl|blr|blraa|blrab|blraaz|blrabz|br|braa|brab|braaz|brabz|ret|retaa|retab|retaasppc|retabsppc|retaasppcr|retabsppcr|brk|udf)$/;

const NORETURN_PATTERNS = [
  /^_*stack_chk_fail(?:\b|$)/,
  /^_*(?:chk_fail|fortify_fail)(?:\b|$)/,
  /^_*objc_exception_(?:throw|rethrow)(?:\b|$)/,
  /^_*objc_terminate(?:\b|$)/,
  /^_*cxa_(?:throw|rethrow|throw_bad_array_new_length|pure_virtual|deleted_virtual|bad_cast|bad_typeid|call_unexpected)(?:\b|$)/,
  /^_*assert_(?:rtn|fail)(?:\b|$)/,
  /^_*wassert(?:\b|$)/,
  /^_*(?:abort|abort_with_reason|abort_with_payload|exit|_exit|_Exit|quick_exit|thrd_exit|longjmp|longjmp_chk|siglongjmp|pthread_exit)(?:\b|$)/,
  /^_*swift_(?:fatalError|deletedMethodError|unexpectedError|errorInMain)(?:\b|$)/,
  /^_*NSException(?:\b|$)/,
  /^[+-]\[NSException\s+raise(?::|\])/,
  /^_*_Z(?:NSt3__1|St)\d*__throw_/,
  /^_*_ZSt9terminatev(?:\b|$)/,
  /^_*Unwind_Resume(?:_or_Rethrow)?(?:\b|$)/,
  /^_*clang_call_terminate(?:\b|$)/,
  /^std::(?:__1::)?(?:terminate|__throw_)/,
  /^_*llvm::report_fatal_error(?:\b|$)/,
  /^_*_ZN4llvm18report_fatal_error/,
  /^_*llvm::llvm_unreachable_internal(?:\b|$)/,
  /^_*_ZN4llvm25llvm_unreachable_internal/,
  /^_*swift_Concurrency_fatalError(?:\b|$)/,
  /^_*swift_reportError(?:\b|$)/,
  /^_*swift_stdlib_reportFatalError(?:InFile)?(?:\b|$)/,
  /^_*swift_abortRetainUnowned(?:\b|$)/,
  /^_*__assert_fail(?:\b|$)/,
];

const NORETURN_IMPORT_PREFIXES = [
  'sym.imp.',
  'imp___stubs__',
  '__imp_',
  'imp.',
  'plt.',
  'j_',
];

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && value.trim()) {
    try { return BigInt(value.trim()); } catch { return null; }
  }
  return null;
}

function isKnownNoreturnName(name) {
  if (typeof name !== 'string') return false;
  let trimmed = name.trim();
  if (!trimmed) return false;
  for (const pfx of NORETURN_IMPORT_PREFIXES) {
    if (trimmed.startsWith(pfx)) {
      trimmed = trimmed.slice(pfx.length);
      break;
    }
  }
  const atIdx = trimmed.indexOf('@');
  if (atIdx !== -1) trimmed = trimmed.slice(0, atIdx);
  if (!trimmed) return false;
  for (const re of NORETURN_PATTERNS) {
    if (re.test(trimmed)) return true;
  }
  return false;
}

function isX16OrX17IndirectTarget(insn) {
  const op0 = Array.isArray(insn?.ops) ? insn.ops[0] : null;
  if (op0 && op0.k === 'reg' && op0.cls === 'gp') {
    return op0.num === 16 || op0.num === 17;
  }
  return typeof insn?.operands === 'string' && X16_OR_X17_OP_RE.test(insn.operands);
}

function isPltOrObjcTailStubBranch(insn, blockInsns = null, idx = -1) {
  if (!isX16OrX17IndirectTarget(insn)) return false;
  if (!Array.isArray(blockInsns) || idx <= 0) return false;

  let sawAdrp = false;
  let sawAdr = false;
  let sawGotLdr = false;
  let sawLiteralLdr = false;
  let sawImmAdd = false;

  const minIdx = Math.max(0, idx - 5);
  for (let i = idx - 1; i >= minIdx; i--) {
    const prev = blockInsns[i];
    if (!prev) break;
    const prevBase = typeof prev.mnemonic === 'string' ? prev.mnemonic.trim().toLowerCase() : '';
    if (!prevBase || CONTROL_FLOW_STOP_MN_RE.test(prevBase)) break;
    const prevOps = typeof prev.operands === 'string' ? prev.operands.trim() : '';
    if (!X16_OR_X17_DEST_RE.test(prevOps)) continue;

    // Disqualify computed switch / jump-table arithmetic into x16/x17
    if (prevBase === 'add' && REG_ADD_TO_X16_17_RE.test(prevOps)) return false;
    if (DISQUALIFYING_COMPUTE_MN_RE.test(prevBase)) return false;
    if (COMPUTED_LOAD_MN_RE.test(prevBase) && REG_INDEXED_MEM_RE.test(prevOps)) return false;

    if (prevBase === 'adrp') {
      sawAdrp = true;
    } else if (prevBase === 'adr') {
      sawAdr = true;
    } else if (prevBase === 'add' && IMM_ADD_TO_X16_17_RE.test(prevOps)) {
      sawImmAdd = true;
    } else if (prevBase === 'ldr') {
      if (GOT_LDR_TO_X16_17_RE.test(prevOps)) sawGotLdr = true;
      else if (LITERAL_LDR_TO_X16_17_RE.test(prevOps)) sawLiteralLdr = true;
    }
  }

  if (sawAdrp && (sawGotLdr || sawImmAdd)) return true;
  if (sawAdr || sawLiteralLdr) return true;
  if (idx <= 3 && sawGotLdr) return true;
  return false;
}

const EPILOGUE_STACK_MN_RE = /^(?:ldp|ldr)$/;
const EPILOGUE_SP_OR_LR_RE = /\b(?:x29|x30|fp|lr|sp)\b/i;
const SP_OPERAND_RE = /\[\s*sp\b/i;
const ADD_SP_IMM_RE = /^\s*sp\s*,\s*sp\s*,\s*#/i;
const MOV_SP_X29_RE = /^\s*sp\s*,\s*x29\b/i;
const REG_ADD_ANY_RE = /^\s*x\d+\s*,\s*x\d+\s*,\s*x\d+/i;
const SWIFT_ASYNC_CONT_LOAD_RE = /\[\s*x22\b/i;

function getIndirectBranchTargetRegName(insn) {
  const op0 = Array.isArray(insn?.ops) ? insn.ops[0] : null;
  if (op0 && op0.k === 'reg' && op0.cls === 'gp' && Number.isInteger(op0.num)) {
    return `x${op0.num}`;
  }
  const ops = typeof insn?.operands === 'string' ? insn.operands.trim() : '';
  const m = ops.match(/^(x\d+)\b/i);
  return m ? m[1].toLowerCase() : null;
}

function isSwiftAsyncContinuationBranch(insn, blockInsns = null, idx = -1) {
  if (!Array.isArray(blockInsns) || idx <= 0) return false;
  const targetReg = getIndirectBranchTargetRegName(insn);
  if (!targetReg) return false;
  const minIdx = Math.max(0, idx - 4);
  for (let i = idx - 1; i >= minIdx; i--) {
    const prev = blockInsns[i];
    if (!prev) break;
    const prevBase = typeof prev.mnemonic === 'string' ? prev.mnemonic.trim().toLowerCase() : '';
    if (!prevBase || CONTROL_FLOW_STOP_MN_RE.test(prevBase)) break;
    const prevOps = typeof prev.operands === 'string' ? prev.operands.trim() : '';
    if ((prevBase === 'ldp' || prevBase === 'ldr') && SWIFT_ASYNC_CONT_LOAD_RE.test(prevOps)) {
      if (new RegExp(`\\b${targetReg}\\b`, 'i').test(prevOps)) return true;
    }
  }
  return false;
}

function isEpilogueIndirectTailCall(insn, blockInsns = null, idx = -1) {
  if (!Array.isArray(blockInsns) || idx <= 0) return false;
  let sawEpilogue = false;
  const minIdx = Math.max(0, idx - 8);
  for (let i = idx - 1; i >= minIdx; i--) {
    const prev = blockInsns[i];
    if (!prev) break;
    const prevBase = typeof prev.mnemonic === 'string' ? prev.mnemonic.trim().toLowerCase() : '';
    if (!prevBase || CONTROL_FLOW_STOP_MN_RE.test(prevBase)) break;
    const prevOps = typeof prev.operands === 'string' ? prev.operands.trim() : '';

    // Disqualify jump-table index/offset arithmetic
    if (prevBase === 'add' && REG_ADD_ANY_RE.test(prevOps)) return false;
    if (DISQUALIFYING_COMPUTE_MN_RE.test(prevBase) && !/^\s*sp\b/i.test(prevOps)) return false;
    if (COMPUTED_LOAD_MN_RE.test(prevBase) && REG_INDEXED_MEM_RE.test(prevOps)) return false;

    if (EPILOGUE_STACK_MN_RE.test(prevBase) && SP_OPERAND_RE.test(prevOps) && EPILOGUE_SP_OR_LR_RE.test(prevOps)) {
      sawEpilogue = true;
    } else if (prevBase === 'add' && ADD_SP_IMM_RE.test(prevOps)) {
      sawEpilogue = true;
    } else if (prevBase === 'mov' && MOV_SP_X29_RE.test(prevOps)) {
      sawEpilogue = true;
    } else if (prevBase === 'autiasp' || prevBase === 'autibsp') {
      sawEpilogue = true;
    }
  }
  return sawEpilogue;
}

const strippedNoreturnCache = new WeakMap();

function readRegionU32(region, addr) {
  const bytes = region?.bytes;
  if (!(bytes instanceof Uint8Array) || region?.vmAddr == null) return null;
  let vmAddr;
  try { vmAddr = BigInt(region.vmAddr); } catch { return null; }
  if (addr < vmAddr || (addr & 3n) !== 0n) return null;
  const off = Number(addr - vmAddr);
  if (!Number.isSafeInteger(off) || off < 0 || off + 4 > bytes.length) return null;
  return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}

function signExtend26(v) {
  const x = v & 0x03ffffff;
  return (x & 0x02000000) !== 0 ? (x - 0x04000000) : x;
}

function isStrippedNoreturnTarget(targetAddr, range, symbols, depth = 0, visiting = null) {
  if (targetAddr == null || depth >= 2) return false;
  if (symbols) {
    try {
      const symName = symbols.nameAt?.(targetAddr) ?? symbols.label?.(targetAddr) ?? null;
      if (isKnownNoreturnName(symName)) return true;
    } catch {}
  }
  const region = range?.region;
  if (!(region?.bytes instanceof Uint8Array)) return false;

  let cache = strippedNoreturnCache.get(region.bytes);
  if (!cache) {
    cache = new Map();
    strippedNoreturnCache.set(region.bytes, cache);
  }
  const key = `${targetAddr}:${depth}`;
  const activeKey = targetAddr.toString();
  if (cache.has(key)) return cache.get(key);

  const active = visiting || new Set();
  if (active.has(activeKey)) return false;
  active.add(activeKey);

  let result = false;
  let cur = targetAddr;
  for (let step = 0; step < 24; step++) {
    const w = readRegionU32(region, cur);
    if (w == null) break;
    // RET / RETAA / RETAB / RETAASPPC / RETABSPPC / RETAASPPCR / RETABSPPCR
    if (((w & 0xfffffc1f) >>> 0) === 0xd65f0000 ||
        ((w & 0xfffffbff) >>> 0) === 0xd65f0bff ||
        // PR9993-B8-98-JS: RETA*SPPC carries a full imm16 (bits 20..5); see js/words.js isRet.
        ((w & 0xffc0001f) >>> 0) === 0x5500001f ||
        ((w & 0xfffffbe0) >>> 0) === 0xd65f0be0) {
      result = false;
      break;
    }
    // BRK #imm16 or UDF #imm16
    if (((w & 0xffe0001f) >>> 0) === 0xd4200000 || ((w & 0xffff0000) >>> 0) === 0x00000000) {
      result = true;
      break;
    }
    // B #imm26
    if (((w & 0xfc000000) >>> 0) === 0x14000000) {
      const bTarget = cur + BigInt(signExtend26(w)) * 4n;
      result = isStrippedNoreturnTarget(bTarget, range, symbols, depth + 1, active);
      break;
    }
    // BL #imm26
    if (((w & 0xfc000000) >>> 0) === 0x94000000) {
      const blTarget = cur + BigInt(signExtend26(w)) * 4n;
      if (isStrippedNoreturnTarget(blTarget, range, symbols, depth + 1, active)) {
        result = true;
        break;
      }
      cur += 4n;
      continue;
    }
    // Conditional branches or indirect branches (including PAC braa/brab/braaz/brabz): fail-closed in 1-hop probe
    if (((w & 0xff000010) >>> 0) === 0x54000000 || ((w & 0x7e000000) >>> 0) === 0x34000000 ||
        ((w & 0x7e000000) >>> 0) === 0x36000000 || ((w & 0xfffffc1f) >>> 0) === 0xd61f0000 ||
        ((w & 0xfffff81f) >>> 0) === 0xd61f081f || ((w & 0xfffff800) >>> 0) === 0xd71f0800) {
      result = false;
      break;
    }
    cur += 4n;
  }

  active.delete(activeKey);
  cache.set(key, result);
  return result;
}

function provenEndProvenance(range) {
  const raw = typeof range?.provenance === 'string' ? range.provenance.trim() : '';
  if (raw && /^elf\b/i.test(raw)) {
    return `${raw.replace(/\+section-analysis-window$|\+analysis-window$/i, '')}+cfg-proven-end`;
  }
  if (raw && !raw.startsWith('executable-region') && !raw.startsWith('macho')) {
    return `${raw.replace(/\+analysis-window$/i, '')}+cfg-proven-end`;
  }
  return 'macho-function-starts+cfg-proven-end';
}

function isUndecodedOrInvalid(insn, base) {
  if (!insn || insn.data === true || insn.unknown === true) return true;
  if (!base || base.charCodeAt(0) === 46) return true;
  if (base === 'unknown' || base === '???') return true;
  return false;
}

/**
 * REG-DATA-IN-TEXT (tests/decompiler/large-function.test.mjs): an assembly file
 * can put a table of constants into `__text`, and the loader lists it as a
 * function. True when execution from the first row reaches a word that is not
 * an instruction before any branch, call or return.
 */
export function entryIsNotCode(model) {
  for (const insn of model?.instructions ?? []) {
    const base = typeof insn?.mnemonic === 'string' ? insn.mnemonic.trim().toLowerCase() : '';
    if (isUndecodedOrInvalid(insn, base)) return true;
    if (CONTROL_FLOW_STOP_MN_RE.test(base)) return false;
  }
  return false;
}

function resolveCallName(insn, callNameByRow, symbols) {
  const fromCalls = callNameByRow.get(insn.row);
  if (fromCalls) return fromCalls;
  const target = toBigIntOrNull(insn.callTarget);
  if (target == null || !symbols) return null;
  try {
    return symbols.nameAt?.(target) ?? symbols.label?.(target) ?? null;
  } catch {
    return null;
  }
}

function resolveJumpTableTargets(insn, model) {
  const direct = insn?.jumpTableTargets;
  if (Array.isArray(direct) && direct.length > 0) return direct;
  const tables = model?.jumpTables;
  if (!Array.isArray(tables) || tables.length === 0) return null;
  for (const jt of tables) {
    if (!jt) continue;
    const matchRow = jt.branchRow != null && jt.branchRow === insn.row;
    const matchAddr = jt.branchAddress != null && insn.address != null
      && toBigIntOrNull(jt.branchAddress) === toBigIntOrNull(insn.address);
    if ((matchRow || matchAddr) && Array.isArray(jt.targets) && jt.targets.length > 0) {
      return jt.targets;
    }
  }
  return null;
}

/**
 * Prove the end address of a function whose static extent is unproven (`fn.end == null`)
 * using entry-reachable CFG closure within `[range.start, range.end)`.
 *
 * @param {any} model  Semantic model from `buildSemanticModel` / `analyzeFunction`
 * @param {any} range  Range object `{ start, end, function? }`
 * @param {any} [symbols] SymbolIndex (used to resolve noreturn call targets)
 * @returns {{ proven: true, provenEnd: bigint, reason: null, provenance: string } | { proven: false, reason: 'function-end-unproven' }}
 */
export function proveFunctionEnd(model, range, symbols = null) {
  const unproven = { proven: false, reason: 'function-end-unproven' };
  if (!model || typeof model !== 'object' || model.truncated === true) return unproven;
  const insns = model.instructions;
  if (!Array.isArray(insns) || insns.length === 0) return unproven;
  if (!range || typeof range !== 'object') return unproven;
  if (range.function && range.function.end != null) return unproven;

  const start = toBigIntOrNull(range.start);
  const windowEnd = toBigIntOrNull(range.end);
  if (start == null || windowEnd == null || windowEnd <= start) return unproven;

  const addrToIdx = new Map();
  for (let i = 0; i < insns.length; i++) {
    const addr = toBigIntOrNull(insns[i]?.address);
    if (addr == null || addr < start || addr >= windowEnd) continue;
    if (!addrToIdx.has(addr)) addrToIdx.set(addr, i);
  }

  const entryIdx = addrToIdx.get(start);
  if (entryIdx == null) return unproven;

  const callNameByRow = new Map();
  if (Array.isArray(model.calls)) {
    for (const c of model.calls) {
      if (c && c.row != null && typeof c.name === 'string' && c.name) {
        callNameByRow.set(c.row, c.name);
      }
    }
  }

  const visited = new Uint8Array(insns.length);
  const stack = [entryIdx];
  let maxReachableEnd = start;

  while (stack.length > 0) {
    const idx = stack.pop();
    if (visited[idx]) continue;
    visited[idx] = 1;

    const insn = insns[idx];
    const addr = toBigIntOrNull(insn?.address);
    if (addr == null || addr < start || addr >= windowEnd) return unproven;

    const base = typeof insn.mnemonic === 'string' ? insn.mnemonic.trim().toLowerCase() : '';
    if (isUndecodedOrInvalid(insn, base)) return unproven;

    const insnSize = typeof insn.size === 'number' && Number.isSafeInteger(insn.size) && insn.size > 0
      ? BigInt(insn.size)
      : 4n;
    const nextAddr = addr + insnSize;
    if (nextAddr > windowEnd) return unproven;
    if (nextAddr > maxReachableEnd) maxReachableEnd = nextAddr;

    // 1. Return instruction (ret / retaa / retab)
    if (insn.isReturn === true || RET_MN_RE.test(base)) {
      continue;
    }

    // 2. Explicit trap (brk / udf)
    if (TRAP_MN_RE.test(base)) {
      continue;
    }

    // 3. Unconditional direct branch: internal jump or external tail call (including target === windowEnd)
    if (base === 'b') {
      const target = toBigIntOrNull(insn.branchTarget ?? insn.callTarget);
      if (target == null) return unproven;
      if (target < start || target >= windowEnd) {
        // Closed unconditional tail call outside [start, windowEnd)
        continue;
      }
      const targetIdx = addrToIdx.get(target);
      if (targetIdx == null) return unproven;
      if (!visited[targetIdx]) stack.push(targetIdx);
      continue;
    }

    // 4. Indirect branch (br / braa / brab / braaz / brabz)
    if (INDIRECT_BRANCH_MN_RE.test(base)) {
      const jtTargets = resolveJumpTableTargets(insn, model);
      if (jtTargets) {
        for (const rawTarget of jtTargets) {
          const target = toBigIntOrNull(rawTarget);
          if (target == null || target < start || target >= windowEnd) return unproven;
          const targetIdx = addrToIdx.get(target);
          if (targetIdx == null) return unproven;
          if (!visited[targetIdx]) stack.push(targetIdx);
        }
        continue;
      }
      if (isPltOrObjcTailStubBranch(insn, insns, idx) ||
          isSwiftAsyncContinuationBranch(insn, insns, idx) ||
          isEpilogueIndirectTailCall(insn, insns, idx)) {
        // PLT/GOT/ObjC tail-call stub, Swift async continuation, or epilogue indirect tail call
        continue;
      }
      return unproven;
    }

    // 5. Conditional branch (b.cond / cbz / cbnz / tbz / tbnz)
    if (insn.isConditional === true || COND_BRANCH_MN_RE.test(base)) {
      const target = toBigIntOrNull(insn.branchTarget);
      if (target == null || target < start || target >= windowEnd) {
        // Conditional branch outside [start, windowEnd) is not closed
        return unproven;
      }
      const targetIdx = addrToIdx.get(target);
      if (targetIdx == null) return unproven;
      if (!visited[targetIdx]) stack.push(targetIdx);

      // Fallthrough must stay strictly inside [start, windowEnd)
      if (nextAddr >= windowEnd) return unproven;
      const fallIdx = addrToIdx.get(nextAddr);
      if (fallIdx == null) return unproven;
      if (!visited[fallIdx]) stack.push(fallIdx);
      continue;
    }

    // 6. Call instruction (bl / blr / PAC blr*)
    if (CALL_MN_RE.test(base)) {
      if (base === 'bl') {
        const calleeName = resolveCallName(insn, callNameByRow, symbols);
        if (isKnownNoreturnName(calleeName)) {
          // Known noreturn call closes this path
          continue;
        }
        const blTarget = toBigIntOrNull(insn.callTarget);
        if (blTarget != null && isStrippedNoreturnTarget(blTarget, range, symbols, 0)) {
          // 1-hop stripped noreturn callee closes this path
          continue;
        }
      }
      if (nextAddr >= windowEnd) return unproven;
      const fallIdx = addrToIdx.get(nextAddr);
      if (fallIdx == null) return unproven;
      if (!visited[fallIdx]) stack.push(fallIdx);
      continue;
    }

    // 7. Ordinary non-terminating instruction: fall through to nextAddr
    if (nextAddr >= windowEnd) return unproven;
    const fallIdx = addrToIdx.get(nextAddr);
    if (fallIdx == null) return unproven;
    if (!visited[fallIdx]) stack.push(fallIdx);
  }

  if (maxReachableEnd <= start || maxReachableEnd > windowEnd) return unproven;

  return {
    proven: true,
    provenEnd: maxReachableEnd,
    reason: null,
    provenance: provenEndProvenance(range),
  };
}

/**
 * Create a non-destructive shallow copy of `model` trimmed to `[start, provenEnd)`.
 * Keeps cached `model` and its nested arrays/objects intact.
 *
 * @param {any} model
 * @param {bigint|number|string} provenEnd
 * @returns {object}
 */
export function trimModelToProvenEnd(model, provenEnd, provenStart = null) {
  if (!model || typeof model !== 'object') return model;
  const endAddr = toBigIntOrNull(provenEnd);
  if (endAddr == null) return { ...model };
  const startAddr = toBigIntOrNull(
    provenStart ?? model.startAddress ?? model.start ?? model.entryAddress ?? model.function?.start ?? model.range?.start,
  );

  const origInsns = Array.isArray(model.instructions) ? model.instructions : [];
  const instructions = origInsns.filter((insn) => {
    const addr = toBigIntOrNull(insn?.address);
    if (addr == null || addr >= endAddr) return false;
    if (startAddr != null && addr < startAddr) return false;
    return true;
  });

  const startRow = instructions.length > 0
    ? instructions[0].row
    : model.startRow;
  const endRow = instructions.length > 0
    ? instructions[instructions.length - 1].row
    : model.endRow;
  const rowInRange = (r) => (startRow == null || r >= startRow) && (endRow == null || r <= endRow);

  const trimBlockList = (list, reindex) => {
    if (!Array.isArray(list)) return list;
    const out = [];
    const oldToNew = new Map();
    for (let i = 0; i < list.length; i++) {
      const block = list[i];
      if (!block) continue;
      if (endRow != null && block.startRow > endRow) continue;
      if (startRow != null && block.endRow < startRow) continue;
      const needsClamp = (endRow != null && block.endRow > endRow) || (startRow != null && block.startRow < startRow);
      const oldIdx = Number.isInteger(block.index) ? block.index : i;
      if (needsClamp) {
        const rows = Array.isArray(block.rows) ? block.rows.filter(rowInRange) : block.rows;
        if (Array.isArray(rows) && rows.length === 0) continue;
        const clampedStart = Array.isArray(rows) && rows.length > 0
          ? rows[0]
          : (startRow != null ? Math.max(block.startRow, startRow) : block.startRow);
        const clampedEnd = Array.isArray(rows) && rows.length > 0
          ? rows[rows.length - 1]
          : (endRow != null ? Math.min(block.endRow, endRow) : block.endRow);
        const newIdx = out.length;
        oldToNew.set(oldIdx, newIdx);
        oldToNew.set(i, newIdx);
        out.push(reindex
          ? { ...block, index: newIdx, startRow: clampedStart, endRow: clampedEnd, rows }
          : { ...block, startRow: clampedStart, endRow: clampedEnd, rows });
      } else {
        const newIdx = out.length;
        oldToNew.set(oldIdx, newIdx);
        oldToNew.set(i, newIdx);
        out.push(reindex ? { ...block, index: newIdx } : { ...block });
      }
    }
    const remapRefs = (arr) => {
      if (!Array.isArray(arr)) return arr;
      const mapped = [];
      for (const ref of arr) {
        if (typeof ref === 'number') {
          const next = oldToNew.get(ref);
          if (next != null) mapped.push(next);
        } else if (ref && typeof ref === 'object' && typeof ref.index === 'number') {
          const next = oldToNew.get(ref.index);
          if (next != null) mapped.push({ ...ref, index: next });
        } else {
          mapped.push(ref);
        }
      }
      return mapped;
    };
    for (const block of out) {
      if (Array.isArray(block.succs)) block.succs = remapRefs(block.succs);
      if (Array.isArray(block.preds)) block.preds = remapRefs(block.preds);
    }
    return out;
  };

  const basicBlocks = trimBlockList(model.basicBlocks, true);
  const semantic = trimBlockList(model.semantic, false);

  const filterByRow = (list) => (
    Array.isArray(list) ? list.filter((item) => item == null || item.row == null || rowInRange(item.row)) : list
  );

  const backEdges = Array.isArray(model.backEdges)
    ? model.backEdges.filter((e) => e && rowInRange(e.from) && rowInRange(e.to))
    : model.backEdges;

  let flowByRow = model.flowByRow;
  if (model.flowByRow instanceof Map) {
    flowByRow = new Map();
    for (const [row, val] of model.flowByRow.entries()) {
      if (rowInRange(row)) flowByRow.set(row, val);
    }
  }

  const trimmed = {
    ...model,
    ...(startRow != null ? { startRow } : {}),
    endRow,
    instructions,
    basicBlocks,
    semantic,
    backEdges,
    calls: filterByRow(model.calls),
    flows: filterByRow(model.flows),
    addressRefs: filterByRow(model.addressRefs),
    diagnostics: filterByRow(model.diagnostics),
    flowByRow,
  };

  if (Array.isArray(semantic)) {
    trimmed.blockOfRow = (row) => semantic.find((b) => row >= b.startRow && row <= b.endRow) || null;
  } else if (typeof model.blockOfRow === 'function') {
    trimmed.blockOfRow = (row) => (rowInRange(row) ? model.blockOfRow(row) : null);
  }

  return trimmed;
}
