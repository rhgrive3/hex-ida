import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { decompileSemantic } from '../../js/decompiler/semantic-core.js';
import { enhanceSemanticDecompilation } from '../../js/decompiler/pipeline-core.js';
import { closeFunctionOutput } from '../../js/decompiler/c-output-closure.js';
import { OP, VK } from '../../js/ir-core.js';
import { openProduct } from '../../tools/validation/public-benchmark/product-host.mjs';

function hasTool(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

const HAS_AARCH64_GCC = hasTool('aarch64-linux-gnu-gcc');
const CC = hasTool('gcc') ? 'gcc' : hasTool('clang') ? 'clang' : null;

function assertAllGotoTargetsDefined(code, context = '') {
  const gotos = [...code.matchAll(/\bgoto\s+(loc_[0-9A-Fa-f]+)\s*;/g)].map((m) => m[1]);
  for (const label of gotos) {
    assert.match(code, new RegExp(`\\b${label}:`), `${context}: undefined goto target ${label}\n${code}`);
  }
}

function assertCSyntaxOk(code, context = '') {
  if (!CC) return;
  try {
    execFileSync(CC, ['-x', 'c', '-fsyntax-only', '-w', '-'], {
      input: code,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    assert.fail(`${context}: C syntax check failed:\n${code}\n--- stderr ---\n${String(err.stderr || err.message || '')}`);
  }
}

function makeIR(blocks, values, args = new Map(), extra = {}) {
  const instructions = blocks.flatMap((b) => [...(b.phis || []), ...(b.insts || [])]);
  const ir = {
    entry: 0,
    blocks,
    values,
    instructions,
    args,
    locations: new Map(),
    stackSlots: [],
    loops: [],
    byRow: new Map(),
    ...extra,
  };
  for (const inst of instructions) {
    if (inst.row != null && !ir.byRow.has(inst.row)) ir.byRow.set(inst.row, inst);
  }
  return ir;
}

test('1. phi variable naming matches between semantic-core and pipeline-core (and preserves local_phi_ under phase8Optimize)', () => {
  const a1 = { id: 1, bits: 64, signed: false, kind: VK.ARG, reg: 'x0', def: null, uses: [] };
  const c0 = { id: 2, bits: 64, signed: false, kind: VK.CONST, const: 0n, def: null, uses: [] };
  const c10 = { id: 3, bits: 64, signed: false, kind: VK.CONST, const: 10n, def: null, uses: [] };
  const c20 = { id: 4, bits: 64, signed: false, kind: VK.CONST, const: 20n, def: null, uses: [] };
  const flags = { id: 5, bits: 64, signed: false, kind: VK.REG, reg: 'nzcv', def: null, uses: [] };
  const phiDst = { id: 117, bits: 64, signed: false, kind: VK.REG, reg: 'x0', def: null, uses: [] };

  const iConst0 = { id: 1, row: 0, address: 0x1000n, block: 0, op: OP.CONST, dst: c0, args: [], extra: { value: 0n } };
  const iCmp = { id: 2, row: 1, address: 0x1004n, block: 0, op: OP.CMP, dst: flags, args: [{ value: a1 }, { value: c0 }] };
  const iCbr = { id: 3, row: 2, address: 0x1008n, block: 0, op: OP.CBR, cond: 'eq', args: [{ value: flags }], trueTarget: 1, falseTarget: 2, extra: { cond: 'eq', target: 0x100cn, fallthrough: 0x1014n } };

  const iConst10 = { id: 4, row: 3, address: 0x100cn, block: 1, op: OP.CONST, dst: c10, args: [], extra: { value: 10n } };
  const iBr1 = { id: 5, row: 4, address: 0x1010n, block: 1, op: OP.BR, args: [], target: 3 };

  const iConst20 = { id: 6, row: 5, address: 0x1014n, block: 2, op: OP.CONST, dst: c20, args: [], extra: { value: 20n } };
  const iBr2 = { id: 7, row: 6, address: 0x1018n, block: 2, op: OP.BR, args: [], target: 3 };

  const iPhi = { id: 8, row: 7, address: 0x101cn, block: 3, op: OP.PHI, dst: phiDst, incoming: [{ from: 1, value: c10 }, { from: 2, value: c20 }] };
  const iRet = { id: 9, row: 8, address: 0x1020n, block: 3, op: OP.RET, args: [{ value: phiDst }] };

  c0.def = iConst0; c10.def = iConst10; c20.def = iConst20; flags.def = iCmp; phiDst.def = iPhi;
  a1.uses.push(iCmp); c0.uses.push(iCmp); flags.uses.push(iCbr);
  c10.uses.push(iPhi); c20.uses.push(iPhi); phiDst.uses.push(iRet);

  const blocks = [
    { index: 0, startRow: 0, endRow: 2, succ: [1, 2], pred: [], phis: [], insts: [iConst0, iCmp, iCbr] },
    { index: 1, startRow: 3, endRow: 4, succ: [3], pred: [0], phis: [], insts: [iConst10, iBr1] },
    { index: 2, startRow: 5, endRow: 6, succ: [3], pred: [0], phis: [], insts: [iConst20, iBr2] },
    { index: 3, startRow: 7, endRow: 8, succ: [], pred: [1, 2], phis: [iPhi], insts: [iRet] },
  ];
  const ir = makeIR(blocks, [a1, c0, c10, c20, flags, phiDst], new Map([['x0', a1]]));
  const model = {
    arch: 'arm64',
    name: 'phi_select',
    instructions: ir.instructions.map((i) => ({ row: i.row, address: i.address, mnemonic: 'nop', ops: [], reads: [], writes: [] })),
  };

  // Default mode: branches assign phi_117 and return uses phi_117 (no local_phi_117).
  const sem = decompileSemantic(model, { ir });
  const enhanced = enhanceSemanticDecompilation(sem, model, {});
  closeFunctionOutput(enhanced);
  assert.match(enhanced.pseudocode, /\bphi_117\s*=/);
  assert.match(enhanced.pseudocode, /\breturn\s+phi_117\s*;/);
  assert.doesNotMatch(enhanced.pseudocode, /\blocal_phi_117\b/);
  assertCSyntaxOk(enhanced.pseudocode, 'phi_select default mode');

  // The initial emitter and expression projection share one allocation even
  // when their upstream optimizer settings differ.
  const semP8 = decompileSemantic(model, { ir, phase8Optimize: true });
  const enhancedP8 = enhanceSemanticDecompilation(semP8, model, { phase8Optimize: true });
  for (const projected of [enhancedP8, enhanceSemanticDecompilation(semP8, model, { phase8Optimize:false })]) {
    closeFunctionOutput(projected);
    assert.match(projected.pseudocode, /\blocal_phi_117\s*=\s*10\b/);
    assert.match(projected.pseudocode, /\blocal_phi_117\s*=\s*20\b/);
    assert.match(projected.pseudocode, /\breturn\s+local_phi_117\s*;/);
    assert.doesNotMatch(projected.pseudocode, /\bphi\(/);
    assertCSyntaxOk(projected.pseudocode, 'phi_select Phase 8');
  }
});

test('2. OP.CALL without inst.dst materializes call_<v.id> assignment and matches pipeline-core references', () => {
  const a1 = { id: 1, bits: 64, signed: false, kind: VK.ARG, reg: 'x0', def: null, uses: [] };
  const c1 = { id: 2, bits: 64, signed: false, kind: VK.CONST, const: 1n, def: null, uses: [] };
  // Semantic-v2 style: OP.CALL has inst.dst === undefined, while x0 return value v110 has def === iCall.
  const vCallRet = { id: 110, bits: 64, signed: false, kind: VK.UNDEF, unknown: true, reg: 'x0', def: null, uses: [] };
  const vAdd = { id: 111, bits: 64, signed: false, kind: VK.REG, reg: 'x0', def: null, uses: [] };

  const iCall = {
    id: 42, row: 0, address: 0x2000n, block: 0, op: OP.CALL, dst: undefined,
    args: [{ value: a1 }],
    extra: { name: 'strlen', target: 0x500n },
  };
  const iConst1 = { id: 43, row: 1, address: 0x2004n, block: 0, op: OP.CONST, dst: c1, args: [], extra: { value: 1n } };
  const iAdd = { id: 44, row: 2, address: 0x2008n, block: 0, op: OP.BIN, sub: 'add', dst: vAdd, args: [{ value: vCallRet }, { value: c1 }] };
  const iRet = { id: 45, row: 3, address: 0x200cn, block: 0, op: OP.RET, args: [{ value: vAdd }] };

  vCallRet.def = iCall;
  c1.def = iConst1;
  vAdd.def = iAdd;
  a1.uses.push(iCall);
  vCallRet.uses.push(iAdd);
  c1.uses.push(iAdd);
  vAdd.uses.push(iRet);

  const blocks = [
    { index: 0, startRow: 0, endRow: 3, succ: [], pred: [], phis: [], insts: [iCall, iConst1, iAdd, iRet] },
  ];
  const ir = makeIR(blocks, [a1, c1, vCallRet, vAdd], new Map([['x0', a1]]));
  const model = {
    arch: 'arm64',
    name: 'strlen_plus_one',
    calls: [{ row: 0, name: 'strlen', target: 0x500n }],
    instructions: ir.instructions.map((i) => ({ row: i.row, address: i.address, mnemonic: 'nop', ops: [], reads: [], writes: [] })),
  };

  const sem = decompileSemantic(model, { ir });
  const enhanced = enhanceSemanticDecompilation(sem, model, {});
  closeFunctionOutput(enhanced);

  assert.match(enhanced.pseudocode, /\bcall_110\s*=\s*strlen\(/, `expected call_110 = strlen(...):\n${enhanced.pseudocode}`);
  assert.match(enhanced.pseudocode, /\breturn\s+call_110\s*\+\s*1\s*;/, `expected return call_110 + 1:\n${enhanced.pseudocode}`);
  assert.doesNotMatch(enhanced.pseudocode, /\bcall_42\b/, `must not use inst.id call_42:\n${enhanced.pseudocode}`);
  assertCSyntaxOk(enhanced.pseudocode, 'strlen_plus_one');
});

test('3. real ARM64 func_strdup_upper (-O2 -shared -fPIC) materializes strlen/malloc calls and matches phi return', { skip: !HAS_AARCH64_GCC }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-strdup-upper-'));
  const src = path.join(tmp, 'test.c');
  const so = path.join(tmp, 'test.so');
  fs.writeFileSync(src, `
#include <stdlib.h>
#include <string.h>
#include <ctype.h>

char *func_strdup_upper(const char *s) {
  size_t n = strlen(s);
  char *out = (char *)malloc(n + 1);
  if (!out) return NULL;
  memcpy(out, s, n + 1);
  for (size_t i = 0; i < n; i++) {
    out[i] = (char)toupper((unsigned char)out[i]);
  }
  return out;
}
`, 'utf8');
  execFileSync('aarch64-linux-gnu-gcc', ['-O2', '-shared', '-fPIC', '-o', so, src]);
  const product = await openProduct(so);
  try {
    const snap = await product.query.snapshot();
    const page = await product.query.functions(snap, {}, { offset: 0, limit: 1000 });
    const fn = page.value.find((f) => f.name?.includes('func_strdup_upper'));
    assert.ok(fn, 'func_strdup_upper not discovered');
    const resp = await product.query.decompile(await product.query.snapshot(), fn.address);
    const code = resp?.value?.pseudocode || '';

    const sigStart = code.search(/\bfunc_strdup_upper\s*\(/);
    assert.ok(sigStart >= 0, `expected func_strdup_upper definition:\n${code}`);
    const bodyStart = code.indexOf('{', sigStart);
    assert.ok(bodyStart >= 0, `expected function body:\n${code}`);
    const body = code.slice(bodyStart + 1);

    // strlen's result is materialized once and feeds malloc(n + 1), either
    // directly or through one temporary. Variable names are not part of it.
    const strlenMatch = body.match(/\b([A-Za-z_]\w*)\s*=\s*strlen\(([^\n;]+)\)\s*;/);
    assert.ok(strlenMatch, `expected n = strlen(...):\n${code}`);
    const strlenVar = strlenMatch[1];
    assert.equal(strlenMatch[2].split(',').length, 1, `strlen must have 1 argument, got: ${strlenMatch[2]}`);
    assert.equal((body.match(/\bstrlen\(/g) || []).length, 1, `strlen must be called once:\n${code}`);

    const plusOne = `${strlenVar}\\s*\\+\\s*1`;
    const sumMatch = body.match(new RegExp(`\\b([A-Za-z_]\\w*)\\s*=\\s*${plusOne}\\s*;`));
    const sumVar = sumMatch?.[1];
    const mallocArg = sumVar ? `(?:${plusOne}|${sumVar})` : plusOne;
    const castPrefix = '(?:\\(\\s*(?:(?:const\\s+)?(?:void|char|uint8_t|int8_t)\\s*\\*|uintptr_t|uint64_t|int64_t)\\s*\\)\\s*)*';
    const mallocMatch = body.match(new RegExp(
      `\\b([A-Za-z_]\\w*)\\s*=\\s*(?:${castPrefix}malloc\\(${mallocArg}\\)|\\(\\s*${castPrefix}malloc\\(${mallocArg}\\)\\s*\\))\\s*;`,
    ));
    assert.ok(mallocMatch, `expected p = malloc(${strlenVar} + 1):\n${code}`);
    const mallocVar = mallocMatch[1];
    assert.ok(strlenMatch.index < mallocMatch.index, 'strlen must precede malloc');
    const sizeViaTemp = sumVar && new RegExp(`malloc\\(\\s*${sumVar}\\s*\\)`).test(mallocMatch[0]);
    if (sizeViaTemp) {
      assert.ok(strlenMatch.index < sumMatch.index && sumMatch.index < mallocMatch.index, 'size temporary must be defined before malloc');
      assertNoSizeMutation(body.slice(strlenMatch.index + strlenMatch[0].length, sumMatch.index), strlenVar);
      assertNoSizeMutation(body.slice(sumMatch.index + sumMatch[0].length, mallocMatch.index), sumVar);
    } else {
      assertNoSizeMutation(body.slice(strlenMatch.index + strlenMatch[0].length, mallocMatch.index), strlenVar);
    }
    assert.match(body, new RegExp(`\\b${mallocVar}\\s*[!=]=\\s*0\\b|\\b0\\s*[!=]=\\s*${mallocVar}\\b`),
      `expected null check on ${mallocVar}:\n${code}`);

    // Both paths return the malloc result (NULL on failure is that same value).
    assertReturnsMallocOrNull(code, mallocVar);
    assertMallocPathsExecute(code, tmp);

    assertAllGotoTargetsDefined(code, 'func_strdup_upper');
  } finally {
    await product.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Run the emitted function itself with deterministic malloc outcomes. A
// successful allocation must return exactly its address, not merely any
// value allowed by a textual return/phi matcher. GNU ld's --wrap leaves the
// generated declaration and body unchanged.
function assertMallocPathsExecute(code, tmp) {
  assert.ok(CC, 'a host C compiler is required for allocation-path verification');
  const caller = path.join(tmp, 'generated-caller.c');
  const driver = path.join(tmp, 'malloc-driver.c');
  const exe = path.join(tmp, 'malloc-paths');
  fs.writeFileSync(caller, '#include <stdint.h>\n' + code + `
extern void hex_test_outcome(int);
extern uintptr_t hex_test_address(void);
int main(void) {
  char input[] = "aBc";
  hex_test_outcome(1);
  if ((uintptr_t)func_strdup_upper(input) != hex_test_address()) return 1;
  hex_test_outcome(0);
  if ((uintptr_t)func_strdup_upper(input) != 0) return 2;
  return 0;
}
`, 'utf8');
  fs.writeFileSync(driver, `
#include <stdint.h>
#include <stddef.h>
static unsigned char storage[64];
static int succeed;
void hex_test_outcome(int value) { succeed = value; }
uintptr_t hex_test_address(void) { return (uintptr_t)storage; }
void *__wrap_malloc(size_t n) {
  if (n != 4) __builtin_trap();
  return succeed ? storage : (void *)0;
}
`, 'utf8');
  execFileSync(CC, ['-std=gnu11', '-O0', '-fno-builtin', '-Wno-int-conversion',
    caller, driver, '-Wl,--wrap=malloc', '-o', exe], { stdio: 'pipe' });
  try {
    execFileSync(exe, [], { timeout: 5000, stdio: 'pipe' });
  } catch (err) {
    // Only the driver's explicit semantic mismatch exit codes are evidence.
    // Compilation failure, a crash or a timeout is not a mutation-test pass.
    if (err?.status === 1 || err?.status === 2) {
      const failure = new Error('allocation return mismatch: ' + err.status);
      failure.allocationMismatch = err.status;
      throw failure;
    }
    throw err;
  }
}

test('allocation execution oracle rejects wrong success and failure returns', { skip: !CC }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-malloc-oracle-'));
  const pre = '#include <stdlib.h>\nchar *func_strdup_upper(char *s) { char *p = malloc(4); ';
  try {
    assertMallocPathsExecute(pre + 'if (!p) return 0; return p; }', tmp);
    assert.throws(() => assertMallocPathsExecute(pre + 'if (!p) return 0; return 0; }', tmp), err => err.allocationMismatch === 1);
    assert.throws(() => assertMallocPathsExecute(pre + 'char *phi_0; if (p) phi_0 = 0; else phi_0 = p; return phi_0; }', tmp), err => err.allocationMismatch === 1);
    assert.throws(() => assertMallocPathsExecute(pre + 'if (!p) return s; return p; }', tmp), err => err.allocationMismatch === 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function stripCComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function assertNoSizeMutation(code, name) {
  const stripped = stripCComments(code);
  assert.equal(extractAssignments(stripped, name).length, 0, `must not reassign size ${name}`);
  assert.doesNotMatch(stripped, new RegExp(`\\b${name}\\s*(?:<<=|>>=|[+\\-*/%&^|]=|\\+\\+|--)|(?:\\+\\+|--)\\s*${name}\\b`));
}

function extractAssignments(code, varName) {
  const writes = [];
  const re = new RegExp(`\\b${varName}\\b\\s*=(?!=)`, 'g');
  let m;
  while ((m = re.exec(code)) !== null) {
    let i = m.index + m[0].length;
    let depth = 0;
    const start = i;
    while (i < code.length) {
      const ch = code[i];
      if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        if (depth === 0) break;
        depth--;
      } else if ((ch === ';' || ch === ',') && depth === 0) {
        break;
      }
      i++;
    }
    writes.push(code.slice(start, i));
  }
  return writes;
}

function isExactMallocCall(rhs) {
  let s = rhs.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') depth--;
      if (depth === 0) {
        wrapsAll = false;
        break;
      }
    }
    if (!wrapsAll) break;
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/^(?:\(\s*(?:(?:const\s+)?(?:void|char|uint8_t|int8_t)\s*\*|uintptr_t|uint64_t|int64_t)\s*\)\s*)+/, '').trim();
  if (!s.startsWith('malloc(') || !s.endsWith(')')) return false;
  let depth = 0;
  for (let i = 'malloc'.length; i < s.length - 1; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    if (depth === 0) return false;
  }
  return depth === 1;
}

function assertReturnsMallocOrNull(code, mallocVar) {
  const stripped = stripCComments(code);
  assert.doesNotMatch(stripped, /\blocal_phi_\d+\b/, `must not emit local_phi_:\n${code}`);
  assert.doesNotMatch(
    stripped,
    new RegExp(`\\b${mallocVar}\\b\\s*(?:<<=|>>=|[+\\-*/%&^|]=)`),
    `must not mutate ${mallocVar} with compound assignment:\n${code}`,
  );
  assert.doesNotMatch(
    stripped,
    new RegExp(`(?:\\+\\+|--)\\s*${mallocVar}\\b|\\b${mallocVar}\\s*(?:\\+\\+|--)`),
    `must not mutate ${mallocVar} with increment/decrement:\n${code}`,
  );
  const mallocWrites = extractAssignments(stripped, mallocVar);
  assert.equal(
    mallocWrites.length,
    1,
    `must not reassign ${mallocVar} after initial malloc assignment:\n${code}`,
  );
  assert.ok(
    isExactMallocCall(mallocWrites[0]),
    `initial write to ${mallocVar} must be a malloc call:\n${code}`,
  );
  const returns = [...stripped.matchAll(/\breturn\b([^;]*);/g)].map((m) => m[1]);
  assert.ok(returns.length > 0, `expected a return:\n${code}`);
  const castPrefix = '(?:\\(\\s*(?:(?:const\\s+)?(?:void|char|uint8_t|int8_t)\\s*\\*|uintptr_t|uint64_t|int64_t)\\s*\\)\\s*)*';
  const exactMalloc = new RegExp(`^\\s*${castPrefix}${mallocVar}\\s*$`);
  const exactMallocOrNull = new RegExp(`^\\s*${castPrefix}(?:${mallocVar}|0|NULL)\\s*$`);
  const exactPhi = new RegExp(`^\\s*${castPrefix}(phi_\\d+)\\s*$`);
  let returnsAllocation = false;
  for (const value of returns) {
    const phi = value.match(exactPhi)?.[1];
    if (phi) {
      assert.doesNotMatch(
        stripped,
        new RegExp(`\\b${phi}\\b\\s*(?:<<=|>>=|[+\\-*/%&^|]=)`),
        `must not mutate ${phi} with compound assignment:\n${code}`,
      );
      assert.doesNotMatch(
        stripped,
        new RegExp(`(?:\\+\\+|--)\\s*${phi}\\b|\\b${phi}\\s*(?:\\+\\+|--)`),
        `must not mutate ${phi} with increment/decrement:\n${code}`,
      );
      const writes = extractAssignments(stripped, phi);
      assert.ok(writes.length > 0, `expected ${phi} = ${mallocVar}:\n${code}`);
      assert.ok(
        writes.some((rhs) => exactMalloc.test(rhs)),
        `expected ${phi} = ${mallocVar}:\n${code}`,
      );
      returnsAllocation = true;
      for (const rhs of writes) {
        assert.match(
          rhs,
          exactMallocOrNull,
          `every write to ${phi} must assign ${mallocVar} or NULL:\n${code}`,
        );
      }
    } else {
      if (exactMalloc.test(value)) returnsAllocation = true;
      assert.match(value, exactMallocOrNull,
        `return must yield the malloc result or NULL:\n${code}`);
    }
  }
  assert.ok(returnsAllocation, `at least one return must yield the allocation:\n${code}`);
}

test('3a. size reaching definition rejects intervening mutation', () => {
  assertNoSizeMutation('other = 1;', 'size');
  for (const mutation of ['size--;', '++size;', 'size += 1;', 'size = 0;']) {
    assert.throws(() => assertNoSizeMutation(mutation, 'size'));
  }
});

test('3b. assertReturnsMallocOrNull accepts exact malloc/NULL and rejects pointer arithmetic', () => {
  assertReturnsMallocOrNull('void *f(void) { void *p = malloc(4); if (!p) return 0; return p; }', 'p');
  assert.throws(() => assertReturnsMallocOrNull('void *f(void) { void *p = malloc(4); if (!p) return 0; return 0; }', 'p'), /at least one return/);
  assert.throws(() => assertReturnsMallocOrNull('void *f(void) { void *p = malloc(4); return (void *)(uint32_t)(uintptr_t)p; }', 'p'), /return must yield/);
  assert.throws(() => assertReturnsMallocOrNull('void *f(void) { void *p = (void *)(uint32_t)(uintptr_t)malloc(4); return p; }', 'p'), /initial write/);
  assertReturnsMallocOrNull('void *f(void) { void *p = malloc(4); if (!p) return (void *)0; return (void *)p; }', 'p');
  assertReturnsMallocOrNull('void *f(void) { void *p = malloc(4); void *phi_0; if (p) { phi_0 = p; } else { phi_0 = 0; } return phi_0; }', 'p');
  assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); char *phi_0; if (c) { phi_0 = p; } else { phi_0 = 0; } return (char *)phi_0; }', 'p');
  assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); char *phi_0; if (c) { phi_0 = (char *)p; } else { phi_0 = NULL; } return (void *)phi_0; }', 'p');
  assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); /* p += 1; */ // p++\n return p; }', 'p');

  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); return p + 1; }', 'p');
  }, /return must yield the malloc result or NULL/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); return (char *)p + 1; }', 'p');
  }, /return must yield the malloc result or NULL/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); p += 1; return p; }', 'p');
  }, /must not mutate p with compound assignment/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); p++; return p; }', 'p');
  }, /must not mutate p with increment\/decrement/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); p = p + 1; return p; }', 'p');
  }, /must not reassign p after initial malloc assignment/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); char *phi_0 = p; for (; 0; phi_0 = p + 1) {} return phi_0; }', 'p');
  }, /every write to phi_0 must assign p or NULL/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); char *phi_0 = p + 1; return phi_0; }', 'p');
  }, /expected phi_0 = p/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); char *phi_0; if (c) { phi_0 = p; } else { phi_0 = p + 1; } return phi_0; }', 'p');
  }, /every write to phi_0 must assign p or NULL/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); char *phi_0; phi_0 = p; phi_0 += 1; return phi_0; }', 'p');
  }, /must not mutate phi_0 with compound assignment/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); char *phi_0; phi_0 = p; phi_0++; return phi_0; }', 'p');
  }, /must not mutate phi_0 with increment\/decrement/);
  assert.throws(() => {
    assertReturnsMallocOrNull('void *f(void) { char *p = malloc(4); char *phi_0; phi_0 = p; ++phi_0; return (char *)phi_0; }', 'p');
  }, /must not mutate phi_0 with increment\/decrement/);
});

test('4. shared firstNode anchors and irreducible CFG never emit undefined loc_XXX labels', () => {
  const a1 = { id: 1, bits: 64, signed: false, kind: VK.ARG, reg: 'x0', def: null, uses: [] };
  const c0 = { id: 2, bits: 64, signed: false, kind: VK.CONST, const: 0n, def: null, uses: [] };
  const c1 = { id: 3, bits: 64, signed: false, kind: VK.CONST, const: 1n, def: null, uses: [] };
  const f0 = { id: 4, bits: 64, signed: false, kind: VK.REG, reg: 'nzcv', def: null, uses: [] };
  const f1 = { id: 5, bits: 64, signed: false, kind: VK.REG, reg: 'nzcv', def: null, uses: [] };
  const f2 = { id: 6, bits: 64, signed: false, kind: VK.REG, reg: 'nzcv', def: null, uses: [] };

  // Irreducible 2-entry loop + shared fallthrough blocks that force goto loc_XXX targets
  // across nested/empty blocks sharing anchors.
  const iConst0 = { id: 1, row: 0, address: 0x7a0n, block: 0, op: OP.CONST, dst: c0, args: [], extra: { value: 0n } };
  const iCmp0 = { id: 2, row: 1, address: 0x7a4n, block: 0, op: OP.CMP, dst: f0, args: [{ value: a1 }, { value: c0 }] };
  const iCbr0 = { id: 3, row: 2, address: 0x7a8n, block: 0, op: OP.CBR, cond: 'eq', args: [{ value: f0 }], trueTarget: 1, falseTarget: 2, extra: { cond: 'eq', target: 0x7b0n, fallthrough: 0x7b8n } };

  // Block 1: empty wrapper branching straight to Block 2 (shares firstNode with Block 2 if inlined)
  const iBr1 = { id: 4, row: 3, address: 0x7b0n, block: 1, op: OP.BR, args: [], target: 2 };

  // Block 2: branches to Block 3 or back to Block 1 (making Block 1 a goto target!)
  const iCmp1 = { id: 5, row: 4, address: 0x7b8n, block: 2, op: OP.CMP, dst: f1, args: [{ value: a1 }, { value: c0 }] };
  const iCbr1 = { id: 6, row: 5, address: 0x7bcn, block: 2, op: OP.CBR, cond: 'ne', args: [{ value: f1 }], trueTarget: 1, falseTarget: 3, extra: { cond: 'ne', target: 0x7b0n, fallthrough: 0x7c0n } };

  // Block 3: branches to Block 2 (making Block 2 a goto target too) or Block 4
  const iConst1 = { id: 7, row: 6, address: 0x7c0n, block: 3, op: OP.CONST, dst: c1, args: [], extra: { value: 1n } };
  const iCmp2 = { id: 8, row: 7, address: 0x7c4n, block: 3, op: OP.CMP, dst: f2, args: [{ value: a1 }, { value: c1 }] };
  const iCbr2 = { id: 9, row: 8, address: 0x7c8n, block: 3, op: OP.CBR, cond: 'eq', args: [{ value: f2 }], trueTarget: 2, falseTarget: 4, extra: { cond: 'eq', target: 0x7b8n, fallthrough: 0x7ccn } };

  // Block 4: return
  const iRet = { id: 10, row: 9, address: 0x7ccn, block: 4, op: OP.RET, args: [{ value: c0 }] };

  c0.def = iConst0; c1.def = iConst1; f0.def = iCmp0; f1.def = iCmp1; f2.def = iCmp2;
  a1.uses.push(iCmp0, iCmp1, iCmp2);
  c0.uses.push(iCmp0, iCmp1, iRet);
  c1.uses.push(iCmp2);
  f0.uses.push(iCbr0); f1.uses.push(iCbr1); f2.uses.push(iCbr2);

  const blocks = [
    { index: 0, startRow: 0, endRow: 2, succ: [1, 2], pred: [], phis: [], insts: [iConst0, iCmp0, iCbr0] },
    { index: 1, startRow: 3, endRow: 3, succ: [2], pred: [0, 2], phis: [], insts: [iBr1] },
    { index: 2, startRow: 4, endRow: 5, succ: [1, 3], pred: [0, 1, 3], phis: [], insts: [iCmp1, iCbr1] },
    { index: 3, startRow: 6, endRow: 8, succ: [2, 4], pred: [2], phis: [], insts: [iConst1, iCmp2, iCbr2] },
    { index: 4, startRow: 9, endRow: 9, succ: [], pred: [3], phis: [], insts: [iRet] },
  ];
  const ir = makeIR(blocks, [a1, c0, c1, f0, f1, f2], new Map([['x0', a1]]));
  const model = {
    arch: 'arm64',
    name: 'irreducible_shared_anchor',
    instructions: ir.instructions.map((i) => ({ row: i.row, address: i.address, mnemonic: 'nop', ops: [], reads: [], writes: [] })),
  };

  const sem = decompileSemantic(model, { ir });
  const enhanced = enhanceSemanticDecompilation(sem, model, {});
  closeFunctionOutput(enhanced);

  assertAllGotoTargetsDefined(enhanced.pseudocode, 'irreducible_shared_anchor');
  assertCSyntaxOk(enhanced.pseudocode, 'irreducible_shared_anchor');
});

test('5. known fixed-arity non-variadic calls like strlen are capped to 1 arg even with oversized override/api metadata', () => {
  const a1 = { id: 1, bits: 64, signed: false, kind: VK.ARG, reg: 'x0', def: null, uses: [] };
  const a2 = { id: 2, bits: 64, signed: false, kind: VK.ARG, reg: 'x1', def: null, uses: [] };
  const vRet = { id: 3, bits: 64, signed: false, kind: VK.DEF, reg: 'x0', def: null, uses: [] };

  const iCall = {
    id: 1, row: 0, address: 0x3000n, block: 0, op: OP.CALL, dst: vRet,
    args: [{ value: a1 }, { value: a2 }],
    extra: { name: 'strlen', target: 0x600n },
  };
  const iRet = { id: 2, row: 1, address: 0x3004n, block: 0, op: OP.RET, args: [{ value: vRet }] };

  vRet.def = iCall;
  a1.uses.push(iCall);
  a2.uses.push(iCall);
  vRet.uses.push(iRet);

  const blocks = [
    { index: 0, startRow: 0, endRow: 1, succ: [], pred: [], phis: [], insts: [iCall, iRet] },
  ];
  const ir = makeIR(blocks, [a1, a2, vRet], new Map([['x0', a1], ['x1', a2]]));
  const model = {
    arch: 'arm64',
    name: 'strlen_arity_cap',
    calls: [{ row: 0, name: 'strlen', target: 0x600n, api: { args: ['s', 'extra'] } }],
    instructions: ir.instructions.map((i) => ({ row: i.row, address: i.address, mnemonic: 'nop', ops: [], reads: [], writes: [] })),
  };

  // Even when both modelCall.api.args (len 2) and callPrototypeFor override ({ arity: 2 })
  // claim 2 arguments, strlen is capped to its known fixed arity of 1.
  const sem = decompileSemantic(model, {
    ir,
    callPrototypeFor: () => ({ arity: 2 }),
  });
  assert.match(sem.pseudocode, /\bstrlen\([^,)]+\)/, `expected 1-arg strlen:\n${sem.pseudocode}`);
  assert.doesNotMatch(sem.pseudocode, /\bstrlen\([^)]*,/, `strlen must never take 2 args:\n${sem.pseudocode}`);

  // Variadic functions (e.g. printf) are NOT capped below override arity.
  const iPrintf = {
    id: 10, row: 0, address: 0x3100n, block: 0, op: OP.CALL, dst: null,
    args: [{ value: a1 }, { value: a2 }],
    extra: { name: 'printf', target: 0x700n },
  };
  const iRet2 = { id: 11, row: 1, address: 0x3104n, block: 0, op: OP.RET, args: [{ value: a1 }] };
  const irPrintf = makeIR(
    [{ index: 0, startRow: 0, endRow: 1, succ: [], pred: [], phis: [], insts: [iPrintf, iRet2] }],
    [a1, a2],
    new Map([['x0', a1], ['x1', a2]]),
  );
  const modelPrintf = {
    arch: 'arm64',
    name: 'printf_variadic_preserved',
    calls: [{ row: 0, name: 'printf', target: 0x700n }],
    instructions: irPrintf.instructions.map((i) => ({ row: i.row, address: i.address, mnemonic: 'nop', ops: [], reads: [], writes: [] })),
  };
  const semPrintf = decompileSemantic(modelPrintf, {
    ir: irPrintf,
    callPrototypeFor: () => ({ arity: 2 }),
  });
  assert.match(semPrintf.pseudocode, /\bprintf\([^,)]+,\s*[^,)]+\)/, `variadic printf should keep 2 args from override:\n${semPrintf.pseudocode}`);
});
