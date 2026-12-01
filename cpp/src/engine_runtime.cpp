#include "engine_runtime.hpp"
#include "decompiler/user_context_apply.hpp"

#if defined(__has_include)
#if __has_include("decompiler/arm64_ptr_array_pass.hpp")
#include "decompiler/arm64_ptr_array_pass.hpp"
#define HEX_HAS_ARM64_PTR_ARRAY_PASS_HDR 1
#endif
#if __has_include("decompiler/arm64_readable_emitter.hpp")
#include "decompiler/arm64_readable_emitter.hpp"
#define HEX_HAS_ARM64_READABLE_EMITTER_HDR 1
#endif
#endif

#if !defined(HEX_HAS_ARM64_PTR_ARRAY_PASS_HDR)
namespace hex {
namespace decompiler {
bool rewrite_typed_pointers_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len,
    bool readable_mode);
}  // namespace decompiler
}  // namespace hex
#endif

#if !defined(HEX_HAS_ARM64_READABLE_EMITTER_HDR)
namespace hex {
namespace decompiler {
HexStatus polish_readable_c(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len);
inline HexStatus format_readable_c_view(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len) {
  return polish_readable_c(src, src_len, dst, dst_cap, out_len);
}
}  // namespace decompiler
}  // namespace hex
#endif

#if defined(HEX_HAS_DECOMP_PASSES)
#include "decompiler/passes/arm64_simple_emit.hpp"
#include "decompiler/passes/arm64_memory_emit.hpp"
#include "decompiler/passes/arm64_branch_emit.hpp"
#include "decompiler/passes/arm64_fp_atomic_emit.hpp"
#include "decompiler/passes/arm64_call_emit.hpp"
#include "decompiler/passes/arm64_frame_bl_emit.hpp"
#include "decompiler/passes/arm64_frame_vcall_emit.hpp"
#include "decompiler/passes/arm64_frame_branch_bl_emit.hpp"
#include "decompiler/passes/arm64_frame_multicall_emit.hpp"
#include "decompiler/passes/arm64_objc_emit.hpp"
#include "decompiler/passes/arm64_udf_emit.hpp"
#include "decompiler/passes/arm64_global_thunk_emit.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"
#include "decompiler/passes/arm64_general_emit.hpp"
namespace hex {
namespace decompiler {
namespace passes {
void set_general_scratch_arena(hex::Arena* scratch);
void set_general_rodata_slice(uint64_t va, const uint8_t* ptr, uint32_t len);
void clear_general_rodata_slice();
void reset_general_loss_flags();
uint32_t get_general_loss_flags();
}  // namespace passes
}  // namespace decompiler
}  // namespace hex
#endif

namespace hex {
namespace identity {
void set_scratch_reset_hook(void (*hook)(void));
}  // namespace identity
namespace binary {
void set_scratch_reset_hook(void (*hook)(void));
}  // namespace binary
}  // namespace hex

namespace {

constexpr uint32_t kEmitArenaBytes = 3u * 1024u * 1024u;
constexpr uint32_t kMaxParityWords = 16u;

alignas(16) uint8_t g_image_storage[HEX_ENGINE_IMAGE_ARENA_BYTES];
alignas(16) uint8_t g_ir_storage[HEX_ENGINE_IR_ARENA_BYTES];
alignas(16) uint8_t g_scratch_storage[HEX_ENGINE_SCRATCH_ARENA_BYTES];
alignas(16) uint8_t g_emit_storage[kEmitArenaBytes];
alignas(16) uint8_t g_cfg_storage[HEX_ENGINE_CFG_ARENA_BYTES];
alignas(16) uint8_t g_loop_storage[HEX_ENGINE_LOOP_ARENA_BYTES];

hex::Arena g_image_arena;
hex::Arena g_ir_arena;
hex::Arena g_scratch_arena;
hex::Arena g_emit_arena;
hex::Arena g_cfg_arena;
hex::Arena g_loop_arena;
bool g_initialized = false;

void reset_shared_scratch_arena() {
#if defined(HEX_HAS_DECOMP_PASSES)
  hex::decompiler::passes::clear_general_rodata_slice();
#endif
  g_scratch_arena.reset();
}

const char* g_last_text = nullptr;
uint32_t g_last_text_len = 0u;
const HexLineMapEntry* g_last_linemap = nullptr;
uint32_t g_last_linemap_count = 0u;
static uint32_t g_last_loss_flags = HEX_DECOMP_LOSS_NONE;
static bool g_last_user_ctx_applied = false;
static uint32_t g_readable_mode = 0u;

alignas(16) static char g_post_buf1[512u * 1024u];
alignas(16) static char g_post_buf2[512u * 1024u];

// Unified readable-mode mask bridging HEX_DECOMP_FLAG_READABLE (1u<<5) and HEX_EMIT_FLAG_READABLE (1u<<2).
static constexpr uint32_t kReadableFlagMask = HEX_DECOMP_FLAG_READABLE | HEX_EMIT_FLAG_READABLE;

namespace c11_safe_post {

inline bool is_ident_start(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
}
inline bool is_ident_char(char c) {
  return is_ident_start(c) || (c >= '0' && c <= '9');
}
inline bool is_ws(char c) {
  return c == ' ' || c == '\t';
}

enum ScalarKind : uint8_t {
  SK_NONE = 0,
  SK_U64 = 1,
  SK_I64 = 2,
  SK_U32 = 3,
  SK_I32 = 4,
  SK_U16 = 5,
  SK_I16 = 6,
  SK_U8 = 7,
  SK_I8 = 8,
  SK_UINTPTR = 9,
  SK_SIZE_T = 10,
};

struct LabelRefSet {
  static constexpr uint32_t kCap = 256u;
  uint32_t offs[kCap];
  uint32_t lens[kCap];
  uint32_t refs[kCap];
  uint32_t count;
  bool overflow;

  void reset() {
    count = 0u;
    overflow = false;
  }

  bool add(const char* src, uint32_t off, uint32_t len) {
    if (len == 0u) return false;
    for (uint32_t i = 0u; i < count; ++i) {
      if (lens[i] == len) {
        bool eq = true;
        for (uint32_t k = 0u; k < len; ++k) {
          if (src[offs[i] + k] != src[off + k]) { eq = false; break; }
        }
        if (eq) {
          ++refs[i];
          return true;
        }
      }
    }
    if (count >= kCap) {
      overflow = true;
      return false;
    }
    offs[count] = off;
    lens[count] = len;
    refs[count] = 1u;
    ++count;
    return true;
  }

  uint32_t ref_count(const char* src, uint32_t off, uint32_t len) const {
    for (uint32_t i = 0u; i < count; ++i) {
      if (lens[i] == len) {
        bool eq = true;
        for (uint32_t k = 0u; k < len; ++k) {
          if (src[offs[i] + k] != src[off + k]) { eq = false; break; }
        }
        if (eq) return refs[i];
      }
    }
    return 0u;
  }

  bool contains(const char* src, uint32_t off, uint32_t len) const {
    return ref_count(src, off, len) > 0u;
  }
};

struct ReturnLabelTable {
  static constexpr uint32_t kCap = 64u;
  uint32_t lb_off[kCap];
  uint32_t lb_len[kCap];
  uint32_t ret_off[kCap];
  uint32_t ret_len[kCap];
  uint32_t lb_line_start[kCap];
  bool drop_dead_target[kCap];
  uint32_t count;

  void reset() { count = 0u; }

  void add(uint32_t l_off, uint32_t l_len, uint32_t r_off, uint32_t r_len,
           uint32_t l_line_start, bool drop_dead) {
    if (count >= kCap || l_len == 0u || r_len == 0u) return;
    lb_off[count] = l_off;
    lb_len[count] = l_len;
    ret_off[count] = r_off;
    ret_len[count] = r_len;
    lb_line_start[count] = l_line_start;
    drop_dead_target[count] = drop_dead;
    ++count;
  }

  int32_t find(const char* src, uint32_t off, uint32_t len) const {
    for (uint32_t i = 0u; i < count; ++i) {
      if (lb_len[i] == len) {
        bool eq = true;
        for (uint32_t k = 0u; k < len; ++k) {
          if (src[lb_off[i] + k] != src[off + k]) { eq = false; break; }
        }
        if (eq) return static_cast<int32_t>(i);
      }
    }
    return -1;
  }

  bool should_drop_line(uint32_t line_start) const {
    for (uint32_t i = 0u; i < count; ++i) {
      if (drop_dead_target[i] && lb_line_start[i] == line_start) return true;
    }
    return false;
  }
};

struct VarTypeTable {
  static constexpr uint32_t kCap = 64u;
  uint32_t offs[kCap];
  uint32_t lens[kCap];
  ScalarKind kinds[kCap];
  uint32_t count;

  void reset() { count = 0u; }

  void put(const char* src, uint32_t off, uint32_t len, ScalarKind kind) {
    if (len == 0u) return;
    for (uint32_t i = 0u; i < count; ++i) {
      if (lens[i] == len) {
        bool eq = true;
        for (uint32_t k = 0u; k < len; ++k) {
          if (src[offs[i] + k] != src[off + k]) { eq = false; break; }
        }
        if (eq) {
          // If redeclared with a different type, invalidate conservatively.
          if (kinds[i] != kind) kinds[i] = SK_NONE;
          return;
        }
      }
    }
    if (count >= kCap) return;
    offs[count] = off;
    lens[count] = len;
    kinds[count] = kind;
    ++count;
  }

  ScalarKind get(const char* src, uint32_t off, uint32_t len) const {
    for (uint32_t i = 0u; i < count; ++i) {
      if (lens[i] == len) {
        bool eq = true;
        for (uint32_t k = 0u; k < len; ++k) {
          if (src[offs[i] + k] != src[off + k]) { eq = false; break; }
        }
        if (eq) return kinds[i];
      }
    }
    return SK_NONE;
  }
};

inline bool slice_eq(const char* s, uint32_t off, uint32_t len, const char* lit) {
  uint32_t i = 0u;
  while (lit[i] != '\0') {
    if (i >= len || s[off + i] != lit[i]) return false;
    ++i;
  }
  return i == len;
}

inline ScalarKind parse_scalar_type(const char* s, uint32_t off, uint32_t len) {
  if (slice_eq(s, off, len, "uint64") || slice_eq(s, off, len, "uint64_t")) return SK_U64;
  if (slice_eq(s, off, len, "int64_t") || slice_eq(s, off, len, "int64")) return SK_I64;
  if (slice_eq(s, off, len, "uint32_t") || slice_eq(s, off, len, "uint32")) return SK_U32;
  if (slice_eq(s, off, len, "int32_t") || slice_eq(s, off, len, "int32") || slice_eq(s, off, len, "int")) return SK_I32;
  if (slice_eq(s, off, len, "uint16_t") || slice_eq(s, off, len, "uint16")) return SK_U16;
  if (slice_eq(s, off, len, "int16_t") || slice_eq(s, off, len, "int16")) return SK_I16;
  if (slice_eq(s, off, len, "uint8_t") || slice_eq(s, off, len, "uint8")) return SK_U8;
  if (slice_eq(s, off, len, "int8_t") || slice_eq(s, off, len, "int8")) return SK_I8;
  if (slice_eq(s, off, len, "uintptr_t")) return SK_UINTPTR;
  if (slice_eq(s, off, len, "size_t")) return SK_SIZE_T;
  return SK_NONE;
}

inline bool is_std_scalar_kind(ScalarKind k) {
  return k >= SK_U64 && k <= SK_I8;
}

// Helper: match `(const char *)` or `(char *)` starting at '(' at pos i. Returns index after ')' or 0.
inline uint32_t match_char_ptr_cast(const char* s, uint32_t i, uint32_t line_end) {
  if (i >= line_end || s[i] != '(') return 0u;
  uint32_t p = i + 1u;
  while (p < line_end && is_ws(s[p])) ++p;
  if (p + 5u <= line_end && slice_eq(s, p, 5u, "const") && is_ws(s[p + 5u])) {
    p += 6u;
    while (p < line_end && is_ws(s[p])) ++p;
  }
  if (p + 4u > line_end || (!slice_eq(s, p, 4u, "char") && !slice_eq(s, p, 4u, "void"))) return 0u;
  p += 4u;
  while (p < line_end && is_ws(s[p])) ++p;
  if (p >= line_end || s[p] != '*') return 0u;
  ++p;
  while (p < line_end && is_ws(s[p])) ++p;
  if (p >= line_end || s[p] != ')') return 0u;
  return p + 1u;
}

// Helper: parse non-negative decimal or hex integer literal at q (without U/L suffix).
// Returns end index > q if literal fits in 31-bit non-negative range (0..0x7FFFFFFF), else 0.
inline uint32_t match_small_int_lit(const char* s, uint32_t q, uint32_t line_end, uint64_t* out_val) {
  if (q >= line_end || s[q] < '0' || s[q] > '9') return 0u;
  uint64_t val = 0ULL;
  uint32_t d = q;
  if (s[q] == '0' && q + 2u < line_end && (s[q + 1u] == 'x' || s[q + 1u] == 'X')) {
    d = q + 2u;
    uint32_t digits = 0u;
    while (d < line_end) {
      const char ch = s[d];
      uint64_t nib = 0ULL;
      if (ch >= '0' && ch <= '9') nib = static_cast<uint64_t>(ch - '0');
      else if (ch >= 'a' && ch <= 'f') nib = static_cast<uint64_t>(10 + (ch - 'a'));
      else if (ch >= 'A' && ch <= 'F') nib = static_cast<uint64_t>(10 + (ch - 'A'));
      else break;
      val = (val << 4) | nib;
      if (val > 0x7FFFFFFFULL) return 0u;
      ++digits;
      ++d;
    }
    if (digits == 0u) return 0u;
  } else {
    while (d < line_end && s[d] >= '0' && s[d] <= '9') {
      val = val * 10ULL + static_cast<uint64_t>(s[d] - '0');
      if (val > 0x7FFFFFFFULL) return 0u;
      ++d;
    }
  }
  if (d < line_end && is_ident_char(s[d])) return 0u;
  *out_val = val;
  return d;
}

// Helper: match `((T2 *)expr)[idx]` starting at pos q.
// Returns index after `]` if T2 is a standard scalar kind, and sets out_kind = T2's ScalarKind; else 0.
inline uint32_t match_indexed_ptr_deref(
    const char* s, uint32_t q, uint32_t line_end, ScalarKind* out_kind) {
  if (q >= line_end || s[q] != '(') return 0u;
  uint32_t p = q + 1u;
  while (p < line_end && is_ws(s[p])) ++p;
  if (p >= line_end || s[p] != '(') return 0u;
  ++p;
  while (p < line_end && is_ws(s[p])) ++p;
  const uint32_t ty0 = p;
  while (p < line_end && is_ident_char(s[p])) ++p;
  const uint32_t ty_len = p - ty0;
  while (p < line_end && is_ws(s[p])) ++p;
  if (ty_len == 0u || p >= line_end || s[p] != '*') return 0u;
  ++p;
  while (p < line_end && is_ws(s[p])) ++p;
  if (p >= line_end || s[p] != ')') return 0u;
  const ScalarKind k = parse_scalar_type(s, ty0, ty_len);
  if (!is_std_scalar_kind(k)) return 0u;
  // Scan to matching ')' of outer `((T2 *)expr)`
  uint32_t dep = 1u;
  uint32_t r = p + 1u;
  bool in_s = false, in_c = false;
  while (r < line_end && dep > 0u) {
    const char ch = s[r];
    if (in_s) { if (ch == '\\' && r + 1u < line_end) ++r; else if (ch == '"') in_s = false; }
    else if (in_c) { if (ch == '\\' && r + 1u < line_end) ++r; else if (ch == '\'') in_c = false; }
    else if (ch == '"') in_s = true;
    else if (ch == '\'') in_c = true;
    else if (ch == '(') ++dep;
    else if (ch == ')') { --dep; if (dep == 0u) break; }
    ++r;
  }
  if (dep != 0u || r >= line_end) return 0u;
  uint32_t b = r + 1u;
  while (b < line_end && is_ws(s[b])) ++b;
  if (b >= line_end || s[b] != '[') return 0u;
  uint32_t bdep = 1u;
  uint32_t e = b + 1u;
  in_s = false; in_c = false;
  while (e < line_end && bdep > 0u) {
    const char ch = s[e];
    if (in_s) { if (ch == '\\' && e + 1u < line_end) ++e; else if (ch == '"') in_s = false; }
    else if (in_c) { if (ch == '\\' && e + 1u < line_end) ++e; else if (ch == '\'') in_c = false; }
    else if (ch == '"') in_s = true;
    else if (ch == '\'') in_c = true;
    else if (ch == '[') ++bdep;
    else if (ch == ']') { --bdep; if (bdep == 0u) break; }
    ++e;
  }
  if (bdep != 0u || e >= line_end) return 0u;
  *out_kind = k;
  return e + 1u;
}

// Helper: parse a simple operand in [p, end) that is guaranteed to have type target_kind (or small int literal).
// Returns end index > p if matched, sets is_small_lit=true if it was a small non-negative int literal.
inline uint32_t match_typed_operand(
    const char* s, uint32_t p, uint32_t end, ScalarKind target_kind,
    const VarTypeTable& vt, bool* is_small_lit) {
  while (p < end && is_ws(s[p])) ++p;
  if (p >= end) return 0u;
  *is_small_lit = false;
  if (s[p] >= '0' && s[p] <= '9') {
    uint64_t val = 0ULL;
    const uint32_t d = match_small_int_lit(s, p, end, &val);
    if (d > p) { *is_small_lit = true; return d; }
    return 0u;
  }
  if (s[p] == '(') {
    ScalarKind idx_kind = SK_NONE;
    const uint32_t d = match_indexed_ptr_deref(s, p, end, &idx_kind);
    if (d > p && idx_kind == target_kind) return d;
    return 0u;
  }
  if (is_ident_start(s[p])) {
    uint32_t id1 = p + 1u;
    while (id1 < end && is_ident_char(s[id1])) ++id1;
    uint32_t nxt = id1;
    while (nxt < end && is_ws(s[nxt])) ++nxt;
    if (nxt < end && (s[nxt] == '(' || s[nxt] == '[' || s[nxt] == '.' ||
        (s[nxt] == '-' && nxt + 1u < end && s[nxt + 1u] == '>'))) {
      return 0u;
    }
    if (vt.get(s, p, id1 - p) == target_kind) return id1;
  }
  return 0u;
}

// Helper: match `(uintptr_t)` starting at '(' at pos i. Returns index after ')' or 0.
inline bool line_has_printf_call(const char* s, uint32_t line_start, uint32_t line_end) {
  for (uint32_t k = line_start; k + 7u <= line_end; ++k) {
    if (slice_eq(s, k, 6u, "printf") && (k == line_start || !is_ident_char(s[k - 1u]))) {
      uint32_t p = k + 6u;
      while (p < line_end && is_ws(s[p])) ++p;
      if (p < line_end && s[p] == '(') return true;
    }
    if (k + 8u <= line_end &&
        (slice_eq(s, k, 7u, "fprintf") || slice_eq(s, k, 7u, "sprintf") || slice_eq(s, k, 7u, "dprintf")) &&
        (k == line_start || !is_ident_char(s[k - 1u]))) {
      uint32_t p = k + 7u;
      while (p < line_end && is_ws(s[p])) ++p;
      if (p < line_end && s[p] == '(') return true;
    }
    if (k + 9u <= line_end && slice_eq(s, k, 8u, "snprintf") &&
        (k == line_start || !is_ident_char(s[k - 1u]))) {
      uint32_t p = k + 8u;
      while (p < line_end && is_ws(s[p])) ++p;
      if (p < line_end && s[p] == '(') return true;
    }
  }
  return false;
}

inline bool is_alloc_call_at(const char* s, uint32_t q, uint32_t line_end) {
  static const char* const kNames[] = {"malloc", "calloc", "realloc"};
  for (const char* nm : kNames) {
    uint32_t nlen = 0u;
    while (nm[nlen] != '\0') ++nlen;
    if (q + nlen < line_end && slice_eq(s, q, nlen, nm)) {
      uint32_t p = q + nlen;
      while (p < line_end && is_ws(s[p])) ++p;
      if (p < line_end && s[p] == '(') return true;
    }
  }
  return false;
}

inline bool is_size_t_call_arg_ctx(const char* s, uint32_t line_start, uint32_t cast_pos) {
  static const char* const kNames[] = {
      "malloc", "calloc", "realloc", "memcpy", "memset", "memmove", "memcmp", "strncpy", "strncmp", "strncat"};
  // Walk backward to nearest unmatched '('
  int32_t dep = 0;
  uint32_t k = cast_pos;
  while (k > line_start) {
    --k;
    if (s[k] == ')') ++dep;
    else if (s[k] == '(') {
      if (dep == 0) {
        uint32_t id1 = k;
        while (id1 > line_start && is_ws(s[id1 - 1u])) --id1;
        uint32_t id0 = id1;
        while (id0 > line_start && is_ident_char(s[id0 - 1u])) --id0;
        const uint32_t len = id1 - id0;
        for (const char* nm : kNames) {
          if (slice_eq(s, id0, len, nm)) return true;
        }
        return false;
      }
      --dep;
    }
  }
  return false;
}

inline uint32_t scalar_elem_size(ScalarKind k) {
  switch (k) {
    case SK_U64: case SK_I64: case SK_UINTPTR: case SK_SIZE_T: return 8u;
    case SK_U32: case SK_I32: return 4u;
    case SK_U16: case SK_I16: return 2u;
    case SK_U8:  case SK_I8:  return 1u;
    default: return 0u;
  }
}

// Rewrite `*(T *)((uintptr_t)base ± off)` or `*(T *)(base ± off)` when base is known byte-addressed
// (has `(uintptr_t)` cast, or `vt.get(base)` is SK_U64/SK_I64/SK_UINTPTR/SK_SIZE_T, or `base == local_buf`).
// If `off % sizeof(T) == 0`: `((T *)base)[±(off / sizeof(T))]`
// Else: `*(T *)&((uint8_t *)base)[±off]`
inline uint32_t try_rewrite_raw_ptr_off(
    const char* s,
    uint32_t star_pos,
    uint32_t line_end,
    const VarTypeTable& vt,
    char* dst,
    uint32_t dst_cap,
    uint32_t* dst_pos) {
  if (star_pos >= line_end || s[star_pos] != '*') return 0u;
  uint32_t p = star_pos + 1u;
  while (p < line_end && is_ws(s[p])) ++p;
  if (p >= line_end || s[p] != '(') return 0u;
  uint32_t t_start = p + 1u;
  while (t_start < line_end && is_ws(s[t_start])) ++t_start;
  uint32_t t_end = t_start;
  while (t_end < line_end && is_ident_char(s[t_end])) ++t_end;
  const uint32_t ty_len = t_end - t_start;
  if (ty_len == 0u) return 0u;
  const ScalarKind sk = parse_scalar_type(s, t_start, ty_len);
  uint32_t elem_sz = scalar_elem_size(sk);
  if (elem_sz == 0u) {
    if (slice_eq(s, t_start, ty_len, "double")) elem_sz = 8u;
    else if (slice_eq(s, t_start, ty_len, "float")) elem_sz = 4u;
    else if (slice_eq(s, t_start, ty_len, "char")) elem_sz = 1u;
    else return 0u;
  }
  uint32_t q = t_end;
  while (q < line_end && is_ws(s[q])) ++q;
  if (q >= line_end || s[q] != '*') return 0u;
  ++q;
  while (q < line_end && is_ws(s[q])) ++q;
  if (q >= line_end || s[q] != ')') return 0u;
  ++q;
  while (q < line_end && is_ws(s[q])) ++q;
  if (q >= line_end || s[q] != '(') return 0u;
  uint32_t inner = q + 1u;
  while (inner < line_end && is_ws(s[inner])) ++inner;
  // Optional `(uintptr_t)` / `(uint64)` / `(uint8_t *)` / `(uint8 *)` / `(char *)` / `(void *)` cast on base
  bool had_uptr_cast = false;
  if (inner < line_end && s[inner] == '(') {
    uint32_t cp = inner + 1u;
    while (cp < line_end && is_ws(s[cp])) ++cp;
    uint32_t c0 = cp;
    while (cp < line_end && is_ident_char(s[cp])) ++cp;
    const uint32_t clen = cp - c0;
    while (cp < line_end && is_ws(s[cp])) ++cp;
    if (clen > 0u && cp < line_end && s[cp] == ')') {
      const ScalarKind ck = parse_scalar_type(s, c0, clen);
      if (ck == SK_UINTPTR || ck == SK_U64 || ck == SK_SIZE_T) {
        had_uptr_cast = true;
        inner = cp + 1u;
        while (inner < line_end && is_ws(s[inner])) ++inner;
      }
    } else if (clen > 0u && cp < line_end && s[cp] == '*') {
      ++cp;
      while (cp < line_end && is_ws(s[cp])) ++cp;
      if (cp < line_end && s[cp] == ')' &&
          (slice_eq(s, c0, clen, "uint8_t") || slice_eq(s, c0, clen, "uint8") ||
           slice_eq(s, c0, clen, "int8_t") || slice_eq(s, c0, clen, "int8") ||
           slice_eq(s, c0, clen, "char") || slice_eq(s, c0, clen, "void"))) {
        had_uptr_cast = true;
        inner = cp + 1u;
        while (inner < line_end && is_ws(s[inner])) ++inner;
      }
    }
  }
  if (inner >= line_end || !is_ident_start(s[inner])) return 0u;
  const uint32_t b0 = inner;
  uint32_t b1 = inner + 1u;
  while (b1 < line_end && is_ident_char(s[b1])) ++b1;
  const uint32_t b_len = b1 - b0;
  const ScalarKind bk = vt.get(s, b0, b_len);
  const bool byte_base =
      had_uptr_cast ||
      bk == SK_UINTPTR || bk == SK_U64 || bk == SK_I64 || bk == SK_SIZE_T ||
      slice_eq(s, b0, b_len, "local_buf");
  if (!byte_base) return 0u;
  uint32_t op_p = b1;
  while (op_p < line_end && is_ws(s[op_p])) ++op_p;
  if (op_p >= line_end || (s[op_p] != '+' && s[op_p] != '-')) return 0u;
  const char op_ch = s[op_p];
  uint32_t o0 = op_p + 1u;
  while (o0 < line_end && is_ws(s[o0])) ++o0;
  uint64_t off_val = 0ULL;
  const uint32_t o1 = match_small_int_lit(s, o0, line_end, &off_val);
  if (o1 == 0u) return 0u;
  uint32_t cl = o1;
  while (cl < line_end && is_ws(s[cl])) ++cl;
  if (cl >= line_end || s[cl] != ')') return 0u;
  const uint32_t end_pos = cl + 1u;

  auto emit_sl = [&](const char* b, uint32_t n) -> bool {
    if (*dst_pos + n >= dst_cap) return false;
    for (uint32_t k = 0u; k < n; ++k) dst[(*dst_pos)++] = b[k];
    return true;
  };
  auto emit_cs = [&](const char* str) -> bool {
    uint32_t n = 0u;
    while (str[n] != '\0') ++n;
    return emit_sl(str, n);
  };
  auto emit_u64 = [&](uint64_t v) -> bool {
    char buf[24];
    uint32_t n = 0u;
    if (v == 0ULL) { buf[n++] = '0'; }
    else {
      char rev[24];
      uint32_t rn = 0u;
      while (v > 0ULL) { rev[rn++] = static_cast<char>('0' + (v % 10ULL)); v /= 10ULL; }
      while (rn > 0u) buf[n++] = rev[--rn];
    }
    return emit_sl(buf, n);
  };

  if ((off_val % static_cast<uint64_t>(elem_sz)) == 0ULL) {
    const uint64_t idx_val = off_val / static_cast<uint64_t>(elem_sz);
    if (!emit_cs("((") || !emit_sl(s + t_start, ty_len) || !emit_cs(" *)") ||
        !emit_sl(s + b0, b_len) || !emit_cs(")[") ||
        (op_ch == '-' && idx_val > 0ULL && !emit_cs("-")) ||
        !emit_u64(idx_val) || !emit_cs("]")) {
      return 0u;
    }
  } else {
    if (!emit_cs("*(") || !emit_sl(s + t_start, ty_len) || !emit_cs(" *)&((uint8_t *)") ||
        !emit_sl(s + b0, b_len) || !emit_cs(")[") ||
        (op_ch == '-' && off_val > 0ULL && !emit_cs("-")) ||
        !emit_u64(off_val) || !emit_cs("]")) {
      return 0u;
    }
  }
  return end_pos;
}

inline uint32_t match_uintptr_cast(const char* s, uint32_t i, uint32_t line_end) {
  if (i >= line_end || s[i] != '(') return 0u;
  uint32_t p = i + 1u;
  while (p < line_end && is_ws(s[p])) ++p;
  if (p + 9u > line_end || !slice_eq(s, p, 9u, "uintptr_t")) return 0u;
  p += 9u;
  while (p < line_end && is_ws(s[p])) ++p;
  if (p >= line_end || s[p] != ')') return 0u;
  return p + 1u;
}

// Checks if trimmed line [t0, t1) is a standalone label `ident:` (excluding `default:` and `case ...:`).
inline bool match_label_line(const char* s, uint32_t t0, uint32_t t1, uint32_t* out_off, uint32_t* out_len) {
  if (t1 <= t0 + 1u || s[t1 - 1u] != ':') return false;
  uint32_t end = t1 - 1u;
  while (end > t0 && is_ws(s[end - 1u])) --end;
  if (end <= t0 || !is_ident_start(s[t0])) return false;
  for (uint32_t i = t0 + 1u; i < end; ++i) {
    if (!is_ident_char(s[i])) return false;
  }
  const uint32_t len = end - t0;
  if (slice_eq(s, t0, len, "default")) return false;
  *out_off = t0;
  *out_len = len;
  return true;
}

// Checks if trimmed line [t0, t1) is `goto ident;`.
inline bool match_goto_line(const char* s, uint32_t t0, uint32_t t1, uint32_t* out_off, uint32_t* out_len) {
  if (t1 < t0 + 7u || s[t1 - 1u] != ';') return false;
  if (!(s[t0] == 'g' && s[t0 + 1u] == 'o' && s[t0 + 2u] == 't' && s[t0 + 3u] == 'o' && is_ws(s[t0 + 4u]))) return false;
  uint32_t p = t0 + 5u;
  while (p < t1 - 1u && is_ws(s[p])) ++p;
  uint32_t end = t1 - 1u;
  while (end > p && is_ws(s[end - 1u])) --end;
  if (end <= p || !is_ident_start(s[p])) return false;
  for (uint32_t i = p + 1u; i < end; ++i) {
    if (!is_ident_char(s[i])) return false;
  }
  *out_off = p;
  *out_len = end - p;
  return true;
}

// True if trimmed line [t0, t1) is a braceless control header (`if (...)`, `else`, `else if (...)`, `while (...)`, `for (...)`).
inline bool is_braceless_ctrl_line(const char* s, uint32_t t0, uint32_t t1) {
  if (t1 <= t0) return false;
  const char last = s[t1 - 1u];
  if (last == '{' || last == '}' || last == ';' || last == ':') return false;
  if (t1 - t0 >= 4u && slice_eq(s, t0, 4u, "else")) return true;
  if (t1 - t0 >= 2u && s[t0] == 'i' && s[t0 + 1u] == 'f' && (t0 + 2u == t1 || is_ws(s[t0 + 2u]) || s[t0 + 2u] == '(')) return true;
  if (t1 - t0 >= 5u && slice_eq(s, t0, 5u, "while") && (t0 + 5u == t1 || is_ws(s[t0 + 5u]) || s[t0 + 5u] == '(')) return true;
  if (t1 - t0 >= 3u && slice_eq(s, t0, 3u, "for") && (t0 + 3u == t1 || is_ws(s[t0 + 3u]) || s[t0 + 3u] == '(')) return true;
  return false;
}

// Parse simple scalar local declaration line `<scalar_type> <ident> [= ...];` (single declarator, no pointers/arrays).
inline void record_local_scalar_decl(const char* s, uint32_t t0, uint32_t t1, VarTypeTable& vt) {
  if (t1 <= t0 || s[t1 - 1u] != ';') return;
  uint32_t p = t0;
  if (!is_ident_start(s[p])) return;
  const uint32_t ty0 = p;
  while (p < t1 && is_ident_char(s[p])) ++p;
  const ScalarKind kind = parse_scalar_type(s, ty0, p - ty0);
  if (kind == SK_NONE) return;
  if (p >= t1 || !is_ws(s[p])) return;
  while (p < t1 && is_ws(s[p])) ++p;
  // Reject pointer/array/multi-declarator declarations conservatively.
  if (p >= t1 || !is_ident_start(s[p])) return;
  const uint32_t nm0 = p;
  while (p < t1 && is_ident_char(s[p])) ++p;
  const uint32_t nm_len = p - nm0;
  while (p < t1 && is_ws(s[p])) ++p;
  if (p < t1 && (s[p] == '[' || s[p] == '(' || s[p] == ',')) return;
  if (p < t1 && (s[p] == ';' || s[p] == '=')) {
    // Reject comma-separated declarations on same line if outside parens
    uint32_t depth = 0u;
    for (uint32_t q = p; q < t1; ++q) {
      if (s[q] == '(') ++depth;
      else if (s[q] == ')' && depth > 0u) --depth;
      else if (s[q] == ',' && depth == 0u) return;
    }
    vt.put(s, nm0, nm_len, kind);
  }
}

// Record scalar parameters from a function signature line `<ret> <name>(<params>)`.
inline void record_signature_params(const char* s, uint32_t t0, uint32_t t1, VarTypeTable& vt) {
  uint32_t open = t0;
  while (open < t1 && s[open] != '(') ++open;
  if (open >= t1) return;
  uint32_t close = t1;
  while (close > open && s[close - 1u] != ')') --close;
  if (close <= open + 1u) return;
  uint32_t p = open + 1u;
  const uint32_t end = close - 1u;
  while (p < end) {
    while (p < end && (is_ws(s[p]) || s[p] == ',')) ++p;
    if (p >= end) break;
    uint32_t item_end = p;
    while (item_end < end && s[item_end] != ',') ++item_end;
    uint32_t q = p;
    if (is_ident_start(s[q])) {
      const uint32_t ty0 = q;
      while (q < item_end && is_ident_char(s[q])) ++q;
      const ScalarKind kind = parse_scalar_type(s, ty0, q - ty0);
      if (kind != SK_NONE && q < item_end && is_ws(s[q])) {
        while (q < item_end && is_ws(s[q])) ++q;
        if (q < item_end && is_ident_start(s[q])) {
          const uint32_t nm0 = q;
          while (q < item_end && is_ident_char(s[q])) ++q;
          const uint32_t nm_len = q - nm0;
          while (q < item_end && is_ws(s[q])) ++q;
          if (q == item_end) {
            vt.put(s, nm0, nm_len, kind);
          }
        }
      }
    }
    p = item_end;
  }
}

// Pass 1: collect all label targets referenced by `goto <ident>;` or `&&<ident>` outside strings/comments.
inline void collect_label_refs(const char* src, uint32_t len, LabelRefSet& refs) {
  refs.reset();
  bool in_str = false;
  bool in_chr = false;
  bool in_blk_cmt = false;
  bool in_line_cmt = false;
  for (uint32_t i = 0u; i < len; ++i) {
    const char c = src[i];
    if (in_line_cmt) {
      if (c == '\n') in_line_cmt = false;
      continue;
    }
    if (in_blk_cmt) {
      if (c == '*' && i + 1u < len && src[i + 1u] == '/') { in_blk_cmt = false; ++i; }
      continue;
    }
    if (in_str) {
      if (c == '\\' && i + 1u < len) { ++i; continue; }
      if (c == '"') in_str = false;
      continue;
    }
    if (in_chr) {
      if (c == '\\' && i + 1u < len) { ++i; continue; }
      if (c == '\'') in_chr = false;
      continue;
    }
    if (c == '"') { in_str = true; continue; }
    if (c == '\'') { in_chr = true; continue; }
    if (c == '/' && i + 1u < len) {
      if (src[i + 1u] == '/') { in_line_cmt = true; ++i; continue; }
      if (src[i + 1u] == '*') { in_blk_cmt = true; ++i; continue; }
    }
    if (c == '&' && i + 1u < len && src[i + 1u] == '&') {
      uint32_t p = i + 2u;
      while (p < len && is_ws(src[p])) ++p;
      if (p < len && is_ident_start(src[p])) {
        const uint32_t s0 = p;
        while (p < len && is_ident_char(src[p])) ++p;
        refs.add(src, s0, p - s0);
      }
      continue;
    }
    if (c == 'g' && i + 5u < len &&
        (i == 0u || !is_ident_char(src[i - 1u])) &&
        src[i + 1u] == 'o' && src[i + 2u] == 't' && src[i + 3u] == 'o' && is_ws(src[i + 4u])) {
      uint32_t p = i + 5u;
      while (p < len && is_ws(src[p])) ++p;
      if (p < len && is_ident_start(src[p])) {
        const uint32_t s0 = p;
        while (p < len && is_ident_char(src[p])) ++p;
        uint32_t q = p;
        while (q < len && is_ws(src[q])) ++q;
        if (q < len && src[q] == ';') {
          refs.add(src, s0, p - s0);
          i = q;
        }
      }
    }
  }
}

inline bool is_simple_return_line(const char* s, uint32_t t0, uint32_t t1) {
  if (t1 < t0 + 7u || t1 - t0 > 160u || s[t1 - 1u] != ';') return false;
  if (!(s[t0] == 'r' && s[t0 + 1u] == 'e' && s[t0 + 2u] == 't' &&
        s[t0 + 3u] == 'u' && s[t0 + 4u] == 'r' && s[t0 + 5u] == 'n')) return false;
  if (s[t0 + 6u] != ';' && !is_ws(s[t0 + 6u])) return false;
  bool in_str = false;
  bool in_chr = false;
  for (uint32_t k = t0; k < t1 - 1u; ++k) {
    const char ch = s[k];
    if (in_str) {
      if (ch == '\\' && k + 1u < t1) { ++k; continue; }
      if (ch == '"') in_str = false;
      continue;
    }
    if (in_chr) {
      if (ch == '\\' && k + 1u < t1) { ++k; continue; }
      if (ch == '\'') in_chr = false;
      continue;
    }
    if (ch == '"') { in_str = true; continue; }
    if (ch == '\'') { in_chr = true; continue; }
    if (ch == '/' && k + 1u < t1 && (s[k + 1u] == '/' || s[k + 1u] == '*')) return false;
    if (ch == ';' || ch == '{' || ch == '}') return false;
  }
  return !in_str && !in_chr;
}

inline bool is_terminating_stmt_line(const char* s, uint32_t t0, uint32_t t1) {
  if (t1 <= t0 || s[t1 - 1u] != ';') return false;
  if (is_simple_return_line(s, t0, t1)) return true;
  uint32_t dummy_off = 0u, dummy_len = 0u;
  if (match_goto_line(s, t0, t1, &dummy_off, &dummy_len)) return true;
  if (t1 - t0 == 19u && slice_eq(s, t0, 19u, "__stack_chk_fail();")) return true;
  return false;
}

// Collect single-ref top-level (brace_depth == 1) `L: return expr;` targets.
inline void collect_return_labels(
    const char* src,
    uint32_t len,
    const LabelRefSet& label_refs,
    ReturnLabelTable& rlt) {
  rlt.reset();
  if (label_refs.overflow) return;
  int32_t brace_depth = 0;
  bool in_blk_cmt = false;
  bool prev_terminated = false;
  uint32_t pos = 0u;
  while (pos < len) {
    const uint32_t ls = pos;
    while (pos < len && src[pos] != '\n') ++pos;
    const uint32_t le = pos;
    if (pos < len && src[pos] == '\n') ++pos;
    uint32_t t0 = ls;
    while (t0 < le && is_ws(src[t0])) ++t0;
    uint32_t t1 = le;
    while (t1 > t0 && (is_ws(src[t1 - 1u]) || src[t1 - 1u] == '\r')) --t1;

    if (!in_blk_cmt && brace_depth == 1 && t1 > t0) {
      uint32_t lb_off = 0u, lb_len = 0u;
      if (match_label_line(src, t0, t1, &lb_off, &lb_len) &&
          label_refs.ref_count(src, lb_off, lb_len) == 1u) {
        // Peek next non-blank line
        uint32_t peek = pos;
        uint32_t nt0 = 0u, nt1 = 0u;
        bool found_next = false;
        while (peek < len) {
          const uint32_t nls = peek;
          while (peek < len && src[peek] != '\n') ++peek;
          const uint32_t nle = peek;
          if (peek < len && src[peek] == '\n') ++peek;
          nt0 = nls;
          while (nt0 < nle && is_ws(src[nt0])) ++nt0;
          nt1 = nle;
          while (nt1 > nt0 && (is_ws(src[nt1 - 1u]) || src[nt1 - 1u] == '\r')) --nt1;
          if (nt0 < nt1) { found_next = true; break; }
        }
        if (found_next && is_simple_return_line(src, nt0, nt1)) {
          rlt.add(lb_off, lb_len, nt0, nt1 - nt0, ls, prev_terminated);
        }
      }
    }

    if (t1 > t0 && !in_blk_cmt && src[t0] != '#') {
      prev_terminated = is_terminating_stmt_line(src, t0, t1);
    }

    bool in_str = false;
    bool in_chr = false;
    for (uint32_t k = ls; k < le; ++k) {
      const char ch = src[k];
      if (in_blk_cmt) {
        if (ch == '*' && k + 1u < le && src[k + 1u] == '/') { in_blk_cmt = false; ++k; }
        continue;
      }
      if (in_str) {
        if (ch == '\\' && k + 1u < le) { ++k; continue; }
        if (ch == '"') in_str = false;
        continue;
      }
      if (in_chr) {
        if (ch == '\\' && k + 1u < le) { ++k; continue; }
        if (ch == '\'') in_chr = false;
        continue;
      }
      if (ch == '"') { in_str = true; continue; }
      if (ch == '\'') { in_chr = true; continue; }
      if (ch == '/' && k + 1u < le) {
        if (src[k + 1u] == '/') break;
        if (src[k + 1u] == '*') { in_blk_cmt = true; ++k; continue; }
      }
      if (ch == '{') ++brace_depth;
      else if (ch == '}' && brace_depth > 0) --brace_depth;
    }
  }
}

// Match single-line `if (cond) goto L;` (not followed by else on same line).
inline bool match_if_goto_line(
    const char* s, uint32_t t0, uint32_t t1,
    uint32_t* cond_end_after_paren, uint32_t* lb_off, uint32_t* lb_len) {
  if (t1 < t0 + 12u || s[t1 - 1u] != ';') return false;
  if (!(s[t0] == 'i' && s[t0 + 1u] == 'f')) return false;
  uint32_t p = t0 + 2u;
  while (p < t1 && is_ws(s[p])) ++p;
  if (p >= t1 || s[p] != '(') return false;
  uint32_t dep = 1u;
  uint32_t q = p + 1u;
  bool in_str = false, in_chr = false;
  while (q < t1 && dep > 0u) {
    const char ch = s[q];
    if (in_str) {
      if (ch == '\\' && q + 1u < t1) { ++q; }
      else if (ch == '"') in_str = false;
    } else if (in_chr) {
      if (ch == '\\' && q + 1u < t1) { ++q; }
      else if (ch == '\'') in_chr = false;
    } else if (ch == '"') {
      in_str = true;
    } else if (ch == '\'') {
      in_chr = true;
    } else if (ch == '(') {
      ++dep;
    } else if (ch == ')') {
      --dep;
      if (dep == 0u) break;
    }
    ++q;
  }
  if (dep != 0u || q >= t1) return false;
  const uint32_t after_paren = q + 1u;
  uint32_t g = after_paren;
  while (g < t1 && is_ws(s[g])) ++g;
  if (!match_goto_line(s, g, t1, lb_off, lb_len)) return false;
  *cond_end_after_paren = after_paren;
  return true;
}

// Match single-line `case <expr>: goto L;` or `default: goto L;`.
inline bool match_case_goto_line(
    const char* s, uint32_t t0, uint32_t t1,
    uint32_t* colon_end, uint32_t* lb_off, uint32_t* lb_len) {
  if (t1 < t0 + 14u || s[t1 - 1u] != ';') return false;
  uint32_t p = t0;
  if (t1 - t0 >= 7u && slice_eq(s, t0, 7u, "default")) {
    p = t0 + 7u;
    while (p < t1 && is_ws(s[p])) ++p;
    if (p >= t1 || s[p] != ':') return false;
  } else if (t1 - t0 >= 5u && slice_eq(s, t0, 4u, "case") && is_ws(s[t0 + 4u])) {
    p = t0 + 5u;
    while (p < t1 && s[p] != ':' && s[p] != ';' && s[p] != '{' && s[p] != '}') ++p;
    if (p >= t1 || s[p] != ':') return false;
  } else {
    return false;
  }
  const uint32_t after_colon = p + 1u;
  uint32_t g = after_colon;
  while (g < t1 && is_ws(s[g])) ++g;
  if (!match_goto_line(s, g, t1, lb_off, lb_len)) return false;
  *colon_end = after_colon;
  return true;
}

// Verify each candidate in ReturnLabelTable has an exact single inlineable `goto L;` hit.
inline void verify_return_label_hits(
    const char* src, uint32_t len, ReturnLabelTable& rlt) {
  if (rlt.count == 0u) return;
  uint32_t hits[ReturnLabelTable::kCap] = {};
  int32_t brace_depth = 0;
  bool in_blk_cmt = false;
  uint32_t pos = 0u;
  while (pos < len) {
    const uint32_t ls = pos;
    while (pos < len && src[pos] != '\n') ++pos;
    const uint32_t le = pos;
    if (pos < len && src[pos] == '\n') ++pos;
    uint32_t t0 = ls;
    while (t0 < le && is_ws(src[t0])) ++t0;
    uint32_t t1 = le;
    while (t1 > t0 && (is_ws(src[t1 - 1u]) || src[t1 - 1u] == '\r')) --t1;
    if (!in_blk_cmt && brace_depth > 0 && t1 > t0) {
      uint32_t dummy = 0u, lb_off = 0u, lb_len = 0u;
      if (match_if_goto_line(src, t0, t1, &dummy, &lb_off, &lb_len) ||
          match_case_goto_line(src, t0, t1, &dummy, &lb_off, &lb_len) ||
          match_goto_line(src, t0, t1, &lb_off, &lb_len)) {
        const int32_t idx = rlt.find(src, lb_off, lb_len);
        if (idx >= 0) ++hits[idx];
      }
    }
    bool in_str = false, in_chr = false;
    for (uint32_t k = ls; k < le; ++k) {
      const char ch = src[k];
      if (in_blk_cmt) {
        if (ch == '*' && k + 1u < le && src[k + 1u] == '/') { in_blk_cmt = false; ++k; }
        continue;
      }
      if (in_str) {
        if (ch == '\\' && k + 1u < le) { ++k; continue; }
        if (ch == '"') in_str = false;
        continue;
      }
      if (in_chr) {
        if (ch == '\\' && k + 1u < le) { ++k; continue; }
        if (ch == '\'') in_chr = false;
        continue;
      }
      if (ch == '"') { in_str = true; continue; }
      if (ch == '\'') { in_chr = true; continue; }
      if (ch == '/' && k + 1u < le) {
        if (src[k + 1u] == '/') break;
        if (src[k + 1u] == '*') { in_blk_cmt = true; ++k; continue; }
      }
      if (ch == '{') ++brace_depth;
      else if (ch == '}' && brace_depth > 0) --brace_depth;
    }
  }
  for (uint32_t i = 0u; i < rlt.count; ++i) {
    if (hits[i] != 1u) rlt.drop_dead_target[i] = false;
  }
}

// Rewrite strictly C11-safe redundant casts within a single statement line [line_start, line_end).
// Preserves strings, comments, (uintptr_t), pointer casts, and width/sign-changing casts.
inline bool emit_cleaned_line(
    const char* src,
    uint32_t line_start,
    uint32_t line_end,
    const VarTypeTable& vt,
    char* dst,
    uint32_t dst_cap,
    uint32_t* dst_pos,
    bool* any_changed) {
  auto put = [&](char ch) -> bool {
    if (*dst_pos + 1u >= dst_cap) return false;
    dst[(*dst_pos)++] = ch;
    return true;
  };

  bool in_str = false;
  bool in_chr = false;
  uint32_t i = line_start;
  while (i < line_end) {
    const char c = src[i];
    if (in_str) {
      if (!put(c)) return false;
      if (c == '\\' && i + 1u < line_end) { ++i; if (!put(src[i])) return false; }
      else if (c == '"') in_str = false;
      ++i;
      continue;
    }
    if (in_chr) {
      if (!put(c)) return false;
      if (c == '\\' && i + 1u < line_end) { ++i; if (!put(src[i])) return false; }
      else if (c == '\'') in_chr = false;
      ++i;
      continue;
    }
    if (c == '"') { in_str = true; if (!put(c)) return false; ++i; continue; }
    if (c == '\'') { in_chr = true; if (!put(c)) return false; ++i; continue; }
    if (c == '/' && i + 1u < line_end && src[i + 1u] == '/') {
      while (i < line_end) { if (!put(src[i++])) return false; }
      break;
    }
    if (c == '/' && i + 1u < line_end && src[i + 1u] == '*') {
      if (!put(src[i++])) return false;
      if (!put(src[i++])) return false;
      while (i < line_end) {
        if (src[i] == '*' && i + 1u < line_end && src[i + 1u] == '/') {
          if (!put(src[i++])) return false;
          if (!put(src[i++])) return false;
          break;
        }
        if (!put(src[i++])) return false;
      }
      continue;
    }

    // Check for raw pointer-offset deref `*(T *)(base ± off)` -> `((T *)base)[idx]` or `*(T *)&((uint8_t *)base)[off]`
    if (c == '*' && (i == line_start || !is_ident_char(src[i - 1u]))) {
      const uint32_t rw_end = try_rewrite_raw_ptr_off(src, i, line_end, vt, dst, dst_cap, dst_pos);
      if (rw_end > i) {
        *any_changed = true;
        i = rw_end;
        continue;
      }
    }

    // Check for casts at position i (not preceded by ident char).
    if (c == '(' && (i == line_start || !is_ident_char(src[i - 1u]))) {
      // 1. String literal double-cast / const-char-ptr cast:
      //    `(const char *)(uintptr_t)"..."`, `(char *)(uintptr_t)"..."`, `(const char *)"..."` -> `"..."`
      const uint32_t after_cptr = match_char_ptr_cast(src, i, line_end);
      if (after_cptr > 0u) {
        uint32_t q = after_cptr;
        while (q < line_end && is_ws(src[q])) ++q;
        const uint32_t after_up = match_uintptr_cast(src, q, line_end);
        if (after_up > 0u) {
          q = after_up;
          while (q < line_end && is_ws(src[q])) ++q;
        }
        if (q < line_end && src[q] == '"') {
          *any_changed = true;
          i = q;
          continue;
        }
      }

      uint32_t p = i + 1u;
      while (p < line_end && is_ws(src[p])) ++p;
      const uint32_t ty0 = p;
      while (p < line_end && is_ident_char(src[p])) ++p;
      const uint32_t ty_len = p - ty0;
      while (p < line_end && is_ws(src[p])) ++p;
      if (ty_len > 0u && p < line_end && src[p] == ')') {
        const uint32_t after_cast = p + 1u;
        const ScalarKind cast_kind = parse_scalar_type(src, ty0, ty_len);
        const bool is_uintptr_cast = slice_eq(src, ty0, ty_len, "uintptr_t");

        // Case A0: `(uint64)(uintptr_t)malloc(...)` / `calloc(...)` / `realloc(...)` -> `malloc(...)`
        //          when assigned to a pointer (`*(T **)... =` or `ptr =`) or preceded by a pointer cast `(T *)`.
        if (cast_kind == SK_U64) {
          uint32_t q = after_cast;
          while (q < line_end && is_ws(src[q])) ++q;
          const uint32_t after_up = match_uintptr_cast(src, q, line_end);
          if (after_up > 0u) {
            uint32_t r = after_up;
            while (r < line_end && is_ws(src[r])) ++r;
            if (is_alloc_call_at(src, r, line_end)) {
              uint32_t prv = i;
              while (prv > line_start && is_ws(src[prv - 1u])) --prv;
              bool ptr_ctx = false;
              if (prv > line_start + 3u && src[prv - 1u] == ')') {
                uint32_t pp = prv - 1u;
                while (pp > line_start && is_ws(src[pp - 1u])) --pp;
                if (pp > line_start && src[pp - 1u] == '*') ptr_ctx = true;
              } else if (prv > line_start && src[prv - 1u] == '=') {
                // Check if LHS is `*(... **)`
                uint32_t eqp = prv - 1u;
                while (eqp > line_start && is_ws(src[eqp - 1u])) --eqp;
                if (eqp > line_start + 4u && src[eqp - 1u] == ')') {
                  uint32_t pp = eqp - 1u;
                  while (pp > line_start && is_ws(src[pp - 1u])) --pp;
                  if (pp >= line_start + 2u && src[pp - 1u] == '*' && src[pp - 2u] == '*') ptr_ctx = true;
                }
              }
              *any_changed = true;
              i = ptr_ctx ? r : q;
              continue;
            }
          }
        }

        // Case A0b: `(size_t)(expr)` inside malloc/calloc/realloc/memcpy/memset/... -> `(expr)` (or `expr`)
        if (cast_kind == SK_SIZE_T && is_size_t_call_arg_ctx(src, line_start, i)) {
          uint32_t q = after_cast;
          while (q < line_end && is_ws(src[q])) ++q;
          if (q < line_end && (src[q] == '(' || is_ident_start(src[q]) || (src[q] >= '0' && src[q] <= '9'))) {
            // Ensure no pointer/address-of inside if parenthesized
            bool safe_sz = true;
            if (src[q] == '(') {
              uint32_t dep = 1u, cl = q + 1u;
              bool in_s = false, in_c = false;
              while (cl < line_end && dep > 0u) {
                const char ch = src[cl];
                if (in_s) { if (ch == '\\' && cl + 1u < line_end) ++cl; else if (ch == '"') in_s = false; }
                else if (in_c) { if (ch == '\\' && cl + 1u < line_end) ++cl; else if (ch == '\'') in_c = false; }
                else if (ch == '"') in_s = true;
                else if (ch == '\'') in_c = true;
                else if (ch == '&' || ch == '"') { safe_sz = false; break; }
                else if (ch == '(') ++dep;
                else if (ch == ')') { --dep; if (dep == 0u) break; }
                ++cl;
              }
              if (dep != 0u) safe_sz = false;
            }
            if (safe_sz) {
              *any_changed = true;
              i = q;
              continue;
            }
          }
        }

        // Case A: duplicate identical cast `(T)(T)` or `(uintptr_t)(uintptr_t)` -> drop outer cast,
        //         AND double-cast on small non-negative literal `(outer)(uint32_t)N` -> `(outer)N`.
        if (cast_kind != SK_NONE) {
          uint32_t q = after_cast;
          while (q < line_end && is_ws(src[q])) ++q;
          if (q < line_end && src[q] == '(') {
            uint32_t r = q + 1u;
            while (r < line_end && is_ws(src[r])) ++r;
            const uint32_t ty2_0 = r;
            while (r < line_end && is_ident_char(src[r])) ++r;
            const uint32_t ty2_len = r - ty2_0;
            while (r < line_end && is_ws(src[r])) ++r;
            if (r < line_end && src[r] == ')') {
              const ScalarKind inner_kind = parse_scalar_type(src, ty2_0, ty2_len);
              if (inner_kind == cast_kind) {
                *any_changed = true;
                i = q;
                continue;
              }
              // `(outer)(uint32_t)N` / `(outer)(int32_t)N` for small int literal N -> drop inner cast
              // (and drop outer too when outer is size_t/int/int32_t/uint32_t/uint32 in safe non-varargs context).
              if (inner_kind == SK_U32 || inner_kind == SK_I32) {
                uint32_t s = r + 1u;
                while (s < line_end && is_ws(src[s])) ++s;
                uint64_t lit_val = 0ULL;
                const uint32_t d1 = match_small_int_lit(src, s, line_end, &lit_val);
                if (d1 > s) {
                  uint32_t nxt = d1;
                  while (nxt < line_end && is_ws(src[nxt])) ++nxt;
                  const bool is_shift_lhs =
                      (nxt + 1u < line_end) &&
                      ((src[nxt] == '<' && src[nxt + 1u] == '<') ||
                       (src[nxt] == '>' && src[nxt + 1u] == '>'));
                  const bool bad_follow =
                      is_shift_lhs ||
                      (nxt < line_end && (src[nxt] == '/' || src[nxt] == '%'));
                  uint32_t prv = i;
                  while (prv > line_start && is_ws(src[prv - 1u])) --prv;
                  const char p_ch = (prv > line_start) ? src[prv - 1u] : '\0';
                  if (!bad_follow && p_ch != '~' && p_ch != '-') {
                    const bool drop_both =
                        (cast_kind == SK_I32 || cast_kind == SK_U32 ||
                         (cast_kind == SK_SIZE_T &&
                          ((p_ch == '=') || (p_ch == '[') || (nxt < line_end && src[nxt] == ']'))));
                    *any_changed = true;
                    if (!drop_both) {
                      for (uint32_t k = i; k < after_cast; ++k) {
                        if (!put(src[k])) return false;
                      }
                    }
                    i = s;
                    continue;
                  }
                }
              }
            } else if (r < line_end && src[r] == '(') {
              // `(T)((T)atom)` or `(T)((T)(...))` where outer parens wrap only the single `(T)...` expr
              uint32_t r2 = r + 1u;
              while (r2 < line_end && is_ws(src[r2])) ++r2;
              const uint32_t t3_0 = r2;
              while (r2 < line_end && is_ident_char(src[r2])) ++r2;
              const uint32_t t3_len = r2 - t3_0;
              while (r2 < line_end && is_ws(src[r2])) ++r2;
              if (t3_len > 0u && r2 < line_end && src[r2] == ')' &&
                  parse_scalar_type(src, t3_0, t3_len) == cast_kind) {
                uint32_t e = r2 + 1u;
                while (e < line_end && is_ws(src[e])) ++e;
                bool single_wrapped = false;
                if (e < line_end && src[e] == '(') {
                  uint32_t dep = 1u;
                  uint32_t k = e + 1u;
                  bool in_s = false, in_c = false;
                  while (k < line_end && dep > 0u) {
                    const char ch = src[k];
                    if (in_s) { if (ch == '\\' && k + 1u < line_end) ++k; else if (ch == '"') in_s = false; }
                    else if (in_c) { if (ch == '\\' && k + 1u < line_end) ++k; else if (ch == '\'') in_c = false; }
                    else if (ch == '"') in_s = true;
                    else if (ch == '\'') in_c = true;
                    else if (ch == '(') ++dep;
                    else if (ch == ')') { --dep; if (dep == 0u) break; }
                    ++k;
                  }
                  if (dep == 0u && k < line_end) {
                    uint32_t tail = k + 1u;
                    while (tail < line_end && is_ws(src[tail])) ++tail;
                    if (tail < line_end && src[tail] == ')') single_wrapped = true;
                  }
                } else if (e < line_end && (is_ident_start(src[e]) || (src[e] >= '0' && src[e] <= '9'))) {
                  uint32_t k = e + 1u;
                  while (k < line_end && is_ident_char(src[k])) ++k;
                  while (k < line_end && is_ws(src[k])) ++k;
                  if (k < line_end && src[k] == ')') single_wrapped = true;
                }
                if (single_wrapped) {
                  *any_changed = true;
                  i = q;
                  continue;
                }
              }
            }
          }
        }

        // Case A2: `(T)*(T2 *)...`, `(T)(*(T2 *)...)`, or `(T)((T2 *)...)[idx]` where T == T2 -> drop outer `(T)`.
        if (is_std_scalar_kind(cast_kind)) {
          uint32_t q = after_cast;
          while (q < line_end && is_ws(src[q])) ++q;
          ScalarKind idx_kind = SK_NONE;
          const uint32_t idx_end = match_indexed_ptr_deref(src, q, line_end, &idx_kind);
          const bool printf_int_u32 =
              (cast_kind == SK_I32 && slice_eq(src, ty0, ty_len, "int") &&
               (idx_kind == SK_U32 || idx_kind == SK_I32) &&
               line_has_printf_call(src, line_start, line_end));
          if (idx_end > q && (idx_kind == cast_kind || printf_int_u32)) {
            *any_changed = true;
            i = q;
            continue;
          }
          uint32_t star_pos = q;
          if (q < line_end && src[q] == '(') {
            uint32_t qp = q + 1u;
            while (qp < line_end && is_ws(src[qp])) ++qp;
            star_pos = qp;
          }
          if (star_pos < line_end && src[star_pos] == '*') {
            uint32_t r = star_pos + 1u;
            while (r < line_end && is_ws(src[r])) ++r;
            if (r < line_end && src[r] == '(') {
              uint32_t t2 = r + 1u;
              while (t2 < line_end && is_ws(src[t2])) ++t2;
              const uint32_t ty2_0 = t2;
              while (t2 < line_end && is_ident_char(src[t2])) ++t2;
              const uint32_t ty2_len = t2 - ty2_0;
              while (t2 < line_end && is_ws(src[t2])) ++t2;
              if (ty2_len > 0u && t2 < line_end && src[t2] == '*') {
                ++t2;
                while (t2 < line_end && is_ws(src[t2])) ++t2;
                if (t2 < line_end && src[t2] == ')') {
                  const ScalarKind dk = parse_scalar_type(src, ty2_0, ty2_len);
                  const bool printf_deref_ok =
                      (cast_kind == SK_I32 && slice_eq(src, ty0, ty_len, "int") &&
                       (dk == SK_U32 || dk == SK_I32) &&
                       line_has_printf_call(src, line_start, line_end));
                  if (dk == cast_kind || printf_deref_ok) {
                    *any_changed = true;
                    i = q;
                    continue;
                  }
                }
              }
            }
          }
        }

        // Case A3: `(uintptr_t)0` -> `0` in safe non-varargs contexts (`=`, `return`, `==`, `!=`)
        //          and `(uintptr_t)p` -> `p` when `p` is already declared `uintptr_t`.
        if (is_uintptr_cast) {
          uint32_t q = after_cast;
          while (q < line_end && is_ws(src[q])) ++q;
          if (q < line_end && src[q] == '0' && (q + 1u == line_end || !is_ident_char(src[q + 1u]))) {
            uint32_t prv = i;
            while (prv > line_start && is_ws(src[prv - 1u])) --prv;
            const char p_ch = (prv > line_start) ? src[prv - 1u] : '\0';
            const bool safe_zero =
                (p_ch == '=') ||
                (prv >= line_start + 6u && slice_eq(src, prv - 6u, 6u, "return"));
            if (safe_zero) {
              *any_changed = true;
              i = q;
              continue;
            }
          }
          if (q < line_end && is_ident_start(src[q])) {
            const uint32_t id0 = q;
            uint32_t id1 = q + 1u;
            while (id1 < line_end && is_ident_char(src[id1])) ++id1;
            uint32_t nxt = id1;
            while (nxt < line_end && is_ws(src[nxt])) ++nxt;
            const bool is_shift_lhs =
                (nxt + 1u < line_end) &&
                ((src[nxt] == '<' && src[nxt + 1u] == '<') ||
                 (src[nxt] == '>' && src[nxt + 1u] == '>'));
            const ScalarKind vk = vt.get(src, id0, id1 - id0);
            const bool safe_uptr_follow =
                !is_shift_lhs &&
                (nxt == line_end ||
                 (src[nxt] != '(' && src[nxt] != '[' && src[nxt] != '.' &&
                  !(src[nxt] == '-' && nxt + 1u < line_end && src[nxt + 1u] == '>')));
            if (safe_uptr_follow && (vk == SK_UINTPTR || vk == SK_U64 || vk == SK_SIZE_T)) {
              *any_changed = true;
              i = id0;
              continue;
            }
          }
          // `(uintptr_t)(x + off)` where x is SK_UINTPTR or SK_U64 and off is small int or SK_U64/SK_UINTPTR/SK_U32/SK_I32
          if (q < line_end && src[q] == '(') {
            uint32_t dep = 1u, cl = q + 1u;
            bool in_s = false, in_c = false;
            while (cl < line_end && dep > 0u) {
              const char ch = src[cl];
              if (in_s) { if (ch == '\\' && cl + 1u < line_end) ++cl; else if (ch == '"') in_s = false; }
              else if (in_c) { if (ch == '\\' && cl + 1u < line_end) ++cl; else if (ch == '\'') in_c = false; }
              else if (ch == '"') in_s = true;
              else if (ch == '\'') in_c = true;
              else if (ch == '(') ++dep;
              else if (ch == ')') { --dep; if (dep == 0u) break; }
              ++cl;
            }
            if (dep == 0u && cl < line_end) {
              bool lit1 = false, lit2 = false;
              uint32_t lhs_end = match_typed_operand(src, q + 1u, cl, SK_U64, vt, &lit1);
              if (lhs_end == 0u) lhs_end = match_typed_operand(src, q + 1u, cl, SK_UINTPTR, vt, &lit1);
              if (lhs_end > 0u && !lit1) {
                uint32_t op_p = lhs_end;
                while (op_p < cl && is_ws(src[op_p])) ++op_p;
                if (op_p < cl && (src[op_p] == '+' || src[op_p] == '-')) {
                  uint32_t rhs_end = match_typed_operand(src, op_p + 1u, cl, SK_U64, vt, &lit2);
                  if (rhs_end == 0u) rhs_end = match_typed_operand(src, op_p + 1u, cl, SK_UINTPTR, vt, &lit2);
                  if (rhs_end > 0u) {
                    while (rhs_end < cl && is_ws(src[rhs_end])) ++rhs_end;
                    if (rhs_end == cl) {
                      *any_changed = true;
                      i = q;
                      continue;
                    }
                  }
                }
              }
            }
          }
        }

        // Case B: same-type cast on known scalar variable `(T)v` or `(T)(v)` -> `v`.
        if (is_std_scalar_kind(cast_kind)) {
          uint32_t q = after_cast;
          while (q < line_end && is_ws(src[q])) ++q;
          // Subcase B1: `(uint64)0ULL` -> `0ULL`, `(uint32_t)0u` -> `0u`, `(uint32_t)0ULL` -> `0U`
          if (cast_kind == SK_U64 && q + 4u <= line_end && slice_eq(src, q, 4u, "0ULL") &&
              (q + 4u == line_end || !is_ident_char(src[q + 4u]))) {
            *any_changed = true;
            i = q;
            continue;
          }
          if (cast_kind == SK_U32 && q + 4u <= line_end && slice_eq(src, q, 4u, "0ULL") &&
              (q + 4u == line_end || !is_ident_char(src[q + 4u]))) {
            *any_changed = true;
            if (!put('0') || !put('U')) return false;
            i = q + 4u;
            continue;
          }
          if (cast_kind == SK_U32 && q + 2u <= line_end && slice_eq(src, q, 2u, "0u") &&
              (q + 2u == line_end || !is_ident_char(src[q + 2u]))) {
            *any_changed = true;
            i = q;
            continue;
          }
          // Subcase B2: `(T)ident` where ident has exact same declared ScalarKind
          if (q < line_end && is_ident_start(src[q])) {
            const uint32_t id0 = q;
            uint32_t id1 = q + 1u;
            while (id1 < line_end && is_ident_char(src[id1])) ++id1;
            // Ensure ident is not followed by `(` (function call), `[`, `.`, `->`, `++`, `--`
            uint32_t nxt = id1;
            while (nxt < line_end && is_ws(src[nxt])) ++nxt;
            const bool is_shift_lhs =
                (nxt + 1u < line_end) &&
                ((src[nxt] == '<' && src[nxt + 1u] == '<') ||
                 (src[nxt] == '>' && src[nxt + 1u] == '>'));
            const bool safe_follow =
                !is_shift_lhs &&
                ((nxt == line_end) ||
                 (src[nxt] != '(' && src[nxt] != '[' && src[nxt] != '.' &&
                  !(src[nxt] == '-' && nxt + 1u < line_end && src[nxt + 1u] == '>')));
            if (safe_follow && vt.get(src, id0, id1 - id0) == cast_kind) {
              *any_changed = true;
              i = id0;
              continue;
            }
          }
          // Subcase B3: non-negative decimal/hex integer literal `(T)N` (0..0x7FFFFFFF)
          // Protect shift LHS, division/modulo, bitwise NOT/unary minus, and 64-bit casts in call arguments (varargs ABI).
          if (q < line_end && src[q] >= '0' && src[q] <= '9') {
            uint64_t lit_val = 0ULL;
            const uint32_t d1 = match_small_int_lit(src, q, line_end, &lit_val);
            if (d1 > q) {
              uint32_t nxt = d1;
              while (nxt < line_end && is_ws(src[nxt])) ++nxt;
              const bool is_shift_lhs =
                  (nxt + 1u < line_end) &&
                  ((src[nxt] == '<' && src[nxt + 1u] == '<') ||
                   (src[nxt] == '>' && src[nxt + 1u] == '>'));
              const bool bad_follow =
                  is_shift_lhs ||
                  (nxt < line_end && (src[nxt] == '/' || src[nxt] == '%'));
              uint32_t prv = i;
              while (prv > line_start && is_ws(src[prv - 1u])) --prv;
              const char p_ch = (prv > line_start) ? src[prv - 1u] : '\0';
              const bool safe_64_ctx =
                  (cast_kind != SK_U64 && cast_kind != SK_I64) ||
                  (p_ch == '=' && (prv < line_start + 2u || src[prv - 2u] != '=')) ||
                  (prv >= line_start + 6u && slice_eq(src, prv - 6u, 6u, "return"));
              const bool safe_u32_ctx =
                  (cast_kind != SK_U32) || (lit_val <= 255ULL) ||
                  (p_ch == '=' && (prv < line_start + 2u || src[prv - 2u] != '=')) ||
                  (prv >= line_start + 6u && slice_eq(src, prv - 6u, 6u, "return"));
              if (!bad_follow && p_ch != '~' && p_ch != '-' && safe_64_ctx && safe_u32_ctx) {
                *any_changed = true;
                i = q;
                continue;
              }
            }
          }
          // Subcase B3b: `(int)-N` or `(int32_t)-N` -> `-N` (1 <= N <= 0x7FFFFFFF)
          if (cast_kind == SK_I32 && q + 1u < line_end && src[q] == '-' &&
              src[q + 1u] >= '0' && src[q + 1u] <= '9') {
            uint64_t lit_val = 0ULL;
            const uint32_t d1 = match_small_int_lit(src, q + 1u, line_end, &lit_val);
            if (d1 > q + 1u && lit_val >= 1ULL) {
              uint32_t nxt = d1;
              while (nxt < line_end && is_ws(src[nxt])) ++nxt;
              const bool is_shift_lhs =
                  (nxt + 1u < line_end) &&
                  ((src[nxt] == '<' && src[nxt + 1u] == '<') ||
                   (src[nxt] == '>' && src[nxt + 1u] == '>'));
              const bool bad_follow =
                  is_shift_lhs ||
                  (nxt < line_end && (src[nxt] == '/' || src[nxt] == '%'));
              uint32_t prv = i;
              while (prv > line_start && is_ws(src[prv - 1u])) --prv;
              const char p_ch = (prv > line_start) ? src[prv - 1u] : '\0';
              if (!bad_follow && p_ch != '~' && p_ch != '-') {
                *any_changed = true;
                i = q;
                continue;
              }
            }
          }
          // Subcase B4: `(T)(v)`, `(T)(N)`, or `(T)(lhs op rhs)` for SK_U32 / SK_I32 / SK_U64
          if ((cast_kind == SK_U32 || cast_kind == SK_I32 || cast_kind == SK_U64) && q < line_end && src[q] == '(') {
            uint32_t dep = 1u, cl = q + 1u;
            bool in_s = false, in_c = false;
            while (cl < line_end && dep > 0u) {
              const char ch = src[cl];
              if (in_s) { if (ch == '\\' && cl + 1u < line_end) ++cl; else if (ch == '"') in_s = false; }
              else if (in_c) { if (ch == '\\' && cl + 1u < line_end) ++cl; else if (ch == '\'') in_c = false; }
              else if (ch == '"') in_s = true;
              else if (ch == '\'') in_c = true;
              else if (ch == '(') ++dep;
              else if (ch == ')') { --dep; if (dep == 0u) break; }
              ++cl;
            }
            if (dep == 0u && cl < line_end) {
              bool lit1 = false, lit2 = false;
              const uint32_t lhs_end = match_typed_operand(src, q + 1u, cl, cast_kind, vt, &lit1);
              if (lhs_end > 0u) {
                uint32_t op_p = lhs_end;
                while (op_p < cl && is_ws(src[op_p])) ++op_p;
                if (op_p == cl) {
                  if (!lit1) {
                    // `(T)(v)` -> `(v)`
                    *any_changed = true;
                    i = q;
                    continue;
                  }
                  // `(T)(N)` small literal
                  uint32_t nxt = cl + 1u;
                  while (nxt < line_end && is_ws(src[nxt])) ++nxt;
                  const bool is_shift_lhs =
                      (nxt + 1u < line_end) &&
                      ((src[nxt] == '<' && src[nxt + 1u] == '<') ||
                       (src[nxt] == '>' && src[nxt + 1u] == '>'));
                  const bool bad_follow =
                      is_shift_lhs ||
                      (nxt < line_end && (src[nxt] == '/' || src[nxt] == '%'));
                  uint32_t prv = i;
                  while (prv > line_start && is_ws(src[prv - 1u])) --prv;
                  const char p_ch = (prv > line_start) ? src[prv - 1u] : '\0';
                  const bool safe_64_ctx =
                      (cast_kind != SK_U64) ||
                      (p_ch == '=' && (prv < line_start + 2u || src[prv - 2u] != '=')) ||
                      (prv >= line_start + 6u && slice_eq(src, prv - 6u, 6u, "return"));
                  if (!bad_follow && p_ch != '~' && p_ch != '-' && safe_64_ctx) {
                    *any_changed = true;
                    i = q;
                    continue;
                  }
                }
                if (cast_kind != SK_I32 && op_p < cl && (src[op_p] == '+' || src[op_p] == '-' || src[op_p] == '*' ||
                                  src[op_p] == '&' || src[op_p] == '|' || src[op_p] == '^')) {
                  const uint32_t rhs_end = match_typed_operand(src, op_p + 1u, cl, cast_kind, vt, &lit2);
                  if (rhs_end > 0u && !(lit1 && lit2)) {
                    uint32_t tail = rhs_end;
                    while (tail < cl && is_ws(src[tail])) ++tail;
                    if (tail == cl) {
                      *any_changed = true;
                      i = q;
                      continue;
                    }
                  }
                }
              }
            }
          }
        }
        // Case C: statement-leading `(void)func_call(...)` -> `func_call(...)`
        if (slice_eq(src, ty0, ty_len, "void")) {
          uint32_t prv = i;
          while (prv > line_start && is_ws(src[prv - 1u])) --prv;
          if (prv == line_start) {
            uint32_t q = after_cast;
            while (q < line_end && is_ws(src[q])) ++q;
            if (q < line_end && is_ident_start(src[q])) {
              uint32_t id1 = q + 1u;
              while (id1 < line_end && is_ident_char(src[id1])) ++id1;
              while (id1 < line_end && is_ws(src[id1])) ++id1;
              if (id1 < line_end && src[id1] == '(') {
                *any_changed = true;
                i = q;
                continue;
              }
            }
          }
        }
      }
    }

    if (!put(c)) return false;
    ++i;
  }
  return true;
}

// Strip redundant outer same-type cast on RHS of assignment:
//   `v = (T)(expr);` (when vt.get(v) == T) or `*(T *)(...) = (T)(expr);` -> drop outer `(T)`.
// Protects pointer-to-int conversions (`&`, `"`, `'`, pointer casts).
inline bool try_strip_assign_rhs_cast(
    const char* src,
    uint32_t line_start,
    uint32_t line_end,
    const VarTypeTable& vt,
    uint32_t* out_cast_start,
    uint32_t* out_cast_end) {
  uint32_t t0 = line_start;
  while (t0 < line_end && is_ws(src[t0])) ++t0;
  uint32_t t1 = line_end;
  while (t1 > t0 && (is_ws(src[t1 - 1u]) || src[t1 - 1u] == '\r')) --t1;
  if (t1 <= t0 + 6u || src[t1 - 1u] != ';') return false;

  ScalarKind lhs_kind = SK_NONE;
  uint32_t eq_pos = 0u;
  if (is_ident_start(src[t0])) {
    uint32_t id1 = t0 + 1u;
    while (id1 < t1 && is_ident_char(src[id1])) ++id1;
    uint32_t p = id1;
    while (p < t1 && is_ws(src[p])) ++p;
    if (p < t1 && src[p] == '=' && (p + 1u >= t1 || src[p + 1u] != '=')) {
      lhs_kind = vt.get(src, t0, id1 - t0);
      eq_pos = p;
    }
  } else if (src[t0] == '*') {
    uint32_t p = t0 + 1u;
    while (p < t1 && is_ws(src[p])) ++p;
    if (p < t1 && src[p] == '(') {
      uint32_t q = p + 1u;
      while (q < t1 && is_ws(src[q])) ++q;
      const uint32_t ty0 = q;
      while (q < t1 && is_ident_char(src[q])) ++q;
      const uint32_t ty_len = q - ty0;
      while (q < t1 && is_ws(src[q])) ++q;
      if (ty_len > 0u && q < t1 && src[q] == '*') {
        ++q;
        while (q < t1 && is_ws(src[q])) ++q;
        if (q < t1 && src[q] == ')') {
          lhs_kind = parse_scalar_type(src, ty0, ty_len);
          uint32_t dep = 0u;
          for (uint32_t k = q + 1u; k < t1; ++k) {
            if (src[k] == '(') ++dep;
            else if (src[k] == ')' && dep > 0u) --dep;
            else if (dep == 0u && src[k] == '=' &&
                     (k == q + 1u || (src[k - 1u] != '!' && src[k - 1u] != '<' && src[k - 1u] != '>')) &&
                     (k + 1u >= t1 || src[k + 1u] != '=')) {
              eq_pos = k;
              break;
            }
          }
        }
      }
    }
  }
  if (!is_std_scalar_kind(lhs_kind) || eq_pos == 0u) return false;

  uint32_t rhs = eq_pos + 1u;
  while (rhs < t1 && is_ws(src[rhs])) ++rhs;
  if (rhs >= t1 || src[rhs] != '(') return false;
  uint32_t r = rhs + 1u;
  while (r < t1 && is_ws(src[r])) ++r;
  const uint32_t ty0 = r;
  while (r < t1 && is_ident_char(src[r])) ++r;
  const uint32_t ty_len = r - ty0;
  while (r < t1 && is_ws(src[r])) ++r;
  if (ty_len == 0u || r >= t1 || src[r] != ')') return false;
  if (parse_scalar_type(src, ty0, ty_len) != lhs_kind) return false;

  uint32_t expr = r + 1u;
  while (expr < t1 && is_ws(src[expr])) ++expr;
  if (expr >= t1 - 1u || src[expr] != '(') return false;
  uint32_t dep = 1u;
  uint32_t k = expr + 1u;
  bool in_s = false, in_c = false;
  while (k < t1 - 1u && dep > 0u) {
    const char ch = src[k];
    if (in_s) { if (ch == '\\' && k + 1u < t1) ++k; else if (ch == '"') in_s = false; }
    else if (in_c) { if (ch == '\\' && k + 1u < t1) ++k; else if (ch == '\'') in_c = false; }
    else if (ch == '"') in_s = true;
    else if (ch == '\'') in_c = true;
    else if (ch == '(') ++dep;
    else if (ch == ')') { --dep; if (dep == 0u) break; }
    ++k;
  }
  if (dep != 0u) return false;
  uint32_t tail = k + 1u;
  while (tail < t1 - 1u && is_ws(src[tail])) ++tail;
  if (tail != t1 - 1u) return false;
  uint32_t inner = expr + 1u;
  while (inner < k && is_ws(src[inner])) ++inner;
  if (inner >= k || src[inner] == '&' || src[inner] == '"') return false;
  if (match_char_ptr_cast(src, inner, k) > 0u) return false;

  *out_cast_start = rhs;
  *out_cast_end = expr;
  return true;
}

// Helper: true if `ident` appears at most once in [func_start, func_end) (i.e. only its own declaration).
inline bool is_unused_flag_in_func(const char* src, uint32_t func_start, uint32_t len, const char* ident) {
  uint32_t id_len = 0u;
  while (ident[id_len] != '\0') ++id_len;
  uint32_t hits = 0u;
  int32_t depth = 0;
  bool in_blk = false;
  uint32_t pos = func_start;
  while (pos < len) {
    const uint32_t ls = pos;
    while (pos < len && src[pos] != '\n') ++pos;
    const uint32_t le = pos;
    if (pos < len && src[pos] == '\n') ++pos;
    bool in_s = false, in_c = false;
    for (uint32_t k = ls; k < le; ++k) {
      const char ch = src[k];
      if (in_blk) { if (ch == '*' && k + 1u < le && src[k + 1u] == '/') { in_blk = false; ++k; } continue; }
      if (in_s) { if (ch == '\\' && k + 1u < le) ++k; else if (ch == '"') in_s = false; continue; }
      if (in_c) { if (ch == '\\' && k + 1u < le) ++k; else if (ch == '\'') in_c = false; continue; }
      if (ch == '"') { in_s = true; continue; }
      if (ch == '\'') { in_c = true; continue; }
      if (ch == '/' && k + 1u < le) {
        if (src[k + 1u] == '/') break;
        if (src[k + 1u] == '*') { in_blk = true; ++k; continue; }
      }
      if (ch == '{') ++depth;
      else if (ch == '}' && depth > 0) {
        --depth;
        if (depth == 0) return hits <= 1u;
      }
      if (k + id_len <= le &&
          (k == ls || !is_ident_char(src[k - 1u])) &&
          (k + id_len == le || !is_ident_char(src[k + id_len])) &&
          slice_eq(src, k, id_len, ident)) {
        ++hits;
        if (hits > 1u) return false;
      }
    }
  }
  return hits <= 1u;
}

// Helper: true if trimmed line [t0, t1) starts with a declaration keyword (to avoid wrapping decls in a new scope).
inline bool is_c_decl_line(const char* s, uint32_t t0, uint32_t t1) {
  if (t1 <= t0) return false;
  uint32_t p = t0;
  if (!is_ident_start(s[p])) return false;
  while (p < t1 && is_ident_char(s[p])) ++p;
  const uint32_t len = p - t0;
  if (p >= t1 || !is_ws(s[p])) return false;
  return parse_scalar_type(s, t0, len) != SK_NONE ||
         slice_eq(s, t0, len, "unsigned") ||
         slice_eq(s, t0, len, "signed") ||
         slice_eq(s, t0, len, "const") ||
         slice_eq(s, t0, len, "volatile") ||
         slice_eq(s, t0, len, "static") ||
         slice_eq(s, t0, len, "struct") ||
         slice_eq(s, t0, len, "void") ||
         slice_eq(s, t0, len, "char") ||
         slice_eq(s, t0, len, "short") ||
         slice_eq(s, t0, len, "long") ||
         slice_eq(s, t0, len, "float") ||
         slice_eq(s, t0, len, "double") ||
         slice_eq(s, t0, len, "bool") ||
         slice_eq(s, t0, len, "_Bool");
}

// Match `if (cond) goto L; <1..15 stmts without decls/other labels/unmatched }> L:`.
// Returns true and sets out_label_line_start / out_after_label_pos when safe to invert.
inline bool match_forward_if_goto_block(
    const char* src,
    uint32_t src_len,
    uint32_t after_if_pos,
    uint32_t target_lb_off,
    uint32_t target_lb_len,
    uint32_t* out_label_line_start,
    uint32_t* out_after_label_pos) {
  uint32_t p = after_if_pos;
  int32_t rel_depth = 0;
  uint32_t stmt_lines = 0u;
  bool first_non_blank = true;

  while (p < src_len) {
    const uint32_t ls = p;
    while (p < src_len && src[p] != '\n') ++p;
    const uint32_t le = p;
    if (p < src_len && src[p] == '\n') ++p;

    uint32_t t0 = ls;
    while (t0 < le && is_ws(src[t0])) ++t0;
    uint32_t t1 = le;
    while (t1 > t0 && (is_ws(src[t1 - 1u]) || src[t1 - 1u] == '\r')) --t1;

    if (t0 == t1) continue;

    if (first_non_blank) {
      first_non_blank = false;
      if (t1 - t0 >= 4u && slice_eq(src, t0, 4u, "else") &&
          (t0 + 4u == t1 || is_ws(src[t0 + 4u]) || src[t0 + 4u] == '{')) {
        return false;
      }
    }

    if (rel_depth == 0) {
      uint32_t lb_off = 0u, lb_len = 0u;
      if (match_label_line(src, t0, t1, &lb_off, &lb_len)) {
        if (stmt_lines == 0u || lb_len != target_lb_len) return false;
        for (uint32_t k = 0u; k < lb_len; ++k) {
          if (src[lb_off + k] != src[target_lb_off + k]) return false;
        }
        *out_label_line_start = ls;
        *out_after_label_pos = p;
        return true;
      }
      if (is_c_decl_line(src, t0, t1)) return false;
      if ((t1 - t0 >= 4u && slice_eq(src, t0, 4u, "case") && is_ws(src[t0 + 4u])) ||
          (t1 - t0 >= 7u && slice_eq(src, t0, 7u, "default"))) {
        return false;
      }
    } else {
      uint32_t lb_off = 0u, lb_len = 0u;
      if (match_label_line(src, t0, t1, &lb_off, &lb_len)) return false;
    }

    // Track brace depth within the candidate middle block; abort on unmatched '}' or block comments.
    bool in_str = false, in_chr = false;
    for (uint32_t k = ls; k < le; ++k) {
      const char ch = src[k];
      if (in_str) {
        if (ch == '\\' && k + 1u < le) { ++k; continue; }
        if (ch == '"') in_str = false;
        continue;
      }
      if (in_chr) {
        if (ch == '\\' && k + 1u < le) { ++k; continue; }
        if (ch == '\'') in_chr = false;
        continue;
      }
      if (ch == '"') { in_str = true; continue; }
      if (ch == '\'') { in_chr = true; continue; }
      if (ch == '/' && k + 1u < le) {
        if (src[k + 1u] == '/') break;
        if (src[k + 1u] == '*') return false;
      }
      if (ch == '{') ++rel_depth;
      else if (ch == '}') {
        --rel_depth;
        if (rel_depth < 0) return false;
      }
    }

    ++stmt_lines;
    if (stmt_lines > 15u) return false;
  }
  return false;
}

// Linear O(N), zero-heap C11-safe post-pass for default (recompilable) output.
// Returns true iff at least one transformation was applied and written to dst.
static bool apply_c11_safe_post_pass(
    const char* src,
    uint32_t src_len,
    char* dst,
    uint32_t dst_cap,
    uint32_t* out_len) {
  if (!src || !dst || !out_len || src_len == 0u || dst_cap <= src_len) return false;
  *out_len = 0u;

  LabelRefSet label_refs;
  collect_label_refs(src, src_len, label_refs);

  ReturnLabelTable ret_labels;
  collect_return_labels(src, src_len, label_refs, ret_labels);
  verify_return_label_hits(src, src_len, ret_labels);

  VarTypeTable vt;
  vt.reset();

  bool has_uint32_t_typedef = false;
  for (uint32_t p0 = 0u; p0 + 8u <= src_len; ++p0) {
    if (slice_eq(src, p0, 7u, "typedef") || slice_eq(src, p0, 8u, "uint32_t")) {
      // Check if line contains both `typedef` and `uint32_t;`
      uint32_t ls = p0;
      while (ls > 0u && src[ls - 1u] != '\n') --ls;
      uint32_t le = p0;
      while (le < src_len && src[le] != '\n') ++le;
      if (le - ls >= 16u && slice_eq(src, ls, 7u, "typedef")) {
        for (uint32_t k = ls + 7u; k + 9u <= le; ++k) {
          if (slice_eq(src, k, 9u, "uint32_t;")) { has_uint32_t_typedef = true; break; }
        }
      }
      if (has_uint32_t_typedef) break;
      p0 = le;
    }
  }

  uint32_t dst_pos = 0u;
  bool any_changed = false;
  auto emit_sl = [&](const char* b, uint32_t n) -> bool {
    if (dst_pos + n >= dst_cap) return false;
    for (uint32_t k = 0u; k < n; ++k) dst[dst_pos++] = b[k];
    return true;
  };
  auto emit_cs = [&](const char* s) -> bool {
    uint32_t n = 0u;
    while (s[n] != '\0') ++n;
    return emit_sl(s, n);
  };
  int32_t brace_depth = 0;
  bool in_blk_cmt = false;
  bool prev_was_braceless_ctrl = false;
  bool prev_was_blank = false;
  uint32_t cur_func_start = 0u;
  bool drop_unused_nzcv = false;
  bool drop_unused_cc0 = false;

  uint32_t pos = 0u;
  while (pos < src_len) {
    const uint32_t line_start = pos;
    while (pos < src_len && src[pos] != '\n') ++pos;
    const uint32_t line_end = pos;
    const bool has_nl = (pos < src_len && src[pos] == '\n');
    if (has_nl) ++pos;

    uint32_t t0 = line_start;
    while (t0 < line_end && is_ws(src[t0])) ++t0;
    uint32_t t1 = line_end;
    while (t1 > t0 && (is_ws(src[t1 - 1u]) || src[t1 - 1u] == '\r')) --t1;

    // Fix `ident = __stack_chk_fail();` -> `__stack_chk_fail();` (void return)
    if (!in_blk_cmt && t1 > t0 + 19u) {
      uint32_t p1 = t0;
      if (is_ident_start(src[p1])) {
        while (p1 < t1 && is_ident_char(src[p1])) ++p1;
        while (p1 < t1 && is_ws(src[p1])) ++p1;
        if (p1 < t1 && src[p1] == '=') {
          ++p1;
          while (p1 < t1 && is_ws(src[p1])) ++p1;
          while (p1 < t1 && src[p1] == '(') {
            uint32_t cl = p1 + 1u, dep = 1u;
            while (cl < t1 && dep > 0u) {
              if (src[cl] == '(') ++dep;
              else if (src[cl] == ')') --dep;
              ++cl;
            }
            if (dep == 0u) { p1 = cl; while (p1 < t1 && is_ws(src[p1])) ++p1; }
            else break;
          }
          if (t1 - p1 == 19u && slice_eq(src, p1, 19u, "__stack_chk_fail();")) {
            if (!emit_sl(src + line_start, t0 - line_start) ||
                !emit_cs("__stack_chk_fail();") ||
                (has_nl && !emit_cs("\n"))) return false;
            any_changed = true;
            prev_was_braceless_ctrl = false;
            continue;
          }
        }
      }
    }

    // Fix missing `uint32_t` typedef on local decls: `uint32_t x;` -> `unsigned int x;`
    if (!in_blk_cmt && !has_uint32_t_typedef && t1 > t0 + 9u &&
        slice_eq(src, t0, 8u, "uint32_t") && is_ws(src[t0 + 8u])) {
      uint32_t p2 = t0 + 9u;
      while (p2 < t1 && is_ws(src[p2])) ++p2;
      if (p2 < t1 && is_ident_start(src[p2])) {
        if (!emit_sl(src + line_start, t0 - line_start) ||
            !emit_cs("unsigned int ") ||
            !emit_sl(src + p2, t1 - p2) ||
            (has_nl && !emit_cs("\n"))) return false;
        any_changed = true;
        prev_was_braceless_ctrl = false;
        continue;
      }
    }

    // Ensure `typedef __UINT32_TYPE__ uint32_t;` exists when `typedef __UINT32_TYPE__ uint32;` is emitted
    // (JS post-passes may narrow locals to `uint32_t` after typedef collection).
    if (!in_blk_cmt && !has_uint32_t_typedef && brace_depth == 0 &&
        t1 - t0 == 31u && slice_eq(src, t0, 31u, "typedef __UINT32_TYPE__ uint32;")) {
      if (!emit_sl(src + line_start, line_end - line_start) ||
          (has_nl && !emit_cs("\n")) ||
          !emit_cs("typedef __UINT32_TYPE__ uint32_t;\n")) return false;
      has_uint32_t_typedef = true;
      any_changed = true;
      prev_was_braceless_ctrl = false;
      continue;
    }

    // Collapse consecutive blank lines inside function bodies.
    if (!in_blk_cmt && t0 == t1) {
      if (prev_was_blank) {
        any_changed = true;
        continue;
      }
      prev_was_blank = true;
    } else if (t0 < t1) {
      prev_was_blank = false;
    }

    // Drop standalone `(void)0;` noop lines (when not under a braceless control header).
    if (!in_blk_cmt && brace_depth > 0 && !prev_was_braceless_ctrl &&
        t1 - t0 == 8u && slice_eq(src, t0, 8u, "(void)0;")) {
      any_changed = true;
      continue;
    }

    // Drop unused `... __hex_nzcv = 0;` or `int __cc_0 = 0;` at function top.
    if (!in_blk_cmt && brace_depth == 1 && t1 > t0) {
      if (drop_unused_nzcv &&
          ((t1 - t0 >= 28u && slice_eq(src, t0, 28u, "unsigned int __hex_nzcv = 0;")) ||
           (t1 - t0 >= 24u && slice_eq(src, t0, 24u, "uint32_t __hex_nzcv = 0;")) ||
           (t1 - t0 >= 22u && slice_eq(src, t0, 22u, "uint32 __hex_nzcv = 0;")) ||
           (t1 - t0 >= 22u && slice_eq(src, t0, 22u, "uint64 __hex_nzcv = 0;")))) {
        any_changed = true;
        continue;
      }
      if (drop_unused_cc0 &&
          ((t1 - t0 >= 15u && slice_eq(src, t0, 15u, "int __cc_0 = 0;")) ||
           (t1 - t0 >= 19u && slice_eq(src, t0, 19u, "int32_t __cc_0 = 0;")))) {
        any_changed = true;
        continue;
      }
    }

    // Preserve blank lines, comments, and preprocessor/typedef/static/extern header lines verbatim.
    const bool is_header_or_cmt =
        in_blk_cmt || (t0 == t1) || src[t0] == '#' ||
        (t1 - t0 >= 2u && src[t0] == '/' && (src[t0 + 1u] == '/' || src[t0 + 1u] == '*')) ||
        (brace_depth == 0 && (
            (t1 - t0 >= 7u && slice_eq(src, t0, 7u, "typedef")) ||
            (src[t1 - 1u] != ')' && (
                (t1 - t0 >= 6u && slice_eq(src, t0, 6u, "static")) ||
                (t1 - t0 >= 6u && slice_eq(src, t0, 6u, "extern"))))));

    // 0. Drop dead `L: return expr;` whose sole `goto L;` was inlined (when non-fallthrough).
    if (ret_labels.should_drop_line(line_start)) {
      // Also advance past the immediately following `return expr;` line
      while (pos < src_len) {
        const uint32_t nls = pos;
        while (pos < src_len && src[pos] != '\n') ++pos;
        const uint32_t nle = pos;
        if (pos < src_len && src[pos] == '\n') ++pos;
        uint32_t nt0 = nls;
        while (nt0 < nle && is_ws(src[nt0])) ++nt0;
        uint32_t nt1 = nle;
        while (nt1 > nt0 && (is_ws(src[nt1 - 1u]) || src[nt1 - 1u] == '\r')) --nt1;
        if (nt0 < nt1) break;
      }
      any_changed = true;
      prev_was_braceless_ctrl = false;
      continue;
    }

    // 1. Drop unreferenced standalone labels (only if label_refs did not overflow).
    if (!in_blk_cmt && !label_refs.overflow && brace_depth > 0 && t1 > t0) {
      uint32_t lb_off = 0u, lb_len = 0u;
      if (match_label_line(src, t0, t1, &lb_off, &lb_len) &&
          !label_refs.contains(src, lb_off, lb_len)) {
        any_changed = true;
        continue;
      }
    }

    // 1b. Fold `if (cond) goto L;` -> `if (cond) return expr;` and `goto L;` -> `return expr;`
    //     for single-ref top-level `L: return expr;` targets.
    if (!in_blk_cmt && brace_depth > 0 && ret_labels.count > 0u && t1 > t0) {
      uint32_t cond_after = 0u, lb_off = 0u, lb_len = 0u;
      if (match_if_goto_line(src, t0, t1, &cond_after, &lb_off, &lb_len)) {
        const int32_t ridx = ret_labels.find(src, lb_off, lb_len);
        if (ridx >= 0) {
          if (!emit_sl(src + line_start, cond_after - line_start) ||
              !emit_cs(" ") ||
              !emit_sl(src + ret_labels.ret_off[ridx], ret_labels.ret_len[ridx]) ||
              (has_nl && !emit_cs("\n"))) return false;
          any_changed = true;
          prev_was_braceless_ctrl = false;
          continue;
        }
      }
      uint32_t colon_end = 0u;
      if (match_case_goto_line(src, t0, t1, &colon_end, &lb_off, &lb_len)) {
        const int32_t ridx = ret_labels.find(src, lb_off, lb_len);
        if (ridx >= 0) {
          if (!emit_sl(src + line_start, colon_end - line_start) ||
              !emit_cs(" ") ||
              !emit_sl(src + ret_labels.ret_off[ridx], ret_labels.ret_len[ridx]) ||
              (has_nl && !emit_cs("\n"))) return false;
          any_changed = true;
          prev_was_braceless_ctrl = false;
          continue;
        }
      }
      uint32_t gt_off = 0u, gt_len = 0u;
      if (match_goto_line(src, t0, t1, &gt_off, &gt_len)) {
        const int32_t ridx = ret_labels.find(src, gt_off, gt_len);
        if (ridx >= 0) {
          if (!emit_sl(src + line_start, t0 - line_start) ||
              !emit_sl(src + ret_labels.ret_off[ridx], ret_labels.ret_len[ridx]) ||
              (has_nl && !emit_cs("\n"))) return false;
          any_changed = true;
          prev_was_braceless_ctrl = false;
          continue;
        }
      }
    }

    // 1c. Invert forward `if (cond) goto L; <1..15 straight-line stmts> L:` -> `if (!(cond)) { ... }`.
    if (!in_blk_cmt && brace_depth > 0 && !prev_was_braceless_ctrl && t1 > t0) {
      uint32_t cond_after = 0u, lb_off = 0u, lb_len = 0u;
      if (match_if_goto_line(src, t0, t1, &cond_after, &lb_off, &lb_len)) {
        uint32_t label_ls = 0u, after_label = 0u;
        if (match_forward_if_goto_block(src, src_len, pos, lb_off, lb_len, &label_ls, &after_label)) {
          // Extract condition inside `if ( ... )`
          uint32_t open_p = t0 + 2u;
          while (open_p < cond_after && src[open_p] != '(') ++open_p;
          uint32_t cond0 = open_p + 1u;
          while (cond0 < cond_after - 1u && is_ws(src[cond0])) ++cond0;
          uint32_t cond1 = cond_after - 1u;
          while (cond1 > cond0 && is_ws(src[cond1 - 1u])) --cond1;

          const uint32_t indent_len = t0 - line_start;
          if (!emit_sl(src + line_start, indent_len) ||
              !emit_cs("if (!(") ||
              !emit_sl(src + cond0, cond1 - cond0) ||
              !emit_cs(")) {\n")) return false;

          // Emit middle lines with +4 spaces indentation (applying emit_cleaned_line)
          uint32_t mp = pos;
          while (mp < label_ls) {
            const uint32_t mls = mp;
            while (mp < label_ls && src[mp] != '\n') ++mp;
            const uint32_t mle = mp;
            if (mp < label_ls && src[mp] == '\n') ++mp;
            uint32_t mt0 = mls;
            while (mt0 < mle && is_ws(src[mt0])) ++mt0;
            uint32_t mt1 = mle;
            while (mt1 > mt0 && (is_ws(src[mt1 - 1u]) || src[mt1 - 1u] == '\r')) --mt1;
            if (mt0 == mt1) {
              if (!emit_cs("\n")) return false;
            } else {
              if (!emit_cs("    ")) return false;
              bool dummy_chg = false;
              if (!emit_cleaned_line(src, mls, mle, vt, dst, dst_cap, &dst_pos, &dummy_chg)) return false;
              if (!emit_cs("\n")) return false;
            }
          }
          if (!emit_sl(src + line_start, indent_len) || !emit_cs("}\n")) return false;

          // Drop L: if this was its sole reference (and label_refs didn't overflow); otherwise keep L:.
          if (!label_refs.overflow && label_refs.ref_count(src, lb_off, lb_len) == 1u) {
            pos = after_label;
          } else {
            pos = label_ls;
          }
          any_changed = true;
          prev_was_braceless_ctrl = false;
          continue;
        }
      }
    }

    // 1d. Collapse trivial `else { single_simple_stmt; }` -> `else\n    single_simple_stmt;`
    if (!in_blk_cmt && brace_depth > 0 && t1 > t0 &&
        ((t1 - t0 == 4u && slice_eq(src, t0, 4u, "else")) ||
         (t1 - t0 == 6u && slice_eq(src, t0, 6u, "else {")) ||
         (t1 - t0 == 5u && slice_eq(src, t0, 5u, "else{")))) {
      uint32_t p = pos;
      bool saw_open = (t1 - t0 > 4u);
      auto next_nonblank = [&](uint32_t& cur_p, uint32_t& o_ls, uint32_t& o_le, uint32_t& o_t0, uint32_t& o_t1) -> bool {
        while (cur_p < src_len) {
          o_ls = cur_p;
          while (cur_p < src_len && src[cur_p] != '\n') ++cur_p;
          o_le = cur_p;
          if (cur_p < src_len && src[cur_p] == '\n') ++cur_p;
          o_t0 = o_ls;
          while (o_t0 < o_le && is_ws(src[o_t0])) ++o_t0;
          o_t1 = o_le;
          while (o_t1 > o_t0 && (is_ws(src[o_t1 - 1u]) || src[o_t1 - 1u] == '\r')) --o_t1;
          if (o_t0 < o_t1) return true;
        }
        return false;
      };
      uint32_t ls1 = 0u, le1 = 0u, t0_1 = 0u, t1_1 = 0u;
      bool ok_else = true;
      if (!saw_open) {
        if (!next_nonblank(p, ls1, le1, t0_1, t1_1) || t1_1 - t0_1 != 1u || src[t0_1] != '{') {
          ok_else = false;
        }
      }
      uint32_t stmt_ls = 0u, stmt_le = 0u, stmt_t0 = 0u, stmt_t1 = 0u;
      uint32_t cls_ls = 0u, cls_le = 0u, cls_t0 = 0u, cls_t1 = 0u;
      if (ok_else &&
          next_nonblank(p, stmt_ls, stmt_le, stmt_t0, stmt_t1) &&
          next_nonblank(p, cls_ls, cls_le, cls_t0, cls_t1) &&
          cls_t1 - cls_t0 == 1u && src[cls_t0] == '}' &&
          stmt_t1 > stmt_t0 + 1u && src[stmt_t1 - 1u] == ';' &&
          !is_c_decl_line(src, stmt_t0, stmt_t1) &&
          !(stmt_t1 - stmt_t0 >= 2u && slice_eq(src, stmt_t0, 2u, "if") && (is_ws(src[stmt_t0 + 2u]) || src[stmt_t0 + 2u] == '(')) &&
          !(stmt_t1 - stmt_t0 >= 3u && slice_eq(src, stmt_t0, 3u, "for") && (is_ws(src[stmt_t0 + 3u]) || src[stmt_t0 + 3u] == '(')) &&
          !(stmt_t1 - stmt_t0 >= 5u && slice_eq(src, stmt_t0, 5u, "while") && (is_ws(src[stmt_t0 + 5u]) || src[stmt_t0 + 5u] == '(')) &&
          !(stmt_t1 - stmt_t0 >= 6u && slice_eq(src, stmt_t0, 6u, "switch") && (is_ws(src[stmt_t0 + 6u]) || src[stmt_t0 + 6u] == '(')) &&
          !(stmt_t1 - stmt_t0 >= 2u && slice_eq(src, stmt_t0, 2u, "do") && (is_ws(src[stmt_t0 + 2u]) || src[stmt_t0 + 2u] == '{'))) {
        bool clean_stmt = true;
        bool in_s = false, in_c = false;
        for (uint32_t k = stmt_t0; k < stmt_t1 - 1u; ++k) {
          const char ch = src[k];
          if (in_s) { if (ch == '\\' && k + 1u < stmt_t1) ++k; else if (ch == '"') in_s = false; }
          else if (in_c) { if (ch == '\\' && k + 1u < stmt_t1) ++k; else if (ch == '\'') in_c = false; }
          else if (ch == '"') in_s = true;
          else if (ch == '\'') in_c = true;
          else if (ch == '{' || ch == '}' || ch == ';' ||
                   (ch == '/' && k + 1u < stmt_t1 && (src[k + 1u] == '/' || src[k + 1u] == '*'))) {
            clean_stmt = false;
            break;
          }
        }
        if (clean_stmt) {
          if (!emit_sl(src + line_start, t0 - line_start) ||
              !emit_cs("else\n") ||
              !emit_cleaned_line(src, stmt_ls, stmt_le, vt, dst, dst_cap, &dst_pos, &any_changed) ||
              !emit_cs("\n")) {
            return false;
          }
          any_changed = true;
          prev_was_braceless_ctrl = false;
          pos = p;
          continue;
        }
      }
    }

    // 2. Drop trivial fallthrough `goto L;` immediately before `L:` (when not under braceless control parent).
    if (!in_blk_cmt && brace_depth > 0 && !prev_was_braceless_ctrl && t1 > t0) {
      uint32_t gt_off = 0u, gt_len = 0u;
      if (match_goto_line(src, t0, t1, &gt_off, &gt_len)) {
        // Peek next non-blank line(s) for stacked label matching gt_off/gt_len.
        uint32_t peek = pos;
        bool falls_to_label = false;
        while (peek < src_len) {
          const uint32_t ns = peek;
          while (peek < src_len && src[peek] != '\n') ++peek;
          const uint32_t ne = peek;
          if (peek < src_len && src[peek] == '\n') ++peek;
          uint32_t nt0 = ns;
          while (nt0 < ne && is_ws(src[nt0])) ++nt0;
          uint32_t nt1 = ne;
          while (nt1 > nt0 && (is_ws(src[nt1 - 1u]) || src[nt1 - 1u] == '\r')) --nt1;
          if (nt0 == nt1) continue;
          uint32_t nl_off = 0u, nl_len = 0u;
          if (!match_label_line(src, nt0, nt1, &nl_off, &nl_len)) break;
          if (nl_len == gt_len) {
            bool eq = true;
            for (uint32_t k = 0u; k < gt_len; ++k) {
              if (src[nl_off + k] != src[gt_off + k]) { eq = false; break; }
            }
            if (eq) { falls_to_label = true; break; }
          }
        }
        if (falls_to_label) {
          any_changed = true;
          continue;
        }
      }
    }

    // Track function signature parameters at brace_depth == 0.
    if (!is_header_or_cmt && brace_depth == 0 && t1 > t0 && src[t1 - 1u] == ')') {
      vt.reset();
      record_signature_params(src, t0, t1, vt);
      cur_func_start = line_start;
      drop_unused_nzcv = is_unused_flag_in_func(src, cur_func_start, src_len, "__hex_nzcv");
      drop_unused_cc0 = is_unused_flag_in_func(src, cur_func_start, src_len, "__cc_0");
    }

    // Track simple local scalar declarations at function body depth == 1.
    if (!is_header_or_cmt && brace_depth == 1 && t1 > t0) {
      record_local_scalar_decl(src, t0, t1, vt);
    }

    // Emit line (clean redundant C11-safe casts only inside function bodies).
    if (is_header_or_cmt || brace_depth == 0) {
      const uint32_t n = line_end - line_start;
      if (dst_pos + n + 2u >= dst_cap) return false;
      for (uint32_t k = 0u; k < n; ++k) dst[dst_pos++] = src[line_start + k];
    } else {
      uint32_t rc_start = 0u, rc_end = 0u;
      if (try_strip_assign_rhs_cast(src, line_start, line_end, vt, &rc_start, &rc_end)) {
        any_changed = true;
        if (!emit_cleaned_line(src, line_start, rc_start, vt, dst, dst_cap, &dst_pos, &any_changed) ||
            !emit_cleaned_line(src, rc_end, line_end, vt, dst, dst_cap, &dst_pos, &any_changed)) {
          return false;
        }
      } else {
        if (!emit_cleaned_line(src, line_start, line_end, vt, dst, dst_cap, &dst_pos, &any_changed)) {
          return false;
        }
      }
    }
    if (has_nl) {
      if (dst_pos + 1u >= dst_cap) return false;
      dst[dst_pos++] = '\n';
    }

    // Update block-comment, brace depth, and braceless-parent state for next line.
    if (t1 > t0) {
      prev_was_braceless_ctrl = (!in_blk_cmt && is_braceless_ctrl_line(src, t0, t1));
    }
    bool in_str = false;
    bool in_chr = false;
    for (uint32_t k = line_start; k < line_end; ++k) {
      const char ch = src[k];
      if (in_blk_cmt) {
        if (ch == '*' && k + 1u < line_end && src[k + 1u] == '/') { in_blk_cmt = false; ++k; }
        continue;
      }
      if (in_str) {
        if (ch == '\\' && k + 1u < line_end) { ++k; continue; }
        if (ch == '"') in_str = false;
        continue;
      }
      if (in_chr) {
        if (ch == '\\' && k + 1u < line_end) { ++k; continue; }
        if (ch == '\'') in_chr = false;
        continue;
      }
      if (ch == '"') { in_str = true; continue; }
      if (ch == '\'') { in_chr = true; continue; }
      if (ch == '/' && k + 1u < line_end) {
        if (src[k + 1u] == '/') break;
        if (src[k + 1u] == '*') { in_blk_cmt = true; ++k; continue; }
      }
      if (ch == '{') ++brace_depth;
      else if (ch == '}' && brace_depth > 0) {
        --brace_depth;
        if (brace_depth == 0) vt.reset();
      }
    }
  }

  if (!any_changed) return false;
  dst[dst_pos] = '\0';
  *out_len = dst_pos;
  return true;
}

}  // namespace c11_safe_post

static void maybe_apply_wasm_post_passes(uint32_t emit_flags, bool is_general_or_ir = false) {
  if (!g_last_text || g_last_text_len == 0u) return;
  if ((emit_flags & HEX_DECOMP_FLAG_NO_POST_PASS) != 0u) return;
  const bool readable = ((emit_flags & kReadableFlagMask) != 0u) || (g_readable_mode != 0u);
  const bool js_parity = (emit_flags & HEX_EMIT_FLAG_JS_PARITY) != 0u;
  // Preserve strict 0-diff JS parity on primary/tiny parity paths; allow C11-safe post-pass on general/IR emitters.
  if (js_parity && !readable && !is_general_or_ir) return;

  static constexpr uint32_t kBufCap = static_cast<uint32_t>(sizeof(g_post_buf1));
  static constexpr uint32_t kMaxInLen = kBufCap - 4096u;
  if (g_last_text_len > kMaxInLen) return;

  // Ping-pong static buffers to avoid extra copies and never touch g_emit_arena.
  const char* cur = g_last_text;
  uint32_t cur_len = g_last_text_len;
  char* next_dst = g_post_buf1;
  auto flip_dst = [&]() { next_dst = (next_dst == g_post_buf1) ? g_post_buf2 : g_post_buf1; };

  const bool run_full_stages = readable || !js_parity;

  // Stage 1: Typed pointer & array-indexing pass (safe mode in default C11, full promotion in readable mode).
  uint32_t out1 = 0u;
  if (run_full_stages &&
      hex::decompiler::rewrite_typed_pointers_c(cur, cur_len, next_dst, kBufCap, &out1, readable) &&
      out1 > 0u && out1 < kBufCap) {
    cur = next_dst;
    cur_len = out1;
    flip_dst();
  }

  // Stage 2: Lane 5 format_readable_c_view (Wave 5 GCC-14 C11-safe control-flow structuring,
  //          register-comment stripping, local renaming, and redundant cast/dead-assign cleanup).
  bool stage2_ran = false;
  if (run_full_stages && cur_len <= kMaxInLen) {
    uint32_t out2 = 0u;
    if (hex::decompiler::format_readable_c_view(cur, cur_len, next_dst, kBufCap, &out2) == HEX_OK &&
        out2 > 0u && out2 < kBufCap) {
      cur = next_dst;
      cur_len = out2;
      flip_dst();
      stage2_ran = true;
    }
  }

  // Stage 3: Second pass of rewrite_typed_pointers_c after structuring/renaming so newly exposed
  //          pointer/array patterns and same-type casts on renamed locals (e.g. var1) are eliminated.
  if (stage2_ran && cur_len <= kMaxInLen) {
    uint32_t out3 = 0u;
    if (hex::decompiler::rewrite_typed_pointers_c(cur, cur_len, next_dst, kBufCap, &out3, readable) &&
        out3 > 0u && out3 < kBufCap) {
      cur = next_dst;
      cur_len = out3;
      flip_dst();
    }
  }

  // Stage 4: Lightweight O(N) C11-safe cleanup pass (fallthrough gotos, unused labels, duplicate/same-type casts).
  if (!readable && cur_len <= kMaxInLen) {
    uint32_t out4 = 0u;
    if (c11_safe_post::apply_c11_safe_post_pass(cur, cur_len, next_dst, kBufCap, &out4) &&
        out4 > 0u && out4 < kBufCap) {
      cur = next_dst;
      cur_len = out4;
    }
  }

  g_last_text = cur;
  g_last_text_len = cur_len;
}

static void maybe_apply_user_ctx_to_arm64_output() {
  g_last_user_ctx_applied = false;
  if (!g_last_text || g_last_text_len == 0u) return;
  const auto& uctx = hex::decompiler::active_user_decompile_context();
  if (!hex::decompiler::user_context_is_active(uctx)) return;
  char* shared_buf = hex::decompiler::user_context_shared_out_buf();
  uint32_t applied_len = 0u;
  if (hex::decompiler::apply_user_context_to_text(
          uctx, g_last_text, g_last_text_len, g_last_linemap, g_last_linemap_count,
          shared_buf, hex::decompiler::kUserContextOutBufCap,
          &applied_len) == HEX_OK) {
    g_last_text = shared_buf;
    g_last_text_len = applied_len;
    g_last_user_ctx_applied = true;
  }
}

// Single unified HEX_OK exit for all hex_engine_decompile_arm64 paths:
// 1. Publishes emitter output & metadata.
// 2. Applies active DWARF/user context first so struct fields & parameter types are preserved.
// 3. Runs in-WASM ping-pong post-passes (rewrite_typed_pointers_c + format_readable_c_view).
static HexStatus finish_arm64_decompile_output(
    const char* text,
    uint32_t text_len,
    const HexLineMapEntry* linemap,
    uint32_t linemap_count,
    uint32_t loss_flags,
    uint32_t emit_flags,
    bool is_general_or_ir = false) {
  g_last_text = text;
  g_last_text_len = text_len;
  g_last_linemap = linemap;
  g_last_linemap_count = linemap_count;
  g_last_loss_flags = loss_flags;
  maybe_apply_user_ctx_to_arm64_output();
  maybe_apply_wasm_post_passes(emit_flags, is_general_or_ir);
  return HEX_OK;
}

constexpr uint32_t kFlagVarId = 32u;
constexpr uint32_t kTempVarBase = 64u;
constexpr uint32_t kMaxEmitBytes = 256u * 1024u;

#if defined(HEX_HAS_DECOMP_PASSES)
HexStatus try_specialized_arm64_passes(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags = 0u) {
  using PassFn = HexStatus (*)(
      const uint32_t*, uint32_t, uint64_t, const char*, uint32_t, uint32_t,
      hex::Arena&, const char**, uint32_t*, const HexLineMapEntry**, uint32_t*);
  struct PassDesc {
    PassFn fn;
    uint32_t min_words;
    uint32_t max_words;
  };
  static const PassDesc kPasses[] = {
    {&hex::decompiler::passes::try_emit_arm64_simple,           1u,  64u},
    {&hex::decompiler::passes::try_emit_arm64_memory,           1u,  64u},
    {&hex::decompiler::passes::try_emit_arm64_branch_loop,      6u,   9u},
    {&hex::decompiler::passes::try_emit_arm64_fp_atomic,        2u,   6u},
    {&hex::decompiler::passes::try_emit_arm64_calls,            5u,  64u},
    {&hex::decompiler::passes::try_emit_arm64_frame_bl,         7u,  11u},
    {&hex::decompiler::passes::try_emit_arm64_frame_vcall,      8u,  10u},
    {&hex::decompiler::passes::try_emit_arm64_frame_branch_bl, 20u,  20u},
    {&hex::decompiler::passes::try_emit_arm64_frame_multicall, 22u,  64u},
    {&hex::decompiler::passes::try_emit_arm64_objc,             8u,  14u},
    {&hex::decompiler::passes::try_emit_arm64_udf_tail,         3u,  64u},
    {&hex::decompiler::passes::try_emit_arm64_global_thunk,     2u,  64u},
    {&hex::decompiler::passes::try_emit_arm64_ir_pipeline,      1u, 512u},
    {&hex::decompiler::passes::try_emit_arm64_general,          1u,  HEX_ENGINE_MAX_DECOMP_WORDS},
  };
  // O(1) pre-filter: passes 0..11 all reject word_count > 64; jump straight to general.
  const size_t start_idx = (word_count > 64u) ? 12u : 0u;
  for (size_t i = start_idx; i < sizeof(kPasses) / sizeof(kPasses[0]); ++i) {
    if (word_count < kPasses[i].min_words || word_count > kPasses[i].max_words) {
      continue;
    }
    if (kPasses[i].fn == &hex::decompiler::passes::try_emit_arm64_ir_pipeline &&
        ((emit_flags & HEX_EMIT_FLAG_DISABLE_IR_PIPELINE) != 0u ||
         ((emit_flags & HEX_EMIT_FLAG_JS_PARITY) != 0u &&
          (emit_flags & HEX_EMIT_FLAG_SWIFT_ABI) == 0u))) {
      continue;
    }
    g_emit_arena.reset();
    hex::decompiler::passes::reset_general_loss_flags();
    const char* txt = nullptr;
    uint32_t txt_len = 0u;
    const HexLineMapEntry* lm = nullptr;
    uint32_t lm_cnt = 0u;
    const HexStatus st = kPasses[i].fn(
        words, word_count, base_addr, func_name_utf8, func_name_len, emit_flags,
        g_emit_arena, &txt, &txt_len, &lm, &lm_cnt);
    if (st == HEX_OK && txt && txt_len > 0u) {
      const bool is_gen_or_ir =
          (kPasses[i].fn == &hex::decompiler::passes::try_emit_arm64_general) ||
          (kPasses[i].fn == &hex::decompiler::passes::try_emit_arm64_ir_pipeline);
      return finish_arm64_decompile_output(
          txt, txt_len, lm, lm_cnt,
          hex::decompiler::passes::get_general_loss_flags(), emit_flags, is_gen_or_ir);
    }
  }
  return HEX_ERR_UNSUPPORTED;
}
#endif

void clear_last_output() {
  g_last_text = nullptr;
  g_last_text_len = 0u;
  g_last_linemap = nullptr;
  g_last_linemap_count = 0u;
  g_last_loss_flags = HEX_DECOMP_LOSS_NONE;
  g_last_user_ctx_applied = false;
#if defined(HEX_HAS_DECOMP_PASSES)
  hex::decompiler::passes::reset_general_loss_flags();
#endif
}

void bind_all_subsystems() {
  hex::identity::bind_global_arena_ptr(&g_scratch_arena);
  hex::identity::set_scratch_reset_hook(&reset_shared_scratch_arena);
  hex::binary::bind_global_arenas(&g_image_arena, &g_scratch_arena);
  hex::binary::set_scratch_reset_hook(&reset_shared_scratch_arena);
  hex::ir::default_store().init(&g_ir_arena, &g_scratch_arena);
  hex::cfg::bind_global_arena(&g_cfg_arena);
  hex::loop::bind_global_arena(&g_loop_arena);
  // Dedicated fixed emit arena isolates c_emitter output/work buffers from g_scratch_arena.
  hex::decompiler::bind_arena(&g_emit_arena);
}

void ensure_initialized() {
  if (!g_initialized) {
    hex_engine_init();
  }
}

uint8_t map_bin_subop(uint16_t flags) {
  switch (flags & HEX_IR_SUBOP_MASK) {
    case HEX_IR_BIN_ADD: return CEMIT_BIN_ADD;
    case HEX_IR_BIN_SUB: return CEMIT_BIN_SUB;
    case HEX_IR_BIN_MUL: return CEMIT_BIN_MUL;
    case HEX_IR_BIN_AND: return CEMIT_BIN_AND;
    case HEX_IR_BIN_OR:  return CEMIT_BIN_OR;
    case HEX_IR_BIN_XOR: return CEMIT_BIN_XOR;
    case HEX_IR_BIN_SHL: return CEMIT_BIN_SHL;
    case HEX_IR_BIN_LSR: return CEMIT_BIN_SHR;
    case HEX_IR_BIN_ASR: return CEMIT_BIN_SHR;
    case HEX_IR_BIN_UDIV: return CEMIT_BIN_UDIV;
    case HEX_IR_BIN_UREM: return CEMIT_BIN_SREM;
    default: return CEMIT_BIN_ADD;
  }
}

uint8_t map_un_subop(uint16_t flags) {
  switch (flags & HEX_IR_SUBOP_MASK) {
    case HEX_IR_UN_NEG: return CEMIT_UN_NEG;
    case HEX_IR_UN_NOT: return CEMIT_UN_NOT;
    case HEX_IR_UN_ZEXT32: return CEMIT_UN_ZEXT;
    case HEX_IR_UN_SEXT32: return CEMIT_UN_ZEXT;
    default: return CEMIT_UN_NEG;
  }
}

uint8_t map_arm64_cond_to_cemit_cmp(uint32_t cond) {
  switch (cond & 0x0fu) {
    case 0x0u: return CEMIT_CMP_EQ;
    case 0x1u: return CEMIT_CMP_NE;
    case 0x2u: return CEMIT_CMP_UGE;
    case 0x3u: return CEMIT_CMP_ULT;
    case 0x8u: return CEMIT_CMP_UGT;
    case 0x9u: return CEMIT_CMP_ULE;
    case 0xau: return CEMIT_CMP_SGE;
    case 0xbu: return CEMIT_CMP_SLT;
    case 0xcu: return CEMIT_CMP_SGT;
    case 0xdu: return CEMIT_CMP_SLE;
    default:   return CEMIT_CMP_NE;
  }
}

// JS decompile-base.js prints decimals for [0..99] and uppercase hex for >= 100,
// while c_emitter prints decimals for [0..999] and uppercase hex for >= 1000.
// Reject [100..999] under JS parity mode to guarantee strict 0-diff output.
constexpr bool is_js_parity_imm_exact(uint64_t val) {
  return !(val >= 100ULL && val <= 999ULL);
}

bool is_runtime_arm64_word_supported(uint32_t w, bool js_parity_mode) {
  // Canonical NOP (0xd503201f) can be safely skipped.
  if (w == 0xd503201fu) return true;

  const uint8_t kind = hex_arm64_classify_word(w);

  // ADD / SUB (immediate): S=0, GPR rd/rn < 31, non-zero imm (avoid x+0 fold diff).
  if (kind == HEX_ARM64_KIND_ARITH && (w & 0x1f000000u) == 0x11000000u) {
    if (((w >> 23) & 1u) != 0u) return false;
    const bool s_bit = ((w >> 29) & 1u) != 0u;
    const uint32_t rd = w & 0x1fu;
    const uint32_t rn = (w >> 5) & 0x1fu;
    if (s_bit || rd >= 31u || rn >= 31u) return false;
    const uint32_t shift = ((w >> 22) & 1u) ? 12u : 0u;
    const uint64_t imm = static_cast<uint64_t>((w >> 10) & 0xfffu) << shift;
    if (imm == 0ULL) return false;
    if (js_parity_mode && !is_js_parity_imm_exact(imm)) return false;
    return true;
  }

  // AND / EOR (unshifted register): N=0, shift=0, imm6=0, GPR rd/rn/rm < 31.
  if (kind == HEX_ARM64_KIND_LOGIC && (w & 0x1f000000u) == 0x0a000000u) {
    const uint32_t opc = (w >> 29) & 3u;
    const uint32_t n_bit = (w >> 21) & 1u;
    const uint32_t shift = (w >> 22) & 3u;
    const uint32_t imm6 = (w >> 10) & 0x3fu;
    const uint32_t rd = w & 0x1fu;
    const uint32_t rn = (w >> 5) & 0x1fu;
    const uint32_t rm = (w >> 16) & 0x1fu;
    if ((opc == 0u || opc == 2u) && n_bit == 0u && shift == 0u && imm6 == 0u &&
        rd < 31u && rn < 31u && rm < 31u) {
      if (js_parity_mode && rn == rm) return false;
      return true;
    }
    return false;
  }

  // Delegate remaining instructions to the core ARM64 capability gate.
  if (!hex_arm64_is_decompiler_supported(w)) return false;

  // Variable shifts (LSLV/LSRV/ASRV): require rn != rm.
  // Always reject ASRV (op2 == 2) regardless of js_parity_mode so arm64_general_emit
  // emits a signed arithmetic shift instead of c_emitter's unsigned CEMIT_BIN_SHR.
  if (kind == HEX_ARM64_KIND_SHIFT) {
    const uint32_t rn = (w >> 5) & 0x1fu;
    const uint32_t rm = (w >> 16) & 0x1fu;
    if (rn == rm) return false;
    const uint32_t op2 = (w >> 10) & 3u;
    if (op2 == 2u) return false;
  }

  // Reject flag-setting ADDS/SUBS under JS parity (only plain ADD/SUB).
  if (kind == HEX_ARM64_KIND_ARITH && ((w >> 29) & 1u) != 0u) return false;
  // Reject SUB reg with rn == rm under JS parity (optimizer folds x - x -> 0, JS emits a1 - a1).
  if (js_parity_mode && kind == HEX_ARM64_KIND_ARITH &&
      (w & 0x1f200000u) == 0x0b000000u && ((w >> 30) & 1u) != 0u) {
    const uint32_t rn = (w >> 5) & 0x1fu;
    const uint32_t rm = (w >> 16) & 0x1fu;
    if (rn == rm) return false;
  }

  // Unconditionally reject unallocated 32-bit MOVZ/MOVN (sf == 0 && hw >= 2),
  // and enforce JS decimal/hex literal threshold parity on MOVZ/MOVN constants.
  if (kind == HEX_ARM64_KIND_MOVIMM) {
    const uint32_t sf = (w >> 31) & 1u;
    const uint32_t hw = (w >> 21) & 3u;
    if (sf == 0u && hw >= 2u) return false;
    if (js_parity_mode) {
      const uint32_t opc = (w >> 29) & 3u;
      const uint64_t imm16 = static_cast<uint64_t>((w >> 5) & 0xffffu);
      uint64_t val = imm16 << (hw * 16u);
      if (opc == 0u) val = ~val;
      if (sf == 0u) val &= 0xffffffffULL;
      if (!is_js_parity_imm_exact(val)) return false;
    }
  }

  return true;
}

struct Arm64ParityCheckResult {
  bool supported;
  uint32_t inferred_param_count;
  uint32_t rbw_arg_mask;
  uint8_t ret_width;
};

// Strict 0-bit JS-oracle parity gate for ARM64 functions:
//   - word_count in [1, kMaxParityWords]
//   - straight-line body ending in canonical `ret` (0xd65f03c0), no interior RET
//   - no read of undefined non-argument register (reg >= 8)
//   - must write return register x0/w0 before RET
//   - no dead writes (every written register must flow to x0 at RET)
//   - read-before-write argument registers x0..x7 must be contiguous from x0 (no gaps)
Arm64ParityCheckResult check_arm64_strict_parity(
    const HexArm64Decoded* decoded, uint32_t count, bool js_parity_mode) {
  Arm64ParityCheckResult res{false, 0u, 0u, 0u};
  if (count == 0u || count > kMaxParityWords) return res;
  if (decoded[count - 1u].kind != HEX_ARM64_KIND_RET) return res;

  uint8_t insn_dst[kMaxParityWords];
  uint8_t insn_r0[kMaxParityWords];
  uint8_t insn_r1[kMaxParityWords];
  uint8_t insn_rcount[kMaxParityWords];

  uint8_t alias_origin[31];
  for (uint8_t r = 0u; r < 31u; ++r) alias_origin[r] = r;

  uint32_t defined_mask = 0u;
  uint32_t computed_mask = 0u;
  uint32_t rbw_arg_mask = 0u;
  uint8_t last_x0_width = 0u;
  bool has_non_mov_compute = false;

  for (uint32_t i = 0u; i + 1u < count; ++i) {
    const HexArm64Decoded& d = decoded[i];
    if (d.kind == HEX_ARM64_KIND_RET) return res;  // interior RET

    if (d.kind == HEX_ARM64_KIND_NOP) {
      insn_dst[i] = 31u;
      insn_r0[i] = 31u;
      insn_r1[i] = 31u;
      insn_rcount[i] = 0u;
      continue;
    }

    uint8_t dst = 31u;
    uint8_t r0 = 31u;
    uint8_t r1 = 31u;
    uint8_t rc = 0u;

    switch (d.kind) {
      case HEX_ARM64_KIND_MOVIMM:
        dst = d.rd;
        break;
      case HEX_ARM64_KIND_MOVREG:
        dst = d.rd;
        r0 = d.rm;
        rc = 1u;
        break;
      case HEX_ARM64_KIND_ARITH:
        dst = d.rd;
        r0 = d.rn;
        if ((d.word & 0x1f000000u) == 0x11000000u) {
          rc = 1u;  // ADD/SUB immediate reads only Rn
        } else {
          r1 = d.rm;
          rc = 2u;
        }
        break;
      case HEX_ARM64_KIND_MUL:
      case HEX_ARM64_KIND_LOGIC:
      case HEX_ARM64_KIND_SHIFT:
        dst = d.rd;
        r0 = d.rn;
        r1 = d.rm;
        rc = 2u;
        break;
      default:
        return res;
    }

    if (dst >= 31u) return res;
    const uint8_t reads[2] = {r0, r1};
    for (uint8_t k = 0u; k < rc; ++k) {
      const uint8_t r = reads[k];
      if (r >= 31u) return res;
      if ((defined_mask & (1u << r)) == 0u) {
        if (r >= 8u) return res;  // undefined non-argument register read
        rbw_arg_mask |= (1u << r);
      }
    }

    // Fail-closed on alias-resolved self-operand reductions and shift precedence/folding diffs.
    if (d.kind == HEX_ARM64_KIND_SHIFT) {
      if (alias_origin[r0] == alias_origin[r1]) return res;
      if (js_parity_mode &&
          (((computed_mask & (1u << r0)) != 0u) || ((computed_mask & (1u << r1)) != 0u))) {
        return res;
      }
    } else if (js_parity_mode && rc == 2u && alias_origin[r0] == alias_origin[r1]) {
      const bool is_sub_reg =
          (d.kind == HEX_ARM64_KIND_ARITH) && ((d.word & 0x1f200000u) == 0x0b000000u) &&
          (((d.word >> 30) & 1u) != 0u);
      if (is_sub_reg || d.kind == HEX_ARM64_KIND_LOGIC) {
        return res;
      }
    }

    if (d.kind == HEX_ARM64_KIND_MOVREG) {
      alias_origin[dst] = alias_origin[r0];
      if ((computed_mask & (1u << r0)) != 0u) {
        computed_mask |= (1u << dst);
      } else {
        computed_mask &= ~(1u << dst);
      }
    } else {
      has_non_mov_compute = true;
      alias_origin[dst] = dst;
      computed_mask |= (1u << dst);
    }

    defined_mask |= (1u << dst);
    if (dst == 0u) {
      last_x0_width = (((d.word >> 31) & 1u) == 0u) ? 32u : 64u;
    }

    insn_dst[i] = dst;
    insn_r0[i] = r0;
    insn_r1[i] = r1;
    insn_rcount[i] = rc;
  }

  // Must write return register x0/w0 before RET and perform at least one non-MOV op
  // (pure MOV-only functions like `mov w0, w0; ret` emit `(void) { uint64 a1; return a1; }` in JS).
  if ((defined_mask & 1u) == 0u || last_x0_width == 0u || !has_non_mov_compute) return res;

  // Backward liveness pass: reject dead writes that never reach x0 at RET.
  uint32_t live_mask = 1u;
  for (uint32_t rev = count - 1u; rev > 0u; --rev) {
    const uint32_t i = rev - 1u;
    const uint8_t dst = insn_dst[i];
    if (dst == 31u) continue;  // NOP
    if ((live_mask & (1u << dst)) == 0u) {
      return res;  // dead write
    }
    live_mask &= ~(1u << dst);
    if (insn_rcount[i] >= 1u) live_mask |= (1u << insn_r0[i]);
    if (insn_rcount[i] >= 2u) live_mask |= (1u << insn_r1[i]);
  }

  // Strict read-before-write argument inference: must be contiguous from x0 with no gaps.
  uint32_t param_count = 0u;
  if (rbw_arg_mask != 0u) {
    uint32_t max_arg = 0u;
    for (uint32_t r = 0u; r < 8u; ++r) {
      if ((rbw_arg_mask & (1u << r)) != 0u) max_arg = r;
    }
    const uint32_t expected_mask = (1u << (max_arg + 1u)) - 1u;
    if (rbw_arg_mask != expected_mask) {
      return res;  // gapped argument register usage (e.g. `mov x0, x1; ret`)
    }
    param_count = max_arg + 1u;
  }

  res.supported = true;
  res.inferred_param_count = param_count;
  res.rbw_arg_mask = rbw_arg_mask;
  res.ret_width = last_x0_width;
  return res;
}

// Lift a single supported ARM64 instruction into Resident IR.
HexStatus lift_arm64_insn(
    hex::ir::IrStore& store,
    HexIrHandle ir_handle,
    uint32_t block_id,
    const HexArm64Decoded& d,
    uint32_t& next_temp_var,
    bool& wrote_x0,
    uint8_t& ret_width) {
  const uint32_t w = d.word;
  const bool is32 = ((w >> 31) & 1u) == 0u;
  const uint16_t wflag = is32 ? HEX_IR_FLAG_WIDTH32 : 0u;
  const uint32_t kNone = hex::ir::kNone;

  auto track_ret = [&](uint32_t dst_reg) {
    if (dst_reg == 0u) {
      wrote_x0 = true;
      ret_width = is32 ? 32u : 64u;
    }
  };

  switch (d.kind) {
    case HEX_ARM64_KIND_NOP:
      return store.add_inst(ir_handle, block_id, HEX_IR_OP_NOP, 0u, kNone, kNone, kNone, kNone, 0u, nullptr);

    case HEX_ARM64_KIND_MOVIMM: {
      const uint32_t opc = (w >> 29) & 3u;
      const uint32_t hw = (w >> 21) & 3u;
      const uint64_t imm16 = static_cast<uint64_t>((w >> 5) & 0xffffu);
      uint64_t val = imm16 << (hw * 16u);
      if (opc == 0u) {  // MOVN
        val = ~val;
      }
      if (is32) val &= 0xffffffffULL;
      if (d.rd < 31u) {
        track_ret(d.rd);
        return store.add_inst(ir_handle, block_id, HEX_IR_OP_CONST, wflag, d.rd, kNone, kNone, kNone, val, nullptr);
      }
      return HEX_OK;
    }

    case HEX_ARM64_KIND_MOVREG: {
      if (d.rd >= 31u) return HEX_OK;
      track_ret(d.rd);
      if (d.rm == 31u) {
        return store.add_inst(ir_handle, block_id, HEX_IR_OP_CONST, wflag, d.rd, kNone, kNone, kNone, 0u, nullptr);
      }
      if (wflag == HEX_IR_FLAG_WIDTH32) {
        return store.add_inst(ir_handle, block_id, HEX_IR_OP_UN, HEX_IR_UN_ZEXT32, d.rd, d.rm, kNone, kNone, 0u, nullptr);
      }
      return store.add_inst(ir_handle, block_id, HEX_IR_OP_MOV, wflag, d.rd, d.rm, kNone, kNone, 0u, nullptr);
    }

    case HEX_ARM64_KIND_ARITH: {
      const bool is_sub = ((w >> 30) & 1u) != 0u;
      const uint16_t subop = is_sub ? HEX_IR_BIN_SUB : HEX_IR_BIN_ADD;
      const bool is_imm = (w & 0x1f000000u) == 0x11000000u;
      if (d.rd >= 31u) return HEX_OK;
      track_ret(d.rd);
      if (is_imm) {
        const uint32_t shift = ((w >> 22) & 1u) ? 12u : 0u;
        const uint64_t imm = static_cast<uint64_t>((w >> 10) & 0xfffu) << shift;
        const uint32_t tmp = next_temp_var++;
        HexStatus st = store.add_inst(ir_handle, block_id, HEX_IR_OP_CONST, wflag, tmp, kNone, kNone, kNone, imm, nullptr);
        if (st != HEX_OK) return st;
        return store.add_inst(
            ir_handle, block_id, HEX_IR_OP_BIN, static_cast<uint16_t>(subop | wflag),
            d.rd, d.rn, tmp, kNone, 0u, nullptr);
      }
      return store.add_inst(
          ir_handle, block_id, HEX_IR_OP_BIN, static_cast<uint16_t>(subop | wflag),
          d.rd, d.rn, d.rm, kNone, 0u, nullptr);
    }

    case HEX_ARM64_KIND_MUL: {
      if (d.rd >= 31u) return HEX_OK;
      track_ret(d.rd);
      return store.add_inst(
          ir_handle, block_id, HEX_IR_OP_BIN, static_cast<uint16_t>(HEX_IR_BIN_MUL | wflag),
          d.rd, d.rn, d.rm, kNone, 0u, nullptr);
    }

    case HEX_ARM64_KIND_LOGIC: {
      if (d.rd >= 31u) return HEX_OK;
      const uint32_t opc = (w >> 29) & 3u;
      uint16_t subop = HEX_IR_BIN_AND;
      if (opc == 1u) subop = HEX_IR_BIN_OR;
      else if (opc == 2u) subop = HEX_IR_BIN_XOR;
      track_ret(d.rd);
      return store.add_inst(
          ir_handle, block_id, HEX_IR_OP_BIN, static_cast<uint16_t>(subop | wflag),
          d.rd, d.rn, d.rm, kNone, 0u, nullptr);
    }

    case HEX_ARM64_KIND_SHIFT: {
      if (d.rd >= 31u) return HEX_OK;
      const uint32_t op2 = (w >> 10) & 3u;
      uint16_t subop = HEX_IR_BIN_SHL;
      if (op2 == 1u) subop = HEX_IR_BIN_LSR;
      else if (op2 == 2u) subop = HEX_IR_BIN_ASR;
      track_ret(d.rd);
      const uint64_t sh_mask = is32 ? 31ULL : 63ULL;
      const uint32_t tmp_mask = next_temp_var++;
      HexStatus st = store.add_inst(
          ir_handle, block_id, HEX_IR_OP_CONST, wflag, tmp_mask, kNone, kNone, kNone, sh_mask, nullptr);
      if (st != HEX_OK) return st;
      const uint32_t tmp_amt = next_temp_var++;
      st = store.add_inst(
          ir_handle, block_id, HEX_IR_OP_BIN, static_cast<uint16_t>(HEX_IR_BIN_AND | wflag),
          tmp_amt, d.rm, tmp_mask, kNone, 0u, nullptr);
      if (st != HEX_OK) return st;
      return store.add_inst(
          ir_handle, block_id, HEX_IR_OP_BIN, static_cast<uint16_t>(subop | wflag),
          d.rd, d.rn, tmp_amt, kNone, 0u, nullptr);
    }

    case HEX_ARM64_KIND_CMP: {
      if (d.has_compare_with) {
        const uint32_t tmp = next_temp_var++;
        HexStatus st = store.add_inst(
            ir_handle, block_id, HEX_IR_OP_CONST, wflag, tmp, kNone, kNone, kNone,
            static_cast<uint64_t>(d.compare_with), nullptr);
        if (st != HEX_OK) return st;
        return store.add_inst(
            ir_handle, block_id, HEX_IR_OP_CMP, wflag, kFlagVarId, d.rn, tmp, kNone,
            static_cast<uint64_t>(d.compare_with), nullptr);
      }
      return store.add_inst(
          ir_handle, block_id, HEX_IR_OP_CMP, wflag, kFlagVarId, d.rn, d.rm, kNone, 0u, nullptr);
    }

    case HEX_ARM64_KIND_CONDBR: {
      const bool is_bcond = (w & 0xff000010u) == 0x54000000u;
      if (is_bcond) {
        const uint8_t cemit_cmp = map_arm64_cond_to_cemit_cmp(w & 0x0fu);
        return store.add_inst(
            ir_handle, block_id, HEX_IR_OP_CBR, static_cast<uint16_t>(cemit_cmp),
            kNone, kFlagVarId, kNone, kNone, d.target, nullptr);
      }
      const bool is_cbnz = ((w >> 24) & 1u) != 0u;
      const uint8_t cemit_cmp = is_cbnz ? CEMIT_CMP_NE : CEMIT_CMP_EQ;
      return store.add_inst(
          ir_handle, block_id, HEX_IR_OP_CBR, static_cast<uint16_t>(cemit_cmp),
          kNone, d.rd, kNone, kNone, d.target, nullptr);
    }

    case HEX_ARM64_KIND_BRANCH:
      return store.add_inst(
          ir_handle, block_id, HEX_IR_OP_BR, 0u, kNone, kNone, kNone, kNone, d.target, nullptr);

    case HEX_ARM64_KIND_RET:
      return store.add_inst(
          ir_handle, block_id, HEX_IR_OP_RET, 0u, kNone,
          wrote_x0 ? 0u : kNone, kNone, kNone, 0u, nullptr);

    default:
      return HEX_ERR_UNSUPPORTED;
  }
}

}  // namespace

namespace hex {
namespace runtime {

hex::Arena* shared_emit_arena() {
  ensure_initialized();
  return &g_emit_arena;
}

hex::Arena* shared_scratch_arena() {
  ensure_initialized();
  return &g_scratch_arena;
}

HexStatus bind_external_arenas(
    uint8_t* image_buf,
    size_t image_cap,
    uint8_t* ir_buf,
    size_t ir_cap,
    uint8_t* scratch_buf,
    size_t scratch_cap) {
  if (!image_buf || image_cap == 0u || !ir_buf || ir_cap == 0u || !scratch_buf || scratch_cap == 0u) {
    return HEX_ERR_INVALID_ARG;
  }
  g_image_arena.init_fixed(image_buf, image_cap);
  g_ir_arena.init_fixed(ir_buf, ir_cap);
  g_scratch_arena.init_fixed(scratch_buf, scratch_cap);
  g_emit_arena.init_fixed(g_emit_storage, sizeof(g_emit_storage));
  g_cfg_arena.init_fixed(g_cfg_storage, sizeof(g_cfg_storage));
  g_loop_arena.init_fixed(g_loop_storage, sizeof(g_loop_storage));
  bind_all_subsystems();
#if defined(HEX_HAS_DECOMP_PASSES)
  hex::decompiler::passes::clear_general_rodata_slice();
#endif
  clear_last_output();
  g_initialized = true;
  return HEX_OK;
}

HexEngineArenaStats get_arena_stats() {
  ensure_initialized();
  HexEngineArenaStats st{};
  st.image_used = static_cast<uint32_t>(g_image_arena.used());
  st.image_cap = static_cast<uint32_t>(g_image_arena.capacity());
  st.ir_used = static_cast<uint32_t>(g_ir_arena.used());
  st.ir_cap = static_cast<uint32_t>(g_ir_arena.capacity());
  st.scratch_used = static_cast<uint32_t>(g_scratch_arena.used());
  st.scratch_cap = static_cast<uint32_t>(g_scratch_arena.capacity());
  return st;
}

}  // namespace runtime
}  // namespace hex

extern "C" {

HEX_WASM_EXPORT("hex_engine_init")
HexStatus hex_engine_init(void) {
  g_image_arena.init_fixed(g_image_storage, sizeof(g_image_storage));
  g_ir_arena.init_fixed(g_ir_storage, sizeof(g_ir_storage));
  g_scratch_arena.init_fixed(g_scratch_storage, sizeof(g_scratch_storage));
  g_emit_arena.init_fixed(g_emit_storage, sizeof(g_emit_storage));
  g_cfg_arena.init_fixed(g_cfg_storage, sizeof(g_cfg_storage));
  g_loop_arena.init_fixed(g_loop_storage, sizeof(g_loop_storage));
  bind_all_subsystems();
#if defined(HEX_HAS_DECOMP_PASSES)
  hex::decompiler::passes::clear_general_rodata_slice();
#endif
  clear_last_output();
  g_initialized = true;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_engine_version")
uint32_t hex_engine_version(void) {
  return HEX_ENGINE_ABI_VERSION;
}

HEX_WASM_EXPORT("hex_engine_scratch_alloc")
void* hex_engine_scratch_alloc(uint32_t bytes) {
  ensure_initialized();
  if (bytes == 0u) return nullptr;
  return g_scratch_arena.alloc_bytes(static_cast<size_t>(bytes), 8u);
}

HEX_WASM_EXPORT("hex_engine_scratch_reset")
void hex_engine_scratch_reset(void) {
  ensure_initialized();
  reset_shared_scratch_arena();
}

HEX_WASM_EXPORT("hex_engine_decompile_arm64")
HexStatus hex_engine_decompile_arm64(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags) {
  ensure_initialized();
  clear_last_output();

  if (!words || word_count == 0u) return HEX_ERR_INVALID_ARG;
  if (word_count > HEX_ENGINE_MAX_DECOMP_WORDS) return HEX_ERR_RESOURCE_LIMIT;
  if (func_name_len > 0u && !func_name_utf8) return HEX_ERR_INVALID_ARG;

  // Guard caller-allocated inputs on g_scratch_arena (e.g., words / func_name_utf8)
  // and guarantee O(1) reclamation of all temporary pipeline buffers on every exit path.
  const size_t scratch_entry_mark = g_scratch_arena.used();
  hex::ArenaScope scratch_scope(g_scratch_arena);

  // Combine per-call emit_flags with global readable-mode toggle (default 0u = recompilable C11 view).
  // Keep HEX_DECOMP_FLAG_READABLE and HEX_EMIT_FLAG_READABLE synchronized for all downstream emitters.
  const bool want_readable = ((emit_flags & kReadableFlagMask) != 0u) || (g_readable_mode != 0u);
  const uint32_t effective_emit_flags =
      emit_flags | (want_readable ? kReadableFlagMask : 0u);

  // Stage 1: ARM64 capability gate (if primary straight-line SSA rejects, try specialized 0-diff passes).
  const bool js_parity_mode = (effective_emit_flags & HEX_EMIT_FLAG_JS_PARITY) != 0u;
  bool primary_supported = (word_count <= kMaxParityWords);
  if (primary_supported) {
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (!is_runtime_arm64_word_supported(words[i], js_parity_mode)) {
        primary_supported = false;
        break;
      }
    }
  }

  HexArm64Decoded* decoded = nullptr;
  Arm64ParityCheckResult parity{};
  HexStatus st = HEX_OK;
  if (primary_supported) {
    decoded = g_scratch_arena.alloc<HexArm64Decoded>(word_count);
    if (!decoded) return HEX_ERR_OOM;
    st = hex_arm64_decode_batch(words, word_count, base_addr, decoded);
    if (st != HEX_OK) return st;
    parity = check_arm64_strict_parity(decoded, word_count, js_parity_mode);
    primary_supported = parity.supported;
  }

  auto fallback_to_specialized = [&](HexIrHandle& active_ir) -> HexStatus {
    if (active_ir != 0u) {
      hex::ir::default_store().release(active_ir);
      active_ir = 0u;
    }
    clear_last_output();
#if defined(HEX_HAS_DECOMP_PASSES)
    g_scratch_arena.restore(scratch_entry_mark);
    hex::decompiler::passes::set_ir_pipeline_scratch_arena(&g_scratch_arena);
    hex::decompiler::passes::set_general_scratch_arena(&g_scratch_arena);
    return try_specialized_arm64_passes(
        words, word_count, base_addr, func_name_utf8, func_name_len, effective_emit_flags);
#else
    (void)scratch_entry_mark;
    return HEX_ERR_UNSUPPORTED;
#endif
  };

  if (!primary_supported) {
    HexIrHandle no_ir = 0u;
    return fallback_to_specialized(no_ir);
  }

  // Stage 2: Basic block partitioning.
  uint8_t* is_leader = hex::arena_alloc_zeroed<uint8_t>(g_scratch_arena, word_count);
  uint32_t* insn_to_block = g_scratch_arena.alloc<uint32_t>(word_count);
  if (!is_leader || !insn_to_block) return HEX_ERR_OOM;

  is_leader[0] = 1u;
  const uint64_t code_bytes = static_cast<uint64_t>(word_count) * 4ULL;
  for (uint32_t i = 0u; i < word_count; ++i) {
    const HexArm64Decoded& d = decoded[i];
    if (d.has_target && (d.kind == HEX_ARM64_KIND_BRANCH || d.kind == HEX_ARM64_KIND_CONDBR)) {
      if (d.target >= base_addr && (d.target - base_addr) < code_bytes && ((d.target - base_addr) & 3ULL) == 0ULL) {
        const uint32_t target_idx = static_cast<uint32_t>((d.target - base_addr) / 4ULL);
        if (target_idx < word_count) is_leader[target_idx] = 1u;
      }
      if (i + 1u < word_count) is_leader[i + 1u] = 1u;
    } else if (d.kind == HEX_ARM64_KIND_RET) {
      if (i + 1u < word_count) is_leader[i + 1u] = 1u;
    }
  }

  uint32_t num_blocks = 0u;
  for (uint32_t i = 0u; i < word_count; ++i) {
    if (is_leader[i]) ++num_blocks;
    insn_to_block[i] = num_blocks - 1u;
  }

  uint64_t* block_addrs = g_scratch_arena.alloc<uint64_t>(num_blocks);
  if (!block_addrs) return HEX_ERR_OOM;
  {
    uint32_t cur_b = 0u;
    for (uint32_t i = 0u; i < word_count; ++i) {
      if (is_leader[i]) block_addrs[cur_b++] = decoded[i].pc;
    }
  }

  // Stage 3: Build Resident IR in IrStore.
  hex::ir::IrStore& store = hex::ir::default_store();
  HexIrHandle ir_handle = 0u;
  st = store.create(0u, &ir_handle);
  if (st != HEX_OK) return st;

  auto fail_cleanup = [&](HexStatus err) -> HexStatus {
    if (ir_handle != 0u) store.release(ir_handle);
    clear_last_output();
    return err;
  };

  for (uint32_t b = 0u; b < num_blocks; ++b) {
    st = store.add_block(ir_handle, nullptr);
    if (st != HEX_OK) return fail_cleanup(st);
  }

  hex::Vec<uint64_t> ir_inst_addrs(&g_scratch_arena);
  if (!ir_inst_addrs.reserve(static_cast<size_t>(word_count) * 3u)) {
    return fail_cleanup(HEX_ERR_OOM);
  }

  bool wrote_x0 = false;
  uint8_t ret_width = 0u;
  uint32_t next_temp_var = kTempVarBase;

  for (uint32_t i = 0u; i < word_count; ++i) {
    const uint32_t blk = insn_to_block[i];
    const hex::ir::IrFunction* fn_before = store.lookup(ir_handle);
    const size_t prev_count = fn_before ? fn_before->insts.size() : 0u;

    st = lift_arm64_insn(store, ir_handle, blk, decoded[i], next_temp_var, wrote_x0, ret_width);
    if (st != HEX_OK) return fail_cleanup(st);

    const hex::ir::IrFunction* fn_after = store.lookup(ir_handle);
    const size_t new_count = fn_after ? fn_after->insts.size() : prev_count;
    for (size_t k = prev_count; k < new_count; ++k) {
      if (!ir_inst_addrs.push_back(decoded[i].pc)) return fail_cleanup(HEX_ERR_OOM);
    }

    const bool at_block_end = (i + 1u == word_count) || (insn_to_block[i + 1u] != blk);
    if (at_block_end) {
      const HexArm64Decoded& d = decoded[i];
      if (d.kind == HEX_ARM64_KIND_BRANCH) {
        if (d.has_target && d.target >= base_addr && (d.target - base_addr) < code_bytes && ((d.target - base_addr) & 3ULL) == 0ULL) {
          const uint32_t t_idx = static_cast<uint32_t>((d.target - base_addr) / 4ULL);
          st = store.add_edge(ir_handle, blk, insn_to_block[t_idx]);
          if (st != HEX_OK) return fail_cleanup(st);
        }
      } else if (d.kind == HEX_ARM64_KIND_CONDBR) {
        if (d.has_target && d.target >= base_addr && (d.target - base_addr) < code_bytes && ((d.target - base_addr) & 3ULL) == 0ULL) {
          const uint32_t t_idx = static_cast<uint32_t>((d.target - base_addr) / 4ULL);
          st = store.add_edge(ir_handle, blk, insn_to_block[t_idx]);
          if (st != HEX_OK) return fail_cleanup(st);
        }
        if (i + 1u < word_count) {
          st = store.add_edge(ir_handle, blk, insn_to_block[i + 1u]);
          if (st != HEX_OK) return fail_cleanup(st);
        }
      } else if (d.kind != HEX_ARM64_KIND_RET) {
        if (i + 1u < word_count) {
          st = store.add_edge(ir_handle, blk, insn_to_block[i + 1u]);
          if (st != HEX_OK) return fail_cleanup(st);
        }
      }
    }
  }

  // Stage 4: CFG + Dominator Tree + Dominator Frontier + Cytron SSA.
  st = store.run_cfg_and_ssa(ir_handle);
  if (st != HEX_OK) return fail_cleanup(st);

  // Stage 5: Fixed-point SSA IR Optimization.
  uint32_t opt_changed = 0u;
  st = hex_decomp_optimize_ir(ir_handle, 16u, &opt_changed);
  if (st != HEX_OK && st != HEX_ERR_RESOURCE_LIMIT) return fail_cleanup(st);

  const hex::ir::IrFunction* fn = store.lookup(ir_handle);
  if (!fn || fn->header.block_count != num_blocks) {
    return fail_cleanup(HEX_ERR_INTERNAL);
  }
  if (js_parity_mode) {
    // Reject folded constants in [100..999] where c_emitter decimal vs JS hex would diverge.
    for (size_t idx = 0u; idx < fn->insts.size(); ++idx) {
      const hex::ir::IrInst& ins = fn->insts[idx];
      if (ins.op == HEX_IR_OP_CONST && !is_js_parity_imm_exact(ins.imm64_or_sym)) {
        return fallback_to_specialized(ir_handle);
      }
    }
  }

  // Stage 6: Natural Loop Analysis via loop_engine (uses cfg_engine internally).
  HexLoopResult loop_res{};
  st = hex_loop_analyze_arena(
      g_scratch_arena,
      num_blocks,
      fn->succ_off.data(),
      fn->succ_dst.empty() ? nullptr : fn->succ_dst.data(),
      static_cast<int32_t>(fn->header.entry_block),
      nullptr,
      nullptr,
      &loop_res);
  if (st != HEX_OK) return fail_cleanup(st);

  // Stage 7: Bridge Resident IR + LoopResult into CEmitFunctionView (on g_scratch_arena)
  // and emit C text + linemap into the physically isolated g_emit_arena.
  uint32_t entry_param_count = 0u;
  for (size_t v = 0u; v < fn->values.size(); ++v) {
    const hex::ir::IrValueDef& vd = fn->values[v];
    if (vd.kind == HEX_IR_VAL_ENTRY && vd.var_id < 8u && ((parity.rbw_arg_mask & (1u << vd.var_id)) != 0u)) {
      ++entry_param_count;
    }
  }

  const size_t total_emit_insts = fn->insts.size() + entry_param_count;
  CEmitInst* emit_insts = g_scratch_arena.alloc<CEmitInst>(total_emit_insts > 0u ? total_emit_insts : 1u);
  uint32_t* emit_block_off = g_scratch_arena.alloc<uint32_t>(num_blocks + 1u);
  uint32_t* loop_headers_u32 = loop_res.num_loops > 0u
      ? g_scratch_arena.alloc<uint32_t>(loop_res.num_loops)
      : nullptr;
  uint32_t* succ_dst_u32 = !fn->succ_dst.empty()
      ? g_scratch_arena.alloc<uint32_t>(fn->succ_dst.size())
      : nullptr;
  if (!emit_insts || !emit_block_off ||
      (loop_res.num_loops > 0u && !loop_headers_u32) ||
      (!fn->succ_dst.empty() && !succ_dst_u32)) {
    return fail_cleanup(HEX_ERR_OOM);
  }
  for (size_t e = 0u; e < fn->succ_dst.size(); ++e) {
    succ_dst_u32[e] = static_cast<uint32_t>(fn->succ_dst[e]);
  }
  for (uint32_t l = 0u; l < loop_res.num_loops; ++l) {
    loop_headers_u32[l] = static_cast<uint32_t>(loop_res.loop_header[l]);
  }

  uint32_t emit_cursor = 0u;
  for (uint32_t b = 0u; b < num_blocks; ++b) {
    emit_block_off[b] = emit_cursor;
    if (b == fn->header.entry_block) {
      for (size_t v = 0u; v < fn->values.size(); ++v) {
        const hex::ir::IrValueDef& vd = fn->values[v];
        if (vd.kind == HEX_IR_VAL_ENTRY && vd.var_id < 8u && ((parity.rbw_arg_mask & (1u << vd.var_id)) != 0u)) {
          CEmitInst pi{};
          pi.op = CEMIT_IR_PARAM;
          pi.flags = 0u;
          pi.width = 64u;
          pi.dst = vd.ssa_value_id;
          pi.src0 = CEMIT_IR_NO_VAL;
          pi.src1 = CEMIT_IR_NO_VAL;
          pi.src2 = CEMIT_IR_NO_VAL;
          pi.imm = vd.var_id;
          pi.addr = block_addrs[b];
          emit_insts[emit_cursor++] = pi;
        }
      }
    }

    const uint32_t ib = fn->block_inst_off[b];
    const uint32_t ie = fn->block_inst_off[b + 1u];
    for (uint32_t idx = ib; idx < ie; ++idx) {
      const uint32_t iid = fn->block_inst_ids[idx];
      const hex::ir::IrInst& ins = fn->insts[iid];
      const uint32_t ssa_dst = fn->inst_ssa_dst[iid];
      const uint32_t ssa_a0 = fn->inst_ssa_arg0[iid];
      const uint32_t ssa_a1 = fn->inst_ssa_arg1[iid];
      const uint32_t ssa_a2 = fn->inst_ssa_arg2[iid];
      const uint16_t width = (ins.flags & HEX_IR_FLAG_WIDTH32) ? 32u : 64u;
      const uint64_t va = (iid < ir_inst_addrs.size()) ? ir_inst_addrs[iid] : block_addrs[b];

      CEmitInst ei{};
      ei.width = width;
      ei.dst = (ssa_dst == hex::ir::kNone) ? CEMIT_IR_NO_VAL : ssa_dst;
      ei.src0 = (ssa_a0 == hex::ir::kNone) ? CEMIT_IR_NO_VAL : ssa_a0;
      ei.src1 = (ssa_a1 == hex::ir::kNone) ? CEMIT_IR_NO_VAL : ssa_a1;
      ei.src2 = (ssa_a2 == hex::ir::kNone) ? CEMIT_IR_NO_VAL : ssa_a2;
      ei.imm = ins.imm64_or_sym;
      ei.addr = va;

      switch (ins.op) {
        case HEX_IR_OP_NOP:
          ei.op = CEMIT_IR_NOP;
          ei.flags = CEMIT_IR_FLAG_DEAD;
          break;
        case HEX_IR_OP_CONST:
          ei.op = CEMIT_IR_CONST;
          ei.flags = 0u;
          break;
        case HEX_IR_OP_MOV:
          ei.op = CEMIT_IR_COPY;
          ei.flags = 0u;
          break;
        case HEX_IR_OP_BIN: {
          const uint16_t sub = static_cast<uint16_t>(ins.flags & HEX_IR_SUBOP_MASK);
          if (sub == HEX_IR_BIN_ASR || sub == HEX_IR_BIN_UREM) {
            return fallback_to_specialized(ir_handle);
          }
          ei.op = CEMIT_IR_BINOP;
          ei.flags = map_bin_subop(ins.flags);
          break;
        }
        case HEX_IR_OP_UN: {
          const uint16_t sub = static_cast<uint16_t>(ins.flags & HEX_IR_SUBOP_MASK);
          if (sub == HEX_IR_UN_SEXT32) {
            return fallback_to_specialized(ir_handle);
          }
          ei.op = CEMIT_IR_UNOP;
          ei.flags = map_un_subop(ins.flags);
          break;
        }
        case HEX_IR_OP_CMP:
          ei.op = CEMIT_IR_CMP;
          ei.flags = CEMIT_CMP_NE;
          break;
        case HEX_IR_OP_BR:
          ei.op = CEMIT_IR_BRANCH;
          ei.flags = 0u;
          break;
        case HEX_IR_OP_CBR:
          ei.op = CEMIT_IR_CONDBR;
          ei.flags = static_cast<uint8_t>(ins.flags & CEMIT_IR_FLAG_SUBOP_MASK);
          break;
        case HEX_IR_OP_RET:
          ei.op = CEMIT_IR_RET;
          ei.flags = 0u;
          break;
        default:
          ei.op = CEMIT_IR_NOP;
          ei.flags = CEMIT_IR_FLAG_DEAD;
          break;
      }
      emit_insts[emit_cursor++] = ei;
    }
  }
  emit_block_off[num_blocks] = emit_cursor;

  CEmitFunctionView view{};
  view.func_name = func_name_utf8;
  view.func_name_len = func_name_len;
  view.entry_va = base_addr;
  view.num_params = parity.inferred_param_count;
  view.ret_width = parity.ret_width;
  view.ret_is_signed = (parity.ret_width == 32u) ? 1u : 0u;
  view.num_blocks = num_blocks;
  view.entry_block = fn->header.entry_block;
  view.block_inst_off = emit_block_off;
  view.block_addr = block_addrs;
  view.insts = emit_insts;
  view.num_insts = emit_cursor;
  view.succ_off = fn->succ_off.data();
  view.succ_dst = succ_dst_u32;
  view.idom = loop_res.cfg.idom;
  view.ipdom = loop_res.cfg.pdom_idom;
  view.num_loops = loop_res.num_loops;
  view.loop_header = loop_headers_u32;
  view.loop_parent = loop_res.loop_parent;
  view.node_innermost_loop = loop_res.node_innermost_loop;

  // c_emitter runs against g_emit_arena (physically separate from g_scratch_arena).
  hex::decompiler::bind_arena(&g_emit_arena);
  const int32_t emit_rc = hex_decomp_emit_c_ex(&view, kMaxEmitBytes, effective_emit_flags);
  store.release(ir_handle);
  ir_handle = 0u;

  if (emit_rc != HEX_OK) {
    clear_last_output();
    return static_cast<HexStatus>(emit_rc);
  }

  return finish_arm64_decompile_output(
      hex_decomp_get_text_ptr(),
      hex_decomp_get_text_len(),
      hex_decomp_get_linemap_ptr(),
      hex_decomp_get_linemap_count(),
      HEX_DECOMP_LOSS_NONE,
      effective_emit_flags);
}

HEX_WASM_EXPORT("hex_engine_decompile_get_text_ptr")
const char* hex_engine_decompile_get_text_ptr(void) {
  return g_last_text;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_text_len")
uint32_t hex_engine_decompile_get_text_len(void) {
  return g_last_text_len;
}

HEX_WASM_EXPORT("hex_engine_decompile_was_user_ctx_applied")
uint32_t hex_engine_decompile_was_user_ctx_applied(void) {
  return g_last_user_ctx_applied ? 1u : 0u;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_linemap_ptr")
const HexLineMapEntry* hex_engine_decompile_get_linemap_ptr(void) {
  return g_last_linemap;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_linemap_count")
uint32_t hex_engine_decompile_get_linemap_count(void) {
  return g_last_linemap_count;
}

HEX_WASM_EXPORT("hex_engine_decompile_get_loss_flags")
uint32_t hex_engine_decompile_get_loss_flags(void) {
  return g_last_loss_flags;
}

HEX_WASM_EXPORT("hex_engine_decompile_set_rodata_slice")
void hex_engine_decompile_set_rodata_slice(
    uint32_t va_lo, uint32_t va_hi, const uint8_t* ptr, uint32_t len) {
#if defined(HEX_HAS_DECOMP_PASSES)
  const uint64_t va = static_cast<uint64_t>(va_lo) | (static_cast<uint64_t>(va_hi) << 32);
  hex::decompiler::passes::set_general_rodata_slice(va, ptr, len);
#else
  (void)va_lo;
  (void)va_hi;
  (void)ptr;
  (void)len;
#endif
}

HEX_WASM_EXPORT("hex_engine_decompile_clear_rodata_slice")
void hex_engine_decompile_clear_rodata_slice(void) {
#if defined(HEX_HAS_DECOMP_PASSES)
  hex::decompiler::passes::clear_general_rodata_slice();
#endif
}

HEX_WASM_EXPORT("hex_decomp_set_readable_mode")
void hex_decomp_set_readable_mode(uint32_t enabled) {
  g_readable_mode = enabled ? 1u : 0u;
}

HEX_WASM_EXPORT("hex_decomp_get_readable_mode")
uint32_t hex_decomp_get_readable_mode(void) {
  return g_readable_mode;
}

}  // extern "C"
