import { AIError } from './schema.js';
import { jsonSafe } from './validation.js';
import { stableDigest } from '../core/identity/index.js';

const PROPOSAL_KINDS = new Set(['rename', 'comment', 'type', 'struct-field', 'patch', 'project-annotation']);
const PROPOSAL_CAPABILITIES = Object.freeze({
  rename: 'annotation.rename', comment: 'annotation.comment', type: 'annotation.set-type',
  'struct-field': 'annotation.struct-field', patch: 'patch.create', 'project-annotation': 'annotation.project',
});
const EXECUTION_PAYLOADS = new WeakMap();
const PROPOSAL_AUTHORITIES = new WeakMap();
const EXECUTION_AUTHORIZATIONS = new WeakMap();
// Fingerprint authority must read binary-container internal slots through
// captured intrinsic getters. Ordinary property lookup and @@toStringTag are
// userland-controlled and can otherwise disguise one typed view as another.
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_TAG_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, Symbol.toStringTag)?.get;
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'buffer')?.get;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'byteOffset')?.get;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'byteLength')?.get;
const DATA_VIEW_BUFFER_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get;
const DATA_VIEW_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')?.get;
const DATA_VIEW_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get;
const ARRAY_BUFFER_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const MAP_ENTRIES = Map.prototype.entries;
const SET_VALUES = Set.prototype.values;
const SUPPORTED_PROPOSAL_STATE_PROTOTYPES = new Set([
  Array.prototype, Date.prototype, Map.prototype, Set.prototype, RegExp.prototype,
  ArrayBuffer.prototype, DataView.prototype,
  ...[
    Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
    Int32Array, Uint32Array, Float32Array, Float64Array,
    ...(typeof BigInt64Array === 'function' ? [BigInt64Array] : []),
    ...(typeof BigUint64Array === 'function' ? [BigUint64Array] : []),
  ].map((typedArrayConstructor) => typedArrayConstructor.prototype),
]);
let proposalSequence = 1;

// Pre-admission state budget (#8973). `create()` walks, structured-clones,
// fingerprints, and persists the caller-controlled proposal state, and every one
// of those stages expands a large binary container (typed array / DataView /
// ArrayBuffer) into whole-buffer work: `rejectUnstableProposalState()` enumerates
// every numeric index key, `canonicalIdentity()` builds a 2x-length hex string,
// and persistence boxes every byte. A single 2 MiB `Uint8Array` therefore OOMs a
// 128 MiB worker before a proposal can even be created or safely rejected, and
// even 1 MiB peaks far above budget. Reject an oversized state at admission —
// before any of those traversals run — using O(1) intrinsic `byteLength` and a
// bounded structural walk so the check itself can never become the amplification.
const PROPOSAL_STATE_MAX_BINARY_BYTES = 256 * 1024;
const PROPOSAL_STATE_MAX_NODES = 250_000;
const PROPOSAL_STATE_MAX_DEPTH = 128;
const PROPOSAL_STATE_MAX_REGEXP_CODE_UNITS = 4096;
// Standard canonical .flags order; Unicode u and v modes are mutually exclusive.
const PROPOSAL_STATE_REGEXP_FLAGS = /^d?g?i?m?s?[uv]?y?$/;

function validateProposalRegExpSource(source, flags) {
  if (source.length > PROPOSAL_STATE_MAX_REGEXP_CODE_UNITS) {
    throw new AIError('tool_failed', 'Proposal regular expression exceeds the admitted pattern length.');
  }
  if (flags.length > 8 || !PROPOSAL_STATE_REGEXP_FLAGS.test(flags)) {
    throw new AIError('tool_failed', 'Proposal regular expression flags are invalid.');
  }
}

export class ProposalStore {
  /** @param {Record<string, any>} [options] */
  constructor({ evidenceStore, binding = null, currentEvidenceBinding = null } = {}) {
    this.evidenceStore = evidenceStore;
    this.binding = typeof binding === 'function' ? binding : null;
    // Optional resolver for the *current* canonical analysis binding key. When
    // present, a verified record's own `sourceBinding` must still be that key:
    // evidence minted against an older analysis revision is not mutation
    // authority for the current one (#8929). Adapters that expose no resolver
    // keep the legacy status-only contract.
    this.currentEvidenceBinding = typeof currentEvidenceBinding === 'function' ? currentEvidenceBinding : null;
    this.records = new Map();
    this.approvals = new Map();
    this.audit = [];
  }

  /**
   * A `verified` record is only authority while the binding that produced it is
   * still current. The record's provenance is already carried as
   * `sourceBinding`; once the analysis revision (or binary/project/runtime
   * binding) moves on, that record must not authorize a new proposal. Records
   * with missing/invalid provenance fail closed whenever a current-binding resolver is configured.
   */
  evidenceBindingIsCurrent(record) {
    if (!this.currentEvidenceBinding) return true;
    const bound = record?.sourceBinding;
    if (typeof bound !== 'string' || !bound) return false;
    let current;
    try { current = this.currentEvidenceBinding(); } catch { return false; }
    return typeof current === 'string' && current.length > 0 && current === bound;
  }

  create(input = {}) {
    const kind = input.kind;
    if (!PROPOSAL_KINDS.has(kind)) throw new AIError('invalid_tool_call', `Unsupported proposal kind: ${kind}`);
    // A truthy non-array must never reach property access with a native
    // TypeError: malformed tool input stays inside the invalid_tool_call
    // domain-error boundary on the deterministic-evidence validation path.
    if (input.evidenceIds != null && !Array.isArray(input.evidenceIds)) {
      throw new AIError('invalid_tool_call', 'A proposal requires deterministic evidence.');
    }
    if (kind === 'struct-field') rejectStructFieldTargetOverride(input.after);
    if (kind === 'project-annotation' && !hasProjectAnnotationTargetId(input.target)) {
      /* The precondition reader, the mutation writer and the postcondition
         reader must resolve the exact same annotation identity that was
         approved. `setProjectAnnotation` fabricates `annotation:<Date.now()>`
         when `id` is missing, so an id-less proposal mutated a freshly minted
         record while the postcondition kept looking for the empty id — a
         failed proposal with an orphan annotation left behind (#5139).
         Identity is therefore fixed at creation time or the proposal is
         rejected before any approval is possible. */
      throw new AIError('invalid_tool_call', 'A project-annotation proposal requires a non-empty string target id.');
    }
    // The product EvidenceStore's has() is existence-only, while verified
    // status is protected by deterministic-verifier authority. When the store
    // exposes records, require that authority-bearing status and retain only
    // verified IDs. Minimal injected authority adapters that intentionally
    // expose only has() keep their existing predicate contract. Shared with the
    // persisted-restore path so the two admission boundaries cannot drift.
    const evidenceIds = Array.from(new Set((input.evidenceIds || []).filter((id) => {
      if (typeof id !== 'string') return false;
      return hasDeterministicEvidenceAuthority(this.evidenceStore, id, (record) => this.evidenceBindingIsCurrent(record));
    })));
    if (!evidenceIds.length) throw new AIError('invalid_tool_call', 'A proposal requires deterministic evidence.');
    let id;
    if (Object.prototype.hasOwnProperty.call(input, 'id')) {
      const inputId = input.id;
      if (typeof inputId !== 'string' || !inputId) throw new AIError('invalid_tool_call', 'Proposal id must be a non-empty string.');
      id = inputId;
      if (this.records.has(id)) throw new AIError('invalid_tool_call', `Proposal id already exists: ${id}`);
    } else {
      do id = `proposal_${proposalSequence++}`;
      while (this.records.has(id));
    }
    const binding = this.binding?.() || null;
    // Capture the caller-controlled property once. Besides closing the
    // revision/payload TOCTOU, this preserves the explicit symbol-key fail
    // closed check below because structuredClone intentionally omits symbols.
    const target = input.target;
    const before = input.before;
    const after = input.after;
    // #8973: bound the caller-controlled state at admission without invoking
    // user accessors, then validate stability on all three inputs before cloning.
    if (containsSharedMemory(target) || containsSharedMemory(before) || containsSharedMemory(after)) {
      throw new AIError('invalid_tool_call', 'Proposal execution payload must not contain shared memory.');
    }
    admitBoundedProposalState([target, before, after]);
    rejectUnstableProposalState(target);
    rejectUnstableProposalState(before);
    rejectUnstableProposalState(after);
    const executionPayload = snapshotProposalPayload({ target, after }, before);
    // Uint8Array is an accepted wire representation of patch bytes, but the
    // stale-state authority and the backend read both use plain arrays. Keep
    // one canonical payload for either accepted container so equal bytes do
    // not produce different revisions (#6171).
    if (kind === 'patch' && (executionPayload.before instanceof Uint8Array || executionPayload.after instanceof Uint8Array)) {
      executionPayload.before = proposalBytes(executionPayload.before);
      executionPayload.after = proposalBytes(executionPayload.after);
    }
    // The stale-state authority must fingerprint the same stable value that
    // execution will receive. Reading caller-controlled `input.before` again
    // after snapshotting would make an accessor-backed value a TOCTOU boundary:
    // the payload could contain A while the revision records B (#5945).
    // Structured cloning also rejects symbol-keyed state before this point, so
    // the owned payload is the complete fail-closed identity view.
    const revision = fingerprint(executionPayload.before);
    const targetRevision = persistedValueRevision(executionPayload.target);
    const afterRevision = persistedValueRevision(executionPayload.after);
    const bindingRevision = fingerprint(binding);
    const authority = Object.freeze({
      id,
      kind,
      capability: PROPOSAL_CAPABILITIES[kind],
      revision,
      targetRevision,
      afterRevision,
      bindingRevision,
    });
    const record = {
      id, kind,
      // The public record stays bounded for display/wire consumers. Mutation
      // authority is held separately in EXECUTION_PAYLOADS.
      target: jsonSafe(executionPayload.target),
      before: jsonSafe(executionPayload.before),
      after: jsonSafe(executionPayload.after),
      reason: String(input.reason || '').slice(0, 2000), evidenceIds,
      createdAt: new Date().toISOString(), status: 'pending',
      // Identity/staleness checks use the exact snapshotted value that will be
      // executed, never jsonSafe's display-oriented depth/item truncation.
      revision,
      binding: jsonSafe(binding),
      bindingRevision,
    };
    EXECUTION_PAYLOADS.set(record, executionPayload);
    PROPOSAL_AUTHORITIES.set(record, authority);
    this.records.set(id, record);
    this.audit.push({ type: 'proposal-created', proposalId: id, timestamp: record.createdAt });
    return proposalSnapshot(record);
  }

  restorePersistedPending(initial = []) {
    if (!Array.isArray(initial)) return this;
    for (const persisted of initial) {
      const record = restoredPendingRecord(this, persisted);
      if (record) this.records.set(record.id, record);
    }
    return this;
  }

  persistedActions() {
    return Array.from(this.records.values(), (proposal) => proposal.status === 'pending'
      ? proposalPersistenceSnapshot(proposal)
      : proposalSnapshot(proposal));
  }

  approve(id) {
    const proposal = requireProposalRecord(this, id);
    const authority = proposalAuthority(proposal);
    if (proposal.status !== 'pending') throw new AIError('approval_required', 'Only pending proposals can be approved.');
    const token = randomToken();
    proposal.status = 'approved';
    this.approvals.set(authority.id, token);
    this.audit.push({ type: 'proposal-approved', proposalId: authority.id, timestamp: new Date().toISOString() });
    return { proposal: proposalSnapshot(proposal), approvalToken: token };
  }

  reject(id) {
    const proposal = requireProposalRecord(this, id);
    const authority = proposalAuthority(proposal);
    if (proposal.status !== 'pending' && proposal.status !== 'approved') return proposalSnapshot(proposal);
    proposal.status = 'rejected';
    this.approvals.delete(authority.id);
    this.audit.push({ type: 'proposal-rejected', proposalId: authority.id, timestamp: new Date().toISOString() });
    return proposalSnapshot(proposal);
  }

  /**
   * @param {string} id
   * @param {Record<string, any>} [options]
   */
  async apply(id, { approvalToken, currentState, apply } = {}) {
    const proposal = requireProposalRecord(this, id);
    const authority = proposalAuthority(proposal);
    if (proposal.status !== 'approved' || this.approvals.get(authority.id) !== approvalToken) throw new AIError('approval_required', 'A valid user approval token is required.');

    // Consume approval and move to the in-flight state synchronously before any
    // await. A second caller with the same token can no longer pass validation.
    proposal.status = 'applying';
    this.approvals.delete(authority.id);
    this.audit.push({ type: 'proposal-applying', proposalId: authority.id, timestamp: new Date().toISOString() });

    let bindingRevision;
    try {
      bindingRevision = fingerprint(this.binding?.() || null);
    } catch (error) {
      proposal.status = 'failed';
      this.audit.push({ type: 'proposal-failed', proposalId: authority.id, timestamp: new Date().toISOString() });
      throw error;
    }
    if (authority.bindingRevision !== bindingRevision) {
      proposal.status = 'failed';
      this.audit.push({ type: 'proposal-binding-mismatch', proposalId: authority.id, timestamp: new Date().toISOString() });
      throw new AIError('scope_violation', 'The proposal belongs to a different binary, project, or runtime session.');
    }

    let currentRevision;
    try {
      currentRevision = fingerprint(currentState);
    } catch (error) {
      proposal.status = 'failed';
      this.audit.push({ type: 'proposal-failed', proposalId: authority.id, timestamp: new Date().toISOString() });
      throw error;
    }
    if (currentRevision !== authority.revision) {
      proposal.status = 'failed';
      this.audit.push({ type: 'proposal-stale', proposalId: authority.id, timestamp: new Date().toISOString() });
      throw new AIError('tool_failed', 'The proposal target changed after it was created.');
    }
    if (typeof apply !== 'function') {
      proposal.status = 'failed';
      throw new AIError('tool_failed', 'No mutation adapter is available.');
    }
    let authorization = null;
    try {
      const executionProposal = proposalExecutionView(proposal);
      authorization = issueProposalAuthorization(this, proposal, executionProposal, approvalToken);
      await apply(executionProposal, authorization);
      proposal.status = 'applied';
      this.audit.push({ type: 'proposal-applied', proposalId: authority.id, timestamp: new Date().toISOString() });
      return proposalSnapshot(proposal);
    } catch (error) {
      proposal.status = 'failed';
      /* An indeterminate verification (the mutation applied but its
         postcondition could not be checked) must not masquerade as
         "failed = state unchanged". Record the partial outcome on the
         proposal and in the audit trail so consumers can tell a failed
         mutation from an applied-but-unverifiable one (#5133). */
      if (error?.details?.verification === 'indeterminate') {
        proposal.partial = true;
        this.audit.push({ type: 'proposal-partial', proposalId: authority.id, timestamp: new Date().toISOString(), reason: String(error?.details?.cause || error?.message || 'postcondition unverifiable').slice(0, 2000) });
      }
      this.audit.push({ type: 'proposal-failed', proposalId: authority.id, timestamp: new Date().toISOString() });
      throw error;
    } finally {
      if (authorization) EXECUTION_AUTHORIZATIONS.delete(authorization);
    }
  }

  require(id) { return proposalSnapshot(requireProposalRecord(this, id)); }
  has(id) { return typeof id === 'string' && !!id && this.records.has(id); }
  get(id) {
    if (typeof id !== 'string' || !id) return null;
    const value = this.records.get(id);
    return value ? proposalSnapshot(value) : null;
  }
  all() { return Array.from(this.records.values(), (proposal) => proposalPortableSnapshot(proposal)); }
  executionView(id) { return proposalExecutionView(requireProposalRecord(this, id)); }
}

export function proposalCapability(proposal) {
  return PROPOSAL_CAPABILITIES[proposal?.kind] || null;
}

export function proposalArguments(proposal) {
  const target = proposalTarget(proposal?.target);
  if (proposal?.kind === 'rename' || proposal?.kind === 'comment' || proposal?.kind === 'type') return { ...target, value: proposal.after };
  if (proposal?.kind === 'struct-field') return { ...target, ...structFieldValue(proposal.after) };
  if (proposal?.kind === 'patch') return { ...target, before: proposalBytes(proposal.before), after: proposalBytes(proposal.after) };
  return { ...target, value: proposal?.after };
}

/* The user approved (and the stale-state check verified) `proposal.target`; it
   is the only mutation authority for a struct-field. Spreading `after` over it
   let `after:{struct,offset}` redirect the mutation to a different field that
   no approval or stale check had covered — and the postcondition then failed
   against the original target while the side effect persisted (#5412). `after`
   therefore supplies only the field's new value; target identity keys coming
   from it are ignored, never executed. A created proposal that still declares
   them is rejected up front: identity is target-only, never after-shaped. */
function rejectStructFieldTargetOverride(after) {
  if (!after || typeof after !== 'object' || Array.isArray(after)) return;
  for (const key of ['struct', 'name', 'offset']) {
    if (Object.prototype.hasOwnProperty.call(after, key)) {
      throw new AIError('invalid_tool_call', 'A struct-field proposal must not override the approved target through after.');
    }
  }
}

function hasProjectAnnotationTargetId(target) {
  const id = target && typeof target === 'object' ? target.id : null;
  return typeof id === 'string' && id.length > 0;
}

function structFieldValue(after) {
  if (!after || typeof after !== 'object' || Array.isArray(after)) return { type: after };
  const value = {};
  if (after.field != null) value.field = after.field;
  if (after.fieldName != null) value.fieldName = after.fieldName;
  if (after.type != null) value.type = after.type;
  if (after.binaryId != null) value.binaryId = after.binaryId;
  return value;
}

export function consumeProposalAuthorization(authorization, capability, args) {
  if (!authorization || typeof authorization !== 'object') return false;
  const record = EXECUTION_AUTHORIZATIONS.get(authorization);
  if (!record) return false;

  // A branded authorization is single-use even when the attempted capability
  // or arguments are wrong. This prevents a leaked authority from being probed
  // and then replayed with a corrected mutation.
  EXECUTION_AUTHORIZATIONS.delete(authorization);
  try {
    if (authorization.kind !== 'proposal' || authorization.token !== record.token || authorization.proposalId !== record.proposalId) return false;
    if (record.store.records.get(record.proposalId) !== record.proposal || record.proposal.status !== 'applying') return false;
    const authority = proposalAuthority(record.proposal);
    if (authority.id !== record.proposalId || authority.capability !== record.capability || authority.bindingRevision !== record.bindingRevision) return false;
    if (record.capability !== capability) return false;
    if (fingerprint(record.store.binding?.() || null) !== record.bindingRevision) return false;
    return fingerprint(args) === record.argumentsRevision;
  } catch {
    return false;
  }
}

function issueProposalAuthorization(store, proposal, executionProposal, approvalToken) {
  const authority = proposalAuthority(proposal);
  const capability = authority.capability;
  if (!capability) throw new AIError('invalid_tool_call', `Unsupported proposal kind: ${authority.kind}`);
  const authorization = Object.freeze({ kind: 'proposal', token: approvalToken, proposalId: authority.id });
  EXECUTION_AUTHORIZATIONS.set(authorization, {
    store,
    proposal,
    proposalId: authority.id,
    token: approvalToken,
    capability,
    argumentsRevision: fingerprint(proposalArguments(executionProposal)),
    bindingRevision: authority.bindingRevision,
  });
  return authorization;
}

function requireProposalRecord(store, id) {
  if (typeof id !== 'string' || !id) throw new AIError('invalid_tool_call', 'Unknown proposal.');
  const value = store.records.get(id);
  if (!value) throw new AIError('invalid_tool_call', 'Unknown proposal.');
  return value;
}

// The single deterministic-evidence authority predicate, shared by fresh
// `create()` admission and persisted-restore admission (#8889) so a proposal
// cannot regain mutation authority through a boundary weaker than the one that
// originally authorized it. The product EvidenceStore protects `verified`
// status behind deterministic-verifier authority and exposes `get()`; minimal
// injected adapters that intentionally expose only `has()` keep their existing
// existence contract.
// A `verified` record is authority only when it still belongs to the current
// analysis binding. `bindingIsCurrent` is optional so minimal injected adapters
// (and adapters without a revision resolver) keep the legacy status contract.
function hasDeterministicEvidenceAuthority(evidenceStore, id, bindingIsCurrent = null) {
  if (typeof evidenceStore?.get === 'function') {
    const record = evidenceStore.get(id);
    if (record?.status !== 'verified') return false;
    if (typeof bindingIsCurrent === 'function' && !bindingIsCurrent(record)) return false;
    return true;
  }
  return evidenceStore?.has?.(id) === true;
}

function restoredPendingRecord(store, persisted) {
  if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return null;
  if (persisted.status !== 'pending') return null;
  const id = persisted.id;
  if (typeof id !== 'string' || !id || store.records.has(id)) return null;
  const kind = persisted.kind;
  const capability = PROPOSAL_CAPABILITIES[kind];
  if (!PROPOSAL_KINDS.has(kind) || !capability) return null;
  if (persisted.capability != null && persisted.capability !== capability) return null;
  if (typeof persisted.createdAt !== 'string' || !persisted.createdAt) return null;
  if (typeof persisted.revision !== 'string' || !persisted.revision) return null;
  if (typeof persisted.targetRevision !== 'string' || !persisted.targetRevision) return null;
  if (typeof persisted.afterRevision !== 'string' || !persisted.afterRevision) return null;
  if (persisted.executionPayload != null && (typeof persisted.executionPayload !== 'string' || !persisted.executionPayload)) return null;
  if (typeof persisted.bindingRevision !== 'string' || !persisted.bindingRevision) return null;
  const evidenceIds = Array.from(new Set(Array.isArray(persisted.evidenceIds)
    ? persisted.evidenceIds.filter((value) => typeof value === 'string' && value)
    : []));
  // Persisted restore must not be a weaker admission boundary than fresh
  // creation. Existence is not authority: an untrusted JSON round-trip
  // downgrades deterministic evidence to `supported`, and the proposal may only
  // regain live mutation authority if its evidence still resolves to the same
  // deterministic `verified` predicate `create()` requires (#8889).
  if (!evidenceIds.length || !evidenceIds.every((value) => hasDeterministicEvidenceAuthority(store.evidenceStore, value, (record) => store.evidenceBindingIsCurrent(record)))) return null;
  let binding;
  let payload;
  try {
    binding = store.binding?.() || null;
    if (fingerprint(binding) !== persisted.bindingRevision) return null;
    if (typeof persisted.executionPayload === 'string' && persisted.executionPayload) {
      payload = decodePersistedExecutionPayload(persisted.executionPayload);
      admitBoundedProposalState([payload.target, payload.before, payload.after]);
      // The persisted representation itself must be canonical. This prevents an
      // alternate decoder spelling from becoming a second authority for the same
      // target/after values on reload.
      if (encodePersistedExecutionPayload(payload) !== persisted.executionPayload) return null;
    } else {
      // `all()` remains a bounded public/display API. It may only serve as a
      // backward/simple persistence carrier when creation proved that all three
      // displayed mutation fields are byte-for-byte authority-equivalent.
      if (persisted.executionDisplayExact !== true) return null;
      admitBoundedProposalState([persisted.target, persisted.before, persisted.after]);
      rejectUnstableProposalState(persisted);
      payload = snapshotProposalPayload(persisted);
    }
    if (kind === 'struct-field') rejectStructFieldTargetOverride(payload.after);
    if (kind === 'project-annotation' && !hasProjectAnnotationTargetId(payload.target)) return null;
    if (fingerprint(payload.before) !== persisted.revision) return null;
    if (persistedValueRevision(payload.target) !== persisted.targetRevision) return null;
    if (persistedValueRevision(payload.after) !== persisted.afterRevision) return null;
  } catch {
    return null;
  }
  const record = {
    id,
    kind,
    target: jsonSafe(payload.target),
    before: jsonSafe(payload.before),
    after: jsonSafe(payload.after),
    reason: String(persisted.reason || '').slice(0, 2000),
    evidenceIds,
    createdAt: persisted.createdAt,
    status: 'pending',
    revision: persisted.revision,
    binding: jsonSafe(binding),
    bindingRevision: persisted.bindingRevision,
  };
  EXECUTION_PAYLOADS.set(record, payload);
  PROPOSAL_AUTHORITIES.set(record, Object.freeze({
    id,
    kind,
    capability,
    revision: persisted.revision,
    targetRevision: persisted.targetRevision,
    afterRevision: persisted.afterRevision,
    bindingRevision: persisted.bindingRevision,
  }));
  return record;
}

function proposalPortableSnapshot(proposal) {
  const snapshot = proposalSnapshot(proposal);
  const authority = proposalAuthority(proposal);
  const displayExact = fingerprint(snapshot.before) === authority.revision
    && persistedValueRevision(snapshot.target) === authority.targetRevision
    && persistedValueRevision(snapshot.after) === authority.afterRevision;
  return {
    ...snapshot,
    targetRevision: authority.targetRevision,
    afterRevision: authority.afterRevision,
    executionDisplayExact: displayExact,
  };
}

function proposalPersistenceSnapshot(proposal) {
  const authority = proposalAuthority(proposal);
  const payload = EXECUTION_PAYLOADS.get(proposal);
  if (!payload) throw new AIError('tool_failed', 'Proposal execution payload is unavailable.');
  const executionPayload = encodePersistedExecutionPayload(payload);
  if (persistedValueRevision(payload.target) !== authority.targetRevision
    || persistedValueRevision(payload.after) !== authority.afterRevision
    || fingerprint(payload.before) !== authority.revision) {
    throw new AIError('tool_failed', 'Proposal execution authority changed before persistence.');
  }
  return {
    ...proposalSnapshot(proposal),
    executionPayload,
    targetRevision: authority.targetRevision,
    afterRevision: authority.afterRevision,
  };
}

function proposalAuthority(proposal) {
  const authority = PROPOSAL_AUTHORITIES.get(proposal);
  if (!authority) throw new AIError('tool_failed', 'Proposal authority metadata is unavailable.');
  return authority;
}

function proposalSnapshot(proposal) {
  const authority = proposalAuthority(proposal);
  return {
    ...proposal,
    id: authority.id,
    kind: authority.kind,
    target: jsonSafe(proposal.target),
    before: jsonSafe(proposal.before),
    after: jsonSafe(proposal.after),
    evidenceIds: Array.isArray(proposal.evidenceIds) ? [...proposal.evidenceIds] : [],
    revision: authority.revision,
    binding: jsonSafe(proposal.binding),
    bindingRevision: authority.bindingRevision,
  };
}

function proposalTarget(target) { return target && typeof target === 'object' ? { ...target } : { address: target }; }
function proposalBytes(value) {
  // Patch bytes are mutation-authority input. Coercing each element (the old
  // `Number` mapping) let string/boolean/null bytes reach the strict
  // capability validator as canonical numbers, so the original type violation
  // could never be detected and the approved identity was compared against a
  // laundered view. Validate byte identity instead of laundering it (#6171).
  if (!Array.isArray(value) && !(value instanceof Uint8Array)) {
    throw new AIError('invalid_tool_call', 'Mutation bytes must be an Array or Uint8Array.');
  }
  const raw = Array.from(value);
  for (const byte of raw) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new AIError('invalid_tool_call', 'Mutation contains a non-byte value.');
    }
  }
  return Array.from(raw);
}

function proposalExecutionView(proposal) {
  const payload = EXECUTION_PAYLOADS.get(proposal);
  if (!payload) throw new AIError('tool_failed', 'Proposal execution payload is unavailable.');
  return { ...proposalSnapshot(proposal), ...snapshotProposalPayload(payload) };
}

function restoreRegExpLastIndex(source, target, seen = new WeakSet()) {
  if (!source || typeof source !== 'object' || !target || typeof target !== 'object') return;
  if (seen.has(source)) return;
  seen.add(source);
  if (source instanceof RegExp && target instanceof RegExp) {
    target.lastIndex = source.lastIndex;
    return;
  }
  if (source instanceof Map && target instanceof Map) {
    const srcKeys = Array.from(source.keys());
    const tgtKeys = Array.from(target.keys());
    for (let i = 0; i < srcKeys.length; i++) {
      restoreRegExpLastIndex(srcKeys[i], tgtKeys[i], seen);
      restoreRegExpLastIndex(source.get(srcKeys[i]), target.get(tgtKeys[i]), seen);
    }
    return;
  }
  if (source instanceof Set && target instanceof Set) {
    const srcVals = Array.from(source.values());
    const tgtVals = Array.from(target.values());
    for (let i = 0; i < srcVals.length; i++) {
      restoreRegExpLastIndex(srcVals[i], tgtVals[i], seen);
    }
    return;
  }
  if (Array.isArray(source) && Array.isArray(target)) {
    for (let i = 0; i < source.length; i++) {
      restoreRegExpLastIndex(source[i], target[i], seen);
    }
    return;
  }
  for (const key of Object.keys(source)) {
    if (key in target) {
      restoreRegExpLastIndex(source[key], target[key], seen);
    }
  }
}

function snapshotProposalPayload(value, stableBefore = value.before) {
  const clone = globalThis.structuredClone;
  if (typeof clone !== 'function') {
    throw new AIError('tool_failed', 'Structured cloning is unavailable for proposal execution payloads.');
  }
  let payload;
  try {
    payload = {
      target: clone(value.target),
      before: clone(stableBefore),
      after: clone(value.after),
    };
    restoreRegExpLastIndex(value.target, payload.target);
    restoreRegExpLastIndex(stableBefore, payload.before);
    restoreRegExpLastIndex(value.after, payload.after);
  } catch {
    throw new AIError('invalid_tool_call', 'Proposal execution payload must be structured-cloneable.');
  }
  if (containsSharedMemory(payload)) {
    throw new AIError('invalid_tool_call', 'Proposal execution payload must not contain shared memory.');
  }
  return payload;
}

// `structuredClone` omits symbol-keyed properties and invokes accessors. The
// proposal boundary must not silently lose identity-bearing state or read a
// mutable accessor twice while preparing an approval. Capture the top-level
// before value once in create(), then reject unsupported nested accessors and
// symbol keys without invoking them.
function admitBoundedProposalState(values) {
  let binaryBytes = 0;
  let nodes = 0;
  const seen = new WeakSet();
  const rejectNodeBudget = () => {
    throw new AIError('tool_failed',
      'Proposal state exceeds the admitted snapshot work budget and cannot be snapshotted or fingerprinted safely.');
  };
  const spendNode = () => {
    nodes += 1;
    if (nodes > PROPOSAL_STATE_MAX_NODES) rejectNodeBudget();
  };
  const visit = (value, depth) => {
    if (value === null || typeof value !== 'object') return;
    if (depth > PROPOSAL_STATE_MAX_DEPTH) {
      throw new AIError('tool_failed',
        'Proposal state is nested beyond the admitted snapshot depth and cannot be snapshotted safely.');
    }
    spendNode();
    if (seen.has(value)) return;
    seen.add(value);
    const binary = intrinsicBinaryContainer(value);
    if (binary) {
      const backingBuffer = binary.buffer;
      if (backingBuffer && !seen.has(backingBuffer)) {
        seen.add(backingBuffer);
        binaryBytes += backingBuffer.byteLength || 0;
      } else if (!backingBuffer) {
        binaryBytes += binary.byteLength || 0;
      }
      if (binaryBytes > PROPOSAL_STATE_MAX_BINARY_BYTES) {
        throw new AIError('tool_failed',
          'Proposal state binary payload exceeds the admitted size budget and cannot be snapshotted or fingerprinted safely.');
      }
      return;
    }
    if (value instanceof RegExp) {
      // Native source getter neither runs a matching operation nor reads a
      // user-defined own property; the snapshot validator below still checks
      // all own enumerable keys, including accessors.
      const getSource = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source').get;
      if (getSource.call(value).length > PROPOSAL_STATE_MAX_REGEXP_CODE_UNITS) {
        throw new AIError('tool_failed', 'Proposal regular expression exceeds the admitted pattern length.');
      }
    }
    if (value instanceof Map) {
      const entryNodes = value.size * 2;
      if (value.size > PROPOSAL_STATE_MAX_NODES || entryNodes > PROPOSAL_STATE_MAX_NODES || nodes + entryNodes > PROPOSAL_STATE_MAX_NODES) rejectNodeBudget();
      for (const [key, item] of value) { spendNode(); spendNode(); visit(key, depth + 1); visit(item, depth + 1); }
      return;
    }
    if (value instanceof Set) {
      if (value.size > PROPOSAL_STATE_MAX_NODES || nodes + value.size > PROPOSAL_STATE_MAX_NODES) rejectNodeBudget();
      for (const item of value) { spendNode(); visit(item, depth + 1); }
      return;
    }
    if (Array.isArray(value)) {
      // Bounded by length before touching any element; read descriptors so getters never run.
      if (nodes + value.length > PROPOSAL_STATE_MAX_NODES) rejectNodeBudget();
      for (let i = 0; i < value.length; i += 1) {
        spendNode();
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (desc && !Object.hasOwn(desc, 'value')) {
          throw new AIError('tool_failed', 'Proposal state contains accessor-backed state and cannot be snapshotted safely.');
        }
        visit(desc ? desc.value : undefined, depth + 1);
      }
      return;
    }
    const keys = Object.keys(value);
    if (nodes + keys.length > PROPOSAL_STATE_MAX_NODES) rejectNodeBudget();
    for (const key of keys) {
      spendNode();
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !Object.hasOwn(desc, 'value')) {
        throw new AIError('tool_failed', 'Proposal state contains accessor-backed state and cannot be snapshotted safely.');
      }
      visit(desc.value, depth + 1);
    }
  };
  for (const value of values) {
    if (value === null || typeof value !== 'object') spendNode();
    else visit(value, 0);
  }
}

function rejectUnstableProposalState(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null && !SUPPORTED_PROPOSAL_STATE_PROTOTYPES.has(prototype)) {
      throw new AIError('tool_failed', 'Proposal state contains an unsupported non-plain object and cannot be snapshotted safely.');
    }
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key === 'symbol')) {
      throw new AIError('tool_failed', 'Proposal state contains symbol-keyed own properties and cannot be fingerprinted safely.');
    }
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        throw new AIError('tool_failed', 'Proposal state contains accessor-backed state and cannot be snapshotted safely.');
      }
      rejectUnstableProposalState(descriptor.value, seen);
    }
    if (prototype === Map.prototype) {
      for (const [key, item] of MAP_ENTRIES.call(value)) {
        rejectUnstableProposalState(key, seen);
        rejectUnstableProposalState(item, seen);
      }
    } else if (prototype === Set.prototype) {
      for (const item of SET_VALUES.call(value)) rejectUnstableProposalState(item, seen);
    }
  } catch (error) {
    if (error instanceof AIError) throw error;
    throw new AIError('tool_failed', 'Proposal state cannot be snapshotted safely.');
  }
}

function containsSharedMemory(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return false;
  const SharedBuffer = globalThis.SharedArrayBuffer;
  if (typeof SharedBuffer === 'function' && value instanceof SharedBuffer) return true;
  if (ArrayBuffer.isView(value)) {
    return typeof SharedBuffer === 'function' && value.buffer instanceof SharedBuffer;
  }
  if (value instanceof ArrayBuffer) return false;
  if (seen.has(value)) return false;
  seen.add(value);

  if (value instanceof Map) {
    for (const [key, item] of value) {
      if (containsSharedMemory(key, seen) || containsSharedMemory(item, seen)) return true;
    }
    return false;
  }
  if (value instanceof Set) {
    for (const item of value) {
      if (containsSharedMemory(item, seen)) return true;
    }
    return false;
  }

  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if ('value' in descriptor && containsSharedMemory(descriptor.value, seen)) return true;
  }
  return false;
}

/**
 * Stale-state fingerprint.
 *
 * `revision` and `bindingRevision` are safety checks: they decide whether the
 * thing the user approved is still the thing about to be written. A 32-bit
 * hash is far too small for that job — with a 32-bit digest an unrelated state
 * passes the guard by accident often enough to matter, and it is trivially
 * steerable. The canonical text is therefore digested with the same 128-bit
 * primitive the rest of the product uses for identity.
 *
 * `stableDigest` is given the canonical *text*, never the raw value: the text
 * already carries the type tags, so nothing is lost to `jsonSafe` on the way in.
 */
function fingerprint(value) {
  return stableDigest(canonicalIdentity(value));
}

/**
 * Domain-separated canonical text for one value.
 *
 * The previous encoding described non-JSON values with ordinary objects
 * (`{"$bigint":"1"}`, `{"$number":"NaN"}`, `{"$undefined":true}`) while the
 * ordinary-object branch was free to use those very keys. So `1n` and
 * `{ $bigint: '1' }` produced the same text, and a proposal approved against
 * `before: 1n` passed its stale-state guard against a completely different
 * current state (#1299).
 *
 * Renaming the magic keys only moves that collision. Instead every value kind
 * now carries its own leading tag, and no tag's payload can be produced by
 * another kind:
 *
 *   z null · v undefined · b boolean · i bigint · d number · s string
 *   x symbol/function · t Date · y bytes · m Map · e Set · a array · o object
 *
 * Strings are JSON-quoted after their tag, numbers and bigints are terminated,
 * so concatenating elements with `,` stays unambiguous.
 */
function intrinsicBinaryContainer(value) {
  if (typeof ARRAY_BUFFER_BYTE_LENGTH_GETTER === 'function') {
    try {
      const byteLength = ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(value);
      return { kind: 'ArrayBuffer', buffer: value, byteOffset: 0, byteLength };
    } catch {
      // Not an ArrayBuffer internal-slot receiver; continue with view brands.
    }
  }
  if (!ArrayBuffer.isView(value)) return null;
  if (typeof TYPED_ARRAY_TAG_GETTER === 'function'
      && typeof TYPED_ARRAY_BUFFER_GETTER === 'function'
      && typeof TYPED_ARRAY_BYTE_OFFSET_GETTER === 'function'
      && typeof TYPED_ARRAY_BYTE_LENGTH_GETTER === 'function') {
    const kind = TYPED_ARRAY_TAG_GETTER.call(value);
    if (typeof kind === 'string' && kind) {
      return {
        kind,
        buffer: TYPED_ARRAY_BUFFER_GETTER.call(value),
        byteOffset: TYPED_ARRAY_BYTE_OFFSET_GETTER.call(value),
        byteLength: TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value),
      };
    }
  }
  if (typeof DATA_VIEW_BUFFER_GETTER === 'function'
      && typeof DATA_VIEW_BYTE_OFFSET_GETTER === 'function'
      && typeof DATA_VIEW_BYTE_LENGTH_GETTER === 'function') {
    try {
      return {
        kind: 'DataView',
        buffer: DATA_VIEW_BUFFER_GETTER.call(value),
        byteOffset: DATA_VIEW_BYTE_OFFSET_GETTER.call(value),
        byteLength: DATA_VIEW_BYTE_LENGTH_GETTER.call(value),
      };
    } catch {
      // ArrayBuffer.isView() was true but no supported intrinsic brand matched.
    }
  }
  throw new AIError('tool_failed', 'Proposal binary-container identity cannot be determined safely.');
}

function canonicalIdentity(value, stack = new Set()) {
  if (value === null) return 'z';
  if (value === undefined) return 'v';
  const type = typeof value;
  if (type === 'boolean') return value ? 'b1' : 'b0';
  if (type === 'bigint') return `i${value.toString(10)};`;
  if (type === 'number') {
    if (Number.isNaN(value)) return 'dNaN;';
    if (value === Infinity) return 'dInfinity;';
    if (value === -Infinity) return 'd-Infinity;';
    if (Object.is(value, -0)) return 'd-0;';
    return `d${JSON.stringify(value)};`;
  }
  if (type === 'string') return `s${JSON.stringify(value)}`;
  if (type === 'symbol' || type === 'function') {
    // Function and symbol identity cannot survive a String() encoding: distinct
    // closures share source text (captures never appear in toString()) and
    // distinct symbols share their description. Mapping them into the `x`
    // domain aliased different approved states into one revision (#5754), so
    // proposal state and binding snapshots refuse them fail-closed instead.
    throw new AIError('tool_failed', 'Proposal state cannot contain function or symbol values.');
  }
  if (type !== 'object') return `x${JSON.stringify(String(value))}`;

  if (stack.has(value)) throw new AIError('tool_failed', 'Proposal state contains a cyclic value and cannot be fingerprinted safely.');
  stack.add(value);
  try {
    // Symbol-keyed own properties are own state too, but a canonical text
    // cannot distinguish two distinct symbols sharing a description. The
    // stale-state contract therefore refuses symbol-keyed state explicitly
    // instead of silently omitting part of the value (#5945).
    if (Object.getOwnPropertySymbols(value).length) {
      throw new AIError('tool_failed', 'Proposal state contains symbol-keyed own properties and cannot be fingerprinted safely.');
    }
    if (value instanceof Date) return `t${JSON.stringify(Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString())}`;
    const binary = intrinsicBinaryContainer(value);
    if (binary) {
      const bytes = new Uint8Array(binary.buffer, binary.byteOffset, binary.byteLength);
      let hexText = '';
      for (const byte of bytes) hexText += byte.toString(16).padStart(2, '0');
      // Raw bytes are not the whole state for binary containers: the same
      // bytes can represent a different typed-array/DataView kind or a view
      // with different bounds. Read kind/offset/length from intrinsic slots,
      // never caller-controlled properties or @@toStringTag (#6215). The patch
      // path canonicalizes its accepted byte containers before this point
      // (#6171), so its deliberate Uint8Array/Array parity is preserved.
      return `y${JSON.stringify(binary.kind)}:${binary.byteOffset}:${binary.byteLength}:${JSON.stringify(hexText)}`;
    }
    // Map/Set entry order is part of the value, so it is preserved rather than
    // sorted: two maps built in a different order are different states.
    if (value instanceof Map) {
      return `m[${Array.from(value.entries()).map(([k, v]) => `${canonicalIdentity(k, stack)}:${canonicalIdentity(v, stack)}`).join(',')}]`;
    }
    if (value instanceof Set) {
      return `e[${Array.from(value.values()).map((item) => canonicalIdentity(item, stack)).join(',')}]`;
    }
    // RegExp matching state includes source, flags, and lastIndex. The latter
    // is non-enumerable but changes global/sticky matching behavior, so omitting
    // it would let a changed approved state pass the stale-state guard (#6250).
    if (value instanceof RegExp) {
      return `r${JSON.stringify(value.source)}:${JSON.stringify(value.flags)}:${canonicalIdentity(value.lastIndex, stack)}`;
    }
    // Fingerprinting decides whether the user-approved state is still the
    // state about to be written. A non-plain object (custom class, host
    // object, boxed primitive, ...) whose meaningful state sits in internal
    // slots cannot be encoded completely here, so it must fail closed
    // instead of collapsing to whatever own enumerable keys happen to show.
    if (Array.isArray(value) && Object.getPrototypeOf(value) !== Array.prototype) {
      throw new AIError('tool_failed', 'Proposal state contains an unsupported non-plain object and cannot be fingerprinted safely.');
    }
    if (!Array.isArray(value)) {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new AIError('tool_failed', 'Proposal state contains an unsupported non-plain object and cannot be fingerprinted safely.');
      }
    }
    if (Array.isArray(value)) {
      if (value.length > PROPOSAL_STATE_MAX_NODES) {
        throw new AIError('tool_failed',
          'Proposal state exceeds the admitted snapshot work budget and cannot be snapshotted or fingerprinted safely.');
      }
      // Preserve sparse holes explicitly so array length/state changes cannot alias.
      const items = [];
      for (let index = 0; index < value.length; index++) {
        items.push(Object.prototype.hasOwnProperty.call(value, index)
          ? `p${canonicalIdentity(value[index], stack)}`
          : 'h');
      }
      return `a[${items.join(',')}]`;
    }
    // Own keys only, and `__proto__` among them is data here, not a mutation:
    // it is read with Object.keys/direct access and never assigned onto a
    // result object, so it cannot reach a prototype.
    const keys = Object.keys(value).sort();
    return `o{${keys.map((key) => `${JSON.stringify(key)}:${canonicalIdentity(value[key], stack)}`).join(',')}}`;
  } finally {
    stack.delete(value);
  }
}

function persistedValueRevision(value) {
  return stableDigest(JSON.stringify(encodePersistedValue(value)));
}

function encodePersistedExecutionPayload(payload) {
  return JSON.stringify({
    version: 1,
    target: encodePersistedValue(payload.target),
    before: encodePersistedValue(payload.before),
    after: encodePersistedValue(payload.after),
  });
}

function decodePersistedExecutionPayload(text) {
  let envelope;
  try { envelope = JSON.parse(text); } catch {
    throw new AIError('tool_failed', 'Persisted proposal execution payload is invalid.');
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope.version !== 1
    || !Object.hasOwn(envelope, 'target') || !Object.hasOwn(envelope, 'before') || !Object.hasOwn(envelope, 'after')) {
    throw new AIError('tool_failed', 'Persisted proposal execution payload is invalid.');
  }
  const budget = { nodes: 0, binaryBytes: 0 };
  return {
    target: decodePersistedValue(envelope.target, budget),
    before: decodePersistedValue(envelope.before, budget),
    after: decodePersistedValue(envelope.after, budget),
  };
}

function encodePersistedValue(root) {
  const seen = new Map();
  const encode = (value) => {
    if (value === null) return ['null'];
    if (value === undefined) return ['undefined'];
    const type = typeof value;
    if (type === 'boolean') return ['boolean', value];
    if (type === 'string') return ['string', value];
    if (type === 'bigint') return ['bigint', value.toString(10)];
    if (type === 'number') {
      if (Number.isNaN(value)) return ['number', 'NaN'];
      if (value === Infinity) return ['number', 'Infinity'];
      if (value === -Infinity) return ['number', '-Infinity'];
      if (Object.is(value, -0)) return ['number', '-0'];
      return ['number', value];
    }
    if (type === 'symbol' || type === 'function' || type !== 'object') {
      throw new AIError('tool_failed', 'Proposal execution payload cannot be persisted losslessly.');
    }
    if (seen.has(value)) return ['ref', seen.get(value)];
    const id = seen.size;
    seen.set(value, id);

    if (value instanceof Date) return ['date', id, Number.isNaN(value.getTime()) ? null : value.toISOString()];
    const binary = intrinsicBinaryContainer(value);
    if (binary) {
      if (binary.kind === 'ArrayBuffer') {
        const bytes = Array.from(new Uint8Array(binary.buffer, 0, binary.byteLength));
        return ['buffer', id, bytes];
      }
      return ['view', id, binary.kind, binary.byteOffset, binary.byteLength, encode(binary.buffer)];
    }
    if (value instanceof RegExp) {
      // R1-J-07: portable snapshots must satisfy the same bounded format the
      // decoder admits; never persist a value the product cannot restore.
      validateProposalRegExpSource(value.source, value.flags);
      return ['regexp', id, value.source, value.flags, value.lastIndex];
    }
    if (value instanceof Map) return ['map', id, Array.from(value.entries(), ([key, item]) => [encode(key), encode(item)])];
    if (value instanceof Set) return ['set', id, Array.from(value.values(), encode)];
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new AIError('tool_failed', 'Proposal execution payload cannot be persisted losslessly.');
      }
      const entries = Object.keys(value).map((key) => [key, encode(value[key])]);
      return ['array', id, value.length, entries];
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new AIError('tool_failed', 'Proposal execution payload cannot be persisted losslessly.');
    }
    return ['object', id, proto === null ? 0 : 1, Object.keys(value).map((key) => [key, encode(value[key])])];
  };
  return encode(root);
}

function decodePersistedValue(root, budget = null) {
  const refs = new Map();
  const state = budget || { nodes: 0, binaryBytes: 0 };
  const spendNodes = (count = 1) => {
    state.nodes += count;
    if (state.nodes > PROPOSAL_STATE_MAX_NODES) {
      throw new AIError('tool_failed', 'Persisted proposal execution payload exceeds the admitted node budget.');
    }
  };
  const decode = (node, depth = 0) => {
    if (depth > PROPOSAL_STATE_MAX_DEPTH) {
      throw new AIError('tool_failed', 'Persisted proposal execution payload exceeds the admitted nesting depth.');
    }
    spendNodes(1);
    if (!Array.isArray(node) || typeof node[0] !== 'string') throw new AIError('tool_failed', 'Persisted proposal execution value is invalid.');
    const tag = node[0];
    if (tag === 'null' && node.length === 1) return null;
    if (tag === 'undefined' && node.length === 1) return undefined;
    if (tag === 'boolean' && node.length === 2 && typeof node[1] === 'boolean') return node[1];
    if (tag === 'string' && node.length === 2 && typeof node[1] === 'string') return node[1];
    if (tag === 'bigint' && node.length === 2 && typeof node[1] === 'string' && /^-?\d+$/.test(node[1])) return BigInt(node[1]);
    if (tag === 'number' && node.length === 2) {
      if (node[1] === 'NaN') return NaN;
      if (node[1] === 'Infinity') return Infinity;
      if (node[1] === '-Infinity') return -Infinity;
      if (node[1] === '-0') return -0;
      if (typeof node[1] === 'number' && Number.isFinite(node[1])) return node[1];
      throw new AIError('tool_failed', 'Persisted proposal execution number is invalid.');
    }
    if (tag === 'ref' && node.length === 2 && Number.isSafeInteger(node[1]) && node[1] >= 0 && refs.has(node[1])) return refs.get(node[1]);

    const id = node[1];
    if (!Number.isSafeInteger(id) || id < 0 || refs.has(id)) throw new AIError('tool_failed', 'Persisted proposal execution reference is invalid.');
    if (tag === 'date' && node.length === 3 && (node[2] === null || typeof node[2] === 'string')) {
      // clock-ok: proposal Date value deserialization
      const value = node[2] === null ? new Date(NaN) : new Date(node[2]);
      refs.set(id, value);
      return value;
    }
    if (tag === 'buffer' && node.length === 3) {
      if (!Array.isArray(node[2]) || state.binaryBytes + node[2].length > PROPOSAL_STATE_MAX_BINARY_BYTES) {
        throw new AIError('tool_failed', 'Persisted proposal execution binary payload exceeds the admitted size budget.');
      }
      state.binaryBytes += node[2].length;
      const bytes = decodePersistedBytes(node[2]);
      const value = Uint8Array.from(bytes).buffer;
      refs.set(id, value);
      return value;
    }
    if (tag === 'view' && node.length === 6 && typeof node[2] === 'string'
      && Number.isSafeInteger(node[3]) && node[3] >= 0 && Number.isSafeInteger(node[4]) && node[4] >= 0) {
      const buffer = decode(node[5], depth + 1);
      if (!(buffer instanceof ArrayBuffer) || node[3] + node[4] > buffer.byteLength) {
        throw new AIError('tool_failed', 'Persisted proposal execution view is invalid.');
      }
      const value = persistedView(node[2], buffer, node[3], node[4]);
      refs.set(id, value);
      return value;
    }
    if (tag === 'regexp' && node.length === 5 && typeof node[2] === 'string' && typeof node[3] === 'string'
      && Number.isSafeInteger(node[4]) && node[4] >= 0) {
      validateProposalRegExpSource(node[2], node[3]);
      let value;
      try {
        value = new RegExp(node[2], node[3]);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new AIError('tool_failed', 'Persisted proposal regular expression syntax is invalid.');
      }
      value.lastIndex = node[4];
      refs.set(id, value);
      return value;
    }
    if (tag === 'map' && node.length === 3 && Array.isArray(node[2])) {
      const entryNodes = node[2].length * 2;
      if (node[2].length > PROPOSAL_STATE_MAX_NODES || entryNodes > PROPOSAL_STATE_MAX_NODES || state.nodes + entryNodes > PROPOSAL_STATE_MAX_NODES) {
        spendNodes(entryNodes);
      }
      const value = new Map();
      refs.set(id, value);
      for (const entry of node[2]) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new AIError('tool_failed', 'Persisted proposal execution map is invalid.');
        value.set(decode(entry[0], depth + 1), decode(entry[1], depth + 1));
      }
      return value;
    }
    if (tag === 'set' && node.length === 3 && Array.isArray(node[2])) {
      if (state.nodes + node[2].length > PROPOSAL_STATE_MAX_NODES) spendNodes(node[2].length);
      const value = new Set();
      refs.set(id, value);
      for (const item of node[2]) value.add(decode(item, depth + 1));
      return value;
    }
    if (tag === 'array' && node.length === 4 && Number.isSafeInteger(node[2]) && node[2] >= 0 && Array.isArray(node[3])) {
      if (node[2] > PROPOSAL_STATE_MAX_NODES || node[3].length > PROPOSAL_STATE_MAX_NODES
        || state.nodes + Math.max(node[2], node[3].length) > PROPOSAL_STATE_MAX_NODES) {
        throw new AIError('tool_failed', 'Persisted proposal execution array exceeds the admitted node budget.');
      }
      if (node[2] > node[3].length) spendNodes(node[2] - node[3].length);
      const value = new Array(node[2]);
      refs.set(id, value);
      decodePersistedEntries(value, node[3], (child) => decode(child, depth + 1), { arrayLength: node[2] });
      return value;
    }
    if (tag === 'object' && node.length === 4 && (node[2] === 0 || node[2] === 1) && Array.isArray(node[3])) {
      if (node[3].length > PROPOSAL_STATE_MAX_NODES || state.nodes + node[3].length > PROPOSAL_STATE_MAX_NODES) {
        throw new AIError('tool_failed', 'Persisted proposal execution object exceeds the admitted node budget.');
      }
      const value = node[2] === 0 ? Object.create(null) : {};
      refs.set(id, value);
      decodePersistedEntries(value, node[3], (child) => decode(child, depth + 1));
      return value;
    }
    throw new AIError('tool_failed', 'Persisted proposal execution value is invalid.');
  };
  return decode(root, 0);
}

function decodePersistedEntries(target, entries, decode, { arrayLength = null } = {}) {
  const keys = new Set();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || keys.has(entry[0])) {
      throw new AIError('tool_failed', 'Persisted proposal execution object is invalid.');
    }
    const key = entry[0];
    if (arrayLength != null && /^(?:0|[1-9]\d*)$/.test(key)) {
      const index = Number(key);
      const isArrayIndex = Number.isInteger(index) && index >= 0 && index < 0xffffffff && String(index) === key;
      if (isArrayIndex && index >= arrayLength) throw new AIError('tool_failed', 'Persisted proposal execution array is invalid.');
    }
    keys.add(key);
    Object.defineProperty(target, key, { value: decode(entry[1]), writable: true, enumerable: true, configurable: true });
  }
}

function decodePersistedBytes(value) {
  if (!Array.isArray(value)) throw new AIError('tool_failed', 'Persisted proposal execution bytes are invalid.');
  for (const byte of value) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new AIError('tool_failed', 'Persisted proposal execution bytes are invalid.');
  }
  return value;
}

/** @type {Map<string, any>} */
const PERSISTED_VIEW_CONSTRUCTORS = new Map([
  ['Int8Array', Int8Array],
  ['Uint8Array', Uint8Array],
  ['Uint8ClampedArray', Uint8ClampedArray],
  ['Int16Array', Int16Array],
  ['Uint16Array', Uint16Array],
  ['Int32Array', Int32Array],
  ['Uint32Array', Uint32Array],
  ['Float32Array', Float32Array],
  ['Float64Array', Float64Array],
  ['BigInt64Array', BigInt64Array],
  ['BigUint64Array', BigUint64Array],
]);
if (typeof Float16Array === 'function') PERSISTED_VIEW_CONSTRUCTORS.set('Float16Array', Float16Array);

function persistedView(kind, buffer, byteOffset, byteLength) {
  if (kind === 'DataView') return new DataView(buffer, byteOffset, byteLength);
  const Ctor = PERSISTED_VIEW_CONSTRUCTORS.get(kind);
  if (typeof Ctor !== 'function' || !Ctor.BYTES_PER_ELEMENT || byteLength % Ctor.BYTES_PER_ELEMENT !== 0) {
    throw new AIError('tool_failed', 'Persisted proposal execution view kind is invalid.');
  }
  return new Ctor(buffer, byteOffset, byteLength / Ctor.BYTES_PER_ELEMENT);
}

function randomToken() {
  const crypto = globalThis.crypto;
  if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  if (!crypto || typeof crypto.getRandomValues !== 'function') {
    throw new AIError('tool_failed', 'Secure randomness is unavailable for approval tokens.');
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let token = 'approval_';
  for (const byte of bytes) token += byte.toString(16).padStart(2, '0');
  return token;
}
