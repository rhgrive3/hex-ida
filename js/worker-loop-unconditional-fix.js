'use strict';

/* #2117: extend the #1900 backward-loop prepass to unconditional direct B edges. */
async function __backwardLoopEntryKills(region, requestId, epoch, autoWasm = false, background = false) {
  const Words = globalThis.Words;
  const entries = new Map();
  const total = Number(region?.size ?? 0n);
  if (!Number.isSafeInteger(total) || total <= 0) return { entries, cancelled:false };

  const vmAddr = region.vmAddr;
  const vmEnd = vmAddr + region.size;
  const starts = Array.from(functionStartsForRegion(region) || [], (value) => {
    try {
      const v = typeof value === 'bigint' ? value : BigInt(value);
      return (v >= vmAddr && v < vmEnd) ? v : null;
    } catch {
      return null;
    }
  }).filter((v) => v !== null);

  const reader = typeof readScanBlock === 'function' ? readScanBlock : readRange;
  // REG-STAGE1-BATCH: single-Worker scans and xrefs must see the same
  // back-edges as a one-chunk parallel scan. Keep the standalone prepass
  // below for hosts that load only the loop layer without scan-core.js.
  if (globalThis.HexScanCore?.scanStage1Chunk && vmAddr >= 0n && vmEnd <= 0xffffffffffffffffn) {
    const bridge = globalThis.__HEX_ENGINE_BRIDGE__ || await Words.initWasmBridge?.();
    const result = await globalThis.HexScanCore.scanStage1Chunk({
      bridge, autoWasm, background, region, chunkStart:0, chunkEnd:total,
      functionStarts:starts,
      isCancelled:() => cancelled(requestId, epoch),
      readBlock:(pos, len) => reader(region.fileOffset + BigInt(pos), len),
    });
    if (result.cancelled) return { entries, cancelled:true };
    for (let i = 0; i < result.loopKillAddrs.length; i++) {
      const mask = result.loopKillMasks[i], regs = new Set();
      for (let r = 0; r < 32; r++) if (mask & (1 << r)) regs.add(r);
      entries.set(result.loopKillAddrs[i], regs);
    }
    return { entries, cancelled:false };
  }
  if (autoWasm) throw new Error('AUTO_WASM_REQUIRED: branch_prepass');
  const fnOffsets = starts.map(v => Number(v - vmAddr)).sort((a,b) => a - b);
  const edgeTargets = new Map();
  const targetSet = new Set();
  const fastBranch = typeof Words.isCondBranch === 'function' && typeof Words.isBranchImm === 'function';
  const blockSize = typeof STREAM_SCAN_BLOCK === 'number' ? STREAM_SCAN_BLOCK : 1024 * 1024;
  const maybeYield = typeof createYielder === 'function' ? createYielder(16) : yieldToQueue;
  const activeFuncs = fnOffsets.length > 0 ? new Uint8Array(fnOffsets.length + 1) : null;
  let nextFunctionStart = 0;
  let currentFuncStartOff = -1;
  let currentFuncBucket = 0;
  let pos = 0;

  while (pos < total) {
    if (cancelled(requestId, epoch)) return { entries, cancelled:true };
    const want = Math.min(blockSize, total - pos);
    const blk = await reader(region.fileOffset + BigInt(pos), want);
    if (blk.length < 4) break;
    const count = Math.floor(blk.length / 4);
    const dv = new DataView(blk.buffer, blk.byteOffset, count * 4);
    for (let i = 0; i < count; i++) {
      const word = dv.getUint32(i * 4, true);
      let isCond = false;
      if (fastBranch) {
        if (Words.isCondBranch(word)) isCond = true;
        else if (!Words.isBranchImm(word)) continue;
      } else {
        const kind = Words.classifyWord(word);
        if (kind === Words.KIND.CONDBR) isCond = true;
        else if (kind !== Words.KIND.BRANCH) continue;
      }
      const byteOff = pos + i * 4;
      while (nextFunctionStart < fnOffsets.length && fnOffsets[nextFunctionStart] <= byteOff) {
        currentFuncStartOff = fnOffsets[nextFunctionStart++];
        currentFuncBucket = nextFunctionStart;
      }
      const pc = vmAddr + BigInt(byteOff);
      const target = isCond ? Words.condBranchTarget(word, pc) : Words.wordTarget(word, pc);
      if (target == null || target > pc) continue;
      if (target < vmAddr || target >= vmEnd) continue;
      const targetOff = Number(target - vmAddr);
      if (currentFuncStartOff >= 0 && targetOff < currentFuncStartOff) continue;
      edgeTargets.set(byteOff, targetOff);
      targetSet.add(targetOff);
      if (activeFuncs) activeFuncs[currentFuncBucket] = 1;
    }
    pos += count * 4;
    if (count * 4 < want) break;
    await maybeYield();
  }

  if (!targetSet.size) return { entries, cancelled:false };

  // Build sorted, disjoint, 4-byte-aligned byte ranges for functions that have
  // at least one backward edge. Functions with zero back edges cannot contribute
  // to `entries` because linear state is cleared at every function boundary.
  const alignUp4 = (off) => {
    const rem = off % 4;
    return rem === 0 ? off : off + (4 - rem);
  };
  const activeRanges = [];
  if (activeFuncs) {
    for (let b = 0; b < activeFuncs.length; b++) {
      if (!activeFuncs[b]) continue;
      const rawStart = b === 0 ? 0 : fnOffsets[b - 1];
      const rawEnd = b < fnOffsets.length ? fnOffsets[b] : total;
      const start = alignUp4(rawStart);
      const end = Math.min(total, alignUp4(rawEnd));
      if (start < end) activeRanges.push({ start, end });
    }
  } else {
    activeRanges.push({ start: 0, end: total });
  }
  if (!activeRanges.length) return { entries, cancelled:false };

  const K = Words.KIND;
  const writesLow = typeof WRITES_LOW_REG !== 'undefined' ? WRITES_LOW_REG : null;
  const values = new Array(32).fill(null);
  const lastWrite = new Float64Array(32);
  lastWrite.fill(-1);
  const targetValues = new Map();
  let rangeIdx = 0;
  pos = 0;

  while (pos < total && rangeIdx < activeRanges.length) {
    if (cancelled(requestId, epoch)) return { entries, cancelled:true };
    const want = Math.min(blockSize, total - pos);
    while (rangeIdx < activeRanges.length && activeRanges[rangeIdx].end <= pos) rangeIdx++;
    if (rangeIdx >= activeRanges.length) break;
    if (activeRanges[rangeIdx].start >= pos + want) {
      pos += want;
      continue;
    }

    const blk = await reader(region.fileOffset + BigInt(pos), want);
    if (blk.length < 4) break;
    const count = Math.floor(blk.length / 4);
    const blockEnd = pos + count * 4;
    const dv = new DataView(blk.buffer, blk.byteOffset, count * 4);

    while (rangeIdx < activeRanges.length && activeRanges[rangeIdx].start < blockEnd) {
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
        if (targetSet.has(byteOff)) targetValues.set(byteOff, values.slice());

        const kind = Words.classifyWord(word);
        if (kind === K.CALL || kind === K.INDCALL) {
          for (let reg = 0; reg <= 18; reg++) { values[reg] = null; lastWrite[reg] = byteOff; }
          values[30] = null;
          lastWrite[30] = byteOff;
        } else if ((word & 0x1f000000) === 0x10000000) {
          const rel = Words.pcRelTarget(word, vmAddr + BigInt(byteOff));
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
                // ARM64-R2-D6-001: ADD X1,X1,#1 changes X1 across the loop
                // even without scan-core (tests/scan-parallel-equivalence.test.mjs).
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
              if (mem.load && !mem.vector) {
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
              if ((mem.mode === 'pre' || mem.mode === 'post') && !mem.vector) {
                const b = mem.base;
                if (b >= 0 && b < 32) { values[b] = null; lastWrite[b] = byteOff; }
              }
            } else if (
              !Words.writesFpDestination(word, kind) &&
              writesLow && writesLow[kind]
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
          let kills = null;
          for (let reg = 0; reg < 32; reg++) {
            const at = lastWrite[reg];
            if (at < targetOff) continue;
            const prior = before ? before[reg] : null;
            if (prior == null || values[reg] !== prior) {
              if (!kills) kills = new Set();
              kills.add(reg);
            }
          }
          if (kills && kills.size) {
            const targetPc = vmAddr + BigInt(targetOff);
            const prior = entries.get(targetPc);
            if (prior) for (const reg of prior) kills.add(reg);
            entries.set(targetPc, kills);
          }
        }

        if (kind === K.RET || kind === K.TRAP || kind === K.BRANCH) {
          values.fill(null);
          lastWrite.fill(-1);
          continue;
        }
      }
      if (seg.end <= blockEnd) rangeIdx++;
      else break;
    }

    pos += count * 4;
    if (count * 4 < want) break;
    await maybeYield();
  }
  return { entries, cancelled:false };
}
