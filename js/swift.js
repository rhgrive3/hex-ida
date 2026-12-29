/* Swift ABI metadata intelligence. */
import { pagedReader } from './objc-legacy.js';
import { parseSwiftGenericContext, parseSwiftCaptureSection } from './swift-context.js';
import { demangleSymbol } from './analysis/types/core/symbol-demangler.js';
import { swiftInspectMetadataAccessorBatch } from './core/hex-engine-bridge.js';
import { recordFallback } from './core/wasm-telemetry.js';

const MAX_NAME = 512;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const DEFAULT_BUDGET = 20000;

function u16(b, o = 0) { return b[o] | (b[o + 1] << 8); }
function u32(b, o = 0) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
function i32(b, o = 0) { return u32(b, o) | 0; }
function u64(b, o = 0) { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]); return v; }
function rel(fieldAddress, raw) { return raw ? BigInt(fieldAddress) + BigInt(raw) : null; }

async function exact(read, addr, len) { if (addr == null || len <= 0) return null; const b = await read(BigInt(addr), len); return b && b.length >= len ? b.subarray(0, len) : null; }
function isCancellationError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}
async function cstring(read, addr, max = MAX_NAME) {
  if (addr == null) return null;
  const b = await read(BigInt(addr), max, true); if (!b || !b.length) return null;
  let end = 0;
  for (; end < b.length && b[end]; end++) if (b[end] < 0x20 || b[end] === 0x7f) return null;
  if (!end || end === b.length) return null;
  try { return UTF8_FATAL_DECODER.decode(b.subarray(0, end)); } catch { return null; }
}

// Swift native pointer width is an architectural ABI fact, not a container
// property: arm64_32 is a 64-bit Mach-O file class (MH_MAGIC_64,
// LC_SEGMENT_64, nlist_64) with 4-byte native pointers (watchOS ILP32). Swift
// absolute symbolic references, indirect relative references, and witness-table
// entries are all `sizeof(void*)` words, so a known architecture must never be
// silently parsed with the LP64 default (#8309).
const SWIFT_ARCH_POINTER_BYTES = new Map([
  ['arm64', 8], ['arm64e', 8], ['x86_64', 8], ['x86_64h', 8], ['ppc64', 8],
  ['arm64_32', 4], ['arm', 4], ['armv6', 4], ['armv7', 4], ['armv7s', 4], ['armv7k', 4],
  ['x86', 4], ['i386', 4], ['ppc', 4],
]);

// Strict canonical lookup for a declared architecture. An unrecognized ABI is
// not silently widened to LP64: callers get a typed failure instead.
export function swiftNativePointerBytes(architecture) {
  if (architecture == null) return null;
  const bytes = SWIFT_ARCH_POINTER_BYTES.get(String(architecture).trim().toLowerCase());
  if (bytes == null) throw new TypeError('swift-unknown-pointer-abi');
  return bytes;
}

// Effective pointer width for a parser call: an explicit primitive width wins
// (schema-validated, #5871); otherwise the architecture's ABI width; only a call
// with no ABI information at all falls back to LP64. `null` means the ABI is
// declared but unsupported, so the caller must fail closed instead of reading a
// possibly fabricated 8-byte pointer.
function swiftPointerBytesFor(options = {}) {
  if ((options.pointerBytes ?? options.pointerSize) != null) return canonicalPointerBytes(options);
  if (options.architecture == null) return 8;
  return SWIFT_ARCH_POINTER_BYTES.get(String(options.architecture).trim().toLowerCase()) ?? null;
}

function swiftSymbolicReferencePayloadBytes(kind, pointerBytes = 8) {
  if (kind >= 0x01 && kind <= 0x17) return 4;
  if (kind >= 0x18 && kind <= 0x1f) return pointerBytes === 4 ? 4 : 8;
  return 0;
}

// Pointer width is architectural ABI authority for symbolic reference payloads.
// Only the canonical primitive integers 4 and 8 are accepted (#5871); a
// structured value must never select a different ABI through Number()
// coercion, and an explicit malformed width fails closed instead of falling
// back to the 8-byte default.
function canonicalPointerBytes(options) {
  const raw = options.pointerBytes ?? options.pointerSize;
  if (raw == null) return 8;
  if (raw !== 4 && raw !== 8) throw new TypeError('swift-invalid-pointer-bytes');
  return raw;
}

function pointerResolverFor(options) {
  if (typeof options?.resolvePointer === 'function') return options.resolvePointer;
  const image = options?.binaryImage;
  if (image && typeof image.resolvePointer === 'function') return (raw, ctx) => image.resolvePointer(raw, ctx);
  if (image && typeof image.decodePointer === 'function') return (raw, ctx) => image.decodePointer(raw, ctx);
  return null;
}

function swiftMangledFragment(bytes) {
  if (!bytes.length) return null;
  try { return UTF8_FATAL_DECODER.decode(Uint8Array.from(bytes)); } catch { return null; }
}

export async function readSwiftMangledName(read, address, options = {}) {
  if (address == null || typeof read !== 'function') return { complete:false, reason:'unreadable', text:null, rawBytes:[], fragments:[], symbolicReferences:[] };
  const maxBytes = normalizeBudget(options.maxBytes, MAX_NAME, 4096);
  const pointerBytes = swiftPointerBytesFor(options);
  if (pointerBytes == null) return { complete:false, reason:'unknown-pointer-abi', text:null, rawBytes:[], fragments:[], symbolicReferences:[] };
  let bytes;
  try { bytes = await read(BigInt(address), maxBytes, true); } catch { bytes = null; }
  if (!bytes || !bytes.length) return { complete:false, reason:'unreadable', text:null, rawBytes:[], fragments:[], symbolicReferences:[] };

  const base = BigInt(address), refs = [], fragments = [], fragment = [], paddingOffsets = [];
  let i = 0, terminated = false, relativeReferenceSeen = false, invalidFragmentUtf8 = false;
  const flushFragment = () => {
    if (fragment.length > 0) {
      const text = swiftMangledFragment(fragment);
      if (text == null) invalidFragmentUtf8 = true;
      else if (text) fragments.push(text);
    }
    fragment.length = 0;
  };
  while (i < bytes.length) {
    const byte = bytes[i];
    if (byte === 0) { terminated = true; break; }
    if (byte >= 0x01 && byte <= 0x1f) {
      flushFragment();
      if (options.compilerMetadata !== true) return { complete:false, reason:'symbolic-reference-not-authorized', text:null, rawBytes:Array.from(bytes.subarray(0, i + 1)), fragments, symbolicReferences:refs };
      const payloadBytes = swiftSymbolicReferencePayloadBytes(byte, pointerBytes);
      if (!payloadBytes || i + 1 + payloadBytes > bytes.length) {
        return { complete:false, reason:'symbolic-reference-truncated', text:null, rawBytes:Array.from(bytes.subarray(0, Math.min(bytes.length, i + 1))), fragments, symbolicReferences:refs };
      }
      const payload = bytes.subarray(i + 1, i + 1 + payloadBytes);
      const referenceAddress = base + BigInt(i);
      const relativeFieldAddress = base + BigInt(i + 1);
      let candidateTarget = null, rawTarget = null;
      if (byte <= 0x17) {
        relativeReferenceSeen = true;
        candidateTarget = relativeFieldAddress + BigInt(i32(payload, 0));
      } else {
        rawTarget = payloadBytes === 8 ? u64(payload, 0) : BigInt(u32(payload, 0));
      }
      const resolver = options.resolveSwiftSymbolicReference;
      let resolvedTarget = null;
      if (typeof resolver === 'function') {
        try {
          const resolved = await resolver({ kind:byte, address:referenceAddress, candidateTarget, rawTarget, payloadBytes:Array.from(payload) });
          if (resolved != null) resolvedTarget = BigInt(resolved);
        } catch (error) { if (isCancellationError(error)) throw error; resolvedTarget = null; }
      } else if (byte >= 0x18) {
        const pointerResolver = pointerResolverFor(options);
        if (typeof pointerResolver === 'function') {
          try {
            const resolved = await pointerResolver(rawTarget, { address:relativeFieldAddress, swiftSymbolicReferenceKind:byte });
            if (resolved != null) resolvedTarget = BigInt(resolved);
          } catch (error) { if (isCancellationError(error)) throw error; resolvedTarget = null; }
        }
      }
      refs.push({ kind:byte, address:referenceAddress, relative:byte <= 0x17, payloadBytes:Array.from(payload), candidateTarget, rawTarget, resolvedTarget, resolved:resolvedTarget != null });
      i += 1 + payloadBytes;
      continue;
    }
    if (byte === 0xff) { paddingOffsets.push(i); i++; continue; }
    if (byte < 0x20 || byte === 0x7f) return { complete:false, reason:'invalid-control-byte', text:null, rawBytes:Array.from(bytes.subarray(0, i + 1)), fragments, symbolicReferences:refs };
    fragment.push(byte);
    i++;
  }
  flushFragment();
  if (!terminated) return { complete:false, reason:'unterminated', text:null, rawBytes:Array.from(bytes.subarray(0, i)), fragments, symbolicReferences:refs };
  if (i === 0) return { complete:false, reason:'empty', text:null, rawBytes:[], fragments:[], symbolicReferences:[] };
  if (paddingOffsets.length && !relativeReferenceSeen) return { complete:false, reason:'unexpected-symbolic-padding', text:null, rawBytes:Array.from(bytes.subarray(0, i)), fragments, symbolicReferences:refs };

  const rawBytes = Array.from(bytes.subarray(0, i));
  if (!refs.length) {
    try {
      const text = UTF8_FATAL_DECODER.decode(bytes.subarray(0, i));
      return { complete:true, reason:null, text, rawBytes, fragments:[text], symbolicReferences:[], referencesResolved:true };
    } catch {
      return { complete:false, reason:'invalid-utf8', text:null, rawBytes, fragments, symbolicReferences:[] };
    }
  }
  if (invalidFragmentUtf8) {
    return {
      complete:false, reason:'invalid-utf8', text:null, rawBytes, fragments, symbolicReferences:refs,
      referencesResolved:refs.every((ref) => ref.resolved),
    };
  }
  return {
    complete:true, reason:null, text:null, rawBytes, fragments, symbolicReferences:refs,
    referencesResolved:refs.every((ref) => ref.resolved),
  };
}
function contextKind(flags) { switch (flags & 0x1f) { case 0:return 'module'; case 1:return 'extension'; case 2:return 'anonymous'; case 3:return 'protocol'; case 16:return 'class'; case 17:return 'struct'; case 18:return 'enum'; default:return 'unknown'; } }
/* Section descriptor addresses/sizes come from loader-recovered Mach-O
   metadata, so they must be canonical non-negative values: non-negative
   bigint, non-negative safe integer, or an explicit decimal/hex string.
   Anything else must not reach BigInt(), whose raw SyntaxError would abort
   the whole Swift metadata analysis instead of degrading one scan (#5857). */
function canonicalSectionValue(value) {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^(?:0|[1-9][0-9]*|0x[0-9a-fA-F]+)$/.test(text)) {
      try { return BigInt(text); } catch { return null; }
    }
  }
  return null;
}
function sectionRange(sections, wanted) {
  const list = Array.isArray(sections) ? sections : Object.values(sections || {});
  for (const s of list) { const name = s.section || s.name || s.sectname; if (!wanted.includes(name)) continue; const addr = s.vmAddr ?? s.addr ?? s.address, size = s.size ?? s.declaredSize ?? 0; if (addr != null && size != null) { const addrBig = canonicalSectionValue(addr), sizeBig = canonicalSectionValue(size); if (addrBig == null || sizeBig == null) return { invalid: true, raw: s }; return { addr: addrBig, size: sizeBig, raw: s }; } }
  return null;
}
/*
 * Analysis budgets are coverage authorities. Only primitive finite positive
 * numbers participate; Number() coercion would promote numeric strings,
 * arrays and booleans into real resource limits and silently shrink or grow
 * analysis coverage (#5879). Nullish/unset falls back as before.
 */
function normalizeBudget(value, fallback = DEFAULT_BUDGET, max = 100000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(value), max));
}

/*
 * Nested metadata materializations (FieldDescriptor rows, protocol requirements,
 * vtable entries, witness-table entries) were each capped by an independent
 * per-parent allowance, so nominal types that alias the *same* FieldDescriptor
 * re-read, re-decode and re-retain its full record set once per type. The
 * per-scan limit therefore multiplied against the top-level type budget instead
 * of composing with it (#8726). A parse-wide nested state carries one aggregate
 * record allowance and one address-keyed cache of already-parsed nested
 * materializations; every nested row charged against it either fits or flips the
 * model's completeness to false with a deterministic reason. Callers without a
 * nested state keep the previous per-scan behavior (standalone helper API).
 */
function createSwiftNestedState(budget) {
  return {
    cap: normalizeBudget(budget, DEFAULT_BUDGET, 100000),
    used: 0,
    exhausted: false,
    fieldCache: new Map(),
  };
}
function chargeNestedRows(state, count) {
  if (!state || !(count > 0)) return true;
  if (state.used + count > state.cap) { state.exhausted = true; return false; }
  state.used += count;
  return true;
}
function freezeFieldRows(scan) {
  if (scan.fields) for (const row of scan.fields) {
    if (row.mangledTypeEncoding) Object.freeze(row.mangledTypeEncoding);
    Object.freeze(row);
  }
  Object.freeze(scan.fields);
  Object.freeze(scan.completeness);
  return scan;
}

function inferSwiftAccessorFromDemangled(text, suffixInfo) {
  if (suffixInfo?.accessor) return suffixInfo.accessor;
  if (/^(?:type metadata|nominal type descriptor|full type metadata|protocol conformance|protocol witness table|value witness|method descriptor|reflection metadata)/.test(text)) {
    return 'metadata';
  }
  if (/\.getter\b/.test(text)) return 'getter';
  if (/\.setter\b/.test(text)) return 'setter';
  if (/\.modify\b/.test(text)) return 'modify';
  return null;
}

function extractDemangledComponents(text, fallbackComponents) {
  if (fallbackComponents.length > 0) return fallbackComponents;
  const cleaned = text
    .replace(/^(?:type metadata accessor for |type metadata for |nominal type descriptor for |protocol witness table for |method descriptor for |dispatch thunk of )/, '')
    .split(/[(:<\s]/)[0];
  return cleaned ? cleaned.split('.').filter(Boolean).slice(0, 12) : [];
}

export function demangleSwiftSymbol(symbol) {
  const original = String(symbol || ''), s = original.replace(/^_/, '');
  const isSwiftPrefix = s.startsWith('$s') || s.startsWith('$S') || s.startsWith('$e') || s.startsWith('T0') || original.startsWith('_T0') || original.startsWith('__T0');
  if (!isSwiftPrefix) return { original, demangled: original, parsed: false, partial: null, unsupported: false, components: [] };

  let i = (s.startsWith('$') || s.startsWith('T0')) ? 2 : 0;
  const components = []; let malformed = false;
  while (i < s.length && components.length < 12) {
    const m = s.slice(i).match(/^(\d+)/); if (!m) break;
    const n = Number(m[1]); i += m[1].length;
    if (!(n > 0) || n > 512 || i + n > s.length) { malformed = true; break; }
    components.push(s.slice(i, i + n)); i += n;
  }
  const suffix = s.slice(i), suffixInfo = parseSupportedSwiftSuffix(suffix);

  // Fast-path: use real Apple swiftlang/swift WASM demangler whenever it cleanly parses the symbol.
  if (!malformed) {
    const wasmDemangled = demangleSymbol(original);
    if (wasmDemangled && wasmDemangled !== original) {
      const hasAsync = /\basync\b/.test(wasmDemangled) || suffixInfo.async;
      const hasThrows = /\bthrows\b/.test(wasmDemangled) || suffixInfo.throws;
      return {
        original,
        demangled: wasmDemangled,
        parsed: true,
        partial: null,
        unsupported: false,
        components: extractDemangledComponents(wasmDemangled, components),
        suffix,
        async: hasAsync,
        throws: hasThrows,
        accessor: inferSwiftAccessorFromDemangled(wasmDemangled, suffixInfo),
      };
    }
  }

  const supported = !malformed && components.length > 0 && suffixInfo.supported;
  const partial = components.length ? components.join('.') + (suffixInfo.async ? ' async' : '') + (suffixInfo.throws ? ' throws' : '') : null;
  return {
    original,
    demangled: supported ? partial : original,
    parsed: supported,
    partial: supported ? null : partial,
    unsupported: components.length > 0 && !supported,
    components,
    suffix,
    async: supported && suffixInfo.async,
    throws: supported && suffixInfo.throws,
    accessor: supported ? suffixInfo.accessor : null,
  };
}

function parseSupportedSwiftSuffix(suffix) {
  if (!suffix) return { supported: true, async: false, throws: false, accessor: null };
  let rest = suffix, async = false, sawThrows = false, sawFunction = false, accessor = null;
  const atoms = ['Ya', 'Ma', 'Mf', 'ML', 'Mn', 'vg', 'vs', 'fC', 'fD', 'K', 'F', 'y'];
  while (rest) {
    const atom = atoms.find((value) => rest.startsWith(value));
    const throws = sawThrows && sawFunction;
    if (!atom) return { supported: false, async, throws, accessor };
    rest = rest.slice(atom.length);
    if (atom === 'Ya') async = true;
    else if (atom === 'K') sawThrows = true;
    else if (atom === 'F') sawFunction = true;
    else if (atom === 'Ma' || atom === 'Mf' || atom === 'ML' || atom === 'Mn') accessor = 'metadata';
  }
  return { supported: true, async, throws: sawThrows && sawFunction, accessor };
}

async function relativeString(read, fieldAddr, raw) { const target = rel(fieldAddr, raw); return target == null ? null : cstring(read, target); }

export async function parseSwiftNominalDescriptor(read, address, options = {}) {
  const addr = BigInt(address);
  const prefix = await exact(read, addr, 20); if (!prefix) return null;
  const flags = u32(prefix, 0), kind = contextKind(flags); if (!['class','struct','enum'].includes(kind)) return null;
  // Only the zero format/version byte is supported. Nonzero reserved bits
  // must not borrow today's descriptor layout or publish authoritative types.
  if (((flags >>> 8) & 0xff) !== 0) return null;
  const name = await relativeString(read, addr + 8n, i32(prefix, 8)); if (!name) return null;
  const parent = await resolveRelativeIndirectablePointer(read, addr + 4n, i32(prefix, 4), options);
  const out = { runtime:'swift', kind, address:addr, flags, name, moduleName:null, qualifiedName:name, parent, metadataAccessor:rel(addr+12n,i32(prefix,12)), fieldDescriptor:rel(addr+16n,i32(prefix,16)), generic:!!(flags&0x80), unique:!!(flags&0x40), fields:[], methods:[], vtable:[], overrides:[], completionFunction:null, singletonMetadataInitialization:null, foreignMetadataInitialization:null, destroy:null, ivarDestroyer:null, warnings:[] };
  if (kind === 'class') {
    const tail = await exact(read, addr + 20n, 24); if (!tail) return null;
    out.superclassType = rel(addr + 20n, i32(tail, 0)); out.metadataNegativeSizeInWords = u32(tail,4); out.metadataPositiveSizeInWords=u32(tail,8); out.numImmediateMembers=u32(tail,12); out.numFields=u32(tail,16); out.fieldOffsetVectorOffset=u32(tail,20);
  } else if (kind === 'enum') {
    // EnumDescriptor tail layout differs from StructDescriptor (Swift runtime
    // Metadata.h): NumPayloadCasesAndPayloadSizeOffset packs the payload case
    // count in the low 24 bits and the payload-size offset word in the high 8
    // bits, followed by NumEmptyCases. Reading this as struct NumFields /
    // FieldOffsetVectorOffset deterministically misdecoded every valid enum
    // descriptor (#5209), so enums keep their own ABI fields and never grow
    // struct semantics.
    const tail = await exact(read, addr + 20n, 8); if (!tail) return null;
    const numPayloadCasesAndPayloadSizeOffset = u32(tail, 0);
    out.numPayloadCases = numPayloadCasesAndPayloadSizeOffset & 0x00ffffff;
    out.payloadSizeOffset = numPayloadCasesAndPayloadSizeOffset >>> 24;
    out.numEmptyCases = u32(tail, 4);
    out.numCases = out.numPayloadCases + out.numEmptyCases;
  } else {
    const tail = await exact(read, addr + 20n, 8); if (!tail) return null;
    out.numFields=u32(tail,0); out.fieldOffsetVectorOffset=u32(tail,4);
  }
  return out;
}

/*
 * Field descriptor parsing must distinguish "the type has zero fields" from
 * "the descriptor header was unreadable / the record size is invalid / the
 * declared count exceeded the budget / a record read failed mid-way" — all of
 * which previously collapsed into a bare [] with no completeness signal, so
 * the metadata model kept claiming complete coverage (#5943).
 */
export async function parseSwiftFieldDescriptorScan(read, address, budget = 4096, options = {}) {
  if (budget && typeof budget === 'object') { options=budget; budget=4096; }
  const nested = options?.parseNested || null;
  const cacheKey = address == null ? null : String(address);
  if (nested && cacheKey !== null) {
    const hit = nested.fieldCache.get(cacheKey);
    if (hit) return hit;
  }
  const completeness = {
    present: address != null, declared: null, scanned: 0, parsed: 0,
    capped: false, unreadableEntries: 0, invalidHeader: false, complete: true, reason: null,
  };
  const finish = (fields) => ({ fields, completeness });
  if (address == null) return finish([]);
  const addr=BigInt(address);
  let h;
  try { h=await exact(read,addr,16); } catch { h=null; }
  if (!h) { completeness.complete=false; completeness.reason='descriptor-header-unreadable'; return finish([]); }
  const recordSize=u16(h,10), count=u32(h,12), limit=normalizeBudget(budget,4096,100000);
  // The header count is known even when validation/capacity prevents scanning.
  completeness.declared=count;
  if (recordSize<12) { completeness.invalidHeader=true; completeness.complete=false; completeness.reason='descriptor-record-size-invalid'; return finish([]); }
  if (count>limit) { completeness.capped=true; completeness.complete=false; completeness.reason='descriptor-count-exceeds-budget'; return finish([]); }
  // Aggregate charge happens before any record is materialized so a shared
  // descriptor never retains N copies across aliasing owners (#8726).
  if (nested && !chargeNestedRows(nested, count)) {
    completeness.complete=false; completeness.reason='nested-record-budget-exhausted'; return finish([]);
  }
  completeness.declared=count;
  const out=[];
  for(let i=0;i<count;i++){
    const at=addr+16n+BigInt(i*recordSize);
    let r;
    try { r=await exact(read,at,12); } catch { r=null; }
    if(!r){completeness.unreadableEntries=count-i;completeness.scanned=i;completeness.parsed=out.length;completeness.complete=false;completeness.reason='field-record-unreadable';return finish(out);}
    const flags=u32(r,0),typeTarget=rel(at+4n,i32(r,4));
    let name;
    try {
      name=await relativeString(read,at+8n,i32(r,8));
    } catch {
      completeness.unreadableEntries=count-i;completeness.scanned=i;completeness.parsed=out.length;
      completeness.complete=false;completeness.reason='field-name-unreadable';return finish(out);
    }
    const typeInfo=typeTarget==null?null:await readSwiftMangledName(read,typeTarget,{...options,compilerMetadata:true});
    const symbolic=!!typeInfo?.symbolicReferences?.length;
    out.push({
      index:i,flags,name:name||`field_${i}`,
      mangledType:typeInfo?.complete===true&&!symbolic?typeInfo.text:null,
      mangledTypeEncoding:symbolic||typeInfo?.complete===false?{
        address:typeTarget, complete:typeInfo?.complete===true, reason:typeInfo?.reason||null,
        rawBytes:typeInfo?.rawBytes||[], fragments:typeInfo?.fragments||[],
        symbolicReferences:typeInfo?.symbolicReferences||[], referencesResolved:typeInfo?.referencesResolved===true,
      }:null,
      indirect:!!(flags&1),var:!!(flags&2),
    });
  }
  completeness.scanned=count;completeness.parsed=out.length;
  const result = finish(out);
  if (nested && cacheKey !== null) {
    // Cache only complete successful parses; a partial scan must not be reused.
    if (result.completeness.complete) {
      const frozen = freezeFieldRows(result);
      nested.fieldCache.set(cacheKey, frozen);
      return frozen;
    }
  }
  return result;
}

export async function parseSwiftFieldDescriptor(read, address, budget = 4096, options = {}) {
  return (await parseSwiftFieldDescriptorScan(read, address, budget, options)).fields;
}

export async function parseSwiftProtocolDescriptor(read,address,options={}){const addr=BigInt(address),b=await exact(read,addr,24);if(!b)return null;const flags=u32(b,0);if(contextKind(flags)!=='protocol')return null;const name=await relativeString(read,addr+8n,i32(b,8));if(!name)return null;const parent=await resolveRelativeIndirectablePointer(read,addr+4n,i32(b,4),options);return{runtime:'swift',kind:'protocol',address:addr,flags,name,moduleName:null,qualifiedName:name,parent,numRequirementsInSignature:u32(b,12),numRequirements:u32(b,16),associatedTypeNames:rel(addr+20n,i32(b,20)),requirements:[]};}

const SWIFT_GENERIC_REQUIREMENT_BYTES=12;
const SWIFT_PROTOCOL_REQUIREMENT_BYTES=8;
/* ProtocolRequirementFlags::Kind (swiftlang/swift include/swift/ABI/MetadataValues.h):
   kinds 1..8 are function requirements invoked through the witness table —
   7 = AssociatedTypeAccessFunction, 8 = AssociatedConformanceAccessFunction.
   Kind 0 (BaseProtocol) is a non-callable pointer entry and 9..15 are
   reserved/unmodeled, so they must stay fail-closed (#5374). */
const SWIFT_CALLABLE_PROTOCOL_REQUIREMENT_KINDS=new Set([1,2,3,4,5,6,7,8]);
function swiftProtocolRequirementKind(flags){const kind=Number(flags)&0x0f;return{kind,callable:SWIFT_CALLABLE_PROTOCOL_REQUIREMENT_KINDS.has(kind)};}
async function parseSwiftProtocolRequirements(read,protocol,budget=4096,nested=null){
  const declared=Number(protocol?.numRequirements||0),signature=Number(protocol?.numRequirementsInSignature||0),limit=normalizeBudget(budget,4096,100000);
  if(!Number.isInteger(declared)||declared<0||!Number.isInteger(signature)||signature<0||declared>limit)return{requirements:[],complete:false,reason:'protocol-requirement-budget'};
  if(nested && !chargeNestedRows(nested,declared)) return {requirements:[],complete:false,reason:'nested-record-budget-exhausted'};
  const start=BigInt(protocol.address)+24n+BigInt(signature*SWIFT_GENERIC_REQUIREMENT_BYTES),requirements=[];
  for(let i=0;i<declared;i++){
    const at=start+BigInt(i*SWIFT_PROTOCOL_REQUIREMENT_BYTES),b=await exact(read,at,SWIFT_PROTOCOL_REQUIREMENT_BYTES);
    if(!b)return{requirements,complete:false,reason:'protocol-requirement-unreadable'};
    const flags=u32(b,0),kindInfo=swiftProtocolRequirementKind(flags);
    requirements.push({index:i,address:at,flags,kind:kindInfo.kind,witnessCallable:kindInfo.callable,defaultImplementation:rel(at+4n,i32(b,4))});
  }
  return{requirements,complete:true,reason:null};
}

async function resolveAbsolutePointer(read,address,options={}) {
  const pointerBytes=swiftPointerBytesFor(options); if(pointerBytes==null)return null;
  const b=await exact(read,address,pointerBytes); if(!b)return null; const raw=pointerBytes===4?BigInt(u32(b,0)):u64(b);
  const resolver=pointerResolverFor(options);
  if(typeof resolver==='function'){try{const v=await resolver(raw,{address:BigInt(address)});return v==null?null:BigInt(v);}catch(error){if(isCancellationError(error))throw error;return null;}}
  return options.allowRawPointers===true ? (raw||null) : null;
}

/* Name of the import a pointer slot is bound to, or null. A host without
   `resolveImport` keeps the older behaviour: the slot stays unresolved. */
async function readPointerImport(read,address,options={}) {
  if(typeof options.resolveImport!=='function')return null;
  const pointerBytes=swiftPointerBytesFor(options); if(pointerBytes==null)return null;
  const key=String(address),cache=options.importNames;
  if(cache?.has(key))return cache.get(key);
  let name=null;
  const b=await exact(read,address,pointerBytes);
  if(b){try{const v=await options.resolveImport(pointerBytes===4?BigInt(u32(b,0)):u64(b),{address:BigInt(address)});if(typeof v==='string'&&v)name=v;}catch(error){if(isCancellationError(error))throw error;recordFallback('swift:resolve_import_error',error);}}
  cache?.set(key,name);
  return name;
}

/* 'Foundation.LocalizedError' for _$s10Foundation14LocalizedErrorMp, otherwise the symbol itself. */
function externalProtocolName(symbol) {
  const match=/^_?\$[sS](s|\d+)(.*)Mp$/.exec(symbol);
  if(match){
    const take=(text,length)=>length>0&&text.length>=length&&/^[A-Za-z_]\w*$/.test(text.slice(0,length))?text.slice(0,length):null;
    const module=match[1]==='s'?'Swift':take(match[2],Number(match[1]));
    const rest=match[1]==='s'?match[2]:match[2].slice(Number(match[1]));
    const digits=/^\d+/.exec(rest)?.[0]??'';
    const name=digits?take(rest.slice(digits.length),Number(digits)):null;
    if(module&&name&&rest.length===digits.length+name.length)return `${module}.${name}`;
  }
  const decoded=demangleSwiftSymbol(symbol);
  return decoded.parsed?decoded.demangled.replace(/^protocol descriptor for /,''):symbol;
}

async function resolveRelativeIndirectablePointer(read,fieldAddress,raw,options={}) {
  if(!raw)return null;
  const indirect=(raw&1)!==0;
  const offset=indirect?(raw&~1):raw;
  const target=BigInt(fieldAddress)+BigInt(offset);
  return indirect?resolveAbsolutePointer(read,target,options):target;
}

export async function parseSwiftConformanceDescriptor(read,address,options={}){
  const addr=BigInt(address),b=await exact(read,addr,16);if(!b)return null;
  const rawWitness=i32(b,8),witnessTableKind=rawWitness&3,witnessTableBase=rel(addr+8n,rawWitness&~3);
  const protocol=await resolveRelativeIndirectablePointer(read,addr,i32(b,0),options), rawTypeRef=rel(addr+4n,i32(b,4)), witnessTable=witnessTableKind===0?witnessTableBase:null, flags=u32(b,12), typeReferenceKind=(flags>>>3)&7;
  // REG-SWIFT-EXTERNAL-PROTOCOL (tests/swift-metadata-coverage.test.mjs): 2,259 of
  // 4,048 records in one game conform to a protocol of another library, such as
  // Swift.Error (bound to _$ss5ErrorMp). They are valid records, not broken ones.
  // `protocol` stays null, so nothing joins them to a protocol of this file.
  const protocolRaw=i32(b,0),protocolSymbol=protocol==null&&(protocolRaw&1)?await readPointerImport(read,addr+BigInt(protocolRaw&~1),options):null;
  if((protocol==null&&protocolSymbol==null)||rawTypeRef==null)return null;
  let typeRef=null, objcClassName=null, objcClassReference=null;
  if(typeReferenceKind===0) typeRef=rawTypeRef;
  else if(typeReferenceKind===1) typeRef=await resolveAbsolutePointer(read,rawTypeRef,options);
  else if(typeReferenceKind===2) objcClassName=await cstring(read,rawTypeRef);
  else if(typeReferenceKind===3) objcClassReference=rawTypeRef;
  const isRetroactive=!!(flags&(1<<6)), conditionalRequirements=(flags>>>8)&0xff, resilientWitnesses=!!(flags&(1<<16)), genericWitnessTable=!!(flags&(1<<17));
  const resilientWitnessEntries=[];
  let genericWitnessInstantiator=null;
  if(resilientWitnesses||genericWitnessTable){
    let cursor=addr+16n;
    if(isRetroactive) cursor+=4n;
    if(conditionalRequirements>0) cursor+=BigInt(conditionalRequirements*12);
    if(resilientWitnesses){
      const rh=await exact(read,cursor,4);
      if(rh){
        const numWitnesses=u32(rh,0);
        const body=cursor+4n;
        if(numWitnesses>0&&numWitnesses<=4096){
          for(let i=0;i<numWitnesses;i++){
            const at=body+BigInt(i*8), wb=await exact(read,at,8);
            if(!wb) break;
            const requirement=await resolveRelativeIndirectablePointer(read,at,i32(wb,0),options);
            const impl=rel(at+4n,i32(wb,4));
            resilientWitnessEntries.push({index:i,address:at,requirement,impl});
          }
          cursor=body+BigInt(numWitnesses*8);
        } else {
          cursor=body;
        }
      }
    }
    if(genericWitnessTable){
      const gb=await exact(read,cursor,12);
      if(gb) genericWitnessInstantiator=rel(cursor+4n,i32(gb,4));
    }
  }
  return{runtime:'swift',kind:'conformance',address:addr,protocol,...(protocolSymbol?{protocolSymbol,protocolName:externalProtocolName(protocolSymbol)}:null),typeRef,rawTypeRef,objcClassName,objcClassReference,witnessTable,witnessTableKind,witnessTableAccessor:witnessTableKind===3?null:witnessTableBase,flags,typeReferenceKind,conditionalRequirements,resilientWitnesses,resilientWitnessEntries,genericWitnessTable,genericWitnessInstantiator};
}

const SWIFT_CLASS_HAS_VTABLE = 1 << 15;
const SWIFT_CLASS_HAS_OVERRIDE_TABLE = 1 << 14;
const SWIFT_CLASS_RESILIENT_SUPERCLASS = 1 << 13;
const SWIFT_MAX_PARENT_DEPTH = 16;

function isOutsideExecRanges(addr, options) {
  if (addr == null || !options) return false;
  if (typeof options.isExecutable === 'function') return !options.isExecutable(addr);
  const ranges = options.execRanges;
  if (!Array.isArray(ranges) || !ranges.length) return false;
  for (const r of ranges) {
    if (!r) continue;
    if (r.exec === false) continue;
    const start = r.start != null ? BigInt(r.start) : (r.vmAddr != null ? BigInt(r.vmAddr) : null);
    if (start == null) continue;
    const end = r.end != null ? BigInt(r.end) : (r.size != null ? start + BigInt(r.size) : null);
    if (end == null) continue;
    if (addr >= start && addr < end) return false;
  }
  return true;
}

async function resolveAsyncFunctionPointer(read, addr, options) {
  if (addr == null || !isOutsideExecRanges(addr, options)) return { impl: addr, asyncFunctionPointer: null };
  const afp = await exact(read, addr, 4);
  if (!afp) return { impl: addr, asyncFunctionPointer: null };
  const target = rel(addr, i32(afp, 0));
  if (target == null || isOutsideExecRanges(target, options)) return { impl: addr, asyncFunctionPointer: null };
  return { impl: target, asyncFunctionPointer: addr };
}

async function resolveSwiftParentChain(read, startParent, options = {}, cache = null) {
  let cur = startParent, moduleName = null;
  const enclosing = [], visited = new Set();
  for (let depth = 0; cur != null && depth < SWIFT_MAX_PARENT_DEPTH; depth++) {
    const key = cur.toString();
    if (visited.has(key)) break;
    visited.add(key);
    let node = cache?.get(key);
    if (node === undefined) {
      const b = await exact(read, cur, 12);
      if (!b) {
        node = null;
      } else {
        const flags = u32(b, 0), kind = contextKind(flags);
        const name = (kind === 'module' || kind === 'class' || kind === 'struct' || kind === 'enum' || kind === 'protocol')
          ? await relativeString(read, cur + 8n, i32(b, 8))
          : null;
        const parent = await resolveRelativeIndirectablePointer(read, cur + 4n, i32(b, 4), options);
        node = { kind, name, parent };
      }
      if (cache) cache.set(key, node);
    }
    if (!node) break;
    if (node.kind === 'module') {
      if (node.name) moduleName = node.name;
      break;
    }
    if ((node.kind === 'class' || node.kind === 'struct' || node.kind === 'enum' || node.kind === 'protocol') && node.name) {
      enclosing.unshift(node.name);
    }
    cur = node.parent;
  }
  return { moduleName, enclosing };
}

async function discoverSwiftClassVTables(read,types,budget,options={},nested=null){
  const seeds=[],warnings=[];let complete=true;
  const ptrBytes=swiftPointerBytesFor(options);
  for(const type of types||[]){
    if(!type||!['class','struct','enum'].includes(type.kind))continue;
    const isClass=type.kind==='class';
    const specific=(Number(type.flags)>>>16)&0xffff;
    const metadataInit=specific&0x3;
    const resilient=isClass&&!!(specific&SWIFT_CLASS_RESILIENT_SUPERCLASS);
    const hasVTable=isClass&&!!(specific&SWIFT_CLASS_HAS_VTABLE);
    const hasOverrideTable=isClass&&!!(specific&SWIFT_CLASS_HAS_OVERRIDE_TABLE);
    if(!hasVTable&&!hasOverrideTable&&metadataInit===0)continue;
    if(type.generic&&type.genericContext?.complete!==true){
      if(hasVTable||hasOverrideTable){complete=false;warnings.push(`Swift ${type.kind} ${type.name||type.address}: vtable layout is not proof-safe for automatic projection.`);}
      continue;
    }
    let cursor=type.generic?type.genericContext.endAddress:BigInt(type.address)+(isClass?44n:28n);
    if(resilient){
      const rs=await exact(read,cursor,4);
      const rsAddr=rs?rel(cursor,i32(rs,0)):null;
      if(rsAddr==null){
        if(hasVTable||hasOverrideTable){complete=false;warnings.push(`Swift ${type.kind} ${type.name||type.address}: resilient superclass layout is not proof-safe for automatic projection.`);}
        continue;
      }
      type.resilientSuperclass=rsAddr;
      cursor+=4n;
    }
    if(metadataInit===1){
      const sm=await exact(read,cursor,12);
      if(!sm){
        if(hasVTable||hasOverrideTable){complete=false;warnings.push(`Swift ${type.kind} ${type.name||type.address}: singleton metadata initialization header is unreadable.`);}
        continue;
      }
      const cache=rel(cursor,i32(sm,0));
      const incompleteMetadata=rel(cursor+4n,i32(sm,4));
      const completionFunction=rel(cursor+8n,i32(sm,8));
      type.singletonMetadataInitialization={cache,incompleteMetadata,completionFunction};
      type.completionFunction=completionFunction;
      cursor+=12n;
      if(isClass&&!resilient&&incompleteMetadata!=null&&ptrBytes!=null){
        const ptrSize=BigInt(ptrBytes);
        const destroyAddr=incompleteMetadata-2n*ptrSize;
        const ivarDestroyerOffset=ptrBytes===8?72n:48n;
        if(destroyAddr>=0n) type.destroy=await resolveAbsolutePointer(read,destroyAddr,options);
        type.ivarDestroyer=await resolveAbsolutePointer(read,incompleteMetadata+ivarDestroyerOffset,options);
      }
    } else if(metadataInit===2){
      const fm=await exact(read,cursor,4);
      if(!fm){
        if(hasVTable||hasOverrideTable){complete=false;warnings.push(`Swift ${type.kind} ${type.name||type.address}: foreign metadata initialization header is unreadable.`);}
        continue;
      }
      const completionFunction=rel(cursor,i32(fm,0));
      type.foreignMetadataInitialization={completionFunction};
      type.completionFunction=completionFunction;
      cursor+=4n;
    } else if(metadataInit===3){
      if(hasVTable||hasOverrideTable){complete=false;warnings.push(`Swift ${type.kind} ${type.name||type.address}: unknown metadata initialization kind.`);}
      continue;
    }
    if(!isClass)continue;
    if(hasVTable){
      const h=await exact(read,cursor,8);
      if(!h){complete=false;warnings.push(`Swift class ${type.name||type.address}: vtable header is unreadable.`);continue;}
      const vtableOffset=u32(h,0),count=u32(h,4);
      if(count>4096||count>budget){complete=false;warnings.push(`Swift class ${type.name||type.address}: vtable count exceeds analysis budget.`);continue;}
      const bodyAddress=cursor+8n;
      type.vtableAddress=bodyAddress;
      if(!count){type.vtable=[];type.methods=[];}
      else seeds.push({address:bodyAddress,count,vtableOffset,typeAddress:type.address,typeName:type.name,source:'class-descriptor'});
      cursor=bodyAddress+BigInt(count)*8n;
    }
    if(hasOverrideTable){
      const oh=await exact(read,cursor,4);
      if(!oh){complete=false;warnings.push(`Swift class ${type.name||type.address}: override table header is unreadable.`);continue;}
      const ovCount=u32(oh,0);
      if(ovCount>4096||ovCount>budget){complete=false;warnings.push(`Swift class ${type.name||type.address}: override table count exceeds analysis budget.`);continue;}
      if(ovCount>0){
        if(nested&&!chargeNestedRows(nested,ovCount)){
          complete=false;warnings.push(`Swift class ${type.name||type.address}: override table exceeds nested record budget.`);continue;
        }
        const ovBody=cursor+4n;
        const overrides=[];
        for(let i=0;i<ovCount;i++){
          const entryAddr=ovBody+BigInt(i*12);
          const ob=await exact(read,entryAddr,12);
          if(!ob){complete=false;warnings.push(`Swift class ${type.name||type.address}: override table entry is unreadable.`);break;}
          const baseClassAddress=await resolveRelativeIndirectablePointer(read,entryAddr,i32(ob,0),options);
          const baseMethodAddress=await resolveRelativeIndirectablePointer(read,entryAddr+4n,i32(ob,4),options);
          const impl=rel(entryAddr+8n,i32(ob,8));
          overrides.push({index:i,address:entryAddr,baseClassAddress,baseClassName:null,baseMethodAddress,baseMethodSlot:null,baseMethodFlags:null,impl,async:false});
        }
        type.overrides=overrides;
      }
      cursor+=4n+BigInt(ovCount)*12n;
    }
  }
  return{seeds,complete,warnings};
}

export async function parseSwiftVTable(read,address,count,budget=4096,nested=null,options=null){
  const n=Math.min(normalizeBudget(count,0,100000),normalizeBudget(budget,4096,100000));
  if(nested && !chargeNestedRows(nested,n))return [];
  const out=[];let at=BigInt(address);
  for(let i=0;i<n;i++,at+=8n){
    const b=await exact(read,at,8);if(!b)break;
    const flags=u32(b,0),isAsync=!!(flags&0x40);
    let impl=rel(at+4n,i32(b,4)),asyncFunctionPointer=null;
    if(isAsync&&impl!=null&&options){
      const resolved=await resolveAsyncFunctionPointer(read,impl,options);
      impl=resolved.impl;
      asyncFunctionPointer=resolved.asyncFunctionPointer;
    }
    const row={index:i,address:at,flags,impl,kind:flags&0x0f,instance:!!(flags&0x10),dynamic:!!(flags&0x20),async:isAsync};
    if(asyncFunctionPointer!=null) row.asyncFunctionPointer=asyncFunctionPointer;
    out.push(row);
  }
  return out;
}

export async function parseSwiftWitnessTable(read,address,count,budget=4096,options={}){
  if (budget && typeof budget === 'object') { options=budget; budget=4096; }
  const nested=options?.parseNested??null;
  const n=Math.min(normalizeBudget(count,0,100000),normalizeBudget(budget,4096,100000));
  if(nested && !chargeNestedRows(nested,n))return [];
  const out=[];let at=BigInt(address);
  const pointerBytes=swiftPointerBytesFor(options); if(pointerBytes==null)return out;
  const stride=BigInt(pointerBytes);
  const resolver=pointerResolverFor(options);
  for(let i=0;i<n;i++,at+=stride){const b=await exact(read,at,pointerBytes);if(!b)break;const raw=pointerBytes===4?BigInt(u32(b,0)):u64(b);let target=null;
    if(raw){if(typeof resolver==='function'){try{const v=await resolver(raw,{address:at});target=v==null?null:BigInt(v);}catch(error){if(isCancellationError(error))throw error;target=null;}}else if(options.allowRawPointers===true)target=raw;}
    const importName=target==null&&raw?await readPointerImport(read,at,options):null;
    out.push({index:i,target,rawTarget:raw||null,resolved:target!=null,...(importName?{importName}:null)});
  }return out;
}

async function relativePointerSection(read,range,budget,parser,options={}){
  const signal=options?.signal??null;
  const items=[];if(!range)return{items,completeness:{present:false,declared:0,scanned:0,parsed:0,capped:false,unreadableEntries:0,invalidEntries:0,misalignedBytes:0,complete:true}};
  // A present-but-malformed section descriptor is a scan failure, not an
  // absent section: fail closed as incomplete instead of leaking a raw
  // BigInt conversion error or silently claiming completeness (#5857).
  if(range.invalid===true)return{items,completeness:{present:true,declared:0,scanned:0,parsed:0,capped:false,unreadableEntries:0,invalidEntries:1,misalignedBytes:0,complete:false}};
  const size=range.size,misalignedBytes=Number(size%4n),declared=Number(size/4n),count=Math.min(declared,budget);let scanned=0,unreadableEntries=0,invalidEntries=0;
  for(let i=0;i<count;i++){
    if(signal?.aborted)return{items,completeness:{present:true,declared,scanned,parsed:items.length,capped:true,unreadableEntries,invalidEntries,misalignedBytes,complete:false}};
    const field=range.addr+BigInt(i*4),b=await exact(read,field,4);if(!b){unreadableEntries++;break;}
    scanned++;const target=rel(field,i32(b,0));if(target==null){invalidEntries++;continue;}
    try{const value=await parser(read,target);if(value)items.push(value);else invalidEntries++;}catch(error){if(isCancellationError(error))throw error;invalidEntries++;}
  }
  const capped=declared>budget,complete=misalignedBytes===0&&!capped&&unreadableEntries===0&&invalidEntries===0&&scanned===declared&&items.length===declared;
  return{items,completeness:{present:true,declared,scanned,parsed:items.length,capped,unreadableEntries,invalidEntries,misalignedBytes,complete}};
}

const SWIFT_WITNESS_TABLE_FIRST_REQUIREMENT_OFFSET=1n;

// #8737 helpers: canonical-address identity index + fail-closed lookup. The
// descriptor `address` is a BigInt; `String()` of it is the single canonical key,
// computed once per record at index time rather than inside an inner-loop scan.
// A second distinct record at the same canonical address is marked ambiguous so
// it can never be promoted to a unique authoritative identity.
function indexByCanonicalAddress(items,map,ambiguous){
  for(const item of items){const key=item?.address==null?null:String(item.address);if(key==null)continue;
    if(map.has(key)){if(map.get(key)!==item)ambiguous.add(key);}else map.set(key,item);}
}
function resolveCanonicalAddress(map,ambiguous,raw){
  if(raw==null)return null;const key=String(raw);if(ambiguous.has(key))return null;
  const found=map.get(key);return found===undefined?null:found;
}

function isArm64MetadataArch(architecture) {
  if (!architecture) return true;
  const a = String(architecture).trim().toLowerCase();
  return a === 'arm64' || a === 'arm64e' || a === 'aarch64' || a === 'arm64_32';
}

function inspectArm64MetadataAccessorJs(bytes, accessorVa, descriptorVa) {
  const out = {
    staticMetadataFound: false,
    staticMetadataVa: null,
    genericInstantiatorFound: false,
    genericInstantiatorVa: null,
    hasObjcOptSelf: false,
    kindFlags: 0,
  };
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return out;
  const nInsns = Math.min(16, bytes.length >> 2);
  const page = new Array(32).fill(0n);
  const hasPage = new Array(32).fill(false);
  const regVa = new Array(32).fill(0n);
  const hasRegVa = new Array(32).fill(false);
  let sawBl = false;

  for (let i = 0; i < nInsns; i++) {
    const w = u32(bytes, i << 2);
    const pc = accessorVa + BigInt(i << 2);

    // ADRP Xd, #page
    if ((w & 0x9f000000) >>> 0 === 0x90000000) {
      const rd = w & 31;
      if (rd !== 31) {
        const immlo = (w >>> 29) & 3;
        const immhi = (w >>> 5) & 0x7ffff;
        let imm21 = (immhi << 2) | immlo;
        if (imm21 & 0x100000) imm21 -= 0x200000;
        const pcPage = pc & ~0xfffn;
        const nextPage = pcPage + (BigInt(imm21) << 12n);
        if (nextPage >= 0n) {
          page[rd] = nextPage;
          hasPage[rd] = true;
          hasRegVa[rd] = false;
        }
      }
      continue;
    }

    // ADD Xd, Xn, #imm12
    if ((w & 0xff800000) >>> 0 === 0x91000000) {
      const rd = w & 31;
      const rn = (w >>> 5) & 31;
      const imm12 = (w >>> 10) & 0xfff;
      const sh = (w >>> 22) & 1;
      if (rd !== 31 && rn !== 31 && hasPage[rn]) {
        regVa[rd] = page[rn] + (BigInt(imm12) << (sh ? 12n : 0n));
        hasRegVa[rd] = true;
      }
      continue;
    }

    // BL <target>
    if ((w & 0xfc000000) >>> 0 === 0x94000000) {
      sawBl = true;
      continue;
    }

    // B <target>
    if ((w & 0xfc000000) >>> 0 === 0x14000000) {
      let imm26 = w & 0x03ffffff;
      if (imm26 & 0x02000000) imm26 -= 0x04000000;
      const target = pc + (BigInt(imm26) << 2n);
      const descMatch = descriptorVa != null && descriptorVa !== 0n &&
        ((hasRegVa[4] && regVa[4] === descriptorVa) || (hasRegVa[1] && regVa[1] === descriptorVa));
      if (!sawBl && descMatch && target > 0n && target !== accessorVa) {
        out.genericInstantiatorVa = target;
        out.genericInstantiatorFound = true;
        out.kindFlags |= 2;
      }
      break;
    }

    // RET / RETAA / RETAB
    if (w === 0xd65f03c0 || w === 0xd65f0bff || w === 0xd65f0fff || ((w & 0xfffffc1f) >>> 0) === 0xd65f0000) {
      if (hasRegVa[0] && regVa[0] !== 0n) {
        out.staticMetadataVa = regVa[0];
        out.staticMetadataFound = true;
        out.kindFlags |= 1;
        if (sawBl) {
          out.hasObjcOptSelf = true;
          out.kindFlags |= 4;
        }
      }
      break;
    }
  }
  return out;
}

async function parseSwiftEntrySection(read, range, options = {}) {
  if (!range || range.invalid || range.size < 4n) return null;
  const b = await exact(read, range.addr, 4);
  if (!b) return null;
  const disp = i32(b, 0);
  if (!disp) return null;
  const target = rel(range.addr, disp);
  if (target == null || target <= 0n || isOutsideExecRanges(target, options)) return null;
  if (isArm64MetadataArch(options.architecture) && (target & 3n) !== 0n) return null;
  return target;
}

async function parseSwiftAsyncHookSection(read, range, options = {}) {
  const ptrBytes = swiftPointerBytesFor(options);
  if (!range || range.invalid || ptrBytes !== 8 || range.size < 0x48n) return null;
  const readHook = async (off) => {
    const target = await resolveAbsolutePointer(read, range.addr + off, options);
    if (target == null || target <= 0n || isOutsideExecRanges(target, options)) return null;
    if (isArm64MetadataArch(options.architecture) && (target & 3n) !== 0n) return null;
    return target;
  };
  const taskCreateCommon = await readHook(0x30n);
  const taskFutureWait = await readHook(0x38n);
  const taskFutureWaitThrowing = await readHook(0x40n);
  if (!taskCreateCommon && !taskFutureWait && !taskFutureWaitThrowing) return null;
  return { taskCreateCommon, taskFutureWait, taskFutureWaitThrowing };
}

async function parseSwiftValueWitnessTable(read, vwtAddr, ptrBytes, options = {}) {
  if (vwtAddr == null || (ptrBytes !== 4 && ptrBytes !== 8)) return null;
  const stride = BigInt(ptrBytes);
  const readWord = async (slotIdx) => {
    const b = await exact(read, vwtAddr + BigInt(slotIdx) * stride, ptrBytes);
    if (!b) return null;
    return ptrBytes === 4 ? BigInt(u32(b, 0)) : u64(b, 0);
  };
  const readFn = async (slotIdx) => {
    const fn = await resolveAbsolutePointer(read, vwtAddr + BigInt(slotIdx) * stride, options);
    if (fn == null || fn <= 0n || isOutsideExecRanges(fn, options)) return null;
    if (isArm64MetadataArch(options.architecture) && (fn & 3n) !== 0n) return null;
    return fn;
  };
  const size = await readWord(8);
  const strideVal = await readWord(9);
  const flags = await readWord(10);
  if (size == null || strideVal == null || flags == null) return null;
  const isNonPOD = (flags & 0x00010000n) !== 0n;
  const hasEnumWitnesses = (flags & 0x00200000n) !== 0n;
  const align = Number(flags & 0xffn) + 1;
  const slots = {
    initializeBufferWithCopyOfBuffer: await readFn(0),
    destroy: await readFn(1),
    initializeWithCopy: await readFn(2),
    assignWithCopy: await readFn(3),
    initializeWithTake: await readFn(4),
    assignWithTake: await readFn(5),
    getEnumTagSinglePayload: await readFn(6),
    storeEnumTagSinglePayload: await readFn(7),
  };
  if (hasEnumWitnesses) {
    slots.getEnumTag = await readFn(11);
    slots.destructiveProjectEnumData = await readFn(12);
    slots.destructiveInjectEnumTag = await readFn(13);
  }
  return {
    address: vwtAddr,
    size: Number(size),
    stride: Number(strideVal),
    flags,
    align,
    isNonPOD,
    hasEnumWitnesses,
    slots,
  };
}

async function enrichSwiftStaticTypeMetadata(read, types, typesByAddress, ambiguousTypeAddrs, sections, opts = {}) {
  const ptrBytes = swiftPointerBytesFor(opts);
  if (ptrBytes == null || !Array.isArray(types) || types.length === 0) return;
  const stride = BigInt(ptrBytes);

  // 1. Inspect metadata accessors (ARM64) via WASM-first batch helper (with JS fallback if WASM not rebuilt yet)
  if (isArm64MetadataArch(opts.architecture)) {
    const candidates = types.filter((t) =>
      t && t.address != null && t.metadataAccessor != null && !isOutsideExecRanges(t.metadataAccessor, opts)
    );
    if (candidates.length > 0) {
      const uniqueCode = new Map();
      const reqs = [];
      const reqOwners = [];
      let totalBytes = 0;
      const chunks = [];
      for (const t of candidates) {
        const key = String(t.metadataAccessor);
        let entry = uniqueCode.get(key);
        if (!entry) {
          let bytes = null;
          try { bytes = await read(t.metadataAccessor, 64, true); } catch { bytes = null; }
          const len = bytes instanceof Uint8Array ? Math.min(bytes.length, 64) : 0;
          entry = { codeOff: totalBytes, codeLen: len, bytes: len > 0 ? bytes.subarray(0, len) : null };
          uniqueCode.set(key, entry);
          if (entry.bytes) chunks.push(entry.bytes);
          totalBytes += len;
        }
        if (entry.codeLen >= 4) {
          reqs.push({
            accessorVa: BigInt(t.metadataAccessor),
            codeOff: entry.codeOff,
            codeLen: entry.codeLen,
            descriptorVa: BigInt(t.address),
          });
          reqOwners.push({ type: t, bytes: entry.bytes });
        }
      }

      if (reqs.length > 0) {
        const codeBuf = new Uint8Array(Math.max(4, totalBytes));
        let pos = 0;
        for (const c of chunks) {
          codeBuf.set(c, pos);
          pos += c.length;
        }
        let results = null;
        try {
          results = await swiftInspectMetadataAccessorBatch(codeBuf, reqs);
        } catch {
          results = null;
        }
        if (!Array.isArray(results) || results.length !== reqs.length) {
          results = reqs.map((r, i) => inspectArm64MetadataAccessorJs(reqOwners[i].bytes, r.accessorVa, r.descriptorVa));
        }

        for (let i = 0; i < reqs.length; i++) {
          const t = reqOwners[i].type;
          const res = results[i];
          if (!res) continue;
          if (res.genericInstantiatorFound && res.genericInstantiatorVa != null && !isOutsideExecRanges(res.genericInstantiatorVa, opts)) {
            t.genericInstantiator = res.genericInstantiatorVa;
          }
          if (res.staticMetadataFound && res.staticMetadataVa != null) {
            const metaAddr = BigInt(res.staticMetadataVa);
            if (t.kind === 'class') {
              const descOff = ptrBytes === 8 ? 0x40n : 0x28n;
              const desc = await resolveAbsolutePointer(read, metaAddr + descOff, opts);
              if (desc === BigInt(t.address)) {
                t.staticMetadata = metaAddr;
                if (t.destroy == null && metaAddr >= 2n * stride) {
                  const d = await resolveAbsolutePointer(read, metaAddr - 2n * stride, opts);
                  if (d != null && !isOutsideExecRanges(d, opts)) t.destroy = d;
                }
                if (t.ivarDestroyer == null) {
                  const ivOff = ptrBytes === 8 ? 0x48n : 0x2cn;
                  const iv = await resolveAbsolutePointer(read, metaAddr + ivOff, opts);
                  if (iv != null && !isOutsideExecRanges(iv, opts)) t.ivarDestroyer = iv;
                }
              }
            } else if (t.kind === 'struct' || t.kind === 'enum') {
              const kindBytes = await exact(read, metaAddr, ptrBytes);
              if (kindBytes) {
                const kindWord = ptrBytes === 4 ? BigInt(u32(kindBytes, 0)) : u64(kindBytes, 0);
                const expectedKind = t.kind === 'struct' ? 0x200n : 0x201n;
                if (kindWord === expectedKind) {
                  const desc = await resolveAbsolutePointer(read, metaAddr + stride, opts);
                  if (desc === BigInt(t.address)) {
                    t.staticMetadata = metaAddr;
                    if (metaAddr >= stride) {
                      const vwtAddr = await resolveAbsolutePointer(read, metaAddr - stride, opts);
                      if (vwtAddr != null) {
                        const vwt = await parseSwiftValueWitnessTable(read, vwtAddr, ptrBytes, opts);
                        if (vwt) t.valueWitnessTable = vwt;
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // 2. Fallback via __objc_classlist / objc_classlist for classes whose destroy is still null
  const classListSec = sectionRange(sections, ['__objc_classlist', 'objc_classlist']);
  if (classListSec && !classListSec.invalid && classListSec.size >= stride) {
    const count = Math.min(Number(classListSec.size / stride), 4096);
    const descOff = ptrBytes === 8 ? 0x40n : 0x28n;
    const ivOff = ptrBytes === 8 ? 0x48n : 0x2cn;
    for (let i = 0; i < count; i++) {
      const clsMeta = await resolveAbsolutePointer(read, classListSec.addr + BigInt(i) * stride, opts);
      if (clsMeta == null) continue;
      const desc = await resolveAbsolutePointer(read, clsMeta + descOff, opts);
      if (desc == null) continue;
      const owner = resolveCanonicalAddress(typesByAddress, ambiguousTypeAddrs, desc);
      if (!owner || owner.kind !== 'class') continue;
      if (owner.destroy == null && clsMeta >= 2n * stride) {
        const d = await resolveAbsolutePointer(read, clsMeta - 2n * stride, opts);
        if (d != null && !isOutsideExecRanges(d, opts)) owner.destroy = d;
      }
      if (owner.ivarDestroyer == null) {
        const iv = await resolveAbsolutePointer(read, clsMeta + ivOff, opts);
        if (iv != null && !isOutsideExecRanges(iv, opts)) owner.ivarDestroyer = iv;
      }
    }
  }
}

export async function buildSwiftMetadataModel(read,sections,opts={}){
  const signal=opts.signal??null;
  if(signal?.aborted)return null;
  // Many records point at the same imported protocol: ask the host once each.
  if(typeof opts.resolveImport==='function')opts={...opts,importNames:new Map()};
  // Native pointer width is one authority for the whole model: conformance
  // indirect pointers, absolute type references and witness-table entries all
  // use the same architectural width (#8309).
  const pointerBytes=swiftPointerBytesFor(opts);
  const get=typeof opts.reader==='function'?opts.reader:pagedReader(read,opts.pageBytes||65536,opts.maxPages||96,{signal});
  const budget=normalizeBudget(opts.budget,DEFAULT_BUDGET,100000), typeSec=sectionRange(sections,['__swift5_types','swift5_types']), protoSec=sectionRange(sections,['__swift5_protos','swift5_protos']), confSec=sectionRange(sections,['__swift5_proto','swift5_proto']), entrySec=sectionRange(sections,['__swift5_entry','swift5_entry']), asyncHookSec=sectionRange(sections,['__s_async_hook','.s_async_hook']);
  // One parse-wide aggregate allowance covers every nested materialization
  // (field rows, protocol requirements, vtable entries, witness entries). A
  // shared FieldDescriptor is scanned once and reused across aliasing owners;
  // the model's completeness fails closed when the aggregate is exhausted.
  const parseNested = createSwiftNestedState(budget);
  const typeScan=await relativePointerSection(get,typeSec,budget,(r,a)=>parseSwiftNominalDescriptor(r,a,opts),{signal}), protoScan=await relativePointerSection(get,protoSec,budget,(r,a)=>parseSwiftProtocolDescriptor(r,a,opts),{signal}), confScan=await relativePointerSection(get,confSec,budget,(r,a)=>parseSwiftConformanceDescriptor(r,a,opts),{signal});
  if(signal?.aborted)return null;
  const types=typeScan.items,protocols=protoScan.items,conformances=confScan.items;
  const warnings=[];
  // #8737: resolve cross-record type/protocol identity through O(1) address
  // indexes built once, instead of a fresh linear .find() scan per conformance
  // and per auto-vtable owner. Duplicate canonical addresses that carry distinct
  // parsed descriptors are ambiguous and fail closed rather than promoting a
  // silent last-write-wins identity.
  const parentCache=new Map();
  for(const item of [...types,...protocols]){
    if(signal?.aborted)return null;
    if(item?.parent!=null){
      const chain=await resolveSwiftParentChain(get,item.parent,opts,parentCache);
      item.moduleName=chain.moduleName;
      const parts=[chain.moduleName,...chain.enclosing,item.name].filter(Boolean);
      if(parts.length>0) item.qualifiedName=parts.join('.');
    }
  }
  const typesByAddress=new Map(), protocolsByAddress=new Map();
  const ambiguousTypeAddrs=new Set(), ambiguousProtoAddrs=new Set();
  indexByCanonicalAddress(types,typesByAddress,ambiguousTypeAddrs);
  indexByCanonicalAddress(protocols,protocolsByAddress,ambiguousProtoAddrs);
  let joinWork=0;
  const joinBudget=10_000_000;
  const genericContexts=[];
  let genericContextsComplete=true,genericRemaining=Math.min(budget,4096);
  for(const type of types){
    if(signal?.aborted)return null;
    if(type.generic!==true)continue;
    if(genericRemaining<=0){genericContextsComplete=false;continue;}
    let context=null;
    try{context=await parseSwiftGenericContext(get,type,{...opts,budget:genericRemaining,readMangledName:readSwiftMangledName});}catch(error){if(signal?.aborted)return null;if(isCancellationError(error))throw error;context=null;}
    if(signal?.aborted)return null;
    if(context){genericContexts.push(context);type.genericContext=context;genericRemaining-=1+context.parameters.length+context.requirements.length;if(!context.complete)genericContextsComplete=false;
      if(context.defaultInstantiationPattern!=null){
        const pat=await exact(get,context.defaultInstantiationPattern,8);
        if(pat){
          const instFn=rel(context.defaultInstantiationPattern,i32(pat,0));
          if(instFn!=null&&!isOutsideExecRanges(instFn,opts)) type.instantiationFunction=instFn;
          const compFn=rel(context.defaultInstantiationPattern+4n,i32(pat,4));
          if(compFn!=null&&type.completionFunction==null&&!isOutsideExecRanges(compFn,opts)) type.completionFunction=compFn;
        }
      }
    }else{genericContextsComplete=false;}
  }
  let captures;
  try{captures=await parseSwiftCaptureSection(get,sectionRange(sections,['__swift5_capture','swift5_capture']),{...opts,readMangledName:readSwiftMangledName});}catch(error){if(signal?.aborted)return null;if(isCancellationError(error))throw error;captures={descriptors:[],completeness:{present:true,complete:false,parsed:0,scannedBytes:0,reason:'capture-section-parse-error'}};}
  if(signal?.aborted)return null;
  for(const p of protocols){
    if(signal?.aborted)return null;
    const scan=await parseSwiftProtocolRequirements(get,p,Math.min(budget,4096),parseNested);
    p.requirements=scan.requirements;
    p.requirementsComplete=scan.complete;
    if(!scan.complete){protoScan.completeness.complete=false;protoScan.completeness.invalidEntries++;warnings.push(`Swift protocol ${p.name||p.address}: requirement metadata is partial (${scan.reason||'unknown'}).`);}
  }
  for(const t of types)if(t.fieldDescriptor!=null){try{
    if(signal?.aborted)return null;
    const fieldScan=await parseSwiftFieldDescriptorScan(get,t.fieldDescriptor,Math.min(budget,4096),{...opts,parseNested});
    t.fields=fieldScan.fields;
    if(!fieldScan.completeness.complete){
      typeScan.completeness.complete=false;typeScan.completeness.invalidEntries++;
      warnings.push(`Swift type ${t.name||t.address}: field metadata is incomplete (${fieldScan.completeness.reason||'unknown'}).`);
    }
    for(const f of t.fields){
      if(f.mangledTypeEncoding?.complete===false)warnings.push(`Swift field ${t.name||t.address}.${f.name}: mangled type metadata is partial (${f.mangledTypeEncoding.reason||'unknown'}).`);
      else if(f.mangledTypeEncoding?.symbolicReferences?.length&&!f.mangledTypeEncoding.referencesResolved)warnings.push(`Swift field ${t.name||t.address}.${f.name}: symbolic mangled type reference remains unresolved.`);
    }
  }catch(error){if(isCancellationError(error))throw error;t.fields=[];warnings.push(`Swift type ${t.name||t.address}: field metadata could not be parsed.`);typeScan.completeness.complete=false;typeScan.completeness.invalidEntries++;}}
  if(signal?.aborted)return null;
  const autoVtables=await discoverSwiftClassVTables(get,types,budget,opts,parseNested);warnings.push(...autoVtables.warnings);
  const vtableSeedMap=new Map();for(const v of autoVtables.seeds)vtableSeedMap.set(`${String(v.typeAddress)}:${String(v.address)}`,v);for(const v of opts.vtables||[])vtableSeedMap.set(`${String(v.typeAddress)}:${String(v.address)}`,v);
  const vtables=[];let vtablesComplete=autoVtables.complete;for(const v of vtableSeedMap.values()){
    if(signal?.aborted)return null;
    const methods=await parseSwiftVTable(get,v.address,v.count,budget,parseNested,opts),expected=Math.min(normalizeBudget(v.count,0,100000),budget),x={...v,methods};if(methods.length!==expected||Number(v.count)>budget)vtablesComplete=false;vtables.push(x);joinWork++;const owner=joinWork>joinBudget?null:resolveCanonicalAddress(typesByAddress,ambiguousTypeAddrs,v.typeAddress);if(owner){owner.vtable=methods;owner.methods=methods;}else if(joinWork>joinBudget){vtablesComplete=false;warnings.push(`Swift vtable ${v.address}: type identity-resolution join budget exhausted, so auto-vtable projection is not proof-safe.`);}else if(v.typeAddress!=null&&ambiguousTypeAddrs.has(String(v.typeAddress))){vtablesComplete=false;warnings.push(`Swift vtable ${v.address}: type address ${v.typeAddress} is ambiguous across duplicate descriptors, so owner association is not proof-safe.`);}
  }
  for(const t of types){
    if(!t?.overrides?.length)continue;
    for(const ov of t.overrides){
      const baseClass=resolveCanonicalAddress(typesByAddress,ambiguousTypeAddrs,ov.baseClassAddress);
      if(baseClass){
        ov.baseClassName=preferredTypeName(baseClass)||baseClass.name||null;
        if(ov.baseMethodAddress!=null){
          const matched=(baseClass.vtable||[]).find((m)=>m.address===ov.baseMethodAddress);
          if(matched){
            ov.baseMethodSlot=matched.index;
            ov.baseMethodFlags=matched.flags;
            ov.async=!!matched.async;
          } else if(baseClass.vtableAddress!=null&&ov.baseMethodAddress>=baseClass.vtableAddress&&ov.baseMethodAddress<baseClass.vtableAddress+BigInt((baseClass.vtable||[]).length)*8n&&((ov.baseMethodAddress-baseClass.vtableAddress)%8n)===0n){
            ov.baseMethodSlot=Number((ov.baseMethodAddress-baseClass.vtableAddress)/8n);
          }
        }
      }
      if(ov.async&&ov.impl!=null){
        const resolved=await resolveAsyncFunctionPointer(get,ov.impl,opts);
        ov.impl=resolved.impl;
        if(resolved.asyncFunctionPointer!=null) ov.asyncFunctionPointer=resolved.asyncFunctionPointer;
      }
    }
  }
  const witnessTables=[];let witnessTablesComplete=true,witnessGap=false,witnessTablesSkipped=0;
  const witnessSeeds=[...(opts.witnessTables||[])],seedAddresses=new Set(witnessSeeds.map((w)=>String(w.address)));
  for(const c of conformances){
    if(signal?.aborted)return null;
    if(c.resilientWitnessEntries?.length){
      const proto=resolveCanonicalAddress(protocolsByAddress,ambiguousProtoAddrs,c.protocol);
      if(proto?.requirements?.length){
        for(const rw of c.resilientWitnessEntries){
          const req=proto.requirements.find((r)=>r.address===rw.requirement);
          if(req){rw.requirementSlot=req.index;rw.requirementKind=req.kind;}
        }
      }
    }
    if((c.witnessTableKind??0)!==0){witnessTablesComplete=false;witnessTablesSkipped++;warnings.push(`Swift conformance ${c.address}: witness table representation is not a concrete table, so automatic projection is not proof-safe.`);continue;}
    if(c.witnessTable==null||seedAddresses.has(c.witnessTable.toString()))continue;
    joinWork+=2;if(joinWork>joinBudget){witnessTablesComplete=false;witnessGap=true;warnings.push(`Swift conformance ${c.address}: type/protocol identity-resolution join budget exhausted, so automatic projection is not proof-safe.`);continue;}
    const protocol=resolveCanonicalAddress(protocolsByAddress,ambiguousProtoAddrs,c.protocol),type=c.typeReferenceKind<=1&&c.typeRef!=null?resolveCanonicalAddress(typesByAddress,ambiguousTypeAddrs,c.typeRef):null;
    if(pointerBytes==null){witnessTablesComplete=false;witnessGap=true;warnings.push(`Swift conformance ${c.address}: native pointer ABI is unknown, so witness table layout is not proof-safe for automatic projection.`);continue;}
    if(!protocol||!type||c.conditionalRequirements!==0||c.resilientWitnesses===true||c.genericWitnessTable===true||protocol.requirementsComplete!==true){witnessTablesComplete=false;witnessTablesSkipped++;warnings.push(`Swift conformance ${c.address}: witness table layout is not proof-safe for automatic projection.`);continue;}
    const requirements=protocol.requirements||[];
    if(requirements.length!==Number(protocol.numRequirements)||requirements.some((r)=>r.witnessCallable!==true)){witnessTablesComplete=false;witnessTablesSkipped++;warnings.push(`Swift conformance ${c.address}: non-callable protocol requirements prevent exact witness projection.`);continue;}
    if(!requirements.length)continue;
    const seed={address:c.witnessTable,count:requirements.length,entriesAddress:c.witnessTable+SWIFT_WITNESS_TABLE_FIRST_REQUIREMENT_OFFSET*BigInt(pointerBytes),typeAddress:type.address,typeName:type.name,protocolAddress:protocol.address,protocolName:protocol.name,source:'conformance'};
    witnessSeeds.push(seed);seedAddresses.add(c.witnessTable.toString());
  }
  for(const w of witnessSeeds){
    if(signal?.aborted)return null;
    const wtEntriesAddr=w.entriesAddress??((w.includesDescriptorHeader===true&&pointerBytes!=null)?BigInt(w.address)+SWIFT_WITNESS_TABLE_FIRST_REQUIREMENT_OFFSET*BigInt(pointerBytes):w.address);const entries=await parseSwiftWitnessTable(get,wtEntriesAddr,w.count,budget,{...opts,parseNested}),expected=Math.min(normalizeBudget(w.count,0,100000),budget);if(entries.length!==expected||Number(w.count)>budget||entries.some((x)=>x.resolved!==true))witnessTablesComplete=false;
    // An entry bound to another library was read: _swift_deletedMethodError marks a removed method.
    if(entries.length!==expected||Number(w.count)>budget||entries.some((x)=>x.resolved!==true&&!x.importName))witnessGap=true;
    witnessTables.push({...w,entries});
  }
  await enrichSwiftStaticTypeMetadata(get,types,typesByAddress,ambiguousTypeAddrs,sections,opts);
  const entryPoint=await parseSwiftEntrySection(get,entrySec,opts);
  const asyncHooks=await parseSwiftAsyncHookSection(get,asyncHookSec,opts);
  const completeness={types:typeScan.completeness,protocols:protoScan.completeness,conformances:confScan.completeness,vtables:{complete:vtablesComplete},witnessTables:{complete:witnessTablesComplete},genericContexts:{complete:genericContextsComplete},captures:captures.completeness};
  completeness.complete=Object.values(completeness).every((x)=>x?.complete===true);
  // REG-SWIFT-COVERAGE (tests/swift-metadata-coverage.test.mjs): `complete` is an
  // authority for exact identities and also requires every witness table to be
  // projected. That cannot happen while a table is generic or its protocol has
  // associated types, so every Swift app was reported as partly read, whatever
  // had happened. `coverage` answers the other question: was every record that
  // the file stores read? Skipped tables are counted, never dropped silently.
  const coverage={complete:!witnessGap&&Object.entries(completeness).every(([kind,x])=>kind==='complete'||kind==='witnessTables'||x?.complete===true),witnessTablesSkipped};
  return{runtime:'swift',types,protocols,conformances,vtables,witnessTables,genericContexts,captureDescriptors:captures.descriptors,entryPoint,asyncHooks,completeness,coverage,complete:completeness.complete,warnings};
}

function preferredTypeName(t){return t.qualifiedName||t.fullName||(t.moduleName&&t.name?`${t.moduleName}.${t.name}`:t.name)||null;}
function preferredProtocolName(p){return p.qualifiedName||p.fullName||(p.moduleName&&p.name?`${p.moduleName}.${p.name}`:p.name)||null;}
function canonicalTypeKey(t){return t?.address!=null?`type@${t.address.toString()}`:null;}
function canonicalProtocolKey(p){return p?.address!=null?`protocol@${p.address.toString()}`:null;}
function addNameCandidate(map,name,value){if(!name)return;let items=map.get(name);if(!items)map.set(name,items=[]);if(!items.includes(value))items.push(value);}
/* #2397 条件6: module/parent 情報が未証明（universe 未完走）のとき、
   裸の simple name を exact identity に昇格しない。qualified name（module 付き）
   と address identity は引き続き有効。universe が証明済みなら単独 simple name も可。 */
function finalizeUniqueNames(candidates,out,namesProven){for(const [name,items] of candidates)if(items.length===1&&(namesProven||name!==items[0].name))out.set(name,items[0]);}
/* Dispatch identity/slot authorities accept only primitive canonical
   representations: a structured value (array/object) must not launder into a
   real type/protocol identity or slot index through String()/Number()
   coercion (#5863). Addresses may be BigInt/safe-integer/string; names are
   strings; slots are non-negative safe integers. */
function canonicalIdentityText(value){
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}
function resolveTypeIdentity(index,value){if(value==null)return null;const raw=canonicalIdentityText(value);if(raw==null)return null;if(raw.startsWith('type@')&&index.typesByAddress.has(raw.slice(5)))return raw;const byAddress=index.typesByAddress.get(raw);if(byAddress)return canonicalTypeKey(byAddress);const byName=index.typesByName.get(raw);return byName?canonicalTypeKey(byName):null;}
function resolveProtocolIdentity(index,value){if(value==null)return null;const raw=canonicalIdentityText(value);if(raw==null)return null;if(raw.startsWith('protocol@')&&index.protocolsByAddress.has(raw.slice(9)))return raw;const byAddress=index.protocolsByAddress.get(raw);if(byAddress)return canonicalProtocolKey(byAddress);const byName=index.protocolsByName.get(raw);return byName?canonicalProtocolKey(byName):null;}
function canonicalDispatchSlot(value){return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;}

export function buildSwiftRuntimeIndex(model={}){
  const typesByAddress=new Map(),typesByName=new Map(),typesBySimpleName=new Map(),protocolsByAddress=new Map(),protocolsByName=new Map(),protocolsBySimpleName=new Map();
  const typeNameCandidates=new Map(),protocolNameCandidates=new Map(),conformancesByType=new Map(),vtablesByType=new Map(),witnessesByPair=new Map();
  for(const t of model.types||[]){if(t.address!=null)typesByAddress.set(t.address.toString(),t);if(t.name){let a=typesBySimpleName.get(t.name);if(!a)typesBySimpleName.set(t.name,a=[]);a.push(t);addNameCandidate(typeNameCandidates,t.name,t);addNameCandidate(typeNameCandidates,preferredTypeName(t),t);}}
  const namesProven=model.complete===true;
  finalizeUniqueNames(typeNameCandidates,typesByName,namesProven);
  for(const p of model.protocols||[]){if(p.address!=null)protocolsByAddress.set(p.address.toString(),p);if(p.name){let a=protocolsBySimpleName.get(p.name);if(!a)protocolsBySimpleName.set(p.name,a=[]);a.push(p);addNameCandidate(protocolNameCandidates,p.name,p);addNameCandidate(protocolNameCandidates,preferredProtocolName(p),p);}}
  finalizeUniqueNames(protocolNameCandidates,protocolsByName,namesProven);
  for(const c of model.conformances||[]){const type=c.typeReferenceKind<=1&&c.typeRef!=null?typesByAddress.get(c.typeRef.toString())||null:null,proto=protocolsByAddress.get(c.protocol?.toString())||null,typeKey=canonicalTypeKey(type),protoKey=canonicalProtocolKey(proto);if(typeKey){let a=conformancesByType.get(typeKey);if(!a){a=[];conformancesByType.set(typeKey,a);}a.push({...c,typeName:preferredTypeName(type),typeIdentity:typeKey,protocolName:proto?preferredProtocolName(proto):c.protocolName??null,protocolIdentity:protoKey});if(protoKey)witnessesByPair.set(`${typeKey}:${protoKey}`,c);}}
  for(const v of model.vtables||[]){const owner=typesByAddress.get(String(v.typeAddress))||(v.typeName?typesByName.get(v.typeName):null),key=canonicalTypeKey(owner);if(key)vtablesByType.set(key,v.methods||[]);}for(const t of model.types||[]){const key=canonicalTypeKey(t);if(key&&t.vtable?.length)vtablesByType.set(key,t.vtable);}
  const genericContextsByType=new Map(),captureDescriptorsByAddress=new Map();
  for(const context of model.genericContexts||[]){const key=String(context.typeAddress),rows=genericContextsByType.get(key)||[];rows.push(context);genericContextsByType.set(key,rows);}
  for(const descriptor of model.captureDescriptors||[]){const key=String(descriptor.address),rows=captureDescriptorsByAddress.get(key)||[];rows.push(descriptor);captureDescriptorsByAddress.set(key,rows);}
  return{runtime:'swift',model,typesByAddress,typesByName,typesBySimpleName,protocolsByAddress,protocolsByName,protocolsBySimpleName,conformancesByType,vtablesByType,witnessesByPair,genericContextsByType,captureDescriptorsByAddress};
}

export function resolveSwiftDispatch(index,call={}){
  if(!call)return{resolved:null,candidates:[],confidence:0,complete:false};
  if(call.target!=null)return{kind:'direct',resolved:{target:call.target,name:call.name||null},candidates:[],confidence:call.name?0.99:0.9,complete:true};
  if(!index)return{kind:call.kind||'indirect',resolved:null,candidates:[],confidence:0,complete:false};
  const universeComplete=index.model?.complete===true;
  if(call.kind==='vtable'&&(call.typeAddress!=null||call.typeName!=null)&&call.slot!=null){const slot=canonicalDispatchSlot(call.slot);const typeKey=resolveTypeIdentity(index,call.typeAddress??call.typeName);if(!typeKey||slot==null)return{kind:'vtable',resolved:null,candidates:[],confidence:0.2,complete:universeComplete};const methods=index.vtablesByType.get(typeKey)||[],m=methods.find((x)=>x.index===slot);return m?{kind:'vtable',resolved:m,candidates:[m],confidence:0.9,complete:true}:{kind:'vtable',resolved:null,candidates:[],confidence:0.2,complete:universeComplete};}
  if((call.kind==='witness'||call.kind==='existential')&&(call.typeAddress!=null||call.typeName)&&(call.protocolAddress!=null||call.protocolName)&&call.slot!=null){const slot=canonicalDispatchSlot(call.slot),typeKey=resolveTypeIdentity(index,call.typeAddress??call.typeName),protoKey=resolveProtocolIdentity(index,call.protocolAddress??call.protocolName);if(!typeKey||!protoKey||slot==null)return{kind:call.kind,resolved:null,candidates:[],confidence:0.2,conformance:null,complete:universeComplete};const conf=index.witnessesByPair.get(`${typeKey}:${protoKey}`),table=(index.model.witnessTables||[]).find((w)=>{if(conf?.witnessTable!=null&&String(w.address)===conf.witnessTable.toString())return true;const wType=resolveTypeIdentity(index,w.typeAddress??w.typeName),wProto=resolveProtocolIdentity(index,w.protocolAddress??w.protocolName);return wType===typeKey&&wProto===protoKey;}),entry=table?.entries?.find((x)=>x.index===slot);if(entry)return{kind:call.kind,resolved:entry,candidates:[entry],confidence:0.86,conformance:conf||null,complete:true};return{kind:call.kind,resolved:null,candidates:[],confidence:conf?0.55:0.2,conformance:conf||null,complete:universeComplete};}
  return{kind:call.kind||'indirect',resolved:null,candidates:[],confidence:0.15,complete:universeComplete};
}

export function swiftCallingConvention({name='',mangled='',metadata=null,attributes=null}={}){const sym=demangleSwiftSymbol(mangled||name),a=attributes||{},async=a.async!=null?!!a.async:!!sym.async,throws=a.throws!=null?!!a.throws:!!sym.throws;return{runtime:'swift',swiftself:a.swiftself!==false,swiftasync:async,swiftthrows:throws,indirectResult:!!a.indirectResult,context:a.context!==false,errorResult:throws||!!a.errorResult,metadataArguments:Number(a.metadataArguments??(metadata?.generic?1:0)),representation:async&&throws?'await-throwing':async?'await':throws?'throwing':'normal'};}
const SWIFT_NOISE=[/^_?swift_(retain|release|bridgeObjectRetain|bridgeObjectRelease|unknownObjectRetain|unknownObjectRelease|beginAccess|endAccess|copyPOD|destroyPOD)\b/,/^_?swift_get(TypeByMangledName|SingletonMetadata|GenericMetadata|WitnessTable|AssociatedTypeWitness)\b/,/metadata accessor/i,/(copy|destroy) value witness/i];
export function classifySwiftRuntimeCall(name){const n=String(name||'');if(SWIFT_NOISE.some((r)=>r.test(n)))return{runtime:'swift',noise:true,category:/metadata|TypeBy|Metadata/.test(n)?'metadata':'ownership',name:n};if(/^_?swift_/.test(n)||/^_?\$[sS]/.test(n))return{runtime:'swift',noise:false,category:'runtime',name:n};return null;}
export function formatSwiftCall(name,args=[],convention={}){const cc=convention.representation?convention:swiftCallingConvention({name,attributes:convention}),readable=demangleSwiftSymbol(name).demangled||name||'unknown_call',prefix=cc.swiftasync?'await ':'',throwing=cc.swiftthrows?'try ':'';return`${throwing}${prefix}${readable}(${args.join(', ')})`;}
