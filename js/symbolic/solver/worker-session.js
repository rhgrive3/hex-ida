// @ts-check
// Host-only transport. SolverSession owns the deadline and invalidates late
// results. A dedicated worker is terminated when that request becomes stale.
import { recordFallback } from '../../core/wasm-telemetry.js';
import { validateVerificationQuery } from '../verify/query.js';
import { validateSatModel } from '../verify/validate-model.js';
import { effectivePositiveSafeInteger } from './limits.js';
import { validateExactModelBindings } from './model-boundary.js';
import { SOLVER_STATUS, createSolverResult, isValidSolverResult } from './result.js';
import { SolverSession } from './session.js';
import { classifyTieredQuery } from './tiered-backend.js';
import { isCanonicalRequestId } from './worker-protocol.js';

const COMMON_LIMITS = [
  'maxConstraints', 'maxExprNodes', 'maxExprDepth', 'maxVariables', 'maxClauses',
  'maxDecisions', 'maxPropagations', 'yieldEvery',
];
const BASIC_LIMITS = ['maxBvWidth', 'maxAssignments', 'exhaustiveMaxBvWidth', ...COMMON_LIMITS];
const TIERED_LIMITS = ['maxBvWidth', 'exhaustiveMaxBvWidth', 'exhaustiveMaxAssignments', ...COMMON_LIMITS];

export function tieredWorkerLimits(backend) {
  return Object.fromEntries(TIERED_LIMITS.map(name => [name, backend[name]]));
}

export class WorkerSolverSession extends SolverSession {
  #tiered;

  /** @param {'basic' | 'tiered'} profile */
  constructor(backend, options, profile) {
    const defaults = profile === 'tiered' ? tieredWorkerLimits(backend) : {
      maxBvWidth: backend.maxBvWidth,
      maxAssignments: backend.maxAssignments,
      ...Object.fromEntries(COMMON_LIMITS.map(name => [name, backend[name]])),
      exhaustiveMaxBvWidth: backend.exhaustiveMaxBvWidth,
    };
    super(backend, { ...defaults, ...options });
    this.#tiered = profile === 'tiered';
    this.requestSequence = 0;
    this.pending = new Map();
    this.worker = null;
    this.terminated = false;
    this._createWorker();
  }

  _createWorker() {
    try {
      this.worker = this.backend.workerFactory();
      this._attachWorker(this.worker);
      this.terminated = false;
    } catch (error) {
      this.terminated = true;
      if (this.worker) {
        try {
          this.worker.terminate?.();
        } catch (terminateError) {
          this.terminationError = terminateError;
        }
        this.worker = null;
      }
      this.initializationError = error;
    }
  }

  _attachWorker(worker) {
    const onMessage = (event) => {
      const message = event?.data ?? event;
      if (!message || message.type !== 'solver-result') return;
      if (!isCanonicalRequestId(message.requestId)) return;
      const pending = this.pending.get(message.requestId);
      if (!pending) return;
      this.pending.delete(message.requestId);
      if (message.token !== pending.token || !isValidSolverResult(message.result, {
        query: pending.query,
        backend: this.backend,
      })) {
        pending.resolve(this._result(SOLVER_STATUS.PROVIDER_FAILURE,
          'solver-worker-result-identity-mismatch', {}, pending.queryHash));
        return;
      }
      if (message.result.status === SOLVER_STATUS.SAT) {
        const binding = validateExactModelBindings(pending.symbols, message.result.model);
        /** @type {{valid: boolean, reason?: string}} */
        const semantic = binding.valid ? validateSatModel(pending.query, message.result.model) : binding;
        if (!semantic.valid) {
          pending.resolve(this._result(SOLVER_STATUS.PROVIDER_FAILURE,
            `solver-worker-model-validation-failed:${semantic.reason}`, {}, pending.queryHash));
          return;
        }
      }
      try {
        pending.resolve(createSolverResult(message.result));
      } catch {
        pending.resolve(this._result(SOLVER_STATUS.PROVIDER_FAILURE,
          'solver-worker-result-snapshot-failed', {}, pending.queryHash));
      }
    };
    const onError = (event) => {
      const reason = event?.message || 'solver-worker-failure';
      const pendingList = [...this.pending.values()];
      this.pending.clear();
      this._terminateWorker();
      for (const pending of pendingList) {
        pending.resolve(this._result(SOLVER_STATUS.PROVIDER_FAILURE, reason, {}, pending.queryHash));
      }
    };
    const onMessageError = (event) => onError({ message: event?.message || 'solver-worker-messageerror' });
    if (typeof worker.addEventListener === 'function') {
      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      worker.addEventListener('messageerror', onMessageError);
      this.removeWorkerListeners = () => {
        worker.removeEventListener?.('message', onMessage);
        worker.removeEventListener?.('error', onError);
        worker.removeEventListener?.('messageerror', onMessageError);
      };
    } else {
      worker.onmessage = onMessage;
      worker.onerror = onError;
      worker.onmessageerror = onMessageError;
      this.removeWorkerListeners = () => {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
      };
    }
  }

  _workerFailure(query, signal) {
    if (!this.worker) {
      return this._result(SOLVER_STATUS.PROVIDER_FAILURE,
        this.initializationError?.message || 'solver-worker-unavailable', {}, query?.queryHash || null);
    }
    if (signal?.aborted) {
      return this._result(SOLVER_STATUS.CANCELLED,
        'solver-worker-aborted', { cancelled: true }, query?.queryHash || null);
    }
    return null;
  }

  /** @param {{valid: boolean, limitExceeded?: boolean, reason?: string}} validation */
  _validationFailure(validation) {
    return this._result(validation.limitExceeded ? SOLVER_STATUS.RESOURCE_LIMIT : SOLVER_STATUS.INVALID_QUERY,
      validation.reason, { budgetExceeded: validation.limitExceeded === true });
  }

  async _executeCheck(query, options = {}, token, signal) {
    // The basic transport checks worker availability before decoding the query.
    // The tiered transport reports validation failures first (worker-lifecycle.test.mjs).
    if (!this.#tiered) {
      const failure = this._workerFailure(query, signal);
      if (failure) return failure;
    }
    const names = this.#tiered ? TIERED_LIMITS : BASIC_LIMITS;
    let workerOptions;
    try {
      workerOptions = Object.fromEntries(names.map(name => [name,
        effectivePositiveSafeInteger(options, name, this.options[name], this.backend[name])]));
    } catch (error) {
      return this._result(SOLVER_STATUS.INVALID_QUERY, `invalid-budget:${error.message}`);
    }
    if (!this.#tiered) workerOptions.exhaustiveMaxAssignments = workerOptions.maxAssignments;
    workerOptions.timeoutMs = 0;
    const limits = { maxExprNodes: workerOptions.maxExprNodes, maxExprDepth: workerOptions.maxExprDepth };
    const validation = validateVerificationQuery(query, limits);
    if (!validation.valid) return this._validationFailure(validation);
    let querySnapshot;
    try {
      querySnapshot = structuredClone(query);
    } catch (error) {
      return this._result(SOLVER_STATUS.INVALID_QUERY,
        `solver-worker-query-clone-failed:${error?.message || 'uncloneable-query'}`);
    }
    const snapshotValidation = validateVerificationQuery(querySnapshot, limits);
    if (this.#tiered && !snapshotValidation.valid) return this._validationFailure(snapshotValidation);
    if (!snapshotValidation.valid || snapshotValidation.recomputedHash !== validation.recomputedHash) {
      return this._result(SOLVER_STATUS.INVALID_QUERY, 'solver-worker-cloned-query-identity-mismatch');
    }
    const route = classifyTieredQuery(querySnapshot, this.#tiered ? workerOptions : {
      maxBvWidth: workerOptions.maxBvWidth,
      ...limits,
      maxConstraints: workerOptions.maxConstraints,
      exhaustiveMaxBvWidth: workerOptions.exhaustiveMaxBvWidth,
      exhaustiveMaxAssignments: workerOptions.maxAssignments,
    });
    if (!route.supported) {
      return this._result(route.status || SOLVER_STATUS.UNSUPPORTED, route.reason,
        { budgetExceeded: route.status === SOLVER_STATUS.RESOURCE_LIMIT },
        route.status === SOLVER_STATUS.INVALID_QUERY ? null : querySnapshot.queryHash);
    }
    if (this.#tiered) {
      const failure = this._workerFailure(querySnapshot, signal);
      if (failure) return failure;
    }
    const requestId = String(++this.requestSequence);
    return new Promise((resolve) => {
      this.pending.set(requestId, { resolve, token, query: querySnapshot,
        queryHash: querySnapshot.queryHash, symbols: route.analysis.symbols });
      try {
        this.worker.postMessage({ type: 'solver-check', requestId, query: querySnapshot, options: workerOptions, token });
      } catch (error) {
        this.pending.delete(requestId);
        resolve(this._result(SOLVER_STATUS.PROVIDER_FAILURE,
          error?.message || 'solver-worker-post-failed', {}, querySnapshot.queryHash));
      }
    });
  }

  _terminateWorker() {
    if (this.terminated) return;
    this.terminated = true;
    this.removeWorkerListeners?.();
    for (const pending of this.pending.values()) {
      pending.resolve(this._result(SOLVER_STATUS.CANCELLED, 'solver-worker-terminated',
        { cancelled: true, disposed: true, late: true }, pending.queryHash));
    }
    this.pending.clear();
    try { this.worker?.terminate?.(); } catch { recordFallback('solver-worker:terminate-failed'); }
    this.worker = null;
  }

  async _onCancel() {
    try { this.worker?.postMessage?.({ type: 'solver-cancel' }); }
    catch { recordFallback('solver-worker:cancel-post-failed'); }
    this._terminateWorker();
  }

  async _onStale() {
    // A stale request may still be computing inside the old worker. Terminate
    // that worker and create a fresh one before the replacement query starts.
    this._terminateWorker();
    if (this.state === 'active') this._createWorker();
  }

  async _onTimeout() {
    this._terminateWorker();
  }

  async _onDispose() {
    this._terminateWorker();
  }
}
