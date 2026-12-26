#include "riscv64_decomp.hpp"

namespace {

constexpr uint32_t kMaxRv64Bytes = 4096u;
constexpr uint32_t kMaxRv64Insns = 256u;
constexpr uint32_t kMaxRv64TextCap = 64u * 1024u;
constexpr uint32_t kMaxRv64LineMapCap = 512u;

static const char* const kRv64RegNames[32] = {
    "zero", "ra", "sp", "gp", "tp", "t0", "t1", "t2",
    "s0",   "s1", "a0", "a1", "a2", "a3", "a4", "a5",
    "a6",   "a7", "s2", "s3", "s4", "s5", "s6", "s7",
    "s8",   "s9", "s10","s11","t3", "t4", "t5", "t6",
};

struct Rv64Output {
  char text[kMaxRv64TextCap];
  uint32_t text_len;
  HexLineMapEntry linemap[kMaxRv64LineMapCap];
  uint32_t linemap_count;

  void clear() {
    text[0] = '\0';
    text_len = 0u;
    linemap_count = 0u;
  }

  void record_linemap(uint64_t pc, uint32_t line_no) {
    if (linemap_count >= kMaxRv64LineMapCap) return;
    HexLineMapEntry& e = linemap[linemap_count++];
    e.line_no = line_no;
    e.block_id = 0u;
    e.addr = pc;
  }
};

// The C getters share the last result until the next RV64 call, including
// a failed call. Keep the backing buffers off the stack and out of ARM arenas.
Rv64Output& last_output() {
  static constinit Rv64Output result{};
  return result;
}

bool streq(const char* a, const char* b) {
  while (*a != '\0' && *b != '\0') {
    if (*a != *b) return false;
    ++a;
    ++b;
  }
  return *a == *b;
}

struct RvTextBuf {
  char* data;
  uint32_t cap;
  uint32_t len;
  uint32_t line_no;
  bool overflow;

  void put_ch(char c) {
    if (overflow) return;
    if (len + 1u >= cap) {
      overflow = true;
      return;
    }
    data[len++] = c;
    data[len] = '\0';
    if (c == '\n') ++line_no;
  }

  void put_str(const char* s) {
    if (s == nullptr) return;
    while (*s != '\0') put_ch(*s++);
  }

  void put_i64(int64_t v) {
    if (v == INT64_MIN) {
      put_str("(-9223372036854775807LL - 1)");
      return;
    }
    if (v < 0) {
      put_ch('-');
      v = -v;
    }
    char tmp[24];
    uint32_t n = 0u;
    uint64_t u = static_cast<uint64_t>(v);
    do {
      tmp[n++] = static_cast<char>('0' + (u % 10u));
      u /= 10u;
    } while (u != 0u && n < sizeof(tmp));
    while (n > 0u) put_ch(tmp[--n]);
  }

  void put_reg(uint8_t r) {
    if (r == 0u) {
      put_str("0ULL");
    } else if (r < 32u) {
      put_str(kRv64RegNames[r]);
    } else {
      put_str("0ULL");
    }
  }

  void put_u64_hex(uint64_t v) {
    static const char kHex[] = "0123456789ABCDEF";
    put_str("0x");
    bool started = false;
    for (int shift = 60; shift >= 0; shift -= 4) {
      const uint8_t nib = static_cast<uint8_t>((v >> shift) & 0xfu);
      if (nib != 0u || started || shift == 0) {
        started = true;
        put_ch(kHex[nib]);
      }
    }
  }
};

bool is_supported_rv64_leaf_insn(const HexRiscv64Decoded& d) {
  if (d.valid == 0u) return false;
  if (d.is_ret != 0u) return true;
  const char* m = d.mn;
  // Straight-line RV64I / RV64M / RVC integer instructions only.
  return streq(m, "lui") ||
         streq(m, "addi") || streq(m, "addiw") ||
         streq(m, "andi") || streq(m, "ori") || streq(m, "xori") ||
         streq(m, "slti") || streq(m, "sltiu") ||
         streq(m, "slli") || streq(m, "srli") || streq(m, "srai") ||
         streq(m, "slliw") || streq(m, "srliw") || streq(m, "sraiw") ||
         streq(m, "add") || streq(m, "sub") ||
         streq(m, "and") || streq(m, "or") || streq(m, "xor") ||
         streq(m, "sll") || streq(m, "srl") || streq(m, "sra") ||
         streq(m, "slt") || streq(m, "sltu") ||
         streq(m, "addw") || streq(m, "subw") ||
         streq(m, "sllw") || streq(m, "srlw") || streq(m, "sraw") ||
         streq(m, "mul") || streq(m, "mulw") ||
         streq(m, "div") || streq(m, "divu") || streq(m, "rem") || streq(m, "remu") ||
         streq(m, "divw") || streq(m, "divuw") || streq(m, "remw") || streq(m, "remuw") ||
         streq(m, "c.nop") || streq(m, "c.li") || streq(m, "c.mv") ||
         streq(m, "c.addi") || streq(m, "c.addiw") || streq(m, "c.andi") ||
         streq(m, "c.slli") || streq(m, "c.srli") || streq(m, "c.srai") ||
         streq(m, "c.add") || streq(m, "c.sub") ||
         streq(m, "c.xor") || streq(m, "c.or") || streq(m, "c.and") ||
         streq(m, "c.addw") || streq(m, "c.subw");
}

void mark_reg(uint32_t& mask, uint8_t r) {
  if (r > 0u && r < 32u) mask |= (1u << r);
}

void emit_rv64_insn(RvTextBuf& tb, const HexRiscv64Decoded& d) {
  const char* m = d.mn;
  if (d.is_ret != 0u) {
    tb.put_str("    return a0;\n");
    return;
  }
  if (streq(m, "c.nop")) {
    tb.put_str("    /* nop */\n");
    return;
  }
  if (d.rd == 0u || d.rd >= 32u) {
    tb.put_str("    /* write to x0 discarded */\n");
    return;
  }
  tb.put_str("    ");
  tb.put_reg(d.rd);
  tb.put_str(" = ");

  if (streq(m, "lui") || streq(m, "c.li")) {
    tb.put_str("(uint64_t)(");
    tb.put_i64(d.imm);
    tb.put_str("LL);\n");
    return;
  }
  if (streq(m, "c.mv")) {
    tb.put_reg(d.rs2);
    tb.put_str(";\n");
    return;
  }
  if (streq(m, "addi") || streq(m, "c.addi")) {
    if (d.rs1 == 0u) {
      tb.put_str("(uint64_t)(");
      tb.put_i64(d.imm);
      tb.put_str("LL);\n");
    } else if (d.imm == 0) {
      tb.put_reg(d.rs1);
      tb.put_str(";\n");
    } else {
      tb.put_reg(d.rs1);
      tb.put_str(" + (uint64_t)(");
      tb.put_i64(d.imm);
      tb.put_str("LL);\n");
    }
    return;
  }
  if (streq(m, "addiw") || streq(m, "c.addiw")) {
    tb.put_str("(uint64_t)(int64_t)(int32_t)((uint32_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" + (uint32_t)(");
    tb.put_i64(d.imm);
    tb.put_str("LL));\n");
    return;
  }
  if (streq(m, "andi") || streq(m, "c.andi")) {
    tb.put_reg(d.rs1);
    tb.put_str(" & (uint64_t)(");
    tb.put_i64(d.imm);
    tb.put_str("LL);\n");
    return;
  }
  if (streq(m, "ori")) {
    tb.put_reg(d.rs1);
    tb.put_str(" | (uint64_t)(");
    tb.put_i64(d.imm);
    tb.put_str("LL);\n");
    return;
  }
  if (streq(m, "xori")) {
    tb.put_reg(d.rs1);
    tb.put_str(" ^ (uint64_t)(");
    tb.put_i64(d.imm);
    tb.put_str("LL);\n");
    return;
  }
  if (streq(m, "slti")) {
    tb.put_str("((int64_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" < (int64_t)(");
    tb.put_i64(d.imm);
    tb.put_str("LL)) ? 1ULL : 0ULL;\n");
    return;
  }
  if (streq(m, "sltiu")) {
    tb.put_str("(");
    tb.put_reg(d.rs1);
    tb.put_str(" < (uint64_t)(");
    tb.put_i64(d.imm);
    tb.put_str("LL)) ? 1ULL : 0ULL;\n");
    return;
  }
  if (streq(m, "slli") || streq(m, "c.slli")) {
    tb.put_reg(d.rs1);
    tb.put_str(" << ");
    tb.put_i64(d.imm & 63);
    tb.put_str("u;\n");
    return;
  }
  if (streq(m, "srli") || streq(m, "c.srli")) {
    tb.put_reg(d.rs1);
    tb.put_str(" >> ");
    tb.put_i64(d.imm & 63);
    tb.put_str("u;\n");
    return;
  }
  if (streq(m, "srai") || streq(m, "c.srai")) {
    tb.put_str("(uint64_t)((int64_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" >> ");
    tb.put_i64(d.imm & 63);
    tb.put_str("u);\n");
    return;
  }
  if (streq(m, "slliw")) {
    tb.put_str("(uint64_t)(int64_t)(int32_t)((uint32_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" << ");
    tb.put_i64(d.imm & 31);
    tb.put_str("u);\n");
    return;
  }
  if (streq(m, "srliw")) {
    tb.put_str("(uint64_t)(int64_t)(int32_t)((uint32_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" >> ");
    tb.put_i64(d.imm & 31);
    tb.put_str("u);\n");
    return;
  }
  if (streq(m, "sraiw")) {
    tb.put_str("(uint64_t)(int64_t)((int32_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" >> ");
    tb.put_i64(d.imm & 31);
    tb.put_str("u);\n");
    return;
  }

  // Binary 64-bit OP / RVC ops
  const char* binop = nullptr;
  if (streq(m, "add") || streq(m, "c.add")) binop = " + ";
  else if (streq(m, "sub") || streq(m, "c.sub")) binop = " - ";
  else if (streq(m, "and") || streq(m, "c.and")) binop = " & ";
  else if (streq(m, "or") || streq(m, "c.or")) binop = " | ";
  else if (streq(m, "xor") || streq(m, "c.xor")) binop = " ^ ";
  else if (streq(m, "mul")) binop = " * ";
  if (binop != nullptr) {
    tb.put_reg(d.rs1);
    tb.put_str(binop);
    tb.put_reg(d.rs2);
    tb.put_str(";\n");
    return;
  }
  if (streq(m, "sll")) {
    tb.put_reg(d.rs1);
    tb.put_str(" << (");
    tb.put_reg(d.rs2);
    tb.put_str(" & 63u);\n");
    return;
  }
  if (streq(m, "srl")) {
    tb.put_reg(d.rs1);
    tb.put_str(" >> (");
    tb.put_reg(d.rs2);
    tb.put_str(" & 63u);\n");
    return;
  }
  if (streq(m, "sra")) {
    tb.put_str("(uint64_t)((int64_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" >> (");
    tb.put_reg(d.rs2);
    tb.put_str(" & 63u));\n");
    return;
  }
  if (streq(m, "slt")) {
    tb.put_str("((int64_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" < (int64_t)");
    tb.put_reg(d.rs2);
    tb.put_str(") ? 1ULL : 0ULL;\n");
    return;
  }
  if (streq(m, "sltu")) {
    tb.put_str("(");
    tb.put_reg(d.rs1);
    tb.put_str(" < ");
    tb.put_reg(d.rs2);
    tb.put_str(") ? 1ULL : 0ULL;\n");
    return;
  }

  // Binary 32-bit OP_32 / RVC *w ops (sign-extended to 64 bits per RV64 spec)
  const char* binop32 = nullptr;
  if (streq(m, "addw") || streq(m, "c.addw")) binop32 = " + ";
  else if (streq(m, "subw") || streq(m, "c.subw")) binop32 = " - ";
  else if (streq(m, "mulw")) binop32 = " * ";
  if (binop32 != nullptr) {
    tb.put_str("(uint64_t)(int64_t)(int32_t)((uint32_t)");
    tb.put_reg(d.rs1);
    tb.put_str(binop32);
    tb.put_str("(uint32_t)");
    tb.put_reg(d.rs2);
    tb.put_str(");\n");
    return;
  }
  if (streq(m, "sllw")) {
    tb.put_str("(uint64_t)(int64_t)(int32_t)((uint32_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" << (");
    tb.put_reg(d.rs2);
    tb.put_str(" & 31u));\n");
    return;
  }
  if (streq(m, "srlw")) {
    tb.put_str("(uint64_t)(int64_t)(int32_t)((uint32_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" >> (");
    tb.put_reg(d.rs2);
    tb.put_str(" & 31u));\n");
    return;
  }
  if (streq(m, "sraw")) {
    tb.put_str("(uint64_t)(int64_t)((int32_t)");
    tb.put_reg(d.rs1);
    tb.put_str(" >> (");
    tb.put_reg(d.rs2);
    tb.put_str(" & 31u));\n");
    return;
  }

  // RV64M div/rem with explicit ISA-defined divide-by-zero & INT_MIN/-1 semantics
  if (streq(m, "divu")) {
    tb.put_str("("); tb.put_reg(d.rs2); tb.put_str(" == 0ULL) ? ~0ULL : (");
    tb.put_reg(d.rs1); tb.put_str(" / "); tb.put_reg(d.rs2); tb.put_str(");\n");
    return;
  }
  if (streq(m, "remu")) {
    tb.put_str("("); tb.put_reg(d.rs2); tb.put_str(" == 0ULL) ? ");
    tb.put_reg(d.rs1); tb.put_str(" : (");
    tb.put_reg(d.rs1); tb.put_str(" % "); tb.put_reg(d.rs2); tb.put_str(");\n");
    return;
  }
  if (streq(m, "div")) {
    tb.put_str("("); tb.put_reg(d.rs2); tb.put_str(" == 0ULL) ? ~0ULL : ((int64_t)");
    tb.put_reg(d.rs1); tb.put_str(" == (-9223372036854775807LL - 1) && (int64_t)");
    tb.put_reg(d.rs2); tb.put_str(" == -1LL) ? "); tb.put_reg(d.rs1);
    tb.put_str(" : (uint64_t)((int64_t)"); tb.put_reg(d.rs1);
    tb.put_str(" / (int64_t)"); tb.put_reg(d.rs2); tb.put_str(");\n");
    return;
  }
  if (streq(m, "rem")) {
    tb.put_str("("); tb.put_reg(d.rs2); tb.put_str(" == 0ULL) ? ");
    tb.put_reg(d.rs1); tb.put_str(" : ((int64_t)");
    tb.put_reg(d.rs1); tb.put_str(" == (-9223372036854775807LL - 1) && (int64_t)");
    tb.put_reg(d.rs2); tb.put_str(" == -1LL) ? 0ULL : (uint64_t)((int64_t)");
    tb.put_reg(d.rs1); tb.put_str(" % (int64_t)"); tb.put_reg(d.rs2); tb.put_str(");\n");
    return;
  }
  if (streq(m, "divuw")) {
    tb.put_str("((uint32_t)"); tb.put_reg(d.rs2);
    tb.put_str(" == 0u) ? ~0ULL : (uint64_t)(int64_t)(int32_t)((uint32_t)");
    tb.put_reg(d.rs1); tb.put_str(" / (uint32_t)"); tb.put_reg(d.rs2); tb.put_str(");\n");
    return;
  }
  if (streq(m, "remuw")) {
    tb.put_str("((uint32_t)"); tb.put_reg(d.rs2);
    tb.put_str(" == 0u) ? (uint64_t)(int64_t)(int32_t)(uint32_t)"); tb.put_reg(d.rs1);
    tb.put_str(" : (uint64_t)(int64_t)(int32_t)((uint32_t)");
    tb.put_reg(d.rs1); tb.put_str(" % (uint32_t)"); tb.put_reg(d.rs2); tb.put_str(");\n");
    return;
  }
  if (streq(m, "divw")) {
    tb.put_str("((int32_t)"); tb.put_reg(d.rs2);
    tb.put_str(" == 0) ? ~0ULL : ((int32_t)");
    tb.put_reg(d.rs1); tb.put_str(" == (-2147483647 - 1) && (int32_t)");
    tb.put_reg(d.rs2); tb.put_str(" == -1) ? (uint64_t)(int64_t)(int32_t)");
    tb.put_reg(d.rs1); tb.put_str(" : (uint64_t)(int64_t)((int32_t)");
    tb.put_reg(d.rs1); tb.put_str(" / (int32_t)"); tb.put_reg(d.rs2); tb.put_str(");\n");
    return;
  }
  if (streq(m, "remw")) {
    tb.put_str("((int32_t)"); tb.put_reg(d.rs2);
    tb.put_str(" == 0) ? (uint64_t)(int64_t)(int32_t)"); tb.put_reg(d.rs1);
    tb.put_str(" : ((int32_t)"); tb.put_reg(d.rs1);
    tb.put_str(" == (-2147483647 - 1) && (int32_t)"); tb.put_reg(d.rs2);
    tb.put_str(" == -1) ? 0ULL : (uint64_t)(int64_t)((int32_t)");
    tb.put_reg(d.rs1); tb.put_str(" % (int32_t)"); tb.put_reg(d.rs2); tb.put_str(");\n");
    return;
  }
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_engine_decompile_riscv64")
HexStatus hex_engine_decompile_riscv64(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t abi_id) {
  auto& output = last_output();
  output.clear();

  if (bytes == nullptr || byte_len == 0u) return HEX_ERR_INVALID_ARG;
  if (func_name_len > 0u && func_name_utf8 == nullptr) return HEX_ERR_INVALID_ARG;
  if (abi_id != HEX_RISCV64_ABI_LP64 && abi_id != HEX_RISCV64_ABI_LP64D) {
    return HEX_ERR_INVALID_ARG;
  }
  if (byte_len > kMaxRv64Bytes) return HEX_ERR_UNSUPPORTED;

  HexRiscv64Decoded insns[kMaxRv64Insns];
  uint32_t count = 0u;
  uint32_t off = 0u;
  uint32_t used_regs = 0u;
  uint32_t defined_regs = 0u;
  uint32_t live_in_regs = 0u;

  while (off < byte_len) {
    if (count >= kMaxRv64Insns) return HEX_ERR_UNSUPPORTED;
    HexRiscv64Decoded& d = insns[count];
    const uint32_t ilen = hex_riscv64_decode_one(
        bytes + off, byte_len - off, base_addr + static_cast<uint64_t>(off), &d);
    if (ilen == 0u || d.valid == 0u || ilen > byte_len - off) {
      return HEX_ERR_UNSUPPORTED;
    }
    if (!is_supported_rv64_leaf_insn(d)) {
      return HEX_ERR_UNSUPPORTED;
    }
    if (d.is_ret != 0u && off + ilen < byte_len) {
      return HEX_ERR_UNSUPPORTED;
    }
    if (d.is_ret == 0u) {
      // Mark reads before writes so live-in captures read-before-write inputs.
      if (d.rs1 != 0xffu) {
        if (d.rs1 > 0u && d.rs1 < 32u && (defined_regs & (1u << d.rs1)) == 0u) {
          mark_reg(live_in_regs, d.rs1);
        }
        mark_reg(used_regs, d.rs1);
      }
      if (d.rs2 != 0xffu) {
        if (d.rs2 > 0u && d.rs2 < 32u && (defined_regs & (1u << d.rs2)) == 0u) {
          mark_reg(live_in_regs, d.rs2);
        }
        mark_reg(used_regs, d.rs2);
      }
      if (d.rd != 0xffu) {
        mark_reg(defined_regs, d.rd);
        mark_reg(used_regs, d.rd);
      }
    }
    off += ilen;
    ++count;
  }

  if (count == 0u || insns[count - 1u].is_ret == 0u) {
    return HEX_ERR_UNSUPPORTED;
  }
  // If ra (x1) was clobbered before the trailing ret, the indirect jump does not
  // necessarily return to the caller; fail closed instead of emitting `return a0;`.
  if ((defined_regs & (1u << 1)) != 0u) {
    output.clear();
    return HEX_ERR_UNSUPPORTED;
  }

  // Always expose a0 as return carrier. If a0 was never defined before `ret`,
  // the trailing `return a0;` reads the caller's incoming a0, so treat it as live-in.
  if ((defined_regs & (1u << 10)) == 0u) {
    live_in_regs |= (1u << 10);
  }
  used_regs |= (1u << 10);

  RvTextBuf tb{output.text, sizeof(output.text), 0u, 1u, false};
  tb.put_str("uint64_t ");
  if (func_name_utf8 != nullptr && func_name_len > 0u) {
    char sanitized[130];
    uint32_t slen = 0u;
    const char c0 = func_name_utf8[0];
    if (c0 >= '0' && c0 <= '9') sanitized[slen++] = '_';
    for (uint32_t i = 0u; i < func_name_len && i < 128u; ++i) {
      const char c = func_name_utf8[i];
      const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                      (c >= '0' && c <= '9') || c == '_';
      sanitized[slen++] = ok ? c : '_';
    }
    sanitized[slen] = '\0';
    static const char* const kCKeywords[] = {
        "auto","break","case","char","const","continue","default","do",
        "double","else","enum","extern","float","for","goto","if","inline",
        "int","long","register","restrict","return","short","signed","sizeof",
        "static","struct","switch","typedef","union","unsigned","void",
        "volatile","while",
        // REG-RV64-RESERVED-NAME: C11 keywords, and the typedefs that this
        // output uses (`uint64_t uint64_t(uint64_t a0)` does not compile).
        "_Alignas","_Alignof","_Atomic","_Bool","_Complex","_Generic",
        "_Imaginary","_Noreturn","_Static_assert","_Thread_local",
        "int32_t","int64_t","uint32_t","uint64_t",
    };
    bool is_kw = false;
    for (const char* kw : kCKeywords) {
      uint32_t k = 0u;
      while (kw[k] != '\0' && k < slen && sanitized[k] == kw[k]) ++k;
      if (kw[k] == '\0' && k == slen) { is_kw = true; break; }
    }
    if (is_kw) tb.put_str("fn_");
    tb.put_str(sanitized);
  } else {
    tb.put_str("sub_");
    tb.put_u64_hex(base_addr);
  }
  tb.put_str("(");
  uint32_t max_arg = 0u;
  for (uint32_t r = 10u; r <= 17u; ++r) {
    if ((live_in_regs & (1u << r)) != 0u) max_arg = r - 9u;
  }
  if (max_arg == 0u) {
    tb.put_str("void");
  } else {
    for (uint32_t i = 0u; i < max_arg; ++i) {
      if (i > 0u) tb.put_str(", ");
      tb.put_str("uint64_t ");
      tb.put_str(kRv64RegNames[10u + i]);
    }
  }
  tb.put_str(") {\n");

  // Fail closed when any non-parameter register (e.g., ra/sp/gp/tp/s0-s11/t0-t6)
  // is live-in rather than silently zero-initializing it to 0ULL.
  constexpr uint32_t kParamRegMask = 0x0003fc00u;  // a0 (x10) .. a7 (x17)
  if ((live_in_regs & ~kParamRegMask) != 0u) {
    output.clear();
    return HEX_ERR_UNSUPPORTED;
  }

  // Declare any non-parameter used registers (defined before any read).
  for (uint32_t r = 1u; r < 32u; ++r) {
    if (r >= 10u && r < 10u + max_arg) continue;
    if ((used_regs & (1u << r)) != 0u) {
      tb.put_str("    uint64_t ");
      tb.put_str(kRv64RegNames[r]);
      tb.put_str(" = 0ULL;\n");
    }
  }

  for (uint32_t i = 0u; i < count; ++i) {
    output.record_linemap(insns[i].pc, tb.line_no);
    emit_rv64_insn(tb, insns[i]);
  }
  tb.put_str("}\n");

  if (tb.overflow || tb.len == 0u) {
    output.clear();
    return HEX_ERR_OOM;
  }
  output.text_len = tb.len;
  return HEX_OK;
}

HEX_WASM_EXPORT("hex_riscv64_decomp_get_text_ptr")
const char* hex_riscv64_decomp_get_text_ptr(void) {
  const auto& output = last_output();
  return output.text_len > 0u ? output.text : nullptr;
}

HEX_WASM_EXPORT("hex_riscv64_decomp_get_text_len")
uint32_t hex_riscv64_decomp_get_text_len(void) {
  return last_output().text_len;
}

HEX_WASM_EXPORT("hex_riscv64_decomp_get_linemap_ptr")
const HexLineMapEntry* hex_riscv64_decomp_get_linemap_ptr(void) {
  const auto& output = last_output();
  return output.linemap_count > 0u ? output.linemap : nullptr;
}

HEX_WASM_EXPORT("hex_riscv64_decomp_get_linemap_count")
uint32_t hex_riscv64_decomp_get_linemap_count(void) {
  return last_output().linemap_count;
}

}  // extern "C"
