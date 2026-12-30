/*
 * 関数まるごとの要約。
 *
 * 命令を 1 行ずつ読む前に、「この関数はだいたい何をするものか」を先に見せる。
 * 初心者がいきなり数百行のアセンブリに突っ込んで挫折するのを防ぐのが目的。
 *
 * 判定はすべて命令の並びからの推測で、証明ではない。断定的な言い方は避ける。
 */
import { recordFallback } from './core/wasm-telemetry.js';
import { CHUNK_ROWS } from './backend.js';
import { stableDigest, jsonSafe } from './core/identity/index.js';
import { parseOperands, isCall, isReturn, categoryOf, referenceTarget, arm64ReadsDestination } from './arm64.js';
import { arm64EncodingWord } from './targets/architecture/arm64/encoding-word.js';
import { analysisAbortSignalMethods } from './analysis/producer-wait.js';
import { pick } from './i18n.js';
import { buildSemanticModel, makeInstruction, attachTexts } from './blocks.js';
import { LRU } from './lru.js';

const MAX_INSTRUCTIONS = 40000;
const MAX_MODEL_ROWS = 6000;
const MODEL_TEXTS = 96;
const MODEL_TEXT_READ_CONCURRENCY = 6;
const ARM64_SEMANTIC_ARCHES = new Set(['arm64', 'arm64e', 'arm64_32']);
const ARM64_SEMANTIC_POINTER_WIDTH_BYTES = new Map([['arm64', 8], ['arm64e', 8], ['arm64_32', 4]]);

export function supportsArm64SemanticAnalysis(architecture) {
  return typeof architecture === 'string' && ARM64_SEMANTIC_ARCHES.has(architecture.toLowerCase());
}
export function resolvePointerBytes(context = {}) {
  let opts = context;
  if (typeof context === 'string') opts = { architecture: context };
  else if (typeof context === 'number') opts = { pointerBytes: context };
  if (!opts || typeof opts !== 'object') return null;

  const rawWidth = opts.pointerWidth;
  const rawBytes = opts.pointerBytes ?? opts.pointerSize;
  const rawBits = opts.pointerBits;
  const width = rawWidth === 4 || rawWidth === 8 ? rawWidth : null;
  const bytes = rawBytes === 4 || rawBytes === 8 ? rawBytes : null;
  const bits = rawBits === 32 ? 4 : rawBits === 64 ? 8 : null;
  if ((rawWidth != null && width == null)
      || (rawBytes != null && bytes == null)
      || (rawBits != null && bits == null)) return null;

const rawArchitecture = opts.architecture ?? opts.arch ?? opts.cpu ?? null;
let architectureWidth = null;
if (rawArchitecture != null) {
  if (typeof rawArchitecture !== 'string') return null;
  const architecture = rawArchitecture.trim().toLowerCase();
  const mapped = ARM64_SEMANTIC_POINTER_WIDTH_BYTES.get(architecture);
  if (mapped === undefined) return null;
  architectureWidth = mapped;
}

const explicit = [width, bytes, bits].filter((value) => value != null);
if (explicit.length) {
  if (explicit.some((value) => value !== explicit[0])) return null;
  if (architectureWidth != null && explicit[0] !== architectureWidth) return null;
  return explicit[0];
}

return architectureWidth;
}
function rowBudget(opts = {}) {
  const raw = opts?.maxRows;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return MAX_INSTRUCTIONS;
  return Math.max(1, Math.min(MAX_INSTRUCTIONS, Math.floor(raw)));
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reason == null ? 'Analysis cancelled.' : String(reason));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function isAbort(error, signal) {
  return !!(signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR');
}

function assertAbortSignalCompatible(signal) {
  // #5402: a truthy malformed signal ({aborted:false}, etc.) would reach the
  // listener registration inside awaitAbortable() AFTER the backend operation
  // started, so operation.cancel() was never reachable. AbortSignal
  // compatibility is input validation and happens before any backend work —
  // the canonical producer-wait validation is reused at both entry points.
  analysisAbortSignalMethods(signal);
}

async function awaitAbortable(operation, signal) {
  if (!signal) return operation;
  if (signal.aborted) {
    try { operation?.cancel?.(); } catch { recordFallback('analyze:catch_L98'); }
    throw abortError(signal);
  }
  let settled = false;
  let onAbort = null;
  return new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      try { signal.removeEventListener('abort', onAbort); } catch { recordFallback('analyze:catch_L107'); }
      fn(value);
    };
    onAbort = () => {
      try { operation?.cancel?.(); } catch { recordFallback('analyze:catch_L111'); }
      finish(reject, abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    Promise.resolve(operation).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

// Returning LSE atomics publish the old memory value through operand 1; operand 0
// is always the source value. The max/min family belongs to the same contract and
// was missing from the inventory (#3702).
const ATOMIC_SOURCE_RESULT_RE = /^(?:swp|ld(?:add|set|clr|eor|smax|smin|umax|umin))(?:al|a|l)?(?:b|h)?$/;
// Without-return aliases (`LD<op> <Ws>, WZR, [<Xn>]`) have no GPR result, so the
// lone register operand is a source read rather than a destination (#3702).
const ATOMIC_WITHOUT_RETURN_RE = /^st(?:add|clr|eor|set|smax|smin|umax|umin)(?:al|a|l)?(?:b|h)?$/;
// Mnemonics without a writable destination register. Matched as whole words so
// that e.g. `bic` is not swallowed by `b` (#2188).
const NO_DEST_MNEMONICS = new Set([
  'cmp', 'cmn', 'tst', 'ccmp', 'ccmn', 'fcmp', 'fcmpe',
  'b', 'bl', 'br', 'blr', 'braa', 'brab', 'braaz', 'brabz', 'blraa', 'blrab', 'blraaz', 'blrabz',
  'ret', 'retaa', 'retab', 'cbz', 'cbnz', 'tbz', 'tbnz',
  'nop', 'svc', 'brk', 'hlt', 'hint', 'bti', 'dmb', 'dsb', 'isb',
  'prfm', 'msr', 'drps', 'eret', 'eretaa', 'eretab',
  'rmif', 'setf8', 'setf16',
]);
const EXCLUSIVE_STORE_RE = /^st(?:l)?x(?:r[bh]?|p)$/;
const ATOMIC_PAIR_READ_WRITE_DEST_RE = /^casp(?:al|a|l)?$/;
const OPAQUE_JUMP_RE = /^(?:br|braa|brab|braaz|brabz)$/;

function reachableRowSet(startRow, end, edges) {
  const live = new Uint8Array(end - startRow + 1);
  const pending = [startRow];
  while (pending.length) {
    let row = pending.pop();
    while (row >= startRow && row <= end && !live[row - startRow]) {
      live[row - startRow] = 1;
      const edge = edges.get(row);
      if (!edge) { row++; continue; }
      if (edge.target != null) pending.push(edge.target);
      if (!edge.fall) break;
      row++;
    }
  }
  return live;
}

function destIndex(mn) {
  const b = mn.toLowerCase();
  if (ATOMIC_SOURCE_RESULT_RE.test(b)) return 1;
  // Without-return LSE aliases discard the loaded value, so operand 0 is a
  // source read and there is no destination register (#3702).
  if (ATOMIC_WITHOUT_RETURN_RE.test(b)) return -1;
  if (/^(str|stp|stur|strb|strh|sturb|sturh|stnp|sttr|st1|st2|st3|st4|stlr)/.test(b)) return -1;
  // Full-mnemonic matching only: a bare `b` alternative here also prefix-matched
  // every `b*` mnemonic with a destination register (bic/bfi/bfm/...), so their
  // destination write was dropped (#2188). Branch mnemonics take optional
  // condition-code suffixes (`b.eq`) and nothing else.
  if (NO_DEST_MNEMONICS.has(b)) return -1;
  if (/^b\./.test(b)) return -1;
  return 0;
}

function destinationIsRead(mn, index) {
  const b = mn.toLowerCase();
  if (ATOMIC_PAIR_READ_WRITE_DEST_RE.test(b)) return index === 0 || index === 1;
  if (arm64ReadsDestination(b)) return index === 0;
  return index === 0 && arm64ReadsDestination(mn);
}

function readRegs(op, into) {
  if (!op) return;
  if (op.k === 'reg' && op.cls === 'gp') into.add(op.num);
  else if (op.k === 'mem') {
    if (op.base && op.base.cls === 'gp') into.add(op.base.num);
    if (op.index && op.index.cls === 'gp') into.add(op.index.num);
  }
}

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && value.trim() !== '') {
    try { return BigInt(value.trim()); } catch { return null; }
  }
  return null;
}

function arm64AddSubImmediateValue(op) {
  if (op?.k !== 'imm' || op.value == null) return null;
  const shift = op.shift;
  if (!shift) return op.value;
  if (String(shift.op || '').toLowerCase() !== 'lsl') return null;
  if (shift.amount === 0) return op.value;
  if (shift.amount === 12) return op.value << 12n;
  return null;
}

export async function analyzeFunction(backend, region, startRow, endRow, symbols, onProgress, opts = {}) {
  const signal = opts?.signal || null;
  assertAbortSignalCompatible(signal);
  throwIfAborted(signal);
  const requestedRows = Math.max(0, endRow - startRow + 1);
  const rows = Math.min(requestedRows, rowBudget(opts));
  if (rows <= 0) throw new Error('analysis-range-empty');
  const truncated = requestedRows > rows;
  const end = startRow + rows - 1;
  const regionVmAddr = toBigIntOrNull(region?.vmAddr) ?? 0n;
  const regionSize = toBigIntOrNull(region?.size);

  const res = {
    startRow, endRow: end, truncated,
    startAddr: regionVmAddr + BigInt(startRow) * 4n,
    endAddr: regionVmAddr + BigInt(end) * 4n,
    instructions: 0, dataRows: 0, frameBytes: 0,
    savesLr: false, savesCallee: [], calls: [], indirectCalls: 0,
    loops: [], condBranches: 0, returns: 0, loads: 0, stores: 0,
    stackAccess: 0, argRegs: [], setsReturnValue: false,
    usesFloat: false, usesSimd: false, usesAtomic: false,
    hasPac: false, hasTrap: false, stringRefs: [],
  };

  const written = new Set();
  const argsRead = new Set();
  const calleeSaved = new Set();
  const x0WriteRows = [];
  const spRows = [];
  const spEffects = new Map();
  const spEdges = new Map();
  const flowEdges = new Map();
  let flowIsClosed = true;
  const absoluteRowOf = (addr) => {
    const addrBig = toBigIntOrNull(addr);
    if (addrBig == null) return null;
    const rel = addrBig - regionVmAddr;
    if (rel < 0n || rel % 4n !== 0n) return null;
    return Number(rel / 4n);
  };
  const rawInsns = [];
  // Set when the row cap actually dropped instructions. The old code relied on
  // overshooting the cap by one so `buildSemanticModel` would notice the excess
  // and set its own `truncated` flag; keeping the bound exact removes that
  // signal, so the fact is recorded here instead of inferred from a length.
  let modelRowsDropped = false;
  // REG-LARGE-FUNCTION-WORDS (tests/decompiler/large-function.test.mjs): the
  // engine reads machine words, not the model. Keep every word when the model
  // stops at MAX_MODEL_ROWS, so that a longer function is not cut in the middle.
  const codeWords = rows > MAX_MODEL_ROWS ? new Uint32Array(rows) : null;
  let codeWordCount = 0;
  const tailInstructions = [];
  const first = Math.floor(startRow / CHUNK_ROWS);
  const last = Math.floor(end / CHUNK_ROWS);
  const pageOf = new Map();
  const stringRefCandidates = [];

  const prefetched = new Map();
  const PREFETCH_WINDOW = 4;
  const startPrefetch = (chunkIdx) => {
    const p = backend.fetchChunk(region.id, chunkIdx, true, { signal });
    if (p && typeof p.catch === 'function') p.catch(() => {});
    return p;
  };
  const cancelPrefetched = () => {
    for (const p of prefetched.values()) {
      // #9993: lookup can itself throw. Guard each hook independently so it
      // cannot mask the read error or strand the rest of the prefetch window
      // (tests/audit-9993-prefetch-lifecycle.test.mjs).
      try {
        const cancel = p?.cancel;
        if (typeof cancel === 'function') Reflect.apply(cancel, p, []);
      } catch (err) {
        console.warn('[analyze] prefetch cancel failed:', err);
      }
    }
    prefetched.clear();
  };
  try {
  for (let pIdx = first; pIdx <= Math.min(last, first + PREFETCH_WINDOW - 1); pIdx++) {
    prefetched.set(pIdx, startPrefetch(pIdx));
  }
  for (let c = first; c <= last; c++) {
    throwIfAborted(signal);
    const nextPrefetch = c + PREFETCH_WINDOW;
    if (nextPrefetch <= last) prefetched.set(nextPrefetch, startPrefetch(nextPrefetch));
    const req = prefetched.get(c) ?? startPrefetch(c);
    prefetched.delete(c);
    const entry = await awaitAbortable(req, signal);
    throwIfAborted(signal);
    const base = c * CHUNK_ROWS;
    const from = Math.max(startRow, base);
    const to = Math.min(end, base + CHUNK_ROWS - 1);
    if (typeof onProgress === 'function') onProgress((c - first + 1) / (last - first + 1));

    for (let row = from; row <= to; row++) {
      if ((row & 127) === 0) throwIfAborted(signal);
      const idx = row - base;
      const mn = entry.mn ? (entry.mn[idx] || '') : '';
      const opsStr = entry.ops ? (entry.ops[idx] || '') : '';
      if (!mn) continue;
      const addr = regionVmAddr + BigInt(row) * 4n;
      // Carry the fixed-width encoding word alongside the printed text. The
      // disassembler drops some architecturally defined fields from its operand
      // string (PRFM's unnamed prfop values print as nothing at all), and a
      // machine-effect lifter must read those from the encoding rather than
      // guess or fail closed on an instruction it otherwise decodes exactly.
      const word = arm64EncodingWord(entry.bytes, idx);
      if (codeWords && word != null && codeWordCount === row - startRow) codeWords[codeWordCount++] = word;
      const b = mn.toLowerCase();
      // `<=` before the push let the array reach MAX_MODEL_ROWS + 1. The bound
      // exists to cap model construction work, so it has to be exact (#1287).
      if (rawInsns.length < MAX_MODEL_ROWS) rawInsns.push({ row, address: addr, mn, ops: opsStr, word });
      else {
        modelRowsDropped = true;
        if (codeWords && !truncated) tailInstructions.push(makeInstruction({ row, address: addr, mn, ops: opsStr, word }));
      }
      if (b.charCodeAt(0) === 46) { res.dataRows++; continue; }
      res.instructions++;
      spRows.push(row);

      const ops = parseOperands(opsStr);
      const catg = categoryOf(b);
      if (catg === 'float') res.usesFloat = true;
      if (catg === 'simd') res.usesSimd = true;
      if (catg === 'atomic') res.usesAtomic = true;
      if (/^(paciasp|pacibsp|autiasp|autibsp|retaa|retab)$/.test(b)) res.hasPac = true;
      if (/^(brk|udf)$/.test(b)) res.hasTrap = true;
      if (catg === 'load') res.loads++;
      if (catg === 'store') res.stores++;

      const di = destIndex(mn);
      const destReg = di >= 0 && ops[di]?.k === 'reg' && ops[di]?.cls === 'gp' ? ops[di].num : null;
      const pairDestReg = (/^(ldp|ldpsw|ldnp|ldxp|ldaxp)$/.test(b) || ATOMIC_PAIR_READ_WRITE_DEST_RE.test(b)) && ops[1]?.k === 'reg' && ops[1]?.cls === 'gp'
        ? ops[1].num
        : null;
      const reads = new Set();
      for (let i = 0; i < ops.length; i++) {
        if ((i === di || (i === 1 && pairDestReg != null)) && ops[i].k === 'reg' && !destinationIsRead(mn, i)) continue;
        readRegs(ops[i], reads);
      }
      for (const op of ops) if (op.k === 'mem') readRegs(op, reads);
      for (const r of reads) if (r <= 7 && !written.has(r)) argsRead.add(r);
      if (destReg != null) {
        written.add(destReg);
        if (destReg === 0) x0WriteRows.push(row);
      }
      if (pairDestReg != null) {
        written.add(pairDestReg);
        if (pairDestReg === 0) x0WriteRows.push(row);
      }

      const spMem = (catg === 'load' || catg === 'store') ? ops.find((x) => x.k === 'mem') : null;
      const spWritebackMem = !!(spMem && spMem.base && spMem.base.cls === 'sp' &&
        (spMem.mode === 'pre' || spMem.mode === 'post'));
      if (catg === 'load' || catg === 'store') {
        const mem = spMem;
        if (mem && mem.base && mem.base.cls === 'sp') res.stackAccess++;
      }
      let spEffect = null;
      if (spWritebackMem) {
        const wb = spMem.writebackDisp && spMem.writebackDisp.value != null ? spMem.writebackDisp.value : null;
        spEffect = wb != null
          ? { known: true, delta: Number(-wb) }
          : { known: false, delta: 0 };
      } else if (ops[0] && ops[0].cls === 'sp') {
        const srcIsSp = !!(ops[1] && ops[1].cls === 'sp');
        const immOp = ops[2] && ops[2].k === 'imm' ? ops[2] : null;
        if ((b === 'sub' || b === 'add') && srcIsSp && immOp) {
          const amount = arm64AddSubImmediateValue(immOp);
          spEffect = amount != null
            ? { known: true, delta: b === 'sub' ? Number(amount) : -Number(amount) }
            : { known: false, delta: 0 };
        } else {
          spEffect = { known: false, delta: 0 };
        }
      }
      if (spEffect) spEffects.set(row, spEffect);
      const saveStart = EXCLUSIVE_STORE_RE.test(b) ? 1 : 0;
      for (let i = saveStart; i < ops.length; i++) {
        const op = ops[i];
        if (op.k === 'reg' && op.cls === 'gp') {
          if (op.num === 30 && /^st/.test(b)) res.savesLr = true;
          if (op.num >= 19 && op.num <= 28 && /^st/.test(b)) calleeSaved.add(op.num);
        }
      }

      if (isCall(b)) {
        if (b === 'bl') {
          const t = referenceTarget(b, opsStr);
          res.calls.push({ row, addr, target: t, name: t != null && symbols ? symbols.nameAt(t) || symbols.label(t) : null });
        } else res.indirectCalls++;
        // AAPCS64 calls may clobber x0-x18; BL/BLR also overwrite LR/x30.
        // Keep x19-x29 provenance because those registers are callee-saved.
        for (let r = 0; r <= 18; r++) { pageOf.delete(r); written.add(r); }
        pageOf.delete(30);
      } else if (isReturn(b)) {
        res.returns++;
        spEdges.set(row, { target: null, targetKnown: true, fall: false });
        flowEdges.set(row, { target: null, fall: false });
      } else if (/^b\./.test(b) || b === 'cbz' || b === 'cbnz' || b === 'tbz' || b === 'tbnz') {
        res.condBranches++;
        const t = referenceTarget(b, opsStr);
        const tr = absoluteRowOf(t);
        spEdges.set(row, { target: tr, targetKnown: t != null && tr != null, fall: true });
        if (tr == null) flowIsClosed = false;
        else flowEdges.set(row, { target: tr >= startRow && tr <= end ? tr : null, fall: true });
      } else if (b === 'b') {
        const t = referenceTarget(b, opsStr);
        const tr = absoluteRowOf(t);
        spEdges.set(row, { target: tr, targetKnown: t != null && tr != null, fall: false });
        if (tr == null) flowIsClosed = false;
        else flowEdges.set(row, { target: tr >= startRow && tr <= end ? tr : null, fall: false });
      } else if (OPAQUE_JUMP_RE.test(b)) {
        spEdges.set(row, { target: null, targetKnown: false, fall: false });
        flowIsClosed = false;
      } else if (b === 'brk' || b === 'udf') {
        flowEdges.set(row, { target: null, fall: false });
      }

      // Consume the previous ADRP fact before invalidating a destination. This
      // preserves the canonical `adrp x8; add x8,x8,#imm` pair, but any later
      // overwrite of x8 kills the stale page instead of manufacturing a ref.
      let nextPage = null;
      if (b === 'adrp' && destReg != null && ops[1] && ops[1].value != null) {
        nextPage = { reg: destReg, value: ops[1].value, row };
      } else if (b === 'add') {
        const src = ops[1];
        const imm = ops[2];
        const offset = arm64AddSubImmediateValue(imm);
        if (src?.k === 'reg' && offset != null) {
          const p = pageOf.get(src.num);
          if (p && row - p.row <= 8) stringRefCandidates.push({ row, defRow: p.row, addr: p.value + offset });
        }
      } else if (b === 'ldr') {
        const mem = ops.find((x) => x.k === 'mem');
        if (mem?.base && mem.disp?.value != null) {
          const p = pageOf.get(mem.base.num);
          if (p && row - p.row <= 8) stringRefCandidates.push({ row, defRow: p.row, addr: p.value + mem.disp.value, load: true });
        }
      }
      if (destReg != null) pageOf.delete(destReg);
      if (pairDestReg != null) pageOf.delete(pairDestReg);
      if (nextPage) pageOf.set(nextPage.reg, { value: nextPage.value, row: nextPage.row });
    }
  }
  } finally { cancelPrefetched(); }

  throwIfAborted(signal);
  const spRowSet = new Set(spRows);
  const nextSpRow = new Map();
  for (let i = 0; i + 1 < spRows.length; i++) nextSpRow.set(spRows[i], spRows[i + 1]);
  let spPeak = 0;
  let spExact = true;
  if (spRows.length) {
    const states = new Map();
    const queue = [spRows[0]];
    states.set(spRows[0], { depth: 0, peak: 0 });
    const mergeState = (row, incoming) => {
      const previous = states.get(row);
      if (!previous) {
        states.set(row, incoming);
        queue.push(row);
        return;
      }
      const depth = previous.depth == null || incoming.depth == null
        ? null
        : (previous.depth === incoming.depth ? previous.depth : null);
      const merged = {
        depth,
        peak: Math.max(previous.peak, incoming.peak),
      };
      if (merged.depth !== previous.depth || merged.peak !== previous.peak) {
        states.set(row, merged);
        queue.push(row);
      }
    };
    let head = 0;
    while (head < queue.length) {
      if ((head & 255) === 0) throwIfAborted(signal);
      const row = queue[head++];
      const state = states.get(row);
      if (state.depth == null) spExact = false;
      else spPeak = Math.max(spPeak, state.peak);
      const effect = spEffects.get(row);
      let out = state;
      if (effect) {
        if (state.depth == null || !effect.known) {
          spExact = false;
          out = { depth: null, peak: state.peak };
        } else {
          const depth = state.depth + effect.delta;
          if (depth < 0) {
            spExact = false;
            out = { depth: null, peak: state.peak };
          } else {
            out = { depth, peak: Math.max(state.peak, depth) };
            spPeak = Math.max(spPeak, depth);
          }
        }
      }
      const edge = spEdges.get(row);
      const fall = nextSpRow.get(row);
      const successors = [];
      if (!edge) {
        if (fall != null) successors.push(fall);
      } else {
        if (!edge.targetKnown) {
          spExact = false;
        } else if (edge.target != null && edge.target >= startRow && edge.target <= end) {
          if (spRowSet.has(edge.target)) successors.push(edge.target);
          else spExact = false;
        }
        if (edge.fall && fall != null) successors.push(fall);
      }
      for (const successor of new Set(successors)) mergeState(successor, out);
    }
  }
  res.argRegs = Array.from(argsRead).sort((a, b) => a - b);
  res.frameBytes = spExact ? spPeak : 0;
  res.savesCallee = Array.from(calleeSaved).sort((a, b) => a - b);
  if (x0WriteRows.length && flowIsClosed) {
    const live = reachableRowSet(startRow, end, flowEdges);
    res.setsReturnValue = x0WriteRows.some((r) => live[r - startRow] === 1);
  } else {
    res.setsReturnValue = x0WriteRows.length > 0;
  }
  const name = symbols && symbols.nameAt ? symbols.nameAt(res.startAddr) : null;
  res.model = buildSemanticModel(rawInsns, {
    startRow, endRow: end, name,
    symbolFor: (a) => (symbols ? (symbols.nameAt(a) || null) : null),
    rowOfAddress: (a) => {
      const addrBig = toBigIntOrNull(a);
      if (addrBig == null) return null;
      const rel = addrBig - regionVmAddr;
      if (rel < 0n || (regionSize != null && rel >= regionSize) || rel % 4n !== 0n) return null;
      return Number(rel / 4n);
    },
  });
  const joinRows = new Set();
  for (const bb of res.model?.basicBlocks || []) if (bb.isJoin) joinRows.add(bb.startRow);
  const crossesJoin = (from, to) => {
    for (let r = from + 1; r <= to; r++) if (joinRows.has(r)) return true;
    return false;
  };
  res.stringRefs = stringRefCandidates
    .filter((c) => !crossesJoin(c.defRow, c.row))
    .map((c) => (c.load ? { row: c.row, addr: c.addr, load: true } : { row: c.row, addr: c.addr }));
  const loopSeen = new Set();
  res.loops = [];
  for (const e of res.model?.backEdges || []) {
    const from = regionVmAddr + BigInt(e.from) * 4n;
    const to = regionVmAddr + BigInt(e.to) * 4n;
    const key = from + ':' + to;
    if (loopSeen.has(key)) continue;
    loopSeen.add(key);
    res.loops.push({ from, to });
  }
  if ((truncated || modelRowsDropped) && res.model) res.model.truncated = true;
  if (codeWords && codeWordCount === rows && res.model) {
    res.model.codeWords = codeWords;
    res.model.codeRows = requestedRows;
    // Only the proof of the function end reads these; the model does not.
    res.tailInstructions = tailInstructions;
  }
  res.truncated = truncated || !!res.model?.truncated;
  res.requestedRows = requestedRows;
  res.analyzedRows = rows;
  return res;
}

const CACHE_MAX = 24;
const cache = new LRU(CACHE_MAX);
const analysisInflight = new Map();
const textInflight = new Map();

// Text resolution completeness is tracked per analyzed model. A transient
// backend read failure must not be recorded as "texts resolved", otherwise the
// same cached entry would never retry and the missing strings stay missing
// forever (#5360).
const modelTextsComplete = new WeakMap();
export function modelTextsCompleteFor(model) {
  return !!model && modelTextsComplete.get(model) === true;
}

// Cache and single-flight identity must be bound to the analysis producer, not
// only to region shape: two backends can expose identical region metadata while
// serving different bytes, and a region-only key would return the first
// backend's result for the second one (#5357).
const backendNamespaces = new WeakMap();
let backendNamespaceSeq = 0;
function backendIdentityPart(backend) {
  if (backend == null) return 'none';
  if (typeof backend !== 'object' && typeof backend !== 'function') return 'primitive:' + String(backend);
  let namespace = backendNamespaces.get(backend);
  if (namespace == null) {
    namespace = ++backendNamespaceSeq;
    backendNamespaces.set(backend, namespace);
  }
  // A backend that also exposes a stable binary id gets that identity folded in,
  // so reloading a different binary into the same backend object cannot reuse
  // the previous binary's analysis. Volatile analysis epochs are deliberately
  // excluded: they change during a session and would defeat caching.
  const binaryId = backend.binaryId;
  const stableId = typeof binaryId === 'string' || typeof binaryId === 'number' || typeof binaryId === 'bigint'
    ? String(binaryId)
    : null;
  return stableId == null ? 'ns' + namespace : 'ns' + namespace + ':' + stableId;
}

function cacheKey(backend, region, startRow, endRow, symbols, maxRows = MAX_INSTRUCTIONS, opts = {}) {
  const symbolGen = symbols && symbols.gen != null ? symbols.gen : 0;
  const regionRevision = region?.revision ?? region?.gen ?? region?.generation ?? 0;
  // Region identity is cache authority (#3311): structured values must not
  // collide with their primitive lookalikes through String() coercion, or a
  // malformed region would reuse another region's cached analysis.
  const identityPart = (value) => {
    if (value == null) return '';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return String(value);
    try { return 'structured:' + stableDigest(jsonSafe(value)); } catch { return 'structured:opaque'; }
  };
  const pointerContext = {
    architecture: opts?.architecture ?? opts?.arch ?? null,
    pointerWidth: opts?.pointerWidth ?? null,
    pointerBytes: opts?.pointerBytes ?? opts?.pointerSize ?? null,
    pointerBits: opts?.pointerBits ?? null,
  };
  const pointerPart = [
    identityPart(pointerContext.architecture),
    identityPart(pointerContext.pointerWidth),
    identityPart(pointerContext.pointerBytes),
    identityPart(pointerContext.pointerBits),
  ].join(',');
  return [backendIdentityPart(backend), symbolGen, identityPart(region?.id), identityPart(region?.vmAddr), identityPart(region?.size), identityPart(regionRevision), startRow, endRow, 'rows=' + maxRows, 'ptr=' + pointerPart].join(':');
}

function makeShared(map, key, producer) {
  const controller = new AbortController();
  const entry = {
    controller,
    promise: null,
    waiters: 0,
    settled: false,
    progressListeners: new Set(),
    lastProgress: null,
  };
  const dispatchProgress = (progress) => {
    entry.lastProgress = progress;
    for (const listener of Array.from(entry.progressListeners)) {
      try {
        listener(progress);
      } catch {
        /* progress listener exceptions must not fail the shared producer */
      }
    }
  };
  try {
    entry.promise = Promise.resolve(producer(controller.signal, dispatchProgress))
      .finally(() => {
        entry.settled = true;
        entry.progressListeners.clear();
        if (map.get(key) === entry) map.delete(key);
      });
  } catch (error) {
    entry.settled = true;
    entry.progressListeners.clear();
    entry.promise = Promise.reject(error);
    if (map.get(key) === entry) map.delete(key);
    return entry;
  }
  map.set(key, entry);
  return entry;
}

function abortSharedWithoutWaiters(map, key, entry) {
  if (entry.settled || entry.waiters !== 0) return;
  if (map.get(key) === entry) map.delete(key);
  void Promise.resolve(entry.promise).catch(() => {});
  entry.controller.abort('analysis-no-waiters');
}

function waitShared(map, key, entry, signal, onProgress) {
  let subscription;
  try {
    subscription = analysisAbortSignalMethods(signal);
  } catch (error) {
    abortSharedWithoutWaiters(map, key, entry);
    return Promise.reject(error);
  }
  if (subscription?.signal.aborted) {
    abortSharedWithoutWaiters(map, key, entry);
    return Promise.reject(abortError(subscription.signal));
  }
  entry.waiters++;
  const hasProgressListener = typeof onProgress === 'function';
  if (hasProgressListener) {
    entry.progressListeners?.add(onProgress);
    if (entry.lastProgress != null) {
      try {
        onProgress(entry.lastProgress);
      } catch {
        /* ignore */
      }
    }
  }
  let done = false;
  let onAbort = null;
  return new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      if (hasProgressListener) {
        entry.progressListeners?.delete(onProgress);
      }
      if (subscription && onAbort) {
        try { subscription.removeEventListener.call(subscription.signal, 'abort', onAbort); } catch { recordFallback('analyze:catch_L695'); }
      }
      entry.waiters = Math.max(0, entry.waiters - 1);
      abortSharedWithoutWaiters(map, key, entry);
      fn(value);
    };
    onAbort = () => finish(reject, abortError(subscription?.signal));
    if (subscription) {
      try {
        subscription.addEventListener.call(subscription.signal, 'abort', onAbort, { once: true });
      } catch (error) {
        finish(reject, error);
        return;
      }
    }
    entry.promise.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
    if (subscription && !done) {
      let aborted;
      try { aborted = subscription.signal.aborted; }
      catch (error) { finish(reject, error); return; }
      if (aborted) onAbort();
    }
  });
}

const ADDR_EPOCHS_MAX = 1024;
const addrEpochs = new Map();

function resolveFunctionAddr(region, startRow, opts, value) {
  const fromValue = toBigIntOrNull(value?.startAddr ?? value?.model?.startAddr);
  if (fromValue != null) return fromValue;
  const vmAddr = toBigIntOrNull(region?.vmAddr);
  if (vmAddr != null && Number.isInteger(startRow)) {
    const rawAlign = opts?.instructionAlignment;
    const align = typeof rawAlign === 'number' && Number.isSafeInteger(rawAlign) && rawAlign > 0
      ? BigInt(rawAlign)
      : 4n;
    return vmAddr + BigInt(startRow) * align;
  }
  return null;
}

function bumpAddrEpoch(va) {
  const next = (addrEpochs.get(va) ?? 0) + 1;
  if (addrEpochs.has(va)) addrEpochs.delete(va);
  addrEpochs.set(va, next);
  while (addrEpochs.size > ADDR_EPOCHS_MAX) {
    addrEpochs.delete(addrEpochs.keys().next().value);
  }
  return next;
}

function cancelShared(map, reason) {
  for (const entry of map.values()) {
    void Promise.resolve(entry.promise).catch(() => {});
    try { entry.controller.abort(reason); } catch { recordFallback('analyze:catch_L753'); }
  }
  map.clear();
}

function cancelSharedForAddr(map, targetVa, reason) {
  for (const [k, entry] of Array.from(map.entries())) {
    if (entry.fnAddr !== targetVa) continue;
    map.delete(k);
    void Promise.resolve(entry.promise).catch(() => {});
    try { entry.controller.abort(reason); } catch { recordFallback('analyze:catch_L763'); }
  }
}

let analysisCacheEpoch = 0;

export function clearAnalysisCache() {
  analysisCacheEpoch += 1;
  addrEpochs.clear();
  cache.clear();
  cancelShared(analysisInflight, 'analysis-cache-cleared');
  cancelShared(textInflight, 'analysis-cache-cleared');
}

export function invalidateAnalysisCacheAt(addr) {
  if (addr == null) {
    clearAnalysisCache();
    return;
  }
  const va = toBigIntOrNull(addr);
  if (va == null) return;
  bumpAddrEpoch(va);
  for (const [k, val] of Array.from(cache.map.entries())) {
    const cachedVa = val?._cacheFnAddr ?? toBigIntOrNull(val?.startAddr ?? val?.model?.startAddr);
    if (cachedVa === va) cache.delete(k);
  }
  cancelSharedForAddr(analysisInflight, va, 'analysis-cache-invalidated');
  cancelSharedForAddr(textInflight, va, 'analysis-cache-invalidated');
}

async function ensureTextsForKey(key, backend, res, signal, opts = {}, fnAddr = null) {
  if (res.textsResolved) return res;
  let entry = textInflight.get(key);
  if (!entry) {
    entry = makeShared(textInflight, key, async (producerSignal) => {
      await resolveModelTexts(backend, res.model, MODEL_TEXTS, {
        signal: producerSignal,
        architecture: opts?.architecture ?? opts?.arch,
        pointerWidth: opts?.pointerWidth,
        pointerBytes: opts?.pointerBytes ?? opts?.pointerSize,
        pointerBits: opts?.pointerBits,
      });
      // Only a complete resolution is final. An incomplete one leaves the entry
      // unresolved so a later request retries instead of retrying never (#5360).
      if (!producerSignal.aborted) {
        res.textsResolved = modelTextsCompleteFor(res.model);
      }
      return res;
    });
    entry.fnAddr = fnAddr ?? res?._cacheFnAddr ?? resolveFunctionAddr(null, null, opts, res);
  }
  return waitShared(textInflight, key, entry, signal);
}

export async function analyzeFunctionCached(backend, region, startRow, endRow, symbols, onProgress, opts = {}) {
  const signal = opts?.signal || null;
  analysisAbortSignalMethods(signal);
  throwIfAborted(signal);
  const budget = rowBudget(opts);
  const key = cacheKey(backend, region, startRow, endRow, symbols, budget, opts);
  const wantTexts = opts.texts !== false;
  const fnAddr = resolveFunctionAddr(region, startRow, opts, null);
  let res = cache.get(key);
  if (res) {
    if (typeof onProgress === 'function') onProgress(1);
  } else {
    let entry = analysisInflight.get(key);
    if (!entry) {
      const epoch = analysisCacheEpoch;
      const startAddrEpoch = fnAddr == null ? 0 : (addrEpochs.get(fnAddr) ?? 0);
      entry = makeShared(analysisInflight, key, async (producerSignal, dispatchProgress) => {
        const value = await analyzeFunction(
          backend, region, startRow, endRow, symbols, dispatchProgress,
          { ...opts, maxRows: budget, signal: producerSignal },
        );
        value.textsResolved = false;
        const resolvedAddr = resolveFunctionAddr(region, startRow, opts, value);
        if (resolvedAddr != null) value._cacheFnAddr = resolvedAddr;
        const effectiveAddr = fnAddr ?? resolvedAddr;
        const currentAddrEpoch = effectiveAddr == null ? 0 : (addrEpochs.get(effectiveAddr) ?? 0);
        const expectedAddrEpoch = fnAddr != null ? startAddrEpoch : 0;
        if (!producerSignal.aborted && epoch === analysisCacheEpoch && currentAddrEpoch === expectedAddrEpoch) {
          cache.set(key, value);
        }
        return value;
      });
      entry.fnAddr = fnAddr;
    }
    res = await waitShared(analysisInflight, key, entry, signal, onProgress);
  }
  if (wantTexts && !res.textsResolved) {
    try {
      const textFnAddr = fnAddr ?? res?._cacheFnAddr ?? resolveFunctionAddr(region, startRow, opts, res);
      await ensureTextsForKey(key, backend, res, signal, opts, textFnAddr);
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      /* keep analysis */
    }
  }
  throwIfAborted(signal);
  return res;
}

async function mapBounded(items, limit, mapper, signal) {
  if (!items.length) return [];
  const out = new Array(items.length);
  let next = 0;
  const workers = Math.max(1, Math.min(items.length, Math.floor(limit) || 1));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (true) {
      throwIfAborted(signal);
      const index = next++;
      if (index >= items.length) return;
      out[index] = await mapper(items[index], index);
    }
  }));
  throwIfAborted(signal);
  return out;
}

export async function resolveModelTexts(backend, model, limit = MODEL_TEXTS, opts = {}) {
  const signal = opts?.signal || null;
  assertAbortSignalCompatible(signal);
  throwIfAborted(signal);
  if (!model || !backend || !model.addressRefs.length) {
    if (model) modelTextsComplete.set(model, true);
    return model;
  }
  const pointerContext = {
    architecture: opts?.architecture ?? opts?.arch ?? model?.architecture ?? model?.arch ?? backend?.architecture ?? backend?.arch ?? null,
    pointerWidth: opts?.pointerWidth ?? model?.pointerWidth ?? backend?.pointerWidth ?? null,
    pointerBytes: opts?.pointerBytes ?? model?.pointerBytes ?? backend?.pointerBytes ?? null,
    pointerBits: opts?.pointerBits ?? model?.pointerBits ?? backend?.pointerBits ?? null,
  };
  const pointerWidth = resolvePointerBytes(pointerContext);
  const wanted = [];
  const seen = new Set();
  const hasDirectRef = new Set();
  const hasLoadRef = new Set();
  for (const r of model.addressRefs) {
    const k = r.addr.toString();
    if (r.load) hasLoadRef.add(k);
    else hasDirectRef.add(k);
    if (seen.has(k)) continue;
    if (wanted.length >= limit) continue;
    seen.add(k);
    wanted.push(r.addr);
  }
  // Transient backend failures are tolerated per reference, but they make the
  // resolution incomplete: the caller must be able to tell "no text here" from
  // "the read failed" so it can retry later (#5360).
  let readFailures = 0;
  const read = async (addr) => {
    try {
      return await awaitAbortable(backend.readAt(addr, 120, true, { signal }), signal);
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      readFailures += 1;
      return null;
    }
  };
  const texts = new Map();
  const indirect = new Set();
  const rawBytesByKey = new Map();
  const got = await mapBounded(wanted, MODEL_TEXT_READ_CONCURRENCY, read, signal);
  throwIfAborted(signal);
  const deref = [];
  got.forEach((g, i) => {
    const key = wanted[i].toString();
    if (hasLoadRef.has(key) && isReadOnlyRead(g) && g.bytes && g.bytes.length >= 4) {
      rawBytesByKey.set(key, Array.from(g.bytes.slice(0, 8)));
    }
    if (looksLikeText(g, { allowShortRoData: hasDirectRef.has(key) })) {
      texts.set(key, g.text);
      return;
    }
    if (pointerWidth != null && g && g.found && g.bytes && g.bytes.length >= pointerWidth) deref.push({ i, bytes: g.bytes });
  });
  if (deref.length) {
    const ptrs = deref.map((d) => {
      const p = pointerAt(d.bytes, pointerContext);
      return p != null && p >= 0x40n ? p : null;
    });
    const got2 = await mapBounded(
      ptrs,
      MODEL_TEXT_READ_CONCURRENCY,
      (ptr) => ptr == null ? Promise.resolve(null) : read(ptr),
      signal,
    );
    throwIfAborted(signal);
    got2.forEach((g, k) => {
      if (!looksLikeText(g, { allowShortRoData: true })) return;
      const key = wanted[deref[k].i].toString();
      texts.set(key, g.text);
      indirect.add(key);
    });
  }
  throwIfAborted(signal);
  const resolved = attachTexts(model, texts, indirect);
  // attachTexts() skips empty strings via truthy check; attach 0-char .rodata strings here
  // and preserve raw 4/8-byte read-only literal pool bytes for non-string loads.
  for (const r of resolved.addressRefs || []) {
    const key = r.addr.toString();
    if (r.text === undefined && texts.has(key)) {
      const text = texts.get(key);
      r.text = text;
      r.viaPointer = indirect.has(key);
      if (r.value) {
        r.value.kind = 'string';
        r.value.text = text;
        r.value.viaPointer = indirect.has(key);
      }
    }
    if (r.load) {
      const raw = rawBytesByKey.get(key);
      if (raw && raw.length >= 4) r.bytes = raw;
    }
  }
  for (const b of resolved.semantic || []) {
    for (const ref of b.refs || []) {
      const key = ref.addr.toString();
      if (ref.text === undefined && texts.has(key)) ref.text = texts.get(key);
    }
  }
  if (resolved.facts?.stringRefs) {
    let attachedEmpty = false;
    for (const s of resolved.facts.stringRefs) {
      const key = s.addr.toString();
      if (s.text === undefined && texts.has(key)) {
        s.text = texts.get(key);
        attachedEmpty = true;
      }
    }
    if (attachedEmpty) {
      resolved.facts.strings = resolved.facts.stringRefs
        .filter((s) => typeof s.text === 'string')
        .map((s) => s.text);
    }
  }
  modelTextsComplete.set(resolved, readFailures === 0);
  return resolved;
}

function isReadOnlySectionName(region) {
  if (typeof region !== 'string' || !region) return false;
  return /(?:^|,)\.(?:rodata|rdata)(?:\.|\$|$)|(?:^|,)__(?:cstring|const|ustring|oslog)(?:$|\b)/i.test(region);
}

function isReadOnlyRead(g) {
  if (!g || !g.found) return false;
  if (g.readOnly === true) return true;
  return isReadOnlySectionName(g.region);
}

function looksLikeText(g, { allowShortRoData = false } = {}) {
  if (!g || !g.found || typeof g.text !== 'string') return false;
  if (!g.terminated) return false;
  if (g.text.length >= 2) {
    return /[\p{L}\p{N}]/u.test(g.text);
  }
  if (!allowShortRoData || !isReadOnlyRead(g)) return false;
  if (g.text.length === 0) {
    if (g.bytes && g.bytes.length > 0 && g.bytes[0] !== 0) return false;
    return true;
  }
  if (g.text.length === 1) {
    const code = g.text.charCodeAt(0);
    if (code < 0x20 || code > 0x7e) return false;
    if (g.bytes && g.bytes.length >= 2 && (g.bytes[0] !== code || g.bytes[1] !== 0)) return false;
    return true;
  }
  return false;
}

export function pointerAt(bytes, opts = {}) {
  if (!bytes || bytes.length < 4) return null;
  let context = opts;
  if (typeof opts === 'string') context = { architecture: opts };
  else if (typeof opts === 'number') context = { pointerBytes: opts };

  const pointerWidth = resolvePointerBytes(context);
  if (pointerWidth == null || bytes.length < pointerWidth) return null;

  let v = 0n;
  for (let i = pointerWidth - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
  if (v === 0n) return null;
  if (pointerWidth === 4 || v < 0x0001000000000000n) return v;

  const rawArchitecture = context?.architecture ?? context?.arch ?? context?.cpu ?? null;
  if (typeof rawArchitecture !== 'string') return null;
  const architecture = rawArchitecture.trim().toLowerCase();
  if (architecture !== 'arm64' && architecture !== 'arm64e') return null;
  const canonical = v & 0x0000ffffffffffffn;
  return canonical === 0n ? null : canonical;
}

const HINTS = [
  [/malloc|calloc|realloc|operator new|_Znwm/i, 'メモリを確保'],
  [/free|operator delete|_ZdlPv/i, 'メモリを解放'],
  [/memcpy|memmove|bcopy/i, 'データをコピー'],
  [/memset|bzero/i, 'データを埋める'],
  [/strcmp|strncmp|memcmp/i, '文字列を比較'],
  [/strlen|strnlen/i, '文字列の長さを調べる'],
  [/strcpy|strncpy|strcat|snprintf|sprintf|asprintf/i, '文字列を組み立て'],
  [/printf|NSLog|os_log|fprintf/i, 'ログを出力'],
  [/objc_msgSend/i, 'Objective-C のメソッドを呼び出し'],
  [/objc_retain|objc_release|objc_autorelease/i, '参照カウントを操作'],
  [/swift_(retain|release|allocObject)/i, 'Swift のオブジェクトを管理'],
  [/open|fopen|read|write|close|NSFileManager/i, 'ファイルを読み書き'],
  [/socket|connect|send|recv|CFNetwork|NSURLSession|curl/i, 'ネットワーク通信'],
  [/SecItem|Keychain/i, 'キーチェーン（秘密情報）を操作'],
  [/CC(Crypt|SHA|HMAC)|AES|SHA256|MD5|CryptoKit/i, '暗号・ハッシュ計算'],
  [/pthread|dispatch_(async|sync)|NSOperation/i, '並行処理'],
  [/NSUserDefaults|CFPreferences/i, '設定を読み書き'],
  [/UIAlert|NSAlert|presentViewController/i, '画面を表示'],
  [/sqlite3|CoreData|NSManagedObject/i, 'データベースを操作'],
  [/gettimeofday|mach_absolute_time|NSDate|clock/i, '時刻を取得'],
  [/rand|arc4random|SecRandom/i, '乱数を生成'],
  [/dlopen|dlsym/i, '動的にライブラリを読み込み'],
  [/ptrace|sysctl|isDebug|AmIBeingDebugged/i, 'デバッガの検出（解析対策の可能性）'],
];

export function guessPurpose(calls) {
  if (!Array.isArray(calls)) return [];
  const hits = [];
  for (const c of calls) {
    if (!c?.name) continue;
    for (const [re, label] of HINTS) if (re.test(c.name) && !hits.includes(label)) hits.push(label);
  }
  return hits;
}

export function describeFunction(res, name) {
  const lines = [];
  const ja = pick(true, false);
  const who = name ? '「' + name + '」' : 'この関数';
  const directCalls = Array.isArray(res.calls) ? res.calls : [];
  const indirectCalls = Number.isSafeInteger(res.indirectCalls) && res.indirectCalls > 0
    ? res.indirectCalls
    : 0;
  if (!ja) {
    const hasCalls = directCalls.length > 0 || indirectCalls > 0;
    lines.push(`${name || 'This function'} spans ${res.instructions} instructions.`);
    if (res.savesLr) lines.push('It saves the return address.');
    else if (hasCalls) lines.push('It never saves the return address.');
    else lines.push('It never saves the return address — a leaf function that calls nothing.');
    if (res.loops.length) lines.push(`There are ${res.loops.length} backward branches, so it loops.`);
    if (directCalls.length) {
      lines.push('It calls: ' + directCalls.slice(0, 8).map((c) => {
        if (typeof c?.name === 'string' && c.name) return c.name;
        if (typeof c?.target === 'bigint') return '0x' + c.target.toString(16);
        if (typeof c?.target === 'number' && Number.isSafeInteger(c.target)) return '0x' + c.target.toString(16);
        return 'an unknown target';
      }).join(', '));
    }
    if (indirectCalls) {
      lines.push(`It makes ${indirectCalls} indirect call${indirectCalls === 1 ? '' : 's'}; the target is not known statically.`);
    }
    return lines;
  }
  if (res.instructions <= 6) lines.push(who + 'はとても短く、命令は ' + res.instructions + ' 個だけです。値をそのまま返すだけ、といった小さな処理でしょう。');
  else if (res.instructions < 60) lines.push(who + 'は命令 ' + res.instructions + ' 個。ひと目で追える大きさです。');
  else if (res.instructions < 400) lines.push(who + 'は命令 ' + res.instructions + ' 個。それなりの処理をしています。');
  else lines.push(who + 'は命令 ' + res.instructions + ' 個もあります。大きな処理か、コンパイラが他の関数を取り込んだ結果でしょう。');

  if (res.savesLr || directCalls.length || indirectCalls) {
    if (directCalls.length) {
      const named = directCalls.filter((c) => c?.name);
      if (named.length) {
        const list = [];
        for (const c of named) if (!list.includes(c.name)) list.push(c.name);
        lines.push('中で ' + list.slice(0, 6).map((n) => '「' + n + '」').join('、') + (list.length > 6 ? ' などあわせて ' + list.length + ' 種類' : '') + ' を呼んでいます。');
      } else lines.push(directCalls.length + ' 回、別の関数を呼んでいます（名前の情報は残っていません）。');
    }
    if (indirectCalls) lines.push('レジスタ経由の呼び出しが ' + indirectCalls + ' か所あります。行き先は実行してみないと分かりません（関数ポインタや Objective-C のメソッド呼び出しです）。');
  } else lines.push('他の関数は呼んでいません。自分だけで完結する末端の処理です。');

  const purpose = guessPurpose(directCalls);
  if (purpose.length) lines.push('呼んでいる相手から推測すると、' + purpose.slice(0, 4).join('・') + '、といったことをしていそうです。');
  if (res.loops.length) lines.push('前の行へ戻る分岐（後方分岐）が ' + res.loops.length + ' か所あり、ループの可能性があります。正確な判定には CFG（制御フローグラフ）のバックエッジ解析が必要です。');
  else if (res.condBranches === 0) lines.push('条件分岐がないので、上から下へ一直線に流れます。いちばん読みやすい形です。');
  else lines.push('条件分岐が ' + res.condBranches + ' か所。if 文で枝分かれしています。');

  if (res.argRegs.length) lines.push('自分で値を入れる前に ' + res.argRegs.map((n) => 'x' + n).join('、') + ' を読んでいるので、引数を ' + res.argRegs.length + ' 個くらい受け取っていそうです。');
  else lines.push('整数引数レジスタ（x0〜x7）を参照していないため、整数レジスタ引数はなさそうです（浮動小数点／SIMD 引数の v0〜v7 やスタック引数は別途確認が必要です）。');
  if (res.setsReturnValue) lines.push('戻る前に x0 を更新しているため、戻り値を返している可能性があります（void 関数が一時レジスタとして x0 を書き換える場合や、v0 で浮動小数点を返す場合もあります）。');
  if (res.frameBytes > 0) lines.push('スタックを ' + res.frameBytes + ' バイト確保しています。' + (res.frameBytes >= 256 ? 'かなり大きいので、配列やバッファを置いている可能性があります。' : 'ローカル変数の置き場です。'));
  if (res.savesCallee.length >= 4) lines.push('x19〜x28 を ' + res.savesCallee.length + ' 本も退避しているので、値をたくさん抱えて動く関数です。');
  const notes = [];
  if (res.usesFloat) notes.push('小数の計算');
  if (res.usesSimd) notes.push('まとめて処理する SIMD 命令');
  if (res.usesAtomic) notes.push('スレッド間で壊れないようにする排他アクセス');
  if (res.hasTrap) notes.push('「ここには来ないはず」という停止命令');
  if (notes.length) lines.push(notes.join('、') + ' が出てきます。');
  if (res.dataRows > 0) lines.push('命令として読めない 4 バイトが ' + res.dataRows + ' 行あります。定数や飛び先表などのデータが混ざっています。');
  if (res.truncated) {
    const analyzedRows = Number.isFinite(res.analyzedRows) && res.analyzedRows > 0
      ? Math.floor(res.analyzedRows)
      : MAX_INSTRUCTIONS;
    lines.push('※ 大きすぎるため、先頭から ' + analyzedRows.toLocaleString() + ' 命令ぶんだけを見ています。');
  }
  return lines;
}
