// Cross-function global variable / data-section typed address map (§2.1).
// Supports exact lookup, range containment, shifted-pointer queries, array-stride queries,
// Data-Xref tracking (ADRP+ADD / ADRP+LDR), and monotonic confidence protection.
// Pure architecture-neutral core (INV-005).

import {
  TYPE_CONFIDENCE,
  AUTHORITY_LEVEL,
  canPromoteType,
  normalizeConfidence,
} from './safe-type-promote.js';

function toBigIntVa(va) {
  if (typeof va === 'bigint') return va;
  if (typeof va === 'number') return BigInt(Math.trunc(va));
  if (typeof va === 'string') {
    const trimmed = va.trim();
    return BigInt(trimmed);
  }
  throw new TypeError(`Invalid virtual address: ${va}`);
}

function vaKeyHex(vaBig) {
  return `0x${vaBig.toString(16)}`;
}

// Shift metadata and member offsets are exposed as Numbers. Never use a
// rounded displacement to select a different containing record.
function normalizedShift(value) {
  const delta = Math.trunc(Number(value));
  return Number.isSafeInteger(delta) ? delta : null;
}

function storedShift(value) {
  // Preserve finite legacy Numbers without using unsafe integers for lookups.
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  return normalizedShift(value) ?? 0;
}

export class GlobalTypeMap {
  constructor() {
    /** @type {Map<bigint, any>} */
    this.entries = new Map();
    /** @type {bigint[]} sorted ascending start VAs */
    this._sortedVas = [];
    /** @type {bigint[]} prefix max of (va + byteSize) for nested range lookup */
    this._prefixMaxEnd = [];
    this._sortedDirty = false;
  }

  clear() {
    this.entries.clear();
    this._sortedVas.length = 0;
    this._prefixMaxEnd.length = 0;
    this._sortedDirty = false;
  }

  _ensureSorted() {
    if (!this._sortedDirty) return;
    this._sortedVas = [...this.entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    this._prefixMaxEnd = new Array(this._sortedVas.length);
    let maxEnd = -1n;
    for (let i = 0; i < this._sortedVas.length; i += 1) {
      const va = this._sortedVas[i];
      const entry = this.entries.get(va);
      const end = va + BigInt(Math.max(0, Math.trunc(Number(entry?.byteSize || 0))));
      if (end > maxEnd) maxEnd = end;
      this._prefixMaxEnd[i] = maxEnd;
    }
    this._sortedDirty = false;
  }

  /** @param {any} va @param {any} [spec] @param {any} [options] */
  set(va, spec = {}, options = {}) {
    const vaBig = toBigIntVa(va);
    const existing = this.entries.get(vaBig);
    const curConf = existing ? normalizeConfidence(existing.confidence) : TYPE_CONFIDENCE.UNKNOWN;
    const incConf = normalizeConfidence(spec.confidence ?? TYPE_CONFIDENCE.HEURISTIC);

    if (existing && !canPromoteType(curConf, incConf, options)) {
      return {
        ok: false,
        reason: curConf === TYPE_CONFIDENCE.USER_PINNED ? 'user_pinned_protected' : 'lower_confidence',
        entry: existing,
      };
    }

    const rawArrayLen = Number(spec.arrayLen ?? existing?.arrayLen ?? 0);
    const arrayLen = Number.isFinite(rawArrayLen) && rawArrayLen > 0 ? Math.trunc(rawArrayLen) : 0;
    // Resizing an existing array changes its extent, not its element stride.
    const priorStride = existing?.arrayLen > 0 && arrayLen > 0 ? existing.elementStride : undefined;
    const rawStride = Number(
      spec.elementStride ?? spec.stride ?? priorStride ?? spec.byteSize ?? existing?.elementStride ?? 8
    );
    const elementStride = Number.isFinite(rawStride) && rawStride >= 1 ? Math.trunc(rawStride) : 1;
    // Keep explicit padding on metadata-only edits; recompute when the layout changes.
    const sameLayout = existing && existing.arrayLen === arrayLen && existing.elementStride === elementStride;
    const rawByteSize = Number(spec.byteSize ?? (sameLayout ? existing.byteSize : undefined));
    const byteSize =
      Number.isFinite(rawByteSize) && rawByteSize >= 1
        ? Math.trunc(rawByteSize)
        : arrayLen > 0
          ? arrayLen * elementStride
          : elementStride;

    // #9993 batches 4/6/8: large valid dimensions must not wrap at 32 bits,
    // but unsafe Number products cannot describe an exact address interval.
    // Regression: v6-track07 exercises overflow and >2^31-byte ranges.
    if (![arrayLen, elementStride, byteSize].every(Number.isSafeInteger)) {
      return { ok: false, reason: 'invalid_size', entry: existing ?? null };
    }

    const entry = {
      va: vaBig,
      vaHex: vaKeyHex(vaBig),
      hexTypeId: spec.hexTypeId ?? existing?.hexTypeId ?? 0,
      typeName: spec.typeName ?? existing?.typeName ?? 'uint64_t',
      name: spec.name ?? existing?.name ?? `g_${vaBig.toString(16)}`,
      byteSize,
      arrayLen,
      elementStride,
      authority:
        incConf === TYPE_CONFIDENCE.USER_PINNED
          ? AUTHORITY_LEVEL.USER_MANUAL
          : spec.authority ?? existing?.authority ?? AUTHORITY_LEVEL.AUTO_TYPE,
      confidence: incConf,
      structSeedId: spec.structSeedId ?? existing?.structSeedId ?? null,
      shiftDelta: storedShift(spec.shiftDelta ?? existing?.shiftDelta ?? 0),
      xrefs: existing?.xrefs ? new Map(existing.xrefs) : new Map(),
    };

    if (!existing || existing.byteSize !== entry.byteSize) this._sortedDirty = true;
    this.entries.set(vaBig, entry);
    return { ok: true, entry };
  }

  get(va) {
    return this.entries.get(toBigIntVa(va)) || null;
  }

  delete(va) {
    const vaBig = toBigIntVa(va);
    const existed = this.entries.delete(vaBig);
    if (existed) this._sortedDirty = true;
    return existed;
  }

  addXref(va, funcId, accessKind = 'adrp_add') {
    const vaBig = toBigIntVa(va);
    let entry = this.entries.get(vaBig);
    if (!entry) {
      const containing = this.queryAddress(vaBig);
      if (containing) {
        entry = containing.entry;
      } else {
        this.set(vaBig, { confidence: TYPE_CONFIDENCE.UNKNOWN });
        entry = this.entries.get(vaBig);
      }
    }
    entry.xrefs.set(funcId, accessKind);
    return entry;
  }

  getXrefs(va) {
    const entry = this.get(va);
    if (!entry) return [];
    return [...entry.xrefs.entries()].map(([funcId, accessKind]) => ({ funcId, accessKind }));
  }

  /**
   * Binary-search containing global entry for any address inside [entry.va, entry.va + entry.byteSize).
   * Resolves array element index and inner offset when `arrayLen > 0`.
   * @param {any} va
   */
  queryAddress(va) {
    this._ensureSorted();
    const target = toBigIntVa(va);
    const vas = this._sortedVas;
    if (vas.length === 0) return null;

    let lo = 0;
    let hi = vas.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (vas[mid] <= target) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best < 0) return null;

    let matchedEntry = null;
    let matchedBaseVa = null;
    let matchedOffset = -1;
    for (let idx = best; idx >= 0; idx -= 1) {
      if (this._prefixMaxEnd[idx] <= target) break;
      const candBase = vas[idx];
      const candEntry = this.entries.get(candBase);
      const candOffset = target - candBase;
      if (candOffset >= 0n && candOffset < BigInt(candEntry.byteSize)) {
        matchedEntry = candEntry;
        matchedBaseVa = candBase;
        // The admitted byteSize is a safe integer, so this conversion is exact.
        matchedOffset = Number(candOffset);
        break;
      }
    }
    if (!matchedEntry) return null;
    const baseVa = matchedBaseVa;
    const entry = matchedEntry;
    const offset = matchedOffset;

    const hasArray = entry.arrayLen > 0 && entry.elementStride > 0;
    const rawIdx = hasArray ? Math.floor(offset / entry.elementStride) : null;
    const isArray = hasArray && rawIdx < entry.arrayLen;
    const arrayIndex = isArray ? rawIdx : null;
    const elementOffset = isArray ? offset % entry.elementStride : offset;

    return {
      entry,
      baseVa,
      queryVa: target,
      offset,
      isArray,
      arrayIndex,
      elementOffset,
    };
  }

  /**
   * Resolve a shifted pointer query (`__shifted(T, delta)`): subtracts delta to locate
   * the containing parent global object and reports parent base + field offset.
   */
  queryShifted(ptrVa, shiftDelta) {
    let ptrBig;
    try { ptrBig = toBigIntVa(ptrVa); } catch { return null; }
    const delta = normalizedShift(shiftDelta ?? 0);
    if (delta === null) return null;
    const adjustedVa = ptrBig - BigInt(delta);
    if (adjustedVa < 0n) return null;
    const hit = this.queryAddress(adjustedVa);
    if (!hit) return null;
    const memberOffset = Number(ptrBig - hit.baseVa);
    if (!Number.isSafeInteger(memberOffset)) return null;
    return {
      ...hit,
      ptrVa: ptrBig,
      shiftDelta: delta,
      adjustedVa,
      memberOffset,
    };
  }

  /**
   * Resolve an array element address and metadata given base VA + element index.
   */
  queryArrayElement(baseVa, index) {
    const entry = this.get(baseVa);
    if (!entry || entry.arrayLen <= 0) return null;
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= entry.arrayLen) return null;
    const offset = BigInt(idx) * BigInt(entry.elementStride);
    if (offset >= BigInt(entry.byteSize)) return null;
    const elemVa = entry.va + offset;
    return {
      entry,
      baseVa: entry.va,
      elementVa: elemVa,
      elementVaHex: vaKeyHex(elemVa),
      index: idx,
      stride: entry.elementStride,
    };
  }

  /**
   * Persist into `notes.types["data:<va>"]` format (§2.1).
   */
  toNotesTypes() {
    this._ensureSorted();
    const out = {};
    for (const va of this._sortedVas) {
      const e = this.entries.get(va);
      out[`data:${e.vaHex}`] = {
        hexTypeId: e.hexTypeId,
        typeName: e.typeName,
        name: e.name,
        byteSize: e.byteSize,
        arrayLen: e.arrayLen,
        elementStride: e.elementStride,
        authority: e.authority,
        confidence: e.confidence,
        structSeedId: e.structSeedId,
        shiftDelta: e.shiftDelta ?? 0,
      };
    }
    return out;
  }

  static fromNotesTypes(notesTypes) {
    const map = new GlobalTypeMap();
    if (!notesTypes || typeof notesTypes !== 'object') return map;
    for (const [k, v] of Object.entries(notesTypes)) {
      if (!k.startsWith('data:')) continue;
      if (!v || typeof v !== 'object') continue;
      const vaStr = k.slice('data:'.length);
      const trimmedVa = vaStr.trim();
      if (!/^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(trimmedVa)) continue;
      map.set(trimmedVa, v);
    }
    return map;
  }

  get size() {
    return this.entries.size;
  }
}
