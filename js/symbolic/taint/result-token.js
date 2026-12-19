// @ts-check
/**
 * Shared token registry for taint query results.
 *
 * Extracted from js/symbolic/query/taint.js to eliminate the static cycle
 * query/taint.js <-> projection/taint.js (regression ID: lane2-taint-cycle-token).
 * Failing invariant before extraction: projection/taint.js imported
 * isTaintQueryResult from query/taint.js while query/taint.js imported
 * projectTaint from projection/taint.js. Keeping the single WeakMap here
 * preserves identical capability identity with strictly acyclic imports
 * (query/taint.js -> taint/result-token.js <- projection/taint.js).
 */
import { sameMemoryIdentity } from '../memory/query-state.js';
import { isExecutionResult } from '../memory/execution-snapshot.js';

const issued = new WeakMap();

/**
 * Internal producer hook used by query/taint.js to bind result lifecycle state.
 * @param {any} result
 * @param {any} lifecycle
 */
export function issueTaintQueryResult(result, lifecycle) {
  issued.set(result, lifecycle);
  return result;
}

/**
 * Verify that a taint query result was issued by queryTaint and remains fresh.
 * @param {any} result
 * @param {any} [identity]
 * @param {any} [modelIdentity]
 */
export function isTaintQueryResult(result, identity, modelIdentity) {
  const state = issued.get(result);
  if (!state) return false;
  if (identity === undefined) identity = result.identity;
  if (modelIdentity === undefined) modelIdentity = result.modelIdentity;
  if (!sameMemoryIdentity(result.identity, identity) || result.modelIdentity !== modelIdentity) return false;
  try {
    const valid = !state.signal?.aborted && !state.isCancelled?.()
      && (!state.getCurrentModelIdentity || result.modelIdentity === state.getCurrentModelIdentity())
      && (!state.getCurrentIdentity || sameMemoryIdentity(result.identity, state.getCurrentIdentity()))
      && isExecutionResult(state.execution, result.identity, state.ir);
    return valid && !state.signal?.aborted;
  } catch { return false; }
}
