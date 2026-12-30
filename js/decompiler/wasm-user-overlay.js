/**
 * WASM User Overlay & C++/ObjC/Beginner Post-Emit Engine.
 *
 * Pure, deterministic, string/comment-aware transformation of WASM decompiler
 * results `{ pseudocode, lines, sourceMap, ... }`, preserving `lines` metadata
 * and 1:1 `sourceMap` alignment.
 *
 * Supports:
 *  - User Notes (`opts.notes`): both standard Map/Array store (`names`,
 *    `comments`, `vars`, `types`, `structs`) and method-based store
 *    (`nameOf`, `typeOf`, `varName`, `comment`).
 *  - C++ Evidence (`opts.cxxEvidence`): `this` receiver naming/typing and
 *    member field offset rewriting (`this->field`).
 *  - ObjC C Syntax (`opts.objcSyntax === 'c'`): bracket message send rewrite
 *    back to `objc_msgSend(recv, "sel:...", args...)`.
 *  - Beginner Mode (`opts.beginner === true`): concise, non-intrusive Japanese
 *    explanatory comments on function entry, pointer dereferences, loops, and
 *    returns without breaking C syntax.
 *
 * INV-005 compliant: ZERO imports from js/targets/architecture/.
 */

import { queryAddress as addressOf } from '../core/address.js';
import { arm64FieldOffset, arm64FieldSize } from '../core/hex-engine-bridge.js';
import { isCKeyword, isPseudocodeVarName, isReservedIdentifier } from './ida-style-lines.js';
import { NoteStore } from '../names.js';
import { autoWasmRequired } from '../core/wasm-auto-batch.js';

const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;
const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const SIG_HEAD_RE = /^(\s*)(.+?(?:\s+|\s*\*+\s*))([-+]\[[^\]]+\]|[A-Za-z_$~][A-Za-z0-9_$:<>~-]*)\s*\(/;
const SIG_TAIL_RE = /^\s*(?:\{\s*)?(?:\/\/.*|\/\*.*\*\/)?$/;

function matchSignatureLine(line, head = SIG_HEAD_RE) {
  if (typeof line !== 'string') return null;
  const hm = head.exec(line);
  if (!hm) return null;
  const openIdx = hm[0].length - 1;
  let depth = 0;
  let closeIdx = -1;
  let inQuote = null;
  for (let i = openIdx; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < line.length) { i += 1; continue; }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inQuote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) { closeIdx = i; break; }
    }
  }
  if (closeIdx < 0) return null;
  const tm = SIG_TAIL_RE.exec(line.slice(closeIdx + 1));
  if (!tm) return null;
  return [line, hm[1], hm[2], hm[3], line.slice(openIdx + 1, closeIdx), tm[0]];
}
const CALLING_CONV_RE = /\b(__fastcall|__cdecl|__stdcall|__thiscall|__swiftcall|__swiftthrows|__usercall)\b/g;

const MAX_OBJC_DEPTH = 12;

/* ── Address & Value Normalization ──────────────────────────────────────── */

function toBigIntSafe(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?0x[0-9a-f]+$/i.test(trimmed) || /^-?\d+$/.test(trimmed)) {
      try { return BigInt(trimmed); } catch { return null; }
    }
    return null;
  }
  return null;
}

function sanitizeIdentifier(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.includes('/*') || trimmed.includes('*/')) {
    return null;
  }
  return isPseudocodeVarName(trimmed) ? trimmed : null;
}

// REG-ALIAS-CAP (tests/decompiler/decompile-engine-field.test.mjs):
// 128 ASCII bytes overflow the native primary symbol (including NUL).
// Call targets have a separate 512-byte field. Never truncate a name into
// another symbol. The accepted symbol grammar is entirely ASCII.
const PRIMARY_NAME_BYTES = 127;
const CALL_NAME_BYTES = 511;
const VALID_OBJC_METHOD_RE = /^[-+]\[[A-Za-z_$][A-Za-z0-9_$.]*(?:\([A-Za-z_$][A-Za-z0-9_$]*\))?[ \t]+(?:[A-Za-z_$][A-Za-z0-9_$]*|(?:[A-Za-z_$][A-Za-z0-9_$]*:)+)\]$/;
const TEMPLATE_TYPE = /^(?:bool|char|short|int|long|float|double|void|signed|unsigned|wchar_t|char8_t|char16_t|char32_t)$/;

// REG-PRIMARY-ALIAS / REG-OVERLAY-NOTES (tests/decompiler/wasm-user-overlay.test.mjs):
// balanced brackets alone admit Box<>bad and Game::~return. Parse the
// supported template argument lists and consume the entire name.
function sanitizeCxxSymbolName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  const identifier = /[A-Za-z_$][A-Za-z0-9_$]*/y;
  // REG-TEMPLATE-IDENTITY (tests/decompiler/decompile-engine-field.test.mjs):
  // Buffer<int, 16> permits horizontal space at delimiters, never in 1 6.
  const spaces = () => { while (name[at] === ' ' || name[at] === '\t') at++; };
  const literal = /(?:true|false|-?(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[0-7]*|[1-9][0-9]*)(?:[uU](?:ll|LL|[lL])?|(?:ll|LL|[lL])[uU]?)?)(?=[ \t]*[,>])/y;
  let at = 0;
  const qualified = depth => {
    if (depth > 32) return false;
    do {
      const destructor = name[at] === '~';
      if (destructor) at++;
      identifier.lastIndex = at;
      const part = identifier.exec(name)?.[0];
      if (!part) return false;
      at += part.length;
      if (isReservedIdentifier(part)) return depth > 0 && !destructor && TEMPLATE_TYPE.test(part);
      if (destructor) return depth === 0 && at === name.length;
      if (name[at] === '<') {
        // REG-TEMPLATE-LIST / REG-INTEGER-TEMPLATE (tests/decompiler/decompile-engine-field.test.mjs):
        // accept Buffer<int,16> and Box<0x10>, reject Buffer<16bad> and Box<int,>.
        do {
          at++;
          spaces();
          literal.lastIndex = at;
          if (literal.test(name)) at = literal.lastIndex;
          else if (!qualified(depth + 1)) return false;
          spaces();
        } while (name[at] === ',');
        if (name[at] !== '>') return false;
        at++;
      }
      if (!name.startsWith('::', at)) return true;
      at += 2;
    } while (at < name.length);
    return false;
  };
  return qualified(0) && at === name.length ? name : null;
}

export function sanitizeSymbolName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/[\r\n\u2028\u2029]/.test(trimmed)) return null;
  return VALID_OBJC_METHOD_RE.test(trimmed) ? trimmed : sanitizeCxxSymbolName(trimmed);
}

// REG-UNIT-MARKER / REG-ORIGINAL-MARKER (tests/decompiler/decompile-engine-field.test.mjs):
// Buffer<A,B>::size and Buffer_at_10000_A_B___size@GLIBC_2.17 must
// remain distinct in both the single-function and translation-unit queries.
export function resolveCodeSymbolName(selectedName, target, context) {
  if (!selectedName) return selectedName;
  const { notes, symbols } = context;
  // REG-REJECTED-CALL-ALIAS (tests/decompiler/decompile-engine-field.test.mjs):
  // Resolve saved names and fallback sub_20000 against the same numeric VA.
  const address = addressOf(target);
  if (address == null) return null;
  const names = notes?.names;
  const alias = names?.get?.(String(address)) ?? names?.get?.(address) ?? notes?.nameOf?.(address);
  if (selectedName !== alias) return nativeOriginalName(selectedName, address);
  // REG-PRIMARY-ALIAS / REG-QUERY-CAP (tests/decompiler/decompile-engine-field.test.mjs):
  // Reject "return" and 128-byte aliases before the bridge rewrites or
  // truncates them. Free-form labels remain available to publish().
  return sanitizePrimaryName(alias, address)
    ?? sanitizePrimaryName(symbols?.recoveredNames?.get(address), address)
    ?? sanitizePrimaryName(symbols?.originalExact?.(address)?.name, address)
    ?? ('sub_' + address.toString(16));
}

// REG-QUERY-CAP (tests/decompiler/decompile-engine-field.test.mjs):
// 127 x's plus a or b must not both become the same native declaration.
export function sanitizePrimaryName(raw, addr) {
  return nativeSymbolName(raw, addr, PRIMARY_NAME_BYTES);
}

// REG-REJECTED-CALL-ALIAS (tests/decompiler/decompile-engine-field.test.mjs):
// A 128-byte label rejected by the query declaration must not override
// sub_20000 in the wider native call field or in the JS overlay.
function nativeCallName(raw, addr, options) {
  return nativeSymbolName(raw, addr, options.primaryNameLimitForCalls ? PRIMARY_NAME_BYTES : CALL_NAME_BYTES);
}

const ADDRESS_MARKER = /_at_[0-9a-f]+_/i;
const OBJC_DISPATCH_STUB = /^(?:_*(?:imp___stubs__|imp_|imp\.|j_))*_*objc_msgSend(?:Super2?)?\$/;
const foldSymbol = name => name.replace(/[^A-Za-z0-9_$]/g, '_');

function addressMarker(addr) {
  const address = toBigIntSafe(addr);
  return address == null || address < 0n ? null : '_at_' + address.toString(16) + '_';
}

function escapeMarkedSymbol(folded, addr) {
  const marker = addressMarker(addr);
  if (!marker) return null;
  // REG-COMPACT-MARKER (tests/decompiler/decompile-engine-field.test.mjs):
  // parse_at_dead_ + 110 x's fits before escaping. Keep alias_at_20000_
  // for both declaration and call, reserving the empty suffix for overflow.
  const compact = 'alias' + marker;
  if (compact.length > PRIMARY_NAME_BYTES) return null;
  return compact.length + folded.length <= PRIMARY_NAME_BYTES ? compact + folded : compact;
}

// REG-ORIGINAL-MARKER (tests/decompiler/decompile-engine-field.test.mjs):
// A literal Buffer_at_10000_A_B___size at 20000 must escape the marker
// even without a saved alias. Leave unrelated platform symbols untouched.
export function nativeOriginalName(raw, addr) {
  if (typeof raw !== 'string' || !ADDRESS_MARKER.test(foldSymbol(raw))) return raw;
  // REG-OBJC-STUB-MARKER (tests/decompiler/decompile-engine-field.test.mjs):
  // Preserve _objc_msgSend$object_at_ab_x: so dispatch forwards X2 as a3.
  if (OBJC_DISPATCH_STUB.test(raw.trim())) return raw;
  // REG-VERSIONED-MARKER (tests/decompiler/decompile-engine-field.test.mjs):
  // Buffer_at_10000_A_B___size@GLIBC_2.17 must retain _GLIBC_2_17 in
  // calls as well as definitions. Control bytes use only alias_at_20000_.
  const unsafe = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(raw);
  return escapeMarkedSymbol(unsafe ? '' : foldSymbol(raw.trim()), addr);
}

function nativeSymbolName(raw, addr, limit) {
  const name = sanitizeSymbolName(raw);
  if (!name || name.length > limit) return null;
  // REG-TEMPLATE-CALL / REG-TEMPLATE-IDENTITY (tests/decompiler/decompile-engine-field.test.mjs):
  // Buffer<A,B>::size at 10000 and literal Buffer_at_10000_A_B___size
  // at 20000 must stay distinct in both definitions and direct calls.
  // Reserve the first address marker, including after C punctuation folding.
  const folded = foldSymbol(name);
  // REG-OBJC-ALIAS-STUB (tests/decompiler/decompile-engine-field.test.mjs):
  // A saved _objc_msgSend$run must stay an ordinary call, even after folding.
  if (ADDRESS_MARKER.test(folded) || OBJC_DISPATCH_STUB.test(folded)) {
    return name.length <= PRIMARY_NAME_BYTES ? escapeMarkedSymbol(folded, addr) : null;
  }
  if (!(name.includes('<') && /[,\- \t]/.test(name))) return name;
  const marker = addressMarker(addr);
  if (!marker) return null;
  const native = foldSymbol(name.replace('<', marker));
  return native.length <= PRIMARY_NAME_BYTES ? native : null;
}

function sanitizeTypeString(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z_$]/.test(trimmed) || !/^[A-Za-z0-9_$:*&<>, \t]+$/.test(trimmed)) {
    return null;
  }
  let depth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '<') depth += 1;
    else if (ch === '>') {
      if (depth === 0) return null;
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      return null;
    }
  }
  return depth === 0 ? trimmed : null;
}

function sanitizeCommentText(raw) {
  if (typeof raw !== 'string') return null;
  const singleLine = raw.replace(/\0/g, '').replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
  // REG-OVERLAY-NOTES: // input\ would splice the following call into
  // the note before C tokenization. Keep the text and terminate it visibly.
  return /(?:\\|\?\?\/)$/.test(singleLine) ? singleLine + ' .' : singleLine || null;
}

// REG-NATIVE-NOTE-LIMIT (tests/decompiler/decompile-engine-field.test.mjs):
// 190 x's followed by a backslash grow to 193 bytes after normalization.
// encodeInto never splits a code point. A cut can expose a new splice too.
function nativeComment(raw) {
  const text = sanitizeCommentText(raw);
  if (!text || text.length < 64) return text;
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(191);
  const { read } = encoder.encodeInto(text, buffer);
  if (read === text.length) return text;
  const prefix = text.slice(0, read).trimEnd();
  if (!/(?:\\|\?\?\/)$/.test(prefix)) return prefix;
  return text.slice(0, encoder.encodeInto(text, buffer.subarray(0, 189)).read).trimEnd() + ' .';
}

function normalizeStructTypeName(typeStr) {
  if (typeof typeStr !== 'string') return null;
  let s = typeStr.replace(/\b(?:const|volatile|restrict|struct|class|union)\b/g, '');
  s = s.replace(/\*+/g, '').replace(/\s+/g, ' ').trim();
  return s || null;
}

/* ── Overlay Work Detection ─────────────────────────────────────────────── */

function hasEntries(collection) {
  if (!collection) return false;
  if (collection instanceof Map) return collection.size > 0;
  if (Array.isArray(collection)) return collection.length > 0;
  if (typeof collection === 'object') return Object.keys(collection).length > 0;
  return false;
}

// #10212 (decompile-engine-field): NoteStore uses decimal function keys,
// while imported notes can use 0x-prefixed keys. Match the same addresses
// as the rename index. Unscoped slots apply to every function.
export function hasUserFuncNotesOverlay(notes, address) {
  const addr = toBigIntSafe(address);
  if (!notes || addr === null) return false;
  for (const entries of [notes.vars, notes.types]) {
    if (!entries) continue;
    for (const key of entries instanceof Map ? entries.keys() : Object.keys(entries)) {
      const name = String(key);
      const sep = name.indexOf(':');
      if (sep < 0 || toBigIntSafe(name.slice(0, sep)) === addr) return true;
    }
  }
  return false;
}

function hasActiveUserNotes(notes, address) {
  if (!notes || typeof notes !== 'object') return false;
  if (
    hasEntries(notes.names)
    || hasEntries(notes.comments)
    || (address == null ? hasEntries(notes.vars) || hasEntries(notes.types)
      : hasUserFuncNotesOverlay(notes, address))
    || (Array.isArray(notes.structs) && notes.structs.length > 0)
  ) {
    return true;
  }
  const isStandardStore = notes.names instanceof Map
    || notes.comments instanceof Map
    || notes.vars instanceof Map
    || notes.types instanceof Map;
  if (isStandardStore) return false;
  return typeof notes.nameOf === 'function'
    || typeof notes.typeOf === 'function'
    || typeof notes.varName === 'function'
    || typeof notes.comment === 'function';
}

function hasActiveCxxEvidence(cxxEvidence) {
  if (!cxxEvidence || typeof cxxEvidence !== 'object') return false;
  if (typeof cxxEvidence.className === 'string' && cxxEvidence.className.trim().length > 0) {
    return true;
  }
  if (cxxEvidence.receiver || cxxEvidence.receiverReg) return true;
  if (hasEntries(cxxEvidence.members) || hasEntries(cxxEvidence.fields)) return true;
  return false;
}

/**
 * Returns true if any overlay transformation is active for `opts`.
 */
export function hasOverlayWork(opts = {}, address = null) {
  if (!opts || typeof opts !== 'object') return false;
  if (hasActiveUserNotes(opts.notes, address)) return true;
  if (hasActiveCxxEvidence(opts.cxxEvidence)) return true;
  if (opts.objcSyntax === 'c') return true;
  if (opts.beginner === true) return true;
  const fnProto = /** @type {any} */ (opts).functionPrototype;
  if (fnProto && typeof fnProto === 'object'
      && typeof fnProto.returnType === 'string'
      && fnProto.returnType.trim()) return true;
  return false;
}

/* ── Note Store Indexing & Lookups ──────────────────────────────────────── */

function iterateKeyValue(collection) {
  if (!collection) return [];
  if (collection instanceof Map) return [...collection.entries()];
  if (typeof collection === 'object' && !Array.isArray(collection)) {
    return Object.entries(collection);
  }
  return [];
}

// REG-AUTO-USER-CONTEXT. Serialize object stores into the same ABI as live
// Maps. Register defaults first, then scoped overrides. Native context
// owns substitution, including register aliases and declaration types.
export function nativeOverlayOptions(options, addr) {
  const notes=options?.notes;
  if (!notes || typeof notes!=='object') return options;
  // REG-OVERLAY-NOTES (tests/decompiler/decompile-engine-field.test.mjs):
  // the manual NoteStore path passed 'delete' straight to the native name
  // allocator, inventing delete_1 where the JS overlay retained a1.
  if (!options.autoWasm && [notes.names, notes.comments, notes.vars, notes.types].some(
    values => values != null && !(values instanceof Map))) return options;
  // REG-AUTO-MIXED-NOTES: a custom nameOf() can resolve an address
  // missing even from a nonempty map. Never discard it during packing.
  for (const [method,key] of [['nameOf','names'],['comment','comments'],['typeOf','types'],['varName','vars']]) {
    if (typeof notes[method]==='function' &&
        (!(notes instanceof NoteStore) || notes[method]!==NoteStore.prototype[method] || !(notes[key] instanceof Map))) {
      if (!options.autoWasm) return options;
      autoWasmRequired('user_context','non_enumerable_provider');
    }
  }
  // REG-AUTO-EMPTY-CONTEXT: an empty comment left by a deletion must
  // not activate the native overlay. Keep the bridge's plain hex keys.
  const address=key=>{
    const v=typeof key==='string' && /^[0-9a-f]*[a-f][0-9a-f]*$/i.test(key.trim())
      ? BigInt('0x'+key.trim()) : toBigIntSafe(key);
    return v!=null && v>=0n && v<=0xffffffffffffffffn?v:null;
  };
  const addressed=(values,clean)=>{
    if (values==null) return values;
    const result=new Map();
    for (const [key,value] of iterateKeyValue(values)) {
      const va=address(key), text=clean(value, va);
      if (va!=null && text) result.set(va,text);
    }
    return result;
  };
  const scoped=(values,clean)=>{
    if (values==null) return values;
    const all=[],specific=[];
    for (const [key,value] of iterateKeyValue(values)) {
      const name=String(key).trim(), sep=name.indexOf(':');
      const sanitized=clean(value);
      if (!sanitized || !name) continue;
      if (sep<0) all.push([String(addr)+':'+name,sanitized]);
      else if (address(name.slice(0,sep))===addr && name.slice(sep+1).trim())
        specific.push([String(addr)+':'+name.slice(sep+1).trim(),sanitized]);
    }
    return new Map([...all,...specific]);
  };
  const nativeName = (raw, va) => va === addr ? sanitizePrimaryName(raw, va) : nativeCallName(raw, va, options);
  const wire={
    names:addressed(notes.names,nativeName),comments:addressed(notes.comments,nativeComment),
    structs:notes.structs,
    types:scoped(notes.types,sanitizeTypeString),vars:scoped(notes.vars,sanitizeIdentifier),
  };
  return {...options,notes:wire};
}

function buildNotesIndex(notes, arm64) {
  const namesByAddr = new Map();
  const commentsByAddr = new Map();
  const varsByFuncSlot = new Map();
  const varsUnscoped = new Map();
  const typesByFuncSlot = new Map();
  const typesUnscoped = new Map();
  const structsByName = new Map();

  if (!notes || typeof notes !== 'object') {
    return {
      notes: null,
      namesByAddr,
      commentsByAddr,
      varsByFuncSlot,
      varsUnscoped,
      typesByFuncSlot,
      typesUnscoped,
      structsByName,
    };
  }

  for (const [k, v] of iterateKeyValue(notes.names)) {
    const addr = toBigIntSafe(k);
    const val = sanitizeSymbolName(v);
    if (addr !== null && val) namesByAddr.set(addr, val);
  }

  for (const [k, v] of iterateKeyValue(notes.comments)) {
    const addr = toBigIntSafe(k);
    const val = sanitizeCommentText(v);
    if (addr !== null && val) commentsByAddr.set(addr, val);
  }

  const indexScoped = (collection, scopedMap, unscopedMap, sanitizer) => {
    for (const [k, v] of iterateKeyValue(collection)) {
      const val = sanitizer(v);
      if (!val) continue;
      const keyStr = String(k);
      const colonIdx = keyStr.indexOf(':');
      if (colonIdx > 0) {
        const addrPart = keyStr.slice(0, colonIdx);
        const slotPart = keyStr.slice(colonIdx + 1).trim();
        const addr = toBigIntSafe(addrPart);
        if (addr !== null && slotPart) {
          scopedMap.set(`${addr.toString(16)}:${slotPart}`, val);
          continue;
        }
      }
      if (keyStr.trim()) {
        unscopedMap.set(keyStr.trim(), val);
      }
    }
  };

  indexScoped(notes.vars, varsByFuncSlot, varsUnscoped, sanitizeIdentifier);
  indexScoped(notes.types, typesByFuncSlot, typesUnscoped, sanitizeTypeString);

  if (Array.isArray(notes.structs)) {
    for (const st of notes.structs) {
      if (!st || typeof st !== 'object' || typeof st.name !== 'string') continue;
      const normName = normalizeStructTypeName(st.name);
      if (!normName) continue;
      const fieldList = (Array.isArray(st.members) && st.members.length > 0)
        ? st.members
        : (Array.isArray(st.fields) ? st.fields : []);
      const offsetMap = new Map();
      for (const f of fieldList) {
        if (!f || typeof f !== 'object') continue;
        addOverlayField(offsetMap, f, null, arm64);
      }
      if (offsetMap.size > 0) {
        structsByName.set(normName, offsetMap);
      }
    }
  }

  return {
    notes,
    namesByAddr,
    commentsByAddr,
    varsByFuncSlot,
    varsUnscoped,
    typesByFuncSlot,
    typesUnscoped,
    structsByName,
  };
}

function callStoreMethod(fn, addrBig, rawAddr, extraArg, hasExtra) {
  if (typeof fn !== 'function') return null;
  const candidates = [];
  if (addrBig !== null) candidates.push(addrBig);
  if (rawAddr !== undefined && rawAddr !== null && rawAddr !== addrBig) {
    candidates.push(rawAddr);
  }
  if (addrBig !== null) {
    const hex = `0x${addrBig.toString(16)}`;
    if (!candidates.includes(hex)) candidates.push(hex);
  }
  for (const arg of candidates) {
    try {
      const res = hasExtra ? fn(arg, extraArg) : fn(arg);
      if (res != null && res !== '') return res;
    } catch {
      // Ignore failing custom note store callbacks
    }
  }
  return null;
}

function lookupName(index, addrBig, rawAddr) {
  if (addrBig !== null && index.namesByAddr.has(addrBig)) {
    return index.namesByAddr.get(addrBig);
  }
  if (typeof index.notes?.nameOf === 'function') {
    const res = callStoreMethod(
      index.notes.nameOf.bind(index.notes),
      addrBig,
      rawAddr,
      undefined,
      false,
    );
    return sanitizeSymbolName(res);
  }
  return null;
}

function lookupComment(index, addrBig, rawAddr) {
  if (addrBig !== null && index.commentsByAddr.has(addrBig)) {
    return index.commentsByAddr.get(addrBig);
  }
  if (typeof index.notes?.comment === 'function') {
    const res = callStoreMethod(
      index.notes.comment.bind(index.notes),
      addrBig,
      rawAddr,
      undefined,
      false,
    );
    return sanitizeCommentText(res);
  }
  return null;
}

function lookupVarName(index, funcAddrBig, rawFuncAddr, slot) {
  if (!slot) return null;
  if (funcAddrBig !== null) {
    const key = `${funcAddrBig.toString(16)}:${slot}`;
    if (index.varsByFuncSlot.has(key)) return index.varsByFuncSlot.get(key);
  }
  if (index.varsUnscoped.has(slot)) return index.varsUnscoped.get(slot);
  if (typeof index.notes?.varName === 'function') {
    const res = callStoreMethod(
      index.notes.varName.bind(index.notes),
      funcAddrBig,
      rawFuncAddr,
      slot,
      true,
    );
    return sanitizeIdentifier(res);
  }
  return null;
}

function lookupType(index, funcAddrBig, rawFuncAddr, slot) {
  if (!slot) return null;
  if (funcAddrBig !== null) {
    const key = `${funcAddrBig.toString(16)}:${slot}`;
    if (index.typesByFuncSlot.has(key)) return index.typesByFuncSlot.get(key);
  }
  if (index.typesUnscoped.has(slot)) return index.typesUnscoped.get(slot);
  if (typeof index.notes?.typeOf === 'function') {
    const res = callStoreMethod(
      index.notes.typeOf.bind(index.notes),
      funcAddrBig,
      rawFuncAddr,
      slot,
      true,
    );
    return sanitizeTypeString(res);
  }
  return null;
}

/* ── String / Comment / Hex-Literal Safe Scanner ────────────────────────── */

export function scanLineCodeState(str, initialInBlockComment = false, preserveQuotes = false, literalMask = null) {
  const mask = new Uint8Array(str.length);
  let codeOnly = '';
  let inBlockComment = initialInBlockComment;
  let inQuote = null;
  let lineCommentStart = -1;

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inBlockComment) {
      if (ch === '*' && str[i + 1] === '/') {
        inBlockComment = false;
        codeOnly += ' ';
        i += 1;
      }
      continue;
    }
    if (inQuote) {
      if (literalMask) literalMask[i] = 1;
      codeOnly += preserveQuotes ? ch : ' ';
      if (ch === '\\' && i + 1 < str.length) {
        if (literalMask) literalMask[i + 1] = 1;
        codeOnly += preserveQuotes ? str[i + 1] : ' ';
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      if (literalMask) literalMask[i] = 1;
      codeOnly += preserveQuotes ? ch : ' ';
      continue;
    }
    if (ch === '/' && str[i + 1] === '/') {
      lineCommentStart = i;
      break;
    }
    if (ch === '/' && str[i + 1] === '*') {
      inBlockComment = true;
      codeOnly += ' ';
      i += 1;
      continue;
    }
    mask[i] = 1;
    codeOnly += ch;
  }

  return { mask, codeOnly, nextInBlockComment: inBlockComment, lineCommentStart };
}

function isMemberAccessPrefix(str, identStart) {
  let j = identStart - 1;
  while (j >= 0 && (str[j] === ' ' || str[j] === '\t')) j -= 1;
  if (j < 0) return false;
  if (str[j] === '.') return true;
  if (str[j] === '>' && j > 0 && str[j - 1] === '-') return true;
  return false;
}

// A stored projection may have been rendered before the user renamed this
// function. Its own definition belongs to this address; other code tokens do
// not. Leave symbol resolution and the exportable source untouched.
const DISPLAY_SIG_HEAD_RE = /^(\s*)(.+?(?:\s+|\s*\*+\s*))([-+]\[[^\]]+\]|[\p{ID_Start}_$~][\p{ID_Continue}$:<>~-]*)\s*\(/u;
export function displayCachedFunctionName(result, addr, notes, knownName = null) {
  if (!result?.pseudocode || addr == null || !notes) return result;
  const alias = notes.nameOf?.(addr) ?? notes.names?.get(String(addr));
  if (typeof alias !== 'string' || !alias || alias.length > 256 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(alias)) return result;
  const rows = result.pseudocode.split('\n');
  const i = findSignatureLineIndex(rows, result.lines, DISPLAY_SIG_HEAD_RE);
  if (i < 0) return result;
  const row = rows[i], sig = matchSignatureLine(row, DISPLAY_SIG_HEAD_RE);
  if (!sig || sig[3] === alias) return result;
  const addrKey = toBigIntSafe(addr);
  const expected = new Set();
  if (addrKey != null) {
    expected.add(sanitizePrimaryName(alias, addrKey));
    expected.add('sub_' + addrKey.toString(16)); expected.add('sub_' + addrKey.toString(16).toUpperCase());
  }
  for (const name of [knownName, result.name]) if (typeof name === 'string') {
    expected.add(name); expected.add(name.replace(/^_+/, ''));
  }
  const meta = result.lines?.[i];
  if (result.lines && (result.lines.length !== rows.length || (meta?.text ?? meta) !== row)) return result;
  if (!expected.has(sig[3]) && meta?.kind !== 'sig') return result;
  let canReplace = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(sig[3]) && !isReservedIdentifier(alias) && /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(alias);
  // A cached DTO can lack call or local binding identities. If a declaration
  // rename could strand a call, shadow a name, or change a function pointer,
  // show the alias on the signature without rewriting executable tokens.
  if (canReplace) {
    let inBlock = false;
    const pos = sig[1].length + sig[2].length;
    for (let n = 0; n < rows.length; n++) {
      const line = n === i ? row.slice(0,pos) + ' ' + row.slice(pos + sig[3].length) : rows[n];
      const state = scanLineCodeState(line, inBlock);
      inBlock = state.nextInBlockComment;
      if ((state.codeOnly.match(/[\p{ID_Start}_$][\p{ID_Continue}$]*/gu) || []).some(t => t === sig[3] || t === alias)) {
        canReplace = false; break;
      }
    }
  }
  const pos = sig[1].length + sig[2].length;
  rows[i] = canReplace ? row.slice(0,pos) + alias + row.slice(pos + sig[3].length)
    : row + ' /* display name: ' + alias.replace(/\*\//g,'* /').replace(/\?\?\//g,'? ? /') + ' */';
  const lines = result.lines?.map((item,n) => n !== i ? item : typeof item === 'string' ? rows[i] : {...item,text:rows[i]});
  return {...result, pseudocode:rows.join('\n'), ...(lines ? {lines} : {})};
}

// REG-DISPLAY-RENAME (decompile-engine-field): feeding ダメージ計算 to the
// ASCII-only ABI used to select a different engine and change memcpy's arguments.
// Keep the underlying names for analysis, then label only code tokens on display.
export function displayAliases(opts, model) {
  const names = opts.notes?.names;
  if (!opts.globalDataDisplay || !(names instanceof Map) || !names.size) return null;
  const aliases = new Map();
  const remaining = new Map(names);
  for (const [key, alias] of names) {
    // REG-ALIAS-CAP: display the full 128-byte saved label over the
    // original declaration, just as for a Unicode display-only name.
    if (typeof alias !== 'string' || (alias.length <= PRIMARY_NAME_BYTES && !/[^\x00-\x7F]/.test(alias))) continue;
    const addr = toBigIntSafe(key);
    if (addr == null) continue;
    if (addr !== toBigIntSafe(opts.addr) && alias.length <= CALL_NAME_BYTES && !/[^\x00-\x7F]/.test(alias)) continue;
    aliases.set(String(addr), alias);
    remaining.delete(key);
  }
  if (!aliases.size) return null;
  const identifiers = new Map();
  const owners = new Map();
  const remember = (id, addr, alias) => {
    if (!id || !/^[a-zA-Z_$][\w$]*$/.test(id) || isCKeyword(id)) return;
    // REG-DISPLAY-RENAME (decompile-engine-field): A, B, A sharing
    // _compute must stay ambiguous even when the first owner repeats.
    if (owners.has(id) && owners.get(id) !== addr) {
      owners.set(id, null);
      identifiers.delete(id);
      return;
    }
    if (alias && /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(alias)) identifiers.set(id, alias);
    if (!owners.has(id)) owners.set(id, addr);
  };
  // Only label the current function and its direct callees. If two targets
  // normalize to the same name there is no address proof for a textual rename.
  const register = (raw, currentName) => {
    const addr = toBigIntSafe(raw);
    if (addr == null) return;
    const alias = aliases.get(String(addr));
    // REG-QUERY-CAP: without originalNameAt, original_name on the
    // current declaration still identifies its full 128-byte display alias.
    const original = alias ? opts.originalNameAt?.(addr)
      ?? (addr === toBigIntSafe(opts.addr) && currentName !== alias ? currentName : null) : currentName;
    const hex = addr.toString(16);
    remember('sub_' + hex.toUpperCase(), addr, alias);
    remember('sub_' + hex, addr, alias);
    if (original) {
      remember(original, addr, alias);
      remember(original.replace(/^_+/, ''), addr, alias);
    }
  };
  register(opts.addr, opts.name ?? model?.name);
  for (const call of model?.calls || []) if (!call.indirect) register(call.target, call.name);
  const notes = Object.create(opts.notes, { names:{ value:remaining, enumerable:true } });
  // Keep decompile.js's resolver precedence. Otherwise an unrelated 計算
  // note can turn the model's _objc_alloc(a1) into sub_11000(a1,a2,a3).
  const resolve = opts.symbolFor ?? model?.symbolFor;
  const symbolFor = resolve && (a => {
    const name = resolve(a);
    return name && aliases.get(String(a)) === name ? opts.originalNameAt?.(a) ?? null : name;
  });
  const current = aliases.get(String(opts.addr));
  const name = current && current === opts.name ? opts.originalNameAt?.(opts.addr) ?? '' : opts.name;
  return {
    options: { ...opts, notes, name, symbolFor },
    project(result) {
      if (!result?.pseudocode || !identifiers.size) return result;
      let inBlock = false;
      const label = line => {
        const text = replaceIdentifiersSafe(line, identifiers, inBlock, { callsOnly: true });
        inBlock = scanLineCodeState(line, inBlock).nextInBlockComment;
        return text;
      };
      const pseudocode = result.pseudocode.split('\n').map(label).join('\n');
      inBlock = false;
      const lines = result.lines?.map(l => {
        if (typeof l === 'string') return label(l);
        if (!l?.text) return l;
        const text = label(l.text);
        return text === l.text ? l : { ...l, text };
      });
      return { ...result, pseudocode, ...(lines ? {lines} : {}) };
    },
  };
}

function replaceIdentifiersSafe(line, renameMap, initialInBlockComment = false, { callsOnly = false, selectors = null } = {}) {
  if (!renameMap || renameMap.size === 0 || !line) return line;
  let out = '';
  let i = 0;
  const len = line.length;

  if (initialInBlockComment) {
    const end = line.indexOf('*/');
    if (end === -1) return line;
    out += line.slice(0, end + 2);
    i = end + 2;
  }

  while (i < len) {
    const ch = line[i];

    // String or char literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (line[j] === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += line.slice(i, j);
      i = j;
      continue;
    }

    // Line comment
    if (ch === '/' && line[i + 1] === '/') {
      out += line.slice(i);
      break;
    }

    // Block comment
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) {
        out += line.slice(i);
        break;
      }
      out += line.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Numeric / hex / binary literal — consume whole token so hex digits are never renamed
    if (ch >= '0' && ch <= '9') {
      let j = i + 1;
      while (j < len && /[0-9A-Za-z_.]/.test(line[j])) j += 1;
      out += line.slice(i, j);
      i = j;
      continue;
    }

    // Identifier token
    if (IDENT_START_RE.test(ch)) {
      let j = i + 1;
      while (j < len && IDENT_CHAR_RE.test(line[j])) j += 1;
      const ident = line.slice(i, j);
      if (renameMap.has(ident) && !selectors?.has(i) && !isMemberAccessPrefix(line, i) &&
          (!callsOnly || /^\s*\(/.test(line.slice(j)))) {
        out += renameMap.get(ident);
      } else {
        out += ident;
      }
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function collectCodeIdentifiers(rawLines, selectorsByLine = null) {
  const idents = new Set();
  let inBlockComment = false;
  for (const [row, line] of rawLines.entries()) {
    const { mask, nextInBlockComment } = scanLineCodeState(line, inBlockComment);
    const selectors = line.includes('[') ? objcSelectorOffsets(line, mask) : null;
    if (selectors?.size) selectorsByLine?.set(row, selectors);
    inBlockComment = nextInBlockComment;
    let i = 0;
    while (i < line.length) {
      if (mask[i] !== 1) {
        i += 1;
        continue;
      }
      const ch = line[i];
      if (ch >= '0' && ch <= '9') {
        while (i < line.length && mask[i] === 1 && /[0-9A-Za-z_.]/.test(line[i])) i += 1;
        continue;
      }
      if (IDENT_START_RE.test(ch)) {
        let j = i + 1;
        while (j < line.length && mask[j] === 1 && IDENT_CHAR_RE.test(line[j])) j += 1;
        const tok = line.slice(i, j);
        if (!isCKeyword(tok) && !selectors?.has(i) && !isMemberAccessPrefix(line, i)) {
          idents.add(tok);
        }
        i = j;
        continue;
      }
      i += 1;
    }
  }
  return idents;
}

/* ── Signature & Declaration Helpers ────────────────────────────────────── */

function findSignatureLineIndex(rawLines, metaLines, head = SIG_HEAD_RE) {
  if (Array.isArray(metaLines) && metaLines.length === rawLines.length) {
    const sigIdx = metaLines.findIndex((l, idx) => l && l.kind === 'sig' && matchSignatureLine(rawLines[idx], head) !== null);
    if (sigIdx >= 0) return sigIdx;
  }
  let inBlockComment = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const { codeOnly, nextInBlockComment } = scanLineCodeState(rawLines[i], inBlockComment);
    inBlockComment = nextInBlockComment;
    const trimmed = codeOnly.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('typedef ')) continue;
    if (trimmed.endsWith(';')) continue;
    if (matchSignatureLine(rawLines[i], head) !== null) return i;
  }
  return -1;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let cur = '';
  let depthParen = 0;
  let depthBracket = 0;
  let depthAngle = 0;
  let inQuote = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inQuote) {
      cur += ch;
      if (ch === '\\' && i + 1 < str.length) cur += str[++i];
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === '<') depthAngle += 1;
    else if (ch === '>') depthAngle = Math.max(0, depthAngle - 1);
    else if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthAngle === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseParamEntry(paramStr) {
  const trimmed = paramStr.trim();
  if (!trimmed || trimmed === 'void' || trimmed === '...') {
    return { raw: trimmed, type: trimmed, name: null };
  }
  const m = /^(.*?)([A-Za-z_$][A-Za-z0-9_$]*)\s*(\[[^\]]*\])?$/.exec(trimmed);
  if (!m) return { raw: trimmed, type: trimmed, name: null };
  const typePart = m[1].trim();
  const namePart = m[2];
  const arrSuffix = m[3] || '';
  if (isCKeyword(namePart)) {
    return { raw: trimmed, type: trimmed, name: null };
  }
  if (!typePart) return { raw: trimmed, type: '', name: namePart };
  return { raw: trimmed, type: typePart, name: namePart, arrSuffix };
}

function formatTypedDecl(typeStr, name, arrSuffix = '') {
  const t = typeStr.trim();
  if (t.endsWith('*')) return `${t}${name}${arrSuffix}`;
  return `${t} ${name}${arrSuffix}`;
}

function rewriteSignatureLine(line, { funcNameOverride, retTypeOverride, paramTypeResolver }) {
  const m = matchSignatureLine(line);
  if (!m) return { line, paramTypes: new Map(), paramNames: [] };
  const [, leadWs, retPrefixRaw, origFnName, paramsRaw, trail] = m;
  let retPrefix = retPrefixRaw.trim();
  if (retTypeOverride) {
    const ccMatches = retPrefix.match(CALLING_CONV_RE) || [];
    const ccSuffix = ccMatches.length > 0 ? ` ${ccMatches.join(' ')}` : '';
    retPrefix = `${retTypeOverride.trim()}${ccSuffix}`;
  }
  const fnName = funcNameOverride || origFnName;

  const paramTypes = new Map();
  const paramNames = [];
  let paramsOut = paramsRaw;
  if (paramsRaw.trim() && paramsRaw.trim() !== 'void') {
    const parsed = splitTopLevelCommas(paramsRaw).map(parseParamEntry);
    const rebuilt = parsed.map((p) => {
      if (!p.name) return p.raw;
      paramNames.push(p.name);
      const overrideType = paramTypeResolver ? paramTypeResolver(p.name, p.type) : null;
      const finalType = overrideType || p.type;
      if (finalType) paramTypes.set(p.name, finalType);
      if (overrideType) {
        return formatTypedDecl(overrideType, p.name, p.arrSuffix || '');
      }
      return p.raw;
    });
    paramsOut = rebuilt.join(', ');
  }

  const sep = retPrefix.endsWith('*') ? '' : ' ';
  return {
    line: `${leadWs}${retPrefix}${sep}${fnName}(${paramsOut})${trail}`,
    paramTypes,
    paramNames,
  };
}

function rewriteLocalDeclarationLine(line, typeResolver, varTypeMap, initialInBlockComment = false) {
  if (initialInBlockComment) return line;
  const { codeOnly, lineCommentStart } = scanLineCodeState(line, initialInBlockComment);
  const trimmedCode = codeOnly.trim();
  if (!trimmedCode || !trimmedCode.endsWith(';')) return line;
  const preLineCmt = lineCommentStart >= 0 ? line.slice(0, lineCommentStart) : line;
  if (preLineCmt.includes('/*') || preLineCmt.includes('*/')) return line;
  if (/^(?:return|goto|if|while|for|switch|else|case|default|break|continue|typedef)\b/.test(trimmedCode)) {
    return line;
  }

  let commentSuffix = lineCommentStart >= 0 ? line.slice(lineCommentStart) : '';
  let codePart = lineCommentStart >= 0 ? line.slice(0, lineCommentStart) : line;
  if (lineCommentStart < 0 && !codePart.trimEnd().endsWith(';')) {
    const semiIdx = codeOnly.lastIndexOf(';');
    if (semiIdx >= 0) {
      commentSuffix = line.slice(semiIdx + 1).trimStart();
      codePart = line.slice(0, semiIdx + 1);
    }
  }
  const leadWs = /^(\s*)/.exec(codePart)?.[1] ?? '';
  const body = codePart.trim();

  // Multi-variable declaration (with or without initializers): `<type> d1 [= init], d2 [= init];`
  const multiRe = /^((?:(?:const|volatile|static|register|unsigned|signed|long|short|struct|union|enum|class)\s+)*[A-Za-z_][A-Za-z0-9_]*)(?:\s+|(?=\*))([*A-Za-z_$].*);$/;
  const mm = multiRe.exec(body);
  if (mm) {
    const baseWordM = mm[1].trim().split(/\s+/)[0];
    const allowedBaseM = !isCKeyword(baseWordM)
      || ['const', 'volatile', 'static', 'register', 'unsigned', 'signed', 'struct', 'union', 'enum', 'class', 'int', 'long', 'short', 'char', 'float', 'double', 'void', 'bool'].includes(baseWordM);
    const items = allowedBaseM ? splitTopLevelCommas(mm[2]) : [];
    if (items.length > 1) {
      const baseType = mm[1].trim();
      const parsedItems = [];
      let anyOverride = false;
      let validMulti = true;
      for (const item of items) {
        const im = /^(\*+)\s*([A-Za-z_$][A-Za-z0-9_$]*)(\s*\[[^\]]*\])?(?:\s*=\s*(.+))?$|^()([A-Za-z_$][A-Za-z0-9_$]*)(\s*\[[^\]]*\])?(?:\s*=\s*(.+))?$/.exec(item.trim());
        if (!im) {
          validMulti = false;
          break;
        }
        const stars = im[1] || '';
        const name = im[2] || im[6];
        const arr = (im[3] || im[7] || '').trim();
        const initExpr = im[4] !== undefined ? im[4] : im[8];
        const existingType = stars ? `${baseType} ${stars}` : baseType;
        const override = typeResolver(name, existingType);
        if (override) {
          varTypeMap.set(name, override);
        } else if (!varTypeMap.has(name)) {
          const initIdent = initExpr ? initExpr.trim() : '';
          const initType = initIdent && VALID_IDENT_RE.test(initIdent) ? varTypeMap.get(initIdent) : null;
          varTypeMap.set(name, initType || existingType);
        }
        if (override) anyOverride = true;
        parsedItems.push({ name, stars, arr, initExpr, override });
      }
      if (validMulti) {
        if (!anyOverride) return line;
        const hasAnyInit = parsedItems.some((it) => it.initExpr !== undefined);
        const segments = [];
        if (hasAnyInit) {
          let remaining = [];
          const flushRemaining = () => {
            if (remaining.length > 0) {
              segments.push(`${baseType} ${remaining.join(', ')};`);
              remaining = [];
            }
          };
          for (const it of parsedItems) {
            const initPart = it.initExpr !== undefined ? ` = ${it.initExpr}` : '';
            if (it.override) {
              flushRemaining();
              segments.push(`${formatTypedDecl(it.override, it.name, it.arr)}${initPart};`);
            } else {
              remaining.push(`${it.stars}${it.name}${it.arr}${initPart}`);
            }
          }
          flushRemaining();
        } else {
          const remaining = [];
          for (const it of parsedItems) {
            if (it.override) {
              segments.push(`${formatTypedDecl(it.override, it.name, it.arr)};`);
            } else {
              remaining.push(`${it.stars}${it.name}${it.arr}`);
            }
          }
          if (remaining.length > 0) {
            segments.push(`${baseType} ${remaining.join(', ')};`);
          }
        }
        const trailingSpace = commentSuffix ? ' ' : '';
        return `${leadWs}${segments.join(' ')}${trailingSpace}${commentSuffix}`;
      }
    }
  }

  // Single declaration with optional initializer: `<type> [*]<name>[arr] [= <init>];`
  const singleRe = /^((?:(?:const|volatile|static|register|unsigned|signed|long|short|struct|union|enum|class)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s*\*+)?)(?:\s+(\*?)|(\*+))([A-Za-z_$][A-Za-z0-9_$]*)(\s*\[[^\]]*\])?(?:\s*=\s*(.+))?;$/;
  const sm = splitTopLevelCommas(body).length === 1 ? singleRe.exec(body) : null;
  if (sm) {
    const [, baseType, ptrStarsSpaced = '', ptrStarsTight = '', varName, arrSuffix = '', initExpr] = sm;
    const ptrStars = ptrStarsSpaced || ptrStarsTight;
    const baseWord = baseType.trim().split(/\s+/)[0];
    if (
      isCKeyword(baseWord)
      && !['const', 'volatile', 'static', 'register', 'unsigned', 'signed', 'struct', 'union', 'enum', 'class', 'int', 'long', 'short', 'char', 'float', 'double', 'void', 'bool'].includes(baseWord)
    ) {
      return line;
    }
    const existingType = ptrStars ? `${baseType.trim()} ${ptrStars}` : baseType.trim();
    const override = typeResolver(varName, existingType);
    if (override) {
      varTypeMap.set(varName, override);
    } else if (!varTypeMap.has(varName)) {
      const initIdent = initExpr ? initExpr.trim() : '';
      const initType = initIdent && VALID_IDENT_RE.test(initIdent) ? varTypeMap.get(initIdent) : null;
      varTypeMap.set(varName, initType || existingType);
    }
    if (!override) return line;
    const decl = formatTypedDecl(override, varName, arrSuffix.trim());
    const initPart = initExpr !== undefined ? ` = ${initExpr}` : '';
    const trailingSpace = commentSuffix ? ' ' : '';
    return `${leadWs}${decl}${initPart};${trailingSpace}${commentSuffix}`;
  }

  return line;
}

/* ── C++ Evidence Extraction ────────────────────────────────────────────── */

// PR #10186: a manual overlay can receive the same layout as native
// binding, including Map entries and multiple size/offset aliases.
function addOverlayField(fields, field, key, arm64) {
  const name = sanitizeIdentifier(field.name ?? field.fieldName ?? field.label);
  const offset = arm64 ? arm64FieldOffset(field, key)
    : toBigIntSafe(field.offset ?? field.off ?? field.offsetBytes ?? field.byteOffset ?? key);
  if (offset == null || !name) return;
  const typed = arm64 || field.type != null || field.bytes != null || field.size != null || field.sizeBytes != null;
  fields.set(BigInt(offset), { name, typed, type: sanitizeTypeString(field.type), size: arm64FieldSize(field) });
}

function extractCxxOverlayInfo(cxxEvidence, arm64) {
  if (!cxxEvidence || typeof cxxEvidence !== 'object') {
    return { active: false, className: null, receiverRegs: [], memberFields: new Map() };
  }
  const rec = cxxEvidence.receiver;
  const className = sanitizeCxxSymbolName(
    cxxEvidence.className
    ?? rec?.className
    ?? rec?.typeName
    ?? null,
  );
  const ABI_RECEIVER_TO_PARAM = {
    x0: 'a1', rdi: 'a1', rcx: 'a1',
    x1: 'a2', rsi: 'a2', rdx: 'a2',
    x2: 'a3', r8: 'a3',
    x3: 'a4', r9: 'a4',
    x20: 'swift_self',
  };
  const regFromRec = typeof rec === 'string'
    ? rec
    : (rec?.abiBinding?.register ?? rec?.register ?? rec?.reg ?? cxxEvidence.receiverReg ?? null);
  const active = Boolean(className || rec || regFromRec);

  const memberFields = new Map();
  const rawMembers = hasEntries(cxxEvidence.members) ? cxxEvidence.members : cxxEvidence.fields;
  if (Array.isArray(rawMembers)) {
    for (const member of rawMembers) {
      if (member && typeof member === 'object') addOverlayField(memberFields, member, null, arm64);
    }
  } else {
    for (const [key, member] of iterateKeyValue(rawMembers)) {
      const field = member && typeof member === 'object' ? member : { name: member };
      addOverlayField(memberFields, field, key, arm64);
    }
  }

  const receiverRegs = [];
  const hasExplicitReg = typeof regFromRec === 'string' && regFromRec.trim().length > 0;
  if (hasExplicitReg && VALID_IDENT_RE.test(regFromRec.trim())) {
    const trimmed = regFromRec.trim();
    receiverRegs.push(trimmed);
    // #10194 (wasm-user-overlay.test.mjs): x4..x7 are a5..a8 in
    // native output too, even when a Map forces manual overlay.
    const reg = trimmed.toLowerCase();
    const mapped = arm64 && /^x[0-7]$/.test(reg)
      ? `a${Number(reg[1]) + 1}` : ABI_RECEIVER_TO_PARAM[reg];
    if (mapped && !receiverRegs.includes(mapped)) receiverRegs.push(mapped);
  } else if (!hasExplicitReg && (active || memberFields.size > 0)) {
    receiverRegs.push('a1', 'x0');
  }

  return {
    active: active || memberFields.size > 0,
    className,
    receiverRegs,
    memberFields,
  };
}

/* ── Struct Field Dereference Rewriting ─────────────────────────────────── */

const INNER_CAST_RE_SRC = '(?:\\(\\s*(?:(?:const|volatile|restrict)\\s+)*(?:uintptr_t|intptr_t|uint64_t|uint64|int64_t|size_t|unsigned\\s+char\\s*\\*|char\\s*\\*|uint8_t\\s*\\*|int8_t\\s*\\*|void\\s*\\*|BYTE\\s*\\*)\\s*\\)\\s*)';
// PR #10186 (wasm-user-overlay.test.mjs): match a complete base operand.
// Independent optional parentheses let *(int32_t *)((a1) + i) match a
// zero-offset field at the inner ')' and leave a dangling "+ i)".
const DEREF_BASE_RE_SRC = '(?:\\(\\s*(?<grouped>[A-Za-z_$][A-Za-z0-9_$]*)\\s*\\)|(?<plain>[A-Za-z_$][A-Za-z0-9_$]*))';
const DEREF_OFFSET_RE = new RegExp(`\\*\\s*\\(\\s*[^()]+?\\*+\\s*\\)\\s*${INNER_CAST_RE_SRC}*\\(\\s*(?<cast>${INNER_CAST_RE_SRC}*)${DEREF_BASE_RE_SRC}\\s*\\+\\s*(?<offset>0x[0-9a-fA-F]+|\\d+)[uUlL]*\\s*\\)`, 'g');
const DEREF_ZERO_RE = new RegExp(`\\*\\s*\\(\\s*[^()]+?\\*+\\s*\\)\\s*${INNER_CAST_RE_SRC}*(?:\\(\\s*${INNER_CAST_RE_SRC}*${DEREF_BASE_RE_SRC}\\s*\\)|(?<bare>[A-Za-z_$][A-Za-z0-9_$]*)\\b(?!\\s*(?:[+\\-*/%&|^\\[(.]|->)))`, 'g');

// #10200 (wasm-user-overlay.test.mjs): normalizing Player ** to Player
// loses the extra dereference. Check depth before either layout lookup.
function singlePointeeName(type) {
  return /^[^*]+\*[^*]*$/.test(type) ? normalizeStructTypeName(type) : null;
}

function resolveStructField(varName, offsetBig, varTypeMap, structsByName, cxxReceiverVars, cxxMemberFields, arm64) {
  if (offsetBig === null) return null;
  if (cxxReceiverVars && cxxReceiverVars.has(varName) && cxxMemberFields.has(offsetBig)) {
    return cxxMemberFields.get(offsetBig);
  }
  const varType = varTypeMap.get(varName);
  if (varType) {
    const structName = arm64 ? singlePointeeName(varType) : normalizeStructTypeName(varType);
    if (structName && structsByName.has(structName)) {
      const fieldEntry = structsByName.get(structName).get(offsetBig);
      if (fieldEntry) return fieldEntry;
    }
  }
  return null;
}

const BYTE_STRIDE_PTR_TYPE_RE = /^(?:(?:const|volatile|restrict)\s+)*(?:(?:unsigned|signed)\s+char|char|uint8_t|int8_t|uint8|int8|void|BYTE|byte)\s*\*\s*(?:(?:const|volatile|restrict)\s*)*$/i;

function collectOriginalNonBytePtrVars(rawLines, sigIdx, varRenameMap) {
  const out = new Set();
  const record = (typeStr, name) => {
    if (!typeStr || !name) return;
    if (!typeStr.includes('*')) return;
    if (BYTE_STRIDE_PTR_TYPE_RE.test(typeStr.trim())) return;
    out.add(name);
    const renamed = varRenameMap?.get(name);
    if (renamed) out.add(renamed);
  };
  if (sigIdx >= 0 && rawLines[sigIdx]) {
    const sm = matchSignatureLine(rawLines[sigIdx]);
    if (sm && sm[4]) {
      for (const param of splitTopLevelCommas(sm[4])) {
        const parsed = parseParamEntry(param);
        if (parsed.name && parsed.type) record(parsed.type, parsed.name);
      }
    }
  }
  const DECL_START_KWS = new Set(['const', 'volatile', 'static', 'register', 'restrict', 'unsigned', 'signed', 'struct', 'union', 'enum', 'class', 'int', 'long', 'short', 'char', 'float', 'double', 'void', 'bool', '_Bool']);
  const localPtrDeclRe = /^\s*([A-Za-z_][A-Za-z0-9_\s*]*?\*)\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:=|;|,)/;
  for (let i = Math.max(0, sigIdx + 1); i < rawLines.length; i += 1) {
    const m = localPtrDeclRe.exec(rawLines[i]);
    if (m) {
      const firstWord = m[1].trim().split(/[\s*]+/)[0];
      if (isCKeyword(firstWord) && !DECL_START_KWS.has(firstWord)) continue;
      record(m[1], m[2]);
    }
  }
  return out;
}

// PR #10186, wasm-user-overlay.test.mjs. A uint64_t field at +16
// cannot replace a uint32_t load or store at that same address. Only
// accept an exact scalar cast, including its signedness, in manual text.
function matchesFieldAccess(field, access) {
  if (!field.typed) return true; // Legacy untyped overlays without an ARM64 target.
  const cast = /^\*\s*\(\s*(u?int(8|16|32|64)_t|float|double)\s*\*\s*\)/.exec(access);
  if (!cast || cast[1] !== field.type) return false;
  const bytes = field.type === 'float' ? 4 : field.type === 'double' ? 8
    : Number(cast[2]) / 8;
  return field.size === 0 || field.size === bytes;
}

function rewriteStructDerefsInLine(
  line,
  varTypeMap,
  structsByName,
  cxxReceiverVar,
  cxxMemberFields,
  initialInBlockComment = false,
  origNonBytePtrVars = null,
  arm64 = false,
) {
  if (!structsByName.size && !cxxMemberFields.size) return line;
  if (!line.includes('*')) return line;

  let cur = line;
  const applyPattern = (regex, hasOffset) => {
    const { mask } = scanLineCodeState(cur, initialInBlockComment);
    regex.lastIndex = 0;
    let out = '';
    let last = 0;
    let m;
    while ((m = regex.exec(cur)) !== null) {
      if (mask[m.index] !== 1) continue;
      const { grouped, plain, bare, cast, offset } = m.groups;
      const varName = grouped || plain || bare;
      const offsetBig = hasOffset ? toBigIntSafe(offset) : 0n;
      if (hasOffset && !cast && origNonBytePtrVars && origNonBytePtrVars.has(varName)) {
        continue;
      }
      const field = resolveStructField(
        varName,
        offsetBig,
        varTypeMap,
        structsByName,
        cxxReceiverVar,
        cxxMemberFields,
        arm64,
      );
      if (!field || !matchesFieldAccess(field, m[0])) continue;
      out += cur.slice(last, m.index) + `${varName}->${field.name}`;
      last = m.index + m[0].length;
    }
    if (last > 0) {
      cur = out + cur.slice(last);
    }
  };

  applyPattern(DEREF_OFFSET_RE, true);
  applyPattern(DEREF_ZERO_RE, false);
  return cur;
}

function operandNeighbors(at, i) {
  let left = i - 1;
  let right = i + 1;
  // Only peel grouping parentheses. In helper(this) + i it is the
  // result of the call that participates in the arithmetic.
  while (at(left) === '(' && at(right) === ')') {
    const owner = at(left - 1);
    // #10186: else (a1) += 8 and do (a1)++ group the lvalue. Treating
    // these keywords as calls hides the write (wasm-user-overlay.test.mjs).
    if (owner && VALID_IDENT_RE.test(owner) && !['return', 'else', 'do'].includes(owner)) break;
    left--;
    right++;
  }
  return { before: at(left), after: at(right), prior: at(left - 1) };
}

// PR #10186 (wasm-user-overlay.test.mjs): a1 += 8 or a1++ must update
// the original integer lvalue. A cast would lose assignability, and after
// a write even a previously proven member offset has a different base.
function collectReceiverBindings(rawLines) {
  const written = new Set();
  const locals = new Map();
  let inComment = false;
  const tokens = [];
  for (const line of rawLines) {
    const scan = scanLineCodeState(line, inComment);
    inComment = scan.nextInBlockComment;
    if (/\bx(?:[0-7]|2[0-2])\b/.test(scan.codeOnly)) {
      // #10200: retain the declared register type even if the initializer
      // names the receiver. A subsequent assignment can change the value.
      rewriteLocalDeclarationLine(scan.codeOnly, (_, type) => type, locals);
    }
    for (const match of scan.codeOnly.matchAll(/[A-Za-z0-9_$]+|->|\+\+|--|<<=|>>=|[-+*/%&^|=!<>]=|\S/g)) {
      tokens.push(match[0]);
    }
  }
  const at = i => tokens[i];
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i];
    if (!VALID_IDENT_RE.test(name)) continue;
    const { before, after, prior } = operandNeighbors(at, i);
    if (before === '.' || before === '->' || after === '.' || after === '->' || after === '[') continue;
    if (before === '++' || before === '--' || after === '++' || after === '--') written.add(name);
    // *a1 and *(int32_t *)(a1) write through the receiver.
    if (before === '*' || (before === ')' && prior === '*')) continue;
    if (/^(?:[-+*/%&^|]|<<|>>)?=$/.test(after)) written.add(name);
  }
  return { written, locals };
}

// #10186, wasm-user-overlay.test.mjs: once int64_t a1 becomes Widget *this,
// a1 + 24, a1 + i and a1 - 8 still count bytes. Restore the original operand
// type on remaining arithmetic after handling proven constant-offset fields.
function preserveAddressArithmetic(line, addressTypes, inBlockComment) {
  if (!addressTypes.size || !/[+-]/.test(line)) return line;
  const { mask } = scanLineCodeState(line, inBlockComment);
  const tokens = Array.from(line.matchAll(/[A-Za-z0-9_$]+|->|\+\+|--|\+=|-=|\S/g))
    .filter(token => mask[token.index]);
  const at = i => tokens[i]?.[0];
  let out = '';
  let last = 0;
  for (const [i, token] of tokens.entries()) {
    const original = addressTypes.get(token[0]);
    if (!original) continue;
    const { before, after } = operandNeighbors(at, i);
    // A cast such as (uint8_t *)this already determines the stride.
    if (before === ')' || before === '.' || before === '->' ||
        after === '.' || after === '->' || after === '[' || after === '(') continue;
    if (after !== '+' && after !== '-' && before !== '+' && before !== '-') continue;
    out += line.slice(last, token.index) + `(${original})`;
    last = token.index;
  }
  return out + line.slice(last);
}

/* ── ObjC Bracket -> objc_msgSend C Syntax Rewriting ────────────────────── */

function findMatchingBracket(str, openIdx) {
  let depth = 0;
  let inQuote = null;
  for (let i = openIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < str.length) i += 1;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '/' && str[i + 1] === '/') break;
    if (ch === '/' && str[i + 1] === '*') {
      const end = str.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const CAST_TYPE_INNER_RE = /^(?:(?:const|volatile|restrict|struct|union|enum|unsigned|signed|long|short|__strong|__weak|__autoreleasing|__unsafe_unretained)\s+)*[A-Za-z_$][A-Za-z0-9_$:]*(?:\s+(?:const|volatile|restrict|unsigned|signed|long|short|int|char|double))*(?:\s*\*+\s*(?:const|volatile|restrict)?)*$/;

const KNOWN_CAST_TYPE_NAMES = new Set([
  'void', 'bool', '_Bool', 'BOOL', 'Boolean',
  'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned',
  'id', 'SEL', 'Class', 'IMP', 'instancetype', 'Protocol',
  'int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t',
  'int64_t', 'uint64_t', '__int64', '__int128',
  'size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t', 'off_t', 'time_t',
  '_BYTE', '_WORD', '_DWORD', '_QWORD', '_OWORD',
  'NSInteger', 'NSUInteger', 'CGFloat', 'CFIndex', 'CFTypeRef', 'OSStatus', 'va_list',
]);

// Consult only explicit prelude typedefs. If there is none, the ordinary
// body needs no extra per-line matching or declaration scans.
function makeCastAliasTracker(sigIdx, varTypeMap) {
  const castAliases = new Set();
  const extraValues = new Map();
  const pendingDecl = [];
  function observe(i, line, initialScan, startInBlockComment) {
    if (line.includes('#') && /^\s*#\s*(?:if|ifdef|ifndef|define|undef)\b/.test(initialScan.codeOnly)) return false;
    if (i < sigIdx) {
      const alias = /^\s*typedef\s+(\S.*?(?:\s|\*))([A-Za-z_$][A-Za-z0-9_$]*)\s*;\s*$/.exec(initialScan.codeOnly);
      if (alias && CAST_TYPE_INNER_RE.test(alias[1].trim()) && !isCKeyword(alias[2])) castAliases.add(alias[2]);
      return true;
    }
    if (!castAliases.size) return false;
    const isSigLine = i === sigIdx;
    if (!isSigLine && !startInBlockComment && !line.includes('*')) return true;
    if (initialScan.nextInBlockComment && !initialScan.codeOnly.trimEnd().endsWith(';')) {
      // Don't concatenate or rescan a declaration for each comment line.
      if (initialScan.codeOnly.trim()) pendingDecl.push(initialScan.codeOnly);
    } else {
      // Match declaration names, never bare uses (members, labels, goto).
      // The normal type map deliberately skips declarations with comments.
      const code = pendingDecl.length ? pendingDecl.join(' ') + initialScan.codeOnly : initialScan.codeOnly;
      pendingDecl.length = 0;
      if (!isSigLine && (startInBlockComment || line.includes('/*'))) {
        rewriteLocalDeclarationLine(code, () => null, extraValues);
      }
      if (isSigLine || code.includes('*')) {
        const parts = isSigLine ? splitTopLevelCommas(matchSignatureLine(code)?.[4] || '') : [code];
        for (const part of parts) {
          const name = isSigLine && parseParamEntry(part).name;
          if (name) extraValues.set(name, true);
          const ptr = /^([^(]+)\(\s*\*+\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*[\[(]/.exec(part);
          if (ptr && CAST_TYPE_INNER_RE.test(ptr[1].trim())) extraValues.set(ptr[2], true);
        }
      }
    }
    return true;
  }
  const has = (name) => castAliases.has(name) && !varTypeMap.has(name) && !extraValues.has(name);
  return { observe, has };
}

function isCastTypeInner(inner, declaredCast) {
  if (!CAST_TYPE_INNER_RE.test(inner)) return false;
  if (/^[A-Za-z_$][A-Za-z0-9_$:]*$/.test(inner)) {
    return KNOWN_CAST_TYPE_NAMES.has(inner) || /(?:_t|Ref)$/.test(inner) || inner.includes('::') || declaredCast?.(inner);
  }
  return true;
}

function isSubscriptPrefix(str, bracketIdx, mask = null, declaredCast = null) {
  let j = bracketIdx - 1;
  while (j >= 0 && (str[j] === ' ' || str[j] === '\t')) j -= 1;
  if (j < 0) return false;
  const prev = str[j];
  if (prev === ']') return true;
  if (prev === ')') {
    // Distinguish C type casts like `(NSString *)[a1 description]` or control heads
    // like `if (cond) [a1 foo]` from array subscripts like `foo()[0]` or `(p + 1)[0]`.
    const codeMask = mask || scanLineCodeState(str, false).mask;
    let depth = 0;
    let openIdx = -1;
    for (let k = j; k >= 0; k -= 1) {
      if (codeMask[k] !== 1) continue;
      if (str[k] === ')') depth += 1;
      else if (str[k] === '(') {
        depth -= 1;
        if (depth === 0) { openIdx = k; break; }
      }
    }
    if (openIdx >= 0) {
      let before = openIdx - 1;
      while (before >= 0 && (str[before] === ' ' || str[before] === '\t')) before -= 1;
      if (before >= 0 && IDENT_CHAR_RE.test(str[before])) {
        let ws = before;
        while (ws >= 0 && IDENT_CHAR_RE.test(str[ws])) ws -= 1;
        const word = str.slice(ws + 1, before + 1);
        if (word === 'if' || word === 'while' || word === 'for' || word === 'switch') {
          return false;
        }
        if (word === 'return' || word === 'else' || word === 'case') {
          const inner = str.slice(openIdx + 1, j).trim();
          return !isCastTypeInner(inner, declaredCast);
        }
        return true;
      }
      if (before < 0 || (str[before] !== ')' && str[before] !== ']')) {
        const inner = str.slice(openIdx + 1, j).trim();
        if (isCastTypeInner(inner, declaredCast)) return false;
      }
    }
    return true;
  }
  if (IDENT_CHAR_RE.test(prev)) {
    let k = j;
    while (k >= 0 && IDENT_CHAR_RE.test(str[k])) k -= 1;
    const word = str.slice(k + 1, j + 1);
    if (word === 'return' || word === 'else' || word === 'case' || word === 'typeof') {
      return false;
    }
    return true;
  }
  return false;
}

// #10212 (wasm-user-overlay): [self/*gap*/ self /*end*/] has two
// different bindings. Keep offsets in the original bracket contents.
function skipObjcTrivia(s, i) {
  while (i < s.length) {
    if (/\s/.test(s[i])) { i += 1; continue; }
    if (!s.startsWith('/*', i)) break;
    const end = s.indexOf('*/', i + 2);
    if (end < 0) return -1;
    i = end + 2;
  }
  return i;
}

function splitObjcReceiverAndMessage(s) {
  let i = skipObjcTrivia(s, 0);
  const len = s.length;
  if (i < 0 || i === len) return null;
  function splitAt(end) {
    const receiver = s.slice(0, end).trim();
    const start = skipObjcTrivia(s, end);
    if (start < 0 || start === len || !receiver || receiver === '=' || receiver === '&' || receiver.endsWith(',')) return null;
    return { receiver, start, rest: s.slice(start).trimEnd() };
  }
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let inQuote = null;

  while (i < len) {
    const ch = s[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < len) i += 2;
      else {
        if (ch === inQuote) inQuote = null;
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      i += 1;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) return splitAt(i);
      const endCmt = s.indexOf('*/', i + 2);
      if (endCmt < 0) return null;
      i = endCmt + 2;
      continue;
    }
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === '{') depthBrace += 1;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      // C++ lambda capture lists use top-level commas (`[x, y]`, `[=, &x]`)
      if (ch === ',') return null;
      if (ch === ' ' || ch === '\t') return splitAt(i);
    }
    i += 1;
  }
  return null;
}

function parseObjcSelectorAndArgs(s) {
  if (!s) return null;

  // Zero-argument selector: `[recv sel]`
  const unary = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s);
  if (unary && skipObjcTrivia(s, unary[0].length) === s.length) {
    return { selector: unary[0], args: [] };
  }

  // Keyword selector: `sel1:arg1 sel2:arg2`
  const kwPositions = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let ternaryDepth = 0;
  let inQuote = null;

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < s.length) i += 1;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const endCmt = s.indexOf('*/', i + 2);
      if (endCmt < 0) return null;
      i = endCmt + 1;
      continue;
    }
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === '{') depthBrace += 1;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      if (ch === '?') {
        ternaryDepth += 1;
      } else if (ch === ':') {
        if (ternaryDepth > 0) {
          ternaryDepth -= 1;
          continue;
        }
        // Ignore C++ scope resolution `::`
        if (s[i + 1] === ':' || (i > 0 && s[i - 1] === ':')) continue;
        let j = i - 1;
        while (j >= 0 && /[A-Za-z0-9_]/.test(s[j])) j -= 1;
        const kwStart = j + 1;
        const kw = s.slice(kwStart, i);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(kw)) continue;
        const prevCh = kwStart > 0 ? s[kwStart - 1] : '';
        if (kwStart === 0 || prevCh === ' ' || prevCh === '\t' || (prevCh === '/' && kwStart >= 2 && s[kwStart - 2] === '*')) {
          kwPositions.push({ kw, start: kwStart, colonIdx: i });
        }
      }
    }
  }

  if (kwPositions.length === 0 || kwPositions[0].start !== 0) {
    return null;
  }

  const args = [];
  for (let idx = 0; idx < kwPositions.length; idx += 1) {
    const argStart = kwPositions[idx].colonIdx + 1;
    const argEnd = idx + 1 < kwPositions.length ? kwPositions[idx + 1].start : s.length;
    const arg = s.slice(argStart, argEnd).trim();
    if (!arg) return null;
    args.push(arg);
  }

  const selector = kwPositions.map((k) => `${k.kw}:`).join('');
  return { selector, args, kwPositions };
}

// #10212 (wasm-user-overlay, decompile-engine-field): in [self self:_cmd]
// only the receiver and argument denote variables. Record exact offsets on
// the original line, before any substitutions change token lengths.
export function objcSelectorOffsets(line, mask) {
  const opens = [];
  const offsets = new Set();
  for (let i = 0; i < line.length; ++i) {
    if (!mask[i]) continue;
    if (line[i] === '[') opens.push(i);
    if (line[i] !== ']' || !opens.length) continue;
    const open = opens.pop();
    if (opens.length >= MAX_OBJC_DEPTH || isSubscriptPrefix(line, open, mask)) continue;
    const split = splitObjcReceiverAndMessage(line.slice(open + 1, i));
    if (!split) continue;
    const parsed = parseObjcSelectorAndArgs(split.rest);
    if (!parsed) continue;
    const start = open + 1 + split.start;
    if (!parsed.kwPositions) offsets.add(start);
    else for (const {start: pos} of parsed.kwPositions) offsets.add(start + pos);
  }
  return offsets;
}

function rewriteObjcToCInLine(line, depth = 0, initialInBlockComment = false, declaredCast = null) {
  if (depth >= MAX_OBJC_DEPTH || !line.includes('[')) return line;
  const { mask } = scanLineCodeState(line, initialInBlockComment);
  let out = '';
  let last = 0;

  for (let i = 0; i < line.length; i += 1) {
    if (line[i] !== '[' || mask[i] !== 1) continue;
    if (isSubscriptPrefix(line, i, mask, declaredCast)) continue;
    const closeIdx = findMatchingBracket(line, i);
    if (closeIdx === -1) continue;
    const afterBracket = line.slice(closeIdx + 1).trimStart();
    if (afterBracket.startsWith('{') || (afterBracket.startsWith('(') && /^\([^)]*\)\s*(?:->|\{|mutable\b|noexcept\b|constexpr\b)/.test(afterBracket))) continue;
    const inner = line.slice(i + 1, closeIdx);
    const split = splitObjcReceiverAndMessage(inner);
    if (!split) continue;
    const parsed = parseObjcSelectorAndArgs(split.rest);
    if (!parsed) continue;

    const rwReceiver = rewriteObjcToCInLine(split.receiver, depth + 1, false, declaredCast);
    const rwArgs = parsed.args.map((a) => rewriteObjcToCInLine(a, depth + 1, false, declaredCast));
    const callArgs = [rwReceiver, `"${parsed.selector}"`, ...rwArgs].join(', ');
    out += line.slice(last, i) + `objc_msgSend(${callArgs})`;
    last = closeIdx + 1;
    i = closeIdx;
  }

  return last > 0 ? out + line.slice(last) : line;
}

/* ── Inline Comment & Beginner Mode Helpers ─────────────────────────────── */

function appendInlineCommentSafe(line, commentText, initialInBlockComment = false) {
  const clean = sanitizeCommentText(commentText);
  if (!clean) return line;
  const { nextInBlockComment, lineCommentStart } = scanLineCodeState(line, initialInBlockComment);
  if (nextInBlockComment || line.trimEnd().endsWith('\\')) return line;
  if (lineCommentStart >= 0) {
    const existing = line.slice(lineCommentStart);
    if (existing.includes(clean)) return line;
    return `${line} | ${clean}`;
  }
  return `${line} // ${clean}`;
}

function detectBeginnerCategory(trimmedCode, isEntryLine) {
  if (isEntryLine) {
    return { key: 'entry', text: '関数の開始: ここから処理が始まります' };
  }
  if (/^(?:while|for)\s*\(/.test(trimmedCode) || /^do\s*\{?$/.test(trimmedCode)) {
    return { key: 'loop', text: 'ループ: 条件を満たすあいだ処理を繰り返します' };
  }
  if (/^return\b/.test(trimmedCode)) {
    return { key: 'return', text: '呼び出し元へ結果を返して関数を終了します' };
  }
  if (
    /\*\s*\([^)]*\*[^)]*\)/.test(trimmedCode)
    || /->/.test(trimmedCode)
    || /(?:^|[=(,!&|?:+\-]\s*)\*[A-Za-z_$][A-Za-z0-9_$]*/.test(trimmedCode)
  ) {
    return { key: 'deref', text: 'メモリの参照: ポインタ経由で値を読み書きします' };
  }
  return null;
}

/* ── Address Mapping Helpers ────────────────────────────────────────────── */

// Rebuild per render: callers can edit a sourceMap in place. A range only
// needs two events, not an array of copies for every row it covers.
function createSourceCursor(sourceMap, sigIdx, rowCount) {
  if (!sourceMap?.length) return null;
  const sigEntry = sigIdx > 0
    ? sourceMap.find(e => e?.kind === 'sig' && typeof e.outputStartLine === 'number')
    : null;
  const offset = sigEntry ? sigEntry.outputStartLine - sigIdx : 1;
  const events = new Map();
  const at = (row) => {
    if (!events.has(row)) events.set(row, { start: [], stop: [] });
    return events.get(row);
  };
  sourceMap.forEach((entry, order) => {
    const addresses = entry?.source?.addresses;
    if (!Array.isArray(addresses) || !addresses.length) return;
    const start = entry.outputStartLine;
    if (typeof start !== 'number') return;
    const first = Math.max(0, sigIdx, Math.ceil(start - offset));
    const after = Math.min(rowCount, Math.floor((entry.outputEndLine ?? start) - offset) + 1);
    if (!(first < after)) return;
    const span = { order, addresses };
    at(first).start.push(span);
    if (after < rowCount) at(after).stop.push(span);
  });

  // The overlay visits every body row once, in display order. Keep original
  // source-map order when a short entry and a wide range overlap.
  const active = new Set();
  let current = [];
  return (row) => {
    const event = events.get(row);
    if (event) {
      for (const span of event.stop) active.delete(span);
      for (const span of event.start) active.add(span);
      current = [...active].sort((a, b) => a.order - b.order);
    }
    return current;
  };
}

function extractLineAddresses(lineIdx, metaLines, sourceCursor, sigIdx) {
  const out = [];
  const seen = new Set();
  const pushAddr = (raw) => {
    const big = toBigIntSafe(raw);
    if (big !== null && !seen.has(big)) {
      seen.add(big);
      out.push({ big, raw });
    }
  };

  const isPrelude = sigIdx > 0 && lineIdx < sigIdx;
  if (isPrelude) return out;

  if (Array.isArray(metaLines) && metaLines[lineIdx]) {
    const meta = metaLines[lineIdx];
    pushAddr(meta.addr);
    pushAddr(meta.address);
    if (Array.isArray(meta.source?.addresses)) {
      for (const a of meta.source.addresses) pushAddr(a);
    }
  }

  if (sourceCursor) {
    for (const span of sourceCursor(lineIdx)) {
      for (const a of span.addresses) pushAddr(a);
    }
  }

  return out;
}

function resolveFunctionAddress(opts, metaLines, sourceMap, sigIdx) {
  if (opts?.addr != null) {
    const big = toBigIntSafe(opts.addr);
    if (big !== null) return { big, raw: opts.addr };
  }
  if (Array.isArray(metaLines)) {
    if (sigIdx >= 0 && metaLines[sigIdx]) {
      const a = metaLines[sigIdx].addr ?? metaLines[sigIdx].address ?? metaLines[sigIdx].source?.addresses?.[0];
      const big = toBigIntSafe(a);
      if (big !== null) return { big, raw: a };
    }
    for (const meta of metaLines) {
      if (!meta) continue;
      const a = meta.addr ?? meta.address ?? meta.source?.addresses?.[0];
      const big = toBigIntSafe(a);
      if (big !== null) return { big, raw: a };
    }
  }
  if (Array.isArray(sourceMap)) {
    for (const entry of sourceMap) {
      const a = entry?.source?.addresses?.[0];
      const big = toBigIntSafe(a);
      if (big !== null) return { big, raw: a };
    }
  }
  return { big: null, raw: opts?.addr ?? null };
}

/* ── Main Entry Point ───────────────────────────────────────────────────── */

// #10212 (decompile-engine-field, wasm-user-overlay): ADD X0,X0,X2
// with a1 -> a3 must still read two different parameters. Allocate in
// signature order like the native ABI, then handle renamed locals. Reserve
// untouched identifiers and requested spellings before generating suffixes.
function resolveObjcRenames(renames, params, hidden, identifiers) {
  const requested = new Set(renames.values());
  const used = new Set(identifiers);
  for (const name of params) used.delete(name);
  for (const name of renames.keys()) used.delete(name);
  const nextSuffix = new Map();
  for (const name of new Set([...params, ...renames.keys()])) {
    const binding = hidden.get(name);
    // An explicit a3 -> self owns the alias. Fall back to a1 unless
    // another rename has already claimed that physical spelling.
    const displaced = binding?.alias === name && !renames.has(name) && requested.has(name);
    const base = displaced ? binding.physical : renames.get(name) ?? name;
    let candidate = base;
    if (used.has(base) || (displaced && requested.has(base))) {
      // #10212: [a3 a3_1:a3_1] separates the selector from its argument
      // by syntax. Only variable bindings compete for the suffix.
      let suffix = nextSuffix.get(base) ?? 1;
      do {
        candidate = base + '_' + suffix++;
      } while (used.has(candidate) || requested.has(candidate) || identifiers.has(candidate));
      nextSuffix.set(base, suffix);
    }
    used.add(candidate);
    if (candidate !== name) renames.set(name, candidate);
    else renames.delete(name);
  }
}

/**
 * Applies user notes, C++ evidence, ObjC C-syntax conversion, and beginner
 * Japanese annotations to a WASM decompiler result without mutating inputs.
 *
 * @param {object} wasmResult `{ pseudocode, lines, sourceMap, ... }`
 * @param {{arch?: string, addr?: number|string|bigint, notes?: object, cxxEvidence?: object,
 *   objcSyntax?: string, beginner?: boolean, [key: string]: unknown,
 *   functionPrototype?: {name?: string, params?: {name: string, type: string}[]},
 *   functionDwarfTypes?: {params?: Record<string, {name: string, isPointer: boolean,
 *     byValIndirect?: boolean, paramIndex: number, regIdx: number, structName: string}>}
 * }} [opts]
 * @returns {object}
 */
export function applyWasmUserOverlay(wasmResult, opts = {}) {
  if (!wasmResult || typeof wasmResult !== 'object') return wasmResult;
  if (!hasOverlayWork(opts)) return wasmResult;

  const hasPseudocode = typeof wasmResult.pseudocode === 'string';
  const hasMetaLines = Array.isArray(wasmResult.lines);
  if (!hasPseudocode && !hasMetaLines) return wasmResult;

  const rawLines = hasPseudocode
    ? wasmResult.pseudocode.split('\n')
    : wasmResult.lines.map((l) => '    '.repeat(Math.max(0, l?.indent ?? 0)) + String(l?.text ?? ''));

  const metaLines = hasMetaLines ? wasmResult.lines : null;
  const sourceMap = Array.isArray(wasmResult.sourceMap) ? wasmResult.sourceMap : null;

  const sigIdx = findSignatureLineIndex(rawLines, metaLines);
  const { big: funcAddrBig, raw: rawFuncAddr } = resolveFunctionAddress(opts, metaLines, sourceMap, sigIdx);

  const arm64 = ['arm64', 'arm64e', 'arm64_32', 'aarch64'].includes(opts.arch);
  const notesIndex = buildNotesIndex(opts.notes, arm64);
  const cxxInfo = extractCxxOverlayInfo(opts.cxxEvidence, arm64);
  const wantObjcC = opts.objcSyntax === 'c';
  const wantBeginner = opts.beginner === true;

  const selectorsByLine = new Map();
  const codeIdents = collectCodeIdentifiers(rawLines, selectorsByLine);
  const varRenameMap = new Map();
  const reverseVarMap = new Map();

  // 1. C++ receiver naming (`a1` / `x0` -> `this`) unless overridden by user vars
  const PARAM_TO_ABI_REGS = {
    a1: ['x0', 'rdi', 'rcx'],
    a2: ['x1', 'rsi', 'rdx'],
    a3: ['x2', 'rdx', 'r8'],
    a4: ['x3', 'rcx', 'r9'],
    swift_self: ['x20'],
    swift_error: ['x21'],
    swift_async: ['x22'],
  };
  let cxxReceiverVar = null;
  let cxxPrimaryOrigReg = null;
  const sigParamNames = new Set();
  let objcParams = null;
  let bindingsByRegister;
  const registerBindings = () => bindingsByRegister ??= collectReceiverBindings(rawLines);
  const pointerParams = new Set();
  if ((cxxInfo.active || arm64) && sigIdx >= 0) {
    const m = matchSignatureLine(rawLines[sigIdx]);
    if (m && m[4]) {
      for (const p of splitTopLevelCommas(m[4])) {
        const parsed = parseParamEntry(p);
        if (parsed.name) sigParamNames.add(parsed.name);
        if (parsed.type?.includes('*')) pointerParams.add(parsed.name);
      }
      // #10212 (decompile-engine-field): -[Bag last] can expose X0 as
      // self even for a non-void return. Only bind a hidden parameter
      // when the signature identifies it and its other spelling is free.
      if (arm64 && !cxxInfo.active && (opts.objcMethod || VALID_OBJC_METHOD_RE.test(m[3]))) {
        objcParams = new Map();
        for (const [physical, alias] of [['a1', 'self'], ['a2', '_cmd']]) {
          const name = sigParamNames.has(alias) ? alias : physical;
          if (sigParamNames.has(name) && !codeIdents.has(name === alias ? physical : alias)) {
            objcParams.set(name, {physical, alias});
          }
        }
      }
    }
  }
  if (cxxInfo.active) {
    const preferredRegs = cxxInfo.receiverRegs.filter((r) => sigParamNames.has(r));
    const targetRegs = preferredRegs.length > 0
      ? preferredRegs
      : cxxInfo.receiverRegs.filter((r) => codeIdents.has(r));

    const primaryReg = targetRegs[0];
    if (primaryReg && (!arm64 || !registerBindings().written.has(primaryReg))) {
      // PR #10186, wasm-first-migration.test.mjs: rebinding uint32_t*
      // to Player* would silently change the stride of a1[4] and *a1.
      if (arm64 && pointerParams.has(primaryReg)) {
        cxxInfo.className = null;
        cxxInfo.memberFields.clear();
      }
      cxxPrimaryOrigReg = primaryReg;
      const userOverride = lookupVarName(notesIndex, funcAddrBig, rawFuncAddr, primaryReg);
      if (userOverride) {
        cxxReceiverVar = userOverride;
      } else {
        varRenameMap.set(primaryReg, 'this');
        cxxReceiverVar = 'this';
      }
    } else if (codeIdents.has('this')) {
      cxxReceiverVar = 'this';
    }
  }

  // 2. User variable/register renames (`notes.vars` / `varName`)
  const varName = slot => lookupVarName(notesIndex, funcAddrBig, rawFuncAddr, slot);
  for (const ident of codeIdents) {
    const param = objcParams?.get(ident);
    const renamed = param ? varName(param.physical) ?? varName(param.alias) : varName(ident);
    if (renamed && renamed !== ident) varRenameMap.set(ident, renamed);
  }
  if (objcParams && varRenameMap.size) {
    resolveObjcRenames(varRenameMap, sigParamNames, objcParams, codeIdents);
  }
  for (const [original, renamed] of varRenameMap) reverseVarMap.set(renamed, original);

  // 3. Callee symbol renames (`sub_<hex>` -> renamed symbol)
  const calleeRenameMap = new Map();
  for (const ident of codeIdents) {
    const sm = /^sub_([0-9a-fA-F]+)$/.exec(ident);
    if (!sm) continue;
    const calleeAddr = toBigIntSafe(`0x${sm[1]}`);
    const renamed = nativeCallName(lookupName(notesIndex, calleeAddr, `0x${sm[1]}`), calleeAddr, opts);
    if (renamed && renamed !== ident) {
      calleeRenameMap.set(ident, renamed);
    }
  }

  // REG-DWARF-STRUCT-ARG (wasm-user-overlay.test.mjs): the native
  // parameter a1 can acquire its struct layout but lose its source name.
  // Reuse the scoped overlay's token handling only when both DWARF views
  // agree with the function and GP position. Never rename an existing
  // user symbol, a member, or a helper's identically named argument.
  const prototype = opts.functionPrototype;
  const bindings = opts.functionDwarfTypes?.params;
  if (bindings && Array.isArray(prototype?.params) && !cxxInfo.active && sigIdx >= 0) {
    const sig = matchSignatureLine(rawLines[sigIdx]);
    const params = sig && sig[3] === prototype.name ? splitTopLevelCommas(sig[4]).map(parseParamEntry) : [];
    if (params.length === prototype.params.length && params.length <= 8) {
      const prelude = collectCodeIdentifiers(rawLines.slice(0, sigIdx));
      for (let i = 0; i < params.length; ++i) {
        const slot = params[i].name;
        if (slot !== `a${i + 1}`) break;
        const source = prototype.params[i];
        const name = sanitizeIdentifier(source?.name);
        if (!name || !/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || codeIdents.has(name) ||
            prelude.has(slot) || varRenameMap.has(slot) || reverseVarMap.has(name) ||
            lookupVarName(notesIndex, funcAddrBig, rawFuncAddr, slot)) continue;
        const binding = bindings[name];
        if (binding?.name !== name || binding.isPointer !== true || binding.byValIndirect ||
            binding.paramIndex !== i || binding.regIdx !== i ||
            !/^[A-Za-z_]\w*$/.test(binding.structName) ||
            ![binding.structName + ' *', 'struct ' + binding.structName + ' *'].includes(source.type)) continue;
        varRenameMap.set(slot, name);
        reverseVarMap.set(name, slot);
      }
    }
  }

  const combinedRenameMap = new Map([...calleeRenameMap, ...varRenameMap]);

  const funcNameOverride = sanitizePrimaryName(lookupName(notesIndex, funcAddrBig, rawFuncAddr), funcAddrBig);
  const retTypeOverride = lookupType(notesIndex, funcAddrBig, rawFuncAddr, 'ret') || sanitizeTypeString(/** @type {any} */ (opts)?.functionPrototype?.returnType);

  const varTypeMap = new Map();
  const explicitVarType = (currentName) => {
    const origName = reverseVarMap.get(currentName);
    const direct = lookupType(notesIndex, funcAddrBig, rawFuncAddr, currentName);
    if (direct) return direct;
    if (origName && origName !== currentName) {
      const fromOrig = lookupType(notesIndex, funcAddrBig, rawFuncAddr, origName);
      if (fromOrig) return fromOrig;
    }
    return null;
  };
  if (arm64 && cxxReceiverVar) {
    // #10194: a user-selected uint32_t* cannot expose Player::hp.
    // Match the same original/renamed type precedence as the signature.
    const explicit = explicitVarType(cxxReceiverVar);
    if (explicit && (!cxxInfo.className || singlePointeeName(explicit) !== cxxInfo.className)) {
      cxxInfo.className = null;
      cxxInfo.memberFields.clear();
    }
  }
  if (cxxReceiverVar && cxxInfo.className) {
    varTypeMap.set(cxxReceiverVar, `${cxxInfo.className} *`);
  }

  const resolveVarType = (currentName) => {
    const explicit = explicitVarType(currentName);
    if (explicit) return explicit;
    if (cxxReceiverVar && currentName === cxxReceiverVar && cxxInfo.className) {
      return `${cxxInfo.className} *`;
    }
    return null;
  };

  // #10200 (wasm-user-overlay.test.mjs): an ABI register is only an
  // entry-value alias. Apply the same exclusion when propagating note
  // types, or the struct table can reintroduce a discarded receiver.
  const parameterAliases = (param) => {
    const known = Object.hasOwn(PARAM_TO_ABI_REGS, param) ? PARAM_TO_ABI_REGS[param] : [];
    if (!arm64) return known;
    const aliases = /^a[1-8]$/.test(param) ? [`x${Number(param[1]) - 1}`] : known;
    return aliases.filter(alias => {
      if (!codeIdents.has(alias) || sigParamNames.has(alias)) return false;
      const { written, locals } = registerBindings();
      return !written.has(alias) && !locals.has(alias);
    });
  };
  const cxxReceiverVars = new Set();
  if (cxxReceiverVar) {
    cxxReceiverVars.add(cxxReceiverVar);
    for (const alias of parameterAliases(cxxPrimaryOrigReg)) {
      const renamedAlias = varRenameMap.get(alias) || alias;
      const explicit = arm64 && explicitVarType(renamedAlias);
      if (explicit && (!cxxInfo.className || singlePointeeName(explicit) !== cxxInfo.className)) continue;
      cxxReceiverVars.add(renamedAlias);
      if (cxxInfo.className && !varTypeMap.has(renamedAlias)) {
        varTypeMap.set(renamedAlias, `${cxxInfo.className} *`);
      }
    }
  }

  for (const ident of codeIdents) {
    const current = varRenameMap.get(ident) || ident;
    const t = resolveVarType(current);
    if (t) {
      varTypeMap.set(current, t);
      for (const alias of parameterAliases(ident)) {
        const renamedAlias = varRenameMap.get(alias) || alias;
        if (!varTypeMap.has(renamedAlias) && !resolveVarType(renamedAlias)) {
          varTypeMap.set(renamedAlias, t);
        }
      }
    }
  }

  if (bindingsByRegister) {
    for (const [name, type] of bindingsByRegister.locals) {
      if (!/^x(?:[0-7]|2[0-2])$/.test(name)) continue;
      const current = varRenameMap.get(name) || name;
      if (!varTypeMap.has(current)) varTypeMap.set(current, type);
    }
  }
  const origNonBytePtrVars = collectOriginalNonBytePtrVars(rawLines, sigIdx, varRenameMap);
  const addressTypes = new Map();
  const outRawLines = new Array(rawLines.length);
  const outMetaLines = metaLines ? metaLines.map((l) => (l ? { ...l } : l)) : null;

  let entryLineIdx = sigIdx;
  if (sigIdx >= 0 && sigIdx + 1 < rawLines.length && rawLines[sigIdx + 1].trim() === '{') {
    entryLineIdx = sigIdx + 1;
  }

  let castTracker = wantObjcC && sigIdx > 0 ? makeCastAliasTracker(sigIdx, varTypeMap) : null;
  const hasComments = notesIndex.commentsByAddr.size > 0 || typeof notesIndex.notes?.comment === 'function';
  const sourceCursor = hasComments ? createSourceCursor(sourceMap, sigIdx, rawLines.length) : null;
  const emittedCommentAddrs = new Set();
  const emittedBeginnerKeys = new Set();
  let inBlockComment = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const startInBlockComment = inBlockComment;
    let line = rawLines[i];
    const initialScan = scanLineCodeState(line, startInBlockComment);
    if (castTracker && !castTracker.observe(i, line, initialScan, startInBlockComment)) castTracker = null;
    const isSigLine = i === sigIdx;

    if (isSigLine) {
      const sigMatch = matchSignatureLine(line);
      if (sigMatch) {
        const [, leadWs, retPrefix, origFnName, paramsRaw, trail] = sigMatch;
        const renamedParams = varRenameMap.size > 0
          ? splitTopLevelCommas(paramsRaw).map((rawParam) => {
            const parsed = parseParamEntry(rawParam);
            if (parsed.name && varRenameMap.has(parsed.name)) {
              const newName = varRenameMap.get(parsed.name);
              return parsed.type ? formatTypedDecl(parsed.type, newName, parsed.arrSuffix || '') : `${newName}${parsed.arrSuffix || ''}`;
            }
            return rawParam.trim();
          }).join(', ')
          : paramsRaw;
        const sep = retPrefix.trimEnd().endsWith('*') ? '' : ' ';
        line = `${leadWs}${retPrefix.trimEnd()}${sep}${origFnName}(${renamedParams})${trail}`;
      }
      const sigRes = rewriteSignatureLine(line, {
        funcNameOverride,
        retTypeOverride,
        paramTypeResolver: (paramName, original) => {
          const type = resolveVarType(paramName);
          if (arm64 && type?.includes('*') && /^(?:u?int(?:32|64)_t|u?intptr_t|size_t)$/.test(original)) {
            addressTypes.set(paramName, original);
          }
          return type;
        },
      });
      line = sigRes.line;
      for (const [pName, pType] of sigRes.paramTypes) {
        varTypeMap.set(pName, pType);
      }
    } else {
      if (combinedRenameMap.size > 0) {
        line = replaceIdentifiersSafe(line, combinedRenameMap, startInBlockComment, { selectors: selectorsByLine.get(i) });
      }
      line = rewriteLocalDeclarationLine(line, resolveVarType, varTypeMap, startInBlockComment);
      line = rewriteStructDerefsInLine(
        line,
        varTypeMap,
        notesIndex.structsByName,
        cxxReceiverVars,
        cxxInfo.memberFields,
        startInBlockComment,
        origNonBytePtrVars,
        arm64,
      );
      line = preserveAddressArithmetic(line, addressTypes, startInBlockComment);
      if (wantObjcC) {
        line = rewriteObjcToCInLine(line, 0, startInBlockComment, i > sigIdx ? castTracker?.has : null);
      }
    }

    const lineAddrs = hasComments ? extractLineAddresses(i, metaLines, sourceCursor, sigIdx) : [];
    for (const { big, raw } of lineAddrs) {
      if (emittedCommentAddrs.has(big)) continue;
      const commentText = lookupComment(notesIndex, big, raw);
      if (commentText) {
        line = appendInlineCommentSafe(line, commentText, startInBlockComment);
        emittedCommentAddrs.add(big);
      }
    }

    let beginnerNote = null;
    if (wantBeginner && !startInBlockComment) {
      const curScan = scanLineCodeState(line, startInBlockComment);
      const trimmedCode = curScan.codeOnly.trim();
      const cat = detectBeginnerCategory(trimmedCode, i === entryLineIdx);
      if (cat && !emittedBeginnerKeys.has(cat.key)) {
        emittedBeginnerKeys.add(cat.key);
        beginnerNote = cat.text;
        line = appendInlineCommentSafe(line, cat.text, startInBlockComment);
      }
    }

    outRawLines[i] = line;
    if (outMetaLines && outMetaLines[i]) {
      outMetaLines[i].text = line.trimStart();
      if (beginnerNote && !outMetaLines[i].note) {
        outMetaLines[i].note = beginnerNote;
      }
    }

    inBlockComment = initialScan.nextInBlockComment;
  }

  return {
    ...wasmResult,
    pseudocode: outRawLines.join('\n'),
    ...(outMetaLines ? { lines: outMetaLines } : {}),
    ...(sourceMap ? { sourceMap: sourceMap.map((entry) => (entry ? { ...entry } : entry)) } : {}),
  };
}
