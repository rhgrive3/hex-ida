// Native C++20 unit tests for Hex-IDA Metrics Refinement (Lanes 1-7 + OOM/Overflow/Budget safety).
//
// Compile & link command (freestanding decompiler TUs + native test driver):
//   g++ -std=c++20 -O2 -Icpp/include -Icpp/src \
//     cpp/tests/test_refine_metrics.cpp \
//     cpp/src/analysis/type_arena.cpp \
//     cpp/src/decompiler/arm64_ptr_array_pass.cpp \
//     cpp/src/decompiler/passes/arm64_general_emit.cpp \
//     cpp/src/decompiler/ida_passes_wasm.cpp \
//     cpp/src/decompiler/ida_structure_wasm.cpp \
//     cpp/src/decompiler/ida_structure_common.cpp \
//     cpp/src/decompiler/ida_structure_sm.cpp \
//     cpp/src/decompiler/ida_structure_loops_a.cpp \
//     cpp/src/decompiler/ida_structure_loops_b.cpp \
//     cpp/src/decompiler/ida_webs_cfg.cpp \
//     cpp/src/decompiler/ida_webs_solve.cpp \
//     cpp/src/decompiler/ida_frame_match.cpp \
//     cpp/src/decompiler/ida_frame_promote.cpp \
//     cpp/src/decompiler/ida_pointers_parse.cpp \
//     cpp/src/decompiler/ida_pointers_analyze.cpp \
//     cpp/src/decompiler/ida_pointers_rewrite.cpp \
//     cpp/src/decompiler/ida_layout_decls.cpp \
//     cpp/src/decompiler/ida_layout_ctrl.cpp \
//     cpp/src/decompiler/ida_style_prep.cpp \
//     cpp/src/decompiler/ida_style_opt.cpp \
//     cpp/src/decompiler/ida_style_post.cpp \
//     cpp/src/decompiler/ida_style_ctrl.cpp \
//     cpp/src/decompiler/ida_style_pipeline.cpp \
//     cpp/src/decompiler/ida_expr_wasm.cpp \
//     cpp/src/decompiler/ida_expr_ast.cpp \
//     cpp/src/decompiler/ida_expr_narrow.cpp \
//     cpp/src/decompiler/ida_expr_tidy.cpp \
//     cpp/src/decompiler/ida_stages_wasm.cpp \
//     -o /tmp/test_refine_metrics && /tmp/test_refine_metrics

#include "hex_abi.hpp"
#include "hex_ida_expr.hpp"
#include "hex_ida_frame.hpp"
#include "hex_ida_structure.hpp"
#include "hex_ida_style.hpp"
#include "decompiler/arm64_ptr_array_pass.hpp"
#include "decompiler/passes/arm64_general_emit.hpp"

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace {

// ---------------------------------------------------------------------------
// Controllable native scratch allocator backing `hex_engine_scratch_alloc`
// ---------------------------------------------------------------------------
constexpr size_t kDefaultScratchCap = 4u * 1024u * 1024u;
alignas(16) uint8_t g_native_scratch[kDefaultScratchCap];
size_t g_native_scratch_used = 0u;
size_t g_native_scratch_limit = kDefaultScratchCap;

void reset_native_scratch(size_t limit = kDefaultScratchCap) {
  g_native_scratch_used = 0u;
  g_native_scratch_limit = (limit <= kDefaultScratchCap) ? limit : kDefaultScratchCap;
}

}  // namespace

extern "C" void* hex_engine_scratch_alloc(uint32_t bytes) {
  if (bytes == 0u) return nullptr;
  const size_t aligned = (g_native_scratch_used + 7u) & ~static_cast<size_t>(7u);
  if (aligned > g_native_scratch_limit || static_cast<size_t>(bytes) > g_native_scratch_limit - aligned) {
    return nullptr;
  }
  g_native_scratch_used = aligned + static_cast<size_t>(bytes);
  return g_native_scratch + aligned;
}

extern "C" void hex_engine_scratch_reset(void) {
  g_native_scratch_used = 0u;
}

namespace {

bool contains(const std::string& haystack, const char* needle) {
  return haystack.find(needle) != std::string::npos;
}

bool contains_buf(const char* s, uint32_t len, const char* needle) {
  if (!s || !needle) return false;
  const size_t nlen = std::strlen(needle);
  if (nlen == 0u) return true;
  if (len < nlen) return false;
  for (uint32_t i = 0u; i + nlen <= len; ++i) {
    if (std::memcmp(s + i, needle, nlen) == 0) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Helper: invoke `hex_ida_style_core` on raw C lines
// ---------------------------------------------------------------------------
int32_t run_style_core(
    const std::vector<std::string>& lines,
    uint32_t opt_flags,
    uint32_t work_budget,
    std::string* out_text,
    HexStyleOutMeta* out_meta_copy = nullptr) {
  std::string text_pool;
  std::vector<HexStyleInRec> in_recs;
  in_recs.reserve(lines.size());
  for (const auto& line : lines) {
    uint32_t sp = 0u;
    while (sp < line.size() && line[sp] == ' ') ++sp;
    const std::string trimmed = line.substr(sp);
    HexStyleInRec r{};
    r.code_off = static_cast<uint32_t>(text_pool.size());
    r.code_len = static_cast<uint32_t>(trimmed.size());
    text_pool.append(trimmed);
    r.indent = static_cast<int32_t>(sp / 4u);
    r.kind = trimmed.empty() ? HEX_STYLE_KIND_BLANK : HEX_STYLE_KIND_NONE;
    r.flags = trimmed.empty() ? HEX_STYLE_REC_BLANK : 0u;
    in_recs.push_back(r);
  }

  std::vector<HexStyleOutRec> out_recs(4096u);
  std::vector<char> out_str(262144u);
  std::vector<HexStyleLitSpan> out_lits(2048u);
  std::vector<char> out_lits_buf(65536u);
  HexStyleOutMeta meta{};

  HexStyleArgs args{};
  args.text_buf = text_pool.data();
  args.text_buf_len = static_cast<uint32_t>(text_pool.size());
  args.recs = in_recs.data();
  args.rec_count = static_cast<uint32_t>(in_recs.size());
  args.phase_mask = HEX_STYLE_PHASE_ALL;
  args.opt_flags = opt_flags;
  args.work_budget = work_budget;
  args.max_vars_per_line = 6u;
  args.in_sig_idx = -1;
  args.in_open_idx = -1;
  args.in_close_idx = -1;
  args.out_recs = out_recs.data();
  args.out_recs_cap = static_cast<uint32_t>(out_recs.size());
  args.out_str_buf = out_str.data();
  args.out_str_cap = static_cast<uint32_t>(out_str.size());
  args.out_lit_spans = out_lits.data();
  args.out_lit_spans_cap = static_cast<uint32_t>(out_lits.size());
  args.out_lits_buf = out_lits_buf.data();
  args.out_lits_buf_cap = static_cast<uint32_t>(out_lits_buf.size());
  args.out_meta = &meta;

  const int32_t rc = hex_ida_style_core(&args);
  if (out_meta_copy) *out_meta_copy = meta;
  if (rc > 0 && out_text) {
    out_text->clear();
    for (uint32_t i = 0u; i < meta.out_rec_count; ++i) {
      const HexStyleOutRec& o = out_recs[i];
      if ((o.flags & HEX_STYLE_REC_BLANK) != 0u) {
        out_text->push_back('\n');
        continue;
      }
      for (int32_t ind = 0; ind < o.indent; ++ind) out_text->append("    ");
      if (o.code_len > 0u) out_text->append(out_str.data() + o.code_off, o.code_len);
      out_text->push_back('\n');
    }
  }
  return rc;
}

// ---------------------------------------------------------------------------
// Helper: invoke `hex_struct_loops`
// ---------------------------------------------------------------------------
int32_t run_struct_loops(const std::vector<std::string>& lines, std::string* out_text) {
  std::string text_pool;
  std::vector<HexStructInRec> in_recs;
  in_recs.reserve(lines.size());
  for (const auto& line : lines) {
    uint32_t sp = 0u;
    while (sp < line.size() && line[sp] == ' ') ++sp;
    const uint8_t indent = static_cast<uint8_t>(sp / 4u);
    const std::string trimmed = line.substr(sp);
    HexStructInRec r{};
    r.code_off = static_cast<uint32_t>(text_pool.size());
    r.code_len = static_cast<uint32_t>(trimmed.size());
    text_pool.append(trimmed);
    r.indent = indent;
    r.flags = trimmed.empty() ? HEX_STRUCT_IN_BLANK : 0u;
    in_recs.push_back(r);
  }

  std::vector<char> out_code(65536u);
  std::vector<HexStructOutRec> out_recs(1024u);
  HexStructFuncArgs args{};
  args.text_buf = text_pool.data();
  args.text_len = static_cast<uint32_t>(text_pool.size());
  args.in_recs = in_recs.data();
  args.in_rec_count = static_cast<uint32_t>(in_recs.size());
  args.body_indent = 1u;
  args.flags = 0u;
  args.out_code_buf = out_code.data();
  args.out_code_cap = static_cast<uint32_t>(out_code.size());
  args.out_recs = out_recs.data();
  args.out_rec_cap = static_cast<uint32_t>(out_recs.size());

  const int32_t rc = hex_struct_loops(&args);
  if (rc > 0 && out_text) {
    out_text->clear();
    for (uint32_t i = 0u; i < args.out_rec_count; ++i) {
      const HexStructOutRec& o = out_recs[i];
      if ((o.flags & HEX_STRUCT_OF_SET_BLANK) != 0u) {
        out_text->push_back('\n');
        continue;
      }
      for (uint8_t ind = 0u; ind < o.indent; ++ind) out_text->append("    ");
      if ((o.flags & (HEX_STRUCT_OF_MODIFIED_CODE | HEX_STRUCT_OF_SYNTHETIC)) != 0u) {
        out_text->append(out_code.data() + o.code_off, o.code_len);
      } else if (o.orig_idx >= 0 && static_cast<uint32_t>(o.orig_idx) < in_recs.size()) {
        const HexStructInRec& orig = in_recs[static_cast<uint32_t>(o.orig_idx)];
        out_text->append(text_pool.data() + orig.code_off, orig.code_len);
      }
      out_text->push_back('\n');
    }
  }
  return rc;
}

// ---------------------------------------------------------------------------
// Helper: invoke `hex_frame_promote`
// ---------------------------------------------------------------------------
int32_t run_frame_promote(const std::vector<std::string>& lines, std::string* out_text) {
  std::string text_pool;
  std::vector<HexFrameInRec> in_recs;
  in_recs.reserve(lines.size());
  for (const auto& line : lines) {
    HexFrameInRec r{};
    r.code_off = static_cast<uint32_t>(text_pool.size());
    r.code_len = static_cast<uint32_t>(line.size());
    text_pool.append(line);
    r.indent = 1u;
    const bool is_decl =
        (line.rfind("uint8_t __hex_stack_frame", 0) == 0) ||
        (line.rfind("uint64 sp =", 0) == 0);
    r.flags = line.empty() ? HEX_FRAME_IN_BLANK : (is_decl ? HEX_FRAME_IN_IS_DECL : 0u);
    in_recs.push_back(r);
  }

  std::vector<HexFrameRecEdit> out_edits(1024u);
  std::vector<HexFrameNewDecl> out_decls(256u);
  std::vector<char> out_str(65536u);
  uint32_t edit_cnt = 0u, decl_cnt = 0u, str_len = 0u, sp_at = 0u, sp_left = 0u;

  HexFramePromoteArgs args{};
  args.text_buf = text_pool.data();
  args.text_buf_len = static_cast<uint32_t>(text_pool.size());
  args.recs = in_recs.data();
  args.rec_count = static_cast<uint32_t>(in_recs.size());
  args.body_indent = 1u;
  args.out_edits = out_edits.data();
  args.out_edits_cap = static_cast<uint32_t>(out_edits.size());
  args.out_decls = out_decls.data();
  args.out_decls_cap = static_cast<uint32_t>(out_decls.size());
  args.out_str_buf = out_str.data();
  args.out_str_cap = static_cast<uint32_t>(out_str.size());
  args.out_edit_count = &edit_cnt;
  args.out_decl_count = &decl_cnt;
  args.out_str_len = &str_len;
  args.out_sp_at = &sp_at;
  args.out_sp_left = &sp_left;
  args.opt_flags = HEX_FRAME_OPT_REEXECUTABLE;

  const int32_t rc = hex_frame_promote(&args);
  if (rc > 0 && out_text) {
    std::vector<std::string> rendered = lines;
    std::vector<bool> omitted(lines.size(), false);
    if (sp_left == 0u) {
      for (size_t i = 0u; i < rendered.size(); ++i) {
        if (rendered[i].find("__hex_stack_frame") != std::string::npos) omitted[i] = true;
      }
      if (sp_at < omitted.size()) omitted[sp_at] = true;
    }
    for (uint32_t i = 0u; i < edit_cnt; ++i) {
      const HexFrameRecEdit& e = out_edits[i];
      if (e.rec_idx >= rendered.size()) continue;
      if ((e.edit_flags & HEX_FRAME_EF_CODE) != 0u) {
        rendered[e.rec_idx] = std::string(out_str.data() + e.str_off, e.str_len);
      }
      if ((e.edit_flags & (HEX_FRAME_EF_REMOVED | HEX_FRAME_EF_OMIT)) != 0u) {
        omitted[e.rec_idx] = true;
      }
    }
    out_text->clear();
    for (uint32_t i = 0u; i < decl_cnt; ++i) {
      out_text->append(out_str.data() + out_decls[i].code_off, out_decls[i].code_len);
      out_text->push_back('\n');
    }
    for (size_t i = 0u; i < rendered.size(); ++i) {
      if (omitted[i]) continue;
      out_text->append(rendered[i]);
      out_text->push_back('\n');
    }
  }
  return rc;
}

// ---------------------------------------------------------------------------
// Helper: invoke `hex_expr_tidy_function`
// ---------------------------------------------------------------------------
int32_t run_expr_tidy(
    const std::string& sig_code,
    const std::string& ret_type,
    const std::vector<std::pair<std::string, std::string>>& params,
    const std::vector<std::pair<std::string, bool>>& lines,
    uint32_t opt_flags,
    std::string* out_text) {
  std::string text_pool;
  auto push_str = [&](const std::string& s, uint32_t* off, uint32_t* len) {
    *off = static_cast<uint32_t>(text_pool.size());
    *len = static_cast<uint32_t>(s.size());
    text_pool.append(s);
  };

  uint32_t sig_off = 0u, sig_len = 0u, ret_off = 0u, ret_len = 0u;
  push_str(sig_code, &sig_off, &sig_len);
  push_str(ret_type, &ret_off, &ret_len);

  std::vector<HexExprTidyKv> kv_params;
  for (const auto& p : params) {
    HexExprTidyKv kv{};
    push_str(p.first, &kv.key_off, &kv.key_len);
    push_str(p.second, &kv.val_off, &kv.val_len);
    kv_params.push_back(kv);
  }

  std::vector<HexExprTidyRec> recs;
  for (const auto& item : lines) {
    HexExprTidyRec r{};
    push_str(item.first, &r.code_off, &r.code_len);
    r.indent = 1u;
    r.flags = item.second ? HEX_EXPR_REC_IS_DECL : 0u;
    recs.push_back(r);
  }

  std::vector<char> out_code(65536u);
  std::vector<HexExprTidyEdit> out_edits(512u);
  uint32_t edit_cnt = 0u;

  HexExprTidyArgs args{};
  args.text_buf = text_pool.data();
  args.text_buf_len = static_cast<uint32_t>(text_pool.size());
  args.sig_off = sig_off;
  args.sig_len = sig_len;
  args.ret_off = ret_off;
  args.ret_len = ret_len;
  args.recs = recs.data();
  args.rec_count = static_cast<uint32_t>(recs.size());
  args.params = kv_params.data();
  args.param_count = static_cast<uint32_t>(kv_params.size());
  args.out_code_buf = out_code.data();
  args.out_code_cap = static_cast<uint32_t>(out_code.size());
  args.out_edits = out_edits.data();
  args.out_edits_cap = static_cast<uint32_t>(out_edits.size());
  args.out_edit_count = &edit_cnt;
  args.opt_flags = opt_flags;

  const int32_t rc = hex_expr_tidy_function(&args);
  if (rc >= 0 && out_text) {
    std::vector<std::string> rendered;
    rendered.reserve(lines.size());
    for (const auto& item : lines) rendered.push_back(item.first);
    std::vector<bool> removed(lines.size(), false);
    for (uint32_t i = 0u; i < edit_cnt; ++i) {
      const HexExprTidyEdit& e = out_edits[i];
      if (e.target_kind != HEX_EXPR_EDIT_REC || e.target_idx >= rendered.size()) continue;
      if ((e.edit_flags & HEX_EXPR_EF_CODE) != 0u) {
        rendered[e.target_idx] = std::string(out_code.data() + e.new_code_off, e.new_code_len);
      }
      if ((e.edit_flags & HEX_EXPR_EF_REMOVED) != 0u) {
        removed[e.target_idx] = true;
      }
    }
    out_text->clear();
    for (size_t i = 0u; i < rendered.size(); ++i) {
      if (removed[i]) continue;
      out_text->append(rendered[i]);
      out_text->push_back('\n');
    }
  }
  return rc;
}

// ===========================================================================
// Lane 1 & Lane 6: Post-tidy `(T *)(uintptr_t)x`, `memcpy` coalescing & DCE
// ===========================================================================
void test_lane1_and_lane6_style_core() {
  const uint32_t flags = HEX_STYLE_OPT_REEXECUTABLE | HEX_STYLE_OPT_STRUCTURE |
                         HEX_STYLE_OPT_PROMOTE_FRAME | HEX_STYLE_OPT_TIDY_EXPR;

  // Lane 1a: `(T *)(uintptr_t)x` stripping positive + negative safety guards
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "uint64 test_ptr_casts(uint64 a0, uint32_t a1, void *vp, int *p)",
        "{",
        "    int *z = (int *)(uintptr_t)0;",
        "    int *q = (int *)(uintptr_t)a0;",
        "    int *r = (int *)(uintptr_t)a1;",
        "    int *v = (int *)(uintptr_t)(vp + 8);",
        "    uint64 raw = (uintptr_t)p;",
        "    return raw + (uint64)(uintptr_t)z + (uint64)(uintptr_t)q + (uint64)(uintptr_t)r + (uint64)(uintptr_t)v;",
        "}",
    };
    std::string out;
    const int32_t rc = run_style_core(lines, flags, 0u, &out);
    assert(rc > 0);
    // Positive: literal 0 and 64-bit uint64 MUST strip redundant (uintptr_t)
    assert(!contains(out, "(int *)(uintptr_t)0"));
    assert(!contains(out, "(int *)(uintptr_t)a0"));
    assert(contains(out, "(int *)a0"));
    // Negative: 32-bit int and void * arithmetic and standalone ptr->int MUST keep (uintptr_t)
    assert(contains(out, "(uintptr_t)a1"));
    assert(contains(out, "(uintptr_t)p"));
    assert(!contains(out, "(int *)(vp + 8)"));
  }

  // Lane 1b: Contiguous struct-copy -> memcpy (disjoint local array vs param)
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "void copy_struct(uint64 *src)",
        "{",
        "    uint64 dst[4] = {0};",
        "    *(uint64 *)((uintptr_t)dst + 0) = *(uint64 *)((uintptr_t)src + 0);",
        "    *(uint64 *)((uintptr_t)dst + 8) = *(uint64 *)((uintptr_t)src + 8);",
        "    *(uint64 *)((uintptr_t)dst + 16) = *(uint64 *)((uintptr_t)src + 16);",
        "    use_buf(dst);",
        "}",
    };
    std::string out;
    const int32_t rc = run_style_core(lines, flags, 0u, &out);
    assert(rc > 0);
    assert(contains(out, "memcpy("));
    assert(contains(out, "24"));
  }

  // Lane 1b negative: Two arbitrary pointer params may alias -> MUST NOT coalesce to memcpy
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "void alias_copy(uint64 *dst, uint64 *src)",
        "{",
        "    *(uint64 *)((uintptr_t)dst + 0) = *(uint64 *)((uintptr_t)src + 0);",
        "    *(uint64 *)((uintptr_t)dst + 8) = *(uint64 *)((uintptr_t)src + 8);",
        "}",
    };
    std::string out;
    const int32_t rc = run_style_core(lines, flags, 0u, &out);
    assert(rc > 0);
    assert(!contains(out, "memcpy("));
  }

  // Lane 6: Dead pre-call argument store elimination (positive + live negative)
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "int test_precall_dce(int a0)",
        "{",
        "    int dead_arg = 0;",
        "    int live_arg = 0;",
        "    dead_arg = 16;",
        "    live_arg = 32;",
        "    helper(a0);",
        "    return live_arg;",
        "}",
    };
    std::string out;
    const int32_t rc = run_style_core(lines, flags, 0u, &out);
    assert(rc > 0);
    assert(!contains(out, "dead_arg = 16;"));
    assert(contains(out, "32"));
  }
}

// ===========================================================================
// Lane 2: Expression AST Cast Elimination (`hex_expr_tidy_function`)
// ===========================================================================
void test_lane2_expr_tidy() {
  reset_native_scratch();
  std::string out;
  const int32_t rc = run_expr_tidy(
      "uint64 sub_expr(uint64 a0, uint32_t a1, int *p)",
      "uint64",
      {{"a0", "uint64"}, {"a1", "uint32_t"}, {"p", "int *"}},
      {
          {"int *q;", true},
          {"int *r;", true},
          {"int *s;", true},
          {"uint64 u;", true},
          {"q = (int *)(uintptr_t)a0;", false},
          {"r = (int *)(uintptr_t)a1;", false},
          {"s = (int *)(uintptr_t)(uint64)a1;", false},
          {"u = (uint64)(uintptr_t)p;", false},
          {"return u;", false},
      },
      HEX_EXPR_OPT_REEXECUTABLE,
      &out);
  assert(rc >= 0);
  // 64-bit inner operand strips (uintptr_t) inside explicit pointer cast
  assert(contains(out, "q = (int *)a0;"));
  // 32-bit inner operand MUST keep (uintptr_t)
  assert(contains(out, "r = (int *)(uintptr_t)a1;"));
  // (int *)(uintptr_t)(uint64)a1 must NOT cascade to (int *)a1
  assert(!contains(out, "s = (int *)a1;"));
  // (uint64)(uintptr_t)p collapses outer (uint64) while keeping (uintptr_t)p
  assert(contains(out, "u = (uintptr_t)p;"));
}

// #9993 A33: compare the public, fully rendered expression, not just the last
// cast-cleanup rule. Earlier arithmetic simplification can hide a lost cast.
void test_lane2_typed_expressions() {
  auto check = [](const std::string& ret, const std::string& xt, const std::string& yt,
                  const std::string& input, const std::string& expected) {
    reset_native_scratch();
    std::string out;
    const int32_t rc = run_expr_tidy(
        ret + " probe(" + xt + " x, " + yt + " y)", ret,
        {{"x", xt}, {"y", yt}}, {{input, false}}, HEX_EXPR_OPT_REEXECUTABLE, &out);
    assert(rc >= 0);
    assert(out == expected + "\n");
  };
  check("int", "uint8_t", "int", "return (int8_t)x == y;", "return (int8_t)x == y;");
  check("int", "uint16_t", "int16_t", "return y != (int16_t)x;", "return y != (int16_t)x;");
  check("int", "int8_t", "uint8_t", "return (uint8_t)x == y;", "return (uint8_t)x == y;");
  check("int", "uint32_t", "int64_t", "return (int32_t)x == y;", "return (int32_t)x == y;");
  check("int", "uint32_t", "int32_t", "return (int32_t)x == y;", "return x == y;");
  check("int", "uint64_t", "int64_t", "return (uint32_t)x == y;", "return (uint32_t)x == y;");
  check("int", "uint32_t", "int32_t", "return (((int32_t)(x & 31)) >> 2) - y < 0;",
        "return ((int32_t)(x & 31) >> 2) - y < 0;");
  check("int", "int32_t", "int32_t", "return (((uint32_t)(x & 31)) >> 2) - y < 0;",
        "return ((uint32_t)(x & 31) >> 2) - y < 0;");
  // A nonnegative masked shift is a value-preserving u32 assignment,
  // not permission to change the sign of a nested arithmetic operand.
  check("int", "uint32_t", "uint32_t", "y = (int32_t)(x & 0xFF00) >> 8;",
        "y = (x & 0xFF00) >> 8;");
  check("int", "uint32_t", "uint32_t", "y = (int32_t)(31 & x) >> 2;",
        "y = (31 & x) >> 2;");
  check("int", "uint32_t", "uint32_t", "y = (int32_t)(x & 0x80000000) >> 8;",
        "y = (int32_t)(x & 0x80000000) >> 8;");
  check("int", "uint32_t", "uint32_t", "y = ((int32_t)(x & 31) >> 2) - 1 < 0;",
        "y = ((int32_t)(x & 31) >> 2) - 1 < 0;");
  check("int", "uint32_t", "uint32_t", "y = (int32_t)(unknown & 31) >> 2;",
        "y = (int32_t)(unknown & 31) >> 2;");
  // Display mode can narrow the input parameter in the signature. That
  // rewrite is not a proof that x originally had the destination width.
  {
    reset_native_scratch();
    std::string out;
    const int32_t rc = run_expr_tidy(
        "int probe(uint64_t x, uint32_t y)", "int",
        {{"x", "uint64_t"}, {"y", "uint32_t"}}, {{"y = (int32_t)(x & 31) >> 2;", false}}, 0u, &out);
    assert(rc >= 0);
    assert(out == "y = (int32_t)(x & 31) >> 2;\n");
  }
  check("int", "uint32_t", "uint64_t", "y = (int32_t)(x & 31) >> 2;",
        "y = (int32_t)(x & 31) >> 2;");
  check("uint32_t", "uint32_t", "int32_t", "return (uint32_t)(x & 31) >> 2;",
        "return (x & 31) >> 2;");
  check("int", "uint32_t", "int32_t", "return (int32_t)(unknown & 31) >> 2;",
        "return (int32_t)(unknown & 31) >> 2;");
  check("uint64_t", "uint32_t", "uint64_t", "return ~(((uint64_t)x >> 3) & 15) + (((uint64_t)x >> 3) & 15);",
        "return ~(((uint64_t)x >> 3) & 15) + ((x >> 3) & 15);");
  check("int", "uint32_t", "uint64_t", "return ~(((uint64_t)x >> 3) & 15) == y;",
        "return ~(((uint64_t)x >> 3) & 15) == y;");
  check("int", "uint64_t", "int", "printf(\"%*u\", y, (uint32_t)x);", "printf(\"%*u\", y, (uint32_t)x);");
  check("int", "uint32_t", "int", "printf(\"%u\", (uint32_t)x);", "printf(\"%u\", x);");
}

// ===========================================================================
// Lane 3: Conditional Back-Edge `do-while` (`hex_struct_loops`)
// ===========================================================================
void test_lane3_struct_loops() {
  // Positive: Form 1, Form 2, Form 3 conditional back-edge goto -> do { ... } while (cond);
  const std::vector<std::vector<std::string>> positive_cases = {
      {
          "    L_f1:",
          "    x = step(x);",
          "    if (x != 0) goto L_f1;",
      },
      {
          "    L_f2:",
          "    x = step(x);",
          "    if (x != 0)",
          "        goto L_f2;",
      },
      {
          "    L_f3:",
          "    x = step(x);",
          "    if (x != 0) {",
          "        goto L_f3;",
          "    }",
      },
  };
  for (const auto& lines : positive_cases) {
    reset_native_scratch();
    std::string out;
    const int32_t rc = run_struct_loops(lines, &out);
    assert(rc > 0);
    assert(contains(out, "do {"));
    assert(contains(out, "} while (x != 0);"));
    assert(!contains(out, "goto L_f"));
  }

  // Negative 1: Trailing else on Form 3 MUST NOT convert
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "    L_else:",
        "    x = step(x);",
        "    if (x != 0) {",
        "        goto L_else;",
        "    } else {",
        "        return 1;",
        "    }",
    };
    std::string out;
    const int32_t rc = run_struct_loops(lines, &out);
    assert(rc >= 0);
    if (rc > 0) assert(!(contains(out, "} while (") && contains(out, "else")));
  }

  // Negative 2: Unscoped break targeting outer loop MUST NOT wrap in do-while
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "    while (outer) {",
        "        L_brk:",
        "        x = step(x);",
        "        if (x < 0) break;",
        "        if (x != 0) goto L_brk;",
        "    }",
    };
    std::string out;
    const int32_t rc = run_struct_loops(lines, &out);
    assert(rc >= 0);
    if (rc > 0) assert(contains(out, "goto L_brk;"));
  }
}

// ===========================================================================
// Lane 4: `main_d == 0` Negative `sp - K` Frame Promotion (`hex_frame_promote`)
// ===========================================================================
void test_lane4_frame_promote() {
  // Positive: pure negative sp - K accesses (-4096 <= key && key + w <= 0)
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "uint8_t __hex_stack_frame[4096] = {0};",
        "uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));",
        "*(uint64 *)((uintptr_t)(sp) - 16) = x0;",
        "x8 = *(uint64 *)((uintptr_t)(sp) - 16);",
        "return x8;",
    };
    std::string out;
    const int32_t rc = run_frame_promote(lines, &out);
    assert(rc > 0);
    assert(!contains(out, "__hex_stack_frame"));
    assert(!contains(out, "((uintptr_t)(sp) - 16)"));
  }

  // Negative: key >= 0 access `*(uint64 *)sp` must bail out cleanly
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "uint8_t __hex_stack_frame[4096] = {0};",
        "uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));",
        "*(uint64 *)((uintptr_t)(sp) - 16) = x0;",
        "x9 = *(uint64 *)(uintptr_t)sp;",
        "return x9;",
    };
    std::string out;
    const int32_t rc = run_frame_promote(lines, &out);
    assert(rc == 0);
  }
}

// ===========================================================================
// Lane 5: `uint64 stack_buf[N]` Element-Typed Indexing (`rewrite_typed_pointers_c_ex`)
// ===========================================================================
void test_lane5_ptr_array_stack_buf() {
  using hex::decompiler::PtrArrayRewriteStatus;
  using hex::decompiler::rewrite_typed_pointers_c_ex;

  // Positive: _Alignas(16) uint64 stack_buf[8] with +K, +B, and +(idx << 2)
  {
    const char* src =
        "uint32_t read_stack(uint64_t idx) {\n"
        "    _Alignas(16) uint64 stack_buf[8];\n"
        "    uint32_t a = *(uint32_t *)(stack_buf + 1);\n"
        "    uint32_t b = *(uint32_t *)((uintptr_t)stack_buf + 12);\n"
        "    uint32_t c = *(uint32_t *)((uintptr_t)stack_buf + (idx << 2));\n"
        "    return a + b + c;\n"
        "}\n";
    char dst[4096];
    uint32_t out_len = 0u;
    const PtrArrayRewriteStatus st = rewrite_typed_pointers_c_ex(
        src, static_cast<uint32_t>(std::strlen(src)), dst, sizeof(dst), &out_len, false);
    assert(st == PtrArrayRewriteStatus::Rewritten);
    assert(out_len > 0u && dst[out_len] == '\0');
    assert(contains_buf(dst, out_len, "((uint32_t *)stack_buf)[2]"));
    assert(contains_buf(dst, out_len, "((uint32_t *)stack_buf)[3]"));
    assert(contains_buf(dst, out_len, "((uint32_t *)stack_buf)[idx]"));
  }

  // Negative: `&stack_buf + 1` and unaligned byte offset `+ 3` must NOT rewrite
  {
    const char* src =
        "uint32_t bad_offsets(void) {\n"
        "    uint64 stack_buf[8];\n"
        "    uint32_t a = *(uint32_t *)(&stack_buf + 1);\n"
        "    uint32_t b = *(uint32_t *)((uintptr_t)stack_buf + 3);\n"
        "    return a + b;\n"
        "}\n";
    char dst[4096];
    uint32_t out_len = 0u;
    const PtrArrayRewriteStatus st = rewrite_typed_pointers_c_ex(
        src, static_cast<uint32_t>(std::strlen(src)), dst, sizeof(dst), &out_len, false);
    assert(st == PtrArrayRewriteStatus::Unchanged);
    assert(out_len == 0u);
  }

  // Overflow & InvalidArg checks
  {
    const char* src =
        "uint32_t ovf(void) {\n"
        "    uint64 stack_buf[4];\n"
        "    return *(uint32_t *)(stack_buf + 1);\n"
        "}\n";
    const uint32_t slen = static_cast<uint32_t>(std::strlen(src));
    char tiny[8];
    uint32_t out_len = 99u;
    assert(rewrite_typed_pointers_c_ex(src, slen, tiny, sizeof(tiny), &out_len, false) ==
           PtrArrayRewriteStatus::Overflow);
    assert(out_len == 0u);

    char overlap[256];
    std::memcpy(overlap, src, slen + 1u);
    assert(rewrite_typed_pointers_c_ex(overlap, slen, overlap + 4, sizeof(overlap) - 4u, &out_len, false) ==
           PtrArrayRewriteStatus::InvalidArg);
  }
}

// ===========================================================================
// Lane 7: Multi-Line Conditional Tail-Call Epilogue (`try_emit_arm64_general`)
// ===========================================================================
void test_lane7_arm64_general_epilogue() {
  static uint8_t emit_buf[262144];
  hex::Arena arena;
  arena.init_fixed(emit_buf, sizeof(emit_buf));

  // Function with stack frame + conditional epilogue (ldp + add sp, #48 + tail b)
  const uint32_t words[] = {
      0xA9BD7BFDu,  // stp x29, x30, [sp, #-48]!
      0x910003FDu,  // mov x29, sp
      0xB4000080u,  // cbz x0, +16 -> [6]
      0xA8C37BFDu,  // ldp x29, x30, [sp], #48
      0x14000100u,  // b +0x400 (tail call)
      0xD503201Fu,  // nop
      0xD2800000u,  // mov x0, #0
      0xA8C37BFDu,  // ldp x29, x30, [sp], #48
      0xD65F03C0u,  // ret
  };
  const char* txt = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  const HexStatus st = hex::decompiler::passes::try_emit_arm64_general(
      words, 9u, 0x10008000ULL, "tail_epilogue", 13u, 0u, arena, &txt, &len, &lm, &lm_cnt);
  assert(st == HEX_OK);
  assert(txt != nullptr && len > 0u);
  // sp = sp + 48; must NOT be glued onto the same line as `if (...) {`
  assert(!contains_buf(txt, len, "{ sp = sp + 48;"));

  // Tiny-arena OOM check
  uint8_t tiny[64];
  hex::Arena tiny_arena;
  tiny_arena.init_fixed(tiny, sizeof(tiny));
  const char* oom_txt = nullptr;
  uint32_t oom_len = 0u;
  const HexLineMapEntry* oom_lm = nullptr;
  uint32_t oom_lm_cnt = 0u;
  const HexStatus oom_st = hex::decompiler::passes::try_emit_arm64_general(
      words, 9u, 0x10008000ULL, "tail_oom", 8u, 0u, tiny_arena, &oom_txt, &oom_len, &oom_lm, &oom_lm_cnt);
  assert(oom_st == HEX_ERR_OOM);
}

// ===========================================================================
// Resource Safety: Tiny-Arena OOM & Work-Budget Cap Enforcement
// ===========================================================================
void test_resource_safety_oom_and_budget() {
  // 1. Tiny output-buffer cap / overflow safety across `hex_struct_loops`, `hex_frame_promote`, `hex_ida_style_core`
  {
    HexStructInRec recs[3]{};
    recs[0] = {0u, 3u, 1u, 0u};
    recs[1] = {3u, 6u, 1u, 0u};
    recs[2] = {9u, 15u, 1u, 0u};
    const char txt[] = "L0:x = 1;if (x) goto L0;";
    char tiny_code[4]{};
    HexStructOutRec tiny_recs[1]{};
    HexStructFuncArgs a{};
    a.text_buf = txt; a.text_len = sizeof(txt) - 1u;
    a.in_recs = recs; a.in_rec_count = 3u; a.body_indent = 1u;
    a.out_code_buf = tiny_code; a.out_code_cap = sizeof(tiny_code);
    a.out_recs = tiny_recs; a.out_rec_cap = 1u;
    const int32_t rc_struct = hex_struct_loops(&a);
    assert(rc_struct < 0);
  }
  {
    const char* ls[3] = {
      "uint8_t __hex_stack_frame[4096] = {0};",
      "uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));",
      "*(uint64 *)((uintptr_t)(sp) - 16) = x0;",
    };
    std::string pool;
    HexFrameInRec recs[3]{};
    for (int i = 0; i < 3; ++i) {
      recs[i].code_off = static_cast<uint32_t>(pool.size());
      recs[i].code_len = static_cast<uint32_t>(std::strlen(ls[i]));
      pool.append(ls[i]);
      recs[i].indent = 1u;
    }
    HexFrameRecEdit tiny_e[1]{}; HexFrameNewDecl tiny_d[1]{}; char tiny_s[4]{};
    uint32_t ec = 0u, dc = 0u, sl = 0u, sa = 0u, sleft = 0u;
    HexFramePromoteArgs a{};
    a.text_buf = pool.data(); a.text_buf_len = static_cast<uint32_t>(pool.size());
    a.recs = recs; a.rec_count = 3u; a.body_indent = 1u;
    a.out_edits = tiny_e; a.out_edits_cap = 1u;
    a.out_decls = tiny_d; a.out_decls_cap = 1u;
    a.out_str_buf = tiny_s; a.out_str_cap = sizeof(tiny_s);
    a.out_edit_count = &ec; a.out_decl_count = &dc; a.out_str_len = &sl;
    a.out_sp_at = &sa; a.out_sp_left = &sleft;
    a.opt_flags = HEX_FRAME_OPT_REEXECUTABLE;
    const int32_t rc_frame = hex_frame_promote(&a);
    assert(rc_frame < 0);
  }
  {
    const char txt[] = "void f(void){int x = 1;}";
    HexStyleInRec recs[4]{};
    recs[0] = {0u, 12u, 0, HEX_STYLE_KIND_NONE, 0u};
    recs[1] = {12u, 1u, 0, HEX_STYLE_KIND_NONE, 0u};
    recs[2] = {13u, 10u, 1, HEX_STYLE_KIND_NONE, 0u};
    recs[3] = {23u, 1u, 0, HEX_STYLE_KIND_NONE, 0u};
    HexStyleOutRec tiny_out[1]{}; char tiny_str[4]{};
    HexStyleLitSpan tiny_ls[1]{}; char tiny_lb[4]{}; HexStyleOutMeta meta{};
    HexStyleArgs a{};
    a.text_buf = txt; a.text_buf_len = sizeof(txt) - 1u;
    a.recs = recs; a.rec_count = 4u; a.phase_mask = HEX_STYLE_PHASE_ALL;
    a.opt_flags = HEX_STYLE_OPT_REEXECUTABLE;
    a.in_sig_idx = -1; a.in_open_idx = -1; a.in_close_idx = -1;
    a.out_recs = tiny_out; a.out_recs_cap = 1u;
    a.out_str_buf = tiny_str; a.out_str_cap = sizeof(tiny_str);
    a.out_lit_spans = tiny_ls; a.out_lit_spans_cap = 1u;
    a.out_lits_buf = tiny_lb; a.out_lits_buf_cap = sizeof(tiny_lb);
    a.out_meta = &meta;
    const int32_t rc_style = hex_ida_style_core(&a);
    assert(rc_style < 0);
  }
  // 1b. Scratch-arena exhaustion (16B cap): verify hex_engine_scratch_alloc OOM returns nullptr
  //     and passes using static BSS arenas (hex_ida_style_core / hex_struct_loops / hex_frame_promote)
  //     remain crash-free when scratch returns nullptr.
  {
    reset_native_scratch(16u);
    assert(hex_engine_scratch_alloc(32u) == nullptr);
    std::string out;
    const std::vector<std::string> lines = {
        "uint64 oom_style(uint64 a0)",
        "{",
        "    uint64 x = a0 + 1;",
        "    return x;",
        "}",
    };
    const int32_t rc_oom_style = run_style_core(lines, HEX_STYLE_OPT_REEXECUTABLE, 0u, &out);
    assert(rc_oom_style == -HEX_ERR_OOM || rc_oom_style > 0);
    reset_native_scratch();
  }
  // 2. Large-function work-budget cap enforcement in `hex_ida_style_core`
  {
    reset_native_scratch();
    std::vector<std::string> big_fn;
    big_fn.push_back("int big_budget_fn(int a0)");
    big_fn.push_back("{");
    big_fn.push_back("    int acc = a0;");
    for (int i = 0; i < 200; ++i) {
      big_fn.push_back("    acc = acc + " + std::to_string(i) + ";");
    }
    big_fn.push_back("    return acc;");
    big_fn.push_back("}");

    std::string out;
    HexStyleOutMeta meta{};
    const uint32_t budget_flags = HEX_STYLE_OPT_REEXECUTABLE | HEX_STYLE_OPT_HAS_WORK_BUDGET |
                                  HEX_STYLE_OPT_STRUCTURE | HEX_STYLE_OPT_TIDY_EXPR;
    const int32_t rc = run_style_core(big_fn, budget_flags, 1u, &out, &meta);
    assert(rc > 0);
    assert((meta.out_flags & HEX_STYLE_OUT_OVER_BUDGET) != 0u);
  }
}

}  // namespace

int main() {
  test_lane1_and_lane6_style_core();
  test_lane2_expr_tidy();
  test_lane2_typed_expressions();
  test_lane3_struct_loops();
  test_lane4_frame_promote();
  test_lane5_ptr_array_stack_buf();
  test_lane7_arm64_general_epilogue();
  test_resource_safety_oom_and_budget();
  std::puts("test_refine_metrics: ALL PASS");
  return 0;
}
