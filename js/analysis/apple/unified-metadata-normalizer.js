/**
 * Unified metadata normalizer for C++ RTTI, Objective-C, Swift 5, and SymbolIndex inputs.
 * Zero-dependency pure JS module producing canonical UnifiedClassRecord[] and
 * Map<bigint, UnifiedMethodRef> with strict BigInt addresses and partial-completeness reporting.
 */

const MAX_NAMESPACE_DEPTH = 32;
const MAX_SYMBOL_SCAN = 200000;
const HEX_VA_RE = /^0[xX][0-9a-fA-F]+$/;
const DEC_VA_RE = /^[0-9]+$/;
const OBJC_METHOD_RE = /^([+-])\[([^\s\]()]+)(?:\([^)]*\))?\s+([^\]]+)\]$/;
const STRIPPED_NAME_RE = /^(?:sub|FUN|func|fn|loc|unk)_[0-9a-fA-F]+$/;
const EMPTY_STRINGS = Object.freeze([]);
const OBJC_NS_PATH = ['ObjC'];

const LANGUAGE_PRIORITY = Object.freeze({
  cpp: 4,
  objc: 3,
  swift: 2,
  symbol: 1,
});

function toBigIntVa(value) {
  if (typeof value === 'bigint') {
    return value >= 0n ? value : null;
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    if (!HEX_VA_RE.test(s) && !DEC_VA_RE.test(s)) return null;
    try {
      const parsed = BigInt(s);
      return parsed >= 0n ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeNonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const len = value.length;
  if (len === 0) return null;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(len - 1);
  if (first > 32 && first < 127 && last > 32 && last < 127) return value;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Split a qualified name by delimiter at template/paren depth 0.
 * Caps output depth to avoid pathological inputs.
 * @param {string} name
 * @param {string} delim
 * @returns {string[]}
 */
function splitTopLevel(name, delim) {
  if (typeof name !== 'string' || !name) return [];
  const parts = [];
  const dlen = delim.length;
  let angleDepth = 0;
  let parenDepth = 0;
  let start = 0;

  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (ch === '<') {
      angleDepth++;
      continue;
    }
    if (ch === '>' && angleDepth > 0) {
      angleDepth--;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (angleDepth === 0 && parenDepth === 0 && name.startsWith(delim, i)) {
      const seg = name.slice(start, i).trim();
      if (seg) parts.push(seg);
      i += dlen - 1;
      start = i + 1;
      if (parts.length >= MAX_NAMESPACE_DEPTH - 1) break;
    }
  }
  const tail = name.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function compareStringsCodepoint(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function compareBigInt(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

/**
 * Check whether source is a non-empty Map with non-negative bigint keys and non-nullish values.
 * @param {unknown} source
 * @returns {source is Map<bigint, unknown>}
 */
function isFastBigIntMap(source) {
  if (!(source instanceof Map) || source.size === 0) return false;
  for (const [k, v] of source.entries()) {
    if (typeof k !== 'bigint' || k < 0n || v == null) return false;
  }
  return true;
}

/**
 * Normalize a Map<bigint|string, T> or plain Record<string, T> into Map<bigint, T>.
 * @param {unknown} source
 * @returns {Map<bigint, unknown>}
 */
function normalizeFnMap(source, allowDirectBigIntMap = false) {
  if (!source || typeof source !== 'object') return new Map();
  if (allowDirectBigIntMap && isFastBigIntMap(source)) return source;
  const out = new Map();
  if (source instanceof Map) {
    for (const [k, v] of source.entries()) {
      const va = toBigIntVa(k);
      if (va != null && v != null) out.set(va, v);
    }
    return out;
  }
  const keys = Object.keys(source);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const va = toBigIntVa(k);
    const v = source[k];
    if (va != null && v != null) out.set(va, v);
  }
  return out;
}

function makeClassId(language, className) {
  return `${language}:${className}`;
}

function addBaseClassNamesToRec(rec, raw) {
  if (typeof raw === 'string') {
    const clean = normalizeNonEmptyString(raw);
    if (clean) {
      if (rec.baseSet === null) rec.baseSet = new Set();
      rec.baseSet.add(clean);
    }
    return;
  }
  if (!Array.isArray(raw) || raw.length === 0) return;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const clean = typeof item === 'string'
      ? normalizeNonEmptyString(item)
      : (item && typeof item === 'object' ? normalizeNonEmptyString(item.className ?? item.name) : null);
    if (clean) {
      if (rec.baseSet === null) rec.baseSet = new Set();
      rec.baseSet.add(clean);
    }
  }
}

function extractUniqueSortedStrings(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return EMPTY_STRINGS;
  const len = arr.length;
  if (len === 1) {
    const s = normalizeNonEmptyString(arr[0]);
    return s ? [s] : EMPTY_STRINGS;
  }
  if (len === 2) {
    const a = normalizeNonEmptyString(arr[0]);
    const b = normalizeNonEmptyString(arr[1]);
    if (!a) return b ? [b] : EMPTY_STRINGS;
    if (!b || a === b) return [a];
    return a < b ? [a, b] : [b, a];
  }
  const set = new Set();
  for (let i = 0; i < len; i++) {
    const s = normalizeNonEmptyString(arr[i]);
    if (s) set.add(s);
  }
  if (set.size === 0) return EMPTY_STRINGS;
  return Array.from(set).sort(compareStringsCodepoint);
}

function mergeNormalizedSharedOwners(existingOwners, incomingOwners) {
  const inLen = incomingOwners.length;
  if (inLen === 0) return existingOwners;
  const exLen = existingOwners.length;
  if (exLen === 0) return incomingOwners;
  if (exLen === 1 && inLen === 1) {
    const a = existingOwners[0];
    const b = incomingOwners[0];
    if (a === b) return existingOwners;
    return a < b ? [a, b] : [b, a];
  }
  const set = new Set(existingOwners);
  for (let i = 0; i < inLen; i++) {
    set.add(incomingOwners[i]);
  }
  if (set.size === exLen) return existingOwners;
  return Array.from(set).sort(compareStringsCodepoint);
}

function buildUnifiedRefFromRttiFields(va, rawPrimaryOwner, slotIndex, isShared, rawSharedOwners) {
  const primaryName = normalizeNonEmptyString(rawPrimaryOwner);
  const sharedOwners = extractUniqueSortedStrings(rawSharedOwners);
  const normSlot = typeof slotIndex === 'number' && Number.isInteger(slotIndex) && slotIndex >= 0
    ? slotIndex
    : null;
  if (!primaryName) {
    if (sharedOwners.length === 0) return undefined;
    return {
      fnVa: va,
      classId: null,
      className: null,
      language: 'cpp',
      methodName: null,
      slotIndex: normSlot,
      isShared: true,
      sharedOwners,
    };
  }
  return {
    fnVa: va,
    classId: makeClassId('cpp', primaryName),
    className: primaryName,
    language: 'cpp',
    methodName: null,
    slotIndex: normSlot,
    isShared: Boolean(isShared || sharedOwners.length > 1),
    sharedOwners,
  };
}

function convertRttiLinkToUnified(va, link) {
  if (!link || typeof link !== 'object') return undefined;
  return buildUnifiedRefFromRttiFields(
    va,
    link.primaryOwner,
    link.slotIndex,
    link.isShared,
    link.sharedOwners,
  );
}

const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;

/**
 * Memory-efficient Map<bigint, UnifiedMethodRef> backed directly by a
 * `LazyRttiFunctionMap` without materializing tens of thousands of wrapper
 * objects up front, while maintaining 100% standard `Map` compatibility.
 */
class LazyUnifiedMethodMap extends Map {
  constructor(backingRttiByFn, backingActiveCount, incompleteBacking) {
    super();
    this._backing = backingRttiByFn;
    this._initialBackingCount = backingActiveCount;
    this._deleted = null;
    this._excludedBacking = null;
    this._incompleteBacking = incompleteBacking;
  }

  _readAuto(keys, normalize) {
    const result = new Array(keys.length), pending = [];
    for (let i = 0; i < keys.length; ++i) {
      const va = keys[i];
      if (super.has(va)) { result[i] = super.get(va); continue; }
      if (!this._initialBackingCount || this._deleted?.has(va)) continue;
      const link = this._backing.get(va);
      if (!link || typeof link !== 'object') continue;
      // REG-TREE-LAZY-BINDINGS. A provider can reuse its link and owner
      // list on the next get. Snapshot both before collecting more keys.
      const { primaryOwner, slotIndex, isShared, sharedOwners } = link;
      pending.push({ i, primaryOwner, slotIndex, isShared,
        sharedOwners: Array.isArray(sharedOwners) && sharedOwners.length ? sharedOwners.slice() : null });
    }
    if (pending.length) normalize(pending).forEach((ref, j) => {
      if (!ref) return;
      ref.classId = ref.className ? makeClassId('cpp', ref.className) : null;
      result[pending[j].i] = ref;
    });
    return result;
  }

  _forEachAuto(cb, normalize) {
    for (const [va, ref] of super.entries()) {
      if (ref && typeof ref === 'object')
        cb(va, ref.language, ref.className, ref.methodName, ref.isShared, ref.slotIndex);
    }
    if (!this._backing || !this._initialBackingCount) return;
    const rows = [];
    const flush = () => {
      if (!rows.length) return;
      const refs = normalize(rows);
      for (let i = 0; i < rows.length; ++i) {
        const ref = refs[i];
        if (ref) cb(rows[i].va, 'cpp', ref.className, null, ref.isShared, ref.slotIndex, ref.sharedOwners);
      }
      rows.length = 0;
    };
    this._backing._forEachPrimaryDetailed((va, primaryOwner, _, slotIndex, isShared, sharedOwners) => {
      if (super.has(va) || this._deleted?.has(va)) return;
      rows.push({ va, primaryOwner, slotIndex, isShared, sharedOwners });
      if (rows.length === 8192) flush();
    });
    flush();
  }

  _backingGet(key) {
    if (!this._backing || this._initialBackingCount === 0 || typeof key !== 'bigint') return undefined;
    if (this._deleted && this._deleted.has(key)) return undefined;
    const link = this._backing.get(key);
    return link ? convertRttiLinkToUnified(key, link) : undefined;
  }

  _inInitialBacking(key) {
    if (!this._backing || this._initialBackingCount === 0 || typeof key !== 'bigint') return false;
    if (!this._backing.has(key)) return false;
    return convertRttiLinkToUnified(key, this._backing.get(key)) !== undefined;
  }

  _hasActiveBacking(key) {
    if (!this._backing || this._initialBackingCount === 0 || typeof key !== 'bigint') return false;
    if (this._deleted && this._deleted.has(key)) return false;
    if (super.has(key)) return false;
    if (!this._backing.has(key)) return false;
    return convertRttiLinkToUnified(key, this._backing.get(key)) !== undefined;
  }

  _hasCompleteOwnerAndSlot(va) {
    if (typeof va !== 'bigint') return false;
    if (super.has(va)) {
      const v = super.get(va);
      return Boolean(
        v && typeof v === 'object'
        && typeof v.className === 'string' && v.className.length > 0
        && typeof v.slotIndex === 'number' && Number.isInteger(v.slotIndex) && v.slotIndex >= 0
        && !v.isShared,
      );
    }
    if (!this._backing || this._initialBackingCount === 0) return false;
    if (this._deleted && this._deleted.has(va)) return false;
    if (!this._backing.has(va)) return false;
    if (this._incompleteBacking && this._incompleteBacking.has(va)) return false;
    if (this._incompleteBacking !== undefined) return true;
    const ref = convertRttiLinkToUnified(va, this._backing.get(va));
    return Boolean(
      ref
      && typeof ref.className === 'string' && ref.className.length > 0
      && typeof ref.slotIndex === 'number' && Number.isInteger(ref.slotIndex) && ref.slotIndex >= 0
      && !ref.isShared,
    );
  }

  get size() {
    return super.size + this._initialBackingCount - (this._excludedBacking ? this._excludedBacking.size : 0);
  }

  has(key) {
    if (super.has(key)) return true;
    return this._hasActiveBacking(key);
  }

  get(key) {
    const v = super.get(key);
    if (v !== undefined || super.has(key)) return v;
    if (!this._backing || this._initialBackingCount === 0 || typeof key !== 'bigint') return undefined;
    if (this._deleted && this._deleted.has(key)) return undefined;
    const link = this._backing.get(key);
    return link ? convertRttiLinkToUnified(key, link) : undefined;
  }

  set(key, value) {
    return this._store(key, value, this._inInitialBacking(key));
  }

  // REG-TREE-LAZY-BINDINGS (tests/wasm-auto-tree.test.mjs). During
  // construction the native batch already identified every backing
  // override. Counting a second write twice would shrink the live map.
  _store(key, value, inBacking) {
    if (this._deleted) this._deleted.delete(key);
    if (inBacking) {
      if (!this._excludedBacking) this._excludedBacking = new Set();
      this._excludedBacking.add(key);
    }
    return super.set(key, value);
  }

  delete(key) {
    const hadSuper = super.delete(key);
    const inBacking = this._inInitialBacking(key);
    if (inBacking) {
      const alreadyDeleted = Boolean(this._deleted && this._deleted.has(key));
      if (!hadSuper && alreadyDeleted) return false;
      if (!this._deleted) this._deleted = new Set();
      this._deleted.add(key);
      if (!this._excludedBacking) this._excludedBacking = new Set();
      this._excludedBacking.add(key);
      return true;
    }
    return hadSuper;
  }

  clear() {
    super.clear();
    this._backing = null;
    this._initialBackingCount = 0;
    this._deleted = null;
    this._excludedBacking = null;
    this._incompleteBacking = null;
  }

  *keys() {
    yield* super.keys();
    if (!this._backing || this._initialBackingCount === 0) return;
    for (const [va, link] of this._backing.entries()) {
      if (super.has(va)) continue;
      if (this._deleted && this._deleted.has(va)) continue;
      if (convertRttiLinkToUnified(va, link) !== undefined) {
        yield va;
      }
    }
  }

  *values() {
    yield* super.values();
    if (!this._backing || this._initialBackingCount === 0) return;
    for (const [va, link] of this._backing.entries()) {
      if (super.has(va)) continue;
      if (this._deleted && this._deleted.has(va)) continue;
      const ref = convertRttiLinkToUnified(va, link);
      if (ref !== undefined) yield ref;
    }
  }

  /** @returns {MapIterator<[any, any]>} */
  *entries() {
    yield* super.entries();
    if (!this._backing || this._initialBackingCount === 0) return;
    for (const [va, link] of this._backing.entries()) {
      if (super.has(va)) continue;
      if (this._deleted && this._deleted.has(va)) continue;
      const ref = convertRttiLinkToUnified(va, link);
      if (ref !== undefined) yield [va, ref];
    }
  }

  /** @returns {MapIterator<[any, any]>} */
  [Symbol.iterator]() {
    return this.entries();
  }

  _forEachUnified(cb) {
    for (const [va, ref] of super.entries()) {
      if (!ref || typeof ref !== 'object') continue;
      cb(
        va,
        ref.language ?? null,
        ref.className ?? null,
        ref.methodName ?? null,
        Boolean(ref.isShared),
        ref.slotIndex ?? null,
      );
    }
    if (!this._backing || this._initialBackingCount === 0) return;
    const deleted = this._deleted;
    this._backing._forEachPrimaryDetailed((va, primaryOwner, _rttiVa, slotIndex, isShared, sharedOwners) => {
      if (super.has(va)) return;
      if (deleted && deleted.has(va)) return;
      const primaryName = normalizeNonEmptyString(primaryOwner);
      const normSlot = typeof slotIndex === 'number' && Number.isInteger(slotIndex) && slotIndex >= 0
        ? slotIndex
        : null;
      if (!primaryName) {
        let hasValidShared = false;
        if (Array.isArray(sharedOwners)) {
          for (let i = 0; i < sharedOwners.length; i++) {
            if (normalizeNonEmptyString(sharedOwners[i])) {
              hasValidShared = true;
              break;
            }
          }
        }
        if (!hasValidShared) return;
        cb(va, 'cpp', null, null, true, normSlot);
        return;
      }
      let normIsShared = Boolean(isShared);
      if (!normIsShared && Array.isArray(sharedOwners) && sharedOwners.length > 1) {
        let first = null;
        for (let i = 0; i < sharedOwners.length; i++) {
          const s = normalizeNonEmptyString(sharedOwners[i]);
          if (s) {
            if (first === null) first = s;
            else if (s !== first) {
              normIsShared = true;
              break;
            }
          }
        }
      }
      cb(va, 'cpp', primaryName, null, normIsShared, normSlot);
    });
  }

  forEach(cb, thisArg) {
    super.forEach(cb, thisArg);
    if (!this._backing || this._initialBackingCount === 0) return;
    this._backing._forEachPrimaryDetailed((va, primaryOwner, _rttiVa, slotIndex, isShared, sharedOwners) => {
      if (super.has(va)) return;
      if (this._deleted && this._deleted.has(va)) return;
      const ref = buildUnifiedRefFromRttiFields(va, primaryOwner, slotIndex, isShared, sharedOwners);
      if (ref !== undefined) {
        cb.call(thisArg, ref, va, this);
      }
    });
  }
}

Object.defineProperty(LazyUnifiedMethodMap.prototype, '_isBigIntKeyed', {
  value: true,
  enumerable: false,
  writable: false,
  configurable: true,
});

function mergeFieldsIntoExistingMethod(existing, methodName, slotIndex, isShared, normSharedOwners) {
  let mutated = false;
  if (existing.methodName == null && methodName != null) {
    existing.methodName = methodName;
    mutated = true;
  }
  if (existing.slotIndex == null && slotIndex != null) {
    existing.slotIndex = slotIndex;
    mutated = true;
  }
  if (isShared && !existing.isShared) {
    existing.isShared = true;
    mutated = true;
  }
  if (normSharedOwners.length > 0) {
    const merged = mergeNormalizedSharedOwners(existing.sharedOwners, normSharedOwners);
    if (merged !== existing.sharedOwners) {
      existing.sharedOwners = merged;
      mutated = true;
    }
  }
  return mutated;
}

function mergeMethodIntoAddrMap(byAddr, ref) {
  const existing = byAddr.get(ref.fnVa);
  if (!existing) {
    byAddr.set(ref.fnVa, ref);
    return;
  }
  mergeFieldsIntoExistingMethod(existing, ref.methodName, ref.slotIndex, ref.isShared, ref.sharedOwners);
}

function findExistingMethodInClassRec(rec, va) {
  if (rec.methodsByAddr !== null) {
    return rec.methodsByAddr.get(va) || null;
  }
  const arr = rec._methodsArr;
  if (arr === null) return null;
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cur = arr[mid].fnVa;
    if (cur < va) lo = mid + 1;
    else if (cur > va) hi = mid - 1;
    else return arr[mid];
  }
  return null;
}

function mergeMethodIntoClassRec(rec, ref) {
  if (rec.methodsByAddr !== null) {
    mergeMethodIntoAddrMap(rec.methodsByAddr, ref);
    return;
  }
  const arr = rec._methodsArr;
  if (arr === null) {
    rec._methodsArr = [ref];
    rec._lastMethodVa = ref.fnVa;
    return;
  }
  const va = ref.fnVa;
  if (va > rec._lastMethodVa) {
    arr.push(ref);
    rec._lastMethodVa = va;
    return;
  }
  // Binary search strictly-ascending array to handle duplicate merge without allocating a Map.
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cur = arr[mid].fnVa;
    if (cur < va) lo = mid + 1;
    else if (cur > va) hi = mid - 1;
    else {
      mergeFieldsIntoExistingMethod(arr[mid], ref.methodName, ref.slotIndex, ref.isShared, ref.sharedOwners);
      return;
    }
  }
  // Out-of-order distinct method: promote to Map for general deduplication & final sort.
  const byAddr = new Map();
  for (let i = 0; i < arr.length; i++) {
    byAddr.set(arr[i].fnVa, arr[i]);
  }
  byAddr.set(va, ref);
  rec.methodsByAddr = byAddr;
  rec._methodsArr = null;
}

class EagerUnifiedClassRecord {
  constructor(id, language, className, namespacePath, shortName, baseClassNames, methods, confidence) {
    this.id = id;
    this.language = language;
    this.className = className;
    this.namespacePath = namespacePath;
    this.shortName = shortName;
    this.baseClassNames = baseClassNames;
    this.methods = methods;
    this.confidence = confidence;
  }

  get _methodCount() {
    return this.methods.length;
  }
}

const LAZY_CLASS_STATE = new WeakMap();

function materializeLazyClassMethods(obj) {
  const st = LAZY_CLASS_STATE.get(obj);
  if (st.methodsCache !== null) return st.methodsCache;
  const byAddr = new Map();
  const lazyCxxList = st.lazyCxxList;
  const lazyExtra = st.lazyExtra;
  const backingRttiByFn = st.backingRttiByFn;
  if (lazyCxxList) {
    for (let ci = 0; ci < lazyCxxList.length; ci++) {
      const srcCls = lazyCxxList[ci];
      const srcMethods = Array.isArray(srcCls.methods) ? srcCls.methods : [];
      for (let j = 0; j < srcMethods.length; j++) {
        const m = srcMethods[j];
        if (!m || typeof m !== 'object') continue;
        const fnVa = toBigIntVa(m.fnVa ?? m.addr ?? m.address);
        if (fnVa == null) continue;
        const link = backingRttiByFn ? backingRttiByFn.get(fnVa) : null;
        const rawSlot = m.slotIndex ?? link?.slotIndex;
        const normSlot = typeof rawSlot === 'number' && Number.isInteger(rawSlot) && rawSlot >= 0
          ? rawSlot
          : null;
        const sharedOwners = link?.sharedOwners ? extractUniqueSortedStrings(link.sharedOwners) : EMPTY_STRINGS;
        mergeMethodIntoAddrMap(byAddr, {
          fnVa,
          classId: obj.id,
          className: obj.className,
          language: obj.language,
          methodName: normalizeNonEmptyString(m.methodName ?? m.name ?? null),
          slotIndex: normSlot,
          isShared: Boolean(link?.isShared || sharedOwners.length > 1),
          sharedOwners,
        });
      }
    }
  }
  if (lazyExtra) {
    for (let i = 0; i < lazyExtra.length; i++) {
      const ex = lazyExtra[i];
      const normSlot = typeof ex.slotIndex === 'number' && Number.isInteger(ex.slotIndex) && ex.slotIndex >= 0
        ? ex.slotIndex
        : null;
      const sharedOwners = extractUniqueSortedStrings(ex.sharedOwners);
      mergeMethodIntoAddrMap(byAddr, {
        fnVa: ex.fnVa,
        classId: obj.id,
        className: obj.className,
        language: obj.language,
        methodName: null,
        slotIndex: normSlot,
        isShared: Boolean(ex.isShared || sharedOwners.length > 1),
        sharedOwners,
      });
    }
  }
  if (st.eagerMethodsArr !== null) {
    for (let i = 0; i < st.eagerMethodsArr.length; i++) {
      mergeMethodIntoAddrMap(byAddr, st.eagerMethodsArr[i]);
    }
  } else if (st.eagerMethodsByAddr !== null && st.eagerMethodsByAddr.size > 0) {
    for (const ref of st.eagerMethodsByAddr.values()) {
      mergeMethodIntoAddrMap(byAddr, ref);
    }
  }
  st.methodsCache = Array.from(byAddr.values()).sort((a, b) => compareBigInt(a.fnVa, b.fnVa));
  return st.methodsCache;
}

function getLazyClassMethodCount() {
  const st = LAZY_CLASS_STATE.get(this);
  if (st.methodsCache !== null) return st.methodsCache.length;
  let count = st.eagerMethodsArr !== null
    ? st.eagerMethodsArr.length
    : (st.eagerMethodsByAddr !== null ? st.eagerMethodsByAddr.size : 0);
  const lazyCxxList = st.lazyCxxList;
  if (lazyCxxList) {
    for (let ci = 0; ci < lazyCxxList.length; ci++) {
      const srcCls = lazyCxxList[ci];
      if (typeof srcCls.methodCount === 'number') {
        count += srcCls.methodCount;
      } else if (typeof srcCls._methodCount === 'number') {
        count += srcCls._methodCount;
      } else if (Array.isArray(srcCls.methods)) {
        count += srcCls.methods.length;
      }
    }
  }
  if (st.lazyExtra) count += st.lazyExtra.length;
  return count;
}

const LAZY_METHODS_DESC = {
  enumerable: true,
  configurable: true,
  get() {
    return materializeLazyClassMethods(this);
  },
};

class LazyUnifiedClassRecord {
  constructor(rec, baseClassNames, backingRttiByFn) {
    this.id = rec.id;
    this.language = rec.language;
    this.className = rec.className;
    this.namespacePath = rec.namespacePath;
    this.shortName = rec.shortName;
    this.baseClassNames = baseClassNames;
    this.confidence = rec.confidence;
    LAZY_CLASS_STATE.set(this, {
      lazyCxxList: rec._lazyCxxClsList,
      lazyExtra: rec._lazyExtraCxx,
      eagerMethodsByAddr: rec.methodsByAddr,
      eagerMethodsArr: rec._methodsArr,
      backingRttiByFn,
      methodsCache: null,
    });
    Object.defineProperty(this, 'methods', LAZY_METHODS_DESC);
  }
}

Object.defineProperty(LazyUnifiedClassRecord.prototype, '_methodCount', {
  enumerable: false,
  configurable: true,
  get: getLazyClassMethodCount,
});

/**
 * Normalize C++ RTTI, Objective-C, Swift 5, and SymbolIndex metadata into a
 * unified class/method model.
 *
 * @param {object} [opts]
 * @param {{byFunction?: any, classes?: any[], truncated?: boolean, completeness?: string}|null} [opts.cxxRtti=null]
 * @param {object|null} [opts.objcSwift=null]
 * @param {object|null} [opts.objcModel=null]
 * @param {object|null} [opts.swiftModel=null]
 * @param {object|null} [opts.symbols=null]
 * @param {boolean} [opts.autoWasm]
 * @param {any} [opts.autoTree]
 * @returns {{
 *   classes: Array<{
 *     id: string,
 *     language: 'cpp'|'objc'|'swift'|'symbol',
 *     className: string,
 *     namespacePath: string[],
 *     shortName: string,
 *     baseClassNames: string[],
 *     methods: Array<{
 *       fnVa: bigint,
 *       classId: string,
 *       className: string,
 *       language: 'cpp'|'objc'|'swift'|'symbol',
 *       methodName: string|null,
 *       slotIndex: number|null,
 *       isShared: boolean,
 *       sharedOwners: string[],
 *     }>,
 *     confidence: 'high'|'medium',
 *   }>,
 *   methodsByFn: Map<bigint, {
 *     fnVa: bigint,
 *     classId: string|null,
 *     className: string|null,
 *     language: 'cpp'|'objc'|'swift'|'symbol',
 *     methodName: string|null,
 *     slotIndex: number|null,
 *     isShared: boolean,
 *     sharedOwners: string[],
 *   }>,
 *   completeness: 'complete'|'partial',
 *   partialReasons: string[],
 *   stats: {
 *     totalClasses: number,
 *     cppClasses: number,
 *     objcClasses: number,
 *     swiftClasses: number,
 *     totalMethods: number,
 *   },
 * }}
 */
/**
 * @typedef {object} CxxRttiClassLike
 * @property {string} [className]
 * @property {Array<string> | string} [namespacePath]
 * @property {string} [shortClassName]
 * @property {string} [shortName]
 * @property {Array<string>} [baseClassNames]
 * @property {Array<{ fnVa?: unknown, va?: unknown, address?: unknown, addr?: unknown, slotIndex?: number | null, isShared?: boolean, sharedOwners?: Array<string>, isPrimaryOwner?: boolean, methodName?: string, name?: string }>} [methods]
 */
/**
 * @typedef {object} CxxRttiByFnLike
 * @property {Function} [_forEachPrimaryDetailed]
 * @property {Function} [_backingGet]
 */
/**
 * @typedef {object} CxxRttiLinkLike
 * @property {string} [primaryOwner]
 * @property {boolean} [isShared]
 * @property {number | null} [slotIndex]
 * @property {Array<string>} [sharedOwners]
 */
export function normalizeUnifiedMetadata(opts = {}) {
  /** @type {Record<string, unknown>} */
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.autoWasm && !o.autoTree?.unified)
    throw Object.assign(new Error('自動解析に必要な WASM 処理がありません（metadata）'), { code: 'AUTO_WASM_REQUIRED' });
  const native = o.autoWasm ? o.autoTree.unified() : null;
  const split = native?.parts ?? splitTopLevel;
  const sharedNames = native?.words ?? extractUniqueSortedStrings;
  const symbolLimit = native?.symbolLimit ?? MAX_SYMBOL_SCAN;
  /** @type {{ byFunction?: (Map<unknown, CxxRttiLinkLike> & CxxRttiByFnLike) | (Record<string, CxxRttiLinkLike> & CxxRttiByFnLike), classes?: Array<CxxRttiClassLike>, truncated?: boolean, completeness?: string } | null} */
  const cxxRtti = o.cxxRtti && typeof o.cxxRtti === 'object' ? o.cxxRtti : null;
  /** @type {{ objc?: { classes?: Array<unknown>, categories?: Array<unknown> }, swift5?: { types?: Array<unknown> }, objcClasslist?: Array<unknown>, objcCatlist?: Array<unknown>, swiftTypes?: Array<unknown>, truncated?: boolean, completeness?: string } | null} */
  const objcSwift = o.objcSwift && typeof o.objcSwift === 'object' ? o.objcSwift : null;
  /** @type {{ classes?: Array<unknown>, methodsByIMP?: Map<unknown, unknown> | Record<string, unknown>, types?: Array<unknown>, vtables?: Array<unknown>, truncated?: boolean, completeness?: string } | null} */
  const objcModel = o.objcModel && typeof o.objcModel === 'object' ? o.objcModel : null;
  /** @type {{ types?: Array<Record<string, unknown>>, classes?: Array<Record<string, unknown>>, vtables?: Array<Record<string, unknown>>, truncated?: boolean, completeness?: string } | null} */
  const swiftModel = o.swiftModel && typeof o.swiftModel === 'object' ? o.swiftModel : null;
  /** @type {{ funcs?: ArrayLike<bigint | number | string>, addrs?: ArrayLike<bigint | number | string>, names?: Array<string>, renames?: Map<string, string>, functionList?: (filter?: unknown, limit?: number) => Array<{ addr?: unknown, address?: unknown, va?: unknown, start?: unknown, name?: string }>, nameAt?: (addr: bigint | number | string) => string | null } | Array<unknown> | null} */
  const symbols = o.symbols && typeof o.symbols === 'object' ? o.symbols : null;

  const hasFastCxxRtti = Boolean(
    cxxRtti
    && cxxRtti.byFunction
    && typeof cxxRtti.byFunction._forEachPrimaryDetailed === 'function'
  );

  const classMap = new Map(); // classId -> internal builder
  /** @type {Map<bigint, { fnVa: bigint, classId: string|null, className: string|null, language: 'cpp'|'objc'|'swift'|'symbol', methodName: string|null, slotIndex: number|null, isShared: boolean, sharedOwners: string[] }> & { _backingGet?: (va: bigint) => unknown }} */
  let methodsByFn = new Map(); // fnVa: bigint -> UnifiedMethodRef (or LazyUnifiedMethodMap)
  const partialReasonSet = new Set();

  const addPartialReason = (reason) => {
    const clean = normalizeNonEmptyString(reason);
    if (clean) partialReasonSet.add(clean);
  };

  const classLabels = native && Array.isArray(cxxRtti?.classes) ? native.classLabels(cxxRtti.classes) : null;
  const label = value => classLabels?.has(value) ? classLabels.get(value) : normalizeNonEmptyString(value);
  const getOrCreateClass = (
    language,
    className,
    namespacePath = null,
    shortName = null,
    baseClassNames = null,
    confidence = 'high',
  ) => {
    const cleanName = label(className);
    if (!cleanName) return null;
    const id = `${language}:${cleanName}`;
    let rec = classMap.get(id);
    if (!rec) {
      let nsPath;
      let resolvedShort;
      if (namespacePath === OBJC_NS_PATH) {
        nsPath = ['ObjC'];
        resolvedShort = label(shortName) ?? cleanName;
      } else if (Array.isArray(namespacePath)) {
        const limit = namespacePath.length;
        nsPath = [];
        for (let i = 0; i < limit && nsPath.length < MAX_NAMESPACE_DEPTH; i++) {
          const seg = label(namespacePath[i]);
          if (seg) nsPath.push(seg);
        }
        const explicitShort = label(shortName);
        if (explicitShort) {
          resolvedShort = explicitShort;
        } else if (language === 'swift') {
          const parts = split(cleanName, '.');
          resolvedShort = parts[parts.length - 1] || cleanName;
        } else if (language === 'objc') {
          resolvedShort = cleanName;
        } else {
          const parts = split(cleanName, '::');
          resolvedShort = parts[parts.length - 1] || cleanName;
        }
      } else if (language === 'cpp') {
        const parts = split(cleanName, '::');
        nsPath = parts.length > 1 ? parts.slice(0, -1) : [];
        resolvedShort = label(shortName) ?? (parts[parts.length - 1] || cleanName);
      } else if (language === 'swift') {
        const parts = split(cleanName, '.');
        nsPath = parts.length > 1 ? parts.slice(0, -1) : [];
        resolvedShort = label(shortName) ?? (parts[parts.length - 1] || cleanName);
      } else if (language === 'objc') {
        nsPath = ['ObjC'];
        resolvedShort = label(shortName) ?? cleanName;
      } else {
        const parts = split(cleanName, '::');
        nsPath = parts.length > 1 ? parts.slice(0, -1) : [];
        resolvedShort = label(shortName) ?? (parts[parts.length - 1] || cleanName);
      }
      rec = {
        id,
        language,
        className: cleanName,
        namespacePath: nsPath,
        shortName: resolvedShort,
        baseSet: null,
        methodsByAddr: null,
        _methodsArr: null,
        _lastMethodVa: -1n,
        confidence: confidence === 'high' ? 'high' : 'medium',
        _lazyCxxClsList: null,
        _lazyExtraCxx: null,
      };
      classMap.set(id, rec);
    } else if (confidence === 'high' && rec.confidence !== 'high') {
      rec.confidence = 'high';
    }

    if (baseClassNames) {
      addBaseClassNamesToRec(rec, baseClassNames);
    }
    return rec;
  };

  const registerMethodDirect = (
    classRec,
    fnVa,
    methodName,
    slotIndex,
    isShared,
    sharedOwners,
    isPrimaryForGlobal,
    sharedAlreadyNormalized,
  ) => {
    const va = typeof fnVa === 'bigint' ? (fnVa >= 0n ? fnVa : null) : toBigIntVa(fnVa);
    if (va == null || !classRec) return;

    const cleanMethodName = methodName == null ? null : normalizeNonEmptyString(methodName);
    if (native) {
      native.register(methodsByFn, classRec, va, cleanMethodName, slotIndex, isShared,
        sharedAlreadyNormalized ? sharedOwners : sharedNames(sharedOwners), isPrimaryForGlobal);
      return;
    }
    const normSlot = typeof slotIndex === 'number' && Number.isInteger(slotIndex) && slotIndex >= 0
      ? slotIndex
      : null;
    const normSharedOwners = sharedAlreadyNormalized
      ? sharedOwners
      : sharedNames(sharedOwners);
    const normIsShared = Boolean(isShared || normSharedOwners.length > 1);

    const ref = {
      fnVa: va,
      classId: classRec.id,
      className: classRec.className,
      language: classRec.language,
      methodName: cleanMethodName,
      slotIndex: normSlot,
      isShared: normIsShared,
      sharedOwners: normSharedOwners,
    };

    mergeMethodIntoClassRec(classRec, ref);

    if (!isPrimaryForGlobal) return;

    let existingGlobal;
    let fromSuper = false;
    if (hasFastCxxRtti) {
      existingGlobal = mapGet.call(methodsByFn, va);
      if (existingGlobal !== undefined) {
        fromSuper = true;
      } else {
        existingGlobal = methodsByFn._backingGet(va);
      }
    } else {
      existingGlobal = methodsByFn.get(va);
    }

    if (!existingGlobal) {
      const globalRef = {
        fnVa: va,
        classId: classRec.id,
        className: classRec.className,
        language: classRec.language,
        methodName: cleanMethodName,
        slotIndex: normSlot,
        isShared: normIsShared,
        sharedOwners: normSharedOwners.length === 0 ? EMPTY_STRINGS : [...normSharedOwners],
      };
      if (hasFastCxxRtti) {
        // Confirmed absent from both super and backing; bypass redundant _inInitialBacking check.
        mapSet.call(methodsByFn, va, globalRef);
      } else {
        methodsByFn.set(va, globalRef);
      }
      return;
    }

    const prevPrio = LANGUAGE_PRIORITY[existingGlobal.language] || 0;
    const nextPrio = LANGUAGE_PRIORITY[ref.language] || 0;
    if (nextPrio > prevPrio) {
      const replaced = {
        fnVa: va,
        classId: classRec.id,
        className: classRec.className,
        language: classRec.language,
        methodName: cleanMethodName ?? existingGlobal.methodName,
        slotIndex: normSlot ?? existingGlobal.slotIndex,
        isShared: normIsShared,
        sharedOwners: mergeNormalizedSharedOwners(normSharedOwners, existingGlobal.sharedOwners),
      };
      if (hasFastCxxRtti && fromSuper) {
        mapSet.call(methodsByFn, va, replaced);
      } else {
        methodsByFn.set(va, replaced);
      }
    } else if (nextPrio === prevPrio) {
      const mutated = mergeFieldsIntoExistingMethod(
        existingGlobal,
        cleanMethodName,
        normSlot,
        normIsShared,
        normSharedOwners,
      );
      if (mutated && hasFastCxxRtti && !fromSuper) {
        methodsByFn.set(va, existingGlobal);
      }
    } else if (existingGlobal.methodName == null && cleanMethodName != null) {
      existingGlobal.methodName = cleanMethodName;
      if (hasFastCxxRtti && !fromSuper) {
        methodsByFn.set(va, existingGlobal);
      }
    }
  };

  // -------------------------------------------------------------------------
  // 1. C++ RTTI (Contract 1 output)
  // -------------------------------------------------------------------------
  if (cxxRtti) {
    if (cxxRtti.truncated === true || cxxRtti.completeness === 'partial') {
      addPartialReason('cxx_rtti_partial');
    }

    if (hasFastCxxRtti) {
      // Fast path: avoid isFastBigIntMap full scan and 388k cls.methods materialization.
      const cxxRecByName = new Map();
      const cxxClasses = Array.isArray(cxxRtti.classes) ? cxxRtti.classes : [];
      for (let i = 0; i < cxxClasses.length; i++) {
        const cls = cxxClasses[i];
        if (!cls || typeof cls !== 'object') continue;
        const className = label(cls.className);
        if (!className) continue;
        const rec = getOrCreateClass(
          'cpp',
          className,
          Array.isArray(cls.namespacePath) ? cls.namespacePath : null,
          cls.shortClassName ?? cls.shortName ?? null,
          cls.baseClassNames ?? null,
          'high',
        );
        if (!rec) continue;
        cxxRecByName.set(className, rec);
        if (!rec._lazyCxxClsList) rec._lazyCxxClsList = [cls];
        else rec._lazyCxxClsList.push(cls);
      }

      let backingActiveCount = 0;
      let incompleteBacking = null;
      const markIncomplete = (va) => {
        if (!incompleteBacking) incompleteBacking = new Set();
        incompleteBacking.add(va);
      };
      const hasNonEmptySharedOwner = (owners) => {
        if (!Array.isArray(owners)) return false;
        for (let i = 0; i < owners.length; i++) {
          if (normalizeNonEmptyString(owners[i]) !== null) return true;
        }
        return false;
      };
      if (native) {
        const result = native.backing(cxxRtti.byFunction, (name) => {
          if (!cxxRecByName.has(name)) cxxRecByName.set(name, getOrCreateClass('cpp', name));
          return cxxRecByName.get(name);
        });
        backingActiveCount = result.total;
        incompleteBacking = result.incomplete;
      } else cxxRtti.byFunction._forEachPrimaryDetailed((fnVa, primaryOwner, _rttiVa, slotIndex, isShared, sharedOwners, isVtableRef) => {
        if (!primaryOwner) {
          markIncomplete(fnVa);
          if (hasNonEmptySharedOwner(sharedOwners)) {
            backingActiveCount++;
          }
          return;
        }
        let rec = cxxRecByName.get(primaryOwner);
        if (rec === undefined) {
          const primaryName = normalizeNonEmptyString(primaryOwner);
          if (!primaryName) {
            markIncomplete(fnVa);
            if (hasNonEmptySharedOwner(sharedOwners)) {
              backingActiveCount++;
            }
            return;
          }
          rec = cxxRecByName.get(primaryName);
          if (rec === undefined) {
            rec = getOrCreateClass('cpp', primaryName, null, null, null, 'high');
            if (rec) cxxRecByName.set(primaryName, rec);
          }
        }
        backingActiveCount++;
        const hasValidSlot = typeof slotIndex === 'number' && Number.isInteger(slotIndex) && slotIndex >= 0;
        let normIsShared = Boolean(isShared);
        if (!normIsShared && Array.isArray(sharedOwners) && sharedOwners.length > 1) {
          let first = null;
          for (let i = 0; i < sharedOwners.length; i++) {
            const s = normalizeNonEmptyString(sharedOwners[i]);
            if (s) {
              if (first === null) first = s;
              else if (s !== first) {
                normIsShared = true;
                break;
              }
            }
          }
        }
        if (!hasValidSlot || normIsShared) {
          markIncomplete(fnVa);
        }
        if (!rec) return;
        // Backfill methods not present in cls.methods (e.g., vtableRefOwners or classes absent from cxxRtti.classes).
        if (isVtableRef || !rec._lazyCxxClsList) {
          if (!rec._lazyExtraCxx) rec._lazyExtraCxx = [];
          rec._lazyExtraCxx.push({ fnVa, slotIndex, isShared, sharedOwners });
        }
      });

      methodsByFn = new LazyUnifiedMethodMap(cxxRtti.byFunction, backingActiveCount, incompleteBacking);
    } else {
      const byFunctionMap = normalizeFnMap(cxxRtti.byFunction, true);
      const cxxClasses = Array.isArray(cxxRtti.classes) ? cxxRtti.classes : [];
      for (let i = 0; i < cxxClasses.length; i++) {
        const cls = cxxClasses[i];
        if (!cls || typeof cls !== 'object') continue;
        const className = label(cls.className);
        if (!className) continue;
        const rec = getOrCreateClass(
          'cpp',
          className,
          Array.isArray(cls.namespacePath) ? cls.namespacePath : null,
          cls.shortClassName ?? cls.shortName ?? null,
          cls.baseClassNames ?? null,
          'high',
        );
        if (!rec) continue;

        const methods = Array.isArray(cls.methods) ? cls.methods : [];
        for (let j = 0; j < methods.length; j++) {
          const m = methods[j];
          if (!m || typeof m !== 'object') continue;
          const fnVa = toBigIntVa(m.fnVa ?? m.addr ?? m.address);
          if (fnVa == null) continue;
          const link = byFunctionMap.get(fnVa) || null;
          const isPrimary = link
            ? (link.primaryOwner === className || (link.primaryOwner == null && !link.isShared && m.isPrimaryOwner !== false))
            : (m.isPrimaryOwner !== false);
          registerMethodDirect(
            rec,
            fnVa,
            m.methodName ?? m.name ?? null,
            m.slotIndex ?? link?.slotIndex ?? null,
            Boolean(link?.isShared),
            link?.sharedOwners ?? EMPTY_STRINGS,
            isPrimary,
            !link?.sharedOwners,
          );
        }
      }

      // Backfill any function present in cxxRtti.byFunction not yet indexed globally.
      native?.flush();
      for (const [fnVa, link] of byFunctionMap.entries()) {
        if (!link || typeof link !== 'object') continue;
        if (methodsByFn.has(fnVa)) continue;
        const primaryName = normalizeNonEmptyString(link.primaryOwner);
        const sharedOwners = sharedNames(link.sharedOwners);
        if (!primaryName) {
          if (sharedOwners.length === 0) continue;
          const normSlot = typeof link.slotIndex === 'number' && Number.isInteger(link.slotIndex) && link.slotIndex >= 0
            ? link.slotIndex
            : null;
          methodsByFn.set(fnVa, {
            fnVa,
            classId: null,
            className: null,
            language: 'cpp',
            methodName: null,
            slotIndex: normSlot,
            isShared: true,
            sharedOwners,
          });
          continue;
        }
        const rec = getOrCreateClass('cpp', primaryName, null, null, null, 'high');
        if (!rec) continue;
        registerMethodDirect(
          rec,
          fnVa,
          null,
          link.slotIndex ?? null,
          Boolean(link.isShared),
          sharedOwners,
          true,
          true,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Resolved Objective-C model (objcModel)
  // -------------------------------------------------------------------------
  let objcResolvedClasses = 0;
  let objcResolvedMethods = 0;
  if (objcModel) {
    if (objcModel.truncated === true || objcModel.completeness === 'partial') {
      addPartialReason('objc_model_partial');
    }

    const objcRecByName = new Map();

    const getOrCreateObjcClass = (className, baseClassNames) => {
      let rec = objcRecByName.get(className);
      if (rec !== undefined) {
        if (baseClassNames) addBaseClassNamesToRec(rec, baseClassNames);
        return rec;
      }
      rec = getOrCreateClass('objc', className, OBJC_NS_PATH, className, baseClassNames, 'high');
      if (rec) objcRecByName.set(className, rec);
      return rec;
    };

    const ingestObjcClass = (cls, fallbackName = null) => {
      if (!cls || typeof cls !== 'object') return;
      const className = normalizeNonEmptyString(cls.name ?? cls.className ?? fallbackName);
      if (!className) return;
      const rec = getOrCreateObjcClass(
        className,
        cls.superName ?? cls.superClass ?? cls.baseClassNames ?? null,
      );
      if (!rec) return;
      objcResolvedClasses++;

      const ingestList = (list, isClassMethod) => {
        if (!Array.isArray(list)) return;
        const len = list.length;
        for (let i = 0; i < len; i++) {
          const m = list[i];
          if (!m || typeof m !== 'object') continue;
          const rawVa = m.imp ?? m.fnVa ?? m.address ?? m.addr;
          const fnVa = typeof rawVa === 'bigint' ? (rawVa >= 0n ? rawVa : null) : toBigIntVa(rawVa);
          if (fnVa == null) continue;
          const rawSel = normalizeNonEmptyString(m.selector ?? m.name ?? m.methodName);
          let methodName = null;
          if (rawSel) {
            const c0 = rawSel.charCodeAt(0);
            methodName = (c0 === 43 || c0 === 45)
              ? rawSel
              : ((isClassMethod || m.classMethod ? '+' : '-') + rawSel);
          }
          registerMethodDirect(
            rec,
            fnVa,
            methodName,
            null,
            false,
            EMPTY_STRINGS,
            true,
            true,
          );
          objcResolvedMethods++;
        }
      };

      ingestList(cls.methods, false);
      ingestList(cls.classMethods, true);
    };

    const rawClasses = objcModel.classes;
    if (rawClasses instanceof Map) {
      for (const [key, cls] of rawClasses.entries()) {
        ingestObjcClass(cls, typeof key === 'string' ? key : null);
      }
    } else if (Array.isArray(rawClasses)) {
      for (let i = 0; i < rawClasses.length; i++) {
        ingestObjcClass(rawClasses[i]);
      }
    } else if (rawClasses && typeof rawClasses === 'object') {
      const keys = Object.keys(rawClasses);
      for (let i = 0; i < keys.length; i++) {
        ingestObjcClass(rawClasses[keys[i]], keys[i]);
      }
    }

    if (objcModel.methodsByIMP instanceof Map) {
      let lastClassName = null;
      let lastRec = null;
      let lastSingleOwner = null;
      for (const [rawAddr, list] of objcModel.methodsByIMP.entries()) {
        const fnVa = typeof rawAddr === 'bigint' ? (rawAddr >= 0n ? rawAddr : null) : toBigIntVa(rawAddr);
        if (fnVa == null) continue;
        if (!Array.isArray(list)) {
          // Fast path for single-object entries (standard resolveStrippedObjcMethods output)
          const m = list;
          if (!m || typeof m !== 'object') continue;
          const rawCls = m.className;
          let className;
          let rec;
          let singleOwner;
          if (rawCls === lastClassName && lastRec !== null) {
            className = lastClassName;
            rec = lastRec;
            singleOwner = lastSingleOwner;
          } else {
            className = normalizeNonEmptyString(rawCls);
            if (!className) continue;
            rec = getOrCreateObjcClass(className, null);
            if (!rec) continue;
            singleOwner = Object.freeze([className]);
            lastClassName = className;
            lastRec = rec;
            lastSingleOwner = singleOwner;
          }
          const rawSel = normalizeNonEmptyString(m.selector ?? m.name ?? m.methodName);
          let methodName = null;
          if (rawSel) {
            const c0 = rawSel.charCodeAt(0);
            methodName = (c0 === 43 || c0 === 45) ? rawSel : ((m.classMethod ? '+' : '-') + rawSel);
          }
          // Hot-path: if already registered in both classRec and global map as objc, update in place without ref allocation
          const existingInClass = native ? null : findExistingMethodInClassRec(rec, fnVa);
          if (existingInClass !== null) {
            const existingGlobal = hasFastCxxRtti ? mapGet.call(methodsByFn, fnVa) : methodsByFn.get(fnVa);
            if (existingGlobal !== undefined && existingGlobal.language === 'objc') {
              mergeFieldsIntoExistingMethod(existingInClass, methodName, null, false, singleOwner);
              mergeFieldsIntoExistingMethod(existingGlobal, methodName, null, false, singleOwner);
              objcResolvedMethods++;
              continue;
            }
          }
          registerMethodDirect(rec, fnVa, methodName, null, false, singleOwner, true, true);
          objcResolvedMethods++;
          continue;
        }

        const itemCount = list.length;
        const rawOwners = [];
        for (let k = 0; k < itemCount; k++) {
          const cn = list[k]?.className;
          if (cn) rawOwners.push(cn);
        }
        const normOwners = sharedNames(rawOwners);
        const isMulti = itemCount > 1;
        for (let i = 0; i < itemCount; i++) {
          const m = list[i];
          if (!m || typeof m !== 'object') continue;
          const className = normalizeNonEmptyString(m.className);
          if (!className) continue;
          const rec = getOrCreateObjcClass(className, null);
          if (!rec) continue;
          const rawSel = normalizeNonEmptyString(m.selector ?? m.name ?? m.methodName);
          let methodName = null;
          if (rawSel) {
            const c0 = rawSel.charCodeAt(0);
            methodName = (c0 === 43 || c0 === 45) ? rawSel : ((m.classMethod ? '+' : '-') + rawSel);
          }
          registerMethodDirect(
            rec,
            fnVa,
            methodName,
            null,
            isMulti,
            normOwners,
            i === 0,
            true,
          );
          objcResolvedMethods++;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Resolved Swift model (swiftModel)
  // -------------------------------------------------------------------------
  let swiftResolvedTypes = 0;
  let swiftResolvedMethods = 0;
  if (swiftModel) {
    if (swiftModel.truncated === true || swiftModel.completeness === 'partial') {
      addPartialReason('swift_model_partial');
    }

    const ingestSwiftType = (t, fallbackName = null) => {
      if (!t || typeof t !== 'object') return;
      const className = normalizeNonEmptyString(t.fullName ?? t.className ?? t.name ?? fallbackName);
      if (!className) return;
      const rec = getOrCreateClass(
        'swift',
        className,
        null,
        null,
        t.superclassName ?? t.superName ?? t.baseClassNames ?? null,
        'high',
      );
      if (!rec) return;
      swiftResolvedTypes++;

      const lists = [];
      if (Array.isArray(t.methods)) lists.push(t.methods);
      if (Array.isArray(t.vtable?.methods)) lists.push(t.vtable.methods);
      for (let li = 0; li < lists.length; li++) {
        const list = lists[li];
        for (let i = 0; i < list.length; i++) {
          const m = list[i];
          if (!m || typeof m !== 'object') continue;
          const fnVa = toBigIntVa(m.fnVa ?? m.imp ?? m.address ?? m.addr);
          if (fnVa == null) continue;
          registerMethodDirect(
            rec,
            fnVa,
            m.name ?? m.methodName ?? m.selector ?? null,
            typeof m.slot === 'number' ? m.slot : (typeof m.slotIndex === 'number' ? m.slotIndex : null),
            false,
            EMPTY_STRINGS,
            true,
            true,
          );
          swiftResolvedMethods++;
        }
      }
    };

    const rawTypes = swiftModel.types ?? swiftModel.classes;
    if (rawTypes instanceof Map) {
      for (const [key, t] of rawTypes.entries()) {
        ingestSwiftType(t, typeof key === 'string' ? key : null);
      }
    } else if (Array.isArray(rawTypes)) {
      for (let i = 0; i < rawTypes.length; i++) {
        ingestSwiftType(rawTypes[i]);
      }
    } else if (rawTypes && typeof rawTypes === 'object') {
      const keys = Object.keys(rawTypes);
      for (let i = 0; i < keys.length; i++) {
        ingestSwiftType(rawTypes[keys[i]], keys[i]);
      }
    }

    const vtables = Array.isArray(swiftModel.vtables) ? swiftModel.vtables : [];
    for (let i = 0; i < vtables.length; i++) {
      const vt = vtables[i];
      if (!vt || typeof vt !== 'object') continue;
      const className = normalizeNonEmptyString(vt.typeName ?? vt.className ?? vt.name);
      if (!className) continue;
      const rec = getOrCreateClass('swift', className, null, null, null, 'high');
      if (!rec) continue;
      const entries = Array.isArray(vt.methods) ? vt.methods : (Array.isArray(vt.entries) ? vt.entries : []);
      for (let j = 0; j < entries.length; j++) {
        const m = entries[j];
        if (!m || typeof m !== 'object') continue;
        const fnVa = toBigIntVa(m.fnVa ?? m.imp ?? m.address ?? m.addr);
        if (fnVa == null) continue;
        registerMethodDirect(
          rec,
          fnVa,
          m.name ?? m.methodName ?? null,
          typeof m.slot === 'number' ? m.slot : (typeof m.slotIndex === 'number' ? m.slotIndex : j),
          false,
          EMPTY_STRINGS,
          true,
          true,
        );
        swiftResolvedMethods++;
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. Raw WASM ObjC / Swift 5 scanner output (objcSwift)
  // -------------------------------------------------------------------------
  if (objcSwift) {
    if (objcSwift.truncated === true || objcSwift.completeness === 'partial') {
      addPartialReason('objc_swift_truncated');
    }

    const objcBlock = objcSwift.objc && typeof objcSwift.objc === 'object' ? objcSwift.objc : null;
    const swiftBlock = objcSwift.swift5 && typeof objcSwift.swift5 === 'object' ? objcSwift.swift5 : null;

    const rawObjcClasses = Array.isArray(objcBlock?.classList)
      ? objcBlock.classList
      : (Array.isArray(objcSwift.objcClasslist) ? objcSwift.objcClasslist : []);
    const rawObjcCats = Array.isArray(objcBlock?.catList)
      ? objcBlock.catList
      : (Array.isArray(objcSwift.objcCatlist) ? objcSwift.objcCatlist : []);

    if ((rawObjcClasses.length > 0 || rawObjcCats.length > 0) && objcResolvedClasses === 0) {
      let hasUnresolvedRawObjc = false;
      const seenObjcVa = new Set();
      for (let i = 0; i < rawObjcClasses.length; i++) {
        const entry = rawObjcClasses[i];
        const va = toBigIntVa(
          typeof entry === 'object' && entry !== null
            ? (entry.targetVa ?? entry.va ?? entry.addr ?? entry.address ?? entry.ptr)
            : entry,
        );
        const explicitName = typeof entry === 'object' && entry !== null
          ? normalizeNonEmptyString(entry.className ?? entry.name)
          : null;
        if (!explicitName) {
          hasUnresolvedRawObjc = true;
          if (va == null || seenObjcVa.has(va)) continue;
          seenObjcVa.add(va);
          const cname = `ObjC_Class_0x${va.toString(16)}`;
          getOrCreateClass('objc', cname, OBJC_NS_PATH, cname, null, 'medium');
        } else {
          const rec = getOrCreateClass('objc', explicitName, OBJC_NS_PATH, explicitName, null, 'medium');
          if (rec && (!Array.isArray(entry.methods) || entry.methods.length === 0)) {
            hasUnresolvedRawObjc = true;
          }
        }
      }
      if (rawObjcCats.length > 0 && objcResolvedMethods === 0) {
        hasUnresolvedRawObjc = true;
      }
      if (hasUnresolvedRawObjc) {
        addPartialReason('objc_raw_pointers_unresolved');
      }
    }

    const rawSwiftTypes = Array.isArray(swiftBlock?.types)
      ? swiftBlock.types
      : (Array.isArray(objcSwift.swiftTypes) ? objcSwift.swiftTypes : []);
    const rawSwiftFieldMd = Array.isArray(swiftBlock?.fieldMd) ? swiftBlock.fieldMd : [];

    if ((rawSwiftTypes.length > 0 || rawSwiftFieldMd.length > 0) && swiftResolvedTypes === 0) {
      let hasUnresolvedRawSwift = false;
      const seenSwiftVa = new Set();
      for (let i = 0; i < rawSwiftTypes.length; i++) {
        const entry = rawSwiftTypes[i];
        const va = toBigIntVa(
          typeof entry === 'object' && entry !== null
            ? (entry.targetVa ?? entry.va ?? entry.addr ?? entry.address ?? entry.descriptorVa)
            : entry,
        );
        const explicitName = typeof entry === 'object' && entry !== null
          ? normalizeNonEmptyString(entry.fullName ?? entry.typeName ?? entry.name)
          : null;
        if (!explicitName) {
          hasUnresolvedRawSwift = true;
          if (va == null || seenSwiftVa.has(va)) continue;
          seenSwiftVa.add(va);
          const sname = `Swift_Type_0x${va.toString(16)}`;
          getOrCreateClass('swift', sname, [], sname, null, 'medium');
        } else {
          const rec = getOrCreateClass('swift', explicitName, null, null, null, 'medium');
          if (rec && (!Array.isArray(entry.methods) || entry.methods.length === 0)) {
            hasUnresolvedRawSwift = true;
          }
        }
      }
      if (rawSwiftFieldMd.length > 0 && swiftResolvedMethods === 0) {
        hasUnresolvedRawSwift = true;
      }
      if (hasUnresolvedRawSwift) {
        addPartialReason('swift_raw_descriptors_unresolved');
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. SymbolIndex fallback (lower priority than RTTI / ObjC / Swift models)
  // -------------------------------------------------------------------------
  if (symbols) {
    const requests = [];
    const ingestSymbol = (rawVa, rawName) => {
      const fnVa = toBigIntVa(rawVa);
      const name = native && typeof rawName === 'string' ? rawName : normalizeNonEmptyString(rawName);
      if (fnVa == null || !name) return;
      if (native) { requests.push({ va: fnVa, name }); return; }
      if (STRIPPED_NAME_RE.test(name)) return;

      const objcMatch = OBJC_METHOD_RE.exec(name);
      if (objcMatch) {
        const sign = objcMatch[1];
        const className = objcMatch[2];
        const selector = objcMatch[3];
        const rec = getOrCreateClass('objc', className, OBJC_NS_PATH, className, null, 'medium');
        if (rec) {
          registerMethodDirect(
            rec,
            fnVa,
            `${sign}${selector}`,
            null,
            false,
            EMPTY_STRINGS,
            true,
            true,
          );
        }
        return;
      }

      if (name.includes('::')) {
        const opCallIdx = name.indexOf('operator()');
        const parenIdx = opCallIdx >= 0
          ? name.indexOf('(', opCallIdx + 10)
          : name.indexOf('(');
        const head = parenIdx > 0 ? name.slice(0, parenIdx).trim() : name;
        const parts = splitTopLevel(head, '::');
        if (parts.length >= 2) {
          const methodName = parts[parts.length - 1];
          const className = parts.slice(0, -1).join('::');
          const rec = getOrCreateClass('symbol', className, null, null, null, 'medium');
          if (rec) {
            registerMethodDirect(
              rec,
              fnVa,
              methodName,
              null,
              false,
              EMPTY_STRINGS,
              true,
              true,
            );
          }
        }
      }
    };

    let scanned = 0;
    const isProductionSymbolIndex = (
      !Array.isArray(symbols)
      && symbols.funcs
      && typeof symbols.funcs.length === 'number'
      && symbols.addrs
      && typeof symbols.addrs.length === 'number'
      && Array.isArray(symbols.names)
      && symbols.renames instanceof Map
    );

    if (Array.isArray(symbols)) {
      if (symbols.length > symbolLimit) addPartialReason('symbols_truncated');
      for (let i = 0; i < symbols.length && scanned < symbolLimit; i++) {
        const s = symbols[i];
        if (s && typeof s === 'object') {
          ingestSymbol(s.addr ?? s.address ?? s.va ?? s.start, s.name);
          scanned++;
        }
      }
    } else if (native && isProductionSymbolIndex && symbols.funcs instanceof BigUint64Array && symbols.addrs instanceof BigUint64Array) {
      if (symbols.funcs.length > symbolLimit) addPartialReason('symbols_truncated');
      native.symbolNames(symbols.funcs, symbols.addrs, symbols.names, symbols.renames, symbolLimit, ingestSymbol);
    } else if (isProductionSymbolIndex) {
      // Two-pointer merge of SymbolIndex funcs against addrs/names + renames avoids materializing functionList objects
      // while matching functionList() semantics (function symbols only, truncated by funcs.length).
      const funcs = symbols.funcs;
      const funcLen = funcs.length;
      const addrs = symbols.addrs;
      const names = symbols.names;
      const addrsLen = Math.min(addrs.length, names.length);
      const renames = symbols.renames;
      const hasRenames = renames.size > 0;
      if (funcLen > symbolLimit) addPartialReason('symbols_truncated');
      const n = Math.min(funcLen, symbolLimit);
      let symIdx = 0;
      for (let i = 0; i < n; i++) {
        const addr = funcs[i];
        let name = hasRenames
          ? (renames.get(typeof addr === 'bigint' ? addr.toString() : String(addr)) || null)
          : null;
        if (!name && addrsLen > 0) {
          while (symIdx > 0 && addrs[symIdx - 1] >= addr) symIdx--;
          while (symIdx < addrsLen && addrs[symIdx] < addr) symIdx++;
          if (symIdx < addrsLen && addrs[symIdx] === addr) {
            name = names[symIdx];
          }
        }
        if (name) {
          ingestSymbol(addr, name);
        }
        scanned++;
      }
    } else if (typeof symbols.functionList === 'function') {
      try {
        const list = symbols.functionList(null, symbolLimit + 1) || [];
        if (list.length > symbolLimit) addPartialReason('symbols_truncated');
        for (let i = 0; i < list.length && scanned < symbolLimit; i++) {
          const s = list[i];
          if (s && typeof s === 'object') {
            ingestSymbol(s.addr ?? s.address ?? s.va ?? s.start, s.name);
            scanned++;
          }
        }
      } catch (error) {
        if (native && error?.code === 'AUTO_WASM_REQUIRED') throw error;
        addPartialReason('symbols_enumeration_failed');
      }
    } else if (symbols.funcs && typeof symbols.funcs.length === 'number' && typeof symbols.nameAt === 'function') {
      if (symbols.funcs.length > symbolLimit) addPartialReason('symbols_truncated');
      const n = Math.min(symbols.funcs.length, symbolLimit);
      for (let i = 0; i < n; i++) {
        const addr = symbols.funcs[i];
        try {
          ingestSymbol(addr, symbols.nameAt(addr));
        } catch (error) {
          if (native && error?.code === 'AUTO_WASM_REQUIRED') throw error;
          // ignore per-entry symbol lookup errors
        }
        scanned++;
      }
    } else if (symbols.addrs && typeof symbols.addrs.length === 'number' && Array.isArray(symbols.names)) {
      const totalPairs = Math.min(symbols.addrs.length, symbols.names.length);
      if (totalPairs > symbolLimit) addPartialReason('symbols_truncated');
      const n = Math.min(totalPairs, symbolLimit);
      for (let i = 0; i < n; i++) {
        ingestSymbol(symbols.addrs[i], symbols.names[i]);
        scanned++;
      }
    }
    if (native) native.symbols(requests, (va, language, className, method) => {
      const rec = getOrCreateClass(language, className, null, null, null, 'medium');
      registerMethodDirect(rec, va, method, null, false, EMPTY_STRINGS, true, true);
    });
  }

  // -------------------------------------------------------------------------
  // 6. Finalize deterministic output arrays and statistics
  // -------------------------------------------------------------------------
  native?.flush();
  const classes = new Array(classMap.size);
  let cppClasses = 0;
  let objcClasses = 0;
  let swiftClasses = 0;

  const sortedIds = native ? native.sortedWords(classMap.keys()) : Array.from(classMap.keys()).sort(compareStringsCodepoint);
  const ordered = native?.sortedClasses(sortedIds, classMap);
  let baseGroup = 0, methodGroup = 0;
  const backingRttiByFn = hasFastCxxRtti ? cxxRtti.byFunction : null;
  for (let i = 0; i < sortedIds.length; i++) {
    const rec = classMap.get(sortedIds[i]);
    const baseClassNames = rec.baseSet !== null && rec.baseSet.size > 0
      ? (rec.baseSet.size === 1
        ? [rec.baseSet.values().next().value]
        : native ? ordered.bases[baseGroup++] : Array.from(rec.baseSet).sort(compareStringsCodepoint))
      : EMPTY_STRINGS;
    if (rec._lazyCxxClsList || rec._lazyExtraCxx) {
      classes[i] = new LazyUnifiedClassRecord(rec, baseClassNames, backingRttiByFn);
    } else {
      let methods;
      if (rec._methodsArr !== null) {
        // Strictly ascending and deduplicated during registration; no Map/sort needed.
        methods = rec._methodsArr;
      } else if (rec.methodsByAddr !== null && rec.methodsByAddr.size > 0) {
        methods = native ? ordered.methods[methodGroup++].map(va => rec.methodsByAddr.get(va)) : Array.from(rec.methodsByAddr.values()).sort((a, b) => compareBigInt(a.fnVa, b.fnVa));
      } else {
        methods = [];
      }
      classes[i] = new EagerUnifiedClassRecord(
        rec.id,
        rec.language,
        rec.className,
        rec.namespacePath,
        rec.shortName,
        baseClassNames,
        methods,
        rec.confidence,
      );
    }
    if (native) continue;
    if (rec.language === 'cpp') cppClasses++;
    else if (rec.language === 'objc') objcClasses++;
    else if (rec.language === 'swift') swiftClasses++;
  }

  if (native) {
    const partialReasons = native.sortedWords(partialReasonSet);
    const { completeness, ...counts } = native.stats(classes, partialReasons);
    return { classes, methodsByFn, completeness, partialReasons,
      stats: { totalClasses: classes.length, ...counts, totalMethods: methodsByFn.size } };
  }
  const partialReasons = Array.from(partialReasonSet).sort(compareStringsCodepoint);
  const completeness = partialReasons.length > 0 ? 'partial' : 'complete';

  return {
    classes,
    methodsByFn,
    completeness,
    partialReasons,
    stats: {
      totalClasses: classes.length,
      cppClasses,
      objcClasses,
      swiftClasses,
      totalMethods: methodsByFn.size,
    },
  };
}
