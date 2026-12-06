import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  getHexEngineExports,
  initHexEngineWasmAsync,
  getHexEngineWasmModule,
  getHexEngineLastError,
  getHexEngineStatus,
  resetHexEngineForTest,
} from '../js/core/hex-engine-wasm.js';
import {
  INSN_CLASS,
  decodeRegOffsetLoad,
  classifyInsn,
  decodeRegUsage,
} from '../js/analysis/arm64-insn-bits.js';
import { fingerprintArm64Func } from '../js/analysis/wasm-func-fingerprint.js';

function encodeWords(words) {
  const buf = new Uint8Array(words.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return buf;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  resetHexEngineForTest();
});

describe('R8-T03-1: hex-engine-wasm async/sync race and reset generation guard', () => {
  it('preserves synchronous cachedExports and WebAssembly.Memory when async compile completes later', async () => {
    resetHexEngineForTest();
    const origCompile = WebAssembly.compile;
    const gate = createDeferred();
    let compileCalled = false;

    WebAssembly.compile = async (bytes) => {
      compileCalled = true;
      await gate.promise;
      return origCompile.call(WebAssembly, bytes);
    };

    try {
      const asyncPromise = initHexEngineWasmAsync();
      assert.equal(compileCalled, true, 'WebAssembly.compile should have started');

      const syncExports = getHexEngineExports();
      assert.ok(syncExports, 'synchronous init must succeed while async compile is in flight');
      const syncMemory = syncExports.memory;
      assert.ok(syncMemory instanceof WebAssembly.Memory);

      gate.resolve();
      const asyncExports = await asyncPromise;

      assert.strictEqual(asyncExports, syncExports, 'async init must return existing sync exports');
      assert.strictEqual(getHexEngineExports(), syncExports, 'cachedExports must not be overwritten');
      assert.strictEqual(getHexEngineExports().memory, syncMemory, 'WebAssembly.Memory must remain identical');
    } finally {
      WebAssembly.compile = origCompile;
    }
  });

  it('preserves synchronous cachedExports and WebAssembly.Memory when async instantiate completes later', async () => {
    resetHexEngineForTest();
    const origInstantiate = WebAssembly.instantiate;
    const gate = createDeferred();
    const entered = createDeferred();

    WebAssembly.instantiate = async (mod, imports) => {
      entered.resolve();
      await gate.promise;
      return origInstantiate.call(WebAssembly, mod, imports);
    };

    try {
      const asyncPromise = initHexEngineWasmAsync();
      await entered.promise;

      const syncExports = getHexEngineExports();
      assert.ok(syncExports, 'synchronous init must succeed while async instantiate is in flight');
      const syncMemory = syncExports.memory;

      gate.resolve();
      const asyncExports = await asyncPromise;

      assert.strictEqual(asyncExports, syncExports, 'async init must return existing sync exports');
      assert.strictEqual(getHexEngineExports(), syncExports, 'cachedExports must not be overwritten');
      assert.strictEqual(getHexEngineExports().memory, syncMemory, 'WebAssembly.Memory must remain identical');
    } finally {
      WebAssembly.instantiate = origInstantiate;
    }
  });

  it('prevents stale in-flight async completion from repopulating cache after resetHexEngineForTest()', async () => {
    resetHexEngineForTest();
    const origCompile = WebAssembly.compile;
    const gate = createDeferred();

    WebAssembly.compile = async (bytes) => {
      await gate.promise;
      return origCompile.call(WebAssembly, bytes);
    };

    try {
      const stalePromise = initHexEngineWasmAsync();
      resetHexEngineForTest();

      gate.resolve();
      const staleResult = await stalePromise;

      assert.strictEqual(staleResult, null, 'stale async init must resolve to null after reset');
      assert.equal(getHexEngineStatus().ready, false, 'stale completion must not mark engine ready');
      assert.strictEqual(getHexEngineWasmModule(), null, 'stale completion must not repopulate cachedModule');
    } finally {
      WebAssembly.compile = origCompile;
    }
  });

  it('prevents stale in-flight async rejection from poisoning error state after resetHexEngineForTest()', async () => {
    resetHexEngineForTest();
    const origCompile = WebAssembly.compile;
    const gate = createDeferred();

    WebAssembly.compile = async () => {
      await gate.promise;
      throw new RangeError('stale async compile failure');
    };

    try {
      const stalePromise = initHexEngineWasmAsync();
      resetHexEngineForTest();

      gate.resolve();
      const staleResult = await stalePromise;

      assert.strictEqual(staleResult, null);
      assert.equal(getHexEngineStatus().failed, false, 'stale error must not set cachedInitFailed');
      assert.strictEqual(getHexEngineLastError(), null, 'stale error must not set lastInitError');
    } finally {
      WebAssembly.compile = origCompile;
    }
  });
});

describe('R8-T05-1: ARM64 register-offset option<1> and PRFM/unallocated validation (JS + WASM)', () => {
  const UNALLOC_REG_OFFSET = 0xF8610802; // option=000 (option<1>=0, unallocated)
  const PRFM_REG_OFFSET = 0xF8A16800; // PRFM (register), size=3, v=0, opc=2, option=011
  const UNALLOC_SIMD_REG_OFFSET = 0xFC817802; // size=3, v=1, opc=2 => scale=7 (>4, unallocated)
  const VALID_LDR_X2 = 0xF8617802; // LDR X2, [X0, X1, LSL #3]
  const NOP = 0xD503201F;
  const RET = 0xD65F03C0;

  it('rejects unallocated option<1>==0 and PRFM in JS helpers while keeping valid LDR X2', () => {
    assert.strictEqual(decodeRegOffsetLoad(UNALLOC_REG_OFFSET), null);
    assert.strictEqual(classifyInsn(UNALLOC_REG_OFFSET), INSN_CLASS.OTHER);
    assert.strictEqual(decodeRegUsage(UNALLOC_REG_OFFSET).gpWrite, 0);

    assert.strictEqual(decodeRegOffsetLoad(PRFM_REG_OFFSET), null);
    assert.strictEqual(classifyInsn(PRFM_REG_OFFSET), INSN_CLASS.OTHER);

    assert.strictEqual(classifyInsn(UNALLOC_SIMD_REG_OFFSET), INSN_CLASS.OTHER);

    assert.deepStrictEqual(decodeRegOffsetLoad(VALID_LDR_X2), {
      rt: 2,
      rn: 0,
      rm: 1,
      width: 8,
    });
    assert.strictEqual(classifyInsn(VALID_LDR_X2), INSN_CLASS.LOAD);
    assert.strictEqual(decodeRegUsage(VALID_LDR_X2).gpWrite, 1 << 2);
  });

  it('matches 1:1 between WASM and JS fingerprintArm64Func for unallocated, PRFM, and valid LDR', () => {
    const nopBuf = encodeWords([NOP, NOP, NOP, RET]);
    const unallocBuf = encodeWords([UNALLOC_REG_OFFSET, NOP, NOP, RET]);
    const prfmBuf = encodeWords([PRFM_REG_OFFSET, NOP, NOP, RET]);
    const validLdrBuf = encodeWords([VALID_LDR_X2, NOP, NOP, RET]);

    const nopWasm = fingerprintArm64Func(nopBuf, { engine: 'wasm' });
    const nopJs = fingerprintArm64Func(nopBuf, { engine: 'js', simhashVersion: nopWasm.simhashVersion });
    const unallocWasm = fingerprintArm64Func(unallocBuf, { engine: 'wasm' });
    const unallocJs = fingerprintArm64Func(unallocBuf, { engine: 'js', simhashVersion: unallocWasm.simhashVersion });
    const prfmWasm = fingerprintArm64Func(prfmBuf, { engine: 'wasm' });
    const prfmJs = fingerprintArm64Func(prfmBuf, { engine: 'js', simhashVersion: prfmWasm.simhashVersion });
    const validWasm = fingerprintArm64Func(validLdrBuf, { engine: 'wasm' });
    const validJs = fingerprintArm64Func(validLdrBuf, { engine: 'js', simhashVersion: validWasm.simhashVersion });

    assert.strictEqual(nopWasm.engine, 'wasm');
    assert.strictEqual(unallocWasm.engine, 'wasm');
    assert.strictEqual(prfmWasm.engine, 'wasm');
    assert.strictEqual(validWasm.engine, 'wasm');

    assert.strictEqual(unallocWasm.simhash, unallocJs.simhash, 'WASM/JS parity for unallocated word');
    assert.strictEqual(prfmWasm.simhash, prfmJs.simhash, 'WASM/JS parity for PRFM word');
    assert.strictEqual(validWasm.simhash, validJs.simhash, 'WASM/JS parity for valid LDR word');

    assert.strictEqual(unallocWasm.simhash, nopWasm.simhash, 'unallocated word must classify as OTHER in WASM');
    assert.strictEqual(prfmWasm.simhash, nopWasm.simhash, 'PRFM word must classify as OTHER in WASM');
    assert.notStrictEqual(validWasm.simhash, nopWasm.simhash, 'valid LDR must classify as LOAD (distinct from OTHER)');
  });
});
