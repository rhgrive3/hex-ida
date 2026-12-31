/*
 * Shared Capstone-free ARM64 scan core for parallel scan workers and Node VM
 * equivalence tests.
 *
 * Classic-script IIFE shape on purpose (loaded via importScripts in
 * js/scan-worker.js) while remaining valid under ESM-goal strict parsing
 * (new vm.SourceTextModule in tests/check.mjs).
 */
(function (global) {
  'use strict';

  const STREAM_SCAN_BLOCK = 4 * 1024 * 1024;
  // REG-INTERACTIVE-GRAPH (tests/interactive-graph.test.mjs): checkpoint
  // only between owned pages. No borrowed WASM views survive the wait.
  const INDEX_PAGE = 256 * 1024;
  let paused = false;
  const waiters = new Set();
  function setIndexPaused(value) {
    paused = value;
    wakeIndex();
  }
  function wakeIndex() {
    for (const resolve of waiters) resolve();
    waiters.clear();
  }
  async function indexCheckpoint(isCancelled) {
    while (paused && !isCancelled?.()) await new Promise(resolve => waiters.add(resolve));
  }

  const PAIR_WINDOW = Number.MAX_SAFE_INTEGER;
  const MAX_EDGES = 8_000_000;
  const MAX_REFS = 8_000_000;
  const MAX_KIND_WORDS = 16 * 1024 * 1024;
  const CHUNK_EDGES_INITIAL = 16_384;
  const MAX_SHAPE_EVENTS = 200_000;
  const CHUNK_SHAPES_INITIAL = 4_096;
  const PROGRAM_INDEX_BUDGET_BYTES =
    (global.HexWorkerBudget && global.HexWorkerBudget.PROGRAM_INDEX_BYTES) ||
    (96 * 1024 * 1024);

  const SHAPE_DECREASE = 1;
  const SHAPE_INCREASE = 2;
  const SHAPE_CLAMP = 4;
  const SHAPE_CROSS = 8;
  const SHAPE_SCALED = 16;
  const SHAPE_ATOMIC_RMW = 32;

  const AMT_NONE = 0;
  const AMT_FIELD = 1;
  const AMT_IMM = 2;
  const AMT_CALL = 3;

  function buildWritesLowReg(Words) {
    const K = Words.KIND;
    const t = new Uint8Array(64).fill(1);
    for (const k of [
      K.NOP, K.CONDBR, K.CMP, K.BRANCH, K.CALL, K.INDCALL, K.RET,
      K.STORE, K.SYS, K.TRAP,
    ]) {
      t[k] = 0;
    }
    return t;
  }

  const WRITES_LOW_REG = global.Words ? buildWritesLowReg(global.Words) : null;

  function resolveWords(ctx) {
    const Words = (ctx && ctx.words) || global.Words;
    if (!Words || !Words.KIND) throw new Error('HexScanCore requires Words');
    return Words;
  }

  function resolveWritesLowReg(Words) {
    if (Words === global.Words && WRITES_LOW_REG) return WRITES_LOW_REG;
    return buildWritesLowReg(Words);
  }

  function canonicalProgramKind(w, fastKind, wordsObj) {
    const Words = wordsObj || global.Words;
    const K = Words.KIND;
    const u = w >>> 0;
    if (u === 0) return K.TRAP;
    if (((u & 0x7f20001f) >>> 0) === 0x6a20001f) return K.LOGIC;
    if (((u & 0x7f800000) >>> 0) === 0x13800000) return K.SHIFT;
    if (((u & 0x5f200000) >>> 0) === 0x1e000000) return K.FCONV;
    if (((u & 0xff3fe000) >>> 0) === 0x04000000) return K.ARITH;
    return fastKind === K.LITERAL ? K.LOAD : fastKind;
  }

  function inSortedRanges(addr, sortedRanges) {
    if (!sortedRanges || sortedRanges.length === 0) return false;
    let lo = 0;
    let hi = sortedRanges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const r = sortedRanges[mid];
      if (addr < r.start) {
        hi = mid - 1;
      } else if (addr >= r.end) {
        lo = mid + 1;
      } else {
        return true;
      }
    }
    return false;
  }

  function normalizeSortedRanges(ranges) {
    if (!ranges || ranges.length === 0) return [];
    const out = [];
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      if (!r) continue;
      const start = typeof r.start === 'bigint' ? r.start : BigInt(r.start);
      const end = typeof r.end === 'bigint' ? r.end : BigInt(r.end);
      if (end > start) out.push({ start, end });
    }
    if (out.length <= 1) return out;
    out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : (a.end < b.end ? -1 : a.end > b.end ? 1 : 0)));
    const merged = [out[0]];
    for (let i = 1; i < out.length; i++) {
      const prev = merged[merged.length - 1];
      const cur = out[i];
      if (cur.start <= prev.end) {
        if (cur.end > prev.end) prev.end = cur.end;
      } else {
        merged.push(cur);
      }
    }
    return merged;
  }

  function normalizeFunctionStarts(functionStarts, lo, hi) {
    if (!functionStarts) return [];
    const out = [];
    const len = functionStarts.length;
    if (typeof len === 'number') {
      for (let i = 0; i < len; i++) {
        const raw = functionStarts[i];
        if (raw == null) continue;
        const v = typeof raw === 'bigint' ? raw : BigInt(raw);
        if (v >= lo && v < hi) out.push(v);
      }
    } else {
      for (const raw of functionStarts) {
        if (raw == null) continue;
        const v = typeof raw === 'bigint' ? raw : BigInt(raw);
        if (v >= lo && v < hi) out.push(v);
      }
    }
    if (out.length > 1) {
      let sorted = true;
      for (let i = 1; i < out.length; i++) {
        if (out[i] < out[i - 1]) { sorted = false; break; }
      }
      if (!sorted) out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    return out;
  }

  function createYielder(intervalMs = 16) {
    const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? () => performance.now()
      : () => Date.now();
    let last = now();
    return async function maybeYield() {
      const t = now();
      if (t - last < intervalMs) return;
      await new Promise((resolve) => setTimeout(resolve, 0));
      last = now();
    };
  }

  async function readFileBlock(file, fileOffset, pos, length) {
    const start = Number(fileOffset) + pos;
    const fileSize = Number(file.size ?? 0);
    if (length <= 0 || start < 0 || start >= fileSize) return new Uint8Array(0);
    const end = Math.min(start + length, fileSize);
    if (end <= start) return new Uint8Array(0);
    const buf = await file.slice(start, end).arrayBuffer();
    return new Uint8Array(buf);
  }

  function noteLoopProvenanceState(word, kind, pc, lastWrite, values, Words, writesLowReg) {
    const write = (reg, value = null, record = true) => {
      const r = Number(reg);
      if (!Number.isInteger(r) || r < 0 || r >= 32) return;
      if (values) values[r] = value == null ? null : value;
      if (record) lastWrite[r] = pc;
    };
    const unknown = (reg, record = true) => write(reg, null, record);

    const K = Words.KIND;
    if (kind === K.CALL || kind === K.INDCALL) {
      for (let reg = 0; reg <= 18; reg++) unknown(reg);
      unknown(30);
      return;
    }

    // REG-PAC-PROVENANCE (scan-parallel-equivalence.test.mjs):
    // PACIA1716 inside a loop invalidates the previous X17 page.
    if (kind === K.SYS) {
      const dest = Words.pauthDestination(word);
      if (dest < 31) unknown(dest);
      return;
    }
    const rel = Words.pcRelTarget(word, pc);
    if (rel) { if (rel.reg !== 31) write(rel.reg, rel.value); return; }

    const pair = Words.pairedOffset(word);
    if (pair) {
      // REG-PRFM-PRFOP (#10130, scan-parallel-equivalence): PRFM [x1] uses prfop, not a GP destination.
      if (!pair.load && !pair.store && !pair.prefetch) {
        const value = values && values[pair.rn] != null ? values[pair.rn] + pair.imm : null;
        // ARM64-R2-D6-001: ADD X1,X1,#1 invalidates X1 even without a known
        // start address (scan-parallel-equivalence.test.mjs).
        write(pair.rd, value, pair.rd !== pair.rn || pair.imm !== 0n);
      } else if (pair.load && pair.gpDest !== false) {
        unknown(pair.rd);
      }
      return;
    }

    if (kind === K.LITERAL) { if (!Words.writesFpDestination(word, kind)) unknown(word & 0x1f); return; }

    const mem = Words.memoryAccess(word);
    if (mem) {
      if (mem.load && !mem.vector && !mem.prefetch) {
        unknown(mem.reg);
        if (mem.pair && mem.reg2 != null) unknown(mem.reg2);
      }
      if (mem.statusReg != null) unknown(mem.statusReg);
      if ((mem.mode === 'pre' || mem.mode === 'post')) unknown(mem.base); // REG-LOOP-KILL-VECTOR-BASE
      return;
    }

    if (Words.writesFpDestination(word, kind)) return;
    if (writesLowReg[kind]) unknown(word & 0x1f);
  }

  // REG-STAGE1-BATCH (scan-parallel-equivalence): only iterate sparse
  // boundaries and branch events in JS. A header survives a batch boundary
  // only if a later edge still needs it. Never share state between jobs.
  function createLoopScan(bridge, regionVm, ranges, lastEdge, edgeTargets, entries, fullDecode, autoWasm) {
    const state = new Uint32Array(100);
    const headers = new Map();
    const targets = Uint32Array.from(lastEdge.keys()).sort();
    const sources = edgeTargets.entries();
    let next = sources.next();
    let targetIndex = 0;
    let range = 0;
    return function scanLoops(words, pos, cancelled) {
      for (let first = 0; first < words.length; first += 8192) {
        if (cancelled?.()) return false;
        const part = words.subarray(first, first + 8192);
        const lo = pos + first * 4, hi = lo + part.byteLength;
        while (range < ranges.length && ranges[range].end <= lo) range++;
        if (range === ranges.length || ranges[range].start >= hi) continue;
        // REG-STAGE1-LIVE. Send sparse page events, plus only the older
        // headers referenced on this page. WASM joins checks to saves,
        // builds per-word marks and compacts survivors in encounter order.
        let stop = range;
        while (stop < ranges.length && ranges[stop].start < hi) ++stop;
        const checks = [], prior = new Set();
        while (!next.done && next.value[0] < hi) {
          const [source, target] = next.value;
          checks.push(source, target);
          if (target < lo) prior.add(target);
          next = sources.next();
        }
        const imported = Uint32Array.from(prior).sort();
        const start = targetIndex;
        while (targetIndex < targets.length && targets[targetIndex] < hi) ++targetIndex;
        const slots = imported.length + targetIndex - start;
        const page = new Uint32Array(2 + 2 * (stop - range + slots) + checks.length);
        page[0] = stop - range;
        page[1] = imported.length;
        let at = 2;
        for (let r = range; r < stop; ++r) {
          page[at++] = ranges[r].start;
          page[at++] = ranges[r].end;
        }
        const incoming = new Uint32Array(68 * imported.length);
        for (let i = 0; i < slots; ++i) {
          const target = i < imported.length ? imported[i] : targets[start + i - imported.length];
          page[at++] = target;
          page[at++] = lastEdge.get(target);
          if (i < imported.length) {
            const header = headers.get(target);
            if (!header) return false;
            incoming.set(header, 68 * i);
            headers.delete(target);
          }
        }
        page.set(checks, at);
        const result = bridge.wasmScanArm64LoopKills(part, regionVm, lo, page, state, incoming,
          checks.length / 2, fullDecode, autoWasm, slots);
        if (!result || result.masks?.length !== checks.length / 2) return false;
        // REG-STAGE1-SNAPSHOT: a previous page's mask must survive later checks.
        for (const header of result.live) headers.set(header[66], header);
        const { masks } = result;
        for (let i = 0; i < masks.length; ++i) {
          if (!masks[i]) continue;
          const pc = regionVm + BigInt(checks[2*i+1]);
          entries.set(pc, autoWasm ? masks[i] : ((entries.get(pc) || 0) | masks[i]) >>> 0);
        }
      }
      return true;
    };
  }

  async function scanStage1Chunk(ctx) {
    const Words = resolveWords(ctx);
    const writesLowReg = resolveWritesLowReg(Words);
    const region = ctx.region;
    const regionVm = BigInt(region.vmAddr);
    const regionSize = BigInt(region.size);
    const regionFileOffset = BigInt(region.fileOffset);
    const regionEndVm = regionVm + regionSize;
    const chunkStart = Math.max(0, Math.floor(Number(ctx.chunkStart) || 0));
    const chunkEnd = Math.max(chunkStart, Math.min(Number(regionSize), Math.floor(Number(ctx.chunkEnd) || 0)));
    const chunkLen = chunkEnd - chunkStart;
    const pass1Budget = Math.floor(chunkLen * 0.8);
    const pass2Budget = chunkLen - pass1Budget;
    const chunkStartVm = regionVm + BigInt(chunkStart);
    const chunkEndVm = regionVm + BigInt(chunkEnd);
    const fnStarts = normalizeFunctionStarts(ctx.functionStarts, chunkStartVm, chunkEndVm);
    const isCancelled = typeof ctx.isCancelled === 'function' ? ctx.isCancelled : null;
    const onProgress = typeof ctx.onProgress === 'function' ? ctx.onProgress : null;
    let lastProgressDone = -1;
    const reportProgress = (done, hits) => {
      if (!onProgress) return;
      const clamped = Math.max(lastProgressDone < 0 ? 0 : lastProgressDone, Math.min(chunkLen, done));
      if (clamped === lastProgressDone) return;
      lastProgressDone = clamped;
      onProgress(clamped, chunkLen, hits);
    };
    const readBlock = typeof ctx.readBlock === 'function'
      ? ctx.readBlock
      : (pos, len) => readFileBlock(ctx.file, regionFileOffset, pos, len);
    const maybeYield = createYielder(16);

    const fnOffsets = [];
    for (let i = 0; i < fnStarts.length; i++) {
      // Coalesce adjacent duplicate wire keys to bound a 64K-word page
      // to 262144 byte positions plus its two neighboring boundaries.
      if (!ctx.autoWasm || !i || fnStarts[i] !== fnStarts[i - 1]) fnOffsets.push(Number(fnStarts[i] - regionVm));
    }
    const activeFuncs = fnOffsets.length > 0 ? new Uint8Array(fnOffsets.length + 1) : null;

    const edgeTargets = new Map();
    const lastEdge = new Map();
    const crossChunkForwardSet = new Set();

    let nextFunctionStart = 0;
    let currentFuncStartOff = -1;
    let currentFuncBucket = 0;
    let pos = chunkStart;

    function addBackwardEdge(byteOff, targetOff) {
      while (nextFunctionStart < fnOffsets.length && fnOffsets[nextFunctionStart] <= byteOff) {
        currentFuncStartOff = fnOffsets[nextFunctionStart++];
        currentFuncBucket = nextFunctionStart;
      }
      if (targetOff < currentFuncStartOff) return;
      edgeTargets.set(byteOff, targetOff);
      lastEdge.set(targetOff, byteOff);
      if (activeFuncs) activeFuncs[currentFuncBucket] = 1;
    }

    // REG-STAGE1-OWNERS: send the boundary immediately before and after
    // each page too. The engine returns only admitted edges and newly
    // activated ranges. No scratch view survives a yield.
    const nativeRanges = [];
    let functionPage = 0;
    function acceptNativeEdges(edges, lo, hi) {
      if (!edges.length) return;
      while (functionPage < fnOffsets.length && fnOffsets[functionPage] < lo) functionPage++;
      const first = Math.max(0, functionPage - 1);
      let end = functionPage;
      while (end < fnOffsets.length && fnOffsets[end] < hi) end++;
      if (end < fnOffsets.length) end++;
      const count = edges.length / 2;
      const data = new Uint32Array(2 + end - first + 4 * count);
      data[0] = chunkStart;
      data[1] = nativeRanges.at(-1)?.start ?? 0xffffffff;
      for (let i = first; i < end; ++i) data[2 + i - first] = fnOffsets[i];
      for (let i = 0, j = 2 + end - first; i < edges.length; i += 2, j += 4) {
        data[j] = edges[i];
        data[j + 1] = edges[i + 1];
      }
      const rows = ctx.bridge.wasmDiscoveryDecisions?.(data, 22, count, 9, end - first, chunkEnd);
      if (!rows || rows.length % 4 || rows.length > count * 4) {
        throw new Error('AUTO_WASM_REQUIRED: loop_owners');
      }
      for (let i = 0; i < rows.length; i += 4) {
        const source = rows[i], target = rows[i + 1], start = rows[i + 2];
        if (start === 0xffffffff) crossChunkForwardSet.add(regionVm + BigInt(target));
        else {
          edgeTargets.set(source, target);
          lastEdge.set(target, source);
          if (rows[i + 3]) nativeRanges.push({start, end:rows[i + 3]});
        }
      }
    }

    const branchKinds = Words.KIND;
    let useNative = !ctx.words && !!ctx.bridge?.wasmScanArm64Branches;
    // Pass 1: fast 32-bit bitmask pre-filter collecting local backward loop edges
    // AND cross-chunk forward branch/call targets (~98% non-branch words skipped
    // without BigInt allocation).
    while (pos < chunkEnd) {
      if (ctx.background) await indexCheckpoint(isCancelled);
      if (isCancelled?.()) return { cancelled:true, __transfer:[] };
      const want = Math.min(ctx.background ? INDEX_PAGE : STREAM_SCAN_BLOCK, chunkEnd - pos);
      const blk = await readBlock(pos, want);
      if (isCancelled?.()) return { cancelled:true, __transfer:[] };
      if (blk.length < 4) break;
      const count = Math.floor(blk.length / 4);
      let decoded = 0;
      if (useNative) {
        const bytes = blk.byteOffset % 4 ? new Uint8Array(blk) : blk;
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, count);
        while (decoded < count) {
          if (isCancelled?.()) return { cancelled:true, __transfer:[] };
          const part = words.subarray(decoded, decoded + 65536);
          const edges = ctx.bridge.wasmScanArm64Branches(part, regionVm, pos + decoded * 4,
            chunkStart, chunkEnd, Number(regionSize));
          if (!edges) { useNative = false; break; }
          if (ctx.autoWasm) {
            const offset = pos + decoded * 4;
            acceptNativeEdges(edges, offset, offset + part.byteLength);
          } else for (let e = 0; e < edges.length; e += 2) {
            const byteOff = edges[e], targetOff = edges[e + 1];
            if (targetOff >= chunkEnd) crossChunkForwardSet.add(regionVm + BigInt(targetOff));
            else addBackwardEdge(byteOff, targetOff);
          }
          decoded += part.length;
        }
      }
      // REG-AUTO-SCAN-STRICT: a declined batch must not commit a native
      // prefix and then classify the rest with the JS oracle.
      if (ctx.autoWasm && decoded !== count) throw new Error('AUTO_WASM_REQUIRED: branches');
      const dv = new DataView(blk.buffer, blk.byteOffset, count * 4);
      const tags = decoded || blk.byteOffset % 4 ? null : ctx.bridge?.wasmClassifyArm64Batch?.(
        new Uint32Array(blk.buffer, blk.byteOffset, count));
      for (let i = decoded; i < count; i++) {
        // BR is indirect and shares the BRANCH tag with B. Validate the
        // immediate form below before routing an edge into another chunk.
        if (tags && tags[i] !== branchKinds.CONDBR && tags[i] !== branchKinds.BRANCH
            && tags[i] !== branchKinds.CALL) continue;
        const word = dv.getUint32(i * 4, true);
        let branchKind = 0; // 1 = cond, 2 = branch, 3 = call
        if (Words.isCondBranch(word)) branchKind = 1;
        else if (Words.isBranchImm(word)) branchKind = 2;
        else if (Words.isCallImm(word)) branchKind = 3;
        else continue;

        const byteOff = pos + i * 4;
        const pc = regionVm + BigInt(byteOff);
        if (branchKind !== 3) {
          const target = branchKind === 1 ? Words.condBranchTarget(word, pc) : Words.branchImm26(word, pc);
          if (target != null) {
            if (target >= chunkStartVm && target <= pc) {
              addBackwardEdge(byteOff, Number(target - regionVm));
            } else if (target > pc + 4n && target >= chunkEndVm && target < regionEndVm) {
              crossChunkForwardSet.add(target);
            }
          }
        } else {
          const target = Words.branchImm26(word, pc);
          if (target != null && target > pc + 4n && target >= chunkEndVm && target < regionEndVm) {
            crossChunkForwardSet.add(target);
          }
        }
      }
      pos += count * 4;
      if (onProgress) {
        const p1Done = chunkLen > 0
          ? Math.min(pass1Budget, Math.floor(((pos - chunkStart) / chunkLen) * pass1Budget))
          : 0;
        reportProgress(p1Done, lastEdge.size + crossChunkForwardSet.size);
      }
      if (count * 4 < want) break;
      await maybeYield();
    }

    // Pass 2: compute local loop kills ONLY for functions containing backward targets.
    const entries = new Map();
    if (lastEdge.size > 0) {
      const alignUpInChunk = (off) => {
        const rel = off - chunkStart;
        if (rel <= 0) return chunkStart;
        const rem = rel % 4;
        return rem === 0 ? off : off + (4 - rem);
      };
      const activeRanges = nativeRanges;
      if (!ctx.autoWasm && activeFuncs) {
        for (let b = 0; b < activeFuncs.length; b++) {
          if (!activeFuncs[b]) continue;
          const rawStart = b === 0 ? chunkStart : fnOffsets[b - 1];
          const rawEnd = b < fnOffsets.length ? fnOffsets[b] : chunkEnd;
          const start = alignUpInChunk(rawStart);
          const end = Math.min(chunkEnd, alignUpInChunk(rawEnd));
          if (start < end) activeRanges.push({ start, end });
        }
      } else if (!ctx.autoWasm) {
        activeRanges.push({ start: chunkStart, end: chunkEnd });
      }

      const scanLoops = useNative && ctx.bridge?.wasmScanArm64LoopKills
        ? createLoopScan(ctx.bridge, regionVm, activeRanges, lastEdge, edgeTargets, entries, Words.isExplicitWasmMode?.(), ctx.autoWasm) : null;
      if (ctx.autoWasm && !scanLoops) throw new Error('AUTO_WASM_REQUIRED: loop_kills');
      const K = Words.KIND;
      const values = new Array(32).fill(null);
      const lastWrite = new Float64Array(32);
      lastWrite.fill(-1);
      const targetValues = new Map();
      let rangeIdx = 0;
      pos = chunkStart;

      while (pos < chunkEnd && rangeIdx < activeRanges.length) {
        if (ctx.background) await indexCheckpoint(isCancelled);
        if (isCancelled?.()) return { cancelled:true, __transfer:[] };
        const want = Math.min(ctx.background ? INDEX_PAGE : STREAM_SCAN_BLOCK, chunkEnd - pos);
        while (rangeIdx < activeRanges.length && activeRanges[rangeIdx].end <= pos) rangeIdx++;
        if (rangeIdx >= activeRanges.length) break;
        if (activeRanges[rangeIdx].start >= pos + want) {
          pos += want;
          if (onProgress) {
            const p2Done = chunkLen > 0
              ? Math.min(chunkLen, pass1Budget + Math.floor(((pos - chunkStart) / chunkLen) * pass2Budget))
              : chunkLen;
            reportProgress(p2Done, entries.size + crossChunkForwardSet.size);
          }
          continue;
        }

        const blk = await readBlock(pos, want);
        if (isCancelled?.()) return { cancelled:true, __transfer:[] };
        if (blk.length < 4) break;
        const count = Math.floor(blk.length / 4);
        const blockEnd = pos + count * 4;
        if (scanLoops) {
          const bytes = blk.byteOffset % 4 ? new Uint8Array(blk) : blk;
          if (!scanLoops(new Uint32Array(bytes.buffer, bytes.byteOffset, count), pos, isCancelled)) {
            if (isCancelled?.()) return { cancelled:true, __transfer:[] };
            if (ctx.autoWasm) throw new Error('AUTO_WASM_REQUIRED: loop_kills');
            // A failed batch cannot be resumed from the middle of a loop.
            // Replay with normalized starts (the input may be a generator).
            return scanStage1Chunk({ ...ctx, bridge:null, functionStarts:fnStarts,
              onProgress:(done, all, hits) => reportProgress(done, hits) });
          }
          while (rangeIdx < activeRanges.length && activeRanges[rangeIdx].end <= blockEnd) rangeIdx++;
        }
        const dv = new DataView(blk.buffer, blk.byteOffset, count * 4);

        while (!scanLoops && rangeIdx < activeRanges.length && activeRanges[rangeIdx].start < blockEnd) {
          const seg = activeRanges[rangeIdx];
          const lo = seg.start > pos ? seg.start : pos;
          const hi = seg.end < blockEnd ? seg.end : blockEnd;
          if (lo === seg.start) {
            values.fill(null);
            lastWrite.fill(-1);
            targetValues.clear();
          }
          for (let byteOff = lo; byteOff < hi; byteOff += 4) {
            const word = dv.getUint32(byteOff - pos, true);
            if (lastEdge.has(byteOff)) targetValues.set(byteOff, values.slice());

            const kind = Words.classifyWord(word);
            if (kind === K.CALL || kind === K.INDCALL) {
              for (let reg = 0; reg <= 18; reg++) { values[reg] = null; lastWrite[reg] = byteOff; }
              values[30] = null;
              lastWrite[30] = byteOff;
            } else if (kind === K.SYS) {
              // REG-PAC-PROVENANCE: the loop prepass must record X17 as
              // written by PACIA1716 before a backward B.cond.
              noteLoopProvenanceState(word, kind, byteOff, lastWrite, values, Words, writesLowReg);
            } else if ((word & 0x1f000000) === 0x10000000) {
              const rel = Words.pcRelTarget(word, regionVm + BigInt(byteOff));
              if (rel) {
                const r = rel.reg;
                if (r >= 0 && r < 31) { values[r] = rel.value; lastWrite[r] = byteOff; }
              }
            } else {
              const pair = Words.pairedOffset(word);
              if (pair) {
                // REG-PRFM-PRFOP (#10130, scan-parallel-equivalence): PRFM [x1] uses prfop, not a GP destination.
                if (!pair.load && !pair.store && !pair.prefetch) {
                  const r = pair.rd;
                  if (r >= 0 && r < 32) {
                    const rnVal = values[pair.rn];
                    values[r] = rnVal != null ? rnVal + pair.imm : null;
                    // Same self-add rule as noteLoopProvenanceState (ARM64-R2-D6-001).
                    if (r !== pair.rn || pair.imm !== 0n) lastWrite[r] = byteOff;
                  }
                } else if (pair.load && pair.gpDest !== false) {
                  const r = pair.rd;
                  if (r >= 0 && r < 32) { values[r] = null; lastWrite[r] = byteOff; }
                }
              } else if (kind === K.LITERAL) {
                if (!Words.writesFpDestination(word, kind)) {
                  const r = word & 0x1f;
                  values[r] = null;
                  lastWrite[r] = byteOff;
                }
              } else {
                const mem = Words.memoryAccess(word);
                if (mem) {
                  if (mem.load && !mem.vector && !mem.prefetch) {
                    const r = mem.reg;
                    if (r >= 0 && r < 32) { values[r] = null; lastWrite[r] = byteOff; }
                    if (mem.pair && mem.reg2 != null) {
                      const r2 = mem.reg2;
                      if (r2 >= 0 && r2 < 32) { values[r2] = null; lastWrite[r2] = byteOff; }
                    }
                  }
                  if (mem.statusReg != null) {
                    const sr = mem.statusReg;
                    if (sr >= 0 && sr < 32) { values[sr] = null; lastWrite[sr] = byteOff; }
                  }
                  if (mem.mode === 'pre' || mem.mode === 'post') { // REG-LOOP-KILL-VECTOR-BASE
                    const b = mem.base;
                    if (b >= 0 && b < 32) { values[b] = null; lastWrite[b] = byteOff; }
                  }
                } else if (
                  !Words.writesFpDestination(word, kind) &&
                  writesLowReg[kind]
                ) {
                  const r = word & 0x1f;
                  values[r] = null;
                  lastWrite[r] = byteOff;
                }
              }
            }

            const targetOff = edgeTargets.get(byteOff);
            if (targetOff !== undefined) {
              const before = targetValues.get(targetOff);
              let killMask = 0;
              for (let reg = 0; reg < 32; reg++) {
                const at = lastWrite[reg];
                if (at < targetOff) continue;
                const prior = before ? before[reg] : null;
                if (prior == null || values[reg] !== prior) {
                  killMask = (killMask | (1 << reg)) >>> 0;
                }
              }
              if (killMask !== 0) {
                const targetPc = regionVm + BigInt(targetOff);
                entries.set(targetPc, ((entries.get(targetPc) || 0) | killMask) >>> 0);
              }
            }

            // Reset AFTER edgeTargets.get(byteOff) (#2117) so unconditional backward B
            // edges compute their kill set before clearing linear state.
            if (kind === K.RET || kind === K.TRAP || kind === K.BRANCH) {
              values.fill(null);
              lastWrite.fill(-1);
            }
          }
          if (seg.end <= blockEnd) rangeIdx++;
          else break;
        }

        pos += count * 4;
        if (onProgress) {
          const p2Done = chunkLen > 0
            ? Math.min(chunkLen, pass1Budget + Math.floor(((pos - chunkStart) / chunkLen) * pass2Budget))
            : chunkLen;
          reportProgress(p2Done, entries.size + crossChunkForwardSet.size);
        }
        if (count * 4 < want) break;
        await maybeYield();
      }
      if (onProgress) {
        reportProgress(chunkLen, entries.size + crossChunkForwardSet.size);
      }
    } else if (onProgress) {
      reportProgress(chunkLen, crossChunkForwardSet.size);
    }

    if (isCancelled?.()) return { cancelled:true, __transfer:[] };
    const forwardList = Array.from(crossChunkForwardSet);
    if (forwardList.length > 1) {
      forwardList.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    const crossChunkForwardTargets = new BigUint64Array(forwardList.length);
    for (let i = 0; i < forwardList.length; i++) crossChunkForwardTargets[i] = forwardList[i];

    const loopKillAddrs = new BigUint64Array(entries.size);
    const loopKillMasks = new Uint32Array(entries.size);
    let killIdx = 0;
    for (const [addr, mask] of entries) {
      loopKillAddrs[killIdx] = addr;
      loopKillMasks[killIdx] = mask >>> 0;
      killIdx++;
    }

    return {
      chunkIndex: ctx.chunkIndex ?? 0,
      cancelled: false,
      crossChunkForwardTargets,
      loopKillAddrs,
      loopKillMasks,
      __transfer: [
        crossChunkForwardTargets.buffer,
        loopKillAddrs.buffer,
        loopKillMasks.buffer,
      ],
    };
  }

  async function scanProgramChunk(ctx) {
    const Words = resolveWords(ctx);
    const writesLowReg = resolveWritesLowReg(Words);
    const AddressProvenance = (ctx && ctx.addressProvenance) || global.AddressProvenance;
    if (!AddressProvenance || typeof AddressProvenance.create !== 'function') {
      throw new Error('HexScanCore.scanProgramChunk requires AddressProvenance');
    }

    const region = ctx.region;
    const regionVm = BigInt(region.vmAddr);
    const regionSize = BigInt(region.size);
    const regionFileOffset = BigInt(region.fileOffset);
    const regionEndVm = regionVm + regionSize;
    const chunkStart = Math.max(0, Math.floor(Number(ctx.chunkStart) || 0));
    const chunkEnd = Math.max(chunkStart, Math.min(Number(regionSize), Math.floor(Number(ctx.chunkEnd) || 0)));
    const chunkBytes = chunkEnd - chunkStart;
    const chunkWordBase = Math.floor(chunkStart / 4);
    const chunkWords = Math.floor(chunkBytes / 4);
    const chunkStartVm = regionVm + BigInt(chunkStart);
    const chunkEndVm = regionVm + BigInt(chunkEnd);

    const capOf = (value, hard) =>
      value == null ? hard : Math.max(0, Math.min(hard, Math.floor(Number(value) || 0)));
    const callCap = capOf(ctx.callLimit, MAX_EDGES);
    const refCap = capOf(ctx.refLimit, MAX_REFS);
    const globalKindCap = capOf(ctx.globalKindCap, MAX_KIND_WORDS);
    const chunkKindCount = Math.max(0, Math.min(chunkWords, globalKindCap - chunkWordBase));
    const chunkBudgetBytes =
      typeof ctx.chunkBudgetBytes === 'number' && Number.isFinite(ctx.chunkBudgetBytes)
        ? Math.max(0, Math.floor(ctx.chunkBudgetBytes))
        : PROGRAM_INDEX_BUDGET_BYTES;

    const kinds = new Uint8Array(chunkKindCount);
    let callInitial = Math.min(chunkWords, CHUNK_EDGES_INITIAL, callCap);
    let refInitial = Math.min(chunkWords, CHUNK_EDGES_INITIAL, refCap);
    if (kinds.byteLength + callInitial * 16 + refInitial * 17 > chunkBudgetBytes) {
      const avail = Math.max(0, chunkBudgetBytes - kinds.byteLength);
      const half = Math.floor(avail / 2);
      callInitial = Math.min(callInitial, Math.floor(half / 16));
      refInitial = Math.min(refInitial, Math.floor(Math.max(0, avail - callInitial * 16) / 17));
    }

    let callFrom = new BigUint64Array(callInitial);
    let callTo = new BigUint64Array(callInitial);
    let refFrom = new BigUint64Array(refInitial);
    let refTo = new BigUint64Array(refInitial);
    let refKind = new Uint8Array(refInitial);

    let nCalls = 0;
    let nRefs = 0;
    let callsLimitCapped = false;
    let refsLimitCapped = false;
    let budgetCapped = false;

    const stringRanges = normalizeSortedRanges(ctx.stringRanges);
    const fnStarts = normalizeFunctionStarts(ctx.functionStarts, chunkStartVm, chunkEndVm);

    const entryKills = new Map();
    const loopKillAddrs = ctx.loopKillAddrs;
    const loopKillMasks = ctx.loopKillMasks;
    if (loopKillAddrs && loopKillMasks) {
      const len = Math.min(loopKillAddrs.length, loopKillMasks.length);
      for (let i = 0; i < len; i++) {
        const mask = loopKillMasks[i] >>> 0;
        if (!mask) continue;
        const regs = entryKills.get(loopKillAddrs[i]) || [];
        for (let r = 0; r < 32; r++) {
          if ((mask & (1 << r)) !== 0) regs.push(r);
        }
        entryKills.set(loopKillAddrs[i], regs);
      }
    }

    const residentBytes = () =>
      callFrom.byteLength + callTo.byteLength +
      refFrom.byteLength + refTo.byteLength + refKind.byteLength +
      kinds.byteLength;

    function growCalls() {
      if (callFrom.length >= callCap || callFrom.length >= MAX_EDGES) return 'limit';
      const grown = callFrom.length === 0
        ? Math.min(CHUNK_EDGES_INITIAL, callCap, MAX_EDGES)
        : Math.max(callFrom.length + 1, Math.floor(callFrom.length * 1.5));
      const size = Math.min(grown, MAX_EDGES, callCap);
      if (size <= callFrom.length) return 'limit';
      const postGrowResidentBytes =
        (residentBytes() - callFrom.byteLength - callTo.byteLength) + size * 16;
      const newSingleArrayBytes = size * 8;
      if (postGrowResidentBytes + newSingleArrayBytes > chunkBudgetBytes) return 'budget';
      let next = new BigUint64Array(size);
      next.set(callFrom);
      callFrom = next;
      next = new BigUint64Array(size);
      next.set(callTo);
      callTo = next;
      return 'ok';
    }

    function growRefs() {
      if (refFrom.length >= refCap || refFrom.length >= MAX_REFS) return 'limit';
      const grown = refFrom.length === 0
        ? Math.min(CHUNK_EDGES_INITIAL, refCap, MAX_REFS)
        : Math.max(refFrom.length + 1, Math.floor(refFrom.length * 1.5));
      const size = Math.min(grown, MAX_REFS, refCap);
      if (size <= refFrom.length) return 'limit';
      const postGrowResidentBytes =
        (residentBytes() - refFrom.byteLength - refTo.byteLength - refKind.byteLength) + size * 17;
      const newSingleArrayBytes = size * 8;
      if (postGrowResidentBytes + newSingleArrayBytes > chunkBudgetBytes) return 'budget';
      let next64 = new BigUint64Array(size);
      next64.set(refFrom);
      refFrom = next64;
      next64 = new BigUint64Array(size);
      next64.set(refTo);
      refTo = next64;
      const next8 = new Uint8Array(size);
      next8.set(refKind);
      refKind = next8;
      return 'ok';
    }

    function addRef(pc, target, k) {
      if (target == null || refsLimitCapped || budgetCapped) return;
      if (nRefs === refFrom.length) {
        const status = growRefs();
        if (status === 'budget') { budgetCapped = true; return; }
        if (status === 'limit') { refsLimitCapped = true; return; }
      }
      if (nRefs < refFrom.length) {
        refFrom[nRefs] = pc;
        refTo[nRefs] = target;
        refKind[nRefs] = k;
        nRefs++;
      }
    }

    const isCancelled = typeof ctx.isCancelled === 'function' ? ctx.isCancelled : null;
    const onProgress = typeof ctx.onProgress === 'function' ? ctx.onProgress : null;
    const readBlock = typeof ctx.readBlock === 'function'
      ? ctx.readBlock
      : (pos, len) => readFileBlock(ctx.file, regionFileOffset, pos, len);
    const maybeYield = createYielder(16);
    const K = Words.KIND;

    let localIndex = 0;
    function addCall(pc, t) {
      if (t == null || callsLimitCapped || budgetCapped) return;
      if (nCalls === callFrom.length) {
        const status = growCalls();
        if (status === 'budget') { budgetCapped = true; return; }
        if (status === 'limit') { callsLimitCapped = true; return; }
      }
      callFrom[nCalls] = pc;
      callTo[nCalls++] = t;
    }

    // REG-SCAN-BATCH (tests/scan-parallel-equivalence.test.mjs): a branch
    // entering another chunk breaks the address chain just like a function
    // boundary. Seed both sets before processing the first word.
    const bridge = ctx.bridge;
    // #5084: the planner supplies BigUint64Array boundaries. Let the JS
    // validator handle other iterables (including malformed elements) before
    // any BigInt coercion can turn them into a different boundary.
    const session = chunkWords > 0 && chunkWords <= MAX_KIND_WORDS
      && (ctx.incomingForwardTargets == null || ctx.incomingForwardTargets instanceof BigUint64Array)
      && (loopKillAddrs == null || loopKillAddrs instanceof BigUint64Array)
      && bridge?.wasmCreateArm64ProgramScanSession?.({
        rangeStart:chunkStartVm, totalWords:chunkWords, canonicalKinds:true, parallel:true,
        fullDecode:Words.isExplicitWasmMode?.(),
        tagMemWriteRefs:stringRanges.length > 0,
        functionStarts:ctx.incomingForwardTargets?.length
          ? [...fnStarts, ...ctx.incomingForwardTargets] : fnStarts,
        entryKills,
      });
    // REG-SCAN-BATCH: always dispose an acquired session via finally. If no
    // session was acquired, cancellation still precedes an engine error.
    if (ctx.autoWasm && chunkWords && !session) {
      if (isCancelled?.()) return { cancelled:true, __transfer:[] };
      throw new Error('AUTO_WASM_REQUIRED: program_scan');
    }
    if (session) {
      try {
        for (let pos = chunkStart; pos < chunkEnd && !budgetCapped;) {
          if (ctx.background) await indexCheckpoint(isCancelled);
          if (isCancelled?.()) return { cancelled:true, __transfer:[] };
          const want = Math.min(ctx.background ? INDEX_PAGE : STREAM_SCAN_BLOCK, chunkEnd - pos);
          const blk = await readBlock(pos, want);
          if (isCancelled?.()) return { cancelled:true, __transfer:[] };
          const n = Math.floor(blk.length / 4);
          if (!n) break;
          const bytes = blk.byteOffset % 4 ? blk.slice() : blk;
          try {
            session.scanChunk(new Uint32Array(bytes.buffer, bytes.byteOffset, n), n,
              (tags, cf, ct, nc, rf, rt, rk, nr) => {
                if (budgetCapped) return;
                const take = Math.min(tags.length, kinds.length - localIndex);
                if (take > 0) kinds.set(tags.subarray(0, take), localIndex);
                // Preserve source order: the first allocation to exhaust the
                // shared byte budget determines the last covered instruction.
                let c = 0, r = 0;
                while (c < nc || r < nr) {
                  const call = r >= nr || (c < nc && cf[c] <= rf[r]);
                  const pc = call ? cf[c] : rf[r];
                  if (call) {
                    addCall(pc, ct[c++]);
                  } else {
                    const k = rk[r], target = rt[r++];
                    if (!(k & 128) || !inSortedRanges(target, stringRanges)) addRef(pc, target, k & 127);
                  }
                  if (budgetCapped) {
                    localIndex = Number((pc - chunkStartVm) / 4n);
                    kinds.fill(0, localIndex + 1);
                    return;
                  }
                }
                localIndex += tags.length;
              });
          } catch (error) {
            if (ctx.autoWasm) throw new Error('AUTO_WASM_REQUIRED: program_scan', { cause:error });
            // A failed session may have committed a prefix. Restart from the
            // original chunk so no stale calls or register state survive.
            bridge.recordFallback?.('program_scan:parallel_retry', error);
            return scanProgramChunk({ ...ctx, bridge:null,
              onProgress:(done, all, hits) => {
                if (done >= pos - chunkStart) onProgress?.(done, all, hits);
              } });
          }
          pos += n * 4;
          onProgress?.(pos - chunkStart, chunkBytes, nCalls + nRefs);
          if (n * 4 < want) break;
          await maybeYield();
        }
      } finally {
        session.dispose();
      }
    } else {
      const provenance = AddressProvenance.create({
        words:Words, pairWindow:PAIR_WINDOW, functionStarts:fnStarts,
        rangeStart:regionVm, rangeEnd:regionEndVm,
        branchEntries:ctx.incomingForwardTargets || [], entryKills,
      });
      let pos = chunkStart;

      while (pos < chunkEnd && !budgetCapped) {
        if (ctx.background) await indexCheckpoint(isCancelled);
        if (isCancelled?.()) return { cancelled:true, __transfer:[] };
        const want = Math.min(ctx.background ? INDEX_PAGE : STREAM_SCAN_BLOCK, chunkEnd - pos);
        const blk = await readBlock(pos, want);
        if (blk.length < 4) break;
        const n = Math.floor(blk.length / 4);
        const dv = new DataView(blk.buffer, blk.byteOffset, n * 4);

        for (let i = 0; i < n; i++, localIndex++) {
          const index = chunkWordBase + localIndex;
          const w = dv.getUint32(i * 4, true);
          const pc = regionVm + BigInt(pos + i * 4);
          provenance.enter(pc, w);
          const kind = Words.classifyWord(w);
          if (localIndex < kinds.length) kinds[localIndex] = canonicalProgramKind(w, kind, Words);

          if (kind === K.CALL || kind === K.INDCALL) {
            if (kind === K.CALL) {
              const t = Words.branchImm26(w, pc);
              addCall(pc, t);
            }
            provenance.control(w, pc, kind);
            if (budgetCapped) break;
            continue;
          }
          if (kind === K.CONDBR || kind === K.BRANCH || kind === K.RET || kind === K.TRAP) {
            provenance.control(w, pc, kind);
            continue;
          }

          const rel = Words.pcRelTarget(w, pc);
          if (rel) {
            // ADR/ADRP XZR discard the write and leave SP untouched.
            if (rel.reg === 31) continue;
            provenance.note(rel.reg, rel.value, index, !rel.page);
            if (!rel.page) addRef(pc, rel.value, 0);
            if (budgetCapped) break;
            continue;
          }

          const pair = Words.pairedOffset(w);
          const full = pair ? provenance.resolvePair(pair, index) : null;
          if (full != null) {
            addRef(pc, full, pair.load ? 1 : pair.store ? 2 : 0);
            if (budgetCapped) break;
            continue;
          }

          if (kind === K.LITERAL) {
            const t = Words.literalTarget(w, pc);
            if (t != null) addRef(pc, t, 1);
            if (!Words.writesFpDestination(w, kind) && !Words.isPrefetchLiteral(w)) provenance.kill(w & 0x1f);
            if (budgetCapped) break;
            continue;
          }

          const memWrite = Words.memoryAccess(w);
          if (memWrite) {
            const referenceWorthy = memWrite.pair === true || memWrite.rmw === true;
            const knownBase = referenceWorthy && !memWrite.indexed && memWrite.disp != null
              ? provenance.base(memWrite.base, index, { allowEntryFallback: true }) : null;
            if (knownBase != null) {
              const full = memWrite.mode === 'post' ? knownBase : knownBase + memWrite.disp;
              if (!inSortedRanges(BigInt.asUintN(64, full), stringRanges)) {
                addRef(pc, full, memWrite.rmw ? 3 : memWrite.load ? 1 : memWrite.store ? 2 : 0);
              }
            }
            if (memWrite.load && !memWrite.vector && !memWrite.prefetch) {
              provenance.kill(memWrite.reg);
              if (memWrite.pair && memWrite.reg2 != null) provenance.kill(memWrite.reg2);
            }
            if (memWrite.statusReg != null) provenance.kill(memWrite.statusReg);
            if (memWrite.mode === 'pre' || memWrite.mode === 'post') provenance.kill(memWrite.base);
            if (budgetCapped) break;
            continue;
          }

          // REG-PAC-PROVENANCE (scan-parallel-equivalence.test.mjs):
          // ADRP X17; PACIA1716; LDR [X17,#8] cannot reference 0x5008.
          if (kind === K.SYS) {
            const dest = Words.pauthDestination(w);
            if (dest < 31) provenance.kill(dest);
            continue;
          }
          if (Words.writesFpDestination(w, kind)) continue;
          if (writesLowReg[kind] && !Words.isPrefetchLiteral(w)) provenance.kill(w & 0x1f);
        }

        pos += n * 4;
        if (onProgress) onProgress(pos - chunkStart, chunkBytes, nCalls + nRefs);
        if (n * 4 < want) break;
        await maybeYield();
      }

    }
    // Field-by-field trimming before transfer to bound peak worker RAM spike.
    const outCallFrom = nCalls === callFrom.length ? callFrom : callFrom.slice(0, nCalls);
    callFrom = null;
    const outCallTo = nCalls === callTo.length ? callTo : callTo.slice(0, nCalls);
    callTo = null;
    const outRefFrom = nRefs === refFrom.length ? refFrom : refFrom.slice(0, nRefs);
    refFrom = null;
    const outRefTo = nRefs === refTo.length ? refTo : refTo.slice(0, nRefs);
    refTo = null;
    const outRefKind = nRefs === refKind.length ? refKind : refKind.slice(0, nRefs);
    refKind = null;

    return {
      chunkIndex: ctx.chunkIndex ?? 0,
      chunkStart,
      chunkEnd,
      chunkWordBase,
      words: chunkWords,
      callFrom: outCallFrom,
      callTo: outCallTo,
      callCount: nCalls,
      refFrom: outRefFrom,
      refTo: outRefTo,
      refKind: outRefKind,
      refCount: nRefs,
      kinds,
      kindsCovered: Math.min(localIndex, kinds.length),
      callsLimitCapped,
      refsLimitCapped,
      budgetCapped,
      cancelled: false,
      __transfer: [
        outCallFrom.buffer, outCallTo.buffer,
        outRefFrom.buffer, outRefTo.buffer, outRefKind.buffer,
        kinds.buffer,
      ],
    };
  }

  async function scanValueShapesChunk(ctx) {
    const Words = resolveWords(ctx);
    const region = ctx.region;
    const regionVm = BigInt(region.vmAddr);
    const regionSize = BigInt(region.size);
    const regionFileOffset = BigInt(region.fileOffset);
    const chunkStart = Math.max(0, Math.floor(Number(ctx.chunkStart) || 0));
    const chunkEnd = Math.max(chunkStart, Math.min(Number(regionSize), Math.floor(Number(ctx.chunkEnd) || 0)));
    const chunkBytes = chunkEnd - chunkStart;
    const limit = ctx.shapeLimit == null
      ? MAX_SHAPE_EVENTS
      : Math.max(0, Math.min(MAX_SHAPE_EVENTS, Math.floor(Number(ctx.shapeLimit) || 0)));

    const initial = Math.min(CHUNK_SHAPES_INITIAL, limit);
    let evAddr = new BigUint64Array(initial);
    let evDisp = new Int32Array(initial);
    let evAmtDisp = new Int32Array(initial);
    let evSize = new Uint8Array(initial);
    let evFlags = new Uint8Array(initial);
    let evAmtKind = new Uint8Array(initial);
    let evSpan = new Int32Array(initial);
    let evAmtSize = new Uint8Array(initial);
    let evAmtSpan = new Int32Array(initial);
    let n = 0;
    let capped = false;

    function growEvents() {
      if (evAddr.length >= limit) return false;
      const grown = evAddr.length === 0
        ? Math.min(CHUNK_SHAPES_INITIAL, limit)
        : Math.max(evAddr.length + 1, Math.floor(evAddr.length * 1.5));
      const nextSize = Math.min(grown, limit);
      if (nextSize <= evAddr.length) return false;

      let next64 = new BigUint64Array(nextSize);
      next64.set(evAddr);
      evAddr = next64;

      let next32 = new Int32Array(nextSize);
      next32.set(evDisp);
      evDisp = next32;

      next32 = new Int32Array(nextSize);
      next32.set(evAmtDisp);
      evAmtDisp = next32;

      let next8 = new Uint8Array(nextSize);
      next8.set(evSize);
      evSize = next8;

      next8 = new Uint8Array(nextSize);
      next8.set(evFlags);
      evFlags = next8;

      next8 = new Uint8Array(nextSize);
      next8.set(evAmtKind);
      evAmtKind = next8;

      next32 = new Int32Array(nextSize);
      next32.set(evSpan);
      evSpan = next32;

      next8 = new Uint8Array(nextSize);
      next8.set(evAmtSize);
      evAmtSize = next8;

      next32 = new Int32Array(nextSize);
      next32.set(evAmtSpan);
      evAmtSpan = next32;

      return true;
    }

    const spanOf = new Int32Array(32);
    const noteSpan = (base, disp) => {
      if (base < 0 || base > 31) return;
      if (disp > spanOf[base]) spanOf[base] = disp;
    };

    const pBase = new Int8Array(32).fill(-1);
    const pDisp = new Int32Array(32);
    const pSize = new Uint8Array(32);
    const pDir = new Int8Array(32);
    const pClamp = new Uint8Array(32);
    const pAmtKind = new Uint8Array(32);
    const pAmtBase = new Int8Array(32);
    const pAmtDisp = new Int32Array(32);
    const pAmtScaled = new Uint8Array(32);
    const pAmtSize = new Uint8Array(32);
    const pAmtSpan = new Int32Array(32);

    const forget = (r) => {
      if (r < 0 || r >= 31) return;
      pBase[r] = -1;
      spanOf[r] = 0;
      pAmtKind[r] = AMT_NONE;
      pAmtBase[r] = -1;
      pAmtDisp[r] = 0;
      pAmtScaled[r] = 0;
      pAmtSize[r] = 0;
      pAmtSpan[r] = 0;
    };
    const forgetAll = () => {
      pBase.fill(-1);
      pAmtKind.fill(AMT_NONE);
    };
    const copy = (d, s) => {
      if (d === 31) return;
      if (d !== s) spanOf[d] = spanOf[s];
      pBase[d] = pBase[s];
      pDisp[d] = pDisp[s];
      pSize[d] = pSize[s];
      pDir[d] = pDir[s];
      pClamp[d] = pClamp[s];
      pAmtKind[d] = pAmtKind[s];
      pAmtBase[d] = pAmtBase[s];
      pAmtDisp[d] = pAmtDisp[s];
      pAmtScaled[d] = pAmtScaled[s];
      pAmtSize[d] = pAmtSize[s];
      pAmtSpan[d] = pAmtSpan[s];
    };
    const setAmount = (d, kind, base, disp, scaled, size, span) => {
      if (pAmtKind[d] !== AMT_NONE) return;
      pAmtKind[d] = kind;
      pAmtBase[d] = base == null ? -1 : base;
      pAmtDisp[d] = disp || 0;
      pAmtScaled[d] = scaled ? 1 : 0;
      pAmtSize[d] = size || 0;
      pAmtSpan[d] = span || 0;
    };

    const isCancelled = typeof ctx.isCancelled === 'function' ? ctx.isCancelled : null;
    const onProgress = typeof ctx.onProgress === 'function' ? ctx.onProgress : null;
    const readBlock = typeof ctx.readBlock === 'function'
      ? ctx.readBlock
      : (pos, len) => readFileBlock(ctx.file, regionFileOffset, pos, len);
    const maybeYield = createYielder(16);

    const bridge = ctx.bridge;
    const state = bridge?.wasmScanArm64Values && bridge.VALUE_SCAN_WORDS > 0 ? new Uint32Array(384) : null;
    if (isCancelled?.()) return { cancelled:true, __transfer:[] };
    if (ctx.autoWasm && !state) throw new Error('AUTO_WASM_REQUIRED: valueShapes');
    let pos = chunkStart;
    while (pos < chunkEnd && n < limit) {
      if (isCancelled && isCancelled()) return { cancelled: true, __transfer: [] };
      const want = Math.min(STREAM_SCAN_BLOCK, chunkEnd - pos);
      const blk = await readBlock(pos, want);
      if (blk.length < 4) break;
      const words = Math.floor(blk.length / 4);
      if (state) {
        const bytes = blk.byteOffset % 4 ? blk.slice() : blk;
        const block = new Uint32Array(bytes.buffer, bytes.byteOffset, words);
        for (let off = 0; off < words && n < limit; off += bridge.VALUE_SCAN_WORDS) {
          if (isCancelled?.()) return { cancelled:true, __transfer:[] };
          const events = bridge.wasmScanArm64Values(block.subarray(off, off + bridge.VALUE_SCAN_WORDS), state, limit - n);
          // REG-SCAN-BATCH: a trap after a load must not lose its later store
          // or duplicate any prefix. Recompute this chunk with fresh JS state.
          if (!events && ctx.autoWasm) throw new Error('AUTO_WASM_REQUIRED: valueShapes');
          if (!events) return scanValueShapesChunk({ ...ctx, bridge:null,
            onProgress:(done, all, hits) => {
              if (done >= pos - chunkStart) onProgress?.(done, all, hits);
            } });
          for (let j = 0; j < events.length; j += 9) {
            if (n === evAddr.length && !growEvents()) { capped = true; break; }
            evAddr[n] = regionVm + BigInt(pos + (off + events[j]) * 4);
            evDisp[n] = events[j + 1];
            evSize[n] = events[j + 2];
            evFlags[n] = events[j + 3];
            evAmtKind[n] = events[j + 4];
            evAmtDisp[n] = events[j + 5];
            evSpan[n] = events[j + 6];
            evAmtSize[n] = events[j + 7];
            evAmtSpan[n] = events[j + 8];
            n++;
          }
          if (n >= limit) capped = true;
        }
        pos += words * 4;
        onProgress?.(pos - chunkStart, chunkBytes, n);
        if (words * 4 < want) break;
        await maybeYield();
        continue;
      }
      const dv = new DataView(blk.buffer, blk.byteOffset, words * 4);

      for (let i = 0; i < words && n < limit; i++) {
        const w = dv.getUint32(i * 4, true);

        if (Words.isCallImm(w) || Words.isIndirectCall(w)) {
          for (let r = 0; r <= 18; r++) forget(r);
          forget(30); // REG-SHAPE-LR: BL/BLR replace LR with the return PC.
          pAmtKind[0] = AMT_CALL;
          continue;
        }
        if (Words.isBranchImm(w) || Words.isRet(w) || Words.isBr(w)) {
          forgetAll();
          spanOf.fill(0);
          continue;
        }
        if (Words.isCondBranch(w)) continue;

        const mem = Words.memoryAccess(w);
        if (mem && !mem.indexed && mem.disp != null) {
          if (mem.atomic && mem.load && mem.mode === 'post') {
            // HEX-AUDIT-R2-B-01: keep the native conservative writeback projection.
            forget(mem.reg);
            forget(mem.base);
            continue;
          }
          const d = Number(mem.disp);
          noteSpan(mem.base, d);

          if (mem.pair && !mem.rmw) continue;

          if (mem.rmw) {
            if (n === evAddr.length && !growEvents()) { capped = true; break; }
            evAddr[n] = regionVm + BigInt(pos + i * 4);
            evDisp[n] = d;
            evSize[n] = mem.size;
            evFlags[n] = SHAPE_ATOMIC_RMW;
            evAmtKind[n] = AMT_NONE;
            evAmtDisp[n] = 0;
            evSpan[n] = spanOf[mem.base];
            evAmtSize[n] = 0;
            evAmtSpan[n] = 0;
            n++;
            if (n >= limit) capped = true;

            const r = mem.resultReg != null ? mem.resultReg : mem.reg;
            if (r != null && r !== 31) {
              spanOf[r] = 0;
              pBase[r] = mem.base;
              pDisp[r] = d;
              pSize[r] = mem.size;
              pDir[r] = 0;
              pClamp[r] = 0;
              pAmtKind[r] = AMT_NONE;
              pAmtBase[r] = -1;
              pAmtDisp[r] = 0;
              pAmtScaled[r] = 0;
              pAmtSize[r] = 0;
              pAmtSpan[r] = 0;
            }
            continue;
          }

          if (mem.load) {
            if (!mem.vector && !mem.prefetch) {
              const r = mem.reg;
              if (r !== 31) {
                spanOf[r] = 0;
                pBase[r] = mem.base;
                pDisp[r] = d;
                pSize[r] = mem.size;
                pDir[r] = 0;
                pClamp[r] = 0;
                pAmtKind[r] = AMT_NONE;
                pAmtBase[r] = -1;
                pAmtDisp[r] = 0;
                pAmtScaled[r] = 0;
                pAmtSize[r] = 0;
                pAmtSpan[r] = 0;
              }
            }
            continue;
          }

          if (!mem.store || mem.vector) continue;
          const src = mem.reg;
          if (src < 31 && pBase[src] >= 0 && pDir[src] !== 0 &&
              pBase[src] === mem.base && pDisp[src] === d) {
            if (n === evAddr.length && !growEvents()) { capped = true; break; }
            let flags = pDir[src] > 0 ? SHAPE_INCREASE : SHAPE_DECREASE;
            if (pClamp[src]) flags |= SHAPE_CLAMP;
            if (pAmtScaled[src]) flags |= SHAPE_SCALED;
            if (pAmtKind[src] === AMT_FIELD && pAmtBase[src] >= 0 && pAmtBase[src] !== mem.base) {
              flags |= SHAPE_CROSS;
            }
            evAddr[n] = regionVm + BigInt(pos + i * 4);
            evDisp[n] = d;
            evSize[n] = mem.size;
            evFlags[n] = flags;
            evAmtKind[n] = pAmtKind[src];
            evAmtDisp[n] = pAmtKind[src] === AMT_FIELD ? pAmtDisp[src] : 0;
            evSpan[n] = spanOf[mem.base];
            evAmtSize[n] = pAmtSize[src];
            evAmtSpan[n] = pAmtSpan[src];
            n++;
            if (n >= limit) capped = true;
          }
          continue;
        }

        if (Words.masked(w, 0x1f200000) === 0x0b000000 && ((w >>> 10) & 0x3f) === 0) {
          const d = w & 31;
          const a = (w >>> 5) & 31;
          const m = (w >>> 16) & 31;
          const sub = ((w >>> 30) & 1) === 1;
          if (((w >>> 29) & 1) === 1 && d === 31) continue;
          if (pBase[a] >= 0) {
            const amtKind = pBase[m] >= 0 ? AMT_FIELD : AMT_NONE;
            const amtBase = pBase[m] >= 0 ? pBase[m] : -1;
            const amtDisp = pBase[m] >= 0 ? pDisp[m] : 0;
            const scaled = pAmtScaled[m];
            copy(d, a);
            pDir[d] = sub ? -1 : 1;
            if (amtKind !== AMT_NONE) {
              setAmount(d, AMT_FIELD, amtBase, amtDisp, scaled, pSize[m], spanOf[amtBase]);
            } else if (pAmtKind[m] === AMT_CALL) {
              setAmount(d, AMT_CALL, -1, 0, 0);
            }
          } else {
            forget(d);
          }
          continue;
        }

        if (Words.masked(w, 0x1f000000) === 0x11000000) {
          const d = w & 31;
          const a = (w >>> 5) & 31;
          const sub = ((w >>> 30) & 1) === 1;
          if (((w >>> 29) & 1) === 1 && d === 31) continue;
          if (pBase[a] >= 0) {
            const imm = ((w >>> 10) & 0xfff) << (((w >>> 22) & 1) ? 12 : 0);
            copy(d, a);
            pDir[d] = sub ? -1 : 1;
            setAmount(d, AMT_IMM, -1, imm, 0);
          } else {
            forget(d);
          }
          continue;
        }

        if (Words.masked(w, 0x1f000000) === 0x1b000000 && ((w >>> 21) & 7) === 0) {
          const d = w & 31;
          const nR = (w >>> 5) & 31;
          const m = (w >>> 16) & 31;
          const a = (w >>> 10) & 31;
          const sub = ((w >>> 15) & 1) === 1;
          if (a !== 31 && pBase[a] >= 0) {
            const src = pBase[nR] >= 0 ? nR : (pBase[m] >= 0 ? m : -1);
            copy(d, a);
            pDir[d] = sub ? -1 : 1;
            if (src >= 0) {
              setAmount(d, AMT_FIELD, pBase[src], pDisp[src], 1, pSize[src], spanOf[pBase[src]]);
            }
          } else {
            forget(d);
          }
          continue;
        }

        if (Words.isMultiply(w) || Words.isDivide(w) || Words.isShiftOp(w)) {
          const d = w & 31;
          const a = (w >>> 5) & 31;
          const m = (w >>> 16) & 31;
          const src = pBase[a] >= 0 ? a : (pBase[m] >= 0 ? m : -1);
          if (src >= 0) { copy(d, src); pAmtScaled[d] = 1; } else forget(d);
          continue;
        }

        if (Words.masked(w, 0x1f200000) === 0x0a200000) {
          const d = w & 31;
          const a = (w >>> 5) & 31;
          const m = (w >>> 16) & 31;
          if (a === m && ((w >>> 22) & 3) === 2 && ((w >>> 10) & 0x3f) === 31 && pBase[a] >= 0) {
            copy(d, a);
            pClamp[d] = 1;
          } else {
            forget(d);
          }
          continue;
        }

        if (Words.masked(w, 0x1fe00000) === 0x1a800000) {
          const d = w & 31;
          const a = (w >>> 5) & 31;
          const m = (w >>> 16) & 31;
          const src = pBase[a] >= 0 ? a : (pBase[m] >= 0 ? m : -1);
          if (src >= 0) { copy(d, src); pClamp[d] = 1; } else forget(d);
          continue;
        }

        if (Words.masked(w, 0x7fe0ffe0) === 0x2a0003e0) {
          const d = w & 31;
          const m = (w >>> 16) & 31;
          if (pBase[m] >= 0) copy(d, m); else forget(d);
          continue;
        }

        if (Words.isCompare(w) || Words.isNop(w)) continue;
        forget(w & 31);
      }

      pos += words * 4;
      if (onProgress) onProgress(pos - chunkStart, chunkBytes, n);
      if (words * 4 < want) break;
      await maybeYield();
    }

    // Field-by-field trimming before transfer.
    const addr = n === evAddr.length ? evAddr : evAddr.slice(0, n);
    evAddr = null;
    const disp = n === evDisp.length ? evDisp : evDisp.slice(0, n);
    evDisp = null;
    const size = n === evSize.length ? evSize : evSize.slice(0, n);
    evSize = null;
    const flags = n === evFlags.length ? evFlags : evFlags.slice(0, n);
    evFlags = null;
    const amtKind = n === evAmtKind.length ? evAmtKind : evAmtKind.slice(0, n);
    evAmtKind = null;
    const amtDisp = n === evAmtDisp.length ? evAmtDisp : evAmtDisp.slice(0, n);
    evAmtDisp = null;
    const span = n === evSpan.length ? evSpan : evSpan.slice(0, n);
    evSpan = null;
    const amtSize = n === evAmtSize.length ? evAmtSize : evAmtSize.slice(0, n);
    evAmtSize = null;
    const amtSpan = n === evAmtSpan.length ? evAmtSpan : evAmtSpan.slice(0, n);
    evAmtSpan = null;

    return {
      chunkIndex: ctx.chunkIndex ?? 0,
      chunkStart,
      chunkEnd,
      count: n,
      capped,
      cancelled: false,
      addr, disp, size, flags, amtKind, amtDisp, span, amtSize, amtSpan,
      __transfer: [
        addr.buffer, disp.buffer, size.buffer, flags.buffer,
        amtKind.buffer, amtDisp.buffer, span.buffer, amtSize.buffer, amtSpan.buffer,
      ],
    };
  }

  global.HexScanCore = Object.freeze({
    INDEX_PAGE, setIndexPaused, wakeIndex, indexCheckpoint,
    STREAM_SCAN_BLOCK,
    PAIR_WINDOW,
    WRITES_LOW_REG,
    MAX_EDGES,
    MAX_REFS,
    MAX_KIND_WORDS,
    CHUNK_EDGES_INITIAL,
    MAX_SHAPE_EVENTS,
    CHUNK_SHAPES_INITIAL,
    PROGRAM_INDEX_BUDGET_BYTES,
    canonicalProgramKind,
    inSortedRanges,
    scanStage1Chunk,
    scanProgramChunk,
    scanValueShapesChunk,
  });
})(typeof globalThis !== 'undefined' ? globalThis : self);
