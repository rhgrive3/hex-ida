/**
 * Swift 5 Metadata Method & Thunk Name Resolver (WASM-first Host Adapter).
 *
 * All ARM64 instruction decoding, 3-mode thunk/wrapper unwrapping, and vtable
 * method label resolution execute inside wasm/hex_engine.wasm via
 * js/core/hex-engine-bridge.js. This thin adapter handles:
 * - Stub section extraction (__stubs / __objc_stubs / __auth_stubs / .plt)
 * - Unique VA deduplication & bounded code reads
 * - Shared-target conflict exclusion
 * - Swift dot-notation formatting with `includeSyntheticSlotNames` (default false)
 */

import {
  SWIFT_THUNK_MODE_WITNESS,
  SWIFT_THUNK_MODE_DEINIT,
  SWIFT_THUNK_MODE_INIT,
  SWIFT_ARCH_FLAG_ARM64_32,
  SWIFT_ARCH_FLAG_ALLOW_UNVERIFIED_STUB,
  ensureSwiftWasmReady,
  swiftUnwrapArm64ThunkBatch,
  swiftResolveVtableLabelsBatch,
} from '../../core/hex-engine-bridge.js';

const DEFAULT_MAX_SYMBOLS = 50_000;
const THUNK_READ_BYTES = 64;
const STUB_SECTION_RE = /(?:^__stubs$|^__objc_stubs$|^__auth_stubs$|^\.plt(?:\.|$))/i;

const KIND_LABELS = {
  0: 'method',
  1: 'init',
  2: 'getter',
  3: 'setter',
  4: 'modify',
  5: 'read',
};

// Swift 5 ProtocolRequirementFlags kind (distinct from MethodDescriptorFlags)
const PROTO_REQ_KIND_LABELS = {
  1: 'method',
  2: 'init',
  3: 'getter',
  4: 'setter',
  5: 'read',
  6: 'modify',
};

const KNOWN_STDLIB_PROTO_REQS = new Map([
  ['Swift.Equatable:1', ['==']],
  ['Swift.CustomStringConvertible:1', ['description.getter']],
  ['Swift.CustomDebugStringConvertible:1', ['debugDescription.getter']],
  ['Swift.Identifiable:1', ['id.getter']],
]);

function isRetInstructionWord(w) {
  return w === 0xd65f03c0 || w === 0xd65f0bff || w === 0xd65f0fff || ((w & 0xfffffc1f) >>> 0) === 0xd65f0000;
}

function protoReqKindLabel(kind) {
  if (typeof kind === 'string' && kind) return kind;
  return PROTO_REQ_KIND_LABELS[kind] || 'method';
}

function isArm64Arch(arch) {
  if (!arch) return true; // default when omitted (legacy callers on arm64 Mach-O)
  const a = String(arch).toLowerCase();
  return a === 'arm64' || a === 'aarch64' || a === 'arm64e' || a === 'arm64_32';
}

function isArm64_32Arch(arch) {
  return typeof arch === 'string' && arch.toLowerCase() === 'arm64_32';
}

function normalizeRanges(ranges) {
  const out = [];
  if (!Array.isArray(ranges)) return out;
  for (const r of ranges) {
    if (!r) continue;
    const start = r.start != null ? BigInt(r.start) : (r.vmAddr != null ? BigInt(r.vmAddr) : null);
    const end = r.end != null
      ? BigInt(r.end)
      : (start != null && r.size != null ? start + BigInt(r.size) : null);
    if (start != null && end != null && end > start) {
      out.push({ start, end });
    }
  }
  return out;
}

function extractStubRangesFromRegions(regions) {
  if (!Array.isArray(regions)) return [];
  const out = [];
  for (const r of regions) {
    if (!r) continue;
    const sec = String(r.section || r.name || '');
    if (STUB_SECTION_RE.test(sec)) {
      const start = r.start != null ? BigInt(r.start) : (r.vmAddr != null ? BigInt(r.vmAddr) : null);
      const end = r.end != null
        ? BigInt(r.end)
        : (start != null && r.size != null ? start + BigInt(r.size) : null);
      if (start != null && end != null && end > start) {
        out.push({ start, end });
      }
    }
  }
  return out;
}

function inRanges(va, ranges) {
  if (ranges.length === 0) return true;
  for (const r of ranges) {
    if (va >= r.start && va < r.end) return true;
  }
  return false;
}

function inStubRanges(va, stubRanges) {
  if (stubRanges.length === 0) return false;
  for (const r of stubRanges) {
    if (va >= r.start && va < r.end) return true;
  }
  return false;
}

function qualName(entity) {
  if (!entity) return null;
  const q = entity.qualifiedName || entity.fullName;
  if (q) return q;
  if (entity.moduleName && entity.name) return `${entity.moduleName}.${entity.name}`;
  return entity.name || null;
}

function isKnownSymbol(addr, knownSymbols) {
  if (!knownSymbols) return false;
  if (knownSymbols instanceof Set) {
    return knownSymbols.has(addr) || knownSymbols.has(addr.toString());
  }
  if (knownSymbols instanceof Map) {
    return knownSymbols.has(addr) || knownSymbols.has(addr.toString());
  }
  if (typeof knownSymbols.nameAt === 'function') {
    const n = knownSymbols.nameAt(addr);
    return Boolean(n && !/^(sub|fn|func|loc|nullsub|j|unk)_[0-9a-f]+$/i.test(n));
  }
  return false;
}

function formatSyntheticVtableLabel(entry, resolved) {
  const kind = resolved?.labelKind ?? ((entry.flags ?? 0) & 0x0f);
  const idx = entry.index ?? 0;
  const base = KIND_LABELS[kind] || 'method';
  return resolved?.isAsync ? `${base}_${idx}_async` : `${base}_${idx}`;
}

export async function extractSwiftSymbolNames(model, opts = {}) {
  if (!model || typeof model !== 'object') return [];

  const maxSymbols = Number.isFinite(opts.maxSymbols) && opts.maxSymbols > 0
    ? opts.maxSymbols
    : DEFAULT_MAX_SYMBOLS;
  const includeSyntheticSlotNames = opts.includeSyntheticSlotNames === true;
  const arch = opts.architecture || null;
  const arm64 = isArm64Arch(arch);
  const execRanges = normalizeRanges(opts.execRanges || []);
  const stubRanges = opts.stubRanges != null
    ? normalizeRanges(opts.stubRanges)
    : extractStubRangesFromRegions(opts.regions || []);
  const knownSymbols = opts.knownSymbols || null;
  const read = typeof opts.read === 'function' ? opts.read : null;

  await ensureSwiftWasmReady();

  const out = [];
  const seenAddr = new Set();

  const emit = (rawAddr, name) => {
    if (out.length >= maxSymbols || rawAddr == null || !name) return false;
    const addr = BigInt(rawAddr);
    if (addr <= 0n) return false;
    if (arm64 && (addr & 3n) !== 0n) return false;
    if (!inRanges(addr, execRanges)) return false;
    if (inStubRanges(addr, stubRanges)) return false;
    if (isKnownSymbol(addr, knownSymbols)) return false;
    const key = addr.toString();
    if (seenAddr.has(key)) return false;
    seenAddr.add(key);
    out.push({ addr, name });
    return true;
  };

  const types = Array.isArray(model.types) ? model.types : [];
  const protocols = Array.isArray(model.protocols) ? model.protocols : [];
  const conformances = Array.isArray(model.conformances) ? model.conformances : [];
  const witnessTables = Array.isArray(model.witnessTables) ? model.witnessTables : [];

  const typesByAddr = new Map();
  for (const t of types) {
    if (t?.address != null) typesByAddr.set(BigInt(t.address).toString(), t);
  }
  const protosByAddr = new Map();
  for (const p of protocols) {
    if (p?.address != null) protosByAddr.set(BigInt(p.address).toString(), p);
  }

  // Track vtable slot labels by base method descriptor address for subclass overrides
  const vtableLabelByMethodAddr = new Map();
  // Collect wrapper/thunk unwrap jobs for a single batched WASM call
  const unwrapJobs = []; // { va, mode, onResolved(targetVa) }

  // Step 0: Swift entry point & async compatibility hooks
  if (model.entryPoint != null) {
    emit(model.entryPoint, 'main');
  }
  if (model.asyncHooks) {
    if (model.asyncHooks.taskCreateCommon != null) {
      emit(model.asyncHooks.taskCreateCommon, 'swift56override_swift_task_create_common');
    }
    if (model.asyncHooks.taskFutureWait != null) {
      emit(model.asyncHooks.taskFutureWait, 'swift56override_swift_task_future_wait');
    }
    if (model.asyncHooks.taskFutureWaitThrowing != null) {
      emit(model.asyncHooks.taskFutureWaitThrowing, 'swift56override_swift_task_future_wait_throwing');
    }
  }

  // Step 1: Type metadata accessors, instantiation/completion functions, deallocating_deinit, ivar_destroyer
  for (const t of types) {
    const q = qualName(t);
    if (!q) continue;
    const acc = t.metadataAccessor ?? t.accessFunction ?? null;
    if (acc != null) {
      emit(acc, `type metadata accessor for ${q}`);
    }
    if (t.instantiationFunction != null) {
      emit(t.instantiationFunction, `type metadata instantiation function for ${q}`);
    }
    if (t.genericInstantiator != null) {
      emit(t.genericInstantiator, '___swift_instantiateGenericMetadata');
    }
    const comp = t.completionFunction ?? t.metadataInitialization?.completionFunction ?? null;
    if (comp != null) {
      emit(comp, `type metadata completion function for ${q}`);
    }
    if (t.destroy != null) {
      const destroyVa = BigInt(t.destroy);
      emit(destroyVa, `${q}.__deallocating_deinit`);
      if (arm64 && read) {
        unwrapJobs.push({
          va: destroyVa,
          mode: SWIFT_THUNK_MODE_DEINIT,
          name: `${q}.deinit`,
        });
      }
    }
    if (t.ivarDestroyer != null) {
      emit(t.ivarDestroyer, `${q}.__ivar_destroyer`);
    }
  }


  // Step 1b: Value Witness Table (VWT) witnesses & POD shared runtime helpers
  const vwtSlotRefCount = new Map();
  for (const t of types) {
    const slots = t?.valueWitnessTable?.slots;
    if (!slots) continue;
    const perTypeSeen = new Set();
    for (const va of Object.values(slots)) {
      if (va == null) continue;
      const k = BigInt(va).toString();
      if (perTypeSeen.has(k)) continue;
      perTypeSeen.add(k);
      vwtSlotRefCount.set(k, (vwtSlotRefCount.get(k) || 0) + 1);
    }
  }
  const VWT_ENUM_SLOTS = [
    'getEnumTagSinglePayload',
    'storeEnumTagSinglePayload',
    'getEnumTag',
    'destructiveProjectEnumData',
    'destructiveInjectEnumTag',
  ];
  const VWT_VALUE_SLOTS = [
    'initializeBufferWithCopyOfBuffer',
    'destroy',
    'initializeWithCopy',
    'assignWithCopy',
    'initializeWithTake',
    'assignWithTake',
  ];
  for (const t of types) {
    const q = qualName(t);
    const vwt = t?.valueWitnessTable;
    if (!q || !vwt?.slots) continue;
    const slots = vwt.slots;
    for (const slotName of VWT_ENUM_SLOTS) {
      const va = slots[slotName];
      if (va != null && vwtSlotRefCount.get(BigInt(va).toString()) === 1) {
        emit(va, `${slotName} value witness for ${q}`);
      }
    }
    if (!vwt.isNonPOD) {
      if (slots.destroy != null && arm64 && read) {
        let dBytes = null;
        try { dBytes = await read(BigInt(slots.destroy), 4, true); } catch { dBytes = null; }
        if (dBytes instanceof Uint8Array && dBytes.length >= 4) {
          const w = (dBytes[0] | (dBytes[1] << 8) | (dBytes[2] << 16) | (dBytes[3] << 24)) >>> 0;
          if (isRetInstructionWord(w)) {
            emit(slots.destroy, '__swift_noop_void_return');
          }
        }
      }
      const copyKeys = ['initializeBufferWithCopyOfBuffer', 'initializeWithCopy', 'assignWithCopy', 'initializeWithTake', 'assignWithTake'];
      const copyVas = copyKeys.map((k) => slots[k]).filter((v) => v != null).map((v) => BigInt(v));
      if (copyVas.length === copyKeys.length && copyVas.every((v) => v === copyVas[0])) {
        const sz = vwt.size;
        const al = vwt.align;
        if (Number.isInteger(sz) && sz > 0 && Number.isInteger(al) && al > 0 && (al & (al - 1)) === 0) {
          emit(copyVas[0], `__swift_memcpy${sz}_${al}`);
        }
      }
    } else {
      for (const slotName of VWT_VALUE_SLOTS) {
        const va = slots[slotName];
        if (va != null && vwtSlotRefCount.get(BigInt(va).toString()) === 1) {
          emit(va, `${slotName} value witness for ${q}`);
        }
      }
    }
  }

  // Step 2: Class vtable methods (WASM batch label resolver)
  for (const t of types) {
    const q = qualName(t);
    if (!q) continue;
    const vtable = Array.isArray(t.vtable) ? t.vtable : (Array.isArray(t.methods) ? t.methods : []);
    if (vtable.length === 0) continue;

    const resolved = await swiftResolveVtableLabelsBatch(vtable);
    if (!resolved) continue; // fail-closed

    for (let i = 0; i < vtable.length && i < resolved.length; i++) {
      const entry = vtable[i];
      const info = resolved[i];
      if (!entry || entry.impl == null) continue;
      const implVa = BigInt(entry.impl);
      const kind = info.labelKind;

      if (kind === 1) {
        // Init (non-synthetic confirmed symbol; omit synthetic _N ordinals unless includeSyntheticSlotNames)
        const suffix = (includeSyntheticSlotNames && info.initOrdinal > 0)
          ? `__allocating_init_${info.initOrdinal}`
          : '__allocating_init';
        const label = suffix;
        emit(implVa, `${q}.${label}`);
        if (entry.address != null) {
          vtableLabelByMethodAddr.set(BigInt(entry.address).toString(), label);
        }
        if (arm64 && read) {
          const initName = (includeSyntheticSlotNames && info.initOrdinal > 0)
            ? `${q}.init_${info.initOrdinal}`
            : `${q}.init`;
          unwrapJobs.push({
            va: implVa,
            mode: SWIFT_THUNK_MODE_INIT,
            name: initName,
          });
        }
      } else {
        const synLabel = formatSyntheticVtableLabel(entry, info);
        if (entry.address != null) {
          vtableLabelByMethodAddr.set(BigInt(entry.address).toString(), synLabel);
        }
        if (includeSyntheticSlotNames) {
          emit(implVa, `${q}.${synLabel}`);
        }
      }
    }
  }

  // Step 3: Class override methods
  for (const t of types) {
    const q = qualName(t);
    if (!q || !Array.isArray(t.overrides) || t.overrides.length === 0) continue;
    for (const ov of t.overrides) {
      if (!ov || ov.impl == null) continue;
      const baseClass = ov.baseClassAddress != null
        ? typesByAddr.get(BigInt(ov.baseClassAddress).toString())
        : null;
      const baseMethodLabel = ov.baseMethodAddress != null
        ? vtableLabelByMethodAddr.get(BigInt(ov.baseMethodAddress).toString())
        : null;

      if (baseMethodLabel && baseMethodLabel.startsWith('__allocating_init')) {
        emit(ov.impl, `${q}.${baseMethodLabel}`);
      } else if (includeSyntheticSlotNames) {
        if (baseMethodLabel) {
          emit(ov.impl, `${q}.${baseMethodLabel}`);
        } else if (ov.baseMethodSlot != null && baseClass) {
          const baseName = baseClass.name || ov.baseClassName;
          if (baseName) {
            emit(ov.impl, `${q}.override_${baseName}_${ov.baseMethodSlot}`);
          }
        }
      }
    }
  }

  // Step 4 (reordered before Step 5): Protocol default implementations & witness table instantiators
  for (const p of protocols) {
    const pq = qualName(p);
    if (!pq || !Array.isArray(p.requirements)) continue;
    for (const req of p.requirements) {
      if (req?.defaultImplementation != null) {
        const kindLabel = protoReqKindLabel(req.kind);
        if (includeSyntheticSlotNames) {
          emit(req.defaultImplementation, `${pq}.default_${kindLabel}_${req.index ?? 0}`);
        }
      }
    }
  }
  for (const c of conformances) {
    const proto = c.protocol != null ? protosByAddr.get(BigInt(c.protocol).toString()) : null;
    const type = c.typeRef != null ? typesByAddr.get(BigInt(c.typeRef).toString()) : null;
    const pq = qualName(proto);
    const tq = qualName(type);
    const inst = c.genericWitnessInstantiator ?? c.instantiator ?? null;
    if (inst != null && pq && tq) {
      const pShortInst = (proto?.name || String(pq).split('.').pop());
      emit(inst, `protocol witness table instantiator for ${tq}.${pShortInst}`);
    }
  }

  // Step 5: Protocol witness entries & resilient witness entries (synthetic slot names gated; exact stdlib protocols allowed)
  const witnessUnwrapCandidates = []; // { thunkVa, targetName, thunkName }
  for (const wt of witnessTables) {
    const type = wt.typeAddress != null ? typesByAddr.get(BigInt(wt.typeAddress).toString()) : null;
    const proto = wt.protocolAddress != null ? protosByAddr.get(BigInt(wt.protocolAddress).toString()) : null;
    const tq = qualName(type) || wt.typeName;
    const pq = qualName(proto) || wt.protocolName;
    const pShort = proto?.name || (wt.protocolName ? String(wt.protocolName).split('.').pop() : null);
    if (!tq || !pShort || !Array.isArray(wt.entries)) continue;
    const reqs = Array.isArray(proto?.requirements) ? proto.requirements : [];
    const stdlibNames = pq ? KNOWN_STDLIB_PROTO_REQS.get(`${pq}:${wt.entries.length}`) : null;
    if (!includeSyntheticSlotNames && !stdlibNames) continue;

    for (let i = 0; i < wt.entries.length; i++) {
      const e = wt.entries[i];
      const impl = e?.impl ?? e?.target ?? null;
      if (impl == null) continue;
      const thunkVa = BigInt(impl);
      if (stdlibNames && stdlibNames[i]) {
        const exactName = `protocol witness for ${pq}.${stdlibNames[i]} in conformance ${tq} : ${pq}`;
        if (arm64 && read) {
          witnessUnwrapCandidates.push({ thunkVa, targetName: `${tq}.${stdlibNames[i]}`, thunkName: exactName });
        } else {
          emit(thunkVa, exactName);
        }
        continue;
      }
      if (!includeSyntheticSlotNames) continue;
      const req = reqs[i];
      const kindLabel = protoReqKindLabel(req?.kind);
      const baseName = `${tq}.${pShort}_${kindLabel}_${i}`;
      if (arm64 && read) {
        witnessUnwrapCandidates.push({ thunkVa, targetName: baseName, thunkName: `${baseName}_thunk` });
      } else {
        emit(thunkVa, baseName);
      }
    }
  }
  if (includeSyntheticSlotNames) {

    for (const c of conformances) {
      if (!Array.isArray(c.resilientWitnessEntries) || c.resilientWitnessEntries.length === 0) continue;
      const type = c.typeRef != null ? typesByAddr.get(BigInt(c.typeRef).toString()) : null;
      const proto = c.protocol != null ? protosByAddr.get(BigInt(c.protocol).toString()) : null;
      const tq = qualName(type);
      const pShort = proto?.name;
      if (!tq || !pShort) continue;
      for (const rw of c.resilientWitnessEntries) {
        if (!rw || rw.impl == null) continue;
        const slot = rw.requirementSlot ?? 0;
        const kindLabel = protoReqKindLabel(rw.requirementKind);
        const baseName = `${tq}.${pShort}_${kindLabel}_${slot}`;
        const thunkVa = BigInt(rw.impl);
        if (arm64 && read) {
          witnessUnwrapCandidates.push({ thunkVa, targetName: baseName, thunkName: `${baseName}_thunk` });
        } else {
          emit(thunkVa, baseName);
        }
      }
    }
  }

  // Batched WASM ARM64 thunk/wrapper unwrapping with unique VA deduplication
  if (arm64 && read && (unwrapJobs.length > 0 || witnessUnwrapCandidates.length > 0)) {
    const uniqueKeyToReq = new Map(); // `${va}:${mode}` -> { va, mode, idx }
    const orderedReqs = [];
    for (const j of unwrapJobs) {
      const k = `${j.va}:${j.mode}`;
      if (!uniqueKeyToReq.has(k)) {
        uniqueKeyToReq.set(k, orderedReqs.length);
        orderedReqs.push({ va: j.va, mode: j.mode });
      }
    }
    for (const w of witnessUnwrapCandidates) {
      const k = `${w.thunkVa}:${SWIFT_THUNK_MODE_WITNESS}`;
      if (!uniqueKeyToReq.has(k)) {
        uniqueKeyToReq.set(k, orderedReqs.length);
        orderedReqs.push({ va: w.thunkVa, mode: SWIFT_THUNK_MODE_WITNESS });
      }
    }

    const codeChunks = new Array(orderedReqs.length);
    const wasmReqs = new Array(orderedReqs.length);
    let totalBytes = 0;
    for (let i = 0; i < orderedReqs.length; i++) {
      let bytes = null;
      try {
        bytes = await read(orderedReqs[i].va, THUNK_READ_BYTES, true);
      } catch {
        bytes = null;
      }
      const len = bytes instanceof Uint8Array ? Math.min(bytes.length, THUNK_READ_BYTES) : 0;
      codeChunks[i] = len > 0 ? bytes.subarray(0, len) : null;
      wasmReqs[i] = {
        thunkVa: orderedReqs[i].va,
        codeOff: totalBytes,
        codeLen: len,
        mode: orderedReqs[i].mode,
      };
      totalBytes += len;
    }

    const codeBuf = new Uint8Array(Math.max(4, totalBytes));
    let pos = 0;
    for (let i = 0; i < codeChunks.length; i++) {
      if (codeChunks[i]) {
        codeBuf.set(codeChunks[i], pos);
        pos += codeChunks[i].length;
      }
    }

    let archFlags = 0;
    if (isArm64_32Arch(arch)) archFlags |= SWIFT_ARCH_FLAG_ARM64_32;
    if (opts.allowUnverifiedStub === true) archFlags |= SWIFT_ARCH_FLAG_ALLOW_UNVERIFIED_STUB;

    const results = await swiftUnwrapArm64ThunkBatch(codeBuf, wasmReqs, stubRanges, archFlags);
    if (Array.isArray(results) && results.length === orderedReqs.length) {
      // Apply wrapper unwraps (__deallocating_deinit -> deinit, __allocating_init -> init)
      const wrapperTargetCounts = new Map();
      for (const j of unwrapJobs) {
        const r = results[uniqueKeyToReq.get(`${j.va}:${j.mode}`)];
        if (r?.valid && r.targetVa != null) {
          const tk = r.targetVa.toString();
          wrapperTargetCounts.set(tk, (wrapperTargetCounts.get(tk) || 0) + 1);
        }
      }
      for (const j of unwrapJobs) {
        const r = results[uniqueKeyToReq.get(`${j.va}:${j.mode}`)];
        if (r?.valid && r.targetVa != null) {
          const tk = r.targetVa.toString();
          if (wrapperTargetCounts.get(tk) === 1) {
            emit(r.targetVa, j.name);
          }
        }
      }

      // Apply witness thunk unwraps with shared-target conflict exclusion
      if (witnessUnwrapCandidates.length > 0) {
        const targetCounts = new Map();
        for (const w of witnessUnwrapCandidates) {
          const r = results[uniqueKeyToReq.get(`${w.thunkVa}:${SWIFT_THUNK_MODE_WITNESS}`)];
          if (r?.valid && r.targetVa != null) {
            const tk = r.targetVa.toString();
            targetCounts.set(tk, (targetCounts.get(tk) || 0) + 1);
          }
        }
        for (const w of witnessUnwrapCandidates) {
          const r = results[uniqueKeyToReq.get(`${w.thunkVa}:${SWIFT_THUNK_MODE_WITNESS}`)];
          if (r?.valid && r.targetVa != null) {
            const tk = r.targetVa.toString();
            emit(w.thunkVa, w.thunkName);
            if (targetCounts.get(tk) === 1) {
              emit(r.targetVa, w.targetName);
            }
          } else {
            emit(w.thunkVa, w.targetName);
          }
        }
      }
    } else if (witnessUnwrapCandidates.length > 0) {
      for (const w of witnessUnwrapCandidates) {
        emit(w.thunkVa, w.targetName);
      }
    }
  }

  return out;
}
