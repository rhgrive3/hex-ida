// @ts-check
import { recordFallback } from './wasm-telemetry.js';

// Long analysis passes are written once as generators. Each `yield` marks a
// point where no scratch memory is borrowed and no shared state is half
// written, so the same pass can run to completion (runSteps) or hand the
// thread back between steps (paceSteps) with an identical result.

/**
 * @template T
 * @param {Generator<void, T, void>} steps
 * @returns {T}
 */
export function runSteps(steps) {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

// Timers are clamped to 4 ms and to 1 s in a hidden tab, which would turn a
// few hundred short steps into minutes. A message task is not clamped.
/** @returns {{ wait: () => Promise<void>, close: () => void }} */
function createTurnQueue() {
  // Node drains a whole message queue in one turn, so it needs its own form.
  const immediate = /** @type {any} */ (globalThis).setImmediate;
  if (typeof immediate === 'function') {
    return { wait:() => new Promise(resolve => { immediate(resolve); }), close() {} };
  }
  if (typeof MessageChannel !== 'function') {
    // clock-ok: cooperative event-loop yield (never alters analysis results)
    return { wait:() => new Promise(resolve => { setTimeout(resolve, 0); }), close() {} };
  }
  const { port1, port2 } = new MessageChannel();
  /** @type {null | (() => void)} */
  let wake = null;
  port1.onmessage = () => { const resolve = wake; wake = null; resolve?.(); };
  return {
    wait:() => new Promise(resolve => { wake = resolve; port2.postMessage(0); }),
    close() { port1.close(); port2.close(); },
  };
}

/** Let pending input and painting run before the next piece of work. */
export async function nextTurn() {
  const turns = createTurnQueue();
  try { await turns.wait(); } finally { turns.close(); }
}

/**
 * Run a pass on a shared thread. Control returns to the event loop at the
 * first step that ends after `budgetMs` of continuous work.
 * @template T
 * @param {Generator<void, T, void>} steps
 * @param {{ isCancelled?: () => boolean, budgetMs?: number, turn?: (() => Promise<void>) | null }} [options]
 *   `turn`: awaited after each pause, for a pass that gives way to another one.
 * @returns {Promise<{ cancelled: false, value: T } | { cancelled: true, value: null }>}
 */
export async function paceSteps(steps, { isCancelled = () => false, budgetMs = 12, turn = null } = {}) {
  const turns = createTurnQueue();
  const cancelSteps = () => {
    try {
      steps.return(/** @type {any} */ (undefined));
    } catch (error) {
      // #10223: a throwing generator finally must leave cancellation intact
      // and report the cleanup failure once (wasm-suite-integration.test.mjs).
      recordFallback('paceSteps:cancel_cleanup_failed', error);
    }
    return { cancelled:true, value:null };
  };
  try {
    // clock-ok: decides only when to yield, never what is computed
    let began = performance.now();
    for (;;) {
      if (isCancelled()) return cancelSteps();
      const step = steps.next();
      if (step.done) {
        return isCancelled() ? { cancelled:true, value:null } : { cancelled:false, value:step.value };
      }
      // clock-ok: decides only when to yield, never what is computed
      if (performance.now() - began < budgetMs) continue;
      await turns.wait();
      if (turn) await turn();
      if (isCancelled()) return cancelSteps();
      // clock-ok: decides only when to yield, never what is computed
      began = performance.now();
    }
  } finally {
    turns.close();
  }
}
