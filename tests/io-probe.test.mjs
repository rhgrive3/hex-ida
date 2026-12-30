import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LocalFunctionSandboxAdapter } from '../js/adapters/index.js';
import { openBinary } from '../js/binary/index.js';
import { wasmDecodeArm64Batch } from '../js/core/hex-engine-bridge.js';
import { lang, setLang } from '../js/i18n.js';
import { resetAppRuntime, traceAppFunction } from '../js/runtime/app-runtime.js';
import { buildSampleBinary } from '../js/sample.js';
import {
  probeFunction, summarize, arityFromPseudocode, asReturnInt, inputVectors,
  parseRuntimeInputs, observedRuntimeInputs, runtimeStopInfo, runtimeStopText, formatRuntimeWord,
} from '../js/analysis/io-probe.js';

const traceOf = (fn, extra = {}) => async (_app, _addr, { args }) => {
  if (extra.throwOn && extra.throwOn(args)) throw Object.assign(new Error('boom'), { code: 'emulator-fault' });
  const value = fn(args.map((v) => BigInt.asIntN(32, v)));
  if (value === 'timeout') return { observation: { stop: { kind: 'timeout' } } };
  return {
    observation: { stop: { kind: 'return' }, returnValue: BigInt.asUintN(64, BigInt(value)) & 0xFFFFFFFFn },
    trace: { events: extra.writes ? [{ type: 'memory-write', region: 'globals' }, { type: 'memory-write', region: 'stack' }] : [] },
  };
};

test('REG-RUNTIME-STOP-CODE: localized messages cannot turn a fault into a return', async () => {
  const adapter = new LocalFunctionSandboxAdapter({});
  await adapter.launch({ address: 0x1000n });
  const emu = adapter.sandbox.emulator;
  emu.stopCode = 'execution-fault';
  emu.stopped = '最初の呼び出し元まで戻ってきました（実行完了）。';
  assert.equal((await adapter.resume()).stop.kind, 'exception');
  emu.stopCode = 'program-return';
  emu.stopped = 'Finished';
  assert.deepEqual((await adapter.resume()).stop, { kind: 'return', message: 'Finished' });
  assert.equal((await adapter.stepInto()).stop.kind, 'return');
  emu.faultCode = 'program-return';
  assert.equal((await adapter.resume()).stop.kind, 'exception', 'an error code alone cannot establish a return');
});

test('REG-RUNTIME-STOP-CODE: Test inputs runs the bundled Mach-O _add in either language', async () => {
  const bytes = buildSampleBinary();
  const image = openBinary(bytes);
  const { address } = image.symbols.find(s => s.name === '_add');
  const text = image.sections.find(s => s.name === '__text');
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset + Number(text.fileOffset), Number(text.size / 4n));
  const decoded = wasmDecodeArm64Batch(words, text.address);
  const chunk = { mn: decoded.map(i => i.mn), ops: decoded.map(i => i.ops) };
  const app = {
    store: new Map([
      ['fileInfo', { hash: 'bundled-sample' }], ['architecture', image.arch],
      ['regions', [{ id: text.name, vmAddr: text.address, size: text.size, exec: text.perms.execute }]],
    ]),
    backend: { fetchChunk: async () => chunk },
  };
  const previous = lang();
  try {
    for (const language of ['en', 'ja']) {
      setLang(language);
      const options = { trace: traceAppFunction, arity: 2 };
      const { rows } = await probeFunction(app, address, options);
      assert.deepEqual(rows[1].args, [1n, 2n]);
      assert.deepEqual(rows.map(r => r.out), [0n, 3n, 7n, 13n, 4n, 107n], language);
      assert.ok(rows.every(r => r.stop === 'return'));
      const defaults = await traceAppFunction(app, address);
      const actual = observedRuntimeInputs(defaults);
      assert.equal(actual.syntheticArg0, true);
      assert.deepEqual(actual.args, [0x600000001000n]);
      assert.equal(formatRuntimeWord(defaults.observation.returnValue), '0x1000');
      const { rows:custom } = await probeFunction(app, address, {
        ...options, customInputs: parseRuntimeInputs('0x22, -3\n0 0\n18446744073709551615 3\n-9223372036854775808 2'),
      });
      assert.deepEqual(custom.map(r => r.actual.args), [
        [34n, 0xFFFFFFFFFFFFFFFDn], [0n, 0n], [0xFFFFFFFFFFFFFFFFn, 3n], [0x8000000000000000n, 2n],
      ]);
      assert.deepEqual(custom.map(r => formatRuntimeWord(r.rawOut)), ['0x1f', '0x0', '0x2', '0x2']);
      assert.equal(custom[0].actual.syntheticArg0, false);
      const { rows:single } = await probeFunction(app, address, { ...options, arity:1 });
      const negative = single.find(row => row.args[0] === -1n);
      assert.equal(formatRuntimeWord(negative.rawOut), '0xffffffff');
      assert.equal(negative.out, -1n, 'signed interpretation is different from the x0 witness');
      const { rows:[zeroArity] } = await probeFunction(app, address, { ...options, arity:0 });
      assert.deepEqual(zeroArity.args, []);
      assert.deepEqual(zeroArity.actual, { args:[0x600000001000n], syntheticArg0:true });
      assert.equal(formatRuntimeWord(zeroArity.rawOut), '0x1000');
      const limited = await probeFunction(app, address, { ...options, maxSteps: 1 });
      assert.equal(limited.rows.length, rows.length);
      assert.ok(limited.rows.every(r => r.stop === 'timeout' && r.out === null), language);
    }
  } finally {
    setLang(previous);
    await resetAppRuntime(app);
  }
});

test('linear, sum and constant rules are found only when every row agrees', async () => {
  let r = await probeFunction({}, 0n, { trace: traceOf(([x]) => 3n * x + 1n), arity: 1 });
  assert.equal(summarize(r.rows), '引数1 × 3 + 1 を返す');
  r = await probeFunction({}, 0n, { trace: traceOf(([a, b]) => a + b), arity: 2 });
  assert.equal(summarize(r.rows), '引数1 + 引数2 を返す');
  r = await probeFunction({}, 0n, { trace: traceOf(() => 7n), arity: 1 });
  assert.equal(summarize(r.rows), 'いつも 7 を返す');
  r = await probeFunction({}, 0n, { trace: traceOf(([x]) => (x > 0n ? 2n * x : x)), arity: 1 });
  assert.equal(summarize(r.rows), null, 'piecewise behaviour has no single rule');
  r = await probeFunction({}, 0n, { trace: traceOf(([x]) => (x > 2n ? 1n : 0n)), arity: 1 });
  assert.equal(summarize(r.rows), '0 か 1 を返す');
});

test('negative int results are shown as signed values', async () => {
  const r = await probeFunction({}, 0n, { trace: traceOf(([x]) => -x), arity: 1 });
  assert.equal(r.rows.find((row) => row.args[0] === 3n).out, -3n);
  assert.equal(summarize(r.rows), '-引数1 を返す');
  assert.equal(asReturnInt(0xFFFFFFFFn), -1n);
});

test('timeouts, errors and side effects are reported, and block rules', async () => {
  const r = await probeFunction({}, 0n, { trace: traceOf(([x]) => (x === 10n ? 'timeout' : x), { throwOn: ([x]) => x === 100n, writes: true }), arity: 1 });
  assert.equal(r.rows.find((row) => row.args[0] === 10n).stop, 'timeout');
  assert.equal(r.rows.find((row) => row.args[0] === 100n).stop, 'error');
  assert.equal(r.rows[0].writes, 1, 'stack writes are not side effects');
  assert.equal(summarize(r.rows), null);
});

test('REG-RUNTIME-STOP-CODE: a rejected trace deadline is a timeout with no output', async () => {
  const trace = async () => { throw Object.assign(new Error('deadline'), { code: 'timeout' }); };
  const { rows } = await probeFunction({}, 0n, { trace, arity: 0 });
  assert.equal(rows[0].stop, 'timeout');
  assert.equal(rows[0].out, null);
});

test('cancellation stops the run', async () => {
  const controller = new AbortController();
  let calls = 0;
  const trace = async (...args) => { calls++; if (calls === 2) controller.abort(); return traceOf(([x]) => x)(...args); };
  const r = await probeFunction({}, 0n, { trace, arity: 1, signal: controller.signal });
  assert.equal(calls, 2);
  assert.equal(r.rows.length, 2);
});

test('arity comes from the decompiled signature', () => {
  assert.equal(arityFromPseudocode('#include <a.h>\nint f(uint64 a1, uint64 a2)\n{\n}'), 2);
  assert.equal(arityFromPseudocode('void g(void)\n{\n}'), 0);
  assert.equal(arityFromPseudocode('no signature'), null);
  assert.equal(inputVectors(9)[0].length, 4);
});

test('renderRuntimeTab isolates ioRun task scope and guards against fileLoading', () => {
  const productBase = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(productBase, /const runScope = createChildTaskScope\(routeSignal\);\s*\n\s*const ioScope = createChildTaskScope\(routeSignal\);/);
  assert.match(productBase, /ioRun\.addEventListener\('click',\s*async\s*\(\)\s*=>\s*\{\s*\n\s*if\s*\(guardFileLoading\(app\)\)\s*return;\s*\n\s*ioRun\.disabled = true;\s*\n\s*const ioSignal = ioScope\.spawn\('io-probe-replaced'\);/);
});

test('custom runtime integers keep their requested precision and reject ambiguous input', () => {
  assert.deepEqual(parseRuntimeInputs(''), []);
  assert.deepEqual(parseRuntimeInputs('0x22, -3\n+0xFF -0x8000000000000000\n18446744073709551615'),
    [[34n, -3n], [255n, -9223372036854775808n], [18446744073709551615n]]);
  for (const value of ['1,,,2', '1,', '1+2', '1e3', 'NaN', '3.14', '0x',
    '-9223372036854775809', '18446744073709551616', '1 2 3 4 5',
    '1\n2\n3\n4\n5', '0'.repeat(385), null, {}, 1]) {
    assert.equal(parseRuntimeInputs(value), null, JSON.stringify(value));
  }
  assert.equal(formatRuntimeWord(-1n), '0xffffffffffffffff');
  assert.equal(formatRuntimeWord('not evidence'), '—');
  assert.equal(formatRuntimeWord(''), '—');
  assert.equal(formatRuntimeWord('-0x1'), '—');
  assert.equal(observedRuntimeInputs({ evidence: [{ input: { args: [0n] } }] }), null);
  assert.deepEqual(runtimeStopInfo({ stop: { kind:'exception', code:'memory-fault', message:'Not mapped' } }),
    { kind:'exception', code:'memory-fault', detail:'Not mapped' });
});

test('custom probe does not publish a bogus return value on a stopped observation', async () => {
  const inputs = parseRuntimeInputs('13');
  const { rows } = await probeFunction({}, 0n, { customInputs:inputs,
    trace: async (_app, _addr, opts) => {
      assert.deepEqual(opts.args, [13n]);
      assert.equal(opts.objectAsArg0, false);
      return { observation: { returnValue:99n, stop:{ kind:'exception', code:'cpu-fault', message:'Stopped' } } };
    },
  });
  assert.equal(rows[0].rawOut, null);
  assert.equal(rows[0].out, null);
  assert.equal(rows[0].actual, null);
  assert.equal(rows[0].code, 'cpu-fault');
  assert.equal(rows[0].detail, 'Stopped');
});

test('aborting a custom input sequence never runs the next row', async () => {
  const controller = new AbortController();
  let calls = 0;
  const { rows } = await probeFunction({}, 0n, {
    signal: controller.signal, customInputs: parseRuntimeInputs('1\n2\n3'),
    trace: async () => {
      calls++;
      controller.abort();
      throw new DOMException('cancelled', 'AbortError');
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(rows, []);
});

test('probe table uses raw x0 and canonical defaults as well as custom values', () => {
  const productBase = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(productBase, /const output = h\('td', 'mono', formatRuntimeWord\(r.rawOut\)\)/);
  assert.match(productBase, /if \(r.actual\) \{\s+const synthetic = !customInputs && r.args.length === 0 && r.actual.syntheticArg0/);
  assert.match(productBase, /!customInputs && r.out != null.*[\s\S]+?Signed view:/);
});

test('REG-RUNTIME-STOP-TEXT: a missing object is explained, other stops keep their own words', () => {
  const ja = value => value;
  assert.match(runtimeStopText({ code:'oob', detail:'unmapped read at 0xb88' }, ja), /^0xb88 を読もうと.*引数が違うか、.*かもしれません。$/);
  assert.match(runtimeStopText({ code:'oob', detail:'unmapped write at 0x10' }, (_, en) => en), /^It tried to write to 0x10.* An argument may be wrong, or /);
  assert.equal(runtimeStopText({ code:'oob', detail:'backing read failed at 0x10' }, ja), null);
  assert.equal(runtimeStopText({ code:null, detail:null }, ja), null);
});
