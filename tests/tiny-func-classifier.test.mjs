import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  TINY_FUNC_MAX_BYTES,
  classifyTinyFunction,
  classifyTinyFunctions,
} from '../js/analysis/tiny-func-classifier.js';

/**
 * Pack an array of 32-bit little-endian ARM64 instructions into a Uint8Array.
 * @param {number[]} words
 * @returns {Uint8Array}
 */
function arm64Bytes(words) {
  const buf = new Uint8Array(words.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return buf;
}

describe('TINY_FUNC_MAX_BYTES', () => {
  it('defaults to 16 bytes', () => {
    assert.equal(TINY_FUNC_MAX_BYTES, 16);
  });
});

describe('classifyTinyFunction — ARM64', () => {
  it('detects 4B ret-only functions (ret, ret x16, retaa)', () => {
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xd65f03c0]), size: 4, arch: 'arm64' }),
      { kind: 'ret-only', label: 'ret', size: 4 },
    );
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xd65f0200]), size: 4, arch: 'aarch64' }),
      { kind: 'ret-only', label: 'ret', size: 4 },
    );
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xd65f0bff]), size: 4, arch: 'arm64e' }),
      { kind: 'ret-only', label: 'ret', size: 4 },
    );
    // bti c; ret (8B)
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xd503245f, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'ret-only', label: 'ret', size: 8 },
    );
  });

  it('detects tail-jump thunks (B, BR, multi-insn PLT/GOT stub)', () => {
    // Direct B +0x100 (4B)
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x14000040]), size: 4, arch: 'arm64' }),
      { kind: 'thunk', label: 'thunk', size: 4 },
    );
    // Backward B -0x10 (4B)
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x17fffffc]), size: 4, arch: 'arm64' }),
      { kind: 'thunk', label: 'thunk', size: 4 },
    );
    // Indirect BR x16 (4B)
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xd61f0200]), size: 4, arch: 'arm64' }),
      { kind: 'thunk', label: 'thunk', size: 4 },
    );
    // 12B PLT/GOT stub: adrp x16, #0; add x16, x16, #0x10; br x16
    assert.deepEqual(
      classifyTinyFunction({
        bytes: arm64Bytes([0x90000010, 0x91004210, 0xd61f0200]),
        size: 12,
        arch: 'arm64',
      }),
      { kind: 'thunk', label: 'thunk', size: 12 },
    );
    // 8B C++ virtual this-adjustment thunk: add x0, x0, #0x10; b target
    assert.deepEqual(
      classifyTinyFunction({
        bytes: arm64Bytes([0x91004000, 0x14000010]),
        size: 8,
        arch: 'arm64',
      }),
      { kind: 'thunk', label: 'thunk', size: 8 },
    );
  });

  it('detects simple getters (ldr/ldrb/ldur/FP ldr [x0, #imm]; ret)', () => {
    // ldr x0, [x0, #0x10]; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xf9400800, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'getter', label: 'getter', size: 8 },
    );
    // ldr w0, [x0, #0x8]; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xb9400800, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'getter', label: 'getter', size: 8 },
    );
    // ldrb w0, [x0, #0x5]; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x39401400, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'getter', label: 'getter', size: 8 },
    );
    // ldr d0, [x0, #0x18]; ret (FP getter)
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xfd400c00, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'getter', label: 'getter', size: 8 },
    );
    // ldur x0, [x0, #-8]; ret (unscaled offset getter)
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xf85f8000, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'getter', label: 'getter', size: 8 },
    );
    // 12B pointer-chase getter: ldr x8, [x0, #8]; ldr w0, [x8, #4]; ret
    assert.deepEqual(
      classifyTinyFunction({
        bytes: arm64Bytes([0xf9400408, 0xb9400500, 0xd65f03c0]),
        size: 12,
        arch: 'arm64',
      }),
      { kind: 'getter', label: 'getter', size: 12 },
    );
  });

  it('detects simple setters (str/FP str/str wzr [x0, #imm]; ret)', () => {
    // str x1, [x0, #0x10]; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xf9000801, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'setter', label: 'setter', size: 8 },
    );
    // str w1, [x0, #0x8]; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xb9000801, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'setter', label: 'setter', size: 8 },
    );
    // str wzr, [x0, #0x4]; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xb900041f, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'setter', label: 'setter', size: 8 },
    );
    // str d0, [x0, #0x18]; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xfd000c00, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'setter', label: 'setter', size: 8 },
    );
    // 12B const setter: mov w8, #1; str w8, [x0, #0x4]; ret
    assert.deepEqual(
      classifyTinyFunction({
        bytes: arm64Bytes([0x52800028, 0xb9000408, 0xd65f03c0]),
        size: 12,
        arch: 'arm64',
      }),
      { kind: 'setter', label: 'setter', size: 12 },
    );
  });

  it('detects constant-return stubs (movz, movn, movz+movk, orr imm, mov wzr)', () => {
    // movz w0, #0; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x52800000, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'const-ret', label: 'const', size: 8 },
    );
    // movz x0, #42; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0xd2800540, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'const-ret', label: 'const', size: 8 },
    );
    // movn w0, #0 (mov w0, #-1); ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x12800000, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'const-ret', label: 'const', size: 8 },
    );
    // orr w0, wzr, #1 (bitmask immediate mov); ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x320003e0, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'const-ret', label: 'const', size: 8 },
    );
    // orr w0, wzr, wzr (mov w0, wzr); ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x2a1f03e0, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'const-ret', label: 'const', size: 8 },
    );
    // 12B 32-bit constant: movz w0, #0x5678; movk w0, #0x1234, lsl #16; ret
    assert.deepEqual(
      classifyTinyFunction({
        bytes: arm64Bytes([0x528acf00, 0x72a24680, 0xd65f03c0]),
        size: 12,
        arch: 'arm64',
      }),
      { kind: 'const-ret', label: 'const', size: 12 },
    );
    // fmov s0, #1.0; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x1e2e1000, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'const-ret', label: 'const', size: 8 },
    );
    // fmov d0, #1.0; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x1e6e1000, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'const-ret', label: 'const', size: 8 },
    );
  });

  it('classifies other <=16B ARM64 functions as generic tiny and ignores >16B', () => {
    // add w0, w0, w1; ret (8B arithmetic function -> 'tiny')
    assert.deepEqual(
      classifyTinyFunction({ bytes: arm64Bytes([0x0b010000, 0xd65f03c0]), size: 8, arch: 'arm64' }),
      { kind: 'tiny', label: 'tiny', size: 8 },
    );
    // >16B ignored (returns null)
    assert.equal(
      classifyTinyFunction({
        bytes: arm64Bytes([0xd503201f, 0xd503201f, 0xd503201f, 0xd503201f, 0xd65f03c0]),
        size: 20,
        arch: 'arm64',
      }),
      null,
    );
  });

  it('supports non-zero byte offset into a larger buffer', () => {
    const buf = arm64Bytes([0xd503201f, 0xd503201f, 0xf9400800, 0xd65f03c0]);
    assert.deepEqual(
      classifyTinyFunction({ bytes: buf, offset: 8, size: 8, arch: 'arm64' }),
      { kind: 'getter', label: 'getter', size: 8 },
    );
  });
});

describe('classifyTinyFunction — x86-64 / x86', () => {
  it('detects ret-only functions (0xc3, repz ret, endbr64+ret)', () => {
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array([0xc3]), size: 1, arch: 'x86_64' }),
      { kind: 'ret-only', label: 'ret', size: 1 },
    );
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array([0xf3, 0xc3]), size: 2, arch: 'x64' }),
      { kind: 'ret-only', label: 'ret', size: 2 },
    );
    assert.deepEqual(
      classifyTinyFunction({
        bytes: new Uint8Array([0xf3, 0x0f, 0x1e, 0xfa, 0xc3]),
        size: 5,
        arch: 'x86_64',
      }),
      { kind: 'ret-only', label: 'ret', size: 5 },
    );
  });

  it('detects tail-jump thunks (0xe9, 0xeb, 0xff 0x25)', () => {
    // jmp rel32 (5B)
    assert.deepEqual(
      classifyTinyFunction({
        bytes: new Uint8Array([0xe9, 0x10, 0x00, 0x00, 0x00]),
        size: 5,
        arch: 'x86_64',
      }),
      { kind: 'thunk', label: 'thunk', size: 5 },
    );
    // jmp rel8 (2B)
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array([0xeb, 0x12]), size: 2, arch: 'x86' }),
      { kind: 'thunk', label: 'thunk', size: 2 },
    );
    // jmp qword ptr [rip + disp32] (6B PLT/IAT stub)
    assert.deepEqual(
      classifyTinyFunction({
        bytes: new Uint8Array([0xff, 0x25, 0xaa, 0xbb, 0x00, 0x00]),
        size: 6,
        arch: 'x86_64',
      }),
      { kind: 'thunk', label: 'thunk', size: 6 },
    );
    // Thunk immediates ending in 0x90 (nop) or 0xcc (int3) must not be trimmed
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array([0xeb, 0x90]), size: 2, arch: 'x86_64' }),
      { kind: 'thunk', label: 'thunk', size: 2 },
    );
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array([0xeb, 0xcc]), size: 2, arch: 'x86_64' }),
      { kind: 'thunk', label: 'thunk', size: 2 },
    );
    assert.deepEqual(
      classifyTinyFunction({
        bytes: new Uint8Array([0xe9, 0x10, 0x00, 0x00, 0xcc]),
        size: 5,
        arch: 'x86_64',
      }),
      { kind: 'thunk', label: 'thunk', size: 5 },
    );
  });

  it('detects constant-return stubs (xor eax, eax; ret and mov eax, imm; ret)', () => {
    // xor eax, eax; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array([0x31, 0xc0, 0xc3]), size: 3, arch: 'x86_64' }),
      { kind: 'const-ret', label: 'const', size: 3 },
    );
    // xor rax, rax; ret
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array([0x48, 0x31, 0xc0, 0xc3]), size: 4, arch: 'x64' }),
      { kind: 'const-ret', label: 'const', size: 4 },
    );
    // mov eax, 0x12345678; ret
    assert.deepEqual(
      classifyTinyFunction({
        bytes: new Uint8Array([0xb8, 0x78, 0x56, 0x34, 0x12, 0xc3]),
        size: 6,
        arch: 'x86_64',
      }),
      { kind: 'const-ret', label: 'const', size: 6 },
    );
    // mov eax, 0xf3000000; ret (immediate ending in 0xf3 must not be misparsed as repz ret)
    assert.deepEqual(
      classifyTinyFunction({
        bytes: new Uint8Array([0xb8, 0x00, 0x00, 0x00, 0xf3, 0xc3]),
        size: 6,
        arch: 'x86_64',
      }),
      { kind: 'const-ret', label: 'const', size: 6 },
    );
  });

  it('detects simple x86-64 getters/setters and falls back to tiny for other <=16B code', () => {
    // mov rax, [rdi + 0x10]; ret
    assert.deepEqual(
      classifyTinyFunction({
        bytes: new Uint8Array([0x48, 0x8b, 0x47, 0x10, 0xc3]),
        size: 5,
        arch: 'x86_64',
      }),
      { kind: 'getter', label: 'getter', size: 5 },
    );
    // mov [rdi + 0x10], rsi; ret
    assert.deepEqual(
      classifyTinyFunction({
        bytes: new Uint8Array([0x48, 0x89, 0x77, 0x10, 0xc3]),
        size: 5,
        arch: 'x86_64',
      }),
      { kind: 'setter', label: 'setter', size: 5 },
    );
    // add eax, edi; ret -> generic tiny
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array([0x01, 0xf8, 0xc3]), size: 3, arch: 'x86_64' }),
      { kind: 'tiny', label: 'tiny', size: 3 },
    );
  });
});

describe('classifyTinyFunction — fallback & edge cases', () => {
  it('returns generic tiny for unknown arch or missing/out-of-bounds bytes', () => {
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array([0x01, 0x02, 0x03, 0x04]), size: 4, arch: 'mips' }),
      { kind: 'tiny', label: 'tiny', size: 4 },
    );
    assert.deepEqual(
      classifyTinyFunction({ bytes: null, size: 8, arch: 'arm64' }),
      { kind: 'tiny', label: 'tiny', size: 8 },
    );
    assert.deepEqual(
      classifyTinyFunction({ bytes: new Uint8Array(4), offset: 2, size: 4, arch: 'arm64' }),
      { kind: 'tiny', label: 'tiny', size: 4 },
    );
  });

  it('returns null for invalid sizes (0, negative, NaN, > maxBytes)', () => {
    assert.equal(classifyTinyFunction({ size: 0 }), null);
    assert.equal(classifyTinyFunction({ size: -4 }), null);
    assert.equal(classifyTinyFunction({ size: Number.NaN }), null);
    assert.equal(classifyTinyFunction({ size: 17 }), null);
    assert.equal(classifyTinyFunction({ size: 12, maxBytes: 8 }), null);
    assert.equal(classifyTinyFunction(), null);
  });
});

describe('classifyTinyFunctions — batch scanner', () => {
  it('classifies a batch of ARM64 functions and aggregates counts accurately', () => {
    const textVa = 0x100004000n;
    const code = arm64Bytes([
      // +0x00 (4B): ret-only
      0xd65f03c0,
      // +0x04 (4B): thunk (B)
      0x14000040,
      // +0x08 (8B): getter (ldr x0, [x0, #0x10]; ret)
      0xf9400800, 0xd65f03c0,
      // +0x10 (8B): setter (str x1, [x0, #0x10]; ret)
      0xf9000801, 0xd65f03c0,
      // +0x18 (8B): const-ret (movz w0, #1; ret)
      0x52800020, 0xd65f03c0,
      // +0x20 (8B): otherTiny (add w0, w0, w1; ret)
      0x0b010000, 0xd65f03c0,
      // +0x28 (20B): >16B, ignored
      0xd503201f, 0xd503201f, 0xd503201f, 0xd503201f, 0xd65f03c0,
    ]);

    const functions = [
      { addr: textVa + 0x00n, size: 4 },
      { addr: textVa + 0x04n, size: 4 },
      { start: textVa + 0x08n, end: textVa + 0x10n },
      { address: textVa + 0x10n, size: 8 },
      { va: textVa + 0x18n, size: 8 },
      { addr: textVa + 0x20n, size: 8 },
      { addr: textVa + 0x28n, size: 20 },
    ];

    const res = classifyTinyFunctions({
      functions,
      codeBytes: code,
      textVa,
      arch: 'arm64',
    });

    assert.equal(res.byAddress.size, 6);
    assert.deepEqual(res.byAddress.get(textVa + 0x00n), { kind: 'ret-only', label: 'ret', size: 4 });
    assert.deepEqual(res.byAddress.get(textVa + 0x04n), { kind: 'thunk', label: 'thunk', size: 4 });
    assert.deepEqual(res.byAddress.get(textVa + 0x08n), { kind: 'getter', label: 'getter', size: 8 });
    assert.deepEqual(res.byAddress.get(textVa + 0x10n), { kind: 'setter', label: 'setter', size: 8 });
    assert.deepEqual(res.byAddress.get(textVa + 0x18n), { kind: 'const-ret', label: 'const', size: 8 });
    assert.deepEqual(res.byAddress.get(textVa + 0x20n), { kind: 'tiny', label: 'tiny', size: 8 });
    assert.equal(res.byAddress.has(textVa + 0x28n), false);

    assert.deepEqual(res.counts, {
      total: 6,
      retOnly: 1,
      thunk: 1,
      getter: 1,
      setter: 1,
      constRet: 1,
      otherTiny: 1,
    });
    assert.equal(typeof res.elapsedMs, 'number');
    assert.ok(res.elapsedMs >= 0);
  });

  it('handles empty, null, Map, and missing-codeBytes inputs gracefully', () => {
    const empty = classifyTinyFunctions({ functions: [] });
    assert.equal(empty.byAddress.size, 0);
    assert.deepEqual(empty.counts, {
      total: 0,
      retOnly: 0,
      thunk: 0,
      getter: 0,
      setter: 0,
      constRet: 0,
      otherTiny: 0,
    });

    const nullRes = classifyTinyFunctions();
    assert.equal(nullRes.byAddress.size, 0);
    assert.equal(nullRes.counts.total, 0);

    const fnMap = new Map([
      [0x1000n, { size: 4 }],
      [0x2000n, { size: 64 }],
    ]);
    const mapRes = classifyTinyFunctions({ functions: fnMap, codeBytes: null });
    assert.equal(mapRes.byAddress.size, 1);
    assert.deepEqual(mapRes.byAddress.get(0x1000n), { kind: 'tiny', label: 'tiny', size: 4 });
    assert.equal(mapRes.counts.otherTiny, 1);
  });

  it('deduplicates duplicate function addresses so counts.total matches byAddress.size', () => {
    const textVa = 0x1000n;
    const code = arm64Bytes([
      // +0x00 (4B): ret-only
      0xd65f03c0,
      // +0x04 (4B): thunk
      0x14000040,
    ]);

    const res = classifyTinyFunctions({
      functions: [
        { addr: textVa + 0x00n, size: 4 },
        { addr: textVa + 0x00n, size: 4 },
        { addr: textVa + 0x04n, size: 4 },
      ],
      codeBytes: code,
      textVa,
      arch: 'arm64',
    });

    assert.equal(res.byAddress.size, 2);
    assert.equal(res.counts.total, res.byAddress.size);
    assert.deepEqual(res.counts, {
      total: 2,
      retOnly: 1,
      thunk: 1,
      getter: 0,
      setter: 0,
      constRet: 0,
      otherTiny: 0,
    });
  });
});

describe('REG-AUTO-TINY native batches', () => {
  it('matches both manual decoders for sparse, malformed, duplicated and cross-batch entries', async () => {
    const { getWasmCallCount } = await import('../js/core/hex-engine-bridge.js');
    const textVa = 0x123456789000n;
    const arm = [
      [0xd65f03c0], [0xd503245f,0xd65f0fff], [0xd61f0200], [0xf9400800,0xd65f03c0],
      [0x52800028,0xb9000408,0xd65f03c0], [0xf9400408,0xf9400500,0xd65f03c0],
      [0x52c00000,0xd65f03c0], [0x528acf00,0x72a24680,0xd65f03c0], [0x324003e0,0xd65f03c0],
      [0x52800000,0x72c00000,0xd65f03c0], [0x1e2e1000,0xd65f03c0],
    ].map(arm64Bytes);
    const x86 = [
      [0xf3,0x0f,0x1e,0xfa,0xc3], [0xc3,0xcc,0x90], [0xc2,8,0], [0xf3,0xc3],
      [0x48,0x8b,0x47,0xf3,0xc3], [0x89,0x11,0xc3], [0x31,0xc0,0xc3], [0xeb,0xcc],
      [0xf2,0xff,0x25,1,2,3,0x90], [0x41,0xff,0xe3], [0xf3,0x90], [0x90],
    ];
    for (const [arch, bodies] of [['arm64e',arm],['X86_64',x86],['other',arm]]) {
      const codeBytes = new Uint8Array(9000*16);
      const functions = [{addr:textVa,size:17}];
      for (let i=0; i<9000; ++i) {
        const start=textVa+BigInt(i*16), body=bodies[i%bodies.length];
        codeBytes.set(body,i*16);
        functions.push({start,end:start+BigInt(body.length)});
      }
      functions.push({addr:textVa,size:2},{addr:textVa-3n,size:4n},{va:textVa+1000000n,size:9});
      const options = {functions,codeBytes,textVa,arch};
      const reference = classifyTinyFunctions(options);
      const before = getWasmCallCount('auto_tiny');
      const result = classifyTinyFunctions({...options,autoWasm:true});
      assert.equal(getWasmCallCount('auto_tiny'),before+2);
      assert.deepEqual(result.counts,reference.counts);
      assert.deepEqual([...result.byAddress],[...reference.byAddress]);
    }
  });
  it('supports map keys and custom size limits and refuses an automatic JS retry', () => {
    const bytes = arm64Bytes([0xd503245f,0x52800000,0x72a00000,0x72a00000,0xd65f03c0]);
    const options = {functions:new Map([[0n,{end:20n}]]),codeBytes:bytes,maxBytes:20};
    assert.equal(classifyTinyFunctions({...options,autoWasm:true}).byAddress.get(0n)?.kind,'const-ret');
    const old = globalThis.HEX_ENGINE;
    try {
      globalThis.HEX_ENGINE='js';
      assert.throws(()=>classifyTinyFunctions({...options,autoWasm:true}),{code:'AUTO_WASM_REQUIRED'});
      assert.equal(classifyTinyFunctions(options).counts.constRet,1);
    } finally {
      if (old===undefined) delete globalThis.HEX_ENGINE;
      else globalThis.HEX_ENGINE=old;
    }
  });
});

it('REG-TINY-FAMILY: native architecture trim, case, NUL and fractional byte limit', () => {
  const functions = [{addr:2n,size:1},{addr:3n,size:2}];
  const codeBytes = Uint8Array.of(0xc3,0xc3,0xc3);
  for (const arch of ['\ufeff   x86_64\u3000','X86\0garbage','\tIA32\n','  '.repeat(40)+'X64']) {
    const options = {functions,codeBytes,arch,textVa:2n,maxBytes:1.75};
    const reference = classifyTinyFunctions(options);
    const actual = classifyTinyFunctions({...options,autoWasm:true});
    assert.deepEqual([...actual.byAddress],[...reference.byAddress]);
    assert.deepEqual(actual.counts,reference.counts);
  }
});

it('REG-TINY-SPANS: coalesce adjacent selected bytes while preserving gaps, overlaps and original ordinals',async()=>{
  const {getHexEngineExports}=await import('../js/core/hex-engine-wasm.js');
  const ex=getHexEngineExports(), base=0x8200000000000000n;
  const offsets=[0,4,9,9,1,20,24], n=offsets.length;
  const codeBytes=new Uint8Array(24);
  for (const off of [0,4,9,20]) codeBytes.set(arm64Bytes([0xd65f03c0]),off);
  const functions=offsets.map(off=>({addr:base+BigInt(off),size:4}));
  const options={functions,codeBytes,textVa:base,arch:'arm64'};
  const reference=classifyTinyFunctions(options);
  const size=64+32*n+codeBytes.length, ptr=ex.hex_engine_scratch_alloc(size);
  try {
    const packet=new Uint32Array(ex.memory.buffer,ptr,size/4);
    packet.fill(0);
    const raw=new Uint8Array(ex.memory.buffer,ptr,size);
    raw.set(new TextEncoder().encode('arm64'),32);
    const keys=new BigUint64Array(ex.memory.buffer,ptr+64,3*n);
    for (let i=0;i<n;++i) {
      keys[i*3]=functions[i].addr;
      keys[i*3+1]=4n;
    }
    const scan=(pass,bytes=size)=>ex.hex_auto_tiny(ptr,bytes,n,16,codeBytes.length,base,pass);
    assert.equal(scan(3),0);
    assert.equal(packet[7],4);
    const spans=packet.subarray(16+6*n,16+6*n+8);
    assert.deepEqual([...spans],[0,8,9,4,1,4,20,4]);
    let dest=64+32*n;
    for (let i=0;i<spans.length;i+=2) {
      raw.set(codeBytes.subarray(spans[i],spans[i]+spans[i+1]),dest);
      dest+=spans[i+1];
    }
    assert.notEqual(scan(4,dest-4),0);
    packet.fill(0,0,7);
    assert.equal(scan(4),0);
    assert.equal(packet[7],6);
    assert.deepEqual(Array.from({length:6},(_,i)=>packet[16+3*i]),[0,1,2,4,5,6]);
    assert.equal(packet[0],reference.counts.total);
    assert.equal(packet[1],reference.counts.retOnly);
  } finally {ex.hex_engine_scratch_reset();}
  const result=classifyTinyFunctions({...options,autoWasm:true});
  assert.deepEqual([...result.byAddress],[...reference.byAddress]);
  assert.deepEqual(result.counts,reference.counts);
});

it('REG-BODY-ACTION: require same-field, same-width ARM64 argument updates in both engines', () => {
  const ret = 0xd65f03c0;
  const cases = [
    ['field-add', 0xb9400808, 0x0b010108, 0xb9000808, ret],
    ['field-add', 0xf9400408, 0x8b080029, 0xf9000409, ret], // arg + field, distinct destination
    ['field-sub', 0xf9400408, 0xcb010108, 0xf9000408, ret],
    ['tiny', 0xf9400408, 0xcb080028, 0xf9000408, ret], // arg - field
    ['tiny', 0xb9400808, 0x0b010108, 0xb9000c08, ret], // other displacement
    ['tiny', 0xb9400808, 0x0b010108, 0xb9000848, ret], // other base
    ['tiny', 0xb9400808, 0x0b010108, 0xb9000809, ret], // unrelated stored register
    ['tiny', 0xb9400808, 0x0b010128, 0xb9000808, ret], // unrelated input
    ['tiny', 0xb9400808, 0x0b010508, 0xb9000808, ret], // shifted operand
    ['tiny', 0xb9400808, 0x8b010108, 0xb9000808, ret], // mixed arithmetic width
    ['tiny', 0xb9400808, 0x0b010108, 0xf9000808, ret], // mixed store width
    ['tiny', 0xb9400008, 0x0b010108, 0xb9000008, ret], // vptr position
    ['tiny', 0xb9400808, 0x0b010108, 0xb9000808, 0xd65f0200], // ret x16
  ];
  const codeBytes = arm64Bytes(cases.flatMap(row => row.slice(1)));
  const functions = cases.map((_, i) => ({ addr: BigInt(i * 16), size: 16 }));
  for (const autoWasm of [false, true]) {
    const { byAddress, counts } = classifyTinyFunctions({ functions, codeBytes, textVa: 0n, arch: 'arm64', autoWasm });
    assert.deepEqual([...byAddress.values()].map(row => row.kind), cases.map(row => row[0]));
    assert.equal(counts.total, cases.length);
    assert.equal(counts.otherTiny, cases.length);
  }
});

it('REG-CONDITION-FLOW: reject truncated code, invalid extents and unsorted predicate tables', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(32);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, 8);
    const scan = (bytes, keys = 0) => ex.hex_auto_tiny(ptr, bytes, 1, keys, 32, 0n, keys ? 6 : 5);
    words.set([0, 8, 0, 0x1a9f07e0, 0xd65f03c0]);
    assert.equal(scan(20), 0);
    assert.equal(words[2], 1);
    assert.notEqual(scan(16), 0);
    words[0] = 28;
    assert.notEqual(scan(20), 0);
    words.set([12, 4, 0, 8, 0, 0x1a9f07e0, 0xd65f03c0]);
    assert.notEqual(scan(28, 2), 0);
    words[0] = 0;
    assert.equal(scan(28, 2), 0);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

it('REG-DEEP-CONDITION: fail closed on truncated deep summaries, excessive RTTI rows and wrapped text addresses', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(64);
  try {
    const words = new Uint32Array(ex.memory.buffer, ptr, 16);
    const scan = (bytes, keys, base = 0n) => ex.hex_auto_tiny(ptr, bytes, 1, keys, 64, base, keys ? 8 : 7);
    words.set([0, 0, 12, 0, 0, 0x7100001f, 0x1a9f17e0, 0xd65f03c0]);
    assert.equal(scan(32, 0), 0);
    assert.equal(words[3], 9); // predicate, equality
    assert.notEqual(scan(28, 0), 0);
    assert.notEqual(scan(32, 0, 0xfffffffffffffff0n), 0);
    words.set([0, 0, 9, 0, 16, 4, 0, 0, 0xd65f03c0]);
    assert.equal(scan(36, 1), 0);
    assert.notEqual(scan(36, 262145), 0);
    words[0] = 1; // no space for slots and hash buckets
    assert.notEqual(scan(36, 1), 0);
    words[0] = 0xffffffff;
    assert.notEqual(scan(36, 1), 0);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

it('REG-PAC-SCAN: classify authenticated returns and distinguish PAC hints from NOP', async () => {
  const { isRet } = await import('../js/analysis/arm64-insn-bits.js');
  await import('../js/words.js');
  const W = globalThis.Words;
  for (const w of [0x5500201f, 0x553fffff, 0xd65f0bf0, 0xd65f0ff0]) {
    assert.equal(isRet(w), true);
    assert.equal(classifyTinyFunction({ bytes: arm64Bytes([w]), size: 4, arch: 'arm64e' }).kind, 'ret-only');
  }
  assert.equal(isRet(0x5500201e), false);
  for (const w of [0xd503233f, 0xd50323bf, 0xd50320ff, 0xd503211f]) {
    assert.equal(W.isNop(w), false);
    assert.equal(W.classifyWord(w), W.KIND.SYS);
  }
  assert.equal(W.isNop(0xd503201f), true);
});

it('REG-PAC-REGS: authenticated pointers replace the original value and read the modifier', async () => {
  const { decodeRegUsage, classifyInsn, INSN_CLASS } = await import('../js/analysis/arm64-insn-bits.js');
  for (const [word, read, write] of [
    [0xdac10020, 3, 1], [0xdac11020, 3, 1], [0xdac123e0, 1, 1], [0xdac143e0, 1, 1],
    [0xd503211f, 3 << 16, 1 << 17], [0xd50320ff, 1 << 30, 1 << 30], [0x9ac23020, 6, 1],
  ]) {
    const usage = decodeRegUsage(word);
    assert.equal(usage.gpRead, read, word.toString(16));
    assert.equal(usage.gpWrite, write, word.toString(16));
    assert.equal(classifyInsn(word), INSN_CLASS.CRYPTO_SYS);
  }
  assert.equal(decodeRegUsage(0xd503201f).gpWrite, 0);
});

it('REG-PAC-LINK: authenticated calls write LR and returns consume LR and the explicit register', async () => {
  const { decodeRegUsage } = await import('../js/analysis/arm64-insn-bits.js');
  for (const [word, read, write] of [
    [0xd65f0bf0, 0x40010000, 0], [0xd65f0ff0, 0x40010000, 0],
    [0xd65f0bff, 0x40000000, 0], [0x5500201f, 0x40000000, 0],
    [0xd73f092a, 0x600, 0x40000000], [0xd63f093f, 0x200, 0x40000000],
  ]) {
    const usage = decodeRegUsage(word);
    assert.deepEqual([usage.gpRead, usage.gpWrite], [read, write], word.toString(16));
  }
});
