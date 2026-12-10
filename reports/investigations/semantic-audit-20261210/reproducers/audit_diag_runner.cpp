// Independent Audit Diagnostic Decompiler Runner (isolated to /tmp/hex-ida-audit)
// Protocol (stdin, TSV):
//   <idx>\t<base_hex>\t<name>\t<flags_int>\t<abi_mode>\t<mode>\t<w0,w1,...>
//   abi_mode: darwin | aapcs64 | swift
//   mode: prod | diag | both
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

#include "engine_runtime.hpp"
#include "decompiler/ir/ir_decompile.hpp"

extern "C" {
uint32_t hex_engine_decompile_get_loss_flags(void);
uint32_t hex_engine_decompile_get_emitter_id(void);
}

namespace {

void write_json_str(const char* ptr, size_t len) {
  std::putchar('"');
  for (size_t i = 0; i < len; ++i) {
    const unsigned char c = static_cast<unsigned char>(ptr[i]);
    switch (c) {
      case '"': std::fputs("\\\"", stdout); break;
      case '\\': std::fputs("\\\\", stdout); break;
      case '\b': std::fputs("\\b", stdout); break;
      case '\f': std::fputs("\\f", stdout); break;
      case '\n': std::fputs("\\n", stdout); break;
      case '\r': std::fputs("\\r", stdout); break;
      case '\t': std::fputs("\\t", stdout); break;
      default:
        if (c < 0x20u) std::printf("\\u%04x", static_cast<unsigned>(c));
        else std::putchar(static_cast<int>(c));
        break;
    }
  }
  std::putchar('"');
}

}  // namespace

int main() {
  if (hex_engine_init() != HEX_OK) {
    std::fprintf(stderr, "hex_engine_init failed\n");
    return 1;
  }

  std::ios::sync_with_stdio(false);
  std::cin.tie(nullptr);

  // Separate arenas for diag mode matching engine defaults (8MB emit, 16MB scratch)
  std::vector<uint8_t> diag_emit_buf(8u * 1024u * 1024u);
  std::vector<uint8_t> diag_scratch_buf(16u * 1024u * 1024u);

  std::string line;
  std::vector<uint32_t> words;
  words.reserve(8192);

  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    std::vector<std::string> cols;
    size_t pos = 0;
    while (true) {
      size_t tab = line.find('\t', pos);
      if (tab == std::string::npos) {
        cols.push_back(line.substr(pos));
        break;
      }
      cols.push_back(line.substr(pos, tab - pos));
      pos = tab + 1;
    }
    if (cols.size() < 7) continue;

    const std::string& id = cols[0];
    const uint64_t base = std::strtoull(cols[1].c_str(), nullptr, 0);
    const std::string& name = cols[2];
    const uint32_t flags = static_cast<uint32_t>(std::strtoul(cols[3].c_str(), nullptr, 0));
    const std::string& abi_mode = cols[4];
    const std::string& mode = cols[5];
    const std::string& wcsv = cols[6];

    words.clear();
    const char* p = wcsv.c_str();
    while (*p != '\0') {
      char* end = nullptr;
      const unsigned long w = std::strtoul(p, &end, 16);
      if (end == p) break;
      words.push_back(static_cast<uint32_t>(w));
      p = end;
      if (*p == ',') ++p;
    }

    int prod_status = -1;
    int32_t prod_tier = -1;
    uint32_t prod_loss = 0;
    uint32_t prod_emitter = 0;
    long long prod_us = 0;
    std::string prod_text;

    if (mode == "prod" || mode == "both") {
      hex_engine_scratch_reset();
      auto t0 = std::chrono::steady_clock::now();
      HexStatus st = hex_engine_decompile_arm64(
          words.data(), static_cast<uint32_t>(words.size()),
          base, name.c_str(), static_cast<uint32_t>(name.size()), flags);
      auto t1 = std::chrono::steady_clock::now();
      prod_us = std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count();
      prod_status = static_cast<int>(st);
      prod_tier = hex_engine_decompile_last_tier();
      prod_loss = hex_engine_decompile_get_loss_flags();
      prod_emitter = hex_engine_decompile_get_emitter_id();
      if (st == HEX_OK) {
        const char* ptr = hex_engine_decompile_get_text_ptr();
        const uint32_t len = hex_engine_decompile_get_text_len();
        if (ptr && len) prod_text.assign(ptr, len);
      }
    }

    int diag_status = -1;
    int diag_stage = -1;
    uint32_t diag_loss = 0;
    hex::decompiler::ir::IrCValidateResult val{};
    uint32_t goto_cnt = 0, cast_cnt = 0, partial_calls = 0, guessed_calls = 0, unk_types = 0;
    size_t emit_used = 0, scratch_used = 0;
    long long diag_us = 0;
    std::string diag_text;

    if (mode == "diag" || mode == "both") {
      hex::Arena emit_arena;
      emit_arena.init_fixed(diag_emit_buf.data(), diag_emit_buf.size());
      hex::Arena scratch_arena;
      scratch_arena.init_fixed(diag_scratch_buf.data(), diag_scratch_buf.size());
      hex::decompiler::ir::IrV2Inputs in{};
      in.words = words.data();
      in.word_count = static_cast<uint32_t>(words.size());
      in.base_addr = base;
      in.name = name.c_str();
      in.name_len = static_cast<uint32_t>(name.size());
      if (abi_mode == "aapcs64") {
        in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
      } else {
        in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
      }
      in.swift_abi = (abi_mode == "swift");
      in.output_intent = (flags & HEX_EMIT_FLAG_RECOMPILE_C)
          ? hex::decompiler::ir::IrV2OutputIntent::Recompile
          : hex::decompiler::ir::IrV2OutputIntent::Display;
      in.emit_unk_extern_decls = (flags & HEX_EMIT_FLAG_RECOMPILE_C) != 0;

      hex::decompiler::ir::IrV2Result res{};
      auto t0 = std::chrono::steady_clock::now();
      HexStatus st = hex::decompiler::ir::decompile_arm64_ir_v2(emit_arena, scratch_arena, in, &res);
      auto t1 = std::chrono::steady_clock::now();
      diag_us = std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count();
      diag_status = static_cast<int>(st);
      diag_stage = static_cast<int>(res.failed_stage);
      diag_loss = res.loss_flags;
      val = res.validate;
      goto_cnt = res.goto_count;
      cast_cnt = res.cast_count;
      partial_calls = res.partial_call_count;
      guessed_calls = res.guessed_call_count;
      unk_types = res.unknown_type_count;
      emit_used = emit_arena.used();
      scratch_used = scratch_arena.used();
      if (res.text && res.text_len) diag_text.assign(res.text, res.text_len);
    }

    std::fputs("{\"id\":", stdout);
    write_json_str(id.c_str(), id.size());
    if (mode == "prod" || mode == "both") {
      std::printf(",\"status\":%d,\"tier\":%d,\"loss\":%u,\"emitter\":%u,\"us\":%lld,\"text\":",
                  prod_status, prod_tier, prod_loss, prod_emitter, prod_us);
      write_json_str(prod_text.c_str(), prod_text.size());
    }
    if (mode == "diag" || mode == "both") {
      std::printf(",\"v2_status\":%d,\"stage\":%d,\"v2_loss\":%u,\"gotos\":%u,\"casts\":%u"
                  ",\"partial_calls\":%u,\"guessed_calls\":%u,\"unk_types\":%u"
                  ",\"emit_used\":%zu,\"scratch_used\":%zu,\"diag_us\":%lld"
                  ",\"val\":{\"ok\":%s,\"unhandled\":%u,\"undeclared\":%u,\"unknown_arg\":%u"
                  ",\"void_ret\":%u,\"unassigned_phi\":%u,\"truncated\":%u,\"empty_loop\":%u}",
                  diag_status, diag_stage, diag_loss, goto_cnt, cast_cnt,
                  partial_calls, guessed_calls, unk_types,
                  emit_used, scratch_used, diag_us,
                  val.ok ? "true" : "false",
                  val.unhandled_op_count, val.undeclared_ref_count, val.unknown_arg_count,
                  val.void_return_value_count, val.unassigned_phi_count, val.truncated_count,
                  val.empty_loop_body_count);
      if (mode == "diag") {
        std::fputs(",\"text\":", stdout);
        write_json_str(diag_text.c_str(), diag_text.size());
      }
    }
    std::fputs("}\n", stdout);
  }
  std::fflush(stdout);
  return 0;
}
