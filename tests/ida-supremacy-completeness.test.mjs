import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  wasmDecompileArm64Function,
  postprocessWasmGeneralC,
  WASM_GENERAL_LIBC_SPECS,
  STANDARD_C_POSIX_DECLARED,
} from '../js/core/hex-engine-bridge.js';
import {
  knownCallPrototype,
  knownCallSignature,
} from '../js/decompiler/call-prototypes.js';

// Helper to encode ARM64 `bl #offset` (offset in bytes, 4-byte aligned)
function encodeBl(byteOffset) {
  const imm26 = (byteOffset >> 2) & 0x03ffffff;
  return (0x94000000 | imm26) >>> 0;
}

test('wasmDecompileArm64Function: resolved libc call is complete and legacy FILE conversion compiles', () => {
  // stp x29, x30, [sp, #-16]!; mov x29, sp; bl +0x1000 (fileno); ldp x29, x30, [sp], #16; ret
  const baseAddr = 0x1000n;
  const targetAddr = 0x2008n;
  const res = wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0x910003fd, encodeBl(0x1000), 0xa8c17bfd, 0xd65f03c0],
    baseAddr,
    funcName: 'call_fileno_wrapper',
    symbolFor: (addr) => (addr === targetAddr ? 'fileno' : null),
  });

  assert.ok(res && typeof res.pseudocode === 'string');
  assert.equal(res.completeness, 'complete', 'resolved libc call must not downgrade completeness to partial');
  assert.equal(res.partial, false);
  assert.equal(res.lossFlags, 0);
  assert.deepEqual(res.lossReasons, []);
  // #9903: IR v2 emits the signed libc result directly. Only the
  // compatibility postprocessor injects stdio and casts through FILE *.
  assert.equal(res.emitterId, 1);
  assert.match(res.pseudocode, /^extern int32_t fileno\(\);$/m);
  assert.match(res.pseudocode, /call_fileno_wrapper\(uint64_t a1\)\n\{\n    return fileno\(a1\);/);
  assert.doesNotMatch(res.pseudocode, /extern\s+uint64(?:_t)?\s+fileno\s*\(/);
  const legacy = postprocessWasmGeneralC([
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_2008 (__HEX_ANY_ARGS);',
    'uint64 call_fileno_wrapper(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    x0 = sub_2008(/* arguments unknown */);',
    '    return x0;',
    '}',
  ].join('\n'), { baseAddr, symbolFor: addr => addr === targetAddr ? 'fileno' : null });
  assert.equal(legacy.hasUnprovenCallArgs, false);
  assert.match(legacy.text, /#include <stdio\.h>/);
  assert.match(legacy.text, /\bfileno\(\(FILE \*\)\(uintptr_t\)x0\)/);
  assert.doesNotMatch(legacy.text, /extern.*\bfileno\s*\(|sub_2008/);

  for (const input of [res.pseudocode, legacy.text]) {
    execFileSync('gcc', ['-std=gnu11', '-fsyntax-only', '-Werror', '-x', 'c', '-'], { input });
  }
});

test('wasmDecompileArm64Function: a named call retains its argument but needs evidence of arity', () => {
  // stp x29, x30, [sp, #-16]!; mov x29, sp; mov w0, #1; bl +0x1000 (custom_helper); ldp x29, x30, [sp], #16; ret
  const baseAddr = 0x1000n;
  const targetAddr = 0x200cn;
  const caller = {
    words: [0xa9bf7bfd, 0x910003fd, 0x52800020, encodeBl(0x1000), 0xa8c17bfd, 0xd65f03c0],
    baseAddr,
    funcName: 'call_named_helper',
  };
  const res = wasmDecompileArm64Function({
    ...caller,
    symbolFor: addr => addr === targetAddr ? 'custom_helper' : null,
  });

  assert.ok(res && typeof res.pseudocode === 'string');
  // REG-CALLEE-READS: mov w0, #1 proves x0, not that an unmapped
  // custom_helper never reads x1. Preserve the argument and the loss.
  assert.equal(res.emitterId, 1);
  assert.equal(res.completeness, 'partial');
  assert.equal(res.partial, true);
  assert.equal(res.lossFlags, 2);
  assert.deepEqual(res.lossReasons, ['unknown-call-arguments']);
  assert.equal(res.uncertainCallPc, 0x100cn);
  assert.match(res.pseudocode, /return custom_helper\(1\);/);

  // Preserve the old register-based argument recovery check on its
  // actual compatibility entry point, separate from IR v2 loss reporting.
  const legacy = postprocessWasmGeneralC([
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_200c (__HEX_ANY_ARGS);',
    'uint64 call_named_helper(void)',
    '{',
    '    uint64 x0 = 0;',
    '    x0 = 1;',
    '    x0 = sub_200c(/* arguments unknown */);',
    '    return x0;',
    '}',
  ].join('\n'), { baseAddr, symbolFor: addr => addr === targetAddr ? 'custom_helper' : null });
  assert.equal(legacy.hasUnprovenCallArgs, false);
  assert.match(legacy.text, /extern uint64 custom_helper\(uint64\);/);
  assert.match(legacy.text, /x0 = 1;\n    x0 = custom_helper\(x0\);/);
  assert.doesNotMatch(legacy.text, /sub_200c|arguments unknown/);

  const known = wasmDecompileArm64Function({
    ...caller,
    symbolFor: addr => addr === targetAddr ? 'close' : null,
  });
  assert.equal(known.completeness, 'complete');
  assert.equal(known.partial, false);
  assert.equal(known.lossFlags, 0);
  assert.deepEqual(known.lossReasons, []);
  assert.match(known.pseudocode, /return close\(1\);/);
});

test('wasmDecompileArm64Function: preserves genuine partial status for unnamed unmapped calls and unresolved indirect calls', () => {
  // 1. Unnamed external BL with no symbol and no callee bytes -> unknown-call-arguments (partial)
  const resUnnamed = wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0x910003fd, encodeBl(0x1000), 0xa8c17bfd, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'unnamed_external_caller',
  });
  assert.ok(resUnnamed && typeof resUnnamed.pseudocode === 'string');
  assert.equal((resUnnamed.lossFlags & 2) !== 0, true);
  assert.ok(resUnnamed.lossReasons.includes('unknown-call-arguments'));
  assert.equal(resUnnamed.completeness, 'partial');
  assert.equal(resUnnamed.partial, true);

  // BLR x8 retains the call. Its argument list is unproven.
  const resIndirect = wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0x910003fd, 0xd63f0100, 0xa8c17bfd, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'indirect_caller',
  });
  assert.ok(resIndirect && typeof resIndirect.pseudocode === 'string');
  assert.match(resIndirect.pseudocode, /return \(\(uint64_t \(\*\)\(uint64_t, uint64_t\)\)in_x8\)\(a1, a2\);/);
  assert.equal(resIndirect.completeness, 'partial');
  assert.equal(resIndirect.partial, true);
  assert.equal(resIndirect.lossFlags, 2);
  assert.deepEqual(resIndirect.lossReasons, ['unknown-call-arguments']);
  assert.equal(resIndirect.uncertainCallPc, 0x1008n);
});

test('POSIX stdio/unistd/mman/wait/shm/pthread prototypes are registered in call-prototypes and bridge tables', () => {
  const expected = [
    ['fileno', 1, 'int', '<stdio.h>'],
    ['fdopen', 2, 'ptr', '<stdio.h>'],
    ['popen', 2, 'ptr', '<stdio.h>'],
    ['pclose', 1, 'int', '<stdio.h>'],
    ['freopen', 3, 'ptr', '<stdio.h>'],
    ['fseeko', 3, 'int', '<stdio.h>'],
    ['ftello', 1, 'long', '<stdio.h>'],
    ['close', 1, 'int', '<unistd.h>'],
    ['read', 3, 'long', '<unistd.h>'],
    ['write', 3, 'long', '<unistd.h>'],
    ['alarm', 1, 'int', '<unistd.h>'],
    ['sysconf', 1, 'long', '<unistd.h>'],
    ['wait', 1, 'int', '<sys/wait.h>'],
    ['waitpid', 3, 'int', '<sys/wait.h>'],
    ['mmap', 6, 'ptr', '<sys/mman.h>'],
    ['munmap', 2, 'int', '<sys/mman.h>'],
    ['mprotect', 3, 'int', '<sys/mman.h>'],
    ['pthread_cancel', 1, 'int', '<pthread.h>'],
    ['pthread_cond_wait', 2, 'int', '<pthread.h>'],
    ['pthread_cond_signal', 1, 'int', '<pthread.h>'],
    ['ftok', 2, 'int', '<sys/ipc.h>'],
    ['shmget', 3, 'int', '<sys/shm.h>'],
    ['shmat', 3, 'ptr', '<sys/shm.h>'],
    ['shmdt', 1, 'int', '<sys/shm.h>'],
    ['shmctl', 3, 'int', '<sys/shm.h>'],
  ];

  for (const [name, arity, retType, hdr] of expected) {
    const proto = knownCallPrototype(name);
    assert.ok(proto, `knownCallPrototype missing ${name}`);
    assert.equal(proto.arity, arity, `arity mismatch for ${name}`);

    const sig = knownCallSignature(name);
    assert.ok(sig, `knownCallSignature missing ${name}`);
    assert.equal(sig.retType, retType, `retType mismatch for ${name}`);
    assert.equal(sig.paramTypes?.length, arity, `paramTypes length mismatch for ${name}`);

    const spec = WASM_GENERAL_LIBC_SPECS[name];
    assert.ok(spec, `WASM_GENERAL_LIBC_SPECS missing ${name}`);
    assert.equal(spec.hdr, hdr, `header mismatch for ${name}`);
    assert.equal(STANDARD_C_POSIX_DECLARED.has(name), true, `STANDARD_C_POSIX_DECLARED missing ${name}`);
  }
});
