/* Counts engine fallbacks in the page and in every worker, and can forbid them.
 *
 * A worker keeps its own telemetry and may end before anybody asks for it, so
 * the served copy of wasm-telemetry.js reports each event over a channel. In
 * forbidden mode the event also throws: a result that JavaScript computed in
 * place of the engine can then never reach the screen. The repository file is
 * not changed. */
import fs from 'node:fs';

const TELEMETRY = 'js/core/wasm-telemetry.js';
const HEAD = 'export function recordFallback(reasonCode, errOrOpts = undefined) {';
export const FALLBACK_CHANNEL = 'hex-probe-fallbacks';

/* `recordFallback` also counts swallowed UI and storage errors. Those carry a
 * place such as `app:catch_L1770`; an engine event is `domain:reason`, where
 * the reason says why the engine did not answer. */
export const ENGINE_REASON = /(?:^|:)(?:wasm_\w+|wasm|unavailable|not_available|init_exception|exception|throw|error|oom|alloc\w*|scratch\w*|invalid_\w+|status_\w+|status|failed|trap\w*|unsupported|capacity\w*|limit\w*|overflow|too_large)(?::|$)|_WASM_/i;
export const isEngineFallback = (key) => ENGINE_REASON.test(key) && !/catch_L\d+$/.test(key);

export function forbidEngineFallbacks(forbid) {
  return (rel, file) => {
    if (rel !== TELEMETRY) return null;
    const source = fs.readFileSync(file, 'utf8');
    if (!source.includes(HEAD)) throw new Error('recordFallback has moved: update the probe');
    return source.replace(HEAD, `${HEAD}
  __probeFallback(String(reasonCode || 'UNKNOWN'));`) + `
const __probeChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('${FALLBACK_CHANNEL}') : null;
const __probeEngine = ${ENGINE_REASON};
function __probeFallback(key) {
  __probeChannel?.postMessage(key);
  if (${forbid} && __probeEngine.test(key) && !/catch_L\\d+$/.test(key)) {
    throw Object.assign(new Error('JS_FALLBACK_FORBIDDEN: ' + key), { code: 'JS_FALLBACK_FORBIDDEN' });
  }
}
`;
  };
}

export function summarizeFallbacks(counts) {
  const engine = {}, other = {};
  for (const [key, count] of Object.entries(counts || {})) (isEngineFallback(key) ? engine : other)[key] = count;
  const total = (record) => Object.values(record).reduce((sum, count) => sum + count, 0);
  return { engine, other, engineTotal: total(engine), otherTotal: total(other) };
}
