// Node transport for the shipped browser Worker entry points, not a browser oracle.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const target = new URL(workerData.url);
const require = createRequire(import.meta.url);
globalThis.self = globalThis;
globalThis.location = { href: target.href };
globalThis.postMessage = (message, transfer) => parentPort.postMessage({ kind:'message', message }, transfer);
const listeners = new Set();
globalThis.addEventListener = (event, callback) => { if (event === 'message') listeners.add(callback); };
globalThis.removeEventListener = (event, callback) => { if (event === 'message') listeners.delete(callback); };
globalThis.fetch = async () => { throw new Error('public-benchmark-network-disabled'); };
globalThis.importScripts = (...urls) => {
  for (const url of urls) {
    const file = fileURLToPath(new URL(url, target));
    const source = fs.readFileSync(file, 'utf8');
    if (path.basename(file) === 'capstone.js') {
      const factory = vm.runInThisContext(`(function(require,__dirname,__filename,module,exports){${source}\nreturn MCapstone;})`, {filename:file});
      const module = {exports:{}};
      globalThis.MCapstone = factory(require,path.dirname(file),file,module,module.exports);
    } else {
      // REG-BENCH-PRODUCT-ROUTE (#10308): the shipped classic worker runs
      // Words.initWasmBridge() using a relative dynamic import. Without a
      // VM import loader Node rejected it before the engine was available,
      // and the old benchmark host silently used compatibility output.
      // Resolve local module imports against the real script filename, as
      // browser importScripts does. The network-disabled fetch above stays.
      vm.runInThisContext(source, {filename:file, importModuleDynamically:vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER});
    }
  }
};
if (workerData.type === 'module') await import(target.href);
else globalThis.importScripts(target.href);
parentPort.on('message', message => {
  const event = {data:message};
  Promise.resolve().then(async () => {
    if (typeof globalThis.onmessage === 'function') await globalThis.onmessage(event);
    for (const listener of listeners) await listener(event);
  }).catch(error => parentPort.postMessage({
    kind:'error', message:String(error?.stack ?? error),
    // #10239: structured clone drops the RuntimeError prototype.
    wasmTrap:error instanceof WebAssembly.RuntimeError,
    name:String(error?.name ?? 'Error'), detail:String(error?.message ?? error), code:typeof error?.code === 'string' ? error.code : undefined,
  }));
});
parentPort.postMessage({kind:'ready'});
