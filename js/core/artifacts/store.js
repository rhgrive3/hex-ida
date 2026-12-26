import { assertDependencyRegistry } from './dependencies.js';
import {
  ARTIFACT_STORE_VERSION,
  ArtifactCorruptionError,
  ArtifactStorageError,
  assertCanonicalArtifactDescriptor,
  createArtifactRecordWithChecksumReuse,
  decodeArtifactPayload,
  encodeArtifactPayload,
} from './contracts.js';
import { ArtifactHotCache } from './hot-cache.js';
import { createArtifactBackend } from './backends.js';
import {
  artifactHotEntrySize,
  validateArtifactRecordShape,
  validateStoredArtifact,
  validateUpstreamRecordIdentity,
} from './storage/integrity.js';

const INCOMPATIBLE_CODES = new Set([
  'artifact-record-schema-mismatch',
  'artifact-contract-version-mismatch',
  'artifact-payload-encoding-unsupported',
  'artifact-producer-version-mismatch',
  'artifact-semantic-schema-mismatch',
  'artifact-id-mismatch',
  'artifact-record-identity-mismatch',
  'artifact-storage-envelope-schema-mismatch',
]);
const UPSTREAM_VALID = 'valid';
const UPSTREAM_INVALID = 'invalid';
const UPSTREAM_BUDGET_EXHAUSTED = 'budget-exhausted';
// A dependency read raced a mutation: the captured epoch no longer matches, so
// the observed bytes cannot be trusted either way. Callers must retry rather
// than fail-closed to a miss, mirroring the parent's own epoch retry.
const UPSTREAM_MUTATED = 'mutated';
const DEFAULT_MAX_IDENTITY_PROOFS = 4096;
const DEFAULT_MAX_EPOCHS = 4096;
const MAX_QUARANTINES = 1024;

function positiveBound(value, fallback, errorCode) {
  if (value == null) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new TypeError(errorCode);
  return value;
}

function aborted(signal) {
  if (!signal?.aborted) return;
  throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function isAbort(error, signal) {
  return error?.name === 'AbortError' || !!signal?.aborted;
}

function requireArtifactId(value) {
  if (typeof value !== 'string' || !value) throw new TypeError('artifact-id-required');
  return value;
}

function snapshotCallableHooks(target, names, errorCode) {
  if (target == null) throw new TypeError(errorCode);
  const hooks = Object.create(null);
  try {
    for (const name of names) {
      const hook = target[name];
      if (typeof hook !== 'function') throw new TypeError(errorCode);
      hooks[name] = (...args) => Reflect.apply(hook, target, args);
    }
  } catch {
    throw new TypeError(errorCode);
  }
  return Object.freeze(hooks);
}

export class ArtifactStore {
  #backendHooks;
  #hotCacheHooks;
  // artifactId → proven record identity for rows this store published or
  // already re-validated. Upstream re-validation proves a stored row still
  // matches the identity that minted its artifactId; the cache keeps that
  // proof from degrading into trust (#5770).
  #identityProofs = new Map();
  #dependencyRegistries = new Map();
  #retiredDependencyRegistries = new Set();
  #readReceipts = new WeakMap();
  #quarantined = new Map();
  #maxIdentityProofs;
  #maxEpochs;
  #nextEpoch = 0;
  #prunedEpoch = 0;

  constructor({
    backend = createArtifactBackend(),
    hotCache = new ArtifactHotCache(),
    corruptionPolicy = 'delete',
    maxIdentityProofs = DEFAULT_MAX_IDENTITY_PROOFS,
    maxEpochs = DEFAULT_MAX_EPOCHS,
  } = {}) {
    const backendHooks = snapshotCallableHooks(backend, ['getRaw', 'putAtomic', 'delete', 'capabilities', 'close'], 'artifact-backend-invalid');
    const deleteIfMatches = typeof backend?.deleteIfMatches === 'function' ? backend.deleteIfMatches.bind(backend) : null;
    const fullBackendHooks = Object.freeze({ ...backendHooks, deleteIfMatches });
    const hotCacheHooks = snapshotCallableHooks(hotCache, ['get', 'put', 'delete', 'clear', 'stats'], 'artifact-hot-cache-invalid');
    if (!['delete', 'retain'].includes(corruptionPolicy)) throw new TypeError('artifact-corruption-policy-invalid');
    this.#maxIdentityProofs = positiveBound(maxIdentityProofs, DEFAULT_MAX_IDENTITY_PROOFS, 'artifact-identity-proofs-bound-invalid');
    this.#maxEpochs = positiveBound(maxEpochs, DEFAULT_MAX_EPOCHS, 'artifact-epochs-bound-invalid');
    this.backend = backend;
    this.hotCache = hotCache;
    this.#backendHooks = fullBackendHooks;
    this.#hotCacheHooks = hotCacheHooks;
    this.corruptionPolicy = corruptionPolicy;
    this.mutations = new Map();
    this.epochs = new Map();
    this.metrics = {
      requests:0,
      reads:0,
      hotHits:0,
      persistentHits:0,
      memoryHits:0,
      misses:0,
      readBytes:0,
      corruptions:0,
      incompatibilities:0,
      validationFailures:0,
      serializationFailures:0,
      storageFailures:0,
      publishes:0,
      writes:0,
      duplicatePuts:0,
      publishBytes:0,
      writeBytes:0,
      cancelledPublishes:0,
      staleDependencyMisses:0,
      deletes:0,
      deleteMisses:0,
      mutationRetries:0,
      quarantines:0,
      scopedDependencyMisses:0,
      staleScopedPublishes:0,
    };
  }

  /** Host-only binding. Imported tokens are never accepted without their live owner. */
  registerDependencyRegistry(registry) {
    assertDependencyRegistry(registry);
    const id = registry.registryId;
    const previous = this.#dependencyRegistries.get(id);
    if (previous && previous !== registry) throw new TypeError('artifact-dependency-registry-conflict');
    if (this.#retiredDependencyRegistries.has(id)) throw new TypeError('artifact-dependency-registry-retired');
    if (!previous && this.#dependencyRegistries.size + this.#retiredDependencyRegistries.size >= 4096) throw new TypeError('artifact-dependency-registry-budget');
    this.#dependencyRegistries.set(id, registry);
    return () => {
      if (this.#dependencyRegistries.get(id) !== registry) return;
      this.#dependencyRegistries.delete(id);
      this.#retiredDependencyRegistries.add(id);
    };
  }

  #scopedDependenciesCurrent(record) {
    if (!record.dependencyScope) return true;
    const registry = this.#dependencyRegistries.get(record.dependencyScope.registryId);
    return registry?.validate(record.dependencyScope) === true;
  }

  #verificationContext(options) {
    return { activePath:new Set(), validated:new Set(), validatedEpochs:new Map(), scopedRecords:new Map(), forceUpstreams:false,
      maxNodes:Number.isSafeInteger(options.maxNodes) && options.maxNodes >= 0 ? options.maxNodes : 10000, nodesVisited:0 };
  }

  #scopedVerificationStable(context) {
    for (const record of context.scopedRecords.values()) if (!this.#scopedDependenciesCurrent(record)) return false;
    return true;
  }

  #scopedDependencyMiss(artifactId, source) {
    this.metrics.scopedDependencyMisses++; this.metrics.misses++;
    this.#hotCacheHooks.delete(artifactId);
    // Loss of a live registry is not corruption. Retain the persistent row for
    // an already-bound owner; never delete because a caller lacks scope authority.
    return { status:'miss', source, artifactId, reason:'scoped-dependency-stale-or-unbound' };
  }

  capabilities() {
    return Object.freeze({ storeVersion:ARTIFACT_STORE_VERSION, ...this.#backendHooks.capabilities() });
  }

  #backendSource() {
    return this.capabilities().persistent ? 'persistent' : 'memory';
  }

  #recordIdentityProof(artifactId, record) {
    const id = requireArtifactId(artifactId);
    this.#identityProofs.delete(id);
    this.#identityProofs.set(id, record);
    while (this.#identityProofs.size > this.#maxIdentityProofs) {
      const oldest = this.#identityProofs.keys().next().value;
      if (oldest === undefined) break;
      this.#identityProofs.delete(oldest);
    }
  }

  #getIdentityProof(artifactId) {
    const id = requireArtifactId(artifactId);
    if (!this.#identityProofs.has(id)) return null;
    const record = this.#identityProofs.get(id);
    this.#identityProofs.delete(id);
    this.#identityProofs.set(id, record);
    return record;
  }

  #pruneEpochs() {
    if (this.epochs.size <= this.#maxEpochs) return;
    for (const [key, value] of this.epochs) {
      if (this.epochs.size <= this.#maxEpochs) break;
      if (this.mutations.has(key)) continue;
      this.epochs.delete(key);
      if (value > this.#prunedEpoch) this.#prunedEpoch = value;
    }
  }

  #epoch(artifactId) {
    const id = requireArtifactId(artifactId);
    return this.epochs.get(id) ?? this.#prunedEpoch;
  }

  #bumpEpoch(artifactId) {
    const id = requireArtifactId(artifactId);
    const next = ++this.#nextEpoch;
    this.epochs.delete(id);
    this.epochs.set(id, next);
    this.#pruneEpochs();
    return next;
  }

  async #waitForMutation(artifactId) {
    const active = this.mutations.get(requireArtifactId(artifactId));
    if (!active) return;
    try { await active; } catch { /* reads observe the resulting old/new state */ }
  }

  async #withMutation(artifactId, operation) {
    const id = requireArtifactId(artifactId);
    const previous = this.mutations.get(id);
    const priorSettled = previous ? previous.catch(() => {}) : Promise.resolve();
    const current = priorSettled.then(async () => {
      const epochBefore = this.#epoch(id);
      this.#bumpEpoch(id);
      try { return await operation(epochBefore); }
      finally { this.#bumpEpoch(id); }
    });
    this.mutations.set(id, current);
    try { return await current; }
    finally { if (this.mutations.get(id) === current) this.mutations.delete(id); }
  }

  async get(descriptorOrId, options = {}) {
    const descriptor = typeof descriptorOrId === 'string' ? null : descriptorOrId;
    // A caller-supplied descriptor object is read authority. Any object that
    // carries its own artifactId must be a canonical mint product (the same
    // boundary publish() enforces) before it is compared against stored
    // records: a forged lookalike with a valid artifactId must not drive
    // validateDescriptorRecord() into artifact-record-identity-mismatch and
    // the delete-on-mismatch path, which would destroy a healthy artifact
    // because of caller input alone. Objects without an artifactId are not
    // descriptor attempts and keep the requireArtifactId() boundary below.
    if (descriptor !== null && typeof descriptor === 'object' && Object.hasOwn(descriptor, 'artifactId')) {
      assertCanonicalArtifactDescriptor(descriptor);
    }
    const artifactId = requireArtifactId(descriptor?.artifactId ?? descriptorOrId);
    aborted(options.signal);
    this.metrics.requests++;
    if (this.#quarantined.has(artifactId)) return { status:'quarantined', artifactId, reason:this.#quarantined.get(artifactId).reason };

    const MAX_MUTATION_RETRIES = 64;
    for (let attempt = 0; ; attempt++) {
      if (attempt >= MAX_MUTATION_RETRIES) throw new ArtifactStorageError('artifact-mutation-retries-exhausted');
      await this.#waitForMutation(artifactId);
      aborted(options.signal);
      if (this.#quarantined.has(artifactId)) return { status:'quarantined', artifactId, reason:this.#quarantined.get(artifactId).reason };
      const epoch = this.#epoch(artifactId);
      const cached = this.#hotCacheHooks.get(artifactId);
      if (cached) {
        try {
          const validated = validateStoredArtifact({ record:cached.record, payload:cached.payloadBytes }, {
            artifactId,
            descriptor,
            allowIncomplete:options.allowIncomplete,
          });
          const verification = this.#verificationContext(options);
          const upstreamStatus = await this.#upstreamsValid(validated.record, options, verification);
          if (!this.#scopedVerificationStable(verification)) return this.#scopedDependencyMiss(artifactId, 'hot');
          if (upstreamStatus === UPSTREAM_MUTATED || epoch !== this.#epoch(artifactId)) { this.metrics.mutationRetries++; continue; }
          if (upstreamStatus !== UPSTREAM_VALID) {
            if (upstreamStatus === UPSTREAM_BUDGET_EXHAUSTED) return this.#verificationBudgetMiss(artifactId, 'hot');
            return this.#staleDependency(artifactId, 'hot', validated.record, validated.payloadBytes);
          }
          if (epoch !== this.#epoch(artifactId)) { this.metrics.mutationRetries++; continue; }
          this.metrics.hotHits++;
          return this.#observedHit('hot', artifactId, validated, epoch, options);
        } catch (error) {
          this.#hotCacheHooks.delete(artifactId);
          if (error instanceof ArtifactCorruptionError) {
            if (epoch !== this.#epoch(artifactId)) { this.metrics.mutationRetries++; continue; }
            return this.#invalidResult(artifactId, error, 'hot', cached.record, cached.payloadBytes);
          }
          throw error;
        }
      }

      const source = this.#backendSource();
      let raw;
      try { this.metrics.reads++; raw = await this.#backendHooks.getRaw(artifactId); }
      catch (error) { this.metrics.storageFailures++; throw error; }
      aborted(options.signal);
      if (epoch !== this.#epoch(artifactId)) { this.metrics.mutationRetries++; continue; }
      if (!raw) {
        this.metrics.misses++;
        return { status:'miss', source, artifactId, reason:'not-found' };
      }

      try {
        const validated = validateStoredArtifact(raw, {
          artifactId,
          descriptor,
          allowIncomplete:options.allowIncomplete,
        });
        this.metrics.readBytes += validated.payloadBytes.byteLength;
        const verification = this.#verificationContext(options);
        const upstreamStatus = await this.#upstreamsValid(validated.record, options, verification);
        if (!this.#scopedVerificationStable(verification)) return this.#scopedDependencyMiss(artifactId, source);
        if (upstreamStatus === UPSTREAM_MUTATED || epoch !== this.#epoch(artifactId)) { this.metrics.mutationRetries++; continue; }
        if (upstreamStatus !== UPSTREAM_VALID) {
          if (upstreamStatus === UPSTREAM_BUDGET_EXHAUSTED) return this.#verificationBudgetMiss(artifactId, source);
          return this.#staleDependency(artifactId, source, validated.record, validated.payloadBytes);
        }
        if (epoch !== this.#epoch(artifactId)) { this.metrics.mutationRetries++; continue; }
        this.#hotCacheHooks.put(
          artifactId,
          { record:validated.record, payloadBytes:validated.payloadBytes },
          artifactHotEntrySize(validated.record, validated.payloadBytes),
        );
        this.#recordIdentityProof(artifactId, validated.record);
        if (source === 'persistent') this.metrics.persistentHits++;
        else this.metrics.memoryHits++;
        return this.#observedHit(source, artifactId, validated, epoch, options);
      } catch (error) {
        if (error instanceof ArtifactCorruptionError) {
          if (epoch !== this.#epoch(artifactId)) { this.metrics.mutationRetries++; continue; }
          return this.#invalidResult(artifactId, error, source, raw.record, raw.payload);
        }
        throw error;
      }
    }
  }

  #observedHit(source, artifactId, validated, epoch, options) {
    const hit = { status:'hit', source, artifactId, record:validated.record, payload:validated.payload };
    // A serialized lookalike, a hit from another store, or an edited public
    // record has no destructive authority. Preserve the observed bytes inside
    // this store; backend CAS compares them before persistent removal.
    if (options.observeForQuarantine === true) this.#readReceipts.set(hit, { artifactId, epoch, record:validated.record,
      payloadBytes:validated.payloadBytes.slice() });
    return hit;
  }

  /** Host-only fail-closed withdrawal after a local replay contradiction.
   * A UNKNOWN/unsupported checker is not a rejection. This API is deliberately
   * absent from tool schemas: only the service's actual get receipt reaches it.
   * Persistent rows are removed by compare-and-delete, never by a supplied id.
   */
  async quarantineObserved(hit, { reason, signal = null } = {}) {
    const observed = this.#readReceipts.get(hit);
    if (!observed || !['source-byte-rejection', 'integrity-rejection', 'semantic-contradiction'].includes(reason)) {
      throw new TypeError('artifact-quarantine-observation-required');
    }
    aborted(signal);
    const { artifactId, epoch, record, payloadBytes } = observed;
    if (this.#quarantined.has(artifactId)) return { status:'quarantined', artifactId, ...this.#quarantined.get(artifactId) };
    if (this.#quarantined.size >= MAX_QUARANTINES) throw new ArtifactStorageError('artifact-quarantine-cap');
    return this.#withMutation(artifactId, async (epochBefore) => {
      aborted(signal);
      // Compare the pre-entry epoch against the observed read epoch so a newer
      // publish/delete (even after epoch-map pruning) cannot be withdrawn by
      // an older read, while unrelated mutations never cause false staleness.
      if (epochBefore !== epoch) return { status:'stale', artifactId, reason:'quarantine-observation-superseded' };
      this.#quarantined.set(artifactId, Object.freeze({ reason, persistentWithdrawal:false }));
      this.#hotCacheHooks.delete(artifactId); this.#identityProofs.delete(artifactId);
      this.metrics.quarantines++;
      let removed = false;
      if (this.#backendHooks.deleteIfMatches) {
        // An abort after this point must never restore rejected canonical data.
        removed = await this.#backendHooks.deleteIfMatches(artifactId, record, payloadBytes);
      }
      const verdict = Object.freeze({ reason, persistentWithdrawal:removed === true });
      this.#quarantined.set(artifactId, verdict);
      return { status:'quarantined', artifactId, ...verdict };
    });
  }

  #validatedEpochsStable(context) {
    for (const [artifactId, epoch] of context.validatedEpochs) {
      if (epoch !== this.#epoch(artifactId)) return false;
    }
    return true;
  }

  async #upstreamsValid(record, options, context = null) {
    const ctx = context || this.#verificationContext(options);
    if (record.dependencyScope) {
      ctx.scopedRecords.set(record.artifactId, record);
      ctx.forceUpstreams = true;
      if (!this.#scopedDependenciesCurrent(record)) return UPSTREAM_INVALID;
    }
    if (options.verifyUpstreams === false && !ctx.forceUpstreams) return UPSTREAM_VALID;
    const currentId = requireArtifactId(record.artifactId);
    if (ctx.activePath.has(currentId)) return UPSTREAM_INVALID;
    ctx.activePath.add(currentId);
    try {
      for (const upstreamId of record.upstreamArtifactIds || []) {
        aborted(options.signal);
        if (ctx.activePath.has(upstreamId) || this.#quarantined.has(upstreamId)) return UPSTREAM_INVALID;
        if (ctx.validated.has(upstreamId)) continue;
        if (++ctx.nodesVisited > ctx.maxNodes) return UPSTREAM_BUDGET_EXHAUSTED;

        // Upstream dependency reads must observe the same mutation discipline
        // as the artifact's own reads: wait for an in-flight mutation, capture
        // the upstream epoch, and re-verify it after the read completes. A
        // backend read can capture pre-mutation bytes while a concurrent
        // delete/publish lands, and without this epoch check the stale bytes
        // would validate a dependency the store no longer contains.
        await this.#waitForMutation(upstreamId);
        aborted(options.signal);
        if (this.#quarantined.has(upstreamId)) return UPSTREAM_INVALID;
        const upstreamEpochBefore = this.#epoch(upstreamId);
        let raw;
        try { this.metrics.reads++; raw = await this.#backendHooks.getRaw(upstreamId); }
        catch (error) { this.metrics.storageFailures++; throw error; }
        if (upstreamEpochBefore !== this.#epoch(upstreamId)) {
          this.metrics.mutationRetries++;
          return UPSTREAM_MUTATED;
        }
        if (!raw) return UPSTREAM_INVALID;
        try {
          const hasEnvelope = Object.hasOwn(raw, 'storageEnvelopeSchemaVersion') && Object.hasOwn(raw, 'recordChecksum');
          if (!hasEnvelope && !this.#identityProofs.has(upstreamId)) {
            // A legacy row this store never proved must not pass silently:
            // its body could have been swapped under the unchanged payload
            // checksum (#5770).
            return UPSTREAM_INVALID;
          }
          const validated = validateStoredArtifact(raw, {
            artifactId:upstreamId,
            allowIncomplete:options.allowIncomplete === true,
          });
          // The artifactId string alone does not prove identity: a row whose
          // record body was produced by a different descriptor (corruption,
          // legacy import, row swap) keeps a self-consistent payload checksum
          // while every identity field lies about what produced it (#5770).
          // A row carrying a storage envelope self-proves its record bytes
          // and establishes the proof; otherwise the proof recorded by this
          // store is authoritative.
          validateUpstreamRecordIdentity(validated.record, {
            expectedArtifactId:upstreamId,
            provenIdentity:this.#getIdentityProof(upstreamId),
          });
          this.#recordIdentityProof(upstreamId, validated.record);
          this.metrics.readBytes += validated.payloadBytes.byteLength;
          const upstreamStatus = await this.#upstreamsValid(validated.record, options, ctx);
          if (upstreamStatus !== UPSTREAM_VALID) return upstreamStatus;
          if (upstreamEpochBefore !== this.#epoch(upstreamId)) {
            this.metrics.mutationRetries++;
            return UPSTREAM_MUTATED;
          }
          ctx.validated.add(upstreamId);
          ctx.validatedEpochs.set(upstreamId, upstreamEpochBefore);
        } catch (error) {
          if (error instanceof ArtifactCorruptionError) {
            this.metrics.validationFailures++;
            return UPSTREAM_INVALID;
          }
          throw error;
        }
      }
      if (!this.#scopedVerificationStable(ctx)) return UPSTREAM_INVALID;
      if (!this.#validatedEpochsStable(ctx)) {
        this.metrics.mutationRetries++;
        return UPSTREAM_MUTATED;
      }
      return UPSTREAM_VALID;
    } finally {
      ctx.activePath.delete(currentId);
    }
  }

  async #deleteObservedArtifact(artifactId, record, payloadBytes) {
    if (this.corruptionPolicy !== 'delete') return false;
    return this.#withMutation(artifactId, async () => {
      this.#hotCacheHooks.delete(artifactId);
      this.#identityProofs.delete(requireArtifactId(artifactId));
      try {
        const hasValidPayloadBytes = payloadBytes instanceof Uint8Array || payloadBytes instanceof ArrayBuffer || ArrayBuffer.isView(payloadBytes);
        if (record && hasValidPayloadBytes && this.#backendHooks.deleteIfMatches) {
          return await this.#backendHooks.deleteIfMatches(artifactId, record, payloadBytes);
        }
        if (this.#backendHooks.delete) {
          return await this.#backendHooks.delete(artifactId);
        }
        return false;
      } catch (error) {
        this.metrics.storageFailures++;
        throw error;
      }
    });
  }

  #verificationBudgetMiss(artifactId, source) {
    this.metrics.misses++;
    return { status:'miss', source, artifactId, reason:'verification-budget-exhausted' };
  }

  async #staleDependency(artifactId, source, record, payloadBytes) {
    this.metrics.staleDependencyMisses++;
    this.metrics.misses++;
    this.#hotCacheHooks.delete(artifactId);
    await this.#deleteObservedArtifact(artifactId, record, payloadBytes);
    return { status:'miss', source, artifactId, reason:'missing-upstream' };
  }

  async #invalidResult(artifactId, error, source, record, payloadBytes) {
    this.metrics.validationFailures++;
    const incompatible = INCOMPATIBLE_CODES.has(error.code);
    if (incompatible) this.metrics.incompatibilities++;
    else this.metrics.corruptions++;
    this.#hotCacheHooks.delete(artifactId);
    await this.#deleteObservedArtifact(artifactId, record, payloadBytes);
    return {
      status:incompatible ? 'incompatible' : 'corrupt',
      source,
      artifactId,
      reason:error.code,
      error,
    };
  }

  async #withdrawPublication(artifactId, record, payloadBytes) {
    this.#identityProofs.delete(artifactId);
    try {
      if (this.#backendHooks.deleteIfMatches) await this.#backendHooks.deleteIfMatches(artifactId, record, payloadBytes);
      else await this.#backendHooks.delete(artifactId);
    } catch {
      // #10194 ERR-R2-005 (tests/wave1-track-8.test.mjs): a failed
      // compensating delete must not turn a cancelled or rejected write
      // into a cache hit. Preserve the primary error for the caller.
      this.metrics.storageFailures++;
      this.metrics.quarantines++;
      this.#quarantined.set(artifactId, Object.freeze({
        reason:'publication-rollback-failed', persistentWithdrawal:false,
      }));
    }
  }

  async publish(descriptor, payload, options = {}) {
    if (!descriptor?.artifactId) throw new TypeError('artifact-descriptor-required');
    assertCanonicalArtifactDescriptor(descriptor);
    const artifactId = requireArtifactId(descriptor.artifactId);
    if (this.#quarantined.has(artifactId)) throw new ArtifactStorageError('artifact-quarantined');
    aborted(options.signal);

    let payloadBytes;
    let stagedPayload = null;
    let record;
    let knownPayloadChecksum = null;
    try {
      payloadBytes = encodeArtifactPayload(payload);
      // #8738: the staged decode is ONLY consumed by `options.validate`. Decoding
      // it unconditionally re-materialized the full payload object graph (a second
      // per-byte boxed copy for typed-array results) on every publish, outside any
      // budget. It was also behaviorally redundant: `decodeArtifactPayload` cannot
      // fail on bytes this module just produced from canonical JSON.
      if (typeof options.validate === 'function') stagedPayload = decodeArtifactPayload(payloadBytes);
      // The reuse token keeps a private copy of the exact bytes the record
      // checksum was computed from. The post-write validation below compares
      // the stored bytes with it and reuses the checksum instead of digesting
      // the payload a second time (the digest dominated file-open publishing).
      // Nothing else holds that copy, and only contracts.js can issue such a
      // token, so a backend that changes or corrupts the bytes still fails
      // validation exactly as before.
      ({ record, checksumReuse:knownPayloadChecksum } = createArtifactRecordWithChecksumReuse(descriptor, payloadBytes, {
        completeness:options.completeness ?? 'complete',
        creation:options.creation,
      }));
    } catch (error) {
      this.metrics.serializationFailures++;
      throw error;
    }

    if (typeof options.validate === 'function') {
      // Positive-acknowledgement contract: production callers pass boolean
      // predicates, so anything but an explicit `true` is a validation
      // failure. Relying on the validator to throw would let a `false`
      // return publish a payload that violates its own postconditions
      // (route/instrumentation/ABI) as a canonical CAS artifact (#5298).
      let verdict = null;
      try { verdict = await options.validate(stagedPayload, record, { signal: options.signal }); }
      catch (error) { this.metrics.validationFailures++; throw error; }
      if (verdict !== true) {
        this.metrics.validationFailures++;
        throw new ArtifactStorageError('artifact-validation-not-passed', 'artifact-validation-not-passed', { verdict: String(verdict) });
      }
    }
    aborted(options.signal);
    const publicationVerification = record.dependencyScope ? this.#verificationContext(options) : null;
    if (publicationVerification) {
      const status = await this.#upstreamsValid(record, options, publicationVerification);
      if (status !== UPSTREAM_VALID || !this.#scopedVerificationStable(publicationVerification)
        || !this.#validatedEpochsStable(publicationVerification)) {
        this.metrics.staleScopedPublishes++;
        throw new ArtifactStorageError('artifact-scoped-dependencies-not-current');
      }
    }
    if (options.isCurrent != null && typeof options.isCurrent !== 'function') throw new TypeError('artifact-publication-current-hook');
    const publicationStillCurrent = () => !this.#quarantined.has(artifactId) && (options.isCurrent == null || options.isCurrent() === true)
      && (!publicationVerification || (this.#scopedVerificationStable(publicationVerification)
      && this.#validatedEpochsStable(publicationVerification)));
    if (!publicationStillCurrent()) throw new ArtifactStorageError('artifact-publication-snapshot-changed');

    return this.#withMutation(artifactId, async () => {
      aborted(options.signal);
      // ERR-R2-005: do not start a write with no room to quarantine it
      // if rollback fails (tests/wave1-track-8.test.mjs).
      if (this.#quarantined.size >= MAX_QUARANTINES) throw new ArtifactStorageError('artifact-quarantine-cap');
      if (!publicationStillCurrent()) { this.metrics.staleScopedPublishes++; throw new ArtifactStorageError('artifact-scoped-dependencies-not-current'); }
      let writeResult;
      try {
        writeResult = await this.#backendHooks.putAtomic(record, payloadBytes, { signal:options.signal });
      } catch (error) {
        this.#hotCacheHooks.delete(artifactId);
        if (isAbort(error, options.signal)) this.metrics.cancelledPublishes++;
        else this.metrics.storageFailures++;
        throw error;
      }

      if (options.signal?.aborted) {
        this.metrics.cancelledPublishes++;
        this.#hotCacheHooks.delete(artifactId);
        if (!writeResult?.duplicate) await this.#withdrawPublication(artifactId, record, payloadBytes);
        throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      let canonicalRecord;
      let canonicalPayloadBytes;
      let returnedPayload;
      try {
        const rawRecord = writeResult?.record ?? record;
        const rawPayload = writeResult?.payload ?? payloadBytes;
        validateArtifactRecordShape(rawRecord);
        const storedView = { record:rawRecord, payload:rawPayload };
        if (Object.hasOwn(writeResult || {}, 'storageEnvelopeSchemaVersion')) storedView.storageEnvelopeSchemaVersion = writeResult.storageEnvelopeSchemaVersion;
        if (Object.hasOwn(writeResult || {}, 'recordChecksum')) storedView.recordChecksum = writeResult.recordChecksum;
        const validated = validateStoredArtifact(
          storedView,
          { artifactId, descriptor, allowIncomplete:(options.completeness ?? 'complete') !== 'complete', knownPayloadChecksum },
        );
        if (!publicationStillCurrent()) { this.metrics.staleScopedPublishes++; throw new ArtifactStorageError('artifact-scoped-dependencies-changed-during-publish'); }
        canonicalRecord = validated.record;
        canonicalPayloadBytes = validated.payloadBytes;
        returnedPayload = validated.payload;
      } catch (error) {
        this.#hotCacheHooks.delete(artifactId);
        if (!writeResult?.duplicate) await this.#withdrawPublication(artifactId, record, payloadBytes);
        throw error;
      }

      this.#hotCacheHooks.put(
        artifactId,
        { record:canonicalRecord, payloadBytes:canonicalPayloadBytes },
        artifactHotEntrySize(canonicalRecord, canonicalPayloadBytes),
      );
      this.#recordIdentityProof(artifactId, canonicalRecord);
      this.metrics.publishes++;
      this.metrics.publishBytes += canonicalPayloadBytes.byteLength;
      if (writeResult?.duplicate) this.metrics.duplicatePuts++;
      else {
        this.metrics.writes++;
        this.metrics.writeBytes += canonicalPayloadBytes.byteLength;
      }
      return {
        status:'published',
        artifactId,
        record:canonicalRecord,
        payload:returnedPayload,
        duplicate:!!writeResult?.duplicate,
      };
    });
  }

  async delete(artifactId) {
    const id = requireArtifactId(artifactId);
    return this.#withMutation(id, async () => {
      this.#hotCacheHooks.delete(id);
      this.#identityProofs.delete(id);
      let deleted;
      try { deleted = await this.#backendHooks.delete(id); }
      catch (error) { this.metrics.storageFailures++; throw error; }
      if (deleted) this.metrics.deletes++;
      else this.metrics.deleteMisses++;
      return deleted;
    });
  }

  evictHot(artifactId = null) {
    if (artifactId == null) {
      this.#hotCacheHooks.clear();
      this.#identityProofs.clear();
      this.epochs.clear();
      this.#prunedEpoch = ++this.#nextEpoch;
      return;
    }
    const id = requireArtifactId(artifactId);
    this.#bumpEpoch(id);
    this.#hotCacheHooks.delete(id, true);
    this.#identityProofs.delete(id);
    this.#bumpEpoch(id);
  }

  async close() {
    const pending = [...this.mutations.values()];
    if (pending.length) await Promise.allSettled(pending);
    this.#hotCacheHooks.clear();
    this.#identityProofs.clear();
    this.epochs.clear();
    this.#prunedEpoch = ++this.#nextEpoch;
    this.#quarantined.clear();
    this.#dependencyRegistries.clear();
    this.#retiredDependencyRegistries.clear();
    await this.#backendHooks.close();
  }

  stats() {
    return Object.freeze({
      storeVersion:ARTIFACT_STORE_VERSION,
      capabilities:this.capabilities(),
      hotCache:this.#hotCacheHooks.stats(),
      backend:this.backend.stats?.() ?? {},
      ...this.metrics,
    });
  }
}

export function createArtifactStore(options = {}) {
  const backend = options.backend ?? createArtifactBackend(options);
  const hotCache = options.hotCache ?? new ArtifactHotCache(options.hotCacheOptions);
  return new ArtifactStore({
    backend,
    hotCache,
    corruptionPolicy:options.corruptionPolicy,
    maxIdentityProofs:options.maxIdentityProofs,
    maxEpochs:options.maxEpochs,
  });
}
