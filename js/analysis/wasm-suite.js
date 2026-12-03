/**
 * Unified facade for the 8 C++20/WASM static structural analysis engines.
 * Provides direct exports for every engine plus `runWasmStructuralAnalysis`
 * for whole-binary / call-graph structural scans.
 */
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
import { linkWasmStructuralHints, normalizeFunctions } from './wasm-xref-linker.js';
import { resolveStrippedCxxRtti } from './cxx/stripped-rtti-resolver.js';
import { resolveVtableRefOwners } from './cxx/vtable-ref-resolver.js';
import { resolveStrippedObjcMethods } from './apple/objc-method-resolver.js';
import { normalizeUnifiedMetadata } from './apple/unified-metadata-normalizer.js';
import { buildVirtualFolderTree } from './virtual-tree.js';
import { buildSemanticNames } from './semantic-namer.js';
import { aggregateClassFields } from './cxx/class-field-aggregator.js';
import { classifyTinyFunctions } from './tiny-func-classifier.js';
import { discoverCocitationHubClusters } from './cocitation-clusters.js';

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
  linkWasmStructuralHints,
  normalizeFunctions,
  resolveStrippedCxxRtti,
  resolveVtableRefOwners,
  resolveStrippedObjcMethods,
  normalizeUnifiedMetadata,
  buildVirtualFolderTree,
  buildSemanticNames,
  aggregateClassFields,
  classifyTinyFunctions,
  discoverCocitationHubClusters,
};

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const MAX_SAFE_BI = 9007199254740991n;
const U32_SCALE = 4294967296;
const MAX_SAFE_HI = 0x1fffff; // 2^53 - 1 => hi <= 0x1fffff
const CALLEE_LIMIT = 200;

function toBigIntOrNull(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') {
    return Number.isSafeInteger(v) ? BigInt(v) : null;
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    try { return BigInt(s); } catch { return null; }
  }
  return null;
}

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

function isSortedUniqueU32(u32, n) {
  let prevLo = u32[0];
  let prevHi = u32[1];
  for (let i = 1; i < n; i++) {
    const i2 = i << 1;
    const lo = u32[i2];
    const hi = u32[i2 + 1];
    if (hi < prevHi || (hi === prevHi && lo <= prevLo)) return false;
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

    if (cEnd - cStart <= CALLEE_LIMIT) {
      for (let k = cStart; k < cEnd; k++) {
        const k2 = k << 1;
        if (ctU32[k2 + 1] === minHi) {
          const toLo = ctU32[k2];
          if (toLo >= minLo && toLo <= maxLo) {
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
    } else {
      // Exact ProgramIndex.calleesOf(..., 200) parity for functions with >200 call sites.
      const seenAll = new Set();
      for (let k = cStart; k < cEnd; k++) {
        const k2 = k << 1;
        const toLo = ctU32[k2];
        const toHi = ctU32[k2 + 1];
        const seenKey = toHi <= MAX_SAFE_HI ? (toHi * U32_SCALE + toLo) : callTo[k];
        if (seenAll.has(seenKey)) continue;
        if (seenAll.size >= CALLEE_LIMIT) continue;
        seenAll.add(seenKey);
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
  }

  return {
    edgeSrc: edgeCount === edgeCap ? edgeSrcBuf : edgeSrcBuf.slice(0, edgeCount),
    edgeDst: edgeCount === edgeCap ? edgeDstBuf : edgeDstBuf.slice(0, edgeCount),
  };
}

function mergeCallsGeneral(
  nodes,
  numNodes,
  program,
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
  progSym,
  directSymMatch,
  hasExplicitEnds,
  regionBounds,
  regLen,
  b0,
  fbRegEnd,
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
      const nextStart = u + 1 < numNodes ? nodes[u + 1] : null;
      if (nextStart != null && (regEnd == null || nextStart <= regEnd)) {
        end = nextStart;
      } else if (regEnd != null && regEnd > start) {
        end = regEnd;
      }
    }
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
    if (cEnd - cStart <= CALLEE_LIMIT) {
      for (let k = cStart; k < cEnd; k++) {
        const to = callTo[k];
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
    } else {
      // Exact ProgramIndex.calleesOf(..., 200) parity for functions with >200 call sites.
      const seenAll = new Set();
      for (let k = cStart; k < cEnd; k++) {
        const to = callTo[k];
        if (seenAll.has(to)) continue;
        if (seenAll.size >= CALLEE_LIMIT) continue;
        seenAll.add(to);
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
  }

  return {
    edgeSrc: edgeCount === edgeCap ? edgeSrcBuf : edgeSrcBuf.slice(0, edgeCount),
    edgeDst: edgeCount === edgeCap ? edgeDstBuf : edgeDstBuf.slice(0, edgeCount),
  };
}

function extractCallGraphFromProgram(program, symbols) {
  if (!program || typeof program.calleesOf !== 'function') return null;
  const limit = 262144;
  let nodes = null;
  let nodesMatchSymbolsFuncs = false;
  let funcsU32 = null;

  if (symbols && symbols.funcs && typeof symbols.funcs.length === 'number') {
    // Production SymbolIndex stores sorted function addresses in BigUint64Array `symbols.funcs`.
    const funcs = symbols.funcs;
    const n = Math.min(funcs.length, limit);
    if (funcs instanceof BigUint64Array) {
      if (n === 0) return null;
      let sortedUnique = true;
      if (IS_LITTLE_ENDIAN) {
        const u32 = new Uint32Array(funcs.buffer, funcs.byteOffset, n * 2);
        sortedUnique = isSortedUniqueU32(u32, n);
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
    const uniqueSet = new Set(funcAddrs);
    nodes = Array.from(uniqueSet);
    nodes.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
  }

  const numNodes = nodes.length;
  if (numNodes === 0) return null;

  // Fast 1-pass 2-pointer merge for ProgramIndex with sorted BigUint64Array callFrom/callTo.
  const callFrom = program.callFrom;
  const callTo = program.callTo;
  const canUseFastCallMerge = (
    callFrom instanceof BigUint64Array
    && callTo instanceof BigUint64Array
    && callFrom.length === callTo.length
    && (typeof program.functionRange !== 'function' || Array.isArray(program._regionBounds))
  );

  if (canUseFastCallMerge) {
    const callLen = typeof program.callCount === 'number'
      ? Math.min(program.callCount, callFrom.length, callTo.length)
      : callFrom.length;
    if (callLen === 0) {
      return {
        numNodes,
        nodes,
        edgeSrc: new Uint32Array(0),
        edgeDst: new Uint32Array(0),
      };
    }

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

    if (
      useInt32Hash
      && sameNodeHi
      && funcsU32 !== null
      && IS_LITTLE_ENDIAN
      && !hasExplicitEnds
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
        );
        return { numNodes, nodes, edgeSrc, edgeDst };
      }
    }

    const { edgeSrc, edgeDst } = mergeCallsGeneral(
      nodes,
      numNodes,
      program,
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
      progSym,
      directSymMatch,
      hasExplicitEnds,
      regionBounds,
      regLen,
      b0,
      fbRegEnd,
    );
    return { numNodes, nodes, edgeSrc, edgeDst };
  }

  // Fallback path for mock programs without BigUint64Array callFrom/callTo.
  const addrToIdx = new Map();
  for (let i = 0; i < numNodes; i++) addrToIdx.set(nodes[i], i);

  const srcList = [];
  const dstList = [];
  for (let u = 0; u < numNodes; u++) {
    const range = typeof program.functionRange === 'function' ? program.functionRange(nodes[u]) : null;
    let end = toBigIntOrNull(range?.end);
    const regStart = toBigIntOrNull(range?.region?.vmAddr);
    const regSize = toBigIntOrNull(range?.region?.size);
    const regEnd = regStart != null && regSize != null && regSize > 0n ? regStart + regSize : null;
    if (end == null || end <= nodes[u]) {
      const nextStart = u + 1 < numNodes ? nodes[u + 1] : null;
      if (nextStart != null && (regEnd == null || nextStart <= regEnd)) {
        end = nextStart;
      } else if (regEnd != null && regEnd > nodes[u]) {
        end = regEnd;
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
      const v = addrToIdx.get(ca);
      if (v !== undefined) {
        srcList.push(u);
        dstList.push(v);
      }
    }
  }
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
 * @param {object} [opts]
 * @returns {object}
 */
export function runWasmStructuralAnalysis(opts = {}) {
  const o = opts || {};
  const arch = o.arch || 'arm64';
  const common = {};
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
    const cg = extractCallGraphFromProgram(o.program, o.symbols);
    if (cg && cg.numNodes > 0) {
      const metrics = analyzeCallGraphMetrics(cg.numNodes, cg.edgeSrc, cg.edgeDst, common);
      const summary = summarizeCallGraphRoles(metrics.role);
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
      const rtti = resolveStrippedCxxRtti({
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
  const normalizedFns = fnSource ? normalizeFunctions(fnSource, derivedTextHi) : [];

  if (
    out.cxxRtti
    && Array.isArray(out.cxxRtti.classes)
    && out.cxxRtti.classes.length > 0
    && normalizedFns.length > 0
    && (o.codeBytes instanceof Uint8Array || objcSwiftImg)
  ) {
    try {
      const vtRef = resolveVtableRefOwners({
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
      out.vtableRefOwners = null;
      if (typeof o.onError === 'function') o.onError('vtableRefOwners', err);
    }
  }

  let effectiveObjcModel = objcModel;
  if (!effectiveObjcModel && objcSwiftImg && Array.isArray(objcSwiftImg.sections) && objcSwiftImg.bytes instanceof Uint8Array) {
    try {
      const objcRes = resolveStrippedObjcMethods({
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
      out.objcMethods = null;
      if (typeof o.onError === 'function') o.onError('objcMethods', err);
    }
  }

  if (out.cxxRtti || out.objcSwift || effectiveObjcModel || swiftModel) {
    try {
      const unified = normalizeUnifiedMetadata({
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
      out.unifiedMetadata = null;
      if (typeof o.onError === 'function') o.onError('unifiedMetadata', err);
    }
  }

  if (fnSource && (out.vtables || out.constTables || out.cxxRtti)) {
    try {
      const links = linkWasmStructuralHints({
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
      out.xrefLinks = null;
      if (typeof o.onError === 'function') o.onError('xrefLinks', err);
    }
  }

  if (normalizedFns.length > 0 && o.codeBytes instanceof Uint8Array && xrefTextVa != null) {
    try {
      const tiny = classifyTinyFunctions({
        functions: normalizedFns,
        codeBytes: o.codeBytes,
        textVa: xrefTextVa,
        arch: arch || 'arm64',
      });
      if (tiny && tiny.byAddress && tiny.byAddress.size > 0) {
        out.tinyFunctions = tiny;
      }
    } catch (err) {
      out.tinyFunctions = null;
      if (typeof o.onError === 'function') o.onError('tinyFunctions', err);
    }
  }

  if (o.program && out.cxxRtti) {
    try {
      const cc = discoverCocitationHubClusters({ program: o.program, cxxRtti: out.cxxRtti });
      if (cc && cc.clusters.length > 0) {
        out.cocitationClusters = cc;
      }
    } catch (err) {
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
      const tree = buildVirtualFolderTree({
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
      const names = buildSemanticNames({
        virtualTree: out.virtualTree,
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
      const fields = aggregateClassFields({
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
      out.classFields = null;
      if (typeof o.onError === 'function') o.onError('classFields', err);
    }
  }

  return out;
}
