/*
 * Analysis worker: file I/O, Mach-O parsing, Capstone disassembly, search.
 * Runs off the main thread so scrolling and tapping never wait on it.
 *
 * Classic worker (not a module) because capstone.js is a UMD bundle that has
 * to come in through importScripts(). It loads on the first disassembly.
 */
/// <reference path="./types/globals.d.ts" />
'use strict';

importScripts('./macho.js', './words.js', './worker-budget.js', './objc-stub-recovery.js', './address-provenance.js', './binary/elf-string-window.js', './binary/string-scan-core.js');
const WORKER_BUDGET = globalThis.HexWorkerBudget;

/* ── Constants ──────────────────────────────────────────────── */

const INSN_SIZE = 4;                 // ARM64 is fixed width — 1 row == 4 bytes
const CS_INSN_STRUCT = 240;          // sizeof(cs_insn) in this build
const OFF_ADDRESS = 8, OFF_SIZE = 16, OFF_MNEMONIC = 42, OFF_OP_STR = 74;

const CHUNK_ROWS = 1024;             // 4 KiB of code per chunk
const CHUNK_BYTES = CHUNK_ROWS * INSN_SIZE;
const BLOCK_BYTES = 256 * 1024;      // file read granularity
const BLOCK_CACHE = 16;              // ~4 MiB of raw file bytes
const SEARCH_BLOCK_HEX = 512 * 1024;
const SEARCH_BLOCK_ASM = 128 * 1024; // smaller: disassembly makes blocks slower
const SEARCH_LIMIT = 1000;
const HEADER_MAX = 4 * 1024 * 1024;  // cap on load-command area we will read

const SYMBOL_MAX = 400_000;          // シンボルはこれ以上読まない（メモリ保護）
const STRTAB_MAX = 48 * 1024 * 1024;
// #8838: cap the raw data_in_code_entry[] payload we're willing to read. Each
// record is 8 bytes; 8 MiB bounds ~1M entries, well past anything a real
// Mach-O file declares. Anything larger is truncated and the excluded range
// set is treated as incomplete (function starts are then not blessed as
// complete exact evidence).
const DATA_IN_CODE_MAX = 8 * 1024 * 1024;
/* 文字列一覧の上限。20000 で切っていたころは、The Battle Cats の
   メソッド名 37161 本のうち 17161 本が黙って消えていた（＝機能の 46%）。
   1 本あたり数十バイトなので、この数でも数十 MB には届かない。 */
const STRINGS_LIMIT = 500_000;
const STRINGS_MIN = 4;               // これより短い文字列は拾わない
const XREF_LIMIT = 2000;
const SCAN_BLOCK = 1024 * 1024;      // 生スキャンの読み取り単位

/* プログラム全体の索引（呼び出し関係とデータ参照）の上限。
   ここを超えるファイルでは索引を打ち切り、その旨を伝える。黙って嘘をつかない。

   最初から上限ぶんを確保すると 28 MB のアプリでも 100 MB 以上を占めるので、
   小さく取って足りなくなったら倍にする。上限は「これ以上は現実的でない」線。
   実測: The Battle Cats（18 MB のコード）で bl 695k / データ参照 422k。
   ここを 500k で切っていたころは、呼び出し関係の 28% が黙って消えていた。 */
const MAX_EDGES = 8_000_000;         // bl の辺
const MAX_REFS = 8_000_000;          // データへの参照
const EDGES_INITIAL = 262_144;       // 最初に確保する数（足りなければ倍々に伸ばす）
const MAX_KIND_WORDS = 16 * 1024 * 1024;  // 語ごとの分類を持つ上限（= 64 MiB のコード）
const PROGRAM_INDEX_BUDGET_BYTES = WORKER_BUDGET.PROGRAM_INDEX_BYTES;
const FUNCTION_CANDIDATE_BUDGET = WORKER_BUDGET.FUNCTION_AUX_SLOTS;

/* ── State ──────────────────────────────────────────────────── */

let file = null;
let fileSize = 0n;
let regions = new Map();
let slices = [];                      // 解析済みのスライス（アーキテクチャごと）
let cs = null;                        // { M, handle, hp }
let csError = null;
let currentEpoch = 0;
let committedEpoch = 0; // Epoch owning the file, not a skipped or failed replacement.
// The backend may need both workers to open the same file. Hold just the
// previous session until it acknowledges or discards this tentative result.
let stagedOpen = null;
/** @type {{id: unknown, epoch: number, cancelled: boolean, transactional: boolean} | null} */
let latestOpen = null;
let openChain = Promise.resolve();
const activeRequests = new Map();             // "${epoch}:${id}" -> { id, epoch }
const scheduledRequests = new Set();          // { id, epoch, cancelled }
const cancelledRequests = new Set();          // "${epoch}:${id}"
const requestKey = (epoch, id) => `${epoch}:${id}`;

const blocks = new Map();             // blockIndex -> Uint8Array (insertion-ordered LRU)
const blockInflight = new Map();       // blockIndex or field window key -> { epoch, file, promise }

/* ── Messaging ──────────────────────────────────────────────── */

// REG-INDEX-LEASE (#10211, scan-parallel-equivalence.test.mjs): the
// backend can hold a foreground lease across two background requests.
// Finishing the first request must not release the second one.
let backendIndexPaused = false;
function setBackendIndexPaused(paused) {
  backendIndexPaused = paused;
  globalThis.HexScanCore?.setIndexPaused?.(paused);
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (!msg || typeof msg !== 'object') return;
  if (typeof msg.t !== 'string') {
    if (msg.id != null) post({ t: 'err', id: msg.id, epoch: msg.epoch, error: 'Invalid request.' });
    return;
  }
  if (msg.t === 'indexPriority') {
    if (msg.epoch === currentEpoch) setBackendIndexPaused(msg.paused === true);
    return;
  }
  // REG-OPEN-ACK (tests/audit-9993-legacy-worker.test.mjs): after
  // adopting byte 55, a peer can still fail its commit. Keep byte 11
  // and its epoch recoverable until both exact requests acknowledge.
  if (msg.t === 'releaseOpen') {
    if (stagedOpen?.confirmed && stagedOpen.id === msg.openRequestId && stagedOpen.epoch === msg.epoch) {
      stagedOpen = null;
    }
    return;
  }
  if (msg.t === 'cancel' && msg.openOutcome === 'commit') {
    const { id, epoch, openRequestId } = msg;
    // REG-LEGACY-OWNER (tests/audit-9993-legacy-worker.test.mjs):
    // an unidentified commit cannot consume id 13's rollback snapshot.
    if (openRequestId == null) return;
    if (epoch !== currentEpoch || stagedOpen?.epoch !== epoch || stagedOpen.id !== openRequestId) {
      post({ t:'err', id, epoch, error:'Staged open no longer belongs to this request.' });
      return;
    }
    committedEpoch = epoch;
    stagedOpen.confirmed = true;
    post({ t:'ok', id, epoch, result:{ openRequestId } });
    return;
  }
  if (msg.t === 'cancel' || msg.t === 'cancelSearch') {
    // REG-LEGACY-OWNER (tests/audit-9993-legacy-worker.test.mjs): a
    // delayed epoch-2 rollback for id 12 must neither cancel id 13's IO
    // nor restore 0x11 over its confirmed 0x33. Check before waking jobs.
    if (msg.openOutcome === 'rollback') {
      const owner = stagedOpen ?? (latestOpen?.transactional ? latestOpen : null);
      if (!owner || msg.openRequestId == null || msg.openRequestId !== owner.id ||
          msg.epoch !== owner.epoch || msg.epoch !== currentEpoch) return;
    }
    if (msg.requestId == null && msg.epoch === currentEpoch) setBackendIndexPaused(false);
    else globalThis.HexScanCore?.wakeIndex?.();
    // REG-OPEN-PARTICIPANT (tests/capstone-lazy-load.test.mjs): cancel
    // can cross the open reply. Restore the prior epoch only for the
    // staged request itself, never for a different RPC in the same epoch.
    const cancelStaged = !stagedOpen?.confirmed && msg.requestId != null && msg.requestId === stagedOpen?.id && msg.epoch === stagedOpen.epoch;
    if (cancelStaged || msg.openOutcome === 'rollback') {
      if (stagedOpen) {
        committedEpoch = stagedOpen.previousEpoch;
        restoreOpen(stagedOpen.previous);
        stagedOpen = null;
      }
      currentEpoch = committedEpoch;
    }
    for (const entry of scheduledRequests) {
      if ((msg.requestId == null || msg.requestId === entry.id) &&
          (msg.epoch == null || msg.epoch === entry.epoch)) {
        // Only active requests own a cancellation key and can clear it.
        entry.cancelled = true;
      }
    }
    for (const [key, entry] of activeRequests) {
      if ((msg.requestId == null || msg.requestId === entry.id) &&
          (msg.epoch == null || msg.epoch === entry.epoch)) cancelledRequests.add(key);
    }
    return;
  }
  const hasEpoch = msg.epoch != null;
  if (hasEpoch && (!Number.isSafeInteger(msg.epoch) || msg.epoch < 0)) {
    if (msg.id != null) post({ t: 'err', id: msg.id, epoch: msg.epoch, error: 'Invalid analysis request epoch.' });
    else post({ t: 'fatal', error: 'Invalid analysis request epoch.' });
    return;
  }
  const reqEpoch = hasEpoch ? msg.epoch : currentEpoch;
  const isOpen = msg.t === 'open';
  const background = msg.analysisPriority === 'background'
    && (msg.t === 'scanProgram' || msg.t === 'guessFunctions' || msg.t === 'classifyExecutableCoverage');
  const scheduledEntry = { id: msg.id, epoch: reqEpoch, cancelled: false, background, transactional: isOpen && !!msg.transactional };
  if (isOpen) {
    if (reqEpoch < currentEpoch) {
      if (msg.id != null) post({ t: 'err', id: msg.id, epoch: reqEpoch, error: 'Stale analysis request.' });
      else post({ t: 'fatal', error: 'Stale analysis request.' });
      return;
    }
    // REG-LATE-OPEN-CANCEL (tests/capstone-lazy-load.test.mjs): resolve
    // epoch 2 before epoch 3 reads its 16 bytes. A late cancel for 2
    // must never restore the 9-byte file over the active read.
    if (stagedOpen) {
      if (!stagedOpen.confirmed) restoreOpen(stagedOpen.previous);
      stagedOpen = null;
    }
    setBackendIndexPaused(false);
    currentEpoch = reqEpoch;
    latestOpen = scheduledEntry;
  }
  const reqKey = msg.id != null ? requestKey(reqEpoch, msg.id) : null;
  scheduledRequests.add(scheduledEntry);
  let activeEntry = null;
  const run = async () => {
    if (reqEpoch !== currentEpoch) throw new Error('Stale analysis request.');
    if (scheduledEntry.cancelled || (reqKey != null && cancelledRequests.has(reqKey))) {
      throw new Error('Analysis request cancelled.');
    }
    if (reqKey != null) {
      if (activeRequests.has(reqKey)) {
        throw new Error(`Duplicate active request id ${msg.id} for epoch ${reqEpoch}.`);
      }
      activeEntry = { id: msg.id, epoch: reqEpoch };
      activeRequests.set(reqKey, activeEntry);
    }
    return handle(hasEpoch ? msg : { ...msg, epoch: reqEpoch });
  };
  try {
    /* File opens mutate all worker state, so serialize them and chain dependent requests. */
    const task = isOpen ? openChain.then(run, run) : openChain.then(run);
    if (isOpen) openChain = task.then(() => undefined, () => undefined);
    const result = await task;
    if (isOpen && !msg.transactional) committedEpoch = reqEpoch;
    if (msg.id != null) {
      const transfer = result && typeof result === 'object' && '__transfer' in result ? result.__transfer : undefined;
      post({ t: 'ok', id: msg.id, epoch: reqEpoch, result }, transfer);
    }
  } catch (err) {
    // REG-INDEX-RESTORE (#10211, scan-parallel-equivalence.test.mjs):
    // after a failed open, a resume addressed to the failed epoch will
    // be ignored. Drop its pause here unless rollback already ran or a
    // newer open owns the worker.
    if (latestOpen === scheduledEntry && currentEpoch === reqEpoch) {
      currentEpoch = committedEpoch;
      setBackendIndexPaused(false);
    }
    if (msg.id != null) post({ t: 'err', id: msg.id, epoch: reqEpoch, error: errText(err) });
    else post({ t: 'fatal', error: errText(err) });
  } finally {
    if (latestOpen === scheduledEntry) latestOpen = null;
    scheduledRequests.delete(scheduledEntry);
    // REG-INDEX-OWNER (#10211, scan-parallel-equivalence.test.mjs): a
    // request-id cancellation can leave the next scan parked forever.
    // Never release another live scan's hold or a newer file's pause.
    if (background && reqEpoch === currentEpoch && !backendIndexPaused
        && ![...scheduledRequests].some(entry => entry.epoch === reqEpoch && entry.background)) {
      globalThis.HexScanCore?.setIndexPaused?.(false);
    }
    if (reqKey != null && activeEntry != null && activeRequests.get(reqKey) === activeEntry) {
      activeRequests.delete(reqKey);
      cancelledRequests.delete(reqKey);
    }
  }
};

function cancelled(requestId, epoch = currentEpoch) {
  if (epoch != null && epoch !== currentEpoch) return true;
  return requestId != null && cancelledRequests.has(requestKey(epoch, requestId));
}
function scanProgress(requestId, epoch, done, all, hits) {
  self.postMessage({ t: 'scanProgress', requestId, epoch, done, all, hits });
}

function post(m, transfer) {
  if (transfer && transfer.length) {
    if (m.result) delete m.result.__transfer;
    self.postMessage(m, transfer);
  } else {
    if (m.result) delete m.result.__transfer;
    self.postMessage(m);
  }
}

function errText(err) {
  if (err == null) return 'Unknown error.';
  if (typeof err === 'string') return err;
  if (err.message) return String(err.message);
  return String(err);
}

async function handle(msg) {
  const ops = typeof workerOperations === 'undefined' ? rawWorkerOperations : workerOperations;
  switch (msg.t) {
    case 'open':    return openFile(msg.file, msg);
    case 'setRegions': return setRegions(msg.regions);
    case 'chunk':   return ops.getChunk(msg);
    case 'search':  return ops.runSearch(msg);
    case 'probe':   return probeCapstone();
    case 'analyze': return analyzeSlice(msg);
    case 'strings': return scanStrings(msg);
    case 'xrefs':   return ops.findXrefs(msg);
    case 'readAt':  return readAtAddress(msg);
    case 'guessFunctions': return ops.guessFunctions(msg);
    case 'scanProgram': return ops.scanProgram(msg);
    case 'fieldAccess': return findFieldAccess(msg);
    case 'valueShapes': return scanValueShapes(msg);
    case 'getScanMeta': return ops.getScanMeta(msg);
    case 'classifyExecutableCoverage': return classifyExecutableCoverage(msg);
    default: throw new Error('Unknown request: ' + msg.t);
  }
}

/* ── Worker-private scan caches & streaming helpers (below handle for VM test slice) ── */

// worker-legacy.js can also run standalone, without the production entrypoint.
const rawWorkerOperations = Object.freeze({
  getChunk, runSearch, findXrefs, guessFunctions, scanProgram, getScanMeta,
});

const STREAM_SCAN_BLOCK = 4 * 1024 * 1024;
const META_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const META_DATA_PTR_CAP = 1_000_000;
const __metaReadCacheByReq = new Map();

function minBigInt(a, b) {
  return a < b ? a : b;
}

function buildSortedStringRanges(ranges) {
  if (!ranges || !ranges.length) return [];
  const sorted = [];
  for (const r of ranges) {
    if (!r) continue;
    const start = typeof r.start === 'bigint' ? r.start : BigInt(r.start);
    const end = typeof r.end === 'bigint' ? r.end : BigInt(r.end);
    if (end > start) sorted.push({ start, end });
  }
  if (!sorted.length) return [];
  sorted.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = merged[merged.length - 1];
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function inSortedRanges(addr, sortedRanges) {
  let lo = 0, hi = sortedRanges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = sortedRanges[mid];
    if (addr < r.start) hi = mid - 1;
    else if (addr >= r.end) lo = mid + 1;
    else return true;
  }
  return false;
}

function canonicalProgramKind(w, fastKind) {
  w >>>= 0;
  if (w === 0) return Words.KIND.TRAP;
  if (((w & 0x7f20001f) >>> 0) === 0x6a20001f) return Words.KIND.LOGIC;
  if (((w & 0x7f800000) >>> 0) === 0x13800000) return Words.KIND.SHIFT;
  if (((w & 0x5f200000) >>> 0) === 0x1e000000) return Words.KIND.FCONV;
  if (((w & 0xff3fe000) >>> 0) === 0x04000000) return Words.KIND.ARITH;
  return fastKind === Words.KIND.LITERAL ? Words.KIND.LOAD : fastKind;
}

function createYielder(intervalMs = 16) {
  const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now()
    : () => Date.now();
  let lastYield = now();
  return async function maybeYield() {
    const t = now();
    if (t - lastYield >= intervalMs) {
      lastYield = t;
      await yieldToQueue();
    }
  };
}

async function readScanBlock(offset, length) {
  const sourceFile = file;
  const size = num(fileSize);
  const start = num(offset);
  if (length <= 0 || start < 0 || start >= size) return new Uint8Array(0);
  if (!sourceFile || typeof sourceFile.slice !== 'function') return readRange(offset, length);
  const end = Math.min(start + length, size);
  return new Uint8Array(await sourceFile.slice(start, end).arrayBuffer());
}

async function readMetadataRange(offset, length, requestId, epoch = currentEpoch) {
  if (requestId == null) return readRange(offset, length);
  const reqEntry = __metaReadCacheByReq.get(requestKey(epoch ?? currentEpoch, requestId));
  if (!reqEntry || reqEntry.file !== file || reqEntry.epoch !== currentEpoch) {
    return readRange(offset, length);
  }
  const spanKey = `${offset}:${length}`;
  const cached = reqEntry.buffers.get(spanKey);
  if (cached) return cached;
  const buf = await readRange(offset, length);
  if (reqEntry.file === file && reqEntry.epoch === currentEpoch &&
      reqEntry.bytes + buf.byteLength <= META_CACHE_MAX_BYTES) {
    reqEntry.buffers.set(spanKey, buf);
    reqEntry.bytes += buf.byteLength;
  }
  return buf;
}

/* ── Capstone ───────────────────────────────────────────────── */

let csPromise = null;

// REG-CAPSTONE-LAZY-SCRIPT: capstone.js (331 KB) used to load with the worker,
// so every file open paid for it, and one failed fetch killed the worker for
// file reads, strings and symbols too. Load it with the engine it belongs to:
// a failure is then an ordinary initCapstone() rejection and can be retried.
// Test: tests/capstone-lazy-load.test.mjs.
function loadCapstoneFactory() {
  if (typeof globalThis.MCapstone === 'function') return globalThis.MCapstone;
  // Keep the literal path: the userscript builds inline this call in place.
  importScripts('../capstone.js');
  return MCapstone;
}

function initCapstone() {
  if (cs) return Promise.resolve(cs);
  if (csPromise) return csPromise;
  csPromise = (async () => {
    let M;
    try {
      // The protected userscript hands the WASM bytes over in memory.
      const wasmBinary = globalThis.__HEX_CAPSTONE_WASM__;
      M = await loadCapstoneFactory()({
        ...(wasmBinary ? { wasmBinary } : {}),
        locateFile: (p) => new URL('../' + p, self.location.href).href,
        print: () => {}, printErr: () => {},
      });
    } catch (err) {
      csError = 'Could not start the disassembler engine (capstone.js or capstone.wasm failed to load). ' +
                'Make sure capstone.js and capstone.wasm are both deployed next to index.html. ' + errText(err);
      throw new Error(csError);
    }
    const hp = M._malloc(4);
    if (!hp) {
      csError = 'Capstone handle allocation failed.';
      throw new Error(csError);
    }
    // REG-DECODE-DIAGNOSTIC (tests/capstone-lazy-load.test.mjs): a
    // throwing cs_option must close the handle before the next retry.
    let opened = false;
    try {
      const rc = M.ccall('cs_open', 'number', ['number', 'number', 'pointer'],
                         [M.ARCH_ARM64, M.MODE_ARM | M.MODE_LITTLE_ENDIAN, hp]);
      if (rc !== 0) throw new Error('Capstone could not open an ARM64 handle (error ' + rc + ').');
      opened = true;
      const handle = M.getValue(hp, 'i32');
      // SKIPDATA keeps a 1:1 row↔address mapping for undecodable words.
      const option = M.ccall('cs_option', 'number', ['number', 'number', 'number'], [handle, M.OPT_SKIPDATA, M.OPT_ON]);
      if (option !== 0) throw new Error('Capstone cannot enable skipdata (error ' + option + ').');
      const out = M._malloc(4);
      if (!out) {
        throw new Error('Capstone output pointer allocation failed.');
      }
      cs = { M, handle, hp, buf: 0, bufSize: 0, out };
    } catch (error) {
      if (opened) {
        try { M.ccall('cs_close', 'number', ['pointer'], [hp]); }
        catch (failure) { console.warn('[legacy] Capstone close failed', failure); }
      }
      M._free(hp);
      throw error;
    }
    return cs;
  })();
  csPromise.catch(() => { csPromise = null; csError = null; });
  return csPromise;
}

async function probeCapstone() {
  await initCapstone();
  return { ok: true };
}

/**
 * Disassemble `u8` at `addr` (BigInt). Returns two parallel arrays — one entry
 * per 4-byte row, no per-instruction objects.
 */
function disasm(u8, addr) {
  const { M, handle } = cs;
  const rows = Math.ceil(u8.length / INSN_SIZE);
  const mn = new Array(rows).fill('');
  const ops = new Array(rows).fill('');

  const whole = Math.floor(u8.length / INSN_SIZE) * INSN_SIZE;
  if (whole > 0) {
    if (cs.bufSize < whole) {
      if (cs.buf) {
        M._free(cs.buf);
        cs.buf = 0;
        cs.bufSize = 0;
      }
      const nextBuf = M._malloc(whole);
      if (!nextBuf) throw new Error('Capstone buffer allocation failed.');
      cs.buf = nextBuf;
      cs.bufSize = whole;
    }
    M.writeArrayToMemory(u8.subarray(0, whole), cs.buf);

    let done = 0;
    let guard = 0;
    while (done < whole && guard++ < 64) {
      const count = M.ccall(
        'cs_disasm', 'number',
        ['number', 'number', 'number', 'number', 'number', 'number'],
        [handle, cs.buf + done, whole - done, addr + BigInt(done), 0, cs.out]);
      // REG-LEGACY-ZERO-COUNT (tests/audit-9993-legacy-worker.test.mjs):
      // cs_disasm returning zero for four bytes at 0x1234 must report
      // that address instead of publishing a successful .byte row.
      if (!count) throw new Error('Capstone could not decode arm64 at 0x' + (addr + BigInt(done)).toString(16));
      const base = M.getValue(cs.out, 'i32');
      let consumed = 0;
      try {
        for (let i = 0; i < count; i++) {
          const p = base + i * CS_INSN_STRUCT;
          const size = M.getValue(p + OFF_SIZE, 'i16');
          // REG-LEGACY-ROW-SIZE (tests/audit-9993-legacy-worker.test.mjs):
          // an 8-byte nop for 4 supplied bytes must fail before publication.
          // Check each fixed-width row inside the cs_free finally scope.
          if (size !== INSN_SIZE || size > whole - done - consumed) {
            throw new Error('Capstone returned an invalid ARM64 instruction size.');
          }
          const row = (done + consumed) / INSN_SIZE;
          if (Number.isInteger(row) && row < rows) {
            mn[row] = M.UTF8ToString(p + OFF_MNEMONIC);
            ops[row] = M.UTF8ToString(p + OFF_OP_STR);
          }
          consumed += size;
        }
      } finally {
        M.ccall('cs_free', 'void', ['number', 'number'], [base, count]);
      }
      if (consumed <= 0) throw new Error('Capstone returned invalid ARM64 instruction sizes');
      done += consumed;
      // Realign: ARM64 instructions are always 4-byte aligned.
      if (done % INSN_SIZE) done += INSN_SIZE - (done % INSN_SIZE);
    }
  }

  // Tail bytes cannot form a full ARM64 instruction. Keep them visible.
  for (let r = 0; r < rows; r++) {
    if (mn[r] === '') {
      const o = r * INSN_SIZE;
      const n = Math.min(INSN_SIZE, u8.length - o);
      let s = '';
      for (let i = 0; i < n; i++) s += (i ? ', ' : '') + '0x' + u8[o + i].toString(16).padStart(2, '0');
      mn[r] = '.byte';
      ops[r] = s;
    }
  }
  return { mn, ops };
}

/* ── File access ────────────────────────────────────────────── */

function num(v) { return typeof v === 'bigint' ? Number(v) : v; }

async function readRange(offset, length) {
  const start = num(offset);
  if (!Number.isFinite(start) || start < 0) throw new RangeError('Invalid negative read offset.');
  if (!Number.isFinite(length) || length <= 0) return new Uint8Array(0);
  const out = new Uint8Array(length);
  let written = 0;
  let bi = Math.floor(start / BLOCK_BYTES);
  while (written < length) {
    const block = await getBlock(bi);
    const blockStart = bi * BLOCK_BYTES;
    const from = Math.max(0, start + written - blockStart);
    if (from >= block.length) break;                       // past EOF
    const take = Math.min(block.length - from, length - written);
    out.set(block.subarray(from, from + take), written);
    written += take;
    bi++;
  }
  return written === length ? out : out.subarray(0, written);
}

const fileReadRange = readRange;
async function readFieldWindow(offset, length) {
  if (readRange !== fileReadRange) return readRange(offset, length);
  // REG-FIELD-STREAM (tests/scan-parallel-equivalence.test.mjs): two
  // concurrent verifications must share a pending 1 MiB read just like
  // getBlock, without retaining its bytes or sharing across file opens.
  const key = `field:${offset}:${length}`;
  const pending = blockInflight.get(key);
  if (pending && pending.epoch === currentEpoch && pending.file === file) return pending.promise;
  const entry = { epoch: currentEpoch, file, promise: readScanBlock(offset, length) };
  blockInflight.set(key, entry);
  try { return await entry.promise; }
  finally { if (blockInflight.get(key) === entry) blockInflight.delete(key); }
}

async function getBlock(bi) {
  if (!Number.isSafeInteger(bi) || bi < 0) throw new RangeError('Invalid negative block index.');
  const hit = blocks.get(bi);
  if (hit) { blocks.delete(bi); blocks.set(bi, hit); return hit; }
  const epoch = currentEpoch;
  const sourceFile = file;
  const pending = blockInflight.get(bi);
  if (pending && pending.epoch === epoch && pending.file === sourceFile) return pending.promise;
  const start = bi * BLOCK_BYTES;
  if (start >= num(fileSize)) return new Uint8Array(0);
  const end = Math.min(start + BLOCK_BYTES, num(fileSize));
  const entry = { epoch, file: sourceFile, promise: null };
  entry.promise = (async () => {
    const buf = await sourceFile.slice(start, end).arrayBuffer();
    const u8 = new Uint8Array(buf);
    if (currentEpoch === epoch && file === sourceFile) {
      blocks.set(bi, u8);
      while (blocks.size > BLOCK_CACHE) blocks.delete(blocks.keys().next().value);
    }
    return u8;
  })();
  blockInflight.set(bi, entry);
  try { return await entry.promise; }
  finally { if (blockInflight.get(bi) === entry) blockInflight.delete(bi); }
}

/* ── open ───────────────────────────────────────────────────── */

function restoreOpen(previous) {
  file = previous.file;
  fileSize = previous.fileSize;
  regions = previous.regions;
  slices = previous.slices;
  blocks.clear();
  blockInflight.clear();
  __metaReadCacheByReq.clear();
  for (const [key, value] of previous.blocks) blocks.set(key, value);
}

async function openFile(f, request = null) {
  if (!f || !Number.isSafeInteger(f.size) || f.size < 0) throw new Error('Invalid file size.');
  if (f.size === 0) throw new Error('This file is empty (0 bytes).');
  const previous = { file, fileSize, regions, slices, blocks: new Map(blocks) };
  try {
    file = f;
  fileSize = BigInt(f.size);
  blocks.clear();
  blockInflight.clear();
  __metaReadCacheByReq.clear();
  regions = new Map();
  slices = [];

  const head = await readRange(0, Math.min(4096, f.size));
  const det = MachO.detect(head.buffer.slice(head.byteOffset, head.byteOffset + head.byteLength));

  const out = {
    name: f.name || 'binary',
    size: fileSize,
    format: 'Raw binary',
    slices: [],
    warnings: [],
    truncated: false,
  };
  const pushWarning = (msg) => {
    if (msg && !out.warnings.includes(msg)) out.warnings.push(msg);
  };

  if (det.kind === 'fat') {
    const fatHead = await readRange(0, Math.min(8 + 32 * 32, f.size));
    const fatBuf = fatHead.buffer.slice(fatHead.byteOffset, fatHead.byteOffset + fatHead.byteLength);
    const fatDetail = typeof MachO.parseFatDetailed === 'function'
      ? MachO.parseFatDetailed(fatBuf, fileSize)
      : { arches: MachO.parseFat(fatBuf, fileSize), truncated: false, warnings: [] };
    if (fatDetail.truncated) {
      out.truncated = true;
      for (const w of fatDetail.warnings || []) pushWarning(w);
    }
    if (fatDetail.arches) {
      out.format = 'Mach-O universal (fat)';
      for (const a of fatDetail.arches) {
        try {
          out.slices.push(await readSlice(a.offset, a.size, a.name));
        } catch (err) {
          const msg = errText(err);
          out.truncated = true;
          pushWarning('Slice ' + a.name + ' could not be parsed: ' + msg);
          out.slices.push({ name: a.name, error: msg, truncated: true, offset: a.offset, size: a.size, regions: [] });
        }
      }
    } else if (!fatDetail.truncated) {
      pushWarning('File begins with 0xCAFEBABE but is not a Mach-O universal binary.');
    }
  } else if (det.kind === 'macho') {
    out.format = det.is64 ? 'Mach-O 64-bit' : 'Mach-O 32-bit';
    try {
      out.slices.push(await readSlice(0n, fileSize, null));
    } catch (err) {
      // A damaged header should not cost the user the whole file: fall back to
      // the raw view and say why.
      out.format += ' (damaged header)';
      out.truncated = true;
      pushWarning('The Mach-O header could not be parsed (' + errText(err) +
                  ') — showing the file as raw bytes.');
    }
  }

  for (const s of out.slices) {
    if (s.error || s.truncated || s.info?.truncated) out.truncated = true;
    if (Array.isArray(s.info?.diagnostics)) {
      for (const d of s.info.diagnostics) pushWarning(d);
    }
  }

  // A raw view of the whole file is always available as a fallback region.
  const raw = {
    id: 'raw',
    kind: 'file',
    name: 'Whole file (raw)',
    fileOffset: 0n,
    vmAddr: 0n,
    size: fileSize,
    declaredSize: fileSize,
    exec: det.kind === 'unknown',
    zerofill: false,
    truncated: false,
  };
  out.raw = raw;
  registerRegions([raw]);
  for (const s of out.slices) registerRegions(s.regions);
  slices = out.slices;

    // REG-LATE-OPEN-CANCEL (tests/capstone-lazy-load.test.mjs): if 3
    // arrived before 2 finished reading, 2 cannot stage a new snapshot.
    // Standalone opens still commit in queue order (audit-9993-legacy-worker).
    const superseded = request?.transactional && (request.epoch !== currentEpoch || request.id !== latestOpen?.id);
    if (superseded || (request?.id != null && cancelledRequests.has(requestKey(request.epoch, request.id)))) {
      throw new Error('Analysis request cancelled.');
    }
    if (request?.transactional) stagedOpen = { id: request.id, epoch: request.epoch, previous, previousEpoch:committedEpoch, confirmed:false };
    return out;
  } catch (error) {
    restoreOpen(previous);
    throw error;
  }
}

async function readObjectRelocationsForSlice(info, offset, size) {
  const relocations = [];
  if (!info || info.filetype !== 1 || typeof MachO.parseSectionRelocations !== 'function') return relocations;
  const allSections = [];
  for (const seg of info.segments || []) {
    for (const sec of seg.sections || []) allSections.push(sec);
  }
  const hasAnyReloc = allSections.some((sec) => sec && sec.nreloc > 0);
  info.objectRelocationsComplete = true;
  if (!hasAnyReloc) return relocations;

  let rawSymbolNames = [];
  let trustedLocalSymbols = null;
  if (info.symtab && info.symtab.nsyms > 0 && info.symtab.valid !== false) {
    const entrySize = info.is64 ? 16 : 12;
    const nsyms = Math.min(info.symtab.nsyms, SYMBOL_MAX);
    const symBytes = BigInt(nsyms) * BigInt(entrySize);
    const strLen = Math.min(info.symtab.strsize || 0, STRTAB_MAX);
    const symOff = BigInt(info.symtab.symoff);
    const strOff = BigInt(info.symtab.stroff);
    if (symOff + symBytes <= size && strOff + BigInt(strLen) <= size) {
      try {
        const [symBuf, strBuf] = await Promise.all([
          readRange(offset + symOff, nsyms * entrySize),
          readRange(offset + strOff, strLen),
        ]);
        if (symBuf.length >= entrySize && strBuf.length > 0) {
          const parsed = MachO.parseSymbols(symBuf, strBuf, info.is64);
          if (parsed && Array.isArray(parsed.names)) {
            rawSymbolNames = parsed.names;
            if (!parsed.capped && nsyms === info.symtab.nsyms && strLen === info.symtab.strsize
                && symBuf.length === nsyms * entrySize && strBuf.length === strLen) trustedLocalSymbols = parsed;
          }
        }
      } catch { /* best-effort symbol resolution for relocations */ }
    }
  }

  const MAX_RELOCS = 200_000;
  for (let sectionIndex = 0; sectionIndex < allSections.length; sectionIndex++) {
    const sec = allSections[sectionIndex];
    if (!sec || !sec.nreloc || sec.nreloc <= 0) continue;
    const relOff = BigInt(sec.reloff || 0);
    if (relOff >= size) {
      info.objectRelocationsComplete = false;
      info.truncated = true;
      info.diagnostics.push((sec.name || 'section') + ': relocation table outside slice');
      continue;
    }
    const availableEntries = Number((size - relOff) / 8n);
    const declared = sec.nreloc >>> 0;
    if (declared > availableEntries) {
      info.truncated = true;
      info.diagnostics.push((sec.name || 'section') + ': relocation table is truncated');
    }
    const count = Math.min(declared, availableEntries, MAX_RELOCS);
    if (count !== declared) info.objectRelocationsComplete = false;
    if (count <= 0) continue;
    try {
      const relocBuf = await readRange(offset + relOff, count * 8);
      const parsed = MachO.parseSectionRelocations(relocBuf, sec, rawSymbolNames, allSections, info.is64, info);
      if (relocBuf.length !== count * 8 || parsed.truncated || parsed.length !== count) info.objectRelocationsComplete = false;
      for (const r of parsed) {
        const i = r.symbolIndex;
        // REG-MACHO-OBJECT-LOCAL-BL: Clang references a static function via
        // an external-form relocation (nlist index), not an external symbol.
        // Only a plain N_SECT local in this exact section is address evidence.
        // Refuse global/private externals, aliases and undefined entries.
        if (info.is64 && info.isArm64 && r.type === 2 && r.pcrel && r.length === 2 && r.extern && r.symbol
            && trustedLocalSymbols?.types[i] === 0x0e && trustedLocalSymbols.sects[i] === sectionIndex + 1) {
          const target = trustedLocalSymbols.values[i];
          const secEnd = sec.addr + sec.size;
          if (target >= sec.addr && target + 4n <= secEnd) r.localTarget = target;
        }
        // REG-OBJECT-DISPLAY (#10101): nlist identity matters. A common
        // symbol or a coalescible definition is not an undefined import.
        if (info.is64 && info.isArm64 && r.extern && r.length === 2 && r.symbol && trustedLocalSymbols) {
          const { types, sects, values } = trustedLocalSymbols;
          if (r.type === 2 && types[i] === 1 && sects[i] === 0 && values[i] === 0n)
            r.undefinedImport = true;
          const owner = allSections[sects[i] - 1];
          if ((r.type === 3 || r.type === 4) && types[i] === 0x0e && owner?.validMapping &&
              owner.segment === '__TEXT' && owner.name === '__cstring' && owner.cstrings &&
              !owner.zerofill && !owner.exec && !owner.nreloc &&
              values[i] >= owner.addr && values[i] < owner.addr + owner.size)
            r.stringTarget = values[i];
        }
        relocations.push(r);
      }
    } catch { info.objectRelocationsComplete = false; }
  }
  return relocations;
}

async function readSlice(offset, size, label) {
  const head32 = await readRange(offset, 32);
  if (head32.length < 32) throw new Error('Slice is truncated.');
  const dv = new DataView(head32.buffer, head32.byteOffset, 32);
  const sizeofcmds = dv.getUint32(20, true);
  const total = Math.min(32 + sizeofcmds, HEADER_MAX, num(size));
  const hdr = await readRange(offset, total);
  const info = MachO.parseSlice(hdr.buffer.slice(hdr.byteOffset, hdr.byteOffset + hdr.byteLength), offset, size);
  if (info.filetype === 1) {
    info.relocations = await readObjectRelocationsForSlice(info, offset, size);
  }
  const regs = MachO.regionsFrom(info, offset, size, fileSize);
  // Region ids must be unique across slices.
  const prefix = 's' + offset.toString(16) + '_';
  for (const r of regs) r.id = prefix + r.id;
  return {
    name: label || (info.cpu + (info.cpuSub && info.cpuSub !== 'all' ? ' (' + info.cpuSub + ')' : '')),
    offset, size, info, regions: regs,
  };
}

function registerRegions(list) {
  for (const r of list) regions.set(r.id, r);
}

function setRegions(list) {
  registerRegions(list);
  return { ok: true };
}

/* ── chunk ──────────────────────────────────────────────────── */

async function getChunk({ regionId, chunk, wantAsm }) {
  const region = regions.get(regionId);
  if (!region) throw new Error('Unknown region.');
  const chunkIndex = typeof chunk === 'bigint'
    ? chunk
    : (typeof chunk === 'number' && Number.isSafeInteger(chunk) ? BigInt(chunk) : null);
  if (chunkIndex === null || chunkIndex < 0n) throw new RangeError('Invalid chunk index.');
  const start = region.fileOffset + chunkIndex * BigInt(CHUNK_BYTES);
  const remaining = region.size - chunkIndex * BigInt(CHUNK_BYTES);
  if (remaining <= 0n) return { regionId, chunk, bytes: new Uint8Array(0), mn: '', ops: '', rows: 0 };
  const len = Number(remaining < BigInt(CHUNK_BYTES) ? remaining : BigInt(CHUNK_BYTES));
  const bytes = await readRange(start, len);

  let mn = '', ops = '';
  if (wantAsm && bytes.length) {
    await initCapstone();
    const addr = region.vmAddr + chunkIndex * BigInt(CHUNK_BYTES);
    const d = disasm(bytes, addr);
    mn = d.mn.join('\n'); ops = d.ops.join('\n');
  }
  const copy = new Uint8Array(bytes);   // detach a private copy; blocks stay cached
  return {
    regionId, chunk, bytes: copy, mn, ops,
    rows: Math.ceil(bytes.length / INSN_SIZE),
    __transfer: [copy.buffer],
  };
}

/* ── シンボルと関数の一覧 ───────────────────────────────────── */

function sliceRangeGate(slice) {
  const base = BigInt(slice.offset ?? 0n);
  // Production slices always carry the selected-slice size (readSlice() sets
  // it from the fat arch entry or the whole file). Synthetic analyzeSlice
  // callers that inject only `info` keep the legacy whole-file view.
  const sliceSpanValue = slice.size ?? slice.info?.sliceSize ?? null;
  const sliceSpan = sliceSpanValue == null ? null : BigInt(sliceSpanValue);
  /**
   * Slice-relative reader gate. Load-command file ranges name bytes inside the
   * *selected* embedded Mach-O image, so a range that is not wholly inside
   * `[0, slice.size)` must never be read from the outer container. Otherwise a
   * fat slice can point its linkedit commands past its own end and import
   * another slice's bytes as its own exact evidence (#8835). The subtraction
   * form rejects `offset + length` integer wrap.
   */
  return (offset, length) => {
    const rel = BigInt(offset);
    const len = BigInt(length);
    if (sliceSpan != null && (rel < 0n || len < 0n || rel > sliceSpan || len > sliceSpan - rel)) return null;
    return base + rel;
  };
}

// REG-NUMERIC-MACHO-DICE (tests/wasm-function-discovery.test.mjs):
// numeric searches may start before analyzeSlice. Both consume the same
// bounded data-in-code table from the selected slice, never the next image.
const sliceDataInCode = new WeakMap();
async function readSliceDataInCode(slice) {
  if (sliceDataInCode.has(slice)) return sliceDataInCode.get(slice);
  const info = slice.info;
  const sliceRelativeRange = sliceRangeGate(slice);
  let capped = false;
  // #8838: decode LC_DATA_IN_CODE so a declared data range inside __text can
  // never be promoted to exact function-start authority. A missing or unread
  // table is a legitimate no-op; a table that overflows the read clamp or
  // contains an out-of-slice entry means we can no longer prove the exclusion
  // set is complete, so function starts must not be blessed as complete.
  let dataInCodeRanges = [];
  let dataInCodeIncomplete = false;
  if (info.dataInCode && info.dataInCode.datasize > 0) {
    const declared = info.dataInCode.datasize;
    const diceClamped = declared > DATA_IN_CODE_MAX;
    const diceStart = sliceRelativeRange(info.dataInCode.dataoff, declared);
    if (diceStart == null) {
      // The declared exclusion table is not this slice's: we can no longer
      // prove which ranges inside __text are data, so function starts must not
      // be blessed as complete (#8835).
      capped = true;
      dataInCodeIncomplete = true;
    } else {
      const diceBuf = await readRange(diceStart, Math.min(declared, DATA_IN_CODE_MAX));
      try {
        const entries = MachO.parseDataInCode(diceBuf, info);
        dataInCodeRanges = entries;
        if (entries.truncated) dataInCodeIncomplete = true;
      } catch { dataInCodeIncomplete = true; }
    }
    if (diceClamped) dataInCodeIncomplete = true;
  }
  const result = { dataInCodeRanges, dataInCodeIncomplete, capped };
  if (dataInCodeRanges.length) sliceDataInCode.set(slice, result);
  return result;
}

/**
 * スライス 1 つぶんの「名前」を集める。
 *  - LC_SYMTAB    … 定義されている関数・変数の名前
 *  - 間接シンボル … __stubs / __got が指す外部関数の名前
 *  - LC_FUNCTION_STARTS … 関数の切れ目（名前がなくても分かる）
 *
 * 結果は転送可能な型付き配列で返す。数十万件あっても main 側でコピーが起きない。
 */
async function analyzeSlice({ sliceIndex, id: requestId, epoch }) {
  const slice = slices[sliceIndex];
  if (!slice || !slice.info) {
    return {
      addrs: new BigUint64Array(0), kinds: new Uint8Array(0), names: [], nameProvenance: [],
      funcs: new BigUint64Array(0), symbolCount: 0, funcCount: 0, capped: false, symbolsComplete: false,
      allSeedsExact: false, discoveryComplete: false, functionStartsExact: false,
      functionDiscovery: { complete:false, capped:false, reasons:['no-authoritative-function-starts'] },
      __transfer: [],
    };
  }
  const info = slice.info;
  const sliceRelativeRange = sliceRangeGate(slice);
  let capped = false;
  if (info.loadCommandStringsCapped || info.symtab?.valid === false) capped = true;
  let sym = null;

  if (info.symtab && info.symtab.nsyms > 0) {
    const entry = info.is64 ? 16 : 12;
    let nsyms = info.symtab.nsyms;
    if (nsyms > SYMBOL_MAX) { nsyms = SYMBOL_MAX; capped = true; }
    /* A string table beyond STRTAB_MAX is truncated below: symbols past the
     * clamp parse as '' and vanish from definedSymbols(). That budget cut is
     * an incompleteness the result must report, not hide (#5372). */
    if (info.symtab.strsize > STRTAB_MAX) capped = true;
    const strLen = Math.min(info.symtab.strsize, STRTAB_MAX);
    // Both tables are slice-relative: entries and the string bytes they name
    // must live inside the selected slice (#8835).
    const symStart = sliceRelativeRange(info.symtab.symoff, BigInt(nsyms) * BigInt(entry));
    const strStart = sliceRelativeRange(info.symtab.stroff, strLen);
    if (symStart == null || strStart == null) {
      capped = true;
    } else {
      const symBuf = await readRange(symStart, nsyms * entry);
      const strBuf = await readRange(strStart, strLen);
      if (symBuf.length < nsyms * entry || strBuf.length < strLen || !strBuf.length) capped = true;
      if (symBuf.length >= entry && strBuf.length) {
        try { sym = MachO.parseSymbols(symBuf, strBuf, info.is64); } catch { capped = true; }
        if (sym?.capped) capped = true;
      }
    }
  }

  const entries = [];
  if (sym) {
    for (const d of MachO.definedSymbols(sym, { allowZero: info.filetype === 1 })) entries.push({ addr: d.addr, name: d.name, kind: 0, ext: d.ext });
    if (info.dysymtab && info.dysymtab.nindirectsyms > 0) {
      const n = Math.min(info.dysymtab.nindirectsyms, SYMBOL_MAX);
      const indStart = sliceRelativeRange(info.dysymtab.indirectsymoff, n * 4);
      if (indStart == null) {
        // The indirect-symbol table is not this slice's; never import foreign
        // stub/GOT identities (#8835).
        capped = true;
      } else {
        const ind = await readRange(indStart, n * 4);
        if (ind.length >= 4) {
          try {
            const stubList = MachO.stubSymbols(info, ind, sym);
            for (const s of stubList) {
              entries.push({ addr: s.addr, name: s.name, kind: s.stub ? 1 : 2 });
            }
            // Indirect-symbol expansion hit its aggregate budget: symbol discovery
            // is capped and must not be reported as complete (#8800).
            if (stubList.truncated) capped = true;
          } catch { /* 壊れていても他は返す */ }
        }
      }
    }
  }

  /*
   * Xcode 14 以降のアプリでは、メソッド呼び出しが専用の中継地点にまとめられている。
   * そこは間接シンボル表に載らないので、上の処理だけでは名前が 1 つも付かない。
   * バイナリを読んで自分で名前を作る（詳しくは objcStubNames）。
   */
  slice.objcStubStarts = [];
  slice.objcStubStartsTruncated = true;
  try {
    const stubRecovered = await objcStubNames(slice, entries, requestId);
    slice.objcStubStartsTruncated = stubRecovered.truncated === true;
    for (const s of stubRecovered) {
      entries.push({ addr: s.addr, name: s.name, kind: 1 });
    }
    if (stubRecovered?.truncated) {
      capped = true;
    }
  } catch { /* 読めなければ名前を足さないだけ */ }

  const hasSwiftSections = (slice.regions || []).some((r) => typeof r?.section === 'string' && /^(?:__)?swift5_/.test(r.section));
  if (hasSwiftSections) {
    try {
      const knownSymbols = new Set();
      for (const e of entries) {
        if (e?.addr != null && typeof e.name === 'string' && !/^(?:ltmp|Ltmp|L_)\d*$/.test(e.name)) {
          knownSymbols.add(BigInt(e.addr));
        }
      }
      const swiftRecovered = await swiftMetadataSymbolNames(slice, info, requestId, epoch, knownSymbols);
      for (const s of swiftRecovered) {
        entries.push({
          addr: s.addr,
          name: s.name,
          kind: 0,
          ext: false,
          provenance: { source: 'swift-metadata', confidence: 0.9, confirmed: true },
        });
      }
    } catch { /* 読めなければ名前を足さないだけ */ }
  }

  // 同じアドレスに複数の名前が付くことがある。外部シンボル・実名を ltmp* 一時ラベルや metadata 推定名より優先。
  const isTempLabel = (name) => typeof name === 'string' && /^(?:ltmp|Ltmp|L_)\d*$/.test(name);
  entries.sort((a, b) => {
    if (a.addr !== b.addr) return a.addr < b.addr ? -1 : 1;
    if (a.kind !== b.kind) return a.kind - b.kind;
    const at = isTempLabel(a.name) ? 1 : 0;
    const bt = isTempLabel(b.name) ? 1 : 0;
    if (at !== bt) return at - bt;
    const ae = a.ext ? 0 : 1;
    const be = b.ext ? 0 : 1;
    if (ae !== be) return ae - be;
    const asw = a.provenance?.source === 'swift-metadata' ? 1 : 0;
    const bsw = b.provenance?.source === 'swift-metadata' ? 1 : 0;
    return asw - bsw;
  });
  const addrs = new BigUint64Array(entries.length);
  const kinds = new Uint8Array(entries.length);
  const flags = new Uint8Array(entries.length);     // 1 = 外へ公開されている名前
  const names = new Array(entries.length);
  const nameProvenance = new Array(entries.length);
  let n = 0;
  for (const e of entries) {
    if (n > 0 && addrs[n - 1] === e.addr) continue;
    addrs[n] = e.addr; kinds[n] = e.kind; names[n] = e.name;
    flags[n] = e.ext ? 1 : 0;
    nameProvenance[n] = e.provenance || null;
    n++;
  }

  // REG-RESULT-SYMTAB (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
  // Preserve symbol coverage before data-in-code and function starts can
  // raise the aggregate cap independently of a valid empty LC_SYMTAB.
  const symbolsCapped = capped;
  let funcs = new BigUint64Array(0);
  let functionStartsExact = false;
  let functionStartsPartialReason = null;
  let functionStartsCapped = false;
  // Exact decoded starts (plus the Mach-O entry seed) are also the hard
  // control-flow roots for ADR/ADRP provenance in the worker scans.
  slice.functionStarts = [];
  slice.functionStartsExact = false;

  const dice = await readSliceDataInCode(slice);
  const { dataInCodeRanges, dataInCodeIncomplete } = dice;
  if (dice.capped) capped = true;

  if (info.functionStarts && info.functionStarts.datasize > 0 && info.textVM != null) {
    const declared = info.functionStarts.datasize;
    const clampLimit = 8 * 1024 * 1024;
    const clamped = declared > clampLimit;
    const startsStart = sliceRelativeRange(info.functionStarts.dataoff, declared);
    if (startsStart == null) {
      // #8835: the slice-relative payload is outside the selected slice. Its
      // bytes belong to another image (or container padding), so nothing read
      // from there may become exact function-boundary authority for this slice.
      capped = true;
      functionStartsCapped = true;
      functionStartsPartialReason = 'slice-out-of-range';
    } else {
      const buf = await readRange(startsStart, Math.min(declared, clampLimit));
      if (clamped) {
        // #8822: a clamped prefix is not a complete ULEB stream. Even if the
        // prefix's last byte happens to be a valid terminator, the suffix was
        // never read, so the whole stream is not evidence. Never bless a prefix.
        capped = true;
        functionStartsCapped = true;
        functionStartsPartialReason = 'clamp-truncated';
      }
      try {
        const list = MachO.parseFunctionStarts(buf, info.textVM,
          { regions: slice.regions || [], architecture: info.architecture || 'arm64',
            dataInCode: dataInCodeRanges, shouldCancel: () => cancelled(requestId, epoch) });
        // REG-MACHO-DISCOVERY-BOUNDARIES (tests/wasm-function-discovery.test.mjs):
        // a zero-only stream plus LC_MAIN is a seed, never a complete list.
        const hasDeclaredStarts = list.length > 0;
        // Positive ULEB deltas make `list` strictly increasing. Insert the entry
        // seed in place instead of copy + linear membership scan + full re-sort.
        if (info.entry != null) {
          let lo = 0, hi = list.length;
          while (lo < hi) { const mid = (lo + hi) >>> 1; if (list[mid] < info.entry) lo = mid + 1; else hi = mid; }
          if (list[lo] !== info.entry) list.splice(lo, 0, info.entry);
        }
        slice.functionStarts = list;
        funcs = new BigUint64Array(list.length);
        for (let i = 0; i < list.length; i++) funcs[i] = list[i];
        functionStartsExact = !clamped && !dataInCodeIncomplete
          && hasDeclaredStarts && list.complete === true;
        if (list.truncated) { functionStartsCapped = true; capped = true; }
        if (!functionStartsExact && list.partialReason) functionStartsPartialReason = list.partialReason;
        else if (!functionStartsExact && dataInCodeIncomplete && !functionStartsPartialReason)
          functionStartsPartialReason = 'data-in-code-incomplete';
      } catch { slice.functionStarts = []; funcs = new BigUint64Array(0); if (!functionStartsPartialReason) functionStartsPartialReason = 'parse-threw'; }
    }
  }

  if (!info.functionStarts || !info.functionStarts.datasize) {
    const fallbackSeeds = [];
    const seenSeed = new Set();
    const align = BigInt(info.instructionAlignment || (info.isArm64 ? 4 : 1));
    const execRegions = (slice.regions || []).filter((rg) => rg && rg.exec && rg.size > 0n);
    const inExec = (addr) => execRegions.some((rg) => addr >= rg.vmAddr && addr < rg.vmAddr + rg.size);
    const inDataInCode = (addr) => dataInCodeRanges.some((d) => addr >= d[0] && addr < d[1]);
    if (info.entry != null && (!execRegions.length || inExec(info.entry))) {
      fallbackSeeds.push(info.entry);
      seenSeed.add(info.entry.toString());
    }
    for (let i = 0; i < n; i++) {
      if (kinds[i] !== 0) continue;
      const addr = addrs[i];
      const name = names[i];
      if (!name || name === '__mh_execute_header' || isTempLabel(name)) continue;
      if (align > 1n && (addr % align) !== 0n) continue;
      if (!inExec(addr) || inDataInCode(addr)) continue;
      const key = addr.toString();
      if (seenSeed.has(key)) continue;
      seenSeed.add(key);
      fallbackSeeds.push(addr);
    }
    if (fallbackSeeds.length > 0) {
      fallbackSeeds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      slice.functionStarts = fallbackSeeds;
      funcs = new BigUint64Array(fallbackSeeds);
      functionStartsExact = false;
    }
  }

  slice.functionStartsExact = functionStartsExact;
  /* Known noreturn imports make the instruction after a call a strong boundary
     signal. Cache their stub addresses on the slice so guessFunctions can use
     them without rebuilding symbol tables during the code scan. */
  const NORETURN_NAME = /(?:^|_)(?:stack_chk_fail|objc_exception_throw|abort|assert_rtn|cxa_throw|terminate|swift_.*(?:fatal|trap)|fatalError)(?:$|@)/i;
  slice.noreturnTargets = new Set();
  for (const e of entries) {
    if (e && e.addr != null && NORETURN_NAME.test(e.name || '')) slice.noreturnTargets.add(e.addr);
  }

  const outAddrs = addrs.slice(0, n);
  const outKinds = kinds.slice(0, n);
  const outFlags = flags.slice(0, n);
  return {
    addrs: outAddrs,
    kinds: outKinds,
    flags: outFlags,
    names: names.slice(0, n).map((name) => String(name ?? '')),
    nameProvenance: nameProvenance.slice(0, n),
    funcs,
    symbolCount: n,
    symbolsCapped,
    funcCount: funcs.length,
    allSeedsExact: funcs.length > 0,
    discoveryComplete: functionStartsExact,
    functionStartsExact,
    functionDiscovery: { complete:functionStartsExact, capped:functionStartsPartialReason==='clamp-truncated'||functionStartsCapped,
      reasons:functionStartsExact ? [] : (functionStartsPartialReason
        ? ['no-complete-lc-function-starts', 'function-starts:' + functionStartsPartialReason]
        : ['no-complete-lc-function-starts']) },
    capped,
    __transfer: [outAddrs.buffer, outKinds.buffer, outFlags.buffer, funcs.buffer],
  };
}

/* ── メソッド呼び出しの中継地点（__objc_stubs）に名前を付ける ──
 *
 * Xcode 14 より前は、メソッド呼び出しがこう書かれていた:
 *
 *     adrp x1, selref@PAGE      ← メソッド名の在り処
 *     ldr  x1, [x1, ...]
 *     bl   _objc_msgSend
 *
 * 呼び出す側にメソッド名が書いてあるので、その場で「何を呼ぶか」が読めた。
 * ところが今のコンパイラは、同じ並びを **セレクタごとの中継地点** にまとめる:
 *
 *     bl 0x10116d440            ← 呼び出し側にはもう何も書いていない
 *
 *     0x10116d440: adrp x1, selref@PAGE / ldr x1, [x1,…] / adrp x16, _objc_msgSend@GOT
 *                  ldr x16, [x16,…] / br x16
 *
 * この中継地点は間接シンボル表にも LC_SYMTAB にも載らない。つまり何もしないと、
 * アプリの中の Objective-C 呼び出しが **一件残らず「行き先不明」になる**。
 * 実測では 16414 か所。要約も役割推定も、ここが空白のままでは当たらない。
 *
 * そこで中継地点そのものを読んで、selref → メソッド名を復元し、
 *
 *     _objc_msgSend$initWithFrame:
 *
 * という名前を付ける（Xcode が生成する名前と同じ綴りにしてある）。
 * 読めなかった中継地点には、何も付けない。
 */

const MAX_OBJC_STUBS = 80_000;
const OBJC_STUB_MAX_BYTES = 8 * 1024 * 1024;

async function objcStubNames(slice, known, requestId = null) {
  return globalThis.HexObjCStubRecovery.recover({
    slice, known, readRange, cancelled, requestId, fileSize, Words, starts:slice.objcStubStarts,
    budget:WORKER_BUDGET.createSupplementalBudget(), sanitizePointer:sanitizeStubPointer,
    maxSelector:MAX_SELECTOR, maxStubs:MAX_OBJC_STUBS, maxSectionBytes:OBJC_STUB_MAX_BYTES,
  });
}

const MAX_SELECTOR = 512;

/**
 * chained fixups で書かれたポインタをほどく。objc.js の sanitizePointer と同じ考え方
 * （あちらは ES モジュールなので worker からは読めない。判定は 1 か所にまとめられない）。
 */
function sanitizeStubPointer(v, base, pointerFormat = null) {
  if (v == null || v === 0n) return null;
  const imgBase = base != null ? BigInt(base) : null;
  const fmt = pointerFormat == null ? null : Number(pointerFormat);
  // Explicit arm64e chained-fixup pointer formats (ARM64E, USERLAND, SHARED_CACHE, FIRMWARE, USERLAND24).
  if (fmt === 1 || fmt === 7 || fmt === 9 || fmt === 10 || fmt === 12) {
    const auth = (v & 0x8000000000000000n) !== 0n;
    const bind = (v & 0x4000000000000000n) !== 0n;
    if (bind) return null;
    if (auth) {
      const off = v & 0xffffffffn;
      if (off === 0n) return null;
      return imgBase != null ? imgBase + off : off;
    }
    const target = v & 0x000007ffffffffffn;
    if (target === 0n) return null;
    return (fmt === 1 || fmt === 10) ? target : (imgBase != null ? imgBase + target : target);
  }
  if ((v & 0x8000000000000000n) !== 0n) {
    // DYLD_CHAINED_PTR_64 / 64_OFFSET use bit 63 as bind; arm64e uses bit 63 as auth && !bit 62 as rebase.
    if (fmt === 2 || fmt === 6) return null;
    if ((v & 0x4000000000000000n) === 0n) {
      const off = v & 0xffffffffn;
      if (off === 0n) return null;
      return imgBase != null ? imgBase + off : off;
    }
    return null;
  }
  // Some chained-fixup slots contain only the image-relative low target.
  // With a known image base, values below it are offsets, not VM addresses.
  if (imgBase != null && v < imgBase) return imgBase + v;
  if (v < 0x0001000000000000n) return v;
  const low = v & 0x0000000fffffffffn;
  if (low === 0n) return null;
  if (imgBase != null && low < imgBase) return imgBase + low;
  return low;
}

let _swiftModulesPromise = null;
function loadSwiftResolvers() {
  if (globalThis.__HEX_SWIFT_RESOLVERS__?.buildSwiftMetadataModel && globalThis.__HEX_SWIFT_RESOLVERS__?.extractSwiftSymbolNames) {
    return Promise.resolve(globalThis.__HEX_SWIFT_RESOLVERS__);
  }
  if (_swiftModulesPromise) return _swiftModulesPromise;
  _swiftModulesPromise = (async () => {
    try {
      const [swiftMod, resolverMod] = await Promise.all([
        import('./swift.js'),
        import('./analysis/apple/swift-method-resolver.js'),
      ]);
      if (swiftMod?.buildSwiftMetadataModel && resolverMod?.extractSwiftSymbolNames) {
        return {
          buildSwiftMetadataModel: swiftMod.buildSwiftMetadataModel,
          extractSwiftSymbolNames: resolverMod.extractSwiftSymbolNames,
        };
      }
    } catch { /* Classic VM worker without dynamic import callback falls through to Node 22 require(esm) */ }
    try {
      const modBuiltin = globalThis.process?.getBuiltinModule?.('node:module');
      if (modBuiltin?.createRequire) {
        const baseHref = typeof self !== 'undefined' && self.location?.href
          ? self.location.href
          : `${globalThis.process.cwd()}/js/worker-legacy.js`;
        const req = modBuiltin.createRequire(baseHref);
        const swiftMod = req('./swift.js');
        const resolverMod = req('./analysis/apple/swift-method-resolver.js');
        if (swiftMod?.buildSwiftMetadataModel && resolverMod?.extractSwiftSymbolNames) {
          return {
            buildSwiftMetadataModel: swiftMod.buildSwiftMetadataModel,
            extractSwiftSymbolNames: resolverMod.extractSwiftSymbolNames,
          };
        }
      }
    } catch { /* Unavailable in isolated synthetic VM contexts */ }
    return null;
  })();
  return _swiftModulesPromise;
}

async function readMappedVMFlexible(slice, vm, len, allowShort = false) {
  const a = BigInt(vm), n = BigInt(len);
  if (n <= 0n) return new Uint8Array(0);
  for (const r of slice.regions || []) {
    if (r.zerofill || r.size <= 0n) continue;
    const end = r.vmAddr + r.size;
    if (a < r.vmAddr || a >= end) continue;
    const avail = end - a;
    if (!allowShort && avail < n) continue;
    const take = avail < n ? Number(avail) : Number(n);
    try {
      const b = await readRange(r.fileOffset + (a - r.vmAddr), take);
      if (!b || !b.length) return null;
      if (!allowShort && b.length < take) return null;
      return b.subarray(0, Math.min(b.length, take));
    } catch { return null; }
  }
  return null;
}

async function swiftMetadataSymbolNames(slice, info, requestId = null, epoch = currentEpoch, knownSymbols = null) {
  if (!slice || cancelled(requestId, epoch)) return [];
  const mods = await loadSwiftResolvers();
  if (!mods) return [];
  const imageBase = info?.textVM ?? null;
  const pointerFormat = info?.pointerFormat ?? null;
  const execRanges = (slice.regions || [])
    .filter((r) => r && r.exec && r.size > 0n)
    .map((r) => ({ start: BigInt(r.vmAddr), end: BigInt(r.vmAddr) + BigInt(r.size), exec: true }));
  const read = (addr, len, allowShort = false) => readMappedVMFlexible(slice, addr, len, allowShort);
  const resolvePointer = (raw) => sanitizeStubPointer(raw, imageBase, pointerFormat);
  const arch = info?.architecture || (info?.isArm64 ? 'arm64' : null);
  const model = await mods.buildSwiftMetadataModel(read, slice.regions || [], {
    budget: 4096,
    architecture: arch,
    resolvePointer,
    execRanges,
  });
  if (!model || cancelled(requestId, epoch)) return [];
  return mods.extractSwiftSymbolNames(model, {
    execRanges,
    regions: slice.regions || [],
    knownSymbols,
    architecture: arch,
    read,
    maxSymbols: 20_000,
  });
}


/**
 * Recover Objective-C method implementation starts from the dedicated
 * __objc_methlist section.  This remains available even when symbols and
 * LC_FUNCTION_STARTS are stripped.  Relative method lists encode each IMP as
 * an int32 displacement from the IMP field itself, so no selector/name parsing
 * is needed to recover an exact code address.
 *
 * The section is purpose-specific, but still validate every header and every
 * entry before accepting a list.  A malformed/unknown list is skipped rather
 * than guessed.
 */
// REG-DISCOVERY-RECORDS: malformed or unavailable native results must
// escape the best-effort file-read catches in both discovery passes.
function discoveryRecords(bridge, ...args) {
  const result = bridge?.wasmDiscoveryRecords?.(...args);
  if (!result) throw Object.assign(new Error('AUTO_WASM_REQUIRED: discovery_records'), {code:'AUTO_WASM_REQUIRED'});
  return result;
}

async function objcMethodImplementationStarts(slice, lo, hi, imageBase, requestId, epoch = currentEpoch, native = null) {
  const out = new Set();
  if (!slice) return out;
  let truncationReason = null;
  let work = 0;
  const seenSpans = new Set();   // #8770: exact-duplicate file-backed spans scanned at most once
  const methodSections = (slice.regions || []).filter((r) => r.section === '__objc_methlist' && r.size > 0n);
  for (const r of methodSections) {
    if (r.size > 16n * 1024n * 1024n) continue;
    const spanKey = `${r.fileOffset}:${r.size}`;
    if (seenSpans.has(spanKey)) continue;
    seenSpans.add(spanKey);
    const entries = Number(r.size >> 2n);
    if (work + entries > LEGACY_METADATA_WORK_MAX) { truncationReason = 'work-limit'; break; }
    work += entries;
    let buf;
    try { buf = await readMetadataRange(r.fileOffset, Number(r.size), requestId, epoch); }
    catch { continue; }
    if (native) {
      // #8811: look ahead one maximum-sized method list. Always restart
      // at the first header beyond its validated payload.
      for (let base=0; base+8<=buf.length;) {
        if (cancelled(requestId,epoch)) { truncationReason='cancelled'; break; }
        const size=Math.min(buf.length-base,262144);
        const window=buf.subarray(base,base+size+8+8192*24);
        const {values,status}=discoveryRecords(native,window,0,size,Number(slice.info?.pointerFormat ?? 0),
          r.vmAddr+BigInt(base),imageBase ?? 0n,lo,hi);
        if (!status || status>window.length) throw Object.assign(new Error('AUTO_WASM_REQUIRED: method_list'),{code:'AUTO_WASM_REQUIRED'});
        for (const a of values) out.add(a);
        base+=status;
      }
      if (truncationReason) break;
      continue;
    }
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let p = 0; p + 8 <= buf.byteLength; p += 4) {
      const raw = dv.getUint32(p, true);
      const relative = !!(raw & 0x80000000);
      const stride = raw & 0xfffc;
      const count = dv.getUint32(p + 4, true);
      if (!count || count > 8192) continue;
      if ((relative && stride !== 12) || (!relative && stride !== 24)) continue;
      const bytes = 8 + count * stride;
      if (p + bytes > buf.byteLength) continue;

      const list = [];
      let valid = true;
      for (let i = 0; i < count; i++) {
        const entry = p + 8 + i * stride;
        let imp = null;
        if (relative) {
          const impFieldVM = r.vmAddr + BigInt(entry + 8);
          imp = impFieldVM + BigInt(dv.getInt32(entry + 8, true));
        } else {
          imp = sanitizeStubPointer(dv.getBigUint64(entry + 16, true), imageBase, slice.info?.pointerFormat ?? null);
        }
        if (imp == null || imp < lo || imp >= hi || (imp & 3n)) { valid = false; break; }
        list.push(imp);
      }
      if (!valid) continue;
      for (const imp of list) out.add(imp);
      /* Dedicated method lists are packed consecutively/aligned. Skip the body
         we just validated so entry payload cannot be reinterpreted as a header. */
      p += bytes - 4;
      /* #8770: observe cancellation with bounded latency inside a large section
         rather than only after it completes. */
      if ((p & 0x1fff) === 0 && cancelled(requestId, epoch)) { truncationReason = 'cancelled'; break; }
    }
    if (truncationReason === 'cancelled') break;
    if (cancelled(requestId, epoch)) { truncationReason = 'cancelled'; break; }
  }
  if (truncationReason) { out.truncated = true; out.truncationReason = truncationReason; }
  return out;
}


/** Resolve a VM range through the parsed Mach-O regions without relying on
 * symbols. Metadata records use VM-relative pointers, while readRange() takes
 * file offsets. */
function mappedFileOffset(slice, vm, len = 1) {
  if (!slice || vm == null || len <= 0) return null;
  const a = BigInt(vm), n = BigInt(len);
  for (const r of slice.regions || []) {
    if (r.zerofill || r.size <= 0n) continue;
    if (a < r.vmAddr || a + n > r.vmAddr + r.size) continue;
    return r.fileOffset + (a - r.vmAddr);
  }
  return null;
}

async function readMappedVM(slice, vm, len) {
  const off = mappedFileOffset(slice, vm, len);
  if (off == null) return null;
  try {
    const b = await readRange(off, len);
    return b && b.length >= len ? b.subarray(0, len) : null;
  } catch { return null; }
}

/**
 * LC_ROUTINES was replaced on modern Darwin binaries by __init_offsets.
 * Each entry is a uint32 image-relative offset to an initializer function.
 * This metadata remains valid when the symbol table and LC_FUNCTION_STARTS are
 * absent, so every validated entry is exact function-boundary evidence.
 */
async function initializerFunctionStarts(slice, lo, hi, imageBase, requestId, epoch = currentEpoch, native = null) {
  const out = new Set();
  if (!slice || imageBase == null) return out;
  let truncationReason = null;
  let work = 0;
  const seenSpans = new Set();   // #8770: exact-duplicate file-backed spans scanned at most once
  for (const r of slice.regions || []) {
    if (r.section !== '__init_offsets' || r.size <= 0n || r.size > 4n * 1024n * 1024n) continue;
    /* regionsFrom() preserves every valid section descriptor, so N descriptors
       can alias one physical byte span. The Set only deduplicated output; each
       alias still re-read and re-walked the whole span. Canonicalize the physical
       span so byte-identical aliases cost one scan. */
    const spanKey = `${r.fileOffset}:${r.size}`;
    if (seenSpans.has(spanKey)) continue;
    seenSpans.add(spanKey);
    const entries = Number(r.size >> 2n);
    if (work + entries > LEGACY_METADATA_WORK_MAX) { truncationReason = 'work-limit'; break; }
    work += entries;
    let b;
    try { b = await readMetadataRange(r.fileOffset, Number(r.size), requestId, epoch); } catch { continue; }
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (native) {
      for (const p of functionMetadataSlots(native,b,0n,imageBase,lo,hi,3,0,true)) {
        out.add(imageBase+BigInt(dv.getUint32(p,true)));
      }
      if (cancelled(requestId,epoch)) { truncationReason='cancelled'; break; }
      continue;
    }
    for (let p = 0; p + 4 <= b.byteLength; p += 4) {
      const target = BigInt(imageBase) + BigInt(dv.getUint32(p, true));
      if (target >= lo && target < hi && !(target & 3n)) out.add(target);
      if ((p & 0x1fff) === 0 && cancelled(requestId, epoch)) { truncationReason = 'cancelled'; break; }
    }
    if (cancelled(requestId, epoch)) { truncationReason = 'cancelled'; break; }
  }
  if (truncationReason) { out.truncated = true; out.truncationReason = truncationReason; }
  return out;
}

/**
 * Recover function pointers encoded by stable Swift reflection metadata.
 * No mangled names are needed: __swift5_types records are relative pointers
 * to nominal descriptors whose metadata accessor/completion/vtable entries are
 * themselves signed 32-bit relative function pointers in the Swift ABI.
 *
 * We intentionally handle only layouts whose trailing-object position is
 * statically unambiguous (non-generic, non-resilient descriptors for the
 * optional initialization/vtable records). Unknown/future layouts are skipped
 * rather than guessed.
 */
/* #8764: aggregate walk budget for the Swift reflection helper. Aliased
 * __swift5_types entries resolve to the SAME physical descriptor; without a
 * cache every alias re-read and re-walked a full (up to 4096-entry) VTable,
 * so ~65 KiB of metadata cost ~8.7s while the final Set deduplicated the
 * identical results afterwards. One shared budget is charged before each
 * distinct-descriptor parse and before each VTable walk (never after output
 * insertion), and exhaustion is reported as truncated/incomplete evidence. */
const SWIFT_REFLECTION_WORK_MAX = 200_000;

/* #8770: aggregate uint32-entry budget for the exact-metadata helpers that walk
 * __init_offsets / __objc_methlist sections. The Swift helper above already
 * bounded repeated-descriptor walks; the same accounting applies here so that
 * repeated/partially-overlapping section descriptors around one small physical
 * span cannot multiply total byte/entry work proportionally to their count. */
const LEGACY_METADATA_WORK_MAX = 2_000_000;

function* swiftDescriptors(records,vm,native) {
  if (native) {
    for (let p=0;p<records.length;p+=262144) {
      const block=records.subarray(p,p+262144);
      yield* discoveryRecords(native,block,10,0,0,vm+BigInt(p)).values;
    }
    return;
  }
  const rv=new DataView(records.buffer,records.byteOffset,records.byteLength);
  for (let p=0;p+4<=records.length;p+=4) {
    const rel=rv.getInt32(p,true);
    if (rel) yield vm+BigInt(p)+BigInt(rel);
  }
}

async function swiftReflectionFunctionStarts(slice, lo, hi, requestId, epoch = currentEpoch, native = null) {
  const out = new Set();
  if (!slice) return out;
  let truncationReason = null;
  const markTruncated = (reason) => { if (!truncationReason) truncationReason = reason; };
  const descriptorTargets = new Map();   // desc address -> resolved targets (negative cache included)
  let work = 0;
  const typeSections = (slice.regions || []).filter((r) => (r.section === '__swift5_types' || r.section === 'swift5_types') && r.size > 0n);
  const addRelative = (field, raw) => {
    if (!raw) return null;
    const target = field + BigInt(raw);
    return (target >= lo && target < hi && !(target & 3n)) ? target : null;
  };
  for (const sec of typeSections) {
    if (sec.size > 16n * 1024n * 1024n) continue;
    let records;
    try { records = await readMetadataRange(sec.fileOffset, Number(sec.size), requestId, epoch); } catch { continue; }
    for (const desc of swiftDescriptors(records,sec.vmAddr,native)) {
      let targets = descriptorTargets.get(desc);
      if (targets === undefined) {
        if (++work > SWIFT_REFLECTION_WORK_MAX) { markTruncated('work-limit'); return finish(); }
        targets = [];
        const head = await readMappedVM(slice, desc, 20);
        if (head) {
          // REG-DISCOVERY-SWIFT: the descriptor owns the layout and
          // accessor. Only the mapped reads are scheduled by the worker.
          let cursor=null, metadataInit=0, hasVTable=false, hasOverrideTable=false;
          if (native) {
            const plan=discoveryRecords(native,head,9,0,0,desc,0n,lo,hi);
            for (const value of plan.values) targets.push(value);
            if (plan.status) cursor=desc+BigInt(plan.status);
            metadataInit=plan.charged&3;
            hasVTable=!!(plan.charged&8);
            hasOverrideTable=!!(plan.charged&4);
          } else {
            const hv=new DataView(head.buffer,head.byteOffset,head.byteLength);
            const flags=hv.getUint32(0,true),kind=flags&31;
            if (kind>=16 && kind<=18) {
              const accessor=addRelative(desc+12n,hv.getInt32(12,true));
              if (accessor!=null) targets.push(accessor);
              const specific=flags>>>16;
              metadataInit=specific&3;
              if (!(flags&0x80) && metadataInit<=2) {
                cursor=desc+(kind===16 ? 44n:28n);
                if (kind===16 && specific&0x2000) cursor+=4n;
                hasVTable=kind===16 && !!(specific&0x8000);
                hasOverrideTable=kind===16 && !!(specific&0x4000);
              }
            }
          }
          if (cursor!=null) {
              // Trailing initialization record: SingletonMetadataInitialization (12B)
              // or ForeignMetadataInitialization (4B).
              if (metadataInit === 1) {
                const init = await readMappedVM(slice, cursor, 12);
                if (init && native) {
                  for (const t of discoveryRecords(native,init,1,12,8,cursor,0n,lo,hi).values) targets.push(t);
                } else if (init) {
                  const iv = new DataView(init.buffer, init.byteOffset, init.byteLength);
                  const t = addRelative(cursor + 8n, iv.getInt32(8, true));
                  if (t != null) targets.push(t);
                }
                cursor += 12n;
              } else if (metadataInit === 2) {
                const init = await readMappedVM(slice, cursor, 4);
                if (init && native) {
                  for (const t of discoveryRecords(native,init,1,4,0,cursor,0n,lo,hi).values) targets.push(t);
                } else if (init) {
                  const iv = new DataView(init.buffer, init.byteOffset, init.byteLength);
                  const t = addRelative(cursor, iv.getInt32(0, true));
                  if (t != null) targets.push(t);
                }
                cursor += 4n;
              }

              // Class VTableDescriptorHeader: uint32 offset, uint32 count, then
              // {flags, relative-impl} method descriptors (8B each).
              if (hasVTable) {
                const vh = await readMappedVM(slice, cursor, 8);
                if (vh) {
                  const vv = new DataView(vh.buffer, vh.byteOffset, vh.byteLength);
                  const count = vv.getUint32(4, true);
                  if (count <= 4096) {
                    if (work + count > SWIFT_REFLECTION_WORK_MAX) {
                      markTruncated('vtable-work-limit');
                      descriptorTargets.set(desc, targets);
                      for (const t of targets) out.add(t);
                      return finish();
                    }
                    work += count;
                    if (count > 0) {
                      const methods = await readMappedVM(slice, cursor + 8n, count * 8);
                      if (methods && native) {
                        const batch=discoveryRecords(native,methods,1,8,4,cursor+8n,0n,lo,hi);
                        for (const target of batch.values) targets.push(target);
                      } else if (methods) {
                        const mv = new DataView(methods.buffer, methods.byteOffset, methods.byteLength);
                        for (let i = 0; i < count; i++) {
                          const fieldAddr = cursor + 8n + BigInt(i * 8 + 4);
                          const t = addRelative(fieldAddr, mv.getInt32(i * 8 + 4, true));
                          if (t != null) targets.push(t);
                        }
                      }
                    }
                    cursor += 8n + BigInt(count) * 8n;
                  } else {
                    cursor = null;
                  }
                } else {
                  cursor = null;
                }
              }

              // Class OverrideTableHeader: uint32 count, then
              // {classRef, methodRef, relative-impl} override descriptors (12B each).
              if (hasOverrideTable && cursor != null) {
                const oh = await readMappedVM(slice, cursor, 4);
                if (oh) {
                  const ov = new DataView(oh.buffer, oh.byteOffset, oh.byteLength);
                  const ovCount = ov.getUint32(0, true);
                  if (ovCount > 0 && ovCount <= 4096) {
                    if (work + ovCount > SWIFT_REFLECTION_WORK_MAX) {
                      markTruncated('vtable-work-limit');
                      descriptorTargets.set(desc, targets);
                      for (const t of targets) out.add(t);
                      return finish();
                    }
                    work += ovCount;
                    const overrides = await readMappedVM(slice, cursor + 4n, ovCount * 12);
                    if (overrides && native) {
                        const batch=discoveryRecords(native,overrides,1,12,8,cursor+4n,0n,lo,hi);
                        for (const target of batch.values) targets.push(target);
                      } else if (overrides) {
                      const mv = new DataView(overrides.buffer, overrides.byteOffset, overrides.byteLength);
                      for (let i = 0; i < ovCount; i++) {
                        const fieldAddr = cursor + 4n + BigInt(i * 12 + 8);
                        const t = addRelative(fieldAddr, mv.getInt32(i * 12 + 8, true));
                        if (t != null) targets.push(t);
                      }
                    }
                  }
                }
              }
          }
        }
        descriptorTargets.set(desc, targets);   // negatives cached too: repeated bad aliases stay bounded
        /* Results of a re-aliased descriptor are already in the Set; only the
         * first parse of a physical descriptor merges into the output. */
        for (const t of targets) out.add(t);
      }
      if (cancelled(requestId, epoch)) { markTruncated('cancelled'); return finish(); }
    }
  }
  const entrySections = (slice.regions || []).filter((r) => (r.section === '__swift5_entry' || r.section === 'swift5_entry') && r.size >= 4n);
  for (const esec of entrySections) {
    try {
      const eb = await readMetadataRange(esec.fileOffset, 4, requestId, epoch);
      if (eb && eb.byteLength >= 4) {
        if (native) {
          for (const t of discoveryRecords(native,eb,1,4,0,esec.vmAddr,0n,lo,hi).values) out.add(t);
          continue;
        }
        const ev = new DataView(eb.buffer, eb.byteOffset, eb.byteLength);
        const target = addRelative(esec.vmAddr, ev.getInt32(0, true));
        if (target != null) out.add(target);
      }
    } catch (error) { if (error?.code==='AUTO_WASM_REQUIRED') throw error; /* malformed entry */ }
  }
  function finish() {
    if (truncationReason) { out.truncated = true; out.truncationReason = truncationReason; }
    return out;
  }
  return finish();
}

/* ── 名前がないファイルで、関数の切れ目を推測する ───────────── */

/*
 * 命令語の読み取りは words.js に一本化してある。
 * 逆アセンブル結果の文字列ではなくビットそのものを見るので速く、
 * かつ node のテストから同じコードを検証できる。
 */
const looksLikePrologue = Words.looksLikePrologue;

/**
 * LC_FUNCTION_STARTS がないファイル（＝配布用にシンボルを削ったアプリ）向け。
 *
 *  0. __unwind_info に載っている行（事実。当てずっぽうが混ざらない）
 *  1. クラス表に載っているメソッドの実装アドレス（同じく事実）
 *  2. bl の飛び先は、ほぼ確実に関数の先頭
 *  3. ret の直後で、プロローグらしい命令が来ていればそこも先頭
 *
 * 0 と 1 は表を読んだだけなので確実。2 と 3 は推測で、取りこぼしも誤検出もある。
 * 命令の並びだけから当てていたころは適合率 73.6% / 再現率 64.8% だった。
 * 表を先に読むだけで、どちらも大きく上がる。
 */
const arm64ObjectBranchRelocationCache = new WeakMap();
function arm64ObjectBranchRelocationSites(info, region) {
  if (info?.filetype !== 1 || info.isArm64 !== true) return null;
  // Any missing entry may describe a branch placeholder, even for an empty prefix.
  if (info.objectRelocationsComplete === false) return { has: () => true };
  if (!info.relocations?.length) return null;
  let bySection = arm64ObjectBranchRelocationCache.get(info);
  if (!bySection) {
    // REG-MACHO-OBJECT-BRANCH26: Clang leaves the B/BL field at zero for
    // link-time ARM64_RELOC_BRANCH26 (e.g. BL _strlen). Its bits point back
    // to the call site; that is not a function-entry or local branch edge.
    // tests/reg-macho-object-branch26.test.mjs also covers a real unrelocated
    // BL-to-self. Check the table, not the immediate or the site address.
    bySection = new Map();
    for (const r of info.relocations) {
      if (r.type !== 2 || r.pcrel !== true || r.length !== 2) continue;
      const key = JSON.stringify([r.segment, r.section]);
      let sites = bySection.get(key);
      if (!sites) bySection.set(key, sites = new Set());
      sites.add(r.address);
    }
    arm64ObjectBranchRelocationCache.set(info, bySection);
  }
  return bySection.get(JSON.stringify([region.segment || '', region.section || ''])) ?? null;
}

// Matches the high bits of the event header in function_discovery.cpp.
const DISCOVERY_PROLOGUE = 1 << 24, DISCOVERY_TERMINAL = 1 << 25;
const DISCOVERY_INTERIOR_FRAME = 1 << 26, DISCOVERY_RESTORED_PAIR = 1 << 27;
const DISCOVERY_RESTORED_FRAME = 1 << 28, DISCOVERY_RESTORED_SP = 1 << 29;

// REG-DISCOVERY-WINDOW (wasm-function-discovery.test.mjs). Each sparse
// record has a packed index/kind/flags word followed by a signed branch
// displacement. Retry just the current batch on engine failure. All sets,
// budgets and open instruction windows stay with this request.
function* functionDiscoveryBatches(bridge, block, count, evidence, autoWasm = false) {
  const limit = bridge?.wasmArm64FunctionDiscovery && bridge.DISCOVERY_SCAN_WORDS > 0
    ? bridge.DISCOVERY_SCAN_WORDS : 0;
  for (let base = 0; base < count;) {
    const end = limit ? Math.min(count, base + limit) : count;
    const events = limit ? bridge.wasmArm64FunctionDiscovery(block.subarray(base * 4, end * 4), evidence) : null;
    if (!events && autoWasm) throw new Error('AUTO_WASM_REQUIRED: function_discovery');
    yield { base, events, length: events ? events.length / 2 : end - base };
    base = end;
  }
}

// Keep source positions, not just addresses. A gap terminates a vtable
// or adjacent image-offset run, even when it crosses a WASM batch.
function* functionMetadataSlots(bridge, bytes, field, image, lo, hi, kind, format = 0, autoWasm = false) {
  const stride = kind === 0 ? 8 : 4;
  const size = bytes.byteLength - bytes.byteLength % stride;
  const chunk = bridge?.wasmArm64FunctionMetadata && bridge.DISCOVERY_SCAN_WORDS >= 2
    ? (bridge.DISCOVERY_SCAN_WORDS & ~1) * 4 : 0;
  for (let base = 0; base < size;) {
    const end = chunk ? Math.min(size, base + chunk) : size;
    const offsets = chunk ? bridge.wasmArm64FunctionMetadata(bytes.subarray(base, end),
      field + BigInt(base), image, lo, hi, kind, Number(format)) : null;
    if (!offsets && autoWasm) throw Object.assign(new Error('AUTO_WASM_REQUIRED: function_metadata'), { code:'AUTO_WASM_REQUIRED' });
    if (offsets) {
      for (const offset of offsets) yield base + offset;
    } else {
      for (let p = base; p < end; p += stride) yield p;
    }
    base = end;
  }
}

async function guessFunctions({ regionId, limit, requestId, epoch, autoWasm = false, analysisPriority }, windowScope) {
  const background = analysisPriority === 'background';
  const region = windowScope?.region ?? regions.get(regionId);
  if (!region) throw new Error('Unknown region.');
  const cap = Math.min(Number(limit) || 400_000, 400_000);
  const total = Number(region.size);
  // REG-DISCOVERY-OFFSET: the window ABI reserves UINT32_MAX for no
  // target. Absolute addresses remain 64-bit, including above 4 GiB.
  if (autoWasm && (region.size < 0n || region.size > 0xffffffffn)) {
    throw Object.assign(new RangeError('AUTO_WASM_REQUIRED: function_window_extent'), {code:'AUTO_WASM_REQUIRED'});
  }
  const found = new Set();
  const lo = region.vmAddr, hi = region.vmAddr + region.size;
  const auxLimit = Math.min(FUNCTION_CANDIDATE_BUDGET, WORKER_BUDGET.functionAuxLimit(cap));
  let auxSlots = 0;
  let candidateBudgetHit = false;
  const reserveAux = (count = 1) => {
    if (candidateBudgetHit || auxSlots + count > auxLimit) { candidateBudgetHit = true; return false; }
    auxSlots += count; return true;
  };
  const addAux = (set, value) => {
    if (set.has(value)) return true;
    if (!reserveAux()) return false;
    set.add(value); return true;
  };

  const slice = windowScope?.slice ?? slices.find((s) => (s.regions || []).some((r) => r.id === regionId));
  const relocatedBranchSites = arm64ObjectBranchRelocationSites(slice?.info, region);
  const imageBase = slice && slice.info ? slice.info.textVM : null;
  const unwind = slice ? (slice.regions || []).find((r) => r.section === '__unwind_info' && r.size > 0n) : null;
  let unwindMetadataTruncated = false;
  let unwindMetadataReason = null;
  let swiftMetadataTruncated = false;
  let swiftMetadataReason = null;
  let legacyMetadataTruncated = false;
  let legacyMetadataReason = null;
  const reqCache = requestId != null ? __metaReadCacheByReq.get(requestKey(epoch ?? currentEpoch, requestId)) : null;
  const validCache = reqCache && reqCache.file === file && reqCache.epoch === currentEpoch ? reqCache : null;
  const bridge = globalThis.__HEX_ENGINE_BRIDGE__ || await Words.initWasmBridge?.();
  if (autoWasm && !bridge?.wasmDiscoveryRecords) throw new Error('AUTO_WASM_REQUIRED: discovery_records');
  const native = autoWasm ? bridge : null;
  if (unwind && imageBase != null && unwind.size < BigInt(16 * 1024 * 1024)) {
    try {
      const buf = await readMetadataRange(unwind.fileOffset, Number(unwind.size), requestId, epoch);
      const remaining = Math.max(0, cap - found.size);
      if (remaining > 0) {
        const unwindKey = `${unwind.fileOffset}:${unwind.size}:${imageBase}:${remaining}`;
        let unwindStarts = validCache?.unwind?.get(unwindKey);
        if (!unwindStarts) {
          unwindStarts = MachO.parseUnwindStarts(buf, imageBase, { records:native && ((...args)=>discoveryRecords(native,...args)), maxResults: remaining, maxWork: remaining, shouldCancel: () => cancelled(requestId, epoch) });
          if (validCache && unwindStarts.truncationReason !== 'cancelled') {
            validCache.unwind.set(unwindKey, unwindStarts);
          }
        }
        for (const a of unwindStarts) if (a >= lo && a < hi && found.size < cap) found.add(a);
        if (unwindStarts.truncated) { unwindMetadataTruncated = true; unwindMetadataReason = 'unwind-starts-' + (unwindStarts.truncationReason || 'truncated'); }
      }
      await yieldToQueue();
      if (cancelled(requestId, epoch)) return { starts: new BigUint64Array(0), cancelled: true };
    } catch (error) { if (error?.code==='AUTO_WASM_REQUIRED') throw error; /* 読めなければ推測だけで進む */ }
  }


  /* Objective-C method-list IMPs are exact metadata evidence independent of
     LC_FUNCTION_STARTS. They are especially important for tiny accessors that
     are never reached by a direct BL. */
  const methodStarts = await objcMethodImplementationStarts(slice, lo, hi, imageBase, requestId, epoch, native);
  for (const a of methodStarts) {
    if (found.size >= cap) break;
    found.add(a);
  }
  if (methodStarts.truncated) { legacyMetadataTruncated = true; legacyMetadataReason = 'objc-methodlist-' + (methodStarts.truncationReason || 'truncated'); }

  const initStarts = await initializerFunctionStarts(slice, lo, hi, imageBase, requestId, epoch, native);
  for (const a of initStarts) {
    if (found.size >= cap) break;
    found.add(a);
  }
  if (initStarts.truncated) { legacyMetadataTruncated = true; legacyMetadataReason ||= 'legacy-init-' + (initStarts.truncationReason || 'truncated'); }
  const swiftStarts = await swiftReflectionFunctionStarts(slice, lo, hi, requestId, epoch, native);
  for (const a of swiftStarts) {
    if (found.size >= cap) break;
    found.add(a);
  }
  if (swiftStarts.truncated) {
    swiftMetadataTruncated = true;
    swiftMetadataReason = 'swift-reflection-' + (swiftStarts.truncationReason || 'truncated');
  }

  /*
   * C++ の仮想関数表。__const / __data に、コードを指すポインタが並んでいる。
   * Cocos2d-x や Unreal のようなアプリでは、メソッドの大半がここにしか現れない
   * （どこからも bl されず、表ごしに呼ばれるため）。読むだけで数万件増える。
   */
  /*
   * Metadata/vtable pointers are useful evidence, but not proof by themselves.
   * In Swift state machines and large switch dispatchers, tables also point at
   * internal labels.  Keep them separate until instruction-level evidence has
   * had a chance to confirm them.
   */
  const dataCandidates = new Set();
  if (slice && imageBase != null) {
    if (validCache && validCache.dataPointers != null) {
      const ptrs = validCache.dataPointers;
      for (let i = 0; i < ptrs.length; i++) {
        const t = ptrs[i];
        if (t < lo || t >= hi) continue;
        if (dataCandidates.size < cap) addAux(dataCandidates, t);
      }
    } else {
      for (const r of slice.regions || []) {
        if (r.size <= 0n || r.size > BigInt(32 * 1024 * 1024)) continue;
        if (!/^__(const|data|objc_const|cfstring)$/.test(r.section || '')) continue;
        try {
          const buf = await readMetadataRange(r.fileOffset, Number(r.size), requestId, epoch);
          const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          for (const p of functionMetadataSlots(bridge, buf, 0n, imageBase, lo, hi, 0, slice.info?.pointerFormat, autoWasm)) {
            const t = sanitizeStubPointer(dv.getBigUint64(p, true), imageBase, slice.info?.pointerFormat ?? null);
            if (t == null || t < lo || t >= hi || (t & 3n)) continue;
            if (dataCandidates.size < cap) addAux(dataCandidates, t);
          }
        } catch (error) { if (error?.code === 'AUTO_WASM_REQUIRED') throw error; /* 読めない区画は飛ばす */ }
        if (cancelled(requestId, epoch)) return { starts: [], cancelled: true };
      }
    }
  }

  let pos = 0;
  let prevWasEnd = false;
  let prevWasRet = false;
  let prevKind = null;
  let prevWord = null;
  let prevDirect=false,prevIndirect=false;
  let prevWasNoreturnCall = false;

  /*
   * Tiny leaf/accessor/thunk functions often have no stack prologue at all.
   * Keep a three-instruction window after a terminal instruction and classify
   * it only after the full scan, when intra-function branch targets are known.
   * This is deliberately evidence-based: every accepted pattern below was
   * measured against an independent oracle, and branch-target blocks are
   * excluded before they can become fake functions.
   */
  const postRet = [];
  const postBranch = [];
  const postIndirectBranch = [];
  const postTrap = [];
  const postNoreturn = [];
  const pendingWindows = [];
  const conditionalTargets = new Set();
  const directBranchTargets = new Set();
  /* Data-table targets immediately after an indirect `br xN` are a classic
     switch/state-machine shape.  They are only suppressed when the file has a
     large cohort of them; isolated cases remain untouched. */
  const indirectFallthroughData = new Set();
  const noreturnTargets = slice && slice.noreturnTargets ? slice.noreturnTargets : new Set();
  const POST_RET_START_KINDS = new Set([
    Words.KIND.LOAD, Words.KIND.ADRP, Words.KIND.RET, Words.KIND.LOGIC,
    Words.KIND.FCONV, Words.KIND.FARITH, Words.KIND.SIMD,
  ]);
  const beginWindow = (arr, pc, w, kind) => {
    if (!reserveAux(2)) return;
    const c = { addr: pc, word: w, kind, nextWord: null, nextKind: null, thirdWord: null, thirdKind: null };
    arr.push(c); pendingWindows.push(c);
  };

  // REG-DISCOVERY-EVENTS: the worker owns file I/O, external set lookups
  // and cap accounting. Wasm resolves the ordered discovery events and
  // assembles all signatures, including the last incomplete window.
  const queues = [null, postRet, postIndirectBranch, postBranch, postTrap];
  const carry = new Uint32Array(27);
  // An overflowing unsigned target wraps below lo and cannot name a
  // local start. Never truncate the 64-bit VA before computing this bound.
  const targetExtent = hi <= 1n << 64n ? total : Number((1n << 64n) - lo);
  let retained = 0;
  let eventBuffer;
  const consumeEvents = (events, dv, offset, final = false) => {
    const length = events.length / 2;
    const count = retained + length;
    if (!count) return;
    const size = 1 + count * 9;
    if (!eventBuffer || eventBuffer.length < size) eventBuffer = new Uint32Array(size);
    const packet = eventBuffer.subarray(0, size);
    packet[0] = targetExtent;
    packet.set(carry.subarray(0, retained * 9), 1);
    for (let e = 0, j = 1 + retained * 9; e < length; ++e, j += 9) {
      const header = events[e * 2], delta = events[e * 2 + 1];
      const local = (header & 65535) * 4;
      packet[j] = offset + local;
      packet[j + 1] = header;
      packet[j + 2] = dv.getUint32(offset - pos + local, true);
      packet[j + 3] = delta;
      packet[j + 4] = 0;
      if (relocatedBranchSites || noreturnTargets.size !== 0) {
        const pc = lo + BigInt(offset + local);
        packet[j + 4] = +!!relocatedBranchSites?.has(pc) |
          (noreturnTargets.size !== 0 && noreturnTargets.has(BigInt.asUintN(64, pc + BigInt(delta))) ? 2 : 0);
      }
    }
    const flags = +(retained === 3) | (+final << 1);
    const rows = bridge.wasmDiscoveryDecisions?.(packet, 22, count, 8, total, flags);
    if (!rows || rows.length % 9 || rows.length > count * 9) {
      throw Object.assign(new Error('AUTO_WASM_REQUIRED: function_events'), { code:'AUTO_WASM_REQUIRED' });
    }
    retained = Math.min(3, count);
    carry.set(packet.subarray(size - retained * 9));
    for (let j = 0; j < rows.length; j += 9) {
      const actions = rows[j], queue = queues[actions & 7];
      const pc = lo + BigInt(rows[j + 1]);
      if ((actions & 8) && dataCandidates.has(pc)) addAux(indirectFallthroughData, pc);
      if ((actions & 16) && found.size < cap) found.add(pc);
      if (queue && reserveAux(2)) queue.push({
        addr:pc, word:rows[j + 3], nextWord:rows[j + 4], thirdWord:rows[j + 5],
        kinds:rows[j + 6], nextTarget:rows[j + 7], thirdTarget:rows[j + 8],
      });
      if ((actions & 32) && reserveAux()) postNoreturn.push(pc);
      if (actions & 448) {
        const target = lo + BigInt(rows[j + 2]);
        if (actions & 64) addAux(conditionalTargets, target);
        if (actions & 128) addAux(directBranchTargets, target);
        if ((actions & 256) && found.size < cap) found.add(target);
      }
    }
  };

  const maybeYield = createYielder(16);
  while (pos < total) {
    // REG-INDEX-EVIDENCE (scan-parallel-equivalence.test.mjs): foreground
    // WASM discovery must run even while another index is parked.
    if (background) await globalThis.HexScanCore?.indexCheckpoint?.(() => cancelled(requestId, epoch));
    if (cancelled(requestId, epoch)) return { starts: [], cancelled: true };
    const want = Math.min(STREAM_SCAN_BLOCK, total - pos);
    const blk = await readScanBlock(region.fileOffset + BigInt(pos), want);
    if (blk.length < 4) break;
    const words = Math.floor(blk.length / 4);
    const dv = new DataView(blk.buffer, blk.byteOffset, words * 4);
    for (const { base, events, length } of functionDiscoveryBatches(bridge, blk, words, false, autoWasm)) {
      if (cancelled(requestId, epoch)) return { starts: [], cancelled: true };
      if (autoWasm) {
        consumeEvents(events, dv, pos + base * 4);
        await maybeYield();
        if (background) await globalThis.HexScanCore?.indexCheckpoint?.(() => cancelled(requestId, epoch));
      } else for (let row = 0; row < length; row++) {
        const header = events ? events[row * 2] : 0;
        const i = base + (events ? header & 0xffff : row);
        const w = dv.getUint32(i * 4, true);
        const pc = region.vmAddr + BigInt(pos + i * 4);
        const currentKind = events ? (header >>> 16) & 255 : Words.classifyWord(w);
        const prologue = events ? !!(header & DISCOVERY_PROLOGUE) : looksLikePrologue(w);

        const isDirect=Words.isBranchImm(w);
        const isIndirect=Words.isBr(w);
        const isReturn=Words.isRet(w);
        if (prevIndirect && dataCandidates.has(pc) && !prologue && !isDirect && !isReturn) {
          addAux(indirectFallthroughData, pc);
        }

        /* Fill the 2nd/3rd instruction of recently opened tiny-function windows. */
        for (let q = pendingWindows.length - 1; q >= 0; q--) {
          const c = pendingWindows[q];
          const d = pc - c.addr;
          if (d === 4n) { c.nextWord = w; c.nextKind = currentKind; }
          else if (d === 8n) { c.thirdWord = w; c.thirdKind = currentKind; pendingWindows.splice(q, 1); }
          else if (d > 8n) pendingWindows.splice(q, 1);
        }

        if (prevWasEnd && prologue && found.size < cap) found.add(pc);
        if (prevWasRet) beginWindow(postRet, pc, w, currentKind);
        else if (prevKind === Words.KIND.BRANCH && prevDirect) {
          beginWindow(postBranch, pc, w, currentKind);
        } else if (prevKind === Words.KIND.BRANCH && prevIndirect) {
          beginWindow(postIndirectBranch, pc, w, currentKind);
        } else if (prevKind === Words.KIND.TRAP) {
          beginWindow(postTrap, pc, w, currentKind);
        }
        if (prevWasNoreturnCall && prologue) {
          if (reserveAux()) postNoreturn.push(pc);
        }

        if (Words.isCondBranch(w)) {
          const t = events ? BigInt.asUintN(64, pc + BigInt(events[row * 2 + 1])) : Words.condBranchTarget(w, pc);
          if (t != null && t >= lo && t < hi) addAux(conditionalTargets, t);
        }

        if (isDirect && !relocatedBranchSites?.has(pc)) {
          const t = events ? BigInt.asUintN(64, pc + BigInt(events[row * 2 + 1])) : Words.branchImm26(w, pc);
          if (t != null && t >= lo && t < hi) addAux(directBranchTargets, t);
        }

        // bl の飛び先
        let callTarget = null;
        if ((Words.isCallImm(w)) && !relocatedBranchSites?.has(pc)) {
          callTarget = events ? BigInt.asUintN(64, pc + BigInt(events[row * 2 + 1])) : Words.branchImm26(w, pc);
          if (callTarget != null && callTarget >= lo && callTarget < hi && found.size < cap) found.add(callTarget);
        }

        prevWasRet=isReturn; prevDirect=isDirect; prevIndirect=isIndirect;
        prevWasEnd = events ? !!(header & DISCOVERY_TERMINAL) : Words.looksLikeEnd(w) || Words.isBr(w) || currentKind === Words.KIND.TRAP;
        prevWasNoreturnCall = callTarget != null && noreturnTargets.has(callTarget);
        prevKind = currentKind;
        prevWord = w;
      }
      if (base + bridge?.DISCOVERY_SCAN_WORDS < words) await maybeYield();
    }
    pos += words * 4;
    scanProgress(requestId, epoch, pos, total, found.size);
    await maybeYield();
  }

  let starts;
  if (autoWasm) {
    consumeEvents([], null, 0, true);
    const addWindows=(source,mode)=>{
      const cohort=dataCandidates.size, falls=indirectFallthroughData.size;
      const rows=new Uint32Array(8*Math.min(source.length,32768));
      for (let base=0;base<source.length && found.size<cap;base+=32768) {
        const n=Math.min(source.length-base,32768);
        for (let i=0;i<n;++i) {
          const c=source[base+i],a=c.addr??c,j=i*8;
          rows[j]=+conditionalTargets.has(a) | (+directBranchTargets.has(a)<<1) |
            (+indirectFallthroughData.has(a)<<4) | (+found.has(a)<<5);
          rows[j+1]=c.word; rows[j+2]=c.nextWord; rows[j+3]=c.thirdWord;
          rows[j+4]=c.kinds ?? 0xffffff;
          rows[j+5]=Number(a-lo);
          rows[j+6]=rows[j+7]=0xffffffff;
          if (mode===3) {
            for (let s=0;s<2;++s) {
              const dest=s?c.thirdTarget:c.nextTarget;
              if (dest===0xffffffff) continue;
              const target=lo+BigInt(dest);
              rows[j]|=(+found.has(target) | +dataCandidates.has(target))<<(2+s);
              rows[j+6+s]=dest;
            }
          }
        }
        const result=bridge.wasmDiscoveryDecisions?.(rows.subarray(0,n*8),22,n,mode,cohort,falls);
        if (!result) throw new Error('AUTO_WASM_REQUIRED: function_windows');
        for (let i=0;i<n && found.size<cap;++i) if (result[i]) {
          const c=source[base+i];
          found.add(c.addr??c);
        }
      }
    };
    addWindows(postRet,0);
    addWindows(postIndirectBranch,1);
    addWindows(postTrap,2);
    addWindows(postBranch,3);
    addWindows(postNoreturn,4);
    // REG-DISCOVERY-CHAIN: one bounded WASM pass for all consecutive
    // tail branches, including chains spanning two 32k window batches.
    const count = postBranch.length;
    if (count && found.size < cap) {
      const runs = new Uint32Array(count * 3);
      for (let i = 0; i < count; ++i) {
        const {addr, kinds} = postBranch[i];
        const next = addr + 4n;
        runs[i*2] = Number(addr - lo);
        runs[i*2+1] = ((kinds & 255) << 8) | +conditionalTargets.has(addr) |
          (+directBranchTargets.has(addr) << 1) | (+found.has(addr) << 5) |
          (+(found.has(next) || dataCandidates.has(next)) << 6);
      }
      const mask = bridge.wasmDiscoveryDecisions?.(runs, 22, count, 7, Math.ceil(cap - found.size));
      if (mask?.length !== count) {
        throw Object.assign(new Error('AUTO_WASM_REQUIRED: function_branch_runs'), {code:'AUTO_WASM_REQUIRED'});
      }
      for (let i = 0; i < count; ++i) if (mask[i]) found.add(postBranch[i].addr);
    }
    addWindows(Array.from(dataCandidates),6);
    if (found.size) {
      const data=new Uint32Array(4*found.size);
      new BigUint64Array(data.buffer).set(Array.from(found));
      const sorted=bridge.wasmDiscoveryDecisions?.(data,20,found.size);
      if (!sorted) throw new Error('AUTO_WASM_REQUIRED: function_order');
      starts=new BigUint64Array(sorted.buffer,sorted.byteOffset,found.size).slice();
    } else starts=new BigUint64Array();
  } else {
  const isBlocked = (c) => conditionalTargets.has(c.addr) || directBranchTargets.has(c.addr);
  const rdOf = (w) => w == null ? -1 : (w & 0x1f);
  const rnOf = (w) => w == null ? -1 : ((w >>> 5) & 0x1f);
  const rmOf = (w) => w == null ? -1 : ((w >>> 16) & 0x1f);
  const branchToKnown = (w, pc) => {
    if (w == null || !Words.isBranchImm(w) || relocatedBranchSites?.has(pc)) return false;
    const t = Words.branchImm26(w, pc);
    return t != null && (found.has(t) || dataCandidates.has(t));
  };

  const POST_RET_START_PAIRS = new Set([
    Words.KIND.MOVREG + ':' + Words.KIND.ADRP,
    Words.KIND.MOVIMM + ':' + Words.KIND.BRANCH,
    Words.KIND.BRANCH + ':' + Words.KIND.STORE,
    Words.KIND.MOVIMM + ':' + Words.KIND.RET,
    Words.KIND.STORE + ':' + Words.KIND.STORE,
    Words.KIND.ARITH + ':' + Words.KIND.CMP,
    Words.KIND.MOVREG + ':' + Words.KIND.MOVIMM,
  ]);
  for (const c of postRet) {
    if (found.size >= cap) break;
    const preIndexGlobalLookup = c.kind === Words.KIND.SHIFT && rdOf(c.word) === 8 && rnOf(c.word) === 0 &&
      c.nextKind === Words.KIND.ADRP && rdOf(c.nextWord) === 9 &&
      c.thirdKind === Words.KIND.ARITH && rdOf(c.thirdWord) === 9 && rnOf(c.thirdWord) === 9;
    /* A direct tail-call may legitimately target a separate leaf that happens
       to follow another RET. Conditional targets remain internal CFG evidence,
       but this register-constrained table-lookup prefix is safe even when some
       other function reaches it with an unconditional B. */
    if (preIndexGlobalLookup && !conditionalTargets.has(c.addr)) { found.add(c.addr); continue; }
    if (isBlocked(c)) continue;
    const strongFirst = POST_RET_START_KINDS.has(c.kind);
    const strongPair = c.nextKind != null && POST_RET_START_PAIRS.has(c.kind + ':' + c.nextKind);
    const mem = c.kind === Words.KIND.STORE ? Words.memoryAccess(c.word) : null;
    const objcSetterLeaf = c.nextKind === Words.KIND.RET && mem && mem.store &&
      !mem.pair && mem.base === 0 && mem.reg === 2;

    /* Additional measured tiny-leaf signatures. */
    const tinySetterChain = c.kind === Words.KIND.STORE && c.nextKind === Words.KIND.RET &&
      new Set([Words.KIND.LOAD, Words.KIND.ARITH, Words.KIND.MOVREG, Words.KIND.MOVIMM]).has(c.thirdKind);
    const arithConst = c.kind === Words.KIND.ARITH && c.nextKind === Words.KIND.MOVIMM;
    const movStoreLoad = c.kind === Words.KIND.MOVREG && c.nextKind === Words.KIND.STORE && c.thirdKind === Words.KIND.LOAD;
    const constConstTail = c.kind === Words.KIND.MOVIMM && c.nextKind === Words.KIND.MOVIMM &&
      c.thirdKind === Words.KIND.BRANCH;
    const condLeaf = c.kind === Words.KIND.CONDBR &&
      new Set([Words.KIND.ARITH, Words.KIND.STORE, Words.KIND.LOAD, Words.KIND.CONDBR]).has(c.nextKind);
    const cmpSelectRet = c.kind === Words.KIND.CMP && c.nextKind === Words.KIND.CSEL && c.thirdKind === Words.KIND.RET;
    const constStoreRet = c.kind === Words.KIND.MOVIMM && c.nextKind === Words.KIND.STORE && c.thirdKind === Words.KIND.RET;
    const trapBody = c.kind === Words.KIND.TRAP && c.nextKind === Words.KIND.TRAP && c.thirdKind === Words.KIND.TRAP;
    const storeConstStore = c.kind === Words.KIND.STORE && c.nextKind === Words.KIND.MOVIMM && c.thirdKind === Words.KIND.STORE;
    const cmpCondAdrp = c.kind === Words.KIND.CMP && c.nextKind === Words.KIND.CONDBR && c.thirdKind === Words.KIND.ADRP;
    /* Table lookup leaf: scale/index x0 into x8, materialize a global base in
       x9, then add the page offset. This is a common ABI shape for returning
       entries from parallel global tables without a stack frame. */
    const indexGlobalLookupPrefix = c.kind === Words.KIND.SHIFT && rdOf(c.word) === 8 && rnOf(c.word) === 0 &&
      c.nextKind === Words.KIND.ADRP && rdOf(c.nextWord) === 9 &&
      c.thirdKind === Words.KIND.ARITH && rdOf(c.thirdWord) === 9 && rnOf(c.thirdWord) === 9;

    if (!strongFirst && !strongPair && !objcSetterLeaf && !tinySetterChain && !arithConst &&
        !movStoreLoad && !constConstTail && !condLeaf && !cmpSelectRet && !constStoreRet && !trapBody &&
        !storeConstStore && !cmpCondAdrp && !indexGlobalLookupPrefix) continue;
    found.add(c.addr);
  }

  /*
   * An indirect `br xN` is a hard control-flow terminator.  Compilers commonly
   * place a one-instruction tail thunk (`b target`) immediately after such a
   * dispatch/thunk, followed by the next real function.  Do not accept every
   * indirect-branch fallthrough: switch tables also use `br`.  Requiring the
   * candidate itself to be an unconditional branch plus a plausible following
   * function-start kind keeps this narrow, and explicit branch targets remain
   * excluded by `isBlocked`.
   */
  const POST_INDIRECT_TAIL_NEXT = new Set([
    Words.KIND.STORE, Words.KIND.ADRP, Words.KIND.ARITH,
    Words.KIND.RET, Words.KIND.CMP, Words.KIND.MOVREG,
  ]);
  for (const c of postIndirectBranch) {
    if (found.size >= cap) break;
    const preMem = c.kind === Words.KIND.LOAD ? Words.memoryAccess(c.word) : null;
    const directTargetSafeMemArgs = preMem && preMem.load && preMem.reg === 1 && preMem.base === 1 &&
      c.nextKind === Words.KIND.ARITH && rdOf(c.nextWord) === 0 && rnOf(c.nextWord) === 0 &&
      c.thirdKind === Words.KIND.MOVIMM && rdOf(c.thirdWord) === 2;
    if (directTargetSafeMemArgs && !conditionalTargets.has(c.addr)) { found.add(c.addr); continue; }
    if (isBlocked(c)) continue;

    /* Virtual-dispatch forwarding thunk:
       ldp ...,obj,[x0,#off]; ldr fn,[obj,#off]; mov x0,obj; ...
       The first three instructions already establish the ABI dataflow; the
       eventual indirect branch is deliberately not required so the boundary
       can be recognized without extending the tiny candidate window. */
    const m0 = c.kind === Words.KIND.LOAD ? Words.memoryAccess(c.word) : null;
    const m1 = c.nextKind === Words.KIND.LOAD ? Words.memoryAccess(c.nextWord) : null;
    const virtualDispatchPrefix = m0 && m0.load && m0.pair && m0.base === 0 && m0.reg2 != null &&
      m1 && m1.load && m1.base === m0.reg2 &&
      c.thirdKind === Words.KIND.MOVREG && rdOf(c.thirdWord) === 0 && rmOf(c.thirdWord) === m0.reg2;

    /* Global dispatch-table thunk.  The ADRP destination is loaded through
       itself, then a separate non-indexed/self-indexed load supplies runtime
       state.  Excluding a self-indexed second load distinguishes this from an
       internal table-walk block observed after indirect dispatch. */
    const d = c.kind === Words.KIND.ADRP ? rdOf(c.word) : -1;
    const g1 = c.nextKind === Words.KIND.LOAD ? Words.memoryAccess(c.nextWord) : null;
    const g2 = c.thirdKind === Words.KIND.LOAD ? Words.memoryAccess(c.thirdWord) : null;
    const globalDispatchPrefix = d >= 0 && g1 && g1.load && g1.base === d && g1.reg === d &&
      g2 && g2.load && (!g2.indexed || g2.reg !== g2.base);

    if (virtualDispatchPrefix || globalDispatchPrefix) { found.add(c.addr); continue; }

    if (c.kind !== Words.KIND.BRANCH || c.word == null || !Words.isBranchImm(c.word)) continue;
    if (!POST_INDIRECT_TAIL_NEXT.has(c.nextKind)) continue;
    found.add(c.addr);
  }

  /* A trap/padding boundary is a very strong separator. */
  for (const c of postTrap) {
    if (found.size >= cap) break;
    if (isBlocked(c)) continue;
    if (c.kind === Words.KIND.ADRP || c.kind === Words.KIND.ARITH || c.kind === Words.KIND.STORE) found.add(c.addr);
  }

  /*
   * Boundaries after an unconditional tail branch. These patterns cover the
   * tiny getters, global-address wrappers and forwarding thunks generated by
   * Clang/Swift without turning ordinary branch targets into functions.
   */
  const ADRP_SAFE_THIRD = new Set([
    Words.KIND.BRANCH, Words.KIND.RET, Words.KIND.LOAD,
    Words.KIND.ADRP, Words.KIND.ARITH, Words.KIND.CMP,
  ]);
  for (const c of postBranch) {
    if (found.size >= cap) break;
    const preMem = (c.kind === Words.KIND.LOAD || c.kind === Words.KIND.STORE) ? Words.memoryAccess(c.word) : null;
    const directTargetSafeAddressArgs = c.kind === Words.KIND.ADRP && rdOf(c.word) === 1 &&
      c.nextKind === Words.KIND.ARITH && rdOf(c.nextWord) === 1 && rnOf(c.nextWord) === 1 &&
      c.thirdKind === Words.KIND.ARITH && rdOf(c.thirdWord) === 2 && rnOf(c.thirdWord) === 1;
    const directTargetSafeMemArgs = preMem && preMem.load && preMem.reg === 1 && preMem.base === 1 &&
      c.nextKind === Words.KIND.ARITH && rdOf(c.nextWord) === 0 && rnOf(c.nextWord) === 0 &&
      c.thirdKind === Words.KIND.MOVIMM && rdOf(c.thirdWord) === 2;
    if ((directTargetSafeAddressArgs || directTargetSafeMemArgs) && !conditionalTargets.has(c.addr)) {
      found.add(c.addr); continue;
    }
    if (isBlocked(c)) continue;
    let strong = false;
    const mem = preMem;

    /* ABI address-materialization wrapper prefix:
       adrp x1; add x1,x1,#off; add x2,x1,#off.  This is the compiler form for
       preparing two related pointer arguments before a tail helper call. */
    if (c.kind === Words.KIND.ADRP && rdOf(c.word) === 1 &&
        c.nextKind === Words.KIND.ARITH && rdOf(c.nextWord) === 1 && rnOf(c.nextWord) === 1 &&
        c.thirdKind === Words.KIND.ARITH && rdOf(c.thirdWord) === 2 && rnOf(c.thirdWord) === 1) strong = true;

    /* Small forwarding wrapper: load argument 1 through itself, adjust x0,
       materialize argument 2.  The following instruction is normally the tail
       branch, but these three ABI-constrained writes are sufficient evidence. */
    if (mem && mem.load && mem.reg === 1 && mem.base === 1 &&
        c.nextKind === Words.KIND.ARITH && rdOf(c.nextWord) === 0 && rnOf(c.nextWord) === 0 &&
        c.thirdKind === Words.KIND.MOVIMM && rdOf(c.thirdWord) === 2) strong = true;

    // ldr x0/w0, [x0,...] — canonical tiny getter / object forwarding leaf.
    if (c.kind === Words.KIND.LOAD && mem && mem.load && mem.base === 0 && mem.reg === 0) strong = true;
    if (c.kind === Words.KIND.RET) strong = true;
    if (c.kind === Words.KIND.MOVIMM && c.nextKind === Words.KIND.RET) strong = true;
    if (c.kind === Words.KIND.ADRP && c.nextKind === Words.KIND.ADRP) strong = true;

    if (c.kind === Words.KIND.ADRP && c.nextKind === Words.KIND.LOAD && ADRP_SAFE_THIRD.has(c.thirdKind)) strong = true;
    if (c.kind === Words.KIND.ADRP && c.nextKind === Words.KIND.STORE) {
      const m2 = Words.memoryAccess(c.nextWord);
      if (m2 && m2.base === rdOf(c.word)) strong = true;
    }
    /* Direct-ivar offset setter: adrp d; ldrsw d,[d,#off]; str x2,[x0,d]. */
    if (c.kind === Words.KIND.ADRP && c.nextKind === Words.KIND.LOAD && c.thirdKind === Words.KIND.STORE) {
      const d = rdOf(c.word);
      const m1 = Words.memoryAccess(c.nextWord), m2 = Words.memoryAccess(c.thirdWord);
      if (m1 && m1.load && m1.base === d && m1.reg === d &&
          m2 && m2.store && m2.base === 0 && m2.indexed) strong = true;
    }
    if (c.kind === Words.KIND.ADRP && c.nextKind === Words.KIND.ARITH &&
        rdOf(c.nextWord) === rdOf(c.word) && rnOf(c.nextWord) === rdOf(c.word)) {
      const d = rdOf(c.word);
      const m3 = (c.thirdKind === Words.KIND.LOAD || c.thirdKind === Words.KIND.STORE)
        ? Words.memoryAccess(c.thirdWord) : null;
      if ((c.thirdKind === Words.KIND.LOAD && m3 && m3.base === d) ||
          c.thirdKind === Words.KIND.MOVIMM ||
          c.thirdKind === Words.KIND.RET ||
          (c.thirdKind === Words.KIND.BRANCH && branchToKnown(c.thirdWord, c.addr + 8n))) strong = true;
    }
    if (c.kind === Words.KIND.ARITH &&
        ((rdOf(c.word) === 0 && rnOf(c.word) === 0) || c.nextKind === Words.KIND.CMP)) strong = true;
    /* Complete tiny leaves / wrapper prefixes that remain unambiguous even
       without a conventional prologue. */
    if (c.kind === Words.KIND.MOVREG && c.nextKind === Words.KIND.MOVREG && c.thirdKind === Words.KIND.ADRP) strong = true;
    /* ARC/ObjC offset setter wrapper: mov x1,x2; add x0,x0,#off; b helper. */
    if (c.kind === Words.KIND.MOVREG && rdOf(c.word) === 1 && rnOf(c.word) === 31 && rmOf(c.word) === 2 &&
        c.nextKind === Words.KIND.ARITH && rdOf(c.nextWord) === 0 && rnOf(c.nextWord) === 0 &&
        c.thirdKind === Words.KIND.BRANCH && c.thirdWord != null && Words.isBranchImm(c.thirdWord)) strong = true;
    if (c.kind === Words.KIND.LOAD && c.nextKind === Words.KIND.LOGIC && c.thirdKind === Words.KIND.RET) strong = true;
    if (c.kind === Words.KIND.LOAD && c.nextKind === Words.KIND.CMP && c.thirdKind === Words.KIND.CSEL) strong = true;
    if (c.kind === Words.KIND.CONDBR && c.nextKind === Words.KIND.STORE && c.thirdKind === Words.KIND.STORE) strong = true;

    /* Remaining zero-false-positive signatures measured after the broad rules.
       These are only accepted after an unconditional terminal branch and only
       when the address is not itself a branch target, so ordinary CFG blocks
       cannot satisfy them. */
    if (c.kind === Words.KIND.MOVIMM && c.nextKind === Words.KIND.BRANCH &&
        new Set([Words.KIND.STORE, Words.KIND.MOVREG]).has(c.thirdKind)) strong = true;
    if (c.kind === Words.KIND.LOAD && c.nextKind === Words.KIND.BRANCH && c.thirdKind === Words.KIND.ARITH) strong = true;
    if (c.kind === Words.KIND.ARITH && c.nextKind === Words.KIND.LOAD && c.thirdKind === Words.KIND.CMP) strong = true;
    if (c.kind === Words.KIND.MOVREG && c.nextKind === Words.KIND.LOAD && c.thirdKind === Words.KIND.ADRP) strong = true;

    if (c.kind === Words.KIND.LOAD && c.nextKind === Words.KIND.BRANCH && branchToKnown(c.nextWord, c.addr + 4n)) strong = true;
    if (c.kind === Words.KIND.LOAD && c.nextKind === Words.KIND.LOAD && c.thirdKind === Words.KIND.BRANCH &&
        branchToKnown(c.thirdWord, c.addr + 8n)) strong = true;
    if (c.kind === Words.KIND.LOAD && c.nextKind === Words.KIND.MOVREG && c.thirdKind === Words.KIND.BRANCH &&
        branchToKnown(c.thirdWord, c.addr + 8n)) strong = true;
    if (c.kind === Words.KIND.MOVREG && c.nextKind === Words.KIND.BRANCH && branchToKnown(c.nextWord, c.addr + 4n)) strong = true;
    if (c.kind === Words.KIND.ARITH && c.nextKind === Words.KIND.BRANCH && branchToKnown(c.nextWord, c.addr + 4n)) strong = true;

    /* ABI forwarding wrappers often materialize two explicit arguments and
       immediately tail-call. Requiring two constants keeps this at measured
       zero false positives on the corpus, unlike accepting every MOVIMM→B. */
    if (c.kind === Words.KIND.MOVIMM && c.nextKind === Words.KIND.MOVIMM && c.thirdKind === Words.KIND.BRANCH) {
      const d0 = rdOf(c.word), d1 = rdOf(c.nextWord);
      if ((d0 >= 2 && d0 <= 7) || (d1 >= 2 && d1 <= 7)) strong = true;
    }
    if (strong) found.add(c.addr);
  }

  /* noreturn calls (abort/assert/throw/stack_chk_fail) terminate the caller.
     A textbook prologue immediately after them is therefore a new function,
     unless control flow explicitly targets that address. */
  for (const a of postNoreturn) {
    if (found.size >= cap) break;
    if (!conditionalTargets.has(a) && !directBranchTargets.has(a)) found.add(a);
  }

  /* One-instruction tail thunks often form runs directly before a known start.
     Walk backwards to a fixed point so A: b X / B: b Y / C: real-body is
     recovered as three functions, while excluding any address used as an
     intra-function branch target. */
  let changed = true;
  while (changed && found.size < cap) {
    changed = false;
    for (const c of postBranch) {
      if (c.kind !== Words.KIND.BRANCH || isBlocked(c) || found.has(c.addr)) continue;
      if (!found.has(c.addr + 4n) && !dataCandidates.has(c.addr + 4n)) continue;
      found.add(c.addr); changed = true;
      if (found.size >= cap) break;
    }
  }

  /*
   * Add metadata-derived candidates after all stronger evidence has run.
   * If a binary contains a dense cohort of pointers to fallthrough labels after
   * indirect branches, those are switch/state-machine entries rather than
   * independent functions.  Crucially, a candidate confirmed by unwind data,
   * BL targets, prologues, or the tiny-function rules is already in `found` and
   * is never removed.  The cohort gate avoids changing ordinary vtables.
   */
  const suppressIndirectFallthrough = dataCandidates.size >= 1000 &&
    indirectFallthroughData.size >= 1000 &&
    (indirectFallthroughData.size / dataCandidates.size) >= 0.02;
  for (const a of dataCandidates) {
    if (found.size >= cap) break;
    if (suppressIndirectFallthrough && indirectFallthroughData.has(a) && !found.has(a)) continue;
    found.add(a);
  }

  const list = Array.from(found).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  starts = new BigUint64Array(list.length);
  for (let i = 0; i < list.length; i++) starts[i] = list[i];
  }
  const startCapHit = found.size >= cap;
  const capped = startCapHit || candidateBudgetHit || unwindMetadataTruncated || swiftMetadataTruncated || legacyMetadataTruncated;
  const truncationReason = candidateBudgetHit ? 'candidate-memory-budget' : startCapHit ? 'function-start-cap-reached' : unwindMetadataReason || swiftMetadataReason || legacyMetadataReason;
  return {
    starts, cancelled: false, capped, truncated: capped, complete: !capped, cap, truncationReason,
    completeness: {
      complete: !capped,
      reason: truncationReason,
      discovered: starts.length,
      cap,
      addressRange: { regionId, vmAddr: region.vmAddr, size: region.size, complete: !capped },
    },
    __transfer: [starts.buffer],
  };
}

function functionStartsForRegion(region) {
  if (!region) return [];
  for (const slice of slices || []) {
    if (!slice || !slice.functionStarts || !slice.functionStarts.length) continue;
    if ((slice.regions || []).some((r) => r && r.id === region.id)) return slice.functionStarts;
  }
  return [];
}

/* ── プログラム全体の索引（1 パスで作る） ───────────────────
 *
 * このツールの土台。セクションを 1 回だけ舐めて、
 *
 *   1. どの命令がどこを呼んでいるか（bl の辺）      → 呼び出しグラフ
 *   2. どの命令がどのアドレスを指しているか          → 文字列・データの参照元
 *   3. 語ごとの命令の種類                            → 関数ごとの統計（掛け算・store…）
 *
 * をまとめて取る。これがあると「文字列が近くにあるから関係ありそう」ではなく
 * 「この関数がこの文字列を参照し、この関数から呼ばれている」と言えるようになる。
 *
 * Capstone は通さない。逆アセンブルより桁違いに速いので、数十 MB でも一気に走る。
 */
async function scanProgram({ regionId, requestId, epoch, callLimit, refLimit, kindLimit, autoWasm = false, analysisPriority }, region = regions.get(regionId), entryKills = null, programRanges = null) {
  if (!region) throw new Error('Unknown region.');
  const background = analysisPriority === 'background';
  if (background) {
    await globalThis.HexScanCore?.indexCheckpoint?.(() => cancelled(requestId, epoch));
    if (cancelled(requestId, epoch)) return { cancelled:true, __transfer:[] };
  }
  const total = Number(region.size);
  const words = Math.floor(total / 4);
  const capOf=(value,hard)=>value==null?hard:Math.max(0,Math.min(hard,Math.floor(Number(value)||0)));
  const callCap=capOf(callLimit,MAX_EDGES), refCap=capOf(refLimit,MAX_REFS), kindCap=capOf(kindLimit,MAX_KIND_WORDS);

  const callInitial = Math.min(words, EDGES_INITIAL, callCap);
  const refInitial = Math.min(words, EDGES_INITIAL, refCap);
  let callFrom = new BigUint64Array(callInitial);
  let callTo = new BigUint64Array(callInitial);
  let refFrom = new BigUint64Array(refInitial);
  let refTo = new BigUint64Array(refInitial);
  let refKind = new Uint8Array(refInitial);
  const kinds = new Uint8Array(Math.min(words, kindCap));

  let nCalls = 0, nRefs = 0;
  let callsCapped = false, refsCapped = false;
  let memoryCapped = false;
  const lo = region.vmAddr, hi = region.vmAddr + region.size;
  const fnStarts = functionStartsForRegion(region);
  const slice = slices.find((s) => (s.regions || []).some((r) => r.id === regionId));
  const relocatedBranchSites = arm64ObjectBranchRelocationSites(slice?.info, region);
  // Only a production index requests canonical tags, even with zero string sections.
  const inlineStringRefFilter = programRanges !== null;
  const stringRanges = inlineStringRefFilter ? buildSortedStringRanges(programRanges) : null;
  const inlineCanonicalKinds = inlineStringRefFilter;
  const maybeYield = createYielder(16);

  const allocatedBytes = () => callFrom.byteLength + callTo.byteLength + refFrom.byteLength + refTo.byteLength + refKind.byteLength + kinds.byteLength;
  const canGrow = (temporaryBytes) => WORKER_BUDGET.withinProgramBudget(allocatedBytes(), temporaryBytes) && allocatedBytes() + temporaryBytes <= PROGRAM_INDEX_BUDGET_BYTES;
  const isHostLE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  let reusableBlockWords = null;

  // REG-WORKER-SCOPE (#1900, #2117): the loop prepass belongs to this
  // request, even when other scans yield before creating their provenance.
  const provenance = AddressProvenance.create({
    entryKills,
    words: Words,
    pairWindow: PAIR_WINDOW,
    functionStarts: fnStarts,
    rangeStart: region.vmAddr,
    rangeEnd: region.vmAddr + region.size,
  });
  const hasExternalBranchEntries = Boolean(
    provenance && typeof provenance.branchEntryCount === 'number'
      ? provenance.branchEntryCount > 0
      : (provenance && provenance.pendingEntries > 0)
  );
  const injectedEntryKills = (provenance && typeof provenance.entryKillsSnapshot === 'function')
    ? provenance.entryKillsSnapshot()
    : null;

  // Attempt C++/WASM single-pass streaming scan (falls back cleanly to JS when
  // HEX_ENGINE=js, unavailable, external branchEntries exist, or entryKills exceed WASM cap).
  let wasmSession = null;
  let wasmBridgeRef = null;
  if (words > 0 && !hasExternalBranchEntries) {
    try {
      const bridge = (typeof globalThis !== 'undefined' && globalThis.__HEX_ENGINE_BRIDGE__)
        || (typeof Words.initWasmBridge === 'function' ? await Words.initWasmBridge() : null);
      wasmBridgeRef = bridge || null;
      if (bridge && typeof bridge.wasmCreateArm64ProgramScanSession === 'function') {
        wasmSession = bridge.wasmCreateArm64ProgramScanSession({
          isolateIfBusy: autoWasm && !background,
          rangeStart: region.vmAddr,
          totalWords: words,
          functionStarts: fnStarts,
          entryKills: injectedEntryKills,
          canonicalKinds: inlineCanonicalKinds,
          tagMemWriteRefs: inlineStringRefFilter && stringRanges && stringRanges.length > 0,
        });
      }
    } catch {
      wasmSession = null;
    }
  }

  let index = 0;
  let pos = 0;
  if (autoWasm && words && !wasmSession) throw new Error('AUTO_WASM_REQUIRED: program_scan');
  let wasmFailed = false;
  let wasmFallbackReason = null;

  if (wasmSession) {
    const filterMemWriteStrings = inlineStringRefFilter && stringRanges && stringRanges.length > 0;
    try {
      while (pos < total) {
        if (background) await globalThis.HexScanCore?.indexCheckpoint?.(() => cancelled(requestId, epoch));
        if (cancelled(requestId, epoch)) return { cancelled: true, __transfer: [] };
        const want = Math.min(background ? (globalThis.HexScanCore?.INDEX_PAGE ?? STREAM_SCAN_BLOCK) : STREAM_SCAN_BLOCK, total - pos);
        const blk = await readScanBlock(region.fileOffset + BigInt(pos), want);
        if (blk.length < 4) break;
        const n = Math.floor(blk.length / 4);
        let blockWords;
        if (isHostLE && (blk.byteOffset & 3) === 0) {
          blockWords = new Uint32Array(blk.buffer, blk.byteOffset, n);
        } else {
          if (!reusableBlockWords || reusableBlockWords.length < n) {
            reusableBlockWords = new Uint32Array(n);
          }
          blockWords = reusableBlockWords.length === n ? reusableBlockWords : reusableBlockWords.subarray(0, n);
          const dv = new DataView(blk.buffer, blk.byteOffset, n * 4);
          for (let i = 0; i < n; i++) blockWords[i] = dv.getUint32(i * 4, true);
        }

        try {
          wasmSession.scanChunk(
            blockWords,
            n,
            (subKinds, subCallFrom, subCallTo, subCalls, subRefFrom, subRefTo, subRefKind, subRefs) => {
              const kindAvail = kinds.length - index;
              if (kindAvail > 0) {
                const copyKinds = Math.min(kindAvail, subKinds.length);
                kinds.set(new Uint8Array(subKinds.buffer, subKinds.byteOffset, copyKinds), index);
              }
              index += subKinds.length;

              // REG-MACHO-OBJECT-BRANCH26: the WASM byte scanner has no
              // relocation table. Ignore placeholder edges *by source site*
              // before charging them against the published call-edge budget.
              if (relocatedBranchSites) {
                for (let i = 0; i < subCalls && !callsCapped; i++) {
                  if (!relocatedBranchSites.has(subCallFrom[i])) addCall(subCallFrom[i], subCallTo[i]);
                }
              } else if (subCalls > 0 && !callsCapped) {
                const needCalls = nCalls + subCalls;
                while (callFrom.length < needCalls && growCalls()) { /* grow */ }
                const room = callFrom.length - nCalls;
                if (room >= subCalls) {
                  callFrom.set(new BigUint64Array(subCallFrom.buffer, subCallFrom.byteOffset, subCalls), nCalls);
                  callTo.set(new BigUint64Array(subCallTo.buffer, subCallTo.byteOffset, subCalls), nCalls);
                  nCalls += subCalls;
                } else {
                  if (room > 0) {
                    callFrom.set(new BigUint64Array(subCallFrom.buffer, subCallFrom.byteOffset, room), nCalls);
                    callTo.set(new BigUint64Array(subCallTo.buffer, subCallTo.byteOffset, room), nCalls);
                    nCalls += room;
                  }
                  callsCapped = memoryCapped = true;
                }
              }

              if (subRefs > 0 && !refsCapped) {
                if (!filterMemWriteStrings) {
                  const needRefs = nRefs + subRefs;
                  while (refFrom.length < needRefs && growRefs()) { /* grow */ }
                  const room = refFrom.length - nRefs;
                  if (room >= subRefs) {
                    refFrom.set(new BigUint64Array(subRefFrom.buffer, subRefFrom.byteOffset, subRefs), nRefs);
                    refTo.set(new BigUint64Array(subRefTo.buffer, subRefTo.byteOffset, subRefs), nRefs);
                    refKind.set(new Uint8Array(subRefKind.buffer, subRefKind.byteOffset, subRefs), nRefs);
                    nRefs += subRefs;
                  } else {
                    if (room > 0) {
                      refFrom.set(new BigUint64Array(subRefFrom.buffer, subRefFrom.byteOffset, room), nRefs);
                      refTo.set(new BigUint64Array(subRefTo.buffer, subRefTo.byteOffset, room), nRefs);
                      refKind.set(new Uint8Array(subRefKind.buffer, subRefKind.byteOffset, room), nRefs);
                      nRefs += room;
                    }
                    refsCapped = memoryCapped = true;
                  }
                } else {
                  for (let r = 0; r < subRefs; r++) {
                    const rawK = subRefKind[r];
                    const to = subRefTo[r];
                    if ((rawK & 0x80) !== 0 && inSortedRanges(to, stringRanges)) continue;
                    addRef(subRefFrom[r], to, rawK & 0x7f);
                    if (refsCapped) break;
                  }
                }
              }
            },
          );
        } catch (err) {
          if (autoWasm) throw new Error('AUTO_WASM_REQUIRED: program_scan', { cause:err });
          wasmFailed = true;
          wasmFallbackReason = errText(err);
          try {
            if (wasmBridgeRef && typeof wasmBridgeRef.recordFallback === 'function') {
              wasmBridgeRef.recordFallback('program_scan:scan_chunk_failed');
            }
          } catch (telErr) { if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn('[worker-legacy] fallback telemetry error:', errText(telErr)); }
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('[worker-legacy] WASM scanChunk failed, falling back to JS:', wasmFallbackReason);
          }
          break;
        }

        pos += n * 4;
        scanProgress(requestId, epoch, pos, total, nCalls + nRefs);
        await maybeYield();
      }
    } finally {
      wasmSession.dispose?.();
    }

    if (wasmFailed) {
      index = 0;
      pos = 0;
      nCalls = 0;
      nRefs = 0;
      callsCapped = false;
      refsCapped = false;
      memoryCapped = false;
      kinds.fill(0);
    }
  }

  if (!wasmSession || wasmFailed) {
    while (pos < total) {
      if (cancelled(requestId, epoch)) return { cancelled: true, __transfer: [] };
      const want = Math.min(STREAM_SCAN_BLOCK, total - pos);
      const blk = await readScanBlock(region.fileOffset + BigInt(pos), want);
      if (blk.length < 4) break;
      const n = Math.floor(blk.length / 4);
      const dv = new DataView(blk.buffer, blk.byteOffset, n * 4);
      let blockWords = null;
      let blockKinds = null;
      if (isHostLE && (blk.byteOffset & 3) === 0) {
        blockWords = new Uint32Array(blk.buffer, blk.byteOffset, n);
        if (n >= 64 && typeof Words.classifyWordsBatch === 'function') {
          blockKinds = Words.classifyWordsBatch(blockWords);
        }
      } else if (n >= 64 && typeof Words.classifyWordsBatch === 'function') {
        if (!reusableBlockWords || reusableBlockWords.length < n) {
          reusableBlockWords = new Uint32Array(n);
        }
        blockWords = reusableBlockWords.length === n ? reusableBlockWords : reusableBlockWords.subarray(0, n);
        for (let i = 0; i < n; i++) blockWords[i] = dv.getUint32(i * 4, true);
        blockKinds = Words.classifyWordsBatch(blockWords);
      }

      for (let i = 0; i < n; i++, index++) {
        const w = blockWords ? blockWords[i] : dv.getUint32(i * 4, true);
        const pc = region.vmAddr + BigInt(pos + i * 4);
        provenance.enter(pc, w);
        const kind = blockKinds ? blockKinds[i] : Words.classifyWord(w);
        if (index < kinds.length) kinds[index] = inlineCanonicalKinds ? canonicalProgramKind(w, kind) : kind;

        if (kind === Words.KIND.CALL || kind === Words.KIND.INDCALL) {
          if (kind === Words.KIND.CALL && !relocatedBranchSites?.has(pc)) {
            addCall(pc, Words.branchImm26(w, pc));
          }
          provenance.control(w, pc, kind);
          continue;
        }
        if (kind === Words.KIND.CONDBR || kind === Words.KIND.BRANCH ||
            kind === Words.KIND.RET || kind === Words.KIND.TRAP) {
          provenance.control(w, pc, kind);
          continue;
        }

        const rel = Words.pcRelTarget(w, pc);
        if (rel) {
          if (rel.reg === 31) continue; // ADR/ADRP XZR do not write SP.
          provenance.note(rel.reg, rel.value, index, !rel.page);
          if (!rel.page) addRef(pc, rel.value, 0);
          continue;
        }

        const pair = Words.pairedOffset(w);
        const full = pair ? provenance.resolvePair(pair, index) : null;
        if (full != null) {
          addRef(pc, full, pair.load ? 1 : pair.store ? 2 : 0);
          continue;
        }

        if (kind === Words.KIND.LITERAL) {
          const t = Words.literalTarget(w, pc);
          if (t != null) addRef(pc, t, 1);
          if (!Words.writesFpDestination(w, kind) && !Words.isPrefetchLiteral(w)) provenance.kill(w & 0x1f);
          continue;
        }

        const memWrite = Words.memoryAccess(w);
        if (memWrite) {
          const referenceWorthy = memWrite.pair === true || memWrite.rmw === true;
          const knownBase = referenceWorthy && !memWrite.indexed && memWrite.disp != null
            ? provenance.base(memWrite.base, index, { allowEntryFallback: true }) : null;
          if (knownBase != null) {
            const full = memWrite.mode === 'post' ? knownBase : knownBase + memWrite.disp;
            if (!inlineStringRefFilter || !inSortedRanges(BigInt.asUintN(64, full), stringRanges)) {
              addRef(pc, full, memWrite.rmw ? 3 : memWrite.load ? 1 : memWrite.store ? 2 : 0);
            }
          }
          if (memWrite.load && !memWrite.vector && !memWrite.prefetch) {
            provenance.kill(memWrite.reg);
            if (memWrite.pair && memWrite.reg2 != null) provenance.kill(memWrite.reg2);
          }
          if (memWrite.statusReg != null) provenance.kill(memWrite.statusReg);
          if (memWrite.mode === 'pre' || memWrite.mode === 'post') provenance.kill(memWrite.base);
          continue;
        }
        // REG-PAC-PROVENANCE (scan-parallel-equivalence.test.mjs):
        // ADRP X17; PACIA1716; LDR [X17,#8] cannot reference 0x5008.
        if (kind === Words.KIND.SYS) {
          const pacWords = /** @type {HexWordsGlobal & { pauthDestination(word: number): number }} */ (Words);
          const dest = pacWords.pauthDestination(w);
          if (dest < 31) provenance.kill(dest);
          continue;
        }
        if (Words.writesFpDestination(w, kind)) continue;
        if (WRITES_LOW_REG[kind] && !Words.isPrefetchLiteral(w)) provenance.kill(w & 0x1f);
      }

      pos += n * 4;
      scanProgress(requestId, epoch, pos, total, nCalls + nRefs);
      await maybeYield();
    }
  }

  const truncationReasons = [];
  if (callsCapped) truncationReasons.push('call-edge-memory-budget');
  if (refsCapped) truncationReasons.push('reference-memory-budget');
  if (kinds.length < words) truncationReasons.push('kind-stat-budget');
  const outCallFrom = nCalls === callFrom.length ? callFrom : callFrom.subarray(0, nCalls);
  const outCallTo = nCalls === callTo.length ? callTo : callTo.subarray(0, nCalls);
  const outRefFrom = nRefs === refFrom.length ? refFrom : refFrom.subarray(0, nRefs);
  const outRefTo = nRefs === refTo.length ? refTo : refTo.subarray(0, nRefs);
  const outRefKind = nRefs === refKind.length ? refKind : refKind.subarray(0, nRefs);
  const outKinds = kinds.length <= words ? kinds : kinds.slice(0, words);
  const result = {
    regionId,
    vmAddr: region.vmAddr,
    words,
    ...(wasmFailed ? { wasmFallback: true, wasmFallbackReason } : {}),
    callFrom:outCallFrom, callTo:outCallTo, callCount: nCalls,
    refFrom:outRefFrom, refTo:outRefTo, refKind:outRefKind, refCount: nRefs,
    kinds:outKinds,
    kindsCovered: Math.min(words, outKinds.length),
    callsCapped, refsCapped,
    cancelled: false,
    complete: truncationReasons.length === 0,
    truncated: truncationReasons.length > 0,
    truncationReason: truncationReasons[0] || null,
    completeness: { complete: truncationReasons.length === 0, reasons: truncationReasons, memoryBudgetBytes: PROGRAM_INDEX_BUDGET_BYTES, allocatedBytes: allocatedBytes() },
    __transfer: [outCallFrom.buffer, outCallTo.buffer, outRefFrom.buffer, outRefTo.buffer, outRefKind.buffer, outKinds.buffer],
  };
  return result;

  function addCall(pc, target) {
    if (target == null || callsCapped) return;
    if (nCalls === callFrom.length && !growCalls()) callsCapped = memoryCapped = true;
    if (nCalls < callFrom.length) { callFrom[nCalls] = pc; callTo[nCalls] = target; nCalls++; }
  }

  function addRef(pc, target, k) {
    if (target == null || refsCapped) return;
    void lo; void hi;
    if (nRefs === refFrom.length && !growRefs()) refsCapped = memoryCapped = true;
    if (nRefs < refFrom.length) {
      refFrom[nRefs] = pc; refTo[nRefs] = target; refKind[nRefs] = k; nRefs++;
    }
  }

  function growCalls() {
    const size = Math.min(Math.max(1, callFrom.length * 2), MAX_EDGES, callCap);
    if (size <= callFrom.length || !canGrow(size * 16)) return false;
    callFrom = grow64(callFrom, size);
    callTo = grow64(callTo, size);
    return true;
  }
  function growRefs() {
    const size = Math.min(Math.max(1, refFrom.length * 2), MAX_REFS, refCap);
    if (size <= refFrom.length || !canGrow(size * 17)) return false;
    refFrom = grow64(refFrom, size);
    refTo = grow64(refTo, size);
    const k = new Uint8Array(size);
    k.set(refKind);
    refKind = k;
    return true;
  }
}
function grow64(arr, size) {
  const out = new BigUint64Array(size);
  out.set(arr);
  return out;
}

/*
 * その命令が「下位 5 ビットのレジスタを書き換えるか」。
 *
 * 書き換えないものまで捨てると、adrp で組んだアドレスの追跡が途切れる（scanProgram 参照）。
 * 逆に書き換えるものを残すと、まったく別のアドレスをでっち上げる。どちらも実害があるので、
 * 迷うもの（分類できなかった OTHER）は「書き換えた」側に倒しておく。
 */
const WRITES_LOW_REG = (() => {
  const K = Words.KIND;
  const t = new Uint8Array(64).fill(1);
  for (const k of [K.NOP, K.CONDBR, K.CMP, K.BRANCH, K.CALL, K.INDCALL, K.RET,
    K.STORE, K.SYS, K.TRAP]) t[k] = 0;
  return t;
})();

/*
 * adrp と、その続きの add / ldr が、何命令まで離れていてよいか。
 *
 * コンパイラはこの 2 つを隣り合わせに出すのが普通だが、最適化で間に別の計算が
 * 何十命令も挟まることがある。8 命令で切っていたときは、データ参照の 4 割強を
 * 取りこぼしていた。長くしすぎると別の値を組み合わせてしまうので、
 * 実測（The Battle Cats）で適合率が落ちない上限を採る。
 */
const PAIR_WINDOW = Number.MAX_SAFE_INTEGER;


/* ── 値の「ふるまい」を全文走査で集める ─────────────────────
 *
 * ここが、名前も文字列も残っていないアプリのための入口。
 *
 * ゲーム本体が C++（Cocos2d-x / Unity）で書かれていると、Objective-C のクラス表には
 * 広告 SDK しか載らない。文字列も、文言がぜんぶ外部ファイルにあると 1 つも残らない。
 * 実際 The Battle Cats には「attack」も「攻撃」もバイナリ中に 1 文字も無い。
 * 名前で探すやり方は、ここで完全に行き止まりになる。
 *
 * それでも **ふるまいは残っている**。ゲームの数値には決まった形がある:
 *
 *     体力  … 別の値のぶんだけ減り、0 で止められ、また増える
 *     攻撃力 … 自分は変わらず、他のオブジェクトの体力を減らす「引く量」になる
 *     所持金 … 同じオブジェクトの中で、片方が増えて片方が減る
 *
 * この形は名前と違って消せない。消したら動かなくなるので。
 * だからここでは、命令の並びからその形だけを取り出す。
 *
 *     ldr w8, [x19, #0x2c]     ← 読む
 *     sub w8, w8, w9           ← 別の値のぶんだけ引く
 *     bic w8, w8, w8, asr #31  ← 0 未満にならないよう止める
 *     str w8, [x19, #0x2c]     ← 書き戻す
 *
 * これを 1 件の「出来事」として記録する。引く量 w9 がどこから来たかも一緒に。
 * Capstone は通さず、命令語のビットを直接読む（18 MB でも数秒で終わる）。
 */

/* 出来事の印（evFlags のビット） */
const SHAPE_DECREASE = 1;    // 減った
const SHAPE_INCREASE = 2;    // 増えた
const SHAPE_CLAMP    = 4;    // 0 で止めていた
const SHAPE_CROSS    = 8;    // 引く量が「別のオブジェクト」から来ている
const SHAPE_SCALED   = 16;   // 引く量が掛け算・割り算を通っている（倍率つき）
const SHAPE_ATOMIC_RMW = 32; // atomic read+write。方向を片側へ潰さず明示する

/* 引く量の出どころ（evAmtKind） */
const AMT_NONE = 0, AMT_FIELD = 1, AMT_IMM = 2, AMT_CALL = 3;

const MAX_SHAPE_EVENTS = 200_000;

async function scanValueShapes({ regionId, requestId, epoch, autoWasm }) {
  const region = regions.get(regionId);
  if (!region) throw new Error('Unknown region.');
  const total = Number(region.size);

  if (autoWasm) {
    const bridge = globalThis.__HEX_ENGINE_BRIDGE__ || await globalThis.Words.initWasmBridge?.();
    return globalThis.HexScanCore.scanValueShapesChunk({
      region, chunkStart: 0, chunkEnd: total, autoWasm: true, bridge,
      readBlock: (pos, length) => readRange(region.fileOffset + BigInt(pos), length),
      isCancelled: () => cancelled(requestId, epoch),
      onProgress: (done, all, count) => scanProgress(requestId, epoch, done, all, count),
    });
  }
  const evAddr = new BigUint64Array(MAX_SHAPE_EVENTS);
  const evDisp = new Int32Array(MAX_SHAPE_EVENTS);
  const evAmtDisp = new Int32Array(MAX_SHAPE_EVENTS);
  const evSize = new Uint8Array(MAX_SHAPE_EVENTS);
  const evFlags = new Uint8Array(MAX_SHAPE_EVENTS);
  const evAmtKind = new Uint8Array(MAX_SHAPE_EVENTS);
  const evSpan = new Int32Array(MAX_SHAPE_EVENTS);
  /*
   * 「引く量」の側の大きさと、その入れ物の大きさ。
   * 攻撃力はこちら側にしか現れないので、ここを持たないと
   * 攻撃力を容器の頭と取り違える（自分では 1 度も増減しないため）。
   */
  const evAmtSize = new Uint8Array(MAX_SHAPE_EVENTS);
  const evAmtSpan = new Int32Array(MAX_SHAPE_EVENTS);
  let n = 0;
  let capped = false;

  /*
   * そのオブジェクトが、どれくらい大きいものとして使われているか。
   *
   * これが要るのは、C++ のアプリでは +0x0 / +0x8 / +0x10 の増減が
   * 何千件も出てくるため。中身はほぼ std::vector の要素数や参照カウンタで、
   * ゲームの数値ではない。ところが「減って増えて 0 で止まる」形は同じなので、
   * ふるまいだけでは選り分けられない。
   *
   * 見分けがつくのは **入れ物の大きさ**。同じレジスタが +0x9f4 のような
   * 遠い場所にも使われているなら、それは何十個も値を持つゲームの構造体で、
   * 0x0〜0x18 しか触られないものは容器の頭でしかない。
   */
  const spanOf = new Int32Array(32);
  const noteSpan = (base, disp) => {
    if (base < 0 || base > 31) return;
    if (disp > spanOf[base]) spanOf[base] = disp;
  };

  /*
   * レジスタ 1 本ぶんの「今もっている値の由来」。
   *   base/disp … どのオブジェクトのどの位置から読んだか
   *   dir       … そこから増えたか減ったか
   *   amt*      … 増減の量がどこから来たか
   */
  const pBase = new Int8Array(32).fill(-1);      // -1 = 由来が分からない
  const pDisp = new Int32Array(32);
  const pSize = new Uint8Array(32);
  const pDir = new Int8Array(32);                // 0 なし / 1 増 / -1 減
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
    // 別のものを入れたのだから、それまでの「入れ物の大きさ」も引き継がない
    spanOf[r] = 0;
  };
  const forgetAll = () => { pBase.fill(-1); pAmtKind.fill(AMT_NONE); };
  const copy = (d, s) => {
    if (d === 31) return;
    if (d !== s) spanOf[d] = spanOf[s];
    pBase[d] = pBase[s]; pDisp[d] = pDisp[s]; pSize[d] = pSize[s];
    pDir[d] = pDir[s]; pClamp[d] = pClamp[s];
    pAmtKind[d] = pAmtKind[s]; pAmtBase[d] = pAmtBase[s];
    pAmtDisp[d] = pAmtDisp[s]; pAmtScaled[d] = pAmtScaled[s];
    pAmtSize[d] = pAmtSize[s]; pAmtSpan[d] = pAmtSpan[s];
  };
  /* 量をまだ持っていないときだけ書き込む（最初に見つけた出どころを採る）。 */
  const setAmount = (d, kind, base, disp, scaled, size, span) => {
    if (pAmtKind[d] !== AMT_NONE) return;
    pAmtKind[d] = kind; pAmtBase[d] = base == null ? -1 : base;
    pAmtDisp[d] = disp || 0; pAmtScaled[d] = scaled ? 1 : 0;
    pAmtSize[d] = size || 0; pAmtSpan[d] = span || 0;
  };

  const maybeYield = createYielder(16);
  let pos = 0;
  while (pos < total) {
    if (cancelled(requestId, epoch)) return { cancelled: true, __transfer: [] };
    const want = Math.min(STREAM_SCAN_BLOCK, total - pos);
    const blk = await readScanBlock(region.fileOffset + BigInt(pos), want);
    if (blk.length < 4) break;
    const words = Math.floor(blk.length / 4);
    const dv = new DataView(blk.buffer, blk.byteOffset, words * 4);

    for (let i = 0; i < words && n < MAX_SHAPE_EVENTS; i++) {
      const w = dv.getUint32(i * 4, true);

      /*
       * 呼び出しをまたいでも、x19〜x28 は呼ばれた側が元に戻す決まりになっている
       * （AAPCS64）。オブジェクトへのポインタはたいていそこに置かれるので、
       * ここを捨てずに残せるかどうかで、追える連鎖の長さがまるで変わる。
       */
      if (Words.isCallImm(w) || Words.isIndirectCall(w)) {
        for (let r = 0; r <= 18; r++) { pBase[r] = -1; spanOf[r] = 0; }
        forget(30); // REG-SHAPE-LR: BL/BLR replace LR with the return PC.
        pAmtKind[30] = AMT_NONE;
        pBase[0] = -1;
        // 戻り値は「呼んだ先で決まった量」。ダメージ計算はたいていこの形。
        pAmtKind[0] = AMT_NONE;
        copy(0, 0);
        pBase[0] = -1; pAmtKind[0] = AMT_CALL; pAmtBase[0] = -1; pAmtDisp[0] = 0;
        continue;
      }
      // 無条件分岐・復帰は前提が続かない。条件分岐は値が生きているので残す。
      if (Words.isBranchImm(w) || Words.isRet(w) || Words.isBr(w)) {
        forgetAll(); spanOf.fill(0); continue;
      }
      if (Words.isCondBranch(w)) continue;

      const mem = Words.memoryAccess(w);
      if (mem && !mem.indexed && mem.disp != null) {
        const d = Number(mem.disp);
        noteSpan(mem.base, d);

        // Pair transfers are retained by the decoder/field-access paths but are
        // not scalar value-shape events. Do not invent a one-register mutation.
        if (mem.pair && !mem.rmw) continue;

        if (mem.rmw) {
// RMW is simultaneously a memory read and write. Record a neutral
// atomic mutation event instead of routing it through the old
// load-else-store split, then preserve the old-memory result register.
evAddr[n] = region.vmAddr + BigInt(pos + i * 4);
evDisp[n] = d;
evSize[n] = mem.size;
evFlags[n] = SHAPE_ATOMIC_RMW;
evAmtKind[n] = AMT_NONE;
evAmtDisp[n] = 0;
evSpan[n] = spanOf[mem.base];
evAmtSize[n] = 0;
evAmtSpan[n] = 0;
n++;
if (n >= MAX_SHAPE_EVENTS) capped = true;

const r = mem.resultReg != null ? mem.resultReg : mem.reg;
if (r != null && r !== 31) {
  spanOf[r] = 0;
  pBase[r] = mem.base; pDisp[r] = d; pSize[r] = mem.size;
  pDir[r] = 0; pClamp[r] = 0;
  pAmtKind[r] = AMT_NONE; pAmtBase[r] = -1; pAmtDisp[r] = 0; pAmtScaled[r] = 0;
  pAmtSize[r] = 0; pAmtSpan[r] = 0;
}
continue;
        }

        if (mem.load || mem.prefetch) {
if (mem.load && !mem.vector && !mem.prefetch) {
  const r = mem.reg;
  if (r !== 31) {
    spanOf[r] = 0;
    pBase[r] = mem.base; pDisp[r] = d; pSize[r] = mem.size;
    pDir[r] = 0; pClamp[r] = 0;
    pAmtKind[r] = AMT_NONE; pAmtBase[r] = -1; pAmtDisp[r] = 0; pAmtScaled[r] = 0;
    pAmtSize[r] = 0; pAmtSpan[r] = 0;
  }
}
continue;
        }
        // Store-back: if the value returns to the same location, record the mutation.
        if (!mem.store || mem.vector) continue;
        const src = mem.reg;
        if (src < 31 && pBase[src] >= 0 && pDir[src] !== 0 &&
  pBase[src] === mem.base && pDisp[src] === d) {
let flags = pDir[src] > 0 ? SHAPE_INCREASE : SHAPE_DECREASE;
if (pClamp[src]) flags |= SHAPE_CLAMP;
if (pAmtScaled[src]) flags |= SHAPE_SCALED;
if (pAmtKind[src] === AMT_FIELD && pAmtBase[src] >= 0 && pAmtBase[src] !== mem.base) flags |= SHAPE_CROSS;
evAddr[n] = region.vmAddr + BigInt(pos + i * 4);
evDisp[n] = d;
evSize[n] = mem.size;
evFlags[n] = flags;
evAmtKind[n] = pAmtKind[src];
evAmtDisp[n] = pAmtKind[src] === AMT_FIELD ? pAmtDisp[src] : 0;
evSpan[n] = spanOf[mem.base];
evAmtSize[n] = pAmtSize[src];
evAmtSpan[n] = pAmtSpan[src];
n++;
if (n >= MAX_SHAPE_EVENTS) capped = true;
        }
        continue;
      }

      /* add / sub（レジスタどうし、シフト無し） */
      if (Words.masked(w, 0x1f200000) === 0x0b000000 && ((w >>> 10) & 0x3f) === 0) {
        const d = w & 31, a = (w >>> 5) & 31, m = (w >>> 16) & 31;
        const sub = ((w >>> 30) & 1) === 1;
        if (((w >>> 29) & 1) === 1 && d === 31) continue;      // cmp
        if (pBase[a] >= 0) {
          const amtKind = pBase[m] >= 0 ? AMT_FIELD : AMT_NONE;
          const amtBase = pBase[m] >= 0 ? pBase[m] : -1;
          const amtDisp = pBase[m] >= 0 ? pDisp[m] : 0;
          const scaled = pAmtScaled[m];
          copy(d, a);
          pDir[d] = sub ? -1 : 1;
          if (amtKind !== AMT_NONE) {
            setAmount(d, AMT_FIELD, amtBase, amtDisp, scaled, pSize[m], spanOf[amtBase]);
          }
          else if (pAmtKind[m] === AMT_CALL) setAmount(d, AMT_CALL, -1, 0, 0);
        } else forget(d);
        continue;
      }
      /* add / sub（即値） */
      if (Words.masked(w, 0x1f000000) === 0x11000000) {
        const d = w & 31, a = (w >>> 5) & 31;
        const sub = ((w >>> 30) & 1) === 1;
        if (((w >>> 29) & 1) === 1 && d === 31) continue;      // cmp
        if (pBase[a] >= 0) {
          const imm = ((w >>> 10) & 0xfff) << (((w >>> 22) & 1) ? 12 : 0);
          copy(d, a);
          pDir[d] = sub ? -1 : 1;
          setAmount(d, AMT_IMM, -1, imm, 0);
        } else forget(d);
        continue;
      }
      /* madd / msub — Wd = Wa ± Wn*Wm。倍率つきのダメージはこの形になる。 */
      if (Words.masked(w, 0x1f000000) === 0x1b000000 && ((w >>> 21) & 7) === 0) {
        const d = w & 31, nR = (w >>> 5) & 31, m = (w >>> 16) & 31, a = (w >>> 10) & 31;
        const sub = ((w >>> 15) & 1) === 1;
        if (a !== 31 && pBase[a] >= 0) {
          const src = pBase[nR] >= 0 ? nR : (pBase[m] >= 0 ? m : -1);
          copy(d, a);
          pDir[d] = sub ? -1 : 1;
          if (src >= 0) {
            setAmount(d, AMT_FIELD, pBase[src], pDisp[src], 1, pSize[src], spanOf[pBase[src]]);
          }
        } else forget(d);
        continue;
      }
      /* mul / sdiv / udiv / lsl … — 量に倍率が掛かる。由来は保つ。 */
      if (Words.isMultiply(w) || Words.isDivide(w) || Words.isShiftOp(w)) {
        const d = w & 31, a = (w >>> 5) & 31, m = (w >>> 16) & 31;
        const src = pBase[a] >= 0 ? a : (pBase[m] >= 0 ? m : -1);
        if (src >= 0) { copy(d, src); pAmtScaled[d] = 1; } else forget(d);
        continue;
      }
      /* bic Wd, Wn, Wn, asr #31 — 「0 未満にしない」の定番の書き方 */
      if (Words.masked(w, 0x1f200000) === 0x0a200000) {
        const d = w & 31, a = (w >>> 5) & 31, m = (w >>> 16) & 31;
        if (a === m && ((w >>> 22) & 3) === 2 && ((w >>> 10) & 0x3f) === 31 && pBase[a] >= 0) {
          copy(d, a); pClamp[d] = 1;
        } else forget(d);
        continue;
      }
      /* csel / csinc / csneg — 上限・下限で締める */
      if (Words.masked(w, 0x1fe00000) === 0x1a800000) {
        const d = w & 31, a = (w >>> 5) & 31, m = (w >>> 16) & 31;
        const src = pBase[a] >= 0 ? a : (pBase[m] >= 0 ? m : -1);
        if (src >= 0) { copy(d, src); pClamp[d] = 1; } else forget(d);
        continue;
      }
      /* mov Wd, Wn（orr Wd, wzr, Wn） */
      if (Words.masked(w, 0x7fe0ffe0) === 0x2a0003e0) {
        const d = w & 31, m = (w >>> 16) & 31;
        if (pBase[m] >= 0) copy(d, m); else forget(d);
        continue;
      }
      if (Words.isCompare(w) || Words.isNop(w)) continue;
      forget(w & 31);
    }

    pos += words * 4;
    scanProgress(requestId, epoch, pos, total, n);
    await maybeYield();
  }

  const addr = evAddr.slice(0, n), disp = evDisp.slice(0, n), size = evSize.slice(0, n);
  const flags = evFlags.slice(0, n), amtKind = evAmtKind.slice(0, n), amtDisp = evAmtDisp.slice(0, n);
  const span = evSpan.slice(0, n);
  const amtSize = evAmtSize.slice(0, n), amtSpan = evAmtSpan.slice(0, n);
  return {
    regionId, vmAddr: region.vmAddr, count: n, capped, cancelled: false,
    addr, disp, size, flags, amtKind, amtDisp, span, amtSize, amtSpan,
    __transfer: [addr.buffer, disp.buffer, size.buffer, flags.buffer,
      amtKind.buffer, amtDisp.buffer, span.buffer, amtSize.buffer, amtSpan.buffer],
  };
}

/* ── フィールドを触っている場所を探す ───────────────────────
 *
 * 「HP はどこで書き換えられているの？」に答えるための走査。
 *
 * Objective-C のクラス表から「HP は self の +0x20 にある 4 バイト」と分かったら、
 * あとは [xN, #0x20] の形でその大きさを読み書きしている命令を全部拾えばよい。
 * 文字列の参照と違って、これは**データそのものの居場所**を辿ることになる。
 *
 * ベースレジスタが本当に self かどうかまでは、ここでは判定しない
 * （それは呼び出し側が、その関数がどのクラスのメソッドかで絞る）。
 */
async function findFieldAccess({ regionId, offset, size, limit, offsets, requestId, epoch, autoWasm, fieldPacket }) {
  const region = regions.get(regionId);
  if (!region) throw new Error('Unknown region.');
  // C9-006 (scan-parallel-equivalence.test.mjs): reject negative limits
  // before a native argument error can surface as AUTO_WASM_REQUIRED.
  const requestedLimit = Number(limit);
  if (requestedLimit < 0) throw new RangeError('field-access-limit-negative');
  const cap = autoWasm ? 0 : Math.min(requestedLimit || 2000, 4000);
  const total = Number(region.size);

  /*
   * 複数の位置を 1 回の走査でまとめて調べられるようにしてある。
   * 「HP はこの値か、それともあの値か」を決めるとき、候補ごとに
   * セクションを舐め直すと数十 MB × 候補数になってしまうため。
   */
  const wanted = new Map();          // ずらし幅(string) -> {want, size, out}
  const list = Array.isArray(offsets) && offsets.length
    ? offsets
    : [{ offset, size }];
  for (const it of list) {
    if (it == null || it.offset == null) continue;
    const want = BigInt(it.offset);
    const key = want.toString();
    if (wanted.has(key)) continue;
    wanted.set(key, { want, size: Number(it.size) || 0, out: [] });
  }
  if (!wanted.size) return { results: [], groups: {}, cancelled: false, capped: false, complete: true };

  const bridge = globalThis.__HEX_ENGINE_BRIDGE__ || await globalThis.Words.initWasmBridge?.();
  const slots = autoWasm ? Array.from(wanted.values()) : null;
  const state = slots ? new Uint32Array(6 + 4 * slots.length) : null;
  // REG-FIELD-PACKET: keep per-hit records in their native layout across
  // postMessage. Only the consumer constructs public JS objects. The
  // opt-in wire leaves direct worker callers and manual mode untouched.
  const pages = autoWasm && fieldPacket === 1 ? [] : null;
  function packet(cancelled, capped, complete) {
    return { fieldPacket:1, keys:Array.from(wanted.keys()), vm:region.vmAddr,
      pages, cancelled, capped, complete, __transfer:pages.map(page => page.hits.buffer) };
  }
  function nativeQuery(words) {
    const rows = bridge?.wasmScanArm64FieldMatches?.(words, state, !!pages);
    if (!rows) throw new Error('AUTO_WASM_REQUIRED: fieldAccess');
    return rows;
  }
  if (state) {
    const values = new Float64Array(state.buffer);
    values[0] = requestedLimit;
    for (let i = 0; i < slots.length; i++) {
      const { want, size } = slots[i];
      values[3 + 2 * i] = size;
      // Never truncate a 64-bit request onto an unrelated displacement.
      state[8 + 4 * i] = BigInt.asIntN(32, want) === want ? Number(want) : 0x80000000;
    }
    nativeQuery(new Uint32Array());
  }
  const allFull = () => {
    if (state) return !!state[4];
    for (const s of wanted.values()) if (s.out.length < cap) return false;
    return true;
  };

  let found = 0;
  function collectAccess(byteOff, mem) {
    const hasPairElement = mem.pair && Number.isSafeInteger(mem.elementSize) && mem.elementSize > 0;
    const accessSize = hasPairElement ? mem.elementSize : mem.size;
    const baseDisp = mem.mode === 'post' ? 0 : Number(mem.disp);
    const disps = hasPairElement ? [baseDisp, baseDisp + mem.elementSize] : [baseDisp];

    const accessKinds = mem.rmw ? ['load', 'store'] : [mem.load ? 'load' : 'store'];
    for (let idx = 0; idx < disps.length; idx++) {
      const disp = disps[idx];
      const slot = wanted.get(disp.toString());
      if (!slot || slot.out.length >= cap) continue;
      // 大きさが分かっているなら、それも合わせる（別の変数を拾わないため）
      const elemMatches = accessSize === slot.size || (slot.size > 8 && accessSize === 8);
      const pairMatches = hasPairElement && idx === 0 && mem.size === slot.size;
      if (slot.size > 0 && !elemMatches && !pairMatches) continue;
      const matchedSize = (slot.size > 0 && pairMatches) ? mem.size : accessSize;
      for (const accessKind of accessKinds) {
        if (slot.out.length >= cap) break;
        slot.out.push({
          row: byteOff / 4,
          addr: region.vmAddr + BigInt(byteOff),
          kind: accessKind,
          base: mem.base,
          size: matchedSize,
          atomic: !!mem.atomic,
          rmw: !!mem.rmw,
        });
        found++;
      }
    }
  }
  function cancelledResult() {
    return pages ? packet(true, false, false)
      : { results: firstOf(), groups: groupsOf(), cancelled: true, capped: false, complete: false };
  }
  // REG-FIELD-STREAM (tests/scan-parallel-equivalence.test.mjs): a 6 MiB
  // pass used to evict every block needed by a repeat capped at 4 MiB.
  // Keep the prefix that fits the LRU, stream later windows without a
  // concatenation copy, and never bypass a virtual readRange source.
  const cacheBytes = state ? BLOCK_CACHE * BLOCK_BYTES - num(region.fileOffset) % BLOCK_BYTES : 0;
  let pos = 0;
  while (pos < total && !allFull()) {
    if (cancelled(requestId, epoch)) return cancelledResult();
    const wantBytes = Math.min(SCAN_BLOCK, total - pos);
    const reader = state && pos + wantBytes > cacheBytes ? readFieldWindow : readRange;
    const blk = await reader(region.fileOffset + BigInt(pos), wantBytes);
    // REG-FIELD-STREAM: cancellation during the last four bytes must
    // discard the pending hit even when there is no next loop iteration.
    if (state && cancelled(requestId, epoch)) return cancelledResult();
    if (blk.length < 4) break;
    const words = Math.floor(blk.length / 4);
    const bytes = blk.byteOffset % 4 ? blk.slice() : blk;
    const block = new Uint32Array(bytes.buffer, bytes.byteOffset, words);
    const step = bridge?.VALUE_SCAN_WORDS || words;
    for (let off = 0; off < words; off += step) {
      const part = block.subarray(off, off + step);
      if (state) {
        const rows = nativeQuery(part);
        if (pages) {
          if (rows.length) pages.push({ first:pos / 4 + off, hits:rows });
        } else for (let j = 0; j < rows.length; j += 3) {
          const byteOff = pos + (off + rows[j + 1]) * 4, flags = rows[j + 2];
          slots[rows[j]].out.push({
            row: byteOff / 4, addr: region.vmAddr + BigInt(byteOff),
            kind: flags & 256 ? 'load' : 'store', base: flags & 31, size: flags >>> 16,
            atomic: !!(flags & 1024), rmw: !!(flags & 512),
          });
        }
        found = state[2];
        if (state[4]) break;
        continue;
      }
      const events = bridge?.wasmScanArm64Values?.(part);
      if (events) {
        for (let j = 0; j < events.length; j += 4) {
          const disp = events[j+1], sizes = events[j+2], flags = events[j+3];
          const elementSize = sizes >>> 8;
          if (!elementSize && !wanted.has(String(disp))) continue;
          collectAccess(pos + (off + events[j]) * 4, {
            disp, size:sizes & 255, pair:elementSize > 0, elementSize, base:flags & 31,
            load:flags & 256, rmw:flags & 512, atomic:flags & 1024,
          });
        }
        continue;
      }
      for (let i = 0; i < part.length; ++i) {
        const w = part[i], kind = Words.classifyWord(w);
        if (kind !== Words.KIND.LOAD && kind !== Words.KIND.STORE && kind !== Words.KIND.ATOMIC) continue;
        const mem = Words.memoryAccess(w);
        if (mem && mem.disp != null && !mem.indexed) collectAccess(pos + (off + i) * 4, mem);
      }
    }
    pos += words * 4;
    scanProgress(requestId, epoch, pos, total, found);
    await yieldToQueue();
  }
  if (state && cancelled(requestId, epoch)) return cancelledResult();
  const capped = state ? !!state[5] : Array.from(wanted.values()).some((s) => s.out.length >= cap);
  const complete = pos >= total && !capped;
  if (pages) return packet(false, capped, complete);
  return { results: firstOf(), groups: groupsOf(), cancelled: false, capped, complete };

  function firstOf() {
    // 1 つだけ頼まれたとき用。これまでの呼び出し元がそのまま動くようにする。
    const first = wanted.values().next().value;
    return first ? first.out : [];
  }
  function groupsOf() {
    const out = {};
    for (const [key, slot] of wanted) out[key] = slot.out;
    return out;
  }
}

/* ── 文字列の抽出 ───────────────────────────────────────────── */

/*
 * 読める文字が min 文字以上続くところを拾う。
 *
 * 「読める」は ASCII だけではない。日本語のアプリの文言は UTF-8 で入っていて、
 * 1 文字が 3 バイトになる。バイトを 1 つずつ ASCII かどうかで見ていると、
 * 「攻撃」も「所持金」も 1 つ残らず落ちる — このツールがいちばん拾いたいものが、
 * まるごと消える。だから UTF-8 の並びとして正しいものは、そのまま文字として認める。
 */
const UTF8 = new TextDecoder('utf-8', { fatal: false });
const MAX_STRING_CHARS = 400;

/** Well-formed UTF-8 sequence length (RFC 3629): lead-byte second-byte
 * constraints included. 0 = invalid, -1 = truncated tail (more blocks needed). */
function utf8WellFormedLength(buf, i) {
  const c = buf[i];
  if (c < 0x80) return 1;
  let need = 0, lo = 0x80, hi = 0xbf;
  if (c >= 0xc2 && c <= 0xdf) need = 1;
  else if (c === 0xe0) { need = 2; lo = 0xa0; }
  else if ((c >= 0xe1 && c <= 0xec) || c === 0xee || c === 0xef) need = 2;
  else if (c === 0xed) { need = 2; hi = 0x9f; }
  else if (c === 0xf0) { need = 3; lo = 0x90; }
  else if (c >= 0xf1 && c <= 0xf3) need = 3;
  else if (c === 0xf4) { need = 3; hi = 0x8f; }
  else return 0;
  if (i + need >= buf.length) return -1;
  if (buf[i + 1] < lo || buf[i + 1] > hi) return 0;
  for (let k = 2; k <= need; k++) if ((buf[i + k] & 0xc0) !== 0x80) return 0;
  return need + 1;
}

/**
 * 「そこに置いてある 1 本の文字列」を読む。読めなければ空文字。
 *
 * scanStrings と同じ基準（UTF-8 として正しく、制御文字が混ざっていない）で
 * 判定する。ここが scanStrings とずれていると、「一覧には出るのに、
 * その文字列を参照している関数を開くと出てこない」という食い違いが起きる。
 */
function decodeUtf8Text(bytes) {
  if (!bytes || !bytes.length) return '';
  let n = 0;
  while (n < bytes.length) {
    const c = bytes[n];
    if (c < 0x80) {
      if (!((c >= 0x20 && c < 0x7f) || c === 9 || c === 10 || c === 13)) break;
      n += 1;
      continue;
    }
    const len = utf8WellFormedLength(bytes, n);
    if (len <= 0) break;
    n += len;
  }
  if (!n) return '';
  return UTF8.decode(bytes.subarray(0, n)).replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

/** @param {any} bytes @param {any} [opts] */
function scanUtf16Block(bytes, { minLength = 4, maxLength = MAX_STRING_CHARS, limit = STRINGS_LIMIT, utf16 = 'both', excludeRanges = null, interpreter = null, base = 0n } = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4 || utf16 === false) return [];
  const encodings = utf16 === 'only' || utf16 === 'le' || utf16 === 'utf16le' ? ['utf16le']
    : (utf16 === 'be' || utf16 === 'utf16be' ? ['utf16be'] : ['utf16le', 'utf16be']);
  return globalThis.HexStringScanCore.scanWideStrings(bytes, encodings, minLength, maxLength, limit,
    excludeRanges, interpreter, base, utf16 === 'only' ? 'only' : 'worker');
}

async function scanStrings(msg) {
  const region = regions.get(msg.regionId);
  if (!region) throw new Error('Unknown region.');
  // REG-ELF-LOAD-STRINGS (tests/reg-ui-unmapped-strings.test.mjs):
  // Preserve the classic worker's escaped minimum and block boundaries.
  // Alias samples have their own input, no paging and no progress events.
  const { min, autoWasm, requestId, epoch } = msg;
  const decodePrefix = async bytes => (await scanStringRegion(
    { min, utf16: false, autoWasm, requestId, epoch, limit: bytes.length },
    { vmAddr: 0n, size: bytes.length }, () => bytes, () => {},
  )).results;
  const filter = region.stringMetadataRanges ? await globalThis.HexElfStringWindows.interpreterFilter(region, decodePrefix) : null;
  const read = async (off, size) => {
    const offset = region.fileOffset + off;
    const bytes = await readRange(offset, size);
    return region.stringMetadataRanges
      ? globalThis.HexElfStringWindows.programStringWindow(region, offset, bytes)
      : bytes;
  };
  // REG-USTRING (tests/wide-text-plausibility.test.mjs): `only` reads UTF-16LE alone.
  const only = region.section === '__ustring' && msg.utf16 == null;
  return scanStringRegion(only ? { ...msg, utf16:'only' } : msg, region, read, scanProgress, filter);
}

async function scanStringRegion({
  min, limit, maxBytes = null, utf16, requestId, epoch, autoWasm = false, pageStart = null, pageSize = null,
}, region, read, progress, filter = null) {
  const minLen = Math.max(2, Number(min) || STRINGS_MIN);
  const cap = Math.min(Number(limit) || STRINGS_LIMIT, STRINGS_LIMIT);
  const regionBytes = Number(region.size);
  const rawMaxBytes = maxBytes == null ? regionBytes : Number(maxBytes);
  const total = Math.min(regionBytes, Math.max(0, Number.isFinite(rawMaxBytes) ? rawMaxBytes : regionBytes));
  const bridge = globalThis.__HEX_ENGINE_BRIDGE__ || await Words.initWasmBridge?.();
  const native = Number.isSafeInteger(total) && await bridge?.wasmScanWorkerStrings?.({
    pageStart, pageSize, partialInput:total < regionBytes,
    vmAddr:region.vmAddr, total:BigInt(total), blockSize:SCAN_BLOCK, min:minLen, cap, utf16,
    read, filter,
    cancelled:() => cancelled(requestId, epoch),
    progress:(done, hits) => progress(requestId, epoch, done, total, hits),
    yieldTask:yieldToQueue,
  });
  if (native) return native.cancelled ? native : {
    results:native.results, cancelled:false, capped:native.capped,
    ...(native.pageStart != null ? { pageStart:native.pageStart, scanLimitBytes:native.scanLimitBytes } : {}),
    truncationReason:native.capped ? 'result-limit' : native.scannedBytes < (native.scanLimitBytes ?? total)
      ? 'backend-partial' : total < regionBytes ? 'input-budget' : null,
    scannedBytes:native.scannedBytes, complete:native.scannedBytes >= regionBytes && !native.capped,
  };
  if (autoWasm) throw new Error('AUTO_WASM_REQUIRED: strings');
  const out = [];
  let pos = 0;                 // 次に読むファイル内の位置（region 先頭から）
  let runStart = -1;           // いま伸びている文字列の先頭
  let runBytes = [];
  let runDropped = 0;          // 表示budgetで保存できなかった run の残り bytes (#5381)

  const flush = () => {
    if (runStart >= 0 && runBytes.length) {
      // Keep the raw run's byte extent: the display text is a decoded,
      // control-escaped string whose .length is not an address span (#5698).
      const byteLength = runBytes.length + runDropped;
      const text = UTF8.decode(new Uint8Array(runBytes))
        .replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
      if (text.length >= minLen && !filter?.exclude(BigInt(runStart), byteLength, false)) {
        const entry = { addr: region.vmAddr + BigInt(runStart), offset: runStart, text, byteLength };
        if (runDropped > 0) entry.truncated = true;
        out.push(entry);
      }
    }
    runStart = -1;
    runBytes = [];
    runDropped = 0;
  };

  /** buf[i] から始まる UTF-8 の並びの長さ。文字として読めないなら 0。 */
  const utf8Len = (buf, i) => {
    const c = buf[i];
    if (c < 0x80) return (c >= 0x20 && c < 0x7f) || c === 9 || c === 10 || c === 13 ? 1 : 0;
    return utf8WellFormedLength(buf, i);
  };

  let carry = new Uint8Array(0);
  let carryAt = 0;
  while (pos < total && out.length < cap) {
    if (cancelled(requestId, epoch)) return { results: out, cancelled: true, capped: false, scannedBytes: pos, complete: false };
    const want = Math.min(SCAN_BLOCK, total - pos);
    const blk = await read(BigInt(pos), want);
    if (!blk.length) break;
    let buf = blk, baseOff = pos;
    if (carry.length) {
      buf = new Uint8Array(carry.length + blk.length);
      buf.set(carry, 0);
      buf.set(blk, carry.length);
      baseOff = carryAt;
    }
    const last = pos + blk.length >= total;
    const blockOutStart = out.length;
    const utf8Ranges = [];
    let blockRunStart = runStart >= 0 ? Math.max(0, runStart - baseOff) : -1;
    let i = 0;
    if (utf16 === 'only') {
      // REG-USTRING: end after a terminator, or in whole units when none is near.
      i = last ? buf.length : buf.length & ~1;
      let q = i;
      while (!last && q >= 2 && i - q < 1604 && (buf[q - 1] || buf[q - 2])) q -= 2;
      if (!last && q >= 2 && !buf[q - 1] && !buf[q - 2]) i = q;
      else if (!last && i >= 2 && (buf[i - 1] & 0xfc) === 0xd8) i -= 2;
    } else for (; i < buf.length; i++) {
      const n = utf8Len(buf, i);
      if (n === -1 && !last) break;                      // 途中で切れた。次の塊と合わせる
      if (n <= 0) {
        if (blockRunStart >= 0 && runBytes.length >= minLen) utf8Ranges.push([blockRunStart, i]);
        blockRunStart = -1;
        flush(); if (out.length >= cap) break; continue;
      }
      if (runStart < 0) { runStart = baseOff + i; runBytes = []; runDropped = 0; blockRunStart = i; }
      if (runDropped === 0 && runBytes.length + n <= MAX_STRING_CHARS * 4) {
        for (let k = 0; k < n; k++) runBytes.push(buf[i + k]);
      } else {
        runDropped += n;
      }
      i += n - 1;
    }
    if (blockRunStart >= 0 && runBytes.length >= minLen) utf8Ranges.push([blockRunStart, i]);
    if (utf16 !== false && out.length < cap && i >= 4) {
      const active = filter && baseOff < filter.end && baseOff + i > filter.start ? filter : null;
      const u16 = scanUtf16Block(buf.subarray(0, i), {
        minLength: minLen, maxLength: MAX_STRING_CHARS, limit: cap - out.length,
        utf16: utf16 ?? 'both', excludeRanges: utf16 === 'only' ? null : utf8Ranges, interpreter: active, base: BigInt(baseOff),
      });
      for (const hit of u16) {
        if (out.length >= cap) break;
        const text = hit.text.replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
        const off = baseOff + hit.offset;
        out.push({ addr: region.vmAddr + BigInt(off), offset: off, text, byteLength: hit.byteLength, encoding: hit.encoding });
      }
      if (u16.length && out.length > blockOutStart) {
        const tail = out.splice(blockOutStart).sort((a, b) => a.offset - b.offset);
        out.push(...tail);
      }
    }
    carry = i < buf.length ? buf.subarray(i) : new Uint8Array(0);
    carryAt = baseOff + i;
    pos += blk.length;
    progress(requestId, epoch, pos, total, out.length);
    await yieldToQueue();
  }
  // REG-INDEX-PAGE-IO: as in the WASM worker, never finish a broken run.
  if (pos >= total) flush();
  return {
    results: out.slice(0, cap), cancelled: false, capped: out.length >= cap,
    truncationReason: out.length >= cap ? 'result-limit' : pos < total ? 'backend-partial' : total < regionBytes ? 'input-budget' : null,
    scannedBytes: pos, complete: pos >= regionBytes && out.length < cap,
  };
}

/* ── 相互参照（どこからここを見ているか） ───────────────────── */

/*
 * capstone を通さず、4 バイトの語を直接読んで分岐先とアドレス生成を拾う。
 * 逆アセンブルより桁違いに速いので、数十 MB のセクションでも一気に走査できる。
 */
const wordTarget = Words.wordTarget;
const pcRelTarget = Words.pcRelTarget;
const pairedOffset = Words.pairedOffset;

function directXrefKind(kind) {
  // PR #10197: RETAASPPC #-4 (0x5500003f) uses PC-4 for authentication.
  // Keep that address out of branch xrefs (scan-parallel-equivalence.test.mjs).
  if (kind === Words.KIND.RET) return 'address';
  return kind === Words.KIND.LITERAL ? 'load' : 'branch';
}

/**
 * `target` を指している命令を region の中から探す。
 * 直接の分岐に加えて、adrp + add / adrp + ldr の 2 行組も解決する
 * （文字列やデータを「誰が使っているか」を追うにはこれが要る）。
 */
async function findXrefs({ regionId, target, limit, requestId, epoch }, region = regions.get(regionId), entryKills = null) {
  if (!region) throw new Error('Unknown region.');
  const want = BigInt(target);
  const cap = Math.min(Number(limit) || XREF_LIMIT, XREF_LIMIT);
  const total = Number(region.size);
  const out = [];

  const provenance = AddressProvenance.create({
    entryKills,
    words: Words,
    pairWindow: PAIR_WINDOW,
    functionStarts: functionStartsForRegion(region),
    rangeStart: region.vmAddr,
    rangeEnd: region.vmAddr + region.size,
  });
  let index = 0;

  let pos = 0;
  while (pos < total && out.length < cap) {
    if (cancelled(requestId, epoch)) return { results: out, cancelled: true, capped: false };
    const wantBytes = Math.min(SCAN_BLOCK, total - pos);
    const blk = await readRange(region.fileOffset + BigInt(pos), wantBytes);
    if (blk.length < 4) break;
    const words = Math.floor(blk.length / 4);
    const dv = new DataView(blk.buffer, blk.byteOffset, words * 4);
    for (let i = 0; i < words; i++, index++) {
      const w = dv.getUint32(i * 4, true);
      const byteOff = pos + i * 4;
      const pc = region.vmAddr + BigInt(byteOff);
      provenance.enter(pc, w);

      const kind = Words.classifyWord(w);
      const direct = wordTarget(w, pc);
      if (direct !== null && direct === want) {
        out.push({ row: byteOff / 4, addr: pc, kind: directXrefKind(kind) });
        if (out.length >= cap) break;
      }
      if (kind === Words.KIND.CALL || kind === Words.KIND.INDCALL ||
          kind === Words.KIND.CONDBR || kind === Words.KIND.BRANCH ||
          kind === Words.KIND.RET || kind === Words.KIND.TRAP) {
        provenance.control(w, pc, kind);
        continue;
      }
      const rel = pcRelTarget(w, pc);
      if (rel) {
        provenance.note(rel.reg, rel.value, index, !rel.page);
        if (!rel.page && rel.value === want) {
          out.push({ row: byteOff / 4, addr: pc, kind: 'address' });
          if (out.length >= cap) break;
        }
        continue;
      }
      const pair = pairedOffset(w);
      const full = pair ? provenance.resolvePair(pair, index) : null;
      if (full != null) {
        if (full === want) {
          out.push({
            row: byteOff / 4, addr: pc,
            kind: pair.load ? 'load' : pair.store ? 'store' : 'address',
          });
          if (out.length >= cap) break;
        }
        continue;
      }
      const memWrite = Words.memoryAccess(w);
      if (memWrite) {
        // REG-LOOP-FIRST-ADD: a rejected PRFM pair must not reappear as
        // a store through the generic memory route (scan-parallel-equivalence).
        const knownBase = !pair && !memWrite.indexed && memWrite.disp != null
          ? provenance.base(memWrite.base, index, { allowEntryFallback: true }) : null;
        if (knownBase != null) {
          const full = memWrite.mode === 'post' ? knownBase : knownBase + memWrite.disp;
          if (full === want) {
            out.push({ row: byteOff / 4, addr: pc, kind: memWrite.rmw ? 'rmw' : memWrite.load ? 'load' : 'store' });
            if (out.length >= cap) break;
          }
        }
        if (memWrite.load && !memWrite.vector && !memWrite.prefetch) {
          provenance.kill(memWrite.reg);
          if (memWrite.pair && memWrite.reg2 != null) provenance.kill(memWrite.reg2);
        }
        if (memWrite.statusReg != null) provenance.kill(memWrite.statusReg);
        if (memWrite.mode === 'pre' || memWrite.mode === 'post') provenance.kill(memWrite.base);
        continue;
      }
      if (Words.writesFpDestination(w, kind)) continue;
      if (WRITES_LOW_REG[kind] && !Words.isPrefetchLiteral(w)) provenance.kill(w & 0x1f);
    }
    pos += words * 4;
    scanProgress(requestId, epoch, pos, total, out.length);
    await yieldToQueue();
  }
  return { results: out, cancelled: false, capped: out.length >= cap };
}

/* ── 任意のアドレスを読む ───────────────────────────────────── */

/** 仮想アドレス → ファイル内の位置。見つからなければ null。 */
function isNonAllocableRegion(region) {
  if (!region) return true;
  if (region.alloc === true) return false;
  if (region.alloc === false || region.source === 'unmapped-section') return true;
  if (region.source === 'section-header' && region.flags != null) {
    return (BigInt(region.flags) & 0x2n) === 0n;
  }
  if (region.kind === 'section' && region.read === false && region.write === false && region.exec === false) {
    return true;
  }
  if (region.kind === 'section' && BigInt(region.vmAddr ?? 0) === 0n
    && region.read !== true && region.write !== true && region.exec !== true) {
    const name = String(region.section || region.name || '');
    if (/^\.(?:symtab|strtab|shstrtab|comment|debug(?:_|$)|gnu_debug|note\.)/i.test(name)) {
      return true;
    }
  }
  return false;
}

function vmToFile(addr) {
  for (const r of regions.values()) {
    if (r.id === 'raw' || r.zerofill) continue;
    if (isNonAllocableRegion(r)) continue;
    if (addr >= r.vmAddr && addr < r.vmAddr + r.size) {
      return { offset: r.fileOffset + (addr - r.vmAddr), region: r };
    }
  }
  return null;
}

/**
 * アドレスの中身を読む。text: true なら 0 で終わる文字列として解釈する。
 * 「adrp + add で作ったアドレスに何があるか」を見せるために使う。
 */
async function readAtAddress({ addr, len, text }) {
  if (addr == null || typeof addr === 'boolean' || (typeof addr === 'string' && !addr.trim())) return { found: false };
  const at = BigInt(addr);
  const hit = vmToFile(at);
  if (!hit) return { found: false };
  // REG-T3-LEGACY-READ (tests/macho-large-image-metadata.test.mjs):
  // at EOF-2 a four-byte Mach-O read returns two bytes and a range-end
  // gap. Measure the returned bytes even if the region extends past EOF.
  const rawLen = len == null ? 256 : Number(len);
  const requestedBytes = Math.max(0, Number.isFinite(rawLen) ? Math.floor(rawLen) : 256);
  const max = Math.min(requestedBytes, 1 << 20);
  const avail = Number(hit.region.vmAddr + hit.region.size - at);
  const bytes = await readRange(hit.offset, Math.min(max, avail));
  const result = {
    found: true,
    region: hit.region.name,
    fileOffset: hit.offset,
    bytes: new Uint8Array(bytes),
    requestedBytes, complete: bytes.length === requestedBytes, truncated: bytes.length < requestedBytes,
    truncationReason: bytes.length < max ? 'range-end' : bytes.length < requestedBytes ? 'read-limit' : null,
  };
  if (text) {
    /*
     * ASCII だけを文字列として認めていたころ、日本語のアプリでは
     * 参照している文言がほぼ全部「文字列ではない」として捨てられていた。
     *
     *   「攻撃力アップ:%d 基ダ×(100+%d)÷100」  → 1 バイト目が 0xE6 → 捨てる
     *
     * この 1 行のせいで、開発者が計算式そのものを書き残している関数を
     * 「参照している文言はありません」と説明していた。UTF-8 として読む。
     */
    const end = result.bytes.indexOf(0);
    const body = end >= 0 ? result.bytes.subarray(0, end) : result.bytes;
    result.text = decodeUtf8Text(body);
    // Distinguish a true 0-char NUL-terminated string (end === 0) from non-printable binary
    // bytes before the first NUL that decodeUtf8Text() rejected to empty string.
    result.terminated = end >= 0 && (end === 0 || result.text.length > 0);
  }
  result.__transfer = [result.bytes.buffer];
  return result;
}

function getScanMeta({ regionId }, programRanges = null) {
  const region = regions.get(regionId);
  if (!region) throw new Error('Unknown region.');
  const vmAddr = BigInt(region.vmAddr);
  const size = BigInt(region.size);
  const fileOffset = BigInt(region.fileOffset);
  const end = vmAddr + size;
  const rawStarts = Array.from(functionStartsForRegion(region) || [], (value) => {
    try { return typeof value === 'bigint' ? value : BigInt(value); } catch { return null; }
  }).filter((value) => value != null && value >= vmAddr && value < end)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const functionStarts = new BigUint64Array(rawStarts.length);
  for (let i = 0; i < rawStarts.length; i++) functionStarts[i] = rawStarts[i];
  const stringRanges = programRanges === null ? [] : buildSortedStringRanges(programRanges);
  return {
    region: {
      id: region.id,
      fileOffset,
      vmAddr,
      size,
      section: region.section || '',
      segment: region.segment || '',
    },
    functionStarts,
    stringRanges,
    hasDataInCode: Boolean(region?.dataInCode?.length),
    hasObjectBranchRelocations: !!arm64ObjectBranchRelocationSites(
      slices.find((s) => (s.regions || []).some((r) => r.id === regionId))?.info,
      region,
    ),
    __transfer: [functionStarts.buffer],
  };
}

const COVERAGE_AARCH64_NOP = 0xd503201f;
const COVERAGE_ORACLE_CHUNK_BYTES = 256 * 1024;

async function classifyExecutableCoverage({ gaps, regionIds, endian = 'little', requestId, epoch, analysisPriority }) {
  // REG-INDEX-COVERAGE (scan-parallel-equivalence.test.mjs): foreground
  // gap reads keep their streaming size and cannot wait for index resume.
  const background = analysisPriority === 'background';
  const blockSize = background ? (globalThis.HexScanCore?.INDEX_PAGE ?? STREAM_SCAN_BLOCK) : STREAM_SCAN_BLOCK;
  const spans = [];
  const isBigEndian = endian === 'big';
  const useScoped = Array.isArray(regionIds) && regionIds.length > 0;
  let scopedRegions = null;
  if (useScoped) {
    scopedRegions = [];
    for (const id of regionIds) {
      const r = regions.get(id);
      if (!r || r.id === 'raw' || r.zerofill || !(r.size > 0n)) continue;
      scopedRegions.push(r);
    }
    scopedRegions.sort((a, b) => (a.vmAddr < b.vmAddr ? -1 : a.vmAddr > b.vmAddr ? 1 : 0));
  }

  const resolveAt = (addr) => {
    if (scopedRegions) {
      for (let i = 0; i < scopedRegions.length; i++) {
        const r = scopedRegions[i];
        if (addr >= r.vmAddr && addr < r.vmAddr + r.size) {
          return { offset: r.fileOffset + (addr - r.vmAddr), region: r };
        }
      }
      return null;
    }
    return vmToFile(addr);
  };

  const nextRegionStartAfter = (addr) => {
    let best = null;
    const iter = scopedRegions || regions.values();
    for (const r of iter) {
      if (!r || r.id === 'raw' || r.zerofill || !(r.size > 0n)) continue;
      if (r.vmAddr > addr && (best == null || r.vmAddr < best)) best = r.vmAddr;
    }
    return best;
  };

  const appendSpan = (start, end, klass) => {
    if (end <= start) return;
    const last = spans[spans.length - 1];
    if (last && last.class === klass && last.end === start) last.end = end;
    else spans.push({ start, end, class: klass });
  };

  const readWord4 = (bytes, offset) => {
    if (isBigEndian) {
      return (((bytes[offset] << 24) >>> 0) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    }
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | ((bytes[offset + 3] << 24) >>> 0)) >>> 0;
  };

  const classifySliceWords = (bytes, baseOffset, length, startVm) => {
    for (let off = 0; off + 4 <= length; off += 4) {
      const word = readWord4(bytes, baseOffset + off);
      const wordStart = startVm + BigInt(off);
      appendSpan(wordStart, wordStart + 4n, (word === 0 || word === COVERAGE_AARCH64_NOP) ? 'padding' : 'unknown');
    }
  };

  const maybeYield = createYielder(16);

  for (const gap of gaps || []) {
    if (!gap) continue;
    const gapStart = typeof gap.start === 'bigint' ? gap.start : BigInt(gap.start);
    const gapEnd = typeof gap.end === 'bigint' ? gap.end : BigInt(gap.end);
    if (gapEnd <= gapStart) continue;

    const alignedStart = (gapStart + 3n) & ~3n;
    const alignedEnd = gapEnd & ~3n;

    if (alignedStart > alignedEnd) {
      appendSpan(gapStart, gapEnd, 'unknown');
      continue;
    }

    if (gapStart < alignedStart) {
      appendSpan(gapStart, alignedStart, 'unknown');
    }

    let cursor = alignedStart;
    while (cursor < alignedEnd) {
      if (background) await globalThis.HexScanCore?.indexCheckpoint?.(() => cancelled(requestId, epoch));
      if (cancelled(requestId, epoch)) return { spans, cancelled: true };
      const hit = resolveAt(cursor);
      if (!hit) {
        const nextStart = nextRegionStartAfter(cursor);
        const nextAligned = nextStart != null && nextStart > cursor
          ? minBigInt(alignedEnd, (nextStart + 3n) & ~3n)
          : alignedEnd;
        appendSpan(cursor, nextAligned, 'unknown');
        cursor = nextAligned;
        continue;
      }

      const regionEnd = hit.region.vmAddr + hit.region.size;
      const availEnd = minBigInt(alignedEnd, regionEnd);
      const availBytes = availEnd - cursor;

      if (availBytes >= 4n) {
        const alignedSubEnd = availEnd - (availBytes & 3n);
        const take = Math.min(blockSize, Number(alignedSubEnd - cursor));
        const blk = await readScanBlock(hit.offset, take);
        if (blk.length === take) {
          classifySliceWords(blk, 0, take, cursor);
        } else {
          for (let subOff = 0; subOff < take; subOff += COVERAGE_ORACLE_CHUNK_BYTES) {
            const subLen = Math.min(COVERAGE_ORACLE_CHUNK_BYTES, take - subOff);
            const subVm = cursor + BigInt(subOff);
            if (subOff + subLen <= blk.length) {
              classifySliceWords(blk, subOff, subLen, subVm);
            } else {
              appendSpan(subVm, subVm + BigInt(subLen), 'unknown');
            }
          }
        }
        cursor += BigInt(take);
      } else {
        const stitched = new Uint8Array(4);
        let got = 0;
        let stitchCursor = cursor;
        while (got < 4) {
          const sh = resolveAt(stitchCursor);
          if (!sh) break;
          const shAvail = Number(minBigInt(BigInt(4 - got), sh.region.vmAddr + sh.region.size - stitchCursor));
          if (shAvail <= 0) break;
          const part = await readScanBlock(sh.offset, shAvail);
          if (part.length < shAvail) break;
          stitched.set(part, got);
          got += shAvail;
          stitchCursor += BigInt(shAvail);
        }
        if (got === 4) {
          const word = readWord4(stitched, 0);
          appendSpan(cursor, cursor + 4n, (word === 0 || word === COVERAGE_AARCH64_NOP) ? 'padding' : 'unknown');
        } else {
          appendSpan(cursor, cursor + 4n, 'unknown');
        }
        cursor += 4n;
      }
      await maybeYield();
    }

    if (alignedEnd < gapEnd) {
      appendSpan(alignedEnd, gapEnd, 'unknown');
    }
  }

  return { spans, cancelled: false };
}

/* ── search ─────────────────────────────────────────────────── */

function compileLegacyBytePattern(pattern, mask, foldAscii) {
  const length = pattern && pattern.length;
  if (!Number.isInteger(length) || length < 3 || length > 4096) return null;
  const lowerByte = (b) => (b >= 65 && b <= 90 ? b + 32 : b);
  const expected = new Uint8Array(length);
  const masks = foldAscii ? null : new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    const pb = pattern[i];
    if (typeof pb !== 'number' || !Number.isInteger(pb) || pb < 0 || pb > 255) return null;
    expected[i] = foldAscii ? lowerByte(pb) : pb;
    if (masks) {
      const mb = mask && mask[i];
      if (typeof mb !== 'number' || !Number.isInteger(mb) || mb < 0 || mb > 255) return null;
      masks[i] = mb;
    }
  }
  if (masks) {
    let allZero = true;
    for (let i = 0; i < length; i++) if (masks[i] !== 0) { allZero = false; break; }
    if (allZero) {
      let matches = true;
      for (let i = 0; i < length; i++) if (expected[i] !== 0) { matches = false; break; }
      return { find(bytes, from) { return matches && from <= bytes.length - length ? from : -1; } };
    }
  }
  const skip = new Uint32Array(256);
  skip.fill(length);
  for (let i = 0; i < length - 1; i++) {
    const distance = length - 1 - i;
    if (!masks || masks[i] === 255) skip[expected[i]] = distance;
    else {
      const m = masks[i], e = expected[i];
      for (let byte = 0; byte < 256; byte++) if ((byte & m) === e) skip[byte] = distance;
    }
  }
  return {
    find(bytes, from) {
      const last = length - 1;
      const end = bytes.length - length;
      for (let at = from; at <= end;) {
        const tail = foldAscii ? lowerByte(bytes[at + last]) : bytes[at + last];
        let idx = last;
        for (; idx >= 0; idx--) {
          const actual = foldAscii ? lowerByte(bytes[at + idx]) : bytes[at + idx];
          if (masks ? (actual & masks[idx]) !== expected[idx] : actual !== expected[idx]) break;
        }
        if (idx < 0) return at;
        at += skip[tail];
      }
      return -1;
    },
  };
}

// #10273 (audit-9993-legacy-worker): the same printed instruction may
// have padded columns, tabs or no spaces after commas. Keep word boundaries,
// in particular the space between a mnemonic and a register.
function instructionSearchText(text) {
  return text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/ ?([,\[\]]) ?/g, '$1');
}

// REG-ASM-COPY (audit-9993-legacy-worker): copied rows can include
// address and byte columns and the inspector's decimal annotation.
function copiedInstruction(text) {
  return text.trim().replace(/^(?:0x[\da-f]{1,16}|[\da-f]{8,16}):?\s+(?:(?:[\da-f]{2}\s+){4})?(?=[a-z])/i, '')
    .replace(/\s*;.*$/s, '').replace(/(#-?0x[\da-f]+)\s*\(-?\d+\)/gi, '$1');
}

function decimalImmediates(text) {
  return text.replace(/#(-?)(0x[\da-f]{1,16})\b/gi, (_, sign, value) => '#' + sign + BigInt(value).toString());
}

// A search of millions of rows should not have to format them all over
// again to display the same page. Keep just one bounded page per worker.
// The key is the actual region object, replaced on registration/open.
let lastInstructionPage = null;

async function runSearch({ regionId, kind, query, hex, number, from, requestId, epoch, autoWasm }) {
  const region = regions.get(regionId);
  if (!region) throw new Error('Unknown region.');
  const results = [];
  const total = Number(region.size);
  const rawFrom = Number(from ?? 0);
  const startByte = Math.max(0, Math.min(total, Number.isFinite(rawFrom) ? Math.trunc(rawFrom) : 0));
  let scanned = 0;
  let capped = false;

  if (kind === 'num') {
    const bridge = globalThis.__HEX_ENGINE_BRIDGE__ || await Words.initWasmBridge?.();
    if (!bridge?.searchWorkerNumbers) throw new Error('Number search unavailable');
    // A MOVK-shaped literal (0x72aa5000) must not extend the preceding
    // MOVZ. Give the scanner whole intervals, not a lookup for every word.
    const slice = region.exec && slices.find(s => s.info?.dataInCode && s.regions?.some(r => r.id === regionId));
    let searchRegion = region;
    if (slice) {
      const { dataInCodeRanges } = await readSliceDataInCode(slice);
      const dataInCode = [...(region.dataInCode || [])];
      for (const [start, end] of dataInCodeRanges) {
        if (end > region.vmAddr && start < region.vmAddr + region.size) dataInCode.push({address:start, length:end - start});
      }
      searchRegion = { ...region, dataInCode };
    }
    return bridge.searchWorkerNumbers({
      region:searchRegion, number, autoWasm, from:startByte, cap:SEARCH_LIMIT,
      read:(off, size) => readRange(region.fileOffset + off, size),
      cancelled:() => cancelled(requestId, epoch), progress, yieldTask:yieldToQueue,
      dataInCode:!slice && typeof __dicContains === 'function' ? (addr, size) => __dicContains(region, addr, size) : null,
    });
  }
  if (kind === 'hex') {
    const pat = hex;
    if (!pat?.bytes?.length) throw new Error('Enter a hex pattern such as “FD 7B” or “D1??00”.');
    const plen = pat.bytes.length;
    /** @type {ArrayLike<number>} */
    const mask = pat.mask ?? new Uint8Array(plen).fill(0xff);
    if ((!Array.isArray(mask) && !ArrayBuffer.isView(mask)) || !Number.isSafeInteger(mask.length) || mask.length < plen) {
      throw new Error('Invalid hex pattern mask.');
    }
    const matcher = compileLegacyBytePattern(pat.bytes, mask, false);
    let pos = startByte;
    let carry = new Uint8Array(0);
    while (pos < total) {
      if (cancelled(requestId, epoch)) return { cancelled: true, results, scanned };
      const want = Math.min(SEARCH_BLOCK_HEX, total - pos);
      const blk = await readRange(region.fileOffset + BigInt(pos), want);
      if (!blk.length) break;
      const joined = carry.length ? concat(carry, blk) : blk;
      const base = pos - carry.length;
      const limit = joined.length - plen + 1;
      for (let i = 0; i < limit; i++) {
        if (matcher) {
          i = matcher.find(joined, i);
          if (i < 0) break;
        } else {
          let ok = true;
          for (let j = 0; j < plen; j++) {
            if ((joined[i + j] & mask[j]) !== pat.bytes[j]) { ok = false; break; }
          }
          if (!ok) continue;
        }
        const byteOff = base + i;
        push(results, byteOff, region, joined, i, plen);
        if (results.length >= SEARCH_LIMIT) { capped = true; break; }
      }
      pos += blk.length;
      scanned = pos - startByte;
      if (capped) break;
      carry = plen > 1 ? joined.subarray(joined.length - Math.min(plen - 1, joined.length)) : new Uint8Array(0);
      progress(scanned, total - startByte, results.length);
      await yieldToQueue();
    }
  } else if (kind === 'text') {
    // ASCII の文字列として探す。大文字小文字は区別しない。
    const needle = String(query || '');
    if (!needle) throw new Error('Enter text to search for.');
    const pat = new Uint8Array(needle.length);
    for (let i = 0; i < needle.length; i++) pat[i] = needle.charCodeAt(i) & 0xff;
    const lower = (b) => (b >= 65 && b <= 90 ? b + 32 : b);
    for (let i = 0; i < pat.length; i++) pat[i] = lower(pat[i]);
    const plen = pat.length;
    const matcher = compileLegacyBytePattern(pat, null, true);
    let pos = startByte;
    let carry = new Uint8Array(0);
    while (pos < total) {
      if (cancelled(requestId, epoch)) return { cancelled: true, results, scanned };
      const want = Math.min(SEARCH_BLOCK_HEX, total - pos);
      const blk = await readRange(region.fileOffset + BigInt(pos), want);
      if (!blk.length) break;
      const joined = carry.length ? concat(carry, blk) : blk;
      const base = pos - carry.length;
      const limit = joined.length - plen + 1;
      for (let i = 0; i < limit; i++) {
        if (matcher) {
          i = matcher.find(joined, i);
          if (i < 0) break;
        } else {
          let ok = true;
          for (let j = 0; j < plen; j++) {
            if (lower(joined[i + j]) !== pat[j]) { ok = false; break; }
          }
          if (!ok) continue;
        }
        const byteOff = base + i;
        // 前後を少し添えて、どんな文字列の中の一致か分かるようにする
        let text = '';
        const from = Math.max(0, i - 16), to = Math.min(joined.length, i + plen + 24);
        for (let k = from; k < to; k++) {
          const ch = joined[k];
          text += (ch >= 0x20 && ch < 0x7f) ? String.fromCharCode(ch) : '·';
        }
        results.push({ row: Math.floor(byteOff / INSN_SIZE), addr: region.vmAddr + BigInt(byteOff), text, byteOff });
        if (results.length >= SEARCH_LIMIT) { capped = true; break; }
      }
      pos += blk.length;
      scanned = pos - startByte;
      if (capped) break;
      carry = plen > 1 ? joined.subarray(joined.length - Math.min(plen - 1, joined.length)) : new Uint8Array(0);
      progress(scanned, total - startByte, results.length);
      await yieldToQueue();
    }
  } else {
    const needle = instructionSearchText(copiedInstruction(String(query || '')));
    const immediate = needle.includes('#') ? decimalImmediates(needle) : null;
    // REG-MOV-ALIAS: use the actual word to distinguish MOVZ from MOVN
    // and from ordinary MOV register copies. Never change the decoded row.
    const moveWide = /^mov[zkn](?: |$)/.test(needle)
      ? (globalThis.__HEX_ENGINE_BRIDGE__ || await Words.initWasmBridge?.())?.moveWideText : null;
    if (!needle) throw new Error('Enter text to search for.');
    // PR #10313: the canonical spelling of #0xa is #10, not a match
    // for #1. Only a trailing numeric token needs the right boundary.
    const wholeImmediate = /#-?(?:0x[\da-f]+|\d+(?:\.\d+)?)$/.test(needle);
    const matches = (line, key) => {
      if (!wholeImmediate) return line.includes(key);
      for (let i = line.indexOf(key); i >= 0; i = line.indexOf(key, i + 1)) {
        const next = line[i + key.length];
        if (!next || !/[\w.]/.test(next)) return true;
      }
      return false;
    };
    const stopped = () => cancelled(requestId, epoch) || regions.get(regionId) !== region;
    if (stopped()) return { cancelled:true, results, scanned };
    const ranges = typeof __dicRanges === 'function' ? __dicRanges(region) : null;
    const previous = lastInstructionPage;
    if (previous && previous.region === region && previous.epoch === currentEpoch
        && previous.data === region.dataInCode && previous.dataLength === region.dataInCode?.length
        && previous.startByte === startByte && previous.needle === needle) {
      return { ...previous.page, results:previous.page.results.map(row => ({ ...row })) };
    }
    await initCapstone();
    let pos = Math.floor(startByte / INSN_SIZE) * INSN_SIZE;
    const first = pos;
    const hasSpacing = /[ ,\[\]]/.test(needle);
    while (pos < total) {
      if (stopped()) return { cancelled:true, results, scanned };
      // A common word can fill the page in a few KiB. Do not format 32K
      // rows on the first read just to throw almost all of them away.
      const want = Math.min(pos === first ? 4 * CHUNK_BYTES : SEARCH_BLOCK_ASM, total - pos);
      const blk = await readRange(region.fileOffset + BigInt(pos), want);
      if (stopped()) return { cancelled:true, results, scanned };
      if (!blk.length) break;
      const addr = region.vmAddr + BigInt(pos);
      const { mn, ops } = disasm(blk, addr);
      const words = moveWide && new DataView(blk.buffer, blk.byteOffset, blk.byteLength);
      for (let i = 0; i < mn.length; i++) {
        const operands = ops[i];
        const alias = words && mn[i] === 'mov' && 4 * i + 4 <= blk.length
          ? moveWide(words.getUint32(4 * i, true)) : '';
        if (hasSpacing || immediate) {
          if (!operands) continue;
          const printed = instructionSearchText(alias || mn[i] + ' ' + operands);
          if (!matches(printed, needle) && !(immediate && printed.includes('#') && matches(decimalImmediates(printed), immediate))) continue;
        } else if (!mn[i].toLowerCase().includes(needle) && !alias.toLowerCase().includes(needle) && !operands?.toLowerCase().includes(needle)) continue;
        const byteOff = pos + i * INSN_SIZE;
        const at = region.vmAddr + BigInt(byteOff);
        // #10273: filtering only in runSearchDataInCode lost the first
        // genuine match whenever the first 1000 hits were data.
        if (ranges?.length && __dicContains(region, at, BigInt(INSN_SIZE))) continue;
        results.push({ row:byteOff / INSN_SIZE, addr:at, text:operands ? mn[i] + ' ' + operands : mn[i] });
        if (results.length >= SEARCH_LIMIT) { capped = true; break; }
      }
      pos += blk.length;
      scanned = pos - startByte;
      if (capped) break;
      progress(scanned, total - startByte, results.length);
      await yieldToQueue();
    }
    if (stopped()) return { cancelled:true, results, scanned };
    if (needle.length <= 1024 && (capped || pos === total)) {
      lastInstructionPage = {
        region, epoch:currentEpoch, data:region.dataInCode, dataLength:region.dataInCode?.length, startByte, needle,
        page:{ results:results.map(row => ({ ...row })), scanned, capped, cancelled:false },
      };
    }
  }
  return { results, scanned, capped, cancelled: false };

  function progress(done, all, hits) {
    self.postMessage({ t: 'searchProgress', requestId, epoch, done, all, hits });
  }
}

function push(results, byteOff, region, buf, i, plen) {
  const row = Math.floor(byteOff / INSN_SIZE);
  let text = '';
  for (let k = 0; k < Math.min(plen, 8); k++) {
    text += (k ? ' ' : '') + buf[i + k].toString(16).toUpperCase().padStart(2, '0');
  }
  if (plen > 8) text += ' …';
  // `addr` is the exact match address; `row` is the (4-byte aligned) row to scroll to.
  results.push({ row, addr: region.vmAddr + BigInt(byteOff), text, byteOff });
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

/* Lets queued messages (e.g. cancelSearch) run between blocks. */
function yieldToQueue() {
  return new Promise((r) => setTimeout(r, 0));
}
