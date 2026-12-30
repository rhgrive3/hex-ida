import { createBinaryIdFromDigest } from '../core/identity/index.js';
import { overviewInputKey } from '../cache/analysis-resume.js';
import { recordFallback } from '../core/wasm-telemetry.js';

const INSTALL_VERSION = 'auto-report-identity/v3';
const STATE = new WeakMap();
const SNAPSHOT_TRACKERS = new WeakMap();

function storeValue(app, key) { try { return app?.store?.get?.(key) ?? null; } catch { return null; } }
function nonNegativeIdentity(value, fallback) {
  if (value == null) return fallback;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function sliceIdentity(value, fallback = -1) {
  if (value == null) return fallback;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= -1 ? value : null;
}
function projectRevision(app) {
  const project = storeValue(app, 'project') ?? app?.workspace?.project ?? app?.project ?? null;
  return nonNegativeIdentity(project?.revision ?? app?.projectRevision ?? app?.workspace?.bindingRevision, 0);
}
function canonicalContentBinaryId(value) {
  if (value === null || value === undefined || typeof value !== 'string') return null;
  try { return createBinaryIdFromDigest(value); }
  catch { return null; }
}
function binaryIdentity(app) {
  const backendBinaryId = app?.backend?.binaryId;
  if (backendBinaryId !== null && backendBinaryId !== undefined) return backendBinaryId;
  const contentHash = app?.backend?.contentHash;
  if (contentHash !== null && contentHash !== undefined) return canonicalContentBinaryId(contentHash);
  return storeValue(app, 'fileInfo')?.binaryId ?? null;
}
function liveIdentity(app, currentSnapshotId = null) {
  return Object.freeze({
    binaryId:binaryIdentity(app),
    sliceIndex:sliceIdentity(storeValue(app, 'sliceIndex'), -1),
    analysisEpoch:nonNegativeIdentity(app?.backend?.gen ?? app?.analysisEpoch, 0),
    projectRevision:projectRevision(app),
    snapshotId:currentSnapshotId,
  });
}
function sameIdentity(bound, live) {
  if (!bound || !live) return false;
  if (![bound.analysisEpoch, bound.projectRevision, live.analysisEpoch, live.projectRevision]
    .every((value) => Number.isSafeInteger(value) && value >= 0)) return false;
  if (![bound.sliceIndex, live.sliceIndex]
    .every((value) => Number.isSafeInteger(value) && value >= -1)) return false;
  if (bound.analysisEpoch !== live.analysisEpoch) return false;
  if (bound.sliceIndex !== live.sliceIndex) return false;
  if (bound.projectRevision !== live.projectRevision) return false;
  if ((bound.binaryId || live.binaryId) && bound.binaryId !== live.binaryId) return false;
  // Once a current AnalysisSnapshot is known, a report without that exact
  // snapshot identity is historical evidence, never current Results authority.
  if (live.snapshotId && bound.snapshotId !== live.snapshotId) return false;
  return true;
}
function isWellFormedSourceIdentity(identity) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return false;
  if (![identity.analysisEpoch, identity.projectRevision]
    .every((value) => Number.isSafeInteger(value) && value >= 0)) return false;
  if (!(Number.isSafeInteger(identity.sliceIndex) && identity.sliceIndex >= -1)) return false;
  if (identity.binaryId != null && typeof identity.binaryId !== 'string') return false;
  if (identity.snapshotId != null && typeof identity.snapshotId !== 'string') return false;
  return true;
}
function bindValue(app, value, currentSnapshotId = null) {
  if (!value || typeof value !== 'object') return { value, identity:null };
  const report = value.report && typeof value.report === 'object' ? value.report : null;
  const wrapperSnapshotId = value.snapshotId ?? null;
  const reportSnapshotId = report?.snapshotId ?? null;
  // An existing sourceIdentity is producer-time authority. It is validated and
  // preserved verbatim, never re-derived from the setter-time live identity: a
  // report that was produced against another binary/epoch must not be relabelled
  // by landing in a different app state (#5796).
  const existingSourceIdentity = isWellFormedSourceIdentity(value.sourceIdentity)
    ? value.sourceIdentity
    : isWellFormedSourceIdentity(report?.sourceIdentity) ? report.sourceIdentity : null;
  if (value.sourceIdentity != null || report?.sourceIdentity != null) {
    if (!existingSourceIdentity) return { value, identity:null };
    const liveAtBind = liveIdentity(app, currentSnapshotId);
    if (!sameIdentity(existingSourceIdentity, liveAtBind)) return { value, identity:null };
    const existingSnapshotId = existingSourceIdentity.snapshotId ?? null;
    if ((wrapperSnapshotId != null && wrapperSnapshotId !== existingSnapshotId)
      || (reportSnapshotId != null && reportSnapshotId !== existingSnapshotId)) {
      return { value, identity:null };
    }
    return { value:{ ...value, snapshotId:existingSnapshotId, sourceIdentity:existingSourceIdentity }, identity:existingSourceIdentity };
  }
  if (wrapperSnapshotId != null && reportSnapshotId != null && wrapperSnapshotId !== reportSnapshotId) {
    return { value, identity:null };
  }
  const snapshotId = wrapperSnapshotId ?? reportSnapshotId ?? null;
  const identity = liveIdentity(app, null);
  if (report && !report.snapshotId && snapshotId) {
    try { report.snapshotId = snapshotId; } catch { /* compatibility report may be frozen */ }
  }
  const sourceIdentity = Object.freeze({ ...identity, snapshotId });
  if (report) {
    try { Object.defineProperty(report, 'sourceIdentity', { value:sourceIdentity, enumerable:true, configurable:true }); }
    catch { /* compatibility report may be frozen */ }
  }
  return { value:{ ...value, snapshotId, sourceIdentity }, identity:sourceIdentity };
}

/*
 * REG-RELOAD-REPORT (tests/reload-resume.test.mjs): a report read back from
 * storage has no producer in this page. What proves it is the binary, the slice
 * and the content key of its inputs, so it follows the live snapshot only while
 * those are unchanged: rename one function and it becomes historical like any
 * other report. The claims adapter remembers which snapshot a report object was
 * read for, so every binding gets its own object.
 */
function bindRestored(app, restored, snapshotId) {
  const live = liveIdentity(app, null);
  if (!snapshotId || live.binaryId !== restored.binaryId || live.sliceIndex !== restored.sliceIndex
    || live.analysisEpoch !== restored.analysisEpoch || restored.keyOf(app) !== restored.inputKey) return null;
  const identity = Object.freeze({ ...live, snapshotId });
  const { report:made, snapshotId:madeFor } = restored.value;
  const report = { ...made, snapshotId, originSnapshotId:made.originSnapshotId ?? madeFor ?? null };
  Object.defineProperty(report, 'sourceIdentity', { value:identity, enumerable:true, configurable:true });
  return { value:{ ...restored.value, report, snapshotId, sourceIdentity:identity, gen:app.symbols?.gen }, identity, restored };
}

/*
 * REG-RESULTS-AFTER-EDIT (tests/results-after-edit.test.mjs): a report made in
 * this page is proved by the content of its inputs as well. A comment, a
 * bookmark or an undone patch moves the snapshot but not that content, and used
 * to empty Results until the page was reloaded.
 */
function contentProof(app, bound, currentSnapshotId) {
  const { value, identity } = bound;
  // Computed from an older snapshot, it says nothing about the present content.
  if (!currentSnapshotId || identity?.snapshotId !== currentSnapshotId) return bound;
  if (bound.restored || value?.restored || !identity?.binaryId || !Array.isArray(value?.report?.goals)) return bound;
  let inputKey = null;
  try { inputKey = overviewInputKey(app); } catch { recordFallback('auto-report:content-proof'); /* the snapshot alone decides */ }
  if (!inputKey) return bound;
  return { ...bound, restored:{
    binaryId:identity.binaryId, sliceIndex:identity.sliceIndex, analysisEpoch:identity.analysisEpoch,
    inputKey, keyOf:overviewInputKey, value,
  } };
}

function currentBinding(app, state) {
  if (!state.bound && state.stale?.restored && state.currentSnapshotId !== state.triedSnapshotId) {
    // One attempt per snapshot: undoing the edit gives the old content back.
    state.triedSnapshotId = state.currentSnapshotId;
    state.bound = bindRestored(app, state.stale.restored, state.currentSnapshotId);
    if (state.bound) state.stale = null;
  }
  if (!state.bound || sameIdentity(state.bound.identity, liveIdentity(app, state.currentSnapshotId))) return state.bound;
  const { restored, value } = state.bound;
  // The structural part may have been attached to the previous object.
  const latest = restored ? { ...restored, value } : null;
  const next = latest ? bindRestored(app, latest, state.currentSnapshotId) : null;
  if (!next) {
    state.stale = latest ? { ...state.bound, restored:latest } : state.bound;
    state.triedSnapshotId = state.currentSnapshotId;
  }
  state.bound = next;
  return next;
}

function updateSnapshotSubscriber(app, state, snapshotId) {
  state.currentSnapshotId = snapshotId;
  currentBinding(app, state);
}

function subscribeToSnapshotOwner(app, state) {
  const snapshotOwner = app?.analysisQueries;
  if (!snapshotOwner || typeof snapshotOwner.snapshot !== 'function') return;

  let tracker = SNAPSHOT_TRACKERS.get(snapshotOwner);
  if (!tracker) {
    const originalSnapshot = snapshotOwner.snapshot.bind(snapshotOwner);
    tracker = {
      subscribers:new Set(),
      subscriberEntries:new WeakMap(),
      hasSnapshot:false,
      currentSnapshotId:null,
      seq:0,
      appliedSeq:0,
    };
    snapshotOwner.snapshot = async function trackedAnalysisSnapshot(options = {}) {
      const requestSeq = ++tracker.seq;
      const snapshot = await originalSnapshot(options);
      if (requestSeq < tracker.appliedSeq) return snapshot;
      tracker.appliedSeq = requestSeq;
      const snapshotId = snapshot?.snapshotId ?? null;
      tracker.hasSnapshot = true;
      tracker.currentSnapshotId = snapshotId;
      for (const entry of tracker.subscribers) {
        const subscriberApp = entry.ref.deref();
        if (!subscriberApp) {
          tracker.subscribers.delete(entry);
          continue;
        }
        updateSnapshotSubscriber(subscriberApp, entry.state, snapshotId);
      }
      return snapshot;
    };
    SNAPSHOT_TRACKERS.set(snapshotOwner, tracker);
    try {
      Object.defineProperty(snapshotOwner, '__autoReportSnapshotTracker', { value:INSTALL_VERSION, configurable:true });
    } catch { /* marker is diagnostic only; the WeakMap owns tracker identity */ }
  }

  const existingEntry = tracker.subscriberEntries.get(app);
  if (existingEntry) {
    existingEntry.state = state;
  } else {
    const entry = { ref:new WeakRef(app), state };
    tracker.subscriberEntries.set(app, entry);
    tracker.subscribers.add(entry);
  }
  // The snapshot identity belongs to the shared query owner, not to whichever
  // app happened to install the wrapper first. A later subscriber therefore
  // inherits the most recent successfully published snapshot immediately.
  if (tracker.hasSnapshot) updateSnapshotSubscriber(app, state, tracker.currentSnapshotId);
}

export function installAutoReportIdentityBoundary(app) {
  if (!app || app.__autoReportIdentityVersion === INSTALL_VERSION) return app;
  const initial = app.autoReport ?? null;
  const state = { bound:null, stale:null, currentSnapshotId:null, triedSnapshotId:undefined };
  STATE.set(app, state);

  subscribeToSnapshotOwner(app, state);

  Object.defineProperty(app, 'autoReport', {
    configurable:true,
    enumerable:true,
    get() {
      return currentBinding(app, state)?.value ?? null;
    },
    set(value) {
      const bound = value == null ? null : bindValue(app, value, state.currentSnapshotId);
      // A value that failed producer-identity validation was never current, so
      // it must not be retained — not as bound and not as historical evidence.
      state.bound = bound && bound.identity ? contentProof(app, bound, state.currentSnapshotId) : null;
      if (value != null) state.stale = null;
    },
  });
  if (initial) app.autoReport = initial;
  Object.defineProperty(app, 'historicalAutoReport', {
    configurable:true,
    enumerable:false,
    get() { return state.stale?.value ?? null; },
  });
  Object.defineProperty(app, '__autoReportIdentityVersion', { value:INSTALL_VERSION, configurable:true });
  return app;
}

/**
 * The last report of the open file and slice, made before the present edits.
 * It is evidence from before the edit, never current Results authority.
 */
export function reportBeforeEdit(app) {
  const stale = app?.autoReport ? null : STATE.get(app)?.stale;
  const live = stale ? liveIdentity(app, null) : null;
  if (!live || stale.identity.binaryId !== live.binaryId || stale.identity.sliceIndex !== live.sliceIndex
    || stale.identity.analysisEpoch !== live.analysisEpoch) return null;
  return stale.value?.report ?? null;
}

/**
 * Makes a stored report current for the open file, or returns false.
 * The caller has checked the binary, the slice and the app version of the
 * record; the content key is checked here, against the snapshot it binds to.
 */
export async function adoptRestoredReport(app, { report, inputKey, regionId = null, originSnapshotId = null }, keyOf) {
  const state = STATE.get(app);
  if (!state || state.bound || !report || typeof report !== 'object' || !inputKey) return false;
  const before = liveIdentity(app, null);
  const snapshot = await app.analysisQueries.snapshot({});
  const snapshotId = snapshot?.snapshotId ?? null;
  // A report computed while the snapshot was read is newer than the stored one.
  if (state.bound || !before.binaryId || !sameIdentity(before, liveIdentity(app, null))) return false;
  state.currentSnapshotId = snapshotId;
  const bound = bindRestored(app, {
    binaryId:before.binaryId, sliceIndex:before.sliceIndex, analysisEpoch:before.analysisEpoch,
    inputKey, keyOf, value:{ report:{ ...report, originSnapshotId }, key:regionId, fromStorage:true },
  }, snapshotId);
  if (!bound) return false;
  state.bound = bound;
  state.stale = null;
  return true;
}

export const __autoReportIdentityInternalsForTests = Object.freeze({ liveIdentity, sameIdentity, bindValue });
