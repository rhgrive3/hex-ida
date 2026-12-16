import { AIError } from '../schema.js';

export const SAFE_PROVIDER_CAPABILITIES = Object.freeze({
  contextTokens: 32768,
  maxOutputTokens: 4096,
  maxTools: 10,
  maxRequestBytes: 64 * 1024,
  tpm: null,
  provider: 'unknown',
});

const DEFAULT_SEMANTIC_CONTEXT_BYTES = 128 * 1024;
// Safety margin kept free on the wire beyond the measured messages/tools overhead.
const WIRE_ENVELOPE_RESERVE_BYTES = 2048;
// Smallest semantic-context budget semanticBudgetFor() offers; anything less is
// rejected as context_too_large.
const MIN_SEMANTIC_CONTEXT_BYTES = 4096;

export function providerCapabilities(provider, request) {
  const supplied = typeof provider?.getCapabilities === 'function' ? provider.getCapabilities(request) : provider?.capabilities;
  return { ...SAFE_PROVIDER_CAPABILITIES, ...(supplied || {}) };
}

export function measureWirePayload({ messages = [], context = {}, tools = [], meta = {} } = {}) {
  const semanticContextBytes = serializedByteLength(context);
  const toolSchemaBytes = serializedByteLength(tools);
  const historyBytes = serializedByteLength(messages);
  const wireBytes = serializedByteLength({ ...meta, messages, context, tools });
  return {
    semanticContextBytes, toolSchemaBytes, historyBytes, wireBytes,
    estimatedInputTokens: Math.ceil(wireBytes / 4),
  };
}

export function assertWireBudget(payload, capabilities = SAFE_PROVIDER_CAPABILITIES) {
  const usage = measureWirePayload(payload);
  const { maxBytes, contextTokens, outputTokens, inputTokens } = wireLimits(capabilities);
  if (inputTokens <= 0) {
    throw new AIError('context_too_large', 'The provider token window leaves no input-token capacity.', { ...usage, maxBytes, contextTokens, outputTokens, maxTokens: 0 });
  }
  const maxTokens = inputTokens;
  if (usage.wireBytes > maxBytes || usage.estimatedInputTokens > maxTokens) {
    throw new AIError('context_too_large', 'The complete provider payload exceeds the safe input budget.', { ...usage, maxBytes, maxTokens });
  }
  return usage;
}

export function semanticBudgetFor({ messages = [], tools = [], meta = {}, capabilities = SAFE_PROVIDER_CAPABILITIES, configuredBytes = DEFAULT_SEMANTIC_CONTEXT_BYTES } = {}) {
  const { maxBytes, contextTokens, outputTokens, inputTokens } = wireLimits(capabilities);
  if (inputTokens <= 0) {
    throw new AIError('context_too_large', 'The provider token window leaves no input-token capacity.', {
      maxBytes, contextTokens, outputTokens, maxTokens: 0,
    });
  }

  // assertWireBudget() estimates input usage as ceil(wireBytes / 4).  Mirror
  // that exact integer-token ceiling here so ContextBroker is never invited
  // to build context that the next wire-budget check must reject (#4564).
  const maxTokens = Math.max(1, inputTokens);
  const tokenWireBytes = Math.floor(maxTokens) * 4;
  const wireCeiling = Math.min(maxBytes, tokenWireBytes);
  const overhead = serializedByteLength({ ...meta, messages, context: {}, tools });
  const available = wireCeiling - overhead - WIRE_ENVELOPE_RESERVE_BYTES;
  if (available < MIN_SEMANTIC_CONTEXT_BYTES) {
    throw new AIError('context_too_large', 'Messages and tool schemas leave no safe semantic-context budget.', {
      maxBytes, maxTokens, tokenWireBytes, wireCeiling, overhead, available,
    });
  }
  return Math.min(positiveLimit(configuredBytes, DEFAULT_SEMANTIC_CONTEXT_BYTES), available);
}

/**
 * Request-byte and token limits from provider capabilities, each falling back
 * to the safe default when missing or malformed. `inputTokens` is the token
 * window left for input once the output reservation is taken; callers must
 * reject a non-positive value.
 */
function wireLimits(capabilities) {
  const maxBytes = positiveLimit(capabilities.maxRequestBytes, SAFE_PROVIDER_CAPABILITIES.maxRequestBytes);
  const contextTokens = positiveLimit(capabilities.contextTokens, SAFE_PROVIDER_CAPABILITIES.contextTokens);
  const outputTokens = nonNegativeLimit(capabilities.maxOutputTokens, SAFE_PROVIDER_CAPABILITIES.maxOutputTokens);
  return { maxBytes, contextTokens, outputTokens, inputTokens: contextTokens - outputTokens };
}

/*
 * Size of the payload as it is actually serialized onto the wire.
 *
 * This used to measure `JSON.stringify(jsonSafe(value))`. `jsonSafe` is a
 * presentation helper: it keeps the first 1000 array items, the first 200 keys
 * of an object, and 10 levels of depth. `WorkerAIProvider.nextTurn()` sends the
 * real `messages` / `context` / `tools` through `requestJSON()` with no such
 * truncation, so anything past those limits was measured as zero and a request
 * far over `maxRequestBytes` passed `assertWireBudget()` (#1303).
 *
 * The replacer keeps `jsonSafe`'s BigInt spelling so a payload carrying
 * addresses is still measurable, but nothing is dropped.
 */
function wireReplacer(_key, value) {
  return typeof value === 'bigint' ? `0x${value.toString(16)}` : value;
}

const UTF8_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function utf8ByteLength(str) {
  let ascii = true;
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) >= 0x80) { ascii = false; break; }
  }
  if (ascii) return str.length;
  if (UTF8_ENCODER) return UTF8_ENCODER.encode(str).byteLength;
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) { bytes += 1; continue; }
    if (code <= 0x7ff) { bytes += 2; continue; }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i += 1; continue; }
    }
    bytes += 3;
  }
  return bytes;
}

export function serializedByteLength(value) {
  let text;
  try {
    text = JSON.stringify(value, wireReplacer);
  } catch (error) {
    // A payload that cannot be serialized cannot be sent either. Fail closed
    // rather than reporting a size for something that has none.
    throw new AIError('provider_error', 'The AI payload could not be serialized for budget measurement.', { reason: String(error?.message || error) });
  }
  return utf8ByteLength(text ?? 'null');
}
function nonNegativeLimit(value, fallback) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback; }
function positiveLimit(value, fallback) { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback; }
