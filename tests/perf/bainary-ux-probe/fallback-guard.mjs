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

/* `recordFallback` also counts swallowed errors of the screen and of storage.
 * These parts compute no analysis. Every other key is an engine event, also a
 * place such as `hexsig-wasm-runner:catch_L306`: an unknown reason must fail
 * the run instead of passing unseen. */
export const NOT_ENGINE = /^(?:ui|app|router|session|session-persistence|delta-session|workspace|notes-idb|product-base|navigation|export-interop|viewer|panels-base|tools-base|page-inspector|class-tree|v6-workbench-bridge|assistant-host|chatgpt-[a-z-]+|gemini|planner|plugins|plugin-api-core|remote-[a-z]+|client|iframe-worker-pool|parent-worker-runtime):/i;
/* The engine rejected a function. The screen then says so and offers Assembly;
 * the scenario fails when it shows the JavaScript renderer instead. */
export const REFUSAL = /^decompile:wasm_status_[34]$/;
export const isEngineFallback = (key) => !NOT_ENGINE.test(key) && !REFUSAL.test(key);

export function forbidEngineFallbacks(forbid) {
  return (rel, file) => {
    if (rel !== TELEMETRY) return null;
    const source = fs.readFileSync(file, 'utf8');
    if (!source.includes(HEAD)) throw new Error('recordFallback has moved: update the probe');
    return source.replace(HEAD, `${HEAD}
  __probeFallback(String(reasonCode || 'UNKNOWN'));`) + `
const __probeChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('${FALLBACK_CHANNEL}') : null;
const __probeOther = ${NOT_ENGINE}, __probeRefusal = ${REFUSAL};
function __probeFallback(key) {
  __probeChannel?.postMessage(key);
  if (${forbid} && !__probeOther.test(key) && !__probeRefusal.test(key)) {
    throw Object.assign(new Error('JS_FALLBACK_FORBIDDEN: ' + key), { code: 'JS_FALLBACK_FORBIDDEN' });
  }
}
`;
  };
}

export function summarizeFallbacks(counts) {
  const engine = {}, other = {}, refusals = {};
  for (const [key, count] of Object.entries(counts || {})) (REFUSAL.test(key) ? refusals : isEngineFallback(key) ? engine : other)[key] = count;
  const total = (record) => Object.values(record).reduce((sum, count) => sum + count, 0);
  return { engine, other, refusals, engineTotal: total(engine), otherTotal: total(other) };
}
