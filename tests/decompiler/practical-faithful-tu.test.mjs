import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeFunctionOutput } from '../../js/decompiler/c-output-closure.js';
import { buildCTranslationUnit } from '../../js/analysis/query/translation-unit.js';

import { requireCCompilers } from '../../tools/ci/c-compilers.mjs';

// #10308: probe compilers at the execution oracle, never at module load.
// Non-compiling TU regressions must still register and run without C tools.
let confirmedCompilers;
function cCompilers() { return confirmedCompilers ??= requireCCompilers(); }
function firstCCompiler() { return cCompilers()[0]; }

function c11StrictCompileOk(code) {
  try {
    execFileSync(firstCCompiler(), ['-x', 'c', '-std=c11', '-Wall', '-Wextra', '-Werror', '-fsyntax-only', '-'], {
      input: code,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, stderr: '' };
  } catch (err) {
    return { ok: false, stderr: String(err?.stderr ?? err?.message ?? err) };
  }
}

function makeClosureResult(lines, extra = {}) {
  return {
    lines,
    pseudocode: lines.map((l) => `${'    '.repeat(l.indent || 0)}${l.text}`).join('\n'),
    ...extra,
  };
}

function makeFn(pseudocode, extra = {}) {
  const sigLine = pseudocode
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^[A-Za-z_][A-Za-z0-9_\s*]*\s+[A-Za-z_][A-Za-z0-9_]*\s*\([^;{}]*\)\s*$/.test(l));
  return {
    address: 0x1000n,
    name: 'sample',
    signature: sigLine ?? pseudocode.split(/\r?\n/, 1)[0],
    pseudocode,
    ...extra,
  };
}

function makeCallIr(target, name, callPrototype = null) {
  return { op: 'call', target, name, callPrototype };
}

test('hexIntrinsicHelperDef emits C11 warning-free __arm64_nzcv_fsub_(32|64) helpers and achieves faithful TU', () => {
  const res = makeClosureResult([
    { kind: 'sig', indent: 0, text: 'int cmp_fp(uint64 a, uint64 b)', row: 0, addr: 0x1000n },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: 'if (__arm64_nzcv_fsub_lt_64(a, b)) return 1;' },
    { kind: 'stmt', indent: 1, text: 'if (__arm64_nzcv_fsub_ge_32(a, b)) return 2;' },
    { kind: 'stmt', indent: 1, text: 'if (__arm64_nzcv_fsub_vs_64(a, b)) return 3;' },
    { kind: 'stmt', indent: 1, text: 'return 0;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ]);
  closeFunctionOutput(res);

  assert.match(res.pseudocode, /static inline int __arm64_nzcv_fsub_lt_64\(uint64_t a, uint64_t b\)/);
  assert.match(res.pseudocode, /union \{ uint64_t u; double f; \} ua = \{ a \}, ub = \{ b \};/);
  assert.match(res.pseudocode, /static inline int __arm64_nzcv_fsub_ge_32\(uint64_t a, uint64_t b\)/);
  assert.match(res.pseudocode, /union \{ uint32_t u; float f; \} ua = \{ \(uint32_t\)a \}, ub = \{ \(uint32_t\)b \};/);
  assert.match(res.pseudocode, /static inline int __arm64_nzcv_fsub_vs_64\(uint64_t a, uint64_t b\)/);

  const strictClosure = c11StrictCompileOk(res.pseudocode);
  assert.equal(strictClosure.ok, true, strictClosure.stderr);

  const unit = buildCTranslationUnit([makeFn(res.pseudocode, { name: 'cmp_fp' })]);
  assert.equal(unit.functions[0].syntaxOnly, false, JSON.stringify(unit.unresolved));
  assert.match(unit.source, /static inline int __arm64_nzcv_fsub_lt_64\(uint64_t a, uint64_t b\)/);

  const strictTu = c11StrictCompileOk(unit.source);
  assert.equal(strictTu.ok, true, strictTu.stderr);
});

test('hexIntrinsicHelperDef supports 8/16/32/64-bit integer add/sub/and NZCV helpers without warnings', () => {
  const res = makeClosureResult([
    { kind: 'sig', indent: 0, text: 'int cmp_int_widths(uint64 a, uint64 b)', row: 0, addr: 0x1100n },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: 'int r = 0;' },
    { kind: 'stmt', indent: 1, text: 'r += __arm64_nzcv_add_cs_8(a, b);' },
    { kind: 'stmt', indent: 1, text: 'r += __arm64_nzcv_sub_lt_16(a, b);' },
    { kind: 'stmt', indent: 1, text: 'r += __arm64_nzcv_and_eq_8(a, b);' },
    { kind: 'stmt', indent: 1, text: 'r += __arm64_nzcv_add_vs_16(a, b);' },
    { kind: 'stmt', indent: 1, text: 'r += __arm64_nzcv_sub_ge_32(a, b);' },
    { kind: 'stmt', indent: 1, text: 'r += __arm64_nzcv_and_ne_64(a, b);' },
    { kind: 'stmt', indent: 1, text: 'return r;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ]);
  closeFunctionOutput(res);

  assert.match(res.pseudocode, /static inline int __arm64_nzcv_add_cs_8\(uint64_t a, uint64_t b\) \{ uint8_t ua = \(uint8_t\)a, ub = \(uint8_t\)b;.*>> 7/);
  assert.match(res.pseudocode, /static inline int __arm64_nzcv_sub_lt_16\(uint64_t a, uint64_t b\) \{ uint16_t ua = \(uint16_t\)a, ub = \(uint16_t\)b;.*>> 15/);
  assert.match(res.pseudocode, /static inline int __arm64_nzcv_and_eq_8\(uint64_t a, uint64_t b\)/);

  const strictClosure = c11StrictCompileOk(res.pseudocode);
  assert.equal(strictClosure.ok, true, strictClosure.stderr);

  const unit = buildCTranslationUnit([makeFn(res.pseudocode, { name: 'cmp_int_widths' })]);
  assert.equal(unit.functions[0].syntaxOnly, false, JSON.stringify(unit.unresolved));

  const strictTu = c11StrictCompileOk(unit.source);
  assert.equal(strictTu.ok, true, strictTu.stderr);
});

test('applyLabelHygiene inserts empty statement for same-line labels before } and declarations without touching strings, comments, or ternaries', () => {
  const res = makeClosureResult([
    { kind: 'sig', indent: 0, text: 'int inline_labels(int a, int b)', row: 0, addr: 0x1200n },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: 'const char *msg = "loc_1: int x = 1;";' },
    { kind: 'stmt', indent: 1, text: '/* loc_fake: int y = 2; */' },
    { kind: 'stmt', indent: 1, text: 'int t = a ? b : 0;' },
    { kind: 'stmt', indent: 1, text: '(void)msg;' },
    { kind: 'stmt', indent: 1, text: 'if (a == 1) goto loc_1;' },
    { kind: 'stmt', indent: 1, text: 'if (a == 2) goto loc_expr;' },
    { kind: 'stmt', indent: 1, text: 'if (a == 3) goto loc_end;' },
    { kind: 'stmt', indent: 1, text: 'switch (a) {' },
    { kind: 'stmt', indent: 2, text: 'case 0: int x = 1; (void)x; break;' },
    { kind: 'stmt', indent: 2, text: 'default: }' },
    { kind: 'stmt', indent: 1, text: 'loc_1: int z = 2; (void)z;' },
    { kind: 'stmt', indent: 1, text: 'loc_expr: t += 1;' },
    { kind: 'stmt', indent: 1, text: 'return t;' },
    { kind: 'stmt', indent: 1, text: 'loc_end: }' },
  ]);
  closeFunctionOutput(res);

  assert.ok(res.pseudocode.includes('case 0: ; int x = 1; (void)x; break;'), res.pseudocode);
  assert.ok(res.pseudocode.includes('default: ; }'), res.pseudocode);
  assert.ok(res.pseudocode.includes('loc_1: ; int z = 2; (void)z;'), res.pseudocode);
  assert.ok(res.pseudocode.includes('loc_end: ; }'), res.pseudocode);
  // Untouched cases
  assert.ok(res.pseudocode.includes('const char *msg = "loc_1: int x = 1;";'));
  assert.ok(res.pseudocode.includes('/* loc_fake: int y = 2; */'));
  assert.ok(res.pseudocode.includes('int t = a ? b : 0;'));
  assert.ok(res.pseudocode.includes('loc_expr: t += 1;'));

  assert.doesNotThrow(() => execFileSync(firstCCompiler(), ['-x', 'c', '-std=c11', '-fsyntax-only', '-'],
    { input:res.pseudocode, stdio:['pipe', 'pipe', 'pipe'] }));

  // Strictly idempotent on second call
  const once = res.pseudocode;
  closeFunctionOutput(res);
  assert.equal(res.pseudocode, once);
});

test('SAFE_COMPILER_BUILTINS permits __builtin_expect and __builtin_unreachable in faithful TU', () => {
  const src = [
    'int check_builtin(int x)',
    '{',
    '  if (__builtin_expect(x != 0, 1)) {',
    '    return x;',
    '  }',
    '  __builtin_unreachable();',
    '}',
  ].join('\n');
  const unit = buildCTranslationUnit([makeFn(src, { name: 'check_builtin' })]);
  assert.equal(unit.functions[0].syntaxOnly, false, JSON.stringify(unit.unresolved));
  assert.ok(!unit.source.includes('extern uint64_t __builtin_expect'));
  assert.ok(!unit.source.includes('extern uint64_t __builtin_unreachable'));
});

test('knownAliases permits __int128 and __fp16 without uncovered-identifier rejection', () => {
  const src = [
    'uint64 use_ext_types(uint64 a)',
    '{',
    '  __int128 wide = (__int128)a;',
    '  __fp16 *hp = (__fp16 *)0;',
    '  (void)hp;',
    '  return (uint64)wide;',
    '}',
  ].join('\n');
  const unit = buildCTranslationUnit([makeFn(src, { name: 'use_ext_types' })]);
  assert.equal(unit.functions[0].syntaxOnly, false, JSON.stringify(unit.unresolved));
});

test('zero-arg (void) callees are accepted in faithful TU while explicit /* arguments unknown */ and non-zero arity remain rejected', () => {
  const okSrc = [
    'uint64 call_zero(void)',
    '{',
    '  return get_zero() + helper_zero();',
    '}',
  ].join('\n');
  const helperSrc = [
    'uint64 helper_zero(void)',
    '{',
    '  return 42;',
    '}',
  ].join('\n');
  const okUnit = buildCTranslationUnit([
    makeFn(okSrc, {
      address: 0x2000n,
      name: 'call_zero',
      ir: {
        instructions: [
          makeCallIr(0x3000n, 'get_zero', { returnType: 'uint64_t', parameters: [], exact: true }),
          makeCallIr(0x2100n, 'helper_zero'),
        ],
      },
    }),
    makeFn(helperSrc, { address: 0x2100n, name: 'helper_zero' }),
  ]);
  assert.equal(okUnit.functions[0].syntaxOnly, false, JSON.stringify(okUnit.unresolved));
  assert.equal(okUnit.functions[1].syntaxOnly, false, JSON.stringify(okUnit.unresolved));

  // Explicit /* arguments unknown */ comment must still fail against (void) prototype
  const unknownCommentSrc = [
    'uint64 call_unknown(void)',
    '{',
    '  return get_zero(/* arguments unknown */);',
    '}',
  ].join('\n');
  const unknownUnit = buildCTranslationUnit([
    makeFn(unknownCommentSrc, {
      address: 0x2200n,
      name: 'call_unknown',
      ir: {
        instructions: [
          makeCallIr(0x3000n, 'get_zero', { returnType: 'uint64_t', parameters: [], exact: true }),
        ],
      },
    }),
  ]);
  assert.equal(unknownUnit.functions[0].syntaxOnly, true);
  assert.ok(unknownUnit.unresolved.some((u) => u.reason === 'arity-unknown-call-contradicts-prototype:get_zero'));

  // Non-zero arity prototype called with () must still fail
  const mismatchSrc = [
    'uint64 call_mismatch(void)',
    '{',
    '  return need_one();',
    '}',
  ].join('\n');
  const mismatchUnit = buildCTranslationUnit([
    makeFn(mismatchSrc, {
      address: 0x2300n,
      name: 'call_mismatch',
      ir: {
        instructions: [
          makeCallIr(0x3100n, 'need_one', { returnType: 'uint64_t', parameters: [{ type: 'uint64_t', name: 'a' }], exact: true }),
        ],
      },
    }),
  ]);
  assert.equal(mismatchUnit.functions[0].syntaxOnly, true);
  assert.ok(mismatchUnit.unresolved.some((u) => u.reason === 'arity-unknown-call-contradicts-prototype:need_one'));
});

test('fallbackArrayGlobals accepts & global_X, &(global_X), sizeof(global_X) while rejecting scalar assignment and && global_X', () => {
  const okSrc = [
    'uint64 addr_and_size(void)',
    '{',
    '  void *p1 = & global_5000;',
    '  void *p2 = &(global_5000);',
    '  uint64 sz = sizeof(global_5000);',
    '  (void)p1;',
    '  (void)p2;',
    '  return sz;',
    '}',
  ].join('\n');
  const okUnit = buildCTranslationUnit([makeFn(okSrc, { name: 'addr_and_size' })]);
  assert.equal(okUnit.functions[0].syntaxOnly, false, JSON.stringify(okUnit.unresolved));

  // Existing contract: untyped scalar assignment global_5000 = 1; must stay syntaxOnly
  const scalarAssignSrc = [
    'void write_untyped_global(void)',
    '{',
    '  global_5000 = 1;',
    '}',
  ].join('\n');
  const scalarUnit = buildCTranslationUnit([makeFn(scalarAssignSrc, { name: 'write_untyped_global' })]);
  assert.equal(scalarUnit.functions[0].syntaxOnly, true);
  assert.ok(scalarUnit.unresolved.some((u) => u.reason === 'global-byte-array-fallback-usage-unsupported:global_5000'));

  // Logical AND `&& global_5000` must NOT be misclassified as address-of
  const logicalAndSrc = [
    'int check_and(int cond)',
    '{',
    '  return cond && global_5000;',
    '}',
  ].join('\n');
  const logicalUnit = buildCTranslationUnit([makeFn(logicalAndSrc, { name: 'check_and' })]);
  assert.equal(logicalUnit.functions[0].syntaxOnly, true);
  assert.ok(logicalUnit.unresolved.some((u) => u.reason === 'global-byte-array-fallback-usage-unsupported:global_5000'));
});

test('hasRawObjcMessageSyntax skips C11 chained designated initializers while still rejecting real ObjC messages', () => {
  const chainedSrc = [
    'typedef struct { uint64 field; uint64 a; } hex_struct_entry;',
    'uint64 init_chained(void)',
    '{',
    '  hex_struct_entry arr[2] = { [0].field = 1, [(int)1].a = 2 };',
    '  return arr[0].field + arr[1].a;',
    '}',
  ].join('\n');
  const chainedUnit = buildCTranslationUnit([makeFn(chainedSrc, { name: 'init_chained' })]);
  assert.equal(chainedUnit.functions[0].syntaxOnly, false, JSON.stringify(chainedUnit.unresolved));

  const nestedArraySrc = [
    'uint64 init_nested_idx(void)',
    '{',
    '  uint64 mat[2][2] = { [(int)0][1] = 7 };',
    '  return mat[0][1];',
    '}',
  ].join('\n');
  const nestedUnit = buildCTranslationUnit([makeFn(nestedArraySrc, { name: 'init_nested_idx' })]);
  assert.equal(nestedUnit.functions[0].syntaxOnly, false, JSON.stringify(nestedUnit.unresolved));

  // Real ObjC message must still be rejected
  const objcSrc = [
    'uint64 call_objc(id obj)',
    '{',
    '  return [obj doWork:1];',
    '}',
  ].join('\n');
  const objcUnit = buildCTranslationUnit([makeFn(objcSrc, { name: 'call_objc' })]);
  assert.equal(objcUnit.functions[0].syntaxOnly, true);
  assert.ok(objcUnit.unresolved.some((u) => u.reason === 'objc-message-syntax-unavailable'));
});

test('hasStatementMacroCallShape permits qualified function pointer calls like (* const fp)(args)', () => {
  const src = [
    'uint64 call_qual_fp(uint64 a1)',
    '{',
    '  uint64 (*fp)(uint64) = 0;',
    '  return (* const fp)(a1);',
    '}',
  ].join('\n');
  const unit = buildCTranslationUnit([makeFn(src, { name: 'call_qual_fp' })]);
  assert.equal(unit.functions[0].syntaxOnly, false, JSON.stringify(unit.unresolved));
});

test('existing contract: undefined goto label remains syntaxOnly', () => {
  const src = [
    'uint64 bad_goto(uint64 a1)',
    '{',
    '  if (a1) goto somewhere;',
    '  return 0;',
    '}',
  ].join('\n');
  const unit = buildCTranslationUnit([makeFn(src, { name: 'bad_goto' })]);
  assert.equal(unit.functions[0].syntaxOnly, true);
  assert.ok(unit.unresolved.some((u) => u.reason === 'goto-syntax-unavailable'));
});

test('sanitizeFloatPointerCasts inserts (uintptr_t) when a float/double expression is cast to a pointer', () => {
  const closed = closeFunctionOutput({
    lines: [
      { kind: 'sig', indent: 0, text: 'void fn_fp_ptr(double d0)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: '*(uint8_t *)(d0) = 0;' },
      { kind: 'stmt', indent: 1, text: '*(uint32_t *)(d0 + 1.0) = 1;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ],
  });
  const text = closed.lines.map((l) => l.text).join('\n');
  assert.match(text, /\(uint8_t \*\)\(uintptr_t\)\(d0\)/);
  assert.match(text, /\(uint32_t \*\)\(uintptr_t\)\(d0 \+ 1\.0\)/);
  const tu = buildCTranslationUnit([
    { address: 0x20000n, name: 'fn_fp_ptr', signature: 'void fn_fp_ptr(double d0)', pseudocode: text },
  ]);
  assert.equal(tu.functions[0].syntaxOnly, false);
  const cCheck = c11StrictCompileOk(tu.source);
  assert.equal(cCheck.ok, true, cCheck.stderr);
});

test('REG-TU-ALIGNAS-LOCAL: aligned stack storage is a declaration, never a callee', () => {
  const body = '{\n    _Alignas(16) uint8_t buf[16] = {0};\n    return buf[1];\n}';
  const unit = buildCTranslationUnit([makeFn('int read_buf(void)\n' + body)]);
  assert.deepEqual(unit.unresolved, []);
  assert.equal(unit.functions[0].syntaxOnly, false);
  assert.ok(unit.source.includes(body));
  assert.doesNotMatch(unit.source, /_Alignas\(__HEX_ANY_ARGS/);
  assert.ok(firstCCompiler());
  assert.equal(c11StrictCompileOk(unit.source).ok, true, unit.source);
  for (const bad of ['_Alignas(3)', '_Alignas(nonconstant)']) {
    const invalid = buildCTranslationUnit([makeFn('int read_buf(void)\n' + body.replace('_Alignas(16)', bad))]);
    assert.equal(invalid.functions[0].syntaxOnly, true, invalid.source);
  }
});

test('REG-TU-SETJMP-LOCAL: keep the standard macro and its buffer type without an incompatible fallback', () => {
  const body = '{\n    jmp_buf env;\n    if (setjmp(env)) return 1;\n    longjmp(env, 1);\n}';
  const source = '#include <setjmp.h>\nint resume(void)\n' + body;
  for (const ir of [null, { instructions: [makeCallIr(0x2000n, '_setjmp')] }, { instructions: [makeCallIr(0x2000n, 'setjmp'), makeCallIr(0x3000n, 'longjmp')] }]) {
    const unit = buildCTranslationUnit([makeFn(source, { ir })]);
    assert.deepEqual(unit.unresolved, []);
    assert.equal(unit.functions[0].syntaxOnly, false);
    assert.ok(unit.source.includes(body));
    assert.equal(unit.source.split('#include <setjmp.h>').length, 2);
    assert.doesNotMatch(unit.source, /(?:setjmp|longjmp)\(__HEX_ANY_ARGS/);
    assert.ok(firstCCompiler());
    assert.equal(c11StrictCompileOk(unit.source).ok, true, unit.source);
  }
  const direct = buildCTranslationUnit([makeFn(source.replace('setjmp(env)', '_setjmp(env)'))]);
  assert.equal(direct.completeness, 'complete', direct.source);
  assert.ok(direct.source.includes('if (_setjmp(env))'));
  assert.equal(c11StrictCompileOk(direct.source).ok, true, direct.source);
  const unknown = buildCTranslationUnit([makeFn(source.replace('setjmp(env)', 'setjmp(/* arguments unknown */)'))]);
  assert.equal(unknown.functions[0].syntaxOnly, true, unknown.source);
  assert.match(unknown.source, /arity-unknown-call-contradicts-stdlib:setjmp/);
});

test('REG-TU-JUMP-CONTEXT: keep unsupported setjmp expressions visible and explicitly unverified', () => {
  for (const statement of ['return setjmp(env);',
    'int ret = setjmp(env);\n    if (ret) return ret;\n    longjmp(env, 1);',
    'if (setjmp(env) + 1) return 1;\n    return 0;']) {
    const unit = buildCTranslationUnit([makeFn(`int resume(void)\n{\n    jmp_buf env;\n    ${statement}\n}`)]);
    assert.equal(unit.completeness, 'partial', unit.source);
    assert.ok(unit.source.includes(statement));
    assert.match(unit.source, /unsupported-setjmp-context/);
  }
  const unknown = buildCTranslationUnit([makeFn('int resume(void *env)\n{\n    if (_setjmp(env)) return 1;\n    return 0;\n}')]);
  assert.equal(unknown.completeness, 'partial', unknown.source);
  assert.match(unknown.source, /unverified-jump-buffer/);
  const abi = buildCTranslationUnit([makeFn('int resume(jmp_buf env)\n{\n    if (setjmp(env)) return 1;\n    return 0;\n}',
    {ir:{instructions:[makeCallIr(0x8000n, '_setjmp', {returnType:'double', args:[]})]}})]);
  assert.match(abi.source, /unverified-setjmp-import/);
});

test('REG-TU-JUMP-IMPORT-ABI: standard header cannot certify contradictory jump imports', t => {
  const code = 'int resume(void)\n{\n    jmp_buf env;\n    if (setjmp(env)) return 1;\n    longjmp(env, 1);\n}';
  const build = (...calls) => buildCTranslationUnit([makeFn(code, {
    ir:{instructions:calls.map(([name, prototype], i) => makeCallIr(0x8000n + BigInt(i*4), name, prototype))},
  })]);
  const saved = {returnType:'int', returnsValue:true, args:[{type:'void*'}]};
  const resumed = {returnType:'void', returnsValue:false, args:[{type:'void*'}, {type:'int'}]};
  for (const [name, good, reason] of [
    ['setjmp', saved, 'unverified-setjmp-import'],
    ['_setjmp', saved, 'unverified-setjmp-import'],
    ['longjmp', resumed, 'unverified-longjmp-import'],
  ]) {
    for (const bad of [
      {...good, returnType:'double'},
      {...good, args:[]},
      {...good, variadic:true},
      {...good, returnsValue:!good.returnsValue},
      ...good.args.flatMap((_, i) => [
        {...good, args:good.args.map((arg, j) => i === j ? {type:'double'} : arg)},
        {...good, args:good.args.map((arg, j) => i === j ? {type:arg.type,cType:'volatile float'} : arg)},
      ]),
    ]) {
      const unit = build([name,bad]);
      assert.equal(unit.completeness, 'partial', name + ': ' + unit.source);
      assert.equal(unit.functions[0].syntaxOnly, false, unit.source);
      assert.ok(unit.unresolved.some(row => row.reason === reason), unit.source);
      assert.ok(unit.source.includes('longjmp(env, 1);'));
    }
  }
  // With compatible declarations, the real jump still returns twice.
  const dir = mkdtempSync(join(tmpdir(), 'hex-jump-import-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  for (const entry of ['setjmp','_setjmp']) {
    const unit = build([entry,saved],['longjmp',resumed]);
    assert.equal(unit.completeness,'complete',unit.source);
    for (const opt of ['-O0','-O2']) {
      const exe = join(dir, entry + opt);
      execFileSync(firstCCompiler(), ['-x','c','-std=c11',opt,'-Wall','-Wextra','-Werror','-','-o',exe],
        {input:unit.source + 'int main(void) { return resume() != 1; }'});
      execFileSync(exe);
    }
  }
});

test('REG-TU-JUMP-LIFETIME: shadowed or modified storage cannot certify returns-twice state', () => {
  const cases = [
    ['void *env', '{ jmp_buf env; (void)env; }\n    if (setjmp(env)) return 1;\n    return 0;', 'unverified-jump-buffer'],
    ['void', 'jmp_buf env;\n    int value = 0;\n    if (setjmp(env)) return value;\n    value = 15;\n    longjmp(env, 1);', 'unverified-returns-twice-state'],
    ['int x', 'jmp_buf env;\n    if (setjmp(env)) return x;\n    x++;\n    longjmp(env, 1);', 'unverified-returns-twice-state'],
  ];
  for (const [params, body, reason] of cases) {
    const unit = buildCTranslationUnit([makeFn(`int resume(${params})\n{\n    ${body}\n}`)]);
    assert.equal(unit.completeness, 'partial', unit.source);
    assert.ok(unit.unresolved.some(row => row.reason === reason), unit.source);
    assert.ok(unit.source.includes(body));
    assert.equal(unit.functions[0].syntaxOnly, false);
  }
});

test('REG-TU-JUMP-TARGET: only the initialized environment may be used, indirect effects stay unverified', () => {
  for (const [signature, body, issue] of [
    ['void', 'jmp_buf env;\n    jmp_buf other;\n    if (setjmp(env)) return 1;\n    longjmp(other, 1);', 'unverified-jump-target'],
    ['jmp_buf env, uint64_t address', 'if (setjmp(env)) return 1;\n    (*(void (*)(void))address)();\n    return 0;', 'unverified-returns-twice-state'],
    ['void', 'jmp_buf env;\n    longjmp(env, 1);', 'unverified-jump-target'],
    ['jmp_buf env', '(longjmp)(env, 1);', 'unverified-jump-target'],
    ['jmp_buf env', 'if (setjmp(env)) return 1;\n    longjmp(env, 1);', null],
  ]) {
    const unit = buildCTranslationUnit([makeFn(`#include <setjmp.h>\nint probe(${signature})\n{\n    ${body}\n}`)]);
    assert.equal(unit.completeness, issue ? 'partial' : 'complete', unit.source);
    if (issue) assert.ok(unit.unresolved.some(r => r.reason === issue), unit.source);
    assert.equal(unit.functions[0].syntaxOnly, false, unit.source);
    assert.ok(unit.source.includes(body));
  }
});

test('REG-TU-WORD-ALIAS keeps direct and indexed word access bodies and one exact alias', () => {
  const decl = 'typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;';
  const input = (name, expr, alias = decl) => ({
    name, address: name === 'first' ? 4096n : 4104n,
    pseudocode: ['#include <stdint.h>', alias, 'uint64_t ' + name + '(uint64_t* a1)',
      '{', '    return ' + expr + ';', '}', ''].join('\n'),
  });
  const direct = '*(__hex_alias_u64*)a1';
  const index = '(*(__hex_alias_u64*)&a1[1])';
  const tu = buildCTranslationUnit([input('first', direct), input('second', index)]);
  assert.deepEqual(tu.functions.map(fn => fn.syntaxOnly), [false, false]);
  assert.equal(tu.source.split(decl).length, 2);
  assert.ok(tu.source.includes('return ' + direct + ';'));
  assert.ok(tu.source.includes('return ' + index + ';'));
  assert.doesNotMatch(tu.source, /__builtin_trap|aligned\(__HEX_ANY_ARGS/);
  for (const cc of cCompilers()) {
    execFileSync(cc, ['-x', 'c', '-std=gnu11', '-Werror', '-fsyntax-only', '-'], { input: tu.source });
  }
  for (const malformed of [decl.replace('uint64_t', 'uint32_t'), decl.replace('may_alias', 'unused'),
    decl + ' int hidden;', '/*\n' + decl + '\n*/\nint unrelated;']) {
    const rejected = buildCTranslationUnit([input('first', direct, malformed)]);
    assert.equal(rejected.functions[0].syntaxOnly, true);
  }
});

test('REG-TU-WORD-ENTRY preserves verified entry values alongside word loads', () => {
  const make = (reg, prologue = '') => ({
    name: 'probe',
    pseudocode: [
      '#include <stdint.h>',
      'extern uint64_t __hex_entry_register(uint32_t); // implicit register value at entry',
      prologue + 'typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;',
      'uint64_t probe(uint64_t* p)',
      '{',
      '    uint64_t in_x29 = __hex_entry_register(' + reg + ');',
      '    return *(__hex_alias_u64*)p + in_x29;',
      '}',
    ].join('\n'),
  });
  const unit = buildCTranslationUnit([make(29)]);
  assert.equal(unit.functions[0].syntaxOnly, false, unit.source);
  assert.equal(unit.completeness, 'partial');
  assert.ok(unit.source.includes('return *(__hex_alias_u64*)p + in_x29;'));
  assert.equal(unit.source.split('extern uint64_t __hex_entry_register(uint32_t);').length, 2);
  for (const cc of cCompilers()) {
    execFileSync(cc, ['-x', 'c', '-std=gnu11', '-Werror', '-fsyntax-only', '-'], { input: unit.source });
  }
  for (const bad of [make(30), make(29, 'int unrelated;\n')]) {
    assert.equal(buildCTranslationUnit([bad]).functions[0].syntaxOnly, true);
  }
});

test('PR #10308: compose exact call declarations, word access, and ordered FP with no supplied signature', t => {
  const alias = 'typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;';
  const call = 'extern void __stack_chk_fail(void);';
  const add = `static inline float hex_ordered_fadd_sample(float a, float b) {
#if defined(__aarch64__)
    float r;
    __asm__ volatile("fadd %s0, %s1, %s2" : "=w"(r) : "w"(a), "w"(b));
    return r;
#else
    volatile float x = a, y = b, r = x + y;
    return r; /* Host NaN priority is target-specific. */
#endif
}`;
  const pack = (prefix, op) => buildCTranslationUnit([{ pseudocode:
    `#include <stdint.h>\n${prefix}\nfloat sample(const uint64_t* p, float y)\n{\n    return ${op};\n}\n` }]);
  const word = '*(const __hex_alias_u64*)p';
  const sum = `hex_ordered_fadd_sample((float)${word}, y)`;
  const dir = mkdtempSync(join(tmpdir(), 'hex-word-fp-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  for (const [prefix, op] of [[call + '\n' + alias, `(float)${word} + y`],
    [alias + '\n' + add, sum], [[call, alias, add].join('\n'), sum]]) {
    const unit = pack(prefix, op);
    assert.equal(unit.functions[0].name, 'sample', unit.source);
    assert.equal(unit.functions[0].syntaxOnly, false, unit.source);
    assert.equal(unit.completeness, 'complete', unit.source);
    assert.ok(unit.source.includes('return ' + op + ';'));
    assert.equal(unit.source.split(alias).length, 2);
    assert.equal(unit.source.includes(add), op === sum);
    const driver = 'int main(void) { uint64_t p[] = {0, 7, 64}; return sample(p,-0.5f) != -0.5f || sample(p+1,0.25f) != 7.25f || sample(p+2,-2.0f) != 62.0f; }';
    const exe = join(dir, 'sample');
    execFileSync(firstCCompiler(), ['-x', 'c', '-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', '-', '-o', exe], { input:unit.source + driver });
    execFileSync(exe);
  }
  // Retaining a body must not certify an unrelated external helper when
  // its binding is unknown.
  const unknownCall = pack([call, alias].join('\n'), `(__stack_chk_fail(), (float)${word} + y)`);
  assert.equal(unknownCall.completeness, 'partial');
  assert.ok(unknownCall.unresolved.some(row => row.subject === '__stack_chk_fail'));
  for (const changed of [add.replace('x + y', 'y - x'), 'extern int other(void);\n' + add,
    add + '\n' + alias]) {
    const bad = pack([call, alias, changed].join('\n'), sum);
    assert.equal(bad.functions[0].syntaxOnly, true, bad.source);
    assert.doesNotMatch(bad.source, /return hex_ordered_fadd_sample/);
  }
});

test('REG-FP-REDUCTION-VIEWS: standalone return choices do not publish a TU prototype or helpers', () => {
  const projection = {
    name: 'measure', address: 0x4000n, lossReasons: ['ambiguous-return'],
    signature: 'float measure(void* a1, uint64_t a2)',
    pseudocode: `#include <stdint.h>
static inline float hex_ordered_fdiv_measure(float a, float b) {
#if defined(__aarch64__)
    return a / b;
#else
    volatile float x = a, y = b;
    return x / y;
#endif
}
#if defined(HEX_A64_RETURN_FP) && defined(HEX_A64_RETURN_X0)
#error Select only one return bank
#endif
#ifdef HEX_A64_RETURN_X0
/* unresolved GP/FP return */ int64_t measure(void* a1, uint64_t a2)
#else
#ifndef HEX_A64_RETURN_FP
#pragma message("Unresolved GP/FP return. Using a file-local FP projection.")
static
#endif
/* unresolved GP/FP return */ float measure(void* a1, uint64_t a2)
#endif
{
    volatile float reduced = hex_ordered_fdiv_measure(1.0f, (float)a2);
#ifdef HEX_A64_RETURN_X0
    return (int64_t)a1;
#else
    return reduced;
#endif
}`,
  };
  const reader = {
    name: 'read_message', address: 0x5000n,
    pseudocode: 'int32_t read_message(void)\n{\n    return message;\n}\n',
    ir: { instructions: [{ loc: { kind: 'global', address: 0x6000n, name: 'message', size: 4 } }] },
    globalEvidence: [{ address: 0x6000n, name: 'message', type: 'int32_t', size: 4 }],
  };
  const unit = buildCTranslationUnit([projection, reader], {
    symbolFor: a => BigInt(a) === 0x6000n ? 'message' : null,
  });
  assert.equal(unit.functions[0].syntaxOnly, true);
  assert.equal(unit.functions[1].syntaxOnly, false);
  assert.match(unit.source, /extern int32_t message;/);
  assert.doesNotMatch(unit.source, /\b(?:message|defined|hex_ordered_fdiv_measure|measure)\s*\(/);
  assert.ok(unit.unresolved.some(r => r.kind === 'syntax-only-function-body'));
  const strict = c11StrictCompileOk(unit.source);
  assert.ok(strict.ok, strict.stderr);

  // An ordinary call with a similar name still needs its declaration.
  const ordinary = buildCTranslationUnit([{
    name: 'f', address: 0x7000n, lossReasons: ['ambiguous-return'],
    pseudocode: 'uint64_t f(void)\n{\n/*\n#ifdef HEX_A64_RETURN_X0\n#ifndef HEX_A64_RETURN_FP\n*/\n    return message();\n}\n',
  }]);
  assert.match(ordinary.source, /uint64_t message\(__HEX_ANY_ARGS\)/);
});

test('REG-TU-ORDERED-FP: retain typed arithmetic without declaring preprocessor names or capturing callers', () => {
  const add = `static inline float hex_ordered_fadd_lifted(float a, float b) {
#if defined(__aarch64__)
    float r;
    __asm__ volatile("fadd %s0, %s1, %s2" : "=w"(r) : "w"(a), "w"(b));
    return r;
#else
    volatile float x = a, y = b, r = x + y;
    return r; /* Host NaN priority is target-specific. */
#endif
}`;
  const signature = 'float lifted(float fa1, float fa2)';
  const pseudocode = `#include <stdint.h>
${add}
${signature}
{
    return hex_ordered_fadd_lifted(fa1, fa2);
}
`;
  const lifted = { name:'lifted', address:0x1000n, pseudocode };
  const unit = buildCTranslationUnit([lifted]);
  assert.equal(unit.completeness, 'complete');
  assert.equal(unit.functions[0].syntaxOnly, false);
  assert.deepEqual(unit.unresolved, []);
  assert.equal(unit.source.split(add).length, 2);
  assert.match(unit.source, /return hex_ordered_fadd_lifted\(fa1, fa2\);/);
  assert.doesNotMatch(unit.source, /__builtin_trap|__HEX_ANY_ARGS/);
  const strict = c11StrictCompileOk(unit.source);
  assert.ok(strict.ok, strict.stderr);

  // A guarded NEON prelude remains unsupported. The adjacent ordered
  // definitions still supply no evidence of external callees.
  const guarded = `#ifndef HEX_A64_Q_COPY
#define HEX_A64_Q_COPY
static inline unsigned __int128 __hex_a64_load_q(const void* p) {
    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;
}
#endif
`;
  const noArgs = 'float lifted(void)';
  const compound = buildCTranslationUnit([{ ...lifted, signature:noArgs,
    pseudocode:pseudocode.replace(add, guarded + add).replace(signature, noArgs)
      .replace('(fa1, fa2)', '(1.0f, 2.0f)') }]);
  assert.equal(compound.completeness, 'partial');
  assert.equal(compound.functions[0].syntaxOnly, true);
  assert.doesNotMatch(compound.source, /\b(?:defined|hex_ordered_fadd_lifted)\s*\(/);
  assert.ok(!compound.unresolved.some(row => ['defined', 'hex_ordered_fadd_lifted'].includes(row.subject)));
  const compoundStrict = c11StrictCompileOk(compound.source);
  assert.ok(compoundStrict.ok, compoundStrict.stderr);

  const paired = buildCTranslationUnit([lifted, { name:'other', address:0x2000n,
    pseudocode:pseudocode.replace('float lifted(', 'float other(') }]);
  assert.equal(paired.completeness, 'complete');
  assert.equal(paired.source.split(add).length, 2);
  const pairedStrict = c11StrictCompileOk(paired.source);
  assert.ok(pairedStrict.ok, pairedStrict.stderr);

  for (const changed of [pseudocode.replace('x + y', 'y - x'),
    pseudocode.replace('fadd %s0', 'fsub %s0'), pseudocode.replace('(fa1, fa2)', '(fa1)')]) {
    const bad = buildCTranslationUnit([{ ...lifted, signature, pseudocode:changed }]);
    assert.equal(bad.functions[0].syntaxOnly, true);
    assert.ok(!bad.source.includes('y - x') && !bad.source.includes('fsub %s0'));
  }
  const ordinary = { name:'other', address:0x2000n,
    pseudocode:'uint64_t other(void)\n{\n    return hex_ordered_fadd_lifted();\n}\n' };
  const conflict = buildCTranslationUnit([lifted, ordinary]);
  assert.equal(conflict.functions[0].syntaxOnly, true);
  assert.ok(conflict.unresolved.some(row => row.subject === 'hex_ordered_fadd_lifted'));
  assert.doesNotMatch(conflict.source, /static inline float hex_ordered_fadd_lifted/);
});
