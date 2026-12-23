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
  return address >= lo && address < hi && !(address & 3u);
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
  for (uint32_t i = 0; i < count; i += mode ? 1u : 2u) {
    const uint32_t raw = words[i];
    if (!mode) {
      const uint64_t pointer = raw | (static_cast<uint64_t>(words[i + 1]) << 32);
      if (pointer_in_code(pointer, image_base, format, lo, hi)) offsets[n++] = i * 4u;
      continue;
    }
    if (mode >= 2u && raw <= UINT64_MAX - image_base) {
      const uint64_t address = image_base + raw;
      if (address >= lo && address < hi && !(address & 3u)) {
        offsets[n++] = i * 4u;
        continue;
      }
    }
    if (mode != 3u) {
      const uint64_t field = field_base + i * 4u;
      const int64_t delta = static_cast<int32_t>(raw);
      const uint64_t address = field + static_cast<uint64_t>(delta);
      if ((delta < 0 ? address <= field : address >= field) &&
          address >= lo && address < hi && !(address & 3u)) offsets[n++] = i * 4u;
    }
  }
  return static_cast<int32_t>(n);
}

// REG-DISCOVERY-RECORDS (tests/wasm-function-discovery.test.mjs). These
// variable-length metadata lists can cross an I/O window. The worker supplies
// a lookahead, the decoder reports the next unconsumed header. No borrowed
// pointer or partially validated method list may escape a call.
extern "C" HEX_WASM_EXPORT("hex_discovery_records")
int32_t hex_discovery_records(uint32_t* h, uint32_t bytes, uint32_t op,
                              uint64_t field, uint64_t image, uint64_t lo, uint64_t hi) {
  if (bytes<32 || bytes>2097152 || (reinterpret_cast<uintptr_t>(h)&7) ||
      !valid_span(h,bytes)) return -1;
  const uint32_t n=h[0], arg=h[1], aux=h[2];
  if (n>bytes-32 || n>UINT64_MAX-field) return -1;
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
  } else return -1;
  return static_cast<int32_t>(used);
}
