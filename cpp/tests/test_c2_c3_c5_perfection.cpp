// Native C++20 unit tests for C2 (bodyLineRatio) / C3 (castRatio) / C5 (pseudoStack) Perfection
// (Lanes 1-5 & 7 + OOM / Overflow / Work-Budget resource safety).
//
// Compile & link command (freestanding decompiler TUs + native test driver):
//   g++ -std=c++20 -O2 -Icpp/include -Icpp/src \
//     cpp/tests/test_c2_c3_c5_perfection.cpp \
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
//     -o /working_dir/c_1c89f9c4918aca1b/artifacts/file_generation/ttl=63d/intermediate/test_c2_c3_c5_perfection \
//     && /working_dir/c_1c89f9c4918aca1b/artifacts/file_generation/ttl=63d/intermediate/test_c2_c3_c5_perfection

#include "hex_abi.hpp"
#include "hex_ida_expr.hpp"
#include "hex_ida_pointers.hpp"
#include "hex_ida_style.hpp"
#include "decompiler/arm64_ptr_array_pass.hpp"
#include "decompiler/passes/arm64_general_emit.hpp"

namespace hex::decompiler::passes {
void set_general_scratch_arena(hex::Arena* scratch);
}

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <utility>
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
// Helper: invoke `hex_pointers_rewrite`
// ---------------------------------------------------------------------------
int32_t run_pointers_rewrite(
    const std::vector<std::string>& lines,
    uint32_t flags,
    std::string* out_text,
    std::string* out_typedefs = nullptr) {
  std::string text_pool;
  std::vector<HexPtrInRec> in_recs;
  in_recs.reserve(lines.size());
  for (size_t i = 0u; i < lines.size(); ++i) {
    HexPtrInRec r{};
    r.code_off = static_cast<uint32_t>(text_pool.size());
    r.code_len = static_cast<uint32_t>(lines[i].size());
    text_pool.append(lines[i]);
    if (lines[i].empty()) r.flags |= HEX_PTR_IN_BLANK;
    if (i == 0u) r.flags |= HEX_PTR_IN_IS_SIG;
    in_recs.push_back(r);
  }

  std::vector<HexPtrRecEdit> out_edits(512u);
  std::vector<char> out_str(65536u);
  std::vector<char> out_td(16384u);
  uint32_t edit_cnt = 0u, str_len = 0u, td_len = 0u;

  HexPtrRewriteArgs args{};
  args.text_buf = text_pool.data();
  args.text_buf_len = static_cast<uint32_t>(text_pool.size());
  args.recs = in_recs.data();
  args.rec_count = static_cast<uint32_t>(in_recs.size());
  args.flags = flags;
  args.out_edits = out_edits.data();
  args.out_edits_cap = static_cast<uint32_t>(out_edits.size());
  args.out_str_buf = out_str.data();
  args.out_str_cap = static_cast<uint32_t>(out_str.size());
  args.out_edit_count = &edit_cnt;
  args.out_str_len = &str_len;
  args.out_typedef_buf = out_td.data();
  args.out_typedef_cap = static_cast<uint32_t>(out_td.size());
  args.out_typedef_len = &td_len;

  const int32_t rc = hex_pointers_rewrite(&args);
  if (rc > 0 && out_text) {
    std::vector<std::string> rendered = lines;
    for (uint32_t i = 0u; i < edit_cnt; ++i) {
      const HexPtrRecEdit& e = out_edits[i];
      if (e.rec_idx < rendered.size()) {
        rendered[e.rec_idx] = std::string(out_str.data() + e.str_off, e.str_len);
      }
    }
    out_text->clear();
    for (const auto& s : rendered) {
      out_text->append(s);
      out_text->push_back('\n');
    }
  }
  if (rc > 0 && out_typedefs) {
    out_typedefs->assign(out_td.data(), td_len);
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

// ---------------------------------------------------------------------------
// Helper: invoke `hex_ida_style_core`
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
  int32_t sig_idx = -1, open_idx = -1, close_idx = -1;
  for (size_t i = 0u; i < lines.size(); ++i) {
    const std::string& line = lines[i];
    size_t sp = 0u;
    while (sp < line.size() && line[sp] == ' ') ++sp;
    std::string trimmed = line.substr(sp);
    HexStyleInRec r{};
    r.code_off = static_cast<uint32_t>(text_pool.size());
    r.code_len = static_cast<uint32_t>(trimmed.size());
    text_pool.append(trimmed);
    r.indent = static_cast<int32_t>(sp / 4u);
    if (trimmed.empty()) {
      r.kind = HEX_STYLE_KIND_BLANK;
      r.flags = HEX_STYLE_REC_BLANK;
    } else if (sig_idx < 0) {
      sig_idx = static_cast<int32_t>(i);
      r.kind = HEX_STYLE_KIND_SIG;
    } else if (open_idx < 0 && trimmed == "{") {
      open_idx = static_cast<int32_t>(i);
      r.kind = HEX_STYLE_KIND_NONE;
    } else if (i + 1u == lines.size() && trimmed == "}") {
      close_idx = static_cast<int32_t>(i);
      r.kind = HEX_STYLE_KIND_NONE;
    } else {
      r.kind = HEX_STYLE_KIND_STMT;
    }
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
  args.in_sig_idx = sig_idx;
  args.in_open_idx = open_idx;
  args.in_close_idx = close_idx;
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

// ===========================================================================
// Lane 1: Synthesized `hex_s_<hash> *s_X` cast elision (`hex_pointers_rewrite`)
// ===========================================================================
void test_lane1_pointers_struct_cast_elision() {
  const uint32_t flags =
      HEX_PTR_OPT_FALLBACK_STRUCT | HEX_PTR_OPT_REEXECUTABLE | HEX_PTR_OPT_INFER_STRUCTS;

  // Positive: local struct-promoted var `uint64 p0 = a0` omits redundant `(uintptr_t)` in `hex_s_<hash> *p0 = (hex_s_<hash> *)a0;`
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "uint64 read_struct_u64(uint64 a0)",
        "{",
        "void *p0;",
        "uint32_t v1;",
        "uint64 v2;",
        "p0 = a0;",
        "v1 = *(uint32_t *)p0;",
        "v2 = *(uint64 *)(p0 + 8);",
        "return v1 + v2;",
        "}",
    };
    std::string out, td;
    const int32_t rc = run_pointers_rewrite(lines, flags, &out, &td);
    assert(rc > 0);
    assert(contains(td, "typedef struct hex_s_"));
    assert(contains(out, "*p0;"));
    assert(contains(out, "p0 = (hex_s_"));
    assert(!contains(out, "(uintptr_t)a0"));
  }

  // Negative: 32-bit integer `a1` must NEVER drop `(uintptr_t)`
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "uint64 read_struct_u32(uint32_t a1)",
        "{",
        "uint32_t v1;",
        "uint64 v2;",
        "v1 = *(uint32_t *)((uintptr_t)a1 + 0);",
        "v2 = *(uint64 *)((uintptr_t)a1 + 8);",
        "return v1 + v2;",
        "}",
    };
    std::string out, td;
    const int32_t rc = run_pointers_rewrite(lines, flags, &out, &td);
    assert(rc >= 0);
    if (rc > 0 && contains(out, "*s_a1 =")) {
      assert(contains(out, "(uintptr_t)a1"));
    }
  }
}

// ===========================================================================
// Lane 2: Function-pointer null `(uintptr_t)0` & zero-shift folding (`hex_expr_tidy_function`)
// ===========================================================================
void test_lane2_expr_fnptr_null_and_zero_shift() {
  reset_native_scratch();
  std::string out;
  const int32_t rc = run_expr_tidy(
      "uint64 test_fnptr_shift(uint64 a0, uint32_t a1)",
      "uint64",
      {{"a0", "uint64"}, {"a1", "uint32_t"}},
      {
          {"void (*fp0)(int);", true},
          {"void (*fp1)(int);", true},
          {"void (*fp2)(int);", true},
          {"int64_t sh0;", true},
          {"int64_t sh_bad;", true},
          {"fp0 = (void (*)(int))(uintptr_t)0;", false},
          {"fp1 = (void (*)(int))(uintptr_t)0ULL;", false},
          {"fp2 = (void (*)(int))(uintptr_t)a0;", false},
          {"sh0 = (int64_t)(0 << 32) >> 30;", false},
          {"sh_bad = 0 << 64;", false},
          {"return (uint64)sh0 + (uint64)sh_bad + (a1 == (uint32_t)0);", false},
      },
      HEX_EXPR_OPT_REEXECUTABLE,
      &out);
  assert(rc >= 0);
  // Null function-pointer casts strip (uintptr_t)
  assert(contains(out, "fp0 = (void (*)(int))0;"));
  assert(contains(out, "fp1 = (void (*)(int))0ULL;") || contains(out, "fp1 = (void (*)(int))0;"));
  // Non-zero function-pointer cast MUST keep (uintptr_t)
  assert(contains(out, "fp2 = (void (*)(int))(uintptr_t)a0;"));
  // Valid zero-shift folds to 0
  assert(contains(out, "sh0 = 0LL;") || contains(out, "sh0 = 0;"));
  // Invalid shift count K >= 64 MUST NOT fold
  assert(contains(out, "0 << 64"));
}

// ===========================================================================
// Lane 3: Generalized `stack_buf[N]` `{1,2,4,8,16}` + Case A guards (`rewrite_typed_pointers_c_ex`)
// ===========================================================================
void test_lane3_ptr_array_generalized_stack_buf() {
  using hex::decompiler::PtrArrayRewriteStatus;
  using hex::decompiler::rewrite_typed_pointers_c_ex;

  // Positive: elem_size 4 (`uint32_t stack_buf[16]`) and elem_size 1 (`uint8_t stack_buf[32]`)
  {
    const char* src =
        "uint32_t read_u32_buf(void) {\n"
        "    uint32_t stack_buf[16];\n"
        "    uint32_t a = *(uint32_t *)(stack_buf + 2);\n"
        "    uint16_t b = *(uint16_t *)(stack_buf + 1);\n"
        "    uint8_t c = *(uint8_t *)((uintptr_t)stack_buf + 5);\n"
        "    return a + b + c;\n"
        "}\n";
    char dst[4096];
    uint32_t out_len = 0u;
    const PtrArrayRewriteStatus st = rewrite_typed_pointers_c_ex(
        src, static_cast<uint32_t>(std::strlen(src)), dst, sizeof(dst), &out_len, false);
    assert(st == PtrArrayRewriteStatus::Rewritten);
    assert(out_len > 0u && dst[out_len] == '\0');
    assert(contains_buf(dst, out_len, "stack_buf[2]"));
    assert(contains_buf(dst, out_len, "((uint16_t *)stack_buf)[2]"));
    assert(contains_buf(dst, out_len, "((uint8_t *)stack_buf)[5]"));
  }

  {
    const char* src =
        "uint32_t read_u8_buf(void) {\n"
        "    uint8_t stack_buf[32];\n"
        "    return *(uint32_t *)(stack_buf + 8);\n"
        "}\n";
    char dst[4096];
    uint32_t out_len = 0u;
    const PtrArrayRewriteStatus st = rewrite_typed_pointers_c_ex(
        src, static_cast<uint32_t>(std::strlen(src)), dst, sizeof(dst), &out_len, false);
    assert(st == PtrArrayRewriteStatus::Rewritten);
    assert(contains_buf(dst, out_len, "((uint32_t *)stack_buf)[2]"));
  }

  // Negative: &stack_buf + 1, unaligned offset, const drop, and (p)++ postfix guard
  {
    const char* src =
        "uint32_t guard_cases(int *p) {\n"
        "    const uint32_t cbuf[8] = {0};\n"
        "    uint8_t stack_buf[32];\n"
        "    uint32_t a = *(uint32_t *)(&stack_buf + 1);\n"
        "    uint32_t b = *(uint32_t *)(stack_buf + 1);\n"
        "    uint32_t c = *(uint32_t *)(cbuf + 2);\n"
        "    int d = *(int *)(p)++;\n"
        "    return a + b + c + (uint32_t)d;\n"
        "}\n";
    char dst[4096];
    uint32_t out_len = 0u;
    const PtrArrayRewriteStatus st = rewrite_typed_pointers_c_ex(
        src, static_cast<uint32_t>(std::strlen(src)), dst, sizeof(dst), &out_len, false);
    assert(st == PtrArrayRewriteStatus::Unchanged || st == PtrArrayRewriteStatus::Rewritten);
    if (st == PtrArrayRewriteStatus::Rewritten) {
      assert(!contains_buf(dst, out_len, "((uint32_t *)cbuf)["));
      assert(!contains_buf(dst, out_len, "*p++"));
      assert(contains_buf(dst, out_len, "&stack_buf + 1"));
    }
  }

  // Overflow & InvalidArg checks
  {
    const char* src =
        "uint32_t ovf(void) {\n"
        "    uint8_t stack_buf[32];\n"
        "    return *(uint32_t *)(stack_buf + 8);\n"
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
// Lane 4 & 5: Zero-read pure DCE in loops + Post-tidy DCE & chained casts (`hex_ida_style_core`)
// ===========================================================================
void test_lane4_and_lane5_style_core() {
  const uint32_t flags = HEX_STYLE_OPT_REEXECUTABLE | HEX_STYLE_OPT_STRUCTURE |
                         HEX_STYLE_OPT_PROMOTE_FRAME | HEX_STYLE_OPT_TIDY_EXPR;

  // Lane 4 positive: dead zero-read FP shadow store inside `do { ... } while` loop eliminated
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "uint32_t loop_dead_fp(uint32_t n)",
        "{",
        "    uint32_t i = 0;",
        "    float dead_f = 0.0f;",
        "    do {",
        "        dead_f = __hex_u32_to_f32(i);",
        "        i = i + 1;",
        "    } while (i < n);",
        "    return i;",
        "}",
    };
    std::string out;
    const int32_t rc = run_style_core(lines, flags, 0u, &out);
    assert(rc > 0);
    assert(!contains(out, "__hex_u32_to_f32"));
  }

  // Lane 4 negative: address-taken `&(v)` and `arr[v] = 1` read-set guards preserve stores
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "int guard_reads(int *arr, int a0)",
        "{",
        "    int addr_v = 0;",
        "    int idx_v = 0;",
        "    addr_v = 42;",
        "    take_ptr(&(addr_v));",
        "    idx_v = a0;",
        "    arr[idx_v] = 7;",
        "    return arr[0];",
        "}",
    };
    std::string out;
    const int32_t rc = run_style_core(lines, flags, 0u, &out);
    assert(rc > 0);
    assert(contains(out, "42"));
    assert(contains(out, "arr["));
  }

  // Lane 5 positive: `(void *)(uintptr_t)(a3)` parenthesized 64-bit ident & `(uint64)(uintptr_t)p`
  {
    reset_native_scratch();
    const std::vector<std::string> lines = {
        "uint64 post_casts(uint64 a3, int *p)",
        "{",
        "    void *q = (void *)(uintptr_t)(a3);",
        "    uint64 u = (uint64)(uintptr_t)p;",
        "    return u + (uintptr_t)q;",
        "}",
    };
    std::string out;
    const int32_t rc = run_style_core(lines, flags, 0u, &out);
    assert(rc > 0);
    assert(!contains(out, "(void *)(uintptr_t)(a3)"));
    assert(!contains(out, "(uint64)(uintptr_t)p"));
    assert(contains(out, "(uintptr_t)p"));
  }
}

// ===========================================================================
// Lane 7: Conditional `sp` restore + external tail-call epilogue (`try_emit_arm64_general`)
// ===========================================================================
void test_lane7_arm64_general_tail_call_epilogue() {
  static uint8_t emit_buf[262144];
  static uint8_t scratch_buf[262144];
  hex::Arena work_arena;

  // Positive: escaped stack frame + conditional epilogue with `sp = sp + 48` + external tail branch `b +0x100`
  // must emit `sp = sp + 48;` on its own line inside a multi-line block (hitting try_rule5)
  {
    hex::Arena arena;
    arena.init_fixed(emit_buf, sizeof(emit_buf));
    work_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    hex::decompiler::passes::set_general_scratch_arena(&work_arena);
    const uint32_t words[] = {
        0xD100C3FFu,  // [0] sub sp, sp, #48
        0xA9027BFDu,  // [1] stp x29, x30, [sp, #32]
        0xF9000BE0u,  // [2] str x0, [sp, #16]
        0x910043E0u,  // [3] add x0, sp, #16
        0x94000040u,  // [4] bl +0x100
        0xB40000A0u,  // [5] cbz x0, +20 -> [10]
        0xF9400BE0u,  // [6] ldr x0, [sp, #16]
        0xA9427BFDu,  // [7] ldp x29, x30, [sp, #32]
        0x9100C3FFu,  // [8] add sp, sp, #48
        0xD65F03C0u,  // [9] ret
        0xD2800020u,  // [10] mov x0, #1
        0xA9427BFDu,  // [11] ldp x29, x30, [sp, #32]
        0x9100C3FFu,  // [12] add sp, sp, #48
        0x14000040u,  // [13] b +0x100 (external tail call -> return sub_<addr>(...);)
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr;
    uint32_t lm_cnt = 0u;
    const HexStatus st = hex::decompiler::passes::try_emit_arm64_general(
        words, 14u, 0x1000ULL, "cond_tail_ep", 12u, 0u, arena, &txt, &len, &lm, &lm_cnt);
    assert(st == HEX_OK);
    assert(txt != nullptr && len > 0u);
    assert(contains_buf(txt, len, "__hex_stack_frame"));
    assert(contains_buf(txt, len, "if (x0 == 0) {\n"));
    assert(contains_buf(txt, len, "        sp = sp + 48;\n        return sub_"));
    assert(!contains_buf(txt, len, "sp = sp + 48; return sub_"));
  }

  // Negative: normal conditional epilogue without external tail call stays single-line
  {
    hex::Arena arena;
    arena.init_fixed(emit_buf, sizeof(emit_buf));
    work_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    hex::decompiler::passes::set_general_scratch_arena(&work_arena);
    const uint32_t words[] = {
        0xD100C3FFu,  // [0] sub sp, sp, #48
        0xA9027BFDu,  // [1] stp x29, x30, [sp, #32]
        0xF9000BE0u,  // [2] str x0, [sp, #16]
        0x910043E0u,  // [3] add x0, sp, #16
        0x94000040u,  // [4] bl +0x100
        0xB40000A0u,  // [5] cbz x0, +20 -> [10]
        0xF9400BE0u,  // [6] ldr x0, [sp, #16]
        0xA9427BFDu,  // [7] ldp x29, x30, [sp, #32]
        0x9100C3FFu,  // [8] add sp, sp, #48
        0xD65F03C0u,  // [9] ret
        0xD2800020u,  // [10] mov x0, #1
        0xA9427BFDu,  // [11] ldp x29, x30, [sp, #32]
        0x9100C3FFu,  // [12] add sp, sp, #48
        0xD65F03C0u,  // [13] ret (normal ret -> stays single-line)
    };
    const char* txt = nullptr;
    uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr;
    uint32_t lm_cnt = 0u;
    const HexStatus st = hex::decompiler::passes::try_emit_arm64_general(
        words, 14u, 0x1000ULL, "cond_ret_ep", 11u, 0u, arena, &txt, &len, &lm, &lm_cnt);
    assert(st == HEX_OK);
    assert(txt != nullptr && len > 0u);
    assert(contains_buf(txt, len, "__hex_stack_frame"));
    assert(contains_buf(txt, len, "sp = sp + 48; return x0; }"));
  }
  hex::decompiler::passes::set_general_scratch_arena(nullptr);
}

// ===========================================================================
// Resource Safety: Tiny-Arena OOM (`-HEX_ERR_OOM` / `HEX_ERR_OOM`) & Budget Cap
// ===========================================================================
void test_resource_safety_oom_and_budget() {
  // 1. Scratch allocator OOM + tiny output capacity OOM on `hex_pointers_rewrite`
  {
    reset_native_scratch(16u);
    assert(hex_engine_scratch_alloc(32u) == nullptr);
    reset_native_scratch();
    const char* lines3[] = {"uint64 f(uint64 a0)", "{", "return *(uint64 *)((uintptr_t)a0 + 8);"};
    const char* lines4[] = {"uint64 f(uint64 a0)", "{", "return *(uint64 *)((uintptr_t)a0 + 8);", "}"};
    (void)lines3;
    std::string pool;
    HexPtrInRec recs[4]{};
    for (int i = 0; i < 4; ++i) {
      recs[i].code_off = static_cast<uint32_t>(pool.size());
      recs[i].code_len = static_cast<uint32_t>(std::strlen(lines4[i]));
      pool.append(lines4[i]);
      if (i == 0) recs[i].flags |= HEX_PTR_IN_IS_SIG;
    }
    HexPtrRecEdit out_edit{};
    char out_str[4] = {};
    uint32_t edit_cnt = 0u, str_len = 0u;
    HexPtrRewriteArgs args{};
    args.text_buf = pool.data();
    args.text_buf_len = static_cast<uint32_t>(pool.size());
    args.recs = recs;
    args.rec_count = 4u;
    args.flags = 0u;
    args.out_edits = &out_edit;
    args.out_edits_cap = 1u;
    args.out_str_buf = out_str;
    args.out_str_cap = 4u;
    args.out_edit_count = &edit_cnt;
    args.out_str_len = &str_len;
    const int32_t rc = hex_pointers_rewrite(&args);
    assert(rc == -HEX_ERR_OOM);
  }

  // 2. Tiny output capacity OOM on `hex_expr_tidy_function`
  {
    reset_native_scratch();
    const char* sig = "int f(int a0)";
    const char* ret = "int";
    const char* line = "return (0 << 2) + (int)a0;";
    std::string pool;
    HexExprTidyRec rec{};
    rec.code_off = 0u;
    rec.code_len = static_cast<uint32_t>(std::strlen(line));
    pool.append(line);
    const uint32_t sig_off = static_cast<uint32_t>(pool.size());
    const uint32_t sig_len = static_cast<uint32_t>(std::strlen(sig));
    pool.append(sig);
    const uint32_t ret_off = static_cast<uint32_t>(pool.size());
    const uint32_t ret_len = static_cast<uint32_t>(std::strlen(ret));
    pool.append(ret);
    char out_code[2] = {};
    HexExprTidyEdit out_edit{};
    uint32_t edit_cnt = 0u;
    HexExprTidyArgs args{};
    args.text_buf = pool.data();
    args.text_buf_len = static_cast<uint32_t>(pool.size());
    args.sig_off = sig_off;
    args.sig_len = sig_len;
    args.ret_off = ret_off;
    args.ret_len = ret_len;
    args.recs = &rec;
    args.rec_count = 1u;
    args.out_code_buf = out_code;
    args.out_code_cap = 2u;
    args.out_edits = &out_edit;
    args.out_edits_cap = 1u;
    args.out_edit_count = &edit_cnt;
    args.opt_flags = HEX_EXPR_OPT_REEXECUTABLE;
    const int32_t rc = hex_expr_tidy_function(&args);
    assert(rc == -HEX_ERR_OOM);
  }

  // 3. Tiny output capacity OOM on `hex_ida_style_core`
  {
    reset_native_scratch();
    const char* lines4[] = {"int f(int a0)", "{", "return a0;", "}"};
    std::string pool;
    HexStyleInRec recs[4]{};
    for (int i = 0; i < 4; ++i) {
      recs[i].code_off = static_cast<uint32_t>(pool.size());
      recs[i].code_len = static_cast<uint32_t>(std::strlen(lines4[i]));
      pool.append(lines4[i]);
      recs[i].indent = (i == 2) ? 1 : 0;
      recs[i].kind = (i == 0) ? HEX_STYLE_KIND_SIG : ((i == 2) ? HEX_STYLE_KIND_STMT : HEX_STYLE_KIND_NONE);
    }
    HexStyleOutRec out_rec{};
    char out_str[4] = {};
    HexStyleOutMeta meta{};
    HexStyleArgs args{};
    args.text_buf = pool.data();
    args.text_buf_len = static_cast<uint32_t>(pool.size());
    args.recs = recs;
    args.rec_count = 4u;
    args.phase_mask = HEX_STYLE_PHASE_ALL;
    args.opt_flags = HEX_STYLE_OPT_REEXECUTABLE;
    args.in_sig_idx = 0;
    args.in_open_idx = 1;
    args.in_close_idx = 3;
    args.out_recs = &out_rec;
    args.out_recs_cap = 1u;
    args.out_str_buf = out_str;
    args.out_str_cap = 4u;
    args.out_meta = &meta;
    const int32_t rc = hex_ida_style_core(&args);
    assert(rc == -HEX_ERR_OOM);
  }

  // 4. Tiny emit arena OOM on `try_emit_arm64_general`
  {
    uint8_t tiny[64];
    hex::Arena tiny_arena;
    tiny_arena.init_fixed(tiny, sizeof(tiny));
    const uint32_t words[] = {0xD2800000u, 0xD65F03C0u};
    const char* txt = nullptr;
    uint32_t len = 0u;
    const HexLineMapEntry* lm = nullptr;
    uint32_t lm_cnt = 0u;
    const HexStatus st = hex::decompiler::passes::try_emit_arm64_general(
        words, 2u, 0x1000B000ULL, "oom_fn", 6u, 0u, tiny_arena, &txt, &len, &lm, &lm_cnt);
    assert(st == HEX_ERR_OOM);
  }

  // 5. Work-budget cap enforcement (`HEX_STYLE_OPT_HAS_WORK_BUDGET`, work_budget = 1)
  {
    reset_native_scratch();
    std::vector<std::string> big_fn;
    big_fn.push_back("int big_fn(int a0)");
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
  test_lane1_pointers_struct_cast_elision();
  test_lane2_expr_fnptr_null_and_zero_shift();
  test_lane3_ptr_array_generalized_stack_buf();
  test_lane4_and_lane5_style_core();
  test_lane7_arm64_general_tail_call_epilogue();
  test_resource_safety_oom_and_budget();
  std::puts("test_c2_c3_c5_perfection: ALL PASS");
  return 0;
}
