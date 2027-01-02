import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';
import { liftReexecutableText } from '../../js/decompiler/ida-style.js';
import { OP } from '../../js/ir.js';
import { buildSemanticModel } from '../../js/blocks.js';
import { abiAdapterForIr, buildIR } from '../../js/ir-core.js';
import { inferSemanticTypes, semanticSignature } from '../../js/decompiler/type-recovery.js';
import { openProduct } from '../../tools/validation/public-benchmark/product-host.mjs';

function hasAArch64Gcc() {
  try {
    execFileSync('aarch64-linux-gnu-gcc', ['--version'], { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

function parseSignature(sigLine) {
  assert.equal(typeof sigLine, 'string', `expected signature string, got ${sigLine}`);
  const m = /^(.+?)\s+([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)\)$/.exec(sigLine.trim());
  assert.ok(m, `could not parse signature: ${sigLine}`);
  const retType = m[1].trim();
  const name = m[2].trim();
  const rawParams = m[3].trim();
  const params = rawParams === '' || rawParams === 'void'
    ? []
    : rawParams.split(',').map((p) => p.trim()).filter(Boolean);
  return { retType, name, params };
}

// PR #10186: the same wrappers compiled without sibling-call optimization
// have a real BL, a frame restore and RET. Exercise the emitted C on AArch64.
async function verifyBlReturns(dir, cPath) {
  const so = path.join(dir, 'calls.so');
  execFileSync('aarch64-linux-gnu-gcc', ['-O2', '-fno-optimize-sibling-calls', '-shared', '-fPIC', '-o', so, cPath]);
  const product = await openProduct(so);
  const emitted = [];
  try {
    const page = await product.query.functions(await product.query.snapshot(), {}, { offset: 0, limit: 1000 });
    for (const [name, ret, call] of [
      ['func_tail_passthru', 'int32_t', 'memcmp'],
      ['func_tail_strlen', 'uint64_t', 'strlen'],
      ['func_duplicate', 'char*', 'strdup'],
      ['func_find', 'char*', 'strchr'],
    ]) {
      const fn = page.value.find((f) => f.name === name);
      assert.ok(fn, `compiled function ${name} not found in ELF`);
      const { value } = await product.query.decompile(await product.query.snapshot(), fn.address);
      assert.equal(value.wasmAccelerated, true);
      const sig = parseSignature(value.lines.find((l) => l.kind === 'sig').text);
      assert.equal(sig.retType, ret);
      if (call === 'memcmp') {
        assert.equal(sig.params.length, 3);
        assert.match(sig.params[0], /^(?:const )?void\s*\*\s*a1$/);
        assert.match(sig.params[1], /^(?:const )?void\s*\*\s*a2$/);
      } else {
        assert.equal(sig.params.length, call === 'strchr' ? 2 : 1);
        assert.match(sig.params[0], /^const char\s*\*\s*a1$/);
      }
      assert.match(value.pseudocode, new RegExp(`\\breturn ${call}\\(`));
      emitted.push(value.pseudocode);
    }
  } finally {
    await product.close();
  }
  // A stub can supply a full-width size_t without a multi-gigabyte buffer.
  const exe = path.join(dir, 'roundtrip');
  execFileSync('aarch64-linux-gnu-gcc', ['-std=gnu11', '-O2', '-fno-builtin', '-static', '-x', 'c', '-', '-o', exe], {
    input: `
#include <stdlib.h>
#include <string.h>
#define strlen test_length
${emitted.join('\n')}
#undef strlen
__SIZE_TYPE__ test_length(const char *s) { return *s == 'a' ? UINT64_MAX : 0; }
int main(void) {
  char a[] = "a", b[] = "b";
  char *copy = func_duplicate((const char *)a);
  if (!copy || copy == (char *)a || *copy != 'a' || copy[1]) return 1;
  free(copy);
  if (func_find((const char *)a, 'a') != (char *)a || func_find((const char *)a, 'b') != NULL) return 2;
  return func_tail_passthru(a, b, 1) >= 0 || func_tail_passthru(b, a, 1) <= 0 ||
         func_tail_passthru(a, a, 1) != 0 || func_tail_strlen(a) != UINT64_MAX || func_tail_strlen(b) != 0;
}
`,
  });
  execFileSync('qemu-aarch64', [exe]);
}

test('1. real ARM64 -O2 ELF: recovers parameter counts and non-void return types', { skip: !hasAArch64Gcc() }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arm64-sig-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cPath = path.join(dir, 'sig_cases.c');
  const soPath = path.join(dir, 'sig_cases.so');
  fs.writeFileSync(cPath, `
#include <stdlib.h>
#include <string.h>
#include <ctype.h>

char *func_duplicate(const char *s) { return strdup(s); }
char *func_find(const char *s, int c) { return strchr(s, c); }

char *func_strdup_upper(const char *s) {
  size_t n = strlen(s);
  char *out = (char *)malloc(n + 1);
  if (!out) return NULL;
  for (size_t i = 0; i < n; i++) out[i] = (char)toupper((unsigned char)s[i]);
  out[n] = 0;
  return out;
}

int func_skip_arg(int unused, int b) {
  return b * 3 + 1;
}

int func_passthru(const void *a, const void *b, size_t n) {
  return memcmp(a, b, n) == 0 ? 1 : 0;
}

int func_tail_passthru(const void *a, const void *b, size_t n) {
  return memcmp(a, b, n);
}

size_t func_tail_strlen(const char *s) {
  return strlen(s);
}

void func_tail_free(void *ptr) {
  free(ptr);
}

extern int opaque(const char *);
int func_tail_unknown(const char *s) {
  return opaque(s);
}
`);

  execFileSync('aarch64-linux-gnu-gcc', ['-O2', '-shared', '-fPIC', '-o', soPath, cPath]);
  const product = await openProduct(soPath);
  try {
    const snap = await product.query.snapshot();
    const page = await product.query.functions(snap, {}, { offset: 0, limit: 1000 });
    const expectations = [
      { name: 'func_strdup_upper', minParams: 1, maxParams: 1 },
      { name: 'func_duplicate', minParams: 1, maxParams: 1, ret: 'char*', call: 'strdup',
        declaration: 'extern char* strdup(const char*);' },
      { name: 'func_find', minParams: 2, maxParams: 2, ret: 'char*', call: 'strchr',
        declaration: 'extern char* strchr(const char*, int32_t);' },
      { name: 'func_skip_arg', minParams: 2, maxParams: 2 },
      { name: 'func_passthru', minParams: 3, maxParams: 3 },
      { name: 'func_tail_passthru', minParams: 3, maxParams: 3, ret: 'int32_t', call: 'memcmp' },
      { name: 'func_tail_strlen', minParams: 1, maxParams: 1, ret: 'uint64_t', call: 'strlen' },
    ];
    for (const exp of expectations) {
      const fn = page.value.find((f) => f.name === exp.name);
      assert.ok(fn, `compiled function ${exp.name} not found in ELF`);
      const resp = await product.query.decompile(await product.query.snapshot(), fn.address);
      const sigLine = (resp?.value?.lines || []).find((l) => l.kind === 'sig')?.text;
      const parsed = parseSignature(sigLine);
      assert.equal(parsed.name, exp.name);
      assert.notEqual(parsed.retType, 'void', `${exp.name} must have non-void return type (got: ${sigLine})`);
      assert.ok(
        parsed.params.length >= exp.minParams && parsed.params.length <= exp.maxParams,
        `${exp.name} expected ${exp.minParams}..${exp.maxParams} params, got ${parsed.params.length} (${sigLine})`,
      );
      if (exp.call) {
        // #10090: verify the actual WASM return expression as well as its ABI.
        assert.equal(resp.value.wasmAccelerated, true);
        if (exp.declaration) {
          assert.ok(resp.value.pseudocode.includes(exp.declaration), resp.value.pseudocode);
          assert.match(parsed.params[0], /^const char\s*\*\s*a1$/);
        }
        assert.equal(parsed.retType, exp.ret);
        assert.match(resp.value.pseudocode, new RegExp(`\\breturn ${exp.call}\\(`));
        assert.equal(resp.value.lossReasons.includes('dropped-tail-call'), false);
      }
    }
    // Known void and unknown results both omit a value. Only the unknown
    // prototype must still report loss of the tail-call return contract.
    for (const [name, callee, unknown] of [
      ['func_tail_free', 'free', false],
      ['func_tail_unknown', 'opaque', true],
    ]) {
      const fn = page.value.find((f) => f.name === name);
      assert.ok(fn, `compiled function ${name} not found in ELF`);
      const { value } = await product.query.decompile(await product.query.snapshot(), fn.address);
      assert.equal(value.wasmAccelerated, true);
      assert.equal(parseSignature(value.lines.find((l) => l.kind === 'sig').text).retType, 'void');
      assert.match(value.pseudocode, new RegExp(`^\\s+${callee}\\(`, 'm'));
      assert.doesNotMatch(value.pseudocode, /\breturn\s+[^;]/);
      assert.equal(value.lossReasons.includes('dropped-tail-call'), unknown);
    }
  } finally {
    await product.close();
  }
  await verifyBlReturns(dir, cPath);

  // REG-ELF-LIBC-SIGNATURES: identical instructions, PLT, symbol names
  // and version indices cannot establish the ABI of a different provider.
  const foreign = fs.readFileSync(soPath);
  const needed = foreign.indexOf('libc.so.6\0');
  assert.ok(needed >= 0);
  foreign.write('libx.so.6', needed);
  const other = path.join(dir, 'other.so');
  fs.writeFileSync(other, foreign);
  const alternate = await openProduct(other);
  try {
    const snap = await alternate.query.snapshot();
    const page = await alternate.query.functions(snap, {}, { offset: 0, limit: 1000 });
    const fn = page.value.find((f) => f.name === 'func_duplicate');
    const { value } = await alternate.query.decompile(await alternate.query.snapshot(), fn.address);
    assert.equal(value.wasmAccelerated, true);
    assert.match(value.pseudocode, /\bstrdup\(/);
    assert.doesNotMatch(value.pseudocode, /extern char\* strdup\(/);
    assert.ok(value.lossReasons.includes('dropped-tail-call'));
  } finally {
    await alternate.close();
  }
});

// REG-ELF-LIBC-SIGNATURES. A stack-protected image may depend on both
// the loader and libc, each exporting GLIBC_2.17 under a different index.
test('ARM64 versioned libc imports alongside the runtime loader', { skip: !hasAArch64Gcc() }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arm64-libc-loader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const so = path.join(dir, 'loader.so');
  execFileSync('aarch64-linux-gnu-gcc', ['-O2', '-shared', '-fPIC', '-x', 'c', '-', '-o', so], {
    input: `#include <stdint.h>
#include <string.h>
extern uintptr_t __stack_chk_guard;
uintptr_t reference_loader_stack_guard(void) { return __stack_chk_guard; }
char *duplicate(const char *s) { return strdup(s); }
`,
  });
  // Locate records in the compiler-generated fixture only. The bridge
  // validates program headers and dynamic tags even without sections.
  const elf = fs.readFileSync(so);
  const sections = Number(elf.readBigUInt64LE(40));
  const section = (type) => {
    for (let i = 0; i < elf.readUInt16LE(60); ++i) {
      const off = sections + i * elf.readUInt16LE(58);
      if (elf.readUInt32LE(off + 4) === type) return Number(elf.readBigUInt64LE(off + 24));
    }
    assert.fail(`missing section type ${type}`);
  };
  const symtab = section(11), strings = section(3), versions = section(0x6fffffff);
  const need = section(0x6ffffffe);
  const symbol = (name) => {
    const offset = elf.indexOf(name + '\0', strings) - strings;
    for (let pos = symtab; pos < strings; pos += 24) {
      if (elf.readUInt32LE(pos) === offset) return pos;
    }
    assert.fail(`missing dynamic symbol ${name}`);
  };
  const dup = symbol('strdup');
  const slot = versions + (dup - symtab) / 12;
  const guardSlot = versions + (symbol('__stack_chk_guard') - symtab) / 12;
  const baseAddr = elf.readBigUInt64LE(symbol('duplicate') + 8);
  const branch = elf.readUInt32LE(Number(baseAddr));
  assert.equal(branch >>> 26, 5);
  const target = baseAddr + BigInt((branch << 6) >> 4);
  const check = (label, mutate, verified = !mutate) => {
    const fileBytes = Buffer.from(elf);
    if (mutate) mutate(fileBytes);
    const result = wasmDecompileArm64Function({
      words: [branch], baseAddr, fileBytes, funcName: 'duplicate',
      symbolFor: (addr) => addr === target ? 'strdup' : null,
      allowHelperInlining: false,
    });
    if (verified) {
      assert.match(result.pseudocode, /extern char\* strdup\(const char\*\);/);
      assert.match(result.pseudocode, /char\* duplicate\(const char\*/);
    } else {
      assert.doesNotMatch(result.pseudocode, /extern char\* strdup\(/, label);
      assert.ok(result.lossReasons.includes('dropped-tail-call'), label);
    }
  };
  check('libc');
  // REG-ELF-PARTIAL-LOAD. Replace the stack metadata header with a
  // load that covers only part of the evidence, leaving the full load
  // in place. The fixture's read-only segment maps VA == file offset.
  const phdr = Number(elf.readBigUInt64LE(32));
  const phSize = elf.readUInt16LE(54);
  const extra = Array.from({ length: elf.readUInt16LE(56) }, (_, i) => phdr + phSize * i)
    .find(off => elf.readUInt32LE(off) === 0x6474e551);
  assert.notEqual(extra, undefined);
  const overlay = (va, delta, fileSize, memSize = fileSize, first = false) => b => {
    if (first) elf.copy(b, extra, phdr, phdr + phSize);
    const pos = first ? phdr : extra;
    b.writeUInt32LE(1, pos);
    b.writeUInt32LE(4, pos + 4);
    b.writeBigUInt64LE(BigInt(va + delta), pos + 8);
    b.writeBigUInt64LE(BigInt(va), pos + 16);
    b.writeBigUInt64LE(BigInt(fileSize), pos + 32);
    b.writeBigUInt64LE(BigInt(memSize), pos + 40);
    b.writeBigUInt64LE(1n, pos + 48);
  };
  const aux = need + (elf.readUInt16LE(need + 22) === elf.readUInt16LE(slot) ? 16 : 48);
  check('identical Vernaux mapping', overlay(aux, 0, 16), true);
  check('partial Vernaux alias', overlay(aux, 16, 16));
  check('partial alias first', overlay(aux + 6, 16, 2, 2, true));
  check('Vernaux BSS only', overlay(aux, 0, 0, 16));
  check('Vernaux BSS suffix', overlay(aux, 0, 15, 16));
  check('VERSYM byte alias', overlay(slot + 1, 2, 1));
  check('symbol visibility alias', overlay(dup + 5, 8, 1));
  // ELF names are byte strings. A UTF-8 BOM is part of the name, even
  // though a default TextDecoder silently discards it. Use the spare
  // exported helper name as string storage without moving any tables.
  const spare = elf.readUInt32LE(symbol('reference_loader_stack_guard'));
  const writePrefixed = (b, name) => b.write('\uFEFF' + name + '\0', strings + spare);
  check('BOM on libc SONAME', b => {
    writePrefixed(b, 'libc.so.6');
    const libc = elf.indexOf('libc.so.6\0', strings) - strings;
    for (let off = section(6); elf.readBigUInt64LE(off) !== 0n; off += 16) {
      if (elf.readBigUInt64LE(off) === 1n && elf.readBigUInt64LE(off + 8) === BigInt(libc))
        b.writeBigUInt64LE(BigInt(spare), off + 8);
    }
    for (const off of [need + 4, need + 36]) {
      if (elf.readUInt32LE(off) === libc) b.writeUInt32LE(spare, off);
    }
  });
  check('BOM on version', b => {
    writePrefixed(b, 'GLIBC_2.17');
    for (const off of [need + 24, need + 56]) b.writeUInt32LE(spare, off);
  });
  check('BOM on symbol', b => {
    writePrefixed(b, 'strdup');
    b.writeUInt32LE(spare, dup);
  });
  check('wrong provider index', b => b.writeUInt16LE(elf.readUInt16LE(guardSlot), slot));
  check('unversioned', b => b.writeUInt16LE(1, slot));
  check('weak import', b => b.writeUInt8(0x22, dup + 4));
  check('nonzero symbol value', b => b.writeBigUInt64LE(baseAddr, dup + 8));
  check('local definition', b => b.writeUInt16LE(1, dup + 6));
  check('nondefault visibility', b => b.writeUInt8(2, dup + 5));
  check('foreign provider', b => b.write('xx', elf.indexOf('ld-linux-aarch64.so.1\0')));
  check('duplicate providers', b => b.writeUInt32LE(elf.readUInt32LE(need + 4), need + 36));
  check('duplicate indices', b => b.writeUInt16LE(elf.readUInt16LE(need + 22), need + 54));
  check('broken chain', b => b.writeUInt32LE(0, need + 12));
  check('weak version', b => b.writeUInt16LE(2, need + 20));
  check('wrong version hash', b => b.writeUInt32LE(0, need + 16));
});

test('#10090: a strlen name alone cannot prove a tail return', () => {
  const result = wasmDecompileArm64Function({
    words: [0x14000040], // b 0x1100
    baseAddr: 0x1000n,
    funcName: 'unverified',
    symbolFor: (addr) => addr === 0x1100n ? 'strlen' : null,
    allowHelperInlining: false,
  });
  assert.match(result.pseudocode, /void unverified\(/);
  assert.match(result.pseudocode, /^\s+strlen\(/m);
  assert.ok(result.lossReasons.includes('dropped-tail-call'));
});

test('#10186: user labels without call prototypes cannot establish tail returns', () => {
  for (const name of ['strlen', 'j_strlen', 'memcmp', 'malloc', 'free', 'cabs', 'strdup', 'strchr']) {
    const result = wasmDecompileArm64Function({
      words: [0x14000040], // b 0x1100
      baseAddr: 0x1000n,
      funcName: 'renamed_target',
      userOverlayOpts: { notes: { names: new Map([[0x1100n, name]]) } },
      allowHelperInlining: false,
    });
    assert.match(result.pseudocode, /void renamed_target\(/);
    assert.match(result.pseudocode, new RegExp(`^\\s+${name}\\(`, 'm'));
    assert.doesNotMatch(result.pseudocode, /\breturn\s+[^;]/);
    assert.ok(result.lossReasons.includes('dropped-tail-call'), name);
  }
});

test('2. abiAdapterForIr WeakMap: recovers ABI when opts.abiAdapter is null, respects explicit unsupported adapter', () => {
  // Minimal ARM64 function model: add w0, w1, #1 ; ret (skipping x0, using x1)
  const base = 0x10000n;
  const rows = [
    { row: 0, address: base, mn: 'add', ops: 'w0, w1, #0x1' },
    { row: 1, address: base + 4n, mn: 'ret', ops: '' },
  ];
  const model = buildSemanticModel(rows, {
    startRow: 0,
    endRow: 1,
    rowOfAddress: (addr) => {
      const d = BigInt(addr) - base;
      return d >= 0n && d < 8n && d % 4n === 0n ? Number(d / 4n) : null;
    },
    addrOfRow: (row) => rows[row]?.address ?? null,
    symbolFor: () => null,
  });
  const ir = buildIR(model);
  assert.ok(ir, 'buildIR returned null');
  assert.equal(ir.compat?.projection, 'semantic-ir-v2-to-v1');
  assert.equal(Object.hasOwn(ir, 'abiAdapter'), false, 'must not mutate public ir object with abiAdapter property');

  const adapter = abiAdapterForIr(ir);
  assert.ok(adapter && adapter.supported === true, 'abiAdapterForIr should expose canonical AAPCS64 adapter');

  // Default null abiAdapter (as passed by semantic-core.js) falls back to abiAdapterForIr(ir)
  const recovered = inferSemanticTypes(ir, model, { abiAdapter: null });
  assert.equal(recovered.args.length, 2, `expected 2 args (x0 gap-filled, x1 used), got ${JSON.stringify(recovered.args.map((a) => a.reg))}`);
  assert.equal(recovered.args[0].reg, 'x0');
  assert.equal(recovered.args[0].index, 0);
  assert.equal(recovered.args[1].reg, 'x1');
  assert.equal(recovered.args[1].index, 1);
  assert.notEqual(recovered.ret.type, 'void');

  // Explicit unsupported adapter must NOT be overridden by abiAdapterForIr(ir)
  const unsupported = inferSemanticTypes(ir, model, { abiAdapter: { supported: false } });
  assert.equal(unsupported.args.length, 0, 'explicit supported:false abiAdapter must be respected');
});

test('3. type-recovery: FP positional gaps, incoming x0 return, tail-call return, and FP-over-helper-call return', () => {
  // 3a. FP positional gap: d1 used, d0 unused -> fills d0 before d1
  const d1 = { id: 1, reg: 'd1', bits: 64, uses: [] };
  const faddDst = { id: 2, reg: 'd0', bits: 64, uses: [] };
  const fadd = { id: 'i_fadd', row: 1, block: 0, op: OP.BIN, sub: 'fadd', dst: faddDst, args: [{ value: d1 }, { value: d1 }] };
  faddDst.def = fadd;
  d1.uses.push(fadd);
  const retFp = { id: 'i_ret_fp', row: 2, block: 0, op: OP.RET, args: [] };
  const irFpGap = {
    blocks: [{ id: 0, idom: -1 }],
    idom: [-1],
    values: [d1, faddDst],
    args: new Map([['d1', d1]]),
    instructions: [fadd, retFp],
  };
  const recFpGap = inferSemanticTypes(irFpGap, {});
  assert.equal(recFpGap.args.length, 2, 'FP positional gap d0 must be filled when d1 is used');
  assert.equal(recFpGap.args[0].reg, 'd0');
  assert.equal(recFpGap.args[1].reg, 'd1');
  assert.equal(recFpGap.ret.type, 'double');

  // 3b. Stale helper call (malloc -> x0) before FP computation (fmul -> d0) -> prefers double return
  const nArg = { id: 10, reg: 'x0', bits: 64, uses: [] };
  const scaleArg = { id: 11, reg: 'd0', bits: 64, uses: [] };
  const mallocDst = { id: 12, reg: 'x0', bits: 64, uses: [] };
  const fmulDst = { id: 13, reg: 'd0', bits: 64, uses: [] };
  const callMalloc = { id: 'c_malloc', row: 1, block: 0, op: OP.CALL, dst: mallocDst, extra: { name: 'malloc' }, args: [{ value: nArg }] };
  mallocDst.def = callMalloc;
  nArg.uses.push(callMalloc);
  const fmul = { id: 'i_fmul', row: 2, block: 0, op: OP.BIN, sub: 'fmul', dst: fmulDst, args: [{ value: scaleArg }, { value: scaleArg }] };
  fmulDst.def = fmul;
  scaleArg.uses.push(fmul);
  const retAfterHelper = { id: 'i_ret_h', row: 3, block: 0, op: OP.RET, args: [{ value: mallocDst }] };
  const irHelperFp = {
    blocks: [{ id: 0, idom: -1 }],
    idom: [-1],
    values: [nArg, scaleArg, mallocDst, fmulDst],
    args: new Map([['x0', nArg], ['d0', scaleArg]]),
    instructions: [callMalloc, fmul, retAfterHelper],
  };
  const recHelperFp = inferSemanticTypes(irHelperFp, {});
  assert.equal(recHelperFp.ret.type, 'double', 'latest d0 definition must win over stale malloc x0');

  // 3c. Tail-call return inference (no OP.RET): b strlen -> uint64, b free -> void
  const tailStrlen = { id: 't_strlen', row: 0, block: 0, op: OP.BR, extra: { name: 'strlen' }, args: [] };
  const recTailStrlen = inferSemanticTypes({
    blocks: [{ id: 0, index: 0, succ: [], insts: [tailStrlen] }],
    idom: [-1],
    values: [],
    args: new Map(),
    instructions: [tailStrlen],
  }, {});
  assert.equal(recTailStrlen.args.length, 1);
  assert.equal(recTailStrlen.ret.type, 'uint64');
  // #10090: the manual JS path specializes strlen's incoming pointer using
  // CONST_CHAR_PTR_PARAMS. A generic void * here would lose the pointee type.
  assert.equal(recTailStrlen.args[0].reg, 'x0');
  assert.equal(recTailStrlen.args[0].type, 'const char *');
  assert.deepEqual(recTailStrlen.args[0].why, ['pass-through argument to strlen']);
  assert.equal(semanticSignature('tail_strlen', recTailStrlen), 'uint64 tail_strlen(const char * a1)');

  const tailFree = { id: 't_free', row: 0, block: 0, op: OP.BR, extra: { name: 'free' }, args: [] };
  const recTailFree = inferSemanticTypes({
    blocks: [{ id: 0, index: 0, succ: [], insts: [tailFree] }],
    idom: [-1],
    values: [],
    args: new Map(),
    instructions: [tailFree],
  }, {});
  assert.equal(recTailFree.args.length, 1);
  assert.equal(recTailFree.ret.type, 'void');
  assert.equal(semanticSignature('tail_free', recTailFree), 'void tail_free(void * a1)');

  // 3d. Incoming x0 returned unmodified after being read
  const inX0 = { id: 30, reg: 'x0', bits: 64, uses: [] };
  const cmp = { id: 'i_cmp', row: 1, block: 0, op: OP.CMP, sub: 'cmp', args: [{ value: inX0 }] };
  inX0.uses.push(cmp);
  const retIn = { id: 'i_ret_in', row: 2, block: 0, op: OP.RET, args: [] };
  const recInRet = inferSemanticTypes({
    blocks: [{ id: 0, idom: -1 }],
    idom: [-1],
    values: [inX0],
    args: new Map([['x0', inX0]]),
    instructions: [cmp, retIn],
  }, {});
  assert.notEqual(recInRet.ret.type, 'void', 'incoming x0 read and returned unmodified must not be void');
});

// REG-GP-RETURN-SIGN: infer the carrier interpretation from actual return
// evidence rather than guessing sign from register width. The signature
// remains width-exact, and mixed signed/unsigned exits retain the old fallback.
test('REG-GP-RETURN-SIGN: scalar division and sign extension carry return sign evidence', () => {
  const cases = [
    ['sdiv32', [0x1ac10c00, 0xd65f03c0], 'int32_t'],
    ['udiv32', [0x1ac10800, 0xd65f03c0], 'uint32_t'],
    ['sdiv64', [0x9ac10c00, 0xd65f03c0], 'int64_t'],
    ['udiv64', [0x9ac10800, 0xd65f03c0], 'uint64_t'],
    ['sxtb32', [0x0b010000, 0x13001c00, 0xd65f03c0], 'int32_t'],
    ['sxth32', [0x0b010000, 0x13003c00, 0xd65f03c0], 'int32_t'],
    // Neither width alone, nor the presence of one signed operation is proof.
    ['add32', [0x0b010000, 0xd65f03c0], 'uint32_t'],
    ['add64', [0x8b010000, 0xd65f03c0], 'int64_t'],
    ['mixed32', [0x34000060, 0x1ac10c00, 0xd65f03c0, 0x1ac10800, 0xd65f03c0], 'uint32_t'],
  ];
  for (const [name, words, expected] of cases) {
    const result = wasmDecompileArm64Function({ words, baseAddr: 0x1000n, funcName: name,
      engineOnly: true, allowHelperInlining: false });
    assert.equal(result.completeness, 'complete', name);
    assert.deepEqual(result.lossReasons, [], name);
    const signature = result.pseudocode.split('\n').find(line => line.includes(name + '('));
    assert.equal(parseSignature(signature.trim()).retType, expected, name);
  }
});

test('REG-GP-RETURN-SIGN: declared signed and unsigned return contracts override the same signed division', () => {
  // The very same machine operation can serve either declaration; a caller
  // observing the promoted C result distinguishes -1 from 4294967295.
  for (const expected of ['int32_t', 'uint32_t']) {
    const name = 'explicit_sign';
    const result = wasmDecompileArm64Function({
      words: [0x1ac10c00, 0xd65f03c0], baseAddr: 0x1000n, funcName: name,
      autoWasm: true, engineOnly: true, allowHelperInlining: false,
      userOverlayOpts: { functionPrototype: { name, returnType: expected, params: [
        { name: 'a1', type: 'int32_t' }, { name: 'a2', type: 'int32_t' },
      ] } },
    });
    assert.equal(result.completeness, 'complete');
    assert.deepEqual(result.lossReasons, []);
    assert.equal(parseSignature(result.pseudocode.split('\n').find(line => line.includes(name + '('))).retType, expected);
  }
});


// REG-GP-RETURN-SIGN: independently compiled GCC 14.2 AArch64 -O0 scalar
// functions, b==0 (or signed MIN/-1) ? a : a/b or a%b. The compiler
// reloads the same unmodified stack slot across disjoint exits. This is
// distinct from the load after an intervening store and from a-q*c.
test('REG-GP-RETURN-SIGN: matching memory SSA versions retain guarded quotient/remainder evidence', () => {
  const cases = [
    ['sdiv_guarded', [0xd10043ff, 0xb9000fe0, 0xb9000be1, 0xb9400be0, 0x7100001f, 0x54000180, 0xb9400fe1, 0x52b00000, 0x6b00003f, 0x54000081, 0xb9400be0, 0x3100041f, 0x540000a0, 0xb9400fe1, 0xb9400be0, 0x1ac00c20, 0x14000002, 0xb9400fe0, 0x910043ff, 0xd65f03c0], 'int32_t'],
    ['udiv_guarded', [0xd10043ff, 0xf90007e0, 0xf90003e1, 0xf94003e0, 0xf100001f, 0x540000a0, 0xf94007e1, 0xf94003e0, 0x9ac00820, 0x14000002, 0xf94007e0, 0x910043ff, 0xd65f03c0], 'uint64_t'],
    ['srem_guarded', [0xd10043ff, 0xb9000fe0, 0xb9000be1, 0xb9400be0, 0x7100001f, 0x540001e0, 0xb9400fe1, 0x52b00000, 0x6b00003f, 0x54000081, 0xb9400be0, 0x3100041f, 0x54000100, 0xb9400fe0, 0xb9400be1, 0x1ac10c02, 0xb9400be1, 0x1b017c41, 0x4b010000, 0x14000002, 0xb9400fe0, 0x910043ff, 0xd65f03c0], 'int32_t'],
    ['urem_guarded', [0xd10043ff, 0xf90007e0, 0xf90003e1, 0xf94003e0, 0xf100001f, 0x54000100, 0xf94007e0, 0xf94003e1, 0x9ac10802, 0xf94003e1, 0x9b017c41, 0xcb010000, 0x14000002, 0xf94007e0, 0x910043ff, 0xd65f03c0], 'uint64_t'],
    ['changed_slot', [0xd10043ff, 0xb9000fe0, 0xb9000be1, 0xb9400fe0, 0xb9400be1, 0x34000061, 0x1ac10c00, 0x14000003, 0xb9000fe2, 0xb9400fe0, 0x910043ff, 0xd65f03c0], 'uint32_t'],
    ['mismatched_product', [0x1ac10c03, 0x1b027c63, 0x4b030000, 0xd65f03c0], 'uint32_t'],
  ];
  for (const [name, words, expected] of cases) {
    const result = wasmDecompileArm64Function({ words, baseAddr: 0x1000n, funcName: name,
      engineOnly: true, allowHelperInlining: false });
    assert.equal(result.completeness, 'complete', name);
    assert.deepEqual(result.lossReasons, [], name);
    const signature = result.pseudocode.split('\n').find(line => line.includes(name + '('));
    const parsed = parseSignature(signature.trim());
    assert.equal(parsed.retType, expected, name);
    if (name === 'sdiv_guarded' || name === 'srem_guarded')
      assert.deepEqual(parsed.params.map(p => p.split(/\s+/)[0]), ['int32_t', 'int32_t'], name);
    if (name === 'udiv_guarded' || name === 'urem_guarded')
      assert.deepEqual(parsed.params.map(p => p.split(/\s+/)[0]), ['uint64_t', 'uint64_t'], name);
  }
});


// A raw stack slot is not a signed declaration when later operations disagree
// or an overlapping store replaces part of the incoming value.
test('REG-GP-SPILL-SIGN: mixed sign and overwritten input do not seed signed entry types', () => {
  const cases = [
    ['mixed_spill', [0xd10043ff, 0xb9000fe0, 0xb9000be1, 0xb9400fe0, 0xb9400be1, 0x34000062, 0x1ac10c00, 0x14000002, 0x1ac10800, 0x910043ff, 0xd65f03c0], ['uint32_t', 'uint32_t']],
    ['overlapping_spill', [0xd10043ff, 0xb9000fe0, 0xb9000be1, 0x390037e2, 0xb9400fe0, 0xb9400be1, 0x1ac10c00, 0x910043ff, 0xd65f03c0], ['uint32_t', 'int32_t']],
  ];
  for (const [name, words, expected] of cases) {
    const result = wasmDecompileArm64Function({ words, baseAddr: 0x1000n, funcName: name,
      engineOnly: true, allowHelperInlining: false });
    assert.equal(result.completeness, 'complete', name);
    assert.deepEqual(result.lossReasons, [], name);
    const signature = result.pseudocode.split('\n').find(line => line.includes(name + '('));
    const parsed = parseSignature(signature.trim());
    assert.deepEqual(parsed.params.slice(0, 2).map(p => p.split(/\s+/)[0]), expected, name);
  }
});


// REG-SIGN-PROMOTE-WRAP: the inferred signed parameter must not retype an
// unsigned raw stack carrier used by CMN Wn,#1. The subsequent equality
// cannot undo overflow. Exercise both the native and JS style paths through
// compilation and independent signed division/remainder boundary oracles.
test('REG-SIGN-PROMOTE-WRAP: generated C preserves the modulo guard after type inference', (t) => {
  const cases = [
    ['quotient_check', [0xd10043ff, 0xb9000fe0, 0xb9000be1, 0xb9400be0, 0x7100001f, 0x54000180, 0xb9400fe1, 0x52b00000, 0x6b00003f, 0x54000081, 0xb9400be0, 0x3100041f, 0x540000a0, 0xb9400fe1, 0xb9400be0, 0x1ac00c20, 0x14000002, 0xb9400fe0, 0x910043ff, 0xd65f03c0]],
    ['remainder_check', [0xd10043ff, 0xb9000fe0, 0xb9000be1, 0xb9400be0, 0x7100001f, 0x540001e0, 0xb9400fe1, 0x52b00000, 0x6b00003f, 0x54000081, 0xb9400be0, 0x3100041f, 0x54000100, 0xb9400fe0, 0xb9400be1, 0x1ac10c02, 0xb9400be1, 0x1b017c41, 0x4b010000, 0x14000002, 0xb9400fe0, 0x910043ff, 0xd65f03c0]],
  ];
  const raw = cases.map(([name, words]) => {
    const result = wasmDecompileArm64Function({words, baseAddr:0x1000n, funcName:name,
      engineOnly:true, allowHelperInlining:false});
    assert.equal(result.completeness, 'complete', name);
    return result.pseudocode;
  });
  const wrapExprs = [
    ['wrap_add', 'return (int32_t)(x + 1);'],
    ['wrap_sub', 'return (int32_t)(x - 1);'],
    ['wrap_mul', 'return (int32_t)(x * 3);'],
    ['wrap_shift', 'return (int32_t)(x << 1);'],
    ['wrap_neg', 'return (int32_t)(-x);'],
    ['wrap_inc', 'x++;\n    return (int32_t)x;'],
    ['wrap_compound', 'x -= 1;\n    return (int32_t)x;'],
  ];
  for (const [name, expr] of wrapExprs) raw.push(`#include <stdint.h>
int32_t ${name}(int32_t a1)
{
    uint32_t x;
    x = a1;
    if ((int32_t)x == 0) {
        return (int32_t)x;
    }
    ${expr}
}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-sign-wrap-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  for (const [mode, options] of [['native', {autoWasm:true}], ['js', {_engine:'js',useWasm:false}]]) {
    const bodies = raw.map(code => liftReexecutableText(code, options).code);
    const source = bodies.join('\n') + `
#include <stdint.h>
#include <limits.h>
int main(void) {
    int32_t edges[]={INT32_MIN,INT32_MIN+1,-100,-3,-2,-1,0,1,2,3,100,INT32_MAX-1,INT32_MAX};
    for (unsigned i=0;i<sizeof(edges)/sizeof(*edges);i++)
      for (unsigned j=0;j<sizeof(edges)/sizeof(*edges);j++) {
        int32_t a=edges[i], b=edges[j];
        int invalid = b==0 || (a==INT32_MIN && b==-1);
        int32_t q=invalid?a:a/b, r=invalid?a:a%b;
        if (quotient_check(a,b)!=q || remainder_check(a,b)!=r) return 1;
      }
    for (unsigned i=0;i<sizeof(edges)/sizeof(*edges);i++) {
        int32_t a=edges[i];
        uint32_t x=(uint32_t)a;
        if ((uint32_t)wrap_add(a)!=(x?x+1u:0u) ||
            (uint32_t)wrap_sub(a)!=(x?x-1u:0u) ||
            (uint32_t)wrap_mul(a)!=x*3u ||
            (uint32_t)wrap_shift(a)!=(x<<1u) ||
            (uint32_t)wrap_neg(a)!=0u-x ||
            (uint32_t)wrap_inc(a)!=(x?x+1u:0u) ||
            (uint32_t)wrap_compound(a)!=(x?x-1u:0u)) return 2;
    }
    return 0;
}
`;
    for (const opt of ['-O0', '-O2']) {
      const exe = path.join(dir, mode + opt);
      execFileSync(process.env.CC || 'cc', ['-std=gnu11', opt, '-fsanitize=undefined',
        '-fno-sanitize-recover=undefined', '-x', 'c', '-', '-o', exe], {input:source});
      execFileSync(exe, []);
    }
  }
});
// REG-ELF-NORETURN-DECL: a terminal canary failure is not a missing
// return. A user-supplied label alone cannot authorize the attribute.
test('verified glibc stack failure gets a nonreturning C declaration', { skip: !hasAArch64Gcc() }, async t => {
  const { closeFunctionOutput } = await import('../../js/decompiler/c-output-closure.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-decl-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const so = path.join(dir, 'guard.so');
  execFileSync('aarch64-linux-gnu-gcc', ['-O2','-shared','-fPIC','-x','c','-','-o',so], {
    input:'extern void __stack_chk_fail(void); void guard(void) { __stack_chk_fail(); }',
  });
  const fileBytes = fs.readFileSync(so);
  const text = execFileSync('aarch64-linux-gnu-objdump', ['-d',so], {encoding:'utf8'});
  const target = BigInt('0x' + /([0-9a-f]+) <__stack_chk_fail@plt>:/.exec(text)[1]);
  const emit = (to, bytes = fileBytes) => closeFunctionOutput({
    lines:['int check(int a)', '{', 'if (a) return 1;', 'stack_chk_fail();', '}'].map((text,row) =>
      ({text,row,kind:row === 0 ? 'sig' : row === 1 || row === 4 ? 'ctrl' : 'stmt',indent:0})),
    ir:{instructions:[{op:'call', row:3, extra:{target:to,indirect:false}}]},
  }, {fileBytes:bytes}).pseudocode;
  const code = emit(target);
  assert.match(code, /_Noreturn void __stack_chk_fail\(void\);/);
  assert.doesNotMatch(emit(target + 4n), /_Noreturn/);
  const changed = Buffer.from(fileBytes);
  changed[changed.indexOf('__stack_chk_fail\0')] = 65;
  assert.doesNotMatch(emit(target,changed), /_Noreturn/);
  execFileSync(process.env.CC || 'cc', ['-std=gnu11','-Werror=return-type','-x','c','-','-c','-o',path.join(dir,'guard.o')], {input:code});
});

// REG-ELF-FP-PARSE. Verify the actual ELF registration and WASM boundary.
test('verified glibc floating converters take pointers and return in S0 or D0', { skip: !hasAArch64Gcc() }, async t => {
  const { extractElfFunctions } = await import('../../tools/decompiler/corpus/build-corpus.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-import-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'parse.so');
  execFileSync('aarch64-linux-gnu-gcc', ['-O1','-shared','-fPIC','-fno-builtin','-fno-optimize-sibling-calls','-x','c','-','-o',file], {
    input: `extern double atof(const char *), strtod(const char *, char **); extern float strtof(const char *, char **);
      double use_atof(const char *s) { return atof(s); }
      double use_strtod(const char *s, char **e) { return strtod(s,e); }
      float use_strtof(const char *s, char **e) { return strtof(s,e); }`,
  });
  const bytes = fs.readFileSync(file);
  const wrong = Buffer.from(bytes);
  const offset = wrong.indexOf('libc.so.6\0');
  assert.ok(offset >= 0);
  wrong.write('libx.so.6', offset);
  const functions = extractElfFunctions(bytes, 'parse');
  const text = execFileSync('aarch64-linux-gnu-objdump', ['-d',file], {encoding:'utf8'});
  const names = new Map(Array.from(text.matchAll(/([0-9a-f]+) <(atof|strtof|strtod)@plt>:/g),
    ([,addr,name]) => [BigInt('0x' + addr), name]));
  assert.equal(names.size, 3);
  for (const name of names.values()) {
    const fn = functions.find(f => f.name === 'use_' + name);
    const emit = fileBytes => wasmDecompileArm64Function({
      words:Uint32Array.from(fn.words_hex, Number), baseAddr:BigInt(fn.base), funcName:fn.name, fileBytes,
      symbolFor:addr => names.get(addr) ?? null, allowHelperInlining:false,
    }).pseudocode;
    const signature = 'extern ' + (name === 'strtof' ? 'float' : 'double') + ' ' + name +
      (name === 'atof' ? '(const char*);' : '(const char*, char**);');
    const verified = emit(bytes);
    assert.ok(verified.includes(signature), verified);
    assert.ok(!emit(wrong).includes(signature));
  }
});

// REG-SPLIT-SAVE. The bridge carries verified libc imports through the
// same context as user labels. Only the versioned PLT entry qualifies.
test('ARM64 private saves around verified frame writes by strtol and memset', { skip: !hasAArch64Gcc() }, async t => {
  const { extractElfFunctions } = await import('../../tools/decompiler/corpus/build-corpus.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arm64-frame-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'frame.so');
  execFileSync('aarch64-linux-gnu-gcc', ['-O1','-shared','-fPIC','-fno-builtin','-fno-stack-protector','-x','c','-','-o',file], {
    input: `extern long strtol(const char *, char **, int);
      extern void *memset(void *, int, __SIZE_TYPE__);
      long parse(const char *s) {
        char *end;
        long n = strtol(s, &end, 10);
        return n + (*end == 0);
      }
      int fill(int n) {
        unsigned char t[64];
        memset(t, n, sizeof(t));
        return t[0];
      }`,
  });
  const bytes = fs.readFileSync(file);
  const functions = extractElfFunctions(bytes, 'frame');
  const dis = execFileSync('aarch64-linux-gnu-objdump', ['-d',file], {encoding:'utf8'});
  const wrong = Buffer.from(bytes);
  const offset = wrong.indexOf('libc.so.6\0');
  assert.ok(offset >= 0);
  wrong.write('libx.so.6', offset);
  for (const [caller, name, signature, call] of [
    ['parse', 'strtol', /extern int64_t strtol\(const char\*, char\*\*, int32_t\);/, / = strtol\(/],
    ['fill', 'memset', /extern void\* memset\(void\*, int32_t, __SIZE_TYPE__\);/, /^ +memset\(.*64\);/m],
  ]) {
    const fn = functions.find(f => f.name === caller);
    const target = BigInt('0x' + new RegExp('([0-9a-f]+) <' + name + '@plt>:').exec(dis)[1]);
    const emit = (fileBytes, userOverlayOpts) => wasmDecompileArm64Function({
      words:Uint32Array.from(fn.words_hex, Number), baseAddr:BigInt(fn.base), funcName:fn.name,
      fileBytes, symbolFor:addr => addr === target ? name : null, allowHelperInlining:false, userOverlayOpts,
    }).pseudocode;
    const text = emit(bytes);
    assert.match(text, signature);
    assert.match(text, call);
    assert.doesNotMatch(text, /__hex_(?:entry_register|save_entry_registers)|\bin_x\d+/);
    for (const other of [emit(wrong), emit(bytes, {notes:{names:new Map([[target,name]])}})]) {
      assert.doesNotMatch(other, signature);
      assert.match(other, /__hex_(?:entry_register|save_entry_registers)/);
    }
  }
});

// REG-ELF-MATH-PROVIDER. Both libm and libc can require GLIBC_2.17.
// The provider-specific version slot, not the version string, identifies atof.
test('ARM64 libc conversion remains certified beside libm, never by libm', { skip: !hasAArch64Gcc() }, async t => {
  const { extractElfFunctions } = await import('../../tools/decompiler/corpus/build-corpus.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arm64-math-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'math.so');
  execFileSync('aarch64-linux-gnu-gcc', ['-O1','-shared','-fPIC','-fno-builtin','-fno-optimize-sibling-calls','-x','c','-','-lm','-o',file], {
    input: `extern double atof(const char *), ceil(double);
      double parse(const char *s) { return atof(s); }
      double round_up(double d) { return ceil(d); }`,
  });
  const bytes = fs.readFileSync(file);
  const fn = extractElfFunctions(bytes, 'math').find(f => f.name === 'parse');
  const dis = execFileSync('aarch64-linux-gnu-objdump', ['-d',file], {encoding:'utf8'});
  const target = BigInt('0x' + /([0-9a-f]+) <atof@plt>:/.exec(dis)[1]);
  const emit = fileBytes => wasmDecompileArm64Function({
    words:Uint32Array.from(fn.words_hex, Number), baseAddr:BigInt(fn.base), funcName:fn.name,
    fileBytes, symbolFor:addr => addr === target ? 'atof' : null, allowHelperInlining:false,
  }).pseudocode;
  const section = type => {
    for (let i = 0; i < bytes.readUInt16LE(60); ++i) {
      const off = Number(bytes.readBigUInt64LE(40)) + i * bytes.readUInt16LE(58);
      if (bytes.readUInt32LE(off + 4) === type) return Number(bytes.readBigUInt64LE(off + 24));
    }
    assert.fail('missing section ' + type);
  };
  const symtab = section(11), strings = section(3), versions = section(0x6fffffff);
  const slot = name => {
    const offset = bytes.indexOf(name + '\0', strings) - strings;
    for (let pos = symtab; pos < strings; pos += 24) {
      if (bytes.readUInt32LE(pos) === offset) return versions + (pos - symtab) / 12;
    }
    assert.fail('missing symbol ' + name);
  };
  const other = Buffer.from(bytes);
  const libm = bytes.indexOf('libm.so.6\0');
  assert.ok(libm >= 0);
  other.write('libx.so.6', libm);
  const swapped = Buffer.from(bytes);
  assert.notEqual(bytes.readUInt16LE(slot('ceil')), bytes.readUInt16LE(slot('atof')));
  swapped.writeUInt16LE(bytes.readUInt16LE(slot('ceil')), slot('atof'));
  const proto = /extern double atof\(const char\*\);/;
  assert.doesNotMatch(emit(other), proto);
  assert.doesNotMatch(emit(swapped), proto);
  assert.match(emit(bytes), proto);
});

test('REG-WASM-FRAME-INPUTS: a standalone shared writer preserves verified pointer inputs', {skip:!hasAArch64Gcc()}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-inputs-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'cursor');
  const parseDriver = [
    'int main(void) {',
    '    static const struct { char *input; int n; int expected[3]; } tests[] = {',
    '        {"",0,{0,0,0}}, {"33",1,{33,0,0}}, {"31,9",2,{31,9,0}},',
    '        {"0,-7,2147483647",3,{0,-7,2147483647}}, {"-2147483648",1,{-2147483647-1,0,0}},',
    '        {"01,24,5",3,{1,24,5}}',
    '    };',
    '    for (unsigned i=0; i<sizeof(tests)/sizeof(tests[0]); ++i) {',
    '        int n=-1; int *p=parse(tests[i].input,&n);',
    '        if (n != tests[i].n || !p) return 1;',
    '        for (int j=0; j<n; ++j) if (p[j]!=tests[i].expected[j]) return 2;',
    '    }',
    '    return 0;',
    '}',
  ].join('\n');
  // The two functions use the second argument differently. A scalar
  // used in a condition is not an output pointer.
  execFileSync('aarch64-linux-gnu-gcc', ['-O0','-fstack-protector-all','-x','c','-','-o',file], {input:`
    #include <stdlib.h>
    static int results[64];
    int *parse(char *text, int *count) {
      int n=0;
      char *p=text;
      while (*p) {
        char *end;
        int val = strtol(p, &end, 10);
        if (p != end) results[n++] = val;
        else end++;
        p=end;
      }
      *count=n;
      return results;
    }
    int *collect(char *text, int *count) {
      int n=0;
      char *p=text;
      while (*p) {
        char *end;
        int val = strtol(p, &end, 10);
        if (p != end) {
          if (*end == 44 || !*end) results[n++] = val;
        } else end++;
        p=end;
      }
      *count=n;
      return results;
    }
    int *scaled(char *text, unsigned long bias) {
      int n=0;
      char *p=text;
      while (*p) {
        char *end;
        int val = strtol(p, &end, 10);
        if (p != end && bias) results[n++] = val;
        else end++;
        p=end;
      }
      return results;
    }
    ${parseDriver}
  `});
  // Verify actual original, not only the generated text.
  execFileSync('qemu-aarch64',['-L','/usr/aarch64-linux-gnu',file]);
  const product = await openProduct(file);
  try {
    const page = await product.query.functions(await product.query.snapshot(), {}, {offset:0,limit:1000});
    for (const name of ['parse','scaled']) {
      const fn = page.value.find(f => f.name === name);
      const {value} = await product.query.decompile(await product.query.snapshot(), fn.address);
      assert.equal(value.wasmAccelerated, true);
      const c = value.pseudocode;
      assert.match(c, /shared zero-fill output/);
      const linked = await product.query.decompile(await product.query.snapshot(), fn.address, {globalDataDisplay:true});
      assert.equal(linked.value.wasmAccelerated, true);
      assert.doesNotMatch(linked.value.pseudocode, /shared zero-fill output/);
      if (name === 'parse') {
        assert.match(c, /void\* parse\(void \*a1, void \*a2\)/);
        assert.match(linked.value.pseudocode, /void\* parse\(void \*a1, void \*a2\)/);
        assert.equal(value.lines.filter(l => l.text.includes('(uintptr_t)a')).length, 2);
        // Full engine RPC clones the raw producer before the query chooses
        // its standalone display. The C used by TU callers must stay numeric.
        const {createAppAnalysisQueryAdapter} = await import('../../js/analysis/query/app-adapter.js');
        const {decompile, standalonePointerView} = await import('../../js/decompile.js');
        const {value:{model}} = await createAppAnalysisQueryAdapter(product.app)
          .functionById(await product.query.snapshot(), fn.address);
        const producerOptions = {fileBytes:fs.readFileSync(file), name,
          symbolFor:a => product.app.symbols.nameAt(a)};
        const producer = decompile(model, producerOptions);
        // #10308: the intentionally retained external compatibility view is
        // not a second product engine. The exact same input in engineOnly
        // must have no JS frame-input attestation, including after transfer.
        const strict = decompile(model, {...producerOptions, engineOnly:true});
        assert.equal(strict.engine, 'wasm');
        assert.equal(strict.ctx?.frameInputs, undefined);
        assert.equal(standalonePointerView(strict), strict);
        const strictTransfer = structuredClone(strict);
        assert.equal(standalonePointerView(strictTransfer), strictTransfer);
        assert.match(producer.pseudocode, /parse\(uint64_t a1, uint64_t a2\)/);
        // REG-FRAME-NATIVE-SPILLS. Both the scalar store and byte-frame
        // copy keep register words in the TU. Only the view casts pointers.
        assert.match(producer.pseudocode, /frame\.local_[0-9a-f]+ = a1;/);
        assert.match(producer.pseudocode, /__builtin_memcpy\([^,]+, &\(uint64_t\)\{a2\}, sizeof\(uint64_t\)\);/);
        assert.doesNotMatch(producer.pseudocode, /\(uintptr_t\)a[12]\b/);
        assert.deepEqual(producer.lines.map(l => l.text), producer.pseudocode.split('\n').map(s => s.trim()));
        // The public TU request defaults to C syntax. That preference
        // alone must not change a plain C producer's calling convention.
        const unit = await product.query.translationUnit(await product.query.snapshot(), [fn.address]);
        assert.match(unit.value.functions[0].originalPseudocode, /parse\(uint64_t a1, uint64_t a2\)/);
        assert.match(unit.value.source, /parse\(uint64_t a1, uint64_t a2\)/);
        const transfer = structuredClone(producer);
        assert.equal(standalonePointerView(transfer).pseudocode, c);
        const spill = transfer.lines.findIndex(l => l.text.endsWith(' = a1;'));
        const stale = structuredClone(transfer);
        assert.ok(stale.lines[spill].source.addresses.length);
        stale.lines[spill].source.addresses.length = 0;
        assert.equal(standalonePointerView(stale), stale);
        // Keep the raw attestation valid; malformed projected text or
        // projected-only source provenance must independently fail closed.
        const staleText = structuredClone(transfer);
        staleText.ctx.frameInputs.view.pseudocode += '\nreturn 0;';
        assert.equal(standalonePointerView(staleText),staleText);
        const staleViewSource = structuredClone(transfer);
        const projected = staleViewSource.ctx.frameInputs.view.lines[spill];
        assert.ok(projected.source.addresses.length);
        staleViewSource.ctx.frameInputs.view.lines[spill] = {...projected,
          source:{...projected.source,addresses:projected.source.addresses.slice(1)}};
        assert.deepEqual(staleViewSource.lines[spill].source.addresses,transfer.lines[spill].source.addresses);
        assert.equal(standalonePointerView(staleViewSource),staleViewSource);
        const firstView = standalonePointerView(transfer);
        firstView.lines[spill].text = 'edited';
        firstView.lines[spill].source.addresses.length = 0;
        const secondView = standalonePointerView(transfer);
        assert.match(secondView.lines[spill].text, /\(uintptr_t\)a1/);
        assert.deepEqual(secondView.lines[spill].source.addresses, producer.lines[spill].source.addresses);
        assert.equal(transfer.pseudocode, producer.pseudocode);
        const altered = {...transfer, pseudocode:transfer.pseudocode + '\n'};
        assert.equal(standalonePointerView(altered), altered);
        const edited = structuredClone(transfer);
        edited.lines.find(l => l.text.includes('parse(uint64_t')).text = 'void *changed(void)';
        assert.equal(standalonePointerView(edited) === edited, true, 'in-place edits invalidate the view');
        for (const key of ['addr','row']) {
          const shifted = structuredClone(transfer);
          shifted.lines.find(l => l.text.endsWith(' = a1;'))[key] = null;
          assert.equal(standalonePointerView(shifted) === shifted, true, 'stale ' + key);
        }
        // REG-FRAME-INPUT-RPC. Cloning the output alone misses lost call
        // names on the way into the worker. Run the real worker and query.
        const {getSharedEngineClient, disposeSharedEngineClient, setMainThreadWasmGuard, isMainThreadWasmGuardEnabled} =
          await import('../../js/platform/engine-worker-client.js');
        const client = getSharedEngineClient();
        const module = await WebAssembly.compile(fs.readFileSync(new URL('../../wasm/hex_engine.wasm', import.meta.url)));
        const prev = isMainThreadWasmGuardEnabled();
        setMainThreadWasmGuard(true);
        try {
          assert.equal((await client.initWasm({module})).ok, true);
          for (const globalDataDisplay of [false,true]) {
            const r = await product.query.decompile(await product.query.snapshot(), fn.address,
              {globalDataDisplay, fileBytes:fs.readFileSync(file)});
            assert.equal(r.value?.wasmAccelerated, true, 'worker must preserve direct call names');
            assert.match(r.value.pseudocode, /void\* parse\(void \*a1, void \*a2\)/);
            assert.equal('ctx' in r.value, false);
          }
        } finally {
          setMainThreadWasmGuard(prev);
          await disposeSharedEngineClient();
        }
        // Same independent count/value oracle as the original program,
        // including empty input and signed integer boundaries.
        for (const opt of ['-O0','-O2']) {
          const executable = file + opt + '.out';
          execFileSync('aarch64-linux-gnu-gcc', [opt,'-Werror=int-conversion','-Werror=return-type','-x','c','-','-o',executable],
            {input:c+'\n'+parseDriver});
          execFileSync('qemu-aarch64',['-L','/usr/aarch64-linux-gnu',executable]);
        }
      } else {
        assert.match(linked.value.pseudocode, /void\* scaled\([^,]+, uint64_t a2\)/);
        assert.match(c, /void\* scaled\([^,]+, uint64_t a2\)/);
      }
    }
    // With a conditional append there is no grouped struct store.
    // The display printer separates the base type and pointer star.
    const collect = page.value.find(f => f.name === 'collect');
    const result = await product.query.decompile(await product.query.snapshot(), collect.address, {globalDataDisplay:true});
    assert.equal(result.value.wasmAccelerated, true);
    assert.match(result.value.pseudocode, /void\* collect\(void \*a1, void \*a2\)/);
    assert.equal(result.value.lines.filter(l => l.text.includes('(uintptr_t)a')).length, 2);
    // The standalone compatibility producer has no native standalone
    // packaging result for this fixture. Its already-supported manual view
    // now uses only the same exact input's complete native linked result.
    // Count real native render invocations, not a mixed bridge metric that
    // also includes unrelated BSS-size and display-string lookups.
    const {createAppAnalysisQueryAdapter} = await import('../../js/analysis/query/app-adapter.js');
    const {decompile, standalonePointerView} = await import('../../js/decompile.js');
    const {resetHexEngineForTest} = await import('../../js/core/hex-engine-wasm.js');
    const {value:{model}} = await createAppAnalysisQueryAdapter(product.app)
      .functionById(await product.query.snapshot(),collect.address);
    const options = {name:'collect',fileBytes:fs.readFileSync(file),
      symbolFor:a=>product.app.symbols.nameAt(a)};
    const nativeCalls = [];
    const Native = WebAssembly.Instance;
    const wrapper = t.mock.method(WebAssembly,'Instance',function(module,imports) {
      const ex = new Native(module,imports).exports;
      const exports = {...ex};
      for (const key of ['hex_engine_decompile_arm64','hex_engine_decompile_arm64_elf_display']) {
        if (typeof ex[key] === 'function') exports[key] = (...args) => {
          nativeCalls.push(key);
          return ex[key](...args);
        };
      }
      return {exports};
    });
    resetHexEngineForTest();
    try {
      const raw = decompile(model,options);
      assert.equal(raw.engine,'js');
      assert.match(raw.pseudocode,/uint64 collect\(uint64 a1, uint64 a2\)/);
      assert.equal(nativeCalls.length,2,'one rejected standalone render plus at most one linked native authority render');
      const view = standalonePointerView(raw);
      assert.match(view.pseudocode,/void \*collect\(void \*a1, void \*a2\)/);
      assert.equal(standalonePointerView(structuredClone(raw)).pseudocode,view.pseudocode);
      assert.match(raw.pseudocode,/uint64 collect\(uint64 a1, uint64 a2\)/);
      const noAuthority = decompile(model,{...options,_engine:'js'});
      assert.equal(standalonePointerView(noAuthority),noAuthority);
      assert.equal(noAuthority.ctx?.frameInputs,undefined);
      assert.equal(nativeCalls.length,2,'explicit JS-only request cannot obtain a new native proof');
      for (const bad of [null,{}, {lines:[],pseudocode:'bad',signature:'bad'}]) {
        const stale = structuredClone(raw);
        stale.ctx.frameInputs.view = bad;
        assert.equal(standalonePointerView(stale),stale,'invalid view cannot publish or throw');
      }
    } finally {
      wrapper.mock.restore();
      resetHexEngineForTest();
    }
  } finally { await product.close(); }
});

// The old handcrafted direct/index graph predicates now use native machine
// authority. These functions are source-known, compiled here, and their
// original and emitted C execute the same bit/side-effect oracle.
test('REG-NATIVE-POINTER-ORACLE: direct and indexed native roles preserve numerical output', {skip:!hasAArch64Gcc()}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-pointer-oracle-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const code = [
    '#include <stdint.h>',
    'static unsigned char bytes[64];',
    '__attribute__((noinline)) unsigned char *direct(const unsigned char *src, unsigned *out) {',
    '    unsigned v=*src; bytes[0]=(unsigned char)v; *out=v; return bytes;',
    '}',
    '__attribute__((noinline)) unsigned char *indexed(const uint32_t *src, uint64_t i) {',
    '    bytes[0]=(unsigned char)src[i]; return bytes;',
    '}',
  ].join('\n');
  const driver = (indexedArg) => [
    'int main(void) {',
    '    for(unsigned i=0;i<256;i++) {',
    '        unsigned char v=(unsigned char)i; unsigned out=0xDEAD;',
    '        unsigned char *p=direct(&v,&out);',
    '        if(p!=bytes || *p!=v || out!=i) return 1;',
    '    }',
    '    uint32_t values[8];',
    '    for(unsigned n=0;n<64;n++) {',
    '        for(unsigned i=0;i<8;i++) values[i]=n*0x1020304u+i*0x01020408u;',
    '        values[0]=0; values[1]=UINT32_MAX; values[2]=0x80000000u;',
    '        for(unsigned i=0;i<8;i++) {',
    '            unsigned char *p=indexed('+indexedArg+',i);',
    '            if(p!=bytes || *p!=(unsigned char)values[i]) return 2;',
    '        }',
    '    }',
    '    return 0;',
    '}',
  ].join('\n');
  const compile = (source,opt,executable) =>
    execFileSync('aarch64-linux-gnu-gcc',[opt,'-fno-inline','-Werror=int-conversion','-Werror=return-type','-x','c','-','-o',executable],{input:source});
  const run = executable => execFileSync('qemu-aarch64',['-L','/usr/aarch64-linux-gnu',executable]);
  let originals = 0, generated = 0;
  for (const opt of ['-O0','-O2']) {
    const file = path.join(dir,'original'+opt);
    compile(code+'\n'+driver('values'),opt,file);
    run(file);
    originals += 768;
    const product = await openProduct(file);
    try {
      const snap = await product.query.snapshot();
      const page = await product.query.functions(snap,{},{offset:0,limit:1000});
      const emitted = [];
      for (const name of ['direct','indexed']) {
        const fn = page.value.find(f => f.name===name);
        assert.ok(fn,name);
        const query = async globalDataDisplay =>
          (await product.query.decompile(snap,fn.address,{globalDataDisplay})).value;
        const r = await query(false), linked = await query(true);
        for (const output of [r,linked]) {
          assert.equal(output.wasmAccelerated,true,output.pseudocode);
          assert.equal(output.completeness,'complete',output.pseudocode);
          assert.equal(output.lossReasons?.length ?? 0,0);
          const signature = output.pseudocode.split('\n').find(l=>l.includes(' '+name+'('));
          if (name==='direct') {
            assert.match(signature,opt==='-O0'
              ? /^void\* direct\(void\* a1, void\* a2\)$/
              : /^void\* direct\(uint8_t\* a1, uint32_t\* a2\)$/);
          } else {
            // Existing native O0 keeps both as words; O2 proves the input
            // base but not its independent numeric index. Do not fake proof.
            assert.match(signature,opt==='-O0'
              ? /^void\* indexed\(uint64_t a1, uint64_t a2\)$/
              : /^void\* indexed\(uint32_t\* a1, uint64_t a2\)$/);
          }
        }
        emitted.push(r.pseudocode);
      }
      // REG-EXTENT-DEFINITION / live BSS binding: when both emitted functions
      // bind `bytes` to shared live storage via `#define bytes (__hex_live_<va> + <off>)`,
      // supply the single-image backing symbol `unk_<va>` (unless `.comm` is
      // already emitted) rather than a colliding `unsigned char bytes[64];`.
      const live = emitted.map(src => /^#define bytes \(__hex_live_([0-9a-f]+) \+ (\d+)\)$/m.exec(src));
      assert.equal(live[0]?.[1] ?? null, live[1]?.[1] ?? null, emitted.join('\n---\n'));
      assert.equal(live[0]?.[2] ?? null, live[1]?.[2] ?? null, emitted.join('\n---\n'));
      const storage = !live[0]
        ? '\nunsigned char bytes[64];\n'
        : emitted.some(src => src.includes(`.comm unk_${live[0][1]},`))
          ? '\n'
          : `\nunsigned char unk_${live[0][1]}[${Number(live[0][2]) + 64}];\n`;
      for (const emittedOpt of ['-O0','-O2']) {
        const executable = file+emittedOpt+'.out';
        const arg = opt==='-O0' ? '(uintptr_t)values' : 'values';
        compile(emitted.join('\n')+storage+driver(arg),emittedOpt,executable);
        run(executable);
        generated += 768;
      }
    } finally { await product.close(); }
  }
  assert.equal(originals,1536);
  assert.equal(generated,3072);
});

// REG-ELF-STACK-FAIL-PROTO. Observe the flags passed to the real engine,
// since inferred and verified declarations can print the same call.
test('REG-ELF-STACK-FAIL-PROTO only a versioned glibc PLT slot gets flags 6', { skip: !hasAArch64Gcc() }, t =>
  checkGlibcProto(t, '__stack_chk_fail', 'extern void __stack_chk_fail(void); void guard(void) { __stack_chk_fail(); }'));

for (const [name, source] of [
  ['tolower', 'extern int tolower(int); int guard(int x) { return tolower(x); }'],
  ['stpncpy', 'extern char* stpncpy(char*, const char*, unsigned long); char* guard(char* p, const char* s) { return stpncpy(p, s, 8); }'],
]) {
  test('REG-ELF-GLIBC-PROTO verifies only the versioned libc import of ' + name,
    { skip: !hasAArch64Gcc() }, t => checkGlibcProto(t, name, source));
}

async function checkGlibcProto(t, name, source) {
  const { getHexEngineExports, resetHexEngineForTest } = await import('../../js/core/hex-engine-wasm.js');
  const { extractElfFunctions } = await import('../../tools/decompiler/corpus/build-corpus.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-proto-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const so = path.join(dir, 'guard.so');
  execFileSync('aarch64-linux-gnu-gcc', ['-O2','-shared','-fPIC','-fno-optimize-sibling-calls','-x','c','-','-o',so], {
    input:source,
  });
  const elf = fs.readFileSync(so);
  const text = execFileSync('aarch64-linux-gnu-objdump', ['-d',so], {encoding:'utf8'});
  const target = BigInt('0x' + new RegExp('([0-9a-f]+) <' + name + '@plt>:').exec(text)[1]);
  const fn = extractElfFunctions(elf, 'guard').find(f => f.name === 'guard');
  const flags = [];
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  const Native = WebAssembly.Instance;
  try {
    WebAssembly.Instance = function(module, imports) {
      const ex = new Native(module, imports).exports;
      return { exports:{ ...ex, hex_engine_user_ctx_add_call_proto(...args) {
        if (args[0] === target) flags.push(args[3]);
        return ex.hex_engine_user_ctx_add_call_proto(...args);
      } } };
    };
    assert.ok(getHexEngineExports());
  } finally { WebAssembly.Instance = Native; }
  const run = (options = {}) => {
    flags.length = 0;
    const result = wasmDecompileArm64Function({
      words:Uint32Array.from(fn.words_hex, Number), baseAddr:BigInt(fn.base), funcName:'guard',
      fileBytes:elf, symbolFor:addr => addr === target ? name + '@plt' : null,
      allowHelperInlining:false, ...options,
    });
    assert.ok(result?.pseudocode);
    return [...flags];
  };
  const replace = (name, other) => {
    const fileBytes = Buffer.from(elf);
    const pos = fileBytes.indexOf(name + '\0');
    assert.ok(pos >= 0);
    fileBytes.write(other, pos);
    return {fileBytes};
  };
  const unversioned = Buffer.from(elf);
  // Remove DT_VERSYM without disturbing DT_JMPREL or the PLT.
  const dynamic = Array.from({length:elf.readUInt16LE(56)}, (_, i) =>
    Number(elf.readBigUInt64LE(32)) + i * elf.readUInt16LE(54)).find(p => elf.readUInt32LE(p) === 2);
  let tag = Number(elf.readBigUInt64LE(dynamic + 8));
  while (elf.readBigUInt64LE(tag) !== 0x6ffffff0n) {
    assert.notEqual(elf.readBigUInt64LE(tag), 0n);
    tag += 16;
  }
  unversioned.writeBigUInt64LE(21n, tag);
  // REG-ELF-STACK-FAIL-RELA. Locate the exact record in this linked fixture
  // independently of the bridge's dynamic-tag and PLT decoder.
  const relocs = execFileSync('aarch64-linux-gnu-readelf', ['-rW',so], {encoding:'utf8'});
  const [,offset,info] = new RegExp(
    '^([0-9a-f]+)\\s+([0-9a-f]+)\\s+R_AARCH64_JUMP_SLOT\\s+\\w+\\s+' + name + '@GLIBC_2\\.17\\s', 'm').exec(relocs);
  const record = Buffer.alloc(24);
  record.writeBigUInt64LE(BigInt('0x' + offset));
  record.writeBigUInt64LE(BigInt('0x' + info),8);
  const pos = elf.indexOf(record);
  assert.ok(pos >= 0);
  const addend = Buffer.from(elf), relocatable = Buffer.from(elf);
  addend.writeBigInt64LE(8n,pos + 16);
  relocatable.writeUInt16LE(1,16);
  for (const [label,fileBytes] of [['JUMP_SLOT addend',addend], ['ET_REL',relocatable]]) {
    const reject = () => assert.ok(!run({fileBytes}).some(flag => flag & 4), label);
    if (name === '__stack_chk_fail') await t.test('REG-ELF-STACK-FAIL-RELA rejects ' + label, reject);
    else reject();
  }
  for (const [label, options] of Object.entries({
    unversioned:{fileBytes:unversioned}, soname:replace('libc.so.6','libx.so.6'),
    version:replace('GLIBC_2.17','GLIBC_2.18'), swift:{funcName:'$s5guard'},
    ilp32:{ilp32:true}, pointer32:{pointerSizeBytes:4},
    user:{userOverlayOpts:{notes:{names:new Map([[target, name]])}}},
    deferred:{functionPrototype:{name:'guard',returnType:'void',params:[]},
      userOverlayOpts:{notes:{names:new Map([[target,'my_failure']])}}},
    renamed:{symbolFor:() => 'my_failure'},
  })) assert.ok(!run(options).some(flag => flag & 4), label);
  assert.deepEqual(run(), [6]);
}

// REG-SIGN-PROMOTE-WRAP (#10314): y += x must wrap for signed y=INT_MAX,
// unsigned x=1. An array element at INT_MAX must wrap on ++ as well.
// Call the expression pass directly so earlier copy propagation cannot
// remove the scalar candidate before its arithmetic type is checked.
test('REG-SIGN-PROMOTE-WRAP: compound RHS and array updates retain unsigned evaluation', async (t) => {
  const {tidyExpressions} = await import('../../js/decompiler/ida-expr.js');
  const {tidyExpressionsWasm} = await import('../../js/decompiler/ida-expr-wasm-bridge.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-sign-updates-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));

  const cases = [];
  for (const [width, element] of [[32, false], [64, false], [32, true]]) {
    const x = element ? 'x[0]' : 'x';
    const decl = element ? ['uint32_t x[2];', 'x[0] = a;'] : [`uint${width}_t x = a;`];
    for (const op of ['+=', '-=', '*=']) {
      cases.push([width, [...decl, `int${width}_t y = b;`, `y ${op} ${x};`, `return (int${width}_t)${x} < 0 ? 0 : y;`]]);
    }
  }
  for (const update of ['++x[0]', 'x[0]++', '--x[0]', 'x[0]--', '++*x', 'x[0] += 1',
    'x[0] -= 1', 'x[0] *= 3', 'x[0] <<= 1', 'x[0] = x[0] + 1', 'x[0] = -x[0]']) {
    cases.push([32, ['uint32_t x[2];', 'x[0] = a;', update + ';', 'return (int32_t)x[0];']]);
  }
  // #10314: with a=0x80000000 and b=INT64_MIN, x + b is a defined
  // int64_t sum. Sign-extending x first overflows even though the operation
  // type stays int64_t. Pick b separately so every original is defined.
  for (const [expr, boundary] of [
    ['x + b', 'INT64_MIN'], ['b - x', 'INT64_MAX'], ['x * b', '-INT64_C(4294967296)'],
    ['-(x + b)', 'INT64_MIN + INT64_C(2147483648)'], ['(x | b) << 1', '0'],
    ['(a ? x : b) + b', 'INT64_MIN'], ['(x ^ 1) + b', 'INT64_MIN'],
    ['x + (uint64_t)b', '0'], ['(x = a) + b', 'INT64_MIN'],
    // The high word also exposes an observable difference without UB.
    ['((x = a) + (uint64_t)b) >> 32', '0'],
  ]) {
    for (const array of [false, true]) {
      const decl = array ? ['uint32_t x[2];', 'x[0] = a;'] : ['uint32_t x = a;'];
      const use = text => array ? text.replace(/\bx\b/g, 'x[0]') : text;
      cases.push([32, [...decl, 'int32_t z;', use('z = ' + expr + ';'),
        use('return (int32_t)x < 0 ? z : 0;')], false, boundary]);
    }
  }
  cases.push([32, ['uint32_t x = a;', 'b += x;', 'return (int32_t)x < 0 ? (int32_t)b : 0;'], false, 'INT64_MIN']);
  // Explicit same-width conversion establishes the intended signed value.
  cases.push([32, ['uint32_t x = a;', 'return (int32_t)((int32_t)x + b);'], true, '0']);
  // A genuinely unsigned operation and a cast-only array remain promotable.
  cases.push([32, ['uint32_t x = a;', 'uint32_t y = b;', 'y += x;', 'return (int32_t)x < 0 ? 0 : y;'], true]);
  cases.push([32, ['uint32_t x[2];', 'x[0] = a;', 'return (int32_t)x[0];'], true]);

  for (const [mode, tidy] of [['js', tidyExpressions], ['wasm', tidyExpressionsWasm]]) {
    const functions = [], checks = [], wideChecks = [];
    for (const [index, [width, lines, canPromote, boundary]] of cases.entries()) {
      const ret = `int${width}_t`, arg = `uint${width}_t`, bType = boundary ? 'int64_t' : ret;
      const signature = name => `${ret} ${name}${index}(${arg} a, ${bType} b)`;
      const recs = lines.map(code => ({code, indent:1, blank:false, removed:false, cmt:''}));
      const declRecs = recs.filter(r => /^u?int\d+_t \w+(?: =|;)/.test(r.code));
      const result = tidy({recs, declRecs, ret, sigRec:{code:signature('styled')},
        params:new Map([['a',arg],['b',bType]]), reexecutable:true, useWasm:false}, {_engine:mode});
      assert.notEqual(result, null, mode + ': ' + lines.join(' '));
      assert.match(recs[0].code, canPromote ? /^int x\b/ : /^uint(?:32|64)_t x\b/, mode + ': ' + lines.join(' '));
      functions.push(signature('raw') + ' { ' + lines.join(' ') + ' }',
        signature('styled') + ' { ' + recs.filter(r => !r.removed).map(r => r.code).join(' ') + ' }');
      const args = boundary ? `UINT32_C(0x80000000), ${boundary}` : 'a, b';
      (boundary ? wideChecks : checks).push(`if (raw${index}(${args}) != styled${index}(${args})) return ${index + 1};`);
    }
    const source = `#include <stdint.h>
${functions.join('\n')}
int main(void) {
    ${wideChecks.join('\n')}
    int64_t edges[] = {INT64_MIN, INT32_MIN, -1, 0, 1, 2, INT32_MAX, UINT32_MAX, INT64_MAX};
    for (unsigned i=0; i<sizeof(edges)/sizeof(*edges); ++i)
      for (unsigned j=0; j<sizeof(edges)/sizeof(*edges); ++j) {
        uint64_t a = (uint64_t)edges[i];
        int64_t b = edges[j];
        ${checks.join('\n')}
      }
    return 0;
}`;
    for (const opt of ['-O0', '-O2']) {
      const exe = path.join(dir, mode + opt);
      execFileSync(process.env.CC || 'cc', ['-std=c11', opt, '-fsanitize=undefined',
        '-fno-sanitize-recover=undefined', '-x', 'c', '-', '-o', exe], {input:source});
      execFileSync(exe, []);
    }
  }
});
