#include <cassert>
#include <cstdint>
#include <cstring>
#include <cstdio>
#include "decompiler/ir/elf_guard_slot.hpp"
#include "targets/arm64_decode.hpp"
#include "hex_ida_passes.hpp"

extern "C" int32_t hex_worker_strings(uint32_t*, uint32_t, uint32_t);
extern "C" int32_t hex_ida_mask_lines(uint32_t*, uint32_t, uint32_t, uint32_t);
extern "C" int32_t hex_ida_references(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
extern "C" int32_t hex_auto_tree(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
extern "C" int32_t hex_auto_summary(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);
extern "C" int32_t hex_auto_structure(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);

extern "C" int32_t hex_discovery_records(uint32_t*,uint32_t,uint32_t,uint64_t,uint64_t,uint64_t,uint64_t);

extern "C" int32_t hex_ida_cleanup(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t);
extern "C" int32_t hex_function_stream(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t, uint64_t, uint32_t, uint32_t);

extern "C" int32_t hex_function_windows(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t);

// REG-DISCOVERY-CHAIN: independent forward scan, with arbitrary distances,
// known successors, gaps, exclusions, and ties at the remaining budget.
static void check_branch_runs() {
  constexpr uint32_t n = 64, branch = HEX_ARM64_KIND_BRANCH << 8;
  uint32_t state = 82735;
  for (uint32_t trial = 0; trial < 1024; ++trial) {
    uint32_t rows[n*3]{}, expected[n]{}, addr = 0;
    const uint32_t cap = 1 + trial % n;
    uint32_t left = cap;
    for (uint32_t i = 0; i < n; ++i) {
      state = 1664525u*state + 1013904223u;
      addr += (state >> 28) ? 4 : 12;
      rows[i*2] = addr;
      rows[i*2+1] = ((state & 0x700) ? branch : 0u) |
          ((state & 0x7000) ? 0u : (state & 35u)) | ((state & 0x30000) ? 0u : 64u);
    }
    bool changed;
    do {
      changed = false;
      for (uint32_t i = 0; i < n && left; ++i) {
        const uint32_t f = rows[i*2+1];
        if (expected[i] || (f & ~64u) != branch) continue;
        if ((f & 64u) || (i+1 < n && rows[i*2+2] == rows[i*2]+4 && expected[i+1])) {
          expected[i] = 1;
          --left;
          changed = true;
        }
      }
    } while (left && changed);
    assert(hex_function_windows(rows, sizeof(rows), n, 7, cap, 0) == 0);
    for (uint32_t i = 0; i < n; ++i) assert(rows[i] == expected[i]);
  }
}

// REG-ELF-AUTH-TLSDESC (#10308). A versioned guard at 0x380 is
// overwritten by the second word of an authenticated descriptor at 0x378.
static void check_auth_tlsdesc_guard() {
  uint8_t file[0x400]{};
  auto put = [&](unsigned p, uint64_t value, unsigned width = 8) {
    for (unsigned i = 0; i < width; ++i) file[p+i] = uint8_t(value >> (8*i));
  };
  put(0, 0x0102464c457fULL);
  put(16, 3, 2);
  put(18, 183, 2);
  put(32, 64);
  put(54, 56, 2);
  put(56, 2, 2);
  put(64, 1, 4); // Identity-mapped PT_LOAD
  put(96, sizeof(file));
  put(104, sizeof(file));
  put(120, 2, 4); // PT_DYNAMIC
  put(128, 0x100);
  put(136, 0x100);
  constexpr uint64_t tags[] = {
    1,32, 5,0x280, 6,0x240, 7,0x200, 8,48, 9,24, 10,96, 11,24,
    0x6ffffff0,0x340, 0x6ffffffe,0x300, 0x6fffffff,1, 0,0
  };
  put(152, sizeof(tags));
  put(160, sizeof(tags));
  unsigned offset = 0x100;
  for (auto value : tags) { put(offset, value); offset += 8; }
  put(0x200, 0x380);
  put(0x208, (1ULL << 32) | 1025); // GLOB_DAT, symbol 1
  put(0x220, 1043);
  put(0x258, 1, 4);
  file[0x25c] = 0x11;
  std::strcpy(reinterpret_cast<char*>(file+0x281), "__stack_chk_guard");
  std::strcpy(reinterpret_cast<char*>(file+0x2a0), "ld-linux-aarch64.so.1");
  std::strcpy(reinterpret_cast<char*>(file+0x2c0), "GLIBC_2.17");
  put(0x300, 1, 2); // Verneed and one Vernaux for version index 2
  put(0x302, 1, 2);
  put(0x304, 32, 4);
  put(0x308, 16, 4);
  put(0x310, 0x06969197, 4);
  put(0x316, 2, 2);
  put(0x318, 64, 4);
  put(0x342, 2, 2);
  auto accepts = [&](uint64_t descriptor) {
    put(0x218, descriptor);
    hex::decompiler::ir::ElfGuardSlot guard(file, sizeof(file));
    return guard.verify(0x380, 0x200, 0x258, 0x281, true);
  };
  assert(accepts(0x370));
  assert(!accepts(0x378));
}

// #10321 (REG-ELF-LOADER-TABLES): the same packet drives browser and worker
// scans. A bitmap after a chunk boundary starts at the prior cursor.
static void check_relocation_spans() {
  alignas(8) uint32_t packet[128]{};
  auto run = [&](uint32_t count, uint32_t machine = 183) {
    return hex_ida_cleanup(packet, sizeof(packet), count, machine, 27);
  };
  auto* row = packet+6;
  packet[0] = 19; // SHT_RELR
  row[0] = 0x1000;
  row[8] = 0xb; // words 0 and 2 after the direct entry
  assert(run(2) == 2);
  auto* spans = row+16;
  assert(spans[0] == 0x1000 && spans[2] == 0x1010);
  assert(spans[4] == 0x1018 && spans[6] == 0x1020);
  assert(packet[2] == 1 && packet[4] == 0x1200);
  row[0] = 3;
  assert(run(1) == 1 && row[8] == 0x1200 && row[10] == 0x1208);
  packet[2] = 0;
  assert(run(1) == -2); // orphan bitmap
  row[0] = 0xfffffff8;
  row[1] = UINT32_MAX;
  assert(run(1) == 1 && row[10] == 0 && row[11] == 0);
  row[0] = 3;
  row[1] = 0;
  assert(run(1) == -2); // bitmap after last addressable word
  std::memset(packet, 0, sizeof(packet));
  packet[0] = 4;
  row[0] = 0x1000;
  row[2] = 1024; // COPY
  row[3] = 1;
  row[4] = 64;
  assert(run(1) == 1 && row[10] == 0x1040);
  row[4] = 0;
  assert(run(1) == 1 && row[10] == 0 && row[11] == 0);
  row[2] = 1043; // AUTH_TLSDESC
  assert(run(1) == 1 && row[10] == 0x1010);
  row[2] = 36;
  assert(run(1,62) == 1 && row[10] == 0x1010);
  assert(run(1,243) == -2);
  packet[1] = 1;
  assert(run(1,62) == -2); // non-relative in optimized prefix
  row[2] = 8;
  row[3] = 0;
  assert(run(1,62) == 0 && row[7] == 1);
  packet[0] = 9; // REL cannot supply a constructor addend
  assert(run(1,62) == 1 && row[7] == 0);
  assert(hex_ida_cleanup(packet, 56, 1, 62, 27) == -1);
  assert(run(UINT32_MAX) == -1);
}

int main() {
  check_relocation_spans();
  check_auth_tlsdesc_guard();
  check_branch_runs();
  // REG-EXTENT-ADDRESS / REG-EXTENT-DEFINITION: the wire range describes
  // actual loads, never an escaped element or text in a comment.
  {
    alignas(8) uint32_t packet[512]{};
    auto check = [&](const char* text, uint32_t flags, uint32_t lo, uint32_t hi) {
      const uint32_t n = std::strlen(text);
      std::memcpy(packet+3, text, n);
      assert(hex_ida_cleanup(packet, sizeof(packet), 6, n, 26) == 1);
      const auto range = packet[1]/4 + packet[2];
      if ((packet[packet[0]/4+2] & 9) != flags || packet[range] != lo || packet[range+1] != hi)
        std::fprintf(stderr, "Unexpected extent for %s\n", text);
      assert((packet[packet[0]/4+2] & 9) == flags);
      assert(packet[range] == lo && packet[range+1] == hi);
    };
    check("return (const void *)&((uint64_t*)unk_1)[3];", 8, 0, 0);
    check("return &\\\r\n*(uint64_t*)((uint8_t*)unk_1 + 4096);", 8, 0, 0);
    check("/* unk_1[0] */ return ((uint64_t*)unk_1)[1];", 0, 8, 16);
    check("static unsigned char unk_1[16] = {0};", 1, 0, 0);
    check("return n & ((uint64_t*)unk_1)[1];", 0, 8, 16);
    // NEW-1: a pointer member says nothing about the enclosing layout.
    check("return ((struct { int *p; uint64_t v[64]; } *)unk_3000)[0].v[32];", 8, 0, 0);
    check("return ((union { void *p; uint64_t v[64]; } *)unk_3000)[0].v[33];", 8, 0, 0);
    check("return (*(struct { int *p; uint64_t v[64]; } *)((uint64_t)unk_3000 + 248)).v[1];", 8, 0, 0);
    check("return (*(struct { int *p; uint64_t v[64]; } *)((uint8_t*)unk_3000 + 248)).v[1];", 8, 0, 0);
    check("return ((struct { int *p; uint64_t v[512]; } *)unk_2000)[0].v[500];", 8, 0, 0);
    check("return ((struct S * const *)unk_1)[2];", 0, 16, 24);
    check("return ((struct S * const *)unk_1)[2]->v;", 8, 0, 0);
    // NEW-2: unary address operators and a binary AND control.
    check("return *(uint64_t*)(__extension__ &((uint64_t*)unk_3000)[512] - 479);", 8, 0, 0);
    check("return (const void *)(__extension__ &((uint64_t*)unk_2000)[3]);", 8, 0, 0);
    check("return *(({ uint64_t *p[] = { [0] &((uint64_t*)unk_3000)[512] }; p[0]; }) - 479);", 8, 0, 0);
    check("return *(uint64_t*)(({ [[]] &((uint64_t*)unk_3000)[512]; }) - 479);", 8, 0, 0);
    check("return tab[i] & ((uint64_t*)unk_3000)[512];", 0, 4096, 4104);
    // R2-1: the selected lvalue can still move back from 4096 to byte 264.
    check("return *(&_Generic(0, int: ((uint64_t*)unk_3000)[512]) - 479);", 8, 0, 0);
    check("return *(&__builtin_choose_expr(1, ((uint64_t*)unk_3000)[512], *(uint64_t*)0) - 479);", 8, 0, 0);
    check("return &_Generic(0, int: *(uint64_t*)((uint8_t*)unk_3000 + 4096));", 8, 0, 0);
    check("return &__builtin_choose_expr(0, *(uint64_t*)0, *(uint64_t*)((uint8_t*)unk_3000 + 4096));", 8, 0, 0);
    check("return c ? ((uint64_t*)unk_3000)[512] : 0;", 0, 4096, 4104);
    check("return f(0, ((uint64_t*)unk_3000)[512]);", 0, 4096, 4104);
    check("void g(void) {\n  extern unsigned char unk_1000[];\n}", 1, 0, 0);
    // R3-1: GNU lvalue wrappers hide an address, including in a byte-offset load.
    check("return *(uint64_t*)(&__extension__ ((uint64_t*)unk_3000)[512] - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&(__extension__ ((uint64_t*)unk_3000)[512]) - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&__extension__ *(uint64_t*)((uint8_t*)unk_3000 + 4096) - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&_Generic(0, int: __extension__ ((uint64_t*)unk_3000)[512]) - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&__builtin_choose_expr(1, __extension__ ((uint64_t*)unk_3000)[512], *(uint64_t*)0) - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&__real__ ((uint64_t*)unk_3000)[512] - 479);", 8, 0, 0);
    // R4-1: non-suffixed GNU __real / __imag and spliced prefixes also preserve lvalues.
    check("return *(uint64_t*)(&__real ((uint64_t*)unk_3000)[512] - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&(__real ((uint64_t*)unk_3000)[512]) - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&__real *(uint64_t*)((uint8_t*)unk_3000 + 4096) - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&_Generic(0, int: __real ((uint64_t*)unk_3000)[512]) - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&__imag ((uint64_t*)unk_3000)[512] - 479);", 8, 0, 0);
    check("return *(uint64_t*)(&__re\\\nal ((uint64_t*)unk_3000)[512] - 479);", 8, 0, 0);
    check("return f_real(((uint64_t*)unk_3000)[512]);", 0, 4096, 4104);
    check("return *(uint64_t*)(&({ ((uint64_t*)unk_3000)[512]; }) - 479);", 8, 0, 0);
    check("return &( /* c */ { 0; (__imag__ (__extension__ ((uint64_t*)unk_3000)[512])); });", 8, 0, 0);
    check("return __builtin_bswap64(((uint64_t*)unk_3000)[512]);", 0, 4096, 4104);
    check("return f(((uint64_t*)unk_3000)[512]);", 0, 4096, 4104);
    check("return ((uint64_t*)unk_3000)[512];", 0, 4096, 4104);
    check("return ((uint64_t){((uint64_t*)unk_3000)[512]});", 0, 4096, 4104);
    check("return &f__extension__(((uint64_t*)unk_3000)[512]);", 0, 4096, 4104);
    // PR #10321: subsequent file-scope definitions must suppress a second
    // generated array. Block locals, fields and macro bodies must not.
    check("static int x; static unsigned char unk_1000[256];\nint f(void) { return unk_1000[1]; }", 1, 0, 0);
    check("int x; int y; /* gap */ uint8_t unk_1000[4];", 1, 0, 0);
    check("void g(void) {} static uint8_t unk_1000[4];", 1, 0, 0);
    check("void g(void) { { int x; } extern uint8_t unk_1000[]; }", 1, 0, 0);
    check("void g(void) { int x; static int unk_1000 = 0; }", 8, 0, 0);
    check("struct S { int x; uint64_t unk_1000; };", 8, 0, 0);
    check("#define BODY int x; static int unk_1000;", 8, 0, 0);
    // PR #10321: plain aliases need file-scope typedef evidence. In
    // particular "n * unk_1000[1]" alone may be multiplication.
    check("typedef unsigned char Table; static Table unk_1000[4];", 1, 0, 0);
    check("typedef unsigned char Table; Table unk_1000[4];", 1, 0, 0);
    check("typedef uint8_t Item;\ntypedef Item Table;\nconst Table *unk_1000;", 1, 0, 0);
    check("void f(void) { typedef int n; } n * unk_1000[1];", 8, 0, 0);
    check("/* typedef int n; */ n * unk_1000[1];", 8, 0, 0);
    check("n * unk_1000[1]; typedef int n;", 8, 0, 0);
    // R3-2 / R3-4: both cross-line comments and local externs require retention.
    check("/* open\n/* inner */ extern unsigned char unk_1000[];", 1, 0, 0);
    check("void g(void) { extern unsigned char unk_1000[]; return; }", 1, 0, 0);
    check("void g(void) { int x; extern uint8_t unk_1000[]; }", 1, 0, 0);
    check("void g(void) {\n  extern uint8_t unk_1000[];\n}", 1, 0, 0);
    // R2-3 / R2-4: only whole physical lines can be dropped as placeholders.
    check("/* c */ extern unsigned char unk_1000[];\nreturn *(uint64_t*)unk_1000;", 0, 0, 8);
    check("extern unsigned char unk_1000[]; /*\ncomment */", 1, 0, 0);
    check("/* comment\n*/ extern unsigned char unk_1000[];", 1, 0, 0);
    check("#define LBRACE \\\n  {\nstatic char unk_1000[1];", 1, 0, 0);
    check("#define LBRACE \\\r\n  { \\\r\n  {\r\nstatic char unk_1000[1];", 1, 0, 0);
    // NEW-3 / NEW-5: only a file-scope declaration supplies global storage.
    check("extern unsigned char unk_1000[];\r\nreturn *(uint64_t*)unk_1000;", 0, 0, 8);
    check("extern unsigned char unk_1000[]; \nreturn *(uint64_t*)unk_1000;", 0, 0, 8);
    check("extern unsigned char unk_1000[]; /* c */\nreturn *(uint64_t*)unk_1000;", 0, 0, 8);
    check("  extern unsigned char unk_1000[];\nreturn *(uint64_t*)unk_1000;", 0, 0, 8);
    check("// comment \\\nstatic char unk_1000[1];\nreturn *(uint64_t*)unk_1000;", 0, 0, 8);
    check("// comment \\\r\nstatic char unk_1000[1];\nreturn *(uint64_t*)unk_1000;", 0, 0, 8);
    check("struct S {\n  uint64_t unk_1000;\n};", 8, 0, 0);
    check("void g(void) {\n  uint64_t unk_1000 = 0;\n}", 8, 0, 0);
    check("void g(void) {\n#define unk_1000 x\n}", 1, 0, 0);
  }
  // #10212: the final selector colon belongs to the direct stub name.
  // Preserve its argument list but still simplify a ternary operand.
  {
    auto check = [](const char* code, const char* expected) {
      char out[256]{};
      uint32_t n = 0;
      const auto rc = hex_ida_drop_redundant_parens(code, std::strlen(code), out, sizeof(out), &n);
      assert(rc >= 0);
      if (rc) assert(n == std::strlen(expected) && !std::memcmp(out, expected, n));
      else assert(!std::strcmp(code, expected));
    };
    check("_objc_msgSend$update:(a1[1]);", "_objc_msgSend$update:(a1[1]);");
    check("return objc_msgSend$update:(*a1);", "return objc_msgSend$update:(*a1);");
    check("imp___stubs___objc_msgSend$openURL:options:((a1));",
          "imp___stubs___objc_msgSend$openURL:options:(a1);");
    check("return flag ? first : (second);", "return flag ? first : second;");
  }
  {
    // REG-STAGE1-OWNERS: the first backedge crosses the boundary at
    // byte five. The second stays in the aligned [8,20) range.
    uint32_t page[]={0,UINT32_MAX,5,12,4,0,0,16,8,0,0};
    assert(hex_function_windows(page,sizeof(page),2,9,1,20)==0);
    assert(page[0]==1 && page[3]==16 && page[4]==8 && page[5]==8 && page[6]==20);
  }
  {
    // REG-DISCOVERY-EVENTS: preserve RET + two words across a flush.
    // A relocated BL must not seed a target. A negative displacement
    // on the final unrelocated BL reaches offset zero.
    uint32_t events[1+9*3]={12};
    events[2]=(HEX_ARM64_KIND_RET<<16)|(1u<<28)|(1u<<25);
    events[10]=4; events[11]=HEX_ARM64_KIND_CALL<<16; events[14]=1;
    events[19]=8; events[20]=HEX_ARM64_KIND_CALL<<16; events[22]=uint32_t(-8);
    assert(hex_function_windows(events,sizeof(events)-4,3,8,12,3)<0);
    assert(hex_function_windows(events,sizeof(events),3,8,12,4)<0);
    assert(hex_function_windows(events,sizeof(events),3,8,12,3)==0);
    assert(events[0]==2 && events[1]==1 && events[2]==4 && (events[7]>>16)==255);
    assert(events[10]==256 && events[11]==8 && events[12]==0);
  }
  {
    alignas(8) static uint32_t wire[65536];
    const char input[]="void f(void *p)\0{\0    *(uint64_t *)p = 1;\0    *(uint64_t *)((uint8_t *)p + 8) = 2;\0}";
    for (uint32_t op=1;op<=13;++op) {
      if (op==10 || op==11) continue;
      auto* base=reinterpret_cast<char*>(wire);
      std::memset(wire,0,sizeof(wire));
      std::memcpy(base+60,input,sizeof(input));
      assert(hex_ida_cleanup(wire,60+sizeof(input)-1,5,sizeof(input),op)<0);
      assert(hex_ida_cleanup(wire,sizeof(wire),5,sizeof(input)-1,op)<0);
      // A rejected call owns the entire lease, including the omitted terminator.
      std::memcpy(base+60,input,sizeof(input));
      int32_t result=hex_ida_cleanup(wire,sizeof(wire),5,sizeof(input),op);
      if (result<0) std::fprintf(stderr,"cleanup rejected op %u\n",op);
      assert(result>=0);
      if (op==7) {
        assert(result>0 && (result&7)==0 && size_t(result)+52<sizeof(wire));
        assert(wire[result/4+10]==0xf2e2c3fdu);
        assert(wire[result/4+11]==2);
      }
      for (int i=0;i<5;++i) assert(wire[3*i]>=60 && wire[3*i]+wire[3*i+1]<=sizeof(wire));
    }
    auto records=[&](uint32_t op,const char* data,uint32_t n,uint32_t bytes) {
      std::memset(wire,0,sizeof(wire));
      std::memcpy(reinterpret_cast<char*>(wire)+12*n,data,bytes);
      assert(hex_ida_cleanup(wire,sizeof(wire),n,bytes-1,op)<0);
      std::memcpy(reinterpret_cast<char*>(wire)+12*n,data,bytes);
      for (uint32_t i=0;i<n;++i) wire[3*i]=3; // pre-indented strings
      return hex_ida_cleanup(wire,sizeof(wire),n,bytes,op);
    };
    // REG-IDA-NATIVE-DEFINITIONS: all spans are validated before any removal.
    const char dead[]="static inline int __hex_dead(void) { return 1; }\0int keep;";
    assert(records(15,dead,2,sizeof(dead))==0 && wire[2]==1 && wire[5]==0);
    const char global[]="#define global_DEAD 0\0int keep;";
    assert(records(16,global,2,sizeof(global))==0 && wire[2]==1 && wire[5]==0);
    const char hint[]="uint64 x0 = 9;";
    assert(records(17,hint,1,sizeof(hint))==1);
    assert(records(18,hint,1,sizeof(hint))==0);
    // REG-LIGHTNINGCSS-STYLE: the lift probe must decline excessive
    // row-by-byte work without changing the separate stack probe.
    char large[65537];
    std::memset(large,' ',sizeof(large));
    std::memcpy(large,"goto exit;",10);
    large[65536]=0;
    for (unsigned i=1;i<1024;++i) large[64*i]='\n';
    assert(records(17,large,1,sizeof(large))==1);
    large[65535]='\n';
    assert(records(17,large,1,sizeof(large))==2);
    assert(records(18,large,1,sizeof(large))==0);
    const char loop[]="  do {";
    assert(records(19,loop,1,sizeof(loop))==1);
    assert(records(7,loop,1,sizeof(loop))==0 && wire[2]==8);
    const char live[]="static inline int __hex_live(void) {return 1;}\0"
                      "#define global_B 0\0return/**/__hex_live();";
    for (uint32_t op=20;op<=21;++op) {
      assert(records(op,live,3,sizeof(live))==0);
      assert(wire[2]==0 && wire[5]==1 && wire[8]==0);
    }
    const char frame[]="__hex_stack_frame";
    assert(records(18,frame,1,sizeof(frame))==1);
    // REG-IDA-NATIVE-STRUCT-ARG: a valid slot preserves the member token.
    const char binding[]="1 1\0N 0 1 0 0 1 read\037node\037node\037Node\037struct Node *\0"
                         "int read(struct Node *a1)\0{\0    return a1->a1;\0}";
    assert(records(10,binding,6,sizeof(binding))==0);
    assert(wire[13]==std::strlen("    return node->a1;"));
    assert(!std::memcmp(reinterpret_cast<char*>(wire)+wire[12],"    return node->a1;",wire[13]));
    const char prelude[]="#include <stdint.h>\0int f(void)\0{";
    assert(records(22,prelude,3,sizeof(prelude))==1);
    const char facts[]="0 8 u\0" "8 8 u";
    const int32_t joined=records(11,facts,2,sizeof(facts));
    assert(joined>0 && wire[joined/4+10]==0xf2e2c3fdu);
    const char debug[]="3 1\0D S 4\0F x 0 4 int32_t\0P 0 p S\0"
                       "int f(void *p)\0{\0    return *(int32_t *)p;\0}";
    assert(records(10,debug,8,sizeof(debug))==0);
    assert(wire[19]==std::strlen("    return p->x;"));
    const char unit[]="int f(int x)\0{\0if (x) {\0int x = 2;\0}\0return x;\0}";
    assert(records(14,unit,7,sizeof(unit))==0);
    // Rebuild with normal signature/statement flags, not text-mode flags.
    std::memset(wire,0,sizeof(wire));
    std::memcpy(reinterpret_cast<char*>(wire)+84,unit,sizeof(unit));
    wire[6]=wire[12]=wire[15]=1u<<8; wire[9]=2u<<8;
    assert(hex_ida_cleanup(wire,sizeof(wire),7,sizeof(unit),14)==0);
    assert((wire[0]&3)==3 && wire[1]==1 && wire[2]==6);
    // REG-IDA-UNIT-MASK: literal and comment braces must not close the body.
    const char raw[]="int f(int x)\0 \t\0{\0  puts(\"}\"); // }\0  if (x) {\0    int x = 2;\0  }\0}";
    std::memset(wire,0,sizeof(wire));
    std::memcpy(reinterpret_cast<char*>(wire)+96,raw,sizeof(raw));
    assert(hex_ida_cleanup(wire,sizeof(wire),8,sizeof(raw)-1,23)<0);
    assert(hex_ida_cleanup(wire,96+sizeof(raw),8,sizeof(raw),23)<0);
    assert(hex_ida_cleanup(wire,sizeof(wire),8,sizeof(raw),23)==0);
    assert((wire[0]&3)==3 && wire[1]==2 && wire[2]==7);
    const char slots[]="int var_010;\0int local_10;\0return local_10;";
    std::memset(wire,0,sizeof(wire));
    std::memcpy(reinterpret_cast<char*>(wire)+36,slots,sizeof(slots));
    assert(hex_ida_cleanup(wire,sizeof(wire),3,sizeof(slots),1)==0);
    assert(wire[5]==1 && wire[7]==15);
    assert(!std::memcmp(reinterpret_cast<char*>(wire)+wire[6],"return var_010;",15));
    std::memset(wire,0,sizeof(wire));
    assert(hex_function_stream(wire,18432,1,0,8,0,0,0)<0);
    wire[4608]=0xd65f03c0;
    assert(hex_function_stream(wire,sizeof(wire),1,0,8,0,0,0)==3);
    assert(wire[4610]&4);
    wire[4608]=0xd503201f;
    assert(hex_function_stream(wire,sizeof(wire),1,4,8,0,0,1)==3);
    assert(wire[4610]&4);
    wire[6]=0xffffffff;
    assert(hex_function_stream(wire,sizeof(wire),0,8,8,0,0,1)<0);
    assert(hex_auto_structure(wire,4,17,1,0,0)<0);
    assert(hex_auto_structure(wire,12,18,1,1,0)<0);
    assert(hex_auto_structure(wire,4,19,2,0,0)<0);
    assert(hex_auto_structure(wire,4,20,1,0,0)<0);
    assert(hex_auto_structure(wire,8,21,1,0,0)<0);
  }

  alignas(8) uint32_t data[2048]{};
  auto* bytes = reinterpret_cast<char*>(data);
  data[0]=14; data[1]=3; data[2]=14; data[3]=10;
  std::memcpy(bytes+64, "abc\0X\0Y\0Z\0A\0\0\0", 14);
  assert(hex_worker_strings(data, 63, 0)<0);
  assert(hex_worker_strings(data, 96, 0)<0);
  assert(hex_worker_strings(data, sizeof(data), 0)==1);
  assert(data[24]==0 && data[25]==3 && data[26]==3);
  assert(hex_worker_strings(data, sizeof(data), 1)==1);
  assert(data[24]==4 && (data[25]>>2)==8 && !(data[25]&1));
  data[7]=15;
  assert(hex_worker_strings(data, sizeof(data), 1)<0);

  // REG-ELF-LOAD-STRINGS: ABC and LONGER straddle a narrow /lod
  // claim. Only the globally stronger wide candidate fits the cap.
  std::memset(data, 0, sizeof(data));
  data[0]=26; data[1]=3; data[2]=6; data[3]=10;
  std::memcpy(bytes+64, "A\0B\0C\0/lod\0\0L\0O\0N\0G\0E\0R\0\0\0", 26);
  assert(hex_worker_strings(data, sizeof(data), 0)==1);
  data[2]|=16; data[3]=1;
  assert(hex_worker_strings(data, sizeof(data), 0)<0);
  data[12]=6; data[13]=27;
  assert(hex_worker_strings(data, sizeof(data), 1)<0);
  data[13]=6;
  assert(hex_worker_strings(data, sizeof(data), 1)<0);
  data[13]=11;
  assert(hex_worker_strings(data, sizeof(data), 1)==1);
  assert(data[30]==12 && (data[31]>>2)==12);

  std::memset(data, 0, sizeof(data));
  std::memcpy(bytes+48, "x\0f(\"ab\")\0", 10);
  assert(hex_ida_mask_lines(data, sizeof(data), 2, 9)<0);
  assert(hex_ida_mask_lines(data, sizeof(data), 2, 10)==0);
  assert(data[1]==1 && data[3]==0 && data[9]==1);
  assert(data[data[8]/4]==52 && data[data[8]/4+1]==4);
  assert(hex_ida_mask_lines(data, 64, 65537, 0)<0);

  std::memset(data, 0, sizeof(data));
  data[3]=8;
  std::memcpy(bytes+40,"__hex_fn__hex_fn\0/* __hex_fn */\0",32);
  assert(hex_ida_references(data, sizeof(data), 1, 8, 24, 1)==0);
  assert(data[7]==1);
  data[2]=9;
  assert(hex_ida_references(data, sizeof(data), 1, 8, 24, 1)<0);

  std::memset(data, 0, sizeof(data));
  // REG-AUTO-SECTION-WINDOWS and REG-UNSHOWN-LANDING-PAD: reject
  // short buffers, oversized counts and out-of-domain interned references.
  assert(hex_auto_structure(data, 8,22,1,0,0)<0);
  assert(hex_auto_structure(data,sizeof(data),22,UINT32_MAX,0,0)<0);
  data[0]=64; data[2]=48; data[4]=16;
  std::memcpy(bytes+40,"\x07.rodata",8);
  assert(hex_auto_structure(data,64,22,1,0,0)==0 && data[0]==1);
  data[0]=64; data[3]=1;
  assert(hex_auto_structure(data,64,22,1,0,0)==0 && data[0]==0);
  std::memset(data,0,sizeof(data));
  assert(hex_auto_structure(data,8,23,1,1,1)<0);
  assert(hex_auto_structure(data,sizeof(data),23,1,1,UINT32_MAX)<0);
  data[2]=2;
  assert(hex_auto_structure(data,sizeof(data),23,1,1,2)<0);
  data[2]=1; data[7]=1; data[8]=1;
  assert(hex_auto_structure(data,sizeof(data),23,1,1,2)<0);
  data[8]=0;
  assert(hex_auto_structure(data,sizeof(data),23,1,1,2)==0 && !data[0]);
  std::memset(data,0,sizeof(data));
  assert(hex_auto_structure(data, 8, 13, 1, 1, 0)<0);
  assert(hex_auto_structure(data, 8, 14, 1, 1, 0)<0);
  // REG-REF-COUNTS: header, one inclusive range and three references.
  data[2]=1; data[4]=25; data[6]=11; data[8]=25; data[10]=11;
  assert(hex_auto_structure(data,92,14,3,1,1)<0);
  assert(hex_auto_structure(data,96,14,UINT32_MAX,1,1)<0);
  assert(hex_auto_structure(data,96,14,3,1,1)==0);
  assert(data[0]==1 && data[1]==0x80000002u && data[12]==0 && data[13]==0 && data[14]==2);
  assert(data[15]==1 && data[16]==0 && data[17]==1);
  std::memset(data,0,sizeof(data));
  data[8]=42; data[11]=512; data[12]=1;
  assert(hex_auto_structure(data, 56, 13, 1, 1, 0)==0);
  assert(data[0]==1 && data[2]==42 && data[7]==115);
  // REG-DISCOVERY-TAIL: 0..8 is exact. Its branch at 4 proves 32.
  // The following terminal at 48 has an incoming edge from outside.
  std::memset(data,0,sizeof(data));
  data[2]=4; data[3]=32; data[4]=8; data[5]=48|2;
  data[6]=8; data[7]=1;
  assert(hex_auto_structure(data,52,15,2,2,64)<0);
  assert(hex_auto_structure(data,56,15,2,2,64)==0);
  assert(data[0]==4 && data[2]==0 && data[3]==8 && data[4]==32 && data[5]==48);
  assert(hex_auto_structure(data,8,15,0,200001,64)<0);
  assert(hex_auto_structure(data,8,16,3,0,0)<0);
  std::memset(data,0,sizeof(data));
  data[0]=20; data[1]=20; data[8]=0x8000000c; data[9]=1; data[12]=8;
  assert(hex_discovery_records(data,64,0,0x1000,0,0x1000,0x2000)==1);
  assert(data[3]==20 && data[14]==0x1018);
  assert(hex_discovery_records(data,56,0,0x1000,0,0x1000,0x2000)<0);
  assert(hex_discovery_records(data,32,1,0,0,0,0)<0);
  data[1]=21;
  assert(hex_discovery_records(data,64,2,0,0,0,0)<0);
  data[0]=8;data[1]=1;data[2]=1;
  assert(hex_discovery_records(data,48,3,0,0,0,0)==1);
  assert(data[4]==1 && data[10]==0x8000000c && data[11]==1);
  // REG-DISCOVERY-EH: malformed ranges, overlong signed fields, short
  // record pages, and output exhaustion cannot escape a borrowed arena.
  std::memset(data,0,sizeof(data));
  data[0]=20; data[8]=0xe0010010; data[11]=4;
  assert(hex_discovery_records(data,56,9,0x1000,0,0x1000,0x2000)<0);
  assert(hex_discovery_records(data,64,9,0x1000,0,0x1000,0x2000)==1);
  assert(data[3]==48 && data[4]==13 && data[14]==0x1010);
  data[0]=40;data[2]=8;data[8]=0;data[9]=0x2009;
  std::memset(bytes+40,0x80,32);
  assert(hex_discovery_records(data,88,6,0,0,0,0)==0);
  uint32_t seed=123;
  for (uint32_t i=0;i<5000;++i) {
    const uint32_t n=i%160;
    for (uint32_t j=0;j<48;++j) data[8+j]=(seed=1664525u*seed+1013904223u);
    for (uint32_t op=4;op<=10;++op) {
      data[0]=n;data[1]=op==4 ? n/2:op==8 ? i%16:n;data[2]=(i&1)?4:8;
      const uint32_t size=32+n+i%88;
      const auto count=hex_discovery_records(data,size,op,0x1000,0,n,op==8 ? n:0);
      assert(count<0 || uint32_t(count)*8+32+n<=size);
    }
  }
  {
    // REG-AUTO-CSR-WAVE: retain a distinct caller only once across
    // windows and reject forged continuation lengths and source ids.
    alignas(8) uint32_t graph[23]={1,1,9,0};
    graph[21]=0;
    graph[22]=1;
    assert(hex_auto_tree(graph,sizeof(graph)-4,20,2,1,1)<0);
    assert(hex_auto_tree(graph,sizeof(graph),20,2,1,1)==0 && graph[4]==1);
    assert(hex_auto_tree(graph,sizeof(graph),20,2,1,0)==0 && graph[4]==1);
    graph[5]=2;
    assert(hex_auto_tree(graph,sizeof(graph),20,2,1,2)<0);
    graph[4]=18;
    assert(hex_auto_tree(graph,sizeof(graph),20,2,1,2)<0);
    assert(hex_auto_tree(graph,sizeof(graph),20,2,1,3)==0 && graph[4]==9);
  }
  {
    // REG-AUTO-TOP-COLUMNS: keep the original source index at a batch boundary.
    alignas(8) uint32_t top[733]={};
    top[728]=42;
    top[732]=3;
    assert(hex_auto_summary(top,sizeof(top)-4,18,1,32768,0)<0);
    assert(hex_auto_summary(top,sizeof(top),18,1,UINT32_MAX,0)<0);
    assert(hex_auto_summary(top,sizeof(top),18,1,32768,0)==0);
    assert(top[6]==1 && top[440]==42 && top[444]==32768);
    top[732]=4;
    assert(hex_auto_summary(top,sizeof(top),18,1,32768,0)<0);
  }
  std::puts("WASM batch boundaries passed");
}
