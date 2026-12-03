/**
 * WO-4 Stage 0 (L1): Deterministic WorkBudget & AbortError.
 *
 * Replaces wall-clock cutoffs (Date.now / performance.now) with deterministic
 * work-unit budgets and cooperative AbortSignal cancellation. Never reads any clock.
 */

export class AbortError extends Error {
  constructor(reason) {
    super('aborted');
    this.name = 'AbortError';
    this.reason = reason;
  }
}

function normalizeUnits(units) {
  if (units === undefined || units === null) return Infinity;
  const n = Number(units);
  if (Number.isNaN(n) || n < 0) return 0;
  return n;
}

function normalizeSpend(n) {
  const v = Number(n);
  if (Number.isNaN(v) || v < 0) return 0;
  return v;
}

export class WorkBudget {
  constructor({ units = Infinity, signal = null, _parent = null } = {}) {
    this._units = normalizeUnits(units);
    this._used = 0;
    this._signal = _parent ? _parent._signal : (signal || null);
    this._parent = _parent || null;
  }

  throwIfAborted() {
    if (this._signal && this._signal.aborted) {
      throw new AbortError(this._signal.reason);
    }
  }

  spend(n = 1) {
    this.throwIfAborted();
    const amount = normalizeSpend(n);

    // Handle frozen UNLIMITED singleton cleanly without mutating frozen properties.
    if (Object.isFrozen(this)) {
      return this._units === Infinity ? true : amount <= this._units;
    }

    let parentOk = true;
    if (this._parent) {
      parentOk = this._parent.spend(amount);
    }

    this._used += amount;
    if (!parentOk) return false;
    return this._used <= this._units;
  }

  get units() {
    return this._units;
  }

  get used() {
    return this._used;
  }

  get exhausted() {
    if (this._parent && this._parent.exhausted) return true;
    return this._used >= this._units;
  }

  get remaining() {
    const ownRemaining = this._units === Infinity
      ? Infinity
      : Math.max(0, this._units - this._used);
    if (this._parent) {
      return Math.max(0, Math.min(ownRemaining, this._parent.remaining));
    }
    return ownRemaining;
  }

  get signal() {
    return this._signal;
  }

  child(units = Infinity) {
    const requested = normalizeUnits(units);
    const cap = Math.min(this.remaining, requested);
    return new WorkBudget({
      units: cap,
      signal: this._signal,
      _parent: this,
    });
  }

  toJSON() {
    return {
      units: this._units,
      used: this._used,
      exhausted: this.exhausted,
    };
  }
}

export const UNLIMITED = Object.freeze(new WorkBudget());
