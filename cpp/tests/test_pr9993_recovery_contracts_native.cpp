// Bounded PR #9993 custom ABI and function-chunk contracts.
#include "hex_manual_recovery.hpp"
#include "hex_ida_stages.hpp"
#include <string>
#include "hex_core/hex_core.hpp"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <initializer_list>

static int checks;
static int failed;
static void test(bool condition, const char *label) {
  ++checks;
  if (!condition && ++failed <= 4) std::fprintf(stderr, "%d: %s\n", checks, label);
}

static void abi() {
  HexCustomAbiSpec spec{};
  spec.func_va = 0x1000;
  for (uint8_t kind = 1; kind <= 5; ++kind) {
    bool pair = kind == HEX_ABILOC_GPR_PAIR || kind == HEX_ABILOC_FPR_PAIR;
    for (unsigned w = 0; w < 256; ++w) {
      bool valid = w == 8 || (!pair && (w == 1 || w == 2 || w == 4))
                   || (kind != HEX_ABILOC_GPR && w == 16);
      auto expected = valid ? HEX_OK : HEX_ERR_INVALID_ARG;
      spec.arg_count = 1;
      spec.ret_count = 0;
      spec.ret_loc = {};
      spec.arg_locs[0] = {kind, 2, 3, static_cast<uint8_t>(w), 0, 0};
      test(hex_custom_abi_set(&spec) == expected, "argument width");
      spec.arg_count = 0;
      spec.ret_count = pair ? 2 : 1;
      spec.ret_loc = spec.arg_locs[0];
      test(hex_custom_abi_set(&spec) == expected, "return width");
    }
  }
  spec.ret_count = 0;
  spec.ret_loc = {};
  spec.arg_count = 3;
  spec.arg_locs[1] = {HEX_ABILOC_GPR, 2, 0, 8, 0, 0};
  for (uint8_t a : {1, 2, 4, 8, 16}) {
    for (uint8_t b : {1, 2, 4, 8, 16}) {
      for (int16_t offset = 0; offset <= 32; ++offset) {
        spec.arg_locs[0] = {HEX_ABILOC_STACK, 0, 0, a, 16, 0};
        spec.arg_locs[2] = {HEX_ABILOC_STACK, 0, 0, b, offset, 0};
        bool disjoint = (offset + b <= 16 || 16 + a <= offset);
        test(hex_custom_abi_set(&spec) == (disjoint ? HEX_OK : HEX_ERR_INVALID_ARG),
             "stack ranges across intervening register");
      }
    }
  }
}

static void chunks() {
  constexpr uint64_t owner = 0x2010;
  const auto add = [](HexFuncChunk c) { test(hex_func_chunk_add(&c) == HEX_OK, "insert"); };
  hex_func_chunk_reset();
  add({owner, 0x1000, 0x1010, HEX_CHUNK_PRIMARY, 0});
  add({owner, 0x1020, 0x1030, HEX_CHUNK_PRIMARY, HEX_CHUNK_FLAG_DETACHED});
  add({0x1500, 0x1500, 0x1510, HEX_CHUNK_PRIMARY, 0});
  add({owner, 0x3000, 0x3008, HEX_CHUNK_COLD_BLOCK, 0});
  add({owner, 0x2000, 0x2020, HEX_CHUNK_COLD_BLOCK, 0});
  add({owner, 0x3008, 0x3010, HEX_CHUNK_COLD_BLOCK, 0});
  uint32_t count = 1234;
  HexFuncChunkRange ranges[4]{};
  for (unsigned cap : {0u, 1u, 2u, 3u, 4u, 128u, 129u}) {
    const unsigned n = cap == 1 || cap == 2 ? cap : 3u;
    const auto status = cap > 0 && cap < 4 ? HEX_ERR_RESOURCE_LIMIT : HEX_OK;
    test(hex_func_chunk_merge_cfg_ranges(owner, cap, nullptr, 0, &count) == status, "measure status");
    test(count == n, "measure count");
    test(hex_func_chunk_merge_cfg_ranges(owner, cap, ranges, 4, &count) == status, "write status");
    test(count == n, "write count");
    test(ranges[0].start_va == 0x2000 && ranges[0].end_va == 0x2020 &&
         !ranges[0].raw_offset && !ranges[0].chunk_ord, "entry before earlier primary");
    if (n >= 2) test(ranges[1].start_va == 0x1000 && ranges[1].raw_offset == 0x20
                     && ranges[1].chunk_ord == 1, "primary second");
    if (n >= 3) test(ranges[2].start_va == 0x3000 && ranges[2].raw_offset == 0x30
                     && ranges[2].end_va == (cap == 3 ? 0x3008 : 0x3010), "adjacent secondary");
  }
  test(hex_func_chunk_merge_cfg_ranges(owner, 0, ranges, 1, &count) == HEX_ERR_RESOURCE_LIMIT
       && count == 1 && ranges[0].start_va == 0x2000, "output truncation");
  hex_func_chunk_reset();
  add({owner, 0x2000, 0x2020, HEX_CHUNK_PRIMARY, 0});
  add({owner, 0x3000, 0x100003000ULL, HEX_CHUNK_COLD_BLOCK, 0});
  for (unsigned measure : {0u, 1u}) {
    count = 987;
    auto code = hex_func_chunk_merge_cfg_ranges(owner, 0, measure ? nullptr : ranges, 4, &count);
    test(code == HEX_ERR_RESOURCE_LIMIT, "raw-offset overflow");
    std::printf("overflow[%u]: count=%u\n", measure, count);
    test(count == 0, "invalid concatenated size invalidates count, unlike output truncation");
  }
}

// PR #9993, B7/43: a 16-bit raw type length must never yield a successful
// but incomplete span list. A negative status tells ptrScanSpansWasm to
// retry the complete statement with the JS parser, retaining both neighbors.
static void pointer_spans() {
  // REG-OBJC-IR-SLOT: 0x1005B1C70 reads a class and a selector. Only the
  // complete pointer reads may be named using the corresponding file slots.
  const auto slot_load = [](const std::string& text) {
    HexPtrSpan span{};
    return hex_ptr_scan_spans(text.data(), static_cast<uint32_t>(text.size()), &span, 1u) == 1 &&
           (span.flags & HEX_PTR_SPAN_SLOT_LOAD) != 0u;
  };
  test(slot_load("v2 = *(_QWORD *)unk_102924708;"), "class load");
  test(slot_load("sub_101AC3898(v1, *(uint64_t*)unk_1028F1578);"), "selector load");
  test(slot_load("return *(uint64_t*)unk_102924708;"), "return slot value");
  test(slot_load("r = ((T (*)(uint64_t))fn)(*(_QWORD *)unk_102924708);"), "cast callee argument");
  for (const char* text : {
         "v = (uint64_t*)unk_102924708;", "v = *(double*)unk_102924708;",
         "v = *(uint32_t*)unk_102924708;", "v = *(uint64_t*)(unk_102924708 + 8);",
         "*(uint64_t*)unk_102924708 = x;", "++*(uint64_t*)unk_102924708;",
         "v = &(*(uint64_t*)unk_102924708);", "v = x *(uint64_t*)unk_102924708;",
         "v = sizeof(*(uint64_t*)unk_102924708);", "v = *(uint64_t*)unk_102924708[1];",
         "v = *(uint64_t*)unk_102924708_alias;", "v = *(uint64_t*)unk_10000000000000000;"})
    test(!slot_load(text), text);
  for (uint32_t len : {65534u, 65535u, 65536u, 65537u}) {
    const std::string type = "unsigned" + std::string(len - 11u, ' ') + "int";
    const std::string input = "*(int *)a + *(" + type + " *)b + *(char *)c;";
    HexPtrSpan result[3]{};
    const int32_t n = hex_ptr_scan_spans(input.data(), static_cast<uint32_t>(input.size()), result, 3);
    if (len <= 65535u) {
      test(n == 3 && result[0].type_len == 3u && result[1].type_len == len &&
           result[2].type_len == 4u, "representable type spans");
      test(result[1].elem_size == 4u && result[1].op_start == input.find("b +"),
           "long type offset and size");
    } else {
      test(n == -static_cast<int32_t>(HEX_ERR_INVALID_ARG), "overlong type requires full fallback");
    }
  }
}

int main(int argc, char **argv) {
  if (argc == 1) {
    abi();
    chunks();
    pointer_spans();
    std::printf("PR #9993 recovery: checks=%d failed=%d\n", checks, failed);
    return failed ? 1 : 0;
  }
  if (argc != 2) return 2;
  // Match the B7 audit row (43) without changing the existing A selectors.
  if (std::strcmp(argv[1], "43") == 0) {
    pointer_spans();
    std::printf("B43: checks=%d failed=%d\n", checks, failed);
    return failed ? 1 : 0;
  }
  switch (std::atoi(argv[1])) {
    case 87: abi(); break;
    case 88: case 89: chunks(); break;
    default: return 2;
  }
  std::printf("A%s: checks=%d failed=%d\n", argv[1], checks, failed);
  return failed ? 1 : 0;
}
