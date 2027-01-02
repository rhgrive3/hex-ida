import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { closeFunctionOutput, fixedWidthPreludeLines } from '../../js/decompiler/c-output-closure.js';
import { buildCTranslationUnit } from '../../js/analysis/query/translation-unit.js';
import {
  STANDARD_C_POSIX_DECLARED,
  WASM_GENERAL_LIBC_SPECS,
  initHexEngineWasmAsync,
  postprocessWasmGeneralC,
} from '../../js/core/hex-engine-bridge.js';
import { knownCallPrototype, knownCallSignature } from '../../js/decompiler/call-prototypes.js';

function linesOf(text, declared = []) {
  return String(text).split('\n').map((textLine, index) => {
    const trimmed = textLine.trim();
    const kind = index === 0 ? 'sig'
      : (trimmed === '{' || trimmed === '}' ? 'ctrl' : (declared.includes(trimmed) ? 'decl' : 'stmt'));
    return { kind, indent: index === 0 ? 0 : 1, text: trimmed };
  });
}

function resultOf(pseudocode, declared = []) {
  return { lines: linesOf(pseudocode, declared), pseudocode };
}

let cachedCompiler = undefined;

function resolveCCompiler() {
  if (cachedCompiler !== undefined) return cachedCompiler;
  const candidates = [process.env.CLANG, '/usr/bin/clang', 'clang', 'gcc', '/usr/bin/gcc'].filter(Boolean);
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (!probe.error && probe.status === 0) {
      const versionText = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
      cachedCompiler = { bin, isClang: /clang/i.test(versionText) };
      return cachedCompiler;
    }
  }
  cachedCompiler = null;
  return null;
}

function adaptCompilerArgs(extraArgs, isClang) {
  if (isClang) return [...extraArgs, '-fsyntax-only', '-Wno-everything'];
  const adapted = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (arg === '-target') {
      i += 1;
      continue;
    }
    if (arg === '-Wno-everything') continue;
    adapted.push(arg);
  }
  return [...adapted, '-fsyntax-only', '-w'];
}

const syntaxCache = new Map();

function clangSyntax(source, extraArgs = []) {
  const compiler = resolveCCompiler();
  if (!compiler) {
    return { ok: false, stderr: 'No C compiler (clang or gcc) found in environment' };
  }
  const args = [...adaptCompilerArgs(extraArgs, compiler.isClang), '-x', 'c', '-'];
  const cacheKey = `${compiler.bin}\0${args.join('\0')}\0${source}`;
  if (syntaxCache.has(cacheKey)) return syntaxCache.get(cacheKey);
  const out = spawnSync(compiler.bin, args, { input: `${source}\n`, encoding: 'utf8', timeout: 30000 });
  const result = { ok: out.status === 0, stderr: String(out.stderr ?? '') };
  syntaxCache.set(cacheKey, result);
  return result;
}

/* Single-function text is checked with the campaign's target flags. */
function clangSyntaxOk(source) {
  return clangSyntax(source, ['-target', 'aarch64-linux-gnu']);
}

/* Packaged units include <stdint.h>, so they are checked with the same host
 * flags the measurement harness (recompile-replay/tu-replay) uses. */
function clangSyntaxOkHost(source) {
  return clangSyntax(source, []);
}

function errorTail(stderr) {
  return String(stderr).split('\n').filter((line) => line.includes('error')).slice(0, 5).join('\n');
}


test('closure declares emitted locals and defines the fixed-width spelling it uses', () => {
  const result = resultOf('uint64 sample(void)\n{\nlocal_pFFFFFFFFFFFFFFF0 = local_x29;\nreturn local_pFFFFFFFFFFFFFFF0;\n}');
  closeFunctionOutput(result);
  assert.match(result.pseudocode, /typedef __UINT64_TYPE__ uint64;/);
  assert.match(result.pseudocode, /uint64 local_pFFFFFFFFFFFFFFF0;/);
  assert.match(result.pseudocode, /uint64 local_x29;/);
  assert.ok(result.lines.some((line) => line.kind === 'decl' && line.text === 'uint64 local_x29;'));
});

test('closure keeps unknown helpers visible instead of dropping them', () => {
  const result = resultOf('uint64 sample(void)\n{\nreturn unknown_call(phi(1));\n}');
  closeFunctionOutput(result);
  assert.match(result.pseudocode, /unknown_call\(phi\(1\)\)/);
});

test('closure is idempotent over already-closed output', () => {
  const result = resultOf('uint64 sample(void)\n{\nlocal_x = 1;\nreturn local_x;\n}');
  closeFunctionOutput(result);
  const once = result.pseudocode;
  closeFunctionOutput(result);
  assert.equal(result.pseudocode, once);
  assert.equal(result.pseudocode.split('typedef __UINT64_TYPE__ uint64;').length - 1, 1);
});

test('fixed-width prelude covers exactly the spellings the text uses', () => {
  assert.deepEqual(fixedWidthPreludeLines('uint64 f(void) { return 1; }').map((line) => line.text), [
    '/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */',
    'typedef __UINT64_TYPE__ uint64;',
  ]);
  assert.deepEqual(fixedWidthPreludeLines('int f(void) { return 1; }'), []);
});

test('closed function text parses with clang syntax-only', () => {
  const result = resultOf('uint64 sample(void)\n{\nlocal_pFFFFFFFFFFFFFFF0 = local_x29;\nreturn local_pFFFFFFFFFFFFFFF0;\n}');
  closeFunctionOutput(result);
  const checked = clangSyntaxOk(result.pseudocode);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('closure declares a local whose only colon is a ternary colon, not a label', () => {
  const result = resultOf(
    'uint32 loop_while(int64 a1)\n{\n  uint64 x3;\n  x2 = 0;\n  x3 = 0x66666667;\n  x2 = (uint32)((uint32)x2 + 1);\n  return (uint32)((uint32)x2 > 0 ? (uint32)x2 : 1);\n}',
    ['uint64 x3;'],
  );
  closeFunctionOutput(result);
  assert.match(result.pseudocode, /uint64 x2;/);
  assert.equal(result.pseudocode.match(/\bx3;/g).length, 1);
  const checked = clangSyntaxOk(result.pseudocode);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('closure still leaves statement labels out of the declaration block', () => {
  const result = resultOf('void sample(void)\n{\n  goto loc_EA4;\n  loc_EA4:\n  return;\n}');
  closeFunctionOutput(result);
  assert.ok(!result.lines.some((line) => line.kind === 'decl' && line.text.includes('loc_EA4')));
  assert.match(result.pseudocode, /\n\s*loc_EA4:/);
});

test('translation unit declares alias spellings used by evidence prototypes before the prototypes', () => {
  const caller = resultOf('uint64 caller(void)\n{\n  return callee();\n}');
  const callee = resultOf('uint64 callee(void)\n{\n  return 1;\n}');
  closeFunctionOutput(caller);
  closeFunctionOutput(callee);
  const unit = buildCTranslationUnit([
    { address: 0x100n, name: 'caller', signature: 'uint64 caller(void)', pseudocode: caller.pseudocode, ir: { instructions: [{ op: 'call', target: 0x200n, name: 'callee' }] } },
    { address: 0x200n, name: 'callee', signature: 'uint64 callee(void)', pseudocode: callee.pseudocode },
  ]);
  assert.ok(unit.prototypes.some((row) => row.declaration === 'uint64 callee(void);'));
  assert.match(unit.source, /typedef [^;]*\buint64;/);
  assert.ok(unit.source.indexOf('typedef uint64_t uint64;') < unit.source.indexOf('uint64 callee(void);'));
  const checked = clangSyntaxOkHost(unit.source);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('translation unit never fabricates a prototype for the asm keyword', () => {
  const unit = buildCTranslationUnit([resultOf('void sample(void)\n{\n  __asm("nop");\n}')].map((result, index) => ({
    address: 0x100n + BigInt(index), name: 'sample', signature: 'void sample(void)',
    pseudocode: result.lines.map((line) => `${'    '.repeat(line.indent)}${line.text}`).join('\n'),
  })));
  assert.deepEqual(unit.fallbackDeclarations.filter((line) => /\basm\b/.test(line)), []);
  assert.deepEqual(unit.unresolved.filter((row) => row.subject === '__asm' || row.subject === 'asm'), []);
});

test('translation unit treats a text-defined name as the selected definition, not an unresolved callee', () => {
  const result = resultOf('void init(void)\n{\n  return;\n}');
  closeFunctionOutput(result);
  const unit = buildCTranslationUnit([{
    address: 0x200n, name: '_init', signature: 'void init(void)', pseudocode: result.pseudocode,
  }]);
  assert.deepEqual(unit.fallbackDeclarations.filter((line) => /\binit\s*\(/.test(line)), []);
  assert.deepEqual(unit.unresolved.filter((row) => row.subject === 'init'), []);
  const checked = clangSyntaxOkHost(unit.source);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('translation unit keeps unresolved entries and adds syntax-only fallbacks', () => {
  const unit = buildCTranslationUnit([{
    address: 0x100n, name: 'sample', signature: 'uint64 sample(void)',
    pseudocode: 'uint64 sample(void)\n{\n  return global_5000 + mystery(1);\n}',
    ir: { instructions: [{ op: 'call', target: 0x444n, name: 'mystery' }] },
  }]);
  assert.ok(unit.unresolved.some((row) => row.kind === 'unresolved-global' && row.subject === 'global_5000'));
  assert.ok(unit.unresolved.some((row) => row.kind === 'unresolved-prototype' && row.subject === 'mystery'));
  assert.ok(unit.fallbackDeclarations.some((line) => line.startsWith('extern uint8_t global_5000[];')));
  assert.ok(unit.fallbackDeclarations.some((line) => line.startsWith('uint64_t mystery();')));
  assert.equal(unit.completeness, 'partial');
});

test('STANDARD_C_POSIX_DECLARED covers <complex.h>, <netdb.h>, <arpa/inet.h>, <sys/socket.h>, and <unistd.h>', () => {
  const required = [
    // <complex.h>
    'cabs', 'cabsf', 'cabsl', 'carg', 'cargf', 'cargl',
    'creal', 'crealf', 'creall', 'cimag', 'cimagf', 'cimagl',
    'conj', 'conjf', 'conjl', 'cproj', 'cprojf', 'cprojl',
    'csqrt', 'cexp', 'clog', 'cpow', 'csin', 'ccos', 'ctan',
    // <netdb.h>
    'gethostbyname', 'gethostbyaddr', 'getaddrinfo', 'freeaddrinfo',
    'gai_strerror', 'getservbyname', 'getprotobyname',
    // <arpa/inet.h>
    'inet_addr', 'inet_ntoa', 'inet_pton', 'inet_ntop',
    'htons', 'htonl', 'ntohs', 'ntohl',
    // <sys/socket.h>
    'socket', 'bind', 'listen', 'accept', 'connect',
    'send', 'recv', 'sendto', 'recvfrom', 'setsockopt', 'getsockopt', 'shutdown',
    // <unistd.h>
    'close', 'read', 'write', 'lseek', 'access', 'unlink', 'isatty', 'getopt',
    'usleep', 'sleep', 'getpid', 'fork', 'execvp', 'pipe', 'dup', 'dup2',
  ];
  for (const name of required) {
    assert.equal(STANDARD_C_POSIX_DECLARED.has(name), true, `STANDARD_C_POSIX_DECLARED missing ${name}`);
  }
});

test('postprocessWasmGeneralC resolves cabs via <complex.h> without conflicting extern declaration', () => {
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_1000 (__HEX_ANY_ARGS);',
    'double func0(double a1, double a2)',
    '{',
    '    double d0 = a1;',
    '    double d1 = a2;',
    '    x0 = sub_1000(/* arguments unknown */);',
    '    return d0;',
    '}',
  ].join('\n');
  const out = postprocessWasmGeneralC(raw, {
    baseAddr: 0x400n,
    symbolFor: (addr) => (addr === 0x1000n ? 'cabs' : null),
  });
  assert.match(out.text, /#include <complex\.h>/);
  assert.match(out.text, /d0 = cabs\(d0 \+ d1 \* _Complex_I\);/);
  assert.doesNotMatch(out.text, /extern\s+uint64\s+cabs\s*\(/);
  const checked = clangSyntaxOkHost(out.text);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('postprocessWasmGeneralC omits conflicting extern for POSIX gethostbyname and handles void freeaddrinfo', () => {
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_2000 (__HEX_ANY_ARGS);',
    'uint64 sub_2010 (__HEX_ANY_ARGS);',
    'uint64 lookup_host(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    x0 = sub_2000(/* arguments unknown */);',
    '    x0 = sub_2010(/* arguments unknown */);',
    '    return x0;',
    '}',
  ].join('\n');
  const out = postprocessWasmGeneralC(raw, {
    baseAddr: 0x400n,
    symbolFor: (addr) => (addr === 0x2000n ? 'gethostbyname' : addr === 0x2010n ? 'freeaddrinfo' : null),
  });
  assert.doesNotMatch(out.text, /extern\s+uint64\s+gethostbyname\s*\(/);
  assert.doesNotMatch(out.text, /extern\s+uint64\s+freeaddrinfo\s*\(/);
  assert.doesNotMatch(out.text, /x0\s*=\s*freeaddrinfo\s*\(/);
  const withNetdb = `#include <netdb.h>\n${out.text}`;
  const checked = clangSyntaxOkHost(withNetdb);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('WASM_GENERAL_LIBC_SPECS has accurate arg registers and return kinds for core C/math libc functions', () => {
  const expected = {
    pow: { ret: 'd0', regs: ['d0', 'd1'] },
    qsort: { ret: 'void', regs: ['x0', 'x1', 'x2', 'x3'] },
    malloc: { ret: 'x0', regs: ['x0'] },
    calloc: { ret: 'x0', regs: ['x0', 'x1'] },
    realloc: { ret: 'x0', regs: ['x0', 'x1'] },
    free: { ret: 'void', regs: ['x0'] },
    memset: { ret: 'x0', regs: ['x0', 'x1', 'x2'] },
    memcpy: { ret: 'x0', regs: ['x0', 'x1', 'x2'] },
    memmove: { ret: 'x0', regs: ['x0', 'x1', 'x2'] },
    strlen: { ret: 'x0', regs: ['x0'] },
    strcmp: { ret: 'x0', regs: ['x0', 'x1'] },
    strncmp: { ret: 'x0', regs: ['x0', 'x1', 'x2'] },
    strcpy: { ret: 'x0', regs: ['x0', 'x1'] },
    strncpy: { ret: 'x0', regs: ['x0', 'x1', 'x2'] },
    strchr: { ret: 'x0', regs: ['x0', 'x1'] },
    strstr: { ret: 'x0', regs: ['x0', 'x1'] },
    sqrt: { ret: 'd0', regs: ['d0'] },
    sin: { ret: 'd0', regs: ['d0'] },
    cos: { ret: 'd0', regs: ['d0'] },
    tan: { ret: 'd0', regs: ['d0'] },
    log: { ret: 'd0', regs: ['d0'] },
    log2: { ret: 'd0', regs: ['d0'] },
    log10: { ret: 'd0', regs: ['d0'] },
    exp: { ret: 'd0', regs: ['d0'] },
    atan2: { ret: 'd0', regs: ['d0', 'd1'] },
    floor: { ret: 'd0', regs: ['d0'] },
    ceil: { ret: 'd0', regs: ['d0'] },
    round: { ret: 'd0', regs: ['d0'] },
    fabs: { ret: 'd0', regs: ['d0'] },
    fmod: { ret: 'd0', regs: ['d0', 'd1'] },
    lround: { ret: 'x0', regs: ['d0', 'x0'] },
    llround: { ret: 'x0', regs: ['d0', 'x0'] },
  };
  for (const [name, exp] of Object.entries(expected)) {
    const spec = WASM_GENERAL_LIBC_SPECS[name];
    assert.ok(spec, `WASM_GENERAL_LIBC_SPECS missing ${name}`);
    assert.equal(spec.ret, exp.ret, `${name} ret mismatch`);
    assert.deepEqual(spec.regs, exp.regs, `${name} regs mismatch`);
  }
});

test('postprocessWasmGeneralC rewrites void-caller tail-calls to non-void libc callees cleanly', () => {
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_3000 (__HEX_ANY_ARGS);',
    'void clear_buf(uint64 a1, uint64 a2)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x1 = 0;',
    '    uint64 x2 = a2;',
    '    return sub_3000(/* arguments unknown */);',
    '}',
  ].join('\n');
  const out = postprocessWasmGeneralC(raw, {
    baseAddr: 0x400n,
    symbolFor: (addr) => (addr === 0x3000n ? 'memset' : null),
  });
  assert.doesNotMatch(out.text, /return\s+\(uint64\)\(uintptr_t\)memset\(/);
  // #10308: statement boundaries and side effects, not whitespace, distinguish
  // a void call followed by return from returning the pointer value.
  assert.match(out.text, /^[ \t]*\(uint64\)\(uintptr_t\)memset\(\(void \*\)\(uintptr_t\)x0, \(int\)x1, \(size_t\)x2\);\s+return;[ \t]*$/m);
  assert.equal(out.text.match(/\bmemset\(/g)?.length, 1);
  const checked = clangSyntaxOkHost(out.text);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'hex-void-tail-'));
  try {
    const exe = path.join(tmp,'test');
    const src = out.text + '\nint main(void) { unsigned char b[] = {1,2,3,4};\n' +
      'clear_buf((uintptr_t)(b+1), 2); return b[0]!=1 || b[1] || b[2] || b[3]!=4; }';
    const cc = spawnSync(resolveCCompiler().bin,['-std=c11','-O2','-o',exe,'-x','c','-'],{input:src,encoding:'utf8'});
    assert.equal(cc.status,0,cc.stderr);
    assert.equal(spawnSync(exe,[],{timeout:5000}).status,0);
  } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
});

test('call-prototypes recognizes <complex.h> and POSIX <netdb.h>/<arpa/inet.h>/<sys/socket.h>/<unistd.h>', () => {
  assert.equal(knownCallPrototype('cabs')?.arity, 1);
  assert.equal(knownCallPrototype('cpow')?.arity, 2);
  assert.equal(knownCallPrototype('conj')?.arity, 1);
  assert.equal(knownCallPrototype('gethostbyname')?.arity, 1);
  assert.equal(knownCallSignature('gethostbyname')?.retType, 'ptr');
  assert.equal(knownCallSignature('freeaddrinfo')?.retType, 'void');
  assert.equal(knownCallPrototype('inet_pton')?.arity, 3);
  assert.equal(knownCallPrototype('sendto')?.arity, 6);
  assert.equal(knownCallPrototype('dup2')?.arity, 2);
  assert.equal(knownCallPrototype('getpid')?.arity, 0);
});

function makeMinimalArm64Elf64(textAddr, insnWords) {
  const shstr = new TextEncoder().encode('\0.text\0.shstrtab\0');
  const textOffset = 0x100;
  const textSize = insnWords.length * 4;
  const shstrOffset = textOffset + ((textSize + 15) & ~15);
  const shoff = shstrOffset + ((shstr.length + 15) & ~15);
  const totalSize = shoff + 3 * 64;
  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);
  // ELF64 little-endian AArch64 header
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  dv.setUint16(16, 2, true); // ET_EXEC
  dv.setUint16(18, 183, true); // EM_AARCH64
  dv.setUint32(20, 1, true);
  dv.setBigUint64(40, BigInt(shoff), true);
  dv.setUint16(52, 64, true);
  dv.setUint16(58, 64, true);
  dv.setUint16(60, 3, true);
  dv.setUint16(62, 2, true);
  for (let i = 0; i < insnWords.length; i += 1) {
    dv.setUint32(textOffset + i * 4, insnWords[i] >>> 0, true);
  }
  buf.set(shstr, shstrOffset);
  // Section 1: .text
  const s1 = shoff + 64;
  dv.setUint32(s1, 1, true);
  dv.setUint32(s1 + 4, 1, true); // SHT_PROGBITS
  dv.setBigUint64(s1 + 8, 6n, true); // SHF_ALLOC | SHF_EXECINSTR
  dv.setBigUint64(s1 + 16, textAddr, true);
  dv.setBigUint64(s1 + 24, BigInt(textOffset), true);
  dv.setBigUint64(s1 + 32, BigInt(textSize), true);
  // Section 2: .shstrtab
  const s2 = shoff + 128;
  dv.setUint32(s2, 7, true);
  dv.setUint32(s2 + 4, 3, true); // SHT_STRTAB
  dv.setBigUint64(s2 + 24, BigInt(shstrOffset), true);
  dv.setBigUint64(s2 + 32, BigInt(shstr.length), true);
  return buf;
}

test('postprocessWasmGeneralC does not spuriously widen outer params when local x2 is set before calling 3-arg helper', async () => {
  await initHexEngineWasmAsync();
  // Helper at 0x1000: add x0, x0, x1; add x0, x0, x2; ret
  const elf = makeMinimalArm64Elf64(0x1000n, [0x8b010000, 0x8b020000, 0xd65f03c0]);

  const localSetupRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_1000 (__HEX_ANY_ARGS);',
    'int func0(uint64 a1, uint64 a2)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x1 = a2;',
    '    uint64 x2 = 0;',
    '    x2 = 7;',
    '    x0 = sub_1000(/* arguments unknown */);',
    '    return (int)x0;',
    '}',
  ].join('\n');
  const localOut = postprocessWasmGeneralC(localSetupRaw, { baseAddr: 0x2000n, fileBytes: elf });
  assert.match(localOut.text, /^int func0\(uint64 a1, uint64 a2\)$/m);
  assert.doesNotMatch(localOut.text, /int func0\(uint64 a1, uint64 a2, uint64 a3\)/);

  const tailForwardRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_1000 (__HEX_ANY_ARGS);',
    'int func_fwd(uint64 a1, uint64 a2)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x1 = a2;',
    '    uint64 x2 = 0;',
    '    return sub_1000(/* arguments unknown */);',
    '}',
  ].join('\n');
  const fwdOut = postprocessWasmGeneralC(tailForwardRaw, { baseAddr: 0x2000n, fileBytes: elf });
  assert.match(fwdOut.text, /^int func_fwd\(uint64 a1, uint64 a2, uint64 a3\)$/m);
  assert.match(fwdOut.text, /uint64 x2 = a3;/);
});

test('postprocessWasmGeneralC emits read-only NUL-terminated ASCII strings as C string literals and keeps writable/binary globals as byte arrays', () => {
  const roBytes = new TextEncoder().encode('Found a match!\0Line 1\n"quoted"\0\0\x01\x02\x03\0');
  const dataBytes = new TextEncoder().encode('Mutable\0');
  const sections = [
    { name: '.rodata', address: 0x2000n, size: BigInt(roBytes.length), offset: 0, writable: false },
    { name: '.data', address: 0x3000n, size: BigInt(dataBytes.length), offset: roBytes.length, writable: true },
  ];
  const fileBytes = new Uint8Array(roBytes.length + dataBytes.length);
  fileBytes.set(roBytes, 0);
  fileBytes.set(dataBytes, roBytes.length);

  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_2000_buf[512] = {0};',
    '#define global_2000 (__hex_global_2000_buf[0])',
    'static _Alignas(16) uint64 __hex_global_200F_buf[512] = {0};',
    '#define global_200F (__hex_global_200F_buf[0])',
    'static _Alignas(16) uint64 __hex_global_201F_buf[512] = {0};',
    '#define global_201F (__hex_global_201F_buf[0])',
    'static _Alignas(16) uint64 __hex_global_3000_buf[512] = {0};',
    '#define global_3000 (__hex_global_3000_buf[0])',
    'uint64 func0(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    if (x0 == 1) { x0 = (uintptr_t)(&global_2000); return x0; }',
    '    if (x0 == 2) { x0 = (uintptr_t)(&global_200F); return x0; }',
    '    if (x0 == 3) { x0 = (uintptr_t)(&global_201F); return x0; }',
    '    x0 = (uintptr_t)(&global_3000);',
    '    return x0;',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(raw, { fileBytes, sections });
  assert.match(res.text, /#define global_2000 \("Found a match!"\[0\]\)/);
  assert.match(res.text, /#define global_200F \("Line 1\\n\\"quoted\\""\[0\]\)/);
  assert.doesNotMatch(res.text, /__hex_global_2000_buf/);
  assert.doesNotMatch(res.text, /__hex_global_200F_buf/);
  // Leading NUL (len === 0) and writable .data must stay byte arrays
  assert.match(res.text, /static _Alignas\(16\) uint8_t __hex_global_201F_buf\[/);
  assert.match(res.text, /static _Alignas\(16\) uint8_t __hex_global_3000_buf\[/);
  assert.doesNotMatch(res.text, /#define global_3000 \("Mutable"\[0\]\)/);

  const check = clangSyntaxOkHost(res.text);
  assert.equal(check.ok, true, `host syntax check failed: ${errorTail(check.stderr)}`);

  // A .rodata global that is written to or dereferenced as uint32_t must stay a byte array
  const writtenRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'static _Alignas(16) uint64 __hex_global_2000_buf[512] = {0};',
    '#define global_2000 (__hex_global_2000_buf[0])',
    'uint64 func_w(void)',
    '{',
    '    uint64 x0 = 0;',
    '    *(uint32_t *)(uintptr_t)&global_2000 = 1;',
    '    return x0;',
    '}',
  ].join('\n');
  const writtenRes = postprocessWasmGeneralC(writtenRaw, { fileBytes, sections });
  assert.match(writtenRes.text, /static _Alignas\(16\) uint8_t __hex_global_2000_buf\[/);
  assert.doesNotMatch(writtenRes.text, /#define global_2000 \("Found a match!"\[0\]\)/);
});

test('postprocessWasmGeneralC propagates double return type when a ret:d0 libc call is the sole return producer', () => {
  const symbolFor = (addr) => {
    if (addr === 0x650n) return 'pow@plt';
    if (addr === 0x660n) return 'sqrt@plt';
    if (addr === 0x670n) return 'floor@plt';
    return null;
  };

  // Case 1: x0 is never assigned; pow(d0, d1) produces d0, outer return type must become double with `return d0;`
  const powRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_650 (__HEX_ANY_ARGS);',
    'uint64 func0(double fa1)',
    '{',
    '    double local_sp_28 = 0.0;',
    '    uint64 x0 = 0;',
    '    double d0 = fa1;',
    '    double d1 = 0.5;',
    '    x0 = sub_650(/* arguments unknown */);',
    '    local_sp_28 = d0;',
    '    d0 = local_sp_28;',
    '    return x0;',
    '}',
  ].join('\n');
  const powOut = postprocessWasmGeneralC(powRaw, { symbolFor });
  assert.match(powOut.text, /^double func0\(double fa1\)$/m);
  assert.match(powOut.text, /d0 = pow\(d0, d1\);/);
  assert.match(powOut.text, /\breturn d0;/);
  assert.doesNotMatch(powOut.text, /\breturn x0;/);
  const powCheck = clangSyntaxOkHost(powOut.text);
  assert.equal(powCheck.ok, true, `pow syntax check failed: ${errorTail(powCheck.stderr)}`);

  // Case 2: x0 is used earlier for address calc, then d0 = sqrt(d0) directly precedes return x0 without modifying x0
  const sqrtRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'uint64 sub_660 (__HEX_ANY_ARGS);',
    'uint64 func1(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    double d0 = 0.0;',
    '    x0 = x0 + 8;',
    '    d0 = *(double *)(uintptr_t)x0;',
    '    x0 = sub_660(/* arguments unknown */);',
    '    return x0;',
    '}',
  ].join('\n');
  const sqrtOut = postprocessWasmGeneralC(sqrtRaw, { symbolFor });
  assert.match(sqrtOut.text, /^double func1\(uint64 a1\)$/m);
  assert.match(sqrtOut.text, /d0 = sqrt\(d0\);/);
  assert.match(sqrtOut.text, /\breturn d0;/);

  // Case 3 (negative): x0 IS explicitly assigned after floor(d0) -> must keep int return type and return (int32_t)x0
  const floorIntRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __INT32_TYPE__ int32_t;',
    'typedef __INT64_TYPE__ int64_t;',
    'uint64 sub_670 (__HEX_ANY_ARGS);',
    'int func2(double fa1)',
    '{',
    '    uint64 x0 = 0;',
    '    double d0 = fa1;',
    '    x0 = sub_670(/* arguments unknown */);',
    '    x0 = (uint64)(int64_t)d0;',
    '    return (int32_t)x0;',
    '}',
  ].join('\n');
  const floorOut = postprocessWasmGeneralC(floorIntRaw, { symbolFor });
  assert.match(floorOut.text, /^int func2\(double fa1\)$/m);
  assert.match(floorOut.text, /return \(int32_t\)x0;/);
  assert.doesNotMatch(floorOut.text, /^double func2/m);
});

test('postprocessWasmGeneralC does not promote to double when ret:d0 result is consumed by int cast, comparison, or sibling x0 restore', () => {
  const symbolFor = (addr) => {
    if (addr === 0x660n) return 'sqrt@plt';
    if (addr === 0x680n) return 'sin@plt';
    if (addr === 0x690n) return 'cos@plt';
    return null;
  };

  // Case 1: sqrt(d0) only computes loop bound `(uint32_t)(int64_t)d0` while x0 holds integer result
  const loopBoundRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT32_TYPE__ int32_t;',
    'typedef __INT64_TYPE__ int64_t;',
    'uint64 sub_660 (__HEX_ANY_ARGS);',
    'int func_loop(uint64 a1)',
    '{',
    '    uint32_t local_sp_3c = 0;',
    '    uint64 x0 = a1;',
    '    uint64 x1 = 0;',
    '    uint64 x19 = 2;',
    '    double d0 = 0.0;',
    '    double d8 = (double)(int32_t)x0;',
    '    x0 = 0;',
    '    while (1) {',
    '        if (d8 < 0.0) {',
    '            d0 = d8;',
    '            local_sp_3c = (uint32_t)x0;',
    '            x0 = sub_660(/* arguments unknown */);',
    '            x0 = local_sp_3c;',
    '        } else {',
    '            d0 = sqrt(d8);',
    '        }',
    '        x1 = (uint32_t)(int64_t)d0;',
    '        if ((int32_t)x1 < (int32_t)x19) { return (int32_t)x0; }',
    '        x19 = (uint32_t)(x19 + 1);',
    '        x0 = 1;',
    '    }',
    '}',
  ].join('\n');
  const loopOut = postprocessWasmGeneralC(loopBoundRaw, { symbolFor });
  assert.match(loopOut.text, /^int func_loop\(uint64 a1\)$/m);
  assert.match(loopOut.text, /return \(int32_t\)x0;/);
  assert.doesNotMatch(loopOut.text, /^double func_loop/m);
  assert.doesNotMatch(loopOut.text, /\breturn d0;/);
  const loopCheck = clangSyntaxOkHost(loopOut.text);
  assert.equal(loopCheck.ok, true, `loop syntax check failed: ${errorTail(loopCheck.stderr)}`);

  // Case 2: d0 is consumed by a comparison before returning x0 -> must NOT promote
  const cmpRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_660 (__HEX_ANY_ARGS);',
    'uint64 func_cmp(uint64 a1, double fa1)',
    '{',
    '    uint64 x0 = a1;',
    '    double d0 = fa1;',
    '    x0 = sub_660(/* arguments unknown */);',
    '    if (d0 < 1.0) { return x0; }',
    '    return x0;',
    '}',
  ].join('\n');
  const cmpOut = postprocessWasmGeneralC(cmpRaw, { symbolFor });
  assert.match(cmpOut.text, /^uint64 func_cmp\(uint64 a1, double fa1\)$/m);
  assert.doesNotMatch(cmpOut.text, /^double func_cmp/m);

  // Case 3: both if/else branches produce d0 and flow directly to return x0 -> SHOULD promote
  const branchD0Raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_680 (__HEX_ANY_ARGS);',
    'uint64 sub_690 (__HEX_ANY_ARGS);',
    'uint64 func_branch(uint64 a1, double fa1)',
    '{',
    '    uint64 x0 = a1;',
    '    double d0 = fa1;',
    '    if (x0 != 0) {',
    '        x0 = sub_680(/* arguments unknown */);',
    '    } else {',
    '        x0 = sub_690(/* arguments unknown */);',
    '    }',
    '    return x0;',
    '}',
  ].join('\n');
  const branchOut = postprocessWasmGeneralC(branchD0Raw, { symbolFor });
  assert.match(branchOut.text, /^double func_branch\(uint64 a1, double fa1\)$/m);
  assert.match(branchOut.text, /\breturn d0;/);
  const branchCheck = clangSyntaxOkHost(branchOut.text);
  assert.equal(branchCheck.ok, true, `branch syntax check failed: ${errorTail(branchCheck.stderr)}`);
});

test('postprocessWasmGeneralC clusters nearby writable .bss/.data globals into a single contiguous backing buffer', () => {
  // Case 1: nearby .bss globals (declared in reverse order) share one contiguous buffer with exact byte delta
  const bssSections = [
    { name: '.bss', address: 0x20098n, size: 0x15e8n, nobits: true, writable: true },
  ];
  const bssRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_200D4_buf[512] = {0};',
    '#define global_200D4 (__hex_global_200D4_buf[0])',
    'static _Alignas(16) uint64 __hex_global_200A0_buf[512] = {0};',
    '#define global_200A0 (__hex_global_200A0_buf[0])',
    'uint64 func_bss(void)',
    '{',
    '    uintptr_t p0 = (uintptr_t)&global_200A0;',
    '    uintptr_t p1 = (uintptr_t)&global_200D4;',
    '    return (uint64)(p1 - p0);',
    '}',
  ].join('\n');
  const bssOut = postprocessWasmGeneralC(bssRaw, { sections: bssSections });
  assert.match(bssOut.text, /static _Alignas\(16\) uint8_t __hex_global_200A0_buf\[16384\] = \{0\};/);
  assert.match(bssOut.text, /#define global_200A0 \(__hex_global_200A0_buf\[0\]\)/);
  assert.match(bssOut.text, /#define global_200D4 \(\*\(uint64 \*\)&__hex_global_200A0_buf\[52\]\)/);
  assert.doesNotMatch(bssOut.text, /__hex_global_200D4_buf/);
  assert.match(bssOut.text, /typedef __UINT8_TYPE__ uint8_t;/);
  const bssCheck = clangSyntaxOkHost(bssOut.text);
  assert.equal(bssCheck.ok, true, `bss cluster syntax check failed: ${errorTail(bssCheck.stderr)}`);

  // Case 2: nearby initialized .data globals preserve exact initial bytes while .rodata strings and distant .bss stay separate
  const roBytes = new TextEncoder().encode('Hello\0');
  const dataBytes = new Uint8Array(64);
  dataBytes.set(new TextEncoder().encode('Hi\0'), 0);
  dataBytes[32] = 0x2a;
  const fileBytes = new Uint8Array(roBytes.length + dataBytes.length);
  fileBytes.set(roBytes, 0);
  fileBytes.set(dataBytes, roBytes.length);
  const mixedSections = [
    { name: '.rodata', address: 0x2000n, size: BigInt(roBytes.length), offset: 0, writable: false },
    { name: '.data', address: 0x3000n, size: BigInt(dataBytes.length), offset: roBytes.length, writable: true },
    { name: '.bss', address: 0x20000n, size: 0x30000n, nobits: true, writable: true },
  ];
  const mixedRaw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_2000_buf[512] = {0};',
    '#define global_2000 (__hex_global_2000_buf[0])',
    'static _Alignas(16) uint64 __hex_global_3000_buf[512] = {0};',
    '#define global_3000 (__hex_global_3000_buf[0])',
    'static _Alignas(16) uint64 __hex_global_3020_buf[512] = {0};',
    '#define global_3020 (__hex_global_3020_buf[0])',
    'static _Alignas(16) uint64 __hex_global_20000_buf[512] = {0};',
    '#define global_20000 (__hex_global_20000_buf[0])',
    'static _Alignas(16) uint64 __hex_global_40000_buf[512] = {0};',
    '#define global_40000 (__hex_global_40000_buf[0])',
    'uint64 func_mixed(void)',
    '{',
    '    uintptr_t a = (uintptr_t)&global_2000;',
    '    uintptr_t b = (uintptr_t)&global_3000;',
    '    uintptr_t c = (uintptr_t)&global_3020;',
    '    uintptr_t d = (uintptr_t)&global_20000;',
    '    uintptr_t e = (uintptr_t)&global_40000;',
    '    return (uint64)(a + b + c + d + e);',
    '}',
  ].join('\n');
  const mixedOut = postprocessWasmGeneralC(mixedRaw, { fileBytes, sections: mixedSections });
  // .rodata string remains a C string literal
  assert.match(mixedOut.text, /#define global_2000 \("Hello"\[0\]\)/);
  // .data globals 0x3000 and 0x3020 clustered with exact initial bytes (0x48='H', 0x69='i', ..., 0x2A at offset 32)
  assert.match(mixedOut.text, /static _Alignas\(16\) uint8_t __hex_global_3000_buf\[16384\] = \{ 0x48, 0x69, (?:0x00, ){30}0x2a \};/);
  assert.match(mixedOut.text, /#define global_3000 \(__hex_global_3000_buf\[0\]\)/);
  assert.match(mixedOut.text, /#define global_3020 \(\*\(uint64 \*\)&__hex_global_3000_buf\[32\]\)/);
  assert.doesNotMatch(mixedOut.text, /__hex_global_3020_buf/);
  // Far-apart .bss globals (> 65536 bytes apart) stay separate
  assert.match(mixedOut.text, /__hex_global_20000_buf/);
  assert.match(mixedOut.text, /__hex_global_40000_buf/);
  const mixedCheck = clangSyntaxOkHost(mixedOut.text);
  assert.equal(mixedCheck.ok, true, `mixed cluster syntax check failed: ${errorTail(mixedCheck.stderr)}`);
});

function makeArm64Elf64WithSyms(textAddr, insnWords, symEntries = []) {
  const shstr = new TextEncoder().encode('\0.text\0.symtab\0.strtab\0.shstrtab\0');
  const strParts = [0];
  const symNameOffsets = [];
  for (const sym of symEntries) {
    symNameOffsets.push(strParts.length);
    const enc = new TextEncoder().encode(sym.name);
    for (const b of enc) strParts.push(b);
    strParts.push(0);
  }
  const strtab = new Uint8Array(strParts);
  const symCount = 1 + symEntries.length;
  const symtabSize = symCount * 24;

  const textOffset = 0x100;
  const textSize = insnWords.length * 4;
  const symtabOffset = textOffset + ((textSize + 15) & ~15);
  const strtabOffset = symtabOffset + ((symtabSize + 15) & ~15);
  const shstrOffset = strtabOffset + ((strtab.length + 15) & ~15);
  const shoff = shstrOffset + ((shstr.length + 15) & ~15);
  const totalSize = shoff + 5 * 64;
  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);

  // ELF64 little-endian AArch64 header
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  dv.setUint16(16, 2, true); // ET_EXEC
  dv.setUint16(18, 183, true); // EM_AARCH64
  dv.setUint32(20, 1, true);
  dv.setBigUint64(40, BigInt(shoff), true);
  dv.setUint16(52, 64, true);
  dv.setUint16(58, 64, true);
  dv.setUint16(60, 5, true); // 5 sections: null, .text, .symtab, .strtab, .shstrtab
  dv.setUint16(62, 4, true); // .shstrtab index = 4

  for (let i = 0; i < insnWords.length; i += 1) {
    dv.setUint32(textOffset + i * 4, insnWords[i] >>> 0, true);
  }
  for (let i = 0; i < symEntries.length; i += 1) {
    const sym = symEntries[i];
    const ep = symtabOffset + (i + 1) * 24;
    dv.setUint32(ep, symNameOffsets[i], true);
    buf[ep + 4] = ((sym.bind & 0xf) << 4) | (sym.type & 0xf);
    buf[ep + 5] = 0;
    dv.setUint16(ep + 6, sym.shndx ?? 1, true);
    dv.setBigUint64(ep + 8, sym.addr, true);
    dv.setBigUint64(ep + 16, BigInt(sym.size), true);
  }
  buf.set(strtab, strtabOffset);
  buf.set(shstr, shstrOffset);

  // Section 1: .text (name off 1)
  const s1 = shoff + 64;
  dv.setUint32(s1, 1, true);
  dv.setUint32(s1 + 4, 1, true); // SHT_PROGBITS
  dv.setBigUint64(s1 + 8, 6n, true);
  dv.setBigUint64(s1 + 16, textAddr, true);
  dv.setBigUint64(s1 + 24, BigInt(textOffset), true);
  dv.setBigUint64(s1 + 32, BigInt(textSize), true);

  // Section 2: .symtab (name off 7, link -> 3 .strtab)
  const s2 = shoff + 128;
  dv.setUint32(s2, 7, true);
  dv.setUint32(s2 + 4, 2, true); // SHT_SYMTAB
  dv.setBigUint64(s2 + 24, BigInt(symtabOffset), true);
  dv.setBigUint64(s2 + 32, BigInt(symtabSize), true);
  dv.setUint32(s2 + 40, 3, true); // sh_link = .strtab
  dv.setBigUint64(s2 + 56, 24n, true); // sh_entsize = 24

  // Section 3: .strtab (name off 15)
  const s3 = shoff + 192;
  dv.setUint32(s3, 15, true);
  dv.setUint32(s3 + 4, 3, true); // SHT_STRTAB
  dv.setBigUint64(s3 + 24, BigInt(strtabOffset), true);
  dv.setBigUint64(s3 + 32, BigInt(strtab.length), true);

  // Section 4: .shstrtab (name off 23)
  const s4 = shoff + 256;
  dv.setUint32(s4, 23, true);
  dv.setUint32(s4 + 4, 3, true); // SHT_STRTAB
  dv.setBigUint64(s4 + 24, BigInt(shstrOffset), true);
  dv.setBigUint64(s4 + 32, BigInt(shstr.length), true);

  return buf;
}

test('postprocessWasmGeneralC resolves __stack_chk_fail as void 0-arg extern without conflicting with GCC built-in', () => {
  assert.equal(WASM_GENERAL_LIBC_SPECS.__stack_chk_fail?.ret, 'void');
  assert.equal(WASM_GENERAL_LIBC_SPECS.__stack_chk_fail?.proto, 'extern void __stack_chk_fail(void);');
  assert.deepEqual(WASM_GENERAL_LIBC_SPECS.__stack_chk_fail?.regs, []);

  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_700 (__HEX_ANY_ARGS);',
    'int func_chk(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    if (x0 == 0) {',
    '        x0 = sub_700(/* arguments unknown */);',
    '        return 0;',
    '    }',
    '    return (int)x0;',
    '}',
  ].join('\n');
  const out = postprocessWasmGeneralC(raw, {
    baseAddr: 0x1000n,
    symbolFor: (addr) => (addr === 0x700n ? '__stack_chk_fail@plt' : null),
  });
  assert.match(out.text, /^extern void __stack_chk_fail\(void\);$/m);
  assert.doesNotMatch(out.text, /extern\s+uint64\s+__stack_chk_fail/);
  assert.match(out.text, /^\s*__stack_chk_fail\(\);$/m);
  assert.doesNotMatch(out.text, /x0\s*=\s*__stack_chk_fail/);
  const checked = clangSyntaxOkHost(out.text);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('postprocessWasmGeneralC resolves named global ELF BL targets via extern instead of inlining static sub_XXXX, while still inlining local and unnamed helpers', async () => {
  await initHexEngineWasmAsync();
  // 0x1000 (12 bytes): global_fn — add x0, x0, x1; add x0, x0, #1; ret
  // 0x1010 (12 bytes): helper.part.0 (STB_LOCAL) — add x0, x0, #2; nop; ret
  // 0x1020 (12 bytes): unnamed helper — add x0, x0, #3; nop; ret
  const insns = [
    0x8b010000, 0x91000400, 0xd65f03c0, 0xd503201f, // 0x1000..0x100c
    0x91000800, 0xd503201f, 0xd65f03c0, 0xd503201f, // 0x1010..0x101c
    0x91000c00, 0xd503201f, 0xd65f03c0, 0xd503201f, // 0x1020..0x102c
  ];
  const elf = makeArm64Elf64WithSyms(0x1000n, insns, [
    { name: 'ext_global_fn', bind: 1, type: 2, addr: 0x1000n, size: 12 }, // STB_GLOBAL, STT_FUNC
    { name: 'helper.part.0', bind: 0, type: 2, addr: 0x1010n, size: 12 }, // STB_LOCAL, STT_FUNC
  ]);

  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_1000 (__HEX_ANY_ARGS);',
    'uint64 sub_1010 (__HEX_ANY_ARGS);',
    'uint64 sub_1020 (__HEX_ANY_ARGS);',
    'uint64 caller_fn(uint64 a1, uint64 a2)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x1 = a2;',
    '    x0 = sub_1000(/* arguments unknown */);',
    '    x0 = sub_1010(/* arguments unknown */);',
    '    x0 = sub_1020(/* arguments unknown */);',
    '    return x0;',
    '}',
  ].join('\n');
  const out = postprocessWasmGeneralC(raw, {
    baseAddr: 0x2000n,
    fileBytes: elf,
    symbolFor: (addr) => {
      if (addr === 0x1000n) return 'ext_global_fn';
      if (addr === 0x1010n) return 'helper.part.0';
      return null;
    },
  });
  // Global named ELF function is called via extern, NOT re-decompiled as static sub_1000
  assert.match(out.text, /^extern uint64 ext_global_fn\(uint64, uint64\);$/m);
  assert.match(out.text, /ext_global_fn\(x0, x1\)/);
  assert.doesNotMatch(out.text, /static [^\n]+ sub_1000\(/);
  // Local clone and unnamed helper ARE inlined as static sub_1010 / sub_1020
  assert.match(out.text, /static [^\n]+ sub_1010\(/);
  assert.match(out.text, /static [^\n]+ sub_1020\(/);
  const checked = clangSyntaxOkHost(out.text);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('postprocessWasmGeneralC deduplicates __HEX_UNUSED, __HEX_ANY_ARGS, and static inline __hex_* helper preambles when prepending sub_XXXX helpers', async () => {
  await initHexEngineWasmAsync();
  // Unnamed FP-bitcast helper at 0x1000: fmov s0, w0; fadd s0, s0, s0; ret
  const elf = makeMinimalArm64Elf64(0x1000n, [0x1e270000, 0x1e202800, 0xd65f03c0]);
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINT64_TYPE__ uint64_t;',
    '#ifndef __HEX_UNUSED',
    '#if defined(__GNUC__) || defined(__clang__)',
    '#define __HEX_UNUSED __attribute__((unused))',
    '#else',
    '#define __HEX_UNUSED',
    '#endif',
    '#endif',
    'static inline __HEX_UNUSED float __hex_u32_to_f32(uint32_t u) { union { uint32_t i; float f; } v; v.i = u; return v.f; }',
    'static inline __HEX_UNUSED double __hex_u64_to_f64(uint64_t u) { union { uint64_t i; double d; } v; v.i = u; return v.d; }',
    'static inline __HEX_UNUSED uint32_t __hex_f32_to_u32(float f) { union { uint32_t i; float f; } v; v.f = f; return v.i; }',
    'static inline __HEX_UNUSED uint64_t __hex_f64_to_u64(double d) { union { uint64_t i; double d; } v; v.d = d; return v.i; }',
    '#ifndef __HEX_ANY_ARGS',
    '#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 202311L',
    '#define __HEX_ANY_ARGS ...',
    '#else',
    '#define __HEX_ANY_ARGS',
    '#endif',
    '#endif',
    'uint64 sub_1000 (__HEX_ANY_ARGS);',
    'double outer_fp(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    double d0 = (double)__hex_u32_to_f32((uint32_t)x0);',
    '    x0 = sub_1000(/* arguments unknown */);',
    '    return d0;',
    '}',
  ].join('\n');
  const out = postprocessWasmGeneralC(raw, { baseAddr: 0x2000n, fileBytes: elf });
  assert.match(out.text, /static [^\n]+ sub_1000\(/);
  assert.equal((out.text.match(/#ifndef __HEX_UNUSED/g) || []).length, 1);
  assert.equal((out.text.match(/#ifndef __HEX_ANY_ARGS/g) || []).length, 1);
  assert.equal((out.text.match(/__hex_u32_to_f32\s*\(uint32_t u\)/g) || []).length, 1);
  assert.equal((out.text.match(/__hex_u64_to_f64\s*\(uint64_t u\)/g) || []).length, 1);
  assert.equal((out.text.match(/__hex_f32_to_u32\s*\(float f\)/g) || []).length, 1);
  assert.equal((out.text.match(/__hex_f64_to_u64\s*\(double d\)/g) || []).length, 1);
  const checked = clangSyntaxOkHost(out.text);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('postprocessWasmGeneralC resolves getc, __uflow, and unlink with exact 1-arg pointer casts and prototypes', () => {
  assert.equal(WASM_GENERAL_LIBC_SPECS.getc?.hdr, '<stdio.h>');
  assert.equal(WASM_GENERAL_LIBC_SPECS.getc?.ret, 'x0');
  assert.deepEqual(WASM_GENERAL_LIBC_SPECS.getc?.regs, ['x0']);

  assert.equal(WASM_GENERAL_LIBC_SPECS.__uflow?.hdr, '<stdio.h>');
  assert.equal(WASM_GENERAL_LIBC_SPECS.__uflow?.proto, 'extern int __uflow(FILE *);');
  assert.equal(WASM_GENERAL_LIBC_SPECS.__uflow?.ret, 'x0');
  assert.deepEqual(WASM_GENERAL_LIBC_SPECS.__uflow?.regs, ['x0']);

  assert.equal(WASM_GENERAL_LIBC_SPECS.unlink?.hdr, '<unistd.h>');
  assert.equal(WASM_GENERAL_LIBC_SPECS.unlink?.ret, 'x0');
  assert.deepEqual(WASM_GENERAL_LIBC_SPECS.unlink?.regs, ['x0']);

  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_710 (__HEX_ANY_ARGS);',
    'uint64 sub_720 (__HEX_ANY_ARGS);',
    'uint64 sub_730 (__HEX_ANY_ARGS);',
    'int func_io_unlink(uint64 a1, uint64 a2, uint64 a3)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x1 = a2;',
    '    uint64 x2 = a3;',
    '    uint64 c1 = 0;',
    '    uint64 c2 = 0;',
    '    x0 = sub_710(/* arguments unknown */);',
    '    c1 = x0;',
    '    x0 = a1;',
    '    x0 = sub_720(/* arguments unknown */);',
    '    c2 = x0;',
    '    x0 = x1;',
    '    x0 = sub_730(/* arguments unknown */);',
    '    return (int)(c1 + c2 + x0 + x2);',
    '}',
  ].join('\n');

  const out = postprocessWasmGeneralC(raw, {
    baseAddr: 0x1000n,
    symbolFor: (addr) => {
      if (addr === 0x710n) return 'getc@plt';
      if (addr === 0x720n) return '__uflow@plt';
      if (addr === 0x730n) return 'unlink@plt';
      return null;
    },
  });

  assert.match(out.text, /^#include <stdio\.h>$/m);
  assert.match(out.text, /^#include <unistd\.h>$/m);
  assert.match(out.text, /^extern int __uflow\(FILE \*\);$/m);
  assert.doesNotMatch(out.text, /extern\s+uint64\s+(?:getc|__uflow|unlink)\b/);
  assert.match(out.text, /x0 = \(uint64\)\(int64_t\)getc\(\(FILE \*\)\(uintptr_t\)x0\);/);
  assert.match(out.text, /x0 = \(uint64\)\(int64_t\)__uflow\(\(FILE \*\)\(uintptr_t\)x0\);/);
  assert.match(out.text, /x0 = \(uint64\)\(int64_t\)unlink\(\(const char \*\)\(uintptr_t\)x0\);/);

  const checked = clangSyntax(out.text, ['-Werror=int-conversion']);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('munmap/mmap/mprotect register <sys/mman.h> without conflicting uint64 externs', () => {
  assert.equal(WASM_GENERAL_LIBC_SPECS.munmap?.hdr, '<sys/mman.h>');
  assert.equal(WASM_GENERAL_LIBC_SPECS.mmap?.hdr, '<sys/mman.h>');
  assert.equal(WASM_GENERAL_LIBC_SPECS.mprotect?.hdr, '<sys/mman.h>');

  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_740 (__HEX_ANY_ARGS);',
    'int mmapClose(uint64 a1, uint64 a2)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x1 = a2;',
    '    x0 = sub_740(/* arguments unknown */);',
    '    return (int)x0;',
    '}',
  ].join('\n');
  const out = postprocessWasmGeneralC(raw, {
    baseAddr: 0x1000n,
    symbolFor: (addr) => (addr === 0x740n ? 'munmap@plt' : null),
  });
  assert.match(out.text, /^#include <sys\/mman\.h>$/m);
  assert.doesNotMatch(out.text, /extern\s+uint64\s+munmap\b/);
  assert.match(out.text, /munmap\(\(void \*\)\(uintptr_t\)x0, \(size_t\)x1\);/);
  const checked = clangSyntax(out.text, ['-Werror=int-conversion']);
  assert.equal(checked.ok, true, errorTail(checked.stderr));
});

test('postprocessWasmGeneralC Track D: skips static helper definitions when applying DWARF prototype, supports K&R signature, and resolves fileno/fork/execl without conflicting externs', () => {
  // 1) Inlined static helper before outer target function must NOT be overwritten by functionPrototype
  const rawWithHelper = [
    'typedef __UINT64_TYPE__ uint64;',
    'static int sub_22F8(uint64 a1, uint64 a2)',
    '{',
    '    return (int)(a1 + a2);',
    '}',
    'int large_jump_table(uint64 a1, uint64 a2)',
    '{',
    '    return sub_22F8(a1, a2);',
    '}',
  ].join('\n');
  const outHelper = postprocessWasmGeneralC(rawWithHelper, {
    baseAddr: 0x2274n,
    rawName: 'large_jump_table',
    functionPrototype: {
      name: 'large_jump_table',
      returnType: 'int',
      params: [{ name: 'op', type: 'int' }, { name: 'x', type: 'int' }],
    },
  });
  assert.match(outHelper.text, /^static int sub_22F8\(uint64 a1, uint64 a2\)$/m);
  assert.match(outHelper.text, /^int large_jump_table\(int op, int x\)$/m);
  const chkHelper = clangSyntaxOkHost(outHelper.text);
  assert.equal(chkHelper.ok, true, errorTail(chkHelper.stderr));

  // 2) K&R opening brace on signature line (c_emitter style) receives DWARF prototype
  const rawKR = [
    'typedef __INT32_TYPE__ int32;',
    'typedef __UINT64_TYPE__ uint64;',
    'int32 process_short(uint64 a1, uint64 a2) {',
    '  return a2 + a1;',
    '}',
  ].join('\n');
  const outKR = postprocessWasmGeneralC(rawKR, {
    baseAddr: 0x7ECn,
    rawName: 'process_short',
    functionPrototype: {
      name: 'process_short',
      returnType: 'short',
      params: [{ name: 'a', type: 'short' }, { name: 'b', type: 'short' }],
    },
  });
  assert.match(outKR.text, /^short process_short\(short a, short b\) \{$/m);
  assert.match(outKR.text, /return b \+ a;/);
  const chkKR = clangSyntaxOkHost(outKR.text);
  assert.equal(chkKR.ok, true, errorTail(chkKR.stderr));

  // 3) fileno / fork / execl emit exact headers and arities with zero conflicting externs
  const rawPosix = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_800 (__HEX_ANY_ARGS);',
    'uint64 sub_810 (__HEX_ANY_ARGS);',
    'uint64 sub_820 (__HEX_ANY_ARGS);',
    'int posix_combo(uint64 a1, uint64 a2)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x1 = a2;',
    '    uint64 x2 = 0;',
    '    x0 = sub_800(/* arguments unknown */);',
    '    x0 = sub_810(/* arguments unknown */);',
    '    x0 = a1;',
    '    x1 = a2;',
    '    x0 = sub_820(/* arguments unknown */);',
    '    return (int)x0;',
    '}',
  ].join('\n');
  const outPosix = postprocessWasmGeneralC(rawPosix, {
    baseAddr: 0x1000n,
    symbolFor: (addr) => {
      if (addr === 0x800n) return 'fileno@plt';
      if (addr === 0x810n) return 'fork@plt';
      if (addr === 0x820n) return 'execl@plt';
      return null;
    },
  });
  assert.match(outPosix.text, /^#include <stdio\.h>$/m);
  assert.match(outPosix.text, /^#include <unistd\.h>$/m);
  assert.doesNotMatch(outPosix.text, /extern\s+uint64\s+(?:fileno|fork|execl)\b/);
  assert.match(outPosix.text, /fileno\(\(FILE \*\)\(uintptr_t\)x0\)/);
  assert.match(outPosix.text, /fork\(\)/);
  assert.match(outPosix.text, /execl\(/);
  const chkPosix = clangSyntaxOkHost(outPosix.text);
  assert.equal(chkPosix.ok, true, errorTail(chkPosix.stderr));
});

test('postprocessWasmGeneralC Track D: resolves pthread_cond_wait / pthread_mutex_lock and dprintf varargs without conflicting externs', () => {
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_800 (__HEX_ANY_ARGS);',
    'uint64 sub_810 (__HEX_ANY_ARGS);',
    'uint64 sub_820 (__HEX_ANY_ARGS);',
    'int thread_io(uint64 a1, uint64 a2, uint64 a3)',
    '{',
    '    uint64 x0 = a1;',
    '    uint64 x1 = a2;',
    '    uint64 x2 = a3;',
    '    x0 = sub_800(/* arguments unknown */);',
    '    x0 = a1;',
    '    x1 = a2;',
    '    x0 = sub_810(/* arguments unknown */);',
    '    x0 = 1;',
    '    x1 = a3;',
    '    x2 = 42;',
    '    x0 = sub_820(/* arguments unknown */);',
    '    return (int)x0;',
    '}',
  ].join('\n');
  const out = postprocessWasmGeneralC(raw, {
    baseAddr: 0x1000n,
    symbolFor: (addr) => {
      if (addr === 0x800n) return 'pthread_mutex_lock@plt';
      if (addr === 0x810n) return 'pthread_cond_wait@plt';
      if (addr === 0x820n) return 'dprintf@plt';
      return null;
    },
  });
  assert.match(out.text, /^#include <pthread\.h>$/m);
  assert.match(out.text, /^#include <stdio\.h>$/m);
  assert.doesNotMatch(out.text, /extern\s+uint64\s+(?:pthread_mutex_lock|pthread_cond_wait|dprintf)\b/);
  assert.match(out.text, /pthread_mutex_lock\(/);
  assert.match(out.text, /pthread_cond_wait\(/);
  assert.match(out.text, /dprintf\(/);
  const chk = clangSyntaxOkHost(out.text);
  assert.equal(chk.ok, true, errorTail(chk.stderr));
});
