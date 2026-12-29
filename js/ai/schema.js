/* Public, provider-neutral contract consumed by the AI UI and runtimes. */

export const AI_MODES = Object.freeze(['chat', 'agent']);
export const AI_STYLES = Object.freeze(['beginner', 'analyst']);
export const AI_SCOPES = Object.freeze(['auto', 'selection', 'function', 'neighborhood', 'binary', 'project', 'runtime']);
export const EVIDENCE_STATUSES = Object.freeze(['verified', 'supported', 'hypothesis', 'unknown']);
export const HYPOTHESIS_STATUSES = Object.freeze(['open', 'supported', 'rejected', 'verified']);
export const PROPOSAL_STATUSES = Object.freeze(['pending', 'approved', 'rejected', 'applying', 'applied', 'failed']);
export const PROPOSAL_KINDS = Object.freeze(['rename', 'comment', 'type', 'struct-field', 'patch', 'project-annotation']);
export const PROPOSAL_DRAFT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['kind', 'target', 'before', 'after', 'evidenceIds'],
  properties: {
    kind: { enum: PROPOSAL_KINDS },
    target: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'object' }] },
    // Mutation payloads are checked again by ProposalStore.create(), which
    // owns structured-clone and stale-state fingerprinting for these values.
    before: {}, after: {},
    evidenceIds: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1 } },
    reason: { type: 'string', maxLength: 2000 },
  },
});
export const AI_ACTION_KINDS = Object.freeze([
  'open-function', 'open-address', 'show-xrefs', 'show-callers', 'show-callees',
  'show-cfg', 'show-pseudocode', 'open-evidence', 'trace-value', 'run-agent', 'review-proposal',
  'emulate-function', 'open-patch-editor',
]);
const AI_NON_AGENT_ACTION_KINDS = Object.freeze(AI_ACTION_KINDS.filter((kind) => kind !== 'run-agent'));
export const AI_ERROR_TYPES = Object.freeze([
  'model_timeout', 'provider_error', 'invalid_model_output', 'invalid_tool_call',
  'tool_failed', 'scope_violation', 'budget_exhausted', 'cancelled',
  'context_too_large', 'approval_required',
]);

export const EVIDENCE_SCHEMA = Object.freeze({
  type: 'object', required: ['id', 'kind', 'status', 'title', 'sourceTool'],
  properties: {
    id: { type: 'string', minLength: 1 }, kind: { type: 'string', minLength: 1 }, status: { enum: EVIDENCE_STATUSES },
    address: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' }, functionAddress: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
    functionName: { type: 'string' }, title: { type: 'string', minLength: 1 }, summary: { type: 'string' },
    sourceTool: { type: 'string', minLength: 1 }, confidence: { type: 'number', minimum: 0, maximum: 1 },
  },
});

export const HYPOTHESIS_SCHEMA = Object.freeze({
  type: 'object', required: ['id', 'claim', 'confidence', 'status', 'supportEvidenceIds', 'contradictionEvidenceIds', 'missingEvidence', 'createdAt', 'updatedAt'],
  properties: {
    id: { type: 'string' }, claim: { type: 'string', minLength: 1 }, confidence: { type: 'number', minimum: 0, maximum: 1 }, status: { enum: HYPOTHESIS_STATUSES },
    supportEvidenceIds: { type: 'array', items: { type: 'string' } }, contradictionEvidenceIds: { type: 'array', items: { type: 'string' } },
    missingEvidence: { type: 'array', items: { type: 'string' } }, createdAt: { type: 'string' }, updatedAt: { type: 'string' },
  },
});

const ACTION_PROPERTIES = Object.freeze({
  label: { type: 'string' }, evidenceId: { type: 'string' },
});

export const ACTION_SCHEMA = Object.freeze({
  oneOf: [
    {
      type: 'object', required: ['kind', 'target'],
      properties: {
        ...ACTION_PROPERTIES,
        kind: { enum: ['run-agent'] },
        target: { type: 'string', minLength: 1, pattern: '\\S' },
      },
    },
    {
      type: 'object', required: ['kind'],
      properties: {
        ...ACTION_PROPERTIES,
        kind: { enum: AI_NON_AGENT_ACTION_KINDS },
        target: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
  ],
});

/* These are both defaults and hard browser-side ceilings. Turn/request options
   may reduce work for latency or battery reasons, but untrusted callers cannot
   enlarge an investigation beyond the mode's reviewed iPad-safe envelope. */
export const AI_BUDGETS = Object.freeze({
  chat: Object.freeze({ maxModelCalls: 2, maxToolCalls: 2, maxFunctions: 4, maxDisassembly: 8000, maxCost: 12, timeoutMs: 240000, contextBytes: 64 * 1024 }),
  agent: Object.freeze({ maxModelCalls: 12, maxToolCalls: 24, maxFunctions: 48, maxDisassembly: 50000, maxCost: 160, timeoutMs: 600000, contextBytes: 128 * 1024 }),
});

export const AI_RESULT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['mode', 'style', 'answer'],
  properties: {
    mode: { enum: AI_MODES },
    style: { enum: AI_STYLES },
    answer: { type: 'string' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    evidence: { type: 'array', items: EVIDENCE_SCHEMA },
    hypotheses: { type: 'array', items: HYPOTHESIS_SCHEMA },
    actions: { type: 'array', items: ACTION_SCHEMA },
    followups: { type: 'array', items: { type: 'string' } },
    activity: { type: 'array', items: { type: 'object' } },
    usage: { type: 'object' },
    limits: { type: 'object' },
    proposals: { type: 'array', items: { type: 'object' } },
  },
});

export const MODEL_DECISION_SCHEMA = Object.freeze({
  oneOf: [
    {
      type: 'object', required: ['type', 'tool', 'arguments'],
      properties: {
        type: { const: 'tool' }, tool: { type: 'string' }, arguments: { type: 'object' },
        purpose: { type: 'string' },
      },
    },
    {
      type: 'object', required: ['type', 'answer'],
      properties: {
        type: { const: 'final' }, answer: { type: 'string' }, confidence: { type: 'number', minimum: 0, maximum: 1 },
        evidenceIds: { type: 'array', items: { type: 'string' } },
        hypothesisIds: { type: 'array', items: { type: 'string' } },
        hypotheses: { type: 'array', items: { type: 'object' } },
        // `suggestedActions` is model-authored advisory data. The public prompt
        // only promises an array, and models can reasonably emit prose here.
        // Accept prose at this boundary so an otherwise valid final answer is
        // not discarded; sanitizeActions() still admits only reviewed action
        // objects before anything reaches the executable/UI action surface.
        suggestedActions: { type: 'array', items: { anyOf: [{ type: 'object' }, { type: 'string' }] } },
        proposals: { type: 'array', maxItems: 8, items: PROPOSAL_DRAFT_SCHEMA },
        followups: { type: 'array', items: { type: 'string' } },
      },
    },
  ],
});

export function aiBudget(mode, overrides = {}) {
  const base = AI_BUDGETS[AI_MODES.includes(mode) ? mode : 'chat'];
  const out = { ...base };
  for (const key of Object.keys(base)) {
    if (overrides[key] == null) continue;
    const value = overrides[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    const minimum = key === 'timeoutMs' || key === 'contextBytes' ? 1 : 0;
    out[key] = Math.min(base[key], Math.max(minimum, Math.floor(value)));
  }
  return out;
}

export class AIError extends Error {
  constructor(type, message, details = null) {
    super(message);
    this.name = 'AIError';
    this.type = AI_ERROR_TYPES.includes(type) ? type : 'provider_error';
    this.details = details;
  }
}

// Only the external turn deadline is a budget error. Provider-local timers
// remain model timeouts (#4451, issue-4451-ai-transport-timeout-reason.test.mjs).
export function aiInterruptionError(reason) {
  const timedOut = reason === 'timeout';
  return new AIError(
    timedOut ? 'budget_exhausted' : 'cancelled',
    timedOut ? 'The AI investigation timed out.' : 'AI investigation was cancelled.',
  );
}
