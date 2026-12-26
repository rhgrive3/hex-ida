#include <cassert>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <map>
#include <sstream>
#include <string>
#include <vector>

#include "abi/arm64_abi_classifier.hpp"
#include "decompiler/ir/ir_call_abi.hpp"
#include "semantics/resident_ir.hpp"

extern "C" {
uint32_t hex_infer_arm64_abi(const uint8_t* code_ptr, uint32_t code_len, uint8_t* out_ptr);
uint32_t hex_infer_arm64_abi_v2(const uint8_t* code_ptr, uint32_t code_len, uint8_t* out_ptr, uint32_t out_cap);
}

namespace {

// ============================================================================
// Minimal self-contained JSON parser (for native test harness only)
// ============================================================================

struct JsonValue {
  enum Kind { NUL, BOOL, NUM, STR, ARR, OBJ } kind = NUL;
  bool b = false;
  double num = 0.0;
  std::string str;
  std::vector<JsonValue> arr;
  std::map<std::string, JsonValue> obj;

  bool is_null() const { return kind == NUL; }
  bool is_bool() const { return kind == BOOL; }
  bool is_num() const { return kind == NUM; }
  bool is_str() const { return kind == STR; }
  bool is_arr() const { return kind == ARR; }
  bool is_obj() const { return kind == OBJ; }

  bool has(const char* k) const { return kind == OBJ && obj.find(k) != obj.end(); }
  const JsonValue& at(const char* k) const {
    auto it = obj.find(k);
    assert(it != obj.end());
    return it->second;
  }
  int64_t as_i64() const { assert(kind == NUM); return static_cast<int64_t>(num); }
  uint32_t as_u32() const { assert(kind == NUM); return static_cast<uint32_t>(num); }
  bool as_bool() const { assert(kind == BOOL); return b; }
  const std::string& as_str() const { assert(kind == STR); return str; }
};

class JsonParser {
 public:
  explicit JsonParser(const std::string& s) : s_(s), pos_(0) {}

  JsonValue parse() {
    skip_ws();
    return parse_value();
  }

 private:
  const std::string& s_;
  size_t pos_;

  void skip_ws() {
    while (pos_ < s_.size() && (s_[pos_] == ' ' || s_[pos_] == '\t' || s_[pos_] == '\n' || s_[pos_] == '\r')) {
      ++pos_;
    }
  }

  JsonValue parse_value() {
    skip_ws();
    assert(pos_ < s_.size());
    char c = s_[pos_];
    if (c == '{') return parse_obj();
    if (c == '[') return parse_arr();
    if (c == '"') {
      JsonValue v;
      v.kind = JsonValue::STR;
      v.str = parse_string();
      return v;
    }
    if (c == 't') {
      pos_ += 4;
      JsonValue v;
      v.kind = JsonValue::BOOL;
      v.b = true;
      return v;
    }
    if (c == 'f') {
      pos_ += 5;
      JsonValue v;
      v.kind = JsonValue::BOOL;
      v.b = false;
      return v;
    }
    if (c == 'n') {
      pos_ += 4;
      return JsonValue{};
    }
    return parse_number();
  }

  std::string parse_string() {
    assert(s_[pos_] == '"');
    ++pos_;
    std::string out;
    while (pos_ < s_.size() && s_[pos_] != '"') {
      if (s_[pos_] == '\\') {
        ++pos_;
        char esc = s_[pos_++];
        switch (esc) {
          case '"': out.push_back('"'); break;
          case '\\': out.push_back('\\'); break;
          case '/': out.push_back('/'); break;
          case 'n': out.push_back('\n'); break;
          case 'r': out.push_back('\r'); break;
          case 't': out.push_back('\t'); break;
          default: out.push_back(esc); break;
        }
      } else {
        out.push_back(s_[pos_++]);
      }
    }
    assert(pos_ < s_.size() && s_[pos_] == '"');
    ++pos_;
    return out;
  }

  JsonValue parse_number() {
    size_t start = pos_;
    if (s_[pos_] == '-') ++pos_;
    while (pos_ < s_.size() && (std::isdigit(static_cast<unsigned char>(s_[pos_])) ||
                                s_[pos_] == '.' || s_[pos_] == 'e' || s_[pos_] == 'E' ||
                                s_[pos_] == '+' || s_[pos_] == '-')) {
      ++pos_;
    }
    JsonValue v;
    v.kind = JsonValue::NUM;
    v.num = std::strtod(s_.c_str() + start, nullptr);
    return v;
  }

  JsonValue parse_arr() {
    assert(s_[pos_] == '[');
    ++pos_;
    JsonValue v;
    v.kind = JsonValue::ARR;
    skip_ws();
    if (pos_ < s_.size() && s_[pos_] == ']') {
      ++pos_;
      return v;
    }
    while (true) {
      v.arr.push_back(parse_value());
      skip_ws();
      if (s_[pos_] == ',') {
        ++pos_;
      } else {
        assert(s_[pos_] == ']');
        ++pos_;
        break;
      }
    }
    return v;
  }

  JsonValue parse_obj() {
    assert(s_[pos_] == '{');
    ++pos_;
    JsonValue v;
    v.kind = JsonValue::OBJ;
    skip_ws();
    if (pos_ < s_.size() && s_[pos_] == '}') {
      ++pos_;
      return v;
    }
    while (true) {
      skip_ws();
      std::string key = parse_string();
      skip_ws();
      assert(s_[pos_] == ':');
      ++pos_;
      v.obj[key] = parse_value();
      skip_ws();
      if (s_[pos_] == ',') {
        ++pos_;
      } else {
        assert(s_[pos_] == '}');
        ++pos_;
        break;
      }
    }
    return v;
  }
};

struct OwnedTypeStorage {
  std::vector<hex::abi::MemberDesc> members;
  std::vector<hex::abi::PaddingSpan> padding;
};

hex::abi::TypeDesc parse_type_desc(const JsonValue& j, OwnedTypeStorage& storage, bool is_return) {
  hex::abi::TypeDesc d{};
  if (is_return) {
    if (j.has("returnType") && j.at("returnType").is_str()) d.type_name = j.at("returnType").as_str().c_str();
    if (j.has("returnClass") && j.at("returnClass").is_str()) d.abi_class_hint = j.at("returnClass").as_str().c_str();
    else if (j.has("abiClass") && j.at("abiClass").is_str()) d.abi_class_hint = j.at("abiClass").as_str().c_str();
    if (j.has("returnBits") && j.at("returnBits").is_num()) d.bits = j.at("returnBits").as_u32();
    else if (j.has("bits") && j.at("bits").is_num()) d.bits = j.at("bits").as_u32();
    if (j.has("void") && j.at("void").is_bool()) d.is_void = j.at("void").as_bool();
    if (j.has("returnsValue") && j.at("returnsValue").is_bool()) d.returns_value = j.at("returnsValue").as_bool();
  } else {
    if (j.has("type") && j.at("type").is_str()) d.type_name = j.at("type").as_str().c_str();
    if (j.has("abiClass") && j.at("abiClass").is_str()) d.abi_class_hint = j.at("abiClass").as_str().c_str();
    if (j.has("bits") && j.at("bits").is_num()) d.bits = j.at("bits").as_u32();
  }
  if (j.has("bytes") && j.at("bytes").is_num()) {
    d.bytes = j.at("bytes").as_u32();
    d.has_explicit_bytes = true;
  }
  if (j.has("alignment") && j.at("alignment").is_num()) d.alignment = j.at("alignment").as_u32();
  if (j.has("elementBits") && j.at("elementBits").is_num()) d.element_bits = j.at("elementBits").as_u32();
  if (j.has("pointer") && j.at("pointer").is_bool()) {
    d.is_pointer = j.at("pointer").as_bool() ? hex::abi::TriBool::TRUE_VAL : hex::abi::TriBool::FALSE_VAL;
  }
  if (j.has("signed") && j.at("signed").is_bool()) {
    d.is_signed = j.at("signed").as_bool() ? hex::abi::TriBool::TRUE_VAL : hex::abi::TriBool::FALSE_VAL;
  }
  if (j.has("vector") && j.at("vector").is_bool()) {
    d.is_vector = j.at("vector").as_bool() ? hex::abi::TriBool::TRUE_VAL : hex::abi::TriBool::FALSE_VAL;
  }
  if (j.has("hfa") && j.at("hfa").is_bool()) {
    d.is_hfa = j.at("hfa").as_bool() ? hex::abi::TriBool::TRUE_VAL : hex::abi::TriBool::FALSE_VAL;
  }
  if (j.has("hva") && j.at("hva").is_bool()) {
    d.is_hva = j.at("hva").as_bool() ? hex::abi::TriBool::TRUE_VAL : hex::abi::TriBool::FALSE_VAL;
  }
  if (j.has("aggregate") && j.at("aggregate").is_bool()) {
    d.is_aggregate = j.at("aggregate").as_bool() ? hex::abi::TriBool::TRUE_VAL : hex::abi::TriBool::FALSE_VAL;
  }
  if (j.has("variadic") && j.at("variadic").is_bool() && j.at("variadic").as_bool()) d.variadic_param = true;
  if (j.has("unnamed") && j.at("unnamed").is_bool() && j.at("unnamed").as_bool()) d.variadic_param = true;
  if (j.has("indirectResult") && j.at("indirectResult").is_bool()) d.indirect_result = j.at("indirectResult").as_bool();

  if (j.has("layout") && j.at("layout").is_obj()) {
    d.has_layout = true;
    const JsonValue& lay = j.at("layout");
    if (d.bits == 0u && lay.has("bits") && lay.at("bits").is_num()) d.bits = lay.at("bits").as_u32();
    if (d.bytes == 0u && lay.has("bytes") && lay.at("bytes").is_num()) d.bytes = lay.at("bytes").as_u32();
    if (lay.has("members") && lay.at("members").is_arr()) {
      for (const auto& jm : lay.at("members").arr) {
        hex::abi::MemberDesc md{};
        if (jm.has("type") && jm.at("type").is_str()) md.type_name = jm.at("type").as_str().c_str();
        if (jm.has("bits") && jm.at("bits").is_num()) md.bits = jm.at("bits").as_u32();
        if (jm.has("bytes") && jm.at("bytes").is_num()) md.bytes = jm.at("bytes").as_u32();
        if (jm.has("byteOffset") && jm.at("byteOffset").is_num()) md.byte_offset = jm.at("byteOffset").as_u32();
        if (jm.has("alignment") && jm.at("alignment").is_num()) md.alignment = jm.at("alignment").as_u32();
        storage.members.push_back(md);
      }
      d.members = storage.members.data();
      d.member_count = static_cast<uint32_t>(storage.members.size());
    }
    if (lay.has("padding") && lay.at("padding").is_arr()) {
      for (const auto& jp : lay.at("padding").arr) {
        hex::abi::PaddingSpan ps{};
        if (jp.has("byteOffset") && jp.at("byteOffset").is_num()) ps.byte_offset = jp.at("byteOffset").as_u32();
        if (jp.has("bytes") && jp.at("bytes").is_num()) ps.bytes = jp.at("bytes").as_u32();
        storage.padding.push_back(ps);
      }
      d.padding = storage.padding.data();
      d.padding_count = static_cast<uint32_t>(storage.padding.size());
    }
  }
  return d;
}

std::string reg_to_str(hex::abi::RegRef r) {
  if (r.bank == hex::abi::RegBank::GP) return "x" + std::to_string(r.index);
  if (r.bank == hex::abi::RegBank::FP) return "v" + std::to_string(r.index);
  return "";
}

uint32_t run_abi_vector_file(const char* path, hex::abi::Arm64AbiVariant variant) {
  std::ifstream ifs(path);
  if (!ifs.is_open()) {
    std::fprintf(stderr, "Failed to open ABI vector file: %s\n", path);
    std::exit(1);
  }
  std::stringstream ss;
  ss << ifs.rdbuf();
  const std::string json_text = ss.str();
  JsonParser parser(json_text);
  JsonValue root = parser.parse();
  const auto& vectors = root.at("vectors").arr;

  uint32_t passed = 0u;
  for (size_t vi = 0; vi < vectors.size(); ++vi) {
    const JsonValue& vec = vectors[vi];
    const std::string& id = vec.at("id").as_str();
    const std::string& op = vec.at("operation").as_str();
    const JsonValue& inp = vec.at("input");
    const JsonValue& exp = vec.at("expected");

    if (op == "classifyArguments") {
      const JsonValue& cp = inp.at("callPrototype");
      std::vector<OwnedTypeStorage> storages;
      std::vector<hex::abi::TypeDesc> arg_descs;
      hex::abi::CallPrototype proto{};
      proto.fixed_param_count = -1;
      if (cp.has("variadic") && cp.at("variadic").is_bool()) proto.variadic = cp.at("variadic").as_bool();
      if (cp.has("fixedParameterCount") && cp.at("fixedParameterCount").is_num()) {
        proto.fixed_param_count = static_cast<int32_t>(cp.at("fixedParameterCount").as_i64());
      }
      if (cp.has("args") && cp.at("args").is_arr()) {
        proto.has_args = true;
        const auto& jargs = cp.at("args").arr;
        storages.resize(jargs.size());
        arg_descs.resize(jargs.size());
        for (size_t ai = 0; ai < jargs.size(); ++ai) {
          arg_descs[ai] = parse_type_desc(jargs[ai], storages[ai], false);
        }
        proto.args = arg_descs.data();
        proto.arg_count = static_cast<uint32_t>(arg_descs.size());
      }

      hex::abi::ClassifiedCallArgs got{};
      hex::abi::classify_arguments(variant, proto, got);

      auto fail = [&](const std::string& msg) {
        std::fprintf(stderr, "[FAIL] %s (%s): %s\n", path, id.c_str(), msg.c_str());
        std::exit(1);
      };

      if (got.partial != exp.at("partial").as_bool()) fail("partial mismatch");
      if (got.stack_args_unknown != exp.at("stackArgsUnknown").as_bool()) fail("stackArgsUnknown mismatch");
      if (got.stack_args_may_contain_pointers != exp.at("stackArgsMayContainPointers").as_bool()) {
        fail("stackArgsMayContainPointers mismatch");
      }
      if (exp.has("evidence") && exp.at("evidence").is_str()) {
        if (!got.evidence || std::string(got.evidence) != exp.at("evidence").as_str()) {
          fail("evidence mismatch: got=" + std::string(got.evidence ? got.evidence : "null") +
               " exp=" + exp.at("evidence").as_str());
        }
      }

      // Check srcs
      const auto& esrcs = exp.at("srcs").arr;
      if (got.src_count != esrcs.size()) {
        fail("src_count mismatch: got=" + std::to_string(got.src_count) + " exp=" + std::to_string(esrcs.size()));
      }
      for (size_t si = 0; si < esrcs.size(); ++si) {
        if (reg_to_str(got.srcs[si].reg) != esrcs[si].at("reg").as_str()) {
          fail("src[" + std::to_string(si) + "] reg mismatch");
        }
        if (got.srcs[si].bits != esrcs[si].at("bits").as_u32()) {
          fail("src[" + std::to_string(si) + "] bits mismatch");
        }
        if (got.srcs[si].possible != esrcs[si].at("possible").as_bool()) {
          fail("src[" + std::to_string(si) + "] possible mismatch");
        }
        if (got.srcs[si].must_use != esrcs[si].at("mustUse").as_bool()) {
          fail("src[" + std::to_string(si) + "] mustUse mismatch");
        }
      }

      // Check arguments
      const auto& eargs = exp.at("arguments").arr;
      if (got.arg_count != eargs.size()) {
        fail("arg_count mismatch: got=" + std::to_string(got.arg_count) + " exp=" + std::to_string(eargs.size()));
      }
      for (size_t ai = 0; ai < eargs.size(); ++ai) {
        const auto& ea = eargs[ai];
        const auto& ga = got.args[ai];
        const int32_t exp_idx = ea.at("index").is_null() ? -1 : static_cast<int32_t>(ea.at("index").as_i64());
        if (ga.index != exp_idx) fail("arg[" + std::to_string(ai) + "] index mismatch");
        if (std::string(hex::abi::arg_location_name(ga.location)) != ea.at("location").as_str()) {
          fail("arg[" + std::to_string(ai) + "] location mismatch: got=" +
               hex::abi::arg_location_name(ga.location) + " exp=" + ea.at("location").as_str());
        }
        if (std::string(hex::abi::abi_class_name(ga.abi_class)) != ea.at("abiClass").as_str()) {
          fail("arg[" + std::to_string(ai) + "] abiClass mismatch: got=" +
               hex::abi::abi_class_name(ga.abi_class) + " exp=" + ea.at("abiClass").as_str());
        }
        if (ea.has("reg") && ea.at("reg").is_str()) {
          if (ga.reg_count < 1u || reg_to_str(ga.regs[0]) != ea.at("reg").as_str()) {
            fail("arg[" + std::to_string(ai) + "] reg mismatch");
          }
        }
        if (ea.has("regs") && ea.at("regs").is_arr()) {
          const auto& eregs = ea.at("regs").arr;
          if (ga.reg_count != eregs.size()) fail("arg[" + std::to_string(ai) + "] regs count mismatch");
          for (size_t ri = 0; ri < eregs.size(); ++ri) {
            if (reg_to_str(ga.regs[ri]) != eregs[ri].as_str()) {
              fail("arg[" + std::to_string(ai) + "] regs[" + std::to_string(ri) + "] mismatch");
            }
          }
        }
        if (ea.has("offset") && ea.at("offset").is_num()) {
          if (ga.stack_offset != ea.at("offset").as_u32()) {
            fail("arg[" + std::to_string(ai) + "] stack offset mismatch: got=" +
                 std::to_string(ga.stack_offset) + " exp=" + std::to_string(ea.at("offset").as_u32()));
          }
        }
        if (ea.has("bytes") && ea.at("bytes").is_num()) {
          if (ga.bytes != ea.at("bytes").as_u32()) {
            fail("arg[" + std::to_string(ai) + "] bytes mismatch: got=" +
                 std::to_string(ga.bytes) + " exp=" + std::to_string(ea.at("bytes").as_u32()));
          }
        }
        if (ea.has("alignmentBytes") && ea.at("alignmentBytes").is_num()) {
          if (ga.alignment_bytes != ea.at("alignmentBytes").as_u32()) {
            fail("arg[" + std::to_string(ai) + "] alignmentBytes mismatch");
          }
        }
        if (ea.has("bits") && ea.at("bits").is_num()) {
          if (ga.bits != ea.at("bits").as_u32()) {
            fail("arg[" + std::to_string(ai) + "] bits mismatch");
          }
        }
        if (ea.has("callerCopy") && ea.at("callerCopy").is_bool()) {
          if (ga.caller_copy != ea.at("callerCopy").as_bool()) fail("callerCopy mismatch");
        }
        if (ea.has("variadicAnonymous") && ea.at("variadicAnonymous").is_bool()) {
          if (ga.variadic_anonymous != ea.at("variadicAnonymous").as_bool()) fail("variadicAnonymous mismatch");
        }
        if (ea.has("compactDarwinSlot") && ea.at("compactDarwinSlot").is_bool()) {
          if (ga.compact_darwin_slot != ea.at("compactDarwinSlot").as_bool()) fail("compactDarwinSlot mismatch");
        }
        if (ea.has("callerExtended") && ea.at("callerExtended").is_bool()) {
          if (ga.caller_extended != ea.at("callerExtended").as_bool()) fail("callerExtended mismatch");
        }
        if (ea.has("pieces") && ea.at("pieces").is_arr()) {
          const auto& ep = ea.at("pieces").arr;
          if (ga.piece_count != ep.size()) fail("arg pieces count mismatch");
          for (size_t pi = 0; pi < ep.size(); ++pi) {
            if (ep[pi].has("reg") && ep[pi].at("reg").is_str()) {
              if (reg_to_str(ga.pieces[pi].reg) != ep[pi].at("reg").as_str()) fail("piece reg mismatch");
            }
            if (ep[pi].has("stackOffset") && ep[pi].at("stackOffset").is_num()) {
              if (ga.pieces[pi].stack_offset != ep[pi].at("stackOffset").as_u32()) fail("piece stackOffset mismatch");
            }
            if (ga.pieces[pi].bits != ep[pi].at("bits").as_u32()) fail("piece bits mismatch");
            if (ga.pieces[pi].bytes != ep[pi].at("bytes").as_u32()) fail("piece bytes mismatch");
            if (ga.pieces[pi].byte_offset != ep[pi].at("byteOffset").as_u32()) fail("piece byteOffset mismatch");
          }
        }
      }

      // Check stackArguments count
      if (got.stack_arg_count != exp.at("stackArguments").arr.size()) {
        fail("stackArguments count mismatch");
      }
      ++passed;
    } else if (op == "classifyCallReturn" || op == "classifyFunctionReturn") {
      const JsonValue& proto_j = (op == "classifyCallReturn")
                                     ? inp.at("callPrototype")
                                     : inp.at("functionPrototype");
      OwnedTypeStorage ret_storage;
      hex::abi::CallPrototype proto{};
      proto.has_return = true;
      proto.ret = parse_type_desc(proto_j, ret_storage, true);

      hex::abi::ClassifiedReturn got{};
      if (op == "classifyCallReturn") {
        hex::abi::classify_call_return(variant, proto, got);
      } else {
        hex::abi::classify_function_return(variant, proto, got);
      }

      auto fail = [&](const std::string& msg) {
        std::fprintf(stderr, "[FAIL] %s (%s): %s\n", path, id.c_str(), msg.c_str());
        std::exit(1);
      };

      if (exp.is_null()) {
        if (!got.is_void) fail("expected void return");
      } else {
        if (got.is_void) fail("unexpected void return");
        if (exp.has("reg")) {
          if (exp.at("reg").is_null()) {
            if (got.reg_count != 0u) fail("expected null reg");
          } else {
            if (got.reg_count < 1u || reg_to_str(got.regs[0]) != exp.at("reg").as_str()) {
              fail("return reg mismatch");
            }
          }
        }
        if (exp.has("regs") && exp.at("regs").is_arr()) {
          const auto& eregs = exp.at("regs").arr;
          if (got.reg_count != eregs.size()) fail("return regs count mismatch");
          for (size_t ri = 0; ri < eregs.size(); ++ri) {
            if (reg_to_str(got.regs[ri]) != eregs[ri].as_str()) fail("return regs[i] mismatch");
          }
        }
        if (exp.has("bits") && exp.at("bits").is_num()) {
          if (got.bits != exp.at("bits").as_u32()) fail("return bits mismatch");
        }
        if (exp.has("bytes") && exp.at("bytes").is_num()) {
          if (got.bytes != exp.at("bytes").as_u32()) fail("return bytes mismatch");
        }
        if (exp.has("indirect") && exp.at("indirect").is_bool()) {
          if (got.indirect != exp.at("indirect").as_bool()) fail("return indirect mismatch");
        }
        if (exp.has("hiddenResultPointer") && exp.at("hiddenResultPointer").is_str()) {
          if (exp.at("hiddenResultPointer").as_str() == "x8" && got.hidden_result_ptr_reg != 8u) {
            fail("return hiddenResultPointer mismatch");
          }
        }
        if (exp.has("partial") && exp.at("partial").is_bool()) {
          if (got.partial != exp.at("partial").as_bool()) fail("return partial mismatch");
        }
        if (exp.has("abiClass") && exp.at("abiClass").is_str()) {
          if (std::string(hex::abi::abi_class_name(got.abi_class)) != exp.at("abiClass").as_str()) {
            fail("return abiClass mismatch: got=" + std::string(hex::abi::abi_class_name(got.abi_class)) +
                 " exp=" + exp.at("abiClass").as_str());
          }
        }
        if (exp.has("pieces") && exp.at("pieces").is_arr()) {
          const auto& ep = exp.at("pieces").arr;
          if (got.piece_count != ep.size()) fail("return pieces count mismatch");
          for (size_t pi = 0; pi < ep.size(); ++pi) {
            if (reg_to_str(got.pieces[pi].reg) != ep[pi].at("reg").as_str()) fail("ret piece reg mismatch");
            if (got.pieces[pi].bits != ep[pi].at("bits").as_u32()) fail("ret piece bits mismatch");
            if (got.pieces[pi].bytes != ep[pi].at("bytes").as_u32()) fail("ret piece bytes mismatch");
            if (got.pieces[pi].byte_offset != ep[pi].at("byteOffset").as_u32()) fail("ret piece byteOffset mismatch");
          }
        }
      }
      ++passed;
    } else {
      std::fprintf(stderr, "Unknown operation: %s\n", op.c_str());
      std::exit(1);
    }
  }
  return passed;
}

void test_qualified_long_double_spelling() {
  const char* const spellings[] = {"long double", "const long double",
                                   "volatile long\tdouble", "long  double"};
  for (const char* spelling : spellings) {
    hex::abi::TypeDesc arg{};
    arg.type_name = spelling;
    arg.bits = 128u;
    arg.bytes = 16u;
    hex::abi::CallPrototype proto{};
    proto.args = &arg;
    proto.arg_count = 1u;
    proto.has_args = true;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret = arg;
    hex::abi::ClassifiedCallArgs ca{};
    hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::AAPCS64, proto, ca);
    assert(ca.arg_count == 1u);
    assert(ca.args[0].regs[0].bank == hex::abi::RegBank::FP);
    assert(ca.args[0].regs[0].index == 0u);
    hex::abi::ClassifiedReturn cr{};
    hex::abi::classify_call_return(hex::abi::Arm64AbiVariant::AAPCS64, proto, cr);
    assert(cr.regs[0].bank == hex::abi::RegBank::FP && cr.regs[0].index == 0u);
    assert(cr.bits == 128u);
    proto.ret.bits = 0u;
    proto.ret.bytes = 0u;
    for (const auto variant : {hex::abi::Arm64AbiVariant::AAPCS64,
                               hex::abi::Arm64AbiVariant::DARWIN_ARM64}) {
      const uint32_t expected_bits = variant == hex::abi::Arm64AbiVariant::AAPCS64 ? 128u : 64u;
      hex::abi::classify_call_return(variant, proto, cr);
      assert(cr.reg_count == 1u && cr.regs[0].bank == hex::abi::RegBank::FP && cr.regs[0].index == 0u);
      assert(cr.bits == expected_bits);
      hex::abi::classify_function_return(variant, proto, cr);
      assert(cr.reg_count == 1u && cr.regs[0].bank == hex::abi::RegBank::FP && cr.regs[0].index == 0u);
      assert(cr.bits == expected_bits);
    }
  }
}

void test_recursive_hfa_hva_flattening() {
  // Nested struct { struct { float a; float b; }; float arr[2]; } => 4-element float HFA
  const hex::abi::MemberDesc inner_pair[2] = {
      {"float", 32u, 4u, 0u, 4u, nullptr, 0u, 1u, 0u},
      {"float", 32u, 4u, 4u, 4u, nullptr, 0u, 1u, 0u},
  };
  const hex::abi::MemberDesc outer[2] = {
      {"struct Pair", 64u, 8u, 0u, 4u, inner_pair, 2u, 1u, 0u},
      {"float", 32u, 4u, 8u, 4u, nullptr, 0u, 2u, 4u},
  };
  hex::abi::MemberDesc leaves[4]{};
  uint32_t count = 0u, elem_bits = 0u, elem_bytes = 0u;
  bool is_hfa = false, is_hva = false;
  assert(hex::abi::flatten_homogeneous_aggregate(
      outer, 2u, 16u, leaves, 4u, &count, &is_hfa, &is_hva, &elem_bits, &elem_bytes));
  assert(count == 4u && is_hfa && !is_hva && elem_bits == 32u && elem_bytes == 4u);
  for (uint32_t i = 0u; i < 4u; ++i) {
    assert(leaves[i].byte_offset == i * 4u);
  }

  // A child's declared extent is authoritative even if the outer size would
  // accommodate the flattened leaves.
  const hex::abi::MemberDesc bad_inner[2] = {
      {"double", 64u, 8u, 0u, 8u, nullptr, 0u, 1u, 0u},
      {"double", 64u, 8u, 8u, 8u, nullptr, 0u, 1u, 0u},
  };
  const hex::abi::MemberDesc bad_outer[1] = {
      {"struct TooSmall", 64u, 8u, 0u, 8u, bad_inner, 2u, 1u, 0u},
  };
  assert(!hex::abi::flatten_homogeneous_aggregate(
      bad_outer, 1u, 16u, leaves, 4u, &count, &is_hfa, &is_hva, &elem_bits, &elem_bytes));

  const hex::abi::MemberDesc over_aligned_child[1] = {
      {"double", 64u, 8u, 0u, 16u, nullptr, 0u, 1u, 0u},
  };
  const hex::abi::MemberDesc bad_repeat[1] = {
      {"struct Element", 64u, 8u, 0u, 0u, over_aligned_child, 1u, 2u, 8u},
  };
  assert(!hex::abi::flatten_homogeneous_aggregate(
      bad_repeat, 1u, 16u, leaves, 4u, &count, &is_hfa, &is_hva, &elem_bits, &elem_bytes));

  // Mixed float + double MUST NOT be HFA
  const hex::abi::MemberDesc mixed[2] = {
      {"float", 32u, 4u, 0u, 4u, nullptr, 0u, 1u, 0u},
      {"double", 64u, 8u, 8u, 8u, nullptr, 0u, 1u, 0u},
  };
  assert(!hex::abi::flatten_homogeneous_aggregate(
      mixed, 2u, 16u, leaves, 4u, &count, &is_hfa, &is_hva, &elem_bits, &elem_bytes));

  // Nested HVA: float32x4_t[3] => 3-element 128-bit HVA
  const hex::abi::MemberDesc vec_arr[1] = {
      {"float32x4_t", 128u, 16u, 0u, 16u, nullptr, 0u, 3u, 16u},
  };
  assert(hex::abi::flatten_homogeneous_aggregate(
      vec_arr, 1u, 48u, leaves, 4u, &count, &is_hfa, &is_hva, &elem_bits, &elem_bytes));
  assert(count == 3u && !is_hfa && is_hva && elem_bits == 128u && elem_bytes == 16u);
}

void test_swift_multi_value_abi() {
  // Swift call with swiftself (x20), two GPR args (x0, x1), swift_throws (x21), and 32B direct tuple return (x0..x3).
  hex::abi::TypeDesc args[3]{};
  args[0].type_name = "void *";
  args[0].bits = 64u;
  args[0].bytes = 8u;
  args[0].swift_role = hex::abi::SwiftParamRole::SWIFT_SELF;

  args[1].type_name = "int64_t";
  args[1].bits = 64u;
  args[1].bytes = 8u;

  args[2].type_name = "int64_t";
  args[2].bits = 64u;
  args[2].bytes = 8u;

  hex::abi::CallPrototype proto{};
  proto.args = args;
  proto.arg_count = 3u;
  proto.has_args = true;
  proto.fixed_param_count = -1;
  proto.swift_throws = true;
  proto.has_return = true;
  proto.ret.type_name = "struct SwiftTuple4";
  proto.ret.abi_class_hint = "tuple";
  proto.ret.is_aggregate = hex::abi::TriBool::TRUE_VAL;
  proto.ret.bits = 256u;
  proto.ret.bytes = 32u;

  hex::abi::ClassifiedCallArgs ca{};
  hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64, proto, ca);
  assert(ca.swift_self && ca.swift_throws && !ca.swift_async);
  assert(ca.arg_count == 3u);
  assert(ca.args[0].regs[0].bank == hex::abi::RegBank::GP && ca.args[0].regs[0].index == 20u);
  assert(ca.args[1].regs[0].bank == hex::abi::RegBank::GP && ca.args[1].regs[0].index == 0u);
  assert(ca.args[2].regs[0].bank == hex::abi::RegBank::GP && ca.args[2].regs[0].index == 1u);

  hex::abi::ClassifiedReturn cr{};
  hex::abi::classify_call_return(hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64, proto, cr);
  assert(!cr.is_void && !cr.indirect && !cr.partial);
  assert(cr.abi_class == hex::abi::AbiClass::SWIFT_DIRECT_AGGREGATE_RETURN);
  assert(cr.reg_count == 4u);
  for (uint8_t i = 0u; i < 4u; ++i) {
    assert(cr.regs[i].bank == hex::abi::RegBank::GP && cr.regs[i].index == i);
  }
  assert(cr.swift_throws && cr.swift_error_reg == 21u);

  // > 32B Swift return falls back to indirect x8 sret
  proto.ret.bits = 320u;
  proto.ret.bytes = 40u;
  hex::abi::classify_call_return(hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64, proto, cr);
  assert(cr.indirect && cr.hidden_result_ptr_reg == 8u && cr.swift_throws && cr.swift_error_reg == 21u);
}

void write_u32(std::vector<uint8_t>& buf, uint32_t insn) {
  buf.push_back(static_cast<uint8_t>(insn & 0xFFu));
  buf.push_back(static_cast<uint8_t>((insn >> 8) & 0xFFu));
  buf.push_back(static_cast<uint8_t>((insn >> 16) & 0xFFu));
  buf.push_back(static_cast<uint8_t>((insn >> 24) & 0xFFu));
}

struct ScanV2View {
  uint32_t magic;
  uint32_t version;
  uint32_t size;
  uint32_t gp_arg_mask;
  uint32_t fp_arg_mask;
  uint32_t gp_ptr_mask;
  uint32_t fp_ret_mask;
  uint32_t gp_ret_mask;
  uint32_t stack_frame_bytes;
  uint32_t stack_arg_bytes;
  uint32_t insn_scanned;
  uint32_t total_insns;
  uint8_t ret_kind;
  uint8_t ret_class;
  uint8_t flags;
  uint8_t gp_arg_count;
  uint8_t fp_arg_count;
  uint8_t variadic_evidence;
  uint8_t completeness;
  uint8_t reserved;
};
static_assert(sizeof(ScanV2View) == 56u, "ScanV2View size must match 56B");

void test_scanner_v1_invariance_and_v2() {
  // 1. v1 invariance check (G4): sub sp, sp, #32; stp x29, x30, [sp, #16]; ldr x0, [x0]; add x0, x0, x1; ret
  std::vector<uint8_t> code;
  write_u32(code, 0xD10083FFu);  // sub sp, sp, #32
  write_u32(code, 0xA9017BFDu);  // stp x29, x30, [sp, #16]
  write_u32(code, 0xF9400000u);  // ldr x0, [x0]
  write_u32(code, 0x8B010000u);  // add x0, x0, x1
  write_u32(code, 0xD65F03C0u);  // ret

  uint8_t out_v1[24]{};
  assert(hex_infer_arm64_abi(code.data(), static_cast<uint32_t>(code.size()), out_v1) == 1u);
  uint32_t gp_mask = 0u, fp_mask = 0u, ptr_mask = 0u, frame = 0u, insns = 0u;
  std::memcpy(&gp_mask, out_v1 + 0, 4);
  std::memcpy(&fp_mask, out_v1 + 4, 4);
  std::memcpy(&ptr_mask, out_v1 + 8, 4);
  std::memcpy(&frame, out_v1 + 16, 4);
  std::memcpy(&insns, out_v1 + 20, 4);
  assert(gp_mask == 0x3u);   // x0, x1
  assert(fp_mask == 0x0u);
  assert(ptr_mask == 0x1u);  // x0
  assert(out_v1[12] == 2u);  // i64 ret
  assert(out_v1[13] == 3u);  // has_frame (1) | has_this (2)
  assert(out_v1[14] == 2u);  // gp_arg_count
  assert(out_v1[15] == 0u);  // fp_arg_count
  assert(frame == 32u);
  assert(insns == 5u);

  // 2. v2 buffer too small rejected
  ScanV2View v2{};
  assert(hex_infer_arm64_abi_v2(code.data(), static_cast<uint32_t>(code.size()),
                                reinterpret_cast<uint8_t*>(&v2), 24u) == 0u);

  // 3. v2 normal function check
  assert(hex_infer_arm64_abi_v2(code.data(), static_cast<uint32_t>(code.size()),
                                reinterpret_cast<uint8_t*>(&v2), sizeof(v2)) == 1u);
  assert(v2.magic == 0x32494241u);
  assert(v2.version == 2u);
  assert(v2.size == 56u);
  assert(v2.gp_arg_mask == 0x3u);
  assert(v2.ret_class == 1u);     // GPR1
  assert(v2.completeness == 0u);  // COMPLETE
  assert(v2.insn_scanned == 5u && v2.total_insns == 5u);

  // 4. v2 HFA return (v0..v3 written before ret) + stack arg load + variadic evidence
  std::vector<uint8_t> hfa_code;
  write_u32(hfa_code, 0xD10083FFu);  // sub sp, sp, #32
  write_u32(hfa_code, 0xF94013E9u);  // ldr x9, [sp, #32] -> caller stack offset 0, width 8 => stack_arg_bytes >= 8
  write_u32(hfa_code, 0x910083EAu);  // add x10, sp, #32  -> variadic_evidence bit 0
  write_u32(hfa_code, 0x1E204000u);  // fmov s0, s0 (reads s0, writes s0)
  write_u32(hfa_code, 0x1E204021u);  // fmov s1, s1
  write_u32(hfa_code, 0x1E204042u);  // fmov s2, s2
  write_u32(hfa_code, 0x1E204063u);  // fmov s3, s3
  write_u32(hfa_code, 0xD65F03C0u);  // ret
  assert(hex_infer_arm64_abi_v2(hfa_code.data(), static_cast<uint32_t>(hfa_code.size()),
                                reinterpret_cast<uint8_t*>(&v2), sizeof(v2)) == 1u);
  assert(v2.fp_ret_mask == 0x0Fu);
  assert(v2.ret_class == 4u);  // HFA_HVA
  assert(v2.stack_arg_bytes == 8u);
  assert((v2.variadic_evidence & 0x01u) != 0u);
  assert(v2.completeness == 0u);  // COMPLETE

  // 5. v2 Swift multi-register return (x0, x1, x2 written before ret)
  std::vector<uint8_t> swift_code;
  write_u32(swift_code, 0xD2800020u);  // mov x0, #1
  write_u32(swift_code, 0xD2800041u);  // mov x1, #2
  write_u32(swift_code, 0xD2800062u);  // mov x2, #3
  write_u32(swift_code, 0xD65F03C0u);  // ret
  assert(hex_infer_arm64_abi_v2(swift_code.data(), static_cast<uint32_t>(swift_code.size()),
                                reinterpret_cast<uint8_t*>(&v2), sizeof(v2)) == 1u);
  assert(v2.gp_ret_mask == 0x07u);
  assert(v2.ret_class == 6u);  // SWIFT_MULTI

  // 6. G6: exact 4096 insns => COMPLETE; 4097 insns => TRUNCATED!
  std::vector<uint8_t> big4096;
  big4096.reserve(4096u * 4u);
  for (uint32_t i = 0u; i < 4095u; ++i) write_u32(big4096, 0xD503201Fu);  // nop
  write_u32(big4096, 0xD65F03C0u);                                        // ret
  assert(hex_infer_arm64_abi_v2(big4096.data(), static_cast<uint32_t>(big4096.size()),
                                reinterpret_cast<uint8_t*>(&v2), sizeof(v2)) == 1u);
  assert(v2.completeness == 0u);  // COMPLETE
  assert(v2.insn_scanned == 4096u && v2.total_insns == 4096u);

  std::vector<uint8_t> big4097 = big4096;
  write_u32(big4097, 0xD65F03C0u);  // 4097th insn
  assert(hex_infer_arm64_abi_v2(big4097.data(), static_cast<uint32_t>(big4097.size()),
                                reinterpret_cast<uint8_t*>(&v2), sizeof(v2)) == 1u);
  assert(v2.completeness == 2u);  // TRUNCATED (G6)
  assert(v2.insn_scanned == 4096u && v2.total_insns == 4097u);
}

void test_ir_call_abi_materialization() {
  alignas(16) static uint8_t persist_buf[256u * 1024u];
  alignas(16) static uint8_t scratch_buf[256u * 1024u];
  hex::Arena persist_arena;
  hex::Arena scratch_arena;
  persist_arena.init_fixed(persist_buf, sizeof(persist_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  hex::ir::IrStore store;
  store.init(&persist_arena, &scratch_arena);

  // Case 1: HFA float4 return (v0..v3) + Darwin sub-8B stack packed args
  {
    hex::abi::TypeDesc args[10]{};
    for (int i = 0; i < 8; ++i) {
      args[i].type_name = "uint64_t";
      args[i].bits = 64u;
      args[i].bytes = 8u;
    }
    args[8].type_name = "uint8_t";
    args[8].bits = 8u;
    args[8].bytes = 1u;
    args[9].type_name = "uint16_t";
    args[9].bits = 16u;
    args[9].bytes = 2u;

    hex::abi::MemberDesc ret_m[4] = {
        {"float", 32u, 4u, 0u, 4u, nullptr, 0u, 1u, 0u},
        {"float", 32u, 4u, 4u, 4u, nullptr, 0u, 1u, 0u},
        {"float", 32u, 4u, 8u, 4u, nullptr, 0u, 1u, 0u},
        {"float", 32u, 4u, 12u, 4u, nullptr, 0u, 1u, 0u},
    };
    hex::abi::CallPrototype proto{};
    proto.args = args;
    proto.arg_count = 10u;
    proto.has_args = true;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.type_name = "struct Vec4f";
    proto.ret.is_hfa = hex::abi::TriBool::TRUE_VAL;
    proto.ret.bits = 128u;
    proto.ret.bytes = 16u;
    proto.ret.element_bits = 32u;
    proto.ret.has_layout = true;
    proto.ret.members = ret_m;
    proto.ret.member_count = 4u;

    hex::decomp::ir::IrCallSiteMaterialization mat{};
    hex::decomp::ir::materialize_call_abi(
        hex::abi::Arm64AbiVariant::DARWIN_ARM64, 0x100001000ULL, proto, mat);
    assert(mat.ret.kind == hex::decomp::ir::CallReturnKind::HFA_HVA);
    assert(mat.ret.reg_count == 4u && mat.fp_ret_mask == 0x0Fu);
    assert(mat.gp_arg_mask == 0xFFu);
    assert(mat.args[8].kind == hex::decomp::ir::CallArgBindingKind::STACK && mat.args[8].stack_offset == 0u);
    assert(mat.args[9].kind == hex::decomp::ir::CallArgBindingKind::STACK && mat.args[9].stack_offset == 2u);
    assert(mat.stack_arg_bytes == 4u);

    HexIrHandle h = 0u;
    assert(store.create(0u, &h) == HEX_OK);
    uint32_t b0 = 0u;
    assert(store.add_block(h, &b0) == HEX_OK);
    uint32_t next_var = 10u;
    assert(hex::decomp::ir::emit_call_abi_to_ir(store, h, b0, next_var, mat, &next_var) == HEX_OK);
    assert(mat.call_inst_id != HEX_IR_NONE);
    assert(store.run_cfg_and_ssa(h) == HEX_OK);
    const hex::ir::IrFunction* fn = store.lookup(h);
    assert(fn != nullptr && fn->insts[mat.call_inst_id].op == HEX_IR_OP_CALL);
    assert(fn->insts[mat.call_inst_id].imm64_or_sym == 0x100001000ULL);
    assert(store.release(h) == HEX_OK);
  }

  // Case 2: Indirect x8 sret (24B struct)
  {
    hex::abi::MemberDesc m3[3] = {
        {"uint64_t", 64u, 8u, 0u, 8u, nullptr, 0u, 1u, 0u},
        {"uint64_t", 64u, 8u, 8u, 8u, nullptr, 0u, 1u, 0u},
        {"uint64_t", 64u, 8u, 16u, 8u, nullptr, 0u, 1u, 0u},
    };
    hex::abi::CallPrototype proto{};
    proto.has_args = true;
    proto.arg_count = 0u;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.type_name = "struct TripleU64";
    proto.ret.is_aggregate = hex::abi::TriBool::TRUE_VAL;
    proto.ret.bits = 192u;
    proto.ret.bytes = 24u;
    proto.ret.has_layout = true;
    proto.ret.members = m3;
    proto.ret.member_count = 3u;

    hex::decomp::ir::IrCallSiteMaterialization mat{};
    hex::decomp::ir::materialize_call_abi(
        hex::abi::Arm64AbiVariant::DARWIN_ARM64, 0x100002000ULL, proto, mat);
    assert(mat.ret.kind == hex::decomp::ir::CallReturnKind::SRET_X8);
    assert(mat.uses_x8_sret && mat.ret.sret_reg == 8u);
    assert((mat.gp_arg_mask & (1u << 8)) != 0u);
  }

  // Case 3: GPR2 (16B struct) & Swift multi-register return (x0..x2 + x21 error)
  {
    hex::abi::MemberDesc m2[2] = {
        {"uint64_t", 64u, 8u, 0u, 8u, nullptr, 0u, 1u, 0u},
        {"uint64_t", 64u, 8u, 8u, 8u, nullptr, 0u, 1u, 0u},
    };
    hex::abi::CallPrototype proto{};
    proto.has_args = true;
    proto.arg_count = 0u;
    proto.fixed_param_count = -1;
    proto.has_return = true;
    proto.ret.type_name = "struct PairU64";
    proto.ret.is_aggregate = hex::abi::TriBool::TRUE_VAL;
    proto.ret.bits = 128u;
    proto.ret.bytes = 16u;
    proto.ret.has_layout = true;
    proto.ret.members = m2;
    proto.ret.member_count = 2u;

    hex::decomp::ir::IrCallSiteMaterialization mat{};
    hex::decomp::ir::materialize_call_abi(
        hex::abi::Arm64AbiVariant::AAPCS64, 0x100003000ULL, proto, mat);
    assert(mat.ret.kind == hex::decomp::ir::CallReturnKind::GPR2);
    assert(mat.ret.reg_count == 2u && mat.gp_ret_mask == 0x03u);

    proto.swift_throws = true;
    proto.ret.type_name = "struct SwiftTriple";
    proto.ret.abi_class_hint = "tuple";
    proto.ret.bits = 192u;
    proto.ret.bytes = 24u;
    proto.ret.has_layout = false;
    proto.ret.members = nullptr;
    proto.ret.member_count = 0u;

    hex::decomp::ir::materialize_call_abi(
        hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64, 0x100004000ULL, proto, mat);
    assert(mat.ret.kind == hex::decomp::ir::CallReturnKind::SWIFT_MULTI);
    assert(mat.ret.reg_count == 3u && mat.gp_ret_mask == (0x07u | (1u << 21)));
    assert(mat.ret.swift_throws && mat.ret.swift_error_reg == 21u);

    HexIrHandle h = 0u;
    assert(store.create(0u, &h) == HEX_OK);
    uint32_t b0 = 0u;
    assert(store.add_block(h, &b0) == HEX_OK);
    uint32_t next_var = 100u;
    assert(hex::decomp::ir::emit_call_abi_to_ir(store, h, b0, next_var, mat, &next_var) == HEX_OK);
    assert(mat.ret.ir_value_ids[0] != HEX_IR_NONE);
    assert(mat.ret.ir_value_ids[1] != HEX_IR_NONE);
    assert(mat.ret.ir_value_ids[2] != HEX_IR_NONE);
    assert(store.release(h) == HEX_OK);
  }
}

void test_darwin_int128_odd_gp_vs_aapcs64_even_gp() {
  hex::abi::TypeDesc args[3] = {};
  args[0].type_name = "int64_t";
  args[0].bits = 64u;
  args[0].bytes = 8u;
  args[0].is_signed = hex::abi::TriBool::TRUE_VAL;
  args[1].type_name = "__int128";
  args[1].bits = 128u;
  args[1].bytes = 16u;
  args[1].alignment = 16u;
  args[1].is_signed = hex::abi::TriBool::TRUE_VAL;
  args[2].type_name = "int32_t";
  args[2].bits = 32u;
  args[2].bytes = 4u;
  args[2].is_signed = hex::abi::TriBool::TRUE_VAL;

  hex::abi::CallPrototype proto{};
  proto.has_args = true;
  proto.args = args;
  proto.arg_count = 3u;
  proto.fixed_param_count = -1;

  // Positive (Darwin ARM64): Apple ABI allows odd start x1, x2 for __int128.
  hex::abi::ClassifiedCallArgs ca_darwin{};
  hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_ARM64, proto, ca_darwin);
  assert(!ca_darwin.partial && ca_darwin.arg_count == 3u);
  assert(ca_darwin.args[0].reg_count == 1u && ca_darwin.args[0].regs[0].index == 0u);
  assert(ca_darwin.args[1].reg_count == 2u &&
         ca_darwin.args[1].regs[0].index == 1u &&
         ca_darwin.args[1].regs[1].index == 2u);
  assert(ca_darwin.args[2].reg_count == 1u && ca_darwin.args[2].regs[0].index == 3u);

  // Contrast (AAPCS64): rule C.8 rounds NGRN up to even x2, x3 for 16B natural alignment.
  hex::abi::ClassifiedCallArgs ca_aapcs{};
  hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::AAPCS64, proto, ca_aapcs);
  assert(!ca_aapcs.partial && ca_aapcs.arg_count == 3u);
  assert(ca_aapcs.args[0].reg_count == 1u && ca_aapcs.args[0].regs[0].index == 0u);
  assert(ca_aapcs.args[1].reg_count == 2u &&
         ca_aapcs.args[1].regs[0].index == 2u &&
         ca_aapcs.args[1].regs[1].index == 3u);
  assert(ca_aapcs.args[2].reg_count == 1u && ca_aapcs.args[2].regs[0].index == 4u);
}

// PR #10016 review thread 4838360524. After `gp` x arguments, a 16-byte
// aggregate (one uint64_t member, 8 bytes of trailing padding, 16-byte
// alignment) physically needs two GP registers. With x7 the only one left it
// goes to the stack at offset 0 (AAPCS64 C.13; Darwin does not round NGRN);
// the trailing int64_t then goes to the stack too. With two registers left the
// padded register layout stays fail-closed (UNKNOWN).
void test_darwin_padded_aggregate_overflows_to_stack() {
  const auto require = [](bool ok, const char* what) {
    if (ok) return;
    std::fprintf(stderr, "[FAIL] darwin padded aggregate: %s\n", what);
    std::abort();
  };
  hex::abi::MemberDesc member{};
  member.type_name = "uint64_t";
  member.bits = 64u;
  member.bytes = 8u;
  member.byte_offset = 0u;
  member.alignment = 8u;
  hex::abi::PaddingSpan pad{8u, 8u};
  for (const uint32_t leading : {7u, 6u}) {
    hex::abi::TypeDesc args[9] = {};
    for (uint32_t k = 0u; k < leading; ++k) {
      args[k].type_name = "uint64_t";
      args[k].bits = 64u;
      args[k].bytes = 8u;
    }
    hex::abi::TypeDesc& agg = args[leading];
    agg.type_name = "struct Padded16";
    agg.bits = 64u;
    agg.bytes = 16u;
    agg.has_explicit_bytes = true;
    agg.alignment = 16u;
    agg.is_aggregate = hex::abi::TriBool::TRUE_VAL;
    agg.has_layout = true;
    agg.members = &member;
    agg.member_count = 1u;
    agg.padding = &pad;
    agg.padding_count = 1u;
    hex::abi::TypeDesc& tail = args[leading + 1u];
    tail.type_name = "int64_t";
    tail.bits = 64u;
    tail.bytes = 8u;
    tail.is_signed = hex::abi::TriBool::TRUE_VAL;
    hex::abi::CallPrototype proto{};
    proto.has_args = true;
    proto.args = args;
    proto.arg_count = leading + 2u;
    proto.fixed_param_count = -1;
    hex::abi::ClassifiedCallArgs ca{};
    hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_ARM64, proto, ca);
    require(ca.arg_count == leading + 2u, "argument count");
    const hex::abi::ClassifiedArg& a = ca.args[leading];
    if (leading == 7u) {
      require(!ca.partial, "x7 overflow is fully determined");
      require(a.location == hex::abi::ArgLocation::STACK, "aggregate on the stack");
      require(a.stack_offset == 0u, "aggregate at stack offset 0");
      require(a.reg_count == 0u, "aggregate uses no register");
      const hex::abi::ClassifiedArg& t = ca.args[leading + 1u];
      require(t.location == hex::abi::ArgLocation::STACK && t.stack_offset == 16u,
              "trailing int64_t after the 16-byte stack copy");
    } else {
      require(a.location == hex::abi::ArgLocation::UNKNOWN, "padded register layout stays unknown");
    }
  }
}

void test_darwin_variadic_stack_overalignment() {
  const uint32_t alignments[] = {8u,16u,32u};
  for (uint32_t alignment : alignments) {
    hex::abi::TypeDesc args[4]{};
    args[0].type_name = "int"; args[0].bits = 32u; args[0].bytes = 4u;
    for (uint32_t i = 1; i < 4; ++i) {
      args[i].type_name = i == 3 ? "void*" : "u64";
      args[i].bits = 64u; args[i].bytes = 8u;
    }
    args[2].alignment = alignment;
    hex::abi::CallPrototype proto{};
    proto.args = args; proto.arg_count = 4u; proto.has_args = true;
    proto.variadic = true; proto.fixed_param_count = 1;
    hex::abi::ClassifiedCallArgs out{};
    hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_ARM64, proto, out);
    assert(out.arg_count == 4u && out.args[1].stack_offset == 0u);
    if (alignment == 32u) {
      assert(out.args[2].location == hex::abi::ArgLocation::UNKNOWN);
      assert(out.args[2].reason && std::string(out.args[2].reason) == "darwin-arm64-stack-overalignment-not-proven");
      assert(out.args[3].location == hex::abi::ArgLocation::UNKNOWN);
    } else {
      assert(out.args[2].stack_offset == alignment);
      assert(out.args[3].stack_offset == alignment + 8u);
    }
  }
}

void test_r2_abi_boundary_regressions() {
  using namespace hex::abi;

  // 1. Nested HFA preserves over-aligned leaf/member alignment (align=16 AAPCS64 Rule C.12, align=32 Darwin guard)
  {
    MemberDesc flat16[4]{};
    for (uint32_t i = 0; i < 4; ++i) {
      flat16[i].type_name = "float";
      flat16[i].bits = 32u;
      flat16[i].bytes = 4u;
      flat16[i].byte_offset = i * 4u;
      flat16[i].alignment = (i == 0u) ? 16u : 4u;
    }
    MemberDesc nest16{};
    nest16.type_name = "struct Inner16";
    nest16.bits = 128u;
    nest16.bytes = 16u;
    nest16.byte_offset = 0u;
    nest16.alignment = 16u;
    nest16.sub_members = flat16;
    nest16.sub_member_count = 4u;

    TypeDesc args[2]{};
    args[0].type_name = "int"; args[0].bits = 32u; args[0].bytes = 4u;
    args[1].type_name = "struct Nested16";
    args[1].bits = 128u; args[1].bytes = 16u; args[1].alignment = 0u;
    args[1].has_layout = true; args[1].members = &nest16; args[1].member_count = 1u;
    CallPrototype proto{}; proto.has_args = true; proto.arg_count = 2u; proto.args = args;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.args[1].location == ArgLocation::REGISTERS);
    assert(out.args[1].reg_count == 2u);
    assert(out.args[1].regs[0].index == 2u && out.args[1].regs[1].index == 3u);
    assert(out.args[1].alignment_bytes == 16u);

    // Physically invalid 16B struct with align=32 (16 % 32 != 0) must fail closed on layout validation.
    MemberDesc flat32_bad[4]{};
    for (uint32_t i = 0; i < 4; ++i) {
      flat32_bad[i] = flat16[i];
      if (i == 0u) flat32_bad[i].alignment = 32u;
    }
    MemberDesc nest32_bad = nest16;
    nest32_bad.alignment = 32u;
    nest32_bad.sub_members = flat32_bad;

    TypeDesc d_bad_args[9]{};
    for (uint32_t i = 0; i < 8; ++i) { d_bad_args[i].type_name = "uint64_t"; d_bad_args[i].bits = 64u; d_bad_args[i].bytes = 8u; }
    d_bad_args[8].type_name = "struct Nest32Bad";
    d_bad_args[8].bits = 128u; d_bad_args[8].bytes = 16u; d_bad_args[8].alignment = 0u;
    d_bad_args[8].has_layout = true; d_bad_args[8].members = &nest32_bad; d_bad_args[8].member_count = 1u;
    CallPrototype d_bad_proto{}; d_bad_proto.has_args = true; d_bad_proto.arg_count = 9u; d_bad_proto.args = d_bad_args;
    ClassifiedCallArgs d_bad_out{};
    classify_arguments(Arm64AbiVariant::DARWIN_ARM64, d_bad_proto, d_bad_out);
    assert(d_bad_out.args[8].location == ArgLocation::UNKNOWN);
    assert(d_bad_out.args[8].partial);
    assert(d_bad_out.args[8].reason && std::string(d_bad_out.args[8].reason) == "darwin-arm64-aggregate-size-layout-not-proven");

    // Physically valid 32B alignas(32) nested HFA (4x double) spilled to Darwin stack must hit overalignment guard.
    MemberDesc flat32[4]{};
    for (uint32_t i = 0; i < 4; ++i) {
      flat32[i].type_name = "double";
      flat32[i].bits = 64u;
      flat32[i].bytes = 8u;
      flat32[i].byte_offset = i * 8u;
      flat32[i].alignment = (i == 0u) ? 32u : 8u;
    }
    MemberDesc nest32{};
    nest32.type_name = "struct Inner32";
    nest32.bits = 256u;
    nest32.bytes = 32u;
    nest32.byte_offset = 0u;
    nest32.alignment = 32u;
    nest32.sub_members = flat32;
    nest32.sub_member_count = 4u;

    TypeDesc d_args[9]{};
    for (uint32_t i = 0; i < 8; ++i) { d_args[i].type_name = "double"; d_args[i].bits = 64u; d_args[i].bytes = 8u; }
    d_args[8].type_name = "struct Nest32";
    d_args[8].is_hfa = TriBool::TRUE_VAL;
    d_args[8].bits = 256u; d_args[8].bytes = 32u; d_args[8].alignment = 0u;
    d_args[8].has_layout = true; d_args[8].members = &nest32; d_args[8].member_count = 1u;
    CallPrototype d_proto{}; d_proto.has_args = true; d_proto.arg_count = 9u; d_proto.args = d_args;
    ClassifiedCallArgs d_out{};
    classify_arguments(Arm64AbiVariant::DARWIN_ARM64, d_proto, d_out);
    assert(d_out.args[8].location == ArgLocation::UNKNOWN);
    assert(d_out.args[8].partial);
    assert(d_out.args[8].reason && std::string(d_out.args[8].reason) == "darwin-arm64-stack-overalignment-not-proven");
  }

  // 2. HFA return uint32_t multiplication wrap & non-FP element width rejected
  {
    CallPrototype proto{};
    proto.has_return = true;
    proto.ret.type_name = "BogusHfa";
    proto.ret.is_hfa = TriBool::TRUE_VAL;
    proto.ret.bits = 64u;
    proto.ret.bytes = 8u;
    proto.ret.member_count = 4u;
    proto.ret.element_bits = 0x40000010u;
    ClassifiedReturn out{};
    classify_call_return(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.partial && out.reg_count == 0u);

    proto.ret.type_name = "OddHfa";
    proto.ret.bits = 48u;
    proto.ret.bytes = 6u;
    proto.ret.member_count = 2u;
    proto.ret.element_bits = 24u;
    ClassifiedReturn out24{};
    classify_call_return(Arm64AbiVariant::AAPCS64, proto, out24);
    assert(out24.partial && out24.reg_count == 0u);
  }

  // 3. Flat struct { int a, b; } with is_hfa=TRUE_VAL must NOT be classified as exact HFA
  {
    MemberDesc ints[2]{};
    ints[0].type_name = "int"; ints[0].bits = 32u; ints[0].bytes = 4u; ints[0].byte_offset = 0u; ints[0].alignment = 4u;
    ints[1].type_name = "int"; ints[1].bits = 32u; ints[1].bytes = 4u; ints[1].byte_offset = 4u; ints[1].alignment = 4u;
    TypeDesc arg{};
    arg.type_name = "struct IntPair";
    arg.is_hfa = TriBool::TRUE_VAL;
    arg.bits = 64u; arg.bytes = 8u; arg.alignment = 4u;
    arg.has_layout = true; arg.members = ints; arg.member_count = 2u;
    CallPrototype proto{}; proto.has_args = true; proto.arg_count = 1u; proto.args = &arg;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.args[0].partial && !out.args[0].exact);
  }

  // 4. Flat struct with desc.alignment < m.alignment contradiction rejected
  {
    MemberDesc mems[2]{};
    mems[0].type_name = "uint64_t"; mems[0].bits = 64u; mems[0].bytes = 8u; mems[0].byte_offset = 0u; mems[0].alignment = 8u;
    mems[1].type_name = "uint64_t"; mems[1].bits = 64u; mems[1].bytes = 8u; mems[1].byte_offset = 8u; mems[1].alignment = 8u;
    TypeDesc arg{};
    arg.type_name = "struct BadAlign";
    arg.bits = 128u; arg.bytes = 16u; arg.alignment = 4u; // contradicts member alignment 8
    arg.has_layout = true; arg.members = mems; arg.member_count = 2u;
    CallPrototype proto{}; proto.has_args = true; proto.arg_count = 1u; proto.args = &arg;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.args[0].partial && !out.args[0].exact);
  }

  // 5. Fixed-length non-FP array member in flat struct expands full array span
  {
    MemberDesc arr{};
    arr.type_name = "uint32_t";
    arr.bits = 32u; arr.bytes = 4u; arr.byte_offset = 0u; arr.alignment = 4u;
    arr.array_count = 4u; arr.element_stride = 4u;
    TypeDesc arg{};
    arg.type_name = "struct U32x4";
    arg.bits = 128u; arg.bytes = 16u; arg.alignment = 4u;
    arg.has_layout = true; arg.members = &arr; arg.member_count = 1u;
    CallPrototype proto{}; proto.has_args = true; proto.arg_count = 1u; proto.args = &arg;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.args[0].exact && out.args[0].location == ArgLocation::REGISTERS && out.args[0].reg_count == 2u);
  }
}


void test_r4_abi_classifier_regressions() {
  using namespace hex::abi;

  // 1. Pointer-to-float (`float *`) must NEVER pass is_fp_leaf_type as HFA
  {
    MemberDesc mems[2]{};
    mems[0].bits = 64u; mems[0].bytes = 8u; mems[0].byte_offset = 0u; mems[0].alignment = 8u; mems[0].type_name = "float *";
    mems[1].bits = 64u; mems[1].bytes = 8u; mems[1].byte_offset = 8u; mems[1].alignment = 8u; mems[1].type_name = "float *";
    TypeDesc td{};
    td.type_name = "struct PtrPair";
    td.bits = 128u; td.bytes = 16u; td.alignment = 8u;
    td.is_hfa = TriBool::TRUE_VAL;
    td.members = mems; td.member_count = 2u;
    CallPrototype proto{}; proto.args = &td; proto.arg_count = 1u; proto.has_args = true;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.partial && out.src_count == 0u);
  }

  // 2. Pointer-to-vector (`float32x4_t *`) must NEVER pass is_vec_leaf_type as HVA
  {
    MemberDesc mems[2]{};
    mems[0].bits = 64u; mems[0].bytes = 8u; mems[0].byte_offset = 0u; mems[0].alignment = 8u; mems[0].type_name = "float32x4_t *";
    mems[1].bits = 64u; mems[1].bytes = 8u; mems[1].byte_offset = 8u; mems[1].alignment = 8u; mems[1].type_name = "float32x4_t *";
    TypeDesc td{};
    td.type_name = "struct VecPtrPair";
    td.bits = 128u; td.bytes = 16u; td.alignment = 8u;
    td.is_hva = TriBool::TRUE_VAL;
    td.members = mems; td.member_count = 2u;
    CallPrototype proto{}; proto.args = &td; proto.arg_count = 1u; proto.has_args = true;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.partial && out.src_count == 0u);
  }

  // 3. Non-FP struct with abi_class_hint="hfa" (without is_hfa=TRUE_VAL) must be rejected
  {
    MemberDesc mems[2]{};
    mems[0].bits = 32u; mems[0].bytes = 4u; mems[0].byte_offset = 0u; mems[0].alignment = 4u; mems[0].type_name = "int32_t";
    mems[1].bits = 32u; mems[1].bytes = 4u; mems[1].byte_offset = 4u; mems[1].alignment = 4u; mems[1].type_name = "int32_t";
    TypeDesc td{};
    td.type_name = "struct IntPair";
    td.abi_class_hint = "hfa";
    td.bits = 64u; td.bytes = 8u; td.alignment = 4u;
    td.members = mems; td.member_count = 2u;
    CallPrototype proto{}; proto.args = &td; proto.arg_count = 1u; proto.has_args = true;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.partial && out.src_count == 0u);
  }

  // 4. Darwin ARM64 64-bit `long double` flat HFA must be accepted as HFA (v0, v1)
  {
    MemberDesc mems[2]{};
    mems[0].bits = 64u; mems[0].bytes = 8u; mems[0].byte_offset = 0u; mems[0].alignment = 8u; mems[0].type_name = "long double";
    mems[1].bits = 64u; mems[1].bytes = 8u; mems[1].byte_offset = 8u; mems[1].alignment = 8u; mems[1].type_name = "long double";
    TypeDesc td{};
    td.type_name = "struct DarwinLongDoublePair";
    td.bits = 128u; td.bytes = 16u; td.alignment = 8u;
    td.is_hfa = TriBool::TRUE_VAL;
    td.members = mems; td.member_count = 2u;
    CallPrototype proto{}; proto.args = &td; proto.arg_count = 1u; proto.has_args = true;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::DARWIN_ARM64, proto, out);
    assert(!out.partial && out.src_count == 2u && out.srcs[0].abi_class == AbiClass::HFA);
  }

  // 5. AAPCS64 64-bit `long double` flat HFA must still be rejected (AAPCS64 long double is 128-bit)
  {
    MemberDesc mems[2]{};
    mems[0].bits = 64u; mems[0].bytes = 8u; mems[0].byte_offset = 0u; mems[0].alignment = 8u; mems[0].type_name = "long double";
    mems[1].bits = 64u; mems[1].bytes = 8u; mems[1].byte_offset = 8u; mems[1].alignment = 8u; mems[1].type_name = "long double";
    TypeDesc td{};
    td.type_name = "struct BadAapcsLongDoublePair";
    td.bits = 128u; td.bytes = 16u; td.alignment = 8u;
    td.is_hfa = TriBool::TRUE_VAL;
    td.members = mems; td.member_count = 2u;
    CallPrototype proto{}; proto.args = &td; proto.arg_count = 1u; proto.has_args = true;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.partial && out.src_count == 0u);
  }

  // 6. R6 regression: reference-to-vector (`float32x4_t &`) and non-vector struct (`struct my_x4_t`)
  //    must NEVER pass is_vec_leaf_type as HVA
  for (const char* bad_vec : {"float32x4_t &", "struct my_x4_t", "float32x4_t[1]"}) {
    MemberDesc mems[2]{};
    const uint32_t bits = (bad_vec[11] == '[') ? 128u : 64u;
    const uint32_t bytes = bits / 8u;
    mems[0].bits = bits; mems[0].bytes = bytes; mems[0].byte_offset = 0u; mems[0].alignment = bytes; mems[0].type_name = bad_vec;
    mems[1].bits = bits; mems[1].bytes = bytes; mems[1].byte_offset = bytes; mems[1].alignment = bytes; mems[1].type_name = bad_vec;
    TypeDesc td{};
    td.type_name = "struct BadVecLeaf";
    td.bits = bits * 2u; td.bytes = bytes * 2u; td.alignment = bytes;
    td.is_hva = TriBool::TRUE_VAL;
    td.members = mems; td.member_count = 2u;
    CallPrototype proto{}; proto.args = &td; proto.arg_count = 1u; proto.has_args = true;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(out.partial && out.src_count == 0u);
  }

  // 7. R6 regression: cv-qualified legitimate 128-bit NEON leaf (`const float32x4_t`) still passes HVA
  {
    MemberDesc mems[2]{};
    mems[0].bits = 128u; mems[0].bytes = 16u; mems[0].byte_offset = 0u; mems[0].alignment = 16u; mems[0].type_name = "const float32x4_t";
    mems[1].bits = 128u; mems[1].bytes = 16u; mems[1].byte_offset = 16u; mems[1].alignment = 16u; mems[1].type_name = "float32x4_t const";
    TypeDesc td{};
    td.type_name = "struct ValidVecPair";
    td.bits = 256u; td.bytes = 32u; td.alignment = 16u;
    td.is_hva = TriBool::TRUE_VAL;
    td.members = mems; td.member_count = 2u;
    CallPrototype proto{}; proto.args = &td; proto.arg_count = 1u; proto.has_args = true;
    ClassifiedCallArgs out{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, out);
    assert(!out.partial && out.src_count == 2u && out.srcs[0].abi_class == AbiClass::HVA);
  }
}

// AUDIT-R2-D-01: the by-value ABI of a proven aggregate must not
// depend on whether its tag happens to be a generic pointer keyword.
void test_pointer_spelling_cannot_override_aggregate() {
  using namespace hex::abi;
  MemberDesc fields[3]{};
  for (uint32_t i = 0; i < 3u; ++i) {
    fields[i].type_name = "uint64_t";
    fields[i].bits = 64u;
    fields[i].bytes = 8u;
    fields[i].alignment = 8u;
    fields[i].byte_offset = 8u * i;
  }
  TypeDesc type{};
  type.bits = 192u;
  type.bytes = 24u;
  type.alignment = 8u;
  type.has_layout = true;
  type.has_explicit_bytes = true;
  type.members = fields;
  type.member_count = 3u;
  type.is_aggregate = TriBool::TRUE_VAL;
  CallPrototype proto{};
  proto.has_args = true;
  proto.arg_count = 1u;
  proto.args = &type;
  proto.has_return = true;
  for (const auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
    for (const auto* spelling : {"struct Chunk", "struct Block", "struct Object"}) {
      for (const auto metadata : {TriBool::FALSE_VAL, TriBool::UNSET}) {
        type.type_name = spelling;
        type.is_pointer = metadata;
        proto.ret = type;
        ClassifiedCallArgs args{};
        ClassifiedReturn ret{};
        classify_arguments(abi, proto, args);
        classify_call_return(abi, proto, ret);
        assert(args.arg_count == 1u && !args.partial);
        assert(args.args[0].abi_class == AbiClass::AGGREGATE_INDIRECT_COPY);
        assert(args.args[0].aggregate && args.args[0].pointee_bits == 192u);
        assert(!ret.partial && ret.indirect && ret.aggregate);
        assert(ret.hidden_result_ptr_reg == 8u);
      }
    }
  }
  type = {};
  type.type_name = "struct Block *";
  type.bits = 64u;
  for (const auto metadata : {TriBool::TRUE_VAL, TriBool::UNSET}) {
    type.is_pointer = metadata;
    proto.ret = type;
    ClassifiedCallArgs args{};
    ClassifiedReturn ret{};
    classify_arguments(Arm64AbiVariant::AAPCS64, proto, args);
    classify_call_return(Arm64AbiVariant::AAPCS64, proto, ret);
    assert(args.arg_count == 1u && args.args[0].pointer && !args.args[0].aggregate);
    assert(ret.abi_class == AbiClass::POINTER && !ret.indirect && !ret.aggregate);
  }
}

// AUDIT-R2-D-02 and AUDIT-R1-D-006: use stack placement and exact signed tokens.
void test_arg_signed_metadata() {
  using namespace hex::abi;
  MemberDesc members[3]{};
  for (uint32_t i = 0; i < 3u; ++i) {
    members[i].type_name = "uint64_t";
    members[i].bits = 64u;
    members[i].bytes = 8u;
    members[i].alignment = 8u;
    members[i].byte_offset = i * 8u;
  }
  TypeDesc wide{};
  wide.type_name = "struct Chunk";
  wide.bits = 192u;
  wide.bytes = 24u;
  wide.alignment = 8u;
  wide.is_aggregate = TriBool::TRUE_VAL;
  wide.has_layout = true;
  wide.has_explicit_bytes = true;
  wide.members = members;
  wide.member_count = 3u;
  for (const auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
    TypeDesc params[9]{};
    CallPrototype proto{};
    proto.has_args = true;
    proto.args = params;
    for (uint32_t i = 0u; i < 8u; ++i) {
      params[i].type_name = "uint64_t";
      params[i].bits = 64u;
    }
    params[8] = wide;
    proto.arg_count = 9u;
    ClassifiedCallArgs args{};
    classify_arguments(abi, proto, args);
    assert(args.arg_count == 9u && !args.partial);
    assert(args.args[8].abi_class == AbiClass::AGGREGATE_INDIRECT_COPY);
    assert(args.args[8].location == ArgLocation::STACK && args.total_stack_bytes == 8u);
    assert(args.stack_args_may_contain_pointers);

    params[0] = wide;
    proto.arg_count = 1u;
    classify_arguments(abi, proto, args);
    assert(args.arg_count == 1u && !args.partial);
    assert(args.args[0].abi_class == AbiClass::AGGREGATE_INDIRECT_COPY);
    assert(args.args[0].location == ArgLocation::REGISTER && args.total_stack_bytes == 0u);
    assert(!args.stack_args_may_contain_pointers);
  }

  struct SignedCase { const char* name; TriBool explicit_signed; bool expected; };
  const SignedCase signed_cases[] = {
      {"int", TriBool::UNSET, true},
      {"int32_t", TriBool::UNSET, true},
      {"__int128", TriBool::UNSET, true},
      {"short", TriBool::UNSET, true},
      {"Interval", TriBool::UNSET, false},
      {"const int32_t", TriBool::UNSET, true},
      {"long int const", TriBool::UNSET, true},
      {"long long", TriBool::UNSET, true},
      {"signed char", TriBool::UNSET, true},
      {"signed __int64", TriBool::UNSET, true},
      {"signed __int128", TriBool::UNSET, true},
      {"const signed __int128", TriBool::UNSET, true},
      {"unsigned __int128", TriBool::UNSET, false},
      {"signed __int128", TriBool::FALSE_VAL, false},
      {"const int_least32_t", TriBool::UNSET, true},
      {"int_fast64_t", TriBool::UNSET, true},
      {"unsigned long int", TriBool::UNSET, false},
      {"ssize_t", TriBool::UNSET, true},
      {"const ptrdiff_t", TriBool::UNSET, true},
      {"CGPoint", TriBool::UNSET, false},
      {"NSPoint", TriBool::UNSET, false},
      {"ui::Point", TriBool::UNSET, false},
      {"MyInteger", TriBool::UNSET, false},
      {"long double", TriBool::UNSET, false},
      {"NamedInteger", TriBool::TRUE_VAL, true},
      {"int32_t", TriBool::FALSE_VAL, false},
  };
  TypeDesc param{};
  CallPrototype proto{};
  proto.has_args = true;
  proto.arg_count = 1u;
  proto.args = &param;
  for (const auto& c : signed_cases) {
    param.type_name = c.name;
    param.bits = std::strstr(c.name, "__int128") ? 128u : 64u;
    param.is_signed = c.explicit_signed;
    proto.has_return = true;
    proto.ret = param;
    hex::decomp::ir::IrCallSiteMaterialization ir_call{};
    hex::decomp::ir::materialize_call_abi(Arm64AbiVariant::DARWIN_ARM64, 0, proto, ir_call);
    assert(ir_call.arg_count == 1u && ir_call.args[0].kind != hex::decomp::ir::CallArgBindingKind::UNKNOWN);
    assert(ir_call.args[0].is_signed == c.expected);
    // PR #10194 D4-R9-001. A missing signed field follows the same
    // complete type spelling on return as on input.
    assert(ir_call.ret.is_signed == c.expected);
  }
  for (const auto& c : {SignedCase{"short", TriBool::UNSET, true},
                        SignedCase{"Interval", TriBool::UNSET, false},
                        SignedCase{"unsigned short", TriBool::UNSET, false}}) {
    param.type_name = c.name;
    param.bits = 16;
    param.is_signed = c.explicit_signed;
    ClassifiedCallArgs classified{};
    classify_arguments(Arm64AbiVariant::DARWIN_ARM64, proto, classified);
    assert(classified.arg_count == 1 && classified.args[0].caller_extended);
    assert(classified.args[0].extension == (c.expected ? CallerExtension::SIGN_EXTEND_32
                                                      : CallerExtension::ZERO_EXTEND_32));
  }

  for (const char* name : {"struct StatePoint", "struct uint_pair", "struct signed_result"}) {
    wide.type_name = name;
    proto.args = &wide;
    hex::decomp::ir::IrCallSiteMaterialization ir_call{};
    hex::decomp::ir::materialize_call_abi(Arm64AbiVariant::DARWIN_ARM64, 0, proto, ir_call);
    assert(ir_call.arg_count == 1u && ir_call.args[0].is_aggregate && ir_call.args[0].kind != hex::decomp::ir::CallArgBindingKind::UNKNOWN);
    assert(!ir_call.args[0].is_signed);
  }
}

}  // namespace

void test_arm64_wasm_layout_and_aliases() {
  using namespace hex::abi;
  TypeDesc t{};
  CallPrototype p{};
  p.has_args = p.has_return = true;
  p.fixed_param_count = -1;
  p.arg_count = 1;
  p.args = &t;
  ClassifiedCallArgs a{};
  ClassifiedReturn r{};
  for (auto abi : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
    for (auto name : {"float_bits", "double_word", "__fp16_bits", "VectorClock", "StructOffset", "InternalId"}) {
      t = {};
      t.type_name = name;
      t.bits = 16;
      t.bytes = 2;
      p.ret = t;
      classify_arguments(abi, p, a);
      assert(a.src_count == 1 && a.srcs[0].reg.bank == RegBank::GP && !a.args[0].aggregate);
      if (abi == Arm64AbiVariant::DARWIN_ARM64) assert(a.args[0].extension == CallerExtension::ZERO_EXTEND_32);
      classify_call_return(abi, p, r);
      assert(r.reg_count == 1 && r.regs[0].bank == RegBank::GP && r.bytes == 2);
    }
    for (auto name : {"float", "const double", "void *", "simd_float4"}) {
      t = {};
      t.type_name = name;
      t.bits = !strcmp(name,"float") ? 32 : !strcmp(name, "simd_float4") ? 128 : 64;
      t.bytes = t.bits / 8;
      p.ret = t;
      classify_function_return(abi, p, r);
      assert(r.reg_count == 1 && r.bytes == t.bytes);
      assert(r.regs[0].bank == (!strcmp(name,"void *") ? RegBank::GP : RegBank::FP));
    }
    // PR #10198: a tag named vector does not change integer members to SIMD.
    MemberDesc pair[2]{};
    for (unsigned i = 0; i < 2; ++i) {
      pair[i].type_name = "uint64_t";
      pair[i].bits = 64;
      pair[i].bytes = pair[i].alignment = 8;
      pair[i].byte_offset = i * 8;
    }
    t = {};
    t.type_name = "struct vector";
    t.bits = 128;
    t.bytes = 16;
    t.alignment = 8;
    t.has_explicit_bytes = t.has_layout = true;
    t.members = pair;
    t.member_count = 2;
    p.ret = t;
    const auto check_pair = [&r] {
      assert(r.aggregate && r.abi_class == AbiClass::AGGREGATE && r.reg_count == 2);
      assert(r.regs[0].bank == RegBank::GP && r.regs[0].index == 0);
      assert(r.regs[1].bank == RegBank::GP && r.regs[1].index == 1);
    };
    classify_call_return(abi, p, r);
    check_pair();
    classify_function_return(abi, p, r);
    check_pair();
    MemberDesc fields[3]{};
    for (unsigned i=0;i<3;++i) {
      fields[i].type_name = "float";
      fields[i].bits = 32;
      fields[i].bytes = fields[i].alignment = 4;
      fields[i].byte_offset = 4 * i;
    }
    t = {};
    t.type_name = "struct Point";
    t.bits = 96;
    t.bytes = 12;
    t.alignment = 4;
    t.has_explicit_bytes = t.has_layout = true;
    t.members = fields;
    t.member_count = 3;
    for (const char* last : {"float", "int", ""}) {
      fields[2].type_name = *last ? last : nullptr;
      const bool hfa = !strcmp(last, "float");
      p.ret = t;
      classify_arguments(abi, p, a);
      classify_call_return(abi, p, r);
      assert(a.src_count == (hfa ? 3u : 2u) && r.reg_count == a.src_count);
      for (unsigned i=0;i<a.src_count;i++) {
        assert(a.srcs[i].reg.bank == (hfa ? RegBank::FP : RegBank::GP));
        assert(r.regs[i].bank == a.srcs[i].reg.bank && r.regs[i].index == i);
      }
    }
    fields[2].type_name = "float";
    t.is_hfa = TriBool::FALSE_VAL;
    classify_arguments(abi, p, a);
    assert(a.src_count == 2 && a.srcs[0].reg.bank == RegBank::GP);
  }
}

int main() {
  test_arm64_wasm_layout_and_aliases();
  test_arg_signed_metadata();
  test_pointer_spelling_cannot_override_aggregate();
  test_darwin_variadic_stack_overalignment();
  test_r2_abi_boundary_regressions();
  test_r4_abi_classifier_regressions();
  const uint32_t aapcs_passed = run_abi_vector_file(
      "tests/fixtures/abi-vectors/arm64-aapcs64.json",
      hex::abi::Arm64AbiVariant::AAPCS64);
  assert(aapcs_passed == 83u);

  const uint32_t darwin_passed = run_abi_vector_file(
      "tests/fixtures/abi-vectors/arm64-darwin.json",
      hex::abi::Arm64AbiVariant::DARWIN_ARM64);
  assert(darwin_passed == 83u);

  test_qualified_long_double_spelling();
  {
    // Darwin 64-bit long double[2] array HFA must be accepted, while 128-bit must be rejected.
    hex::abi::MemberDesc arr64{};
    arr64.type_name = "long double";
    arr64.bits = 64u;
    arr64.bytes = 8u;
    arr64.alignment = 8u;
    arr64.byte_offset = 0u;
    arr64.array_count = 2u;
    arr64.element_stride = 8u;

    hex::abi::TypeDesc td64{};
    td64.type_name = "struct DarwinLdArr64";
    td64.bits = 128u;
    td64.bytes = 16u;
    td64.alignment = 8u;
    td64.is_aggregate = hex::abi::TriBool::TRUE_VAL;
    td64.is_hfa = hex::abi::TriBool::TRUE_VAL;
    td64.members = &arr64;
    td64.member_count = 1u;

    hex::abi::CallPrototype proto64{};
    proto64.args = &td64;
    proto64.arg_count = 1u;
    proto64.has_args = true;
    proto64.ret = td64;
    proto64.has_return = true;
    hex::abi::ClassifiedCallArgs args64{};
    hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_ARM64, proto64, args64);
    assert(args64.partial == 0u && args64.src_count == 2u);
    assert(args64.srcs[0].abi_class == hex::abi::AbiClass::HFA);

    hex::abi::ClassifiedReturn ret64{};
    hex::abi::classify_call_return(hex::abi::Arm64AbiVariant::DARWIN_ARM64, proto64, ret64);
    assert(ret64.partial == 0u && ret64.abi_class == hex::abi::AbiClass::HFA && ret64.reg_count == 2u);

    // Flattened physical leaf class must agree with explicit HFA/HVA metadata.
    auto check_flat_kind = [](hex::abi::TypeDesc td, bool hfa, bool expected_partial) {
      td.is_hfa = hfa ? hex::abi::TriBool::TRUE_VAL : hex::abi::TriBool::FALSE_VAL;
      td.is_hva = hfa ? hex::abi::TriBool::FALSE_VAL : hex::abi::TriBool::TRUE_VAL;
      hex::abi::CallPrototype p{};
      p.args = &td;
      p.arg_count = 1u;
      p.has_args = true;
      p.ret = td;
      p.has_return = true;
      hex::abi::ClassifiedCallArgs a{};
      hex::abi::ClassifiedReturn r{};
      hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_ARM64, p, a);
      hex::abi::classify_call_return(hex::abi::Arm64AbiVariant::DARWIN_ARM64, p, r);
      assert((a.partial != 0u) == expected_partial);
      assert((r.partial != 0u) == expected_partial);
      if (!expected_partial) {
        const auto cls = hfa ? hex::abi::AbiClass::HFA : hex::abi::AbiClass::HVA;
        assert(a.src_count == 2u && a.srcs[0].abi_class == cls);
        assert(r.reg_count == 2u && r.abi_class == cls);
      }
    };
    check_flat_kind(td64, true, false);
    check_flat_kind(td64, false, true);
    hex::abi::MemberDesc vec = arr64;
    vec.type_name = "float32x4_t";
    vec.bits = 128u;
    vec.bytes = 16u;
    vec.alignment = 16u;
    vec.element_stride = 16u;
    hex::abi::TypeDesc tdvec = td64;
    tdvec.type_name = "struct DarwinVecArr";
    tdvec.bits = 256u;
    tdvec.bytes = 32u;
    tdvec.alignment = 16u;
    tdvec.members = &vec;
    check_flat_kind(tdvec, false, false);
    check_flat_kind(tdvec, true, true);

    // Swift's four-GPR aggregate fallback must not erase a failed HFA/HVA proof.
    for (uint32_t count : {2u, 4u}) {
      hex::abi::MemberDesc array = arr64;
      array.array_count = count;
      for (bool textual : {false, true}) {
        for (bool hfa : {false, true}) {
          hex::abi::TypeDesc td = td64;
          td.bits = count * 64u;
          td.bytes = count * 8u;
          td.members = &array;
          td.is_hfa = textual ? hex::abi::TriBool::UNSET :
              (hfa ? hex::abi::TriBool::TRUE_VAL : hex::abi::TriBool::FALSE_VAL);
          td.is_hva = textual ? hex::abi::TriBool::UNSET :
              (hfa ? hex::abi::TriBool::FALSE_VAL : hex::abi::TriBool::TRUE_VAL);
          td.abi_class_hint = textual ? (hfa ? "hfa" : "hva") : nullptr;
          hex::abi::CallPrototype p{};
          p.args = &td;
          p.arg_count = 1u;
          p.has_args = true;
          p.ret = td;
          p.has_return = true;
          for (const auto variant : {hex::abi::Arm64AbiVariant::DARWIN_ARM64,
                                     hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
            hex::abi::ClassifiedCallArgs a{};
            hex::abi::ClassifiedReturn r{};
            hex::abi::classify_arguments(variant, p, a);
            hex::abi::classify_call_return(variant, p, r);
            assert(a.partial == !hfa);
            assert(r.partial == !hfa);
            if (hfa) {
              assert(a.src_count == count && a.srcs[0].abi_class == hex::abi::AbiClass::HFA);
              assert(r.abi_class == hex::abi::AbiClass::HFA);
              assert(r.reg_count == count && r.piece_count == count);
              for (uint32_t k = 0u; k < count; ++k) {
                assert(r.regs[k].bank == hex::abi::RegBank::FP && r.regs[k].index == k);
              }
            } else {
              assert(r.reg_count == 0u && r.piece_count == 0u);
            }
          }
        }
      }
    }

    hex::abi::MemberDesc arr128 = arr64;
    arr128.bits = 128u;
    arr128.bytes = 16u;
    arr128.alignment = 16u;
    arr128.element_stride = 16u;
    hex::abi::TypeDesc td128 = td64;
    td128.bits = 256u;
    td128.bytes = 32u;
    td128.alignment = 16u;
    td128.members = &arr128;

    hex::abi::CallPrototype proto128{};
    proto128.args = &td128;
    proto128.arg_count = 1u;
    proto128.has_args = true;
    proto128.ret = td128;
    proto128.has_return = true;
    hex::abi::ClassifiedCallArgs args128{};
    hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_ARM64, proto128, args128);
    assert(args128.partial != 0u);

    hex::abi::ClassifiedReturn ret128{};
    hex::abi::classify_call_return(hex::abi::Arm64AbiVariant::DARWIN_ARM64, proto128, ret128);
    assert(ret128.partial != 0u);
  }
  {
    // Nested over-aligned HFA (param.alignment == 0, nested _Alignas(16) member) must preserve
    // 16-byte stack spill alignment on both AAPCS64 and Darwin ARM64, while normal 4-byte HFA
    // retains compact 4-byte stack packing on Darwin ARM64, and nested _Alignas(32) fails closed
    // on Darwin ARM64 stack spill.
    hex::abi::MemberDesc inner_f[4]{};
    for (int i = 0; i < 4; ++i) {
      inner_f[i].type_name = "float";
      inner_f[i].bits = 32u;
      inner_f[i].bytes = 4u;
      inner_f[i].byte_offset = static_cast<uint32_t>(i * 4);
      inner_f[i].alignment = 4u;
    }
    hex::abi::MemberDesc outer_m{};
    outer_m.type_name = "struct InnerF4";
    outer_m.bits = 128u;
    outer_m.bytes = 16u;
    outer_m.byte_offset = 0u;
    outer_m.alignment = 16u;
    outer_m.sub_members = inner_f;
    outer_m.sub_member_count = 4u;

    hex::abi::TypeDesc outer_overaligned_hfa{};
    outer_overaligned_hfa.type_name = "struct OuterNestedOverAlignedHfa";
    outer_overaligned_hfa.is_hfa = hex::abi::TriBool::TRUE_VAL;
    outer_overaligned_hfa.is_aggregate = hex::abi::TriBool::TRUE_VAL;
    outer_overaligned_hfa.has_layout = true;
    outer_overaligned_hfa.bits = 128u;
    outer_overaligned_hfa.bytes = 16u;
    outer_overaligned_hfa.alignment = 0u; // omitted at top level; nested member is _Alignas(16)
    outer_overaligned_hfa.members = &outer_m;
    outer_overaligned_hfa.member_count = 1u;

    hex::abi::TypeDesc args[19]{};
    for (int i = 0; i < 8; ++i) {
      args[i].type_name = "double";
      args[i].bits = 64u;
      args[i].bytes = 8u;
      args[i].alignment = 8u;
    }
    for (int i = 8; i < 16; ++i) {
      args[i].type_name = "uint64_t";
      args[i].bits = 64u;
      args[i].bytes = 8u;
      args[i].alignment = 8u;
    }
    // Arg 16: 1-byte scalar on stack (offset 0, advances stack_offset to 1 on Darwin / 8 on AAPCS64)
    args[16].type_name = "uint8_t";
    args[16].bits = 8u;
    args[16].bytes = 1u;
    args[16].alignment = 1u;
    // Arg 17: nested over-aligned HFA spilled to stack -> must align to 16 on both ABIs
    args[17] = outer_overaligned_hfa;
    // Arg 18: normal (4-byte aligned) 4-float HFA spilled to stack -> offset 32 (align 4 on Darwin)
    hex::abi::TypeDesc normal_hfa{};
    normal_hfa.type_name = "struct NormalF4";
    normal_hfa.is_hfa = hex::abi::TriBool::TRUE_VAL;
    normal_hfa.is_aggregate = hex::abi::TriBool::TRUE_VAL;
    normal_hfa.has_layout = true;
    normal_hfa.bits = 128u;
    normal_hfa.bytes = 16u;
    normal_hfa.alignment = 0u;
    normal_hfa.members = inner_f;
    normal_hfa.member_count = 4u;
    args[18] = normal_hfa;

    hex::abi::CallPrototype proto{};
    proto.args = args;
    proto.arg_count = 19u;
    proto.has_args = true;

    hex::abi::ClassifiedCallArgs out_darwin{};
    hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_ARM64, proto, out_darwin);
    assert(out_darwin.partial == 0u);
    assert(out_darwin.args[17].location == hex::abi::ArgLocation::STACK);
    assert(out_darwin.args[17].stack_offset == 16u);
    assert(out_darwin.args[18].location == hex::abi::ArgLocation::STACK);
    assert(out_darwin.args[18].stack_offset == 32u);

    hex::abi::ClassifiedCallArgs out_aapcs{};
    hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::AAPCS64, proto, out_aapcs);
    assert(out_aapcs.partial == 0u);
    assert(out_aapcs.args[17].location == hex::abi::ArgLocation::STACK);
    assert(out_aapcs.args[17].stack_offset == 16u);
    assert(out_aapcs.args[18].location == hex::abi::ArgLocation::STACK);
    assert(out_aapcs.args[18].stack_offset == 32u);

    // Normal 4-float HFA immediately after uint8_t on Darwin must keep 4-byte compact stack offset (4, not 16).
    hex::abi::TypeDesc compact_args[18]{};
    for (int i = 0; i < 17; ++i) compact_args[i] = args[i];
    compact_args[17] = normal_hfa;
    hex::abi::CallPrototype compact_proto{};
    compact_proto.args = compact_args;
    compact_proto.arg_count = 18u;
    compact_proto.has_args = true;
    hex::abi::ClassifiedCallArgs out_darwin_compact{};
    hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_ARM64, compact_proto, out_darwin_compact);
    assert(out_darwin_compact.partial == 0u);
    assert(out_darwin_compact.args[17].location == hex::abi::ArgLocation::STACK);
    assert(out_darwin_compact.args[17].stack_offset == 4u);

    // Nested _Alignas(32) HFA spilled on Darwin ARM64 must fail closed (partial == 1).
    hex::abi::MemberDesc outer_m32 = outer_m;
    outer_m32.alignment = 32u;
    hex::abi::TypeDesc outer_hfa32 = outer_overaligned_hfa;
    outer_hfa32.members = &outer_m32;
    compact_args[17] = outer_hfa32;
    hex::abi::ClassifiedCallArgs out_darwin_32{};
    hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::DARWIN_ARM64, compact_proto, out_darwin_32);
    assert(out_darwin_32.partial != 0u);
    assert(out_darwin_32.args[17].location == hex::abi::ArgLocation::UNKNOWN);
  }
  {
    // Return classification must fail closed on TriBool::INVALID is_hfa/is_hva across
    // AAPCS64, Darwin ARM64, and Darwin Swift ARM64 (never promoting to Swift 4-GPR direct return).
    hex::abi::MemberDesc ints[3]{};
    for (int i = 0; i < 3; ++i) {
      ints[i].type_name = "uint64_t";
      ints[i].bits = 64u;
      ints[i].bytes = 8u;
      ints[i].byte_offset = static_cast<uint32_t>(i * 8);
      ints[i].alignment = 8u;
    }
    for (bool invalid_hfa : {true, false}) {
      hex::abi::TypeDesc bad_ret{};
      bad_ret.type_name = "struct BadReturnMeta";
      bad_ret.is_aggregate = hex::abi::TriBool::TRUE_VAL;
      bad_ret.is_hfa = invalid_hfa ? hex::abi::TriBool::INVALID : hex::abi::TriBool::UNSET;
      bad_ret.is_hva = invalid_hfa ? hex::abi::TriBool::UNSET : hex::abi::TriBool::INVALID;
      bad_ret.has_layout = true;
      bad_ret.bits = 192u;
      bad_ret.bytes = 24u;
      bad_ret.alignment = 8u;
      bad_ret.members = ints;
      bad_ret.member_count = 3u;

      hex::abi::CallPrototype proto{};
      proto.ret = bad_ret;
      proto.has_return = true;
      proto.swift_throws = true;

      for (const auto variant : {hex::abi::Arm64AbiVariant::AAPCS64,
                                 hex::abi::Arm64AbiVariant::DARWIN_ARM64,
                                 hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
        hex::abi::ClassifiedReturn r{};
        hex::abi::classify_call_return(variant, proto, r);
        assert(r.partial != 0u);
        assert(r.abi_class == hex::abi::AbiClass::AGGREGATE_METADATA_UNPROVEN);
        assert(r.reg_count == 0u && r.piece_count == 0u);
        assert(!r.indirect);
        if (variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
          assert(r.swift_throws && r.swift_error_reg == 21u);
        }
      }

      // Also ensure layout-less 24B aggregate with TriBool::INVALID does not promote on Swift.
      hex::abi::TypeDesc no_layout_ret = bad_ret;
      no_layout_ret.has_layout = false;
      no_layout_ret.members = nullptr;
      no_layout_ret.member_count = 0u;
      hex::abi::CallPrototype proto_nl{};
      proto_nl.ret = no_layout_ret;
      proto_nl.has_return = true;
      hex::abi::ClassifiedReturn r_nl{};
      hex::abi::classify_call_return(hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64, proto_nl, r_nl);
      assert(r_nl.partial != 0u);
      assert(r_nl.reg_count == 0u && r_nl.piece_count == 0u);
      assert(!r_nl.indirect);

      // Padded >16B aggregate (bits=128, bytes=24 with 8B internal padding) with TriBool::INVALID
      // must fail closed before the >16B padded indirect-return path across all 3 variants.
      hex::abi::MemberDesc padded_mems[2]{};
      padded_mems[0].type_name = "uint64_t";
      padded_mems[0].bits = 64u;
      padded_mems[0].bytes = 8u;
      padded_mems[0].byte_offset = 0u;
      padded_mems[0].alignment = 8u;
      padded_mems[1].type_name = "uint64_t";
      padded_mems[1].bits = 64u;
      padded_mems[1].bytes = 8u;
      padded_mems[1].byte_offset = 16u;
      padded_mems[1].alignment = 8u;
      hex::abi::PaddingSpan pad{8u, 8u};
      hex::abi::TypeDesc padded_bad = bad_ret;
      padded_bad.bits = 128u;
      padded_bad.bytes = 24u;
      padded_bad.members = padded_mems;
      padded_bad.member_count = 2u;
      padded_bad.padding = &pad;
      padded_bad.padding_count = 1u;
      hex::abi::CallPrototype proto_pad{};
      proto_pad.ret = padded_bad;
      proto_pad.has_return = true;
      for (const auto variant : {hex::abi::Arm64AbiVariant::AAPCS64,
                                 hex::abi::Arm64AbiVariant::DARWIN_ARM64,
                                 hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64}) {
        hex::abi::ClassifiedReturn r_pad{};
        hex::abi::classify_call_return(variant, proto_pad, r_pad);
        assert(r_pad.partial != 0u);
        assert(r_pad.abi_class == hex::abi::AbiClass::AGGREGATE_METADATA_UNPROVEN);
        assert(r_pad.reason && std::string(r_pad.reason) == "aapcs64-return-hfa-hva-metadata-invalid");
        assert(r_pad.reg_count == 0u && r_pad.piece_count == 0u);
        assert(!r_pad.indirect);
      }
    }
  }
  // Round 12 ABI regressions: _Complex 2-lane HFA, total_bytes % effective_alignment, strided array gaps
  {
    using namespace hex::abi;
    // Issue 1: AAPCS64 double _Complex arg & return -> 2-lane HFA (v0, v1)
    {
      TypeDesc arg{};
      arg.type_name = "double _Complex";
      arg.bits = 128u;
      arg.bytes = 16u;
      CallPrototype proto{};
      proto.has_args = true; proto.arg_count = 1u; proto.args = &arg;
      proto.has_return = true; proto.ret = arg;
      ClassifiedCallArgs ca{};
      classify_arguments(Arm64AbiVariant::AAPCS64, proto, ca);
      assert(!ca.partial && ca.arg_count == 1u);
      assert(ca.args[0].location == ArgLocation::REGISTER && ca.args[0].abi_class == AbiClass::HFA);
      assert(ca.args[0].reg_count == 2u && ca.args[0].regs[0].bank == RegBank::FP && ca.args[0].regs[0].index == 0u && ca.args[0].regs[1].index == 1u);

      ClassifiedReturn cr{};
      classify_call_return(Arm64AbiVariant::AAPCS64, proto, cr);
      assert(!cr.partial && cr.abi_class == AbiClass::HFA && cr.reg_count == 2u && cr.element_bits == 64u);
      assert(cr.regs[0].bank == RegBank::FP && cr.regs[0].index == 0u && cr.regs[1].index == 1u);
    }
    // Issue 1: Darwin long double _Complex (2x64b = 128b) arg & return -> 2-lane HFA (v0, v1), NOT long double conflict
    {
      TypeDesc arg{};
      arg.type_name = "long double _Complex";
      arg.bits = 128u;
      arg.bytes = 16u;
      CallPrototype proto{};
      proto.has_args = true; proto.arg_count = 1u; proto.args = &arg;
      proto.has_return = true; proto.ret = arg;
      ClassifiedCallArgs ca{};
      classify_arguments(Arm64AbiVariant::DARWIN_ARM64, proto, ca);
      assert(!ca.partial && ca.arg_count == 1u);
      assert(ca.args[0].location == ArgLocation::REGISTER && ca.args[0].abi_class == AbiClass::HFA && ca.args[0].reg_count == 2u);

      ClassifiedReturn cr{};
      classify_call_return(Arm64AbiVariant::DARWIN_ARM64, proto, cr);
      assert(!cr.partial && !cr.unsupported && cr.abi_class == AbiClass::HFA && cr.reg_count == 2u && cr.element_bits == 64u);
    }
    // Issue 1: malformed _Complex (mismatched width) fails closed
    {
      TypeDesc bad{};
      bad.type_name = "double _Complex";
      bad.bits = 64u;
      bad.bytes = 8u;
      CallPrototype proto{};
      proto.has_args = true; proto.arg_count = 1u; proto.args = &bad;
      proto.has_return = true; proto.ret = bad;
      ClassifiedCallArgs ca{};
      classify_arguments(Arm64AbiVariant::AAPCS64, proto, ca);
      assert(ca.args[0].partial && ca.args[0].location == ArgLocation::UNKNOWN);
      ClassifiedReturn cr{};
      classify_call_return(Arm64AbiVariant::AAPCS64, proto, cr);
      assert(cr.partial && cr.reg_count == 0u);
    }
    // Issue 2: total_bytes % effective_alignment != 0 rejected (parent align=16 on 8B struct, and nested HFA float[2] align=16 on 8B)
    {
      MemberDesc m{};
      m.type_name = "uint64_t"; m.bits = 64u; m.bytes = 8u; m.byte_offset = 0u; m.alignment = 8u;
      TypeDesc bad{};
      bad.type_name = "struct BadAlign8"; bad.is_aggregate = TriBool::TRUE_VAL;
      bad.bits = 64u; bad.bytes = 8u; bad.alignment = 16u;
      bad.has_layout = true; bad.members = &m; bad.member_count = 1u;
      CallPrototype proto{};
      proto.has_args = true; proto.arg_count = 1u; proto.args = &bad;
      for (auto v : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
        ClassifiedCallArgs ca{};
        classify_arguments(v, proto, ca);
        assert(ca.args[0].partial && ca.args[0].location == ArgLocation::UNKNOWN);
      }

      MemberDesc f2{};
      f2.type_name = "float"; f2.bits = 32u; f2.bytes = 4u; f2.byte_offset = 0u;
      f2.alignment = 4u; f2.array_count = 2u; f2.element_stride = 4u;
      TypeDesc bad_hfa{};
      bad_hfa.type_name = "struct BadHfaAlign"; bad_hfa.is_hfa = TriBool::TRUE_VAL;
      bad_hfa.bits = 64u; bad_hfa.bytes = 8u; bad_hfa.alignment = 16u;
      bad_hfa.has_layout = true; bad_hfa.members = &f2; bad_hfa.member_count = 1u;
      proto.args = &bad_hfa;
      ClassifiedCallArgs ca_hfa{};
      classify_arguments(Arm64AbiVariant::AAPCS64, proto, ca_hfa);
      assert(ca_hfa.args[0].partial && ca_hfa.args[0].location == ArgLocation::UNKNOWN);
    }
    // Issue 3: strided array member (array_count=2, element_stride=8, bytes=4) without inter-element padding rejected; with padding accepted
    {
      MemberDesc m{};
      m.type_name = "uint32_t"; m.bits = 32u; m.bytes = 4u; m.byte_offset = 0u;
      m.alignment = 4u; m.array_count = 2u; m.element_stride = 8u;
      TypeDesc gap_bad{};
      gap_bad.type_name = "struct StridedGap"; gap_bad.is_aggregate = TriBool::TRUE_VAL;
      gap_bad.bits = 96u; gap_bad.bytes = 12u; gap_bad.alignment = 4u;
      gap_bad.has_layout = true; gap_bad.members = &m; gap_bad.member_count = 1u;
      CallPrototype proto{};
      proto.has_args = true; proto.arg_count = 1u; proto.args = &gap_bad;
      ClassifiedCallArgs ca_bad{};
      classify_arguments(Arm64AbiVariant::AAPCS64, proto, ca_bad);
      assert(ca_bad.args[0].partial && ca_bad.args[0].location == ArgLocation::UNKNOWN);

      PaddingSpan gap_pad{4u, 4u};
      TypeDesc gap_ok = gap_bad;
      gap_ok.bits = 64u;
      gap_ok.padding = &gap_pad;
      gap_ok.padding_count = 1u;
      proto.args = &gap_ok;
      ClassifiedCallArgs ca_ok{};
      classify_arguments(Arm64AbiVariant::AAPCS64, proto, ca_ok);
      assert(ca_ok.args[0].abi_class == AbiClass::AGGREGATE_PADDING_REGISTER_LAYOUT_UNPROVEN);
    }
  }
  // Round 13 ABI regressions: _Complex with explicit members (is_hfa=UNSET) & contradictory abi_class_hint="hva"
  {
    using namespace hex::abi;
    // New Issue 2: double _Complex with 2x double members & is_hfa=UNSET -> HFA v0, v1 (NOT GP x0, x1!)
    {
      MemberDesc m[2]{};
      m[0].type_name = "double"; m[0].bits = 64u; m[0].bytes = 8u; m[0].byte_offset = 0u; m[0].alignment = 8u;
      m[1].type_name = "double"; m[1].bits = 64u; m[1].bytes = 8u; m[1].byte_offset = 8u; m[1].alignment = 8u;
      TypeDesc td{};
      td.type_name = "double _Complex";
      td.bits = 128u; td.bytes = 16u;
      td.has_layout = true; td.members = m; td.member_count = 2u;
      CallPrototype proto{};
      proto.has_args = true; proto.arg_count = 1u; proto.args = &td;
      proto.has_return = true; proto.ret = td;
      for (auto v : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
        ClassifiedCallArgs ca{};
        classify_arguments(v, proto, ca);
        assert(!ca.partial && ca.arg_count == 1u);
        assert(ca.args[0].location == ArgLocation::REGISTER && ca.args[0].abi_class == AbiClass::HFA);
        assert(ca.args[0].reg_count == 2u && ca.args[0].regs[0].bank == RegBank::FP && ca.args[0].regs[0].index == 0u && ca.args[0].regs[1].index == 1u);

        ClassifiedReturn cr{};
        classify_call_return(v, proto, cr);
        assert(!cr.partial && cr.abi_class == AbiClass::HFA && cr.reg_count == 2u);
        assert(cr.regs[0].bank == RegBank::FP && cr.regs[0].index == 0u && cr.regs[1].index == 1u);
      }

      // Contradictory members ({int64_t, int64_t}) on double _Complex must fail closed (NOT GP x0, x1)
      MemberDesc bad_m[2]{};
      bad_m[0].type_name = "int64_t"; bad_m[0].bits = 64u; bad_m[0].bytes = 8u; bad_m[0].byte_offset = 0u; bad_m[0].alignment = 8u;
      bad_m[1].type_name = "int64_t"; bad_m[1].bits = 64u; bad_m[1].bytes = 8u; bad_m[1].byte_offset = 8u; bad_m[1].alignment = 8u;
      TypeDesc bad_td = td;
      bad_td.members = bad_m;
      proto.args = &bad_td; proto.ret = bad_td;
      for (auto v : {Arm64AbiVariant::AAPCS64, Arm64AbiVariant::DARWIN_ARM64}) {
        ClassifiedCallArgs ca{};
        classify_arguments(v, proto, ca);
        assert(ca.args[0].partial && ca.args[0].location == ArgLocation::UNKNOWN);
        ClassifiedReturn cr{};
        classify_call_return(v, proto, cr);
        assert(cr.partial && cr.reg_count == 0u);
      }
    }
    // New Issue 3: double _Complex with contradictory abi_class_hint="hva" must fail closed on AAPCS64
    {
      TypeDesc td{};
      td.type_name = "double _Complex";
      td.abi_class_hint = "hva";
      td.bits = 128u; td.bytes = 16u;
      CallPrototype proto{};
      proto.has_args = true; proto.arg_count = 1u; proto.args = &td;
      ClassifiedCallArgs ca{};
      classify_arguments(Arm64AbiVariant::AAPCS64, proto, ca);
      assert(ca.args[0].partial && ca.args[0].location == ArgLocation::UNKNOWN);
    }
  }
  test_recursive_hfa_hva_flattening();
  test_swift_multi_value_abi();
  test_scanner_v1_invariance_and_v2();
  test_ir_call_abi_materialization();
  test_darwin_int128_odd_gp_vs_aapcs64_even_gp();
  test_darwin_padded_aggregate_overflows_to_stack();

  std::printf("[PASS] test_arm64_abi_classifier_native: %u/83 AAPCS64 + %u/83 Darwin (%u/166 total), v2(56B+TRUNCATED), ir_call_abi\n",
              aapcs_passed, darwin_passed, aapcs_passed + darwin_passed);
  return 0;
}
