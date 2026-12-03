import {
  X86_LONG64_CANONICAL_EFFECT_OWNERS,
  classifyX86Long64WitnessPrefix,
} from "./x86-long64-decoder-denominator.mjs";
import { x86RegisterDescriptor } from "../../../js/targets/architecture/x86_64/registers.js";

export const X86_LONG64_CLOSURE_MATRIX_SCHEMA = "x86-long64-closure-matrix/v1";
export const X86_LONG64_CLOSURE_MATRIX_ID = "x86_64:long-64:1487-witnesses-semantic-closure-matrix:v1";

const CANONICAL_OWNERS_SET = new Set(X86_LONG64_CANONICAL_EFFECT_OWNERS);

const GENUINE_NO_SIDE_EFFECT_FAMILIES = new Set([
  "nop", "fnop",
  "pause", "cldemote", "endbr32", "endbr64", "wait", "fwait",
  "lfence", "mfence", "sfence",
  "prefetch", "prefetchnta", "prefetcht0", "prefetcht1", "prefetcht2", "prefetchw", "prefetchwt1",
]);

const SHIFT_ROTATE_FAMILIES = new Set([
  "rol", "ror", "rcl", "rcr",
  "sal", "sar", "shl", "shr",
  "shld", "shrd",
]);

const RAW_LOWERCASE_RFLAGS_PATTERN = /^rflags\.[a-z0-9]+$/;

function normalizePhysicalRegister(register) {
  if (!register) return "";
  const raw = typeof register === "string"
    ? register.trim().toLowerCase()
    : String(register?.physicalId || register?.id || register?.registerId || "").trim().toLowerCase();
  if (!raw) return "";
  const desc = x86RegisterDescriptor(raw);
  return desc?.physicalId ? String(desc.physicalId).toLowerCase() : raw;
}

function collectAddressExprRegisters(expr, out) {
  if (!expr || typeof expr !== "object") return;
  if (typeof expr.base === "string" && expr.base) {
    const base = normalizePhysicalRegister(expr.base);
    if (base) out.add(base);
  }
  if (typeof expr.index === "string" && expr.index) {
    const index = normalizePhysicalRegister(expr.index);
    if (index) out.add(index);
  }
  if (typeof expr.register === "string" && expr.register) {
    const reg = normalizePhysicalRegister(expr.register);
    if (reg) out.add(reg);
  }
  if (typeof expr.registerId === "string" && expr.registerId) {
    const reg = normalizePhysicalRegister(expr.registerId);
    if (reg) out.add(reg);
  }
  if (expr.kind === "register-read" && expr.register?.registerId) {
    const reg = normalizePhysicalRegister(expr.register.registerId);
    if (reg) out.add(reg);
  }
  for (const value of Object.values(expr)) {
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      for (const item of value) collectAddressExprRegisters(item, out);
    } else {
      collectAddressExprRegisters(value, out);
    }
  }
}

function isZeroCountShiftOrRotate(family, instruction) {
  if (!SHIFT_ROTATE_FAMILIES.has(family)) return false;
  const operands = instruction?.detail?.operands;
  if (!Array.isArray(operands) || operands.length < 2) return false;
  const countOperand = operands[operands.length - 1];
  if (countOperand?.type !== "immediate") return false;
  const rawValue = countOperand.value;
  if (typeof rawValue === "bigint") return rawValue === 0n;
  if (typeof rawValue === "number") return rawValue === 0;
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(trimmed)) {
      try { return BigInt(trimmed) === 0n; } catch { return false; }
    }
  }
  return false;
}

function isAllowedNoSideEffectInstruction(family, instruction) {
  if (GENUINE_NO_SIDE_EFFECT_FAMILIES.has(family)) return true;
  if (/^prefetch/.test(family)) return true;
  if (isZeroCountShiftOrRotate(family, instruction)) return true;
  return false;
}

function evaluateSemanticInvariants({ id, name, instruction, prefixKind, ownerId, completeness, effect }) {
  if (completeness !== "exact" && completeness !== "exact-with-intrinsic") return [];
  if (!effect) return [];

  const defects = [];
  const family = String(instruction?.instructionFamily || name || "").toLowerCase();
  const ops = Array.isArray(effect.operations) ? effect.operations : [];

  const addressReadRegs = new Set();
  const writtenRegsLower = new Set();
  const writtenZmmIndices = new Set();
  const writtenNarrowVecIndices = new Set();
  const normalizedFlagReads = new Set();
  const normalizedFlagWrites = new Set();
  let hasRegisterWrite = false;
  let hasFlagWrite = false;
  let hasMemoryWrite = false;

  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    if (op.kind === "register-read" && op.register?.registerId) {
      const reg = normalizePhysicalRegister(op.register.registerId);
      if (reg) addressReadRegs.add(reg);
    }
    if (op.kind === "register-write" && op.register?.registerId) {
      hasRegisterWrite = true;
      const rawReg = String(op.register.registerId).trim().toLowerCase();
      writtenRegsLower.add(rawReg);
      const zmmMatch = /^zmm(\d+)$/.exec(rawReg);
      if (zmmMatch) writtenZmmIndices.add(zmmMatch[1]);
      const narrowMatch = /^(?:x|y)mm(\d+)$/.exec(rawReg);
      if (narrowMatch) writtenNarrowVecIndices.add(narrowMatch[1]);
    }
    if (op.kind === "flag-read" && op.flag?.flagId) {
      normalizedFlagReads.add(String(op.flag.flagId).trim().toUpperCase());
    }
    if (op.kind === "flag-write" && op.flag?.flagId) {
      hasFlagWrite = true;
      normalizedFlagWrites.add(String(op.flag.flagId).trim().toUpperCase());
    }
    if (op.kind === "memory-read") {
      collectAddressExprRegisters(op.access?.addressExpr, addressReadRegs);
    }
    if (op.kind === "memory-write") {
      hasMemoryWrite = true;
      collectAddressExprRegisters(op.access?.addressExpr, addressReadRegs);
    }
    if (op.kind === "intrinsic") {
      const summary = op.effectSummary || {};
      for (const reg of summary.registersRead ?? []) {
        const normalized = normalizePhysicalRegister(reg);
        if (normalized) addressReadRegs.add(normalized);
      }
      for (const reg of summary.registersWritten ?? []) {
        hasRegisterWrite = true;
        const rawReg = String(reg).trim().toLowerCase();
        writtenRegsLower.add(rawReg);
        const zmmMatch = /^zmm(\d+)$/.exec(rawReg);
        if (zmmMatch) writtenZmmIndices.add(zmmMatch[1]);
        const narrowMatch = /^(?:x|y)mm(\d+)$/.exec(rawReg);
        if (narrowMatch) writtenNarrowVecIndices.add(narrowMatch[1]);
      }
      for (const flag of summary.flagsRead ?? []) {
        normalizedFlagReads.add(String(flag).trim().toUpperCase());
      }
      for (const flag of summary.flagsWritten ?? []) {
        hasFlagWrite = true;
        normalizedFlagWrites.add(String(flag).trim().toUpperCase());
      }
      for (const access of summary.memoryRead?.accesses ?? []) {
        collectAddressExprRegisters(access?.addressExpr, addressReadRegs);
      }
      for (const access of summary.memoryWrite?.accesses ?? []) {
        collectAddressExprRegisters(access?.addressExpr, addressReadRegs);
      }
      const memWrite = summary.memoryWrite;
      if (memWrite && memWrite.scope !== "none") {
        if (memWrite.scope !== "accesses" || (memWrite.accesses?.length ?? 0) > 0) {
          hasMemoryWrite = true;
        }
      }
    }
  }

  // Invariant 1: Memory address dependency completeness (base excluding rip, and index).
  // Multi-byte NOP does not perform memory access by x86 architecture specification.
  if (family !== "nop") {
    for (const operand of instruction?.detail?.operands || []) {
      if (operand?.type !== "memory") continue;
      const base = normalizePhysicalRegister(operand.memory?.base);
      const index = normalizePhysicalRegister(operand.memory?.index);
      if (base && base !== "rip" && !addressReadRegs.has(base)) {
        defects.push(Object.freeze({
          id,
          name,
          ownerId,
          completeness,
          invariant: "memory-address-dependency",
          detail: `missing memory address base register read: ${base}`,
        }));
      }
      if (index && !addressReadRegs.has(index)) {
        defects.push(Object.freeze({
          id,
          name,
          ownerId,
          completeness,
          invariant: "memory-address-dependency",
          detail: `missing memory address index register read: ${index}`,
        }));
      }
    }
  }

  // Invariant 2: VEX/EVEX upper-lane zeroing (writes to xmmN/ymmN must also record zmmhN).
  const vectorKind = String(instruction?.detail?.prefixes?.vector?.kind || "").toLowerCase();
  const isVexOrEvex = vectorKind === "vex2" || vectorKind === "vex3" || vectorKind === "evex"
    || prefixKind === "vex2" || prefixKind === "vex3" || prefixKind === "evex";
  if (isVexOrEvex) {
    const requiredUpperLanes = new Set();
    for (const operand of instruction?.detail?.operands || []) {
      if (operand?.type !== "register") continue;
      if (operand.access !== "write" && operand.access !== "read-write") continue;
      const rawId = String(operand.register?.id || "").trim().toLowerCase();
      const match = /^(?:x|y)mm(\d+)$/.exec(rawId);
      if (match) requiredUpperLanes.add(match[1]);
    }
    for (const laneIndex of writtenNarrowVecIndices) {
      if (!writtenZmmIndices.has(laneIndex)) {
        requiredUpperLanes.add(laneIndex);
      }
    }
    for (const laneIndex of requiredUpperLanes) {
      const upperReg = `zmmh${laneIndex}`;
      if (!writtenRegsLower.has(upperReg)) {
        defects.push(Object.freeze({
          id,
          name,
          ownerId,
          completeness,
          invariant: "vex-evex-upper-lane-zeroing",
          detail: `missing upper-lane zeroing write: ${upperReg}`,
        }));
      }
    }
  }

  // Invariant 3: Non-NOP/hint/fence/zero-count-shift/prefetch instructions must not be
  // classified as exact/exact-with-intrinsic with zero observable side effects.
  const controlEffectKind = effect?.controlEffect?.kind ?? "none";
  const hasNonFallthroughControl = controlEffectKind !== "fallthrough" && controlEffectKind !== "none";
  const hasAnyObservableEffect = hasRegisterWrite || hasFlagWrite || hasMemoryWrite || hasNonFallthroughControl;
  if (!hasAnyObservableEffect && !isAllowedNoSideEffectInstruction(family, instruction)) {
    defects.push(Object.freeze({
      id,
      name,
      ownerId,
      completeness,
      invariant: "non-nop-zero-side-effects",
      detail: `non-nop instruction '${family}' marked ${completeness} with no observable writes or control transfer`,
    }));
  }

  // Invariant 4: Flag physical state normalization in intrinsic summaries.
  for (const op of ops) {
    if (op?.kind !== "intrinsic") continue;
    const summary = op.effectSummary || {};
    for (const reg of summary.registersRead ?? []) {
      if (typeof reg === "string" && RAW_LOWERCASE_RFLAGS_PATTERN.test(reg)) {
        const canonicalFlag = reg.toUpperCase();
        if (!normalizedFlagReads.has(canonicalFlag)) {
          defects.push(Object.freeze({
            id,
            name,
            ownerId,
            completeness,
            invariant: "flag-physical-state-normalization",
            detail: `unnormalized lowercase flag '${reg}' in intrinsic registersRead without '${canonicalFlag}' in flagsRead/flag-read`,
          }));
        }
      }
    }
    for (const reg of summary.registersWritten ?? []) {
      if (typeof reg === "string" && RAW_LOWERCASE_RFLAGS_PATTERN.test(reg)) {
        const canonicalFlag = reg.toUpperCase();
        if (!normalizedFlagWrites.has(canonicalFlag)) {
          defects.push(Object.freeze({
            id,
            name,
            ownerId,
            completeness,
            invariant: "flag-physical-state-normalization",
            detail: `unnormalized lowercase flag '${reg}' in intrinsic registersWritten without '${canonicalFlag}' in flagsWritten/flag-write`,
          }));
        }
      }
    }
  }

  return defects;
}

function extractFaultKinds(bundle) {
  if (!bundle || !Array.isArray(bundle.possibleFaults)) return [];
  return [...new Set(bundle.possibleFaults.map((f) => f?.kind).filter(Boolean))].sort();
}

function extractRegisterAccesses(bundle) {
  const reads = new Set();
  const writes = new Set();
  if (bundle && Array.isArray(bundle.operations)) {
    for (const op of bundle.operations) {
      if (op.kind === "register-read" && op.register?.registerId) reads.add(op.register.registerId);
      if (op.kind === "register-write" && op.register?.registerId) writes.add(op.register.registerId);
      if (op.kind === "flag-read" && op.flag?.flagId) reads.add(op.flag.flagId.toLowerCase());
      if (op.kind === "flag-write" && op.flag?.flagId) writes.add(op.flag.flagId.toLowerCase());
      if (op.kind === "intrinsic") {
        for (const register of op.effectSummary?.registersRead ?? []) reads.add(register);
        for (const register of op.effectSummary?.registersWritten ?? []) writes.add(register);
        for (const flag of op.effectSummary?.flagsRead ?? []) reads.add(String(flag).toLowerCase());
        for (const flag of op.effectSummary?.flagsWritten ?? []) writes.add(String(flag).toLowerCase());
      }
    }
  }
  return {
    reads: [...reads].sort(),
    writes: [...writes].sort(),
  };
}

function extractMemoryAccesses(bundle) {
  // Counts declared effects/access entries, not runtime bus transactions.
  // An all/unknown intrinsic scope must not appear as zero memory effects.
  const summaryCount = (summary) => !summary || summary.scope === "none" ? 0
    : summary.scope === "accesses" ? (summary.accesses?.length ?? 0) : 1;
  let reads = 0;
  let writes = 0;
  if (bundle && Array.isArray(bundle.operations)) {
    for (const op of bundle.operations) {
      if (op.kind === "memory-read") reads++;
      if (op.kind === "memory-write") writes++;
      if (op.kind === "intrinsic") {
        reads += summaryCount(op.effectSummary?.memoryRead);
        writes += summaryCount(op.effectSummary?.memoryWrite);
      }
    }
  }
  return { reads, writes };
}

function inferRequiredFeature(name, prefixKind, rawBytes) {
  const lower = name.toLowerCase();
  if (prefixKind === "evex") return "avx512f";
  if (prefixKind === "xop") return "xop";
  if (prefixKind === "3dnow") return "3dnow";
  if (prefixKind === "vex2" || prefixKind === "vex3") {
    if (/^v(aes|pclmulqdq)/.test(lower)) return "vaes";
    if (/^v(sha)/.test(lower)) return "sha";
    if (/^v(fma|fmadd|fmsub|fnmadd|fnmsub)/.test(lower)) return "fma";
    if (/^v(p?andn?|p?or|p?xor|padd|psub|pmul|pdiv|blend|perm|gather)/.test(lower) && prefixKind === "vex3") return "avx2";
    return "avx";
  }
  if (/^aes/.test(lower)) return "aes";
  if (/^sha/.test(lower)) return "sha";
  if (/^pclmulqdq/.test(lower)) return "pclmulqdq";
  if (/^rdrand/.test(lower)) return "rdrand";
  if (/^rdseed/.test(lower)) return "rdseed";
  if (/^(popcnt|lzcnt|tzcnt|andn|bextr|blsi|blsmsk|blsr)/.test(lower)) return "bmi1";
  if (/^(bzhi|mulx|pdep|pext|rorx|sarx|shlx|shrx)/.test(lower)) return "bmi2";
  if (/^(adcx|adox)/.test(lower)) return "adx";
  if (/^cmpxchg16b/.test(lower)) return "cx16";
  if (/^cmpxchg8b/.test(lower)) return "cx8";
  return "base";
}

export function evaluateX86Long64ClosureMatrix(decodedWitnessRows, dispatchFunction) {
  if (!Array.isArray(decodedWitnessRows)) throw new TypeError("x86-closure-matrix-decoded-rows-required");
  if (typeof dispatchFunction !== "function") throw new TypeError("x86-closure-matrix-dispatch-function-required");

  const rows = [];
  const byCompleteness = { exact: 0, "exact-with-intrinsic": 0, partial: 0, unowned: 0 };
  const byOwner = Object.fromEntries(X86_LONG64_CANONICAL_EFFECT_OWNERS.map((owner) => [owner, 0]));
  const completenessByOwner = Object.fromEntries(
    X86_LONG64_CANONICAL_EFFECT_OWNERS.map((owner) => [owner, { exact: 0, "exact-with-intrinsic": 0, partial: 0, unowned: 0 }])
  );
  const blockingGaps = [];
  const semanticDefects = [];

  for (const item of decodedWitnessRows) {
    const id = Number(item.id);
    const name = String(item.name);
    const hex = String(item.hex);
    const instruction = item.instruction;
    const prefixKind = classifyX86Long64WitnessPrefix(instruction.rawBytes);

    // Observe the default product; the verifier must not opt into a stronger
    // terminalization policy than the runtime it claims to measure.
    const outcome = dispatchFunction(instruction);
    const isDispatch = outcome != null && typeof outcome === "object" && "ownerId" in outcome && "result" in outcome;
    const effect = isDispatch ? outcome.result : outcome;
    const ownerId = isDispatch ? outcome.ownerId : (effect ? String(effect.metadata?.family || "unowned").toLowerCase() : "unowned");

    const validOwner = CANONICAL_OWNERS_SET.has(ownerId);
    const completeness = effect == null || !validOwner ? "unowned"
      : ["exact", "exact-with-intrinsic", "partial"].includes(effect.completeness)
        ? effect.completeness : "partial";

    if (byCompleteness[completeness] != null) byCompleteness[completeness]++;
    else byCompleteness.unowned++;

    if (validOwner) {
      byOwner[ownerId]++;
      if (completenessByOwner[ownerId][completeness] != null) {
        completenessByOwner[ownerId][completeness]++;
      }
    }

    const regAccess = extractRegisterAccesses(effect);
    const memAccess = extractMemoryAccesses(effect);
    const faults = extractFaultKinds(effect);
    const requiredFeature = inferRequiredFeature(name, prefixKind, instruction.rawBytes);
    const rowSemanticDefects = evaluateSemanticInvariants({
      id,
      name,
      instruction,
      prefixKind,
      ownerId: validOwner ? ownerId : "unowned",
      completeness,
      effect,
    });
    if (rowSemanticDefects.length > 0) {
      semanticDefects.push(...rowSemanticDefects);
    }

    const row = Object.freeze({
      id,
      name,
      hex,
      prefixKind,
      ownerId: validOwner ? ownerId : "unowned",
      completeness,
      partialReason: completeness === "partial" ? (effect?.unknownEffects?.reason
        ?? (effect?.completeness === "partial" ? "unknown-effects" : "invalid-or-missing-completeness")) : null,
      requiredFeature,
      registersRead: regAccess.reads,
      registersWritten: regAccess.writes,
      memoryReads: memAccess.reads,
      memoryWrites: memAccess.writes,
      controlEffectKind: effect?.controlEffect?.kind ?? "none",
      faultKinds: faults,
      semanticDefects: Object.freeze(rowSemanticDefects),
    });
    rows.push(row);

    if (completeness === "partial" || completeness === "unowned" || !validOwner) {
      blockingGaps.push(Object.freeze({
        id,
        name,
        ownerId: validOwner ? ownerId : "unowned",
        completeness,
        reason: row.partialReason ?? "unowned-or-invalid-owner",
      }));
    }
  }

  const exactTotal = byCompleteness.exact + byCompleteness["exact-with-intrinsic"];
  const semanticallySound = rows.length > 0 && byCompleteness.unowned === 0 && semanticDefects.length === 0;
  const closed = semanticallySound && blockingGaps.length === 0 && byCompleteness.partial === 0;

  return Object.freeze({
    schemaVersion: X86_LONG64_CLOSURE_MATRIX_SCHEMA,
    matrixId: X86_LONG64_CLOSURE_MATRIX_ID,
    profileId: "x86_64:long-64",
    totalWitnessCount: rows.length,
    exactCount: byCompleteness.exact,
    exactWithIntrinsicCount: byCompleteness["exact-with-intrinsic"],
    exactTotal,
    partialCount: byCompleteness.partial,
    unownedCount: byCompleteness.unowned,
    blockingGapCount: blockingGaps.length,
    semanticDefectCount: semanticDefects.length,
    semanticallySound,
    closed,
    byCompleteness: Object.freeze(byCompleteness),
    byOwner: Object.freeze(byOwner),
    completenessByOwner: Object.freeze(completenessByOwner),
    blockingGaps: Object.freeze(blockingGaps),
    semanticDefects: Object.freeze(semanticDefects),
    rows: Object.freeze(rows),
  });
}

export function validateX86Long64ClosureMatrix(matrix) {
  if (!matrix || matrix.schemaVersion !== X86_LONG64_CLOSURE_MATRIX_SCHEMA) {
    throw new TypeError("x86-closure-matrix-schema-invalid");
  }
  if (matrix.matrixId !== X86_LONG64_CLOSURE_MATRIX_ID) {
    throw new TypeError("x86-closure-matrix-id-mismatch");
  }
  if (matrix.totalWitnessCount !== 1487) {
    throw new TypeError("x86-closure-matrix-total-witness-count-drift:" + matrix.totalWitnessCount);
  }
  if (matrix.unownedCount !== 0) {
    throw new TypeError("x86-closure-matrix-unowned-witnesses-present:" + matrix.unownedCount);
  }
  if (matrix.exactCount + matrix.exactWithIntrinsicCount + matrix.partialCount !== matrix.totalWitnessCount) {
    throw new TypeError("x86-closure-matrix-completeness-partition-drift");
  }
  if (!Number.isInteger(matrix.semanticDefectCount) || matrix.semanticDefectCount < 0) {
    throw new TypeError("x86-closure-matrix-semantic-defect-count-invalid:" + matrix.semanticDefectCount);
  }
  if (matrix.semanticDefectCount !== 0) {
    throw new TypeError("x86-closure-matrix-semantic-defects-present:" + matrix.semanticDefectCount);
  }
  return true;
}
