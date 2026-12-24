import { ResourceBudget } from '../core/budgets/index.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { stableDigest } from '../core/identity/index.js';
import { validatePluginManifest, checkManifestCompatibility, PluginCompatibilityError } from './plugin-manifest.js';

const TYPES = new Set(['format', 'architecture', 'analyzer', 'knowledgeProvider', 'signatureProvider', 'recognitionProvider', 'viewContribution', 'goalProvider']);
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_READ_CALL_BYTES = 1024 * 1024;
const DEFAULT_READ_TOTAL_BYTES = 8 * 1024 * 1024;
let budgetScopeNamespaceSequence = 0n;

function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (value instanceof Map) for (const [k, v] of value) { deepFreeze(k, seen); deepFreeze(v, seen); }
  else if (value instanceof Set) for (const v of value) deepFreeze(v, seen);
  else for (const key of Reflect.ownKeys(value)) { const desc = Object.getOwnPropertyDescriptor(value, key); if (desc && 'value' in desc) deepFreeze(desc.value, seen); }
  try { Object.freeze(value); } catch { recordFallback('plugin-api-core:catch_L16'); }
  return value;
}

function fallbackClone(value, seen = new WeakMap(), depth = 0) {
  if (value == null || typeof value !== 'object') return value;
  if (depth > 32) throw new Error('plugin context nesting exceeds safety limit');
  if (seen.has(value)) return seen.get(value);
  const dateValue = intrinsicDateValue(value);
  if (dateValue.ok) {
    const copy = new Date(dateValue.value);
    seen.set(value, copy);
    return copy;
  }
  // A snapshot must be detached: `structuredClone` and `TypedArray.prototype.slice`
  // both keep a SharedArrayBuffer's backing shared, so a plugin could still reach
  // host bytes through the "snapshot". Clone the complete backing store into a
  // fresh ordinary ArrayBuffer so view offsets and shared-view topology survive
  // while writes on either side of the boundary cannot alias the source.
  if (isSharedBuffer(value)) {
    const copy = detachSharedBuffer(value);
    seen.set(value, copy);
    return copy;
  }
  const arrayBufferLength = ordinaryArrayBufferByteLength(value);
  if (arrayBufferLength != null) {
    const copy = new ArrayBuffer(arrayBufferLength);
    new Uint8Array(copy).set(new Uint8Array(value, 0, arrayBufferLength));
    seen.set(value, copy);
    return copy;
  }
  if (ArrayBuffer.isView(value)) {
    const dataView = dataViewMeta(value);
    const typedArray = dataView == null ? typedArrayMeta(value) : null;
    const backing = dataView?.buffer ?? typedArray?.buffer ?? viewBackingBuffer(value);
    if (backing == null) throw new TypeError('plugin snapshot view backing is invalid');
    const buffer = fallbackClone(backing, seen, depth + 1);
    const copy = dataView != null
      ? new DataView(buffer, dataView.byteOffset, dataView.byteLength)
      : new typedArray.ctor(buffer, typedArray.byteOffset, typedArray.length);
    seen.set(value, copy);
    return copy;
  }
  const mapEntries = intrinsicMapEntries(value);
  if (mapEntries != null) {
    const out = new Map();
    seen.set(value, out);
    for (const [k, v] of mapEntries) out.set(fallbackClone(k, seen, depth + 1), fallbackClone(v, seen, depth + 1));
    return out;
  }
  const setValues = intrinsicSetValues(value);
  if (setValues != null) {
    const out = new Set();
    seen.set(value, out);
    for (const v of setValues) out.add(fallbackClone(v, seen, depth + 1));
    return out;
  }
  if (Array.isArray(value)) { const out = []; seen.set(value, out); for (const v of value) out.push(fallbackClone(v, seen, depth + 1)); return out; }
  const out = Object.create(null); seen.set(value, out);
  for (const [key, v] of Object.entries(value)) { if (typeof v === 'function') continue; out[key] = fallbackClone(v, seen, depth + 1); }
  return out;
}

const SHARED_ARRAY_BUFFER_CTOR = typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer : null;
const SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER = SHARED_ARRAY_BUFFER_CTOR == null
  ? null
  : Object.getOwnPropertyDescriptor(SHARED_ARRAY_BUFFER_CTOR.prototype, 'byteLength')?.get ?? null;
const ARRAY_BUFFER_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'buffer')?.get;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'byteOffset')?.get;
const TYPED_ARRAY_LENGTH_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'length')?.get;
const TYPED_ARRAY_TAG_GETTER = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, Symbol.toStringTag)?.get;
const DATA_VIEW_BUFFER_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get;
const DATA_VIEW_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')?.get;
const DATA_VIEW_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get;
const DATE_GET_TIME = Date.prototype.getTime;
const MAP_ENTRIES = Map.prototype.entries;
const SET_VALUES = Set.prototype.values;
const TYPED_ARRAY_CTORS = new Map(/** @type {ReadonlyArray<[string, Function]>} */ ([
  ['Int8Array', Int8Array], ['Uint8Array', Uint8Array], ['Uint8ClampedArray', Uint8ClampedArray],
  ['Int16Array', Int16Array], ['Uint16Array', Uint16Array], ['Int32Array', Int32Array], ['Uint32Array', Uint32Array],
  ...(typeof Float16Array === 'function' ? [['Float16Array', Float16Array]] : []),
  ['Float32Array', Float32Array], ['Float64Array', Float64Array],
  ...(typeof BigInt64Array === 'function' ? [['BigInt64Array', BigInt64Array]] : []),
  ...(typeof BigUint64Array === 'function' ? [['BigUint64Array', BigUint64Array]] : []),
]));

function isSharedBuffer(value) {
  if (typeof SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER !== 'function' || value == null || typeof value !== 'object') return false;
  try {
    SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(value);
    return true;
  } catch {
    return false;
  }
}

function ordinaryArrayBufferByteLength(value) {
  if (typeof ARRAY_BUFFER_BYTE_LENGTH_GETTER !== 'function' || value == null || typeof value !== 'object') return null;
  try { return ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(value); } catch { return null; }
}
function intrinsicDateValue(value) {
  if (value == null || typeof value !== 'object') return { ok: false, value: null };
  try { return { ok: true, value: DATE_GET_TIME.call(value) }; } catch { return { ok: false, value: null }; }
}
function intrinsicMapEntries(value) {
  if (value == null || typeof value !== 'object') return null;
  try { return MAP_ENTRIES.call(value); } catch { return null; }
}
function intrinsicSetValues(value) {
  if (value == null || typeof value !== 'object') return null;
  try { return SET_VALUES.call(value); } catch { return null; }
}
function viewBackingBuffer(value) {
  if (typeof TYPED_ARRAY_BUFFER_GETTER === 'function') {
    try { return TYPED_ARRAY_BUFFER_GETTER.call(value); } catch { recordFallback('plugin-api-core:catch_L132'); }
  }
  if (typeof DATA_VIEW_BUFFER_GETTER === 'function') {
    try { return DATA_VIEW_BUFFER_GETTER.call(value); } catch { recordFallback('plugin-api-core:catch_L135'); }
  }
  return null;
}

function typedArrayMeta(value) {
  if (typeof TYPED_ARRAY_BUFFER_GETTER !== 'function'
    || typeof TYPED_ARRAY_BYTE_OFFSET_GETTER !== 'function'
    || typeof TYPED_ARRAY_LENGTH_GETTER !== 'function'
    || typeof TYPED_ARRAY_TAG_GETTER !== 'function') return null;
  try {
    const tag = TYPED_ARRAY_TAG_GETTER.call(value);
    const ctor = TYPED_ARRAY_CTORS.get(tag);
    if (ctor == null) return null;
    return {
      buffer: TYPED_ARRAY_BUFFER_GETTER.call(value),
      byteOffset: TYPED_ARRAY_BYTE_OFFSET_GETTER.call(value),
      length: TYPED_ARRAY_LENGTH_GETTER.call(value),
      ctor,
    };
  } catch {
    return null;
  }
}
function dataViewMeta(value) {
  if (typeof DATA_VIEW_BUFFER_GETTER !== 'function'
    || typeof DATA_VIEW_BYTE_OFFSET_GETTER !== 'function'
    || typeof DATA_VIEW_BYTE_LENGTH_GETTER !== 'function') return null;
  try {
    return {
      buffer: DATA_VIEW_BUFFER_GETTER.call(value),
      byteOffset: DATA_VIEW_BYTE_OFFSET_GETTER.call(value),
      byteLength: DATA_VIEW_BYTE_LENGTH_GETTER.call(value),
    };
  } catch {
    return null;
  }
}
function detachSharedBuffer(buffer) {
  const byteLength = SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(buffer);
  const copy = new ArrayBuffer(byteLength);
  new Uint8Array(copy).set(new Uint8Array(buffer, 0, byteLength));
  return copy;
}

// Only graphs that actually contain a SharedArrayBuffer need the
// detach-preserving fallback clone; everything else keeps using the platform's
// `structuredClone` unchanged so no existing snapshot behaviour or cost shifts.
function containsSharedBuffer(root) {
  if (root == null || typeof root !== 'object') return false;
  if (SHARED_ARRAY_BUFFER_CTOR == null) return false;
  const seen = new WeakSet();
  const stack = [[root, 0]];
  const MAX_DEPTH = 64;
  while (stack.length > 0) {
    const [value, depth] = stack.pop();
    if (value == null || typeof value !== 'object') continue;
    if (isSharedBuffer(value)) return true;
    if (ArrayBuffer.isView(value)) { if (isSharedBuffer(viewBackingBuffer(value))) return true; continue; }
    if (ordinaryArrayBufferByteLength(value) != null) continue;
    if (seen.has(value)) continue;
    if (depth >= MAX_DEPTH) return true;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) stack.push([item, depth + 1]);
      continue;
    }
    const mapEntries = intrinsicMapEntries(value);
    if (mapEntries != null) {
      for (const [k, v] of mapEntries) { stack.push([k, depth + 1]); stack.push([v, depth + 1]); }
      continue;
    }
    const setValues = intrinsicSetValues(value);
    if (setValues != null) {
      for (const v of setValues) stack.push([v, depth + 1]);
      continue;
    }
    for (const key of Reflect.ownKeys(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc && 'value' in desc) stack.push([desc.value, depth + 1]);
    }
  }
  return false;
}

function safeSnapshot(value) {
  if (value == null) return null;
  let clone;
  if (typeof structuredClone === 'function' && !containsSharedBuffer(value)) {
    try { clone = structuredClone(value); } catch { clone = fallbackClone(value); }
  } else {
    clone = fallbackClone(value);
  }
  return deepFreeze(clone);
}

function makeBudgetCapability(budget) {
  if (!budget || (typeof budget !== 'object' && typeof budget !== 'function')) return undefined;
  const capability = Object.create(null);
  if (typeof budget.consume === 'function') {
    Object.defineProperty(capability, 'consume', {
      enumerable: true,
      value: (resource, amount = 1) => budget.consume(resource, amount),
    });
  }
  if (typeof budget.remaining === 'function') {
    Object.defineProperty(capability, 'remaining', {
      enumerable: true,
      value: (resource) => budget.remaining(resource),
    });
  }
  if (typeof budget.snapshot === 'function') {
    Object.defineProperty(capability, 'snapshot', {
      enumerable: true,
      value: (options) => safeSnapshot(options === undefined ? budget.snapshot() : budget.snapshot(safeSnapshot(options))),
    });
  }
  return Object.freeze(capability);
}

function withInvocationSignal(snapshot, signal) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return snapshot;
  const out = Object.create(Object.getPrototypeOf(snapshot));
  for (const key of Reflect.ownKeys(snapshot)) {
    if (key === 'signal') continue;
    const descriptor = Object.getOwnPropertyDescriptor(snapshot, key);
    if (descriptor) Object.defineProperty(out, key, descriptor);
  }
  Object.defineProperty(out, 'signal', {
    value: signal,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  return Object.freeze(out);
}

function strictPositiveInteger(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return fallback;
  return value;
}
function strictIntegerBigInt(value, message = 'integer value is invalid') {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError(message);
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || !/^[+-]?(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(text)) throw new TypeError(message);
    try {
      const neg = text[0] === '-';
      const unsigned = (text[0] === '+' || text[0] === '-') ? text.slice(1) : text;
      const mag = BigInt(unsigned);
      return neg ? -mag : mag;
    } catch {
      throw new TypeError(message);
    }
  }
  throw new TypeError(message);
}
function normalizeRanges(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const range of value) {
    try {
      const start = strictIntegerBigInt(range.start ?? range.address ?? range.vmAddr, 'plugin read range start must be an integer');
      const size = strictIntegerBigInt(range.size ?? range.length ?? 0, 'plugin read range size must be an integer');
      if (size > 0n) out.push({ start, end: start + size });
    } catch { recordFallback('plugin-api-core:catch_L305'); }
  }
  return out;
}

function makeReadCapability(context, pluginScope = null, record = null) {
  if (typeof context.read !== 'function') return undefined;
  const policy = context.pluginPolicy || context.pluginPermissions || {};
  let manifestPerm = true;
  if (record?.manifest?.permissions) {
    manifestPerm = Boolean(record.manifest.permissions.binaryRead);
  }
  const allowed = manifestPerm && (policy.binaryRead === true || policy.readBinary === true);
  const ranges = normalizeRanges(policy.readRanges || policy.ranges || context.binary?.readRanges);
  if (!manifestPerm || (!allowed && !ranges.length)) return async () => { throw new Error('plugin binary read permission denied'); };
  const perCall = strictPositiveInteger(policy.maxReadBytes, DEFAULT_READ_CALL_BYTES);
  const totalLimit = strictPositiveInteger(policy.maxTotalReadBytes, DEFAULT_READ_TOTAL_BYTES);
  let total = 0;
  return async (address, length) => {
    const at = strictIntegerBigInt(address, 'plugin read address must be an integer');
    if (typeof length !== 'number' || !Number.isSafeInteger(length)) {
      throw new TypeError('plugin read length must be an integer');
    }
    const bytes = length;
    if (bytes < 0 || bytes > perCall) throw new RangeError(`plugin read exceeds per-call limit (${perCall} bytes)`);
    if (total + bytes > totalLimit) throw new RangeError(`plugin read exceeds total budget (${totalLimit} bytes)`);
    if (ranges.length && !ranges.some((r) => at >= r.start && at + BigInt(bytes) <= r.end)) throw new RangeError('plugin read is outside permitted ranges');
    if (pluginScope && typeof pluginScope.consume === 'function') {
      pluginScope.consume('bytesRead', bytes);
    }
    total += bytes;
    const value = await context.read(at, bytes);
    return safeSnapshot(value);
  };
}

function invocationAbortError(reason) {
  const message = reason instanceof Error ? reason.message : reason == null ? 'plugin invocation aborted' : String(reason);
  const error = new Error(message || 'plugin invocation aborted');
  error.name = 'AbortError';
  error.code = 'PLUGIN_INVOCATION_ABORTED';
  error.executionMayContinue = true;
  if (reason != null) error.cause = reason;
  return error;
}

function invocationTimeoutError(timeoutMs) {
  const error = new Error(`plugin invocation timed out after ${timeoutMs}ms`);
  error.code = 'PLUGIN_INVOCATION_TIMEOUT';
  error.executionMayContinue = true;
  return error;
}

// JavaScript cannot preempt an arbitrary plugin promise on this thread. The
// invocation signal gives cooperative plugins a stop boundary; the outer
// registry lease revokes host capabilities for plugins that keep running.
// Timeout/abort results therefore disclose that arbitrary plugin code may
// still be completing after the failure has been returned.
function settleWithin(promise, timeoutMs, signal, invocationController) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); fn(value); };
    const onAbort = () => {
      const error = invocationAbortError(signal?.reason);
      if (!invocationController.signal.aborted) invocationController.abort(error);
      finish(reject, error);
    };
    const timer = setTimeout(() => {
      const error = invocationTimeoutError(timeoutMs);
      if (!invocationController.signal.aborted) invocationController.abort(error);
      finish(reject, error);
    }, timeoutMs);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    Promise.resolve(promise).then((v) => finish(resolve, v), (e) => finish(reject, e));
    if (signal?.aborted) onAbort();
  });
}

function validateContributionId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,127}$/i.test(id)) {
    throw new TypeError('plugin contribution id must be stable and non-empty');
  }
  return id;
}

const LEGACY_ANALYZER_PLUGIN_PREFIX = 'legacy.analyzer.';
const LEGACY_ANALYZER_HASHED_PLUGIN_PREFIX = 'legacy.analyzer-hash.';
const PLUGIN_ID_MAX_LENGTH = 128;

function legacyAnalyzerPluginId(id) {
  const direct = `${LEGACY_ANALYZER_PLUGIN_PREFIX}${id}`;
  if (direct.length <= PLUGIN_ID_MAX_LENGTH) return direct;

  // Keep long synthetic IDs in a disjoint namespace so no valid short legacy
  // analyzer ID can alias the bounded representation. The contribution ID
  // itself remains untouched and continues to carry the public identity.
  const digest = stableDigest(id);
  const retainedLength = PLUGIN_ID_MAX_LENGTH
    - LEGACY_ANALYZER_HASHED_PLUGIN_PREFIX.length
    - 1
    - digest.length;
  return `${LEGACY_ANALYZER_HASHED_PLUGIN_PREFIX}${id.slice(0, retainedLength)}.${digest}`;
}

export class PlatformPluginRegistry {
  #budgetScopeNamespace;
  #budgetInvocationSequence = 0n;

  constructor(options = {}) {
    this.#budgetScopeNamespace = ++budgetScopeNamespaceSequence;
    this.entries = new Map([...TYPES].map((type) => [type, new Map()]));
    this.plugins = new Map();
    this.failures = [];
    this.timeoutMs = strictPositiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  }

  registerFormat(id, contribution) { return this.#register('format', id, contribution); }
  registerArchitecture(id, contribution) { return this.#register('architecture', id, contribution); }

  registerAnalyzer(id, contribution) {
    if (!contribution || typeof contribution !== 'object') throw new TypeError('plugin contribution must be an object');
    const validId = validateContributionId(id);
    const legacyManifest = {
      id: legacyAnalyzerPluginId(validId),
      name: `Legacy analyzer ${validId}`,
      version: '1.0.0',
      apiVersion: '2.0.0',
      isLegacy: true,
      permissions: { binaryRead: true },
      supportedTargets: ['*'],
      contributions: [{
        type: 'analyzer',
        id: validId,
        contractVersion: '1.0.0',
        capabilities: [],
      }],
    };
    return this.registerPlugin(legacyManifest, { [validId]: contribution });
  }

  registerKnowledgeProvider(id, contribution) { return this.#register('knowledgeProvider', id, contribution); }
  registerSignatureProvider(id, contribution) { return this.#register('signatureProvider', id, contribution); }
  registerRecognitionProvider(id, contribution) { return this.#register('recognitionProvider', id, contribution); }
  registerViewContribution(id, contribution) { return this.#register('viewContribution', id, contribution); }
  registerGoalProvider(id, contribution) { return this.#register('goalProvider', id, contribution); }

  registerPlugin(rawManifest, implementations = {}) {
    const manifest = validatePluginManifest(rawManifest);
    checkManifestCompatibility(manifest);

    if (this.plugins.has(manifest.id)) {
      throw new Error(`plugin already registered: ${manifest.id}`);
    }

    for (const contrib of manifest.contributions) {
      if (this.entries.get(contrib.type)?.has(contrib.id)) {
        throw new Error(`plugin contribution already registered: ${contrib.type}:${contrib.id}`);
      }
      const impl = implementations[contrib.id];
      if (!impl || typeof impl !== 'object') {
        throw new TypeError(`missing implementation for contribution: ${contrib.id}`);
      }
      if (contrib.type === 'analyzer' && typeof impl.analyze !== 'function') {
        throw new TypeError(`analyzer implementation must have analyze(): ${contrib.id}`);
      }
    }

    const registered = [];
    for (const contrib of manifest.contributions) {
      const impl = implementations[contrib.id];
      const record = Object.freeze({
        id: contrib.id,
        type: contrib.type,
        contribution: Object.freeze({ ...impl }),
        pluginId: manifest.id,
        manifest,
        contractVersion: contrib.contractVersion,
        capabilities: contrib.capabilities,
      });
      this.entries.get(contrib.type).set(contrib.id, record);
      registered.push({ type: contrib.type, id: contrib.id });
    }

    const pluginRecord = Object.freeze({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      contributionIds: Object.freeze(manifest.contributions.map((c) => c.id)),
      manifest,
    });
    this.plugins.set(manifest.id, pluginRecord);

    return () => {
      for (const { type, id } of registered) {
        this.entries.get(type)?.delete(id);
      }
      this.plugins.delete(manifest.id);
    };
  }

  listPlugins() {
    return [...this.plugins.values()]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((p) => Object.freeze({
        id: p.id,
        name: p.name,
        version: p.version,
        apiVersion: p.apiVersion,
        contributionIds: p.contributionIds,
      }));
  }

  #register(type, id, contribution) {
    if (!TYPES.has(type)) throw new Error(`unsupported plugin contribution type: ${type}`);
    const key = validateContributionId(id);
    if (!contribution || typeof contribution !== 'object') throw new TypeError('plugin contribution must be an object');
    const bucket = this.entries.get(type);
    if (bucket.has(key)) throw new Error(`plugin contribution already registered: ${type}:${key}`);
    const record = Object.freeze({ id: key, type, contribution: Object.freeze({ ...contribution }) });
    bucket.set(key, record);
    return () => bucket.delete(key);
  }

  list(type) { if (!TYPES.has(type)) return []; return [...this.entries.get(type).values()]; }

  async invoke(type, id, method, context = {}, ...args) {
    const record = this.entries.get(type)?.get(id);
    if (!record) return { ok: false, error: `unknown contribution ${type}:${id}` };
    const fn = record.contribution[method];
    if (typeof fn !== 'function') return { ok: false, error: `contribution ${type}:${id} has no ${method}()` };
    const rawOptions = args.at(-1) && typeof args.at(-1) === 'object' ? args.at(-1) : {};
    const timeoutMs = strictPositiveInteger(rawOptions.timeoutMs, this.timeoutMs);
    const signal = rawOptions.signal;
    const invocationController = new AbortController();

    let pluginScope = null;
    let pluginScopeName = null;
    try {
      if (context.resourceBudget && typeof context.resourceBudget.scope === 'function') {
        const baseScopeName = `${type}.${id}.${method}`.replace(/[^a-zA-Z0-9_\-\.]/g, '_');
        this.#budgetInvocationSequence += 1n;
        pluginScopeName = `${baseScopeName}.r${this.#budgetScopeNamespace}.i${this.#budgetInvocationSequence}`;
        pluginScope = context.resourceBudget.scope(pluginScopeName);
        if (!pluginScope) throw new Error('plugin resource budget scope unavailable');
      }

      const safeContext = Object.freeze({
        binary: safeSnapshot(context.binary), capability: safeSnapshot(context.capability), project: safeSnapshot(context.project),
        read: makeReadCapability(context, pluginScope, record),
        resourceBudget: makeBudgetCapability(pluginScope || context.resourceBudget),
        reportProgress: typeof context.reportProgress === 'function' ? (...progressArgs) => context.reportProgress(...progressArgs.map((x) => safeSnapshot(x))) : undefined,
        signal: invocationController.signal,
      });
      const safeArgs = args.map((arg) => safeSnapshot(arg));
      const lastArg = args.at(-1);
      if (lastArg && typeof lastArg === 'object' && !Array.isArray(lastArg)) {
        safeArgs[safeArgs.length - 1] = withInvocationSignal(safeArgs.at(-1), invocationController.signal);
      }
      const invocation = Promise.resolve().then(() => {
        if (invocationController.signal.aborted) throw invocationController.signal.reason ?? invocationAbortError(signal?.reason);
        return fn(safeContext, ...safeArgs);
      });
      const value = await settleWithin(invocation, timeoutMs, signal, invocationController);
      return { ok: true, value: safeSnapshot(value) };
    } catch (error) {
      const failure = { type, id, method, error: error?.message || String(error), at: Date.now() };
      this.failures.push(failure); if (this.failures.length > 100) this.failures.shift();
      const timedOut = error?.code === 'PLUGIN_INVOCATION_TIMEOUT' || /timed out/i.test(failure.error);
      return {
        ok: false,
        error: failure.error,
        isolated: true,
        timeout: timedOut,
        ...(error?.executionMayContinue === true ? { executionMayContinue: true } : {}),
      };
    } finally {
      if (pluginScope instanceof ResourceBudget) pluginScope.dispose();
      else if (pluginScope && pluginScopeName && context.resourceBudget?.children instanceof Map) {
        const registered = context.resourceBudget.children.get(pluginScopeName);
        if (registered && (registered === pluginScope || registered.name === pluginScopeName)) {
          context.resourceBudget.children.delete(pluginScopeName);
        }
      }
    }
  }

  async runAnalyzers(context, options = {}) {
    const out = [];
    for (const record of this.list('analyzer')) { if (options.signal?.aborted) break; const result = await this.invoke('analyzer', record.id, 'analyze', context, options); out.push({ id: record.id, ...result }); }
    return out;
  }

  async runProviders(type, method, context = {}, options = {}) {
    if (!['knowledgeProvider', 'signatureProvider', 'recognitionProvider'].includes(type)) throw new TypeError('unsupported provider type');
    const out = [];
    for (const record of this.list(type)) { if (options.signal?.aborted) break; const result = await this.invoke(type, record.id, method, context, options); out.push({ id: record.id, ...result }); }
    return out;
  }
}

export const platformPlugins = new PlatformPluginRegistry();
export const registerFormat = (...args) => platformPlugins.registerFormat(...args);
export const registerArchitecture = (...args) => platformPlugins.registerArchitecture(...args);
export const registerAnalyzer = (...args) => platformPlugins.registerAnalyzer(...args);
export const registerKnowledgeProvider = (...args) => platformPlugins.registerKnowledgeProvider(...args);
export const registerSignatureProvider = (...args) => platformPlugins.registerSignatureProvider(...args);
export const registerRecognitionProvider = (...args) => platformPlugins.registerRecognitionProvider(...args);
export const registerViewContribution = (...args) => platformPlugins.registerViewContribution(...args);
export const registerGoalProvider = (...args) => platformPlugins.registerGoalProvider(...args);
export { PluginCompatibilityError };
