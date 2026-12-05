import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { closeFunctionOutput } from '../js/decompiler/c-output-closure.js';
import { STANDARD_POSIX_LIBRARY_HEADERS } from '../js/core/standard-c-headers.js';

function resolveCCompiler() {
  for (const bin of ['clang', 'gcc', 'cc']) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (!probe.error && probe.status === 0) return bin;
  }
  throw new Error('No host C compiler (clang, gcc, cc) found in PATH');
}

function makeResult(lines) {
  return {
    lines: lines.map((item) => ({
      kind: item.kind ?? 'stmt',
      indent: item.indent ?? 0,
      text: item.text,
      row: null,
      addr: null,
      note: null,
    })),
  };
}

test('STANDARD_POSIX_LIBRARY_HEADERS maps mmap, munmap, mprotect to <sys/mman.h>', () => {
  assert.equal(STANDARD_POSIX_LIBRARY_HEADERS.get('mmap'), '<sys/mman.h>');
  assert.equal(STANDARD_POSIX_LIBRARY_HEADERS.get('munmap'), '<sys/mman.h>');
  assert.equal(STANDARD_POSIX_LIBRARY_HEADERS.get('mprotect'), '<sys/mman.h>');
});

test('closeFunctionOutput strips local stack_chk_guard decl and backs __stack_chk_guard safely', () => {
  const res = makeResult([
    { kind: 'sig', text: 'int32 loop_break_probe(uint64 a1)' },
    { kind: 'ctrl', text: '{' },
    { kind: 'decl', indent: 1, text: 'uint64 v1, t1;' },
    { kind: 'decl', indent: 1, text: 'uint32_t stack_chk_guard, _d, res;' },
    { kind: 'decl', indent: 1, text: 'uint64_t stack_buf_u64[5] = {0};' },
    { kind: 'stmt', indent: 1, text: 'stack_buf_u64[4] = *(uint64_t *)stack_chk_guard;' },
    { kind: 'stmt', indent: 1, text: 'v1 = stack_buf_u64[4];' },
    { kind: 'stmt', indent: 1, text: 't1 = *(uint64_t *)stack_chk_guard;' },
    { kind: 'stmt', indent: 1, text: 'if (v1 != t1) return 1;' },
    { kind: 'stmt', indent: 1, text: 'res = (uint32_t)a1;' },
    { kind: 'stmt', indent: 1, text: 'return res;' },
    { kind: 'ctrl', text: '}' },
  ]);

  closeFunctionOutput(res);
  const code = res.lines.map((l) => `${'    '.repeat(l.indent || 0)}${l.text}`).join('\n');

  assert.doesNotMatch(code, /\buint32_t\s+stack_chk_guard\b/);
  assert.match(code, /uint32_t _d, res;/);
  assert.match(code, /static uint64 __hex_stack_chk_guard_backing = 0;/);
  assert.match(code, /static uint64 __stack_chk_guard = \(uintptr_t\)&__hex_stack_chk_guard_backing;/);
  assert.match(code, /#define stack_chk_guard __stack_chk_guard/);

  // Verify C11 compilation and execution without SIGSEGV
  const compiler = resolveCCompiler();
  const cacheRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.cache');
  fs.mkdirSync(cacheRoot, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(cacheRoot, 'hex-stack-guard-'));
  try {
    const cPath = path.join(tmpDir, 'probe.c');
    const binPath = path.join(tmpDir, 'probe');
    fs.writeFileSync(cPath, `${code}\nint main(void) { return loop_break_probe(7) == 7 ? 0 : 2; }\n`, 'utf8');
    execFileSync(compiler, ['-std=c11', '-O1', cPath, '-o', binPath], { stdio: 'pipe' });
    execFileSync(binPath, [], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('closeFunctionOutput strips standalone uint32_t stack_chk_guard decl and preserves extern __stack_chk_guard', () => {
  const single = makeResult([
    { kind: 'sig', text: 'uint64 read_canary(void)' },
    { kind: 'ctrl', text: '{' },
    { kind: 'decl', indent: 1, text: 'uint32_t stack_chk_guard;' },
    { kind: 'stmt', indent: 1, text: 'return *(uint64_t *)stack_chk_guard;' },
    { kind: 'ctrl', text: '}' },
  ]);
  closeFunctionOutput(single);
  const singleCode = single.lines.map((l) => l.text).join('\n');
  assert.doesNotMatch(singleCode, /\buint32_t\s+stack_chk_guard\b/);
  assert.match(singleCode, /static uint64 __stack_chk_guard\b/);

  const withExtern = makeResult([
    { kind: 'decl', indent: 0, text: 'extern uint64 __stack_chk_guard;' },
    { kind: 'sig', text: 'uint64 read_extern_canary(void)' },
    { kind: 'ctrl', text: '{' },
    { kind: 'stmt', indent: 1, text: 'return __stack_chk_guard;' },
    { kind: 'ctrl', text: '}' },
  ]);
  closeFunctionOutput(withExtern);
  const externCode = withExtern.lines.map((l) => l.text).join('\n');
  assert.doesNotMatch(externCode, /__hex_stack_chk_guard_backing/);
});

test('closeFunctionOutput emits <sys/mman.h> instead of munmap(__HEX_ANY_ARGS)', () => {
  const res = makeResult([
    { kind: 'sig', text: 'int unmap_probe(uint64 addr, uint64 len)' },
    { kind: 'ctrl', text: '{' },
    { kind: 'stmt', indent: 1, text: 'void *p = mmap((void *)0, (size_t)len, 3, 0x22, -1, 0);' },
    { kind: 'stmt', indent: 1, text: 'mprotect(p, (size_t)len, 1);' },
    { kind: 'stmt', indent: 1, text: 'return munmap((void *)addr, (size_t)len);' },
    { kind: 'ctrl', text: '}' },
  ]);

  closeFunctionOutput(res);
  const code = res.lines.map((l) => `${'    '.repeat(l.indent || 0)}${l.text}`).join('\n');

  assert.match(code, /#include <sys\/mman\.h>/);
  assert.doesNotMatch(code, /\bmunmap\s*\(\s*__HEX_ANY_ARGS\s*\)/);
  assert.doesNotMatch(code, /\bmmap\s*\(\s*__HEX_ANY_ARGS\s*\)/);
  assert.doesNotMatch(code, /\bmprotect\s*\(\s*__HEX_ANY_ARGS\s*\)/);

  const compiler = resolveCCompiler();
  execFileSync(compiler, ['-std=c11', '-D_DEFAULT_SOURCE', '-fsyntax-only', '-Werror=implicit-function-declaration', '-x', 'c', '-'], {
    input: code,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
});

test('closeFunctionOutput does not synthesize local decl for POSIX macro O_RDONLY with open()', () => {
  const res = makeResult([
    { kind: 'sig', text: 'int open_ro_probe(const char *path)' },
    { kind: 'ctrl', text: '{' },
    { kind: 'stmt', indent: 1, text: 'return open(path, O_RDONLY);' },
    { kind: 'ctrl', text: '}' },
  ]);

  closeFunctionOutput(res);
  const code = res.lines.map((l) => `${'    '.repeat(l.indent || 0)}${l.text}`).join('\n');

  assert.match(code, /#include <fcntl\.h>/);
  assert.doesNotMatch(code, /\bO_RDONLY\s*;/);

  const compiler = resolveCCompiler();
  execFileSync(compiler, ['-std=c11', '-D_DEFAULT_SOURCE', '-fsyntax-only', '-Werror=implicit-function-declaration', '-x', 'c', '-'], {
    input: code,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
});
