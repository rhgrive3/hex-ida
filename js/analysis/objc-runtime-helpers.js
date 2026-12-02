/*
 * objc-runtime-helpers.js — Single source of truth for Objective-C runtime
 * property / weak-pointer / struct-copy / ARC-identity helper ABIs.
 *
 * All parameter orders and calling conventions are verified against Apple's
 * open-source objc4 runtime declarations:
 *   - runtime/objc-accessors.mm
 *     https://github.com/opensource-apple/objc4/blob/master/runtime/objc-accessors.mm
 *   - runtime/NSObject.mm
 *     https://github.com/opensource-apple/objc4/blob/master/runtime/NSObject.mm
 *   - runtime/objc-internal.h
 *     https://github.com/opensource-apple/objc4/blob/master/runtime/objc-internal.h
 *
 * Pure data + lookup module: no dependency on IR, blocks, or architecture
 * backends so both legacy/semantic dataflow and WASM adapters (hex_verify_field_access_batch)
 * can import it without violating module boundaries.
 */

/**
 * Integer helper IDs shared with WASM `hex_verify_field_access_batch`
 * (Lane L5 / L7 stub-VA -> helperId lookup table).
 */
export const OBJC_HELPER_ID = Object.freeze({
  NONE: 0,
  GET_PROPERTY: 1,
  SET_PROPERTY: 2,          // 6-arg objc_setProperty(self, _cmd, offset, newValue, atomic, shouldCopy)
  SET_PROPERTY_4: 3,        // 4-arg objc_setProperty_{atomic,nonatomic}[_copy](self, _cmd, newValue, offset)
  STORE_STRONG: 4,          // objc_storeStrong(id *location, id obj)
  STORE_WEAK: 5,            // objc_storeWeak(id *location, id obj)
  INIT_WEAK: 6,             // objc_initWeak(id *location, id obj)
  LOAD_WEAK_RETAINED: 7,    // objc_loadWeakRetained(id *location)
  LOAD_WEAK: 8,             // objc_loadWeak(id *location)
  DESTROY_WEAK: 9,          // objc_destroyWeak(id *location)
  COPY_WEAK: 10,            // objc_copyWeak(id *to, id *from)
  MOVE_WEAK: 11,            // objc_moveWeak(id *dst, id *src)
  COPY_STRUCT: 12,          // objc_copyStruct(void *dest, const void *src, ptrdiff_t size, BOOL atomic, BOOL hasStrong)
  ARC_IDENTITY: 13,         // id objc_retain(id) / objc_autoreleaseReturnValue(id) / etc.
});

export const OBJC_HELPER_MODE = Object.freeze({
  PROPERTY_OFFSET: 'property-offset',
  POINTER_SLOT: 'pointer-slot',
  STRUCT_COPY: 'struct-copy',
  ARC_IDENTITY: 'arc-identity',
});

/**
 * Offset-based property accessor helpers (objc4/runtime/objc-accessors.mm).
 *
 * Note the critical argument-order split between the 6-arg generic setter and
 * the 4-arg specialized setters:
 *   - id objc_getProperty(id self, SEL _cmd, ptrdiff_t offset, BOOL atomic)
 *       => offset = arg2 (x2), return value = x0
 *   - void objc_setProperty(id self, SEL _cmd, ptrdiff_t offset, id newValue, BOOL atomic, signed char shouldCopy)
 *       => offset = arg2 (x2), newValue = arg3 (x3)
 *   - void objc_setProperty_{atomic,nonatomic}[_copy](id self, SEL _cmd, id newValue, ptrdiff_t offset)
 *       => newValue = arg2 (x2), offset = arg3 (x3)
 */
export const PROPERTY_HELPER_ABI = Object.freeze({
  getProperty: Object.freeze({
    helperId: OBJC_HELPER_ID.GET_PROPERTY,
    family: 'getProperty',
    mode: OBJC_HELPER_MODE.PROPERTY_OFFSET,
    kind: 'read',
    selfArgIndex: 0,
    selfReg: 'x0',
    offsetArgIndex: 2,
    offsetReg: 'x2',
    valueArgIndex: null,
    valueReg: 'x0',
    signature: 'id objc_getProperty(id self, SEL _cmd, ptrdiff_t offset, BOOL atomic)',
    source: 'objc4/runtime/objc-accessors.mm',
  }),
  setProperty: Object.freeze({
    helperId: OBJC_HELPER_ID.SET_PROPERTY,
    family: 'setProperty',
    mode: OBJC_HELPER_MODE.PROPERTY_OFFSET,
    kind: 'write',
    selfArgIndex: 0,
    selfReg: 'x0',
    offsetArgIndex: 2,
    offsetReg: 'x2',
    valueArgIndex: 3,
    valueReg: 'x3',
    signature: 'void objc_setProperty(id self, SEL _cmd, ptrdiff_t offset, id newValue, BOOL atomic, signed char shouldCopy)',
    source: 'objc4/runtime/objc-accessors.mm',
  }),
  setProperty4: Object.freeze({
    helperId: OBJC_HELPER_ID.SET_PROPERTY_4,
    family: 'setProperty4',
    mode: OBJC_HELPER_MODE.PROPERTY_OFFSET,
    kind: 'write',
    selfArgIndex: 0,
    selfReg: 'x0',
    offsetArgIndex: 3,
    offsetReg: 'x3',
    valueArgIndex: 2,
    valueReg: 'x2',
    signature: 'void objc_setProperty_{atomic,nonatomic}[_copy](id self, SEL _cmd, id newValue, ptrdiff_t offset)',
    source: 'objc4/runtime/objc-accessors.mm',
  }),
});

/**
 * Address-of-ivar (`self + offset`) helpers (objc4/runtime/NSObject.mm,
 * objc4/runtime/objc-internal.h).
 *
 * All take `id *location` (the address of the field slot, `self + offset`) in
 * arg0 (`x0`). Mutating helpers taking a new value pass `id obj` in arg1 (`x1`);
 * copy/move weak helpers pass the source slot `id *from` in arg1 (`x1`).
 */
export const POINTER_HELPER_ABI = Object.freeze({
  storeStrong: Object.freeze({
    helperId: OBJC_HELPER_ID.STORE_STRONG,
    family: 'storeStrong',
    mode: OBJC_HELPER_MODE.POINTER_SLOT,
    kind: 'write',
    slotArgIndex: 0,
    slotReg: 'x0',
    srcSlotArgIndex: null,
    srcSlotReg: null,
    valueArgIndex: 1,
    valueReg: 'x1',
    signature: 'void objc_storeStrong(id *location, id obj)',
    source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
  }),
  storeWeak: Object.freeze({
    helperId: OBJC_HELPER_ID.STORE_WEAK,
    family: 'storeWeak',
    mode: OBJC_HELPER_MODE.POINTER_SLOT,
    kind: 'write',
    slotArgIndex: 0,
    slotReg: 'x0',
    srcSlotArgIndex: null,
    srcSlotReg: null,
    valueArgIndex: 1,
    valueReg: 'x1',
    signature: 'id objc_storeWeak(id *location, id obj)',
    source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
  }),
  initWeak: Object.freeze({
    helperId: OBJC_HELPER_ID.INIT_WEAK,
    family: 'initWeak',
    mode: OBJC_HELPER_MODE.POINTER_SLOT,
    kind: 'write',
    slotArgIndex: 0,
    slotReg: 'x0',
    srcSlotArgIndex: null,
    srcSlotReg: null,
    valueArgIndex: 1,
    valueReg: 'x1',
    signature: 'id objc_initWeak(id *location, id obj)',
    source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
  }),
  loadWeakRetained: Object.freeze({
    helperId: OBJC_HELPER_ID.LOAD_WEAK_RETAINED,
    family: 'loadWeakRetained',
    mode: OBJC_HELPER_MODE.POINTER_SLOT,
    kind: 'read',
    slotArgIndex: 0,
    slotReg: 'x0',
    srcSlotArgIndex: null,
    srcSlotReg: null,
    valueArgIndex: null,
    valueReg: 'x0',
    signature: 'id objc_loadWeakRetained(id *location)',
    source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
  }),
  loadWeak: Object.freeze({
    helperId: OBJC_HELPER_ID.LOAD_WEAK,
    family: 'loadWeak',
    mode: OBJC_HELPER_MODE.POINTER_SLOT,
    kind: 'read',
    slotArgIndex: 0,
    slotReg: 'x0',
    srcSlotArgIndex: null,
    srcSlotReg: null,
    valueArgIndex: null,
    valueReg: 'x0',
    signature: 'id objc_loadWeak(id *location)',
    source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
  }),
  destroyWeak: Object.freeze({
    helperId: OBJC_HELPER_ID.DESTROY_WEAK,
    family: 'destroyWeak',
    mode: OBJC_HELPER_MODE.POINTER_SLOT,
    kind: 'write',
    slotArgIndex: 0,
    slotReg: 'x0',
    srcSlotArgIndex: null,
    srcSlotReg: null,
    valueArgIndex: null,
    valueReg: null,
    signature: 'void objc_destroyWeak(id *location)',
    source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
  }),
  copyWeak: Object.freeze({
    helperId: OBJC_HELPER_ID.COPY_WEAK,
    family: 'copyWeak',
    mode: OBJC_HELPER_MODE.POINTER_SLOT,
    kind: 'write',
    slotArgIndex: 0,
    slotReg: 'x0',
    srcSlotArgIndex: 1,
    srcSlotReg: 'x1',
    valueArgIndex: 1,
    valueReg: 'x1',
    signature: 'void objc_copyWeak(id *to, id *from)',
    source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
  }),
  moveWeak: Object.freeze({
    helperId: OBJC_HELPER_ID.MOVE_WEAK,
    family: 'moveWeak',
    mode: OBJC_HELPER_MODE.POINTER_SLOT,
    kind: 'write',
    slotArgIndex: 0,
    slotReg: 'x0',
    srcSlotArgIndex: 1,
    srcSlotReg: 'x1',
    valueArgIndex: 1,
    valueReg: 'x1',
    signature: 'void objc_moveWeak(id *dst, id *src)',
    source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
  }),
});

/**
 * Struct-property copy helper (objc4/runtime/objc-accessors.mm).
 *
 * In a getter, `src` (arg1 / x1) points to `self + offset` and `dest` (arg0 / x0)
 * points to the caller-supplied return buffer. In a setter, `dest` (arg0 / x0)
 * points to `self + offset` and `src` (arg1 / x1) points to the incoming struct.
 */
export const STRUCT_COPY_HELPER_ABI = Object.freeze({
  copyStruct: Object.freeze({
    helperId: OBJC_HELPER_ID.COPY_STRUCT,
    family: 'copyStruct',
    mode: OBJC_HELPER_MODE.STRUCT_COPY,
    kind: 'copy-struct',
    destArgIndex: 0,
    destReg: 'x0',
    srcArgIndex: 1,
    srcReg: 'x1',
    sizeArgIndex: 2,
    sizeReg: 'x2',
    atomicArgIndex: 3,
    hasStrongArgIndex: 4,
    signature: 'void objc_copyStruct(void *dest, const void *src, ptrdiff_t size, BOOL atomic, BOOL hasStrong)',
    source: 'objc4/runtime/objc-accessors.mm',
  }),
});

/**
 * ARC identity helpers (objc4/runtime/NSObject.mm, runtime/objc-internal.h).
 *
 * Each takes `id obj` in arg0 (`x0`) and returns the same object pointer in `x0`.
 */
export const ARC_IDENTITY_HELPER_ABI = Object.freeze({
  helperId: OBJC_HELPER_ID.ARC_IDENTITY,
  family: 'arcIdentity',
  mode: OBJC_HELPER_MODE.ARC_IDENTITY,
  kind: 'identity',
  valueArgIndex: 0,
  valueReg: 'x0',
  returnReg: 'x0',
  signature: 'id objc_*(id obj)',
  source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
});

export const ARC_IDENTITY_HELPERS = Object.freeze([
  'objc_retain',
  'objc_autorelease',
  'objc_retainAutorelease',
  'objc_retainAutoreleaseReturnValue',
  'objc_retainAutoreleasedReturnValue',
  'objc_autoreleaseReturnValue',
  'objc_unsafeClaimAutoreleasedReturnValue',
  'objc_claimAutoreleasedReturnValue',
  'objc_retainBlock',
]);

/**
 * Canonical symbol table keyed by unprefixed Objective-C runtime symbol name.
 * Lookup functions accept either `objc_*` or Mach-O `_objc_*` (exact match only).
 */
export const OBJC_RUNTIME_HELPERS = Object.freeze({
  // Property offset helpers
  objc_getProperty: PROPERTY_HELPER_ABI.getProperty,
  objc_setProperty: PROPERTY_HELPER_ABI.setProperty,
  objc_setProperty_atomic: PROPERTY_HELPER_ABI.setProperty4,
  objc_setProperty_nonatomic: PROPERTY_HELPER_ABI.setProperty4,
  objc_setProperty_atomic_copy: PROPERTY_HELPER_ABI.setProperty4,
  objc_setProperty_nonatomic_copy: PROPERTY_HELPER_ABI.setProperty4,

  // Pointer-slot helpers
  objc_storeStrong: POINTER_HELPER_ABI.storeStrong,
  objc_storeWeak: POINTER_HELPER_ABI.storeWeak,
  objc_initWeak: POINTER_HELPER_ABI.initWeak,
  objc_loadWeakRetained: POINTER_HELPER_ABI.loadWeakRetained,
  objc_loadWeak: POINTER_HELPER_ABI.loadWeak,
  objc_destroyWeak: POINTER_HELPER_ABI.destroyWeak,
  objc_copyWeak: POINTER_HELPER_ABI.copyWeak,
  objc_moveWeak: POINTER_HELPER_ABI.moveWeak,

  // Struct-copy helper
  objc_copyStruct: STRUCT_COPY_HELPER_ABI.copyStruct,

  // ARC identity helpers
  objc_retain: ARC_IDENTITY_HELPER_ABI,
  objc_autorelease: ARC_IDENTITY_HELPER_ABI,
  objc_retainAutorelease: ARC_IDENTITY_HELPER_ABI,
  objc_retainAutoreleaseReturnValue: ARC_IDENTITY_HELPER_ABI,
  objc_retainAutoreleasedReturnValue: ARC_IDENTITY_HELPER_ABI,
  objc_autoreleaseReturnValue: ARC_IDENTITY_HELPER_ABI,
  objc_unsafeClaimAutoreleasedReturnValue: ARC_IDENTITY_HELPER_ABI,
  objc_claimAutoreleasedReturnValue: ARC_IDENTITY_HELPER_ABI,
  objc_retainBlock: ARC_IDENTITY_HELPER_ABI,
});

const OBJC_HELPER_BY_CANONICAL = new Map(Object.entries(OBJC_RUNTIME_HELPERS));

/**
 * Normalize a runtime symbol name to its canonical unprefixed form, requiring
 * a primitive string and an exact match (with at most one leading Mach-O `_`).
 * Rejects non-strings (#6116) and substring/wrapper names (#3709).
 */
export function normalizeObjcHelperName(symbol) {
  if (typeof symbol !== 'string' || symbol.length === 0) return null;
  const canonical = symbol.charCodeAt(0) === 95 ? symbol.slice(1) : symbol;
  return OBJC_HELPER_BY_CANONICAL.has(canonical) ? canonical : null;
}

/** Look up any Objective-C runtime helper ABI entry by exact symbol name. */
export function lookupObjcHelper(symbol) {
  const canonical = normalizeObjcHelperName(symbol);
  return canonical ? OBJC_HELPER_BY_CANONICAL.get(canonical) : null;
}

/** Look up an offset-based property helper (`objc_getProperty`, `objc_setProperty*`). */
export function lookupPropertyHelper(symbol) {
  const entry = lookupObjcHelper(symbol);
  return entry && entry.mode === OBJC_HELPER_MODE.PROPERTY_OFFSET ? entry : null;
}

/** Look up an address-of-ivar helper (`objc_storeStrong`, `objc_loadWeakRetained`, etc.). */
export function lookupPointerHelper(symbol) {
  const entry = lookupObjcHelper(symbol);
  return entry && entry.mode === OBJC_HELPER_MODE.POINTER_SLOT ? entry : null;
}

/** Look up `objc_copyStruct`. */
export function lookupStructCopyHelper(symbol) {
  const entry = lookupObjcHelper(symbol);
  return entry && entry.mode === OBJC_HELPER_MODE.STRUCT_COPY ? entry : null;
}

/** True iff `symbol` is an ARC identity helper that returns arg0 unchanged. */
export function isArcIdentityHelper(symbol) {
  const entry = lookupObjcHelper(symbol);
  return entry !== null && entry.mode === OBJC_HELPER_MODE.ARC_IDENTITY;
}

/** Return the WASM `hex_verify_field_access_batch` helperId for `symbol` (0 if none). */
export function wasmHelperIdForSymbol(symbol) {
  const entry = lookupObjcHelper(symbol);
  return entry ? entry.helperId : OBJC_HELPER_ID.NONE;
}
