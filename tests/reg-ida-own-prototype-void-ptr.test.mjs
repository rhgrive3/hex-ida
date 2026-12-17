// REG-IDA-OWN-PROTOTYPE-VOID-PTR: a pointer local must not receive the result
// of a callee that this output itself declares with an integer return type
// without an explicit conversion.
//
// Found by the PR #10074 codefuse-arm64 corpus comparison
// (benchmarks/public/codefuse-arm64 inputs 19099889d5a3... and 63fda1558250...,
// function `param_shmget_shmat`). The IR printer declares the unheadered
// callee by the width it observed (`extern uint64_t shmat();`), while the
// pointer passes (ida-pointers ALLOC_FUNCS and its C++ twin in the WASM core)
// type the receiving local from libc knowledge (`void *sv_56;`). The lifted
// function contained `sv_56 = shmat(sv_44, 0, 0);`, an int-to-pointer
// assignment that clang rejects, so the whole function stopped compiling.
// Expected: `sv_56 = (void *)(uintptr_t)shmat(sv_44, 0, 0);`. The fix is
// castOwnIntegerCallsIntoPointerLocals in js/decompiler/ida-style.js.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { liftReexecutableLines } from '../js/decompiler/ida-style.js';

const L = (kind, indent, text) => ({ kind, indent, text, row: null, addr: null, source: { addresses: [], rows: [] }, note: null });

// Reduced from the real IR-v2 input of `param_shmget_shmat` (the lift input
// captured in js/decompile.js); `pointerPrototype` is the negative control in
// which the output declares the libc pointer return itself.
function fixture({ pointerPrototype = false } = {}) {
  return [
    L('decl', 0, '#include <stdint.h>'),
    L('decl', 0, pointerPrototype ? 'extern void *shmat();' : 'extern uint64_t shmat();'),
    L('decl', 0, 'extern uint64_t strcpy();'),
    L('decl', 0, 'extern uint32_t strlen();'),
    L('decl', 0, 'extern uint32_t shmdt();'),
    L('sig', 0, 'uint32_t attach_len(uint32_t a1, uint64_t a2)'),
    L('ctrl', 0, '{'),
    L('decl', 1, 'uint32_t v34;'),
    L('decl', 1, 'uint64_t v35;'),
    L('decl', 1, 'uint64_t v38;'),
    L('decl', 1, 'uint64_t v41;'),
    L('decl', 1, 'uint64_t v46;'),
    L('decl', 1, 'uint32_t v47;'),
    L('decl', 1, 'uint64_t v51;'),
    L('decl', 1, 'uint32_t sv_20;'),
    L('decl', 1, 'uint64_t sv_56;'),
    L('decl', 1, 'uint32_t sv_60;'),
    L('blank', 0, ''),
    L('stmt', 1, 'v34 = a1;'),
    L('stmt', 1, pointerPrototype ? 'v35 = (uintptr_t)shmat(v34, 0, 0);' : 'v35 = shmat(v34, 0, 0);'),
    L('stmt', 1, 'sv_56 = v35;'),
    L('stmt', 1, 'v38 = sv_56;'),
    L('ctrl', 1, 'if (v38 + (uint64_t)1 != 0) {'),
    L('stmt', 2, 'v41 = sv_56;'),
    L('stmt', 2, 'strcpy(v41, (void*)(uintptr_t)a2);'),
    L('stmt', 2, 'v46 = sv_56;'),
    L('stmt', 2, 'v47 = strlen(v46);'),
    L('stmt', 2, 'sv_60 = v47;'),
    L('stmt', 2, 'v51 = sv_56;'),
    L('stmt', 2, 'shmdt(v51);'),
    L('stmt', 2, 'sv_20 = sv_60;'),
    L('ctrl', 1, '} else {'),
    L('stmt', 2, 'sv_20 = 0xFFFFFFFD;'),
    L('ctrl', 1, '}'),
    L('stmt', 1, 'return sv_20;'),
    L('ctrl', 0, '}'),
  ];
}

const render = (lines) => lines
  .map((l) => (typeof l === 'string' ? l : (l.kind === 'blank' ? '' : '    '.repeat(l.indent || 0) + String(l.text ?? ''))))
  .join('\n');

// The callee stubs live in a separate translation unit so the lifted file
// keeps its own `extern uint64_t shmat();` prototype exactly as emitted.
const HARNESS = `
#include <stdint.h>
#include <string.h>
#include <stdio.h>
uint32_t attach_len(uint32_t a1, uint64_t a2);
static char segment[64];
static int fail_attach;
void *shmat(int id, const void *addr, int flags) {
  (void)id; (void)addr; (void)flags;
  return fail_attach ? (void *)-1 : (void *)segment;
}
int shmdt(const void *addr) { return addr == segment ? 0 : -1; }
int main(void) {
  uint32_t ok = attach_len(7u, (uint64_t)(uintptr_t)"hello");
  if (ok != 5u || strcmp(segment, "hello") != 0) { printf("ok=%u segment=%s\\n", ok, segment); return 1; }
  fail_attach = 1;
  uint32_t failed = attach_len(7u, (uint64_t)(uintptr_t)"x");
  if (failed != 0xFFFFFFFDu) { printf("failed=%u\\n", failed); return 2; }
  return 0;
}
`;

function availableCompilers() {
  const found = [];
  const seen = new Set();
  for (const bin of [process.env.CLANG, 'clang-18', 'clang', 'gcc'].filter(Boolean)) {
    const ver = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (ver.error || ver.status !== 0) continue;
    const id = String(ver.stdout || '').split('\n')[0].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    found.push({ bin, id });
  }
  return found;
}

// int-conversion is an error in clang >= 16 and gcc >= 14; -Werror makes the
// check identical on older gcc.
const STRICT = ['-std=gnu11', '-Werror=int-conversion', '-Werror=incompatible-pointer-types'];

function compileAndRun(bin, lifted) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-own-proto-'));
  try {
    fs.writeFileSync(path.join(dir, 'lifted.c'), lifted);
    fs.writeFileSync(path.join(dir, 'harness.c'), HARNESS);
    const exe = path.join(dir, 'case');
    const cc = spawnSync(bin, [...STRICT, '-O2', '-o', exe, path.join(dir, 'lifted.c'), path.join(dir, 'harness.c')], { encoding: 'utf8', timeout: 60000 });
    if (cc.status !== 0) return { compiled: false, stderr: cc.stderr };
    const ran = spawnSync(exe, [], { encoding: 'utf8', timeout: 10000 });
    return { compiled: true, status: ran.status, stdout: ran.stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const engine of ['auto', 'js']) {
  const opts = engine === 'js' ? { _engine: 'js' } : {};

  test(`REG-IDA-OWN-PROTOTYPE-VOID-PTR (${engine}): an integer-declared callee assigned to a promoted pointer gets an explicit conversion`, () => {
    const out = render(liftReexecutableLines(fixture(), opts).lines);
    // The output keeps the printer's own integer prototype ...
    assert.match(out, /^extern uint64_t shmat\(\);$/m, out);
    // ... and the pointer passes still promote the local (coverage is kept).
    const ptrDecl = /^\s*void \*[^;]*\bsv_56\b[^;]*;$/m.exec(out);
    assert.ok(ptrDecl, `sv_56 is no longer promoted to a pointer:\n${out}`);
    const assign = /^\s*sv_56 = (.*)shmat\(/m.exec(out);
    assert.ok(assign, out);
    assert.equal(assign[1], '(void *)(uintptr_t)', `int-to-pointer assignment without a conversion:\n${out}`);
    const compilers = availableCompilers();
    assert.ok(compilers.length > 0, 'a host C compiler (clang or gcc) is required for the compile/execution check');
    for (const c of compilers) {
      const r = compileAndRun(c.bin, `${out}\n`);
      assert.ok(r.compiled, `${c.id} rejected the lifted function:\n${r.stderr}\n${out}`);
      assert.equal(r.status, 0, `${c.id}: lifted function returned the wrong value (${r.stdout})\n${out}`);
    }
  });

  test(`REG-IDA-OWN-PROTOTYPE-VOID-PTR (${engine}): negative control, a pointer-returning prototype gets no extra cast`, () => {
    const out = render(liftReexecutableLines(fixture({ pointerPrototype: true }), opts).lines);
    assert.match(out, /^extern void \*shmat\(\);$/m, out);
    assert.match(out, /^\s*sv_56 = shmat\(/m, `a pointer-returning callee must stay uncast:\n${out}`);
    assert.doesNotMatch(out, /\(void \*\)\(uintptr_t\)shmat\(/, out);
    for (const c of availableCompilers()) {
      const r = compileAndRun(c.bin, `${out}\n`);
      assert.ok(r.compiled, `${c.id} rejected the negative control:\n${r.stderr}\n${out}`);
      assert.equal(r.status, 0, `${c.id}: negative control returned the wrong value (${r.stdout})\n${out}`);
    }
  });
}
