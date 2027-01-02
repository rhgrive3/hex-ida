/*
 * Untrusted Script/Plugin runner.
 *
 * The browser page never evaluates user code. An opaque-origin sandboxed iframe
 * owns a Dedicated Worker, and the Worker is the only place where untrusted
 * JavaScript runs. Data crosses the boundary only through an explicit bounded
 * MessagePort RPC API.
 */

const MAX_RPC_TOTAL = 1000;
const MAX_RPC_CONCURRENT = 16;
const MAX_RPC_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_RPC_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_SANDBOX_OUTPUT_MESSAGES = 256;
const MAX_SANDBOX_OUTPUT_BYTES = 256 * 1024;
const MAX_SANDBOX_OUTPUT_PER_SECOND = 96;
const MAX_PLUGIN_DEFINITIONS = 64;
const MAX_PLUGIN_METADATA_BYTES = 8192;
const SANDBOX_EXECUTION_CONTEXT = Symbol('hex.sandbox.executionContext');

/*
 * One binary transport-size contract for every sandbox estimator (#8668/#8694).
 *
 * structuredClone() transports an ArrayBuffer view's complete backing store,
 * never just its visible view length, so a 1-byte view over an oversized buffer
 * must cost the backing store. This single function is textually injected into
 * the Worker prelude and used directly by the host estimators so the realms
 * cannot drift again.
 *
 * Returns null when the value is not a binary container, -1 when its transport
 * cost is unmeasurable (callers must fail closed), otherwise the transported
 * byte count. `buffers` deduplicates aliased backing stores because cloning one
 * value graph carries a single copy of each distinct ArrayBuffer.
 */
function binaryTransportBytes(value, buffers, N) {
  let bytes = null;
  let backing = null;
  try {
    bytes = N.bufferByteLength(value);
  } catch {
    if (!N.isView(value)) return null;
    try { backing = N.typedArrayBuffer(value); }
    catch { try { backing = N.dataViewBuffer(value); } catch {} }
    if (backing == null) return -1;
    try { bytes = N.bufferByteLength(backing); } catch { return -1; }
  }
  if (typeof bytes !== 'number' || !(bytes >= 0) || bytes % 1 !== 0) return -1;
  const owner = backing === null ? value : backing;
  if (N.has(buffers, owner)) return 0;
  N.add(buffers, owner);
  return bytes;
}
/* @end-sandbox-source binaryTransportBytes */

/*
 * Builds the tamper-resistant accessor bag for the shared binary transport
 * contract from whichever realm evaluates it, so the page, the sandbox iframe,
 * and the untrusted Worker all apply the same policy to their own intrinsics.
 */
function createBinaryTransportNatives() {
  return Object.freeze({
    bufferByteLength: Function.prototype.call.bind(
      Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get
    ),
    typedArrayBuffer: Function.prototype.call.bind(
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer').get
    ),
    dataViewBuffer: Function.prototype.call.bind(
      Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer').get
    ),
    isView: ArrayBuffer.isView.bind(ArrayBuffer),
    has: Function.prototype.call.bind(Set.prototype.has),
    add: Function.prototype.call.bind(Set.prototype.add),
  });
}
/* @end-sandbox-source createBinaryTransportNatives */

const BINARY_TRANSPORT_NATIVES = createBinaryTransportNatives();

const WORKER_PRELUDE = String.raw`
(() => {
  "use strict";
  const nativeImportScripts = globalThis.importScripts.bind(globalThis);
  const nativePostMessage = globalThis.postMessage.bind(globalThis);
  const nativeStructuredClone = globalThis.structuredClone.bind(globalThis);
  const nativeClose = typeof globalThis.close === 'function' ? globalThis.close.bind(globalThis) : (() => {});
  const NativeObjectPrototype = Object.prototype;
  const NativeSet = Set;
  const NativeMap = Map;
  const NativePromise = Promise;
  const nativePromiseResolve = Promise.resolve.bind(Promise);
  const nativePromiseCatch = Function.prototype.call.bind(Promise.prototype.catch);
  const NativeError = Error;
  const NativeBigInt = BigInt;
  const nativeBigIntToString = Function.prototype.call.bind(BigInt.prototype.toString);
  const NativeString = String;
  const nativeStringSlice = Function.prototype.call.bind(String.prototype.slice);
  const nativeStringToUpperCase = Function.prototype.call.bind(String.prototype.toUpperCase);
  const nativeStringPadStart = Function.prototype.call.bind(String.prototype.padStart);
  const NativeBlob = typeof Blob === 'function' ? Blob : null;
  const nativeURL = typeof URL !== 'undefined' ? URL : null;
  const nativeCreateObjectURL = nativeURL && typeof nativeURL.createObjectURL === 'function' ? nativeURL.createObjectURL.bind(nativeURL) : null;
  const nativeRevokeObjectURL = nativeURL && typeof nativeURL.revokeObjectURL === 'function' ? nativeURL.revokeObjectURL.bind(nativeURL) : null;
  const nativeObjectCreate = Object.create.bind(Object);
  const nativeObjectFreeze = Object.freeze.bind(Object);
  const nativeObjectDefineProperty = Object.defineProperty.bind(Object);
  const NativeProxy = Proxy;
  const nativeNumberIsSafeInteger = Number.isSafeInteger.bind(Number);
  const nativeMathMin = Math.min.bind(Math);
  const nativeArrayIsArray = Array.isArray.bind(Array);
  const nativeArrayBufferIsView = ArrayBuffer.isView.bind(ArrayBuffer);
  const nativeGetPrototypeOf = Object.getPrototypeOf.bind(Object);
  const nativeKeys = Object.keys.bind(Object);
  const nativeDescriptor = Object.getOwnPropertyDescriptor.bind(Object);
  const nativeNow = Date.now.bind(Date);
  const nativeSetHas = Function.prototype.call.bind(Set.prototype.has);
  const nativeSetAdd = Function.prototype.call.bind(Set.prototype.add);
  const nativeSetDelete = Function.prototype.call.bind(Set.prototype.delete);
  const nativeMapGet = Function.prototype.call.bind(Map.prototype.get);
  const nativeMapSet = Function.prototype.call.bind(Map.prototype.set);
  const nativeMapDelete = Function.prototype.call.bind(Map.prototype.delete);
  const nativeMapSize = Function.prototype.call.bind(
    Object.getOwnPropertyDescriptor(Map.prototype, 'size').get
  );
  const nativeArrayPop = Function.prototype.call.bind(Array.prototype.pop);
  const nativeArrayPush = Function.prototype.call.bind(Array.prototype.push);
  const nativeArrayBufferByteLength = Function.prototype.call.bind(
    Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get
  );
  const nativeTypedArrayBuffer = Function.prototype.call.bind(
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer').get
  );
  const nativeDataViewBuffer = Function.prototype.call.bind(
    Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer').get
  );
  const BINARY_TRANSPORT_NATIVES_FOR_WORKER = (${createBinaryTransportNatives.toString()})();
  ${binaryTransportBytes.toString()}
  for (const name of [
    'fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Worker',
    'SharedWorker', 'importScripts', 'WebTransport', 'BroadcastChannel'
  ]) {
    try { nativeObjectDefineProperty(globalThis, name, { value: undefined, writable: false, configurable: false }); }
    catch { try { globalThis[name] = undefined; } catch {} }
  }

  const MAX_OUTSTANDING_RPC = 16;
  const MAX_TOTAL_RPC = 1000;
  const MAX_ARGUMENT_UNITS = 4 * 1024 * 1024;
  const MAX_METHOD_LENGTH = 128;
  const MAX_ERROR_LENGTH = 4096;
  let seq = 1;
  let totalRpc = 0;
  let argumentUnits = 0;
  const waiting = new NativeMap();
  let controlPostMessage = null;
  const OUTPUT_MAX_MESSAGES = 256;
  const OUTPUT_MAX_BYTES = 256 * 1024;
  const OUTPUT_MAX_PER_SECOND = 96;
  let outputMessages = 0, outputBytes = 0, outputWindow = nativeNow(), outputWindowCount = 0;
  const outputSize = (value) => {
    const seen = new NativeSet(); const buffers = new NativeSet(); const stack=[value]; let bytes=0, nodes=0;
    while (stack.length && bytes <= OUTPUT_MAX_BYTES) {
      const x=nativeArrayPop(stack); if (++nodes > 4096) return OUTPUT_MAX_BYTES + 1;
      if (x == null) { bytes+=4; continue; }
      if (typeof x === 'string') { bytes += x.length * 2; continue; }
      if (typeof x === 'number' || typeof x === 'bigint') { bytes+=16; continue; }
      if (typeof x === 'boolean') { bytes+=4; continue; }
      if (typeof x === 'undefined') { bytes+=4; continue; }
      let arrayBufferBytes = null;
      try { arrayBufferBytes = nativeArrayBufferByteLength(x); } catch {}
      if (arrayBufferBytes !== null) {
        if (!nativeSetHas(buffers, x)) { nativeSetAdd(buffers, x); bytes += arrayBufferBytes; }
        continue;
      }
      if (nativeArrayBufferIsView(x)) {
        let buffer = null;
        try { buffer = nativeTypedArrayBuffer(x); }
        catch { try { buffer = nativeDataViewBuffer(x); } catch {} }
        if (!buffer) return OUTPUT_MAX_BYTES + 1;
        if (!nativeSetHas(buffers, buffer)) {
          nativeSetAdd(buffers, buffer);
          try { bytes += nativeArrayBufferByteLength(buffer); }
          catch { return OUTPUT_MAX_BYTES + 1; }
        }
        continue;
      }
      if (typeof x !== 'object') return OUTPUT_MAX_BYTES + 1;
      if (nativeSetHas(seen, x)) continue; nativeSetAdd(seen, x);
      // Only arrays and plain/null-prototype objects have byte authority through
      // enumerable own properties. Opaque cloneables (Blob/File/Error/etc.)
      // may carry hidden payload and therefore fail closed.
      if (!nativeArrayIsArray(x)) {
        let proto;
        try { proto = nativeGetPrototypeOf(x); }
        catch { return OUTPUT_MAX_BYTES + 1; }
        if (proto !== NativeObjectPrototype && proto !== null) return OUTPUT_MAX_BYTES + 1;
      }
      if (nativeArrayIsArray(x) && x.length > 2048) return OUTPUT_MAX_BYTES + 1;
      let keys;
      try { keys = nativeKeys(x); }
      catch { return OUTPUT_MAX_BYTES + 1; }
      bytes += keys.length * 8;
      // The key scan is capped for measurer work, but an uncapped tail must
      // never look small: anything beyond the cap is unmeasurable, so the
      // whole message fails closed instead of bypassing the byte budget.
      if (keys.length > 2048) return OUTPUT_MAX_BYTES + 1;
      for (let i=0;i<keys.length;i++) {
        let descriptor;
        try { descriptor = nativeDescriptor(x,keys[i]); }
        catch { return OUTPUT_MAX_BYTES + 1; }
        // Structured clone reads enumerable properties. An accessor can return
        // one value while measuring and a different value while cloning, so it
        // cannot provide stable byte authority and must fail closed.
        if (!descriptor || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') return OUTPUT_MAX_BYTES + 1;
        bytes += keys[i].length*2;
        nativeArrayPush(stack, descriptor.value);
      }
    }
    return bytes;
  };
  const outputLimit = (message) => {
    const now=nativeNow(); if (now-outputWindow >= 1000) { outputWindow=now; outputWindowCount=0; }
    let bytes;
    try { bytes = outputSize(message); }
    catch { bytes = OUTPUT_MAX_BYTES + 1; }
    outputMessages++; outputWindowCount++; outputBytes+=bytes;
    return bytes > OUTPUT_MAX_BYTES || outputMessages > OUTPUT_MAX_MESSAGES || outputBytes > OUTPUT_MAX_BYTES || outputWindowCount > OUTPUT_MAX_PER_SECOND;
  };
  const send = (message) => {
    try {
      if (!controlPostMessage) throw new NativeError('sandbox control channel is not ready');
      controlPostMessage(message);
    } catch {
      // A structured-clone failure on the original payload (for example a
      // function passed to print()) must not turn into a silent worker death.
      // Report a fixed clone-safe diagnostic over the already-established
      // private channel before closing. If the channel itself is broken the
      // fallback can fail too, but cleanup must still be deterministic.
      try {
        if (controlPostMessage) controlPostMessage({ t: 'error', error: 'sandbox制御メッセージを送信できませんでした。' });
      } catch {}
      try { nativeClose(); } catch {}
    }
  };
  const sendOutput = (message) => {
    const envelope = { t: 'userOutput', value: message };
    if (outputLimit(envelope)) {
      send({t:'outputLimit', error:'sandbox output budget exceeded'});
      try { nativeClose(); } catch {}
      return;
    }
    // Public postMessage is user output only. It never enters the privileged
    // control protocol, even when the payload forges a control discriminator.
    try { nativePostMessage(envelope); } catch {}
  };
  // Direct user postMessage is fire-and-forget output too; route it through the
  // same budget instead of letting it bypass print().
  try { nativeObjectDefineProperty(globalThis,'postMessage',{value:sendOutput,writable:false,configurable:false}); } catch {}

  const measure = (value, seen = new NativeSet(), limit = MAX_ARGUMENT_UNITS + 1, buffers = new NativeSet()) => {
    const minUnits = typeof nativeMathMin === 'function' ? nativeMathMin : ((a, b) => (a < b ? a : b));
    const MAX_DEPTH = 64;
    const MAX_NODES = 65536;
    let zeroSlots = 0;
    let nodes = 0;
    const chargeZeroSlot = (rem) => (++zeroSlots > 16 ? minUnits(rem, 8) : 0);
    const walk = (val, rem, depth) => {
      if (rem <= 0 || val == null) return 0;
      const type = typeof val;
      if (type === 'string') return minUnits(rem, val.length * 2);
      if (type === 'number' || type === 'bigint' || type === 'boolean') return 16;
      if (type !== 'object') return 0;
      const binary = binaryTransportBytes(val, buffers, BINARY_TRANSPORT_NATIVES_FOR_WORKER);
      if (binary !== null) return binary < 0 ? rem : minUnits(rem, binary);
      if (nativeSetHas(seen, val)) return 0;
      if (depth > MAX_DEPTH || ++nodes > MAX_NODES) return rem;
      nativeSetAdd(seen, val);
      let n = 16;
      if (n >= rem) return rem;
      const isArray = nativeArrayIsArray(val);
      if (!isArray) {
        let proto;
        try { proto = nativeGetPrototypeOf(val); }
        catch { return rem; }
        if (proto !== NativeObjectPrototype && proto !== null) {
          return rem;
        }
      }
      let keys;
      try { keys = nativeKeys(val); }
      catch { return rem; }
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        let descriptor;
        try { descriptor = nativeDescriptor(val, key); }
        catch { return rem; }
        if (!descriptor || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') {
          return rem;
        }
        const isIndex = isArray && key !== '4294967295' && key === '' + (key >>> 0);
        if (!isIndex) {
          n += minUnits(rem - n, key.length * 2);
          if (n >= rem) break;
        }
        const childCost = walk(descriptor.value, rem - n, depth + 1);
        n += childCost > 0 ? childCost : chargeZeroSlot(rem - n);
        if (n >= rem) break;
      }
      return n;
    };
    return walk(value, limit, 0);
  };

  const prepareRpcArgs = (args, remainingUnits) => {
    if (remainingUnits < 0) return null;
    const limit = remainingUnits + 1;
    const preflightUnits = measure(args, new NativeSet(), limit);
    if (preflightUnits > remainingUnits) return null;
    let ownedArgs;
    try { ownedArgs = nativeStructuredClone(args); }
    catch { return null; }
    const units = measure(ownedArgs, new NativeSet(), limit);
    if (units > remainingUnits) return null;
    return { args: ownedArgs, units };
  };

  const rpc = (method, args) => new NativePromise((resolve, reject) => {
    if (typeof method !== 'string' || method.length === 0 || method.length > MAX_METHOD_LENGTH) {
      reject(new NativeError('RPCメソッド名が無効です。'));
      return;
    }
    if (nativeMapSize(waiting) >= MAX_OUTSTANDING_RPC) {
      send({ t: 'budgetExceeded', error: 'RPC同時実行数の上限を超えました。' });
      reject(new NativeError('RPC同時実行数の上限を超えました。'));
      return;
    }
    if (++totalRpc > MAX_TOTAL_RPC) {
      send({ t: 'budgetExceeded', error: 'RPC総数の上限を超えました。' });
      reject(new NativeError('RPC総数の上限を超えました。'));
      return;
    }
    const prepared = prepareRpcArgs(args, MAX_ARGUMENT_UNITS - argumentUnits);
    if (!prepared) {
      send({ t: 'budgetExceeded', error: 'RPC引数サイズの上限を超えました。' });
      reject(new NativeError('RPC引数サイズの上限を超えました。'));
      return;
    }
    argumentUnits += prepared.units;
    const id = seq++;
    nativeMapSet(waiting, id, { resolve, reject });
    send({ t: 'rpc', id, method, args: prepared.args });
  });

  const emulatorProxy = (id) => nativeObjectFreeze({
    id,
    setup: (addr, args = []) => rpc('emulatorSetup', [id, addr, args]),
    step: () => rpc('emulatorStep', [id]),
    run: (maxSteps = 20000) => rpc('emulatorRun', [id, maxSteps]),
    state: () => rpc('emulatorState', [id]),
    get: (reg) => rpc('emulatorGetRegister', [id, reg]),
    set: (reg, value) => rpc('emulatorSetRegister', [id, reg, value]),
    dump: (addr, len = 64) => rpc('emulatorDump', [id, addr, len]),
    store: (addr, size, value) => rpc('emulatorStore', [id, addr, size, value]),
    addBreakpoint: (addr) => rpc('emulatorAddBreakpoint', [id, addr]),
    removeBreakpoint: (addr) => rpc('emulatorRemoveBreakpoint', [id, addr]),
    breakpoints: () => rpc('emulatorBreakpoints', [id]),
    reset: () => rpc('emulatorReset', [id]),
    destroy: () => rpc('emulatorDestroy', [id]),
  });

  const makeHex = () => new NativeProxy(nativeObjectCreate(null), {
    get(_target, prop) {
      if (typeof prop !== 'string' || prop === 'then' || prop === '__proto__' || prop === 'constructor') return undefined;
      if (prop === 'hex') return (value, pad = 8) => '0x' + nativeStringPadStart(nativeStringToUpperCase(nativeBigIntToString(NativeBigInt(value), 16)), pad, '0');
      if (prop === 'emulator') {
        return async (addr = null, args = [], options = null) => {
          const created = await rpc('emulatorCreate', options == null ? [addr, args] : [addr, args, options]);
          if (!created || !created.id) throw new NativeError('エミュレータを作れませんでした。');
          return emulatorProxy(created.id);
        };
      }
      return (...args) => rpc(prop, args);
    },
  });

  const hex = makeHex();
  const print = (...args) => {
    const message = { t: 'print', args };
    if (outputLimit(message)) {
      send({t:'outputLimit', error:'sandbox output budget exceeded'});
      try { nativeClose(); } catch {}
      return;
    }
    send(message);
  };
  const MAX_PLUGIN_DEFINITIONS = 64;
  const MAX_PLUGIN_METADATA_BYTES = 8192;
  const defs = [];
  let cumulativeMetadataBytes = 0;
  let discoveryFailed = false;
  let discoveryFailureReason = '';
  const registrar = nativeObjectFreeze({ plugin(def) {
    if (!def || typeof def.run !== 'function') throw new NativeError('run（実行する処理）がありません。');
    if (defs.length >= MAX_PLUGIN_DEFINITIONS) {
      discoveryFailed = true;
      discoveryFailureReason = 'プラグイン定義数の上限（' + MAX_PLUGIN_DEFINITIONS + '件）を超えました。';
      throw new NativeError(discoveryFailureReason);
    }
    const name = nativeStringSlice(NativeString(def.name || '名前のないプラグイン'), 0, 80);
    const description = nativeStringSlice(NativeString(def.description || ''), 0, 200);
    const itemBytes = (name.length + description.length) * 2;
    if (cumulativeMetadataBytes + itemBytes > MAX_PLUGIN_METADATA_BYTES) {
      discoveryFailed = true;
      discoveryFailureReason = 'プラグイン定義メタデータサイズの上限（' + MAX_PLUGIN_METADATA_BYTES + 'バイト）を超えました。';
      throw new NativeError(discoveryFailureReason);
    }
    cumulativeMetadataBytes += itemBytes;
    nativeArrayPush(defs, def);
  } });

  const loadUserFactory = (source, params, asyncFactory, sourceURL) => {
    const key = '__hexSandboxUserFactory';
    try { delete globalThis[key]; } catch {}
    const declaration = '"use strict";\nglobalThis.' + key + ' = '
      + (asyncFactory ? 'async ' : '') + 'function(' + params + ') { "use strict";\n'
      + NativeString(source) + '\n};\n//# sourceURL=' + sourceURL + '\n';
    if (!NativeBlob || !nativeCreateObjectURL || !nativeRevokeObjectURL) {
      throw new NativeError('sandbox Blob URL APIが利用できません。');
    }
    const blob = new NativeBlob([declaration], { type: 'text/javascript' });
    const url = nativeCreateObjectURL(blob);
    try {
      // importScripts evaluates a distinct classic Script. The user factory can
      // see the worker global, but cannot capture this IIFE's lexical bindings.
      nativeImportScripts(url);
    } finally {
      nativeRevokeObjectURL(url);
    }
    const factory = globalThis[key];
    try { delete globalThis[key]; } catch {}
    if (typeof factory !== 'function') throw new NativeError('ユーザーコードを安全に読み込めませんでした。');
    return factory;
  };

  const onControlMessage = (e) => {
    const m = e.data || {};
    if (m.t !== 'rpcResult' || !nativeNumberIsSafeInteger(m.id) || m.id <= 0) {
      send({ t: 'error', error: '不正なsandbox制御メッセージです。' });
      try { nativeClose(); } catch {}
      return;
    }
    const p = nativeMapGet(waiting, m.id);
    if (!p) return;
    nativeMapDelete(waiting, m.id);
    m.error ? p.reject(new NativeError(m.error)) : p.resolve(m.value);
  };

  const errorText = (err) => {
    try {
      return nativeStringSlice(NativeString(err && err.message ? err.message : err), 0, MAX_ERROR_LENGTH);
    } catch {
      return 'sandbox error';
    }
  };

  self.onmessage = (e) => {
    const m = e.data || {};
    const control = e.ports && e.ports[0];
    if (m.t !== 'start' || !control || controlPostMessage) {
      try { nativeClose(); } catch {}
      return;
    }
    controlPostMessage = control.postMessage.bind(control);
    control.onmessage = onControlMessage;
    control.start();
    self.onmessage = null;
    nativePromiseCatch(nativePromiseResolve(__hexRun()), (err) => {
      send({ t: 'error', error: errorText(err) });
    });
  };
`;

const WORKER_POSTLUDE = String.raw`
})();
`;

function workerProgram(source, mode, index, expectedDefinition) {
  if (typeof source !== 'string') throw new TypeError('sandbox source must be a primitive string');
  if (mode !== 'script' && mode !== 'discover' && mode !== 'plugin') {
    throw new TypeError('sandbox mode must be script, discover, or plugin');
  }
  const user = JSON.stringify(source);
  const safeIndex = typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? index : -1;
  const expected = expectedDefinition === undefined ? 'null' : JSON.stringify(expectedDefinition);
  let body;
  if (mode === 'discover' || mode === 'plugin') {
    body = `
  const __hexRun = async () => {
    const module = { exports: {} };
    const factory = loadUserFactory(${user}, 'hex, module, exports', false, 'hex-user-plugin.js');
    factory(registrar, module, module.exports);
    if (module.exports && typeof module.exports.run === 'function') registrar.plugin(module.exports);
    if (${JSON.stringify(mode)} === 'discover') {
      if (discoveryFailed) {
        send({ t: 'error', error: discoveryFailureReason || 'プラグイン定義の上限を超過しました。' });
        return;
      }
      if (defs.length > 64 || cumulativeMetadataBytes > 8192) {
        send({ t: 'error', error: 'プラグイン定義の上限を超過しました。' });
        return;
      }
      send({ t: 'done', value: defs.map((d) => ({
        name: String(d.name || '名前のないプラグイン').slice(0, 80),
        description: String(d.description || '').slice(0, 200),
      })) });
      return;
    }
    const def = defs[${safeIndex}];
    if (!def) throw new Error('プラグイン定義が見つかりません。');
    const expectedDefinition = ${expected};
    if (expectedDefinition) {
      const selectedDefinition = {
        name: String(def.name || '名前のないプラグイン').slice(0, 80),
        description: String(def.description || '').slice(0, 200),
      };
      if (selectedDefinition.name !== expectedDefinition.name
        || selectedDefinition.description !== expectedDefinition.description) {
        send({ t: 'error', error: 'プラグイン定義がsourceのcanonical discoveryと一致しません。' });
        return;
      }
    }
    const value = await def.run(hex, print);
    if (value !== undefined) print(value);
    send({ t: 'done', value: null });
  };
`;
  } else {
    body = `
  const __hexRun = async () => {
    const userBody = loadUserFactory(${user}, 'hex, print', true, 'hex-user-script.js');
    const value = await userBody(hex, print);
    if (value !== undefined) print(value);
    send({ t: 'done', value: null });
  };
`;
  }
  return WORKER_PRELUDE + body + WORKER_POSTLUDE;
}
/* @end-sandbox-source workerProgram */

const FRAME = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; img-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src blob:; style-src 'none'; script-src 'unsafe-inline' blob:; base-uri 'none'; form-action 'none'">
<script>
(() => {
  "use strict";
  const WORKER_PRELUDE = ${JSON.stringify(WORKER_PRELUDE)};
  const WORKER_POSTLUDE = ${JSON.stringify(WORKER_POSTLUDE)};
  const workerProgram = ${workerProgram.toString()};
  let worker = null;
  let workerPort = null;
  let port = null;
  const PUBLIC_OUTPUT_MAX_MESSAGES = ${MAX_SANDBOX_OUTPUT_MESSAGES};
  const PUBLIC_OUTPUT_MAX_BYTES = ${MAX_SANDBOX_OUTPUT_BYTES};
  const PUBLIC_OUTPUT_MAX_PER_SECOND = ${MAX_SANDBOX_OUTPUT_PER_SECOND};
  let publicOutputMessages = 0;
  let publicOutputBytes = 0;
  let publicOutputWindow = Date.now();
  let publicOutputWindowCount = 0;
  const BINARY_TRANSPORT_NATIVES_FOR_FRAME = (${createBinaryTransportNatives.toString()})();
  ${binaryTransportBytes.toString()}
  const publicOutputSize = (value) => {
    const seen = new Set();
    const buffers = new Set();
    const stack = [value];
    let bytes = 0;
    let nodes = 0;
    while (stack.length && bytes <= PUBLIC_OUTPUT_MAX_BYTES) {
      const x = stack.pop();
      if (++nodes > 4096) return PUBLIC_OUTPUT_MAX_BYTES + 1;
      if (x == null) { bytes += 4; continue; }
      if (typeof x === 'string') { bytes += x.length * 2; continue; }
      if (typeof x === 'number' || typeof x === 'bigint') { bytes += 16; continue; }
      if (typeof x === 'boolean') { bytes += 4; continue; }
      if (typeof x === 'undefined') { bytes += 4; continue; }
      const binary = binaryTransportBytes(x, buffers, BINARY_TRANSPORT_NATIVES_FOR_FRAME);
      if (binary !== null) {
        if (binary < 0) return PUBLIC_OUTPUT_MAX_BYTES + 1;
        bytes += binary;
        continue;
      }
      if (typeof x !== 'object') return PUBLIC_OUTPUT_MAX_BYTES + 1;
      if (seen.has(x)) continue;
      seen.add(x);
      if (!Array.isArray(x)) {
        const proto = Object.getPrototypeOf(x);
        if (proto !== Object.prototype && proto !== null) return PUBLIC_OUTPUT_MAX_BYTES + 1;
      }
      const keys = Object.keys(x);
      bytes += keys.length * 8;
      if (keys.length > 2048) return PUBLIC_OUTPUT_MAX_BYTES + 1;
      for (let i = 0; i < keys.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(x, keys[i]);
        if (!descriptor || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') {
          return PUBLIC_OUTPUT_MAX_BYTES + 1;
        }
        bytes += keys[i].length * 2;
        stack.push(descriptor.value);
      }
    }
    return bytes;
  };
  const isPublicOutputEnvelope = (data) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const keys = Object.keys(data);
    return keys.length === 2
      && Object.prototype.hasOwnProperty.call(data, 't')
      && Object.prototype.hasOwnProperty.call(data, 'value')
      && data.t === 'userOutput';
  };
  const publicOutputLimit = (data) => {
    const now = Date.now();
    if (now - publicOutputWindow >= 1000) {
      publicOutputWindow = now;
      publicOutputWindowCount = 0;
    }
    const bytes = publicOutputSize(data);
    publicOutputMessages++;
    publicOutputWindowCount++;
    publicOutputBytes += bytes;
    return bytes > PUBLIC_OUTPUT_MAX_BYTES
      || publicOutputMessages > PUBLIC_OUTPUT_MAX_MESSAGES
      || publicOutputBytes > PUBLIC_OUTPUT_MAX_BYTES
      || publicOutputWindowCount > PUBLIC_OUTPUT_MAX_PER_SECOND;
  };
  const stop = () => {
    if (workerPort) { try { workerPort.close(); } catch {} workerPort = null; }
    if (worker) { try { worker.terminate(); } catch {} worker = null; }
  };
  const failWorker = (message) => {
    port.postMessage({ t: 'error', error: message });
    stop();
  };
  let currentMode = 'script';
  const isControlMessage = (data) => {
    if (!data || typeof data !== 'object' || typeof data.t !== 'string') return false;
    if (data.t === 'print') return Array.isArray(data.args);
    if (data.t === 'rpc') return Number.isSafeInteger(data.id) && data.id > 0 && typeof data.method === 'string' && data.method.length > 0 && data.method.length <= 128 && Array.isArray(data.args);
    if (data.t === 'done') {
      if (currentMode === 'discover') {
        if (!Array.isArray(data.value) || data.value.length > 64) return false;
        let bytes = 0;
        for (const item of data.value) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
          if (typeof item.name !== 'string' || item.name.length > 80) return false;
          if (typeof item.description !== 'string' || item.description.length > 200) return false;
          bytes += (item.name.length + item.description.length) * 2;
          if (bytes > 8192) return false;
        }
        return true;
      }
      return data.value === null;
    }
    if (data.t === 'error' || data.t === 'budgetExceeded' || data.t === 'outputLimit') return typeof data.error === 'string' && data.error.length <= 4096;
    return false;
  };
  const start = (m) => {
    stop();
    currentMode = m.mode || 'script';
    publicOutputMessages = 0;
    publicOutputBytes = 0;
    publicOutputWindow = Date.now();
    publicOutputWindowCount = 0;
    try {
      const source = workerProgram(m.source, m.mode, m.index, m.expectedDefinition);
      const blob = new Blob([source], { type: 'text/javascript' });
      const url = URL.createObjectURL(blob);
      try {
        worker = new Worker(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      port.postMessage({ t: 'error', error: '安全な実行用Workerを作れませんでした: ' + ((err && err.message) || err) });
      return;
    }
    const control = new MessageChannel();
    workerPort = control.port1;
    workerPort.onmessage = (e) => {
      const data = e.data;
      if (!isControlMessage(data)) { failWorker('不正なsandbox Workerメッセージです。'); return; }
      if (data.t === 'outputLimit') { failWorker('出力が安全上限を超えたため停止しました。'); return; }
      port.postMessage(data);
    };
    workerPort.start();
    worker.onmessage = (e) => {
      const data = e.data;
      // Public user postMessage traffic is deliberately separated from the
      // privileged control channel. Re-validate and meter it in the frame too:
      // user code can otherwise reach the native Worker sender via its prototype.
      if (!isPublicOutputEnvelope(data)) {
        failWorker('sandbox Workerの公開出力境界が壊れました。');
        return;
      }
      if (publicOutputLimit(data)) {
        failWorker('出力が安全上限を超えたため停止しました。');
      }
    };
    worker.onerror = (e) => {
      failWorker((e && e.message) || '実行用Workerでエラーが起きました。');
    };
    worker.postMessage({ t: 'start' }, [control.port2]);
  };
  const parentOriginMeta = typeof document !== 'undefined' && document.querySelector
    ? document.querySelector('meta[name="hex-parent-origin"]')
    : null;
  const parentOriginAttr = parentOriginMeta ? parentOriginMeta.getAttribute('content') : '';
  const parentTargetOrigin = parentOriginAttr && parentOriginAttr !== 'null' ? parentOriginAttr : '*';
  // R1-J-04: no handshake without secure random bytes; report only the
  // fixed startup error, never open a control port on that path.
  let frameNonce;
  try {
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    frameNonce = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  } catch {
    parent.postMessage({ t: 'hexSandboxFrameError' }, parentTargetOrigin);
    return;
  }
  const onInit = (event) => {
    if (event.source !== undefined && event.source !== parent) return;
    if (parentTargetOrigin !== '*' && event.origin !== parentTargetOrigin) return;
    if (event.data?.t !== 'init' || event.data.nonce !== frameNonce) return;
    const p = event.ports && event.ports[0];
    if (!p || port) return;
    if (typeof removeEventListener === 'function') removeEventListener('message', onInit);
    port = p;
    port.onmessage = (e) => {
      const m = e.data || {};
      if (m.t === 'terminate') { stop(); return; }
      if (m.t === 'start') { start(m); return; }
      if (m.t === 'rpcResult' && workerPort && Number.isSafeInteger(m.id) && m.id > 0) {
        workerPort.postMessage(m);
        return;
      }
      failWorker('不正なsandbox hostメッセージです。');
    };
    port.start();
    port.postMessage({ t: 'ready' });
  };
  addEventListener('message', onInit);
  addEventListener('pagehide', stop, { once: true });
  // Security boundary: use explicit parent origin from meta when available; '*' is used only
  // when the parent itself has an opaque ('null') origin. Handshake is bound by frameNonce.
  parent.postMessage({ t: 'hexSandboxFrameReady', nonce: frameNonce }, parentTargetOrigin);
})();
</script>`;

function valueSize(value, seen = new Set(), limit = MAX_RPC_OUTPUT_BYTES + 1, buffers = new Set()) {
  const MAX_DEPTH = 64;
  const MAX_NODES = 65536;
  let zeroSlots = 0;
  let nodes = 0;
  const chargeZeroSlot = (rem) => (++zeroSlots > 16 ? Math.min(rem, 8) : 0);
  const walk = (val, rem, depth) => {
    if (rem <= 0 || val == null) return 0;
    const type = typeof val;
    if (type === 'string') return Math.min(rem, val.length * 2);
    if (type === 'number' || type === 'bigint' || type === 'boolean') return 16;
    if (type !== 'object') return 0;
    const binary = binaryTransportBytes(val, buffers, BINARY_TRANSPORT_NATIVES);
    if (binary !== null) return binary < 0 ? rem : Math.min(rem, binary);
    if (seen.has(val)) return 0;
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) return rem;
    seen.add(val);
    let n = 16;
    if (n >= rem) return rem;
    const isArray = Array.isArray(val);
    if (!isArray) {
      let proto;
      try { proto = Object.getPrototypeOf(val); }
      catch { return rem; }
      if (proto !== Object.prototype && proto !== null) {
        return rem;
      }
    }
    let keys;
    try { keys = Object.keys(val); }
    catch { return rem; }
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      let descriptor;
      try { descriptor = Object.getOwnPropertyDescriptor(val, key); }
      catch { return rem; }
      if (!descriptor || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') {
        return rem;
      }
      const isIndex = isArray && key !== '4294967295' && key === '' + (key >>> 0);
      if (!isIndex) {
        n += Math.min(rem - n, key.length * 2);
        if (n >= rem) break;
      }
      const childCost = walk(descriptor.value, rem - n, depth + 1);
      n += childCost > 0 ? childCost : chargeZeroSlot(rem - n);
      if (n >= rem) break;
    }
    return n;
  };
  return walk(value, limit, 0);
}

// REG-STRINGS-QUERY (tests/sandbox.mjs): only new, bounded search pages
// may be shortened. Never truncate the index returned by strings() or an
// arbitrary RPC result with similar properties.
const stringPages = new WeakSet();
function markStringPage(page) { stringPages.add(page); }

function trimStringPage(page, remaining) {
  // Leave room for the array and its completeness metadata. The caller
  // independently measures the final reply against the hard limit.
  let available = remaining - 512;
  for (let i = 0; i < page.length; i++) {
    available -= valueSize(page[i]);
    if (available < 0) {
      page.length = i;
      Object.assign(page, { complete:false, completeness:'partial', capped:true, reason:'output-budget-exhausted' });
      break;
    }
  }
}

function sandboxOutputSize(value) {
  const seen = new Set();
  const buffers = new Set();
  const stack = [value];
  const over = MAX_SANDBOX_OUTPUT_BYTES + 1;
  const measureBinary = (typeof binaryTransportBytes === 'function' && typeof BINARY_TRANSPORT_NATIVES === 'object' && BINARY_TRANSPORT_NATIVES)
    ? (x) => binaryTransportBytes(x, buffers, BINARY_TRANSPORT_NATIVES)
    : (() => {
      const abByteLength = Function.prototype.call.bind(
        Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get
      );
      const taBuffer = Function.prototype.call.bind(
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'buffer').get
      );
      const dvBuffer = Function.prototype.call.bind(
        Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer').get
      );
      return (x) => {
        let len = null;
        let backing = null;
        try {
          len = abByteLength(x);
        } catch {
          if (!ArrayBuffer.isView(x)) return null;
          try { backing = taBuffer(x); }
          catch { try { backing = dvBuffer(x); } catch {} }
          if (backing == null) return -1;
          try { len = abByteLength(backing); } catch { return -1; }
        }
        if (typeof len !== 'number' || !(len >= 0) || len % 1 !== 0) return -1;
        const owner = backing === null ? x : backing;
        if (buffers.has(owner)) return 0;
        buffers.add(owner);
        return len;
      };
    })();
  let bytes = 0;
  let nodes = 0;
  while (stack.length && bytes <= MAX_SANDBOX_OUTPUT_BYTES) {
    const x = stack.pop();
    if (++nodes > 4096) return over;
    if (x == null) { bytes += 4; continue; }
    if (typeof x === 'string') { bytes += x.length * 2; continue; }
    if (typeof x === 'number' || typeof x === 'bigint') { bytes += 16; continue; }
    if (typeof x === 'boolean') { bytes += 4; continue; }
    if (typeof x === 'undefined') { bytes += 4; continue; }
    const binary = measureBinary(x);
    if (binary !== null) {
      if (binary === -1 || binary < 0) return over;
      bytes += binary;
      continue;
    }
    if (typeof x !== 'object') return over;
    if (seen.has(x)) continue;
    seen.add(x);
    if (!Array.isArray(x)) {
      const proto = Object.getPrototypeOf(x);
      if (proto !== Object.prototype && proto !== null) return over;
    }
    const keys = Object.keys(x);
    bytes += keys.length * 8;
    if (keys.length > 2048) return over;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(x, key);
      if (!descriptor || typeof descriptor.get === 'function' || typeof descriptor.set === 'function') return over;
      bytes += key.length * 2;
      stack.push(descriptor.value);
    }
  }
  return bytes;
}

function isAbortSignalLike(signal) {
  if (signal == null) return true;
  const type = typeof signal;
  if (type !== 'object' && type !== 'function') return false;
  try {
    return typeof signal.aborted === 'boolean'
      && typeof signal.addEventListener === 'function'
      && typeof signal.removeEventListener === 'function';
  } catch {
    return false;
  }
}

function normalizeSandboxIndex(mode, index) {
  if (mode !== 'plugin') return 0;
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? index : null;
}

function normalizeSandboxDefinition(definition) {
  if (definition === undefined) return undefined;
  try {
    if (!definition || typeof definition !== 'object'
      || typeof definition.name !== 'string'
      || typeof definition.description !== 'string') return null;
    return {
      name: definition.name.slice(0, 80),
      description: definition.description.slice(0, 200),
    };
  } catch {
    return null;
  }
}

function isValidDiscoveryMetadata(value) {
  if (!Array.isArray(value) || value.length > MAX_PLUGIN_DEFINITIONS) return false;
  let bytes = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    if (typeof item.name !== 'string' || item.name.length > 80) return false;
    if (typeof item.description !== 'string' || item.description.length > 200) return false;
    bytes += (item.name.length + item.description.length) * 2;
    if (bytes > MAX_PLUGIN_METADATA_BYTES) return false;
  }
  return true;
}

const MAX_TIMER_DELAY = 2_147_483_647;

function normalizeSandboxTimeout(timeout) {
  if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0) return null;
  return Math.min(MAX_TIMER_DELAY, Math.max(50, timeout));
}

const NONCE_RE = /^[A-Za-z0-9+/_-]{1,512}={0,2}$/;

function inheritedCspNonce(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return '';
  const readValid = (el) => {
    const raw = (el && (el.nonce || el.getAttribute?.('nonce'))) || '';
    const trimmed = String(raw).trim();
    return NONCE_RE.test(trimmed) ? trimmed : '';
  };
  const current = readValid(doc.currentScript);
  if (current) return current;
  const scripts = doc.querySelectorAll?.('script') || [];
  for (const el of scripts) {
    const valid = readValid(el);
    if (valid) return valid;
  }
  return '';
}

function validHttpOrigin(origin) {
  if (typeof origin !== 'string' || !origin || origin === 'null') return '';
  try {
    const parsed = new URL(origin);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === origin) {
      return parsed.origin;
    }
  } catch { /* ignore */ }
  return '';
}

function buildFrameSrcdoc(nonce = inheritedCspNonce(), parentOrigin = '') {
  const validNonce = typeof nonce === 'string' && NONCE_RE.test(nonce.trim()) ? nonce.trim() : '';
  const validOrigin = validHttpOrigin(parentOrigin);
  let html = FRAME;
  if (validNonce) {
    html = html
      .replace("script-src 'unsafe-inline' blob:;", `script-src 'nonce-${validNonce}' blob:;`)
      .replace('<script>\n', `<script nonce="${validNonce}">\n`);
  }
  if (validOrigin) {
    html = html.replace('<script', `<meta name="hex-parent-origin" content="${validOrigin}">\n<script`);
  }
  return html;
}

export function runInSandbox({ source, mode = 'script', index = 0, api, out, timeout = 30000, signal, expectedDefinition }) {
  if (!isAbortSignalLike(signal)) {
    return Promise.resolve({ error: 'キャンセル設定に問題があるため、実行を開始できませんでした。もう一度お試しください。' });
  }
  if (typeof source !== 'string') {
    return Promise.resolve({ error: '実行するスクリプトの内容が無効です。プラグインのスクリプトを確認してください。' });
  }
  if (mode !== 'script' && mode !== 'discover' && mode !== 'plugin') {
    return Promise.resolve({ error: '指定された実行モードが無効です。設定を確認してもう一度お試しください。' });
  }
  const safeIndex = normalizeSandboxIndex(mode, index);
  if (safeIndex == null) {
    return Promise.resolve({ error: 'プラグイン定義の番号が無効です。プラグインの設定を確認してください。' });
  }
  const safeTimeout = normalizeSandboxTimeout(timeout);
  if (safeTimeout == null) {
    return Promise.resolve({ error: '実行時間の上限値が無効です。有効な時間を指定してもう一度お試しください。' });
  }
  const safeExpectedDefinition = mode === 'plugin'
    ? normalizeSandboxDefinition(expectedDefinition)
    : undefined;
  if (mode === 'plugin' && expectedDefinition !== undefined && safeExpectedDefinition == null) {
    return Promise.resolve({ error: 'プラグイン定義の設定値が無効です。プラグインの内容を確認してください。' });
  }

  return new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    const channel = new MessageChannel();
    const runController = new AbortController();
    let settled = false;
    let timer = null;
    let abortSubscribed = false;
    let rpcTotal = 0;
    let rpcConcurrent = 0;
    let rpcInputBytes = 0;
    let rpcOutputBytes = 0;
    let sandboxOutputMessages = 0;
    let sandboxOutputBytes = 0;
    let sandboxOutputWindow = Date.now();
    let sandboxOutputWindowCount = 0;

    function terminate() {
      try { channel.port1.postMessage({ t: 'terminate' }); } catch { /* ignore */ }
    }

    function onFrameReady(event) {
      if (event.source !== frame.contentWindow || !event.data) return;
      if (event.origin !== undefined && event.origin !== 'null') return;
      if (event.data.t === 'hexSandboxFrameError') {
        finish({ error: '安全な実行環境を準備できませんでした（乱数を利用できません）。再読み込みしてもう一度お試しください。' });
        return;
      }
      if (event.data.t !== 'hexSandboxFrameReady') return;
      const frameNonce = event.data.nonce;
      if (typeof frameNonce !== 'string' || !/^[0-9a-f]{32}$/.test(frameNonce)) return;
      window.removeEventListener('message', onFrameReady);
      // Security boundary: sandbox="allow-scripts" iframe has an opaque 'null' origin,
      // so '*' is required by the HTML spec for initial MessageChannel port2 handoff.
      // Authenticated via event.source === frame.contentWindow, opaque origin check,
      // and one-time frameNonce verified by the iframe before accepting port2.
      const initPayload = { t: 'init', nonce: frameNonce };
      frame.contentWindow.postMessage(initPayload, '*', [channel.port2]);
    }
    window.addEventListener('message', onFrameReady);

    function onAbort() {
      finish({ error: '処理をキャンセルしました。必要に応じて再実行してください。', aborted: true });
    }

    function onPageHide() {
      finish({ error: 'ページが閉じられたため、実行を停止しました。' });
    }
    window.addEventListener('pagehide', onPageHide, { once: true });

    function failBudget(message) {
      finish({ error: message });
    }

    function finish(value) {
      if (settled) return;
      settled = true;
      runController.abort(value?.error || 'sandbox-finished');
      if (timer) clearTimeout(timer);
      if (abortSubscribed) {
        abortSubscribed = false;
        try { signal.removeEventListener('abort', onAbort); } catch { /* cleanup must continue */ }
      }
      window.removeEventListener('message', onFrameReady);
      window.removeEventListener('pagehide', onPageHide);
      terminate();
      channel.port1.close();
      frame.remove();
      resolve(value);
    }

    if (signal != null) {
      try {
        if (signal.aborted) {
          onAbort();
          return;
        }
        abortSubscribed = true;
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      } catch {
        finish({ error: 'キャンセル設定に問題があるため、実行を開始できませんでした。もう一度お試しください。' });
        return;
      }
    }

    timer = setTimeout(
      () => finish({ timedOut: true, error: '実行時間が上限を超えたため、安全に停止しました。スクリプトの処理量を見直してください。' }),
      safeTimeout
    );

    channel.port1.onmessage = async (e) => {
      if (settled) return;
      try {
      const m = e.data;
      if (!m || typeof m !== 'object' || typeof m.t !== 'string') {
        failBudget('実行環境から不正な応答を受け取ったため、安全に停止しました。プラグインの内容を確認するか、再実行してください。');
        return;
      }
      if (m.t === 'ready') {
        const start = { t: 'start', source, mode, index: safeIndex };
        if (safeExpectedDefinition !== undefined) start.expectedDefinition = safeExpectedDefinition;
        channel.port1.postMessage(start);
      } else if (m.t === 'print') {
        if (!Array.isArray(m.args)) return failBudget('実行結果の形式が正しくないため、安全に停止しました。プラグインの出力を確認してください。');
        const now = Date.now();
        if (now - sandboxOutputWindow >= 1000) { sandboxOutputWindow = now; sandboxOutputWindowCount = 0; }
        const bytes = sandboxOutputSize({ t: 'print', args: m.args });
        sandboxOutputMessages++;
        sandboxOutputWindowCount++;
        sandboxOutputBytes += bytes;
        if (bytes > MAX_SANDBOX_OUTPUT_BYTES
          || sandboxOutputMessages > MAX_SANDBOX_OUTPUT_MESSAGES
          || sandboxOutputBytes > MAX_SANDBOX_OUTPUT_BYTES
          || sandboxOutputWindowCount > MAX_SANDBOX_OUTPUT_PER_SECOND) {
          return failBudget('出力サイズが安全上限を超えたため、安全に停止しました。出力内容を減らして再実行してください。');
        }
        try { out(...m.args); } catch { /* output must not stop the sandbox */ }
      } else if (m.t === 'budgetExceeded') {
        if (typeof m.error !== 'string' || m.error.length > 4096) return failBudget('実行上限の通知が正しくないため、安全に停止しました。再実行してください。');
        failBudget(m.error || 'sandbox RPC budget exceeded');
      } else if (m.t === 'rpc') {
        if (!Number.isSafeInteger(m.id) || m.id <= 0 || typeof m.method !== 'string' || m.method.length === 0 || m.method.length > 128 || !Array.isArray(m.args)) {
          return failBudget('アプリとの通信メッセージが不正なため、安全に停止しました。プラグインを確認するか、再実行してください。');
        }
        const inputBytes = valueSize(m.args, new Set(), MAX_RPC_INPUT_BYTES + 1);
        rpcTotal++;
        rpcInputBytes += inputBytes;
        if (rpcTotal > MAX_RPC_TOTAL) return failBudget('呼び出し回数（RPC 総数）が上限を超えたため、安全に停止しました。ループや呼び出し回数を見直してください。');
        if (rpcConcurrent >= MAX_RPC_CONCURRENT) return failBudget('同時実行数（RPC）が上限を超えたため、安全に停止しました。並列実行数を減らして再実行してください。');
        if (rpcInputBytes > MAX_RPC_INPUT_BYTES) return failBudget('渡されたデータ（RPC 引数）がサイズ上限を超えたため、安全に停止しました。データ量を減らしてください。');
        rpcConcurrent++;
        let value, error;
        try {
          const allowed = api && typeof m.method === 'string' && Object.prototype.hasOwnProperty.call(api, m.method);
          const fn = allowed ? api[m.method] : null;
          if (typeof fn !== 'function') throw new Error('許可されていないAPIです: ' + m.method);
          // All host APIs receive a final branded execution context that
          // cannot be forged across structuredClone or shadowed by untrusted
          // positional arguments.
          const hostContext = Object.freeze({
            [SANDBOX_EXECUTION_CONTEXT]: true,
            signal: runController.signal,
          });
          value = await fn(...m.args, hostContext);
          if (runController.signal.aborted) return;
          // PR #10307 (tests/sandbox.mjs): two concurrent scans can start
          // with the same allowance. Fit the later page to the live budget,
          // then charge its actual cost without yielding between the two.
          const remaining = MAX_RPC_OUTPUT_BYTES - rpcOutputBytes;
          let cost = valueSize(value);
          if (cost > remaining && stringPages.has(value)) {
            trimStringPage(value, remaining);
            cost = valueSize(value);
          }
          rpcOutputBytes += cost;
          if (rpcOutputBytes > MAX_RPC_OUTPUT_BYTES) return failBudget('取得するデータ（RPC 戻り値）がサイズ上限を超えたため、安全に停止しました。取得範囲を絞ってください。');
        } catch (err) {
          try {
            error = (err && typeof err.message === 'string' && err.message) || String(err);
          } catch {
            error = 'アプリとの通信（RPC）でエラーが発生しました。プラグインの呼び出し内容を確認して再実行してください。';
          }
        } finally {
          rpcConcurrent = Math.max(0, rpcConcurrent - 1);
        }
        if (settled) return;
        try { channel.port1.postMessage({ t: 'rpcResult', id: m.id, value, error }); }
        catch {
          try { channel.port1.postMessage({ t: 'rpcResult', id: m.id, error: '実行結果を受け取れませんでした。もう一度お試しください。' }); }
          catch { failBudget('通信結果（RPC）を返せなかったため、安全に停止しました。再実行してください。'); }
        }
      } else if (m.t === 'done') {
        if (mode === 'discover') {
          if (!isValidDiscoveryMetadata(m.value)) {
            return failBudget('プラグイン定義の情報に不備があるため、安全に停止しました。プラグインの設定を確認してください。');
          }
        } else if (m.value !== null) {
          return failBudget('完了通知の形式が正しくないため、安全に停止しました。再実行してください。');
        }
        finish({ ok: true, value: m.value });
      } else if (m.t === 'error') {
        if (typeof m.error !== 'string' || m.error.length > 4096) return failBudget('エラー通知の形式が正しくないため、安全に停止しました。再実行してください。');
        const ja = globalThis.document?.documentElement?.lang?.startsWith('ja');
        // REG-WEBKIT-SCRIPT (tests/sandbox.mjs): WebKit may return
        // just “Load failed”, even for print(1). Never retry user code.
        if (ja && /^load failed\.?$/i.test(m.error)) {
          finish({ error: 'スクリプトの読み込みに失敗しました。ページを再読み込みしても続く場合は、別のブラウザーでお試しください。' });
          return;
        }
        if (ja && /(?:cannot mix bigint|invalid mix of bigint|can't convert bigint|cannot convert a bigint value to a number)/i.test(m.error)) {
          finish({ error: 'BigInt と通常の数値を直接混ぜて計算できません。整数同士の計算では 1n や BigInt(値) を使って型を揃えてください。' });
          return;
        }
        if (ja && /(?:^not an integer\.?$|cannot convert .* to (?:a |an )?bigint|cannot be converted to (?:a |an )?bigint|invalid bigint syntax|failed to parse .*bigint|bigint.*(?:not an integer|must be an integer|non-integer)|(?:non-integer|non-integral).*bigint)/i.test(m.error)) {
          finish({ error: 'この値は BigInt に変換できません。整数か、整数を表す文字列を指定してください。' });
          return;
        }
        if (ja && /(?:serialize (?:a )?bigint|bigint.*serializ)/i.test(m.error)) {
          finish({ error: 'BigInt はそのまま JSON に変換できません。先に String(値) で文字列にしてください。' });
          return;
        }
        finish({ error: m.error || 'スクリプトを実行できませんでした。内容を確認してもう一度お試しください。' });
      } else {
        failBudget('不明な制御メッセージを受信したため、安全に停止しました。再実行してください。');
      }
      } catch {
        failBudget('実行環境との通信処理中にエラーが発生したため、安全に停止しました。再実行してください。');
      }
    };

    try {
      const parentOrigin = typeof window !== 'undefined' && window.location ? validHttpOrigin(window.location.origin) : '';
      frame.srcdoc = buildFrameSrcdoc(inheritedCspNonce(), parentOrigin);
      if (!document.body) throw new Error('document.body is unavailable');
      document.body.append(frame);
    } catch (err) {
      finish({ error: (err && err.message) || String(err) });
    }
  });
}

export { MAX_PLUGIN_DEFINITIONS, MAX_PLUGIN_METADATA_BYTES, SANDBOX_EXECUTION_CONTEXT, buildFrameSrcdoc, inheritedCspNonce, markStringPage };
