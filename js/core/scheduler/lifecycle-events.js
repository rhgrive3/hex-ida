/** @type {Map<string, any>} */
const TYPED_ARRAY_CTORS = new Map([
  ['[object Int8Array]', Int8Array],
  ['[object Uint8Array]', Uint8Array],
  ['[object Uint8ClampedArray]', Uint8ClampedArray],
  ['[object Int16Array]', Int16Array],
  ['[object Uint16Array]', Uint16Array],
  ['[object Int32Array]', Int32Array],
  ['[object Uint32Array]', Uint32Array],
  ['[object Float32Array]', Float32Array],
  ['[object Float64Array]', Float64Array],
  ...(typeof BigInt64Array === 'function' ? [['[object BigInt64Array]', BigInt64Array]] : []),
  ...(typeof BigUint64Array === 'function' ? [['[object BigUint64Array]', BigUint64Array]] : []),
]);

function cloneEventValue(value, seen = new Map()) {
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);

  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const item of value) out.push(cloneEventValue(item, seen));
    return out;
  }
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) {
      const buffer = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
      return new DataView(buffer);
    }
    const ctor = TYPED_ARRAY_CTORS.get(Object.prototype.toString.call(value));
    const slice = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    return ctor ? new ctor(slice) : new Uint8Array(slice);
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [key, item] of value) out.set(cloneEventValue(key, seen), cloneEventValue(item, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const item of value) out.add(cloneEventValue(item, seen));
    return out;
  }

  const out = Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
  seen.set(value, out);
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(out, key, { value: cloneEventValue(item, seen), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function ownedEventValue(value) {
  if (typeof structuredClone === 'function') {
    try { return structuredClone(value); } catch { /* fall through */ }
  }
  return cloneEventValue(value);
}

function freezeEventValue(value, seen = new WeakSet()) {
  if (value == null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (value instanceof Map) {
    for (const [key, item] of value) {
      freezeEventValue(key, seen);
      freezeEventValue(item, seen);
    }
    return Object.freeze(value);
  }
  if (value instanceof Set) {
    for (const item of value) freezeEventValue(item, seen);
    return Object.freeze(value);
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  for (const item of Object.values(value)) freezeEventValue(item, seen);
  return Object.freeze(value);
}

function snapshotEventValue(value) {
  return freezeEventValue(ownedEventValue(value));
}

export function createSchedulerEventBuffer({ capacity = 128 } = {}) {
  const numericString = typeof capacity === 'string' && /^[+-]?\d+$/.test(capacity.trim());
  if (typeof capacity !== 'number' && typeof capacity !== 'bigint' && !numericString) {
    throw new RangeError("capacity must be an integer in [1, 4096]");
  }
  const cap = Number(capacity);
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > 4096) {
    throw new RangeError("capacity must be an integer in [1, 4096]");
  }
  const items = [];
  let droppedCount = 0;
  return Object.freeze({
    onEvent(event) {
      if (!event || typeof event !== 'object') throw new TypeError('event must be an object');
      const item = snapshotEventValue({ ...event, details: event.details ?? {} });
      if (items.length >= cap) {
        items.shift();
        droppedCount++;
      }
      items.push(item);
    },
    snapshot() {
      // Return a detached snapshot as well as storing one. Deep-frozen plain
      // objects/arrays reject mutation, while mutable built-ins (Map/typed
      // arrays) still cannot mutate the buffer because this graph is owned.
      return snapshotEventValue(items);
    },
    clear() {
      items.length = 0;
    },
    get size() {
      return items.length;
    },
    get dropped() {
      return droppedCount;
    },
  });
}

export const ANALYSIS_SCHEDULER_VERSION = 'hex-analysis-scheduler-v1';
export const ANALYSIS_PRIORITY = Object.freeze({ foreground: 0, current: 1, prefetch: 2, background: 3, maintenance: 4 });

export class SchedulerCycleError extends Error {
  /** @param {string[]} path */
  constructor(path) {
    super(`Artifact dependency cycle: ${path.join(' -> ')}`);
    this.name = 'SchedulerCycleError';
    this.code = 'artifact-dependency-cycle';
    this.path = path;
  }
}

export class SchedulerDependencyError extends Error {
  /**
   * @param {string} artifactId
   * @param {any} cause
   */
  constructor(artifactId, cause) {
    super(`Dependency failed for ${artifactId}: ${String(cause?.message || cause)}`);
    this.name = 'SchedulerDependencyError';
    this.code = 'artifact-dependency-failed';
    this.artifactId = artifactId;
    this.cause = cause;
  }
}

export class SchedulerDependencyIdentityError extends Error {
  /**
   * @param {string} artifactId
   * @param {unknown} expected
   * @param {unknown} actual
   */
  constructor(artifactId, expected, actual) {
    super(`Artifact dependency identity mismatch for ${artifactId}`);
    this.name = 'SchedulerDependencyIdentityError';
    this.code = 'artifact-dependency-identity-mismatch';
    this.artifactId = artifactId;
    this.expected = expected;
    this.actual = actual;
  }
}
