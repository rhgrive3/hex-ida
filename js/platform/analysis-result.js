import { functionSeedConfidence, isExactFunctionSeed } from './worker-validation.js';
import { functionSeed } from '../binary/model.js';
import { elfLoaderEntrySectionAnalysisWindow } from '../binary/elf-mapping.js';
import { decodeDwarfFrameBase, decodeDwarfLocation, extractFunctionPrototypes, receivedFormals, subprogramEntry } from '../analysis/debug/dwarf.js';
import { dwarfSectionKey, parseDwarfForests, prepareDwarfSections } from '../analysis/debug/dwarf-sections.js';
import { resolveStrippedObjcMethods } from '../analysis/apple/objc-method-resolver.js';

function provenance(source, confidence = 1) {
  return { source: source || 'binary-metadata', confidence, confirmed: true };
}

function statusReasons(value, prefix, out) {
  if (!value || typeof value !== 'object') return;
  if (value.complete === false) out.push(`${prefix}:incomplete`);
  if (value.importsComplete === false) out.push(`${prefix}:imports-incomplete`);
  if (value.symbolsComplete === false) out.push(`${prefix}:symbols-incomplete`);
  if (value.bindingSitesComplete === false) out.push(`${prefix}:binding-sites-incomplete`);
  for (const reason of [value.partialReason, value.importsPartialReason, value.symbolsPartialReason, value.bindingSitesPartialReason]) {
    if (reason) out.push(`${prefix}:${reason}`);
  }
  for (const reason of value.reasons || []) out.push(`${prefix}:${reason}`);
  for (const reason of value.bindingSiteReasons || []) out.push(`${prefix}:${reason}`);
}

function dyldBindingReasons(value, out) {
  if (!value || typeof value !== 'object') return;
  statusReasons(value, 'dyld-bindings', out);
  const streams = value.streams && typeof value.streams === 'object' ? value.streams : value;
  for (const [kind, status] of Object.entries(streams)) {
    if (kind === 'complete' || kind === 'streams') continue;
    statusReasons(status, `dyld-${kind}`, out);
  }
}

function metadataObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const MACHO_ABSENT_COMPONENT = Object.freeze({ complete: true, notPresent: true });
const MACHO_ABSENT_DYLD_BINDINGS = Object.freeze({
  complete: true,
  notPresent: true,
  streams: Object.freeze({}),
});

function dyldBindingCompleteness(value) {
  if (value == null) return { affirmative: false, unknown: false };
  if (!metadataObject(value)) return { affirmative: false, unknown: true };
  const hasStreams = Object.prototype.hasOwnProperty.call(value, 'streams');
  if (hasStreams && !metadataObject(value.streams)) return { affirmative: false, unknown: true };
  const streams = hasStreams ? value.streams : value;
  const entries = Object.entries(streams).filter(([kind]) => kind !== 'complete' && kind !== 'streams');
  const unknownStream = entries.some(([, status]) => !metadataObject(status) || status.complete !== true);
  if (value.complete === false) return { affirmative: false, unknown: true };
  if (value.complete === true) return { affirmative: true, unknown: unknownStream };
  return { affirmative: entries.length > 0 && !unknownStream, unknown: entries.length === 0 || unknownStream };
}

export function machoSymbolTruth(image) {
  if (!image || image.format !== 'macho') return null;
  const metadata = image.metadata || {};
  const reasons = [];
  // Sample authority inputs once: accessor-backed metadata must not change the
  // decision between validation and rendering of the normalized components.
  const aggregate = metadata.machoMetadata;
  const loadCommands = metadata.loadCommands;
  const ncmds = metadata.ncmds;
  const rawChainedFixups = metadata.chainedFixups;
  const rawExportTrie = metadata.exportTrie;
  const rawDyldBindings = metadata.dyldBindings;
  // Missing optional dyld components mean "not present" only after the Mach-O
  // loader has positively completed its load-command scan.  A caller-created
  // metadata object with one complete subcomponent must not mint parser-wide
  // completeness merely because the other components are absent (#4935).
  const commandsComplete = Number.isSafeInteger(loadCommands) && loadCommands >= 0
    && Number.isSafeInteger(ncmds) && loadCommands === ncmds;
  // REG-RESULT-SYMTAB (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
  // #3765 keeps malformed starts in aggregate coverage. A failure isolated to
  // that stream cannot invalidate symbols. A shared budget stop can also skip
  // later imports and exports, so never exempt budget:* or mixed failures.
  const failures = aggregate?.reasons;
  const startsOnly = commandsComplete && metadataObject(aggregate) && aggregate.complete === false
    && metadata.functionStarts?.complete === false
    && Array.isArray(failures) && failures.length === 1
    && ['function-starts-invalid-payload', 'function-starts-unsupported-arch', 'function-starts:source-cache-budget']
      .includes(failures[0]);
  const metadataBudget = startsOnly ? { ...aggregate, complete:true, reasons:[] } : aggregate;
  const parserScanComplete = commandsComplete && metadataObject(metadataBudget) && metadataBudget.complete === true;
  const chainedFixups = rawChainedFixups == null && parserScanComplete ? MACHO_ABSENT_COMPONENT : rawChainedFixups;
  const exportTrie = rawExportTrie == null && parserScanComplete ? MACHO_ABSENT_COMPONENT : rawExportTrie;
  const dyldBindings = rawDyldBindings == null && parserScanComplete ? MACHO_ABSENT_DYLD_BINDINGS : rawDyldBindings;
  const components = [metadataBudget, chainedFixups, exportTrie, dyldBindings];
  const componentStatuses = components.map((value, index) => index === 3
    ? dyldBindingCompleteness(value)
    : value == null
      ? { affirmative: false, unknown: false }
      : { affirmative: metadataObject(value) && value.complete === true, unknown: !metadataObject(value) || value.complete !== true });
  const allComponentsComplete = componentStatuses.every((status) => status.affirmative && !status.unknown);
  statusReasons(metadataBudget, 'metadata-budget', reasons);
  statusReasons(chainedFixups, 'chained-fixups', reasons);
  statusReasons(exportTrie, 'export-trie', reasons);
  dyldBindingReasons(dyldBindings, reasons);
  if (!allComponentsComplete && reasons.length === 0) reasons.push('symbol-metadata-unavailable');
  const unique = [...new Set(reasons)].slice(0, 64);
  return {
    source: 'BinaryImage', normalized: true, complete: allComponentsComplete && unique.length === 0, reasons: unique,
    components: {
      chainedFixups: chainedFixups || null,
      dyldBindings: dyldBindings || null,
      exportTrie: exportTrie || null,
      metadataBudget: metadataBudget || null,
    },
  };
}

// PR #10239 (tests/ui/issue-bainary-L5-evidence-tab.test.mjs): a trailing
// .dynsym byte or truncated COFF table leaves usable names, even zero names,
// without proving a total. Keep this separate from function discovery caps.
function binarySymbolTruth(image) {
  if (image.format === 'macho') return machoSymbolTruth(image);
  const metadata = image.metadata;
  const reasons = [];
  if (image.format === 'elf') {
    const budget = metadata?.elfMetadata;
    // #10239 (issue-bainary-L5-evidence-tab): a malformed relocation
    // or SHT_DYNAMIC entry need not affect the already decoded names.
    // Keep PT_DYNAMIC and unknown failures conservative.
    const independent = budget?.complete === false && Array.isArray(budget.reasons)
      && budget.reasons.length > 0 && budget.reasons.every(reason => /^(?:budget:)?(?:eh-frame-|relocations?[:-]|dynamic-section[:-])/.test(reason));
    if (!independent) statusReasons(budget, 'elf', reasons);
    if (metadata?.programDynamicPartial === true) reasons.push('elf:program-dynamic-incomplete');
    if (!independent && budget?.complete !== true && !reasons.length) reasons.push('elf:symbol-metadata-unavailable');
  } else if (image.format === 'pe') {
    // peMetadata also covers independent directories such as exceptions.
    const budget = metadata?.peMetadata;
    if (budget?.complete !== false) return null;
    for (const reason of budget.reasons || []) {
      if (/^(?:budget:)?(?:coff[:-]|COFF symbol|(?:delay-)?imports?[:-]|exports?[:-]|PE (?:delay )?(?:import|export))/.test(reason)) reasons.push('pe:' + reason);
    }
    if (!reasons.length) return null;
  } else return null;
  return { source:'BinaryImage', normalized:true, complete:reasons.length === 0, reasons:reasons.slice(0, 64) };
}

function u64Address(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError('analysis-address-unsafe-number');
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!text || !/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(text)) throw new TypeError('analysis-address-invalid-string');
    value = text;
  } else if (typeof value !== 'bigint') {
    throw new TypeError('analysis-address-invalid');
  }
  const addr = BigInt(value);
  if (addr < 0n || addr > 0xffffffffffffffffn) throw new RangeError('analysis-address-out-of-range');
  return addr;
}

// Canonical-name ranking for same-address raw evidence.
//
// One raw image can publish several records for a single address: an AAELF64
// `$x`/`$d` mapping marker and the STT_FUNC it describes, a `symtab` entry and
// its `dynsym` twin, an export and the symbol behind it. Whichever record owns
// the canonical display/function name must be decided by published semantic
// evidence — never by the order the provider happened to emit the records in,
// which is what made `[$x, foo]` and `[foo, $x]` disagree.
//
// Every tier below is derived from parser metadata only: record kind (the st_info
// type/class the parser decoded), binding, and the published size. Name text is
// used exclusively as the last deterministic tie-break, so no `$x`-shaped string
// is ever special-cased. The raw records are left untouched: a mapping marker
// keeps its record in `image.symbols`, its code/data authority in
// `metadata.aarch64MappingSymbols`/`metadata.riscvIsa`, and its `$d` intervals in
// `image.dataInCode`. Only this naming projection changes.
//
// Deliberately absent: the parser's own record ordinals (`tableIndex`, `index`).
// They look like tie-break evidence, but they are the physical position of the
// record in the symbol table (`index: i, tableIndex: table.index` in the ELF
// reader) and `BinaryImage.finalize()` sorts symbols by address with a stable
// sort, so two records for one address arrive here in exactly their table order.
// Ranking on them would reintroduce the same defect one layer down: two
// indistinguishable aliases for one address would take their canonical name from
// how the assembler or linker happened to lay the table out. The ordinals remain
// valid — and are still used — as identity keys for relocation lookup
// (`symbolsByTable`, `${tableIndex}:${index}`), which is a different question
// from which name an address should display.
const CALLABLE_SYMBOL_KINDS = new Set(['function', 'indirect-function', 'indirect']);
const DATA_SYMBOL_KINDS = new Set(['object', 'tls', 'common']);
// Binding evidence. STB_GLOBAL, STB_WEAK and STB_GNU_UNIQUE all *define* the
// address and are ranked together on purpose:
//
//   * Weakness is a link-time rule — "a strong definition of the same name
//     overrides this one". By the time an image is being described the link is
//     over, no second definition is coming, and a surviving weak definition is a
//     definition like any other, so its weak bit says nothing about which name
//     is the canonical identity.
//   * Ordering them would let an authoring idiom pick the displayed name:
//     glibc-style `weak_alias (__printf, printf)` puts a strong `__printf` and a
//     weak `printf` at one address, and a strong/weak rank would silently demote
//     the public spelling. That is a layout/authoring artifact deciding user
//     visible names — the very class of defect this ranking removes.
//   * STB_GNU_UNIQUE is a process-wide unique definition, i.e. stronger than
//     global in preemption terms and equal in naming terms; a rule placing it
//     below or above STB_GLOBAL would have no naming basis either way.
//
// The one split that does carry naming meaning is file-scoped vs link-visible,
// and it matches the linkage notion the ELF reader already publishes
// (`externallyVisible = bind === 1 || bind === 2 || bind === STB_GNU_UNIQUE`):
// a local record (or one with no binding evidence, or an OS/processor-specific
// `bind-N`, which the reader also treats as not externally visible) is
// file-scoped, so a non-local definition of the same address owns the identity.
const LINK_VISIBLE_BINDINGS = new Set(['weak', 'global', 'gnu-unique']);

function publishedSymbolSize(record) {
  const size = record?.size;
  if (typeof size === 'bigint') return size;
  if (typeof size === 'number' && Number.isSafeInteger(size)) return BigInt(size);
  if (typeof size === 'string' && /^(?:0|[1-9][0-9]*)$/.test(size.trim())) {
    try { return BigInt(size.trim()); } catch { return 0n; }
  }
  return 0n;
}

/**
 * How much identity the parser actually declared for this record:
 *
 *   3  a callable body      (STT_FUNC / STT_GNU_IFUNC)
 *   2  a typed data object  (STT_OBJECT / STT_TLS / STT_COMMON)
 *   1  any other declared type
 *   0  no declared identity (STT_NOTYPE, or no type metadata at all)
 *
 * Every ELF psABI mapping symbol — the AArch64 `$x`/`$d` family included — is a
 * local, zero-sized STT_NOTYPE record, i.e. tier 0. A callable FUNC/IFUNC, or any
 * typed identity, therefore always outranks it without inspecting the marker's
 * name or reading an architecture-specific mapping table.
 */
function symbolIdentityRank(record) {
  const kind = record?.kind;
  if (CALLABLE_SYMBOL_KINDS.has(kind)) return 3;
  if (DATA_SYMBOL_KINDS.has(kind)) return 2;
  if (typeof kind !== 'string' || kind === 'type-0') return 0;
  return 1;
}

function symbolBindingRank(record) {
  return LINK_VISIBLE_BINDINGS.has(record?.binding) ? 1 : 0;
}

function canonicalNameEvidence(record) {
  return {
    identity: symbolIdentityRank(record),
    sized: publishedSymbolSize(record) > 0n ? 1 : 0,
    binding: symbolBindingRank(record),
    // Primitive strings only: a provider-supplied structured `source` must never
    // see its coercion hooks executed by a naming decision (#4739).
    source: typeof record?.source === 'string' ? record.source : '',
  };
}

/**
 * Total order over same-address candidates: declared identity first, then a
 * published extent, then binding linkage. Only records with equivalent semantic
 * evidence use the source bucket as a tie-break, followed by name and source.
 * This prevents a low-evidence import/export record from displacing a defined
 * callable or typed symbol solely because it was collected from a higher-priority
 * provider, while keeping provider preference for otherwise equivalent aliases.
 *
 * Every discriminator is independent of raw input order, including physical
 * symbol-table ordinals, so provider/list permutations cannot change the winner.
 */
function canonicalNameIsStronger(candidate, incumbent) {
  const a = canonicalNameEvidence(candidate.record);
  const b = canonicalNameEvidence(incumbent.record);
  if (a.identity !== b.identity) return a.identity > b.identity;
  if (a.sized !== b.sized) return a.sized > b.sized;
  if (a.binding !== b.binding) return a.binding > b.binding;
  if (candidate.priority !== incumbent.priority) return candidate.priority > incumbent.priority;
  if (candidate.name !== incumbent.name) return candidate.name < incumbent.name;
  return a.source < b.source;
}


/** Raw debug sections from the caller, or else from an image that holds them. */
function collectDwarfSections(image, dwarfSections) {
  const rows = [];
  const add = (row) => {
    if (row?.bytes instanceof Uint8Array && row.bytes.byteLength > 0 && dwarfSectionKey(row.name, row.segment ?? null)) rows.push(row);
  };
  const addAll = (value) => {
    if (Array.isArray(value)) value.forEach(add);
    else if (value && typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) add(item instanceof Uint8Array ? { name, bytes:item } : { name, ...item });
    }
  };
  const hasInfo = () => rows.some((row) => dwarfSectionKey(row.name)?.key === 'debug_info');
  addAll(dwarfSections);
  if (!hasInfo()) addAll(image?.debugSections);
  if (!hasInfo()) addAll(image?.sections);
  return hasInfo() ? rows : null;
}

function resolveDwarfEndian(image) {
  const raw = String(image?.endian ?? image?.metadata?.endian ?? '').trim().toLowerCase();
  if (raw === 'big' || raw === 'be' || raw === 'msb' || raw === 'big-endian') return 'big';
  if (raw === 'little' || raw === 'le' || raw === 'lsb' || raw === 'little-endian') return 'little';
  return 'little';
}

const DWARF_TAG = Object.freeze({
  array_type: 0x01,
  class_type: 0x02,
  enumeration_type: 0x04,
  formal_parameter: 0x05,
  lexical_block: 0x0b,
  member: 0x0d,
  pointer_type: 0x0f,
  compile_unit: 0x11,
  partial_unit: 0x3c,
  structure_type: 0x13,
  subroutine_type: 0x15,
  typedef: 0x16,
  union_type: 0x17,
  inheritance: 0x1c,
  inlined_subroutine: 0x1d,
  enumerator: 0x28,
  reference_type: 0x10,
  rvalue_reference_type: 0x42,
  ptr_to_member_type: 0x1f,
  restrict_type: 0x37,
  atomic_type: 0x47,
  subrange_type: 0x21,
  base_type: 0x24,
  const_type: 0x26,
  subprogram: 0x2e,
  namespace: 0x39,
  variable: 0x34,
  volatile_type: 0x35,
});

const DWARF_AT = Object.freeze({
  location: 0x02,
  name: 0x03,
  byte_size: 0x0b,
  bit_offset: 0x0c,
  bit_size: 0x0d,
  low_pc: 0x11,
  upper_bound: 0x2f,
  abstract_origin: 0x31,
  count: 0x37,
  data_member_location: 0x38,
  declaration: 0x3c,
  encoding: 0x3e,
  frame_base: 0x40,
  specification: 0x47,
  type: 0x49,
  data_bit_offset: 0x6b,
  const_value: 0x1c,
  virtuality: 0x4c,
});

const DWARF_UNIT_REL_FORMS = new Set([0x11, 0x12, 0x13, 0x14, 0x15]);
const DWARF_NON_LOCAL_REF_FORMS = new Set([0x1c, 0x20, 0x24]);
const DWARF_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function dwarfNumeric(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  return null;
}

function dwarfRefTarget(entry, owner, dies) {
  if (!entry || entry.value == null || DWARF_NON_LOCAL_REF_FORMS.has(entry.form)) return null;
  const raw = dwarfNumeric(entry.value);
  if (raw == null) return null;
  const target = dies.get(DWARF_UNIT_REL_FORMS.has(entry.form) && owner?.unit ? owner.unit.start + raw : raw);
  return target?.signatureTarget ?? target ?? null;
}

function dwarfAttr(die, attr) {
  return die?.attributes?.get(attr)?.value ?? null;
}

function dwarfEffectiveAttr(die, attr, dies) {
  if (!die) return null;
  const direct = die.attributes?.get(attr);
  if (direct) return { entry: direct, owner: die };
  let cur = die;
  const seen = new Set([die.offset]);
  for (let depth = 0; depth < 8 && (cur?.attributes?.has(DWARF_AT.specification) || cur?.attributes?.has(DWARF_AT.abstract_origin)); depth += 1) {
    const refAttr = cur.attributes.get(DWARF_AT.specification) ?? cur.attributes.get(DWARF_AT.abstract_origin);
    const next = dwarfRefTarget(refAttr, cur, dies);
    if (!next || seen.has(next.offset)) break;
    seen.add(next.offset);
    const inherited = next.attributes?.get(attr);
    if (inherited) return { entry: inherited, owner: next };
    cur = next;
  }
  return null;
}

function dwarfTypeTarget(die, dies) {
  const eff = dwarfEffectiveAttr(die, DWARF_AT.type, dies);
  return eff ? dwarfRefTarget(eff.entry, eff.owner, dies) : null;
}

function dwarfIdentifier(name) {
  if (typeof name !== 'string' || !name || name.length > 256) return null;
  const word = name.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return !word ? null : /^\d/.test(word) ? `_${word}` : word;
}

/** `_vptr$Base` (Clang) and `_vptr.Base` (GCC) as the C identifier `_vptr_Base`. */
function dwarfFieldName(name) {
  return typeof name === 'string' && /^_vptr[$.]/.test(name) ? name.replace(/[$.]/g, '_') : name;
}

/** Elements in one array dimension: clang writes the count, GCC the last index. */
function dwarfArrayCount(subrange) {
  const upper = dwarfNumeric(dwarfAttr(subrange, DWARF_AT.upper_bound));
  return dwarfNumeric(dwarfAttr(subrange, DWARF_AT.count)) ?? (upper != null ? upper + 1 : null);
}

function dwarfMemberOffset(die, isUnion) {
  const entry = die.attributes?.get(DWARF_AT.data_member_location);
  if (!entry || entry.value == null) return isUnion ? 0 : null;
  const num = dwarfNumeric(entry.value);
  if (num != null) return num;
  // DWARF 2/3 exprloc: DW_OP_plus_uconst (0x23) followed by ULEB128
  if (entry.value instanceof Uint8Array && entry.value.length >= 2 && entry.value[0] === 0x23) {
    let acc = 0n;
    let shift = 0n;
    for (let i = 1; i < entry.value.length; i += 1) {
      const b = entry.value[i];
      acc |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return dwarfNumeric(acc);
      shift += 7n;
      if (shift > 56n) return null;
    }
  }
  return null;
}

function dwarfCBaseType(name, size, encoding) {
  const n = typeof name === 'string' ? name.trim() : '';
  if (n === 'float' || (encoding === 0x04 && size === 4)) return 'float';
  if (n === 'double' || (encoding === 0x04 && size === 8)) return 'double';
  if (n === '_Bool' || n === 'bool' || encoding === 0x02) return 'bool';
  const unsigned = encoding === 0x07 || encoding === 0x08 || /\bunsigned\b/.test(n);
  // Plain char is unsigned on Arm Linux and Android; it is still text.
  if (size === 1) return n === 'char' ? 'char' : unsigned ? 'uint8_t' : 'int8_t';
  if (size === 2) return unsigned ? 'uint16_t' : 'int16_t';
  if (size === 4) return unsigned ? 'uint32_t' : 'int32_t';
  if (size === 8) return unsigned ? 'uint64_t' : 'int64_t';
  return n || 'uint64_t';
}

// PR10226 (metadata-engine-bindings.test.mjs): preserve the scope of
// cocos2d::CCLayer before the C identifier index merges short names.
// Never invent an owner for local, anonymous or cyclic parent chains.
function scopedLayoutName(die, name, dies) {
  let parent = die.parent;
  for (let depth = 0; parent != null; depth++) {
    if (depth >= 32) return null;
    const owner = dies.get(parent);
    if (!owner) return null;
    if (owner.tag === DWARF_TAG.compile_unit || owner.tag === DWARF_TAG.partial_unit) break;
    if (owner.tag !== DWARF_TAG.namespace && owner.tag !== DWARF_TAG.class_type &&
        owner.tag !== DWARF_TAG.structure_type && owner.tag !== DWARF_TAG.union_type) return null;
    const part = dwarfAttr(owner, DWARF_AT.name);
    if (typeof part !== 'string' || part.length + name.length > 4094 || !DWARF_IDENT_RE.test(part)) return null;
    name = part + '::' + name;
    parent = owner.parent;
  }
  return name;
}

export function extractDwarfStructTypesAndFunctions(parsed, knownShapes = new Map()) {
  const dwarfTypes = {};
  const functionDwarfTypes = {};
  const dwarfGlobals = new Map();
  const dies = parsed?.dies;
  if (!(dies instanceof Map) || dies.size === 0) return { dwarfTypes, functionDwarfTypes, dwarfGlobals };

  const membersByParent = new Map();
  const subrangesByParent = new Map();
  const paramsByParent = new Map();
  const varsByParent = new Map();
  const typedefsByTarget = new Map();
  const basesByParent = new Map();
  const enumeratorsByParent = new Map();
  const collect = (map, die) => {
    const list = map.get(die.parent);
    if (list) list.push(die); else map.set(die.parent, [die]);
  };

  for (const die of dies.values()) {
    if (die.tag === DWARF_TAG.member && die.parent != null) {
      let list = membersByParent.get(die.parent);
      if (!list) { list = []; membersByParent.set(die.parent, list); }
      list.push(die);
    } else if (die.tag === DWARF_TAG.subrange_type && die.parent != null) {
      let list = subrangesByParent.get(die.parent);
      if (!list) { list = []; subrangesByParent.set(die.parent, list); }
      list.push(die);
    } else if (die.tag === DWARF_TAG.formal_parameter && die.parent != null) {
      let list = paramsByParent.get(die.parent);
      if (!list) { list = []; paramsByParent.set(die.parent, list); }
      list.push(die);
    } else if (die.tag === DWARF_TAG.variable && die.parent != null) {
      let list = varsByParent.get(die.parent);
      if (!list) { list = []; varsByParent.set(die.parent, list); }
      list.push(die);
    } else if (die.tag === DWARF_TAG.inheritance && die.parent != null) {
      collect(basesByParent, die);
    } else if (die.tag === DWARF_TAG.enumerator && die.parent != null) {
      collect(enumeratorsByParent, die);
    } else if (die.tag === DWARF_TAG.typedef) {
      const tdName = dwarfAttr(die, DWARF_AT.name);
      if (typeof tdName === 'string' && DWARF_IDENT_RE.test(tdName)) {
        const target = dwarfTypeTarget(die, dies);
        if (target) {
          let names = typedefsByTarget.get(target.offset);
          if (!names) { names = []; typedefsByTarget.set(target.offset, names); }
          if (!names.includes(tdName)) names.push(tdName);
        }
      }
    }
  }

  // Assign a canonical identifier name to each complete struct/union/class DIE.
  const structNameByOffset = new Map();
  const structDieByName = new Map();
  const engineDieByName = new Map();
  // What a member's type is, spelled the same by every unit that includes the
  // header. A base type counts by encoding and size: C says `long int` where
  // C++ says `long`. A record counts by name, whether declared or complete.
  const typeShape = (die, depth = 0) => {
    const type = dwarfTypeTarget(die, dies);
    if (!type || depth > 8) return '';
    const name = dwarfAttr(type, DWARF_AT.name);
    if (type.tag === DWARF_TAG.base_type) return `${dwarfAttr(type, DWARF_AT.encoding)}/${dwarfAttr(type, DWARF_AT.byte_size)}`;
    if (type.tag === DWARF_TAG.typedef || type.tag === DWARF_TAG.const_type || type.tag === DWARF_TAG.volatile_type) return typeShape(type, depth + 1);
    if (typeof name === 'string') return scopedLayoutName(type, name, dies) ?? name;
    const counts = (subrangesByParent.get(type.offset) || []).map((s) => dwarfArrayCount(s) ?? '?');
    return `${type.tag}[${counts.join(',')}](${typeShape(type, depth + 1)})`;
  };
  const memberShape = (m) => [dwarfAttr(m, DWARF_AT.name), dwarfMemberOffset(m, true), dwarfAttr(m, DWARF_AT.bit_size) ?? '',
    dwarfAttr(m, DWARF_AT.data_bit_offset) ?? dwarfAttr(m, DWARF_AT.bit_offset) ?? '', typeShape(m)].join('@');
  const layoutShape = (die) => [die.tag === DWARF_TAG.union_type, dwarfAttr(die, DWARF_AT.byte_size),
    ...(basesByParent.get(die.offset) || []).map((base) => `:${memberShape(base)}`),
    ...(membersByParent.get(die.offset) || []).map(memberShape)].join('|');
  for (const die of dies.values()) {
    if (die.tag !== DWARF_TAG.structure_type && die.tag !== DWARF_TAG.union_type && die.tag !== DWARF_TAG.class_type) continue;
    const isDecl = Boolean(dwarfAttr(die, DWARF_AT.declaration));
    const byteSize = dwarfNumeric(dwarfAttr(die, DWARF_AT.byte_size));
    const members = membersByParent.get(die.offset);
    if (isDecl || byteSize == null || !(members?.length || basesByParent.has(die.offset))) continue;
    const rawName = dwarfAttr(die, DWARF_AT.name);
    const tdNames = typedefsByTarget.get(die.offset) || [];
    // `Vec<int, 4>` and Go's `main.Player` have members but no C spelling.
    let canonical = (typeof rawName === 'string' && DWARF_IDENT_RE.test(rawName))
      ? rawName
      : (tdNames[0] || dwarfIdentifier(rawName));
    if (!canonical) continue;
    const scoped = scopedLayoutName(die, canonical, dies);
    if (scoped && !engineDieByName.has(scoped)) engineDieByName.set(scoped, die);
    // REG-DWARF-SAME-NAME (tests/loader-dwarf-cxx.test.mjs): `ui::Node {x,y}`
    // and `net::Node {fd}` share the C name Node. Pointers to the second one
    // showed the members of the first. A different layout keeps its own name.
    const shape = layoutShape(die);
    const free = (name) => !knownShapes.has(name) || knownShapes.get(name) === shape;
    if (!free(canonical)) {
      const qualified = scoped ? scoped.replaceAll('::', '_') : canonical;
      let unique = qualified;
      for (let n = 2; !free(unique); n += 1) unique = `${qualified}_${n}`;
      canonical = unique;
    }
    knownShapes.set(canonical, shape);
    structNameByOffset.set(die.offset, canonical);
    if (!structDieByName.has(canonical)) structDieByName.set(canonical, die);
    for (const alias of tdNames) {
      if (!structDieByName.has(alias)) structDieByName.set(alias, die);
    }
  }

  const dwarfEnums = new Map();
  const enumNameByOffset = new Map();
  for (const [offset, enumerators] of enumeratorsByParent) {
    const die = dies.get(offset);
    if (die?.tag !== DWARF_TAG.enumeration_type) continue;
    const rawName = dwarfAttr(die, DWARF_AT.name) ?? typedefsByTarget.get(offset)?.[0];
    if (typeof rawName !== 'string' || !DWARF_IDENT_RE.test(rawName)) continue;
    const name = scopedLayoutName(die, rawName, dies) ?? rawName;
    enumNameByOffset.set(offset, name);
    if (dwarfEnums.has(name)) continue;
    const values = [];
    for (const item of enumerators) {
      const label = dwarfAttr(item, DWARF_AT.name), value = dwarfAttr(item, DWARF_AT.const_value);
      if (typeof label === 'string' && (typeof value === 'bigint' || Number.isSafeInteger(value))) values.push({ name:label, value:BigInt(value) });
    }
    if (values.length) dwarfEnums.set(name, { name, kind:'enum', byteSize:dwarfNumeric(dwarfAttr(die, DWARF_AT.byte_size)) ?? 4, enumerators:values });
  }

  // A C++ reference parameter is passed and dereferenced exactly like a pointer.
  const isPointerTag = (tag) => tag === DWARF_TAG.pointer_type
    || tag === DWARF_TAG.reference_type || tag === DWARF_TAG.rvalue_reference_type;

  const unwrapQualsAndTypedefs = (die) => {
    let cur = die;
    let isConst = false;
    const seen = new Set();
    for (let depth = 0; depth < 24 && cur && !seen.has(cur.offset); depth += 1) {
      seen.add(cur.offset);
      if (cur.tag === DWARF_TAG.const_type) {
        isConst = true;
        cur = dwarfTypeTarget(cur, dies);
      } else if (cur.tag === DWARF_TAG.volatile_type || cur.tag === DWARF_TAG.typedef
        || cur.tag === DWARF_TAG.restrict_type || cur.tag === DWARF_TAG.atomic_type) {
        cur = dwarfTypeTarget(cur, dies);
      } else {
        break;
      }
    }
    return { die: cur, isConst };
  };

  const resolveFieldType = (typeDie, depth = 0) => {
    if (!typeDie || depth > 12) return { type: 'uint64_t', size: 0 };
    const { die: base, isConst } = unwrapQualsAndTypedefs(typeDie);
    if (!base) return { type: 'void', size: 0 };
    const addrSize = base.unit?.addressSize ?? 8;

    if (base.tag === DWARF_TAG.base_type) {
      const size = dwarfNumeric(dwarfAttr(base, DWARF_AT.byte_size)) ?? 0;
      const enc = dwarfNumeric(dwarfAttr(base, DWARF_AT.encoding));
      const name = dwarfAttr(base, DWARF_AT.name);
      const isFloat = enc === 0x04;
      const isBool = enc === 0x02 || name === '_Bool' || name === 'bool';
      const unsigned = enc === 0x07 || enc === 0x08 || (typeof name === 'string' && /\bunsigned\b/.test(name));
      const isSigned = !isFloat && !isBool && !unsigned;
      return { type: dwarfCBaseType(name, size, enc), size, isFloat, isSigned };
    }
    if (base.tag === DWARF_TAG.enumeration_type) {
      // `enum class Mode : unsigned char { Done = 200 }` compares unsigned.
      const underlying = dwarfTypeTarget(base, dies);
      const carrier = underlying && depth < 12 ? resolveFieldType(underlying, depth + 1) : null;
      const size = dwarfNumeric(dwarfAttr(base, DWARF_AT.byte_size)) ?? carrier?.size ?? 4;
      const enumName = enumNameByOffset.get(base.offset);
      const isSigned = carrier?.size === size && !carrier.isFloat && !carrier.isPointer ? carrier.isSigned !== false : true;
      return { type: dwarfCBaseType('int', size, isSigned ? 0x05 : 0x07), size, isSigned, ...(enumName ? { enumName } : {}) };
    }
    if (isPointerTag(base.tag)) {
      const size = dwarfNumeric(dwarfAttr(base, DWARF_AT.byte_size)) ?? addrSize;
      const target = dwarfTypeTarget(base, dies);
      if (!target) return { type: 'void *', size, isPointer: true, isConst };
      const { die: pointee, isConst: pointeeConst } = unwrapQualsAndTypedefs(target);
      if (!pointee) return { type: 'void *', size, isPointer: true, isConst: isConst || pointeeConst };
      if (pointee.tag === DWARF_TAG.subroutine_type) {
        return { type: 'void *', size, isPointer: true, isFuncPtr: true, isConst: isConst || pointeeConst };
      }
      const ptName = structNameByOffset.get(pointee.offset) ?? null;
      if (ptName) {
        const kw = pointee.tag === DWARF_TAG.union_type ? 'union' : 'struct';
        return { type: `${kw} ${ptName} *`, size, isPointer: true, pointeeStruct: ptName, isConst: pointeeConst };
      }
      const inner = resolveFieldType(pointee, depth + 1);
      if (inner.isArray && Array.isArray(inner.dims) && inner.dims.length > 0) {
        return {
          type: `${inner.elemType} *`,
          size,
          isPointer: true,
          isConst: pointeeConst,
          arrayPtr: {
            elemType: inner.elemType,
            elemSize: inner.elemSize,
            dims: inner.dims.slice(),
            isConst: Boolean(pointeeConst),
          },
        };
      }
      return { type: `${inner.type} *`, size, isPointer: true, isConst: pointeeConst };
    }
    if (base.tag === DWARF_TAG.structure_type || base.tag === DWARF_TAG.union_type || base.tag === DWARF_TAG.class_type) {
      const size = dwarfNumeric(dwarfAttr(base, DWARF_AT.byte_size)) ?? 0;
      const sName = structNameByOffset.get(base.offset) ?? null;
      const kw = base.tag === DWARF_TAG.union_type ? 'union' : 'struct';
      return {
        type: sName ? `${kw} ${sName}` : `${kw} <anonymous>`,
        size,
        isStruct: true,
        structName: sName,
        isConst,
      };
    }
    if (base.tag === DWARF_TAG.array_type) {
      const elemTarget = dwarfTypeTarget(base, dies);
      const elemInfo = resolveFieldType(elemTarget, depth + 1);
      const subranges = subrangesByParent.get(base.offset) || [];
      const ownDims = [];
      let dimsComplete = subranges.length > 0;
      for (const sr of subranges) {
        const dim = dwarfArrayCount(sr);
        if (dim == null || dim <= 0) { dimsComplete = false; break; }
        ownDims.push(dim);
      }
      const innerDims = (elemInfo.isArray && Array.isArray(elemInfo.dims)) ? elemInfo.dims : [];
      const dims = dimsComplete ? [...ownDims, ...innerDims] : [];
      let totalCount = null;
      if (dims.length > 0) {
        let prod = 1;
        for (const d of dims) prod *= d;
        totalCount = prod;
      }
      const leafElemType = elemInfo.isArray ? elemInfo.elemType : elemInfo.type;
      const leafElemSize = elemInfo.isArray ? (elemInfo.elemSize || 0) : (elemInfo.size || 0);
      const totalSize = (totalCount != null && leafElemSize > 0) ? totalCount * leafElemSize : 0;
      const dimSuffix = dims.length > 0 ? dims.map((d) => `[${d}]`).join('') : '[]';
      return {
        type: `${leafElemType}${dimSuffix}`,
        size: totalSize,
        isArray: true,
        arrayLen: totalCount,
        dims,
        elemType: leafElemType,
        elemSize: leafElemSize,
        ...(elemInfo.isStruct && elemInfo.structName ? { elemStruct: elemInfo.structName } : {}),
        ...(elemInfo.isArray && elemInfo.elemStruct ? { elemStruct: elemInfo.elemStruct } : {}),
        ...(elemInfo.isPointer ? { elemIsPointer: true } : {}),
        ...(elemInfo.pointeeStruct ? { elemPointeeStruct: elemInfo.pointeeStruct } : {}),
      };
    }
    if (base.tag === DWARF_TAG.ptr_to_member_type) {
      const size = dwarfNumeric(dwarfAttr(base, DWARF_AT.byte_size))
        ?? (dwarfTypeTarget(base, dies)?.tag === DWARF_TAG.subroutine_type ? addrSize * 2 : addrSize);
      return { type: addrSize === 4 ? 'int32_t' : 'int64_t', size, isSigned: true };
    }
    return { type: 'uint64_t', size: 0 };
  };

  // `struct node { union { int i; float f; } u; }`: the union has no C name of
  // its own, so `node->u.i` had no type to follow. Name it after its member.
  const isAggregate = (die) => die != null && [DWARF_TAG.structure_type, DWARF_TAG.union_type, DWARF_TAG.class_type].includes(die.tag);
  for (let pass = 0, added = true; added && pass < 8; pass += 1) {
    added = false;
    for (const [parent, members] of membersByParent) {
      const owner = structNameByOffset.get(parent);
      if (!owner) continue;
      for (const member of members) {
        const label = dwarfAttr(member, DWARF_AT.name);
        if (typeof label !== 'string' || !DWARF_IDENT_RE.test(label)) continue;
        let type = unwrapQualsAndTypedefs(dwarfTypeTarget(member, dies)).die;
        if (type?.tag === DWARF_TAG.array_type) type = unwrapQualsAndTypedefs(dwarfTypeTarget(type, dies)).die;
        if (!isAggregate(type) || structNameByOffset.has(type.offset) || dwarfAttr(type, DWARF_AT.name) != null) continue;
        const name = `${owner}_${label}`;
        if (!membersByParent.has(type.offset) || structDieByName.has(name)) continue;
        structNameByOffset.set(type.offset, name);
        structDieByName.set(name, type);
        added = true;
      }
    }
  }

  const layouts = new Map();
  function layoutFor(die) {
    if (layouts.has(die)) return layouts.get(die);
    const canonical = structNameByOffset.get(die.offset);
    const kind = die.tag === DWARF_TAG.union_type ? 'union' : 'struct';
    const byteSize = dwarfNumeric(dwarfAttr(die, DWARF_AT.byte_size)) ?? 0;
    const rawMembers = membersByParent.get(die.offset) || [];
    const fields = [];
    layouts.set(die, null); // a malformed inheritance cycle ends here
    // REG-DWARF-BASE-MEMBERS (tests/loader-dwarf-cxx.test.mjs): `shape->id` is
    // declared in Base. Inherited members keep their names at their offset in
    // the derived object; a base may reuse tail padding, so nesting would not
    // describe the same bytes. A virtual base has no constant offset.
    const taken = new Set(rawMembers.map((m) => dwarfFieldName(dwarfAttr(m, DWARF_AT.name))));
    for (const link of basesByParent.get(die.offset) || []) {
      const baseDie = unwrapQualsAndTypedefs(dwarfTypeTarget(link, dies)).die;
      const at = dwarfNumeric(dwarfAttr(link, DWARF_AT.virtuality)) ? null : dwarfMemberOffset(link, false);
      const inherited = baseDie && at != null && structNameByOffset.has(baseDie.offset) ? layoutFor(baseDie) : null;
      for (const field of inherited?.fields || []) {
        const name = taken.has(field.name) ? `${inherited.name}_${field.name}` : field.name;
        if (taken.has(name)) continue;
        taken.add(name);
        fields.push({ ...field, name, offset:field.offset + at, inheritedFrom:field.inheritedFrom ?? inherited.name });
      }
    }
    for (const mDie of rawMembers) {
      const mName = dwarfFieldName(dwarfAttr(mDie, DWARF_AT.name));
      if (mName == null) {
        // C11 anonymous member: its fields belong to the enclosing object.
        const inner = unwrapQualsAndTypedefs(dwarfTypeTarget(mDie, dies)).die;
        const at = dwarfMemberOffset(mDie, kind === 'union');
        const anonymous = at != null && isAggregate(inner) ? layoutFor(inner) : null;
        for (const field of anonymous?.fields || []) {
          if (taken.has(field.name)) continue;
          taken.add(field.name);
          fields.push({ ...field, offset:field.offset + at });
        }
        continue;
      }
      if (typeof mName !== 'string' || !DWARF_IDENT_RE.test(mName)) continue;
      const isBitfield = mDie.attributes?.has(DWARF_AT.bit_size)
        || mDie.attributes?.has(DWARF_AT.bit_offset)
        || mDie.attributes?.has(DWARF_AT.data_bit_offset);
      const mTypeDie = dwarfTypeTarget(mDie, dies);
      const ft = resolveFieldType(mTypeDie);
      const bits = dwarfNumeric(dwarfAttr(mDie, DWARF_AT.data_bit_offset));
      // DWARF 5 places a bit field by bit number only: show its storage unit.
      const offset = bits != null && !mDie.attributes.has(DWARF_AT.data_member_location) && ft.size > 0
        ? Math.floor(bits / (ft.size * 8)) * ft.size
        : dwarfMemberOffset(mDie, kind === 'union');
      if (offset == null) continue;
      fields.push({
        name: mName,
        offset,
        size: ft.size,
        type: ft.type,
        ...(isBitfield ? { isBitfield: true } : {}),
        ...(ft.enumName ? { enumName: ft.enumName } : {}),
        ...(ft.isFloat ? { isFloat: true } : {}),
        ...(ft.isPointer ? { isPointer: true } : {}),
        ...(ft.isFuncPtr ? { isFuncPtr: true } : {}),
        ...(ft.pointeeStruct ? { pointeeStruct: ft.pointeeStruct } : {}),
        ...(ft.isStruct && ft.structName ? { isStruct: true, structName: ft.structName } : {}),
        ...(ft.isArray ? {
          isArray: true,
          arrayLen: ft.arrayLen,
          dims: ft.dims || [],
          elemType: ft.elemType,
          elemSize: ft.elemSize,
          ...(ft.elemStruct ? { elemStruct: ft.elemStruct } : {}),
          ...(ft.elemIsPointer ? { elemIsPointer: true } : {}),
          ...(ft.elemPointeeStruct ? { elemPointeeStruct: ft.elemPointeeStruct } : {}),
        } : {}),
      });
    }
    if (basesByParent.has(die.offset)) fields.sort((a, b) => a.offset - b.offset);
    const def = fields.length ? { name:canonical, kind, byteSize, fields } : null;
    layouts.set(die, def);
    return def;
  }
  for (const [name, die] of structDieByName) {
    const canonical = structNameByOffset.get(die.offset);
    const def = Object.hasOwn(dwarfTypes, canonical) ? dwarfTypes[canonical] : layoutFor(die);
    if (def) dwarfTypes[name] = def;
  }
  // Separate display keys keep C declarations and member access unchanged.
  const engineDwarfTypes = new Map();
  for (const [name, die] of engineDieByName) {
    const def = layoutFor(die);
    if (def) engineDwarfTypes.set(name, name === def.name ? def : { ...def, name });
  }

  const resolveStructPointerBinding = (typeDie) => {
    if (!typeDie) return null;
    const { die: base } = unwrapQualsAndTypedefs(typeDie);
    if (!base) return null;
    if (isPointerTag(base.tag)) {
      const target = dwarfTypeTarget(base, dies);
      if (!target) return null;
      const { die: pointee, isConst } = unwrapQualsAndTypedefs(target);
      if (!pointee) return null;
      const sName = structNameByOffset.get(pointee.offset) ?? null;
      if (sName && dwarfTypes[sName]) {
        const kw = dwarfTypes[sName].kind;
        return { structName: sName, type: `${isConst ? 'const ' : ''}${kw} ${sName} *`, isPointer: true, isConst };
      }
    }
    return null;
  };

  const dieEndian = (die) => (die?.unit?.littleEndian === false ? 'big' : 'little');
  const dieAddrSize = (die) => (die?.unit?.addressSize === 4 ? 4 : 8);

  const seenGlobalAddresses = new Set();
  // Extract global variables with DW_OP_addr locations (compile_unit/partial_unit or static locals).
  for (const die of dies.values()) {
    if (die.tag !== DWARF_TAG.variable) continue;
    const locBytes = dwarfAttr(die, DWARF_AT.location);
    if (!(locBytes instanceof Uint8Array) || locBytes.length === 0) continue;
    const indexed = die.attributes.get(DWARF_AT.location)?.indexedAddress;
    const loc = typeof indexed === 'bigint' ? { kind:'addr', addrHex:indexed.toString(16) }
      : decodeDwarfLocation(locBytes, null, dieEndian(die), dieAddrSize(die));
    if (!loc || loc.kind !== 'addr') continue;
    const vName = dwarfEffectiveAttr(die, DWARF_AT.name, dies)?.entry?.value;
    if (typeof vName !== 'string' || !DWARF_IDENT_RE.test(vName)) continue;
    const typeDie = dwarfTypeTarget(die, dies);
    if (!typeDie) continue;
    const ft = resolveFieldType(typeDie);
    const addrHex = loc.addrHex.toLowerCase();
    const cu = dies.get(die.parent);
    const intWitness = typeof indexed === 'bigint' && !seenGlobalAddresses.has(addrHex) &&
      die.complete && typeDie.complete && !die.attributes.get(DWARF_AT.location).indexedOffset && dwarfAttr(die, 0x3f) && // DW_AT_external
      [1, 2, 0x0c, 0x1d, 0x2c].includes(dwarfNumeric(dwarfAttr(cu, 0x13))) && // C dialect
      cu?.tag === DWARF_TAG.compile_unit && cu.complete && cu.childrenComplete &&
      die.unit === cu.unit && typeDie.unit === cu.unit && typeDie.tag === DWARF_TAG.base_type &&
      !dwarfAttr(die, DWARF_AT.declaration) && !die.attributes.has(DWARF_AT.specification) &&
      !die.attributes.has(DWARF_AT.abstract_origin) && dwarfAttr(die, DWARF_AT.name) === vName &&
      dwarfAttr(typeDie, DWARF_AT.name) === 'int' && ft.size === 4 &&
      dwarfNumeric(dwarfAttr(typeDie, DWARF_AT.encoding)) === 5;
    seenGlobalAddresses.add(addrHex);
    if (dwarfGlobals.has(addrHex)) {
      delete dwarfGlobals.get(addrHex).indexedInt;
    } else {
      dwarfGlobals.set(addrHex, {
        ...(intWitness ? { indexedInt:addrHex } : {}),
        name: vName,
        cType: ft.type,
        byteSize: ft.size || 0,
        elemSize: ft.isArray ? (ft.elemSize || 0) : (ft.size || 0),
        dims: ft.isArray && Array.isArray(ft.dims) ? ft.dims.slice() : [],
        structName: ft.isPointer ? null : (ft.structName || ft.elemStruct || null),
      });
    }
  }

  // Recursively collect DW_TAG_variable DIEs inside a subprogram and its DW_TAG_lexical_block children.
  const collectSubprogramVars = (subprogramDie) => {
    const out = [];
    const seen = new Set([subprogramDie.offset]);
    const walk = (parentDie, depth) => {
      if (depth > 16) return;
      const directVars = varsByParent.get(parentDie.offset);
      if (directVars) {
        for (const vDie of directVars) out.push(vDie);
      }
      for (const childOff of parentDie.children || []) {
        if (seen.has(childOff)) continue;
        seen.add(childOff);
        const child = dies.get(childOff);
        if (!child) continue;
        if (child.tag === DWARF_TAG.lexical_block) {
          walk(child, depth + 1);
        }
      }
    };
    walk(subprogramDie, 0);
    return out;
  };

  for (const die of dies.values()) {
    if (die.tag !== DWARF_TAG.subprogram) continue;
    const lowPcBig = subprogramEntry(die, parsed);
    if (lowPcBig == null) continue;

    const endian = dieEndian(die);
    const addrSize = dieAddrSize(die);
    const frameBaseBytes = dwarfAttr(die, DWARF_AT.frame_base);
    const frameBaseInfo = frameBaseBytes instanceof Uint8Array
      ? decodeDwarfFrameBase(frameBaseBytes, endian)
      : null;

    // Go spreads slices, strings and structs over registers by its own ABI, so
    // counting C argument registers would bind members to the wrong values.
    const paramDies = die.unit.language === 0x16 ? [] : receivedFormals(die, paramsByParent.get(die.offset), dies) || [];
    const varDies = collectSubprogramVars(die);
    const params = {};
    const locals = {};
    const stackVars = [];
    let hasAny = false;

    const pushStackVar = (vDie, fallbackName = null) => {
      const locBytes = dwarfAttr(vDie, DWARF_AT.location);
      if (!(locBytes instanceof Uint8Array) || locBytes.length === 0) return;
      const loc = decodeDwarfLocation(locBytes, frameBaseInfo, endian, addrSize);
      if (!loc || loc.kind !== 'stack') return;
      const rawName = dwarfEffectiveAttr(vDie, DWARF_AT.name, dies)?.entry?.value ?? fallbackName;
      if (typeof rawName !== 'string' || !DWARF_IDENT_RE.test(rawName)) return;
      const typeDie = dwarfTypeTarget(vDie, dies);
      if (!typeDie) return;
      const ft = resolveFieldType(typeDie);
      if (!ft || !ft.size || ft.size <= 0) return;
      const kind = ft.isArray ? 'array' : ft.isStruct ? 'struct' : ft.isPointer ? 'pointer' : 'scalar';
      stackVars.push({
        name: rawName,
        base: loc.base,
        offset: loc.offset,
        byteSize: ft.size,
        elemSize: ft.isArray ? (ft.elemSize || ft.size) : ft.size,
        kind,
        cType: ft.isArray ? (ft.elemType || ft.type) : ft.type,
        elemType: ft.isArray ? (ft.elemType || null) : null,
        dims: ft.isArray && Array.isArray(ft.dims) ? ft.dims.slice() : [],
        structName: ft.structName || ft.pointeeStruct || ft.elemStruct || null,
        isSigned: Boolean(ft.isSigned),
      });
      hasAny = true;
    };

    let gpRegIdx = 0;
    for (let i = 0; i < paramDies.length; i += 1) {
      const pDie = paramDies[i];
      const pName = dwarfEffectiveAttr(pDie, DWARF_AT.name, dies)?.entry?.value || `arg${i}`;
      const pTypeDie = dwarfTypeTarget(pDie, dies);
      const binding = resolveStructPointerBinding(pTypeDie);
      if (binding) {
        params[pName] = {
          ...binding,
          name: pName,
          paramIndex: i,
          regIdx: gpRegIdx,
          byValIndirect: false,
          arrayPtr: null,
        };
        gpRegIdx += 1;
        hasAny = true;
      } else if (pTypeDie) {
        const { die: base, isConst } = unwrapQualsAndTypedefs(pTypeDie);
        const ft = resolveFieldType(pTypeDie);
        const isScalarFloat = Boolean(ft?.isFloat && !ft.isPointer && !ft.isArray && !ft.isStruct);
        if (base && (base.tag === DWARF_TAG.structure_type || base.tag === DWARF_TAG.union_type || base.tag === DWARF_TAG.class_type)) {
          const sName = structNameByOffset.get(base.offset) ?? null;
          const byteSize = dwarfNumeric(dwarfAttr(base, DWARF_AT.byte_size)) ?? 0;
          if (sName && dwarfTypes[sName] && byteSize > 16) {
            const kw = dwarfTypes[sName].kind;
            params[pName] = {
              name: pName,
              structName: sName,
              type: `${isConst ? 'const ' : ''}${kw} ${sName} *`,
              isPointer: true,
              isConst,
              paramIndex: i,
              regIdx: gpRegIdx,
              byValIndirect: true,
              arrayPtr: null,
            };
            gpRegIdx += 1;
            hasAny = true;
          } else {
            gpRegIdx += byteSize > 8 ? 2 : 1;
          }
        } else if (ft.isPointer && ft.arrayPtr) {
          params[pName] = {
            name: pName,
            type: ft.type,
            isPointer: true,
            isConst: Boolean(ft.isConst),
            paramIndex: i,
            regIdx: gpRegIdx,
            byValIndirect: false,
            structName: null,
            arrayPtr: ft.arrayPtr,
          };
          gpRegIdx += 1;
          hasAny = true;
        } else if (!isScalarFloat) {
          gpRegIdx += 1;
        }
      } else {
        gpRegIdx += 1;
      }
      pushStackVar(pDie, pName);
    }

    for (const vDie of varDies) {
      const vName = dwarfEffectiveAttr(vDie, DWARF_AT.name, dies)?.entry?.value;
      if (typeof vName === 'string' && DWARF_IDENT_RE.test(vName)) {
        const binding = resolveStructPointerBinding(dwarfTypeTarget(vDie, dies));
        if (binding) {
          locals[vName] = binding;
          hasAny = true;
        }
      }
      pushStackVar(vDie);
    }

    let returnType = null;
    const retTypeDie = dwarfTypeTarget(die, dies);
    if (retTypeDie) {
      const retBinding = resolveStructPointerBinding(retTypeDie);
      const retFt = resolveFieldType(retTypeDie);
      if (retBinding) {
        returnType = { type: retBinding.type, structName: retBinding.structName, isStructPtr: true };
        hasAny = true;
      } else if (retFt && retFt.type && retFt.type !== 'void') {
        returnType = {
          type: retFt.type,
          structName: retFt.structName || retFt.pointeeStruct || null,
          isStructPtr: false,
        };
      }
    }

    if (stackVars.length > 1) {
      stackVars.sort((a, b) => (a.base < b.base ? -1 : a.base > b.base ? 1 : (a.offset - b.offset) || (a.byteSize - b.byteSize)));
    }

    if (hasAny) {
      functionDwarfTypes[lowPcBig.toString()] = { params, returnType, locals, stackVars };
    }
  }

  return { dwarfTypes, functionDwarfTypes, dwarfGlobals, engineDwarfTypes, dwarfEnums };
}

// REG-GLOBAL-INITIAL-ID. Per-file display evidence, not a value-propagation
// rule: loading a writable int does not make future reads constant.
function attachInitialIntStorage(image, globals) {
  if (!globals?.size || image.format !== 'elf' || image.fileOffset !== 0n || image.metadata?.staticLoadHeaders !== true
      || image.metadata?.elfMetadata?.complete !== true || image.warnings?.length
      || !['little', 'big'].includes(image.endian) || image.relocations?.length
      || !image.sections || !image.symbols || !image.metadata.elfSectionTableAuthority?.valid) return;
  const sections = new Map(image.sections.map(s => [s.index, s]));
  // Even relocations kept as link metadata are outside this first, deliberately
  // conservative contract. Check section types independently of decoded rows.
  if (image.sections.some(s => [4, 6, 9, 19].includes(s.type))) return;
  for (const sym of image.symbols) {
    const address = sym.address;
    if (sym.kind !== 'object' || !sym.defined || sym.source !== 'symtab' || sym.size !== 4n || typeof address !== 'bigint') continue;
    const key = address.toString(16);
    const info = globals.get(key);
    if (info?.indexedInt !== key || info.name !== sym.name || info.cType !== 'int32_t' || info.byteSize !== 4) continue;
    const sec = sections.get(sym.sectionIndex);
    if (sec?.source !== 'section-header' || !sec.perms?.read || sec.perms?.execute || ![1, 8].includes(sec.type)) continue;
    const { address:base, size, fileOffset, fileSize, flags } = sec;
    if (typeof base !== 'bigint' || typeof size !== 'bigint' || typeof fileOffset !== 'bigint'
        || typeof fileSize !== 'bigint' || typeof flags !== 'bigint' || (flags & 0x400n) !== 0n) continue;
    const delta = address - base;
    if (delta < 0n || delta + 4n > size) continue;
    if (sec.type === 8 && fileSize === 0n) info.initialIntStorage = 'zero';
    else if (sec.type === 1 && delta + 4n <= fileSize) {
      const offset = fileOffset + delta;
      if (offset >= 0n && offset + 4n <= image.fileSize && offset + 4n <= BigInt(Number.MAX_SAFE_INTEGER))
        info.initialIntStorage = { offset:Number(offset), endian:image.endian };
    }
  }
}

function extractDwarfInfoForImage(image, dwarfSections, companions) {
  const empty = () => ({ funcPrototypes: {}, dwarfTypes: {}, functionDwarfTypes: {}, dwarfGlobals: new Map() });
  const rows = collectDwarfSections(image, dwarfSections);
  // A verified debug file replaces what the image lost to `strip`.
  const debugFile = rows ? null : companions.find((c) => !c.split);
  if (!rows && !debugFile) return empty();
  try {
    const endian = resolveDwarfEndian(image);
    const prepared = prepareDwarfSections(debugFile?.image ?? image, rows ?? debugFile.rows, { endian });
    const splits = [prepared.split, ...companions.filter((c) => c.split).map((c) => prepareDwarfSections(null, c.rows, { endian }).split)];
    const forests = parseDwarfForests({ main:prepared.main, splits }, { endian });
    if (!forests.length) return empty();
    const knownShapes = new Map();
    const out = { funcPrototypes: extractFunctionPrototypes(forests[0]), ...extractDwarfStructTypesAndFunctions(forests[0], knownShapes) };
    for (const parsed of forests.slice(1)) {
      const next = extractDwarfStructTypesAndFunctions(parsed, knownShapes);
      out.funcPrototypes = { ...extractFunctionPrototypes(parsed), ...out.funcPrototypes };
      out.dwarfTypes = { ...next.dwarfTypes, ...out.dwarfTypes };
      out.functionDwarfTypes = { ...next.functionDwarfTypes, ...out.functionDwarfTypes };
      for (const key of ['dwarfGlobals', 'engineDwarfTypes', 'dwarfEnums']) {
        for (const [name, value] of next[key]) if (!out[key].has(name)) out[key].set(name, value);
      }
    }
    // REG-DWARF-OBJECT32 (tests/loader-dwarf-sections.test.mjs): the canonical
    // addresses of an unlinked object start at 4 GiB, and a 32-bit DW_FORM_addr
    // keeps only the low half.
    if (!debugFile && image.format === 'elf' && image.bits === 32 && image.metadata?.type === 1) {
      const move = (key) => (BigInt(key) + 0x100000000n).toString();
      for (const key of ['funcPrototypes', 'functionDwarfTypes']) {
        out[key] = Object.fromEntries(Object.entries(out[key]).map(([address, value]) => [move(address), value]));
      }
      out.dwarfGlobals = new Map([...out.dwarfGlobals].map(([address, value]) => {
        const moved = BigInt(move(`0x${address}`)).toString(16);
        return [moved, value.indexedInt === address ? { ...value, indexedInt:moved } : value];
      }));
    }
    attachInitialIntStorage(image, out.dwarfGlobals);
    return out;
  } catch {
    return empty();
  }
}

function hasObjcMetadataSections(image) {
  if (!image || image.format !== 'macho' || !Array.isArray(image.sections)) return false;
  if (image.bits && image.bits !== 64) return false;
  for (let i = 0; i < image.sections.length; i++) {
    const name = image.sections[i]?.name;
    if (name === '__objc_classlist' || name === '__objc_catlist') return true;
  }
  return false;
}

function resolveResidentBytes(image) {
  if (!image || typeof image !== 'object') return null;
  if (image.bytes instanceof Uint8Array) return image.bytes;
  let cur = image.source;
  let offset = 0n;
  let size = null;
  for (let depth = 0; depth < 6 && cur && typeof cur === 'object'; depth++) {
    if (cur.bytes instanceof Uint8Array) {
      if (offset === 0n && (size == null || size === BigInt(cur.bytes.byteLength))) {
        return cur.bytes;
      }
      const start = Number(offset);
      const len = size == null ? (cur.bytes.byteLength - start) : Number(size);
      if (Number.isSafeInteger(start) && Number.isSafeInteger(len) && start >= 0 && len >= 0 && start + len <= cur.bytes.byteLength) {
        return cur.bytes.subarray(start, start + len);
      }
      return null;
    }
    if (cur.parent && typeof cur.offset === 'bigint') {
      offset += cur.offset;
      if (size == null && typeof cur.size === 'bigint') size = cur.size;
      cur = cur.parent;
    } else if (cur.delegate) {
      cur = cur.delegate;
    } else if (cur.__rawSource) {
      cur = cur.__rawSource;
    } else {
      break;
    }
  }
  return null;
}

export function analysisFromBinaryImage(image, { dwarfSections = null, companions = [], goFunctions = null } = {}) {
  if (!image) return emptyAnalysis();
  const entries = new Map();
  const add = (address, name, kind, exported, prov, priority, record) => {
    if (address == null || typeof name !== 'string' || !name) return;
    const addr = u64Address(address), key = addr.toString();
    const next = { address: addr, name, kind, exported: !!exported, provenance: prov, priority, record };
    const current = entries.get(key);
    if (!current) { entries.set(key, next); return; }
    // PR10226 (metadata-engine-bindings.test.mjs): the canonical winner
    // alone cannot prove AHero::Jump has a distinct implementation.
    if (kind === 0 && current.kind === 0 && current.name !== name) current.sharedAddress = true;
    current.exported ||= next.exported;
    if (canonicalNameIsStronger(next, current)) {
      current.name = next.name; current.kind = next.kind; current.provenance = next.provenance;
      current.priority = next.priority; current.record = next.record;
    }
  };

  for (const symbol of image.symbols || []) {
    if (symbol?.defined !== true || symbol?.address == null || !symbol.name) continue;
    add(symbol.address, symbol.name, 0, !!symbol.exported, provenance(symbol.source || 'symbol-table', 0.99), 10, symbol);
  }
  for (const exp of image.exports || []) {
    if (exp?.address == null || !exp.name) continue;
    add(exp.address, exp.name, 0, true, provenance(exp.source || 'exports-trie', 1), 20, exp);
  }
  for (const imp of image.imports || []) {
    if (!imp?.name) continue;
    for (const site of imp.sites || []) {
      if (site?.address == null) continue;
      add(site.address, imp.name, 2, false, provenance(site.kind || imp.source || 'dyld-bind', 1), 30, imp);
    }
  }

  // Symbols of a verified debug file (openDebugCompanion): the same build, so
  // the same addresses. They rank below names the image itself still carries.
  const companionSeeds = [];
  for (const companion of companions) {
    for (const symbol of companion.image?.symbols || []) {
      if (symbol?.defined !== true || typeof symbol.address !== 'bigint' || !symbol.name || symbol.name.startsWith('$')) continue;
      if (!image.segmentAt?.(symbol.address)) continue;
      add(symbol.address, symbol.name, 0, false, provenance('debug-file-symbol', 0.99), 5, symbol);
      if (symbol.kind === 'function' && image.sectionAt?.(symbol.address)?.perms?.execute !== false) {
        companionSeeds.push(functionSeed(symbol.address, { size:symbol.size || null, name:symbol.name, source:'symbol', confidence:0.99,
          exactFunctionStart:true, functionStartEvidence:'function symbol of the debug file with the same build identity' }));
      }
    }
  }

  const languageSeeds = [];
  for (const { address, name } of goFunctions?.functions || []) {
    add(address, name, 0, false, provenance('go-pclntab', 0.97), 4, null);
    languageSeeds.push(functionSeed(address, { name, source:'symbol', confidence:0.97, exactFunctionStart:true,
      functionStartEvidence:'entry of the Go runtime function table' }));
  }

  if (hasObjcMetadataSections(image)) {
    const rawBytes = resolveResidentBytes(image);
    if (rawBytes && rawBytes.byteLength >= 16) {
      try {
        const chainedMeta = image.metadata?.chainedFixups;
        const pointerFormat = chainedMeta && typeof chainedMeta.pointerFormat === 'number'
          ? chainedMeta.pointerFormat
          : null;
        const objc = resolveStrippedObjcMethods({
          image,
          bytes: rawBytes,
          sections: image.sections,
          imageBase: image.imageBase,
          pointerFormat,
          stripPac: true,
          ptrSize: 8,
        });
        const objcRecord = { source: 'objc-metadata' };
        const objcMethodProv = provenance('objc-metadata', 0.95);
        for (const [imp, info] of objc.methodsByIMP) {
          if (!info?.className || !info?.selector) continue;
          const prefix = info.classMethod ? '+' : '-';
          add(imp, `${prefix}[${info.className} ${info.selector}]`, 0, false, objcMethodProv, 5, objcRecord);
        }
        if (objc.classSymbols?.size) {
          const objcDataProv = provenance('objc-metadata', 0.9);
          for (const [va, name] of objc.classSymbols) {
            add(va, name, 0, false, objcDataProv, 5, objcRecord);
          }
        }
        if (objc.ivarSymbols?.size) {
          const objcDataProv = provenance('objc-metadata', 0.9);
          for (const [va, name] of objc.ivarSymbols) {
            add(va, name, 0, false, objcDataProv, 5, objcRecord);
          }
        }
      } catch {
        // ObjC metadata recovery is best-effort and must never fail analysis.
      }
    }
  }

  const sorted = [...entries.values()].sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
  const addrs = new BigUint64Array(sorted.length), kinds = new Uint8Array(sorted.length), flags = new Uint8Array(sorted.length);
  for (let i = 0; i < sorted.length; i++) { addrs[i] = sorted[i].address; kinds[i] = sorted[i].kind; flags[i] = sorted[i].exported ? 1 : 0; }

  function snapshotFunctionSeed(rawSeed) {
    if (!rawSeed || typeof rawSeed !== 'object') {
      return Object.freeze({
        isValid: false,
        isExact: false,
        address: null,
        source: 'heuristic',
        effectiveConfidence: 0.5,
        extentInferred: true,
        extentConfidence: null,
        end: null,
        size: null,
      });
    }
    const rawConfidence = rawSeed.confidence;
    const rawExactStartConfidence = rawSeed.exactFunctionStartConfidence;
    const rawExtentConfidence = rawSeed.extentConfidence;
    const rawExactFunctionStart = rawSeed.exactFunctionStart;
    const rawExtentInferred = rawSeed.extentInferred;
    const rawSource = rawSeed.source;
    const rawSources = rawSeed.sources;
    const rawAddress = rawSeed.address;
    const rawEnd = rawSeed.end;
    const rawSize = rawSeed.size;
    const rawLoaderEntryContracts = rawSeed.loaderEntryContracts;

    const source = rawSource != null ? String(rawSource) : '';
    const sources = Array.isArray(rawSources) ? rawSources.map(String) : undefined;
    const exactFunctionStart = rawExactFunctionStart === true;
    const extentInferred = rawExtentInferred === true;
    const seedSources = new Set([source, ...(sources || [])]);
    const loaderContractBackedByMetadata = (contract) => {
      const record = contract === 'DT_INIT' ? image?.metadata?.dtInit : image?.metadata?.dtFini;
      if (!record || (record.source !== 'PT_DYNAMIC' && record.source !== 'SHT_DYNAMIC')) return false;
      try { return u64Address(record.address) === u64Address(rawAddress); }
      catch { return false; }
    };
    const loaderEntryContracts = [...new Set((Array.isArray(rawLoaderEntryContracts) ? rawLoaderEntryContracts : [])
      .filter((value) => value === 'DT_INIT' || value === 'DT_FINI'))]
      .filter((value) => value === 'DT_INIT' ? seedSources.has('dt-init') : seedSources.has('dt-fini'))
      .filter(loaderContractBackedByMetadata)
      .sort();
    let analysisWindow = null;
    // The seed-carried window is only a transport/cache hint. Re-establish its
    // authority from the BinaryImage's canonical ELF section/PT_LOAD metadata
    // at the platform boundary so a forged or stale raw seed cannot widen the
    // decode range. DT_INIT/DT_FINI still gate the fallback; this helper proves
    // the exact section-start, executable/allocated, and file-backed bounds.
    if (image?.format === 'elf' && loaderEntryContracts.length && rawAddress != null) {
      const derived = elfLoaderEntrySectionAnalysisWindow(image, rawAddress);
      if (derived) analysisWindow = { ...derived };
    }

    const confidenceNorm = functionSeedConfidence(rawConfidence);
    const exactConfidenceNorm = rawExactStartConfidence != null ? functionSeedConfidence(rawExactStartConfidence) : null;
    const extentConfidence = functionSeedConfidence(rawExtentConfidence);

    const plainSeed = {
      source,
      sources,
      exactFunctionStart,
      exactFunctionStartConfidence: rawExactStartConfidence != null ? (exactConfidenceNorm ?? -1) : null,
      confidence: confidenceNorm ?? (rawConfidence != null ? -1 : null),
    };
    const isExact = isExactFunctionSeed(plainSeed);
    const effectiveConfidence = rawConfidence == null ? (isExact ? 1 : 0.5) : (confidenceNorm ?? (isExact ? 1 : 0.5));

    return Object.freeze({
      isValid: rawAddress != null,
      isExact,
      address: rawAddress,
      source: source || 'heuristic',
      effectiveConfidence,
      extentInferred,
      extentConfidence,
      end: rawEnd,
      size: rawSize,
      loaderEntryContracts,
      analysisWindow,
    });
  }

  const seedByAddress = new Map();
  const exactEndByAddress = new Map();
  const conflictingExactEnds = new Set();
  const seedSnapshots = [...(image.functions || []), ...companionSeeds, ...languageSeeds].map(snapshotFunctionSeed);

  // Duplicate seeds for one address must merge by evidence quality, not by
  // input order: last-write-wins let a trailing heuristic seed demote exact
  // function-start provenance (and vice versa) depending on producer order
  // (#6096). Strength = exact over non-exact, then confidence, then a
  // deterministic source-name tie-break so permutations agree. Keep the
  // normalized confidence identical to the value emitted in provenance.
  const seedIsStronger = (next, current) => {
    if (next.isExact !== current.isExact) return next.isExact;
    if (next.effectiveConfidence !== current.effectiveConfidence) return next.effectiveConfidence > current.effectiveConfidence;
    return String(next.source ?? '') < String(current.source ?? '');
  };
  for (const seed of seedSnapshots) {
    if (!seed.isValid) continue;
    let address;
    try {
      address = u64Address(seed.address);
    } catch {
      continue;
    }
    const key = address.toString();
    const existing = seedByAddress.get(key);
    if (existing == null || seedIsStronger(seed, existing)) seedByAddress.set(key, seed);
    if (!seed.isExact || seed.extentInferred === true || seed.extentConfidence == null || seed.extentConfidence < 0.9) continue;
    let end = null;
    try {
      if (seed.end != null) end = u64Address(seed.end);
      else if (seed.size != null) {
        const size = BigInt(seed.size);
        if (size > 0n && address <= 0xffffffffffffffffn - size) end = address + size;
      }
    } catch { end = null; }
    if (end == null || end <= address) continue;
    const previous = exactEndByAddress.get(key);
    if (previous != null && previous !== end) { conflictingExactEnds.add(key); exactEndByAddress.delete(key); }
    else if (!conflictingExactEnds.has(key)) exactEndByAddress.set(key, end);
  }
  const functions = [...seedByAddress.keys()].map(BigInt).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const funcs = new BigUint64Array(functions);
  const funcEnds = new BigUint64Array(functions.length);
  for (let i = 0; i < functions.length; i++) funcEnds[i] = exactEndByAddress.get(functions[i].toString()) ?? 0n;
  const functionProvenance = functions.map((addr) => {
    const seed = seedByAddress.get(addr.toString());
    if (!seed) return { source: 'heuristic', confidence: 0.5, confirmed: false };
    const provenance = { source: seed.source, confidence: seed.effectiveConfidence, confirmed: seed.isExact };
    if (seed.loaderEntryContracts?.length) provenance.loaderEntryContracts = [...seed.loaderEntryContracts];
    if (seed.analysisWindow) provenance.analysisWindow = { ...seed.analysisWindow };
    return provenance;
  });
  const nameProvenance = sorted.map((entry) => entry.sharedAddress
    ? { ...entry.provenance, sharedAddress:true } : entry.provenance);
  // This describes every raw provider seed. A heuristic duplicate must keep
  // the aggregate non-exact even when exact evidence wins deduplication.
  const allSeedsExact = functions.length > 0 && seedSnapshots.every((seed) => seed.isExact);
  const discoveryComplete = image.metadata?.functionDiscovery?.complete === true;
  return {
    addrs, kinds, flags, names: sorted.map((x) => x.name), funcs, funcEnds, functionProvenance, nameProvenance,
    symbolCount: addrs.length, funcCount: funcs.length, capped: false,
    allSeedsExact, discoveryComplete, functionStartsExact: discoveryComplete && allSeedsExact,
    functionDiscovery: { complete: discoveryComplete, capped: false, reasons: discoveryComplete ? [] : ['platform-function-seeds-not-exhaustive'] },
    ...extractDwarfInfoForImage(image, dwarfSections, companions),
    symbolTruth: binarySymbolTruth(image),
    __transfer: [addrs.buffer, kinds.buffer, flags.buffer, funcs.buffer, funcEnds.buffer],
  };
}

export function emptyAnalysis() {
  const addrs = new BigUint64Array(0), kinds = new Uint8Array(0), flags = new Uint8Array(0), funcs = new BigUint64Array(0), funcEnds = new BigUint64Array(0);
  return {
    addrs, kinds, flags, names: [], funcs, funcEnds, symbolCount: 0, funcCount: 0, capped: false,
    allSeedsExact: false, discoveryComplete: false, functionStartsExact: false,
    functionDiscovery: { complete:false, capped:false, reasons:['platform-function-seeds-not-exhaustive'] },
    funcPrototypes: {},
    dwarfTypes: {},
    functionDwarfTypes: {},
    dwarfGlobals: new Map(),
    symbolTruth: null,
    __transfer: [addrs.buffer, kinds.buffer, flags.buffer, funcs.buffer, funcEnds.buffer],
  };
}
