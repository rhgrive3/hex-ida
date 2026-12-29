import { recordFallback } from '../core/wasm-telemetry.js';
import { requestUsesEngine } from '../core/hex-engine-bridge.js';
import { runDiffInWorker } from './runtime.js';
import { createSymmetricCodeFunctionSet, SYMMETRIC_CODE_PROFILE } from './symmetric-function-set.js';

const INSTALL_VERSION = 'symmetric-workspace-diff/v2';
const MAX_DIFF_FUNCTIONS = 350000;
const DISCOVERY_GLOBAL_CAP = 400000;
// #5452: full symmetric diffs widen the matcher budget. The key must be
// `maxCandidateEdges` — that is the authority `createMatchBudget()` honors
// (100k default); a `maxEdges` key is silently dropped and the widened
// budget never applies.
export const DEFAULT_SYMMETRIC_MATCH_BUDGET = Object.freeze({
  maxCandidateEvaluations: 1500000,
  maxCandidateEdges: 300000,
  maxComponentNodes: 4096,
  maxComponentEdges: 65536,
});

function abortError(signal) {
  const error = signal?.reason instanceof Error ? signal.reason : new Error('Binary diff aborted');
  if (!error.name || error.name === 'Error') error.name = 'AbortError';
  if (!error.code) error.code = 'ABORT_ERR';
  return error;
}
function throwIfAborted(signal) { if (signal?.aborted) throw abortError(signal); }
function requestWithSignal(request, signal) {
  if (signal?.aborted) {
    try { request?.cancel?.(); } catch { recordFallback('symmetric-workspace-runtime:catch_L27'); }
    Promise.resolve(request).catch(() => {});
    throw abortError(signal);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      if (settled) return;
      try { request?.cancel?.(); } catch { recordFallback('symmetric-workspace-runtime:catch_L41'); }
      finish(reject, abortError(signal));
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener?.('abort', onAbort, { once:true });
    Promise.resolve(request).then((value) => finish(resolve, value), (error) => finish(reject, error));
    if (signal?.aborted) { onAbort(); return; }
  });
}
const sharedDiffSessions = new WeakMap();
function sharedDiffSession(task) {
  let entry = sharedDiffSessions.get(task);
  if (!entry) {
    entry = { task, controller:null, waiters:0, settled:false };
    sharedDiffSessions.set(task, entry);
    const settle = () => { entry.settled = true; };
    task.then(settle, settle);
  }
  return entry;
}
function joinSharedDiff(entry, signal) {
  entry.waiters++;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value, cancelled = false) => {
      if (done) return;
      done = true;
      signal?.removeEventListener?.('abort', onAbort);
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (cancelled && entry.waiters === 0 && !entry.settled && entry.controller && !entry.controller.signal.aborted) {
        entry.controller.abort(signal?.reason ?? 'no-active-consumers');
      }
      fn(value);
    };
    const onAbort = () => finish(reject, abortError(signal), true);
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener?.('abort', onAbort, { once:true });
    if (signal?.aborted) { onAbort(); return; }
    entry.task.then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}
function executableRegions(regions) {
  return Array.from(regions || []).filter((region) => {
    try { return region?.exec === true && BigInt(region.size ?? 0) > 0n && !region.zerofill; } catch { return false; }
  }).sort((a, b) => BigInt(a.vmAddr) < BigInt(b.vmAddr) ? -1 : BigInt(a.vmAddr) > BigInt(b.vmAddr) ? 1 : 0);
}
function splitLimit(remaining, size, remainingBytes) {
  if (!(remaining > 0) || remainingBytes <= 0n) return 0;
  return Math.max(1, Math.min(remaining, Number((BigInt(remaining) * size + remainingBytes - 1n) / remainingBytes)));
}
async function discoverBaselineFunctions(baseline, { signal = null, onProgress = null, autoWasm = false, scanSeededRegions = false } = {}) {
  const symbols = baseline?.symbols;
  // The demand-driven current-file path scans executable regions even when
  // metadata seeds are exact: e.g. Mach-O function starts omit import stubs.
  // Metadata completeness alone must not skip only the baseline discovery.
  if (!symbols || (!scanSeededRegions && symbols.functionStartsComplete === true)) return symbols;
  const regions = executableRegions(baseline?.slice?.regions || []);
  if (!regions.length || typeof baseline?.backend?.guessFunctions !== 'function') return symbols;
  let remaining = Math.max(0, DISCOVERY_GLOBAL_CAP - Math.min(DISCOVERY_GLOBAL_CAP, symbols.functionCount || 0));
  let remainingBytes = regions.reduce((sum, region) => sum + BigInt(region.size), 0n);
  const results = [], reasons = [];
  for (let index = 0; index < regions.length; index++) {
    throwIfAborted(signal);
    const region = regions[index], size = BigInt(region.size);
    const share = splitLimit(remaining, size, remainingBytes);
    if (share <= 0) {
      results.push({ regionId:region.id, complete:false, skipped:true });
      reasons.push(`function-global-budget:${region.id}`);
      remainingBytes -= size;
      continue;
    }
    const request = baseline.backend.guessFunctions(region.id, share, (progress) => {
      try { onProgress?.({ phase:'baseline-functions', region:region.id, done:index + (progress?.all ? Math.min(1, progress.done / progress.all) : 0), all:regions.length }); } catch { recordFallback('symmetric-workspace-runtime:catch_L110'); }
    }, ...(autoWasm ? [{ autoWasm }] : []));
    try {
      const result = await requestWithSignal(request, signal);
      const rawStarts = result?.starts;
      if (rawStarts != null && !Array.isArray(rawStarts) && !(rawStarts instanceof BigUint64Array)) {
        results.push({ regionId:region.id, complete:false, malformed:true, discovered:0 });
        reasons.push(`${region.id}:backend-result-malformed`);
      } else {
        const starts = rawStarts || [];
        const budget = Math.min(share, remaining);
        const overReturned = starts.length > budget;
        const accepted = overReturned ? starts.slice(0, budget) : starts;
        let exceedsBudget = false;
        if (accepted.length) {
          // #5558: addFunctions() deduplicates known starts and returns the
          // number actually added. The global discovery budget must be debited
          // by that count — duplicate re-discovery from independent region
          // scans must never exhaust the budget ahead of unscanned regions.
          const added = symbols.addFunctions(accepted, { source:'heuristic', confidence:0.55, confirmed:false });
          symbols.guessed = true;
          remaining = Math.max(0, remaining - added);
        }
        // #5105: an over-returned suffix is safe to drop only when the
        // canonical symbol index proves every dropped start was already known.
        // A deduplicated admitted prefix cannot prove anything about an unseen
        // tail.
        if (overReturned) {
          const droppedTailProvenKnown = typeof symbols.functionEvidence === 'function' &&
            starts.slice(budget).every((start) => symbols.functionEvidence(start) != null);
          exceedsBudget = !droppedTailProvenKnown;
        }
        const complete = !exceedsBudget && (result?.discoveryComplete === true || result?.completeness?.complete === true || result?.complete === true);
        results.push({ regionId:region.id, complete, capped:!!result?.capped || exceedsBudget, discovered:accepted.length });
        if (!complete) reasons.push(exceedsBudget ? `${region.id}:backend-result-exceeds-budget` : `${region.id}:${result?.completeness?.reason || result?.truncationReason || 'function-discovery-incomplete'}`);
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      results.push({ regionId:region.id, complete:false, error:true });
      reasons.push(`${region.id}:function-discovery-failed`);
    }
    remainingBytes -= size;
  }
  const complete = results.length === regions.length && results.every((row) => row.complete === true);
  symbols.functionDiscovery = {
    complete,
    attempted:true,
    regionSetKey:regions.map((region) => region.id).join('|'),
    regions:results,
    reasons:[...new Set(reasons)],
    capped:results.some((row) => row.capped),
  };
  symbols.functionStartsComplete = complete;
  symbols.functionStartsCapped = symbols.functionDiscovery.capped || reasons.some((reason) => reason.includes('budget'));
  return symbols;
}
function demoteIncompleteAbsenceClaims(result, reason) {
  if (!reason) return result;
  const unresolved = [];
  for (const change of result?.deleted || []) unresolved.push({ ...change, status:'unresolved', changeType:'unresolved', confidence:0, reason, side:'before' });
  for (const change of result?.new || []) unresolved.push({ ...change, status:'unresolved', changeType:'unresolved', confidence:0, reason, side:'after' });
  if (!unresolved.length) return result;
  const keep = (result.changes || []).filter((change) => change.changeType !== 'deleted' && change.changeType !== 'new');
  return {
    ...result,
    deleted:[],
    new:[],
    unresolved:[...(result.unresolved || []), ...unresolved],
    changes:[...keep, ...unresolved].sort((a, b) => {
      const toBig = (v) => {
        if (typeof v === 'bigint') return v;
        if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
        if (typeof v === 'string') {
          const s = v.trim();
          if (/^(?:0[xX][0-9a-fA-F]+|[+-]?[0-9]+)$/.test(s)) {
            try { return BigInt(s); } catch { recordFallback('symmetric-workspace-runtime:catch_L185'); }
          }
        }
        return 0n;
      };
      const x = toBig(a.before?.address ?? a.after?.address);
      const y = toBig(b.before?.address ?? b.after?.address);
      return x < y ? -1 : x > y ? 1 : 0;
    }),
  };
}
function workspaceCompleteness(result, before, current) {
  const inputsComplete = before?.complete === true && current?.complete === true;
  const reasons = [];
  if (!before?.complete) reasons.push(before?.truncationReason || 'baseline-function-set-incomplete');
  if (!current?.complete) reasons.push(current?.truncationReason || 'current-function-set-incomplete');
  if (result?.truncated) reasons.push('matcher-truncated');
  if (result?.ambiguous) reasons.push('matcher-ambiguous');
  if (result?.complete !== true && !result?.truncated && !result?.ambiguous) reasons.push('matcher-incomplete');
  return {
    complete:inputsComplete && result?.complete === true,
    reasons:[...new Set(reasons)],
    evidenceProfile:SYMMETRIC_CODE_PROFILE,
    fingerprintVersion:before?.fingerprintVersion,
    evidenceSymmetric:true,
    baseline:{ complete:before?.complete === true, total:before?.total, scanned:before?.scanned, missingEvidence:before?.missingEvidence, reason:before?.truncationReason },
    current:{ complete:current?.complete === true, total:current?.total, scanned:current?.scanned, missingEvidence:current?.missingEvidence, reason:current?.truncationReason },
  };
}
function currentRegions(app) {
  return typeof app?.programRegions === 'function' ? app.programRegions() : executableRegions(app?.store?.get?.('regions') || []);
}

export function installSymmetricWorkspaceDiff(app) {
  const workspace = app?.workspace;
  if (!workspace || workspace.__symmetricWorkspaceDiffVersion === INSTALL_VERSION) return workspace ?? null;
  const originalLoadBaseline = workspace.loadBaseline.bind(workspace);

  workspace.loadBaseline = async function loadSymmetricBaseline(file, options = {}) {
    const baseline = await originalLoadBaseline(file, options);
    // The base guard ends when originalLoadBaseline resolves. The discovery /
    // fingerprint awaits below must re-verify that this baseline is still the
    // live one, or a superseded load can resolve as a normal success (#5492).
    const assertCurrent = () => {
      if (workspace.baseline !== baseline) {
        const error = new Error('workspace-binding-changed');
        error.code = 'HEX_WORKSPACE_STALE';
        throw error;
      }
    };
    try {
      // REG-ARM64-ENGINE-ONLY: both sides of a comparison find their functions
      // in the same way, or a changed boundary looks like a changed program.
      await discoverBaselineFunctions(baseline, { ...options, scanSeededRegions:!!app.__demandDrivenAnalysisVersion, autoWasm:requestUsesEngine(app, null) && /^arm64e?$/i.test(baseline?.architecture ?? '') });
      throwIfAborted(options.signal);
      assertCurrent();
      baseline.functions = await createSymmetricCodeFunctionSet({
        backend:baseline.backend,
        symbols:baseline.symbols,
        regions:baseline.slice?.regions || [],
        architecture:baseline.architecture,
        limit:MAX_DIFF_FUNCTIONS,
        signal:options.signal ?? null,
        onProgress:options.onProgress,
      });
      throwIfAborted(options.signal);
      assertCurrent();
      baseline.complete = baseline.functions.complete === true;
      baseline.evidenceProfile = baseline.functions.evidenceProfile;
      workspace.diffState = null;
      return baseline;
    } catch (error) {
      // A superseding load already disposed this baseline's owned backend and
      // repointed workspace.baseline; only a genuine failure of the live
      // baseline clears it here.
      if (error?.code === 'HEX_WORKSPACE_STALE') throw error;
      if (workspace.baseline === baseline) workspace.baseline = null;
      if (baseline?.ownedBackend) baseline.backend?.dispose?.();
      throw error;
    }
  };

  workspace.diff = async function symmetricDiff(options = {}) {
    const signal = options.signal ?? null;
    throwIfAborted(signal);
    const revision = workspace.bindingRevision;
    const baseline = workspace.baseline;
    const threshold = options.threshold ?? 0.62;
    const matchBudget = options.matchBudget || DEFAULT_SYMMETRIC_MATCH_BUDGET;
    let diffKey;
    try { diffKey = JSON.stringify({ revision, baselineHash: baseline?.hash ?? null, threshold, matchBudget }); }
    catch { diffKey = `${revision}:${baseline?.hash ?? ''}:${threshold}`; }
    const running = workspace.busy;
    if (running && typeof running.then === 'function') {
      const entry = sharedDiffSession(running);
      // An abandoned producer may still be unwinding; fresh consumers need a
      // live producer with matching revision, baseline, and options.
      if (!entry.controller?.signal.aborted && entry.diffKey === diffKey && entry.baseline === baseline) {
        return joinSharedDiff(entry, signal);
      }
      if (!entry.controller?.signal.aborted && (entry.diffKey !== diffKey || entry.revision !== revision || entry.baseline !== baseline)) {
        try { entry.controller?.abort('diff-superseded'); } catch { recordFallback('symmetric-workspace-runtime:catch_L284'); }
      }
    }
    const controller = new AbortController();
    const sharedSignal = controller.signal;
    let task;
    task = (async () => {
      if (!baseline) throw new Error('baseline-not-loaded');
      const assertCurrent = () => {
        workspace._assertBinding(revision);
        if (workspace.baseline !== baseline) {
          const error = new Error('workspace-binding-changed');
          error.code = 'HEX_WORKSPACE_STALE';
          throw error;
        }
      };
      throwIfAborted(sharedSignal);
      const currentRegion = app.codeRegion?.() || currentRegions(app)[0] || null;
      await app.ensureFunctions?.(currentRegion, { signal:sharedSignal, onProgress:options.onProgress, priority:'user-visible' });
      throwIfAborted(sharedSignal);
      assertCurrent();
      const current = await createSymmetricCodeFunctionSet({
        backend:app.backend,
        symbols:app.symbols,
        regions:currentRegions(app),
        architecture:workspace.identity?.metadata?.architecture,
        limit:MAX_DIFF_FUNCTIONS,
        signal:sharedSignal,
        onProgress:options.onProgress,
      });
      const before = baseline.functions;
      if (before?.evidenceProfile !== SYMMETRIC_CODE_PROFILE || current?.evidenceProfile !== SYMMETRIC_CODE_PROFILE ||
          before?.fingerprintVersion !== current?.fingerprintVersion) {
        const error = new Error('diff-fingerprint-profile-mismatch');
        error.code = 'DIFF_FINGERPRINT_PROFILE_MISMATCH';
        throw error;
      }
      let result = await runDiffInWorker(before, current, {
        mode:'full',
        signal:sharedSignal,
        threshold:options.threshold ?? 0.62,
        matchBudget:options.matchBudget || DEFAULT_SYMMETRIC_MATCH_BUDGET,
      });
      throwIfAborted(sharedSignal);
      assertCurrent();
      const inputsComplete = before.complete === true && current.complete === true;
      result = demoteIncompleteAbsenceClaims(result, inputsComplete ? null : 'incomplete-symmetric-code-evidence');
      result.completeness = workspaceCompleteness(result, before, current);
      result.provenance = {
        baselineHash:baseline.hash,
        currentHash:workspace.identity?.hash || null,
        architecture:baseline.architecture,
        currentArchitecture:workspace.identity?.metadata?.architecture || null,
        baselineName:baseline.info?.name || baseline.file?.name || null,
        currentName:workspace.identity?.metadata?.name || null,
        complete:result.completeness.complete,
        functionSetsComplete:inputsComplete,
        fingerprintProfile:SYMMETRIC_CODE_PROFILE,
        fingerprintVersion:before.fingerprintVersion,
        evidenceSymmetric:true,
      };
      throwIfAborted(sharedSignal);
      if (workspace.busy === task) workspace.diffState = result;
      return result;
    })().finally(() => { if (workspace.busy === task) workspace.busy = null; });
    const entry = { task, controller, waiters:0, settled:false, diffKey, baseline, revision };
    sharedDiffSessions.set(task, entry);
    const settle = () => { entry.settled = true; };
    task.then(settle, settle);
    workspace.busy = task;
    return joinSharedDiff(entry, signal);
  };

  const abortRunningDiff = (reason) => {
    const running = workspace.busy;
    if (running && typeof running.then === 'function') {
      const entry = sharedDiffSessions.get(running);
      if (entry?.controller && !entry.controller.signal.aborted) {
        try { entry.controller.abort(reason); } catch { recordFallback('symmetric-workspace-runtime:abort_running_diff'); }
      }
    }
    workspace.diffState = null;
  };
  if (typeof workspace.invalidate === 'function') {
    const originalInvalidate = workspace.invalidate.bind(workspace);
    workspace.invalidate = function invalidateSymmetricWorkspace(...args) {
      abortRunningDiff('workspace-invalidated');
      return originalInvalidate(...args);
    };
  }
  if (typeof workspace.dispose === 'function') {
    const originalDispose = workspace.dispose.bind(workspace);
    workspace.dispose = function disposeSymmetricWorkspace(...args) {
      abortRunningDiff('workspace-disposed');
      return originalDispose(...args);
    };
  }

  Object.defineProperty(workspace, '__symmetricWorkspaceDiffVersion', { value:INSTALL_VERSION, configurable:true });
  return workspace;
}

export const __symmetricWorkspaceInternalsForTests = Object.freeze({
  demoteIncompleteAbsenceClaims,
  discoverBaselineFunctions,
  workspaceCompleteness,
});
