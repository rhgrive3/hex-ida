/**
 * Module Worker entrypoint for the browser-safe tiered exact solver.
 * No binary/project data leaves this worker; only a serialized Hex query and
 * a normalized SolverResult cross the message boundary.
 */

import { TieredBvBackend } from './tiered-backend.js';
import { SOLVER_STATUS, createSolverResult, solverResultToTransport } from './result.js';
import { isCanonicalRequestId, TIERED_WORKER_BACKEND_ID, TIERED_WORKER_BACKEND_VERSION } from './worker-protocol.js';

const backend = new TieredBvBackend({
  id: TIERED_WORKER_BACKEND_ID,
  version: TIERED_WORKER_BACKEND_VERSION,
});
const session = backend.createSession({ timeoutMs: 0 });

self.onmessage = async (event) => {
  const message = event?.data || {};
  try {
    if (message.type === 'solver-cancel') {
      await session.cancel();
      return;
    }
    if (message.type !== 'solver-check' || !isCanonicalRequestId(message.requestId)) return;
    const result = await session.check(message.query, { ...(message.options || {}), timeoutMs: 0 });
    self.postMessage({ type: 'solver-result', requestId: message.requestId, token: message.token, result: solverResultToTransport(result) });
  } catch (error) {
    if (message.type === 'solver-check' && isCanonicalRequestId(message.requestId)) {
      const failure = createSolverResult({
        status: SOLVER_STATUS.PROVIDER_FAILURE,
        reason: error?.message || String(error || 'solver-worker-entry-error'),
        backend: TIERED_WORKER_BACKEND_ID,
        backendVersion: TIERED_WORKER_BACKEND_VERSION,
        queryHash: null,
        lifecycle: { publishable: false },
      });
      try {
        self.postMessage({ type: 'solver-result', requestId: message.requestId, token: message.token, result: solverResultToTransport(failure) });
      } catch (postError) {
        console.error?.('[solver-worker] failed to post failure result:', postError);
      }
    }
  }
};
