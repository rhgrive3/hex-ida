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
    ]) {
      const fn = page.value.find((f) => f.name === name);
      assert.ok(fn, `compiled function ${name} not found in ELF`);
      const { value } = await product.query.decompile(await product.query.snapshot(), fn.address);
      assert.equal(value.wasmAccelerated, true);
      assert.equal(parseSignature(value.lines.find((l) => l.kind === 'sig').text).retType, ret);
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
#include <string.h>
#define strlen test_length
${emitted.join('\n')}
#undef strlen
__SIZE_TYPE__ test_length(const char *s) { return *s == 'a' ? UINT64_MAX : 0; }
int main(void) {
  uintptr_t a = (uintptr_t)"a", b = (uintptr_t)"b";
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
  for (const name of ['strlen', 'j_strlen', 'memcmp', 'malloc', 'free', 'cabs']) {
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
