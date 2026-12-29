import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { liftReexecutableLines } from '../../js/decompiler/ida-style.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function findCxxCompiler() {
  for (const cc of ['clang++', 'g++']) {
    try {
      execFileSync(cc, ['--version'], { stdio: 'ignore' });
      return cc;
    } catch {
      // try next
    }
  }
  return null;
}

test('liftReexecutableLines adds #include <string.h> only when memset is present without existing declaration', () => {
  const withMemset = liftReexecutableLines([
    'int foo(uint64_t a1) {',
    '    memset((void *)(uintptr_t)a1, 0, 32);',
    '    return 0;',
    '}',
  ]);
  const text1 = withMemset.lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
  assert.match(text1, /^#include <string\.h>/m);

  const alreadyIncluded = liftReexecutableLines([
    '#include <string.h>',
    'int foo(uint64_t a1) {',
    '    memset((void *)(uintptr_t)a1, 0, 32);',
    '    return 0;',
    '}',
  ]);
  const text2 = alreadyIncluded.lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
  assert.equal((text2.match(/#include\s*<string\.h>/g) || []).length, 1);

  const noMemset = liftReexecutableLines([
    'int foo(int a1) {',
    '    return a1 + 1;',
    '}',
  ]);
  const text3 = noMemset.lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
  assert.doesNotMatch(text3, /#include\s*<string\.h>/);
});

test('C++ P5-1 parentheses, __atomic_* side-effect protection, and P5-3 const store coalescing', (t) => {
  const cxx = findCxxCompiler();
  if (!cxx) {
    t.skip('No C++20 compiler available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(ROOT, '.tmp-lane1-cpp-'));
  try {
    const harnessPath = path.join(tmpDir, 'harness.cpp');
    const binPath = path.join(tmpDir, 'harness');
    const harness = `
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "hex_abi.hpp"
#include "ida_expr_ast.hpp"
#include "ida_style_common.hpp"

// Provide standalone scratch/type arena stubs matching wasm runtime contract
namespace {
  alignas(16) uint8_t g_slot_a[4 * 1024 * 1024];
  alignas(16) uint8_t g_slot_b[4 * 1024 * 1024];
  alignas(16) uint8_t g_scratch[4 * 1024 * 1024];
  uint32_t g_used_a = 0, g_used_b = 0, g_used_s = 0;
}

extern "C" {
HexStatus hex_type_arena_init(void) { g_used_a = 0; g_used_b = 0; return HEX_OK; }
uint8_t* hex_type_arena_bump_alloc(uint32_t slot, uint32_t bytes, uint32_t align) {
  uint32_t a = align < 16u ? 16u : align;
  uint32_t mask = a - 1u;
  if (slot == HEX_ARENA_SLOT_VOLATILE_A) {
    uint32_t off = (g_used_a + mask) & ~mask;
    if (off + bytes > sizeof(g_slot_a)) return nullptr;
    uint8_t* p = g_slot_a + off; g_used_a = off + bytes; return p;
  }
  if (slot == HEX_ARENA_SLOT_VOLATILE_B) {
    uint32_t off = (g_used_b + mask) & ~mask;
    if (off + bytes > sizeof(g_slot_b)) return nullptr;
    uint8_t* p = g_slot_b + off; g_used_b = off + bytes; return p;
  }
  return nullptr;
}
uint8_t* hex_type_arena_alloc_slot(uint32_t slot, uint32_t bytes) {
  uint32_t aligned = (bytes + 15u) & ~15u;
  if (slot == HEX_ARENA_SLOT_VOLATILE_A) {
    if (g_used_a + aligned > sizeof(g_slot_a)) return nullptr;
    uint8_t* p = g_slot_a + g_used_a; g_used_a += aligned; return p;
  }
  if (slot == HEX_ARENA_SLOT_VOLATILE_B) {
    if (g_used_b + aligned > sizeof(g_slot_b)) return nullptr;
    uint8_t* p = g_slot_b + g_used_b; g_used_b += aligned; return p;
  }
  return nullptr;
}
HexStatus hex_type_arena_reset_slot(uint32_t slot) {
  if (slot == HEX_ARENA_SLOT_VOLATILE_A) { g_used_a = 0; return HEX_OK; }
  if (slot == HEX_ARENA_SLOT_VOLATILE_B) { g_used_b = 0; return HEX_OK; }
  return HEX_ERR_INVALID_ARG;
}
uint32_t hex_type_arena_slot_cap(uint32_t slot) {
  return slot == HEX_ARENA_SLOT_VOLATILE_A ? sizeof(g_slot_a) : sizeof(g_slot_b);
}
uint32_t hex_type_arena_slot_used(uint32_t slot) {
  return slot == HEX_ARENA_SLOT_VOLATILE_A ? g_used_a : g_used_b;
}
void hex_type_arena_rewind_slot(uint32_t slot, uint32_t mark) {
  uint32_t& used = slot == HEX_ARENA_SLOT_VOLATILE_A ? g_used_a : g_used_b;
  if (mark <= used) used = mark;
}
HexStatus hex_type_arena_slot_info(uint32_t slot, struct HexTypeArenaSlotInfo* out) {
  if (!out) return HEX_ERR_INVALID_ARG;
  std::memset(out, 0, sizeof(*out));
  (void)slot;
  return HEX_OK;
}
void* hex_engine_scratch_alloc(uint32_t bytes) {
  uint32_t aligned = (bytes + 15u) & ~15u;
  if (g_used_s + aligned > sizeof(g_scratch)) return nullptr;
  void* p = g_scratch + g_used_s; g_used_s += aligned; return p;
}
uint32_t hex_engine_scratch_mark() { return g_used_s; }
void hex_engine_scratch_reset(uint32_t m) { g_used_s = m; }
}

// Stubs for external stages not exercised in this unit test
extern "C" {
int32_t hex_ida_structure_sm(const void*) { return 0; }
int32_t hex_ida_structure_loops(const void*) { return 0; }
int32_t hex_frame_drop_stack_protector(const void*) { return 0; }
int32_t hex_frame_promote(const HexFramePromoteArgs*) { return 0; }
int32_t hex_ida_webs_split(const void*) { return 0; }
int32_t hex_pointers_rewrite(const void*) { return 0; }
int32_t hex_layout_polish(const void*) { return 0; }
}
namespace hex_style {
bool call_stage_webs_split(StyleCtx&, hex_decomp::AVec<StyleRec>&, const StrSet&, const StrSet&, StrSet&, hex_decomp::AVec<StrKV>&) { return false; }
}

static bool test_is_var(void*, hex_expr::Str name) { return !hex_style::c_is_type_name(hex_decomp::Str{name.p, name.n}); }

static std::string reprint_expr(const char* src) {
  hex_decomp::VolatileArena a(HEX_ARENA_SLOT_VOLATILE_B);
  hex_expr::AstPool pool(a);
  uint32_t id = hex_expr::parse_expr(pool, hex_expr::str_c(src), test_is_var, nullptr);
  assert(id != hex_expr::kNoNode);
  hex_expr::Str s = hex_expr::print_expr_str(pool, id);
  return std::string(s.p, s.n);
}

int main() {
  // 1. P5-1 precedence & associativity
  assert(reprint_expr("(5 * v1) + 2") == "5 * v1 + 2");
  assert(reprint_expr("x << (__k * 32)") == "x << __k * 32");
  assert(reprint_expr("((uint32_t)a + (uint32_t)b) + (uint32_t)c") == "(uint32_t)a + (uint32_t)b + (uint32_t)c");
  assert(reprint_expr("(uint32_t)a + ((uint32_t)b + (uint32_t)c)") == "(uint32_t)a + (uint32_t)b + (uint32_t)c");
  assert(reprint_expr("a & (b & c)") == "a & b & c");
  assert(reprint_expr("a | (b | c)") == "a | b | c");
  assert(reprint_expr("a ^ (b ^ c)") == "a ^ b ^ c");
  assert(reprint_expr("a && (b && c)") == "a && b && c");
  assert(reprint_expr("a || (b || c)") == "a || b || c");

  // Must preserve parens for safety / -Wparentheses / signed / float
  assert(reprint_expr("a + (b + c)") == "a + (b + c)");
  assert(reprint_expr("a - (b + c)") == "a - (b + c)");
  assert(reprint_expr("a / (b * c)") == "a / (b * c)");
  assert(reprint_expr("(float)a + ((float)b + (float)c)") == "(float)a + ((float)b + (float)c)");
  assert(reprint_expr("(a + b) << 2") == "(a + b) << 2");
  assert(reprint_expr("(a & 1) == 0") == "(a & 1) == 0");
  assert(reprint_expr("(a & b) | c") == "(a & b) | c");
  assert(reprint_expr("(a && b) || c") == "(a && b) || c");
  assert(reprint_expr("-(-x)") == "- -x" || reprint_expr("-(-x)") == "-(-x)");

  // 2. __atomic_* protection
  assert(hex_expr::is_atomic_builtin(hex_expr::str_c("__atomic_fetch_add")));
  assert(hex_expr::is_atomic_builtin(hex_expr::str_c("__atomic_compare_exchange_n")));
  assert(!hex_expr::is_atomic_builtin(hex_expr::str_c("printf")));
  assert((hex_ida_classify_expr("__atomic_fetch_add(p, 1, 5)", 26, HEX_IDA_EXPR_IS_PURE) & HEX_IDA_EXPR_IS_PURE) == 0u);

  // 3. drop_redundant_parens on RHS / args / double parens
  {
    char out[256];
    uint32_t out_len = 0;
    const char* s1 = "x = (5 * v1 + 2);";
    assert(hex_ida_drop_redundant_parens(s1, (uint32_t)strlen(s1), out, sizeof(out), &out_len) > 0);
    assert(std::string(out, out_len) == "x = 5 * v1 + 2;");

    const char* s2 = "pthread_join((*(_QWORD *)(t3 - 16)), 0);";
    assert(hex_ida_drop_redundant_parens(s2, (uint32_t)strlen(s2), out, sizeof(out), &out_len) > 0);
    assert(std::string(out, out_len) == "pthread_join(*(_QWORD *)(t3 - 16), 0);");
  }

  // 4. P5-3 coalesce_const_mem_stores + strip_redundant_parens_post
  const auto check_coalescing = [](const char* signature, const char* expected_clear, const char* expected_fill) {
    hex_decomp::VolatileArena a(HEX_ARENA_SLOT_VOLATILE_B);
    hex_style::StyleCtx ctx(a, 0u, 100000u, 0u, 8u, 1);
    hex_style::SigInfo sig = hex_style::parse_signature(a, hex_decomp::str_c(signature));
    hex_decomp::AVec<hex_style::StyleRec> body{};
    auto push = [&](const char* code, bool is_decl = false) {
      hex_style::StyleRec r = ctx.make_rec(
          -1, 1, a.dup_str(hex_decomp::str_c(code)), 0u, 0u, hex_decomp::Str{}, 0u, false, false, is_decl);
      body.push(a, r);
    };
    push("uint8_t buf[32];", true);
    push("buf[0] = 0;");
    // Actually use uint128 stores on t1+16 and t1+32 (32B 0-clear)
    push("*(uint128 *)(t1 + 16) = 0;");
    push("*(uint128 *)(t1 + 32) = 0;");
    // Non-uniform byte 0x100000001ULL must NOT coalesce
    push("*(uint128 *)(t1 + 64) = ((uint128)0x100000001ULL << 64) | 0x100000001ULL;");
    push("*(uint128 *)(t1 + 80) = ((uint128)0x100000001ULL << 64) | 0x100000001ULL;");
    // Uniform 0xAB byte 24B (16B + 8B) MUST coalesce
    push("*(uint128 *)(t1 + 128) = ((uint128)0xABABABABABABABABULL << 64) | 0xABABABABABABABABULL;");
    push("*(uint64 *)(t1 + 144) = 0xABABABABABABABABULL;");
    // NEON loop line paren normalization
    push("{ unsigned __int128 __vr = 0; for (int __k = 0; __k < 4; ++__k) __vr |= (uint128)x << (__k * 32); }");

    hex_style::coalesce_const_mem_stores(ctx, sig, body);
    hex_style::strip_redundant_parens_post(ctx, body);

    std::vector<std::string> live;
    for (uint32_t i = 0; i < body.len; ++i) {
      if (!body[i].removed() && !body[i].blank()) {
        live.emplace_back(body[i].code.p, body[i].code.n);
      }
    }
    bool has_memset_32 = false, has_memset_ab = false, has_non_uniform = false, has_neon_clean = false;
    for (const auto& l : live) {
      if (l == expected_clear) has_memset_32 = true;
      if (l == expected_fill) has_memset_ab = true;
      if (l.find("0x100000001ULL") != std::string::npos) has_non_uniform = true;
      if (l.find("<< __k * 32;") != std::string::npos) has_neon_clean = true;
    }
    assert(has_memset_32);
    assert(has_memset_ab);
    assert(has_non_uniform);
    assert(has_neon_clean);
  };

  // #9869 elides the intermediate cast for a pointer-width integer base.
  // A 32-bit base still needs uintptr_t before conversion to a pointer.
  check_coalescing("void f(uint64 t1)",
                   "memset((void *)(t1 + 16), 0, 32);",
                   "memset((void *)(t1 + 128), 0xAB, 24);");
  check_coalescing("void f(uint32 t1)",
                   "memset((void *)(uintptr_t)(t1 + 16), 0, 32);",
                   "memset((void *)(uintptr_t)(t1 + 128), 0xAB, 24);");

  return 0;
}
`;
    fs.writeFileSync(harnessPath, harness, 'utf8');
    execFileSync(cxx, [
      '-std=c++20', '-O2',
      `-I${path.join(ROOT, 'cpp/include')}`,
      `-I${path.join(ROOT, 'cpp/src')}`,
      `-I${path.join(ROOT, 'cpp/src/decompiler')}`,
      harnessPath,
      path.join(ROOT, 'cpp/src/decompiler/ida_expr_ast.cpp'),
      path.join(ROOT, 'cpp/src/decompiler/ida_expr_narrow.cpp'),
      path.join(ROOT, 'cpp/src/decompiler/ida_expr_tidy.cpp'),
      path.join(ROOT, 'cpp/src/decompiler/ida_expr_wasm.cpp'),
      path.join(ROOT, 'cpp/src/decompiler/ida_passes_wasm.cpp'),
      path.join(ROOT, 'cpp/src/decompiler/ida_style_prep.cpp'),
      path.join(ROOT, 'cpp/src/decompiler/ida_style_opt.cpp'),
      path.join(ROOT, 'cpp/src/decompiler/ida_style_post.cpp'),
      path.join(ROOT, 'cpp/src/decompiler/ida_style_ctrl.cpp'),
      '-o', binPath,
    ], { stdio: 'pipe' });
    execFileSync(binPath, [], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
