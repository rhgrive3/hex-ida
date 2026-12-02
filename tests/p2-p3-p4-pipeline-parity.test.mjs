import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { liftReexecutableText, idaStyleText } from '../js/decompiler/ida-style.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('Lane 10 ABI contract: hex_ida_style.hpp 156B layout, extern C ordering & Arena Rewind API', () => {
  const styleHdr = readRepoFile('cpp/include/hex_ida_style.hpp');
  assert.match(styleHdr, /#include\s+"hex_ida_frame\.hpp"/);
  const incIdx = styleHdr.indexOf('#include "hex_ida_frame.hpp"');
  const extIdx = styleHdr.indexOf('extern "C"');
  assert.ok(incIdx > 0 && incIdx < extIdx, 'hex_ida_frame.hpp must be included outside extern "C"');
  assert.match(styleHdr, /HEX_STYLE_OPT_INFER_STRUCTS\s*=\s*1u\s*<<\s*18/);
  assert.match(styleHdr, /sizeof\(HexStyleArgs\)\s*==\s*156/);

  const typeSysHdr = readRepoFile('cpp/include/hex_type_system.hpp');
  assert.match(typeSysHdr, /HEX_WASM_EXPORT\("hex_type_arena_rewind_slot"\)/);
  assert.match(typeSysHdr, /void\s+hex_type_arena_rewind_slot\s*\(\s*uint32_t\s+slot_id,\s*uint32_t\s+mark\s*\)/);

  const arenaHdr = readRepoFile('cpp/src/decompiler/decomp_arena.hpp');
  assert.match(arenaHdr, /uint32_t\s+mark\s*\(\s*\)\s*const/);
  assert.match(arenaHdr, /void\s+rewind\s*\(\s*uint32_t\s+\w+\s*\)/);

  const bridgeSrc = readRepoFile('js/decompiler/ida-style-wasm-bridge.js');
  assert.match(bridgeSrc, /const\s+ARGS_SIZE\s*=\s*156\b/);
  assert.match(bridgeSrc, /const\s+DWARF_VAR_SIZE\s*=\s*32\b/);
  assert.match(bridgeSrc, /HEX_STYLE_OPT_INFER_STRUCTS\s*=\s*1\s*<<\s*18/);
});

test('Cross-module 6-struct wasm32 POD ABI sizes match Section 2 locked contracts', () => {
  const checks = [
    ['cpp/include/hex_ida_expr.hpp', /sizeof\(HexExprTidyRec\)\s*==\s*24/, 'HexExprTidyRec == 24B'],
    ['cpp/include/hex_ida_expr.hpp', /sizeof\(HexExprTidyArgs\)\s*==\s*88/, 'HexExprTidyArgs == 88B'],
    ['cpp/include/hex_ida_frame.hpp', /sizeof\(HexFrameDwarfVar\)\s*==\s*32/, 'HexFrameDwarfVar == 32B'],
    ['cpp/include/hex_ida_frame.hpp', /sizeof\(HexFramePromoteArgs\)\s*==\s*84/, 'HexFramePromoteArgs == 84B'],
    ['cpp/include/hex_ida_pointers.hpp', /sizeof\(HexPtrRewriteArgs\)\s*==\s*80/, 'HexPtrRewriteArgs == 80B'],
    ['cpp/include/hex_ida_style.hpp', /sizeof\(HexStyleArgs\)\s*==\s*156/, 'HexStyleArgs == 156B'],
  ];
  for (const [rel, re, label] of checks) {
    const src = readRepoFile(rel);
    assert.match(src, re, `Missing locked ABI static_assert for ${label} in ${rel}`);
  }
});

test('Pipeline OOM resilience: VOLATILE_B is rewound (never reset) and VOLATILE_A is reset on child OOM', () => {
  const pipeSrc = readRepoFile('cpp/src/decompiler/ida_style_pipeline.cpp');
  assert.match(pipeSrc, /a\.rewind\(arena_mark\)/);
  assert.match(pipeSrc, /hex_type_arena_reset_slot\(HEX_ARENA_SLOT_VOLATILE_A\)/);
  assert.match(pipeSrc, /body\.len\s*<=\s*1500u/);
  assert.match(pipeSrc, /HEX_FRAME_OPT_REEXECUTABLE/);
  assert.match(pipeSrc, /HEX_EXPR_OPT_REEXECUTABLE/);
  assert.match(pipeSrc, /HEX_PTR_OPT_REEXECUTABLE/);
  assert.match(pipeSrc, /HEX_PTR_OPT_INFER_STRUCTS/);
});

test('foldDwarfPtrParamShadows: C11-safe (void *) / (const void *) elision on void*, struct*, hex_s_*', () => {
  const sample = [
    'int helper(const int *p, void *dst, struct Foo *fp, hex_s_12345678 *sp, uint64 raw_addr)',
    '{',
    '    memcmp((const void *)p, (const void *)dst, 12);',
    '    memset((void *)dst, 0, 12);',
    '    custom_mut((void *)p, 12);',
    '    free((void *)fp);',
    '    free((void *)sp);',
    '    free((void *)raw_addr);',
    '    return 0;',
    '}',
  ].join('\n');

  const jsRes = liftReexecutableText(sample, { _engine: 'js', tidyExpressions: false });
  assert.equal(jsRes.applied, true);
  // Safe elisions: const void* -> const void*, non-const ptr -> void* / const void*
  assert.match(jsRes.code, /memcmp\(p,\s*dst,\s*12\)/);
  assert.match(jsRes.code, /memset\(dst,\s*0,\s*12\)/);
  assert.match(jsRes.code, /free\(fp\)/);
  assert.match(jsRes.code, /free\(sp\)/);
  // C11 safety: never drop (void *) from const pointer p or integer raw_addr
  assert.match(jsRes.code, /custom_mut\(\(void \*\)p,\s*12\)/);
  assert.match(jsRes.code, /free\(\(void \*\)raw_addr\)/);
});

test('JS fallback: DWARF stackVars name protection keeps DWARF local names from Stage 6 renaming', () => {
  const sample = [
    'int test_dwarf_keep(int n)',
    '{',
    '    int s1 = n + 1;',
    '    uint64 x8 = (uint64)n;',
    '    ext_use(&s1, x8);',
    '    return s1 + (int)x8;',
    '}',
  ].join('\n');

  const res = idaStyleText(sample, {
    _engine: 'js',
    reexecutable: true,
    functionDwarfTypes: {
      stackVars: [
        { name: 's1', base: 'cfa', offset: -16, byteSize: 4, elemSize: 4, kind: 'scalar', cType: 'int', isSigned: true },
      ],
    },
  });
  assert.equal(res.applied, true);
  // s1 matches RENAMEABLE_RE (/^s\d+/) but must remain s1 because it is in functionDwarfTypes.stackVars
  assert.match(res.code, /\bs1\b/);
  assert.match(res.code, /&s1\b/);
});

test('reexecutable 32-bit cast reduction & WASM vs JS parity smoke check', () => {
  const sample = [
    'int sum_loop(int n)',
    '{',
    '    uint64 x0 = (uint64)(int64_t)n;',
    '    uint64 x8 = 0ULL;',
    '    uint64 x9 = 0ULL;',
    '    while ((int32_t)x9 < (int32_t)x0) {',
    '        x8 = (uint32_t)((uint32_t)x8 + (uint32_t)x9);',
    '        x9 = (uint32_t)((uint32_t)x9 + 1U);',
    '    }',
    '    return (int32_t)x8;',
    '}',
  ].join('\n');

  const jsRes = liftReexecutableText(sample, { _engine: 'js' });
  const wasmRes = liftReexecutableText(sample, { _engine: 'wasm' });
  assert.equal(jsRes.applied, true);
  assert.equal(wasmRes.applied, true);
  assert.match(jsRes.code, /return /);
  assert.match(wasmRes.code, /return /);
});
