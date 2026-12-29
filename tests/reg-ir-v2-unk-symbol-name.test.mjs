// REG-IR-V2-UNK-SYMBOL-NAME
//
// Found by using the app on a clang-18 -O2 ARM64 ELF built from
//   int garr[16]; int get_arr(int i){ return garr[i & 15] * 3; }
// (symbol garr @ 0x220368):
//   and w8, w0, #0xf ; nop ; adr x9, 0x220368 ; ldr w8, [x9, w8, uxtw #2]
//   add w0, w8, w8, lsl #1 ; ret
// The IR v2 printer spells the array's address `unk_220368` and nothing put the
// symbol table's name back, so the WASM path showed `unk_220368` (backed by
// `__hex_unk_seg_220368`) where the JS path showed `garr`. Expected: an
// `unk_<hex>` used as an address and starting exactly at a symbol takes the
// symbol's name; scalars, collisions and non-identifiers keep `unk_`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyIrV2UnkSymbolNames,
  initHexEngineWasmAsync,
  nameIrV2UnkGlobals,
  wasmDecompileArm64Function,
} from '../js/core/hex-engine-bridge.js';

// Minimal ELF64 with one writable PT_LOAD so the IR v2 globals materialize.
function elfWithData(vaddr, bytes) {
  const ehdr = 64;
  const phdr = 56;
  const start = ehdr + phdr;
  const buf = new Uint8Array(start + bytes);
  const dv = new DataView(buf.buffer);
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  dv.setUint16(16, 2, true); // ET_EXEC
  dv.setUint16(18, 183, true); // EM_AARCH64
  dv.setUint32(20, 1, true);
  dv.setBigUint64(32, BigInt(ehdr), true);
  dv.setUint16(52, ehdr, true);
  dv.setUint16(54, phdr, true);
  dv.setUint16(56, 1, true);
  dv.setUint16(58, 64, true);
  dv.setUint32(ehdr, 1, true); // PT_LOAD
  dv.setUint32(ehdr + 4, 6, true); // R | W
  dv.setBigUint64(ehdr + 8, BigInt(start), true);
  dv.setBigUint64(ehdr + 16, BigInt(vaddr), true);
  dv.setBigUint64(ehdr + 24, BigInt(vaddr), true);
  dv.setBigUint64(ehdr + 32, BigInt(bytes), true);
  dv.setBigUint64(ehdr + 40, BigInt(bytes), true);
  dv.setBigUint64(ehdr + 48, 0x1000n, true);
  return buf;
}

const GET_ARR = [0x12000c08, 0xd503201f, 0x10080e29, 0xb8685928, 0x0b080500, 0xd65f03c0];

function decompileGetArr(symbolFor) {
  const res = wasmDecompileArm64Function({
    words: Uint32Array.from(GET_ARR),
    baseAddr: 0x21019cn,
    funcName: 'get_arr',
    fileBytes: elfWithData(0x220000, 0x1000),
    symbolFor,
  });
  assert.ok(res && typeof res.pseudocode === 'string', 'the WASM path produced output');
  return res;
}

test('REG-IR-V2-UNK-SYMBOL-NAME: the WASM path names a global array after its symbol', async () => {
  await initHexEngineWasmAsync();
  const unnamed = decompileGetArr(null).pseudocode;
  assert.match(unnamed, /^#define unk_220368 \(__hex_live_220368 \+ 0\)$/m, 'negative control: no symbol keeps unk_');
  const res = decompileGetArr((a) => (BigInt(a) === 0x220368n ? 'garr' : null));
  const code = res.pseudocode;
  assert.match(code, /extern unsigned char __hex_live_220368\[\] __asm__\("unk_220368"\)/, 'link label retains VA, independent of the visible name');
  assert.doesNotMatch(code.replace('"unk_220368"', '""'), /\bunk_220368\b/, code);
  assert.match(code, /^#define garr \(__hex_live_220368 \+ 0\)$/m, code);
  assert.match(code, /\(uint64_t\)garr \+/, code);
  // Pure renaming: same number of lines, so the line/source map is unchanged.
  assert.equal(code.split('\n').length, unnamed.split('\n').length);
  assert.ok(res.lines.some((l) => /\bgarr\b/.test(String(l.text ?? ''))), 'structured lines are renamed too');
});

test('REG-IR-V2-UNK-SYMBOL-NAME: scalars, collisions and non-identifiers keep the unk_ spelling', () => {
  const sym = (map) => (a) => map[BigInt(a)] ?? null;
  const text = [
    '#define unk_220368 (__hex_unk_seg_220368 + 8)',
    '#define unk_2203a8 (__hex_unk_seg_220368 + 0x48)',
    'void f(int i) { *(uint32_t*)unk_2203a8 = ((uint32_t*)unk_220368)[i]; }',
  ].join('\n');
  // The array is renamed; the scalar (only ever `*(T *)unk_X`) is not.
  assert.equal(nameIrV2UnkGlobals(text, sym({ 0x220368n: 'garr', 0x2203a8n: 'gA' })), text.replace(/unk_220368\b/g, 'garr'));
  // An identifier already in the text is never reused.
  assert.equal(nameIrV2UnkGlobals(`${text}\nint garr;`, sym({ 0x220368n: 'garr' })), `${text}\nint garr;`);
  // Non-identifiers and keywords are refused.
  assert.equal(nameIrV2UnkGlobals(text, sym({ 0x220368n: 'g.arr' })), text);
  assert.equal(nameIrV2UnkGlobals(text, sym({ 0x220368n: 'int' })), text);
  // One name for two addresses is ambiguous.
  const two = `${text}\nvoid g(int i) { ((uint32_t*)unk_2203b0)[i] = 0; }`;
  assert.equal(nameIrV2UnkGlobals(two, sym({ 0x220368n: 'g', 0x2203b0n: 'g' })), two);
  // No resolver, no change; the post wrapper keeps lines in step.
  assert.equal(nameIrV2UnkGlobals(text, null), text);
  const post = { text, lines: text.split('\n') };
  applyIrV2UnkSymbolNames(post, sym({ 0x220368n: 'garr' }));
  assert.deepEqual(post.lines, post.text.split('\n'));
  assert.ok(post.text.includes('((uint32_t*)garr)[i]'));
});

test('REG-IR-V2-UNK-SYMBOL-NAME: ignores strings, comments, and C/libc keywords', () => {
  const sym = (map) => (a) => map[BigInt(a)] ?? null;
  const text = [
    '#define unk_220368 (__hex_unk_seg_220368 + 8)',
    '/* unk_220368 in comment */',
    'void f(int i) { const char *m = "unk_220368"; ((uint32_t*)unk_220368)[i] = m[0]; }',
  ].join('\n');
  const renamed = nameIrV2UnkGlobals(text, sym({ 0x220368n: 'garr' }));
  assert.ok(renamed.includes('/* unk_220368 in comment */'), renamed);
  assert.ok(renamed.includes('"unk_220368"'), renamed);
  assert.ok(renamed.includes('((uint32_t*)garr)[i]'), renamed);
  // C/libc reserved identifiers must be refused.
  for (const kw of ['memcpy', 'uint32_t', 'NULL', 'size_t', 'typeof', 'inline']) {
    assert.equal(nameIrV2UnkGlobals(text, sym({ 0x220368n: kw })), text, `keyword ${kw} must be rejected`);
  }
});

test('REG-IR-V2-UNK-SYMBOL-NAME: skips __attribute__((constructor)) reloc ctors, keeps offset casts, and classifies IR v2 prelude helpers', async () => {
  await initHexEngineWasmAsync();
  const sym = (map) => (a) => map[BigInt(a)] ?? null;
  // 1. Reloc constructor with __attribute__((constructor)) must not turn a scalar into an address use.
  const relocScalar = [
    '_Alignas(16) static uint8_t unk_2203a0[16] = { 0 };',
    'static __attribute__((constructor)) void __hex_reloc_unk_2203a0(void) {',
    '    uintptr_t p0 = 0;',
    '    __builtin_memcpy(unk_2203a0 + 0, &p0, sizeof(p0));',
    '}',
    'uint64_t f(void) { return *(uint64_t *)unk_2203a0; }',
  ].join('\n');
  assert.equal(nameIrV2UnkGlobals(relocScalar, sym({ 0x2203a0n: 'gScalar' })), relocScalar);

  // 2. Parenthesized pointer addition `*(uint32_t *)(unk_220368 + ...)` is an address use, not a scalar.
  const offsetAddr = [
    '#define unk_220368 (__hex_unk_seg_220360 + 8)',
    'uint32_t f(int i) { return *(uint32_t *)(unk_220368 + (uint64_t)i * 4); }',
  ].join('\n');
  assert.equal(
    nameIrV2UnkGlobals(offsetAddr, sym({ 0x220368n: 'garr' })),
    offsetAddr.replace(/unk_220368/g, 'garr'),
  );

  // 3. WASM line classifier must not tag prelude helper closing brace `}` as `sig`.
  const copyQ = wasmDecompileArm64Function({
    words: Uint32Array.from([0x3dc00000, 0x3d800020, 0xd65f03c0]),
    baseAddr: 0x210200n,
    funcName: 'copy_q',
  });
  assert.ok(copyQ && Array.isArray(copyQ.lines));
  const sigLines = copyQ.lines.filter((l) => l.kind === 'sig').map((l) => String(l.text || '').trim());
  assert.equal(sigLines.length, 1, `expected single sig line, got: ${JSON.stringify(sigLines)}`);
  assert.match(sigLines[0], /copy_q\s*\(/);
});

test('REG-IR-V2-UNK-SYMBOL-NAME: scalar arithmetic (*(T *)unk_X + 1, - 5, += 1) keeps unk_ spelling', () => {
  const sym = (a) => (BigInt(a) === 0x2203a8n ? 'gA' : null);
  for (const expr of [
    'return *(uint32_t *)unk_2203a8 + 1;',
    'return *(uint32_t *)unk_2203a8 - 5;',
    '*(uint32_t *)unk_2203a8 += 1; return 0;',
    // A-NEW-8: double-cast scalar dereference keeps unk_ spelling
    'return *(uint32_t *)(uintptr_t)unk_2203a8;',
    '*(uint64_t *)(void *)(uintptr_t)unk_2203a8 = 1; return 0;',
  ]) {
    const text = `#define unk_2203a8 (__hex_unk_seg_2203a0 + 8)\nuint32_t f(void) { ${expr} }`;
    assert.equal(nameIrV2UnkGlobals(text, sym), text, expr);
  }
});

test('REG-IR-V2-UNK-SYMBOL-NAME / A-NEW-8: skips priority/post-void reloc ctors and refuses math/stdint macros', () => {
  const sym = (map) => (a) => map[BigInt(a)] ?? null;
  for (const ctorHead of [
    'static __attribute__((constructor(101))) void __hex_reloc_unk_2203a0(void) {',
    'static void __attribute__((constructor(101))) __hex_reloc_unk_2203a0(void) {',
  ]) {
    const src = [
      '_Alignas(16) static uint8_t unk_2203a0[16] = { 0 };',
      ctorHead,
      '    __builtin_memcpy(unk_2203a0 + 0, &p0, sizeof(p0));',
      '}',
      'uint64_t f(void) { return *(uint64_t *)unk_2203a0; }',
    ].join('\n');
    assert.equal(nameIrV2UnkGlobals(src, sym({ 0x2203a0n: 'gScalar' })), src, ctorHead);
  }
  const arrSrc = '#define unk_220368 (__hex_unk_seg_220368 + 8)\nvoid f(int i) { ((uint32_t*)unk_220368)[i] = 1; }';
  for (const macro of ['isnan', 'isinf', 'isfinite', 'signbit', 'M_PI', 'INT32_C', 'FP_NAN']) {
    assert.equal(nameIrV2UnkGlobals(arrSrc, sym({ 0x220368n: macro })), arrSrc, `macro ${macro} must be rejected`);
  }
});

test('REG-IR-V2-UNK-SYMBOL-NAME / A-R2-3, A-R2-4, A-R2-7, B->A-1: shared POSIX/macro filter, parenthesized scalar cast, and linear-time relocCtorStartRe', () => {
  const sym = (map) => (a) => map[BigInt(a)] ?? null;
  const arrSrc = '#define unk_220368 (__hex_unk_seg_220368 + 8)\nvoid f(int i) { ((uint32_t*)unk_220368)[i] = 1; }';
  for (const reserved of ['INT_MAX', 'CHAR_BIT', 'open', 'time', 'div', 'abs', 'link', 'index', 'unknown']) {
    assert.equal(nameIrV2UnkGlobals(arrSrc, sym({ 0x220368n: reserved })), arrSrc, `reserved ${reserved} must be rejected`);
  }
  // A-R2-4: real user names like `sub_total` / `loc_count` are allowed.
  assert.match(nameIrV2UnkGlobals(arrSrc, sym({ 0x220368n: 'sub_total' })), /\bsub_total\b/);

  // A-R2-7: parenthesized cast scalar deref `*(uint32_t *)((uintptr_t)unk_2203a8)` keeps unk_ spelling,
  // while offset `*(uint32_t *)((uintptr_t)unk_2203a8 + 4)` still renames.
  const parenScalar = '#define unk_2203a8 (__hex_unk_seg_2203a0 + 8)\nuint32_t f(void) { return *(uint32_t *)((uintptr_t)unk_2203a8); }';
  assert.equal(nameIrV2UnkGlobals(parenScalar, sym({ 0x2203a8n: 'gA' })), parenScalar);
  const offsetAddr = '#define unk_2203a8 (__hex_unk_seg_2203a0 + 8)\nuint32_t f(void) { return *(uint32_t *)((uintptr_t)unk_2203a8 + 4); }';
  assert.match(nameIrV2UnkGlobals(offsetAddr, sym({ 0x2203a8n: 'gArr' })), /\bgArr\b/);

  // B->A-1: linear-time relocCtorStartRe (no exponential backtracking on long __attribute__((...)) non-reloc signature)
  const longAttr = `static __attribute__((${'noinline, '.repeat(400)}unused)) void other_helper(void) {}\n${arrSrc}`;
  const t0 = performance.now();
  const out = nameIrV2UnkGlobals(longAttr, sym({ 0x220368n: 'gBuf' }));
  const elapsedMs = performance.now() - t0;
  assert.match(out, /\bgBuf\b/);
  assert.ok(elapsedMs < 200, `relocCtorStartRe took too long (${elapsedMs.toFixed(1)}ms)`);
});

