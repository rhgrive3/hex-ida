#include "hex_demangle.hpp"
#include "hex_hexsig.hpp"

#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <initializer_list>
#include <iterator>

extern "C" void hex_msvc_demangle_set_arena_cap_for_test(size_t cap);
#if defined(__cpp_exceptions)
extern "C" void hex_msvc_demangle_set_hard_arena_cap_for_test(size_t cap);
extern "C" size_t hex_msvc_demangle_arena_used_for_test();
#endif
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
#if defined(__cpp_exceptions)
  // These budgets reach the hard limit (not the soft OOM drain) on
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
#endif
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
  check_lsda_zero_va();
  std::puts("LSDA: signed VA zero, missing LP, and positive control pass.");
}
