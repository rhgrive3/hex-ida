// @ts-check
/**
 * verify-adapter.js — Pinpoint field-access verification adapter (Lane L7).
 *
 * Single-engine, fail-closed adapter over the C++20/WASM batch verifier
 * (`hex_verify_field_access_batch` exposed via `wasm-suite.js`).
 *
 * Hard invariants:
 *   1. No JS re-implementation of instruction-level verification.
 *   2. Fail-closed whenever WASM or `hex_verify_field_access_batch` is
 *      unavailable: returns `{ verified: false, via: 'none',
 *      completeness: 'unsupported', reason: 'wasm-unavailable' }`.
 *   3. Builds the helper stub table `{ stubVA -> helperId }` from `symbols`
 *      and `js/analysis/objc-runtime-helpers.js` (single source of truth),
 *      mapping to the WASM ABI v1 `HexFieldHelperId` enum.
 *   4. Builds the non-fragile ivar offset table `{ va -> constOffset }`
 *      from program / ObjC / FieldIndex metadata.
 */

import {
  OBJC_HELPER_ID, OBJC_RUNTIME_HELPERS,
  lookupObjcHelper,
} from '../analysis/objc-runtime-helpers.js';
import {
  HEX_FIELD_ARCH,
  HEX_FIELD_CALL_CONV,
  HEX_FIELD_HELPER_ID,
  HEX_FIELD_VERIFY_MODE,
  verifyFieldAccessBatch,
} from '../analysis/wasm-suite.js';

import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { autoMetadataTable, autoPackedIvars, autoTailTarget, autoRelocateThunk, autoAccessorSummary } from '../analysis/auto-accessors-wasm.js';
import { resolveHelperNames } from '../analysis/auto-evidence-wasm.js';

export {
  HEX_FIELD_ARCH,
  HEX_FIELD_CALL_CONV,
  HEX_FIELD_HELPER_ID,
  HEX_FIELD_VERIFY_MODE,
};

const DEFAULT_MAX_FUNC_BYTES = 4096;
const DEFAULT_MAX_INSNS = 64;
const MAX_OUTLINER_THUNK_INSNS = 12;
const ARM64_IMM26_MIN = -33554432n; // -(1 << 25)
const ARM64_IMM26_MAX = 33554431n;  // (1 << 25) - 1

/**
 * Map `OBJC_HELPER_ID` (objc-runtime-helpers.js) -> WASM ABI v1 `HexFieldHelperId`
 * (`cpp/src/analysis/field_access_verifier.hpp`).
 */
const OBJC_ID_TO_WASM_HELPER_ID = Object.freeze(Object.fromEntries([
  [OBJC_HELPER_ID.NONE, HEX_FIELD_HELPER_ID.NONE],
  [OBJC_HELPER_ID.GET_PROPERTY, HEX_FIELD_HELPER_ID.OBJC_GET_PROPERTY],
  [OBJC_HELPER_ID.SET_PROPERTY, HEX_FIELD_HELPER_ID.OBJC_SET_PROPERTY],
  [OBJC_HELPER_ID.SET_PROPERTY_4, HEX_FIELD_HELPER_ID.OBJC_SET_PROPERTY4],
  [OBJC_HELPER_ID.STORE_STRONG, HEX_FIELD_HELPER_ID.OBJC_STORE_STRONG],
  [OBJC_HELPER_ID.LOAD_WEAK, HEX_FIELD_HELPER_ID.OBJC_LOAD_WEAK],
  [OBJC_HELPER_ID.LOAD_WEAK_RETAINED, HEX_FIELD_HELPER_ID.OBJC_LOAD_WEAK],
  [OBJC_HELPER_ID.STORE_WEAK, HEX_FIELD_HELPER_ID.OBJC_STORE_WEAK],
  [OBJC_HELPER_ID.INIT_WEAK, HEX_FIELD_HELPER_ID.OBJC_STORE_WEAK],
  [OBJC_HELPER_ID.COPY_WEAK, HEX_FIELD_HELPER_ID.OBJC_STORE_WEAK],
  [OBJC_HELPER_ID.MOVE_WEAK, HEX_FIELD_HELPER_ID.OBJC_STORE_WEAK],
  [OBJC_HELPER_ID.COPY_STRUCT, HEX_FIELD_HELPER_ID.OBJC_COPY_STRUCT],
  [OBJC_HELPER_ID.ARC_IDENTITY, HEX_FIELD_HELPER_ID.ARC_IDENTITY],
  [OBJC_HELPER_ID.ARC_RELEASE, HEX_FIELD_HELPER_ID.ARC_RELEASE],
]));

const helperDictionary = Object.entries(OBJC_RUNTIME_HELPERS).map(([name, entry]) => [name, entry.helperId]);

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    try {
      return BigInt(s);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resolve a symbol name to the WASM ABI v1 `HexFieldHelperId` (0 if not a helper).
 * Delegates canonical ObjC runtime helper matching to `objc-runtime-helpers.js`
 * and also recognizes `objc_release` / `_objc_release` for `HEX_HELPER_ARC_RELEASE`.
 */
export function resolveWasmHelperId(symbolName) {
  if (typeof symbolName !== 'string' || symbolName.length === 0) {
    return HEX_FIELD_HELPER_ID.NONE;
  }
  let name = symbolName.trim();
  if (!name) return HEX_FIELD_HELPER_ID.NONE;

  // Strip common import/stub decorations while keeping exact symbol matching.
  if (name.startsWith('imp.')) name = name.slice(4);
  if (name.endsWith('$stub')) name = name.slice(0, -5);

  const entry = lookupObjcHelper(name);
  if (entry) {
    return OBJC_ID_TO_WASM_HELPER_ID[entry.helperId] ?? HEX_FIELD_HELPER_ID.NONE;
  }
  const canonical = name.charCodeAt(0) === 95 ? name.slice(1) : name;
  if (canonical === 'objc_release') {
    return HEX_FIELD_HELPER_ID.ARC_RELEASE;
  }
  return HEX_FIELD_HELPER_ID.NONE;
}

/**
 * Build the helper stub table `Map<bigint, number>` (`{ stubVA -> helperId }`)
 * from `symbols` (production `SymbolIndex`, array of `{ addr, name }`, or Map)
 * using `objc-runtime-helpers.js`.
 */
export function buildHelperTable(symbols, extraHelpers = null, autoWasm = false) {
  const table = new Map();
  const input = [];

  const addEntry = (rawVa, rawId) => {
    const va = toBigIntOrNull(rawVa);
    const id = Number(rawId) >>> 0;
    if (autoWasm && va != null) input.push([va, id]);
    else if (va != null && id > 0) {
      table.set(va, id);
    }
  };

  if (symbols) {
    // Production SymbolIndex layout: parallel addrs (BigUint64Array) & names (string[])
    if (symbols.addrs && Array.isArray(symbols.names)) {
      const len = Math.min(symbols.addrs.length, symbols.names.length);
      const ids = resolveHelperNames(symbols.names, len, helperDictionary, resolveWasmHelperId, autoWasm);
      for (let i = 0; i < len; i++) {
        const helperId = ids ? ids[i] : autoWasm ? autoWasmRequired('auto_helper_ids', 'hex_auto_helper_ids') : resolveWasmHelperId(symbols.names[i]);
        if (helperId !== HEX_FIELD_HELPER_ID.NONE) {
          addEntry(symbols.addrs[i], helperId);
        }
      }
    } else if (autoWasm && (symbols instanceof Map || Array.isArray(symbols))) {
      const records = [];
      if (symbols instanceof Map) {
        for (const [va, value] of symbols) {
          records.push({ va, id: typeof value === 'number' ? value : null, name: value });
        }
      } else {
        for (const item of symbols) if (item) {
          records.push({ va: item.stubVa ?? item.va ?? item.addr ?? item.address,
            id: item.helperId, name: item.name ?? item.symbol });
        }
      }
      const names = records.map(r => r.name);
      const ids = resolveHelperNames(names, names.length, helperDictionary, resolveWasmHelperId, true);
      for (let i = 0; i < records.length; ++i) {
        const id = records[i].id ?? ids[i];
        if (id !== HEX_FIELD_HELPER_ID.NONE) addEntry(records[i].va, id);
      }
    } else if (symbols instanceof Map) {
      for (const [k, v] of symbols.entries()) {
        if (typeof v === 'number') {
          addEntry(k, v);
        } else if (typeof v === 'string') {
          const helperId = resolveWasmHelperId(v);
          if (helperId !== HEX_FIELD_HELPER_ID.NONE) addEntry(k, helperId);
        }
      }
    } else if (Array.isArray(symbols)) {
      for (const item of symbols) {
        if (!item) continue;
        const va = item.stubVa ?? item.va ?? item.addr ?? item.address;
        const helperId = item.helperId != null
          ? item.helperId
          : resolveWasmHelperId(item.name ?? item.symbol);
        if (helperId !== HEX_FIELD_HELPER_ID.NONE) {
          addEntry(va, helperId);
        }
      }
    }
  }

  if (extraHelpers) {
    if (extraHelpers instanceof Map) {
      for (const [k, v] of extraHelpers.entries()) addEntry(k, v);
    } else if (Array.isArray(extraHelpers)) {
      for (const item of extraHelpers) {
        if (!item) continue;
        addEntry(item.stubVa ?? item.va ?? item.addr, item.helperId ?? item.id);
      }
    } else if (typeof extraHelpers === 'object') {
      for (const [k, v] of Object.entries(extraHelpers)) addEntry(k, v);
    }
  }

  return autoWasm ? autoMetadataTable(input, true) : table;
}

/**
 * Build the non-fragile ivar offset global table `Map<bigint, bigint>`
 * (`{ va -> constOffset }`) from program / FieldIndex / ObjC metadata.
 */
export function buildIvarOffsetTable(ctx = {}) {
  return ivarTable(ctx, false);
}

function ivarTable(ctx, packed) {
  const table = new Map();
  const addresses = [], values = [];
  const autoWasm = !!ctx?.autoWasm;

  const addEntry = (rawVa, rawOffset) => {
    const va = toBigIntOrNull(rawVa);
    const offset = toBigIntOrNull(rawOffset);
    if (va != null && offset != null) {
      if (autoWasm) {
        addresses.push(va);
        values.push(offset);
      } else table.set(va, offset);
    }
  };

  if (!ctx || typeof ctx !== 'object') return table;
  /** @type {any} */ const c = ctx;

  // 1. FieldIndex.byOffsetVar (Map<addrKey, { className, field }>)
  const byOffsetVar = c.fields?.byOffsetVar;
  if (byOffsetVar instanceof Map) {
    for (const [key, rec] of byOffsetVar.entries()) {
      const iv = rec?.field ?? rec;
      if (!iv) continue;
      addEntry(iv.offsetVar ?? key, iv.offset);
    }
  }

  // 2. FieldIndex.classes (Map<className, { ivars }>)
  const fieldClasses = c.fields?.classes;
  if (fieldClasses instanceof Map) {
    for (const cls of fieldClasses.values()) {
      for (const iv of cls?.ivars || []) {
        if (iv && iv.offsetVar != null && iv.offset != null) {
          addEntry(iv.offsetVar, iv.offset);
        }
      }
    }
  }

  // 3. Raw objcModel.classes
  const objcClasses = c.objcModel?.classes || c.objc?.classes;
  if (Array.isArray(objcClasses)) {
    for (const cls of objcClasses) {
      for (const iv of cls?.ivars || []) {
        if (iv && iv.offsetVar != null && iv.offset != null) {
          addEntry(iv.offsetVar, iv.offset);
        }
      }
    }
  }

  // 4. Program metadata or explicit override table
  const explicit = c.ivarOffsetTable || c.ivarOffsets || c.program?.ivarOffsets;
  if (explicit instanceof Map) {
    for (const [k, v] of explicit.entries()) addEntry(k, v);
  } else if (Array.isArray(explicit)) {
    for (const item of explicit) {
      if (!item) continue;
      addEntry(item.varVa ?? item.va ?? item.addr, item.constOffset ?? item.offset);
    }
  } else if (explicit && typeof explicit === 'object') {
    for (const [k, v] of Object.entries(explicit)) addEntry(k, v);
  }

  if (!autoWasm) return table;
  if (packed) return autoPackedIvars(addresses, values);
  return autoMetadataTable(addresses.map((addr,i)=>[addr,values[i]]),false);
}

/**
 * Create a canonical fail-closed verification result when WASM is unavailable.
 */
export function makeFailClosedResult(reason = 'wasm-unavailable') {
  return {
    verified: false,
    getter: false,
    setter: false,
    exclusive: false,
    fromArgument: false,
    measuredSize: null,
    via: 'none',
    otherOffsets: 0,
    completeness: 'unsupported',
    insnsScanned: 0,
    matchInsnOff: null,
    matchVa: null,
    flags: 0,
    engine: 'none',
    reason,
  };
}

function resolveFuncEndVa(va, ctx, maxFuncBytes) {
  let endVa = null;
  if (ctx.program && typeof ctx.program.functionRange === 'function') {
    const range = ctx.program.functionRange(va);
    const end = toBigIntOrNull(range?.end);
    if (end != null && end > va) endVa = end;
  }
  if (endVa == null && ctx.symbols && typeof ctx.symbols.functionWindowBound === 'function') {
    const stop = toBigIntOrNull(ctx.symbols.functionWindowBound(va));
    if (stop != null && stop > va) endVa = stop;
  }
  if (endVa == null) {
    return maxFuncBytes;
  }
  const diff = endVa - va;
  if (diff <= 0n) return maxFuncBytes;
  const maxBi = BigInt(maxFuncBytes);
  return Number(diff < maxBi ? diff : maxBi);
}

function extractBytesFromInstructions(instructions, maxFuncBytes) {
  if (!Array.isArray(instructions) || instructions.length === 0) {
    return { bytes: null, inferredArch: null };
  }
  let totalBytes = 0;
  let hasWord = false;
  let hasRawBytes = false;
  const chunks = [];

  for (let i = 0; i < instructions.length; i++) {
    const insn = instructions[i];
    if (!insn) continue;
    if (typeof insn.word === 'number') {
      if (totalBytes + 4 > maxFuncBytes) break;
      hasWord = true;
      chunks.push(insn.word >>> 0);
      totalBytes += 4;
    } else if (insn.rawBytes != null) {
      let rb = null;
      if (insn.rawBytes instanceof Uint8Array) {
        rb = insn.rawBytes;
      } else if (ArrayBuffer.isView(insn.rawBytes)) {
        rb = new Uint8Array(insn.rawBytes.buffer, insn.rawBytes.byteOffset, insn.rawBytes.byteLength);
      } else if (Array.isArray(insn.rawBytes)) {
        rb = Uint8Array.from(insn.rawBytes);
      }
      if (rb && rb.length > 0) {
        if (totalBytes + rb.length > maxFuncBytes) break;
        hasRawBytes = true;
        chunks.push(rb);
        totalBytes += rb.length;
      }
    }
  }

  if (totalBytes === 0) return { bytes: null, inferredArch: null };

  const bytes = new Uint8Array(totalBytes);
  const dv = new DataView(bytes.buffer);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (typeof c === 'number') {
      dv.setUint32(off, c, true);
      off += 4;
    } else {
      bytes.set(c, off);
      off += c.length;
    }
  }

  const inferredArch = hasWord
    ? HEX_FIELD_ARCH.ARM64
    : (hasRawBytes ? HEX_FIELD_ARCH.X86_64 : null);
  return { bytes, inferredArch };
}

async function resolveFunctionBytes(fn, va, ctx, maxFuncBytes, byteCache, helperTable = null, thunkCache = null) {
  const explicitBytes = fn?.bytes;
  if (explicitBytes instanceof Uint8Array) {
    return { bytes: explicitBytes, startVa: va ?? 0n, inferredArch: null };
  }
  if (ArrayBuffer.isView(explicitBytes)) {
    return {
      bytes: new Uint8Array(explicitBytes.buffer, explicitBytes.byteOffset, explicitBytes.byteLength),
      startVa: va ?? 0n,
      inferredArch: null,
    };
  }
  if (explicitBytes instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(explicitBytes), startVa: va ?? 0n, inferredArch: null };
  }
  if (Array.isArray(fn?.instructions) && fn.instructions.length > 0) {
    const extracted = extractBytesFromInstructions(fn.instructions, maxFuncBytes);
    const startVa = toBigIntOrNull(fn.startAddress ?? fn.instructions[0]?.address) ?? (va ?? 0n);
    return { bytes: extracted.bytes, startVa, inferredArch: extracted.inferredArch };
  }
  if (va == null) return { bytes: null, startVa: 0n, inferredArch: null };

  const explicitLen = fn?.codeLen ?? fn?.len;
  const len = (Number.isFinite(explicitLen) && explicitLen > 0)
    ? Math.min(Math.floor(explicitLen), maxFuncBytes)
    : resolveFuncEndVa(va, ctx, maxFuncBytes);

  const cacheKey = `${va}:${len}`;
  if (byteCache.has(cacheKey)) return byteCache.get(cacheKey);

  let bytes = null;
  let startVa = va;
  let inferredArch = null;

  if (typeof ctx.readBytes === 'function') {
    const res = await ctx.readBytes(va, len);
    if (res instanceof Uint8Array) bytes = res;
    else if (res && res.bytes instanceof Uint8Array) bytes = res.bytes;
  } else if (ctx.bytes instanceof Uint8Array && ctx.baseVa != null) {
    const base = toBigIntOrNull(ctx.baseVa);
    if (base != null && va >= base) {
      const off = Number(va - base);
      if (off >= 0 && off < ctx.bytes.length) {
        bytes = ctx.bytes.subarray(off, Math.min(ctx.bytes.length, off + len));
      }
    }
  } else if (ctx.backend && typeof ctx.backend.readAt === 'function') {
    const res = await ctx.backend.readAt(va, len);
    if (res && res.found && res.bytes instanceof Uint8Array) {
      bytes = res.bytes;
    }
  }

  if ((!bytes || bytes.length === 0) && typeof ctx.analyze === 'function') {
    let analyzed = null;
    try {
      const range = ctx.program && typeof ctx.program.functionRange === 'function'
        ? ctx.program.functionRange(va)
        : null;
      const endVa = toBigIntOrNull(range?.end);
      analyzed = await ctx.analyze(va, endVa ?? undefined);
    } catch (err) {
      if (ctx.autoWasm || err?.code === 'AUTO_WASM_REQUIRED') throw err;
      analyzed = null;
    }
    if (ctx.autoWasm && analyzed?.rawBytes instanceof Uint8Array && analyzed.rawBytes.length) {
      bytes = analyzed.rawBytes.subarray(0, maxFuncBytes);
      startVa = toBigIntOrNull(analyzed.startAddress ?? analyzed.instructions?.[0]?.address) ?? va;
      inferredArch = resolveArch(analyzed, ctx);
    } else if (analyzed && Array.isArray(analyzed.instructions) && analyzed.instructions.length > 0) {
      const extracted = extractBytesFromInstructions(analyzed.instructions, maxFuncBytes);
      if (extracted.bytes && extracted.bytes.length > 0) {
        bytes = extracted.bytes;
        inferredArch = extracted.inferredArch;
        startVa = toBigIntOrNull(analyzed.startAddress ?? analyzed.instructions[0]?.address) ?? va;
      }
    }
  }

  const archHint = resolveArch(fn, ctx, inferredArch);
  if (
    bytes
    && bytes.length >= 4
    && (bytes.length & 3) === 0
    && (archHint === HEX_FIELD_ARCH.ARM64 || archHint === HEX_FIELD_ARCH.ARM64E)
  ) {
    bytes = await inlineArm64TailThunk(
      bytes,
      startVa,
      helperTable,
      ctx,
      maxFuncBytes,
      thunkCache,
    );
  }

  const out = { bytes, startVa, inferredArch };
  byteCache.set(cacheKey, out);
  return out;
}

function isArm64UncondTerminator(word) {
  // RET (0xD65F03C0), RETAA (0xD65F0BFF), RETAB (0xD65F0FFF), or unconditional B (op >> 26 === 0x05)
  const w = word >>> 0;
  return w === 0xD65F03C0
    || w === 0xD65F0BFF
    || w === 0xD65F0FFF
    || (w >>> 26) === 0x05;
}

async function fetchArm64ThunkWords(targetVa, ctx, thunkCache) {
  if (thunkCache && thunkCache.has(targetVa)) {
    return thunkCache.get(targetVa);
  }
  let result = null;
  if (typeof ctx.analyze === 'function') {
    let analyzed = null;
    try {
      const range = ctx.program && typeof ctx.program.functionRange === 'function'
        ? ctx.program.functionRange(targetVa)
        : null;
      const endVa = toBigIntOrNull(range?.end);
      analyzed = await ctx.analyze(targetVa, endVa ?? undefined);
    } catch (err) {
      if (ctx.autoWasm || err?.code === 'AUTO_WASM_REQUIRED') throw err;
      analyzed = null;
    }
    const insns = analyzed?.instructions;
    if (ctx.autoWasm && Array.isArray(insns) && insns.length > 0) {
      // Include one lookahead word. The verifier determines the endpoint
      // and rejects overlong or incomplete thunks before relocating.
      const words = [];
      let mask = 0;
      for (let i = 0; i < Math.min(insns.length, MAX_OUTLINER_THUNK_INSNS + 1); ++i) {
        const word = insns[i]?.word;
        if (typeof word === 'number') mask |= 1 << i;
        words.push(word >>> 0);
      }
      result = { words, mask, startVa: toBigIntOrNull(analyzed.startAddress ?? insns[0]?.address) ?? targetVa };
    } else if (Array.isArray(insns) && insns.length > 0) {
      const words = [];
      let terminated = false;
      const limit = Math.min(insns.length, MAX_OUTLINER_THUNK_INSNS);
      for (let i = 0; i < limit; i++) {
        const insn = insns[i];
        if (!insn || typeof insn.word !== 'number') {
          words.length = 0;
          break;
        }
        const w = insn.word >>> 0;
        words.push(w);
        if (isArm64UncondTerminator(w)) {
          terminated = true;
          break;
        }
      }
      if (words.length > 0 && (terminated || insns.length <= MAX_OUTLINER_THUNK_INSNS)) {
        const thunkStartVa = toBigIntOrNull(analyzed.startAddress ?? insns[0]?.address) ?? targetVa;
        result = { words, startVa: thunkStartVa };
      }
    }
  }
  if (thunkCache) thunkCache.set(targetVa, result);
  return result;
}

/**
 * 1-hop LLVM MachineOutliner tail-call thunk inlining for ARM64/ARM64E.
 *
 * If `bytes` ends with an unconditional branch `b <targetVa>` (op >> 26 === 0x05)
 * whose target is not a known runtime helper stub, fetch the thunk via `ctx.analyze`
 * and—if it is a short outlined thunk (<= 8 instructions)—replace the trailing branch
 * with the thunk's instructions, relocating any PC-relative `b`/`bl` targets inside
 * the thunk to their new VA. Max 1 hop; returns original `bytes` if out of range.
 */
async function inlineArm64TailThunk(bytes, startVa, helperTable, ctx, maxFuncBytes, thunkCache) {
  if (!bytes || bytes.length < 4 || (bytes.length & 3) !== 0 || startVa == null) return bytes;
  const wordCount = bytes.length >>> 2;
  const lastIdx = wordCount - 1;
  const srcDv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lastWord = srcDv.getUint32(lastIdx * 4, true);

  if (ctx.autoWasm) {
    const target = autoTailTarget(startVa, lastIdx, lastWord);
    if (target == null || helperTable?.has(target)) return bytes;
    const thunk = await fetchArm64ThunkWords(target, ctx, thunkCache);
    return thunk ? autoRelocateThunk(bytes, startVa, lastIdx, maxFuncBytes, thunk) : bytes;
  }

  // Only unconditional direct branch: B <imm26> (top 6 bits === 0b000101 === 0x05)
  if ((lastWord >>> 26) !== 0x05) return bytes;

  const imm26 = ((lastWord & 0x03FFFFFF) << 6) >> 6;
  const lastInsnVa = startVa + BigInt(lastIdx * 4);
  const targetVa = lastInsnVa + BigInt(imm26) * 4n;

  // Do not inline self-loops or runtime helper stubs.
  if (targetVa === startVa || (helperTable && helperTable.has(targetVa))) {
    return bytes;
  }

  const thunk = await fetchArm64ThunkWords(targetVa, ctx, thunkCache);
  if (!thunk || thunk.words.length === 0 || thunk.words.length > MAX_OUTLINER_THUNK_INSNS) {
    return bytes;
  }

  const combinedWords = lastIdx + thunk.words.length;
  if (combinedWords * 4 > maxFuncBytes) return bytes;

  // Relocate PC-relative B (0x05) and BL (0x25) instructions inside the thunk.
  const relocatedThunk = new Uint32Array(thunk.words.length);
  for (let k = 0; k < thunk.words.length; k++) {
    const w = thunk.words[k] >>> 0;
    const top6 = w >>> 26;
    if (top6 === 0x05 || top6 === 0x25) {
      const origImm26 = ((w & 0x03FFFFFF) << 6) >> 6;
      const origInsnVa = BigInt(thunk.startVa) + BigInt(k * 4);
      const origTargetVa = origInsnVa + BigInt(origImm26) * 4n;
      const newInsnVa = BigInt(startVa) + BigInt((lastIdx + k) * 4);
      const deltaBytes = origTargetVa - newInsnVa;
      if ((deltaBytes & 3n) !== 0n) return bytes;
      const newImm26 = deltaBytes >> 2n;
      if (newImm26 < ARM64_IMM26_MIN || newImm26 > ARM64_IMM26_MAX) {
        return bytes;
      }
      relocatedThunk[k] = ((top6 << 26) | (Number(newImm26) & 0x03FFFFFF)) >>> 0;
    } else {
      relocatedThunk[k] = w;
    }
  }

  const combined = new Uint8Array(combinedWords * 4);
  combined.set(bytes.subarray(0, lastIdx * 4), 0);
  const dstDv = new DataView(combined.buffer);
  for (let k = 0; k < relocatedThunk.length; k++) {
    dstDv.setUint32((lastIdx + k) * 4, relocatedThunk[k], true);
  }
  return combined;
}

function resolveArch(item, ctx, inferredArch = null) {
  const raw = item?.arch
    ?? ctx?.arch
    ?? ctx?.program?.architecture
    ?? ctx?.slice?.arch
    ?? ctx?.info?.arch;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'arm64e') return HEX_FIELD_ARCH.ARM64E;
    if (norm === 'x86_64' || norm === 'x64' || norm === 'amd64') return HEX_FIELD_ARCH.X86_64;
    if (norm === 'arm64' || norm === 'aarch64') return HEX_FIELD_ARCH.ARM64;
  }
  if (inferredArch != null) return inferredArch;
  return HEX_FIELD_ARCH.ARM64;
}

function resolveCallConv(item, ctx, arch) {
  const raw = item?.callConv ?? item?.abi ?? ctx?.callConv ?? ctx?.abi;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'darwin-arm64' || norm === 'objc') return HEX_FIELD_CALL_CONV.DARWIN_ARM64;
    if (norm === 'sysv' || norm === 'sysv-x86_64') return HEX_FIELD_CALL_CONV.SYSV_X86_64;
    if (norm === 'win64' || norm === 'win64-x86_64') return HEX_FIELD_CALL_CONV.WIN64_X86_64;
    if (norm === 'swift') return HEX_FIELD_CALL_CONV.SWIFT;
    if (norm === 'cxx' || norm === 'cxx-this') return HEX_FIELD_CALL_CONV.CXX_THIS;
    if (norm === 'cxx-win64') return HEX_FIELD_CALL_CONV.CXX_WIN64;
  }
  return arch === HEX_FIELD_ARCH.X86_64
    ? HEX_FIELD_CALL_CONV.SYSV_X86_64
    : HEX_FIELD_CALL_CONV.DARWIN_ARM64;
}

/**
 * Verify all candidate accessors (getters and setters) in a single WASM batch call.
 *
 * Fail-closed: if WASM or `hex_verify_field_access_batch` is unavailable, returns
 * `{ verified: false, via: 'none', completeness: 'unsupported', reason: 'wasm-unavailable', ... }`
 * without performing any JS instruction-level verification.
 *
 * @param {any[]} candidates
 * @param {any} [ctx]
 * @returns {Promise<any>}
 */
export async function verifyFieldAccessesBatch(candidates, ctx = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const context = ctx || {};
  const maxFuncBytes = Number.isFinite(context.maxFuncBytes) && context.maxFuncBytes > 0
    ? Math.floor(context.maxFuncBytes)
    : DEFAULT_MAX_FUNC_BYTES;
  const defaultMaxInsns = Number.isFinite(context.maxInsns) && context.maxInsns > 0
    ? Math.floor(context.maxInsns)
    : DEFAULT_MAX_INSNS;

  const helperTable = buildHelperTable(context.symbols, context.helperTable ?? context.helperStubs, context.autoWasm);
  const ivarOffsetTable = ivarTable(context, !!context.autoWasm);

  const tasks = [];
  const taskMeta = [];
  const byteCache = new Map();
  const thunkCache = new Map();

  for (let ci = 0; ci < list.length; ci++) {
    const cand = list[ci];
    if (!cand) continue;
    const targetOffset = toBigIntOrNull(cand.offset ?? cand.targetOffset);
    if (targetOffset == null) continue;
    const targetSize = Number.isFinite(Number(cand.size ?? cand.targetSize))
      ? Math.max(0, Math.floor(Number(cand.size ?? cand.targetSize)))
      : 0;

    const specs = [];
    if (cand.accessors && typeof cand.accessors === 'object') {
      if (cand.accessors.getter) specs.push({ which: 'getter', mode: HEX_FIELD_VERIFY_MODE.GETTER, fn: cand.accessors.getter });
      if (cand.accessors.setter) specs.push({ which: 'setter', mode: HEX_FIELD_VERIFY_MODE.SETTER, fn: cand.accessors.setter });
    } else if (cand.getter || cand.setter) {
      if (cand.getter) specs.push({ which: 'getter', mode: HEX_FIELD_VERIFY_MODE.GETTER, fn: cand.getter });
      if (cand.setter) specs.push({ which: 'setter', mode: HEX_FIELD_VERIFY_MODE.SETTER, fn: cand.setter });
    } else if (cand.addr != null || cand.funcVa != null || cand.bytes != null) {
      const mode = cand.mode === 'getter'
        ? HEX_FIELD_VERIFY_MODE.GETTER
        : cand.mode === 'setter'
          ? HEX_FIELD_VERIFY_MODE.SETTER
          : HEX_FIELD_VERIFY_MODE.ANY;
      specs.push({ which: cand.which || cand.mode || 'any', mode, fn: cand });
    }

    for (const spec of specs) {
      const fn = spec.fn;
      const rawVa = toBigIntOrNull(fn.addr ?? fn.funcVa ?? fn.startVa ?? fn.va);
      const resolved = await resolveFunctionBytes(
        fn,
        rawVa,
        context,
        maxFuncBytes,
        byteCache,
        helperTable,
        thunkCache,
      );
      const funcVa = resolved.startVa ?? rawVa ?? 0n;
      const bytes = resolved.bytes;
      const arch = resolveArch(fn, context, resolved.inferredArch);
      const callConv = resolveCallConv(fn, context, arch);
      tasks.push({
        funcVa,
        bytes,
        targetOffset,
        targetSize,
        arch,
        callConv,
        selfReg: fn.selfReg ?? cand.selfReg ?? context.selfReg ?? 0xFF,
        mode: spec.mode,
        maxInsns: fn.maxInsns ?? cand.maxInsns ?? defaultMaxInsns,
        flags: fn.flags ?? 0,
      });
      taskMeta.push({
        candidateIndex: ci,
        which: spec.which,
        sel: fn.sel ?? fn.name ?? null,
        addr: funcVa,
      });
    }
  }

  const batch = verifyFieldAccessBatch(tasks, helperTable, ivarOffsetTable, {
    engine: context.engine,
    wasmExports: context.wasmExports,
    deferFieldVerdict: !!context.autoWasm,
  });

  if (context.autoWasm && (!batch?.ok || batch.detail)) {
    autoWasmRequired('field_access_verifier', 'hex_verify_field_access_batch');
  }
  if (!batch || !batch.ok) {
    const reason = 'wasm-unavailable';
    const failResults = tasks.map(() => makeFailClosedResult(reason));
    const byCandidate = list.map((candidate) => ({
      candidate,
      getter: null,
      setter: null,
      verified: false,
    }));
    for (let i = 0; i < taskMeta.length; i++) {
      const meta = taskMeta[i];
      const slot = byCandidate[meta.candidateIndex];
      if (!slot) continue;
      if (meta.which === 'getter') slot.getter = failResults[i];
      else if (meta.which === 'setter') slot.setter = failResults[i];
    }
    return {
      verified: false,
      via: 'none',
      completeness: 'unsupported',
      reason,
      engine: 'none',
      failClosed: true,
      verifiedCount: 0,
      unverifiedCount: tasks.length,
      helperCount: helperTable.size,
      ivarOffsetCount: ivarOffsetTable.size,
      results: failResults,
      byCandidate,
    };
  }

  const byCandidate = list.map((candidate) => ({
    candidate,
    getter: null,
    setter: null,
    verified: false,
  }));

  let verifiedCount = 0;
  let unverifiedCount = 0;
  const results = batch.results;
  if (context.autoWasm) {
    return {
      ...autoAccessorSummary(tasks, taskMeta, results, byCandidate),
      engine: 'wasm', failClosed: false, reason: null,
      helperCount: helperTable.size, ivarOffsetCount: ivarOffsetTable.size, results, byCandidate,
    };
  }

  for (let i = 0; i < taskMeta.length; i++) {
    const meta = taskMeta[i];
    const r = results[i];
    const slot = byCandidate[meta.candidateIndex];
    if (r.verified) verifiedCount++;
    else unverifiedCount++;
    if (!slot) continue;
    if (meta.which === 'getter') {
      slot.getter = r;
      if (r.getter) slot.verified = true;
    } else if (meta.which === 'setter') {
      slot.setter = r;
      if (r.setter) slot.verified = true;
    } else if (r.verified) {
      slot.verified = true;
    }
  }

  return {
    verified: verifiedCount > 0,
    engine: 'wasm',
    failClosed: false,
    reason: null,
    verifiedCount,
    unverifiedCount,
    helperCount: helperTable.size,
    ivarOffsetCount: ivarOffsetTable.size,
    results,
    byCandidate,
  };
}
