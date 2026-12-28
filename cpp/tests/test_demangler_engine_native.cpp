#include "engine_runtime.hpp"
#include "hex_bridge_phase1.hpp"
#include "hex_clean_view.hpp"
#include "hex_demangle.hpp"
#include "hex_hexsig.hpp"

#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <initializer_list>
#include <iterator>
#include <string>

extern "C" void hex_msvc_demangle_set_arena_cap_for_test(size_t cap);
extern "C" void hex_msvc_demangle_set_hard_arena_cap_for_test(size_t cap);
extern "C" size_t hex_msvc_demangle_arena_used_for_test();
extern "C" bool hex_msvc_demangle_check_string_bound_for_test();
extern "C" HexStatus hex_lsda_parse(const uint8_t*, uint32_t, uint64_t,
                                    HexLsdaHeader*, HexLsdaCallSite*, uint32_t,
                                    HexLsdaAction*, uint32_t);

namespace {

struct DemangleCase {
  const char* mangled;
  const char* expected;
};

void check_symbol(const DemangleCase& demo, int32_t status) {
  uint8_t result[512];
  std::memset(result, 0xa5, sizeof(result));
  uint32_t len = 123;
  const auto* input = reinterpret_cast<const uint8_t*>(demo.mangled);
  const auto input_len = static_cast<uint32_t>(std::strlen(demo.mangled));
  assert(hex_demangle_symbol(input, input_len, result, sizeof(result) - 1u, &len) == status);
  assert(len < sizeof(result) - 1u);
  assert(result[len] == 0u);
  assert(result[sizeof(result) - 1u] == 0xa5);
  if (status == HEX_OK) {
    assert(len == std::strlen(demo.expected));
    assert(std::memcmp(result, demo.expected, len) == 0);
  } else {
    assert(len == 0u);
    for (size_t i = 1; i < sizeof(result); ++i) assert(result[i] == 0xa5u);
  }
}

void check_apple_display_and_call_abi() {
  for (const char* name : {"cacosf", "_casinl", "imp___stubs___ctanhf"}) {
    HexCallAbiSpec spec{};
    assert(hex_lookup_call_abi(name, std::strlen(name), &spec) == 1);
    assert(spec.ret_kind == HEX_CALL_RET_D0 && spec.fixed_int_args == 0 && spec.fixed_fp_args == 2);
  }
  HexCallAbiSpec bad{};
  assert(hex_lookup_call_abi("cacosff", 7, &bad) == 0);

  assert(hex_engine_init() == HEX_OK);
  for (const bool used : {false, true}) {
    hex_engine_scratch_reset();
    // #10212: an inner brace, a macro, a continuation or commented
    // declaration must not be treated as proof that the extern is dead.
    for (unsigned shape = 0; shape < 9; ++shape) {
      const char* rows[] = {"extern void _objc_release();", "void f(void) {", "_objc_release(v);",
                            used ? "use(&_objc_release);" : "return;", "}"};
      if (shape == 1) rows[3] = "if (v) {";
      if (shape == 2) rows[3] = "#define CAT(x,y) x##y";
      if (shape == 3) rows[3] = "use(&_objc_\\";
      if (shape == 4) {
        rows[0] = "/*";
        rows[1] = "extern void _objc_release();";
        rows[2] = "*/ void f(void) {";
        rows[3] = "_objc_release(v);";
      }
      // #10212: the scanner does not lex trigraphs, digraphs or raw strings.
      if (shape == 5) rows[3] = "use(&_objc_?" "?/";
      if (shape == 6) rows[3] = "if (v) <%";
      if (shape == 7) rows[3] = "puts(R\"tag(hello)tag\");";
      if (shape == 8) rows[3] = "if (v) %>";
      std::string text;
      HexCleanViewInLine in[5]{};
      for (unsigned i = 0; i < 5; ++i) {
        in[i].text_off = text.size();
        in[i].text_len = std::strlen(rows[i]);
        text += rows[i];
      }
      HexCleanViewOutLine out[5]{};
      char buf[1024]{};
      HexCleanViewStats stats{};
      HexCleanViewIo io{text.data(), static_cast<uint32_t>(text.size()), in, 5, buf, sizeof(buf),
                        0, out, 5, 0, HEX_CV_FLAG_REFINE_APPLE_SWIFT | HEX_CV_FLAG_APPLE_FOLD_ARC |
                        HEX_CV_FLAG_APPLE_LINE_BY_LINE | HEX_CV_FLAG_APPLE_NO_SUMMARY, {}, &stats};
      assert(hex_clean_view_run(&io) == HEX_OK);
      assert(stats.arc_lines_removed == 1 && io.out_line_count == (used || shape ? 4u : 3u));
      assert(out[0].orig_idx == (used || shape ? 0 : 1));
    }
  }
}

void check_part3_demanglers() {
  // C3-001: the array dimension does not finish its enclosing pointer type.
  const std::string prefix = "_Z1f" + std::string(16, 'P') + "A2_";
  const auto at_limit = prefix + std::string(15, 'P') + "i";
  const auto over_limit = prefix + std::string(16, 'P') + "i";
  const auto siblings = "_Z1f" + std::string(30, 'P') + "FivE" + std::string(30, 'P') + "FivE";
  const auto over_function = "_Z1f" + std::string(32, 'P') + "FivE";
  const auto unsized = "_Z1f" + std::string(16, 'P') + "A_" + std::string(16, 'P') + "i";
  check_symbol({over_limit.c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);
  check_symbol({unsized.c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);
  check_symbol({over_function.c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);
  check_symbol({at_limit.c_str(), ("f(int" + std::string(15, '*') + " (" +
                std::string(16, '*') + ") [2])").c_str()}, HEX_OK);
  const auto fn = "int (" + std::string(30, '*') + ")()";
  check_symbol({siblings.c_str(), ("f(" + fn + ", " + fn + ")").c_str()}, HEX_OK);

  // C3-002 / C3-003: only a decorated name may lose the ARM64EC marker.
  auto kind = [](const char* name) {
    return hex_demangle_detect_kind(reinterpret_cast<const uint8_t*>(name), std::strlen(name));
  };
  assert(kind("#?func@@YAHH@Z") == HEX_DEMANGLE_MSVC_CPP);
  assert(kind("#?") == HEX_DEMANGLE_NONE);
  assert(kind("#func") == HEX_DEMANGLE_NONE);
  check_symbol({"#?func@@YAHH@Z", "int __cdecl func(int)"}, HEX_OK);
  const std::string name(160, 'P');
  const auto symbol = "?" + name + "@@YAHH@Z";
  const auto expected = "int __cdecl " + name + "(int)";
  check_symbol({symbol.c_str(), expected.c_str()}, HEX_OK);
  std::string pointers = "?f@@YAX";
  for (int i = 0; i < 33; ++i) pointers += "PA";
  pointers += "H@Z";
  check_symbol({pointers.c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);

  // #10201: simple template names and first class arguments end at @.
  // Type prefixes following the identifier must still consume the budget.
  for (const char letter : std::string("PQRSAB")) {
    const std::string id(160, letter);
    check_symbol({("?f@@YAXV" + id + "@@@Z").c_str(),
                  ("void __cdecl f(class " + id + ")").c_str()}, HEX_OK);
    check_symbol({("?f@@YAXU" + id + "@@" + pointers.substr(7)).c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);
    check_symbol({("??$" + id + "@H@@YAXH@Z").c_str(),
                  ("void __cdecl " + id + "<int>(int)").c_str()}, HEX_OK);
    check_symbol({("?f@@YAXV?$" + id + "@H@@@Z").c_str(),
                  ("void __cdecl f(class " + id + "<int>)").c_str()}, HEX_OK);
    check_symbol({("??$foo@V" + id + "@@@@YAXH@Z").c_str(),
                  ("void __cdecl foo<class " + id + ">(int)").c_str()}, HEX_OK);
  }
  std::string template_ptrs = "??$foo@";
  for (int i = 0; i < 65; ++i) template_ptrs += "PA";
  check_symbol({(template_ptrs + "H@@YAXH@Z").c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);

  // C3-C03: the last escape fits exactly, or is truncated by one byte.
  const char* legacy = "_ZN3foo7bar$LT$17h0123456789abcdefE";
  check_symbol({legacy, "foo::bar<"}, HEX_OK);
  uint8_t out[10]{};
  uint32_t len = 0;
  assert(hex_demangle_symbol(reinterpret_cast<const uint8_t*>(legacy), std::strlen(legacy),
                             out, sizeof(out), &len) == HEX_OK);
  assert(len == 9 && std::memcmp(out, "foo::bar<", 10) == 0);
  assert(hex_demangle_symbol(reinterpret_cast<const uint8_t*>(legacy), std::strlen(legacy),
                             out, sizeof(out) - 1, &len) == HEX_ERR_OOM);
  assert(len == 8 && std::memcmp(out, "foo::bar", 9) == 0);

  // #10201: a failed parse must never free the static output buffer.
  check_symbol({"_RNvC1a", nullptr}, HEX_ERR_INVALID_ARG);
  // C3-C04: prefixes enclosing a tuple remain active for its second element.
  const auto tuple = "_RIC1x" + std::string(20, 'R') + "Th" + std::string(19, 'R') + "hEE";
  check_symbol({tuple.c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);
  for (const char* leaf : {"h", "C1a"}) {
    const auto allowed = "_RIC1x" + std::string(39, 'R') + leaf + "E";
    const auto expected_leaf = "x::<" + std::string(39, '&') + (leaf[0] == 'h' ? "u8>" : "a>");
    check_symbol({allowed.c_str(), expected_leaf.c_str()}, HEX_OK);
    const auto excessive = "_RIC1x" + std::string(40, 'R') + leaf + "E";
    check_symbol({excessive.c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);
  }
  // #10201: references around a named path end before the next tuple member.
  const auto named = std::string(20, 'R') + "NvC1a1b";
  const auto pair = "_RIC1xT" + named + named + "EE";
  const auto member = std::string(20, '&') + "a::b";
  const auto named_expected = "x::<(" + member + ", " + member + ")>";
  check_symbol({pair.c_str(), named_expected.c_str()}, HEX_OK);
  const auto impl = std::string(20, 'R') + "NvMC1ah1b";
  const auto impl_pair = "_RIC1xT" + impl + impl + "EE";
  const auto impl_member = std::string(20, '&') + "<u8>::b";
  const auto impl_expected = "x::<(" + impl_member + ", " + impl_member + ")>";
  check_symbol({impl_pair.c_str(), impl_expected.c_str()}, HEX_OK);
  const auto assoc = std::string(41, 'R');
  const auto dyn = "_RIC1xDC1ap41" + assoc + "hEL_E";
  const auto dyn_expected = "x::<dyn a<" + assoc + " = u8>>";
  check_symbol({dyn.c_str(), dyn_expected.c_str()}, HEX_OK);
  std::string qualified = "_R";
  for (int i = 0; i < 20; ++i) qualified += "Nv";
  qualified += "Yh";
  for (int i = 0; i < 21; ++i) qualified += "Nv";
  qualified += "C1a";
  for (int i = 0; i < 41; ++i) qualified += "1b";
  check_symbol({qualified.c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);
  for (const char* operand : {"YAhj0_", "YAhj2_"}) {
    auto array_path = qualified;
    array_path.replace(array_path.find("Yh"), 2, operand);
    check_symbol({array_path.c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);
  }
  std::string lifetimes = "_RIC1x";
  for (int i = 0; i < 40; ++i) lifetimes += "RL_";
  lifetimes += "hE";
  check_symbol({lifetimes.c_str(), nullptr}, HEX_ERR_RESOURCE_LIMIT);
  check_symbol({"_RIC1xRThRhEE", "x::<&(u8, &u8)>"}, HEX_OK);
}

void check_lsda_zero_va() {
  constexpr uint8_t sites[] = {
    0xff, 0xff, 0x09, 12,    // omitted LP base and type table, SLEB fields
    0, 1, 0x7f, 0,          // LP offset -1, resolves exactly to address 0
    1, 1, 0, 0,             // LP omitted
    2, 1, 2, 0,             // LP offset +2, resolves to address 3
  };
  HexLsdaHeader header{};
  HexLsdaCallSite parsed[3]{};
  assert(hex_lsda_parse(sites, sizeof(sites), 1, &header, parsed, 3, nullptr, 0) == HEX_OK);
  assert(header.call_site_count == 3u);
  assert(parsed[0].landing_pad_va == 0u);
  assert(parsed[0].flags == (HEX_LSDA_CS_HAS_LP | HEX_LSDA_CS_IS_CLEANUP));
  assert(parsed[1].landing_pad_va == 0u);
  assert(parsed[1].flags == 0u);
  assert(parsed[2].landing_pad_va == 3u);
  assert(parsed[2].flags == (HEX_LSDA_CS_HAS_LP | HEX_LSDA_CS_IS_CLEANUP));
}

} // namespace

int main() {
  const DemangleCase msvc[] = {
    {"?func@@YAHH@Z", "int __cdecl func(int)"},
    {"?value@@3HA", "int value"},
    {"?method@Widget@@QEAAHXZ", "public: int __cdecl Widget::method(void)"},
  };
  const DemangleCase others[] = {
    {"_Z3fooi", "foo(int)"},
    {"_ZTVN3foo3BarE", "vtable for foo::Bar"},
    {"_RNvNtCs1234_3foo3bar3baz", "foo::bar::baz"},
    {"_RC1a", "a"},
  };
  for (const auto& demo : msvc) {
    check_symbol(demo, HEX_OK);
    for (auto cap : {1u, 4u, 8u, 16u}) {
      hex_msvc_demangle_set_arena_cap_for_test(cap);
      check_symbol(demo, HEX_ERR_OOM);
      hex_msvc_demangle_set_arena_cap_for_test(0);
      check_symbol(demo, HEX_OK);
    }
  }
  // C3-005: exercise the same checked allocations with exceptions disabled on
  // ordinary compiler symbols. Sweep every smaller byte capacity so failures
  // cover both root allocations and allocations deep in a recursive parse.
  const DemangleCase nested[] = {
    {"?named@sample@@YAHAEBU?$Holder@UWidget@sample@@$03@1@P8Widget@1@EAAHH@ZAEAY03H@Z",
     "int __cdecl sample::named(struct sample::Holder<struct sample::Widget, 4> const &, "
     "int (__cdecl sample::Widget::*)(int), int (&)[4])"},
    {"?named@sample@@YAHAEAY03H@Z", "int __cdecl sample::named(int (&)[4])"},
  };
  size_t hard_refusals = 0u;
  for (const auto* cases : {msvc, nested}) {
    const size_t case_count = cases == msvc ? std::size(msvc) : std::size(nested);
    for (size_t j = 0u; j < case_count; ++j) {
      const auto& demo = cases[j];
      check_symbol(demo, HEX_OK);
      const size_t needed = hex_msvc_demangle_arena_used_for_test();
      assert(needed > 1u && needed < 16384u);
      for (size_t cap = 1u; cap < needed; ++cap) {
        hex_msvc_demangle_set_hard_arena_cap_for_test(cap);
        check_symbol(demo, HEX_ERR_OOM);
        hex_msvc_demangle_set_hard_arena_cap_for_test(0u);
        check_symbol(demo, HEX_OK);
        ++hard_refusals;
      }
      hex_msvc_demangle_set_hard_arena_cap_for_test(needed);
      check_symbol(demo, HEX_OK);
      hex_msvc_demangle_set_hard_arena_cap_for_test(0u);
    }
  }
  std::printf("MSVC: %zu hard arena refusals returned typed OOM and recovered.\n", hard_refusals);
  for (const auto& demo : others) check_symbol(demo, HEX_OK);
  // Vary bounded, legal source identifiers without creating malformed inputs.
  for (unsigned i = 0; i < 64u; ++i) {
    char mangled[48], expected[48];
    std::snprintf(mangled, sizeof(mangled), "?demo%03u@@YAHH@Z", i);
    std::snprintf(expected, sizeof(expected), "int __cdecl demo%03u(int)", i);
    check_symbol({mangled, expected}, HEX_OK);
    std::snprintf(mangled, sizeof(mangled), "_Z7demo%03ui", i);
    std::snprintf(expected, sizeof(expected), "demo%03u(int)", i);
    check_symbol({mangled, expected}, HEX_OK);
    std::snprintf(mangled, sizeof(mangled), "_RC7demo%03u", i);
    std::snprintf(expected, sizeof(expected), "demo%03u", i);
    check_symbol({mangled, expected}, HEX_OK);
  }
  assert(hex_msvc_demangle_check_string_bound_for_test());
  std::puts("MSVC/Itanium/Rust: 199 valid symbols + 12 injected OOM + 12 recovery; exact string boundary and reject-one-over pass.");
  check_part3_demanglers();
  check_apple_display_and_call_abi();
  check_lsda_zero_va();
  std::puts("LSDA: signed VA zero, missing LP, and positive control pass.");
}
