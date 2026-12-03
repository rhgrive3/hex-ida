import { DebugAdapterError } from '../debug/adapter.js';
import { RuntimeProviderSession, createRuntimeOperationController, createRuntimeProviderDescriptor } from './provider.js';
import { RuntimeEventNormalizer, createRuntimeEventBatch } from './events.js';
import { createInterventionRecord, InterventionLedger } from './evidence-bridge.js';
import { normalizeRuntimeModuleBinding } from './module-binding.js';

function moduleFields(event) {
  const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
  const module = payload.module && typeof payload.module === 'object' ? payload.module : payload;
  return module;
}

function requiredMethod(backend, method, capability) {
  if (typeof backend?.[method] !== 'function') throw new DebugAdapterError('unsupported', `instrumentation backend does not support ${capability || method}`);
  return backend[method].bind(backend);
}

function validateInterventionDraft(ledger, input) {
  // Executed occurrences must be distinguishable: the ledger allocates a
  // monotonic sequence when the draft omits one (#5327), so repeated
  // identical target/change operations derive distinct intervention ids.
  const record = createInterventionRecord({
    ...input,
    sequence: input.sequence == null ? ledger.nextSequence() : input.sequence,
  });
  for (const parent of record.parentInterventionIds) {
    if (!ledger.get(parent)) throw new DebugAdapterError('runtime-intervention-parent-missing', `intervention parent not found: ${parent}`);
  }
  return record;
}

function moduleKey(module, index) {
  return module?.bindingKey ?? module?.moduleKey ?? module?.id ?? module?.uuid ?? module?.name ?? `instrumentation-module:${index}`;
}

function normalizeProbeHandle(value) {
  if (value == null) return null;
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    throw new DebugAdapterError('runtime-invalid-probe-handle', 'probe handle must be a string, number, or bigint');
  }
  if (typeof value === 'string' && !value) throw new DebugAdapterError('runtime-invalid-probe-handle', 'probe handle must not be empty');
  return value;
}

function probeHandle(result) {
  return normalizeProbeHandle(result?.handle ?? result?.id ?? result?.probeId ?? null);
}

function eventProbeHandle(raw) {
  const source = raw && raw.type === 'event' && typeof raw.event === 'string'
    ? (raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : {})
    : raw;
  return normalizeProbeHandle(source?.probeHandle ?? source?.handle ?? source?.payload?.probeHandle ?? source?.payload?.handle ?? null);
}

function eventInterventionIds(raw) {
  const protocolEnvelope = raw && raw.type === 'event' && typeof raw.event === 'string';
  const source = protocolEnvelope
    ? (raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : {})
    : raw;
  return protocolEnvelope && raw.interventionIds != null
    ? raw.interventionIds
    : source?.interventionIds ?? null;
}

// #8847: the provider must own one immutable-enough envelope snapshot so a
// compromised/mutating backend cannot rewrite an event between filtering,
// correlation and publication, and so getter-backed fields are read exactly once
// (#4778). But the previous recursive clone had NO depth or size limit: a deep or
// oversized backend event ran `materializeRuntimeValue` into a native stack
// overflow / unbounded synchronous allocation *before* the normalizer's
// events.maxBytes budget was ever consulted, producing the wrong failure
// (runtime-invalid-event "Maximum call stack size exceeded") instead of a bounded
// drop. The clone shape is kept exactly as #4778 requires (DataView stays a
// DataView over an owned buffer, Map/Set stay, typed views are copied, functions
// are rejected), but it is now bounded by the same event byte budget + a hard
// depth ceiling and fails closed with the normalizer's own overflow code
// (runtime-event-resource-limit) so an over-budget event is cheaply dropped rather
// than blown up or partially materialized.
const MAX_ENVELOPE_DEPTH = 64;
const ENVELOPE_BASE_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

function envelopeByteBudget(eventOptions) {
  const configured = eventOptions && typeof eventOptions === 'object' ? eventOptions.maxBytes : undefined;
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 1024) return configured;
  return ENVELOPE_BASE_DEFAULT_MAX_BYTES;
}

function materializeRuntimeValue(value, state) {
  if (value == null || typeof value !== 'object') {
    if (typeof value === 'function') throw new DebugAdapterError('runtime-invalid-event', 'runtime event contains a function');
    if (typeof value === 'string') {
      state.bytes += value.length;
      if (state.bytes > state.maxBytes) {
        throw new DebugAdapterError('runtime-event-resource-limit', `runtime event exceeds pre-normalization byte budget (${state.maxBytes})`);
      }
    }
    return value;
  }
  state.depth += 1;
  if (state.depth > MAX_ENVELOPE_DEPTH) throw new DebugAdapterError('runtime-event-resource-limit', 'runtime event exceeds pre-normalization depth budget');
  try {
    if (state.seen.has(value)) return state.seen.get(value);
    const overBudget = () => {
      if (state.bytes > state.maxBytes) {
        throw new DebugAdapterError('runtime-event-resource-limit', `runtime event exceeds pre-normalization byte budget (${state.maxBytes})`);
      }
    };
    if (value instanceof Date) { state.bytes += 24; overBudget(); return new Date(value.getTime()); }
    if (value instanceof RegExp) { state.bytes += 24; overBudget(); return new RegExp(value.source, value.flags); }
    if (value instanceof ArrayBuffer) {
      state.bytes += value.byteLength + 16; overBudget();
      return value.slice(0);
    }
    if (value instanceof DataView) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      state.bytes += value.byteLength + 16; overBudget();
      const ownedBytes = Uint8Array.from(bytes);
      return new DataView(ownedBytes.buffer);
    }
    if (ArrayBuffer.isView(value)) {
      state.bytes += value.byteLength + 16; overBudget();
      return new value.constructor(value);
    }

    if (value instanceof Map) {
      state.bytes += value.size * 8 + 16; overBudget();
      const output = new Map();
      state.seen.set(value, output);
      for (const [key, item] of value) {
        output.set(materializeRuntimeValue(key, state), materializeRuntimeValue(item, state));
      }
      return output;
    }
    if (value instanceof Set) {
      state.bytes += value.size * 8 + 16; overBudget();
      const output = new Set();
      state.seen.set(value, output);
      for (const item of value) output.add(materializeRuntimeValue(item, state));
      return output;
    }

    if (Array.isArray(value)) {
      state.bytes += value.length * 2 + 16; overBudget();
      const output = new Array(value.length);
      state.seen.set(value, output);
      for (let index = 0; index < value.length; index += 1) output[index] = materializeRuntimeValue(value[index], state);
      return output;
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new DebugAdapterError('runtime-event-unsupported-value', 'runtime event payload contains an unsupported non-plain object value');
    }

    const output = {};
    state.seen.set(value, output);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') continue;
      state.bytes += key.length + 8; overBudget();
      const item = materializeRuntimeValue(value[key], state);
      Object.defineProperty(output, key, {
        value: item,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return output;
  } finally {
    state.depth -= 1;
  }
}

function materializeRuntimeEvent(raw, maxBytes) {
  const state = { seen: new WeakMap(), depth: 0, bytes: 0, maxBytes };
  try {
    return materializeRuntimeValue(raw, state);
  } catch (error) {
    if (error instanceof DebugAdapterError) throw error;
    throw new DebugAdapterError('runtime-invalid-event', `runtime event could not be materialized: ${String(error?.message || error)}`);
  }
}

export class InstrumentationProvider {
  constructor(backend, options = {}) {
    if (!backend || typeof backend !== 'object') throw new DebugAdapterError('instrumentation-backend-required', 'InstrumentationProvider requires a backend');
    this.backend = backend;
    this.options = options;
    this.activeSession = null;
    this._descriptor = createRuntimeProviderDescriptor({
      id: options.id ?? `instrumentation:${backend.id ?? backend.kind ?? 'backend'}`,
      version: options.version ?? backend.version ?? '1',
      kind: 'instrumentation',
      facets: ['instrumentation'],
      capabilities: {
        ...options.capabilities,
        probes: typeof backend.installProbe === 'function',
        intercept: typeof backend.intercept === 'function' || typeof backend.installProbe === 'function',
        replace: typeof backend.replace === 'function',
        memoryRead: typeof backend.readMemory === 'function',
        memoryWrite: typeof backend.writeMemory === 'function',
        objcRuntime: typeof backend.getObjCRuntimeInfo === 'function',
        swiftRuntime: typeof backend.getSwiftRuntimeInfo === 'function',
        mutationRequiresAuthorization: true,
      },
    });
  }

  descriptor() { return this._descriptor; }

  async #authorizeMutation(kind, details, callOptions = {}, operationIdentity = null) {
    const direct = kind === 'function-replacement' ? this.options.allowReplacement === true : kind === 'memory-write' ? this.options.allowMemoryWrite === true : false;
    if (direct) return true;
    if (typeof this.options.authorizeMutation !== 'function') return false;
    // #8692: bind the authorization decision to the canonical captured
    // session/epoch identity of the operation that requested it, instead of
    // letting policy callbacks infer freshness from mutable ambient state.
    return (await this.options.authorizeMutation({
      kind,
      providerId: this._descriptor.id,
      details,
      context: callOptions.authorizationContext ?? null,
      ...(operationIdentity ? { runtimeSessionId: operationIdentity.runtimeSessionId, sessionEpoch: operationIdentity.sessionEpoch } : {}),
    })) === true;
  }

  async openSession(request = {}, options = {}) {
    if (this.activeSession && !this.activeSession.closed) throw new DebugAdapterError('runtime-session-active', 'instrumentation provider already has an open session');
    let session;
    let unsubscribe = null;
    let connectedBySession = false;
    session = new RuntimeProviderSession({
      provider: this,
      request,
      close: async () => {
        try {
          if (connectedBySession && typeof this.backend.disconnect === 'function') await this.backend.disconnect();
        } finally {
          if (typeof unsubscribe === 'function') { try { unsubscribe(); } catch {} }
          unsubscribe = null;
          if (this.activeSession === session) this.activeSession = null;
        }
      },
    });
    const normalizer = new RuntimeEventNormalizer({
      runtimeSessionId: session.runtimeSessionId,
      providerId: session.providerId,
      providerVersion: session.providerVersion,
      sessionEpoch: session.epoch,
      processKey: session.target.processKey,
      observationMode: 'observed',
    }, this.options.events || {});
    const interventions = new InterventionLedger();
    const probes = new Map();

    const envelopeMaxBytes = envelopeByteBudget(this.options.events);
    // #8847: produce ONE owned envelope snapshot with the SAME ownership shape
    // #4778 requires (getters read once, DataView/Map/Set/typed views owned), but a
    // now-BOUNDED clone: a deep or oversized hostile backend event is rejected with
    // the normalizer's own runtime-event-resource-limit code and cheaply dropped,
    // instead of running the old unbounded recursion into a native stack overflow /
    // unbounded allocation outside events.maxBytes.
    // #8862: the event subscription goes live before the asynchronous bootstrap
    // snapshot is imported, so module lifecycle events accepted during that window
    // previously mutated the pre-snapshot table: an unload was a no-op that the
    // older snapshot then resurrected as an exact binding, and a load collided with
    // the unconditional snapshot import with module-binding-already-loaded. Stage
    // the table effects of accepted bootstrap events and replay them, in arrival
    // order, only after the snapshot has been fully imported, so the snapshot can
    // never overwrite newer lifecycle authority. Canonical queue admission is
    // unchanged; only the module-binding-table effect is linearized.
    let bootstrapModuleEffectsStaged = true;
    const stagedBootstrapModuleEffects = [];
    // #9008: the epoch handoff window (including a supported asynchronous
    // backend.setEpoch pending) previously admitted no next-generation events:
    // the local epoch/normalizer authority was only committed after the backend
    // transition succeeded, so explicitly epoch-N events emitted by the
    // transition itself were silently dropped while the transition returned
    // clean. Those events are buffered in a bounded handoff capture during the
    // window and replayed atomically on commit; a failed transition discards
    // the buffer, and an overflowing buffer fails the transition closed.
    let epochHandoffCapture = null;
    const applyModuleLifecycle = (effect) => {
      if (effect.kind === 'module-load') {
        if (!session.modules.get(effect.bindingKey)) {
          session.modules.load(normalizeRuntimeModuleBinding(effect.module, {
            bindingKey: effect.bindingKey,
            loadedSequence: effect.sequence,
          }));
        }
        return;
      }
      session.modules.unload(effect.bindingKey, effect.sequence);
    };
    let preNormalizationDropped = 0;
    const ingest = (raw, normalizerOptions = {}) => {
      // #8891: a closing/closed session must not admit new events or mint runtime
      // module/address authority from either the direct facet or a racing backend
      // callback. Revocation is enforced before the normalizer or session.modules.
      session.assertAdmissible();
      let ownedRaw;
      try {
        ownedRaw = materializeRuntimeEvent(raw, envelopeMaxBytes);
      } catch (error) {
        if (error?.code === 'runtime-event-resource-limit') {
          preNormalizationDropped += 1;
          return null;
        }
        throw error;
      }
      if (typeof this.options.eventFilter === 'function' && this.options.eventFilter(ownedRaw) === false) return null;
      const handle = eventProbeHandle(ownedRaw);
      const interventionId = handle == null ? null : probes.get(handle) ?? null;
      const existingInterventionIds = eventInterventionIds(ownedRaw);
      const enrichedRaw = interventionId && (existingInterventionIds == null || Array.isArray(existingInterventionIds))
        ? {
            ...ownedRaw,
            interventionIds: [...new Set([...(existingInterventionIds ?? []), interventionId])],
          }
        : ownedRaw;
      const envelopeEpoch = enrichedRaw != null && typeof enrichedRaw === 'object'
        ? (enrichedRaw.epoch ?? enrichedRaw.sessionEpoch)
        : null;
      if (epochHandoffCapture != null && envelopeEpoch === epochHandoffCapture.epoch) {
        if (epochHandoffCapture.events.length >= normalizer.maxEvents) epochHandoffCapture.overflowed = true;
        else epochHandoffCapture.events.push(enrichedRaw);
        return null;
      }
      const event = normalizer.push(enrichedRaw, normalizerOptions);
      if (!event) return null;
      const module = moduleFields(event);
      if (event.kind === 'module-load' && (module.runtimeBase ?? module.base) != null && (module.runtimeSize ?? module.size) != null) {
        const bindingKey = module.bindingKey ?? module.moduleKey ?? module.id ?? module.uuid ?? module.name;
        if (bindingKey) {
          const effect = { kind: 'module-load', bindingKey, module, sequence: event.sequence };
          if (bootstrapModuleEffectsStaged) stagedBootstrapModuleEffects.push(effect);
          else applyModuleLifecycle(effect);
        }
      } else if (event.kind === 'module-unload') {
        const bindingKey = module.bindingKey ?? module.moduleKey ?? module.id ?? module.uuid ?? module.name;
        if (bindingKey) {
          const effect = { kind: 'module-unload', bindingKey, sequence: event.sequence };
          if (bootstrapModuleEffectsStaged) stagedBootstrapModuleEffects.push(effect);
          else applyModuleLifecycle(effect);
        }
      }
      return event;
    };

    // Claim provider ownership before the first await. A second open must not
    // race through while this session is still connecting or enumerating.
    this.activeSession = session;
    try {
      if (options.connect !== false && typeof this.backend.connect === 'function') {
        connectedBySession = true;
        await this.backend.connect(options.connectOptions || request);
      }
      if (typeof this.backend.onEvent === 'function') {
        const maybe = this.backend.onEvent(ingest);
        if (maybe != null && typeof maybe !== 'function') throw new DebugAdapterError('event-subscription', 'instrumentation backend onEvent must return an unsubscribe function');
        unsubscribe = maybe || null;
      }
      if (typeof this.backend.getModules === 'function') {
        const modules = await this.backend.getModules();
        if (!Array.isArray(modules)) throw new DebugAdapterError('runtime-invalid-modules', 'instrumentation backend getModules must return an array');
        for (let i = 0; i < modules.length; i++) {
          const module = modules[i] || {};
          if ((module.runtimeBase ?? module.base) == null || (module.runtimeSize ?? module.size) == null) continue;
          const bindingKey = moduleKey(module, i);
          session.modules.load(normalizeRuntimeModuleBinding(module, { bindingKey }));
        }
      }
      // #8862: the snapshot is fully imported; replay the lifecycle effects of
      // events accepted during the bootstrap window in arrival order (newer
      // authority wins over the snapshot through the same load guard the
      // steady-state event path uses), then return module events to the
      // direct-apply path. No await runs between the import and this replay,
      // so the staged set is exactly the bootstrap window.
      bootstrapModuleEffectsStaged = false;
      for (const effect of stagedBootstrapModuleEffects.splice(0)) applyModuleLifecycle(effect);
    } catch (error) {
      session.setState('failed');
      try { await session.close(); } catch {}
      throw error;
    }

    const instrumentation = Object.freeze({
      capabilities: this._descriptor.capabilities,
      installProbe: async (spec, callOptions = {}) => {
        const install = requiredMethod(this.backend, 'installProbe', 'probe installation');
        const draft = validateInterventionDraft(interventions, {
          runtimeSessionId: session.runtimeSessionId,
          providerId: session.providerId,
          kind: 'probe-install',
          target: spec,
          requestedChange: { install: true },
          parentInterventionIds: callOptions.parentInterventionIds ?? [],
        });
        const operation = createRuntimeOperationController(session, callOptions?.signal);
        let result;
        try {
          // #8692: fail closed before the side-effecting backend call when the
          // request is already cancelled/closed/epoch-stale, so a probe can
          // never be installed-and-orphaned by a dead request.
          operation.throwIfStale('probe installation stopped before its backend invocation');
          result = await install(spec, { ...callOptions, signal: operation.signal });
          operation.throwIfStale('probe installation completed after its runtime epoch changed');
        } finally {
          operation.release();
        }
        const intervention = interventions.add({ ...draft, acknowledgedResult: result });
        const handle = probeHandle(result);
        if (handle != null) probes.set(handle, intervention.interventionId);
        return { result, intervention };
      },
      removeProbe: async (handle, callOptions = {}) => {
        const remove = requiredMethod(this.backend, 'removeProbe', 'probe removal');
        const normalizedHandle = normalizeProbeHandle(handle);
        if (normalizedHandle == null) throw new DebugAdapterError('runtime-invalid-probe-handle', 'probe handle is required');
        const parent = probes.get(normalizedHandle);
        const draft = validateInterventionDraft(interventions, {
          runtimeSessionId: session.runtimeSessionId,
          providerId: session.providerId,
          kind: 'probe-remove',
          target: { handle: normalizedHandle },
          requestedChange: { remove: true },
          parentInterventionIds: [...new Set([...(callOptions.parentInterventionIds ?? []), ...(parent ? [parent] : [])])],
        });
        const operation = createRuntimeOperationController(session, callOptions?.signal);
        let result;
        try {
          operation.throwIfStale('probe removal stopped before its backend invocation');
          result = await remove(handle, { ...callOptions, signal: operation.signal });
          operation.throwIfStale('probe removal completed after its runtime epoch changed');
        } finally {
          operation.release();
        }
        const intervention = interventions.add({ ...draft, acknowledgedResult: result });
        probes.delete(normalizedHandle);
        return { result, intervention };
      },
      intercept: async (spec, callOptions = {}) => {
        const install = typeof this.backend.intercept === 'function'
          ? this.backend.intercept.bind(this.backend)
          : requiredMethod(this.backend, 'installProbe', 'interception');
        const draft = validateInterventionDraft(interventions, {
          runtimeSessionId: session.runtimeSessionId,
          providerId: session.providerId,
          kind: 'interceptor-install',
          target: spec,
          requestedChange: { install: true },
          parentInterventionIds: callOptions.parentInterventionIds ?? [],
        });
        const operation = createRuntimeOperationController(session, callOptions?.signal);
        let result;
        try {
          operation.throwIfStale('interception stopped before its backend invocation');
          result = await install(spec, { ...callOptions, signal: operation.signal });
          operation.throwIfStale('interception completed after its runtime epoch changed');
        } finally {
          operation.release();
        }
        const intervention = interventions.add({ ...draft, acknowledgedResult: result });
        const handle = probeHandle(result);
        if (handle != null) probes.set(handle, intervention.interventionId);
        return { result, intervention };
      },
      replace: async (target, replacement, callOptions = {}) => {
        // #8692: establish the session-owned operation token and capture the
        // starting epoch before the awaited authorization precondition, so an
        // epoch transition/close/caller abort during authorization invalidates
        // the request instead of letting it silently rebase onto a new
        // generation. The completion-time check remains for abort-ignoring
        // backends, and authorization receives the canonical captured identity.
        const operation = createRuntimeOperationController(session, callOptions?.signal);
        let result;
        let draft;
        try {
          operation.throwIfStale('function replacement stopped before mutation authorization');
          const authorized = await this.#authorizeMutation('function-replacement', { target, replacement }, callOptions, {
            runtimeSessionId: session.runtimeSessionId,
            sessionEpoch: operation.startedEpoch,
          });
          operation.throwIfStale('function replacement authorization completed after cancellation or a runtime epoch change');
          if (!authorized) throw new DebugAdapterError('permission-denied', 'instrumentation replacement requires provider-authorized mutation capability');
          const replace = requiredMethod(this.backend, 'replace', 'function replacement');
          draft = validateInterventionDraft(interventions, {
            runtimeSessionId: session.runtimeSessionId,
            providerId: session.providerId,
            kind: 'function-replacement',
            target,
            requestedChange: replacement,
            parentInterventionIds: callOptions.parentInterventionIds ?? [],
          });
          operation.throwIfStale('function replacement stopped before its backend invocation');
          result = await replace(target, replacement, { ...callOptions, signal: operation.signal });
          operation.throwIfStale('function replacement completed after its runtime epoch changed');
        } finally {
          operation.release();
        }
        const intervention = interventions.add({ ...draft, acknowledgedResult: result });
        return { result, intervention };
      },
      // #5694: reads also participate in the session lifecycle so stale
      // target bytes cannot cross an epoch boundary. The optional third
      // argument is the canonical backend call-options object.
      readMemory: async (address, size, callOptions = {}) => {
        const read = requiredMethod(this.backend, 'readMemory', 'memory read');
        const operation = createRuntimeOperationController(session, callOptions?.signal);
        try {
          // #8692: reads follow the same helper contract; an already-stale
          // request never reaches the backend either.
          operation.throwIfStale('memory read stopped before its backend invocation');
          const result = await read(address, size, { ...callOptions, signal: operation.signal });
          operation.throwIfStale('memory read completed after its runtime epoch changed');
          return result;
        } finally {
          operation.release();
        }
      },
      writeMemory: async (address, bytes, callOptions = {}) => {
        // #8692: same authorization-window repair as replace(): the session
        // operation token and starting epoch exist before the first await,
        // authorization is bound to that captured identity, and every awaited
        // precondition is re-checked before the side-effecting backend call.
        const operation = createRuntimeOperationController(session, callOptions?.signal);
        let result;
        let draft;
        try {
          operation.throwIfStale('memory write stopped before mutation authorization');
          const authorized = await this.#authorizeMutation('memory-write', { address, byteLength: bytes?.byteLength ?? bytes?.length ?? null }, callOptions, {
            runtimeSessionId: session.runtimeSessionId,
            sessionEpoch: operation.startedEpoch,
          });
          operation.throwIfStale('memory write authorization completed after cancellation or a runtime epoch change');
          if (!authorized) throw new DebugAdapterError('permission-denied', 'instrumentation memory write requires provider-authorized mutation capability');
          const write = requiredMethod(this.backend, 'writeMemory', 'memory write');
          draft = validateInterventionDraft(interventions, {
            runtimeSessionId: session.runtimeSessionId,
            providerId: session.providerId,
            kind: 'memory-write',
            target: { address },
            requestedChange: { bytes },
            parentInterventionIds: callOptions.parentInterventionIds ?? [],
          });
          operation.throwIfStale('memory write stopped before its backend invocation');
          result = await write(address, bytes, { ...callOptions, signal: operation.signal });
          operation.throwIfStale('memory write completed after its runtime epoch changed');
        } finally {
          operation.release();
        }
        const intervention = interventions.add({ ...draft, acknowledgedResult: result });
        return { result, intervention };
      },
      getObjCRuntimeInfo: async (...args) => { session.assertAdmissible(); return requiredMethod(this.backend, 'getObjCRuntimeInfo', 'Objective-C runtime metadata')(...args); },
      getSwiftRuntimeInfo: async (...args) => { session.assertAdmissible(); return requiredMethod(this.backend, 'getSwiftRuntimeInfo', 'Swift runtime metadata')(...args); },
      events: Object.freeze({
        // Direct facet ingress occurs synchronously at the current provider
        // boundary, so it may attest the current epoch for legacy callers.
        // Backend callbacks do not get this authority after an epoch barrier.
        ingest: (raw) => ingest(raw, { legacySessionEpoch: session.epoch }),
        flush: () => {
          const batch = normalizer.flush();
          const extraDropped = preNormalizationDropped;
          preNormalizationDropped = 0;
          if (extraDropped <= 0) return batch;
          return createRuntimeEventBatch({
            runtimeSessionId: batch.runtimeSessionId,
            providerId: batch.providerId,
            sessionEpoch: batch.sessionEpoch,
            events: batch.events,
            completeness: batch.completeness === 'unsupported' ? 'unsupported' : 'truncated',
            dropped: batch.dropped + extraDropped,
          });
        },
      }),
      interventions,
      resolveAddress: (runtimeAddress, resolutionOptions = {}) => session.modules.resolve(runtimeAddress, resolutionOptions),
    });
    session.facets = Object.freeze({ instrumentation });
    session.setState('ready');
    this.activeSession = session;
    let epochTransitionPending = false;
    const commitEpoch = (reason, handoffCapture = null) => {
      const committed = session.newEpoch(reason);
      preNormalizationDropped = 0;
      normalizer.resetEpoch(committed);
      // #9008: the commit cleared the queue/epoch context; replay the buffered
      // transition events first so the next epoch's canonical queue starts
      // with the lifecycle the producer actually emitted.
      if (handoffCapture) {
        for (const rawEvent of handoffCapture.events) ingest(rawEvent);
      }
      return committed;
    };
    const endHandoffWindow = (prevEpoch) => {
      const capture = epochHandoffCapture;
      epochHandoffCapture = null;
      if (capture != null && capture.overflowed) {
        let rb = null;
        let syncFailed = false;
        if (typeof this.backend.setEpoch === 'function') {
          try {
            rb = this.backend.setEpoch(prevEpoch);
          } catch {
            syncFailed = true;
          }
        } else {
          syncFailed = true;
        }
        if (rb && typeof rb.then === 'function') {
          return Promise.resolve(rb)
            .catch(async () => {
              await Promise.resolve(session.close()).catch(() => {});
            })
            .finally(() => {
              epochTransitionPending = false;
            })
            .then(() => {
              throw new DebugAdapterError('runtime-epoch-handoff-overflow',
                'next-generation events exceeded the handoff buffer; the epoch transition fails closed');
            });
        }
        epochTransitionPending = false;
        if (syncFailed) {
          Promise.resolve(session.close()).catch(() => {});
        }
        throw new DebugAdapterError('runtime-epoch-handoff-overflow',
          'next-generation events exceeded the handoff buffer; the epoch transition fails closed');
      }
      epochTransitionPending = false;
      return capture;
    };
    session.newProviderEpoch = (reason = 'instrumentation-provider-epoch-changed') => {
      if (session.closed) throw new DebugAdapterError('runtime-session-closed', 'runtime provider session is closed');
      if (epochTransitionPending) throw new DebugAdapterError('runtime-epoch-transition-active', 'instrumentation provider epoch transition is already in progress');
      const prevEpoch = session.epoch;
      const next = prevEpoch + 1;
      if (typeof this.backend.setEpoch !== 'function') return commitEpoch(reason);
      // #9008: the handoff admission window spans the whole supported
      // transition, including an asynchronous setEpoch pending.
      epochHandoffCapture = { epoch: next, events: [], overflowed: false };
      epochTransitionPending = true;
      let backendResult;
      try {
        backendResult = this.backend.setEpoch(next);
      } catch (err) {
        epochHandoffCapture = null;
        epochTransitionPending = false;
        throw err;
      }
      if (!backendResult || typeof backendResult.then !== 'function') {
        const capture = endHandoffWindow(prevEpoch);
        if (capture && typeof capture.then === 'function') {
          return capture.then((resolvedCapture) => commitEpoch(reason, resolvedCapture));
        }
        return commitEpoch(reason, capture);
      }
      return Promise.resolve(backendResult)
        .then(() => endHandoffWindow(prevEpoch))
        .then((capture) => commitEpoch(reason, capture))
        .catch((err) => {
          epochHandoffCapture = null;
          epochTransitionPending = false;
          throw err;
        })
        .finally(() => { epochTransitionPending = false; });
    };
    return session;
  }
}

export function createInstrumentationProvider(backend, options = {}) {
  return new InstrumentationProvider(backend, options);
}