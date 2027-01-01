import { createProgramScanBudget } from '../core/budgets/region-scan.js';
import { isStringCandidate } from '../binary/region-lookup.js';
import { recordPinpointEvidence } from './pinpoint-evidence-store.js';
import { STRING_SCAN_BUDGET, CompactStringTable, computeStringBatchBudget, createStringCursor, isStringCursorStale, scanStringBatch } from '../string-budget.js';
import { ProgramIndex, mergeProgramScans, PROGRAM_MERGE_LIMITS } from '../program.js';
import { prepareBoundedIndexedBodyWindows, rankCandidates, rankRequestSteps } from '../rank.js';
import { findConditionedStateChecks } from './conditioned-state-check.js';
import { vendorsOf } from '../vendors.js';
import { DEFAULT_PER_FUNCTION_BUDGET_MS, pinpointWorkerStartup, pinpointField, pinpointFunction, pinpointLocation } from '../pinpoint.js';
import { VERDICT, pickWithFunction, pinStrength, verdictRank } from '../evidence.js';
import { stringLookup } from '../role.js';
import { makePinpointAnalyzer } from '../ui/pinpoint-runtime.js';
import { autoAnalyze } from '../auto.js';
import { GOALS } from '../goals.js';
import { preferSavedValue } from './saved-value-answer.js';
import { asksForAmount, quantitiesOf } from './quantity-words.js';
import { cxxMemberIndexForApp } from './query/app-adapter.js';
import { buildWasmAnalysisInputs, codeBehind, MAX_CODE_BYTES, readCodeTail } from './wasm-input-builder.js';
import { ScanGaps } from './scan-gaps.js';
import { collectInvestigationRtti } from './investigation-rtti.js';
import { findThresholdCoefficients } from './threshold-coefficient.js';
import { traceThresholdSources } from './threshold-source.js';
import { searchInvestigationStrings } from './investigation-string-search.js';
import { packetRows, sharedEvidenceStrings } from './evidence-strings.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { nextTurn, paceSteps } from '../core/steps.js';
import { questionGateFor, deliverScanBlock } from './producer-wait.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { takeRegionFieldRows } from '../backend.js';

const SERVICES = new WeakMap();
const THRESHOLD_LEAD_LIMIT = 2;
// The list that a question ranks and cites. `context.strings` is the index itself.
const evidenceRows = context => context.evidenceStrings ?? context.strings;
const FORM_LEAD_LIMIT = 8; // shown in the overview; a question lists all of them
function manualStateChecks(operationCode, { program, symbols }, candidates) {
  const validated = prepareBoundedIndexedBodyWindows(program, symbols, {maxBytes:32768n,allowExact:true});
  const windowFor = addr => validated(addr, program.functionRange(addr))?.windowEnd;
  return findConditionedStateChecks({ ...operationCode, program, windowFor, candidates });
}
// Same ranking weight as a body computation, distinct from semantic proof.
const CONDITIONED_CHECK_PRIORITY = 12;

// Mach-O can name a function's entry without declaring a source extent.
// Use the next same-region start only as a bounded analysis window, never
// to publish a new function end or promote semantic evidence.
function numericLeadProgram(program) {
  return {
    functionRange(addr) {
      const exact = program.functionRange(addr);
      if (exact && typeof exact.end === 'bigint') return exact;
      const start = program.functionStartOf?.(addr);
      if (typeof start !== 'bigint' || start > addr) return null;
      const end = program.symbols?.nextFunctionStart?.(start);
      return typeof end === 'bigint' && end > addr ? { start, end } : null;
    },
    callersOf(addr, options) { return program.callersOf(addr, options); },
  };
}

// A numeric relationship is not a domain label. Give verified shape leads
// separate visibility, without promoting them to semantic pinning evidence.
function withNumericLeads(ranked, goal, details, limit, symbols) {
  if (limit <= 0 || (goal?.id !== 'level' && goal?.id !== 'score')) return ranked;
  const code = goal.id === 'level' ? 'threshold-coefficient' : 'threshold-input-return';
  return appendNumericObservations(ranked, code, details, symbols);
}

function appendNumericObservations(ranked, code, details, symbols) {
  const rows = Array.from(ranked.candidates || []);
  const originalSemantic = ranked.semanticCandidates ?? rows.filter((row) => !row.structuralOnly);
  const newLeads = [];
  const used = new Set();
  for (const detail of details ?? []) {
    if (typeof detail?.addr !== 'bigint' || detail.addr < 0n || used.has(detail.addr)) continue;
    used.add(detail.addr);
    const reason = { code, detail, points:0 };
    const index = rows.findIndex((candidate) => candidate.addr === detail.addr);
    if (index >= 0) {
      const candidate = rows[index];
      rows[index] = { ...candidate, reasons:[reason, ...(candidate.reasons || [])] };
      continue;
    }
    newLeads.push({
      addr:detail.addr, site:detail.site, name:symbols?.nameAt?.(detail.addr) ?? null,
      score:0, stars:0, confidence:0, reasons:[reason], structuralOnly:true,
    });
    if (newLeads.length >= THRESHOLD_LEAD_LIMIT) break;
  }
  if (!used.size) return ranked;
  // REG-AUTO-STRUCTURE (tests/investigation-numeric-leads.test.mjs):
  // total is the pre-cutoff ranking pool. Anonymous observations may also
  // occur below that cutoff, so count them separately, never twice.
  const candidates = [...rows, ...newLeads];
  return {
    ...ranked, candidates, semanticCandidates:originalSemantic,
    numericLeadCount:newLeads.length,
  };
}

async function numericObservations(input, program, signal, includeSources, autoWasm = false) {
  abortIfNeeded(signal);
  if (!program || !/^arm64(?:e)?$/i.test(input.architecture ?? '') ||
      !input.codeBytes || input.textVa == null || !input.dataSections?.length) return null;
  const scan = { ...input, textLo:input.textVa, program:numericLeadProgram(program), signal };
  if (autoWasm) {
    const [{findThresholdCoefficientsWasm}, {traceThresholdSourcesWasm}] = await Promise.all([
      import('./auto-threshold-wasm.js'), import('./auto-threshold-sources.js'),
    ]);
    abortIfNeeded(signal);
    const anchors = await findThresholdCoefficientsWasm(scan);
    abortIfNeeded(signal);
    return { anchors, sources:traceThresholdSourcesWasm({ ...scan, anchors }) };
  }
  const anchors = await findThresholdCoefficients(scan);
  abortIfNeeded(signal);
  const sources = includeSources && anchors.length ? traceThresholdSources({ ...scan, anchors }) : [];
  return { anchors, sources };
}

// REG-AUTO-STRUCTURE (tests/threshold-coefficient.test.mjs): the overview
// missed anonymous numeric relationships until a specific preset was run.
// Scan once and publish independently of all goal rankings and pin evidence.
async function overviewStructuralLeads(input, program, signal, forms = []) {
  const observations = await numericObservations(input, program, signal, true, true);
  const rows = observations ? (await import('./auto-control-wasm.js')).numericLeadRows(observations) : [];
  // REG-MEMBER-FORM-AUTO (tests/member-shape.test.mjs): which value a form
  // changes is unknown, so it is listed once here and not under each purpose.
  for (const { addr, site, detail } of forms.slice(0, FORM_LEAD_LIMIT)) {
    const reason = { code:'value-form', detail, points:0 }, known = rows.find(row => row.addr === addr);
    if (known) known.reasons.push(reason);
    else rows.push({ addr, site, name:null, score:0, stars:0, confidence:0, reasons:[reason], structuralOnly:true });
  }
  return rows;
}

const SCHEDULER_PRIORITIES = new Set(['user-blocking', 'user-visible', 'background']);

function abortError(signal, message = 'Investigation cancelled') {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error(message), { name:'AbortError', code:'ABORT_ERR' });
}
function abortIfNeeded(signal) { if (signal?.aborted) throw abortError(signal); }
function strictInteger(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  return null;
}
function epochOf(app) {
  const raw = app?.backend?.gen ?? app?.analysisEpoch;
  return strictInteger(raw, -1);
}
function storeValue(app, key) {
  try { return app?.store?.get?.(key) ?? null; } catch { return null; }
}
function execRegions(app) {
  const source = typeof app?.programRegions === 'function'
    ? app.programRegions()
    : (storeValue(app, 'regions') || []).filter((r) => r?.exec === true && BigInt(r.size ?? 0) > 0n);
  return Array.from(source || []).filter((r) => r?.exec === true && BigInt(r.size ?? 0) > 0n);
}
function regionForAddress(app, address) {
  if (address == null) return null;
  try {
    const direct = app?.executableRegionFor?.(BigInt(address));
    if (direct) return direct;
  } catch { recordFallback('investigation-service:catch_L48'); /* derive below */ }
  const value = BigInt(address);
  return execRegions(app).find((r) => value >= BigInt(r.vmAddr) && value < BigInt(r.vmAddr) + BigInt(r.size)) ?? null;
}
function progress(options, value) { try { options?.onProgress?.(value); } catch { recordFallback('investigation-service:catch_L52'); /* observer only */ } }
function priorityOf(options) {
  const value = typeof options?.priority === 'string' ? options.priority : 'user-visible';
  return SCHEDULER_PRIORITIES.has(value) ? value : 'user-visible';
}
function scheduleProducer(options, signal) {
  abortIfNeeded(signal);
  const priority = priorityOf(options);
  if (globalThis.scheduler?.postTask) {
    return globalThis.scheduler.postTask(() => undefined, { priority, signal:signal ?? undefined });
  }
  if (priority === 'background' && typeof requestIdleCallback === 'function') {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => finish(reject, abortError(signal));
      signal?.addEventListener('abort', onAbort, { once:true });
      if (signal?.aborted) onAbort();
      requestIdleCallback(() => finish(resolve), { timeout:250 });
    });
  }
  return Promise.resolve();
}
function boundedBudget(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(fallback, Math.floor(value));
}
function budgetConfig(options, key, defaults) {
  const override = options?.budget?.[key];
  if (!override || typeof override !== 'object') return defaults;
  const out = { ...defaults };
  for (const name of Object.keys(defaults)) out[name] = boundedBudget(override[name], defaults[name]);
  return out;
}

function budgetProfileKey(config) {
  return Object.keys(config).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map((key) => `${key}:${config[key]}`).join('|');
}
function budgetProfileCovers(available, requested) {
  if (!available || typeof available !== 'object') return false;
  return Object.keys(requested).every((key) => {
    const value = available[key];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= requested[key];
  });
}

function waitShared(entry, signal, onLastWaiterAbort = null) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  entry.waiters++;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      entry.waiters = Math.max(0, entry.waiters - 1);
      fn(value);
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (!entry.settled && entry.waiters === 0) {
        entry.promise?.catch?.(() => {});
        onLastWaiterAbort?.();
        entry.controller.abort('investigation-no-consumers');
      }
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once:true });
    if (signal?.aborted) onAbort();
    entry.promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

function requestWithSignal(request, signal) {
  if (!request || typeof request.then !== 'function') return Promise.resolve(request);
  if (signal?.aborted) { Promise.resolve(request).catch(() => {}); try { request.cancel?.(); } catch { recordFallback('investigation-service:catch_L135'); /* best effort */ } return Promise.reject(abortError(signal)); }
  return new Promise((resolve, reject) => {
    const onAbort = () => { try { request.cancel?.(); } catch { recordFallback('investigation-service:catch_L137'); /* best effort */ } reject(abortError(signal)); };
    signal?.addEventListener('abort', onAbort, { once:true });
    if (signal?.aborted) onAbort();
    Promise.resolve(request).then(resolve, reject).finally(() => signal?.removeEventListener('abort', onAbort));
  });
}

function stringTargets(app) {
  const regions = storeValue(app, 'regions') || [];
  const priority = (r) => {
    const section = r.section || '';
    if (r.cstrings || /^__(cstring|objc_methname|objc_classname|swift5_reflstr|oslogstring)$/.test(section)) return 0;
    if (/string|objc_method|objc_class|ustring/i.test(section)) return 1;
    return 2;
  };
  return regions.filter((r) => BigInt(r?.size ?? 0) > 0n &&
    isStringCandidate(r))
    .sort((a, b) => priority(a) - priority(b));
}

// REG-SMALL-STRING-BATCH (tests/member-label-rank.test.mjs): the first batch of
// a small image ends at 2,000 strings (42 KB of 0.5 MB), so its overview never
// saw the label "coins". Finishing a few megabytes costs milliseconds; a large
// image keeps the bounded first batch.
const SMALL_TEXT_BYTES = 4n * 1024n * 1024n;
function smallText(app) {
  return stringTargets(app).reduce((sum, r) => sum + BigInt(r.size), 0n) <= SMALL_TEXT_BYTES;
}

function programIndexComplete(program) {
  return program?.completeness?.complete === true;
}
function stringBackendFailureReason(res) {
  return res.backendMalformed ? 'backend-malformed' : res.backendIncomplete ? 'backend-partial' : null;
}

/** Plain counts of what the stored-value scans of one report did not cover.
 * REG-PARTIAL-REASON (tests/partial-reason.test.mjs): "partial" alone did not say
 * whether four functions or a sixth of the code were missing. */
function storedValueGaps(sources, questions = 0) {
  const gaps = new ScanGaps();
  for (const source of sources) if (source?.complete === false) gaps.add(source.gaps);
  return { largeFunctions:gaps.large.size, partialFunctions:gaps.partial, codeBytes:gaps.bytes, rows:gaps.rows, questions };
}

export function investigationCoverageLanes({ strings, program, shapes, metadata, cxxEvidence, goal }) {
  const lanes = [];
  const add = (lane, reasons, fallback) => {
    const clean = [...new Set(reasons.filter(reason => typeof reason === 'string' && reason.trim()))];
    lanes.push({ lane, reasons: clean.length ? clean : [fallback] });
  };
  if (strings?.complete !== true) add('strings', [strings?.truncationReason], 'strings-partial');
  if (strings?.queryCoverage?.uncoveredIntervals?.length) add('string-reads', ['strings-read-failed']);
  const graph = program?.graphCompleteness;
  const graphReasons = [
    ...(Array.isArray(graph?.reasons) ? graph.reasons : []),
    ...(Array.isArray(program?.completeness?.reasons) ? program.completeness.reasons : []),
    program?.queryIncompleteReason,
  ];
  if (!program || graph?.complete === false || graph?.callsComplete === false ||
      graph?.refsComplete === false || graph?.statsComplete === false ||
      program.completeness?.complete === false || program.unsupported ||
      program.callsCapped || program.refsCapped || program.statsComplete === false) {
    // Keep independent regional caps even when function discovery later
    // completes. A legacy first-reason string is not the full graph status.
    if (program?.callsCapped) graphReasons.push('calls-source-capped');
    if (program?.refsCapped) graphReasons.push('refs-source-capped');
    add('program', graphReasons, program ? 'program-partial' : 'program-unavailable');
  }
  if (shapes && shapes.complete !== true) add('shapes', [shapes.incompleteReason], 'shapes-partial');
  else if (!shapes && needsShapeEvidence(goal)) add('shapes', [], 'shapes-unavailable');
  if (needsShapeEvidence(goal)) {
    if (!metadata) add('metadata', [], 'metadata-unavailable');
    else if (metadata.complete === false) add('metadata', Array.isArray(metadata.reasons) ? metadata.reasons : [], 'metadata-partial');
  }
  if (cxxEvidence?.reason) add('cxx', [cxxEvidence.reason]);
  return lanes;
}
function completenessFor(context) {
  const lanes = investigationCoverageLanes(context);
  return { complete: lanes.length === 0, reasons: [...new Set(lanes.flatMap(row => row.reasons))], lanes };
}
function needsShapeEvidence(goal) {
  const expects = goal?.expects || {};
  return !!(expects.numeric || expects.store || ['hp','attack','defense','damage','money','score','level','stamina','item'].includes(goal?.id));
}
// Escapes the tuple members so arbitrary goal id/text strings (including `:`
// and `%`) cannot alias another goal's cache entry: `%` itself is escaped
// first, so decoding is unique. Colon-free tuples keep their exact
// pre-#5610 key strings; falsy id/text normalize to '' as before.
function pinCacheKey(snapshotId, goal) {
  const esc = (value) => String(value ?? '').replaceAll('%', '%25').replaceAll(':', '%3A');
  return `${esc(snapshotId)}:${esc(goal?.id || '')}:${esc(goal?.text || '')}`;
}
// #5284: the pin request identity must bind every input that changes what a
// cached pin means, not just the goal tuple. `needsShapeEvidence()` reads the
// goal's canonical `expects` selectors to decide whether shapes/metadata
// evidence is collected, the effective ranking limit controls the candidate
// universe, and the effective pinpoint budget bounds the search. Actual
// evidence object coverage is also bound so a cached pin cannot be paired with
// a returned context from a different in-snapshot evidence generation.
function canonicalExpectsDigest(goal) {
  const expects = goal?.expects;
  if (!expects || typeof expects !== 'object' || Array.isArray(expects)) return '';
  return Object.keys(expects).filter((name) => !!expects[name]).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).join('|');
}
// Bind the compiled matching semantics as well as the visible goal text.
// RegExp objects need explicit serialization; JSON otherwise maps them to {}.
export function compiledPinGoalDigest(goal) {
  return JSON.stringify(goal ?? null, (_key, value) => {
    if (value instanceof RegExp) return { source:value.source, flags:value.flags };
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(key => [key, value[key]]));
    }
    return typeof value === 'bigint' ? { bigint:String(value) } : value;
  });
}
function effectiveRankingLimit(options) {
  const numeric = Number(options?.limit ?? 40);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
}
function pinEvidenceCoverage(context) {
  return {
    fields:context?.fields ?? null,
    cxxFields:context?.cxxFields ?? null,
    cxxRevision:context?.cxxRevision ?? 0,
    cxxRtti:context?.cxxRtti ?? null,
    shapes:context?.shapes ?? null,
    program:context?.program ?? null,
    symbols:context?.symbols ?? null,
    strings:context?.strings ?? null,
    region:context?.region ?? null,
  };
}
function pinEvidenceCoverageMatches(cached, request) {
  if (!cached || !request) return false;
  return Object.is(cached.fields, request.fields)
    && Object.is(cached.cxxFields, request.cxxFields)
    && cached.cxxRevision === request.cxxRevision
    && Object.is(cached.cxxRtti, request.cxxRtti)
    && Object.is(cached.shapes, request.shapes)
    && Object.is(cached.program, request.program)
    && Object.is(cached.symbols, request.symbols)
    && Object.is(cached.strings, request.strings)
    && Object.is(cached.region, request.region);
}
function effectivePerFunctionBudgetMs(options) {
  const raw = options?.perFunctionBudgetMs ?? options?.budget?.perFunctionBudgetMs;
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_PER_FUNCTION_BUDGET_MS;
  return Math.max(1, Math.min(120_000, Math.floor(numeric)));
}
function pinRequestIdentity(context, goal, options, rankingLimit = effectiveRankingLimit(options)) {
  return {
    goalDigest: compiledPinGoalDigest(goal),
    expectsDigest: canonicalExpectsDigest(goal),
    pinpointBudget: boundedBudget(options?.budget?.pinpoint, 48),
    perFunctionBudgetMs: effectivePerFunctionBudgetMs(options),
    rankingLimit,
    shapesCollected: needsShapeEvidence(goal) === true,
    evidenceCoverage:pinEvidenceCoverage(context),
  };
}
function pinRequestMatches(cached, request) {
  if (!cached) return false;
  return cached.goalDigest === request.goalDigest
    && cached.expectsDigest === request.expectsDigest
    && cached.pinpointBudget === request.pinpointBudget
    && cached.perFunctionBudgetMs === request.perFunctionBudgetMs
    && cached.rankingLimit === request.rankingLimit
    && cached.shapesCollected === request.shapesCollected
    && pinEvidenceCoverageMatches(cached.evidenceCoverage, request.evidenceCoverage);
}

function beats(next, current) {
  if (!next?.top) return false;
  if (!current?.top) return true;
  // The fallback solvers cannot prove independent domain ownership yet.
  // Retain the scope guard even across equal-verdict replacement.
  if (current.missing?.includes('scope-unverified')) return false;
  const rank = verdictRank(next.verdict) - verdictRank(current.verdict);
  if (rank !== 0) return rank > 0;
  return pinStrength(next) > pinStrength(current);
}

function hasClassOwnerEntries(rtti) {
  const owners = rtti?.byFunction;
  if (owners instanceof Map) return owners.size > 0;
  if (!owners || typeof owners !== 'object' || Array.isArray(owners) || owners instanceof Set) return false;
  for (const key in owners) {
    if (Object.hasOwn(owners, key)) return true;
  }
  return false;
}
function classOwnerInputs(app) {
  return {
    sliceIndex:strictInteger(storeValue(app, 'sliceIndex'), -1),
    symbols:app.symbols,
    symbolsGen:app.symbols?.gen,
    regions:storeValue(app, 'regions'),
  };
}
function classOwnerInputsMatch(left, right) {
  return left && left.sliceIndex === right.sliceIndex && left.symbols === right.symbols
    && left.symbolsGen === right.symbolsGen && left.regions === right.regions;
}
// Keep the same precedence as buildWasmAnalysisInputs, including an empty
// store value when the selected slice supplies the actual architecture.
function analysisArchitecture(app, slice = typeof app?.currentSlice === 'function' ? app.currentSlice() : null) {
  return storeValue(app, 'architecture') || slice?.capability?.architecture || slice?.info?.architecture || null;
}

// Everything that decides which file bytes a file-backed operation input
// holds. Identity, not contents: a new file, slice, or region table is a miss.
function fileBackedInputKey(app) {
  const slice = typeof app?.currentSlice === 'function' ? app.currentSlice() : null;
  return {
    epoch:epochOf(app),
    file:app?.backend?.file ?? null,
    sliceIndex:strictInteger(storeValue(app, 'sliceIndex'), -1),
    sliceOffset:slice?.offset ?? slice?.info?.sliceOffset ?? null,
    sliceSize:slice?.size ?? slice?.info?.sliceSize ?? null,
    regions:storeValue(app, 'regions'),
    architecture:analysisArchitecture(app, slice),
  };
}
function sameFileBackedInputKey(left, right) {
  return !!left && !!right && Object.keys(left).every((name) => Object.is(left[name], right[name]));
}
// Compact only disproportionate backing allocations, preserving aliasing of
// overlapping views and sharing each unique range once. Already compact or
// densely covered buffers retain their original identity.
/** @param {Awaited<ReturnType<typeof buildWasmAnalysisInputs>>} built */
function compactFileBackedProjection(built, includeData) {
  const dataSections = includeData ? built.dataSections : null;
  const views = [built.codeBytes, ...(dataSections ?? []).map(section => section.bytes)];
  const groups = new Map();
  for (const view of views) {
    if (!(view instanceof Uint8Array)) continue;
    const group = groups.get(view.buffer);
    if (group) group.push(view);
    else groups.set(view.buffer, [view]);
  }
  const replacements = new Map();
  for (const [buffer, group] of groups) {
    const ordered = [...new Set(group)].sort((a, b) => a.byteOffset - b.byteOffset);
    const ranges = [];
    for (const view of ordered) {
      const start = view.byteOffset;
      const end = start + view.byteLength;
      const last = ranges.at(-1);
      if (last && start <= last.end) {
        last.end = Math.max(last.end, end);
        last.views.push(view);
      } else {
        ranges.push({ start, end, views:[view] });
      }
    }
    const retained = ranges.reduce((total, range) => total + range.end - range.start, 0);
    if (retained * 2 >= buffer.byteLength) continue;
    for (const range of ranges) {
      const compact = new Uint8Array(buffer, range.start, range.end - range.start).slice();
      for (const view of range.views) {
        replacements.set(view, compact.subarray(view.byteOffset - range.start,
          view.byteOffset - range.start + view.byteLength));
      }
    }
  }
  return Object.freeze({
    architecture:built.architecture,
    codeBytes:replacements.get(built.codeBytes) ?? built.codeBytes,
    textVa:built.textVa,
    dataSections:dataSections?.map(section => {
      const bytes = replacements.get(section.bytes);
      return bytes ? { ...section, bytes } : section;
    }) ?? null,
  });
}

function sameBoundArtifact(captured, current) { return (captured ?? null) === (current ?? null); }
function captureAnalysisBinding(app, resolved = {}) {
  const symbols = app?.symbols ?? null;
  const region = app?.codeRegion?.() || execRegions(app)[0] || null;
  const epoch = epochOf(app);
  const sliceIndex = strictInteger(storeValue(app, 'sliceIndex'), -1);
  const symbolsGen = strictInteger(symbols?.gen, 0);
  const program = resolved.program ?? app?.program ?? null;
  return Object.freeze({
    epoch,
    sliceIndex,
    architecture:analysisArchitecture(app),
    symbols,
    symbolsGen,
    fields:resolved.fields ?? app?.fields ?? null,
    cxxFields:cxxMemberIndexForApp(app),
    cxxRevision:cxxMemberIndexForApp(app)?.revision ?? 0,
    cxxRttiInput:resolved.cxxRttiInput ?? null,
    program,
    programPublished:program != null && app?.program === program,
    programRegionKey:program == null ? null : execRegions(app).map((item) => item.id).join('|'),
    shapes:resolved.shapes ?? app?.shapes ?? null,
    region,
    regionId:region?.id ?? null,
  });
}
function analysisBindingCurrent(app, binding) {
  if (!binding) return false;
  const currentEpoch = epochOf(app);
  if (currentEpoch == null || currentEpoch !== binding.epoch) return false;
  if (binding.cxxRttiInput && !classOwnerInputsMatch(binding.cxxRttiInput, classOwnerInputs(app))) return false;
  const currentSlice = strictInteger(storeValue(app, 'sliceIndex'), -1);
  if (currentSlice == null || currentSlice !== binding.sliceIndex) return false;
  // REG-STRUCTURAL-BINDING (tests/investigation-numeric-leads.test.mjs):
  // ARM64 -> x86_64 can retain the slice index and epoch during an await.
  // Never publish observations from a different instruction set.
  if (analysisArchitecture(app) !== binding.architecture) return false;
  if (app?.symbols !== binding.symbols) return false;
  const currentSymbolsGen = strictInteger(app?.symbols?.gen, 0);
  if (currentSymbolsGen == null || currentSymbolsGen !== binding.symbolsGen) return false;
  if (!sameBoundArtifact(binding.fields, app?.fields)) return false;
  const cxxFields = cxxMemberIndexForApp(app);
  if (binding.cxxFields !== cxxFields || binding.cxxRevision !== (cxxFields?.revision ?? 0)) return false;
  if (binding.program == null) {
    if (!sameBoundArtifact(binding.program, app?.program)) return false;
  } else {
    if (binding.programPublished) {
      if (app?.program !== binding.program) return false;
    } else {
      if (binding.program.symbols !== binding.symbols) return false;
      const programGen = strictInteger(binding.program.gen, null);
      if (programGen == null || programGen !== binding.symbolsGen) return false;
      if (execRegions(app).map((item) => item.id).join('|') !== binding.programRegionKey) return false;
    }
  }
  if (!sameBoundArtifact(binding.shapes, app?.shapes)) return false;
  const region = app?.codeRegion?.() || execRegions(app)[0] || null;
  return (region?.id ?? null) === binding.regionId;
}
function assertAnalysisBinding(app, binding, input = null) {
  if (analysisBindingCurrent(app, binding) && (!input || input.architecture === binding.architecture)) return;
  const error = new Error('investigation-analysis-binding-changed');
  error.code = 'ANALYSIS_SNAPSHOT_STALE';
  error.stale = true;
  throw error;
}
function rankedCandidateAddress(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value >= 0n ? value : undefined;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  try {
    const address = BigInt(value);
    return address >= 0n ? address : undefined;
  } catch {
    return undefined;
  }
}
function typedRankedCandidates(ranked, context) {
  const candidates = Array.from(ranked?.candidates || [], (candidate, index) => {
    const rawAddress = candidate?.addr ?? candidate?.address ?? candidate?.function ?? null;
    const address = rankedCandidateAddress(rawAddress);
    const invalidAddress = rawAddress != null && address === undefined;
    const evidenceIds = [...new Set((candidate?.reasons || [])
      .flatMap((reason) => [reason?.evidenceId, reason?.id])
      .filter((value) => typeof value === 'string' && value.length > 0))];
    return Object.freeze({
      ...candidate,
      candidateId:invalidAddress
        ? `${context.snapshotId}:candidate:invalid:${index}`
        : `${context.snapshotId}:candidate:${address == null ? index : address.toString(16)}`,
      entityId:invalidAddress || address == null ? null : `function:${address.toString(16)}`,
      verdict:candidate?.verdict ?? VERDICT.NONE,
      evidenceIds,
      completeness:context.completeness.complete ? 'complete' : 'partial',
      missing:context.completeness.complete ? [] : context.completeness.reasons.slice(),
      snapshotId:context.snapshotId,
    });
  });
  const { semanticCandidates:_semanticCandidates, ...published } = ranked || {};
  return Object.freeze({ ...published, candidates });
}

export class InvestigationService {
  #questions;

  constructor(app) {
    this.app = app;
    this.#questions = questionGateFor(app);
    this.shared = new Map();
    this.pinCache = new Map();
    // #5284: request-identity side cache for pinCache. One identity entry per
    // pin entry; both are cleared and snapshot-synced together so the side
    // cache can never outlive its pin or grow unbounded.
    this.pinRequestIdentityCache = new Map();
    this.functionModelCache = new Map();
    this.autoModelCache = new Map();
    this.cacheEpoch = epochOf(app);
    this.cacheGeneration = 0;
    this.pinSnapshotId = undefined;
    this.cxxInputKey = null;
    this.cxxInputRevision = 0;
    this.fileBackedInput = null;
    /** @type {Record<string, {facts:any[], value:any}|undefined>} */
    this.stateEvidence = {};
    /** @type {WeakMap<object, number>} */
    this.stateFactIds = new WeakMap();
    this.stateFactCount = 0;
    /** @type {WeakMap<Uint8Array, {reader:AbortSignal|null, tail:Promise<Uint8Array|null>}>} */
    this.codeTails = new WeakMap();
  }

  #invalidateCaches(reason) {
    const error = abortError(null, reason);
    error.stale = true;
    for (const entry of this.shared.values()) {
      if (!entry?.settled && !entry?.controller?.signal?.aborted) entry.controller.abort(error);
    }
    this.shared.clear();
    this.pinCache.clear();
    this.pinRequestIdentityCache.clear();
    this.functionModelCache = new Map();
    this.autoModelCache = new Map();
    this.pinSnapshotId = undefined;
    this.cxxInputKey = null;
    this.cxxInputRevision = 0;
    this.fileBackedInput = null;
    this.stateEvidence = {};
    if (this._stringScanState != null) this._stringScanEpochResetPending = true;
    this._stringScanState = null;
    this.cacheGeneration++;
  }

  #syncEpoch() {
    const epoch = epochOf(this.app);
    if (Object.is(epoch, this.cacheEpoch)) return epoch;
    this.#invalidateCaches('Investigation epoch changed');
    this.cacheEpoch = epoch;
    return epoch;
  }

  // Bounded operation/threshold scans need the bound file's code bytes. Each
  // build re-reads up to a whole slice, so keep the most recent projection
  // for the same file, slice, and region table instead of re-reading it on
  // every preset. Only a successful read is kept.
  async #fileBackedCodeInput(signal, includeData = true, autoWasm = false, overview = null) {
    const key = fileBackedInputKey(this.app);
    const cached = this.fileBackedInput;
    if (cached && sameFileBackedInputKey(cached.key, key) && (!includeData || cached.includeData)) return cached.input;
    const projection = overview && sameFileBackedInputKey(overview.key, key) ? overview.input : null;
    const built = projection ?? await buildWasmAnalysisInputs(this.app, { signal, fileBackedOnly:true, autoWasm });
    const input = compactFileBackedProjection(built, includeData);
    if (key.file && input.codeBytes && !signal?.aborted
      && sameFileBackedInputKey(key, fileBackedInputKey(this.app))) {
      // A concurrent code-only request must not downgrade a full projection.
      const current = this.fileBackedInput;
      if (includeData || !current?.includeData || !sameFileBackedInputKey(current.key, key)) {
        this.fileBackedInput = { key, input, includeData };
      }
    }
    return input;
  }

  async #hasSharedState() {
    if (!/^arm64(?:e)?$/i.test(storeValue(this.app, 'architecture') ?? 'arm64')) return false;
    const { hasSharedState } = await import('./state-key-wasm.js');
    return hasSharedState(storeValue(this.app, 'regions'));
  }

  /**
   * Fields named by the program's own save/load code, and shared countdowns.
   * Independent of the goal, so one scan serves every query on this binary.
   * The manual path continues without this evidence if the engine is absent;
   * the automatic path never falls back (AUTO_WASM_REQUIRED).
   */
  async #stateEvidence(context, options, kind, input, automatic = false) {
    const { symbols } = context, strings = evidenceRows(context);
    if (!/^arm64(?:e)?$/i.test(input?.architecture ?? '') || !input.codeBytes || input.textVa == null || !symbols?.functionCount) return null;
    const regions = storeValue(this.app, 'regions');
    // Not `input`: a code-only and a full projection hold the same code.
    const facts = [...Object.values(fileBackedInputKey(this.app)), input.textVa, input.codeBytes.length, symbols.funcs, symbols.gen, kind === 'countdowns' ? null : strings];
    const cached = this.stateEvidence[kind];
    // T1-M1, REG-STATE-KEY-AUTOMATIC (tests/state-key-rank.test.mjs): an index built for
    // a manual question tolerates a missing engine. The overview must not.
    if (cached && (cached.automatic || !automatic) && facts.every((value, i) => value === cached.facts[i])) return cached.value;
    // REG-STATE-KEY-CACHE (tests/state-key-rank.test.mjs): renaming or a new
    // function list replaces symbols without a new epoch. Keep object identity
    // in the key so an old extent table cannot answer for the new one.
    const revision = facts.map((value) => {
      if (value === null || typeof value !== 'object') return String(value);
      if (!this.stateFactIds.has(value)) this.stateFactIds.set(value, ++this.stateFactCount);
      return this.stateFactIds.get(value);
    }).join('.');
    const key = `state-${kind}:${revision}:${automatic}`;
    const value = await this.#shared(key, async (signal) => {
      const { collectStateKeys, collectCountdowns } = await import('./state-key-wasm.js');
      const { collectFieldLabels } = await import('./member-label-wasm.js');
      const collect = kind === 'keys' ? collectStateKeys : kind === 'labels' ? collectFieldLabels : collectCountdowns;
      const codeTail = await this.#codeTail(input, signal);
      const { backend } = this.app;
      // REG-INDEX-PAINT-DELIVERY: foreground questions share these blocks.
      // Only defer the background owner's success while it is still alone.
      const background = priorityOf(options) === 'background';
      const owner = options.signal;
      const canWait = () => {
        const entry = this.shared.get(key);
        return !owner?.aborted && entry?.controller.signal === signal && entry.waiters === 1;
      };
      const remote = typeof backend?.runEngineBlock === 'function' ? {
        blocks:backend.engineBlockLimit(),
        run:task => {
          const job = backend.runEngineBlock(task);
          return background && canWait() ? deliverScanBlock(this.app, job, signal, canWait) : job;
        },
      } : null;
      return collect({ codeBytes:input.codeBytes, codeTail, textVa:input.textVa, regions, symbols, strings, signal, automatic, remote });
    }, options);
    this.shared.delete(key);
    if (value) this.stateEvidence[kind] = { facts, value, automatic };
    return value;
  }

  /** Code behind the 32 MiB projection. Three scans of one file share one read. */
  async #codeTail(input, signal) {
    const { codeBytes } = input;
    if (codeBytes.length < MAX_CODE_BYTES) return null;
    for (;;) {
      let read = this.codeTails.get(codeBytes);
      if (!read) {
        // REG-CODE-TAIL-SHARED (tests/state-scan-workers.test.mjs): the scans of
        // keys and labels start together, and each read the same 6 to 32 MB.
        const flight = read = { reader:signal, tail:readCodeTail(this.app, input.textVa, codeBytes.length, signal)
          .then(tail => { if (!signal?.aborted) flight.reader = null; return tail; }) };
        this.codeTails.set(codeBytes, read);
      }
      const forget = () => { if (this.codeTails.get(codeBytes) === read) this.codeTails.delete(codeBytes); };
      const tail = await read.tail.catch(error => { forget(); if (!read.reader?.aborted) throw error; });
      abortIfNeeded(signal);
      if (!read.reader?.aborted) return tail ?? null;
      // The scan that started the read was cancelled, this one was not.
      forget();
    }
  }

  #syncPinSnapshot(snapshotId) {
    if (Object.is(snapshotId, this.pinSnapshotId)) return;
    this.pinCache.clear();
    this.pinRequestIdentityCache.clear();
    this.functionModelCache = new Map();
    this.autoModelCache = new Map();
    this.pinSnapshotId = snapshotId;
  }

  #assertPinMutationCurrent(context, epoch, generation) {
    this.#syncEpoch();
    if (generation === this.cacheGeneration
      && Object.is(epoch, this.cacheEpoch)
      && Object.is(context?.snapshotId, this.pinSnapshotId)
      && analysisBindingCurrent(this.app, context?.binding)) return;
    const error = new Error('investigation-analysis-binding-changed');
    error.code = 'ANALYSIS_SNAPSHOT_STALE';
    error.stale = true;
    throw error;
  }

  #shared(key, producer, options = {}) {
    if (options.signal?.aborted) return Promise.reject(abortError(options.signal));
    const epoch = this.#syncEpoch();
    const generation = this.cacheGeneration;
    let entry = this.shared.get(key);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      entry = { controller, waiters:0, settled:false, promise:null };
      entry.promise = scheduleProducer(options, controller.signal)
        .then(() => producer(controller.signal))
        .then((value) => {
          if (controller.signal.aborted || generation !== this.cacheGeneration
            || !Object.is(epochOf(this.app), epoch)) {
            if (!controller.signal.aborted) {
              const error = abortError(null, 'Investigation epoch changed');
              error.stale = true;
              controller.abort(error);
            }
            throw abortError(controller.signal);
          }
          entry.value = value;
          entry.settled = true;
          return value;
        })
        .catch((error) => {
          if (this.shared.get(key) === entry) this.shared.delete(key);
          throw error;
        });
      this.shared.set(key, entry);
    }
    return waitShared(entry, options.signal ?? null, () => {
      if (this.shared.get(key) === entry) this.shared.delete(key);
    });
  }

  collectStrings(options = {}) {
    const epoch = this.#syncEpoch();
    this._stringScanEpochResetPending = false;
    if (this.app.stringIndex?.complete === true) return Promise.resolve(this.app.stringIndex);
    const config = budgetConfig(options, 'strings', STRING_SCAN_BUDGET);
    const profile = budgetProfileKey(config);
    return this.#shared(`strings:${epoch}:${profile}`, async (signal) => {
      // Section names are prioritization hints, not proof that other
      // regions contain no strings. Scan every positive-size payload region so a
      // complete result and its global cache cover the whole binary (#5801).
      const targets = stringTargets(this.app);
      const regions = (storeValue(this.app, 'regions') || []).filter((r) => !r?.stringMetadata && BigInt(r?.size ?? 0) > 0n);
      const hinted = new Set(targets);
      const ordered = [...targets, ...regions.filter((region) => !hinted.has(region))];
      const totalInputBytes = ordered.reduce((sum, r) => sum + Number(r?.size || 0), 0);
      const hasCustomBudget = Boolean(options?.budget?.strings || options?.budget);
      const batchConfig = hasCustomBudget
        ? { ...config, compact: true }
        : computeStringBatchBudget(totalInputBytes, config);
      const sliceIndex = Number(storeValue(this.app, 'sliceIndex') ?? -1);
      const table = new CompactStringTable();
      const cursor = createStringCursor({ regionIndex: 0, byteOffset: 0, acceptedInRegion: 0, epoch, sliceIndex });
      const res = await scanStringBatch({
        backend: this.app.backend,
        targets: ordered,
        table,
        cursor,
        batchConfig,
        signal,
        epoch,
        awaitRequest: requestWithSignal,
        isStale: () => epoch !== epochOf(this.app),
        onProgress: (p) => progress(options, { phase:'strings', region:p.region, done:p.regionIndex + (p.all ? Math.min(1, p.done / p.all) : 0), all:ordered.length }),
      });
      const rows = table.toArray();
      Object.assign(rows, {
        complete:res.complete,
        canContinue:!res.complete && cursor.regionIndex < ordered.length,
        truncated:res.truncated,
        truncationReason:res.truncationReason,
        scannedBytes:res.scannedBytes,
        scannedRegions:res.scannedRegions,
        totalRegions:res.totalRegions,
        cursor:res.cursor,
        estimatedHeapBytes:res.estimatedHeapBytes,
        epochReset:false,
        unscannedRegions:[...new Set(res.skippedRegions.map((r) => r.id))],
      });
      Object.defineProperty(rows, 'budgetProfile', { value:Object.freeze({ ...config }), enumerable:false, configurable:true });
      this._stringScanState = {
        table,
        cursor,
        ordered,
        batchConfig,
        epoch,
        sliceIndex,
        scannedBytes:res.scannedBytes,
        backendIncomplete:res.backendIncomplete,
        backendFailureReason:stringBackendFailureReason(res),
        rows,
        config,
      };
      if (epoch === epochOf(this.app) && /** @type {any} */ (rows).complete === true) this.app.stringIndex = rows;
      return rows;
    }, options);
  }

  continueStrings(options = {}) {
    const epoch = this.#syncEpoch();
    const sliceIndex = Number(storeValue(this.app, 'sliceIndex') ?? -1);
    const state = this._stringScanState;
    if (!state || isStringCursorStale(state.cursor, epoch, sliceIndex)) {
      const hadPrevious = Boolean(state) || Boolean(this._stringScanEpochResetPending);
      this._stringScanState = null;
      this._stringScanEpochResetPending = false;
      return this.collectStrings(options).then((rows) => {
        if (rows && hadPrevious) rows.epochReset = true;
        return rows;
      });
    }
    if (state.rows?.complete === true || state.rows?.canContinue === false) {
      for (const [k, entry] of this.shared) {
        if (k.startsWith('strings-continue:') && entry?.settled === true) this.shared.delete(k);
      }
      return Promise.resolve(state.rows);
    }
    const profile = budgetProfileKey(state.config);
    const seq = `${state.cursor.regionIndex}:${state.cursor.byteOffset}`;
    const sharedKey = `strings-continue:${epoch}:${profile}:${seq}`;
    for (const [k, entry] of this.shared) {
      if (k.startsWith('strings-continue:') && k !== sharedKey && entry?.settled === true) {
        this.shared.delete(k);
      }
    }
    return this.#shared(sharedKey, async (signal) => {
      const prevLen = state.table.length;
      const prevRegions = state.cursor.regionIndex;
      let res = null;
      while (state.cursor.regionIndex < state.ordered.length) {
        abortIfNeeded(signal);
        res = await scanStringBatch({
          backend: this.app.backend,
          targets: state.ordered,
          table: state.table,
          cursor: state.cursor,
          batchConfig: state.batchConfig,
          signal,
          epoch,
          awaitRequest: requestWithSignal,
          isStale: () => epoch !== epochOf(this.app),
          onProgress: (p) => progress(options, { phase:'strings', region:p.region, done:p.regionIndex + (p.all ? Math.min(1, p.done / p.all) : 0), all:state.ordered.length }),
        });
        state.scannedBytes += res.scannedBytes;
        if (res.backendIncomplete) {
          state.backendIncomplete = true;
          state.backendFailureReason ||= stringBackendFailureReason(res);
        }
        if (res.complete || state.table.length > prevLen || state.cursor.regionIndex > prevRegions) break;
      }
      if (state.table.length > prevLen) {
        state.rows.push(...state.table.sliceRows(prevLen));
      }
      if (!res) return state.rows;
      const complete = res.complete && !state.backendIncomplete;
      const canContinue = !complete && state.cursor.regionIndex < state.ordered.length;
      const backendFailure = !canContinue && state.backendIncomplete ? (state.backendFailureReason || 'backend-partial') : null;
      Object.assign(state.rows, {
        complete,
        canContinue,
        truncated:!complete,
        truncationReason:complete ? null : (backendFailure || res.truncationReason || 'input-budget'),
        scannedBytes:state.scannedBytes,
        scannedRegions:Math.min(state.cursor.regionIndex, state.ordered.length),
        totalRegions:state.ordered.length,
        cursor:{ ...state.cursor, epoch },
        estimatedHeapBytes:state.table.estimatedHeapBytes,
        epochReset:false,
        unscannedRegions:[...new Set((res?.skippedRegions || []).map((r) => r.id))],
      });
      if (epoch === epochOf(this.app) && (/** @type {any} */ (state.rows)).complete === true) this.app.stringIndex = state.rows;
      return state.rows;
    }, options).then((rows) => {
      if (rows && (rows.complete === true || rows.canContinue === false)) {
        const entry = this.shared.get(sharedKey);
        if (entry?.settled === true) this.shared.delete(sharedKey);
      }
      return rows;
    });
  }

  async discoverFunctions(options = {}) {
    this.#syncEpoch();
    const symbols = this.app.symbols;
    // REG-INVESTIGATION-MODE (tests/ux-review-51-staged-auto-analysis.test.mjs):
    // let the discovery owner check both mode and artifact for automatic scans.
    if (!symbols) return symbols;
    const complete = symbols.functionStartsComplete === true || symbols.functionDiscovery?.complete === true;
    if (complete && !options.autoWasm) return symbols;
    if (typeof this.app.ensureFunctions !== 'function') return symbols;
    const region = this.app.codeRegion?.() || execRegions(this.app)[0] || null;
    const optionsObj = {
      signal:options.signal ?? null,
      onProgress:options.onProgress,
      priority:priorityOf(options),
      budget:options.budget ?? null,
    };
    // The demand runtime treats a function as just a progress observer.
    if (options.autoWasm) return this.app.ensureFunctions(region, {
      ...optionsObj, autoWasm:true, onProgress:p => progress(options, p),
    });
    const callableOptions = Object.assign((p) => progress(options, p), optionsObj);
    return this.app.ensureFunctions(region, callableOptions);
  }

  buildProgram(options = {}) {
    const app = this.app;
    const epoch = this.#syncEpoch();
    const regions = execRegions(app);
    if (!regions.length) return Promise.resolve(null);
    const key = regions.map((r) => r.id).join('|');
    const limits = budgetConfig(options, 'program', PROGRAM_MERGE_LIMITS);
    const profile = budgetProfileKey(limits);
    // REG-INVESTIGATION-MODE (tests/ux-review-51-staged-auto-analysis.test.mjs).
    // A manual scan, even one still in flight, cannot satisfy autoWasm.
    // Otherwise HEX_ENGINE='js' can return a graph without calling WASM.
    const autoWasm = !!options.autoWasm;
    const current = () => app.program && app.programKey === key && app.program.gen === app.symbols?.gen;
    const matchesMode = program => !autoWasm || program?.__hexAutoWasm === true;
    const reusable = () => current() && matchesMode(app.program)
      && budgetProfileCovers(app.programBudgetProfile, limits) && programIndexComplete(app.program);
    if (options.cachedOnly === true) {
      abortIfNeeded(options.signal);
      return Promise.resolve(current() && matchesMode(app.program) ? app.program : null);
    }
    if (reusable()) return Promise.resolve(app.program);
    const sharedKey = `program:${autoWasm}:${epoch}:${strictInteger(app.symbols?.gen, 0)}:${key}:${profile}`;
    const settled = this.shared.get(sharedKey);
    if (settled?.settled && (!current() || !matchesMode(settled.value)
      || !programIndexComplete(app.program) || !programIndexComplete(settled.value))) {
      this.shared.delete(sharedKey);
    }
    return this.#shared(sharedKey, async (signal) => {
      // REG-DISCOVERY-REPLAY: a capped retry can still supply a partial graph.
      let partialDiscovery = null;
      try {
        await this.discoverFunctions({ ...options, signal });
      } catch (error) {
        if (!autoWasm || error?.code !== 'FUNCTION_DISCOVERY_INCOMPLETE' || !error.discovery) throw error;
        partialDiscovery = error.discovery;
      }
      abortIfNeeded(signal);
      const scans = [], failures = [];
      const scanBudget = createProgramScanBudget(regions, limits);
      for (let index = 0; index < regions.length; index++) {
        abortIfNeeded(signal);
        const region = regions[index], size = BigInt(region.size);
        const request = app.backend.scanProgram(region.id, (p) => progress(options, { phase:'program', region:region.id, done:index + (p?.all ? Math.min(1, p.done / p.all) : 0), all:regions.length }), {
          ...(autoWasm ? { autoWasm:true } : {}),
          ...scanBudget.nextRegion(size),
        });
        try {
          const scan = await requestWithSignal(request, signal);
          if (scan && !scan.cancelled) {
            scans.push(scan);
            scanBudget.consume(scan);
          } else failures.push(`${region.id}:program-scan-cancelled`);
        } catch (error) {
          if (signal.aborted || error?.code === 'AUTO_WASM_REQUIRED') throw error;
          failures.push(`${region.id}:program-scan-failed`);
        }
      }
      if (partialDiscovery || app.symbols?.functionStartsComplete !== true) failures.push('function-discovery-incomplete');
      const orderOps = autoWasm ? (await import('./auto-structure-wasm.js')).scanOrderOps : null;
      abortIfNeeded(signal);
      if (epoch !== epochOf(app)) throw Object.assign(new Error('stale investigation program'), { stale:true });
      // A concurrent manual discovery may have replaced the symbols while scanning.
      if (autoWasm && app.symbols?.functionDiscovery?.autoWasm === false
          && app.symbols.functionDiscovery !== partialDiscovery) {
        throw Object.assign(new Error('AUTO_WASM_REQUIRED: function_discovery'), { code:'AUTO_WASM_REQUIRED' });
      }
      const merged = mergeProgramScans(scans, { regions, reasons:failures, limits, autoWasm }, orderOps);
      const primary = regions.find((r) => r.section === '__text') || regions[0];
      const program = new ProgramIndex(merged, app.symbols, primary);
      if (reusable()) return app.program;
      const cachedComplete = current() && programIndexComplete(app.program);
      if (!cachedComplete || (programIndexComplete(program)
        && budgetProfileCovers(limits, app.programBudgetProfile))) {
        app.programScan = merged;
        app.programKey = key;
        app.programBudgetProfile = Object.freeze({ ...limits });
        app.program = program;
      }
      return program;
    }, options);
  }

  collectShapes(options = {}) {
    const epoch = this.#syncEpoch();
    if (!options.autoWasm && this.app.shapes) return Promise.resolve(this.app.shapes);
    const sharedKey = options.autoWasm ? `autoShapes:${epoch}` : `shapes:${epoch}`;
    const settled = this.shared.get(sharedKey);
    if (settled?.settled && (settled.value == null || settled.value.complete === false)) {
      this.shared.delete(sharedKey);
    }
    if (options.autoWasm) {
      if (!this.app.ensureAutoShapes) return Promise.resolve(null);
      return this.#shared(sharedKey, signal => this.app.ensureAutoShapes(p => progress(options, p), signal), options);
    }
    return this.#shared(sharedKey, (signal) => {
      const optionsObj = {
        signal,
        onProgress:(p) => progress(options, p),
        priority:priorityOf(options),
        budget:options.budget ?? null,
      };
      const callableOptions = Object.assign((p) => progress(options, p), optionsObj);
      return this.app.ensureShapes(callableOptions);
    }, options);
  }

  ensureMetadata(options = {}) {
    const epoch = this.#syncEpoch();
    // REG-METADATA-PATCH (tests/results-after-edit.test.mjs): the
    // class models are read again after a patch. Keyed by the epoch alone, a new
    // full analysis bound the replaced ones and always ended as stale.
    const patchVersion = this.app.patches?.version;
    const sharedKey = `metadata:${epoch}${patchVersion ? ':' + patchVersion : ''}`;
    for (const key of this.shared.keys()) if (key.startsWith('metadata:') && key !== sharedKey) this.shared.delete(key);
    const settled = this.shared.get(sharedKey);
    if (settled?.settled && (settled.value == null || settled.value.complete === false)) {
      this.shared.delete(sharedKey);
    }
    return this.#shared(sharedKey, async (signal) => {
      abortIfNeeded(signal);
      const sliceIndex = strictInteger(storeValue(this.app, 'sliceIndex'), -1);
      const work = [];
      const producerOptions = { signal, priority:priorityOf(options), budget:options.budget ?? null };
      if (typeof this.app.ensureObjc === 'function' && sliceIndex != null && sliceIndex >= 0) {
        work.push(Promise.resolve().then(() => this.app.ensureObjc(sliceIndex, producerOptions)).then((value) => ({ producer: 'objc', value })));
      }
      if (typeof this.app.ensureSwift === 'function') {
        work.push(Promise.resolve().then(() => this.app.ensureSwift(producerOptions)).then((value) => ({ producer: 'swift', value })));
      }
      const settled = await Promise.allSettled(work);
      abortIfNeeded(signal);
      if (epoch !== epochOf(this.app)) throw Object.assign(new Error('stale investigation metadata'), { stale:true });
      const regions = storeValue(this.app, 'regions') || [];
      const hasSwiftSections = Array.isArray(regions) && regions.some((r) => /^__swift5_/.test(r?.section || ''));
      const reasons = [];
      for (const s of settled) {
        if (s.status === 'rejected') {
          reasons.push(s.reason?.message || 'metadata-producer-failure');
        } else {
          const { producer, value } = s.value;
          if (producer === 'swift' && value == null && hasSwiftSections) {
            reasons.push('swift-metadata-unavailable');
          } else if (value && typeof value === 'object' &&
              (typeof value.coverage?.complete === 'boolean' ? value.coverage.complete : value.complete) === false) {
            // REG-SWIFT-COVERAGE (tests/swift-metadata-coverage.test.mjs): ask
            // whether the stored records were read, not whether every witness
            // table could be proven. A model without that answer stays strict.
            reasons.push(`${producer}-metadata-incomplete`);
          }
        }
      }
      const complete = reasons.length === 0;
      return {
        fields:this.app.fields,
        objc:this.app.objcModel,
        swift:this.app.swiftModel,
        complete,
        reasons,
      };
    }, options);
  }

  #ensureClassOwnerEvidence(options) {
    const app = this.app;
    const epoch = this.#syncEpoch();
    const inputs = classOwnerInputs(app);
    // REG-QUERY-STRICT (tests/wasm-query-service.test.mjs). Owners read for a
    // manual view may come from the JavaScript scanner, so read them again.
    const { autoWasm = false } = options;
    const warm = (autoWasm && options.includeCxxRtti !== false ? null : app.v6Workbench?.getCxxRtti?.())
      ?? app.autoReport?.report?.wasmAnalysis?.cxxRtti ?? null;
    // Opting out of recovery must not discard already-published owner evidence.
    // Do not make a disabled recovery a new completeness requirement.
    if (options.includeCxxRtti === false) {
      return Promise.resolve(hasClassOwnerEntries(warm) ? { rtti:warm, reason:null, inputs } : null);
    }
    const warmPartial = warm?.truncated === true || warm?.completeness === 'partial';
    if (hasClassOwnerEntries(warm) && !warmPartial) {
      return Promise.resolve({ rtti:warm, reason:null, inputs });
    }
    const canRecover = (Array.isArray(inputs.regions) && inputs.regions.length > 0 && app.backend?.file)
      || app.dataSections?.length > 0 || app.dataBytes instanceof Uint8Array || app.textConstBytes instanceof Uint8Array;
    if (!canRecover) return Promise.resolve({ rtti:warm, reason:warmPartial ? 'cxx-rtti-budget-limited' : null, inputs:null });
    const previous = this.cxxInputKey;
    if (!classOwnerInputsMatch(previous, inputs)) {
      if (previous) {
        const entry = this.shared.get(`cxx-rtti:${epoch}:${this.cxxInputRevision}:${autoWasm}`);
        if (!entry?.settled) entry?.controller.abort(abortError(null, 'C++ metadata inputs changed'));
        this.shared.delete(`cxx-rtti:${epoch}:${this.cxxInputRevision}:${autoWasm}`);
      }
      this.cxxInputKey = inputs;
      this.cxxInputRevision++;
    }
    const key = `cxx-rtti:${epoch}:${this.cxxInputRevision}:${autoWasm}`;
    return this.#shared(key, (signal) => collectInvestigationRtti(app, { signal, symbols:inputs.symbols, autoWasm }), options)
      .then(({ rtti, truncated, unavailable }) => ({
        rtti:hasClassOwnerEntries(rtti) ? rtti : warm ?? rtti,
        reason:truncated || (!hasClassOwnerEntries(rtti) && warmPartial) ? 'cxx-rtti-budget-limited' : unavailable ? 'cxx-rtti-unavailable' : null,
        inputs,
      }))
      .catch((error) => {
        if (options.signal?.aborted || error?.name === 'AbortError' || error?.stale || error?.code === 'AUTO_WASM_REQUIRED') throw error;
        recordFallback('investigation-service:cxx-rtti-producer');
        return { rtti:warm, reason:'cxx-rtti-unavailable', inputs };
      });
  }

  #addressAwareAnalyzer(signal, sharedModelCache = null, autoVerify = false) {
    const cache = new Map();
    const LRU_LIMIT = 256;
    const isCacheableOptions = (options) => {
      if (options == null) return true;
      if (typeof options !== 'object') return false;
      for (const k of Object.keys(options)) {
        if (k !== 'signal' && k !== 'perFunctionBudgetMs' && k !== 'yieldBetweenFunctions' && k !== 'useWorker') {
          return false;
        }
      }
      return true;
    };
    const modelCacheKey = (regionId, address, end) => {
      const ta = typeof address;
      if (ta !== 'bigint' && ta !== 'number' && ta !== 'string') return null;
      const te = typeof end;
      if (end != null && te !== 'bigint' && te !== 'number' && te !== 'string') return null;
      return `${regionId}:${ta}:${String(address)}:${end == null ? 'null' : `${te}:${String(end)}`}`;
    };
    const analyzerFor = (region) => {
      if (!cache.has(region.id)) cache.set(region.id, makePinpointAnalyzer(this.app, region, signal, undefined, { autoVerify }));
      return cache.get(region.id);
    };
    const fn = async (address, end, options = {}) => {
      abortIfNeeded(signal);
      abortIfNeeded(options?.signal);
      const region = regionForAddress(this.app, address) || this.app.codeRegion?.();
      if (!region) return null;
      const key = sharedModelCache && isCacheableOptions(options)
        ? modelCacheKey(region.id, address, end)
        : null;
      if (key != null && sharedModelCache.has(key)) {
        const hit = sharedModelCache.get(key);
        sharedModelCache.delete(key);
        sharedModelCache.set(key, hit);
        return hit;
      }
      const analyzer = analyzerFor(region);
      const model = analyzer ? await analyzer(address, end, options) : null;
      if (key != null && model != null) {
        if (sharedModelCache.size >= LRU_LIMIT) {
          const oldest = sharedModelCache.keys().next().value;
          if (oldest !== undefined) sharedModelCache.delete(oldest);
        }
        sharedModelCache.set(key, model);
      }
      return model;
    };
    // #10138: use the requested address's region. A cached model, including
    // one from a previous goal, needs neither a worker nor a startup wait.
    pinpointWorkerStartup.set(fn, (address, end, options) => {
      abortIfNeeded(signal);
      const region = regionForAddress(this.app, address) || this.app.codeRegion?.();
      if (!region) return;
      const key = sharedModelCache && isCacheableOptions(options)
        ? modelCacheKey(region.id, address, end) : null;
      if (key != null && sharedModelCache.has(key)) return;
      return analyzerFor(region)?.prepareWorker?.(address, end, options);
    });
    fn.dispose = () => {
      for (const analyzer of cache.values()) {
        try { analyzer?.dispose?.(); } catch { recordFallback('investigation-service:catch_L752'); /* best-effort cleanup */ }
      }
      cache.clear();
    };
    return fn;
  }

  #globalAccessScanner(signal, autoWasm = false) {
    return async (list, options = {}) => {
      const offsets = (list || []).map((item) => ({ offset:item.offset, size:item.size || 0 }));
      const merged = new Map();
      if (!offsets.length) return merged;
      const optSignal = options?.signal || null;
      const controller = (signal && optSignal && signal !== optSignal) ? new AbortController() : null;
      const activeSignal = controller ? controller.signal : (optSignal || signal || null);
      const onOuterAbort = () => controller?.abort(signal?.reason);
      const onInnerAbort = () => controller?.abort(optSignal?.reason);
      if (controller) {
        if (signal.aborted) controller.abort(signal.reason);
        else if (optSignal.aborted) controller.abort(optSignal.reason);
        else {
          signal.addEventListener('abort', onOuterAbort, { once: true });
          optSignal.addEventListener('abort', onInnerAbort, { once: true });
        }
      }
      try {
        for (const region of execRegions(this.app)) {
          abortIfNeeded(activeSignal);
          const request = this.app.backend.fieldAccessMany(region.id, offsets, autoWasm, true);
          const result = await requestWithSignal(request, activeSignal);
          for (const [key, rows] of result || []) {
            const current = merged.get(key) || [];
            // The automatic packet projection already owns a fresh array
            // and binds its region. Custom scanners may still return bare rows.
            if (autoWasm && takeRegionFieldRows(rows, region.id)) {
              if (!current.length) { merged.set(key, rows); continue; }
              for (const row of rows) current.push(row);
            } else for (const row of rows || []) current.push({ ...row, regionId:region.id });
            merged.set(key, current);
          }
        }
        return merged;
      } finally {
        if (controller) {
          signal.removeEventListener('abort', onOuterAbort);
          optSignal.removeEventListener('abort', onInnerAbort);
        }
      }
    };
  }

  async prepareGoal(goal, options = {}) {
    abortIfNeeded(options.signal);
    options = { ...options, autoWasm:options.autoWasm ?? this.#automatic() };
    const epoch = this.#syncEpoch();
    const sliceIndex = strictInteger(storeValue(this.app, 'sliceIndex'), -1);
    const shapeNeeded = needsShapeEvidence(goal);
    const query = goal?.query;
    const backend = this.app.backend;
    const file = backend?.file;
    const stringsP = this.collectStrings({
      // REG-OVERVIEW-STRING-WINDOW (investigation-metadata-readiness.test.mjs):
      // the explicit whole-file command stopped at 1/15 on bainary-test.
      // Request the same bounded continuation as phrase searches before ranking.
      ...options, completeScan:!options.budget && (goal?.id !== 'overview' || options.completeScan === true
        || (options.completeScan == null && smallText(this.app))),
    }).then((rows) => {
      // Only manual phrases may supplement a still-partial index with
      // query-local labels. Explicit caller budgets exclude that extra work.
      if (query?.userPhrase !== true || !query?.entity?.terms?.length || options.budget
        || !file || typeof backend.readAt !== 'function') return rows;
      const checkCurrent = () => {
        abortIfNeeded(options.signal);
        if (epoch !== this.#syncEpoch() || file !== backend.file
          || sliceIndex !== strictInteger(storeValue(this.app, 'sliceIndex'), -1)) {
          throw Object.assign(new Error('investigation-analysis-binding-changed'), {
            code:'ANALYSIS_SNAPSHOT_STALE', stale:true,
          });
        }
      };
      const cursor = rows.cursor;
      const state = this._stringScanState;
      const covered = new Map();
      if (rows.truncationReason === 'input-budget' && cursor && state?.rows === rows
        && !state.backendIncomplete) {
        for (const region of state.ordered.slice(0, cursor.regionIndex)) {
          covered.set(region, BigInt(region.size));
        }
        const pending = state.ordered[cursor.regionIndex];
        if (pending && cursor.byteOffset > 0) covered.set(pending, BigInt(cursor.byteOffset));
      }
      return searchInvestigationStrings({
        covered, goal, rows, regions:storeValue(this.app, 'regions'), scoreTexts:options.scoreTexts ?? null,
        endian:backend.platformInfo?.capability?.endianness,
        read:(addr, length) => requestWithSignal(backend.readAt(addr, length, false), options.signal),
        checkCurrent,
      });
    });
    const shapesP = shapeNeeded ? this.collectShapes(options) : Promise.resolve(null);
    const metadataP = shapeNeeded ? this.ensureMetadata(options) : Promise.resolve(null);
    // REG-QUESTION-OWNERS (tests/investigation-metadata-readiness.test.mjs):
    // reading 10,924 owners waited for every call edge on bainary-test.
    // A shared producer announces its symbol binding before it scans. Cached
    // graphs and other producers can go straight through the completion path.
    let earlyOwners = null;
    options.onProgramBound = () => {
      if (earlyOwners || options.signal?.aborted || epoch !== epochOf(this.app)) return;
      const inputs = classOwnerInputs(this.app);
      if (inputs.sliceIndex !== sliceIndex) return;
      const result = this.#ensureClassOwnerEvidence(options);
      // The graph may fail first. Observe this failure immediately and still
      // propagate it to the consumer of the same symbol generation below.
      earlyOwners = { inputs, result:Promise.allSettled([result]) };
    };
    const programP = metadataP.then(() => this.buildProgram(options));
    const cryptoScanP = typeof this.app.ensureCryptoScan === 'function'
      ? this.app.ensureCryptoScan(options.autoWasm).catch(error => {
        if (options.autoWasm) throw error;
        return null;
      })
      : Promise.resolve(null);
    const cxxEvidenceP = programP.then(async () => {
      // ensureCurrentProgram may have retried after symbols changed.
      if (!earlyOwners || !classOwnerInputsMatch(earlyOwners.inputs, classOwnerInputs(this.app))) {
        return this.#ensureClassOwnerEvidence(options);
      }
      const [owners] = await earlyOwners.result;
      if (owners.status === 'rejected') throw owners.reason;
      return owners.value;
    });
    // REG-QUESTION-START (tests/investigation-metadata-readiness.test.mjs):
    // the first phrase on bainary-test waited for the class table before
    // reading referenced texts. Only the graph and strings are needed here.
    const evidenceP = Promise.all([stringsP, programP]).then(([rows, program]) => {
      abortIfNeeded(options.signal);
      return sharedEvidenceStrings({ rows, program, automatic:options.autoWasm === true,
        arm64:/^arm64(?:e)?$/i.test(analysisArchitecture(this.app) ?? ''),
        read:typeof backend?.readAt === 'function'
          ? (address, length) => requestWithSignal(backend.readAt(address, length, false), options.signal) : null,
        check:() => abortIfNeeded(options.signal) });
    });
    // #2502–2522: keep the independent producers together. The derived
    // text view runs alongside them and consumes the same rows and program.
    const producersP = Promise.all([stringsP, programP, shapesP, cryptoScanP, metadataP, cxxEvidenceP]);
    const [[strings, program, shapes, cryptoScan, collected, cxxEvidence], usedStrings] =
      await Promise.all([producersP, evidenceP]);
    abortIfNeeded(options.signal);
    // "Widget" needs no metadata scan. Sample its fields with the other
    // bindings, after discovery can publish a new index. Changes while
    // taking the snapshot still invalidate the question.
    const metadata = shapeNeeded ? collected : { fields:this.app.fields };
    if (epoch !== this.#syncEpoch() || sliceIndex !== strictInteger(storeValue(this.app, 'sliceIndex'), -1)) {
      throw Object.assign(new Error('investigation-analysis-binding-changed'), { code:'ANALYSIS_SNAPSHOT_STALE', stale:true });
    }
    const binding = captureAnalysisBinding(this.app, {
      program, shapes, fields:metadata?.fields ?? this.app.fields, cxxRttiInput:cxxEvidence?.inputs,
    });
    const queryOptions = { signal:options.signal, priority:priorityOf(options), budget:options.budget ?? null };
    const snapshot = await this.app.analysisQueries.snapshot(queryOptions);
    abortIfNeeded(options.signal);
    this.#syncEpoch();
    assertAnalysisBinding(this.app, binding);
    const context = {
      snapshot,
      snapshotId:snapshot.snapshotId,
      strings,
      evidenceStrings:options.autoWasm === true ? packetRows(usedStrings) : usedStrings,
      program:binding.program,
      shapes:binding.shapes,
      cryptoScan,
      symbols:binding.symbols,
      fields:binding.fields,
      cxxFields:binding.cxxFields,
      cxxRevision:binding.cxxRevision,
      cxxRtti:cxxEvidence?.rtti ?? null,
      cxxEvidence,
      region:binding.region,
      metadata,
      goal,
      binding,
    };
    context.completeness = completenessFor(context);
    return Object.freeze(context);
  }

  // REG-QUERY-STRICT (tests/wasm-query-service.test.mjs). On ARM64 a question is
  // answered by the engine or not at all: AUTO_WASM_REQUIRED names the missing
  // step. Only the explicit JavaScript mode keeps the manual matcher.
  #automatic() {
    return /^arm64(?:e)?$/i.test(analysisArchitecture(this.app) ?? '') && getEngineMode() !== 'js';
  }

  // The overview makes room for a question that a person waits for.
  investigate(goal, options = {}) {
    const answer = () => this.#investigate(goal, options);
    return priorityOf(options) === 'background' ? answer() : this.#questions.run(answer);
  }

  /** Resolves when no question that a person waits for is running. */
  questionsIdle(signal = null) { return this.#questions.idle(signal); }

  async #investigate(goal, options) {
    this.#syncEpoch();
    const automatic = this.#automatic();
    if (automatic) {
      const { assertAutoEngine } = await import('./auto-control-wasm.js');
      const { requestTextScores } = await import('./auto-query.js');
      assertAutoEngine();
      options = { ...options, autoWasm:true, scoreTexts:requestTextScores(goal) };
    }
    const context = await this.prepareGoal(goal, options);
    const epoch = this.#syncEpoch();
    const generation = this.cacheGeneration;
    assertAnalysisBinding(this.app, context.binding);
    const rankingLimit = effectiveRankingLimit(options);
    let operationCode = null;
    if (context.program && ['set','update','check'].includes(goal.query?.fixedOperation)) {
      try {
        const input = await this.#fileBackedCodeInput(options.signal, goal.id === 'level' || goal.id === 'score', automatic);
        if (/^arm64(?:e)?$/i.test(input.architecture ?? '') && input.codeBytes && input.textVa != null) {
          operationCode = { bytes:input.codeBytes, textVa:input.textVa };
        }
      } catch (error) {
        abortIfNeeded(options.signal);
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'AUTO_WASM_REQUIRED') throw error;
        recordFallback('investigation:bounded-operation-input');
      }
      this.#syncEpoch();
      assertAnalysisBinding(this.app, context.binding);
    }
    progress(options, { phase:'shapes', done:0, all:1 });
    let stateKeys = null, countdowns = null, fieldLabels = null, valueForms = null, stateFailed = false, stateComplete = true;
    const stateSources = [];
    let stateCuts = 0;
    // A restore query needs input provenance, which a field write is not.
    // REG-STATE-KEY-COLD-READ (tests/investigation-metadata-readiness.test.mjs):
    // an image without a data or bss section must not cost a read of its code.
    if (context.program && goal.persistenceDirection !== 'input' && await this.#hasSharedState()) {
      try {
        const input = await this.#fileBackedCodeInput(options.signal, goal.id === 'level' || goal.id === 'score', automatic);
        const quantities = quantitiesOf(goal);
        const amounts = quantities.length > 0 || asksForAmount(goal);
        // Both scans mostly wait for workers, so let them share those.
        const labels = amounts ? this.#stateEvidence(context, options, 'labels', input, automatic) : null;
        labels?.catch(() => {});
        stateKeys = await this.#stateEvidence(context, options, 'keys', input, automatic);
        stateSources.push(stateKeys);
        if (labels) {
          progress(options, { phase:'shapes', done:1, all:2 });
          const index = await labels;
          const cut = { any:false };
          if (quantities.length) fieldLabels = await index?.rank(quantities, options.signal, cut) ?? null;
          valueForms = await index?.leads(quantities, options.signal, cut, fieldLabels) ?? null;
          // REG-MEMBER-ADDRESS: keys without an index of the labels are half the evidence.
          if (index ? cut.any || !index.complete : stateKeys) stateComplete = false;
          stateSources.push(index);
          stateCuts = Number(cut.any);
        }
        if (goal.expects?.countdown) {
          countdowns = await this.#stateEvidence(context, options, 'countdowns', input, automatic);
          stateSources.push(countdowns);
        }
      } catch (error) {
        abortIfNeeded(options.signal);
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'AUTO_WASM_REQUIRED') throw error;
        recordFallback('investigation:state-keys');
        stateFailed = true;
      }
      this.#syncEpoch();
      assertAnalysisBinding(this.app, context.binding);
    }
    progress(options, { phase:'goals', done:0, all:1 });
    /** @type {{candidates:any[], matchedStrings:any[], notes:string[], total?:number,
     *   semanticCandidates?:any[], leadSampling?:object, coverageGaps?:object, matchedStringsComplete?:boolean}} */
    let ranked;
    // The later steps of an automatic request match names against this copy.
    let pinGoal = goal, engine = null;
    const { program, symbols } = automatic
      ? (engine = await import('./auto-query.js')).queryIndices(context) : context;
    const input = {
      goal,
      strings:evidenceRows(context),
      program,
      symbols,
      region:context.region,
      limit:rankingLimit,
      vendors:vendorsOf(context.fields, { autoWasm:automatic }),
      cryptoConstants:context.cryptoScan?.constants || null,
      classOwners:context.cxxRtti?.byFunction ?? null,
      shapes:context.shapes,
      operationCode,
      stateKeys,
      countdowns,
      fieldLabels,
      valueForms,
    };
    if (automatic) {
      const paced = await paceSteps(rankRequestSteps(input), { isCancelled:() => !!options.signal?.aborted });
      abortIfNeeded(options.signal);
      this.#syncEpoch();
      assertAnalysisBinding(this.app, context.binding);
      ({ goal:pinGoal, ranked } = paced.value);
    } else ranked = rankCandidates(input);
    if (stateFailed) ranked.notes.push('state-keys-failed');
    else if (!stateComplete || stateKeys?.complete === false || countdowns?.complete === false) {
      ranked.notes.push('state-keys-partial');
      ranked.coverageGaps = { storedValues:storedValueGaps(stateSources, stateCuts) };
    }
    if (context.evidenceStrings?.leftOut > 0) ranked.coverageGaps = { ...ranked.coverageGaps, longTexts:context.evidenceStrings.leftOut };
    if (context.program && (goal?.id === 'level' || goal?.id === 'score')) {
      try {
        const input = await this.#fileBackedCodeInput(options.signal, true, automatic);
        const observations = await numericObservations(input, program, options.signal, goal.id === 'score', automatic);
        if (observations) {
          const details = goal.id === 'level' ? observations.anchors : observations.sources;
          ranked = withNumericLeads(ranked, goal, details, rankingLimit, context.symbols);
        }
      } catch (error) {
        abortIfNeeded(options.signal);
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'AUTO_WASM_REQUIRED') throw error;
        recordFallback('investigation:threshold-shape-failed');
        ranked.notes.push('threshold-shape-failed');
      }
      this.#syncEpoch();
      assertAnalysisBinding(this.app, context.binding);
    }
    if (operationCode && goal.query?.fixedOperation === 'check') {
      const details = automatic ? engine.stateChecks(operationCode, program, symbols, ranked.candidates)
        : manualStateChecks(operationCode, context, ranked.candidates);
      if (details.length) {
        const semanticCandidates = ranked.semanticCandidates ?? ranked.candidates.filter(c=>!c.structuralOnly);
        const existing = new Set(ranked.candidates.map(c=>c.addr));
        const structuralChecks = details.filter(d=>!existing.has(d.addr)).map(detail=>({
          addr:detail.addr, firstSite:detail.site, name:context.symbols?.nameAt?.(detail.addr)??null,
          score:CONDITIONED_CHECK_PRIORITY, confidence:0, stars:0, structuralOnly:true,
          reasons:[{code:'conditioned-state-check',detail,points:0,kind:'inference'}],
        }));
        ranked={...ranked,semanticCandidates,total:ranked.total+structuralChecks.length,
          candidates:[...ranked.candidates,...structuralChecks].sort((a,b)=>b.score-a.score) };
      }
    }
    const semanticCandidates = ranked.semanticCandidates ?? ranked.candidates;
    abortIfNeeded(options.signal);
    this.#syncPinSnapshot(context.snapshotId);
    // Pin cache identity must encode the goal tuple without delimiter
    // ambiguity: raw `:`-joined keys collide across distinct (id, text)
    // pairs (e.g. {id:'a:b',text:'c'} vs {id:'a',text:'b:c'}), which let
    // one goal's pinpoint result be reused as another's (#5610). A
    // length-prefixed encoding makes the tuple decode unambiguously.
    const cacheKey = pinCacheKey(context.snapshotId, goal);
    const request = pinRequestIdentity(context, goal, options, rankingLimit);
    const cached = this.pinCache.get(cacheKey) || null;
    const cachedIdentity = this.pinRequestIdentityCache.get(cacheKey) || null;
    let pin = cached && pinRequestMatches(cachedIdentity, request) ? cached : null;
    // Existing pinpoint solvers have no persisted-input-to-applied-state
    // proof contract. Keep these rows navigable, but do not promote a
    // display, preview, or unrelated writer to a verified restoration.
    if (goal.persistenceDirection === 'input') pin = null;
    if (!pin && goal.persistenceDirection !== 'input') {
      const analyzer = this.#addressAwareAnalyzer(options.signal || null,
        automatic ? this.autoModelCache : this.functionModelCache, automatic);
      const common = {
        goal:pinGoal,
        fields:context.fields,
        cxxFields:context.cxxFields,
        wasmAnalysis:/** @type {any} */ (context).wasmAnalysis || null,
        cxxRtti:context.cxxRtti ?? null,
        binaryContextPreference:true,
        shapes:context.shapes,
        program,
        symbols,
        strings:evidenceRows(context),
        region:context.region,
        map:null,
        textAt:stringLookup(evidenceRows(context) || []),
        signal:options.signal || null,
        analyze:analyzer,
        scanAccess:this.#globalAccessScanner(options.signal || null, automatic),
        budget:{ left:boundedBudget(options?.budget?.pinpoint, 48) },
        perFunctionBudgetMs:effectivePerFunctionBudgetMs(options),
        ...(automatic && engine.pinOptions(context, program, ranked, analyzer)),
        limit:12,
        onProgress:(value) => progress(options, { phase:'pinpoint', ...value }),
      };
      let candidate = null;
      // REG-INDIVIDUAL-SHARED-BUDGET (tests/phase7/issue-5284-pin-cache-request-identity.test.mjs):
      // A dense field pass exhausted all 48 checks. With ranked functions,
      // save up to one four-candidate round for each remaining phase.
      const share = Math.min(4, semanticCandidates.length, Math.floor(common.budget.left / 3));
      // A step that failed is not a value that was looked for and not found. Say
      // so, and look again next time instead of keeping the empty answer.
      let pinFailed = false;
      const attempt = async (fn, reserve = 0) => {
        abortIfNeeded(options.signal);
        common.budget.left -= reserve;
        try { return await fn(); }
        catch (error) { if (options.signal?.aborted || error?.code === 'AUTO_WASM_REQUIRED') throw error; pinFailed = true; recordFallback('investigation:pinpoint-failed'); return null; }
        finally { common.budget.left += reserve; }
      };
      try {
        if (context.fields?.classCount || context.cxxFields?.fieldCount) candidate = await attempt(() => pinpointField(common), 2 * share);
        const field = candidate;
        abortIfNeeded(options.signal);
        const undecided = (value) => !value?.top || verdictRank(value.verdict) <= verdictRank(VERDICT.AMBIGUOUS);
        if (undecided(candidate) && (semanticCandidates.length || context.shapes?.size)) {
          const location = await attempt(() => pinpointLocation({ ...common, ranked:semanticCandidates }), share);
          if (beats(location, candidate)) candidate = location;
        }
        abortIfNeeded(options.signal);
        if (undecided(candidate) && (semanticCandidates.length || common.cxxRtti?.classes?.length)) {
          const fn = await attempt(() => pinpointFunction({ ...common, ranked:semanticCandidates,
            ...(automatic && { stringsByFunc:engine.stringsByFunction(program, evidenceRows(context)) }) }));
          candidate = pickWithFunction(beats, fn, field, candidate);
        }
        if (automatic) candidate = preferSavedValue(candidate, pinGoal, semanticCandidates, { stateKeys, countdowns }, symbols);
      } finally {
        analyzer.dispose?.();
      }
      // A cached answer must not keep the engine's name tables alive.
      pin = candidate && { ...candidate, goal };
      if (pinFailed) ranked.notes.push('pinpoint-failed');
      if (!options.signal?.aborted && !pinFailed) {
        this.#assertPinMutationCurrent(context, epoch, generation);
        if (this.pinCache.size >= 128) {
          const oldestKey = this.pinCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.pinCache.delete(oldestKey);
            this.pinRequestIdentityCache.delete(oldestKey);
          }
        }
        this.pinCache.set(cacheKey, pin);
        this.pinRequestIdentityCache.set(cacheKey, request);
      }
    }
    await this.app.analysisQueries.binaryInfo(context.snapshot, {
      signal:options.signal,
      priority:priorityOf(options),
      budget:options.budget ?? null,
    });
    try {
      const storeCandidates = Array.isArray(pin?.candidates) && pin.candidates.length
        ? pin.candidates
        : semanticCandidates;
      if (storeCandidates.length && this.app?.pinpointEvidence) {
        recordPinpointEvidence(this.app, {
          goal,
          query: String(goal?.ja || goal?.en || goal?.text || goal?.id || ''),
          epoch,
          candidates: storeCandidates,
        });
      }
    } catch { recordFallback('investigation-service:catch_L946'); /* best-effort evidence store sync */ }
    abortIfNeeded(options.signal);
    this.#syncEpoch();
    assertAnalysisBinding(this.app, context.binding);
    const typedRanked = typedRankedCandidates(ranked, context);
    return Object.freeze({
      snapshotId:context.snapshotId,
      snapshot:context.snapshot,
      // Scan completeness is about the evidence the confirmed matches come
      // from. The bounded shape-only lead sample is reported separately: it is
      // deliberate, resumable by nothing, and never proof of purpose, so it
      // must not mark the scan partial or offer a "continue" action.
      completeness:context.completeness,
      leadSampling:ranked.leadSampling ?? null,
      ranked:typedRanked,
      candidates:typedRanked.candidates,
      pin,
      context,
    });
  }

  async overview(options = {}) {
    const { assertAutoEngine } = await import('./auto-control-wasm.js');
    assertAutoEngine();
    const goal = { id:'overview', expects:{ numeric:true, store:true, call:true, compare:true } };
    // REG-QUESTION-START (tests/question-first.test.mjs): the background
    // overview published shapes mid-question on the first "Widget" search,
    // invalidating the snapshot and forcing the UI to run the search again.
    // Wait before starting any producers that the question might later join.
    if (priorityOf(options) === 'background') {
      await this.questionsIdle(options.signal);
      abortIfNeeded(options.signal);
    }
    const context = await this.prepareGoal(goal, { ...options, includeCxxRtti:false, autoWasm:true });
    const { queryIndices } = await import('./auto-query.js');
    const { program, symbols } = queryIndices(context);
    const turn = () => this.questionsIdle(options.signal ?? null);
    await turn();
    let recognition = null;
    try {
      recognition = await this.app.ensureRecognition({
        autoWasm:true, signal:options.signal,
        priority:priorityOf(options),
        budget:options.budget ?? null,
        maxFunctions:350000,
        knowledgeLimit:512,
      });
    } catch (error) { if (options.signal?.aborted || error?.code === 'AUTO_WASM_REQUIRED') throw error; }
    await nextTurn();
    await turn();
    abortIfNeeded(options.signal);
    this.#syncPinSnapshot(context.snapshotId);
    const sliceInfo = this.app.currentSlice?.()?.info || null;
    const fileKey = fileBackedInputKey(this.app);
    const wasmInputs = await buildWasmAnalysisInputs(this.app, {
      captureFileProjection:true,
      autoWasm:true,
      region:context.region,
      program,
      symbols,
      signal:options.signal || null,
    });
    abortIfNeeded(options.signal);
    assertAnalysisBinding(this.app, context.binding, wasmInputs);
    let stateKeys = null;
    /** @type {Map<string, any[]>} */
    const fieldLabels = new Map(), valueForms = new Map();
    let forms = [];
    const stateNotes = [];
    const coverageGaps = {};
    if (context.program) {
      try {
        const input = await this.#fileBackedCodeInput(options.signal, true, true, {
          key:fileKey, input:wasmInputs.fileProjection,
        });
        assertAnalysisBinding(this.app, context.binding, input);
        stateKeys = await this.#stateEvidence({ ...context, symbols }, options, 'keys', input, true);
        const index = await this.#stateEvidence({ ...context, symbols }, options, 'labels', input, true);
        let cuts = 0;
        if (index) for (const goal of GOALS) {
          const quantities = quantitiesOf(goal);
          if (!quantities.length) continue;
          const cut = { any:false };
          fieldLabels.set(goal.id, await index.rank(quantities, options.signal, cut));
          valueForms.set(goal.id, await index.leads(quantities, options.signal, cut, fieldLabels.get(goal.id)));
          if (cut.any) ++cuts;
        }
        forms = index?.shapes ?? [];
        if (stateKeys?.complete === false || (index ? cuts || !index.complete : stateKeys)) {
          stateNotes.push('state-keys-partial');
          coverageGaps.storedValues = storedValueGaps([stateKeys, index], cuts);
        }
      } catch (error) {
        abortIfNeeded(options.signal);
        if (error?.code === 'ANALYSIS_SNAPSHOT_STALE' || error?.code === 'AUTO_WASM_REQUIRED') throw error;
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
        recordFallback('investigation:state-keys');
        stateNotes.push('state-keys-failed');
      }
    }
    const overviewAnalyzer = this.#addressAwareAnalyzer(options.signal || null, new Map(), true);
    // Before the budget of one function starts, never within it.
    const startup = pinpointWorkerStartup.get(overviewAnalyzer);
    pinpointWorkerStartup.set(overviewAnalyzer, async (...args) => { await turn(); return startup(...args); });
    let report;
    try {
      report = await autoAnalyze({
        strings:evidenceRows(context),
        program,
        symbols,
        region:context.region,
        fields:context.fields,
        cxxFields:context.cxxFields,
        shapes:context.shapes,
        stateKeys,
        fieldLabels,
        valueForms,
        cryptoScan:context.cryptoScan || null,
        recognition,
        image:wasmInputs.image ?? this.app.image ?? this.app.backend?.image ?? null,
        dataSections:wasmInputs.dataSections ?? (Array.isArray(this.app.dataSections) ? this.app.dataSections : null),
        objcModel:context.metadata?.objc ?? this.app.objcModel ?? null,
        swiftModel:context.metadata?.swift ?? this.app.swiftModel ?? null,
        codeBytes:wasmInputs.codeBytes ?? this.app.codeBytes ?? null,
        dataBytes:this.app.dataBytes ?? null,
        textConstBytes:this.app.textConstBytes ?? null,
        textConstVa:this.app.textConstVa ?? null,
        dataVa:this.app.dataVa ?? null,
        imageBase:wasmInputs.imageBase ?? this.app.imageBase ?? this.app.image?.imageBase ?? sliceInfo?.textVM ?? null,
        textVa:wasmInputs.textVa ?? undefined,
        textLo:wasmInputs.textLo ?? undefined,
        textHi:wasmInputs.textHi ?? undefined,
        apisByFunc:wasmInputs.apisByFunc ?? undefined,
        pointerFormat:wasmInputs?.pointerFormat ?? undefined,
        architecture:wasmInputs.architecture || storeValue(this.app, 'architecture') || this.app.currentSlice?.()?.capability?.architecture || sliceInfo?.architecture || null,
        analyze:overviewAnalyzer,
        scanAccess:this.#globalAccessScanner(options.signal || null, true),
        isCancelled:() => !!options.signal?.aborted,
        turn,
        onProgress:(value) => progress(options, value),
      });
    } finally {
      overviewAnalyzer.dispose?.();
    }
    abortIfNeeded(options.signal);
    report.notes.push(...stateNotes);
    // Scans that support the main analysis, each with what it left out.
    if (wasmInputs.codeBytes?.length === MAX_CODE_BYTES) {
      const rest = codeBehind(this.app, wasmInputs.textVa, MAX_CODE_BYTES);
      if (rest > 0) coverageGaps.numericCodeBytes = rest;
    }
    const tables = context.metadata?.swift?.coverage?.witnessTablesSkipped;
    if (tables > 0) coverageGaps.swiftWitnessTables = tables;
    if (context.evidenceStrings?.leftOut > 0) coverageGaps.longTexts = context.evidenceStrings.leftOut;
    if (Object.keys(coverageGaps).length) report.coverageGaps = coverageGaps;
    if (context.program && /^arm64(?:e)?$/i.test(wasmInputs.architecture ?? '')) {
      try {
        const input = await this.#fileBackedCodeInput(options.signal, true, true, {
          key:fileKey, input:wasmInputs.fileProjection,
        });
        assertAnalysisBinding(this.app, context.binding, input);
        report.structuralLeads = await overviewStructuralLeads(input, program, options.signal, forms);
      } catch (error) {
        abortIfNeeded(options.signal);
        if (error?.code === 'ANALYSIS_SNAPSHOT_STALE' || error?.code === 'AUTO_WASM_REQUIRED') throw error;
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
        recordFallback('investigation:threshold-shape-failed');
        report.notes.push('threshold-shape-failed');
      }
    }
    await this.app.analysisQueries.binaryInfo(context.snapshot, {
      signal:options.signal,
      priority:priorityOf(options),
      budget:options.budget ?? null,
    });
    abortIfNeeded(options.signal);
    this.#syncEpoch();
    assertAnalysisBinding(this.app, context.binding);
    report.snapshotId = context.snapshotId;
    report.completeness = context.completeness;
    return Object.freeze({ snapshotId:context.snapshotId, snapshot:context.snapshot, completeness:context.completeness, report, context });
  }

  /**
   * WO-4 Stage B (L7): Exports serializable investigation checkpoint state.
   */
  exportCheckpoint() {
    return {
      schemaVersion: 1,
      structuralCheckpoint: this._structuralCheckpoint ? structuredClone(this._structuralCheckpoint) : null,
      lastCost: this._lastInvestigationCost ?? null,
    };
  }

  /**
   * WO-4 Stage B (L7): Restores serializable investigation checkpoint state.
   */
  importCheckpoint(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    this._structuralCheckpoint = snapshot.structuralCheckpoint
      ? structuredClone(snapshot.structuralCheckpoint)
      : null;
    if (snapshot.lastCost != null) {
      this._lastInvestigationCost = snapshot.lastCost;
    }
    return true;
  }
}

export function investigationServiceFor(app) {
  if (!app) throw new TypeError('investigation-app-required');
  let service = SERVICES.get(app);
  if (!service) { service = new InvestigationService(app); SERVICES.set(app, service); }
  return service;
}

export const __investigationInternalsForTests = Object.freeze({ compactFileBackedProjection, needsShapeEvidence, completenessFor, beats, regionForAddress, priorityOf, budgetConfig, budgetProfileCovers, captureAnalysisBinding, analysisBindingCurrent, typedRankedCandidates, pinCacheKey, pinRequestIdentity, pinRequestMatches, withNumericLeads, numericLeadProgram, overviewStructuralLeads });
