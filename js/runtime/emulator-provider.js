import { DebugAdapterError, boundedInteger } from '../debug/adapter.js';
import { deepFreeze, lossyTypeWitness, stableStringify } from '../core/identity/index.js';
import { RuntimeProviderSession, createRuntimeProviderDescriptor } from './provider.js';
import { createRuntimeEvent, createRuntimeEventBatch } from './events.js';
import { RuntimeEvidenceBridge, conservativeCompleteness } from './evidence-bridge.js';

const TERMINATIONS = Object.freeze(['return', 'halted', 'paused', 'fault', 'unsupported', 'timeout', 'cancelled', 'exception']);
const ABORTED_EXECUTION = Symbol('aborted-execution');
const REPLAY_SOURCE_SCHEMA = 'hex-emulator-replay-source/v1';

// #8850 — an engine-controlled result is transformed into runtime events and a
// replay recording AFTER timeoutMs/maxSteps have already stopped bounding the
// engine, so the post-processing itself needs its own resource authority. These
// ceilings bound engine event cardinality, the aggregate admitted event bytes,
// and the retained raw output snapshot; exceeding them truncates (bounded
// partial result + dropped/truncated completeness) instead of running unbounded
// synchronous work or a native stack overflow. Defaults are generous for real
// emulator output and caller-overridable via provider `events` options.
const DEFAULT_MAX_EMULATOR_EVENTS = 4096;
const DEFAULT_MAX_EMULATOR_EVENT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_EMULATOR_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_ADMISSION_DEPTH = 64;
const MAX_OUTPUT_ADMISSION_NODES = 2_000_000;
const UTF8_OUTPUT_ENCODER = new TextEncoder();

function positiveEmulatorInteger(value, fallback) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return fallback;
  return value;
}

function resolveEmulatorEventAuthority(providerOptions = {}, runOptions = {}) {
  const events = runOptions?.events ?? providerOptions?.events ?? {};
  return {
    maxEvents: positiveEmulatorInteger(events.maxEvents, DEFAULT_MAX_EMULATOR_EVENTS),
    maxEventBytes: positiveEmulatorInteger(events.maxEventBytes, DEFAULT_MAX_EMULATOR_EVENT_BYTES),
    maxOutputBytes: positiveEmulatorInteger(events.maxOutputBytes, DEFAULT_MAX_EMULATOR_OUTPUT_BYTES),
  };
}

function emulatorOutputTruncatedPayload(reason) {
  return Object.freeze({ truncated: true, reason, engineResultOmitted: true });
}

// Iterative, early-exit byte/depth estimate over engine-owned data. It never
// recurses (so a deep linked graph cannot overflow the JS stack) and stops the
// moment the estimate cannot fit, so it never performs work proportional to a
// hostile oversized result. Returns true when `value` is safe to clone/store.
function emulatorOutputWithinBudget(value, maxBytes) {
  const stack = [[value, 0]];
  const seen = new WeakSet();
  let charged = 0;
  let visited = 0;
  const add = (amount) => {
    if (!Number.isSafeInteger(amount) || amount < 0 || charged > maxBytes - amount) return false;
    charged += amount;
    return true;
  };
  while (stack.length) {
    const [current, depth] = stack.pop();
    if (depth > MAX_OUTPUT_ADMISSION_DEPTH) return false;
    if (++visited > MAX_OUTPUT_ADMISSION_NODES) return false;
    if (current === null || current === undefined) { if (!add(4)) return false; continue; }
    const type = typeof current;
    if (type === 'string') {
      if (!add(2)) return false;
      if (current.length > maxBytes - charged) return false; // UTF-8 bytes >= UTF-16 code units
      if (!add(UTF8_OUTPUT_ENCODER.encode(current).byteLength)) return false;
      continue;
    }
    if (type === 'number') { if (!add(1)) return false; continue; }
    if (type === 'bigint') { if (!add(current.toString().length + 1)) return false; continue; }
    if (type === 'boolean') { if (!add(5)) return false; continue; }
    if (type !== 'object') return false;
    if (seen.has(current)) return false;
    seen.add(current);
    if (current instanceof Date) { if (!add(24)) return false; continue; }
    if (current instanceof ArrayBuffer) { if (!add(current.byteLength + 16)) return false; continue; }
    if (ArrayBuffer.isView(current)) { if (!add(current.byteLength + 16)) return false; continue; }
    if (Array.isArray(current)) {
      if (!add(2)) return false;
      if (current.length > maxBytes - charged) return false;
      for (let index = current.length - 1; index >= 0; index -= 1) stack.push([current[index], depth + 1]);
      continue;
    }
    const proto = Object.getPrototypeOf(current);
    if (proto !== Object.prototype && proto !== null) return false;
    if (!add(2)) return false;
    for (const key in current) {
      if (!Object.hasOwn(current, key)) continue;
      if (!add(key.length + 3)) return false;
      stack.push([current[key], depth + 1]);
    }
  }
  return true;
}

function terminationAlias(raw) {
  switch (raw) {
    case 'limit': return 'timeout';
    case 'cancel': return 'cancelled';
    case 'crash':
    case 'oob':
    case 'unmapped': return 'fault';
    case 'complete':
    case 'success': return 'return';
    default: return null;
  }
}

function isSharedArrayBuffer(value) {
  return typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer;
}

// A replay recording is a trust artifact: once published/frozen and admitted
// for replay it must not share a data block with any caller- or engine-owned
// buffer. Native structuredClone() rewraps SharedArrayBuffer (and SAB-backed
// views) around the SAME shared block, so structuredClone alone is not proof
// of storage detachment (#8950). This single post-pass neutralizes every shared
// leaf in an already-cloned graph, replacing it with a private, non-shared copy,
// while preserving cycles, repeated references and Map/Set structure. It runs on
// the clone only, so it never consumes a source-side accessor a second time.
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_KIND = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, Symbol.toStringTag).get;
const TYPED_ARRAY_TYPES = new Map([
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
  Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array,
  BigUint64Array, globalThis.Float16Array,
].filter((type) => typeof type === 'function').map((type) => [type.name, type]));

function isSharedBackedLeaf(value) {
  if (value == null || typeof value !== 'object') return false;
  if (isSharedArrayBuffer(value)) return true;
  return ArrayBuffer.isView(value) && isSharedArrayBuffer(value.buffer);
}

function privateBytesFrom(source, byteOffset, byteLength) {
  const buffer = new ArrayBuffer(byteLength);
  if (byteLength > 0) new Uint8Array(buffer).set(new Uint8Array(source, byteOffset, byteLength));
  return buffer;
}

function detachSharedLeaf(value) {
  if (isSharedArrayBuffer(value)) return privateBytesFrom(value, 0, value.byteLength);
  const kind = TYPED_ARRAY_KIND.call(value);
  const detached = privateBytesFrom(value.buffer, value.byteOffset, value.byteLength);
  if (!kind) return new DataView(detached);
  return new (TYPED_ARRAY_TYPES.get(kind))(detached, 0, value.length);
}

function detachSharedStorage(root) {
  if (isSharedBackedLeaf(root)) return detachSharedLeaf(root);
  if (root == null || typeof root !== 'object') return root;
  const seen = new WeakSet();
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (node == null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const child = node[i];
        if (isSharedBackedLeaf(child)) node[i] = detachSharedLeaf(child);
        else stack.push(child);
      }
    } else if (node instanceof Map) {
      const keyEdits = [];
      for (const [key, value] of node) {
        if (isSharedBackedLeaf(key)) {
          keyEdits.push([key, detachSharedLeaf(key), isSharedBackedLeaf(value) ? detachSharedLeaf(value) : value]);
          stack.push(keyEdits[keyEdits.length - 1][2]);
        } else if (isSharedBackedLeaf(value)) {
          node.set(key, detachSharedLeaf(value));
        } else {
          stack.push(value);
        }
        stack.push(key);
      }
      for (const [oldKey, newKey, value] of keyEdits) {
        node.delete(oldKey);
        node.set(newKey, value);
      }
    } else if (node instanceof Set) {
      const edits = [];
      for (const member of node) {
        if (isSharedBackedLeaf(member)) edits.push([member, detachSharedLeaf(member)]);
        else stack.push(member);
      }
      for (const [oldMember, newMember] of edits) {
        node.delete(oldMember);
        node.add(newMember);
      }
    } else {
      for (const [key, value] of Object.entries(node)) {
        if (isSharedBackedLeaf(value)) node[key] = detachSharedLeaf(value);
        else stack.push(value);
      }
    }
  }
  return root;
}

function ownedClone(value) {
  if (typeof value === 'function' || typeof value === 'symbol') throw new TypeError('value is not replay-recordable');
  if (typeof structuredClone === 'function') return detachSharedStorage(structuredClone(value));
  if (value == null || typeof value !== 'object') return value;
  if (isSharedArrayBuffer(value)) return privateBytesFrom(value, 0, value.byteLength);
  if (Array.isArray(value)) return value.map(ownedClone);
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) return new value.constructor(value);
  if (value instanceof Date) return new Date(value.getTime());
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(out, key, { value: ownedClone(item), enumerable: true, configurable: true, writable: true });
  }
  return out;
}

function recordableClone(value) {
  try {
    return ownedClone(value);
  } catch (error) {
    throw new DebugAdapterError('emulator-replay-options-invalid', `replay options are not recordable: ${String(error?.message || error)}`);
  }
}

function replayRecordingClone(value) {
  let clone;
  try {
    clone = ownedClone(value);
  } catch (error) {
    throw new DebugAdapterError('emulator-replay-recording-invalid', `emulator replay recording is not recordable: ${String(error?.message || error)}`);
  }
  if (!clone || typeof clone !== 'object' || Array.isArray(clone)) {
    throw new DebugAdapterError('emulator-replay-recording-invalid', 'emulator replay recording must be an object');
  }
  return clone;
}

function replaySourceIdentity(session, engineDescriptor) {
  return deepFreeze({
    schemaVersion: REPLAY_SOURCE_SCHEMA,
    binaryId: session.target.primaryBinaryId,
    sliceId: session.target.primarySliceId,
    targetArchitecture: session.target.architecture,
    runtimeSessionId: session.runtimeSessionId,
    providerId: session.providerId,
    providerVersion: session.providerVersion,
    engine: engineDescriptor,
  });
}

function replayIdentityMissing(message) {
  return new DebugAdapterError('emulator-replay-identity-missing', message);
}

function replayIdentityMismatch(field, source, current) {
  return new DebugAdapterError(
    'emulator-replay-identity-mismatch',
    `emulator replay ${field} identity does not match the current runtime session`,
    { field, source, current },
  );
}

function assertReplaySourceIdentity(source, current) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw replayIdentityMissing('emulator replay recording is missing source identity');
  }
  if (source.schemaVersion !== REPLAY_SOURCE_SCHEMA) {
    throw replayIdentityMissing('emulator replay recording has no supported source identity schema');
  }
  for (const field of ['binaryId', 'providerId', 'providerVersion', 'runtimeSessionId']) {
    if (typeof source[field] !== 'string' || !source[field].trim()) {
      throw replayIdentityMissing(`emulator replay recording is missing ${field}`);
    }
  }
  for (const field of ['binaryId', 'sliceId', 'targetArchitecture', 'providerId', 'providerVersion']) {
    if (source[field] !== current[field]) {
      throw replayIdentityMismatch(field, source[field] ?? null, current[field] ?? null);
    }
  }
  if (!source.engine || typeof source.engine !== 'object' || Array.isArray(source.engine)) {
    throw replayIdentityMissing('emulator replay recording is missing engine identity');
  }
  let sourceEngine;
  let currentEngine;
  try {
    sourceEngine = stableStringify({ value: source.engine, typeWitness: lossyTypeWitness(source.engine) });
    currentEngine = stableStringify({ value: current.engine, typeWitness: lossyTypeWitness(current.engine) });
  } catch {
    throw new DebugAdapterError('emulator-replay-identity-invalid', 'emulator replay engine identity is not canonicalizable');
  }
  if (sourceEngine !== currentEngine) {
    throw replayIdentityMismatch('engine', sourceEngine, currentEngine);
  }
}

function terminationOf(result = {}) {
  const value = result.termination ?? result.stop?.kind ?? result.status ?? 'paused';
  if (typeof value !== 'string') return 'exception';
  const raw = value.trim().toLowerCase();
  if (TERMINATIONS.includes(raw)) return raw;
  return terminationAlias(raw) ?? 'exception';
}

function completenessFor(termination) {
  if (termination === 'unsupported') return 'unsupported';
  if (termination === 'timeout' || termination === 'cancelled' || termination === 'exception') return 'truncated';
  return 'bounded';
}

function invalidExternalSignal() {
  return new DebugAdapterError('invalid-signal', 'signal must be AbortSignal-compatible');
}

function externalSignalAuthority(value) {
  if (value == null) return null;
  if (typeof value !== 'object' && typeof value !== 'function') throw invalidExternalSignal();
  let addEventListener;
  let removeEventListener;
  let aborted;
  try {
    addEventListener = value.addEventListener;
    removeEventListener = value.removeEventListener;
    aborted = value.aborted;
  } catch {
    throw invalidExternalSignal();
  }
  if (
    typeof aborted !== 'boolean'
    || typeof addEventListener !== 'function'
    || typeof removeEventListener !== 'function'
  ) throw invalidExternalSignal();
  return { signal: value, addEventListener, removeEventListener, aborted };
}

function currentSignalAborted(authority) {
  let aborted;
  try { aborted = authority.signal.aborted; }
  catch { throw invalidExternalSignal(); }
  if (typeof aborted !== 'boolean') throw invalidExternalSignal();
  return aborted;
}

function detachExternalSignal(authority, listener) {
  try {
    Reflect.apply(authority.removeEventListener, authority.signal, ['abort', listener]);
  } catch {
    // Caller-owned listener cleanup is best-effort and must not mask the run
    // result or prevent release of the provider-owned session controller.
  }
}

function engineText(value, fallback, code) {
  const resolved = value ?? fallback;
  if (typeof resolved !== 'string' || !resolved.trim()) {
    throw new DebugAdapterError(code, code === 'emulator-engine-id-invalid'
      ? 'emulator engine id must be a non-empty string'
      : 'emulator engine version must be a non-empty string');
  }
  return resolved;
}

function deterministicFlag(value) {
  // Determinism is a positive capability: an engine that never declared it is
  // unknown, not deterministic, and must not gain the replay capability (#5983).
  if (value == null) return false;
  if (typeof value !== 'boolean') throw new DebugAdapterError('emulator-deterministic-invalid', 'emulator deterministic flag must be a boolean');
  return value;
}

function fallbackStreamId(runOccurrence, sourceStreamId = null) {
  const sourcePart = sourceStreamId == null ? '' : `:source:${sourceStreamId}`;
  return `emulator:run:${runOccurrence}${sourcePart}`;
}

function eventIdentity(source, index, runOccurrence) {
  const providerEventId = source.providerEventId ?? source.id;
  const hasProviderEventId = providerEventId != null;
  const hasExplicitStreamSequence = source.streamId != null && source.sequence != null;
  // Provider event IDs are already the engine's stable identity. Keep the
  // historical fallback stream when no stream was supplied so adding a run
  // namespace cannot change the digest for providerEventId-only events.
  let streamId = source.streamId ?? (hasProviderEventId ? 'emulator' : fallbackStreamId(runOccurrence));
  // A complete engine-supplied stream/sequence pair (or provider event ID)
  // owns its identity. When either half is absent, the provider's generated
  // fallback must include this run occurrence (#5929).
  if (!hasProviderEventId && !hasExplicitStreamSequence && source.streamId != null) {
    streamId = typeof source.streamId === 'string' && source.streamId.trim()
      ? fallbackStreamId(runOccurrence, source.streamId)
      : source.streamId;
  }
  return {
    streamId,
    sequence: source.sequence ?? index,
    providerEventId,
  };
}

function normalizeEngineDescriptor(engine, options) {
  const source = typeof engine?.descriptor === 'function' ? engine.descriptor() : {};
  return deepFreeze({
    id: engineText(options.engineId ?? source.id ?? engine?.id, 'emulator', 'emulator-engine-id-invalid'),
    version: engineText(options.engineVersion ?? source.version ?? engine?.version, 'unknown', 'emulator-engine-version-invalid'),
    architecture: options.architecture ?? source.architecture ?? null,
    environment: options.environment ?? source.environment ?? 'unknown',
    deterministic: deterministicFlag(options.deterministic ?? source.deterministic ?? engine?.deterministic),
  });
}

// #8859 — one tagged outcome shape ({kind:'aborted'|'completed'|'failed'}) for
// every bounded operation. The raw abort sentinel must never leak to callers:
// `launch.kind === undefined` used to fall through into the resume stage. The
// register hook receives a record whose `late` flag is set synchronously when
// the signal aborts, so a signal-ignoring engine that settles `completed` after
// the provider already published a cancellation result is detectable without
// racing the settlement handler against the abort event.
async function boundedEngineOperation(operation, signal, registerSettlement = null) {
  const record = { settlement: null, late: signal.aborted === true, hold: null };
  let onAbort;
  const aborted = new Promise((resolve) => {
    onAbort = () => { record.late = true; resolve(ABORTED_EXECUTION); };
    if (signal.aborted) resolve(ABORTED_EXECUTION);
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  // Observe both outcomes explicitly. A signal-ignoring engine may settle
  // after the provider has already returned its bounded cancellation result;
  // attaching the rejection branch here prevents that late failure from
  // becoming an unhandled rejection (#4385).
  const execution = Promise.resolve()
    .then(() => signal.aborted ? ABORTED_EXECUTION : operation())
    .then(
      (value) => value === ABORTED_EXECUTION ? { kind: 'aborted' } : { kind: 'completed', value },
      (error) => ({ kind: 'failed', error }),
    );
  record.settlement = execution;
  if (registerSettlement) registerSettlement(record);
  try {
    const outcome = await Promise.race([execution, aborted]);
    return outcome === ABORTED_EXECUTION ? { kind: 'aborted' } : outcome;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export class EmulatorProvider {
  constructor(engine, options = {}) {
    if (!engine || (typeof engine.execute !== 'function' && (typeof engine.launch !== 'function' || typeof engine.resume !== 'function'))) {
      throw new DebugAdapterError('emulator-engine-required', 'EmulatorProvider requires execute() or launch()+resume()');
    }
    this.engine = engine;
    this.options = options;
    this.engineDescriptor = normalizeEngineDescriptor(engine, options);
    this.activeSession = null;
    // #8859 — every unsettled engine operation is tracked, so registering a
    // later stage can never silently drop an older signal-ignoring one. A late
    // `completed` settlement of an aborted operation taints the engine target
    // until an authoritative reset.
    this.pendingEngineOperations = new Set();
    this.engineTainted = false;
    this.quarantinedSession = null;
    this._descriptor = createRuntimeProviderDescriptor({
      id: options.id ?? `emulator:${this.engineDescriptor.id}`,
      version: options.version ?? '1',
      kind: 'emulator',
      facets: ['emulator'],
      capabilities: {
        execute: true,
        replay: this.engineDescriptor.deterministic === true,
        syntheticEvidence: true,
      },
    });
  }

  descriptor() { return this._descriptor; }

  _registerEngineOperation(record) {
    this.pendingEngineOperations.add(record);
    const settle = (outcome) => this._settleEngineOperation(record, outcome);
    record.settlement.then(settle, () => settle({ kind: 'failed' }));
  }

  _settleEngineOperation(record, outcome) {
    if (!this.pendingEngineOperations.delete(record)) return;
    const hold = record.hold;
    // Taint only applies to an operation whose run already published its
    // bounded cancellation evidence (#8859). A stale-epoch rejection never
    // published anything: the epoch change itself is the authoritative
    // generation boundary (#5878), so no quarantine is warranted there.
    if (!hold) return;
    // A cancelled bounded operation that later settles with a real completion
    // mutated the target after the provider already published its
    // cancellation evidence. Promise settlement alone is not proof the target
    // matches that evidence, so the engine authority is tainted (#8859). A
    // cooperative stop settles 'aborted'/'failed' instead and recovers
    // normally.
    if (record.late && outcome && outcome.kind === 'completed') {
      hold.tainted = true;
      this.engineTainted = true;
    }
    hold.remaining -= 1;
    if (hold.remaining > 0) return;
    const { session, epoch } = hold;
    if (this.activeSession !== session || session.closed || session.state !== 'running' || session.epoch !== epoch) return;
    if (hold.tainted) {
      this.quarantinedSession = session;
      session.setState('degraded');
    } else {
      session.setState('ready');
    }
  }

  _holdSessionUntilEngineSettles(session, epoch) {
    const outstanding = [...this.pendingEngineOperations].filter((record) => !record.hold);
    if (!outstanding.length) return false;
    const hold = { session, epoch, remaining: 0, tainted: false };
    for (const record of outstanding) {
      record.hold = hold;
      hold.remaining += 1;
    }
    session.setState('running');
    return true;
  }

  _assertEngineAvailable() {
    if (this.pendingEngineOperations.size) {
      throw new DebugAdapterError('emulator-engine-busy', 'emulator engine still has an unsettled operation from a prior run');
    }
    if (this.engineTainted) {
      throw new DebugAdapterError('emulator-engine-quarantined', 'emulator target state authority is quarantined after a cancelled operation completed late; resetEngineAuthority() is required before reuse');
    }
  }

  // #8859 — authoritative recovery boundary for a tainted engine target. All
  // engine operations must already be settled. When the engine offers its own
  // reset/resync hook it is invoked first; otherwise this call is the host's
  // explicit assertion that target safety was re-established out of band (new
  // generation, relaunch, or trusted reconciliation), and the stale late
  // completion is then never trusted as current state again.
  async resetEngineAuthority() {
    if (this.pendingEngineOperations.size) {
      throw new DebugAdapterError('emulator-engine-busy', 'emulator engine still has an unsettled operation from a prior run');
    }
    if (typeof this.engine.reset === 'function') await this.engine.reset();
    this.engineTainted = false;
    const session = this.quarantinedSession;
    this.quarantinedSession = null;
    if (session && this.activeSession === session && !session.closed && session.state === 'degraded') {
      session.setState('ready');
    }
    return true;
  }

  async openSession(request = {}, options = {}) {
    if (this.activeSession && !this.activeSession.closed) throw new DebugAdapterError('runtime-session-active', 'emulator provider already has an open session');
    this._assertEngineAvailable();
    let session;
    let connectedBySession = false;
    session = new RuntimeProviderSession({
      provider: this,
      request,
      close: async () => {
        try {
          if (connectedBySession && typeof this.engine.disconnect === 'function') await this.engine.disconnect();
        } finally {
          if (this.activeSession === session) this.activeSession = null;
        }
      },
    });
    // Claim provider ownership before the first await. A second open must not
    // race through while this session is still connecting.
    this.activeSession = session;
    try {
      if (options.connect !== false && typeof this.engine.connect === 'function') {
        connectedBySession = true;
        await this.engine.connect(options.connectOptions || {});
      }
    } catch (error) {
      session.setState('failed');
      try { await session.close(); } catch {}
      throw error;
    }
    const evidence = new RuntimeEvidenceBridge();
    const sourceIdentity = replaySourceIdentity(session, this.engineDescriptor);
    let lastRun = null;
    let activeRun = null;
    let nextRunOccurrence = 0;

    const run = async (input = {}, runOptions = {}) => {
      if (activeRun) throw new DebugAdapterError('already-running', 'emulator session already has an active run');
      this._assertEngineAvailable();
      const externalSignal = externalSignalAuthority(runOptions.signal);
      const runToken = {};
      activeRun = runToken;
      try {
      const maxSteps = boundedInteger(runOptions.maxSteps, 20000, 1, 1000000, 'maxSteps');
      const timeoutMs = boundedInteger(runOptions.timeoutMs, 2000, 10, 60000, 'timeoutMs');
      const { signal: _nonReplayableSignal, ...replayableRunOptions } = runOptions;
      const replayOptions = { ...replayableRunOptions, maxSteps, timeoutMs };
      // Snapshot replay-effective options before engine execution. A callback,
      // symbol, Proxy, or other non-cloneable option must fail closed before
      // the engine can succeed and only then make run() throw while recording.
      const recordedOptions = recordableClone(replayOptions);
      const runOccurrence = ++nextRunOccurrence;
      const controller = session.controller();
      // The run's identity is fixed at start: a late completion (engine that
      // ignored the abort) must never be re-labelled as the current epoch's
      // normal observation (#5878).
      const startedEpoch = session.epoch;
      let externalAbort = null;
      let externalCancelled = false;
      let externalListenerTouched = false;
      if (externalSignal) {
        externalAbort = () => {
          externalCancelled = true;
          if (!controller.signal.aborted) controller.abort('cancelled');
        };
        try {
          if (externalSignal.aborted) externalAbort();
          else {
            // Mark before invoking caller-owned code: addEventListener may throw
            // after partially installing the listener, so cleanup must still
            // attempt a detach before the controller is released (#4331).
            externalListenerTouched = true;
            Reflect.apply(externalSignal.addEventListener, externalSignal.signal, ['abort', externalAbort, { once: true }]);
            if (currentSignalAborted(externalSignal)) externalAbort();
          }
        } catch (error) {
          if (externalListenerTouched) detachExternalSignal(externalSignal, externalAbort);
          session.releaseController(controller);
          if (error instanceof DebugAdapterError && error.code === 'invalid-signal') throw error;
          throw invalidExternalSignal();
        }
      }
      let timeoutTriggered = false;
      let timer = null;
      if (!controller.signal.aborted) {
        timer = setTimeout(() => {
          if (controller.signal.aborted) return;
          timeoutTriggered = true;
          controller.abort('timeout');
        }, timeoutMs);
      }
      session.setState('running');
      let raw;
      let abortTermination = null;
      try {
        if (controller.signal.aborted) raw = { stop: { kind: timeoutTriggered ? 'timeout' : 'cancelled' } };
        else if (typeof this.engine.execute === 'function') {
          const outcome = await boundedEngineOperation(
            () => this.engine.execute(input, { ...replayOptions, signal: controller.signal }),
            controller.signal,
            (record) => this._registerEngineOperation(record),
          );
          if (outcome.kind === 'aborted') raw = { stop: { kind: timeoutTriggered ? 'timeout' : 'cancelled' } };
          else if (outcome.kind === 'failed') throw outcome.error;
          else raw = outcome.value;
        }
        else {
          const launch = await boundedEngineOperation(
            () => this.engine.launch(input, { signal: controller.signal }),
            controller.signal,
            (record) => this._registerEngineOperation(record),
          );
          if (launch.kind === 'aborted') raw = { stop: { kind: timeoutTriggered ? 'timeout' : 'cancelled' } };
          else if (launch.kind === 'failed') throw launch.error;
          else {
            const resume = await boundedEngineOperation(
              () => this.engine.resume({ ...replayOptions, signal: controller.signal }),
              controller.signal,
              (record) => this._registerEngineOperation(record),
            );
            if (resume.kind === 'aborted') raw = { stop: { kind: timeoutTriggered ? 'timeout' : 'cancelled' } };
            else if (resume.kind === 'failed') throw resume.error;
            else raw = resume.value;
          }
        }
      } catch (error) {
        if (controller.signal.aborted) raw = { stop: { kind: timeoutTriggered ? 'timeout' : 'cancelled' }, error: String(error?.message || error) };
        else raw = { stop: { kind: 'exception' }, error: String(error?.message || error) };
      } finally {
        if (timeoutTriggered) abortTermination = 'timeout';
        else if (externalCancelled || controller.signal.aborted) abortTermination = 'cancelled';
        if (timer) clearTimeout(timer);
        try {
          if (externalSignal && externalAbort && externalListenerTouched) detachExternalSignal(externalSignal, externalAbort);
        } finally {
          session.releaseController(controller);
        }
      }

      const termination = abortTermination ?? terminationOf(raw || {});
      let completeness = completenessFor(termination);
      if (session.closed || session.state === 'closing') {
        throw new DebugAdapterError('runtime-session-stale', 'emulator run completed after its runtime session began closing', {
          termination,
          completeness,
        });
      }
      // Fail closed on epoch change: events/evidence derived from a stale
      // execution belong to the dead epoch and must not enter the new epoch's
      // stream, session state, or evidence bridge (#5878).
      if (session.epoch !== startedEpoch) {
        throw new DebugAdapterError('runtime-session-stale', 'emulator run completed after its runtime epoch changed', {
          startedEpoch,
          currentEpoch: session.epoch,
          termination,
          completeness,
        });
      }
      const eventSource = raw?.events != null ? raw.events : raw?.trace?.events;
      if (eventSource != null && !Array.isArray(eventSource)) {
        session.setState('degraded');
        throw new DebugAdapterError('emulator-invalid-events', 'emulator engine events must be an array');
      }
      const sourceEvents = eventSource ?? [];
      const waitForEngine = (termination === 'timeout' || termination === 'cancelled')
        && this._holdSessionUntilEngineSettles(session, startedEpoch);
      if (!waitForEngine) {
        session.setState(termination === 'paused' ? 'paused' : termination === 'exception' ? 'degraded' : 'ready');
      }
      const eventAuthority = resolveEmulatorEventAuthority(this.options, runOptions);
      const events = [];
      let engineEventDropped = 0;
      let eventBudgetExhausted = false;
      let remainingEventBytes = eventAuthority.maxEventBytes;
      for (let index = 0; index < sourceEvents.length; index += 1) {
        if (events.length >= eventAuthority.maxEvents) {
          engineEventDropped = sourceEvents.length - index;
          eventBudgetExhausted = true;
          break;
        }
        const source = sourceEvents[index];
        if (!source || typeof source !== 'object' || Array.isArray(source)) {
          throw new Error(`emulator-provider: sourceEvents[${index}] must be a non-null object`);
        }
        const identity = eventIdentity(source, index, runOccurrence);
        const kind = source.kind ?? source.type ?? 'emulator-checkpoint';
        const sourceCompleteness = source.completeness;
        const eventCompleteness = conservativeCompleteness(
          completeness,
          sourceCompleteness,
          kind === 'gap' || kind === 'dropped-events' ? 'truncated' : null,
        );
        let event;
        try {
          event = createRuntimeEvent({
            runtimeSessionId: session.runtimeSessionId,
            providerId: session.providerId,
            providerVersion: session.providerVersion,
            sessionEpoch: session.epoch,
            streamId: identity.streamId,
            sequence: identity.sequence,
            providerEventId: identity.providerEventId,
            timestamp: source.timestamp,
            processKey: session.target.processKey,
            moduleBindingKey: source.moduleBindingKey,
            moduleGeneration: source.moduleGeneration,
            kind,
            payload: source.payload ?? source,
            observationMode: 'synthetic',
            completeness: eventCompleteness,
            interventionIds: source.interventionIds,
          }, { maxBytes: remainingEventBytes });
        } catch (error) {
          if (error?.code !== 'runtime-event-resource-limit') throw error;
          // The remaining aggregate budget cannot admit this engine event, so
          // stop before mapping the rest: this event and every later one are
          // reported as dropped/truncated instead of crashing the host.
          engineEventDropped = sourceEvents.length - index;
          eventBudgetExhausted = true;
          break;
        }
        events.push(event);
        remainingEventBytes -= UTF8_OUTPUT_ENCODER.encode(stableStringify(event)).byteLength;
        if (remainingEventBytes <= 0) {
          const rest = sourceEvents.length - (index + 1);
          if (rest > 0) { engineEventDropped = rest; eventBudgetExhausted = true; }
          break;
        }
      }
      if (!events.length) {
        // Bound the fallback checkpoint too: an oversized or deeply nested raw
        // engine result embedded here must not bypass the event admission.
        const rawWithinFallbackBudget = emulatorOutputWithinBudget({ termination, result: raw ?? null, engine: this.engineDescriptor }, eventAuthority.maxEventBytes);
        let fallbackPayload = rawWithinFallbackBudget
          ? { termination, result: raw ?? null, engine: this.engineDescriptor }
          : { termination, ...emulatorOutputTruncatedPayload('emulator-event-output-budget'), engine: { id: this.engineDescriptor.id, version: this.engineDescriptor.version } };
        try {
          events.push(createRuntimeEvent({
            runtimeSessionId: session.runtimeSessionId,
            providerId: session.providerId,
            providerVersion: session.providerVersion,
            sessionEpoch: session.epoch,
            streamId: fallbackStreamId(runOccurrence),
            sequence: 0,
            processKey: session.target.processKey,
            kind: 'emulator-checkpoint',
            payload: fallbackPayload,
            observationMode: 'synthetic',
            completeness: rawWithinFallbackBudget ? completeness : conservativeCompleteness(completeness, 'truncated'),
          }, { maxBytes: eventAuthority.maxEventBytes }));
        } catch (error) {
          if (error?.code !== 'runtime-event-resource-limit') throw error;
          events.push(createRuntimeEvent({
            runtimeSessionId: session.runtimeSessionId,
            providerId: session.providerId,
            providerVersion: session.providerVersion,
            sessionEpoch: session.epoch,
            streamId: fallbackStreamId(runOccurrence),
            sequence: 0,
            processKey: session.target.processKey,
            kind: 'emulator-checkpoint',
            payload: { termination, ...emulatorOutputTruncatedPayload('emulator-event-output-budget'), engine: { id: this.engineDescriptor.id, version: this.engineDescriptor.version } },
            observationMode: 'synthetic',
            completeness: 'truncated',
          }, { maxBytes: eventAuthority.maxEventBytes }));
        }
      }
      if (eventBudgetExhausted) {
        // Represent the drop as a first-class truncated event so completeness can
        // never claim stronger than the weakest admitted observation.
        events.push(createRuntimeEvent({
          runtimeSessionId: session.runtimeSessionId,
          providerId: session.providerId,
          providerVersion: session.providerVersion,
          sessionEpoch: session.epoch,
          streamId: fallbackStreamId(runOccurrence),
          sequence: events.length,
          processKey: session.target.processKey,
          kind: 'dropped-events',
          payload: { dropped: engineEventDropped, reason: 'emulator-event-output-budget' },
          observationMode: 'synthetic',
          completeness: 'truncated',
        }));
      }
      for (const event of events) completeness = conservativeCompleteness(completeness, event.completeness);
      const batch = createRuntimeEventBatch({
        runtimeSessionId: session.runtimeSessionId,
        providerId: session.providerId,
        sessionEpoch: session.epoch,
        events,
        completeness,
        dropped: engineEventDropped,
      });
      const resolution = runOptions.resolution ?? null;
      const evidenceNodes = events.map((event) => evidence.eventToEvidence(event, resolution, { binaryId: request.binaryId ?? request.binaryHash ?? null, semanticKind: 'emulator-observation' }));
      // #8850 — bound the retained raw output snapshot before cloning/freezing it,
      // so a huge non-event field cannot bypass the event budget through recording.raw.
      const outputWithinBudget = emulatorOutputWithinBudget(raw ?? null, eventAuthority.maxOutputBytes);
      const ownedRaw = outputWithinBudget ? ownedClone(raw ?? null) : emulatorOutputTruncatedPayload('emulator-output-budget');
      lastRun = deepFreeze({ sourceIdentity, input: ownedClone(input), options: recordedOptions, termination, completeness, raw: ownedRaw, eventIds: events.map((event) => event.eventId) });
      return deepFreeze({ termination, completeness, raw: ownedClone(ownedRaw), batch, evidence: evidenceNodes, recording: lastRun });
      } finally {
        if (activeRun === runToken) activeRun = null;
      }
    };

    const emulator = Object.freeze({
      engine: this.engineDescriptor,
      run,
      replay: async (recording = null, replayOptions = {}) => {
        if (this.engineDescriptor.deterministic !== true) throw new DebugAdapterError('unsupported', 'emulator engine does not advertise deterministic replay');
        const source = recording == null ? lastRun : replayRecordingClone(recording);
        if (!source) throw new DebugAdapterError('emulator-replay-missing', 'no emulator recording is available to replay');
        assertReplaySourceIdentity(source.sourceIdentity, sourceIdentity);
        return run(source.input, { ...source.options, ...replayOptions });
      },
      evidence,
    });
    session.facets = Object.freeze({ emulator });
    session.setState('ready');
    this.activeSession = session;
    return session;
  }
}

export function createEmulatorProvider(engine, options = {}) { return new EmulatorProvider(engine, options); }
