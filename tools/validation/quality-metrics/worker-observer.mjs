// Loaded with --import in each isolated case and inherited by the product's
// worker_threads. Diagnostics travel separately from product RPC messages.
import { BroadcastChannel, isMainThread, threadId, workerData } from 'node:worker_threads';
import { getHexEngineExports, getHexEngineStatus } from '../../../js/core/hex-engine-wasm.js';
import { getPageBroker } from '../../../js/core/wasm-page-broker.js';
import { getFallbackCounts, getWasmCallCounts, registerWasmTrapObserver } from '../../../js/core/wasm-telemetry.js';

function observeEngine() {
  const traps = [];
  registerWasmTrapObserver(reason => traps.push(reason));
  return () => {
    const status = getHexEngineStatus();
    const memory = status.ready ? getHexEngineExports()?.memory : null;
    // An explicitly uninitialized engine owns no arena. Failure to read a
    // live arena is missing evidence, not a zero-byte measurement.
    const wasmLinearMemoryBytes = memory ? getPageBroker(memory).byteLength
      : status.failed || status.ready ? null : 0;
    return { wasmLinearMemoryBytes, calls: getWasmCallCounts(), fallbacks: getFallbackCounts(), traps: traps.slice() };
  };
}

export const readEngine = observeEngine();
const channelName = id => `hex-quality-${process.pid}-${id}`;

if (!isMainThread && workerData?.url) {
  // Classic scripts in the Node transport run via vm.runInThisContext, which
  // cannot resolve the browser's import() bridge. Supply the shipped module.
  const legacy = workerData.type === 'classic';
  if (legacy) globalThis.__HEX_ENGINE_BRIDGE__ = await import('../../../js/core/hex-engine-bridge.js');
  const channel = new BroadcastChannel(channelName(threadId));
  channel.onmessage = () => {
    // worker-legacy.js owns a classic-script lexical Map of cached byte pages.
    // The platform worker exposes its counters through Backend.memoryStats().
    const legacyBytes = legacy && typeof blocks !== 'undefined'
      ? [...blocks.values()].reduce((sum, page) => sum + page.byteLength, 0) : null;
    channel.postMessage({ ...readEngine(), legacyBytes });
  };
  channel.unref();
}

export function readWorker(worker) {
  const thread = worker.thread;
  if (!worker.ready || thread.threadId < 0) return Promise.resolve(null);
  return new Promise(resolve => {
    const channel = new BroadcastChannel(channelName(thread.threadId));
    const exited = () => finish(null);
    function finish(value) {
      thread.off('exit', exited);
      channel.close();
      resolve(value);
    }
    thread.once('exit', exited);
    channel.onmessage = event => finish(event.data);
    channel.postMessage('sample');
  });
}
