import { isReusableOriginSet } from './origin.js';

// A synchronous validation batch. It exists only for the duration of one
// caller-owned synchronous section and memoizes the exact "still current"
// answer for a single observation so one pass does not re-walk an unchanged
// object graph hundreds of times. It is not a cache of authority:
//   * the memoized value is the full boolean answer; a fail-closed `false` is
//     never relaxed to `true`;
//   * write-scoped matching (`matchesThroughWrites`) is memoized per exact
//     write-list identity, never by observation alone;
//   * `settle()` revalidates every memoized (observation, answer) pair against
//     the live graph before the caller may publish anything. Any pair whose
//     live answer differs makes the batch stale and the caller MUST fail closed.
// The batch is bound to one synchronous pass execution and is never retained
// across decompiles, functions, passes or analysis epochs.
let currentValidationBatch = null;
export function withoutValidationBatch(fn) {
  const previous = currentValidationBatch;
  currentValidationBatch = null;
  try { return fn(); } finally { currentValidationBatch = previous; }
}
export function createValidationBatch() {
  let running = false, settled = false;
  let results = new WeakMap();
  let writeResults = new WeakMap();
  const rechecks = [];
  const batch = {
    run(fn) {
      if (running || settled) throw new Error('validation-batch-invalid-state');
      running = true;
      const previous = currentValidationBatch;
      currentValidationBatch = batch;
      try { return fn(); } finally { currentValidationBatch = previous; running = false; }
    },
    known(id, writes) { return writes === null ? results.get(id) : writeResults.get(id)?.get(writes); },
    remember(id, writes, value, recheck) {
      if (writes === null) results.set(id, value);
      else {
        let perObservation = writeResults.get(id);
        if (!perObservation) writeResults.set(id, perObservation = new WeakMap());
        perObservation.set(writes, value);
      }
      rechecks.push({ value, recheck });
    },
    // Revalidate every answer reused during the batch. Returns the number of
    // observations whose live answer differs. A non-zero result means the
    // observed graph changed during the batch, so no memoized answer may be
    // published.
    settle() {
      if (running || settled) throw new Error('validation-batch-invalid-state');
      let stale = 0;
      for (const { value, recheck } of rechecks) if (recheck() !== value) stale++;
      rechecks.length = 0;
      results = new WeakMap();
      writeResults = new WeakMap();
      settled = true;
      return stale;
    },
  };
  return Object.freeze(batch);
}

/** Shared bounded plain-data observation. No semantic evaluation or proof issuance.
 * Existing solver/decompiler entry points re-export these exact implementations. */
const ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;
const MAX_PROJECTION_BIGINT = 1n << 1024n;
const MIN_PROJECTION_BIGINT = -MAX_PROJECTION_BIGINT;

export function ownDataEntries(value, maxEntries = 40000) {
  const { entryKeys, entryValues } = readOwnData(value, maxEntries, null);
  // Only callers of this public API consume tuples. Reuse the private
  // values array so no second result array needs to be allocated.
  for (let i = 0; i < entryKeys.length; i++) entryValues[i] = [entryKeys[i], entryValues[i]];
  return entryValues;
}

// REG-PROJECTION-KEYS (proof-projection-origin.test.mjs). The public helper
// returns tuples. Observers keep keys and values directly, sharing one snapshot
// between traversal, immutable certification and both live validators.
function readOwnData(value, maxEntries, check) {
  if (!value || typeof value !== 'object') throw new TypeError('noncanonical-data-object');
  const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('noncanonical-data-prototype');
  }
  const arrLen = array ? value.length : 0;
  if (array && arrLen > maxEntries) throw new TypeError('data-entry-budget-exceeded');
  const keys = Reflect.ownKeys(value);
  const keyCount = keys.length;
  if (keyCount > maxEntries + (array ? 1 : 0)) throw new TypeError('data-entry-budget-exceeded');
  const entries = new Array(keyCount);
  let count = 0;
  for (let i = 0; i < keyCount; i += 1) {
    // REG-PROJECTION-SCAN: cancellation during a 4096-item root used to
    // copy the entire array before polling again at its first child.
    if (check && i !== 0 && (i & 255) === 0) check();
    const key = keys[i];
    if (array && key === 'length') continue;
    if (typeof key !== 'string') throw new TypeError('symbol-keyed-data');
    if (array) {
      const fastOk = count < arrLen && (count < 10 ? (key.length === 1 && key.charCodeAt(0) === 0x30 + count) : key === String(count));
      if (!fastOk && (!ARRAY_INDEX_RE.test(key) || Number(key) >= arrLen)) throw new TypeError('noncanonical-data-array');
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError('accessor-data');
    if (!descriptor.enumerable) throw new TypeError('non-enumerable-data');
    keys[count] = key; // A proxy may enumerate 'length' before array elements.
    entries[count] = descriptor.value;
    count++;
  }
  if (array && count !== arrLen) throw new TypeError('sparse-data-array');
  entries.length = count;
  keys.length = count;
  // The descriptor scan rejected symbol keys before writing each slot.
  return { entryKeys:/** @type {string[]} */ (keys), entryValues:entries };
}

export const PROJECTION_LIMITS = Object.freeze({nodes:10000,edges:100000,depth:96,expandedUnits:2000000,string:65536});

// Separate work budget for certifying producer-owned immutable origin payloads.
// These are not retained live-object observations. The ordinary capture APIs
// keep their original limits and never infer this mode from a frozen shape.
export const ORIGIN_CERTIFICATION_LIMITS = Object.freeze({ nodes:100000, edges:1000000, expandedUnits:2000000 });
export const DATA_CERTIFICATION_LIMITS = Object.freeze({ nodes:100000, edges:1000000, expandedUnits:2000000 });
const normalizationChecks = new WeakMap();
const guardOrigins = new WeakMap();
const ALWAYS_TRUE = () => true;
guardOrigins.set(ALWAYS_TRUE, []);
const normalizationGuard = (origins, guards) => {
  let flat = null;
  let seenOrigins = null;
  const addOrigin = (origin) => {
    if (flat === null) {
      flat = [origin];
      return;
    }
    if (flat.length === 1) {
      if (flat[0] === origin) return;
      flat.push(origin);
      return;
    }
    if (seenOrigins === null) {
      seenOrigins = new Set(flat);
    }
    if (!seenOrigins.has(origin)) {
      seenOrigins.add(origin);
      flat.push(origin);
    }
  };
  for (let i = 0; i < origins.length; i += 1) addOrigin(origins[i]);
  for (let i = 0; i < guards.length; i += 1) {
    const sub = guardOrigins.get(guards[i]);
    if (sub) {
      for (let j = 0; j < sub.length; j += 1) addOrigin(sub[j]);
    }
  }
  if (flat === null) return ALWAYS_TRUE;
  const list = flat;
  const current = () => {
    for (let i = 0; i < list.length; i += 1) {
      if (!isReusableOriginSet(list[i])) return false;
    }
    return true;
  };
  guardOrigins.set(current, list);
  return current;
};

/**
 * Bounded live-object observation for the SSA/definition graph behind a
 * producer-issued projection. Canonical IR is cyclic (`value.def.dst === value`),
 * so this guard records each plain object once rather than treating cycles as a
 * serialization error. It issues no token and carries no proof authority: its
 * only operation is an exact mutation check over the producer-owned objects.
 */
export function captureProjectionIrData(roots, shouldAbort = null) {
  // Projection bindings are evidence about a fixed input graph. Their absolute
  // PROJECTION_LIMITS below are the safety bound; a wall-clock fallback here
  // made the same binding complete on a fast host and unavailable on a loaded
  // one. Keep this convenience entry point work-bounded and deterministic.
  return captureIrData(roots, shouldAbort, null, false, null, null, true);
}

// A producer-local observer can reuse data proven recursively immutable during
// an earlier capture. The cache is private: callers cannot seed it or exempt
// mutable objects from live checks. This shares observations, not authority.
// Captures default to structural work limits because they back persistent
// history bindings; callers may explicitly request the wall-clock fallback
// with deterministicTransforms:false for a best-effort observation.
export function createProjectionIrObserver({ deterministicTransforms = true, transformClock = null } = {}) {
  const immutable = new WeakMap();
  const data = { eligibility:new WeakMap(), guards:new WeakMap(), certificates:new WeakMap() };
  return Object.freeze({
    capture:(roots, shouldAbort = null) => captureIrData(roots, shouldAbort, immutable, false, null, null, deterministicTransforms, transformClock),
    // Complete graph inputs already enumerate their vertices. Visit by distance
    // from those real roots, not by an arbitrary walk around SSA cycles. This
    // observes every field; it is not a caller-provided list of exempt objects.
    captureGraph:(roots, shouldAbort = null) => captureIrData(roots, shouldAbort, immutable, true, null, null, deterministicTransforms, transformClock),
    // Canonical origins are immutable DATA, not transformation authority. Bind
    // each exact issued envelope and certify its data once; mutable IR and
    // unbranded/copy payloads still receive the ordinary full observation.
    captureOriginGraph:(roots, shouldAbort = null) => captureIrData(roots, shouldAbort, immutable, 'canonical-origins', null, null, deterministicTransforms, transformClock),
    // Explicit data-only certificates for recursively immutable descriptions.
    // Mutable descendants and frozen cycles remain full live observations.
    // No certificate establishes semantic truth or private producer identity.
    captureCertifiedDataGraph:(roots, shouldAbort = null) => captureIrData(roots, shouldAbort, immutable, 'canonical-origins', data, null, deterministicTransforms, transformClock),
    captureCertifiedData:(roots, shouldAbort = null) => captureIrData(roots, shouldAbort, immutable, false, data, null, deterministicTransforms, transformClock),
  });
}

function captureIrData(roots, shouldAbort, immutable, graph = false, data = null, normalizationGuards = null, deterministic = false, transformClock = null) {
  if (!Array.isArray(roots)) throw new TypeError('projection-ir-roots-array-required');
  const records = [], seen = new WeakMap();
  const originCertificates = [], certification = { nodes:0, edges:0, expandedUnits:0 };
  const dataGuards = [], dataCertification = { nodes:0, edges:0, expandedUnits:0 };
  let eligibilityNodes = 0, eligibilityEdges = 0;
  const canonicalOrigins = graph === 'canonical-origins';
  let edges = 0, nodes = 0, expandedUnits = 0;
  // Deterministic measurement uses only the structural bounds below. The
  // production safety valve remains a wall-clock fallback, never a semantic
  // input or a substitute for a work budget.
  const readClock = typeof transformClock === 'function' ? transformClock
    : () => globalThis.performance?.now ? globalThis.performance.now() : Date.now();
  const started = readClock();
  function check() {
    if (shouldAbort?.()) throw new TypeError('projection-capture-cancelled');
    if (!deterministic && readClock() - started >= 250) throw new TypeError('projection-capture-deadline');
  }
  function scalarCost(value) {
    if (value == null || typeof value === 'boolean') return 1;
    const t = typeof value;
    if (t === 'number') {
      if (Number.isFinite(value)) return 1;
      throw new TypeError('projection-non-data');
    }
    if (t === 'string') {
      if (value.length > PROJECTION_LIMITS.string) throw new TypeError('projection-string-budget');
      return value.length + 1;
    }
    if (t === 'bigint') {
      if (value >= MAX_PROJECTION_BIGINT || value <= MIN_PROJECTION_BIGINT) throw new TypeError('projection-bigint-budget');
      return 128;
    }
    if (t !== 'object') throw new TypeError('projection-non-data');
    return null;
  }
  function chargeData(work) {
    if (work.nodes) {
      dataCertification.nodes += work.nodes;
      if (dataCertification.nodes > DATA_CERTIFICATION_LIMITS.nodes) throw new TypeError('projection-data-certification-budget');
    }
    if (work.edges) {
      dataCertification.edges += work.edges;
      if (dataCertification.edges > DATA_CERTIFICATION_LIMITS.edges) throw new TypeError('projection-data-certification-budget');
    }
    if (work.expandedUnits) {
      dataCertification.expandedUnits += work.expandedUnits;
      if (dataCertification.expandedUnits > DATA_CERTIFICATION_LIMITS.expandedUnits) throw new TypeError('projection-data-certification-budget');
    }
  }
  function eligible(value, active = null, depth = 1) {
    check();
    if (value === null || typeof value !== 'object') return 0;
    if (!Object.isFrozen(value) || depth > PROJECTION_LIMITS.depth) return null;
    if (active !== null && active.has(value)) return null;
    if (data.eligibility.has(value)) return data.eligibility.get(value);
    dataCertification.nodes += 1;
    if (dataCertification.nodes > DATA_CERTIFICATION_LIMITS.nodes) throw new TypeError('projection-data-certification-budget');
    eligibilityNodes++;
    const { entryKeys, entryValues } = readOwnData(value, DATA_CERTIFICATION_LIMITS.edges - dataCertification.edges, check);
    dataCertification.edges += entryKeys.length;
    if (dataCertification.edges > DATA_CERTIFICATION_LIMITS.edges) throw new TypeError('projection-data-certification-budget');
    eligibilityEdges += entryKeys.length;
    const seenActive = active ?? new WeakSet();
    seenActive.add(value);
    let height = 1;
    for (let i = 0; i < entryKeys.length; i += 1) {
      if (entryKeys[i] === 'uses') continue;
      const childHeight = eligible(entryValues[i], seenActive, depth + 1);
      if (childHeight == null) { height = null; break; }
      if (childHeight + 1 > height) height = childHeight + 1;
    }
    seenActive.delete(value);
    data.eligibility.set(value, height);
    return height;
  }
  function certifyData(value, depth) {
    // A scalar-only leaf has no descendants to compact. Keep its ordinary
    // record instead of allocating a separate certificate for the same node.
    if (!data || !(eligible(value) > 1)) return null;
    let certificate = data.certificates.get(value);
    if (!certificate) {
      // The existing bounded observer validates all descriptors, scalar limits,
      // cycles and origins. Eligibility alone is never a data certificate.
      // Reuse each immutable subtree together with its normalization guard.
      // A shared origin-bearing description must not be walked again for each
      // owning record; the exact owner references are still observed outside.
      const observed = captureIrData([value], shouldAbort, immutable, false, null, data.guards, deterministic, transformClock);
      chargeData(observed.metrics);
      for (const key of Object.keys(certification)) {
        certification[key] += observed.originCertification?.[key] ?? 0;
        if (certification[key] > ORIGIN_CERTIFICATION_LIMITS[key]) throw new TypeError('projection-origin-certification-budget');
      }
      const height = immutable.get(value);
      if (height == null) throw new TypeError('projection-data-not-immutable');
      certificate = { height, check:normalizationChecks.get(observed) };
      data.certificates.set(value, certificate);
    }
    if (depth + certificate.height - 1 > PROJECTION_LIMITS.depth) throw new TypeError('projection-depth-budget');
    dataGuards.push(certificate.check);
    return certificate.height;
  }
  function visit(value, depth) {
    check();
    const primitive = scalarCost(value);
    if (primitive != null) return primitive;
    if (depth > PROJECTION_LIMITS.depth) throw new TypeError('projection-depth-budget');
    const cachedHeight = data || normalizationGuards && !normalizationGuards.has(value) ? null : immutable?.get(value);
    if (cachedHeight != null) {
      if (depth + cachedHeight - 1 > PROJECTION_LIMITS.depth) throw new TypeError('projection-depth-budget');
      if (normalizationGuards) dataGuards.push(normalizationGuards.get(value));
      return 1;
    }
    if (seen.has(value)) return 1;
    if (nodes >= PROJECTION_LIMITS.nodes) throw new TypeError('projection-node-budget');
    nodes++;
    const certifiedHeight = certifyData(value, depth);
    if (certifiedHeight != null) { seen.set(value, certifiedHeight); return 1; }
    // Cycles remain ordinary live observations, even if some members are frozen.
    seen.set(value, 1);
    const ownFrozen = Object.isFrozen(value);
    const { entryKeys, entryValues } = readOwnData(value, PROJECTION_LIMITS.edges - edges, check);
    edges += entryKeys.length;
    records.push({ value, prototype:Object.getPrototypeOf(value), entryKeys, entryValues, ownFrozen,
      arrayLength:Array.isArray(value) ? value.length : null });
    let cost = 1, height = 1, stable = immutable != null && Object.isFrozen(value);
    for (let i = 0; i < entryKeys.length; i++) {
      const key = entryKeys[i], child = entryValues[i];
      if (key.length > PROJECTION_LIMITS.string) throw new TypeError('projection-key-budget');
      // `uses` is the reverse SSA index, not execution semantics. Keep its
      // field identity bound without recursively pulling unrelated users into
      // the producer expression's graph.
      const childCost = key === 'uses' ? 1 : visit(child,depth+1);
      cost += key.length + childCost + 1;
      if (immutable && key !== 'uses' && child !== null && typeof child === 'object') {
        const childHeight = immutable.get(child);
        height = Math.max(height, (childHeight ?? seen.get(child)) + 1);
        stable &&= childHeight != null;
      }
      if (cost > PROJECTION_LIMITS.expandedUnits) throw new TypeError('projection-expansion-budget');
    }
    seen.set(value, height);
    if (stable) {
      immutable.set(value, height);
      if (normalizationGuards) {
        const guards = [];
        for (let i = 0; i < entryKeys.length; i++) {
          const child = entryValues[i];
          if (entryKeys[i] !== 'uses' && child !== null && typeof child === 'object') guards.push(normalizationGuards.get(child));
        }
        const current = normalizationGuard(isReusableOriginSet(value) ? [value] : [], guards);
        normalizationGuards.set(value, current);
        dataGuards.push(current);
      }
    }
    return cost;
  }
  if (graph) {
    // No immutable subtree is skipped here: graph depth is rooted distance,
    // whereas cached heights belong to the ordinary nested-data observer.
    const enqueue = (value, depth) => {
      check();
      const primitive = scalarCost(value);
      if (primitive != null) return primitive;
      if (depth > PROJECTION_LIMITS.depth) throw new TypeError('projection-depth-budget');
      if (seen.has(value)) return 1;
      if (nodes >= PROJECTION_LIMITS.nodes) throw new TypeError('projection-node-budget');
      nodes++; seen.set(value, 1);
      if (canonicalOrigins && isReusableOriginSet(value)) {
        // The private origin issuer establishes normalization provenance; this
        // ordinary nested capture independently certifies recursive immutable
        // plain data, scalar limits and height. Merely Object.freeze() is not
        // sufficient. No public description registers an observation here.
        const certificate = captureIrData([value], shouldAbort, immutable, false, null, null, deterministic, transformClock);
        check();
        for (const key of Object.keys(certification)) {
          certification[key] += certificate.metrics[key];
          if (certification[key] > ORIGIN_CERTIFICATION_LIMITS[key]) throw new TypeError('projection-origin-certification-budget');
        }
        const height = immutable.get(value);
        if (height == null) throw new TypeError('projection-origin-not-immutable');
        if (depth + height - 1 > PROJECTION_LIMITS.depth) throw new TypeError('projection-depth-budget');
        originCertificates.push(value);
        return 1;
      }
      if (certifyData(value, depth) != null) return 1;
      const ownFrozen = Object.isFrozen(value);
      const { entryKeys, entryValues } = readOwnData(value, PROJECTION_LIMITS.edges - edges, check);
      edges += entryKeys.length;
      records.push({ value, depth, prototype:Object.getPrototypeOf(value), entryKeys, entryValues, ownFrozen,
        arrayLength:Array.isArray(value) ? value.length : null });
      return 1;
    };
    const charge = cost => {
      expandedUnits += cost;
      if (expandedUnits > PROJECTION_LIMITS.expandedUnits) throw new TypeError('projection-expansion-budget');
    };
    for (const root of roots) charge(enqueue(root, 1));
    for (let index = 0; index < records.length; index++) {
      const { entryKeys, entryValues, depth } = records[index];
      for (let i = 0; i < entryKeys.length; i++) {
        const key = entryKeys[i], child = entryValues[i];
        if (key.length > PROJECTION_LIMITS.string) throw new TypeError('projection-key-budget');
        charge(key.length + 1 + (key === 'uses' ? 1 : enqueue(child, depth + 1)));
      }
    }
    // Bottom-up immutable certification is linear in the observed graph.
    // Mutable descendants and frozen cycles never enter the ready queue.
    const parents = new WeakMap(), ready = [];
    for (const record of records) {
      check();
      if (!Object.isFrozen(record.value)) continue;
      record.pending = 0; record.height = 1;
      for (let i = 0; i < record.entryKeys.length; i++) {
        const child = record.entryValues[i];
        if (record.entryKeys[i] === 'uses' || child === null || typeof child !== 'object') continue;
        const height = immutable.get(child);
        if (height != null) record.height = Math.max(record.height, height + 1);
        else {
          record.pending++;
          if (!parents.has(child)) parents.set(child, []);
          parents.get(child).push(record);
        }
      }
      if (!record.pending) ready.push(record);
    }
    for (let index = 0; index < ready.length; index++) {
      check();
      const record = ready[index];
      immutable.set(record.value, record.height);
      for (const parent of parents.get(record.value) || []) {
        parent.height = Math.max(parent.height, record.height + 1);
        if (!--parent.pending) ready.push(parent);
      }
    }
  } else {
    for (const root of roots) {
      expandedUnits += visit(root,1);
      if (expandedUnits > PROJECTION_LIMITS.expandedUnits) throw new TypeError('projection-expansion-budget');
    }
  }
  check();
  const normalizationCurrent = normalizationGuard(originCertificates, dataGuards);
  const frozenRecords = [];
  const mutableRecords = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (rec.ownFrozen) frozenRecords.push(rec);
    else mutableRecords.push(rec);
  }
  const memoId = {};
  function matches(writes = null) {
    const batch = currentValidationBatch;
    if (batch !== null && (writes === null || Array.isArray(writes))) {
      const known = batch.known(memoId, writes);
      if (known !== undefined) return known;
      const result = matchesBody(writes);
      batch.remember(memoId, writes, result, () => matchesBody(writes));
      return result;
    }
    return matchesBody(writes);
  }
  function matchesBody(writes = null) {
    return matchesBodyCore(writes);
  }
  function matchesBodyCore(writes = null) {
    try {
      // Envelopes and descendants cannot change after certification. Parent
      // fields still bind the exact envelope identity; copied/equal origins or
      // an ambient normalization-hook change cannot refresh an old binding.
      if (!normalizationCurrent()) return false;
      if (writes == null) {
        for (let i = 0; i < frozenRecords.length; i += 1) {
          const rec = frozenRecords[i];
          if (!Object.isFrozen(rec.value) || Object.getPrototypeOf(rec.value) !== rec.prototype) return false;
        }
        for (let i = 0; i < mutableRecords.length; i += 1) {
          const rec = mutableRecords[i];
          const value = rec.value;
          if (Object.getPrototypeOf(value) !== rec.prototype) return false;
          const arrayLength = rec.arrayLength;
          if (arrayLength != null) {
            const currentLength = Object.getOwnPropertyDescriptor(value, 'length')?.value;
            if (currentLength !== arrayLength) return false;
            const keys = Reflect.ownKeys(value);
            if (keys.length !== arrayLength + 1) return false;
          } else {
            const keys = Reflect.ownKeys(value);
            if (keys.length !== rec.entryKeys.length) return false;
          }
          const entryKeys = rec.entryKeys;
          const entryValues = rec.entryValues;
          for (let j = 0; j < entryKeys.length; j += 1) {
            const descriptor = Object.getOwnPropertyDescriptor(value, entryKeys[j]);
            if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable
                || !Object.is(descriptor.value, entryValues[j])) return false;
          }
        }
        return true;
      }
      if (!Array.isArray(writes) || writes.length > PROJECTION_LIMITS.nodes) return false;
      const changed = new WeakMap();
      for (const write of writes) {
        const own = key => Object.getOwnPropertyDescriptor(write, key)?.value;
        const object = own('object'), key = own('key');
        if (!object || typeof object !== 'object' || typeof key !== 'string') return false;
        if (!changed.has(object)) changed.set(object, new Map());
        const byKey = changed.get(object);
        if (!byKey.has(key)) byKey.set(key, []);
        const beforePresent = own('beforePresent'), afterPresent = own('afterPresent');
        if ((beforePresent !== undefined && typeof beforePresent !== 'boolean')
            || (afterPresent !== undefined && typeof afterPresent !== 'boolean')
            || (beforePresent === false && own('before') !== undefined)
            || (afterPresent === false && own('after') !== undefined)) return false;
        byKey.get(key).push({ before:own('before'), after:own('after'), beforePresent, afterPresent });
      }
      for (const {value,prototype,entryKeys,entryValues,arrayLength,ownFrozen} of records) {
        // Frozen own data/prototype cannot change. Descendants still have
        // their own records, including mutable children and cyclic graphs.
        // Capture this fact BEFORE reading fields: freezing a changed object
        // later must never refresh the original observation.
        // Recheck liveness: a frozen target may still be behind a revoked or
        // throwing Proxy. Object.isFrozen probes its descriptor invariants,
        // while ordinary frozen objects use the engine's integrity fast path.
        if (ownFrozen && !changed.has(value)) {
          if (!Object.isFrozen(value) || Object.getPrototypeOf(value)!==prototype) return false;
          continue;
        }
        if (Object.getPrototypeOf(value)!==prototype) return false;
        const currentLength = arrayLength == null ? null : Object.getOwnPropertyDescriptor(value, 'length')?.value;
        if (arrayLength != null && currentLength !== arrayLength) {
          // Dense append only, with BOTH the actual length-write chain and each
          // new index recorded. This comparator still grants no writer authority.
          if (!Number.isSafeInteger(currentLength) || currentLength < arrayLength || currentLength > PROJECTION_LIMITS.edges) return false;
          let expected = arrayLength, started = false;
          for (const write of changed.get(value)?.get('length') || []) {
            if (!started && !Object.is(write.before, expected)) continue;
            started = true;
            if (write.beforePresent === false || write.afterPresent === false || !Object.is(write.before, expected)
                || !Number.isSafeInteger(write.after) || write.after < expected) return false;
            expected = write.after;
          }
          if (!started || expected !== currentLength) return false;
        }
        const keys=Reflect.ownKeys(value);
        if (arrayLength != null && keys.length !== currentLength + 1) return false;
        // REG-PROJECTION-KEYS: a range update usually preserves every key.
        // A deletion plus an unrelated addition can preserve the count too,
        // so compare identities before skipping the added-property check.
        const checkAdded = arrayLength == null
          ? keys.length !== entryKeys.length || (changed.has(value) && keys.some((key, i) => key !== entryKeys[i]))
          : currentLength > arrayLength;
        if (checkAdded) {
          // Only an explicitly described absent-to-own-data write can account
          // for a new field. This remains pure matching, never writer admission.
          const originalKeys = new Set(entryKeys);
          for (const key of keys) if (!originalKeys.has(key)) {
            if (arrayLength != null && key === 'length') continue;
            if (arrayLength != null && (typeof key !== 'string' || !ARRAY_INDEX_RE.test(key)
                || Number(key) < arrayLength || Number(key) >= currentLength)) return false;
            const writes = changed.get(value)?.get(key), first = writes?.[0];
            if (!first || first.beforePresent !== false || first.before !== undefined) return false;
            let expected = first.after, present = first.afterPresent !== false;
            for (const write of writes.slice(1)) {
              if ((write.beforePresent !== false) !== present || !Object.is(write.before, expected)) return false;
              expected = write.after; present = write.afterPresent !== false;
            }
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!present || !descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable
                || !Object.is(descriptor.value, expected)) return false;
          }
        }
        for (let j = 0; j < entryKeys.length; j += 1) {
          const key = entryKeys[j], previous = entryValues[j];
          const descriptor=Object.getOwnPropertyDescriptor(value,key);
          if (descriptor && (!Object.hasOwn(descriptor,'value') || !descriptor.enumerable)) return false;
          if (!descriptor || !Object.is(descriptor.value,previous)) {
            if (arrayLength != null && !descriptor) return false;
            let expected = previous, present = true, started = false;
            for (const write of changed.get(value)?.get(key) || []) {
              if (!started && (write.beforePresent === false || !Object.is(write.before, expected))) continue;
              started = true;
              if ((write.beforePresent !== false) !== present || !Object.is(write.before, expected)) return false;
              expected = write.after; present = write.afterPresent !== false;
            }
            if (!started || !!descriptor !== present || descriptor && !Object.is(descriptor.value, expected)) return false;
          }
        }
      }
      return true;
    } catch { return false; }
  }
  const observation = Object.freeze({metrics:Object.freeze({nodes,edges,expandedUnits}),
    ...(canonicalOrigins ? { originCertification:Object.freeze({ envelopes:originCertificates.length,
      ...certification }) } : {}),
    ...(data ? { dataCertification:Object.freeze({ envelopes:dataGuards.length,
      eligibilityNodes, eligibilityEdges, ...dataCertification }) } : {}), matches:() => matches(),
    // Data matching is not write authority. Callers must authenticate the actual
    // writer and bind its new object graphs before supplying a transition list.
    matchesThroughWrites:writes => matches(writes),
  });
  normalizationChecks.set(observation, normalizationCurrent);
  return observation;
}

// Keep a separate cache per writer. Only immutable lists can be reused.
export function createWriteListCombiner() {
  const combinedWriteListCache = new WeakMap();
  return function combinedWriteList(first, second) {
    if (!second || second.length === 0) return first;
    if (!first || first.length === 0) return second;
    if (!Object.isFrozen(first) || !Object.isFrozen(second)) {
      return Object.freeze([...first, ...second]);
    }
    let bySecond = combinedWriteListCache.get(first);
    if (!bySecond) combinedWriteListCache.set(first, bySecond = new WeakMap());
    let combined = bySecond.get(second);
    if (!combined) {
      combined = Object.freeze([...first, ...second]);
      bySecond.set(second, combined);
    }
    return combined;
  };
}
