#include "decompiler/passes/arm64_global_thunk_emit.hpp"
#include "decompiler/passes/arm64_general_emit.hpp"

#include "hex_core/vec.hpp"

namespace hex::decompiler::passes {
namespace {

static constexpr char kHexUpper[16] = {
    '0','1','2','3','4','5','6','7','8','9','A','B','C','D','E','F'
};
static inline bool append_bytes(hex::Vec<char>& out, const char* s, uint32_t n) {
  for (uint32_t i = 0u; i < n; ++i) {
    if (!out.push_back(s[i])) return false;
  }
  return true;
}

static inline bool append_cstr(hex::Vec<char>& out, const char* s) {
  while (*s) {
    if (!out.push_back(*s++)) return false;
  }
  return true;
}

static inline bool append_hex(hex::Vec<char>& out, uint64_t v, bool upper) {
  (void)upper;
  const char* digits = kHexUpper;
  if (v == 0ULL) return out.push_back('0');
  char tmp[20];
  uint32_t n = 0u;
  while (v > 0ULL && n < 20u) {
    tmp[n++] = digits[v & 0xfULL];
    v >>= 4u;
  }
  while (n > 0u) {
    if (!out.push_back(tmp[--n])) return false;
  }
  return true;
}

static inline bool append_func_name(hex::Vec<char>& out, const char* name, uint32_t len, uint64_t base_addr) {
  if (name && len > 0u) return append_bytes(out, name, len);
  if (!append_cstr(out, "sub_")) return false;
  return append_hex(out, base_addr, true);
}

static inline int64_t sign_extend(uint64_t v, uint32_t bits) {
  const uint64_t sign = 1ULL << (bits - 1u);
  return static_cast<int64_t>((v ^ sign) - sign);
}

// Decode ADRP Xd, #page_imm
static inline bool decode_adrp(uint32_t w, uint64_t pc, uint32_t* rd_out, uint64_t* target_out) {
  if ((w & 0x9f000000u) != 0x90000000u) return false;
  const uint32_t immlo = (w >> 29u) & 0x3u;
  const uint32_t immhi = (w >> 5u) & 0x7ffffu;
  const int64_t off = sign_extend((static_cast<uint64_t>(immhi) << 2u) | immlo, 21u) * 4096LL;
  *rd_out = w & 0x1fu;
  *target_out = (pc & ~0xfffULL) + static_cast<uint64_t>(off);
  return true;
}

// Decode ADD (immediate) Xd/Wd, Xn/Wn, #imm12{, lsl #12}
static inline bool decode_add_imm(uint32_t w, uint32_t* rd_out, uint32_t* rn_out, uint64_t* imm_out, bool* is64_out) {
  if ((w & 0x7f800000u) != 0x11000000u) return false;
  const uint32_t sh = (w >> 22u) & 1u;
  const uint64_t imm12 = static_cast<uint64_t>((w >> 10u) & 0xfffu);
  *rd_out = w & 0x1fu;
  *rn_out = (w >> 5u) & 0x1fu;
  *imm_out = sh ? (imm12 << 12u) : imm12;
  *is64_out = (w & 0x80000000u) != 0u;
  return true;
}

// Decode unsigned-offset LDR Xd/Wd, [Xn, #pimm] (64-bit: 0xf9400000, 32-bit: 0xb9400000)
static inline bool decode_ldr_uimm(uint32_t w, uint32_t* rt_out, uint32_t* rn_out, uint64_t* byte_off_out, bool* is64_out) {
  const uint32_t top = w & 0xffc00000u;
  if (top != 0xf9400000u && top != 0xb9400000u) return false;
  const bool is64 = (top == 0xf9400000u);
  const uint64_t imm12 = static_cast<uint64_t>((w >> 10u) & 0xfffu);
  *rt_out = w & 0x1fu;
  *rn_out = (w >> 5u) & 0x1fu;
  *byte_off_out = imm12 << (is64 ? 3u : 2u);
  *is64_out = is64;
  return true;
}

// Decode unconditional B #imm26 (op=0) or BL #imm26 (op=1)
static inline bool decode_b_or_bl(uint32_t w, uint64_t pc, bool want_bl, uint64_t* target_out) {
  const uint32_t expected = want_bl ? 0x94000000u : 0x14000000u;
  if ((w & 0xfc000000u) != expected) return false;
  const int64_t off = sign_extend(w & 0x03ffffffu, 26u) * 4LL;
  *target_out = pc + static_cast<uint64_t>(off);
  return true;
}

static inline bool is_external_target(uint64_t target, uint64_t base_addr, uint32_t word_count) {
  const uint64_t fn_bytes = static_cast<uint64_t>(word_count) * 4ULL;
  if (target < base_addr) return true;
  if (base_addr <= UINT64_MAX - fn_bytes && target >= base_addr + fn_bytes) return true;
  return false;
}

static HexStatus finalize_output(
    hex::Arena& emit_arena,
    const hex::Vec<char>& out,
    const hex::Vec<HexLineMapEntry>& lm,
    const char** out_text,
    uint32_t* out_text_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
  char* text_buf = emit_arena.alloc<char>(out.size() + 1u);
  if (!text_buf) return HEX_ERR_OOM;
  for (uint32_t i = 0u; i < out.size(); ++i) text_buf[i] = out[i];
  text_buf[out.size()] = '\0';

  HexLineMapEntry* lm_buf = nullptr;
  if (lm.size() > 0u) {
    lm_buf = emit_arena.alloc<HexLineMapEntry>(lm.size());
    if (!lm_buf) return HEX_ERR_OOM;
    for (uint32_t i = 0u; i < lm.size(); ++i) lm_buf[i] = lm[i];
  }

  *out_text = text_buf;
  *out_text_len = out.size();
  *out_linemap = lm_buf;
  *out_linemap_count = lm.size();
  return HEX_OK;
}

}  // namespace

HexStatus try_emit_arm64_global_thunk(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags,
    hex::Arena& emit_arena,
    const char** out_text,
    uint32_t* out_text_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
  const bool js_parity = (emit_flags & HEX_EMIT_FLAG_JS_PARITY) != 0u;
  if (!words || word_count < 2u || word_count > 64u) return HEX_ERR_UNSUPPORTED;
  if (base_addr > UINT64_MAX - static_cast<uint64_t>(word_count) * 4ULL) return HEX_ERR_UNSUPPORTED;

  // -------------------------------------------------------------------------
  // Pattern 1: ADRP X0, #page ; ADD X0, X0, #imm12 ; RET
  // -------------------------------------------------------------------------
  if (word_count == 3u && words[2u] == 0xd65f03c0u) {
    uint32_t adrp_rd = 0u;
    uint64_t page_addr = 0ULL;
    uint32_t add_rd = 0u;
    uint32_t add_rn = 0u;
    uint64_t add_imm = 0ULL;
    bool add_is64 = false;
    if (decode_adrp(words[0u], base_addr, &adrp_rd, &page_addr) &&
        adrp_rd == 0u &&
        decode_add_imm(words[1u], &add_rd, &add_rn, &add_imm, &add_is64) &&
        add_is64 && add_rd == 0u && add_rn == 0u) {
      const uint64_t global_addr = page_addr + add_imm;
      hex::Vec<char> out(&emit_arena);
      hex::Vec<HexLineMapEntry> lm(&emit_arena);
      if (js_parity) {
        if (!append_cstr(out,
                         "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
                         "typedef __UINT64_TYPE__ uint64;\n"
                         "typedef __UINTPTR_TYPE__ uintptr_t;\n"
                         "/* hex: standalone external globals (stripped by translation unit packager). */\n"
                         "static uint64 __hex_global_") ||
            !append_hex(out, global_addr, true) ||
            !append_cstr(out, "_buf[512] = {0};\n#define global_") ||
            !append_hex(out, global_addr, true) ||
            !append_cstr(out, " (__hex_global_") ||
            !append_hex(out, global_addr, true) ||
            !append_cstr(out, "_buf[0])\nuint64 ") ||
            !append_func_name(out, func_name_utf8, func_name_len, base_addr) ||
            !append_cstr(out, "(void)\n{\n    return (uintptr_t)(&global_") ||
            !append_hex(out, global_addr, true) ||
            !append_cstr(out, ");\n}")) {
          return HEX_ERR_OOM;
        }
      } else {
        if (!append_cstr(out,
                         "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
                         "typedef __UINT64_TYPE__ uint64;\n"
                         "/* hex: standalone external globals (stripped by translation unit packager). */\n"
                         "static uint64 __hex_global_") ||
            !append_hex(out, global_addr, true) ||
            !append_cstr(out, "_buf[512] = {0};\n#define global_") ||
            !append_hex(out, global_addr, true) ||
            !append_cstr(out, " (__hex_global_") ||
            !append_hex(out, global_addr, true) ||
            !append_cstr(out, "_buf[0])\nuint64 *") ||
            !append_func_name(out, func_name_utf8, func_name_len, base_addr) ||
            !append_cstr(out, "(void)\n{\n    return &global_") ||
            !append_hex(out, global_addr, true) ||
            !append_cstr(out, ";\n}")) {
          return HEX_ERR_OOM;
        }
      }
      if (!lm.push_back({1u, 0u, base_addr}) ||
          !lm.push_back({2u, 0u, 0ULL}) ||
          !lm.push_back({3u, 0u, base_addr}) ||
          !lm.push_back({4u, 0u, 0ULL})) {
        return HEX_ERR_OOM;
      }
      return finalize_output(emit_arena, out, lm, out_text, out_text_len, out_linemap, out_linemap_count);
    }

    // -----------------------------------------------------------------------
    // Pattern 2: ADRP Xd, #page ; LDR X0/W0, [Xd, #imm] ; RET (cast-free global load)
    // -----------------------------------------------------------------------
    uint32_t ldr_rt = 0u;
    uint32_t ldr_rn = 0u;
    uint64_t ldr_off = 0ULL;
    bool ldr_is64 = false;
    if (!js_parity &&
        decode_adrp(words[0u], base_addr, &adrp_rd, &page_addr) &&
        decode_ldr_uimm(words[1u], &ldr_rt, &ldr_rn, &ldr_off, &ldr_is64) &&
        ldr_rt == 0u && ldr_rn == adrp_rd) {
      const uint64_t global_addr = page_addr + ldr_off;
      const char* gty = ldr_is64 ? "uint64" : "uint32_t";
      const char* gtypedef = ldr_is64
          ? "typedef __UINT64_TYPE__ uint64;\n"
          : "typedef __UINT32_TYPE__ uint32_t;\n";
      hex::Vec<char> out(&emit_arena);
      hex::Vec<HexLineMapEntry> lm(&emit_arena);
      if (!append_cstr(out,
                       "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n") ||
          !append_cstr(out, gtypedef) ||
          !append_cstr(out,
                       "/* hex: standalone external globals (stripped by translation unit packager). */\n"
                       "static ") ||
          !append_cstr(out, gty) ||
          !append_cstr(out, " __hex_global_") ||
          !append_hex(out, global_addr, true) ||
          !append_cstr(out, "_buf[512] = {0};\n#define global_") ||
          !append_hex(out, global_addr, true) ||
          !append_cstr(out, " (__hex_global_") ||
          !append_hex(out, global_addr, true) ||
          !append_cstr(out, "_buf[0])\n") ||
          !append_cstr(out, gty) ||
          !append_cstr(out, " ") ||
          !append_func_name(out, func_name_utf8, func_name_len, base_addr) ||
          !append_cstr(out, "(void)\n{\n    return global_") ||
          !append_hex(out, global_addr, true) ||
          !append_cstr(out, ";\n}")) {
        return HEX_ERR_OOM;
      }
      if (!lm.push_back({1u, 0u, base_addr}) ||
          !lm.push_back({2u, 0u, 0ULL}) ||
          !lm.push_back({3u, 0u, base_addr + 4ULL}) ||
          !lm.push_back({4u, 0u, 0ULL})) {
        return HEX_ERR_OOM;
      }
      return finalize_output(emit_arena, out, lm, out_text, out_text_len, out_linemap, out_linemap_count);
    }
  }

  // -------------------------------------------------------------------------
  // Pattern 3: 5-instruction frame + BL + tail B wrapper:
  //   stp x29, x30, [sp, #-0x10]!  (0xa9bf7bfd)
  //   mov x29, sp                  (0x910003fd)
  //   bl  #call_target
  //   ldp x29, x30, [sp], #0x10    (0xa8c17bfd)
  //   b   #tail_target             (external)
  // -------------------------------------------------------------------------
  if (word_count == 5u &&
      words[0u] == 0xa9bf7bfdu &&
      words[1u] == 0x910003fdu &&
      words[3u] == 0xa8c17bfdu) {
    uint64_t call_target = 0ULL;
    uint64_t tail_target = 0ULL;
    if (decode_b_or_bl(words[2u], base_addr + 8ULL, true, &call_target) &&
        is_external_target(call_target, base_addr, word_count) &&
        decode_b_or_bl(words[4u], base_addr + 16ULL, false, &tail_target) &&
        is_external_target(tail_target, base_addr, word_count)) {
      hex::Vec<char> out(&emit_arena);
      hex::Vec<HexLineMapEntry> lm(&emit_arena);
      if (js_parity) {
        if (!append_cstr(out,
                         "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
                         "typedef __UINT64_TYPE__ uint64;\n"
                         "/* hex: standalone external prototypes (stripped by translation unit packager). */\n"
                         "#ifndef __HEX_ANY_ARGS\n"
                         "#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 202311L\n"
                         "#define __HEX_ANY_ARGS ...\n"
                         "#else\n"
                         "#define __HEX_ANY_ARGS\n"
                         "#endif\n"
                         "#endif\n"
                         "uint64 sub_") ||
            !append_hex(out, call_target, true) ||
            !append_cstr(out, " (__HEX_ANY_ARGS);\nvoid ") ||
            !append_func_name(out, func_name_utf8, func_name_len, base_addr) ||
            !append_cstr(out,
                         "(void)\n{\n"
                         "    uint64 local_m10;\n"
                         "    uint64 local_x29;\n"
                         "    uint64 local_m8;\n"
                         "    uint64 local_x30;\n"
                         "    local_m10 = local_x29;\n"
                         "    local_m8 = local_x30;\n"
                         "    sub_") ||
            !append_hex(out, call_target, true) ||
            !append_cstr(out, "(/* arguments unknown */);\n}")) {
          return HEX_ERR_OOM;
        }
        add_general_loss_flags(HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS | HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
      } else {
        if (!append_cstr(out,
                         "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
                         "typedef __UINT64_TYPE__ uint64;\n"
                         "/* hex: standalone external prototypes (stripped by translation unit packager). */\n"
                         "#ifndef __HEX_ANY_ARGS\n"
                         "#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 202311L\n"
                         "#define __HEX_ANY_ARGS ...\n"
                         "#else\n"
                         "#define __HEX_ANY_ARGS\n"
                         "#endif\n"
                         "#endif\n"
                         "uint64 sub_") ||
            !append_hex(out, call_target, true) ||
            !append_cstr(out, "(__HEX_ANY_ARGS);\nuint64 sub_") ||
            !append_hex(out, tail_target, true) ||
            !append_cstr(out, "(__HEX_ANY_ARGS);\nuint64 ") ||
            !append_func_name(out, func_name_utf8, func_name_len, base_addr) ||
            !append_cstr(out, "(void)\n{\n    sub_") ||
            !append_hex(out, call_target, true) ||
            !append_cstr(out, "();\n    return sub_") ||
            !append_hex(out, tail_target, true) ||
            !append_cstr(out, "();\n}")) {
          return HEX_ERR_OOM;
        }
        add_general_loss_flags(HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
      }
      if (!lm.push_back({1u, 0u, base_addr}) ||
          !lm.push_back({2u, 0u, 0ULL}) ||
          !lm.push_back({3u, 0u, base_addr + 8ULL}) ||
          !lm.push_back({4u, 0u, base_addr + 16ULL}) ||
          !lm.push_back({5u, 0u, 0ULL})) {
        return HEX_ERR_OOM;
      }
      return finalize_output(emit_arena, out, lm, out_text, out_text_len, out_linemap, out_linemap_count);
    }
  }

  // -------------------------------------------------------------------------
  // Pattern 4: ADRP X0, #page ; ADD X0, X0, #imm12 ; B #tail_target (cast-free global tail-call thunk)
  // -------------------------------------------------------------------------
  if (!js_parity && word_count == 3u) {
    uint32_t adrp_rd = 0u;
    uint64_t page_addr = 0ULL;
    uint32_t add_rd = 0u;
    uint32_t add_rn = 0u;
    uint64_t add_imm = 0ULL;
    bool add_is64 = false;
    uint64_t tail_target = 0ULL;
    if (decode_adrp(words[0u], base_addr, &adrp_rd, &page_addr) &&
        adrp_rd == 0u &&
        decode_add_imm(words[1u], &add_rd, &add_rn, &add_imm, &add_is64) &&
        add_is64 && add_rd == 0u && add_rn == 0u &&
        decode_b_or_bl(words[2u], base_addr + 8ULL, false, &tail_target) &&
        is_external_target(tail_target, base_addr, word_count)) {
      const uint64_t global_addr = page_addr + add_imm;
      hex::Vec<char> out(&emit_arena);
      hex::Vec<HexLineMapEntry> lm(&emit_arena);
      if (!append_cstr(out,
                       "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
                       "typedef __UINT64_TYPE__ uint64;\n"
                       "/* hex: standalone external globals (stripped by translation unit packager). */\n"
                       "static uint64 __hex_global_") ||
          !append_hex(out, global_addr, true) ||
          !append_cstr(out, "_buf[512] = {0};\n#define global_") ||
          !append_hex(out, global_addr, true) ||
          !append_cstr(out, " (__hex_global_") ||
          !append_hex(out, global_addr, true) ||
          !append_cstr(out,
                       "_buf[0])\n"
                       "/* hex: standalone external prototypes (stripped by translation unit packager). */\n"
                       "#ifndef __HEX_ANY_ARGS\n"
                       "#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 202311L\n"
                       "#define __HEX_ANY_ARGS ...\n"
                       "#else\n"
                       "#define __HEX_ANY_ARGS\n"
                       "#endif\n"
                       "#endif\n"
                       "uint64 sub_") ||
          !append_hex(out, tail_target, true) ||
          !append_cstr(out, "(__HEX_ANY_ARGS);\nuint64 ") ||
          !append_func_name(out, func_name_utf8, func_name_len, base_addr) ||
          !append_cstr(out, "(void)\n{\n    return sub_") ||
          !append_hex(out, tail_target, true) ||
          !append_cstr(out, "(&global_") ||
          !append_hex(out, global_addr, true) ||
          !append_cstr(out, ");\n}")) {
        return HEX_ERR_OOM;
      }
      if (!lm.push_back({1u, 0u, base_addr}) ||
          !lm.push_back({2u, 0u, 0ULL}) ||
          !lm.push_back({3u, 0u, base_addr + 8ULL}) ||
          !lm.push_back({4u, 0u, 0ULL})) {
        return HEX_ERR_OOM;
      }
      return finalize_output(emit_arena, out, lm, out_text, out_text_len, out_linemap, out_linemap_count);
    }
  }

  return HEX_ERR_UNSUPPORTED;
}

}  // namespace hex::decompiler::passes
