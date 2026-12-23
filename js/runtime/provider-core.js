import { deepFreeze } from '../core/identity/index.js';
import { DebugAdapterError } from '../debug/adapter.js';
import {
  RuntimeModuleBindingTable,
  createRuntimeProviderSessionId,
  createRuntimeTargetBinding,
} from './provider-identity.js';
import { normalizeRuntimeModuleBinding } from './module-binding.js';

export const RUNTIME_FACETS = Object.freeze(['debugger', 'instrumentation', 'trace', 'emulator']);
export const RUNTIME_SESSION_STATES = Object.freeze(['opening', 'ready', 'running', 'paused', 'degraded', 'disconnected', 'closing', 'closed', 'failed']);

function required(value, code, message) {
  if (typeof value !== 'string') throw new DebugAdapterError(code, message || code);
  const text = value.trim();
  if (!text) throw new DebugAdapterError(code, message || code);
  return text;
}

// #5465: the session nonce fallback accepts the same `startedAt`
// representations the target binding accepts — non-empty strings,
// non-negative safe-integer numbers, and non-negative bigints. Booleans,
// objects, and negative or unsafe numbers fail closed with
// `runtime-session-nonce-required` instead of being coerced.
function sessionNonceFallback(startedAt) {
  if (startedAt == null) return `${Date.now()}:${Math.random()}`;
  if (typeof startedAt === 'string') {
    if (!startedAt.trim()) throw new DebugAdapterError('runtime-session-nonce-required', 'runtime session nonce is required');
    return startedAt;
  }
  if (typeof startedAt === 'number' && Number.isSafeInteger(startedAt) && startedAt >= 0) return String(startedAt);
  if (typeof startedAt === 'bigint' && startedAt >= 0n) return startedAt.toString();
  throw new DebugAdapterError('runtime-session-nonce-required', 'runtime session nonce is required');
}

function normalizeFacetNames(value) {
  if (value == null) return Object.freeze([]);
  const isArray = Array.isArray(value);
  if (!isArray) {
    if (typeof value !== 'object') {
      throw new DebugAdapterError('runtime-invalid-facet', 'runtime facets must be an array or plain object');
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new DebugAdapterError('runtime-invalid-facet', 'runtime facets must be an array or plain object');
    }
  }
  const source = isArray ? value : Object.keys(value).filter((key) => value[key] === true);
  for (const facet of source) {
    if (typeof facet !== 'string') throw new DebugAdapterError('runtime-invalid-facet', 'runtime facet names must be strings');
  }
  const out = [...new Set(source)];
  for (const facet of out) if (!RUNTIME_FACETS.includes(facet)) throw new DebugAdapterError('runtime-invalid-facet', `unsupported runtime facet: ${facet}`);
  return Object.freeze(out.sort());
}

function ownedClone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(ownedClone);
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return value.slice(0);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(out, key, { value: ownedClone(item), enumerable: true, configurable: true, writable: true });
  }
  return out;
}

export function createRuntimeProviderDescriptor(input = {}) {
  return deepFreeze({
    id: required(input.id, 'runtime-provider-id-required', 'runtime provider id is required'),
    version: required(input.version ?? '1', 'runtime-provider-version-required', 'runtime provider version must be a non-empty string'),
    kind: required(input.kind ?? 'generic', 'runtime-provider-kind-required', 'runtime provider kind must be a non-empty string'),
    facets: normalizeFacetNames(input.facets),
    capabilities: input.capabilities && typeof input.capabilities === 'object' ? ownedClone(input.capabilities) : {},
  });
}

export class RuntimeProviderSession {
  /** @param {{ provider: Record<string, any>, request?: Record<string, any>, target?: unknown, facets?: Record<string, unknown>, close?: unknown }} opts */
  constructor({ provider, request = {}, target, facets = {}, close }) {
    this.provider = provider;
    const descriptor = provider.descriptor();
    this.providerId = descriptor.id;
    this.providerVersion = descriptor.version;

    // Snapshot identity-bearing inputs once. RuntimeSessionId and target binding
    // must be derived from the same request values even when a provider boundary
    // exposes stateful accessors.
    const requestBinaryValue = request.binaryId ?? request.binaryHash;
    this.runtimeSessionId = createRuntimeProviderSessionId({
      binaryId: requestBinaryValue,
      providerId: this.providerId,
      targetIdentity: request.targetIdentity ?? request.target ?? { processKey: request.processKey ?? 'default' },
      // #5465: the session nonce fallback accepts the same `startedAt`
      // representations the target binding accepts. A numeric startedAt is a
      // legitimate caller input (Date.now()-style), so it canonicalizes to its
      // decimal string instead of tripping the identity gate's string-only
      // `runtime-session-nonce-required`. Booleans/objects/negative or
      // non-safe-integer numbers still fail closed.
      sessionNonce: request.sessionNonce ?? sessionNonceFallback(request.startedAt),
    });
    const requestBinaryId = requestBinaryValue.trim(); // validated and canonicalized by createRuntimeProviderSessionId()
    const requestSliceValue = request.sliceId;
    const targetInput = target == null ? {} : { ...target };
    const requestSliceId = requestSliceValue == null
      ? null
      : required(requestSliceValue, 'invalid-runtime-identity', 'sliceId must be a non-empty string');
    const targetBinaryValue = targetInput.primaryBinaryId ?? targetInput.binaryId ?? requestBinaryId;
    const targetSliceValue = targetInput.primarySliceId ?? targetInput.sliceId ?? requestSliceId;
    const targetBinding = createRuntimeTargetBinding({
      processKey: request.processKey,
      platform: request.platform,
      architecture: request.architecture,
      startedAt: request.startedAt,
      bindingEvidenceIds: request.bindingEvidenceIds,
      ...targetInput,
      primaryBinaryId: targetBinaryValue,
      primarySliceId: targetSliceValue,
      runtimeSessionId: this.runtimeSessionId,
      providerId: this.providerId,
      providerVersion: this.providerVersion,
    });
    if (targetBinding.primaryBinaryId !== requestBinaryId) {
      throw new DebugAdapterError(
        'runtime-target-identity-mismatch',
        'runtime target binary identity does not match the session request',
        { field: 'primaryBinaryId', requested: requestBinaryId, target: targetBinding.primaryBinaryId },
      );
    }
    if (requestSliceId != null && targetBinding.primarySliceId !== requestSliceId) {
      throw new DebugAdapterError(
        'runtime-target-identity-mismatch',
        'runtime target slice identity does not match the session request',
        { field: 'primarySliceId', requested: requestSliceId, target: targetBinding.primarySliceId },
      );
    }
    this.target = targetBinding;
    this.facets = Object.freeze({ ...facets });
    this.modules = new RuntimeModuleBindingTable(this.runtimeSessionId);
    this.state = 'opening';
    this.epoch = 1;
    this.closed = false;
    // #8891: capability/authority revocation boundary, revoked synchronously at the
    // start of close() (before async teardown). It is deliberately separate from
    // `closed`: during `closing` the session is no longer `closed` yet must stop
    // admitting any new backend/adapter-touching or authority-creating operation.
    this._admitting = true;
    this.controllers = new Set();
    this._close = typeof close === 'function' ? close : null;
    this._closing = null;
  }

  setState(next) {
    if (typeof next !== 'string') throw new DebugAdapterError('runtime-invalid-session-state', 'runtime session state must be a string');
    const state = next;
    if (!RUNTIME_SESSION_STATES.includes(state)) throw new DebugAdapterError('runtime-invalid-session-state', `invalid runtime session state: ${state}`);
    if (this.closed && state !== 'closed') throw new DebugAdapterError('runtime-session-closed', 'cannot transition a closed runtime provider session');
    this.state = state;
    return state;
  }

  // #8891: the single session-liveness authority consulted by every published
  // facet capability and by controller()/newEpoch(). Admission is revoked
  // synchronously at the start of close() and never restored, so a retained
  // capability from a closing/closed session fails closed before it can touch a
  // shared backend/adapter or mint new runtime authority.
  assertAdmissible() {
    if (!this._admitting) {
      throw new DebugAdapterError('runtime-session-closed', this.closed
        ? 'runtime provider session is closed'
        : 'runtime provider session is closing and no longer admits operations');
    }
  }

  controller() {
    this.assertAdmissible();
    const controller = new AbortController();
    this.controllers.add(controller);
    controller.signal.addEventListener('abort', () => this.controllers.delete(controller), { once: true });
    return controller;
  }

  releaseController(controller) { this.controllers.delete(controller); }

  cancelAll(reason = 'cancelled') {
    for (const controller of [...this.controllers]) controller.abort(reason);
    this.controllers.clear();
  }

  newEpoch(reason = 'runtime-session-epoch-changed') {
    this.assertAdmissible();
    this.epoch++;
    this.cancelAll(reason);
    return this.epoch;
  }

  async close() {
    // Revoke admission before any await or state transition so a facet operation
    // that begins after close() starts cannot reach the shared adapter, even
    // while teardown is still in flight and `closed` is still false.
    this._admitting = false;
    if (this.closed) return;
    if (this._closing) return this._closing;
    this.setState('closing');
    this.cancelAll('runtime-session-closing');
    const attempt = (async () => {
      if (this._close) await this._close(this);
      this.closed = true;
      this.state = 'closed';
    })();
    this._closing = attempt;
    try { return await attempt; }
    finally { if (this._closing === attempt) this._closing = null; }
  }
}

export class RuntimeProviderRegistry {
  constructor() {
    this.providers = new Map();
    this._descriptors = new Map();
  }

  register(provider) {
    if (!provider || typeof provider.descriptor !== 'function' || typeof provider.openSession !== 'function') {
      throw new DebugAdapterError('runtime-invalid-provider', 'runtime provider requires descriptor() and openSession()');
    }
    const descriptor = createRuntimeProviderDescriptor(provider.descriptor());
    if (this.providers.has(descriptor.id)) throw new DebugAdapterError('runtime-duplicate-provider', `runtime provider already registered: ${descriptor.id}`);
    this.providers.set(descriptor.id, provider);
    this._descriptors.set(descriptor.id, descriptor);
    return provider;
  }

  unregister(id) {
    const removed = this.providers.delete(id);
    if (removed) this._descriptors.delete(id);
    return removed;
  }

  get(id) { return this.providers.get(id) || null; }
  list() { return Object.freeze([...this._descriptors.values()]); }

  async openSession(providerId, request = {}, options = {}) {
    const provider = this.get(providerId);
    const descriptor = this._descriptors.get(providerId);
    if (!provider || !descriptor) throw new DebugAdapterError('runtime-provider-not-found', `runtime provider not found: ${providerId}`);
    const session = await provider.openSession(request, options);
    if (!(session instanceof RuntimeProviderSession)) throw new DebugAdapterError('runtime-invalid-session', 'runtime provider returned an invalid session');
    if (
      session.providerId !== descriptor.id
      || session.providerVersion !== descriptor.version
      || session.target?.providerId !== descriptor.id
      || session.target?.providerVersion !== descriptor.version
    ) {
      try { await session.close(); } catch {}
      throw new DebugAdapterError('runtime-provider-descriptor-drift', `runtime provider descriptor changed after registration: ${providerId}`);
    }
    return session;
  }
}

function adapterFacetNames(adapter) {
  const facets = new Set(['debugger']);
  if (adapter?.kind === 'frida' || adapter?.capabilities?.objcRuntime === true || adapter?.capabilities?.swiftRuntime === true) facets.add('instrumentation');
  if (adapter?.kind === 'replay' || adapter?.capabilities?.replay === true || adapter?.capabilities?.traceFunction === true) facets.add('trace');
  if (adapter?.kind === 'emulator' || adapter?.kind === 'local' || adapter?.kind === 'sandbox' || adapter?.kind === 'local-sandbox') facets.add('emulator');
  return [...facets];
}

// #8891: bind every backend/adapter-touching capability method to the owning
// session's admission lifecycle. A bare `(...args) => adapter.method(...args)`
// closure captured the shared adapter with no lifecycle check, so a stale facet
// from a closing/closed session could still drive a successor session's adapter
// state. `admitted()` fails closed before invoking the adapter.
function admitted(session, method) {
  return async (...args) => {
    session.assertAdmissible();
    return method(...args);
  };
}

function debuggerFacet(adapter, session) {
  const bound = (name) => admitted(session, (...args) => adapter[name](...args));
  return Object.freeze({
    adapter,
    capabilities: adapter.capabilities,
    attach: bound('attach'),
    launch: bound('launch'),
    pause: bound('pause'),
    resume: bound('resume'),
    stepInto: bound('stepInto'),
    stepOver: bound('stepOver'),
    stepOut: bound('stepOut'),
    setBreakpoint: bound('setBreakpoint'),
    removeBreakpoint: bound('removeBreakpoint'),
    listBreakpoints: bound('listBreakpoints'),
    readRegisters: bound('readRegisters'),
    writeRegister: async (...args) => {
      session.assertAdmissible();
      const result = await adapter.writeRegister(...args);
      return { result, intervention: { kind: 'register-write', runtimeSessionId: session.runtimeSessionId } };
    },
    readMemory: bound('readMemory'),
    writeMemory: async (...args) => {
      session.assertAdmissible();
      const result = await adapter.writeMemory(...args);
      return { result, intervention: { kind: 'memory-write', runtimeSessionId: session.runtimeSessionId } };
    },
    getThreads: bound('getThreads'),
    getModules: bound('getModules'),
    getBacktrace: bound('getBacktrace'),
    evaluate: bound('evaluate'),
  });
}

function traceFacet(adapter, session) {
  const bound = (name) => admitted(session, (...args) => adapter[name](...args));
  return Object.freeze({
    capabilities: adapter.capabilities,
    trace: bound('trace'),
    replay: bound('replay'),
  });
}

function instrumentationFacet(adapter, session) {
  const bound = (name) => admitted(session, (...args) => adapter[name](...args));
  return Object.freeze({
    compatibility: true,
    capabilities: adapter.capabilities,
    trace: bound('trace'),
    getObjCRuntimeInfo: bound('getObjCRuntimeInfo'),
    getSwiftRuntimeInfo: bound('getSwiftRuntimeInfo'),
    interventionContext: () => ({ runtimeSessionId: session.runtimeSessionId }),
  });
}

function emulatorFacet(adapter, session) {
  const bound = (name) => admitted(session, (...args) => adapter[name](...args));
  return Object.freeze({ compatibility: true, capabilities: adapter.capabilities, launch: bound('launch'), resume: bound('resume') });
}

export class DebugAdapterRuntimeProvider {
  constructor(adapter, options = {}) {
    if (!adapter) throw new DebugAdapterError('adapter', 'DebugAdapterRuntimeProvider requires an adapter');
    this.adapter = adapter;
    this.options = options;
    this.activeSession = null;
    this.sessionEpoch = 0;
    this._descriptor = createRuntimeProviderDescriptor({
      id: options.id ?? `adapter:${adapter.id}`,
      version: options.version ?? '1',
      kind: options.kind ?? adapter.kind,
      facets: adapterFacetNames(adapter),
      capabilities: adapter.capabilities,
    });
  }

  descriptor() { return this._descriptor; }

  async openSession(request = {}, options = {}) {
    if (this.activeSession && !this.activeSession.closed) throw new DebugAdapterError('adapter-in-use', 'debug adapter compatibility provider supports one live session');
    const adapterEpoch = this.adapter?.epoch;
    const nextSessionEpoch = Math.max(
      this.sessionEpoch + 1,
      Number.isSafeInteger(adapterEpoch) && adapterEpoch >= 0 ? adapterEpoch + 1 : 1,
    );
    let session;
    let disconnectPending = false;
    const connectedBySession = options.connect !== false && !this.adapter.connected;
    session = new RuntimeProviderSession({
      provider: this,
      request,
      close: async () => {
        // #8683: only the session that still holds provider ownership may touch
        // the shared transport. A stale/orphaned session can never disconnect a
        // successor session's live connection or clear its reservation.
        if (this.activeSession !== session) return;
        if (disconnectPending || connectedBySession) {
          disconnectPending = true;
          await this.adapter.disconnect();
          disconnectPending = false;
        }
        this.activeSession = null;
      },
    });
    session.epoch = nextSessionEpoch;
    // #8683: claim provider ownership synchronously before the shared adapter
    // epoch mutation and before the first await in `adapter.connect()`. The
    // `adapter-in-use` guard is only exclusive if the reservation completes
    // without an interleaving point, matching the invariant already enforced
    // for Instrumentation/Emulator by #4716. A second concurrent open now
    // fails closed before a second connect and without advancing the adapter
    // or session epoch; failure paths release the reservation only when
    // `activeSession === session`.
    this.activeSession = session;
    if (typeof this.adapter.setEpoch === 'function') this.adapter.setEpoch(session.epoch);
    this.sessionEpoch = session.epoch;
    // Connect BEFORE the session facet surface is built: RemoteDebugAdapter
    // replaces its capabilities object with the negotiated intersection during
    // connect(), so facets built beforehand advertise pre-negotiation local
    // allow-list values the real peer may have refused (#5811). The provider
    // descriptor keeps its pre-connect "potential" surface; the session
    // advertises what is actually executable.
    const deferredConnect = options.connect === false && !this.adapter.connected;
    try {
      if (!deferredConnect && !this.adapter.connected) await this.adapter.connect(options.connectOptions || {});
    } catch (error) {
      session.setState('failed');
      try { await session.close(); } catch {}
      throw error;
    }
    // connect:false is an explicit deferred-connect mode. Until a handshake
    // occurs, expose no adapter-derived facets or capabilities and mark the
    // session as unnegotiated instead of publishing the local allow-list as a
    // ready capability surface (#5811).
    const facets = {};
    if (!deferredConnect) {
      for (const facetName of adapterFacetNames(this.adapter)) {
        if (facetName === 'debugger') facets.debugger = debuggerFacet(this.adapter, session);
        else if (facetName === 'instrumentation') facets.instrumentation = instrumentationFacet(this.adapter, session);
        else if (facetName === 'trace') facets.trace = traceFacet(this.adapter, session);
        else if (facetName === 'emulator') facets.emulator = emulatorFacet(this.adapter, session);
      }
    }
    session.capabilityState = deferredConnect ? 'unnegotiated' : 'negotiated';
    session.negotiated = !deferredConnect;
    session.facets = Object.freeze(facets);

    try {
      if (!deferredConnect && this.adapter.capabilities?.modules && typeof this.adapter.getModules === 'function') {
        const modules = await this.adapter.getModules();
        if (!Array.isArray(modules)) throw new DebugAdapterError('runtime-invalid-modules', 'debug adapter getModules must return an array');
        for (let i = 0; i < modules.length; i++) {
          const module = modules[i] || {};
          // #5675: the canonical normalizer accepts runtimeBase/runtimeSize as
          // first-class extents; the initial import must match the refresh
          // path (DebuggerProvider.refreshModules) or an identical snapshot
          // would materialize modules only after the first refresh.
          const runtimeBase = module.runtimeBase ?? module.base;
          const runtimeSize = module.runtimeSize ?? module.size;
          if (runtimeBase == null || runtimeSize == null) continue;
          // #5677: mirror moduleBindingKey()'s authority order so an explicit
          // bindingKey/moduleKey survives the initial import instead of being
          // re-keyed to module:<i> and swapped at the first refresh.
          const bindingKey = module.bindingKey ?? module.moduleKey ?? module.id ?? module.uuid ?? module.name ?? `module:${i}`;
          session.modules.load(normalizeRuntimeModuleBinding(module, { bindingKey }));
        }
      }
      session.setState('ready');
      return session;
    } catch (error) {
      session.setState('failed');
      try { await session.close(); } catch {}
      throw error;
    }
  }
}

export function wrapDebugAdapterAsRuntimeProvider(adapter, options = {}) {
  return new DebugAdapterRuntimeProvider(adapter, options);
}
