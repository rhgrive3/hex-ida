// @ts-check
/**
 * Deterministic work budget (HEX_ROADMAP_V3 §6.1, WO-4 §4.1).
 *
 * Analysis code stops by counted work units (nodes, edges, refs, functions),
 * never by wall-clock time. The same input and the same budget give the same
 * result on a fast desktop and on a slow iPad. This module never reads a
 * clock; time may only be measured elsewhere to *report* slowness (see
 * `js/platform/slow-report.js`), never to change a result.
 *
 * ES module, no dependencies, works in browsers, workers and Node.
 *
 * Contract:
 *   new WorkBudget({ units = Infinity, maxUnits, signal = null, _parent = null })
 *     units   non-negative number (floored) or Infinity. `null`/`undefined`
 *             mean Infinity. `maxUnits` is accepted as an alias of `units`
 *             (compatibility with the WO-3 Pinpoint budget).
 *     signal  optional AbortSignal.
 *   spend(n = 1)    This budget records attempted cost. Ancestors record only
 *                   accepted charges. Throws AbortError if the signal is aborted
 *                   (checked before counting). Returns false when exhausted
 *                   (including spend(0) when already exhausted) or when used > units
 *                   (for a child: also when the parent goes over), else true.
 *                   Rejects non-finite or negative n with RangeError.
 *   trySpend(n = 1) alias of spend (WO-3 compatibility).
 *   exhausted       used >= units, or the parent is exhausted.
 *   used            units counted so far (may exceed `units` after a failed spend).
 *   remaining       max(0, min(units - used, parent.remaining)).
 *   units / limit   the cap (`limit` is a WO-3 compatibility alias).
 *   child(units)    sub-budget capped by min(units, this.remaining). Every
 *                   accepted unit the child spends is also counted here.
 *                   Shares this budget's signal. `child()` takes all of the
 *                   remaining budget.
 *   throwIfAborted()
 *   toJSON()        { units, used, exhausted }. JSON has no Infinity, so an
 *                   unlimited budget serializes `units` as null.
 *
 * UNLIMITED is a shared, frozen, unlimited budget. Because it is shared by
 * unrelated callers it never counts: its `used` stays 0, so its toJSON() is
 * the same for every caller. Children of UNLIMITED count normally.
 */

export class AbortError extends Error {
  /** @param {unknown} [reason] the AbortSignal's reason, kept for diagnostics */
  constructor(reason) {
    super('aborted');
    this.name = 'AbortError';
    this.reason = reason;
  }
}

/** Budgets that never count (only the shared UNLIMITED instance). */
const NON_COUNTING = new WeakSet();

/**
 * @param {unknown} value
 * @returns {number}
 */
function normalizeUnits(value) {
  if (value === undefined || value === null || value === Infinity) return Infinity;
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new RangeError(`WorkBudget units must be a non-negative number or Infinity, got ${String(value)}`);
  }
  return Math.floor(value);
}

/**
 * @param {unknown} n
 * @returns {number}
 */
function normalizeCost(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
    throw new RangeError(`WorkBudget.spend(n) needs a finite non-negative number, got ${String(n)}`);
  }
  return n;
}

export class WorkBudget {
  /** @type {number} */
  #units;
  /** @type {number} */
  #used = 0;
  /** @type {AbortSignal | null} */
  #signal;
  /** @type {WorkBudget | null} */
  #parent = null;

  /**
   * @param {{ units?: number | null, maxUnits?: number | null, signal?: AbortSignal | null, _parent?: WorkBudget | null }} [options]
   */
  constructor({ units, maxUnits, signal = null, _parent = null } = {}) {
    this.#units = normalizeUnits(units !== undefined ? units : maxUnits);
    if (_parent instanceof WorkBudget) {
      this.#parent = _parent;
      this.#signal = _parent.signal || signal || null;
    } else {
      this.#signal = signal || null;
    }
  }

  /** @returns {number} */
  get units() { return this.#units; }

  /** WO-3 compatibility alias of `units`. @returns {number} */
  get limit() { return this.#units; }

  /** @returns {number} */
  get used() { return this.#used; }

  /** @returns {AbortSignal | null} */
  get signal() { return this.#signal; }

  /** @returns {number} */
  get remaining() {
    const own = Math.max(0, this.#units - this.#used);
    return this.#parent ? Math.min(own, this.#parent.remaining) : own;
  }

  /** @returns {boolean} */
  get exhausted() {
    return this.#used >= this.#units || (this.#parent !== null && this.#parent.exhausted);
  }

  /**
   * Count `n` units of work.
   * @param {number} [n=1]
   * @returns {boolean} false when this budget (or an ancestor) is exhausted or over its cap
   */
  spend(n = 1) {
    const cost = normalizeCost(n);
    this.throwIfAborted();
    return this.#charge(cost);
  }

  /**
   * WO-3 compatibility alias of `spend`.
   * @param {number} [n=1]
   * @returns {boolean}
   */
  trySpend(n = 1) {
    return this.spend(n);
  }

  /**
   * @param {number} cost
   * @returns {boolean}
   */
  #charge(cost) {
    if (cost === 0) return !this.exhausted;
    // Preserve the caller's attempted usage for diagnostics, but never burn
    // a sibling's budget when this spend cannot be admitted by the chain.
    if (!NON_COUNTING.has(this)) this.#used += cost;
    if (this.#used > this.#units) return false;
    // Preflight the same arithmetic that will be committed. Subtracting
    // remaining first can wrongly reject 0.9 + 0.1 at a limit of 1.
    for (let ancestor = this.#parent; ancestor; ancestor = ancestor.#parent) {
      if (!NON_COUNTING.has(ancestor) && ancestor.#used + cost > ancestor.#units) return false;
    }
    for (let ancestor = this.#parent; ancestor; ancestor = ancestor.#parent) {
      if (!NON_COUNTING.has(ancestor)) ancestor.#used += cost;
    }
    return true;
  }

  /**
   * Sub-budget capped by min(units, this.remaining); counts into this budget.
   * @param {number | null} [units] omitted/null/Infinity = all remaining
   * @returns {WorkBudget}
   */
  child(units) {
    const cap = Math.min(normalizeUnits(units), this.remaining);
    return new WorkBudget({ units: cap, signal: this.#signal, _parent: this });
  }

  throwIfAborted() {
    const signal = this.#signal;
    if (signal && signal.aborted) throw new AbortError(signal.reason);
  }

  /** @returns {{ units: number | null, used: number, exhausted: boolean }} */
  toJSON() {
    return {
      units: Number.isFinite(this.#units) ? this.#units : null,
      used: this.#used,
      exhausted: this.exhausted,
    };
  }
}

const unlimited = new WorkBudget();
NON_COUNTING.add(unlimited);

/** Shared unlimited budget. Never counts (used stays 0), never aborts. */
export const UNLIMITED = Object.freeze(unlimited);
