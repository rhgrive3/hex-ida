import { children, mapChildren, nodeCount, sourceOf, structuralKey } from '../ast/nodes.js';

export const DEFAULT_REWRITE_BUDGET = Object.freeze({
  maxIterations: 12,
  nodeBudget: 4096,
  timeBudgetMs: 18,
  maxApplications: 2048,
  maxHistoryOrigins: 512,
});

function now() { return globalThis.performance?.now ? globalThis.performance.now() : Date.now(); }

// Producer-local storage of already normalized immutable payloads, never of
// operations, source objects, currentness or proof authority. Both entry count
// and retained key/data units are bounded; oversized payloads remain ordinary
// fresh snapshots and are still subject to downstream observation limits.
function createSnapshotStorage() {
  const entries = new Map();
  let units = 0;
  return snapshot => {
    let key = '', elements = 0;
    for (const [kind, values] of Object.entries(snapshot)) {
      key += `${kind}:${values.length}:[`;
      for (const value of values) {
        if (typeof value === 'string' && value.length > 2048
            || typeof value === 'bigint' && (value >= (1n << 1024n) || value <= -(1n << 1024n))) return snapshot;
        // Length-prefix primitive text directly. JSON serialization could
        // execute an inherited toJSON hook on the encoding's own arrays.
        const text = Object.is(value, -0) ? '-0' : String(value);
        key += `${typeof value}:${text.length}:${text}`;
        elements++;
        if (key.length > 8192) return snapshot;
      }
      key += ']';
    }
    if (key.length > 8192) return snapshot;
    const prior = entries.get(key);
    if (prior) {
      entries.delete(key); entries.set(key, prior);
      return prior.snapshot;
    }
    const cost = key.length + elements * 8 + 64;
    if (cost > 131072) return snapshot;
    while (entries.size >= 512 || units + cost > 131072) {
      const oldest = entries.keys().next().value;
      units -= entries.get(oldest).cost; entries.delete(oldest);
    }
    entries.set(key, { snapshot, cost }); units += cost;
    return snapshot;
  };
}

// A historical source snapshot, not a new AST/semantic identity. Do not retain
// mutable nodes or evidence chains here: later rewrites and callers may mutate
// them, and recursively retaining proof evidence would grow the history.
function sourceSnapshot(node, cap, storage = null) {
  const { evidence, ...origins } = sourceOf(node?.source);
  let remaining = cap, truncated = false;
  const snapshot = {};
  for (const [kind, values] of Object.entries(origins)) {
    const retained = values.slice(0, remaining);
    remaining -= retained.length;
    truncated ||= retained.length !== values.length;
    snapshot[kind] = Object.freeze(retained);
  }
  const frozen = Object.freeze(snapshot);
  return { origins:storage ? storage(frozen) : frozen, truncated };
}

// Shared by real expression producers, including CFG-backed recovery passes.
// This records history only; it grants neither rewrite admission nor a binding.
export function expressionOriginHistory(before, after, maximum = 512) {
  return originHistory(before, after, maximum, null);
}

export function createExpressionOriginHistoryRecorder() {
  const storage = createSnapshotStorage();
  return (before, after, maximum = 512) => originHistory(before, after, maximum, storage);
}

function originHistory(before, after, maximum, storage) {
  const cap = Number.isSafeInteger(maximum) && maximum >= 0 ? Math.min(maximum, 512) : 512;
  const left = sourceSnapshot(before, cap, storage), right = sourceSnapshot(after, cap, storage);
  return Object.freeze({ before:left.origins, after:right.origins,
    truncated:left.truncated || right.truncated });
}

function validTimeBudgetMs(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function validWorkLimit(value, fallback) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : fallback;
}

function validateRule(rule) {
  for (const key of ['name', 'phase', 'match', 'rewrite', 'proof']) {
    if (rule?.[key] == null) throw new TypeError(`rewrite rule missing ${key}`);
  }
  if (typeof rule.match !== 'function' || typeof rule.rewrite !== 'function') throw new TypeError(`rewrite rule ${rule.name} has invalid callbacks`);
  if (rule.precondition != null && typeof rule.precondition !== 'function') throw new TypeError(`rewrite rule ${rule.name} has invalid precondition`);
  return Object.freeze({ cost: () => 0, repeatability: 'fixed-point', ...rule });
}

function buildPhaseGroups(rules) {
  const byPhase = new Map();
  for (const rule of rules) {
    let group = byPhase.get(rule.phase);
    if (!group) {
      group = [];
      byPhase.set(rule.phase, group);
    }
    group.push(rule);
  }
  const groups = [];
  for (const [phase, phaseRules] of byPhase.entries()) {
    groups.push(Object.freeze({ phase, rules: Object.freeze(phaseRules) }));
  }
  return Object.freeze(groups);
}

export class RewriteEngine {
  #snapshotStorage = createSnapshotStorage();
  #rulesSnapshot;
  #phaseGroups;

  /** @param {ReadonlyArray<Parameters<typeof validateRule>[0]>} [rules] */
  constructor(rules = [], budget = {}) {
    this.rules = rules.map(validateRule);
    this.#rulesSnapshot = this.rules;
    this.#phaseGroups = buildPhaseGroups(this.rules);
    this.budget = { ...DEFAULT_REWRITE_BUDGET, ...budget };
    this.budget.timeBudgetMs = validTimeBudgetMs(this.budget.timeBudgetMs, DEFAULT_REWRITE_BUDGET.timeBudgetMs);
    this.budget.maxIterations = validWorkLimit(this.budget.maxIterations, DEFAULT_REWRITE_BUDGET.maxIterations);
    this.budget.nodeBudget = validWorkLimit(this.budget.nodeBudget, DEFAULT_REWRITE_BUDGET.nodeBudget);
    this.budget.maxApplications = validWorkLimit(this.budget.maxApplications, DEFAULT_REWRITE_BUDGET.maxApplications);
    this.budget.maxHistoryOrigins = validWorkLimit(this.budget.maxHistoryOrigins, DEFAULT_REWRITE_BUDGET.maxHistoryOrigins);
  }

  rewrite(root, context = {}) {
    const clock = typeof this.budget.clock === 'function' ? this.budget.clock : now;
    const started = clock();
    /*
     * The wall-clock valve exists so a pathological function cannot hang an
     * interactive iPad session, and that is a real release constraint. But it
     * makes the rewrite fixed point a function of machine speed: the same input
     * reaches a different fixed point on different runs, and the difference is
     * visible in the output. Measurement therefore has to be able to turn it
     * off, or a Phase 8 quality baseline would be measuring the host, not the
     * decompiler.
     *
     * `deterministicTransforms` disables only the time-based cutoff. The work
     * bounds (iterations, applications, node budget) still apply, so this is not
     * an unbounded mode — it is the same engine bounded by work instead of by
     * clock. Production defaults are unchanged.
     */
    const deterministic = context.deterministicTransforms === true || this.budget.deterministic === true;
    const localDeadline = deterministic ? Infinity : started + Math.max(0, Number(this.budget.timeBudgetMs));
    const rawContextDeadline = context.deadline ?? this.budget.deadline;
    const contextDeadline = rawContextDeadline == null ? NaN : Number(rawContextDeadline);
    const deadline = !deterministic && Number.isFinite(contextDeadline)
      ? Math.min(localDeadline, contextDeadline)
      : localDeadline;
    const proof = [];
    const stats = { iterations: 0, applications: 0, budgetExceeded: false,
      workBudgetExceeded: false, deadlineExceeded: false, externalAbort: false,
      elapsedMs: 0, byRule: Object.create(null) };
    const phaseGroups = this.rules === this.#rulesSnapshot ? this.#phaseGroups : buildPhaseGroups(this.rules);
    let current = root;
    let deadlineChecks = 0;

    const markBudgetExceeded = (reason) => {
      stats.budgetExceeded = true;
      if (reason === 'work-budget') stats.workBudgetExceeded = true;
      else if (reason === 'deadline' || reason === 'transform-safety-ceiling'
          || reason === 'transform-time-budget' || reason === 'phase8-time-budget') stats.deadlineExceeded = true;
      else if (reason) stats.externalAbort = true;
      stats.stopReason ||= reason;
      return true;
    };

    const abortRequested = () => {
      try {
        if (context.shouldAbort?.() === true || this.budget.shouldAbort?.() === true) {
          const reason = context.abortReason?.() ?? this.budget.abortReason?.()
            ?? this.budget.deadlineReason ?? 'external-abort';
          return reason;
        }
      } catch {
        return 'external-abort';
      }
      return null;
    };

    const deadlineFailure = (force = false) => {
      deadlineChecks++;
      if (!force && deadlineChecks !== 1 && (deadlineChecks & 0x3f) !== 0) return null;
      if (clock() >= deadline) return this.budget.deadlineReason || 'deadline';
      return abortRequested();
    };

    const budgetFailure = (candidate = current, forceDeadlineCheck = false) => {
      if (stats.applications >= this.budget.maxApplications
          || nodeCount(candidate, new Set(), this.budget.nodeBudget) > this.budget.nodeBudget) return 'work-budget';
      return deadlineFailure(forceDeadlineCheck);
    };

    const overBudget = (candidate = current, forceDeadlineCheck = false) => {
      const reason = budgetFailure(candidate, forceDeadlineCheck);
      return reason ? markBudgetExceeded(reason) : false;
    };

    const overNonCountBudget = (forceDeadlineCheck = false) => {
      if (stats.applications >= this.budget.maxApplications) return markBudgetExceeded('work-budget');
      const reason = deadlineFailure(forceDeadlineCheck);
      return reason ? markBudgetExceeded(reason) : false;
    };

    const visitIterative = (rootNode, rules) => {
      if (!rootNode) return rootNode;
      const rewritten = new Map();
      const active = new Set();
      const stack = [{ n: rootNode, exit: false }];
      while (stack.length) {
        const frame = stack.pop();
        const n = frame.n;
        if (!n || rewritten.has(n)) continue;
        // `overBudget(current, true)` already verified `nodeCount(rootNode) <= nodeBudget`.
        // Every unmodified subtree `n` satisfies `Reach(n) <= Reach(rootNode)`, so
        // `nodeCount(n) <= nodeBudget` holds without re-walking `n`.
        if (stats.budgetExceeded || overNonCountBudget()) { stats.budgetExceeded = true; rewritten.set(n, n); break; }
        if (!frame.exit) {
          if (active.has(n)) { rewritten.set(n, n); continue; }
          active.add(n);
          stack.push({ n, exit: true });
          const kids = children(n);
          for (let i = kids.length - 1; i >= 0; i--) if (kids[i] && !rewritten.has(kids[i])) stack.push({ n: kids[i], exit: false });
          continue;
        }

        const kids = children(n);
        let childrenChanged = false;
        for (let i = 0; i < kids.length; i++) {
          const c = kids[i];
          if (c && rewritten.get(c) && rewritten.get(c) !== c) { childrenChanged = true; break; }
        }
        let candidate = childrenChanged ? mapChildren(n, (child) => rewritten.get(child) || child) : n;
        // The node-budget check is a pure function of the candidate subtree, but
        // the loop below consulted it once per rule over the same unchanged
        // candidate. Count once per distinct candidate instead: same work bound,
        // no repeated O(subtree) walk. The time/cancellation half of `overBudget`
        // still runs every iteration because it is not a function of the candidate.
        // The cache is exact because rules build new nodes rather than mutating
        // `candidate` in place; `candidateCount` is cleared whenever the loop
        // replaces `candidate` with a rule's `next`.
        let candidateCount = null;
        let candidateKnownWithinBudget = !childrenChanged;
        const overCandidateWork = () => {
          if (stats.applications >= this.budget.maxApplications) return true;
          if (candidateKnownWithinBudget) return false;
          if (candidateCount == null) candidateCount = nodeCount(candidate, new Set(), this.budget.nodeBudget);
          return candidateCount > this.budget.nodeBudget;
        };
        for (const rule of rules) {
          if (overCandidateWork()) { markBudgetExceeded('work-budget'); break; }
          const deadlineReason = deadlineFailure();
          if (deadlineReason) { markBudgetExceeded(deadlineReason); break; }
          const match = rule.match(candidate, context);
          if (!match) continue;
          if (rule.precondition && !rule.precondition(candidate, match, context)) continue;
          const beforeKey = structuralKey(candidate);
          const beforeOrigins = sourceSnapshot(candidate, this.budget.maxHistoryOrigins, this.#snapshotStorage);
          const next = rule.rewrite(candidate, match, context);
          if (!next) continue;
          const afterKey = structuralKey(next);
          if (beforeKey === afterKey) continue;
          const beforeCost = Number(rule.cost(candidate, context) ?? 0);
          const afterCost = Number(rule.cost(next, context) ?? 0);
          if (!rule.allowExpansion && afterCost > beforeCost) continue;
          const evidence = typeof rule.proof === 'function' ? rule.proof(candidate, next, match, context) : rule.proof;
          if (!evidence) continue;
          const afterOrigins = sourceSnapshot(next, this.budget.maxHistoryOrigins, this.#snapshotStorage);
          proof.push({ rule: rule.name, phase: rule.phase, before: beforeKey, after: afterKey, evidence,
            originHistory:Object.freeze({ before:beforeOrigins.origins, after:afterOrigins.origins,
              truncated:beforeOrigins.truncated || afterOrigins.truncated }) });
          stats.applications++;
          stats.byRule[rule.name] = (stats.byRule[rule.name] || 0) + 1;
          candidate = next;
          candidateCount = null;
          candidateKnownWithinBudget = false;
          if (rule.repeatability === 'once') break;
        }
        rewritten.set(n, candidate);
        active.delete(n);
      }
      return rewritten.get(rootNode) || rootNode;
    };

    for (const { rules } of phaseGroups) {
      let iterations = 0, fixedPoint = false;
      while (iterations < this.budget.maxIterations) {
        // Check once at each fixed-point iteration so a single expensive rule
        // cannot leave the absolute safety deadline unnoticed until the next
        // 64-rule poll. The inner rule walk remains sampled to keep ordinary
        // deadline checks cheap for large rule tables.
        if (overBudget(current, true)) { stats.budgetExceeded = true; break; }
        iterations++;
        stats.iterations++;
        const appsBefore = stats.applications;
        const prevRoot = current;
        current = visitIterative(current, rules);
        if (stats.applications === appsBefore || structuralKey(prevRoot) === structuralKey(current)) {
          fixedPoint = true;
          break;
        }
        if (stats.budgetExceeded) break;
      }
      if (stats.budgetExceeded) break;
      if (!fixedPoint && iterations >= this.budget.maxIterations) {
        // Preserve the legacy budgetExceeded field for wall-clock/node and
        // application cutoffs; expose the iteration cutoff through the newer
        // workBudgetExceeded/stopReason fields consumed by the pipeline.
        stats.workBudgetExceeded = true;
        stats.stopReason ||= 'work-budget';
        break;
      }
      if (stats.workBudgetExceeded) break;
    }
    if (!deterministic && !stats.budgetExceeded) {
      const finalAbortReason = clock() >= deadline
        ? this.budget.deadlineReason || 'deadline'
        : abortRequested();
      if (finalAbortReason) markBudgetExceeded(finalAbortReason);
    }
    stats.elapsedMs = clock() - started;
    if (stats.stopReason) {
      try { this.budget.onBudgetExceeded?.(stats.stopReason, stats); } catch { /* reporting cannot change transform output */ }
    }
    return { root: current, proof, stats };
  }
}

// A bounded journal around the existing engine, not another optimizer. Recovery
// may explore a subtree and later reject it; marks let that producer discard
// tentative history instead of presenting it as an applied output transform.
export class RewriteHistoryJournal {
  constructor(engine, maximum = 1024) {
    this.engine = engine;
    this.maximum = Number.isSafeInteger(maximum) && maximum >= 0 ? Math.min(maximum, 1024) : 1024;
    this.records = [];
    this.truncated = false;
  }

  rewrite(root, context = {}) {
    const result = this.engine.rewrite(root, context);
    for (const record of result.proof) {
      if (this.records.length < this.maximum) this.records.push(Object.freeze(record));
      else this.truncated = true;
    }
    return result;
  }

  mark() { return { length:this.records.length, truncated:this.truncated }; }
  rollback(mark) {
    if (!mark || !Number.isInteger(mark.length) || mark.length < 0 || mark.length > this.records.length) {
      throw new RangeError('rewrite-history-journal-invalid-mark');
    }
    this.records.length = mark.length;
    this.truncated = Boolean(mark.truncated);
  }
  recordsSince(mark) { return Object.freeze(this.records.slice(mark.length)); }
}
