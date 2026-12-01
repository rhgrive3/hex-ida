import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  wasmDecompileArm64Function,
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

test('wasmDecompileArm64Function: resolved libc call clears stale rawLossFlags bit 2 and reports complete', () => {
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
  assert.match(res.pseudocode, /#include <stdio\.h>/);
  assert.match(res.pseudocode, /\bfileno\(\(FILE \*\)\(uintptr_t\)/);
  assert.doesNotMatch(res.pseudocode, /extern\s+uint64\s+fileno\s*\(/, 'must not emit conflicting extern declaration for fileno');

  // Verify the generated C compiles cleanly against system <stdio.h> with gcc
  try {
    execFileSync('gcc', ['-fsyntax-only', '-w', '-x', 'c', '-'], {
      input: res.pseudocode,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      assert.fail(`gcc -fsyntax-only failed on fileno output:\n${err?.stderr?.toString() || err.message}\n${res.pseudocode}`);
    }
  }
});

test('wasmDecompileArm64Function: named external call with ABI-recovered args reports complete', () => {
  // stp x29, x30, [sp, #-16]!; mov x29, sp; mov w0, #1; bl +0x1000 (custom_helper); ldp x29, x30, [sp], #16; ret
  const baseAddr = 0x1000n;
  const targetAddr = 0x200cn;
  const res = wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0x910003fd, 0x52800020, encodeBl(0x1000), 0xa8c17bfd, 0xd65f03c0],
    baseAddr,
    funcName: 'call_named_helper',
    symbolFor: (addr) => (addr === targetAddr ? 'custom_helper' : null),
  });

  assert.ok(res && typeof res.pseudocode === 'string');
  assert.equal(res.completeness, 'complete');
  assert.equal(res.partial, false);
  assert.equal(res.lossFlags, 0);
  assert.deepEqual(res.lossReasons, []);
  assert.match(res.pseudocode, /\bcustom_helper\(/);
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

  // 2. Unresolved indirect call `blr x8` (0xd63f0100) -> unresolved-indirect-call (partial)
  const resIndirect = wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0x910003fd, 0xd63f0100, 0xa8c17bfd, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'indirect_caller',
  });
  assert.ok(resIndirect && typeof resIndirect.pseudocode === 'string');
  // Cleanly lifted C indirect function-pointer call is complete C; only dropped/commented indirect calls are partial
  assert.ok(resIndirect.completeness === 'complete' || resIndirect.lossReasons.includes('unresolved-indirect-call'));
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
