import { composePrompt } from '../prompts/compose.js';
import { AI_TOOL_NAMES, SCOPED_AI_TOOL_NAMES } from '../tools/names.js';
import { clientSafeCapabilities, clientToolBudget, resolveInferenceAdapter } from './worker-adapters.js';
import { finalResultTool, normalizeAIInteraction, normalizeAITurnRequest, promptWorkbench } from './worker-protocol.js';
import {
  acquireDistributedQuota, byteLength, HttpError, isJsonRequest, isRetryableUpstreamFailure,
  jsonError, jsonResponse, MAX_CONTEXT_CHARS, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, MAX_UPSTREAM_ATTEMPTS,
  readLimitedText, readUpstreamFailure, releaseDistributedQuota, REQUEST_TIMEOUT_MS,
  upstreamError, waitForRetry,
} from './worker-transport.js';

const SERVER_ALLOWED_TOOLS = new Set([...AI_TOOL_NAMES, ...SCOPED_AI_TOOL_NAMES]);
const VALID_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const MAX_SCHEMA_NODES = 256;
const MAX_SCHEMA_PROPERTIES = 64;
const MAX_SCHEMA_BRANCHES = 8; // sanitizeToolSchema keeps the same number.
const DISALLOWED_SCHEMA_KEYWORDS = ['allOf', '$ref', 'patternProperties', '$defs', 'definitions'];

function validateToolSchema(schema, depth = 0, state = { nodes: 0 }) {
  if (depth > 8) return 'Tool inputSchema exceeds maximum nesting depth.';
  state.nodes += 1;
  if (state.nodes > MAX_SCHEMA_NODES) return `Tool inputSchema exceeds maximum node count (${MAX_SCHEMA_NODES}).`;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return 'Tool inputSchema must be an object.';
  if (depth === 0 && schema.type !== 'object') return 'Top-level tool inputSchema.type must be "object".';
  if (schema.type !== undefined && (typeof schema.type !== 'string' || !VALID_SCHEMA_TYPES.has(schema.type))) {
    return `Tool inputSchema.type "${String(schema.type)}" is invalid.`;
  }
  for (const keyword of DISALLOWED_SCHEMA_KEYWORDS) {
    if (Object.hasOwn(schema, keyword) && schema[keyword] !== undefined) {
      return `Tool inputSchema keyword "${keyword}" is not allowed.`;
    }
  }
  // REG-AI-SERVER-TOOL-PARITY: find_field_reads and four other canonical tools
  // use anyOf, and one rejected tool fails the whole turn.
  // Regression: tests/audit-t03-security.test.mjs.
  for (const keyword of ['anyOf', 'oneOf']) {
    const branches = schema[keyword];
    if (branches === undefined) continue;
    if (!Array.isArray(branches) || branches.length === 0 || branches.length > MAX_SCHEMA_BRANCHES) {
      return `Tool inputSchema.${keyword} must be an array of 1 to ${MAX_SCHEMA_BRANCHES} schemas.`;
    }
    for (const branch of branches) {
      const err = validateToolSchema(branch, depth + 1, state);
      if (err) return err;
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    const nested = validateToolSchema(schema.additionalProperties, depth + 1, state);
    if (nested) return nested;
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((r) => typeof r !== 'string' || !r))) {
    return 'Tool inputSchema.required must be an array of non-empty strings.';
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    return 'Tool inputSchema.enum must be a non-empty array.';
  }
  if (schema.minLength !== undefined && (!Number.isSafeInteger(schema.minLength) || schema.minLength < 0)) {
    return 'Tool inputSchema.minLength must be a non-negative integer.';
  }
  if (schema.maxLength !== undefined && (!Number.isSafeInteger(schema.maxLength) || schema.maxLength < 0)) {
    return 'Tool inputSchema.maxLength must be a non-negative integer.';
  }
  if (schema.minLength !== undefined && schema.maxLength !== undefined && schema.minLength > schema.maxLength) {
    return 'Tool inputSchema.minLength must not exceed maxLength.';
  }
  if (schema.properties !== undefined) {
    if (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
      return 'Tool inputSchema.properties must be an object.';
    }
    const propEntries = Object.values(schema.properties);
    if (propEntries.length > MAX_SCHEMA_PROPERTIES) {
      return `Tool inputSchema.properties exceeds maximum property count (${MAX_SCHEMA_PROPERTIES}).`;
    }
    for (const propSchema of propEntries) {
      const err = validateToolSchema(propSchema, depth + 1, state);
      if (err) return err;
    }
  }
  if (schema.type === 'array' && schema.items !== undefined) {
    const err = validateToolSchema(schema.items, depth + 1, state);
    if (err) return err;
  } else if (schema.type === 'array' && schema.items === undefined) {
    return 'Tool inputSchema with type "array" must define an items schema object.';
  } else if (schema.items !== undefined) {
    const err = validateToolSchema(schema.items, depth + 1, state);
    if (err) return err;
  }
  return null;
}

function validateServerTools(rawTools) {
  if (rawTools === undefined || rawTools === null) return null;
  if (!Array.isArray(rawTools)) return { code: 'invalid_tool_schema', message: 'tools must be an array.' };
  for (const raw of rawTools) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { code: 'invalid_tool', message: 'Each tool entry must be an object.' };
    }
    if (typeof raw.name !== 'string' || !SERVER_ALLOWED_TOOLS.has(raw.name)) {
      return { code: 'invalid_tool', message: `Tool "${String(raw.name)}" is not in the server allowlist.` };
    }
    if (raw.inputSchema !== undefined) {
      const schemaError = validateToolSchema(raw.inputSchema);
      if (schemaError) return { code: 'invalid_tool_schema', message: schemaError };
    }
  }
  return null;
}

export function handleAICapabilities(request, env) {
  if (request.method !== 'GET') return jsonError(405, 'method_not_allowed', 'Only GET is allowed.', { Allow: 'GET' });
  const adapter = resolveInferenceAdapter(env);
  return jsonResponse({ configured: adapter.configured, capabilities: clientSafeCapabilities(adapter.capabilities) });
}

export async function handleAITurn(request, env, auth = null) {
  if (request.method !== 'POST') return jsonError(405, 'method_not_allowed', 'Only POST is allowed.', { Allow: 'POST' });
  if (!isJsonRequest(request)) return jsonError(415, 'unsupported_media_type', 'Content-Type must be application/json.');
  const adapter = resolveInferenceAdapter(env);
  if (!adapter.configured) return jsonError(503, 'service_not_configured', `The ${adapter.id} analysis service is not configured.`);
  if (auth && (typeof auth.sid !== 'string' || !auth.sid.trim())) {
    return jsonError(401, 'invalid_session', 'Verified session identity is required.');
  }

  let incoming;
  try { incoming = JSON.parse(await readLimitedText(request, MAX_REQUEST_BYTES, { signal: request.signal })); }
  catch (error) {
    if (error?.name === 'AbortError' || request.signal?.aborted) return jsonError(499, 'client_cancelled', 'The client disconnected while reading the request.');
    return error instanceof HttpError ? jsonError(error.status, error.code, error.message) : jsonError(400, 'invalid_json', 'The request body must contain valid JSON.');
  }
  const clientToolLimit = clientToolBudget(adapter.capabilities.maxTools);
  if (Array.isArray(incoming?.tools) && incoming.tools.length > clientToolLimit) {
    return jsonError(422, 'tool_budget_exceeded', `This provider accepts at most ${clientToolLimit} client tool(s) alongside the required final-result tool.`);
  }
  // T03-4c: enforce canonical server-side tool allowlist and schema validation
  // on raw client input before normalization silently strips or coerces fields.
  const toolValidationError = validateServerTools(incoming?.tools);
  if (toolValidationError) {
    return jsonError(422, toolValidationError.code, toolValidationError.message);
  }
  let payload;
  try { payload = normalizeAITurnRequest(incoming); }
  catch (error) { return error instanceof HttpError ? jsonError(error.status, error.code, error.message) : jsonError(400, 'invalid_request', 'The AI turn request is invalid.'); }

  if (payload.tools.length > clientToolLimit) {
    return jsonError(422, 'tool_budget_exceeded', `This provider accepts at most ${clientToolLimit} client tool(s) alongside the required final-result tool.`);
  }

  const quotaSid = auth?.sid ? auth.sid.trim() : payload.sessionId;
  const quota = await acquireDistributedQuota(request, env, quotaSid, auth);
  if (quota.response) return quota.response;
  let quotaReleased = false;
  const releaseQuota = async () => { if (quotaReleased) return; quotaReleased = true; await releaseDistributedQuota(quota.lease); };
  const upstreamAbort = new AbortController();
  const timeout = setTimeout(() => upstreamAbort.abort(new Error('AI turn timed out.')), REQUEST_TIMEOUT_MS);
  const abortOnDisconnect = () => upstreamAbort.abort(new Error('Client disconnected.'));
  request.signal.addEventListener('abort', abortOnDisconnect, { once: true });
  if (request.signal.aborted) abortOnDisconnect();
  const cleanup = async () => { clearTimeout(timeout); request.signal.removeEventListener('abort', abortOnDisconnect); await releaseQuota(); };
  let interaction;
  try {
    if (upstreamAbort.signal.aborted) {
      return jsonError(499, 'client_cancelled', 'The client disconnected before the provider request started.');
    }

    const prompt = composePrompt({
      mode: payload.mode, style: payload.style, scope: payload.effectiveScope,
      question: payload.goal, task: payload.task, intent: payload.intent,
      context: promptWorkbench(payload.context),
    });
    const tools = [...payload.tools, finalResultTool()];
    const upstreamRequest = adapter.build({ payload, systemInstruction: prompt.system, tools });
    const upstreamBody = JSON.stringify(upstreamRequest);
    const upstreamLimit = positiveLimit(adapter.capabilities.maxRequestBytes, MAX_CONTEXT_CHARS);
    if (byteLength(upstreamBody) > upstreamLimit) {
      return jsonError(413, 'request_too_large', 'The provider request exceeds its configured transport limit.');
    }

    let upstream = null;
    for (let attempt = 1; attempt <= MAX_UPSTREAM_ATTEMPTS; attempt++) {
      try {
        upstream = await fetch(adapter.endpoint, { method: 'POST', headers: adapter.headers, body: upstreamBody, signal: upstreamAbort.signal });
      } catch {
        if (upstreamAbort.signal.aborted) {
          return request.signal.aborted
            ? jsonError(499, 'client_cancelled', 'The client disconnected during the provider request.')
            : jsonError(504, 'upstream_timeout', 'The analysis service did not respond in time.');
        }
        if (attempt === MAX_UPSTREAM_ATTEMPTS) return jsonError(502, 'upstream_unavailable', 'The analysis service could not be reached after retrying.');
        if (!await waitForRetry(attempt, null, upstreamAbort.signal)) {
          return request.signal.aborted
            ? jsonError(499, 'client_cancelled', 'The client disconnected during the provider request.')
            : jsonError(504, 'upstream_timeout', 'The analysis service did not respond in time.');
        }
        continue;
      }
      if (upstream.ok) break;
      const failure = await readUpstreamFailure(upstream, responseByteLimit(adapter, payload.mode), { signal: upstreamAbort.signal });
      if (upstreamAbort.signal.aborted) {
        return request.signal.aborted
          ? jsonError(499, 'client_cancelled', 'The client disconnected during the provider request.')
          : jsonError(504, 'upstream_timeout', 'The analysis service did not respond in time.');
      }
      if (!isRetryableUpstreamFailure(upstream.status, failure.code) || attempt === MAX_UPSTREAM_ATTEMPTS) return upstreamError(upstream.status, failure.code, upstream.headers.get('retry-after'));
      if (!await waitForRetry(attempt, upstream.headers.get('retry-after'), upstreamAbort.signal)) {
        return request.signal.aborted
          ? jsonError(499, 'client_cancelled', 'The client disconnected during the provider request.')
          : jsonError(504, 'upstream_timeout', 'The analysis service did not respond in time.');
      }
    }
    if (!upstream?.ok) return jsonError(502, 'upstream_error', 'The analysis service returned an unexpected error.');
    // The provider response is untrusted transport input: materialize it under
    // the same class of byte ceiling the request path enforces (#6144).
    try { interaction = adapter.normalize(JSON.parse(await readLimitedText(upstream, responseByteLimit(adapter, payload.mode), { signal: upstreamAbort.signal }))); }
    catch (error) {
      // readLimitedText can reject on Content-Length before it acquires a reader.
      // Close that still-unconsumed upstream body before releasing the request
      // quota so an oversized response cannot keep its transport alive (#6144).
      try { await upstream.body?.cancel(); } catch {}
      if (upstreamAbort.signal.aborted) {
        return request.signal.aborted
          ? jsonError(499, 'client_cancelled', 'The client disconnected during the provider request.')
          : jsonError(504, 'upstream_timeout', 'The analysis service did not respond in time.');
      }
      return jsonError(502, 'invalid_model_output', 'The model returned malformed JSON.');
    }
  } finally {
    await cleanup();
  }
  try {
    const decision = normalizeAIInteraction(interaction, payload.tools.map((tool) => tool.name));
    return jsonResponse({ decision, capabilities: clientSafeCapabilities(adapter.capabilities) });
  } catch (error) {
    return jsonError(502, 'invalid_model_output', error?.message || 'The model response did not follow the Hex turn protocol.');
  }
}

function positiveLimit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Worker-owned transport ceiling for a single upstream response body. It is
// deliberately independent of provider generation limits: HTTP errors, proxies,
// and malformed providers never renegotiate this boundary (#6144).
function responseByteLimit(adapter, mode = 'chat') {
  const configuredMaxOutputTokens = Number(adapter?.capabilities?.maxOutputTokens);
  // Provider adapters cap each turn at 4,096 chat or 8,192 agent tokens.
  // Apply that effective cap before multiplying so a merely finite but huge
  // capability value cannot turn the byte limit into Infinity (#6144).
  const providerMaxOutputTokens = mode === 'agent' ? 8192 : 4096;
  const maxOutputTokens = Number.isFinite(configuredMaxOutputTokens) && configuredMaxOutputTokens > 0
    ? Math.min(configuredMaxOutputTokens, providerMaxOutputTokens)
    : 0;
  const tokenEnvelope = maxOutputTokens * 16;
  return Math.max(tokenEnvelope, MAX_RESPONSE_BYTES);
}
