import { PROOF_AUTHORITY, SolverBackend } from './backend.js';
import { requirePositiveSafeInteger } from './limits.js';
import { TieredBvBackend } from './tiered-backend.js';
import { WorkerSolverSession, tieredWorkerLimits } from './worker-session.js';
import { TIERED_WORKER_BACKEND_ID, TIERED_WORKER_BACKEND_VERSION } from './worker-protocol.js';

export { TIERED_WORKER_BACKEND_ID, TIERED_WORKER_BACKEND_VERSION } from './worker-protocol.js';

function defaultWorkerFactory() {
  if (typeof globalThis.Worker !== 'function') throw new Error('solver-worker-unavailable');
  return new globalThis.Worker(new URL('./tiered-worker-entry.js', import.meta.url), { type: 'module' });
}

export class TieredWorkerSolverBackend extends SolverBackend {
  constructor(options = {}) {
    const id = options.id ?? TIERED_WORKER_BACKEND_ID;
    const version = options.version ?? TIERED_WORKER_BACKEND_VERSION;
    const workerFactory = options.workerFactory ?? defaultWorkerFactory;
    super({ id, version, proofAuthority: PROOF_AUTHORITY.EXACT, isRemote: false, isWasm: false, requiresCanonicalQueryIdentity: true });
    const value = (name, fallback) => Object.prototype.hasOwnProperty.call(options, name) ? options[name] : fallback;
    this.maxBvWidth = requirePositiveSafeInteger(value('maxBvWidth', 64), 'maxBvWidth');
    this.exhaustiveMaxBvWidth = requirePositiveSafeInteger(value('exhaustiveMaxBvWidth', 8), 'exhaustiveMaxBvWidth');
    this.exhaustiveMaxAssignments = requirePositiveSafeInteger(value('exhaustiveMaxAssignments', 1 << 20), 'exhaustiveMaxAssignments');
    this.maxConstraints = requirePositiveSafeInteger(value('maxConstraints', 4096), 'maxConstraints');
    this.maxExprNodes = requirePositiveSafeInteger(value('maxExprNodes', 100000), 'maxExprNodes');
    this.maxExprDepth = requirePositiveSafeInteger(value('maxExprDepth', 1024), 'maxExprDepth');
    this.maxVariables = requirePositiveSafeInteger(value('maxVariables', 400000), 'maxVariables');
    this.maxClauses = requirePositiveSafeInteger(value('maxClauses', 1600000), 'maxClauses');
    this.maxDecisions = requirePositiveSafeInteger(value('maxDecisions', 500000), 'maxDecisions');
    this.maxPropagations = requirePositiveSafeInteger(value('maxPropagations', 8000000), 'maxPropagations');
    this.yieldEvery = requirePositiveSafeInteger(value('yieldEvery', 8192), 'yieldEvery');
    if (this.exhaustiveMaxBvWidth > this.maxBvWidth) throw new TypeError('exhaustiveMaxBvWidth cannot exceed maxBvWidth');
    this.workerFactory = workerFactory;
  }

  baseCapabilities() {
    return {
      ...new TieredBvBackend(tieredWorkerLimits(this)).baseCapabilities(),
      executionIsolation: 'dedicated-worker',
      memoryBudgetClass: 'measured-only',
    };
  }

  createSession(options = {}) {
    return new WorkerSolverSession(this, options, 'tiered');
  }
}
