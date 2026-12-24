export const RESOURCE_BUDGET_CONTRACT_VERSION = 'hex-resource-budget-v1';

const SCOPE_NAME_RE = /^[a-zA-Z0-9_\-\.]+$/;

export class BudgetExceededError extends Error {
  constructor(resource, used, limit, scope = 'root', scopePath = 'root') {
    super(`Resource budget exceeded for ${resource}: ${used} > ${limit} (scope: ${scopePath})`);
    this.name = 'BudgetExceededError';
    this.code = 'budget-exhausted';
    this.resource = resource;
    this.used = used;
    this.limit = limit;
    this.scope = scope;
    this.scopePath = scopePath;
  }
}

const DEFAULT_LIMITS = Object.freeze({
  workUnits: 100000,
  bytesRead: 64 * 1024 * 1024,
  residentBytes: 64 * 1024 * 1024,
  artifactsMaterialized: 10000,
  pagesFetched: 10000,
  queueOperations: 100000,
});

function nonNegativeSafeInteger(value, code) {
  const type = typeof value;
  if ((type !== 'number' && type !== 'bigint' && type !== 'string') || (type === 'string' && !value.trim())) {
    throw new TypeError(code);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(code);
  return n;
}

function validateLimit(value, name) {
  if (value === undefined || value === null) return undefined;
  return nonNegativeSafeInteger(value, `budget-limit-invalid:${name}`);
}

export class ResourceBudget {
  #disposed = false;

  constructor(limits = {}, { signal = null, parent = null, name = 'root' } = {}) {
    if (typeof name !== 'string' || !name || !SCOPE_NAME_RE.test(name)) {
      throw new TypeError('budget-scope-name-invalid');
    }
    this.name = name;
    this.parent = parent;
    this.scopePath = parent ? (parent.scopePath ? `${parent.scopePath}/${name}` : name) : name;
    this.signal = signal || parent?.signal || null;
    this.children = new Map();

    if (parent?.disposed) throw new DOMException('budget-scope-disposed', 'AbortError');
    if (parent?.children.has(name)) {
      throw new Error(`budget-duplicate-sibling-scope:${name}`);
    }

    const validatedLimits = Object.create(null);
    if (!parent) {
      for (const [k, v] of Object.entries(DEFAULT_LIMITS)) {
        validatedLimits[k] = v;
      }
    }
    for (const [k, v] of Object.entries(limits)) {
      const validated = validateLimit(v, k);
      if (validated !== undefined) {
        validatedLimits[k] = validated;
      }
    }
    this.limits = Object.freeze(validatedLimits);
    this.used = Object.create(null);

    if (parent) parent.children.set(name, this);
  }

  get disposed() { return this.#disposed; }

  // R2-H-01: a finished scope is detached, not refunded. core-budget-scopes
  // covers a 32 B child, reopening its name, and a stale handle that may not
  // consume the ancestor's remaining 32 B after its subtree has been closed.
  dispose() {
    if (this.#disposed) return false;
    const pending = [this];
    while (pending.length) {
      const scope = pending.pop();
      if (scope.#disposed) continue;
      scope.#disposed = true;
      for (const child of scope.children.values()) pending.push(child);
      scope.children.clear();
      const parent = scope.parent;
      scope.parent = null;
      if (parent?.children.get(scope.name) === scope) parent.children.delete(scope.name);
    }
    return true;
  }

  checkCancelled() {
    let curr = this;
    while (curr) {
      if (curr.signal?.aborted) {
        throw curr.signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      if (curr.disposed) throw new DOMException('budget-scope-disposed', 'AbortError');
      curr = curr.parent;
    }
  }

  scope(name, limits = {}) {
    return new ResourceBudget(limits, { parent: this, name });
  }

  consume(resource, amount = 1) {
    this.checkCancelled();
    const n = nonNegativeSafeInteger(amount, 'budget-consumption-invalid');

    // Preflight check across local and all ancestors
    let curr = this;
    while (curr) {
      if (curr !== this) curr.checkCancelled();
      const next = (curr.used[resource] || 0) + n;
      const limit = curr.limits[resource];
      if (limit != null && next > limit) {
        throw new BudgetExceededError(resource, next, limit, curr.name, curr.scopePath);
      }
      curr = curr.parent;
    }

    // Apply consumption atomically
    curr = this;
    while (curr) {
      curr.used[resource] = (curr.used[resource] || 0) + n;
      curr = curr.parent;
    }
    return this.used[resource];
  }

  remaining(resource) {
    if (this.#disposed) return 0;
    let rem = Infinity;
    let curr = this;
    let anyLimited = false;
    while (curr) {
      const limit = curr.limits[resource];
      if (limit != null) {
        anyLimited = true;
        const localRem = Math.max(0, limit - (curr.used[resource] || 0));
        if (localRem < rem) rem = localRem;
      }
      curr = curr.parent;
    }
    return anyLimited ? rem : Infinity;
  }

  snapshot({ recursive = false } = {}) {
    const snap = {
      contractVersion: RESOURCE_BUDGET_CONTRACT_VERSION,
      name: this.name,
      scopePath: this.scopePath,
      limits: this.limits,
      used: Object.freeze({ ...this.used }),
    };
    if (recursive) {
      // Deterministic ordering contract (#1161, #6023): child scope names are
      // validated ASCII, so code-unit comparison is a fixed total order that
      // must not drift with the host locale the way localeCompare does.
      const sortedChildren = [...this.children.values()]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((c) => c.snapshot({ recursive: true }));
      snap.children = Object.freeze(sortedChildren);
    }
    return Object.freeze(snap);
  }
}

export function createResourceBudget(limits, options) {
  return new ResourceBudget(limits, options);
}
