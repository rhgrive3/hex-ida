/*
 * Design philosophy: 「証拠の地図帳」。日本語を主軸に、現在地・根拠・次の行動を接続する。
 *
 * アプリの骨組み。
 * store・worker・ビューアと、画面の枠（タイトルバー、ツールバー、状態表示）、
 * それに panels.js のシート群をつなぐ。
 */
import { fileBackedRegionForAddress, isStringCandidate, isUnmappedFileRegion, regionHasFileBackedBytesAt } from './binary/region-lookup.js';
import { Store, loadPrefs, persistPrefFields, fileIntegrityDiagnostics } from './state.js';
import { initHexEngineWasmAsync, getHexEngineStatus, requestUsesEngine } from './core/hex-engine-bridge.js';
// REG-BOOT-LONGTASK (tests/perf/long-task.spec.mjs, run 52672937635): decoding
// and compiling the embedded 4.7MB WASM synchronously during app.js module
// evaluation added ~30ms (decodeBase64 + GC + compile start) to the boot long
// task. Schedule browser pre-warming on the next task; callers requiring WASM
// still await initHexEngineWasmAsync() directly.
if (typeof window !== 'undefined' && typeof setTimeout === 'function') {
  setTimeout(() => { void initHexEngineWasmAsync(); }, 0);
} else {
  void initHexEngineWasmAsync();
}
import { Backend } from './backend.js';
import { CodeViewer } from './viewer.js';
import { addrHex, addrText, sizeText } from './format.js';
import { alertDialog, toast, reportAppearanceSave, measuredBar, measuredFraction, closeTopSheet, closeAllSheets, closeMenu, menu } from './ui.js';
import { rangeCopyMenu, copyRange } from './rangecopy.js';
import { t, setLang, detectLang, lang, isJa, pick, groupedWarningTexts, plainWarningText, warningEffectText } from './i18n.js';
import { SymbolIndex, EMPTY_INDEX, deferLargeDiscovery } from './symbols.js';
import { LRU } from './lru.js';
import { clearBriefCache } from './arm64.js';
import { clearAnalysisCache, analyzeFunctionCached, supportsArm64SemanticAnalysis } from './analyze.js';
import { proveFunctionEnd, trimModelToProvenEnd } from './analysis/function-end-proof.js';
import { buildOverlay } from './narrate.js';
import { buildObjcRuntimeModel, buildObjcRuntimeIndex, filterSharedImpNames } from './objc.js';
import { buildSwiftMetadataModel, buildSwiftRuntimeIndex, resolveSwiftDispatch } from './swift.js';
import { fingerprintFunctions } from './fingerprint/index.js';
import { autoIndices, scanOrderOps, symbolWindowEnds } from './analysis/auto-structure-wasm.js';
import { recognizeSymbols, rankApplicationFunctions } from './recognition/classifier.js';
import { KnowledgeDB } from './knowledge/index.js';
import { FieldIndex, EMPTY_FIELDS } from './fields.js';
import { artifactSourceGeneration, sourceObjectId, ProgramIndex, mergeProgramScans, PROGRAM_MERGE_LIMITS } from './program.js';
import { normalizeSchemaRecoveryLimit, recoverSchemas } from './schema.js';
import { annotateSchemaResult, dependencyCompleteness, schemaDependencyGeneration, schemaResultSatisfies } from './analysis/schema-recovery-contract.js';
import { NoteStore, typeBeforeEdit, noteKeyFromBinaryId, findLegacyV3NoteKey, legacyV2NoteKeyFor, legacyNoteKeyForSlice, EMPTY_NOTES } from './names.js';
import { validatePatchEntries } from './project/index.js';
import { PatchSet, patchedInstructionDisplay, patchedBackendFor } from './patch.js';
import { uiRoot } from './ui-root.js';
import { PluginHost } from './plugins.js';
import { showTools, prettyName } from './tools.js';
import { NavigationHistory } from './navigation.js';
import { STRING_SCAN_BUDGET, CompactStringTable, computeStringBatchBudget, createStringCursor, isStringCursorStale, scanStringBatch } from './string-budget.js';
import { productDescriptor } from './platform/product-descriptor.js';
import { stableStringify } from './core/identity/index.js';
import { ProductWorkspace } from './workspace.js';
import { isNotesIdbAvailable, NotesIdbBackend } from './platform/notes-idb.js';
import { formatProjectError } from './project/errors.js';
import { createLazyAppAnalysisQueryAPI } from './analysis/query/lazy-app-adapter.js';
import { createPinpointEvidenceStore } from './analysis/pinpoint-evidence-store.js';
import { appProducerAbortError, onSignalAbort, questionGateFor, waitForAppDependency, waitForAppProducer, waitForInteractive } from './analysis/producer-wait.js';
import { clearSchemaRecoveryTasks } from './analysis/schema-recovery-task.js';
import { AnalysisResumeStore, captureAppAnalysisState, applyAppAnalysisState, bindCheckpointSource, noProgramRegionsRead, hasStaleDiscoveryReason, reusableProgramScan, overviewInputKey, storableOverview } from './cache/analysis-resume.js';
import {
  DELTA_SESSION_VERSION,
  BookmarkStore,
  MAX_BOOKMARKS,
  DeltaSessionStore,
  VALID_EXPLORER_FILTERS,
  VALID_EXPLORER_SORTS,
  VALID_FUNCTION_TABS,
  makeDeltaKey,
  deltaSliceMismatch,
  deltaTargetUnverified,
  countDeltaItems,
  serializeDeltaJson,
  parseDeltaJson,
} from './cache/delta-session.js';
import { attachV6Workbench, formatStagedAutoAnalysisStatus } from './ui/v6-workbench-bridge.js';
import { observeNavigationAnalysis, installFunctionAnalysisPresentation } from './ui/function-analysis-presentation.js';
import { isStrippedFunctionName, normalizeVaHex } from './analysis/common/v6-auto-contracts.js';
import { libraryClassesOf } from './vendors.js';
import { recordFallback } from './core/wasm-telemetry.js';


let _panelsModulePromise = null;
function panelsModule() {
  return _panelsModulePromise ||= import('./panels.js').catch((err) => {
    _panelsModulePromise = null;
    throw err;
  });
}
function lazyPanel(name) {
  return (...args) => panelsModule().then((module) => module[name](...args));
}
const showFileInfo = lazyPanel('showFileInfo');
const showSections = lazyPanel('showSections');
const showJump = lazyPanel('showJump');
const showSearch = lazyPanel('showSearch');
const showDetail = lazyPanel('showDetail');
const showSettings = lazyPanel('showSettings');
const instructionMenu = lazyPanel('instructionMenu');
const showFunctions = lazyPanel('showFunctions');
const showStrings = lazyPanel('showStrings');
const showStructure = lazyPanel('showStructure');
const showHelp = lazyPanel('showHelp');
const showLearn = lazyPanel('showLearn');
const showGlossary = lazyPanel('showGlossary');
const showWelcome = lazyPanel('showWelcome');
const showFunctionSummary = lazyPanel('showFunctionSummary');
const showFeatures = lazyPanel('showFeatures');
const showInvestigate = lazyPanel('showInvestigate');
const showOverview = lazyPanel('showOverview');
const showFunctionReport = lazyPanel('showFunctionReport');
const showAccuracyNotes = lazyPanel('showAccuracyNotes');

const $ = (id) => document.getElementById(id);
const FUNCTION_DISCOVERY_GLOBAL_CAP = 400_000;
const pendingCheckpoints = new WeakMap();

// #9993 B195: reject unknown menu values before saving; stale stored values
// must retain the default theme, font size and note style (audit-9993-app-state).
const APP_THEMES = ['system', 'light', 'dark'];
const APP_TEXT_SIZES = ['s', 'm', 'l', 'xl'];
const APP_NOTE_STYLES = ['ja', 'pseudo', 'both'];
const RAW_ARCHITECTURES = new Map([['arm64', 'ARM64'], ['x86_64', 'x86-64'], ['riscv64', 'RISC-V 64']]);
function isRawFile(info) {
  return info?.format === 'Raw binary' && info.raw?.id === 'raw' && !info.slices?.length && !info.truncated;
}

// REG-RESUME-PARTIAL / REG-LIVE-ARTIFACT: the metadata on the array
// has the same meaning after a reload and during a same-slice retry.
/** @param {Array<unknown> & {__hexAutoWasm?:boolean, complete?:boolean, truncated?:boolean}} index */
function completedStringIndex(index) {
  return Array.isArray(index) && index.__hexAutoWasm !== false &&
    index.complete !== false && index.truncated !== true;
}

// REG-GOAL-INPUTS (tests/ux-review-51-staged-auto-analysis.test.mjs):
// rebuilding one string and zero calls after a patch cannot validate the
// old ranking. Keep weak identity tokens until ranking runs on the new pair.
const goalInputs = new WeakMap();
function rememberGoalInputs(app) {
  goalInputs.set(app, {
    source:artifactSourceGeneration(app),
    strings:sourceObjectId(app.stringIndex),
    graph:sourceObjectId(app.program),
  });
}

// REG-10218: a completed delta would skip the graph provider altogether.
// A summary can outlive its index. Require proof from the graph stage itself
// and never let a verified summary hide a loaded manual index.
function stagedCacheForProgram(cache, program, app = null) {
  if (!cache) return cache;
  const graph = cache.stages?.callgraph;
  const strings = app?.stringIndex;
  // REG-LIVE-ARTIFACT (tests/ux-review-51-staged-auto-analysis.test.mjs):
  // a live 4-call partial graph disproves a 99-call summary. A partial
  // string replacement also invalidates goals, independently of the graph.
  const matchesLiveGraph = !app || !program || (currentIndex(app, program, true) &&
    (program.callCount == null || program.callCount === graph?.callCount) &&
    (program.refCount == null || program.refCount === graph?.refCount));
  const keepGraph = graph?.completed === true && graph.autoWasm === true && matchesLiveGraph &&
    (!program || (program.__hexAutoWasm === true && !partialCallGraph(program)));
  const keepStrings = strings == null || (completedStringIndex(strings) &&
    currentIndex(app, strings) && strings.length === cache.stages?.strings?.count);
  let keepGoals = true;
  if (app && cache.stages?.goals?.completed) {
    const ranked = goalInputs.get(app);
    if (!ranked) rememberGoalInputs(app);
    else keepGoals = ranked.source === artifactSourceGeneration(app) &&
      ranked.strings === sourceObjectId(strings) && ranked.graph === sourceObjectId(program);
  }
  if (keepGraph && keepStrings && keepGoals) return cache;
  const stages = { ...cache.stages, goals:{ completed:false } };
  if (!keepGraph) stages.callgraph = { completed:false };
  if (!keepStrings) stages.strings = { completed:false };
  return { ...cache, stages, goalCandidatesSummary:[] };
}

// REG-LIVE-ARTIFACT: a different decoder or symbol generation can replace
// an index on the same slice. Check producer stamps when present, preserving
// compatibility with unstamped restored checkpoints.
function currentIndex(app, index, graph = false) {
  // REG-STAGE-SOURCE (tests/ux-review-51-staged-auto-analysis.test.mjs):
  // patches.version 0 → 1 invalidates both shortcuts and their dependent
  // goals. Only the first source can accept unstamped legacy checkpoints.
  if ((index.__hexSourceGeneration ?? 1) !== artifactSourceGeneration(app)) return false;
  if (graph && ((index.gen != null && index.gen !== app.symbols?.gen) ||
      hasStaleDiscoveryReason(index, app.symbols))) return false;
  if (index.__hexEpoch == null && index.__hexArtifact == null) return true;
  const identity = (app.backend?.binaryId ?? '') + '|slice:' + (app.store?.get?.('sliceIndex') ?? -1);
  const arch = graph ? '|arch:' + (app.store?.get?.('architecture') || app.currentSlice?.()?.capability?.architecture || 'unknown') : '';
  return index.__hexEpoch === app.backend?.gen && index.__hexArtifact === identity + arch;
}

function retryableGraphRead(program) {
  const coverage = program.completeness;
  // REG-STAGE-PARTIAL-RETRY (tests/ux-review-51-staged-auto-analysis.test.mjs):
  // "text:short-source" still needs a fresh read even with some usable edges.
  return coverage?.backendIncomplete === true || noProgramRegionsRead(program) || (Array.isArray(coverage?.reasons) &&
    coverage.reasons.some(reason => /(?:^|:)program-scan-(?:failed|cancelled)$/.test(reason)));
}

function partialCallGraph(program) {
  const graph = program.graphCompleteness;
  return retryableGraphRead(program) || program.completeness?.complete === false || program.statsComplete === false
    || graph?.callsComplete === false || graph?.refsComplete === false
    || Boolean(program.callsCapped || program.refsCapped);
}

// REG-RELOAD-STAGES (tests/reload-resume.test.mjs): the edit record outlives an
// app update and a failed checkpoint. Its "174,698 functions named, 1.2 million
// calls" then described data that was not there, or that another version had
// computed. A finished stage counts only when this version saved it and its
// data came back; otherwise it runs again.
function provenStagedCache(cache, app) {
  if (!cache) return cache;
  const restored = app._analysisRestore?.restored === true
    && cache.analysisIdentity === app.analysisResume?.analysisIdentity;
  const kept = {
    names:restored && !!app.symbols?.functionCount,
    // REG-RESUME-PARTIAL (tests/reload-resume.test.mjs): a partial string
    // or capped graph checkpoint cannot back an older "done" stage or its goals.
    strings:restored && completedStringIndex(app.stringIndex),
    callgraph:restored && !!app.program && !partialCallGraph(app.program),
  };
  if (kept.names && kept.strings && kept.callgraph) return cache;
  const stages = { ...cache.stages, goals:{ completed:false } };
  for (const id of ['names', 'strings', 'callgraph']) if (!kept[id]) stages[id] = { completed:false };
  return {
    ...cache, stages, goalCandidatesSummary:[],
    recoveredNamesSummary:kept.names ? cache.recoveredNamesSummary : null,
  };
}

// Recognition coverage budgets are analysis authority (#5447): only a
// primitive finite number may set them. Structured/junk values fall back to
// the supplied default instead of being coerced through Number().
function coverageBudgetNumber(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return value;
}

/**
 * Build the recognition state from the SymbolIndex function-start contract.
 *
 * Kept outside App so the state-producing behavior can be exercised without
 * constructing the browser UI.  The browser path and the regression harness
 * therefore share the exact same population, naming, window, completeness,
 * and knowledge-count logic.
 * @param {{
 *   sym?: import('./symbols.js').SymbolIndex | null,
 *   maxFunctions?: number,
 *   knowledgeLimit?: number,
 *   fields?: import('./fields.js').FieldIndex | null,
 *   knowledge?: { propagate?: Function } | null,
 *   binaryHash?: string | null,
 *   isCurrent?: () => boolean,
 * }} [opts]
 */
const nativeRecognition = new WeakSet();
export async function buildRecognitionState({
  autoWasm = false,
  sym,
  maxFunctions = 350_000,
  knowledgeLimit = 512,
  fields = EMPTY_FIELDS,
  knowledge = null,
  binaryHash = null,
  isCurrent = () => true,
} = {}) {
  if (!sym || sym === EMPTY_INDEX) return null;
  // #8712: knowledge providers are loaded only for automatic recognition.
  // Recheck the binding after the async import, before taking a snapshot.
  const native = autoWasm ? await import('./knowledge/auto-knowledge.js').catch(cause => {
    throw Object.assign(new Error('認識処理用の WASM モジュールを読み込めませんでした。ページを再読み込みしてください。'), {code:'AUTO_WASM_REQUIRED',cause});
  }) : null;
  const { nextTurn } = native ? await import('./core/steps.js') : { nextTurn:null };
  if (native) {
    if (!isCurrent()) return null;
    sym = autoIndices(null,sym).symbols;
  }
  // Recognition coverage is analysis authority: only a primitive finite number
  // may set the budgets, everything else falls back to the defaults (#5447).
  const total = sym.functionCount || 0;
  const plan = native ? native.recognitionPlan(maxFunctions, knowledgeLimit, total) : null;
  const count = plan?.count ?? Math.min(total, 500_000, Math.max(1_000, coverageBudgetNumber(maxFunctions, 350_000)));
  const functions = new Array(count);
  // REG-RECOGNITION-SPARSE: ranking only reads the empty input lists.
  // Reuse them until the fingerprint layer creates the public records.
  const empty = Object.freeze([]);
  const emptyMetadata = Object.freeze({});
  const emptySemantic = Object.freeze({ writes:empty, thresholds:empty });
  const indexed = autoWasm && sym instanceof SymbolIndex &&
    ['functionWindowBound','_functionEnd','_containmentBound','functionAnalysisWindow','functionEvidence']
      .every(key => sym[key] === SymbolIndex.prototype[key]);
  // REG-WINDOW-COLUMNS (wasm-auto-recognition.test.mjs). Built-in
  // ownership and provenance use the same canonical decimal key. Only
  // read the first class and count here, never copy a shared IMP list.
  const ownersByKey = indexed && fields instanceof FieldIndex &&
    fields.ownersOf === FieldIndex.prototype.ownersOf ? fields.methodOwner : null;
  const keys = ownersByKey?.size ? [] : null;
  let windows;
  for (let i = 0; i < count; i++) {
    if (!isCurrent()) return null;
    if (indexed && !(i & 8191)) windows = symbolWindowEnds(sym,i,Math.min(8192,count-i),keys);
    const address = sym.funcs[i], name = sym.nameAt?.(address) || null;
    const windowEnd = indexed ? windows[i & 8191] : (sym.functionWindowBound === SymbolIndex.prototype.functionWindowBound
      ? sym.functionWindowBound(address,i) : sym.functionWindowBound?.(address)) || null;
    const owners = ownersByKey ? keys && ownersByKey.get(keys[i & 8191]) : autoWasm ? fields?.ownersOf?.(address) : null;
    const owner = ownersByKey || owners ? owners?.[0] : fields?.ownerOf?.(address) || null;
    if (autoWasm) {
      const className = owner?.className;
      functions[i] = { address, name, windowEnd, ownerCount:className ? owners?.length ?? 1 : 0,
        objc:className ? { class:className } : null };
    } else {
      const swiftName = name && /^(.*)::method_(\d+)$/.exec(name);
      functions[i] = {
        address, name, size: windowEnd != null && windowEnd > address ? Number(windowEnd - address) : 0,
        objc: owner?.className ? { class: owner.className } : emptyMetadata,
        swift: swiftName ? { typeDescriptor: swiftName[1] } : emptyMetadata,
        strings: empty, calls: empty, imports: empty, semantic: emptySemantic, fieldAccessShape: empty,
      };
    }
    // REG-OVERVIEW-PACE. A microtask never lets a click or a repaint in.
    if ((i & 8191) === 8191) await (nextTurn ? nextTurn() : Promise.resolve());
  }
  if (nextTurn) await nextTurn();
  if (!isCurrent()) return null;
  const records = autoWasm ? recognizeSymbols(functions,isCurrent)
    : rankApplicationFunctions(fingerprintFunctions(functions), () => ({ notKnownVendor:true })).map(x => ({
      address:x.function.address, name:x.function.name || null, originalName:x.function.name || null,
      score:x.score, classification:x.classification.classification, confidence:x.classification.confidence,
      evidence:x.classification.evidence, fingerprint:x.function, knowledge:null, knowledgeConfidence:0, knowledgeSourceId:null,
    }));
  if (!records) return null;
  const knowledgeCount = plan?.limit ?? Math.min(records.length, 2_048, Math.max(0, coverageBudgetNumber(knowledgeLimit, 512)));
  const hits = plan ? new Uint32Array(Math.ceil(knowledgeCount)) : null;
  let knowledgeMatches = 0, knowledgeAmbiguous = 0;
  for (let i = 0; i < knowledgeCount; i++) {
    if (!isCurrent()) return null;
    try {
      const propagated = await knowledge?.propagate?.(records[i].fingerprint, { threshold: 0.84, ambiguityWindow: 0.035, ...(autoWasm ? {autoWasm:true} : {}) });
      if (propagated?.propagated) {
        const record = records[i];
        record.knowledge = propagated.candidate || null;
        record.name = record.knowledge?.names?.[0] || record.originalName;
        record.knowledgeConfidence = propagated.confidence || 0;
        record.knowledgeSourceId = propagated.sourceId || null;
        if (hits) hits[i] = 1;
        else knowledgeMatches++;
      } else if (hits) {
        hits[i] = propagated?.ambiguous ? 2 : propagated?.truncated ? 4 : 0;
      } else if (propagated?.ambiguous || propagated?.truncated) knowledgeAmbiguous++;
    } catch (error) {
      if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
      recordFallback('app:knowledge-lookup', error);
    }
    if ((i & 63) === 63) await Promise.resolve();
  }
  if (hits?.length) [knowledgeMatches, knowledgeAmbiguous] = native.recognitionTotals(hits);
  const covered = plan?.covered ?? (count === total);
  return {
    gen: sym.gen, records, total, scannedCount: count,
    complete: covered && sym.functionStartsComplete === true,
    truncationReason: covered ? (sym.functionStartsComplete === true ? null : 'function-discovery-incomplete') : 'function-budget',
    binaryHash, knowledge, knowledgeScanned: knowledgeCount, knowledgeMatches, knowledgeAmbiguous,
    knowledgeComplete: plan?.knowledgeComplete ?? (knowledgeCount === records.length),
  };
}

// Keep the App cache/epoch wrapper executable in integration tests without
// constructing the browser UI. App.ensureRecognition delegates to this seam,
// so tests exercise the same production state and completeness path.
export async function ensureRecognitionState(app, options = {}) {
  const sym = app?.symbols;
  if (!sym || sym === EMPTY_INDEX) return null;
  // The recognition state bakes in knowledge propagation results, so a
  // knowledge mutation must invalidate cached and in-flight recognition (#5723).
  const knowledgeRev = Number(app.knowledge?.revision ?? 0);
  const knowledgeIsCurrent = () => Number(app.knowledge?.revision ?? 0) === knowledgeRev;
  const strict = requestUsesEngine(app, options);
  if ((!strict || nativeRecognition.has(app.recognition)) && app.recognition && app.recognition.gen === sym.gen && app.recognitionKnowledgeRev === knowledgeRev) return app.recognition;
  const busy = app.recognitionBusy;
  if (busy && (!strict || busy.autoWasm) && busy.controller && app.recognitionBusyKnowledgeRev === knowledgeRev && !busy.controller.signal.aborted) {
    return waitForAppProducer(busy, options.signal ?? null);
  }
  const epoch = app.backend.gen;
  const max = Math.min(500000, Math.max(1000, coverageBudgetNumber(options.maxFunctions, 350000)));
  const knowledgeLimit = Math.min(2048, Math.max(0, coverageBudgetNumber(options.knowledgeLimit, 512)));
  const producerController = new AbortController();
  const producerState = { autoWasm: strict, controller: producerController, waiters: 0, settled: false, promise: null };
  const pending = (async () => {
    try { await app.ensureSwift(); } catch { recordFallback('app:catch_L204'); /* Swift metadata is optional */ }
    if (producerController.signal.aborted || epoch !== app.backend.gen || sym !== app.symbols || !knowledgeIsCurrent()) return null;
    // Symbol metadata can change while the async state build yields. Pin the
    // generation after optional metadata producers finish and reject any
    // snapshot that crosses a symbol-index or knowledge mutation.
    const symbolGen = sym.gen;
    const isCurrent = () => !producerController.signal.aborted && epoch === app.backend.gen && sym === app.symbols && sym.gen === symbolGen && knowledgeIsCurrent();
    const state = await buildRecognitionState({
      sym, autoWasm: strict, maxFunctions:max, knowledgeLimit, fields:app.fields, knowledge:app.knowledge,
      binaryHash:app.backend.contentHash || null,
      isCurrent,
    });
    if (state == null || !isCurrent()) return null;
    if (strict) nativeRecognition.add(state);
    app.recognition = state;
    app.recognitionKnowledgeRev = knowledgeRev;
    return state;
  })();
  producerState.promise = pending.finally(() => {
    if (app.recognitionBusy === producerState) {
      app.recognitionBusy = null;
      app.recognitionBusyKnowledgeRev = null;
    }
    producerState.settled = true;
  });
  app.recognitionBusy = producerState;
  app.recognitionBusyKnowledgeRev = knowledgeRev;
  return waitForAppProducer(producerState, options.signal ?? null);
}


// REG-IDB-HISTORY (tests/a3-type-var-edit-undo.test.mjs): when writing
// "delete" rejects, leave "fixed" on Undo and never publish Redo. Other
// edits and synchronous note stores keep their boolean return contract.
function replayHistory(app, direction, restoreEntry = null) {
  const undo = direction === 'undo';
  const from = undo ? app._undoStack : app._redoStack;
  const to = undo ? app._redoStack : app._undoStack;
  if (!restoreEntry && !from.length) return false;
  const entry = restoreEntry ?? from[from.length - 1];
  const replay = {entry, notes:app.notes, branched:false, cancelled:false, queued:[], done:null};
  const finish = ok => {
    // REG-HISTORY-ORDER (tests/a3-type-var-edit-undo.test.mjs): a new
    // comment above a pending variable Undo stays on Undo. Move only the
    // committed variable entry, and never repopulate a cleared session.
    if (restoreEntry) return ok && !replay.cancelled;
    const index = from.lastIndexOf(entry);
    // REG-REDO-BRANCH (tests/a3-type-var-edit-undo.test.mjs): after a
    // comment clears Redo, only a successful pending write belongs on Undo.
    if (replay.cancelled || (undo ? app._undoStack : app._redoStack) !== from) return false;
    if (index < 0 && (undo || !replay.branched)) return false;
    // REG-BULK-HISTORY (tests/a3-type-var-edit-undo.test.mjs): the
    // history picker needs an unsuccessful Undo to leave its row in place.
    if (!ok && (undo || entry.type === 'var' || entry.type === 'comment')) return false;
    if (index >= 0) from.splice(index, 1);
    if (!ok) return false;
    if (!undo) {
      entry._seq = app.nextEditSeq();
      entry._ts = Date.now(); // clock-ok: undo/redo timestamp fallback for UI ordering; not an analysis result
      entry._typeTxRevisionAtRecord = app.v6?.typeTx?.revision ?? null;
    }
    to.push(entry);
    if (to.length > app._undoLimit) to.splice(0, to.length - app._undoLimit);
    app._notifyUndoStateChanged();
    return true;
  };
  app._applyingUndo = true;
  try {
    const result = app._applyUndoEntry(entry, direction);
    if (!(result instanceof Promise)) return finish(result);
    app._historyPending = replay;
    replay.done = result.then(finish).finally(() => {
      if (app._historyPending === replay) app._historyPending = null;
    }).then(ok => {
      // REG-SAME-VAR (tests/a3-type-var-edit-undo.test.mjs): direct
      // edits queued behind Undo of fixed → delete start at delete only
      // if the write committed. Record them in submission order.
      if (!replay.cancelled && replay.notes === app.notes && replay.queued.length) {
        let before = ok ? (undo ? entry.before : entry.after) : replay.queued[0].before;
        for (const edit of replay.queued) {
          if (edit.after !== before) app.recordUndo({...edit, before});
          before = edit.after;
        }
      }
      return ok;
    });
    return replay.done;
  } finally {
    app._applyingUndo = false;
  }
}

// One display line contains several independently addressable words in hex.
// Preserve BigInt identities all the way through the localized counters.
function displayLineCount(app, total) {
  const words = app.viewer.wordsPerLine || 1;
  const lines = typeof total === 'bigint' ? (total + BigInt(words - 1)) / BigInt(words) : Math.ceil(total / words);
  // Variable-width instructions arrive after the first (empty) frame.
  if (app._statusPrefix && (app._displayWords !== words || app._displayLines !== lines)) {
    app.dom.stLeft.textContent = app._statusPrefix + t('status.rows', { n: lines.toLocaleString() });
    app._displayWords = words;
    app._displayLines = lines;
  }
  return lines;
}

function rowStatusText(app, row, total) {
  const lines = displayLineCount(app, total);
  const words = app.viewer.wordsPerLine || 1;
  const current = typeof row === 'bigint' ? row / BigInt(words) + 1n : Math.floor(row / words) + 1;
  return total ? t('status.rowOf', { cur: current.toLocaleString(), total: lines.toLocaleString() }) : '';
}

/** A table of jumps to imports. `stubs` is the Mach-O section type (js/macho.js); the names cover other readers. */
const STUB_SECTION = /^(?:__stubs|__objc_stubs|__auth_stubs|__stub_helper|__(?:pic)?symbol_?stub\w*|\.iplt|\.plt(?:\..*)?)$/;
const isStubRegion = (r) => r.stubs === true || [r.section, r.name].some((n) => STUB_SECTION.test(String(n ?? '')));

/** @type {WeakMap<object, any[]>} what the Objective-C names in these symbols were read from */
const objcReads = new WeakMap();

// REG-ORDINARY-MEMO-RECOVERY-BADGE: a separately retained recovery
// warning does not by itself mean the current primary autosave failed.
// Only classify the active note store's own recovery warning this way.
function ordinaryMemoRecoveryWarning(app,error) {
  const notes=app.notes;
  // Recovery reads may replace the warning object with a fresh instance.
  // The active note store must still own the same recovery category, and
  // any actual primary save error takes precedence in the caller.
  const matches=warning=>!!(warning&&(error===warning||(typeof error?.code==='string'&&error.code===warning.code)));
  return !!(error&&notes&&(matches(notes.legacyMigrationRecoveryError)||matches(notes.ordinaryMemoRecoveryError)));
}
function currentPrimarySaveError(app) {
  // REG-DELTA-RECOVERY-STATUS (#10298): validation/size failures have no
  // pending fallback. Keep the receipt scoped to the active file and slice.
  const failure = app._deltaSaveFailure;
  return app._pendingFallbackError?.() || app.notes?.lastSaveError || app.workspace?.lastAutosaveError ||
    (failure && failure.epoch === app.backend?.gen && failure.key === app._currentDeltaKey() ? failure.error : null);
}
function ordinaryMemoRecoveryOnly(app,error=app._lastSaveError) {
  return ordinaryMemoRecoveryWarning(app,error)&&!currentPrimarySaveError(app);
}
function saveErrorBadgeLabel(app) {
  return t(ordinaryMemoRecoveryOnly(app)?'status.memoRecovery':'status.saveFailed');
}

export class App {
  get analysisEpoch() { return this.backend ? this.backend.analysisEpoch : -1; }

  constructor() {
    this.store = new Store();
    this.prefs = loadPrefs();
    if (!APP_THEMES.includes(this.prefs.theme)) delete this.prefs.theme;
    if (!APP_TEXT_SIZES.includes(this.prefs.textSize)) delete this.prefs.textSize;
    if (!APP_NOTE_STYLES.includes(this.prefs.noteStyle)) delete this.prefs.noteStyle;
    this.detailRefresh = null;
    this.capstoneVersion = '5';
    this.preferredMode = 'asm';
    this.symbols = EMPTY_INDEX;
    this.sampleOpen = false;
    // 直近に解析した関数の Semantic Model。ビューアはここから作った表を引くだけ。
    this.semantic = null;
    this.featureIndex = null;   // 機能から探すための文字列の索引（ファイル単位）
    this.stringIndex = null;    // 収集済みの文字列（ファイル単位でキャッシュ）
    this.program = null;        // ProgramIndex — 呼び出し関係とデータ参照
    this.programScan = null;    // worker から受け取った生の走査結果
    this.programKey = null;     // 索引がどのセクションのものか
    this.programBusy = null;    // 走査中の Promise（二重に走らせない）
    this.programBusyEpoch = -1;
    this._programBusyControl = null;
    this._functionsBusyControl = null;
    this.shapes = null;         // 値のふるまい（shapes.js）。名前のないアプリ向けの土台。
    this.shapesBusy = null;
    this.shapesBusyEpoch = -1;
    this.schemas = null;        // データファイルの表（schema.js）
    this.schemasBusy = null;
    this.schemasBusyEpoch = -1;
    this.schemasBusyGeneration = -1;
    this.functionsBusy = null;
    this.functionsBusyEpoch = -1;
    this.stringsBusy = null;
    this.stringsBusyEpoch = -1;
    this.cryptoScan = null;
    this.cryptoScanBusy = null;
    this.cryptoScanBusyEpoch = -1;
    this.lastGoal = null;       // 直近に調べた目的
    this.lastGoalContext = null;
    this.pinpointEvidence = createPinpointEvidenceStore();
    // Objective-C のクラスとフィールド。x0+0x20 を self.hp と言えるようにする索引。
    this.fields = EMPTY_FIELDS;
    this.objcModel = null;
    this.objcModelSource = null;
    this.objcRuntime = null;
    this.objcBusy = null;
    this.objcBusyEpoch = -1;
    this._lifecycleController = typeof AbortController === 'function' ? new AbortController() : null;
    this.swiftModel = null;
    this.swiftModelSource = null;
    this.swiftRuntime = null;
    this.swiftBusy = null;
    this.swiftBusyAbort = null;
    this.swiftBusyEpoch = -1;
    this.recognition = null;
    this.recognitionBusy = null;
    this.knowledge = new KnowledgeDB();
    this.symbolsReadyEpoch = -1;
    this.analysisBaseSymbolsReady = null;
    /* 自分で付けた名前・メモ・型（names.js）。ファイルごとに保存される。 */
    this.notes = EMPTY_NOTES;
    this.noteAttachController = null;
    this.notesIdb = isNotesIdbAvailable() ? new NotesIdbBackend() : null;
    if (Boolean(this._isEphemeralMode?.())) this.notesIdb = null;
    this._openSequence = 0;
    this._lastSaveErrorToastAt = 0;
    this._saveErrorActive = false;
    this._lastSaveError = null;
    this._lastSaveErrorMessage = '';
    this._saveErrorBadgeText = '';
    this._saveErrorRecoveryOnly = false;
    this._deltaSaveTimer = null;
    this._welcomeTimer = null;
    this._resizeTimer = null;
    this._sampleGuideTimer = null;
    this._analyzeSeq = 0;
    this._applyingDelta = false;
    this.lastDeltaRestore = null;
    this.onDeltaRestored = null;
    this.restoredRoutePath = null;
    this.uiResume = { explorerFilter: 'all', explorerSort: 'address', explorerHideLibrary: true, lastFunctionTab: null };
    this._deltaReadyEpoch = -1;
    this._deltaReadySlice = -1;
    this._undoStack = [];
    this._redoStack = [];
    this._undoLimit = 20;
    this._applyingUndo = false;
    this._historyPending = null;
    this._editHistorySeq = 0;
    this.bookmarks = new BookmarkStore({
      onChange: () => {
        this.viewer?.invalidate?.();
        if (this._applyingDelta) return;
        this.scheduleDeltaSave();
        this.workspace?.autosave?.();
      },
    });
    this.deltaSession = new DeltaSessionStore();
    this.store.subscribe((_state, patch) => {
      if (patch && 'patches' in patch && !this._applyingDelta && this._isDeltaReady()) {
        this.scheduleDeltaSave();
      }
      // 関数探し（自動解析の前段）が始まった・終わったら、左下の表示も合わせる。
      if (patch && ('symbolsReady' in patch || 'fileInfo' in patch || 'fileLoading' in patch) && this.dom?.stAuto) {
        try { this._renderAutoAnalysisStatus(); } catch { recordFallback('app:catch_L335'); /* non-fatal */ }
      }
    });
    /* 命令の書き換え（patch.js）。保存を選ぶまでファイルには触らない。 */
    this.patches = this._createPatchSet();
    /* 追加した機能（plugins.js）。 */
    this.plugins = new PluginHost(this);

    /* 端末の言語に合わせる。ここを 'ja' 決め打ちにしていたころ、
       英語の端末でもツールバーが日本語のままだった。 */
    setLang(this.prefs.lang || detectLang());

    const $btn = (id) => /** @type {HTMLButtonElement | null} */ ($(id));
    this.dom = {
      app: $('app'),
      name: $('tb-name'),
      sub: $('tb-sub'),
      open: $btn('btn-open'),
      /* Welcome-screen open button. The titlebar's own Open is re-bound by the
         canonical UI bootstrap, so this one keeps its own id. */
      open2: $btn('btn-open-welcome'),
      sample: $btn('btn-sample'),
      guide: $btn('btn-guide'),
      learn: $btn('btn-learn-2'),
      help: $btn('btn-help'),
      more: $btn('btn-more'),
      modeSwitch: $('mode-switch'),
      explain: $btn('btn-explain'),
      sections: $btn('btn-sections'),
      investigate: $btn('btn-investigate'),
      tools: $btn('btn-tools'),
      functions: $btn('btn-functions'),
      strings: $btn('btn-strings'),
      struct: $btn('btn-struct'),
      jump: $btn('btn-jump'),
      overflow: $btn('btn-overflow'),
      search: $btn('btn-search'),
      select: $btn('btn-select'),
      selbar: $('selbar'),
      selCount: $('sel-count'),
      selRange: $('sel-range'),
      selAll: $btn('btn-sel-all'),
      selCopy: $btn('btn-sel-copy'),
      selDone: $btn('btn-sel-done'),
      addrCur: $('addr-cur'),
      addrRegion: $('addr-region'),
      addrRange: $('addr-range'),
      colhead: $('colhead'),
      viewport: $('viewport'),
      rows: $('rows'),
      scrubber: $('scrubber'),
      thumb: $('scrub-thumb'),
      empty: $('empty'),
      loading: $('loading'),
      loadingText: $('loading-text'),
      loadingStep: $('loading-step'),
      loadingTrack: $('loading-track'),
      loadingMeta: $('loading-meta'),
      stLeft: $('st-left'),
      stRight: $('st-right'),
      navHistory: $('nav-history'),
      navBack: $btn('nav-back'),
      navForward: $btn('nav-forward'),
      navCrumbs: $('nav-crumbs'),
      integrityBanner: $('integrity-banner'),
      fileInput: /** @type {HTMLInputElement | null} */ ($('file-input')),
    };

    this.navigation = new NavigationHistory({
      onChange: (state) => {
        this.renderNavigation(state);
        if (!this._applyingDelta) this.scheduleDeltaSave();
      },
      onNavigate: (entry) => this.restoreNavigation(entry),
    });

    this.backend = new Backend();
    const profile = this.backend.memoryProfile;
    if (profile) {
      this.__hexDecompileCache = new LRU(profile.decompilations);
      this.backend.onMemoryPressure = () => {
        this._listingWindow?.controller.abort();
        this._listingWindow = null;
        this.__hexDecompileCache.clear();
        // In-flight queries still hold the old cache until they settle.
        this.__hexDecompileCache = new LRU(profile.decompilations);
        /** @type {any} */ (this)._pseudocodeCache?.clear();
        clearBriefCache();
        clearAnalysisCache();
        this.viewer.releaseTransientRows();
      };
      this.backend.onMemoryResume = () => this.viewer.resumeTransientRows();
    }
    this.backend.onChunk = (regionId, chunk) => {
      this.viewer.chunkArrived(regionId, chunk);
      if (this.detailRefresh) this.detailRefresh();
    };
    this.backend.onFatal = (message) => {
      this.setBusy(false);
      alertDialog(t('err.engineTitle'), friendly(message));
    };

    this.viewer = new CodeViewer({
      viewport: this.dom.viewport,
      rows: this.dom.rows,
      instructionDetail: $('instruction-detail'),
      backend: this.backend,
      deferMeasure: true,
      onTopChange: (row, addr) => this.onTopChange(row, addr),
      onSelect: (row) => this.onSelectRow(row),
      // 選んである行をもう一度クリック／タップしたときだけ「この 1 行の意味」を開く。
      onReselect: (row) => this.openRowDetail(row),
      onLongPress: (row, x, y) => instructionMenu(this, row, x, y),
      // ダブルクリック: 分岐・呼び出し先があればそこへ移動する（書き換えはメニューか A キーから）。
      onFollowRow: () => {
        clearTimeout(this._detailTimer);
        this._detailTimer = 0;
      },
      onRangeChange: () => this.updateSelectionBar(),
      onJumpTarget: (addr) => this.goToAddress(addr, { announce: true, label: this.symbols?.nameAt?.(addr) || null }),
      onVariableBoundaryNotice: ({ direction, address, cause }) => toast(cause
        ? pick(`0x${address.toString(16)} から${direction === 'forward' ? '後' : '前'}の命令を読み込めませんでした。`, `Could not read the instructions ${direction === 'forward' ? 'after' : 'before'} 0x${address.toString(16)}.`)
        : pick('この上の命令は、区切りがずれて見えることがあります。', 'Instructions above this point may start at the wrong byte.')),
    });
    this.viewer.setBookmarks?.(this.bookmarks);
    this.viewer.slotCommentsFor = (start, end) => this._listingSlotComments(start, end);
    this.viewer.setCommentProvider?.((addr) => this.notes?.comment?.(addr) || null);
    this.viewer.setPatchProvider?.((addr) => patchedInstructionDisplay(this.patches, addr));
    this.viewer.attachScrubber(this.dom.scrubber, this.dom.thumb);
    this.workspace = new ProductWorkspace(this);
    this.workspace.setIdb?.(this.notesIdb);
    this.workspace.onAutosaveError = (err) => this._reportSaveError(err);
    this.workspace.onRestoreError = (err) => this._reportRestoreError(err);
    this.workspace.onAutosaveSuccess = () => this._clearSaveError();
    if (this.workspace && typeof this.workspace.autosave === 'function' && !this.workspace.autosave.__deltaWrapped) {
      const origAutosave = this.workspace.autosave.bind(this.workspace);
      const annSignature = (arr) => {
        if (!Array.isArray(arr)) return arr == null ? '' : String(arr);
        let sig = String(arr.length);
        for (let i = 0; i < arr.length; i++) {
          const item = arr[i];
          if (!item || typeof item !== 'object') {
            sig += '|' + String(item);
          } else {
            sig += '|' + String(item.id ?? i) + ':' + String(item.updatedAt ?? item.createdAt ?? '') + ':' + String(item.text ?? item.note ?? item.title ?? '');
          }
        }
        return sig;
      };
      const sameShallow = (a, b) => {
        if (a === b) return true;
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
        return true;
      };
      let prevAnnRef = this.projectAnnotations;
      let prevAnnItems = Array.isArray(this.projectAnnotations) ? this.projectAnnotations.slice() : null;
      let prevAnnSig = annSignature(this.projectAnnotations);
      const wrappedAutosave = (...args) => {
        const result = origAutosave(...args);
        const curRef = this.projectAnnotations;
        const curSig = annSignature(curRef);
        const changed = curRef !== prevAnnRef
          || curSig !== prevAnnSig
          || !sameShallow(curRef, prevAnnItems);
        if (changed) {
          prevAnnRef = curRef;
          prevAnnItems = Array.isArray(curRef) ? curRef.slice() : null;
          prevAnnSig = curSig;
          if (!this._applyingDelta) this.scheduleDeltaSave();
        }
        return result;
      };
      wrappedAutosave.__deltaWrapped = true;
      this.workspace.autosave = wrappedAutosave;
    }
    this.analysisQueries = createLazyAppAnalysisQueryAPI(this);
    this.analysisResume = new AnalysisResumeStore();
    this.analysisResumeReady = Promise.resolve(false);
    this.activeProject = null;
    this.stagedGoalCandidates = [];
    this.v6 = attachV6Workbench(this);
    this.v6Workbench = this.v6;
    this._lastIngestedWasmAnalysis = null;
    this._unsubAutoAnalysisStatus = this.v6?.subscribeAutoAnalysis?.((state) => {
      this._renderAutoAnalysisStatus(state);
    }) || null;
    installFunctionAnalysisPresentation(this);
    this._reinstallPresentationWrapper = () => installFunctionAnalysisPresentation(this);

    this.layout();
    this.applyTheme(this.prefs.theme || 'system');
    this.applyTextSize(this.prefs.textSize || 'm', { measure: false });
    this.store.set({ hexJoined: !!this.prefs.hexJoined });
    this.viewer.setHexJoined(!!this.prefs.hexJoined);
    if (this.prefs.explain == null) this.prefs.explain = true;   // 初心者向けなので既定でオン
    this.viewer.setNotes(this.prefs.explain, this.prefs.noteStyle || 'ja', { measure: false });

    this.bind();
    this.applyLabels();
    this.updateChrome();
    // REG-BOOT-LONGTASK (tests/perf/long-task.spec.mjs, run 52672937635): defer
    // the initial style/layout read until the browser has finished the boot task
    // and can coalesce it with the first frame.
    if (typeof requestAnimationFrame === 'function') {
      const bootMeasureFrame = requestAnimationFrame(() => {
        if (!this.viewer?.disposed) this.viewer?.measure?.();
      });
      this._lifecycleController?.signal?.addEventListener?.('abort', () => cancelAnimationFrame(bootMeasureFrame), { once: true });
    } else {
      this.viewer.measure();
    }

    const startupRestore = this.restoreLastAnalysisFile().catch(() => false);
    this.startupRestoreReady = startupRestore;
    // REG-UI-GUIDE-ON-DEMAND (tests/ui/design-refresh.browser.mjs): on a fresh
    // profile the delayed sheet covered Open. Only Settings requests a replay.
    if (this.prefs.guideSeen === false) {
      const scheduleWelcome = () => {
        if (this._lifecycleController?.signal?.aborted) return;
        this._welcomeTimer = setTimeout(() => {
          this._welcomeTimer = null;
          if (this._lifecycleController?.signal?.aborted) return;
          startupRestore.then((restored) => {
            if (this._lifecycleController?.signal?.aborted) return;
            if (!restored && !this.store.get('fileInfo') && !this.store.get('fileLoading')
                && !uiRoot()?.querySelector?.('.welcome-sheet')) showWelcome(this);
          }).catch(() => {});
        }, 300);
      };
      if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.readyState !== 'complete') {
        const lifecycleSignal = this._lifecycleController?.signal;
        window.addEventListener('load', scheduleWelcome, { once: true, ...(lifecycleSignal ? { signal: lifecycleSignal } : {}) });
      } else {
        scheduleWelcome();
      }
    }
    if (typeof window !== 'undefined') {
      const lifecycleSignal = this._lifecycleController?.signal;
      this._analysisResumePageHide = () => {
        this.workspace?.autosave({ immediate: true });
        void this.flushDeltaSave();
        void this.persistAnalysisSession();
      };
      window.addEventListener('pagehide', this._analysisResumePageHide, { passive:true, ...(lifecycleSignal ? { signal: lifecycleSignal } : {}) });
      document?.addEventListener?.('visibilitychange', () => {
        if (document.hidden) this._analysisResumePageHide();
      }, { passive:true, ...(lifecycleSignal ? { signal: lifecycleSignal } : {}) });
    }
  }

  /* ── 文言 ─────────────────────────────────────────────────── */

  /** data-i18n が付いた要素の文言を、今の言語で入れ直す。 */
  applyLabels() {
    for (const node of document.querySelectorAll('[data-i18n]')) {
      const el = /** @type {HTMLElement} */ (node);
      el.textContent = t(el.dataset.i18n);
    }
    for (const node of document.querySelectorAll('[data-i18n-aria]')) {
      const el = /** @type {HTMLElement} */ (node);
      el.setAttribute('aria-label', t(el.dataset.i18nAria));
    }
    for (const node of document.querySelectorAll('[data-i18n-html]')) {
      const el = /** @type {HTMLElement} */ (node);
      el.replaceChildren();
      const lines = t(el.dataset.i18nHtml).split('\n');
      lines.forEach((line, i) => {
        if (i) node.append(document.createElement('br'));
        node.append(document.createTextNode(line));
      });
    }
    document.title = t('app.title');
    this.dom.explain.setAttribute('aria-pressed', String(!!this.prefs.explain));
    this.updateChrome();
    this._renderAutoAnalysisStatus();
    const info = this.store?.get?.('fileInfo');
    if (info && this.dom?.integrityBanner && !this.dom.integrityBanner.hidden) {
      this._renderIntegrityBanner(info, this.currentSlice());
    }
    const region = this.store?.get?.('currentRegion');
    if (info && region && this.dom?.stRight && this.viewer && typeof this.viewer.topRow === 'function') {
      const total = typeof this.viewer.totalRowsBig === 'bigint' && this.viewer.totalRowsBig > 0n
        ? this.viewer.totalRowsBig
        : this.viewer.totalRows;
      if (total) {
        const top = this.viewer.topRow();
        const rowStatus = rowStatusText(this, top, total);
        if (this._saveErrorActive) {
          const badge = saveErrorBadgeLabel(this);
          this._saveErrorBadgeText = badge;
          this.dom.stRight.textContent = `${rowStatus} · ${badge}`;
        } else {
          this.dom.stRight.textContent = rowStatus;
        }
      }
    }
    if (this._saveErrorActive && this.dom?.stRight) {
      const nextBadge = saveErrorBadgeLabel(this);
      const prevBadge = this._saveErrorBadgeText;
      let currentText = String(this.dom.stRight.textContent || '');
      if (prevBadge && prevBadge !== nextBadge) {
        if (currentText === prevBadge) currentText = '';
        else if (currentText.endsWith(` · ${prevBadge}`)) {
          currentText = currentText.slice(0, -(` · ${prevBadge}`).length);
        }
      }
      if (!currentText.includes(nextBadge)) {
        currentText = currentText ? `${currentText} · ${nextBadge}` : nextBadge;
      }
      this.dom.stRight.textContent = currentText;
      this._saveErrorBadgeText = nextBadge;
      if (this._lastSaveError) {
        const msg = formatProjectError(this._lastSaveError, lang());
        this._lastSaveErrorMessage = msg;
        this.dom.stRight.title = msg;
        this._saveErrorRecoveryOnly = ordinaryMemoRecoveryOnly(this);
        this.store?.set?.({ saveError: msg || null, saveErrorRecoveryOnly: this._saveErrorRecoveryOnly });
      }
    }
  }

  /* ── 配線 ─────────────────────────────────────────────────── */

  bind() {
    const listenerOpts = this._lifecycleController?.signal ? { signal: this._lifecycleController.signal } : undefined;
    if (getHexEngineStatus()?.failed) this._notifyWasmDegraded();
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('hex:wasm-degraded', () => this._notifyWasmDegraded(), listenerOpts);
    }
    const pick2 = () => this.dom.fileInput.click();
    this.dom.open.addEventListener('click', pick2, listenerOpts);
    if (this.dom.open2) this.dom.open2.addEventListener('click', pick2, listenerOpts);
    this.dom.sample.addEventListener('click', () => this.openSample(), listenerOpts);
    this.dom.guide?.addEventListener('click', () => showWelcome(this, true), listenerOpts);
    this.dom.learn.addEventListener('click', () => showLearn(this), listenerOpts);
    this.dom.fileInput.addEventListener('change', (e) => {
      const input = /** @type {HTMLInputElement | null} */ (e.target);
      if (!input) return;
      const f = input.files && input.files[0];
      input.value = '';
      if (f) this.openFile(f);
    }, listenerOpts);

    this.dom.modeSwitch.addEventListener('click', (e) => {
      const target = /** @type {Element | null} */ (e.target);
      const b = target && typeof target.closest === 'function' ? /** @type {HTMLElement | null} */ (target.closest('.seg')) : null;
      if (b) this.setMode(b.dataset.mode);
    }, listenerOpts);

    this.dom.explain.addEventListener('click', () => reportAppearanceSave(this.setExplain(!this.prefs.explain)), listenerOpts);
    this.dom.sections.addEventListener('click', () => showSections(this), listenerOpts);
    this.dom.investigate.addEventListener('click', () => showInvestigate(this), listenerOpts);
    this.dom.tools.addEventListener('click', () => showTools(this), listenerOpts);
    this.dom.functions.addEventListener('click', () => showFunctions(this), listenerOpts);
    this.dom.strings.addEventListener('click', () => showStrings(this), listenerOpts);
    this.dom.struct.addEventListener('click', () => showStructure(this), listenerOpts);
    this.dom.jump.addEventListener('click', () => showJump(this), listenerOpts);
    this.dom.search.addEventListener('click', () => showSearch(this), listenerOpts);
    this.dom.help.addEventListener('click', () => showHelp(this), listenerOpts);
    /*
     * 「その他」。ツールバーに収まりきらない 4 つを、浮かせたメニューで出す。
     * 中身は同じボタンをそのまま押すので、有効・無効の扱いは 1 か所のままになる。
     */
    this.dom.overflow.addEventListener('click', (e) => {
      const cur = /** @type {Element | null} */ (e.currentTarget);
      if (!cur || typeof cur.getBoundingClientRect !== 'function') return;
      const r = cur.getBoundingClientRect();
      const item = (el2) => ({
        label: el2.textContent,
        disabled: el2.disabled,
        action: () => el2.click(),
      });
      menu([
        item(this.dom.strings), item(this.dom.sections),
        item(this.dom.struct), item(this.dom.select),
      ], r.left + r.width / 2, r.bottom + 4);
    }, listenerOpts);
    this.dom.select.addEventListener('click', () => {
      if (this.viewer.rangeMode) this.viewer.clearRange();
      else this.startSelection();
    }, listenerOpts);

    this.dom.selAll.addEventListener('click', () => this.viewer.selectAllRows(), listenerOpts);
    this.dom.selDone.addEventListener('click', () => this.viewer.clearRange(), listenerOpts);
    this.dom.selCopy.addEventListener('click', (e) => {
      const cur = /** @type {Element | null} */ (e.currentTarget);
      if (!cur || typeof cur.getBoundingClientRect !== 'function') return;
      const r = cur.getBoundingClientRect();
      rangeCopyMenu(this, r.left + r.width / 2, r.top);
    }, listenerOpts);
    this.dom.more.addEventListener('click', (e) => {
      const cur = /** @type {Element | null} */ (e.currentTarget);
      if (!cur || typeof cur.getBoundingClientRect !== 'function') return;
      const r = cur.getBoundingClientRect();
      const needFile = (fn) => () => (this.store.get('fileInfo') ? fn() : toast(t('err.openFirst')));
      menu([
        { label: t('file.title') + '…', action: needFile(() => showFileInfo(this)) },
        { label: t('struct.title') + '…', action: needFile(() => showStructure(this)) },
        { label: t('sections.title') + '…', action: needFile(() => showSections(this)) },
        '-',
        { label: t('help.learn'), action: () => showLearn(this) },
        { label: t('glossary.title'), action: () => showGlossary(this) },
        { label: t('help.title'), action: () => showHelp(this) },
        '-',
        { label: t('settings.title') + '…', action: () => showSettings(this) },
        { label: t('btn.openFile'), action: () => this.dom.fileInput.click() },
      ], r.left + r.width / 2, r.bottom - 4);
    }, listenerOpts);
    this.dom.navBack.addEventListener('click', () => this.navigation.back(), listenerOpts);
    this.dom.navForward.addEventListener('click', () => this.navigation.forward(), listenerOpts);

    const onResize = () => {
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => {
        this._resizeTimer = null;
        if (this._lifecycleController?.signal?.aborted) return;
        this.layout();
        this.viewer.measure();
      }, 80);
    };
    window.addEventListener('resize', onResize, listenerOpts);
    window.addEventListener('orientationchange', onResize, listenerOpts);

    document.addEventListener('keydown', (e) => this.onKey(e), listenerOpts);

    document.addEventListener('dragover', (e) => { e.preventDefault(); }, listenerOpts);
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) this.openFile(f);
    }, listenerOpts);
  }

  dispose() {
    this._lifecycleController?.abort('app-disposed');
    this._fileErrorController?.abort();
    this._openSequence = (this._openSequence || 0) + 1;
    this.store?.set?.({ fileLoading: false });
    this.dom?.app?.classList?.remove?.('is-file-loading');
    this.dom?.app?.removeAttribute?.('aria-busy');
    if (typeof document !== 'undefined') document.body?.classList?.remove?.('is-file-loading');
    this.setBusy?.(false);
    this._listingWindow?.controller.abort();
    clearTimeout(this._integrityHideTimer);
    clearTimeout(this._welcomeTimer);
    this._welcomeTimer = null;
    clearTimeout(this._resizeTimer);
    this._resizeTimer = null;
    if (this._busyTimer) clearInterval(this._busyTimer);
    this._busyTimer = null;
    this._releaseOpening?.();
    clearTimeout(this._autoHudHideTimer);
    this._autoHudOutside?.abort();
    this._autoHudHideTimer = null;
    clearTimeout(this._autoHudPrepareTimer);
    this._autoHudPrepareTimer = null;
    this._autoHudMaxFraction = 0;
    this._autoHudProgressKey = null;
    if (this.dom?.stAuto?.classList?.contains?.('auto-hud')) this.dom.stAuto.remove?.();
    clearTimeout(this._sampleGuideTimer);
    this._sampleGuideTimer = null;
    this._clearV6AutoDeferTimer();
    clearTimeout(this._detailTimer);
    this._detailTimer = 0;
    this._unsubAutoAnalysisStatus?.();
    this._unsubAutoAnalysisStatus = null;
    this._resetDeltaReadiness();
    this.noteAttachController?.abort('app-disposed');
    this.notes?.dispose?.();
    this.notes = EMPTY_NOTES;
    this.forgetSemantics(true);
    this.workspace?.dispose?.();
    this.v6?.dispose?.();
    this.viewer?.dispose?.();
    this.backend?.dispose?.();
    if (this.backend?.memoryProfile) this.store?.set?.({ file: null, fileInfo: null });
  }

  onKey(e) {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    const meta = e.metaKey || e.ctrlKey;
    const target = e.target;
    const typing = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable));
    if (this.store.get('fileLoading')) {
      if (typing) return;
      const k = typeof e.key === 'string' ? e.key : '';
      const isAppShortcut = k === 'Escape'
        || (meta && !e.altKey && (k === 'f' || k === 'F' || k === 'g' || k === 'G' || k === 'a' || k === 'A' || k === 'c' || k === 'C'))
        || (!meta && !e.altKey && (k === '?' || k === 'g' || k === 'G' || k === '/' || k === 'e' || k === 'E' || k === 'ArrowDown' || k === 'ArrowUp' || k === 'PageDown' || k === 'PageUp' || k === 'Home' || k === 'End' || k === ' '));
      if (isAppShortcut) e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      if (this.v6?.getActivePopoverKind?.()) { this.v6.closeActivePopover(); e.preventDefault(); return; }
      if (closeMenu() || closeTopSheet()) { e.preventDefault(); return; }
      if (this.viewer.highlightedReg) { this.viewer.clearHighlightedReg(); e.preventDefault(); return; }
      if (this.viewer.rangeMode) { this.viewer.clearRange(); e.preventDefault(); }
      return;
    }
    const hasOverlay = Boolean(
      typeof document !== 'undefined'
      && document.querySelector?.('.sheet:not(.parked), .menu, .dialog, .hex-popover:not([data-open="false"]), .hex-drawer:not([data-open="false"]), .hex-modal:not([data-open="false"])'),
    );
    if (hasOverlay || typing) return;
    if (meta && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      if (!this.store.get('currentRegion')) return;
      e.preventDefault(); showSearch(this); return;
    }
    if (meta && !e.altKey && (e.key === 'g' || e.key === 'G')) {
      if (!this.store.get('currentRegion')) return;
      e.preventDefault(); showJump(this); return;
    }
    // REG-DEVICE-WARNING (tests/ui/pseudocode-layout.browser.mjs): with
    // an instruction selected, Enter and Space belong to the disclosure
    // and paging keys must scroll its diagnostics instead of the listing.
    if (target?.closest?.('button, a, [role="button"], [role="tab"], .integrity-banner-body')) return;
    // REG-NAV-KEYS: the product shell owns these plain keys, including when the
    // user disabled or reassigned them. Do not reopen legacy Help/Jump on bubble.
    if (!meta && !e.altKey && (e.key === '?' || e.key === '/' || (!e.shiftKey && e.key?.toLowerCase() === 'g'))
      && uiRoot()?.classList.contains('product-ui-ready')) return;
    if (!meta && !e.altKey && e.key === '?') { e.preventDefault(); showHelp(this); return; }
    if (!this.store.get('currentRegion')) return;
    // Viewer shortcuts must not consume native button activation or scroll
    // the hidden code view while a product screen owns keyboard focus.
    if (document.getElementById('app')?.classList.contains('ui-screen-route')) return;

    if (meta && !e.altKey && (e.key === 'a' || e.key === 'A')) {
      e.preventDefault(); this.viewer.selectAllRows(); return;
    }
    if (meta && !e.altKey && (e.key === 'c' || e.key === 'C')) {
      if (!this.viewer.selectionRange()) return;
      e.preventDefault(); copyRange(this, 'all'); return;
    }
    if (meta || e.altKey) return;

    const shift = e.shiftKey;
    const v = this.viewer;
    switch (e.key) {
      case 'g': case 'G': e.preventDefault(); showJump(this); break;
      case '/':
        if (uiRoot()?.classList.contains('product-ui-ready')) return;
        e.preventDefault(); showSearch(this); break;
      case 'e': case 'E': e.preventDefault(); reportAppearanceSave(this.setExplain(!this.prefs.explain)); break;
      case 'Enter': {
        // 選んである行の「この 1 行の意味」を開く。
        const sel = v.selectedRow;
        if (sel == null || sel < 0 || v.rangeMode) break;
        e.preventDefault();
        clearTimeout(this._detailTimer);
        this._detailTimer = 0;
        showDetail(this, sel);
        break;
      }
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowDown':
      case 'ArrowUp': {
        const horizontal = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
        if (horizontal && v.mode !== 'hex') break;
        e.preventDefault();
        const step = horizontal ? 1 : (v.wordsPerLine || 1);
        const delta = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? step : -step;
        if (shift) { v.extendByRows(delta); break; }
        if (!v.totalRows) break;
        const cur = v.selectedRow;
        const next = cur >= 0 ? v.clampRow(v._rowPlus(cur, delta)) : v.topRow();
        v.select(next, false);
        v.revealRow(next);
        const addr = v.rowAddress(next);
        if (addr != null) {
          if (this.dom.addrCur) this.dom.addrCur.textContent = addrHex(addr);
          this.store.set({ selectedRow: next, currentAddress: addr });
        } else {
          this.store.set({ selectedRow: next });
        }
        break;
      }
      case 'PageDown': case ' ': e.preventDefault(); shift ? v.extendByPages(1) : v.scrollByPages(1); break;
      case 'PageUp': e.preventDefault(); shift ? v.extendByPages(-1) : v.scrollByPages(-1); break;
      case 'Home': e.preventDefault(); shift ? v.extendToRow(0) : v.goToRow(0, 'top'); break;
      case 'End': {
        e.preventDefault();
        if (!v.totalRows) break;
        const lastRow = typeof v.totalRowsBig === 'bigint' && v.totalRowsBig > 0n ? v.totalRowsBig - 1n : v.totalRows - 1;
        shift ? v.extendToRow(lastRow) : v.goToRow(lastRow, 'top');
        break;
      }
      default: break;
    }
  }

  /* ── 画面の枠 ─────────────────────────────────────────────── */

  layout() {
    const wide = window.innerWidth >= 820;
    this.dom.app.classList.toggle('wide', wide);
  }

  /** `progress` is { done, total } of counted work, or left out when nothing was counted. */
  setBusy(on, text, progress = null) {
    /** @type {{ loading?: HTMLElement | null, loadingText?: HTMLElement | null, loadingStep?: HTMLElement | null, loadingTrack?: HTMLElement | null, loadingMeta?: HTMLElement | null, app?: HTMLElement | null } | null} */
    const dom = this.dom || null;
    // Opening a file covers the window; other work only gets a small plate.
    if (on && dom?.loading?.dataset) dom.loading.dataset.kind = this.store?.get?.('fileLoading') ? 'open' : 'work';
    if (dom?.loading) dom.loading.hidden = !on;
    if (text && dom?.loadingText) dom.loadingText.textContent = text;
    dom?.app?.setAttribute?.('aria-busy', on ? 'true' : 'false');
    if (on) {
      if (!this._busyStartedAt) {
        this._busyStartedAt = Date.now();
        this._busyBar = null;
        if (dom?.loadingStep) dom.loadingStep.textContent = '';
      }
      this._busyBar ||= measuredBar(dom?.loadingTrack);
      this._busyBar.show('work', progress);
      // 長い読み込みでも「止まっていない」と分かるように、経過秒数を出す。
      if (!this._busyTimer && dom?.loadingMeta && typeof setInterval === 'function') {
        const tick = () => {
          const sec = Math.floor((Date.now() - this._busyStartedAt) / 1000); // clock-ok: the seconds shown to the reader (UI only)
          if (sec < 4) { dom.loadingMeta.textContent = ''; return; }
          const elapsed = t('status.elapsed', { s:sec });
          dom.loadingMeta.textContent = sec >= 8 ? elapsed + pick('。', '. ') + t('status.slowHint') : elapsed;
        };
        tick();
        const timer = setInterval(tick, 1000);
        this._busyTimer = timer;
        if (timer && typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') timer.unref();
      }
      return;
    }
    if (this._busyTimer) clearInterval(this._busyTimer);
    this._busyTimer = null;
    this._busyStartedAt = 0;
    if (dom?.loadingMeta) dom.loadingMeta.textContent = '';
  }

  /**
   * The step named under the file name, from Backend.open()'s reports. The
   * worker starts on the structure while the file is still being read; the
   * step with a counted size stays on screen until all its bytes are in.
   */
  _showOpenProgress(progress) {
    const dom = this.dom || null;
    this._busyBar ||= measuredBar(dom?.loadingTrack);
    const reading = progress?.phase === 'read' && measuredFraction(progress);
    if (progress?.phase !== 'read' && this._openPhase === 'read') return;
    if (typeof reading === 'number' && reading < 1) {
      this._openPhase = 'read';
      this._busyBar.show('read', progress);
      if (dom?.loadingStep) {
        dom.loadingStep.textContent = pick(
          `ファイルを読んでいます（${sizeText(progress.done)} / ${sizeText(progress.total)}）`,
          `Reading the file (${sizeText(progress.done)} of ${sizeText(progress.total)})`,
        );
      }
      return;
    }
    if (this._openPhase === 'structure') return;
    this._openPhase = 'structure';
    this._busyBar.show('structure');
    if (dom?.loadingStep) dom.loadingStep.textContent = pick('ファイルの構造を調べています', 'Reading its structure');
  }

  /**
   * REG-OPEN-ONE-CUT (tests/ui/opening-file.browser.mjs): the listing appeared
   * at the first byte of the code with empty rows, then jumped to the first
   * function up to 0.8 s later. Keep the opening screen until the first
   * readable lines are there, for at most HOLD ms: a file whose symbols take
   * longer must not keep the reader waiting.
   * @param {() => boolean} ready
   */
  holdOpening(ready) {
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (!root?.classList || this.dom?.loading?.dataset?.kind !== 'open') return;
    const HOLD = 2000;
    this._releaseOpening?.();
    const started = Date.now(); // clock-ok: limits how long the opening screen may cover the workbench (UI only)
    const epoch = this.backend?.gen;
    // Also called by dispose(): the class is on the page, which outlives the app.
    const release = this._releaseOpening = () => {
      clearInterval(this._openHoldTimer);
      this._openHoldTimer = null;
      this._releaseOpening = null;
      root.classList.remove('is-landing');
    };
    root.classList.add('is-landing');
    if (this.dom.loadingStep) this.dom.loadingStep.textContent = pick('関数を探しています', 'Finding functions');
    this._openHoldTimer = setInterval(() => {
      if (epoch !== this.backend?.gen || this.store?.get?.('fileLoading') || ready() || Date.now() - started > HOLD) release(); // clock-ok: UI only
    }, 32);
  }

  _applySymbolRenames(entries, { replace = false } = {}) {
    if (!this.symbols || this.symbols === EMPTY_INDEX) return 0;
    if (typeof this.symbols.renameMany === 'function') {
      return this.symbols.renameMany(entries, { replace });
    }
    if (replace && this.symbols.renames instanceof Map) {
      for (const k of [...this.symbols.renames.keys()]) {
        try { this.symbols.rename(BigInt(k), ''); } catch { recordFallback('app:catch_L886'); /* ignore */ }
      }
    }
    let count = 0;
    for (const item of entries || []) {
      const addr = Array.isArray(item) ? item[0] : item?.addr;
      const name = Array.isArray(item) ? item[1] : item?.name;
      if (addr == null) continue;
      try { this.symbols.rename(typeof addr === 'bigint' ? addr : BigInt(addr), name || ''); count++; } catch { recordFallback('app:catch_L894'); /* ignore */ }
    }
    return count;
  }

  _reportSaveError(error) {
    if(ordinaryMemoRecoveryWarning(this,error)) error=currentPrimarySaveError(this)||error;
    const msg = formatProjectError(error, lang());
    this._saveErrorActive = true;
    this._lastSaveError = error;
    this._lastSaveErrorMessage = msg;
    this._saveErrorRecoveryOnly = ordinaryMemoRecoveryOnly(this,error);
    this.store?.set?.({ saveError: msg || null, saveErrorRecoveryOnly: this._saveErrorRecoveryOnly });
    const stRight = this.dom?.stRight;
    if (stRight) {
      stRight.classList?.add('status-save-error');
      stRight.title = msg;
      const badge = saveErrorBadgeLabel(this);
      const prevBadge = this._saveErrorBadgeText;
      let currentText = String(stRight.textContent || '');
      if (prevBadge && prevBadge !== badge) {
        if (currentText === prevBadge) currentText = '';
        else if (currentText.endsWith(` · ${prevBadge}`)) {
          currentText = currentText.slice(0, -(` · ${prevBadge}`).length);
        }
      }
      if (!currentText.includes(badge)) {
        stRight.textContent = currentText ? `${currentText} · ${badge}` : badge;
      } else {
        stRight.textContent = currentText;
      }
      this._saveErrorBadgeText = badge;
    }
    const now = Date.now();
    if (now - this._lastSaveErrorToastAt >= 10000) {
      this._lastSaveErrorToastAt = now;
      toast(msg);
    }
  }

  _reportRestoreError(error) {
    if (!error) return;
    if (error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.stale || error.name === 'StaleRequestError' || error.code === 'HEX_WORKSPACE_STALE') {
      return;
    }
    const msg = formatProjectError(error, lang());
    const original = typeof error === 'string' ? error : error.message || error.code;
    this.store?.set?.({ restoreError: msg || null, restoreErrorOriginal: typeof original === 'string' && original !== msg ? original : null });
    const now = Date.now(); // clock-ok: rate-limits the restore-error toast (UI notification only)
    if (!this._lastRestoreErrorToastAt || now - this._lastRestoreErrorToastAt >= 10000) {
      this._lastRestoreErrorToastAt = now;
      toast(msg);
    }
  }

  _notifyWasmDegraded() {
    if (this._wasmDegradedNotified) return;
    this._wasmDegradedNotified = true;
    this.store?.set?.({ engineDegraded: true });
    toast(pick(
      '自動解析は使えません。ページを再読み込みしてください。',
      'Automatic analysis is unavailable. Reload the page.',
    ));
  }

  _pendingFallbackError() {
    if (!this.deltaSession?.hasPendingFallbackErrors) return null;
    return this.deltaSession.getPendingFallbackError(this._currentDeltaKey());
  }

  _hasPendingFallbackError() { return Boolean(this._pendingFallbackError()); }

  // REG-ORDINARY-MEMO-JOURNAL: a fallback recovery receipt can be
  // discovered while constructing a fresh note store, before its App
  // callbacks own the current attachment. Report only the active store.
  _syncOrdinaryNoteRecoveryStatus(notes = this.notes) {
    if (!notes || notes !== this.notes) return;
    const recovery = notes.ordinaryMemoRecoveryError || notes.legacyMigrationRecoveryError;
    if (recovery) this._reportSaveError(currentPrimarySaveError(this) || recovery);
    else this._clearSaveError();
  }

  _clearSaveError({ force = false } = {}) {
    if (force) this._deltaSaveFailure = null;
    // #10273 (browser-rtti-wiring): lightweight hosts also use this
    // badge reset without the optional delta-session binding.
    const pending = !force && (currentPrimarySaveError(this) || this.notes?.legacyMigrationRecoveryError || this.notes?.ordinaryMemoRecoveryError);
    if (pending) {
      // Another mirror can report success, even after an unrelated error
      // replaced the status text. Restore the current file's unresolved
      // fallback warning instead of clearing it.
      if (!this._saveErrorActive || this._lastSaveError !== pending ||
          this._saveErrorRecoveryOnly !== ordinaryMemoRecoveryOnly(this,pending)) this._reportSaveError(pending);
      return;
    }
    if (!this._saveErrorActive) return;
    this._saveErrorActive = false;
    this._lastSaveError = null;
    this._lastSaveErrorMessage = '';
    this._saveErrorRecoveryOnly = false;
    this.store?.set?.({ saveError: null, saveErrorRecoveryOnly: false });
    const badges = [];
    if (this._saveErrorBadgeText) badges.push(this._saveErrorBadgeText);
    for (const currentBadge of [t('status.saveFailed'),t('status.memoRecovery')])
      if (currentBadge && !badges.includes(currentBadge)) badges.push(currentBadge);
    this._saveErrorBadgeText = '';
    const stRight = this.dom?.stRight;
    if (stRight) {
      stRight.classList?.remove('status-save-error');
      stRight.title = '';
      let text = String(stRight.textContent || '');
      for (const badge of badges) {
        if (text === badge) {
          text = '';
          break;
        }
        if (text.endsWith(` · ${badge}`)) {
          text = text.slice(0, -(` · ${badge}`).length);
          break;
        }
      }
      stRight.textContent = text;
    }
  }

  _renderIntegrityBanner(info, slice = null) {
    const banner = this.dom?.integrityBanner || (typeof document !== 'undefined' ? document.getElementById?.('integrity-banner') : null);
    if (!banner) return;
    clearTimeout(this._integrityHideTimer);
    const { truncated, warnings } = fileIntegrityDiagnostics(info, slice);
    const raw = isRawFile(info);
    // REG-WARNING-READ (design-refresh.browser): rendering again rebuilt
    // a dismissed banner. Match the original diagnostics, not translations.
    // The hash may still be pending at first paint. Scope any fallback to
    // this open file and do not suppress a different slice or new warnings.
    const hash = this.backend?.contentHash;
    const key = JSON.stringify([truncated, [...warnings].sort()]);
    const read = this._dismissedIntegrity;
    if (read && read.info !== info) this._dismissedIntegrity = null;
    const dismissed = read && read.info === info && read.slice === slice && read.key === key
      && (!read.hash || !hash || read.hash === hash);
    if (!info || (!raw && (dismissed || (!truncated && warnings.length === 0)))) {
      banner.hidden = true;
      banner.textContent = '';
      return;
    }
    banner.textContent = '';
    const bannerTitle = truncated ? t('err.truncatedBannerTitle') : t('err.warningBannerTitle');
    const truncatedDetail = truncated && t('err.truncatedBannerDetail');
    const grouped = groupedWarningTexts(warnings);
    const detail = [truncatedDetail, ...grouped].filter(Boolean);
    // The grouped view, and the new initializer translation, must not lose
    // warning text that the previous disclosure contained.
    const showOriginals = grouped.length < warnings.length || warnings.some(warning =>
      warning.startsWith('Ignored Mach-O initializer offset at ') && plainWarningText(warning) !== warning);
    const doc = banner.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (doc && typeof doc.createElement === 'function') {
      // REG-DEVICE-WARNING (tests/ui/design-refresh.browser.mjs): the
      // bainary-test signature swallowed the fixup warning at 320px.
      // Keep the limits visible and every diagnostic available on demand.
      const disclosure = doc.createElement('details');
      disclosure.className = 'integrity-banner-body';
      const summary = doc.createElement('summary');
      const labels = [];
      if (truncated) labels.push(pick('破損または不完全なファイル', 'Damaged or truncated file'));
      let others = 0;
      for (const warning of warnings) {
        const label = plainWarningText(warning, true);
        if (!label) others++;
        else if (!labels.includes(label)) labels.push(label);
      }
      // REG-CAVEAT-ONCE (tests/ui/opening-file.browser.mjs): one plain line with
      // the state and what it means for the reader. "compact unwind … page 15"
      // and the like is in the details, and no toast repeats it.
      summary.className = 'integrity-limits';
      const state = doc.createElement('span');
      state.className = 'integrity-state';
      state.textContent = labels.length
        ? labels.join(pick('、', ', ')) + (others ? ` +${others}` : '')
        : pick('読み取れなかった部分があります', 'Some parts could not be read') + (warnings.length > 1 ? pick(`（${warnings.length} か所）`, ` (${warnings.length})`) : '');
      summary.append(state);
      const effectText = truncated
        ? pick('完全なファイルを開き直してください。', 'Open the complete file instead.')
        : warnings.map(warningEffectText).find(Boolean);
      if (effectText) {
        const effect = doc.createElement('span');
        effect.className = 'integrity-effect';
        effect.textContent = effectText;
        summary.append(effect);
      }
      const explanation = doc.createElement('div');
      explanation.className = 'integrity-banner-detail';
      explanation.tabIndex = 0;
      const heading = doc.createElement('p');
      heading.textContent = bannerTitle;
      explanation.append(heading, ...detail.map(line => {
        const item = doc.createElement('p');
        item.textContent = line;
        return item;
      }));
      if (showOriginals) {
        const originals = doc.createElement('details');
        originals.className = 'integrity-banner-originals';
        const originalSummary = doc.createElement('summary');
        originalSummary.textContent = pick('すべての警告の原文を表示', 'Show all original warnings');
        const originalText = doc.createElement('pre');
        originalText.textContent = warnings.join('\n');
        originals.append(originalSummary, originalText);
        explanation.append(originals);
      }
      disclosure.append(summary, explanation);
      // The details float over the page like any other note: a tap elsewhere or Escape closes them.
      let outside = null;
      disclosure.addEventListener('toggle', () => {
        outside?.abort();
        outside = null;
        if (!disclosure.open || typeof doc.addEventListener !== 'function') return;
        outside = new AbortController();
        doc.addEventListener('pointerdown', (event) => {
          if (!banner.contains(/** @type {Node} */ (event.target))) disclosure.open = false;
        }, { capture: true, signal: outside.signal });
      });
      disclosure.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || !disclosure.open) return;
        event.preventDefault();
        event.stopPropagation();
        disclosure.open = false;
        summary.focus();
      });
      if (banner.dataset) banner.dataset.level = truncated ? 'damaged' : 'partial';
      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'integrity-banner-close';
      closeBtn.setAttribute('aria-label', pick('閉じる', 'Dismiss'));
      closeBtn.textContent = '×';
      if (raw) {
        // REG-DEVICE-RAW (workbench-columns.browser): the phone hides the
        // address bar. Keep the choice visible even after dismissing warnings.
        const select = doc.createElement('select');
        select.id = 'raw-architecture';
        select.setAttribute('aria-label', pick('逆アセンブル用のCPUを選択', 'Choose architecture for disassembly'));
        for (const [id, label] of [['unknown', pick('CPUを選択', 'Choose CPU')], ...RAW_ARCHITECTURES]) {
          const option = doc.createElement('option');
          option.value = id;
          option.textContent = label;
          select.append(option);
        }
        select.value = info.raw.capability?.architecture || 'unknown';
        select.addEventListener('change', () => {
          if (info === this.store.get('fileInfo')) this.setRawArchitecture(select.value);
        });
        banner.append(select);
      }
      closeBtn.addEventListener('click', () => {
        this._dismissedIntegrity = { info, slice, hash: this.backend?.contentHash, key };
        if (raw) { disclosure.remove(); closeBtn.remove(); }
        else banner.hidden = true;
      });
      if (!dismissed && (truncated || warnings.length)) banner.append(disclosure, closeBtn);
      // REG-ASM-LIMITS (ui-objc-references.test.mjs): the partial signature
      // and capped fixup walk took up a row indefinitely on a phone. Only
      // retire these routine limits, also listed in File Info, after reading.
      if (!raw && !truncated && !slice?.error && warnings.length && warnings.every(w =>
        info.warnings?.includes(w) && (/^code signature structure is partial; validity remains unknown$/.test(w)
          || /^chained-fixups: segment [0-9]+ chained page coverage exceeded the shared metadata budget$/.test(w)))) {
        this._integrityHideTimer = setTimeout(() => { // clock-ok: dismiss routine banner only, without changing analysis or file warnings
          if (!disclosure.open && !banner.matches(':focus-within') && banner.contains(disclosure)) {
            banner.hidden = true;
            this._dismissedIntegrity = { info, slice, hash: this.backend?.contentHash, key };
          }
        }, 9000);
      }
    } else {
      const fallback = showOriginals
        ? [...detail, `${pick('すべての警告の原文', 'All original warnings')}: ${warnings.join(' / ')}`]
        : detail;
      banner.textContent = `${bannerTitle} — ${fallback.join(' / ')}`;
    }
    banner.hidden = false;
  }

  updateChrome() {
    if (!this.dom) return;
    const info = this.store.get('fileInfo');
    const region = this.store.get('currentRegion');
    const loading = !!this.store.get('fileLoading');
    const has = !!info;
    const desc = has ? productDescriptor(info, this.currentSlice()) : null;
    this.dom.sections.disabled = !has || loading;
    this.dom.struct.disabled = !has || loading || (desc && desc.formatId && desc.formatId !== 'macho');
    this.dom.strings.disabled = !has || loading;
    this.dom.investigate.disabled = !has || loading;
    this.dom.tools.disabled = !has || loading;
    this.dom.functions.disabled = !region || loading;
    this.dom.jump.disabled = !region || loading;
    this.dom.overflow.disabled = !has || loading;
    this.dom.search.disabled = !region || loading;
    this.dom.select.disabled = !region || loading;
    this.dom.empty.hidden = has;
    this.dom.navHistory.hidden = !has;
    this.dom.scrubber.classList.toggle('on', !!region);
    this.updateSelectionBar();

    if (!info) {
      this.dom.name.textContent = t('app.noFile');
      this.dom.sub.textContent = t('app.noFileSub');
      this.dom.name.title = '';
      this.dom.stLeft.textContent = '';
      this.dom.stRight.textContent = '';
      this.dom.addrCur.textContent = '—';
      this.dom.addrRegion.textContent = '';
      this.dom.addrRange.textContent = '';
      this._renderAutoAnalysisStatus(null);
      return;
    }

    this.dom.name.textContent = info.name;
    const arch = this.store.get('architecture');
    // "Raw binary · unknown" and "Whole file (raw)" are the model's English
    // names for a file that is not an executable; show them in plain words.
    const formatText = info.format === 'Raw binary' ? pick('生バイナリ（形式不明）', 'Raw binary') : info.format;
    const archText = arch === 'unknown' && info.format === 'Raw binary' ? '' : arch;
    const detail = [formatText, archText, sizeText(info.size)].filter(Boolean).join(' · ');
    this.dom.name.title = [info.name, detail].join(' · ');
    this.dom.sub.textContent = detail;

    if (region) {
      this.dom.addrRegion.textContent = region.id === 'raw' && region.name === 'Whole file (raw)'
        ? pick('ファイル全体', 'Whole file (raw)')
        : region.name;
      this.dom.addrRange.textContent =
        addrText(region.vmAddr) + '–' + addrText(region.vmAddr + region.size);
      const totalDisplay = typeof this.viewer.totalRowsBig === 'bigint' && this.viewer.totalRowsBig > 0n
        ? this.viewer.totalRowsBig
        : this.viewer.totalRows;
      this._statusPrefix =
        (this.store.get('canDisassemble') ? (arch || 'code') : (archText || t('status.data'))) + ' · ' +
        sizeText(region.size) + ' · ';
      this._displayWords = 0;
      displayLineCount(this, totalDisplay);
    }
    this.updateModeUI();
  }

  updateModeUI() {
    const mode = this.store.get('displayMode');
    for (const b of this.dom.modeSwitch.querySelectorAll('.seg')) {
      const el = /** @type {HTMLElement} */ (b);
      el.setAttribute('aria-selected', String(el.dataset.mode === mode));
    }
    this.dom.colhead.classList.toggle('mode-asm-head', mode === 'asm');
    this.dom.colhead.classList.toggle('mode-hex-head', mode === 'hex');
    this.dom.explain.disabled = mode !== 'asm';
  }

  onTopChange(row, addr) {
    this.dom.addrCur.textContent = addr != null ? addrHex(addr) : '—';
    const total = typeof this.viewer.totalRowsBig === 'bigint' && this.viewer.totalRowsBig > 0n
      ? this.viewer.totalRowsBig
      : this.viewer.totalRows;
    const rowStatus = rowStatusText(this, row, total);
    if (this._saveErrorActive) {
      const badge = saveErrorBadgeLabel(this);
      this._saveErrorBadgeText = badge;
      this.dom.stRight.textContent = rowStatus ? `${rowStatus} · ${badge}` : badge;
    } else {
      this.dom.stRight.textContent = rowStatus;
    }
    this.store.set({ currentAddress: addr });
  }

  /*
   * Selecting a row only selects it: the address bar, 疑似C, 参照元 and
   * 書き換え then act on it without a sheet in the way. The pane below the
   * code explains the line and has 詳細 as a button; a second click/tap on
   * the row, Enter and the row's menu open the same sheet. There is no hint
   * about the second tap any more: it covered the pane it talked about.
   */
  onSelectRow(row) {
    this.store.set({ selectedRow: row });
    clearTimeout(this._detailTimer);
    this._detailTimer = 0;
  }

  openRowDetail(row, { now = false } = {}) {
    clearTimeout(this._detailTimer);
    this._detailTimer = 0;
    if (row == null || row < 0) return;
    // マウスのときは少しだけ待つ。ダブルクリック（分岐先へ移動）なら説明画面は出さない。
    if (!now && this.viewer?.lastPointerType === 'mouse') {
      this._detailTimer = setTimeout(() => { this._detailTimer = 0; showDetail(this, row); }, 260); // clock-ok: waits out a double-click before opening the row detail (UI only)
      return;
    }
    showDetail(this, row);
  }

  /* ── 範囲選択 ─────────────────────────────────────────────── */

  startSelection(row) {
    if (!this.store.get('currentRegion')) return;
    closeTopSheet();
    if (row == null) {
      const sel = this.viewer.selectedRow;
      const top = this.viewer.topRow();
      const bottom = typeof top === 'bigint' ? top + BigInt(this.viewer.visibleRows()) : top + this.viewer.visibleRows();
      const visible = sel >= top && sel < bottom;
      row = visible ? sel : top;
    }
    this.viewer.beginRange(row);
    toast(t('sel.hint'));
  }

  updateSelectionBar() {
    const sel = this.viewer.rangeMode ? this.viewer.selectionRange() : null;
    if (sel) {
      clearTimeout(this._detailTimer);
      this._detailTimer = 0;
    }
    this.dom.selbar.hidden = !sel;
    this.dom.select.setAttribute('aria-pressed', String(!!sel));
    this.store.set({
      selectionStart: sel ? sel.start : -1,
      selectionEnd: sel ? sel.end : -1,
    });
    if (!sel) return;
    this.dom.selCount.textContent = t('sel.rows', { n: sel.count.toLocaleString() });
    const startAddr = this.viewer.rowAddress(sel.start);
    const endAddr = this.viewer.rowAddress(sel.end);
    this.dom.selRange.textContent =
      (startAddr != null ? addrText(startAddr) : '—') + '–' + (endAddr != null ? addrText(endAddr) : '—');
  }

  /* ── 設定 ─────────────────────────────────────────────────── */

  saveSettings(field) {
    if (typeof field !== 'string' || !Object.hasOwn(this.prefs, field)) return false;
    return persistPrefFields({[field]: this.prefs[field]}, this.prefs);
  }

  setLayoutPanel(key, visible) {
    if ((key !== 'functionList' && key !== 'sideAssembly') || typeof visible !== 'boolean') return false;
    if (!persistPrefFields({[key]: visible}, this.prefs)) return false;
    this.prefs[key] = visible;
    return true;
  }

  applyLayoutProfile(layout) {
    const { theme, textSize, functionList, sideAssembly } = layout;
    if (!APP_THEMES.includes(theme) || !APP_TEXT_SIZES.includes(textSize) ||
        typeof functionList !== 'boolean' || typeof sideAssembly !== 'boolean') return false;
    const fields = {theme, textSize, functionList, sideAssembly};
    if (!persistPrefFields(fields, this.prefs)) return false;
    const resize = this.prefs.textSize !== textSize;
    Object.assign(this.prefs, fields);
    this.applyTheme(theme);
    if (resize) this.applyTextSize(textSize);
    return true;
  }

  setTheme(theme) {
    if (!APP_THEMES.includes(theme)) return;
    this.applyTheme(theme);
    this.prefs.theme = theme;
    return this.saveSettings('theme');
  }

  applyTheme(theme) {
    if (!APP_THEMES.includes(theme)) theme = 'system';
    this.store.set({ theme });
    if (theme === 'system') uiRoot()?.removeAttribute('data-theme');
    else uiRoot()?.setAttribute('data-theme', theme);
  }

  setTextSize(size) {
    if (!APP_TEXT_SIZES.includes(size)) return;
    this.applyTextSize(size);
    this.prefs.textSize = size;
    return this.saveSettings('textSize');
  }

  applyTextSize(size, { measure = true } = {}) {
    if (!APP_TEXT_SIZES.includes(size)) size = 'm';
    const root = uiRoot();
    if (root) {
      for (const s of APP_TEXT_SIZES) root.classList.toggle('size-' + s, s === size);
    }
    if (measure && this.viewer) this.viewer.measure();
  }

  setHexJoined(on) {
    this.store.set({ hexJoined: on });
    this.viewer.setHexJoined(on);
    this.prefs.hexJoined = on;
    return this.saveSettings('hexJoined');
  }

  setExplain(on) {
    this.prefs.explain = !!on;
    this.viewer.setNotes(!!on, this.prefs.noteStyle || 'ja');
    this.dom.explain.setAttribute('aria-pressed', String(!!on));
    return this.saveSettings('explain');
  }

  setNoteStyle(style) {
    if (!APP_NOTE_STYLES.includes(style)) return;
    this.prefs.noteStyle = style;
    this.viewer.setNotes(this.prefs.explain, style);
    return this.saveSettings('noteStyle');
  }

  setLanguage(l) {
    this.prefs.lang = l;
    setLang(l);
    clearBriefCache();
    const saved = this.saveSettings('lang');
    this.applyLabels();
    this.viewer.setSymbols(this.symbols);   // 解説を作り直させる
    // Semantic Model は言語に依存しないので、見出しだけ作り直せばよい
    if (this.semantic) {
      this.viewer.setBlockOverlay(this.semantic.regionId, buildOverlay(this.semantic.model), this.semantic.model);
    }
    if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('hex:language-changed', { detail: { lang: l } }));
    }
    return saved;
  }

  /* ── 意味の層 ─────────────────────────────────────────────── */

  /**
   * 表示中の解析結果を手放す。
   *
   * @param {boolean} dropCache 解析キャッシュごと捨てるか。
   *   別のファイル・スライスに移ったときだけ true。セクションを移っただけなら
   *   キャッシュ（鍵にセクション id を含む）はそのまま残して、戻ってきたとき速くする。
   */
  _clearV6AutoDeferTimer() {
    if (this._v6AutoDeferTimer != null) {
      clearTimeout(this._v6AutoDeferTimer);
      this._v6AutoDeferTimer = null;
    }
  }

  // REG-ASM-SLOT (tests/ui-objc-references.test.mjs): the standalone
  // disassembly formerly showed only user notes. Read the same verified
  // slots as the side pane, once per window of the published program index.
  _listingSlotComments(start, end) {
    const program = this.program;
    const file = this.backend?.file;
    const gen = this.backend?.gen;
    const slice = this.store.get('sliceIndex');
    if (!program?.refsFrom || !file?.slice || this.patches?.size || start == null || end == null) return null;
    const previous = this._listingWindow;
    if (previous && previous.program === program && previous.file === file && previous.gen === gen &&
        previous.slice === slice && previous.lo <= start && previous.hi >= end) return previous.comments;
    previous?.controller.abort();
    const lo = start > 128n ? start - 128n : 0n;
    const hi = end + 128n;
    const controller = new AbortController();
    const state = this._listingWindow = { program, file, gen, slice, lo, hi, controller, comments:null };
    // ProgramIndex kind 1 is a load. Neither a store nor taking the slot
    // address is evidence that the instruction reads the referenced class.
    let loads;
    try { loads = program.refsFrom(lo, hi, 512).filter(ref => ref.kind === 1); }
    catch {
      // The listing is still usable if its optional reference index is offline.
      recordFallback('app:listing-slot-index');
      return null;
    }
    if (loads.length) {
      const model = {
        addressRefs:loads.map(({site,target}) => ({row:site, addr:target, load:true})),
        instructions:loads.map(({site}) => ({row:site, address:site})),
      };
      // #2622 / #8712: pulling in data-slots at startup loaded 210 modules.
      // Delay the decoder until a visible window actually contains loads.
      state.ready = import('./decompiler/data-slots.js').then(({ loadSlotCommentsForApp }) => {
        if (controller.signal.aborted) return null;
        return loadSlotCommentsForApp(this, model, {signal:controller.signal});
      }).then(comments => {
        if (controller.signal.aborted || !comments?.size || this.backend.gen !== gen || this.program !== program ||
            this.backend.file !== file || this.store.get('sliceIndex') !== slice) return;
        state.comments = comments;
        this.viewer.invalidate();
      }).catch(() => recordFallback('app:listing-slot-comments'));
    }
    return null;
  }

  forgetSemantics(dropCache) {
    this._listingWindow?.controller.abort();
    this._listingWindow = null;
    this.semantic = null;
    if (dropCache) {
      if (this.backend?.memoryProfile) {
        this.viewer?.releaseTransientRows?.();
        clearBriefCache();
        this.__hexDecompileCache = new LRU(this.backend.memoryProfile.decompilations);
      }
      this._clearV6AutoDeferTimer();
      this.v6?.detach?.();
      this._lastIngestedWasmAnalysis = null;
      this.stagedGoalCandidates = [];
      this._renderAutoAnalysisStatus(null);
      clearSchemaRecoveryTasks(this);
      this.featureIndex = null;
      this.stringIndex = null;
      this.cryptoScan = null;
      this.cryptoScanBusy = null;
      this.cryptoScanBusyEpoch = -1;
      this.autoReport = null;
      this.pinnedCache = null;
      this.fields = EMPTY_FIELDS;
      this.objcModel = null;
      this.objcModelSource = null;
      this.objcRuntime = null;
      this.swiftBusyAbort?.abort('swift-reset');
      this.swiftModel = null;
      this.swiftModelSource = null;
      this.swiftRuntime = null;
      this.swiftBusy = null;
      this.swiftBusyState = null;
      this.swiftBusyAbort = null;
      this.swiftBusyEpoch = -1;
      this.recognitionBusy?.controller?.abort('recognition-reset');
      this.recognition = null;
      this.recognitionBusy = null;
      this.recognitionKnowledgeRev = 0;
      this.recognitionBusyKnowledgeRev = -1;
      this.program = null;
      this.viewer?.setProgram?.(null);
      this.programScan = null;
      this.programKey = null;
      this._programBusyControl?.controller?.abort?.('program-reset');
      this._programBusyControl = null;
      this.programBusy = null;
      this.programBusyEpoch = -1;
      this.shapes = null;
      this.shapesBusy = null;
      this.shapesBusyEpoch = -1;
      this.schemas = null;
      this.schemasBusy = null;
      this.schemasBusyEpoch = -1;
      this.schemasBusyGeneration = -1;
      this._functionsBusyControl?.controller?.abort?.('functions-reset');
      this._functionsBusyControl = null;
      this.functionsBusy = null;
      this.functionsBusyEpoch = -1;
      this.stringsBusy = null;
      this.stringsBusyEpoch = -1;
      this.objcBusyState?.controller?.abort('objc-reset');
      this.objcBusyState = null;
      this.objcBusy = null;
      this.objcBusyEpoch = -1;
      this.symbolsReady = null;
      this.symbolsReadyEpoch = -1;
      this.analysisBaseSymbolsReady = null;
      this.lastGoal = null;
      this.lastGoalContext = null;
      clearAnalysisCache();
      /** @type {any} */ (this).__hexDecompileCache?.clear?.();
      /** @type {any} */ (this)._pseudocodeCache?.clear?.();
    }
    if (this.viewer) this.viewer.clearBlockOverlay();
  }

  /* ── プログラム全体の索引 ─────────────────────────────────
     「誰が誰を呼び、誰が何を見ているか」を 1 回だけ走査して作る。
     これがないと、このツールは名前と文字列を眺めるだけの道具に戻ってしまう。 */

  syncSymbolsStore(ready = null) {
    this.store?.set?.({
      symbolsGen: this.symbols?.gen ?? 0,
      ...(ready === null ? {} : { symbolsReady: !!ready }),
    });
  }

  /** 全体解析の対象になる、active slice内のfile-backed executable regions。 */
  programRegions() {
    const candidates=(this.store.get('regions')||[]).filter((r)=>r?.exec===true && r.size>0n && !r.zerofill);
    const sectioned=candidates.filter((r)=>!!r.section);
    const source=sectioned.length?sectioned:candidates;
    const seen=new Set(), out=[];
    for(const r of source){
      const key=`${String(r.fileOffset??'')}|${String(r.vmAddr??'')}|${String(r.size??'')}`;
      if(seen.has(key))continue; seen.add(key); out.push(r);
    }
    out.sort((a,b)=>{
      if(a.vmAddr!==b.vmAddr)return a.vmAddr<b.vmAddr?-1:1;
      const sa=String(a.id||''),sb=String(b.id||'');
      return sa<sb?-1:sa>sb?1:0;
    });
    return out;
  }

  /** UIの既定コードregion（全体解析自体は programRegions() 全件を使う）。 */
  codeRegion() {
    const all=this.programRegions();
    if(!all.length)return this.store.get('currentRegion') || null;
    // REG-CODE-REGION-STUBS (tests/ui/code-region-and-jump-latency.test.mjs):
    // bainary-test-small has more import stubs than functions, so __objc_stubs
    // won the count below and the file map, call index and AI context were
    // built for a table of jumps instead of __text.
    const hasFunctions=(r)=>!this.symbols?.funcs?.length || (typeof this.symbols.functionCountIn==='function' ? this.symbols.functionCountIn(r)
      : typeof this.symbols.functionList==='function' ? this.symbols.functionList(r).length : 0)>0;
    const code=all.filter(r=>!isStubRegion(r));
    const regions=code.some(hasFunctions) ? code : all;
    const isText=(r)=>r.section==='__text' || r.section==='.text' || r.name==='.text';
    if(this.symbols && this.symbols.funcs && this.symbols.funcs.length>0){
      let best=null, bestCount=-1;
      for(const r of regions){
        const count=typeof this.symbols.functionCountIn==='function'
          ? this.symbols.functionCountIn(r)
          : (typeof this.symbols.functionList==='function' ? this.symbols.functionList(r).length : 0);
        if(count>bestCount || (count===bestCount && best && ((isText(r)&&!isText(best)) || (isText(r)===isText(best) && BigInt(r.size)>BigInt(best.size))))){
          best=r; bestCount=count;
        }
      }
      if(best && bestCount>0)return best;
    }
    const textRegion=regions.find(isText);
    if(textRegion)return textRegion;
    let largest=regions[0];
    for(let i=1;i<regions.length;i++)if(BigInt(regions[i].size)>BigInt(largest.size))largest=regions[i];
    return largest;
  }

  /**
   * 関数の切れ目をactive sliceの全exec regionで補完する。
   * exact seedの正確さと一覧の網羅性は分離し、全region走査済みの時だけcompleteにする。
   */
  async ensureFunctions(region, onProgress) {
    // A non-function progress observer must never reach the backend callback:
    // truthy junk (true, {}, []) would be invoked by the backend at the first
    // progress tick and abort discovery with a raw TypeError. Normalize the
    // options-object spelling exactly like ensureProgram/ensureStrings (#5448).
    const progressFn = typeof onProgress === 'function'
      ? onProgress
      : (typeof onProgress === 'object' && typeof onProgress?.onProgress === 'function' ? onProgress.onProgress : null);
    const signal = (onProgress && typeof onProgress === 'object' && onProgress.signal) ? onProgress.signal : null;
    if (signal?.aborted) throw appProducerAbortError(signal);
    const epoch=this.backend.gen;
    if (this.analysisResumeReady) {
      await waitForAppDependency(Promise.resolve(this.analysisResumeReady).catch(() => recordFallback('app:catch_L1378')), signal);
      if (signal?.aborted) throw appProducerAbortError(signal);
      if (epoch !== this.backend.gen) return null;
    }
    if (this.symbolsReady) {
      await waitForAppDependency(Promise.resolve(this.symbolsReady).catch(() => recordFallback('app:catch_L1389')), signal);
    }
    if(signal?.aborted) throw appProducerAbortError(signal);
    if(epoch!==this.backend.gen)return null;
    if(this.symbols===EMPTY_INDEX){this.symbols = new SymbolIndex({ regions: this.store.get('regions') || [] });this.viewer.setSymbols(this.symbols);this.syncSymbolsStore();}
    const sym=this.symbols;
    const strict = requestUsesEngine(this, onProgress);
    if(!sym || ((!strict || sym.functionDiscovery?.autoWasm !== false) &&
      (sym.functionStartsComplete===true || sym.functionDiscovery?.complete===true)))return sym;
    if(this.functionsBusy && this.functionsBusyEpoch===epoch){
      if (strict && !this._functionsBusyControl?.autoWasm) {
        await waitForAppDependency(this.functionsBusy, signal);
        return this.ensureFunctions(region, onProgress);
      }
      if(this._functionsBusyControl && !this._functionsBusyControl.controller.signal.aborted){
        return waitForAppProducer(this._functionsBusyControl, signal);
      }
      return waitForAppDependency(this.functionsBusy, signal);
    }
    // REG-X64-SEED-COVERAGE (tests/x86-64-analysis-completion.test.mjs):
    // Even 500 exact seeds in 256 KiB cannot establish that no starts are
    // missing. A budget deferral below must keep the index partial.
    const targets=this.programRegions();
    if(region && region.exec && !targets.some((r)=>r.id===region.id))targets.push(region);
    if(!targets.length)return sym;
    const regionSetKey=targets.map((r)=>r.id).join('|');
    if (deferLargeDiscovery(sym, targets, this.store.get('architecture'), { autoWasm:strict, regionSetKey })) return sym;
    const fnController = new AbortController();
    const fnControl = { autoWasm:strict, controller: fnController, waiters: 0, settled: false, promise: null };
    const onFnProducerAbort = () => {
      if (this._functionsBusyControl === fnControl) this._functionsBusyControl = null;
      if (this.functionsBusyEpoch === epoch && this.functionsBusy === fnControl.promise) {
        this.functionsBusy = null;
        this.functionsBusyEpoch = -1;
        this.store?.set?.({ functionDiscoveryBusy: false });
      }
    };
    fnController.signal.addEventListener('abort', onFnProducerAbort, { once: true });
    this.functionsBusyEpoch=epoch;
    this._functionsBusyControl=fnControl;
    fnControl.promise=(async()=>{
      let remaining= Math.max(0, FUNCTION_DISCOVERY_GLOBAL_CAP - Math.min(FUNCTION_DISCOVERY_GLOBAL_CAP, sym.functionCount||0));
      let remainingBytes=targets.reduce((n,r)=>n+BigInt(r.size),0n);
      const results=[], reasons=[];
      for(let i=0;i<targets.length;i++){
        if(fnController.signal.aborted) throw appProducerAbortError(fnController.signal);
        if(epoch!==this.backend.gen)return null;
        const r=targets[i], size=BigInt(r.size), share=remaining>0&&remainingBytes>0n
          ? Math.max(1,Math.min(remaining,Number((BigInt(remaining)*size+remainingBytes-1n)/remainingBytes))) : 0;
        if(share<=0){reasons.push(`function-global-budget:${r.id}`);results.push({regionId:r.id,complete:false,skipped:true});remainingBytes-=size;continue;}
        try{
          let regionProgress=0;
          const guessReq = this.backend.guessFunctions(r.id,share,progressFn&&((p)=>{ if(fnController.signal.aborted) return; const ratio=Number.isFinite(p?.done)&&Number.isFinite(p?.all)&&p.all>0?Math.max(0,Math.min(1,p.done/p.all)):0; regionProgress=Math.max(regionProgress,ratio); progressFn({phase:'functions',done:i+regionProgress,all:targets.length,region:r.id}); }), { autoWasm:strict });
          const res = await new Promise((resolve, reject) => {
            if (fnController.signal.aborted) { try { /** @type {any} */ (guessReq)?.cancel?.(); } catch { recordFallback('app:guess_functions_cancel'); } reject(appProducerAbortError(fnController.signal)); return; }
            let settled = false;
            const onAbort = () => {
              if (settled) return;
              settled = true;
              try { /** @type {any} */ (guessReq)?.cancel?.(); } catch { recordFallback('app:guess_functions_cancel'); }
              reject(appProducerAbortError(fnController.signal));
            };
            fnController.signal.addEventListener('abort', onAbort, { once: true });
            Promise.resolve(guessReq).then(
              (v) => { if (!settled) { settled = true; fnController.signal.removeEventListener('abort', onAbort); resolve(v); } },
              (e) => { if (!settled) { settled = true; fnController.signal.removeEventListener('abort', onAbort); reject(e); } },
            );
          });
          if(fnController.signal.aborted) throw appProducerAbortError(fnController.signal);
          if(epoch!==this.backend.gen)return null;
          if (res?.starts?.length) {
            // REG-MACHO-DISCOVERY-BUDGET (tests/audit-9993-app-state.test.mjs):
            // A replay of 199,941 LC seeds must leave room for all 100 stubs.
            // They were already charged in sym.functionCount above (#5558).
            const added = sym.addFunctions(res.starts, { source:'heuristic', confidence:0.55, confirmed:false });
            sym.guessed = true;
            remaining = Math.max(0, remaining - (added ?? res.starts.length));
          }
          const complete=res?.discoveryComplete===true || res?.completeness?.complete===true || res?.complete===true;
          results.push({regionId:r.id,complete,capped:!!res?.capped,discovered:res?.starts?.length||0});
          if(!complete)reasons.push(`${r.id}:${res?.completeness?.reason||res?.truncationReason||'function-discovery-incomplete'}`);
        }catch(err){
          if(fnController.signal.aborted || err?.name==='AbortError' || err?.code==='AUTO_WASM_REQUIRED') throw err;
          results.push({regionId:r.id,complete:false,error:true});reasons.push(`${r.id}:function-discovery-failed`);
        }
        remainingBytes-=size;
      }
      if(fnController.signal.aborted) throw appProducerAbortError(fnController.signal);
      if(epoch!==this.backend.gen)return null;
      const complete=results.length===targets.length && results.every((x)=>x.complete===true);
      sym.functionDiscovery={complete,autoWasm:strict,attempted:true,regionSetKey,regions:results,reasons:[...new Set(reasons)],capped:results.some((x)=>x.capped)};
      sym.functionStartsComplete=complete;
      sym.functionStartsCapped=sym.functionDiscovery.capped || reasons.some((x)=>x.includes('budget'));
      this.viewer.setSymbols(sym);
      this.syncSymbolsStore();
      void this.persistAnalysisSession(['symbols'], { automatic:true });
      return sym;
    })().finally(()=>{
      fnControl.settled=true;
      fnController.signal.removeEventListener('abort', onFnProducerAbort);
      if(this._functionsBusyControl===fnControl)this._functionsBusyControl=null;
      if(this.functionsBusyEpoch===epoch&&this.functionsBusy===fnControl.promise){
        this.functionsBusy=null;
        this.functionsBusyEpoch=-1;
        this.store?.set?.({ functionDiscoveryBusy: false });
      }
    });
    fnControl.promise.catch(()=>{});
    this.functionsBusy=fnControl.promise;
    this.store?.set?.({ functionDiscoveryBusy: true });
    return waitForAppProducer(fnControl, signal);
  }

  /** Build one global ProgramIndex from every executable region. */
  async ensureProgram(onProgress) {
    const requested = (onProgress && typeof onProgress === 'object') ? onProgress : {};
    const options = requestUsesEngine(this, requested) ? { ...requested, autoWasm:true } : requested;
    const progressFn = typeof onProgress === 'function' ? onProgress : (typeof options.onProgress === 'function' ? options.onProgress : null);
    const signal = options.signal || null;
    const makeAbortError = (sig) => {
      const reason = sig?.reason;
      const err = new Error(typeof reason === 'string' && reason ? reason : 'aborted');
      err.name = 'AbortError';
      return err;
    };
    if (signal?.aborted) throw makeAbortError(signal);
    const epoch=this.backend.gen;
    if (this.analysisResumeReady) {
      await waitForAppDependency(Promise.resolve(this.analysisResumeReady).catch(() => recordFallback('app:catch_L1485')), signal);
      if (signal?.aborted) throw makeAbortError(signal);
      if (epoch !== this.backend.gen) return null;
    }
    const regions=this.programRegions();
    if(!regions.length)return null;
    const key=regions.map((r)=>r.id).join('|');
    const primary=this.codeRegion()||regions[0];
    if (this.programKey === key) {
      if (this.program && (!options.autoWasm || this.program.__hexAutoWasm === true)
          && this.program.gen === this.symbols.gen && !retryableGraphRead(this.program)
          && !hasStaleDiscoveryReason(this.program, this.symbols)) return this.program;
      const scan = !options.autoWasm && reusableProgramScan(this.programScan, this.symbols);
      if (scan) {
        this.program = new ProgramIndex(scan, this.symbols, primary);
        this.programScan = scan;
        this.viewer?.setProgram?.(this.program);
        return this.program;
      }
    }
    if (this.programBusy && this.programBusyEpoch === epoch) {
      if (options.autoWasm && !this._programBusyControl?.autoWasm) {
        await waitForAppDependency(this.programBusy, signal);
        return this.ensureProgram(onProgress);
      }
      if (this._programBusyControl && !this._programBusyControl.controller.signal.aborted) {
        return waitForAppProducer(this._programBusyControl, signal);
      }
      return waitForAppDependency(this.programBusy, signal);
    }
    const controller = new AbortController();
    const control = { autoWasm:options.autoWasm, controller, waiters: 0, settled: false, promise: null };
    const onProducerAbort = () => {
      if (this._programBusyControl === control) this._programBusyControl = null;
      if (this.programBusyEpoch === epoch && this.programBusy === control.promise) {
        this.programBusy = null;
        this.programBusyEpoch = -1;
      }
    };
    controller.signal.addEventListener('abort', onProducerAbort, { once: true });
    const throwIfAborted = () => {
      if (controller.signal.aborted) throw makeAbortError(controller.signal);
    };
    const awaitScanWithSignal = (req) => {
      if (controller.signal.aborted) {
        if (req && typeof req.then === 'function') Promise.resolve(req).catch(() => {});
        try { req?.cancel?.(); } catch { recordFallback('app:catch_L1525'); /* best effort */ }
        return Promise.reject(makeAbortError(controller.signal));
      }
      if (!req || typeof req.then !== 'function') return Promise.resolve(req);
      Promise.resolve(req).catch(() => {});
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          controller.signal.removeEventListener?.('abort', onAbort);
          fn(value);
        };
        const onAbort = () => {
          try { req.cancel?.(); } catch { recordFallback('app:catch_L1539'); /* best effort */ }
          finish(reject, makeAbortError(controller.signal));
        };
        if (controller.signal.aborted) { onAbort(); return; }
        controller.signal.addEventListener?.('abort', onAbort, { once: true });
        if (controller.signal.aborted) { onAbort(); return; }
        Promise.resolve(req).then((val) => finish(resolve, val), (err) => finish(reject, err));
      });
    };
    this.programBusyEpoch=epoch;
    this._programBusyControl=control;
    control.promise=(async()=>{
      throwIfAborted();
      const scans=[], failures=[];
      try {
        await this.ensureFunctions(primary,{ autoWasm:options.autoWasm, signal: controller.signal, onProgress: progressFn });
      } catch (error) {
        // REG-DISCOVERY-REPLAY: a capped retry allows a partial graph.
        if (!options.autoWasm || error?.code !== 'FUNCTION_DISCOVERY_INCOMPLETE') throw error;
        failures.push('function-discovery-incomplete');
      }
      throwIfAborted();
      if(epoch!==this.backend.gen)return null;
      let calls=PROGRAM_MERGE_LIMITS.calls, refs=PROGRAM_MERGE_LIMITS.refs, kinds=PROGRAM_MERGE_LIMITS.kindWords;
      let remainingBytes=regions.reduce((n,r)=>n+BigInt(r.size),0n);
      const share=(remaining,size,total)=>remaining>0&&total>0n?Math.max(1,Math.min(remaining,Number((BigInt(remaining)*size+total-1n)/total))):0;
      for(let i=0;i<regions.length;i++){
        throwIfAborted();
        const r=regions[i], size=BigInt(r.size);
        if(epoch!==this.backend.gen)return null;
        try{
          let regionProgress=0;
          const scanReq=this.backend.scanProgram(r.id,progressFn&&((p)=>{ if(controller.signal.aborted) return; const ratio=Number.isFinite(p?.done)&&Number.isFinite(p?.all)&&p.all>0?Math.max(0,Math.min(1,p.done/p.all)):0; regionProgress=Math.max(regionProgress,ratio); progressFn({phase:'scan',done:i+regionProgress,all:regions.length,region:r.id}); }),{
            architecture:this.store.get('architecture') || this.currentSlice?.()?.capability?.architecture || 'unknown',
            ...(options.autoWasm ? { autoWasm:true } : {}),
            callLimit:share(calls,size,remainingBytes),refLimit:share(refs,size,remainingBytes),kindLimit:share(kinds,size,remainingBytes),
          });
          const scan=await awaitScanWithSignal(scanReq);
          throwIfAborted();
          if(scan&&!scan.cancelled){scans.push(scan);calls=Math.max(0,calls-(scan.callCount??scan.callFrom?.length??0));refs=Math.max(0,refs-(scan.refCount??scan.refFrom?.length??0));kinds=Math.max(0,kinds-(scan.kindsCovered??scan.kinds?.length??0));}
          else failures.push(`${r.id}:program-scan-cancelled`);
        }catch(err){
          if(controller.signal.aborted || err?.name==='AbortError' || err?.code==='AUTO_WASM_REQUIRED') throw err;
          failures.push(`${r.id}:program-scan-failed`);
        }
        remainingBytes-=size;
      }
      throwIfAborted();
      if(epoch!==this.backend.gen)return null;
      // REG-AUTO-RETRY (tests/ux-review-51-staged-auto-analysis.test.mjs):
      // no successful regions means no index to publish or persist. A real
      // empty region or a capped/partial scan still goes through the merger.
      // A cancelled/null response can still feed metadata readers (#9993).
      // Only actual read failures reject the shared request.
      if (!scans.length && failures.some(reason => reason.endsWith(':program-scan-failed'))) {
        throw new Error('program-scan-failed');
      }
      // REG-DISCOVERY-RESUME (tests/x86-64-analysis-completion.test.mjs):
      // even complete region scans cannot account for undiscovered callers.
      if (this.symbols?.functionStartsComplete !== true) failures.push('function-discovery-incomplete');
      const merged=mergeProgramScans(scans,{regions,reasons:failures,limits:PROGRAM_MERGE_LIMITS,autoWasm:options.autoWasm === true},
        options.autoWasm ? scanOrderOps : null);
      throwIfAborted();
      if(epoch!==this.backend.gen)return null;
      // REG-AUTO-METADATA (ux-review-51-staged-auto-analysis.test.mjs).
      // A failed native metadata read must not publish a provisional index.
      if (!options.autoWasm) {
        this.programScan=merged;
        this.programKey=key;
        this.program=new ProgramIndex(merged,this.symbols,this.codeRegion()||primary);
        this.viewer?.setProgram?.(this.program);
      }
      await this.recoverRangeAppleMetadata({ signal: controller.signal, autoWasm:options.autoWasm });
      throwIfAborted();
      if (epoch !== this.backend.gen) return null;
      this.programScan=merged;
      this.programKey=key;
      this.program = new ProgramIndex(merged, this.symbols, this.codeRegion() || primary);
      this.viewer?.setProgram?.(this.program);
      if(this.symbols?.funcs?.length>0 && !controller.signal.aborted){
        const fmt=String(this.store.get('fileInfo')?.formatId||this.store.get('fileInfo')?.format||'').toLowerCase();
        const arch=String(this.store.get('architecture')||this.currentSlice?.()?.capability?.architecture||'').toLowerCase();
        if(fmt==='elf'&&(arch==='arm64'||arch==='aarch64')){
          const total=this.symbols.funcs.length;
          let unnamed=0;
          const step=Math.max(1,Math.floor(total/64));
          let checked=0;
          for(let i=0;i<total;i+=step){
            checked++;
            const n=this.symbols.nameAt?.(this.symbols.funcs[i]);
            if(!n||/^(sub|fn|func|loc|nullsub|j|unk)_[0-9a-f]+$/i.test(n))unnamed++;
          }
          if(checked>0 && unnamed*2>=checked){
            try{
              const { runLocalHexSigScan } = await import('./analysis/signature/hexsig-wasm-runner.js');
              // A file switch during module loading must not start work for the new file.
              if (controller.signal.aborted || epoch !== this.backend.gen) return null;
              await runLocalHexSigScan(this);
              if (!controller.signal.aborted && epoch === this.backend.gen) {
                this.program=new ProgramIndex(merged,this.symbols,this.codeRegion()||primary);
                this.viewer?.setProgram?.(this.program);
              }
            }catch{ recordFallback('app:catch_L1608');/* optional signature pack */}
          }
        }
      }
      throwIfAborted();
      if(epoch!==this.backend.gen)return null;
      if (scans.length) void this.persistAnalysisSession(['symbols', 'programScan', 'programKey'], { automatic:true });
      return this.program;
    })().finally(()=>{
      control.settled=true;
      controller.signal.removeEventListener('abort', onProducerAbort);
      if(this._programBusyControl===control)this._programBusyControl=null;
      if(this.programBusyEpoch===epoch&&this.programBusy===control.promise){this.programBusy=null;this.programBusyEpoch=-1;}
    });
    control.promise.catch(()=>{});
    this.programBusy=control.promise;
    return waitForAppProducer(control, signal);
  }

  /**
   * 値の「ふるまい」をコード全体から集める。
   *
   * 名前も文字列も残っていないアプリ（ゲーム本体が C++ のもの）で、値を見分ける
   * ための土台。セクションを 1 回舐めるだけなので、18 MB でも 1 秒かからない。
   * ファイル単位でキャッシュする。
   */
  async ensureAutoShapes(onProgress, signal = null) {
    const main = this.codeRegion();
    if (!main) return null;
    // REG-SHAPES-REGIONS (tests/arm64-engine-policy.test.mjs): code in il2cpp
    // beside .text was not read, and the answer still said complete.
    const regions = [main, ...this.programRegions().filter(r => r.id !== main.id)];
    const epoch = this.backend.gen;
    if (signal?.aborted) throw appProducerAbortError(signal);
    const { foldAutoShapes, isAutoShapes, joinShapeScans } = await import('./analysis/auto-shapes-wasm.js');
    if (epoch !== this.backend.gen) return null;
    if (isAutoShapes(this.shapes) && this.shapes.complete) return this.shapes;
    const scans = [];
    for (const [i, region] of regions.entries()) {
      // REG-SHAPES-CANCEL (tests/arm64-engine-policy.test.mjs): three cancelled
      // questions left three whole-section scans on the one legacy worker.
      const request = this.backend.valueShapes(region.id,
        p => onProgress?.({ phase: 'shapes', done: regions.length > 1 ? i + (p.all ? p.done / p.all : 0) : p.done,
          all: regions.length > 1 ? regions.length : p.all }), true);
      const release = signal ? onSignalAbort(signal, () => /** @type {any} */ (request)?.cancel?.()) : null;
      let scan;
      try { scan = await waitForAppDependency(request, signal); } finally { release?.(); }
      if (epoch !== this.backend.gen || !scan || scan.cancelled) return null;
      scans.push(scan);
    }
    this.shapes = foldAutoShapes(joinShapeScans(main, scans));
    return this.shapes;
  }

  async ensureShapes(onProgress) {
    if (this.analysisResumeReady) { try { await this.analysisResumeReady; } catch { recordFallback('app:catch_L1635'); /* best effort */ } }
    const progressFn = typeof onProgress === 'function'
      ? onProgress
      : (onProgress && typeof onProgress === 'object' && typeof onProgress.onProgress === 'function' ? onProgress.onProgress : null);
    if (this.shapes) return this.shapes;
    const epoch = this.backend.gen;
    if (this.shapesBusy && this.shapesBusyEpoch === epoch) return this.shapesBusy;
    const region = this.codeRegion();
    if (!region) return null;
    this.shapesBusyEpoch = epoch;
    this.shapesBusy = (async () => {
      try {
        const scan = await this.backend.valueShapes(region.id,
          progressFn && ((p) => progressFn({ phase: 'shapes', done: p.done, all: p.all })));
        // #2622: only load the reducer for successful shape scans. Opening a
        // different file while the module loads must not publish stale rows.
        if (epoch !== this.backend.gen || !scan || scan.cancelled) return null;
        const { foldShapes } = await import('./shapes.js');
        if (epoch === this.backend.gen) {
          this.shapes = foldShapes(scan);
          void this.persistAnalysisSession(['shapes'], { automatic:true });
        }
      } catch {
        if (epoch === this.backend.gen) this.shapes = null;
      } finally {
        if (this.shapesBusyEpoch === epoch) {
          this.shapesBusy = null;
          this.shapesBusyEpoch = -1;
        }
      }
      return epoch === this.backend.gen ? this.shapes : null;
    })();
    return this.shapesBusy;
  }

  /**
   * データファイル（CSV / JSON）の表の形を、読み込み処理の命令から取り戻す。
   *
   * ゲームの数値はコードではなくデータファイルにある。バイナリに「攻撃力」の
   * 文字は無くても、「何列目がどこに入るか」は命令に書いてある。ここがその入口。
   * 文字列と呼び出し関係が要るので、先にそちらを用意してから走る。
   */
  async ensureSchemas(onProgress) {
    if (this.analysisResumeReady) { try { await this.analysisResumeReady; } catch { recordFallback('app:catch_L1674'); /* best effort */ } }
    const epoch = this.backend.gen;
    const maxSchemas = normalizeSchemaRecoveryLimit();
    const generation = schemaDependencyGeneration(this);
    if (schemaResultSatisfies(this.schemas, epoch, maxSchemas, generation)) return this.schemas;
    if (this.schemasBusy && this.schemasBusyEpoch === epoch && this.schemasBusyGeneration === generation) return this.schemasBusy;
    this.schemasBusyEpoch = epoch;
    this.schemasBusyGeneration = generation;
    this.schemasBusy = (async () => {
      let boundGeneration = generation;
      try {
        const strings = await this.ensureStrings(onProgress);
        const program = await this.ensureProgram(onProgress);
        if (epoch !== this.backend.gen) return null;
        boundGeneration = Number.isSafeInteger(program?.gen) ? program.gen : generation;
        const isCurrent = epoch === this.backend.gen && boundGeneration === schemaDependencyGeneration(this);
        if (!program) {
          if (isCurrent) this.schemas = annotateSchemaResult([], dependencyCompleteness(strings, program), { epoch, maxSchemas, dependencyGeneration: boundGeneration });
          return this.schemas;
        }
        const read = (addr, len) => this.backend.readAt(addr, len)
          .then((r) => (r && r.found ? r.bytes : null)).catch(() => null);
        const arch = this.store.get('architecture') || this.currentSlice?.()?.capability?.architecture;
        const schemas = await recoverSchemas({ strings, program, read, onProgress, architecture: arch,
          limit:maxSchemas, isCancelled: () => epoch !== this.backend.gen });
        if (epoch === this.backend.gen && boundGeneration === schemaDependencyGeneration(this)) {
          this.schemas = annotateSchemaResult(schemas, dependencyCompleteness(strings, program), { epoch, maxSchemas, dependencyGeneration: boundGeneration });
          void this.persistAnalysisSession(['schemas'], { automatic:true });
        }
      } catch {
        if (epoch === this.backend.gen && boundGeneration === schemaDependencyGeneration(this)) {
          this.schemas = annotateSchemaResult([], { complete:false, reasons:['schema-recovery-failed'] }, { epoch, maxSchemas, dependencyGeneration: boundGeneration });
        }
      } finally {
        if (this.schemasBusyEpoch === epoch && this.schemasBusyGeneration === generation) {
          this.schemasBusy = null;
          this.schemasBusyEpoch = -1;
          this.schemasBusyGeneration = -1;
        }
      }
      return epoch === this.backend.gen ? this.schemas : null;
    })();
    return this.schemasBusy;
  }

  /**
   * 文字列を集める。__cstring などが第一候補で、なければ今のセクション。
   * ファイル単位でキャッシュする（何度も走査しない）。
   */
  /**
   * 暗号定数（AES/SHA/ChaCha20等）と高エントロピー領域をファイル単位で走査・キャッシュする。
   */
  async ensureCryptoScan(autoWasm = false) {
    if (autoWasm === true) {
      // REG-CRYPTO-SHARED (tests/arm64-engine-policy.test.mjs): every typed
      // question read and scanned the same 16 MiB again.
      const epoch = this.backend?.gen ?? 0, regions = this.store.get('regions') || [];
      const known = this._autoCrypto;
      if (known?.epoch === epoch && known.regions === regions) return known.promise;
      const entry = { epoch, regions, promise:null };
      entry.promise = (async () => {
        const { scanBinaryRegionsCrypto } = await import('./analysis/crypto-entropy.js');
        if (epoch !== (this.backend?.gen ?? 0)) return null;
        const result = await scanBinaryRegionsCrypto(this.backend?.file, regions, { autoWasm:true });
        return epoch === (this.backend?.gen ?? 0) ? result : null;
      })();
      this._autoCrypto = entry;
      const drop = () => { if (this._autoCrypto === entry) this._autoCrypto = null; };
      entry.promise.then(result => { if (!result || result.readFailed) drop(); }, drop);
      return entry.promise;
    }
    if (this.cryptoScan) return this.cryptoScan;
    const epoch = this.backend?.gen ?? 0;
    if (this.cryptoScanBusy && this.cryptoScanBusyEpoch === epoch) return this.cryptoScanBusy;
    this.cryptoScanBusyEpoch = epoch;
    this.cryptoScanBusy = (async () => {
      try {
        const { scanBinaryRegionsCrypto } = await import('./analysis/crypto-entropy.js');
        if (epoch !== (this.backend?.gen ?? 0)) return null;
        const res = await scanBinaryRegionsCrypto(this.backend?.file, this.store.get('regions') || []);
        if (epoch === (this.backend?.gen ?? 0)) this.cryptoScan = res;
        return epoch === (this.backend?.gen ?? 0) ? res : null;
      } catch {
        return { constants: [], highEntropy: [], scannedBytes: 0, complete: false };
      } finally {
        if (this.cryptoScanBusyEpoch === epoch) {
          this.cryptoScanBusy = null;
          this.cryptoScanBusyEpoch = -1;
        }
      }
    })();
    return this.cryptoScanBusy;
  }

  _stringTargets() {
    const regions = this.store.get('regions') || [];
    /*
     * 文字列の置き場は 6 か所とはかぎらない。上から 6 つだけ見ていたころは
     * __oslogstring のような後ろのほうの区画がまるごと抜けていた。
     * 走査は速いので、文字列が入りうる区画は全部見る（合計のバイト数だけ見張る）。
     */
    const priority = (r) => {
      if (isUnmappedFileRegion(r)) return 3;
      const s = r.section || '';
      if (r.cstrings || /^__(cstring|objc_methname|objc_classname|swift5_reflstr|oslogstring)$/.test(s)) return 0;
      if (/string|objc_method|objc_class|ustring/i.test(s)) return 1;
      return 2; // general __const comes last
    };
    const targets = regions.filter((r) => r.size > 0n &&
      isStringCandidate(r))
      .sort((a, b) => priority(a) - priority(b));
    const current = this.store.get('currentRegion');
    if (!targets.length && current && !current.stringMetadata && current.size > 0n) targets.push(current);
    return targets;
  }

  async ensureStrings(onProgress) {
    if (this.analysisResumeReady) { try { await this.analysisResumeReady; } catch { recordFallback('app:catch_L1770'); /* best effort */ } }
    // Positional `(onProgress)` is the canonical signature; an options object
    // with an `onProgress` field is tolerated exactly like ensureProgram so a
    // legacy caller can never register a non-function as the backend progress
    // callback (#5719).
    const progressFn = typeof onProgress === 'function'
      ? onProgress
      : (typeof onProgress === 'object' && typeof onProgress?.onProgress === 'function' ? onProgress.onProgress : null);
    const strict = requestUsesEngine(this, onProgress);
    const completeScan = onProgress?.completeScan === true;
    if (this.stringIndex && (!strict || this.stringIndex.__hexAutoWasm !== false)) {
      if (!completeScan || this.stringIndex.complete !== false) return this.stringIndex;
      let rows = this.stringIndex;
      while (rows && rows.complete === false && !onProgress?.signal?.aborted) {
        const prevLen = rows.length;
        const prevBytes = rows.scannedBytes ?? 0;
        const prevRegions = rows.scannedRegions ?? 0;
        const next = await this.continueStrings({ autoWasm: strict, signal: onProgress?.signal, onProgress: progressFn });
        if (!next) return null;
        rows = next;
        if (rows.length === prevLen && (rows.scannedBytes ?? 0) === prevBytes && (rows.scannedRegions ?? 0) === prevRegions) break;
      }
      return rows;
    }
    const epoch = this.backend.gen;
    if (this.stringsBusy && this.stringsBusyEpoch === epoch) {
      if (!strict || this._stringsAutoWasm) {
        const first = await this.stringsBusy;
        if (!completeScan || !first || first.complete !== false || onProgress?.signal?.aborted || epoch !== this.backend.gen) return first;
        return this.ensureStrings(onProgress);
      }
      await waitForAppDependency(this.stringsBusy, onProgress?.signal);
      return this.ensureStrings(onProgress);
    }
    this._stringsAutoWasm = strict;
    this.stringsBusyEpoch = epoch;
    this.stringsBusy = (async () => {
      const targets = this._stringTargets();
      const totalInputBytes = targets.reduce((sum, r) => sum + Number(r?.size || 0), 0);
      const batchConfig = computeStringBatchBudget(totalInputBytes, STRING_SCAN_BUDGET);
      const sliceIndex = Number(this.store.get('sliceIndex') ?? -1);
      const table = new CompactStringTable();
      const cursor = createStringCursor({ regionIndex: 0, byteOffset: 0, acceptedInRegion: 0, epoch, sliceIndex });
      let res;
      try {
        res = await scanStringBatch({
          backend: this.backend,
          autoWasm:strict,
          targets,
          table,
          cursor,
          batchConfig,
          epoch,
          onProgress: progressFn,
          isStale: () => epoch !== this.backend.gen,
        });
      } catch (err) {
        if (err?.stale) return null;
        throw err;
      } finally {
        if (this.stringsBusyEpoch === epoch) {
          this.stringsBusy = null;
          this.stringsBusyEpoch = -1;
        }
      }
      if (epoch !== this.backend.gen) return null;
      const out = /** @type {any} */ (table.toArray());
      Object.defineProperty(out,'__hexAutoWasm',{value:strict, configurable:true});
      out.complete = res.complete;
      out.truncated = res.truncated;
      out.truncationReason = res.truncationReason;
      out.skippedRegions = res.skippedRegions.map((r) => ({ id: r.id, name: r.name, section: r.section, size: r.size }));
      out.unscannedRegions = out.skippedRegions;
      out.scannedBytes = res.scannedBytes;
      out.scannedRegions = res.scannedRegions;
      out.totalRegions = res.totalRegions;
      out.cursor = res.cursor;
      out.estimatedHeapBytes = res.estimatedHeapBytes;
      out.epochReset = false;
      this._stringScanState = {
        autoWasm: strict,
        table,
        cursor,
        targets,
        batchConfig,
        epoch,
        sliceIndex,
        scannedBytes: res.scannedBytes,
        backendIncomplete: res.backendIncomplete,
      };
      this.stringIndex = out;
      void this.persistAnalysisSession(['strings'], { automatic:true });
      return out;
    })();
    const first = await this.stringsBusy;
    if (!completeScan || !first || first.complete !== false || onProgress?.signal?.aborted || epoch !== this.backend.gen) return first;
    let rows = first;
    while (rows && rows.complete === false && !onProgress?.signal?.aborted && epoch === this.backend.gen) {
      const prevLen = rows.length;
      const prevBytes = rows.scannedBytes ?? 0;
      const prevRegions = rows.scannedRegions ?? 0;
      const next = await this.continueStrings({ autoWasm: strict, signal: onProgress?.signal, onProgress: progressFn });
      if (!next) return null;
      rows = next;
      if (rows.length === prevLen && (rows.scannedBytes ?? 0) === prevBytes && (rows.scannedRegions ?? 0) === prevRegions) break;
    }
    return rows;
  }

  async continueStrings(onProgress) {
    if (this.analysisResumeReady) { try { await this.analysisResumeReady; } catch { recordFallback('app:catch_L1841'); /* best effort */ } }
    const progressFn = typeof onProgress === 'function'
      ? onProgress
      : (typeof onProgress === 'object' && typeof onProgress?.onProgress === 'function' ? onProgress.onProgress : null);
    const epoch = this.backend.gen;
    const sliceIndex = Number(this.store.get('sliceIndex') ?? -1);
    const state = this._stringScanState;
    // REG-AUTO-CONTINUE (wasm-worker-strings): resuming a 4 MiB manual
    // prefix in automatic mode must restart at zero. An automatic prefix
    // stays automatic even when the next button supplies just a callback.
    const strict = requestUsesEngine(this, onProgress) || state?.autoWasm === true;
    if (!state || (strict && !state.autoWasm) || isStringCursorStale(state.cursor, epoch, sliceIndex)) {
      const hadPrevious = Boolean(state || this.stringIndex);
      this.stringIndex = null;
      this._stringScanState = null;
      const fresh = await this.ensureStrings(strict ? { autoWasm:true, onProgress:progressFn, signal:onProgress?.signal } : progressFn);
      if (fresh && hadPrevious) fresh.epochReset = true;
      return fresh;
    }
    if (this.stringIndex?.complete) return this.stringIndex;
    if (this.stringsBusy && this.stringsBusyEpoch === epoch) {
      if (!strict || this._stringsAutoWasm) return this.stringsBusy;
      await waitForAppDependency(this.stringsBusy, onProgress?.signal);
      return this.ensureStrings(onProgress);
    }
    this._stringsAutoWasm = strict;
    this.stringsBusyEpoch = epoch;
    this.stringsBusy = (async () => {
      const prevLen = state.table.length;
      const prevRegions = state.cursor.regionIndex;
      let res = null;
      try {
        while (state.cursor.regionIndex < state.targets.length) {
          res = await scanStringBatch({
            backend: this.backend,
            autoWasm: strict,
            targets: state.targets,
            table: state.table,
            cursor: state.cursor,
            batchConfig: state.batchConfig,
            epoch,
            onProgress: progressFn,
            isStale: () => epoch !== this.backend.gen,
          });
          state.scannedBytes += res.scannedBytes;
          if (res.backendIncomplete) state.backendIncomplete = true;
          if (res.complete || state.table.length > prevLen || state.cursor.regionIndex > prevRegions) break;
        }
      } catch (err) {
        if (err?.stale) return null;
        throw err;
      } finally {
        if (this.stringsBusyEpoch === epoch) {
          this.stringsBusy = null;
          this.stringsBusyEpoch = -1;
        }
      }
      if (epoch !== this.backend.gen) return null;
      const out = Array.isArray(this.stringIndex) ? this.stringIndex : state.table.toArray();
      if (!Array.isArray(this.stringIndex)) Object.defineProperty(out,'__hexAutoWasm',{value:strict, configurable:true});
      if (Array.isArray(this.stringIndex) && state.table.length > prevLen) {
        out.push(...state.table.sliceRows(prevLen));
      }
      const allRegionsDone = state.cursor.regionIndex >= state.targets.length;
      const complete = (res ? Boolean(res.complete) : allRegionsDone) && !state.backendIncomplete;
      out.complete = complete;
      out.truncated = !complete;
      out.truncationReason = complete ? null : (res?.truncationReason || 'input-budget');
      out.skippedRegions = (res?.skippedRegions || []).map((r) => ({ id: r.id, name: r.name, section: r.section, size: r.size }));
      out.unscannedRegions = out.skippedRegions;
      out.scannedBytes = state.scannedBytes;
      out.scannedRegions = Math.min(state.cursor.regionIndex, state.targets.length);
      out.totalRegions = state.targets.length;
      out.cursor = { ...state.cursor, epoch };
      out.estimatedHeapBytes = state.table.estimatedHeapBytes;
      out.epochReset = false;
      this.stringIndex = out;
      void this.persistAnalysisSession(['strings'], { automatic:true });
      return out;
    })();
    return this.stringsBusy;
  }

  /** 関数レポートを開く（候補一覧・XREF・ビューアのどこからでも呼べる入口）。 */
  openFunctionReport(addr, goal) {
    showFunctionReport(this, addr, goal || this.lastGoal || null);
  }

  /*
   * 解析の各画面への入口。
   *
   * 「解析」シートの中から呼べるように、app 側に口を作っておく。
   * tools.js が panels.js を直に読むと、両方が互いを読み合う形になるため。
   */
  openOverview(options) { showOverview(this, options); }
  openInvestigate() { showInvestigate(this); }
  openFeatures() { showFeatures(this); }
  openAccuracyNotes() { showAccuracyNotes(this, this.autoReport ? this.autoReport.report : null); }

  /**
   * 関数 1 つぶんの意味解析を走らせて、ビューアに処理の区切りを出す。
   *
   * 呼ばれるのは「利用者が関数を開いたとき」だけ。スクロールや描画からは絶対に呼ばない。
   * 同じ関数は analyze.js 側のキャッシュに載るので、二度目はすぐ返る。
   */
  async analyzeFunctionAt(addr) {
    const sym=this.symbols, range=this.validatedFunctionRange(addr);
    const architecture=this.store.get('architecture')||this.store.get('capability')?.architecture||null;
    if(!supportsArm64SemanticAnalysis(architecture)||!range.ok||!this.store.get('canDisassemble')||!sym.functionCount)return null;
    const region=range.region, alignment=Math.max(1,Number(this.store.get('instructionAlignment')||this.store.get('capability')?.instructionAlignment||4));
    const width=BigInt(alignment);
    if((range.start-region.vmAddr)%width!==0n) return null;
    const startRow=Number((range.start-region.vmAddr)/width);
    const endRow=Math.min(Number((range.end-region.vmAddr+width-1n)/width)-1, Math.max(0,Number(region.size/width)-1));
    if(endRow<startRow)return null;
    const epoch = this.backend.gen;
    const seq = this._analyzeSeq = (Number.isSafeInteger(this._analyzeSeq) ? this._analyzeSeq : 0) + 1;
    try {
      const effectiveBackend = patchedBackendFor(this.backend, this.patches, this.store.get('regions') || [region]);
      const res=await analyzeFunctionCached(effectiveBackend,region,startRow,endRow,sym);
      if(epoch!==this.backend.gen || this.store.get('sliceIndex')<0 || this.executableRegionFor(range.start)!==region)return null;
      let out=res;
      let completeness={complete:range.complete!==false,reason:range.reason||null,provenance:range.provenance,regionId:region.id};
      if(!res?.truncated && range.complete===false && range.reason==='function-end-unproven' && res?.model){
        const proof=proveFunctionEnd(res.model,range,sym);
        if(proof.proven){
          const trimmedModel=trimModelToProvenEnd(res.model,proof.provenEnd);
          completeness={
            complete:true,
            reason:null,
            provenance:proof.provenance,
            provenEnd:proof.provenEnd,
            regionId:region.id,
          };
          out={
            ...res,
            model:trimmedModel,
            endRow:trimmedModel.endRow,
            endAddr:proof.provenEnd-width,
            endAddress:proof.provenEnd,
            completeness,
          };
        }
      }
      if(out===res){
        out={...res,completeness};
      }
      if(seq===this._analyzeSeq && this._presentationMatchesFunction(range.start)){
        this.semantic={regionId:region.id,model:out.model,result:out};
        if(this.store.get('currentRegion')===region)this.viewer.setBlockOverlay(region.id,buildOverlay(out.model),out.model);
      }
      return out;
    } catch { return null; }
  }

  _presentationMatchesFunction(start) {
    const sym=this.symbols;
    if(typeof sym?.functionAt!=='function')return true;
    const row=this.store.get('selectedRow');
    if(typeof row==='bigint'){if(row<0n)return false;}
    else if(typeof row!=='number'||!Number.isSafeInteger(row)||row<0)return false;
    if(typeof this.viewer?.rowAddress!=='function')return true;
    let selected;
    try{selected=BigInt(this.viewer.rowAddress(row));}catch{return true;}
    let selectedFunction;
    let targetFunction;
    try{selectedFunction=sym.functionAt(selected);targetFunction=sym.functionAt(BigInt(start));}catch{return true;}
    if(selectedFunction?.start==null||targetFunction?.start==null)return true;
    try{return BigInt(selectedFunction.start)===BigInt(targetFunction.start);}catch{return true;}
  }

  /* ── 解析セッションの永続化 ───────────────────────────────── */

  _syncAutoReportWasmAnalysis(report = this.autoReport?.report) {
    const wa = report && typeof report === 'object' ? report.wasmAnalysis : null;
    if (wa && (wa !== this._lastIngestedWasmAnalysis || !this.v6Workbench?._wasmAnalysis)) {
      this._lastIngestedWasmAnalysis = wa;
      try { this.v6Workbench?.ingestWasmAnalysis?.(wa); } catch { recordFallback('app:catch_L2007'); /* non-fatal */ }
      try {
        if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          document.dispatchEvent(new CustomEvent('hex:wasm-analysis-updated'));
        }
      } catch { recordFallback('app:catch_L2012'); /* non-fatal */ }
    }
  }

  demangleSymbolName(rawName, opts = null) {
    return this.v6Workbench?.demangleDisplayName?.(rawName, opts) ?? rawName;
  }

  getFunctionEnrichment(funcVa, opts = {}) {
    this._syncAutoReportWasmAnalysis();
    return this.v6Workbench?.getFunctionEnrichment?.(funcVa, opts) ?? null;
  }

  _scheduleV6PostAnalyzeHook(funcVa, decorated) {
    if (!decorated || !this.v6Workbench) return;
    try {
      this._syncAutoReportWasmAnalysis();
      if (funcVa != null && typeof this.v6Workbench.notifyAutoAnalysisUpdate === 'function') {
        this.v6Workbench.notifyAutoAnalysisUpdate();
      }
    } catch { recordFallback('app:catch_L2032');
      // Best-effort non-fatal UI refresh.
    }
  }

  _ensureAutoAnalysisStatusDom() {
    if (typeof document === 'undefined' || !this.dom) return null;
    if (this.dom.stAuto && this.dom.stAutoText && this.dom.stAutoCancel) {
      return this.dom.stAuto;
    }
    // 自動解析の表示は、画面の左下に浮かぶ小さなカードにする。
    // 以前は下の状態バーの中にあり、新しい画面では画面の外に出て見えなかった。
    // body が無い（テスト用の偽 DOM など）ときだけ、従来どおり状態バーに入れる。
    const body = document.body && typeof document.body.appendChild === 'function' ? document.body : null;
    const footer = this.dom.stLeft?.parentElement || document.querySelector?.('.statusbar') || null;
    if ((!body && !footer) || typeof document.createElement !== 'function') return null;

    const wrap = document.createElement('div');
    wrap.id = 'st-auto';
    wrap.className = body ? 'st-auto auto-hud' : 'st-auto mono';
    wrap.setAttribute('role', 'status');
    wrap.setAttribute('aria-live', 'polite');
    wrap.hidden = true;

    const icon = document.createElement('span');
    icon.className = 'auto-hud-icon';
    icon.setAttribute('aria-hidden', 'true');

    // The line itself opens the steps. Its place on screen is decided by CSS only.
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'auto-hud-main';
    main.setAttribute('aria-expanded', 'false');

    const textEl = document.createElement('span');
    textEl.id = 'st-auto-text';
    textEl.className = 'st-auto-text';

    const count = document.createElement('span');
    count.className = 'auto-hud-count';
    main.append(textEl, count);

    const panel = document.createElement('div');
    panel.className = 'auto-hud-panel';
    panel.id = 'st-auto-steps';
    panel.setAttribute('aria-live', 'off'); // percentages are for the eye; the line announces the step
    main.setAttribute('aria-controls', panel.id);
    const steps = document.createElement('ol');
    steps.className = 'auto-hud-steps';
    const note = document.createElement('p');
    note.className = 'auto-hud-note';
    panel.append(steps, note);

    const bar = document.createElement('div');
    bar.className = 'auto-hud-bar';
    bar.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('i');
    bar.append(fill);

    const cancelBtn = document.createElement('button');
    cancelBtn.id = 'st-auto-cancel';
    cancelBtn.className = 'st-auto-cancel';
    cancelBtn.type = 'button';
    cancelBtn.hidden = true;
    cancelBtn.textContent = pick('停止', 'Stop');
    cancelBtn.setAttribute('aria-label', pick('バックグラウンド解析を停止', 'Stop background analysis'));
    cancelBtn.addEventListener?.('click', () => {
      this._toggleAutoHudSteps(false);
      this.cancelBackgroundAutoAnalysis();
    });

    wrap.append(icon, main, cancelBtn, bar, panel);
    // REG-UI-AUTO-HUD-DISMISS: on a 390px phone the finished card
    // ("Auto-analysis done · Names 13 / 13") sat over the code listing for 5 s
    // with no way to dismiss it. A finished card now hides on tap.
    wrap.addEventListener?.('click', (event) => {
      if (event?.target === cancelBtn || cancelBtn.contains?.(event?.target) || panel.contains?.(event?.target)) return;
      // Done or stopped: nothing left to look up. Unfinished parts stay readable.
      if (/:(?:done|cancelled)$/.test(this._autoHudFinishedKey || '')) this._dismissFinishedAutoHud();
      else this._toggleAutoHudSteps();
    });
    wrap.addEventListener?.('keydown', (event) => {
      if (event?.metaKey || event?.ctrlKey || event?.altKey) return;
      if (event?.key === 'Escape' && wrap.dataset?.open === 'true') {
        event.preventDefault?.();
        event.stopPropagation?.();
        this._toggleAutoHudSteps(false);
        main.focus?.();
        return;
      }
      if (!/:(?:done|cancelled)$/.test(this._autoHudFinishedKey || '')) return;
      if (event?.key === 'Enter' || event?.key === ' ' || event?.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        this._dismissFinishedAutoHud();
      }
    });
    if (body) {
      body.appendChild(wrap);
    } else if (this.dom.stRight && this.dom.stRight.parentElement === footer && typeof footer.insertBefore === 'function') {
      footer.insertBefore(wrap, this.dom.stRight);
    } else if (typeof footer.appendChild === 'function') {
      footer.appendChild(wrap);
    }

    this.dom.stAuto = wrap;
    this.dom.stAutoText = textEl;
    this.dom.stAutoCancel = cancelBtn;
    this.dom.stAutoSteps = steps;
    this.dom.stAutoFill = fill;
    this.dom.stAutoMain = main;
    this.dom.stAutoCount = count;
    this.dom.stAutoNote = note;
    return wrap;
  }

  /** Show or hide the steps above the background line. A tap elsewhere closes them. */
  _toggleAutoHudSteps(open) {
    const wrap = this.dom?.stAuto;
    if (!wrap?.dataset) return;
    const next = open ?? wrap.dataset.open !== 'true';
    if (next === (wrap.dataset.open === 'true')) return;
    wrap.dataset.open = String(next);
    this.dom.stAutoMain?.setAttribute?.('aria-expanded', String(next));
    this._autoHudOutside?.abort();
    this._autoHudOutside = null;
    // REG-HUD-STEPS-LEAVE (tests/ui/progress-measured.test.mjs): the 2.5 s of a
    // finished line can end while its steps are open. Start them again on
    // closing, or "解析が完了しました" stays over the page for good.
    if (!next && !wrap.hidden && this._autoHudFinishedKey) this._renderAutoAnalysisStatus();
    if (!next || typeof document?.addEventListener !== 'function') return;
    this._autoHudOutside = new AbortController();
    document.addEventListener('pointerdown', (event) => {
      if (!wrap.contains(/** @type {Node} */ (event.target))) this._toggleAutoHudSteps(false);
    }, { capture: true, signal: this._autoHudOutside.signal });
  }

  /**
   * 4 つの段階（名前・文字列・呼び出し・候補）の状態と、全体の進み具合（0〜1）。
   *
   * REG-PROGRESS-MEASURED (tests/ui/progress-measured.test.mjs): finished steps
   * plus the counted part of the running one. A step that reports no total adds
   * nothing (it used to stand at 5%), and the names step reports how many
   * functions have a name, which is a result and not how far the search is:
   * a stripped file with 368 of 10,829 names is not "3% done".
   */
  _autoAnalysisStageView(state) {
    const stages = state?.staged?.stages || {};
    const order = [
      ['names', pick('名前', 'Names')],
      ['strings', pick('文字列', 'Strings')],
      ['callgraph', pick('呼び出し', 'Calls')],
      ['goals', pick('読み始める場所', 'Starting points')],
    ];
    let sum = 0;
    const items = order.map(([id, label]) => {
      const stage = stages[id] || {};
      const st = String(stage.status || 'idle');
      let part = 0;
      let measured = null;
      if (st === 'running') {
        measured = id === 'names' ? null : measuredFraction({ done: stage.completed, total: stage.total });
        part = measured ?? 0;
      } else if (st === 'done' || st === 'complete' || st === 'completed' || st === 'skipped') {
        part = 1;
      }
      sum += part;
      const amount = (value) => (Number(value) > 0 && Number.isFinite(Number(value)) ? Number(value).toLocaleString() : '');
      const found = id === 'names' && amount(stage.total)
        ? `${amount(stage.completed) || 0} / ${amount(stage.total)}`
        : amount(id === 'callgraph' ? stage.callCount : stage.count);
      return { id, label, status: stage.partial ? 'partial' : st, measured, found };
    });
    return { items, fraction: sum / order.length };
  }

  _renderAutoHudSteps(items, model = null) {
    const steps = this.dom?.stAutoSteps;
    if (!steps || typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    // Four rows for the life of the element: progress events come many times a second.
    if (steps.children?.length !== items.length && typeof steps.replaceChildren === 'function') {
      steps.replaceChildren(...items.map(() => {
        const li = document.createElement('li');
        li.className = 'auto-hud-step';
        li.append(document.createElement('span'), document.createElement('span'));
        return li;
      }));
    }
    const put = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };
    items.forEach((item, index) => {
      const li = steps.children?.[index];
      if (!li) return;
      if (li.dataset && li.dataset.status !== item.status) li.dataset.status = item.status;
      const { found } = item;
      const words = {
        running: item.measured != null ? `${Math.floor(item.measured * 100)}%` : found ? pick(`${found} 件`, found) : pick('調べています', 'Working'),
        partial: found ? pick(`${found} 件（途中まで）`, `${found} (partial)`) : pick('途中まで', 'Partial'),
        skipped: pick('省略', 'Skipped'),
        error: pick('できませんでした', 'Failed'),
        aborted: pick('停止', 'Stopped'),
        idle: pick('まだ', 'Not yet'),
      }[item.status] ?? (found ? pick(`${found} 件`, found) : pick('済み', 'Done'));
      put(li.children?.[0], item.label);
      put(li.children?.[1], words);
    });
    put(this.dom.stAutoNote, model?.partial || model?.failed || model?.cancelled
      ? pick('ここに出ないものも、ファイルの中にはあるかもしれません。', 'The file may still hold things that are not listed here.')
      : pick('終わるのを待たずに、読んだり検索したりできます。', 'You can read and search while this runs.'));
  }

  _renderAutoAnalysisStatus(state = this.getAutoAnalysisState()) {
    const model = formatStagedAutoAnalysisStatus(state);
    // Several events a second repeat the same line; do not wake every subscriber.
    const said = `${model.text}|${model.running}|${model.done}|${model.partial}|${model.failed}|${model.cancelled}|${model.activeStage}|${model.canCancel}`;
    if (said !== this._autoStatusSaid || this.store?.get?.('autoAnalysisStatus') == null) {
      this._autoStatusSaid = said;
      try { this.store?.set?.({ autoAnalysisStatus: model }); } catch { recordFallback('app:catch_L2156'); /* non-fatal */ }
    }
    const wrap = this._ensureAutoAnalysisStatusDom();
    if (!wrap) return model;
    const hasFile = Boolean(this.store?.get?.('fileInfo'));
    const finishedKey = (model.done || model.cancelled || model.failed || model.partial)
      ? `${state?.binaryKey ?? ''}:${state?.generation ?? ''}:${model.done ? 'done' : model.cancelled ? 'cancelled' : 'incomplete'}`
      : null;
    this._autoHudFinishedKey = finishedKey;
    if (!finishedKey) {
      clearTimeout(this._autoHudHideTimer);
      this._autoHudHideTimer = null;
      this._autoHudHideTimerKey = null;
      this._autoHudHiddenKey = null;
    }
    // 自動解析が始まる前の「関数を探している」間も、止まって見えないように出しておく。
    // 関数探しのあと、自動解析が始まるまでの短いすき間も「準備中」として埋める（最大 12 秒）。
    const fileInfo = this.store?.get?.('fileInfo') || null;
    if (fileInfo !== this._autoHudFileInfo) {
      this._autoHudFileInfo = fileInfo;
      this._autoHudOpenedAt = Date.now();
      this._autoHudMaxFraction = 0;
      this._autoHudProgressKey = null;
    }
    const progressKey = `${state?.binaryKey ?? ''}:${state?.generation ?? ''}`;
    if (!hasFile || progressKey !== this._autoHudProgressKey) {
      this._autoHudProgressKey = hasFile ? progressKey : null;
      this._autoHudMaxFraction = 0;
    }
    const findingFunctions = this.store?.get?.('symbolsReady') === false;
    const stagedIdle = !state?.staged?.status || state.staged.status === 'idle';
    const PREPARE_WINDOW_MS = 12000;
    const waitingToStart = stagedIdle && (Date.now() - (this._autoHudOpenedAt || 0)) < PREPARE_WINDOW_MS;
    const preparing = hasFile && !model.visible && !finishedKey
      && (findingFunctions || waitingToStart)
      && !this.store?.get?.('fileLoading');
    if (preparing) {
      wrap.hidden = false;
      wrap.removeAttribute?.('title');
      wrap.removeAttribute?.('tabindex');
      if (wrap.dataset) { wrap.dataset.state = 'running'; wrap.dataset.stage = 'prepare'; }
      if (!findingFunctions && typeof setTimeout === 'function') {
        clearTimeout(this._autoHudPrepareTimer);
        this._autoHudPrepareTimer = setTimeout(() => {
          this._autoHudPrepareTimer = null;
          try { this._renderAutoAnalysisStatus(); } catch { recordFallback('app:catch_L2196'); /* non-fatal */ }
        }, PREPARE_WINDOW_MS - (Date.now() - this._autoHudOpenedAt) + 50);
        this._autoHudPrepareTimer?.unref?.();
      }
      this._putAutoHudLine(findingFunctions
        ? pick('関数を検索中', 'Finding functions')
        : pick('解析を準備中', 'Preparing'));
      const canCancelPrepare = !findingFunctions && typeof this.v6Workbench?.cancelStagedAutoAnalysis === 'function';
      if (this.dom.stAutoCancel) {
        this.dom.stAutoCancel.hidden = !canCancelPrepare;
        if (canCancelPrepare) {
          this.dom.stAutoCancel.textContent = pick('停止', 'Stop');
          this.dom.stAutoCancel.setAttribute('aria-label', pick('バックグラウンド解析を停止', 'Stop background analysis'));
        }
      }
      this._putAutoHudBar(null);
      this._renderAutoHudSteps(this._autoAnalysisStageView(state).items, model);
      return model;
    }
    if (this._autoHudPrepareTimer) {
      clearTimeout(this._autoHudPrepareTimer);
      this._autoHudPrepareTimer = null;
    }
    if (!hasFile || !model.visible || (finishedKey && this._autoHudHiddenKey === finishedKey)) {
      wrap.hidden = true;
      this._toggleAutoHudSteps(false);
      if (this.dom.stAutoText) this.dom.stAutoText.textContent = '';
      if (this.dom.stAutoCancel) this.dom.stAutoCancel.hidden = true;
      return model;
    }
    wrap.hidden = false;
    if (typeof wrap.setAttribute === 'function') {
      if (model.done || model.cancelled) {
        wrap.setAttribute('title', pick('タップで閉じる', 'Tap to dismiss'));
        wrap.setAttribute('tabindex', '0');
      } else {
        wrap.removeAttribute?.('title');
        wrap.removeAttribute?.('tabindex');
      }
    }
    if (wrap.dataset) {
      wrap.dataset.state = model.running ? 'running' : (model.done ? 'done' : (model.cancelled ? 'cancelled' : (model.failed || model.partial ? 'incomplete' : 'idle')));
      wrap.dataset.stage = model.activeStage || '';
    }
    this._putAutoHudLine(model.label, model.step ? `${model.step}/${model.steps}` : '');
    if (this.dom.stAutoCancel) {
      this.dom.stAutoCancel.hidden = !model.canCancel;
      if (this.dom.stAutoCancel.textContent !== model.cancelLabel) this.dom.stAutoCancel.textContent = model.cancelLabel;
      this.dom.stAutoCancel.setAttribute('aria-label', pick('バックグラウンド解析を停止', 'Stop background analysis'));
    }
    const view = this._autoAnalysisStageView(state);
    const prevMax = Number.isFinite(this._autoHudMaxFraction) ? Math.max(0, Math.min(1, this._autoHudMaxFraction)) : 0;
    const nextFraction = Number.isFinite(view.fraction) ? Math.max(0, Math.min(1, view.fraction)) : 0;
    const fraction = Math.max(prevMax, model.done ? 1 : nextFraction);
    this._autoHudMaxFraction = fraction;
    this._putAutoHudBar(fraction);
    this._renderAutoHudSteps(view.items, model);
    // 終わったら少し見せてから、自動で引っ込める（同じ結果では二度と出さない）。
    if (finishedKey && typeof setTimeout === 'function') {
      if (this._autoHudHideTimer && this._autoHudHideTimerKey !== finishedKey) {
        clearTimeout(this._autoHudHideTimer);
        this._autoHudHideTimer = null;
        this._autoHudHideTimerKey = null;
      }
      if (!this._autoHudHideTimer) {
        this._autoHudHideTimerKey = finishedKey;
        this._autoHudHideTimer = setTimeout(() => {
          this._autoHudHideTimer = null;
          this._autoHudHideTimerKey = null;
          if (this._autoHudFinishedKey !== finishedKey || this.dom?.stAuto?.dataset?.open === 'true') return;
          this._autoHudHiddenKey = finishedKey;
          this._autoHudLeaves();
        }, model.done ? 2500 : 3500);
        this._autoHudHideTimer?.unref?.();
      }
    }
    return model;
  }

  // REG-HUD-LEAVES (tests/ui/opening-file.browser.mjs): the line went and what
  // stood above it was 40px lower at once, under the thumb. Everything is laid
  // out once, at its new place; only the picture of the foot slides there.
  _autoHudLeaves() {
    const hud = this.dom?.stAuto;
    if (!hud) return;
    const still = !hud.animate || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const foot = still ? [] : [...document.querySelectorAll('.app > .nt-inspector, .app > .ui-file-map, .ui-mission-card, .ui-explorer-search-row, .ui-index-foot, .ui-complete-note')].map((node) => ({ node, top: node.getBoundingClientRect().top }));
    hud.hidden = true;
    for (const { node, top } of foot) {
      const by = top - node.getBoundingClientRect().top;
      if (by >= -1 || by <= -80) continue;
      const move = node.animate([{ translate: `0 ${by}px` }, { translate: '0 0' }], { duration: 200, easing: 'cubic-bezier(.2, .8, .2, 1)' });
      if (!node.classList.contains('nt-inspector')) continue;
      // REG-TOAST-FOOT (tests/ui/opening-file.browser.mjs): a message that came
      // while the pane was on its way lay 30px over it. It waits above, then follows.
      const root = document.documentElement;
      root.style.setProperty('--nt-foot-moves', `${-by}px`);
      const rest = () => {
        const toast = document.querySelector('.toast');
        const from = toast?.getBoundingClientRect().top ?? 0;
        root.style.removeProperty('--nt-foot-moves');
        const drop = toast ? from - toast.getBoundingClientRect().top : 0;
        if (drop) toast.animate([{ translate: `0 ${drop}px` }, { translate: '0 0' }], { duration: 120, easing: 'ease-out' });
      };
      move.finished.then(rest, rest);
    }
  }

  _putAutoHudLine(line, count = '') {
    const { stAutoText, stAutoCount } = this.dom || {};
    if (stAutoText && stAutoText.textContent !== line) stAutoText.textContent = line;
    if (stAutoCount && stAutoCount.textContent !== count) stAutoCount.textContent = count;
  }

  /** Steps done plus the counted part of the running one; null draws no bar. */
  _putAutoHudBar(fraction) {
    const fill = this.dom?.stAutoFill;
    if (!fill?.style) return;
    const next = fraction == null ? '' : `scaleX(${Math.round(fraction * 1000) / 1000})`;
    if (fill.style.transform !== next) fill.style.transform = next;
  }

  /** Hide a finished (done / stopped) auto-analysis card for good. */
  _dismissFinishedAutoHud() {
    const key = this._autoHudFinishedKey;
    if (!key || !this.dom?.stAuto) return false;
    clearTimeout(this._autoHudHideTimer);
    this._autoHudHideTimer = null;
    this._autoHudHideTimerKey = null;
    this._autoHudHiddenKey = key;
    this.dom.stAuto.hidden = true;
    this.dom.stAuto.removeAttribute?.('tabindex');
    this.dom.stAuto.removeAttribute?.('title');
    return true;
  }

  cancelBackgroundAutoAnalysis() {
    clearTimeout(this._autoHudPrepareTimer);
    this._autoHudPrepareTimer = null;
    this._programBusyControl?.controller?.abort?.('user-cancelled');
    return this.v6Workbench?.cancelStagedAutoAnalysis?.() ?? false;
  }

  _countRecoveredNamesSummary() {
    const sym = this.symbols;
    if (!sym || sym === EMPTY_INDEX) {
      return { named: 0, total: 0, objcCount: 0, swiftCount: 0, hexsigCount: 0, entries: [] };
    }
    const funcs = (Array.isArray(sym.funcs) || ArrayBuffer.isView(sym.funcs)) ? sym.funcs : (typeof sym.functionList === 'function' ? sym.functionList() : []);
    const total = Number.isFinite(sym.functionCount) ? sym.functionCount : funcs.length;
    let named = 0;
    let objcCount = 0;
    let swiftCount = 0;
    let hexsigCount = 0;
    const entries = [];
    for (let i = 0; i < funcs.length; i++) {
      const fn = funcs[i];
      const addr = typeof fn === 'bigint' ? fn : (fn?.start ?? fn?.va ?? fn?.addr ?? null);
      if (addr == null) continue;
      let vaBig;
      try { vaBig = typeof addr === 'bigint' ? addr : BigInt(addr); } catch { continue; }
      const name = typeof sym.nameAt === 'function' ? sym.nameAt(vaBig) : (fn?.name ?? null);
      if (!name || isStrippedFunctionName(name)) continue;
      named += 1;
      const prov = sym.nameProvenance?.get?.(vaBig.toString()) || null;
      const source = prov?.source || 'symbol';
      if (source === 'objc-runtime' || source === 'objc-metadata') objcCount += 1;
      else if (source === 'swift-metadata') swiftCount += 1;
      else if (source === 'hexsig') hexsigCount += 1;
      if (entries.length < 256 && (source === 'objc-runtime' || source === 'objc-metadata' || source === 'swift-metadata' || source === 'hexsig')) {
        entries.push({ va: `0x${vaBig.toString(16)}`, name, source });
      }
    }
    if (objcCount === 0 && Array.isArray(this.objcModel?.names)) {
      objcCount = this.objcModel.names.length;
    }
    if (hexsigCount === 0 && this.v6Workbench?._autoNamedFunctions?.size) {
      hexsigCount = this.v6Workbench._autoNamedFunctions.size;
    }
    return { named, total, objcCount, swiftCount, hexsigCount, entries };
  }

  _extractArm64MagicConstants(codeBytes, maxInsns = 64, maxConstants = 64) {
    if (!codeBytes || codeBytes.length < 4) return [];
    const insnCount = Math.min(Math.floor(codeBytes.length / 4), maxInsns);
    const regVal = new Array(31).fill(null);
    const seen = new Set();
    const out = [];
    const pushConst = (val) => {
      if (val === null || val === undefined || out.length >= maxConstants) return;
      const v = BigInt(val) & 0xffffffffffffffffn;
      if (v <= 16n || v === 0xffffffffn || v === 0xffffffffffffffffn) return;
      if (seen.has(v)) return;
      seen.add(v);
      out.push(v);
    };

    for (let i = 0; i < insnCount; i++) {
      const off = i * 4;
      const word = (
        codeBytes[off]
        | (codeBytes[off + 1] << 8)
        | (codeBytes[off + 2] << 16)
        | (codeBytes[off + 3] << 24)
      ) >>> 0;

      // Move wide immediate: MOVN (opc=0), MOVZ (opc=2), MOVK (opc=3)
      if (((word >>> 23) & 0x3f) === 0x25) {
        const sf = (word >>> 31) & 1;
        const opc = (word >>> 29) & 3;
        const hw = (word >>> 21) & 3;
        const rd = word & 0x1f;
        if (rd < 31 && (sf === 1 || hw <= 1)) {
          const imm16 = BigInt((word >>> 5) & 0xffff);
          const shift = BigInt(hw * 16);
          const mask = sf ? 0xffffffffffffffffn : 0xffffffffn;
          if (opc === 2) {
            if (regVal[rd] !== null) pushConst(regVal[rd]);
            regVal[rd] = (imm16 << shift) & mask;
          } else if (opc === 0) {
            if (regVal[rd] !== null) pushConst(regVal[rd]);
            regVal[rd] = (~(imm16 << shift)) & mask;
          } else if (opc === 3) {
            const laneMask = 0xffffn << shift;
            const base = regVal[rd] !== null ? regVal[rd] : 0n;
            regVal[rd] = ((base & ~laneMask) | (imm16 << shift)) & mask;
          }
        }
        continue;
      }

      // PC-relative literal pool load: LDR Wt (0x18xxxxxx) / LDR Xt (0x58xxxxxx)
      const top = word & 0xff000000;
      if (top === 0x18000000 || top === 0x58000000) {
        const is64 = top === 0x58000000;
        const byteWidth = is64 ? 8 : 4;
        const imm19 = (word >>> 5) & 0x7ffff;
        const rel = ((imm19 & 0x40000) ? (imm19 - 0x80000) : imm19) * 4;
        const targetOff = off + rel;
        if (targetOff >= 0 && targetOff + byteWidth <= codeBytes.length) {
          const lo = BigInt((
            codeBytes[targetOff]
            | (codeBytes[targetOff + 1] << 8)
            | (codeBytes[targetOff + 2] << 16)
            | (codeBytes[targetOff + 3] << 24)
          ) >>> 0);
          if (is64) {
            const hi = BigInt((
              codeBytes[targetOff + 4]
              | (codeBytes[targetOff + 5] << 8)
              | (codeBytes[targetOff + 6] << 16)
              | (codeBytes[targetOff + 7] << 24)
            ) >>> 0);
            pushConst((hi << 32n) | lo);
          } else {
            pushConst(lo);
          }
        }
      }
    }

    for (let r = 0; r < 31; r++) {
      if (regVal[r] !== null) pushConst(regVal[r]);
    }
    return out;
  }

  _buildV6AutoProviders(epoch, sliceIndex) {
    const openedFileInfo = this.store?.get?.('fileInfo') ?? null;
    const isCurrent = () => (
      epoch === this.backend?.gen
      && this.store?.get?.('sliceIndex') === sliceIndex
      && (!openedFileInfo || this.store?.get?.('fileInfo') === openedFileInfo)
    );
    // REG-AUTO-FOREGROUND (tests/ux-review-51-staged-auto-analysis.test.mjs):
    // let an active function finish before the next index step can change
    // its symbol snapshot. Never gate shared producers needed by a user query.
    const canResumeIndex = async signal => {
      if (!isCurrent() || signal?.aborted) return false;
      try {
        await waitForInteractive(this, signal);
      } catch (error) {
        if (!signal?.aborted) throw error;
      }
      return isCurrent() && !signal?.aborted;
    };
    const cfg = this.v6Workbench?._autoAnalysisConfig || {};
    const cachedStagedAnalysis = stagedCacheForProgram(
      // REG-INDEX-RETRY (tests/ux-review-51-staged-auto-analysis.test.mjs):
      // after restoring names and finishing strings, retry only the failed
      // graph. detach() clears the live stages on file and slice changes.
      this.v6Workbench?.exportStagedAutoAnalysisCache?.()
        ?? this.lastDeltaRestore?.record?.resume?.stagedAutoAnalysis ?? null,
      this.program, this,
    );
    const recentBytesCache = new Map();
    const cacheFunctionBytes = (vaBig, bytes) => {
      if (!(bytes instanceof Uint8Array) || bytes.length === 0) return;
      if (recentBytesCache.size >= 8 && !recentBytesCache.has(vaBig)) {
        const oldest = recentBytesCache.keys().next().value;
        recentBytesCache.delete(oldest);
      }
      recentBytesCache.set(vaBig, bytes);
    };
    const readFunctionBytes = async (va, size, opts = null) => {
      if (opts?.signal?.aborted || !isCurrent() || !this.backend || typeof this.backend.readAt !== 'function') return null;
      try {
        const vaBig = typeof va === 'bigint' ? va : BigInt(va);
        const region = this.executableRegionFor?.(vaBig);
        if (!region) return null;
        const regionStart = BigInt(region.vmAddr);
        const regionEnd = regionStart + BigInt(region.size ?? 0);
        if (vaBig < regionStart || vaBig >= regionEnd) return null;
        const remaining = regionEnd - vaBig;
        const requested = BigInt(Math.min(Math.max(1, Number(size || 256)), 4096));
        const readLen = Number(remaining < requested ? remaining : requested);
        if (!Number.isFinite(readLen) || readLen <= 0) return null;
        const res = await this.backend.readAt(vaBig, readLen, false, { priority: 'background' });
        if (opts?.signal?.aborted || !isCurrent()) return null;
        const bytes = res instanceof Uint8Array
          ? res
          : (res && res.found && res.bytes instanceof Uint8Array ? res.bytes : null);
        if (bytes) cacheFunctionBytes(vaBig, bytes);
        return bytes;
      } catch {
        return null;
      }
    };
    let cachedStringIndexRef = null;
    let cachedStringByAddr = null;
    const getStringByAddrMap = () => {
      const idx = this.stringIndex;
      if (!Array.isArray(idx) || idx.length === 0) return null;
      if (idx === cachedStringIndexRef && cachedStringByAddr) return cachedStringByAddr;
      const map = new Map();
      for (let i = 0; i < idx.length; i++) {
        const item = idx[i];
        if (!item || typeof item.text !== 'string' || !item.text) continue;
        let addrBig;
        try {
          addrBig = typeof item.addr === 'bigint' ? item.addr : BigInt(item.addr);
        } catch {
          continue;
        }
        if (!map.has(addrBig)) map.set(addrBig, item.text);
      }
      cachedStringIndexRef = idx;
      cachedStringByAddr = map;
      return map;
    };
    const getFunctionAnchors = async (fnOrVa, maybeFn, opts = null) => {
      try {
        if (opts?.signal?.aborted || !isCurrent()) return { strings: [], constants: [] };
        const fnObj = (maybeFn && typeof maybeFn === 'object')
          ? maybeFn
          : (fnOrVa && typeof fnOrVa === 'object' ? fnOrVa : null);
        const rawVa = fnObj
          ? (fnObj.va ?? fnObj.vaHex ?? fnObj.addr ?? fnObj.start ?? fnObj.address ?? fnOrVa)
          : fnOrVa;
        if (rawVa === null || rawVa === undefined || rawVa === '') {
          return { strings: [], constants: [] };
        }
        const vaBig = typeof rawVa === 'bigint' ? rawVa : BigInt(rawVa);

        // 1. Extract referenced strings via ProgramIndex + stringIndex
        const strings = [];
        const seenStrings = new Set();
        const addStr = (val) => {
          const text = typeof val === 'string' ? val : (typeof val?.text === 'string' ? val.text : null);
          if (!text) return;
          const trimmed = text.trim();
          if (!trimmed || seenStrings.has(trimmed) || strings.length >= 64) return;
          seenStrings.add(trimmed);
          strings.push(trimmed);
        };

        const program = this.program || null;
        if (program) {
          if (typeof program.stringsInFunction === 'function') {
            const directStrings = program.stringsInFunction(vaBig);
            if (Array.isArray(directStrings)) {
              for (const s of directStrings) addStr(s);
            }
          }
          if (typeof program.refsFrom === 'function') {
            let end = null;
            if (typeof program.functionRange === 'function') {
              const range = program.functionRange(vaBig);
              if (range && BigInt(range.start) === vaBig && range.end != null) {
                end = BigInt(range.end);
              }
            }
            if (end === null && fnObj?.end != null) {
              try {
                const candidateEnd = BigInt(fnObj.end);
                if (candidateEnd > vaBig) end = candidateEnd;
              } catch { recordFallback('app:catch_L2502'); /* ignore */ }
            }
            if (end === null && fnObj?.size != null) {
              try {
                const sz = BigInt(fnObj.size);
                if (sz > 0n) end = vaBig + sz;
              } catch { recordFallback('app:catch_L2508'); /* ignore */ }
            }
            if (end === null && typeof this.symbols?.functionAt === 'function') {
              const symFn = this.symbols.functionAt(vaBig);
              if (symFn && symFn.start === vaBig) {
                if (symFn.end != null) {
                  end = BigInt(symFn.end);
                } else if (
                  Number.isInteger(symFn.index)
                  && symFn.index >= 0
                  && this.symbols.funcs
                  && symFn.index + 1 < this.symbols.funcs.length
                ) {
                  const nextStart = BigInt(this.symbols.funcs[symFn.index + 1]);
                  if (nextStart > vaBig) {
                    const maxEnd = vaBig + 0x4000n;
                    end = nextStart < maxEnd ? nextStart : maxEnd;
                  }
                } else {
                  const region = this.executableRegionFor?.(vaBig);
                  if (region && region.size != null) {
                    const regionEnd = BigInt(region.vmAddr) + BigInt(region.size);
                    const maxEnd = vaBig + 0x4000n;
                    if (regionEnd > vaBig) {
                      end = regionEnd < maxEnd ? regionEnd : maxEnd;
                    }
                  }
                }
              }
            }
            if (end !== null && end > vaBig) {
              const strMap = getStringByAddrMap();
              const hasStringAt = typeof program.stringAt === 'function';
              if (strMap || hasStringAt) {
                const refs = program.refsFrom(vaBig, end, 64) || [];
                for (let i = 0; i < refs.length; i++) {
                  const target = refs[i]?.target;
                  if (target === null || target === undefined) continue;
                  let tBig;
                  try {
                    tBig = typeof target === 'bigint' ? target : BigInt(target);
                  } catch {
                    continue;
                  }
                  const hit = strMap?.get(tBig) ?? (hasStringAt ? program.stringAt(tBig) : null);
                  if (hit) addStr(hit);
                }
              }
            }
          }
        }

        // 2. Extract bounded ARM64 immediate/literal magic constants (<= 256 bytes / 64 insns)
        let constants = [];
        const arch = String(
          this.store?.get?.('architecture')
          || this.currentSlice?.()?.info?.architecture
          || '',
        ).toLowerCase();
        if (!arch || arch.includes('arm64') || arch.includes('aarch64')) {
          let desiredLen = 256;
          if (fnObj?.size != null) {
            const n = Number(fnObj.size);
            if (Number.isFinite(n) && n > 0) {
              desiredLen = Math.min(256, Math.max(4, Math.floor(n)));
            }
          }
          const cached = recentBytesCache.get(vaBig);
          const codeBytes = (cached && cached.length >= desiredLen)
            ? cached.subarray(0, desiredLen)
            : await readFunctionBytes(vaBig, desiredLen, opts);
          if (opts?.signal?.aborted || !isCurrent()) return { strings: [], constants: [] };
          if (codeBytes && codeBytes.length >= 4) {
            constants = this._extractArm64MagicConstants(codeBytes, 64, 64);
          }
        }

        return { strings, constants };
      } catch {
        return { strings: [], constants: [] };
      }
    };
    const isDevRoot = typeof document !== 'undefined'
      && typeof document.querySelector === 'function'
      && !!document.querySelector('script[src="./js/app.js"]');
    const isEmbedRoute = typeof location !== 'undefined'
      && typeof location.pathname === 'string'
      && location.pathname.startsWith('/embed/');
    const hubPrefix = isEmbedRoute ? '/' : (isDevRoot ? 'dist/' : '');
    const disableOptionalHubs = Boolean(this._isEphemeralMode?.())
      || (isDevRoot && !(typeof globalThis !== 'undefined' && globalThis.__HEX_ENABLE_DEV_HUBS__ === true));
    // REG-IMPORT-DURING-INDEX (tests/ux-review-51-staged-auto-analysis.test.mjs):
    // importing a project or patching a byte 3 s after opening made the scan in
    // flight stale, and the file kept "Some indexing steps failed" for good. The
    // same file and slice are still open, so read the new bytes. Symbol changes
    // have their own retry in ensureCurrentProgram.
    const onCurrentBytes = async (scan, signal) => {
      for (let retry = 0; ; retry++) {
        try { return await scan(); }
        catch (error) {
          if (retry === 3 || signal?.aborted || !isCurrent() || !error?.stale || !/^stale shared (?:strings|program)$/.test(error.message)) throw error;
        }
      }
    };
    const scanProgress = (signal, onProgress) => (p) => {
      if (signal?.aborted || !isCurrent()) return;
      onProgress?.({ completed: p?.done ?? 0, total: p?.all ?? 0 });
    };
    const getFunctions = () => {
      if (!isCurrent() || !this.symbols || this.symbols === EMPTY_INDEX) return [];
      const list = typeof this.symbols.functionList === 'function' ? this.symbols.functionList() : [];
      return Array.isArray(list) ? list : [];
    };
    return {
      isCurrent,
      cachedStagedAnalysis,
      tilManifestUrl: cfg.tilManifestUrl ?? (disableOptionalHubs ? null : `${hubPrefix}til-hub/manifest.json`),
      tilBaseUrl: cfg.tilBaseUrl ?? (disableOptionalHubs ? '' : `${hubPrefix}til-hub`),
      hexsigManifestUrl: cfg.hexsigManifestUrl ?? ((disableOptionalHubs || this._hexsigPacksAppliedEpoch === this.backend?.gen) ? null : `${hubPrefix}hexsig-hub/manifest.json`),
      hexsigBaseUrl: cfg.hexsigBaseUrl ?? (disableOptionalHubs ? '' : `${hubPrefix}hexsig-hub`),
      getBinaryMeta: () => {
        const slice = this.currentSlice?.();
        const file = this.store.get('fileInfo') || {};
        const info = slice?.info || file;
        return {
          platform: info.platform || info.os || file.platform || file.os || null,
          arch: this.store.get('architecture') || info.architecture || info.arch || null,
          format: info.formatId || info.format || slice?.capability?.formatId || file.formatId || file.format || null,
          dylibs: Array.isArray(info.dylibs) ? info.dylibs : [],
          frameworks: Array.isArray(info.frameworks) ? info.frameworks : [],
          hints: Array.isArray(info.hints) ? info.hints : [],
        };
      },
      getFunctions,
      readFunctionBytes,
      getFunctionAnchors,
      getDeobfCandidates: getFunctions,
      loadDeobfCandidateInput: () => null,
      onAutoNamedBatch: (matches) => {
        if (!isCurrent() || !this.symbols || this.symbols === EMPTY_INDEX) return [];
        if (!Array.isArray(matches) || matches.length === 0) return [];
        const seenVas = new Set();
        const candidates = [];
        const toAdd = [];
        for (const m of matches) {
          const vaHex = normalizeVaHex(m?.vaHex);
          if (!vaHex || seenVas.has(vaHex) || typeof m?.newName !== 'string' || !m.newName) continue;
          seenVas.add(vaHex);
          let vaBig;
          try { vaBig = BigInt(vaHex); } catch { continue; }
          const decKey = vaBig.toString();
          // Guard 3: NoteStore user name protection
          const noteName = this.notes?.nameOf?.(vaBig)
            ?? this.notes?.names?.get?.(vaHex)
            ?? this.notes?.names?.get?.(decKey)
            ?? null;
          if (typeof noteName === 'string' && noteName.trim()) continue;
          // Guard 4: SymbolIndex user rename protection
          if (this.symbols.renamedAt?.(vaBig) || this.symbols.renames?.has?.(decKey)) continue;
          // Guard 5: Non-stripped existing symbol name protection
          const existingName = this.symbols.nameAt?.(vaBig) ?? null;
          if (existingName && !isStrippedFunctionName(existingName)) continue;

          candidates.push({ match: { ...m, vaHex }, vaBig });
          const rawScore = Number(m.score ?? 900);
          const confidence = Number.isFinite(rawScore)
            ? (rawScore > 100
              ? Math.min(1, Math.max(0, rawScore / 1000))
              : (rawScore > 1 ? Math.min(1, rawScore / 100) : Math.max(0, rawScore)))
            : 0.9;
          toAdd.push({
            addr: vaBig,
            name: m.newName,
            provenance: { source: 'hexsig', confidence, confirmed: false, libName: m.libName || null },
          });
        }
        if (toAdd.length > 0 && typeof this.symbols.addNames === 'function') {
          const added = this.symbols.addNames(toAdd, { source: 'hexsig', confidence: 0.9, confirmed: false });
          if (added > 0) {
            try { this.viewer?.setSymbols?.(this.symbols); } catch { recordFallback('app:catch_L2672'); /* non-fatal */ }
            try { this.viewer?.invalidate?.(); } catch { recordFallback('app:catch_L2673'); /* non-fatal */ }
            try { this.syncSymbolsStore?.(); } catch { recordFallback('app:catch_L2674'); /* non-fatal */ }
          }
        }
        // Only return entries actually reflected in SymbolIndex so _autoNamedFunctions stays consistent.
        const accepted = [];
        for (const item of candidates) {
          if (typeof this.symbols.nameAt === 'function') {
            if (this.symbols.nameAt(item.vaBig) === item.match.newName) {
              accepted.push(item.match);
            }
          } else {
            accepted.push(item.match);
          }
        }
        return accepted;
      },
      recoverNames: async ({ signal, onProgress } = {}) => {
        if (!await canResumeIndex(signal)) return null;
        const reportProgress = () => {
          const summary = this._countRecoveredNamesSummary();
          onProgress?.({ completed: summary.named, total: summary.total });
          return summary;
        };
        reportProgress();
        const regions = this.store?.get?.('regions') || [];
        const hasCustomObjc = Object.prototype.hasOwnProperty.call(this, 'ensureObjcIndex')
          || Object.prototype.hasOwnProperty.call(this, 'ensureObjc');
        if ((regions.length > 0 || hasCustomObjc) && !signal?.aborted && isCurrent()) {
          try {
            if (typeof this.ensureObjcIndex === 'function') {
              await this.ensureObjcIndex({ priority: 'background', signal });
            } else if (typeof this.ensureObjc === 'function') {
              await this.ensureObjc(sliceIndex, { priority: 'background', signal });
            }
          } catch { recordFallback('app:catch_L2708'); /* fail-soft */ }
        }
        if (!await canResumeIndex(signal)) return null;
        reportProgress();

        const hasCustomSwift = Object.prototype.hasOwnProperty.call(this, 'ensureSwift');
        if ((regions.length > 0 || hasCustomSwift) && !signal?.aborted && isCurrent()) {
          try {
            await this.ensureSwift?.({ priority: 'background', signal });
          } catch { recordFallback('app:catch_L2717'); /* fail-soft */ }
        }
        if (!await canResumeIndex(signal)) return null;

        if (regions.length > 0 && typeof this.recoverRangeAppleMetadata === 'function' && !signal?.aborted && isCurrent()) {
          try {
            await this.recoverRangeAppleMetadata({ autoWasm: true, signal, priority: 'background' });
          } catch (error) {
            if (signal?.aborted || !isCurrent()) return null;
            if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
            recordFallback('app:catch_recover_apple_meta');
          }
        }
        if (!await canResumeIndex(signal)) return null;

        try { this.viewer?.setSymbols?.(this.symbols); } catch { recordFallback('app:catch_L2721'); /* non-fatal */ }
        try { this.syncSymbolsStore?.(true); } catch { recordFallback('app:catch_L2722'); /* non-fatal */ }
        try { this.updateChrome?.(); } catch { recordFallback('app:catch_L2723'); /* non-fatal */ }
        return reportProgress();
      },
      getRecoveredNamesSummary: () => (isCurrent() ? this._countRecoveredNamesSummary() : null),
      // REG-AUTO-OUTCOME (tests/ux-review-51-staged-auto-analysis.test.mjs):
      // a read failure must reach the stage handler. Returning [] here used
      // to persist a completed empty index and skip the next attempt.
      indexStrings: async ({ signal, onProgress } = {}) => {
        if (!isCurrent() || signal?.aborted) return null;
        const regions = this.store?.get?.('regions') || [];
        const hasCustomStrings = Object.prototype.hasOwnProperty.call(this, 'ensureStrings');
        const reportStringsProgress = scanProgress(signal, onProgress);
        let strings = (this.stringIndex?.__hexAutoWasm === false
          || (this.stringIndex && !currentIndex(this, this.stringIndex))
          // REG-STAGE-PARTIAL-RETRY: the cursor can end after just 32 bytes.
          // Ask the producer to retry that gap, but retain local budget stops.
          || (this.stringIndex?.complete === false && (this.stringIndex.canContinue !== false
            || this.stringIndex.backendIncomplete === true)))
          ? null
          : (this.stringIndex || null);
        if (!strings && (regions.length > 0 || hasCustomStrings) && typeof this.ensureStrings === 'function') {
          try {
            if (!await canResumeIndex(signal)) return null;
            strings = await onCurrentBytes(() => this.ensureStrings({ autoWasm:true, priority:'background', completeScan:true, signal, onProgress:reportStringsProgress }), signal);
          } catch (error) {
            if (signal?.aborted || !isCurrent()) return null;
            throw error;
          }
        }
        // REG-RESULTS-COMPLETENESS: shared-app-artifacts caps a single ensureStrings
        // call at one 64 MiB input window. Drain remaining continuable windows via
        // continueStrings while respecting retention caps, progress, and cancellation.
        if (Array.isArray(strings) && strings.complete === false && strings.canContinue === true && typeof this.continueStrings === 'function') {
          for (let pass = 0; pass < 64 && strings && strings.complete === false && strings.canContinue === true && !signal?.aborted && isCurrent(); pass++) {
            const prevLen = strings.length;
            const prevBytes = strings.scannedBytes ?? 0;
            const prevRegions = strings.scannedRegions ?? 0;
            const prevCursor = strings.cursor;
            try {
              if (!await canResumeIndex(signal)) return null;
              strings = await onCurrentBytes(() => this.continueStrings({ autoWasm:true, priority:'background', signal, onProgress:reportStringsProgress }), signal);
            } catch (error) {
              if (signal?.aborted || !isCurrent()) return null;
              throw error;
            }
            if (!Array.isArray(strings)) break;
            const cur = strings.cursor;
            const cursorMoved = Boolean(
              cur && prevCursor && (
                cur.regionIndex > prevCursor.regionIndex
                || (cur.regionIndex === prevCursor.regionIndex
                  && (cur.byteOffset > prevCursor.byteOffset || cur.acceptedInRegion > prevCursor.acceptedInRegion))
              ),
            );
            if (!cursorMoved && strings.length === prevLen
                && (strings.scannedBytes ?? 0) === prevBytes
                && (strings.scannedRegions ?? 0) === prevRegions) {
              break;
            }
          }
        }
        if (!isCurrent() || signal?.aborted) return null;
        if (!Array.isArray(strings)) throw new Error('string-index-unavailable');
        const count = strings.length;
        try { this.store?.set?.({ stringsReady: true, stringsCount: count }); } catch { recordFallback('app:catch_L2743'); /* non-fatal */ }
        try { this.updateChrome?.(); } catch { recordFallback('app:catch_L2744'); /* non-fatal */ }
        return { count, partial: strings.complete === false || strings.truncated === true };
      },
      indexCallGraph: async ({ signal, onProgress } = {}) => {
        // REG-QUESTION-GRAPH (tests/ux-review-51-staged-auto-analysis.test.mjs):
        // discovery can publish new names before its graph is bound. A second
        // staged request in that gap repeated all three scans on bainary-test.
        // Only the staged consumer waits. The shared producer stays runnable.
        if (!isCurrent() || signal?.aborted) return null;
        const regions = this.store?.get?.('regions') || [];
        const hasCustomProgram = Object.prototype.hasOwnProperty.call(this, 'ensureProgram');
        // REG-LIVE-ARTIFACT: one of two regions failed. Keep the partial
        // observations visible but let the shared producer retry the read.
        let program = this.program?.__hexAutoWasm === true && !retryableGraphRead(this.program)
          && currentIndex(this, this.program, true) ? this.program : null;
        if (!program && (regions.length > 0 || hasCustomProgram) && typeof this.ensureProgram === 'function') {
          try {
            // REG-10194-GRAPH (ux-review-51): names may arrive mid-scan.
            // Retry stale symbols only while the same file and slice are open.
            const { ensureCurrentProgram } = await import('./analysis/shared-app-artifacts.js');
            program = await onCurrentBytes(() => questionGateFor(this).whenIdle(signal, () => {
              if (signal?.aborted || !isCurrent()) return null;
              return ensureCurrentProgram(this, {
                autoWasm:true, signal, priority:'background',
                onProgress: scanProgress(signal, onProgress),
              }, isCurrent);
            }), signal);
          } catch (error) {
            if (signal?.aborted || !isCurrent()) return null;
            throw error;
          }
        }
        if (!isCurrent() || signal?.aborted) return null;
        if (!program) throw new Error('program-index-unavailable');
        if (noProgramRegionsRead(program)) throw new Error('program-scan-failed');
        const functionCount = this.symbols?.functionCount ?? 0;
        const callCount = program?.callCount ?? this.programScan?.callCount ?? 0;
        const refCount = program?.refCount ?? this.programScan?.refCount ?? 0;
        this.viewer?.invalidate?.();
        try { this.store?.set?.({ programReady: Boolean(program) }); } catch { recordFallback('app:catch_L2769'); /* non-fatal */ }
        try { this.updateChrome?.(); } catch { recordFallback('app:catch_L2770'); /* non-fatal */ }
        const partial = partialCallGraph(program);
        return { functionCount, callCount, refCount, partial, autoWasm:program.__hexAutoWasm === true };
      },
      rankGoalCandidates: async ({ signal } = {}) => {
        if (!isCurrent() || signal?.aborted) return null;
        // REG-QUESTION-GUIDE (tests/ux-review-51-staged-auto-analysis.test.mjs):
        // scanning 175k names for the starter guide delayed the first answer.
        // No question depends on this stage. Check again after its yield.
        const gate = questionGateFor(this);
        const prepared = await gate.whenIdle(signal, () => {
          if (!isCurrent() || signal?.aborted) return null;
          const { symbols, fields } = this;
          return { symbols, generation:symbols?.gen, fields,
            classes:libraryClassesOf(symbols?.functionList?.() || [], fields) };
        });
        if (!prepared) return null;
        // Two halves of about 65 ms each on a 6 MB file. Let the page
        // answer in between, then recheck names and fields after waiting.
        await (await import('./core/steps.js')).nextTurn();
        const guide = await gate.whenIdle(signal, () => {
          if (!isCurrent() || signal?.aborted) return null;
          const { symbols, fields } = this;
          const libraryClasses = symbols === prepared.symbols && symbols?.gen === prepared.generation && fields === prepared.fields
            ? prepared.classes : libraryClassesOf(symbols?.functionList?.() || [], fields);
          return this.getBeginnerAutoGuide?.({ limit: 12, autoWasm:true, libraryClasses });
        });
        if (!isCurrent() || signal?.aborted) return null;
        if (!Array.isArray(guide?.starterFunctions)) throw new Error('starter-functions-unavailable');
        const candidates = guide.starterFunctions.map((item) => ({
          vaHex: normalizeVaHex(item?.vaHex ?? item?.va ?? item?.addr ?? item?.start) || '',
          name: item?.displayName || item?.name || item?.vaHex || '',
          score: Number(item?.score ?? 0),
          reason: Array.isArray(item?.reasons) ? item.reasons.join(' / ') : String(item?.reason || ''),
          goal: item?.category || item?.goal || null,
        })).filter((c) => Boolean(c.vaHex));
        if (!isCurrent() || signal?.aborted) return null;
        rememberGoalInputs(this);
        this.stagedGoalCandidates = candidates;
        try { this.store?.set?.({ goalCandidates: candidates }); } catch { recordFallback('app:catch_L2791'); /* non-fatal */ }
        try { this.updateChrome?.(); } catch { recordFallback('app:catch_L2792'); /* non-fatal */ }
        return { count: candidates.length, candidates };
      },
      runAutoOverview: async ({ signal } = {}) => {
        // REG-RESULTS-AUTO-OVERVIEW: populate Results automatically in the background
        // for real binaries once staged indexing finishes, without opening a modal sheet.
        // Keep built-in sample sessions manual so sample UX/browser tests can drive
        // the explicit "Run automatic analysis" button cleanly.
        if (!isCurrent() || signal?.aborted || this.sampleOpen) return null;
        if (this.autoReport) {
          if (!this.autoReport.fromStorage || this.autoReport.report?.wasmAnalysis) return null;
          await this._rebuildRestoredStructure(isCurrent, signal);
          // Withdrawn on the way: its inputs changed, so the whole report runs again.
          if (!isCurrent() || signal?.aborted || this.autoReport) return null;
        }
        const regions = this.store?.get?.('regions') || [];
        const file = this.backend?.file ?? this.store?.get?.('file') ?? null;
        if (!regions.length || !this.store?.get?.('fileInfo') || !file || typeof this.backend?.scanProgram !== 'function') return null;
        const { investigationServiceFor } = await import('./analysis/investigation-service.js');
        if (!isCurrent() || signal?.aborted || this.autoReport) return null;
        const result = await investigationServiceFor(this).overview({
          signal,
          autoWasm: true,
          priority: 'background',
        });
        // A manually requested report may have completed while the background
        // overview awaited its artifacts. Do not replace or re-persist it.
        if (!isCurrent() || signal?.aborted || this.autoReport || !result?.report) return null;
        this.autoReport = {
          report: result.report,
          key: result.context?.region?.id ?? null,
          gen: this.symbols?.gen,
          snapshotId: result.snapshotId,
        };
        try { this._syncAutoReportWasmAnalysis?.(result.report); } catch { recordFallback('app:catch_auto_overview_sync'); }
        try { void this.persistAnalysisSession?.(['autoReport', 'lastGoal'], { automatic:true }); } catch { recordFallback('app:catch_auto_overview_persist'); }
        try { this.updateChrome?.(); } catch { recordFallback('app:catch_auto_overview_chrome'); }
        if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
          try {
            document.dispatchEvent(new CustomEvent('hex:auto-report-updated', {
              detail: { snapshotId: result.snapshotId ?? null, automatic: true },
            }));
          } catch { recordFallback('app:catch_auto_overview_event'); }
        }
        return { ready: true, snapshotId: result.snapshotId ?? null };
      },
      onStageComplete: (stageId, result) => {
        if (!isCurrent()) return;
        try { this.updateChrome?.(); } catch { recordFallback('app:catch_L2797'); /* non-fatal */ }
        if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
          try {
            document.dispatchEvent(new CustomEvent('hex:auto-analysis-stage', {
              detail: { stage: stageId, result },
            }));
          } catch { recordFallback('app:catch_L2803'); /* non-fatal */ }
        }
        // REG-RELOAD-STAGES (tests/ui/reload-resume.browser.mjs): a reload within
        // the 400 ms delay after the last stage lost the record of all four.
        try { if (stageId === 'goals') void this.flushDeltaSave?.(); else this.scheduleDeltaSave?.(); } catch { recordFallback('app:catch_L2805'); /* non-fatal */ }
        if (stageId === 'names' || stageId === 'goals') {
          try { void this.persistAnalysisSession?.(null, { automatic:true }); } catch { recordFallback('app:catch_L2807'); /* non-fatal */ }
        }
      },
    };
  }

  /** True while the class information behind a restored report is still being read again. */
  classInfoPending() {
    const entry = this.autoReport;
    const staged = this.getAutoAnalysisState?.()?.staged;
    return !!entry?.fromStorage && !entry.report?.wasmAnalysis
      && staged?.overviewFailed !== true && staged?.status !== 'aborted';
  }

  /** Class trees for a report that came from storage. See restored-structure.js. */
  async _rebuildRestoredStructure(isCurrent, signal) {
    const announce = (name, detail) => {
      if (typeof document !== 'undefined' && typeof CustomEvent === 'function') document.dispatchEvent(new CustomEvent(name, { detail }));
    };
    const stopped = () => !isCurrent() || signal?.aborted;
    try {
      const { rebuildReportStructure } = await import('./analysis/restored-structure.js');
      if (stopped()) return;
      // Objective-C and Swift classes take a second, the C++ trees about ten.
      await this.ensureObjcIndex?.({ priority:'background', signal });
      if (stopped()) return;
      await this.ensureSwift?.({ priority:'background', signal });
      if (stopped()) return;
      announce('hex:auto-analysis-stage', { stage:'names', restored:true });
      const wasmAnalysis = await rebuildReportStructure(this, { signal });
      if (stopped() || !this.autoReport?.fromStorage) return;
      this.autoReport.report.wasmAnalysis = wasmAnalysis;
      this._syncAutoReportWasmAnalysis();
    } catch (error) {
      // The screens stop waiting once the pipeline has recorded the failure.
      setTimeout(() => { if (isCurrent()) announce('hex:wasm-analysis-updated'); }, 0);
      throw error;
    }
  }

  /** Brings back the automatic report of the same binary, slice, app version and inputs. */
  async restoreOverviewReport(binaryId, sliceIndex, epoch = this.backend.gen) {
    const current = () => epoch === this.backend.gen && this.store.get('sliceIndex') === sliceIndex;
    if (this._analysisRestore?.restored !== true || this.autoReport || !current()) return false;
    try {
      const stored = await this.analysisResume.loadOverview(binaryId, sliceIndex);
      if (!stored || !current() || stored.inputKey !== overviewInputKey(this)) return false;
      const { adoptRestoredReport } = await import('./analysis/auto-report-identity.js');
      if (!await adoptRestoredReport(this, stored, overviewInputKey)) return false;
      this._savedOverviewStats = this.autoReport?.report?.stats ?? null;
      if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
        document.dispatchEvent(new CustomEvent('hex:auto-report-updated', {
          detail: { snapshotId: this.autoReport?.snapshotId ?? null, automatic: true, restored: true },
        }));
      }
      return true;
    } catch {
      recordFallback('app:restore_overview');
      return false;
    }
  }

  async _persistOverview(binaryId, sliceIndex) {
    const stats = this.autoReport?.report?.stats;
    // `stats` survives rebinding, so it says whether this report is already saved.
    if (!stats || stats === this._savedOverviewStats) return;
    const overview = storableOverview(this);
    if (overview && await this.analysisResume.saveOverview?.(binaryId, sliceIndex, overview)) this._savedOverviewStats = stats;
  }

  _startV6AutoAnalysis(epoch, sliceIndex) {
    if (epoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return;
    try {
      this.v6?.onBinaryReady?.(
        this._currentDeltaFingerprint?.(),
        this._buildV6AutoProviders(epoch, sliceIndex),
      );
    } catch { recordFallback('app:catch_L2820');
      /* non-fatal */
    }
  }

  retryIndexing() {
    if (!this.store.get('fileInfo') || this.store.get('fileLoading')) return;
    this._startV6AutoAnalysis(this.backend.gen, this.store.get('sliceIndex'));
  }

  getAutoAnalysisState() {
    return this.v6Workbench?.getAutoAnalysisState?.() ?? null;
  }

  subscribeAutoAnalysis(fn) {
    return this.v6Workbench?.subscribeAutoAnalysis?.(fn) ?? (() => {});
  }

  getBeginnerAutoGuide(opts = {}) {
    this._syncAutoReportWasmAnalysis();
    return this.v6Workbench?.getBeginnerAutoGuide?.(opts) ?? null;
  }

  getBeginnerFunctionGuide(funcVa, opts = {}) {
    this._syncAutoReportWasmAnalysis();
    return this.v6Workbench?.getBeginnerFunctionGuide?.(funcVa, opts) ?? null;
  }

  mountBeginnerWorkflowPanel(container, opts = {}) {
    this._syncAutoReportWasmAnalysis();
    return this.v6Workbench?.mountBeginnerWorkflowPanel?.(container, opts) ?? null;
  }

  async persistAnalysisSession(fields = null, { automatic = false } = {}) {
    this._syncAutoReportWasmAnalysis();
    const fileInfo = this.store.get('fileInfo');
    if (this.sampleOpen || !fileInfo || Boolean(this._isEphemeralMode?.())) return false;
    const epoch = this.backend?.gen;
    const sliceIndex = this.store.get('sliceIndex');
    if (!Number.isSafeInteger(sliceIndex) || sliceIndex < 0) return false;
    const resume = this.analysisResume;
    const source = automatic ? artifactSourceGeneration(this) : null;
    let binaryId = this.backend?.binaryId || null;
    if (!binaryId) {
      try { binaryId = await this.backend.ensureBinaryId(); }
      catch { return false; }
    }
    const current = () => epoch === this.backend?.gen && this.store.get('fileInfo') === fileInfo
      && this.store.get('sliceIndex') === sliceIndex && this.analysisResume === resume
      && (!this.backend?.binaryId || binaryId === this.backend.binaryId)
      && (!automatic || source === artifactSourceGeneration(this));
    if (!binaryId || !current()) return false;
    const save = async selected => {
      try {
        if (!selected || selected.includes('autoReport')) void this._persistOverview(binaryId, sliceIndex).catch(() => recordFallback('app:persist_overview'));
        return await resume.save(binaryId, sliceIndex, captureAppAnalysisState(this, selected));
      } catch {
        return false;
      }
    };
    const pending = pendingCheckpoints.get(this);
    if (!automatic) {
      // REG-QUESTION-CHECKPOINT: a failed page-hide save or a newer
      // publication during the write still needs the deferred checkpoint.
      if (fields || !pending?.current() || pending.binaryId !== binaryId) return save(fields);
      const version = pending.version;
      const saved = await save(fields);
      if (saved && pending.version === version && pendingCheckpoints.get(this) === pending) pendingCheckpoints.delete(this);
      return saved;
    }

    // REG-QUESTION-CHECKPOINT (tests/analysis-resume-persistence.test.mjs):
    // symbols, strings and graph each copied the entire session during one search.
    // Hold only the field names until idle. Never wait in a shared producer, or
    // capture a different file or patched bytes under the original identity.
    if (pending?.current() && pending.binaryId === binaryId) {
      pending.version++;
      if (!fields) pending.fields = null;
      else for (const field of fields) pending.fields?.add(field);
      return pending.done;
    }
    const signal = this._lifecycleController?.signal;
    const batch = { current, binaryId, version:0, fields:fields && new Set(fields), done:null };
    pendingCheckpoints.set(this, batch);
    batch.done = questionGateFor(this).whenIdle(signal, () => {
      if (pendingCheckpoints.get(this) !== batch) return false;
      pendingCheckpoints.delete(this);
      if (signal?.aborted || !current() || this.sampleOpen || this._isEphemeralMode?.()) return false;
      return save(batch.fields && [...batch.fields]);
    });
    return batch.done;
  }

  async restoreAnalysisSession(binaryId, sliceIndex, epoch = this.backend.gen) {
    const outcome = this._analysisRestore = { epoch, sliceIndex, restored:false, reason:null };
    outcome.restored = await this._restoreAnalysisState(binaryId, sliceIndex, epoch);
    if (!outcome.restored) outcome.reason = this.analysisResume?.lastMiss ?? null;
    return outcome.restored;
  }

  async _restoreAnalysisState(binaryId, sliceIndex, epoch) {
    if (Boolean(this._isEphemeralMode?.()) || !binaryId || !Number.isSafeInteger(sliceIndex) || sliceIndex < 0) return false;
    try {
      const snapshot = await this.analysisResume.load(binaryId, sliceIndex);
      if (!snapshot || epoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return false;
      const restored = applyAppAnalysisState(this, snapshot);
      if (restored) this._syncAutoReportWasmAnalysis();
      if (!restored) await this.analysisResume.delete(binaryId, sliceIndex).catch(() => false);
      return restored;
    } catch {
      await this.analysisResume.delete(binaryId, sliceIndex).catch(() => false);
      return false;
    }
  }

  /** Says what came back, so redone or unfinished analysis is not taken for a finished one. */
  _announceAnalysisRestore(restored) {
    if (restored) {
      const stages = this.getAutoAnalysisState()?.staged?.stages;
      const finished = !!stages && Object.values(stages).every(stage => stage.status === 'done');
      toast(finished
        ? pick('前回の解析結果を開きました', 'Opened your previous results')
        : pick('前回の解析の続きから始めます', 'Continuing the previous analysis'));
    } else if (this._analysisRestore?.reason === 'version') {
      toast(pick('アプリの更新後なので解析し直します。名前とメモは残っています。',
        'The app was updated, so this is analysed again. Names and notes are kept.'));
    }
  }

  async restoreLastAnalysisFile() {
    if (Boolean(this._isEphemeralMode?.())) return false;
    const blocked = () => Boolean(
      this.store.get('fileInfo')
      || this.store.get('fileLoading')
      || (this._openSequence || 0) > 0
      || this._lifecycleController?.signal?.aborted
    );
    if (blocked()) return false;
    try {
      const saved = await this.analysisResume.loadLastFile();
      if (!saved?.file || blocked()) return false;
      // REG-RESUME-CHOICE: the file may change while the banner is visible.
      if (typeof document !== 'undefined' && document.body && this._lifecycleController) {
        // #8712: keep the resume UI out of the startup graph.
        const { offerCachedFile } = await import('./ui/cached-file-prompt.js');
        if (blocked()) return false;
        const resume = await offerCachedFile(this, saved.file.name, pick);
        if (blocked()) return false;
        if (!resume) { this.startupRestoreSkipped = true; return false; }
      }
      await this.openFile(saved.file, { restored:true, sliceIndex:saved.sliceIndex });
      return !!this.store.get('fileInfo');
    } catch {
      return false;
    }
  }

  /* ── 編集 Undo / Redo スタック ───────────────────────────── */

  nextEditSeq() {
    this._editHistorySeq = (this._editHistorySeq || 0) + 1;
    return this._editHistorySeq;
  }

  _notifyUndoStateChanged() {
    if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('hex:undo-state-changed'));
    }
  }

  // REG-SAME-VAR (tests/ui/ipad-comfort.test.mjs): Save on 4096:a1
  // must wait for Undo of fixed → initial, without blocking 4096:a2.
  pendingVarReplay(addr, varKey) {
    const replay = this._historyPending;
    return replay?.notes === this.notes && replay?.entry?.type === 'var' &&
      replay.entry.varKey === varKey && BigInt(replay.entry.addr) === BigInt(addr) ? replay.done : null;
  }

  recordUndo(entry) {
    if (this._applyingUndo || !entry || typeof entry !== 'object') return false;
    if (entry.type !== 'name' && entry.type !== 'comment' && entry.type !== 'patch' && entry.type !== 'patch-toggle' && entry.type !== 'var') return false;
    // REG-SAME-VAR: the note store defers 4096:a1 until its pending
    // replay settles. Keep its history entry in the same order.
    if (entry.type === 'var' && this.pendingVarReplay(entry.addr, entry.varKey)) {
      this._historyPending.queued.push(entry);
      return true;
    }
    const stamped = entry._seq != null ? entry : { ...entry, _seq: this.nextEditSeq() };
    stamped._ts = Date.now();
    stamped._typeTxRevisionAtRecord = this.v6?.typeTx?.revision ?? null;
    this._undoStack.push(stamped);
    if (this._undoStack.length > this._undoLimit) {
      this._undoStack.splice(0, this._undoStack.length - this._undoLimit);
    }
    // REG-REDO-BRANCH / REG-HISTORY-ORDER (tests/a3-type-var-edit-undo.test.mjs):
    // a new comment clears Redo even if a pending variable write rejects.
    // The receipt retains its own entry independently of the stack.
    if (this._historyPending) this._historyPending.branched = true;
    this._redoStack.length = 0;
    if (this.v6?.typeTx?.redoStack) {
      this.v6.typeTx.redoStack.length = 0;
    }
    this.v6?.typeEditController?.notifyHistoryChanged?.();
    this._notifyUndoStateChanged();
    return true;
  }

  _applyUndoEntry(entry, direction) {
    const isUndo = direction === 'undo';
    if (entry.type === 'name') {
      let addr;
      try { addr = BigInt(entry.addr); } catch { return false; }
      const value = isUndo ? (entry.before ?? '') : (entry.after ?? '');
      if (this.notes && this.notes !== EMPTY_NOTES) this.notes.setName(addr, value);
      if (this.symbols && this.symbols !== EMPTY_INDEX) this.symbols.rename(addr, value);
      this.viewer?.setSymbols?.(this.symbols);
      this.syncSymbolsStore();
      this.updateChrome?.();
      try {
        if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { addr } }));
        }
      } catch { recordFallback('app:catch_L2949'); /* non-fatal */ }
      toast(isUndo ? pick('名前の変更を元に戻しました', 'Undid rename') : pick('名前の変更をやり直しました', 'Redid rename'));
      return true;
    }
    if (entry.type === 'var') {
      let funcAddr;
      try { funcAddr = BigInt(entry.addr); } catch { return false; }
      if (!entry.varKey) return false;
      const value = isUndo ? (entry.before ?? '') : (entry.after ?? '');
      // REG-VAR-HISTORY (tests/a3-type-var-edit-undo.test.mjs): never
      // announce Undo of "fixed" when restoring "delete" failed to save.
      const notes = this.notes;
      if (!notes || notes === EMPTY_NOTES) return false;
      const saved = notes.setVarName(funcAddr, entry.varKey, value, { fromHistory:true });
      const publish = ok => {
        if (ok === false || notes !== this.notes) return false;
        /** @type {any} */ (this)._pseudocodeCache?.delete?.('0x' + funcAddr.toString(16));
        this.updateChrome?.();
        if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          document.dispatchEvent(new CustomEvent('hex:var-renamed', { detail: { addr: funcAddr, varKey: entry.varKey, value } }));
        }
        toast(isUndo ? pick('変数名の変更を元に戻しました', 'Undid variable rename') : pick('変数名の変更をやり直しました', 'Redid variable rename'));
        return true;
      };
      return saved instanceof Promise ? saved.then(publish) : publish(saved);
    }
    if (entry.type === 'comment') {
      let addr;
      try { addr = BigInt(entry.addr); } catch { return false; }
      const notes = this.notes;
      if (!notes || notes === EMPTY_NOTES || typeof notes.comment !== 'function') return false;
      const value = isUndo ? (entry.before ?? '') : (entry.after ?? '');
      const expected = isUndo ? (entry.after ?? '') : (entry.before ?? '');
      const currentValue = () => notes.comment(addr) || '';
      const confirmedValue = () => typeof notes.confirmedComment === 'function' ? notes.confirmedComment(addr) || '' : currentValue();
      const before = currentValue(), canonical = confirmedValue();
      // REG-COMMENT-UNDO-RECEIPT (#10285, tests/fe-sweep-r3-track-04.test.mjs):
      // a replay already committed before an unrelated edit interrupted its
      // confirmation. Move history without submitting the same write twice.
      // REG-ORDINARY-HISTORY-RETRY: fallback can hold the intended value
      // in memory after a failed point write. Retry that dirty row, never
      // advance Undo/Redo on a matching value alone.
      const retryFallback = !notes.requiresAtomicMirrorSeed &&
        (notes.hasUnconfirmedComment?.(addr) ?? notes._localDirty?.has?.('comments:'+String(addr))) === true;
      if (before === value && canonical === value && !retryFallback) return true;
      // REG-COMMENT-UNDO-RECEIPT: an older local draft must not overwrite an
      // unrelated peer value. A failed replay can be retried only if its
      // primary predecessor is still the expected text. Undo can also cancel
      // an uncommitted draft whose canonical text already equals the target.
      if ((before !== expected && !(before === value && (canonical === expected || retryFallback))) ||
          (canonical !== expected && canonical !== value)) {
        toast(pick('メモが別の編集で変更されたため、履歴を適用していません。', 'The comment was changed by another edit. History was not applied.'));
        return false;
      }
      const epoch = this.backend?.gen, file = this.store?.get?.('fileInfo'), slice = this.store?.get?.('sliceIndex');
      const current = () => this.notes === notes && this.backend?.gen === epoch
        && this.store?.get?.('fileInfo') === file && this.store?.get?.('sliceIndex') === slice;
      const fromReplay = this._applyingUndo;
      const publish = (ok, asynchronous = false) => {
        if (!current() || (asynchronous && fromReplay && this._historyPending?.entry !== entry)) return false;
        if (!ok || currentValue() !== value || confirmedValue() !== value) {
          toast(pick('メモを保存できていません。履歴は移動していません。', 'The comment has not been saved. History was not moved.'));
          return false;
        }
        this.viewer?.invalidate?.();
        this.updateChrome?.();
        toast(notes.memoryOnly
          ? pick('メモの履歴を適用しました（このタブのみ）。', 'Comment history applied in this tab only.')
          : isUndo ? pick('コメントの変更を元に戻しました。', 'Undid comment edit') : pick('コメントの変更をやり直しました。', 'Redid comment edit'));
        return true;
      };
      if (!notes.setComment(addr, value)) return publish(false);
      if (notes.requiresAtomicMirrorSeed === true) {
        // The setter accepted the live draft, not necessarily its IDB write.
        // Capture the exact primary receipt before any other user edit.
        let receipt;
        try { receipt = notes.confirmPrimarySave?.({commentAddr:addr}); }
        catch { recordFallback('app:comment-undo-confirm-primary'); return publish(false); }
        return Promise.resolve(receipt).then(ok => publish(ok === true, true), () => {
          recordFallback('app:comment-undo-confirm-primary'); return publish(false, true);
        });
      }
      return publish(true);
    }
    if (entry.type === 'patch') {
      let offset;
      try { offset = BigInt(entry.offset); } catch { return false; }
      const isRemoval = entry.action === 'remove' || entry.after == null;
      try {
        const metaOf = (p, fallback) => p?.meta || (
          p && (p.addr != null || p.text != null || p.label != null || p.reason != null)
            ? { addr: p.addr ?? null, text: p.text ?? null, label: p.label ?? null, reason: p.reason ?? null,
                ...(p.lines ? { lines: p.lines } : {}), ...(p.source ? { source: p.source } : {}) }
            : fallback
        );
        // REG-PATCH-PARKED (tests/answer-patch-site.test.mjs): a switched-off
        // patch came back switched on, so the export contained it.
        const restore = (p) => (p.enabled === false ? this.patches.addDisabled(offset, p.before, p.after, metaOf(p, entry.meta))
          : this.patches.add(offset, p.before, p.after, metaOf(p, entry.meta)));
        if (isUndo) {
          if (isRemoval && entry.before) {
            const prev = entry.before;
            if (prev && typeof prev === 'object' && !ArrayBuffer.isView(prev) && !Array.isArray(prev) && prev.before && prev.after) {
              restore(prev);
            } else if (entry.origBytes) {
              this.patches.add(offset, entry.origBytes, prev, entry.meta);
            }
          } else if (entry.prevPatch && entry.prevPatch.before && entry.prevPatch.after) {
            restore(entry.prevPatch);
          } else {
            this.patches.remove(offset);
          }
        } else {
          if (isRemoval) {
            this.patches.remove(offset);
          } else {
            this.patches.add(offset, entry.before, entry.after, entry.meta);
          }
        }
      } catch {
        toast(pick('パッチの元に戻す／やり直しが競合しました。現在の状態を確認してください。', 'Patch undo/redo conflicted with another patch'));
        return false;
      }
      this.store.set({ patches: this.patches.size });
      this.viewer?.invalidate?.();
      this.updateChrome?.();
      toast(isUndo ? pick('パッチを元に戻しました', 'Undid patch') : pick('パッチをやり直しました', 'Redid patch'));
      return true;
    }
    if (entry.type === 'patch-toggle') {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      if (!changes.length) return false;
      const ordered = isUndo ? changes.slice().reverse() : changes;
      try {
        for (const item of ordered) {
          if (!item || item.offset == null) continue;
          const offset = BigInt(item.offset);
          const targetEnabled = isUndo ? Boolean(item.beforeEnabled) : Boolean(item.afterEnabled);
          this.patches.setEnabled?.(offset, targetEnabled);
        }
      } catch {
        toast(pick('パッチの元に戻す／やり直しが競合しました。現在の状態を確認してください。', 'Patch undo/redo conflicted with another patch'));
        return false;
      }
      this.store.set({ patches: this.patches.size });
      this.viewer?.invalidate?.();
      this.updateChrome?.();
      toast(isUndo ? pick('パッチの有効／無効の変更を元に戻しました。', 'Undid patch toggle') : pick('パッチの有効／無効の変更をやり直しました。', 'Redid patch toggle'));
      return true;
    }
    return false;
  }

  canUndoEdit() {
    return Boolean(this._undoStack?.length || this.v6?.typeTx?.canUndo?.());
  }

  canRedoEdit() {
    return Boolean(this._redoStack?.length || this.v6?.typeTx?.canRedo?.());
  }

  _shouldUseTypeUndo() {
    const canTypeUndo = Boolean(this.v6?.typeTx?.canUndo?.() && typeof this.v6?.undoTypeEdit === 'function');
    if (!canTypeUndo) return false;
    const appUndoTop = this._undoStack[this._undoStack.length - 1];
    if (!appUndoTop) return true;
    const typeTx = this.v6.typeTx;
    const typeUndoTop = typeTx.undoStack?.[typeTx.undoStack.length - 1];
    return typeBeforeEdit(appUndoTop, typeUndoTop, typeTx.revision);
  }

  _shouldUseTypeRedo() {
    const canTypeRedo = Boolean(this.v6?.typeTx?.canRedo?.() && typeof this.v6?.redoTypeEdit === 'function');
    if (!canTypeRedo) return false;
    const appRedoTop = this._redoStack[this._redoStack.length - 1];
    if (!appRedoTop) return true;
    const typeRedoTop = this.v6.typeTx.redoStack?.[this.v6.typeTx.redoStack.length - 1];
    if (typeRedoTop?._seq != null && appRedoTop?._seq != null) {
      return typeRedoTop._seq <= appRedoTop._seq;
    }
    return false;
  }

  clearUndoHistory() {
    if (this._historyPending) this._historyPending.cancelled = true;
    this._historyPending = null;
    this._undoStack.length = 0;
    this._redoStack.length = 0;
    this.v6?.typeTx?.clear?.();
    this.v6?.typeEditController?.reset?.();
    this._notifyUndoStateChanged();
  }

  // Compensate a failed range without moving or restamping its entries.
  // Reuse the pending-write guard for variable edits during compensation.
  _restoreUndoEntry(entry) {
    if (this._historyPending) return false;
    return replayHistory(this, 'redo', entry);
  }

  undoEdit() {
    if (this._historyPending) return false;
    if (!this._applyingTypeTx && this._shouldUseTypeUndo()) {
      this._applyingTypeTx = true;
      try {
        return Boolean(this.v6.undoTypeEdit()?.ok);
      } finally {
        this._applyingTypeTx = false;
      }
    }
    return replayHistory(this, 'undo');
  }

  redoEdit() {
    if (this._historyPending) return false;
    if (!this._applyingTypeTx && this._shouldUseTypeRedo()) {
      this._applyingTypeTx = true;
      try {
        return Boolean(this.v6.redoTypeEdit()?.ok);
      } finally {
        this._applyingTypeTx = false;
      }
    }
    return replayHistory(this, 'redo');
  }

  /* ── 軽量デルタセッション永続化 ───────────────────────────── */

  _currentDeltaFingerprint() {
    const info = this.store.get('fileInfo') || null;
    const file = this.store.get('file') || null;
    if (!info && !file) return null;
    const sliceIndex = this.store.get('sliceIndex') ?? -1;
    const slice = sliceIndex >= 0 ? info?.slices?.[sliceIndex] || null : null;
    const meta = slice?.info || {};
    const rawHash = this.backend?.contentHash || this.backend?.binaryId || null;
    const sha256 = typeof rawHash === 'string' && rawHash.trim() ? rawHash.trim().toLowerCase().replace(/^bin_sha256_/, '') : null;
    return {
      sha256,
      prefix: sha256 ? sha256.slice(0, 16) : null,
      name: info?.name || file?.name || null,
      size: info?.size ?? file?.size ?? null,
      format: info?.format || this.backend?.formatId || null,
      sliceIndex,
      uuid: meta.uuid || null,
      // REG-DEVICE-RAW: the selected decoder is a view preference. A new
      // session always opens the same raw bytes under the unknown-CPU key.
      architecture: isRawFile(info) ? 'unknown' : this.store.get('architecture') || meta.architecture || meta.cpu || null,
    };
  }

  _createPatchSet(patches = new PatchSet()) {
    const wrap = (method) => {
      const orig = patches[method].bind(patches);
      patches[method] = (...args) => {
        const result = orig(...args);
        if (this.patches === patches) {
          this.viewer?.clearBranchTargets?.();
          this.viewer?.invalidate?.();
          /** @type {any} */ (this).__hexDecompileCache?.clear?.();
          /** @type {any} */ (this)._pseudocodeCache?.clear?.();
          clearAnalysisCache();
          if (/** @type {any} */ (this)._livePropagation?.notifyBulk) {
            /** @type {any} */ (this)._livePropagation.notifyBulk('patches');
          } else if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
            this._livePropagationEpoch = (this._livePropagationEpoch || 0) + 1;
            document.dispatchEvent(new CustomEvent('hex:analysis-propagated', {
              detail: { bulk: true, kind: 'patches', epoch: this._livePropagationEpoch },
            }));
          }
        }
        if (!this._applyingDelta && this.patches === patches) {
          this.store.set({ patches: this.patches.size });
          this.scheduleDeltaSave();
        }
        return result;
      };
    };
    wrap('add');
    wrap('remove');
    wrap('clear');
    if (typeof patches.setEnabled === 'function') wrap('setEnabled');
    if (typeof patches.addDisabled === 'function') wrap('addDisabled');
    return patches;
  }

  setUiResume(patch) {
    if (!patch || typeof patch !== 'object') return false;
    let changed = false;
    if ('explorerFilter' in patch) {
      const val = patch.explorerFilter;
      if (typeof val === 'string' && VALID_EXPLORER_FILTERS.has(val) && this.uiResume.explorerFilter !== val) {
        this.uiResume.explorerFilter = val;
        changed = true;
      }
    }
    if ('explorerSort' in patch) {
      const val = patch.explorerSort;
      if (typeof val === 'string' && VALID_EXPLORER_SORTS.has(val) && this.uiResume.explorerSort !== val) {
        this.uiResume.explorerSort = val;
        changed = true;
      }
    }
    if ('explorerHideLibrary' in patch) {
      const val = Boolean(patch.explorerHideLibrary);
      if (this.uiResume.explorerHideLibrary !== val) {
        this.uiResume.explorerHideLibrary = val;
        changed = true;
      }
    }
    if ('lastFunctionTab' in patch) {
      const val = patch.lastFunctionTab;
      const normalized = val === null ? null : (typeof val === 'string' && VALID_FUNCTION_TABS.has(val) ? val : undefined);
      if (normalized !== undefined && this.uiResume.lastFunctionTab !== normalized) {
        this.uiResume.lastFunctionTab = normalized;
        changed = true;
      }
    }
    if (changed) {
      this._emitUiResumeChanged?.();
      if (!this._applyingDelta) {
        this.scheduleDeltaSave();
      }
    }
    return changed;
  }

  _emitUiResumeChanged() {
    if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
      try {
        document.dispatchEvent(new CustomEvent('hex:ui-resume-changed', {
          detail: { ...this.uiResume },
        }));
      } catch { recordFallback('app:catch_ui_resume_event'); }
    }
  }

  _currentDeltaKey() {
    const fp = this._currentDeltaFingerprint();
    return fp ? makeDeltaKey(fp) : null;
  }

  _captureDeltaEdits({ automaticNotes = false } = {}) {
    const notes = this.notes;
    // An explicit export can recover an unsaved draft. An automatic mirror must not publish it.
    const entries = (key) => (automaticNotes ? notes?.persistenceEntries?.(key) : null) ?? notes?.[key] ?? [];
    const hasNotes = Boolean(notes && notes !== EMPTY_NOTES);
    const patchRows = typeof this.patches?.listAll === 'function'
      ? this.patches.listAll()
      : (this.patches?.list?.() || []);
    const patches = patchRows.map((entry) => ({
      offset: entry.offset,
      before: Array.from(entry.before || [], (b) => Number(b) & 255),
      after: Array.from(entry.after || [], (b) => Number(b) & 255),
      addr: entry.addr ?? null,
      text: entry.text ?? null,
      label: entry.label ?? null,
      reason: entry.reason ?? null,
      ...(Array.isArray(entry.lines) ? { lines: entry.lines.map(String) } : {}),
      ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
      enabled: entry.enabled !== false,
    }));
    const delta = {
      names: hasNotes ? Object.fromEntries(entries('names')) : {},
      comments: hasNotes ? Object.fromEntries(entries('comments')) : {},
      vars: hasNotes ? Object.fromEntries(entries('vars')) : {},
      types: hasNotes ? Object.fromEntries(entries('types')) : {},
      structs: hasNotes && Array.isArray(notes.structs) ? notes.structs.slice() : [],
      bookmarks: this.bookmarks?.list?.() || [],
      patches,
      projectAnnotations: Array.isArray(this.projectAnnotations) ? this.projectAnnotations.slice() : [],
    };
    return Object.assign(delta, this.v6?.exportV2DeltaFields?.() || {});
  }

  _captureDeltaRecord(options) {
    const fingerprint = this._currentDeltaFingerprint();
    const currentRegion = this.store.get('currentRegion') || null;
    const currentAddress = this.store.get('currentAddress') ?? null;
    const currentFn = currentAddress != null ? (this.symbols?.functionAt?.(currentAddress)?.start ?? null) : null;
    const delta = this._captureDeltaEdits(options);
    const routePath = this.store.get('routePath')
      || this.router?.currentPath
      || (typeof window !== 'undefined' && window.location?.hash ? window.location.hash.replace(/^#/, '') : null)
      || null;
    const staged = stagedCacheForProgram(this.v6?.exportStagedAutoAnalysisCache?.() ?? null, this.program, this);
    const resume = {
      lastAddress: currentAddress,
      lastFunction: currentFn,
      lastRegionId: currentRegion?.id ?? null,
      displayMode: this.store.get('displayMode') || null,
      ...(isRawFile(this.store.get('fileInfo')) ? { rawArchitecture: this.store.get('architecture') } : {}),
      routePath,
      history: (this.navigation?.entries || []).slice(-100),
      historyIndex: Number.isSafeInteger(this.navigation?.index) ? this.navigation.index : -1,
      lastGoal: this.lastGoal?.text ? { text: String(this.lastGoal.text) } : null,
      explorerFilter: this.uiResume?.explorerFilter || 'all',
      explorerSort: this.uiResume?.explorerSort || 'address',
      explorerHideLibrary: this.uiResume?.explorerHideLibrary !== false,
      lastFunctionTab: this.uiResume?.lastFunctionTab ?? null,
      stagedAutoAnalysis: staged ? { ...staged, analysisIdentity:this.analysisResume?.analysisIdentity ?? null } : null,
    };
    return {
      format: 'hex-delta-session',
      version: DELTA_SESSION_VERSION,
      fingerprint,
      updatedAt: Date.now(),
      savedCount: countDeltaItems(delta),
      delta,
      resume,
    };
  }

  _applyDeltaRecord(record, { restoreNavigation = true, mergeExisting = false, replaceRawChoice = false, notesPersisted = false, automaticNotes = false } = {}) {
    if (!record || typeof record !== 'object' || !record.delta) return false;
    this._applyingDelta = true;
    try {
      const { delta, resume = {} } = record;
      const notes = this.notes;
      if (notes && notes !== EMPTY_NOTES && !(automaticNotes && (notes.requiresAtomicMirrorSeed === true || notes.canRestoreNotesFromMirror === false))) {
        // REG-DELTA-REPLACE (tests/ui/project-settings-import.browser.mjs):
        // only auto-resume merges edits. If explicit replacement cannot be
        // saved, restore the live maps before touching bookmarks or history.
        const fields = ['names', 'comments', 'vars', 'types'];
        const previous = fields.map(field => ({ field, entries: new Map(notes[field]) }));
        const structs = notes.structs;
        const dirty = notes.dirty;
        let rollback = !mergeExisting;
        try {
          for (const { field, entries } of previous) {
            const map = notes[field];
            map.clear();
            for (const [key, value] of Object.entries(delta[field] || {})) map.set(key, value);
            if (mergeExisting) for (const [key, value] of entries) map.set(key, value);
          }
          notes.structs = Array.isArray(delta.structs) ? delta.structs.slice() : [];
          notes.dirty = !notesPersisted;
          const saved = notesPersisted || (notes.id && notes.save({ replace: !mergeExisting }));
          if (!saved && !mergeExisting) return false;
          rollback = false;
        } finally {
          if (rollback) {
            for (const { field, entries } of previous) {
              notes[field].clear();
              for (const [key, value] of entries) notes[field].set(key, value);
            }
            notes.structs = structs;
            notes.dirty = dirty;
          }
        }
      }

      if (this.bookmarks) {
        this.bookmarks.restore(Array.isArray(delta.bookmarks) ? delta.bookmarks : []);
      }

      // REG-PATCH-RESTORE (tests/ux-review-51-staged-auto-analysis.test.mjs):
      // skip empty → empty restores, avoiding an unnecessary clear event.
      if (this.patches?.clear && (this.patches.totalSize !== 0 || delta.patches?.length)) {
        this.patches.clear();
        for (const entry of delta.patches || []) {
          if (entry?.offset == null) continue;
          try {
            const meta = {
              addr: entry.addr ?? null,
              text: entry.text ?? null,
              label: entry.label ?? null,
              reason: entry.reason ?? null,
              ...(Array.isArray(entry.lines) ? { lines: entry.lines.map(String) } : {}),
              ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
            };
            if (entry.enabled === false && typeof this.patches.addDisabled === 'function') {
              this.patches.addDisabled(BigInt(entry.offset), entry.before || [], entry.after || [], meta);
            } else {
              this.patches.add(BigInt(entry.offset), entry.before || [], entry.after || [], meta);
            }
          } catch { recordFallback('app:catch_L3354'); /* ignore invalid/overlapping patch entries */ }
        }
        this.store.set({ patches: this.patches.list().length });
      }

      this.projectAnnotations = Array.isArray(delta.projectAnnotations)
        ? delta.projectAnnotations.slice()
        : [];
      this.v6?.importV2DeltaFields?.(delta);

      if (this.symbols && this.symbols !== EMPTY_INDEX) {
        const nextEntries = (notes && notes !== EMPTY_NOTES)
          ? notes.nameEntries()
          : Object.entries(delta.names || {}).map(([k, v]) => ({ addr: k, name: v }));
        // REG-RESTORE-ALIASES (tests/ux-review-51-staged-auto-analysis.test.mjs):
        // replacing {} with {} or 4096 → original with the same alias
        // increments symbols.gen and invalidates a restored ProgramIndex.
        const current = this.symbols.renames;
        const aliases = new Map(nextEntries.map(({addr,name}) => [String(addr), name]));
        if (!(current instanceof Map) || current.size !== aliases.size ||
            [...aliases].some(([addr,name]) => current.get(addr) !== name)) {
          this._applySymbolRenames(nextEntries, { replace: true });
        }
        this.viewer?.setSymbols?.(this.symbols);
        this.syncSymbolsStore();
      }

      if (resume.lastGoal?.text) {
        this.lastGoal = { text: resume.lastGoal.text };
      }
      // REG-PATCH-RESTORE: only bind restored goals after the delta's
      // bytes are known. A changed byte invalidates both old indexes.
      const restoring = mergeExisting && this._analysisRestore?.restored === true;
      if (restoring) {
        bindCheckpointSource(this, this.stringIndex);
        bindCheckpointSource(this, this.program);
        goalInputs.delete(this);
      }
      let staged = stagedCacheForProgram(resume.stagedAutoAnalysis, this.program, restoring ? this : null);
      // A manual index invalidates prior completions even for imports without
      // a summary. An incomplete import alone cannot invalidate a live WASM graph.
      const invalidateGraph = Boolean(this.program && this.program.__hexAutoWasm !== true);
      if (staged || invalidateGraph) {
        // An explicit import can arrive after analysis. Keep verified live
        // results together instead of replacing only the candidate list.
        if (!mergeExisting && !invalidateGraph && !staged.stages?.goals?.completed) {
          const live = stagedCacheForProgram(this.v6?.exportStagedAutoAnalysisCache?.(), this.program, this);
          if (live?.stages?.goals?.completed) {
            staged = {
              ...staged,
              stages: { ...staged.stages, callgraph:live.stages.callgraph, goals:live.stages.goals },
              goalCandidatesSummary: live.goalCandidatesSummary,
            };
          }
        }
        this.v6?.restoreStagedAutoAnalysis?.(staged, { invalidateGraph });
        this.stagedGoalCandidates = Array.isArray(staged?.goalCandidatesSummary)
          ? staged.goalCandidatesSummary.slice()
          : [];
        try { this.store?.set?.({ goalCandidates: this.stagedGoalCandidates }); } catch { recordFallback('app:catch_L3381'); /* non-fatal */ }
        const cachedEntries = staged?.recoveredNamesSummary?.entries;
        if (Array.isArray(cachedEntries) && cachedEntries.length > 0 && this.symbols && this.symbols !== EMPTY_INDEX && typeof this.symbols.addNames === 'function') {
          const toAdd = [];
          for (const entry of cachedEntries) {
            if (!entry?.va || !entry?.name) continue;
            let vaBig;
            try { vaBig = BigInt(entry.va); } catch { continue; }
            const decKey = vaBig.toString();
            const noteName = notes && notes !== EMPTY_NOTES ? (notes.nameOf?.(vaBig) ?? notes.names?.get?.(decKey) ?? null) : null;
            if (typeof noteName === 'string' && noteName.trim()) continue;
            if (this.symbols.renamedAt?.(vaBig) || this.symbols.renames?.has?.(decKey)) continue;
            const existingName = this.symbols.nameAt?.(vaBig) ?? null;
            if (existingName && !isStrippedFunctionName(existingName)) continue;
            toAdd.push({
              addr: vaBig,
              name: entry.name,
              provenance: { source: entry.source || 'auto', confidence: 0.95, confirmed: false },
            });
          }
          if (toAdd.length > 0) {
            const added = this.symbols.addNames(toAdd);
            if (added > 0) {
              this.viewer?.setSymbols?.(this.symbols);
              this.syncSymbolsStore();
            }
          }
        }
      }

      const rawFile = this.store.get('fileInfo');
      const hasRawChoice = isRawFile(rawFile) && rawFile.raw.capability != null;
      // REG-DEVICE-RAW-IDENTITY: an automatic load is already keyed by the
      // current bytes. An import must prove a match even on a fresh file.
      const applyRawChoice = mergeExisting ? !hasRawChoice : replaceRawChoice;
      if (isRawFile(rawFile) && applyRawChoice &&
          (resume.rawArchitecture === 'unknown' || RAW_ARCHITECTURES.has(resume.rawArchitecture))) {
        this.setRawArchitecture(resume.rawArchitecture, { mode: resume.displayMode });
      } else if (!hasRawChoice && (resume.displayMode === 'asm' || resume.displayMode === 'hex')) {
        if (resume.displayMode === 'hex' || this.store.get('canDisassemble')) {
          this.setMode(resume.displayMode);
        }
      }

      this.restoredRoutePath = typeof resume.routePath === 'string' && resume.routePath.trim()
        ? resume.routePath.trim()
        : null;

      this.uiResume = {
        explorerFilter: typeof resume.explorerFilter === 'string' && VALID_EXPLORER_FILTERS.has(resume.explorerFilter)
          ? resume.explorerFilter
          : 'all',
        explorerSort: typeof resume.explorerSort === 'string' && VALID_EXPLORER_SORTS.has(resume.explorerSort)
          ? resume.explorerSort
          : 'address',
        explorerHideLibrary: resume.explorerHideLibrary !== false,
        lastFunctionTab: typeof resume.lastFunctionTab === 'string' && VALID_FUNCTION_TABS.has(resume.lastFunctionTab)
          ? resume.lastFunctionTab
          : null,
      };
      this._emitUiResumeChanged?.();

      if (restoreNavigation && this.navigation && Array.isArray(resume.history) && resume.history.length) {
        const limit = this.navigation.limit > 0 ? this.navigation.limit : 40;
        this.navigation.entries = resume.history.slice(-limit);
        const dropped = resume.history.length - this.navigation.entries.length;
        const idx = Number(resume.historyIndex);
        this.navigation.index = Number.isSafeInteger(idx)
          ? Math.max(0, Math.min(this.navigation.entries.length - 1, idx - dropped))
          : this.navigation.entries.length - 1;
        this.navigation.onChange?.(this.navigation.snapshot());
      }

      let restoredPosition = false;
      if (restoreNavigation && resume.lastAddress != null) {
        let lastAddr = null;
        try {
          lastAddr = typeof resume.lastAddress === 'bigint' ? resume.lastAddress : BigInt(resume.lastAddress);
        } catch { lastAddr = null; }
        if (lastAddr != null) {
          const regions = this.store.get('regions') || [];
          const raw = this.store.get('fileInfo')?.raw || null;
          const matchesAddr = (r) => Boolean(r && !r.zerofill && r.size > 0n && lastAddr >= r.vmAddr && lastAddr < r.vmAddr + r.size);
          let target = null;
          if (resume.lastRegionId) {
            if (raw && raw.id === resume.lastRegionId && matchesAddr(raw)) {
              target = raw;
            } else {
              target = regions.find((r) => r.id === resume.lastRegionId && matchesAddr(r)) || null;
            }
          }
          if (!target) {
            target = regions.find(matchesAddr) || (regions.length === 0 && matchesAddr(raw) ? raw : null);
          }
          if (target) {
            const cur = this.store.get('currentRegion');
            if (cur !== target && (target === raw || Boolean(resume.lastRegionId) || Boolean(cur))) {
              this.selectRegion(target, { silent: true });
            }
            this.goToAddress(lastAddr, { history: false });
            restoredPosition = true;
          }
        }
      }
      if (!restoredPosition && restoreNavigation && resume.lastRegionId) {
        const regions = this.store.get('regions') || [];
        const raw = this.store.get('fileInfo')?.raw || null;
        const target = regions.find((r) => r.id === resume.lastRegionId && !r.zerofill && r.size > 0n)
          || (raw && raw.id === resume.lastRegionId && !raw.zerofill && raw.size > 0n ? raw : null);
        if (target) this.selectRegion(target, { silent: true });
      }

      this.updateChrome?.();
      return true;
    } finally {
      this._applyingDelta = false;
    }
  }

  // REG-BOOKMARK-RESTORING: ordinary bookmark controls must wait until
  // both project metadata and the automatic backup have settled.
  canEditBookmarks() {
    if(this.workspace?.canEditBookmarkMetadata?.()===false)return false;
    return Boolean(this._isEphemeralMode?.() || this.sampleOpen || this._isDeltaReady());
  }

  _isDeltaReady() {
    return this._deltaReadyEpoch === this.backend.gen && this._deltaReadySlice === this.store.get('sliceIndex');
  }

  _resetDeltaReadiness() {
    this._pendingDeltaRecovery = null;
    this._deltaReadyEpoch = -1;
    this._deltaReadySlice = -1;
    if (this._deltaSaveTimer != null) {
      clearTimeout(this._deltaSaveTimer);
      this._deltaSaveTimer = null;
    }
  }

  _resetBlocksDeltaSave(deltaKey) {
    const reset = this._deltaResets?.get(deltaKey ?? '__unbound__');
    if (!reset?.blockWrites || reset.key !== deltaKey) return false;
    if (reset.isCurrent && !reset.isCurrent()) return false;
    // A newer edit invalidates the destructive intent. Let outgoing saves
    // capture the old binding before switching away. DeltaSessionStore
    // queues this write behind the pending removal under the original key.
    return !reset.hasNewEdits?.();
  }

  scheduleDeltaSave() {
    if (Boolean(this._isEphemeralMode?.()) || this.sampleOpen || !this.store.get('fileInfo')) return false;
    const ready = this._isDeltaReady();
    const pending = ready ? null : this._pendingDeltaRecovery;
    if (!ready && (!pending?.current() || this._deltaSaveTimer != null)) return false;
    const deltaKey = this._currentDeltaKey();
    // A write fence must not prevent the read that revalidates a fallback.
    if (ready && (this._resetBlocksDeltaSave(deltaKey) || this.deltaSession?.isSaveBlocked?.(deltaKey))) return false;
    if (this._deltaSaveTimer != null) clearTimeout(this._deltaSaveTimer);
    // A later edit may be the first sign of recovery on a single tab.
    // Reuse the save debounce, but only retry a read for a pending restore.
    this._deltaSaveTimer = setTimeout(() => {
      this._deltaSaveTimer = null;
      if (!pending) void this.flushDeltaSave();
      else if (this._pendingDeltaRecovery === pending) this._resumePendingDelta(pending.notes);
    }, 400);
    return ready;
  }

  async flushDeltaSave({ onCaptured } = {}) {
    if (this._deltaSaveTimer != null) {
      clearTimeout(this._deltaSaveTimer);
      this._deltaSaveTimer = null;
    }
    if (Boolean(this._isEphemeralMode?.()) || this.sampleOpen || !this.store.get('fileInfo')) return false;
    const deltaKey = this._currentDeltaKey();
    const reset = this._deltaResets?.get(deltaKey ?? '__unbound__');
    const sourceEdits = reset && reset.key === deltaKey && reset.isCurrent?.() && reset.hasNewEdits?.();
    if (sourceEdits) reset.latestSourceSaveRequest = Promise.resolve(false);
    if (!deltaKey || !this._isDeltaReady() || this._resetBlocksDeltaSave(deltaKey)
        || this.deltaSession?.isSaveBlocked?.(deltaKey)) return false;
    const epoch = this.backend.gen;
    const sliceIndex = this.store.get('sliceIndex');
    const info = this.store.get('fileInfo'), notes = this.notes;
    const isCurrent = () => epoch === this.backend.gen && sliceIndex === this.store.get('sliceIndex')
      && this.store.get('fileInfo') === info && this.notes === notes;
    try {
      // A failed or in-flight first read is not empty. Preserve the previous backup.
      if (notes?.canCaptureNotesMirror === false || (notes?.canRestoreNotesFromMirror === false && !notes.hasAuthoritativeNoteSnapshot)) {
        const error = new Error('Notes are not ready; the previous automatic backup was kept.');
        error.code = 'NOTES_MIRROR_NOT_READY';
        throw error;
      }
      const record = this._captureDeltaRecord({ automaticNotes: true });
      onCaptured?.(record);
      const pending = this.deltaSession.save(deltaKey, record);
      if (sourceEdits) reset.latestSourceSaveRequest = Promise.resolve(pending).then(Boolean, () => false);
      const saved = await pending;
      if (isCurrent()) {
        if (!saved && this.deltaSession.lastError) {
          this._deltaSaveFailure = { key: deltaKey, epoch, error: this.deltaSession.lastError };
          this._reportSaveError(this.deltaSession.lastError);
        } else if (saved) {
          const previous = this._deltaSaveFailure;
          this._deltaSaveFailure = null;
          if ((previous && this._lastSaveError === previous.error) ||
              this._lastSaveError?.code === 'DELTA_FALLBACK_CONFLICT' ||
              this._lastSaveError?.code === 'DELTA_FALLBACK_UNVERIFIED') this._clearSaveError();
        }
      }
      return saved;
    } catch (error) {
      if (isCurrent()) this._reportSaveError(error);
      return false;
    }
  }

  // REG-DELTA-NOTE-RECOVERY (#10290, ui-resilience-errors-and-locks):
  // retry only the interrupted binding. Consume the pending state before
  // hydration so its own remote-sync cannot recursively start another read.
  _resumePendingDelta(notes) {
    const pending = this._pendingDeltaRecovery;
    if (!pending || pending.notes !== notes || !pending.current() || this._isDeltaReady()) return;
    return this.restoreDeltaSession(pending.epoch, pending.sliceIndex).catch(error => this._reportRestoreError(error));
  }

  async restoreDeltaSession(epoch = this.backend.gen, sliceIndex = this.store.get('sliceIndex')) {
    if (Boolean(this._isEphemeralMode?.()) || this.sampleOpen || !this.store.get('fileInfo')) return null;
    if (epoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return null;
    if (this._isDeltaReady()) return this.lastDeltaRestore;
    const deltaKey = this._currentDeltaKey();
    if (!deltaKey) return null;
    const pending = this._pendingDeltaRecovery;
    const recovery = pending?.current() ? pending : null;
    this._pendingDeltaRecovery = null;
    let saveRawChoice = false;
    let retryNotes = !!recovery;
    const owner = this.notes;
    const fileInfo = this.store.get('fileInfo');
    const current = () => owner === this.notes && epoch === this.backend.gen
      && sliceIndex === this.store.get('sliceIndex') && fileInfo === this.store.get('fileInfo')
      && !this._lifecycleController?.signal.aborted && deltaKey === this._currentDeltaKey();
    try {
      const saved = await this.deltaSession.load(deltaKey);
      if (recovery && !current()) return null;
      if (epoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex || this._isDeltaReady()) return null;
      // Before applying the saved view, only a manual choice can have set
      // this capability. Its initial save was deferred until the load ended.
      const info = this.store.get('fileInfo');
      saveRawChoice = isRawFile(info) && info.raw.capability != null;
      // PR #10214 (tests/audit-review-bugfixes.test.mjs): an ambiguous
      // legacy patch set can coexist with a usable fallback. Finish loading
      // once, but warn before editing and keep pagehide from overwriting it.
      if (this.deltaSession.isSaveBlocked?.(deltaKey)) this._reportRestoreError({ code: 'DELTA_RESTORE_BLOCKED' });
      if (!saved && !this.notes?.needsMirrorSeedRecovery) {
        if (recovery && !this.notes?.canCaptureNotesMirror) return null;
        retryNotes = false;
        return null;
      }
      const notes = this.notes;
      if (notes?.requiresAtomicMirrorSeed && (notes.canRestoreNotesFromMirror || notes.needsMirrorSeedRecovery || !notes.hasAuthoritativeNoteSnapshot)) {
        const guard = () => current() && !this._isDeltaReady();
        // A previous write may have failed or another tab may have populated
        // the primary. Read it before trying the atomic insert again.
        retryNotes = true;
        if (notes.needsMirrorSeedRecovery || (!notes.canRestoreNotesFromMirror && !notes.hasAuthoritativeNoteSnapshot)) {
          // #10290 (tests/notes-idb.test.mjs): retry localStorage migration
          // before considering a delta missing the user's legacy structures.
          if (notes.hasPendingPointWrites) {
            await notes.flush();
            if (!guard()) return null;
          }
          const loaded = await notes.hydrateFromIdb({ guard });
          if (!guard()) return null;
          if (loaded.error) throw loaded.error;
        }
        if (notes.canRestoreNotesFromMirror) {
          if (!saved && !notes.hasPendingProjectMirror && !notes.hasPendingMirrorEdits) {
            retryNotes = false;
            return null;
          }
          const result = await notes.restoreNotesFromMirror(saved?.delta ?? {}, { guard });
          if (!guard()) return null;
          if (!result.refreshed) throw result.error || new Error('Memo backup could not be restored.');
        } else if (!notes.hasAuthoritativeNoteSnapshot) {
          throw new Error('Memo backup restoration is pending.');
        }
      }
      retryNotes = !!recovery && !!saved;
      if (!saved) return null;
      const opened = this._analysisRestore?.epoch === epoch && this._analysisRestore.sliceIndex === sliceIndex;
      const stagedAutoAnalysis = stagedCacheForProgram(
        opened ? provenStagedCache(saved.resume?.stagedAutoAnalysis, this) : saved.resume?.stagedAutoAnalysis, this.program);
      let record = stagedAutoAnalysis === saved.resume?.stagedAutoAnalysis
        ? saved : { ...saved, resume: { ...saved.resume, stagedAutoAnalysis } };
      let restoreNavigation = true;
      if (recovery) {
        const { mergePendingEdits } = await import('./cache/delta-replacement.js');
        if (!current() || this._isDeltaReady()) return null;
        // Restore untouched fields from the backup, while preserving changes
        // made in this tab since the failure. IDB owns the note maps.
        const live = this._captureDeltaRecord({ automaticNotes:true });
        record = { ...record, delta:{...record.delta}, resume:{...record.resume} };
        for (const group of ['delta', 'resume']) {
          for (const [field, value] of Object.entries(live[group] || {})) {
            if (group === 'delta' && ['names','comments','vars','types','structs'].includes(field)) continue;
            const before = recovery.before[group][field];
            if (stableStringify(value) === before) continue;
            record[group][field] = group === 'delta'
              ? mergePendingEdits(field, before == null ? undefined : JSON.parse(before), value, record.delta[field])
              : value;
            if (group === 'resume' && ['lastAddress','lastRegionId','history','historyIndex'].includes(field))
              restoreNavigation = false;
          }
        }
        // The regular restore skips overlapping patches and trims bookmarks.
        // Reject a lossy merge before mutating the live view or reopening saves.
        validatePatchEntries(record.delta.patches);
        if (record.delta.bookmarks?.length > MAX_BOOKMARKS) throw new Error('Too many bookmarks to restore.');
        record.savedCount = countDeltaItems(record.delta);
      }
      this._applyDeltaRecord(record, { restoreNavigation, mergeExisting: true, automaticNotes: true });
      retryNotes = false;
      if (opened && this._analysisRestore.restored) {
        const checked = stagedCacheForProgram(stagedAutoAnalysis, this.program, this);
        if (checked !== stagedAutoAnalysis) record = { ...record, resume:{ ...record.resume, stagedAutoAnalysis:checked } };
      }
      const restoreInfo = {
        deltaKey,
        savedCount: record.savedCount,
        updatedAt: record.updatedAt,
        restoredRoutePath: this.restoredRoutePath,
        lastAddress: record.resume?.lastAddress ?? null,
        record,
      };
      this.lastDeltaRestore = restoreInfo;
      this.store.set({ deltaRestored: restoreInfo });
      if (typeof this.onDeltaRestored === 'function') {
        try { this.onDeltaRestored(restoreInfo); } catch { recordFallback('app:catch_L3551'); /* observer isolation */ }
      }
      return restoreInfo;
    } catch (error) {
      this._reportRestoreError(error);
      return null;
    } finally {
      if (retryNotes && current() && !this._isDeltaReady()) {
        if (recovery) this._pendingDeltaRecovery = recovery;
        else {
          const live = this._captureDeltaRecord({ automaticNotes:true });
          const snapshot = fields => Object.fromEntries(Object.entries(fields || {})
            .filter(([k]) => !['names','comments','vars','types','structs'].includes(k))
            .map(([k,v]) => [k,stableStringify(v)]));
          this._pendingDeltaRecovery = { notes:owner, epoch, sliceIndex, current,
            before:{ delta:snapshot(live.delta), resume:snapshot(live.resume) } };
        }
      } else if (!retryNotes && (!recovery || current()) && epoch === this.backend.gen && this.store.get('sliceIndex') === sliceIndex) {
        this._deltaReadyEpoch = epoch;
        this._deltaReadySlice = sliceIndex;
        if (saveRawChoice || recovery) this.scheduleDeltaSave();
      }
    }
  }

  async _resolveRawDeltaHash(info) {
    const epoch = this.backend.gen;
    const sequence = this._openSequence;
    let hash;
    try {
      const id = await this.backend.ensureBinaryId({ priority: 'current' });
      hash = id?.replace(/^bin_sha256_/, '');
    } catch {
      throw new Error('binary-id-unavailable');
    }
    if (epoch !== this.backend.gen || sequence !== this._openSequence || info !== this.store.get('fileInfo')) {
      throw new Error('stale-file');
    }
    if (!/^[a-f0-9]{64}$/.test(hash || '')) throw new Error('binary-id-unavailable');
    return hash;
  }

  exportDeltaJson() {
    const info = this.store.get('fileInfo');
    if (!info) throw new Error('open-file-first');
    const record = this._captureDeltaRecord();
    // REG-DEVICE-RAW-EXPORT: snapshot the choice at export time, but never
    // serialize it without the digest of the file that supplied those bytes.
    if (isRawFile(info) && !/^[a-f0-9]{64}$/.test(record.fingerprint.sha256 || '')) {
      return this._resolveRawDeltaHash(info).then(hash => {
        record.fingerprint.sha256 = hash;
        record.fingerprint.prefix = hash.slice(0, 16);
        return this._serializeDeltaExport(record);
      });
    }
    return this._serializeDeltaExport(record);
  }

  _serializeDeltaExport(record) {
    const json = serializeDeltaJson(record);
    const clean = String(record.fingerprint?.name || 'analysis')
      .replace(/[^a-z0-9._-]+/gi, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 120) || 'analysis';
    return {
      filename: `${clean}.hexdelta.json`,
      json,
      savedCount: record.savedCount,
    };
  }

  async importDeltaJson(text, { allowMismatch = false, confirmReplace = null } = {}) {
    const info = this.store.get('fileInfo');
    if (!info) throw new Error('open-file-first');
    let expectedSha256 = this._currentDeltaFingerprint()?.sha256 || null;
    if (isRawFile(info)) {
      if (!expectedSha256) {
        try {
          expectedSha256 = await this._resolveRawDeltaHash(info);
        } catch (error) {
          return { ok: false, hashMismatch: false, error: error.message, savedCount: 0 };
        }
      }
      if (!/^[a-f0-9]{64}$/.test(expectedSha256 || '')) {
        return { ok: false, hashMismatch: false, error: 'binary-id-unavailable', savedCount: 0 };
      }
    }
    const parsed = parseDeltaJson(text, expectedSha256);
    if (!parsed.ok) {
      return { ok: false, hashMismatch: false, error: parsed.error, savedCount: 0 };
    }
    // DELTA-SLICE (wave5-app-panels-provenance.test.mjs): a hash match
    // must not silently replace edits on a different slice of this file.
    const target = { ...this._currentDeltaFingerprint(), sha256:expectedSha256 };
    if (!parsed.hashMismatch && deltaSliceMismatch(target, parsed.record.fingerprint)) {
      return { ok:false, hashMismatch:false, error:'HEX_PROJECT_BINARY_MISMATCH', savedCount:0 };
    }
    if (parsed.hashMismatch && !allowMismatch) {
      return {
        ok: false,
        hashMismatch: true,
        error: 'binary-hash-mismatch',
        record: parsed.record,
        savedCount: parsed.record.savedCount,
      };
    }
    // REG-DELTA-REPLACE: the same file hash does not mean the local edits
    // are disposable. Do not change readiness, history or storage before consent.
    // See tests/ui/project-settings-import.browser.mjs (cancel + stale preview).
    const epoch = this.backend.gen;
    const slice = this.store.get('sliceIndex');
    const notes = this.notes;
    // REG-DELTA-LATE-SAVE (wave5-app-panels-provenance.test.mjs): if A's
    // write completes after switching to B, never autosave or refresh B.
    const sameTarget = () => epoch === this.backend.gen && slice === this.store.get('sliceIndex')
      && info === this.store.get('fileInfo') && notes === this.notes && !this.store.get('fileLoading');
    // REG-DEVICE-RAW-IMPORT (workbench-columns.browser): only an explicit
    // import for these bytes may override a choice made while loading.
    const replaceRawChoice = Boolean(expectedSha256 && parsed.record.fingerprint?.sha256 === expectedSha256);
    const imported = {
      ok: true,
      hashMismatch: parsed.hashMismatch,
      error: null,
      record: parsed.record,
      savedCount: parsed.record.savedCount,
    };
    if (!notes?.id || notes === EMPTY_NOTES) {
      // REG-DEVICE-RAW-IDENTITY (tests/wave5-app-panels-provenance.test.mjs):
      // a decoder-only export can be opened before notes attach. Change
      // only the view, leaving pending edits, readiness and history intact.
      const resume = parsed.record.resume;
      if (!isRawFile(info) || !resume.rawArchitecture || parsed.record.savedCount !== 0) {
        return { ok: false, error: 'notes-unavailable' };
      }
      if (replaceRawChoice) this.setRawArchitecture(resume.rawArchitecture, { mode: resume.displayMode });
      return imported;
    }
    // #2622 (tests/issue-2622-startup-module-graph.mjs): load the preview
    // only on import. A file switch while loading must invalidate the request.
    const { deltaReplacementSummary } = await import('./cache/delta-replacement.js');
    if (!sameTarget()) {
      return { ok: false, error: 'delta-preview-changed' };
    }
    const current = this._captureDeltaRecord().delta;
    const summary = deltaReplacementSummary(current, parsed.record.delta);
    // REG-DELTA-UNVERIFIED (#10297, tests/wave5-app-panels-provenance.test.mjs):
    // adding a legacy display hint to an empty file still changes that file.
    const unverifiedTarget = deltaTargetUnverified(target, parsed.record.fingerprint);
    if (unverifiedTarget || summary.deleted || summary.overwritten) {
      const preview = { ...summary, unverifiedTarget };
      if (typeof confirmReplace !== 'function') {
        return { ok: false, error: 'delta-confirmation-required', summary:preview };
      }
      const before = stableStringify(current);
      if (await confirmReplace(preview) !== true) return { ok: false, cancelled: true };
      if (!sameTarget() || before !== stableStringify(this._captureDeltaRecord().delta)) {
        return { ok: false, error: 'delta-preview-changed' };
      }
    }
    const publish = (notesPersisted) => {
      if (!this._applyDeltaRecord(parsed.record, {
        restoreNavigation: true, notesPersisted, replaceRawChoice,
      })) return false;
      this._deltaReadyEpoch = epoch;
      this._deltaReadySlice = slice;
      // REG-IMPORT-HISTORY: clear at publication, before any further await.
      this.clearUndoHistory();
      return true;
    };
    // #10217 (wave5-app-panels-provenance.test.mjs): a queued write can
    // still fail. Keep the current maps, bookmarks and history live while
    // the detached replacement is pending, even on a same-file import.
    if (notes._useIdb) {
      const reviewed = stableStringify(current);
      const architecture = this.store.get('architecture');
      const isCurrent = () => sameTarget()
        && architecture === this.store.get('architecture') && reviewed === stableStringify(this._captureDeltaRecord().delta);
      const saved = await notes.saveAsync({ replace:true, pendingImport:{ delta:parsed.record.delta, isCurrent, publish } });
      if (!saved) return { ok:false, error:isCurrent() ? notes.lastSaveError?.code || 'STORAGE_ERROR' : 'delta-preview-changed' };
    } else if (!publish(false)) {
      return { ok: false, error: notes.lastSaveError?.code || 'STORAGE_ERROR' };
    }
    if (!sameTarget()) return { ok:false, error:'delta-preview-changed' };
    await this.flushDeltaSave();
    if (!sameTarget()) return { ok:false, error:'delta-preview-changed' };
    this.workspace?.autosave?.();
    this.viewer?.setSymbols?.(this.symbols);
    this.syncSymbolsStore();
    this.updateChrome?.();
    return imported;
  }

  async resetDeltaSession() {
    const key = this._currentDeltaKey();
    const mapKey = key ?? '__unbound__';
    const resets = (this._deltaResets ??= new Map());
    if (resets.get(mapKey)?.isCurrent?.() || this.store.get('fileLoading')) return false;
    const mirror = this.sampleOpen || this._isEphemeralMode?.() ? null : this.workspace;
    if (mirror && !mirror.isBoundForReset()) return false;
    const reset = { key, blockWrites:true };
    resets.set(mapKey, reset);
    try {
      return await this._resetBoundDeltaSession(key, mirror, reset);
    } finally {
      if (resets.get(mapKey) === reset) resets.delete(mapKey);
    }
  }

  async _resetBoundDeltaSession(deltaKey, mirror, reset) {
    if (this._deltaSaveTimer != null) {
      clearTimeout(this._deltaSaveTimer);
      this._deltaSaveTimer = null;
    }
    const epoch = this.backend.gen;
    const sliceIndex = this.store.get('sliceIndex');
    const info = this.store.get('fileInfo'), notes = this.notes;
    const revision = mirror?.bindingRevision, bindSequence = mirror?.bindSequence;
    const isCurrent = () => epoch === this.backend.gen && sliceIndex === this.store.get('sliceIndex')
      && !this.store.get('fileLoading') && this.store.get('fileInfo') === info && this.notes === notes
      && deltaKey === this._currentDeltaKey()
      && (!mirror || (this.workspace === mirror && mirror.isBoundForReset()
        && revision === mirror.bindingRevision && bindSequence === mirror.bindSequence));
    const reportOutgoingSave = async () => {
      const request = reset.latestSourceSaveRequest;
      if (!request || await request || request !== reset.latestSourceSaveRequest) return false;
      // A request failure is not proof of lost edits; an earlier attempt
      // may have saved the same draft, or another tab may have changed it.
      const code = 'HEX_RESET_SOURCE_SAVE_ATTEMPT_FAILED';
      throw Object.assign(new Error(code), { code });
    };
    reset.isCurrent = isCurrent;
    if (deltaKey) {
      // The confirmation applies to the captured edits, not to any new
      // annotations, notes or patch changes entered while storage is busy.
      const requested = stableStringify(this._captureDeltaEdits());
      const hasNewEdits = () => requested !== stableStringify(this._captureDeltaEdits());
      reset.hasNewEdits = hasNewEdits;
      let removed = false;
      // PR #10214 (tests/ui/project-settings-import.browser.mjs): a failed
      // deletion of a protected session must leave live edits and undo intact.
      try {
        removed = await this.deltaSession.remove(deltaKey, {
          canRemove: () => isCurrent() && !hasNewEdits(),
        });
      } catch {
        recordFallback('app:catch_L3624');
      }
      if (!isCurrent()) return reportOutgoingSave();
      if (hasNewEdits()) {
        // The delete can already have crossed a durable commit boundary.
        // Repair from the intact live state through the usual guarded writer.
        reset.blockWrites = false;
        let repairing = null;
        const saved = await this.flushDeltaSave({
          onCaptured: (record) => { repairing = stableStringify(record.delta); },
        });
        if (!isCurrent()) return reportOutgoingSave();
        const stillSameEdits = repairing === stableStringify(this._captureDeltaEdits());
        const code = saved && stillSameEdits ? 'HEX_RESET_NEW_EDITS_SAVED' : 'HEX_RESET_NEW_EDITS_UNSAVED';
        throw Object.assign(new Error(code), { code });
      }
      if (!removed) return false;
      reset.hasNewEdits = null;
      // REG-DELTA-RESET-STATUS (#10298): the discarded draft no longer
      // needs a retry. Settle it before the mirror wait allows new edits.
      const failure = this._deltaSaveFailure;
      if (failure?.key === deltaKey && failure.epoch === epoch) {
        this._deltaSaveFailure = null;
        if (this._lastSaveError === failure.error) this._clearSaveError();
      }
    }
    if (!isCurrent()) return false;
    this._deltaReadyEpoch = epoch;
    this._deltaReadySlice = sliceIndex;
    let noteReceipt = true, mirrorReceipt = true;
    this._applyingDelta = true;
    try {
      if (notes && notes !== EMPTY_NOTES) {
        noteReceipt = notes.clear({durable:true});
      }
      this.clearUndoHistory();
      this.bookmarks?.clear?.({ silent: false });
      if (this.patches?.clear) {
        this.patches.clear();
        this.store.set({ patches: 0 });
      }
      this.projectAnnotations = [];
      this.lastGoal = null;
      this.lastGoalContext = null;
      if (this.symbols && this.symbols !== EMPTY_INDEX) {
        this._applySymbolRenames([], { replace: true });
        this.viewer?.setSymbols?.(this.symbols);
        this.syncSymbolsStore();
      }
      const region = this.store.get('currentRegion');
      this.navigation?.reset?.(region ? this.navigationEntry(region.vmAddr, pick('解析の開始', 'Analysis start')) : null);
      this.lastDeltaRestore = null;
      this.restoredRoutePath = null;
      this.uiResume = { explorerFilter: 'all', explorerSort: 'address', explorerHideLibrary: true, lastFunctionTab: null };
      this._emitUiResumeChanged?.();
      this.store.set({ deltaRestored: null });
      this.updateChrome?.();
      // Ordinary note/bookmark listeners suppress autosave while applying a
      // delta. Capture the cleared full project before another file can bind.
      if (mirror) mirrorReceipt = mirror.persistReset(noteReceipt);
      // Edits made after the cleared snapshot are legitimate. Do not drop
      // their scheduled delta just because the reset receipt is still pending.
      reset.blockWrites = false;
    } finally {
      this._applyingDelta = false;
    }
    const [noteResult, mirrorResult] = await Promise.allSettled([noteReceipt, mirrorReceipt]);
    if (noteResult.status !== 'fulfilled' || noteResult.value === false
        || mirrorResult.status !== 'fulfilled' || !mirrorResult.value) {
      throw Object.assign(new Error('HEX_RESET_PERSISTENCE'), {code:'HEX_RESET_PERSISTENCE'});
    }
    return true;
  }

  listRecentDeltaBinaries({ onlyWithDelta = true, limit = 10 } = {}) {
    return this.deltaSession.listRecent({ onlyWithDelta, limit });
  }

  /* ── ファイルを開く ───────────────────────────────────────── */

  _confirmCommentDiscard(signal) {
    return new Promise((resolve) => {
      const cancel = () => resolve(false);
      signal.addEventListener('abort', cancel, { once: true });
      alertDialog(pick('未保存のコメントがあります', 'Unsaved comments'), pick(
        'コメントを保存できませんでした。現在のファイルに戻って保存をやり直すか、未保存の変更を破棄して次のファイルを開いてください。',
        'Comments could not be saved. Stay and retry saving, or discard unsaved comment changes and open the next file.',
      ), {
        signal, focusCancel: true,
        cancelLabel: pick('現在のファイルに戻る', 'Stay on this file'),
        confirmLabel: pick('破棄して開く', 'Discard and open'),
        onConfirm: () => resolve(true), onCancel: cancel,
      });
    });
  }

  async openFile(file, opts) {
    if (!file || this._lifecycleController?.signal?.aborted) return;
    void this.flushDeltaSave();
    void this.persistAnalysisSession();
    // REG-OPEN-FEEDBACK: only dismiss errors tied to the previous file
    // attempt. An unrelated confirmation can still be awaiting a decision.
    this._fileErrorController?.abort();
    this._fileErrorController = new AbortController();
    const { signal } = this._fileErrorController;
    // A project contains edits for the original binary, not executable bytes.
    // Do not unload that binary or apply imported edits from an ordinary open.
    if (/\.hexproj$/i.test(file.name || '')) {
      alertDialog(pick('プロジェクトファイルです', 'This is a project file'), pick(
        '元のバイナリを開いた状態で、その他メニューの「プロジェクトを読み込む」を選んでください。現在のファイルは変更していません。',
        'Open the original binary, then choose “Import project” from the More menu. Your current file has not been changed.',
      ), { signal });
      return;
    }
    const fileSize = Number(file.size);
    if (!Number.isFinite(fileSize) || fileSize <= 0) { alertDialog(t('err.emptyTitle'), t('err.emptyText'), { signal }); return; }
    // Automatic mirrors only contain committed comments. Before replacing
    // the backend, let pending writes settle and protect any failed drafts.
    const outgoing = this.notes;
    if (outgoing?.commentDraftRevision != null) {
      try { await outgoing.flush(); }
      catch { recordFallback('app:open-comment-flush'); }
      if (signal.aborted || outgoing !== this.notes) return;
      const draftRevision = outgoing.commentDraftRevision;
      if (draftRevision != null) {
        if (!await this._confirmCommentDiscard(signal)) return;
        if (signal.aborted || outgoing !== this.notes || draftRevision !== outgoing.commentDraftRevision) return;
      }
    }
    const sampleOpen = !!(opts && opts.sample);
    const restoredOpen = !!(opts && opts.restored);
    this.workspace?.autosave({ immediate: true });
    this._openSequence = (this._openSequence || 0) + 1;
    const openSeq = this._openSequence;
    this._clearV6AutoDeferTimer();
    let info;
    let sliceIndex = -1;
    let resolvedOpenEpoch;
    try {
      this.store.set({ fileLoading: true });
      this.dom?.app?.classList?.add('is-file-loading');
      if (typeof document !== 'undefined') document.body?.classList?.add('is-file-loading');
      this.setBusy(true, t('status.reading', { name:file.name }));
      this.updateChrome();
      this._openPhase = null;
      try {
        info = await this.backend.open(file, {
          onProgress: (progress) => { if (openSeq === this._openSequence) this._showOpenProgress(progress); },
        });
      }
      catch (err) {
        if (openSeq !== this._openSequence || this._lifecycleController?.signal?.aborted || (err && (err.stale || err.code === 'BACKEND_DISPOSED'))) return;
        alertDialog(t('err.openTitle'), openFailureText(err.message), { signal });
        return;
      }
      if (openSeq !== this._openSequence || this._lifecycleController?.signal?.aborted) return;
      const openEpoch=this.backend.gen;
      resolvedOpenEpoch = openEpoch;
      this.analysisResumeReady = Promise.resolve(false);
      this.workspace?.invalidate();
      this._clearSaveError({ force: true });
      this.activeProject=null;
      closeAllSheets();
      this.sampleOpen=sampleOpen;
      this.detailRefresh=null;
      this.forgetSemantics(true);
      this.symbols=EMPTY_INDEX;
      this.symbolsReady=null;
      this.viewer.setSymbols(EMPTY_INDEX);
      this.store.set({ symbolsGen: 0, symbolsReady: false });
      this.store.set({file,fileInfo:info,selectedRow:-1});
      if (info.slices.length) {
        sliceIndex=info.slices.findIndex((entry)=>entry.info && entry.info.isArm64);
        if (sliceIndex < 0) sliceIndex=info.slices.findIndex((entry)=>entry.info);
        // A reload of a fat binary must not move the reader to another slice.
        if (restoredOpen && Number.isSafeInteger(opts.sliceIndex) && info.slices[opts.sliceIndex]?.info) sliceIndex = opts.sliceIndex;
      }
      this._analysisRestore = null;
      this._resetDeltaReadiness();
      this.noteAttachController?.abort();
      this.clearUndoHistory();
      this.notes?.dispose?.();
      this.notes=EMPTY_NOTES;
      this.projectAnnotations = [];
      this.bookmarks?.clear?.({ silent: true });
      this.lastDeltaRestore=null;
      this.restoredRoutePath=null;
      this.uiResume = { explorerFilter: 'all', explorerSort: 'address', explorerHideLibrary: true, lastFunctionTab: null };
      this._emitUiResumeChanged?.();
      this.store.set({ deltaRestored: null });
      this.patches=this._createPatchSet();
      this.store.set({patches:0});
      this.applySlice(sliceIndex,info);
      this._renderIntegrityBanner(info, sliceIndex >= 0 ? info.slices?.[sliceIndex] : null);
    } finally {
      if (openSeq === this._openSequence && !this._lifecycleController?.signal?.aborted) {
        this.store.set({ fileLoading: false });
        this.dom?.app?.classList?.remove('is-file-loading');
        if (typeof document !== 'undefined') document.body?.classList?.remove('is-file-loading');
        this.setBusy(false);
        this.updateChrome();
      }
    }
    const openEpoch = resolvedOpenEpoch;
    if (openSeq !== this._openSequence || this._lifecycleController?.signal?.aborted || openEpoch !== this.backend.gen) return;
    const projectReady = this.attachNotes(file,info,sliceIndex,openEpoch)
      .then((notes)=>{
        if(!notes || openEpoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return null;
        return this.workspace?.bind();
      })
      .then((project)=>{
        if(!project || this._lifecycleController?.signal?.aborted || openEpoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return null;
        this.activeProject=project;
        return project;
      })
      .catch(()=>null);
    const baseSymbolsReady = this.analysisBaseSymbolsReady || this.symbolsReady || Promise.resolve();
    const ephemeralMode = Boolean(this._isEphemeralMode?.());
    if (!sampleOpen && !restoredOpen && !ephemeralMode) void this.analysisResume.saveLastFile(file, { sliceIndex }).catch(() => {});
    this.analysisResumeReady = Promise.allSettled([projectReady, baseSymbolsReady]).then(async () => {
      if (openEpoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return false;
      let binaryId = this.backend.binaryId;
      if (!binaryId) {
        try {
          binaryId = await this.backend.ensureBinaryId({ priority: 'current' });
        } catch {
          if (openSeq === this._openSequence && openEpoch === this.backend.gen && this.store.get('sliceIndex') === sliceIndex) {
            this._clearV6AutoDeferTimer();
            this._v6AutoDeferTimer = setTimeout(() => {
              this._v6AutoDeferTimer = null;
              if (openSeq === this._openSequence && !this._lifecycleController?.signal?.aborted && openEpoch === this.backend.gen && this.store.get('sliceIndex') === sliceIndex) {
                this._startV6AutoAnalysis(openEpoch, sliceIndex);
              }
            }, 5000);
          }
          return false;
        }
      }
      if (openEpoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return false;
      if (!sampleOpen && !ephemeralMode) void this.analysisResume.updateLastFileMeta({ binaryId, sliceIndex }).catch(() => {});
      let restored = false;
      try { restored = await this.restoreAnalysisSession(binaryId, sliceIndex, openEpoch); } catch (error) { this._reportRestoreError(error); }
      if (!sampleOpen) {
        try { await this.restoreDeltaSession(openEpoch, sliceIndex); } catch (error) { this._reportRestoreError(error); }
      }
      if (openEpoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return false;
      if (!sampleOpen && restored) await this.restoreOverviewReport?.(binaryId, sliceIndex, openEpoch);
      if (openEpoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return false;
      this._startV6AutoAnalysis(openEpoch, sliceIndex);
      if (!restored && !sampleOpen && !ephemeralMode) void this.persistAnalysisSession(['symbols'], { automatic:true });
      if (!sampleOpen) this._announceAnalysisRestore(restored);
      return restored;
    }).catch(() => false);
    const slice=this.currentSlice();
    if (slice && slice.info && slice.info.encrypted) alertDialog(t('err.encryptedTitle'),t('err.encryptedText'), { signal });
    if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('hex:file-opened',{detail:{name:info.name,sample:this.sampleOpen}}));
    }
    // サンプルは「サンプルの中身」シートを重ねずに、_main の疑似Cへ直接開く
    // （product-base の hex:file-opened。一覧は関数画面の「練習ガイド」から）。
    clearTimeout(this._sampleGuideTimer);
    this._sampleGuideTimer = null;
  }

  async attachNotes(file, info, sliceIndex, epoch = this.backend.gen) {
    this.noteAttachController?.abort();
    const controller=new AbortController();
    this.noteAttachController=controller;
    let notes = null;
    try {
      const [binaryId, legacyV2] = await Promise.all([
        this.backend.ensureBinaryId({ signal:controller.signal, priority:'current' }),
        legacyV2NoteKeyFor(file,info,sliceIndex),
      ]);
      if (controller.signal.aborted || epoch !== this.backend.gen || this.store.get('file') !== file || this.store.get('sliceIndex') !== sliceIndex) return null;
      const ephemeralMode = Boolean(this._isEphemeralMode?.());
      const id=noteKeyFromBinaryId(file,info,sliceIndex,binaryId);
      // Discover an existing v3 namespace cheaply; do not re-hash the active slice
      // on every cold open merely to learn whether migration data exists.
      const legacyV3=ephemeralMode ? null : findLegacyV3NoteKey(file,info,sliceIndex);
      notes=new NoteStore(id, ephemeralMode ? [] : [legacyV3,legacyV2,legacyNoteKeyForSlice(file,info,sliceIndex)],{
        memoryOnly: ephemeralMode,
        idb: this.notesIdb,
        // #10290 (notes-idb.test.mjs): a rename immediately after attachment
        // cannot turn an empty primary into a one-row substitute for a backup.
        awaitingDelta: () => !this.sampleOpen && !this._isDeltaReady() && !!this._currentDeltaKey(),
        onSaveError: (err) => this._reportSaveError(err),
        onSaveSuccess: () => this._clearSaveError(),
      });
      if (!ephemeralMode) await notes.hydrateFromIdb?.();
      if (controller.signal.aborted || epoch !== this.backend.gen || this.store.get('file') !== file || this.store.get('sliceIndex') !== sliceIndex) {
        notes.dispose?.();
        return null;
      }
      notes.onChange = (event) => {
        if (event?.kind === 'ordinary-memo-recovery' || event?.kind === 'legacy-memo-recovery') {
          this._syncOrdinaryNoteRecoveryStatus(notes);
          return;
        }
        if (event?.remote || event?.kind === 'remote-sync') {
          if (this.symbols && this.symbols !== EMPTY_INDEX) {
            this._applySymbolRenames(notes.nameEntries(), { replace: true });
            this.viewer?.setSymbols?.(this.symbols);
            this.syncSymbolsStore?.();
          }
          this.viewer?.invalidate?.();
          if (event.detail?.source === 'idb-hydrate') this._resumePendingDelta(notes);
          return;
        }
        this.viewer?.invalidate?.();
        if (this._applyingDelta) return;
        this.scheduleDeltaSave();
        this.workspace?.autosave?.();
      };
      if (this.notes && this.notes !== notes) this.notes.dispose?.();
      this.notes=notes;
      if (notes.ordinaryMemoRecoveryError || notes.legacyMigrationRecoveryError) this._syncOrdinaryNoteRecoveryStatus(notes);
      if (this.symbols && this.symbols !== EMPTY_INDEX) {
        this._applySymbolRenames(notes.nameEntries(), { replace: true });
        this.viewer.setSymbols(this.symbols);
        this.syncSymbolsStore();
        this.updateChrome();
      } else {
        this.viewer?.invalidate?.();
      }
      if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        document.dispatchEvent(new CustomEvent('hex:notes-attached',{detail:{sliceIndex}}));
      }
      return notes;
    } catch (error) {
      if (notes && this.notes !== notes) notes.dispose?.();
      if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || controller.signal.aborted) return null;
      return null;
    } finally {
      if (this.noteAttachController === controller) this.noteAttachController=null;
    }
  }

  /** 練習用のサンプルをその場で組み立てて開く。 */
  async openSample() {
    // #2622: the practice binary is optional. A later file open must win
    // even if the first dynamic import is still fetching its module.
    this._fileErrorController?.abort();
    this._fileErrorController = new AbortController();
    let { signal } = this._fileErrorController;
    const sequence = this._openSequence;
    const stale = () => signal.aborted || sequence !== this._openSequence || this._lifecycleController?.signal?.aborted;
    let opened = false;
    try {
      const { makeSampleFile } = await import('./sample.js');
      if (stale()) return;
      const file = makeSampleFile();
      opened = true;
      const pending = this.openFile(file, { sample: true });
      signal = this._fileErrorController.signal;
      await pending;
    } catch (err) {
      if (signal.aborted || (!opened && stale())) return;
      alertDialog(t('err.openTitle'), openFailureText(err && err.message), { signal });
    }
  }

  applySlice(sliceIndex, infoArg) {
    const epoch = this.backend.gen;
    const info = infoArg || this.store.get('fileInfo');
    const slice = sliceIndex >= 0 ? info.slices[sliceIndex] : null;
    const regions = slice ? slice.regions : [];
    const fallbackArch = slice?.info?.architecture || (slice?.info?.isArm64 ? 'arm64' : String(slice?.info?.cpu || 'unknown').toLowerCase());
    const fallbackCanDisasm = !!(slice?.info?.isArm64 || /^(arm64|arm64e|arm64_32|x86_64|x86_64h|amd64|x64|riscv64)$/i.test(fallbackArch));
    const capability = slice?.capability || info?.capability || { architecture:fallbackArch, canDisassemble:fallbackCanDisasm, analysisLevel:slice?.info?.isArm64?'full':fallbackCanDisasm?'partial':'data-only', limitations:[], instructionAlignment:slice?.info?.isArm64?4:(/^riscv64$/i.test(fallbackArch)?2:1) };
    const arch = capability.architecture || slice?.info?.architecture || slice?.info?.cpu || null;
    const canDisassemble = capability.canDisassemble === true || capability.viewerCanDisassemble === true;
    this.store.set({ sliceIndex, regions, architecture: arch, canDisassemble, capability, analysisLevel:capability.analysisLevel||'data-only', limitations:capability.limitations||[], instructionAlignment:Math.max(1,Number(capability.instructionAlignment||capability.fixedInstructionSize||1)) });
    this.viewer?.setRelocations?.(slice?.info?.relocations || [], { isRelocatableObject: slice?.info?.filetype === 1 });
    this._renderIntegrityBanner(info, slice);

    const mode = canDisassemble ? this.preferredMode : 'hex';
    this.store.set({ displayMode: mode });
    this.viewer.setMode(mode);
    this.updateModeUI();

    const region = this.pickDefaultRegion(regions, info);
    this.selectRegion(region, { silent: true });
    this.navigation.reset(region ? this.navigationEntry(region.vmAddr, pick('解析の開始', 'Analysis start')) : null);

    if (canDisassemble) {
      if (mode === 'asm') this._probeDisassembler();
    } else if (slice && slice.info) {
      toast(t('err.notArm64', { arch: arch || pick('このファイル', 'This binary') }));
    }

    // REG-RESULT-GENERATION (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
    // symbolsReady also settles on rejection. EMPTY_INDEX then contains
    // placeholder zeros, not a successful read of an empty symbol table.
    this.symbolTableLoaded = false;
    if (sliceIndex >= 0) {
      this.symbolsReadyEpoch = epoch;
      const baseSymbolsReady = this.backend.analyze(sliceIndex).then((result) => {
        if (epoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return false;
        // Backend symbol results are slice-global starts, but containment needs
        // the active slice's executable region boundaries. Bind them at the
        // replacement point so every consumer (ProgramIndex, panels, Script)
        // shares the same trust boundary.
        // REG-RESULT-SYMTAB (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
        // The legacy aggregate cap includes LC_FUNCTION_STARTS. Persist only
        // the symbol cap on the index when reported, retaining functionDiscovery.
        const res = typeof result?.symbolsCapped === 'boolean'
          ? { ...result, capped:result.symbolsCapped } : result;
        this.symbols = new SymbolIndex({ ...res, regions });
        const incomplete = part => typeof part === 'string' ? part !== 'complete'
          : part?.capped === true || part?.truncated === true || part?.partial === true
            || part?.complete === false || part?.symbolsComplete === false;
        this.symbolTableLoaded = this.symbols.symbolTransportValid
          && (Array.isArray(res?.addrs) || ArrayBuffer.isView(res?.addrs))
          && !incomplete(res) && !incomplete(res.completeness)
          && (res.symbolTruth == null || (res.symbolTruth.complete === true && !incomplete(res.symbolTruth)));
        // 前回このファイルに付けた名前を戻す（元の名前より優先される）
        this._applySymbolRenames(this.notes.nameEntries(), { replace: true });
        this.viewer.setSymbols(this.symbols);
        this.syncSymbolsStore(true);
        this.updateChrome();
        return true;
      });
      this.analysisBaseSymbolsReady = baseSymbolsReady.catch(() => {
        if (epoch === this.backend.gen && this.store.get('sliceIndex') === sliceIndex) {
          this.syncSymbolsStore(true);
        }
        return false;
      });
      this.symbolsReady = this.analysisBaseSymbolsReady.then((ready) => {
        if (!ready || epoch !== this.backend.gen || this.store.get('sliceIndex') !== sliceIndex) return null;
        // ObjC and whole-binary recognition are intentionally demand-driven.
        // Swift metadata may warm in the background, but recognition only starts
        // from an explicit consumer (Overview/Explorer/etc.).
        return Promise.allSettled([
          this.ensureSwift({ priority: 'background' }),
        ]);
      }).catch(() => { /* シンボルがなくても読める */ });
    } else {
      this.syncSymbolsStore(true);
    }
  }

  /**
   * Objective-C のクラス表を読む。このツールでいちばん効く一手。
   *
   * 配布用のアプリは自作の関数名が削ってあるが、Objective-C のクラスだけは
   *
   *   - クラス名とメソッド名（実装アドレスつき）
   *   - **メンバ変数の名前・型・位置**
   *
   * がバイナリに必ず残っている。前者で sub_100123456 が
   * -[LoginViewController loginButtonTapped:] に戻り、後者で
   * [x0, #0x20] が self.hp に戻る。「どれがどの処理か」に答えられるのはここ。
   *
   * 裏で走らせて、できたところで画面を差し替える。失敗しても表示は続く。
   */
  // Shared and legacy program producers use the same bounded Apple metadata path.
  async recoverRangeAppleMetadata({ autoWasm = false, signal = null, budget = null, priority = 'user-visible' } = {}) {
    const epoch = this.backend.gen;
    const backend = this.backend;
    const capturedFile = this.store.get('file');
    const slice = this.store.get('sliceIndex');
    const capturedSymbols = this.symbols;
    const capturedPatches = this.patches;
    const patchVersion = capturedPatches?.version;
    const isCurrent = () => !signal?.aborted && this.backend === backend && backend.gen === epoch
      && this.store.get('file') === capturedFile && this.store.get('sliceIndex') === slice && this.symbols === capturedSymbols
      && this.patches === capturedPatches && this.patches?.version === patchVersion;
    if (!isCurrent()) return;
    const allRegions = this.store.get('regions') || [];
    const hasObjc = allRegions.some((r) => r.section === '__objc_classlist' || r.section === '__objc_catlist');
    // REG-OBJC-ONCE (tests/question-reuse.test.mjs): each question on a program with
    // incomplete function starts read all Objective-C lists again (271 passes, 1.4 s)
    // to add names that these symbols already had. Only a complete read counts.
    const objcKey = [backend, epoch, capturedFile, slice, allRegions, capturedPatches, patchVersion, autoWasm];
    const objcRead = objcReads.get(capturedSymbols);
    if (hasObjc && !objcKey.every((x, i) => x === objcRead?.[i]) && capturedSymbols?.funcs?.length > 0 && !this.patches?.size) {
      try {
        // #8712: keep the range reader out of the startup module graph.
        const { RangeReader } = await import('./bytesource/range-reader.js');
        const file = capturedFile;
        if (file && Number(file.size ?? file.byteLength) > 0 && (file instanceof RangeReader || ArrayBuffer.isView(file) || file instanceof ArrayBuffer || typeof file.slice === 'function' || typeof file.read === 'function')) {
          const { resolveStrippedObjcMethodsFromReader } = await import('./analysis/apple/objc-method-resolver.js');
          if (!isCurrent()) return;
          const reader = RangeReader.fromAny(file);
          try {
            const sl = this.currentSlice?.() || null;
            const textRegion = allRegions.find((r) => r.section === '__text' && r.size > 0n) || allRegions.find((r) => r.exec && r.size > 0n) || null;
            const imageBase = sl?.info?.textVM != null ? BigInt(sl.info.textVM) : (textRegion ? (BigInt(textRegion.vmAddr) & ~0xfffn) : 0x100000000n);
            const sections = allRegions.map((r) => ({
              name: r.section || r.name || '',
              segname: r.segment || '',
              addr: BigInt(r.vmAddr ?? 0n),
              size: BigInt(r.size ?? 0n),
              offset: r.fileOffset,
              fileSize: r.fileSize ?? r.size,
              exec: !!r.exec,
              zerofill: !!r.zerofill,
            }));
            const execRegs = allRegions.filter((r) => r.exec && r.size > 0n);
            const textLo = execRegs.length ? execRegs.reduce((m, r) => (BigInt(r.vmAddr) < m ? BigInt(r.vmAddr) : m), BigInt(execRegs[0].vmAddr)) : 0n;
            const textHi = execRegs.length ? execRegs.reduce((m, r) => { const e = BigInt(r.vmAddr) + BigInt(r.size); return e > m ? e : m; }, 0n) : 0n;
            const pointerFormat = sl?.info?.pointerFormat ?? sl?.pointerFormat ?? null;
            const objc = await resolveStrippedObjcMethodsFromReader({ autoWasm, reader, sections, imageBase, textLo, textHi, pointerFormat, stripPac: true, signal, budget });
            // REG-AUTO-FOREGROUND: publishing new names changes recognitionInputs
            // even if the file epoch did not change. Recheck ownership after waiting.
            if (priority === 'background') await waitForInteractive(this, signal);
            if (!isCurrent() || this.patches?.size) return;
            const objcNames = [];
            if (objc?.methodsByIMP?.size) {
              for (const [imp, info] of objc.methodsByIMP) {
                if (!info?.className || !info?.selector) continue;
                const prefix = info.classMethod ? '+' : '-';
                objcNames.push({ addr: imp, name: info.categoryName ? `${prefix}[${info.className}(${info.categoryName}) ${info.selector}]` : `${prefix}[${info.className} ${info.selector}]` });
              }
            }
            if (objcNames.length) {
              capturedSymbols.addNames(objcNames, { source: 'objc-metadata', confidence: 1, confirmed: true });
              capturedSymbols.addFunctions(objcNames.map((x) => x.addr), { source: 'objc-metadata', confidence: 1, confirmed: true });
            }
            if (objc?.completeness === 'complete') objcReads.set(capturedSymbols, objcKey);
          } finally {
            if (!(file instanceof RangeReader)) reader.clear();
          }
        }
      } catch (err) {
        if (signal?.aborted || !isCurrent()) throw appProducerAbortError(signal, 'stale Objective-C metadata');
        if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
        recordFallback('objc_method_recovery:error');
      }
    }
    if (!isCurrent()) return;
    if (allRegions.some(r => /^__swift5_/.test(r.section || '')) && capturedSymbols?.funcs?.length > 0 && !this.swiftModel) {
      try {
        await this.ensureSwift({ signal, budget, priority });
      } catch (error) {
        if (signal?.aborted || !isCurrent()) throw error;
        recordFallback('swift_metadata_recovery:error');
      }
    }
  }

  async ensureObjcIndex(options = {}) {
    return this.ensureObjc(this.store?.get?.('sliceIndex'), options);
  }

  /** @param {{priority?: string, signal?: AbortSignal|null, budget?: unknown}} [options] */
  async ensureObjc(sliceIndex, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    if (opts.signal?.aborted) throw appProducerAbortError(opts.signal);
    const backend = this.backend;
    const epoch = backend.gen;
    const file = this.store.get('file');
    const slice = sliceIndex != null ? sliceIndex : this.store.get('sliceIndex');
    const patches = this.patches;
    const patchVersion = patches?.version;
    const sourceMatches = () => this.backend === backend && backend.gen === epoch
      && this.store.get('file') === file && this.store.get('sliceIndex') === slice
      && this.patches === patches && this.patches?.version === patchVersion;
    if (!sourceMatches()) throw appProducerAbortError(null, 'stale Objective-C source');
    const stamp = this.objcModelSource;
    if (this.objcModel && this.objcRuntime && (stamp?.model !== this.objcModel || stamp.sourceMatches())) return this.fields;
    if (this.objcBusy && this.objcBusyEpoch === epoch && this.objcBusyState?.sourceMatches?.() && !this.objcBusyState.controller.signal.aborted) return waitForAppProducer(this.objcBusyState, opts.signal ?? null);
    this.objcBusyState?.controller.abort('objc-source-superseded');
    const regions = this.store.get('regions') || [];
    const list = regions.find((r) => r.section === '__objc_classlist' && r.size > 0n) || null;
    const protocolList = regions.find((r) => r.section === '__objc_protolist' && r.size > 0n) || null;
    const categoryList = regions.find((r) => r.section === '__objc_catlist' && r.size > 0n) || null;
    if (!list && !protocolList && !categoryList) {
      this.fields = EMPTY_FIELDS;
      this.objcModel = null;
      this.objcModelSource = null;
      this.objcRuntime = null;
      return this.fields;
    }
    this.objcBusyEpoch = epoch;
    const producerController = new AbortController();
    const producerState = { controller:producerController, waiters:0, settled:false, promise:null, sourceMatches };
    const isCurrent = () => !producerController.signal.aborted && sourceMatches();
    const producerOptions = { ...opts, signal: producerController.signal, requireFunctionStartProof: true, strictSelectorArity: true };
    producerState.promise = (async () => {
      const activeRequests = new Set();
      const onProducerAbort = () => {
        for (const req of activeRequests) {
          try { req?.cancel?.(); } catch { recordFallback('app:catch_L4068'); /* ignore */ }
        }
        activeRequests.clear();
      };
      producerController.signal.addEventListener('abort', onProducerAbort, { once: true });
      const read = async (addr, len) => {
        if (!isCurrent()) throw appProducerAbortError(producerController.signal, 'Objective-C metadata read aborted');
        const request = backend.readAt(addr, len, false, {
          priority: producerOptions.priority === 'background' ? 'background' : 'current',
          readAhead: true,
        });
        activeRequests.add(request);
        try {
          const r = await request;
          if (!isCurrent()) throw appProducerAbortError(producerController.signal, 'Objective-C metadata read aborted');
          return r && r.found ? r.bytes : null;
        } catch (error) {
          if (!isCurrent() || error?.name === 'AbortError') throw error;
          return null;
        } finally {
          activeRequests.delete(request);
        }
      };
      try {
        const info = this.store.get('fileInfo');
        const sl = info && info.slices ? info.slices[slice] : null;
        const imageBase = sl && sl.info ? sl.info.textVM : null;
        const executableRanges=regions.filter((r)=>r?.exec===true&&r.size>0n).map((r)=>({vmAddr:r.vmAddr,size:r.size}));
        const architecture=sl?.name||sl?.info?.arch||sl?.info?.architecture||null;
        const pointerFormat = sl?.info?.pointerFormat ?? sl?.pointerFormat ?? null;
        // REG-OBJC-IMPORTED-CATEGORY (tests/objc-imported-category-names.test.mjs):
        // bainary-test 0x1018c0eac is -[NSString(NJPurchaseAddition) JSONData].
        // Its class pointer is a bind, so only the loader can name the class.
        // The worker answers for the exact stored word, or not at all.
        // REG-OBJC-IMPORT-PASS: release even on cancellation or a failed build.
        const imports = backend.beginPointerImportPass?.(slice, producerController.signal);
        const bindingAt = async (address, raw) => {
          const name = imports ? await imports.lookup(raw, address)
            : await backend.resolvePointerImport?.(raw, { address, sliceIndex:slice });
          return name ? { name, complete:true } : null;
        };
        let model;
        try {
          model = await buildObjcRuntimeModel(read, list, { protocolList, categoryList, executableRanges, architecture }, null, imageBase, pointerFormat, { bindingAt, ...producerOptions, executableRanges });
        } finally {
          imports?.release();
        }
        if (this.analysisBaseSymbolsReady) { try { await this.analysisBaseSymbolsReady; } catch { recordFallback('app:catch_L4099'); /* best effort */ } }
        // REG-AUTO-FOREGROUND: publishing new names changes recognitionInputs
        // even if the file epoch did not change. Recheck ownership after waiting.
        if (opts.priority === 'background') await waitForInteractive(this, producerController.signal);
        if (!isCurrent()) throw appProducerAbortError(producerController.signal, 'stale Objective-C metadata');
        model.runtimeIndex = model.runtimeIndex || buildObjcRuntimeIndex(model);
        this.objcModel = model;
        this.objcModelSource = { model, sourceMatches };
        this.objcRuntime = model.runtimeIndex || null;
        this.fields = new FieldIndex(model);
        if (model.names.length) {
          if (!this.symbols || this.symbols === EMPTY_INDEX) {
            this.symbols = new SymbolIndex({ regions: this.store.get('regions') || [] });
          }
          const uniqueNames = filterSharedImpNames(model.names);
          const added = this.symbols.addNames(uniqueNames, { source: 'objc-runtime', confidence: 1, confirmed: true });
          this.symbols.addFunctions(model.names.map((n) => n.addr), { source: 'objc-runtime', confidence: 1, confirmed: true });
          this.viewer.setSymbols(this.symbols);
          this.syncSymbolsStore();
          this.updateChrome();
          void this.persistAnalysisSession(['symbols'], { automatic:true });
          if (added) {
            toast(pick(
              `関数名が ${added.toLocaleString()} 件見つかりました。`,
              `Found ${added.toLocaleString()} function names.`));
          }
        }
      } catch (error) {
        if (!isCurrent() || error?.name === 'AbortError') throw error;
        /* fail-soft on partial Apple metadata */
      }
      finally {
        producerController.signal.removeEventListener('abort', onProducerAbort);
        activeRequests.clear();
        if (this.objcBusyState === producerState) { this.objcBusy=null; this.objcBusyEpoch=-1; this.objcBusyState=null; }
      }
      if (!isCurrent()) throw appProducerAbortError(producerController.signal, 'stale Objective-C metadata');
      return this.fields;
    })();
    producerState.promise = producerState.promise.finally(() => { producerState.settled = true; });
    this.objcBusyState = producerState;
    this.objcBusy = producerState.promise;
    return waitForAppProducer(producerState, opts.signal ?? null);
  }

  /** @param {any} [options] */
  async ensureSwift(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    if (opts.signal?.aborted) throw appProducerAbortError(opts.signal);
    const capturedBackend = this.backend;
    const epoch = capturedBackend.gen;
    const slice = this.store.get('sliceIndex');
    const capturedFile = this.store.get('file');
    const patches = this.patches;
    const patchVersion = patches?.version;
    const sourceMatches = () => this.backend === capturedBackend && capturedBackend.gen === epoch
      && this.store.get('sliceIndex') === slice && this.store.get('file') === capturedFile
      && this.patches === patches && this.patches?.version === patchVersion;
    if (this.analysisResumeReady) { try { await this.analysisResumeReady; } catch { recordFallback('app:catch_L4156'); /* best effort */ } }
    if (opts.signal?.aborted || !sourceMatches()) throw appProducerAbortError(opts.signal, 'stale Swift source');
    const stamp = this.swiftModelSource;
    if (this.swiftModel && this.swiftRuntime && (stamp?.model !== this.swiftModel || stamp.sourceMatches())) return this.swiftModel;
    if (this.swiftBusy && this.swiftBusyEpoch === epoch && this.swiftBusyState?.sourceMatches?.() && !this.swiftBusyState.controller.signal.aborted) return waitForAppProducer(this.swiftBusyState, opts.signal ?? null);
    const regions = this.store.get('regions') || [];
    if (!regions.some((r) => /^__swift5_/.test(r.section || ''))) return null;
    this.swiftBusyAbort?.abort('swift-slice-superseded');
    const controller = new AbortController();
    const producerState = { controller, waiters:0, settled:false, promise:null, sourceMatches };
    this.swiftBusyAbort = controller;
    this.swiftBusyEpoch = epoch;
    const transport = capturedBackend.transportEpoch;
    const isCurrent = () => !controller.signal.aborted && capturedBackend.transportEpoch === transport && sourceMatches();
    producerState.sourceMatches = isCurrent;
    producerState.promise = (async () => {
      let localReader = null;
      let ownsLocalReader = false;
      try {
        if (!this.patches?.size) {
          // #8712: keep the range reader out of the startup module graph.
          const { RangeReader } = await import('./bytesource/range-reader.js');
          if (opts.reader instanceof RangeReader) {
            localReader = opts.reader;
          } else if (opts.bytes instanceof Uint8Array && opts.bytes.byteLength > 0) {
            localReader = RangeReader.fromBytes(opts.bytes);
            ownsLocalReader = true;
          } else {
            const file = capturedFile;
            if (file && Number(file.size ?? file.byteLength) > 0 && (file instanceof RangeReader || ArrayBuffer.isView(file) || file instanceof ArrayBuffer || typeof file.slice === 'function' || typeof file.read === 'function')) {
              localReader = RangeReader.fromAny(file);
              ownsLocalReader = !(file instanceof RangeReader);
            }
          }
        }
        const localRegions = [];
        if (localReader) {
          for (let i = 0; i < regions.length; i++) {
            const r = regions[i];
            if (!r || r.id === 'raw' || r.zerofill || r.fileOffset == null || r.vmAddr == null) continue;
            try {
              const virtualSize = BigInt(r.size ?? 0);
              const fileSize = BigInt(r.fileSize ?? virtualSize);
              const size = fileSize < virtualSize ? fileSize : virtualSize;
              if (size <= 0n) continue;
              const vmAddr = BigInt(r.vmAddr);
              localRegions.push({ vmAddr, vmEnd: vmAddr + size, fileOffset: BigInt(r.fileOffset) });
            } catch { recordFallback('app:catch_L4201'); /* skip malformed region */ }
          }
        }
        /** @param {any} addr @param {any} len */
        const read = async (addr, len) => {
          if (!isCurrent()) throw appProducerAbortError(controller.signal, 'Swift metadata read aborted');
          if (localReader && localRegions.length > 0 && !this.patches?.size && addr != null && typeof addr !== 'boolean' && !(typeof addr === 'string' && !addr.trim())) {
            try {
              const at = BigInt(addr);
              const want = Number(len ?? 256);
              if (Number.isSafeInteger(want) && want > 0 && want <= (1 << 20)) {
                const wantBig = BigInt(want);
                for (let i = 0; i < localRegions.length; i++) {
                  const r = localRegions[i];
                  if (at >= r.vmAddr && at < r.vmEnd) {
                    if (at + wantBig <= r.vmEnd) {
                      const off = Number(r.fileOffset + (at - r.vmAddr));
                      if (Number.isSafeInteger(off) && off >= 0 && off + want <= localReader.size) {
                        const bytes = await localReader.read(off, want, { signal: controller.signal, budget: opts.budget });
                        if (!isCurrent()) throw appProducerAbortError(controller.signal, 'stale Swift metadata read');
                        return bytes;
                      }
                    }
                    break;
                  }
                }
              }
            } catch (error) {
              if (!isCurrent() || error?.name === 'AbortError' || error?.reason === 'aborted' || error?.reason === 'budget-exhausted') throw error;
              /* fall back to backend.readAt */
            }
          }
          const request = capturedBackend.readAt(addr, len, false, { priority:opts.priority === 'background' ? 'background' : 'current' });
          const release = onSignalAbort(controller.signal, () => /** @type {any} */ (request).cancel?.());
          try {
            const r = await request;
            if (!isCurrent()) throw appProducerAbortError(controller.signal, 'Swift metadata read aborted');
            return r && r.found ? r.bytes : null;
          } catch (error) {
            if (!isCurrent() || error?.name === 'AbortError' || error?.reason === 'aborted' || error?.reason === 'budget-exhausted') throw error;
            return null;
          } finally {
            release();
          }
        };
        const { createPointerWindowResolver } = await import('./apple/pointer-window.js');
        // REG-SWIFT-POINTER-PASS: one scope for this producer, including
        // single-word retries. A new model always gets a fresh scope.
        const pass = capturedBackend.beginSwiftPointerPass?.(slice, controller.signal);
        const pointers = createPointerWindowResolver({
          read,
          ...(pass ?? {
            resolveMany:request => this.backend.resolvePointers(request, slice),
            resolveOne:(raw, context) => this.backend.resolvePointer(raw, { ...context, sliceIndex:slice }),
            importOne:async (raw, context) => this.backend.resolvePointerImport?.(raw, { ...context, sliceIndex:slice }) ?? null,
          }),
          boundsOf:(address) => {
            const region = localRegions.find((r) => address >= r.vmAddr && address < r.vmEnd);
            return region ? { start:region.vmAddr, end:region.vmEnd } : null;
          },
          pointerBytes:/^arm64_32$/i.test(this.store.get('architecture') || '') ? 4 : 8,
        });
        const model=await buildSwiftMetadataModel(read,regions,{
          budget:20000,
          signal:controller.signal,
          // Stale pointer results are discarded by the isCurrent() check after the build.
          resolvePointer:pointers.resolve,
          resolveImport:pointers.importName,
          // ARM64_32 is a 64-bit Mach-O class with 4-byte native pointers: the
          // architecture is the canonical ABI authority for Swift pointer reads (#8309).
          architecture:this.store.get('architecture'),
          execRanges:this.executableRegions(),
        }).finally(() => pass?.release());
        if (this.analysisBaseSymbolsReady) { try { await this.analysisBaseSymbolsReady; } catch { recordFallback('app:catch_L4257'); /* best effort */ } }
        if (!isCurrent()) throw appProducerAbortError(controller.signal, 'stale Swift metadata');
        const exec = this.executableRegions();
        let names = [];
        try {
          const { extractSwiftSymbolNames } = await import('./analysis/apple/swift-method-resolver.js');
          names = await extractSwiftSymbolNames(model, {
            execRanges: exec,
            regions: this.store.get('regions') || [],
            knownSymbols: this.symbols,
            architecture: this.store.get('architecture'),
            read,
          });
        } catch (error) {
          if (!isCurrent() || error?.name === 'AbortError' || error?.reason === 'aborted' || error?.reason === 'budget-exhausted') throw error;
          names = [];
        }
        // REG-AUTO-FOREGROUND: publishing new names changes recognitionInputs
        // even if the file epoch did not change. Recheck ownership after waiting.
        if (opts.priority === 'background') await waitForInteractive(this, controller.signal);
        if (!isCurrent()) throw appProducerAbortError(controller.signal, 'stale Swift metadata');
        if (!model) return null;
        const runtime = buildSwiftRuntimeIndex(model);
        this.swiftModel = model; this.swiftRuntime = runtime;
        this.swiftModelSource = { model, sourceMatches };
        if (names.length) {
          if (!this.symbols || this.symbols === EMPTY_INDEX) {
            this.symbols = new SymbolIndex({ regions: this.store.get('regions') || [] });
          }
          this.symbols.addNames(names, { source: 'swift-metadata', confidence: 0.9, confirmed: true });
          this.symbols.addFunctions(names.map((x) => x.addr));
          this.viewer.setSymbols(this.symbols);
          this.syncSymbolsStore();
          void this.persistAnalysisSession(['symbols'], { automatic:true });
        }
        return model;
      } catch (error) {
        if (!isCurrent() || error?.name === 'AbortError' || error?.reason === 'aborted' || error?.reason === 'budget-exhausted') throw error;
        return null;
      }
      finally {
        if (ownsLocalReader && localReader) localReader.clear();
        if (this.swiftBusyState === producerState) { this.swiftBusy = null; this.swiftBusyEpoch = -1; this.swiftBusyState = null; }
        if (this.swiftBusyAbort === controller) { this.swiftBusyAbort = null; }
      }
    })();
    producerState.promise = producerState.promise.finally(() => { producerState.settled = true; });
    this.swiftBusyState = producerState;
    this.swiftBusy = producerState.promise;
    return waitForAppProducer(producerState, opts.signal ?? null);
  }

  resolveSwiftCall(call) { return this.swiftRuntime ? resolveSwiftDispatch(this.swiftRuntime, call || {}) : {resolved:null,candidates:[],confidence:0,reason:'swift-runtime-unavailable'}; }

  executableRegions() { return (this.store.get('regions') || []).filter((r)=>r?.exec===true && r.size>0n); }
  executableRegionFor(addr) { const a=BigInt(addr); return this.executableRegions().find((r)=>a>=r.vmAddr && a<r.vmAddr+r.size) || null; }
  validatedFunctionRange(addr) {
    const fn=this.symbols?.functionAt?.(BigInt(addr)); if(!fn) return {ok:false,reason:'function-symbol-missing'};
    const region=this.executableRegionFor(fn.start); if(!region) return {ok:false,reason:'function-start-not-executable',function:fn};
    if(fn.end==null){
      /* end の証明はしない。局所的な境界（証明済み end か同一領域内の次開始）
         で締めた解析窓として返し、complete:false で未証明を正直に伝える。 */
      const loaderWindow=this.symbols?.functionAnalysisWindow?.(fn.start)??null;
      const windowEnd=loaderWindow?.end??this.symbols?.functionWindowBound?.(fn.start)??this.symbols?.largeFunctionWindowBound?.(fn.start)??null;
      const regionEnd=region.vmAddr+region.size;
      if(windowEnd==null||windowEnd<=fn.start||windowEnd>regionEnd)return {ok:false,reason:'function-end-unproven',function:fn,region};
      if(loaderWindow){
        return {ok:true,start:fn.start,end:windowEnd,region,function:fn,complete:false,reason:'function-end-unproven',provenance:'elf-loader-contract+section-analysis-window',analysisWindow:loaderWindow};
      }
      return {ok:true,start:fn.start,end:windowEnd,region,function:fn,complete:false,reason:'function-end-unproven',provenance:'executable-region+analysis-window'};
    }
    const regionEnd=region.vmAddr+region.size;
    let end=BigInt(fn.end);
    let complete=true,reason=null;
    if(end<=fn.start){return {ok:false,reason:'invalid-function-range',function:fn,region};}
    if(end>regionEnd){end=regionEnd;complete=false;reason='symbol-range-crosses-executable-region';}
    return {ok:true,start:fn.start,end,region,function:fn,complete,reason,provenance:'executable-region+proven-function-extent'};
  }

  async ensureRecognition(options={}) {
    return ensureRecognitionState(this, options);
  }

  /** その関数がどのクラスのメソッドか。分からなければ null。 */
  ownerOf(addr) {
    return this.fields ? this.fields.ownerOf(addr) : null;
  }

  pickDefaultRegion(regions, info) {
    const text = regions.find((r) => (r.section === '__text' || r.section === '.text' || r.name === '.text') && r.size > 0n && !isStubRegion(r));
    if (text) return text;
    // REG-CODE-REGION-STUBS: open the file at code, not at a larger stub table.
    const every = regions.filter((r) => r.exec && r.size > 0n);
    const code = every.filter((r) => !isStubRegion(r));
    const execs = code.length ? code : every;
    if (execs.length) {
      let largest = execs[0];
      for (let i = 1; i < execs.length; i++) if (BigInt(execs[i].size) > BigInt(largest.size)) largest = execs[i];
      return largest;
    }
    const any = regions.find((r) => r.size > 0n);
    return any || info.raw;
  }

  _isEphemeralMode() {
    try {
      if (typeof globalThis !== 'undefined' && globalThis.__HEX_EPHEMERAL_MODE__ === true) return true;
      if (typeof location !== 'undefined' && typeof location.search === 'string') {
        const sp = new URLSearchParams(location.search);
        if (sp.get('ephemeral') === '1' || sp.get('noLocalSave') === '1') return true;
      }
      if (typeof localStorage !== 'undefined' && localStorage.getItem('hex:no-local-save') === '1') return true;
    } catch { recordFallback('app:catch_L4363'); /* ignore storage/URL errors */ }
    return false;
  }

  currentSlice() {
    const info = this.store.get('fileInfo');
    const i = this.store.get('sliceIndex');
    if (!info || i < 0 || !info.slices[i]) return null;
    return info.slices[i];
  }

  async selectSlice(index) {
    const info=this.store.get('fileInfo');
    if (!info || !info.slices[index] || info.slices[index].error) return;
    void this.flushDeltaSave();
    void this.persistAnalysisSession();
    this.workspace?.autosave({ immediate: true });
    this.workspace?.invalidate();
    this.activeProject=null;
    this.noteAttachController?.abort();
    this.backend.advanceEpoch();
    // REG-RESULT-GENERATION: reselecting the active architecture can
    // leave all slice and readiness keys unchanged. Notify mounted views.
    this.store.set({ backendGeneration:this.backend.gen });
    this.analysisResumeReady = Promise.resolve(false);
    this.forgetSemantics(true);
    this._resetDeltaReadiness();
    this.symbols=EMPTY_INDEX;
    this.viewer.setSymbols(EMPTY_INDEX);
    this.store.set({ symbolsGen: 0, symbolsReady: false });
    this.clearUndoHistory();
    this.notes?.dispose?.();
    this.notes=EMPTY_NOTES;
    this.projectAnnotations = [];
    this.bookmarks?.clear?.({ silent: true });
    this.lastDeltaRestore=null;
    this.restoredRoutePath=null;
    this.uiResume = { explorerFilter: 'all', explorerSort: 'address', explorerHideLibrary: true, lastFunctionTab: null };
      this._emitUiResumeChanged?.();
    this.store.set({ deltaRestored: null });
    this.patches = new PatchSet();
    this._createPatchSet(this.patches);
    this.store.set({patches:0});
    const file=this.store.get('file');
    const epoch=this.backend.gen;
    this.applySlice(index,info);
    // #10273 (audit-9993-app-state): the warning is keyed by slice.
    // Check the newly selected binding, not the one being left behind.
    this._clearSaveError();
    const projectReady = this.attachNotes(file,info,index,epoch)
      .then((notes)=>{
        if(!notes || epoch !== this.backend.gen || this.store.get('sliceIndex') !== index) return null;
        return this.workspace?.bind();
      })
      .then((project)=>{
        if(!project || this._lifecycleController?.signal?.aborted || epoch !== this.backend.gen || this.store.get('sliceIndex') !== index) return null;
        this.activeProject=project;
        return project;
      })
      .catch(()=>null);
    const baseSymbolsReady = this.analysisBaseSymbolsReady || this.symbolsReady || Promise.resolve();
    this.analysisResumeReady = Promise.allSettled([projectReady, baseSymbolsReady]).then(async () => {
      if (epoch !== this.backend.gen || this.store.get('sliceIndex') !== index) return false;
      let binaryId = this.backend.binaryId;
      if (!binaryId) {
        try {
          binaryId = await this.backend.ensureBinaryId();
        } catch {
          if (epoch === this.backend.gen && this.store.get('sliceIndex') === index) {
            this._startV6AutoAnalysis(epoch, index);
          }
          return false;
        }
      }
      if (epoch !== this.backend.gen || this.store.get('sliceIndex') !== index) return false;
      let restored = false;
      try { restored = await this.restoreAnalysisSession(binaryId, index, epoch); } catch { recordFallback('app:catch_L4433'); /* non-fatal */ }
      if (!this.sampleOpen && !this._isEphemeralMode?.()) void this.analysisResume.updateLastFileMeta?.({ sliceIndex:index }).catch(() => {});
      if (!this.sampleOpen) {
        try { await this.restoreDeltaSession(epoch, index); } catch { recordFallback('app:catch_L4435'); /* non-fatal */ }
      }
      if (epoch !== this.backend.gen || this.store.get('sliceIndex') !== index) return false;
      if (!this.sampleOpen && restored) await this.restoreOverviewReport?.(binaryId, index, epoch);
      if (epoch !== this.backend.gen || this.store.get('sliceIndex') !== index) return false;
      this._startV6AutoAnalysis(epoch, index);
      if (!restored) void this.persistAnalysisSession(['symbols'], { automatic:true });
      return restored;
    }).catch(() => false);
  }

  async exportProjectFile(){
    const info=this.store.get('fileInfo');
    if(!info)throw new Error('open-file-first');
    const ws=this.workspace, slice=this.store.get('sliceIndex'), epoch=this.backend.gen;
    if(!ws.isBoundForReset()){
      const pending=ws.bind(), sequence=ws.bindSequence;
      const project=await pending;
      // REG-EXPORT-BIND: an A->B switch must not export B's notes or clear B's activeProject.
      if(!project || ws.bindSequence!==sequence || this.store.get('fileInfo')!==info ||
         this.store.get('sliceIndex')!==slice || this.backend.gen!==epoch){
        throw Object.assign(new Error('workspace-binding-changed'),{code:'HEX_WORKSPACE_STALE'});
      }
      this.activeProject=project;
    }
    // REG-EXPORT-FIRST-EDIT (tests/workspace-resilience.test.mjs): the
    // first pending note write temporarily prevents both mirror restore
    // and export. Wait for its receipt, then recheck the actual snapshot.
    const notes=this.notes;
    if(notes?.canCaptureNotesMirror && !notes.hasAuthoritativeNoteSnapshot &&
       notes.canRestoreNotesFromMirror===false && notes.confirmPrimarySave){
      const {guard}=ws.historyBinding();
      const confirmed=await notes.confirmPrimarySave();
      guard();
      if(this.workspace!==ws || this.notes!==notes || this.store.get('sliceIndex')!==slice){
        throw Object.assign(new Error('workspace-binding-changed'),{code:'HEX_WORKSPACE_STALE'});
      }
      // A newer edit may have superseded this receipt even though the
      // first write already made the primary authoritative.
      if(!confirmed){
        throw Object.assign(new Error('Project backup could not confirm the first edit.'),{code:'HEX_PROJECT_BACKUP_INCOMPLETE'});
      }
    }
    return ws.exportProject();
  }

  async importProjectFile(file, options = {}){
    if(!this.store.get('fileInfo'))throw new Error('open-file-first');
    if(!this.workspace.identity)await this.workspace.bind();
    const project = await this.workspace.importProject(file, options);
    // REG-IMPORT-HISTORY (tests/ui/project-settings-import.browser.mjs):
    // failed imports keep the current undo and redo stacks intact.
    this.clearUndoHistory();
    this.activeProject = project;
    this.updateChrome();
    if (!this._applyingDelta) this.scheduleDeltaSave();
    return project;
  }

  async loadDiffBaseline(file, options={}){return this.workspace.loadBaseline(file, options);}
  async runBinaryDiff(options){return this.workspace.diff(options);}
  getBinaryDiff(){return this.workspace.getBinaryDiff();}
  saveWorkspace(){return this.workspace?.autosave();}


  selectRegion(region, { silent } = {}) {
    if (!region) return;
    if (region.zerofill || region.size === 0n) {
      alertDialog(t('err.nothingTitle'), t('err.nothingText', {
        name: region.name,
        zero: region.zerofill ? t('err.zerofill') : '',
      }));
      return;
    }
    this.backend.dropQueued();
    if (this.semantic && this.semantic.regionId !== region.id) this.forgetSemantics();
    region.disasm = this.store.get('canDisassemble');
    // REG-DEVICE-LANDING: symbols may arrive before the viewer's first
    // frame. The previous file's address is not a jump in the new region.
    this.store.set({ currentRegion: region, currentAddress: region.vmAddr, selectedRow: -1 });
    this.viewer.setRegion(region);
    this.updateChrome();
    if (!silent) toast(region.name);
  }

  setRawArchitecture(architecture, { mode = 'asm' } = {}) {
    const info = this.store.get('fileInfo');
    if (!isRawFile(info) || this.store.get('fileLoading')) return;
    if (architecture !== 'unknown' && !RAW_ARCHITECTURES.has(architecture)) return;
    const raw = info.raw;
    const address = this.viewer.topAddress() ?? raw.vmAddr;
    // This is a manual viewing choice, not a detected executable format.
    // Keep the file data-only and leave other files' preferred mode alone.
    const enabled = architecture !== 'unknown';
    const instructionAlignment = architecture === 'arm64' ? 4 : architecture === 'riscv64' ? 2 : 1;
    const capability = {
      architecture, instructionAlignment, fixedInstructionSize: architecture === 'arm64' ? 4 : null,
      viewerCanDisassemble: enabled, canDisassemble: false, analysisLevel: 'data-only',
    };
    raw.capability = capability;
    this._disassemblerFailedGen = null;
    const select = this.dom?.integrityBanner?.querySelector('#raw-architecture');
    if (select) select.value = architecture;
    this.store.set({ architecture, capability, instructionAlignment, canDisassemble: enabled });
    this.selectRegion(raw, { silent: true });
    this.setMode(enabled && mode !== 'hex' ? 'asm' : 'hex', { remember: false });
    if (address !== raw.vmAddr) this.viewer.goToAddress(address);
    this.updateChrome();
  }

  // REG-CAPSTONE-LAZY-PROBE: the probe starts the disassembler engine (Capstone,
  // 3.6 MB), so run it when assembly is shown, not when a file opens in hex view.
  // Test: tests/capstone-lazy-load.test.mjs.
  _probeDisassembler() {
    const epoch = this.backend.gen;
    this._disassemblerFailedGen = null;
    const capability = this.store.get('capability');
    this.backend.probe().catch((err) => {
      if (this.store.get('capability') !== capability) return;
      if (epoch !== this.backend.gen || (err && err.stale)) return;
      this._disassemblerFailedGen = epoch;
      this.store.set({ canDisassemble: false, displayMode: 'hex' });
      this.viewer.setMode('hex');
      this.updateChrome();
      alertDialog(t('err.engineTitle'), friendly(err.message));
    });
  }

  setMode(mode, { remember = true } = {}) {
    if (mode !== 'asm' && mode !== 'hex') return;
    // A failed engine load is not a missing capability: asking for assembly
    // again retries it instead of blaming the architecture of the file.
    if (mode === 'asm' && this._disassemblerFailedGen != null
      && this._disassemblerFailedGen === this.backend.gen) {
      // REG-CAPSTONE-REGION-RETRY (capstone-lazy-load.test.mjs): selectRegion
      // copied the temporary failure into the region while hex view was active.
      // CodeViewer.wantAsm reads this flag synchronously during setMode.
      const region = this.store.get('currentRegion');
      if (region) region.disasm = true;
      this.store.set({ canDisassemble: true });
    }
    if (mode === 'asm' && !this.store.get('canDisassemble')) {
      if (isRawFile(this.store.get('fileInfo'))) {
        const select = this.dom?.integrityBanner?.querySelector('#raw-architecture');
        select?.focus();
        toast(pick('CPUを選ぶと命令を表示できます。', 'Choose a CPU to see instructions.'));
        return;
      }
      const arch = this.store.get('architecture') || pick('このファイル', 'This binary');
      alertDialog(t('err.disasmTitle'), t('err.arm64Only', { arch }));
      return;
    }
    // Restoring a file's view must not change the default for other files.
    if (remember && !this._applyingDelta && !isRawFile(this.store.get('fileInfo'))) this.preferredMode = mode;
    const showsAssembly = mode === 'asm' && this.store.get('displayMode') !== 'asm';
    this.store.set({ displayMode: mode });
    this.viewer.setMode(mode);
    this.updateModeUI();
    if (showsAssembly) this._probeDisassembler();
    if (!this._applyingDelta) this.scheduleDeltaSave();
  }

  /* ── 移動 ─────────────────────────────────────────────────── */

  navigationEntry(addr, label) {
    const region = this.store.get('currentRegion');
    if (!region || addr == null) return null;
    return {
      key: region.id + ':' + addr.toString() + ':' + this.store.get('displayMode'),
      regionId: region.id,
      addr,
      mode: this.store.get('displayMode'),
      label: label || null,
    };
  }

  restoreNavigation(entry) {
    if (!entry) return;
    const regions = this.store.get('regions') || [];
    const raw = this.store.get('fileInfo')?.raw || null;
    const region = regions.find((r) => r.id === entry.regionId)
      || (raw && raw.id === entry.regionId ? raw : null);
    if (!region) return;
    if (this.store.get('currentRegion') !== region) this.selectRegion(region, { silent: true });
    if (entry.mode) this.setMode(entry.mode, { remember: false });
    this.viewer.goToAddress(entry.addr);
    this.flash(entry.addr);
  }

  renderNavigation(state = this.navigation.snapshot()) {
    if (!this.dom.navBack) return;
    // ux.js removes #nav-history with the legacy toolbar; the product UI has
    // its own history, so do not rebuild crumbs into the detached node.
    if (this.dom.navHistory?.isConnected === false) return;
    this.dom.navBack.disabled = !state.canBack;
    this.dom.navForward.disabled = !state.canForward;
    const entry = state.current;
    this.dom.navCrumbs.replaceChildren();
    if (!entry) return;
    const parts = [];
    if (this.lastGoal && this.lastGoal.text) parts.push(this.lastGoal.text);
    const owner = this.ownerOf(entry.addr);
    if (owner && owner.className) parts.push(owner.className);
    if (owner && owner.sel) parts.push(owner.sel);
    if (entry.label) parts.push(entry.label);
    parts.push(addrHex(entry.addr));
    const seen = new Set();
    for (const part of parts.filter(Boolean)) {
      if (seen.has(part)) continue;
      seen.add(part);
      if (this.dom.navCrumbs.childNodes.length) {
        const sep = document.createElement('span');
        sep.className = 'nav-sep';
        sep.textContent = '›';
        sep.setAttribute('aria-hidden', 'true');
        this.dom.navCrumbs.append(sep);
      }
      const node = document.createElement('span');
      node.textContent = part;
      this.dom.navCrumbs.append(node);
    }
  }

  goToAddress(addr, { announce, history = true, label } = {}) {
    const region = this.store.get('currentRegion');
    if (region && regionHasFileBackedBytesAt(region, addr)) {
      if (!this.viewer.goToAddress(addr)) return false;
      if (announce) this.flash(addr);
      if (history) this.navigation.visit(this.navigationEntry(addr, label));
      return true;
    }
    const regions = this.store.get('regions') || [];
    // REG-UI-UNMAPPED-STRINGS (PR #10074 A->B-1): align fallback with
    // regionHasFileBackedBytesAt so unmapped vmAddr=0 sections (.comment/.strtab)
    // are never navigated as virtual addresses.
    const target = fileBackedRegionForAddress(regions, addr);
    if (target) {
      const switched = !region || region.id !== target.id;
      if (switched) this.selectRegion(target, { silent: true });
      if (!this.viewer.goToAddress(addr)) return false;
      if (switched) toast(t('toast.jumped', { name: target.name }));
      if (announce) this.flash(addr);
      if (history) this.navigation.visit(this.navigationEntry(addr, label));
      return true;
    }
    const info = this.store.get('fileInfo');
    if (info && region && region.id === 'raw') {
      alertDialog(t('err.outsideTitle'), t('err.outsideText', {
        addr: addrHex(addr), size: addrHex(info.size),
      }));
      return false;
    }
    alertDialog(t('err.unmappedTitle'), t('err.unmappedText', {
      addr: addrHex(addr), range: describeRange(regions),
    }));
    return false;
  }

  /** 関数の先頭へ移動して、そこを選んだ状態にする。 */
  goToFunction(addr) {
    const name = this.symbols && this.symbols.nameAt(addr);
    if (!this.goToAddress(addr, {
      announce: true,
      label: name ? prettyName(name) : pick('関数', 'Function'),
    })) return;
    const region = this.store.get('currentRegion');
    if (!region) return;
    const row = this.viewer.rowOfAddress(addr);
    if (row != null) {
      this.viewer.select(row, false);
      this.store.set({ selectedRow: row });
    } else if (typeof this.viewer?.selectAddressWhenReady === 'function') {
      this.viewer.selectAddressWhenReady(addr, {
        select: true,
        mark: true,
        onApplied: (resolvedRow) => this.store.set({ selectedRow: resolvedRow }),
      });
    }
    // 関数を開いた「そのとき」だけ意味解析を走らせる（描画とは別の流れ）
    observeNavigationAnalysis(this.analyzeFunctionAt(addr));
  }

  /** 名前から探して移動する（サンプルの案内などで使う）。 */
  goToSymbol(name) {
    const idx = this.symbols;
    for (let i = 0; i < idx.names.length; i++) {
      if (idx.names[i] === name) { this.goToFunction(idx.addrs[i]); return true; }
    }
    toast(pick('見つかりませんでした。', 'Not found.'));
    return false;
  }

  /** ファイル内の位置で移動する（構造ビューから）。 */
  goToFileOffset(offset, { history = true } = {}) {
    const info = this.store.get('fileInfo');
    if (!info) return;
    this.selectRegion(info.raw, { silent: true });
    this.setMode('hex', { remember: false });
    this.goToAddress(offset, { announce: true, label: pick('ファイル内の位置', 'File offset'), history });
  }

  /** 文字列の場所へ移動する。文字列はコードではないので 16 進で見せる。 */
  goToStringAddress(region, addr, { history = true } = {}) {
    if (region && (!this.store.get('currentRegion') || this.store.get('currentRegion').id !== region.id)) {
      this.selectRegion(region, { silent: true });
    }
    if (!region || !region.exec) this.setMode('hex', { remember: false });
    this.goToAddress(addr, { announce: true, label: pick('文字列', 'String'), ...(history === false ? { history: false } : {}) });
  }

  flash(addr) {
    const region = this.store.get('currentRegion');
    if (!region) return;
    const row = this.viewer.rowOfAddress(addr);
    if (row != null) this.viewer.mark(row);
  }
}

function describeRange(regions) {
  const live = regions.filter((r) => r.size > 0n);
  if (!live.length) return pick('なし', 'nothing');
  let lo = live[0].vmAddr, hi = live[0].vmAddr + live[0].size;
  for (const r of live) {
    if (r.vmAddr < lo) lo = r.vmAddr;
    if (r.vmAddr + r.size > hi) hi = r.vmAddr + r.size;
  }
  return addrHex(lo) + ' – ' + addrHex(hi);
}

/** エンジンやブラウザのエラーを、人が次にどうすればいいか分かる文にする。 */
/**
 * What to do after a file did not open. A reason written for people is kept;
 * a parser's own words go to the console only (REG-OPEN-FAILURE-COPY,
 * tests/ui/progress-measured.test.mjs).
 */
export function openFailureText(message) {
  const text = friendly(message);
  if (text !== t('err.unknown') && text !== String(message || '')) return text;
  if (message) console.error('[hex] open failed', message);
  return t('err.openText');
}

function friendly(message) {
  const m = String(message || '');
  if (/capstone\.wasm|WebAssembly|wasm/i.test(m)) return t('err.engineWasm');
  if (/NotReadableError|permission/i.test(m)) return t('err.notReadable');
  if (/out of memory|allocation/i.test(m)) return t('err.memory');
  if (/TypeError|ReferenceError|SyntaxError|Cannot read|\bundefined\b|\bnull\b/i.test(m)) {
    console.error('[hex] internal error', m);
    return t('err.unknown');
  }
  return m || t('err.unknown');
}

/* ── 起動 ───────────────────────────────────────────────────── */

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('error', (e) => {
    if (e && e.message && /ResizeObserver/.test(e.message)) return;
  });

  const app = new App();
  app.engineOnly = true; // REG-ARM64-ENGINE-ONLY
  window.__app = app;   // Safari の Web インスペクタ用。UI からは使っていない。
}
