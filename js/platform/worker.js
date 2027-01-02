// Narrow imports instead of the js/binary/index.js barrel, which statically
// pulls in every format parser; source-loaders.js imports the one needed.
import { asByteSource, ByteSourceRangeError, readBoundedRange } from '../binary/source.js';
import { detectBinary } from '../binary/detect.js';
import { sliceArchName } from '../binary/macho-fat.js';
import { openBinarySource } from '../binary/source-loaders.js';
import { parseMachOSource, waitForMachOProducer } from '../binary/macho-source-cache.js';
import { RangeReader, DEFAULT_PAGE_SIZE, MAX_CONTIGUOUS_PAGE_SIZE, DEFAULT_MAX_CACHED_BYTES } from '../bytesource/range-reader.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { describeBinaryImage } from './describe.js';
import { openDebugCompanion } from './debug-companion.js';
import { dwarfSectionKey } from '../analysis/debug/dwarf-sections.js';
import { fingerprintVendors } from '../knowledge/index.js';
import { hashByteSource } from './hash.js';
import { IncrementalSha256 } from '../cache/content-identity.js';
import { compileBytePattern } from './byte-search.js';
import { relocatedPointerSlots, undefinedPointerSymbols } from '../binary/elf-relocation-target.js';
import { relocatedPointerAt } from '../binary/relocated-slots.js';
import { boundedOffset, checkedChunkIndex, chunkLength, exactExternalInteger, regionSize, utf8Len, isExactFunctionSeed } from './worker-validation.js';
import { analysisFromBinaryImage, emptyAnalysis } from './analysis-result.js';
import { readGoFunctions } from './go-functions.js';
import { analyzeDecodedSemanticFunction, releaseDecoderRevalidationWorker } from '../targets/architecture/x86_64/semantic-function.js';
import { analyzeSemanticFunction } from '../analysis/semantic-function.js';
import { machOPointerImport, resolveMachOPointer, scopedPointerProjection } from '../binary/macho-dyld.js';
import { machOParseIncomplete, machOPointersCut } from '../binary/macho-budget.js';
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { MAX_DISPLAY_ELF_BYTES, dwarfIntegerFormalKey, searchWorkerNumbers, wasmScanWorkerStrings } from '../core/hex-engine-bridge.js';
import { interpreterFilter, programStringWindow, scanUtf16Buffer } from '../binary/strings.js';

const ROW_BYTES = 4;
const CHUNK_ROWS = 1024;
const CHUNK_BYTES = CHUNK_ROWS * ROW_BYTES;
const SCAN_BLOCK = 256 * 1024;
const SEARCH_LIMIT = 1000;
const STRINGS_LIMIT = 500_000;
const MAX_STRING_CHARS = 400;
const SUBTLE_SHA256_MAX_BYTES = 1 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: false });

let file = null;
let source = null;
let image = null;
let descriptor = null;
let regions = new Map();
let vmRegionIndex = [];
let vmRegionList = [];
let vmRegionIndexDisjoint = true;
let pointerImages = new Map();
let currentEpoch = 0;
let committedEpoch = 0;
let latestOpen = null;
let stagedOpen = null;
let openChain = Promise.resolve();
const active = new Map();
const scheduled = new Set();
const foregroundWaiters = new Set();

function hasActiveForeground(epoch) {
  for (const entry of active.values()) {
    if (entry.epoch === epoch && entry.priority !== 'background') return true;
  }
  return false;
}

function notifyForegroundWaiters() {
  if (!foregroundWaiters.size) return;
  const waiters = [...foregroundWaiters];
  foregroundWaiters.clear();
  for (const wake of waiters) wake();
}

function isNonAllocableRegion(region) {
  if (!region) return true;
  if (region.alloc === true) return false;
  if (region.alloc === false || region.source === 'unmapped-section') return true;
  if (region.source === 'section-header' && region.flags != null) {
    return (BigInt(region.flags) & 0x2n) === 0n;
  }
  if (image?.format === 'elf' && region.kind === 'section' && Array.isArray(image.sections)) {
    const start = BigInt(region.vmAddr ?? 0);
    const size = BigInt(region.size ?? 0);
    const fileOffset = BigInt(region.fileOffset ?? 0);
    const matched = image.sections.find((sec) =>
      sec?.name === region.name
      && BigInt(sec.address ?? 0) === start
      && BigInt(sec.fileOffset ?? 0) === fileOffset
      && BigInt(sec.fileSize ?? sec.size ?? 0) === size);
    if (matched) {
      if (matched.source === 'unmapped-section') return true;
      if (matched.source === 'section-header') return (BigInt(matched.flags || 0) & 0x2n) === 0n;
    }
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

function buildVmRegionIndex(sourceRegions) {
  const list = [];
  for (const region of sourceRegions.values()) {
    if (!region || region.id === 'raw' || region.zerofill) continue;
    if (isNonAllocableRegion(region)) continue;
    const start = BigInt(region.vmAddr);
    const size = BigInt(region.size);
    if (size <= 0n) continue;
    list.push({ start, end: start + size, fileOffset: BigInt(region.fileOffset), region });
  }
  const sorted = [...list].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  let disjoint = true;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end) { disjoint = false; break; }
  }
  return { list, sorted, disjoint };
}

function rebuildVmRegionIndex() {
  const built = buildVmRegionIndex(regions);
  vmRegionList = built.list;
  vmRegionIndex = built.sorted;
  vmRegionIndexDisjoint = built.disjoint;
}

function selectedFatSliceIndex(binaryImage) {
  const fat = binaryImage?.metadata?.fat;
  const selected = fat?.selected;
  const slices = fat?.slices;
  if (!selected || !Array.isArray(slices)) return -1;
  return slices.findIndex((slice) =>
    BigInt(slice.offset) === BigInt(selected.offset)
    && BigInt(slice.size) === BigInt(selected.size)
    && slice.cpu === selected.cpu
    && slice.subtype === selected.subtype);
}
async function waitForForegroundDrain(epoch, { scheduledEntry = null, signal = null } = {}) {
  // Background metadata performs many small paged reads. Do not enqueue the
  // next page while any interactive request for the same binary epoch is live.
  // A currently executing page is bounded, so foreground work is never held
  // behind an unbounded metadata scan. Exit early on cancellation or epoch change.
  while (
    epoch === currentEpoch
    && !scheduledEntry?.cancelled
    && !signal?.aborted
    && hasActiveForeground(epoch)
  ) {
    await new Promise((resolve) => {
      const wake = () => {
        foregroundWaiters.delete(wake);
        signal?.removeEventListener?.('abort', wake);
        resolve();
      };
      foregroundWaiters.add(wake);
      signal?.addEventListener?.('abort', wake, { once: true });
      if (
        epoch !== currentEpoch
        || scheduledEntry?.cancelled
        || signal?.aborted
        || !hasActiveForeground(epoch)
      ) {
        wake();
      }
    });
  }
}

function cancellationMatches(msg, entry) {
  return (msg.requestId == null || msg.requestId === entry.id)
    && (msg.epoch == null || msg.epoch === entry.epoch);
}

function settleStagedOpen(commit) {
  if (commit) {
    committedEpoch = stagedOpen.epoch;
    stagedOpen.previous.source?.clear?.();
  } else {
    source?.clear?.();
    committedEpoch = stagedOpen.previousEpoch;
    restoreOpen(stagedOpen.previous);
  }
  stagedOpen = null;
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg.t !== 'string') return;
  // REG-OPEN-ACK (tests/audit-9993-legacy-worker.test.mjs): after
  // adopting byte 55, a peer can still fail its commit. Keep byte 11
  // and its epoch recoverable until both exact requests acknowledge.
  if (msg.t === 'releaseOpen') {
    if (stagedOpen?.confirmed && stagedOpen.id === msg.openRequestId && stagedOpen.epoch === msg.epoch) {
      settleStagedOpen(true);
    }
    return;
  }
  if (msg.t === 'cancel' && msg.openOutcome === 'commit') {
    const { id, epoch, openRequestId } = msg;
    // REG-PLATFORM-COMMIT (tests/audit-9993-legacy-worker.test.mjs):
    // an epoch-2 commit without an owner must leave id 2's 0x22 stage
    // able to roll back to 0x11, even after acknowledgment.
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
  if (msg.t === 'cancel') {
    // A paired open can fail in the other worker *after* this one replied.
    // Do not release the previous source until the backend adopts this file.
    // REG-PLATFORM-OWNER (tests/audit-9993-legacy-worker.test.mjs):
    // rollback for id 2 must not rewind or cancel id 3 at the same epoch.
    // A pending parse and a completed stage both require the exact owner.
    if (msg.openOutcome === 'rollback') {
      const owner = stagedOpen ?? latestOpen;
      if (msg.openRequestId == null || owner?.id !== msg.openRequestId ||
          owner.epoch !== msg.epoch || currentEpoch !== msg.epoch || owner.transactional === false) return;
      if (stagedOpen) settleStagedOpen(false);
      currentEpoch = committedEpoch;
    }
    // REG-SWIFT-POINTER-PASS: retiring the transport can precede an
    // unsuccessful open. No later open or release is guaranteed.
    if (msg.openOutcome == null && msg.requestId == null
        && (msg.epoch == null || msg.epoch === currentEpoch)) importPasses.delete(image);
    for (const entry of scheduled) {
      if (cancellationMatches(msg, entry)) entry.cancelled = true;
    }
    for (const entry of active.values()) {
      if (cancellationMatches(msg, entry)) entry.controller.abort();
    }
    notifyForegroundWaiters();
    return;
  }
  if (!Number.isSafeInteger(msg.epoch)) {
    post({ t: 'err', id: msg.id, epoch: msg.epoch, error: 'Invalid platform request epoch.' });
    return;
  }
  const isOpen = msg.t === 'open';
  const isDetect = msg.t === 'detect';
  if (isOpen) {
    if (typeof msg.epoch !== 'number' || !Number.isSafeInteger(msg.epoch) || msg.epoch < 0 || msg.epoch < currentEpoch) {
      post({ t: 'err', id: msg.id, epoch: msg.epoch, error: 'Stale or invalid platform epoch.' });
      return;
    }
    // REG-PLATFORM-STAGE (tests/audit-9993-legacy-worker.test.mjs):
    // before epoch 3 opens 0x33, retire the epoch 2 snapshot. A late
    // rollback for 2 must never restore 0x11 over the standalone file.
    if (stagedOpen) settleStagedOpen(stagedOpen.confirmed);
    importPasses.delete(image);
    currentEpoch = msg.epoch;
    for (const entry of active.values()) if (entry.epoch !== currentEpoch) entry.controller.abort();
    notifyForegroundWaiters();
  } else if (isDetect && !image && active.size === 0 && msg.epoch >= 0 && msg.epoch > currentEpoch) {
    currentEpoch = msg.epoch;
  }
  const scheduledEntry = { id:msg.id, epoch:msg.epoch, cancelled:false };
  if (isOpen) {
    scheduledEntry.transactional = !!msg.transactional;
    latestOpen = scheduledEntry;
  }
  scheduled.add(scheduledEntry);
  const execute = async () => {
    if (!isDetect && msg.epoch !== currentEpoch) throw new Error('Stale platform request.');
    if (scheduledEntry.cancelled) throw new Error('Platform request cancelled.');
    const priority = msg.priority === 'background' ? 'background' : 'current';
    if (priority === 'background') await waitForForegroundDrain(msg.epoch, { scheduledEntry });
    if (!isDetect && msg.epoch !== currentEpoch) throw new Error('Stale platform request.');
    if (scheduledEntry.cancelled) throw new Error('Platform request cancelled.');
    const controller = new AbortController();
    const requestKey = msg.id == null ? null : `${msg.epoch}:${msg.id}`;
    if (requestKey != null && active.has(requestKey)) throw new Error(`Duplicate active request id ${msg.id} for epoch ${msg.epoch}.`);
    if (requestKey != null) active.set(requestKey, { id: msg.id, epoch: msg.epoch, controller, priority });
    try { return await handle(msg, controller.signal, scheduledEntry); }
    finally {
      if (requestKey != null && active.get(requestKey)?.controller === controller) {
        active.delete(requestKey);
        if (priority !== 'background') notifyForegroundWaiters();
      }
    }
  };
  try {
    const result = isOpen ? openChain.then(execute, execute) : (isDetect ? execute() : openChain.then(execute));
    if (isOpen) {
      openChain = result.then(() => {
        if (!msg.transactional) committedEpoch = msg.epoch;
        if (latestOpen === scheduledEntry) latestOpen = null;
      }, () => {
        if (latestOpen === scheduledEntry) {
          // A standalone open of an empty worker still owns the empty epoch.
          // Rewind only to restore a visible file or a backend transaction.
          if (image !== null || msg.transactional) currentEpoch = committedEpoch;
          latestOpen = null;
        }
      });
    }
    const resolved = await result.finally(() => scheduled.delete(scheduledEntry));
    post({ t: 'ok', id: msg.id, epoch: msg.epoch, result: resolved }, resolved?.__transfer);
  } catch (error) {
    post({ t: 'err', id: msg.id, epoch: msg.epoch, error: error?.message || String(error) });
  }
};

function post(message, transfer) {
  if (message.result) delete message.result.__transfer;
  if (transfer?.length) self.postMessage(message, transfer);
  else self.postMessage(message);
}

function progress(msg, phase, done, total, extra = {}) {
  self.postMessage({ t: 'analysisProgress', requestId: msg.id, epoch: msg.epoch, phase, done, total, ...extra });
}

async function handle(msg, signal, owner) {
  switch (msg.t) {
    case 'detect': return detectFile(msg, signal);
    case 'open': return openFile(msg, signal, owner);
    case 'setRegions': return setRegions(msg.regions);
    case 'chunk': return getChunk(msg, signal);
    case 'analyze': return analyzeImage(msg, signal);
    case 'attachDebugFile': return attachDebugFile(msg, signal);
    case 'semanticFunction': {
      const scoped = msg.scopedCanonicalProjection === true || msg.scopedLocalProjection != null;
      if (msg.scopedCanonicalProjection != null && typeof msg.scopedCanonicalProjection !== 'boolean') {
        throw new TypeError('scoped-canonical-projection-flag');
      }
      // Other architectures preserve their original route and defaults.
      if (scoped && msg.input?.architecture !== 'arm64') throw new TypeError('scoped-local-arm64-required');
      const rangeRequest = ['ranges', 'range-values'].includes(msg.scopedLocalProjection?.kind);
      const flowRequest = msg.scopedLocalProjection?.kind === 'flow-inputs';
      const demandRequest = msg.scopedLocalProjection?.kind === 'demand';
      const transformRequest = msg.scopedLocalProjection?.kind === 'transforms';
      let canonicalOwner = null;
      const pending = scoped
        ? analyzeSemanticFunction(msg.input, { signal, canonicalProjectionOnly: true,
          ...(rangeRequest || flowRequest || demandRequest || transformRequest ? { captureCanonicalOwner: (owner) => { canonicalOwner = owner; } } : {}) })
        : analyzeDecodedSemanticFunction(msg.input, { signal });
      if (msg.scopedLocalProjection == null) return pending;
      const result = await pending;
      if (flowRequest || rangeRequest || demandRequest || transformRequest) {
        try {
          if (transformRequest) {
            const { projectScopedTransformOwners } = await import('../analysis/scoped-transform-projection.js');
            return { ...result, scopedLocal: await projectScopedTransformOwners(canonicalOwner, result,
              msg.scopedLocalProjection, { signal, limits: msg.scopedWorkLimits }) };
          }
          if (demandRequest) {
            const { projectScopedDemandOwners } = await import('../analysis/scoped-demand-projection.js');
            return { ...result, scopedLocal: await projectScopedDemandOwners(canonicalOwner, result,
              msg.scopedLocalProjection, { signal, limits: msg.scopedWorkLimits }) };
          }
          if (flowRequest) {
            const { projectScopedFlowInputs } = await import('../analysis/scoped-flow-projection.js');
            return { ...result, scopedLocal: await projectScopedFlowInputs(canonicalOwner, result,
              msg.scopedLocalProjection, { signal, limits: msg.scopedWorkLimits }) };
          }
          const { projectScopedRangeOwner } = await import('../analysis/scoped-range-projection.js');
          return { ...result, scopedLocal: await projectScopedRangeOwner(canonicalOwner, result,
            msg.scopedLocalProjection, { signal, limits: msg.scopedWorkLimits }) };
        } catch (error) {
          const { serializeScopedWorkerStop } = await import('../core/budgets/scoped-worker.js');
          const scopedStop = serializeScopedWorkerStop(error, { kind: msg.scopedLocalProjection.kind,
            worldId: msg.scopedLocalProjection.worldId, snapshotId: msg.scopedLocalProjection.snapshotId,
            binaryId: msg.input.binaryId });
          if (!scopedStop) throw error;
          return { scopedStop }; // no partial pipeline can be cached as success
        }
      }
      // Optional work stays on this existing isolated worker, not Safari's UI
      // thread. Only the result just produced here enters the local owners.
      const { projectScopedLocalOwners } = await import('../analysis/scoped-local-projection.js');
      if (signal.aborted) throw signal.reason ?? new Error('Scoped local projection cancelled.');
      return { ...result, scopedLocal: projectScopedLocalOwners(result, msg.scopedLocalProjection, { signal }) };
    }
    case 'strings': return scanStrings(msg, signal);
    case 'search': return runSearch(msg, signal);
    case 'readAt': return readAtAddress(msg, signal);
    case 'releaseImportPass':
      releasePointerPass(image, msg.importPass);
      return null;
    case 'resolvePointer': return resolvePointer(msg, signal);
    case 'resolvePointers': return resolvePointers(msg, signal);
    case 'dataReferencesTo': {
      const owner = file;
      const { openMachOSlots } = await import('../chained.js');
      signal.throwIfAborted();
      const slots = await openMachOSlots(owner, msg.sliceIndex);
      return slots ? slots.dataReferencesTo(msg.target, msg.limit, signal) : { sites:[], complete:false };
    }
    case 'scopedApplePointer': return scopedApplePointer(msg, signal);
    case 'guessFunctions': return genericFunctionSeeds(msg.autoWasm);
    case 'xrefs': return { results: [], cancelled: false, capped: false, unsupported: true };
    case 'scanProgram': return emptyProgramScan(msg.regionId);
    case 'fieldAccess': return msg.offsets ? { groups: Object.fromEntries((msg.offsets || []).map((x) => [String(x), []])), unsupported: true } : { results: [], unsupported: true };
    case 'valueShapes': return msg.autoWasm
      ? {groups:[],unsupported:true,complete:false,completeness:{complete:false,reasons:['unsupported-value-shapes']}}
      : { groups: [], unsupported: true };
    case 'metadata': return metadataPage(msg, signal);
    case 'hash': return { hash: await hashByteSource(source?.__rawSource || source, { signal, onProgress: ({ done, total }) => self.postMessage({ t: 'analysisProgress', requestId: msg.id, epoch: msg.epoch, phase: 'hash', done, total }) }) };
    case 'sha256':
    case 'digest': return sha256File(msg, signal);
    case 'memoryStats': return memoryStats();
    case 'cleanupMemory': importPasses.delete(image); source?.clear?.(); releaseDecoderRevalidationWorker(); return memoryStats();
    case 'probe': return { ok: true, capability: descriptor?.capability || null };
    default: throw new Error(`Unknown platform request: ${msg.t}`);
  }
}

function createSource(input, opts = {}) {
  const base = asByteSource(input, { maxReadLength: 8 * 1024 * 1024 });
  const reader = RangeReader.fromByteSource(base, {
    pageSize: opts.pageSize ?? DEFAULT_PAGE_SIZE,
    maxPageSize: opts.maxPageSize ?? MAX_CONTIGUOUS_PAGE_SIZE,
    maxCachedBytes: opts.maxCachedBytes ?? DEFAULT_MAX_CACHED_BYTES,
  });
  const adapted = /** @type {any} */ (reader.toByteSource({ maxReadLength: 8 * 1024 * 1024 }));
  adapted.__rawSource = base;
  adapted.__rangeReader = reader;
  return adapted;
}

function sha256BytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

async function sha256File(msg, signal) {
  if (!file) throw new Error('No binary is open.');
  if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('SHA-256 cancelled'), { name: 'AbortError' });
  const total = Number(file.size);
  if (!Number.isSafeInteger(total) || total < 0) throw new TypeError('sha256 source must have a safe integer size');
  const subtle = globalThis.crypto?.subtle;
  if (total <= SUBTLE_SHA256_MAX_BYTES && typeof subtle?.digest === 'function' && (typeof file.slice === 'function' || typeof file.arrayBuffer === 'function')) {
    const buffer = total === 0
      ? new ArrayBuffer(0)
      : (typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : await file.slice(0, total).arrayBuffer());
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('SHA-256 cancelled'), { name: 'AbortError' });
    if (buffer.byteLength !== total) throw new Error(`sha256 truncated read: expected ${total}, received ${buffer.byteLength}`);
    const digest = await subtle.digest('SHA-256', buffer);
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('SHA-256 cancelled'), { name: 'AbortError' });
    const hex = sha256BytesToHex(new Uint8Array(digest));
    progress(msg, 'sha256', total, total);
    return { hex, sha256: hex, digest: hex, bytesRead: total };
  }
  const raw = source?.__rawSource || asByteSource(file, { maxReadLength: 8 * 1024 * 1024 });
  const requestedChunkBytes = Number.isSafeInteger(msg.chunkBytes) && msg.chunkBytes > 0 ? msg.chunkBytes : 1024 * 1024;
  const chunkBytes = Number.isSafeInteger(raw?.maxReadLength) && raw.maxReadLength > 0
    ? Math.min(requestedChunkBytes, raw.maxReadLength)
    : requestedChunkBytes;
  const hash = new IncrementalSha256();
  let offset = 0;
  while (offset < total) {
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('SHA-256 cancelled'), { name: 'AbortError' });
    const take = Math.min(chunkBytes, total - offset);
    let bytes;
    if (typeof file.slice === 'function') {
      const part = file.slice(offset, offset + take);
      bytes = new Uint8Array(await part.arrayBuffer());
      if (bytes.byteLength !== take) throw new Error(`sha256 truncated read: expected ${take}, received ${bytes.byteLength}`);
    } else {
      bytes = await raw.readExactly(BigInt(offset), take, { signal });
    }
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('SHA-256 cancelled'), { name: 'AbortError' });
    hash.update(bytes);
    offset += bytes.byteLength;
    progress(msg, 'sha256', offset, total);
  }
  if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('SHA-256 cancelled'), { name: 'AbortError' });
  const hex = hash.hexDigest();
  return { hex, sha256: hex, digest: hex, bytesRead: offset };
}

async function detectFile(msg, signal) {
  const candidate = msg.file;
  if (!candidate || !Number.isSafeInteger(candidate.size) || candidate.size <= 0) throw new Error('This file is empty or has an invalid size.');
  const temporary = createSource(candidate);
  try {
    const length = Math.min(16, candidate.size);
    const prefix = await temporary.readExactly(0n, length, { signal });
    if (signal.aborted) throw new Error('Open cancelled');
    const detected = detectBinary(prefix, { probeLength: BigInt(length), totalSize: BigInt(candidate.size) });
    let formatId = detected.format;
    if (formatId === 'unknown' && prefix.byteLength >= 4) {
      if (prefix[0] === 0x00 && prefix[1] === 0x61 && prefix[2] === 0x73 && prefix[3] === 0x6d) formatId = 'wasm';
      else if (prefix[0] === 0x64 && prefix[1] === 0x65 && prefix[2] === 0x78 && prefix[3] === 0x0a) formatId = 'dex';
    }
    return { formatId, fat: !!detected.fat, size: BigInt(candidate.size), sourceBacked: true };
  } finally { temporary.clear?.(); }
}

function restoreOpen(previous) {
  ({ file, source, image, descriptor, regions, pointerImages, vmRegionIndex, vmRegionList, vmRegionIndexDisjoint } = previous);
}

async function openFile(msg, signal, owner) {
  const candidateFile = msg.file;
  if (!candidateFile || !Number.isSafeInteger(candidateFile.size) || candidateFile.size <= 0) throw new Error('This file is empty or has an invalid size.');
  progress(msg, 'header', 0, 7);
  const candidateSource = createSource(candidateFile);
  const previous = { file, source, image, descriptor, regions, pointerImages, vmRegionIndex, vmRegionList, vmRegionIndexDisjoint };
  const cancellable = {
    size: candidateSource.size,
    maxReadLength: candidateSource.maxReadLength,
    read: (offset, length, options = {}) => candidateSource.read(offset, length, { ...options, signal }),
  };
  let candidateImage, candidateDescriptor;
  try {
    candidateImage = await openBinarySource(cancellable, {
      ranges: { pageSize: 64 * 1024, maxPageSize: 2 * 1024 * 1024, maxCachedBytes: 64 * 1024 * 1024, maxReads: 4096 },
    });
    if (signal.aborted) throw new Error('Open cancelled');
    progress(msg, 'sections', 2, 7);
    const engine = {
      arm64: candidateImage.arch === 'arm64' || candidateImage.arch === 'arm64e',
      arm64e: candidateImage.arch === 'arm64e',
      verified: false,
    };
    candidateDescriptor = describeBinaryImage(candidateImage, { name: candidateFile.name || 'binary', engine, managedFrontend: candidateImage.managedFrontend ?? null });
    candidateDescriptor.platform.vendorCandidates = fingerprintVendors({ libraries: candidateImage.libraries, imports: candidateImage.imports, symbols: candidateImage.symbols });
    const candidateRegions = new Map();
    // REG-T3-FAT-READ (tests/macho-large-image-metadata.test.mjs): descriptor
    // offset 105 in a slice at 0x4000 means container byte 0x4069. Legacy
    // setRegions entries already use container offsets.
    for (const slice of candidateDescriptor.slices) {
      // REG-T3-VM-RUN (tests/wave1-track-1.test.mjs): without explicit
      // slice bounds a 32-byte image still has only eight bytes at offset 24.
      const base = slice.offset ?? candidateImage.fileOffset ?? 0n;
      const size = slice.size ?? candidateImage.fileSize;
      for (const region of slice.regions) {
        if (!region?.id) continue;
        const remaining = size - region.fileOffset;
        candidateRegions.set(region.id, { ...region, fileOffset:base + region.fileOffset,
          size:remaining < region.size ? (remaining > 0n ? remaining : 0n) : region.size });
      }
    }
    candidateRegions.set(candidateDescriptor.raw.id, candidateDescriptor.raw);

    progress(msg, 'symbols', 3, 7, { count: candidateImage.symbols.length });
    progress(msg, 'imports', 4, 7, { count: candidateImage.imports.length });
    progress(msg, 'strings', 4, 7, { deferred: true });
    progress(msg, 'functions', 5, 7, { count: candidateImage.functions.length });
    progress(msg, 'expensive', 5, 7, { deferred: true });

    // REG-PLATFORM-OWNER (tests/audit-9993-legacy-worker.test.mjs):
    // if another epoch-2 open arrived while 0x22 was being parsed, it
    // alone can publish. Its failure must restore epoch 1 with byte 0x11.
    if (msg.transactional && (owner !== latestOpen || owner.cancelled || msg.epoch !== currentEpoch)) {
      throw new Error('Transactional open superseded.');
    }
    file = candidateFile;
    source = candidateSource;
    image = candidateImage;
    descriptor = candidateDescriptor;
    regions = candidateRegions;
    rebuildVmRegionIndex();
    pointerImages = new Map();
    const selectedSliceIndex = selectedFatSliceIndex(candidateImage);
    if (selectedSliceIndex >= 0) {
      pointerImages.set(selectedSliceIndex, candidateImage);
      candidateDescriptor.platform.selectedSliceIndex = selectedSliceIndex;
      candidateDescriptor.platform.selectedSliceParseReused = true;
    }
    if (msg.transactional) stagedOpen = { id:msg.id, epoch:msg.epoch, previous, previousEpoch:committedEpoch, confirmed:false };
    else previous.source?.clear?.();
    return candidateDescriptor;
  } catch (error) {
    if (source === candidateSource) restoreOpen(previous);
    candidateSource.clear?.();
    throw error;
  }
}

// REG-T3-SCOPED-SLICE (tests/macho-large-image-metadata.test.mjs): retain
// at most two alternate projections per open, separate from retryable parses.
// A transactional rollback restores its original pointerImages map.
const scopedImages = new WeakMap();
function rememberScopedImage(owners, index, selected) {
  let projections = scopedImages.get(owners);
  if (!projections) scopedImages.set(owners, projections = new Map());
  const next = scopedPointerProjection(selected), prior = projections.get(index);
  if (prior && (prior.complete !== next.complete ? prior.complete : prior.count > next.count)) return;
  projections.delete(index);
  projections.set(index, next);
  if (projections.size > 2) projections.delete(projections.keys().next().value);
}

async function pointerImageForSlice(sliceIndex, signal) {
  if (!image || image.format !== 'macho' || !image.metadata?.fat?.slices?.length || sliceIndex == null) return image;
  const index = Number(sliceIndex);
  if (!Number.isSafeInteger(index) || index < 0 || index >= image.metadata.fat.slices.length) return null;
  if (pointerImages.has(index)) return pointerImages.get(index);
  const owners = pointerImages;
  const selected = await parseMachOSource(source, {
    sliceIndex:index,
    signal,
    ranges:{ pageSize:64 * 1024, maxPageSize:2 * 1024 * 1024, maxCachedBytes:64 * 1024 * 1024, maxReads:4096 },
  });
  if (signal.aborted) throw new Error('Pointer resolution cancelled');
  // REG-T3-SLICE-OWNER (tests/issue-2516-macho-slice-parse-reuse.mjs):
  // A's slice 1 nlist at 0x28000 finishes after B opens in the same epoch.
  // Reject A so B reads its own MH_DYLIB instead of A's MH_EXECUTE.
  if (owners !== pointerImages) throw new Error('Pointer image changed');
  // REG-MACHO-RETRY (tests/issue-2516-macho-slice-parse-reuse.mjs):
  // a records:0 slice is partial and must remain retryable.
  if (machOParseIncomplete(selected)) rememberScopedImage(owners, index, selected);
  else {
    owners.set(index, selected);
    scopedImages.get(owners)?.delete(index);
  }
  return selected;
}

// REG-MACHO-LARGE-IMAGE: an open image whose pointer chains were cut -> promise
// of the same slice read for its pointers alone.
const pointerOnlyImages = new WeakMap();
async function completePointerImage(base, sliceIndex, signal) {
  if (!machOPointersCut(base)) return { selected:base };
  if (signal.aborted) throw new Error('Pointer resolution cancelled');
  let entry = pointerOnlyImages.get(base);
  if (!entry) {
    // REG-T3-POINTER-WAITERS (tests/macho-large-image-metadata.test.mjs):
    // cancelling caller one while caller two waits must not restart the read.
    const owners = pointerImages;
    const index = base === image ? Math.max(0, selectedFatSliceIndex(base)) : Number(sliceIndex);
    const controller = new AbortController();
    entry = { controller, waiters:0, settled:false, retire() {
      if (pointerOnlyImages.get(base) === entry) pointerOnlyImages.delete(base);
    } };
    entry.promise = parseMachOSource(source, {
      ...(base.metadata?.fat?.slices?.length ? { sliceIndex:index } : {}),
      signal:controller.signal,
      pointersOnly:true,
      ranges:{ pageSize:64 * 1024, maxPageSize:2 * 1024 * 1024, maxCachedBytes:64 * 1024 * 1024, maxReads:4096 },
    }).then(selected => {
      entry.settled = true;
      // REG-T3-PRIMARY-COVERAGE (tests/macho-large-image-metadata.test.mjs):
      // opening partial FAT slices 1 and 2 must not evict slice 0's recovered
      // site. Only discarded parses need the bounded projection cache.
      if (!controller.signal.aborted && owners === pointerImages) {
        if (selected.metadata?.chainedFixups?.bindingSitesComplete === true
          && (base === image || owners.get(index) === base)) entry.selected = selected;
        else rememberScopedImage(owners, index, selected);
      }
      // REG-MACHO-RETRY (tests/macho-large-image-metadata.test.mjs):
      // a failed read or second cutoff must not become a permanent hit.
      if (selected.metadata?.chainedFixups?.bindingSitesComplete !== true) {
        entry.retire();
        recordFallback('platform-worker:pointer_chains_incomplete');
        return { selected, failure:'pointer-chains-incomplete' };
      }
      return { selected };
    }, error => {
      entry.settled = true;
      entry.retire();
      if (controller.signal.aborted) throw error;
      recordFallback('platform-worker:pointer_chains_error', error);
      return { selected:base, failure:'pointer-chains-error' };
    });
    pointerOnlyImages.set(base, entry);
  }
  return waitForMachOProducer(entry, signal);
}

async function scopedApplePointer(msg, signal) {
  const index = msg.sliceIndex;
  if (!Number.isSafeInteger(index) || index < 0) throw new TypeError('scoped-pointer-slice-index');
  const ownerImage = image, ownerSource = source, ownerFile = file, epoch = currentEpoch;
  const fatIndex = selectedFatSliceIndex(ownerImage);
  // Never hide a full metadata reparse in an eight-byte query.
  const base = fatIndex < 0 ? (index === 0 ? ownerImage : null) : pointerImages.get(index) ?? null;
  // REG-T3-PRIMARY-COVERAGE: use only the settled recovery for this owner.
  // A scoped lookup after two secondary opens still reads just eight bytes.
  const selected = pointerOnlyImages.get(base)?.selected ?? scopedImages.get(pointerImages)?.get(index)?.owner ?? base;
  const { projectScopedWorkerPointer } = await import('../analysis/apple/scoped-worker-pointer.js');
  return projectScopedWorkerPointer(msg.request, { image: selected, source: ownerSource,
    signal, limits: msg.scopedWorkLimits,
    isCurrent: () => !signal.aborted && currentEpoch === epoch && image === ownerImage && file === ownerFile && source === ownerSource,
  });
}

// Built on the first pointer read of an ELF image, not while it opens.
const elfPointerSlotCache = new WeakMap();
function elfPointerSlots(owner) {
  let slots = elfPointerSlotCache.get(owner);
  if (!slots) {
    slots = { targets:relocatedPointerSlots(owner), imports:undefinedPointerSymbols(owner) };
    elfPointerSlotCache.set(owner, slots);
  }
  return slots;
}

// REG-OBJC-IMPORT-PASS (tests/macho-large-image-metadata.test.mjs):
// bainary-test reaches the operations limit before 0x102802b58. The next
// import in that scan still needs an exact word/site lookup, not a new
// traversal of the same chains. Keep at most one pass per primary image.
// Independent lookups and later scans must still retry (REG-MACHO-RETRY).
const importPasses = new WeakMap();
// REG-SWIFT-POINTER-PASS (tests/macho-large-image-metadata.test.mjs):
// Swift windows and Objective-C imports may overlap on the same image.
// Retain one traversal, with at most one owner per kind. A released slot
// cannot be claimed by a later build, even if the other owner is still live.
function releasePointerPass(opened, id) {
  const pass = importPasses.get(opened);
  if (!pass || !Number.isSafeInteger(id)) return;
  if (pass.importPass === id) pass.importPass = null;
  if (pass.swiftPass === id) pass.swiftPass = null;
  if (!pass.importPass && !pass.swiftPass) importPasses.delete(opened);
}

async function passPointerImage(opened, msg, signal) {
  const key = msg.swiftPass != null ? 'swiftPass' : 'importPass';
  const id = msg[key];
  if ((key === 'importPass' && msg.importName !== true) || !Number.isSafeInteger(id) || id <= 0
      || opened !== image || !machOPointersCut(opened)) return completePointerImage(opened, msg.sliceIndex, signal);
  let pass = importPasses.get(opened);
  if (!pass || pass.sliceIndex !== msg.sliceIndex || (pass[key] !== undefined && pass[key] !== id)) {
    pass = { sliceIndex:msg.sliceIndex, result:null };
    importPasses.set(opened, pass);
  }
  pass[key] = id;
  if (pass.result) return pass.result;
  // completePointerImage still owns in-flight sharing and independent aborts.
  const result = await completePointerImage(opened, msg.sliceIndex, signal);
  const reasons = result.selected.metadata?.machoMetadata?.reasons ?? [];
  const operationCut = reason => reason === 'budget:chained-pointer:operations'
    || reason === 'budget:chained-site-insertion:operations';
  if (result.failure === 'pointer-chains-incomplete' && !signal.aborted && opened === image
      && reasons.some(operationCut) && reasons.every(reason => operationCut(reason)
        || reason === 'chained-fixups:bindings-incomplete')) {
    // Keep the partial status and reasons. A miss is never a negative fact.
    pass.result = { ...result, stablePass:true };
    return pass.result;
  }
  return result;
}

async function resolvePointer(msg, signal) {
  if (!image) return null;
  let raw, address = null;
  try {
    raw = BigInt(msg.raw);
    if (msg.address != null) address = BigInt(msg.address);
  } catch (error) { recordFallback('platform-worker:pointer_invalid', error); return null; }
  if (raw < 0n || raw > 0xffffffffffffffffn || (address != null && (address < 0n || address > 0xffffffffffffffffn))) {
    recordFallback('platform-worker:pointer_invalid');
    return null;
  }
  const opened = await pointerImageForSlice(msg.sliceIndex, signal);
  if (!opened) { recordFallback('platform-worker:pointer_image_unavailable'); return null; }
  const { selected } = await passPointerImage(opened, msg, signal);
  if (selected.format === 'elf' && address != null) {
    const slots = elfPointerSlots(selected);
    if (msg.importName === true) return slots.imports.get(address) ?? null;
    const target = relocatedPointerAt(slots.targets, address, raw);
    if (target != null) return target;
    // Bound at run time to another library: the file word is no target.
    if (slots.imports.has(address)) return null;
  }
  if (msg.importName === true) return selected.format === 'macho' ? machOPointerImport(selected, raw, { address }) : null;
  if (selected.format === 'macho') return resolveMachOPointer(selected, raw, { address });
  return selected.sectionAt?.(raw) || selected.segmentAt?.(raw) ? raw : null;
}

// One message per block of storage words instead of one per word.
async function resolvePointers(msg, signal) {
  const { addresses, raws } = msg;
  if (!image || !(addresses instanceof BigUint64Array) || !(raws instanceof BigUint64Array)
    || addresses.length !== raws.length || raws.length > 4096) return null;
  const opened = await pointerImageForSlice(msg.sliceIndex, signal);
  if (!opened || opened.format !== 'macho') { recordFallback('platform-worker:pointer_image_unavailable'); return null; }
  // As in resolvePointer: a block must not answer from chains that were cut.
  const { selected, failure, stablePass } = await passPointerImage(opened, msg, signal);
  const resolved = new Uint8Array(raws.length), targets = new BigUint64Array(raws.length);
  /** @type {[number, string][]} */
  const imports = [];
  for (let i = 0; i < raws.length; i++) {
    const target = resolveMachOPointer(selected, raws[i], { address: addresses[i] });
    if (target == null) {
      // A word bound to an import never has a target of its own.
      const name = machOPointerImport(selected, raws[i], { address: addresses[i], afterNumeric:true });
      if (name) imports.push([i, name]);
      continue;
    }
    resolved[i] = 1;
    targets[i] = target;
  }
  const cut = selected.metadata?.chainedFixups?.bindingSitesComplete === false;
  const reasons = failure || cut ? [failure || 'pointer-chains-incomplete', ...(selected.metadata.machoMetadata?.reasons || [])] : [];
  return { resolved, targets, imports, ...(stablePass && { stablePass }), ...(reasons.length && { complete:false, partial:true, reasons }), __transfer: [resolved.buffer, targets.buffer] };
}

// REG-T3-ELF-REMAP (tests/macho-large-image-metadata.test.mjs):
// only an explicit registration can turn ELF zero-fill at 0x400004
// into file bytes at 0x2000. Preserve provenance across open rollback.
const registeredRegions = new WeakSet();
function setRegions(list) {
  const staged = new Map(regions);
  for (const region of list || []) if (region?.id) staged.set(region.id, region);
  const built = buildVmRegionIndex(staged);
  for (const region of list || []) if (region?.id) registeredRegions.add(region);
  regions = staged;
  vmRegionList = built.list;
  vmRegionIndex = built.sorted;
  vmRegionIndexDisjoint = built.disjoint;
  return { ok: true };
}

async function readFileRange(offset, length, signal) {
  if (!source) throw new Error('No binary is open.');
  return source.readExactly(offset, length, { signal });
}

async function getChunk({ regionId, chunk }, signal) {
  const region = regions.get(regionId);
  if (!region) throw new Error('Unknown region.');
  const chunkIndex = checkedChunkIndex(chunk);
  const rel = BigInt(chunkIndex) * BigInt(CHUNK_BYTES);
  const remaining = regionSize(region.size) - rel;
  if (remaining <= 0n) return { regionId, chunk, bytes: new Uint8Array(0), mn: '', ops: '', rows: 0 };
  const length = chunkLength(remaining, CHUNK_BYTES);
  const bytes = await readFileRange(BigInt(region.fileOffset) + rel, length, signal);
  // REG-IPAD-TRANSFER (ipad-comfort.test.mjs): even an entire 4 KiB EOF
  // page belongs to RangeReader. Transferring it breaks overlapping reads.
  const copy = bytes.slice();
  return { regionId, chunk, bytes: copy, mn: '', ops: '', rows: Math.ceil(copy.length / ROW_BYTES), __transfer: [copy.buffer] };
}

const DWARF_PREFETCH_MAX_BYTES = 64 * 1024 * 1024;

async function prefetchDwarfSections(selected, signal) {
  const sections = Array.isArray(selected?.sections) ? selected.sections : [];
  const matched = [];
  let hasDebugInfo = false;
  let totalBytes = 0n;
  // Sections only some units need come last and are given up first.
  for (const optional of [false, true]) {
    for (const sec of sections) {
      const kind = dwarfSectionKey(sec?.name, sec?.segment ?? null);
      if (!kind || kind.optional !== optional || sec.type === 8) continue;
      const rawSize = sec.bytes instanceof Uint8Array
        ? BigInt(sec.bytes.byteLength)
        : BigInt(sec.fileSize ?? sec.size ?? 0);
      if (rawSize <= 0n) continue;
      if (totalBytes + rawSize > BigInt(DWARF_PREFETCH_MAX_BYTES)) {
        recordFallback('dwarf_prefetch:size-limit');
        if (optional) continue;
        return null;
      }
      totalBytes += rawSize;
      if (kind.key === 'debug_info' && !kind.dwo) hasDebugInfo = true;
      matched.push({ sec, size: Number(rawSize) });
    }
  }
  if (!hasDebugInfo) return null;

  const baseOffset = BigInt(selected?.fileOffset ?? 0);
  // REG-DWARF-GP-FORMAL-BITS (#10314): parse the sections and derive
  // the image identity from a single snapshot, even for mutable sources.
  let imageBytes = null;
  if (selected.format === 'elf' && selected.metadata?.machine === 183 &&
      [2, 3].includes(selected.metadata.type) && selected.fileSize > 0 && selected.fileSize <= MAX_DISPLAY_ELF_BYTES) {
    try {
      imageBytes = new Uint8Array(await readBoundedRange(source, baseOffset, Number(selected.fileSize), signal));
    } catch (err) {
      if (signal?.aborted) throw err;
      recordFallback('dwarf_formals:image-unavailable');
    }
  }
  const rows = [];
  try {
    for (const { sec, size } of matched) {
      if (signal?.aborted) throw new Error('Analysis cancelled');
      let bytes = sec.bytes instanceof Uint8Array ? sec.bytes : null;
      if (imageBytes) {
        const start = Number(sec.fileOffset);
        if (sec.fileOffset == null || !Number.isSafeInteger(start) || start < 0 || start + size > imageBytes.length) return null;
        bytes = imageBytes.subarray(start, start + size);
      }
      if (!bytes) {
        if (!source || sec.fileOffset == null) continue;
        // REG-DWARF-LARGE-SECTION (tests/loader-dwarf-sections.test.mjs): one
        // section above a single read used to discard all debug information.
        bytes = await readBoundedRange(source, baseOffset + BigInt(sec.fileOffset), size, signal);
      }
      rows.push({ name:sec.name, segment:sec.segment ?? null, index:sec.index, flags:sec.flags, bytes });
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    console.warn('[hex-worker] DWARF section prefetch skipped:', err?.message || err);
    return null;
  }
  return { rows, imageBytes };
}

async function prefetchGoFunctions(selected, signal) {
  if (!source) return null;
  const baseOffset = BigInt(selected?.fileOffset ?? 0);
  try {
    return await readGoFunctions(selected, (offset, size) => readBoundedRange(source, baseOffset + offset, size, signal));
  } catch (err) {
    if (signal?.aborted) throw err;
    console.warn('[hex-worker] Go function table skipped:', err?.message || err);
    return null;
  }
}

// Debug files accepted for an open image; they go away with it.
const debugCompanions = new WeakMap();

async function attachDebugFile(msg, signal) {
  if (!image) return { matched:false, reason:'no-image' };
  const selected = await pointerImageForSlice(msg.sliceIndex, signal);
  if (!selected) return { matched:false, reason:'no-image' };
  const input = createSource(msg.file);
  try {
    // A dSYM is often universal: take the slice of the open image.
    const slices = selected.format === 'macho' ? (await openBinarySource(input, { signal })).metadata?.fat?.slices : null;
    const at = slices?.findIndex((slice) => sliceArchName(slice) === selected.arch) ?? -1;
    const companion = await openBinarySource(input, { signal, ...(at >= 0 ? { sliceIndex:at } : {}) });
    const accepted = await openDebugCompanion(selected, companion, (offset, length) => readBoundedRange(input, offset, length, signal));
    if (!accepted.matched) return accepted;
    const list = debugCompanions.get(selected) || [];
    list.push({ ...accepted, id:msg.debugFileId ?? null });
    debugCompanions.set(selected, list);
    return { matched:true, identity:accepted.identity, split:accepted.split };
  } finally { input.clear?.(); }
}

async function analyzeImage(msg, signal) {
  if (!image) return emptyAnalysis();
  let selected = image;
  if (image.metadata?.fat?.slices?.length && msg.sliceIndex != null) {
    selected = await pointerImageForSlice(msg.sliceIndex, signal);
    if (!selected) return emptyAnalysis();
  }
  if (signal.aborted) throw new Error('Analysis cancelled');
  const dwarf = await prefetchDwarfSections(selected, signal);
  if (signal.aborted) throw new Error('Analysis cancelled');
  const goFunctions = await prefetchGoFunctions(selected, signal);
  // Only the files this request was keyed with, not one attached meanwhile.
  const companions = (debugCompanions.get(selected) || []).filter((c) => c.id === null || msg.debugFiles?.includes(c.id));
  const analysis = analysisFromBinaryImage(selected, { dwarfSections:dwarf?.rows, goFunctions, companions });
  // Detached debug companions are unavailable to the standalone bridge.
  if (dwarf?.imageBytes && !companions.length) {
    let imageHash;
    for (const [address, proto] of Object.entries(analysis.funcPrototypes)) {
      const d = proto.dwarfIntegerFormals;
      if (!d) continue;
      imageHash ??= new IncrementalSha256().update(dwarf.imageBytes).hexDigest();
      d.imageDeclaration = new IncrementalSha256().update(dwarfIntegerFormalKey(imageHash, address, d)).hexDigest();
    }
  }
  return analysis;
}

function genericFunctionSeeds(autoWasm=false) {
  let starts,allSeedsExact;
  if (autoWasm) {
    const sources=['entrypoint','export','exception','unwind','function_starts','tls-callback','guard-cf'];
    const seeds=image?.functions || [], n=seeds.length;
    const size=8+24*n;
    if (size>8388608) throw Object.assign(new Error('AUTO_WASM_REQUIRED: function_seeds'),{code:'AUTO_WASM_REQUIRED'});
    const input=new DataView(new ArrayBuffer(size));
    for (let i=0;i<n;++i) {
      const row=seeds[i], pos=8+24*i;
      const value=row.exactFunctionStartConfidence??row.confidence;
      input.setBigUint64(pos,BigInt(row.address),true);
      input.setFloat64(pos+8,typeof value==='number'?value:NaN,true);
      input.setUint32(pos+16,+(row.exactFunctionStartConfidence!=null) |
        (+(row.exactFunctionStart===true)<<1) | (+(row.sources!=null)<<2),true);
      input.setInt32(pos+20,sources.indexOf(row.source),true);
    }
    ({starts,allSeedsExact}=requireAutoBatch('function_seeds','hex_auto_structure',size,(run,buffer,ptr)=>{
      const bytes=new Uint8Array(buffer,ptr,size);
      bytes.set(new Uint8Array(input.buffer));
      if (run(ptr,size,21,n,0,0)!==0) return null;
      const [count,exact]=new Uint32Array(buffer,ptr,2);
      if (count>n || exact>1) return null;
      return {starts:new BigUint64Array(buffer,ptr+8,count).slice(),allSeedsExact:!!exact};
    }));
  } else {
  const values = [...new Set((image?.functions || []).map((f) => BigInt(f.address).toString()))].map(BigInt).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  starts = new BigUint64Array(values);
  allSeedsExact = values.length > 0 && (image?.functions || []).every(isExactFunctionSeed);
  }
  // REG-X64-SEED-COVERAGE (tests/x86-64-analysis-completion.test.mjs):
  // App and demand discovery read the primary reason for each region.
  const reason = 'platform-function-discovery-not-exhaustive';
  return { starts, cancelled: false, exact: allSeedsExact, allSeedsExact,
    complete: false, discoveryComplete: false,
    completeness: { complete:false, capped:false, reason, reasons:[reason] },
    __transfer: [starts.buffer] };
}

function emptyProgramScan(regionId = null) {
  const callFrom = new BigUint64Array(0), callTo = new BigUint64Array(0), refFrom = new BigUint64Array(0), refTo = new BigUint64Array(0);
  const refKind = new Uint8Array(0), kinds = new Uint8Array(0);
  return { regionId, callFrom, callTo, refFrom, refTo, refKind, kinds, kindsCovered: 0,
    callsCapped: false, refsCapped: false, words: 0, unsupported: true,
    architecture: image?.arch || null,
    completeness: { complete:false, reasons:['unsupported-program-analysis'] },
    __transfer: [callFrom.buffer, callTo.buffer, refFrom.buffer, refTo.buffer, refKind.buffer, kinds.buffer] };
}

// REG-INDEX-PAGE-IO (tests/wasm-worker-strings.test.mjs): 100 bytes
// returned for a 64 KiB page invalidates this window. End this region
// without crediting any rejected bytes, leaving later regions reachable.
async function readStringBlock(offset, length, signal) {
  try {
    return await readFileRange(offset, length, signal);
  } catch (error) {
    if (signal.aborted || !(error instanceof ByteSourceRangeError && error.shortRead)) throw error;
    return new Uint8Array(0);
  }
}

async function scanStrings(msg, signal) {
  const region = regions.get(msg.regionId);
  if (!region) throw new Error('Unknown region.');
  // REG-ELF-LOAD-STRINGS: decode the bounded alias sample with the actual
  // worker, independently of the outer limit, page and progress stream.
  const decodePrefix = async bytes => (await scanStringRegion(
    { min: msg.min, utf16: false, autoWasm: msg.autoWasm, limit: bytes.length },
    signal, { vmAddr: 0n, size: bytes.length }, () => bytes, () => {},
  )).results;
  const filter = region.stringMetadataRanges ? await interpreterFilter(region, decodePrefix) : null;
  const read = async (off, size) => {
    const offset = BigInt(region.fileOffset) + off;
    const bytes = await readStringBlock(offset, size, signal);
    return region.stringMetadataRanges ? programStringWindow(region, offset, bytes) : bytes;
  };
  return scanStringRegion(msg, signal, region, read, (done, all, hits) =>
    self.postMessage({ t:'scanProgress', requestId:msg.id, epoch:msg.epoch, done, all, hits }), filter);
}

async function scanStringRegion(msg, signal, region, read, progress, filter = null) {
  const minLength = Math.max(2, Number(msg.min) || 4);
  const cap = Math.min(Math.max(1, Number(msg.limit) || STRINGS_LIMIT), STRINGS_LIMIT);
  const regionBytes = regionSize(region.size);
  const total = msg.maxBytes == null ? regionBytes : boundedOffset(msg.maxBytes, regionBytes, 'maxBytes');
  const native = typeof wasmScanWorkerStrings === 'function' && await wasmScanWorkerStrings({
    pageStart:msg.pageStart, pageSize:msg.pageSize, partialInput:total < regionBytes,
    platform:true, vmAddr:BigInt(region.vmAddr), total, blockSize:SCAN_BLOCK, min:minLength, cap, utf16:msg.utf16 ?? 'both',
    read, filter,
    cancelled:() => signal.aborted,
    progress:(done, hits) => progress(done, exactExternalInteger(total), hits),
    yieldTask:() => Promise.resolve(),
  });
  if (native) return native.cancelled ? native : {
    results:native.results, cancelled:false, capped:native.capped,
    ...(native.pageStart != null ? { pageStart:native.pageStart, scanLimitBytes:native.scanLimitBytes } : {}),
    truncationReason:native.capped ? 'result-limit' : native.scannedBytes < (native.scanLimitBytes ?? total)
      ? 'backend-partial' : total < regionBytes ? 'input-budget' : null,
    scannedBytes:native.scannedBytes, complete:BigInt(native.scannedBytes) >= regionBytes && !native.capped,
  };
  if (msg.autoWasm) throw new Error('AUTO_WASM_REQUIRED: strings');
  const out = [];
  const runBuf = new Uint8Array(MAX_STRING_CHARS * 4);
  let pos = 0n, runStart = null, runLen = 0, runChars = 0, runDropped = 0;
  const flush = () => {
    if (runStart != null && runLen > 0 && runChars >= minLength) {
      const byteLength = runLen + runDropped;
      const text = decoder.decode(runBuf.subarray(0, runLen)).replace(/\t/g, '\\t').replace(/\n/g, '\\n');
      const entry = { addr: BigInt(region.vmAddr) + runStart, offset: exactExternalInteger(runStart), text, byteLength };
      if (runDropped > 0) entry.truncated = true;
      if (!filter?.exclude(runStart, byteLength, false)) out.push(entry);
    }
    runStart = null;
    runLen = 0;
    runChars = 0;
    runDropped = 0;
  };
  let carry = new Uint8Array(0), carryAt = 0n;
  while (pos < total && out.length <= cap) {
    if (signal.aborted) return { results: out.slice(0, cap), cancelled: true, capped: false, scannedBytes: exactExternalInteger(pos), complete: false };
    const want = chunkLength(total - pos, SCAN_BLOCK);
    const block = await read(pos, want);
    if (!block.length) break;
    let buffer = block, base = pos;
    if (carry.length) {
      buffer = new Uint8Array(carry.length + block.length);
      buffer.set(carry);
      buffer.set(block, carry.length);
      base = carryAt;
    }
    const last = pos + BigInt(block.length) >= total;
    const blockOutStart = out.length;
    const utf8Ranges = [];
    let blockRunStart = runStart != null ? Math.max(0, Number(runStart - base)) : -1;
    let i = 0;
    for (; i < buffer.length; i++) {
      const n = utf8Len(buffer, i);
      if (n === -1 && !last) break;
      if (n <= 0 && blockRunStart >= 0) {
        if (runChars >= minLength) utf8Ranges.push([blockRunStart, i]);
        blockRunStart = -1;
      }
      if (n <= 0) { flush(); if (out.length > cap) break; continue; }
      if (runStart == null) { runStart = base + BigInt(i); runLen = 0; runDropped = 0; blockRunStart = i; }
      runChars++;
      if (runDropped === 0 && runLen + n <= runBuf.length) {
        for (let k = 0; k < n; k++) runBuf[runLen++] = buffer[i + k];
      } else {
        runDropped += n;
      }
      i += n - 1;
    }
    if (blockRunStart >= 0 && runChars >= minLength) utf8Ranges.push([blockRunStart, i]);
    if (typeof scanUtf16Buffer === 'function' && msg.utf16 !== false && out.length <= cap && i >= 4) {
      const active = filter && base < filter.end && base + BigInt(i) > filter.start ? filter : null;
      const u16 = scanUtf16Buffer(buffer.subarray(0, i), {
        minLength, maxLength: MAX_STRING_CHARS, limit: cap + 1 - out.length,
        utf16: msg.utf16 ?? 'both', excludeRanges: utf8Ranges, interpreter: active, base,
      });
      for (const hit of u16) {
        if (out.length > cap) break;
        const text = hit.text.replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
        out.push({ addr: BigInt(region.vmAddr) + base + BigInt(hit.offset), offset: exactExternalInteger(base + BigInt(hit.offset)), text, byteLength: hit.byteLength, encoding: hit.encoding });
      }
      if (u16.length && out.length > blockOutStart) {
        const tail = out.splice(blockOutStart).sort((a, b) => a.offset - b.offset);
        out.push(...tail);
      }
    }
    carry = i < buffer.length ? buffer.slice(i) : new Uint8Array(0);
    carryAt = base + BigInt(i);
    pos += BigInt(block.length);
    progress(exactExternalInteger(pos), exactExternalInteger(total), out.length);
    await Promise.resolve();
  }
  if (pos >= total) flush();
  const isCapped = out.length > cap;
  return {
    results: out.slice(0, cap), cancelled: false, capped: isCapped,
    truncationReason: isCapped ? 'result-limit' : pos < total ? 'backend-partial' : total < regionBytes ? 'input-budget' : null,
    scannedBytes: exactExternalInteger(pos), complete: pos >= regionBytes && !isCapped,
  };
}

async function runSearch(msg, signal) {
  const region = regions.get(msg.regionId);
  if (!region) throw new Error('Unknown region.');
  if (msg.kind === 'num') {
    return searchWorkerNumbers({
      number:msg.number, region, from:boundedOffset(msg.from ?? 0, regionSize(region.size), 'search start'),
      cap:SEARCH_LIMIT, autoWasm:msg.autoWasm,
      read:(off, size) => readFileRange(BigInt(region.fileOffset) + off, size, signal),
      cancelled:() => signal.aborted, yieldTask:() => Promise.resolve(),
      progress:(done, all, hits) => self.postMessage({t:'searchProgress', requestId:msg.id, epoch:msg.epoch, done, all, hits}),
    });
  }
  if (msg.kind !== 'hex' && msg.kind !== 'text') return { cancelled: false, results: [], scanned: 0, capped: false, unsupported: true };
  const total = regionSize(region.size);
  const start = boundedOffset(msg.from ?? 0, total, 'search start');
  let pattern, mask = null;
  if (msg.kind === 'hex') {
    pattern = msg.hex?.bytes;
    if (!pattern?.length) throw new Error('Enter a hex pattern.');
    const rawMask = msg.hex?.mask;
    if (rawMask == null) {
      mask = new Uint8Array(pattern.length).fill(0xff);
    } else if ((Array.isArray(rawMask) || ArrayBuffer.isView(rawMask)) && rawMask.length === pattern.length) {
      mask = rawMask;
    } else {
      throw new Error('Hex search mask length must match pattern length.');
    }
  } else {
    const q = String(msg.query || '');
    if (!q) throw new Error('Enter text to search for.');
    // This is a byte-oriented search, so preserve the query's exact UTF-8
    // encoding. Unicode toLowerCase() can change code points (including
    // supplementary-plane characters) and cannot be mirrored safely on raw
    // haystack bytes without decoding and retaining a byte/address map (#5940).
    // Keep the established ASCII-insensitive contract by folding both byte
    // operands with lower() during comparison; non-ASCII bytes remain exact.
    pattern = new TextEncoder().encode(q);
  }
  const isText = msg.kind === 'text';
  const isHex = msg.kind === 'hex';
  const matcher = compileBytePattern(pattern, mask, isText);
  const results = [];
  let pos = start, carry = new Uint8Array(0), capped = false;
  while (pos < total && !capped) {
    if (signal.aborted) return { cancelled: true, results, scanned: exactExternalInteger(pos - start), capped: false };
    const block = await readFileRange(BigInt(region.fileOffset) + pos, chunkLength(total - pos, SCAN_BLOCK), signal);
    const joined = carry.length ? concat(carry, block) : block;
    const base = pos - BigInt(carry.length);
    for (let i = 0; i <= joined.length - pattern.length; i++) {
      if (matcher) {
        i = matcher.find(joined, i);
        if (i < 0) break;
      } else {
        let ok = true;
        for (let j = 0; j < pattern.length; j++) {
          const actual = isText ? lower(joined[i + j]) : joined[i + j];
          const expected = isText ? lower(pattern[j]) : pattern[j];
          if (isHex ? ((actual & mask[j]) !== expected) : actual !== expected) { ok = false; break; }
        }
        if (!ok) continue;
      }
      const byteOff = base + BigInt(i);
      if (results.length >= SEARCH_LIMIT) { capped = true; break; }
      results.push({ row: exactExternalInteger(byteOff / BigInt(ROW_BYTES)), addr: BigInt(region.vmAddr) + byteOff, byteOff: exactExternalInteger(byteOff) });
    }
    pos += BigInt(block.length);
    carry = pattern.length > 1 ? joined.slice(Math.max(0, joined.length - pattern.length + 1)) : new Uint8Array(0);
    self.postMessage({
      t: 'searchProgress', requestId: msg.id, epoch: msg.epoch,
      done: exactExternalInteger(pos - start), all: exactExternalInteger(total - start), hits: results.length,
    });
  }
  return { cancelled: false, results, scanned: exactExternalInteger(pos - start), capped };
}

function lower(byte) { return byte >= 65 && byte <= 90 ? byte + 32 : byte; }
function concat(a, b) { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; }

/** @param {bigint} at */
function vmRegionAt(at) {
  const hit = entry => ({ region:entry.region, offset:entry.fileOffset + (at - entry.start), available:entry.end - at });
  if (vmRegionIndexDisjoint) {
    let lo = 0, hi = vmRegionIndex.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const entry = vmRegionIndex[mid];
      if (at < entry.start) hi = mid - 1;
      else if (at >= entry.end) lo = mid + 1;
      else if (!isNonAllocableRegion(entry.region)) return hit(entry);
      else break;
    }
  } else {
    for (let i = 0; i < vmRegionList.length; i++) {
      const entry = vmRegionList[i];
      if (isNonAllocableRegion(entry.region)) continue;
      if (at >= entry.start && at < entry.end) return hit(entry);
    }
  }
  return null;
}

// REG-T3-UNMAPPED-BSS (tests/macho-large-image-metadata.test.mjs):
// a registered read at 182 enters a segment at 184. Only bytes through
// 187 are readable, whether 188 starts __bss or a segment's zero-fill tail.
// resolveVirtualMapping built the canonical runs, including overlap winners.
function clipUnmappedMachORead(at, hit, owner, requested) {
  const runs = owner._mappingLookups.virtual?.runs;
  if (!runs) return hit;
  const end = at + (hit.available < requested ? hit.available : requested);
  let lo = 0, hi = runs.starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (runs.starts[mid] <= at) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i + 1 < runs.starts.length && runs.starts[i] < end; ++i) {
    const mapping = runs.owners[i];
    if (!mapping) continue;
    const fileEnd = mapping.address + mapping.fileSize;
    const zero = fileEnd > runs.starts[i] ? fileEnd : runs.starts[i];
    if (zero < end && zero < runs.starts[i + 1]) return { ...hit, available:zero - at };
  }
  return hit;
}

/** @param {bigint} at */
function vmToFile(at, hit, owner, requested) {
  const mapping = owner?.resolveVirtualMapping?.(at);
  // REG-T3-REGISTERED-FAT (tests/macho-large-image-metadata.test.mjs):
  // a registered 0x4068 must match VA 104 in that slice. Padding or a
  // mismatched 0x4067 cannot certify a file read at the requested address.
  if (hit && owner?.metadata?.fat && (mapping?.kind !== 'file'
    || owner.fileOffset + mapping.offset !== hit.offset)) return null;
  if (!mapping) {
    return hit && owner?.format === 'macho' && !owner.metadata?.fat
      ? clipUnmappedMachORead(at, hit, owner, BigInt(requested)) : hit;
  }
  // REG-T3-ELF-REMAP (tests/macho-large-image-metadata.test.mjs):
  // VA 0x400000 moved from 0x1000 to 0x2000 must agree with chunk.
  // Keep canonical runs clipped and never expose Mach-O __bss bytes.
  const registered = hit && !owner.metadata?.fat && registeredRegions.has(hit.region);
  if (registered && owner.format === 'elf' && mapping.kind !== 'file') return hit;
  // REG-T3-VM-RUN (tests/macho-large-image-metadata.test.mjs): a FAT
  // segment covers 0x1002..0x1006, but __bss owns 0x1004 onward. Both
  // descriptor and fallback reads must stop after two file-backed bytes.
  if (mapping.kind !== 'file') return null;
  // REG-T3-SHIFTED-BSS (tests/macho-large-image-metadata.test.mjs):
  // shifting thin Mach-O VA 184 to file offset 192 changes the bytes
  // but __bss at VA 188 still ends the run after four bytes.
  const canonical = owner.fileOffset + mapping.offset;
  const shifted = registered && canonical !== hit.offset;
  if (shifted && owner.format !== 'macho') return hit;
  const offset = shifted ? hit.offset : canonical;
  const boundary = owner._nextMappingBoundary(at, mapping.mapping);
  let available = shifted ? hit.available : BigInt(owner.fileSize) - BigInt(mapping.offset);
  if (mapping.available < available) available = mapping.available;
  if (boundary != null && boundary - at < available) available = boundary - at;
  if (hit?.offset === offset && hit.available < available) available = hit.available;
  return { region:hit?.offset === offset ? hit.region : null, offset, available };
}

// REG-T3-FAT-LAYOUT (tests/macho-large-image-metadata.test.mjs):
// a 4-byte read at 0x4100 must not require symbols or chains at 0x24000.
// Retain one alternate layout per open, separate from full pointer images.
const alternateLayouts = new WeakMap();
async function readAtAddress(msg, signal) {
  const at = BigInt(msg.addr), region = vmRegionAt(at);
  let owner = image;
  const slices = image?.metadata?.fat?.slices;
  if (region && slices?.length) {
    // REG-T3-REGISTERED-FAT (tests/macho-large-image-metadata.test.mjs):
    // VA 104 can map to 0x4068 or 0x8068. Use the registered slice's
    // canonical run even when the other slice was selected at open.
    const start = BigInt(region.region.fileOffset);
    const index = slices.findIndex(slice => start >= slice.offset && region.offset < slice.offset + slice.size);
    if (index < 0) return { found:false };
    if (index !== selectedFatSliceIndex(image)) {
      const opened = image, input = source;
      const cached = alternateLayouts.get(opened);
      if (cached?.index === index) owner = cached.layout;
      else {
        const { readMachOSegmentLayout } = await import('../binary/macho-core.js');
        owner = await readMachOSegmentLayout(input, slices[index], signal);
        if (opened !== image || input !== source || signal.aborted) return { found:false };
        alternateLayouts.set(opened, { index, layout:owner });
      }
    }
  }
  const rawLen = msg.len == null ? 256 : Number(msg.len);
  // REG-MACHO-READ-STATUS (tests/macho-large-image-metadata.test.mjs):
  // a 4-byte request at EOF-2 returns two usable bytes with explicit coverage.
  const requestedBytes = Math.max(0, Number.isFinite(rawLen) ? Math.floor(rawLen) : 256);
  const requested = Math.min(requestedBytes, 1 << 20);
  const hit = vmToFile(at, region, owner, requested);
  if (!hit) return { found: false };
  const remaining = source.size - hit.offset;
  const available = hit.available < remaining ? hit.available : remaining;
  if (hit.offset < 0n || available <= 0n) return { found: false };
  const length = Number(available < BigInt(requested) ? available : BigInt(requested));
  const rawBytes = await readFileRange(hit.offset, length, signal);
  // REG-IPAD-TRANSFER: aligned iPad read-ahead can alias a full 64 KiB cache page.
  const bytes = rawBytes.slice();
  const result = { found: true, region: hit.region?.name || null, fileOffset: hit.offset, bytes,
    requestedBytes, complete:length === requestedBytes, truncated:length < requestedBytes,
    truncationReason:length < requested ? 'range-end' : length < requestedBytes ? 'read-limit' : null,
    transferredOwnedBytes: true };
  if (msg.text) {
    const end = bytes.indexOf(0);
    result.text = decoder.decode(end >= 0 ? bytes.subarray(0, end) : bytes);
    result.terminated = end >= 0;
  }
  result.__transfer = [bytes.buffer];
  return result;
}

function metadataPageInteger(value, fallback, minimum, label) {
  const resolved = value ?? fallback;
  if (typeof resolved !== 'number' || !Number.isSafeInteger(resolved) || resolved < minimum) {
    throw new RangeError(`metadata ${label} must be a ${minimum === 0 ? 'non-negative' : 'positive'} safe integer`);
  }
  return resolved === 0 ? 0 : resolved;
}

async function metadataPage(msg, signal) {
  if (!image) throw new Error('No parsed universal binary is open.');
  const selected = await pointerImageForSlice(msg.sliceIndex, signal);
  if (!selected) throw new Error('Invalid Mach-O slice index.');
  const collections = {
    segments: selected.segments, sections: selected.sections, imports: selected.imports, exports: selected.exports,
    symbols: selected.symbols, relocations: selected.relocations, functions: selected.functions, libraries: selected.libraries,
  };
  if (msg.kind === 'summary') {
    const capability = selected === image
      ? descriptor?.capability || null
      : describeBinaryImage(selected, {
        name:file?.name || 'binary',
        engine:{ arm64:selected.arch === 'arm64' || selected.arch === 'arm64e', arm64e:selected.arch === 'arm64e', verified:false },
      }).capability;
    return { summary:selected.summary(), metadata:selected.metadata, capability };
  }
  const list = Object.hasOwn(collections, msg.kind) ? collections[msg.kind] : null;
  if (!list) throw new Error(`Unknown metadata kind: ${msg.kind}`);
  const start = metadataPageInteger(msg.start, 0, 0, 'start');
  const limit = Math.min(5000, metadataPageInteger(msg.limit, 500, 1, 'limit'));
  // REG-MACHO-RETRY (tests/macho-large-image-metadata.test.mjs): the
  // last page of a budget-cut function list still describes a partial image.
  const partial = machOParseIncomplete(selected);
  return { kind: msg.kind, start, total: list.length,
    ...(partial && { complete:false, partial:true, reasons:selected.metadata.machoMetadata?.reasons?.slice() || [] }),
    items: list.slice(start, start + limit), next: start + limit < list.length ? start + limit : null };
}

function memoryStats() {
  const sourceStats = source?.memoryStats?.() || {};
  return {
    ...sourceStats,
    functionsIndexed: image?.functions?.length || 0,
    stringsIndexed: 0,
    estimatedMemory: (sourceStats.bytesCached || 0) + ((image?.functions?.length || 0) * 64) + ((image?.symbols?.length || 0) * 96),
  };
}
