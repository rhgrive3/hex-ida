// @ts-check
// Worker side only. The host owns the deadline. Only serialized queries and
// normalized solver results cross the worker boundary.
import { SOLVER_STATUS, createSolverResult, solverResultToTransport } from './result.js';
import { isCanonicalRequestId } from './worker-protocol.js';

function send(message, result) {
  self.postMessage({
    type: 'solver-result',
    requestId: message.requestId,
    token: message.token,
    result: solverResultToTransport(result),
  });
}

export function createWorkerHandler(backend) {
  const session = backend.createSession({ timeoutMs: 0 });
  return async (event) => {
    const message = event?.data || {};
    try {
      if (message.type === 'solver-cancel') {
        await session.cancel();
        return;
      }
      if (message.type !== 'solver-check' || !isCanonicalRequestId(message.requestId)) return;
      const result = await session.check(message.query, { ...(message.options || {}), timeoutMs: 0 });
      send(message, result);
    } catch (error) {
      if (message.type !== 'solver-check' || !isCanonicalRequestId(message.requestId)) return;
      const failure = createSolverResult({
        status: SOLVER_STATUS.PROVIDER_FAILURE,
        reason: error?.message || String(error || 'solver-worker-entry-error'),
        backend: backend.id,
        backendVersion: backend.version,
        queryHash: null,
        lifecycle: { publishable: false },
      });
      try {
        send(message, failure);
      } catch (postError) {
        console.error?.('[solver-worker] failed to post failure result:', postError);
      }
    }
  };
}
