// @ts-check
/**
 * Names for Objective-C data slots in the displayed pseudocode.
 *
 * REG-OBJC-SLOT-NAMES: function 0x100569A7C of an iOS app read as
 *   `[global_10291F370 stringWithUTF8String:…]`, `[global_10291F5D0 defaultManager]`
 *   and `NSLog(&global_1027620F0)`.
 * 0x10291F370 is an `__objc_classrefs` slot whose chained fixup binds
 * `_OBJC_CLASS_$_NSString`, and 0x1027620F0 is a `__cfstring` object, so the
 * reader can see the initial class NSString and `NSLog(@"…")`.
 *
 * The IR display uses `unk_HEX` for an address and other routes use
 * `global_HEX` for a value. WASM identifies whole pointer reads in the former.
 * Names are applied once to the display lines, leaving Copy C untouched.
 *
 * A name is published only when the section says what the slot is and the exact
 * fixup in the file proves the initial contents. Other slots keep their addresses:
 *   - a slot that is off its fixup chain, or whose import has an addend;
 *   - a CFString whose class, flags, length or terminator does not match;
 *   - a name that is not an identifier.
 *
 * The browser adapter reads the handful of slots one function
 * shows (tens of bytes each) through the async file API and edits display text.
 * Measured on a 44 MB app (Node, five slots): 54 ms for the first function of a
 * session, most of it reading the import table, and 4 ms after that. All 41,000
 * slots of that app resolve in under 3 s.
 *
 * Regression: tests/decompiler/objc-data-slots.test.mjs.
 */

import { cStringLiteral, loadStringLiteralsForApp, stringLookup } from './string-literals.js';
import { wasmObjcClassCallRefs } from '../core/hex-engine-bridge.js';
import { openMachOSlots } from '../chained.js';
import { ptrScanSpansWasm } from './ida-stages-wasm-bridge.js';

const MAX_SLOTS = 4096;
const MAX_SLOT_CODE_UNITS = 128 * 1024;
const MAX_CFSTRING_UNITS = 2048;
const MAX_NAME_BYTES = 1024;
const CFSTRING_BYTES = 32n;
const CFSTRING_CLASS = '___CFConstantStringClassReference';
const CFSTRING_ASCII = 0x7c8n;
const CFSTRING_UTF16 = 0x7d0n;
const RO_META = 1;
// Mach-O <mach-o/loader.h>: SG_READ_ONLY segments (e.g. __DATA_CONST) are
// mprotect'd read-only by dyld after fixups, before user code runs.
const SG_READ_ONLY = 0x10;
const VM_PROT_WRITE = 2;

const GLOBAL_RE = /\b(?:global|unk)_([0-9A-Fa-f]{3,16})\b/g;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IDENT_SCAN_RE = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;
const UNK_TOKEN_RE = /\bunk_([0-9A-Fa-f]{3,16})\b/g;
const SELECTOR_RE = /^[A-Za-z_$][\w$]*$|^[A-Za-z_$][\w$:]*:$/;
const CLASS_IMPORT_RE = /^_OBJC_(META)?CLASS_\$_(.+)$/;

function isImmutableSection(section) {
  if (!section) return false;
  if (((section.segFlags ?? 0) & SG_READ_ONLY) !== 0) return true;
  return section.initprot != null && section.maxprot != null
    && (section.initprot & VM_PROT_WRITE) === 0
    && (section.maxprot & VM_PROT_WRITE) === 0;
}

/**
 * @typedef {{ kind: 'class' | 'metaclass' | 'selector' | 'cfstring', name: string, address: bigint, initialOnly?: boolean, superRef?: boolean }} DataSlot
 */

/** Candidate addresses, including the IR display’s `unk_HEX` globals. */
export function globalSlotAddresses(lines) {
  const found = new Set();
  if (!Array.isArray(lines)) return found;
  for (const line of lines) {
    const text = typeof line === 'string' ? line : line?.text;
    if (typeof text !== 'string' || (!text.includes('global_') && !text.includes('unk_'))) continue;
    for (const match of text.matchAll(GLOBAL_RE)) {
      found.add(BigInt('0x' + match[1]));
      if (found.size >= MAX_SLOTS) return found;
    }
  }
  return found;
}

const u32 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, true);
const u64 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(at, true);

/** NUL-terminated ASCII name at `addr`, or null when it does not end within the limit. */
async function readName(image, addr) {
  const section = image.sectionAt(addr);
  if (!section) return null;
  const left = section.addr + section.size - addr;
  const bytes = await image.readBytes(addr, Number(left < BigInt(MAX_NAME_BYTES) ? left : BigInt(MAX_NAME_BYTES)));
  const end = bytes ? bytes.indexOf(0) : -1;
  if (end <= 0) return null;
  const name = bytes.subarray(0, end);
  return name.every((b) => b > 0x20 && b < 0x7f) ? String.fromCharCode(...name) : null;
}

async function classOf(image, held) {
  if (held.kind === 'import') {
    const match = CLASS_IMPORT_RE.exec(held.name);
    return match ? { kind: match[1] ? 'metaclass' : 'class', name: match[2] } : null;
  }
  // A class defined in this image: objc_class.data (+0x20, low bits are flags)
  // -> class_ro_t { flags, …, name at +0x18 }.
  if (!/^__(?:objc_data|data)$/.test(image.sectionAt(held.target)?.section ?? '')) return null;
  const data = await image.readSlot(held.target + 0x20n);
  if (data?.kind !== 'rebase') return null;
  const ro = data.target & ~7n;
  const flags = await image.readBytes(ro, 4);
  const nameSlot = await image.readSlot(ro + 0x18n);
  if (!flags || nameSlot?.kind !== 'rebase') return null;
  const name = await readName(image, nameSlot.target);
  return name ? { kind: u32(flags, 0) & RO_META ? 'metaclass' : 'class', name } : null;
}

async function cfStringText(image, addr) {
  const isa = await image.readSlot(addr);
  if (isa?.kind !== 'import' || isa.name !== CFSTRING_CLASS) return null;
  const fields = await image.readBytes(addr, Number(CFSTRING_BYTES));
  const chars = await image.readSlot(addr + 16n);
  if (!fields || chars?.kind !== 'rebase') return null;
  const flags = u64(fields, 8);
  const length = u64(fields, 24);
  const width = flags === CFSTRING_ASCII ? 1 : flags === CFSTRING_UTF16 ? 2 : 0;
  if (!width || length > BigInt(MAX_CFSTRING_UNITS)) return null;
  const units = Number(length);
  const bytes = await image.readBytes(chars.target, (units + 1) * width);
  if (!bytes) return null;
  let text = '';
  for (let i = 0; i <= units; i++) {
    const unit = width === 1 ? bytes[i] : bytes[2 * i] | (bytes[2 * i + 1] << 8);
    // The length is right only when exactly `units` characters precede the
    // terminator. A string with a NUL inside is left alone as well.
    if ((unit === 0) !== (i === units)) return null;
    if (width === 1 && unit > 0x7f) return null;
    if (i < units) text += String.fromCharCode(unit);
  }
  // Unpaired surrogates have no source spelling.
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text) ? null : text;
}

/** @param {any} image @param {bigint} address @returns {Promise<DataSlot | null>} */
async function resolveSlot(image, address) {
  const section = image.sectionAt(address);
  if (!section || !section.segment.startsWith('__DATA')) return null;
  /** @type {bigint} */
  const offset = address - section.addr;
  if (section.section === '__cfstring') {
    if (offset % CFSTRING_BYTES !== 0n) return null;
    const text = await cfStringText(image, address);
    return text == null ? null : { kind: 'cfstring', name: text, address };
  }
  if (offset % 8n !== 0n) return null;
  const initialOnly = !isImmutableSection(section);
  if (section.section === '__objc_classrefs' || section.section === '__objc_superrefs') {
    const held = await image.readSlot(address);
    const cls = held && await classOf(image, held);
    return cls && IDENT_RE.test(cls.name)
      ? { kind: /** @type {'class' | 'metaclass'} */ (cls.kind), name: cls.name, address,
          ...(section.section === '__objc_superrefs' ? {superRef:true} : {}), ...(initialOnly ? { initialOnly: true } : {}) } : null;
  }
  if (section.section === '__objc_selrefs') {
    const held = await image.readSlot(address);
    if (held?.kind !== 'rebase' || image.sectionAt(held.target)?.section !== '__objc_methname') return null;
    const name = await readName(image, held.target);
    return name && SELECTOR_RE.test(name)
      ? { kind: 'selector', name, address, ...(initialOnly ? { initialOnly: true } : {}) } : null;
  }
  return null;
}

/** @type {WeakMap<object, Map<number, Promise<any>>>} */
const IMAGES = new WeakMap();
function imageFor(file, sliceIndex) {
  let bySlice = IMAGES.get(file);
  if (!bySlice) IMAGES.set(file, bySlice = new Map());
  let image = bySlice.get(sliceIndex);
  if (!image) {
    const slices = bySlice;
    image = openMachOSlots(file, sliceIndex).catch((error) => { slices.delete(sliceIndex); throw error; });
    bySlice.set(sliceIndex, image);
  }
  return image;
}

// REG-OBJC-CLASS-ABI (decompile-engine-field): a symbol callback cannot
// prove which selector a stub loads. Require all three linked references,
// including a zero-addend objc_msgSend import. These are initial file
// contents only. The live receiver expression must stay in the output.
/** @param {Blob} file @param {number} slice @param {bigint} base @param {bigint[]} targets
 * @param {Uint32Array} words @param {AbortSignal | undefined} signal */
export async function loadObjcClassCalls(file, slice, base, targets, words, signal) {
  const calls = new Map();
  if (!targets.length || targets.length > 8 || words.length < 3 || words.length > 256) return calls;
  const image = await imageFor(file, slice);
  if (!image || signal?.aborted || image.sectionAt(base)?.section !== '__text' ||
      image.sectionAt(base + BigInt(words.byteLength - 1)) !== image.sectionAt(base)) return calls;
  image.beginBatch();
  const code = await image.readBytes(base, words.byteLength);
  if (!code || signal?.aborted ||
      !new Uint8Array(words.buffer, words.byteOffset, words.byteLength).every((b,i) => b === code[i])) return calls;
  for (const target of targets) {
    if (signal?.aborted) break;
    if (image.sectionAt(target)?.section !== '__objc_stubs' ||
        image.sectionAt(target + 19n) !== image.sectionAt(target)) continue;
    const stub = await image.readBytes(target, 20);
    if (!stub || signal?.aborted) continue;
    const refs = wasmObjcClassCallRefs(base, target, words, new Uint32Array(stub.slice().buffer));
    if (!refs || image.sectionAt(refs[2])?.section !== '__got') continue;
    const dispatch = await image.readSlot(refs[2]);
    if (dispatch?.kind !== 'import' || dispatch.name !== '_objc_msgSend') continue;
    const receiver = await resolveSlot(image, refs[0]);
    const selector = await resolveSlot(image, refs[1]);
    if (signal?.aborted || receiver?.kind !== 'class' || receiver.superRef ||
        selector?.kind !== 'selector') continue;
    calls.set(target, {receiver:receiver.name, selector:selector.name, stub});
  }
  return calls;
}

/** @param {Blob} file @param {number} slice @param {bigint} base @param {bigint} target
 * @param {Uint32Array} words @param {AbortSignal | undefined} signal */
export async function loadObjcClassCall(file, slice, base, target, words, signal) {
  return (await loadObjcClassCalls(file, slice, base, [target], words, signal)).get(target) ?? null;
}

/**
 * What the data slots at `addresses` hold; an unproven slot is left out.
 * @param {Blob} file
 * @param {Set<bigint>} addresses
 * @returns {Promise<Map<bigint, DataSlot>>}
 */
export async function loadDataSlots(file, sliceIndex, addresses, { signal } = /** @type {{ signal?: AbortSignal }} */ ({})) {
  const slots = new Map();
  if (!file || !addresses.size) return slots;
  const image = await imageFor(file, sliceIndex);
  if (!image) return slots;
  image.beginBatch();
  for (const address of addresses) {
    if (signal?.aborted) break;
    const slot = await resolveSlot(image, address);
    // REG-OBJC-SLOT-WRITE: a writable __DATA fixup supplies no lifetime or
    // alias guarantee for a class or selector; only SG_READ_ONLY / non-writable
    // segments (e.g. __DATA_CONST) are provably immutable after dyld fixups.
    if (slot) slots.set(address, slot);
  }
  return slots;
}

/** `loadDataSlots` for the app's open file; an unreadable file names nothing. */
async function loadDataSlotsForApp(app, addresses, options = {}) {
  const file = app?.backend?.file ?? app?.store?.get?.('file') ?? null;
  const sliceIndex = Number(app?.store?.get?.('sliceIndex') ?? 0);
  if (!file || typeof file.slice !== 'function' || !Number.isSafeInteger(sliceIndex) || sliceIndex < 0) return new Map();
  try { return await loadDataSlots(file, sliceIndex, addresses, options); } catch { return new Map(); }
}

// REG-GLOBAL-SLOTS (fe-sweep-r1-track-05.test.mjs): display only initial
// values for the visible rows. GOT names must come from a whole aligned
// slot with a proven zero-addend bind, never from the nearest symbol.
export async function globalSlotLabels(app, rows, signal) {
  const labels = new Map();
  const file = app?.backend?.file ?? app?.store?.get?.('file');
  const slice = Number(app?.store?.get?.('sliceIndex') ?? 0);
  if (!file?.slice || !Number.isSafeInteger(slice) || slice < 0 || signal?.aborted) return labels;
  const selectedSlice = app?.currentSlice?.();
  if (selectedSlice?.info?.format === 'elf') {
    if (selectedSlice.offset !== 0n && selectedSlice.offset !== 0) return labels;
    // Only metadata proven by the ELF/DWARF producer is admissible here. Read
    // original file bytes, not patched or live memory, for visible rows only.
    for (const row of rows.slice(0, 300)) {
      if (signal?.aborted) break;
      if (typeof row.addr !== 'bigint') continue;
      const info = app?.symbols?.dwarfGlobalAt?.(row.addr);
      if (!info || info.indexedInt !== row.addr.toString(16) || info.byteSize !== 4 || info.cType !== 'int32_t') continue;
      const source = info.initialIntStorage;
      if (source === 'zero') { labels.set(row.addr, '0'); continue; }
      if (!source || !['little', 'big'].includes(source.endian) || !Number.isSafeInteger(source.offset)
          || source.offset < 0 || source.offset + 4 > file.size) continue;
      const raw = await file.slice(source.offset, source.offset + 4).arrayBuffer();
      if (raw.byteLength === 4) labels.set(row.addr, String(new DataView(raw).getInt32(0, source.endian === 'little')));
    }
    return labels;
  }
  const image = await imageFor(file, slice);
  if (!image || signal?.aborted) return labels;
  image.beginBatch();
  for (const row of rows.slice(0, 300)) {
    if (signal?.aborted) break;
    const address = row.addr;
    // REG-GLOBAL-INITIAL-ID: a symbol name identifies the slot, not its value.
    // Named slots still require the same section, extent and fixup proof.
    if (typeof address !== 'bigint') continue;
    const section = image.sectionAt(address);
    if (!section) continue;
    const offset = address - section.addr;
    const size = section.section === '__cfstring' ? CFSTRING_BYTES : 8n;
    if (offset % size || offset + size > section.size) continue;
    if (section.section === '__got' && /^__(?:DATA|AUTH)/.test(section.segment)) {
      const held = await image.readSlot(address);
      if (held?.kind === 'import' && held.name.length <= MAX_NAME_BYTES && !/[\x00-\x1f\x7f]/.test(held.name)) {
        labels.set(address, held.name);
      }
    } else if (/^__(?:cfstring|objc_(?:classrefs|superrefs|selrefs))$/.test(section.section)) {
      const slot = await resolveSlot(image, address);
      if (slot) labels.set(address, slot.kind === 'cfstring'
        ? '@' + cStringLiteral(slot.name) : slot.kind + ' ' + slot.name);
    }
  }
  return labels;
}

/** Everything a pseudocode view reads from the file to show its lines. */
export async function loadDisplayDataForApp(app, lines, options = {}) {
  const [strings, slots] = await Promise.all([
    loadStringLiteralsForApp(app, lines, options), loadDataSlotsForApp(app, globalSlotAddresses(lines), options),
  ]);
  return { stringAt: stringLookup(strings), slots };
}

/**
 * Comments for the instructions of `model` that load a class or selector slot
 * or form the address of a CFString (`class NSString`), by instruction address.
 * @returns {Promise<Map<string, string>>}
 */
export async function loadSlotCommentsForApp(app, model, options = {}) {
  const comments = new Map();
  const refs = (Array.isArray(model?.addressRefs) ? model.addressRefs : [])
    .filter((ref) => typeof ref?.addr === 'bigint' && !ref.value?.partial && !ref.value?.page).slice(0, MAX_SLOTS);
  const slots = await loadDataSlotsForApp(app, new Set(refs.map((ref) => ref.addr)), options);
  if (!slots.size) return comments;
  const addressOfRow = new Map(model.instructions.map((instruction) => [instruction.row, instruction.address]));
  for (const ref of refs) {
    const slot = slots.get(ref.addr);
    const at = addressOfRow.get(ref.row);
    // The class or selector is what the slot holds, the string is the object itself.
    if (!slot || at == null || (ref.load === true) === (slot.kind === 'cfstring')) continue;
    comments.set(String(at), slot.kind === 'cfstring' ? '@' + cStringLiteral(slot.name) : `${slot.kind} ${slot.name}`);
  }
  return comments;
}

const initialNote = (slot) => ` /* initial ${slot.kind} ${slot.name} */`;
const symbolOf = (slot) => `OBJC_${slot.kind === 'metaclass' ? 'METACLASS' : 'CLASS'}___${slot.name}`;

/**
 * Replacement for one `global_HEX` token, or null to keep it.
 * @param {string} before code left of the token (and of its `&`)
 * @param {string} after code right of the token
 */
function spelling(slot, addressOf, before, after, whole) {
  const next = after.trimStart();
  if (slot.kind === 'cfstring') {
    // Only the object's address is the string; `global_X` is its first field.
    if (!addressOf || /[&*]$/.test(before) || /^(?:\[|\.|->|[+-])/.test(next)) return null;
    return { text: '@' + cStringLiteral(slot.name), token: null };
  }
  // `&global_X` is the slot, not the class it holds, and a store changes the slot.
  if (addressOf || /^(?:(?:[-+*/%&|^]|<<|>>)?=(?!=)|\+\+|--|\[|\(|\.|->)/.test(next)
      || /(?:\+\+|--)\s*$/.test(before)) return null;
  if (slot.initialOnly) return { text: whole + initialNote(slot), token: whole };
  if (slot.kind === 'selector') return { text: `@selector(${slot.name})`, token: null };
  const receiver = slot.kind === 'class' && /^\s+[A-Za-z_]/.test(after)
    && /(?:^|[^\w)\]\s"]|\breturn)\s*\[\s*$/.test(before);
  if (receiver) return { text: slot.name, token: slot.name };
  const symbol = symbolOf(slot);
  return { text: /&$/.test(before) ? `(&${symbol})` : `&${symbol}`, token: symbol };
}

/** Apply `edit` to the code of a line, skipping string literals and comments. */
function mapCode(text, state, edit, protect = (part) => part) {
  let out = '';
  let from = 0;
  let at = 0;
  const flush = (end) => { if (end > from) out += edit(text.slice(from, end)); from = end; };
  while (at < text.length) {
    if (state.comment) {
      const end = text.indexOf('*/', at);
      at = end < 0 ? text.length : end + 2;
      state.comment = end < 0;
      out += protect(text.slice(from, at));
      from = at;
      continue;
    }
    const ch = text[at];
    if (ch === '"' || ch === '\'') {
      flush(at);
      at++;
      while (at < text.length && text[at] !== ch) at += text[at] === '\\' ? 2 : 1;
      at = Math.min(at + 1, text.length);
      out += protect(text.slice(from, at));
      from = at;
    } else if (ch === '/' && text[at + 1] === '/') {
      flush(at);
      return out + protect(text.slice(at));
    } else if (ch === '/' && text[at + 1] === '*') {
      flush(at);
      state.comment = true;
      at += 2;
    } else at++;
  }
  flush(text.length);
  return out;
}

function slotRefBaseName(slot) {
  const prefix = slot.kind === 'selector' ? 'selRef_' : slot.superRef ? 'superRef_' : 'classRef_';
  const sanitized = prefix + String(slot.name || '').replace(/[^A-Za-z0-9_]/g, '_');
  return IDENT_RE.test(sanitized) ? sanitized : null;
}

function collectCodeIdentifiersForRename(lines, textOf) {
  const used = new Set();
  const state = { comment: false };
  for (let i = 0; i < lines.length; ++i) {
    const code = mapCode(textOf(lines[i]), state, (part) => part, () => ' ');
    for (const match of code.matchAll(IDENT_SCAN_RE)) used.add(match[0]);
  }
  return used;
}

// REG-OBJC-IR-SLOT: the IR and IDA spelling of the same read must use
// the same proven slot. Batch the displayed code for the pointer scanner.
// Mask comments and literals without moving the offsets (UTF-16 to ASCII).
function irSlotLoads(lines, textOf) {
  const loads = new Map();
  const state = { comment: false };
  const batch = [];
  const rows = [];
  const shadowed = new Set();
  let size = 0;
  for (let index = 0; index < lines.length; ++index) {
    const text = textOf(lines[index]);
    if (!state.comment && !text.includes('/*') && !text.includes('unk_')) continue;
    if (size + text.length + 1 > MAX_SLOT_CODE_UNITS || batch.length >= MAX_SLOTS) return null;
    const code = mapCode(text, state, (part) => part, (part) =>
      (part.startsWith('"') || part.startsWith("'") ? '?' : ' ').repeat(part.length));
    if (!code.includes('unk_')) continue;
    // REG-OBJC-IR-SLOT: a parameter or local called unk_102924708 hides
    // the global. Its pointer has no file provenance (objc-data-slots.test.mjs).
    const kind = lines[index]?.kind;
    if ((kind === 'sig' || kind === 'decl') && !IR_DEFINITION_RE.test(code)) {
      // A single initializer (unsigned __int64 v1 = *(_QWORD *)unk_X)
      // reads the slot. Keep multi-declarator lines conservative.
      const bindings = kind === 'decl' && !code.includes(',') ? code.split('=', 1)[0] : code;
      for (const match of bindings.matchAll(GLOBAL_RE)) shadowed.add(match[0]);
    }
    if (!code.includes('*(')) continue;
    rows.push({ index, start: size, end: size + code.length });
    batch.push(code.replace(/[^\x00-\x7f]/g, '?'));
    size += code.length + 1;
  }
  if (!batch.length) return { loads, shadowed };
  // A non-whitespace separator prevents one line supplying another's context.
  const spans = ptrScanSpansWasm(batch.join('#'), (type) => type);
  if (!spans) return null;
  let row = 0;
  for (const span of spans) {
    if (!span.slotLoad || shadowed.has(span.operand)) continue;
    while (row < rows.length && rows[row].end <= span.start) ++row;
    const line = rows[row];
    if (!line || span.end > line.end) continue;
    const start = span.start - line.start, end = span.end - line.start;
    if (textOf(lines[line.index]).slice(start, end) !== batch[row].slice(start, end)) continue;
    if (!loads.has(line.index)) loads.set(line.index, []);
    loads.get(line.index).push({ start, end, token: span.operand, address: BigInt('0x' + span.operand.slice(4)) });
  }
  return { loads, shadowed };
}

// The definitions the C output puts before the function for one global: its
// storage, its value, or an alias macro.
const DEFINITION_RE = /^\s*(?:#define\s+global_([0-9A-Fa-f]+)\b|(?:(?:static|extern|const|volatile)\s+)+[A-Za-z_][\w ]*[ *](?:__hex_)?global_([0-9A-Fa-f]+)(?:_(?:backing|buf))?(?:\[\d*\])?\s*(?:=.*)?;\s*$)/;
const IR_DEFINITION_RE = /^\s*extern unsigned char unk_([0-9A-Fa-f]{3,16})\[\];\s*$/;
const GLOBAL_USE_RE = /\b(?:__hex_)?global_([0-9A-Fa-f]{3,16})(?:_(?:backing|buf))?\b/g;

/**
 * Put the names of proven data slots into finished display lines.
 *
 * Definitions of a slot nothing refers to any more are replaced by what the
 * name stands for: `static uint64 global_10291F370 = 0x8010000000000a14ULL;`
 * shows the raw fixup word, which is never the value at run time.
 *
 * @param {Array<any>} lines
 * @param {Map<bigint, DataSlot> | null | undefined} slots
 * @returns {{ lines: Array<any>, tokens: Map<string, bigint>, literals: Map<string, bigint | null>, partial: boolean }}
 *   `tokens` and `literals` give the slot address behind a displayed name or
 *   string (null when two slots read the same).
 */
export function nameDataSlots(lines, slots) {
  const tokens = new Map();
  const literals = new Map();
  if (!Array.isArray(lines) || !slots?.size) return { lines, tokens, literals, partial: false };
  const textOf = (line) => (typeof line === 'string' ? line : String(line?.text ?? ''));
  const signature = lines.findIndex((line) => line?.kind === 'sig');
  // REG-OBJC-CLASS-ALIAS (objc-data-slots.test.mjs): in the method
  // view name class slots like selector slots. Ordinary C retains its
  // address-oriented spelling. Neither form assumes an immutable load.
  const objcMethod = signature >= 0 && /(?:[-+]\[[^\]]+\]\(|\((?:id|Class) self, SEL )/.test(textOf(lines[signature]));
  const definitions = new Map();
  const irDefinitions = new Map();
  const scanned = irSlotLoads(lines, textOf);
  const partial = scanned === null;
  const loads = scanned?.loads ?? null;
  const shadowed = scanned?.shadowed ?? null;

  // REG-SELREF-DISPLAY (tests/decompiler/objc-data-slots.test.mjs):
  // - Read-only __objc_selrefs (!slot.initialOnly, e.g. __DATA_CONST with SG_READ_ONLY)
  //   directly spell full-width pointer loads as `@selector(name)`.
  // - Writable __objc_selrefs (slot.initialOnly) alpha-rename the slot symbol
  //   `unk_HEX` -> `selRef_<sanitized>` across its declaration, loads, and any
  //   stores so memory-write semantics (REG-OBJC-SLOT-WRITE) remain exact without
  //   leaving selectors as `unk_` relying on comments.
  /** @type {Map<bigint, { symbol: string, slot: DataSlot }>} */
  const slotRenames = new Map();
  if (!partial && loads) {
    /** @type {Array<{ address: bigint, token: string, slot: DataSlot }>} */
    const references = [];
    const seenAddresses = new Set();
    for (const rowLoads of loads.values()) {
      for (const entry of rowLoads) {
        if (seenAddresses.has(entry.address)) continue;
        const slot = slots.get(entry.address);
        if (slot && (slot.kind === 'selector' ? slot.initialOnly :
            objcMethod && (slot.kind === 'class' || slot.kind === 'metaclass'))) {
          seenAddresses.add(entry.address);
          references.push({ address: entry.address, token: entry.token, slot });
        }
      }
    }
    if (references.length) {
      const used = collectCodeIdentifiersForRename(lines, textOf);
      for (const { address, token, slot } of references) {
        if (shadowed?.has(token)) continue;
        const base = slotRefBaseName(slot);
        if (!base) continue;
        const hexSuffix = address.toString(16).toUpperCase();
        let candidate = base;
        if (used.has(candidate)) candidate = `${base}_${hexSuffix}`;
        if (used.has(candidate)) continue;
        used.add(candidate);
        slotRenames.set(address, { symbol: candidate, slot });
      }
    }
  }

  const state = { comment: false };
  let afterMemberOp = false;
  let pendingAggregate = 0;
  let aggregateDepth = 0;
  const trackAggregate = (chunk) => {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (ch === '"' || ch === "'") {
        pendingAggregate = 0;
        const quote = ch;
        i++;
        while (i < chunk.length && chunk[i] !== quote) {
          if (chunk[i] === '\\') i++;
          i++;
        }
      } else if (ch === '{') {
        if (aggregateDepth > 0 || pendingAggregate > 0) {
          aggregateDepth += 1;
          pendingAggregate = 0;
        }
      } else if (ch === '}') {
        if (aggregateDepth > 0) aggregateDepth -= 1;
        pendingAggregate = 0;
      } else if (/\s/.test(ch)) {
        continue;
      } else if (/[A-Za-z_]/.test(ch)) {
        const start = i;
        while (i + 1 < chunk.length && /[A-Za-z0-9_]/.test(chunk[i + 1])) i++;
        const word = chunk.slice(start, i + 1);
        if (word === 'struct' || word === 'union') {
          pendingAggregate = 1;
        } else if (pendingAggregate > 0 && (word === '__attribute__' || word === '_Alignas' || word === '__declspec')) {
          let j = i + 1;
          while (j < chunk.length && /\s/.test(chunk[j])) j++;
          if (chunk[j] === '(') {
            let depth = 0;
            for (; j < chunk.length; j++) {
              if (chunk[j] === '(') depth++;
              else if (chunk[j] === ')' && --depth === 0) break;
            }
            i = j;
          }
        } else if (pendingAggregate === 1) {
          pendingAggregate = 2;
        } else {
          pendingAggregate = 0;
        }
      } else {
        pendingAggregate = 0;
      }
    }
  };
  const named = lines.map((line, index) => {
    const text = textOf(line);
    if (!state.comment && !text.includes('global_') && !text.includes('unk_') && !text.includes('/*')) {
      const quickCode = text.replace(/\/\/.*$/, '');
      trackAggregate(quickCode);
      const trimmedQuick = quickCode.trimEnd();
      if (trimmedQuick) afterMemberOp = /(?:\.|->)$/.test(trimmedQuick);
      return line;
    }
    const definition = index < signature && !state.comment ? DEFINITION_RE.exec(text) : null;
    if (definition) {
      const address = BigInt('0x' + (definition[1] ?? definition[2]));
      if (slots.has(address)) {
        definitions.set(index, address);
        return line;
      }
    }
    const irDef = !partial && index < signature && !state.comment ? IR_DEFINITION_RE.exec(text) : null;
    if (irDef) {
      const address = BigInt('0x' + irDef[1]);
      const slot = slots.get(address);
      if (slot && (slot.kind === 'selector' || slotRenames.has(address))) {
        const renamed = slotRenames.get(address);
        if (renamed) {
          tokens.set(renamed.symbol, address);
          const declText = `extern unsigned char ${renamed.symbol}[]; // initial ${slot.kind} ${slot.name} at 0x${address.toString(16).toUpperCase()}`;
          return typeof line === 'string' ? declText : { ...line, text: declText };
        }
        if (!slot.initialOnly) {
          irDefinitions.set(index, address);
          return line;
        }
      }
    }
    let from = 0, prefix = '';
    for (const { start, end, token, address } of loads?.get(index) ?? []) {
      const slot = slots.get(address);
      if (!slot || slot.kind === 'cfstring') continue;
      if (slot.kind === 'selector') {
        if (!slot.initialOnly) {
          // Provably read-only selector slot: replace the verified full-width
          // pointer dereference `*(_QWORD *)unk_HEX` directly with `@selector(...)`.
          prefix += text.slice(from, start) + `@selector(${slot.name})`;
          from = end;
          continue;
        }
      }
      // Keep loads and stores intact. The token is renamed below.
      if (slotRenames.has(address)) continue;
      // REG-OBJC-SLOT-WRITE: str x0,[x8,#0x108] followed by ldr x0
      // reads x0, even if the image initially held AppDelegate. Keep the
      // dereference and its exact navigation target, including after aliases.
      // Regression: writable class slot in objc-data-slots.test.mjs.
      const note = initialNote(slot);
      prefix += text.slice(from, end);
      if (!text.startsWith(note, end)) prefix += note;
      tokens.set(token, address);
      from = end;
    }
    let next = mapCode(prefix + text.slice(from), state, (code) => {
      let updated = code;
      if (slotRenames.size && updated.includes('unk_')) {
        let prevAt = 0;
        updated = updated.replace(UNK_TOKEN_RE, (whole, hex, at) => {
          trackAggregate(code.slice(prevAt, at));
          prevAt = at + whole.length;
          if (shadowed?.has(whole)) return whole;
          const before = code.slice(0, at);
          const isMember = before.trim().length > 0 ? /(?:\.|->)\s*$/.test(before) : afterMemberOp;
          if (isMember) return whole;
          if (aggregateDepth > 0) return whole;
          const address = BigInt('0x' + hex);
          const renamed = slotRenames.get(address);
          if (!renamed) return whole;
          tokens.set(renamed.symbol, address);
          return renamed.symbol;
        });
        trackAggregate(code.slice(prevAt));
      } else {
        trackAggregate(code);
      }
      const trimmedCode = code.trimEnd();
      if (trimmedCode.length > 0) afterMemberOp = /(?:\.|->)$/.test(trimmedCode);
      if (!updated.includes('global_')) return updated;
      return updated.replace(/(&?)\bglobal_([0-9A-Fa-f]{3,16})\b/g, (whole, amp, hex, at) => {
        const slot = slots.get(BigInt('0x' + hex));
        const namedSlot = slot && spelling(slot, amp === '&', updated.slice(0, at), updated.slice(at + whole.length), whole);
        if (!namedSlot) return whole;
        if (namedSlot.token) {
          // #10170: a second class/super reference can spell the same
          // token. Keep its global_<address> clickable at the correct slot.
          // See objc-data-slots.test.mjs (duplicate class references).
          if (tokens.has(namedSlot.token) && tokens.get(namedSlot.token) !== slot.address) return whole;
          tokens.set(namedSlot.token, slot.address);
        } else if (slot.kind === 'cfstring') {
          const literal = namedSlot.text.slice(1);
          literals.set(literal, literals.has(literal) && literals.get(literal) !== slot.address ? null : slot.address);
        }
        return namedSlot.text;
      });
    }, (part) => {
      if (part.startsWith('"') || part.startsWith("'")) afterMemberOp = false;
      return part;
    });
    return next === text ? line : typeof line === 'string' ? next : { ...line, text: next };
  });
  if (!definitions.size && !irDefinitions.size) return { lines: named, tokens, literals, partial };

  const stillUsed = new Set();
  const stillUsedUnk = new Set();
  named.forEach((line, index) => {
    const own = definitions.get(index);
    const ownIr = irDefinitions.get(index);
    const lineText = textOf(line);
    if (definitions.size && lineText.includes('global_')) {
      for (const match of lineText.matchAll(GLOBAL_USE_RE)) {
        const address = BigInt('0x' + match[1]);
        if (address !== own) stillUsed.add(address);
      }
    }
    if (irDefinitions.size && lineText.includes('unk_')) {
      for (const match of lineText.matchAll(UNK_TOKEN_RE)) {
        const address = BigInt('0x' + match[1]);
        if (address !== ownIr) stillUsedUnk.add(address);
      }
    }
  });
  const declared = new Set();
  const out = [];
  named.forEach((line, index) => {
    const irAddr = irDefinitions.get(index);
    if (irAddr != null && !stillUsedUnk.has(irAddr)) return;
    const address = definitions.get(index);
    if (address == null || stillUsed.has(address)) { out.push(line); return; }
    const slot = slots.get(address);
    if (declared.has(address) || !slot || (slot.kind !== 'class' && slot.kind !== 'metaclass')) return;
    declared.add(address);
    const where = ` // class reference at 0x${address.toString(16).toUpperCase()}`;
    const texts = [];
    if (slot.kind === 'class' && tokens.get(slot.name) === address) texts.push(`@class ${slot.name};${where}`);
    if (tokens.get(symbolOf(slot)) === address) texts.push(`extern struct objc_class ${symbolOf(slot)};${where}`);
    for (const text of texts) out.push(typeof line === 'string' ? text : { ...line, text });
  });
  return { lines: out, tokens, literals, partial };
}
