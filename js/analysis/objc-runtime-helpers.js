// @ts-check
/*
 * objc-runtime-helpers.js — Single source of truth for Objective-C runtime
 * property / weak-pointer / struct-copy / ARC-identity / ARC-release helper ABIs.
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
 * Integer helper IDs (`WASM_HELPER_ID` / `OBJC_HELPER_ID`) match 1-to-1 with
 * `enum HexFieldHelperId` in `cpp/src/analysis/field_access_verifier.hpp`.
 *
 * Pure data + lookup module: no dependency on IR, blocks, or architecture
 * backends so both legacy/semantic dataflow and WASM adapters (hex_verify_field_access_batch)
 * can import it without violating module boundaries.
 */

/**
 * Canonical WASM `HexFieldHelperId` enum constants shared 1-to-1 with
 * `cpp/src/analysis/field_access_verifier.hpp` (`hex_verify_field_access_batch`).
 */
export const WASM_HELPER_ID = Object.freeze({
  NONE: 0,                  // HEX_HELPER_NONE
  OBJC_GET_PROPERTY: 1,     // HEX_HELPER_OBJC_GET_PROPERTY
  OBJC_SET_PROPERTY: 2,     // HEX_HELPER_OBJC_SET_PROPERTY
  OBJC_SET_PROPERTY4: 3,    // HEX_HELPER_OBJC_SET_PROPERTY4
  OBJC_STORE_STRONG: 4,     // HEX_HELPER_OBJC_STORE_STRONG
  OBJC_LOAD_WEAK: 5,        // HEX_HELPER_OBJC_LOAD_WEAK
  OBJC_STORE_WEAK: 6,       // HEX_HELPER_OBJC_STORE_WEAK
  OBJC_COPY_STRUCT: 7,      // HEX_HELPER_OBJC_COPY_STRUCT
  ARC_IDENTITY: 8,          // HEX_HELPER_ARC_IDENTITY
  ARC_RELEASE: 9,           // HEX_HELPER_ARC_RELEASE
});

/**
 * Legacy-friendly alias table whose integer values match `WASM_HELPER_ID`
 * (and `HexFieldHelperId` in `cpp/src/analysis/field_access_verifier.hpp`).
 */
export const OBJC_HELPER_ID = Object.freeze({
  NONE: WASM_HELPER_ID.NONE,
  GET_PROPERTY: WASM_HELPER_ID.OBJC_GET_PROPERTY,
  SET_PROPERTY: WASM_HELPER_ID.OBJC_SET_PROPERTY,
  SET_PROPERTY_4: WASM_HELPER_ID.OBJC_SET_PROPERTY4,
  STORE_STRONG: WASM_HELPER_ID.OBJC_STORE_STRONG,
  LOAD_WEAK: WASM_HELPER_ID.OBJC_LOAD_WEAK,
  LOAD_WEAK_RETAINED: WASM_HELPER_ID.OBJC_LOAD_WEAK,
  STORE_WEAK: WASM_HELPER_ID.OBJC_STORE_WEAK,
  INIT_WEAK: WASM_HELPER_ID.OBJC_STORE_WEAK,
  DESTROY_WEAK: WASM_HELPER_ID.OBJC_STORE_WEAK,
  COPY_WEAK: WASM_HELPER_ID.OBJC_STORE_WEAK,
  MOVE_WEAK: WASM_HELPER_ID.OBJC_STORE_WEAK,
  COPY_STRUCT: WASM_HELPER_ID.OBJC_COPY_STRUCT,
  ARC_IDENTITY: WASM_HELPER_ID.ARC_IDENTITY,
  ARC_RELEASE: WASM_HELPER_ID.ARC_RELEASE,
});

export const OBJC_HELPER_MODE = Object.freeze({
  PROPERTY_OFFSET: 'property-offset',
  POINTER_SLOT: 'pointer-slot',
  STRUCT_COPY: 'struct-copy',
  ARC_IDENTITY: 'arc-identity',
  ARC_RELEASE: 'arc-release',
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
    helperId: WASM_HELPER_ID.OBJC_GET_PROPERTY,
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
    helperId: WASM_HELPER_ID.OBJC_SET_PROPERTY,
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
    helperId: WASM_HELPER_ID.OBJC_SET_PROPERTY4,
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
    helperId: WASM_HELPER_ID.OBJC_STORE_STRONG,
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
    helperId: WASM_HELPER_ID.OBJC_STORE_WEAK,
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
    helperId: WASM_HELPER_ID.OBJC_STORE_WEAK,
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
    helperId: WASM_HELPER_ID.OBJC_LOAD_WEAK,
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
    helperId: WASM_HELPER_ID.OBJC_LOAD_WEAK,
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
    helperId: WASM_HELPER_ID.OBJC_STORE_WEAK,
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
    helperId: WASM_HELPER_ID.OBJC_STORE_WEAK,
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
    helperId: WASM_HELPER_ID.OBJC_STORE_WEAK,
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
    helperId: WASM_HELPER_ID.OBJC_COPY_STRUCT,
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
  helperId: WASM_HELPER_ID.ARC_IDENTITY,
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
 * ARC release helper (objc4/runtime/NSObject.mm, runtime/objc-internal.h).
 *
 * Takes `id obj` in arg0 (`x0`) and returns void (does NOT return `arg0`).
 */
export const ARC_RELEASE_HELPER_ABI = Object.freeze({
  helperId: WASM_HELPER_ID.ARC_RELEASE,
  family: 'arcRelease',
  mode: OBJC_HELPER_MODE.ARC_RELEASE,
  kind: 'release',
  valueArgIndex: 0,
  valueReg: 'x0',
  returnReg: null,
  signature: 'void objc_release(id obj)',
  source: 'objc4/runtime/NSObject.mm, runtime/objc-internal.h',
});

export const ARC_RELEASE_HELPERS = Object.freeze([
  'objc_release',
]);

/**
 * Canonical symbol table keyed by unprefixed Objective-C runtime symbol name.
 * Lookup functions accept `objc_*`, Mach-O `_objc_*`, and Mach-O stub-decorated
 * forms such as `imp___stubs___objc_*` / `imp___auth_stubs___objc_*` / `j__objc_*`.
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

  // ARC release helpers
  objc_release: ARC_RELEASE_HELPER_ABI,
});

const OBJC_HELPER_BY_CANONICAL = new Map(Object.entries(OBJC_RUNTIME_HELPERS));

const MACHO_STUB_PREFIX_RE = /^(?:imp___(?:stubs|auth_stubs|objc_stubs|got|auth_got|la_symbol_ptr|nl_symbol_ptr)__|__imp_|j_|stub\.)/;
const STUB_SUFFIX_RE = /(?:\$stub|@plt)$/;

/**
 * Normalize a runtime symbol name to its canonical unprefixed form, requiring
 * a primitive string and an exact match after stripping optional Mach-O stub
 * decorations (`imp___stubs__`, `imp___auth_stubs__`, `imp___objc_stubs__`,
 * `imp___got__`, `imp___auth_got__`, `imp___la_symbol_ptr__`,
 * `imp___nl_symbol_ptr__`, `__imp_`, `j_`, `stub.`, `$stub`, `@plt`) and at
 * most one leading Mach-O `_`.
 * Rejects non-strings (#6116) and substring/wrapper names (#3709).
 */
export function normalizeObjcHelperName(symbol) {
  if (typeof symbol !== 'string' || symbol.length === 0) return null;
  let name = symbol;
  if (STUB_SUFFIX_RE.test(name)) {
    name = name.replace(STUB_SUFFIX_RE, '');
  }
  if (MACHO_STUB_PREFIX_RE.test(name)) {
    name = name.replace(MACHO_STUB_PREFIX_RE, '');
  }
  const canonical = name.charCodeAt(0) === 95 ? name.slice(1) : name;
  return OBJC_HELPER_BY_CANONICAL.has(canonical) ? canonical : null;
}

/** Look up any Objective-C runtime helper ABI entry by exact or Mach-O stub-decorated symbol name. */
export function lookupObjcHelper(symbol) {
  const canonical = normalizeObjcHelperName(symbol);
  return canonical ? OBJC_HELPER_BY_CANONICAL.get(canonical) : null;
}

/** Alias for `lookupObjcHelper` used by WASM/runtime helper table builders. */
export function lookupRuntimeHelperBySymbol(name) {
  return lookupObjcHelper(name);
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

/** True iff `symbol` is an ARC release helper (`objc_release`). */
export function isArcReleaseHelper(symbol) {
  const entry = lookupObjcHelper(symbol);
  return entry !== null && entry.mode === OBJC_HELPER_MODE.ARC_RELEASE;
}

/** Return the WASM `hex_verify_field_access_batch` helperId for `symbol` (0 if none). */
export function wasmHelperIdForSymbol(symbol) {
  const entry = lookupObjcHelper(symbol);
  return entry ? entry.helperId : WASM_HELPER_ID.NONE;
}
