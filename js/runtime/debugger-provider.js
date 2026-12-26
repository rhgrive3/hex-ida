import { lossyTypeWitness, stableStringify } from '../core/identity/index.js';
import { DebugAdapterError } from '../debug/adapter.js';
import { DebugAdapterRuntimeProvider, createRuntimeOperationController } from './provider.js';
import { RuntimeEventNormalizer } from './events.js';
import { createInterventionRecord, InterventionLedger } from './evidence-bridge.js';
import { RuntimeModuleBindingTable } from './provider-identity.js';
import { normalizeRuntimeModuleBinding } from './module-binding.js';

function moduleFields(event) {
  const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
  const module = payload.module && typeof payload.module === 'object' ? payload.module : payload;
  return module;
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

function registerCallOptions(callOptions) {
  if (callOptions === null) {
    throw new DebugAdapterError(
      'runtime-invalid-register-call-options',
      'register write options must be plain data or a legacy scalar thread id',
    );
  }
  if (typeof callOptions !== 'object') {
    return { threadId: callOptions, parentInterventionIds: [] };
  }

  let prototype;
  let descriptors;
  try {
    prototype = Object.getPrototypeOf(callOptions);
    descriptors = Object.getOwnPropertyDescriptors(callOptions);
  } catch {
    throw new DebugAdapterError(
      'runtime-invalid-register-call-options',
      'register write options must be plain data or a legacy scalar thread id',
    );
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw new DebugAdapterError('runtime-invalid-register-call-options', 'register write options must be a plain data object');
  }

  const ownData = (key) => {
    if (!Object.prototype.hasOwnProperty.call(descriptors, key)) return undefined;
    const descriptor = descriptors[key];
    if (!Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      throw new DebugAdapterError('runtime-invalid-register-call-options', `register write option ${key} must be a data property`);
    }
    return descriptor.value;
  };
  return {
    threadId: ownData('threadId'),
    parentInterventionIds: ownData('parentInterventionIds') ?? [],
    signal: ownData('signal'),
  };
}

function moduleBindingKey(module, index) {
  return module?.bindingKey ?? module?.moduleKey ?? module?.id ?? module?.uuid ?? module?.name ?? `module:${index}`;
}

function sameStructuredIdentity(left, right) {
  if (Object.is(left, right)) return true;
  if (left == null || right == null || typeof left !== 'object' || typeof right !== 'object') return false;
  try {
    const encode = (value) => stableStringify({
      value,
      typeWitness: lossyTypeWitness(value),
    });
    return encode(left) === encode(right);
  } catch {
    return false;
  }
}

function sameModuleBinding(current, next) {
  if (!current || !next) return false;
  // Module identity fields are authority-bearing scalars. Structured values do
  // not get a string sentinel: a legitimate provider string such as
  // "malformed:object" must never compare equal to a malformed object. A fresh
  // Symbol also ensures two malformed snapshots are never treated as stable
  // trusted identity and will be revalidated by the load path.
  const scalar = (value) => {
    if (value == null) return null;
    if (!['string', 'number', 'bigint'].includes(typeof value)) return Symbol('malformed-module-binding');
    return String(value);
  };
  const currentEvidence = current.identityEvidenceIds ?? [];
  const nextEvidence = next.identityEvidenceIds ?? [];
  return scalar(current.runtimeBase) === scalar(next.runtimeBase)
    && scalar(current.runtimeSize) === scalar(next.runtimeSize)
    && scalar(current.staticBase) === scalar(next.staticBase)
    && scalar(current.pathHint) === scalar(next.pathHint)
    && scalar(current.binaryId) === scalar(next.binaryId)
    && scalar(current.sliceId) === scalar(next.sliceId)
    && scalar(current.imageId) === scalar(next.imageId)
    && scalar(current.identityState) === scalar(next.identityState)
    && sameStructuredIdentity(current.buildIdentity, next.buildIdentity)
    && currentEvidence.length === nextEvidence.length
    && currentEvidence.every((value, index) => value === nextEvidence[index]);
}

export class DebuggerProvider extends DebugAdapterRuntimeProvider {
  constructor(adapter, options = {}) {
    super(adapter, { ...options, kind: options.kind ?? adapter?.kind ?? 'debugger' });
    this.eventOptions = options.events || {};
  }

  async openSession(request = {}, options = {}) {
    const session = await super.openSession(request, options);
    const normalizer = new RuntimeEventNormalizer({
      runtimeSessionId: session.runtimeSessionId,
      providerId: session.providerId,
      providerVersion: session.providerVersion,
      sessionEpoch: session.epoch,
      processKey: session.target.processKey,
    }, this.eventOptions);
    const interventions = new InterventionLedger();
    /* #5224: the intervention identity digest includes `sequence`, but these
       write paths never supplied one — two identical writes minted the same
       interventionId and the ledger returned the first record with its stale
       acknowledgedResult. Each write intervention is a distinct operation and
       gets a distinct monotonic sequence. */
    let interventionSequence = 0;
    let unsubscribe = null;
    // #9008: an adapter that emits explicitly next-generation-tagged events as
    // part of its own `setEpoch(next)` transition must not have them silently
    // dropped by the still-old-epoch normalizer. Those events are captured in a
    // bounded handoff buffer during the transition window and committed
    // atomically with the epoch switch; a failed transition discards the buffer,
    // and an overflowing one fails the transition closed.
    let epochHandoffCapture = null;
    const rawEnvelopeEpoch = (raw) => raw != null && typeof raw === 'object'
      ? (raw.epoch ?? raw.sessionEpoch)
      : null;
    // #8686: monotonic module-publication authority, shared by refreshes and
    // accepted module load/unload lifecycle events (mirroring the legacy
    // DebugSession.refreshState() contract established by #3928). A refresh
    // claims and captures the value at start; any newer refresh start OR any
    // accepted current-epoch lifecycle mutation advances it, so the commit-time
    // check rejects a late refresh whose authoritative mapping has moved —
    // either by a superseding refresh or by an event that replaced the binding.
    let modulePublicationAuthority = 0;

    const applyCanonicalEvent = (event) => {
      const module = moduleFields(event);
      if (event.kind === 'module-load' && (module.runtimeBase ?? module.base) != null && (module.runtimeSize ?? module.size) != null) {
        const bindingKey = module.bindingKey ?? module.moduleKey ?? module.id ?? module.uuid ?? module.name;
        if (bindingKey) {
          const existing = session.modules.get(bindingKey);
          if (!existing) {
            session.modules.load(normalizeRuntimeModuleBinding(module, {
              bindingKey,
              loadedSequence: event.sequence,
            }));
            modulePublicationAuthority++;
          }
        }
      } else if (event.kind === 'module-unload') {
        const bindingKey = module.bindingKey ?? module.moduleKey ?? module.id ?? module.uuid ?? module.name;
        if (bindingKey) {
          session.modules.unload(bindingKey, event.sequence);
          modulePublicationAuthority++;
        }
      } else if (event.kind === 'paused' || event.kind === 'breakpoint-hit' || event.kind === 'watchpoint-hit') {
        session.setState('paused');
      } else if (event.kind === 'resumed') {
        session.setState('running');
      } else if (event.kind === 'provider-error') {
        session.setState('degraded');
      }
    };

    const ingest = (raw) => {
      // #8891: revoke ingress for a closing/closed session so a stale facet or a
      // backend callback racing teardown cannot mutate session.modules / setState.
      session.assertAdmissible();
      // #9008: next-generation events observed during the handoff window are
      // buffered for replay at commit instead of reaching the old-epoch normalizer.
      if (epochHandoffCapture != null) {
        const rawEpoch = rawEnvelopeEpoch(raw);
        if (rawEpoch === epochHandoffCapture.epoch || rawEpoch == null) {
          if (epochHandoffCapture.events.length >= normalizer.maxEvents) epochHandoffCapture.overflowed = true;
          else epochHandoffCapture.events.push(raw);
          return null;
        }
      }
      const event = normalizer.push(raw);
      if (!event) return null;
      applyCanonicalEvent(event);
      return event;
    };

    try {
      if (typeof this.adapter.onEvent === 'function') {
        const maybe = this.adapter.onEvent(ingest);
        if (maybe != null && typeof maybe !== 'function') throw new DebugAdapterError('event-subscription', 'debugger adapter onEvent must return an unsubscribe function');
        unsubscribe = maybe || null;
      }
    } catch (error) {
      try { await session.close(); } catch {}
      throw error;
    }

    const originalDebugger = session.facets.debugger;
    const debuggerFacet = Object.freeze({
      ...originalDebugger,
      writeRegister: async (name, value, callOptions = {}) => {
        const normalizedCallOptions = registerCallOptions(callOptions);
        const draft = validateInterventionDraft(interventions, {
          runtimeSessionId: session.runtimeSessionId,
          providerId: session.providerId,
          kind: 'register-write',
          target: { register: String(name) },
          requestedChange: { value },
          parentInterventionIds: normalizedCallOptions.parentInterventionIds,
          sequence: ++interventionSequence,
        });
        // #5696: propagate a session-owned signal to the adapter so an
        // epoch switch/close can cancel remote work, while retaining the
        // completion-time generation check for adapters that ignore abort.
        // #8692: the same helper is also checked before the side-effecting
        // adapter invocation, so an already-cancelled/closed/epoch-changed
        // request can never mutate the target just to be rejected later.
        const operation = createRuntimeOperationController(session, normalizedCallOptions.signal);
        try {
          operation.throwIfStale('register write stopped before its backend invocation');
          const raw = await this.adapter.writeRegister(
            name,
            value,
            normalizedCallOptions.threadId,
            { signal: operation.signal },
          );
          operation.throwIfStale('register write completed after its runtime epoch changed');
          const intervention = interventions.add({ ...draft, acknowledgedResult: raw });
          return { result: raw, intervention };
        } finally {
          operation.release();
        }
      },
      writeMemory: async (address, bytes, callOptions = {}) => {
        const draft = validateInterventionDraft(interventions, {
          runtimeSessionId: session.runtimeSessionId,
          providerId: session.providerId,
          kind: 'memory-write',
          target: { address },
          requestedChange: { bytes },
          parentInterventionIds: callOptions?.parentInterventionIds ?? [],
          sequence: ++interventionSequence,
        });
        const operation = createRuntimeOperationController(session, callOptions?.signal);
        try {
          operation.throwIfStale('memory write stopped before its backend invocation');
          const raw = await this.adapter.writeMemory(address, bytes, { ...callOptions, signal: operation.signal });
          operation.throwIfStale('memory write completed after its runtime epoch changed');
          const intervention = interventions.add({ ...draft, acknowledgedResult: raw });
          return { result: raw, intervention };
        } finally {
          operation.release();
        }
      },
      events: Object.freeze({
        ingest,
        flush: () => normalizer.flush(),
      }),
      interventions,
      resolveAddress: (runtimeAddress, resolutionOptions = {}) => session.modules.resolve(runtimeAddress, resolutionOptions),
      refreshModules: async () => {
        // #8891: adapter-touching refresh is a stateful capability — revoke it for
        // a closing/closed session so a stale handle cannot drive the shared adapter.
        session.assertAdmissible();
        if (session.negotiated === false || !this.adapter.capabilities?.modules || typeof this.adapter.getModules !== 'function') return session.modules.active();
        // #8686: capture the epoch and claim publication authority before the
        // first await, and register a session-owned operation so
        // newProviderEpoch()/close() abort an in-flight request even if the
        // adapter later ignores cancellation. The completion-time check below
        // remains authoritative because adapters may ignore abort.
        const startedEpoch = session.epoch;
        modulePublicationAuthority++;
        const capturedAuthority = modulePublicationAuthority;
        const operation = createRuntimeOperationController(session);
        let modules;
        try {
          modules = await this.adapter.getModules({ signal: operation.signal });
          if (
            operation.signal.aborted
            || session.closed
            || session.epoch !== startedEpoch
            || modulePublicationAuthority !== capturedAuthority
          ) {
            throw new DebugAdapterError('runtime-session-stale', 'module refresh completed after its runtime epoch, a newer refresh, or an accepted module lifecycle event advanced publication authority', {
              startedEpoch, currentEpoch: session.epoch,
            });
          }
        } finally {
          operation.release();
        }
        if (!Array.isArray(modules)) throw new DebugAdapterError('runtime-invalid-modules', 'debugger adapter getModules must return an array');

        // Transactional commit: validate every canonical binding in a scratch
        // table before mutating the active table. Loading before Map insertion
        // is essential: duplicate normalized keys must reject rather than let a
        // later entry overwrite the earlier authority in `next`.
        const next = new Map();
        const scratch = new RuntimeModuleBindingTable(session.runtimeSessionId);
        const staged = new Map();
        for (let i = 0; i < modules.length; i++) {
          const module = modules[i] || {};
          if ((module.runtimeBase ?? module.base) == null || (module.runtimeSize ?? module.size) == null) continue;
          const bindingKey = moduleBindingKey(module, i);
          const normalized = normalizeRuntimeModuleBinding(module, { bindingKey });
          const validated = scratch.load({ ...normalized, bindingKey: normalized.bindingKey });
          next.set(normalized.bindingKey, normalized);
          staged.set(normalized.bindingKey, validated);
        }

        for (const active of session.modules.active()) {
          if (!next.has(active.bindingKey)) session.modules.unload(active.bindingKey);
        }
        for (const [bindingKey, normalized] of staged) {
          const active = session.modules.get(bindingKey);
          if (active && sameModuleBinding(active, normalized)) continue;
          if (active) session.modules.unload(bindingKey);
          session.modules.load(normalized);
        }
        return modules;
      },
    });
    if (originalDebugger || session.negotiated !== false) {
      session.facets = Object.freeze({ ...session.facets, debugger: debuggerFacet });
    }

    const originalClose = session.close.bind(session);
    session.close = async () => {
      if (typeof unsubscribe === 'function') { try { unsubscribe(); } catch {} }
      unsubscribe = null;
      return originalClose();
    };
    session.newProviderEpoch = (reason = 'debugger-provider-epoch-changed') => {
      session.assertAdmissible();
      const prevEpoch = session.epoch;
      const next = prevEpoch + 1;
      const capture = { epoch: next, events: [], overflowed: false };
      epochHandoffCapture = capture;
      let committed;
      try {
        if (typeof this.adapter.setEpoch === 'function') this.adapter.setEpoch(next);
        else if (typeof this.adapter.nextEpoch === 'function') this.adapter.nextEpoch();
        if (capture.overflowed) {
          // #10194 ERR-R2-004 (tests/phase10/debugger/debugger-provider.test.mjs):
          // a refused setEpoch rollback must be observable alongside overflow.
          let rollbackFailure = null;
          let rolledBack = false;
          if (typeof this.adapter.setEpoch === 'function') {
            try {
              this.adapter.setEpoch(prevEpoch);
              rolledBack = true;
            } catch (rollbackError) {
              rollbackFailure = { rollbackError };
            }
          }
          if (!rolledBack) {
            // R2-F-03: keep the failed epoch transition authoritative, but
            // report any asynchronous adapter teardown failure.
            // Regression: tests/phase10/debugger/debugger-provider.test.mjs.
            session.close().catch((error) => {
              console.warn('[debugger-provider] epoch handoff cleanup failed:', error);
            });
          }
          throw new DebugAdapterError('runtime-epoch-handoff-overflow',
            'next-generation events exceeded the handoff buffer; the epoch transition fails closed', rollbackFailure);
        }
        committed = session.newEpoch(reason);
        normalizer.resetEpoch(committed);
      } finally {
        epochHandoffCapture = null;
      }
      // #9008: commit cleared the queue/epoch context; replay the captured
      // transition events first so the next epoch's canonical queue starts
      // with the handoff lifecycle the producer actually emitted.
      for (const rawEvent of capture.events) {
        const event = normalizer.push(rawEvent);
        if (event) applyCanonicalEvent(event);
      }
      return committed;
    };
    return session;
  }
}

export function createDebuggerProvider(adapter, options = {}) {
  return new DebuggerProvider(adapter, options);
}
