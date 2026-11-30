/* General Swift 5 ABI metadata symbol-name resolver.
 * Produces Swift dot-notation names (Module.Type.member) from parsed Swift 5
 * nominal descriptors, vtables, override tables, and protocol witness tables.
 */

const METHOD_KIND_LABELS = Object.freeze({
  0: 'method',
  1: 'init',
  2: 'getter',
  3: 'setter',
  4: 'modify',
  5: 'read',
});

const PROTOCOL_REQ_KIND_LABELS = Object.freeze({
  1: 'method',
  2: 'init',
  3: 'getter',
  4: 'setter',
  5: 'read',
  6: 'modify',
  7: 'associatedType',
  8: 'associatedConformance',
});

const DEFAULT_MAX_SYMBOLS = 50_000;
const MAX_THUNK_INSNS = 8;

function u32le(buf, off) {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function signExtend26(insn) {
  let imm = insn & 0x03ffffff;
  if (imm & 0x02000000) imm -= 0x04000000;
  return BigInt(imm);
}

function normalizeExecRanges(opts) {
  const raw = Array.isArray(opts?.execRanges)
    ? opts.execRanges
    : (Array.isArray(opts?.regions) ? opts.regions : null);
  if (!raw) return null;
  const out = [];
  for (const r of raw) {
    if (!r) continue;
    if (r.exec === false) continue;
    if (opts?.regions && !opts?.execRanges && r.exec !== true) continue;
    const start = r.start != null ? BigInt(r.start) : (r.vmAddr != null ? BigInt(r.vmAddr) : null);
    if (start == null) continue;
    const end = r.end != null ? BigInt(r.end) : (r.size != null ? start + BigInt(r.size) : null);
    if (end == null || end <= start) continue;
    out.push({ start, end });
  }
  return out;
}

function isExecutableVa(va, execRanges) {
  if (va == null) return false;
  let addr;
  try { addr = BigInt(va); } catch { return false; }
  if (addr <= 0n || (addr & 3n) !== 0n) return false;
  if (execRanges == null) return true;
  if (execRanges.length === 0) return false;
  for (let i = 0; i < execRanges.length; i++) {
    const r = execRanges[i];
    if (addr >= r.start && addr < r.end) return true;
  }
  return false;
}

function qualifiedNameOf(item) {
  if (!item) return null;
  if (item.qualifiedName) return item.qualifiedName;
  if (item.fullName) return item.fullName;
  if (item.moduleName && item.name) return `${item.moduleName}.${item.name}`;
  return item.name || null;
}

function shortNameOf(name) {
  if (!name) return 'Unknown';
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function formatVTableMethodLabel(method, seenInitCount) {
  const flags = Number(method?.flags ?? 0);
  const kind = flags & 0x0f;
  const isInstance = !!(flags & 0x10);
  const isAsync = !!(flags & 0x40);
  const idx = Number.isInteger(method?.index) ? method.index : 0;
  const asyncSuffix = isAsync ? '_async' : '';

  if (kind === 1) {
    const suffix = seenInitCount > 0 ? `_${idx}` : '';
    return `__allocating_init${suffix}${asyncSuffix}`;
  }
  const kindLabel = METHOD_KIND_LABELS[kind] || 'method';
  const staticPrefix = !isInstance ? 'static_' : '';
  return `${staticPrefix}${kindLabel}_${idx}${asyncSuffix}`;
}

function isBranchOrControlInsn(insn) {
  // B.cond: 0101 0100 ...
  if (((insn & 0xff000010) >>> 0) === 0x54000000) return true;
  // CBZ / CBNZ: x011 010x ...
  if (((insn & 0x7e000000) >>> 0) === 0x34000000) return true;
  // TBZ / TBNZ: x011 011x ...
  if (((insn & 0x7e000000) >>> 0) === 0x36000000) return true;
  // BR / BLR / BRAA / BRAB / BLRAA / BLRAB
  if (((insn & 0xfe1f0000) >>> 0) === 0xd61f0000) return true;
  return false;
}

function isRetInsn(insn) {
  return insn === 0xd65f03c0 || insn === 0xd65f0bff || insn === 0xd65f0fff;
}

async function unwrapArm64ThunkTarget(read, thunkVa, execRanges) {
  if (typeof read !== 'function' || !isExecutableVa(thunkVa, execRanges)) return null;
  let bytes;
  try {
    bytes = await read(thunkVa, MAX_THUNK_INSNS * 4);
  } catch {
    return null;
  }
  if (!bytes || bytes.length < 4) return null;
  const insnCount = Math.min(MAX_THUNK_INSNS, Math.floor(bytes.length / 4));
  let blCount = 0;
  let blTarget = null;

  for (let i = 0; i < insnCount; i++) {
    const insn = u32le(bytes, i * 4);
    const pc = thunkVa + BigInt(i * 4);

    // Unconditional direct tail-call branch: B imm26
    if (((insn & 0xfc000000) >>> 0) === 0x14000000) {
      if (blCount > 0) return null;
      const target = pc + signExtend26(insn) * 4n;
      return (target !== thunkVa && isExecutableVa(target, execRanges)) ? target : null;
    }

    // Direct call: BL imm26
    if (((insn & 0xfc000000) >>> 0) === 0x94000000) {
      blCount++;
      if (blCount > 1) return null;
      blTarget = pc + signExtend26(insn) * 4n;
      continue;
    }

    // Return after single BL
    if (isRetInsn(insn)) {
      if (blCount === 1 && blTarget != null && blTarget !== thunkVa && isExecutableVa(blTarget, execRanges)) {
        return blTarget;
      }
      return null;
    }

    // Any other control-flow transfer disqualifies one-hop thunk unwrap
    if (isBranchOrControlInsn(insn)) return null;
  }
  return null;
}

/**
 * Extract Swift dot-notation symbol names from a parsed Swift 5 metadata model.
 *
 * @param {object} model Output from `buildSwiftMetadataModel`
 * @param {object} [opts]
 * @param {Array}  [opts.execRanges] Executable ranges ({ start, end } or { vmAddr, size, exec })
 * @param {Array}  [opts.regions]    Alternative region list (only `exec === true` ranges are used)
 * @param {Function} [opts.read]     Optional async `(addr, len) => Uint8Array|null` for 1-hop arm64 thunk unwrap
 * @param {number} [opts.maxSymbols] Optional cap on emitted symbol count
 * @returns {Promise<Array<{ addr: bigint, name: string, source: string }>>}
 */
export async function extractSwiftSymbolNames(model, opts = {}) {
  if (!model || typeof model !== 'object') return [];
  const execRanges = normalizeExecRanges(opts);
  const read = typeof opts.read === 'function' ? opts.read : null;
  const maxSymbols = (typeof opts.maxSymbols === 'number' && Number.isFinite(opts.maxSymbols) && opts.maxSymbols > 0)
    ? Math.floor(opts.maxSymbols)
    : DEFAULT_MAX_SYMBOLS;

  const byAddr = new Map();
  const emit = (va, name, source) => {
    if (!name || byAddr.size >= maxSymbols) return false;
    if (!isExecutableVa(va, execRanges)) return false;
    const addr = BigInt(va);
    const key = addr.toString();
    if (byAddr.has(key)) return false;
    byAddr.set(key, { addr, name, source });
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

  // Track vtable method labels by descriptor address so subclass overrides can reuse them.
  const methodLabelByAddr = new Map();

  // Helper: find internal direct BL/B callee inside a short Swift allocating/deallocating wrapper
  const findWrapperCallee = async (wrapperVa, maxInsns = 12, pickLast = false) => {
    if (!read || wrapperVa == null || !isExecutableVa(wrapperVa, execRanges)) return null;
    const base = BigInt(wrapperVa);
    let buf;
    try { buf = await read(base, maxInsns * 4); } catch { return null; }
    if (!buf || buf.length < 4) return null;
    const n = Math.min(maxInsns, buf.length >>> 2);
    let picked = null;
    for (let i = 0; i < n; i++) {
      const insn = u32le(buf, i * 4);
      const pc = base + BigInt(i * 4);
      const op = (insn & 0xfc000000) >>> 0;
      if (op === 0x94000000 || op === 0x14000000) {
        const target = pc + signExtend26(insn) * 4n;
        if (target !== base && isExecutableVa(target, execRanges)) {
          if (!pickLast) return target;
          picked = target;
        }
      }
      if (isRetInsn(insn)) break;
    }
    return picked;
  };

  // 1. Class deinitializers & ivar destroyers (highest specificity)
  for (const t of types) {
    const qual = qualifiedNameOf(t);
    if (!qual) continue;
    if (t.destroy != null) {
      emit(t.destroy, `${qual}.__deallocating_deinit`, 'swift-destroy');
      const deinitVa = await findWrapperCallee(t.destroy, 10, false);
      if (deinitVa != null) emit(deinitVa, `${qual}.deinit`, 'swift-deinit');
    }
    if (t.ivarDestroyer != null) emit(t.ivarDestroyer, `${qual}.__ivar_destroyer`, 'swift-ivar-destroyer');
  }

  // 2. Class vtable methods (correlate getter/setter/modify triplets with __swift5_fieldmd stored properties)
  for (const t of types) {
    const qual = qualifiedNameOf(t);
    if (!qual) continue;
    const methods = Array.isArray(t.vtable) && t.vtable.length ? t.vtable : (Array.isArray(t.methods) ? t.methods : []);
    const fields = Array.isArray(t.fields) ? t.fields.filter((f) => f && f.name) : [];
    let fieldCursor = 0;
    let activeField = null;
    let initCount = 0;
    for (const m of methods) {
      if (!m) continue;
      const kind = Number(m.flags ?? 0) & 0x0f;
      const isInit = (kind === 1);
      let label = formatVTableMethodLabel(m, initCount);
      if (kind === 2 && fieldCursor < fields.length) {
        activeField = fields[fieldCursor++].name;
        label = `${activeField}.getter`;
      } else if (kind === 3 && activeField) {
        label = `${activeField}.setter`;
      } else if (kind === 4 && activeField) {
        label = `${activeField}.modify`;
      } else if (kind === 5 && activeField) {
        label = `${activeField}.read`;
      } else {
        activeField = null;
      }
      if (isInit) initCount++;
      if (m.address != null) methodLabelByAddr.set(BigInt(m.address).toString(), label);
      if (m.impl != null) {
        emit(m.impl, `${qual}.${label}`, 'swift-vtable');
        if (isInit) {
          const initVa = await findWrapperCallee(m.impl, 16, true);
          if (initVa != null) emit(initVa, `${qual}.init`, 'swift-init');
        }
      }
    }
  }

  // 3. Class override table methods
  for (const t of types) {
    const qual = qualifiedNameOf(t);
    if (!qual || !Array.isArray(t.overrides) || !t.overrides.length) continue;
    for (const ov of t.overrides) {
      if (!ov || ov.impl == null) continue;
      const baseMethodLabel = ov.baseMethodAddress != null
        ? methodLabelByAddr.get(BigInt(ov.baseMethodAddress).toString()) || null
        : null;
      const baseShort = shortNameOf(ov.baseClassName);
      const slot = ov.baseMethodSlot != null ? ov.baseMethodSlot : ov.index;
      const name = baseMethodLabel
        ? `${qual}.${baseMethodLabel}`
        : `${qual}.override_${baseShort}_${slot}`;
      emit(ov.impl, name, 'swift-override');
    }
  }

  // 4. Nominal metadata accessors & completion functions
  for (const t of types) {
    const qual = qualifiedNameOf(t);
    if (!qual) continue;
    if (t.metadataAccessor != null) {
      emit(t.metadataAccessor, `type metadata accessor for ${qual}`, 'swift-metadata-accessor');
    }
    if (t.completionFunction != null) {
      emit(t.completionFunction, `type metadata completion function for ${qual}`, 'swift-metadata-completion');
    }
  }

  // 5. Protocol witness tables + resilient witnesses (with 1-hop arm64 thunk unwrap)
  const witnessCandidates = [];

  for (const w of witnessTables) {
    if (!w || !Array.isArray(w.entries) || !w.entries.length) continue;
    const type = w.typeAddress != null ? typesByAddr.get(BigInt(w.typeAddress).toString()) : null;
    const proto = w.protocolAddress != null ? protosByAddr.get(BigInt(w.protocolAddress).toString()) : null;
    const typeQual = qualifiedNameOf(type) || w.typeName;
    const protoShort = shortNameOf(qualifiedNameOf(proto) || w.protocolName);
    if (!typeQual) continue;
    const reqs = Array.isArray(proto?.requirements) ? proto.requirements : [];
    for (const entry of w.entries) {
      if (!entry || entry.target == null) continue;
      const slot = Number.isInteger(entry.index) ? entry.index : 0;
      const req = reqs[slot] || null;
      const kindLabel = PROTOCOL_REQ_KIND_LABELS[req?.kind] || 'method';
      witnessCandidates.push({
        va: BigInt(entry.target),
        typeQual,
        protoShort,
        kindLabel,
        slot,
      });
    }
  }

  for (const c of conformances) {
    if (!c) continue;
    const type = c.typeReferenceKind <= 1 && c.typeRef != null
      ? typesByAddr.get(BigInt(c.typeRef).toString())
      : null;
    const proto = c.protocol != null ? protosByAddr.get(BigInt(c.protocol).toString()) : null;
    const typeQual = qualifiedNameOf(type) || c.objcClassName || null;
    const protoShort = shortNameOf(qualifiedNameOf(proto));
    if (!typeQual) continue;

    if (c.genericWitnessInstantiator != null) {
      emit(
        c.genericWitnessInstantiator,
        `protocol witness table instantiator for ${typeQual}.${protoShort}`,
        'swift-witness-instantiator',
      );
    }

    if (Array.isArray(c.resilientWitnessEntries) && c.resilientWitnessEntries.length) {
      for (const rw of c.resilientWitnessEntries) {
        if (!rw || rw.impl == null) continue;
        const slot = rw.requirementSlot != null ? rw.requirementSlot : rw.index;
        const kindLabel = PROTOCOL_REQ_KIND_LABELS[rw.requirementKind] || 'method';
        witnessCandidates.push({
          va: BigInt(rw.impl),
          typeQual,
          protoShort,
          kindLabel,
          slot,
        });
      }
    }
  }

  // First pass on witnesses: unwrap 1-hop thunks to name underlying implementations
  const unwrappedThunks = new Map();
  for (const wc of witnessCandidates) {
    if (byAddr.size >= maxSymbols) break;
    if (!isExecutableVa(wc.va, execRanges)) continue;
    const target = await unwrapArm64ThunkTarget(read, wc.va, execRanges);
    if (target != null) {
      unwrappedThunks.set(wc.va.toString(), target);
      emit(target, `${wc.typeQual}.${wc.protoShort}_${wc.kindLabel}_${wc.slot}`, 'swift-witness-target');
    }
  }

  // 6. Protocol default implementations
  for (const p of protocols) {
    const protoQual = qualifiedNameOf(p);
    if (!protoQual || !Array.isArray(p.requirements)) continue;
    for (const req of p.requirements) {
      if (!req || req.defaultImplementation == null) continue;
      const kindLabel = PROTOCOL_REQ_KIND_LABELS[req.kind] || 'method';
      emit(
        req.defaultImplementation,
        `${protoQual}.default_${kindLabel}_${req.index}`,
        'swift-protocol-default',
      );
    }
  }

  // 7. Protocol witness thunks (or direct witness implementations when not a thunk)
  for (const wc of witnessCandidates) {
    if (byAddr.size >= maxSymbols) break;
    const unwrapped = unwrappedThunks.has(wc.va.toString());
    const name = unwrapped
      ? `${wc.typeQual}.${wc.protoShort}_${wc.kindLabel}_${wc.slot}_thunk`
      : `${wc.typeQual}.${wc.protoShort}_${wc.kindLabel}_${wc.slot}`;
    emit(wc.va, name, unwrapped ? 'swift-witness-thunk' : 'swift-witness');
  }

  return [...byAddr.values()].sort((a, b) => (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0));
}
