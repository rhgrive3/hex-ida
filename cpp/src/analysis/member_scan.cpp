#include "hex_abi.hpp"
#include "arm64_logical_immediate.hpp"
#include "targets/arm64_decode.hpp"

#include <stddef.h>
#include <stdint.h>

// Rank hints from "label text <-> field of an object <-> function changing it".
//
// state_key_scan.cpp needs a field at a known global address. Most programs
// keep values inside objects ([x0,#0x30]), where only the offset is known. A
// status line, a dialog or a loader still reads that offset next to a readable
// label, and the function that changes the value reads, computes and stores
// the same offset. This scan records both halves; member_rank.cpp joins them.
//
// Values are bounded forward guesses over one function. An offset is not a
// type: a row is a reason to look, never proof of a field's meaning. No label
// is built into this file; the host passes the ones that match a question.
namespace {
using U = uint32_t;
using V = uint64_t;
using I = int64_t;

constexpr U kHeader = 16;               // u32 words
constexpr U kMaxWords = 16384;          // one function
constexpr U kMaxPending = 48;
constexpr U kMaxEvents = 16384;
constexpr U kMaxNodes = 8192;
constexpr U kNodeHeads = 4096;
constexpr U kMaxWrites = 1024;
constexpr U kMaxPieces = 1024;
constexpr U kSlots = 2048;              // four-byte stack slots around entry SP
constexpr U kOffsets = 16384;           // counted field offsets
constexpr U kParameters = 4;
constexpr U kPassed = 1024;
constexpr U kMaxBinds = 2048;           // one function

enum RangeKind : V { StringRange = 1, StateRange = 2 };
// How a stored value was derived from the loaded one.
enum Mod : uint8_t { Add = 1, Subtract = 2, AddConst = 4, Other = 8, FromArg = 16, Unrelated = 32, Derived = 64, Literal = 128 };
// Which amount a loaded value was changed by.
enum How : uint8_t { PlusArg = 1, MinusArg = 2, MinusOne = 4, ByFirst = 8, BySecond = 16 };
enum Tag : uint8_t { WriteRow = 1, TextRef = 2, InlineText = 3, TextObject = 4, ObjectArg = 5, Passed = 6, ShapeRow = 7 };
enum RowFlag : uint8_t { Vector = 1, Global = 2 };

struct Range { V kind, lo, hi; };
struct Function { U first, last; V va; };
struct Row {
  U function, site;                     // site: word index inside the function
  uint8_t tag, width, mod, flags;
  U length;                             // text bytes, or the writer's breadth
  V place;                              // offset, address or string VA
  uint8_t text[24];                     // text, or one u64: root, string VA; [8]: argument; shape: f32 score
};
struct Text { V address; U label; float weight; int8_t item, integer, real; uint8_t key; U pad; };
struct Inline { U function, site, label; float weight; };
struct Bind { U function, label; float weight; int8_t width; uint8_t flags; uint8_t kind, computed; V place, link; };
// root: address of the global pointer that led to the object, 0 if unknown.
// link: root of a field, or the callee of a keyed call.
// computed: for a field, one-based argument holding the object.
static_assert(sizeof(Range) == 24 && sizeof(Function) == 16 && sizeof(Row) == 48);
static_assert(sizeof(Text) == 24 && sizeof(Inline) == 16 && sizeof(Bind) == 32);
constexpr U kNoLabel = 0xffffffffu;

// Points of shape(), one row per "fact > over". Generated from open source
// games by scripts/fit-member-shape.py; do not edit by hand.
constexpr U kFacts = 19;
struct Step { uint8_t fact; U over; float weight; };
#include "member_shape_table.hpp"

enum Kind : uint8_t { None = 0, Const = 1, Field = 2, Stack = 3, Copy = 4 };
// Const: number or address v. Field: value of node, displaced by v. Stack:
// entry SP+v. Copy: bytes loaded from the string at v.
struct Value { V v = 0; U node = 0; uint8_t kind = None, mod = 0, address = 0, how = 0; };
inline bool same(const Value& a, const Value& b) {
  return a.kind == b.kind && a.node == b.node && a.v == b.v && a.mod == b.mod && a.address == b.address;
}
struct Registers { Value r[32], v[32]; };   // r[31] is SP

enum EventKind : uint8_t { Str, Load, Store, Call, Argument, StrArgument, FieldArgument, AddressArgument };
struct Event { U site; uint8_t kind, width, mod, vector; U node, label; V off; };
static_assert(sizeof(Event) == 24);
// node 0 is the global address space. Roots have no parent.
struct Node { U parent, next; V off; uint8_t kind; };
enum NodeKind : uint8_t { GlobalSpace, ArgumentNode, ResultNode, LoadNode, UnknownNode, ElementNode };
struct Write { V place; U node, site; uint8_t width, vector, mod; };
struct Edge { V target, from; U own, function; };
// One field in one function, for shape(). Indexed like nodes.
struct Use { uint8_t loads, stores, zeros, arguments, mod, how, width, vector; U site; };
struct Piece { V at, value; U space, site; uint8_t width, used; };

struct Work {
  Registers regs, pending[kMaxPending];
  U pending_at[kMaxPending];
  U pending_count;
  U forward_bits[kMaxWords / 32], back_bits[kMaxWords / 32];
  uint8_t writes_of[32], float_writes_of[32];
  Value saved[32], saved_floats[32];
  Value slots[kSlots];
  U slot_epoch[kSlots], epoch;
  Node nodes[kMaxNodes];
  Use uses[kMaxNodes];
  U heads[kNodeHeads], node_count;
  Write writes[kMaxWrites];
  U write_count;
  Piece pieces[kMaxPieces];
  U piece_count;
  Event events[kMaxEvents];
  U event_count;
  Bind binds[kMaxBinds];
  U bind_nodes[kMaxBinds], bind_count;
  U touched[kOffsets];
  Edge passed[kPassed];
  // A table was full: the function is known in part. REG-STATE-KEY-PARTIAL
  // (tests/member-label-scan.test.mjs): of 1025 fields changed by one function
  // the last was lost while the index still called itself complete.
  U dropped;
};
// Lent by the caller behind the output, so a scan owns no global state.
// WORKSPACE in member-label-wasm.js has the same size.
constexpr U kWorkspace = 1024 * 1024;
static_assert(sizeof(Work) <= kWorkspace && alignof(Work) == 8);

struct Input {
  U op;
  const Range* ranges; U range_count;
  const Function* functions; U function_count;
  const Text* texts; U text_count;
  const Inline* inlines; U inline_count;
  const U* code;
  U* counts;
};

inline bool in_range(const Input& in, V address, RangeKind kind) {
  for (U i = 0; i < in.range_count; ++i) {
    const auto& r = in.ranges[i];
    if (r.kind == kind && address >= r.lo && address < r.hi) return true;
  }
  return false;
}
const Text* find_text(const Input& in, V address) {
  U lo = 0, hi = in.text_count;
  while (lo < hi) {
    const U mid = (lo + hi) / 2;
    if (in.texts[mid].address < address) lo = mid + 1; else hi = mid;
  }
  return lo < in.text_count && in.texts[lo].address == address ? in.texts + lo : nullptr;
}

inline I sext(V x, U bits) { return static_cast<I>(x << (64 - bits)) >> (64 - bits); }
inline bool get(const U* bits, U i) { return bits[i / 32] >> (i % 32) & 1; }
inline void set(U* bits, U i) { bits[i / 32] |= 1u << (i % 32); }
inline bool is_jump(U w) { return (w & 0xfc000000u) == 0x14000000u; }
inline bool branch_target(U w, I& delta) {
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
// GP destination of a non-memory instruction; 32 for none.
inline U destination(U w) {
  if ((w & 0x0e000000u) == 0x0e000000u) {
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
  if ((w & 0x1c000000u) == 0x14000000u) return 32;
  // REG-INT-COMPARE (tests/float-convert-scan.test.mjs): in "ccmp w1, #3, #0, gt"
  // the low bits are flags. Read as a write of X0 they lost the object of
  // "if (kind == 3 && n > 0) this->gold += n".
  if ((w & 0x3fe00410u) == 0x3a400000u) return 32;
  // REG-STACK-MOVE (tests/float-convert-scan.test.mjs): "sub sp, sp, x9, uxtx"
  // and "and sp, x9, #-32" move the stack. Slots of the old frame are gone.
  if ((w & 31) == 31 && ((w & 0x3fe00000u) == 0x0b200000u || ((w & 0x1f800000u) == 0x12000000u && (w >> 29 & 3) != 3))) return 31;
  if ((w & 0x1f000000u) == 0x11000000u) return (w & 31) == 31 && (w & 0x20000000u) ? 32 : w & 31;
  return (w & 31) == 31 ? 32 : w & 31;
}

struct Output {
  void* rows; U capacity, count = 0; bool full = false;
  template <class T> T* next() {
    if (count == capacity) { full = true; return nullptr; }
    return static_cast<T*>(rows) + count++;
  }
};

struct CallRow { U function, site; V target; };
static_assert(sizeof(CallRow) == 16);
// Direct calls and tail calls of one function. No values are followed.
void calls_of(const Input& in, Output& out, U f) {
  const auto& fn = in.functions[f];
  for (U at = fn.first; at < fn.last; ++at) {
    const U w = in.code[at];
    if ((w & 0x7c000000u) != 0x14000000u) continue;
    const I to = I(at) + sext(w & 0x03ffffffu, 26);
    if (is_jump(w) && to >= I(fn.first) && to < I(fn.last)) continue;
    if (auto* r = out.next<CallRow>()) *r = {f, at - fn.first, fn.va + V(to - I(fn.first)) * 4}; else return;
  }
}

struct Scanner {
  const Input& in;
  Work& work;
  Output& out;
  U function, first, last;
  V va;
  bool dead = false;
  U calls = 0, unknowns = 0;

  Scanner(const Input& i, Work& w, Output& o, U f) : in(i), work(w), out(o), function(f),
    first(i.functions[f].first), last(i.functions[f].last), va(i.functions[f].va) {}

  // ---- value identities ----
  // REG-MEMBER-ROOT (tests/member-label-scan.test.mjs): player->exp and
  // enemy->exp may share the offset. When both functions load the same global
  // pointer first, the object is known to be the same one.
  V root(U n) const {
    const auto& x = work.nodes[n];
    return n && x.kind == LoadNode && !x.parent ? x.off : 0;
  }
  U node(uint8_t kind, U parent, V off) {
    auto& s = work;
    const U h = U((off * 0x9e3779b97f4a7c15ull >> 40) + parent * 0x9e3779b1u + kind * 0x85ebca6bu) % kNodeHeads;
    for (U i = s.heads[h]; i; i = s.nodes[i].next) {
      const auto& n = s.nodes[i];
      if (n.kind == kind && n.parent == parent && n.off == off) return i;
    }
    if (s.node_count == kMaxNodes) { s.dropped = 1; return 0; }
    const U id = s.node_count++;
    s.nodes[id] = {parent, s.heads[h], off, kind};
    s.uses[id] = {};
    s.heads[h] = id;
    return id;
  }
  U parameter(U n) const {
    const auto& x = work.nodes[n];
    return x.kind == ArgumentNode && x.off < kParameters ? U(x.off) + 1 : 0;
  }
  // The callee's argument k holds this object. member_rank.cpp carries the
  // global pointer over these edges: earn(player, n) uses [x0,#0x38].
  void passed(U site, V target) {
    if (!target) return;
    for (U k = 0; k < kParameters; ++k) {
      const auto& v = work.regs.r[k];
      if (v.kind != Field || v.v || v.mod) continue;
      const V from = root(v.node);
      const U own = parameter(v.node);
      if (!from && !own) continue;
      const V tag = target * 4 + k;
      auto& known = work.passed[(tag * 0x9e3779b97f4a7c15ull >> 32) % kPassed];
      if (known.target == tag && known.from == from && known.own == own && known.function == function + 1) continue;
      known = {tag, from, own, function + 1};
      Row* r = row(site, Passed, target);
      if (!r) return;
      r->width = uint8_t(k); r->text[8] = uint8_t(own);
      __builtin_memcpy(r->text, &from, 8);
    }
  }
  Value value_of(U id) const {
    Value v;
    if (id) { v.kind = Field; v.node = id; }
    return v;
  }

  void prepare() {
    auto& s = work;
    const U n = last - first;
    __builtin_memset(s.forward_bits, 0, sizeof(s.forward_bits));
    __builtin_memset(s.back_bits, 0, sizeof(s.back_bits));
    __builtin_memset(s.writes_of, 0, sizeof(s.writes_of));
    __builtin_memset(s.float_writes_of, 0, sizeof(s.float_writes_of));
    __builtin_memset(s.heads, 0, sizeof(s.heads));
    s.nodes[0] = {0, 0, 0, GlobalSpace};
    s.node_count = 1;
    for (U r = 0; r < 32; ++r) s.saved[r] = s.saved_floats[r] = s.regs.r[r] = s.regs.v[r] = {};
    for (U r = 0; r < 8; ++r) {
      s.regs.r[r] = value_of(node(ArgumentNode, 0, r));
      s.regs.v[r] = value_of(node(ArgumentNode, 0, 16 + r));
    }
    s.regs.r[31].kind = Stack;
    s.pending_count = s.write_count = s.piece_count = s.event_count = s.bind_count = s.dropped = 0;
    forget_stack();
    for (U i = 0; i < n; ++i) {
      const U w = in.code[first + i];
      I delta;
      if (branch_target(w, delta)) {
        const I to = I(i) + delta;
        if (to >= 0 && to < I(n)) set(delta > 0 ? s.forward_bits : s.back_bits, U(to));
        continue;
      }
      HexArm64MemAccess m;
      if (hex_arm64_memory_access(w, &m)) {
        if (m.base == 31 && !m.store) continue;                        // epilogue
        if (m.load && m.vector) { count_float(m.reg); if (m.pair) count_float(m.reg2); }
        if (m.load && !m.vector && !m.prefetch) {
          count_write(m.rmw ? m.result_reg : m.reg);
          if (m.pair) count_write(m.reg2);
        }
        if (m.mode == HEX_ARM64_MEM_MODE_PRE || m.mode == HEX_ARM64_MEM_MODE_POST) count_write(m.base);
      } else {
        count_write(destination(w));
        if ((w & 0x0e000000u) == 0x0e000000u && !float_compare(w) && destination(w) == 32) count_float(w & 31);
      }
    }
  }
  void forget_stack() {
    if (++work.epoch == 0) { __builtin_memset(work.slot_epoch, 0, sizeof(work.slot_epoch)); work.epoch = 1; }
  }
  Value* slot(V at, bool create) {
    const I off = I(at) + I(kSlots) * 2;
    if (off < 0 || off >= I(kSlots) * 4 || (off & 3)) return nullptr;
    const U i = U(off / 4);
    if (create) work.slot_epoch[i] = work.epoch;
    return work.slot_epoch[i] == work.epoch ? work.slots + i : nullptr;
  }
  void count_write(U r) { if (r >= 19 && r <= 28 && work.writes_of[r] < 2) ++work.writes_of[r]; }
  void count_float(U r) { if (r >= 8 && r <= 15 && work.float_writes_of[r] < 2) ++work.float_writes_of[r]; }
  void assign(U r, const Value& v) {
    if (r >= 31) return;
    work.regs.r[r] = v;
    if (r >= 19 && r <= 28 && work.writes_of[r] == 1) work.saved[r] = v;
  }
  void assign_float(U r, const Value& v) {
    work.regs.v[r] = v;
    if (r >= 8 && r <= 15 && work.float_writes_of[r] == 1) work.saved_floats[r] = v;
  }
  void stable_only() {
    auto& s = work;
    const Value sp = s.regs.r[31];
    for (U r = 0; r < 31; ++r) s.regs.r[r] = r >= 19 && r <= 28 && s.writes_of[r] == 1 ? s.saved[r] : Value{};
    s.regs.r[31] = sp;
    for (U r = 0; r < 32; ++r) s.regs.v[r] = r >= 8 && r <= 15 && s.float_writes_of[r] == 1 ? s.saved_floats[r] : Value{};
  }
  // REG-MEMBER-CLAMP (tests/member-label-scan.test.mjs): gold = min(gold+n,
  // 9999) joins "loaded value plus n" with a constant. Both arms describe one
  // update, so keep the changed value; otherwise every capped counter is lost.
  static void meet(Value& a, const Value& b) {
    if (same(a, b)) return;
    if (a.kind == Field && b.kind == Field && a.node == b.node && a.v == b.v) { a.mod |= b.mod; a.how |= b.how; return; }
    if (a.kind == Field && a.mod && b.kind != Field) { a.mod |= Other; return; }
    if (b.kind == Field && b.mod && a.kind != Field) { a = b; a.mod |= Other; return; }
    a = {};
  }
  static void meet(Registers& a, const Registers& b) {
    for (U r = 0; r < 32; ++r) { meet(a.r[r], b.r[r]); meet(a.v[r], b.v[r]); }
  }
  void remember(U at) {
    auto& s = work;
    for (U i = 0; i < s.pending_count; ++i) if (s.pending_at[i] == at) { meet(s.pending[i], s.regs); return; }
    // The target keeps only single-assignment registers, as the head
    // of a loop does. That is the precision of this scan and no lost record, so
    // `dropped` stays clear: 0.1% of all functions have so many open branches,
    // but they would mark half of all programs as read in part.
    if (s.pending_count == kMaxPending) return;
    s.pending_at[s.pending_count] = at;
    s.pending[s.pending_count++] = s.regs;
  }
  void enter(U at) {
    auto& s = work;
    if (get(s.back_bits, at)) { stable_only(); dead = false; }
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

  // ---- records ----
  Row* row(U site, Tag tag, V place) {
    Row* r = out.next<Row>();
    if (!r) return nullptr;
    *r = {};
    r->function = function; r->site = site; r->tag = tag; r->place = place;
    return r;
  }
  Event* event(U site, EventKind kind) {
    auto& s = work;
    if (in.op != 1) return nullptr;
    if (s.event_count == kMaxEvents) { s.dropped = 1; return nullptr; }
    auto& e = s.events[s.event_count++];
    e = {};
    e.site = site; e.kind = kind; e.label = kNoLabel;
    return &e;
  }
  void text_ref(U site, V address) {
    if (in.op == 0) { if (in_range(in, address, StringRange)) row(site, TextRef, address); return; }
    if (const Text* t = find_text(in, address))
      if (auto* e = event(site, Str)) { e->label = t->label; e->off = address; }
  }
  void use(U id, const Value* stored, U site, U width, bool vector) {
    if (in.op || !id) return;
    auto& u = work.uses[id];
    auto count = [](uint8_t& n) { if (n < 255) ++n; };
    u.width = uint8_t(width); u.vector = vector;
    if (!stored) { count(u.loads); return; }
    if (!u.stores) u.site = site;
    count(u.stores);
    if (stored->kind == Field && stored->node == id) {
      if ((stored->mod || stored->v) && !(u.mod & 15)) u.site = site;
      u.mod |= stored->mod & 15; u.how |= stored->how;
      if (stored->v) { u.mod |= AddConst; if (stored->v == ~V(0)) u.how |= MinusOne; }
    } else if (stored->kind == Const) { if (!stored->v) count(u.zeros); }
    else if (from(*stored, ArgumentNode)) count(u.arguments);
  }
  void touch(U n, V off) {
    if (in.op || !n || off >= kOffsets || work.touched[off] == function + 1) return;
    work.touched[off] = function + 1;
    ++in.counts[off];
  }
  void access(U site, bool store, U n, V off, U width, bool vector, uint8_t mod) {
    touch(n, off);
    if (auto* e = event(site, store ? Store : Load)) {
      e->node = n; e->off = off; e->width = uint8_t(width); e->vector = vector; e->mod = mod;
    }
    if (in.op || !store || !mod || mod == Literal) return;
    // REG-MEMBER-POINTER (tests/member-label-scan.test.mjs): a plain eight
    // byte store is nearly always a pointer being published. "Name" next to
    // [x0,#8] would list every constructor that sets a pointer at +8.
    if (width == 8 && !vector && (mod & (FromArg | Unrelated | Derived))) return;
    auto& s = work;
    for (U i = 0; i < s.write_count; ++i) {
      auto& w = s.writes[i];
      if (w.place == off && w.node == n && w.width == width && w.vector == uint8_t(vector)) {
        if ((mod & 15) && !(w.mod & 15)) w.site = site;
        w.mod |= mod;
        return;
      }
    }
    if (s.write_count == kMaxWrites) s.dropped = 1;
    else s.writes[s.write_count++] = {off, n, site, uint8_t(width), uint8_t(vector), mod};
  }
  bool place(const Value& p, I disp, U& n, V& off) const {
    if (p.kind == Const) {
      off = p.v + V(disp); n = 0;
      return in_range(in, off, StateRange);
    }
    if (p.kind != Field || (p.mod & ~AddConst)) return false;
    const I at = I(p.v) + disp;
    if (at < 0 || at > 0x100000) return false;
    n = p.node; off = V(at);
    return true;
  }

  // REG-MEMBER-ELEMENT (tests/member-shape.test.mjs): give(who, kind, n) is
  // who->ammo[kind] += n. The index is unknown, but a load and a store through
  // the same unchanged registers reach the same element. For shape() only: an
  // element has no fixed offset that a label elsewhere could be compared with.
  U element(const Value& p, const HexArm64MemAccess& m, I disp) {
    auto& s = work;
    if (p.kind == Const && !in_range(in, p.v, StateRange)) return 0;
    if (p.kind != Const && p.kind != Field) return 0;
    V id = p.v + V(disp) + (V(p.mod) << 32);
    if (m.indexed && m.reg2 < 31) {
      auto& x = s.regs.r[m.reg2];
      if (x.kind == None) x = value_of(node(UnknownNode, 0, V(m.reg2) << 32 | ++unknowns));
      id = (id * 0x9e3779b97f4a7c15ull) ^ (x.v * 31 + (V(x.node) << 40) + (V(x.mod) << 56) + (V(x.kind) << 62));
    }
    return node(ElementNode, p.kind == Field ? p.node : 0, id | V(1) << 63);
  }

  // ---- text built from immediates ----
  static bool printable(V value, U width) {
    bool ended = false;
    U length = 0;
    for (U i = 0; i < width; ++i) {
      const U c = U(value >> (8 * i)) & 255;
      if (!c) { ended = true; continue; }
      if (ended || c < 32 || c > 126) return false;
      ++length;
    }
    return length > 0;
  }
  void immediate(U site, const Value& base, U reg, I disp, U width, V value) {
    auto& s = work;
    if (width < 8) value &= (V(1) << (8 * width)) - 1;
    if (!printable(value, width)) return;
    if (s.piece_count == kMaxPieces) { s.dropped = 1; return; }
    U space = 0x80000000u | reg; V at = V(disp);
    if (base.kind == Stack) { space = 0; at += base.v; }
    else if (base.kind == Field) { space = base.node + 1; at += base.v; }
    else if (base.kind == Const) { space = 0x40000000u; at += base.v; }
    s.pieces[s.piece_count++] = {at, value, space, site, uint8_t(width), 0};
    if (space != 0x40000000u) if (auto* e = event(site, Str)) e->mod = 1;
  }
  // REG-MEMBER-INLINE (tests/member-label-scan.test.mjs): write("coins", v)
  // builds the short key with MOVZ/MOVK/STR/STRB, so "coins" is not a string
  // of the file. Join neighbouring stores of printable bytes, including the
  // overlapping halves compilers emit ("topr"+"ight"), up to the first NUL.
  void texts() {
    auto& s = work;
    for (U i = 0; i < s.piece_count; ++i) {
      if (s.pieces[i].used) continue;
      const Piece& a = s.pieces[i];
      constexpr U kSpan = 64, kMid = 24;
      uint8_t bytes[kSpan] = {}, known[kSpan] = {};
      I lo = kMid, hi = kMid;                                          // [lo, hi)
      U taken[12], taken_count = 0;
      for (U j = i; j < s.piece_count && j < i + 12; ++j) {
        const Piece& b = s.pieces[j];
        if (b.used || b.space != a.space || b.site - a.site > 24) continue;
        const I from = I(b.at - a.at + V(kMid)), to = from + b.width;
        if (from < 0 || to > I(kSpan)) continue;
        if (j != i) {
          if (from > hi || to < lo) continue;
          // REG-MEMBER-REUSE (tests/member-label-scan.test.mjs): "gold" and
          // then "coins" in one buffer must not read as "golds" and "coin".
          bool reuse = from < hi && to > lo && !(to > hi);
          for (I k = from; k < to; ++k) reuse |= known[k] && bytes[k] != uint8_t(b.value >> (8 * (k - from)));
          if (reuse) break;                                            // the buffer now holds another text
        }
        for (I k = from; k < to; ++k) { bytes[k] = uint8_t(b.value >> (8 * (k - from))); known[k] = 1; }
        if (from < lo) lo = from;
        if (to > hi) hi = to;
        taken[taken_count++] = j;
      }
      char text[24];
      U length = 0, letters = 0;
      for (I k = lo; k < hi && known[k] && bytes[k] && length < 24; ++k) {
        const uint8_t c = bytes[k], lower = c | 32;
        text[length++] = char(c);
        letters += lower >= 'a' && lower <= 'z';
      }
      if (letters < 2) continue;
      for (U k = 0; k < taken_count; ++k) s.pieces[taken[k]].used = 1;
      if (in.op) continue;
      const bool object = a.space == 0x40000000u;
      if (object && !in_range(in, a.at, StateRange)) continue;
      if (auto* r = row(a.site, object ? TextObject : InlineText, object ? a.at + V(lo - kMid) : 0)) {
        r->length = length;
        __builtin_memcpy(r->text, text, length);
      }
    }
  }
  void text_object(U site, V object, V string) {
    if (in.op || !in_range(in, object, StateRange) || !in_range(in, string, StringRange)) return;
    if (auto* r = row(site, TextObject, object)) __builtin_memcpy(r->text, &string, 8);
  }

  // ---- instructions ----
  void argument(U site, U position, const Value& v, bool vector) {
    if (v.kind != Field) return;
    const auto& n = work.nodes[v.node];
    Event* e;
    if (v.v && !(v.mod & ~AddConst) && position < 8) {
      e = event(site, AddressArgument);
      if (e) { e->node = v.node; e->off = v.v; }
    } else if (n.kind == LoadNode) {
      e = event(site, FieldArgument);
      if (e) { e->node = n.parent; e->off = n.off; }
    } else e = event(site, Argument);
    if (e) { e->width = uint8_t(position); e->mod = v.mod; e->vector = vector; }
  }
  void string_argument(U site, U position, V address) {
    if (const Text* t = find_text(in, address))
      if (auto* e = event(site, StrArgument)) { e->width = uint8_t(position); e->label = t->label; e->off = address; }
  }
  void call(U site, V target, bool tail) {
    auto& s = work;
    ++calls;
    if (in.op == 0) {
      passed(site, target);
      const auto& a = s.regs.r[0]; const auto& b = s.regs.r[1];
      if (a.kind == Const && b.kind == Const) text_object(site, a.v, b.v);
      for (U k = 0; k < 8; ++k) {
        const auto& v = s.regs.r[k];
        if (v.kind == Const && v.address && in_range(in, v.v, StateRange)) row(site, ObjectArg, v.v);
      }
    } else {
      if (auto* e = event(site, Call)) e->off = target;
      for (U k = 0; k < 8; ++k) {
        const auto& v = s.regs.r[k];
        if (v.kind != Const) { argument(site, k, v, false); continue; }
        const U before = s.event_count;
        string_argument(site, k, v.v);
        if (s.event_count == before && v.address && in_range(in, v.v, StateRange))
          if (auto* e = event(site, AddressArgument)) { e->off = v.v; e->width = uint8_t(k); }
      }
      for (U k = 0; k < 8; ++k) argument(site, 16 + k, s.regs.v[k], true);
      // Apple passes every variadic argument on the stack.
      for (U k = 0; k < 8 && s.regs.r[31].kind == Stack; ++k) if (const Value* v = slot(s.regs.r[31].v + 8 * k, false)) {
        if (v->kind == Field) argument(site, 32 + k, *v, false);
        else if (v->kind == Const) string_argument(site, 32 + k, v->v);
      }
    }
    if (tail) return;
    for (U r = 0; r <= 18; ++r) s.regs.r[r] = {};
    s.regs.r[30] = {};
    for (U r = 0; r < 32; ++r) if (r < 8 || r > 15) s.regs.v[r] = {};
    s.regs.r[0] = value_of(node(ResultNode, 0, target ? target : site));
    if (target) s.regs.v[0] = s.regs.r[0];
    forget_stack();
  }
  // A value that came out of memory or a getter, not one the caller handed in.
  bool kept(const Value& v) const { return from(v, LoadNode) || from(v, ElementNode) || from(v, ResultNode); }
  bool from(const Value& v, NodeKind kind) const { return v.kind == Field && work.nodes[v.node].kind == kind; }
  uint8_t amount(const Value& v, How how) const {
    if (!from(v, ArgumentNode)) return 0;
    const V k = work.nodes[v.node].off & 15;
    return uint8_t(how | (k == 0 ? ByFirst : k == 1 ? BySecond : 0));
  }
  Value combine(const Value& a, const Value& b, uint8_t op) const {
    Value v;
    // REG-MEMBER-COMMUTE (tests/member-shape.test.mjs): "amount + gold"
    // changes gold as much as "gold + amount"; follow the loaded side.
    const bool swap = op == Add && !kept(a) && kept(b);
    if (a.kind == Field && !swap) {
      v = a;
      v.mod |= b.kind == Const ? uint8_t(AddConst) : op;
      v.how |= amount(b, op == Subtract ? MinusArg : PlusArg);
    } else if (b.kind == Field) {
      v = b;
      v.mod |= op == Subtract ? uint8_t(Other) : a.kind == Const ? uint8_t(AddConst) : uint8_t(Add);
      v.how |= amount(a, PlusArg);
    }
    return v;
  }
  static Value either(const Value& a, const Value& b) {
    Value v = a.kind == Field && a.mod ? a : b.kind == Field && b.mod ? b : a.kind == Field ? a : b;
    if (v.kind != Field) return {};
    if (!same(a, b)) v.mod |= Other;
    return v;
  }
  static Value derived(Value v) {
    if (v.kind != Field) return {};
    v.mod |= Other;
    return v;
  }
  Value reg(U r) const {
    if (r != 31) return work.regs.r[r];
    Value zero; zero.kind = Const;
    return zero;
  }

  // REG-ATOMIC-EXCHANGE (tests/float-convert-scan.test.mjs): only LDADD adds.
  // SWP and CAS store the register they are given: "flag.exchange(1)" was
  // listed as an addition to the flag. Other operations change the value in a
  // way that is not followed. CASP stores a pair of registers.
  Value atomic(U self, const HexArm64MemAccess& m, bool second) const {
    Value old = value_of(self);
    const U from = second ? m.value_reg2 : m.value_reg;
    const Value given = from < 32 ? reg(from) : Value{};
    if (m.atomic_op == HEX_ARM64_ATOMIC_SWP || m.atomic_op == HEX_ARM64_ATOMIC_CASP || m.atomic_op == HEX_ARM64_ATOMIC_CAS) return given;
    if (m.atomic_op != HEX_ARM64_ATOMIC_LDADD) return derived(old);
    if (given.kind != Const) return combine(old, given, Add);
    old.v += m.size == 8 ? given.v : V(sext(given.v & 0xffffffffu, 32));
    return old;
  }

  void memory(U site, const HexArm64MemAccess& m) {
    auto& s = work;
    Value base;
    if (m.base == 0xff) { base.kind = Const; base.v = va + V(site) * 4; }
    else base = s.regs.r[m.base];
    const bool post = m.mode == HEX_ARM64_MEM_MODE_POST, fixed = m.has_disp && !m.indexed && !m.prefetch;
    const I disp = fixed && !post ? m.disp : 0;
    const U each = m.pair ? m.element_size : m.size, parts = m.pair ? 2 : 1;
    // REG-MEMBER-ATOMIC (tests/member-shape.test.mjs): the compiler's helper
    // for "ldadd w0, w0, [x1]" has the exact form of value += amount and is
    // called from everywhere; the other atomic updates count references. They
    // say nothing by their form. A label next to the field still counts.
    const bool form = !m.rmw && !(m.atomic_op >= HEX_ARM64_ATOMIC_EXCL_LOAD && m.atomic_op <= HEX_ARM64_ATOMIC_EXCL_STORE_PAIR);
    Value loaded[2];
    if (fixed && m.store && !m.load && !m.vector) for (U i = 0; i < parts; ++i) {
      const U r = i ? m.reg2 : m.reg;
      if (r < 31 && s.regs.r[r].kind == Const && !s.regs.r[r].address)
        immediate(site, base, m.base, disp + I(i * each), each, s.regs.r[r].v);
    }
    if (fixed && !in.op && m.store && !m.load && !m.pair && base.kind == Const) {
      const Value v = m.vector ? s.regs.v[m.reg] : reg(m.reg);
      if (v.kind == Copy) text_object(site, base.v + V(disp), v.v);
    }
    U n; V off;
    if (fixed && base.kind == Stack) {
      for (U i = 0; i < parts; ++i) {
        const U r = i ? m.reg2 : m.reg;
        const V at = base.v + V(disp + I(i * each));
        if (m.store && !m.load) { if (auto* p = slot(at, true)) *p = m.vector ? s.regs.v[r] : reg(r); }
        else if (m.load) { if (auto* p = slot(at, false)) loaded[i] = *p; }
      }
    } else if (fixed && m.load && !m.store && !m.pair && base.kind == Const && in_range(in, base.v + V(disp), StringRange)) {
      text_ref(site, base.v + V(disp));
      loaded[0].kind = Copy; loaded[0].v = base.v + V(disp);
    } else if (fixed && place(base, disp, n, off)) {
      for (U i = 0; i < parts; ++i, off += each) {
        const U r = i ? m.reg2 : m.reg;
        if (m.load && !m.store) {
          loaded[i] = value_of(node(LoadNode, n, off));
          if (form) use(loaded[i].node, nullptr, site, each, m.vector);
          access(site, false, n, off, each, m.vector, 0);
        } else if (m.store) {
          const U self = node(LoadNode, n, off);
          const Value v = m.rmw ? atomic(self, m, i != 0) : m.vector ? s.regs.v[r] : reg(r);
          uint8_t mod = Unrelated;
          if (v.kind == Field && self && v.node == self) mod = v.v ? uint8_t(v.mod | AddConst) : v.mod;
          else if (v.kind == Field && v.mod) mod = Derived;
          else if (v.kind == Const) mod = Literal;
          else if (v.kind == Field && work.nodes[v.node].kind == ArgumentNode) mod = FromArg;
          if (form) use(self, &v, site, each, m.vector);
          access(site, true, n, off, each, m.vector, mod);
        }
      }
    } else if (form && !m.prefetch && !m.pair && base.kind != Stack) {
      const U self = element(base, m, disp);
      if (self && m.load && !m.store) { loaded[0] = value_of(self); use(self, nullptr, site, each, m.vector); }
      else if (self && m.store) {
        const Value v = m.vector ? s.regs.v[m.reg] : reg(m.reg);
        use(self, &v, site, each, m.vector);
      }
    }
    if ((m.mode == HEX_ARM64_MEM_MODE_PRE || post) && m.base < 32) {
      Value v = base;
      // REG-INDEXED-BASE (tests/float-convert-scan.test.mjs): "ld1 {v0.4s}, [x0], x9"
      // moves X0 by an unknown amount. The next [x0,#48] is another place.
      if (m.indexed) v = {};
      else if (v.kind != None) v.v += V(I(m.disp));
      if (m.base == 31) s.regs.r[31] = v; else assign(m.base, v);
    }
    if (m.load && !m.prefetch) {
      const bool restore = m.base == 31;                               // see count in prepare()
      for (U i = 0; i < parts; ++i) {
        const U r = i ? m.reg2 : m.rmw && !m.vector ? m.result_reg : m.reg;
        if (m.vector) { if (restore) s.regs.v[r] = loaded[i]; else assign_float(r, loaded[i]); }
        else if (r < 31) { if (restore) s.regs.r[r] = loaded[i]; else assign(r, loaded[i]); }
      }
    }
    if (m.has_status_reg && m.status_reg < 31) assign(m.status_reg, {});
  }

  void scalar(U w) {
    auto& s = work;
    const U d = w & 31, n = w >> 5 & 31, m = w >> 16 & 31;
    const Value &a = s.regs.v[n], &b = s.regs.v[m];
    Value v;
    if ((w & 0xffbffc00u) == 0x1e204000u || (w & 0xffbffc00u) == 0x1e20c000u) v = a;       // FMOV, FABS
    else if ((w & 0xffbe7c00u) == 0x1e224000u) v = a;                                      // FCVT
    else if ((w & 0xffa0fc00u) == 0x1e202800u) v = combine(a, b, Add);
    else if ((w & 0xffa0fc00u) == 0x1e203800u) v = combine(a, b, Subtract);
    else if ((w & 0xffa0fc00u) == 0x1e200800u) v = derived(a.kind == Field ? a : b);       // FMUL
    else if ((w & 0xff200000u) == 0x1f000000u) {                                          // FMADD, FMSUB
      Value unknown;
      v = combine(s.regs.v[w >> 10 & 31], unknown, w & 0x8000u ? Subtract : Add);
    } else if ((w & 0xffa00c00u) == 0x1e200c00u || (w & 0xffa0cc00u) == 0x1e204800u) v = either(a, b);  // FCSEL, FMIN/FMAX
    else if ((w & 0x7f3ffc00u) == 0x1e220000u || (w & 0x7f3ffc00u) == 0x1e230000u) {      // SCVTF, UCVTF
      v = reg(n);
      if (v.kind != Field) v = {};
    } else if ((w & 0x7f20fc00u) == 0x1e200000u || (w & 0x5f200000u) == 0x1e000000u) {
      const U op = w >> 16 & 7;
      if (op <= 1 || op == 6) { assign(d, a); return; }
      if (op == 7) { assign_float(d, reg(n)); return; }
      if (op <= 3) { v = reg(n); if (v.kind != Field) v = {}; assign_float(d, v); return; }
      assign(d, {});
      return;
    } else if ((w & 0xbfbffc00u) == 0x0e21d800u || (w & 0xdfbffc00u) == 0x5e21d800u) v = a;   // SCVTF from a vector register
    else if (float_compare(w)) return;
    const U rd = destination(w);
    if (rd < 31) { assign(rd, {}); return; }
    assign_float(d, v);
  }

  void compute(U site, U w) {
    auto& s = work;
    if ((w & 0x0e000000u) == 0x0e000000u) { scalar(w); return; }
    const U d = w & 31, n = w >> 5 & 31, m = w >> 16 & 31;
    const bool wide = w >> 31;
    Value v;
    if ((w & 0x1f000000u) == 0x10000000u) {                          // ADR, ADRP
      const I imm = sext((V(w >> 5 & 0x7ffffu) << 2) | (w >> 29 & 3), 21);
      const V pc = va + V(site) * 4;
      v.kind = Const; v.address = 1;
      v.v = wide ? (pc & ~V(4095)) + V(imm << 12) : pc + V(imm);
      if (!wide) text_ref(site, v.v);
    } else if ((w & 0x1f800000u) == 0x12800000u && (w >> 29 & 3) != 1) {   // MOVN, MOVZ, MOVK
      const U shift = (w >> 21 & 3) * 16, op = w >> 29 & 3;
      const V bits = V(w >> 5 & 0xffff) << shift;
      if (op == 3) {
        if (d < 31 && s.regs.r[d].kind == Const) { v = s.regs.r[d]; v.v = (v.v & ~(V(0xffff) << shift)) | bits; }
      } else { v.kind = Const; v.v = op == 0 ? ~bits : bits; }
      if (!wide) v.v &= 0xffffffffu;
    } else if ((w & 0x1f000000u) == 0x11000000u) {                   // ADD/SUB immediate
      I imm = I(w >> 10 & 4095) << (w >> 22 & 1 ? 12 : 0);
      if (w >> 30 & 1) imm = -imm;
      if (!(w >> 23 & 1)) v = s.regs.r[n];
      if (v.kind == Copy) v = {};
      if (v.kind == Field && imm == -1) v.how |= MinusOne;
      if (v.kind == Field && !wide) v.mod |= AddConst;
      else if (v.kind != None) v.v += V(imm);
      if (v.kind == Const) {
        if (!wide) v.v &= 0xffffffffu;
        else if (d < 31 && v.address) text_ref(site, v.v);
      }
    } else if ((w & 0x1f200000u) == 0x0b000000u || (w & 0x1fe00000u) == 0x0b200000u) {     // ADD/SUB register
      const bool extended = w >> 21 & 1, sub = w >> 30 & 1;
      const Value a = extended ? s.regs.r[n] : reg(n), b = reg(m);
      if (a.kind == Const && b.kind == Const && !(w >> 10 & 63) && !extended) {
        v.kind = Const; v.v = sub ? a.v - b.v : a.v + b.v; v.address = a.address | b.address;
        if (!wide) v.v &= 0xffffffffu;
      } else if (a.kind != Stack && b.kind != Stack) v = combine(a, b, sub ? Subtract : Add);
    } else if ((w & 0x7fe0ffe0u) == 0x2a0003e0u) v = reg(m);         // MOV register
    else if ((w & 0x1fe00000u) == 0x1a800000u) {                     // CSEL family
      const Value a = reg(n), b = reg(m);
      if (same(a, b)) v = a;
      else { v = either(a, b); if ((w >> 10 & 3) == 1 && v.kind == Field) v.mod |= AddConst; }
    } else if ((w & 0x7f800000u) == 0x32000000u && n == 31) {        // ORR immediate from ZR
      V mask;
      if (hex::arm64::decode_arm64_bitmask_imm(w >> 22 & 1, w >> 10 & 63, w >> 16 & 63, wide, mask)) { v.kind = Const; v.v = mask; }
    } else if ((w & 0x7f800000u) == 0x13000000u || (w & 0x7f800000u) == 0x53000000u) {     // SBFM, UBFM
      v = s.regs.r[n];
      const U rotate = w >> 16 & 63, top = w >> 10 & 63;
      if (v.kind != Field) v = {};
      else if (rotate || (top != 7 && top != 15 && top != 31)) v.mod |= Other;
    } else if ((w & 0x1f000000u) == 0x1b000000u) {                   // MADD, MSUB
      Value unknown;
      const U ra = w >> 10 & 31;
      if (ra != 31 && s.regs.r[ra].kind == Field) v = combine(s.regs.r[ra], unknown, w >> 15 & 1 ? Subtract : Add);
      else v = derived(s.regs.r[n].kind == Field ? s.regs.r[n] : reg(m));
    } else if (n < 31) v = derived(s.regs.r[n]);
    const U rd = destination(w);
    if (rd == 31) s.regs.r[31] = v; else assign(rd, v);
  }

  void run() {
    prepare();
    auto& s = work;
    for (U at = 0; at < last - first; ++at) {
      const U w = in.code[first + at];
      if (dead || get(s.forward_bits, at) || get(s.back_bits, at)) enter(at);
      I delta;
      if (branch_target(w, delta)) {
        const I to = I(at) + delta;
        const bool inside = to >= 0 && to < I(last - first);
        if (inside && delta > 0) remember(U(to));
        if (is_jump(w)) {
          if (!inside) call(at, va + V(to) * 4, true);
          dead = true;
        }
        continue;
      }
      if ((w & 0xfc000000u) == 0x94000000u) { call(at, va + V(I(at) + sext(w & 0x03ffffffu, 26)) * 4, false); continue; }
      if ((w & 0xfffffc1fu) == 0xd63f0000u || (w & 0xfefff800u) == 0xd63f0800u) { call(at, 0, false); continue; }
      if ((w & 0xfffffc1fu) == 0xd65f0000u || (w & 0xfffffbffu) == 0xd65f0bffu || (w & 0xfffffc1fu) == 0xd61f0000u ||
          (w & 0xfefff800u) == 0xd61f0800u || (w & 0xffe0001fu) == 0xd4200000u) { dead = true; continue; }
      HexArm64MemAccess m;
      if (hex_arm64_memory_access(w, &m)) memory(at, m);
      else compute(at, w);
    }
    if (in.op == 0) { texts(); writes(); shape(); } else { inline_labels(); binds(); }
  }
  void writes() {
    const auto& s = work;
    U breadth = 0;
    for (U i = 0; i < s.write_count; ++i) breadth += (s.writes[i].mod & 15) != 0;
    for (U i = 0; i < s.write_count; ++i) {
      const auto& w = s.writes[i];
      Row* r = row(w.site, WriteRow, w.place);
      if (!r) return;
      const V from = root(w.node);
      __builtin_memcpy(r->text, &from, 8);
      r->text[8] = uint8_t(parameter(w.node));
      r->width = w.width; r->mod = w.mod; r->length = breadth;
      r->flags = uint8_t((w.vector ? Vector : 0) | (w.node ? 0 : Global));
    }
  }

  // ---- a value changed, without any text ----
  // Facts about one field in one function, in the order of kShape.
  void facts(U id, U stores, U updates, U* out) const {
    const auto& u = work.uses[id];
    const auto& n = work.nodes[id];
    const bool global = !n.parent && n.kind != ResultNode, item = n.kind == ElementNode;
    const U row[] = {stores, updates, last - first, calls, u.width, global || item ? 0u : U(n.off), (u.mod & 15) != 0,
      (u.how & PlusArg) != 0, (u.how & MinusArg) != 0, (u.how & MinusOne) != 0, u.arguments,
      (u.how & ByFirst) != 0, (u.how & BySecond) != 0, u.loads, u.stores, u.zeros, global,
      work.nodes[n.parent].kind == ArgumentNode && work.nodes[n.parent].off, item};
    static_assert(sizeof(row) == kFacts * sizeof(U));
    __builtin_memcpy(out, row, sizeof(row));
  }
  template <class Visit> void fields(Visit visit) const {
    const auto& s = work;
    U stores = 0, updates = 0;
    for (U i = 1; i < s.node_count; ++i) { stores += s.uses[i].stores != 0; updates += (s.uses[i].mod & 15) != 0; }
    for (U i = 1; i < s.node_count; ++i) if (s.uses[i].stores) {
      U x[kFacts];
      facts(i, stores, updates, x);
      visit(i, x);
    }
  }
  // REG-MEMBER-SHAPE (tests/member-shape.test.mjs): lose(player, n) in a
  // binary without a single useful string. Every program that keeps score has
  // small functions that add or subtract an argument in one 32-bit field.
  // kShape scores that form; it cannot tell which quantity the field is.
  void shape() {
#ifdef HEX_SHAPE_FACTS
    fields([&](U i, const U* x) { HEX_SHAPE_FACTS(function, i, x); });
#else
    float best = kShapeLeast;
    U chosen = 0;
    fields([&](U i, const U* x) {
      float score = 0;
      for (const auto& step : kShape) if (x[step.fact] > step.over) score += step.weight;
      if (score > best) { best = score; chosen = i; }
    });
    if (!chosen) return;
    const auto& u = work.uses[chosen];
    Row* r = row(u.site, ShapeRow, work.nodes[chosen].off);
    if (!r) return;
    r->width = u.width; r->mod = u.how; r->length = u.arguments;
    r->flags = uint8_t((u.vector ? Vector : 0) | (work.nodes[chosen].parent ? 0 : Global));
    __builtin_memcpy(r->text, &best, 4);
#endif
  }

  // ---- labels next to fields ----
  void inline_labels() {
    U lo = 0, hi = in.inline_count;
    while (lo < hi) {
      const U mid = (lo + hi) / 2;
      if (in.inlines[mid].function < function) lo = mid + 1; else hi = mid;
    }
    for (U i = 0; i < work.event_count; ++i) {
      auto& e = work.events[i];
      if (e.kind != Str || !e.mod) continue;
      e.kind = Argument; e.mod = 0; e.width = 0xff;                    // not text unless listed
      for (U j = lo; j < in.inline_count && in.inlines[j].function == function; ++j) if (in.inlines[j].site == e.site) {
        e.kind = Str; e.label = in.inlines[j].label; e.width = 0xff;
        e.off = j;
        break;
      }
    }
  }
  float label_weight(const Event& e) const {
    return e.width == 0xff && e.kind == Str ? in.inlines[e.off].weight : find_text(in, e.off)->weight;
  }
  void bind(const Event& e, bool known, U label, float weight) {
    auto& s = work;
    if (!e.node && !e.off) return;
    const int8_t width = known ? int8_t(e.width) : int8_t(-1);
    for (U i = 0; i < s.bind_count; ++i) {
      auto& b = s.binds[i];
      if (b.kind == 0 && b.label == label && b.place == e.off && s.bind_nodes[i] == e.node && b.width == width &&
          (b.flags & Vector) == (e.vector ? Vector : 0)) {
        if (weight > b.weight) b.weight = weight;
        return;
      }
    }
    if (s.bind_count == kMaxBinds) { s.dropped = 1; return; }
    s.bind_nodes[s.bind_count] = e.node;
    s.binds[s.bind_count++] = {function, label, weight, width,
      uint8_t((e.vector ? Vector : 0) | (e.node ? 0 : Global)), 0, uint8_t(parameter(e.node)), e.off, root(e.node)};
  }
  // A value argument repeats an access; use the width of that access.
  void bind_argument(U at, U label, float weight) {
    const auto& s = work;
    const auto& e = s.events[at];
    if (e.kind == FieldArgument) for (U j = at; j--;) {
      const auto& p = s.events[j];
      if ((p.kind == Load || p.kind == Store) && p.node == e.node && p.off == e.off) { bind(p, true, label, weight); return; }
    }
    bind(e, false, label, weight);
  }
  void binds() {
    auto& s = work;
    for (U h = 0; h < s.event_count; ++h) {
      const Event e = s.events[h];
      if ((e.kind != Str && e.kind != StrArgument) || e.label == kNoLabel) continue;
      const float weight = label_weight(e);
      if (e.kind == StrArgument) same_call(h, e, weight);
      for (U back = 0; back < 2; ++back) {
        const U limit = back ? 10 : 14;
        float fade = weight * 0.62f;
        U seen = 0, calls = 0;
        for (U j = h; seen < limit && calls < 4;) {
          if (back ? j == 0 : j + 1 >= s.event_count) break;
          j = back ? j - 1 : j + 1;
          const auto& q = s.events[j];
          // REG-MEMBER-BEFORE (tests/member-label-scan.test.mjs): a call
          // consumes what was loaded before it. In write("coins",[+0x30]);
          // write("food",[+0x40]) the food label is weaker for +0x30.
          if (q.kind == Call) { if (++calls > 1 || back) fade *= 0.75f; }
          // REG-MEMBER-BOUNDARY (tests/member-label-scan.test.mjs): in
          // draw("Gold",p->gold); draw("Food",p->food) the second label ends
          // the reach of the first, or both name both fields.
          if ((q.kind == Str || q.kind == StrArgument) && q.label == kNoLabel) break;
          if (q.kind != Load && q.kind != Store && q.kind != AddressArgument) continue;
          bind(q, q.kind != AddressArgument, e.label, fade);
          fade *= 0.8f;
          ++seen;
        }
      }
    }
    for (U i = 0; i < s.bind_count; ++i) if (auto* b = out.next<Bind>()) *b = s.binds[i]; else return;
  }
  void same_call(U h, const Event& e, float weight) {
    auto& s = work;
    const Text& text = *find_text(in, e.off);
    U from = h, to = h, values = 0;
    while (from && s.events[from - 1].site == e.site) --from;
    while (to < s.event_count && s.events[to].site == e.site) ++to;
    bool computed = false;
    for (U j = from; j < to; ++j) {
      const auto& q = s.events[j];
      values += q.kind == FieldArgument || q.kind == AddressArgument;
      computed |= q.kind == Argument && q.width == e.width + 1 && (q.mod & 15);
    }
    for (U j = from; j < to; ++j) {
      const auto& q = s.events[j];
      if (q.kind != FieldArgument && q.kind != AddressArgument) continue;
      if (text.item >= 0) {
        // REG-MEMBER-FORMAT (tests/member-label-scan.test.mjs): "HP:%d MP:%d"
        // names two arguments. Bind the conversion that follows the label,
        // in its register (AAPCS64) or stack (Apple variadic) position.
        const bool match = q.width == 32 + U(text.item) ||
          (text.integer >= 0 && q.width == e.width + 1 + U(text.integer)) ||
          (text.real >= 0 && q.width == 16 + U(text.real));
        if (match) bind_argument(j, e.label, weight);
      } else bind_argument(j, e.label, values == 1 ? weight : weight * 0.7f);
    }
    if (!text.key || s.events[from].kind != Call) return;
    if (s.bind_count == kMaxBinds) { s.dropped = 1; return; }
    s.bind_nodes[s.bind_count] = kNoLabel;
    s.binds[s.bind_count++] = {function, e.label, weight, 0, 0, 1, uint8_t(computed), e.site, s.events[from].off};
  }
};
}  // namespace

extern "C" {
// header: [0] code words, [1] ranges, [2] functions, [3] texts, [4] inlines,
// [5] output capacity. Output: [8] records, [9] skipped oversized functions,
// [10] first function not scanned, [11] functions known in part (full table).
// Tables follow in that order, then code, output, [op 0: offset counts], Work.
// op 0: Row per write, string reference and text object. op 1: Bind per label
// and field near it. op 2: CallRow per direct call. Functions are contiguous slices of the packed code.
HEX_WASM_EXPORT("hex_member_scan")
int32_t hex_member_scan(uint32_t* data, uint32_t size, uint32_t op) {
  if (!data || (reinterpret_cast<uintptr_t>(data) & 7) || size < kHeader * 4 || op > 2) return -1;
  Input in;
  in.op = op;
  const U words = data[0], capacity = data[5];
  in.range_count = data[1]; in.function_count = data[2]; in.text_count = data[3]; in.inline_count = data[4];
  const V record = op == 0 ? sizeof(Row) : op == 1 ? sizeof(Bind) : sizeof(CallRow);
  const V code_bytes = (V(words) * 4 + 7) & ~V(7);
  const V want = V(kHeader) * 4 + V(in.range_count) * sizeof(Range) + V(in.function_count) * sizeof(Function) +
    V(in.text_count) * sizeof(Text) + V(in.inline_count) * sizeof(Inline) + code_bytes + V(capacity) * record +
    (op ? 0 : V(kOffsets) * 4) + kWorkspace;
  if (want != size) return -1;
  auto* p = reinterpret_cast<uint8_t*>(data + kHeader);
  in.ranges = reinterpret_cast<const Range*>(p); p += in.range_count * sizeof(Range);
  in.functions = reinterpret_cast<const Function*>(p); p += in.function_count * sizeof(Function);
  in.texts = reinterpret_cast<const Text*>(p); p += in.text_count * sizeof(Text);
  in.inlines = reinterpret_cast<const Inline*>(p); p += in.inline_count * sizeof(Inline);
  in.code = reinterpret_cast<const U*>(p); p += code_bytes;
  Output out{p, capacity}; p += V(capacity) * record;
  in.counts = nullptr;
  if (!op) { in.counts = reinterpret_cast<U*>(p); __builtin_memset(p, 0, V(kOffsets) * 4); p += V(kOffsets) * 4; }
  auto& work = *reinterpret_cast<Work*>(p);
  for (U i = 0; i < in.function_count; ++i) {
    const auto& f = in.functions[i];
    if (f.first >= f.last || f.last > words || (f.va & 3) || (i && f.first < in.functions[i - 1].last)) return -1;
  }
  for (U i = 1; i < in.text_count; ++i) if (in.texts[i].address <= in.texts[i - 1].address) return -1;
  for (U i = 1; i < in.inline_count; ++i) if (in.inlines[i].function < in.inlines[i - 1].function) return -1;
  __builtin_memset(work.slot_epoch, 0, sizeof(work.slot_epoch));
  __builtin_memset(work.touched, 0, sizeof(work.touched));
  __builtin_memset(work.passed, 0, sizeof(work.passed));
  work.epoch = 0;
  U skipped = 0, next = 0, partial = 0;
  for (; next < in.function_count; ++next) {
    const auto& f = in.functions[next];
    if (f.last - f.first > kMaxWords) { ++skipped; continue; }
    const U before = out.count;
    if (op == 2) calls_of(in, out, next);
    else { Scanner(in, work, out, next).run(); partial += work.dropped; }
    if (out.full) {
      out.count = before;
      // The rows are dropped, so the offsets must not count twice either.
      if (!op) for (U i = 0; i < kOffsets; ++i) if (work.touched[i] == next + 1) --in.counts[i];
      if (op != 2) partial -= work.dropped;
      break;
    }
  }
  if (out.full && !next) return -2;
  data[8] = out.count;
  data[9] = skipped;
  data[10] = next;
  data[11] = partial;
  return static_cast<int32_t>(out.count);
}
}
