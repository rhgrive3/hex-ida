/** Projection only: consume taint owner facts; never infer sources in UI/AI. */
import { isTaintQueryResult } from '../query/taint.js';
import { buildTaintProjection } from './taint-format.js';

export function projectTaint(result, { identity = result?.identity, modelIdentity = result?.modelIdentity } = {}) {
  if (!isTaintQueryResult(result, identity, modelIdentity)) {
    return Object.freeze({ status: 'stale-or-unissued', evidence: null, graph: null });
  }
  return buildTaintProjection(result, identity, modelIdentity);
}
