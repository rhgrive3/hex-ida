#include "hex_abi.hpp"
#include "arm64_logical_immediate.hpp"
#include "targets/arm64_decode.hpp"

#include <stddef.h>
#include <stdint.h>

// Rank hints from "short key <-> field of shared state" pairs.
//
// A stripped program usually keeps the names of its state only in the code
// that saves, loads or uploads it: read a field, attach a short key, repeat.
// Recover those pairs, then list the functions that access the same field.
// Every value is a bounded forward guess over one function. A pair is never
// proof of a field's type or meaning, and no name is built into this file.
//
// The host batches whole functions. State between batches is owned by the
// host (accessor/setter summaries), so interleaved scans cannot mix.
namespace {
using U = uint32_t;
using V = uint64_t;

constexpr U kHeader = 16;             // u32 words
constexpr U kMaxWords = 16384;        // one function
constexpr U kMaxPending = 48;
constexpr U kMaxEvents = 4096;
constexpr U kMaxFields = 512;
constexpr U kMaxKeyChars = 22;        // inline std::string capacity
constexpr U kFrame = 4096;            // tracked bytes either side of entry SP
constexpr U kPairSpan = 16;           // value + mask/checksum halves of one item
constexpr U kMinPairs = 3;
constexpr U kSpills = 512;             // eight-byte slots above SP

enum RangeKind : V { StringRange = 1, StateRange = 2 };
enum SummaryFlag : U { ReturnsAddress = 1, ReturnsPointer = 2, LoadsArg = 4, StoresArg = 8, Forwards = 16 };
enum AccessFlag : U { Read = 1, Write = 2, Escapes = 4, Reset = 8, Update = 16, Part = 64 };

struct Range { V kind, lo, hi; };
struct Function { U first, last; };
struct Summary { V addr, value; U flags, pad; };
struct Cell { V base; int32_t off; U span, kind, pad; };
struct SummaryOut { U function, flags; V value; };
struct Pair {
  U function, site;
  V base;
  int32_t off;
  U span, kind, key_length;           // key_length==0: key_address is a string VA
  V key_address;
  uint8_t key[24];
};
constexpr U kMaxCells = 4096;         // as in state_key_rank.cpp
// at: bytes from the cell to the access. width: of the access, 0 when a callee makes it.
struct Access { U function, site, cell, flags, at, width; };
struct Countdown { U function, site; V base; int32_t off; U kind, flags, width; };
static_assert(sizeof(Range) == 24 && sizeof(Function) == 8 && sizeof(Summary) == 24);
static_assert(sizeof(Cell) == 24 && sizeof(SummaryOut) == 16 && sizeof(Pair) == 64 && sizeof(Access) == 24 && sizeof(Countdown) == 32);

enum Kind : uint8_t { None = 0, Const = 1, Pointee = 2, Stack = 3, Arg = 4 };
// Const: v+off is a number or address. Pointee: *(v)+off. Stack: entry SP+off.
struct Value {
  V v = 0;
  int32_t off = 0;
  uint8_t kind = None, shared = 0, fresh = 0, pad = 0;
};
inline bool same(const Value& a, const Value& b) {
  return a.kind == b.kind && a.shared == b.shared && a.v == b.v && a.off == b.off;
}
// Scalar floating point provenance for the countdown shape.
enum Scalar : uint8_t { NoScalar = 0, Elapsed = 1, Stored = 2, Reduced = 3 };
struct Float { Value from; uint8_t kind = NoScalar; };
struct Registers { Value r[32]; Float v[32]; };  // r[31] is SP; ZR is handled by readers

struct Field { V base; int32_t off; U span; uint8_t kind, shared; };
struct Event { U site; uint8_t is_key, flags; uint8_t kind, shared; int32_t off; V base; U length; uint8_t key[24]; };

struct Work {
  Registers regs, pending[kMaxPending];
  U pending_at[kMaxPending];
  U pending_count;
  U forward_bits[kMaxWords / 32], back_bits[kMaxWords / 32];
  uint8_t saved_writes[32], float_writes[32], spill_writes[kSpills];
  Value saved[32], spills[kSpills];
  Float saved_floats[32];
  Countdown timers[8];
  U timer_count;
  uint8_t frame[kFrame * 2];
  U frame_epoch[kFrame * 2];
  U epoch;
  Event events[kMaxEvents];
  U event_count;
  Field fields[kMaxFields];
  U field_flags[kMaxFields], field_sites[kMaxFields], field_count;
  // A table was full: the function is known in part. REG-STATE-KEY-PARTIAL
  // (tests/state-key-scan.test.mjs): the ninth private timer and the 513th
  // field of one function were lost while the result still called itself complete.
  U dropped;
  uint16_t order[kMaxCells], touched[kMaxCells];
  U cell_flags[kMaxCells];
  uint16_t cell_fields[kMaxCells];
};
// The caller lends this block at the end of the batch, so a scan owns no
// global state. STATE_KEY_WORKSPACE in state-key-wasm.js has the same size.
constexpr U kWorkspace = 512 * 1024;
static_assert(sizeof(Work) <= kWorkspace && alignof(Work) == 8);

struct Input {
  V base;
  U op;
  const Range* ranges; U range_count;
  const Function* functions; U function_count;
  const Summary* summaries; U summary_count;
  const Cell* cells; U cell_count;
  const U* code; U word_count;
};

inline bool in_range(const Input& in, V address, RangeKind kind) {
  for (U i = 0; i < in.range_count; ++i) {
    const auto& r = in.ranges[i];
    if (r.kind == kind && address >= r.lo && address < r.hi) return true;
  }
  return false;
}
const Summary* find_summary(const Input& in, V address) {
  for (U hop = 0; hop < 4; ++hop) {
    U lo = 0, hi = in.summary_count;
    while (lo < hi) {
      const U mid = (lo + hi) / 2;
      if (in.summaries[mid].addr < address) lo = mid + 1; else hi = mid;
    }
    if (lo == in.summary_count || in.summaries[lo].addr != address) return nullptr;
    const auto* s = in.summaries + lo;
    if (!(s->flags & Forwards)) return s;
    address = s->value;
  }
  return nullptr;
}

// The freestanding engine has no memcmp to link against.
inline bool same_bytes(const uint8_t* a, const uint8_t* b, U n) {
  for (U i = 0; i < n; ++i) if (a[i] != b[i]) return false;
  return true;
}
inline int64_t sext(V x, U bits) { return static_cast<int64_t>(x << (64 - bits)) >> (64 - bits); }
inline bool get(const U* bits, U i) { return bits[i / 32] >> (i % 32) & 1; }
inline void set(U* bits, U i) { bits[i / 32] |= 1u << (i % 32); }
inline bool is_return(U w) { return (w & 0xfffffc1fu) == 0xd65f0000u || (w & 0xfffffbffu) == 0xd65f0bffu; }
inline bool is_indirect_jump(U w) { return (w & 0xfffffc1fu) == 0xd61f0000u || (w & 0xfefff800u) == 0xd61f0800u; }
inline bool is_indirect_call(U w) { return (w & 0xfffffc1fu) == 0xd63f0000u || (w & 0xfefff800u) == 0xd63f0800u; }
inline bool is_jump(U w) { return (w & 0xfc000000u) == 0x14000000u; }
inline bool is_direct_call(U w) { return (w & 0xfc000000u) == 0x94000000u; }
inline bool branch_target(U w, int64_t& delta) {
  if (is_jump(w)) delta = sext(w & 0x03ffffffu, 26);
  else if ((w & 0x7e000000u) == 0x36000000u) delta = sext(w >> 5 & 0x3fffu, 14);
  else if ((w & 0x7e000000u) == 0x34000000u || (w & 0xff000010u) == 0x54000000u) delta = sext(w >> 5 & 0x7ffffu, 19);
  else return false;
  return true;
}

// FCMP, FCMPE and FCCMP set flags only. Bit 4 selects FCMPE; the low bits of
// FCCMP are flag values, not a register.
inline bool float_compare(U w) {
  return (w & 0xff20fc07u) == 0x1e202000u || (w & 0xff200c00u) == 0x1e200400u;
}
// GP destinations of the non-memory instructions. Anything unlisted that
// can write Rd is treated as a write, so a stale value is never kept.
inline U destination(U w) {
  if ((w & 0x0e000000u) == 0x0e000000u) {
    // FP/SIMD data processing. FMOV/FCVT to GP and UMOV/SMOV write Rd.
    // REG-FLOAT-CONVERT (tests/float-convert-scan.test.mjs): SCVTF S0,W8,
    // UCVTF and FMOV S0,W8 write a vector register. Taking them for a write of
    // X0 lost the receiver and left the old value in S0.
    if ((w & 0x5f20fc00u) == 0x1e200000u || (w & 0x5f200000u) == 0x1e000000u) {
      const U op = w >> 16 & 7;
      return op == 2 || op == 3 || op == 7 ? 32 : w & 31;
    }
    if ((w & 0xbfe0e400u) == 0x0e002400u) return w & 31;
    return 32;
  }
  // REG-SYSTEM-READ (tests/float-convert-scan.test.mjs): MRS Xt and SYSL Xt
  // write a register although they are encoded among the hints. X8 kept a
  // field address after "mrs x8, tpidr_el0" and named the wrong field.
  if ((w & 0xfff00000u) == 0xd5300000u || (w & 0xfff80000u) == 0xd5280000u) return (w & 31) == 31 ? 32 : w & 31;
  if ((w & 0x1c000000u) == 0x14000000u) return 32;                 // branches, system
  // REG-INT-COMPARE (tests/float-convert-scan.test.mjs): in "ccmp w1, #3, #0, gt"
  // the low bits are flags. Read as a write of X0 they lost the object of
  // "if (kind == 3 && n > 0) this->gold += n".
  if ((w & 0x3fe00410u) == 0x3a400000u) return 32;
  // REG-STACK-MOVE (tests/float-convert-scan.test.mjs): "sub sp, sp, x9, uxtx"
  // and "and sp, x9, #-32" move the stack. Slots of the old frame are gone.
  if ((w & 31) == 31 && ((w & 0x3fe00000u) == 0x0b200000u || ((w & 0x1f800000u) == 0x12000000u && (w >> 29 & 3) != 3))) return 31;
  if ((w & 0x1f000000u) == 0x11000000u) {
    // ADD/SUB immediate: Rd==31 is SP without S, ZR with S.
    return (w & 31) == 31 && (w & 0x20000000u) ? 32 : w & 31;
  }
  return (w & 31) == 31 ? 32 : w & 31;
}

struct Scanner {
  const Input& in;
  Work& work;
  U function, first, last;
  bool dead = false;
  U returns = 0;
  bool returns_same = true;
  Value returned{};
  U arg_flags = 0;
  V forward = 0;
  bool direct_effect = false;

  Scanner(const Input& i, Work& w, U f) : in(i), work(w), function(f), first(i.functions[f].first), last(i.functions[f].last) {}

  void prepare() {
    auto& s = work;
    const U n = last - first;
    __builtin_memset(s.forward_bits, 0, sizeof(s.forward_bits));
    __builtin_memset(s.back_bits, 0, sizeof(s.back_bits));
    __builtin_memset(s.saved_writes, 0, sizeof(s.saved_writes));
    __builtin_memset(s.float_writes, 0, sizeof(s.float_writes));
    __builtin_memset(s.spill_writes, 0, sizeof(s.spill_writes));
    for (auto& v : s.saved) v = {};
    for (auto& v : s.saved_floats) v = {};
    for (auto& v : s.spills) v = {};
    for (auto& v : s.regs.r) v = {};
    for (auto& v : s.regs.v) v = {};
    s.regs.v[0].kind = Elapsed;
    s.timer_count = 0;
    s.regs.r[31].kind = Stack;
    s.regs.r[0].kind = Arg;
    s.pending_count = s.event_count = s.field_count = s.dropped = 0;
    if (++s.epoch == 0) { __builtin_memset(s.frame_epoch, 0, sizeof(s.frame_epoch)); s.epoch = 1; }
    for (U i = 0; i < n; ++i) {
      const U w = in.code[first + i];
      int64_t delta;
      if (branch_target(w, delta)) {
        const int64_t to = int64_t(i) + delta;
        if (to >= 0 && to < int64_t(n)) set(delta > 0 ? s.forward_bits : s.back_bits, U(to));
        continue;
      }
      HexArm64MemAccess m;
      if (hex_arm64_memory_access(w, &m)) {
        if (m.base == 31 && m.store) count_spill(m);
        const bool restore = m.base == 31 && !m.store;              // epilogue
        if (restore) continue;
        if (m.load && m.vector) {
          count_float(m.reg);
          if (m.pair) count_float(m.reg2);
        }
        if (m.load && !m.vector && !m.prefetch) {
          count_write(m.rmw ? m.result_reg : m.reg);
          if (m.pair) count_write(m.reg2);
        }
        if (m.mode == HEX_ARM64_MEM_MODE_PRE || m.mode == HEX_ARM64_MEM_MODE_POST) count_write(m.base);
      } else {
        count_write(destination(w));
        if ((w & 0x0e000000u) == 0x0e000000u && !float_compare(w) && destination(w) == 32) count_float(w & 31);
        // An escaped slot can be rewritten by a callee.
        if ((w & 0xffc003e0u) == 0x910003e0u && (w >> 10 & 4095) / 8 < kSpills && (w & 31) != 31)
          s.spill_writes[(w >> 10 & 4095) / 8] = 2;
      }
    }
  }
  // REG-STATE-KEY-SPILL (tests/state-key-scan.test.mjs): STR X21,[SP] ...
  // LDR X28,[SP] keeps the singleton address over a register-starved loop.
  // Without it, ADD X0,X28,#field; BL setter had no receiver at all.
  void count_spill(const HexArm64MemAccess& m) {
    if (!m.has_disp || m.indexed || m.mode == HEX_ARM64_MEM_MODE_PRE || m.mode == HEX_ARM64_MEM_MODE_POST) return;
    const U each = m.pair ? m.element_size : m.size, total = m.pair ? 2 * each : each;
    for (int64_t at = m.disp / 8; at * 8 < m.disp + int64_t(total); ++at)
      if (at >= 0 && at < int64_t(kSpills) && work.spill_writes[at] < 2)
        work.spill_writes[at] = each == 8 && !(m.disp & 7) ? work.spill_writes[at] + 1 : 2;
  }
  Value* spill(const HexArm64MemAccess& m, U index) {
    if (m.base != 31 || work.regs.r[31].kind != Stack || m.mode == HEX_ARM64_MEM_MODE_PRE || m.mode == HEX_ARM64_MEM_MODE_POST || !m.has_disp ||
        m.indexed || (m.pair ? m.element_size : m.size) != 8 || (m.disp & 7) || m.disp < 0) return nullptr;
    const V at = V(m.disp) / 8 + index;
    return at < kSpills && work.spill_writes[at] == 1 ? work.spills + at : nullptr;
  }
  void count_float(U r) {
    if (r >= 8 && r <= 15 && work.float_writes[r] < 2) ++work.float_writes[r];
  }
  void assign_float(U r, const Float& v) {
    auto& s = work;
    s.regs.v[r] = v;
    if (r >= 8 && r <= 15 && s.float_writes[r] == 1) s.saved_floats[r] = v;
  }
  void count_write(U r) {
    if (r >= 19 && r <= 28 && work.saved_writes[r] < 2) ++work.saved_writes[r];
  }
  void assign(U r, const Value& v) {
    if (r >= 32) return;
    auto& s = work;
    s.regs.r[r] = v;
    if (r >= 19 && r <= 28 && s.saved_writes[r] == 1) s.saved[r] = v;
  }
  // A callee-saved register written once keeps its value across blocks.
  void stable_only() {
    auto& s = work;
    const Value sp = s.regs.r[31];
    for (U r = 0; r < 31; ++r) s.regs.r[r] = r >= 19 && r <= 28 && s.saved_writes[r] == 1 ? s.saved[r] : Value{};
    s.regs.r[31] = sp;
    for (U r = 0; r < 32; ++r) s.regs.v[r] = r >= 8 && r <= 15 && s.float_writes[r] == 1 ? s.saved_floats[r] : Float{};
  }
  void remember(U at) {
    auto& s = work;
    for (U i = 0; i < s.pending_count; ++i) if (s.pending_at[i] == at) {
      meet(s.pending[i], s.regs);
      return;
    }
    if (s.pending_count == kMaxPending) {
      // The target keeps only single-assignment registers, as the head
      // of a loop does. That is the precision of this scan and no lost record, so
      // `dropped` stays clear: 0.1% of all functions have so many open branches,
      // but they would mark half of all programs as read in part.
      return;
    }
    s.pending_at[s.pending_count] = at;
    s.pending[s.pending_count++] = s.regs;
  }
  static void meet(Registers& a, const Registers& b) {
    for (U r = 0; r < 32; ++r) {
      if (!same(a.r[r], b.r[r])) a.r[r] = {};
      if (a.v[r].kind != b.v[r].kind || !same(a.v[r].from, b.v[r].from)) a.v[r] = {};
    }
  }
  void enter(U at) {
    auto& s = work;
    if (get(s.back_bits, at)) {
      stable_only();
      dead = false;
    }
    if (get(s.forward_bits, at)) {
      U i = 0;
      while (i < s.pending_count && s.pending_at[i] != at) ++i;
      if (i == s.pending_count) stable_only();
      else {
        if (dead) s.regs = s.pending[i]; else meet(s.regs, s.pending[i]);
        s.pending[i] = s.pending[--s.pending_count];
        s.pending_at[i] = s.pending_at[s.pending_count];
      }
      dead = false;
    } else if (dead) { stable_only(); dead = false; }
  }

  bool state_field(const Value& p, int64_t disp, Field& f) const {
    if (p.kind == Const) {
      const V a = p.v + V(int64_t(p.off)) + V(disp);
      if (!in_range(in, a, StateRange)) return false;
      f = {a, 0, 0, Const, p.shared};
      if (p.shared) { f.base = p.v; f.off = int32_t(p.off + disp); }
      return true;
    }
    if (p.kind == Pointee) {
      const int64_t off = int64_t(p.off) + disp;
      if (off < 0 || off > 0x7fffffff) return false;
      f = {p.v, int32_t(off), 0, Pointee, 1};
      return true;
    }
    return false;
  }
  void field(U site, const Field& f, U flags) {
    auto& s = work;
    if (in.op == 2) {
      for (U i = 0; i < s.field_count; ++i) {
        const auto& g = s.fields[i];
        if (g.kind == f.kind && absolute(g) == absolute(f) && (f.kind == Const || g.off == f.off)) {
          // Reading, computing and storing back beats a plain overwrite.
          if ((flags & Write) && (s.field_flags[i] & Read) && !(flags & Reset)) s.field_flags[i] |= Update;
          if ((flags & Write) && !(s.field_flags[i] & Write)) {
            s.field_sites[i] = site;
            s.fields[i].span = f.span; // 0: a callee stores, of a width not known here
          } else if ((flags & Write) && g.span && f.span > g.span) wider(site, f, flags, i);
          // Load, then clear: still only a reset until a computed store follows.
          s.field_flags[i] |= flags & (s.field_flags[i] & Write ? ~U(Reset) : ~U(0));
          if ((flags & Write) && !(flags & Reset)) s.field_flags[i] &= ~U(Reset);
          return;
        }
      }
      if (s.field_count < kMaxFields) {
        s.fields[s.field_count] = f;
        s.field_flags[s.field_count] = flags;
        s.field_sites[s.field_count++] = site;
      } else s.dropped = 1;
    } else if (in.op == 1) {
      if (s.event_count == kMaxEvents) { s.dropped = 1; return; }
      auto& e = s.events[s.event_count++];
      e = {};
      e.site = site; e.flags = uint8_t(flags); e.kind = f.kind; e.shared = f.shared; e.off = f.off; e.base = f.base;
      e.length = f.span;
    }
  }
  // REG-SAVED-VALUE-PARTS (tests/saved-value-answer.test.mjs): four bytes and
  // then eight at one start. The later store also writes the second half, so it
  // keeps a field of its own. Lookups still find the first one.
  void wider(U site, const Field& f, U flags, U first) {
    auto& s = work;
    for (U i = first + 1; i < s.field_count; ++i) {
      const auto& g = s.fields[i];
      if (g.kind == f.kind && absolute(g) == absolute(f) && (f.kind == Const || g.off == f.off) && g.span >= f.span) return;
    }
    if (s.field_count == kMaxFields) { s.dropped = 1; return; }
    s.fields[s.field_count] = f;
    s.field_flags[s.field_count] = flags;
    s.field_sites[s.field_count++] = site;
  }
  static V absolute(const Field& f) { return f.kind == Const ? f.base + V(int64_t(f.off)) : f.base; }

  void key(U site, V address, const uint8_t* text, U length) {
    auto& s = work;
    if (in.op != 1) return;
    if (s.event_count) {
      const auto& p = s.events[s.event_count - 1];
      if (p.is_key && p.base == address && p.length == length &&
          (!length || same_bytes(p.key, text, length))) return;
    }
    if (s.event_count == kMaxEvents) { s.dropped = 1; return; }
    auto& e = s.events[s.event_count++];
    e = {};
    e.site = site; e.is_key = 1; e.base = address; e.length = length;
    if (length) __builtin_memcpy(e.key, text, length);
  }
  bool frame_byte(int64_t off, uint8_t& value) const {
    const auto& s = work;
    off += kFrame;
    if (off < 0 || off >= int64_t(kFrame * 2) || s.frame_epoch[off] != s.epoch) return false;
    value = s.frame[off];
    return true;
  }
  void frame_store(int64_t off, U size, bool known, V value) {
    auto& s = work;
    off += kFrame;
    for (U i = 0; i < size; ++i, ++off) {
      if (off < 0 || off >= int64_t(kFrame * 2)) continue;
      s.frame_epoch[off] = known ? s.epoch : 0;
      s.frame[off] = i < 8 ? uint8_t(value >> (8 * i)) : 0;
    }
  }
  // REG-STATE-KEY-INLINE (tests/state-key-scan.test.mjs): a five-letter key
  // is built by MOVZ/MOVK/STR and never occurs in the string section.
  // libc++ stores at most 22 characters inline: length in byte 23, or twice
  // the length in byte 0. Require that exact length and printable text.
  void inline_key(U site, int64_t off) {
    uint8_t text[24], length;
    for (U layout = 0; layout < 2; ++layout) {
      if (!frame_byte(layout ? off : off + 23, length)) continue;
      if (layout) { if (length & 1) continue; length >>= 1; }
      if (length < 2 || length > kMaxKeyChars) continue;
      bool valid = true;
      for (U i = 0; i < length && valid; ++i) {
        valid = frame_byte(off + layout + i, text[i]) && text[i] > 0x20 && text[i] < 0x7f;
      }
      if (!valid) continue;
      key(site, 0, text, length);
      return;
    }
  }

  void call(U site, V target, bool tail) {
    auto& s = work;
    for (U r = 0; r <= 4; ++r) {
      const auto& v = s.regs.r[r];
      if (v.kind == Stack) inline_key(site, v.off);
      else if (v.kind == Const && in_range(in, v.v + V(int64_t(v.off)), StringRange)) key(site, v.v + V(int64_t(v.off)), nullptr, 0);
    }
    const Summary* callee = target ? find_summary(in, target) : nullptr;
    const Value self = s.regs.r[0];
    Field f;
    if (state_field(self, 0, f)) {
      U flags = Escapes;
      if (callee && (callee->flags & (LoadsArg | StoresArg)))
        flags = (callee->flags & StoresArg ? U(Write) : 0u) | (callee->flags & LoadsArg ? U(Read) : 0u);
      if ((flags & Write) && s.regs.r[1].kind == Const && !s.regs.r[1].shared) flags |= Reset;
      if (flags != Escapes || self.off || self.fresh) field(site, f, flags);
    }
    if (in.op == 0 && self.kind == Arg && !self.off && !forward) forward = target;
    if (tail) return;
    if (s.regs.v[0].kind == Reduced && same_state(s.regs.v[0].from, self)) countdown(site, self, 1);
    for (U r = 0; r <= 18; ++r) s.regs.r[r] = {};
    s.regs.r[30] = {};
    for (U r = 0; r < 32; ++r) if (r < 8 || r > 15) s.regs.v[r] = {};
    // A method of a state object can return its current value in S0/D0.
    if (self.kind == Pointee || self.kind == Arg || (self.kind == Const && self.shared)) {
      s.regs.v[0].kind = Stored;
      s.regs.v[0].from = self;
      s.regs.v[0].from.fresh = 0;
    }
    ++s.epoch;
    if (s.epoch == 0) { __builtin_memset(s.frame_epoch, 0, sizeof(s.frame_epoch)); s.epoch = 1; }
    if (callee && (callee->flags & (ReturnsAddress | ReturnsPointer))) {
      Value v;
      v.kind = callee->flags & ReturnsAddress ? Const : Pointee;
      v.v = callee->value;
      v.shared = 1;
      s.regs.r[0] = v;
    }
  }

  static bool same_state(const Value& a, const Value& b) {
    return a.kind != None && a.kind != Stack && a.kind == b.kind && a.v == b.v && a.off == b.off;
  }
  // flags: 1 value written back, 2 compared with zero.
  void countdown(U site, const Value& state, U flags, U width = 0) {
    auto& s = work;
    if (in.op != 3) return;
    for (U i = 0; i < s.timer_count; ++i) {
      auto& t = s.timers[i];
      if (t.kind == state.kind && t.base == state.v && t.off == state.off) {
        if ((flags & 1) && !(t.flags & 1)) t.site = site;
        t.flags |= flags;
        if (!t.width) t.width = width;
        return;
      }
    }
    if (s.timer_count < 8) s.timers[s.timer_count++] = {function, site, state.v, state.off, state.kind, flags, width};
    else s.dropped = 1;
  }
  void scalar(U site, U w) {
    auto& s = work;
    const U d = w & 31, n = w >> 5 & 31, m = w >> 16 & 31;
    Float v;
    if ((w & 0xffbffc00u) == 0x1e204000u) v = s.regs.v[n];           // FMOV
    else if ((w & 0xffbe7c00u) == 0x1e224000u) v = s.regs.v[n];      // FCVT S<->D
    else if ((w & 0xffa0fc00u) == 0x1e200800u) {                     // FMUL
      if (s.regs.v[n].kind == Elapsed || s.regs.v[m].kind == Elapsed) v.kind = Elapsed;
    } else if ((w & 0xffa0fc00u) == 0x1e203800u) {                   // FSUB
      if (s.regs.v[n].kind == Stored && s.regs.v[m].kind == Elapsed) { v = s.regs.v[n]; v.kind = Reduced; }
    } else if ((w & 0xffa08000u) == 0x1f008000u) {                   // FMSUB: Ra-Rn*Rm
      const auto& a = s.regs.v[w >> 10 & 31];
      if (a.kind == Stored && (s.regs.v[n].kind == Elapsed || s.regs.v[m].kind == Elapsed)) { v = a; v.kind = Reduced; }
    } else if (float_compare(w)) {
      // REG-COUNTDOWN-COMPARE (tests/float-convert-scan.test.mjs): a signaling
      // compare (FCMPE) is what "timer <= 0" compiles to.
      const bool zero = (w & 0x0c08u) == 8;
      if (zero && (s.regs.v[n].kind == Stored || s.regs.v[n].kind == Reduced)) countdown(site, s.regs.v[n].from, 2);
      return;
    } else if (destination(w) != 32) return;                         // a general register
    assign_float(d, v);
  }

  void memory(U site, const HexArm64MemAccess& m) {
    auto& s = work;
    const V pc = in.base + V(site) * 4;
    Value base;
    if (m.base == 0xff) { base.kind = Const; base.v = pc; }
    else base = s.regs.r[m.base];
    const bool post = m.mode == HEX_ARM64_MEM_MODE_POST;
    const bool fixed = m.has_disp && !m.indexed;
    const int64_t disp = fixed && !post ? m.disp : 0;
    if (!m.prefetch && fixed) {
      if (base.kind == Stack && m.store && !m.load) {
        const U each = m.pair ? m.element_size : m.size;
        for (U i = 0; i < (m.pair ? 2u : 1u); ++i) {
          const U r = i ? m.reg2 : m.reg;
          Value v;
          if (r == 31 && !m.vector) v.kind = Const;
          else if (!m.vector) v = s.regs.r[r];
          frame_store(int64_t(base.off) + disp + i * each, each, v.kind == Const && !v.shared, v.v + V(int64_t(v.off)));
        }
      } else if (base.kind == Arg && !base.off) {
        if (m.store) arg_flags |= StoresArg;
        if (m.load) arg_flags |= LoadsArg;
      } else if (base.kind == Const && m.load && !m.store &&
                 in_range(in, base.v + V(int64_t(base.off) + disp), StringRange)) {
        // An eight or sixteen byte copy of a literal, not a field.
        if (m.size >= 8) key(site, base.v + V(int64_t(base.off) + disp), nullptr, 0);
      } else {
        Field f;
        if (state_field(base, disp, f)) {
          U flags = (m.load ? U(Read) : 0u) | (m.store ? U(Write) : 0u);
          // An atomic exchange stores its operand as a plain store does.
          const bool exchange = m.atomic_op == HEX_ARM64_ATOMIC_SWP || m.atomic_op == HEX_ARM64_ATOMIC_CAS;
          const U r = exchange ? m.value_reg : m.reg;
          if (m.store && (!m.load || exchange) && !m.vector) {
            if (r == 31 || (r < 31 && s.regs.r[r].kind == Const && !s.regs.r[r].shared)) flags |= Reset;
          }
          f.span = m.pair ? m.element_size * 2u : m.size;
          field(site, f, flags);
        }
      }
    }
    if (fixed && m.vector && !m.pair && (m.size == 4 || m.size == 8) && !m.prefetch) {
      Value state = base;
      state.off = int32_t(state.off + disp);
      state.fresh = 0;
      if (m.store) {
        const auto& v = s.regs.v[m.reg];
        if (v.kind == Reduced && same_state(v.from, state)) countdown(site, state, 1, m.size);
      } else {
        Float v;
        if (state.kind != None && state.kind != Stack) { v.kind = Stored; v.from = state; }
        // An epilogue restore must not erase a single-assignment value.
        if (m.base == 31) s.regs.v[m.reg] = v; else assign_float(m.reg, v);
      }
    } else if (m.vector && m.load && !(m.base == 31 && !m.store)) {
      assign_float(m.reg, {});
      if (m.pair) assign_float(m.reg2, {});
    }
    Value loaded, second;
    if (m.store && !m.vector) for (U i = 0; i < (m.pair ? 2u : 1u); ++i) {
      const U r = i ? m.reg2 : m.reg;
      if (auto* p = spill(m, i)) *p = r < 31 ? s.regs.r[r] : Value{};
    } else if (m.load && !m.vector) {
      if (auto* p = spill(m, 0)) loaded = *p;
      if (m.pair) if (auto* p = spill(m, 1)) second = *p;
    }
    if (m.load && !m.vector && fixed && m.size == 8 && !m.pair && !m.rmw && base.kind == Const) {
      const V a = base.v + V(int64_t(base.off) + disp);
      if (in_range(in, a, StateRange)) { loaded.kind = Pointee; loaded.v = a; loaded.shared = 1; }
    }
    if (m.mode == HEX_ARM64_MEM_MODE_PRE || post) {
      if (m.base < 32) {
        Value v = base;
        // REG-INDEXED-BASE (tests/float-convert-scan.test.mjs): "ld1 {v0.4s}, [x0], x9"
        // moves X0 by an unknown amount. The next [x0,#48] is another place.
        if (m.indexed) v = {};
        else if (v.kind != None) v.off = int32_t(v.off + m.disp);
        if (m.base == 31) s.regs.r[31] = v; else assign(m.base, v);
      }
    }
    if (m.load && !m.vector && !m.prefetch) {
      const U r = m.rmw ? m.result_reg : m.reg;
      // An epilogue restore must not erase a single-assignment value.
      const bool restore = m.base == 31 && !m.store;
      if (r < 31) { if (restore) s.regs.r[r] = loaded; else assign(r, loaded); }
      if (m.pair && m.reg2 < 31) { if (restore) s.regs.r[m.reg2] = second; else assign(m.reg2, {}); }
    } else if (m.store && !m.vector && m.size == 8 && fixed && m.reg < 31 && base.kind == Const &&
               s.regs.r[m.reg].kind == None) {
      // The new object just published in a global is what that global holds.
      const V a = base.v + V(int64_t(base.off) + disp);
      if (in_range(in, a, StateRange)) {
        auto& v = s.regs.r[m.reg];
        v.kind = Pointee; v.v = a; v.shared = 1;
      }
    }
    if (m.has_status_reg && m.status_reg < 31) assign(m.status_reg, {});
  }

  void compute(U site, U w) {
    auto& s = work;
    if ((w & 0x0e000000u) == 0x0e000000u) scalar(site, w);
    const U d = w & 31, n = w >> 5 & 31, m = w >> 16 & 31;
    const bool wide = w >> 31;
    Value v;
    if ((w & 0x1f000000u) == 0x10000000u) {                         // ADR, ADRP
      const int64_t imm = sext((V(w >> 5 & 0x7ffffu) << 2) | (w >> 29 & 3), 21);
      const V pc = in.base + V(site) * 4;
      v.kind = Const;
      v.v = wide ? (pc & ~V(4095)) + V(imm << 12) : pc + V(imm);
    } else if ((w & 0x1f800000u) == 0x12800000u && (w >> 29 & 3) != 1) {  // MOVN, MOVZ, MOVK
      const U shift = (w >> 21 & 3) * 16, op = w >> 29 & 3;
      const V bits = V(w >> 5 & 0xffff) << shift;
      if (op == 3) {
        const auto& old = s.regs.r[d == 31 ? 0 : d];
        if (d != 31 && old.kind == Const && !old.shared && !old.off) { v = old; v.v = (old.v & ~(V(0xffff) << shift)) | bits; }
      } else { v.kind = Const; v.v = op == 0 ? ~bits : bits; }
      if (!wide) v.v &= 0xffffffffu;
    } else if ((w & 0x1f800000u) == 0x11000000u) {                  // ADD/SUB immediate
      v = s.regs.r[n];
      const int64_t imm = int64_t(w >> 10 & 4095) << (w >> 22 & 1 ? 12 : 0);
      const int64_t off = int64_t(v.off) + (w >> 30 & 1 ? -imm : imm);
      if (!wide && v.kind != Const) v = {};
      if (v.kind == Const && !v.shared) { v.v += V(off); v.off = 0; if (!wide) v.v &= 0xffffffffu; }
      else if (v.kind != None) { if (off < -0x40000000ll || off > 0x40000000ll) v = {}; else v.off = int32_t(off); }
      v.fresh = 1;
    } else if ((w & 0x1fe0fc00u) == 0x0b000000u) {                  // ADD/SUB register
      Value a = s.regs.r[n], b = s.regs.r[m];
      if (n == 31) { a = {}; a.kind = Const; }
      if (m == 31) { b = {}; b.kind = Const; }
      const bool sub = w >> 30 & 1;
      if (!sub && a.kind == Const && !a.shared && b.kind != Const) { const Value t = a; a = b; b = t; }
      const bool scalar = b.kind == Const && !b.shared && !b.off;
      if (scalar && a.kind != None && (wide || a.kind == Const)) {
        const int64_t imm = int64_t(sub ? 0 - b.v : b.v);   // wraps like SUB
        if (a.kind == Const && !a.shared) { v = a; v.v += V(imm); if (!wide) v.v &= 0xffffffffu; }
        else if (imm > -0x1000000 && imm < 0x1000000) { v = a; v.off = int32_t(v.off + imm); }
        v.fresh = 1;
      }
    } else if ((w & 0x7fe0ffe0u) == 0x2a0003e0u) {                  // MOV register
      if (m == 31) v.kind = Const;
      else {
        v = s.regs.r[m];
        if (!wide && v.kind != Const) v = {};
        else if (!wide) { if (v.shared) v = {}; else v.v &= 0xffffffffu; }
      }
    } else if ((w & 0x7f800000u) == 0x32000000u && n == 31) {       // ORR immediate from ZR
      V mask;
      if (hex::arm64::decode_arm64_bitmask_imm(w >> 22 & 1, w >> 10 & 63, w >> 16 & 63, wide, mask)) { v.kind = Const; v.v = mask; }
    }
    const U rd = destination(w);
    if (rd == 31) s.regs.r[31] = v;
    else assign(rd, v);
  }

  void run() {
    prepare();
    auto& s = work;
    for (U i = first; i < last; ++i) {
      const U at = i - first, w = in.code[i];
      if (dead || get(s.forward_bits, at) || get(s.back_bits, at)) enter(at);
      int64_t delta;
      if (branch_target(w, delta)) {
        const int64_t to = int64_t(at) + delta;
        const bool inside = to >= 0 && to < int64_t(last - first);
        if (inside && delta > 0) remember(U(to));
        if (is_jump(w)) {
          if (!inside) {
            const V target = in.base + V(int64_t(i) + delta) * 4;
            call(i, target, true);
            const auto* tail = find_summary(in, target);
            Value v;
            if (tail && (tail->flags & (ReturnsAddress | ReturnsPointer))) {
              v.kind = tail->flags & ReturnsAddress ? Const : Pointee;
              v.v = tail->value;
              v.shared = 1;
            }
            note_return(v);
          }
          dead = true;
        }
        continue;
      }
      if (is_direct_call(w)) { call(i, in.base + V(int64_t(i) + sext(w & 0x03ffffffu, 26)) * 4, false); continue; }
      if (is_indirect_call(w)) { call(i, 0, false); continue; }
      if (is_return(w)) { note_return(s.regs.r[0]); dead = true; continue; }
      if (is_indirect_jump(w)) { note_return({}); dead = true; continue; }
      if ((w & 0xffe0001fu) == 0xd4200000u) { dead = true; continue; }  // BRK
      HexArm64MemAccess m;
      if (hex_arm64_memory_access(w, &m)) memory(i, m);
      else compute(i, w);
    }
  }
  void note_return(Value v) {
    v.fresh = 0;
    if (returns++ && !same(returned, v)) returns_same = false;
    returned = v;
  }

  bool summary(SummaryOut& out) const {
    out = {function, arg_flags, 0};
    if (returns && returns_same) {
      const V a = returned.v + V(int64_t(returned.off));
      if (returned.kind == Const && in_range(in, a, StateRange)) { out.flags |= ReturnsAddress; out.value = a; }
      else if (returned.kind == Pointee && !returned.off) { out.flags |= ReturnsPointer; out.value = returned.v; }
    }
    if (!out.flags && forward) { out.flags = Forwards; out.value = forward; }
    return out.flags != 0;
  }
};

inline bool same_key(const Event& a, const Event& b) {
  return a.length == b.length && a.base == b.base && (!a.length || same_bytes(a.key, b.key, a.length));
}
inline V position(const Event& e) { return e.kind == Const ? e.base + V(int64_t(e.off)) : V(int64_t(e.off)); }
inline bool same_group(const Event& a, const Event& b) {
  if (a.kind != b.kind || a.shared != b.shared) return false;
  return !a.shared || a.base == b.base;
}

// Keys split a function into intervals. A saver reads a field and then names
// it; a loader names it and then writes. An interval counts only when all of
// its accesses to the shared object fall on one item (value plus its mask).
// REG-STATE-KEY-PAIR (tests/state-key-scan.test.mjs): with keys A,B and
// fields a,b the off-by-one pairing A-b also looks plausible. Compare both
// directions over the whole function and require three distinct pairs.
struct Binder {
  Work& work;
  U function;
  Pair* out;
  U capacity, count = 0;
  bool full = false;

  bool interval(U from, U to, const Event& group, Event& item, U& span) const {
    const auto& s = work;
    bool found = false;
    V lo = 0, hi = 0;
    for (U i = from; i < to; ++i) {
      const auto& e = s.events[i];
      if (e.is_key || !same_group(e, group)) continue;
      const V p = position(e);
      const V width = e.length ? e.length : 1;
      if (!found) { item = e; lo = p; hi = p + width; found = true; continue; }
      if (p < lo) { lo = p; item = e; }
      if (p + width > hi) hi = p + width;
      if (hi - lo > kPairSpan) return false;
    }
    span = U(hi - lo);
    return found;
  }
  U pair_all(const Event& group, bool before, bool emit) {
    const auto& s = work;
    U total = 0, previous = 0, last_key = 0xffffffffu;
    for (U i = 0; i < s.event_count; ++i) {
      if (!s.events[i].is_key) continue;
      U from = previous, to = i;
      if (!before) {
        from = i + 1; to = from;
        while (to < s.event_count && !s.events[to].is_key) ++to;
      }
      previous = i + 1;
      Event item; U span;
      if (!interval(from, to, group, item, span)) continue;
      if (last_key != 0xffffffffu && same_key(s.events[last_key], s.events[i])) continue;
      last_key = i;
      ++total;
      if (!emit) continue;
      if (count == capacity) { full = true; return total; }
      auto& p = out[count++];
      p = {};
      p.function = function; p.site = item.site; p.base = item.base; p.off = item.off;
      p.span = span; p.kind = item.kind; p.key_length = s.events[i].length; p.key_address = s.events[i].length ? 0 : s.events[i].base;
      __builtin_memcpy(p.key, s.events[i].key, 24);
    }
    return total;
  }
  void run() {
    auto& s = work;
    U best = 0, best_group = 0; bool best_before = true;
    U seen[16], seen_count = 0;
    for (U i = 0; i < s.event_count; ++i) {
      if (s.events[i].is_key) continue;
      bool known = false;
      for (U j = 0; j < seen_count; ++j) known |= same_group(s.events[seen[j]], s.events[i]);
      if (known) continue;
      if (seen_count == 16) { s.dropped = 1; break; }
      seen[seen_count++] = i;
      U writes = 0, reads = 0;
      for (U j = i; j < s.event_count; ++j) if (!s.events[j].is_key && same_group(s.events[j], s.events[i])) {
        if (s.events[j].flags & Write) ++writes; else ++reads;
      }
      const U b = pair_all(s.events[i], true, false), a = pair_all(s.events[i], false, false);
      const bool before = b > a || (b == a && reads >= writes);
      const U score = before ? b : a;
      if (score > best) { best = score; best_group = i; best_before = before; }
    }
    if (best < kMinPairs) return;
    pair_all(s.events[best_group], best_before, true);
  }
};

// REG-STATE-KEY-CELLS (tests/state-key-scan.test.mjs): comparing each of 4,000
// saved fields with each access took 17 s. Cells are sorted once per batch by
// object and position, so an access only meets the cells that can hold it.
struct Place { U kind; V base, at; };
inline Place place(U kind, V base, int32_t off) {
  if (kind == Const) return {kind, 0, base + V(int64_t(off))};
  return {kind, base, V(int64_t(off)) ^ V(1) << 63};
}
inline bool before(const Place& a, const Place& b) {
  return a.kind != b.kind ? a.kind < b.kind : a.base != b.base ? a.base < b.base : a.at < b.at;
}
struct CellIndex {
  const Input& in;
  Work& work;
  V widest = 0;

  Place of(U i) const { const auto& c = in.cells[work.order[i]]; return place(c.kind, c.base, c.off); }
  CellIndex(const Input& i, Work& w) : in(i), work(w) {
    const U n = in.cell_count;
    for (U k = 0; k < n; ++k) {
      work.order[k] = uint16_t(k);
      work.cell_flags[k] = 0;
      if (in.cells[k].span > widest) widest = in.cells[k].span;
    }
    for (U gap = n / 2; gap; gap = gap == 2 ? 1 : gap * 5 / 11) for (U k = gap; k < n; ++k) {
      const uint16_t moved = work.order[k];
      const auto& c = in.cells[moved];
      const Place key = place(c.kind, c.base, c.off);
      U to = k;
      for (; to >= gap && before(key, of(to - gap)); to -= gap) work.order[to] = work.order[to - gap];
      work.order[to] = moved;
    }
  }
  template <class F> void holding(const Field& f, F visit) const {
    const Place p = place(f.kind, f.base, f.off);
    U lo = 0, hi = in.cell_count;
    while (lo < hi) { const U mid = (lo + hi) / 2; if (before(p, of(mid))) hi = mid; else lo = mid + 1; }
    while (lo--) {
      const Place c = of(lo);
      if (c.kind != p.kind || c.base != p.base || p.at - c.at >= widest) break;
      if (p.at - c.at < in.cells[work.order[lo]].span) visit(U(work.order[lo]));
    }
  }
};
}  // namespace

extern "C" {
// header: [0,1] chunk VA, [2] code words, [3] ranges, [4] functions,
// [5] summaries, [6] cells, [7] output capacity. Output: [8] records,
// [9] skipped oversized functions, [10] first function not scanned,
// [11] functions whose facts did not all fit a table.
// op: 0 summaries, 1 pairs, 2 accesses, 3 countdowns.
HEX_WASM_EXPORT("hex_state_key_scan")
int32_t hex_state_key_scan(uint32_t* data, uint32_t size, uint32_t op) {
  if (!data || (reinterpret_cast<uintptr_t>(data) & 7) || size < kHeader * 4 || op > 3) return -1;
  Input in;
  in.op = op;
  in.base = V(data[0]) | V(data[1]) << 32;
  in.word_count = data[2]; in.range_count = data[3]; in.function_count = data[4];
  in.summary_count = data[5]; in.cell_count = data[6];
  const U capacity = data[7];
  const V record = op == 0 ? sizeof(SummaryOut) : op == 1 ? sizeof(Pair) : op == 2 ? sizeof(Access) : sizeof(Countdown);
  const V code_bytes = (V(in.word_count) * 4 + 7) & ~V(7);
  const V need = kHeader * 4ull + V(in.range_count) * sizeof(Range) + V(in.function_count) * sizeof(Function) +
      V(in.summary_count) * sizeof(Summary) + V(in.cell_count) * sizeof(Cell) + code_bytes + V(capacity) * record;
  if (need + kWorkspace > size || (in.base & 3) || in.range_count > 64 || in.cell_count > kMaxCells) return -1;
  auto* p = reinterpret_cast<uint8_t*>(data) + kHeader * 4;
  in.ranges = reinterpret_cast<const Range*>(p); p += in.range_count * sizeof(Range);
  in.functions = reinterpret_cast<const Function*>(p); p += in.function_count * sizeof(Function);
  in.summaries = reinterpret_cast<const Summary*>(p); p += in.summary_count * sizeof(Summary);
  in.cells = reinterpret_cast<const Cell*>(p); p += in.cell_count * sizeof(Cell);
  in.code = reinterpret_cast<const U*>(p); p += code_bytes;
  auto& s = *reinterpret_cast<Work*>(p + capacity * record);
  // Scratch holds whatever ran before. The rest is reset per function.
  __builtin_memset(s.frame_epoch, 0, sizeof(s.frame_epoch));
  s.epoch = 0;

  // A record table that fills up ends the batch before the function that did
  // not fit. The host resumes there, so no function is reported in part.
  U count = 0, skipped = 0, next = 0, partial = 0;
  bool full = false;
  const CellIndex cells(in, s);
  for (; next < in.function_count; ++next) {
    const U i = next, before = count;
    const auto& f = in.functions[i];
    if (f.last <= f.first || f.last > in.word_count) return -1;
    if (f.last - f.first > kMaxWords) { ++skipped; continue; }
    Scanner scan(in, s, i);
    scan.run();
    if (op == 0) {
      SummaryOut row;
      if (!scan.summary(row)) { partial += s.dropped; continue; }
      if (count == capacity) full = true;
      else reinterpret_cast<SummaryOut*>(p)[count++] = row;
    } else if (op == 1) {
      Binder binder{s, i, reinterpret_cast<Pair*>(p) + count, capacity - count};
      binder.run();
      full = binder.full;
      count += binder.count;
    } else if (op == 3) {
      for (U j = 0; j < s.timer_count && !full; ++j) if (s.timers[j].flags == 3) {
        if (count == capacity) full = true;
        else reinterpret_cast<Countdown*>(p)[count++] = s.timers[j];
      }
    } else {
      U touched = 0;
      for (U j = 0; j < s.field_count; ++j) cells.holding(s.fields[j], [&](U c) {
        U& flags = s.cell_flags[c];
        if (!flags) s.touched[touched++] = uint16_t(c);
        // A value comes before its mask, whichever of them is stored first.
        const auto at = [&](U k) { const Field& f = s.fields[k]; return place(f.kind, f.base, f.off).at; };
        const bool writes = s.field_flags[j] & Write;
        if (!flags || (writes && (!(flags & Write) || at(j) < at(s.cell_fields[c])))) s.cell_fields[c] = uint16_t(j);
        // Reset describes every write. One computed store clears it.
        const U all = flags | s.field_flags[j];
        const bool computed = ((flags & Write) && !(flags & Reset)) ||
            ((s.field_flags[j] & Write) && !(s.field_flags[j] & Reset));
        flags = computed ? all & ~U(Reset) : all;
      });
      full = touched > capacity - count;
      for (U j = 0; j < touched; ++j) {
        const U c = s.touched[j], k = s.cell_fields[c];
        // REG-STATE-KEY-MASK (tests/state-key-scan.test.mjs): a value and its
        // mask are one cell of 8 bytes. Say which half the instruction touches.
        const Field& f = s.fields[k];
        const V at = place(f.kind, f.base, f.off).at - place(in.cells[c].kind, in.cells[c].base, in.cells[c].off).at;
        if (!full) reinterpret_cast<Access*>(p)[count++] = {i, s.field_sites[k], c, s.cell_flags[c], U(at), f.span};
        s.cell_flags[c] = 0;
      }
      // REG-SAVED-VALUE-PARTS (PR #10232, tests/saved-value-answer.test.mjs): a
      // function that writes +0 and then +4 is listed at +0, so it was no writer
      // of an answer at +4. A write that reaches past the listed one follows as
      // a part of the same access. It is not another access: no vote counts it.
      for (U j = 0; j < s.field_count && !full; ++j) if (s.field_flags[j] & Write) cells.holding(s.fields[j], [&](U c) {
        const U k = s.cell_fields[c];
        const Field &f = s.fields[j], &listed = s.fields[k];
        const V at = place(f.kind, f.base, f.off).at, from = place(listed.kind, listed.base, listed.off).at;
        if (full || j == k || !listed.span || (f.span && at - from + f.span <= listed.span)) return;
        if (count == capacity) { full = true; return; }
        const V cell = place(in.cells[c].kind, in.cells[c].base, in.cells[c].off).at;
        reinterpret_cast<Access*>(p)[count++] = {i, s.field_sites[j], c, Part | Write, U(at - cell), f.span};
      });
    }
    if (full) { count = before; break; }
    partial += s.dropped;
  }
  if (full && !next) return -2;
  data[8] = count;
  data[9] = skipped;
  data[10] = next;
  data[11] = partial;
  return static_cast<int32_t>(count);
}
}
