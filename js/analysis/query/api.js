import { stableDigest } from "../../core/identity/index.js";
import { ANALYSIS_COMPLETENESS } from "../status.js";
import {
  assertAnalysisSnapshot,
  createAnalysisSnapshot,
  AnalysisSnapshotStaleError,
  normalizeAnalysisArtifactVersions,
} from "./snapshot.js";

const COMPLETENESS = new Set(ANALYSIS_COMPLETENESS);
const TYPED_ARRAY_MUTATORS = new Set(["set", "copyWithin", "fill", "reverse", "sort"]);
const TYPED_ARRAY_CALLBACKS = new Set([
  "forEach", "map", "filter", "every", "some", "find", "findIndex", "findLast", "findLastIndex",
]);

function artifactVersionsEqual(left, right) {
  try {
    const normalizedLeft = normalizeAnalysisArtifactVersions(left);
    const normalizedRight = normalizeAnalysisArtifactVersions(right);
    return stableDigest(normalizedLeft) === stableDigest(normalizedRight);
  } catch {
    return false;
  }
}

function safeNonNegativeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sameSnapshotIdentity(snapshot, current) {
  const currentRevision = safeNonNegativeInteger(current?.projectRevision === undefined ? 0 : current?.projectRevision);
  const currentEpoch = safeNonNegativeInteger(current?.analysisEpoch === undefined ? 0 : current?.analysisEpoch);
  if (currentRevision == null || currentEpoch == null || typeof current?.binaryId !== "string") return false;
  return current.binaryId === snapshot.binaryId
    && currentRevision === snapshot.projectRevision
    && currentEpoch === snapshot.analysisEpoch
    && artifactVersionsEqual(current?.artifactVersions, snapshot.artifactVersions);
}

function aborted(options) {
  if (!options?.signal?.aborted) return;
  const reason = options.signal.reason;
  // Abort reasons are arbitrary values, including explicit null and falsy values.
  if (reason !== undefined) throw reason;
  const err = new Error("AbortError");
  err.name = "AbortError";
  throw err;
}

function unavailable(method) {
  return {
    value: null,
    status: {
      completeness: "unsupported",
      reason: `analysis-query-adapter-${method}-unavailable`,
    },
  };
}

function readonlyQueryMutation() {
  throw new TypeError("analysis-query-value-readonly");
}

function readonlyArrayBuffer(target, seen) {
  let proxy;
  proxy = new Proxy(target, {
    set: readonlyQueryMutation,
    defineProperty: readonlyQueryMutation,
    deleteProperty: readonlyQueryMutation,
    setPrototypeOf: readonlyQueryMutation,
    get(buffer, prop) {
      if (prop === "constructor") return buffer.constructor;
      if (prop === "valueOf") return () => proxy;
      if (prop === Symbol.iterator) return function* bytes() { yield* new Uint8Array(buffer); };
      if (prop === "resize" || prop === "transfer" || prop === "transferToFixedLength") {
        return readonlyQueryMutation;
      }
      const value = Reflect.get(buffer, prop, buffer);
      return typeof value === "function" ? value.bind(buffer) : value;
    },
  });
  seen.set(target, proxy);
  Object.freeze(target);
  return proxy;
}

function readonlyBufferView(target, buffer) {
  let proxy;
  proxy = new Proxy(target, {
    set: readonlyQueryMutation,
    defineProperty: readonlyQueryMutation,
    deleteProperty: readonlyQueryMutation,
    setPrototypeOf: readonlyQueryMutation,
    get(view, prop) {
      if (prop === "constructor") return view.constructor;
      if (prop === "valueOf") return () => proxy;
      if (prop === "buffer") return buffer;
      if (TYPED_ARRAY_MUTATORS.has(prop)
        || (view instanceof DataView && typeof prop === "string" && prop.startsWith("set"))) {
        return readonlyQueryMutation;
      }
      if (!(view instanceof DataView) && prop === "subarray") {
        return (...args) => readonlyBufferView(view.subarray(...args), buffer);
      }
      if (!(view instanceof DataView) && TYPED_ARRAY_CALLBACKS.has(prop)) {
        return (callback, thisArg) => view[prop]((value, index) => callback.call(thisArg, value, index, proxy));
      }
      if (!(view instanceof DataView) && (prop === "reduce" || prop === "reduceRight")) {
        return (callback, ...args) => view[prop]((acc, value, index) => callback(acc, value, index, proxy), ...args);
      }
      const value = Reflect.get(view, prop, view);
      return typeof value === "function" ? value.bind(view) : value;
    },
  });
  return proxy;
}

function readonlyMap(source, seen) {
  const target = new Map();
  let proxy;
  proxy = new Proxy(target, {
    set: readonlyQueryMutation,
    defineProperty: readonlyQueryMutation,
    deleteProperty: readonlyQueryMutation,
    setPrototypeOf: readonlyQueryMutation,
    get(map, prop) {
      if (prop === "constructor") return map.constructor;
      if (prop === "valueOf") return () => proxy;
      if (prop === "set" || prop === "delete" || prop === "clear") return readonlyQueryMutation;
      if (prop === "forEach") {
        return (callback, thisArg) => map.forEach((value, key) => callback.call(thisArg, value, key, proxy));
      }
      const value = Reflect.get(map, prop, map);
      return typeof value === "function" ? value.bind(map) : value;
    },
  });
  seen.set(source, proxy);
  for (const [key, value] of source) {
    target.set(deepFreezeTree(key, seen), deepFreezeTree(value, seen));
  }
  Object.freeze(target);
  return proxy;
}

function readonlySet(source, seen) {
  const target = new Set();
  let proxy;
  proxy = new Proxy(target, {
    set: readonlyQueryMutation,
    defineProperty: readonlyQueryMutation,
    deleteProperty: readonlyQueryMutation,
    setPrototypeOf: readonlyQueryMutation,
    get(set, prop) {
      if (prop === "constructor") return set.constructor;
      if (prop === "valueOf") return () => proxy;
      if (prop === "add" || prop === "delete" || prop === "clear") return readonlyQueryMutation;
      if (prop === "forEach") {
        return (callback, thisArg) => set.forEach((value) => callback.call(thisArg, value, value, proxy));
      }
      const value = Reflect.get(set, prop, set);
      return typeof value === "function" ? value.bind(set) : value;
    },
  });
  seen.set(source, proxy);
  for (const value of source) target.add(deepFreezeTree(value, seen));
  Object.freeze(target);
  return proxy;
}

function readonlyDate(target, seen) {
  let proxy;
  proxy = new Proxy(target, {
    set: readonlyQueryMutation,
    defineProperty: readonlyQueryMutation,
    deleteProperty: readonlyQueryMutation,
    setPrototypeOf: readonlyQueryMutation,
    get(date, prop) {
      if (prop === "constructor") return date.constructor;
      if (typeof prop === "string" && prop.startsWith("set")) return readonlyQueryMutation;
      const value = Reflect.get(date, prop, date);
      return typeof value === "function" ? value.bind(date) : value;
    },
  });
  seen.set(target, proxy);
  Object.freeze(target);
  return proxy;
}

// A query result is an immutable consistent view: consumers must never be able
// to reach back into adapter-owned analysis/cache state through the exposed
// value (#5915). Values are detached with structuredClone before publication.
// If the adapter returns a non-cloneable value (for example functions/symbols),
// fail closed instead of sharing or freezing the adapter-owned object in place.
function frozenQueryValue(value) {
  if (value == null) return value;
  if (typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol") {
      throw new TypeError("analysis-query-value-unclonable");
    }
    return value;
  }

  let clone;
  try {
    clone = structuredClone(value);
  } catch {
    throw new TypeError("analysis-query-value-unclonable");
  }
  return deepFreezeTree(clone);
}

function deepFreezeTree(node, seen = new Map()) {
  if (node == null || typeof node !== "object") return node;
  if (seen.has(node)) return seen.get(node);
  if (typeof SharedArrayBuffer !== "undefined" && node instanceof SharedArrayBuffer) {
    throw new TypeError("analysis-query-value-unclonable");
  }
  if (node instanceof ArrayBuffer) return readonlyArrayBuffer(node, seen);
  if (ArrayBuffer.isView(node)) {
    const buffer = deepFreezeTree(node.buffer, seen);
    const proxy = readonlyBufferView(node, buffer);
    seen.set(node, proxy);
    return proxy;
  }
  if (node instanceof Map) return readonlyMap(node, seen);
  if (node instanceof Set) return readonlySet(node, seen);
  if (node instanceof Date) return readonlyDate(node, seen);

  seen.set(node, node);
  for (const key of Object.keys(node)) {
    const cur = node[key];
    if (cur != null && typeof cur === "object") {
      const frozen = deepFreezeTree(cur, seen);
      if (frozen !== cur) node[key] = frozen;
    }
  }
  return Object.freeze(node);
}

function completenessOf(result) {
  if (result?.unsupported === true) return "unsupported";
  if (result?.truncated === true) return "truncated";
  if (result?.partial === true || result?.complete === false) return "partial";

  const raw = result?.status?.completeness ?? result?.completeness;
  if (typeof raw === "string") return COMPLETENESS.has(raw) ? raw : "partial";
  if (raw && typeof raw === "object") {
    if (raw.complete === true) return "complete";
    if (raw.complete === false) return raw.reason === "unsupported" ? "unsupported" : "partial";
  }
  return "partial";
}

function preserveKnownQueryLimitContinuation(result) {
  const page = result?.page;
  const queryLimited = result?.status?.reason === "query-limit"
    || result?.status?.truncationReason === "query-limit";
  if (result?.completeness !== "partial" || !queryLimited || page?.next != null) return result;
  const offset = safeNonNegativeInteger(page?.offset);
  const returned = safeNonNegativeInteger(page?.returned);
  if (offset == null || returned == null || returned === 0) return result;
  const next = offset + returned;
  if (!Number.isSafeInteger(next) || next <= offset) return result;
  return Object.freeze({
    ...result,
    page: Object.freeze({ ...page, next }),
  });
}

function snapshotDescriptorValue(descriptors, key) {
  const descriptor = descriptors[key];
  if (descriptor == null) return undefined;
  if (!Object.prototype.hasOwnProperty.call(descriptor, "value")) {
    throw new TypeError("analysis-snapshot-accessor-not-allowed");
  }
  return descriptor.value;
}

function pinValidatedSnapshot(snapshot) {
  // Acquire caller-owned identity fields once, before validation. This closes
  // the same-turn validation/read seam for getters and Proxies while retaining
  // the existing snapshot schema and artifact-version normalization (#5131).
  if (!snapshot || typeof snapshot !== "object") {
    throw new TypeError("analysis-snapshot-required");
  }
  let descriptors;
  try {
    descriptors = Object.getOwnPropertyDescriptors(snapshot);
  } catch {
    throw new TypeError("analysis-snapshot-descriptor-read-failed");
  }

  const pinned = {
    schemaVersion: snapshotDescriptorValue(descriptors, "schemaVersion"),
    snapshotId: snapshotDescriptorValue(descriptors, "snapshotId"),
    binaryId: snapshotDescriptorValue(descriptors, "binaryId"),
    projectRevision: snapshotDescriptorValue(descriptors, "projectRevision"),
    analysisEpoch: snapshotDescriptorValue(descriptors, "analysisEpoch"),
    artifactVersions: normalizeAnalysisArtifactVersions(
      snapshotDescriptorValue(descriptors, "artifactVersions"),
    ),
  };
  const createdAt = snapshotDescriptorValue(descriptors, "createdAt");
  if (createdAt != null) pinned.createdAt = createdAt;
  assertAnalysisSnapshot(pinned);
  return deepFreezeTree(pinned);
}

export class AnalysisQueryAPI {
  constructor(adapter) {
    if (!adapter || typeof adapter.currentIdentity !== "function") {
      throw new TypeError("analysis-query-adapter-required");
    }
    this.adapter = adapter;
  }

  async snapshot(options = {}) {
    aborted(options);
    const id = await this.adapter.currentIdentity(options);
    aborted(options);
    return createAnalysisSnapshot(id);
  }

  async #validateAndCheckStale(snapshot, options) {
    const pinnedSnapshot = pinValidatedSnapshot(snapshot);
    aborted(options);
    const current = await this.adapter.currentIdentity(options);
    aborted(options);
    if (!sameSnapshotIdentity(pinnedSnapshot, current)) {
      throw new AnalysisSnapshotStaleError("Snapshot is stale before query", {
        snapshotId: pinnedSnapshot.snapshotId,
        expectedEpoch: pinnedSnapshot.analysisEpoch,
        currentEpoch: current?.analysisEpoch,
      });
    }
    return pinnedSnapshot;
  }

  async #wrapResult(snapshot, executeFn, options) {
    const pinnedSnapshot = await this.#validateAndCheckStale(snapshot, options);
    const result = await executeFn(pinnedSnapshot);
    aborted(options);
    const currentAfter = await this.adapter.currentIdentity(options);
    aborted(options);
    if (!sameSnapshotIdentity(pinnedSnapshot, currentAfter)) {
      throw new AnalysisSnapshotStaleError("Snapshot became stale during query", {
        snapshotId: pinnedSnapshot.snapshotId,
        expectedEpoch: pinnedSnapshot.analysisEpoch,
        currentEpoch: currentAfter?.analysisEpoch,
      });
    }

    const completeness = completenessOf(result);
    const rawStatus = result?.status;
    const value = frozenQueryValue(result?.value !== undefined ? result.value : result);
    const status = Object.freeze({
      ...(typeof rawStatus === "object" && rawStatus !== null ? frozenQueryValue(rawStatus) : {}),
      completeness,
    });
    const page = frozenQueryValue(result?.page ?? null);
    const cost = frozenQueryValue(result?.cost ?? rawStatus?.cost ?? null);
    return Object.freeze({
      snapshotId: pinnedSnapshot.snapshotId,
      analysisEpoch: pinnedSnapshot.analysisEpoch,
      completeness,
      value,
      status,
      page,
      cost,
    });
  }

  async #query(method, snapshot, args, options = {}) {
    return this.#wrapResult(
      snapshot,
      (pinnedSnapshot) => typeof this.adapter[method] === "function"
        ? this.adapter[method](pinnedSnapshot, ...args, options)
        : unavailable(method),
      options,
    );
  }

  async binaryInfo(snapshot, options = {}) {
    return this.#query("binaryInfo", snapshot, [], options);
  }

  async functions(snapshot, query = {}, page = {}, options = {}) {
    return this.#query("functions", snapshot, [query, page], options);
  }

  async function(snapshot, functionId, options = {}) {
    return this.#query("functionById", snapshot, [functionId], options);
  }

  async instructions(snapshot, range, page = {}, options = {}) {
    return this.#query("instructions", snapshot, [range, page], options);
  }

  async semanticIR(snapshot, functionId, options = {}) {
    return this.#query("semanticIR", snapshot, [functionId], options);
  }

  async cfg(snapshot, functionId, options = {}) {
    return this.#query("cfg", snapshot, [functionId], options);
  }

  async callers(snapshot, functionId, page = {}, options = {}) {
    return this.#query("callers", snapshot, [functionId, page], options);
  }

  async callees(snapshot, functionId, page = {}, options = {}) {
    return this.#query("callees", snapshot, [functionId, page], options);
  }

  async xrefs(snapshot, entityId, page = {}, options = {}) {
    const maxRetries = options?.retryOnStale === false
      ? 0
      : (Number.isSafeInteger(options?.maxStaleRetries) && options.maxStaleRetries >= 0
        ? options.maxStaleRetries
        : 3);
    let activeSnapshot = snapshot;
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.#query("xrefs", activeSnapshot, [entityId, page], options);
        return preserveKnownQueryLimitContinuation(result);
      } catch (error) {
        const isStale = error instanceof AnalysisSnapshotStaleError
          || error?.name === "AnalysisSnapshotStaleError"
          || error?.code === "analysis-snapshot-stale"
          || error?.code === "ANALYSIS_SNAPSHOT_STALE";
        if (!isStale || attempt >= maxRetries || options?.signal?.aborted) throw error;
        activeSnapshot = await this.snapshot(options);
      }
    }
  }

  async types(snapshot, scope, page = {}, options = {}) {
    return this.#query("types", snapshot, [scope, page], options);
  }

  async evidence(snapshot, query = {}, page = {}, options = {}) {
    return this.#query("evidence", snapshot, [query, page], options);
  }

  // Explicit C++ member recovery uses the existing function/IR producer and
  // canonical publication, without producing presentation or proof output.
  async cxxMembers(snapshot, functionId, options = {}) {
    return this.#query("cxxMembers", snapshot, [functionId], options);
  }

  /**
   * Decompile a function at a specified address or symbol within the snapshot.
   *
   * Execution & Timeout Semantics:
   * - In-process decompilation is cooperative (best-effort) with respect to options.signal
   *   and per-pass budgets (e.g. decompilerTimeBudgetMs, phase8TimeBudgetMs).
   * - CPU-bound or uncooperative analysis passes check signals and budgets at loop/pass
   *   boundaries; timeout/cancellation does not hard-abort asynchronous native execution mid-pass.
   * - A synchronous pass that overruns its budget also blocks the event loop, so the abort timer
   *   cannot fire until that step returns; no in-process deadline can preempt it.
   * - For hard watchdog enforcement, callers/harnesses must isolate runs at the process
   *   boundary (e.g. via worker process with SIGKILL watchdog); see
   *   docs/FUNCTION_TIMEOUT_SEMANTICS.md.
   *
   * @param {Object} snapshot - Analysis snapshot token.
   * @param {string|number|bigint} functionId - Function address or identifier.
   * @param {Object} [options={}] - Query options.
   * @param {AbortSignal} [options.signal] - Cooperative abort signal (best-effort cancellation).
   * @param {string} [options.profile] - Decompiler profile preset ('fast' or 'deep').
   * @param {number} [options.decompilerTimeBudgetMs] - Best-effort cooperative time budget for pass manager in ms.
   * @param {number} [options.phase8TimeBudgetMs] - Best-effort cooperative time budget for Phase 8 optimization in ms.
   * @returns {Promise<Object>} Decompilation result DTO.
   */
  async decompile(snapshot, functionId, options = {}) {
    return this.#query("decompile", snapshot, [functionId], options);
  }

  /**
   * Package compile-oriented C for one snapshot. decompile() stays function-scoped.
   * Set imageZeroFillProvider:true to request a separate GNU C/ELF file for a
   * cold start. Pass all consumers together. Compile and link the returned
   * value.imageZeroFillProvider.source once for this image, or omit it when
   * using existing live storage. Only the listed objects are provided, before
   * startup writes. Requires snapshot bytes without fileBytes/bytes overrides
   * and at most 32 adjacent, verified local BSS objects. Unverified layouts
   * return source:null and a reason.
   * This does not resolve other imports or change the TU completeness.
   */
  async translationUnit(snapshot, functionIds, options = {}) {
    return this.#query("translationUnit", snapshot, [functionIds], options);
  }

  async search(snapshot, query, page = {}, options = {}) {
    return this.#query("search", snapshot, [query, page], options);
  }

  // Scoped snapshots use an immutable local source identity when a complete
  // content hash is not already known; ordinary snapshot semantics are unchanged.
  async scopedSnapshot(options = {}) {
    return this.snapshot({ ...options, scopedSourceIdentity: true });
  }

  async knowledgeMatches(snapshot, request = {}, options = {}) {
    return this.#query("knowledgeMatches", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async applePointerView(snapshot, request = {}, options = {}) {
    return this.#query("applePointerView", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async appleMetadataView(snapshot, request = {}, options = {}) {
    return this.#query("appleMetadataView", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async scopedCapabilities(snapshot, request = {}, options = {}) {
    return this.#query("scopedCapabilities", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async investigationFrontier(snapshot, request = {}, options = {}) {
    return this.#query("investigationFrontier", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async typeEvidence(snapshot, request = {}, options = {}) {
    return this.#query("typeEvidence", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async interproceduralQuery(snapshot, request = {}, options = {}) {
    return this.#query("interproceduralQuery", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async abiInputBindings(snapshot, request = {}, options = {}) {
    return this.#query("abiInputBindings", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async abiPlacementEvidence(snapshot, request = {}, options = {}) {
    return this.#query("abiPlacementEvidence", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async explainTransformChain(snapshot, request = {}, options = {}) {
    return this.#query("explainTransformChain", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async runtimeObservations(snapshot, request = {}, options = {}) {
    return this.#query("runtimeObservations", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async taskIdiomView(snapshot, request = {}, options = {}) {
    return this.#query("taskIdiomView", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async inspectConditionalModel(snapshot, request = {}, options = {}) {
    return this.#query("inspectConditionalModel", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async checkLoopInvariant(snapshot, request = {}, options = {}) {
    return this.#query("checkLoopInvariant", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async asyncEventOrder(snapshot, request = {}, options = {}) {
    return this.#query("asyncEventOrder", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async portableIntegerChecks(snapshot, request = {}, options = {}) {
    return this.#query("portableIntegerChecks", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async blockCaptures(snapshot, request = {}, options = {}) {
    return this.#query("blockCaptures", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async semanticQuery(snapshot, request = {}, options = {}) {
    return this.#query("semanticQuery", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async resumeSemanticQuery(snapshot, request = {}, options = {}) {
    return this.#query("resumeSemanticQuery", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async demandQuery(snapshot, request = {}, options = {}) {
    return this.#query("demandQuery", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async investigateDemand(snapshot, request = {}, options = {}) {
    return this.#query("investigateDemand", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async demandInvestigationFrontier(snapshot, request = {}, options = {}) {
    return this.#query("demandInvestigationFrontier", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async resumeDemandQuery(snapshot, request = {}, options = {}) {
    return this.#query("resumeDemandQuery", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async explainDemandResult(snapshot, request = {}, options = {}) {
    return this.#query("explainDemandResult", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async replayDemandResult(snapshot, request = {}, options = {}) {
    return this.#query("replayDemandResult", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async dispatchTargets(snapshot, request = {}, options = {}) {
    return this.#query("dispatchTargets", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async objectMemory(snapshot, request = {}, options = {}) {
    return this.#query("objectMemory", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async referenceSlice(snapshot, request = {}, options = {}) {
    return this.#query("referenceSlice", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }
  async replayReferenceSlice(snapshot, request = {}, options = {}) {
    return this.#query("replayReferenceSlice", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }
  async callGraphSlice(snapshot, request = {}, options = {}) {
    return this.#query("callGraphSlice", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }
  async resumeCallGraphSlice(snapshot, request = {}, options = {}) {
    return this.#query("resumeCallGraphSlice", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }
  async rangeValueCatalog(snapshot, request = {}, options = {}) {
    return this.#query("rangeValueCatalog", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }
  async refineValueFacts(snapshot, request = {}, options = {}) {
    return this.#query("refineValueFacts", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async summarySlice(snapshot, request = {}, options = {}) {
    return this.#query("summarySlice", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async resumeSummarySlice(snapshot, request = {}, options = {}) {
    return this.#query("resumeSummarySlice", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async proofSlice(snapshot, request = {}, options = {}) {
    return this.#query("proofSlice", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async replayProof(snapshot, request = {}, options = {}) {
    return this.#query("replayProof", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async cancelScopedQuery(snapshot, request = {}, options = {}) {
    return this.#query("cancelScopedQuery", snapshot, [request], { ...options, scopedSourceIdentity: true });
  }

  async causalPath(snapshot, source, sink, options = {}) {
    return this.#query("causalPath", snapshot, [source, sink], options);
  }
}
