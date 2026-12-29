import { PROOF_AUTHORITY, SolverBackend } from './backend.js';
import { requirePositiveSafeInteger } from './limits.js';
import { TieredBvBackend } from './tiered-backend.js';
import { ExhaustiveBvBackend } from './exhaustive-backend.js';
import { WorkerSolverSession } from './worker-session.js';
import { WORKER_BACKEND_ID, WORKER_BACKEND_VERSION } from './worker-protocol.js';

export { WORKER_BACKEND_ID, WORKER_BACKEND_VERSION } from './worker-protocol.js';

function defaultWorkerFactory() {
  if (typeof globalThis.Worker !== 'function') throw new Error('solver-worker-unavailable');
  return new globalThis.Worker(new URL('./worker-entry.js', import.meta.url), { type: 'module' });
}

export class WorkerSolverBackend extends SolverBackend {
  constructor(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('worker backend options must be a data object');
    const descriptors = Object.getOwnPropertyDescriptors(options);
    const captured = {};
    for (const key of Reflect.ownKeys(descriptors)) {
      if (typeof key !== 'string' || !Object.hasOwn(descriptors[key], 'value') || !descriptors[key].enumerable) {
        throw new TypeError('worker backend options must be enumerable own data');
      }
      captured[key] = descriptors[key].value;
    }
    const option = (name, fallback) => Object.hasOwn(captured, name) ? captured[name] : fallback;
    const id = option('id', WORKER_BACKEND_ID);
    const version = option('version', WORKER_BACKEND_VERSION);
    const workerFactory = option('workerFactory', defaultWorkerFactory);
    if (typeof workerFactory !== 'function') throw new TypeError('workerFactory must be a function');
    const maxBvWidth = requirePositiveSafeInteger(option('maxBvWidth', 8), 'maxBvWidth');
    const maxAssignments = requirePositiveSafeInteger(option('maxAssignments', 1 << 20), 'maxAssignments');
    const maxConstraints = requirePositiveSafeInteger(option('maxConstraints', 4096), 'maxConstraints');
    const maxExprNodes = requirePositiveSafeInteger(option('maxExprNodes', 100000), 'maxExprNodes');
    const maxExprDepth = requirePositiveSafeInteger(option('maxExprDepth', 1024), 'maxExprDepth');
    const maxClauses = requirePositiveSafeInteger(option('maxClauses', 1600000), 'maxClauses');
    const maxVariables = requirePositiveSafeInteger(option('maxVariables', 400000), 'maxVariables');
    const maxDecisions = requirePositiveSafeInteger(option('maxDecisions', 500000), 'maxDecisions');
    const maxPropagations = requirePositiveSafeInteger(option('maxPropagations', 8000000), 'maxPropagations');
    const yieldEvery = requirePositiveSafeInteger(option('yieldEvery', 8192), 'yieldEvery');
    const exhaustiveMaxBvWidth = requirePositiveSafeInteger(option('exhaustiveMaxBvWidth', Math.min(8, maxBvWidth)), 'exhaustiveMaxBvWidth');
    if (exhaustiveMaxBvWidth > maxBvWidth) throw new TypeError('exhaustiveMaxBvWidth cannot exceed maxBvWidth');
    const provider = maxBvWidth <= 8
      ? new ExhaustiveBvBackend({
          maxBvWidth,
          maxAssignments,
          maxConstraints,
          maxExprNodes,
          maxExprDepth,
          yieldEvery,
        })
      : new TieredBvBackend({
          maxBvWidth,
          exhaustiveMaxBvWidth,
          exhaustiveMaxAssignments: maxAssignments,
          maxConstraints,
          maxExprNodes,
          maxExprDepth,
          maxVariables,
          maxClauses,
          maxDecisions,
          maxPropagations,
          yieldEvery,
        });
    const cachedBaseCapabilities = Object.freeze({
      ...provider.baseCapabilities(),
      executionIsolation: 'dedicated-worker',
      memoryBudgetClass: 'measured-only',
    });
    super({ id, version, proofAuthority: PROOF_AUTHORITY.EXACT, isRemote: false, isWasm: false });
    Object.assign(this, { maxBvWidth, maxAssignments, maxConstraints, maxExprNodes, maxExprDepth,
      maxClauses, maxVariables, maxDecisions, maxPropagations, yieldEvery, exhaustiveMaxBvWidth, workerFactory });
    this._cachedBaseCapabilities = cachedBaseCapabilities;
  }

  baseCapabilities() {
    return { ...this._cachedBaseCapabilities };
  }

  createSession(options = {}) {
    return new WorkerSolverSession(this, options, 'basic');
  }
}
