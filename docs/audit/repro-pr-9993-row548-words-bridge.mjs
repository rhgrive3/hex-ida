// PR #9993 replay for ledger row 548 (js/words.js, batch 9: WASM bridge hunks).
// Run: node --experimental-vm-modules docs/audit/repro-pr-9993-row548-words-bridge.mjs [rev]
// With no rev it runs the working-tree js/words.js. With a rev it runs that revision.
//
// The batch 9 patch made four bridge changes. This replay runs each one through
// the real js/words.js, with stub bridge and engine modules injected through
// dynamic import():
//  H1 initWasmBridge(): a failed or unusable bridge import clears the cached
//     promise, so a later call retries instead of staying on null forever.
//  H2 classifyWordsBatch fast path: scratch_alloc returning 0 records
//     arm64_decode:scratch_oom; a non-zero classify status records
//     arm64_decode:wasm_status_<n>. Both fall back to the JS classifier.
//  H3 a WebAssembly.RuntimeError invalidates the engine instance and records
//     arm64_decode:wasm_exception (isWasmTrap: true). Any other error records
//     js_exception.
//  H4 scratch_reset runs in finally on every exit path.
// The batch 9 patch wrapped recordFallback/invalidate in try {} catch {}. Live
// main does not: js/core/wasm-telemetry.js recordFallback and
// js/core/hex-engine-wasm.js invalidateHexEngineInstanceOnTrap do not throw,
// and recordFallback already guards its observers. The wrapper was therefore
// dropped under the silent-catch ownership policy without a behaviour change.
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const rev = process.argv[2] || null;
const src = rev
  ? execFileSync('git', ['-C', ROOT, 'show', `${rev}:js/words.js`], { encoding: 'utf8' })
  : fs.readFileSync(path.join(ROOT, 'js/words.js'), 'utf8');

async function load(stubs) {
  const ctx = vm.createContext({ console, BigInt, Math, Number, Object, Array, Map, Set, Uint8Array, Uint32Array, Int32Array, DataView, ArrayBuffer, Error, TypeError, RangeError, JSON, String, Boolean, Symbol, Promise, WebAssembly });
  ctx.globalThis = ctx; ctx.self = ctx;
  const script = new vm.Script(src, {
    filename: 'words.js',
    importModuleDynamically: async (spec) => {
      const key = spec.includes('hex-engine-bridge') ? 'bridge' : spec.includes('hex-engine-wasm') ? 'wasm' : null;
      const exp = stubs[key]?.();
      if (!exp) throw new Error(`stub import failed: ${spec}`);
      const m = new vm.SyntheticModule(Object.keys(exp), function () { for (const k of Object.keys(exp)) this.setExport(k, exp[k]); }, { context: ctx });
      await m.link(() => {}); await m.evaluate();
      return m;
    },
  });
  script.runInContext(ctx);
  await ctx.Words.initWasmBridge();
  return ctx.Words;
}

function engine(mode, log) {
  const memory = new WebAssembly.Memory({ initial: 2 });
  return {
    getHexEngineExports: () => ({
      memory,
      hex_engine_scratch_reset: () => { log.resets += 1; },
      hex_engine_scratch_alloc: (n) => (mode === 'oom' ? 0 : (log.next = (log.next ?? 1024) + n + 16) - n - 16),
      hex_arm64_classify_batch: () => {
        if (mode === 'trap') throw new WebAssembly.RuntimeError('unreachable');
        if (mode === 'jserr') throw new TypeError('boom');
        return mode === 'status' ? 3 : 0;
      },
    }),
    invalidateHexEngineInstanceOnTrap: () => { log.invalidated += 1; },
  };
}

function bridge(log) {
  return {
    wasmDecodeArm64Word: () => null,
    recordFallback: (reason, opts) => log.fallbacks.push([reason, opts?.isWasmTrap ?? null]),
    recordWasmCall: () => {},
  };
}

const WORDS = new Uint32Array([0xd65f03c0, 0xd503201f, 0x94000001, 0xa9bf7bfd]); // ret, nop, bl, stp
const results = {};

// H1: first import attempt fails, the second succeeds.
{
  let calls = 0;
  const log = { fallbacks: [], resets: 0, invalidated: 0 };
  const W = await load({ bridge: () => (++calls === 1 ? null : bridge(log)), wasm: () => engine('ok', log) });
  const second = await W.initWasmBridge();
  results.h1_retry_after_failed_import = { importCalls: calls, bridgeLoadedOnRetry: !!second };
}

// H2-H4
for (const mode of ['oom', 'status', 'trap', 'jserr']) {
  const log = { fallbacks: [], resets: 0, invalidated: 0 };
  const W = await load({ bridge: () => bridge(log), wasm: () => engine(mode, log) });
  const jsKinds = Array.from(WORDS, (w) => W.classifyWord(w));
  const got = Array.from(W.classifyWordsBatch(WORDS));
  results[mode] = { fallbacks: log.fallbacks, invalidated: log.invalidated, resetsAtLeast2: log.resets >= 2, jsFallbackKinds: JSON.stringify(got) === JSON.stringify(jsKinds) };
}

console.log(JSON.stringify({ rev: rev ?? 'worktree', results }, null, 2));
assert.deepEqual(results.h1_retry_after_failed_import, { importCalls: 2, bridgeLoadedOnRetry: true });
assert.deepEqual(results.oom.fallbacks, [['arm64_decode:scratch_oom', null]]);
assert.deepEqual(results.status.fallbacks, [['arm64_decode:wasm_status_3', null]]);
assert.deepEqual(results.trap.fallbacks, [['arm64_decode:wasm_exception', true]]);
assert.equal(results.trap.invalidated, 1);
assert.deepEqual(results.jserr.fallbacks, [['arm64_decode:js_exception', false]]);
assert.equal(results.jserr.invalidated, 0);
for (const m of ['oom', 'status', 'trap', 'jserr']) {
  assert.equal(results[m].resetsAtLeast2, true, `${m}: scratch_reset in loop and finally`);
  assert.equal(results[m].jsFallbackKinds, true, `${m}: JS classifier result returned`);
}
console.log('row 548 replay: all hunks hold');
