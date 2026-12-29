import {
  isCanonicalCppMemberEvidence,
  isCanonicalCppReceiverEvidence,
  isCanonicalCppVirtualSlotEvidence,
} from '../analysis/cxx/object-evidence.js';

function sameId(left, right) {
  return left != null && right != null
    && (left === right || String(left) === String(right));
}

function sameAddress(left, right) {
  if (left == null || right == null) return false;
  try { return BigInt(left) === BigInt(right); } catch { return false; }
}

function currentFunctionAddress(opts, ir) {
  return opts?.addr ?? ir?.startAddress ?? ir?.instructions?.[0]?.address ?? null;
}

function valueWidthBits(value) {
  for (const candidate of [
    value?.bits,
    value?.widthBits,
    value?.machineType?.widthBits,
    value?.type?.bits,
    value?.type?.widthBits,
  ]) {
    const width = Number(candidate);
    if (Number.isSafeInteger(width) && width > 0) return width;
  }
  return null;
}

function isWidthPreservingAliasCast(current, source) {
  const currentBits = valueWidthBits(current);
  const sourceBits = valueWidthBits(source);
  return currentBits != null && sourceBits != null && currentBits === sourceBits;
}

export function currentCppReceiver(opts = {}, ir = null) {
  const rec = opts?.cxxEvidence?.receiver;
  if (!isCanonicalCppReceiverEvidence(rec)
      || rec.receiverRole !== 'this'
      || rec.completeness !== 'complete'
      || rec.uncertainty
      || rec.abiBinding?.argumentIndex !== 0
      || typeof rec.abiBinding?.register !== 'string'
      || !ir || !Array.isArray(ir.values)) return null;

  const addressMatches = rec.functionAddress != null
    && sameAddress(rec.functionAddress, currentFunctionAddress(opts, ir));
  const functionIdMatches = sameId(rec.functionId, ir.functionId);
  if (!addressMatches && !functionIdMatches) return null;

  const canonical = ir.values.find(value => sameId(value?.id, rec.canonicalValueId));
  if (!canonical) return null;

  const register = String(rec.abiBinding.register);
  const mapped = ir.args?.get?.(register) ?? null;
  if (mapped && !sameId(mapped.id, canonical.id)) return null;
  if (!mapped && typeof canonical.reg === 'string' && canonical.reg !== register) return null;
  return rec;
}

const receiverAliasClosureCache = new WeakMap();

function receiverAliasSource(inst, currentValue = null) {
  if (!inst) return null;
  if (inst.op === 'mov' || inst.op === 'copy') {
    return inst.args?.[0]?.value ?? inst.args?.[0] ?? null;
  }
  if (inst.op === 'unary' || inst.op === 'un') {
    if (!['sxt64', 'uxt64', 'bitcast', 'zext', 'sext'].includes(inst.sub)) return null;
    const source = inst.args?.[0]?.value ?? inst.args?.[0] ?? null;
    const target = currentValue ?? inst.dst ?? null;
    return source && target && isWidthPreservingAliasCast(target, source) ? source : null;
  }
  return null;
}

function receiverAliasClosure(rec, ir) {
  if (!rec || !ir || !Array.isArray(ir.instructions)) return null;
  let byReceiver = receiverAliasClosureCache.get(ir);
  if (!byReceiver) {
    byReceiver = new Map();
    receiverAliasClosureCache.set(ir, byReceiver);
  }
  const key = String(rec.digest ?? rec.canonicalValueId ?? '');
  if (byReceiver.has(key)) return byReceiver.get(key);

  const aliasIds = new Set([String(rec.canonicalValueId)]);
  const stackStores = [];
  let unknownStackStore = false;
  const storeBytes = (inst) => {
    const s = Number(inst?.loc?.size ?? inst?.size);
    if (Number.isSafeInteger(s) && s > 0) return s;
    const srcBits = Number(inst?.args?.[0]?.value?.bits ?? inst?.args?.[0]?.bits);
    if (Number.isSafeInteger(srcBits) && srcBits > 0 && srcBits % 8 === 0) return srcBits / 8;
    return 8;
  };
  const loadBytes = (inst) => {
    const s = Number(inst?.loc?.size ?? inst?.size);
    if (Number.isSafeInteger(s) && s > 0) return s;
    const dstBits = Number(inst?.dst?.bits);
    if (Number.isSafeInteger(dstBits) && dstBits > 0 && dstBits % 8 === 0) return dstBits / 8;
    return 8;
  };
  const toOffsetBig = (v) => {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
    if (typeof v === 'string' && /^-?(?:0x[0-9a-f]+|\d+)$/i.test(v.trim())) {
      try { return BigInt(v.trim()); } catch { return null; }
    }
    return null;
  };
  for (const inst of ir.instructions) {
    if (inst?.op !== 'store') continue;
    const loc = inst.loc ?? null;
    const base = loc?.base ?? inst.addr?.base ?? null;
    if (base?.reg === 'x29' || base?.reg === 'fp' || loc?.kind === 'unknown'
        || (loc?.kind === 'stack' && (base?.reg !== 'sp' || inst.addr?.index != null))
        || (base?.reg === 'sp' && inst.addr?.index != null)) {
      unknownStackStore = true;
      continue;
    }
    if (base?.reg !== 'sp') continue;
    const disp = toOffsetBig(loc?.disp ?? inst.addr?.disp);
    if (disp == null) {
      unknownStackStore = true;
      continue;
    }
    const width = BigInt(storeBytes(inst));
    const source = inst.args?.[0]?.value ?? inst.args?.[0] ?? null;
    stackStores.push({
      start: disp,
      end: disp + width,
      width,
      baseId: base?.id == null ? null : String(base.id),
      frameEpoch: loc?.frameEpoch ?? null,
      sourceId: source?.id == null ? null : String(source.id),
    });
  }

  // This intentionally mirrors the producer-side receiver closure: stack
  // reloads only become `this` aliases when *every* visible overlapping store
  // to that slot is an exact-span proven receiver alias. Stack-slot reuse or
  // partial overlap therefore fails closed.
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (const inst of ir.instructions) {
      const dst = inst?.dst ?? null;
      if (dst?.id == null) continue;
      const source = receiverAliasSource(inst);
      if (source) {
        if (source.id == null || !aliasIds.has(String(source.id))) continue;
        if (dst.bits != null && source.bits != null && Number(dst.bits) !== Number(source.bits)) continue;
      } else if (inst.op === 'load') {
        if (unknownStackStore) continue;
        const loc = inst.loc ?? null;
        const base = loc?.base ?? inst.addr?.base ?? null;
        if (base?.reg !== 'sp' || inst.addr?.index != null) continue;
        const disp = toOffsetBig(loc?.disp ?? inst.addr?.disp);
        if (disp == null) continue;
        const width = BigInt(loadBytes(inst));
        const end = disp + width;
        const loadBaseId = base?.id == null ? null : String(base.id);
        const loadFrameEpoch = loc?.frameEpoch ?? null;
        const sameFrame = (st) => st.baseId === loadBaseId && st.frameEpoch === loadFrameEpoch;
        const overlapping = stackStores.filter(st => st.start < end && st.end > disp && sameFrame(st));
        const otherFrameOverlap = stackStores.some(st => st.start < end && st.end > disp && !sameFrame(st));
        if (otherFrameOverlap || !overlapping.length || !overlapping.every(st => st.start === disp && st.end === end && st.sourceId !== null && aliasIds.has(st.sourceId))) continue;
      } else {
        continue;
      }
      const id = String(dst.id);
      if (!aliasIds.has(id)) {
        aliasIds.add(id);
        changed = true;
      }
    }
    if (!changed) break;
  }

  byReceiver.set(key, aliasIds);
  return aliasIds;
}

export function isCppReceiverAlias(value, rec, ir = null) {
  if (!value || !rec) return false;
  if (ir) {
    const closure = receiverAliasClosure(rec, ir);
    if (value.id != null && closure?.has(String(value.id))) return true;
  }
  const visited = new Set(), pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    if (sameId(current.id, rec.canonicalValueId)) return true;
    const source = receiverAliasSource(current.def, current);
    if (source && (current.bits == null || source.bits == null || Number(current.bits) === Number(source.bits))) {
      pending.push(source);
    }
  }
  return false;
}

export function currentCppVirtualSlot(opts = {}, ir = null, inst = null, callReceiver = null) {
  if (!ir || !inst || !callReceiver) return null;
  const receiver = currentCppReceiver(opts, ir);
  if (!receiver || !isCppReceiverAlias(callReceiver, receiver, ir)) return null;

  const source = opts?.cxxEvidence?.virtualSlots;
  const slots = Array.isArray(source) ? source
    : source instanceof Map ? [...source.values()] : [];
  const matches = slots.filter(slot => {
    if (!isCanonicalCppVirtualSlotEvidence(slot) || slot.virtualSlotKnown !== true) return false;
    if (slot.functionId != null && !sameId(slot.functionId, receiver.functionId)) return false;
    if (slot.receiverDigest != null && slot.receiverDigest !== receiver.digest) return false;
    if (slot.snapshotId != null && slot.snapshotId !== receiver.snapshotId) return false;
    const slotReceiver = ir.values?.find?.(value => sameId(value?.id, slot.receiverValueId)) ?? null;
    if (!slotReceiver || !isCppReceiverAlias(slotReceiver, receiver, ir)) return false;
    if (slot.callSiteId != null && sameId(slot.callSiteId, inst.id)) return true;
    return slot.callSiteAddress != null && inst.address != null
      && sameAddress(slot.callSiteAddress, inst.address);
  });
  return matches.length === 1 ? matches[0] : null;
}


/**
 * Returns the one canonical member record that is bound to the current
 * receiver and exact byte offset. Ambiguous/replayed evidence fails closed.
 */
export function currentCppMember(opts = {}, ir = null, baseValue = null, offsetBytes = null) {
  if (!ir || !baseValue || offsetBytes == null) return null;
  const receiver = currentCppReceiver(opts, ir);
  if (!receiver || !isCppReceiverAlias(baseValue, receiver, ir)) return null;

  let offset;
  try { offset = BigInt(offsetBytes); } catch { return null; }
  if (offset < 0n) return null;

  const source = opts?.cxxEvidence?.members;
  const members = Array.isArray(source) ? source
    : source instanceof Map ? [...source.values()] : [];
  const matches = members.filter(member => {
    if (!isCanonicalCppMemberEvidence(member) || member.accessProven !== true) return false;
    if (!sameId(member.functionId, receiver.functionId)) return false;
    if (member.receiverDigest !== receiver.digest) return false;
    if (member.snapshotId !== receiver.snapshotId) return false;
    return sameAddress(member.offsetBytes, offset);
  });
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Presentation-only type label for a canonical member. The member producer is
 * authoritative for the label; comments/control characters are still rejected
 * here so even future producers cannot accidentally escape a C comment.
 */
export function cppMemberTypeLabel(member) {
  if (!isCanonicalCppMemberEvidence(member) || member.typeProven !== true) return null;
  const label = typeof member.typeLabel === 'string' ? member.typeLabel.trim() : '';
  if (!label || label.length > 160 || /[\r\n]/.test(label) || label.includes('/*') || label.includes('*/')) return null;
  return label;
}

export function provenVirtualSlotForCall(instruction, state) {
  if (instruction?.op !== 'call') return null;
  const temporaryId = instruction.extra?.attributes?.machineControlEffect?.target?.temporaryId;
  const compatibilityCall = typeof temporaryId === 'string' && /(?:^|:)read-[a-z][0-9]+:/i.test(temporaryId);
  const receiverArg = instruction.args?.[compatibilityCall ? 0 : 1];
  const receiver = receiverArg?.value ?? receiverArg ?? null;
  const slot = currentCppVirtualSlot(state.opts, state.ir, instruction, receiver);
  return slot?.virtualSlotKnown === true && Number.isSafeInteger(slot.slotIndex) && slot.slotIndex >= 0
    ? slot : null;
}

// REG-ARM64-CXX-DISPLAY (fast-query-typed-this.test.mjs): opaque_slot_target
// used to pass its JS IR as a decompiler override. Keep the IR local to the
// evidence checks and send only the validated receiver and fields to WASM.
export function nativeCppDisplay(cxxEvidence, ir, addr) {
  const opts = {cxxEvidence, addr};
  const receiver = currentCppReceiver(opts, ir);
  if (!receiver || !sameAddress(receiver.functionAddress, addr)) return null;
  const className = receiver.classIdentity?.className;
  if (!className) return null;
  const base = ir.values.find(v => sameId(v?.id, receiver.canonicalValueId));
  const members = [];
  const labels = [];
  for (const field of cxxEvidence.members ?? []) {
    const offset = field.offsetBytes;
    if (field.indexed || field.mixedWidths || typeof offset !== 'bigint' || offset > 0xffffffffn
        || currentCppMember(opts, ir, base, offset) !== field) continue;
    const name = 'field_0x' + offset.toString(16).toUpperCase();
    members.push({name, offsetBytes:offset, sizeBytes:field.sizeBytes});
    const type = cppMemberTypeLabel(field);
    labels.push(type ? name + ' (' + type + ')' : name);
  }
  if (cxxEvidence.virtualSlots?.length) {
    for (const inst of ir.instructions) {
      const slot = provenVirtualSlotForCall(inst, {opts, ir});
      if (slot && sameAddress(slot.callSiteAddress, inst.address)) {
        labels.push('virtual_slot_' + slot.slotIndex + ' @ 0x' + inst.address.toString(16));
      }
    }
  }
  return { evidence:{className, receiver, members}, labels };
}

// The native emitter may fold a call into a return or use a typed array
// alias for a field. Keep facts on the signature instead of guessing which
// expression to rewrite. No instructions, line indices or addresses change.
export function annotateCppDisplay(result, display) {
  if (!display?.labels.length || !result?.nativeWasmUserContext || !Array.isArray(result.lines)) return result;
  const lines = result.lines.slice();
  const index = lines.findIndex(line => line.kind === 'sig');
  if (index < 0) return result;
  const code = result.pseudocode.split('\n');
  if (code[index]?.trim() !== lines[index].text.trim()) return result;
  const note = '  // ' + display.labels.join(', ');
  lines[index] = {...lines[index], text:lines[index].text + note};
  code[index] += note;
  return {...result, lines, pseudocode:code.join('\n')};
}
