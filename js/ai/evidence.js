import { EVIDENCE_STATUSES } from './schema.js';
import { addressText, jsonSafe } from './validation.js';
import { evidenceStoreToCanonicalGraph } from '../core/evidence/compat.js';
import { stableDigest, stableStringify, jsonSafe as canonicalJsonSafe } from '../core/identity/index.js';
import { isPersistedConfirmedEnvelope } from './session-core/persisted-confirmed.js';
import { globalCandidateAuthority } from '../agent/candidate-authority.js';

const DETERMINISTIC_VERIFICATION = Symbol('deterministic-verification');

const SEMANTIC_SOURCE_KEYS = Object.freeze([
  'id', 'kind', 'status', 'address', 'addr', 'functionAddress', 'function', 'row', 'instructionId',
  'operation', 'relation', 'location', 'source', 'sink', 'value', 'threshold', 'condition', 'operator',
  'name', 'selector', 'signature', 'confidence', 'verified', 'reason', 'evidence', 'verification',
]);

function compactSource(value) {
  const safe = jsonSafe(value);
  const text = JSON.stringify(safe);
  if (text.length <= 4096) return safe;
  if (!safe || typeof safe !== 'object' || Array.isArray(safe)) return { oversized: true, bytes: text.length, type: Array.isArray(safe) ? 'array' : typeof safe };
  const semantic = {};
  for (const key of SEMANTIC_SOURCE_KEYS) if (safe[key] !== undefined) semantic[key] = safe[key];
  return { oversized: true, bytes: text.length, semantic };
}

function firstAddress(value) {
  if (!value || typeof value !== 'object') return null;
  return addressText(value.functionAddress ?? value.function ?? value.address ?? value.addr ?? value.target);
}

/*
 * add() 境界で timestamp を canonical graph が受理できる string に限定する。
 * 欠けていれば現時点の ISO string を入れる。string 以外は保存せず拒否する
 * （fail-closed）。canonical 側の createdAt は string しか受理しない。
 */
function evidenceTimestamp(value) {
  // clock-ok: evidence timestamp serialization/cloning
  if (value == null || value === '') return new Date().toISOString();
  if (typeof value !== 'string') throw new TypeError('evidence-invalid-timestamp');
  return value;
}

function factRows(result) {
  const rows = [];
  for (const key of ['results', 'updates', 'sites', 'functions', 'paths', 'causalPaths']) {
    const values = Array.isArray(result && result[key]) ? result[key] : [];
    values.forEach((row, index) => rows.push({ key, index, row }));
  }
  if (!rows.length && result && typeof result === 'object') rows.push({ key: 'result', index: null, row: result });
  return rows;
}

function evidenceIds(row) {
  const ids = new Set();
  if (row && typeof row.id === 'string') ids.add(row.id);
  for (const id of Array.isArray(row && row.evidence) ? row.evidence : []) {
    if (typeof id === 'string') ids.add(id);
    else if (id && typeof id.id === 'string') ids.add(id.id);
  }
  return Array.from(ids);
}

function verifiedEvidenceIds(value) {
  const ids = new Set();
  const add = (entry) => {
    if (typeof entry === 'string' && entry) ids.add(entry);
    else if (entry && typeof entry.id === 'string') ids.add(entry.id);
  };
  for (const key of ['verifiedEvidenceIds', 'verifiedEvidence', 'verifiedIds']) {
    for (const entry of Array.isArray(value && value[key]) ? value[key] : []) add(entry);
  }
  for (const entry of Array.isArray(value?.verification?.evidenceIds) ? value.verification.evidenceIds : []) add(entry);
  return ids;
}

function semanticRecord(record) {
  if (!record) return null;
  return jsonSafe({
    id: record.id,
    kind: record.kind,
    title: record.title,
    sourceTool: record.sourceTool,
    sourceBinding: record.sourceBinding || null,
    address: record.address || null,
    functionAddress: record.functionAddress || null,
    functionName: record.functionName || null,
    summary: record.summary || null,
    sourceData: record.sourceData ?? null,
    navigation: record.navigation ?? null,
  });
}
function sameSemanticRecord(left, right) {
  return JSON.stringify(semanticRecord(left)) === JSON.stringify(semanticRecord(right));
}

// Evidence records are authority-bearing state. Public readers must receive
// owned snapshots so a caller cannot rewrite status, provenance, or a nested
// payload and thereby bypass the private verification/indexing paths.
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_KIND = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, Symbol.toStringTag).get;
const TYPED_ARRAY_TYPES = new Map([
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
  Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array,
  BigUint64Array, globalThis.Float16Array,
].filter((type) => typeof type === 'function').map((type) => [type.name, type]));

function cloneOwned(value, seen = new WeakMap()) {
  if (value == null || typeof value !== 'object') return value;
  const previous = seen.get(value);
  if (previous) return previous;
  const tag = Object.prototype.toString.call(value);
  let copy;
  if (ArrayBuffer.isView(value)) {
    const kind = TYPED_ARRAY_KIND.call(value);
    const prototype = kind ? TYPED_ARRAY_PROTOTYPE : DataView.prototype;
    const field = (key) => Object.getOwnPropertyDescriptor(prototype, key).get.call(value);
    const buffer = cloneOwned(field('buffer'), seen);
    // A custom property on the buffer may already have cloned this view.
    if (seen.has(value)) return seen.get(value);
    copy = kind
      ? new (TYPED_ARRAY_TYPES.get(kind))(buffer, field('byteOffset'), field('length'))
      : new DataView(buffer, field('byteOffset'), field('byteLength'));
  } else if (tag === '[object ArrayBuffer]') {
    const length = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get.call(value);
    copy = new ArrayBuffer(length);
    new Uint8Array(copy).set(new Uint8Array(value));
  } else if (typeof SharedArrayBuffer === 'function' && tag === '[object SharedArrayBuffer]') {
    const length = Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get.call(value);
    copy = new SharedArrayBuffer(length);
    new Uint8Array(copy).set(new Uint8Array(value));
  } else if (tag === '[object Date]') {
    // clock-ok: evidence timestamp serialization/cloning
    copy = new Date(Date.prototype.getTime.call(value));
  } else if (tag === '[object Map]') {
    copy = new Map();
  } else if (tag === '[object Set]') {
    copy = new Set();
  } else if (tag === '[object RegExp]') {
    copy = new RegExp(value.source, value.flags);
    copy.lastIndex = value.lastIndex;
  } else {
    copy = Array.isArray(value) ? new Array(value.length)
      : Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
  }
  seen.set(value, copy);
  if (copy instanceof Map) {
    for (const [key, item] of Map.prototype.entries.call(value)) copy.set(cloneOwned(key, seen), cloneOwned(item, seen));
  } else if (copy instanceof Set) {
    for (const item of Set.prototype.values.call(value)) copy.add(cloneOwned(item, seen));
  }
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(copy, key, {
      value: cloneOwned(item, seen), enumerable: true, configurable: true, writable: true,
    });
  }
  return copy;
}

function freezeOwned(value, seen = new WeakSet()) {
  if (value == null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (value instanceof Map) {
    for (const [key, item] of value) { freezeOwned(key, seen); freezeOwned(item, seen); }
  } else if (value instanceof Set) {
    for (const item of value) freezeOwned(item, seen);
  }
  for (const item of Object.values(value)) freezeOwned(item, seen);
  // Nonempty typed arrays cannot be frozen, and RegExp execution writes
  // lastIndex. Their native state stays usable on these detached copies;
  // ingestion and every public read clone it again to protect stored data.
  if (ArrayBuffer.isView(value) || value instanceof RegExp) return value;
  return Object.freeze(value);
}

function immutableSnapshot(value) {
  return freezeOwned(cloneOwned(value));
}

// Observation provenance references are identity keys, not presentation text:
// only a canonical non-empty primitive string may reach a record, so a
// structured value can never launder into another observation's identity
// (#5425). Identity fields, including identity-bearing paths, fail closed.
function canonicalIdentityRef(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/*
 * #8788: `EvidenceStore.add()` previously collapsed every structured
 * `sourceBinding` through `String(...)`, so two distinct provenances (for
 * example `{type:'fn',target:'A'}` and `{type:'fn',target:'B'}`) both became
 * `"[object Object]"` and hashed to the same auto evidence ID. The canonical
 * contract is that a record's declared source binding is identity material, so
 * it must either stay a primitive string (existing binding-key path) or be an
 * owned, JSON-safe canonical value; the store must not launder a
 * `toString()`/`Symbol.toStringTag` object into the shared `[object Object]`
 * spelling. Unsupported shapes (function, symbol, cyclic, class instance,
 * non-plain prototype, oversized array) fail closed instead of silently
 * aliasing to another provenance.
 */
function canonicalSourceBinding(value) {
  if (value == null) return '';
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'bigint') {
    return String(value);
  }
  if (type !== 'object') throw new TypeError('evidence-invalid-sourceBinding');
  let normalized;
  try { normalized = canonicalJsonSafe(value); }
  catch { throw new TypeError('evidence-invalid-sourceBinding'); }
  if (normalized == null || typeof normalized !== 'object') {
    throw new TypeError('evidence-invalid-sourceBinding');
  }
  return normalized;
}

// A present-but-unusable sourceRef: neither canonicalizable to a reference
// nor absent. String refs are always canonical; object refs must carry at
// least one canonical identity field, and an explicit path must itself be a
// canonical primitive string because ingest() uses it for permanent IDs.
function malformedSourceRef(sourceRef) {
  if (sourceRef == null) return false;
  if (typeof sourceRef === 'string') return sourceRef.length === 0;
  if (typeof sourceRef !== 'object') return true;
  if (Object.hasOwn(sourceRef, 'detailRef') && sourceRef.detailRef != null && !canonicalIdentityRef(sourceRef.detailRef)) return true;
  if (Object.hasOwn(sourceRef, 'evidenceSourceId') && sourceRef.evidenceSourceId != null && !canonicalIdentityRef(sourceRef.evidenceSourceId)) return true;
  if (Object.hasOwn(sourceRef, 'bindingKey') && sourceRef.bindingKey != null && !canonicalIdentityRef(sourceRef.bindingKey)) return true;
  if (Object.hasOwn(sourceRef, 'path') && !canonicalIdentityRef(sourceRef.path)) return true;
  if (canonicalIdentityRef(sourceRef.detailRef) || canonicalIdentityRef(sourceRef.evidenceSourceId)) return false;
  return true;
}

function normalizeSourceRef(sourceRef) {
  if (!sourceRef) return null;
  if (typeof sourceRef === 'string') return { detailRef: sourceRef, path: '$' };
  if (typeof sourceRef !== 'object') return null;
  const path = Object.hasOwn(sourceRef, 'path') ? canonicalIdentityRef(sourceRef.path) : '$';
  if (!path) return null;
  if (canonicalIdentityRef(sourceRef.detailRef)) return {
    detailRef: sourceRef.detailRef,
    path,
    ...(canonicalIdentityRef(sourceRef.bindingKey) ? { bindingKey: sourceRef.bindingKey } : {}),
  };
  if (canonicalIdentityRef(sourceRef.evidenceSourceId)) return { evidenceSourceId: sourceRef.evidenceSourceId, path };
  return null;
}

export class EvidenceStore {
  constructor(initial = [], options = {}) {
    if (!Array.isArray(initial) && initial && typeof initial === 'object') {
      options = initial;
      initial = [];
    }
    this.records = new Map();
    this.recordOrder = new Map();
    this.statusIds = new Map(EVIDENCE_STATUSES.map((status) => [status, []]));
    this.nextRecordOrder = 0;
    this.nextSourcePayloadOrder = 0;
    this.sourcePayloads = new Map();
    this.observationStore = options.observationStore || null;
    for (const evidence of initial) this.add(evidence);
  }

  restorePersistedConfirmed(initial = []) {
    const authority = isPersistedConfirmedEnvelope(initial) ? DETERMINISTIC_VERIFICATION : null;
    for (const evidence of Array.isArray(initial) ? initial : []) {
      this.add(evidence, evidence?.status === 'verified' ? authority : null);
    }
    return this;
  }

  setObservationStore(store) {
    this.observationStore = store || null;
    if (this.observationStore) {
      for (const record of this.records.values()) {
        const sourceId = record.sourceRef?.evidenceSourceId;
        if (sourceId && this.sourcePayloads.has(sourceId)) {
          const stored = this.observationStore.put({
            tool: record.sourceTool || 'evidence-source', arguments: { evidenceId: record.id },
            fullResult: this.sourcePayloads.get(sourceId), functionIdentity: record.functionAddress ?? record.address ?? null, deterministic: true, effectiveScope: record.effectiveScope || null, scopeBoundary: record.scopeBoundary || null,
          });
          const preservedBinding = record.sourceBinding || record.sourceRef?.bindingKey || null;
          const bindingKey = preservedBinding || stored.binding.key;
          record.sourceRef = { detailRef: stored.id, path: record.sourceRef.path || '$', bindingKey };
          if (!record.sourceBinding) record.sourceBinding = stored.binding.key;
          this.sourcePayloads.delete(sourceId);
        }
        if (record.sourceRef?.detailRef) this.observationStore.pin?.(record.sourceRef.detailRef);
      }
    }
    return this;
  }

  add(input, authority = null) {
    if (!input || typeof input !== 'object') return null;
    // Validate before either source-data persistence path can create durable state.
    // The same normalized value is reused for the canonical record (#5946).
    const timestamp = evidenceTimestamp(input.timestamp);
    // An explicitly supplied but malformed sourceRef is a caller contract
    // violation: rejecting the whole evidence record keeps the malformed
    // provenance from being silently replaced (new observation) or dropped
    // (no sourceRef) while sourceData persists anyway (#5425).
    if (malformedSourceRef(input.sourceRef)) return null;
    let explicitId = null;
    if (input.id != null && input.id !== '') {
      if (typeof input.id !== 'string') return null;
      explicitId = input.id.trim();
      if (!explicitId) return null;
    }
    let status = EVIDENCE_STATUSES.includes(input.status) ? input.status : 'unknown';
    if (status === 'verified' && authority !== DETERMINISTIC_VERIFICATION) status = 'supported';

    let sourceRef = normalizeSourceRef(input.sourceRef);
    let createdLocalId = null;
    if (!sourceRef && input.sourceData != null) {
      if (this.observationStore) {
        const stored = this.observationStore.put({
          tool: input.sourceTool || 'evidence-source',
          arguments: { sourceId: input.sourceId || null, evidenceKind: input.kind || 'observation' },
          fullResult: input.sourceData,
          functionIdentity: input.functionAddress ?? input.address ?? null,
          deterministic: true,
          effectiveScope: typeof input.effectiveScope === 'string' && input.effectiveScope ? input.effectiveScope : null,
          scopeBoundary: typeof input.scopeBoundary === 'string' && input.scopeBoundary ? input.scopeBoundary : null,
        });
        sourceRef = { detailRef: stored.id, path: '$', bindingKey: stored.binding.key };
      } else {
        const localId = `evsrc_${stableDigest([input.sourceTool || 'unknown', input.sourceId || null, this.nextSourcePayloadOrder++]).slice(0, 32)}`;
        this.sourcePayloads.set(localId, cloneOwned(input.sourceData));
        createdLocalId = localId;
        sourceRef = { evidenceSourceId: localId, path: '$' };
      }
    }
    const sourceBinding = canonicalSourceBinding(input.sourceBinding ?? sourceRef?.bindingKey ?? null);
    const sourceCoordinate = canonicalIdentityRef(input.sourceCoordinate);
    const identityParts = [
      input.sourceTool || 'unknown', input.sourceId || null,
      (typeof sourceBinding === 'object' ? sourceBinding : (sourceBinding || null)),
      input.address ?? null,
      input.functionAddress ?? null, input.kind || 'observation', input.title || '',
    ];
    if (sourceCoordinate) identityParts.push({ sourceCoordinate });
    const identity = stableStringify(identityParts);
    const id = explicitId || `ev_${stableDigest(identity).slice(0, 32)}`;
    const record = {
      id,
      kind: String(input.kind || 'observation'),
      status,
      title: String(input.title || input.kind || 'Tool evidence').slice(0, 300),
      sourceTool: String(input.sourceTool || 'unknown'),
    };
    // A record's declared source identity is part of its provenance, and it is
    // the only key a producer plan can name. Keeping it on the canonical record
    // is what makes the raw-source -> canonical-record mapping explicit instead
    // of guessed (#8864).
    const sourceId = canonicalIdentityRef(input.sourceId);
    if (sourceId) record.sourceId = sourceId;
    if (sourceBinding) record.sourceBinding = sourceBinding;
    if (sourceRef) record.sourceRef = sourceRef;
    if (typeof input.effectiveScope === 'string' && input.effectiveScope) record.effectiveScope = input.effectiveScope;
    if (typeof input.scopeBoundary === 'string' && input.scopeBoundary) record.scopeBoundary = input.scopeBoundary;
    const address = addressText(input.address);
    const functionAddress = addressText(input.functionAddress);
    if (address) record.address = address;
    if (functionAddress) record.functionAddress = functionAddress;
    if (input.functionName) record.functionName = String(input.functionName).slice(0, 500);
    if (input.summary) record.summary = String(input.summary).slice(0, 2000);
    if (input.sourceData != null) record.sourceData = compactSource(input.sourceData);
    if (Number.isFinite(input.confidence)) record.confidence = Math.max(0, Math.min(1, input.confidence));
    /*
     * timestamp は canonical snapshot が要求する ISO string にここで正規化する。
     * number など string 以外をそのまま保存すると、add() は成功したのに
     * canonicalSnapshot() だけが必ず失敗する record になってしまう（#5946）。
     */
    record.timestamp = timestamp;
    if (input.navigation) record.navigation = jsonSafe(input.navigation);

    const previous = this.records.get(id);
    if (previous?.status === 'verified') {
      if (createdLocalId) this.sourcePayloads.delete(createdLocalId);
      if (!sameSemanticRecord(previous, record)) return immutableSnapshot(previous);
      return immutableSnapshot(previous);
    }
    if (!this.recordOrder.has(id)) this.recordOrder.set(id, this.nextRecordOrder++);
    this.records.set(id, { ...previous, ...record });
    const storedRecord = this.records.get(id);
    const previousSourceId = previous?.sourceRef?.evidenceSourceId ?? null;
    const nextSourceId = storedRecord?.sourceRef?.evidenceSourceId ?? null;
    if (previousSourceId && previousSourceId !== nextSourceId) {
      let stillReferenced = false;
      for (const item of this.records.values()) {
        if (item.sourceRef?.evidenceSourceId === previousSourceId) {
          stillReferenced = true;
          break;
        }
      }
      if (!stillReferenced) this.sourcePayloads.delete(previousSourceId);
    }
    this._indexStatus(id, previous?.status || null, storedRecord?.status || null);
    if (storedRecord?.sourceRef?.detailRef) this.observationStore?.pin?.(storedRecord.sourceRef.detailRef);
    return immutableSnapshot(storedRecord);
  }

  ingest(toolName, result, { verifier = false, sourceRef = null, effectiveScope = null, scopeBoundary = null } = {}) {
    const output = result && result.result != null ? result.result : result;
    if (!output || typeof output !== 'object') return [];
    if (malformedSourceRef(sourceRef)) return [];
    const rootSourceRef = normalizeSourceRef(sourceRef);
    const outputVerifiedIds = verifiedEvidenceIds(output);
    const rows = factRows(output);
    const created = [];
    for (const { key, index, row } of rows) {
      if (!row || typeof row !== 'object') continue;
      const ids = evidenceIds(row);
      if (!ids.length && key === 'result' && !firstAddress(row) && !output.evidence) continue;
      const addr = firstAddress(row) || firstAddress(output);
      const fnAddr = addressText(row.functionAddress ?? row.function ?? output.functionAddress ?? output.address);
      const sourceIds = ids.length ? ids : (Array.isArray(output.evidence) ? output.evidence.filter((x) => typeof x === 'string') : []);
      const rowVerifiedIds = verifiedEvidenceIds(row);
      const rowVerdict = row.verified === true || row.status === 'verified' || row.verification?.verified === true;
      const singleTopLevelVerdict = rows.length === 1 && key === 'result' && (output.verified === true || output.status === 'verified');
      const rowSourceRef = rootSourceRef ? {
        ...rootSourceRef,
        path: key === 'result' ? (rootSourceRef.path || '$') : `${rootSourceRef.path === '$' ? '$.' : `${rootSourceRef.path}.`}${key}[${index}]`,
      } : null;
      // A producer-supplied row id/evidence id is the stable identity. When it
      // is absent, retain the fact's source coordinate so sibling rows cannot
      // collapse into one record. sourceRef.path is already canonicalized;
      // the generated path covers results without an external sourceRef.
      const sourceCoordinate = ids.length
        ? null
        : (rowSourceRef?.path || `$.${key}[${index}]`);
      for (const sourceId of sourceIds.length ? sourceIds : [null]) {
        const sourceVerified = sourceId != null && (rowVerifiedIds.has(sourceId) || outputVerifiedIds.has(sourceId));
        const verified = verifier === true && (sourceVerified || rowVerdict || singleTopLevelVerdict);
        const status = verified ? 'verified' : 'supported';
        const kind = String(row.kind || key || 'observation');
        const evidence = this.add({
          sourceId, sourceTool: toolName, sourceRef: rowSourceRef, sourceBinding: rowSourceRef?.bindingKey,
          sourceCoordinate,
          kind, status, address: addr, functionAddress: fnAddr,
          effectiveScope, scopeBoundary,
          functionName: row.functionName || row.name || output.name,
          title: `${toolName}: ${kind}`,
          summary: summarizeRow(row), sourceData: row,
          confidence: Number.isFinite(row.confidence) ? row.confidence : (status === 'verified' ? 1 : 0.75),
          navigation: addr ? { address: addr } : undefined,
        }, verified ? DETERMINISTIC_VERIFICATION : null);
        if (evidence) created.push(evidence);
      }
    }
    return uniqueById(created);
  }

  ingestPlan(plan) {
    const out = [];
    // The same local-vs-global proof boundary #8673 established for the final
    // answer must hold here: a plan that declares incomplete/partial coverage
    // cannot be laundered into terminal `verified` authority through this
    // consumer, even when its best candidate carries `verification.verified`.
    // Absent coverage metadata (a non-planner producer) stays authoritative, so
    // this is a pure tightening of the partial-proof path (#9004).
    const globalAuthority = globalCandidateAuthority(plan);
    const planAuthoritative = globalAuthority.authoritative;
    /*
     * 決定的検証 authority の照合に使う identity は、canonical に潰せない値を
     * 受理しない。address は addressText() で正規化できる表現だけ、evidence ID は
     * primitive string だけを比較する。jsonSafe() のような打切り projection で
     * hash すると、打切り範囲外だけが異なる別値を同一視できる（#5952）。
     */
    const addressIdentity = (value) => {
      const text = addressText(value);
      return text == null ? null : `address:${text}`;
    };
    const evidenceIdIdentity = (value) =>
      typeof value === 'string' && value.length > 0 ? `id:${value}` : null;
    for (const candidate of plan && plan.candidates || []) {
      const localVerifiedBest = !!(candidate.verification?.verified && plan.best
        && addressIdentity(plan.best.address) !== null
        && addressIdentity(plan.best.address) === addressIdentity(candidate.address));
      const isVerifiedBest = localVerifiedBest && planAuthoritative;
      const explicitlyVerified = new Set([
        ...(candidate.verification?.evidenceIds || []),
        ...(candidate.verification?.verifiedEvidenceIds || []),
      ].map((id) => evidenceIdIdentity(id)).filter((id) => id !== null));
      for (const sourceId of candidate.evidence || []) {
        const verified = isVerifiedBest && explicitlyVerified.has(evidenceIdIdentity(sourceId));
        out.push(this.add({
          sourceId, sourceTool: 'deterministic-goal-planner', kind: 'candidate-source', status: verified ? 'verified' : 'supported',
          functionAddress: candidate.address, functionName: candidate.name,
          title: `${verified ? 'Verified' : 'Ranked'} source for ${candidate.name || addressText(candidate.address)}`,
          summary: `Deterministic score ${candidate.score}; sources: ${(candidate.sources || []).join(', ')}`,
          sourceData: { score: candidate.score, sources: candidate.sources, sourceId }, confidence: verified ? 1 : 0.75,
        }, verified ? DETERMINISTIC_VERIFICATION : null));
      }
      if (localVerifiedBest) {
        const terminal = planAuthoritative;
        out.push(this.add({
          sourceTool: 'deterministic-goal-planner',
          sourceId: `candidate:${addressText(candidate.address) || String(candidate.address)}`,
          kind: 'candidate-verification', status: terminal ? 'verified' : 'supported',
          functionAddress: candidate.address, functionName: candidate.name,
          title: `${terminal ? 'Verified' : 'Candidate-locally verified'} candidate ${candidate.name || addressText(candidate.address)}`,
          summary: terminal
            ? `Deterministic verifier confirmed the candidate; score ${candidate.score}.`
            : `Deterministic verifier confirmed the candidate locally, but plan coverage is incomplete (${globalAuthority.reasons.join(', ')}); not promoted to terminal authority.`,
          sourceData: { score: candidate.score, sources: candidate.sources, verification: candidate.verification, globalCandidateAuthority: { authoritative: terminal, reasons: globalAuthority.reasons } }, confidence: terminal ? 1 : 0.9,
        }, terminal ? DETERMINISTIC_VERIFICATION : null));
      }
    }
    return uniqueById(out.filter(Boolean));
  }

  /**
   * Canonical records bound to one planner result.
   *
   * `plan.evidence` names raw planner/source identities while canonical record
   * IDs are generated, so the two domains may only be joined through the
   * provenance a record actually carries: its own `id`, the `sourceId` it was
   * ingested under, or the exact canonical set the turn bound when it ingested
   * this plan. Matching every `sourceTool === 'deterministic-goal-planner'`
   * record instead would re-bind an earlier turn's planner evidence to a later
   * answer, and accepting `supported` records would present unverified ranking
   * as confirmed evidence (#8864).
   */
  planEvidence(plan, { verifiedOnly = true } = {}) {
    const canonicalIds = new Set();
    const rawIds = new Set();
    const collect = (target, values) => {
      for (const value of Array.isArray(values) ? values : []) {
        const id = canonicalIdentityRef(value);
        if (id) target.add(id);
      }
    };
    collect(canonicalIds, plan?.evidenceRecordIds);
    collect(rawIds, plan?.evidence);
    if (!canonicalIds.size && !rawIds.size) return [];
    const out = [];
    const seen = new Set();
    for (const record of this.records.values()) {
      const bound = canonicalIds.has(record.id)
        || rawIds.has(record.id)
        || (record.sourceTool === 'deterministic-goal-planner'
          && typeof record.sourceId === 'string' && rawIds.has(record.sourceId));
      if (!bound) continue;
      if (verifiedOnly && record.status !== 'verified') continue;
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      out.push(immutableSnapshot(record));
    }
    return out;
  }

  _indexStatus(id, previousStatus, nextStatus) {
    if (previousStatus === nextStatus) return;
    if (previousStatus && this.statusIds.has(previousStatus)) {
      const previous = this.statusIds.get(previousStatus);
      const at = previous.indexOf(id);
      if (at >= 0) previous.splice(at, 1);
    }
    if (!nextStatus) return;
    if (!this.statusIds.has(nextStatus)) this.statusIds.set(nextStatus, []);
    const target = this.statusIds.get(nextStatus);
    const order = this.recordOrder.get(id) ?? Number.MAX_SAFE_INTEGER;
    let low = 0, high = target.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const other = this.recordOrder.get(target[mid]) ?? Number.MAX_SAFE_INTEGER;
      if (other < order) low = mid + 1; else high = mid;
    }
    target.splice(low, 0, id);
  }

  recentByStatus(status, limit = 32) {
    const ids = this.statusIds.get(String(status)) || [];
    const count = Math.max(0, Math.trunc(Number(limit) || 0));
    const start = Math.max(0, ids.length - count);
    const out = [];
    for (let index = start; index < ids.length; index++) {
      const record = this.records.get(ids[index]);
      if (record) out.push(immutableSnapshot(record));
    }
    return out;
  }

  byStatus(status) {
    const ids = this.statusIds.get(String(status)) || [];
    const out = [];
    for (const id of ids) { const record = this.records.get(id); if (record) out.push(immutableSnapshot(record)); }
    return out;
  }

  sourceDataFor(id) {
    const record = typeof id === 'object' ? id : this.get(id);
    if (!record?.sourceRef?.evidenceSourceId) return null;
    const payload = this.sourcePayloads.get(record.sourceRef.evidenceSourceId);
    return payload == null ? null : immutableSnapshot(payload);
  }

  has(id) { return typeof id === 'string' && id.length > 0 ? this.records.has(id) : false; }
  get(id) {
    if (typeof id !== 'string' || id.length === 0) return null;
    const record = this.records.get(id);
    return record ? immutableSnapshot(record) : null;
  }
  all() { return Array.from(this.records.values(), (record) => immutableSnapshot(record)); }
  pinned(ids) { return (ids || []).map((id) => this.get(id)).filter(Boolean); }
  hasAddress(value) {
    const address = addressText(value);
    if (!address) return false;
    for (const item of this.records.values()) {
      if (item.address === address || item.functionAddress === address) return true;
    }
    return false;
  }
  verifiedIds() { return this.byStatus('verified').map((item) => item.id); }
  canonicalSnapshot() { return evidenceStoreToCanonicalGraph(this); }
}

function summarizeRow(row) {
  const parts = [];
  for (const key of ['kind', 'operation', 'relation', 'name', 'text', 'reason']) if (row[key] != null) parts.push(`${key}=${String(row[key]).slice(0, 300)}`);
  const addr = firstAddress(row);
  if (addr) parts.push(`address=${addr}`);
  return parts.join('; ').slice(0, 2000) || 'Deterministic tool observation';
}
function uniqueById(values) {
  return Array.from(new Map(values.map((value) => [value.id, value])).values());
}
