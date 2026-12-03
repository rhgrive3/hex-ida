/**
 * Deterministic work-unit budget (HEX_ROADMAP_V3 §6.1 compatible).
 * Stops analysis by deterministic work units (nodes/edges/refs) rather than
 * wall-clock time (`Date.now` / `performance.now`), ensuring identical outputs
 * across devices of different speeds.
 */
export class AbortError extends Error {
  constructor(message = 'Operation aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

export class WorkBudget {
  constructor({ units = undefined, maxUnits = undefined, signal = null } = {}) {
    const raw = units !== undefined ? units : (maxUnits !== undefined ? maxUnits : Number.MAX_SAFE_INTEGER);
    const u = Number(raw);
    this._limit = Number.isFinite(u) && u >= 0 ? Math.floor(u) : Number.MAX_SAFE_INTEGER;
    this._used = 0;
    this._signal = signal || null;
  }

  get limit() { return this._limit; }
  get used() { return this._used; }
  get remaining() { return Math.max(0, this._limit - this._used); }
  get exhausted() { return this._used >= this._limit; }

  spend(n = 1) {
    if (this._signal?.aborted) {
      const reason = this._signal.reason;
      throw reason instanceof Error ? reason : new AbortError(String(reason || 'Aborted'));
    }
    const cost = Number.isFinite(n) && n > 0 ? n : 1;
    if (this._used + cost > this._limit) {
      this._used = this._limit;
      return false;
    }
    this._used += cost;
    return true;
  }

  trySpend(n = 1) {
    return this.spend(n);
  }

  child(units) {
    const childLimit = Math.min(this.remaining, Math.max(0, Math.floor(Number(units) || 0)));
    return new WorkBudget({ units: childLimit, signal: this._signal });
  }
}
