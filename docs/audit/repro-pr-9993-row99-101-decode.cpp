// Decoder output only. The instruction samples below are data, never executed.
#include "riscv64_decode.hpp"
#include "x86_64_decode.hpp"

#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <initializer_list>
#include <string_view>
#include <vector>

namespace {
uint64_t pc = 0x100018000ULL;
unsigned sample;
#define CHECK(test) do { if (!(test)) { std::fprintf(stderr,"line %d, sample %x: %s\n",__LINE__,sample,#test); std::exit(1); } } while (0)

HexRiscv64Decoded rv(uint32_t w, int size, bool accepted) {
  sample = w;
  uint8_t bytes[4] = {uint8_t(w), uint8_t(w >> 8), uint8_t(w >> 16), uint8_t(w >> 24)};
  HexRiscv64Decoded d{};
  unsigned n = hex_riscv64_decode_one(bytes, size, pc, &d);
  CHECK((d.valid != 0) == accepted);
  CHECK(n == (accepted ? unsigned(size) : 0u));
  CHECK(n == d.length && n == hex_riscv64_insn_length(bytes, size));
  CHECK(d.pc == pc);
  if (!accepted) CHECK(d.kind == HEX_RISCV64_KIND_UNKNOWN && d.mn[0] == 0);
  return d;
}
void row99(bool old) {
  // Exhaust the six affected compressed families, not unrelated extensions.
  unsigned checked = 0, reserved = 0;
  constexpr const char* alu[] = {"c.sub","c.xor","c.or","c.and","c.subw","c.addw","c.res","c.res"};
  for (unsigned w=0; w < 65536; ++w) {
    unsigned q = w & 3, f = w >> 13, rd = w >> 7 & 31;
    const char* mnemonic;
    bool bad;
    if (q == 0 && f == 4) {
      mnemonic = "c.op"; bad = true;
    } else if (q == 1 && f == 1) {
      mnemonic = "c.addiw"; bad = rd == 0;
    } else if (q == 1 && f == 3) {
      mnemonic = rd == 2 ? "c.addi16sp" : "c.lui"; bad = (w & 0x107c) == 0;
    } else if (q == 1 && f == 4 && (w & 0xc00) == 0xc00) {
      auto fn = (w >> 10 & 4) | (w >> 5 & 3);
      mnemonic = alu[fn]; bad = fn >= 6;
    } else if (q == 2 && (f == 2 || f == 3)) {
      mnemonic = f == 2 ? "c.lwsp" : "c.ldsp"; bad = rd == 0;
    } else continue;
    auto d = rv(w,2,old || !bad);
    if (d.valid) CHECK(!std::strcmp(d.mn,mnemonic));
    ++checked; reserved += bad;
  }
  CHECK(checked == 10752 && reserved == 2400);
  for (auto [w,name] : std::initializer_list<std::pair<uint32_t,const char*>>{
      {0x0ff0000f,"fence"},{0x0100000f,"pause"},{0x100f,"fence.i"},
      {0x73,"ecall"},{0x100073,"ebreak"},{0x10200073,"sret"},
      {0x30200073,"mret"},{0x10500073,"wfi"},{0x12728073,"sfence.vma"}}) {
    auto d = rv(w,4,true);
    if (old && (w&127) == 15) CHECK(d.kind == HEX_RISCV64_KIND_UNKNOWN);
    else {
      if (old && w > 0x100073) name = "system";
      CHECK(d.kind == HEX_RISCV64_KIND_SYSTEM && !std::strcmp(d.mn,name));
    }
    if (w == 0x12728073 && !old) CHECK(d.rs1 == 5 && d.rs2 == 7);
  }
  const char* csr[] = {"", "csrrw","csrrs","csrrc","","csrrwi","csrrsi","csrrci"};
  for (unsigned f : {1,2,3,5,6,7}) for (unsigned src=0;src<32;++src) {
    auto d = rv(0x300002f3 | f<<12 | src<<15,4,true);
    CHECK(d.rd == 5 && d.rs1 == (f < 4 || old ? src : 255));
    CHECK(!std::strcmp(d.mn,csr[f]) && d.has_imm && d.imm == 0x300);
  }
  for (unsigned w : {0x4073,0x20300073,0x200f,0x0000000b}) {
    auto d = rv(w,4,old);
    if (!old) CHECK(!d.has_imm && !d.has_target && !d.imm && d.rd == 255 && d.rs1 == 255 && d.rs2 == 255);
  }
  uint8_t stream[] = {1,0,0,0x80,1,0};
  HexRiscv64Decoded decoded[3]{};
  CHECK(hex_riscv64_decode_batch(stream,sizeof stream,pc,decoded,3) == (old ? 3u : 1u));
  std::printf("99 RVC=%u reserved=%u system=9 csr=192 unknown=4 batch-stop=1\n",checked,reserved);
}
using Bytes = std::vector<uint8_t>;
HexX86Decoded x86(const Bytes& b) {
  HexX86Decoded d{};
  CHECK(hex_x86_64_decode_one(b.data(),b.size(),pc,&d) == HEX_OK);
  CHECK(d.pc == pc);
  CHECK(hex_x86_64_insn_length(b.data(),b.size()) == d.length);
  return d;
}
void row100(bool old) {
  // Only legal destination memory forms accept LOCK; valid but unimplemented
  // instructions in a historical decoder are not interpreted as support.
  unsigned allowed = 0, denied = 0;
  for (unsigned op : {0x00,0x01,0x08,0x09,0x10,0x11,0x18,0x19,0x20,0x21,0x28,0x29,
                      0x30,0x31,0x38,0x39,0x80,0x81,0x83,0x86,0x87,0x89,0x8b,0xf6,
                      0xf7,0xfe,0xff,0x1ab,0x1b0,0x1b1,0x1b3,0x1ba,0x1bb,0x1c0,0x1c1,0x1c7,0x1af,0x1b6}) {
    for (unsigned group=0;group<8;++group) for (bool reg : {false,true}) {
      sample = (op << 8) | (group << 3) | (reg ? 0xc0 : 0);
      Bytes b;
      if (op >= 256) b.push_back(0xf);
      b.push_back(uint8_t(op)); b.push_back(uint8_t(sample)); b.resize(10);
      auto plain = x86(b);
      b.insert(b.begin(),0xf0);
      auto d = x86(b);
      if (!plain.valid) { CHECK(!d.valid); continue; }
      CHECK(plain.flags & HEX_X86_FLAG_HAS_MODRM);
      bool writable = op < 0x38 || op == 0x86 || op == 0x87 ||
          ((op == 0x80 || op == 0x81 || op == 0x83) && group != 7) ||
          ((op == 0xf6 || op == 0xf7) && (group == 2 || group == 3)) ||
          ((op == 0xfe || op == 0xff) && group <= 1) ||
          op == 0x1ab || op == 0x1b0 || op == 0x1b1 || op == 0x1b3 ||
          op == 0x1bb || op == 0x1c0 || op == 0x1c1 ||
          (op == 0x1ba && group >= 5) || (op == 0x1c7 && group == 1);
      bool lockable = writable && !reg;
      CHECK((d.valid != 0) == (old || lockable));
      CHECK(d.cap == HEX_X86_CAP_FALLBACK);
      if (d.valid) CHECK(d.length == plain.length+1 && !std::strcmp(d.mn,plain.mn));
      else CHECK(!d.length && (d.flags & HEX_X86_FLAG_INVALID));
      if (lockable) ++allowed; else ++denied;
    }
  }
  CHECK(allowed == 139 && denied == 271);
  CHECK(x86({0xf0,0x90}).valid == old);
  for (bool op16 : {false,true}) for (bool rexw : {false,true})
    for (unsigned op : {0x50,0x57,0x58,0x5f,0x68,0x6a,0xff}) {
      sample = op; Bytes b;
      if (op16) b.push_back(0x66);
      if (rexw) b.push_back(0x48);
      b.push_back(op);
      if (op == 0xff) b.push_back(0x30);
      unsigned width = op16 && (old || !rexw) ? 16 : 64;
      unsigned imm = op == 0x68 ? (width == 16 ? 2 : 4) : (op == 0x6a ? 1 : 0);
      unsigned length = b.size() + imm;
      b.resize(8,0);
      auto d = x86(b);
      CHECK(d.valid && d.op_size == width && d.imm_size == imm && d.length == length);
    }
  for (int v : {0,32767,32768,65535}) {
    auto d = x86({0xc2,uint8_t(v),uint8_t(v >> 8)});
    CHECK(d.valid && d.imm == (old && v >= 32768 ? v - 65536 : v));
  }
  CHECK(!std::strcmp(x86({0xf3,0x90}).mn,old ? "nop" : "pause"));
  CHECK(!std::strcmp(x86({0x90}).mn,"nop"));
  std::printf("100 LOCK permitted=%u rejected=%u stack=28 ret=4 nop/pause=2\n",allowed,denied);
}
void row101(bool b8base, bool b8src) {
  // Intel 64 SDM vol. 2A, CALL/Jcc/JMP tables (rel16 not supported in 64-bit mode).
  // Do not project this interpretation onto AMD's 16-bit near-branch variant.
  unsigned controls = 0;
  for (unsigned n=0; n<18; ++n) for (bool prefix : {false,true})
    for (int32_t offset : {0x12345, -0x12345}) {
      sample = n; Bytes b;
      if (prefix) b.push_back(0x66);
      if (n<16) { b.push_back(0x0f); b.push_back(0x80+n); }
      else b.push_back(n == 16 ? 0xe8 : 0xe9);
      unsigned op = b.size();
      for (unsigned shift=0;shift<32;shift+=8) b.push_back(uint8_t(uint32_t(offset)>>shift));
      auto d = x86(b);
      bool shortForm = prefix && b8src;
      int64_t disp = shortForm ? int16_t(offset) : offset;
      CHECK(d.valid && (d.flags & HEX_X86_FLAG_HAS_TARGET) && d.imm == disp);
      CHECK(d.imm_size == (shortForm ? 2 : 4) && d.length == op+d.imm_size);
      uint64_t target = pc+d.length+disp;
      CHECK(d.target == (shortForm ? (target & 65535) : target));
      CHECK(d.cap == (prefix && !b8base ? HEX_X86_CAP_FALLBACK : HEX_X86_CAP_DECOMP));
      b.resize(op+2);
      auto partial = x86(b);
      CHECK((partial.valid != 0) == shortForm);
      if (!shortForm) CHECK(!partial.length && (partial.flags & HEX_X86_FLAG_TRUNCATED));
      ++controls;
    }
  std::printf("101 branch controls=%u plus %u partials\n",controls,controls);
}
}  // namespace
int main(int argc, char** argv) {
  CHECK(argc == 2);
  std::string_view version(argv[1]);
  if (version=="b4base" || version=="b4src" || version=="live") {
    row99(version=="b4base"); row100(version=="b4base");
  }
  if (version=="b8base" || version=="b8src" || version=="live")
    row101(version=="b8base",version=="b8src");
}
