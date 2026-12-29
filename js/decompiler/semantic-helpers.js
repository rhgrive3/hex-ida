// @ts-check

import { isReservedFunctionAddressName, isReservedGlobalSymbolName } from './rendered-globals.js';

export function safeIdent(s, fallback = 'value') {
  const x = String(s || '').replace(/^_+/, '').replace(/[^A-Za-z0-9_]/g, '_').replace(/^([0-9])/, '_$1');
  return x || fallback;
}

export function isDisallowedGlobalSymbol(name, ctx) {
  return !name || isReservedGlobalSymbolName(name) || ctx?.reservedGlobalNames?.has?.(name) === true;
}

export function isDisallowedFunctionAddressSymbol(name, ctx) {
  return !name || isReservedFunctionAddressName(name) || ctx?.reservedGlobalNames?.has?.(name) === true;
}

export function isProvablyReadOnlyDataSection(sec) {
  if (!sec || typeof sec !== 'object') return false;
  if (sec.exec === true || sec.executable === true || sec.writable === true || sec.write === true
      || sec.zerofill === true || sec.nobits === true) return false;
  const permRaw = sec.perm ?? sec.perms ?? sec.prot;
  if (typeof permRaw === 'string') {
    const p = permRaw.trim().toLowerCase();
    if (/[wx]/.test(p) || !/r/.test(p)) return false;
  }
  const shFlags = sec.shFlags ?? sec.sh_flags;
  if (typeof shFlags === 'number' || typeof shFlags === 'bigint') {
    const f = BigInt(shFlags);
    if ((f & 1n) !== 0n || (f & 4n) !== 0n) return false; // SHF_WRITE | SHF_EXECINSTR
  }
  const name = String(sec.name ?? sec.section ?? sec.sectname ?? '').trim();
  if (/^(?:\.[st]?bss(?:\.|$)|__bss$|__common$|\.[st]?data(?:\.|$)|__data$|\.text(?:\.|$)|__text$|\.plt(?:\.|$)|\.got(?:\.|$))/i.test(name)) {
    return false;
  }
  if (/^(?:\.rodata(?:\.|$)|\.rdata(?:\.|$)|__cstring$|__const$|__ustring$|__TEXT,__cstring$|__TEXT,__const$)/i.test(name)) {
    return true;
  }
  if (sec.readOnly === true || sec.readonly === true) return true;
  if (sec.readable === true && sec.writable === false && sec.executable === false) return true;
  if (typeof permRaw === 'string' && /^r-?-$/i.test(permRaw.trim())) return true;
  return false;
}

export function sectionAddressBounds(sec) {
  if (!sec || typeof sec !== 'object') return null;
  const rawStart = sec.addr ?? sec.vaddr ?? sec.va ?? sec.start ?? sec.address;
  if (rawStart == null) return null;
  let start;
  try { start = BigInt(rawStart); } catch { return null; }
  const rawSize = sec.size ?? sec.memsz ?? sec.length ?? sec.bytes?.length ?? sec.data?.length;
  if (rawSize == null) return null;
  let size;
  try { size = BigInt(rawSize); } catch { return null; }
  if (size <= 0n) return null;
  return { start, end: start + size };
}

const PRIMITIVE_POINTER_RE = /^(?:const\s+)?(?:void|char|signed\s+char|unsigned\s+char|short|unsigned\s+short|int|unsigned\s+int|long|unsigned\s+long|long\s+long|unsigned\s+long\s+long|float|double|bool|_Bool|size_t|ssize_t|ptrdiff_t|intptr_t|uintptr_t|u?int(?:8|16|32|64|128)(?:_t)?)\s*\*+$/i;

export function isKnownStructPointerType(baseType) {
  if (!baseType || typeof baseType !== 'object') return false;
  if (baseType.kind === 'struct' || baseType.pointee?.kind === 'struct') return true;
  if (baseType.className || baseType.semanticType?.className || baseType.pointee?.className) return true;
  if (baseType.kind === 'pointer') {
    const label = String(baseType.cType || baseType.name || '').trim();
    if (label && /\*$/.test(label) && !PRIMITIVE_POINTER_RE.test(label)) return true;
  }
  return false;
}

// Dominance walk shared by the reaching-definition queries. Prefer the
// precomputed dominator sets, then fall back to walking immediate dominators.
export function defBlockDominates(ir, from, to) {
  if (from === to) return true;
  if (from == null || to == null) return false;
  const dom = ir.dominators?.[to];
  if (dom && typeof dom.has === 'function') return dom.has(from);
  let cur = to, guard = 0;
  while (cur != null && cur >= 0 && guard++ <= (ir.blocks?.length || 0) + 1) {
    cur = ir.idom?.[cur] ?? ir.blocks?.[cur]?.idom ?? -1;
    if (cur === from) return true;
  }
  return false;
}

// Each renderer keeps its own index for mutable IR.
export function createIrValueLookup() {
  const irValueByIdCache = new WeakMap();
  return function lookupIrValueById(ir, id) {
    if (!ir || id == null) return null;
    let byId = irValueByIdCache.get(ir);
    if (!byId || byId.size < (ir.values?.length || 0)) {
      byId = new Map();
      for (const v of ir.values || []) {
        if (v && v.id != null) byId.set(v.id, v);
      }
      irValueByIdCache.set(ir, byId);
    }
    return byId.get(id) || null;
  };
}
