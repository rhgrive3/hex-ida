import { deepFreeze, lossyTypeWitness, stableDigest, stableStringify } from '../core/identity/index.js';
import { createOperationIdentity, assertIdentityMatch } from '../phase12/identity.js';

export const CHANGELOG_SCHEMA_VERSION = 'hex-project-operation-v1';
export const CHECKPOINT_SCHEMA_VERSION = 'hex-project-checkpoint-v2';
const LEGACY_CHECKPOINT_SCHEMA_VERSION = 'hex-project-checkpoint-v1';
const MEANINGFUL_FACTS = new Set(['name', 'type', 'struct', 'confirmation', 'patch']);
const OPERATION_ACTIONS = new Set(['set', 'remove', 'resolve', 'resurrect']);
// Factory provenance is not a transport grant or a payload-integrity proof.
// Never infer canonical identity validation from an untrusted schema tag.
const CANONICAL_PROJECT_OPERATIONS = new WeakSet();

// #8856 — unresolved remote ingress is session-lifetime retained state, so a
// per-envelope budget is not enough. These ceilings bound how much
// missing-dependency backlog one session (and one actor inside it) may retain.
export const PENDING_BUDGET_REASON = 'changelog-pending-budget-exceeded';
export const PENDING_SUMMARY_LIMIT = 256;
const DEFAULT_MAX_PENDING_OPERATIONS = 512;
const DEFAULT_MAX_PENDING_OPERATIONS_PER_ACTOR = 128;
const MAX_PENDING_OPERATIONS_CEILING = 16384;
const DEFAULT_MAX_PENDING_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_BYTES_CEILING = 128 * 1024 * 1024;
const PENDING_CANONICAL_BYTES = new WeakMap();

function pendingLimit(value, fallback, max, code) {
  const n = value == null ? fallback : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > max) throw new TypeError(code);
  return n;
}

function canonicalOperationBytes(operation) {
  if (operation != null && typeof operation === 'object') {
    const cached = PENDING_CANONICAL_BYTES.get(operation);
    if (cached !== undefined) return cached;
  }
  const text = stableStringify(operation);
  const bytes = typeof TextEncoder === 'undefined' ? text.length : new TextEncoder().encode(text).length;
  if (operation != null && typeof operation === 'object') PENDING_CANONICAL_BYTES.set(operation, bytes);
  return bytes;
}

// One pass over the retained set. The retained set is itself capped by the
// configured ceilings, so retained-state accounting can never scan a backlog an
// actor grew without limit.
function retainedPendingProjection(pending, actorIdentity = null) {
  let operations = 0;
  let bytes = 0;
  let actorOperations = 0;
  for (const operation of pending.values()) {
    operations += 1;
    bytes += canonicalOperationBytes(operation);
    if (actorIdentity != null && operation.authorIdentity === actorIdentity) actorOperations += 1;
  }
  return { operations, bytes, actorOperations };
}

function restoredPendingWithinBudget(pending, limits) {
  if (pending.size > limits.maxPendingOperations) return false;
  const actors = new Map();
  let bytes = 0;
  for (const operation of pending.values()) {
    bytes += canonicalOperationBytes(operation);
    if (bytes > limits.maxPendingBytes) return false;
    const actor = operation.authorIdentity ?? null;
    const count = (actors.get(actor) ?? 0) + 1;
    if (count > limits.maxPendingOperationsPerActor) return false;
    actors.set(actor, count);
  }
  return true;
}

function invalidShapeError(code, structured) {
  const error = new TypeError(code);
  // A non-string value supplied for a scalar identity component is a structured
  // identity-coercion violation (#5990): it must fail loud, never be coerced or
  // silently rejected. A missing/empty field is an ordinary validation failure.
  error.identityStructureInvalid = !!structured;
  return error;
}
function required(value, code) {
  if (typeof value !== 'string') throw invalidShapeError(code, value != null);
  const text = value.trim();
  // NUL is reserved as the internal fact-key tuple separator. An identity that
  // embeds it is a fact-key injection (#4528) and must fail loud, exactly like a
  // structured (non-string) identity coercion (#5990). A plain missing/blank
  // field is an ordinary validation failure that the apply boundary rejects.
  if (text.includes('\u0000')) throw invalidShapeError(code, true);
  if (!text) throw invalidShapeError(code, false);
  return text;
}
function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(clone);
  const out = {};
  for (const [key, item] of Object.entries(value)) Object.defineProperty(out, key, { value: clone(item), enumerable: true, configurable: true, writable: true });
  return out;
}
function list(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw invalidShapeError('operation-causal-parents-invalid', false);
  return [...new Set(value.map((parent) => required(parent, 'operation-causal-parent-invalid')))].sort();
}
function factKey(target, kind) { return `${target}\u0000${kind}`; }

// #8869 — a canonical operation ID commits to semantic content, so every stored
// field must be immutable for the object's lifetime. `deepFreeze()` cannot freeze
// binary views/buffers, Map/Set-style collections, Dates, or RegExps, so those
// leaves are re-encoded into owned immutable canonical records *before* the
// generated ID is computed. JSON-safe payloads keep their existing identity.
export const IMMUTABLE_BYTES_MARKER = '$immutableBytes';
const IMMUTABLE_DATE_MARKER = '$immutableDate';
const IMMUTABLE_REGEXP_MARKER = '$immutableRegExp';
const IMMUTABLE_COLLECTION_MARKER = '$immutableCollection';
const MUTABLE_COLLECTION_REASON = 'operation-mutable-collection-forbidden';
const INVALID_DATE_REASON = 'identity-invalid-date';

function isMutableCollectionView(value) {
  if (value instanceof WeakMap || value instanceof WeakSet) return true;
  try { Map.prototype.has.call(value, undefined); return true; } catch { }
  try { Set.prototype.has.call(value, undefined); return true; } catch { return false; }
}

function internalClassOf(value) { return Object.prototype.toString.call(value).slice(8, -1); }

// Shared-memory state must never be laundered into an owned canonical record.
// `immutableBytesRecord` copies bytes out of a buffer, which would let a
// SharedArrayBuffer-backed payload survive the snapshot boundary that keeps
// shared state from crossing the remote ingress gate. The boundary detector
// here matches the one in remote-authority.js so both views agree.
const SHARED_ARRAY_BUFFER_BYTE_LENGTH = typeof SharedArrayBuffer === 'undefined'
  ? null
  : Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get ?? null;

function isSharedMemoryValue(value) {
  if (!SHARED_ARRAY_BUFFER_BYTE_LENGTH || value == null || typeof value !== 'object') return false;
  try {
    SHARED_ARRAY_BUFFER_BYTE_LENGTH.call(value);
    return true;
  } catch { }
  if (!ArrayBuffer.isView(value)) return false;
  try {
    SHARED_ARRAY_BUFFER_BYTE_LENGTH.call(value.buffer);
    return true;
  } catch {
    return false;
  }
}

function immutableBytesRecord(value) {
  const bytes = ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value);
  return { [IMMUTABLE_BYTES_MARKER]: { type: internalClassOf(value), bytes: Array.from(bytes) } };
}

// Map/Set identity stays order-insensitive exactly like the existing canonical
// digest entries, but the published record can no longer be mutated in place.
function immutableCollectionRecord(kind, entries, path) {
  const canonical = entries.map((entry) => entry.map((item) => canonicalImmutableContent(item, path)));
  canonical.sort((left, right) => {
    const a = stableStringify(left);
    const b = stableStringify(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return { [IMMUTABLE_COLLECTION_MARKER]: { kind, entries: canonical } };
}

function canonicalImmutableContent(value, path = []) {
  if (value === null) return null;
  const type = typeof value;
  if (type !== 'object') {
    // Functions and symbols cannot be cloned into an owned canonical record and
    // must not be laundered into a digest-invisible null.
    if (type === 'function' || type === 'symbol') throw new TypeError('operation-payload-type-unsupported');
    return value;
  }
  if (path.includes(value)) throw new TypeError('operation-payload-cyclic');
  const classOf = internalClassOf(value);
  if (ArrayBuffer.isView(value) || classOf === 'ArrayBuffer' || classOf === 'SharedArrayBuffer') {
    // #8751 boundary: shared memory is left intact (never copied into an owned
    // record) so the remote snapshot scan can still see it and fail closed.
    if (isSharedMemoryValue(value)) return value;
    return immutableBytesRecord(value);
  }
  if (classOf === 'Date' || value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new TypeError(INVALID_DATE_REASON);
    return { [IMMUTABLE_DATE_MARKER]: value.toISOString() };
  }
  if (classOf === 'RegExp' || value instanceof RegExp) {
    return { [IMMUTABLE_REGEXP_MARKER]: { source: String(value.source), flags: String(value.flags) } };
  }
  if (value instanceof Map || classOf === 'Map' || isMutableCollectionView(value)) {
    if (value instanceof WeakMap || value instanceof WeakSet) throw new TypeError(MUTABLE_COLLECTION_REASON);
    path.push(value);
    try {
      if (value instanceof Set || classOf === 'Set') return immutableCollectionRecord('Set', [...value].map((item) => [item]), path);
      if (!(value instanceof Map || classOf === 'Map')) throw new TypeError(MUTABLE_COLLECTION_REASON);
      return immutableCollectionRecord('Map', [...value.entries()].map(([key, item]) => [key, item]), path);
    } finally {
      path.pop();
    }
  }
  path.push(value);
  try {
    if (Array.isArray(value)) return value.map((item) => canonicalImmutableContent(item, path));
    const out = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(out, key, {
        value: canonicalImmutableContent(value[key], path),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    path.pop();
  }
}
function compareTombstones(a, b) {
  if (a.key < b.key) return -1;
  if (a.key > b.key) return 1;
  if (a.operationId < b.operationId) return -1;
  if (a.operationId > b.operationId) return 1;
  return 0;
}
function sortTombstones(state) {
  if (Array.isArray(state?.tombstones)) state.tombstones.sort(compareTombstones);
  return state;
}
// stableDigest intentionally normalizes a few values for general JSON-like
// identities. Operation payloads are retained by clone(), so bind any such
// lossy types to their existing type witness before hashing. JSON-safe values
// keep the historical digest bytes unchanged.
export function collaborationDigest(value) {
  const witness = lossyTypeWitness(value);
  return stableDigest(witness ? { value, valueTypes: witness } : value);
}
function payloadDigest(value) { return collaborationDigest(value); }
function factStateFingerprint(record) {
  const values = record.values.map((item) => ({ operationId: item.operationId, value: item.value }));
  // Preserve the existing unresolved fingerprint contract. Once a winner is
  // selected, bind that semantic state into the CAS token as well.
  return record.resolvedOperationId == null
    ? payloadDigest(values)
    : payloadDigest({ values, resolvedOperationId: record.resolvedOperationId });
}
// The identity an operationId is bound to: everything that decides state
// semantics. Two operations sharing an ID must agree on all of it, otherwise
// replicas silently fork under an identical ID set (#5397).
function semanticDigest(operation) {
  return payloadDigest({
    projectIdentity: operation.projectIdentity,
    binaryIdentity: operation.binaryIdentity ?? null,
    targetEntityId: operation.targetEntityId,
    factKind: operation.factKind,
    action: operation.action,
    payload: operation.payload ?? null,
    beforeFingerprint: operation.beforeFingerprint ?? null,
    causalParents: operation.causalParents ?? [],
  });
}

export function createProjectOperation(input = {}) {
  if (input.schemaVersion != null && input.schemaVersion !== CHANGELOG_SCHEMA_VERSION) throw new TypeError('operation-schema-version-unsupported');
  const projectIdentity = required(input.projectIdentity ?? input.projectId, 'operation-project-identity-required');
  const targetEntityId = required(input.targetEntityId ?? input.entityId, 'operation-target-entity-required');
  const factKind = required(input.factKind, 'operation-fact-kind-required');
  const actionInput = input.action ?? 'set';
  if (typeof actionInput !== 'string' || !actionInput.trim()) throw new TypeError('operation-action-required');
  const action = actionInput;
  if (!OPERATION_ACTIONS.has(action)) throw new TypeError('operation-action-unsupported');
  const payload = canonicalImmutableContent(input.payload ?? input.value ?? null);
  const beforeFingerprintInput = input.beforeFingerprint;
  const beforeFingerprint = beforeFingerprintInput == null ? null : beforeFingerprintInput;
  if (beforeFingerprint !== null && (typeof beforeFingerprint !== 'string' || !beforeFingerprint.trim())) throw new TypeError('operation-before-fingerprint-invalid');
  const operationIdInput = input.operationId;
  let operationId = operationIdInput == null ? null : required(operationIdInput, 'operation-id-required');
  const binaryIdentityInput = input.binaryIdentity;
  const binaryIdentity = binaryIdentityInput == null ? null : required(binaryIdentityInput, 'operation-binary-identity-invalid');
  let causalParents = null;
  if (operationId === null) {
    causalParents = list(input.causalParents);
    operationId = required(`op:${collaborationDigest({ projectIdentity, binaryIdentity, targetEntityId, factKind, action, payload, beforeFingerprint, causalParents })}`, 'operation-id-required');
  }
  const authorIdentity = input.authorIdentity == null ? null : required(input.authorIdentity, 'operation-author-identity-invalid');
  const deviceIdentity = input.deviceIdentity == null ? null : required(input.deviceIdentity, 'operation-device-identity-invalid');
  const timestampHint = input.timestampHint == null ? null : String(input.timestampHint);
  if (causalParents === null) causalParents = list(input.causalParents);
  const operation = {
    schemaVersion: CHANGELOG_SCHEMA_VERSION,
    operationId,
    projectIdentity,
    binaryIdentity,
    authorIdentity,
    deviceIdentity,
    timestampHint,
    causalParents,
    targetEntityId,
    factKind,
    action,
    beforeFingerprint,
    payload,
    provenance: canonicalImmutableContent(input.provenance || { source: 'local', actorIdentity: input.authorIdentity || null }),
  };
  deepFreeze(operation);
  CANONICAL_PROJECT_OPERATIONS.add(operation);
  return operation;
}

export function isCanonicalProjectOperation(value) {
  return CANONICAL_PROJECT_OPERATIONS.has(value);
}

function requireCanonicalProjectOperation(input) {
  return isCanonicalProjectOperation(input) ? input : createProjectOperation(input);
}

// The remote gate expects malformed records to normalize to no authority.
// Throwing ingress APIs use the same validator without swallowing its error.
export function canonicalizeProjectOperation(input) {
  try { return requireCanonicalProjectOperation(input); }
  catch { return null; }
}

function rememberRestoredOperation(map, operation) {
  const existing = map.get(operation.operationId);
  if (existing && semanticDigest(existing) !== semanticDigest(operation)) throw new TypeError('operation-id-content-mismatch');
  if (!existing) map.set(operation.operationId, operation);
}

function operationActionReason(action) {
  if (typeof action !== 'string') return 'operation-action-required';
  return OPERATION_ACTIONS.has(action) ? null : 'operation-action-unsupported';
}

function rawActionRejection(input) {
  if (input?.schemaVersion !== CHANGELOG_SCHEMA_VERSION) return null;
  const reason = operationActionReason(input.action);
  return reason ? Object.freeze({ status: 'rejected', reason }) : null;
}

export function compareOperationId(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareOperations(a, b) { return compareOperationId(a.operationId, b.operationId); }
function checkpointPayloadDigest(state, operationIds, pendingOperations, resolutionOperations = []) {
  return payloadDigest(resolutionOperations.length
    ? { state, operationIds, pendingOperations, resolutionOperations }
    : { state, operationIds, pendingOperations });
}

function isCheckpointPlaceholder(op) { return op?.provenance?.source === 'checkpoint' && op?.targetEntityId === 'checkpoint' && op?.factKind === 'checkpoint'; }

export function orderOperations(operations = [], existingIds = new Set()) {
  const unique = new Map();
  for (const input of operations) {
    const operation = requireCanonicalProjectOperation(input);
    const existing = unique.get(operation.operationId);
    if (existing) {
      if (semanticDigest(existing) !== semanticDigest(operation)) throw new TypeError('operation-id-content-mismatch');
      continue;
    }
    unique.set(operation.operationId, operation);
  }
  const seen = new Set(existingIds);
  const inDegree = new Map();
  const dependents = new Map();
  let ready = [];
  for (const [opId, operation] of unique) {
    let missing = 0;
    for (const parent of operation.causalParents) {
      if (seen.has(parent)) continue;
      missing += 1;
      if (unique.has(parent)) {
        let list = dependents.get(parent);
        if (!list) { list = []; dependents.set(parent, list); }
        list.push(opId);
      }
    }
    inDegree.set(opId, missing);
    if (missing === 0) ready.push(operation);
  }
  ready.sort(compareOperations);
  const ordered = [];
  const processed = new Set();
  while (ready.length) {
    const nextReady = [];
    for (const operation of ready) {
      ordered.push(operation);
      processed.add(operation.operationId);
      seen.add(operation.operationId);
      const children = dependents.get(operation.operationId);
      if (!children) continue;
      for (const childId of children) {
        const deg = inDegree.get(childId) - 1;
        inDegree.set(childId, deg);
        if (deg === 0) nextReady.push(unique.get(childId));
      }
    }
    nextReady.sort(compareOperations);
    ready = nextReady;
  }
  const unresolved = [];
  if (processed.size < unique.size) {
    for (const [opId, operation] of unique) {
      if (!processed.has(opId)) unresolved.push(operation);
    }
    unresolved.sort(compareOperations);
  }
  return Object.freeze({ ordered, unresolved });
}

function emptyState(projectIdentity, binaryIdentity) {
  return { schemaVersion: CHANGELOG_SCHEMA_VERSION, projectIdentity, binaryIdentity: binaryIdentity || null, facts: {}, conflicts: [], tombstones: [], unresolved: [] };
}

function cloneState(state) { return clone(state); }

function validateRestoredStateFactKeys(state, projectIdentity, binaryIdentity) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new TypeError('changelog-state-invalid');
  const stateProjectIdentity = required(state.projectIdentity, 'changelog-state-project-identity-invalid');
  if (stateProjectIdentity !== projectIdentity) throw new TypeError('changelog-state-project-identity-mismatch');
  const stateBinaryIdentity = state.binaryIdentity == null ? null : required(state.binaryIdentity, 'changelog-state-binary-identity-invalid');
  if (stateBinaryIdentity !== binaryIdentity) throw new TypeError('changelog-state-binary-identity-mismatch');
  state.projectIdentity = stateProjectIdentity;
  state.binaryIdentity = stateBinaryIdentity;
  const facts = state.facts ?? {};
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) throw new TypeError('changelog-state-facts-invalid');
  for (const [key, record] of Object.entries(facts)) {
    const targetEntityId = required(record?.targetEntityId, 'changelog-state-target-entity-invalid');
    const factKind = required(record?.factKind, 'changelog-state-fact-kind-invalid');
    if (key !== factKey(targetEntityId, factKind) || record?.key !== key) throw new TypeError('changelog-state-fact-key-invalid');
    if (record?.resolutionOperationId != null) {
      const resolutionOperationId = required(record.resolutionOperationId, 'changelog-state-resolution-operation-id-invalid');
      if (resolutionOperationId !== record.resolutionOperationId) throw new TypeError('changelog-state-resolution-operation-id-invalid');
    }
  }
  const tombstones = state.tombstones ?? [];
  if (!Array.isArray(tombstones)) throw new TypeError('changelog-state-tombstones-invalid');
  for (const tombstone of tombstones) {
    const targetEntityId = required(tombstone?.targetEntityId, 'changelog-state-target-entity-invalid');
    const factKind = required(tombstone?.factKind, 'changelog-state-fact-kind-invalid');
    if (tombstone?.key !== factKey(targetEntityId, factKind)) throw new TypeError('changelog-state-fact-key-invalid');
  }
  return state;
}

function validateRestoredResolutionAuthority(state, operations, projectIdentity, binaryIdentity) {
  for (const record of Object.values(state.facts ?? {})) {
    if (record?.resolutionOperationId == null) continue;
    const resolutionOperationId = required(record.resolutionOperationId, 'changelog-state-resolution-operation-id-invalid');
    const resolvedOperationId = required(record.resolvedOperationId, 'changelog-state-resolved-operation-id-invalid');
    if (resolvedOperationId !== record.resolvedOperationId) throw new TypeError('changelog-state-resolved-operation-id-invalid');
    const operation = operations.get(resolutionOperationId);
    if (!operation
      || operation.action !== 'resolve'
      || operation.projectIdentity !== projectIdentity
      || (operation.binaryIdentity ?? null) !== binaryIdentity
      || operation.targetEntityId !== record.targetEntityId
      || operation.factKind !== record.factKind
      || operation.payload?.operationId !== resolvedOperationId) {
      throw new TypeError('changelog-state-resolution-operation-provenance-invalid');
    }
  }
}

function permanentlyBlockedOp(log, operationId) {
  return (log.state?.unresolved || []).some((item) => item?.operationId === operationId && item?.reason === 'tombstone-protects-state');
}

export class ChangeLog {
  constructor(options = {}) {
    this.projectIdentity = required(options.projectIdentity ?? options.projectId, 'changelog-project-identity-required');
    this.binaryIdentity = options.binaryIdentity == null ? null : required(options.binaryIdentity, 'changelog-binary-identity-invalid');
    const restoredState = options.state == null ? emptyState(this.projectIdentity, this.binaryIdentity) : options.state;
    this.state = validateRestoredStateFactKeys(cloneState(restoredState), this.projectIdentity, this.binaryIdentity);
    sortTombstones(this.state);
    this.operations = new Map();
    for (const input of options.operations ?? []) {
      rememberRestoredOperation(this.operations, requireCanonicalProjectOperation(input));
    }
    validateRestoredResolutionAuthority(this.state, this.operations, this.projectIdentity, this.binaryIdentity);
    this.pending = new Map();
    for (const [key, input] of options.pending ?? []) {
      const operation = requireCanonicalProjectOperation(input);
      if (required(key, 'changelog-pending-key-invalid') !== operation.operationId) throw new TypeError('changelog-pending-id-mismatch');
      const applied = this.operations.get(operation.operationId);
      if (applied && semanticDigest(applied) !== semanticDigest(operation)) throw new TypeError('operation-id-content-mismatch');
      rememberRestoredOperation(this.pending, operation);
    }
    this.allowRemote = options.allowRemote === true;
    this.authorizedAuthors = new Set((options.authorizedAuthors ?? []).map((author) => required(author, 'changelog-author-identity-invalid')));
    this.maxPendingOperations = pendingLimit(options.maxPendingOperations, DEFAULT_MAX_PENDING_OPERATIONS, MAX_PENDING_OPERATIONS_CEILING, 'changelog-max-pending-operations-invalid');
    this.maxPendingOperationsPerActor = pendingLimit(options.maxPendingOperationsPerActor, DEFAULT_MAX_PENDING_OPERATIONS_PER_ACTOR, MAX_PENDING_OPERATIONS_CEILING, 'changelog-max-pending-per-actor-invalid');
    this.maxPendingBytes = pendingLimit(options.maxPendingBytes, DEFAULT_MAX_PENDING_BYTES, MAX_PENDING_BYTES_CEILING, 'changelog-max-pending-bytes-invalid');
    // A checkpoint must not be able to resurrect a backlog larger than the live
    // policy, otherwise the retained-state budget is only enforced on ingress.
    if (!restoredPendingWithinBudget(this.pending, this)) throw new TypeError(PENDING_BUDGET_REASON);
  }

  // #8856 — a newly unresolved operation is retained session state, so it must
  // clear the retained-state ceilings before anything is written. Re-admitting
  // an operation the log already retains never grows the backlog.
  #canRetainPending(operation) {
    if (this.pending.has(operation.operationId)) return true;
    if (this.pending.size + 1 > this.maxPendingOperations) return false;
    let bytes = canonicalOperationBytes(operation);
    if (bytes > this.maxPendingBytes) return false;
    let actorOperations = 0;
    for (const retained of this.pending.values()) {
      bytes += canonicalOperationBytes(retained);
      if (retained.authorIdentity === operation.authorIdentity) actorOperations += 1;
      if (bytes > this.maxPendingBytes || actorOperations + 1 > this.maxPendingOperationsPerActor) return false;
    }
    return bytes <= this.maxPendingBytes && actorOperations + 1 <= this.maxPendingOperationsPerActor;
  }

  #pendingBudgetRejection(operation) {
    return Object.freeze({
      status: 'rejected',
      reason: PENDING_BUDGET_REASON,
      operationId: operation.operationId,
      retainedPending: this.retainedPendingUsage(operation.authorIdentity ?? null),
      ...this.pendingBudget(),
    });
  }

  #validate(operation) {
    if (operation.schemaVersion !== CHANGELOG_SCHEMA_VERSION) return { status: 'rejected', reason: 'schema-version-unsupported' };
    const actionReason = operationActionReason(operation.action);
    if (actionReason) return { status: 'rejected', reason: actionReason };
    if (operation.projectIdentity !== this.projectIdentity) return { status: 'rejected', reason: 'wrong-project-identity' };
    if (this.binaryIdentity !== operation.binaryIdentity) return { status: 'rejected', reason: 'wrong-binary-identity' };
    if (operation.provenance?.transport === 'remote') {
      if (!this.allowRemote) return { status: 'rejected', reason: 'remote-transport-security-gate-required' };
      if (!operation.authorIdentity || !this.authorizedAuthors.has(operation.authorIdentity)) return { status: 'rejected', reason: 'unauthorized-remote-actor' };
    }
    if (this.operations.has(operation.operationId)) {
      const existing = this.operations.get(operation.operationId);
      if (!isCheckpointPlaceholder(existing) && semanticDigest(existing) !== semanticDigest(operation)) {
        return { status: 'rejected', reason: 'operation-id-content-mismatch', operationId: operation.operationId };
      }
      return { status: 'duplicate', operationId: operation.operationId };
    }
    if (operation.causalParents.some((parent) => !this.operations.has(parent))) return { status: 'unresolved', reason: 'missing-causal-parent' };
    return null;
  }

  #applyOne(operation) {
    const validation = this.#validate(operation);
    if (validation) {
      // Retained unresolved state is session-lifetime resource debt, so the
      // retained-state ceilings gate it before anything is written.
      if (validation.status === 'unresolved' && !this.#canRetainPending(operation)) {
        return this.#pendingBudgetRejection(operation);
      }
      return validation;
    }
    // A tombstone-protected operation is intentionally parked until an
    // explicit resurrection. Replaying the same pending operation must not
    // append another unresolved diagnostic or change the state digest.
    if (permanentlyBlockedOp(this, operation.operationId)) {
      return { status: 'unresolved', reason: 'tombstone-protects-state' };
    }
    const key = factKey(operation.targetEntityId, operation.factKind);
    const current = this.state.facts[key] || null;
    if (operation.action !== 'resolve' && operation.action !== 'remove' && this.state.tombstones.some((item) => item.key === key) && operation.action !== 'resurrect') {
      if (!this.#canRetainPending(operation)) return this.#pendingBudgetRejection(operation);
      this.state.unresolved.push({ operationId: operation.operationId, reason: 'tombstone-protects-state', key });
      this.pending.set(operation.operationId, operation);
      return { status: 'unresolved', reason: 'tombstone-protects-state' };
    }
    if (operation.beforeFingerprint != null && (!current || current.stateFingerprint !== operation.beforeFingerprint)) {
      this.state.conflicts.push({ type: 'stale-precondition', key, operationId: operation.operationId, expected: operation.beforeFingerprint, observed: current?.stateFingerprint || null });
      this.operations.set(operation.operationId, operation);
      return { status: 'conflict', operationId: operation.operationId, reason: 'stale-before-fingerprint' };
    }
    if (operation.action === 'remove') {
      delete this.state.facts[key];
      if (!this.state.tombstones.some((item) => item.operationId === operation.operationId)) {
        this.state.tombstones.push({ key, operationId: operation.operationId, targetEntityId: operation.targetEntityId, factKind: operation.factKind });
        this.state.tombstones.sort(compareTombstones);
      }
      this.operations.set(operation.operationId, operation);
      return { status: 'applied', operationId: operation.operationId, effect: 'tombstone' };
    }
    if (operation.action === 'resolve') {
      if (!current || !current.values.some((item) => item.operationId === operation.payload?.operationId)) return { status: 'rejected', reason: 'resolution-target-missing' };
      const previousResolutionOperationId = current.resolutionOperationId ?? null;
      if (previousResolutionOperationId == null || compareOperationId(operation.operationId, previousResolutionOperationId) > 0) {
        current.resolvedOperationId = operation.payload.operationId;
        current.resolutionOperationId = operation.operationId;
        current.stateFingerprint = factStateFingerprint(current);
      }
      this.operations.set(operation.operationId, operation);
      return { status: 'applied', operationId: operation.operationId, effect: 'resolution' };
    }
    if (operation.action === 'resurrect') {
      this.state.tombstones = this.state.tombstones.filter((item) => item.key !== key);
      this.state.unresolved = this.state.unresolved.filter((item) => !(item.key === key && item.reason === 'tombstone-protects-state'));
    }
    const candidate = { operationId: operation.operationId, value: clone(operation.payload), provenance: clone(operation.provenance), timestampHint: operation.timestampHint };
    const candidateDigest = payloadDigest(candidate.value);
    const previous = current?.values.find((item) => payloadDigest(item.value) === candidateDigest);
    if (previous) { this.operations.set(operation.operationId, operation); return { status: 'applied', operationId: operation.operationId, effect: 'idempotent-value' }; }
    const record = current || { key, targetEntityId: operation.targetEntityId, factKind: operation.factKind, values: [], resolvedOperationId: null, stateFingerprint: null };
    record.values.push(candidate);
    record.values.sort((a, b) => compareOperationId(a.operationId, b.operationId));
    record.stateFingerprint = factStateFingerprint(record);
    this.state.facts[key] = record;
    if (MEANINGFUL_FACTS.has(operation.factKind) && record.values.length > 1) {
      const operationIds = record.values.map((item) => item.operationId);
      const existingConflict = this.state.conflicts.find((entry) => entry.type === 'meaningful-conflict' && entry.key === key);
      if (existingConflict) { existingConflict.operationIds = operationIds; existingConflict.factKind = operation.factKind; }
      else this.state.conflicts.push({ type: 'meaningful-conflict', key, factKind: operation.factKind, operationIds });
    }
    this.operations.set(operation.operationId, operation);
    return { status: record.values.length > 1 && MEANINGFUL_FACTS.has(operation.factKind) ? 'conflict' : 'applied', operationId: operation.operationId, effect: record.values.length > 1 ? 'preserved-competing-value' : 'fact' };
  }

  // Drain pending operations whose causal parents all arrived, to a fixed
  // point in deterministic ID order. Tombstone-protected entries are never
  // retried (that used to delete/requeue forever); a rejection stops the
  // drain like the remote-delivery equivalent. Operates on #applyOne directly
  // so draining never recurses through applyOperation (#5399).
  #drainPending() {
    const drained = [];
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [operationId, operation] of [...this.pending.entries()].sort(([a], [b]) => compareOperationId(a, b))) {
        if (!operation.causalParents.every((parent) => this.operations.has(parent))) continue;
        if (permanentlyBlockedOp(this, operationId)) continue;
        this.pending.delete(operationId);
        const result = this.#applyOne(operation);
        if (result.status === 'unresolved') this.pending.set(operation.operationId, operation);
        else this.pending.delete(operation.operationId);
        drained.push(Object.freeze({ ...result, operationId: operation.operationId }));
        if (result.status === 'rejected') return drained;
        if (result.status !== 'unresolved') progressed = true;
      }
    }
    return drained;
  }

  applyOperation(input) {
    const actionRejection = rawActionRejection(input);
    if (actionRejection) return actionRejection;
    let operation;
    try {
      operation = requireCanonicalProjectOperation(input);
    } catch (error) {
      if (error instanceof TypeError && !error.identityStructureInvalid) {
        return Object.freeze({
          status: 'rejected',
          reason: error.message,
          operationId: input?.operationId ?? null,
          stateDigest: this.digest(),
        });
      }
      throw error;
    }
    const existingPending = this.pending.get(operation.operationId);
    if (existingPending && semanticDigest(existingPending) !== semanticDigest(operation)) {
      return Object.freeze({
        status: 'rejected',
        reason: 'operation-id-content-mismatch',
        operationId: operation.operationId,
        stateDigest: this.digest(),
      });
    }
    const stateSnapshot = cloneState(this.state);
    const operationsSnapshot = new Map(this.operations);
    const pendingSnapshot = new Map(this.pending);
    const result = this.#applyOne(operation);
    if (result.status === 'unresolved') {
      if (!existingPending) this.pending.set(operation.operationId, operation);
    } else {
      this.pending.delete(operation.operationId);
    }
    let surfaced = result;
    if (result.status !== 'rejected') {
      const drained = this.#drainPending();
      const drainRejection = drained.find((entry) => entry.status === 'rejected');
      if (drainRejection) {
        this.state = stateSnapshot;
        this.operations = operationsSnapshot;
        this.pending = pendingSnapshot;
        surfaced = drainRejection;
      }
    } else {
      this.state = stateSnapshot;
      this.operations = operationsSnapshot;
      this.pending = pendingSnapshot;
    }
    return Object.freeze({ ...surfaced, operationId: surfaced.operationId ?? operation.operationId, stateDigest: this.digest() });
  }

  applyBatch(inputs = []) {
    for (const input of inputs) {
      const actionRejection = rawActionRejection(input);
      if (actionRejection) return actionRejection;
    }
    const operations = [];
    for (const input of inputs) {
      let operation;
      try {
        operation = requireCanonicalProjectOperation(input);
      } catch (error) {
        if (error instanceof TypeError && !error.identityStructureInvalid) {
          return Object.freeze({
            status: 'rejected',
            reason: error.message,
            operationId: input?.operationId ?? null,
            stateDigest: this.digest(),
          });
        }
        throw error;
      }
      operations.push(operation);
    }
    const ordered = orderOperations(operations, new Set(this.operations.keys()));
    if (ordered.unresolved.length) return Object.freeze({ status: 'unresolved', reason: 'missing-causal-parent', operationIds: ordered.unresolved.map((operation) => operation.operationId), stateDigest: this.digest() });
    const working = new ChangeLog({ projectIdentity: this.projectIdentity, binaryIdentity: this.binaryIdentity, state: this.state, operations: [...this.operations.values()], pending: [...this.pending.entries()], allowRemote: this.allowRemote, authorizedAuthors: [...this.authorizedAuthors], maxPendingOperations: this.maxPendingOperations, maxPendingOperationsPerActor: this.maxPendingOperationsPerActor, maxPendingBytes: this.maxPendingBytes });
    const results = [];
    for (const operation of ordered.ordered) {
      const existingPending = working.pending.get(operation.operationId);
      if (existingPending) {
        if (semanticDigest(existingPending) !== semanticDigest(operation)) {
          return Object.freeze({ status: 'rejected', reason: 'operation-id-content-mismatch', operationId: operation.operationId, results, stateDigest: this.digest() });
        }
        // Keep the canonical pending copy intact. Once this batch supplies its
        // missing parents, the normal fixed-point drain applies that stored
        // operation rather than replacing it with the retry object.
        results.push(Object.freeze({ status: 'duplicate', operationId: operation.operationId }));
        continue;
      }
      const result = working.#applyOne(operation);
      results.push(result);
      if (result.status === 'rejected') return Object.freeze({ status: 'rejected', reason: result.reason, operationId: operation.operationId, results, stateDigest: this.digest() });
      if (result.status === 'unresolved') working.pending.set(operation.operationId, operation);
      else working.pending.delete(operation.operationId);
    }
    // Newly arrived parents may unblock previously pending operations: drain
    // them on the working copy before committing, so the batch converges.
    // A drain rejection aborts without committing, like an ordered rejection.
    const drained = working.#drainPending();
    results.push(...drained);
    const drainRejection = drained.find((entry) => entry.status === 'rejected');
    if (drainRejection) return Object.freeze({ status: 'rejected', reason: drainRejection.reason, operationId: drainRejection.operationId, results, stateDigest: this.digest() });
    this.state = working.state;
    this.operations = working.operations;
    this.pending = working.pending;
    const unresolved = [...this.pending.keys()].sort();
    return Object.freeze({ status: unresolved.length ? 'applied-with-unresolved' : 'applied', results, unresolvedOperationIds: unresolved, stateDigest: this.digest() });
  }

  checkpoint() {
    const pendingOperations = [...this.pending.values()].sort(compareOperations).map((operation) => clone(operation));
    const state = cloneState(this.state);
    const operationIds = [...this.operations.keys()].sort();
    const resolutionOperations = Object.values(this.state.facts ?? {})
      .filter((record) => record?.resolutionOperationId != null)
      .map((record) => {
        const operation = this.operations.get(record.resolutionOperationId);
        if (!operation) throw new TypeError('changelog-state-resolution-operation-provenance-invalid');
        return clone(operation);
      })
      .sort(compareOperations);
    return deepFreeze({
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      projectIdentity: this.projectIdentity,
      binaryIdentity: this.binaryIdentity,
      state,
      operationIds,
      pendingOperations,
      resolutionOperations,
      digest: checkpointPayloadDigest(state, operationIds, pendingOperations, resolutionOperations),
    });
  }

  digest() {
    return payloadDigest({
      state: this.state,
      operationIds: [...this.operations.keys()].sort(),
      pendingOperations: [...this.pending.values()].sort(compareOperations),
    });
  }
  snapshot() { return deepFreeze(cloneState(this.state)); }
  appliedOperationIds() { return Object.freeze([...this.operations.keys()].sort()); }

  pendingBudget() {
    return deepFreeze({
      maxOperations: this.maxPendingOperations,
      maxOperationsPerActor: this.maxPendingOperationsPerActor,
      maxBytes: this.maxPendingBytes,
    });
  }

  retainedPendingUsage(actorIdentity = null) {
    const retained = retainedPendingProjection(this.pending, actorIdentity);
    return deepFreeze({
      operations: retained.operations,
      bytes: retained.bytes,
      actorOperations: retained.actorOperations,
    });
  }

  // Bounded receive summary: the exact retained count is always reported while
  // the identifier materialization stays capped and deterministically ordered.
  unresolvedOperationSummary(limit = PENDING_SUMMARY_LIMIT) {
    const operationIds = [...this.pending.keys()].sort(compareOperationId);
    return Object.freeze({
      unresolvedOperationIds: Object.freeze(operationIds.slice(0, limit)),
      unresolvedCount: operationIds.length,
      unresolvedOperationIdsTruncated: operationIds.length > limit,
    });
  }

  // #8856 — revocation/disconnect must not leave an actor's unresolved retained
  // debt in the shared session. Pending entries were never applied, so dropping
  // them is deterministic and cannot fork converged state or rewrite history.
  purgePendingByAuthor(actorIdentity) {
    const author = required(actorIdentity, 'changelog-purge-author-invalid');
    const purged = [];
    for (const [operationId, operation] of this.pending) {
      if (operation.authorIdentity !== author) continue;
      this.pending.delete(operationId);
      purged.push(operationId);
    }
    if (purged.length > 0) {
      const dropped = new Set(purged);
      this.state.unresolved = (this.state.unresolved ?? []).filter((item) => !dropped.has(item?.operationId));
    }
    return Object.freeze({
      actorIdentity: author,
      purgedCount: purged.length,
      ...this.unresolvedOperationSummary(),
    });
  }
}

function normalizeCheckpointOperationIds(value) {
  if (!Array.isArray(value)) throw new TypeError('checkpoint-operation-ids-invalid');
  const seen = new Set();
  const operationIds = [];
  for (const input of value) {
    const operationId = required(input, 'checkpoint-operation-id-invalid');
    if (operationId !== input || seen.has(operationId)) throw new TypeError('checkpoint-operation-id-invalid');
    seen.add(operationId);
    operationIds.push(operationId);
  }
  return operationIds.sort(compareOperationId);
}

function normalizeCheckpointPendingOperations(value, { projectIdentity, binaryIdentity, appliedOperationIds }) {
  if (!Array.isArray(value)) throw new TypeError('checkpoint-pending-operations-invalid');
  const pending = new Map();
  for (const input of value) {
    const operation = requireCanonicalProjectOperation(input);
    if (operation.projectIdentity !== projectIdentity) throw new TypeError('checkpoint-pending-project-identity-mismatch');
    if (operation.binaryIdentity !== binaryIdentity) throw new TypeError('checkpoint-pending-binary-identity-mismatch');
    if (appliedOperationIds.has(operation.operationId)) throw new TypeError('checkpoint-pending-operation-already-applied');
    if (pending.has(operation.operationId)) throw new TypeError('checkpoint-pending-operation-id-invalid');
    rememberRestoredOperation(pending, operation);
  }
  return [...pending.values()].sort(compareOperations);
}

function normalizeCheckpoint(checkpoint, { projectIdentity, binaryIdentity = null } = {}) {
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) throw new TypeError('checkpoint-schema-invalid');
  const schemaVersion = checkpoint.schemaVersion;
  if (schemaVersion === LEGACY_CHECKPOINT_SCHEMA_VERSION) throw new TypeError('checkpoint-legacy-pending-operations-unavailable');
  if (schemaVersion !== CHECKPOINT_SCHEMA_VERSION) throw new TypeError('checkpoint-schema-invalid');

  // Capture every authority-bearing field once before validation. Besides
  // avoiding getter/TOCTOU drift, this guarantees the bytes whose digest is
  // checked are the exact snapshot used to reconstruct the log (#4177).
  const checkpointProjectIdentity = checkpoint.projectIdentity;
  const checkpointBinaryIdentity = checkpoint.binaryIdentity ?? null;
  const state = cloneState(checkpoint.state);
  const operationIds = normalizeCheckpointOperationIds(checkpoint.operationIds);
  const pendingInput = checkpoint.pendingOperations;
  const resolutionInput = checkpoint.resolutionOperations ?? [];
  const digest = checkpoint.digest;

  assertIdentityMatch(checkpointProjectIdentity, projectIdentity, 'checkpoint-project-identity-mismatch');
  assertIdentityMatch(checkpointBinaryIdentity || '', binaryIdentity || '', 'checkpoint-binary-identity-mismatch');
  assertIdentityMatch(state?.projectIdentity ?? '', projectIdentity, 'checkpoint-state-project-identity-mismatch');
  assertIdentityMatch(state?.binaryIdentity || '', binaryIdentity || '', 'checkpoint-state-binary-identity-mismatch');
  // Validate the captured state before its integrity check so malformed state
  // is rejected at the structural boundary instead of being hidden behind a
  // generic digest mismatch. The same validated snapshot is then hashed and
  // passed into ChangeLog, preserving validation/use identity (#4528).
  validateRestoredStateFactKeys(state, projectIdentity, binaryIdentity || null);

  const pendingOperations = normalizeCheckpointPendingOperations(pendingInput, {
    projectIdentity,
    binaryIdentity: binaryIdentity || null,
    appliedOperationIds: new Set(operationIds),
  });
  if (!Array.isArray(resolutionInput)) throw new TypeError('checkpoint-resolution-operations-invalid');
  const resolutionMap = new Map();
  for (const input of resolutionInput) {
    const operation = requireCanonicalProjectOperation(input);
    if (operation.action !== 'resolve' || !operationIds.includes(operation.operationId)) throw new TypeError('checkpoint-resolution-operation-invalid');
    if (operation.projectIdentity !== projectIdentity) throw new TypeError('checkpoint-resolution-project-identity-mismatch');
    if ((operation.binaryIdentity ?? null) !== (binaryIdentity || null)) throw new TypeError('checkpoint-resolution-binary-identity-mismatch');
    rememberRestoredOperation(resolutionMap, operation);
  }
  const resolutionOperations = [...resolutionMap.values()].sort(compareOperations);
  const expectedDigest = checkpointPayloadDigest(state, operationIds, pendingOperations, resolutionOperations);
  if (typeof digest !== 'string' || digest !== expectedDigest) throw new TypeError('checkpoint-digest-mismatch');

  const authorityOperations = new Map(resolutionOperations.map((operation) => [operation.operationId, operation]));
  validateRestoredResolutionAuthority(state, authorityOperations, projectIdentity, binaryIdentity || null);

  return Object.freeze({
    schemaVersion,
    projectIdentity,
    binaryIdentity: binaryIdentity || null,
    state,
    operationIds: Object.freeze(operationIds),
    pendingOperations: Object.freeze(pendingOperations),
    resolutionOperations: Object.freeze(resolutionOperations),
    digest,
  });
}

function checkpointOperationPlaceholders(checkpoint) {
  const resolutions = new Map((checkpoint.resolutionOperations ?? []).map((operation) => [operation.operationId, operation]));
  return checkpoint.operationIds.map((operationId) => resolutions.get(operationId) ?? ({
    operationId,
    schemaVersion: CHANGELOG_SCHEMA_VERSION,
    projectIdentity: checkpoint.projectIdentity,
    binaryIdentity: checkpoint.binaryIdentity,
    targetEntityId: 'checkpoint',
    factKind: 'checkpoint',
    action: 'set',
    payload: null,
    causalParents: [],
    provenance: { source: 'checkpoint' },
  }));
}

export function replayOperations({ projectIdentity, binaryIdentity = null, operations = [], checkpoint = null, allowRemote = false, authorizedAuthors = [], maxPendingOperations = null, maxPendingOperationsPerActor = null, maxPendingBytes = null } = {}) {
  const normalizedCheckpoint = checkpoint ? normalizeCheckpoint(checkpoint, { projectIdentity, binaryIdentity }) : null;
  const appliedIds = new Set(normalizedCheckpoint?.operationIds ?? []);
  const log = new ChangeLog({
    projectIdentity,
    binaryIdentity,
    state: normalizedCheckpoint?.state,
    operations: normalizedCheckpoint ? checkpointOperationPlaceholders(normalizedCheckpoint) : [],
    pending: normalizedCheckpoint?.pendingOperations.map((operation) => [operation.operationId, operation]) ?? [],
    allowRemote,
    authorizedAuthors,
    maxPendingOperations,
    maxPendingOperationsPerActor,
    maxPendingBytes,
  });
  const filtered = normalizedCheckpoint ? operations.filter((operation) => !(operation && typeof operation === 'object' && appliedIds.has(operation.operationId))) : operations;
  const result = log.applyBatch(filtered);
  return Object.freeze({ ...result, state: log.snapshot(), digest: log.digest(), unresolved: result.status === 'unresolved' ? result.operationIds : result.unresolvedOperationIds || [] });
}

export function createCheckpoint(log) { if (!(log instanceof ChangeLog)) throw new TypeError('ChangeLog required'); return log.checkpoint(); }

export function restoreCheckpoint(checkpoint, options = {}) {
  const normalizedCheckpoint = normalizeCheckpoint(checkpoint, options);
  const checkpointOperations = checkpointOperationPlaceholders(normalizedCheckpoint);
  const log = new ChangeLog({
    projectIdentity: normalizedCheckpoint.projectIdentity,
    binaryIdentity: normalizedCheckpoint.binaryIdentity,
    state: normalizedCheckpoint.state,
    operations: checkpointOperations,
    pending: normalizedCheckpoint.pendingOperations.map((operation) => [operation.operationId, operation]),
    allowRemote: options.allowRemote,
    authorizedAuthors: options.authorizedAuthors,
    maxPendingOperations: options.maxPendingOperations,
    maxPendingOperationsPerActor: options.maxPendingOperationsPerActor,
    maxPendingBytes: options.maxPendingBytes,
  });
  const appliedIds = new Set(normalizedCheckpoint.operationIds);
  const restoreResults = [];
  for (const operation of options.operations || []) {
    if (operation && typeof operation === 'object' && appliedIds.has(operation.operationId)) continue;
    const result = log.applyOperation(operation);
    restoreResults.push(result);
    // A rejected incremental operation must reach the caller: returning the
    // log alone would silently lose the change (#5467). Unresolved (pending),
    // duplicate and conflict outcomes keep their existing semantics.
    if (result.status === 'rejected') {
      const error = new Error(`checkpoint-restore-operation-rejected:${result.reason}`);
      error.code = 'CHECKPOINT_RESTORE_OPERATION_REJECTED';
      error.reason = result.reason;
      error.operationId = result.operationId;
      error.results = Object.freeze(restoreResults);
      error.log = log;
      throw error;
    }
  }
  return log;
}

export function mergeOperations(left = [], right = []) {
  const map = new Map();
  for (const input of [...left, ...right]) {
    const operation = requireCanonicalProjectOperation(input);
    const existing = map.get(operation.operationId);
    if (existing) {
      // Same ID pinning different content must not first-wins silently (#5397).
      if (semanticDigest(existing) !== semanticDigest(operation)) throw new TypeError('operation-id-content-mismatch');
      if (compareOperationId(payloadDigest(operation), payloadDigest(existing)) < 0) {
        map.set(operation.operationId, operation);
      }
      continue;
    }
    map.set(operation.operationId, operation);
  }
  return Object.freeze([...map.values()].sort(compareOperations));
}

export function collaborationAuthority() { return Object.freeze({ localReplay: 'supported', localCanonicalApply: 'supported', remoteTransport: 'unsupported', reason: 'security-gate-required' }); }