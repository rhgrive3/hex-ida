import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseJvm, probeJvm } from '../js/managed/jvm/parser.js';
import { parseJvm as parseJvmCore } from '../js/managed/jvm/parser-core.js';
import { parseWasm } from '../js/managed/wasm/parser.js';
import { liftWasmFunction as liftWasmFunctionCore } from '../js/managed/wasm/lifter-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function pushU16(out, v) { out.push((v >>> 8) & 0xff, v & 0xff); }
function pushU32(out, v) { out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); }
function pushUtf8(out, str) {
  const bytes = Buffer.from(str, 'utf8');
  out.push(1);
  pushU16(out, bytes.length);
  for (const b of bytes) out.push(b);
}

/**
 * Build a minimal Java 11 (major 55) class containing a chain or cycle of
 * CONSTANT_Dynamic (tag 17) entries referencing BootstrapMethods.
 */
function buildDynamicClass(chainLength, { cyclic = false } = {}) {
  const out = [];
  out.push(0xca, 0xfe, 0xba, 0xbe);
  pushU16(out, 0);  // minor
  pushU16(out, 55); // major (Java 11, supports CONSTANT_Dynamic tag 17)

  // Fixed CP entries:
  // 1: Utf8 "DynChain"
  // 2: Class -> 1
  // 3: Utf8 "java/lang/Object"
  // 4: Class -> 3
  // 5: Utf8 "BootstrapMethods"
  // 6: Utf8 "d"
  // 7: Utf8 "I"
  // 8: NameAndType(6, 7)
  // 9: Utf8 "bsm"
  // 10: Utf8 "(Ljava/lang/invoke/MethodHandles$Lookup;Ljava/lang/String;Ljava/lang/Class;)Ljava/lang/Object;"
  // 11: NameAndType(9, 10)
  // 12: Methodref(2, 11)
  // 13: MethodHandle(kind=6 invokestatic, ref=12)
  // 14..(14+chainLength-1): CONSTANT_Dynamic(bsmAttrIdx=i, nat=8)
  const firstDyn = 14;
  const cpCount = firstDyn + chainLength;
  assert.ok(cpCount <= 0xffff, 'constant pool count must fit uint16');
  pushU16(out, cpCount);

  pushUtf8(out, 'DynChain');                 // 1
  out.push(7); pushU16(out, 1);              // 2
  pushUtf8(out, 'java/lang/Object');         // 3
  out.push(7); pushU16(out, 3);              // 4
  pushUtf8(out, 'BootstrapMethods');         // 5
  pushUtf8(out, 'd');                        // 6
  pushUtf8(out, 'I');                        // 7
  out.push(12); pushU16(out, 6); pushU16(out, 7); // 8
  pushUtf8(out, 'bsm');                      // 9
  pushUtf8(out, '(Ljava/lang/invoke/MethodHandles$Lookup;Ljava/lang/String;Ljava/lang/Class;)Ljava/lang/Object;'); // 10
  out.push(12); pushU16(out, 9); pushU16(out, 10); // 11
  out.push(10); pushU16(out, 2); pushU16(out, 11); // 12
  out.push(15, 6); pushU16(out, 12);         // 13

  for (let i = 0; i < chainLength; i++) {
    out.push(17);
    pushU16(out, i); // bsmAttrIdx
    pushU16(out, 8); // natIdx
  }

  pushU16(out, 0x0021); // ACC_PUBLIC | ACC_SUPER
  pushU16(out, 2);      // this_class
  pushU16(out, 4);      // super_class
  pushU16(out, 0);      // interfaces_count
  pushU16(out, 0);      // fields_count
  pushU16(out, 0);      // methods_count
  pushU16(out, 1);      // attributes_count

  // BootstrapMethods attribute
  const bsmEntries = [];
  pushU16(bsmEntries, chainLength);
  for (let i = 0; i < chainLength; i++) {
    pushU16(bsmEntries, 13); // bootstrap_method_ref
    if (i < chainLength - 1) {
      pushU16(bsmEntries, 1);
      pushU16(bsmEntries, firstDyn + i + 1);
    } else if (cyclic) {
      pushU16(bsmEntries, 1);
      pushU16(bsmEntries, firstDyn);
    } else {
      pushU16(bsmEntries, 0);
    }
  }
  pushU16(out, 5); // "BootstrapMethods"
  pushU32(out, bsmEntries.length);
  for (const b of bsmEntries) out.push(b);

  return Uint8Array.from(out);
}

test('JVM CONSTANT_Dynamic handles long acyclic chain without stack overflow', () => {
  const bytes = buildDynamicClass(15000, { cyclic: false });
  const parsedCore = parseJvmCore(bytes, { binaryId: 'dyn-chain-core' });
  assert.equal(parsedCore.thisClassName, 'DynChain');
  const parsed = parseJvm(bytes, { binaryId: 'dyn-chain-full' });
  assert.equal(parsed.thisClassName, 'DynChain');
});

test('JVM CONSTANT_Dynamic still rejects cycles via iterative DFS', () => {
  const bytes = buildDynamicClass(5000, { cyclic: true });
  assert.throws(() => parseJvmCore(bytes, { binaryId: 'dyn-cycle-core' }), /jvm-cyclic-constant-dynamic/);
  assert.throws(() => parseJvm(bytes, { binaryId: 'dyn-cycle-full' }), /jvm-cyclic-constant-dynamic/);
});

test('JVM class version bounds align across router, parser, and SUPPORT_MATRIX docs', () => {
  const sourceLoaders = fs.readFileSync(path.join(ROOT, 'js/binary/source-loaders.js'), 'utf8');
  const match = /if\s*\(\s*major\s*>=\s*(\d+)\s*&&\s*major\s*<=\s*(\d+)\s*\)\s*return\s*'jvm'/.exec(sourceLoaders);
  assert.ok(match, 'source-loaders.js must guard JVM major version range');
  assert.equal(Number(match[1]), 45, 'JVM min major version must be 45');
  assert.equal(Number(match[2]), 61, 'JVM max major version in router must match parser (61)');

  const minimal62 = new Uint8Array(10);
  minimal62.set([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 62, 0x00, 0x01]);
  assert.equal(probeJvm(minimal62).supported, false);
  assert.equal(probeJvm(minimal62).reason, 'unsupported-version');

  const docs = fs.readFileSync(path.join(ROOT, 'docs/SUPPORT_MATRIX.md'), 'utf8');
  assert.match(docs, /\.class/, 'SUPPORT_MATRIX.md must document JVM .class routing');
  assert.match(docs, /45.?61/, 'SUPPORT_MATRIX.md must document supported JVM major version range 45-61');
});

function wasmModuleWith(bytecode, bodyOffset = 100) {
  return {
    moduleId: 'wasm:audit-t07',
    imageId: 'image:audit-t07',
    formatVersion: '1',
    vmSpecEdition: 'core-3.0',
    imports: [],
    types: [{ params: [], results: [] }],
    functions: [0],
    tables: [],
    memories: [],
    globals: [],
    codeBodies: [{ bodyOffset, locals: [], bytecode: Uint8Array.from(bytecode) }],
    exports: [],
  };
}

test('WASM lifter preserves exact bit patterns for f32.const and f64.const', () => {
  const f32Cases = [
    { name: 'quiet-nan-payload', bits: 0x7fc01234, expectedHex: '0x7fc01234' },
    { name: 'neg-zero', bits: 0x80000000, expectedHex: '0x80000000' },
    { name: 'subnormal', bits: 0x00000001, expectedHex: '0x00000001' },
    { name: 'pos-inf', bits: 0x7f800000, expectedHex: '0x7f800000' },
  ];
  for (const tc of f32Cases) {
    const imm = new Uint8Array(4);
    new DataView(imm.buffer).setUint32(0, tc.bits, true);
    const lifted = liftWasmFunctionCore(0, wasmModuleWith([0x43, ...imm, 0x1a, 0x0b]));
    assert.equal(lifted.aggregateCompleteness, 'partial');
    assert.equal(lifted.bundles.length, 1);
    assert.equal(lifted.bundles[0].mnemonic, 'f32.const');
    assert.equal(lifted.bundles[0].producedValues.length, 1, `missing producedValues for f32 ${tc.name}`);
    assert.equal(lifted.bundles[0].producedValues[0].constantBits, tc.expectedHex, `f32 ${tc.name} bits mismatch`);
  }

  const f64Cases = [
    { name: 'quiet-nan-payload', bits: 0x7ff8000000001234n, expectedHex: '0x7ff8000000001234' },
    { name: 'neg-zero', bits: 0x8000000000000000n, expectedHex: '0x8000000000000000' },
    { name: 'subnormal', bits: 0x0000000000000001n, expectedHex: '0x0000000000000001' },
  ];
  for (const tc of f64Cases) {
    const imm = new Uint8Array(8);
    new DataView(imm.buffer).setBigUint64(0, tc.bits, true);
    const lifted = liftWasmFunctionCore(0, wasmModuleWith([0x44, ...imm, 0x1a, 0x0b]));
    assert.equal(lifted.aggregateCompleteness, 'partial');
    assert.equal(lifted.bundles.length, 1);
    assert.equal(lifted.bundles[0].mnemonic, 'f64.const');
    assert.equal(lifted.bundles[0].producedValues.length, 1, `missing producedValues for f64 ${tc.name}`);
    assert.equal(lifted.bundles[0].producedValues[0].constantBits, tc.expectedHex, `f64 ${tc.name} bits mismatch`);
  }
});

test('WASM lifter preserves known prefix and marks partial on unsupported instruction', () => {
  const lifted = liftWasmFunctionCore(0, wasmModuleWith([
    0x41, 0x2a,                         // i32.const 42
    0x1a,                               // drop
    0x43, 0x00, 0x00, 0x00, 0x80,       // f32.const -0.0 (unsupported semantic)
    0x1a,                               // must not be lifted after stop
    0x0b,
  ]));
  assert.equal(lifted.aggregateCompleteness, 'partial');
  assert.deepEqual(
    lifted.bundles.map((b) => b.mnemonic),
    ['i32.const', 'drop', 'f32.const'],
    'known prefix before unsupported instruction must be preserved',
  );
  assert.equal(lifted.bundles[0].completeness, 'exact');
  assert.equal(lifted.bundles[1].completeness, 'exact');
  assert.equal(lifted.bundles[2].completeness, 'partial');
  assert.equal(lifted.bundles[2].producedValues[0].constantBits, '0x80000000');
});

test('WASM lifter downgrades br_table with unresolved target to partial on early stop', () => {
  // block (void)
  //   i32.const 0
  //   br_table [0] default=0   (targets outer block whose end is after f32.const)
  //   f32.const 1.0            (unsupported semantic -> stops lifting before block end)
  // end
  // end
  const lifted = liftWasmFunctionCore(0, wasmModuleWith([
    0x02, 0x40,                         // block empty
    0x41, 0x00,                         // i32.const 0
    0x0e, 0x01, 0x00, 0x00,             // br_table len=1, case0=0, default=0
    0x43, 0x00, 0x00, 0x80, 0x3f,       // f32.const 1.0
    0x1a,                               // drop the float for the void block
    0x0b,                               // end block
    0x0b,                               // end func
  ]));
  assert.equal(lifted.aggregateCompleteness, 'partial');
  const brTableBundle = lifted.bundles.find((b) => b.mnemonic === 'br_table');
  assert.ok(brTableBundle, 'br_table bundle must be retained in prefix');
  assert.equal(brTableBundle.completeness, 'partial', 'br_table with unresolved target after early stop must be partial');
  assert.ok(
    brTableBundle.unknownEffects.some((u) => u.reason === 'unresolved-branch-target-after-early-stop'),
    'br_table must record unresolved-branch-target-after-early-stop',
  );
  const f32Bundle = lifted.bundles.find((b) => b.mnemonic === 'f32.const');
  assert.ok(f32Bundle, 'f32.const bundle must be retained');
  assert.equal(f32Bundle.completeness, 'partial');
  assert.equal(f32Bundle.producedValues.length, 1);
  assert.equal(f32Bundle.producedValues[0].constantBits, '0x3f800000');
});

function encodeUleb(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}
function wasmSection(id, payload) {
  return [id, ...encodeUleb(payload.length), ...payload];
}

test('WASM parser avoids O(N^2) imports.filter inside code body loop and preserves float const bits', () => {
  const parserCoreSrc = fs.readFileSync(path.join(ROOT, 'js/managed/wasm/parser-core.js'), 'utf8');
  assert.ok(!parserCoreSrc.includes('imports.filter('), 'parser-core.js must not call imports.filter repeatedly');
  const parserSrc = fs.readFileSync(path.join(ROOT, 'js/managed/wasm/parser.js'), 'utf8');
  assert.ok(!parserSrc.includes('.filter('), 'parser.js must partition imports in a single pass');

  // Functional check: parse module with f32.const NaN payload global
  const typeSec = wasmSection(1, [1, 0x60, 0, 0]);
  const nanBytes = new Uint8Array(4);
  new DataView(nanBytes.buffer).setUint32(0, 0x7fc01234, true);
  const globalSec = wasmSection(6, [1, 0x7d, 0, 0x43, ...nanBytes, 0x0b]);
  const wasmBytes = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...globalSec]);
  const mod = parseWasm(wasmBytes, { binaryId: 'wasm-nan-const' });
  assert.equal(mod.globals[0].init.ops[0].rawBits, '0x7fc01234');
});

function extractWorkerPrelude() {
  const src = fs.readFileSync(path.join(ROOT, 'js/sandbox.js'), 'utf8');
  const start = src.indexOf('const WORKER_PRELUDE = String.raw`');
  const end = src.indexOf('`;\n\nconst WORKER_POSTLUDE', start);
  assert.ok(start >= 0 && end > start, 'WORKER_PRELUDE must be extractable');
  const rawTemplate = src.slice(start + 'const WORKER_PRELUDE = String.raw`'.length, end);
  // Extract createBinaryTransportNatives and binaryTransportBytes helpers for interpolation
  const helpersStart = src.indexOf('function binaryTransportBytes(');
  const helpersEnd = src.indexOf('\n\nconst BINARY_TRANSPORT_NATIVES =', helpersStart);
  const helpersSrc = src.slice(helpersStart, helpersEnd);
  const { createBinaryTransportNatives, binaryTransportBytes } = new Function(
    `${helpersSrc}\nreturn { createBinaryTransportNatives, binaryTransportBytes };`,
  )();
  return rawTemplate
    .replace('${createBinaryTransportNatives.toString()}', createBinaryTransportNatives.toString())
    .replace('${binaryTransportBytes.toString()}', binaryTransportBytes.toString());
}

function runPreludeHarness(userBody) {
  const prelude = extractWorkerPrelude();
  const events = { sent: [], closed: 0, publicOut: [] };
  const control = {
    onmessage: null,
    postMessage(msg) { events.sent.push(msg); },
    start() {},
  };
  const ctx = vm.createContext({
    importScripts() {},
    postMessage(msg) { events.publicOut.push(msg); },
    structuredClone: globalThis.structuredClone,
    close() { events.closed++; },
    Blob,
    URL,
    console,
    setTimeout,
    clearTimeout,
  });
  ctx.self = ctx;
  ctx.globalThis = ctx;
  // Stub nativeImportScripts via Blob tracking: instead of real Blob URL loading,
  // execute __hexRun directly by appending it before closing the IIFE.
  const script = `${prelude}\n  const __hexRun = async () => {\n${userBody}\n  };\n})();`;
  vm.runInContext(script, ctx);
  ctx.onmessage({ data: { t: 'start' }, ports: [control] });
  return { events, ctx };
}

test('Sandbox WORKER_PRELUDE fails closed on throwing Proxy in outputSize', async () => {
  const { events } = runPreludeHarness(`
    const badProxy = new Proxy({}, {
      getPrototypeOf() { throw new Error('trap-proto'); },
      ownKeys() { throw new Error('trap-keys'); },
    });
    print(badProxy);
  `);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(events.sent.some((m) => m.t === 'outputLimit'), 'throwing Proxy in print() must trigger outputLimit');
  assert.ok(events.closed >= 1, 'throwing Proxy in print() must close worker');
});

test('Sandbox WORKER_PRELUDE resists global tampering of close, Promise, BigInt, String, and prototypes', async () => {
  const { events, ctx } = runPreludeHarness(`
    Array.prototype.push = () => { throw new Error('hijacked-push'); };
    BigInt.prototype.toString = () => 'HIJACKED';
    String.prototype.toUpperCase = () => 'HIJACKED';
    String.prototype.padStart = () => 'HIJACKED';
    String.prototype.slice = () => 'HIJACKED';
    globalThis.close = () => { /* attacker suppressed close */ };
    globalThis.Promise = { resolve() { throw new Error('hijacked-promise'); } };
    globalThis.BigInt = () => { throw new Error('hijacked-bigint'); };
    globalThis.String = () => { throw new Error('hijacked-string'); };
    globalThis.Error = function() { return { hijacked: true }; };

    const formatted = hex.hex(0x2a, 4);
    if (formatted !== '0x002A') throw new Error('hex.hex compromised: ' + formatted);
    // Trigger output limit breach — must still invoke captured native close()
    print('x'.repeat(300 * 1024));
  `);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(events.sent.some((m) => m.t === 'outputLimit'), 'expected outputLimit after huge print');
  assert.ok(events.closed >= 1, 'captured native close() must run even when globalThis.close is overwritten');
  for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Worker', 'SharedWorker', 'importScripts', 'WebTransport', 'BroadcastChannel']) {
    assert.equal(ctx[name], undefined, `${name} must remain undefined`);
    const desc = Object.getOwnPropertyDescriptor(ctx, name);
    assert.equal(desc?.configurable, false, `${name} must be non-configurable`);
    assert.equal(desc?.writable, false, `${name} must be non-writable`);
  }
});

test('Sandbox WORKER_PRELUDE errorText handles adversarial thrown objects without crashing', async () => {
  const { events } = runPreludeHarness(`
    throw {
      get message() { throw new Error('getter-boom'); },
      toString() { throw new Error('tostring-boom'); },
    };
  `);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(events.sent.some((m) => m.t === 'error' && typeof m.error === 'string'), 'must send safe error string');
});

test('Sandbox WORKER_PRELUDE reports top-level rejection even when Promise.prototype.catch is tampered', async () => {
  const { events } = runPreludeHarness(`
    Promise.prototype.catch = () => { /* suppress error handler */ };
    throw new Error('uncaught-after-catch-tamper');
  `);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(
    events.sent.some((m) => m.t === 'error' && m.error === 'uncaught-after-catch-tamper'),
    'captured nativePromiseCatch must still report top-level rejection',
  );
});

test('REG-WASM-EARLY-STOP-BRANCH: br, br_if, if and dropped trampolines are partial after an early stop', () => {
  const stop = [0x43, 0x00, 0x00, 0x80, 0x3f, 0x1a, 0x0b, 0x0b]; // f32.const; drop; end; end
  const cases = {
    br: [0x02, 0x40, 0x0c, 0x00, ...stop],
    br_if: [0x02, 0x40, 0x41, 0x00, 0x0d, 0x00, ...stop],
    if: [0x41, 0x00, 0x04, 0x40, ...stop],
    'br_if ': [0x02, 0x40, 0x41, 0x07, 0x41, 0x00, 0x0d, 0x00, 0x1a, ...stop], // excess value: trampoline
  };
  for (const [name, code] of Object.entries(cases)) {
    const lifted = liftWasmFunctionCore(0, wasmModuleWith(code));
    const bundle = lifted.bundles.find((b) => b.mnemonic === name.trim());
    assert.equal(bundle.completeness, 'partial', name);
    assert.ok(bundle.unknownEffects.some((u) => u.reason === 'unresolved-branch-target-after-early-stop'), name);
  }
  // A backward branch is known before the stop.
  const loop = liftWasmFunctionCore(0, wasmModuleWith([0x03, 0x40, 0x41, 0x00, 0x0d, 0x00, ...stop]));
  assert.equal(loop.bundles.find((b) => b.mnemonic === 'br_if').completeness, 'exact');
});
