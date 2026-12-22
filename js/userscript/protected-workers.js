import { PROTECTED_WORKER_ASSETS } from '../../.runtime-build/embedded-assets.js';
import { runtimeHostSnapshotFromGlobals, runtimeLocationFromSnapshot } from './runtime-host-location.js';

const CAPSTONE_WASM_BOOTSTRAP = '__hex_capstone_wasm__';
const HEX_ENGINE_WASM_BOOTSTRAP = '__hex_engine_wasm__';
const PROTECTED_LOGICAL_ORIGIN = 'https://hex.invalid';
const NESTED_WORKER_BOOTSTRAP = '__hex_nested_worker_runtime__';
const PLATFORM_WORKER = 'js/platform/worker.js';
const ENGINE_WORKER = 'js/platform/engine-worker.js';
const X86_REVALIDATION_WORKER = 'js/targets/architecture/x86_64/semantic-revalidation-worker.js';
const CAPSTONE_CLASSIC_WORKERS = new Set([
  'js/worker.js',
  'js/platform/capstone-probe-worker.js',
  'js/platform/capstone-disasm-worker.js',
  X86_REVALIDATION_WORKER,
]);

export function installProtectedWorkers() {
  if (globalThis.__HEX_WORKER_RUNTIME__) return globalThis.__HEX_WORKER_RUNTIME__;
  const NativeWorker = globalThis.Worker;
  if (!NativeWorker) throw new Error('Web Workers are unavailable in this browser.');

  const hostLocation = runtimeLocationFromSnapshot(runtimeHostSnapshotFromGlobals());
  const urls = new Map();
  const revoke = [];
  let installedWorker = null;
  let runtime = null;
  let ownedByRuntime = false;
  const hadPrevHexEngineBytes = Object.prototype.hasOwnProperty.call(globalThis, '__HEX_ENGINE_WASM_BYTES__');
  const prevHexEngineBytes = globalThis.__HEX_ENGINE_WASM_BYTES__;
  let installedHexEngineBytes = false;
  const restoreHexEngineBytes = () => {
    if (!installedHexEngineBytes) return;
    installedHexEngineBytes = false;
    try {
      if (hadPrevHexEngineBytes) globalThis.__HEX_ENGINE_WASM_BYTES__ = prevHexEngineBytes;
      else delete globalThis.__HEX_ENGINE_WASM_BYTES__;
    } catch {}
  };
  try {
    const wasmBytes = decodeArrayBuffer(PROTECTED_WORKER_ASSETS.wasm);
    const hexEngineWasmBytes = typeof PROTECTED_WORKER_ASSETS.hexEngineWasm === 'string' && PROTECTED_WORKER_ASSETS.hexEngineWasm.length > 0
      ? decodeArrayBuffer(PROTECTED_WORKER_ASSETS.hexEngineWasm)
      : null;
    if (hexEngineWasmBytes) {
      globalThis.__HEX_ENGINE_WASM_BYTES__ = hexEngineWasmBytes;
      installedHexEngineBytes = true;
    }
    const wasmURL = workerStage('protected worker WASM Blob', () =>
      URL.createObjectURL(new Blob([wasmBytes], { type: 'application/wasm' })));
    revoke.push(wasmURL);

    // REG-SCAN-BLOB (issue-5016-protected-workers-origin-guard.mjs): relative imports
    // from blob: URLs fail. Supply the shared bridge and bootstrap bytes to
    // both scan entry points, leaving other classic workers untouched.
    const scanPaths = new Set();
    for (const [path, source] of Object.entries(PROTECTED_WORKER_ASSETS.classic)) {
      const parts = [logicalWorkerPrelude(path)];
      if (CAPSTONE_CLASSIC_WORKERS.has(path)) parts.push(capstonePrelude(wasmURL));
      if (hexEngineWasmBytes && PROTECTED_WORKER_ASSETS.scanBridge &&
          (path === 'js/scan-worker.js' || path === 'js/worker.js')) {
        scanPaths.add(path);
        parts.push(hexEngineWasmPrelude(), PROTECTED_WORKER_ASSETS.scanBridge, '\n');
      }
      parts.push(source);
      const url = workerStage(`protected classic worker Blob (${path})`, () =>
        URL.createObjectURL(new Blob(parts, { type: 'text/javascript' })));
      urls.set(path, url);
      revoke.push(url);
    }
    const modulePaths = new Set();
    for (const [path, source] of Object.entries(PROTECTED_WORKER_ASSETS.modules)) {
      modulePaths.add(path);
      const prelude = path === PLATFORM_WORKER ? nestedWorkerPrelude() : '';
      const hexPrelude = hexEngineWasmBytes ? hexEngineWasmPrelude() : '';
      const url = workerStage(`protected module worker Blob (${path})`, () =>
        URL.createObjectURL(new Blob([logicalWorkerPrelude(path), hexPrelude, prelude, source], { type: 'text/javascript' })));
      urls.set(path, url);
      revoke.push(url);
    }

    function HexWorker(value, options) {
      const path = logicalPath(value, hostLocation);
      const local = path && urls.get(path);
      // Only this integrity-bound asset is an IIFE. Keep caller options
      // unchanged for every unbound/remote Worker and other embedded Workers.
      const resolvedOptions = local && path === ENGINE_WORKER
        ? { ...options, type: 'classic' }
        : options;
      const worker = new NativeWorker(local || value, resolvedOptions);

      /* In the ChatGPT sandbox these workers themselves run from blob: URLs.
         WebKit has repeatedly been fragile when Emscripten then fetches another
         blob: URL for capstone.wasm. The WASM bytes are already integrity-bound
         inside the protected runtime, so hand them to Capstone directly. Keep
         the URL path in the prelude only as a compatibility fallback. */
      if (local && CAPSTONE_CLASSIC_WORKERS.has(path)) {
        bootstrapCapstone(worker, wasmBytes, path);
      }
      if (local && hexEngineWasmBytes && (modulePaths.has(path) || scanPaths.has(path))) {
        bootstrapHexEngine(worker, hexEngineWasmBytes, path);
      }
      if (local && path === PLATFORM_WORKER) {
        const semanticURL = urls.get(X86_REVALIDATION_WORKER);
        if (semanticURL) {
          const wasmBinary = wasmBytes.slice(0);
          try {
            worker.postMessage({
              t:NESTED_WORKER_BOOTSTRAP,
              semanticURL,
              wasmBinary,
            }, [wasmBinary]);
          } catch (error) {
            worker.terminate();
            throw new Error(`protected nested worker bootstrap (${path}): ${String(error?.message || error || 'failed')}`);
          }
        }
      }
      return worker;
    }

    HexWorker.prototype = NativeWorker.prototype;
    Object.setPrototypeOf(HexWorker, NativeWorker);
    Object.defineProperty(HexWorker, '__hexUserscriptWorker', { value: true });
    globalThis.Worker = HexWorker;
    installedWorker = HexWorker;

    let cleaned = false;
    const onPageHide = () => runtime.cleanup();
    runtime = {
      nativeWorker: NativeWorker,
      workers: urls,
      cleanup() {
        if (cleaned) return;
        cleaned = true;
        if (globalThis.Worker === HexWorker) globalThis.Worker = NativeWorker;
        restoreHexEngineBytes();
        revokeBlobURLs(revoke);
        if (globalThis.__HEX_WORKER_RUNTIME__ === runtime) delete globalThis.__HEX_WORKER_RUNTIME__;
        // A userscript host can refuse listener removal. The remaining
        // once-listener is inert because cleanup is already committed.
        try {
          if (typeof removeEventListener === 'function') removeEventListener('pagehide', onPageHide);
        } catch {
          globalThis.console?.warn?.('Could not detach worker pagehide listener.');
        }
      },
    };
    globalThis.__HEX_WORKER_RUNTIME__ = runtime;
    addEventListener('pagehide', onPageHide, { once: true });
    ownedByRuntime = true;
    return runtime;
  } finally {
    if (!ownedByRuntime) {
      if (installedWorker && globalThis.Worker === installedWorker) globalThis.Worker = NativeWorker;
      restoreHexEngineBytes();
      if (runtime && globalThis.__HEX_WORKER_RUNTIME__ === runtime) delete globalThis.__HEX_WORKER_RUNTIME__;
      revokeBlobURLs(revoke);
    }
  }
}

function revokeBlobURLs(urls) {
  for (const url of new Set(urls)) {
    try { URL.revokeObjectURL(url); } catch {}
  }
}

function bootstrapCapstone(worker, wasmBytes, path) {
  const wasmBinary = wasmBytes.slice(0);
  try {
    worker.postMessage({ t: CAPSTONE_WASM_BOOTSTRAP, wasmBinary }, [wasmBinary]);
  } catch (error) {
    worker.terminate();
    throw new Error(`protected worker WASM bootstrap (${path}): ${String(error?.message || error || 'failed')}`);
  }
}

function bootstrapHexEngine(worker, wasmBytes, path) {
  const wasmBinary = wasmBytes.slice(0);
  try {
    worker.postMessage({ t: HEX_ENGINE_WASM_BOOTSTRAP, wasmBinary }, [wasmBinary]);
  } catch (error) {
    worker.terminate();
    throw new Error(`protected worker Hex Engine WASM bootstrap (${path}): ${String(error?.message || error || 'failed')}`);
  }
}

function hexEngineWasmPrelude() {
  return `;(()=>{
const B=${JSON.stringify(HEX_ENGINE_WASM_BOOTSTRAP)};
addEventListener('message',e=>{const d=e.data;if(d&&d.t===B&&d.wasmBinary instanceof ArrayBuffer){globalThis.__HEX_ENGINE_WASM_BYTES__=d.wasmBinary;e.stopImmediatePropagation()}},true);
})();\n`;
}

function workerStage(name, operation) {
  try { return operation(); }
  catch (error) { throw new Error(`${name}: ${String(error?.message || error || 'failed')}`); }
}

function logicalPath(value, hostLocation) {
  try {
    if (!hostLocation.origin) return null;
    const url = new URL(String(value), hostLocation.href);
    // esbuild rewrites import.meta.url to a reserved .invalid origin before
    // encrypting the protected runtime. That synthetic URL is internal
    // provenance, not a network authority. Preserve the #5016 cross-origin
    // guard while allowing only this non-routable build sentinel to resolve
    // back to an embedded worker asset.
    if (url.origin !== hostLocation.origin && url.origin !== PROTECTED_LOGICAL_ORIGIN) return null;
    return url.pathname.replace(/^\//, '');
  } catch { return null; }
}

function logicalWorkerPrelude(path) {
  return `;Object.defineProperty(globalThis,'__HEX_PROTECTED_WORKER_LOGICAL_PATH__',{value:${JSON.stringify(path)},writable:false,configurable:false});\n`;
}

function nestedWorkerPrelude() {
  return `;(()=>{
const B=${JSON.stringify(NESTED_WORKER_BOOTSTRAP)},C=${JSON.stringify(CAPSTONE_WASM_BOOTSTRAP)};
addEventListener('message',e=>{
  const d=e.data;
  if(!d||d.t!==B)return;
  e.stopImmediatePropagation();
  const N=globalThis.Worker,U=String(d.semanticURL||''),W=d.wasmBinary;
  if(!U||!(W instanceof ArrayBuffer))throw new Error('protected nested worker bootstrap invalid');
  Object.defineProperty(globalThis,'__HEX_X86_SEMANTIC_REVALIDATION_WORKER_URL__',{value:U,writable:false,configurable:false});
  function H(v,o){
    const w=new N(v,o);
    if(String(v)===U){const b=W.slice(0);try{w.postMessage({t:C,wasmBinary:b},[b])}catch(err){w.terminate();throw err}}
    return w;
  }
  H.prototype=N.prototype;Object.setPrototypeOf(H,N);globalThis.Worker=H;
},true);
})();\n`;
}

function decodeArrayBuffer(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function capstonePrelude(wasmURL) {
  return `;(()=>{
const N=globalThis.URL,W=${JSON.stringify(wasmURL)},I=WebAssembly.instantiate.bind(WebAssembly),B=${JSON.stringify(CAPSTONE_WASM_BOOTSTRAP)};
const E=v=>{if(v instanceof ArrayBuffer)return v;if(ArrayBuffer.isView(v)){const b=new Uint8Array(v.byteLength);b.set(new Uint8Array(v.buffer,v.byteOffset,v.byteLength));return b.buffer}return v};
WebAssembly.instantiate=(s,i)=>I(E(s),i);
addEventListener('message',e=>{const d=e.data;if(d&&d.t===B&&d.wasmBinary instanceof ArrayBuffer){globalThis.__HEX_CAPSTONE_WASM__=d.wasmBinary;e.stopImmediatePropagation()}},true);
queueMicrotask(()=>{const F=globalThis.MCapstone;if(typeof F==='function'){globalThis.MCapstone=(o={})=>F({...o,wasmBinary:globalThis.__HEX_CAPSTONE_WASM__||o.wasmBinary})}});
globalThis.URL=class extends N{constructor(p,b){if(typeof p==='string'&&/(?:^|\\/)capstone\\.wasm(?:[?#].*)?$/.test(p)){super(W);return}super(p,b)}};
})();\n`;
}
