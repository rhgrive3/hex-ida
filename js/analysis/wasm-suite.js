/**
 * Unified facade for the 8 C++20/WASM static structural analysis engines.
 * Provides direct exports for every engine plus `runWasmStructuralAnalysis`
 * for whole-binary / call-graph structural scans.
 */
import { toU8 as toU8OrNull } from './common/scanner-input.js';
import { autoRoleCounts } from './auto-scan-merge.js';
import { scanArm64RmwFields } from './wasm-rmw-scanner.js';
import { scanVtables, mergeVtableRuns } from './wasm-vtable-scanner.js';
import {
  fingerprintArm64Func,
  simhashHamming64,
  matchFingerprints,
} from './wasm-func-fingerprint.js';
import { scanArm64JumpTables } from './wasm-jumptable-scanner.js';
import { inferArm64Abi, ABI_RET_KIND } from './wasm-abi-scanner.js';
import { scanConstTables } from './wasm-const-table-scanner.js';
import { analyzeCallGraphMetrics, CALLGRAPH_ROLE } from './wasm-callgraph-metrics.js';
import { classifyArm64Behavior, BEHAVIOR_CATEGORY } from './wasm-behavior-classifier.js';
import { scanX86_64RmwFields, classifyX86_64Behavior } from './wasm-x86-64-rmw-scanner.js';
import {
  scanObjcPtrList,
  scanSwift5Rel32List,
  scanSwift5FieldMd,
  scanObjcSwiftMetadataFromImage,
} from './wasm-objc-swift-scanner.js';
import { autoIndices, CALL_GRAPH_NODE_LIMIT } from './auto-structure-wasm.js';
import { runAutoBatch, requireAutoBatch, autoWasmRequired } from '../core/wasm-auto-batch.js';
import { linkWasmStructuralHints as linkStructuralHints, normalizeFunctions, setXrefFallbackObserver, toBigIntOrNull } from './wasm-xref-linker.js';
import { resolveStrippedCxxRtti } from './cxx/stripped-rtti-resolver.js';
import { resolveVtableRefOwners } from './cxx/vtable-ref-resolver.js';
import { resolveStrippedObjcMethods } from './apple/objc-method-resolver.js';
import { normalizeUnifiedMetadata, normalizeUnifiedMetadataSteps } from './apple/unified-metadata-normalizer.js';
import { buildVirtualFolderTree, buildVirtualFolderTreeSteps } from './virtual-tree.js';
import { buildSemanticNames, buildSemanticNamesSteps } from './semantic-namer.js';
import { aggregateClassFields } from './cxx/class-field-aggregator.js';
import { conditionFlowSteps } from './condition-flow-wasm.js';
import { classifyTinyFunctions } from './tiny-func-classifier.js';
import { runSteps } from '../core/steps.js';
import { getHexEngineExports, isWasmBulkMemorySupported } from '../core/hex-engine-wasm.js';
import { getEngineMode, recordWasmCall, recordFallback } from '../core/hex-engine-bridge.js';
import { isRetiredEngine, recordBridgeFailure } from '../core/wasm-scratch.js';
import { isRetiredWasmMemory, isWasmTrapError } from '../core/wasm-telemetry.js';
import { discoverCocitationHubClusters } from './cocitation-clusters.js';
import { assertNotMainThreadWasm, getSharedEngineClient } from '../platform/engine-worker-client.js';

setXrefFallbackObserver((reasonCode) => recordFallback(reasonCode));

export {
  scanArm64RmwFields,
  scanVtables,
  mergeVtableRuns,
  fingerprintArm64Func,
  simhashHamming64,
  matchFingerprints,
  scanArm64JumpTables,
  inferArm64Abi,
  ABI_RET_KIND,
  scanConstTables,
  analyzeCallGraphMetrics,
  CALLGRAPH_ROLE,
  classifyArm64Behavior,
  BEHAVIOR_CATEGORY,
  scanX86_64RmwFields,
  classifyX86_64Behavior,
  scanObjcPtrList,
  scanSwift5Rel32List,
  scanSwift5FieldMd,
  scanObjcSwiftMetadataFromImage,
  normalizeFunctions,
  resolveStrippedCxxRtti,
  resolveVtableRefOwners,
  resolveStrippedObjcMethods,
  normalizeUnifiedMetadata,
  buildVirtualFolderTree,
  buildSemanticNames,
  aggregateClassFields,
  classifyTinyFunctions,
  HEX_FIELD_VERIFIER_ABI_VERSION,
  HEX_FIELD_ARCH,
  HEX_FIELD_CALL_CONV,
  HEX_FIELD_VERIFY_MODE,
  HEX_FIELD_HELPER_ID,
  HEX_FIELD_VIA,
  HEX_FIELD_COMPLETENESS,
  HEX_FIELD_RES_FLAG,
  verifyFieldAccessBatch,
  discoverCocitationHubClusters,
};

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const MAX_SAFE_BI = 9007199254740991n;
const U32_SCALE = 4294967296;
const MAX_SAFE_HI = 0x1fffff; // 2^53 - 1 => hi <= 0x1fffff
const CALLEE_LIMIT = 200;

/**
 * Append freshly-created const-table records from `scanConstTables` into `agg`
 * without redundant `{ ...t }` shallow cloning.
 */
function appendConstTables(agg, tables, secName, secVa) {
  const len = tables.length;
  if (len === 0) return agg;
  const reuse = agg === null;
  const target = reuse ? tables : agg;
  const base = reuse ? 0 : agg.length;
  if (!reuse) target.length = base + len;

  if (secVa != null) {
    for (let j = 0; j < len; j++) {
      const t = tables[j];
      t.section = secName;
      t.va = secVa + BigInt(t.startOff);
      if (!reuse) target[base + j] = t;
    }
  } else {
    for (let j = 0; j < len; j++) {
      const t = tables[j];
      t.section = secName;
      t.va = null;
      if (!reuse) target[base + j] = t;
    }
  }
  return target;
}

/**
 * Append freshly-created vtable records from `scanVtables` into `agg`
 * without redundant `{ ...v }` shallow cloning.
 */
function appendVtables(agg, vtables, secName, secVa) {
  const len = vtables.length;
  if (len === 0) return agg;
  const reuse = agg === null;
  const target = reuse ? vtables : agg;
  const base = reuse ? 0 : agg.length;
  if (!reuse) target.length = base + len;

  if (secVa != null) {
    for (let j = 0; j < len; j++) {
      const v = vtables[j];
      v.section = secName;
      v.va = secVa + BigInt(v.vtableOff);
      if (!reuse) target[base + j] = v;
    }
  } else {
    for (let j = 0; j < len; j++) {
      const v = vtables[j];
      v.section = secName;
      v.va = null;
      if (!reuse) target[base + j] = v;
    }
  }
  return target;
}

function summarizeCallGraphRoles(roles) {
  const len = roles.length;
  const R_NORMAL = CALLGRAPH_ROLE.NORMAL;
  const R_REC = CALLGRAPH_ROLE.RECURSIVE_SCC;
  const R_DISP = CALLGRAPH_ROLE.DISPATCHER;
  const R_HUB = CALLGRAPH_ROLE.UTILITY_HUB;
  const R_LEAF = CALLGRAPH_ROLE.LEAF_COMPUTE;
  let recursiveCount = 0;
  let dispatcherCount = 0;
  let utilityHubCount = 0;
  let leafCount = 0;
  for (let i = 0; i < len; i++) {
    const r = roles[i];
    if (r === R_NORMAL) continue;
    if (r === R_LEAF) leafCount++;
    else if (r === R_HUB) utilityHubCount++;
    else if (r === R_DISP) dispatcherCount++;
    else if (r === R_REC) recursiveCount++;
  }
  return {
    recursiveCount,
    dispatcherCount,
    utilityHubCount,
    leafCount,
  };
}

function mergeVtableRefLinks(byFunction, addedByFunction) {
  addedByFunction.forEach((link, fnVa) => {
    if (!byFunction.has(fnVa)) {
      byFunction.set(fnVa, link);
    }
  });
}

function isSortedU32(u32, n, unique = true) {
  let prevLo = u32[0];
  let prevHi = u32[1];
  for (let i = 1; i < n; i++) {
    const i2 = i << 1;
    const lo = u32[i2];
    const hi = u32[i2 + 1];
    if (hi < prevHi || (hi === prevHi && (unique ? lo <= prevLo : lo < prevLo))) return false;
    prevLo = lo;
    prevHi = hi;
  }
  return true;
}

function buildHtSameHi(funcsU32, numNodes, minLo, htMask) {
  const ht = new Int32Array((htMask + 1) * 2);
  for (let i = 0; i < numNodes; i++) {
    const off = (funcsU32[i << 1] - minLo) >>> 0;
    const k = (off + 1) | 0;
    let slot = Math.imul(off >>> 2, 2654435761) & htMask;
    while (ht[slot << 1] !== 0) slot = (slot + 1) & htMask;
    const s2 = slot << 1;
    ht[s2] = k;
    ht[s2 + 1] = i;
  }
  return ht;
}

function buildHtMixedHi(funcsU32, numNodes, minNodeNum, htMask) {
  const ht = new Int32Array((htMask + 1) * 2);
  for (let i = 0; i < numNodes; i++) {
    const i2 = i << 1;
    const off = (funcsU32[i2 + 1] * U32_SCALE + funcsU32[i2]) - minNodeNum;
    const k = (off + 1) | 0;
    let slot = Math.imul(off >>> 2, 2654435761) & htMask;
    while (ht[slot << 1] !== 0) slot = (slot + 1) & htMask;
    const s2 = slot << 1;
    ht[s2] = k;
    ht[s2 + 1] = i;
  }
  return ht;
}

function buildHtFromNodes(nodes, numNodes, minNodeNum, htMask) {
  const ht = new Int32Array((htMask + 1) * 2);
  for (let i = 0; i < numNodes; i++) {
    const off = Number(nodes[i]) - minNodeNum;
    const k = (off + 1) | 0;
    let slot = Math.imul(off >>> 2, 2654435761) & htMask;
    while (ht[slot << 1] !== 0) slot = (slot + 1) & htMask;
    const s2 = slot << 1;
    ht[s2] = k;
    ht[s2 + 1] = i;
  }
  return ht;
}

// ProgramIndex accepts an omitted kind column as legacy direct calls, but
// a missing or unknown row in an explicit column is not a proven edge.
function isProvenCallRow(callKind, index) {
  if (callKind == null) return true;
  const kind = callKind[index];
  return kind === 0 || kind === 1 || kind === 2
    || kind === 'direct' || kind === 'tail' || kind === 'indirect-resolved';
}

/**
 * Small, monomorphic hot loop for V8 OSR/TurboFan: merges sorted `callFrom`/`callTo`
 * when all function starts and call sources lie within the same 32-bit `hi` word.
 */
function mergeCallsSameHiU32(
  funcsU32,
  numNodes,
  cfU32,
  ctU32,
  callTo,
  callLen,
  ht,
  htMask,
  minHi,
  minLo,
  maxLo,
  hasProgSym,
  hasB0,
  b0Valid,
  b0StartNum,
  b0EndNum,
  fbRegEndNum,
  callKind,
  calleeLimit,
) {
  const baseHiScaled = minHi * U32_SCALE;
  const allInsideB0 = hasProgSym && hasB0 && b0Valid
    && (baseHiScaled + minLo) >= b0StartNum
    && (baseHiScaled + maxLo) < b0EndNum;

  const seenStamp = new Uint16Array(numNodes);
  let stamp = 0;
  let edgeCap = Math.max(1024, Math.min(callLen, numNodes + (numNodes >>> 1)));
  let edgeSrcBuf = new Uint32Array(edgeCap);
  let edgeDstBuf = new Uint32Array(edgeCap);
  let edgeCount = 0;
  let cIdx = 0;

  for (let u = 0; u < numNodes; u++) {
    const startLo = funcsU32[u << 1];
    const startNum = baseHiScaled + startLo;
    let regEndNum = -1;
    if (allInsideB0) {
      regEndNum = b0EndNum;
    } else if (hasProgSym) {
      if (hasB0) {
        regEndNum = (startNum >= b0StartNum && startNum < b0EndNum)
          ? (b0Valid ? b0EndNum : -1)
          : fbRegEndNum;
      } else {
        regEndNum = fbRegEndNum;
      }
    }

    let endNum = -1;
    if (u + 1 < numNodes) {
      const nextNum = baseHiScaled + funcsU32[(u + 1) << 1];
      if (regEndNum < 0 || nextNum <= regEndNum) {
        endNum = nextNum;
      } else if (regEndNum > startNum) {
        endNum = regEndNum;
      }
    } else if (regEndNum > startNum) {
      endNum = regEndNum;
    }
    if (endNum <= startNum) continue;

    const endDiff = endNum - baseHiScaled;
    const endLo = endDiff <= 0xffffffff ? endDiff : 0x100000000;
    while (cIdx < callLen && cfU32[cIdx << 1] < startLo) cIdx++;
    const cStart = cIdx;
    while (cIdx < callLen && cfU32[cIdx << 1] < endLo) cIdx++;
    const cEnd = cIdx;
    if (cStart === cEnd) continue;

    stamp++;
    if (stamp === 65536) {
      seenStamp.fill(0);
      stamp = 1;
    }

    // REG-AUTO-CALL-MERGE. Off-index calls also consume the display
    // budget. A separate set is only needed when the row can exceed it.
    const seenAll = cEnd - cStart > calleeLimit ? new Set() : null;
    for (let k = cStart; k < cEnd; k++) {
      if (!isProvenCallRow(callKind, k)) continue;
      const k2 = k << 1;
      const toLo = ctU32[k2];
      const toHi = ctU32[k2 + 1];
      if (seenAll) {
        const seenKey = toHi <= MAX_SAFE_HI ? (toHi * U32_SCALE + toLo) : callTo[k];
        if (seenAll.has(seenKey)) continue;
        if (seenAll.size >= calleeLimit) continue;
        seenAll.add(seenKey);
      }
      if (toHi === minHi && toLo >= minLo && toLo <= maxLo) {
        const off = (toLo - minLo) >>> 0;
        const key = (off + 1) | 0;
        let slot = Math.imul(off >>> 2, 2654435761) & htMask;
        let v = -1;
        while (true) {
          const s2 = slot << 1;
          const cur = ht[s2];
          if (cur === key) { v = ht[s2 + 1]; break; }
          if (cur === 0) break;
          slot = (slot + 1) & htMask;
        }
        if (v >= 0 && seenStamp[v] !== stamp) {
          seenStamp[v] = stamp;
          if (edgeCount >= edgeCap) {
            edgeCap <<= 1;
            const nextSrc = new Uint32Array(edgeCap);
            nextSrc.set(edgeSrcBuf);
            edgeSrcBuf = nextSrc;
            const nextDst = new Uint32Array(edgeCap);
            nextDst.set(edgeDstBuf);
            edgeDstBuf = nextDst;
          }
          edgeSrcBuf[edgeCount] = u;
          edgeDstBuf[edgeCount] = v;
          edgeCount++;
        }
      }
    }
  }

  return {
    edgeSrc: edgeCount === edgeCap ? edgeSrcBuf : edgeSrcBuf.slice(0, edgeCount),
    edgeDst: edgeCount === edgeCap ? edgeDstBuf : edgeDstBuf.slice(0, edgeCount),
  };
}


// The linker remains independent of the engine. The suite injects this
// scanner only for the ordinary ARM64 path, preserving standalone JS use.
function scanConstRefs(code, base, count, tables, emit, batch = runAutoBatch, remaining = null) {
  if (!IS_LITTLE_ENDIAN || tables.length > 65536) return false;
  const bounds = new BigUint64Array(3 * tables.length);
  for (let i = 0; i < tables.length; i++) {
    bounds[i * 3] = tables[i].va;
    bounds[i * 3 + 1] = tables[i].endVa;
    bounds[i * 3 + 2] = tables[i].prefixMaxEnd;
  }
  const chunk = 131072;
  const source = new Uint8Array(code.buffer, code.byteOffset, code.length);
  // REG-CONST-RESIDENT (wasm-auto-links.test.mjs). A full xref queue
  // can call providers. End the lease at that page, before dispatching
  // any callback. Standalone scanners retain one callback page at a time.
  for (let first = 0; first < count;) {
    const bytes = bounds.byteLength + 12 * Math.min(count, chunk + 8);
    let room = remaining ? remaining() : 0;
    const pages = batch('auto_const_refs', 'hex_auto_const_refs', bytes, (scan, buffer, ptr) => {
      new BigUint64Array(buffer, ptr, bounds.length).set(bounds);
      const out = [], offset = ptr + bounds.byteLength;
      do {
        const skip = Math.min(first, 8), start = first - skip;
        const n = Math.min(count - first, chunk) + skip;
        new Uint8Array(buffer, offset, 4*n).set(source.subarray(start*4, (start+n)*4));
        const used = scan(ptr, bounds.byteLength + 12*n, tables.length, n, skip, base + BigInt(start*4));
        if (used < 0 || used > n - skip) return null;
        const rows = new Uint32Array(buffer, offset + n*4, used*2);
        let last = skip - 1;
        for (let j = 0; j < rows.length; j += 2) {
          if (rows[j] <= last || rows[j] >= n || rows[j+1] >= tables.length) return null;
          last = rows[j];
        }
        out.push({start, hits:rows.slice()});
        first += n - skip;
        room -= used;
      } while (room > 0 && first < count);
      return out;
    });
    if (!pages) return false;
    for (let i = 1; i < pages.length; ++i) recordWasmCall('auto_const_refs');
    for (const {start,hits} of pages)
      for (let j = 0; j < hits.length; j += 2) emit(start + hits[j], tables[hits[j+1]]);
  }
  return true;
}

function linksEnabled(opts) {
  return !opts?.wasmExports && getEngineMode({ _engine: opts?._engine ?? opts?.engine }) !== 'js';
}

export function linkWasmStructuralHints(opts = {}) {
  if (opts.autoWasm) return linkStructuralHints(opts, (code, base, count, tables, emit, remaining) => {
    if (!scanConstRefs(code, base, count, tables, emit, requireAutoBatch, remaining)) {
      autoWasmRequired('auto_const_refs', 'hex_auto_const_refs');
    }
    return true;
  });
  return linkStructuralHints(opts, linksEnabled(opts) ? scanConstRefs : null);
}

// REG-AUTO-RANGES. Complete all provider calls before leasing scratch.
const CALL_ADDRESS_LIMIT = 1n << 64n;
// The shared scratch arena. CALL_GRAPH_NODE_LIMIT leaves room for a window.
const CALL_LEASE_BYTES = 8388608;
// REG-CALL-NODE-LIMIT (tests/wasm-auto-links.test.mjs): of 332,144 functions
// only 262,144 became nodes. Without `successor`, the last node took every
// remaining call as its own, and more than 65,536 of them stopped the overview
// with AUTO_WASM_REQUIRED. It ends where the first function left out begins.
function automaticEnds(nodes, program, successor = 0n) {
  const ends = new BigUint64Array(nodes.length);
  const top = new Uint8Array(nodes.length);
  function uint(v) {
    if (v >= CALL_ADDRESS_LIMIT || v < 0n) autoWasmRequired('auto_merge_calls', 'hex_auto_merge_calls');
    return v;
  }
  for (let first = 0; first < nodes.length; first += 16384) {
    const count = Math.min(nodes.length - first, 16384);
    const page = program?.[Symbol.for('hex.autoIndex')]?.rangePage(program, nodes, first, count);
    const codes = page?.codes, m = codes ? page.bounds.length + 1 : 0;
    const regions = new BigUint64Array(2 * (m || count));
    const local = ends.subarray(first, first + count), carries = top.subarray(first, first + count);
    function capture(i, region) {
      const base = toBigIntOrNull(region?.vmAddr), size = toBigIntOrNull(region?.size);
      if (base != null && size != null && size > 0n) {
        regions[2*i] = uint(base);
        regions[2*i+1] = uint(size);
      }
    }
    // REG-CALL-COLUMNS. Only fetch regions referenced by this native
    // page. Avoid rehydrating a range object for every indexed method.
    if (codes) {
      for (const id of new Set(codes)) capture(id - 1, page.bounds[id - 2]?.region || program.region);
    } else for (let i = 0; i < count; ++i) {
      const r = page ? page(i) : typeof program?.functionRange === 'function' ? program.functionRange(nodes[first+i]) : null;
      const end = toBigIntOrNull(r?.end);
      if (end === CALL_ADDRESS_LIMIT) carries[i] = 1;
      else local[i] = uint(end ?? 0n);
      capture(i, r?.region);
    }
    const size = 8 + count * (m ? 21 : 17) + regions.byteLength;
    requireAutoBatch('auto_merge_calls', 'hex_auto_merge_calls', size, (run, memory, ptr) => {
      const rows = new BigUint64Array(memory, ptr, 2*count + 1 + regions.length);
      const high = new Uint8Array(memory, ptr + size - count, count);
      rows.set(nodes.subarray(first, first + count));
      rows[count] = nodes[first + count] ?? successor;
      rows.set(page?.ends ?? local, count + 1);
      rows.set(regions, 2*count + 1);
      if (codes) new Uint32Array(memory, ptr + rows.byteLength, count).set(codes);
      high.set(carries);
      if (run(ptr, size, 0, 0, count, m, 0, 259) !== count) return null;
      local.set(rows.subarray(0, count));
      carries.set(high);
      return true;
    });
  }
  return { values: ends, top };
}

// REG-CALL-STREAM (wasm-auto-links.test.mjs). The native cursor owns
// ordering, complete-caller admission and overlap. Keep starts and ends
// in one lease and use plain views so no provider runs inside the lease.
function mergeTypedCalls(nodes, ends, callFrom, callTo, callKind, callLen, batch = runAutoBatch, indexed = false) {
  const automatic = batch === requireAutoBatch;
  const n = nodes.length, high = automatic ? ends.top : null;
  const effective = automatic ? ends.values : new BigUint64Array(n);
  if (!automatic) for (let i = 0; i < n; ++i) {
    const end = ends[i];
    if (end == null) continue;
    if (typeof end !== 'bigint' || end < 0n || end >= CALL_ADDRESS_LIMIT) return null;
    effective[i] = end;
  }
  const from = new BigUint64Array(callFrom.buffer, callFrom.byteOffset, callLen);
  const to = new BigUint64Array(callTo.buffer, callTo.byteOffset, callLen);
  const kind = callKind && new Uint8Array(callKind.buffer, callKind.byteOffset, callLen);
  const capacity = Math.min(98304, n * (indexed ? n : CALLEE_LIMIT));
  const marks = indexed ? 2*n : 0;
  const fixed = 16 * n + 8 * capacity + 16 + marks + (high ? n : 0);
  const stride = kind ? 17 : 16;
  const width = Math.min(callLen, 65536, Math.floor((CALL_LEASE_BYTES - fixed) / stride));
  if (width <= 0) return null;
  const blocks = [];
  let total = 0;
  const bytes = fixed + stride * width;
  const ok = batch('auto_merge_calls', 'hex_auto_merge_calls', bytes, (merge, memory, ptr) => {
    const data = new BigUint64Array(memory, ptr, 2 * (n + width));
    const out = ptr + data.byteLength, tail = out + 8 * capacity;
    const boundary = new BigUint64Array(memory, tail, 1);
    const types = kind && new Uint8Array(memory, tail + 16 + marks, width);
    const flags = 20 | (indexed ? 32 : 0) | Number(!!kind) | (high ? 2 : 0);
    data.set(nodes);
    data.set(effective, n);
    if (high) new Uint8Array(memory, tail + 16 + marks + (kind ? width : 0), n).set(high);
    // REG-CALL-RESIDENT. All retained rows already start at offset zero.
    // Upload each new call once, including the target and proof kind.
    for (let first = 0, base = 0, loaded = 0; base < callLen;) {
      const calls = Math.min(width, callLen - base), next = base + calls;
      const rows = Math.min(16384, n - first), kept = loaded - base;
      data.set(from.subarray(loaded, next), 2 * n + kept);
      data.set(to.subarray(loaded, next), 2 * n + width + kept);
      if (kind) types.set(kind.subarray(loaded, next), kept);
      loaded = next;
      boundary[0] = from[next] ?? 0n;
      const used = merge(ptr, bytes, n, first, rows, calls, capacity, flags | (next < callLen ? 8 : 0));
      if (used < 0 || used > capacity) return null;
      const [accepted, consumed] = new Uint32Array(memory, tail + 8, 2);
      if (accepted > rows || consumed > calls || !(accepted + consumed)) return null;
      const src = new Uint32Array(memory, out, used);
      const dst = new Uint32Array(memory, out + 4 * capacity, used);
      for (let j = 0; j < used; ++j)
        if (src[j] < first || src[j] >= first + accepted || dst[j] >= n) return null;
      blocks.push({src:src.slice(), dst:dst.slice()});
      total += used;
      first += accepted;
      base += consumed;
    }
    return true;
  });
  if (!ok) return null;
  for (let i = 1; i < blocks.length; ++i) recordWasmCall('auto_merge_calls');
  if (blocks.length === 1) return {edgeSrc:blocks[0].src,edgeDst:blocks[0].dst};
  const edgeSrc = new Uint32Array(total), edgeDst = new Uint32Array(total);
  let offset = 0;
  for (const {src, dst} of blocks) {
    edgeSrc.set(src, offset);
    edgeDst.set(dst, offset);
    offset += src.length;
  }
  return {edgeSrc, edgeDst};
}

function mergeCallsGeneral(
  nodes,
  numNodes,
  callFrom,
  callTo,
  callLen,
  useInt32Hash,
  ht,
  htMask,
  minNode,
  maxNode,
  minNodeNum,
  addrToIdxMap,
  resolveEnd,
  callKind,
  calleeLimit,
) {
  const seenStamp = new Uint16Array(numNodes);
  let stamp = 0;
  let edgeCap = Math.max(1024, Math.min(callLen, numNodes + (numNodes >>> 1)));
  let edgeSrcBuf = new Uint32Array(edgeCap);
  let edgeDstBuf = new Uint32Array(edgeCap);
  let edgeCount = 0;
  let cIdx = 0;

  for (let u = 0; u < numNodes; u++) {
    const start = nodes[u];
    const end = resolveEnd(u);
    if (end == null || end <= start) continue;

    if (cIdx > 0 && callFrom[cIdx - 1] >= start) {
      let lo = 0;
      let hi = cIdx;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (callFrom[mid] < start) lo = mid + 1;
        else hi = mid;
      }
      cIdx = lo;
    }
    while (cIdx < callLen && callFrom[cIdx] < start) cIdx++;
    const cStart = cIdx;
    while (cIdx < callLen && callFrom[cIdx] < end) cIdx++;
    const cEnd = cIdx;
    if (cStart === cEnd) continue;

    stamp++;
    if (stamp === 65536) {
      seenStamp.fill(0);
      stamp = 1;
    }
    // REG-AUTO-CALL-MERGE. Off-index calls also consume the display
    // budget. A separate set is only needed when the row can exceed it.
    const seenAll = cEnd - cStart > calleeLimit ? new Set() : null;
    for (let k = cStart; k < cEnd; k++) {
      if (!isProvenCallRow(callKind, k)) continue;
      const to = callTo[k];
      if (seenAll) {
        if (seenAll.has(to)) continue;
        if (seenAll.size >= calleeLimit) continue;
        seenAll.add(to);
      }
      let v = -1;
      if (useInt32Hash) {
        if (to >= minNode && to <= maxNode) {
          const off = Number(to) - minNodeNum;
          const key = (off + 1) | 0;
          let slot = Math.imul(off >>> 2, 2654435761) & htMask;
          while (true) {
            const s2 = slot << 1;
            const cur = ht[s2];
            if (cur === key) { v = ht[s2 + 1]; break; }
            if (cur === 0) break;
            slot = (slot + 1) & htMask;
          }
        }
      } else {
        const idx = addrToIdxMap.get(to);
        if (idx !== undefined) v = idx;
      }
      if (v >= 0 && seenStamp[v] !== stamp) {
        seenStamp[v] = stamp;
        if (edgeCount >= edgeCap) {
          edgeCap <<= 1;
          const nextSrc = new Uint32Array(edgeCap);
          nextSrc.set(edgeSrcBuf);
          edgeSrcBuf = nextSrc;
          const nextDst = new Uint32Array(edgeCap);
          nextDst.set(edgeDstBuf);
          edgeDstBuf = nextDst;
        }
        edgeSrcBuf[edgeCount] = u;
        edgeDstBuf[edgeCount] = v;
        edgeCount++;
      }
    }
  }

  return {
    edgeSrc: edgeCount === edgeCap ? edgeSrcBuf : edgeSrcBuf.slice(0, edgeCount),
    edgeDst: edgeCount === edgeCap ? edgeDstBuf : edgeDstBuf.slice(0, edgeCount),
  };
}

function automaticNodes(addresses) {
  const input = BigUint64Array.from(addresses);
  const bytes = input.byteLength;
  return requireAutoBatch('auto_nodes', 'hex_auto_nodes', bytes, (run, buffer, ptr) => {
    const values = new BigUint64Array(buffer, ptr, input.length);
    values.set(input);
    const size = run(ptr, bytes, input.length);
    return size > 0 && size <= input.length ? values.slice(0, size) : null;
  });
}

function graphTargetWriter(nodes, src, dst) {
  const sources = [], targets = [];
  const flush = () => {
    if (!targets.length) return;
    const bytes = (nodes.length + targets.length) * 8;
    const result = requireAutoBatch('auto_graph_targets', 'hex_auto_graph_targets', bytes, (run, buffer, ptr) => {
      const values = new BigUint64Array(buffer, ptr, nodes.length + targets.length);
      values.set(nodes);
      values.set(targets, nodes.length);
      if (run(ptr, bytes, nodes.length, targets.length) !== 0) return null;
      return values.slice(nodes.length);
    });
    for (const [i, value] of result.entries()) {
      if (value) { src.push(sources[i]); dst.push(Number(value) - 1); }
    }
    sources.length = targets.length = 0;
  };
  return { flush, add(u, value) {
    sources.push(u);
    targets.push(value);
    if (targets.length === 65536) flush();
  } };
}

export function extractCallGraphFromProgram(program, symbols, { allIndexedCallees = false, engine = null, wasmExports = null, autoWasm = false } = {}) {
  if (!program || typeof program.calleesOf !== 'function') return null;
  if (autoWasm) ({ program, symbols } = autoIndices(program,symbols));
  const limit = CALL_GRAPH_NODE_LIMIT;
  let nodes = null;
  let nodesMatchSymbolsFuncs = false;
  let funcsU32 = null;

  if (symbols && symbols.funcs && typeof symbols.funcs.length === 'number') {
    // Production SymbolIndex stores sorted function addresses in BigUint64Array `symbols.funcs`.
    const funcs = symbols.funcs;
    const n = Math.min(funcs.length, limit);
    if (autoWasm && n > 0) {
      const values = funcs instanceof BigUint64Array ? funcs.subarray(0, n)
        : Array.from(funcs).slice(0,n).map(toBigIntOrNull).filter(a => a != null);
      if (!values.length) return null;
      nodes = automaticNodes(values);
    } else if (funcs instanceof BigUint64Array) {
      if (n === 0) return null;
      let sortedUnique = true;
      if (IS_LITTLE_ENDIAN) {
        const u32 = new Uint32Array(funcs.buffer, funcs.byteOffset, n * 2);
        sortedUnique = isSortedU32(u32, n);
        if (sortedUnique) funcsU32 = u32;
      } else {
        for (let i = 1; i < n; i++) {
          if (funcs[i] <= funcs[i - 1]) {
            sortedUnique = false;
            break;
          }
        }
      }
      if (sortedUnique) {
        // Zero-copy view over sorted BigUint64Array avoids allocating an Array(n) of boxed BigInts.
        nodes = funcs.length === n ? funcs : funcs.subarray(0, n);
        nodesMatchSymbolsFuncs = true;
      } else {
        const uniqueSet = new Set();
        for (let i = 0; i < n; i++) uniqueSet.add(funcs[i]);
        nodes = Array.from(uniqueSet);
        nodes.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
      }
    } else {
      const funcAddrs = [];
      for (let i = 0; i < n; i++) {
        const a = toBigIntOrNull(funcs[i]);
        if (a != null) funcAddrs.push(a);
      }
      if (!funcAddrs.length) return null;
      const uniqueSet = new Set(funcAddrs);
      nodes = Array.from(uniqueSet);
      nodes.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
    }
  } else {
    const funcAddrs = [];
    if (symbols && typeof symbols.functionList === 'function') {
      const list = symbols.functionList(null, limit) || [];
      for (let i = 0; i < list.length && funcAddrs.length < limit; i++) {
        const f = list[i];
        const a = toBigIntOrNull(typeof f === 'bigint' || typeof f === 'number' ? f : (f?.addr ?? f?.address ?? f?.start));
        if (a != null) funcAddrs.push(a);
      }
    } else if (symbols && typeof symbols.functions === 'function') {
      for (const f of symbols.functions()) {
        if (funcAddrs.length >= limit) break;
        const a = toBigIntOrNull(typeof f === 'bigint' || typeof f === 'number' ? f : (f?.addr ?? f?.address ?? f?.start));
        if (a != null) funcAddrs.push(a);
      }
    } else if (Array.isArray(symbols?.functions)) {
      for (let i = 0; i < symbols.functions.length && funcAddrs.length < limit; i++) {
        const f = symbols.functions[i];
        const a = toBigIntOrNull(typeof f === 'bigint' || typeof f === 'number' ? f : (f?.addr ?? f?.address ?? f?.start));
        if (a != null) funcAddrs.push(a);
      }
    } else if (Array.isArray(program.functions)) {
      for (let i = 0; i < program.functions.length && funcAddrs.length < limit; i++) {
        const f = program.functions[i];
        const a = toBigIntOrNull(typeof f === 'bigint' || typeof f === 'number' ? f : (f?.addr ?? f?.address ?? f?.start));
        if (a != null) funcAddrs.push(a);
      }
    }
    if (!funcAddrs.length) return null;
    // Deduplicate and sort ascending so adjacent function starts bound unknown ends accurately.
    if (autoWasm) nodes = automaticNodes(funcAddrs);
    else {
      nodes = Array.from(new Set(funcAddrs));
      nodes.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
    }
  }

  const numNodes = nodes.length;
  if (numNodes === 0) return null;
  // REG-LARGE-GAME-GRAPH (tests/wasm-large-callgraph.test.mjs). YWP has
  // 319,499 functions. The last retained one ended at the end of __text,
  // claimed 174,813 calls of the omitted functions and no window could hold
  // it, so AUTO_WASM_REQUIRED discarded the whole automatic report.
  const omitted = symbols?.funcs?.length > limit ? toBigIntOrNull(symbols.funcs[limit]) : null;
  const successor = omitted != null && omitted > nodes[numNodes - 1] ? omitted : null;

  // Fast 1-pass 2-pointer merge for ProgramIndex with sorted BigUint64Array callFrom/callTo.
  const callFrom = program.callFrom;
  const callTo = program.callTo;
  const callKind = program.callKind;
  const canUseFastCallMerge = (
    callFrom instanceof BigUint64Array
    && callTo instanceof BigUint64Array
    && callFrom.length === callTo.length
    && (typeof program.functionRange !== 'function' || Array.isArray(program._regionBounds))
  );

  const hasIndirectMeta = Boolean(
    (Array.isArray(program.indirectResolvedCalls) && program.indirectResolvedCalls.length > 0)
    || (Array.isArray(program.objcResolvedCalls) && program.objcResolvedCalls.length > 0)
    || (Array.isArray(program.vtableCallSites) && program.vtableCallSites.length > 0)
  );
  if (canUseFastCallMerge && !hasIndirectMeta) {
    const callLen = typeof program.callCount === 'number'
      ? Math.min(program.callCount, callFrom.length, callTo.length)
      : callFrom.length;
    // REG-MCP-AARCH64-ELF-FANOUT: ProgramIndex's default 200-result
    // presentation cap is not a graph traversal limit. For MCP, keep all
    // distinct known targets within the already bounded typed call rows.
    // Default users retain the existing ProgramIndex.calleesOf parity.
    const calleeLimit = allIndexedCallees ? callLen : CALLEE_LIMIT;
    if (callLen === 0) {
      return {
        numNodes,
        nodes,
        edgeSrc: new Uint32Array(0),
        edgeDst: new Uint32Array(0),
      };
    }

    const regionBounds = Array.isArray(program._regionBounds) ? program._regionBounds : null;
    const regLen = regionBounds ? regionBounds.length : 0;
    const b0 = regLen === 1 ? regionBounds[0] : null;
    const fbStart = toBigIntOrNull(program.region?.vmAddr);
    const fbSize = toBigIntOrNull(program.region?.size);
    const fbRegEnd = fbStart != null && fbSize != null && fbSize > 0n ? fbStart + fbSize : null;

    const progSym = program.symbols && program.symbols.functionCount ? program.symbols : null;
    const directSymMatch = Boolean(progSym && progSym === symbols && nodesMatchSymbolsFuncs);
    const hasExplicitEnds = Boolean(
      progSym
      && ((progSym.funcEnds && progSym.funcEnds.length > 0)
        || (progSym.functionTopologyEnds && progSym.functionTopologyEnds.size > 0)),
    );

    const resolveEnd = (u) => {
      const start = nodes[u];
      let end = null;
      let regEnd = null;

      if (progSym) {
        if (directSymMatch) {
          if (hasExplicitEnds && typeof progSym._functionEnd === 'function') {
            end = progSym._functionEnd(u);
          }
          if (regLen === 1) {
            regEnd = (start >= b0.vmAddr && start < b0.vmEnd) ? (b0.vmEnd > b0.vmAddr ? b0.vmEnd : null) : fbRegEnd;
          } else if (regLen > 1) {
            let matched = false;
            for (let ri = 0; ri < regLen; ri++) {
              const b = regionBounds[ri];
              if (start >= b.vmAddr && start < b.vmEnd) {
                regEnd = b.vmEnd > b.vmAddr ? b.vmEnd : null;
                matched = true;
                break;
              }
            }
            if (!matched) regEnd = fbRegEnd;
          } else {
            regEnd = fbRegEnd;
          }
        } else if (typeof program.functionRange === 'function') {
          const range = program.functionRange(start);
          end = toBigIntOrNull(range?.end);
          const rs = toBigIntOrNull(range?.region?.vmAddr);
          const rsz = toBigIntOrNull(range?.region?.size);
          regEnd = rs != null && rsz != null && rsz > 0n ? rs + rsz : null;
        }
      }

      if (end == null || end <= start) {
        const nextStart = u + 1 < numNodes ? nodes[u + 1] : successor;
        if (nextStart != null && (regEnd == null || nextStart <= regEnd)) {
          end = nextStart;
        } else if (regEnd != null && regEnd > start) {
          end = regEnd;
        }
      }
      return end;
    };

    let cachedEnds = null;
    if (linksEnabled({engine, wasmExports}) && IS_LITTLE_ENDIAN &&
        (nodes instanceof BigUint64Array || (allIndexedCallees && nodes[0]>=0n && nodes[numNodes-1]<CALL_ADDRESS_LIMIT)) &&
        Number.isSafeInteger(callLen) && callLen > 0 &&
        (callKind == null || (callKind instanceof Uint8Array && callKind.length >= callLen)) &&
        (autoWasm || isSortedU32(new Uint32Array(callFrom.buffer, callFrom.byteOffset, 2 * callLen), callLen, false))) {
      cachedEnds = autoWasm ? automaticEnds(nodes, progSym ? program : null, successor ?? 0n) : new Array(numNodes);
      if (!autoWasm) for (let i = 0; i < numNodes; i++) cachedEnds[i] = resolveEnd(i);
      const merged = mergeTypedCalls(nodes, cachedEnds, callFrom, callTo, callKind, callLen, autoWasm ? requireAutoBatch : runAutoBatch, allIndexedCallees);
      if (merged) return {numNodes, nodes, ...merged};
    }

    if (autoWasm) autoWasmRequired('auto_merge_calls', 'hex_auto_merge_calls');

    // Build cache-friendly interleaved Int32 open-addressing hash table for addr -> nodeIdx
    // when range fits in 31-bit offset within 53-bit safe integers.
    const minNode = nodes[0];
    const maxNode = nodes[numNodes - 1];
    const useInt32Hash = minNode >= 0n && maxNode <= MAX_SAFE_BI && (maxNode - minNode) < 0x7ffffffen;
    let ht = null;
    let htMask = 0;
    let minNodeNum = 0;
    let minLo = 0;
    let minHi = 0;
    let maxLo = 0;
    let sameNodeHi = false;
    let addrToIdxMap = null;

    if (useInt32Hash) {
      minNodeNum = Number(minNode);
      let htSize = 16;
      const minHt = numNodes + (numNodes >>> 1);
      while (htSize < minHt) htSize <<= 1;
      htMask = htSize - 1;
      if (funcsU32 !== null) {
        minLo = funcsU32[0];
        minHi = funcsU32[1];
        maxLo = funcsU32[(numNodes - 1) << 1];
        const maxHi = funcsU32[((numNodes - 1) << 1) + 1];
        sameNodeHi = minHi === maxHi;
        ht = sameNodeHi
          ? buildHtSameHi(funcsU32, numNodes, minLo, htMask)
          : buildHtMixedHi(funcsU32, numNodes, minNodeNum, htMask);
      } else {
        ht = buildHtFromNodes(nodes, numNodes, minNodeNum, htMask);
      }
    } else {
      addrToIdxMap = new Map();
      for (let i = 0; i < numNodes; i++) addrToIdxMap.set(nodes[i], i);
    }

    if (
      useInt32Hash
      && sameNodeHi
      && funcsU32 !== null
      && IS_LITTLE_ENDIAN
      && !hasExplicitEnds
      && successor === null
      && (!progSym || directSymMatch)
      && regLen <= 1
      && (b0 === null || (b0.vmAddr >= 0n && b0.vmEnd <= MAX_SAFE_BI))
      && (fbRegEnd === null || (fbRegEnd >= 0n && fbRegEnd <= MAX_SAFE_BI))
    ) {
      const cfU32 = new Uint32Array(callFrom.buffer, callFrom.byteOffset, callLen * 2);
      let allSameHiAndSorted = true;
      let prevLo = 0;
      for (let i = 0; i < callLen; i++) {
        const lo = cfU32[i << 1];
        const hi = cfU32[(i << 1) + 1];
        if (hi !== minHi || (i > 0 && lo < prevLo)) {
          allSameHiAndSorted = false;
          break;
        }
        prevLo = lo;
      }
      if (allSameHiAndSorted) {
        const ctU32 = new Uint32Array(callTo.buffer, callTo.byteOffset, callLen * 2);
        const { edgeSrc, edgeDst } = mergeCallsSameHiU32(
          funcsU32,
          numNodes,
          cfU32,
          ctU32,
          callTo,
          callLen,
          ht,
          htMask,
          minHi,
          minLo,
          maxLo,
          Boolean(progSym),
          b0 !== null,
          b0 !== null && b0.vmEnd > b0.vmAddr,
          b0 !== null ? Number(b0.vmAddr) : -1,
          b0 !== null ? Number(b0.vmEnd) : -1,
          fbRegEnd !== null ? Number(fbRegEnd) : -1,
          callKind,
          calleeLimit,
        );
        return { numNodes, nodes, edgeSrc, edgeDst };
      }
    }

    const { edgeSrc, edgeDst } = mergeCallsGeneral(
      nodes, numNodes, callFrom, callTo, callLen, useInt32Hash,
      ht, htMask, minNode, maxNode, minNodeNum, addrToIdxMap,
      cachedEnds ? i => cachedEnds[i] : resolveEnd, callKind, calleeLimit,
    );
    return { numNodes, nodes, edgeSrc, edgeDst };
  }

  // Fallback path for mock programs without BigUint64Array callFrom/callTo.
  const addrToIdx = new Map();
  if (!autoWasm) for (let i = 0; i < numNodes; i++) addrToIdx.set(nodes[i], i);

  const srcList = [];
  const dstList = [];
  const nativeEdges = autoWasm ? graphTargetWriter(nodes, srcList, dstList) : null;
  const resolved = autoWasm ? automaticEnds(nodes, program, successor ?? 0n) : null;
  for (let u = 0; u < numNodes; u++) {
    let end;
    if (resolved) end = resolved.top[u] ? CALL_ADDRESS_LIMIT : resolved.values[u];
    else {
      const range = typeof program.functionRange === 'function' ? program.functionRange(nodes[u]) : null;
      end = toBigIntOrNull(range?.end);
      const regStart = toBigIntOrNull(range?.region?.vmAddr);
      const regSize = toBigIntOrNull(range?.region?.size);
      const regEnd = regStart != null && regSize != null && regSize > 0n ? regStart + regSize : null;
      if (end == null || end <= nodes[u]) {
        const nextStart = u + 1 < numNodes ? nodes[u + 1] : successor;
        if (nextStart != null && (regEnd == null || nextStart <= regEnd)) {
          end = nextStart;
        } else if (regEnd != null && regEnd > nodes[u]) {
          end = regEnd;
        }
      }
    }
    // ProgramIndex.calleesOf(start, end) scans to EOF if end == null; skip when end is unknown.
    if (end == null || end <= nodes[u]) continue;
    const callees = program.calleesOf(nodes[u], end);
    if (!callees || !callees.length) continue;
    for (let j = 0; j < callees.length; j++) {
      const raw = callees[j];
      const ca = toBigIntOrNull(typeof raw === 'bigint' || typeof raw === 'number' ? raw : (raw?.addr ?? raw?.target ?? raw?.to));
      if (ca == null) continue;
      if (nativeEdges) { nativeEdges.add(u, ca); continue; }
      const v = addrToIdx.get(ca);
      if (v !== undefined) {
        srcList.push(u);
        dstList.push(v);
      }
    }
  }
  nativeEdges?.flush();
  return {
    numNodes,
    nodes,
    edgeSrc: Uint32Array.from(srcList),
    edgeDst: Uint32Array.from(dstList),
  };
}

/**
 * Run whole-binary / call-graph WASM structural analysis on whatever inputs are
 * available (`codeBytes`, `dataBytes`, `textConstBytes`, `dataSections`,
 * `program`/`symbols`, or explicit `callgraph`).
 *
 * @param {any} [opts]
 * @returns {any}
 */
export function runWasmStructuralAnalysis(opts = {}) {
  return runSteps(wasmStructuralSteps(opts));
}

// REG-OVERVIEW-PACE. The automatic overview shares the thread with the
// open view. On a 46 MB binary these stages take seconds in one piece.
export function* wasmStructuralSteps(opts = {}) {
  assertNotMainThreadWasm('runWasmStructuralAnalysis');
  const o = opts?.autoWasm ? { ...opts, ...autoIndices(opts.program,opts.symbols) } : opts || {};
  if (o.budget && typeof o.budget.throwIfAborted === 'function') o.budget.throwIfAborted();
  const arch = o.arch || 'arm64';
  const common = o.autoWasm ? { autoWasm: true } : {};
  if (o.engine) common.engine = o.engine;
  if (o.wasmExports) common.wasmExports = o.wasmExports;

  const stringsByFunc = o.stringsByFunc ?? null;
  const apisByFunc = o.apisByFunc ?? null;
  const cryptoHints = o.cryptoHints ?? null;
  const objcModel = o.objcModel ?? null;
  const swiftModel = o.swiftModel ?? null;

  const out = {
    rmw: null,
    x86Rmw: null,
    vtables: null,
    jumpTables: null,
    constTables: null,
    callgraph: null,
    objcSwift: null,
    xrefLinks: null,
    cxxRtti: null,
    vtableRefOwners: null,
    objcMethods: null,
    unifiedMetadata: null,
    virtualTree: null,
    semanticNames: null,
    classFields: null,
    tinyFunctions: null,
    cocitationClusters: null,
    textVa: null,
  };

  const archLower = String(arch || '').toLowerCase();
  const isX86_64 = archLower === 'x86_64' || archLower === 'x64' || archLower === 'amd64';
  if (o.codeBytes instanceof Uint8Array && o.codeBytes.length >= 1) {
    if (o.codeBytes.length >= 4) {
      out.rmw = scanArm64RmwFields(o.codeBytes, { ...common, arch, maxOut: o.rmwMaxOut });
      const textVa = toBigIntOrNull(o.textVa) ?? toBigIntOrNull(o.baseVa) ?? 0n;
      yield;
      out.jumpTables = scanArm64JumpTables(o.codeBytes, {
        ...common,
        arch,
        textVa,
        maxOut: o.jumpTableMaxOut,
      });
    }
    if (isX86_64) {
      out.x86Rmw = scanX86_64RmwFields(o.codeBytes, {
        ...common,
        arch,
        maxOut: o.rmwMaxOut,
      });
    }
  }

  yield;
  const textLo = toBigIntOrNull(o.textLo);
  const textHi = toBigIntOrNull(o.textHi);
  const imageBase = toBigIntOrNull(o.imageBase);
  const hasExplicitSections = Array.isArray(o.dataSections) && o.dataSections.length > 0;
  const hasTextConst = o.textConstBytes instanceof Uint8Array;

  let scannedSections = null;

  if (!hasExplicitSections && !hasTextConst) {
    if (o.dataBytes instanceof Uint8Array && o.dataBytes.length >= 16) {
      if (textLo != null && textHi != null && textHi > textLo) {
        out.vtables = scanVtables(o.dataBytes, {
          ...common,
          textLo,
          textHi,
          ptrSize: o.ptrSize ?? 8,
          stripPac: o.stripPac !== false,
          imageBase,
          dataVa: toBigIntOrNull(o.dataVa),
          maxOut: o.vtableMaxOut,
        });
      }
      out.constTables = scanConstTables(o.dataBytes, {
        ...common,
        maxOut: o.constTableMaxOut,
      });
    }
  } else {
    const sections = [];
    if (hasExplicitSections) {
      const rawSecs = o.dataSections;
      for (let i = 0; i < rawSecs.length; i++) {
        const sec = rawSecs[i];
        if (sec && sec.bytes instanceof Uint8Array && sec.bytes.length >= 12) {
          sections.push(sec);
        }
      }
    } else {
      if (o.dataBytes instanceof Uint8Array && o.dataBytes.length >= 12) {
        sections.push({
          name: o.dataName || 'data',
          bytes: o.dataBytes,
          va: o.dataVa ?? null,
        });
      }
      if (
        o.textConstBytes instanceof Uint8Array
        && o.textConstBytes !== o.dataBytes
        && o.textConstBytes.length >= 12
      ) {
        sections.push({
          name: o.textConstName || '__TEXT.__const',
          bytes: o.textConstBytes,
          va: o.textConstVa ?? null,
        });
      }
    }

    let aggConstTables = null;
    const constBySection = [];
    let allConstWasm = true;
    let anyConstTruncated = false;

    let aggVtables = null;
    const vtBySection = [];
    let allVtWasm = true;
    let anyVtTruncated = false;

    const canScanVtables = textLo != null && textHi != null && textHi > textLo;
    const ptrSize = o.ptrSize ?? 8;
    const stripPac = o.stripPac !== false;

    for (let i = 0; i < sections.length; i++) {
      const sec = sections[i];
      const secName = sec.name || 'data';
      const secVa = toBigIntOrNull(sec.va);

      if (sec.scanConstTables !== false && sec.bytes.length >= 16) {
        const ct = scanConstTables(sec.bytes, {
          ...common,
          maxOut: o.constTableMaxOut,
        });
        if (ct.engine !== 'wasm') allConstWasm = false;
        if (ct.truncated) anyConstTruncated = true;
        constBySection.push({
          section: secName,
          count: ct.tables.length,
          engine: ct.engine,
          truncated: Boolean(ct.truncated),
        });
        aggConstTables = appendConstTables(aggConstTables, ct.tables, secName, secVa);
        yield;
      }

      if (sec.scanVtables !== false && canScanVtables) {
        const vt = scanVtables(sec.bytes, {
          ...common,
          textLo,
          textHi,
          ptrSize,
          stripPac,
          imageBase,
          dataVa: secVa,
          relocatedSlots: sec.relocatedSlots,
          cxxRuntimeSlots: sec.cxxRuntimeSlots,
          maxOut: o.vtableMaxOut,
        });
        if (vt.engine !== 'wasm') allVtWasm = false;
        if (vt.truncated) anyVtTruncated = true;
        vtBySection.push({
          section: secName,
          count: vt.vtables.length,
          engine: vt.engine,
          truncated: Boolean(vt.truncated),
        });
        aggVtables = appendVtables(aggVtables, vt.vtables, secName, secVa);
        yield;
      }
    }

    if (constBySection.length > 0) {
      out.constTables = {
        tables: aggConstTables || [],
        engine: allConstWasm ? 'wasm' : 'js',
        truncated: anyConstTruncated,
        bySection: constBySection,
      };
    }
    scannedSections = sections;
    if (vtBySection.length > 0) {
      out.vtables = {
        vtables: aggVtables || [],
        engine: allVtWasm ? 'wasm' : 'js',
        truncated: anyVtTruncated,
        bySection: vtBySection,
      };
    }
  }

  let cgEdges = null;
  if (o.callgraph && typeof o.callgraph.numNodes === 'number' && o.callgraph.edgeSrc && o.callgraph.edgeDst) {
    const metrics = analyzeCallGraphMetrics(
      o.callgraph.numNodes,
      o.callgraph.edgeSrc,
      o.callgraph.edgeDst,
      common,
    );
    cgEdges = {
      nodes: o.callgraph.nodes ?? null,
      edgeSrc: o.callgraph.edgeSrc,
      edgeDst: o.callgraph.edgeDst,
    };
    out.callgraph = {
      ...metrics,
      ...(o.callgraph.nodes ? { nodes: o.callgraph.nodes } : {}),
      edgeSrc: o.callgraph.edgeSrc,
      edgeDst: o.callgraph.edgeDst,
    };
  } else if (o.program) {
    const cg = extractCallGraphFromProgram(o.program, o.symbols, common);
    yield;
    if (cg && cg.numNodes > 0) {
      const metrics = analyzeCallGraphMetrics(cg.numNodes, cg.edgeSrc, cg.edgeDst, common);
      const summary = o.autoWasm ? autoRoleCounts(metrics.role) : summarizeCallGraphRoles(metrics.role);
      cgEdges = {
        nodes: cg.nodes,
        edgeSrc: cg.edgeSrc,
        edgeDst: cg.edgeDst,
      };
      out.callgraph = {
        ...metrics,
        numNodes: cg.numNodes,
        numEdges: cg.edgeSrc.length,
        nodes: cg.nodes,
        edgeSrc: cg.edgeSrc,
        edgeDst: cg.edgeDst,
        summary,
      };
    }
  }

  yield;
  const objcSwiftImg = o.image || o.objcSwiftImage || null;
  if (objcSwiftImg && Array.isArray(objcSwiftImg.sections) && objcSwiftImg.bytes instanceof Uint8Array) {
    const meta = scanObjcSwiftMetadataFromImage(objcSwiftImg, {
      ...common,
      imageBase: imageBase != null ? imageBase : undefined,
      stripPac: o.stripPac !== false,
    });
    if (meta && meta.sectionsScanned && meta.sectionsScanned.length > 0) {
      out.objcSwift = meta;
    }
  }

  if (out.vtables && Array.isArray(out.vtables.vtables) && out.vtables.vtables.length > 0) {
    try {
      yield;
      const rtti = resolveStrippedCxxRtti({
        ...common,
        vtables: out.vtables,
        image: objcSwiftImg,
        sections: scannedSections,
        dataBytes: o.dataBytes instanceof Uint8Array ? o.dataBytes : null,
        dataVa: toBigIntOrNull(o.dataVa),
        imageBase: imageBase ?? 0n,
        textLo: textLo ?? 0n,
        textHi: textHi ?? 0n,
        ptrSize: o.ptrSize ?? 8,
        pointerFormat: o.pointerFormat ?? null,
        stripPac: o.stripPac !== false,
        resolveBindSymbol: typeof o.resolveBindSymbol === 'function' ? o.resolveBindSymbol : null,
        symbols: o.symbols ?? null,
        ...(o.rttiMaxClasses != null ? { maxClasses: o.rttiMaxClasses } : {}),
        ...(o.rttiMaxSlotsPerVtable != null ? { maxSlotsPerVtable: o.rttiMaxSlotsPerVtable } : {}),
      });
      if (rtti && (rtti.classes?.length > 0 || rtti.byFunction?.size > 0 || rtti.stats?.vtablesInput > 0)) {
        out.cxxRtti = rtti;
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.cxxRtti = null;
      if (typeof o.onError === 'function') o.onError('cxxRtti', err);
    }
  }

  const fnSource = o.functions ?? o.symbols ?? o.program ?? null;
  const xrefTextVa = toBigIntOrNull(o.textVa) ?? toBigIntOrNull(o.baseVa) ?? textLo;
  out.textVa = xrefTextVa ?? null;
  const derivedTextHi = textHi ?? (
    xrefTextVa != null && o.codeBytes instanceof Uint8Array && o.codeBytes.length > 0
      ? xrefTextVa + BigInt(o.codeBytes.length)
      : null
  );
  if (o.autoWasm && fnSource && typeof o.autoXref?.normalize !== 'function') {
    autoWasmRequired('auto_xref', 'hex_auto_xref');
  }
  yield;
  const normalizedFns = !fnSource ? [] : o.autoWasm
    ? o.autoXref.normalize(fnSource, derivedTextHi)
    : normalizeFunctions(fnSource, derivedTextHi);

  if (
    out.cxxRtti
    && Array.isArray(out.cxxRtti.classes)
    && out.cxxRtti.classes.length > 0
    && normalizedFns.length > 0
    && (o.codeBytes instanceof Uint8Array || objcSwiftImg)
  ) {
    try {
      yield;
      const vtRef = resolveVtableRefOwners({
        ...common,
        cxxRtti: out.cxxRtti,
        codeBytes: o.codeBytes instanceof Uint8Array ? o.codeBytes : null,
        image: objcSwiftImg,
        textVa: xrefTextVa,
        textLo,
        functions: normalizedFns,
        arch,
      });
      if (vtRef && vtRef.addedByFunction && vtRef.addedByFunction.size > 0) {
        out.vtableRefOwners = vtRef;
        if (out.cxxRtti.byFunction instanceof Map && typeof out.cxxRtti.byFunction.set === 'function') {
          mergeVtableRefLinks(out.cxxRtti.byFunction, vtRef.addedByFunction);
          if (out.cxxRtti.stats && typeof out.cxxRtti.stats.linkedFunctions === 'number') {
            out.cxxRtti.stats.linkedFunctions = out.cxxRtti.byFunction.size;
          }
        }
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.vtableRefOwners = null;
      if (typeof o.onError === 'function') o.onError('vtableRefOwners', err);
    }
  }

  let effectiveObjcModel = objcModel;
  if (!effectiveObjcModel && objcSwiftImg && Array.isArray(objcSwiftImg.sections) && objcSwiftImg.bytes instanceof Uint8Array) {
    try {
      yield;
      const objcRes = resolveStrippedObjcMethods({
        ...common, autoObjc: o.autoObjc,
        image: objcSwiftImg,
        imageBase: imageBase ?? 0n,
        textLo: textLo ?? 0n,
        textHi: derivedTextHi ?? 0n,
        ptrSize: o.ptrSize ?? 8,
        pointerFormat: o.pointerFormat ?? null,
        stripPac: o.stripPac !== false,
      });
      if (objcRes && (objcRes.classes.length > 0 || objcRes.methodsByIMP.size > 0)) {
        out.objcMethods = objcRes;
        effectiveObjcModel = objcRes;
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.objcMethods = null;
      if (typeof o.onError === 'function') o.onError('objcMethods', err);
    }
  }

  if (out.cxxRtti || out.objcSwift || effectiveObjcModel || swiftModel) {
    try {
      yield;
      const unified = yield* normalizeUnifiedMetadataSteps({
        ...common, autoTree: o.autoTree,
        cxxRtti: out.cxxRtti,
        objcSwift: out.objcSwift,
        objcModel: effectiveObjcModel,
        swiftModel,
        symbols: o.symbols ?? null,
      });
      if (unified) {
        out.unifiedMetadata = unified;
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.unifiedMetadata = null;
      if (typeof o.onError === 'function') o.onError('unifiedMetadata', err);
    }
  }

  if (fnSource && (out.vtables || out.constTables || out.cxxRtti)) {
    try {
      yield;
      const links = linkWasmStructuralHints({
        ...common, autoXref: o.autoXref,
        codeBytes: o.codeBytes instanceof Uint8Array ? o.codeBytes : null,
        textVa: xrefTextVa,
        functions: normalizedFns.length > 0 ? normalizedFns : fnSource,
        vtables: out.vtables,
        constTables: out.constTables,
        cxxRtti: out.cxxRtti,
        dataVa: toBigIntOrNull(o.dataVa),
        arch,
        maxInsns: o.xrefMaxInsns,
      });
      if (links && links.stats && links.stats.functionsInput > 0) {
        out.xrefLinks = links;
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.xrefLinks = null;
      if (typeof o.onError === 'function') o.onError('xrefLinks', err);
    }
  }

  if (normalizedFns.length > 0 && o.codeBytes instanceof Uint8Array && xrefTextVa != null) {
    try {
      yield;
      const tiny = classifyTinyFunctions({
        autoWasm: o.autoWasm, autoStructure: o.autoStructure,
        functions: normalizedFns,
        codeBytes: o.codeBytes,
        textVa: xrefTextVa,
        arch: arch || 'arm64',
      });
      if (tiny && tiny.byAddress && tiny.byAddress.size > 0) {
        out.tinyFunctions = tiny;
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.tinyFunctions = null;
      if (typeof o.onError === 'function') o.onError('tinyFunctions', err);
    }
  }

  if (o.program && out.cxxRtti) {
    try {
      yield;
      const cc = discoverCocitationHubClusters({ autoWasm: o.autoWasm, autoStructure: o.autoStructure, program: o.program, cxxRtti: out.cxxRtti });
      if (cc && cc.clusters.length > 0) {
        out.cocitationClusters = cc;
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.cocitationClusters = null;
      if (typeof o.onError === 'function') o.onError('cocitationClusters', err);
    }
  }

  const hasTreeInputs = Boolean(
    (out.unifiedMetadata && out.unifiedMetadata.classes?.length > 0)
    || (out.cxxRtti && (out.cxxRtti.classes?.length > 0 || out.cxxRtti.byFunction?.size > 0))
    || (out.objcSwift && out.objcSwift.counts?.total > 0)
    || normalizedFns.length > 0
    || stringsByFunc
    || apisByFunc,
  );
  if (hasTreeInputs) {
    try {
      yield;
      const tree = yield* buildVirtualFolderTreeSteps({
        autoWasm: o.autoWasm, autoTree: o.autoTree,
        unifiedMetadata: out.unifiedMetadata,
        cxxRtti: out.cxxRtti,
        objcSwift: out.objcSwift,
        functions: normalizedFns,
        stringsByFunc,
        apisByFunc,
        callgraph: cgEdges,
        symbols: o.symbols ?? null,
        tinyFunctions: out.tinyFunctions,
        cocitationClusters: out.cocitationClusters,
      });
      if (tree) {
        out.virtualTree = out.tinyFunctions && !tree.tinyFunctions
          ? { ...tree, tinyFunctions: out.tinyFunctions }
          : tree;
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.virtualTree = null;
      if (typeof o.onError === 'function') o.onError('virtualTree', err);
    }
  }

  const hasSemanticInputs = Boolean(
    out.virtualTree
    || out.unifiedMetadata
    || out.cxxRtti
    || out.xrefLinks
    || stringsByFunc
    || apisByFunc
    || cryptoHints,
  );
  if (hasSemanticInputs) {
    try {
      yield;
      const conditionFlows = o.autoWasm && out.cxxRtti?.byFunction?.size
        ? yield* conditionFlowSteps(normalizedFns, o.codeBytes, xrefTextVa, arch, objcSwiftImg?.sections, out.cxxRtti) : null;
      const names = yield* buildSemanticNamesSteps({
        conditionFlows,
        autoWasm: o.autoWasm, autoTree: o.autoTree,
        virtualTree: out.virtualTree,
        tinyFunctions: out.tinyFunctions,
        unifiedMetadata: out.unifiedMetadata,
        cxxRtti: out.cxxRtti,
        xrefLinks: out.xrefLinks,
        stringsByFunc,
        apisByFunc,
        callgraph: cgEdges,
        rmw: out.rmw,
        x86Rmw: out.x86Rmw,
        textVa: xrefTextVa ?? 0n,
        cryptoHints,
        functions: normalizedFns,
      });
      if (names) {
        out.semanticNames = names;
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.semanticNames = null;
      if (typeof o.onError === 'function') o.onError('semanticNames', err);
    }
  }

  const hasFieldInputs = Boolean(
    out.cxxRtti
    && (out.cxxRtti.classes?.length > 0 || out.cxxRtti.byFunction?.size > 0)
    && (out.rmw || out.x86Rmw || o.accessesByFunc),
  );
  if (hasFieldInputs) {
    try {
      yield;
      const fields = aggregateClassFields({
        autoWasm: o.autoWasm, autoStructure: o.autoStructure,
        cxxRtti: out.cxxRtti,
        accessesByFunc: o.accessesByFunc ?? null,
        rmw: out.rmw,
        x86Rmw: out.x86Rmw,
        textVa: xrefTextVa ?? 0n,
        textHi: derivedTextHi,
        functions: normalizedFns,
      });
      if (fields) {
        out.classFields = fields;
      }
    } catch (err) {
      // REG-AUTO-FIELD-FAIL (wasm-rtti-xref-pipeline.test.mjs): missing aggregate
      // on a direct RTTI + RMW scan must fail instead of returning a partial map.
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      out.classFields = null;
      if (typeof o.onError === 'function') o.onError('classFields', err);
    }
  }

  return out;
}

/* ── Field Access Batch Verifier (WASM ABI v1: hex_verify_field_access_batch) ── */

const HEX_FIELD_VERIFIER_ABI_VERSION = 1;
const HEX_FIELD_REG_DEFAULT = 0xFF;
const HEX_FIELD_DEFAULT_MAX_INSNS = 64;
const HEX_FIELD_NO_MATCH_OFF = 0xFFFFFFFF;
const HEX_FIELD_HELPER_ENTRY_BYTES = 16;
const HEX_FIELD_IVAR_ENTRY_BYTES = 16;
const HEX_FIELD_REQ_BYTES = 40;
const HEX_FIELD_RES_BYTES = 32;
// Reserve 256 KiB of the 1.5 MiB scratch arena for headroom/alignment.
const HEX_FIELD_SCRATCH_BUDGET_BYTES = 1280 * 1024;

const HEX_FIELD_ARCH = Object.freeze({
  ARM64: 0,
  ARM64E: 1,
  X86_64: 2,
});

const HEX_FIELD_CALL_CONV = Object.freeze({
  DARWIN_ARM64: 0,
  SYSV_X86_64: 1,
  WIN64_X86_64: 2,
  SWIFT: 3,
  CXX_THIS: 4,
  CXX_WIN64: 5,
});

const HEX_FIELD_VERIFY_MODE = Object.freeze({
  ANY: 0,
  GETTER: 1,
  SETTER: 2,
});

const HEX_FIELD_HELPER_ID = Object.freeze({
  NONE: 0,
  OBJC_GET_PROPERTY: 1,
  OBJC_SET_PROPERTY: 2,
  OBJC_SET_PROPERTY4: 3,
  OBJC_STORE_STRONG: 4,
  OBJC_LOAD_WEAK: 5,
  OBJC_STORE_WEAK: 6,
  OBJC_COPY_STRUCT: 7,
  ARC_IDENTITY: 8,
  ARC_RELEASE: 9,
});

const HEX_FIELD_VIA = Object.freeze({
  NONE: 0,
  DIRECT: 1,
  INDEXED_IVAR: 2,
  GET_PROPERTY: 3,
  SET_PROPERTY: 4,
  SET_PROPERTY4: 5,
  STORE_STRONG: 6,
  LOAD_WEAK: 7,
  STORE_WEAK: 8,
  COPY_STRUCT: 9,
  SWIFT_SELF: 10,
  CXX_THIS: 11,
});

const HEX_FIELD_VIA_NAMES = Object.freeze([
  'none',
  'direct',
  'indexed-ivar',
  'getProperty',
  'setProperty',
  'setProperty4',
  'storeStrong',
  'loadWeak',
  'storeWeak',
  'copyStruct',
  'swift-self',
  'cxx-this',
]);

const HEX_FIELD_COMPLETENESS = Object.freeze({
  EXACT: 0,
  PARTIAL: 1,
  UNSUPPORTED: 2,
  TRUNCATED: 3,
});

const HEX_FIELD_COMPLETENESS_NAMES = Object.freeze([
  'exact',
  'partial',
  'unsupported',
  'truncated',
]);

const HEX_FIELD_RES_FLAG = Object.freeze({
  TAIL_CALL: 1 << 0,
  PAC_PRESENT: 1 << 1,
  ARC_PASSTHROUGH: 1 << 2,
  INDEXED_RESOLVED: 1 << 3,
  INDIRECT_HELPER: 1 << 4,
});

function align8(n) {
  return (n + 7) & ~7;
}

function normalizeHelperEntries(helperTable) {
  const out = [];
  if (!helperTable) return out;
  const push = (rawVa, rawId, rawFlags = 0) => {
    const va = toBigIntOrNull(rawVa);
    const id = Number(rawId) >>> 0;
    if (va != null && id > 0) {
      out.push({ stubVa: va, helperId: id & 0xFFFF, flags: (Number(rawFlags) >>> 0) & 0xFFFF });
    }
  };
  if (helperTable instanceof Map) {
    for (const [k, v] of helperTable.entries()) push(k, v, 0);
  } else if (Array.isArray(helperTable)) {
    for (const item of helperTable) {
      if (!item) continue;
      push(item.stubVa ?? item.stub_va ?? item.va ?? item.addr, item.helperId ?? item.helper_id ?? item.id, item.flags ?? 0);
    }
  } else if (typeof helperTable === 'object') {
    for (const [k, v] of Object.entries(helperTable)) push(k, v, 0);
  }
  return out;
}

function normalizeIvarEntries(ivarOffsetTable) {
  const out = [];
  if (!ivarOffsetTable) return out;
  const push = (rawVa, rawOff) => {
    const va = toBigIntOrNull(rawVa);
    const off = toBigIntOrNull(rawOff);
    if (va != null && off != null) {
      out.push({ varVa: va, constOffset: off });
    }
  };
  if (ivarOffsetTable instanceof Map) {
    for (const [k, v] of ivarOffsetTable.entries()) push(k, v);
  } else if (Array.isArray(ivarOffsetTable)) {
    for (const item of ivarOffsetTable) {
      if (!item) continue;
      push(item.varVa ?? item.var_va ?? item.va ?? item.addr, item.constOffset ?? item.const_offset ?? item.offset);
    }
  } else if (typeof ivarOffsetTable === 'object') {
    for (const [k, v] of Object.entries(ivarOffsetTable)) push(k, v);
  }
  return out;
}

function normalizeArchEnum(arch) {
  if (typeof arch === 'number' && Number.isInteger(arch)) return arch & 0xFF;
  if (typeof arch === 'string') {
    const norm = arch.trim().toLowerCase();
    if (norm === 'arm64e') return HEX_FIELD_ARCH.ARM64E;
    if (norm === 'x86_64' || norm === 'x64' || norm === 'amd64') return HEX_FIELD_ARCH.X86_64;
  }
  return HEX_FIELD_ARCH.ARM64;
}

function normalizeCallConvEnum(callConv, archEnum) {
  if (typeof callConv === 'number' && Number.isInteger(callConv)) return callConv & 0xFF;
  if (typeof callConv === 'string') {
    const norm = callConv.trim().toLowerCase();
    if (norm === 'darwin-arm64' || norm === 'objc') return HEX_FIELD_CALL_CONV.DARWIN_ARM64;
    if (norm === 'sysv' || norm === 'sysv-x86_64') return HEX_FIELD_CALL_CONV.SYSV_X86_64;
    if (norm === 'win64' || norm === 'win64-x86_64') return HEX_FIELD_CALL_CONV.WIN64_X86_64;
    if (norm === 'swift') return HEX_FIELD_CALL_CONV.SWIFT;
    if (norm === 'cxx' || norm === 'cxx-this') return HEX_FIELD_CALL_CONV.CXX_THIS;
    if (norm === 'cxx-win64') return HEX_FIELD_CALL_CONV.CXX_WIN64;
  }
  return archEnum === HEX_FIELD_ARCH.X86_64
    ? HEX_FIELD_CALL_CONV.SYSV_X86_64
    : HEX_FIELD_CALL_CONV.DARWIN_ARM64;
}

function normalizeModeEnum(mode) {
  if (typeof mode === 'number' && Number.isInteger(mode)) return mode & 0xFF;
  if (typeof mode === 'string') {
    const norm = mode.trim().toLowerCase();
    if (norm === 'getter') return HEX_FIELD_VERIFY_MODE.GETTER;
    if (norm === 'setter') return HEX_FIELD_VERIFY_MODE.SETTER;
  }
  return HEX_FIELD_VERIFY_MODE.ANY;
}

export function makeUnavailableFieldVerifyResult(reason = 'wasm-unavailable') {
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

function resolveFieldVerifierExports(opts) {
  const engineOpts = opts && opts.engine != null && opts._engine == null
    ? { ...opts, _engine: opts.engine }
    : (opts || null);
  if (getEngineMode(engineOpts) === 'js') {
    recordFallback('field_access_verifier:wasm_disabled');
    return { ex: null, detail: 'wasm-disabled' };
  }
  if (!isWasmBulkMemorySupported()) {
    recordFallback('field_access_verifier:no_bulk_memory');
    return { ex: null, detail: 'no-bulk-memory' };
  }
  let ex, memory;
  try {
    ex = opts?.wasmExports || getHexEngineExports(engineOpts);
    // REG-WASM-VERIFIER-MEMORY (tests/audit-9993-batch-report.test.mjs):
    // a new wrapper may return retired memory or throw on the second read.
    // Resolve once, before the ABI probe, and use this identity throughout.
    memory = ex && !isRetiredEngine(ex) ? ex.memory : null;
    if (
      !memory || isRetiredWasmMemory(memory)
      || !(memory.buffer instanceof ArrayBuffer)
      || typeof ex.hex_verify_field_access_batch !== 'function'
      || typeof ex.hex_engine_scratch_alloc !== 'function'
      || typeof ex.hex_engine_scratch_reset !== 'function'
    ) {
      recordFallback('field_access_verifier:exports_missing');
      return { ex: null, detail: 'exports-missing' };
    }
    // REG-WASM-ABI-LOOKUP (tests/audit-9993-batch-report.test.mjs):
    // the ABI getter may retire memory and still return a function.
    // Resolve once, check its owner again and never invoke a stale probe.
    const abiVersion = ex.hex_field_verifier_abi_version;
    if (isRetiredEngine(ex) || isRetiredWasmMemory(memory)) {
      recordFallback('field_access_verifier:exports_missing');
      return { ex: null, detail: 'exports-missing' };
    }
    if (typeof abiVersion === 'function' && (Reflect.apply(abiVersion, ex, []) >>> 0) !== HEX_FIELD_VERIFIER_ABI_VERSION) {
      recordFallback('field_access_verifier:abi_mismatch');
      return { ex: null, detail: 'abi-mismatch' };
    }
    return { ex, memory, detail: null };
  } catch (error) {
    // REG-WASM-VERIFIER-ABI (tests/audit-9993-batch-report.test.mjs):
    // a trap reading the ABI version must retire that memory before a
    // second batch can call the version export again.
    // A throwing memory getter supplies no owner to retire or re-read.
    recordBridgeFailure(memory ? ex : null, 'field_access_verifier:init_error', error, memory);
    return { ex: null, detail: 'init-error' };
  }
}

/**
 * Batch field-access verification via WASM `hex_verify_field_access_batch` (ABI v1).
 *
 * Strictly marshals:
 *   - HexFieldHelperEntry (16B): +0 u64 stub_va, +8 u16 helper_id, +10 u16 flags, +12 u32 reserved
 *   - HexFieldIvarOffsetEntry (16B): +0 u64 var_va, +8 i64 const_offset
 *   - HexFieldVerifyReq (40B): +0 u64 func_va, +8 u32 code_off, +12 u32 code_len,
 *       +16 i64 target_offset, +24 u32 target_size, +28 u8 arch, +29 u8 call_conv,
 *       +30 u8 self_reg, +31 u8 mode, +32 u32 max_insns, +36 u32 flags
 *   - HexFieldVerifyRes (32B): +0 u8 getter, +1 u8 setter, +2 u8 exclusive,
 *       +3 u8 from_argument, +4 u8 via, +5 u8 completeness, +6 u16 measured_size,
 *       +8 u32 other_offsets, +12 u32 insns_scanned, +16 u32 match_insn_off,
 *       +20 u32 flags, +24 u64 match_va
 *
 * Fail-closed when WASM or `hex_verify_field_access_batch` is unavailable.
 */
function verifyFieldAccessBatch(tasks, helperTable = null, ivarOffsetTable = null, opts = null) {
  const list = Array.isArray(tasks) ? tasks : [];
  const { ex, memory, detail } = resolveFieldVerifierExports(opts);
  if (!ex) {
    return {
      ok: false,
      engine: 'none',
      reason: 'wasm-unavailable',
      detail,
      results: list.map(() => makeUnavailableFieldVerifyResult('wasm-unavailable')),
    };
  }
  if (list.length === 0) {
    return { ok: true, engine: 'wasm', reason: null, detail: null, results: [] };
  }

  const helpers = normalizeHelperEntries(helperTable);
  // Automatic verification can forward the native ordered (VA, offset)
  // pairs directly. Public manual inputs retain their existing coercions.
  const packed = opts?.deferFieldVerdict && ivarOffsetTable?.packed instanceof BigUint64Array
    && ivarOffsetTable.packed.length === 2 * ivarOffsetTable.size ? ivarOffsetTable.packed : null;
  const ivars = packed ? null : normalizeIvarEntries(ivarOffsetTable);
  const ivarCount = packed ? packed.length / 2 : ivars.length;
  const helperBytes = helpers.length * HEX_FIELD_HELPER_ENTRY_BYTES;
  const ivarBytes = ivarCount * HEX_FIELD_IVAR_ENTRY_BYTES;
  const fixedBytes = align8(helperBytes) + align8(ivarBytes);

  if (fixedBytes >= HEX_FIELD_SCRATCH_BUDGET_BYTES - 1024) {
    recordFallback('field_access_verifier:scratch_oom');
    return {
      ok: false,
      engine: 'none',
      reason: 'wasm-unavailable',
      detail: 'scratch-oom',
      results: list.map(() => makeUnavailableFieldVerifyResult('wasm-unavailable')),
    };
  }

  const chunkBudget = HEX_FIELD_SCRATCH_BUDGET_BYTES - fixedBytes;
  const results = new Array(list.length);

  // Normalize tasks upfront.
  const normTasks = new Array(list.length);
  for (let i = 0; i < list.length; i++) {
    const t = list[i] || {};
    const bytes = toU8OrNull(t.bytes);
    const funcVa = toBigIntOrNull(t.funcVa ?? t.func_va ?? t.startVa ?? t.va) ?? 0n;
    const targetOffset = toBigIntOrNull(t.targetOffset ?? t.target_offset ?? t.offset) ?? 0n;
    const targetSize = (Number(t.targetSize ?? t.target_size ?? t.size ?? 0) >>> 0);
    const arch = normalizeArchEnum(t.arch);
    const callConv = normalizeCallConvEnum(t.callConv ?? t.call_conv ?? t.abi, arch);
    const rawSelfReg = t.selfReg != null ? Number(t.selfReg) : NaN;
    const selfReg = Number.isFinite(rawSelfReg) ? (rawSelfReg & 0xFF) : HEX_FIELD_REG_DEFAULT;
    const mode = normalizeModeEnum(t.mode);
    const maxInsns = t.maxInsns != null && Number(t.maxInsns) > 0
      ? (Number(t.maxInsns) >>> 0)
      : HEX_FIELD_DEFAULT_MAX_INSNS;
    const flags = (Number(t.flags ?? 0) >>> 0);
    normTasks[i] = {
      bytes,
      codeLen: bytes ? bytes.length : 0,
      funcVa,
      targetOffset,
      targetSize,
      arch,
      callConv,
      selfReg,
      mode,
      maxInsns,
      flags,
    };
  }

  // REG-WASM-VERIFIER-MEMORY (tests/audit-9993-batch-report.test.mjs):
  // an injected allocator may retire memory on its first call. Skip
  // subsequent allocations, writes, execution, output reads and cleanup.
  function requireLiveMemory() {
    if (isRetiredWasmMemory(memory)) throw new Error('field verifier memory retired');
  }
  function allocate(bytes) {
    requireLiveMemory();
    return ex.hex_engine_scratch_alloc(bytes) >>> 0;
  }

  let failureDetail = null;
  let cursor = 0;
  let lastFailureReason = null;
  let trapped = false;
  while (cursor < normTasks.length) {
    let chunkEnd = cursor;
    let chunkCodeBytes = 0;
    while (chunkEnd < normTasks.length) {
      const nextCode = chunkCodeBytes + normTasks[chunkEnd].codeLen;
      const nextCount = (chunkEnd - cursor) + 1;
      const needed = align8(Math.max(1, nextCode))
        + align8(nextCount * HEX_FIELD_REQ_BYTES)
        + align8(nextCount * HEX_FIELD_RES_BYTES);
      if (needed > chunkBudget) {
        if (chunkEnd === cursor) {
          // Single task exceeds scratch budget: fail-closed for this task.
          lastFailureReason = lastFailureReason || 'scratch-budget-exceeded';
          results[chunkEnd] = makeUnavailableFieldVerifyResult('wasm-unavailable');
          if (!failureDetail) failureDetail = 'scratch-budget';
          chunkEnd++;
        }
        break;
      }
      chunkCodeBytes = nextCode;
      chunkEnd++;
    }

    if (chunkEnd === cursor) break;
    // Skip if single oversized task was already marked fail-closed.
    if (chunkEnd === cursor + 1 && results[cursor] !== undefined) {
      cursor = chunkEnd;
      continue;
    }

    const chunkCount = chunkEnd - cursor;
    const allocCodeLen = Math.max(1, chunkCodeBytes);
    const reqBytes = chunkCount * HEX_FIELD_REQ_BYTES;
    const resBytes = chunkCount * HEX_FIELD_RES_BYTES;

    // REG-WASM-FIELD-OWNER (tests/audit-9993-batch-report.test.mjs):
    // a cleanup trap after chunk one must leave the remaining rows unavailable.
    if (isRetiredEngine(ex) || isRetiredWasmMemory(memory)) {
      for (let i = cursor; i < normTasks.length; i++) results[i] = makeUnavailableFieldVerifyResult('wasm-unavailable');
      lastFailureReason ||= 'wasm-exception';
      failureDetail ||= 'wasm-exception';
      break;
    }
    try {
      ex.hex_engine_scratch_reset();
      const codePtr = allocate(allocCodeLen);
      const reqPtr = allocate(reqBytes);
      const helperPtr = helperBytes > 0 ? (allocate(helperBytes)) : 0;
      const ivarPtr = ivarBytes > 0 ? (allocate(ivarBytes)) : 0;
      const outPtr = allocate(resBytes);

      if (
        codePtr === 0
        || reqPtr === 0
        || outPtr === 0
        || (helperBytes > 0 && helperPtr === 0)
        || (ivarBytes > 0 && ivarPtr === 0)
      ) {
        lastFailureReason = lastFailureReason || 'scratch-oom';
        recordFallback('field_access_verifier:scratch_oom');
        for (let i = cursor; i < chunkEnd; i++) {
          results[i] = makeUnavailableFieldVerifyResult('wasm-unavailable');
        }
        if (!failureDetail) failureDetail = 'scratch-oom';
        cursor = chunkEnd;
        continue;
      }

      requireLiveMemory();
      const memBuf = memory.buffer;
      const codeU8 = new Uint8Array(memBuf, codePtr, allocCodeLen);
      const reqDv = new DataView(memBuf, reqPtr, reqBytes);

      let codeOff = 0;
      for (let j = 0; j < chunkCount; j++) {
        const t = normTasks[cursor + j];
        const len = t.codeLen;
        if (len > 0 && t.bytes) {
          codeU8.set(t.bytes, codeOff);
        }
        const off = j * HEX_FIELD_REQ_BYTES;
        reqDv.setBigUint64(off + 0, BigInt.asUintN(64, t.funcVa), true);
        reqDv.setUint32(off + 8, codeOff >>> 0, true);
        reqDv.setUint32(off + 12, len >>> 0, true);
        reqDv.setBigInt64(off + 16, BigInt.asIntN(64, t.targetOffset), true);
        reqDv.setUint32(off + 24, t.targetSize >>> 0, true);
        reqDv.setUint8(off + 28, t.arch & 0xFF);
        reqDv.setUint8(off + 29, t.callConv & 0xFF);
        reqDv.setUint8(off + 30, t.selfReg & 0xFF);
        reqDv.setUint8(off + 31, t.mode & 0xFF);
        reqDv.setUint32(off + 32, t.maxInsns >>> 0, true);
        reqDv.setUint32(off + 36, t.flags >>> 0, true);
        codeOff += len;
      }

      if (helperBytes > 0) {
        const helperDv = new DataView(memBuf, helperPtr, helperBytes);
        for (let i = 0; i < helpers.length; i++) {
          const h = helpers[i];
          const off = i * HEX_FIELD_HELPER_ENTRY_BYTES;
          helperDv.setBigUint64(off + 0, BigInt.asUintN(64, h.stubVa), true);
          helperDv.setUint16(off + 8, h.helperId & 0xFFFF, true);
          helperDv.setUint16(off + 10, h.flags & 0xFFFF, true);
          helperDv.setUint32(off + 12, 0, true);
        }
      }

      if (ivarBytes > 0 && packed) {
        new BigUint64Array(memBuf, ivarPtr, packed.length).set(packed);
      } else if (ivarBytes > 0) {
        const ivarDv = new DataView(memBuf, ivarPtr, ivarBytes);
        for (let i = 0; i < ivars.length; i++) {
          const iv = ivars[i];
          const off = i * HEX_FIELD_IVAR_ENTRY_BYTES;
          ivarDv.setBigUint64(off + 0, BigInt.asUintN(64, iv.varVa), true);
          ivarDv.setBigInt64(off + 8, BigInt.asIntN(64, iv.constOffset), true);
        }
      }

      requireLiveMemory();
      const processed = ex.hex_verify_field_access_batch(
        codePtr,
        allocCodeLen >>> 0,
        reqPtr,
        chunkCount >>> 0,
        helperPtr,
        helpers.length >>> 0,
        ivarPtr,
        ivarCount >>> 0,
        outPtr,
        chunkCount >>> 0,
      ) >>> 0;

      // Refresh the buffer after growth, keeping the checked memory.
      requireLiveMemory();
      const outDv = new DataView(memory.buffer, outPtr, resBytes);
      for (let j = 0; j < chunkCount; j++) {
        if (j >= processed) {
          results[cursor + j] = makeUnavailableFieldVerifyResult('wasm-unavailable');
          if (!failureDetail) failureDetail = 'partial-processed';
          continue;
        }
        const off = j * HEX_FIELD_RES_BYTES;
        const getter = outDv.getUint8(off + 0) !== 0;
        const setter = outDv.getUint8(off + 1) !== 0;
        const exclusive = outDv.getUint8(off + 2) !== 0;
        const fromArgument = outDv.getUint8(off + 3) !== 0;
        const viaCode = outDv.getUint8(off + 4);
        const compCode = outDv.getUint8(off + 5);
        const rawSize = outDv.getUint16(off + 6, true);
        const otherOffsets = outDv.getUint32(off + 8, true);
        const insnsScanned = outDv.getUint32(off + 12, true);
        const rawMatchOff = outDv.getUint32(off + 16, true);
        const flags = outDv.getUint32(off + 20, true);
        const rawMatchVa = outDv.getBigUint64(off + 24, true);

        const mode = normTasks[cursor + j].mode;
        // Automatic callers evaluate the whole mode/slot matrix in hex_auto_accessor.
        const verified = opts?.deferFieldVerdict ? false : mode === HEX_FIELD_VERIFY_MODE.GETTER
          ? getter
          : mode === HEX_FIELD_VERIFY_MODE.SETTER
            ? setter
            : (getter || setter);

        results[cursor + j] = {
          verified,
          getter,
          setter,
          exclusive,
          fromArgument,
          measuredSize: rawSize > 0 ? rawSize : null,
          via: HEX_FIELD_VIA_NAMES[viaCode] ?? 'none',
          otherOffsets,
          completeness: HEX_FIELD_COMPLETENESS_NAMES[compCode] ?? 'unsupported',
          insnsScanned,
          matchInsnOff: rawMatchOff === HEX_FIELD_NO_MATCH_OFF ? null : rawMatchOff,
          matchVa: rawMatchOff === HEX_FIELD_NO_MATCH_OFF ? null : rawMatchVa,
          flags,
          engine: 'wasm',
          reason: null,
        };
      }
      recordWasmCall('field_access_verifier');
    } catch (err) {
      // #10194 ERR-R10-001 (tests/audit-9993-batch-report.test.mjs):
      // after a first-chunk trap, even resetting scratch would reenter
      // a retired engine. Keep successful earlier rows and fail the suffix.
      // REG-WASM-TRAP-STACK-CLEANUP (tests/audit-9993-batch-report.test.mjs):
      // stack exhaustion is a RangeError and corrupts the instance as well.
      trapped = isWasmTrapError(err);
      // REG-WASM-FIELD-OWNER (tests/audit-9993-batch-report.test.mjs):
      // an inner catch can replace A before this catch sees A's error.
      // Attribute it once to A so a delayed report cannot evict B.
      if (trapped) chunkEnd = normTasks.length;
      lastFailureReason = lastFailureReason || 'wasm-exception';
      recordBridgeFailure(ex, 'field_access_verifier:wasm_exception', err, memory);
      for (let i = cursor; i < chunkEnd; i++) {
        results[i] = makeUnavailableFieldVerifyResult('wasm-unavailable');
      }
      if (!failureDetail) failureDetail = 'wasm-exception';
    } finally {
      if (!trapped && !isRetiredEngine(ex) && !isRetiredWasmMemory(memory)) {
        try { ex.hex_engine_scratch_reset(); } catch (error) {
          recordBridgeFailure(ex, 'field_access_verifier:scratch_reset_failed', error, memory);
        }
      }
    }

    cursor = chunkEnd;
  }

  // #9993 B186–188: the consumer discards every row on !ok, so a
  // partially processed batch is still usable. Preserve its successful rows
  // and legacy reason, but expose the first failure through detail instead of
  // silently treating the suffix as complete (tests/audit-9993-batch-report.test.mjs).
  const allFailed = results.every((r) => !r || r.engine === 'none');
  return {
    ok: !allFailed,
    engine: allFailed ? 'none' : 'wasm',
    reason: lastFailureReason || (allFailed ? 'wasm-unavailable' : null),
    detail: failureDetail,
    results,
  };
}

/**
 * WO-4 Stage A (L5): Off-main-thread structural analysis RPC wrapper.
 */
export async function runWasmStructuralAnalysisAsync(opts = {}, rpcOpts = {}) {
  const client = rpcOpts.client || getSharedEngineClient();
  const res = await client.call('wasm.runStructuralAnalysis', {
    opts,
    binaryId: rpcOpts.binaryId ?? null,
  }, {
    signal: rpcOpts.signal ?? opts?.signal ?? null,
    budgetUnits: rpcOpts.budgetUnits ?? opts?.budgetUnits ?? Infinity,
    estimatedUnits: rpcOpts.estimatedUnits ?? 0,
    nonInterruptible: Boolean(rpcOpts.nonInterruptible),
  });
  return res;
}

/**
 * WO-4 Stage A (L5): Off-main-thread single WASM scanner RPC wrapper.
 */
export async function callWasmEngineAsync(fnName, fnArgs = [], rpcOpts = {}) {
  const client = rpcOpts.client || getSharedEngineClient();
  return client.call('wasm.call', {
    fnName,
    fnArgs,
    binaryId: rpcOpts.binaryId ?? null,
    binaryArgIndex: rpcOpts.binaryArgIndex ?? null,
  }, {
    signal: rpcOpts.signal ?? null,
    budgetUnits: rpcOpts.budgetUnits ?? Infinity,
    estimatedUnits: rpcOpts.estimatedUnits ?? 0,
    nonInterruptible: Boolean(rpcOpts.nonInterruptible),
  });
}
