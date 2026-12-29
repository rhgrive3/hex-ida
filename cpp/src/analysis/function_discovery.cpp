#include "targets/arm64_decode.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

bool valid_span(const uint32_t* words, uint32_t bytes) {
  const auto addr = reinterpret_cast<uintptr_t>(words);
  if (!addr || (addr & 3u)) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto base = reinterpret_cast<uintptr_t>(arena->base());
  return addr >= base && bytes <= arena->used() && addr - base <= arena->used() - bytes;
#elif defined(__wasm__)
  return uint64_t(addr) + bytes <= uint64_t(__builtin_wasm_memory_size(0)) * 65536u;
#else
  (void)bytes;
  return true;
#endif
}

// REG-DISCOVERY-WINDOW (tests/wasm-function-discovery.test.mjs). The worker
// uses these kinds as *signatures*, not the full instruction decoder. In
// auto mode EXTR, ADC/SBC, AdvSIMD structure transfers and ERETAA/B have
// historically contributed OTHER. Changing that would, for example, make
// RET followed by LD1 a new LOAD leaf. Explicit WASM mode already used the
// full decoder for kinds. Neither mode uses ERET as a function return.
uint32_t discovery_kind(uint32_t w, bool full) {
  if (!full && ((w & 0x1f800000u) == 0x13800000u ||
                (w & 0x1fe0fc00u) == 0x1a000000u ||
                (w & 0xbe000000u) == 0x0c000000u ||
                (w & 0xfffffbffu) == 0xd69f0bffu)) {
    return HEX_ARM64_KIND_OTHER;
  }
  return hex_arm64_classify_word(w);
}

bool frame_pair(uint32_t w, bool load) {
  HexArm64MemAccess m{};
  return hex_arm64_memory_access(w, &m) && (load ? m.load : m.store) &&
         m.pair && m.base == 31u &&
         ((m.reg == 29u && m.reg2 == 30u) || (m.reg == 30u && m.reg2 == 29u));
}

// The low 16 bits are the word index, 16..23 are the classification.
// Flags are read by the classic worker. The second output word holds a
// signed PC-relative displacement for B, BL and conditional branches.
constexpr uint32_t kPrologue = 1u << 24;
constexpr uint32_t kTerminal = 1u << 25;
constexpr uint32_t kInteriorFrame = 1u << 26;
constexpr uint32_t kRestoredPair = 1u << 27;
constexpr uint32_t kRestoredFrame = 1u << 28;
constexpr uint32_t kRestoredSp = 1u << 29;
constexpr uint32_t kAfterTerminal = 1u << 30;
constexpr uint32_t kBitmapOnly = 1u << 31;

}  // namespace

// No resident state. A block can be retried in JS or followed by another
// request without losing an open window. Inputs and output are in scratch.
extern "C" HEX_WASM_EXPORT("hex_arm64_function_discovery")
int32_t hex_arm64_function_discovery(const uint32_t* words, uint32_t count,
                                     uint32_t flags, uint32_t* out, uint32_t cap) {
  if (count > 65536u || cap < count || flags > 3u ||
      !valid_span(words, count * 4u) || !valid_span(out, count * 8u)) return -1;
  const bool evidence = (flags & 1u) != 0;
  const bool full = (flags & 2u) != 0;
  uint32_t written = 0;
  // Preserve the closing word too. The longest open sequence is twelve
  // instructions after BR. At word 13 the caller must flush its signature.
  uint32_t keep = evidence ? 13u : 3u;
  uint32_t window_end = keep;
  bool previous_terminal = false;
  for (uint32_t i = 0; i < count; ++i) {
    const uint32_t w = words[i];
    const uint32_t kind = discovery_kind(w, full);
    const bool ret = kind == HEX_ARM64_KIND_RET && (w & 0xfffffbffu) != 0xd69f0bffu;
    const bool branch = kind == HEX_ARM64_KIND_BRANCH;
    const bool direct = branch && (w & 0xfc000000u) == 0x14000000u;
    const bool terminal = ret || branch || kind == HEX_ARM64_KIND_TRAP;
    // A bare BTI or BTI j may mark an interior jump landing pad.
    const bool prologue = hex_arm64_looks_like_prologue(w) &&
                          w != 0xd503241fu && w != 0xd503249fu;
    uint32_t header = i | (kind << 16);
    if (prologue) header |= kPrologue;
    if (terminal) header |= kTerminal;
    if (!evidence) {
      if (direct) header|=1u<<26;
      if ((w&0xfffffc1fu)==0xd61f0000u || (w&0xfffff81fu)==0xd61f081fu ||
          (w&0xfffff800u)==0xd71f0800u) header|=1u<<27;
      if (ret) header|=1u<<28;
    }
    uint64_t delta = 0;
    const bool target = hex_arm64_branch_imm26(w, 0, &delta) ||
                        hex_arm64_cond_branch_target(w, 0, &delta);
    if (evidence && i >= 3u) {
      if ((w >> 23) == 0x122u && (w & 1023u) == 1021u && frame_pair(words[i - 1], false)) {
        header |= kInteriorFrame;
      }
      if (direct) {
        const uint32_t prev = words[i - 1];
        if (frame_pair(prev, true)) header |= kRestoredPair | kRestoredFrame;
        else if (frame_pair(words[i - 2], true) || frame_pair(words[i - 3], true)) header |= kRestoredFrame;
        if ((prev >> 23) == 0x122u && (prev & 1023u) == 1023u) header |= kRestoredSp;
      }
    }

    // REG-DISCOVERY-WINDOW: a terminal at the last word opens a three-word
    // leaf in the next block. Its initial prefix above and the final three
    // words below preserve the worker's rolling FP/LR and thunk history.
    const bool interesting = terminal || target || (evidence && (prologue || (header & kInteriorFrame)));
    if (interesting || i < keep || i + 3u >= count) {
      // REG-DISCOVERY-BITMAP (wasm-function-discovery.test.mjs). An ordinary
      // branch, call or prologue outside a live thunk/trap window requires
      // only region-relative evidence. Never bypass the B .+4 seed, a tail
      // epilogue or a closing window record. For B; RET, the RET still
      // starts at a boundary even when its predecessor used the fast path.
      if (evidence && previous_terminal) header |= kAfterTerminal;
      if (evidence && i >= window_end && i + 3u < count &&
          (!terminal || (direct && delta != 4u && !(header & (kRestoredFrame | kRestoredSp))))) {
        header |= kBitmapOnly;
      }
      out[written * 2u] = header;
      out[written * 2u + 1u] = static_cast<uint32_t>(delta);
      ++written;
    }
    previous_terminal = terminal;
    uint32_t following = 0;
    if (terminal) {
      following = evidence ? 1u : 3u;
      if (evidence && branch && !direct) following = 13u;
      if (evidence && direct && delta == 4u) following = 9u;
    } else if (!evidence && kind == HEX_ARM64_KIND_CALL) {
      following = 1u;  // possible prologue after a noreturn call
    }
    if (i + 1u + following > keep) keep = i + 1u + following;
    if (evidence && (kind == HEX_ARM64_KIND_TRAP || following > 1u)) window_end = keep;
  }
  return static_cast<int32_t>(written);
}

namespace {

// REG-DISCOVERY-POINTERS (wasm-function-discovery.test.mjs): preserve the
// worker's unbounded address arithmetic. A base close to UINT64_MAX plus
// an offset must never wrap to a low code address. Zero is not a pointer.
// REG-DATA-XREF-TEXT (tests/macho-data-xref-text.test.mjs): only code has to
// be word aligned. A query for the one address 0x1017 is about a string.
bool pointer_in_code(uint64_t value, uint64_t base, uint32_t fmt,
                     uint64_t lo, uint64_t hi, uint64_t* resolved=nullptr) {
  if (!value) return false;
  const bool arm64e = fmt == 1 || fmt == 7 || fmt == 9 || fmt == 10 || fmt == 12;
  const bool auth = value >> 63;
  const bool bind = ((value >> 62) & 1u) != 0;
  bool relative;
  if (arm64e || auth) {
    if (bind || fmt == 2 || fmt == 6) return false;
    value &= auth ? 0xffffffffULL : 0x000007ffffffffffULL;
    relative = auth || (fmt != 1 && fmt != 10);
  } else {
    if (value >= base && value >= (1ULL << 48)) value &= 0x0000000fffffffffULL;
    relative = value < base;
  }
  if (!value || (relative && value > UINT64_MAX - base)) return false;
  const uint64_t address = relative ? base + value : value;
  if (resolved) *resolved=address;
  return address >= lo && address < hi && (hi - lo == 1u || !(address & 3u));
}

}  // namespace

// Return byte positions in source order. A field may provide both a signed
// relative reference and an image offset, but is visited exactly once.
// Modes: 0 pointer, 1 relative, 2 relative and image, 3 image only.
extern "C" HEX_WASM_EXPORT("hex_arm64_function_metadata")
int32_t hex_arm64_function_metadata(const uint32_t* words, uint32_t count,
                                   uint64_t field_base, uint64_t image_base,
                                   uint64_t lo, uint64_t hi, uint32_t mode,
                                   uint32_t format, uint32_t* offsets, uint32_t cap) {
  if (count > 65536u || cap < count || mode > 3u ||
      !valid_span(words, count * 4u) || !valid_span(offsets, count * 4u) ||
      lo >= hi || (!mode && (count & 1u)) || field_base > UINT64_MAX - count * 4u) return -1;
  uint32_t n = 0;
  const uint64_t align = hi - lo == 1u ? 0u : 3u;
  for (uint32_t i = 0; i < count; i += mode ? 1u : 2u) {
    const uint32_t raw = words[i];
    if (!mode) {
      const uint64_t pointer = raw | (static_cast<uint64_t>(words[i + 1]) << 32);
      if (pointer_in_code(pointer, image_base, format, lo, hi)) offsets[n++] = i * 4u;
      continue;
    }
    if (mode >= 2u && raw <= UINT64_MAX - image_base) {
      const uint64_t address = image_base + raw;
      if (address >= lo && address < hi && !(address & align)) {
        offsets[n++] = i * 4u;
        continue;
      }
    }
    if (mode != 3u) {
      const uint64_t field = field_base + i * 4u;
      const int64_t delta = static_cast<int32_t>(raw);
      const uint64_t address = field + static_cast<uint64_t>(delta);
      if ((delta < 0 ? address <= field : address >= field) &&
          address >= lo && address < hi && !(address & align)) offsets[n++] = i * 4u;
    }
  }
  return static_cast<int32_t>(n);
}

namespace {
// REG-DISCOVERY-EH (wasm-function-discovery): bounded DW_EH_PE fields.
// Keep sign and magnitude separate so a negative displacement at VA zero
// cannot wrap and become executable. ULEB may carry 70 bits when skipped.
struct DiscoveryCursor {
  const uint8_t* b;
  uint32_t p, end, width;
  uint64_t origin, text;
  uint32_t section_offset;
  struct Value { uint64_t magnitude=0; bool negative=false, large=false; };
  bool read(uint32_t n, uint64_t& x) {
    if (p>end || n>end-p || n>8) return false;
    x=0;
    for (uint32_t i=0;i<n;i++) x|=uint64_t(b[p++])<<(i*8);
    return true;
  }
  bool leb(Value& v, bool sign=false) {
    v={};
    for (uint32_t i=0;i<10 && p<end;i++) {
      const uint32_t c=b[p++];
      v.magnitude|=uint64_t(c&127)<<(7*i);
      if (c&128) continue;
      if (i==9) {
        if (sign && c!=0 && c!=127) return false;
        v.large=!sign && c>1;
      }
      if (sign && (c&64)) {
        if (i<9) v.magnitude|=UINT64_MAX<<(7*i+7);
        v.negative=true;
        v.magnitude=0-v.magnitude;
      }
      return true;
    }
    return false;
  }
  bool encoded(uint32_t enc, Value& v, bool skip=false) {
    v={};
    if (enc==255) return skip;
    const uint32_t app=enc&112, fmt=enc&15;
    if (app>80 || (!skip && ((enc&128) || app==48 || app==64))) return false;
    if (app==80) p+=uint32_t((0-(section_offset+p))&(width-1));
    const uint64_t pos=origin+p;
    if (fmt==1 || fmt==9) {
      if (!leb(v,fmt==9)) return false;
    } else {
      const uint32_t len=fmt==0 ? width : (fmt&7)>=2 && (fmt&7)<=4 ? 1u<<((fmt&7)-1) : 0;
      if (!len || !read(len,v.magnitude)) return false;
      if ((fmt>=10 || (!fmt && app)) && (v.magnitude>>(8*len-1))) {
        v.negative=true;
        v.magnitude=(0-v.magnitude)&(UINT64_MAX>>(64-8*len));
      }
    }
    if (skip || (app!=16 && app!=32)) return true;
    const uint64_t base=app==16 ? pos:text;
    if (v.negative) {
      if (v.magnitude<=base) { v.magnitude=base-v.magnitude; v.negative=false; }
    } else if (v.magnitude>UINT64_MAX-base) v.large=true;
    else v.magnitude+=base;
    return true;
  }
  // #5519: CIE v4 adds two bytes. A personality pointer can be
  // indirect because its encoding is used only to advance the cursor.
  int cie(uint32_t record_end) {
    if (p>=end) return -1;
    const uint32_t version=b[p++], start=p;
    while (p<end && b[p] && p-start<64) ++p;
    if (p>=end || b[p]) return -1;
    const uint32_t last=p++;
    if (version>=4) p+=2;
    Value v;
    if (!leb(v) || !leb(v,true)) return -1;
    if (version==1) ++p;
    else if (!leb(v)) return -1;
    int encoding=0;
    if (b[start]!='z') return encoding;
    if (!leb(v) || v.large || v.magnitude>record_end-p) return -1;
    if (end>p+v.magnitude) end=p+uint32_t(v.magnitude);
    for (uint32_t j=start+1;j<last;j++) {
      const auto ch=b[j];
      if (ch=='S' || ch=='B') continue;
      if (p>=end) return -1;
      const uint32_t enc=b[p++];
      if (ch=='R') encoding=int(enc);
      else if (ch=='P') { if (!encoded(enc,v,true)) return -1; }
      else if (ch!='L') return -1;
    }
    return encoding;
  }
};

// REG-ELF-A64-STARTUP (tests/binary/aarch64-plt-thunk-symbols.test.mjs).
// A stripped glibc PIE can have an FDE for main but none for call_weak_fn.
// Only request the two indirect reads identified by the actual entry and
// DT_INIT. Recheck the code and both addresses on the second, stateless call.
// Layout (bytes): entry[52], init[24], fini[20], then on reply helper[20],
// padding[4] and the loader's u64 fields from elf-aarch64-startup.js.
int32_t elf_startup(const uint8_t* b, uint32_t n, uint64_t entry, uint64_t init,
                    uint64_t fini, uint64_t helper, uint64_t* out, uint32_t cap) {
  if ((n != 96 && n != 200) || cap < 5) return -1;
  auto word = [b](uint32_t p) {
    return uint32_t(b[p]) | (uint32_t(b[p+1]) << 8) |
           (uint32_t(b[p+2]) << 16) | (uint32_t(b[p+3]) << 24);
  };
  auto data = [&](uint32_t p) { return word(p) | (uint64_t(word(p+4)) << 32); };
  auto code = [](uint64_t pc, uint32_t len) {
    return pc && !(pc & 3) && pc <= UINT64_MAX - len;
  };
  auto branch = [](uint32_t w, uint64_t pc, bool link) -> uint64_t {
    uint64_t target;
    if (bool(w >> 31) != link || !hex_arm64_branch_imm26(w, pc, &target) ||
        ((w & (1u << 25)) ? target > pc : target < pc)) return 0;
    return target;
  };
  // ADRP X0; LDR X0,[X0,#imm]. A W load, another base or a wrapped
  // displacement cannot identify the pointer passed in X0.
  auto slot = [](uint32_t adrp, uint32_t ldr, uint64_t pc) -> uint64_t {
    HexArm64PcRel page{};
    if (!hex_arm64_pc_rel_target(adrp, pc, &page) || !page.page || page.reg ||
        ((adrp & (1u << 23)) ? page.value > pc : page.value < (pc & ~4095ULL)) ||
        (ldr & 0xffc003ffu) != 0xf9400000u) return 0;
    const uint64_t offset = ((ldr >> 10) & 4095u) * 8u;
    return page.value <= UINT64_MAX - offset ? page.value + offset : 0;
  };
  auto landing = [](uint32_t w) { return w == 0xd503201f || w == 0xd503245f; };
  auto frame = [&](uint32_t p, uint32_t end) {
    return landing(word(p)) && word(p+4) == 0xa9bf7bfd && word(p+8) == 0x910003fd &&
           word(end-8) == 0xa8c17bfd && word(end-4) == 0xd65f03c0;
  };
  // REG-ELF-A64-STARTUP: an arbitrary ADRP/LDR or an intervening write
  // to X0 before BL must not rename the address held in the GOT.
  const bool start = code(entry,52) && landing(word(0)) &&
      word(4) == 0xd280001d && word(8) == 0xd280001e && word(12) == 0xaa0003e5 &&
      word(16) == 0xf94003e1 && word(20) == 0x910023e2 && word(24) == 0x910003e6 &&
      word(36) == 0xd2800003 && word(40) == 0xd2800004;
  const uint64_t got = start ? slot(word(28),word(32),entry+28) : 0;
  const uint64_t callee = code(init,24) && frame(52,76) ? branch(word(64),init+12,true) : 0;
  if (n == 96) {
    out[0] = got;
    out[1] = callee;
    return 2;
  }

  const uint64_t libc = data(120), abort_plt = data(128), gmon = data(136);
  const uint64_t main = data(168);
  const bool startup = got && libc && abort_plt && libc != abort_plt &&
      branch(word(44),entry+44,true) == libc && branch(word(48),entry+48,true) == abort_plt;
  // A symbol-bearing or duplicate relocation, a non-RELATIVE entry, or
  // an addend in the middle of a function provides no main identity.
  const bool have_main = startup && data(144) == got && data(152) == 1027 &&
      !data(160) && code(main,4) && main == data(176) && main != entry &&
      main != init && main != fini && main != callee;
  // The conditional must skip the tail B to the RET. The weak GLOB_DAT
  // and the PLT JUMP_SLOT must both refer to the same __gmon_start__.
  const bool weak = code(helper,20) && helper == callee && helper != init &&
      gmon && data(184) && data(192) == 1025 &&
      slot(word(96),word(100),helper) == data(184) && word(104) == 0xb4000040 &&
      branch(word(108),helper+12,false) == gmon && word(112) == 0xd65f03c0;
  out[0] = startup ? entry : 0;
  out[1] = have_main ? main : 0;
  out[2] = weak ? init : 0;
  out[3] = weak ? helper : 0;
  out[4] = weak && code(fini,20) && frame(76,96) ? fini : 0;
  return 5;
}
}  // namespace

// REG-DISCOVERY-RECORDS (tests/wasm-function-discovery.test.mjs). These
// variable-length metadata lists can cross an I/O window. The worker supplies
// a lookahead, the decoder reports the next unconsumed header. No borrowed
// pointer or partially validated method list may escape a call.
extern "C" HEX_WASM_EXPORT("hex_discovery_records")
int32_t hex_discovery_records(uint32_t* h, uint32_t bytes, uint32_t op,
                              uint64_t field, uint64_t image, uint64_t lo, uint64_t hi) {
  if (bytes<32 || bytes>(op==4 ? 8388608u:2097152u) || (reinterpret_cast<uintptr_t>(h)&7) ||
      !valid_span(h,bytes)) return -1;
  const uint32_t n=h[0], arg=h[1], aux=h[2];
  if (n>bytes-32 || ((op!=4 && op!=6 ? n:arg)>UINT64_MAX-field)) return -1;
  const uint32_t off=(32+n+7)&~7u;
  if (off>bytes) return -1;
  const auto* b=reinterpret_cast<const uint8_t*>(h+8);
  auto* out=reinterpret_cast<uint64_t*>(reinterpret_cast<uint8_t*>(h)+off);
  const uint32_t cap=(bytes-off)/8;
  uint32_t used=0;
  h[3]=h[4]=0;
  auto u16=[&](uint32_t p)->uint32_t { return b[p] | (uint32_t(b[p+1])<<8); };
  auto u32=[&](uint32_t p) { return u16(p) | (u16(p+2)<<16); };
  auto relative=[&](uint32_t p, uint64_t& addr) {
    const int64_t delta=static_cast<int32_t>(u32(p));
    addr=field+p+static_cast<uint64_t>(delta);
    return delta<0 ? addr<=field+p : addr>=field+p;
  };
  if (op==11) return elf_startup(b,n,field,image,lo,hi,out,cap);
  if (op==0) {
    if (lo>=hi || arg>n) return -1;
    uint32_t p=0;
    while (p<arg && p+8<=n) {
      const uint32_t raw=u32(p), stride=raw&0xfffc, count=u32(p+4);
      const bool rel=raw>>31;
      if (!count || count>8192 || stride!=(rel ? 12u:24u) || count>(n-p-8)/stride) {
        p+=4; continue;
      }
      const uint32_t start=used;
      bool valid=true;
      for (uint32_t i=0; i<count; ++i) {
        const uint32_t k=p+8+stride*i+(rel ? 8:16);
        uint64_t addr=0;
        if (rel) valid=relative(k,addr);
        else {
          const uint64_t v=u32(k) | (uint64_t(u32(k+4))<<32);
          valid=pointer_in_code(v,image,aux,lo,hi,&addr);
        }
        if (!valid || addr<lo || addr>=hi || (addr&3)) { valid=false; break; }
        if (used>=cap) return -2;
        out[used++]=addr;
      }
      // #8811: only a wholly valid list owns its payload.
      if (!valid) { used=start; p+=4; }
      else p+=8+count*stride;
    }
    h[3]=p;
  } else if (op==1) {
    // Swift relative fields. A zero delta is absent, not the field itself.
    if (lo>=hi || (arg!=4 && arg!=8 && arg!=12) || aux>arg-4) return -1;
    for (uint32_t p=aux; p+4<=n; p+=arg) {
      uint64_t addr;
      if (!u32(p) || !relative(p,addr) || addr<lo || addr>=hi || (addr&3)) continue;
      if (used>=cap) return -2;
      out[used++]=addr;
    }
  } else if (op==2) {
    // #5371: 4 KiB page plus at most 256 common encodings (8-bit index).
    // #8789: report skipped words separately for the shared work budget.
    if (arg<8 || arg>4096 || arg>n || aux>256 || aux>(n-arg)/4) return -1;
    const uint32_t kind=u32(0), start=u16(4), count=u16(6);
    h[3]=kind;
    if (kind!=2 && kind!=3) return 0;
    const uint32_t stride=kind==2 ? 8:4;
    for (uint32_t i=0; i<count; ++i) {
      const uint32_t p=start+i*stride;
      if (p+stride>arg) break;
      const uint32_t word=u32(p), idx=word>>24;
      uint32_t enc=0;
      if (kind==2) enc=u32(p+4);
      else if (idx<aux) enc=u32(arg+idx*4);
      else if (arg>=12 && idx-aux<u16(10)) {
        const uint32_t q=u16(8)+(idx-aux)*4;
        if (q+4<=arg) enc=u32(q);
      }
      if (enc&0x80000000u) { ++h[4]; continue; }
      if (used>=cap) return -2;
      out[used++]=kind==2 ? word : word&0xffffffu;
    }
  } else if (op==3) {
    // #8816: charge every pair, including duplicates and invalid addresses.
    // The worker can stop at either limit without copying a rejected prefix.
    for (uint32_t p=0; p+8<=n; p+=8) {
      if (used>=arg) { h[3]=1; break; }
      if (h[4]>=aux) { h[3]=2; break; }
      ++h[4];
      const uint32_t fn=u32(p), table=u32(p+4);
      if (!table || table>UINT64_MAX-image || fn>UINT64_MAX-image) continue;
      if (used>=cap) return -2;
      out[used++]=(uint64_t(table)<<32)|fn;
    }
  } else if (op==4) {
    // #8798 / #8811: a selector, type and implementation must all
    // belong to their own authority ranges. Publish whole lists only.
    if (n<24 || arg>n-24 || aux>200000) return -1;
    const uint32_t flags=u32(arg), stop=u32(arg+4);
    const uint32_t width=(flags&1) ? 4:8, align=(flags&2) ? 4:(flags&4) ? 2:1;
    uint32_t ranges[5]={arg+24};
    for (uint32_t i=0;i<4;i++) {
      const uint32_t count=u32(arg+8+4*i);
      if (count>(n-ranges[i])/16) return -1;
      ranges[i+1]=ranges[i]+count*16;
    }
    auto wide=[&](uint32_t x) { return uint64_t(u32(x)) | (uint64_t(u32(x+4))<<32); };
    auto inside=[&](uint32_t k,uint64_t x) {
      uint32_t l=ranges[k],r=ranges[k+1];
      while (l<r) {
        const uint32_t mid=l+((r-l)/32)*16;
        if (wide(mid)<=x) l=mid+16; else r=mid;
      }
      return l>ranges[k] && x<=wide(l-8);
    };
    auto pointer=[&](uint32_t q,uint64_t& x) {
      uint64_t v=width==4 ? u32(q):wide(q);
      if (!v) return false;
      const bool high=v>=(1ull<<48);
      if ((flags&8) && high) {
        if (v&(1ull<<62)) return false;
        if (v>>63) { x=image+(v&0xffffffffu); return x>=image; }
        v&=0x7ffffffffffull;
        if (!v) return false;
      } else if (high && v>=image) {
        const bool auth=v>>63;
        v&=0xfffffffffull;
        if (!v || (auth && v<image)) return false;
      }
      x=v<image ? image+v:v;
      return x>=image;
    };
    uint32_t p=0;
    while (p<stop && p+8<=arg) {
      if (h[4]>=aux) { h[3]=UINT32_MAX; return int32_t(used); }
      ++h[4];
      const uint32_t raw=u32(p), stride=raw&0xfffc, count=u32(p+4);
      const bool rel=raw>>31;
      if (!count || count>20000 || stride<(rel ? 12:3*width) || stride>256 ||
          count>(arg-p-8)/stride) { p+=4; continue; }
      const uint32_t first=used;
      for (uint32_t i=0;i<count;i++) {
        if (h[4]>=aux) { h[3]=UINT32_MAX; return int32_t(first); }
        ++h[4];
        const uint32_t q=p+8+i*stride;
        uint64_t name,type,imp;
        if (rel) {
          if (!relative(q,name) || !relative(q+4,type) || !relative(q+8,imp)) break;
        } else if (!pointer(q,name) || !pointer(q+width,type) || !pointer(q+2*width,imp)) break;
        if (align==2) imp&=~uint64_t(1);
        if (!inside(rel && !(raw&0x40000000u) ? 1:0,name) ||
            !inside(2,type) || !inside(3,imp) || (imp&(align-1))) break;
        if (used>=cap) return -2;
        out[used++]=imp;
      }
      if (used-first==count) p+=8+count*stride;
      else { used=first; p+=4; }
    }
    h[3]=p;
  } else if (op==5) {
    // Frame index. Lookahead covers the maximum CIE augmentation prefix
    // (64 encodings of up to 10 bytes plus alignment and length fields).
    if (arg>n || hi>16777216 || (aux!=4 && aux!=8) || lo<n || lo>16777216) return -1;
    uint32_t p=0;
    while (p<arg && p+4<=n) {
      const uint32_t start=p;
      uint64_t len=u32(p); p+=4;
      if (!len) continue;
      const bool wide=len==UINT32_MAX;
      if (wide) {
        if (p+8>n) { p=uint32_t(lo); break; }
        len=u32(p)|(uint64_t(u32(p+4))<<32); p+=8;
      }
      const uint32_t width=wide ? 8:4;
      if (len<width || len>lo-p || p+width>n) { p=uint32_t(lo); break; }
      const uint32_t end=p+uint32_t(len), q=p+width;
      const uint64_t id=u32(p)|(wide ? uint64_t(u32(p+4))<<32:0);
      if (cap-used<2) return -2;
      if (!id) {
        DiscoveryCursor c{b,q,end<n ? end:n,aux,field,image,uint32_t(hi)};
        // A large z-augmentation may contain padding outside this window.
        const int enc=c.cie(end);
        if (enc>=0) { out[used++]=uint64_t(start)<<32; out[used++]=uint32_t(enc); }
      } else if (id<=uint64_t(p)+hi && id<=UINT32_MAX) {
        out[used++]=(uint64_t(q)<<32)|(end-q);
        out[used++]=(uint64_t(p)<<32)|id;
      }
      p=end;
    }
    h[3]=p;
  } else if (op==6) {
    // Each FDE needs only two encoded fields, at most 7+10+10 bytes.
    if (n%40 || (aux!=4 && aux!=8)) return -1;
    for (uint32_t j=0;j<n;j+=40) {
      const uint32_t pos=u32(j), enc=b[j+4], len=b[j+5];
      if (len>32 || pos>UINT64_MAX-field || len>UINT64_MAX-field-pos) return -1;
      DiscoveryCursor c{b+j+8,0,len,aux,field+pos,image,pos};
      DiscoveryCursor::Value start,span;
      if (!c.encoded(enc,start) || start.negative || start.large ||
          !c.encoded(enc&15,span) || span.negative || span.large || !span.magnitude ||
          span.magnitude>UINT64_MAX-start.magnitude) continue;
      if (cap-used<2) return -2;
      out[used++]=start.magnitude;
      out[used++]=start.magnitude+span.magnitude;
    }
  } else if (op==7 || op==8) {
    if (aux!=4 && aux!=8) return -1;
    DiscoveryCursor c{b,0,n,aux,field,image,uint32_t(hi)};
    DiscoveryCursor::Value v;
    if (op==7) {
      if (!n) return 0;
      const uint32_t enc=b[c.p++];
      uint64_t base=0;
      if (enc!=255) {
        if (!c.encoded(enc,v) || v.negative || v.large) return 0;
        base=v.magnitude;
      }
      if (c.p>=n || (b[c.p++]!=255 && !c.leb(v)) || c.p>=n) return 0;
      const uint32_t format=b[c.p++]&15;
      if (!c.leb(v) || v.large || v.magnitude>16777216) return 0;
      if (cap<2) return -2;
      h[3]=c.p; h[4]=format|(enc!=255 ? 16:0);
      out[used++]=base; out[used++]=v.magnitude;
    } else {
      if (arg>15 || lo>2000000 || hi>n) return -1;
      while (c.p<hi) {
        if (++h[4]>=lo) { h[3]=UINT32_MAX; return int32_t(used); }
        if (!c.encoded(arg,v) || !c.encoded(arg,v) || !c.encoded(arg,v)) {
          h[3]=UINT32_MAX; return int32_t(used);
        }
        const auto landing=v;
        if (!c.leb(v)) { h[3]=UINT32_MAX; return int32_t(used); }
        if (!landing.magnitude && !landing.large) continue;
        if (used>=cap) return -2;
        // An invalid nonzero landing still consumes one expansion step.
        out[used++]=landing.negative || landing.large ? 0:landing.magnitude;
      }
      h[3]=c.p;
    }
  } else if (op==9) {
    if (n<20 || lo>=hi) return -1;
    const uint32_t flags=u32(0),kind=flags&31,init=(flags>>16)&3;
    if (kind<16 || kind>18) return 0;
    uint64_t target;
    if (u32(12) && relative(12,target) && target>=lo && target<hi && !(target&3)) {
      if (!cap) return -2;
      out[used++]=target;
    }
    if (!(flags&128) && init!=3) {
      h[3]=kind==16 ? 44+((flags>>29)&1)*4:28;
      h[4]=init|(kind==16 ? ((flags>>28)&12):0);
    }
  } else if (op==10) {
    for (uint32_t p=0;p+4<=n;p+=4) {
      uint64_t target;
      if (!u32(p) || !relative(p,target)) continue;
      if (used>=cap) return -2;
      out[used++]=target;
    }
  } else return -1;
  return static_cast<int32_t>(used);
}

namespace stream {
using U = uint32_t;
using V = uint64_t;

// REG-DISCOVERY-WINDOW (wasm-function-discovery.test.mjs): a thunk, a
// descriptor or a restored FP/LR pair can straddle any page. The cursor is
// request-local and contains no addresses into scratch. Validate every
// externally supplied count before using it, even on a final empty page.
struct Pattern {
  U active, length, width, run, last;
  U kinds[12], signature[12];
};
struct State {
  U prev, second, third, terminal, trap, leaf, ntrap, nudf, groups;
  Pattern indirect, direct;
  U traps[4097], udf[257];
};
static_assert(sizeof(State) <= 18432);
enum Event : U {
  Prologue=1, Frame=2, Terminal=4, Indirect=8, Trap=16, Dense=32,
  Thunk=64, Repeat=128, DirectRepeat=256, Call=512, Conditional=1024,
  Branch=2048, Pair=4096, Restore=8192, Sp=16384,
  Address=32768, Stride=65536, Period=131072
};

struct Sink {
  U *out, cap, used;
  bool failed;
  void write(U a,U b,U c) {
    if (used+3>cap) { failed=true; return; }
    out[used++]=a; out[used++]=b; out[used++]=c;
  }
  void pattern(Pattern& p,U pos,U kind,bool hit,bool direct) {
    const U limit=direct?8:12, minimum=direct?5:3;
    if (p.active && p.length<limit) {
      p.kinds[p.length++]=kind;
      if (!hit) return;
      bool ok=true;
      if (direct) {
        ok=p.length>=2 && kind==HEX_ARM64_KIND_BRANCH;
        for (U j=0;j+1<p.length;++j) {
          U k=p.kinds[j];
          if (k==HEX_ARM64_KIND_BRANCH || k==HEX_ARM64_KIND_CONDBR || k==HEX_ARM64_KIND_CALL ||
              k==HEX_ARM64_KIND_INDCALL || k==HEX_ARM64_KIND_RET) ok=false;
        }
      }
      bool same=ok && p.length==p.width;
      for (U j=0;j<p.length;++j) {
        if (p.kinds[j]!=p.signature[j]) same=false;
        p.signature[j]=p.kinds[j];
      }
      p.width=ok?p.length:0;
      p.run=!ok?0:same?p.run+1:direct?2:1;
      if (p.run>=minimum) {
        U end=(direct?pos:p.last)+4;
        for (U j=0;j<(p.run==minimum?minimum:1);++j)
          write(direct?DirectRepeat:Repeat,end-j*4*p.width,0);
      }
    } else {
      if (!hit && !p.active) return;
      p.run=p.width=0;
    }
    p.length=0; p.last=pos; p.active=hit;
  }
  void flushUdf(State& s,U pos) {
    const U n=s.nudf;
    s.nudf=0;
    if (n<8 || n>256 || n%4 || s.groups>=1024) return;
    V seen=0;
    for (U i=0;i<n;i+=4) {
      U x=s.udf[i];
      if (!x || x>64) return;
      seen|=V(1)<<(x-1);
    }
    if (__builtin_popcountll(seen)<=3) {
      ++s.groups;
      write(Period,pos-n*4,(n/4)<<8|4);
    }
  }
  void flushTraps(State& s,U pos) {
    const U n=s.ntrap;
    s.ntrap=0;
    if (n<12 || n>4096 || s.groups>=1024) return;
    const U start=pos-4*n, width=s.traps[0];
    if (width>=12 && width<=128 && !(width&3)) {
      U step=width/4,count=0;
      for (U i=0;i<n;i+=step) {
        U v=s.traps[i];
        if (!v || v>256 || (v&3)) { count=0; break; }
        ++count;
      }
      if (count>=4) write(Stride,start,count<<8|step);
    }
    // Preserve first occurrence order and the shared endpoint between
    // successive periods. Chains are built backwards in bounded storage.
    uint16_t heads[8192]{}, next[4096];
    for (U i=n;i--;) {
      U slot=(s.traps[i]*2654435761u)>>19;
      while (heads[slot] && s.traps[heads[slot]-1]!=s.traps[i]) slot=(slot+1)&8191;
      next[i]=heads[slot]; heads[slot]=i+1;
    }
    for (U i=0;i<n && s.groups<1024;++i) {
      U slot=(s.traps[i]*2654435761u)>>19;
      while (s.traps[heads[slot]-1]!=s.traps[i]) slot=(slot+1)&8191;
      if (heads[slot]!=i+1) continue;
      U j=i;
      while (next[j] && s.groups<1024) {
        U k=next[j]-1, gap=k-j;
        if (gap>=3 && gap<=16) {
          U count=2;
          while (next[k]==k+gap+1) { k+=gap; ++count; }
          if (count>=4) {
            write(Period,start+4*j,count<<8|gap);
            ++s.groups;
          }
        }
        j=k;
      }
    }
  }
};
bool br(U w) {
  return (w&0xfffffc1fu)==0xd61f0000u || (w&0xfffff81fu)==0xd61f081fu ||
         (w&0xfffff800u)==0xd71f0800u;
}
} // namespace stream

extern "C" HEX_WASM_EXPORT("hex_function_stream")
int32_t hex_function_stream(uint32_t* data,uint32_t bytes,uint32_t count,uint32_t start,
                            uint32_t size,uint64_t base,uint32_t full,uint32_t finish) {
  using namespace stream;
  if (count>32768 || start>size || (start&3) || count>(size-start)/4 ||
      bytes>4194304 || bytes<18432+8*count || (bytes&3) || !valid_span(data,bytes) ||
      full>1 || finish>1 || base>UINT64_MAX-size) return -1;
  State& s=*reinterpret_cast<State*>(data);
  if (s.ntrap>4097 || s.nudf>257 || s.groups>1024 || s.direct.length>8 || s.indirect.length>12 ||
      s.ntrap>start/4 || s.nudf>start/4) return -1;
  auto* words=data+4608;
  Sink sink{words+2*count,bytes/4-4608-2*count,0,false};
  for (U i=0;i<count && !sink.failed;++i) {
    const U pos=start+i*4,w=words[i],kind=discovery_kind(w,full);
    const bool relocated=words[count+i]!=0, indirect=br(w);
    const bool direct=!relocated && (w&0xfc000000u)==0x14000000u;
    const bool ret=kind==HEX_ARM64_KIND_RET && (w&0xfffffbffu)!=0xd69f0bffu;
    const bool trap=kind==HEX_ARM64_KIND_TRAP;
    U bits=0,dest=0;
    if (hex_arm64_looks_like_prologue(w) && w!=0xd503241fu && w!=0xd503249fu) bits|=Prologue;
    if (pos && (w>>23)==0x122 && (w&1023)==1021 && frame_pair(s.prev,false)) bits|=Frame;
    if (!pos || s.terminal) bits|=Terminal;
    if (pos && br(s.prev)) bits|=Indirect;
    if (s.trap) bits|=Trap;
    V target=0;
    const bool imm=!relocated && hex_arm64_branch_imm26(w,pos,&target);
    if ((imm || hex_arm64_cond_branch_target(w,pos,&target)) && target<size) {
      dest=U(target);
      bits|=!imm?Conditional:direct?Branch:Call;
      if (direct && pos) {
        if (frame_pair(s.prev,true)) bits|=Pair|Restore;
        else if ((pos>=8 && frame_pair(s.second,true)) || (pos>=12 && frame_pair(s.third,true))) bits|=Restore;
        if ((s.prev>>23)==0x122 && (s.prev&1023)==1023) bits|=Sp;
      }
    }
    if (bits) sink.write(bits,pos,dest);
    if (ret && pos>=8) {
      if (discovery_kind(s.second,full)==HEX_ARM64_KIND_ADRP &&
          discovery_kind(s.prev,full)==HEX_ARM64_KIND_ARITH) {
        if (!(s.second&31) && !(s.prev&1023)) {
          if (pos>=20 && s.leaf==pos-12) {
            sink.write(Dense,pos-20,0);
            sink.write(Dense,pos-8,0);
          }
          s.leaf=pos;
        } else s.leaf=0;
      }
      HexArm64PcRel rel{};
      HexArm64PairedOffset off{};
      if (hex_arm64_pc_rel_target(s.second,base+pos-8,&rel) &&
          hex_arm64_paired_offset(s.prev,&off) && !off.load && rel.reg==off.rn) {
        const V address=rel.value+off.imm;
        sink.write(Address|(address<rel.value),pos-8,U(address));
        sink.write(0,U(address>>32),0);
      }
    }
    if (indirect && pos>=8 && pos+4<size) {
      HexArm64MemAccess a{},b{};
      if (hex_arm64_memory_access(s.prev,&b) && b.load && b.reg==((w>>5)&31)) {
        const U reg=s.second&31;
        if ((hex_arm64_memory_access(s.second,&a) && a.load && !a.base && a.mode==HEX_ARM64_MEM_MODE_PRE && b.base==a.reg) ||
            (pos>=12 && discovery_kind(s.second,full)==HEX_ARM64_KIND_LOGIC && reg==((s.second>>5)&31) &&
             b.base==reg && hex_arm64_memory_access(s.third,&a) && a.load && a.reg==reg))
          sink.write(Thunk,pos+4,0);
      }
    }
    sink.pattern(s.direct,pos,kind,direct && target==V(pos)+4,true);
    if (w && w<65536) { if (s.nudf<257) s.udf[s.nudf++]=w; }
    else if (s.nudf) sink.flushUdf(s,pos);
    if (trap) { if (s.ntrap<4097) s.traps[s.ntrap++]=w; }
    else if (s.ntrap) sink.flushTraps(s,pos);
    sink.pattern(s.indirect,pos,kind,indirect,false);
    s.trap=trap; s.terminal=ret || kind==HEX_ARM64_KIND_BRANCH || trap;
    s.third=s.second; s.second=s.prev; s.prev=w;
  }
  if (finish) {
    sink.flushUdf(s,start+count*4);
    sink.flushTraps(s,start+count*4);
  }
  return sink.failed?-1:int32_t(sink.used);
}

namespace stream {
// Three-word leaf signatures used by guessFunctions. Unknown trailing
// words have kind 255. Targets admitted earlier in this same page must
// participate immediately in the branch-to-known rule.
enum Kind:U {
  adrp=HEX_ARM64_KIND_ADRP, imm=HEX_ARM64_KIND_MOVIMM, mov=HEX_ARM64_KIND_MOVREG,
  alu=HEX_ARM64_KIND_ARITH, load=HEX_ARM64_KIND_LOAD, store=HEX_ARM64_KIND_STORE,
  cmp=HEX_ARM64_KIND_CMP, cond=HEX_ARM64_KIND_CONDBR, branch=HEX_ARM64_KIND_BRANCH,
  ret=HEX_ARM64_KIND_RET, logic=HEX_ARM64_KIND_LOGIC, trap=HEX_ARM64_KIND_TRAP,
  csel=HEX_ARM64_KIND_CSEL
};
bool window(U* data,U i,U mode,U cohort,U falls) {
  auto* r=data+8*i;
  U f=r[0],w=r[1],x=r[2],y=r[3],k=r[4]&255,b=(r[4]>>8)&255,c=(r[4]>>16)&255;
  const U rd=w&31,rn=(w>>5)&31,rm=(w>>16)&31,dx=x&31,nx=(x>>5)&31,dy=y&31,ny=(y>>5)&31;
  if (mode==6) return !(cohort>=1000 && falls>=1000 && V(falls)*50>=cohort && (f&16) && !(f&32));
  if (f&1) return false;
  if (mode==4) return !(f&2);
  if (mode==5) return k==branch && !(f&34) && (f&64);
  if (mode==2) return !(f&2) && (k==adrp || k==alu || k==store);
  HexArm64MemAccess a{},m{},z{};
  const bool mem=(k==load || k==store) && hex_arm64_memory_access(w,&a);
  if (mode==0) {
    if (k==HEX_ARM64_KIND_SHIFT && rd==8 && rn==0 && b==adrp && dx==9 && c==alu && dy==9 && ny==9) return true;
    if (f&2) return false;
    return k==load || k==adrp || k==ret || k==logic || k==HEX_ARM64_KIND_FCONV ||
      k==HEX_ARM64_KIND_FARITH || k==HEX_ARM64_KIND_SIMD ||
      (k==mov && (b==adrp || b==imm || (b==store && c==load))) ||
      (k==imm && (b==branch || b==ret || (b==imm && c==branch) || (b==store && c==ret))) ||
      (k==branch && b==store) || (k==alu && (b==cmp || b==imm)) ||
      (k==store && (b==store || (b==imm && c==store) || (b==ret &&
        ((mem && a.store && !a.pair && !a.base && a.reg==2) || c==load || c==alu || c==mov || c==imm)))) ||
      (k==cond && (b==alu || b==store || b==load || b==cond)) ||
      (k==cmp && ((b==csel && c==ret) || (b==cond && c==adrp))) ||
      (k==trap && b==trap && c==trap);
  }
  if (mem && a.load && a.reg==1 && a.base==1 && b==alu && !dx && !nx && c==imm && dy==2) return true;
  if (mode==3 && k==adrp && rd==1 && b==alu && dx==1 && nx==1 && c==alu && dy==2 && ny==1) return true;
  if (f&2) return false;
  const bool mem1=(b==load || b==store) && hex_arm64_memory_access(x,&m);
  const bool mem2=(c==load || c==store) && hex_arm64_memory_access(y,&z);
  if (mode==1) {
    return (k==load && mem && a.load && a.pair && !a.base && b==load && mem1 && m.load &&
             m.base==a.reg2 && c==mov && !dy && ((y>>16)&31)==a.reg2) ||
           (k==adrp && b==load && c==load && mem1 && mem2 && m.load && m.base==rd && m.reg==rd &&
             z.load && (!z.indexed || z.reg!=z.base)) ||
           (k==branch && (w&0xfc000000)==0x14000000 && (b==store || b==adrp || b==alu || b==ret || b==cmp || b==mov));
  }
  auto known=[&](U slot) {
    if (f&(4u<<slot)) return true;
    U lo=0,hi=i,dest=r[6+slot];
    while (lo<hi) {
      U mid=(lo+hi)/2;
      if (data[8*mid+5]<dest) lo=mid+1;
      else hi=mid;
    }
    return lo<i && data[8*lo+5]==dest && (data[8*lo]&128);
  };
  switch (k) {
    case ret: return true;
    case adrp:
      if (b==adrp) return true;
      if (b==load) return c==branch || c==ret || c==load || c==adrp || c==alu || c==cmp ||
        (c==store && mem1 && mem2 && m.load && m.base==rd && m.reg==rd && z.store && !z.base && z.indexed);
      if (b==store) return mem1 && m.base==rd;
      return b==alu && dx==rd && nx==rd &&
        ((c==load && mem2 && z.base==rd) || c==imm || c==ret || (c==branch && known(1)));
    case alu: return (!rd && !rn) || b==cmp || (b==load && c==cmp) || (b==branch && known(0));
    case load: return (mem && a.load && !a.base && !a.reg) || (b==logic && c==ret) ||
      (b==cmp && c==csel) || (b==branch && (c==alu || known(0))) || ((b==load || b==mov) && c==branch && known(1));
    case mov: return ((b==mov || b==load) && c==adrp) || (b==branch && known(0)) ||
      (rd==1 && rn==31 && rm==2 && b==alu && !dx && !nx && c==branch && (y&0xfc000000)==0x14000000);
    case cond: return b==store && c==store;
    case imm: return b==ret || (b==branch && (c==store || c==mov)) ||
      (b==imm && c==branch && ((rd>=2 && rd<=7) || (dx>=2 && dx<=7)));
    default: return false;
  }
}

// REG-STAGE1-OWNERS (tests/wasm-parallel-stage1.test.mjs). A backward
// edge across a function boundary is not a loop, even with an unaligned
// boundary or with source/target in different scan blocks. The wire has
// chunk start / previous range, sorted function offsets, then four words
// per edge (source, target, range start, range end). Range ends round up
// relative to the chunk, but membership uses the original byte offset.
int32_t loop_owners(U* p,U bytes,U n,U functions,U end) {
  if (!n || n>65536 || functions>262146 || bytes!=4*(2+functions+4*n) ||
      !valid_span(p,bytes) || p[0]>=end) return -1;
  const U start=p[0];
  U previous=p[1];
  const U* starts=p+2;
  for (U i=0;i<functions;++i) {
    if (starts[i]<start || starts[i]>=end || (i && starts[i]<starts[i-1])) return -1;
  }
  auto align=[start,end](U value) {
    const U pad=(start-value)&3u;
    return pad>end-value ? end : value+pad;
  };
  U* rows=p+2+functions;
  U bucket=0, used=0, last=0;
  for (U i=0;i<n;++i) {
    const U source=rows[4*i], target=rows[4*i+1];
    if (source<start || source>=end || (i && source<=last) ||
        ((source-start)&3u) || target<start) return -1;
    last=source;
    U lo=UINT32_MAX, hi=0;
    if (target<end) {
      if (target>source || ((target-start)&3u)) return -1;
      while (bucket<functions && starts[bucket]<=source) ++bucket;
      const U owner=bucket ? starts[bucket-1] : start;
      if (target<owner) continue;
      lo=align(owner);
      if (previous!=lo) {
        hi=bucket<functions ? align(starts[bucket]) : end;
        previous=lo;
      }
    }
    U* out=rows+4*used++;
    out[0]=source; out[1]=target; out[2]=lo; out[3]=hi;
  }
  p[0]=used;
  return 0;
}

// REG-DISCOVERY-EVENTS (tests/wasm-function-discovery.test.mjs). A RET at
// the end of a block opens a window *after* it, even with one-word blocks.
// Keep one already consumed predecessor and defer the last two new events
// until their lookahead arrives. Each input row is offset/header/word/delta/
// relocation+noreturn bits, padded to nine words for the compacted result.
// Only the caller owns the carry, so aborts cannot leak a partial window.
int32_t discovery_events(U* p, U bytes, U n, U extent, U flags) {
  if (!n || n>65539 || bytes!=4+36*n || !valid_span(p,bytes) ||
      extent<4 || p[0]>extent || flags>3) return -1;
  const U first=flags&1u, end=(flags&2u) ? n : (n>2 ? n-2 : 0);
  U* rows=p+1;
  for (U i=0;i<n;++i) {
    const U* r=rows+i*9;
    if ((r[0]&3) || r[0]>extent-4 || (i && r[0]<=r[-9]) ||
        (r[1]>>29) || r[4]>3) return -1;
  }
  constexpr U direct=1u<<26, indirect=1u<<27, is_ret=1u<<28;
  auto target=[limit=p[0]](const U* r) {
    const int64_t t=int64_t(r[0])+static_cast<int32_t>(r[3]);
    return t>=0 && t<limit ? U(t) : UINT32_MAX;
  };
  U prior=first ? rows[1] : 0, attrs=first ? rows[4] : 0;
  U count=0;
  for (U i=first;i<end;++i) {
    const U* r=rows+i*9;
    const U h=r[1], kind=(h>>16)&255, prev=(prior>>16)&255;
    const bool relocated=(r[4]&1)!=0, prologue=(h&kPrologue)!=0;
    // The three low bits select the post-RET/BR/B/TRAP queue. Higher
    // bits are fallthrough, prologue, noreturn, conditional, B and BL.
    U actions=(prior&is_ret) ? 1u : prev==branch && (prior&indirect) && !(prior&direct) ? 2u :
              prev==branch && (prior&direct) ? 3u : prev==trap ? 4u : 0u;
    if ((prior&indirect) && !prologue && !(h&(direct|is_ret))) actions|=8;
    if (prologue && (prior&kTerminal)) actions|=16;
    if (prologue && prev==HEX_ARM64_KIND_CALL && (attrs&3)==2) actions|=32;
    const U dest=target(r);
    if (dest!=UINT32_MAX) {
      if (kind==cond) actions|=64;
      if (!relocated && (h&direct)) actions|=128;
      if (!relocated && kind==HEX_ARM64_KIND_CALL) actions|=256;
    }
    prior=h;
    attrs=r[4];
    if (!actions) continue;
    U result[9]={actions,r[0],dest,r[2],0,0,kind,UINT32_MAX,UINT32_MAX};
    for (U j=1;j<=2;++j) {
      const U* q=i+j<n ? r+9*j : nullptr;
      if (!q || q[0]-r[0]!=4*j) {
        result[6]|=255u<<(8*j);
        continue;
      }
      result[3+j]=q[2];
      result[6]|=((q[1]>>16)&255)<<(8*j);
      if ((q[1]&direct) && !(q[4]&1)) result[6+j]=target(q);
    }
    for (U j=0;j<9;++j) rows[count*9+j]=result[j];
    ++count;
  }
  p[0]=count;
  return 0;
}

// REG-DISCOVERY-CHAIN (tests/wasm-function-discovery.test.mjs). The rows
// are strictly increasing byte offsets paired with kind:8 and evidence:8.
// Each pass over the old forward scan could only discover a predecessor
// of a start known before the pass (the successor is to its right). Hence
// the pass number is 1 for a seed's predecessor, or successor depth + 1.
// A reverse walk followed by a depth histogram preserves the precise
// (pass number, address) cutoff even for multiple runs sharing a cap.
int32_t branch_runs(U* p, U bytes, U n, U remaining) {
  // Each candidate already cost two of the worker's 800k auxiliary slots.
  if (!n || n > 400000 || bytes != n * 12 || !valid_span(p, bytes) ||
      !remaining || remaining > 400000) return -1;
  U* counts = p + 2*n;
  for (U i = 0; i < n; ++i) {
    if ((i && p[2*i-2] >= p[2*i]) || (p[2*i+1] & ~0xff63u)) return -1;
    counts[i] = 0;
  }
  U depth = 0;
  for (U i = n; i-- > 0;) {
    const U offset = p[2*i], flags = p[2*i+1];
    if ((flags >> 8) != branch || (flags & 35u)) depth = 0;
    else if (flags & 64u) depth = 1;
    else if (depth && p[2*i+2] - offset == 4) ++depth;
    else depth = 0;
    if (depth) ++counts[depth-1];
    p[2*i+1] = depth;
  }
  U cut = 1;
  while (cut <= n && counts[cut-1] < remaining) remaining -= counts[cut++ - 1];
  for (U i = 0; i < n; ++i) {
    const U wave = p[2*i+1];
    const bool tie = wave == cut && remaining;
    p[i] = (wave && wave < cut) || tie;
    if (tie) --remaining;
  }
  return 0;
}
} // namespace stream

extern "C" HEX_WASM_EXPORT("hex_function_windows")
int32_t hex_function_windows(uint32_t* p,uint32_t bytes,uint32_t n,uint32_t mode,uint32_t cohort,uint32_t falls) {
  if (mode==9) return stream::loop_owners(p,bytes,n,cohort,falls);
  if (mode==8) return stream::discovery_events(p,bytes,n,cohort,falls);
  if (mode==7) return stream::branch_runs(p,bytes,n,cohort);
  if (!n || n>32768 || bytes!=n*32 || !valid_span(p,bytes) || mode>6) return -1;
  for (uint32_t i=0;i<n;++i) {
    if (p[8*i]&~127u) return -1;
    if (stream::window(p,i,mode,cohort,falls)) p[8*i]|=128;
  }
  for (uint32_t i=0;i<n;++i) p[i]=p[8*i]>>7;
  return 0;
}
