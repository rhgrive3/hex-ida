#include "hex_abi.hpp"
#include "member_edges.hpp"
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
using namespace hex::member;
using U = uint32_t;
using V = uint64_t;
using I = int64_t;

constexpr U kHeader = 16;               // u32 words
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
enum Tag : uint8_t { WriteRow = 1, TextRef = 2, InlineText = 3, TextObject = 4, ObjectArg = 5, Passed = 6, ShapeRow = 7, CallEdge = 8 };
enum RowFlag : uint8_t { Vector = 1, Global = 2, Indexed = 4, Indirect = 8 };
constexpr uint8_t kMaskedForm = 32;      // ShapeRow.mod: the value is kept XORed with a key beside it

struct Range { V kind, lo, hi; };
struct Function { U first, last; V va; };
struct Row {
  U function, site;                     // site: word index inside the function
  uint8_t tag, width, mod, flags;
  U length;                             // text bytes, or the writer's breadth
  V place;                              // offset, address or string VA
  uint8_t text[24];                     // text, or one u64: root, string VA; [8]: argument; shape: f32 score
};
struct Text { V address; U label; float weight; int8_t item, integer, real; uint8_t key; U indirect; };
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

enum Kind : uint8_t { None = 0, Const = 1, Field = 2, Stack = 3, Copy = 4, Index = 5 };
// Const: number or address v. Field: value of node, displaced by v. Stack:
// entry SP+v. Copy: bytes loaded from the string at v.
// 2g-1..4 (tests/pinpoint-3d-generic.test.mjs): X0 dependence is
// independent of the field being updated, stack aliases and exact identity.
// Only the low four modification bits belong to a Value. Higher bits label rows.
static_assert((Add | Subtract | AddConst | Other) == 15);
struct Value {
  V v = 0;
  V node : 13 = 0, expr : 13 = 0, generation : 15 = 0, kind : 3 = None,
    mod : 4 = 0, x0_taint : 1 = 0, address : 1 = 0, negated : 1 = 0, mixed : 1 = 0, how : 5 = 0,
    factor : 4 = 0; // one-based argument in an FP product whose other operand is a load
};
constexpr U kUntouched = 15; // `factor` of a RejoinedNode; arguments go to 8
inline bool same(const Value& a, const Value& b) {
  return a.x0_taint == b.x0_taint && a.factor == b.factor && a.generation == b.generation && a.mixed == b.mixed &&
    a.kind == b.kind && a.node == b.node && a.v == b.v && a.mod == b.mod && a.address == b.address &&
    a.negated == b.negated && a.expr == b.expr && a.how == b.how;
}
// REG-MEMBER-UPPER-SP-DISJOINT / OVERLAP (pinpoint-3d-generic.test.mjs).
// FMOV Vd.D[1],Xn can carry SP+32 independently of the low lane. Track
// only frame aliases here, never an exact index or field for the high lane.
constexpr uint16_t kUnknownStack = 0xffff;
constexpr U kStackBias = kSlots * 2 + 1;
struct Registers {
  Value r[32], v[32];   // r[31] is SP
  uint16_t upper_stack[32]; // 0 absent, biased entry-SP offset, or unknown
};

enum EventKind : uint8_t { Str, Load, Store, Call, Argument, StrArgument, FieldArgument, AddressArgument };
struct Event { U site; uint8_t kind, width, mod, vector; U node, label; V off; };
static_assert(sizeof(Event) == 24);
// node 0 is the global address space. Roots have no parent.
// Each instruction advances generation at most once. Keep Value at 16 bytes.
static_assert(kMaxNodes <= (1 << 13) && kMaxFunctionWords < (1 << 15) && sizeof(Value) == 16);
constexpr uint8_t kNodeUsesX1 = 1;
struct Node { V off; uint16_t parent, next; uint8_t kind, selector, width, flags; };
static_assert(sizeof(Node) == 16);
enum NodeKind : uint8_t { GlobalSpace, ArgumentNode, ResultNode, LoadNode, ElemNode, ExpressionNode, ConstantNode, GlobalArrayNode, VersionNode, WidthNode, UnknownNode, ElementNode, MaskedNode, RejoinedNode };
constexpr U kSpills = 48;
struct Spill { Value value; int32_t at; U width; };
struct Frame { Spill entries[kSpills]; U count; };
struct Write { V place; U node, site; uint8_t width, vector, mod; };
struct Edge { V target, from; U own, function; };
// One field in one function, for shape(). Indexed like nodes.
struct Use { uint8_t loads, stores, zeros, arguments, mod, how, width, vector; U site; };
struct Piece { V at, value; U space, site; uint8_t width, used; };

struct Work {
  Registers regs, pending[kMaxPending];
  U pending_at[kMaxPending];
  U pending_count;
  U forward_bits[kMaxFunctionWords / 32], back_bits[kMaxFunctionWords / 32];
  uint8_t writes_of[32], float_writes_of[32];
  Value saved[32], saved_floats[32];
  Frame frame, frames[kMaxPending];
  U slot_escaped[kSlots / 32];
  uint16_t loop_end[kMaxFunctionWords];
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
};
// Lent by the caller behind the output, so a scan owns no global state.
// WORKSPACE in member-label-wasm.js has the same size.
constexpr U kWorkspace = 1024 * 1024;
static_assert(sizeof(Work) == 1008760 && sizeof(Work) <= kWorkspace && alignof(Work) == 8);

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
// T1-B6 (tests/pinpoint-3d-generic.test.mjs): &slot and *slot can
// coexist at the same VA. Both passes order the table by (VA, indirection).
bool precedes(const Text& t, V address, U indirect) {
  return t.address < address || (t.address == address && t.indirect < indirect);
}
const Text* find_text(const Input& in, V address, bool indirect = false) {
  U lo = 0, hi = in.text_count;
  while (lo < hi) {
    const U mid = (lo + hi) / 2;
    if (precedes(in.texts[mid], address, indirect)) lo = mid + 1; else hi = mid;
  }
  return lo < in.text_count && in.texts[lo].address == address && in.texts[lo].indirect == indirect ? in.texts + lo : nullptr;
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
  // T1-B3 (tests/pinpoint-3d-generic.test.mjs): SUB SP,SP,X3 writes
  // SP in extended form. The flag-setting encoding writes ZR instead.
  if ((w & 0x1f000000u) == 0x11000000u || (w & 0x1fe00000u) == 0x0b200000u)
    return (w & 31) == 31 && (w & 0x20000000u) ? 32 : w & 31;
  // T1-B3: AND/ORR/EOR immediate may write SP. ANDS writes ZR.
  if ((w & 0x1f800000u) == 0x12000000u && (w >> 29 & 3) != 3) return w & 31;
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
constexpr U kNegative = 0x80000000u;     // CallRow.site: the callee receives a negative amount
constexpr U kNoAmount = 0x40000000u;     // CallRow.site: which register holds the amount is not known
// REG-MEMBER-PAYMENT (tests/member-masked-value.test.mjs): pay() is
// add(money, -price). Both callers of add() change the money, but only the
// other one is where it grows. Follow the register with the amount (Text.item)
// back over plain instructions. add(table, 0, -10) takes the amount in W2: the
// W1 before it says nothing.
bool negative_amount(const Input& in, U first, U at, U r) {
  for (U steps = 0; at > first && steps < 12; ++steps) {
    const U w = in.code[--at];
    I delta;
    HexArm64MemAccess m;
    if (branch_target(w, delta) || (w & 0xfc000000u) == 0x94000000u || (w & 0xfe000000u) == 0xd6000000u) return false;
    if (hex_arm64_memory_access(w, &m)) {
      if (m.load && !m.vector && (m.reg == r || (m.pair && m.reg2 == r) || (m.rmw && m.result_reg == r))) return false;
      continue;
    }
    if (destination(w) != r) continue;
    if ((w & 0x7fe0ffe0u) == 0x2a0003e0u) { r = w >> 16 & 31; continue; }                          // MOV
    return (w & 0x7f2003e0u) == 0x4b0003e0u || (w & 0x7f800000u) == 0x12800000u;                  // NEG, MOVN
  }
  return false;
}
// Direct calls and tail calls of one function. No values are followed. With
// a text table, only calls of the addresses in it.
void calls_of(const Input& in, Output& out, U f) {
  const auto& fn = in.functions[f];
  for (U at = fn.first; at < fn.last; ++at) {
    const U w = in.code[at];
    if ((w & 0x7c000000u) != 0x14000000u) continue;
    const I to = I(at) + sext(w & 0x03ffffffu, 26);
    if (is_jump(w) && to >= I(fn.first) && to < I(fn.last)) continue;
    const V target = fn.va + V(to - I(fn.first)) * 4;
    const Text* t = in.text_count ? find_text(in, target) : nullptr;
    if (in.text_count && !t) continue;
    const U sign = !t ? 0 : t->item < 0 || t->item > 7 ? kNoAmount : negative_amount(in, fn.first, at, U(t->item)) ? kNegative : 0;
    if (auto* r = out.next<CallRow>()) *r = {f, (at - fn.first) | sign, target}; else return;
  }
}

struct Scanner {
  const Input& in;
  Work& work;
  Output& out;
  U function, first, last;
  V va;
  bool dead = false;
  U generation = 0, calls = 0, unknowns = 0, loop_budget = kMaxFunctionWords * 2;
  // REG-STATE-KEY-PARTIAL (tests/member-label-scan.test.mjs): the
  // 1025th write or a tracking limit marks this function partial once.
  bool all_escaped = false, partial = false;
  U edges[6], edge_count = 0;
  bool prepared = false;
  U resume = 0;                          // last word of a loop followed as a whole

  Scanner(const Input& i, Work& w, Output& o, U f) : in(i), work(w), out(o), function(f),
    first(i.functions[f].first), last(i.functions[f].last), va(i.functions[f].va) {}

  // ---- value identities ----
  // REG-MEMBER-ROOT (tests/member-label-scan.test.mjs): player->exp and
  // enemy->exp may share the offset. When both functions load the same global
  // pointer first, the object is known to be the same one.
  V root(U n) const {
    while (work.nodes[n].kind == ElemNode) n = work.nodes[n].parent;
    const auto& x = work.nodes[n];
    return n && (x.kind == LoadNode || x.kind == GlobalArrayNode) && !x.parent ? x.off : 0;
  }
  U node(uint8_t kind, U parent, V off, uint8_t width = 0) {
    auto& s = work;
    const U h = U((off * 0x9e3779b97f4a7c15ull >> 40) + parent * 0x9e3779b1u + kind * 0x85ebca6bu) % kNodeHeads;
    for (U i = s.heads[h]; i; i = s.nodes[i].next) {
      const auto& n = s.nodes[i];
      if (n.kind == kind && n.parent == parent && n.off == off && n.width == width) return i;
    }
    if (s.node_count == kMaxNodes) { partial = true; return 0; }
    const U id = s.node_count++;
    uint8_t flags = s.nodes[parent].flags & kNodeUsesX1;
    if (kind == ArgumentNode && off == 1) flags |= kNodeUsesX1;
    s.nodes[id] = {off, uint16_t(parent), uint16_t(s.heads[h]), kind, 0, width, flags};
    s.uses[id] = {};
    s.heads[h] = id;
    return id;
  }
  U parameter(U n) const {
    const auto& x = work.nodes[n];
    return x.kind == ArgumentNode && x.off < kParameters ? U(x.off) + 1 : 0;
  }
  // #10229/5077962433 (tests/pinpoint-3d-generic.test.mjs): for
  // [X0 + X2*4 + 48] it is the array base, not the index, that receives
  // the caller's X0 displacement. Never follow through a pointer load.
  U base_parameter(U n) const {
    const auto& x = work.nodes[n];
    return parameter(x.kind == ElemNode ? x.parent : n);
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

  // REG-MEMBER-INDEXED (tests/pinpoint-3d-generic.test.mjs). Intern
  // instruction trees, not hashes or simplified arithmetic. Keep all width,
  // extension, shift and sign bits. Unknown operands never share a key.
  U identity(const Value& v) {
    if (v.expr) return v.expr;
    if (v.kind == Const) return node(ConstantNode, 0, v.v);
    if (v.kind != Field || (v.mod & ~AddConst)) return 0;
    // T1-B2 (tests/pinpoint-3d-generic.test.mjs): after a byte store
    // into an index, reloading it must not name the previous element.
    // Version the index value, not the field used for read/modify/write.
    const U source = v.generation ? node(VersionNode, v.node, v.generation) : U(v.node);
    if (!source || (!v.mod && !v.v)) return source;
    return v.v ? node(ExpressionNode, source, v.v, 1) : 0;
  }
  Value expression(Value v, U opcode, U left, U right = 0, U third = 0) {
    if (!left) return {};
    v.expr = uint16_t(node(ExpressionNode, left, V(opcode) << 32 | V(third) << 16 | right));
    if (!v.expr) return {};
    // T1-B5: a fused stride can hide X1 in any operand of an expression.
    work.nodes[v.expr].flags |= work.nodes[right].flags | work.nodes[third].flags;
    if (v.kind != Field) v.kind = Index;
    return v;
  }
  // T1-B2 (tests/pinpoint-3d-generic.test.mjs): CSEL W1,W1,W1 and
  // STR/LDR W1 discard high bits. LDRSW and LDR W read the same field
  // but can select different elements. Change only the index identity.
  Value narrow(Value v, U bytes, U sign_to = 0) {
    if (v.kind == Const) {
      v.address = 0;
      v.v &= (V(1) << (bytes * 8)) - 1;
      if (sign_to) {
        v.v = V(sext(v.v, bytes * 8));
        if (sign_to == 4) v.v = U(v.v);
      }
    } else if (v.kind == Stack) v.mod = Other;
    else if (const U source = identity(v)) {
      v.expr = node(WidthNode, source, sign_to, uint8_t(bytes));
      if (!v.expr) return {};
    }
    return v;
  }
  // T1-B1 REG-MEMBER-POINTER (tests/member-label-scan.test.mjs):
  // LDR X8; ADD X8,X8,X1,LSL #2; STR X8 is still an arithmetic update.
  // Only use the parallel element identity when forming a memory address.
  Value as_base(Value v) const {
    if (v.expr && work.nodes[v.expr].kind == ElemNode) {
      v.node = v.expr; v.expr = 0; v.mod = 0; v.how = 0;
    }
    return v;
  }
  bool pointer(const Value& v) const {
    if (v.kind == Const) return v.address == 1 && in_range(in, v.v, StateRange);
    return v.kind == Field && !v.expr && !(v.mod & ~AddConst) &&
      (from(v, ArgumentNode) || from(v, LoadNode) || from(v, ResultNode) || from(v, ElemNode));
  }
  Value element(const Value& base, const Value& index, U option, U shift) {
    if (!pointer(base)) return {};
    const U key = identity(index);
    if (!key) return {};
    const U parent = base.kind == Const ? node(GlobalArrayNode, 0, base.v) : base.node;
    if (!parent) return {};
    const U id = node(ElemNode, parent, key | (option << 16) | (shift << 24) | (V(base.generation) << 32));
    if (!id) return {};
    Value v = value_of(id);
    if (base.kind == Field) v.v = base.v;
    // T1-B5 (tests/pinpoint-3d-generic.test.mjs): X1 LSL #4 selects
    // exactly as UXTX. An unsupported stride must never count as +0.
    // Nested or fused selectors still depend on X1, even when a single
    // shift cannot represent the complete index (wrongNested, wrongFused).
    work.nodes[id].flags |= work.nodes[key].flags;
    if (work.nodes[id].flags & kNodeUsesX1) {
      const bool supported = from(base, ArgumentNode) && parameter(parent) == 1 && !base.mod &&
        parameter(key) == 2 && shift < kMaxScale && (option == 2 || option == 3 || option == 6 || option == 7);
      work.nodes[id].selector = supported ? uint8_t(shift + 1) : kUnsupportedScale;
    }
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
    s.nodes[0] = {0, 0, 0, GlobalSpace, 0, 0, 0};
    s.node_count = 1;
    __builtin_memset(s.regs.upper_stack, 0, sizeof(s.regs.upper_stack));
    for (U r = 0; r < 32; ++r) s.saved[r] = s.saved_floats[r] = s.regs.r[r] = s.regs.v[r] = {};
    for (U r = 0; r < 8; ++r) {
      s.regs.r[r] = value_of(node(ArgumentNode, 0, r));
      s.regs.v[r] = value_of(node(ArgumentNode, 0, 16 + r));
    }
    // T1-B5: LDR X0,[X0,#24] starts a new object, as does a call result.
    s.regs.r[0].x0_taint = 1;
    s.regs.r[31].kind = Stack;
    s.pending_count = s.write_count = s.piece_count = s.event_count = s.bind_count = 0;
    s.frame.count = 0;
    __builtin_memset(s.slot_escaped, 0, sizeof(s.slot_escaped));
    for (U i = 0; i < n; ++i) {
      const U w = in.code[first + i];
      I delta;
      if (branch_target(w, delta)) {
        const I to = I(i) + delta;
        if (to >= 0 && to < I(n)) {
          set(delta > 0 ? s.forward_bits : s.back_bits, U(to));
          if (delta <= 0) s.loop_end[to] = uint16_t(i);
        }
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
  // REG-MEMBER-SPILL (tests/pinpoint-3d-generic.test.mjs). AAPCS64 calls
  // preserve private spills. Passing sp+16 or publishing it exposes that
  // slot, even if a later store reuses the same bytes. Escapes are monotone.
  void escape(const Value& v) {
    if (v.kind != Stack) return;
    const V index = (v.v + kSlots * 2) / 4;
    if (v.mod || index >= kSlots) all_escaped = true;
    // T1-B3 (tests/pinpoint-3d-generic.test.mjs): an unknown-size
    // result at SP+8 can overwrite SP+16, one at SP+32 cannot.
    else for (U j = U(index); j < kSlots; ++j) set(work.slot_escaped, j);
  }
  bool escaped(const Spill& e) const {
    if (all_escaped) return true;
    for (U j = 0; j < e.width; j += 4)
      if (get(work.slot_escaped, (U(e.at) + kSlots * 2 + j) / 4)) return true;
    return false;
  }
  static const Value* slot(const Frame& f, V at, U width) {
    for (U i = 0; i < f.count; ++i) {
      const auto& e = f.entries[i];
      if (V(e.at) == at && (!width || e.width == width)) return &e.value;
    }
    return nullptr;
  }
  template<class Keep> static void retain(Frame& f, Keep keep) {
    U n = 0;
    for (U i = 0; i < f.count; ++i) if (keep(f.entries[i])) f.entries[n++] = f.entries[i];
    f.count = n;
  }
  static bool overlaps(const Spill& e, V at, U width) {
    return V(e.at) - at < width || at - V(e.at) < e.width;
  }
  // REG-MEMBER-Q-SPILL (pinpoint-3d-generic.test.mjs): an X load
  // from either half of a saved Q can depend on X0. Only an exact
  // same-width spill can restore identity. Joins can leave several
  // overlapping possible sources, so accumulate dependence from all.
  static Value reload(const Frame& f, V at, U width) {
    Value result;
    bool xt = false;
    for (U i = 0; i < f.count; ++i) {
      const auto& e = f.entries[i];
      if (V(e.at) == at && e.width == width) result = e.value;
      if (e.value.x0_taint && overlaps(e, at, width)) xt = true;
    }
    result.x0_taint |= xt;
    return result;
  }
  void overwrite(V at, U width) {
    // REG-MEMBER-Q-SPILL: STR X3,[SP,#8] destroys a saved Q's
    // identity but leaves the low eight bytes intact (and vice versa).
    // Keep only the untouched byte ranges as possible X0 sources.
    auto& f = work.frame;
    const U count = f.count;
    U kept = 0;
    for (U i = 0; i < count; ++i) {
      const Spill e = f.entries[i];
      if (!overlaps(e, at, width)) { f.entries[kept++] = e; continue; }
      if (!e.value.x0_taint) continue;
      Value unknown;
      unknown.x0_taint = 1;
      const V left = at - V(e.at), right = at + width - V(e.at);
      if (left && left < e.width) f.entries[kept++] = {unknown, e.at, U(left)};
      if (right < e.width) {
        const Spill tail{unknown, e.at + int32_t(right), e.width - U(right)};
        if (kept <= i) f.entries[kept++] = tail;
        else if (f.count < kSpills) f.entries[f.count++] = tail;
        else partial = true;
      }
    }
    for (U i = count; i < f.count; ++i) f.entries[kept++] = f.entries[i];
    f.count = kept;
  }
  void spill(V at, U width, Value v) {
    auto& f = work.frame;
    overwrite(at, width);
    if ((v.kind || v.x0_taint) && !(at & 3) && width <= 16 && at + kSlots * 2 <= kSlots * 4 - width) {
      if (f.count < kSpills) f.entries[f.count++] = {v, int32_t(at), width};
      else partial = true;
    }
  }
  void meet(Frame& f, const Frame& incoming) {
    // 2g-4: STR X0 and STR X2 to the same slot on different paths
    // disagree on its identity, but either can reach a later LDR X0.
    retain(f, [&](Spill& e) {
      const auto* v = slot(incoming, V(e.at), e.width);
      if (v && same(e.value, *v)) return true;
      const U xt = e.value.x0_taint | (v && v->x0_taint);
      e.value = {};
      e.value.x0_taint = xt;
      return xt != 0;
    });
    for (U i = 0; i < incoming.count; ++i) {
      const auto& e = incoming.entries[i];
      if (e.value.x0_taint && !slot(f, V(e.at), e.width)) {
        if (f.count == kSpills) { partial = true; break; }
        Value unknown;
        unknown.x0_taint = e.value.x0_taint;
        f.entries[f.count++] = {unknown, e.at, e.width};
      }
    }
  }
  void enter_loop(U at) {
    auto& s = work;
    const auto sp = s.regs.r[31];
    const U end = s.loop_end[at];
    if (sp.kind != Stack || sp.mod || end - at + 1 > loop_budget) { s.frame.count = 0; return; }
    loop_budget -= end - at + 1;
    retain(s.frame, [&](const Spill& e) { return !escaped(e); });
    // T1-B3 (tests/pinpoint-3d-generic.test.mjs): MOV X10,X19; STR
    // [X10] can overwrite a spill on the next iteration. The header
    // snapshot cannot track aliases copied or reloaded inside the loop.
    // FMOV can also hide a stack address in a saved D register (fpAlias).
    for (U r = 0; r < 32; ++r)
      if ((r < 31 && s.regs.r[r].kind == Stack) || s.regs.v[r].kind == Stack || s.regs.upper_stack[r]) { s.frame.count = 0; return; }
    for (U i = 0; i < s.frame.count; ++i)
      if (s.frame.entries[i].value.kind == Stack) { s.frame.count = 0; return; }
    for (U i = at; s.frame.count && i <= end; ++i) {
      const U w = in.code[first + i];
      HexArm64MemAccess m;
      if (hex_arm64_memory_access(w, &m)) {
        if (m.base != 31) continue;
        if (m.indexed || !m.has_disp || m.mode == HEX_ARM64_MEM_MODE_PRE || m.mode == HEX_ARM64_MEM_MODE_POST)
          s.frame.count = 0;
        else if (m.store) overwrite(sp.v + V(m.disp), m.pair ? 2 * m.element_size : m.size);
      } else {
        const bool add_sub = (w & 0x1f000000u) == 0x11000000u || (w & 0x1fe00000u) == 0x0b200000u;
        if (destination(w) == 31 || (add_sub && (w >> 5 & 31) == 31)) s.frame.count = 0;
      }
    }
  }
  void count_write(U r) { if (r >= 19 && r <= 28 && work.writes_of[r] < 2) ++work.writes_of[r]; }
  void count_float(U r) { if (r >= 8 && r <= 15 && work.float_writes_of[r] < 2) ++work.float_writes_of[r]; }
  void assign(U r, const Value& v) {
    if (r >= 31) return;
    work.regs.r[r] = v;
    if (r == 0) prepared = true;
    if (r >= 19 && r <= 28 && work.writes_of[r] == 1) work.saved[r] = v;
  }
  void assign_sp(const Value& v) {
    work.regs.r[31] = v.kind == Stack ? v : Value{};
    if (v.kind != Stack || v.mod) work.frame.count = 0;
    // T1-B3: ADD SP,SP,#64 frees slots at negative entry-SP offsets.
    // Reallocation after a call cannot restore their previous contents.
    else retain(work.frame, [&](const Spill& e) { return I(e.at) >= I(v.v); });
  }
  void assign_float(U r, const Value& v) {
    // T1-B3: once FMOV D9,X10 exports a frame address, a later SIMD
    // copy or lane replacement cannot make the spill private again.
    escape(v);
    work.regs.upper_stack[r] = 0;
    work.regs.v[r] = v;
    if (r >= 8 && r <= 15 && work.float_writes_of[r] == 1) work.saved_floats[r] = v;
  }
  void stable_only() {
    auto& s = work;
    // At live loop headers a value can lose its exact identity without
    // losing the incoming dependence. Do not carry it across a dead path.
    auto restore = [&](Value& v, const Value& saved, bool stable) {
      const bool xt = !dead && v.x0_taint;
      v = stable ? saved : Value{};
      v.x0_taint |= xt;
    };
    for (U r = 0; r < 31; ++r) restore(s.regs.r[r], s.saved[r], r >= 19 && r <= 28 && s.writes_of[r] == 1);
    for (U r = 0; r < 32; ++r) {
      restore(s.regs.v[r], s.saved_floats[r], r >= 8 && r <= 15 && s.float_writes_of[r] == 1);
      if (s.regs.upper_stack[r]) s.regs.upper_stack[r] = dead ? 0 : kUnknownStack;
    }
  }
  // REG-MEMBER-CLAMP (tests/member-label-scan.test.mjs): gold = min(gold+n,
  // 9999) joins "loaded value plus n" with a constant. Both arms describe one
  // update, so keep the changed value; otherwise every capped counter is lost.
  void meet(Value& a, const Value& b) {
    if (same(a, b)) return;
    const U xt = a.x0_taint | b.x0_taint;
    meet_identity(a, b);
    a.x0_taint = xt;
  }
  void meet_identity(Value& a, const Value& b) {
    if (a.kind == Stack || b.kind == Stack) {
      a = {}; a.kind = Stack; a.mod = Other; return;
    }
    if (a.expr || b.expr) {
      // T1-B4: a branch around FNEG still has ambiguous polarity even
      // though the two integer index identities now differ.
      if (a.kind == Field && b.kind == Field && a.node == b.node && a.negated != b.negated)
        a = uncertain(a);
      else a = {};
      return;
    }
    if (a.kind == Field && b.kind == Field && a.node == b.node && a.v == b.v && a.generation == b.generation) {
      // T1-B4 REG-MEMBER-FMA: a join of s0 and -s0 has no definite sign.
      if (a.factor != b.factor) a.factor = 0;
      a.mixed |= b.mixed || a.negated != b.negated;
      a.mod |= b.mod; a.how |= b.how; return;
    }
    if (a.kind == Field && a.mod && b.kind != Field) { a.factor = 0; a.mod |= Other; return; }
    if (b.kind == Field && b.mod && a.kind != Field) { a = b; a.factor = 0; a.mod |= Other; return; }
    a = {};
  }
  void meet(Registers& a, const Registers& b) {
    for (U r = 0; r < 32; ++r) {
      meet(a.r[r], b.r[r]); meet(a.v[r], b.v[r]);
      if (a.upper_stack[r] != b.upper_stack[r]) a.upper_stack[r] = kUnknownStack;
    }
  }
  void remember(U at) {
    auto& s = work;
    for (U i = 0; i < s.pending_count; ++i) if (s.pending_at[i] == at) {
      meet(s.pending[i], s.regs); meet(s.frames[i], s.frame); return;
    }
    if (s.pending_count == kMaxPending) { partial = true; return; }
    s.pending_at[s.pending_count] = at;
    s.frames[s.pending_count] = s.frame;
    s.pending[s.pending_count++] = s.regs;
  }
  void enter(U at) {
    auto& s = work;
    const bool loop = get(s.back_bits, at);
    if (get(s.forward_bits, at)) {
      U i = 0;
      while (i < s.pending_count && s.pending_at[i] != at) ++i;
      if (i == s.pending_count) { stable_only(); s.frame.count = 0; }
      else {
        if (dead) { s.regs = s.pending[i]; s.frame = s.frames[i]; }
        else { meet(s.regs, s.pending[i]); meet(s.frame, s.frames[i]); }
        s.pending[i] = s.pending[--s.pending_count];
        s.pending_at[i] = s.pending_at[s.pending_count];
        s.frames[i] = s.frames[s.pending_count];
      }
      dead = false;
    } else if (dead) { stable_only(); s.frame.count = 0; dead = false; }
    if (s.regs.r[31].kind != Stack || s.regs.r[31].mod) s.frame.count = 0;
    if (loop && !unmask_loop(at)) { enter_loop(at); stable_only(); }
  }

  // ---- values stored XORed with a key ----
  // REG-MEMBER-MASKED (tests/member-masked-value.test.mjs): a game that hides
  // its money keeps "money ^ key" and "key" side by side. earn(p, n) then has
  // neither "gold += n" nor a store: it joins the two, adds n and hands the sum
  // to the setter of the same object. A MaskedNode is the joined value. off:
  // first place (44 bits) and the signed distance of the second one.
  static V masked_place(const Node& n) {
    const V first = n.off & ((V(1) << 44) - 1);
    const I apart = I(n.off) >> 44;
    return apart < 0 ? first + V(apart) : first;
  }
  U masked_node(U parent, V first, V second, U width) {
    const I apart = I(second - first);
    // Two halves never overlap. Neighbours in one object: 'a ^ b' of distant
    // fields is a comparison or a hash, not a value with its key.
    constexpr I kApart = 64;
    if (apart > kApart || apart < -kApart || (apart < 0 ? -apart : apart) < I(width) || first >> 44) return 0;
    return node(MaskedNode, parent, first | V(apart) << 44, uint8_t(width));
  }
  // EOR of two plain loads of one object, or of a changed value with its key.
  // Always marked Other, as every EOR: the bits identify no index or pointer.
  bool masked(Value& out, const Value& a, const Value& b) {
    if (from(a, MaskedNode) != from(b, MaskedNode)) {
      const Value& sum = from(a, MaskedNode) ? a : b;
      const Value& key = from(a, MaskedNode) ? b : a;
      out = derived(sum);
      // Only the key of this very pair hides the changed value again.
      const uint8_t changed = uint8_t((sum.mod & 7) | (sum.v ? AddConst : 0));
      if (!changed || !from(key, LoadNode) || key.mod || key.v) return true;
      const Node pair = work.nodes[sum.node], k = work.nodes[key.node];
      const V first = pair.off & ((V(1) << 44) - 1), second = first + V(I(pair.off) >> 44);
      if (k.parent != pair.parent || k.width != pair.width || pair.selector || (k.off != first && k.off != second)) return true;
      // What happened before this EOR goes into the node; the value itself starts anew, so that
      // ((a ^ key) + 1 ^ key) + 1 is seen to change once more before its store. Every other
      // operation clears `factor` (derived, either, uncertain).
      if (const U id = node(RejoinedNode, sum.node, k.off == first ? second : first, uint8_t(pair.width | changed << 4))) {
        out.node = id; out.mod = Other; out.v = 0; out.factor = kUntouched;
        if (sum.v == ~V(0)) out.how |= MinusOne;
      }
      return true;
    }
    if (!from(a, LoadNode) || !from(b, LoadNode) || a.mod || b.mod || a.v || b.v) return false;
    const Node x = work.nodes[a.node], y = work.nodes[b.node];
    if (x.parent != y.parent || x.width != y.width || x.width < 4) return false;
    const U id = masked_node(x.parent, x.off, y.off, x.width);
    if (!id) return false;
    out = value_of(id); out.mod = Other;
    return true;
  }
  // The joined value goes back into one of its two places.
  Value unmasked(Value v, U parent, V off, U self) const {
    if (from(v, RejoinedNode)) { v.mod |= work.nodes[v.node].width >> 4; v.node = work.nodes[v.node].parent; }
    const auto& n = work.nodes[v.node];
    const V first = n.off & ((V(1) << 44) - 1);
    if (n.parent == parent && self && (off == first || off == first + V(I(n.off) >> 44))) v.node = self;
    return v;
  }
  // set(object, get() + n), inlined or not: the callee receives the object that
  // holds the value and the changed value itself. That is the update.
  void masked_update(U site) {
    const Value& object = work.regs.r[0];
    for (U k = 1; k < 4; ++k) {
      const Value& v = work.regs.r[k];
      if (!from(v, MaskedNode) || !(v.mod & (Add | Subtract | AddConst))) continue;
      const Node n = work.nodes[v.node];
      const V at = masked_place(n);
      const bool same_object = n.parent
        ? object.kind == Field && object.node == n.parent && !object.expr && !(object.mod & ~AddConst) && object.v <= at
        : object.kind == Const && object.address && object.v <= at;
      if (!same_object) continue;
      use(v.node, nullptr, site, n.width, false);
      use(v.node, &v, site, n.width, false);
      access(site, true, n.parent, at, n.width, false, v.mod);
      return;
    }
  }

  // REG-MEMBER-MASKED-LOOP (tests/member-masked-value.test.mjs): the join is
  // often done bytewise, with the key in reverse order:
  //   for (i = 0; i < 4; ++i) out[i] = self[4 + i] ^ self[11 - i];
  // A loop normally forgets every register, here also the object and the
  // amount. Run such a loop exactly instead: only address arithmetic on known
  // values, byte loads, EOR and byte stores to the frame, 4 or 8 rounds.
  // Anything else, an unknown address or another number of rounds rejects it.
  struct Byte { U parent = 0; V first = 0, second = 0; uint8_t parts = 0; };
  bool unmask_loop(U at) {
    constexpr U kBody = 16, kRounds = 8;
    auto& s = work;
    const U end = s.loop_end[at];
    if (end <= at || end - at > kBody || s.regs.r[31].kind != Stack || s.regs.r[31].mod) return false;
    for (U i = at + 1; i <= end; ++i) if (get(s.forward_bits, i) || get(s.back_bits, i)) return false;
    Value r[32];
    for (U i = 0; i < 32; ++i) r[i] = s.regs.r[i];
    Byte bytes[32], out[kRounds];
    V out_at[kRounds];
    U stored = 0, written = 0;
    I left = 0;                                                       // SUBS result
    bool flags = false;
    const auto number = [&](U i, V& v) {
      if (i == 31) { v = 0; return true; }
      v = r[i].v;
      return r[i].kind == Const && !r[i].address && !bytes[i].parts;
    };
    const auto put = [&](U i, const Value& v, const Byte& b) { r[i] = v; bytes[i] = b; written |= 1u << i; };
    for (U round = 0, i = at; ; ++i) {
      const U w = in.code[first + i];
      const U d = w & 31, n = w >> 5 & 31, m = w >> 16 & 31;
      HexArm64MemAccess a;
      if (i == end) {
        bool again;
        V v;
        I delta;
        if (!branch_target(w, delta)) return false;
        if ((w & 0xff00001fu) == 0x54000001u) { if (!flags) return false; again = left != 0; }       // B.NE
        else if ((w & 0x7f000000u) == 0x35000000u) { if (!number(d, v)) return false; again = (w >> 31 ? v : V(U(v))) != 0; } // CBNZ
        else return false;
        if (!again) break;
        if (++round == kRounds) return false;
        i = at - 1;
      } else if (hex_arm64_memory_access(w, &a)) {
        if (a.pair || a.vector || a.rmw || a.size != 1 || a.signed_ext || a.prefetch || a.base > 31 || a.load == a.store ||
            (a.atomic_op >= HEX_ARM64_ATOMIC_EXCL_LOAD && a.atomic_op <= HEX_ARM64_ATOMIC_EXCL_STORE_PAIR) || bytes[a.base].parts) return false;
        Value base = r[a.base];
        const bool post = a.mode == HEX_ARM64_MEM_MODE_POST;
        if (a.indexed) {
          V v;
          if (post || a.disp || (a.option != 3 && a.option != 2 && a.option != 7) || !number(a.reg2, v)) return false;
          base.v += a.option == 2 ? V(U(v)) : v;
        } else if (!a.has_disp) return false;
        else if (!post) base.v += V(I(a.disp));
        if (a.load) {
          U parent; V off;
          if (base.kind == Stack || !place(base, 0, parent, off) || a.reg == 31) return false;
          put(a.reg, {}, {parent, off, 0, 1});
        } else {
          if (base.kind != Stack || base.mod || stored == kRounds || a.reg == 31 || bytes[a.reg].parts != 2) return false;
          out[stored] = bytes[a.reg]; out_at[stored++] = base.v;
        }
        if (post || a.mode == HEX_ARM64_MEM_MODE_PRE) {
          if (a.base == 31 || a.base == a.reg) return false;
          if (post) base.v += V(I(a.disp));
          put(a.base, base, {});
        }
      } else if ((w & 0x7fe0fc00u) == 0x4a000000u) {                   // EOR
        if (d == 31 || n == 31 || m == 31) return false;
        const Byte x = bytes[n], y = bytes[m];
        if (x.parts != 1 || y.parts != 1 || x.parent != y.parent) return false;
        put(d, {}, {x.parent, x.first, y.first, 2});
      } else if ((w & 0x1f800000u) == 0x11000000u) {                   // ADD/SUB immediate
        const bool sub = w >> 30 & 1, wide = w >> 31, sets = w >> 29 & 1;
        const V imm = V(w >> 10 & 4095) << (w >> 22 & 1 ? 12 : 0);
        if (bytes[n].parts || r[n].kind == None || (r[n].kind == Field && (r[n].expr || r[n].mod || !wide)) || (r[n].kind == Stack && !wide)) return false;
        Value v = r[n];
        v.v = sub ? v.v - imm : v.v + imm;
        if (!wide) v.v = U(v.v);
        if (sets) {
          if (v.kind != Const || v.address) return false;
          left = I(v.v); flags = true;
        }
        if (d != 31) put(d, v, {}); else if (!sets) return false;
      } else if ((w & 0x7fe0fc00u) == 0x0b000000u && w >> 31) {        // ADD register
        V v;
        if (d == 31) return false;
        const bool swap = number(n, v);
        const U base = swap ? m : n;
        if ((!swap && !number(m, v)) || base == 31 || bytes[base].parts || r[base].kind == None || r[base].expr || r[base].mod) return false;
        Value sum = r[base];
        sum.v += v;
        put(d, sum, {});
      } else return false;
    }
    if (stored != 4 && stored != 8) return false;
    V low = out_at[0], one = out[0].first, two = out[0].second;
    for (U i = 0; i < stored; ++i) {
      if (out[i].parent != out[0].parent) return false;
      if (out_at[i] < low) low = out_at[i];
      if (out[i].first < one) one = out[i].first;
      if (out[i].second < two) two = out[i].second;
    }
    U seen[3] = {};
    for (U i = 0; i < stored; ++i) {
      const V d[3] = {out_at[i] - low, out[i].first - one, out[i].second - two};
      for (U k = 0; k < 3; ++k) { if (d[k] >= stored) return false; seen[k] |= 1u << d[k]; }
    }
    for (const U bits : seen) if (bits != (1u << stored) - 1) return false;
    // Each half lies in memory as it is or back to front. A patch has to know which.
    U reversed[2] = {};
    for (U k = 0; k < 2; ++k) {
      const auto from = [&](U i) { return k ? out[i].second - two : out[i].first - one; };
      reversed[k] = from(0) != out_at[0] - low;
      for (U i = 0; i < stored; ++i) if (from(i) != (reversed[k] ? stored - 1 - (out_at[i] - low) : out_at[i] - low)) return false;
    }
    const U id = masked_node(out[0].parent, one, two, stored);
    if (!id) return false;
    work.nodes[id].selector = uint8_t(one < two ? reversed[0] | reversed[1] << 1 : reversed[1] | reversed[0] << 1);
    for (U i = 0; i < 31; ++i) if (written >> i & 1) {
      const U taint = s.regs.r[i].x0_taint | r[i].x0_taint;
      // An address inside the loop is not needed again; a byte has no name.
      Value v = r[i].kind == Const ? r[i] : Value{};
      if (r[i].kind == Stack) { v = r[i]; escape(v); }
      v.x0_taint = taint;
      assign(i, v);
    }
    Value v = value_of(id);
    v.mod = Other;
    access(at, false, out[0].parent, masked_place(work.nodes[id]), stored, false, 0);
    spill(low, stored, v);
    resume = end;
    return true;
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
    if (s.event_count == kMaxEvents) { partial = true; return nullptr; }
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
    if (s.write_count == kMaxWrites) partial = true;
    else s.writes[s.write_count++] = {off, n, site, uint8_t(width), uint8_t(vector), mod};
  }
  bool place(const Value& p, I disp, U& n, V& off) const {
    if (p.kind == Const) {
      off = p.v + V(disp); n = 0;
      return in_range(in, off, StateRange);
    }
    if (p.kind != Field || p.expr || (p.mod & ~AddConst)) return false;
    const I at = I(p.v + V(disp));
    if (at < 0 || at > kMaxDisplacement) return false;
    n = p.node; off = V(at);
    return true;
  }

  // REG-MEMBER-ELEMENT (tests/member-shape.test.mjs): give(who, kind, n) is
  // who->ammo[kind] += n. The index is unknown, but a load and a store through
  // the same unchanged registers reach the same element. For shape() only: an
  // element has no fixed offset that a label elsewhere could be compared with.
  U shape_element(const Value& p, U index, U option, U shift, U width) {
    if (!pointer(p) || index >= 31) return 0;
    auto& x = work.regs.r[index];
    // #10227 + #10229: an unknown register can stay unchanged over
    // LDR/STR, but must not become an exact Field on the second access.
    // Keep its token on None so identity() still rejects it. Preserve
    // the extension, scale and width instead of hashing register values.
    if (x.kind != None) return 0;
    if (!x.node) x.node = node(UnknownNode, 0, ++unknowns);
    const U parent = identity(p);
    if (!x.node || !parent) return 0;
    return node(ElementNode, parent, x.node | (option << 16) | (shift << 24), uint8_t(width));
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
    if (s.piece_count == kMaxPieces) { partial = true; return; }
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
  // REG-MEMBER-GOT-STRING (tests/pinpoint-3d-generic.test.mjs). The
  // slot itself identifies *one* indirection. A child or displaced pointer
  // cannot name the same object, nor can an adjacent GOT slot.
  V indirect(const Value& v) const {
    return from(v, LoadNode) && !v.mod && !v.v && !v.expr && work.nodes[v.node].width == 8 ? root(v.node) : 0;
  }
  void text_object(U site, V object, V string, bool got = false) {
    if (in.op || !in_range(in, object, StateRange) || !in_range(in, string, StringRange)) return;
    if (auto* r = row(site, TextObject, object)) {
      __builtin_memcpy(r->text, &string, 8);
      if (got) r->flags = Indirect;
    }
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
    } else if (n.kind == MaskedNode) {
      e = event(site, FieldArgument);
      if (e) { e->node = n.parent; e->off = masked_place(n); }
    } else e = event(site, Argument);
    if (e) { e->width = uint8_t(position); e->mod = v.mod; e->vector = vector; }
  }
  bool string_argument(U site, U position, V address, bool got = false) {
    const Text* t = find_text(in, address, got);
    if (!t) return false;
    if (auto* e = event(site, StrArgument)) {
      e->width = uint8_t(position); e->label = t->label; e->off = address; e->mod = got;
    }
    return true;
  }
  // REG-MEMBER-DELEGATE (tests/pinpoint-3d-generic.test.mjs). Only
  // direct targets, resolved to exact function starts by the batch host.
  // A bare BL with untouched argument registers is not a focused forwarder.
  void edge(U site, V target, bool tail) {
    if (!target || calls > 6 || target == va) return;
    const auto& a = work.regs.r[0];
    const auto& b = work.regs.r[1];
    const bool object = pointer(a);
    const bool computed = b.kind == Field && b.mod;
    if (!tail && !(prepared && object) && !computed) return;
    if (auto* r = row(site, CallEdge, target)) {
      edges[edge_count++] = out.count - 1;
      // T1-B5 (tests/pinpoint-3d-generic.test.mjs): NOP; B can pass
      // both arguments unchanged. A known K >= 64 is never unknown.
      const bool thunk = tail && last - first == 1;
      r->flags = uint8_t(tail | (thunk ? kThunk | kForwardsX0 | kForwardsX1 : 0));
      // T1-B5: SUB #16 wraps, ADD #0x101000 overflows the bound and
      // ADD X0,X0,X2 is variable. None means the original object at +0.
      if (from(a, ArgumentNode) && parameter(a.node) == 1 && !a.mod && !a.expr && a.v <= kMaxDisplacement) {
        r->flags |= kForwardsX0;
        r->length = U(a.v);
      } else if (a.x0_taint) r->flags |= kBadX0;
      if (from(b, ArgumentNode) && parameter(b.node) == 2 && !b.mod && !b.v && !b.expr)
        r->flags |= kForwardsX1;
      if (b.kind == Const && !b.address)
        r->width = b.v < 64 ? uint8_t(b.v + 1) : kOutOfRangeSelector;
    }
  }
  void call(U site, V target, bool tail) {
    auto& s = work;
    ++calls;
    masked_update(site);
    if (in.op == 0) {
      edge(site, target, tail);
      passed(site, target);
      const auto& a = s.regs.r[0]; const auto& b = s.regs.r[1];
      if (a.kind == Const && b.kind == Const) text_object(site, a.v, b.v);
      else if (b.kind == Const && indirect(a)) text_object(site, indirect(a), b.v, true);
      for (U k = 0; k < 8; ++k) {
        const auto& v = s.regs.r[k];
        if (v.kind == Const && v.address && in_range(in, v.v, StateRange)) row(site, ObjectArg, v.v);
        else if (const V got = indirect(v)) {
          if (auto* r = row(site, ObjectArg, got)) r->flags = Indirect;
        }
      }
    } else {
      if (auto* e = event(site, Call)) e->off = target;
      for (U k = 0; k < 8; ++k) {
        const auto& v = s.regs.r[k];
        if (v.kind != Const) {
          const V got = indirect(v);
          if (!got || !string_argument(site, k, got, true)) argument(site, k, v, false);
          continue;
        }
        const U before = s.event_count;
        string_argument(site, k, v.v);
        if (s.event_count == before && v.address && in_range(in, v.v, StateRange))
          if (auto* e = event(site, AddressArgument)) { e->off = v.v; e->width = uint8_t(k); }
      }
      for (U k = 0; k < 8; ++k) argument(site, 16 + k, s.regs.v[k], true);
      // Apple passes every variadic argument on the stack.
      for (U k = 0; k < 8 && s.regs.r[31].kind == Stack; ++k) if (const Value* v = slot(s.frame, s.regs.r[31].v + 8 * k, 0)) {
        if (v->kind == Field) argument(site, 32 + k, *v, false);
        else if (v->kind == Const) string_argument(site, 32 + k, v->v);
      }
    }
    prepared = false;
    if (tail) return;
    ++generation;
    // T1-B3: AAPCS64 permits the callee to fill an indirect result at X8.
    for (U k = 0; k <= 8; ++k) escape(s.regs.r[k]);
    // T1-B3: FMOV D0,X10 can pass the same stack address in an FP argument.
    for (U k = 0; k < 8; ++k) escape(s.regs.v[k]);
    if (s.regs.r[31].kind != Stack || s.regs.r[31].mod) s.frame.count = 0;
    else retain(s.frame, [&](const Spill& e) { return !escaped(e); });
    for (U r = 0; r <= 18; ++r) s.regs.r[r] = {};
    s.regs.r[30] = {};
    // AAPCS64 preserves only the low halves of V8..V15.
    __builtin_memset(s.regs.upper_stack, 0, sizeof(s.regs.upper_stack));
    for (U r = 0; r < 32; ++r) if (r < 8 || r > 15) s.regs.v[r] = {};
    // Two calls to the same supplier may return different array indices.
    s.regs.r[0] = value_of(node(ResultNode, 0, site));
    if (target) s.regs.v[0] = s.regs.r[0];
  }
  // A value that came out of memory or a getter, not one the caller handed in.
  bool kept(const Value& v) const { return from(v, LoadNode) || from(v, ElementNode) || from(v, ResultNode) || from(v, MaskedNode) || from(v, RejoinedNode); }
  bool from(const Value& v, NodeKind kind) const { return v.kind == Field && work.nodes[v.node].kind == kind; }
  uint8_t amount(const Value& v, How how) const {
    if (!from(v, ArgumentNode) && !v.factor) return 0;
    const V k = v.factor ? v.factor - 1 : work.nodes[v.node].off & 15;
    return uint8_t(how | (k == 0 ? ByFirst : k == 1 ? BySecond : 0));
  }
  // T1-B4 (tests/pinpoint-3d-generic.test.mjs): -(field + x) is
  // neither a definite addition nor subtraction, even after another FADD.
  static Value uncertain(Value v) {
    if (v.kind != Field) return {};
    v.expr = v.how = v.negated = v.factor = 0;
    v.mod = Other; v.mixed = 1;
    return v;
  }
  Value combine(const Value& a, const Value& b, uint8_t op) const {
    if (a.mixed || b.mixed) return uncertain(from(b, LoadNode) ? b : a);
    Value v;
    // REG-MEMBER-COMMUTE (tests/member-shape.test.mjs): "amount + gold"
    // changes gold as much as "gold + amount"; follow the loaded side.
    const bool swap = op == Add && (!kept(a) || a.factor) && kept(b) && !b.factor;
    if (a.kind == Field && !swap) {
      v = a;
      v.mod |= b.kind == Const ? uint8_t(AddConst) : op;
      v.how |= amount(b, op == Subtract ? MinusArg : PlusArg);
    } else if (b.kind == Field) {
      v = b;
      v.mod |= op == Subtract ? uint8_t(Other) : a.kind == Const ? uint8_t(AddConst) : uint8_t(Add);
      v.how |= amount(a, PlusArg);
    }
    v.expr = v.factor = 0;
    return v;
  }
  Value either(const Value& a, const Value& b) {
    const U xt = a.x0_taint | b.x0_taint;
    // 2g-4: CSEL X0,X0,X4 with X4=SP+16 must retain both risks.
    if (a.kind == Stack || b.kind == Stack) { Value v = a; meet(v, b); return v; }
    Value v = a.kind == Field && a.mod ? a : b.kind == Field && b.mod ? b : a.kind == Field ? a : b;
    if (v.kind != Field) v = {};
    else if (!same(a, b)) {
      v.mixed |= a.mixed || b.mixed || a.negated != b.negated;
      v.mod |= Other; v.expr = v.factor = 0;
    }
    v.x0_taint = xt;
    return v;
  }
  static Value derived(Value v) {
    if (v.kind == Stack) { v.mod = Other; return v; }
    if (v.kind != Field) return {};
    v.mod |= Other; v.expr = v.factor = 0;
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

  // #10229/5077962425 (test_member_analysis_native.cpp: constant_index):
  // [X0+48, X3, LSL #2] with X3=1 is field 52, not an unknown index
  // at 48. The decoder admits UXTW, LSL, SXTW, SXTX and scales 0..4.
  Value indexed_address(Value base, const Value& index, U option, U shift) {
    if (index.kind != Const) return element(base, index, option, shift);
    if (index.address || !pointer(base)) return {};
    V delta = index.v;
    if (option == 2) delta = U(delta);
    if (option == 6) delta = V(sext(delta, 32));
    const bool negative = (option & 4) && I(delta) < 0;
    const V magnitude = negative ? V(0) - delta : delta;
    const V limit = base.kind == Const ? ~V(0) : kMaxDisplacement;
    // Bound before shifting: a lost high bit must not look like +0.
    if (base.v > limit || magnitude > ((negative ? base.v : limit - base.v) >> shift)) return {};
    base.v = negative ? base.v - (magnitude << shift) : base.v + (magnitude << shift);
    return base;
  }

  void memory(U site, U word, const HexArm64MemAccess& m) {
    auto& s = work;
    Value base;
    if (m.base == 0xff) { base.kind = Const; base.v = va + V(site) * 4; }
    else base = as_base(s.regs.r[m.base]);
    const bool post = m.mode == HEX_ARM64_MEM_MODE_POST, fixed = m.has_disp && !m.indexed && !m.prefetch;
    const I disp = fixed && !post ? m.disp : 0;
    // Register-offset loads/stores encode the same extension and LSL as
    // ADD extended. A SIMD post-index register is a writeback, not an index.
    const bool indexed = m.indexed && !post && !m.prefetch && !m.pair;
    const Value original_base = base;
    if (indexed && base.kind != Stack)
      base = indexed_address(base, reg(m.reg2), m.option, U(m.disp));
    const U each = m.pair ? m.element_size : m.size, parts = m.pair ? 2 : 1;
    // REG-MEMBER-ATOMIC (tests/member-shape.test.mjs): the compiler's helper
    // for "ldadd w0, w0, [x1]" has the exact form of value += amount and is
    // called from everywhere; the other atomic updates count references. They
    // say nothing by their form. A label next to the field still counts.
    const bool form = !m.rmw && !(m.atomic_op >= HEX_ARM64_ATOMIC_EXCL_LOAD && m.atomic_op <= HEX_ARM64_ATOMIC_EXCL_STORE_PAIR);
    Value loaded[2];
    if (m.store) {
      // T1-B3: FMOV D8,X10; STR D8,[X1] publishes X10 as well.
      escape(m.vector ? s.regs.v[m.reg] : reg(m.reg));
      if (m.pair) escape(m.vector ? s.regs.v[m.reg2] : reg(m.reg2));
    }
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
    if (base.kind == Stack && (!fixed || base.mod)) {
      if (m.store) s.frame.count = 0;
    } else if (fixed && base.kind == Stack) {
      for (U i = 0; i < parts; ++i) {
        const U r = i ? m.reg2 : m.reg;
        const V at = base.v + V(disp + I(i * each));
        if (m.store && !m.load) {
          Value v = m.vector ? s.regs.v[r] : reg(r);
          // T1-B2: STR S4 followed by LDR S4 loses D4's upper word.
          if (each < 8) v = narrow(v, each);
          spill(at, each, v);
        } else if (m.store) overwrite(at, each);
        else if (m.load) loaded[i] = reload(s.frame, at, each);
      }
    } else if (fixed && m.load && !m.store && !m.pair && base.kind == Const && in_range(in, base.v + V(disp), StringRange)) {
      text_ref(site, base.v + V(disp));
      loaded[0].kind = Copy; loaded[0].v = base.v + V(disp);
    } else if ((fixed || indexed) && place(base, disp, n, off)) {
      for (U i = 0; i < parts; ++i, off += each) {
        const U r = i ? m.reg2 : m.reg;
        if (m.load && !m.store) {
          loaded[i] = value_of(node(LoadNode, n, off, uint8_t(each)));
          loaded[i].generation = generation;
          if (form) use(loaded[i].node, nullptr, site, each, m.vector);
          access(site, false, n, off, each, m.vector, 0);
        } else if (m.store) {
          const U self = node(LoadNode, n, off, uint8_t(each));
          Value v = m.rmw ? atomic(self, m, i != 0) : m.vector ? s.regs.v[r] : reg(r);
          // REG-MEMBER-REJOINED (tests/member-masked-value.test.mjs): 10 ^ 3 joined, plus 2, stored as a plain
          // 12 beside the key 3 is no pair any more (12 ^ 3 = 15). The two places stay known only when the
          // changed value met its own key again and goes where the other half was. Otherwise: a plain update.
          Value joined = v;
          const bool rejoined = from(v, RejoinedNode) && v.mod == Other && !v.v && v.factor == kUntouched &&
            work.nodes[v.node].off == off && (work.nodes[v.node].width & 15) == each;
          if (rejoined) { joined.mod |= work.nodes[v.node].width >> 4; joined.node = work.nodes[v.node].parent; }
          if (from(v, MaskedNode) || from(v, RejoinedNode)) v = unmasked(v, n, off, self);
          uint8_t mod = Unrelated;
          if (v.kind == Field && self && v.node == self) mod = v.v ? uint8_t(v.mod | AddConst) : v.mod;
          else if (v.kind == Field && v.mod) mod = Derived;
          else if (v.kind == Const) mod = Literal;
          else if (v.kind == Field && work.nodes[v.node].kind == ArgumentNode) mod = FromArg;
          if (form && rejoined && v.node == self && self) { use(joined.node, nullptr, site, each, false); use(joined.node, &joined, site, each, false); }
          else if (form) use(self, &v, site, each, m.vector);
          access(site, true, n, off, each, m.vector, mod);
        }
      }
    } else if (form && indexed) {
      const U self = shape_element(original_base, (word >> 16) & 31, m.option,
                                   (word >> 12 & 1) ? U(m.disp) : 0, each);
      if (self && m.load && !m.store) { loaded[0] = value_of(self); use(self, nullptr, site, each, m.vector); }
      else if (self && m.store) {
        const Value v = m.vector ? s.regs.v[m.reg] : reg(m.reg);
        use(self, &v, site, each, m.vector);
      }
    }
    // T1-B2: CSEL between SP and a non-stack address is Stack|Other.
    // Only a fixed private slot is disjoint from a loaded index.
    const bool private_stack_store = fixed && base.kind == Stack && !base.mod;
    // 2g-2 (tests/pinpoint-3d-generic.test.mjs): after FMOV through
    // D[1], STR [X11] may overwrite an exposed spill even without a call.
    if (m.store && !private_stack_store) {
      ++generation;
      retain(s.frame, [&](Spill& e) {
        if (!escaped(e)) return true;
        // An unknown store may miss the slot. Drop the exact value,
        // but don't turn a possible displaced X0 into a clean +0 edge.
        if (!e.value.x0_taint) return false;
        e.value = {};
        e.value.x0_taint = 1;
        return true;
      });
    }
    if ((m.mode == HEX_ARM64_MEM_MODE_PRE || post) && m.base < 32) {
      Value v = base;
      // REG-INDEXED-BASE (tests/float-convert-scan.test.mjs): "ld1 {v0.4s}, [x0], x9"
      // moves X0 by an unknown amount. The next [x0,#48] is another place.
      if (m.indexed) { v = {}; v.x0_taint = base.x0_taint; }
      else if (v.kind != None) v.v += V(I(m.disp));
      if (m.base == 31) assign_sp(v); else assign(m.base, v);
    }
    if (m.load && !m.prefetch) {
      const bool restore = m.base == 31;                               // see count in prepare()
      for (U i = 0; i < parts; ++i) {
        const U r = i ? m.reg2 : m.rmw && !m.vector ? m.result_reg : m.reg;
        // Unsigned field loads already carry their width in LoadNode.
        if (each < 8 && (base.kind == Stack || (!m.vector && m.signed_ext)))
          loaded[i] = narrow(loaded[i], each, m.vector ? 0 : m.sign_extend_to);
        if (m.vector && restore) {
          // REG-FLOAT-RESTORE (float-convert-scan.test.mjs): an epilogue
          // restores the caller's D8, not the loop's single saved value.
          escape(loaded[i]);
          s.regs.upper_stack[r] = 0;
          s.regs.v[r] = loaded[i];
        } else if (m.vector) assign_float(r, loaded[i]);
        else if (r < 31) {
          // #10229/5077962409 (tests/pinpoint-3d-generic.test.mjs):
          // LDR X0,[SP,#16]; BL prepares X0 like LDR X8; MOV X0,X8.
          // Keep epilogue reloads out of the callee-saved loop snapshot.
          if (restore && r != 0) s.regs.r[r] = loaded[i]; else assign(r, loaded[i]);
        }
      }
    }
    if (m.has_status_reg && m.status_reg < 31) assign(m.status_reg, {});
  }

  // T1-B3: distinguish Vm from a lane index, opcode or shift count.
  static bool reads_vm(U w) {
    if ((w & 0x5f000000u) == 0x1e000000u) return (w & 0xc00u) != 0; // scalar FP
    if ((w & 0x5f000000u) == 0x1f000000u) return true;               // fused
    if (w & 0x01000000u) return !(w & 0x400u);                       // indexed element vs immediate
    if (!(w & 0x200000u)) return !(w & 0x400u);                      // table/permute/EXT vs copy
    return (w & 0x400u) || !(w & 0x800u);                            // three same/different vs unary
  }

  // 2g-3 (tests/pinpoint-3d-generic.test.mjs): MOV V6.16B,V5.16B
  // loses exact identity, but FMOV X0,D6 must still see the dependence.
  // Read the old destination only for merges, inserts and accumulators.
  static bool reads_vd(U w) {
    // REG-MEMBER-NARROW-HIGH (pinpoint-3d-generic.test.mjs): Q=1
    // narrowing writes D[1] and retains D[0]. Q=0 overwrites D[0].
    const U unary = w & 0xdf3ffc00u;
    if (unary == 0x4e212800u || unary == 0x4e214800u || unary == 0x4e216800u) return true; // XTN2, SQXT[N/U]2, FCVT[N/XN]2
    if ((w & 0xdf80e400u) == 0x4f008400u && (w & 0x00780000u)) return true; // narrowing shift by immediate
    if ((w & 0xdf20dc00u) == 0x4e204000u) return true; // [R]ADDHN2, [R]SUBHN2
    if ((w & 0xffe08400u) == 0x6e000400u) return true;             // INS (element)
    if ((w & 0xbfe08c00u) == 0x0e000000u) return w & 0x1000u;     // TBX vs TBL
    if ((w & 0xbf20fc00u) == 0x2e201c00u) return w & 0xc00000u;   // BSL/BIT/BIF vs EOR
    if ((w & 0x9ff80400u) == 0x0f000400u)                         // ORR/BIC immediate
      return (w & 0x1000u) && (w >> 12 & 15) < 12;
    if ((w & 0x9f200400u) == 0x0e200400u) {
      const U op = w >> 11 & 31;
      return op == 15 || op == 18 || op == 25;                   // [SU]ABA, MLA/MLS, FMLA/FMLS
    }
    if ((w & 0x9f200c00u) == 0x0e200000u) {
      const U op = w >> 12 & 15;
      return op == 5 || (op >= 8 && op <= 11);                   // [SU]ABAL, multiply accumulate
    }
    if ((w & 0x9f000400u) == 0x0f000000u)
      return (w >> 12 & 15) < 8;                                 // indexed multiply accumulate
    if ((w & 0x9f800400u) == 0x0f000400u) {
      const U op = w >> 11 & 31;
      return op == 2 || op == 6 || op == 8 || (op == 10 && (w & 0x20000000u)); // SSRA/USRA, SRI/SLI
    }
    return false;
  }

  // REG-FLOAT-CONVERT (test_member_analysis_native): a numeric conversion
  // is not another arithmetic update. Preserve the field's direction, but
  // never let the converted index equal its pre-conversion bit pattern.
  Value converted(Value v) {
    if (v.kind != Field) return derived(v);
    v.factor = v.expr = 0;
    if (!(v.mod & ~AddConst)) {
      v.expr = node(UnknownNode, 0, ++unknowns);
      if (!v.expr) return derived(v);
    }
    return v;
  }

  void scalar(U w) {
    auto& s = work;
    const U d = w & 31, n = w >> 5 & 31, m = w >> 16 & 31;
    const Value &a = s.regs.v[n], &b = s.regs.v[m];
    Value v;
    // T1-B2 (tests/pinpoint-3d-generic.test.mjs): only these three
    // moves preserve all 64 bits. H/S truncate, D[1] is not the low lane.
    const U code = w & ~0x3ffu, precision = w >> 22 & 3;
    const U bytes = precision == 3 ? 2 : 4;
    // REG-MEMBER-UPPER-SP-OVERLAP: SP+32 followed by STUR #-16
    // overwrites SP+16. A disjoint STR #16 must leave it intact.
    if (code == 0x9eaf0000u) {
      const Value src = reg(n);
      escape(src);
      v.x0_taint = src.x0_taint | s.regs.v[d].x0_taint;
      assign_float(d, v);
      if (src.kind == Stack) {
        const V biased = src.v + kStackBias;
        s.regs.upper_stack[d] = !src.mod && biased && biased <= kSlots * 4 ? uint16_t(biased) : kUnknownStack;
      }
      return;
    }
    if (code == 0x9eae0000u) {
      const U ref = s.regs.upper_stack[n];
      if (ref) {
        v.kind = Stack;
        if (ref == kUnknownStack) v.mod = Other;
        else v.v = V(ref) - kStackBias;
      }
      v.x0_taint = a.x0_taint;
      assign(d, v);
      return;
    }
    if (code == 0x9e670000u) { assign_float(d, reg(n)); return; }
    if (code == 0x9e660000u) { assign(d, a); return; }
    if (code == 0x1e604000u) { assign_float(d, a); return; }
    if (code == 0x1e204000u || code == 0x1ee04000u) { assign_float(d, narrow(a, bytes)); return; }

    // T1-B3: DUP/INS from a GP register, including a lane we don't
    // model, expose the address immediately. The lane number isn't Rm.
    const bool insert = (w & 0xffe0fc00u) == 0x4e001c00u;
    if (insert || (w & 0xbf20fc00u) == 0x0e000c00u) {
      const Value src = reg(n);
      escape(src);
      v.x0_taint = src.x0_taint | (insert && s.regs.v[d].x0_taint);
      if (src.kind == Stack || (insert && s.regs.v[d].kind == Stack)) { v.kind = Stack; v.mod = Other; }
      assign_float(d, v);
      return;
    }
    if ((w & 0x7f20fc00u) == 0x1e200000u || (w & 0x7f200000u) == 0x1e000000u) {
      const U op = w >> 16 & 7;
      if (op == 7 || op == 2 || op == 3) { // GP to FP, including fixed-point SCVTF/UCVTF
        const Value src = reg(n);
        escape(src);
        if (code == 0x1e270000u || (code & 0x7fffffffu) == 0x1ee70000u) v = narrow(src, bytes);
        else if (op != 7) v = converted(src);
        v.x0_taint = src.x0_taint;
        assign_float(d, v);
      } else {
        if (code == 0x1e260000u || (code & 0x7fffffffu) == 0x1ee60000u) v = narrow(a, bytes);
        else if (op != 6) v = converted(a);
        v.x0_taint = a.x0_taint;
        assign(d, v);
      }
      return;
    }
    // T1-B3: FP immediates and SIMD modified immediates have no Vn.
    // Unary operations, lane copies and immediate shifts have no Vm.
    const bool fused = (w & 0x5f000000u) == 0x1f000000u;
    const bool imm = (w & 0xff201c00u) == 0x1e201000u || (w & 0x9ff80400u) == 0x0f000400u;
    if (float_compare(w)) return;
    if ((!imm && a.kind == Stack) || (b.kind == Stack && reads_vm(w)) ||
        (fused && s.regs.v[w >> 10 & 31].kind == Stack)) {
      v.kind = Stack; v.mod = Other;
    } else if ((w & 0xffbffc00u) == 0x1e20c000u) {
      // T1-B4: FABS resets argument polarity. Neither unary operation
      // preserves the direction of an accumulated field change.
      // A raw magnitude used as an FMSUB factor has no accumulated
      // direction to discard (T1-B4 magnitude and productFactor).
      if (!a.mod && (from(a, ArgumentNode) || from(a, LoadNode))) { v = a; v.negated = v.mixed = 0; }
      else v = uncertain(a);
    } else if ((w & 0xff3e7c00u) == 0x1e224000u) v = derived(a);                                   // FCVT
    else if ((w & 0xffbffc00u) == 0x1e214000u) {
      if (from(a, ArgumentNode) && !a.mod) { v = a; v.negated ^= 1; }
      else v = uncertain(a);
    } else if ((w & 0xffa0fc00u) == 0x1e202800u) {
      // T1-B4 (tests/pinpoint-3d-generic.test.mjs): a negated product
      // can carry a LoadNode. Split FMUL+FADD must agree with FMADD.
      if (a.mixed || b.mixed || (a.negated && b.negated)) v = uncertain(from(b, LoadNode) ? b : a);
      else if (a.negated || b.negated) {
        const Value& negative = b.negated ? b : a;
        v = combine(b.negated ? a : b, negative, Subtract);
        v.mod |= negative.mod & Other;
      } else {
        v = combine(a, b, Add);
        v.mod |= (a.mod | b.mod) & Other;
      }
    } else if ((w & 0xffa0fc00u) == 0x1e203800u) {
      if (a.mixed || b.mixed || a.negated) v = uncertain(a);
      else {
        v = combine(a, b, b.negated ? Add : Subtract);
        v.mod |= b.mod & Other;
      }
    } else if ((w & 0xffa0fc00u) == 0x1e200800u) {                                         // FMUL
      // A conditionally negated right factor makes the whole sign unknown.
      v = derived(from(b, LoadNode) || a.kind != Field ? b : a);
      if (from(v, LoadNode)) {
        // T1-B4: retain the load for STR of the product itself. Record
        // its argument separately so a later FADD/FSUB can name the
        // same amount as FMADD without scoring FMUL as an addition.
        v.mod = Other; v.how = 0;
        const Value& factor = from(a, ArgumentNode) ? a : b;
        if (from(factor, ArgumentNode)) v.factor = 1 + (work.nodes[factor.node].off & 7);
      }
      if (a.mixed || b.mixed) v = uncertain(v);
      else v.negated = a.negated ^ b.negated;
    } else if ((w & 0xff800000u) == 0x1f000000u) {                                          // F[N]MADD, F[N]MSUB
      const Value acc = s.regs.v[w >> 10 & 31];
      const Value factor = from(a, ArgumentNode) ? a : from(b, ArgumentNode) ? b : Value{};
      if ((w & 0x200000u) || acc.negated || acc.mixed || a.mixed || b.mixed) {
        v = uncertain(acc);
      } else {
        const bool negate = a.negated != b.negated;
        v = combine(acc, factor, bool(w & 0x8000u) != negate ? Subtract : Add);
        v.mod |= Other;
      }
    } else if ((w & 0xff200c00u) == 0x1e200c00u || (w & 0xff20cc00u) == 0x1e204800u) {
      v = either(a, b); // FCSEL, FMIN/FMAX
      if (precision != 1) v = narrow(v, bytes);
    } else if ((w & 0xbfbffc00u) == 0x0e21d800u || (w & 0xdfbffc00u) == 0x5e21d800u) v = a; // vector SCVTF

    // T1-B2: FNEG/FABS and min/max can change bits even with identical
    // inputs. Keep the field and its polarity for use(), never its old
    // integer identity. Already modified fields have no exact key.
    if (v.kind == Const || v.kind == Index) v = {};
    if (v.kind == Field && !(v.mod & ~AddConst)) {
      if (const U key = identity(v)) v = expression(v, code, key);
      else v = derived(v);
    }
    const bool three = fused || (w & 0xffc08000u) == 0xce000000u; // FMADD family, EOR3/BCAX
    v.x0_taint = (!imm && a.x0_taint) || ((three || reads_vm(w)) && b.x0_taint) ||
      (three && s.regs.v[w >> 10 & 31].x0_taint) || (reads_vd(w) && s.regs.v[d].x0_taint);
    // TBL/TBX read one to four consecutive table registers, wrapping at V31.
    if ((w & 0xbfe08c00u) == 0x0e000000u)
      for (U i = 1; i <= (w >> 13 & 3); ++i) v.x0_taint |= s.regs.v[(n + i) & 31].x0_taint;
    const U rd = destination(w);
    if (rd < 32) assign(rd, v);
    else assign_float(d, v);
  }

  // T1-B3 (tests/pinpoint-3d-generic.test.mjs): EOR X8,X10,XZR
  // and MADD X8,X2,X3,X10 may carry stack aliases. Only read Rm/Ra
  // for register operands (e.g. UBFM encodes immr where Rm would be).
  template<class Test> bool gp_operand(U w, U n, U m, Test test) const {
    const auto reads = [&](U r) { return r != 31 && test(work.regs.r[r]); };
    // ADR/ADRP and MOVN/Z encode an immediate in Rn. MOVK reads only Rd.
    if ((w & 0x1f000000u) == 0x10000000u) return false;
    if ((w & 0x1f800000u) == 0x12800000u) return (w >> 29 & 3) == 3 && reads(w & 31);
    const bool multiply = (w & 0x1f000000u) == 0x1b000000u;
    const bool has_rm = multiply || (w & 0x1f000000u) == 0x0b000000u || // ADD/SUB
      (w & 0x1fe00000u) == 0x1a800000u ||                             // CSEL
      (w & 0x1f000000u) == 0x0a000000u ||                             // logical shifted
      (w & 0x1f800000u) == 0x13800000u ||                             // EXTR
      (w & 0x1fe00000u) == 0x1a000000u ||                             // ADC/SBC
      (w & 0x5fe00000u) == 0x1ac00000u;                               // two-source
    const bool has_ra = multiply && ((w >> 21 & 3) <= 1);             // exclude [SU]MULH
    const bool merge = (w & 0x7f800000u) == 0x33000000u;              // BFM reads Rd
    return reads(n) || (has_rm && reads(m)) || (has_ra && reads(w >> 10 & 31)) || (merge && reads(w & 31));
  }

  // T1-B5 (tests/pinpoint-3d-generic.test.mjs): ADD X0,X0,X2,LSL #1
  // with X2=8 forwards +16. Only shift the constant, never the base.
  // Reject negative displacements, lost high bits and reserved encodings.
  bool displaced(Value& out, Value base, const Value& amount, bool extended, U option, U shift) const {
    if (!from(base, ArgumentNode) || parameter(base.node) != 1 || base.mod || base.expr ||
        base.v > kMaxDisplacement || amount.kind != Const || amount.address) return false;
    V delta = amount.v;
    if (extended) {
      if (shift > 4) return false;
      const U bits = 8u << (option & 3);
      if (option & 4) delta = V(sext(delta, bits));
      else delta &= ~V(0) >> (64 - bits);
    } else if (option == 1 || option == 2) {
      delta = option == 1 ? delta >> shift : V(I(delta) >> shift);
      shift = 0;
    } else if (option) return false;
    if (delta > ((kMaxDisplacement - base.v) >> shift)) return false;
    out = base;
    out.v += delta << shift;
    return true;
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
        if (reg(d).kind == Stack) v = derived(reg(d)); // MOVK preserves the other halfwords
        else if (d < 31 && s.regs.r[d].kind == Const) { v = s.regs.r[d]; v.v = (v.v & ~(V(0xffff) << shift)) | bits; }
      } else { v.kind = Const; v.v = op == 0 ? ~bits : bits; }
      if (!wide) v.v &= 0xffffffffu;
    } else if ((w & 0x1f000000u) == 0x11000000u) {                   // ADD/SUB immediate
      I imm = I(w >> 10 & 4095) << (w >> 22 & 1 ? 12 : 0);
      if (w >> 30 & 1) imm = -imm;
      if (!(w >> 23 & 1)) v = s.regs.r[n];
      if (v.kind == Copy) v = {};
      if (v.expr && work.nodes[v.expr].kind != ElemNode) v = expression(v, w & ~1023u, v.expr);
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
      } else if (a.kind == Stack || b.kind == Stack) {
        v.kind = Stack; v.mod = Other; // variable stack offset
      } else {
        const U shift = w >> 10 & (extended ? 7u : 63u);
        const U option = extended ? (w >> 13 & 7) : 3;
        const bool scaled = extended || shift;
        // REG-MEMBER-POINTER: ldr x8,[x0,#8]; add x8,x8,x1 is a
        // counter, unless there is independent evidence for addressing.
        const bool address = wide && !sub && (extended || !(w >> 22 & 3));
        const Value base = as_base(a);
        const bool selector = from(base, ArgumentNode) && parameter(base.node) == 1 &&
          from(b, ArgumentNode) && parameter(b.node) == 2;
        const U transform = extended ? option : (w >> 22 & 3);
        const bool plain = !shift && (extended ? (option & 3) == 3 : transform < 3);
        if (wide && !sub && (displaced(v, a, b, extended, transform, shift) ||
                             (plain && displaced(v, b, a, false, 0, 0)))) {
          // Even a flag-setting ADD writes the same sum (Rd=31 is ZR).
          if (destination(w) == 31) assign_sp(v); else assign(d, v);
          return;
        }
        if (address && pointer(base) && (scaled || selector || b.expr || base.kind == Const) && !same(a, b)) {
          v = element(base, b, option, shift);
          if (from(base, LoadNode)) {
            const U elem = v.node;
            v = combine(a, b, Add);
            v.expr = elem;
          }
        } else if (address && !scaled && pointer(b) && (a.expr || b.kind == Const))
          v = element(b, a, 3, 0);
        else {
          v = combine(a, b, sub ? Subtract : Add);
          if (scaled || a.expr || b.expr) {
            const U left = identity(a), right = identity(b);
            if (left && right) v = expression(v, w & ~0x1f03ffu, left, right);
          }
        }
      }
    } else if ((w & 0x7fe0fc00u) == 0x2a000000u && (n == 31 || m == 31 || n == m)) {
      // T1-B3: unshifted ORR with ZR or equal registers copies each bit
      // (x|0 = 0|x = x|x = x). W destinations still narrow below.
      v = reg(n == 31 ? m : n);
    } else if ((w & 0x1fe00000u) == 0x1a800000u) {                     // CSEL family
      const Value a = reg(n), b = reg(m);
      // T1-B2: CINC X1,X1,EQ transforms the false arm even when the
      // registers coincide. CSET likewise cannot promise constant zero.
      const U transform = w & 0x40000c00u;
      if (!transform) v = same(a, b) ? a : either(a, b);
      else {
        v = either(a, derived(b));
        if (transform == 0x400 && v.kind == Field) v.mod |= AddConst;
      }
    } else if (gp_operand(w, n, m, [](const Value& x) { return x.kind == Stack; })) {
      v.kind = Stack; v.mod = Other;
    } else if ((w & 0x7f800000u) == 0x32000000u && n == 31) {        // ORR immediate from ZR
      V mask;
      if (hex::arm64::decode_arm64_bitmask_imm(w >> 22 & 1, w >> 10 & 63, w >> 16 & 63, wide, mask)) { v.kind = Const; v.v = mask; }
    } else if ((w & 0x7f800000u) == 0x13000000u || (w & 0x7f800000u) == 0x53000000u) {     // SBFM, UBFM
      v = reg(n);
      const U source = identity(v);
      const U rotate = w >> 16 & 63, top = w >> 10 & 63;
      if (v.kind != Field) v = {};
      else if (rotate || (top != 7 && top != 15 && top != 31)) v.mod |= Other;
      v = expression(v, w & ~1023u, source);
    } else if ((w & 0x1fe00000u) == 0x1b000000u) {                   // MADD, MSUB, MUL
      const U ra = w >> 10 & 31;
      const Value a = reg(n), b = reg(m), c = reg(ra);
      const U left = identity(a), right = identity(b), acc = identity(c);
      const bool sub = w >> 15 & 1;
      if (ra != 31 && c.kind == Field) v = combine(c, {}, sub ? Subtract : Add);
      else v = derived(a.kind == Field ? a : b);
      if (left && right && acc) {
        const U opcode = w & 0xffe08000u;
        if (wide && ra != 31 && pointer(c) && (a.kind == Const || b.kind == Const))
          v = element(c, expression({}, opcode, left, right), 3, 0);
        else v = expression(v, opcode, left, right, acc);
      }
    } else if ((w & 0x7fe0fc00u) == 0x4a000000u && masked(v, reg(n), reg(m))) {              // EOR
    } else if (n < 31) v = derived(s.regs.r[n]);
    const U rd = destination(w);
    // T1-B2: all W destinations truncate, even a select of equal arms.
    // ADR has bit 31 clear but always produces an X register.
    if (!wide && (w & 0x1f000000u) != 0x10000000u) v = narrow(v, 4);
    // 2g-1: ADD X8,X8,X0 still updates the field loaded into X8.
    // Track the amount separately in case X8 is later forwarded as X0.
    v.x0_taint |= gp_operand(w, n, m, [](const Value& x) { return x.x0_taint; });
    if (rd == 31) assign_sp(v); else assign(rd, v);
  }

  void run() {
    prepare();
    auto& s = work;
    for (U at = 0; at < last - first; ++at) {
      const U w = in.code[first + at];
      if (dead || get(s.forward_bits, at) || get(s.back_bits, at)) {
        enter(at);
        if (resume) { at = resume; resume = 0; continue; }
      }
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
      if (hex_arm64_memory_access(w, &m)) memory(at, w, m);
      else compute(at, w);
    }
    if (in.op == 0) {
      for (U i = 0; i < edge_count; ++i)
        static_cast<Row*>(out.rows)[edges[i]].mod = uint8_t(calls > 6 ? 7 : calls);
      texts(); writes(); shape();
    } else { inline_labels(); binds(); }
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
      r->text[8] = uint8_t(base_parameter(w.node));
      r->width = w.width; r->mod = w.mod; r->length = breadth;
      r->flags = uint8_t((w.vector ? Vector : 0) | (w.node ? 0 : Global) |
        (work.nodes[w.node].kind == ElemNode ? Indexed : 0) | (work.nodes[w.node].selector << 4));
    }
  }

  // ---- a value changed, without any text ----
  // Facts about one field in one function, in the order of kShape.
  void facts(U id, U stores, U updates, U* out) const {
    const auto& u = work.uses[id];
    const auto& n = work.nodes[id];
    // REG-MEMBER-ELEMENT: exact indexed fields carry their element
    // on the parent; shape-only observations are the element itself.
    const bool exact_item = work.nodes[n.parent].kind == ElemNode;
    const bool item = n.kind == ElementNode || exact_item;
    const auto& base = work.nodes[exact_item ? work.nodes[n.parent].parent : n.parent];
    const bool global = (!n.parent && n.kind != ResultNode) || base.kind == GlobalArrayNode;
    const U row[] = {stores, updates, last - first, calls, u.width, global || item ? 0u : U(n.kind == MaskedNode ? masked_place(n) : n.off), (u.mod & 15) != 0,
      (u.how & PlusArg) != 0, (u.how & MinusArg) != 0, (u.how & MinusOne) != 0, u.arguments,
      (u.how & ByFirst) != 0, (u.how & BySecond) != 0, u.loads, u.stores, u.zeros, global,
      base.kind == ArgumentNode && base.off, item};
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
    const auto& n = work.nodes[chosen];
    Row* r = row(u.site, ShapeRow, n.kind == MaskedNode ? masked_place(n) : n.off);
    if (!r) return;
    r->width = u.width; r->mod = uint8_t(u.how | (n.kind == MaskedNode ? kMaskedForm : 0)); r->length = u.arguments;
    r->flags = uint8_t((u.vector ? Vector : 0) | (work.nodes[chosen].parent ? 0 : Global));
    __builtin_memcpy(r->text, &best, 4);
    if (n.kind == MaskedNode) {
      const I between = I(n.off) >> 44;                                // the lower place is `place`
      const U apart = U(between < 0 ? -between : between);
      __builtin_memcpy(r->text + 4, &apart, 4);
      r->text[8] = uint8_t(base_parameter(n.parent));
      r->text[9] = n.selector;                                         // 1: the lower half back to front, 2: the upper
      HexArm64MemAccess m;
      // The object behind an argument, and not its first bytes: add(encrypted_int*, n) of battlecats
      // (0x100458C7C) gets the address of the value itself, for XP, items and more. x0 + 0 is no place
      // then, and the headline for the level became that helper (REG-MEMBER-MASKED).
      r->text[11] = r->text[8] && masked_place(n) > 0;
      r->text[10] = !(hex_arm64_memory_access(in.code[first + u.site], &m) && m.store); // the site calls the setter
    }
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
    return e.width == 0xff && e.kind == Str ? in.inlines[e.off].weight : find_text(in, e.off, e.kind == StrArgument && e.mod)->weight;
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
    if (s.bind_count == kMaxBinds) { partial = true; return; }
    s.bind_nodes[s.bind_count] = e.node;
    s.binds[s.bind_count++] = {function, label, weight, width,
      uint8_t((e.vector ? Vector : 0) | (e.node ? 0 : Global) | (s.nodes[e.node].kind == ElemNode ? Indexed : 0)), 0, uint8_t(base_parameter(e.node)), e.off, root(e.node)};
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
    const Text& text = *find_text(in, e.off, e.kind == StrArgument && e.mod);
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
    if (s.bind_count == kMaxBinds) { partial = true; return; }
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
// and field near it. op 2: CallRow per direct call (of the listed texts' addresses, if any). Functions are contiguous slices of the packed code.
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
  for (U i = 0; i < in.text_count; ++i) {
    const auto& t = in.texts[i];
    if (t.indirect > 1 || (i && !precedes(in.texts[i - 1], t.address, t.indirect))) return -1;
  }
  for (U i = 1; i < in.inline_count; ++i) if (in.inlines[i].function < in.inlines[i - 1].function) return -1;
  __builtin_memset(work.touched, 0, sizeof(work.touched));
  __builtin_memset(work.passed, 0, sizeof(work.passed));
  U skipped = 0, next = 0, partial = 0;
  for (; next < in.function_count; ++next) {
    const auto& f = in.functions[next];
    if (f.last - f.first > kMaxFunctionWords) { ++skipped; continue; }
    const U before = out.count;
    if (op == 2) calls_of(in, out, next);
    else {
      Scanner scan(in, work, out, next);
      scan.run();
      if (scan.partial && !out.full) ++partial;
    }
    if (out.full) {
      out.count = before;
      // The rows are dropped, so the offsets must not count twice either.
      if (!op) for (U i = 0; i < kOffsets; ++i) if (work.touched[i] == next + 1) --in.counts[i];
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
