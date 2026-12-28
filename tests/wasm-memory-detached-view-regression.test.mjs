import test from 'node:test';
import assert from 'node:assert/strict';
import {
  wasmDecompileArm64Function,
  resetHexEngineForTest,
} from '../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

test('wasmDecompileArm64Function does not lose BL symbols when scratch alloc triggers memory.grow', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  assert.ok(ex, 'WASM exports must be available');

  const n = 2000;
  const words = new Array(n).fill(0xd503201f); // NOP
  const blCount = 199;
  for (let k = 0; k < blCount; k += 1) {
    const idx = 10 + k * 10;
    const imm26 = (0x4000 + k - idx) & 0x03ffffff;
    words[idx] = (0x94000000 | imm26) >>> 0;
  }
  words[n - 1] = 0xd65f03c0; // RET

  const expectedTargets = Array.from({ length: blCount }, (_, k) => 0x10000n + BigInt(0x4000 + k) * 4n);
  const seenTargets = [];
  const bytesBefore = ex.memory.buffer.byteLength;
  const res = wasmDecompileArm64Function({
    words,
    baseAddr: 0x10000n,
    funcName: 'detached_view_regression_test',
    symbolFor: (target) => {
      seenTargets.push(target);
      // 500-char symbol * 199 BLs > 64 KiB page, forcing memory.grow mid-loop
      return `sym_${target.toString(16)}_${'A'.repeat(480)}`;
    },
  });
  const bytesAfter = ex.memory.buffer.byteLength;

  assert.ok(bytesAfter > bytesBefore, 'test must trigger WASM memory.grow');
  assert.equal(
    seenTargets.length,
    blCount,
    `all ${blCount} BL targets must be visited even after memory.grow detaches prior TypedArray views`,
  );
  assert.deepEqual([...seenTargets].sort(), [...expectedTargets].sort());
  assert.ok(res && typeof res.pseudocode === 'string' && res.pseudocode.length > 0);
  assert.match(res.pseudocode, /\bdetached_view_regression_test\s*\(/);
  // Callees are declared before the function; count the calls in its body.
  const header = res.pseudocode.search(/\bdetached_view_regression_test\s*\(/);
  const body = res.pseudocode.slice(header).replace(/^[^\n]*\n/, '');
  const callMatches = [...body.matchAll(/\b(sym_[0-9A-Fa-f]+(?:_A*)?)\s*\(/g)].map(m => m[1]);
  assert.equal(callMatches.length, blCount, `all ${blCount} BL calls must appear in decompiled pseudocode`);
  const declared = [...res.pseudocode.slice(0, header).matchAll(/^extern \S+ (sym_[0-9A-Fa-f]+(?:_A*)?)\(\);$/gm)].map(m => m[1]);
  assert.equal(declared.length, blCount, `each of the ${blCount} callees is declared once`);
  assert.deepEqual([...declared].sort(), [...new Set(callMatches)].sort());
  const expectedNames = expectedTargets.map(addr => `sym_${addr.toString(16)}_${'A'.repeat(480)}`).sort();
  assert.deepEqual([...callMatches].sort(), expectedNames);
  assert.deepEqual([...declared].sort(), expectedNames);
});

test('BL symbol names survive forced memory growth within the resolver', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  assert.ok(ex);
  const baseAddr = 0x10000n;
  const words = new Array(100).fill(0xd503201f);
  const targets = [];
  for (let k = 0; k < 8; ++k) {
    const idx = 10 + k * 10;
    words[idx] = (0x94000000 | ((0x4000 + k - idx) & 0x03ffffff)) >>> 0;
    targets.push(baseAddr + BigInt(0x4000 + k) * 4n);
  }
  words[words.length - 1] = 0xd65f03c0;
  const seen = new Set();
  let grew = false;
  const before = ex.memory.buffer.byteLength;
  const result = wasmDecompileArm64Function({
    words, baseAddr, funcName: 'forced_growth_symbols',
    symbolFor(target) {
      if (!grew) {
        ex.memory.grow(1);
        grew = true;
      }
      seen.add(target);
      return `sym_${target.toString(16)}`;
    },
  });
  assert.ok(grew && ex.memory.buffer.byteLength > before);
  assert.ok(result?.pseudocode);
  const bodyStart = result.pseudocode.indexOf('{');
  assert.ok(bodyStart >= 0);
  const body = result.pseudocode.slice(bodyStart + 1);
  for (const target of targets) {
    assert.ok(seen.has(target), `resolver skipped ${target.toString(16)}`);
    assert.match(body, new RegExp(`\\bsym_${target.toString(16)}\\s*\\(`, 'i'));
    assert.doesNotMatch(body, new RegExp(`\\bsub_${target.toString(16)}\\s*\\(`, 'i'));
  }
});

// Registration failure must not re-run caller-inferred prototype discovery at
// a later site for the same address. The second site's weaker argument scan
// would otherwise overwrite the first one.
test('overlong repeated BL symbol is processed only once', () => {
  resetHexEngineForTest();
  const target = 0x20000n;
  const baseAddr = 0x10000n;
  const words = [0xd2800020, 0xd2800041, 0x94003ffe,
                 0xd2800060, 0x94003ffc, 0xd65f03c0];
  let attempts = 0;
  const unresolved = wasmDecompileArm64Function({ words, baseAddr, funcName: 'repeat_overlong_symbol' });
  resetHexEngineForTest();
  const rejected = wasmDecompileArm64Function({
    words, baseAddr, funcName: 'repeat_overlong_symbol',
    symbolFor(addr) {
      if (addr !== target) return null;
      ++attempts;
      return 'X'.repeat(512);
    },
  });
  assert.equal(attempts, 1, 'a failed name registration must not overwrite the first inferred prototype');
  assert.ok(unresolved?.pseudocode, 'unresolved control must produce C');
  assert.equal(rejected?.pseudocode, unresolved.pseudocode, 'rejected symbol must not change inferred call arity');
});

// #10016: the first call writes only X0. The callee also uses X1.
// Reading section metadata can reset scratch and symbolFor can detach it.
test('direct leaf evidence survives scratch reset and growth without leaking to another image', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  const args = {
    words: [0xa9bf7bfd, 0xd2800020, 0x9400003e, 0xa8c17bfd, 0xd65f03c0],
    baseAddr: 0x4000n,
    funcName: 'parent',
    fileBytes: new Uint8Array(new Uint32Array([0x8b010000, 0xd65f03c0]).buffer),
    sections: [{ address: 0x4100n, size: 256n, fileSize: 8n, fileOffset: 0n, name: '.text' }],
  };
  const result = wasmDecompileArm64Function({
    ...args,
    symbolFor(addr) {
      if (addr !== 0x4100n) return null;
      ex.memory.grow(1);
      return 'combine';
    },
  });
  assert.match(result.pseudocode, /combine\(1, a2\)/);
  assert.equal(result.lossFlags & 2, 2, 'body-based ABI is inferred');
  const anonymous = wasmDecompileArm64Function(args);
  assert.match(anonymous.pseudocode, /sub_4100\(1, a2\)/);
  const truncated = wasmDecompileArm64Function({
    ...args,
    sections: [{ ...args.sections[0], fileSize: 4n }],
    symbolFor: () => 'combine',
  });
  assert.doesNotMatch(truncated.pseudocode, /combine\(1, a2\)/, 'RET beyond file-backed extent');
});

// #10016 reviews 4927999941 / 4927999954. The caller can share WASM
// memory with the reader. A name supplied by the user is not a signature.
test('leaf lookahead preserves a WASM-backed caller and respects name-only overrides', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  const body = new Uint8Array(new Uint32Array([0x8b010000, 0xd65f03c0]).buffer);
  for (const rename of [false, true]) {
    const ptr = ex.hex_engine_scratch_alloc(20);
    assert.ok(ptr);
    const words = new Uint32Array(ex.memory.buffer, ptr, 5);
    words.set([0xa9bf7bfd, 0xd2800020, 0x9400003e, 0xa8c17bfd, 0xd65f03c0]);
    const result = wasmDecompileArm64Function({
      words, baseAddr: 0x4000n, funcName: 'parent',
      userOverlayOpts: rename ? { notes: { names: new Map([[0x4100n, 'renamed']]) } } : null,
      symbolFor: () => 'original',
      readBytes(addr) {
        if (addr !== 0x4100n) return null;
        ex.memory.grow(1);
        return body;
      },
    });
    assert.equal(words.byteLength, 0, 'reader detached the original view');
    assert.match(result.pseudocode, rename ? /renamed\(1, a2\)/ : /original\(1, a2\)/);
    assert.equal(result.lossFlags & 2, 2);
  }
});

// REG-ARM64-SPILL-ARGS. The -O0 ELF main copied bytes through X2 before
// setting W1/W0. The callee's private spill slots only consume W0 and W1.
test('a framed word leaf excludes stale X2 and keeps forwarded W1 in display', () => {
  resetHexEngineForTest();
  const body = new Uint8Array(new Uint32Array([
    0xd10043ff, 0xb9000fe0, 0xb9000be1, 0xb9400fe1,
    0xb9400be0, 0x0b000020, 0x910043ff, 0xd65f03c0,
  ]).buffer);
  const run = (second, size = body.length) => wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0x52800122, second, 0x52800060, 0x9400003c, 0xa8c17bfd, 0xd65f03c0],
    baseAddr: 0x4000n, funcName: 'entry', globalDataDisplay: true,
    symbolFor: addr => addr === 0x4100n ? 'combine' : null,
    readBytes: addr => addr === 0x4100n ? body.subarray(0, size) : null,
  });
  const known = run(0x52800081);
  assert.match(known.pseudocode, /combine\(3, 4\)/);
  assert.match(known.pseudocode, /entry\(void\)/);
  assert.equal(known.lossFlags & 2, 2, 'argument evidence is not a declaration');
  assert.match(run(0xd503201f).pseudocode, /combine\(3, a2\)/);
  assert.doesNotMatch(run(0x52800081, body.length - 4).pseudocode, /combine\(3, 4\)/);
});
