#include <cassert>
#include <cstdio>
#include <cstring>
#include <initializer_list>
#include <string>
#include <tuple>

#include "engine_runtime.hpp"
#include "decompiler/known_call_sigs_table.hpp"
#include "decompiler/user_context.hpp"

extern "C" uint32_t hex_engine_decompile_get_loss_flags();

namespace {
using namespace hex_known_sigs;
constexpr uint32_t display = HEX_EMIT_FLAG_FOLD_GLOBALS;

void bind(uint64_t addr, const char* name, uint32_t count, uint32_t flags = 2u) {
  const uint8_t gp[] = {PK_UINT64, PK_UINT64, PK_UINT64, PK_UINT64};
  assert(hex_engine_user_ctx_add_name(addr, name, std::strlen(name)) == HEX_OK);
  assert(hex_engine_user_ctx_add_call_proto(addr, count, RET_UINT64, flags, gp, count) == HEX_OK);
}

std::string emit(const char* method, std::initializer_list<uint32_t> words, uint32_t flags = display) {
  const auto status = hex_engine_decompile_arm64(words.begin(), words.size(), 0x4000,
                                                  method, std::strlen(method), flags);
  if (status != HEX_OK) std::fprintf(stderr, "%s: %d\n", method, static_cast<int>(status));
  assert(status == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  return {hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len()};
}

// REG-OBJC-SDK-CLASS: a stripped, two-level image with independent
// chains for the dispatch GOT, selector and class. Exercise all range
// requests, temporary prototype installation and context restoration.
void sdk_class_methods() {
  constexpr uint64_t base = 0x100000000ull;
  constexpr uint32_t size = 0x10000;
  for (const auto* sel : {"arrayWithCapacity:", "dictionaryWithObjects:forKeys:", "defaultCenter", "array", "assemble", "assemble:", "dictionary"}) {
    const bool local = !std::strcmp(sel, "assemble") || !std::strcmp(sel, "assemble:");
    const bool factory = !std::strcmp(sel, "dictionary");
    const bool empty = factory || local || !std::strcmp(sel, "array");
    const bool array = sel[0] == 'a', dict = sel[1] == 'i';
    const auto* owner = factory ? "_OBJC_CLASS_$_NSMutableDictionary" :
                        array ? "_OBJC_CLASS_$_NSMutableArray" :
                        dict ? "_OBJC_CLASS_$_NSDictionary" : "_OBJC_CLASS_$_NSNotificationCenter";
    const auto* provider = array || dict ? "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation" :
                                          "/System/Library/Frameworks/Foundation.framework/Foundation";
    const std::string label = std::string("_objc_msgSend$") + sel;
    const auto run = [&](const char* change, bool instance = false, unsigned preceding = 0) {
      auto is = [&](const char* s) { return !std::strcmp(s, change); };
      hex_engine_user_ctx_reset();
      hex_engine_scratch_reset();
      auto* f = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
      assert(f);
      std::memset(f, 0, size);
      auto put = [&](uint32_t at, uint32_t x) { std::memcpy(f + at, &x, 4); };
      auto wide = [&](uint32_t at, uint64_t x) { std::memcpy(f + at, &x, 8); };
      auto text = [&](uint32_t at, const char* s) { std::memcpy(f + at, s, std::strlen(s)); };
      put(0, 0xfeedfacf); put(4, 0x100000c); put(12, 2); put(16, 7); put(24, 0x80);
      uint32_t cmd = 32;
      auto segment = [&](const char* name, uint32_t start, uint32_t prot, uint32_t n) {
        put(cmd, 0x19); put(cmd+4, 72+80*n); text(cmd+8, name);
        wide(cmd+24, base+start); wide(cmd+32, 0x4000); put(cmd+40, start); put(cmd+48, 0x4000);
        put(cmd+60, prot); put(cmd+64, n);
        if (start == 0x4000) put(cmd+68, 16);
        for (unsigned i = 0; i < n; ++i) text(cmd+72+80*i+16, name);
        cmd += 72;
      };
      auto section = [&](const char* name, uint32_t at, uint32_t n, uint32_t flags) {
        text(cmd, name); wide(cmd+32, base+at); put(cmd+40, n); put(cmd+48, at); put(cmd+64, flags);
        cmd += 80;
      };
      const bool alias = is("alias") || is("other") || is("unterminated");
      segment("__TEXT", 0, 5, local ? 7 : 4);
      section("__text", 0x1000, factory ? 4096 : 128, 0x80000400);
      put(cmd+72, 12); section("__stubs", 0x2000, 12, 0x80000008);
      section("__objc_stubs", 0x2200, instance ? 64 : 32, 0x80000400);
      section("__objc_methname", 0x2400, instance || alias ? 192 : 96, 2);
      if (local) {
        section("__objc_methlist", 0x2500, 96, 0);
        section("__objc_classname", 0x2600, 96, 2);
        section("__objc_methtype", 0x2680, 32, 2);
      }
      segment("__DATA_CONST", 0x4000, 3, local ? 3 : 1);
      section("__got", 0x4100, instance ? 16 : 8, 6);
      if (local) {
        section("__objc_classlist", 0x4200, 8, 0x10000000);
        section("__objc_catlist", 0x4208, 8, 0x10000000);
      }
      segment("__DATA", 0x8000, 3, local ? 4 : 2);
      section("__objc_selrefs", instance || alias ? 0x80f8 : 0x8100, instance || alias ? 16 : 8, 0x10000005);
      section("__objc_classrefs", 0x8108, 16, 0x10000000);
      if (local) {
        section("__objc_data", 0x8200, 80, 0);
        section("__objc_const", 0x8300, 0x110, 0);
      }
      segment("__LINKEDIT", 0xc000, 1, 0);
      for (const auto* lib : {"/usr/lib/libobjc.A.dylib", is("provider") ? "/usr/lib/libSystem.B.dylib" : provider}) {
        put(cmd, is("weak-library") && lib == provider ? 0x80000018u : 12u); put(cmd+4, 112); put(cmd+8, 24); text(cmd+24, lib); cmd += 112;
      }
      put(cmd, 0x80000034); put(cmd+4, 16); put(cmd+8, 0xc000); put(cmd+12, 256);
      put(20, cmd+16-32);
      put(0xc004, 32); put(0xc008, 108); put(0xc00c, 116); put(0xc010, 2); put(0xc014, 1);
      put(0xc020, 4); put(0xc028, 20); put(0xc02c, 44);
      for (uint32_t i : {0u, 1u}) {
        const auto p = 0xc034 + 24*i;
        put(p, 24); put(p+4, 0x64000); put(p+8, 0x4000*(1+i)); put(p+20, 0x01000001);
      }
      put(0xc06c, 1); put(0xc070, (16u << 9) | 2u | (is("weak") ? 0x100u : 0u));
      const auto strings = instance ? 0xc078u : 0xc074u;
      text(strings, "_objc_msgSend"); text(strings+16, is("class") ? (array && !std::strcmp(sel, "array") ? "_OBJC_CLASS_$_NSDate" : "_OBJC_CLASS_$_NSArray") : owner);
      wide(0x4100, 1ull << 63); wide(0x8100, 0x2400 | (is("unchained") ? 0 : 2ull << 51));
      wide(0x8108, (1ull << 63) | (2ull << 51) | 1); wide(0x8110, (1ull << 63) | 1);
      text(0x2400, is("selector") ? "description" : sel);
      put(0x2200, 0xd0000021); put(0x2204, 0xf9408021); // X1 from 8100
      put(0x2208, 0xd0000010); put(0x220c, 0xf9408210); put(0x2210, 0xd61f0200);
      // REG-OBJC-SDK-INSTANCE: a second sender consumes the result
      // returned through the ARC handshake. Class, helper and instance
      // selector each require independent evidence.
      const char* action = array ? "addObject:" : "postNotificationName:object:userInfo:";
      const std::string instance_name = std::string("_objc_msgSend$") + action;
      if (instance) {
        const auto* arc = is("retain") ? "_objc_retain" : is("helper") ? "_objc_retainBlock" : "_objc_retainAutoreleasedReturnValue";
        put(0xc00c, 120); put(0xc010, 3); put(0xc060, 0x00f80001);
        put(0xc074, (64u << 9) | (is("wrong-arc-owner") ? 2u : 1u) | (is("weak-arc") ? 0x100u : 0u));
        text(strings+64, arc);
        wide(0x4100, (1ull << 63) | (2ull << 51)); wide(0x4108, (1ull << 63) | 2);
        wide(0x80f8, (2ull << 51) | 0x2460);
        text(0x2460, is("action") ? "description" : action);
        put(0x2000, 0xd0000010); put(0x2004, 0xf9408610); put(0x2008, 0xd61f0200);
        put(0x2220, 0xd0000021); put(0x2224, 0xf9407c21);
        put(0x2228, 0xd0000010); put(0x222c, 0xf9408210); put(0x2230, 0xd61f0200);
        bind(base+0x2000, is("rename") ? "other" : arc, 1, is("override") ? 0u : 2u);
        bind(base+0x2220, instance_name.c_str(), 1);
      }
      // REG-OBJC-LOCAL-CLASS: a local class and metaclass with one
      // object-returning factory. The sole category is for another class.
      if (local) {
        const auto link = [&](uint32_t slot, uint64_t value, uint32_t next) {
          wide(slot, value | (uint64_t((next - slot) / 4) << 51));
        };
        link(0x4100, 1ull << 63, 0x4200);
        link(0x4200, is("unlisted") ? 0x8228 : 0x8200, 0x4208);
        wide(0x4208, 0x8400);
        link(0x8108, 0x8200, 0x8110);
        link(0x8110, 0x8200, 0x8200);
        link(0x8200, is("isa") ? 0x8200 : 0x8228, 0x8220);
        link(0x8220, 0x8300, 0x8248);
        link(0x8248, 0x8350, 0x8318);
        link(0x8318, 0x2600, 0x8368);
        link(0x8368, 0x2600, is("gap") ? 0x8408 : 0x8370);
        link(0x8370, 0x2500, 0x8408);
        wide(0x8408, is("category") ? 0x8200 : (1ull << 63) | 1);
        if (is("ordinal")) put(0xc070, (16u << 9) | 3);
        put(0x8300, 0x80); put(0x8350, is("instance") ? 0x80 : 0x81);
        text(0x2600, is("collision") ? "NSMutableArray" : "Sample");
        text(0x2680, is("variadic") ? "q24@0:8q16" : is("narrow-ret") ? "s16@0:8" : is("scalar") ? "B16@0:8"
             : is("struct") ? "{CGSize=dd}16@0:8"
             : is("union") ? "(U=iq)16@0:8"
             : is("unknown-enc") ? "X16@0:8"
             : is("colon-mismatch") ? "@24@0:8@16"
             : "@16@0:8");
        put(0x2500, 0x8000000c); put(0x2504, is("duplicate") || alias ? 2 : 1);
        if (is("overflow")) put(0x2504, UINT32_MAX);
        if (alias) {
          put(0xc060, 0x00f80001);
          link(0x80f8, 0x2420, 0x8100);
          text(0x2420, is("other") ? "another" : sel);
          if (is("unterminated")) std::memset(f + 0x2420, 'a', 160);
        }
        for (unsigned e : {0x2508u, 0x2514u}) {
          put(e, (is("wrong-ref") ? 0x8108u : alias && e == 0x2514u ? 0x80f8u : 0x8100u) - e);
          put(e+4, 0x2680u - (e+4));
          put(e+8, (is("bad-imp") ? 0x2200u : 0x1070u) - (e+8));
        }
      }
      auto* words = reinterpret_cast<uint32_t*>(f + 0x1000);
      uint32_t n = 0;
      // REG-OBJC-ARRAY-CLASS: stripped callers have no pre-bound name
      // or inferred ABI. Repeated sends share one verified classref.
      if (empty) words[n++] = 0xd10143ff; // SUB SP,SP,#80
      words[n++] = 0xa9be4ff4; words[n++] = 0xa9017bfd;
      if (instance) words[n++] = 0xa9bf57f6; // STP X22,X21,[SP,#-16]!
      // REG-OBJC-ADJACENT-FACTORY: like the 395-word caller at 0x100edb6e0,
      // unrelated instructions precede a locally complete receiver setup.
      if (factory) {
        // REG-OBJC-FACTORY-BATCH: like caller 3492, unrelated direct
        // calls must not disable the independent +dictionary proof. Put
        // the selector in the last slot, including beyond the first batch.
        for (unsigned j = 0; j < preceding; ++j) {
          words[n] = 0x94000000u | (0x300u + j - n); // distinct local BL
          ++n;
        }
        while (n < 380) words[n++] = 0xd503201fu;
        if (is("indirect")) words[n++] = 0xd63f0100u; // BLR X8
        if (is("tail")) { words[n] = 0x14000000u | (0x480 - n); ++n; }
      }
      words[n++] = is("skip") ? 0xb4000040u : factory ? 0x36000033u : 0xaa0003f3u;
      words[n++] = 0xf0000034; // ADRP X20, 8000
      const auto send = [&]() {
        const auto delta = 0x480 - n;
        words[n++] = 0x94000000 | delta;
      };
      // A conditional second send joins two undefined X1 values.
      // The next stub reloads X1 internally. A real MOV X3,X1 still
      // consumes its previous value and must keep the diagnostic.
      if (is("join") || is("use")) {
        auto call = [&]() {
          words[n++] = 0xf9408680; words[n++] = 0xaa1303e2; words[n++] = 0xaa1303e3;
          send();
        };
        call();
        words[n++] = 0xb40000a0; // CBZ X0, reestablish page
        call();
        words[n++] = 0xf0000034;
      }
      for (int i = 0; i < (array || factory ? 2 : 1); ++i) {
        if (factory && i) words[n++] = is("wrong-base") ? 0xf0000035 : 0xf0000034;
        words[n++] = i && is("different") ? 0xf9408a80u : 0xf9408680u;
        if (factory && i && is("narrow")) words[n-1] = 0xb9410a80; // LDR W0,[X20,#264]
        if (factory && i && is("gap")) words[n++] = 0xd503201f;
        if (empty && is("overwrite")) words[n++] = 0x910003e0; // ADD X0,SP,#0
        if (array && !empty) words[n++] = 0x528000a2; // W2 = 5
        if (dict && !factory) { words[n++] = 0xaa1303e2; words[n++] = is("use") ? 0xaa0103e3u : 0xaa1303e3u; }
        if (is("variadic")) {
          words[n++] = 0xd10043ffu; // reserve 16-byte outgoing stack area
          words[n++] = 0xd2800042u; // X2 = fixed 2
          words[n++] = 0xd28000e8u; // X8 = anonymous 7
          words[n++] = 0xf90003e8u; // outgoing Darwin stack argument
        }
        send();
        if (is("variadic")) words[n++] = 0x910043ffu; // release outgoing area
        if (instance) {
          words[n++] = is("replace") ? 0xaa1303e0u : 0xaa1d03fdu;
          words[n] = 0x94000000 | (0x400 - n); // BL ARC helper
          ++n;
          words[n++] = i ? 0xaa0003f6u : 0xaa0003f5u; // X21 and X22
        }
      }
      if (instance) {
        if (is("join-write") || is("diamond")) words[n++] = 0xaa1303e0; // former X0 is dead
        if (is("join-write")) {
          words[n++] = 0xb4000053; // CBZ X19, skip replacement
          words[n++] = 0xaa1303f5; // MOV X21,X19
        }
        for (int i = 0; i < (array ? 2 : 1); ++i) {
          if (!i && array && is("diamond")) words[n++] = 0xb4000093; // CBZ X19, second send
          words[n++] = is("no-setup") ? 0xaa1303e5u : is("escape") && !i ? 0xaa1503e2u : 0xaa1303e2u;
          if (!array) { words[n++] = 0xaa1303e3; words[n++] = 0xaa1303e4; }
          words[n++] = i && is("mixed") ? 0xaa1303e0u : i ? 0xaa1603e0u : 0xaa1503e0u;
          words[n] = 0x94000000 | (0x488 - n); // BL instance stub
          ++n;
        }
        if (is("result")) words[n++] = 0xaa0003f3u; // MOV X19,X0 reads a supposed void result
        words[n++] = is("result") ? 0xaa1303e0u : 0x52800020u;
        words[n++] = 0xa8c157f6;
      }
      // REG-OBJC-FACTORY-BRK: a separate trap does not enter a send.
      // Continue checking instructions beyond it for backward edges.
      if (is("trap") || is("trap-branch")) {
        words[n++] = 0x34000053; // CBZ W19, skip BRK
        words[n++] = 0xd4200020; // BRK #1
        if (is("trap-branch")) words[n++] = 0x54ffffa0; // B.EQ to second BL
      }
      if (factory && is("back-load")) words[n++] = 0x54ffffc0; // B.EQ to second LDR
      if (factory && is("back-call")) words[n++] = 0x37fffff3; // TBNZ to second BL
      words[n++] = 0xa9417bfd; words[n++] = 0xa8c24ff4;
      if (empty) words[n++] = 0x910143ff; // ADD SP,SP,#80
      words[n++] = 0xd65f03c0;
      if (!empty) bind(base+0x2200, label.c_str(), 1);
      auto* plan = static_cast<uint32_t*>(hex_engine_scratch_alloc(33*8));
      auto* data = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
      assert(data && plan);
      uint32_t used = 0;
      for (unsigned i = 0; i <= 8; ++i) {
        const auto more = i ? hex_engine_macho_selector_ranges(words, n, base+0x1000, f, size, data, used, plan)
                            : hex_engine_macho_display_ranges(words, n, base+0x1000, f, size, plan);
        if (!more) break;
        const auto end = used+more;
        for (unsigned j = 0; j < (i ? 33u : 6u); ++j) {
          const auto at = plan[j*2], len = plan[j*2+1];
          assert(len <= size-used && at <= size-len);
          std::memcpy(data+used, f+at, len);
          if (is("stale") && at == 0x1000) data[used] ^= 1;
          used += len;
        }
        assert(used == end);
      }
      if (is("short")) --used;
      const char* method = empty ? "fixture" : "-[Wrapper make]";
      assert(hex_engine_decompile_arm64_macho_display(words, n, base+0x1000, method, std::strlen(method),
          display | HEX_EMIT_FLAG_SOLE_RENDERER, f, size, data, used) == HEX_OK);
      const auto& ctx = hex::decompiler::get_user_decompile_context();
      if (empty) {
        assert(!ctx.lookup_call_proto(base+0x2200));
        assert(!ctx.lookup_name_entry(base+0x2200));
        const auto loss = hex_engine_decompile_get_loss_flags();
        const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
        if (factory) {
          const bool typed = c.find("extern void* objc_0000000100002200_dictionary(void*);") != std::string::npos;
          if (preceding) {
            assert(loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS); // unrelated calls
            assert(typed == ((is("") || is("trap")) && preceding < 128));
            if (typed) assert(c.find("_dictionary((void*)*(uint64_t*)unk_100008108)") != std::string::npos);
            return;
          }
          if (is("") || is("wrong-base") || is("back-load")) {
            assert(typed && !(loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
            const auto* call = "_dictionary((void*)*(uint64_t*)unk_100008108)";
            const auto first = c.find(call);
            assert(first != std::string::npos && c.find(call, first+1) != std::string::npos);
          } else {
            assert(!typed && (loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
          }
          return;
        }
        if (local) {
          constexpr auto decl = "extern void* objc_0000000100002200_assemble(void*);";
          if (is("") || is("other")) {
            assert(!loss && c.find(decl) != std::string::npos);
            constexpr auto call = "_assemble((void*)*(uint64_t*)unk_100008108)";
            const auto first = c.find(call);
            assert(first != std::string::npos && c.find(call, first+1) != std::string::npos);
          } else if (is("scalar")) {
            assert(!loss);
            assert(c.find("extern uint8_t objc_0000000100002200_assemble();") != std::string::npos);
            constexpr auto call = "_assemble(*(uint64_t*)unk_100008108)";
            const auto first = c.find(call);
            assert(first != std::string::npos && c.find(call, first+1) != std::string::npos);
            assert(c.find("return (uint8_t)objc_0000000100002200_assemble(") != std::string::npos);
          } else {
            assert(loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
            assert(c.find(decl) == std::string::npos);
            if (is("narrow-ret")) assert(c.find("extern int32_t objc_") == std::string::npos);
            if (is("variadic")) assert(c.find("unresolved stack arguments") != std::string::npos);
          }
          return;
        }
        if (is("")) {
          assert(!loss);
          assert(c.find("extern void* objc_0000000100002200_array(void*);") != std::string::npos);
          const auto first = c.find("_array((void*)*(uint64_t*)unk_100008108)");
          assert(first != std::string::npos);
          assert(c.find("_array((void*)*(uint64_t*)unk_100008108)", first + 1) != std::string::npos);
        } else assert(loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
        return;
      }
      assert(ctx.lookup_call_proto(base+0x2200)->proto_flags == 2);
      assert(!ctx.lookup_name_entry(base+0x2200)->supplies_x1);
      const auto loss = hex_engine_decompile_get_loss_flags();
      const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
      if (instance) {
        assert(ctx.lookup_call_proto(base+0x2220)->proto_flags == 2);
        assert(!ctx.lookup_name_entry(base+0x2220)->supplies_x1);
        if (is("") || is("retain") || is("diamond")) {
          assert(loss == 0);
          assert(c.find("*(uint64_t*)unk_100008108") != std::string::npos);
          assert(c.find(is("retain") ? "_objc_retain(" : "_objc_retainAutoreleasedReturnValue(") != std::string::npos);
          const auto* call = array ? " addObject:self];" : " postNotificationName:self object:self userInfo:self];";
          const auto first = c.find(call);
          assert(first != std::string::npos);
          if (array) assert(c.find(call, first+1) != std::string::npos);
          assert(c.find("__hex_unknown_post_call") == std::string::npos);
          assert(c.find("return 1;") != std::string::npos);
        } else {
          assert(loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
        }
        return;
      }
      if (is("") || is("join")) {
        assert(loss == 0);
        assert(c.find("*(uint64_t*)unk_100008108") != std::string::npos);
        assert(c.find(array ? " arrayWithCapacity:5]" : dict ?
            " dictionaryWithObjects:self forKeys:self]" : " defaultCenter]") != std::string::npos);
        assert(c.find("__hex_unknown_post_call_x") == std::string::npos);
      } else {
        assert(loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
        if (is("use")) assert(c.find("forKeys:__unknown_gp]") != std::string::npos);
      }

    };
    if (local) {
      if (!std::strcmp(sel, "assemble:")) { run("variadic"); continue; }
      for (auto* c : {"", "unlisted", "isa", "gap", "category", "ordinal", "collision", "scalar",
                      "struct", "union", "unknown-enc", "colon-mismatch", "narrow-ret",
                      "instance", "duplicate", "wrong-ref", "bad-imp", "short", "stale", "skip", "different",
                      "alias", "other", "unterminated", "overflow"})
        run(c);
      continue;
    }
    for (const auto* c : {"", "class", "provider", "weak", "weak-library", "unchained", "selector", "stale", "skip"}) run(c);
    if (factory) {
      for (auto* c : {"back-load", "back-call", "tail", "indirect", "short", "wrong-base", "narrow", "gap"}) run(c);
      for (unsigned prior : {31u, 32u, 127u, 128u}) run("", false, prior);
      for (auto* c : {"stale", "different", "weak", "back-call", "short", "indirect", "trap", "trap-branch"})
        run(c, false, 32);
    }
    if (empty) { run("different"); run("overwrite"); continue; }
    if (!dict) {
      for (auto* c : {"", "retain", "result", "no-setup", "override", "class", "helper", "weak-arc",
                      "wrong-arc-owner", "action", "rename", "replace", "join-write"})
        run(c, true);
      if (array) { run("mixed", true); run("escape", true); run("diamond", true); }
    }
    if (array) run("different");
    if (dict) { run("join"); run("use"); }
  }
}

void tail() {
  const auto words = {0xf9400400u, 0x1400003fu}; // ldr x0,[x0,#8]; b stub
  for (const char* symbol : {"_objc_msgSend$count", "imp___stubs___objc_msgSend$count"}) {
    hex_engine_user_ctx_reset();
    bind(0x4100, symbol, 1);
    const auto c = emit("-[Bag count]", words);
    assert(c.find("return [") != std::string::npos && c.find(" count];") != std::string::npos);
    assert(c.find("-[Bag count](") != std::string::npos && c.find("self") != std::string::npos);
    assert(c.find(" a2") == std::string::npos && c.find(" a3") == std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    assert(hex_engine_user_ctx_set_func(nullptr, 0, "void", 4) == HEX_OK);
    assert(emit("-[Bag clear]", words).find("return [") == std::string::npos);
  }
}

// REG-OBJC-THUNK-FORWARD: an indirect BR carries every untouched argument
// register, even when only X0 and the selector appear as explicit operands.
void indirect_forwarding() {
  hex_engine_user_ctx_reset();
  const auto words = {0xb0007121u, 0xf947ec21u, 0x90004030u, 0xf943d610u, 0xd61f0200u};
  const char* note = "tail branch forwards X2-X8, V0-V7 and stack unchanged";
  const auto c = emit("forward", words);
  assert(c.find(note) != std::string::npos);
  assert(c.find("a1, *(uint64_t*)") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
  // LDR X2,[X1] destroys an incoming argument. A symbol cannot fix it.
  assert(emit("objc_msgSend_update_", {0xb0007121, 0xf947ec22, 0x90004030, 0xf943d610, 0xd61f0200})
             .find(note) == std::string::npos);
  assert(emit("forward", words, 0u).find(note) == std::string::npos);
}

// REG-OBJC-BOOL-TAIL: ADRP X8; LDR X0,[X8,#520]; B selector stub.
// Both declarations are B40@0:8@16@24@32. A full-width UINT or even
// uint8_t does not carry the Boolean normalization guarantee.
void verified_boolean_tail() {
  const auto words = {0xb000a4a8u, 0xf9410500u, 0x1400003eu};
  const char* method = "+[Bridge application:openURL:options:]";
  const char* target = "_objc_msgSend$application:openURL:options:";
  const uint8_t args[] = {PK_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR};
  auto run = [&](const char* wrapper, uint32_t kind, uint32_t flags) {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_set_flags(3u << 16, nullptr, 0) == HEX_OK);
    assert(hex_engine_user_ctx_set_func(nullptr, 0, wrapper, std::strlen(wrapper)) == HEX_OK);
    assert(hex_engine_user_ctx_add_name(0x4100, target, std::strlen(target)) == HEX_OK);
    assert(hex_engine_user_ctx_add_call_proto(0x4100, 5, kind, flags, args, 5) == HEX_OK);
    const auto text = emit(method, words, display | HEX_EMIT_FLAG_SOLE_RENDERER);
    assert(text.find("return [") != std::string::npos);
    assert(text.find(" application:a3 openURL:a4 options:a5]") != std::string::npos);
    return hex_engine_decompile_get_loss_flags();
  };
  assert(run("uint8_t", RET_UINT, 8u) & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
  assert(run("bool", RET_UINT, 0u) & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
  for (uint32_t flags : {2u, 2u | 8u}) {
    const auto loss = run("bool", RET_UINT, flags);
    assert(loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    assert(loss & HEX_DECOMP_LOSS_DROPPED_TAIL_CALL);
  }
  assert(run("bool", RET_UINT, 8u) == HEX_DECOMP_LOSS_NONE);
  assert(run("_Bool", RET_UINT, 8u) == HEX_DECOMP_LOSS_NONE);
}

void forwarded() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$objectAtIndex:", 1);
  assert(hex_engine_user_ctx_set_flags(1u << 16, nullptr, 0) == HEX_OK); // verified integer argument
  const auto c = emit("-[Bag at:]", {0xf9400400, 0x1400003f});
  assert(c.find("objectAtIndex:a3]") != std::string::npos);
  assert(c.find(" a3)") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
}

// REG-OBJC-MULTICALL-FORWARD: save X2..X4, call a receiver factory,
// restore the original arguments and send the same three-keyword message.
void forwarded_after_call() {
  const auto words = {0xa9bd7bfdu, 0xa90153f3u, 0xf90013f5u, 0xaa0203f3u, 0xaa0303f4u,
                      0xaa0403f5u, 0x9400003au, 0xaa1303e2u, 0xaa1403e3u, 0xaa1503e4u,
                      0x9400003au, 0xf94013f5u, 0xa94153f3u, 0xa8c37bfdu, 0xd65f03c0u};
  const char* method = "-[Bag send:to:with:]";
  hex_engine_user_ctx_reset();
  bind(0x4110, "_objc_msgSend$send:to:with:", 0);
  assert(hex_engine_user_ctx_set_flags(3u << 16, nullptr, 0) == HEX_OK);
  const auto text = emit(method, words);
  assert(text.find(" send:a3 to:a4 with:a5]") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);

  // The spelling alone is insufficient. Neither a different selector with
  // matching arity nor a missing X4 restore may invent the third argument.
  auto check_unproven = [&](const char* target, uint32_t gp, bool restore, uint32_t flags) {
    hex_engine_user_ctx_reset();
    bind(0x4110, target, 0);
    assert(hex_engine_user_ctx_set_flags(gp << 16, nullptr, 0) == HEX_OK);
    uint32_t input[15];
    assert(words.size() == sizeof(input) / sizeof(input[0]));
    std::memcpy(input, words.begin(), sizeof(input));
    if (!restore) input[9] = 0xd503201fu;  // NOP in place of MOV X4,X21
    const auto rc = hex_engine_decompile_arm64(input, 15, 0x4000, method, std::strlen(method), flags);
    assert(rc == HEX_ERR_UNSUPPORTED || rc == HEX_OK);
    if (rc == HEX_OK) {
      const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
      assert(c.find("with:a5]") == std::string::npos);
    }
  };
  const char* stub = "_objc_msgSend$send:to:with:";
  check_unproven(stub, 0, true, display);
  check_unproven(stub, 2, true, display);
  check_unproven("_objc_msgSend$read:to:with:", 3, true, display);
  check_unproven(stub, 3, false, display);
  check_unproven(stub, 3, true, display | HEX_EMIT_FLAG_RECOMPILE_C);
}

// REG-DISPLAY-INFERRED-X1: a call in a Swift bridge uses the value of
// X1 after another call. Caller-inferred argument counts do not prove a
// single-register result. Keep the unknown visible instead of a dangling vN.
void inferred_post_call_gp() {
  const auto words = {0xa9bf7bfdu, 0xd2800020u, 0x9400003eu, 0xaa0103e2u, 0xaa0003e1u,
                      0xd2800040u, 0x9400003eu, 0xa8c17bfdu, 0xd65f03c0u};
  const char* method = "+[Bag read]";
  auto setup = [](uint32_t flags) {
    hex_engine_user_ctx_reset();
    bind(0x4100, "_produce", 1, flags);
    bind(0x4110, "_consume", 3);
  };
  setup(2u);
  const auto c = emit(method, words);
  assert(c.find("__hex_unknown_post_call_x(0x4008, 1)") != std::string::npos);
  assert(c.find("_consume(2, ") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_POST_CALL_VALUE);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  auto rejected = [&](uint32_t flags) {
    return hex_engine_decompile_arm64(words.begin(), words.size(), 0x4000, method,
                                      std::strlen(method), flags) == HEX_ERR_UNSUPPORTED;
  };
  assert(rejected(display | HEX_EMIT_FLAG_RECOMPILE_C));
  setup(0u);  // A declared scalar prototype is authoritative.
  assert(rejected(display));
}

// #10212 review: selector spelling alone cannot distinguish D0 from X2.
void unclassified_forwarding() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$update:", 1);
  const auto c = emit("-[Bag update:]", {0xf9400400, 0x1400003f});
  assert(c.find("a3") == std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
}

// #10212: FMOV D0,#1.0 does not write the X0 receiver.
void fp_receiver() {
  for (bool caller_fp : {false, true}) {
    hex_engine_user_ctx_reset();
    bind(0x4100, "_objc_msgSend$update:", 0);
    if (caller_fp) {
      const uint8_t fp = PK_DOUBLE;
      assert(hex_engine_user_ctx_add_call_proto(0x4100, 1, RET_UINT64, 2, &fp, 1) == HEX_OK);
    }
    const auto c = emit("-[Bag update:]", {0x1e6e1000, 0x1400003f});
    assert(c.find("update:(self, 1.0)") != std::string::npos);
    assert(c.find("a3") == std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }
}

// REG-GUESSED-PROTO-RETRY: the bridge guesses the operands of a named call,
// and one X0 result. A caller that contradicts the guess is still shown.
void contradicted_guesses() {
  constexpr uint32_t display = HEX_EMIT_FLAG_FOLD_GLOBALS | HEX_EMIT_FLAG_SOLE_RENDERER;
  const auto emit = [&](const char* method, std::initializer_list<uint32_t> words) {
    return ::emit(method, words, display);
  };
  const struct { const char* callee; uint32_t use; const char* shown; } cases[] = {
    {"_$sSS_bridgeSS", 0xaa0103e0u, ".r1"},                      // mov x0,x1
    {"_objc_msgSend$alpha", 0x9e660000u, "__hex_unknown_post_call_"},  // fmov x0,d0
    {"_CGRectGetWidth", 0x9e660000u, "((double (*)("},
  };
  for (const auto& test : cases) {
    hex_engine_user_ctx_reset();
    bind(0x4100, test.callee, 0);
    const auto c = emit("probe", {0xa9bf7bfd, 0x9400003f, test.use, 0xa8c17bfd, 0xd65f03c0});
    if (c.find(test.shown) == std::string::npos) std::fprintf(stderr, "%s", c.c_str());
    assert(c.find(test.shown) != std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() != 0u);
    // Another renderer can know more, so it gets its turn. (The message has
    // a rule of its own for such a guess.)
    const uint32_t words[] = {0xa9bf7bfd, 0x9400003f, test.use, 0xa8c17bfd, 0xd65f03c0};
    assert(std::strchr(test.callee, '$') == test.callee + 13 ||
           hex_engine_decompile_arm64(words, 5, 0x4000, "probe", 5, HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_ERR_UNSUPPORTED);
    // A prototype that somebody declared is evidence, so nothing drops it.
    hex_engine_user_ctx_reset();
    bind(0x4100, test.callee, 0, 0);
    const auto status = hex_engine_decompile_arm64(words, 5, 0x4000, "probe", 5, display);
    assert(status == HEX_ERR_UNSUPPORTED);
  }
  // The selector takes three values; the guess names one.
  hex_engine_user_ctx_reset();
  const uint8_t kinds[] = {PK_DOUBLE, PK_DOUBLE};
  assert(hex_engine_user_ctx_add_name(0x4100, "_objc_msgSend$setX:y:z:", 23) == HEX_OK);
  assert(hex_engine_user_ctx_add_call_proto(0x4100, 2, RET_UINT64, 2, kinds, 2) == HEX_OK);
  const auto c = emit("-[Bag reset]", {0xa9bf7bfd, 0x1e6e1000, 0x1e6e1001, 0x9400003d, 0xa8c17bfd, 0xd65f03c0});
  assert(c.find("setX:y:z:(self, 1.0, 1.0, __unknown_gp)") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  // mov x2,#7: X3 of the second value was never written.
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$load:error:", 1);
  const auto partial = emit("sub_4000", {0xa9bf7bfd, 0x94000100, 0xd28000e2, 0x9400003d, 0xa8c17bfd, 0xd65f03c0});
  assert(partial.find("load:7 error:__unknown_gp]") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  // movi v0.2d,#0; str q0,[sp,#16]: the zeros belong to the frame.
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$allKeys", 0);
  const auto keys = emit("-[Bag keys]", {0xa9be7bfd, 0x6f00e400, 0x3d8007e0, 0x9400003d, 0xa8c27bfd, 0xd65f03c0});
  assert(keys.find("[self allKeys]") != std::string::npos);
  // The same leftover Q0 is not the key, and the unproven key stays visible.
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$objectForKey:", 0);
  assert(hex_engine_user_ctx_set_flags(1u << 16, nullptr, 0) == HEX_OK);
  const auto key = emit("-[Bag at:]", {0xa9be7bfd, 0x6f00e400, 0x3d8007e0, 0x9400003d, 0xa8c27bfd, 0xd65f03c0});
  assert(key.find("[self objectForKey:__unknown_gp]") != std::string::npos);
  // REG-OBJC-STACK-VECTOR: storing a zero to the frame does not kill
  // Q0. Neither a familiar selector nor a fresh X2 proves the register bank.
  for (const auto* sel : {"objectForKey:", "setPosition:"}) {
    hex_engine_user_ctx_reset();
    const auto symbol = std::string("_objc_msgSend$") + sel;
    bind(0x4100, symbol.c_str(), 0);
    const auto ambiguous = emit("-[Bag seven]", {0xa9be7bfd, 0x6f00e400, 0x3d8007e0, 0xd28000e2, 0x9400003c, 0xa8c27bfd, 0xd65f03c0});
    assert(ambiguous.find(std::string("[self ") + sel + "__unknown_gp]") != std::string::npos);
    assert(ambiguous.find(":7]") == std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }
  // A known three-GP prototype resolves the same ambiguity.
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$objectForKey:", 3, 0);
  const auto seven = emit("-[Bag seven]", {0xa9be7bfd, 0x6f00e400, 0x3d8007e0, 0xd28000e2, 0x9400003c, 0xa8c27bfd, 0xd65f03c0});
  assert(seven.find("[self objectForKey:7]") != std::string::npos);
  // mov x2,#7 can be stale beside a value in D0 or in an unread Q0.
  for (const auto& [name, load, shown] : std::initializer_list<std::tuple<const char*, uint32_t, const char*>>{
         {"_objc_msgSend$setAlpha:", 0x1e6e1000u, "1.0"}, {"_objc_msgSend$setPosition:", 0x3dc00400u, "[self setPosition:__unknown_gp]"}}) {
    hex_engine_user_ctx_reset();
    bind(0x4100, name, 0);
    const auto fp = emit("-[View show]", {0xa9bf7bfd, load, 0xd28000e2, 0x9400003d, 0xa8c17bfd, 0xd65f03c0});
    if (fp.find(shown) == std::string::npos || fp.find(":7]") != std::string::npos) std::fprintf(stderr, "%s", fp.c_str());
    assert(fp.find(shown) != std::string::npos && fp.find(":7]") == std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }
  // ldr q0,[x0,#16]; str q0,[x0,#32]: the vector is saved and passed on.
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$setPosition:", 0);
  const auto saved = emit("-[View show]", {0xa9bf7bfd, 0x3dc00400, 0x3d800800, 0xd28000e2, 0x9400003c, 0xa8c17bfd, 0xd65f03c0});
  assert(saved.find("[self setPosition:__unknown_gp]") != std::string::npos);
  // movi v0.2d,#0; str q0,[x0,#32]: a zero that goes to the object may be the operand too.
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$setPosition:", 0);
  const auto zero = emit("-[View show]", {0xa9bf7bfd, 0x6f00e400, 0x3d800800, 0xd28000e2, 0x9400003c, 0xa8c17bfd, 0xd65f03c0});
  assert(zero.find("[self setPosition:__unknown_gp]") != std::string::npos);
  // fmov d0,#1.0 before load:error: may be an operand. The other one shows.
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$load:error:", 0);
  assert(hex_engine_user_ctx_set_flags(2u << 16, nullptr, 0) == HEX_OK);
  const auto mixed = emit("-[Bag load:error:]", {0xa9bf7bfd, 0x1e6e1000, 0x9400003e, 0xa8c17bfd, 0xd65f03c0});
  assert(mixed.find("load:error:(self, 1.0, __unknown_gp)") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
}

// REG-LONG-FUNCTION-NAME: such a name used to reject the whole function.
void long_names() {
  hex_engine_user_ctx_reset();
  const auto emit = [](const char* name, std::initializer_list<uint32_t> words) {
    return ::emit(name, words, HEX_EMIT_FLAG_FOLD_GLOBALS | HEX_EMIT_FLAG_SOLE_RENDERER);
  };
  const std::initializer_list<uint32_t> body = {0xd2800540u, 0xd65f03c0u};  // mov x0,#42; ret
  const auto method = "-[Sheet " + std::string(150, 'p') + ":]";
  assert(emit(method.c_str(), body).find(method + "(") != std::string::npos);
  const auto symbol = "$s4Game" + std::string(400, 'x');
  const auto c = emit(symbol.c_str(), body);
  assert(c.find(std::string(100, 'x')) != std::string::npos && c.find("return 42;") != std::string::npos);
  assert(emit((symbol + "A").c_str(), body) != emit((symbol + "B").c_str(), body));
  // C for a compiler needs the real name, and another renderer can print it.
  assert(hex_engine_decompile_arm64(body.begin(), body.size(), 0x4000, symbol.c_str(), symbol.size(),
                                    HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_ERR_UNSUPPORTED);
  assert(hex_engine_decompile_arm64(body.begin(), body.size(), 0x4000, symbol.c_str(), symbol.size(),
                                    HEX_EMIT_FLAG_RECOMPILE_C) == HEX_ERR_UNSUPPORTED);
}

void slot_forwarding() {
  for (unsigned gp : {0u, 2u}) {
    hex_engine_user_ctx_reset();
    bind(0x4100, "_objc_msgSend", 0);
    assert(hex_engine_user_ctx_set_func(nullptr, 0, "id", 2) == HEX_OK);
    assert(hex_engine_user_ctx_set_flags(gp << 16, nullptr, 0) == HEX_OK);
    uint8_t slot[136] = {0x20, 0x40};
    std::memcpy(slot + 8, "openURL:options:", 16);
    assert(hex_engine_user_ctx_set_objc_slots(slot, sizeof(slot), 1) == HEX_OK);
    const auto c = emit("-[Bag openURL:options:]", {0xa9bf7bfd, 0x90000008, 0xf9401101,
                                                   0x9400003d, 0xa8c17bfd, 0xd65f03c0});
    assert(c.find("id -[Bag openURL:options:]") != std::string::npos);
    assert(c.find("return ") != std::string::npos);
    assert(c.find(gp ? "[self openURL:a3 options:a4]" : "_objc_msgSend(") != std::string::npos);
    if (!gp) assert(c.find("a3") == std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }
}

void renames() {
  hex_engine_user_ctx_reset();
  assert(hex_engine_user_ctx_add_var_rename("a3", 2, "self", 4) == HEX_OK);
  const auto c = emit("-[Bag update:]", {0x8b020000, 0xd65f03c0});
  assert(c.find("return a1 + self;") != std::string::npos);
}

// #10308 / 5120583448: check the exact discarded lvalue read. Generated
// standalone C may qualify that same load with its unaligned alias typedef.
bool sole_void_index_read(const std::string& code, const std::string& operand) {
  const auto i = code.find("[1]");
  if (i == std::string::npos || i != code.rfind("[1]") || code.find("return ") != std::string::npos)
    return false;
  return code.find("\n    " + operand + ";\n") != std::string::npos ||
         (code.find("typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;") != std::string::npos &&
          code.find("\n    (*(__hex_alias_u64*)&" + operand + ");\n") != std::string::npos);
}

void verified_void() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$removeAllObjects", 1);
  assert(hex_engine_user_ctx_set_func(nullptr, 0, "void", 4) == HEX_OK);
  const auto c = emit("-[Bag clear]", {0xf9400400, 0x1400003f});
  assert(c.find("void __Bag_clear_(") != std::string::npos);
  assert(c.find(" removeAllObjects];") != std::string::npos && c.find("return [") == std::string::npos);
  const auto local = emit("-[Bag clear]", {0xa9bf7bfd, 0x9400003f, 0xa8c17bfd, 0xd65f03c0});
  assert(local.find("void __Bag_clear_(") != std::string::npos);
  assert(local.find(" removeAllObjects];") != std::string::npos);
  assert(local.find("return ") == std::string::npos);
  assert(local.find(" removeAllObjects];") == local.rfind(" removeAllObjects];"));
  // #10212: void suppresses the result, not the read feeding X0.
  const auto load = emit("-[Bag clear]", {0xf9400400, 0xd65f03c0});
  assert(sole_void_index_read(load, "a1[1]"));
  const auto used = emit("-[Bag clear]", {0xf9400400, 0xf9000040, 0xd65f03c0});
  assert(used.find("[1]") != std::string::npos && used.find("[1]") == used.rfind("[1]"));
  const auto adjusted = emit("-[Bag clear]", {0xf9400400, 0x91000400, 0xd65f03c0});
  assert(sole_void_index_read(adjusted, "a1[1]"));
  assert(hex_engine_user_ctx_set_flags(HEX_USER_CTX_FLAG_OBJC_VOID_RECEIVER, nullptr, 0) == HEX_OK);
  const auto typed = emit("-[Bag clear]", {0xf9400400, 0xd65f03c0});
  assert(typed.find("void __Bag_clear_(id self, SEL _cmd)") != std::string::npos);
  assert(sole_void_index_read(typed, "((uint64_t*)self)[1]"));
  assert(hex_engine_user_ctx_add_var_rename("a1", 2, "customer", 8) == HEX_OK);
  const auto renamed = emit("-[Bag clear]", {0xf9400400, 0xd65f03c0});
  assert(sole_void_index_read(renamed, "customer[1]"));
#if __has_include("decompiler/ir/ir_objc_display.hpp")
  // #10208 has its own AST projection. It needs unsynthesized parameter names.
  hex_engine_user_ctx_reset();
  const auto projected = emit("-[Bag clear]", {0xf9400400, 0xd65f03c0}, display | HEX_EMIT_FLAG_OBJC_VOID_METHOD);
  assert(projected.find("void __Bag_clear_(id self, SEL _cmd)") != std::string::npos);
  assert(projected.find("return ") == std::string::npos);
  assert(sole_void_index_read(projected, "((uint64_t*)self)[1]"));
  // #10212: the final #10208 AST projection declines opaque message
  // text, so the BL result at RET must already have been treated as void.
  bind(0x4100, "_objc_msgSend$removeAllObjects", 1);
  const auto call = emit("-[Bag clear]", {0xa9bf7bfd, 0x9400003f, 0xa8c17bfd, 0xd65f03c0},
                         display | HEX_EMIT_FLAG_OBJC_VOID_METHOD);
  assert(call.find("void __Bag_clear_(") != std::string::npos);
  assert(call.find(" removeAllObjects];") != std::string::npos);
  assert(call.find("return ") == std::string::npos);
#endif
}

void void_aliases() {
  auto reset = [] {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_set_func(nullptr, 0, "void", 4) == HEX_OK);
    assert(hex_engine_user_ctx_set_flags(HEX_USER_CTX_FLAG_OBJC_VOID_RECEIVER, nullptr, 0) == HEX_OK);
  };
  auto rename = [](const char* slot, const char* value) {
    assert(hex_engine_user_ctx_add_var_rename(slot, std::strlen(slot), value, std::strlen(value)) == HEX_OK);
  };
  auto check = [](const char* params, const char* read) {
    const auto c = emit("-[Bag clear]", {0xf9400400, 0xd65f03c0});
    assert(c.find(std::string("void __Bag_clear_(") + params + ")") != std::string::npos);
    assert(sole_void_index_read(c, read));
  };
  reset();
  rename("self", "customer");
  check("id customer, SEL _cmd", "((uint64_t*)customer)[1]");
  rename("_cmd", "customer");
  check("id customer, SEL customer_1", "((uint64_t*)customer)[1]");
  rename("a2", "action");
  check("id customer, SEL action", "((uint64_t*)customer)[1]");
  rename("a1", "buyer");
  check("uint64_t* buyer, SEL action", "buyer[1]");
  reset();
  rename("_cmd", "customer");
  check("id self, SEL customer", "((uint64_t*)self)[1]");
  rename("self", "while");
  check("id while_1, SEL customer", "((uint64_t*)while_1)[1]");

  // #10212: the address and load also get names. Neither three user
  // renames nor three keyword collisions can hide a verified selector.
  reset();
  rename("a1", "buyer");
  rename("a2", "action");
  rename("v1", "amount");
  rename("v2", "cost");
  check("uint64_t* buyer, SEL action", "buyer[1]");
  reset();
  rename("a1", "while");
  rename("a2", "action");
  rename("v1", "while");
  rename("v2", "while");
  check("uint64_t* while_1, SEL action", "while_1[1]");
  const auto c = emit("-[Bag clear]", {0xf9400400, 0xd65f03c0});
  assert(c.find("uint64_t* while_2;") != std::string::npos);
  reset();
  rename("self", "a1");
  check("id a1, SEL _cmd", "((uint64_t*)a1)[1]");
}

void anonymous_call() {
  hex_engine_user_ctx_reset();
  // A local RET after an unnamed BL may just expose incidental X0.
  const auto c = emit("-[Bag update]", {0xa9bf7bfd, 0x9400003f, 0xa8c17bfd, 0xd65f03c0});
  assert(c.find("__Bag_update_(") != std::string::npos);
}

void clobber() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$lastObject", 1);
  bind(0x4110, "_objc_msgSend$foo:", 0);
  assert(hex_engine_user_ctx_set_func(nullptr, 0, "id", 2) == HEX_OK);
  // BL lastObject; MOV X2,X0; restore frame; B foo: overwrites X1.
  const auto c = emit("-[Bag last]", {0xa9bf7bfd, 0xf9400400, 0x9400003e, 0xaa0003e2, 0xa8c17bfd, 0x1400003f});
  assert(c.find("__hex_unknown_post_call_x") == std::string::npos);
  assert(c.find("id -[Bag last](") != std::string::npos && c.find("self") != std::string::npos);
  assert(c.find(" lastObject]") != std::string::npos && c.find(" foo:") != std::string::npos);
  // A genuine add x0,x0,x1 after BL must retain the unknown.
  const auto use = emit("-[Bag last]", {0xa9bf7bfd, 0xf9400400, 0x9400003e, 0x8b010000, 0xa8c17bfd, 0xd65f03c0});
  assert(use.find("__hex_unknown_post_call_x(0x4008, 1)") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNSUPPORTED_INSN);
  const auto plain = emit("-[Bag last]", {0xf9400400, 0x1400003f}, HEX_EMIT_FLAG_NONE);
  assert(plain.find("__Bag_last_(") != std::string::npos);
}

void foundation() {
  const auto words = {0xd28001a0u, 0xd2800021u, 0xd2800022u, 0x9400003du, 0xd65f03c0u};
  for (uint32_t flags : {2u, 0u}) {
    hex_engine_user_ctx_reset();
    bind(0x4100, "_NSSearchPathForDirectoriesInDomains", 4, flags);
    const auto c = emit("caller", words);
    assert(c.find(flags ? "Domains(13, 1, 1);" : "Domains(13, 1, 1, a4);") != std::string::npos);
  }
}
void cfstring() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_NSLog", 1);
  uint8_t slot[136] = {0x20, 0x40};
  std::memcpy(slot + 8, "AppController", 13);
  const auto words = {0x90000000u, 0x91008000u, 0x9400003eu, 0xd65f03c0u};
  assert(hex_engine_user_ctx_set_objc_slots(slot, sizeof(slot), 0) == HEX_OK);
  assert(emit("entry", words).find("unk_4020 /* @\"AppController\" */") != std::string::npos);
  assert(emit("entry", words, HEX_EMIT_FLAG_NONE).find("AppController") == std::string::npos);
  const auto recompiled = emit("entry", words, display | HEX_EMIT_FLAG_RECOMPILE_C);
  assert(recompiled.find("AppController") == std::string::npos);
  assert(recompiled.find("_NSLog((void*)((uint64_t)unk_4000 + 32))") != std::string::npos);
  // #10212: recompile mode keeps the page and offset separate. Use a
  // page-aligned literal too, so both paths see the exact same unk_4000
  // operand and only the display printer may annotate it.
  slot[0] = 0;
  assert(hex_engine_user_ctx_set_objc_slots(slot, sizeof(slot), 0) == HEX_OK);
  const auto page = {0x90000000u, 0x9400003fu, 0xd65f03c0u};
  assert(emit("entry", page).find("unk_4000 /* @\"AppController\" */") != std::string::npos);
  const auto plain = emit("entry", page, display | HEX_EMIT_FLAG_RECOMPILE_C);
  assert(plain.find("_NSLog(unk_4000)") != std::string::npos);
  assert(plain.find("AppController") == std::string::npos);
  slot[0] = 0x20;
  slot[9] = '*';
  slot[10] = '/';
  assert(hex_engine_user_ctx_set_objc_slots(slot, sizeof(slot), 0) == HEX_ERR_INVALID_ARG);
  // #10212: reject the malformed 0x4020 literal and discard the previous
  // 0x4000 batch. Neither call may retain an annotation after rejection.
  assert(emit("entry", words).find("Controller") == std::string::npos);
  const auto rejected = emit("entry", page);
  assert(rejected.find("_NSLog(unk_4000)") != std::string::npos);
  assert(rejected.find("AppController") == std::string::npos);
}

void mixed_objc_slots() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend", 2);
  bind(0x4200, "_NSLog", 1);
  // #10212: the first record after the selector prefix is a CFString.
  // A space is legal in a string and invalid in a selector.
  constexpr size_t stride = 136;
  uint8_t slots[2 * stride] = {0x20, 0x40};
  std::memcpy(slots + 8, "count", 5);
  slots[stride] = 0x28;
  slots[stride + 1] = 0x40;
  std::memcpy(slots + stride + 8, "App Controller", 14);
  assert(hex_engine_user_ctx_set_objc_slots(slots, sizeof(slots), 1) == HEX_OK);
  const auto msg = emit("-[Player count]", {0x90000008, 0xf9401101, 0x9400003e, 0xd65f03c0});
  assert(msg.find("[self count]") != std::string::npos);
  const auto str = emit("entry", {0x90000000, 0x9100a000, 0x9400007e, 0xd65f03c0});
  assert(str.find("unk_4028 /* @\"App Controller\" */") != std::string::npos);
  assert(hex_engine_user_ctx_set_objc_slots(slots, sizeof(slots), 2) == HEX_ERR_INVALID_ARG);
  slots[9] = ' ';
  assert(hex_engine_user_ctx_set_objc_slots(slots, sizeof(slots), 1) == HEX_ERR_INVALID_ARG);
}

// REG-VOID-SUPER-SELREF: a selector and verified v16@0:8 must coexist.
// A non-nullary message embeds a parameter and remains opaque to the
// two-parameter projection. The selector load survives in both cases.
void void_super_selref() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSendSuper2", 2);
  const auto words = {0xd100c3ffu, 0xa9014ff4u, 0xa9027bfdu, 0x910083fdu, 0xaa0003f3u,
                      0x90000008u, 0xf9438508u, 0xa90023e0u, 0x90000008u, 0xf942bd01u,
                      0x910003e0u, 0x94000035u, 0x90000008u, 0xb98ef508u, 0x38286a7fu,
                      0xa9427bfdu, 0xa9414ff4u, 0x9100c3ffu, 0xd65f03c0u};
  const auto project = [&] { return emit("-[Page open]", words, display | HEX_EMIT_FLAG_OBJC_VOID_METHOD); };
  assert(project().find("_objc_msgSendSuper2(") != std::string::npos);
  uint8_t slot[136] = {0x78, 0x45};
  std::memcpy(slot + 8, "open", 4);
  assert(hex_engine_user_ctx_set_objc_slots(slot, sizeof(slot), 1) == HEX_OK);
  const auto c = project();
  assert(c.find("[super open] /* initial selector */") != std::string::npos);
  assert(c.find("void __Page_open_(id self, SEL _cmd)") != std::string::npos);
  assert(c.find("*(uint64_t*)unk_4578") != std::string::npos);
  assert(c.find("*(uint64_t*)unk_4708") != std::string::npos);
  assert(c.find("return ") == std::string::npos && c.find(" = 0;") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  slot[12] = ':';
  assert(hex_engine_user_ctx_set_objc_slots(slot, sizeof(slot), 1) == HEX_OK);
  assert(project().find("[super open") == std::string::npos);
}

// REG-OBJC-FRAME-ARG: the error: operand must use the same storage as
// the preceding store when the frame byte array becomes a struct.
void frame_argument() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$update:", 3);
  const auto c = emit("-[Page update]", {0xd10083ff, 0xf90007ff, 0x910023e2, 0x9400003d, 0x910083ff, 0xd65f03c0});
  assert(c.find("struct stack_frame {") != std::string::npos);
  assert(c.find(" update:") != std::string::npos && c.find("&frame.local_18") != std::string::npos);
  assert(c.find("stack_frame +") == std::string::npos);
}

// REG-OBJC-DUAL-USE: X0 = [self init], STR X0,[X19,#16], [X0 update].
// The initializer must execute once and its result must survive the store.
void message_result_used_twice() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend$init", 2);
  bind(0x4200, "_objc_msgSend$update", 2);
  const auto c = emit("-[Page update]", {0xaa0003f3, 0x9400003f, 0xf9000a60, 0x9400007d, 0xd65f03c0});
  assert(c.find("uint64_t v1;") != std::string::npos);
  assert(c.find("v1 = [self init];") != std::string::npos);
  assert(c.find("\n    self[2] = v1;\n") != std::string::npos ||
         c.find("\n    (*(__hex_alias_u64*)&self[2]) = v1;\n") != std::string::npos);
  assert(c.find("self[2]") == c.rfind("self[2]"));
  assert(c.find("[v1 update]") != std::string::npos);
  assert(c.find("[self init]") == c.rfind("[self init]"));
}

void selrefs() {
  hex_engine_user_ctx_reset();
  bind(0x4100, "_objc_msgSend", 2);
  uint8_t slot[136] = {0x20, 0x40, 0, 0, 0, 0, 0, 0, 'c', 'o', 'u', 'n', 't'};
  const auto words = {0x90000008u, 0xf9401101u, 0x9400003eu, 0xd65f03c0u};
  assert(emit("-[Player count]", words).find("_objc_msgSend(") != std::string::npos);
  assert(hex_engine_user_ctx_set_flags(HEX_USER_CTX_FLAG_OBJC_C_SYNTAX, nullptr, 0) == HEX_OK);
  const auto runtime_call = emit("f", words);
  assert(runtime_call.find("_objc_msgSend(") != std::string::npos);
  assert(hex_engine_user_ctx_set_flags(0, nullptr, 0) == HEX_OK);
  assert(hex_engine_user_ctx_set_objc_slots(slot, sizeof(slot), 1) == HEX_OK);
  assert(emit("-[Player count]", words).find("[self count]") != std::string::npos);
  // #10217: LDR X1,[X8,#32] reads a mutable slot. Its initial
  // spelling is display metadata and cannot change a C expression.
  assert(hex_engine_user_ctx_set_flags(HEX_USER_CTX_FLAG_OBJC_C_SYNTAX, nullptr, 0) == HEX_OK);
  assert(emit("f", words) == runtime_call);
  assert(hex_engine_user_ctx_set_flags(0, nullptr, 0) == HEX_OK);
  for (uint32_t load : {0x91008101u, 0xb9402101u, 0xf9401501u}) {
    const auto c = emit("f", {0x90000008, load, 0x9400003e, 0xd65f03c0});
    assert(c.find("_objc_msgSend(") != std::string::npos);
  }
  assert(emit("f", {0x90000008, 0xf9401101, 0xf9400021, 0x9400003d, 0xd65f03c0})
             .find("_objc_msgSend(") != std::string::npos);
  bind(0x4100, "_objc_msgSend", 0);
  assert(emit("-[Player count]", words).find("[self count]") != std::string::npos);
  slot[9] = ';';
  assert(hex_engine_user_ctx_set_objc_slots(slot, sizeof(slot), 1) == HEX_ERR_INVALID_ARG);
  assert(emit("f", words).find("_objc_msgSend(") != std::string::npos);
}

// REG-OBJC-NON-NULLARY-X1: plain C selector stubs (objc_<VA>_<sel>) for
// verified non-nullary SDK class/instance methods supply X1 themselves.
// Calling one after a clobbering BL must omit the clobbered X1 instead of
// triggering OP_CALL_CLOBBER VAL_FAIL rollback. Inferred or variadic
// prototypes must NOT trigger skip_stub_x1 (fail-closed).
void non_nullary_supplies_x1_stub() {
  struct Case {
    const char* name;
    const uint8_t kinds[4];
    uint32_t argc;
    uint32_t proto_flags;
    bool expect_two_args;
    bool expect_resolved;
  };
  const Case cases[] = {
      {"objc_0000000000004100_numberWithBool_",
       {PK_PTR, PK_PTR, PK_INT, 0u}, 3u, 0u, true, true},
      {"objc_0000000000004100_stringWithUTF8String_",
       {PK_PTR, PK_PTR, PK_PTR, 0u}, 3u, 0u, true, true},
      {"objc_0000000000004100_setObject_forKey_",
       {PK_PTR, PK_PTR, PK_PTR, PK_PTR}, 4u, 0u, false, true},
      // Negative controls: inferred (flag=2) and variadic (flag=1) stay fail-closed.
      {"objc_0000000000004100_numberWithBool_",
       {PK_PTR, PK_PTR, PK_INT, 0u}, 3u, 2u, false, false},
      {"objc_0000000000004100_stringWithFormat_",
       {PK_PTR, PK_PTR, PK_PTR, 0u}, 3u, 1u, false, false},
  };
  for (const auto& tc : cases) {
    hex_engine_user_ctx_reset();
    hex_engine_scratch_reset();
    bind(0x4200, "helper", 0u, 0u);
    assert(hex_engine_user_ctx_add_name(0x4100, tc.name, std::strlen(tc.name)) == HEX_OK);
    auto& ctx = const_cast<hex::decompiler::UserDecompileContext&>(
        hex::decompiler::get_user_decompile_context());
    auto* entry = const_cast<hex::decompiler::CallNameEntry*>(
        ctx.lookup_name_entry(0x4100));
    assert(entry);
    entry->supplies_x1 = true;
    entry->nullary_selector = false;
    assert(hex_engine_user_ctx_add_call_proto(
               0x4100, tc.argc, RET_PTR, tc.proto_flags, tc.kinds, tc.argc) == HEX_OK);
    // Caller at 0x4000:
    //   stp x29, x30, [sp, #-16]!
    //   mov x29, sp
    //   mov x19, x0
    //   mov x20, x2
    //   mov x21, x3
    //   bl  0x4200          ; clobbers X1 (caller-saved)
    //   mov x0, x19
    //   mov x2, x20
    //   mov x3, x21
    //   bl  0x4100          ; objc_<VA>_<sel>
    //   ldp x29, x30, [sp], #16
    //   ret
    const std::initializer_list<uint32_t> words = {
        0xa9bf7bfdu, 0x910003fdu, 0xaa0003f3u, 0xaa0203f4u,
        0xaa0303f5u, 0x9400007bu, 0xaa1303e0u, 0xaa1403e2u,
        0xaa1503e3u, 0x94000037u, 0xa8c17bfdu, 0xd65f03c0u,
    };
    if (tc.expect_resolved) {
      const auto out = emit("f", words);
      assert(out.find(tc.name) != std::string::npos);
      assert(out.find("__hex_unknown_post_call_x") == std::string::npos);
      assert((hex_engine_decompile_get_loss_flags() & 2u) == 0u);
      const auto call_pos = out.rfind(std::string(tc.name) + "(");
      assert(call_pos != std::string::npos);
      const auto end_pos = out.find(")", call_pos);
      assert(end_pos != std::string::npos);
      const std::string call_args = out.substr(call_pos, end_pos - call_pos + 1);
      // Count commas in the emitted call argument list:
      //   argc=3 (X0, X2)     -> 1 comma (2 args, X1 omitted)
      //   argc=4 (X0, X2, X3) -> 2 commas (3 args, X1 omitted)
      size_t commas = 0;
      for (char ch : call_args) if (ch == ',') ++commas;
      assert(commas == (tc.expect_two_args ? 1u : 2u));
    } else {
      // Negative control: must fail closed (reject with VAL_FAIL / non-OK, or keep loss flags set).
      const auto st = hex_engine_decompile_arm64(words.begin(), words.size(), 0x4000, "f", 1u, display);
      if (st == HEX_OK) {
        const std::string out(hex_engine_decompile_get_text_ptr(),
                              hex_engine_decompile_get_text_len());
        assert((hex_engine_decompile_get_loss_flags() & 2u) != 0u ||
               out.find("__hex_unknown_post_call_x") != std::string::npos);
      }
    }
  }
}

void direct_objc_dispatch_proto_and_super2() {
  constexpr uint64_t base = 0x100000000ull;
  constexpr uint32_t size = 0x10000;
  enum Variation { Normal, Bypass, PairLoad, PopPair, PopSingle, BadOrdinal, ImportedSelf, ZeroSelf, PrototypeOnly };
  struct DirectCase {
    const char* name;
    bool is_super2;
    const char* sel;
    const char* owner;       // nullptr => no classref proof
    const char* provider;
    bool expect_resolved;
    bool expect_bool_ret;
    bool numeric = false;
    bool manual = false;
    bool nslog = false;
    bool pair_overwrite = false;
    Variation variation = Normal;
  };
  static constexpr DirectCase cases[] = {
      {"msgSend_class_proto", false, "class", nullptr, nullptr, false, false},
      {"msgSend_init_proto", false, "init", nullptr, nullptr, false, false},
      {"msgSend_isEqual_proto", false, "isEqual:", nullptr, nullptr, false, false},
      {"msgSend_fastenum_proto", false, "countByEnumeratingWithState:objects:count:", nullptr, nullptr, false, false},
      // REG-DISPLAY-REVIEW-SELECTOR: Clang accepts a root-class declaration
      // of -(double)valueForKey:(double)x. D0=1.0 must not turn into GP a3.
      {"numeric_selector", false, "valueForKey:", nullptr, nullptr, false, false, true},
      {"numeric_manual", false, "valueForKey:", nullptr, nullptr, true, false, true, true},
      // A known SDK class is deliberately paired with a user-declared ABI
      // to test explicit override precedence even when inference would succeed.
      {"numeric_sdk_manual", false, "invocationWithMethodSignature:", "_OBJC_CLASS_$_NSInvocation",
       "/System/Library/Frameworks/Foundation.framework/Foundation", true, false, true, true},
      {"numeric_proto_only", false, "invocationWithMethodSignature:", "_OBJC_CLASS_$_NSInvocation",
       "/System/Library/Frameworks/Foundation.framework/Foundation", true, false, true, true, false, false, PrototypeOnly},
      {"nslog_constant", false, "unused", nullptr, nullptr, true, false, false, false, true, false},
      {"nslog_pair_overwrite", false, "unused", nullptr, nullptr, false, false, false, false, true, true},
      {"nslog_bypass", false, "unused", nullptr, nullptr, false, false, false, false, true, false, Bypass},
      {"msgSend_description_neg", false, "description", nullptr, nullptr, false, false},
      {"msgSend_count_neg", false, "count", nullptr, nullptr, false, false},
      {"msgSend_textchecking_sdk", false, "regularExpressionCheckingResultWithRanges:count:regularExpression:",
       "_OBJC_CLASS_$_NSTextCheckingResult", "/System/Library/Frameworks/Foundation.framework/Foundation", true, false},
      {"msgSend_isMainThread", false, "isMainThread", "_OBJC_CLASS_$_NSThread",
       "/System/Library/Frameworks/Foundation.framework/Foundation", true, true},
      {"msgSend_invocation_sdk", false, "invocationWithMethodSignature:",
       "_OBJC_CLASS_$_NSInvocation", "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", true, false},
      {"msgSend_PairLoad", false, "invocationWithMethodSignature:",
       "_OBJC_CLASS_$_NSInvocation", "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
       false, false, false, false, false, false, PairLoad},
      {"msgSend_PopPair", false, "invocationWithMethodSignature:",
       "_OBJC_CLASS_$_NSInvocation", "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
       false, false, false, false, false, false, PopPair},
      {"msgSend_PopSingle", false, "invocationWithMethodSignature:",
       "_OBJC_CLASS_$_NSInvocation", "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
       false, false, false, false, false, false, PopSingle},
      {"msgSend_BadOrdinal", false, "invocationWithMethodSignature:",
       "_OBJC_CLASS_$_NSInvocation", "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
       false, false, false, false, false, false, BadOrdinal},
      {"msgSendSuper2_init_pos", true, "init",
       "_OBJC_CLASS_$_NSObject", "/usr/lib/libobjc.A.dylib", true, false},
      {"msgSendSuper2_imported_self", true, "init",
       "_OBJC_CLASS_$_NSObject", "/usr/lib/libobjc.A.dylib", false, false, false, false, false, false, ImportedSelf},
      {"msgSendSuper2_zero_self", true, "init",
       "_OBJC_CLASS_$_NSObject", "/usr/lib/libobjc.A.dylib", false, false, false, false, false, false, ZeroSelf},
      {"msgSendSuper2_unknown_neg", true, "unknownLocalSelector:",
       "_OBJC_CLASS_$_NSObject", "/usr/lib/libobjc.A.dylib", false, false},
  };
  for (const auto& tc : cases) {
    hex_engine_user_ctx_reset();
    hex_engine_scratch_reset();
    auto* f = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(f);
    std::memset(f, 0, size);
    auto put = [&](uint32_t at, uint32_t x) { std::memcpy(f + at, &x, 4); };
    auto wide = [&](uint32_t at, uint64_t x) { std::memcpy(f + at, &x, 8); };
    auto text = [&](uint32_t at, const char* s) { std::memcpy(f + at, s, std::strlen(s)); };

    const bool has_owner = tc.owner != nullptr;
    const bool owner_is_objc = has_owner && !std::strcmp(tc.provider, "/usr/lib/libobjc.A.dylib");
    const uint32_t num_dylibs = (has_owner && !owner_is_objc) ? 2u : 1u;

    auto adrp = [&](uint32_t from_off, uint32_t to_page, uint32_t rd) -> uint32_t {
      const int64_t pd = (int64_t(to_page & ~0xfffu) - int64_t(from_off & ~0xfffu)) >> 12;
      const uint32_t imm = uint32_t(pd) & 0x1fffffu;
      return 0x90000000u | ((imm & 3u) << 29) | ((imm >> 2) << 5) | (rd & 31u);
    };

    // Mach-O 64 header: 4 segments + dylibs + LC_DYLD_CHAINED_FIXUPS (matches sdk_class_methods layout)
    put(0, 0xfeedfacf); put(4, 0x100000c); put(12, 2);
    put(16, 4u + num_dylibs + 1u);
    put(24, 0x80);
    uint32_t cmd = 32;
    auto segment = [&](const char* name, uint32_t start, uint32_t prot, uint32_t n) {
      put(cmd, 0x19); put(cmd + 4, 72 + 80 * n); text(cmd + 8, name);
      wide(cmd + 24, base + start); wide(cmd + 32, 0x4000);
      put(cmd + 40, start); put(cmd + 48, 0x4000);
      put(cmd + 60, prot); put(cmd + 64, n);
      if (start == 0x4000) put(cmd + 68, 16);
      for (unsigned i = 0; i < n; ++i) text(cmd + 72 + 80 * i + 16, name);
      cmd += 72;
    };
    auto section = [&](const char* name, uint32_t at, uint32_t n, uint32_t flags) {
      text(cmd, name); wide(cmd + 32, base + at); put(cmd + 40, n);
      put(cmd + 48, at); put(cmd + 64, flags);
      cmd += 80;
    };

    const bool local_self = tc.is_super2 && tc.variation != ImportedSelf;
    segment("__TEXT", 0, 5, local_self ? 7 : tc.nslog ? 5 : 4);
    section("__text", 0x1000, 128, 0x80000400);
    put(cmd + 72, 12); section("__stubs", 0x2000, 12, 0x80000008);
    section("__objc_stubs", 0x2200, 32, 0x80000400);
    section("__objc_methname", 0x2400, 128, 2);
    if (tc.nslog) section("__cstring", 0x2500, 64, 2);

    if (local_self) {
      section("__objc_classname", 0x2600, 32, 2);
      section("__objc_methlist", 0x2700, 32, 0);
      section("__objc_methtype", 0x2800, 32, 2);
    }
    segment("__DATA_CONST", 0x4000, 3, tc.nslog || local_self ? 2 : 1);
    section("__got", 0x4100, 8, 6);
    if (tc.nslog) {
      section("__cfstring", 0x4200, 32, 0);
      wide(0x4208, 0x7c8); wide(0x4210, 0x2500);
      wide(0x4218, 2); text(0x2500, "ok");
    }

    if (local_self) section("__objc_classlist", 0x4200, 8, 0x10000000);
    segment("__DATA", 0x8000, 3, local_self ? 4u : has_owner ? 2u : 1u);
    section("__objc_selrefs", 0x8100, 8, 0x10000005);
    if (has_owner) section("__objc_classrefs", 0x8108, 8, 0x10000000);

    if (local_self) {
      section("__objc_data", 0x8200, 40, 0);
      section("__objc_const", 0x8300, 80, 0);
    }
    segment("__LINKEDIT", 0xc000, 1, 0);
    put(cmd, 12u); put(cmd + 4, 112); put(cmd + 8, 24);
    text(cmd + 24, tc.nslog ? "/System/Library/Frameworks/Foundation.framework/Foundation" : "/usr/lib/libobjc.A.dylib"); cmd += 112;
    if (num_dylibs == 2u) {
      put(cmd, 12u); put(cmd + 4, 112); put(cmd + 8, 24);
      text(cmd + 24, tc.provider); cmd += 112;
    }
    put(cmd, 0x80000034); put(cmd + 4, 16); put(cmd + 8, 0xc000); put(cmd + 12, 256);
    put(20, cmd + 16 - 32);

    // Chained fixups: import 0 = _objc_msgSend / _objc_msgSendSuper2; import 1 = owner (if any).
    const uint32_t import_count = has_owner ? 2u : 1u;
    const uint32_t sym_off = 108u + import_count * 4u;
    put(0xc004, 32); put(0xc008, 108); put(0xc00c, sym_off);
    put(0xc010, import_count); put(0xc014, 1);
    put(0xc020, 4); put(0xc028, 20); put(0xc02c, 44);
    for (uint32_t i : {0u, 1u}) {
      const auto p = 0xc034 + 24 * i;
      put(p, 24); put(p + 4, 0x64000); put(p + 8, 0x4000 * (1 + i)); put(p + 20, 0x01000001);
    }
    const char* stub_name = tc.nslog ? "_NSLog" : tc.is_super2 ? "_objc_msgSendSuper2" : "_objc_msgSend";
    const uint32_t name0_off = 0u;
    const uint32_t name1_off = uint32_t(std::strlen(stub_name)) + 1u;
    put(0xc06c, (name0_off << 9) | (tc.variation == BadOrdinal ? 255u : 1u));
    if (has_owner) put(0xc06c + 4, (name1_off << 9) | (owner_is_objc ? 1u : 2u));
    text(0xc000 + sym_off + name0_off, stub_name);
    if (has_owner) text(0xc000 + sym_off + name1_off, tc.owner);

    // __DATA_CONST.__got[0] -> bind import 0 (stub target)
    wide(0x4100, 1ull << 63);
    // __TEXT.__stubs[0]: adrp x16, #0x4000; ldr x16, [x16, #0x100]; br x16
    put(0x2000, adrp(0x2000u, 0x4000u, 16u));
    put(0x2004, 0xf9408210u);
    put(0x2008, 0xd61f0200u);
    // __TEXT.__objc_methname selector string
    text(0x2400, tc.sel);
    // __DATA.__objc_selrefs[0] -> rebase to 0x2400 (with chain next=2 if classrefs follows)
    wide(0x8100, 0x2400ull | (has_owner ? (2ull << 51) : 0ull));
    // __DATA.__objc_classrefs[0] -> bind import 1 (owner)
    if (local_self) {
      // REG-OBJC-SUPER2: the current class has a proven NSObject superclass.
      wide(0x4100, (1ull << 63) | (64ull << 51));
      wide(0x4200, 0x8200);
      wide(0x8108, (64ull << 51) | 0x8200);
      wide(0x8208, (1ull << 63) | 1ull);
    } else if (has_owner) wide(0x8108, (1ull << 63) | 1ull);

    // Build caller at 0x100001000 (allocate from scratch arena for live_display_input):
    auto* code = static_cast<uint32_t*>(hex_engine_scratch_alloc(64));
    assert(code);
    std::memset(code, 0, 64);
    uint32_t n = 0;
    auto bl_to = [&](uint32_t from_idx, uint32_t to_off) -> uint32_t {
      const int32_t delta = (int32_t(to_off) - int32_t(0x1000u + from_idx * 4u)) / 4;
      return 0x94000000u | (uint32_t(delta) & 0x3ffffffu);
    };
    if (!tc.is_super2) {
      code[n++] = 0xa9bf7bfdu; // stp x29, x30, [sp, #-16]!
      code[n++] = 0x910003fdu; // mov x29, sp
      if (has_owner) {
        code[n] = adrp(0x1000u + n * 4u, 0x8000u, 8u); ++n;
        code[n++] = 0xf9408500u; // ldr x0, [x8, #0x108] (__objc_classrefs[0])
      }
      if (tc.numeric) code[n++] = 0x1e6e1000u; // FMOV D0,#1.0
      if (tc.nslog) {
        if (tc.variation == Bypass) code[n++] = 0xb4000062u; // CBZ X2, call
        code[n] = adrp(0x1000u + n * 4u, 0x4000u, 0u); ++n;
        code[n++] = 0x91080000u; // ADD X0,X0,#0x200
        if (tc.pair_overwrite) code[n++] = 0xa9400041u; // LDP X1,X0,[X2]
      } else {
        code[n] = adrp(0x1000u + n * 4u, 0x8000u, 8u); ++n;
        code[n++] = 0xf9408101u; // ldr x1, [x8, #0x100] (__objc_selrefs[0])
        if (tc.variation == PairLoad) code[n++] = 0xa94007e9u; // LDP X9,X1,[SP]
        if (tc.variation == PopPair) code[n++] = 0xa8c107e9u; // LDP X9,X1,[SP],#16
        if (tc.variation == PopSingle) code[n++] = 0xf84107e1u; // LDR X1,[SP],#16
      }
      code[n] = bl_to(n, 0x2000u); ++n; // bl _objc_msgSend
      code[n++] = 0xa8c17bfdu; // ldp x29, x30, [sp], #16
      code[n++] = 0xd65f03c0u; // ret
    } else {
      code[n++] = 0xd10083ffu; // sub sp, sp, #32
      code[n++] = 0xa9017bfdu; // stp x29, x30, [sp, #16]
      code[n++] = 0x910043fdu; // add x29, sp, #16
      code[n] = adrp(0x1000u + n * 4u, 0x8000u, 8u); ++n;
      code[n++] = 0xf9408508u; // ldr x8, [x8, #0x108] (current class)
      code[n++] = 0xa90023e0u; // stp x0, x8, [sp, #0] (objc_super{self, class})
      code[n++] = tc.variation == ZeroSelf ? 0xaa1f03e0u : 0x910003e0u; // MOV X0,XZR or SP
      code[n] = adrp(0x1000u + n * 4u, 0x8000u, 8u); ++n;
      code[n++] = 0xf9408101u; // ldr x1, [x8, #0x100] (__objc_selrefs[0])
      code[n] = bl_to(n, 0x2000u); ++n; // bl _objc_msgSendSuper2
      code[n++] = 0xa9417bfdu; // ldp x29, x30, [sp, #16]
      code[n++] = 0x910083ffu; // add sp, sp, #32
      code[n++] = 0xd65f03c0u; // ret
    }
    std::memcpy(f + 0x1000, code, n * 4u);

    auto* plan = static_cast<uint32_t*>(hex_engine_scratch_alloc(264));
    assert(plan);
    std::memset(plan, 0, 264);
    uint32_t psize = hex_engine_macho_display_ranges(code, n, base + 0x1000, f, size, plan);
    assert(psize > 0);
    auto* payload = static_cast<uint8_t*>(hex_engine_scratch_alloc(0x40000));
    assert(payload);
    uint32_t pos = 0;
    for (int k = 0; k < 6; ++k) {
      std::memcpy(payload + pos, f + plan[2 * k], plan[2 * k + 1]);
      pos += plan[2 * k + 1];
    }
    for (int step = 0; step < 8; ++step) {
      std::memset(plan, 0, 264);
      const uint32_t more = hex_engine_macho_selector_ranges(code, n, base + 0x1000, f, size, payload, psize, plan);
      if (!more) break;
      for (int k = 0; k < 33; ++k) {
        if (!plan[2 * k + 1]) continue;
        std::memcpy(payload + pos, f + plan[2 * k], plan[2 * k + 1]);
        pos += plan[2 * k + 1];
      }
      psize += more;
    }
    assert(pos == psize);
    if (tc.manual) {
      const uint8_t args[] = {PK_PTR, PK_PTR, PK_DOUBLE};
      if (tc.variation != PrototypeOnly) assert(hex_engine_user_ctx_add_name(base + 0x2000, "_objc_msgSend", 13) == HEX_OK);
      assert(hex_engine_user_ctx_add_call_proto(base + 0x2000, 3, RET_DOUBLE, 0u, args, 3) == HEX_OK);
    }
    const auto st = hex_engine_decompile_arm64_macho_display(
        code, n, base + 0x1000, tc.name, std::strlen(tc.name), display, f, size, payload, psize);
    assert(st == HEX_OK);
    const uint32_t flags = hex_engine_decompile_get_loss_flags();
    const std::string out(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    if (tc.numeric) {
      assert(out.find("1.0") != std::string::npos);
      if (tc.manual) assert(out.find(tc.variation == PrototypeOnly ? "extern double sub_100002000(" : "extern double _objc_msgSend(") != std::string::npos);
    }
    assert((out.find("extern uint8_t _objc_msgSend(") != std::string::npos) == tc.expect_bool_ret);
    if (tc.expect_bool_ret) assert(out.find("return (uint8_t)_objc_msgSend(") != std::string::npos);
    if (tc.expect_resolved == bool(flags & 2u)) fprintf(stderr, "%s flags=%u\n", tc.name, flags);
    if (tc.expect_resolved) {
      assert((flags & 2u) == 0u);
      assert(out.find(tc.variation == PrototypeOnly ? "sub_100002000" : stub_name) != std::string::npos);
    } else {
      assert((flags & 2u) != 0u);
    }
  }
}

void w4_return_class_propagation() {
  // Verify return-class propagation through _objc_retainAutoreleasedReturnValue
  // using a minimal Mach-O fixture with two __objc_stubs (factory + instance).
  const auto run_case = [](const char* owner, const char* factory_sel, const char* inst_sel,
                           bool override_arc, bool expect_resolved, bool writeback = false) {
    hex_engine_user_ctx_reset();
    hex_engine_scratch_reset();
    constexpr uint64_t base = 0x100000000ull;
    constexpr uint32_t size = 0x10000;
    auto* f = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(f);
    std::memset(f, 0, size);
    auto put = [&](uint32_t at, uint32_t v) { std::memcpy(f + at, &v, 4); };
    auto wide = [&](uint32_t at, uint64_t v) { std::memcpy(f + at, &v, 8); };
    auto text = [&](uint32_t at, const char* s) { std::memcpy(f + at, s, std::strlen(s)); };
    put(0, 0xfeedfacf); put(4, 0x0100000c); put(12, 2); put(16, 7); put(24, 0x80);
    uint32_t cmd = 32;
    auto segment = [&](const char* name, uint32_t vm, uint32_t nsec, uint32_t prot) {
      put(cmd, 0x19); put(cmd + 4, 72 + 80 * nsec); text(cmd + 8, name);
      wide(cmd + 24, base + vm); wide(cmd + 32, 0x4000); wide(cmd + 40, vm); wide(cmd + 48, 0x4000);
      put(cmd + 56, prot); put(cmd + 60, prot); put(cmd + 64, nsec);
      if (vm == 0x4000u) put(cmd + 68, 16);
      for (uint32_t i = 0; i < nsec; ++i) text(cmd + 72 + 80 * i + 16, name);
      cmd += 72;
    };
    auto section = [&](const char* name, uint32_t at, uint32_t len, uint32_t kind) {
      text(cmd, name); wide(cmd + 32, base + at); wide(cmd + 40, len);
      put(cmd + 48, at); put(cmd + 64, kind); cmd += 80;
    };
    segment("__TEXT", 0, 4, 5);
    section("__text", 0x1000, 128, 0x80000400);
    put(cmd + 72, 12); section("__stubs", 0x2000, 12, 0x80000008);
    section("__objc_stubs", 0x2200, 64, 0x80000400);
    section("__objc_methname", 0x2400, 192, 2);
    segment("__DATA_CONST", 0x4000, 1, 3);
    section("__got", 0x4100, 16, 6);
    segment("__DATA", 0x8000, 2, 3);
    section("__objc_selrefs", 0x80f8, 16, 0x10000005);
    section("__objc_classrefs", 0x8108, 16, 0x10000000);
    segment("__LINKEDIT", 0xc000, 0, 1);
    for (const auto* lib : {"/usr/lib/libobjc.A.dylib", "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"}) {
      put(cmd, 12u); put(cmd + 4, 112); put(cmd + 8, 24); text(cmd + 24, lib); cmd += 112;
    }
    put(cmd, 0x80000034); put(cmd + 4, 16); put(cmd + 8, 0xc000); put(cmd + 12, 256);
    put(20, cmd + 16 - 32);
    put(0xc004, 32); put(0xc008, 108); put(0xc00c, 120); put(0xc010, 3); put(0xc014, 1);
    put(0xc020, 4); put(0xc028, 20); put(0xc02c, 44);
    for (uint32_t i : {0u, 1u}) {
      const auto p = 0xc034 + 24 * i;
      put(p, 24); put(p + 4, 0x64000); put(p + 8, 0x4000 * (1 + i)); put(p + 20, 0x01000001);
    }
    put(0xc060, 0x00f80001); put(0xc06c, 1);
    put(0xc070, (16u << 9) | 2u);
    put(0xc074, (64u << 9) | 1u);
    text(0xc078, "_objc_msgSend");
    text(0xc078 + 16, owner);
    text(0xc078 + 64, "_objc_retainAutoreleasedReturnValue");
    wide(0x4100, (1ull << 63) | (2ull << 51));
    wide(0x4108, (1ull << 63) | 2ull);
    wide(0x80f8, (2ull << 51) | 0x2460);
    wide(0x8100, (2ull << 51) | 0x2400);
    wide(0x8108, (1ull << 63) | 1);
    text(0x2400, factory_sel);
    text(0x2460, inst_sel);
    // Stubs: 0x2000 -> _objc_retainAutoreleasedReturnValue, 0x2200 -> factory, 0x2220 -> instance
    put(0x2000, 0xd0000010); put(0x2004, 0xf9408610); put(0x2008, 0xd61f0200);
    put(0x2200, 0xd0000021); put(0x2204, 0xf9408021);
    put(0x2208, 0xd0000010); put(0x220c, 0xf9408210); put(0x2210, 0xd61f0200);
    put(0x2220, 0xd0000021); put(0x2224, 0xf9407c21);
    put(0x2228, 0xd0000010); put(0x222c, 0xf9408210); put(0x2230, 0xd61f0200);

    bind(base + 0x2000, "_objc_retainAutoreleasedReturnValue", 1, override_arc ? 0u : 2u);
    bind(base + 0x2220, (std::string("_objc_msgSend$") + inst_sel).c_str(), 1);

    // Build caller:
    //   STP X20, X19, [SP, #-32]!
    //   STP X29, X30, [SP, #16]
    //   MOV X19, X0            ; save arg for x2/x3
    //   ADRP X0, 0x100008000
    //   LDR X0, [X0, #0x108]   ; classref
    //   BL factory (0x2200)
    //   BL retain (0x2000)
    //   MOV X20, X0            ; save instance
    //   MOV X2, X19
    //   MOV X3, X19
    //   MOV X0, X20
    //   BL instance (0x2220)
    //   MOV W0, #1
    //   LDP X29, X30, [SP, #16]
    //   LDP X20, X19, [SP], #32
    //   RET
    // REG-OBJC-W4: the caller must be live scratch and match the image bytes.
    auto* words = static_cast<uint32_t*>(hex_engine_scratch_alloc(32 * sizeof(uint32_t)));
    assert(words);
    uint32_t n = 0;
    words[n++] = 0xa9be4ff4u;
    words[n++] = 0xa9017bfdu;
    words[n++] = 0xaa0003f3u;
    words[n++] = 0xf0000020u; // ADRP X0, +0x7000 -> 0x100008000
    words[n++] = 0xf9408400u; // LDR X0, [X0, #0x108]
    if (writeback) words[n++] = 0xf8408409u; // LDR X9,[X0],#8 invalidates the classref
    words[n] = 0x94000000u | (0x480u - n); ++n; // BL 0x2200
    words[n] = 0x94000000u | (0x400u - n); ++n; // BL 0x2000
    words[n++] = 0xaa0003f4u; // MOV X20, X0
    words[n++] = 0xaa1303e2u; // MOV X2, X19
    if (std::strcmp(inst_sel, "setObject:forKeyedSubscript:") == 0)
      words[n++] = 0xaa1303e3u; // MOV X3, X19
    words[n++] = 0xaa1403e0u; // MOV X0, X20
    words[n] = 0x94000000u | (0x488u - n); ++n; // BL 0x2220
    words[n++] = 0x52800020u; // MOV W0, #1
    words[n++] = 0xa9417bfdu;
    words[n++] = 0xa8c24ff4u;
    words[n++] = 0xd65f03c0u;

    std::memcpy(f + 0x1000, words, n * sizeof(uint32_t));
    auto* plan = static_cast<uint32_t*>(hex_engine_scratch_alloc(33 * 8));
    auto* data = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(data && plan);
    uint32_t used = 0;
    for (unsigned i = 0; i <= 8; ++i) {
      std::memset(plan, 0, 33 * 8);
      const auto more = i ? hex_engine_macho_selector_ranges(words, n, base + 0x1000, f, size, data, used, plan)
                          : hex_engine_macho_display_ranges(words, n, base + 0x1000, f, size, plan);
      if (!more) break;
      const auto end = used + more;
      for (unsigned j = 0; j < (i ? 33u : 6u); ++j) {
        const auto at = plan[j * 2], len = plan[j * 2 + 1];
        assert(len <= size - used && at <= size - len);
        std::memcpy(data + used, f + at, len);
        used += len;
      }
      assert(used == end);
    }
    assert(used > 0u);
    const char* method = "-[W4Owner test]";
    assert(hex_engine_decompile_arm64_macho_display(words, n, base + 0x1000, method, std::strlen(method),
        display | HEX_EMIT_FLAG_SOLE_RENDERER, f, size, data, used) == HEX_OK);
    const auto loss = hex_engine_decompile_get_loss_flags();
    const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    if (expect_resolved) {
      assert((loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) == 0u);
      assert(c.find("extern void* objc_0000000100002200_dictionary(void*);") != std::string::npos);
      if (std::strcmp(inst_sel, "setObject:forKeyedSubscript:") == 0)
        assert(c.find("setObject:self forKeyedSubscript:self];") != std::string::npos);
      else if (std::strcmp(inst_sel, "removeObjectForKey:") == 0)
        assert(c.find("removeObjectForKey:self];") != std::string::npos);
      assert(c.find("__hex_unknown_post_call_x") == std::string::npos);
    } else {
      assert(loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    }
  };
  // Positive: NSMutableDictionary +dictionary -> setObject:forKeyedSubscript:
  run_case("_OBJC_CLASS_$_NSMutableDictionary", "dictionary", "setObject:forKeyedSubscript:", false, true);
  // Positive: NSMutableDictionary +dictionary -> removeObjectForKey:
  run_case("_OBJC_CLASS_$_NSMutableDictionary", "dictionary", "removeObjectForKey:", false, true);
  run_case("_OBJC_CLASS_$_NSMutableDictionary", "dictionary", "removeObjectForKey:", false, false, true);
  // Negative: user-overridden _objc_retainAutoreleasedReturnValue must block propagation
  run_case("_OBJC_CLASS_$_NSMutableDictionary", "dictionary", "setObject:forKeyedSubscript:", true, false);
  // Negative: wrong receiver class (NSString does not respond to removeObjectForKey:)
  run_case("_OBJC_CLASS_$_NSString", "stringWithUTF8String:", "removeObjectForKey:", false, false);
}

void w5c_proto_hoist_weak_and_sdk() {
  // REG-DISPLAY-REVIEW-SELECTOR: without classrefs the same selector can
  // have independently declared local ABI. No selector-alone completion.
  const auto run_proto_no_classrefs = [](const char* sel, bool has_arg, bool expect_resolved) {
    hex_engine_user_ctx_reset();
    constexpr uint64_t base = 0x100000000ull;
    constexpr uint32_t size = 0x10000;
    auto* f = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(f);
    std::memset(f, 0, size);
    auto put = [&](uint32_t at, uint32_t v) { std::memcpy(f + at, &v, 4); };
    auto wide = [&](uint32_t at, uint64_t v) { std::memcpy(f + at, &v, 8); };
    auto text = [&](uint32_t at, const char* s) { std::memcpy(f + at, s, std::strlen(s) + 1); };
    put(0, 0xfeedfacf); put(4, 0x0100000c); put(12, 2); put(16, 6); put(24, 0x80);
    uint32_t cmd = 32;
    const char* cur_seg = "";
    auto segment = [&](const char* name, uint32_t vm, uint32_t nsec, uint32_t prot) {
      cur_seg = name;
      put(cmd, 0x19); put(cmd + 4, 72 + 80 * nsec); text(cmd + 8, name);
      wide(cmd + 24, base + vm); wide(cmd + 32, 0x4000); wide(cmd + 40, vm); wide(cmd + 48, 0x4000);
      put(cmd + 56, prot); put(cmd + 60, prot); put(cmd + 64, nsec); cmd += 72;
    };
    auto section = [&](const char* name, uint32_t at, uint32_t len, uint32_t kind) {
      text(cmd, name); text(cmd + 16, cur_seg); wide(cmd + 32, base + at); wide(cmd + 40, len);
      put(cmd + 48, at); put(cmd + 64, kind); cmd += 80;
    };
    segment("__TEXT", 0, 4, 5);
    section("__text", 0x1000, 64, 0x80000400);
    put(cmd + 72, 12); section("__stubs", 0x2000, 12, 0x80000008);
    section("__objc_stubs", 0x2200, 32, 0x80000400);
    section("__objc_methname", 0x2400, 64, 2);
    segment("__DATA_CONST", 0x4000, 1, 3);
    put(cmd - 4, 0x10);
    section("__got", 0x4100, 8, 6);
    segment("__DATA", 0x8000, 1, 3);
    section("__objc_selrefs", 0x8100, 8, 0x10000005);  // deliberately NO __objc_classrefs!
    segment("__LINKEDIT", 0xc000, 0, 1);
    put(cmd, 12u); put(cmd + 4, 112); put(cmd + 8, 24); text(cmd + 24, "/usr/lib/libobjc.A.dylib"); cmd += 112;
    put(cmd, 0x80000034); put(cmd + 4, 16); put(cmd + 8, 0xc000); put(cmd + 12, 256);
    put(20, cmd + 16 - 32);
    put(0xc004, 32); put(0xc008, 108); put(0xc00c, 120); put(0xc010, 1); put(0xc014, 1);
    put(0xc020, 4); put(0xc028, 20); put(0xc02c, 44);
    for (uint32_t i : {0u, 1u}) {
      const auto p = 0xc034 + 24 * i;
      put(p, 24); put(p + 4, 0x64000); put(p + 8, 0x4000 * (1 + i)); put(p + 20, 0x01000001);
    }
    put(0xc060, 0x01000001); put(0xc06c, 1);
    put(0xc070, 1u);
    text(0xc078, "_objc_msgSend");
    wide(0x4100, 1ull << 63);
    wide(0x8100, (2ull << 51) | 0x2400);
    text(0x2400, sel);
    put(0x2200, 0xd0000021); put(0x2204, 0xf9408021);
    put(0x2208, 0xd0000010); put(0x220c, 0xf9408010); put(0x2210, 0xd61f0200);
    const std::string nm = std::string("_objc_msgSend$") + sel;
    assert(hex_engine_user_ctx_add_name(base + 0x2200, nm.c_str(), nm.size()) == HEX_OK);
    const uint8_t k = 1;
    assert(hex_engine_user_ctx_add_call_proto(base + 0x2200, 1, 1, 2u, &k, 1) == HEX_OK);

    auto* words = static_cast<uint32_t*>(hex_engine_scratch_alloc(8 * 4));
    assert(words);
    uint32_t n = 0;
    words[n++] = 0xa9bf7bfdu;
    if (has_arg) words[n++] = 0xaa0103e2u; // MOV X2, X1
    words[n] = 0x94000000u | (0x480u - n); ++n; // BL 0x2200
    words[n++] = 0xa8c17bfdu;
    words[n++] = 0xd65f03c0u;

    auto* plan = static_cast<uint32_t*>(hex_engine_scratch_alloc(33 * 8));
    auto* data = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(data && plan);
    uint32_t used = 0;
    for (unsigned i = 0; i <= 8; ++i) {
      const auto more = i ? hex_engine_macho_selector_ranges(words, n, base + 0x1000, f, size, data, used, plan)
                          : hex_engine_macho_display_ranges(words, n, base + 0x1000, f, size, plan);
      if (!more) break;
      const auto end = used + more;
      for (unsigned j = 0; j < (i ? 33u : 6u); ++j) {
        const auto at = plan[j * 2], len = plan[j * 2 + 1];
        assert(len <= size - used && at <= size - len);
        std::memcpy(data + used, f + at, len);
        used += len;
      }
      assert(used == end);
    }
    const char* method = "-[W5CProto test]";
    assert(hex_engine_decompile_arm64_macho_display(words, n, base + 0x1000, method, std::strlen(method),
        display | HEX_EMIT_FLAG_SOLE_RENDERER, f, size, data, used) == HEX_OK);
    const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    const auto loss = hex_engine_decompile_get_loss_flags();
    if (expect_resolved) {
      assert(c.find(sel) != std::string::npos ||
             (has_arg && c.find("conformsToProtocol:") != std::string::npos));
      assert(c.find("__hex_unknown_post_call_x") == std::string::npos);
    } else {
      assert(loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    }
  };
  run_proto_no_classrefs("alloc", false, false);
  run_proto_no_classrefs("self", false, false);
  run_proto_no_classrefs("conformsToProtocol:", true, false);
  // Negative controls MUST stay excluded from proto_table:
  run_proto_no_classrefs("description", false, false);
  run_proto_no_classrefs("count", false, false);
  run_proto_no_classrefs("code", false, false);

  // 2) Weak-import allowlist: _connectx weak bind resolves; arbitrary weak bind (_malloc) fails closed.
  const auto run_weak_case = [](const char* sym, bool weak_bind, bool expect_named) {
    hex_engine_user_ctx_reset();
    constexpr uint64_t base = 0x100000000ull;
    constexpr uint32_t size = 0x10000;
    auto* f = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(f);
    std::memset(f, 0, size);
    auto put = [&](uint32_t at, uint32_t v) { std::memcpy(f + at, &v, 4); };
    auto wide = [&](uint32_t at, uint64_t v) { std::memcpy(f + at, &v, 8); };
    auto text = [&](uint32_t at, const char* s) { std::memcpy(f + at, s, std::strlen(s) + 1); };
    put(0, 0xfeedfacf); put(4, 0x0100000c); put(12, 2); put(16, 5); put(24, 0x80);
    uint32_t cmd = 32;
    const char* cur_seg = "";
    auto segment = [&](const char* name, uint32_t vm, uint32_t nsec, uint32_t prot) {
      cur_seg = name;
      put(cmd, 0x19); put(cmd + 4, 72 + 80 * nsec); text(cmd + 8, name);
      wide(cmd + 24, base + vm); wide(cmd + 32, 0x4000); wide(cmd + 40, vm); wide(cmd + 48, 0x4000);
      put(cmd + 56, prot); put(cmd + 60, prot); put(cmd + 64, nsec); cmd += 72;
    };
    auto section = [&](const char* name, uint32_t at, uint32_t len, uint32_t kind) {
      text(cmd, name); text(cmd + 16, cur_seg); wide(cmd + 32, base + at); wide(cmd + 40, len);
      put(cmd + 48, at); put(cmd + 64, kind); cmd += 80;
    };
    segment("__TEXT", 0, 2, 5);
    section("__text", 0x1000, 32, 0x80000400);
    put(cmd + 72, 12); section("__stubs", 0x2000, 12, 0x80000008);
    segment("__DATA_CONST", 0x4000, 1, 3);
    put(cmd - 4, 0x10);
    section("__got", 0x4100, 8, 6);
    segment("__LINKEDIT", 0xc000, 0, 1);
    put(cmd, 12u); put(cmd + 4, 112); put(cmd + 8, 24); text(cmd + 24, "/usr/lib/libSystem.B.dylib"); cmd += 112;
    put(cmd, 0x80000034); put(cmd + 4, 16); put(cmd + 8, 0xc000); put(cmd + 12, 256);
    put(20, cmd + 16 - 32);
    put(0xc004, 32); put(0xc008, 108); put(0xc00c, 120); put(0xc010, 1); put(0xc014, 1);
    put(0xc020, 3); put(0xc028, 16);
    const auto p = 0xc030;
    put(p, 24); put(p + 4, 0x00064000); put(p + 8, 0x4000); put(p + 20, 0x01000001);
    put(0xc06c, (weak_bind ? 0x100u : 0u) | 1u);
    text(0xc078, sym);
    wide(0x4100, 1ull << 63);
    put(0x2000, 0xd0000010); put(0x2004, 0xf9408210); put(0x2008, 0xd61f0200);
    auto* words = static_cast<uint32_t*>(hex_engine_scratch_alloc(4 * 4));
    assert(words);
    words[0] = 0xa9bf7bfdu; words[1] = 0x940003ffu; words[2] = 0xa8c17bfdu; words[3] = 0xd65f03c0u;
    auto* plan = static_cast<uint32_t*>(hex_engine_scratch_alloc(33 * 8));
    auto* data = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(data && plan);
    uint32_t used = 0;
    for (unsigned i = 0; i <= 4; ++i) {
      const auto more = i ? hex_engine_macho_selector_ranges(words, 4, base + 0x1000, f, size, data, used, plan)
                          : hex_engine_macho_display_ranges(words, 4, base + 0x1000, f, size, plan);
      if (!more) break;
      const auto end = used + more;
      for (unsigned j = 0; j < (i ? 33u : 6u); ++j) {
        const auto at = plan[j * 2], len = plan[j * 2 + 1];
        assert(len <= size - used && at <= size - len);
        std::memcpy(data + used, f + at, len);
        used += len;
      }
      assert(used == end);
    }
    const char* method = "-[W5CWeak test]";
    assert(hex_engine_decompile_arm64_macho_display(words, 4, base + 0x1000, method, std::strlen(method),
        display | HEX_EMIT_FLAG_SOLE_RENDERER, f, size, data, used) == HEX_OK);
    const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    const bool found = c.find(sym) != std::string::npos;
    assert(found == expect_named);
  };
  run_weak_case("_connectx", true, true);
  run_weak_case("_malloc", true, false);
  run_weak_case("_malloc", false, true);

  // 3) New SDK instance methods: NSBundle +mainBundle -> bundleIdentifier
  {
    hex_engine_user_ctx_reset();
    constexpr uint64_t base = 0x100000000ull;
    constexpr uint32_t size = 0x10000;
    auto* f = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(f);
    std::memset(f, 0, size);
    auto put = [&](uint32_t at, uint32_t v) { std::memcpy(f + at, &v, 4); };
    auto wide = [&](uint32_t at, uint64_t v) { std::memcpy(f + at, &v, 8); };
    auto text = [&](uint32_t at, const char* s) { std::memcpy(f + at, s, std::strlen(s) + 1); };
    put(0, 0xfeedfacf); put(4, 0x0100000c); put(12, 2); put(16, 7); put(24, 0x80);
    uint32_t cmd = 32;
    const char* cur_seg = "";
    auto segment = [&](const char* name, uint32_t vm, uint32_t nsec, uint32_t prot) {
      cur_seg = name;
      put(cmd, 0x19); put(cmd + 4, 72 + 80 * nsec); text(cmd + 8, name);
      wide(cmd + 24, base + vm); wide(cmd + 32, 0x4000); wide(cmd + 40, vm); wide(cmd + 48, 0x4000);
      put(cmd + 56, prot); put(cmd + 60, prot); put(cmd + 64, nsec); cmd += 72;
    };
    auto section = [&](const char* name, uint32_t at, uint32_t len, uint32_t kind) {
      text(cmd, name); text(cmd + 16, cur_seg); wide(cmd + 32, base + at); wide(cmd + 40, len);
      put(cmd + 48, at); put(cmd + 64, kind); cmd += 80;
    };
    segment("__TEXT", 0, 4, 5);
    section("__text", 0x1000, 128, 0x80000400);
    put(cmd + 72, 12); section("__stubs", 0x2000, 12, 0x80000008);
    section("__objc_stubs", 0x2200, 64, 0x80000400);
    section("__objc_methname", 0x2400, 192, 2);
    segment("__DATA_CONST", 0x4000, 1, 3);
    put(cmd - 4, 0x10);
    section("__got", 0x4100, 16, 6);
    segment("__DATA", 0x8000, 2, 3);
    section("__objc_selrefs", 0x80f8, 16, 0x10000005);
    section("__objc_classrefs", 0x8108, 16, 0x10000000);
    segment("__LINKEDIT", 0xc000, 0, 1);
    for (const auto* lib : {"/usr/lib/libobjc.A.dylib", "/System/Library/Frameworks/Foundation.framework/Foundation"}) {
      put(cmd, 12u); put(cmd + 4, 112); put(cmd + 8, 24); text(cmd + 24, lib); cmd += 112;
    }
    put(cmd, 0x80000034); put(cmd + 4, 16); put(cmd + 8, 0xc000); put(cmd + 12, 256);
    put(20, cmd + 16 - 32);
    put(0xc004, 32); put(0xc008, 108); put(0xc00c, 120); put(0xc010, 3); put(0xc014, 1);
    put(0xc020, 4); put(0xc028, 20); put(0xc02c, 44);
    for (uint32_t i : {0u, 1u}) {
      const auto p = 0xc034 + 24 * i;
      put(p, 24); put(p + 4, 0x64000); put(p + 8, 0x4000 * (1 + i)); put(p + 20, 0x01000001);
    }
    put(0xc060, 0x00f80001); put(0xc06c, 1);
    put(0xc070, (16u << 9) | 2u);
    put(0xc074, (64u << 9) | 1u);
    text(0xc078, "_objc_msgSend");
    text(0xc078 + 16, "_OBJC_CLASS_$_NSBundle");
    text(0xc078 + 64, "_objc_retainAutoreleasedReturnValue");
    wide(0x4100, 1ull << 63);
    wide(0x4108, (1ull << 63) | 2ull);
    wide(0x80f8, (2ull << 51) | 0x2460);
    wide(0x8100, (2ull << 51) | 0x2400);
    wide(0x8108, (1ull << 63) | (2ull << 51) | 1);
    text(0x2400, "mainBundle");
    text(0x2460, "bundleIdentifier");
    put(0x2000, 0xd0000010); put(0x2004, 0xf9408610); put(0x2008, 0xd61f0200);
    put(0x2200, 0xd0000021); put(0x2204, 0xf9408021);
    put(0x2208, 0xd0000010); put(0x220c, 0xf9408210); put(0x2210, 0xd61f0200);
    put(0x2220, 0xd0000021); put(0x2224, 0xf9407c21);
    put(0x2228, 0xd0000010); put(0x222c, 0xf9408210); put(0x2230, 0xd61f0200);
    auto bind_stub = [&](uint64_t va, const char* nm) {
      assert(hex_engine_user_ctx_add_name(va, nm, std::strlen(nm)) == HEX_OK);
      const uint8_t k = 1;
      assert(hex_engine_user_ctx_add_call_proto(va, 1, 1, 2u, &k, 1) == HEX_OK);
    };
    bind_stub(base + 0x2000, "_objc_retainAutoreleasedReturnValue");
    bind_stub(base + 0x2200, "_objc_msgSend$mainBundle");
    bind_stub(base + 0x2220, "_objc_msgSend$bundleIdentifier");
    auto* words = static_cast<uint32_t*>(hex_engine_scratch_alloc(16 * 4));
    assert(words);
    uint32_t n = 0;
    words[n++] = 0xa9bf7bfdu;
    words[n++] = 0xf0000020u; // ADRP X0, 0x100008000
    words[n++] = 0xf9408400u; // LDR X0, [X0, #0x108]
    words[n] = 0x94000000u | (0x480u - n); ++n; // BL mainBundle
    words[n] = 0x94000000u | (0x400u - n); ++n; // BL retain
    words[n] = 0x94000000u | (0x488u - n); ++n; // BL bundleIdentifier
    words[n++] = 0xa8c17bfdu;
    words[n++] = 0xd65f03c0u;
    auto* plan = static_cast<uint32_t*>(hex_engine_scratch_alloc(33 * 8));
    auto* data = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(data && plan);
    uint32_t used = 0;
    for (unsigned i = 0; i <= 8; ++i) {
      const auto more = i ? hex_engine_macho_selector_ranges(words, n, base + 0x1000, f, size, data, used, plan)
                          : hex_engine_macho_display_ranges(words, n, base + 0x1000, f, size, plan);
      if (!more) break;
      const auto end = used + more;
      for (unsigned j = 0; j < (i ? 33u : 6u); ++j) {
        const auto at = plan[j * 2], len = plan[j * 2 + 1];
        assert(len <= size - used && at <= size - len);
        std::memcpy(data + used, f + at, len);
        used += len;
      }
      assert(used == end);
    }
    const char* method = "-[W5CBundle test]";
    assert(hex_engine_decompile_arm64_macho_display(words, n, base + 0x1000, method, std::strlen(method),
        display | HEX_EMIT_FLAG_SOLE_RENDERER, f, size, data, used) == HEX_OK);
    const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    assert(c.find("mainBundle") != std::string::npos);
    assert(c.find("bundleIdentifier") != std::string::npos);
    assert(c.find("__hex_unknown_post_call_x") == std::string::npos);
  }
}

void w6a_metadata_receiver_propagation() {
  // Helper builder for a minimal Mach-O with __cfstring in __DATA_CONST, up to 4
  // __objc_stubs, up to 2 external classrefs, and _objc_retainAutoreleasedReturnValue.
  struct StubDef { const char* sel; };
  auto run_case = [&](const char* cls1, const char* cls2,
                      std::initializer_list<StubDef> stub_defs,
                      auto&& build_body) -> std::string {
    hex_engine_user_ctx_reset();
    constexpr uint64_t base = 0x100000000ull;
    constexpr uint32_t size = 0x10000;
    auto* f = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(f);
    std::memset(f, 0, size);
    auto put = [&](uint32_t at, uint32_t v) { std::memcpy(f + at, &v, 4); };
    auto wide = [&](uint32_t at, uint64_t v) { std::memcpy(f + at, &v, 8); };
    auto text = [&](uint32_t at, const char* s) { std::memcpy(f + at, s, std::strlen(s) + 1); };
    put(0, 0xfeedfacf); put(4, 0x0100000c); put(12, 2); put(16, 7); put(24, 0x80);
    uint32_t cmd = 32;
    const char* cur_seg = "";
    auto segment = [&](const char* name, uint32_t vm, uint32_t nsec, uint32_t prot) {
      cur_seg = name;
      put(cmd, 0x19); put(cmd + 4, 72 + 80 * nsec); text(cmd + 8, name);
      wide(cmd + 24, base + vm); wide(cmd + 32, 0x4000); wide(cmd + 40, vm); wide(cmd + 48, 0x4000);
      put(cmd + 56, prot); put(cmd + 60, prot); put(cmd + 64, nsec); cmd += 72;
    };
    auto section = [&](const char* name, uint32_t at, uint32_t len, uint32_t kind) {
      text(cmd, name); text(cmd + 16, cur_seg); wide(cmd + 32, base + at); wide(cmd + 40, len);
      put(cmd + 48, at); put(cmd + 64, kind); cmd += 80;
    };
    const uint32_t nstubs = static_cast<uint32_t>(stub_defs.size());
    segment("__TEXT", 0, 4, 5);
    section("__text", 0x1000, 256, 0x80000400);
    put(cmd + 72, 12); section("__stubs", 0x2000, 12, 0x80000008);
    section("__objc_stubs", 0x2200, nstubs * 32u, 0x80000400);
    section("__objc_methname", 0x2400, 256, 2);
    segment("__DATA_CONST", 0x4000, 2, 3);
    put(cmd - 4, 0x10);
    section("__got", 0x4100, 16, 6);
    section("__cfstring", 0x4200, 64, 0); // 2 x 32-byte CFString slots
    segment("__DATA", 0x8000, 2, 3);
    section("__objc_selrefs", 0x80e0, 32, 0x10000005); // 4 slots: 0x80e0, 0x80e8, 0x80f0, 0x80f8
    section("__objc_classrefs", 0x8108, 16, 0x10000000); // 2 slots: 0x8108, 0x8110
    segment("__LINKEDIT", 0xc000, 0, 1);
    for (const auto* lib : {"/usr/lib/libobjc.A.dylib", "/System/Library/Frameworks/Foundation.framework/Foundation"}) {
      put(cmd, 12u); put(cmd + 4, 112); put(cmd + 8, 24); text(cmd + 24, lib); cmd += 112;
    }
    put(cmd, 0x80000034); put(cmd + 4, 16); put(cmd + 8, 0xc000); put(cmd + 12, 320);
    put(20, cmd + 16 - 32);
    // Fixups: 4 imports (_objc_msgSend, cls1, _objc_retainAutoreleasedReturnValue, cls2)
    put(0xc004, 32); put(0xc008, 108); put(0xc00c, 124); put(0xc010, 4); put(0xc014, 1);
    put(0xc020, 4); put(0xc028, 20); put(0xc02c, 44);
    for (uint32_t i : {0u, 1u}) {
      const auto p = 0xc034 + 24 * i;
      put(p, 24); put(p + 4, 0x64000); put(p + 8, 0x4000 * (1 + i)); put(p + 20, 0x01000001);
    }
    put(0xc060, 0x00e00001); put(0xc06c, 1);
    put(0xc070, (16u << 9) | 2u);
    put(0xc074, (64u << 9) | 1u);
    put(0xc078, (112u << 9) | 2u);
    text(0xc07c, "_objc_msgSend");
    text(0xc07c + 16, cls1);
    text(0xc07c + 64, "_objc_retainAutoreleasedReturnValue");
    text(0xc07c + 112, cls2 ? cls2 : "_OBJC_CLASS_$_NSObject");
    wide(0x4100, 1ull << 63);
    wide(0x4108, (1ull << 63) | 2ull);
    wide(0x8108, (1ull << 63) | (2ull << 51) | 1ull);
    wide(0x8110, (1ull << 63) | 3ull);
    // Stub for _objc_retainAutoreleasedReturnValue at 0x2000
    put(0x2000, 0xd0000010); put(0x2004, 0xf9408610); put(0x2008, 0xd61f0200);
    auto bind_stub = [&](uint64_t va, const char* nm) {
      assert(hex_engine_user_ctx_add_name(va, nm, std::strlen(nm)) == HEX_OK);
      const uint8_t k = 1;
      assert(hex_engine_user_ctx_add_call_proto(va, 1, 1, 2u, &k, 1) == HEX_OK);
    };
    bind_stub(base + 0x2000, "_objc_retainAutoreleasedReturnValue");
    uint32_t si = 0, name_off = 0x2400;
    for (const auto& sd : stub_defs) {
      const uint32_t selref_off = 0x80e0 + si * 8u;
      wide(selref_off, (2ull << 51) | name_off);
      text(name_off, sd.sel);
      name_off += static_cast<uint32_t>(std::strlen(sd.sel)) + 1u;
      const uint32_t stub_va = 0x2200 + si * 32u;
      // ADRP X1, 0x100008000; LDR X1, [X1, #selref_off]; ADRP X16, 0x100004000; LDR X16, [X16, #0x100]; BR X16
      const uint32_t page_delta1 = ((0x8000u - 0x2000u) >> 12);
      const uint32_t adrp_x1 = 0x90000001u | ((page_delta1 & 3u) << 29) | (((page_delta1 >> 2) & 0x7ffffu) << 5);
      const uint32_t ldr_x1 = 0xf9400021u | (((selref_off & 0xfffu) / 8u) << 10);
      put(stub_va, adrp_x1); put(stub_va + 4, ldr_x1);
      put(stub_va + 8, 0xd0000010); put(stub_va + 12, 0xf9408210); put(stub_va + 16, 0xd61f0200);
      const std::string sym = std::string("_objc_msgSend$") + sd.sel;
      bind_stub(base + stub_va, sym.c_str());
      ++si;
    }
    auto* words = static_cast<uint32_t*>(hex_engine_scratch_alloc(64 * 4));
    assert(words);
    const uint32_t n = build_body(words);
    auto* plan = static_cast<uint32_t*>(hex_engine_scratch_alloc(33 * 8));
    auto* data = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(data && plan);
    uint32_t used = 0;
    for (unsigned i = 0; i <= 8; ++i) {
      const auto more = i ? hex_engine_macho_selector_ranges(words, n, base + 0x1000, f, size, data, used, plan)
                          : hex_engine_macho_display_ranges(words, n, base + 0x1000, f, size, plan);
      if (!more) break;
      const auto end = used + more;
      for (unsigned j = 0; j < (i ? 33u : 6u); ++j) {
        const auto at = plan[j * 2], len = plan[j * 2 + 1];
        assert(len <= size - used && at <= size - len);
        std::memcpy(data + used, f + at, len);
        used += len;
      }
      assert(used == end);
    }
    const char* method = "-[W6A test]";
    assert(hex_engine_decompile_arm64_macho_display(words, n, base + 0x1000, method, std::strlen(method),
        display | HEX_EMIT_FLAG_SOLE_RENDERER, f, size, data, used) == HEX_OK);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };

  auto bl_stub = [](uint32_t n, uint32_t idx) -> uint32_t {
    return 0x94000000u | (0x480u + idx * 8u - n);
  };
  auto bl_retain = [](uint32_t n) -> uint32_t {
    return 0x94000000u | (0x400u - n);
  };

  // P1 positive: alloc-only -> initWithString: -> length (no sdk_table factory in function)
  {
    const auto c = run_case("_OBJC_CLASS_$_NSString", nullptr,
        {{"alloc"}, {"initWithString:"}, {"length"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xaa0003f3u; // MOV X19, X0
          w[n++] = 0xf0000020u; // ADRP X0, 0x100008000
          w[n++] = 0xf9408400u; // LDR X0, [X0, #0x108] (NSString)
          w[n] = bl_stub(n, 0); ++n; // alloc
          w[n++] = 0xaa1303e2u; // MOV X2, X19
          w[n] = bl_stub(n, 1); ++n; // initWithString:
          w[n] = bl_stub(n, 2); ++n; // length
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(c.find("length") != std::string::npos);
    assert(c.find("__hex_unknown_post_call_x") == std::string::npos);
  }

  // P1 positive: NSArray +array -> mutableCopy -> addObject:
  {
    const auto c = run_case("_OBJC_CLASS_$_NSArray", nullptr,
        {{"array"}, {"mutableCopy"}, {"addObject:"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xaa0003f3u;
          w[n++] = 0xf0000020u;
          w[n++] = 0xf9408400u; // NSArray
          w[n] = bl_stub(n, 0); ++n; // array
          w[n] = bl_retain(n); ++n;
          w[n] = bl_stub(n, 1); ++n; // mutableCopy -> NSMutableArray
          w[n++] = 0xaa1303e2u; // X2 = arg
          w[n] = bl_stub(n, 2); ++n; // addObject:
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(c.find("addObject:") != std::string::npos);
    assert(c.find("__hex_unknown_post_call_x") == std::string::npos);
  }

  // P1 negative: NSNumber +numberWithInt: -> mutableCopy -> addObject: (NSNumber has no mutable counterpart)
  {
    const auto c = run_case("_OBJC_CLASS_$_NSNumber", nullptr,
        {{"numberWithInt:"}, {"mutableCopy"}, {"addObject:"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xaa0003f3u;
          w[n++] = 0xf0000020u;
          w[n++] = 0xf9408400u; // NSNumber
          w[n++] = 0x52800022u; // W2 = 1
          w[n] = bl_stub(n, 0); ++n; // numberWithInt:
          w[n] = bl_retain(n); ++n;
          w[n] = bl_stub(n, 1); ++n; // mutableCopy -> ClsNone
          w[n++] = 0xaa1303e2u;
          w[n] = bl_stub(n, 2); ++n; // addObject: MUST NOT resolve
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }

  // P2 positive: BLR x8 earlier in function must NOT abort propagate_instance_classes()
  {
    const auto c = run_case("_OBJC_CLASS_$_NSString", nullptr,
        {{"string"}, {"length"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xd63f0100u; // BLR X8 (unrelated indirect call)
          w[n++] = 0xf0000020u;
          w[n++] = 0xf9408400u; // NSString
          w[n] = bl_stub(n, 0); ++n; // string
          w[n] = bl_retain(n); ++n;
          w[n] = bl_stub(n, 1); ++n; // length
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(c.find("length") != std::string::npos);
    assert(c.find("__hex_unknown_post_call_x") == std::string::npos);
  }

  // P2 negative: BLR x8 between factory and length MUST clobber x0 and fail to resolve length
  {
    (void)run_case("_OBJC_CLASS_$_NSString", nullptr,
        {{"string"}, {"length"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xf0000020u;
          w[n++] = 0xf9408400u; // NSString
          w[n] = bl_stub(n, 0); ++n; // string
          w[n] = bl_retain(n); ++n;
          w[n++] = 0xd63f0100u; // BLR X8 clobbers X0
          w[n] = bl_stub(n, 1); ++n; // length MUST NOT resolve
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }

  // P2 negative: non-x16/x17 BR x9 prevents inter-block propagation into arbitrary target block
  {
    (void)run_case("_OBJC_CLASS_$_NSString", nullptr,
        {{"string"}, {"length"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xf0000020u;
          w[n++] = 0xf9408400u; // NSString
          w[n] = bl_stub(n, 0); ++n; // string
          w[n] = bl_retain(n); ++n;
          w[n++] = 0xb4000053u; // CBZ X19, +2 -> target
          w[n++] = 0xd61f0120u; // BR X9 (indirect branch)
          w[n] = bl_stub(n, 1); ++n; // target: length MUST NOT inherit string across BR X9 function
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }

  // P3 positive: __DATA_CONST,__cfstring literal (aligned) -> length (no factory call!)
  {
    const auto c = run_case("_OBJC_CLASS_$_NSString", nullptr,
        {{"length"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xf0000000u; // ADRP X0, 0x100004000
          w[n++] = 0x91080000u; // ADD X0, X0, #0x200 (__cfstring slot 0, 32-byte aligned)
          w[n] = bl_stub(n, 0); ++n; // length
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(c.find("length") != std::string::npos);
    assert(c.find("__hex_unknown_post_call_x") == std::string::npos);
  }

  // P3 negative: unaligned offset inside __cfstring must NOT infer ClsNSString
  {
    (void)run_case("_OBJC_CLASS_$_NSString", nullptr,
        {{"length"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xf0000000u; // ADRP X0, 0x100004000
          w[n++] = 0x91084000u; // ADD X0, X0, #0x210 (misaligned inside __cfstring)
          w[n] = bl_stub(n, 0); ++n; // length MUST NOT resolve
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }
}

void w29_objc_alloc_dominance_and_sdk() {
  struct StubDef { const char* sel; };
  auto run_case = [&](const char* cls1,
                      std::initializer_list<StubDef> stub_defs,
                      auto&& build_body) -> std::string {
    hex_engine_user_ctx_reset();
    constexpr uint64_t base = 0x100000000ull;
    constexpr uint32_t size = 0x10000;
    auto* f = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(f);
    std::memset(f, 0, size);
    auto put = [&](uint32_t at, uint32_t v) { std::memcpy(f + at, &v, 4); };
    auto wide = [&](uint32_t at, uint64_t v) { std::memcpy(f + at, &v, 8); };
    auto text = [&](uint32_t at, const char* str) { std::memcpy(f + at, str, std::strlen(str) + 1); };
    put(0, 0xfeedfacf); put(4, 0x0100000c); put(12, 2); put(16, 7); put(24, 0x80);
    uint32_t cmd = 32;
    const char* cur_seg = "";
    auto segment = [&](const char* name, uint32_t vm, uint32_t nsec, uint32_t prot) {
      cur_seg = name;
      put(cmd, 0x19); put(cmd + 4, 72 + 80 * nsec); text(cmd + 8, name);
      wide(cmd + 24, base + vm); wide(cmd + 32, 0x4000); wide(cmd + 40, vm); wide(cmd + 48, 0x4000);
      put(cmd + 56, prot); put(cmd + 60, prot); put(cmd + 64, nsec); cmd += 72;
    };
    auto section = [&](const char* name, uint32_t at, uint32_t len, uint32_t kind) {
      text(cmd, name); text(cmd + 16, cur_seg); wide(cmd + 32, base + at); wide(cmd + 40, len);
      put(cmd + 48, at); put(cmd + 64, kind); cmd += 80;
    };
    const uint32_t nstubs = static_cast<uint32_t>(stub_defs.size());
    segment("__TEXT", 0, 4, 5);
    section("__text", 0x1000, 256, 0x80000400);
    put(cmd + 72, 12); section("__stubs", 0x2000, 24, 0x80000008);
    section("__objc_stubs", 0x2200, nstubs * 32u, 0x80000400);
    section("__objc_methname", 0x2400, 256, 2);
    segment("__DATA_CONST", 0x4000, 1, 3);
    put(cmd - 4, 0x10);
    section("__got", 0x4100, 16, 6);
    segment("__DATA", 0x8000, 2, 3);
    section("__objc_selrefs", 0x80e0, 32, 0x10000005);
    section("__objc_classrefs", 0x8108, 16, 0x10000000);
    segment("__LINKEDIT", 0xc000, 0, 1);
    for (const auto* lib : {"/usr/lib/libobjc.A.dylib", "/System/Library/Frameworks/Foundation.framework/Foundation"}) {
      put(cmd, 12u); put(cmd + 4, 112); put(cmd + 8, 24); text(cmd + 24, lib); cmd += 112;
    }
    put(cmd, 0x80000034); put(cmd + 4, 16); put(cmd + 8, 0xc000); put(cmd + 12, 320);
    put(20, cmd + 16 - 32);
    // Fixups: 3 imports (_objc_msgSend, cls1, _objc_alloc_init)
    put(0xc004, 32); put(0xc008, 108); put(0xc00c, 120); put(0xc010, 3); put(0xc014, 1);
    put(0xc020, 4); put(0xc028, 20); put(0xc02c, 44);
    for (uint32_t i : {0u, 1u}) {
      const auto p = 0xc034 + 24 * i;
      put(p, 24); put(p + 4, 0x64000); put(p + 8, 0x4000 * (1 + i)); put(p + 20, 0x01000001);
    }
    put(0xc060, 0x00e00001); put(0xc06c, 1);
    put(0xc070, (16u << 9) | 2u);
    put(0xc074, (64u << 9) | 1u);
    text(0xc078, "_objc_msgSend");
    text(0xc078 + 16, cls1);
    text(0xc078 + 64, "_objc_alloc_init");
    wide(0x4100, (1ull << 63) | (2ull << 51)); // GOT[0] -> _objc_msgSend (chain to 0x4108)
    wide(0x4108, (1ull << 63) | 2ull); // GOT[1] -> _objc_alloc_init
    wide(0x8108, (1ull << 63) | 1ull); // classref[0] -> cls1
    // Stub 0 at 0x2000: _objc_alloc_init (GOT 0x4108)
    put(0x2000, 0xd0000010); put(0x2004, 0xf9408610); put(0x2008, 0xd61f0200);
    // Stub 1 at 0x200c: _objc_msgSend (GOT 0x4100)
    put(0x200c, 0xd0000010); put(0x2010, 0xf9408210); put(0x2014, 0xd61f0200);
    auto bind_stub = [&](uint64_t va, const char* nm, bool with_proto = true) {
      assert(hex_engine_user_ctx_add_name(va, nm, std::strlen(nm)) == HEX_OK);
      if (with_proto) {
        const uint8_t k = 1;
        assert(hex_engine_user_ctx_add_call_proto(va, 1, 1, 2u, &k, 1) == HEX_OK);
      }
    };
    // _objc_alloc_init at 0x2000 is resolved directly from __stubs + LC_DYLD_CHAINED_FIXUPS
    bind_stub(base + 0x200c, "_objc_msgSend", false);
    uint32_t si = 0, name_off = 0x2400;
    for (const auto& sd : stub_defs) {
      const uint32_t selref_off = 0x80e0 + si * 8u;
      const uint64_t next_words = (si + 1u == nstubs) ? ((0x8108u - selref_off) / 4u) : 2ull;
      wide(selref_off, (next_words << 51) | name_off);
      text(name_off, sd.sel);
      name_off += static_cast<uint32_t>(std::strlen(sd.sel)) + 1u;
      const uint32_t stub_va = 0x2200 + si * 32u;
      const uint32_t page_delta1 = ((0x8000u - 0x2000u) >> 12);
      const uint32_t adrp_x1 = 0x90000001u | ((page_delta1 & 3u) << 29) | (((page_delta1 >> 2) & 0x7ffffu) << 5);
      const uint32_t ldr_x1 = 0xf9400021u | (((selref_off & 0xfffu) / 8u) << 10);
      put(stub_va, adrp_x1); put(stub_va + 4, ldr_x1);
      put(stub_va + 8, 0xd0000010); put(stub_va + 12, 0xf9408210); put(stub_va + 16, 0xd61f0200);
      // __objc_stubs are discovered directly by MachoDisplayImports
      ++si;
    }
    auto* words = static_cast<uint32_t*>(hex_engine_scratch_alloc(64 * 4));
    assert(words);
    const uint32_t n = build_body(words);
    std::memcpy(f + 0x1000, words, n * 4u);
    auto* plan = static_cast<uint32_t*>(hex_engine_scratch_alloc(33 * 8));
    auto* data = static_cast<uint8_t*>(hex_engine_scratch_alloc(size));
    assert(data && plan);
    uint32_t used = 0;
    for (unsigned i = 0; i <= 8; ++i) {
      const auto more = i ? hex_engine_macho_selector_ranges(words, n, base + 0x1000, f, size, data, used, plan)
                          : hex_engine_macho_display_ranges(words, n, base + 0x1000, f, size, plan);
      if (!more) break;
      const auto end = used + more;
      for (unsigned j = 0; j < (i ? 33u : 6u); ++j) {
        const auto at = plan[j * 2], len = plan[j * 2 + 1];
        assert(len <= size - used && at <= size - len);
        std::memcpy(data + used, f + at, len);
        used += len;
      }
      assert(used == end);
    }
    const char* method = "-[W29 test]";
    assert(hex_engine_decompile_arm64_macho_display(words, n, base + 0x1000, method, std::strlen(method),
        display | HEX_EMIT_FLAG_SOLE_RENDERER, f, size, data, used) == HEX_OK);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };

  auto bl_alloc_init = [](uint32_t n) -> uint32_t { return 0x94000000u | (0x400u - n); };
  auto bl_msgsend = [](uint32_t n) -> uint32_t { return 0x94000000u | (0x403u - n); };
  auto bl_stub = [](uint32_t n, uint32_t idx) -> uint32_t { return 0x94000000u | (0x480u + idx * 8u - n); };

  // W29-1 positive: _objc_alloc_init(NSMutableData) -> mutableBytes resolves cleanly
  {
    const auto c = run_case("_OBJC_CLASS_$_NSMutableData",
        {{"mutableBytes"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xf0000020u; // ADRP X0, 0x100008000
          w[n++] = 0xf9408400u; // LDR X0, [X0, #0x108] (NSMutableData classref)
          w[n] = bl_alloc_init(n); ++n;
          w[n] = bl_stub(n, 0); ++n; // mutableBytes
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(c.find("mutableBytes") != std::string::npos);
    assert((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) == 0u);
  }

  // W29-1 negative: _objc_alloc_init(UnknownW29Cls) -> mutableBytes must NOT resolve
  {
    (void)run_case("_OBJC_CLASS_$_UnknownW29Cls",
        {{"mutableBytes"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xf0000020u;
          w[n++] = 0xf9408400u;
          w[n] = bl_alloc_init(n); ++n;
          w[n] = bl_stub(n, 0); ++n; // mutableBytes MUST stay unknown
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
  }

  // REG-DISPLAY-REVIEW-SELECTOR: unknown receiver remains unknown even for common KVC selector
  {
    const auto c = run_case("_OBJC_CLASS_$_NSObject",
        {{"setValue:forKey:"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xd2800002u; // MOV X2, #0
          w[n++] = 0xd2800003u; // MOV X3, #0
          w[n] = bl_stub(n, 0); ++n; // setValue:forKey:
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(c.find("setValue") != std::string::npos);
    assert((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
  }

  // W29-2 negative: non-universal selector on unknown receiver must NOT resolve
  {
    (void)run_case("_OBJC_CLASS_$_NSObject",
        {{"unknownCustomMethod:"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xd2800002u;
          w[n] = bl_stub(n, 0); ++n;
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
  }

  // Dominating selector reference does not establish receiver type or method ABI.
  {
    const auto c = run_case("_OBJC_CLASS_$_NSObject",
        {{"setValue:forKey:"}},
        [&](uint32_t* w) {
          uint32_t n = 0;
          w[n++] = 0xa9bf7bfdu;
          w[n++] = 0xf0000033u; // ADRP X19, 0x100008000
          w[n++] = 0xf9407273u; // LDR X19, [X19, #0xe0] (selref[0] = "setValue:forKey:")
          w[n++] = 0xb40000a0u; // CBZ X0, +5 insns (skip call block)
          w[n++] = 0xaa1303e1u; // MOV X1, X19
          w[n++] = 0xd2800002u; // MOV X2, #0
          w[n++] = 0xd2800003u; // MOV X3, #0
          w[n] = bl_msgsend(n); ++n; // BL _objc_msgSend
          w[n++] = 0xd2800000u; // MOV X0, #0
          w[n++] = 0xa8c17bfdu;
          w[n++] = 0xd65f03c0u;
          return n;
        });
    assert(c.find("if (self != 0)") != std::string::npos);
    assert(c.find("_objc_msgSend(") != std::string::npos);
    assert(c.find(", 0, 0)") != std::string::npos);
    assert((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
  }
}

} // namespace

int main() {
  assert(hex_engine_init() == HEX_OK);
  tail();
  sdk_class_methods();
  non_nullary_supplies_x1_stub();
  direct_objc_dispatch_proto_and_super2();
  w4_return_class_propagation();
  w5c_proto_hoist_weak_and_sdk();
  w6a_metadata_receiver_propagation();
  w29_objc_alloc_dominance_and_sdk();
  indirect_forwarding();
  verified_boolean_tail();
  forwarded();
  forwarded_after_call();
  inferred_post_call_gp();
  verified_void();
  void_aliases();
  fp_receiver();
  unclassified_forwarding();
  long_names();
  contradicted_guesses();
  slot_forwarding();
  renames();
  anonymous_call();
  clobber();
  foundation();
  void_super_selref();
  frame_argument();
  message_result_used_twice();
  selrefs();
  cfstring();
  mixed_objc_slots();
  std::puts("Objective-C dispatch display passed");
}
