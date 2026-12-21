// PR #9993 lane J1 replay: ledger rows 188 (B5), 189 (B7), 190 (B8), 191 (B9)
// for js/analysis/wasm-abi-scanner.js.
//
// Executes the live module, the exact batch base blob and the batch source blob
// (JS engine; plus the real committed v1 WASM export for the B7 truncation
// hunk). Exits non-zero unless live passes every case and each base diverges.
//
// Usage: node docs/audit/repro-pr-9993-j1-abi-scanner.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/analysis/wasm-abi-scanner.js';
const { getHexEngineExports, initHexEngineWasmAsync } = await loadLive('js/core/hex-engine-wasm.js');
await initHexEngineWasmAsync();
const real = getHexEngineExports();
const v1Only = { memory: real.memory, hex_infer_arm64_abi: real.hex_infer_arm64_abi,
  hex_engine_scratch_alloc: real.hex_engine_scratch_alloc, hex_engine_scratch_reset: real.hex_engine_scratch_reset };

const W = (list) => new Uint8Array(new Uint32Array(list).buffer);
const NOP = 0xd503201f, RET = 0xd65f03c0;
const js = (m, list) => m.inferArm64Abi(W(list), { arch: 'arm64', engine: 'js' });
const long = new Array(5000).fill(NOP); long[4999] = RET;
const exact = new Array(4096).fill(NOP); exact[4095] = RET;

const common = {
  // movz x0,#1 followed by ten nops before ret: beyond the old 8-insn lookback.
  'ret-lookback-32': (m) => js(m, [0xd2800020, ...new Array(10).fill(NOP), RET]).retKind !== 0,
  'js-insn-cap-truncated': (m) => js(m, long).truncated === true && js(m, exact).truncated === false,
};
const groups = {
  5: {
    ...common,
    // stp fp,lr,[sp,#-16]!; ldr x9,[x29,#16]; ret -> one 8-byte stack argument.
    'stack-arg-bytes-fp': (m) => js(m, [0xa9bf7bfd, 0xf9400ba9, RET]).stackArgBytes === 8,
    // mov x0,x20 reads x20 live-in -> swiftself.
    'swift-self-live-in': (m) => js(m, [0xaa1403e0, RET]).hasSwiftSelf === true,
    // sub sp,#64; stp x0,x1,[sp]; stp x2,x3,[sp,#16]; ret -> GP register save area evidence.
    'variadic-gp-save-area': (m) => (js(m, [0xd10103ff, 0xa90007e0, 0xa9010fe2, RET]).variadicEvidence & 2) === 2,
    'ret-class-fp': (m) => js(m, [0x1e612800, RET]).retClass === 3,
    'ret-class-sret': (m) => js(m, [0xf9000100, RET]).retClass === 6,
    'no-ret-partial': (m) => js(m, [NOP, NOP]).completeness === 'partial',
  },
  7: {
    ...common,
    'v1-wasm-insn-cap-truncated': (m) => {
      const a = m.inferArm64Abi(W(long), { arch: 'arm64', wasmExports: v1Only });
      const b = m.inferArm64Abi(W(exact), { arch: 'arm64', wasmExports: v1Only });
      return a.engine === 'wasm' && a.insnScanned === 4096 && a.truncated === true && b.truncated === false;
    },
  },
  8: { ...common },
  9: {
    // stp fp,lr,[sp,#-16]!; sub sp,#32; ret -> 48-byte frame (pre-index push counted).
    'pre-index-frame-bytes': (m) => js(m, [0xa9bf7bfd, 0xd10083ff, RET]).stackFrameBytes === 48,
    // str x20,[sp,#-16]!; ret -> callee-save spill, not a swiftself live-in.
    'callee-save-str-not-swift': (m) => { const r = js(m, [0xf81f0ff4, RET]); return r.hasSwiftSelf === false && r.stackFrameBytes === 16; },
    // stp x19,x20,[sp,#-32]!; ret -> callee-save pair, 32-byte frame.
    'callee-save-stp-not-swift': (m) => { const r = js(m, [0xa9be53f3, RET]); return r.hasSwiftSelf === false && r.stackFrameBytes === 32; },
    // ldr x9,[sp],#16 (post-index) reads [sp+0], not [sp+16].
    'post-index-load-disp0': (m) => js(m, [0xf84107e9, RET]).stackArgBytes === 8,
    // Negative control: a genuine x20 live-in still sets swiftself.
    'swift-self-still-detected': (m) => js(m, [0xaa1403e0, RET]).hasSwiftSelf === true,
  },
};

const run = (m, b) => Object.entries(groups[b]).map(([n, f]) => { try { return [n, f(m) === true]; } catch (e) { return [n, false, String(e)]; } });
const live = await loadLive(PATH);
const summary = { path: PATH, liveBlob: liveBlob(PATH), batches: {} };
let failed = false;
for (const b of [5, 7, 8, 9]) {
  const base = await loadHistorical(BATCH[b].base, PATH);
  const src = await loadHistorical(BATCH[b].source, PATH);
  const [l, x, s] = [run(live, b), run(base, b), run(src, b)];
  const pass = (rs) => rs.filter(([, ok]) => ok).length;
  summary.batches[b] = {
    baseBlob: gitBlob(BATCH[b].base, PATH), originalBlob: gitBlob(BATCH[b].source, PATH), cases: l.length,
    live: pass(l), base: pass(x), original: pass(s),
    liveFailures: l.filter(([, ok]) => !ok), baseFailures: x.filter(([, ok]) => !ok).map(([n]) => n),
    originalFailures: s.filter(([, ok]) => !ok).map(([n]) => n),
  };
  if (pass(l) !== l.length || pass(x) === x.length) failed = true;
}
console.log(JSON.stringify(summary, null, 1));
assert.equal(failed, false, 'live must pass every case and every base must diverge');
