#include "decompiler/arm64_ptr_array_pass.hpp"

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

namespace {

using hex::decompiler::PtrArrayRewriteStatus;
using hex::decompiler::rewrite_typed_pointers_c;
using hex::decompiler::rewrite_typed_pointers_c_ex;

bool contains(const char* s, uint32_t len, const char* needle) {
  if (!s || !needle) return false;
  const size_t nlen = std::strlen(needle);
  if (nlen == 0u) return true;
  if (len < nlen) return false;
  for (uint32_t i = 0u; i + nlen <= len; ++i) {
    if (std::memcmp(s + i, needle, nlen) == 0) return true;
  }
  return false;
}

void test_array_subscript_and_deref_rewrites() {
  const char* src =
      "int sum_elems(int *p) {\n"
      "    int a = *(int *)p;\n"
      "    int b = *(int *)((char *)p + 8);\n"
      "    int c = *(int *)((uintptr_t)p + 12);\n"
      "    return a + b + c;\n"
      "}\n";
  const uint32_t src_len = static_cast<uint32_t>(std::strlen(src));
  char dst[4096];
  uint32_t out_len = 0u;

  const PtrArrayRewriteStatus st =
      rewrite_typed_pointers_c_ex(src, src_len, dst, sizeof(dst), &out_len, false);
  assert(st == PtrArrayRewriteStatus::Rewritten);
  assert(out_len > 0u && out_len < sizeof(dst));
  assert(dst[out_len] == '\0');
  assert(contains(dst, out_len, "*p"));
  assert(contains(dst, out_len, "p[2]"));
  assert(contains(dst, out_len, "p[3]"));

  // Compatibility bool wrapper must agree
  char dst2[4096];
  uint32_t out_len2 = 0u;
  assert(rewrite_typed_pointers_c(src, src_len, dst2, sizeof(dst2), &out_len2, false));
  assert(out_len2 == out_len);
  assert(std::memcmp(dst, dst2, out_len + 1u) == 0);
}

void test_c11_and_gcc14_safety_protections() {
  // 1. (uintptr_t) and (intptr_t) casts must NEVER be stripped in C11 safe mode
  {
    const char* src =
        "uint64_t ptr_to_int(int *p, int *q) {\n"
        "    uint64_t a = (uintptr_t)p;\n"
        "    int64_t b = (intptr_t)q;\n"
        "    return a + (uint64_t)b;\n"
        "}\n";
    const uint32_t src_len = static_cast<uint32_t>(std::strlen(src));
    char dst[4096];
    uint32_t out_len = 0u;
    const PtrArrayRewriteStatus st =
        rewrite_typed_pointers_c_ex(src, src_len, dst, sizeof(dst), &out_len, false);
    assert(st == PtrArrayRewriteStatus::Unchanged || st == PtrArrayRewriteStatus::Rewritten);
    const char* check_buf = (st == PtrArrayRewriteStatus::Rewritten) ? dst : src;
    const uint32_t check_len = (st == PtrArrayRewriteStatus::Rewritten) ? out_len : src_len;
    assert(contains(check_buf, check_len, "(uintptr_t)p"));
    assert(contains(check_buf, check_len, "(intptr_t)q"));
  }

  // 2. void * pointer must never be rewritten into invalid void-pointer subscript `vp[...]`
  {
    const char* src =
        "int read_void_ptr(void *vp) {\n"
        "    return *(int *)((char *)vp + 8);\n"
        "}\n";
    const uint32_t src_len = static_cast<uint32_t>(std::strlen(src));
    char dst[4096];
    uint32_t out_len = 0u;
    const PtrArrayRewriteStatus st =
        rewrite_typed_pointers_c_ex(src, src_len, dst, sizeof(dst), &out_len, false);
    assert(st == PtrArrayRewriteStatus::Unchanged || st == PtrArrayRewriteStatus::Rewritten);
    if (st == PtrArrayRewriteStatus::Rewritten) {
      assert(!contains(dst, out_len, "vp["));
    }
  }

  // 3. varargs casts and shift-lhs casts must be preserved
  {
    const char* src =
        "uint64_t varargs_and_shift(char *buf, uint32_t x) {\n"
        "    snprintf(buf, 32, \"%llu\", (unsigned long long)x);\n"
        "    return ((uint64_t)x) << 32;\n"
        "}\n";
    const uint32_t src_len = static_cast<uint32_t>(std::strlen(src));
    char dst[4096];
    uint32_t out_len = 0u;
    const PtrArrayRewriteStatus st =
        rewrite_typed_pointers_c_ex(src, src_len, dst, sizeof(dst), &out_len, false);
    assert(st == PtrArrayRewriteStatus::Unchanged || st == PtrArrayRewriteStatus::Rewritten);
    const char* check_buf = (st == PtrArrayRewriteStatus::Rewritten) ? dst : src;
    const uint32_t check_len = (st == PtrArrayRewriteStatus::Rewritten) ? out_len : src_len;
    assert(contains(check_buf, check_len, "(unsigned long long)x"));
    assert(contains(check_buf, check_len, "(uint64_t)x"));
  }
}

void test_ida_pseudo_types_safe_skip() {
  const char* src =
      "unsigned __int64 ida_fn(_QWORD *p, _DWORD *q) {\n"
      "    _DWORD v = *(_DWORD *)((char *)q + 4);\n"
      "    unsigned __int64 w = *(unsigned __int64 *)((char *)p + 8);\n"
      "    return w + v;\n"
      "}\n";
  const uint32_t src_len = static_cast<uint32_t>(std::strlen(src));
  char dst[4096];
  uint32_t out_len = 0u;

  const PtrArrayRewriteStatus st =
      rewrite_typed_pointers_c_ex(src, src_len, dst, sizeof(dst), &out_len, false);
  // Unrecognized IDA pseudo-types must be safely skipped without corruption or crash
  assert(st == PtrArrayRewriteStatus::Unchanged || st == PtrArrayRewriteStatus::Rewritten);
  if (st == PtrArrayRewriteStatus::Rewritten) {
    assert(out_len > 0u && dst[out_len] == '\0');
    assert(contains(dst, out_len, "return w + v;"));
  } else {
    assert(out_len == 0u);
  }
}

void test_status_codes_and_error_handling() {
  char dst[4096];
  uint32_t out_len = 123u;

  // 1. Unchanged
  {
    const char* clean =
        "int add_vals(int a, int b) {\n"
        "    return a + b;\n"
        "}\n";
    const uint32_t clean_len = static_cast<uint32_t>(std::strlen(clean));
    out_len = 999u;
    assert(rewrite_typed_pointers_c_ex(clean, clean_len, dst, sizeof(dst), &out_len, false) ==
           PtrArrayRewriteStatus::Unchanged);
    assert(out_len == 0u);
    assert(!rewrite_typed_pointers_c(clean, clean_len, dst, sizeof(dst), &out_len, false));
  }

  // 2. Overflow (dst_cap too small for rewritten output)
  {
    const char* src =
        "int read_idx(int *p) {\n"
        "    return *(int *)((char *)p + 8);\n"
        "}\n";
    const uint32_t src_len = static_cast<uint32_t>(std::strlen(src));
    char tiny[8];
    out_len = 777u;
    assert(rewrite_typed_pointers_c_ex(src, src_len, tiny, sizeof(tiny), &out_len, false) ==
           PtrArrayRewriteStatus::Overflow);
    assert(out_len == 0u);
    assert(!rewrite_typed_pointers_c(src, src_len, tiny, sizeof(tiny), &out_len, false));
  }

  // 3. InvalidArg: nullptr src / dst / out_len, zero dst_cap, overlapping buffers
  {
    const char* src = "int f(int *p) { return *(int *)p; }\n";
    const uint32_t src_len = static_cast<uint32_t>(std::strlen(src));

    assert(rewrite_typed_pointers_c_ex(nullptr, src_len, dst, sizeof(dst), &out_len, false) ==
           PtrArrayRewriteStatus::InvalidArg);
    assert(rewrite_typed_pointers_c_ex(src, src_len, nullptr, sizeof(dst), &out_len, false) ==
           PtrArrayRewriteStatus::InvalidArg);
    assert(rewrite_typed_pointers_c_ex(src, src_len, dst, sizeof(dst), nullptr, false) ==
           PtrArrayRewriteStatus::InvalidArg);
    assert(rewrite_typed_pointers_c_ex(src, src_len, dst, 0u, &out_len, false) ==
           PtrArrayRewriteStatus::InvalidArg);

    // Overlapping [src, src+src_len) and [dst, dst+dst_cap)
    char overlap[256];
    std::memcpy(overlap, src, src_len + 1u);
    assert(rewrite_typed_pointers_c_ex(overlap, src_len, overlap + 4, sizeof(overlap) - 4u, &out_len, false) ==
           PtrArrayRewriteStatus::InvalidArg);
    assert(rewrite_typed_pointers_c_ex(overlap + 4, src_len, overlap, sizeof(overlap), &out_len, false) ==
           PtrArrayRewriteStatus::InvalidArg);
  }
}

}  // namespace

int main() {
  test_array_subscript_and_deref_rewrites();
  test_c11_and_gcc14_safety_protections();
  test_ida_pseudo_types_safe_skip();
  // Swapped integer + pointer operands must NEVER emit `((T *)int_var)[ptr_var]`
  {
    char out_buf[4096];
    uint32_t olen = 0u;
    const char* s1 =
        "void f(void *t7, uint64_t t6) {\n"
        "    *(uint8_t *)(t6 + t7) = 0;\n"
        "}\n";
    const auto st1 = rewrite_typed_pointers_c_ex(
        s1, static_cast<uint32_t>(std::strlen(s1)), out_buf, sizeof(out_buf), &olen, true);
    assert(st1 == PtrArrayRewriteStatus::Rewritten);
    {
      const std::string res1(out_buf, olen);
      assert(res1.find("((uint8_t *)t6)[t7]") == std::string::npos);
      assert(res1.find("((uint8_t *)t7)[t6]") != std::string::npos);
    }
    const char* s1_multi =
        "void f_multi(void) {\n"
        "    void *v1, *t1, *t5, *t7, *t9;\n"
        "    uint64_t t6, t8;\n"
        "    *(uint8_t *)((uintptr_t)t6 + t7) = 0;\n"
        "}\n";
    const auto st1m = rewrite_typed_pointers_c_ex(
        s1_multi, static_cast<uint32_t>(std::strlen(s1_multi)), out_buf, sizeof(out_buf), &olen, true);
    assert(st1m == PtrArrayRewriteStatus::Rewritten);
    {
      const std::string res1m(out_buf, olen);
      assert(res1m.find("((uint8_t *)t6)[t7]") == std::string::npos);
      assert(res1m.find("((uint8_t *)t7)[t6]") != std::string::npos);
    }
    const char* s1_mixed =
        "void f_mixed(void) {\n"
        "    uint8_t offset = 2, *p = 0;\n"
        "    *(uint8_t *)((uintptr_t)offset + (uintptr_t)p) = 7;\n"
        "}\n";
    const auto st1mix = rewrite_typed_pointers_c_ex(
        s1_mixed, static_cast<uint32_t>(std::strlen(s1_mixed)), out_buf, sizeof(out_buf), &olen, true);
    assert(st1mix == PtrArrayRewriteStatus::Rewritten);
    {
      const std::string res1mix(out_buf, olen);
      assert(res1mix.find("p[offset]") != std::string::npos);
      assert(res1mix.find("offset[p]") == std::string::npos);
    }
    const char* s2 =
        "void g(void *v34, int64_t v36) {\n"
        "    *(uint8_t *)((uintptr_t)v36 + v34) = 1;\n"
        "}\n";
    const auto st2 = rewrite_typed_pointers_c_ex(
        s2, static_cast<uint32_t>(std::strlen(s2)), out_buf, sizeof(out_buf), &olen, true);
    assert(st2 == PtrArrayRewriteStatus::Rewritten);
    {
      const std::string res2(out_buf, olen);
      assert(res2.find("((uint8_t *)v36)[v34]") == std::string::npos);
    }
  }
  test_status_codes_and_error_handling();
  std::puts("test_arm64_ptr_array_pass_native: PASS");
  return 0;
}
