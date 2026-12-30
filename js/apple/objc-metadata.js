/* Extended Objective-C runtime metadata. */
import { pagedReader, sanitizePointer, decodeMethodListHeader, resolveRelativeMethodSelectorAddress, resolveObjcPointerBytes, validateObjcSelectorTypeArity, isSuspiciousMethodImp } from '../objc-legacy.js';

const PTR = 8;
const NAME_READ_INITIAL = 256;
const NAME_READ_MAX = 8192;
const MAX_PROTOCOLS = 20000;
const MAX_CATEGORIES = 20000;
const MAX_METHODS = 60000;
const PROTOCOL_FIXED_SIZE = 72;
const PROTOCOL_CLASS_PROPERTIES_OFFSET = 88;
const PROTOCOL_CLASS_PROPERTIES_END = 96;

// #8691 — one aggregate resource ceiling per parseObjcExtendedMetadata() run.
// The per-list count caps (MAX_METHODS/PROTOCOLS/CATEGORIES) bound each loop
// independently, so attacker-controlled but structurally valid metadata can
// amplify repeated selector/type bytes and sharded sub-cap lists into an
// unbounded retained JS graph. These ceilings account total decoded string
// bytes, retained records, and an estimated-output bound across the whole
// parse; exhaustion is sticky and forces complete:false. They are deliberately
// far above realistic extended-metadata (protocol/category) volumes and are
// caller-tunable so they do not solve the problem by lowering MAX_METHODS.
const DEFAULT_MAX_OBJC_EXTENDED_RECORDS = 20000;
const DEFAULT_MAX_OBJC_EXTENDED_STRING_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_OBJC_EXTENDED_OUTPUT_BYTES = 64 * 1024 * 1024;
const OBJC_RECORD_OUTPUT_ESTIMATE = 512;

function objcBudgetInteger(value, fallback) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return fallback;
  return value;
}

function createExtendedObjcBudget(opts = {}) {
  const maxRecords = objcBudgetInteger(opts.maxObjcExtendedRecords, DEFAULT_MAX_OBJC_EXTENDED_RECORDS);
  const maxStringBytes = objcBudgetInteger(opts.maxObjcExtendedStringBytes, DEFAULT_MAX_OBJC_EXTENDED_STRING_BYTES);
  const maxOutputBytes = objcBudgetInteger(opts.maxObjcExtendedOutputBytes, DEFAULT_MAX_OBJC_EXTENDED_OUTPUT_BYTES);
  const budget = {
    records: 0,
    tableSlots: 0,
    stringBytes: 0,
    outputBytes: 0,
    exhausted: false,
    reason: null,
    _stop(reason) {
      if (!this.exhausted) {
        this.exhausted = true;
        this.reason = reason;
      }
    },
    chargeRecords(amount = 1) {
      if (this.exhausted) return false;
      this.records += amount;
      this.outputBytes += amount * OBJC_RECORD_OUTPUT_ESTIMATE;
      if (this.records > maxRecords) { this._stop('objc-extended-metadata-record-budget'); return false; }
      if (this.outputBytes > maxOutputBytes) { this._stop('objc-extended-metadata-output-budget'); return false; }
      return true;
    },
    chargeTableSlots(amount = 1) {
      if (this.exhausted) return false;
      this.tableSlots += amount;
      this.outputBytes += amount * OBJC_RECORD_OUTPUT_ESTIMATE;
      if (this.tableSlots > maxRecords) { this._stop('objc-extended-metadata-record-budget'); return false; }
      if (this.outputBytes > maxOutputBytes) { this._stop('objc-extended-metadata-output-budget'); return false; }
      return true;
    },
    chargeStringBytes(amount) {
      this.stringBytes += amount;
      this.outputBytes += amount;
      if (this.stringBytes > maxStringBytes) { this._stop('objc-extended-metadata-output-budget'); return false; }
      if (this.outputBytes > maxOutputBytes) { this._stop('objc-extended-metadata-output-budget'); return false; }
      return true;
    },
  };
  return { budget, strings: new Map(), names: new Map(), pointerFailures:{ exceptions:0, unresolved:0 } };
}

function extendedObjcContext(get) { return get ? get.__objcExtended || null : null; }

function u32(b, o = 0) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
function i32(b, o = 0) { return u32(b, o) | 0; }
function u64(b, o = 0) { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]); return v; }

// Native pointer ABI for the extended (protocol/category) parser. The legacy
// parser owns the resolution so both surfaces cannot disagree (#8280).
function pointerBytesOf(get) { return get?.pointerBytes === 4 ? 4 : PTR; }
function readWord(get, buffer, offset) {
  return pointerBytesOf(get) === 4 ? BigInt(u32(buffer, offset)) : u64(buffer, offset);
}

// protocol_t / category_t layouts for a native pointer width. ILP32 keeps the
// same field order with 4-byte pointer fields (and 8-byte-aligned uint32 pairs
// collapse to their natural offset).
function protocolLayout(pointerBytes) {
  const ilp32 = pointerBytes === 4;
  return {
    pointerBytes,
    name:pointerBytes,
    protocols:pointerBytes * 2,
    instanceMethods:pointerBytes * 3,
    classMethods:pointerBytes * 4,
    optionalInstanceMethods:pointerBytes * 5,
    optionalClassMethods:pointerBytes * 6,
    instanceProperties:pointerBytes * 7,
    sizeField:pointerBytes * 8,
    classProperties:ilp32 ? 48 : 88,
    classPropertiesEnd:ilp32 ? 52 : 96,
    fixedSize:ilp32 ? 40 : 72,
    prefixReadBytes:ilp32 ? 32 : 64,
    prefixRequiredBytes:ilp32 ? 28 : 56,
    prefixCompleteBytes:ilp32 ? 32 : 64,
  };
}
function categoryLayout(pointerBytes) {
  const ilp32 = pointerBytes === 4;
  return {
    pointerBytes,
    name:0,
    cls:pointerBytes,
    instanceMethods:pointerBytes * 2,
    classMethods:pointerBytes * 3,
    protocols:pointerBytes * 4,
    instanceProperties:pointerBytes * 5,
    classProperties:pointerBytes * 6,
    readBytes:ilp32 ? 28 : 56,
    requiredBytes:ilp32 ? 24 : 48,
  };
}

async function decodedPointer(get, raw, storageAddress = null, deferMiss = false) {
  if (!raw) return null;
  // REG-OBJC-POINTER-FAILURE (tests/phase12/apple/issue-8691-objc-extended-metadata-budget.test.mjs):
  // a thrown decoder at protocol slot 0x100 is distinct from a zero field
  // or a nonzero reference that may still be resolved through a dyld bind.
  const failures = extendedObjcContext(get)?.pointerFailures;
  try {
    const address = typeof get.resolvePointer === 'function'
      ? pointerTableAddress(await get.resolvePointer(raw, { address:storageAddress, imageBase:get.base }))
      : sanitizePointer(raw, get.base, get.pointerFormat);
    if (address == null && failures && !deferMiss) failures.unresolved++;
    return address;
  } catch (error) {
    if (isCancellationError(error)) throw error;
    if (failures) failures.exceptions++;
    return null;
  }
}

async function ptr(get, addr) { const b = await get(addr, pointerBytesOf(get)); return b ? decodedPointer(get, readWord(get, b, 0), addr) : null; }

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

async function decodeCString(get, addr) {
  for (let want = NAME_READ_INITIAL; want <= NAME_READ_MAX; want *= 2) {
    const b = await get(addr, Math.min(want, NAME_READ_MAX), true);
    if (!b || !b.length) return null;
    const end = b.indexOf(0);
    if (end >= 0) {
      if (!end) return null;
      const bytes = b.subarray(0, end);
      try {
        const text = UTF8_FATAL_DECODER.decode(bytes);
        return /[\u0000-\u001f\u007f]/u.test(text) ? null : text;
      } catch { return null; }
    }
    if (b.length < Math.min(want, NAME_READ_MAX) || want >= NAME_READ_MAX) return null;
  }
  return null;
}

// #8691 — canonical C-string decode memoized by resolved address for the
// lifetime of one extended parse. Repeated selector/type pointers therefore
// scan/decode once and share a single interned string, while still charging the
// decoded bytes against the parse-wide budget on first use.
async function cstring(get, addr) {
  if (addr == null) return null;
  const ctx = extendedObjcContext(get);
  if (!ctx) return decodeCString(get, addr);
  const key = typeof addr === 'bigint' ? addr.toString() : String(addr);
  if (ctx.strings.has(key)) return ctx.strings.get(key);
  const text = await decodeCString(get, addr);
  if (typeof text === 'string') {
    ctx.budget.chargeStringBytes(text.length);
    ctx.strings.set(key, text);
  }
  return text;
}

function internObjcName(ctx, raw) {
  if (!ctx) return raw;
  let interned = ctx.names.get(raw);
  if (interned === undefined) {
    interned = raw;
    ctx.names.set(raw, raw);
    ctx.budget.chargeStringBytes(raw.length);
  }
  return interned;
}

function emptyListCompleteness(present = false) {
  return { present, declared: 0, scanned: 0, parsed: 0, capped: false, unreadableEntries: 0, invalidEntries: 0, complete: !present };
}

async function methodList(get, listAddr, owner, classMethod, source, opts = {}) {
  const items = [];
  const ctx = extendedObjcContext(get);
  if (ctx?.budget.exhausted) {
    return { items, completeness: { present: listAddr != null, declared: 0, scanned: 0, parsed: 0, capped: false, unreadableEntries: 0, invalidEntries: 0, budgetExhausted: true, reason: ctx.budget.reason, complete: false } };
  }
  if (listAddr == null) return { items, completeness: { ...emptyListCompleteness(false), complete: true } };
  if (opts?.signal?.aborted) return { items, completeness: { ...emptyListCompleteness(true), complete: false } };
  const h = await get(listAddr, 8);
  if (!h || h.length < 8) return { items, completeness: { ...emptyListCompleteness(true), unreadableEntries: 1, complete: false } };
  const rawEntsize = u32(h, 0), declared = u32(h, 4);
  if (!declared) return { items, completeness: { ...emptyListCompleteness(true), complete: !opts?.signal?.aborted } };
  if (declared > MAX_METHODS) {
    return { items, completeness: { present: true, declared, scanned: 0, parsed: 0, capped: true, unreadableEntries: 0, invalidEntries: 0, complete: false } };
  }
  const { relative, directSelector, stride } = decodeMethodListHeader(rawEntsize);
  const pointerBytes = pointerBytesOf(get);
  const entryWidth = relative ? 12 : pointerBytes * 3;
  if (stride < entryWidth) {
    return { items, completeness: { present: true, declared, scanned: 0, parsed: 0, capped: false, unreadableEntries: 0, invalidEntries: declared, complete: false } };
  }
  let scanned = 0, unreadableEntries = 0, invalidEntries = 0, budgetExhausted = false;
  const reasons = [];
  const addReason = (reason) => { if (reason && !reasons.includes(reason)) reasons.push(reason); };
  const concrete = source !== 'protocol' && source !== 'protocol-optional';
  for (let i = 0; i < declared; i++) {
    if (opts?.signal?.aborted) break;
    if (ctx?.budget.exhausted) { budgetExhausted = true; break; }
    if ((i & 63) === 0 && i > 0) {
      await new Promise((r) => setTimeout(r, 0));
      if (opts?.signal?.aborted) break;
      if (ctx?.budget.exhausted) { budgetExhausted = true; break; }
    }
    if (ctx && !ctx.budget.chargeRecords(1)) { budgetExhausted = true; break; }
    const at = listAddr + 8n + BigInt(i * stride);
    const b = await get(at, entryWidth);
    if (!b || b.length < entryWidth) { unreadableEntries++; break; }
    scanned++;
    let nameAddr = null, typeAddr = null, imp = null;
    let hasTypes = false, missingImp = false;
    if (relative) {
      const nameOffset = i32(b, 0);
      const typesOffset = i32(b, 4);
      const impOffset = i32(b, 8);
      if (nameOffset === 0) { invalidEntries++; addReason('method-selector-unresolved'); continue; }
      const nameTarget = at + BigInt(nameOffset);
      nameAddr = await resolveRelativeMethodSelectorAddress(
        directSelector,
        nameTarget,
        (addr) => ptr(get, addr),
      );
      if (nameAddr == null) { invalidEntries++; addReason('method-selector-unresolved'); continue; }
      hasTypes = typesOffset !== 0;
      typeAddr = hasTypes ? at + 4n + BigInt(typesOffset) : null;
      imp = impOffset !== 0 ? at + 8n + BigInt(impOffset) : null;
    } else {
      nameAddr = await decodedPointer(get, readWord(get, b, 0), at);
      const rawTypes = readWord(get, b, pointerBytes), rawImp = readWord(get, b, pointerBytes * 2);
      hasTypes = rawTypes !== 0n;
      typeAddr = await decodedPointer(get, rawTypes, at + BigInt(pointerBytes));
      imp = await decodedPointer(get, rawImp, at + BigInt(pointerBytes * 2));
      missingImp = concrete && rawImp !== 0n && imp == null;
    }
    const sel = await cstring(get, nameAddr);
    if (!sel) { invalidEntries++; addReason('method-selector-invalid'); continue; }
    const types = await cstring(get, typeAddr);
    if (get.strictSelectorArity === true) {
      const arityCheck = validateObjcSelectorTypeArity(sel, types);
      if (!arityCheck.ok) { invalidEntries++; addReason(arityCheck.reason); continue; }
    }
    let implementationProven = false, implementationValidationReason = null;
    let invalid = (hasTypes && !types) || missingImp;
    if (concrete) {
      let proof = null;
      if (imp != null && typeof get.validateImplementation === 'function') {
        try {
          proof = await get.validateImplementation(imp);
          implementationProven = proof === true || proof?.ok === true;
          if (!implementationProven) implementationValidationReason = proof?.reason || 'method-imp-not-executable';
        } catch {
          implementationValidationReason = 'method-imp-validation-error';
        }
      } else if (imp != null && !get.requireImplementationProof) {
        implementationProven = true;
      }
      const impCheck = isSuspiciousMethodImp(get, imp, proof);
      if (impCheck.suspicious) {
        implementationProven = false;
        implementationValidationReason = impCheck.reason;
        if (get.requireImplementationProof) {
          invalidEntries++;
          addReason(impCheck.reason);
          continue;
        }
      } else if (get.requireImplementationProof && !implementationProven) {
        invalid = true;
        addReason(implementationValidationReason || 'method-imp-unproven');
      }
    }
    // REG-T3-OBJC-FIELD (tests/phase12/apple/issue-8691-objc-extended-metadata-budget.test.mjs):
    // retain a readable selector but count its missing nonzero type once.
    if (hasTypes && !types) addReason('method-types-unresolved');
    if (missingImp) addReason('method-imp-unresolved');
    if (invalid) invalidEntries++;
    // #8691 — reserve retained output before allocating the per-record object so a
    // sub-cap list cannot amplify the parse-wide ceiling; the derived display name
    // is interned so shared selector/owner combinations do not re-materialize.
    const displayName = internObjcName(ctx, owner ? `${classMethod ? '+' : '-'}[${owner} ${sel}]` : sel);
    // REG-OBJC-IMP-XREF (ui-objc-references.test.mjs): protocol requirements
    // have no implementation. Keep the source slot only for a concrete method.
    const impField = concrete ? at + BigInt(relative ? 8 : pointerBytes * 2) : null;
    items.push({ sel, selector: sel, types, addr: imp, imp, impField, className: owner || null, classMethod: !!classMethod, source, kind: classMethod ? '+' : '-', name: displayName, implementationProven, implementationValidationReason });
  }
  return {
    items,
    completeness: {
      present: true,
      declared,
      scanned,
      parsed: items.length,
      capped: false,
      unreadableEntries,
      invalidEntries,
      ...(reasons.length ? { reasons } : {}),
      ...(budgetExhausted ? { budgetExhausted: true, reason: ctx.budget.reason } : {}),
      complete: !opts?.signal?.aborted && !budgetExhausted && unreadableEntries === 0 && invalidEntries === 0 && scanned === declared && items.length === declared,
    },
  };
}

async function protocolName(get, address) {
  if (address == null) return null;
  const pointerBytes = pointerBytesOf(get);
  const b = await get(address, pointerBytes * 2);
  if (!b) return null;
  return cstring(get, await decodedPointer(get, readWord(get, b, pointerBytes), address + BigInt(pointerBytes)));
}
async function protocolRefs(get, listAddr, opts = {}) {
  const items = [];
  const ctx = extendedObjcContext(get);
  if (ctx?.budget.exhausted) {
    return { items, completeness: { present: listAddr != null, declared: 0, scanned: 0, parsed: 0, capped: false, unreadableEntries: 0, invalidEntries: 0, budgetExhausted: true, reason: ctx.budget.reason, complete: false } };
  }
  if (listAddr == null) return { items, completeness: { ...emptyListCompleteness(false), complete: true } };
  if (opts?.signal?.aborted) return { items, completeness: { ...emptyListCompleteness(true), complete: false } };
  const pointerBytes = pointerBytesOf(get);
  const h = await get(listAddr, pointerBytes);
  if (!h || h.length < pointerBytes) return { items, completeness: { ...emptyListCompleteness(true), unreadableEntries: 1, complete: false } };
  const count64 = readWord(get, h, 0);
  if (count64 > 4096n) {
    return { items, completeness: { present: true, declared: count64 <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(count64) : null, scanned: 0, parsed: 0, capped: true, unreadableEntries: 0, invalidEntries: 0, complete: false } };
  }
  const declared = Number(count64);
  let scanned = 0, unreadableEntries = 0, invalidEntries = 0, budgetExhausted = false;
  for (let i = 0; i < declared; i++) {
    if (opts?.signal?.aborted) break;
    if (ctx?.budget.exhausted) { budgetExhausted = true; break; }
    if ((i & 63) === 0 && i > 0) {
      await new Promise((r) => setTimeout(r, 0));
      if (opts?.signal?.aborted) break;
      if (ctx?.budget.exhausted) { budgetExhausted = true; break; }
    }
    const slot = listAddr + BigInt(pointerBytes) + BigInt(i * pointerBytes);
    const raw = await get(slot, pointerBytes);
    if (!raw || raw.length < pointerBytes) { unreadableEntries++; continue; }
    scanned++;
    const address = await decodedPointer(get, readWord(get, raw, 0), slot);
    if (address == null) { invalidEntries++; continue; }
    const name = await protocolName(get, address);
    if (!name) { invalidEntries++; continue; }
    if (ctx && !ctx.budget.chargeRecords(1)) { budgetExhausted = true; break; }
    items.push({ name, address });
  }
  return {
    items,
    completeness: {
      present: true,
      declared,
      scanned,
      parsed: items.length,
      capped: false,
      unreadableEntries,
      invalidEntries,
      ...(budgetExhausted ? { budgetExhausted: true, reason: ctx.budget.reason } : {}),
      complete: !opts?.signal?.aborted && !budgetExhausted && unreadableEntries === 0 && invalidEntries === 0 && scanned === declared && items.length === declared,
    },
  };
}

const invalidFieldList = () => ({ items: [], completeness: { ...emptyListCompleteness(true), invalidEntries: 1, complete: false } });

function pointerFieldDecoder(get, b, address) {
  return async (offset) => {
    const raw = readWord(get, b, offset);
    const decoded = await decodedPointer(get, raw, address + BigInt(offset));
    return { raw, decoded, failed: raw !== 0n && decoded == null };
  };
}

async function parseProtocol(get, address, opts = {}) {
  if (opts?.signal?.aborted) return null;
  const L = protocolLayout(pointerBytesOf(get));
  const b = await get(address, L.prefixReadBytes, true); if (!b || b.length < L.prefixRequiredBytes) return null;
  const sizeLayout = await get(address + BigInt(L.sizeField), 8, true);
  const sizeReadable = !!sizeLayout && sizeLayout.length >= 4;
  const flagsReadable = !!sizeLayout && sizeLayout.length >= 8;
  const size = sizeReadable ? u32(sizeLayout, 0) : null;
  const flags = flagsReadable ? u32(sizeLayout, 4) : null;
  const prefixComplete = b.length >= L.prefixCompleteBytes;
  let layoutComplete = flagsReadable && size >= L.fixedSize && prefixComplete;
  let classPropertiesAddress = null;
  const classPropertiesDeclared = size != null && size > L.classProperties;
  if (classPropertiesDeclared) {
    if (size < L.classPropertiesEnd) {
      layoutComplete = false;
    } else {
      const field = await get(address + BigInt(L.classProperties), L.pointerBytes, true);
      if (!field || field.length < L.pointerBytes) {
        layoutComplete = false;
      } else {
        const rawClassProperties = readWord(get, field, 0);
        classPropertiesAddress = await decodedPointer(get, rawClassProperties, address + BigInt(L.classProperties));
        if (rawClassProperties !== 0n && classPropertiesAddress == null) layoutComplete = false;
      }
    }
  }
  const decodeField = pointerFieldDecoder(get, b, address);
  const nameField = await decodeField(L.name);
  const name = await cstring(get, nameField.decoded); if (!name) return null;
  const protocolsField = await decodeField(L.protocols);
  const instanceMethodsField = await decodeField(L.instanceMethods);
  const classMethodsField = await decodeField(L.classMethods);
  const optInstanceMethodsField = await decodeField(L.optionalInstanceMethods);
  const optClassMethodsField = await decodeField(L.optionalClassMethods);
  const instancePropertiesField = prefixComplete ? await decodeField(L.instanceProperties) : { raw: 0n, decoded: null, failed: false };
  if (protocolsField.failed || instanceMethodsField.failed || classMethodsField.failed || optInstanceMethodsField.failed || optClassMethodsField.failed || instancePropertiesField.failed) {
    layoutComplete = false;
  }
  const inherited = protocolsField.failed ? invalidFieldList() : await protocolRefs(get, protocolsField.decoded, opts);
  const methods = instanceMethodsField.failed ? invalidFieldList() : await methodList(get, instanceMethodsField.decoded, name, false, 'protocol', opts);
  const classMethods = classMethodsField.failed ? invalidFieldList() : await methodList(get, classMethodsField.decoded, name, true, 'protocol', opts);
  const optionalInstanceMethods = optInstanceMethodsField.failed ? invalidFieldList() : await methodList(get, optInstanceMethodsField.decoded, name, false, 'protocol-optional', opts);
  const optionalClassMethods = optClassMethodsField.failed ? invalidFieldList() : await methodList(get, optClassMethodsField.decoded, name, true, 'protocol-optional', opts);
  const methodCompleteness = {
    instanceMethods: methods.completeness,
    classMethods: classMethods.completeness,
    optionalInstanceMethods: optionalInstanceMethods.completeness,
    optionalClassMethods: optionalClassMethods.completeness,
  };
  const completeness = { methods: methodCompleteness, protocols: inherited.completeness, complete: !opts?.signal?.aborted && layoutComplete && inherited.completeness.complete && Object.values(methodCompleteness).every((x) => x.complete === true) };
  return { runtime: 'objc', kind: 'protocol', address, name, size, flags, protocols: inherited.items, methods: methods.items, instanceMethods: methods.items, classMethods: classMethods.items, optionalInstanceMethods: optionalInstanceMethods.items, optionalClassMethods: optionalClassMethods.items, instancePropertiesAddress: instancePropertiesField.decoded, classPropertiesAddress, completeness };
}

function canonicalExternalClassName(name) {
  if (typeof name !== 'string') return null;
  const m = /^_OBJC_CLASS_\$_([A-Za-z_][A-Za-z0-9_]*)$/.exec(name);
  return m ? m[1] : null;
}

function classNameFromReference(value) {
  if (typeof value === 'string') {
    const canonical = canonicalExternalClassName(value);
    if (canonical) return canonical;
    const plain = value.trim();
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(plain) ? plain : null;
  }
  if (!value || typeof value !== 'object') return null;
  if (value.complete !== undefined && value.complete !== true) return null;
  if (value.completeness && typeof value.completeness === 'object'
    && value.completeness.complete !== undefined && value.completeness.complete !== true) return null;
  const candidate = value.className ?? value.targetClass ?? value.target ?? value.name;
  return typeof candidate === 'string' ? classNameFromReference(candidate) : null;
}

function classNameFromBinding(value) {
  const rawName = typeof value === 'string'
    ? value
    : value && typeof value === 'object'
      ? (value.name ?? value.symbol ?? value.import ?? null)
      : null;
  return canonicalExternalClassName(rawName);
}

async function resolveExternalCategoryClassName(get, storageAddress, raw) {
  if (get == null || storageAddress == null) return null;
  if (typeof get.resolveClassReference === 'function') {
    try {
      const resolved = await get.resolveClassReference(storageAddress);
      const className = classNameFromReference(resolved);
      if (className) return className;
    } catch { /* fail closed */ }
  }
  const bindingAt = typeof get.bindingAt === 'function' ? get.bindingAt : null;
  if (!bindingAt) return null;
  let binding = null;
  try { binding = await bindingAt(storageAddress, raw); } catch { return null; }
  if (!binding) return null;
  if (typeof binding === 'object' && binding.complete !== true) return null;
  return classNameFromBinding(binding);
}

function collectCategoryBindImports(sections, opts) {
  const out = [];
  for (const src of [opts?.binaryImage, sections?.binaryImage, opts, sections]) {
    const imports = src?.imports;
    if (Array.isArray(imports)) { for (let i = 0; i < imports.length; i++) out.push(imports[i]); }
  }
  return out;
}

function categoryBindImportsAreComplete(sections, opts) {
  for (const src of [opts?.binaryImage, sections?.binaryImage, opts, sections]) {
    const imports = src?.imports;
    if (!Array.isArray(imports) || imports.length === 0) continue;
    const chainedFixups = src?.metadata?.chainedFixups;
    if (!chainedFixups || typeof chainedFixups !== 'object'
      || chainedFixups.complete !== true
      || chainedFixups.importsComplete !== true
      || chainedFixups.bindingSitesComplete !== true) return false;
  }
  return true;
}

function buildBindingAtFromImports(imports) {
  const byAddress = new Map();
  for (const imp of imports) {
    if (!imp || typeof imp.name !== 'string' || !Array.isArray(imp.sites)) continue;
    for (const site of imp.sites) {
      try {
        if (site?.address == null) continue;
        const key = BigInt(site.address).toString();
        const binding = { name: imp.name, complete: true };
        if (!byAddress.has(key)) byAddress.set(key, binding);
        else if (byAddress.get(key)?.name !== imp.name) byAddress.set(key, null);
      } catch { /* ignore malformed site address */ }
    }
  }
  return (address) => {
    try { return byAddress.get(BigInt(address).toString()) || null; }
    catch { return null; }
  };
}

async function parseCategory(get, address, classByAddress, opts = {}) {
  if (opts?.signal?.aborted) return null;
  const L = categoryLayout(pointerBytesOf(get));
  const b = await get(address, L.readBytes, true); if (!b || b.length < L.requiredBytes) return null;
  const decodeField = pointerFieldDecoder(get, b, address);
  const nameField = await decodeField(L.name);
  const name = await cstring(get, nameField.decoded); if (!name) return null;
  const rawClassPointer = readWord(get, b, L.cls);
  const classAddress = await decodedPointer(get, rawClassPointer, address + BigInt(L.cls), true);
  const target = classAddress != null ? classByAddress.get(classAddress.toString()) : null;
  let className = target?.name || null;
  // Keep numeric pointer decoding fail-closed. Symbolic recovery is only
  // considered for a non-zero pointer that the numeric resolver identified as
  // an unresolved bind, never for an unknown ordinary address or null pointer.
  if (!className && classAddress == null && rawClassPointer !== 0n) {
    const external = await resolveExternalCategoryClassName(get, address + BigInt(L.cls), rawClassPointer);
    if (external) className = external;
  }
  const instanceMethodsField = await decodeField(L.instanceMethods);
  const classMethodsField = await decodeField(L.classMethods);
  const protocolsField = await decodeField(L.protocols);
  const instancePropertiesField = await decodeField(L.instanceProperties);
  const classPropertiesField = b.length >= L.readBytes ? await decodeField(L.classProperties) : { raw: 0n, decoded: null, failed: false };
  // REG-T3-OBJC-FIELD (tests/issue-6085-category-external-class.mjs):
  // an external NSString bind satisfies the class field without a local VA.
  // REG-T3-ZERO-CLASS (tests/issue-6085-category-external-class.mjs):
  // cls=0 cannot prove an owner. Keep the methods but flag the category
  // as incomplete, even when all implementations are executable.
  // REG-T3-MAPPED-CLASS (tests/issue-6085-category-external-class.mjs):
  // a decoded 0x4000 absent from the class index is still an unknown
  // owner. Retain the address and methods in a partial category.
  // #2374 (tests/objc-issues-2373-2374-2375.test.mjs): a name-only
  // category references no owner and has no members to associate with one.
  const hasMembers = [instanceMethodsField, classMethodsField, protocolsField,
    instancePropertiesField, classPropertiesField].some(field => field.raw !== 0n);
  const missingClass = !className && (rawClassPointer !== 0n || hasMembers);
  const failures = extendedObjcContext(get)?.pointerFailures;
  if (missingClass && failures) failures.unresolved++;
  const layoutComplete = !(missingClass || instanceMethodsField.failed || classMethodsField.failed || protocolsField.failed || instancePropertiesField.failed || classPropertiesField.failed);
  const methods = instanceMethodsField.failed ? invalidFieldList() : await methodList(get, instanceMethodsField.decoded, className, false, 'category', opts);
  const classMethods = classMethodsField.failed ? invalidFieldList() : await methodList(get, classMethodsField.decoded, className, true, 'category', opts);
  const protocols = protocolsField.failed ? invalidFieldList() : await protocolRefs(get, protocolsField.decoded, opts);
  const methodCompleteness = { instanceMethods: methods.completeness, classMethods: classMethods.completeness };
  const completeness = { methods: methodCompleteness, protocols: protocols.completeness, complete: !opts?.signal?.aborted && layoutComplete && protocols.completeness.complete && Object.values(methodCompleteness).every((x) => x.complete === true) };
  return { runtime: 'objc', kind: 'category', address, name, classAddress, className, targetClass: className, target: className, methods: methods.items, instanceMethods: methods.items, classMethods: classMethods.items, protocols: protocols.items, instancePropertiesAddress: instancePropertiesField.decoded, classPropertiesAddress: classPropertiesField.decoded, completeness };
}

function pointerTableSize(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  return null;
}
function pointerTableAddress(value) {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value.trim())) return BigInt(value.trim());
  return null;
}
function isCancellationError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}
async function pointerTable(get, range, budget, parse, opts = {}) {
  const items = [];
  if (!range) {
    return { items, completeness: { present: false, declared: 0, scanned: 0, parsed: 0, capped: false, unreadableSlots: 0, invalidEntries: 0, incompleteItems: 0, misalignedBytes: 0, sizeValid: true, complete: true } };
  }
  const size = pointerTableSize(range.size);
  const base = pointerTableAddress(range.vmAddr);
  if (size == null || base == null) {
    return { items, completeness: { present: true, declared: 0, scanned: 0, parsed: 0, capped: false, unreadableSlots: 0, invalidEntries: 1, incompleteItems: 0, misalignedBytes: null, sizeValid: false, complete: false } };
  }
  if (size === 0) {
    return { items, completeness: { present: false, declared: 0, scanned: 0, parsed: 0, capped: false, unreadableSlots: 0, invalidEntries: 0, incompleteItems: 0, misalignedBytes: 0, sizeValid: true, complete: true } };
  }
  const pointerBytes = pointerBytesOf(get);
  const ctx = extendedObjcContext(get);
  const sizeValid = true;
  const misalignedBytes = sizeValid ? size % pointerBytes : null;
  const declared = sizeValid ? Math.floor(size / pointerBytes) : 0;
  const count = Math.min(declared, budget);
  let scanned = 0, unreadableSlots = 0, invalidEntries = 0, incompleteItems = 0, budgetExhausted = false;
  for (let i = 0; i < count; i++) {
    if (opts?.signal?.aborted) break;
    if (ctx?.budget.exhausted) { budgetExhausted = true; break; }
    if ((i & 63) === 0 && i > 0) {
      await new Promise((r) => setTimeout(r, 0));
      if (opts?.signal?.aborted) break;
      if (ctx?.budget.exhausted) { budgetExhausted = true; break; }
    }
    if (ctx && !ctx.budget.chargeTableSlots(1)) { budgetExhausted = true; break; }
    const slot = base + BigInt(i * pointerBytes);
    const raw = await get(slot, pointerBytes);
    if (!raw || raw.length < pointerBytes) {
      unreadableSlots++;
      continue;
    }
    scanned++;
    const address = await decodedPointer(get, readWord(get, raw, 0), slot);
    if (address == null) {
      invalidEntries++;
      continue;
    }
    try {
      const item = await parse(address);
      if (item) {
        items.push(item);
        if (item.completeness?.complete === false) incompleteItems++;
      } else if (!ctx?.budget.exhausted) {
        invalidEntries++;
      }
      if (ctx?.budget.exhausted) { budgetExhausted = true; break; }
    } catch (error) {
      if (isCancellationError(error)) throw error;
      invalidEntries++;
    }
  }
  if (ctx?.budget.exhausted) budgetExhausted = true;
  const capped = declared > budget;
  const complete = !budgetExhausted && sizeValid && misalignedBytes === 0 && !capped && unreadableSlots === 0 && invalidEntries === 0 && incompleteItems === 0 && items.length === scanned && scanned === declared && !opts?.signal?.aborted;
  return { items, completeness: { present: true, declared, scanned, parsed: items.length, capped, unreadableSlots, invalidEntries, incompleteItems, misalignedBytes, sizeValid, ...(budgetExhausted ? { budgetExhausted: true, reason: ctx.budget.reason } : {}), complete } };
}

export async function parseObjcExtendedMetadata(read, sections = {}, opts = {}) {
  const pointerAbi = resolveObjcPointerBytes(opts, sections);
  if (pointerAbi.bytes == null) {
    // A declared but unsupported pointer ABI must not be read as LP64 tables.
    const failedRange = (range) => ({
      present: !!range, declared: 0, scanned: 0, parsed: 0, capped: false,
      unreadableSlots: 0, invalidEntries: 1, incompleteItems: 0,
      misalignedBytes: null, sizeValid: false, complete: false,
    });
    return { runtime: 'objc', protocols: [], categories: [], pointerBytes: null,
      pointerAbiReason: pointerAbi.reason,
      completeness: {
        protocols: failedRange(sections?.protocolList),
        categories: failedRange(sections?.categoryList),
        complete: false,
      } };
  }
  const get = pagedReader(read, opts.pageBytes || 65536, opts.maxPages || 96, { signal: opts?.signal });
  // #8691 — one shared aggregate budget + canonical C-string interning table for
  // the whole parse, threaded via the reader so every nested list accounts the
  // same ceiling and repeated selector/type addresses decode only once.
  const extendedCtx = createExtendedObjcBudget(opts);
  get.__objcExtended = extendedCtx;
  get.pointerBytes = pointerAbi.bytes;
  get.base = opts.imageBase == null ? null : pointerTableAddress(opts.imageBase);
  get.pointerFormat = opts.pointerFormat ?? sections?.pointerFormat ?? sections?.pointer_format ?? null;
  get.resolvePointer = opts.resolvePointer || opts.binaryImage?.resolvePointer || opts.binaryImage?.decodePointer || null;
  get.validateImplementation = typeof opts.validateImplementation === 'function' ? opts.validateImplementation : null;
  get.requireImplementationProof = opts.requireImplementationProof === true;
  get.executableRanges = Array.isArray(sections?.executableRanges)
    ? sections.executableRanges
    : (Array.isArray(opts?.executableRanges) ? opts.executableRanges : null);
  get.knownFunctionStarts = opts?.knownFunctionStarts instanceof Set ? opts.knownFunctionStarts : null;
  get.requireFunctionStartProof = opts?.requireFunctionStartProof === true;
  get.strictSelectorArity = opts?.strictSelectorArity === true;
  if (typeof opts.resolveClassReference === 'function') get.resolveClassReference = opts.resolveClassReference;
  else if (typeof sections?.resolveClassReference === 'function') get.resolveClassReference = sections.resolveClassReference;
  else if (typeof opts.binaryImage?.resolveClassReference === 'function') get.resolveClassReference = opts.binaryImage.resolveClassReference;
  else if (typeof sections?.binaryImage?.resolveClassReference === 'function') get.resolveClassReference = sections.binaryImage.resolveClassReference;
  if (typeof opts.bindingAt === 'function') get.bindingAt = opts.bindingAt;
  else if (typeof sections?.bindingAt === 'function') get.bindingAt = sections.bindingAt;
  else {
    const bindImports = collectCategoryBindImports(sections, opts);
    if (bindImports.length && categoryBindImportsAreComplete(sections, opts)) {
      get.bindingAt = buildBindingAtFromImports(bindImports);
    }
  }
  const classByAddress = new Map(
    (Array.isArray(opts.classes) ? opts.classes : [])
      .map((c) => [pointerTableAddress(c?.addr), c])
      .filter(([address]) => address != null)
      .map(([address, c]) => [address.toString(), c]),
  );
  const protocolTable = await pointerTable(get, sections.protocolList, MAX_PROTOCOLS, (address) => parseProtocol(get, address, opts), opts);
  const categoryTable = await pointerTable(get, sections.categoryList, MAX_CATEGORIES, (address) => parseCategory(get, address, classByAddress, opts), opts);
  const budgetExhausted = extendedCtx.budget.exhausted;
  const { pointerFailures } = extendedCtx;
  const completeness = {
    protocols: protocolTable.completeness,
    categories: categoryTable.completeness,
    ...(budgetExhausted ? { budgetExhausted: true, budgetReason: extendedCtx.budget.reason } : {}),
    ...(pointerFailures.exceptions || pointerFailures.unresolved ? { pointerFailures } : {}),
    complete: !pointerFailures.exceptions && !budgetExhausted && !opts?.signal?.aborted && protocolTable.completeness.complete && categoryTable.completeness.complete,
  };
  return { runtime: 'objc', protocols: protocolTable.items, categories: categoryTable.items, pointerBytes: pointerAbi.bytes, completeness };
}

export { methodList, protocolRefs, parseProtocol, parseCategory };
