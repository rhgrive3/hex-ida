import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const modulePath = new URL('../js/userscript/protected-workers.js', import.meta.url);
const hostSource = fs.readFileSync(new URL('../js/userscript/runtime-host-location.js', import.meta.url), 'utf8').replace(/^export /gm, '');
const source = hostSource + '\n' + fs.readFileSync(modulePath, 'utf8')
  .replace(/^import[^\n]*;\n/gm, '')
  .replace(/^export /gm, '');

const assets = {
  wasm: 'AAECAwQ=',
  classic: { 'js/worker.js': '/*classic*/' },
  modules: {},
};

let objectUrls = 0;
const revoked = [];
let failRevoke = false;
let failRemoval = false;
let lastRemoval;
class FakeURL {
  constructor(path, base) { this.href = base ? new URL(String(path), String(base)).href : String(path); }
  toString() { return this.href; }
  static createObjectURL() { return `blob:protected-${++objectUrls}`; }
  static revokeObjectURL(url) {
    revoked.push(url);
    if (failRevoke) throw new Error('revoke failed');
  }
}
class FakeBlob { constructor(parts, options) { this.parts = parts; this.options = options; } }

const pagehide = [];
const context = vm.createContext({
  console, atob, URL: FakeURL, Blob: FakeBlob,
  location: { href: 'https://hex.invalid/' },
  addEventListener(type, handler, options) { if (type === 'pagehide') pagehide.push({ handler, options }); },
  removeEventListener(type, handler) {
    if (type === 'pagehide') {
      lastRemoval = handler;
      if (failRemoval) throw new Error('listener removal failed');
      const at = pagehide.findIndex((entry) => entry.handler === handler);
      if (at >= 0) pagehide.splice(at, 1);
    }
  },
  PROTECTED_WORKER_ASSETS: assets,
});

vm.runInContext('globalThis.NativeWorker = function NativeWorker(){}; globalThis.Worker = NativeWorker;', context);
vm.runInContext(source, context, { filename: String(modulePath) });
const ev = (expr) => vm.runInContext(expr, context);
const install = () => ev('installProtectedWorkers()');
const currentRuntime = () => ev('globalThis.__HEX_WORKER_RUNTIME__');
const workerOverridden = () => ev('globalThis.Worker !== globalThis.NativeWorker');

const runtimeA = install();
assert.equal(currentRuntime(), runtimeA, 'install registers its own runtime');
assert.equal(workerOverridden(), true, 'install overrides Worker');

const stalePagehide = pagehide[0];
failRevoke = true;
assert.doesNotThrow(() => runtimeA.cleanup(), 'URL release errors must not interrupt cleanup');
failRevoke = false;
assert.equal(pagehide.length, 0, 'cleanup detaches the exact listener');
assert.equal(revoked.length, 2, 'cleanup attempts every owned URL even when revocation throws');
assert.equal(currentRuntime(), undefined, 'own cleanup removes its registration');
assert.equal(workerOverridden(), false, 'own cleanup restores the native Worker');

const runtimeB = install();
assert.equal(currentRuntime(), runtimeB, 'reinstall registers the new runtime');
assert.equal(workerOverridden(), true, 'reinstall overrides Worker again');

runtimeA.cleanup();
assert.equal(workerOverridden(), true, 'stale cleanup must not restore the native Worker under a newer override');
assert.equal(currentRuntime(), runtimeB, 'stale cleanup must not delete a newer runtime registration');
assert.equal(
  workerOverridden() && currentRuntime() === undefined, false,
  'Worker override and runtime bookkeeping must never disagree',
);

assert.equal(revoked.length, 2, 'stale cleanup must not revoke URLs again');
stalePagehide.handler();
stalePagehide.handler();
assert.equal(currentRuntime(), runtimeB, 'stale pagehide after cleanup must not disturb the current runtime');
assert.equal(workerOverridden(), true, 'stale pagehide must not restore the native Worker under a newer override');

runtimeB.cleanup();
assert.equal(currentRuntime(), undefined, 'current cleanup removes the live registration');
assert.equal(workerOverridden(), false, 'current cleanup restores the native Worker');

runtimeB.cleanup();
assert.equal(currentRuntime(), undefined, 'cleanup is idempotent');

const runtimeC = install();
assert.equal(currentRuntime(), runtimeC, 'fresh install after cleanup succeeds');
pagehide.at(-1).handler();
assert.equal(currentRuntime(), undefined, 'a live runtime reacts to its own pagehide');
assert.equal(workerOverridden(), false, 'pagehide cleanup restores the native Worker');
runtimeC.cleanup();

const runtimeD = install();
const replacement = ev('globalThis.__HEX_WORKER_RUNTIME__ = { replacement: true }');
runtimeD.cleanup();
assert.equal(currentRuntime(), replacement, 'first cleanup must preserve a registration it no longer owns');
assert.equal(workerOverridden(), false, 'cleanup still restores its own Worker override');

// A host that refuses listener removal must not keep the runtime installed.
ev('delete globalThis.__HEX_WORKER_RUNTIME__');
const previousBytes = new ArrayBuffer(4);
context.__HEX_ENGINE_WASM_BYTES__ = previousBytes;
assets.hexEngineWasm = 'AQI=';
const runtimeE = install();
const handlerE = pagehide.at(-1).handler;
const beforeE = revoked.length;
assert.notEqual(context.__HEX_ENGINE_WASM_BYTES__, previousBytes);
failRemoval = true;
assert.doesNotThrow(() => runtimeE.cleanup());
failRemoval = false;
assert.equal(lastRemoval, handlerE);
assert.equal(workerOverridden(), false);
assert.equal(context.__HEX_ENGINE_WASM_BYTES__, previousBytes);
assert.equal(currentRuntime(), undefined);
assert.equal(revoked.length, beforeE + 2);
const runtimeF = install();
handlerE();
assert.equal(currentRuntime(), runtimeF);
assert.equal(workerOverridden(), true);
assert.equal(revoked.length, beforeE + 2);
runtimeF.cleanup();

console.log('issue 5017 protected worker cleanup ownership regression: ok');
